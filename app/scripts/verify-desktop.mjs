// node scripts/verify-desktop.mjs [path-to-unpacked-exe]
// This test never opens the operator's Electron profile or Pi configuration.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import electron from 'electron';
import { prepareReply, verifyReply } from './verify-replies.mjs';
import { verifyModels } from './verify-models.mjs';

const app = path.resolve(import.meta.dirname, '..');
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'apple-pi-test-'));
const output = process.env.APPLE_PI_TEST_OUTPUT;
const project = path.join(temp, '测试项目');
const profile = path.join(temp, 'profile');
await fs.mkdir(project);
await fs.mkdir(profile);
const replies = process.env.APPLE_PI_TEST_REPLIES === '1';
if (replies) await prepareReply(profile, project);
if (output) await fs.mkdir(output, { recursive: true });
const packed = process.argv[2];
const started = Date.now();
const child = spawn(packed ? path.resolve(packed) : electron, [
  ...(packed ? [] : [app]), `--user-data-dir=${profile}`, '--remote-debugging-port=0',
  '--disable-backgrounding-occluded-windows', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost' + (process.env.APPLE_PI_TEST_GITHUB === '1' ? ', EXCLUDE api.github.com' : ''),
], {
  cwd: project,
  env: { ...process.env, APPDATA: temp, LOCALAPPDATA: temp, USERPROFILE: temp, HOME: temp,
    ...(process.env.APPLE_PI_TEST_FULL === '1' ? {
      PATH: [path.join(process.env.SystemRoot, 'System32'),
        path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0')].join(';'),
      ProgramFiles: temp, 'ProgramFiles(x86)': temp,
    } : {}),
    PI_CODING_AGENT_DIR: path.join(temp, 'pi'), ELECTRON_RUN_AS_NODE: undefined },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let port, socket, count = 0;
const pending = new Map();
const errors = [];
const exit = once(child, 'exit');
child.stderr.on('data', data => {
  port ||= /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(data.toString())?.[1];
  if (!port || /Error|Exception/.test(data.toString())) console.warn(data.toString().slice(0, 500));
});
async function until(action) {
  const end = Date.now() + 45000;
  while (Date.now() < end && child.exitCode === null) {
    const result = await action();
    if (result) return result;
    await delay(150);
  }
  throw new Error(`Electron did not become ready (exit ${child.exitCode}, port ${port})`);
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++count;
    const timer = setTimeout(() => reject(new Error(method + ' timed out')), 45000);
    pending.set(id, result => {
      clearTimeout(timer);
      if (result.error) reject(new Error(result.error.message));
      else resolve(result.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
  return response.result.value;
}
async function screenshot(name, clip) {
  if (!output) return;
  const result = await send('Page.captureScreenshot', { format: 'png', clip });
  await fs.writeFile(path.join(output, `${name}.png`), Buffer.from(result.data, 'base64'));
}
try {
  const page = await until(async () => {
    if (!port) return;
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
    return list.find(item => item.type === 'page' && item.url.endsWith('/renderer/index.html'));
  });
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, 'open');
  socket.on('message', data => {
    const event = JSON.parse(data.toString());
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.exception?.description);
    pending.get(event.id)?.(event);
    pending.delete(event.id);
  });
  await send('Runtime.enable');
  await until(() => evaluate('!!window.piAgent && document.readyState === "complete"'));
  const paints = await evaluate(`performance.getEntriesByType('paint').map(p => ({
    name: p.name, timeMs: Math.round(performance.timeOrigin + p.startTime - ${started})
  }))`);
  console.log('Page loaded', Date.now() - started, 'ms', paints);
  const data = await evaluate(`(async () => ({
    version: await piAgent.getAppVersion(), updates: await piAgent.getUpdateStatus(),
    tasks: (await piAgent.loadTaskIndex()).tasks.length,
    isolated: typeof require === 'undefined' && typeof process === 'undefined',
    memoryUI: !!document.querySelector('[data-project-context-action="memory"]'),
    initialDiagram: performance.getEntriesByType('resource').some(r => r.name.includes('/mermaid/')),
  }))()`);
  console.log('Desktop IPC ready', Date.now() - started, 'ms', data);
  assert.ok(data.isolated && data.memoryUI && !data.initialDiagram && data.version.version);
  assert.equal(data.tasks, replies ? 1 : 0);
  assert.equal(data.updates.enabled, process.env.APPLE_PI_TEST_FULL === '1');
  if (process.env.APPLE_PI_TEST_FULL === '1') {
    if (process.env.APPLE_PI_TEST_GITHUB === '1') {
      const result = await until(() => evaluate('piAgent.getUpdateStatus().then(s => (s.checked || s.latestVersion || s.error) ? s : null)'));
      console.log('GitHub startup check',result.checked,result.latestVersion,result.error);
      assert.equal(result.error,null);
      assert.ok(result.checked || result.latestVersion);
    }
    const env = await evaluate('piAgent.getEnvironmentStatus()');
    const git = env.entries.find(item => item.id === 'git');
    console.log('Required components', env.requiredReady, '/', env.requiredTotal, git.detail);
    assert.ok(env.allRequiredReady);
    assert.equal(git.state, 'ready');
    console.log('Optional Python', env.entries.find(item => item.id === 'python').state);
  }
  if (replies) await verifyReply({ send, evaluate, until, screenshot });
  if (process.env.APPLE_PI_TEST_SSH === '1') {
    const {verifySsh} = await import('./verify-ssh.mjs');
    await verifySsh({profile, send, evaluate, until, screenshot});
  }
  if (process.env.APPLE_PI_TEST_PLAN_SHEET === '1') {
    const { verifyPlanSheet } = await import('./verify-plan-sheet.mjs');
    await verifyPlanSheet({ send, evaluate, until, screenshot });
  }
  if (process.env.APPLE_PI_TEST_STUDIO === "1") {
    const { verifyStudio } = await import("./verify-theme-studio.mjs");
    await verifyStudio({ project, send, evaluate, until, screenshot });
  }
  if (process.env.APPLE_PI_TEST_USAGE === "1") {
    const { verifyUsage } = await import("./verify-usage.mjs");
    await verifyUsage({ profile, send, evaluate, until, screenshot });
  }
  const session = await evaluate(`piAgent.createSession({taskId:'test', cwd:${JSON.stringify(project)}})`);
  assert.equal(session.ok, true);
  assert.equal((await evaluate('piAgent.getState("test")')).taskId, 'test');
  assert.deepEqual((await evaluate('piAgent.getHistory("test", {cursor:null})')).messages, []);
  console.log('Session ready', Date.now() - started, 'ms');
  await screenshot('desktop');
  const counts = await evaluate(`(async () => {
    const { createAssistantRenderer } = await import('./chat-stream.js');
    const { createProseRenderer } = await import('./reply-prose.js');
    const el = document.createElement('div');
    const render = createAssistantRenderer({ appendText:createProseRenderer({}) });
    let source = '| a | b |\\n| --- | --- |\\n';
    for (let i=0; i<120; i++) {
      source += '| ' + i + ' | 中文 |\\n';
      render(el,source,true);
    }
    const streamed = el.querySelectorAll('tbody tr').length;
    render(el,source,false);
    return [streamed,el.querySelectorAll('tbody tr').length];
  })()`);
  assert.deepEqual(counts,[120,120]);
  if (!replies) {
    assert.ok(await evaluate("document.querySelector('#mini-review-panel').getAttribute('aria-hidden')==='true'"));
    await evaluate("document.documentElement.dataset.theme='dark'; document.querySelector('#btn-mini-review').click(); true");
    await delay(300);
    assert.ok(await evaluate("document.querySelector('#mini-review-panel').getAttribute('aria-hidden')==='false'"));
    await evaluate("document.querySelector('#btn-mini-review').click(); document.querySelector('#btn-mini-review').click(); document.querySelector('#btn-mini-review').click(); true");
    await delay(300);
    assert.ok(await evaluate("document.querySelector('#mini-review-panel').getAttribute('aria-hidden')==='true'"));
    await screenshot('dark-workspace');
    await evaluate("document.documentElement.dataset.theme='light'; true");
    const chooseBackground = value => evaluate(`(() => {
      document.querySelector('#btn-open-settings').click();
      document.querySelector('[data-tab="appearance"]').click();
      const button = document.querySelector('[data-prism-setting="background"][data-prism-value="' + ${JSON.stringify(value)} + '"]');
      if (!button.getClientRects().length) throw Error('背景切换不可见');
      button.click();
      return button.getAttribute('aria-pressed');
    })()`);
    const layersHidden = `[...document.querySelectorAll('.prism-ripple-host,.horizon-aura-host')].every(el => getComputedStyle(el).display === 'none')`;
    assert.equal(await chooseBackground('solid'), 'true');
    assert.ok(await evaluate(layersHidden));
    await delay(300);
    await screenshot('background-settings');
    const colors = await evaluate(`(() => {
      const choose = value => document.querySelector('[data-prism-value="' + value + '"]').click();
      const saved = JSON.parse(localStorage.getItem("pi_prism_appearance"));
      choose('dynamic'); choose('solid');
      const colors = ['obsidian','charcoal','alabaster','crystal'].map(value => {
        choose(value);
        const css = getComputedStyle(document.querySelector('#workspace'));
        if (css.backgroundImage !== 'none' || !(${layersHidden})) throw Error('纯色背景仍显示图层');
        return css.backgroundColor;
      });
      choose(saved.palette);
      return colors;
    })()`);
    assert.equal(new Set(colors).size, 4);
    await evaluate("document.querySelector('#btn-close-settings').click(); true");
    await delay(300);
    await screenshot('solid-workspace');
    const origin = await evaluate('performance.timeOrigin');
    await send('Page.reload');
    await until(() => evaluate(`performance.timeOrigin !== ${origin} && document.documentElement.dataset.background === 'solid'`).catch(() => false));
    assert.ok(await evaluate(layersHidden));
    assert.ok(await evaluate("!document.querySelector('#horizon-aura[data-ready], #ripple-field[data-ready]')"));
    assert.equal(await chooseBackground('dynamic'), 'true');
    await evaluate("document.querySelector('#btn-close-settings').click(); true");
    await until(() => evaluate("!!document.querySelector('#horizon-aura[data-ready],.horizon-aura-host[data-unavailable]')"));
    assert.equal(await evaluate(layersHidden), false);
    console.log('PASS: solid background, reload and dynamic restoration');
  }
  console.log('PASS: incremental table rendering and workspace checks');
  if (process.env.APPLE_PI_TEST_MODELS === '1') await verifyModels({ evaluate, until, screenshot });
  const projectJson = JSON.stringify({ name: '测试项目', path: project });
  const open = `import(location.href.replace(/index.html$/, 'project-memory-ui.js')).then(m => m.openProjectMemory(${projectJson}))`;
  await evaluate(open);
  await until(() => evaluate(`!!document.querySelector('#notes-text:enabled')`));
  await evaluate(`document.querySelector('#notes-text').value='使用中文'; document.querySelector('.project-notes form').requestSubmit(); true`);
  await until(() => evaluate(`!document.querySelector('.project-notes')`));
  await send('Emulation.setDeviceMetricsOverride', { width: 680, height: 560, deviceScaleFactor: 1.25, mobile: false });
  await evaluate(open);
  assert.equal(await evaluate('document.querySelector("#notes-text").value'), '使用中文');
  assert.ok(await evaluate(`document.querySelector('.project-notes').scrollWidth <= document.querySelector('.project-notes').clientWidth`));
  await screenshot('notes');
  await evaluate('document.querySelector(".project-notes").close()');
  const svg = await evaluate(`(async () => {
    const mermaid = (await import(new URL('../node_modules/mermaid/dist/mermaid.esm.min.mjs', location.href).href)).default;
    mermaid.initialize({startOnLoad:false, securityLevel:'strict'});
    return (await mermaid.render('testChart', 'flowchart LR\\n  A-->B')).svg.includes('<svg');
  })()`);
  assert.ok(svg);
  assert.deepEqual(errors, []);
  console.log('PASS: isolated IPC, memory save/reopen, narrow viewport, lazy Mermaid rendering');
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    await evaluate('setTimeout(()=>window.piAgent?.closeWindow(),20);true').catch(() => {});
    socket.close();
    await Promise.race([exit, delay(4000, null, { ref: false })]);
  }
  if (child.exitCode === null) child.kill();
  await exit;
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 4 });
}
