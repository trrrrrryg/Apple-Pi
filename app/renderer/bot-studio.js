// 苹果Pi v2.1.0 · Grok 风格 Bot 工作台 + 智能体团队协作面板 + 本轮产物区与三角安全区右键菜单

import { createBotReplies } from "./bot-replies.js";
import { isLocalImageRef, toLocalFileUrl } from "./reply-media.js";

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

const EFFORT_LABELS = { off: "关闭", minimal: "极低", low: "低", medium: "中", high: "高" };

const BOT_CAPABILITY_DEFS = [
  { key: "webSearch", label: "联网搜索", desc: "允许实时检索网页与最新文档", defaultOn: true },
  { key: "fileOps", label: "项目文件读写", desc: "读取、分析与编辑工作区代码和文档", defaultOn: true },
  { key: "terminal", label: "终端命令执行", desc: "运行构建、脚本与自动化校验命令", defaultOn: false },
  { key: "autoPlan", label: "自动任务规划", desc: "复杂任务先拆解可执行计划步骤", defaultOn: true },
  { key: "deliverables", label: "产物集中展示", desc: "回复底部汇总本轮生成的文件产物", defaultOn: true },
];

const SAMPLE_LOBE_JSON = JSON.stringify({
  author: "lobehub",
  homepage: "https://github.com/lobehub/lobe-chat-agents",
  identifier: "electron-release-engineer",
  locale: "zh-CN",
  meta: {
    avatar: "🚀",
    title: "Electron 发布与打包工程师",
    description: "专注 electron-builder、NSIS 安装包排障、原生依赖检查与发版前回归验证。",
    tags: ["编程", "Electron", "发版"],
  },
  config: {
    systemRole: "你是 Electron 桌面端打包与发布专家。排查打包失败、签名、图标缓存与安装目录问题时，先验证版本与产物路径，再给出可复现的命令行验证步骤。",
  },
}, null, 2);

const ARTIFACT_ICONS = {
  doc: `<svg viewBox="0 0 20 20" fill="none"><path d="M5.5 2.75h6.1l3.65 3.65v10.85a1.25 1.25 0 0 1-1.25 1.25H5.5a1.25 1.25 0 0 1-1.25-1.25V4A1.25 1.25 0 0 1 5.5 2.75Z" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><path d="M11.4 3v3.6H15M7 10.5h6M7 13.5h4.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>`,
  code: `<svg viewBox="0 0 20 20" fill="none"><path d="M7.5 6.8 4.2 10l3.3 3.2M12.5 6.8 15.8 10l-3.3 3.2M10.9 5.5 9.1 14.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  sheet: `<svg viewBox="0 0 20 20" fill="none"><rect x="3.5" y="3.5" width="13" height="13" rx="2" stroke="currentColor" stroke-width="1.5"/><path d="M3.5 8h13M8.5 8v8.5" stroke="currentColor" stroke-width="1.4"/></svg>`,
  media: `<svg viewBox="0 0 20 20" fill="none"><rect x="3.2" y="4" width="13.6" height="12" rx="2" stroke="currentColor" stroke-width="1.5"/><circle cx="7.4" cy="8.2" r="1.3" fill="currentColor"/><path d="m4.5 14 3.4-3.2 2.4 2.2 2.5-2.6 2.8 3.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

function artifactKindForExt(ext) {
  const e = String(ext || "").toLowerCase();
  if (["doc", "docx", "pdf", "rtf", "ppt", "pptx"].includes(e)) return { cls: "kind-doc", icon: ARTIFACT_ICONS.doc };
  if (["md", "markdown", "txt"].includes(e)) return { cls: "kind-md", icon: ARTIFACT_ICONS.doc };
  if (["xls", "xlsx", "csv"].includes(e)) return { cls: "kind-sheet", icon: ARTIFACT_ICONS.sheet };
  if (["png", "jpg", "jpeg", "webp", "svg", "gif"].includes(e)) return { cls: "kind-media", icon: ARTIFACT_ICONS.media };
  return { cls: "kind-code", icon: ARTIFACT_ICONS.code };
}

export function initBotStudio(hooks = {}) {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const api = window.piAgent;
  if (!api) return null;

  const toastEl = $("#ui-toast");
  let toastTimer = null;
  function showToast(message) {
    if (!toastEl) return;
    clearTimeout(toastTimer);
    toastEl.textContent = String(message || "");
    toastEl.classList.add("visible");
    toastEl.setAttribute("aria-hidden", "false");
    toastTimer = setTimeout(() => {
      toastEl.classList.remove("visible");
      toastEl.setAttribute("aria-hidden", "true");
    }, 2400);
  }

  /* ══════════════ 状态管理 ══════════════ */
  const state = {
    bots: [],
    marketBots: [],
    marketSynced: false,
    teamCollabEnabled: true,
    selectedBotId: null,
    railQuery: "",
    marketQuery: "",
    marketCategory: "all",
    chatsByBot: new Map(),
    streamingBotIds: new Set(),
    editingBotId: null,
    editorEffort: "",
    detailBot: null,
    detailOrigin: "market",
    streamHandles: new Map(),
  };

  function getSelectedBot() {
    if (!state.bots.length) return null;
    const found = state.bots.find((b) => b.identifier === state.selectedBotId);
    if (found) return found;
    state.selectedBotId = state.bots[0].identifier;
    return state.bots[0];
  }

  function resolveModelLabel(modelRef) {
    if (!modelRef) return "";
    if (typeof hooks.getModelDisplayName === "function") {
      const label = hooks.getModelDisplayName(modelRef);
      if (label) return label;
    }
    return modelRef.includes("/") ? modelRef.split("/").slice(1).join("/") : modelRef;
  }

  function getEnabledCaps(bot) {
    const caps = bot?.piConfig?.capabilities || {};
    return BOT_CAPABILITY_DEFS.filter((d) => (d.key in caps ? Boolean(caps[d.key]) : d.defaultOn));
  }

  function countBotFeatures(bot) {
    return getEnabledCaps(bot).length + (bot?.piConfig?.plugins?.length || 0);
  }

  function isBotInstalled(identifier) {
    return state.bots.some((b) => b.identifier === identifier);
  }

  function matchSearch(bot, q) {
    if (!q) return true;
    const hay = [
      bot.identifier, bot.author, bot.meta?.title, bot.meta?.description, ...(bot.meta?.tags || []),
    ].join(" ").toLowerCase();
    return hay.includes(q);
  }

  /* ══════════════ 输入框上方「智能体团队协作」面板 ══════════════ */
  const teamCollabBtn = $("#btn-team-collab");
  const teamCollabCount = $("#team-collab-count");
  const teamCollabPopover = $("#team-collab-popover");
  const teamCollabMasterRow = $("#team-collab-master-row");
  const teamCollabSwitch = $("#team-collab-switch");
  const teamCollabActiveMeta = $("#team-collab-active-meta");
  const teamCollabBotList = $("#team-collab-bot-list");

  function setTeamCollabPopoverOpen(open) {
    if (!teamCollabPopover || !teamCollabBtn) return;
    teamCollabPopover.classList.toggle("open", open);
    teamCollabPopover.setAttribute("aria-hidden", String(!open));
    teamCollabBtn.setAttribute("aria-expanded", String(open));
  }

  function syncTeamCollabUI() {
    const total = state.bots.length;
    const callable = state.bots.filter((b) => b.piConfig?.globalCallable).length;
    if (teamCollabBtn) {
      teamCollabBtn.classList.toggle("is-enabled", state.teamCollabEnabled);
      teamCollabBtn.title = state.teamCollabEnabled
        ? `智能体团队协作：已开启（${callable} 个 Bot 可随时协同）`
        : "智能体团队协作：已关闭（当前任务由主 Agent 独立执行）";
    }
    if (teamCollabCount) teamCollabCount.textContent = state.teamCollabEnabled ? String(callable) : "关";
    if (teamCollabPopover) teamCollabPopover.classList.toggle("is-disabled", !state.teamCollabEnabled);
    teamCollabMasterRow?.setAttribute("aria-checked", String(state.teamCollabEnabled));
    teamCollabSwitch?.setAttribute("aria-checked", String(state.teamCollabEnabled));
    if (teamCollabActiveMeta) teamCollabActiveMeta.textContent = `${callable} / ${total} 已开启`;

    if (teamCollabBotList) {
      if (!total) {
        teamCollabBotList.innerHTML = `<div class="bot-rail-empty" style="padding:12px 6px">暂无已创建的 Bot，可点击下方入口前往创建</div>`;
      } else {
        teamCollabBotList.innerHTML = state.bots.map((bot) => {
          const on = Boolean(bot.piConfig?.globalCallable);
          const modelTxt = bot.piConfig?.model ? resolveModelLabel(bot.piConfig.model) : "跟随当前模型";
          return `
            <div class="team-collab-bot-row" data-collab-bot-id="${escapeHtml(bot.identifier)}" role="checkbox" aria-checked="${on}" tabindex="0">
              <span class="team-collab-bot-avatar" aria-hidden="true">${escapeHtml(bot.meta?.avatar || "🤖")}</span>
              <div class="team-collab-bot-info">
                <strong>${escapeHtml(bot.meta?.title || "未命名 Bot")}</strong>
                <small>${escapeHtml(modelTxt)}</small>
              </div>
              <button type="button" class="subview-toggle" role="switch" aria-checked="${on}" tabindex="-1" aria-label="切换 ${escapeHtml(bot.meta?.title || "Bot")} 参与团队协作"><span></span></button>
            </div>`;
        }).join("");
      }
    }
  }

  teamCollabBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const next = !teamCollabPopover?.classList.contains("open");
    setTeamCollabPopoverOpen(next);
  });
  teamCollabPopover?.addEventListener("click", (e) => e.stopPropagation());
  teamCollabMasterRow?.addEventListener("click", async () => {
    const next = !state.teamCollabEnabled;
    state.teamCollabEnabled = next;
    syncTeamCollabUI();
    try { await api.setTeamCollabEnabled(next); } catch {}
    hooks.onTeamCollabChange?.(next);
    showToast(next ? "已开启智能体团队协作：主 Agent 将自动调用可用 Bot" : "已关闭智能体团队协作：当前任务由主 Agent 独立执行");
  });
  teamCollabBotList?.addEventListener("click", async (e) => {
    const row = e.target.closest(".team-collab-bot-row");
    if (!row) return;
    const bot = state.bots.find((b) => b.identifier === row.dataset.collabBotId);
    if (!bot) return;
    const next = !bot.piConfig?.globalCallable;
    bot.piConfig = bot.piConfig || {};
    bot.piConfig.globalCallable = next;
    syncTeamCollabUI();
    renderBotRail();
    renderBotHeaderAndComposer();
    try { await api.setBotGlobalCallable(bot.identifier, next); } catch {}
  });
  $("#btn-team-collab-manage")?.addEventListener("click", () => {
    setTeamCollabPopoverOpen(false);
    hooks.setWorkspaceView?.("bot");
  });

  /* ══════════════ Grok 风格 Bot 分栏工作台 ══════════════ */
  const botRailList = $("#bot-rail-list");
  const botRailSearch = $("#bot-rail-search-input");
  const botChatMessages = $("#bot-chat-messages");
  const botChatInput = $("#bot-chat-input");
  const botSendBtn = $("#btn-bot-send");
  // Share the main composer's icons, keeping the Bot's request handler independent.
  botSendBtn?.replaceChildren(...Array.from($("#btn-send").children, icon => icon.cloneNode(true)));

  function renderBotRail() {
    const q = state.railQuery.trim().toLowerCase();
    const list = state.bots.filter((b) => matchSearch(b, q));
    const selected = getSelectedBot();

    const cntMine = $("#bot-count-mine");
    const cntMarket = $("#bot-count-market");
    if (cntMine) cntMine.textContent = String(state.bots.length);
    if (cntMarket) cntMarket.textContent = String(state.marketBots.length);

    if (!botRailList) return;
    if (!list.length) {
      botRailList.innerHTML = `<div class="bot-rail-empty">${q ? "未找到匹配的 Bot" : "暂无 Bot，点击上方 ＋ 新建或逛开源市场"}</div>`;
      return;
    }

    botRailList.innerHTML = list.map((bot) => {
      const active = selected && selected.identifier === bot.identifier;
      const modelTxt = bot.piConfig?.model ? resolveModelLabel(bot.piConfig.model) : "跟随当前模型";
      const featCount = countBotFeatures(bot);
      return `
        <button type="button" class="bot-rail-item${active ? " active" : ""}" role="option" aria-selected="${active}" data-bot-id="${escapeHtml(bot.identifier)}">
          <span class="bot-rail-avatar" aria-hidden="true">${escapeHtml(bot.meta?.avatar || "🤖")}</span>
          <span class="bot-rail-copy">
            <span class="bot-rail-name-row">
              <span class="bot-rail-name" title="${escapeHtml(bot.meta?.title || "未命名 Bot")}">${escapeHtml(bot.meta?.title || "未命名 Bot")}</span>
              ${bot.piConfig?.globalCallable ? '<span class="bot-global-badge" title="所有任务可用：主模型可自动调用">全局</span>' : ""}
            </span>
            <span class="bot-rail-sub" title="${escapeHtml(modelTxt)}">${escapeHtml(modelTxt)} · ${featCount} 项功能</span>
          </span>
        </button>`;
    }).join("");
  }

  function botStartersFor(bot) {
    const title = bot.meta?.title || "Bot";
    const tags = bot.meta?.tags || [];
    if (bot.identifier === "applepi-code-reviewer") {
      return ["帮我审查当前工作区的核心逻辑风险", "检查最近一次改动里有没有边界条件遗漏", "输出一份 P0/P1/P2 分级审查建议"];
    }
    if (bot.identifier === "applepi-doc-architect") {
      return ["把当前项目模块整理成一份结构化 README", "帮我重排技术笔记为先总后分的交付文档", "生成一份包含目录与速查表的文档框架"];
    }
    if (bot.identifier === "applepi-ui-craftsman") {
      return ["评估当前界面的信息密度与层次对比", "优化亮暗双主题下弹窗和按钮的视觉一致性", "给出小窗口宽度下的渐进式收缩方案"];
    }
    return [
      `介绍你作为「${title}」最擅长解决什么问题`,
      tags[0] ? `围绕「${tags[0]}」给我一份可执行方案` : `帮我按「${title}」的标准拆解当前需求`,
      `用你当前配置的能力给我做一次快速演示`,
    ];
  }

  function renderBotHeaderAndComposer() {
    const bot = getSelectedBot();
    const avatarEl = $("#bot-chat-avatar");
    const nameEl = $("#bot-chat-name");
    const sourceEl = $("#bot-chat-source");
    const globalBadgeEl = $("#bot-chat-global-badge");
    const descEl = $("#bot-chat-desc");
    const modelLabelEl = $("#bot-composer-model-label");
    const effortLabelEl = $("#bot-composer-effort-label");
    const configButton = $("#btn-bot-config");
    if (configButton) configButton.disabled = !bot;

    if (!bot) {
      if (avatarEl) avatarEl.textContent = "🤖";
      syncBotSendState();
      if (nameEl) nameEl.textContent = "请选择或新建一个 Bot";
      if (descEl) descEl.textContent = "在左侧选择已有 Bot，或前往 LobeChat 开源市场一键添加。";
      if (globalBadgeEl) globalBadgeEl.hidden = true;
      if (modelLabelEl) modelLabelEl.textContent = "";
      if (effortLabelEl) effortLabelEl.hidden = true;
      if (sourceEl) sourceEl.hidden = true;
      return;
    }

    const pi = bot.piConfig || {};
    const curModelLabel = hooks.getCurrentModelLabel?.() || "当前主模型";
    const modelName = pi.model ? resolveModelLabel(pi.model) : `${curModelLabel}（跟随）`;
    const effortTxt = pi.effort ? (EFFORT_LABELS[pi.effort] || pi.effort) : "";

    if (avatarEl) avatarEl.textContent = bot.meta?.avatar || "🤖";
    if (nameEl) nameEl.textContent = bot.meta?.title || "未命名 Bot";
    if (sourceEl) {
      sourceEl.hidden = false;
      sourceEl.textContent = bot.source === "market" ? "LobeChat" : "自定义";
      sourceEl.classList.toggle("is-market", bot.source === "market");
    }
    if (globalBadgeEl) globalBadgeEl.hidden = !pi.globalCallable;
    if (descEl) {
      descEl.textContent = bot.meta?.description || "已就绪，直接输入消息开始对话。";
      descEl.title = bot.meta?.description || "";
    }
    if (modelLabelEl) modelLabelEl.textContent = modelName;
    if (effortLabelEl) {
      effortLabelEl.textContent = effortTxt;
      effortLabelEl.hidden = !effortTxt;
    }
    if (botChatInput) botChatInput.placeholder = `向 ${bot.meta?.title || "Bot"} 发送消息…（Enter 发送 / Shift+Enter 换行）`;
    syncBotSendState();
  }

  const replies = createBotReplies(botChatMessages, hooks.makeReplyRenderer);

  async function renderBotChatPane(forceReloadHistory = false) {
    const bot = getSelectedBot();
    renderBotHeaderAndComposer();
    if (!botChatMessages) return;
    if (!bot) {
      botChatMessages.innerHTML = `<div class="bot-welcome"><h3>还没有 Bot</h3><p>点击左侧「＋」新建专属 Bot，或点击左下角「浏览 LobeChat 开源市场」一键添加。</p></div>`;
      return;
    }

    if (forceReloadHistory || !state.chatsByBot.has(bot.identifier)) {
      try {
        const hist = await api.getBotChatHistory(bot.identifier);
        state.chatsByBot.set(bot.identifier, Array.isArray(hist) ? hist : []);
      } catch {
        state.chatsByBot.set(bot.identifier, []);
      }
    }

    if (getSelectedBot()?.identifier !== bot.identifier) return;
    const history = state.chatsByBot.get(bot.identifier) || [];
    if (!history.length && !state.streamingBotIds.has(bot.identifier)) {
      const pi = bot.piConfig || {};
      const modelName = pi.model ? resolveModelLabel(pi.model) : (hooks.getCurrentModelLabel?.() || "当前主模型");
      const effortTxt = pi.effort ? (EFFORT_LABELS[pi.effort] || pi.effort) : "默认";
      const enabledCaps = getEnabledCaps(bot);
      const starters = botStartersFor(bot);
      botChatMessages.innerHTML = `
        <div class="bot-welcome">
          <div class="bot-welcome-avatar" aria-hidden="true">${escapeHtml(bot.meta?.avatar || "🤖")}</div>
          <p>${escapeHtml(bot.meta?.description || "已加载专属角色提示词，可以直接发送消息开始对话。")}</p>
          <div class="bot-welcome-badges">
            <span class="bot-cap-pill is-accent">模型：${escapeHtml(modelName)}</span>
            <span class="bot-cap-pill">推理：${escapeHtml(effortTxt)}</span>
            ${enabledCaps.map((c) => `<span class="bot-cap-pill">${escapeHtml(c.label)}</span>`).join("")}
            ${(pi.plugins || []).map((p) => `<span class="bot-cap-pill is-accent">${escapeHtml(p.name)}</span>`).join("")}
          </div>
          <div class="bot-welcome-starters">
            ${starters.map((s) => `<button type="button" class="bot-starter-chip">${escapeHtml(s)}</button>`).join("")}
          </div>
        </div>`;
      return;
    }

    replies.restore(history, state.streamHandles.get(bot.identifier));
  }

  function autoGrowBotInput() {
    if (!botChatInput) return;
    botChatInput.style.height = "auto";
    botChatInput.style.height = `${Math.min(150, Math.max(42, botChatInput.scrollHeight))}px`;
  }

  let botMorphTimer = null;
  function syncBotSendState() {
    if (!botSendBtn || !botChatInput) return;
    const bot = getSelectedBot();
    const running = Boolean(bot && state.streamingBotIds.has(bot.identifier));
    const has = botChatInput.value.trim().length > 0;
    botSendBtn.disabled = !bot || (!has && !running);
    if (botSendBtn.classList.contains("is-stopping") !== running) {
      botSendBtn.classList.toggle("is-stopping", running);
      botSendBtn.dataset.morph = running ? "to-stop" : "to-send";
      clearTimeout(botMorphTimer);
      botMorphTimer = setTimeout(() => {
        if (botSendBtn.dataset.morph) delete botSendBtn.dataset.morph;
      }, 480);
    }
    botSendBtn.title = running ? "停止生成" : "发送";
    botSendBtn.setAttribute("aria-label", botSendBtn.title);
  }

  async function selectBot(botId) {
    if (!botId) return;
    state.selectedBotId = botId;
    renderBotRail();
    await renderBotChatPane(false);
    botChatInput?.focus();
  }

  async function sendBotMessage(presetText) {
    const bot = getSelectedBot();
    if (!bot) return;
    const botId = bot.identifier;
    if (state.streamingBotIds.has(botId)) {
      await api.abortBot(botId).catch(() => {});
      return;
    }
    const text = String(presetText ?? botChatInput?.value ?? "").trim();
    if (!text) return;

    if (botChatInput && presetText === undefined) {
      botChatInput.value = "";
      autoGrowBotInput();
    }

    const history = state.chatsByBot.get(botId) || [];
    history.push({ role: "user", text, createdAt: Date.now() });
    state.chatsByBot.set(botId, history);

    $(".bot-welcome", botChatMessages)?.remove();
    state.streamingBotIds.add(botId);
    state.streamHandles.set(botId, replies.start(text));
    syncBotSendState();

    const cwd = bot.piConfig?.project ? hooks.resolveProjectPathByName?.(bot.piConfig.project) : null;
    try {
      await api.promptBot(botId, text, cwd || hooks.getCurrentCwd?.() || null);
    } catch (error) {
      const handle = state.streamHandles.get(botId);
      replies.fail(handle, `发送失败：${error?.message || error}`);
      state.streamingBotIds.delete(botId);
      state.streamHandles.delete(botId);
      syncBotSendState();
    }
  }

  api.onBotEvent((event) => {
    if (!event?.botId) return;
    const handle = state.streamHandles.get(event.botId);
    const isVisible = getSelectedBot()?.identifier === event.botId;

    if (event.type === 'start' && handle) handle.cwd = event.cwd;
    else if (event.type === "delta" && handle) {
      handle.text += event.delta || "";
      handle.buffer.push("text_delta", event.delta);
    } else if (event.type === "tool_start" && handle) {
      handle.steps.push({ action: event.toolName, status: "running" });
      replies.steps(handle, handle.steps, true);
    } else if (event.type === "tool_end" && handle) {
      replies.steps(handle, handle.steps, false);
    } else if (event.type === "done") {
      state.streamingBotIds.delete(event.botId);
      state.streamHandles.delete(event.botId);
      const history = state.chatsByBot.get(event.botId) || [];
      const message = { role: "assistant", text: event.text || handle?.text || "", cwd: event.cwd || handle?.cwd, steps: event.steps?.length ? event.steps : handle?.steps || [], meta: event.meta || "" };
      history.push(message);
      state.chatsByBot.set(event.botId, history);
      if (handle) replies.finish(handle, message);
      else if (isVisible) renderBotChatPane(false);
      syncBotSendState();
    } else if (event.type === "error") {
      state.streamingBotIds.delete(event.botId);
      state.streamHandles.delete(event.botId);
      replies.fail(handle, `执行失败：${event.message || "未知错误"}`);
      syncBotSendState();
    }
  });

  /* ══════════════ 配置弹窗 / 市场弹窗 / 详情弹窗 / JSON 导入 ══════════════ */
  const botMarketOverlay = $("#bot-market-overlay");
  const botMarketGrid = $("#bot-market-grid");
  const botMarketSearch = $("#bot-market-search-input");
  const botSyncBtn = $("#btn-bot-sync-market");
  const botMarketStatus = $("#bot-market-status");
  const botDetailOverlay = $("#bot-detail-overlay");
  const botEditorOverlay = $("#bot-editor-overlay");
  const botEditorForm = $("#bot-editor-form");
  const botEditModel = $("#bot-edit-model");
  const botEditProject = $("#bot-edit-project");
  const botEditEffortSeg = $("#bot-edit-effort-seg");
  const botEditCaps = $("#bot-edit-capabilities");
  const botEditPlugins = $("#bot-edit-plugins");
  const botEditGlobalRow = $("#bot-edit-global-row");
  const botEditGlobalToggle = $("#bot-edit-global-toggle");
  const botEditWhenWrap = $("#bot-edit-when-wrap");
  const botEditWhenInput = $("#bot-edit-when-to-use");
  const botImportOverlay = $("#bot-import-overlay");
  const botImportTextarea = $("#bot-import-textarea");
  const botImportError = $("#bot-import-error");
  const botImportFile = $("#bot-import-file");

  function toggleOverlay(overlay, open) {
    if (!overlay) return;
    overlay.classList.toggle("hidden", !open);
    overlay.setAttribute("aria-hidden", String(!open));
  }

  function renderBotMarketGrid() {
    if (!botMarketGrid) return;
    const q = state.marketQuery.trim().toLowerCase();
    const list = state.marketBots.filter((b) => {
      if (state.marketCategory !== "all" && b.category !== state.marketCategory) return false;
      return matchSearch(b, q);
    });
    botMarketGrid.innerHTML = list.length
      ? list.map((bot) => {
          const installed = isBotInstalled(bot.identifier);
          const tags = (bot.meta?.tags || []).slice(0, 2);
          return `
            <article class="bot-card" tabindex="0" role="button" data-bot-id="${escapeHtml(bot.identifier)}">
              <div class="bot-card-head">
                <span class="bot-avatar" aria-hidden="true">${escapeHtml(bot.meta?.avatar || "🤖")}</span>
                <div class="bot-card-titles">
                  <div class="bot-card-title-row">
                    <strong>${escapeHtml(bot.meta?.title || "未命名 Bot")}</strong>
                    <span class="bot-source-pill is-market">LobeChat</span>
                  </div>
                  <div class="bot-card-author">${escapeHtml(bot.author || "LobeChat 社区")}</div>
                </div>
              </div>
              <p class="bot-card-desc">${escapeHtml(bot.meta?.description || "暂无简介")}</p>
              <div class="bot-card-foot">
                <div class="bot-card-tags">${tags.map((t) => `<span class="bot-mini-tag">${escapeHtml(t)}</span>`).join("")}</div>
                <button type="button" class="bot-card-action${installed ? " is-added" : ""}" data-bot-quick-action="install-chat">${installed ? "去对话" : "添加并对话"}</button>
              </div>
            </article>`;
        }).join("")
      : `<div class="bot-empty"><strong>当前筛选条件下暂无开源 Bot</strong>可切换分类或清空搜索关键词。</div>`;
  }

  async function installMarketBot(bot, selectNow = false) {
    if (!bot) return null;
    let detailed = bot;
    try { detailed = await api.getBotMarketDetail(bot.identifier); } catch {}
    let saved = state.bots.find((b) => b.identifier === detailed.identifier);
    if (!saved) {
      saved = await api.saveBot({ ...detailed, source: "market" });
      await reloadBots();
      showToast(`已添加「${saved.meta?.title}」到左侧 Bot 列表`);
    }
    if (selectNow) {
      toggleOverlay(botMarketOverlay, false);
      toggleOverlay(botDetailOverlay, false);
      await selectBot(saved.identifier);
    }
    return saved;
  }

  async function openBotDetail(bot, origin = "market") {
    if (!bot) return;
    let detailed = bot;
    if (origin === "market") {
      try { detailed = await api.getBotMarketDetail(bot.identifier); } catch {}
    }
    state.detailBot = detailed;
    state.detailOrigin = origin;
    const pi = detailed.piConfig || {};
    $("#bot-detail-avatar").textContent = detailed.meta?.avatar || "🤖";
    $("#bot-detail-title").textContent = detailed.meta?.title || "未命名 Bot";
    $("#bot-detail-source").textContent = detailed.source === "market" ? "LobeChat 市场" : "自定义预设";
    $("#bot-detail-sub").textContent = `${detailed.identifier} · 作者：${detailed.author || "本地用户"} · ${detailed.locale || "zh-CN"}`;
    $("#bot-detail-desc").textContent = detailed.meta?.description || "暂无简介";
    $("#bot-detail-tags").innerHTML = (detailed.meta?.tags || []).map((t) => `<span class="bot-mini-tag">${escapeHtml(t)}</span>`).join("");
    $("#bot-detail-prompt").textContent = detailed.config?.systemRole || "（未配置系统提示词）";
    $("#bot-detail-bindings").innerHTML = `
      <div class="bot-binding-item"><span>使用模型</span><strong>${escapeHtml(pi.model ? resolveModelLabel(pi.model) : "跟随当前模型")}</strong></div>
      <div class="bot-binding-item"><span>推理强度</span><strong>${escapeHtml(pi.effort ? (EFFORT_LABELS[pi.effort] || pi.effort) : "跟随默认")}</strong></div>
      <div class="bot-binding-item"><span>启用功能</span><strong>${escapeHtml(getEnabledCaps(detailed).map((c) => c.label).join("、") || "纯对话")}</strong></div>
      <div class="bot-binding-item"><span>挂载插件</span><strong>${escapeHtml((pi.plugins || []).map((p) => p.name).join("、") || "未绑定")}</strong></div>`;
    $("#btn-bot-detail-edit").hidden = origin !== "mine";
    $("#btn-bot-detail-delete").hidden = origin !== "mine";
    $("#btn-bot-detail-install").hidden = origin === "mine" || isBotInstalled(detailed.identifier);
    toggleOverlay(botDetailOverlay, true);
  }

  function setEditorGlobalCallable(on) {
    botEditGlobalRow?.setAttribute("aria-checked", String(Boolean(on)));
    botEditGlobalToggle?.setAttribute("aria-checked", String(Boolean(on)));
    if (botEditWhenWrap) botEditWhenWrap.hidden = !on;
  }

  function setEditorEffort(val) {
    state.editorEffort = val || "";
    $$("button", botEditEffortSeg).forEach((b) => b.classList.toggle("selected", (b.dataset.effort || "") === state.editorEffort));
  }

  function openBotEditor(bot = null) {
    state.editingBotId = bot ? bot.identifier : null;
    $("#bot-editor-heading").textContent = bot ? `配置「${bot.meta?.title || "Bot"}」· 模型与功能` : "新建 Bot · 模型与功能";
    $("#bot-edit-avatar").value = bot?.meta?.avatar || "🤖";
    $("#bot-edit-title").value = bot?.meta?.title || "";
    $("#bot-edit-id").value = bot?.identifier || "";
    $("#bot-edit-desc").value = bot?.meta?.description || "";
    $("#bot-edit-tags").value = (bot?.meta?.tags || []).join(", ");
    $("#bot-edit-prompt").value = bot?.config?.systemRole || "";

    const models = hooks.getAvailableModels?.() || [];
    if (botEditModel) {
      botEditModel.innerHTML = `<option value="">跟随当前主界面模型</option>` + models.map((m) => (
        `<option value="${escapeHtml(m.ref)}">${escapeHtml(m.label || m.ref)}</option>`
      )).join("");
      botEditModel.value = bot?.piConfig?.model || "";
    }
    const projects = hooks.getProjects?.() || [];
    if (botEditProject) {
      botEditProject.innerHTML = `<option value="">跟随当前工作区</option>` + projects.map((p) => (
        `<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)}</option>`
      )).join("");
      botEditProject.value = bot?.piConfig?.project || "";
    }

    setEditorEffort(bot?.piConfig?.effort || "");
    setEditorGlobalCallable(bot ? Boolean(bot.piConfig?.globalCallable) : true);
    if (botEditWhenInput) botEditWhenInput.value = bot?.piConfig?.whenToUse || "";

    const caps = bot?.piConfig?.capabilities || {};
    if (botEditCaps) {
      botEditCaps.innerHTML = BOT_CAPABILITY_DEFS.map((d) => {
        const on = d.key in caps ? Boolean(caps[d.key]) : d.defaultOn;
        return `
          <div class="bot-cap-item${on ? " is-enabled" : ""}" data-cap-key="${d.key}" role="checkbox" aria-checked="${on}" tabindex="0">
            <div class="bot-cap-copy"><strong>${escapeHtml(d.label)}</strong><small>${escapeHtml(d.desc)}</small></div>
            <button type="button" class="subview-toggle" role="switch" aria-checked="${on}" tabindex="-1"><span></span></button>
          </div>`;
      }).join("");
    }

    const integrations = hooks.getIntegrations?.() || { mcp: [], skills: [] };
    const pickedPlugins = new Set((bot?.piConfig?.plugins || []).map((p) => p.name));
    const allPlugins = [
      ...(integrations.mcp || []).map((m) => ({ name: m.id || m.name, label: m.name, kind: "mcp" })),
      ...(integrations.skills || []).map((s) => ({ name: s.name || s.id, kind: "skill" })),
    ];
    if (botEditPlugins) {
      botEditPlugins.innerHTML = allPlugins.length
        ? allPlugins.map((pl) => `<button type="button" class="bot-plugin-chip${pickedPlugins.has(pl.name) ? " selected" : ""}" data-plugin-name="${escapeHtml(pl.name)}" data-plugin-kind="${pl.kind}"><span>${escapeHtml(pl.label || pl.name)}</span></button>`).join("")
        : `<span class="bot-detail-sub">暂无已启用的 MCP 或 Skill 扩展</span>`;
    }

    $("#btn-bot-editor-export").hidden = !bot;
    $("#btn-bot-editor-delete").hidden = !bot;
    toggleOverlay(botEditorOverlay, true);
  }

  async function confirmDeleteBot(bot) {
    if (!bot) return;
    const confirmed = await hooks.showUiConfirm?.({
      title: "删除 Bot",
      message: `确定删除「${bot.meta?.title}」及其本地对话记录吗？删除后可随时重新导入或从开源市场添加。`,
      confirmText: "确认删除",
      cancelText: "取消",
      tone: "danger",
    });
    if (!confirmed) return;
    await api.deleteBot(bot.identifier);
    state.chatsByBot.delete(bot.identifier);
    toggleOverlay(botDetailOverlay, false);
    toggleOverlay(botEditorOverlay, false);
    await reloadBots();
    showToast(`已删除「${bot.meta?.title}」`);
  }

  async function downloadBotJson(bot) {
    if (!bot) return;
    try {
      const { json } = await api.exportBotJson(bot.identifier);
      navigator.clipboard?.writeText(json).catch(() => {});
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${bot.identifier}.zh-CN.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`已导出 ${bot.identifier}.zh-CN.json 并复制到剪贴板`);
    } catch (e) {
      showToast(`导出失败：${e?.message || e}`);
    }
  }

  /* Bot 弹窗与工作台事件 */
  botEditGlobalRow?.addEventListener("click", () => setEditorGlobalCallable(botEditGlobalToggle?.getAttribute("aria-checked") !== "true"));
  botEditEffortSeg?.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-effort]");
    if (b) setEditorEffort(b.dataset.effort || "");
  });
  botEditCaps?.addEventListener("click", (e) => {
    const item = e.target.closest(".bot-cap-item");
    if (!item) return;
    const next = !item.classList.contains("is-enabled");
    item.classList.toggle("is-enabled", next);
    item.setAttribute("aria-checked", String(next));
    $(".subview-toggle", item)?.setAttribute("aria-checked", String(next));
  });
  botEditPlugins?.addEventListener("click", (e) => {
    const chip = e.target.closest(".bot-plugin-chip");
    if (chip) chip.classList.toggle("selected");
  });

  botEditorForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = $("#bot-edit-title").value.trim();
    const systemRole = $("#bot-edit-prompt").value.trim();
    if (!title || !systemRole) return;
    const capabilities = {};
    $$(".bot-cap-item", botEditCaps).forEach((item) => {
      capabilities[item.dataset.capKey] = item.classList.contains("is-enabled");
    });
    const plugins = $$(".bot-plugin-chip.selected", botEditPlugins).map((chip) => ({
      name: chip.dataset.pluginName,
      kind: chip.dataset.pluginKind,
    }));
    const existing = state.editingBotId ? state.bots.find((b) => b.identifier === state.editingBotId) : null;
    try {
      const saved = await api.saveBot({
        identifier: $("#bot-edit-id").value.trim() || existing?.identifier || "",
        author: existing?.author || "自定义",
        homepage: existing?.homepage || "https://github.com/lobehub/lobe-chat-agents",
        locale: "zh-CN",
        source: existing?.source || "custom",
        meta: {
          avatar: $("#bot-edit-avatar").value.trim() || "🤖",
          title,
          description: $("#bot-edit-desc").value.trim() || "自定义专属 Bot 预设。",
          tags: $("#bot-edit-tags").value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
        },
        config: { systemRole, model: botEditModel?.value || "" },
        piConfig: {
          model: botEditModel?.value || "",
          effort: state.editorEffort || "",
          project: botEditProject?.value || "",
          globalCallable: botEditGlobalToggle?.getAttribute("aria-checked") === "true",
          whenToUse: (botEditWhenInput?.value || "").trim(),
          capabilities,
          plugins,
        },
      }, state.editingBotId);
      state.selectedBotId = saved.identifier;
      toggleOverlay(botEditorOverlay, false);
      await reloadBots();
      showToast(existing ? `已更新「${saved.meta?.title}」的模型与功能配置` : `已创建「${saved.meta?.title}」`);
    } catch (err) {
      showToast(`保存失败：${err?.message || err}`);
    }
  });

  $("#btn-bot-editor-export")?.addEventListener("click", () => {
    const target = state.bots.find((b) => b.identifier === state.editingBotId);
    if (target) downloadBotJson(target);
  });
  $("#btn-bot-editor-delete")?.addEventListener("click", () => {
    const target = state.bots.find((b) => b.identifier === state.editingBotId);
    if (target) confirmDeleteBot(target);
  });

  $("#btn-bot-create")?.addEventListener("click", () => openBotEditor(null));
  const openCurrentConfig = () => openBotEditor(getSelectedBot() || null);
  $("#btn-bot-config")?.addEventListener("click", openCurrentConfig);

  $("#btn-bot-open-market")?.addEventListener("click", () => { renderBotMarketGrid(); toggleOverlay(botMarketOverlay, true); });
  $("#btn-bot-market-footer")?.addEventListener("click", () => { renderBotMarketGrid(); toggleOverlay(botMarketOverlay, true); });
  botSyncBtn?.addEventListener("click", async () => {
    if (botSyncBtn.classList.contains("is-syncing")) return;
    botSyncBtn.classList.add("is-syncing");
    if (botMarketStatus) botMarketStatus.textContent = "正在连接 chat-agents.lobehub.com 拉取中文索引…";
    try {
      const res = await api.syncBotMarket();
      if (Array.isArray(res?.bots)) state.marketBots = res.bots;
      state.marketSynced = Boolean(res?.synced);
      if (botMarketStatus) {
        botMarketStatus.textContent = res?.ok
          ? `已同步 LobeChat 在线索引 · 共 ${state.marketBots.length} 个开源 Bot`
          : `内置精选索引（${state.marketBots.length} 个）· 在线拉取暂不可用`;
      }
      renderBotMarketGrid();
      renderBotRail();
      showToast(res?.ok ? `已同步 LobeChat 开源市场（共 ${state.marketBots.length} 个）` : "在线拉取暂不可用，已保留内置精选索引");
    } finally {
      botSyncBtn.classList.remove("is-syncing");
    }
  });

  botMarketSearch?.addEventListener("input", () => { state.marketQuery = botMarketSearch.value || ""; renderBotMarketGrid(); });
  $("#bot-cat-chips")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".bot-cat-chip");
    if (!chip) return;
    state.marketCategory = chip.dataset.botCat || "all";
    $$(".bot-cat-chip").forEach((c) => c.classList.toggle("active", c === chip));
    renderBotMarketGrid();
  });
  botMarketGrid?.addEventListener("click", (e) => {
    const card = e.target.closest(".bot-card");
    if (!card) return;
    const bot = state.marketBots.find((b) => b.identifier === card.dataset.botId);
    if (!bot) return;
    if (e.target.closest('[data-bot-quick-action="install-chat"]')) {
      e.stopPropagation();
      installMarketBot(bot, true);
      return;
    }
    openBotDetail(bot, "market");
  });

  $("#btn-bot-detail-start")?.addEventListener("click", () => {
    if (!state.detailBot) return;
    if (state.detailOrigin === "market") installMarketBot(state.detailBot, true);
    else { toggleOverlay(botDetailOverlay, false); selectBot(state.detailBot.identifier); }
  });
  $("#btn-bot-detail-install")?.addEventListener("click", async () => {
    if (!state.detailBot) return;
    const saved = await installMarketBot(state.detailBot, false);
    if (saved) openBotDetail(saved, "mine");
  });
  $("#btn-bot-detail-edit")?.addEventListener("click", () => {
    const t = state.detailBot;
    toggleOverlay(botDetailOverlay, false);
    if (t) openBotEditor(t);
  });
  $("#btn-bot-detail-export")?.addEventListener("click", () => downloadBotJson(state.detailBot));
  $("#btn-bot-detail-delete")?.addEventListener("click", () => confirmDeleteBot(state.detailBot));

  $("#btn-bot-import")?.addEventListener("click", () => {
    if (botImportError) botImportError.hidden = true;
    toggleOverlay(botImportOverlay, true);
    setTimeout(() => botImportTextarea?.focus(), 40);
  });
  $("#btn-bot-import-sample")?.addEventListener("click", () => {
    if (botImportTextarea) botImportTextarea.value = SAMPLE_LOBE_JSON;
    if (botImportError) botImportError.hidden = true;
  });
  botImportFile?.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (botImportTextarea) botImportTextarea.value = String(reader.result || "");
      if (botImportError) botImportError.hidden = true;
    };
    reader.readAsText(file, "utf-8");
    botImportFile.value = "";
  });
  $("#btn-bot-import-confirm")?.addEventListener("click", async () => {
    const raw = (botImportTextarea?.value || "").trim();
    if (!raw) {
      if (botImportError) { botImportError.textContent = "请先选择本地 .json 文件或粘贴 LobeChat Agent JSON。"; botImportError.hidden = false; }
      return;
    }
    try {
      const res = await api.importBotsJson(raw);
      if (botImportTextarea) botImportTextarea.value = "";
      state.selectedBotId = res.firstBotId || state.selectedBotId;
      toggleOverlay(botImportOverlay, false);
      await reloadBots();
      showToast(`已成功导入 ${res.importedCount} 个 LobeChat Bot`);
    } catch (err) {
      if (botImportError) { botImportError.textContent = `导入失败：${err?.message || err}`; botImportError.hidden = false; }
    }
  });

  $("#btn-bot-clear-chat")?.addEventListener("click", async () => {
    const bot = getSelectedBot();
    if (!bot) return;
    const confirmed = await hooks.showUiConfirm?.({
      title: "清空当前 Bot 对话",
      message: `确定清空与「${bot.meta?.title}」的本地聊天记录吗？模型与功能配置将保留。`,
      confirmText: "确认清空",
      cancelText: "取消",
      tone: "warning",
    });
    if (!confirmed) return;
    await api.clearBotChatHistory(bot.identifier);
    state.chatsByBot.set(bot.identifier, []);
    await renderBotChatPane(false);
    showToast(`已清空「${bot.meta?.title}」的对话`);
  });

  botRailSearch?.addEventListener("input", () => { state.railQuery = botRailSearch.value || ""; renderBotRail(); });
  botRailList?.addEventListener("click", (e) => {
    const item = e.target.closest(".bot-rail-item");
    if (item) selectBot(item.dataset.botId);
  });
  botChatMessages?.addEventListener("click", (e) => {
    const starter = e.target.closest(".bot-starter-chip");
    if (starter) sendBotMessage(starter.textContent.trim());
  });
  botChatInput?.addEventListener("input", () => { autoGrowBotInput(); syncBotSendState(); });
  botChatInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendBotMessage(); }
  });
  botSendBtn?.addEventListener("click", () => sendBotMessage());

  [botMarketOverlay, botDetailOverlay, botEditorOverlay, botImportOverlay].forEach((ov) => {
    $$("[data-bot-close]", ov || document).forEach((el) => {
      if (ov && ov.contains(el)) el.addEventListener("click", () => toggleOverlay(ov, false));
    });
  });

  /* ══════════════ 本轮产物区 + 产物右键菜单（带几何三角安全区） ══════════════ */
  const artifactMenu = $("#artifact-context-menu");
  const artifactMenuTitle = $("#artifact-ctx-filename");
  const artifactOpenWithList = $("#artifact-openwith-list");
  const artifactSubWrap = $(".ctx-submenu-wrap", artifactMenu || document);
  const artifactSubTrigger = $('[data-artifact-action="open-with-menu"]', artifactMenu || document);
  const artifactSubMenu = $("#artifact-openwith-submenu");
  let activeArtifactTarget = null;
  let activeArtifactRef = null;
  let activeArtifactResolvedPath = null;
  let submenuCloseTimer = null;
  let submenuAnchorPt = null;

  function pointInTriangle(p, a, b, c) {
    const sign = (p1, p2, p3) => (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
    const d1 = sign(p, a, b);
    const d2 = sign(p, b, c);
    const d3 = sign(p, c, a);
    const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
    const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(hasNeg && hasPos);
  }

  function isInSubmenuSafeTriangle(clientX, clientY) {
    if (!submenuAnchorPt || !artifactSubMenu || !artifactSubWrap?.classList.contains("submenu-open")) return false;
    const rect = artifactSubMenu.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const openLeft = artifactSubWrap.classList.contains("open-left");
    const edgeX = openLeft ? rect.right : rect.left;
    const padY = 16;
    const topCorner = { x: edgeX, y: rect.top - padY };
    const botCorner = { x: edgeX, y: rect.bottom + padY };
    const origin = { x: openLeft ? submenuAnchorPt.x + 6 : submenuAnchorPt.x - 6, y: submenuAnchorPt.y };
    return pointInTriangle({ x: clientX, y: clientY }, origin, topCorner, botCorner);
  }

  function setArtifactSubmenuOpen(open) {
    clearTimeout(submenuCloseTimer);
    submenuCloseTimer = null;
    if (!artifactSubWrap) return;
    artifactSubWrap.classList.toggle("submenu-open", open);
    artifactSubTrigger?.setAttribute("aria-expanded", String(open));
    if (open && artifactSubMenu) {
      artifactSubWrap.classList.remove("open-up");
      const rect = artifactSubMenu.getBoundingClientRect();
      if (rect.bottom > window.innerHeight - 10) artifactSubWrap.classList.add("open-up");
    } else {
      submenuAnchorPt = null;
    }
  }

  artifactSubWrap?.addEventListener("pointerenter", (e) => {
    submenuAnchorPt = { x: e.clientX, y: e.clientY };
    setArtifactSubmenuOpen(true);
  });
  artifactSubTrigger?.addEventListener("pointermove", (e) => {
    submenuAnchorPt = { x: e.clientX, y: e.clientY };
    if (!artifactSubWrap?.classList.contains("submenu-open")) setArtifactSubmenuOpen(true);
  });
  artifactSubMenu?.addEventListener("pointerenter", () => {
    clearTimeout(submenuCloseTimer);
    submenuCloseTimer = null;
  });
  artifactMenu?.addEventListener("pointermove", (e) => {
    if (!artifactSubWrap?.classList.contains("submenu-open")) return;
    if (artifactSubWrap.contains(e.target)) {
      clearTimeout(submenuCloseTimer);
      submenuCloseTimer = null;
      return;
    }
    if (isInSubmenuSafeTriangle(e.clientX, e.clientY)) {
      clearTimeout(submenuCloseTimer);
      submenuCloseTimer = setTimeout(() => setArtifactSubmenuOpen(false), 260);
    } else {
      setArtifactSubmenuOpen(false);
    }
  });
  artifactMenu?.addEventListener("pointerleave", () => {
    if (!artifactSubWrap?.classList.contains("submenu-open")) return;
    clearTimeout(submenuCloseTimer);
    submenuCloseTimer = setTimeout(() => setArtifactSubmenuOpen(false), 180);
  });

  function closeArtifactMenu() {
    setArtifactSubmenuOpen(false);
    if (artifactMenu) {
      artifactMenu.classList.remove("open");
      artifactMenu.setAttribute("aria-hidden", "true");
      artifactSubWrap?.classList.remove("open-left", "open-up");
    }
    if (activeArtifactTarget) {
      activeArtifactTarget.classList.remove("context-target");
      activeArtifactTarget = null;
    }
    activeArtifactRef = null;
    activeArtifactResolvedPath = null;
  }

  async function openArtifactMenuAt(targetEl, x, y) {
    if (!artifactMenu || !targetEl) return;
    closeArtifactMenu();
    const ref = targetEl.dataset.artifactPath || targetEl.dataset.fileRef || targetEl.textContent.trim();
    if (!ref) return;
    activeArtifactTarget = targetEl;
    activeArtifactRef = ref;
    activeArtifactResolvedPath = ref;
    targetEl.classList.add("context-target");

    const name = targetEl.dataset.artifactName || ref.split(/[\\/]/).pop() || ref;
    if (artifactMenuTitle) artifactMenuTitle.textContent = name;
    if (artifactOpenWithList) artifactOpenWithList.innerHTML = `<div class="ctx-loading-row">正在检测已安装软件…</div>`;

    const menuW = 212;
    const menuH = 190;
    const left = Math.max(8, Math.min(x, window.innerWidth - menuW - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - menuH - 8));
    artifactMenu.style.left = `${left}px`;
    artifactMenu.style.top = `${top}px`;
    artifactSubWrap?.classList.toggle("open-left", left + menuW + 195 > window.innerWidth);
    artifactMenu.classList.add("open");
    artifactMenu.setAttribute("aria-hidden", "false");

    try {
      const info = await api.listOpenWithApps(ref);
      if (activeArtifactRef !== ref) return;
      if (info?.path) activeArtifactResolvedPath = info.path;
      const apps = Array.isArray(info?.apps) ? info.apps : [];
      if (artifactOpenWithList) {
        artifactOpenWithList.innerHTML = apps.length
          ? apps.map((app) => `<button type="button" role="menuitem" data-artifact-action="open-with-app" data-exe-path="${escapeHtml(app.exePath)}" data-app-name="${escapeHtml(app.name)}">${escapeHtml(app.name)}</button>`).join("")
          : `<div class="ctx-loading-row">可点击下方选择系统应用</div>`;
      }
    } catch {
      if (artifactOpenWithList) artifactOpenWithList.innerHTML = `<div class="ctx-loading-row">可点击下方选择系统应用</div>`;
    }
  }

  const replyMedia = hooks.replyMedia || null;
  const workspaceEl = $("#workspace");
  workspaceEl?.addEventListener("contextmenu", (e) => {
    const target = e.target.closest(".deliverable-card, .reply-media-card[data-artifact-path], .inline-link.file-link");
    if (!target) return;
    e.preventDefault();
    openArtifactMenuAt(target, e.clientX, e.clientY);
  });
  workspaceEl?.addEventListener("click", async (e) => {
    const mediaMoreBtn = e.target.closest(".reply-media-more");
    if (mediaMoreBtn) {
      e.stopPropagation();
      const card = mediaMoreBtn.closest(".reply-media-card[data-artifact-path]");
      if (!card) return;
      const rect = mediaMoreBtn.getBoundingClientRect();
      openArtifactMenuAt(card, rect.right + 4, rect.bottom + 4);
      return;
    }
    const moreBtn = e.target.closest(".deliverable-more");
    if (moreBtn) {
      e.stopPropagation();
      const card = moreBtn.closest(".deliverable-card");
      const rect = moreBtn.getBoundingClientRect();
      openArtifactMenuAt(card, rect.right + 4, rect.bottom + 4);
      return;
    }
    const card = e.target.closest(".deliverable-card");
    if (card) {
      const ref = card.dataset.artifactPath;
      if (!ref) return;
      try { await api.openProjectFile(ref); } catch (err) { showToast(`打开失败：${err?.message || err}`); }
    }
  });

  artifactMenu?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-artifact-action]");
    if (!btn || !activeArtifactRef) return;
    e.stopPropagation();
    const action = btn.dataset.artifactAction;
    if (action === "open-with-menu") {
      setArtifactSubmenuOpen(!artifactSubWrap?.classList.contains("submenu-open"));
      return;
    }
    const ref = activeArtifactRef;
    const resolved = activeArtifactResolvedPath || ref;
    closeArtifactMenu();
    try {
      if (action === "open-default") await api.openProjectFile(ref);
      else if (action === "open-with-app") await api.openProjectFileWithApp(ref, btn.dataset.exePath);
      else if (action === "open-with-system") await api.openProjectFileWithSystem(ref);
      else if (action === "reveal-explorer") await api.revealProjectFileInExplorer(ref);
      else if (action === "copy-path") {
        await navigator.clipboard.writeText(resolved).catch(() => {});
        showToast(`已复制路径：${resolved}`);
      }
    } catch (err) {
      showToast(`操作失败：${err?.message || err}`);
    }
  });

  async function attachDeliverablesTray(aiRow, candidateRefs = []) {
    if (!aiRow || !aiRow.isConnected) return;
    const refs = new Set();
    for (const r of candidateRefs || []) {
      const cleaned = String(r || "").trim();
      if (cleaned) refs.add(cleaned);
    }
    $$(".inline-link.file-link", aiRow).forEach((btn) => {
      const r = btn.dataset.fileRef || btn.textContent.trim();
      if (r) refs.add(r);
    });
    if (!refs.size) return;

    const resolvedItems = [];
    const seenPaths = new Set();
    for (const ref of [...refs].slice(0, 8)) {
      try {
        const info = await api.resolveProjectFilePath(ref);
        if (info?.ok && info.path && !seenPaths.has(info.path.toLowerCase())) {
          seenPaths.add(info.path.toLowerCase());
          resolvedItems.push(info);
        }
      } catch {}
    }
    if (!resolvedItems.length || !aiRow.isConnected) return;
    const host = $(".ai-block", aiRow) || aiRow;
    const inlinePaths = replyMedia?.collectRenderedPaths(host) ?? new Set();
    const imageItems = [];
    const fileItems = [];
    for (const it of resolvedItems) {
      const isImg = Boolean(it.isImage || isLocalImageRef(it.path));
      if (isImg) {
        if (!inlinePaths.has(it.path.toLowerCase())) imageItems.push(it);
      } else {
        fileItems.push(it);
      }
    }
    if (imageItems.length > 0 && replyMedia) {
      replyMedia.appendResolvedImages(host, imageItems);
    }
    if (!fileItems.length || $(".deliverables-tray", host)) {
      renderMiniReviewContent();
      return;
    }

    const tray = document.createElement("section");
    tray.className = "deliverables-tray";
    tray.setAttribute("aria-label", "本轮产物");
    tray.innerHTML = `
      <header class="deliverables-head">
        <span class="deliverables-head-left">
          <svg viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M3.5 5.4A1.9 1.9 0 0 1 5.4 3.5h3.1l1.5 1.6h2.6a1.9 1.9 0 0 1 1.9 1.9v5.6a1.9 1.9 0 0 1-1.9 1.9H5.4a1.9 1.9 0 0 1-1.9-1.9V5.4Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M6.8 9.6h4.4M9 7.4v4.4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>
          <span>本轮产物</span>
          <span class="deliverables-count">${fileItems.length}</span>
        </span>
        <span class="deliverables-hint">左键打开 · 右键选择软件或在资源管理器定位</span>
      </header>
      <div class="deliverables-grid">
        ${fileItems.map((it) => {
          const kind = artifactKindForExt(it.ext);
          const extLabel = (it.ext || "FILE").toUpperCase();
          return `
            <div class="deliverable-card" role="button" tabindex="0" data-artifact-path="${escapeHtml(it.path)}" data-artifact-name="${escapeHtml(it.name)}" data-artifact-ext="${escapeHtml(it.ext)}">
              <span class="deliverable-icon ${kind.cls}" aria-hidden="true">${kind.icon}</span>
              <span class="deliverable-info">
                <strong class="deliverable-name">${escapeHtml(it.name)}</strong>
                <small class="deliverable-meta">${escapeHtml(it.dir || "工作区")} · ${escapeHtml(extLabel)}</small>
              </span>
              <button type="button" class="deliverable-more" title="更多操作（右键同样可打开）" aria-label="更多操作">
                <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>
              </button>
            </div>`;
        }).join("")}
      </div>`;
    host.appendChild(tray);
    renderMiniReviewContent();
  }

  /* ══════════════ 右上角自适应缩略审查面板 ══════════════ */
  const chatEl = $("#chat");
  const btnMiniReview = $("#btn-mini-review");
  const miniReviewBadge = $("#mini-review-badge");
  const miniReviewPanel = $("#mini-review-panel");
  const mrPlanCollapse = $("#mr-plan-collapse");
  const mrPlanListWrap = $("#mr-plan-list-wrap");
  const btnMrPlanToggle = $("#btn-mr-plan-toggle");
  const mrPlanCount = $("#mr-plan-count");
  const mrPlanStatus = $("#mr-plan-status");
  const mrPlanBody = $("#mr-plan-body");
  const mrOutputsBody = $("#mr-outputs-body");
  const mrSubagentsBody = $("#mr-subagents-body");
  const mrSubagentsLiveDot = $("#mr-subagents-live-dot");
  const mrSourcesBody = $("#mr-sources-body");
  const mrModalOverlay = $("#mini-review-modal-overlay");
  const mrModalBody = $("#mr-modal-body");

  const MR_DOCK_THRESHOLD = 960;
  const MR_SVG = {
    file: `<svg viewBox="0 0 16 16" fill="none"><path d="M4.2 2.4h4.9l2.9 2.9v8.3a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1V3.4a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><path d="M9 2.6v2.8h2.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`,
    link: `<svg viewBox="0 0 16 16" fill="none"><path d="M6.8 9.2 9.2 6.8M5.8 7.5 4.4 8.9a2.2 2.2 0 1 0 3.1 3.1l1.4-1.4M10.2 8.5l1.4-1.4a2.2 2.2 0 1 0-3.1-3.1L7.1 5.4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    github: `<svg viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M8 1.5a6.5 6.5 0 0 0-2.05 12.67c.32.06.44-.14.44-.31v-1.1c-1.81.39-2.19-.87-2.19-.87-.3-.75-.72-.95-.72-.95-.59-.4.04-.39.04-.39.65.05.99.67.99.67.58.99 1.52.71 1.89.54.06-.42.23-.71.41-.87-1.45-.16-2.97-.72-2.97-3.22 0-.71.25-1.29.67-1.75-.07-.16-.29-.83.06-1.72 0 0 .55-.18 1.79.67a6.2 6.2 0 0 1 3.26 0c1.24-.85 1.79-.67 1.79-.67.35.89.13 1.56.06 1.72.42.46.67 1.04.67 1.75 0 2.51-1.52 3.06-2.98 3.22.23.2.44.6.44 1.21v1.8c0 .17.12.37.45.31A6.5 6.5 0 0 0 8 1.5Z"/></svg>`,
  };

  const MR_PINNED_STORAGE_KEY = "pi_mini_review_default_pinned";
  let mrMode = "docked";
  let mrCanDock = true;
  let mrDockedPref = localStorage.getItem(MR_PINNED_STORAGE_KEY) !== "false";
  // A manual toggle takes precedence over the empty-state default for this session.
  let mrExplicitlyToggled = false;
  let mrPopoverOpen = false;
  let mrSubagentsExpanded = false;
  let mrHasPlan = false;
  let mrResizeReleaseTimer = null;
  let mrLastData = { outputs: [], subagents: [], sources: [] };

  let mrPlanExpanded = true;
  let mrPlanSignature = "";

  function syncPlanIntoMiniReview() {
    const planWrap = $("#plan-list-wrap");
    const itemsHost = $("#plan-list-items");
    const countSrc = $("#plan-list-count");
    const statusSrc = $("#plan-list-status");
    const rawItems = itemsHost ? $$(".plan-list-item", itemsHost) : [];
    const wrapVisible = Boolean(planWrap && !planWrap.hidden && !planWrap.classList.contains("hidden"));
    mrHasPlan = wrapVisible && rawItems.length > 0;

    if (mrPlanCollapse) {
      mrPlanCollapse.classList.toggle("is-visible", mrHasPlan);
      mrPlanCollapse.setAttribute("aria-hidden", String(!mrHasPlan));
    }
    if (!mrHasPlan) {
      mrPlanSignature = "";
      return;
    }
    const countText = countSrc?.textContent?.trim() || `${rawItems.length}`;
    const statusText = statusSrc?.textContent?.trim() || "";
    if (mrPlanCount) mrPlanCount.textContent = countText;
    if (mrPlanStatus) mrPlanStatus.textContent = statusText;
    const rows = rawItems.map((el, i) => {
      const isDone = el.classList.contains("completed") || el.classList.contains("done");
      const isProg = el.classList.contains("in_progress");
      const cls = isDone ? "completed" : isProg ? "in_progress" : "";
      const text = el.querySelector(".plan-list-item-text")?.textContent?.trim() || el.textContent.trim();
      const marker = isDone ? "✓" : isProg ? "●" : String(i + 1);
      return { cls, text, marker, idx: i };
    });
    const sig = JSON.stringify(rows);
    if (mrPlanBody && sig !== mrPlanSignature) {
      mrPlanSignature = sig;
      mrPlanBody.innerHTML = rows.map((r) => `
        <div class="mr-plan-item ${r.cls}" style="--mr-idx:${r.idx}">
          <span class="mr-plan-marker" aria-hidden="true">${r.marker}</span>
          <span class="mr-plan-text">${escapeHtml(r.text)}</span>
        </div>`).join("");
    }
  }

  btnMrPlanToggle?.addEventListener("click", () => {
    mrPlanExpanded = !mrPlanExpanded;
    btnMrPlanToggle.setAttribute("aria-expanded", String(mrPlanExpanded));
    mrPlanListWrap?.classList.toggle("is-collapsed", !mrPlanExpanded);
  });

  function formatUrlSource(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const host = u.hostname.replace(/^www\./i, "");
      const pathParts = u.pathname.split("/").filter(Boolean);
      if (host.toLowerCase() === "github.com") {
        const label = pathParts.length >= 2 ? `${pathParts[0]}/${pathParts[1]}` : "GitHub";
        return { kind: "github", label, url: u.href, meta: "GitHub" };
      }
      const shortPath = pathParts.length ? `/${pathParts.slice(0, 2).join("/")}` : "";
      return { kind: "link", label: `${host}${shortPath}`, url: u.href, meta: host };
    } catch {
      return null;
    }
  }

  function formatFilePathLabel(rawPath) {
    const clean = String(rawPath || "").trim().replace(/^["']|["']$/g, "");
    if (!clean) return "";
    const parts = clean.split(/[\\/]+/).filter(Boolean);
    if (parts.length <= 2) return parts.join("/");
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }

  function collectLiveMiniReviewData() {
    const outputs = [];
    const seenOut = new Set();
    const pushOutput = (path, name, ext, card) => {
      const p = String(path || "").trim();
      if (!p) return;
      const key = p.toLowerCase();
      if (seenOut.has(key)) return;
      seenOut.add(key);
      const fname = name || p.split(/[\\/]/).pop() || p;
      const fext = (ext || (fname.includes(".") ? fname.split(".").pop() : "")).toUpperCase();
      outputs.push({ path: p, name: fname, ext: fext, card });
    };

    if (chatEl) {
      $$(".reply-media-card[data-artifact-path]", chatEl).forEach((card) => {
        pushOutput(card.dataset.artifactPath, card.dataset.artifactName, card.dataset.artifactExt, card);
      });
      $$(".deliverable-card", chatEl).forEach((card) => {
        pushOutput(card.dataset.artifactPath, card.dataset.artifactName, card.dataset.artifactExt, card);
      });
      $$(".tool-card.tool-write, .tool-card.tool-edit", chatEl).forEach((card) => {
        if (card.dataset.status !== "done") return;
        const p = card._toolArgs?.path || card._toolArgs?.filePath || card._toolArgs?.file;
        if (p) pushOutput(p, "", "", card);
      });
    }

    const subagents = [];
    if (chatEl) {
      $$(".tool-card.tool-bot", chatEl).forEach((card, idx) => {
        const botId = String(card._toolArgs?.botId || card._toolArgs?.bot_id || "").trim();
        const bot = botId ? state.bots.find((b) => b.identifier === botId) : null;
        const avatar = bot?.meta?.avatar || card.querySelector(".tool-bot-avatar")?.textContent?.trim() || "🤖";
        const rawAction = card.querySelector(".tool-action")?.textContent?.trim() || "";
        const title = bot?.meta?.title
          || rawAction.replace(/^(正在协作|已协作|正在唤醒协作 Bot|调用了协作 Bot)\s*·?\s*/, "")
          || `协作 Bot ${idx + 1}`;
        const summary = card.querySelector(".tool-summary")?.textContent?.trim() || String(card._toolArgs?.task || "").trim();
        const status = card.dataset.status || "done";
        subagents.push({ botId, avatar, title, summary, status, card });
      });
    }

    const sources = [];
    const seenSrc = new Set();
    const pushSource = (item) => {
      if (!item) return;
      const key = (item.url || item.path || item.label || "").toLowerCase();
      if (!key || seenSrc.has(key)) return;
      seenSrc.add(key);
      sources.push(item);
    };

    if (chatEl) {
      // 1. 网页链接（回复内链接 + 联网工具输入输出中的 URL）
      $$(".ai-block a[href^='http'], .bubble a[href^='http']", chatEl).forEach((a) => {
        const formatted = formatUrlSource(a.href);
        if (formatted) pushSource(formatted);
      });
      const urlRe = /https?:\/\/[^\s<>"'`)\]}，。；！？]+/g;
      $$(".tool-card", chatEl).forEach((card) => {
        const argUrl = card._toolArgs?.url || card._toolArgs?.uri;
        if (typeof argUrl === "string" && /^https?:\/\//i.test(argUrl)) {
          pushSource(formatUrlSource(argUrl));
        }
        const toolName = String(card.dataset.toolName || "").toLowerCase();
        if (toolName.includes("web") || toolName.includes("search") || toolName.includes("fetch") || toolName.includes("browser")) {
          const outText = card.querySelector(".tool-output")?.textContent || "";
          const cachedUrls = toolUrlCache.get(card);
          let matches;
          if (cachedUrls && cachedUrls.len === outText.length) {
            matches = cachedUrls.urls;
          } else {
            matches = (outText.match(urlRe) || []).slice(0, 6);
            toolUrlCache.set(card, { len: outText.length, urls: matches });
          }
          for (const raw of matches) {
            pushSource(formatUrlSource(raw.replace(/[.,;:]+$/, "")));
          }
        }
      });

      // 2. 读取/搜索过的本地项目文件
      $$(".tool-card.tool-read-batch", chatEl).forEach((batch) => {
        if (!batch._readEntries) return;
        for (const entry of batch._readEntries.values()) {
          const p = entry?.args?.path || entry?.args?.filePath || entry?.args?.file;
          if (p) pushSource({ kind: "file", label: formatFilePathLabel(p), path: String(p), meta: "已读取文件", card: batch });
        }
      });
      $$(".tool-card.tool-search, .tool-card.tool-read", chatEl).forEach((card) => {
        const p = card._toolArgs?.path || card._toolArgs?.filePath || card._toolArgs?.file;
        if (p && String(p) !== ".") {
          pushSource({ kind: "file", label: formatFilePathLabel(p), path: String(p), meta: "检索范围", card });
        }
      });
      $$(".inline-link.file-link", chatEl).forEach((el) => {
        const p = el.dataset.fileRef || el.textContent.trim();
        if (p) pushSource({ kind: "file", label: formatFilePathLabel(p), path: p, meta: "引用文件" });
      });
    }

    return { outputs, subagents, sources };
  }

  const mrSectionMarkup = new WeakMap();
  const toolUrlCache = new WeakMap();
  function setMiniReviewMarkup(element, markup) {
    if (mrSectionMarkup.get(element) === markup) return;
    element.innerHTML = markup;
    mrSectionMarkup.set(element, markup);
  }

  function renderMiniReviewContent() {
    if (!miniReviewPanel) return;
    syncPlanIntoMiniReview();
    const data = collectLiveMiniReviewData();
    mrLastData = data;
    const totalCount = data.outputs.length + data.subagents.length + data.sources.length;
    if (miniReviewBadge) {
      miniReviewBadge.textContent = totalCount > 99 ? "99+" : String(totalCount);
      miniReviewBadge.hidden = totalCount === 0;
    }

    // 1. 输出内容
    if (mrOutputsBody) {
      if (!data.outputs.length) {
        setMiniReviewMarkup(mrOutputsBody, `<button type="button" class="mr-empty-action" data-mr-create-output>创建输出内容</button>`);
      } else {
        setMiniReviewMarkup(mrOutputsBody, data.outputs.slice(0, 3).map((it, idx) => {
          const thumbSrc = isLocalImageRef(it.path) ? toLocalFileUrl(it.path) : "";
          const iconHtml = thumbSrc
            ? `<img class="mr-item-thumb" src="${escapeHtml(thumbSrc)}" alt="" loading="lazy" />`
            : `<span class="mr-item-ico" aria-hidden="true">${MR_SVG.file}</span>`;
          return `
          <button type="button" class="mr-item" data-mr-output-idx="${idx}" data-artifact-path="${escapeHtml(it.path)}" data-artifact-name="${escapeHtml(it.name)}" title="${escapeHtml(it.path)}（左键打开 · 右键更多方式）">
            ${iconHtml}
            <span class="mr-item-label">${escapeHtml(it.name)}</span>
            ${it.ext ? `<span class="mr-item-tag">${escapeHtml(it.ext)}</span>` : ""}
          </button>`;
        }).join(""));
      }
    }

    // 2. 子智能体
    if (mrSubagentsBody) {
      const running = data.subagents.filter((s) => s.status === "running").length;
      const done = data.subagents.filter((s) => s.status !== "running").length;
      if (mrSubagentsLiveDot) mrSubagentsLiveDot.hidden = running === 0;
      if (!data.subagents.length) {
        const readyBots = state.bots.filter((b) => b.globalCallable);
        if (readyBots.length && state.teamCollabEnabled) {
          setMiniReviewMarkup(mrSubagentsBody, `
            <button type="button" class="mr-subagent-summary-row" data-mr-open-bots title="前往 Bot 工作台管理协作智能体">
              <span class="mr-avatar-row">${readyBots.slice(0, 4).map((b, i) => `<span class="mr-avatar-chip tint-${i % 6}">${escapeHtml(b.meta?.avatar || "🤖")}</span>`).join("")}</span>
              <span class="mr-subagent-count">${readyBots.length} 待命</span>
            </button>`);
        } else {
          setMiniReviewMarkup(mrSubagentsBody, `<button type="button" class="mr-empty-action" data-mr-open-bots>暂无子智能体</button>`);
        }
      } else {
        const statusText = running > 0 ? `${running} 运行中${done ? ` · ${done} 完成` : ""}` : `${done} 完成`;
        setMiniReviewMarkup(mrSubagentsBody, `
          <button type="button" class="mr-subagent-summary-row" data-mr-toggle-subagents aria-expanded="${mrSubagentsExpanded}">
            <span class="mr-avatar-row">
              ${data.subagents.slice(0, 4).map((s, i) => `<span class="mr-avatar-chip tint-${i % 6}${s.status === "running" ? " is-running" : ""}" title="${escapeHtml(s.title)}">${escapeHtml(s.avatar)}</span>`).join("")}
            </span>
            <span class="mr-subagent-count">${escapeHtml(statusText)}</span>
          </button>
          <div class="mr-subagent-expand" ${mrSubagentsExpanded ? "" : "hidden"}>
            ${data.subagents.map((s, idx) => `
              <button type="button" class="mr-subagent-row" data-mr-jump-subagent="${idx}" title="${escapeHtml(s.summary || s.title)}">
                <span class="mr-subagent-row-avatar" aria-hidden="true">${escapeHtml(s.avatar)}</span>
                <span class="mr-subagent-row-name">${escapeHtml(s.title)}</span>
                <span class="mr-subagent-row-state ${s.status === "running" ? "is-running" : s.status === "error" ? "is-error" : ""}">${s.status === "running" ? "运行中" : s.status === "error" ? "失败" : "完成"}</span>
              </button>`).join("")}
          </div>`);
      }
    }

    // 3. 来源
    if (mrSourcesBody) {
      if (!data.sources.length) {
        setMiniReviewMarkup(mrSourcesBody, `<button type="button" class="mr-empty-action" data-mr-add-source>暂无引用来源</button>`);
      } else {
        setMiniReviewMarkup(mrSourcesBody, data.sources.slice(0, 3).map((s, idx) => `
          <button type="button" class="mr-item" data-mr-source-idx="${idx}" ${s.path ? `data-artifact-path="${escapeHtml(s.path)}" data-artifact-name="${escapeHtml(s.label)}"` : ""} title="${escapeHtml(s.url || s.path || s.label)}">
            <span class="mr-item-ico" aria-hidden="true">${s.kind === "github" ? MR_SVG.github : s.kind === "link" ? MR_SVG.link : MR_SVG.file}</span>
            <span class="mr-item-label">${escapeHtml(s.label)}</span>
          </button>`).join(""));
      }
    }
  }

  let mrObservedWidth;
  function applyMiniReviewLayout(fromResize = false) {
    if (!workspaceEl || !miniReviewPanel) return;
    if (fromResize) {
      workspaceEl.classList.add("mr-resizing");
      clearTimeout(mrResizeReleaseTimer);
      mrResizeReleaseTimer = setTimeout(() => workspaceEl.classList.remove("mr-resizing"), 140);
    }
    const inSubview = workspaceEl.classList.contains("in-subview");
    const width = mrObservedWidth || workspaceEl.clientWidth || window.innerWidth;
    const prevCanDock = mrCanDock;
    mrCanDock = width >= MR_DOCK_THRESHOLD;
    mrMode = mrCanDock ? "docked" : "popover";

    if (prevCanDock && !mrCanDock) {
      mrPopoverOpen = false;
    }

    const wasOpen = miniReviewPanel.classList.contains("is-open");
    const hasContent = mrHasPlan || mrLastData.outputs.length > 0 || mrLastData.subagents.length > 0 || mrLastData.sources.length > 0;
    const isOpen = !inSubview && (mrCanDock ? mrDockedPref && (hasContent || mrExplicitlyToggled) : mrPopoverOpen);
    if (isOpen && !wasOpen && mrHasPlan) {
      mrPlanSignature = "";
      syncPlanIntoMiniReview();
    }
    miniReviewPanel.dataset.mode = mrMode;
    miniReviewPanel.classList.toggle("is-open", isOpen);
    miniReviewPanel.setAttribute("aria-hidden", String(!isOpen));
    workspaceEl.classList.toggle("mr-docked-open", isOpen && mrMode === "docked");
    workspaceEl.classList.toggle("mr-plan-transferred", isOpen && mrHasPlan);
    const sheet = $("#plan-list-wrap");
    if (sheet) {
      sheet.inert = isOpen && mrHasPlan;
      if (!sheet.inert) sheet.removeAttribute("data-sink-expanded");
    }
    if (isOpen && mrHasPlan) {
      const planPop = $("#plan-list-popover");
      if (planPop?.classList.contains("open")) {
        sheet?.setAttribute("data-sink-expanded", "");
        planPop.inert = true;
        planPop.classList.remove("open");
        planPop.setAttribute("aria-hidden", "true");
        $("#btn-plan-list")?.setAttribute("aria-expanded", "false");
      }
    }

    if (btnMiniReview) {
      btnMiniReview.setAttribute("aria-expanded", String(isOpen));
      btnMiniReview.setAttribute("aria-pressed", String(isOpen));
      btnMiniReview.title = mrCanDock
        ? (isOpen ? "收起缩略审查面板（当前常驻）" : "展开缩略审查面板（宽窗可常驻）")
        : "缩略审查面板（当前窗口较窄，点击浮层展开）";
    }
  }

  function toggleMiniReview(force) {
    mrExplicitlyToggled = true;
    if (mrCanDock) {
      mrDockedPref = typeof force === "boolean" ? force : !miniReviewPanel.classList.contains("is-open");
      try { localStorage.setItem(MR_PINNED_STORAGE_KEY, String(mrDockedPref)); } catch {}
      hooks.onMiniReviewPrefChange?.(mrDockedPref);
    } else {
      mrPopoverOpen = typeof force === "boolean" ? force : !mrPopoverOpen;
    }
    renderMiniReviewContent();
    applyMiniReviewLayout();
  }

  function openMiniReviewModal() {
    if (!mrModalOverlay || !mrModalBody) return;
    renderMiniReviewContent();
    const { outputs, subagents, sources } = mrLastData;
    mrModalBody.innerHTML = `
      <section class="mr-modal-group">
        <h4><span>输出内容</span><span>${outputs.length}</span></h4>
        <div class="mr-modal-list">
          ${outputs.length ? outputs.map((o, i) => `
            <button type="button" class="mr-modal-row" data-mr-output-idx="${i}" data-artifact-path="${escapeHtml(o.path)}" data-artifact-name="${escapeHtml(o.name)}">
              <span class="mr-item-ico">${MR_SVG.file}</span>
              <span class="mr-modal-row-copy"><strong>${escapeHtml(o.name)}</strong><small>${escapeHtml(o.path)}</small></span>
            </button>`).join("") : `<p class="mr-modal-empty">当前对话尚未产生输出文件。</p>`}
        </div>
      </section>
      <section class="mr-modal-group">
        <h4><span>子智能体</span><span>${subagents.length}</span></h4>
        <div class="mr-modal-list">
          ${subagents.length ? subagents.map((s, i) => `
            <button type="button" class="mr-modal-row" data-mr-jump-subagent="${i}">
              <span class="mr-subagent-row-avatar">${escapeHtml(s.avatar)}</span>
              <span class="mr-modal-row-copy"><strong>${escapeHtml(s.title)}</strong><small>${escapeHtml(s.summary || "已完成协作任务")}</small></span>
              <span class="mr-subagent-row-state ${s.status === "running" ? "is-running" : s.status === "error" ? "is-error" : ""}">${s.status === "running" ? "运行中" : s.status === "error" ? "失败" : "完成"}</span>
            </button>`).join("") : `<p class="mr-modal-empty">当前对话尚未调用子智能体。</p>`}
        </div>
      </section>
      <section class="mr-modal-group">
        <h4><span>来源</span><span>${sources.length}</span></h4>
        <div class="mr-modal-list">
          ${sources.length ? sources.map((s, i) => `
            <button type="button" class="mr-modal-row" data-mr-source-idx="${i}" ${s.path ? `data-artifact-path="${escapeHtml(s.path)}" data-artifact-name="${escapeHtml(s.label)}"` : ""}>
              <span class="mr-item-ico">${s.kind === "github" ? MR_SVG.github : s.kind === "link" ? MR_SVG.link : MR_SVG.file}</span>
              <span class="mr-modal-row-copy"><strong>${escapeHtml(s.label)}</strong><small>${escapeHtml(s.url || s.path || s.meta || "")}</small></span>
            </button>`).join("") : `<p class="mr-modal-empty">当前对话暂无引用来源。</p>`}
        </div>
      </section>`;
    toggleOverlay(mrModalOverlay, true);
    if (!mrCanDock) { mrPopoverOpen = false; applyMiniReviewLayout(); }
  }

  function jumpToLiveCard(card) {
    if (!card || !card.isConnected) return;
    const group = card.closest(".activity-group");
    if (group && !group.classList.contains("expanded")) {
      group.classList.add("expanded");
      group.querySelector(".activity-group-head")?.setAttribute("aria-expanded", "true");
    }
    if (!card.classList.contains("open")) {
      card.classList.add("open");
      card.querySelector(".tool-head")?.setAttribute("aria-expanded", "true");
    }
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.remove("mr-jump-flash");
    void card.offsetWidth;
    card.classList.add("mr-jump-flash");
    setTimeout(() => card.classList.remove("mr-jump-flash"), 1200);
  }

  btnMiniReview?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMiniReview();
  });
  $("#btn-mr-add-output")?.addEventListener("click", () => {
    if (!mrCanDock) { mrPopoverOpen = false; applyMiniReviewLayout(); }
    const mainInput = $("#input");
    if (mainInput) {
      mainInput.value = "请将本轮结论整理并输出一份交付文档：";
      mainInput.dispatchEvent(new Event("input", { bubbles: true }));
      mainInput.focus();
    }
  });
  $("#btn-mr-add-source")?.addEventListener("click", () => {
    if (!mrCanDock) { mrPopoverOpen = false; applyMiniReviewLayout(); }
    $("#btn-attachment")?.click();
  });
  $("#btn-mr-view-all")?.addEventListener("click", openMiniReviewModal);

  async function handleMiniReviewClick(e) {
    const createBtn = e.target.closest("[data-mr-create-output]");
    if (createBtn) { $("#btn-mr-add-output")?.click(); return; }
    const addSrcBtn = e.target.closest("[data-mr-add-source]");
    if (addSrcBtn) { $("#btn-mr-add-source")?.click(); return; }
    const openBotsBtn = e.target.closest("[data-mr-open-bots]");
    if (openBotsBtn) {
      toggleOverlay(mrModalOverlay, false);
      if (!mrCanDock) { mrPopoverOpen = false; applyMiniReviewLayout(); }
      hooks.setWorkspaceView?.("bot");
      return;
    }
    const toggleSubBtn = e.target.closest("[data-mr-toggle-subagents]");
    if (toggleSubBtn) {
      mrSubagentsExpanded = !mrSubagentsExpanded;
      renderMiniReviewContent();
      return;
    }
    const jumpSubBtn = e.target.closest("[data-mr-jump-subagent]");
    if (jumpSubBtn) {
      const item = mrLastData.subagents[Number(jumpSubBtn.dataset.mrJumpSubagent)];
      toggleOverlay(mrModalOverlay, false);
      if (!mrCanDock) { mrPopoverOpen = false; applyMiniReviewLayout(); }
      if (item?.card) jumpToLiveCard(item.card);
      return;
    }
    const outBtn = e.target.closest("[data-mr-output-idx]");
    if (outBtn) {
      const item = mrLastData.outputs[Number(outBtn.dataset.mrOutputIdx)];
      toggleOverlay(mrModalOverlay, false);
      if (!mrCanDock) { mrPopoverOpen = false; applyMiniReviewLayout(); }
      if (item?.path) {
        try { await api.openProjectFile(item.path); }
        catch (err) { showToast(`打开文件失败：${err?.message || err}`); }
      }
      return;
    }
    const srcBtn = e.target.closest("[data-mr-source-idx]");
    if (srcBtn) {
      const item = mrLastData.sources[Number(srcBtn.dataset.mrSourceIdx)];
      toggleOverlay(mrModalOverlay, false);
      if (!mrCanDock) { mrPopoverOpen = false; applyMiniReviewLayout(); }
      if (item?.url) {
        try { await api.openExternalUrl(item.url); }
        catch (err) { showToast(`打开链接失败：${err?.message || err}`); }
      } else if (item?.path) {
        try { await api.openProjectFile(item.path); }
        catch { if (item.card) jumpToLiveCard(item.card); }
      } else if (item?.card) {
        jumpToLiveCard(item.card);
      }
    }
  }

  miniReviewPanel?.addEventListener("click", handleMiniReviewClick);
  mrModalBody?.addEventListener("click", handleMiniReviewClick);
  miniReviewPanel?.addEventListener("contextmenu", (e) => {
    const target = e.target.closest("[data-artifact-path]");
    if (!target) return;
    e.preventDefault();
    openArtifactMenuAt(target, e.clientX, e.clientY);
  });
  mrModalOverlay?.addEventListener("click", (e) => {
    if (e.target.closest("[data-close-mr-modal]")) toggleOverlay(mrModalOverlay, false);
  });

  // 窄窗浮层模式：点击外部自动收回
  document.addEventListener("pointerdown", (e) => {
    if (mrCanDock || !mrPopoverOpen) return;
    if (e.target.closest("#mini-review-panel") || e.target.closest("#btn-mini-review") || e.target.closest("#artifact-context-menu") || e.target.closest("#mini-review-modal-overlay")) return;
    mrPopoverOpen = false;
    applyMiniReviewLayout();
  });

  window.addEventListener("resize", () => applyMiniReviewLayout(true));
  if (workspaceEl && typeof ResizeObserver !== "undefined") {
    const mrResizeObs = new ResizeObserver(() => {
      // Read layout once after resize, never per streamed chat mutation.
      mrObservedWidth = workspaceEl.clientWidth;
      applyMiniReviewLayout(true);
    });
    mrResizeObs.observe(workspaceEl);
  }
  const planWrapObsTarget = $("#plan-list-wrap");
  if (planWrapObsTarget && typeof MutationObserver !== "undefined") {
    const mrPlanObs = new MutationObserver(() => {
      syncPlanIntoMiniReview();
      applyMiniReviewLayout();
    });
    mrPlanObs.observe(planWrapObsTarget, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden"] });
  }
  if (workspaceEl && typeof MutationObserver !== "undefined") {
    let lastInSubview = workspaceEl.classList.contains("in-subview");
    const mrViewObs = new MutationObserver(() => {
      const next = workspaceEl.classList.contains("in-subview");
      if (next !== lastInSubview) {
        lastInSubview = next;
        applyMiniReviewLayout();
      }
    });
    mrViewObs.observe(workspaceEl, { attributes: true, attributeFilter: ["class"] });
  }
  if (chatEl && typeof MutationObserver !== "undefined") {
    let mrSyncTimer = null;
    let mrSyncDeferred = false;
    const MR_RELEVANT_SELECTOR = ".tool-card, .deliverables-tray, .deliverable-card, .reply-media-card, .inline-link, .msg-row, a[href^='http']";
    const isRelevantMutation = (m) => {
      if (m.type === "attributes") return true;
      if (m.type !== "childList") return false;
      for (const nodeList of [m.addedNodes, m.removedNodes]) {
        for (const n of nodeList) {
          if (n.nodeType !== 1) continue;
          if (n.matches?.(MR_RELEVANT_SELECTOR) || n.querySelector?.(MR_RELEVANT_SELECTOR)) return true;
        }
      }
      return false;
    };
    const scheduleMiniReviewSync = () => {
      if (document.hidden || document.documentElement.dataset.windowHidden === "true") {
        mrSyncDeferred = true;
        return;
      }
      if (mrSyncTimer) return;
      mrSyncTimer = setTimeout(() => {
        mrSyncTimer = null;
        if (document.hidden || document.documentElement.dataset.windowHidden === "true") {
          mrSyncDeferred = true;
          return;
        }
        mrSyncDeferred = false;
        renderMiniReviewContent();
        applyMiniReviewLayout();
      }, 320);
    };
    const prevResume = window.__onWindowResumeVisuals;
    window.__onWindowResumeVisuals = () => {
      if (typeof prevResume === "function") prevResume();
      if (mrSyncDeferred) {
        mrSyncDeferred = false;
        scheduleMiniReviewSync();
      }
    };
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && mrSyncDeferred) {
        mrSyncDeferred = false;
        scheduleMiniReviewSync();
      }
    });
    const mrChatObs = new MutationObserver((mutations) => {
      if (!mutations.some(isRelevantMutation)) return;
      scheduleMiniReviewSync();
    });
    mrChatObs.observe(chatEl, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-status"] });
  }

  /* 全局点击/Esc 关闭 */
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#team-collab-wrap, #btn-team-collab")) setTeamCollabPopoverOpen(false);
    if (!e.target.closest("#artifact-context-menu")) closeArtifactMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (mrModalOverlay && !mrModalOverlay.classList.contains("hidden")) { toggleOverlay(mrModalOverlay, false); return; }
    if (!mrCanDock && mrPopoverOpen) { mrPopoverOpen = false; applyMiniReviewLayout(); return; }
    if (botDetailOverlay && !botDetailOverlay.classList.contains("hidden")) { toggleOverlay(botDetailOverlay, false); return; }
    if (botEditorOverlay && !botEditorOverlay.classList.contains("hidden")) { toggleOverlay(botEditorOverlay, false); return; }
    if (botImportOverlay && !botImportOverlay.classList.contains("hidden")) { toggleOverlay(botImportOverlay, false); return; }
    if (botMarketOverlay && !botMarketOverlay.classList.contains("hidden")) { toggleOverlay(botMarketOverlay, false); return; }
    setTeamCollabPopoverOpen(false);
    closeArtifactMenu();
  });

  async function reloadBots() {
    try {
      const [botsData, marketData] = await Promise.all([api.listBots(), api.getBotMarket()]);
      state.bots = Array.isArray(botsData?.bots) ? botsData.bots : [];
      if (typeof botsData?.teamCollabEnabled === "boolean") state.teamCollabEnabled = botsData.teamCollabEnabled;
      state.marketBots = Array.isArray(marketData?.bots) ? marketData.bots : [];
      state.marketSynced = Boolean(marketData?.synced);
    } catch {}
    syncTeamCollabUI();
    renderBotRail();
    await renderBotChatPane(false);
    hooks.onBotsLoaded?.();
    renderMiniReviewContent();
    applyMiniReviewLayout();
  }

  reloadBots();
  requestAnimationFrame(() => {
    renderMiniReviewContent();
    applyMiniReviewLayout();
  });

  function setMiniReviewDefaultPinned(pinned) {
    mrDockedPref = Boolean(pinned);
    try { localStorage.setItem(MR_PINNED_STORAGE_KEY, String(mrDockedPref)); } catch {}
    renderMiniReviewContent();
    applyMiniReviewLayout();
    hooks.onMiniReviewPrefChange?.(mrDockedPref);
  }

  async function setTeamCollabEnabledExternal(enabled) {
    const next = Boolean(enabled);
    state.teamCollabEnabled = next;
    syncTeamCollabUI();
    try { await api.setTeamCollabEnabled(next); } catch {}
    hooks.onTeamCollabChange?.(next);
  }

  return {
    closeTeamMenu: () => setTeamCollabPopoverOpen(false),
    isTeamCollabEnabled: () => Boolean(state.teamCollabEnabled),
    setTeamCollabEnabled: setTeamCollabEnabledExternal,
    getMiniReviewDefaultPinned: () => Boolean(mrDockedPref),
    setMiniReviewDefaultPinned,
    getBotById: (id) => state.bots.find((b) => b.identifier === id) || null,
    refresh: () => reloadBots(),
    onWorkspaceViewChange: (view) => {
      if (view === "bot") reloadBots();
      applyMiniReviewLayout();
    },
    attachDeliverablesTray,
    showToast,
  };
}
