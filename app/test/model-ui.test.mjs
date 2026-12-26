// In app/: $env:APPLE_PI_MODEL_UI_TEST='1'; node --test test/model-ui.test.mjs
// Explicit invocation keeps PNGs in a fresh system temp folder. The complete
// APPLE_PI_UI_TEST suite exercises the same DOM checks without retaining images.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { installModelFixture } from './model-ui-fixture.mjs';
import { installModelChecks } from './model-ui-checks.mjs';

const variants = [
  { width: 1280, height: 850, theme: 'dark', builtin: false },
  { width: 820, height: 720, theme: 'light', builtin: true },
  { width: 560, height: 700, theme: 'dark', builtin: false },
];

async function runVariant(BrowserWindow, variant, out) {
  const { width, height, theme } = variant;
  const label = `${theme}-${width}x${height}`;
  const win = new BrowserWindow({
    show: false, frame: false, useContentSize: true, width, height,
    webPreferences: {
      partition: `model-fixture-${width}`, backgroundThrottling: false,
      nodeIntegration: false, sandbox: true, contextIsolation: true,
    },
  });
  // Keep animation frames running without taking focus, as in ui-electron.
  // Hidden Windows webContents can throttle the frame-based selection checks.
  win.setOpacity(0);
  win.showInactive();
  const wc = win.webContents;
  const errors = [];
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_, cb) => {
    errors.push('外部请求已拦截');
    cb({ cancel: true });
  });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('console-message', details => {
    if (details.level === 'error') errors.push(details.message);
  });
  let phase = 'init';
  try {
    await win.loadURL('about:blank');
    wc.debugger.attach();
    await wc.debugger.sendCommand('Page.enable');
    await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
      source: `(${installModelFixture})(${JSON.stringify(variant)})`,
    });
    await win.loadFile(process.env.APPLE_PI_MODEL_RENDERER || path.resolve(import.meta.dirname, '../renderer/index.html'));
    await wc.executeJavaScript(`(${installModelChecks})()`);
    const phases = ['picker', 'settings', 'custom', 'fetch', 'save', 'create', 'complete'];
    if (variant.builtin) phases.splice(2, 0, 'builtin');
    phases.splice(2, 0, 'grok');
    for (phase of phases) {
      const stats = await wc.executeJavaScript(`window.modelChecks.${phase}()`);
      if (stats) console.log(label, phase, JSON.stringify(stats));
      if (out && !['save', 'complete'].includes(phase)) {
        const image = await wc.capturePage(undefined, { stayHidden: true, stayAwake: true });
        if (image.isEmpty()) throw new Error('截图为空');
        await fs.writeFile(path.join(out, `${label}-${phase}.png`), image.toPNG());
      }
    }
    if (errors.length) throw new Error('页面出现异常');
  } catch (error) {
    throw new Error(`${label} / ${phase}: ${error.message}\n${errors.join('\n')}`, { cause: error });
  } finally {
    win.destroy();
  }
}

if (process.versions.electron) {
  const { app, BrowserWindow } = await import('electron');
  app.on('window-all-closed', () => {});
  await app.whenReady();
  for (const variant of variants) await runVariant(BrowserWindow, variant, process.env.MODEL_TEST_SHOTS);
  app.exit(0);
} else {
  const { test } = await import('node:test');
  const capture = process.env.APPLE_PI_MODEL_UI_TEST === '1';
  const skip = !capture && process.env.APPLE_PI_UI_TEST !== '1';
  test('模型选择、推理强度、厂商检索、配置保存和多个窗口尺寸', { skip }, async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'apple-pi-model-'));
    try {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_TEST_CONTEXT;
      delete env.MODEL_TEST_SHOTS;
      if (capture) {
        env.MODEL_TEST_SHOTS = await fs.mkdtemp(path.join(os.tmpdir(), 'apple-pi-model-shots-'));
        console.log('模型界面截图目录', env.MODEL_TEST_SHOTS);
      }
      await fs.writeFile(path.join(temp, 'package.json'), JSON.stringify({ name: 'model-ui-test', main: 'index.cjs' }));
      await fs.writeFile(path.join(temp, 'index.cjs'),
        `import(${JSON.stringify(import.meta.url)}).catch(error => { console.error(error); require('electron').app.exit(1); });`);
      const binary = createRequire(import.meta.url)('electron');
      const result = spawnSync(binary, [temp, '--disable-backgrounding-occluded-windows', `--user-data-dir=${path.join(temp, 'profile')}`], {
        env, stdio: 'inherit', timeout: 110000, windowsHide: true,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Electron exited with ${result.status}`);
    } finally {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
