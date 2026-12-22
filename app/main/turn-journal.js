import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { recoveryState } from './request-recovery.js';
import { serialWrite } from './write-lane.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const limit = 16 * 1024 * 1024;
const copyable = /\.(?:md|txt|csv|json|js|mjs|cjs|ts|tsx|jsx|html?|css|py|xml|yaml|yml|log|sql|rs|go|java|cs|cpp|toml)$/i;
const inside = (root, target) => {
  const rel = path.relative(root, target);
  return rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
};
function taskDir(root, runtime) {
  return path.join(root, hash(JSON.stringify([runtime.taskId, runtime.cwdLockKey, runtime.sessionFile])));
}
async function resolveFile(runtime, name) {
  const root = runtime.cwdLockKey;
  const abs = path.resolve(runtime.cwd, name);
  if (!inside(runtime.cwd, abs) || path.relative(root, await fsp.realpath(runtime.cwd))) throw Error('文件超出任务目录');
  const rel = path.relative(runtime.cwd, abs);
  if (rel.split(path.sep).some(p => p === '.git' || p.includes(':'))) throw Error('该路径不支持快照');
  let cursor = root;
  for (const part of rel.split(path.sep)) {
    cursor = path.join(cursor, part);
    let stat;
    try { stat = await fsp.lstat(cursor); } catch (err) { if (err.code === 'ENOENT') break; throw err; }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) throw Error('链接或特殊文件不支持快照');
  }
  return { abs, rel };
}
async function contents(abs) {
  let f;
  try {
    f = await fsp.open(abs, 'r');
    const st = await f.stat();
    if (!st.isFile() || st.size > limit || st.nlink !== 1) throw Error('快照仅支持 16 MB 以内普通文件');
    return await f.readFile();
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  finally { await f?.close(); }
}
function validate(name, bytes) {
  if (!bytes?.length) return '需检查 · 文件为空';
  if (/\.json$/i.test(name)) {
    try { JSON.parse(bytes.toString().replace(/^\uFEFF/, '')); return 'JSON 解析通过'; }
    catch { return '需检查 · JSON 格式错误'; }
  }
  if (/\.pdf$/i.test(name)) return bytes.subarray(0,5).equals(Buffer.from('%PDF-')) && bytes.subarray(-2048).includes('%%EOF') ? 'PDF 头尾检查通过' : '需检查 · PDF 头尾异常';
  if (/\.(docx|xlsx|pptx)$/i.test(name)) {
    const entry = /\.docx$/i.test(name) ? 'word/document.xml' : /\.xlsx$/i.test(name) ? 'xl/workbook.xml' : 'ppt/presentation.xml';
    return bytes.subarray(0,2).toString()==='PK' && bytes.includes(entry) && bytes.includes('[Content_Types].xml') ? 'Office 文件结构初检通过' : '需检查 · Office 文件结构异常';
  }
  return '文件已回读 · ' + bytes.length + ' B，内容待核对';
}
export class TurnJournal {
  constructor(profile) {
    this.root = path.join(profile, 'turn-journal');
    this.cache = new WeakMap();
    this.pending = new Map();
    this.versions = new Map();
    this.batches = new Map();
    this.writes = new Set();
    this.writeError = null;
  }
  record(rt) {
    const dir = taskDir(this.root, rt);
    if (this.cache.get(rt)?.dir === dir) return this.cache.get(rt);
    const file = path.join(dir, 'state.json');
    let data = { timeline: [], snapshots: [] };
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    const entry = {dir,file,data};
    this.cache.set(rt, entry);
    return entry;
  }
  note(rt, label, detail = '', status = '', deferred = false) {
    const {dir,file,data} = this.record(rt);
    data.timeline.unshift({ time: Date.now(), label, detail: String(detail).slice(0,200), status });
    data.timeline.length = Math.min(160, data.timeline.length);
    const version = (this.versions.get(file) || 0) + 1;
    this.versions.set(file, version);
    if (deferred) {
      const prior = this.batches.get(file);
      if (prior) clearTimeout(prior.timer);
      const batch = {dir, file, data, version};
      batch.timer = setTimeout(() => this.writeBatch(batch), 100);
      this.batches.set(file, batch);
      return;
    }
    const prior = this.batches.get(file);
    if (prior) { clearTimeout(prior.timer); this.batches.delete(file); }
    fs.mkdirSync(dir, {recursive:true,mode:0o700});
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data), {mode:0o600,flush:true});
    fs.renameSync(tmp,file);
  }
  writeBatch(batch) {
    if (this.batches.get(batch.file) !== batch) return;
    this.batches.delete(batch.file);
    const serialized = JSON.stringify(batch.data);
    const tmp = batch.file + '.' + randomUUID() + '.tmp';
    const write = (async () => {
      try {
        await fsp.mkdir(batch.dir, {recursive:true,mode:0o700});
        await fsp.writeFile(tmp, serialized, {mode:0o600,flush:true});
        // The version check and rename are synchronous, so a critical write
        // cannot be overwritten by an older asynchronous batch.
        if (this.versions.get(batch.file) === batch.version) fs.renameSync(tmp, batch.file);
      } finally { await fsp.unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    })();
    this.writes.add(write);
    write.catch(error => { this.writeError = error; console.warn('无法保存任务时间线', error.code || error.message); })
      .finally(() => this.writes.delete(write));
  }
  async flush() {
    for (const batch of this.batches.values()) { clearTimeout(batch.timer); this.writeBatch(batch); }
    await Promise.allSettled([...this.writes]);
    if (this.writeError) { const error = this.writeError; this.writeError = null; throw error; }
  }
  start(rt) {
    rt.resumeAvailable = false;
    rt.verificationIssues = 0;
    const {data} = this.record(rt);
    const request = rt.journalRequest;
    delete rt.journalRequest;
    if (!request) return;
    data.checkpoint = { ...request, mode: rt.executionMode, started: Date.now() };
    this.note(rt, request.resuming ? '继续任务' : '开始任务');
  }
  finish(rt, outcome, error) {
    const {data} = this.record(rt);
    if (this.closing && outcome !== 'completed' && !rt.manualStop) return;
    const kind = recoveryState(error?.message).errorKind;
    if (outcome !== 'failed' || !['network','rate_limit','provider','auth','quota','context'].includes(kind)) delete data.checkpoint;
    rt.resumeAvailable = Boolean(data.checkpoint);
    const issues = data.snapshots.filter(s => s.turn === rt.journalTurn && s.verification?.startsWith('需检查'));
    rt.verificationIssues = issues.length;
    if (rt.loopStopped) this.note(rt,'已阻止工具循环','连续重复调用，建议调整方案后重试');
    this.note(rt, {completed:'执行结束',failed:'执行失败',aborted:'已取消'}[outcome], issues.length ? issues.length + ' 个文件需检查' : '');
  }
  plan(rt,update) {
    const cp = this.record(rt).data.checkpoint;
    if (!cp) return;
    const items = update.items || update.plan?.items;
    if (Array.isArray(items)) cp.plan = items.slice(0,48).map(({id,text,status})=>({id,text:String(text||'').slice(0,200),status:status||"pending"}));
    const item=cp.plan?.find(row=>row.id===update.itemId);
    if (item) {
      item.status = update.action;
      this.note(rt,({start:"开始步骤",complete:"完成步骤",skip:"跳过步骤",block:"步骤受阻"})[update.action] || "更新步骤",item.text);
    }
  }
  event(rt,e) {
    if (e.type === 'tool_execution_start') {
      if (e.toolName === 'plan_update') return;
      const label = ({read:'读取文件',write:'写入文件',edit:'编辑文件',bash:'执行命令',plan_create:'创建计划',plan_replan:'调整计划',plan_update:'更新计划'})[e.toolName] || e.toolName;
      this.note(rt, label, e.args?.path ? path.basename(e.args.path) : '', '', true);
    } else if (e.type === 'message_end' && e.message?.role === 'toolResult' && e.message.isError)
      this.note(rt,'工具未完成',e.message.toolName,'异常',true);
    else if (e.type === 'auto_retry_start') this.note(rt,'连接重试','第 ' + e.attempt + ' 次','',true);
  }
  async beforeTool(rt, {id,args}) {
    const {dir,data} = this.record(rt);
    const key = randomUUID();
    try {
      const {abs,rel} = await resolveFile(rt,args.path);
      const bytes = await contents(abs);
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      if (bytes) await fsp.writeFile(path.join(dir,key),bytes,{flag:'wx',mode:0o600,flush:true});
      const item = {id:key,path:rel,turn:rt.journalTurn,createdAt:Date.now(),before:bytes ? hash(bytes) : null,size:bytes?.length || 0,status:'等待写入',canRestore:false};
      data.snapshots.unshift(item);
      this.pending.set(rt.taskId + ':' + id,item);
      let used=0;
      const cutoff = data.snapshots.findIndex((s,i)=> (used+=s.size)>64*1024*1024 || i>=40);
      const expired = cutoff < 0 ? [] : data.snapshots.splice(cutoff);
      this.note(rt,'写入前检查',rel);
      for (const s of expired) if (/^[a-f0-9-]{36}$/.test(s.id)) await fsp.unlink(path.join(dir,s.id)).catch(()=>{});
    } catch (err) {
      this.note(rt,'未建立快照',path.basename(args.path || ''),err.code || err.message);
      if (err.code && !['EISDIR','EACCES'].includes(err.code)) throw err;
    }
  }
  async afterTool(rt,{id,error,result}) {
    const key = rt.taskId + ':' + id;
    const item = this.pending.get(key);
    this.pending.delete(key);
    if (!item) return;
    try {
      const {abs} = await resolveFile(rt,item.path);
      const bytes = await contents(abs);
      if (!bytes || error || result?.isError) throw Error('未确认写入结果');
      item.after = hash(bytes);
      item.canRestore = item.before !== item.after;
      item.status = item.before === null ? '新建' : item.canRestore ? '已修改' : '无变化';
      item.verification = validate(abs,bytes);
    } catch { item.status='写入待核对'; item.verification='需检查 · 无法确认写入'; }
    this.note(rt,'文件验收',item.path,item.verification);
  }
  review(rt) {
    const {data} = this.record(rt);
    const seen = new Set(), artifacts = [];
    const snapshots = data.snapshots.map(item=>{
      const latest = !seen.has(item.path);
      if (latest && item.after && item.status !== '已恢复') artifacts.push({id:item.id,path:item.path});
      if (item.status !== '已恢复') seen.add(item.path);
      return {...item,canRestore:!rt.isBusy() && latest && item.canRestore};
    });
    return {snapshots,artifacts,timeline:data.timeline};
  }
  async preview(rt,id) {
    const item = this.record(rt).data.snapshots.find(s=>s.id===id && s.after);
    if (!item) throw Error('找不到该成果');
    const {abs} = await resolveFile(rt,item.path);
    const bytes = await contents(abs);
    if (!bytes || hash(bytes)!==item.after) throw Error('文件已移动或内容已变更，请核对原文件');
    const ext = path.extname(abs).slice(1).toLowerCase();
    if (['png','jpg','jpeg','gif','webp'].includes(ext)) return {kind:'image',path:abs,data:'data:image/'+(ext==='jpg'?'jpeg':ext)+';base64,'+bytes.toString('base64')};
    return copyable.test(abs) ? {kind:'text',path:abs,data:bytes.subarray(0,250000).toString(),truncated:bytes.length>250000} : {kind:'unsupported',path:abs};
  }
  restore(rt,id) {
    return serialWrite(async()=>{
      const {dir,data} = this.record(rt);
      const item = data.snapshots.find(s=>s.id===id);
      if (!this.review(rt).snapshots.some(s=>s.id===id && s.canRestore) || !/^[a-f0-9-]{36}$/.test(id)) throw Error('当前快照不可恢复');
      const {abs} = await resolveFile(rt,item.path);
      const old = item.before === null ? null : await fsp.readFile(path.join(dir,id));
      if (old && hash(old)!==item.before) throw Error('快照校验失败');
      const current = await contents(abs);
      if (!current || hash(current)!==item.after || rt.isBusy()) throw Error('文件已变化或任务运行中，已取消恢复');
      // Move aside first and recheck. Never overwrite an intervening user save.
      const aside = abs + '.' + randomUUID() + '.undo';
      const prepared = aside + '.prepared';
      if (old) await fsp.writeFile(prepared,old,{flag:'wx',mode:(await fsp.stat(abs)).mode,flush:true});
      try {
        await fsp.rename(abs,aside);
      try {
        if (hash(await contents(aside))!==item.after) throw Error('文件已变化');
        if (old) await fsp.link(prepared,abs);
        else if (fs.existsSync(abs)) throw Error('发现新文件');
      } catch (e) {
        try { await fsp.link(aside,abs); await fsp.unlink(aside); }
        catch { throw Error('恢复冲突，原文件保存在 '+aside); }
        throw e;
      }
      await fsp.unlink(aside);
      } finally {
        if (old) await fsp.unlink(prepared).catch(()=>{});
      }
      item.canRestore=false;item.status='已恢复';
      this.note(rt,'已恢复快照',item.path);
      return {ok:true};
    });
  }
}

