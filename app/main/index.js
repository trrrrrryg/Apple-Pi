import { app, BrowserWindow, dialog, ipcMain as electronIpc, Menu, nativeImage, nativeTheme, screen, shell, Tray, Notification } from "electron";
import { notifyTask } from './native-notify.js';
import { registerSsh } from './ssh-ipc.js';
import { BackgroundTray, confirmBusyDialog } from './background-tray.js';
import { PurgeService, registerPurgeIpc } from './purge-service.js';
import { createSearxngService } from './searxng-service.js';
import { release } from "node:os";
import dns from "node:dns";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Windows/代理环境下优先 IPv4 并收紧 Happy Eyeballs 超时，避免 IPv6 静默丢包拖慢建连 0.5~2s
try { dns.setDefaultResultOrder("ipv4first"); } catch {}
try { net.setDefaultAutoSelectFamilyAttemptTimeout?.(250); } catch {}
import { registerWorkspaceIpc, localIpc } from './workspace-ipc.js';
import { registerWindowMenu } from './window-menu.js';
import { registerSessionIpc } from './session-ipc.js';
import { registerFeatureIpc } from './feature-ipc.js';
import { ProjectMemory } from './project-memory.js';
import { TaskIndexService } from "./task-index-service.js";
import { BotService } from "./bot-service.js";
import { CuaOverlayManager } from "./cua-overlay.js";
import { CuaService } from "./cua-service.js";
import { TurnJournal } from './turn-journal.js';
import { UpdateService } from "./updater.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ICON_PATH = path.join(__dirname, "..", "renderer", "assets", "app-icon-rounded.ico")
  .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
const stableBuild = app.getName() === "pi-desktop-agent-stable" || app.getName() === "苹果Pi 正式版";
const rendererFile = path.join(__dirname, '..', 'renderer', 'index.html');

let win = null;
let agentService = null;
let purgeService = null;
let searxngService = null;
let backgroundTray = null;
let projectMemory;
let updateService = null;
let cuaOverlay = null;
let cuaService = null;
let displayZoomPreferences = {};
let displayZoomTimer = null;
let taskIndexService = null;
const terminalProcesses = new Map();
let ssh;

function hasActiveWork() {
  return ssh?.isBusy() || terminalProcesses.size > 0 || agentService?.activeBotRuns.size > 0 ||
    [...(agentService?.runtimes.values() ?? [])].some(r => r.isBusy() || r.manualCompaction);
}

async function stopAllActiveWork() {
  for (const reqId of [...terminalProcesses.keys()]) {
    try { stopTerminalCommand(reqId); } catch {}
  }
  if (agentService) {
    for (const botId of [...(agentService.activeBotRuns?.keys() ?? [])]) {
      try { agentService.abortBot?.(botId); } catch {}
    }
    const aborts = [];
    for (const [taskId, rt] of [...(agentService.runtimes?.entries() ?? [])]) {
      try { agentService._clearPendingApprovals?.(rt); } catch {}
      aborts.push(Promise.resolve().then(() => agentService.abort?.(taskId)).catch(() => {}));
    }
    if (aborts.length > 0) {
      await Promise.race([
        Promise.allSettled(aborts),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
  }
  try { ssh?.dispose(); } catch {}
}

function sendToRenderer(channel, payload) {
  if (channel === "agent:planUpdate" && payload?.taskId) {
    const rt = agentService?.getRuntime(payload.taskId);
    if (rt) {
      try { agentService.turnJournal?.plan(rt,payload); }
      catch (e) { console.warn("无法保存任务步骤",e.code); }
    }
  }
  if (channel === "agent:event" && payload?.taskId) {
    const rt = agentService?.getRuntime(payload.taskId);
    if (rt) {
      try { agentService.turnJournal?.event(rt, payload); }
      catch (err) { console.warn('无法保存任务时间线',err.code); }
    }
  }
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

// Only one process may update the profile's task index and project notes.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win || win.isDestroyed()) return;
    if (backgroundTray) return backgroundTray.restore();
    if (win.isMinimized()) win.restore();
    win.focus();
  });
}

function getAppVersionInfo() {
  return {
    version: app.getVersion(),
    channel: app.isPackaged ? (stableBuild ? "正式版" : "内部预览版") : "开发版",
  };
}

function imageFromPngDataUrl(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/png;base64,")) {
    throw new Error("图表图片数据无效");
  }
  if (dataUrl.length > 24 * 1024 * 1024) throw new Error("图表图片过大，无法导出");
  const image = nativeImage.createFromDataURL(dataUrl);
  if (image.isEmpty()) throw new Error("图表图片无法读取");
  return image;
}

const DISPLAY_ZOOM_STEPS = new Set([1, 1.1, 1.25, 1.5]);
const BROWSER_ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

function isAllowedBrowserUrl(value) {
  try {
    return BROWSER_ALLOWED_PROTOCOLS.has(new URL(String(value)).protocol);
  } catch {
    return false;
  }
}

async function resolveTerminalCwd(value) {
  if (value) {
    const candidate = path.resolve(String(value));
    try {
      if ((await fs.stat(candidate)).isDirectory()) return candidate;
    } catch { /* Fall back to the user's default directory. */ }
  }
  try {
    return app.getPath("documents");
  } catch {
    return app.getPath("home");
  }
}

function terminalCommand(shellType, command) {
  if (shellType === "cmd") return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] };
  return { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command] };
}

async function runTerminalCommand(event, { requestId, cwd, shellType, command } = {}) {
  const id = String(requestId || "");
  const input = String(command || "").trim();
  if (!id || !input) throw new Error("终端命令不能为空");
  if (terminalProcesses.has(id)) throw new Error("终端命令正在执行");
  if (input.length > 16000) throw new Error("终端命令过长");
  const workingDirectory = await resolveTerminalCwd(cwd);
  const spec = terminalCommand(shellType, input);
  return new Promise((resolve, reject) => {
    const child = spawn(spec.file, spec.args, { cwd: workingDirectory, windowsHide: true });
    terminalProcesses.set(id, child);
    const send = (stream, chunk) => event.sender.send("terminal:output", { requestId: id, stream, data: String(chunk) });
    child.stdout.on("data", (chunk) => send("stdout", chunk));
    child.stderr.on("data", (chunk) => send("stderr", chunk));
    child.once("error", (error) => { terminalProcesses.delete(id); reject(error); });
    child.once("close", (code, signal) => { terminalProcesses.delete(id); resolve({ cwd: workingDirectory, code, signal, shellType: shellType === "cmd" ? "cmd" : "powershell" }); });
  });
}

function stopTerminalCommand(requestId) {
  const child = terminalProcesses.get(String(requestId || ""));
  if (!child) return { ok: false };
  terminalProcesses.delete(String(requestId));
  if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
  else child.kill("SIGTERM");
  return { ok: true };
}

function hardenBrowserGuest(guestContents) {
  guestContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const blockUnsafeNavigation = (event, url) => {
    if (!isAllowedBrowserUrl(url)) event.preventDefault();
  };
  guestContents.on("will-navigate", blockUnsafeNavigation);
  guestContents.on("will-redirect", blockUnsafeNavigation);
  guestContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  guestContents.session.setPermissionCheckHandler(() => false);
  guestContents.session.on("will-download", (event) => event.preventDefault());
}

function getDisplayZoomConfigPath() {
  return path.join(app.getPath("userData"), "display-zoom.json");
}

function normalizeDisplayZoom(value, fallback = 1) {
  const zoom = Number(value);
  return DISPLAY_ZOOM_STEPS.has(zoom) ? zoom : fallback;
}

async function loadDisplayZoomPreferences() {
  try {
    const stored = JSON.parse(await fs.readFile(getDisplayZoomConfigPath(), "utf8"));
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
    displayZoomPreferences = Object.fromEntries(
      Object.entries(stored).flatMap(([displayId, zoom]) =>
        DISPLAY_ZOOM_STEPS.has(Number(zoom)) ? [[displayId, Number(zoom)]] : []
      )
    );
  } catch (error) {
    if (error?.code !== "ENOENT") console.warn("Unable to load display zoom preferences:", error);
  }
}

async function saveDisplayZoomPreferences() {
  await fs.writeFile(getDisplayZoomConfigPath(), JSON.stringify(displayZoomPreferences, null, 2), "utf8");
}

function getDisplayZoomInfo(targetWindow) {
  const display = screen.getDisplayMatching(targetWindow.getBounds());
  const displayId = String(display.id);
  // Let Chromium render at the operating system's native per-monitor DPI.
  // A forced fractional page zoom (previously 125% on 100% displays) causes a
  // second rasterization pass that can make text edges uneven on external panels.
  const zoom = normalizeDisplayZoom(displayZoomPreferences[displayId], 1);
  return { displayId, label: display.label || "当前显示器", zoom };
}

function applyDisplayZoom(targetWindow) {
  if (!targetWindow || targetWindow.isDestroyed()) return;
  const info = getDisplayZoomInfo(targetWindow);
  const currentZoom = targetWindow.webContents.getZoomFactor();
  const changed = Math.abs(currentZoom - info.zoom) > 0.001;
  if (changed) targetWindow.webContents.setZoomFactor(info.zoom);
  targetWindow.webContents.send("window:displayZoom", { ...info, changed });
}

function scheduleDisplayZoom(targetWindow) {
  clearTimeout(displayZoomTimer);
  displayZoomTimer = setTimeout(() => applyDisplayZoom(targetWindow), 120);
}

const IMAGE_MIME_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
]);

async function getAttachmentMetadata(filePath) {
  const stats = await fs.stat(filePath);
  if (!stats.isFile()) return null;

  const extension = path.extname(filePath).toLowerCase();
  const mimeType = IMAGE_MIME_TYPES.get(extension) ?? null;
  let previewDataUrl = null;
  if (mimeType) {
    const image = nativeImage.createFromPath(filePath);
    if (!image.isEmpty()) {
      previewDataUrl = image.resize({ width: 96, height: 96, quality: "good" }).toDataURL();
    } else if (stats.size <= 512 * 1024) {
      const raw = await fs.readFile(filePath);
      previewDataUrl = `data:${mimeType};base64,${raw.toString("base64")}`;
    }
  }

  return {
    path: filePath,
    name: path.basename(filePath),
    size: stats.size,
    mimeType,
    previewDataUrl,
  };
}

const windowBase = "#0d1117";
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 640,
    minHeight: 540,
    backgroundColor: windowBase,
    title: "苹果Pi",
    icon: APP_ICON_PATH,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: true,
    },
  });

  win.removeMenu();
  backgroundTray?.bind(win);
  win.setMenuBarVisibility(false);
  // The application shell never needs to navigate away from its local renderer.
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    if (!isAllowedBrowserUrl(params.src)) {
      event.preventDefault();
      return;
    }
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    params.partition = "persist:pi-browser";
  });
  win.webContents.on("did-attach-webview", (_event, guestContents) => hardenBrowserGuest(guestContents));

  win.webContents.on('did-start-navigation', (_event, details, inPlace, main) => {
    if (typeof details === 'object' ? details.isMainFrame && !details.isSameDocument : main && !inPlace) ssh?.dispose();
  });
  win.webContents.on('render-process-gone', () => ssh?.dispose());
  win.loadFile(rendererFile);

  const sendMaximizedState = (isMaximized) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send("window:maximized", isMaximized);
  };
  const sendWindowActivity = () => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send("window:activity", {
      visible: win.isVisible(),
      focused: win.isFocused(),
      minimized: win.isMinimized(),
    });
  };
  win.on("maximize", () => sendMaximizedState(true));
  win.on("unmaximize", () => sendMaximizedState(false));
  win.on("show", sendWindowActivity);
  win.on("hide", sendWindowActivity);
  win.on("minimize", sendWindowActivity);
  win.on("restore", sendWindowActivity);
  win.on("focus", sendWindowActivity);
  win.on("blur", sendWindowActivity);
  win.webContents.on("did-finish-load", () => {
    sendMaximizedState(win.isMaximized());
    sendWindowActivity();
    applyDisplayZoom(win);
  });
  win.on("move", () => scheduleDisplayZoom(win));

  win.on("closed", () => {
    ssh?.dispose();
    cuaOverlay?.hide();
    win = null;
    if (backgroundTray && !completingQuit && !updateService?.isInstallRequested()) app.quit();
  });
}

function setupIpc() {
  const ipcMain = localIpc(electronIpc, () => win?.webContents, rendererFile);
  ssh = registerSsh(ipcMain, () => win);
  ipcMain.handle("notification:task", (_event, payload) => notifyTask(Notification, () => win, payload));
  registerPurgeIpc(ipcMain, purgeService, dialog, () => win);
  const send = sendToRenderer;

  const browserAutomationRequests = new Map();
  const runBrowserAutomation = (action, payload = {}, taskId) => new Promise((resolve, reject) => {
    const requestId = `browser-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timeoutId = setTimeout(() => {
      browserAutomationRequests.delete(requestId);
      reject(new Error("浏览器自动化请求超时"));
    }, 30000);
    browserAutomationRequests.set(requestId, { resolve, reject, timeoutId });
    send("browser:automationRequest", { requestId, action, payload, taskId });
  });
  projectMemory = new ProjectMemory(app.getPath('userData'));
  const botService = new BotService({ dataDir: app.getPath("userData") });
  cuaOverlay = new CuaOverlayManager({
    onEmergencyStop: () => {
      cuaService?.abortActiveActions();
      const ownerTaskId = agentService?.cuaOwner?.taskId ?? null;
      if (ownerTaskId) {
        void agentService.abort(ownerTaskId).catch(() => {});
      }
      send("cua:state", { active: false, taskId: null, stoppedByUser: true });
    },
  });
  cuaService = new CuaService({ overlay: cuaOverlay });
  let loading;
  const handleAgent = (name, handler) => ipcMain.handle(name, async (event, ...args) => {
    const frame = event.senderFrame;
    loading ??= import('./agent-service.js').then(({ AgentService }) => {
      if (completingQuit) throw new Error('应用正在关闭');
      agentService = new AgentService(send, runBrowserAutomation, {
        purgeService,
        searxngService,
        botService,
        cuaService,
        cuaOverlay,
        sshService: ssh,
        lazyAutomationTools: true,
      });
      agentService.turnJournal = new TurnJournal(app.getPath("userData"));
      agentService.projectMemory = projectMemory;
      return agentService;
    });
    const service = await loading;
    if (completingQuit || !win || event.sender !== win.webContents || frame !== event.sender.mainFrame) {
      throw new Error('窗口已切换，请重试');
    }
    return handler(service, event, ...args);
  });

  const getWindow = () => win;
  registerSessionIpc({ ipcMain, handleAgent, taskIndexService, getWindow, getAttachmentMetadata,
    send, runTerminalCommand, stopTerminalCommand, getAppVersionInfo });
  registerFeatureIpc({ ipcMain, handleAgent, botService, cuaOverlay, cuaService, getLoadedAgentService: () => agentService,
    browserAutomationRequests, getWindow, imageFromPngDataUrl, searxngService, isQuitting: () => completingQuit });
  registerWorkspaceIpc(ipcMain, { projectMemory, getActiveRuntime: () => agentService?.getActiveRuntime() });

  updateService.registerIpc(ipcMain);

  ipcMain.handle("window:acrylic", (_, requested) => {
    if (process.platform !== "win32" || Number(release().split(".")[2]) < 22621) return false;
    const enable = requested === true && !nativeTheme.prefersReducedTransparency &&
      !nativeTheme.shouldUseHighContrastColors;
    try {
      win.setBackgroundMaterial(enable ? "acrylic" : "none");
      win.setBackgroundColor(enable ? "#00000000" : windowBase);
      return enable;
    } catch {
      win.setBackgroundColor(windowBase);
      return false;
    }
  });
  ipcMain.handle("window:minimize", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.handle("window:toggleMaximize", (event) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow) return false;
    if (targetWindow.isMaximized()) targetWindow.unmaximize();
    else targetWindow.maximize();
    return targetWindow.isMaximized();
  });

  ipcMain.handle("window:close", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });
  ipcMain.handle('window:getCloseToTray', () => backgroundTray?.enabled ?? null);
  ipcMain.handle('window:setCloseToTray', (_event, enabled) => {
    if (!backgroundTray) throw Error('当前平台不支持后台运行');
    return backgroundTray.setEnabled(enabled);
  });

  ipcMain.handle("window:isMaximized", (event) => {
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
  });

  ipcMain.handle("window:getDisplayZoom", (event) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    return targetWindow ? getDisplayZoomInfo(targetWindow) : { displayId: null, label: "当前显示器", zoom: 1 };
  });

  ipcMain.handle("window:setDisplayZoom", async (event, zoom) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow) throw new Error("窗口不可用");
    const info = getDisplayZoomInfo(targetWindow);
    const nextZoom = normalizeDisplayZoom(zoom, info.zoom);
    displayZoomPreferences[info.displayId] = nextZoom;
    await saveDisplayZoomPreferences();
    applyDisplayZoom(targetWindow);
    return { ...getDisplayZoomInfo(targetWindow), zoom: nextZoom };
  });

  registerWindowMenu(ipcMain, backgroundTray);
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  app.setAppUserModelId(stableBuild ? "com.applepi.desktop.stable" : "com.applepi.desktop");
  await loadDisplayZoomPreferences();
  taskIndexService = new TaskIndexService(app.getPath("userData"));
  updateService = new UpdateService(sendToRenderer, {
    isBusy: () => hasActiveWork() || agentService?.pendingApprovals?.size > 0,
    confirmBusyRestart: async () => {
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
      backgroundTray?.restore();
      return confirmBusyDialog(win, {
        title: '还有任务在运行',
        detail: '立即重启安装更新将停止所有正在运行的任务和终端命令。',
        confirmText: '停止任务并重启',
        background: false,
      });
    },
    stopAllWork: stopAllActiveWork,
  });
  if (process.platform === 'win32') {
    backgroundTray = new BackgroundTray({
      Tray, Menu, dialog, dataDir:app.getPath('userData'), icon:APP_ICON_PATH,
      title:'苹果Pi（' + getAppVersionInfo().channel + '）', isBusy:hasActiveWork,
      hasApproval:() => agentService?.pendingApprovals?.size > 0,
      isInstalling:() => updateService.isInstallRequested(), quit:() => app.quit(),
    });
    await backgroundTray.load();
  }
  purgeService = new PurgeService({ dataDir: app.getPath("userData"), notify: () => sendToRenderer('purge:changed', {}) });
  searxngService = createSearxngService({ dataDir: app.getPath('userData'), openExternal: (url) => shell.openExternal(url) });
  setupIpc();
  screen.on("display-metrics-changed", () => scheduleDisplayZoom(win));
  createWindow();
  if (purgeService.autoStart) {
    void purgeService.start().then(() => sendToRenderer('purge:changed', {}))
      .catch(error => console.warn('[Purge]', error.message));
  }
  if (searxngService.autoStart) {
    void searxngService.start().catch(error => console.warn('[SearXNG]', error.message));
  }
  void updateService.init().catch(error => console.error('[main] 更新初始化失败', error.message));

  app.on("activate", () => {
    if (completingQuit) return;
    if (!win || win.isDestroyed()) createWindow();
    else backgroundTray?.restore();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

let completingQuit = false;
const NORMAL_QUIT_CLEANUP_TIMEOUT_MS = 2500;
const UPDATE_QUIT_CLEANUP_TIMEOUT_MS = 750;

function waitForShutdownCleanup(cleanup, timeoutMs) {
  return Promise.race([
    Promise.resolve(cleanup),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

app.once("quit", () => updateService?.onFinalQuit());

app.on("before-quit", (event) => {
  if (completingQuit) return;
  event.preventDefault();
  completingQuit = true;
  ssh?.dispose();
  if (agentService?.turnJournal) agentService.turnJournal.closing = true;
  cuaOverlay?.dispose();
  cuaService?.dispose();
  const installingUpdate = updateService?.isInstallRequested() === true;
  // MCP transports can occasionally stall while closing. An updater installer
  // cannot replace the application until this process exits, so update exits
  // only wait for the durable task index and use a short, bounded cleanup.
  const agentCleanup = (async () => {
    try { if (!installingUpdate) await agentService?.dispose(); }
    finally { await agentService?.turnJournal?.flush(); }
  })();
  const cleanup = Promise.allSettled([backgroundTray?.beginQuit(), taskIndexService?.flush(), projectMemory?.writes, updateService?.pendingSave, agentCleanup, searxngService?.dispose()]);
  const timeoutMs = installingUpdate ? UPDATE_QUIT_CLEANUP_TIMEOUT_MS : NORMAL_QUIT_CLEANUP_TIMEOUT_MS;
  void waitForShutdownCleanup(cleanup, timeoutMs).catch((error) => {
    console.error("Unable to flush application state before exit:", error);
  }).finally(() => app.quit());
});
