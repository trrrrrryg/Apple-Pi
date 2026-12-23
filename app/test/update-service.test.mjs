import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { setImmediate as nextTick } from 'node:timers/promises';

test('update configuration, session verification, deferral and busy installation checks', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apple-pi-update-'));
  const configPath = path.join(root, 'app-update.yml');
  const previous = process.resourcesPath;
  process.resourcesPath = root;
  const updater = new EventEmitter();
  let installs = 0;
  updater.quitAndInstall = () => { installs++; };
  updater.checkForUpdates = async () => ({});
  updater.configOnDisk = { value: { provider: 'generic', publisherName: 'Test', url: 'https://example.invalid/' } };
  globalThis.testUpdater = updater;
  const fixture = path.join(root, 'mock-updater.cjs');
  await fs.writeFile(fixture, 'module.exports = { autoUpdater: globalThis.testUpdater };');
  const electron = `export const app={isPackaged:true,getVersion:()=> '2.1.2',getPath:()=>${JSON.stringify(root)}};
    export const dialog={ showMessageBox: async()=>({response:1}) };`;
  const hook = registerHooks({
    resolve(name, context, next) {
      if (name === 'electron-updater') return { shortCircuit: true, url: pathToFileURL(fixture).href };
      if (name === 'electron') return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(electron)}` };
      return next(name, context);
    },
  });
  t.after(async () => {
    hook.deregister();
    delete globalThis.testUpdater;
    if (previous === undefined) delete process.resourcesPath;
    else process.resourcesPath = previous;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const { UpdateService } = await import('../main/updater.js');
  const missing = new UpdateService(() => {});
  await missing.init();
  assert.match((await missing.checkForUpdates()).reason, /未配置/);
  assert.throws(() => missing.quitAndInstall());
  await fs.writeFile(configPath, '');
  await fs.writeFile(path.join(root, 'update-preferences.json'), JSON.stringify({ pendingUpdateVersion: '9.9.9' }));
  const events = [];
  let busy = false;
  const service = new UpdateService(channel => events.push(channel), { isBusy: () => busy });
  let saved;
  const save = service._savePreferences.bind(service);
  service._savePreferences = () => (saved = save());
  await service.init();
  assert.equal(service.getStatus().enabled, true);
  assert.equal(service.getStatus().pendingUpdateVersion, null);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.autoDownload, false);
  updater.emit('update-downloaded', { version: '2.1.1' });
  assert.throws(() => service.quitAndInstall(), /下载/);
  updater.emit('update-downloaded', { version: '2.1.3' });
  await nextTick();
  assert.ok(events.includes('updater:install-deferred'));
  assert.equal(installs, 0);
  busy = true;
  assert.throws(() => service.quitAndInstall(), /等待任务/);
  busy = false;
  service.quitAndInstall();
  service.quitAndInstall();
  await nextTick();
  assert.equal(installs, 1);
  await saved;
  const preferences = JSON.parse(await fs.readFile(path.join(root, 'update-preferences.json'), 'utf8'));
  assert.equal(preferences.pendingUpdateVersion, '2.1.3');

  // Verify requestInstallNow confirms before stopping active work, guards re-entrancy, and allows cancel
  let busyInstalls = 0;
  updater.quitAndInstall = () => { busyInstalls++; };
  const steps = [];
  let resolveConfirm;
  let confirmCalls = 0;
  const busyService = new UpdateService(() => {}, {
    isBusy: () => true,
    confirmBusyRestart: () => {
      confirmCalls++;
      steps.push(`confirm:${confirmCalls}`);
      return new Promise(resolve => { resolveConfirm = resolve; });
    },
    stopAllWork: async () => { steps.push('stop'); },
  });
  let busySaved;
  const saveBusy = busyService._savePreferences.bind(busyService);
  busyService._savePreferences = () => (busySaved = saveBusy());
  await busyService.init();
  busyService.downloadReady = true;
  busyService._pendingUpdateVersion = '2.5.0';

  const first = busyService.requestInstallNow();
  assert.deepEqual(await busyService.requestInstallNow(), { ok: false, cancelled: true });
  assert.equal(confirmCalls, 1);
  resolveConfirm(false);
  assert.deepEqual(await first, { ok: false, cancelled: true });
  assert.equal(busyInstalls, 0);
  assert.deepEqual(steps, ['confirm:1']);

  const second = busyService.requestInstallNow();
  resolveConfirm(true);
  assert.deepEqual(await second, { ok: true });
  await nextTick();
  assert.equal(busyInstalls, 1);
  assert.deepEqual(steps, ['confirm:1', 'confirm:2', 'stop']);
  await busySaved;
});
