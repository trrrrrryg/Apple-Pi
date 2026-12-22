import { BrowserWindow, globalShortcut, ipcMain, screen } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OVERLAY_HTML = path.join(__dirname, "..", "renderer", "cua-overlay.html");
const HUD_HTML = path.join(__dirname, "..", "renderer", "cua-hud.html");
const HUD_PRELOAD = path.join(__dirname, "..", "preload", "cua-hud-preload.cjs");
const EMERGENCY_SHORTCUT = "Alt+Shift+Escape";

export class CuaOverlayManager {
  constructor({ onEmergencyStop = null } = {}) {
    this.onEmergencyStop = onEmergencyStop;
    this.borderWindows = [];
    this.hudWindow = null;
    this.active = false;
    this.previewTimer = null;
    this.shortcutRegistered = false;
    this.currentTitle = "苹果Pi 正在操控你的电脑";
    this.currentStatus = "准备中…";
    this._ipcBound = false;
    this._bindIpc();
  }

  _bindIpc() {
    if (this._ipcBound) return;
    this._ipcBound = true;
    this._onStopIpc = () => {
      this._triggerEmergencyStop();
    };
    ipcMain.on("cua:emergencyStop", this._onStopIpc);
  }

  _triggerEmergencyStop() {
    const wasPreview = Boolean(this.previewTimer);
    this.hide();
    if (!wasPreview) {
      try {
        this.onEmergencyStop?.();
      } catch (error) {
        console.warn("[CUA] emergency stop handler error:", error?.message ?? error);
      }
    }
  }

  _registerShortcut() {
    if (this.shortcutRegistered) return;
    try {
      this.shortcutRegistered = globalShortcut.register(EMERGENCY_SHORTCUT, () => {
        this._triggerEmergencyStop();
      });
    } catch {
      this.shortcutRegistered = false;
    }
  }

  _unregisterShortcut() {
    if (!this.shortcutRegistered) return;
    try { globalShortcut.unregister(EMERGENCY_SHORTCUT); } catch {}
    this.shortcutRegistered = false;
  }

  _createBorderWindow(display, index) {
    const { x, y, width, height } = display.bounds;
    const bw = new BrowserWindow({
      x,
      y,
      width,
      height,
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      enableLargerThanScreen: true,
      show: false,
      webPreferences: {
        preload: HUD_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    bw._cuaDisplayIndex = index;
    bw.setAlwaysOnTop(true, "screen-saver");
    bw.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    bw.setIgnoreMouseEvents(true, { forward: false });
    try { bw.setContentProtection(true); } catch {}
    bw.loadFile(OVERLAY_HTML);
    bw.once("ready-to-show", () => {
      if (!bw.isDestroyed() && this.active) {
        bw.setBounds({ x, y, width, height });
        bw.showInactive();
      }
    });
    return bw;
  }

  _createHudWindow(primaryDisplay) {
    const width = 468;
    const height = 56;
    const workArea = primaryDisplay.workArea ?? primaryDisplay.bounds;
    const x = Math.round(workArea.x + (workArea.width - width) / 2);
    const y = Math.round(workArea.y + 10);
    const hw = new BrowserWindow({
      x,
      y,
      width,
      height,
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      webPreferences: {
        preload: HUD_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    hw.setAlwaysOnTop(true, "screen-saver");
    hw.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    try { hw.setContentProtection(true); } catch {}
    hw.loadFile(HUD_HTML);
    hw.webContents.once("did-finish-load", () => {
      if (hw.isDestroyed()) return;
      hw.webContents.send("cua:status", {
        title: this.currentTitle,
        statusText: this.currentStatus,
      });
    });
    hw.once("ready-to-show", () => {
      if (!hw.isDestroyed() && this.active) hw.showInactive();
    });
    return hw;
  }

  _destroyWindows() {
    for (const bw of this.borderWindows) {
      if (bw && !bw.isDestroyed()) {
        try { bw.destroy(); } catch {}
      }
    }
    this.borderWindows = [];
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      try { this.hudWindow.destroy(); } catch {}
    }
    this.hudWindow = null;
  }

  show({ title = "苹果Pi 正在操控你的电脑", statusText = "准备操控…", marqueeEnabled = true } = {}) {
    clearTimeout(this.previewTimer);
    this.previewTimer = null;
    this.currentTitle = title;
    this.currentStatus = statusText;

    if (this.active) {
      this.updateStatus(statusText);
      return;
    }
    this.active = true;
    this._registerShortcut();

    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay() || displays[0];
    if (marqueeEnabled) {
      this.borderWindows = displays.map((display, idx) => this._createBorderWindow(display, idx));
    }
    if (primary) {
      this.hudWindow = this._createHudWindow(primary);
    }
  }

  updateStatus(statusText, pulse = null) {
    if (statusText) this.currentStatus = String(statusText);
    if (!this.active) return;
    if (this.hudWindow && !this.hudWindow.isDestroyed()) {
      this.hudWindow.webContents.send("cua:status", {
        title: this.currentTitle,
        statusText: this.currentStatus,
      });
    }
    if (pulse && typeof pulse.normX === "number" && typeof pulse.normY === "number") {
      const targetIdx = Number.isInteger(pulse.displayIndex) ? pulse.displayIndex : 0;
      const bw = this.borderWindows[targetIdx] || this.borderWindows[0];
      if (bw && !bw.isDestroyed()) {
        bw.webContents.send("cua:pulse", pulse);
      }
    }
  }

  preview(durationMs = 4500) {
    this.hide();
    this.show({
      title: "苹果Pi 正在操控你的电脑（预览）",
      statusText: "四周跑马灯已亮起 · 按 Alt+Shift+Esc 或点右侧可关闭",
      marqueeEnabled: true,
    });
    const clamped = Math.max(1500, Math.min(15000, Number(durationMs) || 4500));
    this.previewTimer = setTimeout(() => {
      this.previewTimer = null;
      this.hide();
    }, clamped);
    return { ok: true, durationMs: clamped };
  }

  hide() {
    clearTimeout(this.previewTimer);
    this.previewTimer = null;
    this.active = false;
    this._unregisterShortcut();
    this._destroyWindows();
  }

  dispose() {
    this.hide();
    if (this._ipcBound && this._onStopIpc) {
      ipcMain.removeListener("cua:emergencyStop", this._onStopIpc);
      this._ipcBound = false;
    }
  }
}
