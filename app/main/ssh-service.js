import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import ssh2 from 'ssh2';
import { createSshServerStore } from './ssh-server-store.js';

const { Client, utils } = ssh2;
const DEFAULT_KEY_USERS = ['root', 'ubuntu', 'admin', 'ec2-user', 'debian', 'centos'];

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

  function disconnect() {
    ++epoch;
    stop();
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
    run,
    stop,
    disconnect,
  };
}
