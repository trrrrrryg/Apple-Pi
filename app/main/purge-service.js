import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const defaults = { autoStart: false, allowAgent: false, enabled: false, personaId: '' };
const validId = id => typeof id === 'string' && id.length <= 128 &&
  !/[\\/:*?"<>|\x00-\x1f]/.test(id) && !id.includes('..') && !/^(active|\.)$/i.test(id);

async function readLocal(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('文件不可用');
  return (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '');
}

async function installation(file) {
  if (!file || !path.isAbsolute(file) || path.basename(file).toLowerCase() !== 'agent-purge.exe') return null;
  try {
    const exe = await fs.realpath(file);
    if (path.basename(exe).toLowerCase() !== 'agent-purge.exe' || !(await fs.stat(exe)).isFile()) return null;
    const dir = path.dirname(exe);
    const pkg = JSON.parse(await readLocal(path.join(dir, 'package.json')));
    if (pkg.name !== 'agent-purge' || !(await fs.lstat(path.join(dir,'bin','agent-purge.mjs'))).isFile()) return null;
    return { path: exe, version: String(pkg.version || '').slice(0, 40) };
  } catch { return null; }
}

export class PurgeService {
  #settings = { ...defaults };
  #writes = Promise.resolve();
  #launch = null;
  constructor({ dataDir, home = process.env.AGENT_PURGE_HOME || path.join(os.homedir(), '.agent-purge'),
    notify = () => {}, spawnProcess = spawn, candidates = [
      'D:/agent-purge/agent-purge.exe',
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'Programs','agent-purge','agent-purge.exe'),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles,'agent-purge','agent-purge.exe')
    ] }) {
    this.file = path.join(dataDir, 'purge-settings.json');
    this.home = home;
    this.candidates = candidates;
    this.spawnProcess = spawnProcess;
    this.notify = notify;
    try {
      const saved = JSON.parse(readFileSync(this.file,'utf8'));
      for (const key of Object.keys(defaults)) {
        if (key === 'personaId' ? validId(saved[key]) : typeof saved[key] === 'boolean') this.#settings[key] = saved[key];
      }
      if (typeof saved.path === 'string') this.#settings.path = saved.path;
    } catch { /* First launch or unreadable preferences: opt out. */ }
  }

  get allowAgent() { return this.#settings.allowAgent; }
  get autoStart() { return this.#settings.autoStart; }

  async #find() {
    for (const file of this.#settings.path ? [this.#settings.path] : this.candidates) {
      const found = await installation(file);
      if (found) return found;
    }
    return null;
  }

  async #online() {
    try {
      const { port, pid } = JSON.parse(await readLocal(path.join(this.home, 'web-instance.json')));
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(pid) || pid <= 0) return false;
      const response = await fetch('http://127.0.0.1:' + port + '/api/instance', {
        redirect: 'error', signal: AbortSignal.timeout(1500)
      });
      if (!response.ok) return false;
      const info = await response.json();
      return info.app === 'agent-purge' && info.pid === pid && info.port === port;
    } catch { return false; }
  }

  async #global() {
    try {
      const state = JSON.parse(await readLocal(path.join(this.home,'state.json')));
      return { activeId: validId(state.persona) ? state.persona : '', paused: state.default?.mode === 'off',
        targets: Object.entries(state.armed || {}).filter(([,methods]) =>
          Array.isArray(methods) && methods.some(method => method !== 'project')
        ).map(([id]) => ({ id, name: id === 'pi-desktop' ? 'PI-Desktop' : id, active: true })) };
    } catch { return { activeId: '', paused: true, targets: [], unavailable: true }; }
  }

  async #persona(id) {
    if (!id || !validId(id)) return null;
    try {
      const text = await readLocal(path.join(this.home,'personas', id + '.md'));
      const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      const fields = Object.create(null);
      for (const line of (front?.[1] || '').split(/\r?\n/)) {
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (kv) fields[kv[1]] = kv[2].trim().replace(/^["']|["']$/g,'');
      }
      const body = text.slice(front?.[0].length || 0).trim();
      if (!body) return null;
      return { body, order: Number(fields.order) || 0, meta: { id, name: (fields.name || id).slice(0,128),
        description: (fields.description || fields.desc || '').slice(0,300), chars: body.length } };
    } catch { return null; }
  }

  async #library() {
    const files = await fs.readdir(path.join(this.home,'personas'), { withFileTypes: true }).catch(() => []);
    const list = await Promise.all(files.filter(f => f.isFile() && !f.name.startsWith('.') && f.name.endsWith('.md'))
      .map(f => this.#persona(f.name.slice(0,-3))));
    return list.filter(Boolean).sort((a,b) => a.order - b.order || a.meta.name.localeCompare(b.meta.name,'zh')).map(p => p.meta);
  }

  async status() {
    const [app, running, global, personas] = await Promise.all([this.#find(),this.#online(),this.#global(),this.#library()]);
    const missing = !personas.some(p => p.id === (this.#settings.personaId || global.activeId));
    return { ...defaults, ...this.#settings, installed: !!app, running, version: app?.version || '', path: app?.path || '',
      activeId: global.activeId, paused: global.paused, targets: global.targets, personas,
      warning: global.unavailable ? '无法读取本机配置，请先打开原控制台完成人设设置。' :
        missing ? '当前人设不可用，请重新选择。' : '' };
  }

  async supplement(cwd) {
    if (!this.#settings.enabled) return '';
    const global = await this.#global();
    if (global.paused) return '';
    const selected = await this.#persona(this.#settings.personaId || global.activeId);
    if (!selected || !this.#settings.enabled) return '';
    return selected.body.replaceAll('{{cwd}}', () => String(cwd || '').replaceAll('\\','/'));
  }

  #queue(fn) {
    const result = this.#writes.then(fn);
    this.#writes = result.catch(() => {});
    return result;
  }

  async #persist(patch) {
    const next = { ...this.#settings, ...patch };
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.' + process.pid + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(next,null,2), {mode: 0o600});
    await fs.rename(tmp,this.file);
    this.#settings = next;
  }

  async locate(file) {
    const app = await installation(file);
    if (!app) throw Error('请选择完整安装目录中的 agent-purge.exe。');
    await this.#queue(() => this.#persist({ path: app.path }));
    return this.status();
  }

  async save(patch, { agent = false } = {}) {
    await this.#queue(async () => {
      if (agent && !this.allowAgent) throw Error('未授权 Agent 调整 Purge。');
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) throw Error('请提供设置项。');
      for (const [key,value] of Object.entries(patch)) {
        if (!Object.hasOwn(defaults,key) || (agent && key === 'allowAgent') ||
            (key === 'personaId' ? !validId(value) : typeof value !== 'boolean')) throw Error('无效的 Purge 设置。');
      }
      if (patch.personaId || patch.enabled === true || (patch.personaId === '' && this.#settings.enabled)) {
        const id = (patch.personaId ?? this.#settings.personaId) || (await this.#global()).activeId;
        if (!(await this.#library()).some(p => p.id === id)) throw Error('该人设不存在，请刷新后重新选择。');
      }
      await this.#persist(patch);
    });
    if (agent) this.notify();
    return this.status();
  }

  async #run(desktop, agent) {
    const app = await this.#find();
    if (!app) throw Error('请先选择 agent-purge 安装位置。');
    if (!desktop && await this.#online()) return;
    if (agent && !this.allowAgent) throw Error('未授权 Agent 调整 Purge。');
    const args = desktop ? ['web','--desktop'] : ['web','--no-open','--no-desktop','--no-auto-exit'];
    await new Promise((resolve,reject) => {
      const child = this.spawnProcess(app.path, args, { cwd:path.dirname(app.path), shell:false, windowsHide:!desktop,
        detached:true, stdio:'ignore', env:{...process.env,AGENT_PURGE_HOME:this.home} });
      child.once('error', () => reject(Error('无法启动 agent-purge，请检查安装目录。')));
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    const end = Date.now() + 10000;
    do {
      if (await this.#online()) return;
      await delay(250);
    } while (Date.now() < end);
    throw Error('服务尚未就绪，请稍后刷新或检查原控制台。');
  }

  async start({ desktop = false, agent = false } = {}) {
    if (agent && (!this.allowAgent || desktop)) throw Error('未授权 Agent 调整 Purge。');
    if (desktop && this.#launch) await this.#launch;
    this.#launch ??= this.#run(desktop,agent).finally(() => { this.#launch = null; });
    await this.#launch;
    if (agent) this.notify();
    return this.status();
  }
}

export function registerPurgeIpc(ipc, service, dialog, getWindow) {
  ipc.handle('purge:status', () => service.status());
  ipc.handle('purge:start', () => service.start());
  ipc.handle('purge:open', () => service.start({ desktop:true }));
  ipc.handle('purge:save', (_event, patch) => service.save(patch));
  ipc.handle('purge:locate', async () => {
    const result = await dialog.showOpenDialog(getWindow(), { title:'选择 agent-purge.exe', properties:['openFile'],
      filters:[{name:'agent-purge.exe',extensions:['exe']}] });
    return result.canceled ? service.status() : service.locate(result.filePaths[0]);
  });
}
