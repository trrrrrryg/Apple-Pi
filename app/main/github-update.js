import { EventEmitter } from 'node:events';
import { createHash, createPublicKey, verify, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, open, readdir, rm, rename, stat } from 'node:fs/promises';
import path from 'node:path';

export const repository = 'trrrrrryg/Apple-Pi';
export const releasesUrl = 'https://github.com/' + repository + '/releases';
const api = 'https://api.github.com/repos/' + repository + '/releases?per_page=100';
const maxBytes = 1024 ** 3;
const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;

export function newer(a, b) {
  if (!versionPattern.test(a) || !versionPattern.test(b)) return false;
  const left = a.split('.'), right = b.split('.');
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return Number(left[i]) > Number(right[i]);
  }
  return false;
}

export function selectRelease(list, current) {
  if (!Array.isArray(list)) throw Error('GitHub 发布信息无效');
  let best = null;
  for (const item of list) {
    if (!item || item.draft || item.prerelease || !Array.isArray(item.assets)) continue;
    const tag = String(item.tag_name);
    if (!/^(stable-)?v?\d+\.\d+\.\d+$/.test(tag)) continue;
    const version = tag.replace(/^(?:stable-)?v?/, '');
    if (!newer(version, best?.version || current)) continue;
    const name = 'ApplePi-Full-' + version + '-win-x64.exe';
    const binary = item.assets.find(a => a.name === name);
    const signature = item.assets.find(a => a.name === name + '.sig');
    if (!signature || !binary || !Number.isSafeInteger(binary.size) || binary.size <= 0 || binary.size > maxBytes) continue;
    best = {version, name, size:binary.size, url:releasesUrl + '/download/' + tag + '/' + name,
      releaseNotes:String(item.body || '').slice(0, 32000), releaseDate:item.published_at || null};
  }
  return best;
}

export function signedMessage(name, size, digest) {
  return Buffer.from(['ApplePi-Windows-x64-stable', name, size, digest].join('\n'));
}

// The helper has no dependency on the installed directory. It waits for Electron's
// PID and validates the exact bytes again before handing off to the visible NSIS wizard.
export function launchAfterExit(file, digest, restart) {
  const helper = path.join(process.resourcesPath, 'tools', 'UpdateHandoff.exe');
  const child = spawn(helper, [String(process.pid),file,digest,restart ? 'now' : 'later'], {
    detached:true, windowsHide:true, stdio:'ignore', cwd:path.dirname(file)
  });
  child.once('error', error => console.error('无法打开安装程序', error.message));
  child.unref();
  return !!child.pid;
}

export class GithubUpdater extends EventEmitter {
  constructor({current, publicKey, directory, request, launch = launchAfterExit}) {
    super();
    this.key = createPublicKey(publicKey);
    if (this.key.asymmetricKeyType !== 'ed25519') throw Error('无效的更新公钥');
    Object.assign(this,{current,directory,request,launch});
  }

  async get(url, timeout = 20000) {
    const response = await this.request(url, {headers:{'User-Agent':'ApplePi-Desktop/' + this.current},
      cache:'no-store', credentials:'omit', signal:AbortSignal.timeout(timeout)});
    if (!response.ok) throw Error('GitHub 请求失败 (' + response.status + ')');
    if (response.url && new URL(response.url).protocol !== 'https:') throw Error('更新连接不安全');
    return response;
  }

  async checkForUpdates() {
    if (this.pendingCheck) return this.pendingCheck;
    if (this.busy || this.ready) return {updateInfo:this.release};
    this.pendingCheck = this.check().finally(() => { this.pendingCheck = null; });
    return this.pendingCheck;
  }

  async check() {
    this.emit('checking-for-update');
    try {
      const list = await (await this.get(api)).json();
      this.release = selectRelease(list, this.current);
      this.emit(this.release ? 'update-available' : 'update-not-available', this.release);
      return {updateInfo:this.release};
    } catch (error) {
      this.emit('error', error);
      throw error;
    }
  }

  async downloadUpdate() {
    if (this.busy || this.pendingCheck || this.ready || !this.release) throw Error('请先检查可用更新');
    this.busy = true;
    const {name, url, size, version} = this.release;
    const partial = path.join(this.directory,randomUUID() + '.part');
    const file = path.join(this.directory,name);
    try {
      await mkdir(this.directory,{recursive:true});
      const signatureResponse = await this.get(url + '.sig');
      let signature = '';
      for await (const chunk of signatureResponse.body) {
        signature += Buffer.from(chunk).toString('utf8');
        if (signature.length > 128) throw Error('更新签名过长');
      }
      signature = signature.trim();
      if (!/^[A-Za-z0-9+/]{86}==$/.test(signature)) throw Error('更新签名格式无效');
      const response = await this.get(url, 30 * 60 * 1000);
      const hash = createHash('sha256');
      const out = await open(partial,'wx');
      let received = 0, last = 0;
      try {
        for await (const chunk of response.body) {
          received += chunk.length;
          if (received > size) throw Error('安装包大小不符');
          hash.update(chunk);
          await out.writeFile(chunk);
          if (Date.now() - last > 150 || received === size) {
            last = Date.now();
            this.emit('download-progress',{percent:received * 100 / size,transferred:received,total:size});
          }
        }
      } finally { await out.close(); }
      const digest = hash.digest('hex');
      if (received !== size || !verify(null, signedMessage(name,size,digest),this.key,Buffer.from(signature,'base64'))) {
        throw Error('安装包签名验证失败，请重新下载');
      }
      await rename(partial,file);
      this.ready = {file,digest};
      this.emit('update-downloaded',{version});
    } catch (error) {
      await rm(partial,{force:true}).catch(() => {});
      this.emit('error',error);
      throw error;
    } finally { this.busy = false; }
  }

  async pruneStaleInstallers({ now = Date.now(), partMaxAgeMs = 3600_000 } = {}) {
    let entries;
    try {
      entries = await readdir(this.directory);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    const removed = [];
    for (const name of entries) {
      const fullPath = path.join(this.directory, name);
      if (this.ready?.file && path.resolve(this.ready.file) === path.resolve(fullPath)) continue;
      if (name.endsWith('.part')) {
        try {
          const info = await stat(fullPath);
          if (now - info.mtimeMs >= partMaxAgeMs) {
            await rm(fullPath, { force: true });
            removed.push(name);
          }
        } catch {}
        continue;
      }
      const match = /^ApplePi-Full-(\d+\.\d+\.\d+)-win-x64\.exe$/i.exec(name);
      if (!match) continue;
      if (!newer(match[1], this.current)) {
        try {
          await rm(fullPath, { force: true });
          removed.push(name);
        } catch {}
      }
    }
    return removed;
  }

  installAfterExit(restart) {
    if (!this.ready) return false;
    const {file,digest} = this.ready;
    if (!this.launch(file,digest,restart)) return false;
    this.ready = null;
    return true;
  }
}
