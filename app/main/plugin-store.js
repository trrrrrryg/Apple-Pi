import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { validName, validVersion, resources } from './plugin-catalog.js';

const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const key = name => createHash('sha256').update(name).digest('hex');
const rootDir = data => path.join(data, 'market-packages');
const packageDir = (dir,name) => path.join(dir,'node_modules',name);

// A Windows file scanner may briefly hold a handle after npm closes the staged files.
async function publishStagedPackage(temp, dir) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(temp, dir);
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
      await delay(40 * 2 ** attempt);
    }
  }
}

async function npmExecutable() {
  for (const bin of process.env.PATH.split(path.delimiter).filter(d => path.isAbsolute(d))) {
    const node = path.join(bin,process.platform === 'win32' ? 'node.exe' : 'node');
    const npm = path.join(bin,'node_modules/npm/bin/npm-cli.js');
    try {
      await Promise.all([fs.access(node), fs.access(npm)]);
      return {node,npm};
    } catch { /* Keep looking for a full Node installation. */ }
  }
  throw Error('未找到 Node.js 和 npm，请安装后重新启动苹果 Pi');
}

export function verifyLock(lock, entry) {
  const target = lock.packages?.['node_modules/' + entry.name];
  if (!target || target.version !== entry.version || target.integrity !== entry.integrity) {
    throw Error('插件版本或摘要不匹配，安装已取消');
  }
  for (const [id,pkg] of Object.entries(lock.packages)) {
    if (!id || pkg.inBundle) continue;
    if (pkg.link || !pkg.integrity || !pkg.resolved?.startsWith('https://registry.npmjs.org/')) {
      throw Error('包含未经验证的依赖，已取消安装');
    }
  }
}
export async function installFiles(dir,entry) {
  const {node,npm} = await npmExecutable();
  const common = ['--ignore-scripts','--no-audit','--no-fund','--no-bin-links','--legacy-peer-deps',
    '--allow-git=none','--registry=https://registry.npmjs.org/','--fetch-retries=1','--fetch-timeout=25000',
    '--userconfig='+path.join(dir,'empty.npmrc'),'--globalconfig='+path.join(dir,'global.npmrc')];
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|localappdata|appdata|https?_proxy|no_proxy)$/i.test(k)));
  const run = async args => {
    try {
      await promisify(execFile)(node,[npm,...args,...common],{
        cwd:dir,env,windowsHide:true,shell:false,timeout:120000,maxBuffer:1024 * 1024,
      });
    } catch (e) {
      throw Error(e.killed ? '安装超时，请稍后重试' : 'npm 下载失败，请检查网络与 Node.js 环境 ' + (e.stderr?.match(/npm error code (\w+)/i)?.[1] || ''));
    }
  };
  await fs.writeFile(path.join(dir,'package.json'),JSON.stringify({private:true,dependencies:{[entry.name]:entry.version}}));
  await run(['install','--package-lock-only']);
  verifyLock(await read(path.join(dir,'package-lock.json')),entry);
  await run(['ci']);
}

async function records(root) {
  const folders = await fs.readdir(root,{withFileTypes:true}).catch(e => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  const items = [];
  for (const folder of folders) {
    if (!folder.isDirectory() || !/^[0-9a-f]{64}$/.test(folder.name)) continue;
    const dir = path.join(root,folder.name);
    try {
      const meta = await read(path.join(dir,'entry.json'));
      if (!validName(meta.name) || key(meta.name) !== folder.name || !validVersion(meta.version)) continue;
      const enabled = await fs.access(path.join(dir,'enabled')).then(()=>true,()=>false);
      items.push({...meta,enabled});
    } catch { /* A missing or broken entry must not block starting a session. */ }
  }
  return items;
}

export async function marketPaths(data) {
  const root = rootDir(data);
  try {
    return (await records(root)).filter(x=>x.enabled).map(x=>packageDir(path.join(root,key(x.name)),x.name));
  } catch (error) {
    console.warn('无法读取插件市场目录，已跳过市场插件', error.code);
    return [];
  }
}

export function createStore(data,confirm,download = installFiles) {
  const root = rootDir(data);
  const pending = new Set();
  async function exclusive(name,fn) {
    if (!validName(name) || pending.has(name)) throw Error('无效的插件名或正在处理该插件');
    pending.add(name);
    try { return await fn(path.join(root,key(name))); }
    finally { pending.delete(name); }
  }
  return {
    list:() => records(root),
    install(entry,source) {
      return exclusive(entry.name,async dir => {
        if ((await records(root)).some(i=>i.name===entry.name)) throw Error('插件已安装');
        if (!await confirm('install',entry,source)) return {cancelled:true};
        await fs.mkdir(root,{recursive:true});
        const temp = await fs.mkdtemp(path.join(root,'.stage-'));
        try {
          await download(temp,entry);
          const pkg = await read(path.join(packageDir(temp,entry.name),'package.json'));
          if (pkg.name !== entry.name || pkg.version !== entry.version || !resources(pkg).length) throw Error('下载内容与插件声明不符');
          await fs.writeFile(path.join(temp,'entry.json'),JSON.stringify(entry));
          await publishStagedPackage(temp,dir);
          return {enabled:false};
        } catch (e) {
          await fs.rm(temp,{recursive:true,force:true,maxRetries:2});
          throw e;
        }
      });
    },
    manage({name,action}) {
      return exclusive(name,async dir => {
        const entry = (await records(root)).find(i=>i.name===name);
        if (!entry || !['enable','disable','remove'].includes(action)) throw Error('找不到该插件或不支持该操作');
        if (action !== 'disable' && !await confirm(action,entry)) return {cancelled:true};
        const marker = path.join(dir,'enabled');
        if (action === 'enable') await fs.writeFile(marker,'1');
        else {
          await fs.rm(marker,{force:true});
          if (action === 'remove') await fs.rm(dir,{recursive:true,force:true,maxRetries:2});
        }
        return {enabled:action==='enable'};
      });
    },
  };
}
