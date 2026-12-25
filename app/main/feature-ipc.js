import { app, clipboard, dialog, shell, webContents as electronWebContents } from "electron";
import { createBrowserCdpService } from "./browser-cdp-service.js";
import { createStore } from './plugin-store.js';
import { loginGrok } from './grok-login.js';
import { createCatalog } from './plugin-catalog.js';
import fs from "node:fs/promises";

export function registerFeatureIpc({ ipcMain, handleAgent, botService, cuaOverlay, cuaService, getLoadedAgentService, browserAutomationRequests, getWindow, imageFromPngDataUrl, searxngService, isQuitting }) {
  const store = createStore(app.getPath('userData'), async (action, pkg, source) => {
    const label = { install:'安装', enable:'启用', remove:'卸载' }[action];
    const details = {
      install: '从 npm 下载到当前版本的独立目录，跳过安装脚本。安装后默认停用。来源为 ' +
        (source === 'official' ? 'Pi 官方市场或其 npm 备用搜索' : 'Pi Package Index') + '。目录收录不代表安全审核。',
      enable: '仅启用可信插件。第三方代码将能以你的用户权限访问文件、网络和运行命令，可能影响所有新会话和 Bot。当前会话不会重新加载。',
      remove: '卸载将移除当前版本中该插件的文件和依赖。请先结束正在使用它的任务。',
    };
    const answer = await dialog.showMessageBox(getWindow(), {
      type:'warning', title:'插件市场', message:label + ' ' + pkg.name + '@' + pkg.version + '？',
      detail:details[action], buttons:['取消',label], cancelId:0, defaultId:0, noLink:true,
    });
    return answer.response === 1;
  });
  const catalog = createCatalog(store);
  for (const [name, method] of Object.entries({ ...catalog, installed:store.list, manage:store.manage })) {
    ipcMain.handle('market:' + name, (_event, payload) => method(payload));
  }
  // 持久化某厂商的 API Key 到主进程 auth.json（渲染进程不接触明文）
  handleAgent("agent:saveApiKey", async (agentService, _e, { providerId, apiKey }) => {
    return agentService.saveApiKey(providerId, apiKey);
  });

  // 列出已配置密钥的厂商 id（不含明文，用于模型选择器过滤）
  handleAgent("agent:listConfiguredProviders", async (agentService) => {
    return agentService.listConfiguredProviders();
  });

  handleAgent("agent:loginGrok", service => loginGrok(service, url => shell.openExternal(url)));
  handleAgent("agent:cancelGrok", async service => { service.grokLogin?.abort(); });
  handleAgent("agent:loginOpenAICodex", async (agentService) => agentService.loginOpenAICodex());
  handleAgent("agent:submitOpenAICodexCallback", async (agentService, _e, { value } = {}) => {
    return agentService.submitOpenAICodexCallback(value);
  });
  handleAgent("agent:cancelOpenAICodexLogin", async (agentService) => agentService.cancelOpenAICodexLogin());

  handleAgent("agent:listCustomProviders", async (agentService) => {
    return agentService.listCustomProviders();
  });

  handleAgent("agent:getModelVisibilitySettings", async (agentService) => {
    return agentService.getModelVisibilitySettings();
  });

  handleAgent("agent:getProviderModelConfiguration", async (agentService, _e, { providerId }) => {
    return agentService.getProviderModelConfiguration(providerId);
  });

  handleAgent("agent:setModelVisibility", async (agentService, _e, { providerId, modelId, visible }) => {
    return agentService.setModelVisibility(providerId, modelId, visible);
  });

  handleAgent("agent:fetchCustomProviderModels", async (agentService, _e, provider) => {
    return agentService.fetchCustomProviderModels(provider);
  });

  handleAgent("agent:fetchConfiguredCustomProviderModels", async (agentService, _e, { providerId }) => {
    return agentService.fetchConfiguredCustomProviderModels(providerId);
  });

  handleAgent("agent:createCustomProvider", async (agentService, _e, provider) => {
    return agentService.createCustomProvider(provider);
  });

  handleAgent("agent:deleteCustomProvider", async (agentService, _e, { providerId }) => {
    return agentService.deleteCustomProvider(providerId);
  });

  handleAgent("agent:updateCustomProviderModels", async (agentService, _e, { providerId, models }) => {
    return agentService.updateCustomProviderModels(providerId, models);
  });

  handleAgent("agent:getModelMultimodalCapabilities", async (agentService) => {
    return agentService.getModelMultimodalCapabilities();
  });

  handleAgent("agent:setModelMultimodal", async (agentService, _e, { providerId, modelId, enabled }) => {
    return agentService.setModelMultimodal(providerId, modelId, enabled);
  });

  handleAgent("agent:setProviderMultimodal", async (agentService, _e, { providerId, enabled }) => {
    return agentService.setProviderMultimodal(providerId, enabled);
  });

  handleAgent("agent:getModelContextWindowSettings", async (agentService, _event, { disabledProviderIds } = {}) => {
    return agentService.getModelContextWindowSettings(disabledProviderIds);
  });

  handleAgent("search:getTavilySettings", async (agentService) => {
    return agentService.getTavilySearchSettings();
  });

  handleAgent("search:saveTavilyApiKey", async (agentService, _e, { apiKey }) => {
    return agentService.saveTavilyApiKey(apiKey);
  });

  handleAgent("search:openTavilyDashboard", async (agentService) => {
    await shell.openExternal("https://app.tavily.com/home");
    return { ok: true };
  });

  // 本地 SearXNG 元搜索：设置持久化、健康检查、启停（不依赖 Agent 会话，直接走 ipcMain，
  // 但沿用 handleAgent 同级的来源校验：只接受主窗口主框架的调用）
  const searxng = () => {
    if (!searxngService) throw new Error("SearXNG 服务尚未初始化");
    return searxngService;
  };
  const handleLocal = (channel, handler) => ipcMain.handle(channel, async (event, ...args) => {
    const win = getWindow?.();
    if (!win || win.isDestroyed?.() || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("窗口已切换，请重试");
    }
    return handler(...args);
  });
  handleLocal("search:getSearxngSettings", async () => ({
    settings: await searxng().getSettings(),
    status: await searxng().status(),
  }));
  handleLocal("search:saveSearxngSettings", async (patch) => {
    const settings = await searxng().save(patch);
    return { settings, status: await searxng().status() };
  });
  handleLocal("search:startSearxng", async () => {
    if (isQuitting?.()) throw new Error("应用正在关闭");
    return searxng().start();
  });
  handleLocal("search:stopSearxng", async () => searxng().stop());
  handleLocal("search:checkSearxng", async () => searxng().status());
  handleLocal("search:openSearxng", async () => searxng().openWebUi());

  handleAgent("agent:getMermaidDiagramSettings", async (agentService) => {
    return agentService.getMermaidDiagramSettings();
  });

  handleAgent("agent:setMermaidDiagramEnabled", async (agentService, _e, { enabled }) => {
    return agentService.setMermaidDiagramEnabled(enabled);
  });

  handleAgent("cua:getSettings", async (agentService) => {
    return agentService.getCuaSettings();
  });

  handleAgent("cua:setSettings", async (agentService, _e, patch = {}) => {
    return agentService.setCuaSettings(patch);
  });

  ipcMain.handle("cua:previewOverlay", async (_e, { durationMs = 4500 } = {}) => {
    if (!cuaOverlay) return { ok: false, error: "跑马灯组件不可用" };
    return cuaOverlay.preview(durationMs);
  });

  ipcMain.handle("cua:stop", async () => {
    cuaService?.abortActiveActions?.();
    cuaOverlay?.hide?.();
    const loaded = getLoadedAgentService?.();
    const ownerTaskId = loaded?.cuaOwner?.taskId ?? null;
    if (ownerTaskId) {
      await loaded.abort(ownerTaskId).catch(() => {});
    }
    return { ok: true };
  });

  ipcMain.handle("diagram:copyPng", async (_e, { dataUrl }) => {
    clipboard.writeImage(imageFromPngDataUrl(dataUrl));
    return { ok: true };
  });

  ipcMain.handle("diagram:savePng", async (_e, { dataUrl, title } = {}) => {
    const image = imageFromPngDataUrl(dataUrl);
    const baseName = String(title || "Mermaid 图表").replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 80) || "Mermaid 图表";
    const result = await dialog.showSaveDialog(getWindow(), {
      title: "保存图表图片",
      defaultPath: `${baseName}.png`,
      filters: [{ name: "PNG 图片", extensions: ["png"] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    await fs.writeFile(result.filePath, image.toPNG());
    return { ok: true, filePath: result.filePath };
  });

  handleAgent("integrations:getImportPreview", async (agentService, _e, { force = false, kind = "all" } = {}) => {
    return agentService.getIntegrationImportPreview(force, kind);
  });

  handleAgent("integrations:importCandidates", async (agentService, _e, { selectedSources, kind = "all" } = {}) => {
    return agentService.importIntegrationCandidates(selectedSources, kind);
  });

  handleAgent("integrations:dismissImport", async (agentService) => {
    await agentService.dismissIntegrationImport();
    return { ok: true };
  });

  handleAgent("integrations:list", async (agentService) => {
    return agentService.getIntegrations();
  });

  handleAgent("integrations:getHealth", async (agentService) => {
    return agentService.getMcpHealth();
  });

  handleAgent("integrations:setEnabled", async (agentService, _e, { kind, id, enabled }) => {
    return agentService.setIntegrationEnabled(kind, id, enabled);
  });

  handleAgent("integrations:remove", async (agentService, _e, { kind, id }) => {
    return agentService.removeIntegration(kind, id);
  });

  // 将模型应用到当前会话，并记录为新会话的默认选择。
  handleAgent("agent:setModel", async (agentService, _e, { modelRef }) => {
    return agentService.setCurrentModel(modelRef);
  });

  handleAgent("agent:getThinkingOptions", async (agentService) => {
    return agentService.getThinkingOptions();
  });

  handleAgent("agent:setThinkingLevel", async (agentService, _e, { level }) => {
    return agentService.setThinkingLevel(level);
  });

  handleAgent("agent:getExecutionMode", async (agentService) => agentService.getExecutionMode());
  handleAgent("agent:setExecutionMode", async (agentService, _e, { mode }) => agentService.setExecutionMode(mode));
  handleAgent("agent:getMaxRunning", async service => service.scheduler.maxRunning);
  handleAgent("agent:getStreamTimeouts", async service => service.streamTimeouts);
  handleAgent("agent:setStreamTimeouts", async (service, _e, value) => service.setStreamTimeouts(value));
  handleAgent("agent:setMaxRunning", async (service, _e, { maxRunning }) => service.setMaxRunning(maxRunning));
  handleAgent("agent:getPlanPolicy", async (agentService) => agentService.getPlanPolicy());
  handleAgent("agent:setPlanPolicy", async (agentService, _e, { policy }) => agentService.setPlanPolicy(policy));
  handleAgent("agent:resolveToolApproval", async (agentService, _e, { approvalId, approved, taskId, pageChanged } = {}) => {
    return agentService.resolveToolApproval(approvalId, approved === true, taskId, pageChanged === true);
  });
  handleAgent("agent:openProjectFile", async (agentService, _e, { reference }) => {
    return agentService.openProjectFileReference(reference);
  });
  handleAgent("agent:resolveProjectFilePath", async (agentService, _e, { reference }) => {
    return agentService.resolveProjectFilePath(reference);
  });
  handleAgent("agent:revealProjectFileInExplorer", async (agentService, _e, { reference }) => {
    return agentService.revealProjectFileInExplorer(reference);
  });
  handleAgent("agent:openProjectFileWithSystem", async (agentService, _e, { reference }) => {
    return agentService.openProjectFileWithSystem(reference);
  });
  handleAgent("agent:listOpenWithApps", async (agentService, _e, { reference }) => {
    return agentService.listOpenWithApps(reference);
  });
  handleAgent("agent:openProjectFileWithApp", async (agentService, _e, { reference, exePath }) => {
    return agentService.openProjectFileWithApp(reference, exePath);
  });

  // ---- Bot 工作台 & 智能体团队协作（纯配置/历史读取不触发重型 SDK 加载） ----
  const handleBotData = (name, handler) => botService
    ? ipcMain.handle(name, (event, ...args) => handler(botService, event, ...args))
    : handleAgent(name, (agentService, event, ...args) => handler(agentService.botService, event, ...args));

  handleBotData("bots:list", async (bs) => bs.listBots());
  handleBotData("bots:save", async (bs, _e, { bot, previousIdentifier } = {}) => bs.saveBot(bot, previousIdentifier));
  handleBotData("bots:setGlobalCallable", async (bs, _e, { identifier, enabled } = {}) => {
    return bs.setBotGlobalCallable(identifier, enabled === true);
  });
  handleBotData("bots:delete", async (bs, _e, { identifier } = {}) => {
    getLoadedAgentService?.()?.abortBot?.(identifier);
    return bs.deleteBot(identifier);
  });
  handleBotData("bots:setTeamCollab", async (bs, _e, { enabled } = {}) => {
    return bs.setTeamCollabEnabled(enabled === true);
  });
  handleBotData("bots:importJson", async (bs, _e, { rawText } = {}) => bs.importLobeJson(rawText));
  handleBotData("bots:exportJson", async (bs, _e, { identifier } = {}) => bs.exportLobeJson(identifier));
  handleBotData("bots:getMarket", async (bs) => bs.getMarketCatalog());
  handleBotData("bots:syncMarket", async (bs) => bs.syncOnlineMarket());
  handleBotData("bots:getMarketDetail", async (bs, _e, { identifier } = {}) => bs.fetchMarketBotDetail(identifier));
  handleBotData("bots:getChatHistory", async (bs, _e, { botId } = {}) => bs.getBotChatHistory(botId));
  handleBotData("bots:clearChatHistory", async (bs, _e, { botId } = {}) => {
    getLoadedAgentService?.()?.abortBot?.(botId);
    return bs.clearBotChatHistory(botId);
  });
  handleAgent("bots:prompt", async (agentService, _e, { botId, text, cwd } = {}) => {
    return agentService.promptBot({ botId, text, cwd });
  });
  handleAgent("bots:abort", async (agentService, _e, { botId } = {}) => {
    return agentService.abortBot(botId);
  });

  ipcMain.handle("browser:openExternal", async (_e, { url }) => {
    const parsed = new URL(String(url ?? ""));
    if (!/^https?:$/.test(parsed.protocol)) throw new Error("仅支持打开 HTTP 或 HTTPS 地址");
    await shell.openExternal(parsed.toString());
    return { ok: true };
  });

  const browserCdp = createBrowserCdpService({
    getWebContentsById: (id) => electronWebContents.fromId(id),
    getHostWebContents: () => getWindow?.()?.webContents,
  });
  handleLocal("browser:cdpAction", async (payload = {}) => browserCdp.run(payload));

  ipcMain.handle("browser:automationResult", async (_e, { requestId, result, error } = {}) => {
    const pending = browserAutomationRequests.get(requestId);
    if (!pending) return { ok: false, stale: true };
    browserAutomationRequests.delete(requestId);
    clearTimeout(pending.timeoutId);
    if (error) pending.reject(new Error(String(error)));
    else pending.resolve(result);
    return { ok: true };
  });

  handleAgent("localModels:detect", async (agentService) => agentService.detectLocalModels());
  handleAgent("localModels:connect", async (agentService, _e, { runtime }) => agentService.connectLocalRuntime(runtime));

}
