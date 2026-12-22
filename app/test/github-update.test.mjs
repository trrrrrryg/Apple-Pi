import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setImmediate as tick } from 'node:timers/promises';
import { selectRelease, signedMessage } from '../main/github-update.js';

const name = 'ApplePi-Full-1.10.0-win-x64.exe';
const bytes = Buffer.from('fake installer for test only');
const release = {tag_name:'v1.10.0',body:'修复与改进',assets:[{name,size:bytes.length},{name:name+'.sig'}]};
test('selects a strictly newer signed stable full release only',()=>{
  assert.equal(selectRelease([{...release,tag_name:'stable-1.10.0'}],'1.9.9').version,'1.10.0');
  assert.equal(selectRelease([release],'1.9.9').version,'1.10.0');
  for (const current of ['1.10.0','1.11.0']) assert.equal(selectRelease([release],current),null);
  for (const patch of [{draft:true},{prerelease:true},{tag_name:'v1.10.0-beta'},{tag_name:'v1.9.9'},
    {assets:release.assets.slice(0,1)},{tag_name:'v1.4.2',assets:[{name:'Pi.Setup.1.4.2.exe'}]}]) {
    assert.equal(selectRelease([{...release,...patch}],'1.1.1'),null);
  }
});

test('startup, explicit download, bad signatures, retries, busy, later and immediate quit',async t=>{
  const root = await mkdtemp(path.join(os.tmpdir(),'applepi-updates-'));
  const {publicKey,privateKey} = generateKeyPairSync('ed25519');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const sig = sign(null,signedMessage(name,bytes.length,digest),privateKey).toString('base64');
  const electron = "export const app={isPackaged:true,getVersion:()=> '1.1.1',getPath:()=>"+JSON.stringify(root)+
    ",quit:()=>globalThis.quitCount++}; export const dialog={showMessageBox:async()=>({response:globalThis.decision})};";
  const hook = registerHooks({resolve(id,ctx,next){
    return id==='electron'?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(electron)}:next(id,ctx);
  }});
  t.after(async()=>{ hook.deregister(); delete globalThis.decision; delete globalThis.quitCount;
    await rm(root,{recursive:true,force:true,maxRetries:4}); });
  const {UpdateService} = await import('../main/updater.js');
  for(const [choice,busy] of [[1,false],[0,false],[0,true]]){
    globalThis.decision=choice;
    globalThis.quitCount=0;
    let calls=0, tamper=true, offline=false;
    const launches=[],events=[];
    const request=async url=>{
      calls++;
      assert.match(url,/^https:\/\/(api\.)?github\.com\//);
      if(offline) throw Error('offline');
      if(url.endsWith('.sig')) return new Response(sig);
      if(url.endsWith('.exe')) return new Response(tamper?Buffer.alloc(bytes.length):bytes);
      return Response.json([release]);
    };
    const service = new UpdateService((event,data)=>events.push({event,data}),{
      isBusy:()=>busy,githubOptions:{publicKey:publicKey.export({type:'spki',format:'pem'}),request,
        launch:(...args)=>launches.push(args)}});
    let startup;
    const original = globalThis.setTimeout;
    try {
      globalThis.setTimeout=(fn,ms,...args)=>ms===3000?(startup=fn,{unref(){}}):original(fn,ms,...args);
      await service.init();
    } finally {globalThis.setTimeout=original;}
    assert.equal(service.getStatus().enabled,true);
    startup();
    await tick();
    assert.equal(calls,1);
    assert.equal(service.getStatus().releaseNotes,release.body);
    assert.equal(service.getStatus().latestVersion,'1.10.0');
    offline=true;
    assert.match((await service.checkForUpdates()).error,/网络/);
    offline=false;
    assert.ok((await service.checkForUpdates()).updateAvailable);
    await assert.rejects(service.downloadUpdate(),/签名/);
    assert.deepEqual(await readdir(path.join(root,'verified-updates')),choice===1?[]:[name]);
    assert.throws(()=>service.quitAndInstall(),/下载/);
    tamper=false;
    await service.downloadUpdate();
    await tick();
    await service.pendingSave;
    assert.ok(events.some(x=>x.event==='updater:download-progress' && x.data.percent===100));
    assert.equal(launches.length,0);
    assert.equal(service.getStatus().installOnQuit,choice===1||busy);
    assert.equal(globalThis.quitCount,choice===0&&!busy?1:0);
    if (busy) assert.throws(()=>service.quitAndInstall(),/等待任务/);
    service.onFinalQuit();
    service.onFinalQuit();
    assert.equal(launches.length,1);
    assert.deepEqual(await readFile(launches[0][0]),bytes);
    assert.equal(launches[0][1],digest);
    assert.equal(launches[0][2],choice===0&&!busy);
  }
});
