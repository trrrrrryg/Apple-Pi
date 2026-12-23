import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createSearxngService, normalizeSearxngUrl, normalizeSearxngDir, urlPort, isLoopbackHost, SEARXNG_DEFAULTS } from '../main/searxng-service.js';
import { createSearxngSearchTool, chooseWebSearchTools } from '../main/searxng-search-tool.js';
import { createTavilyWebSearchTool } from '../main/tavily-web-search.js';

test('local first, fallback, cancellation, throttling and recovery',async t=>{
  let now=10000, local=0, remote=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url).includes('127.0.0.1')){
      if(++local===1) return Response.json({results:[{title:'ok',url:'https://example.org'}]});
      return Response.json({}, {status:429});
    }
    const body=JSON.parse(options.body);
    assert.equal(body.time_range,'week');
    assert.equal(body.topic,'news');
    if(++remote===1) return Response.json({}, {status:429,headers:{'retry-after':'120'}});
    return Response.json({results:[]});
  });
  const [tool]=chooseWebSearchTools({searxngEnabled:true,
    searxngTool:createSearxngSearchTool(()=> 'http://127.0.0.1:8888'),
    tavilyTool:createTavilyWebSearchTool(()=>null)});
  const search=signal=>tool.execute('test',{query:'example',time_range:'week',category:'news'},signal);
  assert.equal((await search()).details.provider,'searxng');
  await assert.rejects(search(AbortSignal.abort()),{name:'AbortError'});
  assert.equal(remote,0);
  await assert.rejects(search(),/429/);
  await assert.rejects(search(),/限流中/);
  assert.deepEqual([local,remote],[2,1]);
  now+=121000;
  assert.equal((await search()).details.provider,'tavily');
  assert.deepEqual([local,remote],[3,2]);
});

const deadPort = async () => {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
};

async function fakeSearxng({ status = 200 } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/healthz') return res.writeHead(200).end('OK');
    if (req.url === '/config') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        version: 'test-1', engines: [{ name: 'bing', enabled: true }, { name: 'google', enabled: false }],
      }));
    }
    if (req.url.startsWith('/search')) {
      if (status !== 200) return res.writeHead(status).end('forbidden');
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        results: [
          { title: 'A', url: 'http://a', content: 'ca', engine: 'bing', publishedDate: '2026-12-18' },
          { title: 'B', url: 'http://b', content: 'cb', engine: '360search' },
        ],
        unresponsive_engines: [['yandex', 'timeout']],
      }));
    }
    return res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise(resolve => server.close(resolve)) };
}

const tempDir = async (t, prefix) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

test('settings persist, are validated and fall back to defaults', async t => {
  const dataDir = await tempDir(t, 'searxng-settings-');
  const service = createSearxngService({ dataDir });
  assert.deepEqual(await service.getSettings(), { ...SEARXNG_DEFAULTS });
  assert.equal(service.autoStart, true);

  const saved = await service.save({ url: '127.0.0.1:9999', dir: '"C:\\tools\\searxng\\\\"', autoStart: false });
  assert.equal(saved.url, 'http://127.0.0.1:9999');
  assert.equal(saved.dir, 'C:\\tools\\searxng');
  assert.equal(saved.autoStart, false);
  assert.equal(saved.enabled, true);
  const stored = JSON.parse(await fs.readFile(path.join(dataDir, 'searxng-search.json'), 'utf8'));
  assert.deepEqual(stored, saved);

  const reopened = createSearxngService({ dataDir });
  assert.equal(reopened.autoStart, false);
  assert.equal((await reopened.getSettings()).dir, 'C:\\tools\\searxng');

  await assert.rejects(service.save({ url: 'ftp://127.0.0.1:8888' }), /http:\/\/ 或 https:\/\//);
  await assert.rejects(service.save({ url: 'http://127.0.0.1:8888/search' }), /只需填写协议、主机和端口/);
  assert.equal((await service.getSettings()).url, 'http://127.0.0.1:9999', 'rejected saves must not change settings');
});

test('normalizers accept host:port input and trim trailing separators', () => {
  assert.equal(normalizeSearxngUrl('127.0.0.1:8888'), 'http://127.0.0.1:8888');
  assert.equal(normalizeSearxngUrl(' http://localhost:8888/ '), 'http://localhost:8888');
  assert.equal(normalizeSearxngUrl('https://search.example.com'), 'https://search.example.com');
  assert.equal(normalizeSearxngDir(" 'C:\\x\\y\\' "), 'C:\\x\\y');
  assert.equal(normalizeSearxngDir('“C:\\x\\y”'), 'C:\\x\\y');
  assert.equal(normalizeSearxngDir('C:\\'), 'C:\\', 'drive root keeps its separator');
  assert.equal(normalizeSearxngDir('C:'), 'C:\\');
  assert.equal(urlPort('http://127.0.0.1:8888'), '8888');
  assert.equal(urlPort('https://search.example.com'), '443');
  assert.equal(urlPort('http://search.example.com'), '80');
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('192.168.1.10'), false);
});

test('the model only ever sees one web search tool', () => {
  const tavilyTool = { name: 'web_search' };
  const searxngTool = { name: 'searxng_search' };
  // SearXNG enabled: Tavily is left out so its quota errors and competing guideline never reach the model.
  assert.deepEqual(chooseWebSearchTools({ searxngEnabled: true, tavilyTool, searxngTool }).map(t=>t.name), ['searxng_search']);
  // SearXNG disabled: the previous behaviour is kept.
  assert.deepEqual(chooseWebSearchTools({ searxngEnabled: false, tavilyTool, searxngTool }), [tavilyTool]);
  // Web search switched off for the bot, or local only.
  assert.deepEqual(chooseWebSearchTools({ webSearchEnabled: false, searxngEnabled: true, tavilyTool, searxngTool }), []);
  assert.deepEqual(chooseWebSearchTools({ searxngEnabled: true, tavilyTool: null, searxngTool }), [searxngTool]);
  // Enabled but the SearXNG tool could not be built: fall back to Tavily.
  assert.deepEqual(chooseWebSearchTools({ searxngEnabled: true, tavilyTool, searxngTool: null }), [tavilyTool]);
});

test('the searxng_search guideline does not point the model at another search tool', () => {
  const tool = createSearxngSearchTool(async () => 'http://127.0.0.1:8888');
  const guideline = tool.promptGuidelines.join(' ');
  assert.match(guideline, /searxng_search/);
  assert.doesNotMatch(guideline, /web_search/);
  assert.doesNotMatch(tool.description, /web_search/);
});

test('concurrent saves merge instead of overwriting each other', async t => {
  const dataDir = await tempDir(t, 'searxng-save-');
  const service = createSearxngService({ dataDir });
  await Promise.all([service.save({ enabled: false }), service.save({ autoStart: false }), service.save({ dir: 'C:\\searxng' })]);
  const stored = JSON.parse(await fs.readFile(path.join(dataDir, 'searxng-search.json'), 'utf8'));
  assert.equal(stored.enabled, false);
  assert.equal(stored.autoStart, false);
  assert.equal(stored.dir, 'C:\\searxng');
  assert.deepEqual(await service.getSettings(), stored);
  assert.deepEqual((await fs.readdir(dataDir)).filter(name => name.endsWith('.tmp')), [], 'temporary files are renamed away');
});

test('status reports health, version, enabled engines and the listening process', async t => {
  const fake = await fakeSearxng();
  t.after(fake.close);
  const dataDir = await tempDir(t, 'searxng-status-');
  const service = createSearxngService({ dataDir });
  await service.save({ url: fake.url });

  const status = await service.status();
  assert.equal(status.running, true);
  assert.equal(status.healthError, null);
  assert.equal(status.version, 'test-1');
  assert.equal(status.enabledEngines, 1);
  assert.ok(status.latencyMs >= 0);
  assert.ok(status.pid === null || (Number.isInteger(status.pid) && status.pid > 0));
  assert.equal(status.dirExists, false, 'no deployment dir configured');

  const closed = await deadPort();
  await service.save({ url: `http://127.0.0.1:${closed}` });
  const down = await service.status();
  assert.equal(down.running, false);
  assert.equal(typeof down.healthError, 'string');
  assert.equal(down.version, null);
  assert.equal(down.pid, null);
});

test('deployment directory checks point at the missing piece', async t => {
  const dataDir = await tempDir(t, 'searxng-dir-');
  const dir = path.join(dataDir, 'deploy');
  await fs.mkdir(dir, { recursive: true });
  const service = createSearxngService({ dataDir, platform: 'win32' });
  const closed = await deadPort();
  await service.save({ url: `http://127.0.0.1:${closed}`, dir });

  let status = await service.status();
  assert.equal(status.dirExists, true);
  assert.equal(status.configExists, false);
  assert.equal(status.pythonExists, false);
  await assert.rejects(service.start(), /找不到配置文件/);

  await fs.mkdir(path.join(dir, 'searxng'));
  await fs.writeFile(path.join(dir, 'searxng', 'settings.yml'), '');
  status = await service.status();
  assert.equal(status.configExists, true);
  assert.equal(status.pythonExists, false);
  await assert.rejects(service.start(), /找不到 Python 运行环境/);
});

test('start() reuses a running instance and stop() is safe when nothing runs', async t => {
  const fake = await fakeSearxng();
  t.after(fake.close);
  const dataDir = await tempDir(t, 'searxng-run-');
  const service = createSearxngService({ dataDir });
  await service.save({ url: fake.url });

  const started = await service.start();
  assert.equal(started.ok, true);
  assert.equal(started.alreadyRunning, true);
  assert.equal(started.status.running, true);
  assert.equal(service._spawnedProcess(), null, 'an external instance is never adopted as a child');

  const closed = await deadPort();
  await service.save({ url: `http://127.0.0.1:${closed}` });
  const stopped = await service.stop();
  assert.equal(stopped.ok, true);
  assert.deepEqual(stopped.killed, []);
  assert.equal(stopped.running, false);
});

test('stop() leaves a non-SearXNG program on the configured port alone', async t => {
  // Another program answering /healthz on the same port must survive "停止服务".
  const other = http.createServer((_req, res) => res.end('OK'));
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => other.close(resolve)));
  const dataDir = await tempDir(t, 'searxng-foreign-');
  const service = createSearxngService({ dataDir });
  await service.save({ url: `http://127.0.0.1:${other.address().port}` });

  assert.equal(await service.isRunning(), true);
  assert.equal(await service.isSearxng(), false);
  const stopped = await service.stop();
  assert.deepEqual(stopped.killed, []);
  assert.equal(await service.isRunning(), true, 'the other program is still listening');

  await assert.rejects(service.start(), /不是 SearXNG/);
});

test('a non-loopback address never resolves to a local PID', async t => {
  // Same port number on this machine, but the configured service is remote:
  // stop() must neither look up nor end the local process.
  const local = http.createServer((_req, res) => res.end('OK'));
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => local.close(resolve)));
  const dataDir = await tempDir(t, 'searxng-remote-');
  const service = createSearxngService({ dataDir });
  await service.save({ url: `http://192.0.2.1:${local.address().port}` });

  const stopped = await service.stop({ waitMs: 200 });
  assert.deepEqual(stopped.killed, []);
  const probeServer = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: local.address().port, path: '/', timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  assert.equal(probeServer, 200);
  const status = await service.status();
  assert.equal(status.pid, null, 'no local PID is reported for a remote address');
});

test('start() spawns the service, waits for health and dispose() stops it', async t => {
  const dataDir = await tempDir(t, 'searxng-spawn-');
  const dir = path.join(dataDir, 'deploy');
  await fs.mkdir(path.join(dir, 'searxng'), { recursive: true });
  await fs.writeFile(path.join(dir, 'searxng', 'settings.yml'), '');
  const port = await deadPort();
  // The launcher stands in for `python -m searx.webapp`: a tiny HTTP server that answers /healthz.
  const service = createSearxngService({
    dataDir, platform: process.platform,
    launcher: () => ({
      command: process.execPath,
      args: ['-e', `require('node:http').createServer((q, s) => s.end('OK')).listen(${port}, '127.0.0.1')`],
    }),
  });
  await service.save({ url: `http://127.0.0.1:${port}`, dir });
  t.after(() => service.dispose());

  const started = await service.start();
  assert.equal(started.ok, true);
  assert.equal(started.alreadyRunning, false);
  assert.equal(started.status.running, true);
  assert.ok(service._spawnedProcess(), 'the service tracks the process it spawned');
  const again = await service.start();
  assert.equal(again.alreadyRunning, true);

  const began = Date.now();
  await service.dispose();
  assert.ok(Date.now() - began < 2500, 'dispose finishes inside the app quit budget');
  assert.equal(await service.isRunning(), false);
  assert.equal(service._spawnedProcess(), null);
});

test('searxng_search tool formats results and reports unresponsive engines', async t => {
  const fake = await fakeSearxng();
  t.after(fake.close);
  const tool = createSearxngSearchTool(async () => `${fake.url}/`);
  assert.equal(tool.name, 'searxng_search');

  const result = await tool.execute('call-1', { query: ' 人工智能 ', max_results: 1 }, undefined);
  const request = new URL(fake.seen.at(-1), fake.url);
  assert.equal(request.pathname, '/search');
  assert.equal(request.searchParams.get('format'), 'json');
  assert.equal(request.searchParams.get('q'), '人工智能');
  assert.equal(request.searchParams.get('language'), 'zh-CN');
  assert.equal(request.searchParams.has('categories'), false);
  assert.match(result.content[0].text, /1\. A\n链接: http:\/\/a\n摘要: ca\n发布: 2026-12-18/);
  assert.doesNotMatch(result.content[0].text, /2\. B/);
  assert.match(result.content[0].text, /未响应的引擎：yandex/);
  assert.deepEqual(result.details, { provider: 'searxng', resultCount: 1, totalResults: 2, unresponsiveEngines: ['yandex'] });

  await tool.execute('call-2', { query: 'cat', category: 'images', time_range: 'week', language: 'en' }, undefined);
  const request2 = new URL(fake.seen.at(-1), fake.url);
  assert.equal(request2.searchParams.get('categories'), 'images');
  assert.equal(request2.searchParams.get('time_range'), 'week');
  assert.equal(request2.searchParams.get('language'), 'en');
});

test('searxng_search tool explains an offline service and a disabled JSON API', async t => {
  const closed = await deadPort();
  const offline = createSearxngSearchTool(async () => `http://127.0.0.1:${closed}`);
  await assert.rejects(offline.execute('call', { query: 'x' }, undefined), /未响应/);

  const unconfigured = createSearxngSearchTool(async () => '');
  await assert.rejects(unconfigured.execute('call', { query: 'x' }, undefined), /尚未配置/);

  const forbidden = await fakeSearxng({ status: 403 });
  t.after(forbidden.close);
  const tool = createSearxngSearchTool(async () => forbidden.url);
  await assert.rejects(tool.execute('call', { query: 'x' }, undefined), /search\.formats/);

  // HTTP 200 but HTML instead of JSON: the JSON format is disabled upstream.
  const html = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html></html>'));
  await new Promise(resolve => html.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => html.close(resolve)));
  const htmlTool = createSearxngSearchTool(async () => `http://127.0.0.1:${html.address().port}`);
  await assert.rejects(htmlTool.execute('call', { query: 'x' }, undefined), /不是 JSON/);
});
