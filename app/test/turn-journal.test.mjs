import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {TurnJournal} from '../main/turn-journal.js';
import config from '../scripts/channel-config.cjs';

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'applepi-turn-'));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const cwd = path.join(home,'project');
  await fs.mkdir(cwd);
  const rt={taskId:'a',cwd,cwdLockKey:await fs.realpath(cwd),sessionFile:'one',isBusy:()=>false,journalTurn:42,
    journalRequest:{text:'修复 JSON',paths:[]},executionMode:'ask'};
  const journal=new TurnJournal(home);
  journal.start(rt);
  return {home,rt,journal,file:path.join(cwd,'demo.json'),event:{id:'one',name:'write',args:{path:'demo.json'}}};
}
test('interruption persists across launch, scoped to session; manual stop clears resume',async t=>{
  const {home,rt,journal}=await setup(t);
  journal.closing=true;
  journal.finish(rt,'aborted');
  const next=new TurnJournal(home);
  assert.equal(next.record(rt).data.checkpoint.text,'修复 JSON');
  assert.equal(next.record({...rt,sessionFile:'other'}).data.checkpoint,undefined);
  rt.manualStop=true;
  next.finish(rt,'aborted');
  assert.equal(new TurnJournal(home).record(rt).data.checkpoint,undefined);
});
test('persistent non-Git undo, external changes refused, preview pinned to hash',async t=>{
  const {home,rt,journal,file,event}=await setup(t);
  await fs.writeFile(file,'original');
  await journal.beforeTool(rt,event);
  await fs.writeFile(file,'{}');
  await journal.afterTool(rt,event);
  journal.finish(rt,'completed');
  const next=new TurnJournal(home);
  const [s]=next.review(rt).snapshots;
  assert.match(s.verification,/解析通过/);
  assert.equal((await next.preview(rt,s.id)).data,'{}');
  await fs.writeFile(file,'manual');
  await assert.rejects(next.restore(rt,s.id),/变化/);
  await assert.rejects(next.preview(rt,s.id),/变更/);
  assert.equal(await fs.readFile(file,'utf8'),'manual');
  await fs.writeFile(file,'{}');
  await next.restore(rt,s.id);
  assert.equal(await fs.readFile(file,'utf8'),'original');
  await assert.rejects(next.restore(rt,s.id));
});
test('creation undo, invalid JSON notification, outage resume and out-of-root exclusion',async t=>{
  const {rt,journal,file,event}=await setup(t);
  await journal.beforeTool(rt,{id:'out',args:{path:'../not-in-project'}});
  assert.equal(journal.review(rt).snapshots.length,0);
  await journal.beforeTool(rt,event);
  await fs.writeFile(file,'{');
  await journal.afterTool(rt,event);
  journal.finish(rt,'failed',Error('503 server error'));
  assert.equal(rt.resumeAvailable,true);
  assert.equal(rt.verificationIssues,1);
  await journal.restore(rt,journal.review(rt).snapshots[0].id);
  await assert.rejects(fs.stat(file),{code:'ENOENT'});
});
test('preview and stable have distinct identities and feeds',()=>{
  const env={APPLE_PI_UPDATE_URL:'https://example.com/preview/',APPLE_PI_PUBLISHER:'test'};
  const p=config('preview',env), s=config('stable',env);
  assert.equal(p.extraMetadata.version,'2.4.1');
  assert.equal(s.extraMetadata.version,'1.1.1');
  assert.equal(config('stable',{APPLE_PI_STABLE_VERSION:'1.1.2'}).extraMetadata.version,'1.1.2');
  assert.throws(()=>config('stable',{APPLE_PI_STABLE_VERSION:'1.1.2-preview'}));
  assert.notEqual(p.extraMetadata.name,s.extraMetadata.name);
  assert.notEqual(p.appId,s.appId);
  assert.notEqual(p.productName,s.productName);
  assert.equal(s.publish,null);
  assert.throws(()=>config('other',{}));
});

test('timeline batches flush and critical checkpoints supersede pending writes', async t => {
  const {home,rt,journal}=await setup(t);
  journal.event(rt,{type:'tool_execution_start',toolName:'read',args:{path:'first'}});
  journal.event(rt,{type:'auto_retry_start',attempt:2});
  assert.equal(new TurnJournal(home).review(rt).timeline[0].label,'开始任务');
  await journal.flush();
  assert.equal(new TurnJournal(home).review(rt).timeline[0].label,'连接重试');
  journal.event(rt,{type:'tool_execution_start',toolName:'read',args:{path:'second'}});
  journal.finish(rt,'completed');
  await journal.flush();
  const persisted=new TurnJournal(home).record(rt).data;
  assert.equal(persisted.checkpoint,undefined);
  assert.equal(persisted.timeline[0].label,'执行结束');
  assert.equal(persisted.timeline[1].detail,'second');
});
