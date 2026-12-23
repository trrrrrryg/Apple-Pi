import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import ssh2 from 'ssh2';
const { Client, utils } = ssh2;

export function createSshService({ directory, safeStorage, confirmHost, notify = () => {} }) {
  const keyPath = path.join(directory, 'ssh-identity.enc');
  let client = null, channel = null, busy = false, epoch = 0, generating = null;
  let stopPending = false;
  const emit = (event) => { try { notify(event); } catch {} };
  const fail = (message) => new Error(message);
  async function readKey() {
    try {
      const data = await fs.readFile(keyPath);
      if (!safeStorage.isEncryptionAvailable()) throw fail('系统安全存储不可用');
      const pair = JSON.parse(safeStorage.decryptString(data));
      if (typeof pair.private !== 'string' || typeof pair.public !== 'string') throw new Error();
      return pair;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.message === '系统安全存储不可用') throw error;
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
      try { await fs.writeFile(keyPath, safeStorage.encryptString(JSON.stringify(pair)), { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code !== 'EEXIST') throw fail('保存 SSH 密钥失败'); }
      const saved = await readKey();
      if (!saved) throw fail('保存 SSH 密钥失败');
      return saved.public.trim();
    })().catch(error => {
      if (error instanceof Error && /^[\u4e00-\u9fffSSH ]+$/.test(error.message)) throw error;
      throw fail('生成 SSH 密钥失败');
    }).finally(() => { generating = null; });
    return generating;
  }
  async function publicKey() { return (await readKey())?.public.trim() || ''; }
  async function pin(host, port, key, token) {
    const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
    const name = createHash('sha256').update(JSON.stringify([host.toLowerCase(), port])).digest('hex');
    const file = path.join(directory, `ssh-host-${name}.pin`);
    try {
      const previous = await fs.readFile(file, 'utf8');
      if (previous !== fingerprint) return 'changed';
      return token === epoch;
    } catch (error) { if (error.code !== 'ENOENT') return false; }
    if (!(await confirmHost({ host, port, fingerprint })) || token !== epoch) return false;
    await fs.mkdir(directory, { recursive: true });
    try { await fs.writeFile(file, fingerprint, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') return false; }
    return token === epoch && await fs.readFile(file, 'utf8') === fingerprint;
  }
  function open(options, token) {
    return new Promise((resolve, reject) => {
      const conn = new Client(); client = conn;
      let settled = false, authenticated = false, reason = '';
      const rejectOnce = (err) => {
        if (settled) return;
        settled = true;
        const issue = reason || ({ENOTFOUND:'无法解析主机名',ECONNREFUSED:'服务器拒绝连接',ETIMEDOUT:'连接超时'})[err?.code];
        reject(fail(token !== epoch ? 'SSH 连接已取消' : issue ? 'SSH 连接失败：' + issue : 'SSH 连接失败或身份验证失败'));
      };
      conn.on('error', rejectOnce);
      conn.on('close', () => {
        rejectOnce();
        if (client === conn) {
          client = null; channel = null;
          if (authenticated) emit({ type: 'closed' });
        }
      });
      conn.on('ready', () => {
        if (token !== epoch) { conn.end(); return rejectOnce(); }
        authenticated = true; settled = true; resolve(conn);
      });
      try {
        conn.connect({ ...options, readyTimeout: 60000, keepaliveInterval: 15000, hostVerifier: (key, callback) => {
          pin(options.host, options.port, key, token).then(result => {
            if (result === 'changed') reason = '服务器指纹已变化，已阻止连接，请向管理员核实';
            else if (!result) reason = '未信任服务器指纹';
            callback(result === true && token === epoch && client === conn);
          }, () => callback(false));
        } });
      } catch { rejectOnce(); conn.end(); }
    });
  }
  function exec(conn, command, output) {
    return new Promise((resolve, reject) => {
      conn.exec(command, (error, stream) => {
        if (error) return reject(fail('SSH 命令启动失败'));
        channel = stream;
        let ended = false;
        for (const [name, source] of [['stdout',stream],['stderr',stream.stderr]]) {
          const decoder = new StringDecoder('utf8');
          const write = data => { if (output && data && client === conn) emit({type:'output',data,stream:name}); };
          source.on('data', data => write(decoder.write(data)));
          source.on('end', () => write(decoder.end()));
        }
        stream.on('error', () => { if (!ended) { ended = true; reject(fail('SSH 命令执行失败')); } });
        stream.on('close', (code, signal) => { if (channel === stream) channel = null; if (!ended) { ended = true; resolve({ code: code ?? null, signal: signal ?? null }); } });
        stream.end();
        if (stopPending || client !== conn) stream.close();
      });
    });
  }
  async function connect({ host, port = 22, username, password, mode } = {}) {
    if (busy || client) throw fail('已有 SSH 连接或连接正在进行');
    if (typeof host !== 'string' || !host.trim() || /[\s\x00-\x1f]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || typeof username !== 'string' || !username.trim() || /[\x00-\x1f]/.test(username) || !['password', 'key', 'deploy'].includes(mode) || ((mode === 'password' || mode === 'deploy') && (typeof password !== 'string' || !password))) throw fail('SSH 连接参数无效');
    busy = true; stopPending = false; const token = ++epoch;
    try {
      const opts = { host: host.trim(), port, username };
      let pair;
      if (mode === 'deploy') { await generate(); pair = await readKey(); }
      if (mode === 'key') { pair = await readKey(); if (!pair) throw fail('请先生成 SSH 密钥'); }
      if (token !== epoch) throw fail('SSH 连接已取消');
      if (mode === 'deploy') {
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
      }
      await open({ ...opts, ...(mode === 'password' ? { password } : { privateKey: pair.private }) }, token);
      return opts;
    } catch (error) {
      if (client) { const current = client; client = null; current.end(); }
      if (error instanceof Error && /^[\u4e00-\u9fffSSH ：，]+$/.test(error.message)) throw error;
      throw fail('SSH 连接失败');
    } finally { busy = false; }
  }
  async function run(command) {
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw fail('SSH 命令无效');
    if (!client || busy) throw fail('SSH 尚未连接或正在执行任务');
    busy = true; stopPending = false;
    try { return await exec(client, command, true); } finally { busy = false; }
  }
  function stop() {
    stopPending = true;
    if (channel) { channel.close(); channel = null; }
  }
  function disconnect() { ++epoch; stop(); if (client) { const current = client; client = null; current.end(); emit({ type: 'closed' }); } }
  return { generate, publicKey, connect, run, stop, disconnect };
}
