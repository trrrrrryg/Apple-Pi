import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function confirmBusyDialog(win, payload) {
  const wc = win.webContents;
  const id = randomUUID();
  return new Promise(resolve => {
    const cancel = () => finish(false);
    const reply = (event, token, ok) => {
      if (token === id && event.senderFrame === wc.mainFrame) finish(ok === true);
    };
    const navigating = event => { if (event.isMainFrame && !event.isSameDocument) cancel(); };
    const timer = setTimeout(cancel, 90000);
    function finish(ok) {
      clearTimeout(timer);
      wc.ipc.off('window:quitAnswer', reply);
      wc.off('destroyed', cancel);
      wc.off('render-process-gone', cancel);
      wc.off('did-start-navigation', navigating);
      win.off('hide', cancel);
      resolve(ok);
      if (!ok && !wc.isDestroyed()) {
        try { wc.send('window:dismissQuit', id); } catch {}
      }
    }
    wc.ipc.on('window:quitAnswer', reply);
    wc.once('destroyed', cancel);
    wc.once('render-process-gone', cancel);
    wc.on('did-start-navigation', navigating);
    win.once('hide', cancel);
    try { wc.send('window:confirmQuit', id, payload); } catch { cancel(); }
  });
}

// Keep the original BrowserWindow and its IPC endpoints alive. The renderer owns
// the message queue, while the main process owns sessions and terminal children.
export class BackgroundTray {
  #tray;
  #window;
  #enabled = true;
  #quitting = false;
  #confirming = false;
  #notified = false;
  #writes = Promise.resolve();

  constructor({ Tray, Menu, dialog, dataDir, icon, title, isBusy, hasApproval, isInstalling, quit }) {
    Object.assign(this, { Tray, Menu, dialog, icon, title, isBusy, hasApproval, isInstalling, quit });
    this.file = path.join(dataDir,'background-settings.json');
  }

  get enabled() { return this.#enabled; }

  async load() {
    try {
      const saved = JSON.parse(await fs.readFile(this.file,'utf8'));
      if (typeof saved.closeToTray === 'boolean') this.#enabled = saved.closeToTray;
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[tray] 无法加载后台运行设置');
    }
  }

  async setEnabled(value) {
    if (typeof value !== 'boolean') throw Error('后台运行设置必须为布尔值');
    const save = this.#writes.then(async () => {
      const tmp = this.file + '.' + process.pid + '.tmp';
      await fs.mkdir(path.dirname(this.file), { recursive:true });
      await fs.writeFile(tmp, JSON.stringify({closeToTray:value}), 'utf8');
      await fs.rename(tmp,this.file);
      this.#enabled = value;
      if (!value) {
        if (this.#window && !this.#window.isDestroyed() && !this.#window.isVisible()) this.restore();
        this.#destroyTray();
      }
      return value;
    });
    this.#writes = save.catch(() => {});
    return save;
  }

  bind(win) {
    this.#window = win;
    win.on('close', event => {
      if (!this.#enabled || this.#quitting || this.isInstalling()) return;
      event.preventDefault();
      try {
        this.#ensureTray();
        // Background animation frames and timers are used by the queue and browser tools.
        win.webContents.setBackgroundThrottling(false);
        win.hide();
      } catch (error) {
        console.warn('[tray] 无法收起窗口', error.message);
        this.restore();
        this.dialog.showErrorBox(this.title, '无法创建系统托盘，窗口已保留。可以通过「文件 → 退出」关闭应用。');
        return;
      }
      if (!this.hasApproval() && !this.#notified) {
        this.#notify('已转入后台，任务将继续运行。点击托盘图标恢复窗口，右键可退出。');
        this.#notified = true;
      }
    });
    win.on('show', () => {
      if (!win.webContents.isDestroyed()) win.webContents.setBackgroundThrottling(true);
    });
    // Do not veto Windows logoff. A query alone can be cancelled by another app.
    win.on('session-end', () => this.beginQuit());
    win.on('closed', () => {
      if (this.#window === win) this.#window = null;
      this.#destroyTray();
    });
  }

  #ensureTray() {
    if (this.#tray && !this.#tray.isDestroyed()) return;
    const tray = new this.Tray(this.icon);
    try {
      tray.setToolTip(this.title);
      tray.setContextMenu(this.Menu.buildFromTemplate([
        { label:'打开' + this.title, click:() => this.restore() },
        { type:'separator' },
        { label:'退出', click:() => this.requestQuit() },
      ]));
      tray.on('click', () => this.restore());
      tray.on('balloon-click', () => this.restore());
      this.#tray = tray;
    } catch (error) {
      tray.destroy();
      throw error;
    }
  }

  #notify(content) {
    try { this.#tray?.displayBalloon({ title:this.title, content, noSound:true }); }
    catch { /* Windows may disable notifications. The tray remains available. */ }
  }

  approval() {
    if (this.#window && !this.#window.isVisible() && !this.#quitting) {
      this.#notify('任务正在等待你的确认。点击此处返回苹果 Pi 处理。');
    }
  }

  restore() {
    const win = this.#window;
    if (!win || win.isDestroyed() || this.#quitting) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  async requestQuit() {
    if (this.#quitting || this.#confirming) return;
    if (this.isBusy() || this.hasApproval()) {
      this.#confirming = true;
      try {
        this.restore();
        const win = this.#window;
        if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
        if (!await confirmBusyDialog(win, this.#enabled) || win !== this.#window || win.isDestroyed()) return;
      } catch { return; }
      finally { this.#confirming = false; }
    }
    this.quit();
  }

  #destroyTray() {
    if (this.#tray && !this.#tray.isDestroyed()) this.#tray.destroy();
    this.#tray = null;
  }

  beginQuit() {
    this.#quitting = true;
    this.#destroyTray();
    return this.#writes;
  }
}
