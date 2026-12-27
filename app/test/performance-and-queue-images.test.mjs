import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, utimes, readdir, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { createDeltaBuffer } from '../renderer/chat-stream.js';
import { GithubUpdater } from '../main/github-update.js';
import { TaskRuntime } from '../main/task-runtime.js';
import { createBrowserApprovalGuard } from '../renderer/browser-approval.js';

test('createDeltaBuffer respects active, background, and hidden window modes', () => {
  let mode = 'active';
  const emitted = [];
  const rafQueue = [];
  const timerQueue = [];
  let nextId = 1;
  const scheduler = {
    requestAnimationFrame(fn) {
      const id = nextId++;
      rafQueue.push({ id, fn });
      return id;
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex((item) => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    },
    setTimeout(fn, ms) {
      const id = nextId++;
      timerQueue.push({ id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      const idx = timerQueue.findIndex((item) => item.id === id);
      if (idx >= 0) timerQueue.splice(idx, 1);
    },
  };
  const buf = createDeltaBuffer((type, text) => emitted.push([type, text]), scheduler, {
    getMode: () => mode,
    backgroundIntervalMs: 140,
  });

  // Active mode uses requestAnimationFrame
  buf.push('text_delta', 'hello ');
  buf.push('text_delta', 'world');
  assert.equal(rafQueue.length, 1);
  assert.equal(timerQueue.length, 0);
  rafQueue.shift().fn();
  assert.deepEqual(emitted, [['text_delta', 'hello world']]);

  // Background mode batches with throttled timer
  mode = 'background';
  buf.push('thinking_delta', 'step 1 ');
  buf.push('thinking_delta', 'step 2');
  assert.equal(rafQueue.length, 0);
  assert.equal(timerQueue.length, 1);
  assert.equal(timerQueue[0].ms, 140);
  timerQueue.shift().fn();
  assert.deepEqual(emitted.at(-1), ['thinking_delta', 'step 1 step 2']);

  // Hidden mode buffers silently in memory with 0 timers or frames until wake()
  mode = 'hidden';
  buf.push('text_delta', 'bg-a');
  buf.push('text_delta', '-b');
  assert.equal(rafQueue.length, 0);
  assert.equal(timerQueue.length, 0);
  assert.equal(emitted.length, 2);

  mode = 'active';
  buf.wake();
  assert.equal(rafQueue.length, 1);
  rafQueue.shift().fn();
  assert.deepEqual(emitted.at(-1), ['text_delta', 'bg-a-b']);
});

test('GithubUpdater.pruneStaleInstallers removes old installers and stale .part files only', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'applepi-prune-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { publicKey } = generateKeyPairSync('ed25519');
  const updater = new GithubUpdater({
    current: '1.3.1',
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
    directory: dir,
    request: async () => new Response('[]'),
  });

  const now = Date.now();
  await writeFile(path.join(dir, 'ApplePi-Full-1.2.0-win-x64.exe'), 'old');
  await writeFile(path.join(dir, 'ApplePi-Full-1.3.1-win-x64.exe'), 'same');
  await writeFile(path.join(dir, 'ApplePi-Full-1.4.0-win-x64.exe'), 'newer');
  await writeFile(path.join(dir, 'stale.part'), 'partial');
  await writeFile(path.join(dir, 'fresh.part'), 'downloading');
  await writeFile(path.join(dir, 'notes.txt'), 'keep');
  const oldDate = new Date(now - 2 * 3600_000);
  await utimes(path.join(dir, 'stale.part'), oldDate, oldDate);

  const removed = await updater.pruneStaleInstallers({ now, partMaxAgeMs: 3600_000 });
  assert.deepEqual(removed.sort(), ['ApplePi-Full-1.2.0-win-x64.exe', 'ApplePi-Full-1.3.1-win-x64.exe', 'stale.part']);
  const left = (await readdir(dir)).sort();
  assert.deepEqual(left, ['ApplePi-Full-1.4.0-win-x64.exe', 'fresh.part', 'notes.txt']);
});

test('AgentService.evictIdleRuntimes enforces LRU cap and TTL while protecting active, busy, and approval runtimes', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'applepi-evict-'));
  const electronMock = `export const app = { getPath: () => ${JSON.stringify(tempRoot)}, isPackaged: false }; export const dialog = {}; export const BrowserWindow = class {}; export const safeStorage = { isEncryptionAvailable: () => false }; export const clipboard = {}; export const nativeImage = { createFromBuffer: () => ({ isEmpty: () => true }) }; export const shell = { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} };`;
  const hook = registerHooks({
    resolve(id, ctx, next) {
      if (id === 'electron') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(electronMock) };
      return next(id, ctx);
    },
  });
  t.after(async () => {
    hook.deregister();
    await rm(tempRoot, { recursive: true, force: true });
  });

  const { AgentService } = await import('../main/agent-service.js');
  const service = new AgentService(() => {}, null, { idleRuntimeMax: 1, idleRuntimeTtlMs: 60_000 });
  t.after(() => clearInterval(service._idleEvictTimer));
  const disposed = [];
  service._disposeRuntime = async (rt) => {
    disposed.push(rt.taskId);
    service.runtimes.delete(rt.taskId);
  };

  const now = 1_000_000;
  const make = (id, lastActiveAt, status = 'idle') => {
    const rt = new TaskRuntime(id, { cwd: tempRoot });
    rt.lastActiveAt = lastActiveAt;
    rt.status = status;
    service.runtimes.set(id, rt);
    return rt;
  };
  make('active', now - 999_000);
  make('busy', now - 999_000, 'running');
  make('approval', now - 999_000);
  make('expired-idle', now - 120_000);
  make('older-idle', now - 20_000);
  make('newest-idle', now - 5_000);
  service.activeTaskId = 'active';
  service.pendingApprovals.set('req-1', { taskId: 'approval' });

  const evicted = service.evictIdleRuntimes({ now, includeTtl: true });
  assert.deepEqual(evicted, ['expired-idle', 'older-idle']);
  assert.ok(service.runtimes.has('active'));
  assert.ok(service.runtimes.has('busy'));
  assert.ok(service.runtimes.has('approval'));
  assert.ok(service.runtimes.has('newest-idle'));
  assert.equal(service.runtimes.has('expired-idle'), false);
  assert.equal(service.runtimes.has('older-idle'), false);
});

test('browserGuard.attach rebinds listeners and invalidates previous guest targets', () => {
  const makeView = () => {
    const listeners = new Map();
    return {
      listeners,
      addEventListener(type, fn, opts) {
        listeners.set(type, fn);
        opts?.signal?.addEventListener('abort', () => {
          if (listeners.get(type) === fn) listeners.delete(type);
        });
      },
      getWebContentsId: () => 42,
      isLoadingMainFrame: () => false,
      getURL: () => 'https://example.com',
      executeJavaScript: async () => [1, 'entry-1', 'https://example.com'],
    };
  };
  const v1 = makeView();
  const v2 = makeView();
  const guard = createBrowserApprovalGuard(v1, () => 'tab-1');
  assert.equal(v1.listeners.size, 5);
  guard.attach(v2);
  assert.equal(v1.listeners.size, 0);
  assert.equal(v2.listeners.size, 5);
});

test('agent:control steer prepares image attachments and forwards them to session.steer', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'applepi-steer-img-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const imgPath = path.join(dir, 'sample.png');
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64');
  await writeFile(imgPath, pngBytes);

  const electronMock = `export const app = { getPath: () => ${JSON.stringify(dir)}, isPackaged: false }; export const dialog = {}; export const BrowserWindow = class {}; export const safeStorage = { isEncryptionAvailable: () => false }; export const clipboard = {}; export const nativeImage = { createFromBuffer: () => ({ isEmpty: () => true }) };`;
  const hook = registerHooks({
    resolve(id, ctx, next) {
      if (id === 'electron') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(electronMock) };
      return next(id, ctx);
    },
  });
  t.after(() => hook.deregister());

  const { registerSessionIpc } = await import('../main/session-ipc.js');
  const handlers = new Map();
  const mockIpc = { handle: () => {} };
  const handleAgent = (name, fn) => handlers.set(name, fn);
  const calls = [];
  const runtime = {
    taskId: 't1',
    status: 'running',
    abortRequested: false,
    session: {
      isStreaming: true,
      async steer(text, images) {
        calls.push({ text, images });
      },
    },
  };
  const service = {
    getRuntime: (id) => (id === 't1' ? runtime : null),
    async _prepareAttachments(paths) {
      assert.deepEqual(paths, [imgPath]);
      return {
        fileText: '<file name="sample.png"></file>',
        images: [{ type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') }],
      };
    },
  };
  registerSessionIpc({
    ipcMain: mockIpc,
    handleAgent,
    taskIndexService: null,
    getWindow: () => null,
    getAttachmentMetadata: async () => null,
    send: () => {},
    runTerminalCommand: async () => ({}),
    stopTerminalCommand: () => {},
    getAppVersionInfo: () => ({}),
    imageFromPngDataUrl: () => null,
  });
  const control = handlers.get('agent:control');
  assert.ok(control);

  await control(service, {}, { taskId: 't1', action: 'steer', text: '', filePaths: [imgPath] });
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /sample\.png/);
  assert.equal(calls[0].images.length, 1);
  assert.equal(calls[0].images[0].mimeType, 'image/png');
});
