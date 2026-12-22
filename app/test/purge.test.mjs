import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PurgeService } from '../main/purge-service.js';
import { createPurgeTool, purgeExtension } from '../main/purge-tool.js';
import { DefaultResourceLoader, ExtensionRunner } from '@earendil-works/pi-coding-agent';
import http from 'node:http';
import { EventEmitter } from 'node:events';

test('SDK loads the inline extension and rereads the selected persona each turn', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'purge-sdk-'));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  let text = 'TEST_ROLE_ALPHA';
  const loader = new DefaultResourceLoader({cwd:dir, agentDir:dir, noExtensions:true,
    noSkills:true, noPromptTemplates:true, noThemes:true,
    extensionFactories:[purgeExtension({supplement:async () => text})]});
  await loader.reload();
  const {extensions,runtime,errors} = loader.getExtensions();
  assert.deepEqual(errors,[]);
  const runner = new ExtensionRunner(extensions,runtime,dir,{},{});
  const opts = {cwd:dir,appendSystemPrompt:'original'};
  const turn = async () => (await runner.emitBeforeAgentStart({prompt:'sample'},opts)).systemPromptOptions.appendSystemPrompt;
  assert.match(await turn(),/original[\s\S]*TEST_ROLE_ALPHA/);
  text = 'TEST_ROLE_BETA';
  const changed = await turn();
  assert.match(changed,/TEST_ROLE_BETA/);
  assert.doesNotMatch(changed,/TEST_ROLE_ALPHA/);
  text = '';
  assert.equal(await turn(),'original');
});

test('reject stale instance, coalesce background launches and reuse verified process', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'purge-local-'));
  t.after(() => fs.rm(home,{recursive:true,force:true}));
  await fs.mkdir(path.join(home,'bin'));
  const exe = path.join(home,'agent-purge.exe');
  await fs.writeFile(exe,'');
  await fs.writeFile(path.join(home,'bin','agent-purge.mjs'),'');
  await fs.writeFile(path.join(home,'package.json'),'{"name":"agent-purge"}');
  let count = 0;
  const server = http.createServer((_req,res) => res.end(JSON.stringify({app:'agent-purge',port,pid:count ? 2 : 1})));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const {port} = server.address();
  await fs.writeFile(path.join(home,'web-instance.json'),JSON.stringify({pid:2,port}));
  const api = new PurgeService({home,dataDir:home,candidates:[exe],spawnProcess(file,args,options) {
    assert.equal(options.shell,false);
    assert.ok(args.includes('--no-open'));
    count++;
    const proc = new EventEmitter();
    proc.unref = () => {};
    queueMicrotask(() => proc.emit('spawn'));
    return proc;
  }});
  assert.equal((await api.status()).running,false);
  await Promise.all([api.start(),api.start()]);
  assert.equal((await api.start()).running,true);
  assert.equal(count,1);
});

test('isolated settings, authorization, persona changes and pause', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-test-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const home = path.join(dir, 'home'), dataDir = path.join(dir, 'data');
  await fs.mkdir(path.join(home, 'personas'), {recursive:true});
  const state = mode => fs.writeFile(path.join(home, 'state.json'), JSON.stringify({persona:'one', default:{mode}, armed:{}}));
  await state('on');
  await fs.writeFile(path.join(home,'personas','one.md'), '---\nname: One\n---\nSECRET {{cwd}}');
  const make = () => new PurgeService({dataDir,home,candidates:[]});
  const service = make();
  const initial = await service.status();
  assert.equal(initial.enabled, false); assert.equal(initial.allowAgent, false); assert.equal(initial.autoStart, false);
  assert.equal(await service.supplement('x'), '');
  assert.ok(!JSON.stringify(initial).includes('SECRET'));
  await assert.rejects(service.save({enabled:true},{agent:true}), /未授权/);
  for (const personaId of ['../x','active','a/b']) await assert.rejects(service.save({personaId}), /无效/);
  await service.save({enabled:true, allowAgent:true});
  assert.equal(await service.supplement('C:\\work'), 'SECRET C:/work');
  assert.equal((await make().status()).enabled, true);
  const tool = createPurgeTool(service);
  const output = await tool.execute('1',{action:'status'});
  assert.ok(!JSON.stringify(output).includes('SECRET'));
  await assert.rejects(service.save({allowAgent:false},{agent:true}), /无效/);
  await fs.writeFile(path.join(home,'personas','one.md'), 'NEW BODY');
  assert.equal(await service.supplement('x'), 'NEW BODY');
  await state('off'); assert.equal(await service.supplement('x'), '');
  await service.save({allowAgent:false});
  await assert.rejects(tool.execute('2',{action:'status'}), /未授权/);
});

test('extension injects once and respects forced prompt', async () => {
  let handler;
  purgeExtension({supplement:async () => 'PERSONA'} )({on:(_event,fn) => {handler=fn;}});
  const options = {cwd:'x', appendSystemPrompt:'existing'};
  await handler({systemPrompt:'base',systemPromptOptions:options});
  assert.match(options.appendSystemPrompt,/existing[\s\S]*PERSONA/);
  const forced = await handler({systemPrompt:'base',systemPromptOptions:{cwd:'x',forceSystemPrompt:true}});
  assert.match(forced.systemPrompt,/base[\s\S]*PERSONA/);
  assert.equal(await handler({systemPrompt:'PERSONA',systemPromptOptions:{cwd:'x'}}), undefined);
});
