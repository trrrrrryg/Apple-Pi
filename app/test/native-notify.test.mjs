import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { notifyTask } from '../main/native-notify.js';
test('validates, displays, and routes native notifications', async () => {
 let instance, routed, options;
 class Notification extends EventEmitter { static isSupported() { return true; } constructor(value) { super(); instance = this; options = value; } show() { this.emit('show'); } }
 const win = { isDestroyed: () => false, isVisible: () => false, isFocused: () => false, isMinimized: () => true, restore() { this.restored = true; }, show() {}, focus() {}, webContents: { isDestroyed: () => false, send: (...args) => { routed = args; } } };
 assert.equal(await notifyTask(Notification, () => win, { taskId: '', title: 'x', body: 'y' }), false);
 assert.equal(await notifyTask(Notification, () => win, { taskId: 'id', title: 'x', body: 'y' }), true);
 assert.equal(options.silent, true);
 instance.emit('click'); assert.equal(win.restored, true); assert.deepEqual(routed, ['notification:task', 'id']);
 win.isVisible = () => true; win.isFocused = () => true;
 assert.equal(await notifyTask(Notification, () => win, { taskId: 'id', title: 'x', body: 'y' }), false);
});
