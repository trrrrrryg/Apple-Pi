import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const VALID_MODES = new Set(['password', 'key']);

function userError(message) {
  return Object.assign(new Error(message), { sshUserMessage: true });
}

function makeServerId(host, port, mode, username) {
  return createHash('sha256')
    .update(JSON.stringify([host.toLowerCase(), port, mode, username || '']))
    .digest('hex')
    .slice(0, 16);
}

export function sanitizeServer(record) {
  if (!record || typeof record !== 'object') return null;
  return {
    id: record.id,
    name: record.name || `${record.host}:${record.port}`,
    host: record.host,
    port: record.port,
    username: record.username,
    mode: record.mode,
    hasPassword: Boolean(record.password),
    createdAt: record.createdAt || 0,
    lastConnectedAt: record.lastConnectedAt || 0,
  };
}

export function createSshServerStore({ directory, safeStorage }) {
  const storePath = path.join(directory, 'ssh-servers.enc');

  function ensureCrypto() {
    if (!safeStorage?.isEncryptionAvailable?.()) {
      throw userError('系统安全存储不可用');
    }
  }

  async function readAll() {
    let raw;
    try {
      raw = await fs.readFile(storePath);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw userError('读取已保存服务器失败');
    }
    ensureCrypto();
    try {
      const parsed = JSON.parse(safeStorage.decryptString(raw));
      if (!Array.isArray(parsed)) throw new Error('invalid');
      return parsed.filter((item) => item && typeof item.id === 'string' && typeof item.host === 'string' && Number.isInteger(item.port) && VALID_MODES.has(item.mode));
    } catch {
      throw userError('读取已保存服务器失败');
    }
  }

  async function writeAll(records) {
    ensureCrypto();
    await fs.mkdir(directory, { recursive: true });
    const encrypted = safeStorage.encryptString(JSON.stringify(records));
    const tmpPath = path.join(directory, `ssh-servers.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.writeFile(tmpPath, encrypted, { mode: 0o600 });
      await fs.rename(tmpPath, storePath);
    } catch {
      await fs.unlink(tmpPath).catch(() => {});
      throw userError('保存服务器信息失败');
    }
  }

  async function list() {
    const records = await readAll();
    return records
      .sort((a, b) => (b.lastConnectedAt || 0) - (a.lastConnectedAt || 0))
      .map(sanitizeServer);
  }

  async function getSecret(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const records = await readAll();
    return records.find((item) => item.id === id) || null;
  }

  async function save(entry = {}) {
    const host = typeof entry.host === 'string' ? entry.host.trim() : '';
    const port = Number(entry.port ?? 22);
    const username = typeof entry.username === 'string' ? entry.username.trim() : '';
    const mode = entry.mode === 'password' ? 'password' : entry.mode === 'key' ? 'key' : '';
    if (!host || /[\s\x00-\x1f]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !username || /[\x00-\x1f]/.test(username) || !mode) {
      throw userError('SSH 服务器信息无效');
    }
    const now = Date.now();
    const records = await readAll();
    const hostLower = host.toLowerCase();
    let idx = -1;
    if (entry.id) idx = records.findIndex((item) => item.id === entry.id);
    if (idx < 0) {
      idx = records.findIndex((item) =>
        item.host.toLowerCase() === hostLower
        && item.port === port
        && item.mode === mode
        && (mode === 'key' || item.username === username));
    }
    const existing = idx >= 0 ? records[idx] : null;
    const cleanName = typeof entry.name === 'string' && entry.name.trim()
      ? entry.name.trim().slice(0, 64)
      : (existing?.name || `${host}:${port}`);
    const password = mode === 'password'
      ? (typeof entry.password === 'string' && entry.password ? entry.password : (existing?.password || ''))
      : '';
    const record = {
      id: existing?.id || makeServerId(host, port, mode, username),
      name: cleanName,
      host,
      port,
      username,
      mode,
      password,
      createdAt: existing?.createdAt || now,
      lastConnectedAt: now,
    };
    if (idx >= 0) records[idx] = record;
    else records.push(record);
    await writeAll(records);
    return sanitizeServer(record);
  }

  async function remove(id) {
    if (typeof id !== 'string' || !id.trim()) return { removed: false };
    const records = await readAll();
    const next = records.filter((item) => item.id !== id);
    if (next.length === records.length) return { removed: false };
    await writeAll(next);
    return { removed: true };
  }

  return { list, getSecret, save, remove };
}
