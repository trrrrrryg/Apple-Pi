import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BackgroundTray } from '../main/background-tray.js';

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'pi-tray-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const state = { busy:false, approval:false, installing:false, quit:0, errors:0, response:0, trays:[] };
  class Tray extends EventEmitter {
    constructor() { super(); if (state.failTray) throw Error('tray unavailable'); state.trays.push(this); }
    setToolTip() {} setContextMenu(menu) { this.menu = menu; }
    displayBalloon(message) { if (state.failBalloon) throw Error('disabled'); this.balloon = message; }
    isDestroyed() { return !!this.destroyed; } destroy() { this.destroyed = true; }
  }
  class Window extends EventEmitter {
    visible = true; minimized = false; throttling = [];
    webContents = Object.assign(new EventEmitter(), {
      ipc:new EventEmitter(), mainFrame:{}, isDestroyed: () => false,
      setBackgroundThrottling: value => this.throttling.push(value),
      send: (channel,id) => {
        if (channel === 'window:confirmQuit') this.webContents.ipc.emit('window:quitAnswer',
          {senderFrame:this.webContents.mainFrame}, id, state.response === 1);
      }
    });
    isDestroyed() { return false; } isVisible() { return this.visible; } isMinimized() { return this.minimized; }
    hide() { this.visible = false; } show() { this.visible = true; this.emit('show'); } focus() { this.focused = true; }
    restore() { this.minimized = false; }
    close() { const event = { prevented:false, preventDefault() { this.prevented = true; } }; this.emit('close', event); return event; }
  }
  const dialog = { showErrorBox: () => state.errors++ };
  const tray = new BackgroundTray({ Tray, Menu:{ buildFromTemplate: x => x }, dialog, dataDir, icon:null, title:'Pi', isBusy:() => state.busy, hasApproval:() => state.approval, isInstalling:() => state.installing, quit:() => state.quit++ });
  const win = new Window(); tray.bind(win);
  return { state, tray, win, dataDir };
}

test('default close hides and tray click restores same window', async t => {
  const { tray, win, state } = await fixture(t); await tray.load();
  assert.equal(tray.enabled, true); assert.equal(win.close().prevented, true); assert.equal(win.visible, false);
  assert.deepEqual(win.throttling, [false]); assert.match(state.trays[0].balloon.content, /后台/);
  state.trays[0].emit('click'); assert.equal(win.visible, true); assert.equal(win.focused, true); assert.deepEqual(win.throttling, [false, true]);
});

test('setting persists, rejects invalid types, restores hidden window and permits close', async t => {
  const { tray, win, state, dataDir } = await fixture(t); win.close();
  await assert.rejects(tray.setEnabled('false')); assert.equal(tray.enabled, true);
  await tray.setEnabled(false); assert.equal(win.visible, true); assert.equal(state.trays[0].destroyed, true);
  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir,'background-settings.json'))), { closeToTray:false });
  assert.equal(win.close().prevented, false); await tray.load(); assert.equal(tray.enabled, false);
  await writeFile(path.join(dataDir,'background-settings.json'), '{"closeToTray":"true"}'); await tray.load(); assert.equal(tray.enabled, false);
});

test('quit ignores duplicate, foreign and stale answers and cancels when hidden', async t => {
  const {tray, win, state} = await fixture(t);
  state.busy = true;
  const wc = win.webContents, requests = [];
  wc.send = (channel,id) => { if (channel === 'window:confirmQuit') requests.push(id); };
  const first = tray.requestQuit();
  await tray.requestQuit();
  assert.equal(requests.length, 1);
  wc.ipc.emit('window:quitAnswer',{senderFrame:{}},requests[0],true);
  win.emit('hide'); await first;
  const second = tray.requestQuit();
  wc.ipc.emit('window:quitAnswer',{senderFrame:wc.mainFrame},requests[0],true);
  wc.emit('render-process-gone'); await second;
  assert.equal(state.quit, 0);
  assert.equal(wc.ipc.listenerCount('window:quitAnswer'),0);
});

test('busy or approval quit requires confirmation; installation and session end bypass close interception', async t => {
  const { tray, win, state } = await fixture(t); state.busy = true; win.close();
  await tray.requestQuit(); assert.equal(state.quit, 0); assert.equal(win.visible, true);
  state.response = 1; await tray.requestQuit(); assert.equal(state.quit, 1);
  state.busy = false; state.approval = true; state.response = 0; await tray.requestQuit(); assert.equal(state.quit, 1);
  state.installing = true; assert.equal(win.close().prevented, false); state.installing = false;
  win.emit('session-end'); assert.equal(win.close().prevented, false);
});

test('notification failure preserves tray; tray creation failure keeps window visible', async t => {
  const { win, state } = await fixture(t); state.failBalloon = true;
  assert.equal(win.close().prevented, true); assert.equal(win.visible, false); state.trays[0].emit('balloon-click'); assert.equal(win.visible, true);
  win.emit('closed'); state.failTray = true; assert.equal(win.close().prevented, true); assert.equal(win.visible, true); assert.equal(state.errors, 1);
});
