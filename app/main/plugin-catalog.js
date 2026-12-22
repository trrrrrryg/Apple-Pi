import { parse } from 'node-html-parser';
import { createMarketTranslator } from './market-translator.js';

export const validName = name => typeof name === 'string' && name.length <= 214 &&
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) &&
  name.split('/').every(p => !p.endsWith('.') && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p));
const plain = (s, length = 900) => typeof s === 'string' ? s.trim().slice(0, length) : '';
const registry = 'https://registry.npmjs.org/';
const size = 20;
export async function request(url, html = false) {
  const response = await fetch(url, { signal: AbortSignal.timeout(14000), redirect: 'error',
    headers: { Accept: html ? 'text/html' : 'application/json' } });
  if (!response.ok) { await response.body?.cancel(); throw Error('市场请求失败 (HTTP ' + response.status + ')'); }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw Error('市场响应过大');
    chunks.push(chunk);
  }
  const value = Buffer.concat(chunks).toString('utf8');
  return html ? value : JSON.parse(value);
}

export function parseOfficial(html) {
  const dom = parse(html, { comment:false });
  const items = dom.querySelectorAll('[data-package-card]').map(card => ({
    name: card.getAttribute('data-package-name'),
    description: plain(card.querySelector('.packages-desc')?.text),
    author: plain(card.querySelector('.packages-meta span')?.text, 100),
    downloads: Number(card.getAttribute('data-package-downloads')) || 0,
    types: (card.getAttribute('data-package-types') || '').split(/[,\s]+/).filter(Boolean),
  }));
  if (!items.length && !dom.querySelector('input[name=name]')) throw Error('官网格式暂不可用');
  const pages = dom.querySelectorAll('.packages-pagination a').map(el =>
    Number(new URL(el.getAttribute('href'), 'https://pi.dev').searchParams.get('page')) || 1);
  return {items, totalPages:Math.max(1, ...pages)};
}
function params(base, obj) {
  const url = new URL(base);
  url.search = new URLSearchParams(obj).toString();
  return url;
}
function checkSource(source) {
  if (source !== 'official' && source !== 'index') throw Error('未知市场来源');
}
export const resources = pkg => ['extensions','skills','prompts','themes'].filter(key =>
  Array.isArray(pkg?.pi?.[key]) && pkg.pi[key].some(p => typeof p === 'string' && p.trim()));
export const validVersion = v => typeof v === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v);
export function createCatalog(store, get = request) {
  const issued = new Map();
  const translator = createMarketTranslator(get);
  function remember(source, item) {
    translator.remember(item.description);
    const id = source + ':' + item.name;
    if (!issued.has(id)) issued.set(id, null);
    if (issued.size > 2500) issued.delete(issued.keys().next().value);
    return item;
  }
  async function list({source, query = '', page = 1}) {
    checkSource(source);
    if (!Number.isInteger(page) || page < 1 || page > 1000 || typeof query !== 'string' || query.length > 120) throw Error('请检查搜索词或页码');
    query = query.trim();
    let result;
    if (source === 'official') {
      try {
        result = parseOfficial(await get(params('https://pi.dev/packages', {
          ...(query && {name:query}), ...(page > 1 && {page}),
        }), true));
      } catch {
        const res = await get(params(registry + '-/v1/search', {
          text: ('keywords:pi-package ' + query).trim(), size, from:(page - 1) * size,
        }));
        result = {items:res.objects.map(o => o.package), total:res.total, totalPages:Math.ceil(res.total / size),
          notice:'Pi 官网暂不可用，当前展示 npm 中标记为 pi-package 的搜索结果。'};
      }
    } else {
      const res = await get(params('https://pi-package.rectorspace.com/api/packages', {q:query,page,perPage:size}));
      result = {items:res.packages,total:res.filtered,totalPages:res.totalPages};
    }
    if (!Array.isArray(result.items)) throw Error('市场数据格式异常');
    const installed = new Set((await store.list()).map(i => i.name));
    const items = result.items.slice(0, 100).filter(i=>validName(i?.name)).map(i=>remember(source, {
      name:i.name, description:plain(i.description), version:plain(i.version,80),
      author:plain(i.author?.name || i.author || i.repoOwner,100),
      types:Array.isArray(i.types) ? i.types.filter(t=>typeof t === 'string').slice(0,8) : [],
      downloads:Number(i.downloadsMonth ?? i.downloads) || 0, stars:Number(i.stars) || 0,
      installed:installed.has(i.name),
    }));
    return {...result,items,page,totalPages:Math.max(1,Number(result.totalPages)||1,page)};
  }
  async function detail({source,name}) {
    checkSource(source);
    const key = source + ':' + name;
    if (!validName(name) || !issued.has(key)) throw Error('请从市场列表中选择插件');
    const url = registry + name.replace('/', '%2f');
    const p = await get(new URL(url + '/latest'));
    if (p.name !== name || !validVersion(p.version)) throw Error('插件元数据校验失败');
    const types = resources(p);
    const installed = (await store.list()).some(i=>i.name === name);
    const reason = installed ? '已安装，可在「已安装」中管理。' :
      p.deprecated ? '该版本已由作者弃用。' :
      !types.length ? '该包未声明 Pi 资源入口，暂不支持桌面端安装。' :
      !/^sha512-[\w+/]+=*$/.test(p.dist?.integrity || '') ? '未提供可验证的安装包摘要。' : '';
    const metadata = {name, version:p.version, description:plain(p.description),
      author:plain(p.author?.name || p.author,100),types};
    issued.set(key, reason ? null : {...metadata, integrity:p.dist.integrity});
    let readme = plain(p.readme,24000);
    if (!readme) {
      try { readme = plain((await get(new URL(url))).readme,24000); } catch { /* Metadata still works offline. */ }
    }
    return remember(source, {...metadata, readme, installed, installable:!reason, reason});
  }
  return {list, detail, translate:translator.run,
    async install({source,name,version}) {
      checkSource(source);
      const entry = issued.get(source + ':' + name);
      if (!entry || entry.version !== version || !validName(name)) throw Error('请重新打开插件详情确认版本');
      return store.install(entry,source);
    },
  };
}
