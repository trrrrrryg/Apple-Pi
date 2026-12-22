import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCatalog, parseOfficial, validName } from '../main/plugin-catalog.js';
import { createMarketTranslator } from '../main/market-translator.js';
import { createStore, marketPaths, verifyLock } from '../main/plugin-store.js';

const integrity = 'sha512-YWJj';
test('official and index search, pagination, and version selection', async () => {
  const calls = []; const installed = [];
  const store = { list: async () => [], install: async (...args) => { installed.push(args); } };
  const get = async (url) => {
    url = new URL(url); calls.push(url);
    if (url.hostname === 'pi.dev') return '<input name="name"><div data-package-card data-package-name="demo"><span class="packages-desc">Public text</span></div><div class="packages-pagination"><a href="?page=3">3</a></div>';
    if (url.hostname === 'pi-package.rectorspace.com') return {packages:[{name:'demo', description:'Public text'},{name:'../bad'}], filtered:21,totalPages:2};
    if (url.pathname.endsWith('/latest')) return {name:'demo',version:'1.2.3',description:'Public text',pi:{skills:['skills']},dist:{integrity},readme:'readme'};
    throw Error('unexpected request');
  };
  const catalog = createCatalog(store,get);
  assert.equal((await catalog.list({source:'official',query:'x y',page:2})).totalPages,3);
  assert.equal(calls[0].searchParams.get('name'),'x y'); assert.equal(calls[0].searchParams.get('page'),'2');
  const index = await catalog.list({source:'index',query:'foo',page:2});
  assert.deepEqual(index.items.map(x=>x.name),['demo']); assert.equal(calls[1].searchParams.get('perPage'),'20');
  await assert.rejects(catalog.install({source:'index',name:'demo',version:'1.2.3'}));
  await catalog.detail({source:'index',name:'demo'});
  await assert.rejects(catalog.install({source:'index',name:'demo',version:'1.2.4'}));
  await catalog.install({source:'index',name:'demo',version:'1.2.3'}); assert.equal(installed.length,1);
  await assert.rejects(catalog.list({source:'index',page:0}));
  await assert.rejects(catalog.detail({source:'index',name:'../bad'}));
  assert.equal(validName('con'),false); assert.throws(()=>parseOfficial('<html></html>'));
});

test('translation only accepts issued descriptions and caches on demand', async () => {
  let calls = 0; const translator = createMarketTranslator(async () => { calls++; return {responseStatus:200,responseData:{translatedText:'译文'}}; });
  translator.remember('Public description'); assert.equal(calls,0);
  await assert.rejects(translator.run({texts:['private']}));
  assert.deepEqual(await translator.run({texts:['Public description']}),['译文']);
  await translator.run({texts:['Public description']}); assert.equal(calls,1);
  await assert.rejects(translator.run({texts:['Public description','private']}));
});

test('store cancellation, isolated installation and lifecycle', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'pi-market-test-')); t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const entry = {name:'demo',version:'1.2.3',integrity}; let downloads=0; let allow=false;
  const store = createStore(dir,async()=>allow,async(stage,e)=>{ downloads++; const pkg=path.join(stage,'node_modules',e.name); await fs.mkdir(pkg,{recursive:true}); await fs.writeFile(path.join(pkg,'package.json'),JSON.stringify({name:e.name,version:e.version,pi:{skills:['skills']}})); });
  assert.deepEqual(await store.install(entry,'index'),{cancelled:true}); assert.equal(downloads,0);
  allow=true; await store.install(entry,'index'); assert.equal(downloads,1); assert.deepEqual(await marketPaths(dir),[]);
  await store.manage({name:'demo',action:'enable'}); assert.equal((await marketPaths(dir)).length,1);
  await store.manage({name:'demo',action:'disable'}); assert.deepEqual(await marketPaths(dir),[]);
  await store.manage({name:'demo',action:'remove'}); assert.deepEqual(await store.list(),[]);
});

test('lock verifies selected version, integrity and registry dependencies', () => {
  const entry={name:'demo',version:'1.2.3',integrity};
  const lock={packages:{'':{},'node_modules/demo':{version:entry.version,integrity,resolved:'https://registry.npmjs.org/demo/-/demo.tgz'}}};
  verifyLock(lock,entry);
  assert.throws(()=>verifyLock(lock,{...entry,version:'1.2.4'}));
  assert.throws(()=>verifyLock(lock,{...entry,integrity:'sha512-other'}));
  lock.packages['node_modules/evil']={integrity,resolved:'https://evil.example/a.tgz'};
  assert.throws(()=>verifyLock(lock,entry));
});
