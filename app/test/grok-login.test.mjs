import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AuthStorage } from '../main/pi-sdk-adapter.js';
import { loginGrok, withXaiNetwork } from '../main/grok-login.js';

test('only xAI grant, refresh and API requests use the system network',()=>{
  const routed = withXaiNetwork(()=>false, (_,options)=>options);
  const signal = new AbortController().signal;
  for(const url of ['https://auth.x.ai/oauth2/device/code','https://auth.x.ai/oauth2/token',new Request('https://api.x.ai/v1/responses')])
    assert.deepEqual(routed(url,{signal}),{signal,credentials:'omit',redirect:'error'});
  for(const url of ['https://auth.x.ai.example.org/oauth2/token','http://api.x.ai/v1/responses','https://api.openai.com/v1/responses','https://auth.x.ai/other'])
    assert.equal(routed(url),false);
});

test('real xAI SDK device grant with isolated credentials and simulated endpoints',async t=>{
  let mode = 'success';
  const original = globalThis.fetch;
  t.after(()=>{ globalThis.fetch = original; });
  globalThis.fetch = async url=>{
    if (url === 'https://auth.x.ai/oauth2/device/code') return Response.json({
      verification_uri:mode==='unsafe'?'https://grok.com.example.org/':'https://accounts.x.ai/device',
      device_code:'private-fixture',user_code:'SAMPLE',interval:0.02,expires_in:60,
    });
    if (url !== 'https://auth.x.ai/oauth2/token') throw Error('unexpected endpoint');
    if (mode!=='success') return Response.json({error:mode},{status:400});
    return Response.json({access_token:'access-fixture',refresh_token:'refresh-fixture',expires_in:3600});
  };
  const credentials=AuthStorage.inMemory();
  const runtime=await ModelRuntime.create({credentials,modelsPath:null});
  await runtime.setRuntimeApiKey('xai','old-fixture');
  const events=[];
  const service={_ensureRuntime:async()=>runtime,sendToRenderer:(...args)=>events.push(args)};
  const open=async url=>assert.equal(url,'https://accounts.x.ai/device');
  assert.deepEqual(await loginGrok(service,open),{ok:true});
  assert.deepEqual(events,[['agent:grokDevice',{code:'SAMPLE',host:'accounts.x.ai'}]]);
  assert.equal((await credentials.read('xai')).type,'oauth');
  assert.ok(runtime.getModels().some(m=>m.provider==='xai' && m.id==='grok-4.7'));
  for(const [kind,pattern] of [['unsafe',/失败/],['access_denied',/拒绝/],['expired_token',/过期/]]){
    mode=kind;
    await assert.rejects(loginGrok(service,open),pattern);
    assert.equal(service.grokLogin,null);
  }
  mode='success';
  const pending=loginGrok(service,async()=>service.grokLogin.abort());
  await assert.rejects(loginGrok(service,open),/稍候/);
  assert.deepEqual(await pending,{ok:false,cancelled:true});
  await assert.rejects(loginGrok(service,async()=>{throw Error('browser');}),/浏览器/);
  assert.equal((await credentials.read('xai')).type,'oauth');
});
