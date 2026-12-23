import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import ssh2 from 'ssh2';
import { createSshServerStore } from './ssh-server-store.js';

const { Client, utils } = ssh2;
const DEFAULT_KEY_USERS = ['root', 'ubuntu', 'admin', 'ec2-user', 'debian', 'centos'];
const DEFAULT_UPLOAD_EXCLUDES = new Set(['.git', 'node_modules', '.DS_Store']);
const MAX_EXEC_OUTPUT_BYTES = 256 * 1024;
const MAX_READ_FILE_BYTES = 512 * 1024;
const MAX_WRITE_FILE_BYTES = 5 * 1024 * 1024;
const MAX_UPLOAD_FILES = 500;
const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function parseHostInput(rawHost, rawUsername) {
  const hostInput = typeof rawHost === 'string' ? rawHost.trim() : '';
  const userInput = typeof rawUsername === 'string' ? rawUsername.trim() : '';
  if (!hostInput || /[\s\x00-\x1f]/.test(hostInput)) {
    return { host: '', username: userInput };
  }
  const atIndex = hostInput.indexOf('@');
  if (atIndex > 0 && atIndex === hostInput.lastIndexOf('@') && atIndex < hostInput.length - 1) {
    const parsedUser = hostInput.slice(0, atIndex).trim();
    const parsedHost = hostInput.slice(atIndex + 1).trim();
    return {
      host: parsedHost,
      username: userInput || parsedUser,
    };
  }
  return { host: hostInput, username: userInput };
}

export function createSshService({ directory, safeStorage, confirmHost, notify = () => {} }) {
  const keyPath = path.join(directory, 'ssh-identity.enc');
  const store = createSshServerStore({ directory, safeStorage });
  let client = null;
  let channel = null;
  let busy = false;
  let epoch = 0;
  let generating = null;
  let stopPending = false;
  let activeTarget = null;
  const activeAgentStreams = new Set();
  const activeSftpSessions = new Set();

  function cleanupAgentResources() {
    for (const stream of activeAgentStreams) {
      try { stream.close?.(); } catch {}
      try { stream.destroy?.(); } catch {}
    }
    activeAgentStreams.clear();
    for (const sftp of activeSftpSessions) {
      try { sftp.end?.(); } catch {}
    }
    activeSftpSessions.clear();
  }

  function requireConnected() {
    if (!client || !activeTarget) {
      throw fail('当前未连接任何 SSH 服务器，请先在「设置 → 远程连接」连接，或调用 ssh_connect 连接已保存服务器');
    }
    return {
      conn: client,
      target: {
        name: activeTarget.name,
        host: activeTarget.host,
        port: activeTarget.port,
        username: activeTarget.username,
      },
    };
  }

  function withSftp(fn) {
    const { conn, target } = requireConnected();
    return new Promise((resolve, reject) => {
      conn.sftp((error, sftp) => {
        if (error) return reject(fail('无法启动 SSH SFTP 会话'));
        activeSftpSessions.add(sftp);
        Promise.resolve()
          .then(() => fn(sftp, target))
          .then(resolve, reject)
          .finally(() => {
            activeSftpSessions.delete(sftp);
            try { sftp.end(); } catch {}
          });
      });
    });
  }

  function sftpCall(sftp, method, ...args) {
    return new Promise((resolve, reject) => {
      sftp[method](...args, (err, result) => {
        if (err) reject(err);
        else resolve(result);
      });
    });
  }

  async function resolveRemotePath(sftp, rawPath) {
    const input = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!input || input.includes('\0')) throw fail('远程路径无效');
    if (input === '~' || input.startsWith('~/')) {
      const home = await sftpCall(sftp, 'realpath', '.');
      return input === '~' ? home : path.posix.join(home, input.slice(2));
    }
    return input;
  }

  async function ensureRemoteDir(sftp, dirPath) {
    const normalized = path.posix.normalize(dirPath);
    if (!normalized || normalized === '.' || normalized === '/') return;
    const isAbs = normalized.startsWith('/');
    const parts = normalized.split('/').filter(Boolean);
    let current = isAbs ? '/' : '';
    for (const part of parts) {
      current = current === '/' ? `/${part}` : (current ? `${current}/${part}` : part);
      try {
        const stats = await sftpCall(sftp, 'stat', current);
        if (!stats.isDirectory()) throw fail(`远程路径已存在且不是目录：${current}`);
      } catch (err) {
        if (err?.sshUserMessage) throw err;
        try {
          await sftpCall(sftp, 'mkdir', current);
        } catch (mkErr) {
          const check = await sftpCall(sftp, 'stat', current).catch(() => null);
          if (!check?.isDirectory()) throw mkErr;
        }
      }
    }
  }

  const emit = (event) => { try { notify(event); } catch {} };
  const fail = (message, extra = {}) => Object.assign(new Error(message), { sshUserMessage: true, ...extra });

  function getStatus() {
    const connected = Boolean(client && activeTarget);
    const connecting = Boolean(busy && !client);
    if (!connected || !activeTarget) {
      return {
        connected: false,
        connecting,
        serverId: null,
        name: null,
        host: null,
        port: null,
        username: null,
        mode: null,
      };
    }
    return {
      connected: true,
      connecting: false,
      ...activeTarget,
    };
  }

  async function readKey() {
    try {
      const data = await fs.readFile(keyPath);
      if (!safeStorage.isEncryptionAvailable()) throw fail('系统安全存储不可用');
      const pair = JSON.parse(safeStorage.decryptString(data));
      if (typeof pair.private !== 'string' || typeof pair.public !== 'string') throw new Error();
      return pair;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error?.sshUserMessage) throw error;
      throw fail('读取 SSH 密钥失败');
    }
  }

  async function generate() {
    if (generating) return generating;
    generating = (async () => {
      const existing = await readKey();
      if (existing) return existing.public.trim();
      if (!safeStorage.isEncryptionAvailable()) throw fail('系统安全存储不可用');
      const pair = utils.generateKeyPairSync('ed25519');
      await fs.mkdir(directory, { recursive: true });
      try {
        await fs.writeFile(keyPath, safeStorage.encryptString(JSON.stringify(pair)), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw fail('保存 SSH 密钥失败');
      }
      const saved = await readKey();
      if (!saved) throw fail('保存 SSH 密钥失败');
      return saved.public.trim();
    })().catch((error) => {
      if (error?.sshUserMessage) throw error;
      throw fail('生成 SSH 密钥失败');
    }).finally(() => { generating = null; });
    return generating;
  }

  async function publicKey() {
    return (await readKey())?.public.trim() || '';
  }

  async function pin(host, port, key, token) {
    const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
    const name = createHash('sha256').update(JSON.stringify([host.toLowerCase(), port])).digest('hex');
    const file = path.join(directory, `ssh-host-${name}.pin`);
    try {
      const previous = await fs.readFile(file, 'utf8');
      if (previous !== fingerprint) return 'changed';
      return token === epoch;
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
    if (!(await confirmHost({ host, port, fingerprint })) || token !== epoch) return false;
    await fs.mkdir(directory, { recursive: true });
    try {
      await fs.writeFile(file, fingerprint, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') return false;
    }
    return token === epoch && (await fs.readFile(file, 'utf8')) === fingerprint;
  }

  function open(options, token) {
    return new Promise((resolve, reject) => {
      const conn = new Client();
      client = conn;
      let settled = false;
      let authenticated = false;
      let reason = '';
      let fatal = false;
      const rejectOnce = (err) => {
        if (settled) return;
        settled = true;
        if (client === conn) client = null;
        const isAuthFailure = !reason && err?.level === 'client-authentication';
        const networkCode = err?.code;
        if (token !== epoch || reason || ['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(networkCode)) {
          fatal = true;
        }
        const issue = reason || ({
          ENOTFOUND: '无法解析主机名',
          ECONNREFUSED: '服务器拒绝连接',
          ETIMEDOUT: '连接超时',
        })[networkCode];
        reject(fail(
          token !== epoch
            ? 'SSH 连接已取消'
            : issue
              ? 'SSH 连接失败：' + issue
              : 'SSH 连接失败或身份验证失败',
          { isAuthFailure, fatal },
        ));
      };
      conn.on('error', rejectOnce);
      conn.on('close', () => {
        rejectOnce();
        if (client === conn) {
          client = null;
          channel = null;
          activeTarget = null;
          cleanupAgentResources();
          if (authenticated) emit({ type: 'closed' });
        }
      });
      conn.on('ready', () => {
        if (token !== epoch) {
          conn.end();
          return rejectOnce();
        }
        authenticated = true;
        settled = true;
        resolve(conn);
      });
      try {
        conn.connect({
          ...options,
          readyTimeout: 60000,
          keepaliveInterval: 15000,
          hostVerifier: (key, callback) => {
            pin(options.host, options.port, key, token).then((result) => {
              if (result === 'changed') reason = '服务器指纹已变化，已阻止连接，请向管理员核实';
              else if (!result) reason = '未信任服务器指纹';
              callback(result === true && token === epoch && client === conn);
            }, () => callback(false));
          },
        });
      } catch (err) {
        rejectOnce(err);
        conn.end();
      }
    });
  }

  function exec(conn, command, output) {
    return new Promise((resolve, reject) => {
      conn.exec(command, (error, stream) => {
        if (error) return reject(fail('SSH 命令启动失败'));
        channel = stream;
        let ended = false;
        for (const [name, source] of [['stdout', stream], ['stderr', stream.stderr]]) {
          const decoder = new StringDecoder('utf8');
          const write = (data) => {
            if (output && data && client === conn) emit({ type: 'output', data, stream: name });
          };
          source.on('data', (data) => write(decoder.write(data)));
          source.on('end', () => write(decoder.end()));
        }
        stream.on('error', () => {
          if (!ended) {
            ended = true;
            reject(fail('SSH 命令执行失败'));
          }
        });
        stream.on('close', (code, signal) => {
          if (channel === stream) channel = null;
          if (!ended) {
            ended = true;
            resolve({ code: code ?? null, signal: signal ?? null });
          }
        });
        stream.end();
        if (stopPending || client !== conn) stream.close();
      });
    });
  }

  async function connect({
    host: rawHost,
    port = 22,
    username: rawUsername = '',
    password,
    mode,
    name = '',
    save = true,
    serverId = null,
    probeUsernames,
  } = {}) {
    if (busy || client) throw fail('已有 SSH 连接或连接正在进行');
    const parsed = parseHostInput(rawHost, rawUsername);
    const host = parsed.host;
    const username = parsed.username;
    const validMode = ['password', 'key', 'deploy'].includes(mode);
    const needsUserAndPass = mode === 'password' || mode === 'deploy';
    if (
      !host
      || /[\s\x00-\x1f]/.test(host)
      || !Number.isInteger(port)
      || port < 1
      || port > 65535
      || (needsUserAndPass && (!username || /[\x00-\x1f]/.test(username)))
      || (!needsUserAndPass && username && /[\x00-\x1f]/.test(username))
      || !validMode
      || (needsUserAndPass && (typeof password !== 'string' || !password))
    ) {
      throw fail('SSH 连接参数无效');
    }

    busy = true;
    stopPending = false;
    const token = ++epoch;
    try {
      let pair;
      if (mode === 'deploy') {
        await generate();
        pair = await readKey();
      }
      if (mode === 'key') {
        pair = await readKey();
        if (!pair) throw fail('请先生成 SSH 密钥');
      }
      if (token !== epoch) throw fail('SSH 连接已取消');

      let matchedUsername = username;
      if (mode === 'deploy') {
        const opts = { host, port, username };
        const conn = await open({ ...opts, password }, token);
        const key = pair.public.trim();
        if (!/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(key)) throw fail('SSH 公钥无效');
        const quoted = `'${key.replace(/'/g, "'\\''")}'`;
        const command = `umask 077; file="$HOME/.ssh/authorized_keys"; test -n "$HOME" && mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && touch "$file" && chmod 600 "$file" && (grep -qF ${quoted} "$file" || { test "$?" = 1 && printf '\\n%s\\n' ${quoted} >> "$file"; })`;
        const result = await exec(conn, command, false);
        if (result.code !== 0 || result.signal) throw fail('SSH 公钥部署失败');
        if (token !== epoch) throw fail('SSH 连接已取消');
        if (client === conn) client = null;
        conn.end();
        await open({ ...opts, privateKey: pair.private }, token);
      } else if (mode === 'password') {
        await open({ host, port, username, password }, token);
      } else {
        const candidates = username
          ? [username]
          : (Array.isArray(probeUsernames) && probeUsernames.length ? probeUsernames : DEFAULT_KEY_USERS);
        let lastError = null;
        let connectedUser = null;
        for (const candidate of candidates) {
          if (token !== epoch) throw fail('SSH 连接已取消');
          try {
            await open({ host, port, username: candidate, privateKey: pair.private }, token);
            connectedUser = candidate;
            break;
          } catch (error) {
            lastError = error;
            // 若是指纹变更/拒绝、网络不可达或已取消，立即停止探测，防止重复弹框
            if (error?.fatal || token !== epoch || (!error?.isAuthFailure && candidates.length === 1)) {
              throw error;
            }
            if (!error?.isAuthFailure) {
              throw error;
            }
          }
        }
        if (!connectedUser) {
          if (!username && candidates.length > 1) {
            throw fail('SSH 密钥验证失败：请确认公钥已添加到服务器，若登录用户非 root/ubuntu，请在地址栏填写 用户名@主机');
          }
          throw lastError || fail('SSH 连接失败或身份验证失败');
        }
        matchedUsername = connectedUser;
      }

      const savedMode = mode === 'deploy' ? 'key' : mode;
      let savedRecord = null;
      if (save !== false && safeStorage?.isEncryptionAvailable?.()) {
        try {
          savedRecord = await store.save({
            id: serverId || undefined,
            name,
            host,
            port,
            username: matchedUsername,
            mode: savedMode,
            password: savedMode === 'password' ? password : '',
          });
        } catch {
          // 保存失败不阻断已建立的连接
        }
      }

      activeTarget = {
        serverId: savedRecord?.id || serverId || null,
        name: savedRecord?.name || (typeof name === 'string' && name.trim()) || `${host}:${port}`,
        host,
        port,
        username: matchedUsername,
        mode: savedMode,
      };
      emit({ type: 'connected', status: getStatus() });
      return { host, port, username: matchedUsername };
    } catch (error) {
      activeTarget = null;
      if (client) {
        const current = client;
        client = null;
        current.end();
      }
      if (error?.sshUserMessage) throw error;
      throw fail('SSH 连接失败');
    } finally {
      busy = false;
    }
  }

  async function listServers() {
    const items = await store.list();
    const isMatch = (item) => {
      if (!client || !activeTarget) return false;
      if (activeTarget.serverId && item.id === activeTarget.serverId) return true;
      return item.host.toLowerCase() === activeTarget.host.toLowerCase()
        && item.port === activeTarget.port
        && item.username === activeTarget.username
        && item.mode === activeTarget.mode;
    };
    return items.map((item) => ({ ...item, connected: isMatch(item) }));
  }

  async function connectSaved(serverId) {
    const record = await store.getSecret(serverId);
    if (!record) throw fail('未找到已保存的服务器');
    if (record.mode === 'password' && !record.password) {
      throw fail('该服务器未保存密码，请在远程连接页面重新输入');
    }
    await connect({
      host: record.host,
      port: record.port,
      username: record.username,
      password: record.mode === 'password' ? record.password : undefined,
      mode: record.mode,
      name: record.name,
      serverId: record.id,
      save: true,
    });
    return getStatus();
  }

  async function deleteServer(serverId) {
    await store.remove(serverId);
    if (activeTarget?.serverId === serverId) {
      activeTarget = { ...activeTarget, serverId: null };
    }
    return listServers();
  }

  async function run(command) {
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw fail('SSH 命令无效');
    if (!client || busy) throw fail('SSH 尚未连接或正在执行任务');
    busy = true;
    stopPending = false;
    try {
      return await exec(client, command, true);
    } finally {
      busy = false;
    }
  }

  function stop() {
    stopPending = true;
    if (channel) {
      channel.close();
      channel = null;
    }
  }

  function execCapture(command, { cwd = '', timeoutMs = 60_000, maxOutputBytes = MAX_EXEC_OUTPUT_BYTES, signal } = {}) {
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
      return Promise.reject(fail('SSH 命令无效'));
    }
    const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
    if (cleanCwd.includes('\0')) return Promise.reject(fail('远程工作目录无效'));
    if (signal?.aborted) return Promise.reject(fail('SSH 命令已取消'));

    let conn;
    let target;
    try {
      ({ conn, target } = requireConnected());
    } catch (err) {
      return Promise.reject(err);
    }

    const boundedTimeout = Math.min(300_000, Math.max(1_000, Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : 60_000));
    const boundedMaxBytes = Math.min(MAX_EXEC_OUTPUT_BYTES * 2, Math.max(1_024, Number.isFinite(Number(maxOutputBytes)) ? Number(maxOutputBytes) : MAX_EXEC_OUTPUT_BYTES));
    const finalCommand = cleanCwd ? `cd ${shellSingleQuote(cleanCwd)} && ${command}` : command;
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      conn.exec(finalCommand, (error, stream) => {
        if (error) return reject(fail('SSH 命令启动失败'));
        activeAgentStreams.add(stream);
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let truncated = false;
        let stdoutBytes = 0;
        let stderrBytes = 0;
        const stdoutChunks = [];
        const stderrChunks = [];
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');

        const pushChunk = (isErr, text) => {
          if (!text) return;
          const bytes = Buffer.byteLength(text, 'utf8');
          if (isErr) {
            if (stderrBytes >= boundedMaxBytes) { truncated = true; return; }
            const remaining = boundedMaxBytes - stderrBytes;
            if (bytes > remaining) {
              stderrChunks.push(text.slice(0, Math.max(0, remaining)));
              stderrBytes = boundedMaxBytes;
              truncated = true;
            } else {
              stderrChunks.push(text);
              stderrBytes += bytes;
            }
          } else {
            if (stdoutBytes >= boundedMaxBytes) { truncated = true; return; }
            const remaining = boundedMaxBytes - stdoutBytes;
            if (bytes > remaining) {
              stdoutChunks.push(text.slice(0, Math.max(0, remaining)));
              stdoutBytes = boundedMaxBytes;
              truncated = true;
            } else {
              stdoutChunks.push(text);
              stdoutBytes += bytes;
            }
          }
        };

        const finish = (code, exitSignal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          activeAgentStreams.delete(stream);
          pushChunk(false, stdoutDecoder.end());
          pushChunk(true, stderrDecoder.end());
          if (aborted) {
            reject(fail('SSH 命令已取消'));
            return;
          }
          resolve({
            target,
            command,
            cwd: cleanCwd || null,
            exitCode: code ?? null,
            signal: exitSignal ?? null,
            timedOut,
            durationMs: Date.now() - startedAt,
            stdout: stdoutChunks.join(''),
            stderr: stderrChunks.join(''),
            truncated,
          });
        };

        const closeStream = () => {
          try { stream.close?.(); } catch {}
          try { stream.destroy?.(); } catch {}
        };

        const onAbort = () => {
          aborted = true;
          closeStream();
          finish(null, 'ABORTED');
        };

        const timer = setTimeout(() => {
          timedOut = true;
          closeStream();
          finish(null, 'TIMEOUT');
        }, boundedTimeout);
        timer.unref?.();

        signal?.addEventListener('abort', onAbort, { once: true });
        stream.on('data', (chunk) => pushChunk(false, stdoutDecoder.write(chunk)));
        stream.stderr.on('data', (chunk) => pushChunk(true, stderrDecoder.write(chunk)));
        stream.on('error', () => {
          if (!settled) {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            activeAgentStreams.delete(stream);
            settled = true;
            reject(fail('SSH 命令执行失败'));
          }
        });
        stream.on('close', (code, exitSignal) => finish(code, exitSignal));
        stream.end();
        if (client !== conn) closeStream();
      });
    });
  }

  async function readRemoteFile(remotePath, { maxBytes = 128 * 1024 } = {}) {
    const limit = Math.min(MAX_READ_FILE_BYTES, Math.max(1024, Number.isFinite(Number(maxBytes)) ? Math.floor(Number(maxBytes)) : 128 * 1024));
    return withSftp(async (sftp, target) => {
      const resolved = await resolveRemotePath(sftp, remotePath);
      const stats = await sftpCall(sftp, 'stat', resolved);
      if (!stats.isFile()) throw fail(`远程路径不是普通文件：${resolved}`);
      const chunks = [];
      let total = 0;
      let truncated = false;
      await new Promise((resolve, reject) => {
        const readStream = sftp.createReadStream(resolved, { start: 0, end: Math.max(0, limit - 1) });
        if (stats.size > limit) truncated = true;
        readStream.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (total + buf.length > limit) {
            chunks.push(buf.subarray(0, limit - total));
            total = limit;
            truncated = true;
            readStream.destroy();
            resolve();
            return;
          }
          chunks.push(buf);
          total += buf.length;
        });
        readStream.on('error', reject);
        readStream.on('end', resolve);
        readStream.on('close', resolve);
      });
      return {
        target,
        path: resolved,
        size: stats.size,
        truncated,
        content: Buffer.concat(chunks).toString('utf8'),
      };
    });
  }

  async function writeRemoteFile(remotePath, content, { mkdirp = true } = {}) {
    if (typeof content !== 'string') throw fail('写入内容必须是文本字符串');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WRITE_FILE_BYTES) throw fail(`写入内容超过上限（最大 ${MAX_WRITE_FILE_BYTES} 字节）`);
    return withSftp(async (sftp, target) => {
      const resolved = await resolveRemotePath(sftp, remotePath);
      if (mkdirp) {
        await ensureRemoteDir(sftp, path.posix.dirname(resolved));
      }
      await new Promise((resolve, reject) => {
        const writeStream = sftp.createWriteStream(resolved);
        writeStream.on('error', reject);
        writeStream.on('close', resolve);
        writeStream.end(content, 'utf8');
      });
      return { target, path: resolved, bytes };
    });
  }

  async function uploadPath(localPath, remotePath, { exclude } = {}) {
    if (typeof localPath !== 'string' || !localPath.trim()) throw fail('本地路径无效');
    const localAbs = path.resolve(localPath);
    const localStat = await fs.lstat(localAbs).catch(() => null);
    if (!localStat) throw fail(`本地路径不存在：${localAbs}`);
    if (localStat.isSymbolicLink()) throw fail('出于安全考虑，暂不支持直接上传符号链接');

    const skipNames = new Set(DEFAULT_UPLOAD_EXCLUDES);
    if (Array.isArray(exclude)) {
      for (const name of exclude) {
        if (typeof name === 'string' && name.trim()) skipNames.add(name.trim());
      }
    }

    return withSftp(async (sftp, target) => {
      const resolvedRemote = await resolveRemotePath(sftp, remotePath);
      if (localStat.isFile()) {
        if (localStat.size > MAX_UPLOAD_TOTAL_BYTES) throw fail('单文件超过 100 MiB 上传上限');
        await ensureRemoteDir(sftp, path.posix.dirname(resolvedRemote));
        await pipeline(createReadStream(localAbs), sftp.createWriteStream(resolvedRemote));
        return {
          target,
          type: 'file',
          localPath: localAbs,
          remotePath: resolvedRemote,
          filesUploaded: 1,
          skippedCount: 0,
          totalBytes: localStat.size,
        };
      }
      if (!localStat.isDirectory()) throw fail('仅支持上传普通文件或目录');

      let filesUploaded = 0;
      let skippedCount = 0;
      let totalBytes = 0;

      const walk = async (curLocal, curRemote) => {
        await ensureRemoteDir(sftp, curRemote);
        const entries = await fs.readdir(curLocal, { withFileTypes: true });
        for (const entry of entries) {
          if (skipNames.has(entry.name) || entry.isSymbolicLink()) {
            skippedCount++;
            continue;
          }
          const nextLocal = path.join(curLocal, entry.name);
          const nextRemote = path.posix.join(curRemote, entry.name);
          if (entry.isDirectory()) {
            await walk(nextLocal, nextRemote);
          } else if (entry.isFile()) {
            const st = await fs.stat(nextLocal);
            if (filesUploaded >= MAX_UPLOAD_FILES) throw fail(`上传文件数量超过上限（${MAX_UPLOAD_FILES}）`);
            if (totalBytes + st.size > MAX_UPLOAD_TOTAL_BYTES) throw fail('目录上传总大小超过 100 MiB 上限');
            await pipeline(createReadStream(nextLocal), sftp.createWriteStream(nextRemote));
            filesUploaded++;
            totalBytes += st.size;
          } else {
            skippedCount++;
          }
        }
      };

      await walk(localAbs, resolvedRemote);
      return {
        target,
        type: 'directory',
        localPath: localAbs,
        remotePath: resolvedRemote,
        filesUploaded,
        skippedCount,
        totalBytes,
      };
    });
  }

  async function downloadFile(remotePath, localPath) {
    if (typeof localPath !== 'string' || !localPath.trim()) throw fail('本地保存路径无效');
    const localAbs = path.resolve(localPath);
    return withSftp(async (sftp, target) => {
      const resolvedRemote = await resolveRemotePath(sftp, remotePath);
      const stats = await sftpCall(sftp, 'stat', resolvedRemote);
      if (!stats.isFile()) throw fail(`远程路径不是普通文件：${resolvedRemote}`);
      if (stats.size > MAX_DOWNLOAD_BYTES) throw fail('远程文件超过 50 MiB 下载上限');
      await fs.mkdir(path.dirname(localAbs), { recursive: true });
      await pipeline(sftp.createReadStream(resolvedRemote), createWriteStream(localAbs));
      return {
        target,
        remotePath: resolvedRemote,
        localPath: localAbs,
        bytes: stats.size,
      };
    });
  }

  function disconnect() {
    ++epoch;
    stop();
    cleanupAgentResources();
    activeTarget = null;
    if (client) {
      const current = client;
      client = null;
      current.end();
      emit({ type: 'closed' });
    }
  }

  return {
    generate,
    publicKey,
    connect,
    connectSaved,
    listServers,
    deleteServer,
    status: getStatus,
    isBusy: () => Boolean(busy || channel || activeAgentStreams.size > 0 || activeSftpSessions.size > 0),
    run,
    execCapture,
    readRemoteFile,
    writeRemoteFile,
    uploadPath,
    downloadFile,
    stop,
    disconnect,
  };
}
