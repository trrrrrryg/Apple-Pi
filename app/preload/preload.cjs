// Preload：在渲染进程暴露受控 API（contextIsolation 开启时的安全桥）
const { contextBridge, ipcRenderer, webUtils } = require("electron");

// Keep the single-use quit token in the isolated world. No renderer quit API.
if (process.isMainFrame) {
  let pending;
  ipcRenderer.on("window:confirmQuit", (_, id, payload) => {
    const dialog = document.getElementById("quit-confirm");
    const answer = ok => ipcRenderer.send("window:quitAnswer", id, ok);
    if (!dialog || pending || dialog.open) return answer(false);
    const events = new AbortController();
    const options = { signal: events.signal };
    const finish = (ok, notify = true) => {
      events.abort();
      pending = null;
      if (dialog.open) dialog.close();
      if (notify) answer(ok);
    };
    pending = { id, dismiss: () => finish(false, false) };
    try {
      const config = payload && typeof payload === "object"
        ? {
            title: typeof payload.title === "string" && payload.title ? payload.title : "还有任务在运行",
            detail: typeof payload.detail === "string" && payload.detail ? payload.detail : "退出将停止所有正在运行的任务。",
            confirmText: typeof payload.confirmText === "string" && payload.confirmText ? payload.confirmText : "停止任务并退出",
            background: Boolean(payload.background),
          }
        : {
            title: "还有任务在运行",
            detail: "退出将停止所有正在运行的任务。",
            confirmText: "停止任务并退出",
            background: Boolean(payload),
          };
      const titleEl = dialog.querySelector("#quit-title");
      const detailMainEl = dialog.querySelector("#quit-detail-main");
      const detailBgEl = dialog.querySelector("#quit-detail-bg");
      const confirmBtn = dialog.querySelector(".ui-btn-danger");
      if (titleEl) titleEl.textContent = config.title;
      if (detailMainEl) detailMainEl.textContent = config.detail;
      if (detailBgEl) detailBgEl.hidden = !config.background;
      if (confirmBtn) confirmBtn.textContent = config.confirmText;
      dialog.querySelector(".ui-btn-ghost").addEventListener("click", () => finish(false), options);
      confirmBtn.addEventListener("click", e => finish(e.isTrusted), options);
      dialog.addEventListener("close", () => { if (!dialog.open) finish(false); }, options);
      dialog.addEventListener("click", e => {
        if (e.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) finish(false);
      }, options);
      window.addEventListener("keydown", e => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopImmediatePropagation();
        finish(false);
      }, { ...options, capture: true });
      dialog.showModal();
    } catch { finish(false); }
  });
  ipcRenderer.on("window:dismissQuit", (_, id) => { if (pending?.id === id) pending.dismiss(); });
}

contextBridge.exposeInMainWorld("piAgent", {
  notifyTask: (payload) => ipcRenderer.invoke("notification:task", payload),
  onNotificationTask: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, taskId) => callback(taskId);
    ipcRenderer.on("notification:task", listener);
    return () => ipcRenderer.removeListener("notification:task", listener);
  },
  createSession: (opts) => ipcRenderer.invoke("agent:createSession", opts),
  deleteSessionFile: (sessionFile) => ipcRenderer.invoke("agent:deleteSessionFile", { sessionFile }),
  selectProjectFolder: () => ipcRenderer.invoke("dialog:selectProjectFolder"),
  selectAttachments: () => ipcRenderer.invoke("dialog:selectAttachments"),
  savePastedImage: (payload) => ipcRenderer.invoke("attachments:savePastedImage", payload),
  readClipboardImage: () => ipcRenderer.invoke("attachments:readClipboardImage"),
  resolveAttachmentPaths: (filePaths) => ipcRenderer.invoke("attachments:resolvePaths", { filePaths }),
  getDroppedFilePath: (file) => {
    try { return webUtils?.getPathForFile?.(file) || ""; } catch { return ""; }
  },
  onWindowActivity: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("window:activity", listener);
    return () => ipcRenderer.removeListener("window:activity", listener);
  },
  prompt: (text, filePaths, executionScope, taskId) => ipcRenderer.invoke("agent:prompt", { text, filePaths, executionScope, taskId }),
  controlTurn: (taskId, action, text, filePaths) => ipcRenderer.invoke("agent:control", filePaths?.length ? { taskId, action, text, filePaths } : { taskId, action, text }),
  abort: (taskId) => ipcRenderer.invoke("agent:abort", { taskId }),
  getTurnReview: (id) => ipcRenderer.invoke("agent:review", id),
  previewArtifact: (id,fileId) => ipcRenderer.invoke("agent:preview",id,fileId),
  restoreSnapshot: (id,fileId) => ipcRenderer.invoke("agent:restore",id,fileId),
  recoverTurn: (id) => ipcRenderer.invoke("agent:recover",id),
  continue: (taskId) => ipcRenderer.invoke("agent:continue", { taskId }),
  getState: (taskId) => ipcRenderer.invoke("agent:getState", { taskId }),
  prewarmConnection: () => ipcRenderer.invoke("agent:prewarmConnection"),
  getHistory: (taskId, page) => ipcRenderer.invoke("agent:getHistory", { taskId, page }),
  getChatImage: (payload) => ipcRenderer.invoke("agent:getChatImage", payload),
  saveChatImage: (dataUrl) => ipcRenderer.invoke("chat:saveImage", dataUrl),
  copyChatImage: (dataUrl) => ipcRenderer.invoke("chat:copyImage", dataUrl),
  getHistoryForSession: (sessionFile) => ipcRenderer.invoke("agent:getHistoryForSession", { sessionFile }),
  getConversationInfo: () => ipcRenderer.invoke("agent:getConversationInfo"),
  runTerminalCommand: (payload) => ipcRenderer.invoke("terminal:run", payload),
  sshPublicKey: () => ipcRenderer.invoke('ssh:publicKey'),
  sshGenerate: () => ipcRenderer.invoke('ssh:generate'),
  sshStatus: () => ipcRenderer.invoke('ssh:status'),
  sshListServers: () => ipcRenderer.invoke('ssh:listServers'),
  sshConnect: params => ipcRenderer.invoke('ssh:connect', params),
  sshConnectSaved: serverId => ipcRenderer.invoke('ssh:connectSaved', { serverId }),
  sshDeleteServer: serverId => ipcRenderer.invoke('ssh:deleteServer', { serverId }),
  sshRun: command => ipcRenderer.invoke('ssh:run', command),
  sshStop: () => ipcRenderer.invoke('ssh:stop'),
  sshDisconnect: () => ipcRenderer.invoke('ssh:disconnect'),
  onSshEvent: callback => {
    const listener = (_, event) => callback(event);
    ipcRenderer.on('ssh:event', listener);
    return () => ipcRenderer.removeListener('ssh:event', listener);
  },
  stopTerminalCommand: (requestId) => ipcRenderer.invoke("terminal:stop", { requestId }),
  getAppVersion: () => ipcRenderer.invoke("app:getVersion"),
  getEnvironmentStatus: () => ipcRenderer.invoke("app:getEnvironmentStatus"),
  compactConversation: (taskId) => ipcRenderer.invoke("agent:compactConversation", { taskId }),
  copyConversation: (scope) => ipcRenderer.invoke("agent:copyConversation", { scope }),
  exportConversation: (format, title) => ipcRenderer.invoke("agent:exportConversation", { format, title }),
  getTokenUsage: () => ipcRenderer.invoke("stats:getTokenUsage"),
  loadTaskIndex: () => ipcRenderer.invoke("tasks:loadIndex"),
  saveTaskIndex: (index) => ipcRenderer.invoke("tasks:saveIndex", index),
  recoverMissingTaskSessions: () => ipcRenderer.invoke("tasks:recoverMissingSessions"),
  previewTaskHistory: (sessionFile, page) => ipcRenderer.invoke("tasks:previewHistory", { sessionFile, page }),
  restoreDeletedSessionFile: (trashPath, sessionFile) => ipcRenderer.invoke("agent:restoreDeletedSessionFile", { trashPath, sessionFile }),

  // 密钥持久化到主进程（渲染进程拿不到明文回显）
  saveApiKey: (providerId, apiKey) => ipcRenderer.invoke("agent:saveApiKey", { providerId, apiKey }),
  listConfiguredProviders: () => ipcRenderer.invoke("agent:listConfiguredProviders"),
  loginGrok: () => ipcRenderer.invoke("agent:loginGrok"),
  cancelGrok: () => ipcRenderer.invoke("agent:cancelGrok"),
  onGrokDevice: callback => {
    const listener = (_, data) => callback(data);
    ipcRenderer.on("agent:grokDevice", listener);
    return () => ipcRenderer.removeListener("agent:grokDevice", listener);
  },
  loginOpenAICodex: () => ipcRenderer.invoke("agent:loginOpenAICodex"),
  submitOpenAICodexCallback: (value) => ipcRenderer.invoke("agent:submitOpenAICodexCallback", { value }),
  cancelOpenAICodexLogin: () => ipcRenderer.invoke("agent:cancelOpenAICodexLogin"),
  listCustomProviders: () => ipcRenderer.invoke("agent:listCustomProviders"),
  getModelVisibilitySettings: () => ipcRenderer.invoke("agent:getModelVisibilitySettings"),
  getProviderModelConfiguration: (providerId) => ipcRenderer.invoke("agent:getProviderModelConfiguration", { providerId }),
  setModelVisibility: (providerId, modelId, visible) => ipcRenderer.invoke("agent:setModelVisibility", { providerId, modelId, visible }),
  fetchCustomProviderModels: (provider) => ipcRenderer.invoke("agent:fetchCustomProviderModels", provider),
  fetchConfiguredCustomProviderModels: (providerId) => ipcRenderer.invoke("agent:fetchConfiguredCustomProviderModels", { providerId }),
  createCustomProvider: (provider) => ipcRenderer.invoke("agent:createCustomProvider", provider),
  deleteCustomProvider: (providerId) => ipcRenderer.invoke("agent:deleteCustomProvider", { providerId }),
  updateCustomProviderModels: (providerId, models) => ipcRenderer.invoke("agent:updateCustomProviderModels", { providerId, models }),
  getModelMultimodalCapabilities: () => ipcRenderer.invoke("agent:getModelMultimodalCapabilities"),
  setModelMultimodal: (providerId, modelId, enabled) => ipcRenderer.invoke("agent:setModelMultimodal", { providerId, modelId, enabled }),
  setProviderMultimodal: (providerId, enabled) => ipcRenderer.invoke("agent:setProviderMultimodal", { providerId, enabled }),
  getModelContextWindowSettings: (disabledProviderIds) => ipcRenderer.invoke("agent:getModelContextWindowSettings", { disabledProviderIds }),
  onModelContextChanged: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("agent:modelContextChanged", listener);
    return () => ipcRenderer.removeListener("agent:modelContextChanged", listener);
  },
  setModel: (modelRef) => ipcRenderer.invoke("agent:setModel", { modelRef }),
  getThinkingOptions: () => ipcRenderer.invoke("agent:getThinkingOptions"),
  setThinkingLevel: (level) => ipcRenderer.invoke("agent:setThinkingLevel", { level }),
  getExecutionMode: () => ipcRenderer.invoke("agent:getExecutionMode"),
  setExecutionMode: (mode) => ipcRenderer.invoke("agent:setExecutionMode", { mode }),
  getMaxRunning: () => ipcRenderer.invoke("agent:getMaxRunning"),
  getStreamTimeouts: () => ipcRenderer.invoke("agent:getStreamTimeouts"),
  setStreamTimeouts: (value) => ipcRenderer.invoke("agent:setStreamTimeouts", value),
  setMaxRunning: (maxRunning) => ipcRenderer.invoke("agent:setMaxRunning", { maxRunning }),
  getPlanPolicy: () => ipcRenderer.invoke("agent:getPlanPolicy"),
  setPlanPolicy: (policy) => ipcRenderer.invoke("agent:setPlanPolicy", { policy }),
  resolveToolApproval: (approvalId, approved, taskId, pageChanged = false) => ipcRenderer.invoke("agent:resolveToolApproval", { approvalId, approved, taskId, pageChanged }),
  openProjectFile: (reference) => ipcRenderer.invoke("agent:openProjectFile", { reference }),
  resolveProjectFilePath: (reference) => ipcRenderer.invoke("agent:resolveProjectFilePath", { reference }),
  revealProjectFileInExplorer: (reference) => ipcRenderer.invoke("agent:revealProjectFileInExplorer", { reference }),
  openProjectFileWithSystem: (reference) => ipcRenderer.invoke("agent:openProjectFileWithSystem", { reference }),
  listOpenWithApps: (reference) => ipcRenderer.invoke("agent:listOpenWithApps", { reference }),
  openProjectFileWithApp: (reference, exePath) => ipcRenderer.invoke("agent:openProjectFileWithApp", { reference, exePath }),

  // Bot 工作台 & 智能体团队协作
  listBots: () => ipcRenderer.invoke("bots:list"),
  saveBot: (bot, previousIdentifier = null) => ipcRenderer.invoke("bots:save", { bot, previousIdentifier }),
  setBotGlobalCallable: (identifier, enabled) => ipcRenderer.invoke("bots:setGlobalCallable", { identifier, enabled }),
  deleteBot: (identifier) => ipcRenderer.invoke("bots:delete", { identifier }),
  setTeamCollabEnabled: (enabled) => ipcRenderer.invoke("bots:setTeamCollab", { enabled }),
  importBotsJson: (rawText) => ipcRenderer.invoke("bots:importJson", { rawText }),
  exportBotJson: (identifier) => ipcRenderer.invoke("bots:exportJson", { identifier }),
  getBotMarket: () => ipcRenderer.invoke("bots:getMarket"),
  syncBotMarket: () => ipcRenderer.invoke("bots:syncMarket"),
  getBotMarketDetail: (identifier) => ipcRenderer.invoke("bots:getMarketDetail", { identifier }),
  getBotChatHistory: (botId) => ipcRenderer.invoke("bots:getChatHistory", { botId }),
  clearBotChatHistory: (botId) => ipcRenderer.invoke("bots:clearChatHistory", { botId }),
  promptBot: (botId, text, cwd = null) => ipcRenderer.invoke("bots:prompt", { botId, text, cwd }),
  abortBot: (botId) => ipcRenderer.invoke("bots:abort", { botId }),
  onBotEvent: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("bot:event", listener);
    return () => ipcRenderer.removeListener("bot:event", listener);
  },
  openExternalUrl: (url) => ipcRenderer.invoke("browser:openExternal", { url }),
  runBrowserCdpAction: (payload) => ipcRenderer.invoke("browser:cdpAction", payload),
  resolveBrowserAutomation: (requestId, result, error) => ipcRenderer.invoke("browser:automationResult", { requestId, result, error }),
  detectLocalModels: () => ipcRenderer.invoke("localModels:detect"),
  connectLocalModelRuntime: (runtime) => ipcRenderer.invoke("localModels:connect", { runtime }),
  createTaskWorktree: cwd => ipcRenderer.invoke("changes:worktree", { cwd }),
  reviewHunk: (cwd, file, revision, index, action) => ipcRenderer.invoke("changes:hunk", { cwd, file, revision, index, action }),
  revertToolEdit: (cwd, id, index) => ipcRenderer.invoke("changes:toolEdit", { cwd, id, index }),
  getChangeReview: (cwd) => ipcRenderer.invoke("changes:getReview", { cwd }),
  acceptChangeFile: (cwd, filePath, revision) => ipcRenderer.invoke("changes:acceptFile", { cwd, filePath, revision }),
  revertChangeFile: (cwd, filePath, revision) => ipcRenderer.invoke("changes:revertFile", { cwd, filePath, revision }),
  undoRevert: (cwd, id) => ipcRenderer.invoke("changes:undoRevert", { cwd, id }),
  getProjectMemory: (cwd) => ipcRenderer.invoke("memory:get", { cwd }),
  saveProjectMemory: (cwd, record) => ipcRenderer.invoke("memory:save", { cwd, record }),
  getTavilySearchSettings: () => ipcRenderer.invoke("search:getTavilySettings"),
  saveTavilyApiKey: (apiKey) => ipcRenderer.invoke("search:saveTavilyApiKey", { apiKey }),
  openTavilyDashboard: () => ipcRenderer.invoke("search:openTavilyDashboard"),
  getSearxngSettings: () => ipcRenderer.invoke("search:getSearxngSettings"),
  saveSearxngSettings: (patch) => ipcRenderer.invoke("search:saveSearxngSettings", patch),
  startSearxng: () => ipcRenderer.invoke("search:startSearxng"),
  stopSearxng: () => ipcRenderer.invoke("search:stopSearxng"),
  checkSearxng: () => ipcRenderer.invoke("search:checkSearxng"),
  openSearxng: () => ipcRenderer.invoke("search:openSearxng"),
  getMermaidDiagramSettings: () => ipcRenderer.invoke("agent:getMermaidDiagramSettings"),
  setMermaidDiagramEnabled: (enabled) => ipcRenderer.invoke("agent:setMermaidDiagramEnabled", { enabled }),
  getCuaSettings: () => ipcRenderer.invoke("cua:getSettings"),
  setCuaSettings: (patch) => ipcRenderer.invoke("cua:setSettings", patch),
  previewCuaOverlay: (durationMs = 4500) => ipcRenderer.invoke("cua:previewOverlay", { durationMs }),
  stopCua: () => ipcRenderer.invoke("cua:stop"),
  onCuaState: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("cua:state", listener);
    return () => ipcRenderer.removeListener("cua:state", listener);
  },
  copyMermaidDiagramPng: (dataUrl) => ipcRenderer.invoke("diagram:copyPng", { dataUrl }),
  saveMermaidDiagramPng: (dataUrl, title) => ipcRenderer.invoke("diagram:savePng", { dataUrl, title }),
  getIntegrationImportPreview: (force = false, kind = "all") => ipcRenderer.invoke("integrations:getImportPreview", { force, kind }),
  importIntegrationCandidates: (selectedSources, kind = "all") => ipcRenderer.invoke("integrations:importCandidates", { selectedSources, kind }),
  dismissIntegrationImport: () => ipcRenderer.invoke("integrations:dismissImport"),
  listIntegrations: () => ipcRenderer.invoke("integrations:list"),
  marketList: input => ipcRenderer.invoke('market:list', input),
  purgeStatus: () => ipcRenderer.invoke('purge:status'),
  purgeStart: () => ipcRenderer.invoke('purge:start'),
  purgeOpen: () => ipcRenderer.invoke('purge:open'),
  purgeLocate: () => ipcRenderer.invoke('purge:locate'),
  purgeSave: patch => ipcRenderer.invoke('purge:save', patch),
  onPurgeChanged: callback => {
    const listener = () => callback();
    ipcRenderer.on('purge:changed', listener);
    return () => ipcRenderer.removeListener('purge:changed', listener);
  },
  marketDetail: input => ipcRenderer.invoke('market:detail', input),
  marketTranslate: input => ipcRenderer.invoke('market:translate', input),
  marketInstalled: () => ipcRenderer.invoke('market:installed'),
  marketInstall: input => ipcRenderer.invoke('market:install', input),
  marketManage: input => ipcRenderer.invoke('market:manage', input),
  getMcpHealth: () => ipcRenderer.invoke("integrations:getHealth"),
  setIntegrationEnabled: (kind, id, enabled) => ipcRenderer.invoke("integrations:setEnabled", { kind, id, enabled }),
  removeIntegration: (kind, id) => ipcRenderer.invoke("integrations:remove", { kind, id }),

  setWindowAcrylic: enabled => ipcRenderer.invoke("window:acrylic", enabled === true),
  minimizeWindow: () => ipcRenderer.invoke("window:minimize"),
  toggleMaximizeWindow: () => ipcRenderer.invoke("window:toggleMaximize"),
  closeWindow: () => ipcRenderer.invoke("window:close"),
  getCloseToTray: () => ipcRenderer.invoke("window:getCloseToTray"),
  setCloseToTray: enabled => ipcRenderer.invoke("window:setCloseToTray", enabled),
  isWindowMaximized: () => ipcRenderer.invoke("window:isMaximized"),
  getDisplayZoom: () => ipcRenderer.invoke("window:getDisplayZoom"),
  setDisplayZoom: (zoom) => ipcRenderer.invoke("window:setDisplayZoom", zoom),
  openWindowMenu: (menuName, position) => ipcRenderer.invoke("window:openMenu", menuName, position),
  onWindowMaximizedChange: (callback) => {
    const listener = (_e, isMaximized) => callback(isMaximized);
    ipcRenderer.on("window:maximized", listener);
    return () => ipcRenderer.removeListener("window:maximized", listener);
  },
  onWindowMenuAction: (callback) => {
    const listener = (_e, action) => callback(action);
    ipcRenderer.on("window:menuAction", listener);
    return () => ipcRenderer.removeListener("window:menuAction", listener);
  },
  onDisplayZoomChange: (callback) => {
    const listener = (_e, info) => callback(info);
    ipcRenderer.on("window:displayZoom", listener);
    return () => ipcRenderer.removeListener("window:displayZoom", listener);
  },
  onTerminalOutput: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("terminal:output", listener);
    return () => ipcRenderer.removeListener("terminal:output", listener);
  },

  /** 订阅主进程推送的事件 */
  onEvent: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("agent:event", listener);
    return () => ipcRenderer.removeListener("agent:event", listener);
  },
  onState: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("agent:state", listener);
    return () => ipcRenderer.removeListener("agent:state", listener);
  },
  onPlanUpdate: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("agent:planUpdate", listener);
    return () => ipcRenderer.removeListener("agent:planUpdate", listener);
  },
  onError: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("agent:error", listener);
    return () => ipcRenderer.removeListener("agent:error", listener);
  },
  onBrowserAutomationRequest: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("browser:automationRequest", listener);
    return () => ipcRenderer.removeListener("browser:automationRequest", listener);
  },
  onToolApprovalRequested: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("agent:approvalRequested", listener);
    return () => ipcRenderer.removeListener("agent:approvalRequested", listener);
  },
  onOpenAICodexLogin: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("agent:openAICodexLogin", listener);
    return () => ipcRenderer.removeListener("agent:openAICodexLogin", listener);
  },

  // ---- 自动更新 ----
  checkForUpdates: () => ipcRenderer.invoke("updater:check"),
  downloadUpdate: () => ipcRenderer.invoke("updater:download"),
  installUpdate: (mode) => ipcRenderer.invoke("updater:install", mode),
  getUpdateStatus: () => ipcRenderer.invoke("updater:getStatus"),
  getUpdatePreferences: () => ipcRenderer.invoke("updater:getPreferences"),
  setUpdateNotificationsDisabled: (disabled) => ipcRenderer.invoke("updater:setNotificationsDisabled", { disabled }),

  onUpdateInstallDeferred: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("updater:install-deferred", listener);
    return () => ipcRenderer.removeListener("updater:install-deferred", listener);
  },
  onUpdateChecking: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("updater:checking", listener);
    return () => ipcRenderer.removeListener("updater:checking", listener);
  },
  onUpdateAvailable: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("updater:available", listener);
    return () => ipcRenderer.removeListener("updater:available", listener);
  },
  onUpdateNotAvailable: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("updater:not-available", listener);
    return () => ipcRenderer.removeListener("updater:not-available", listener);
  },
  onUpdateDownloadProgress: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("updater:download-progress", listener);
    return () => ipcRenderer.removeListener("updater:download-progress", listener);
  },
  onUpdateDownloaded: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("updater:downloaded", listener);
    return () => ipcRenderer.removeListener("updater:downloaded", listener);
  },
  onUpdateError: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("updater:error", listener);
    return () => ipcRenderer.removeListener("updater:error", listener);
  },
  onUpdatePreferences: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on("updater:preferences", listener);
    return () => ipcRenderer.removeListener("updater:preferences", listener);
  },
});

