import { createChatImages } from "./chat-images.js";
import { createReplyMediaGallery, extractImagePathsFromTool, isInternalScreenshotTool } from "./reply-media.js";
import { initPurge } from "./purge.js";
import { initSshView } from './ssh-view.js';
import { provisionalTitle, TaskTitle } from "./task-title.js";
import "./plugin-market.js";
import { captureText, flyText } from "./send-flight.js";
import { createQueueUI } from "./message-queue-ui.js";
import { createThemeStudio } from "./theme-studio.js";
import { openTokenActivity } from "./token-activity.js";
import { createAssistantRenderer, createDeltaBuffer } from "./chat-stream.js";
import { createProseRenderer } from "./reply-prose.js";
import { PROVIDER_CATALOG } from './provider-catalog.js';
import { createModelDirectory, formatModelContext, modelContextTitle } from './model-context.js';
import { createModelPicker } from './model-picker.js';
import { createModelSettings } from './model-settings.js';
import { createProviderModelDialog } from './provider-model-dialog.js';
import { countChatTurns, mountHistory } from "./chat-history.js";
import { beginRecovery, clearTaskResources, recoverQueuedDraft, recordQueueTransition } from "./task-recovery.js";
import { bindProjectMenu, combineDraft, initToolDisplay, paintQueue, queueInfo } from "./task-controls.js";
import { openProjectMemory } from "./project-memory-ui.js";
import { updateBotProgress, botSummary, includeBotUsage } from "./turn-metrics.js";
import { createTurnReview } from "./turn-review.js";
import { createReviewPanel } from "./review-panel.js";
import { initializeUpdates } from "./update-page.js";
import {
  createTurnUsage, recordTurnUsage, recordToolCall, summarizeTurnUsage, historyTurnUsage,
  formatTurnMetricsText, formatTurnMetricsDetail, isBlockedToolResult,
} from "./turn-metrics.js";
import { initBotStudio } from "./bot-studio.js";
import { createBrowserApprovalGuard, guestPageIdentity, PAGE_CHANGED } from "./browser-approval.js";

let botStudio = null;
const currentTurnArtifactRefs = new Set();
let currentTurnBinaryImages = [];
let lastFinalizedAiRow = null;

/**
 * 渲染进程 —— 一体式对话窗口（Codex 风格聊天气泡）
 * 用户消息靠右（深色气泡），AI 回复靠左（全宽，含 thinking 折叠块 + 工具卡片）
 */
const $ = (s) => document.querySelector(s);
const appShell = $("#app");
const chatEl = $("#chat");
const placeholderEl = $("#chat-placeholder");
const inputEl = $("#input");
const btnSend = $("#btn-send");
const btnAttachment = $("#btn-attachment");
const btnExecutionMode = $("#btn-execution-mode");
const executionModeMenu = $("#execution-mode-menu");
const executionModeIcon = $("#execution-mode-icon");
const executionModeLabel = $("#execution-mode-label");
const btnPlanPolicy = $("#btn-plan-policy");
const planPolicyMenu = $("#plan-policy-menu");
const planPolicyLabel = $("#plan-policy-label");
const contextCompression = $("#context-compression");
const prismContextPopover = $("#prism-context-popover");

// Size menus against their trigger, not the animated panel's bounding box.
const composerMenus = document.querySelectorAll(".composer :is(.execution-mode-menu, .plan-policy-menu, .team-collab-popover, .project-binding-popover, .composer-menu-popover, .autocomplete-dropdown)");
function fitComposerMenus() {
  const visible = Array.from(composerMenus).filter(menu => menu.getAttribute("aria-hidden") === "false");
  if (!visible.length) return;
  const bounds = $(".workspace-top-actions").getBoundingClientRect();
  for (const menu of visible) {
    const anchor = menu.parentElement.getBoundingClientRect();
    menu.style.setProperty("--menu-width", Math.max(0, bounds.width - 16) + "px");
    const width = Math.min(menu.offsetWidth, bounds.width - 16);
    const left = anchor.left;
    const shift = Math.max(bounds.left + 8, Math.min(left, bounds.right - width - 8)) - left;
    menu.style.setProperty("--menu-shift", shift + "px");
    menu.style.setProperty("--menu-space", Math.max(0, anchor.top - bounds.bottom - 16) + "px");
  }
}
const menuVisibility = new MutationObserver(fitComposerMenus);
composerMenus.forEach(menu => menuVisibility.observe(menu, { attributes: true, attributeFilter: ["aria-hidden"] }));
const menuLayout = new ResizeObserver(fitComposerMenus);
for (const el of document.querySelectorAll("#workspace, .composer, .composer-top-strip")) menuLayout.observe(el);

// Capture before individual menu handlers, including those that stop propagation.
function closeOtherComposerMenus(keep) {
  if (keep !== "context-compression") setPrismContextOpen(false);
  if (keep !== "current-model-btn") setEffortQuickOpen(false);
  if (keep !== "btn-composer-plus") setComposerPlusOpen(false);
  if (keep !== "btn-execution-mode") setExecutionModeMenuOpen(false);
  if (keep !== "btn-plan-policy") setPlanPolicyMenuOpen(false);
  if (keep !== "btn-team-collab") botStudio?.closeTeamMenu();
  if (keep !== "btn-project-binding") closeProjectBindingPopover();
  if (keep !== "btn-plan-list") setPlanListOpen(false);
  if (keep !== "btn-mcp-menu" && keep !== "btn-skill-menu") closeAllComposerPopovers();
  if (keep !== "autocomplete") closeAutocomplete();
  if (keep !== "message-queue") messageUI.collapse();
}
document.addEventListener("click", event => {
  const trigger = event.target.closest(".composer button[aria-expanded], #message-queue .message-queue-header");
  if (!trigger || trigger.closest("[data-action=edit], [data-action=delete]")) return;
  closeOtherComposerMenus(trigger.closest("#message-queue") ? "message-queue" : trigger.id);
}, true);

const contextTurn = document.createElement("section");
contextTurn.className = "context-turn";
contextTurn.hidden = true;
prismContextPopover?.querySelector("#prism-context-details")?.after(contextTurn);

function renderContextTurn() {
  if (contextCompression?.getAttribute("aria-expanded") !== "true") return;
  const metrics = currentTask()?.turnMetrics?.at(-1);
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  contextTurn.replaceChildren();
  contextTurn.hidden = !metrics || ![metrics.tokens, metrics.inputTokens, metrics.outputTokens].some(valid);
  if (contextTurn.hidden) return;
  const header = document.createElement("div");
  const heading = document.createElement("span");
  heading.textContent = metrics.partialUsage ? "最近一轮 · 部分统计" : "最近一轮";
  header.append(heading);
  if (valid(metrics.tokens)) {
    const total = document.createElement("strong");
    total.textContent = metrics.tokens.toLocaleString("en-US") + " tokens";
    total.title = "本轮所有请求的用量，包含缓存和子任务";
    header.append(total);
  }
  const grid = document.createElement("dl");
  function add(label, value, hint) {
    const cell = document.createElement("div");
    const name = document.createElement("dt");
    const number = document.createElement("dd");
    name.textContent = label;
    number.textContent = value;
    cell.title = hint;
    cell.append(name, number);
    grid.append(cell);
  }
  if (valid(metrics.inputTokens)) add("输入", metrics.inputTokens.toLocaleString("en-US"), "输入 Token，不含缓存");
  if (valid(metrics.outputTokens)) add("输出", metrics.outputTokens.toLocaleString("en-US"), "输出 Token，含推理");
  if (Number.isFinite(metrics.firstOutputMs) && metrics.firstOutputMs >= 0)
    add("首输出", formatLatencyMs(metrics.firstOutputMs), "从开始执行到首次输出文字或推理");
  if (!metrics.partialUsage && valid(metrics.outputTokens) && Number.isFinite(metrics.durationMs) && metrics.durationMs > 0) {
    const rate = metrics.outputTokens * 1000 / metrics.durationMs;
    add("平均输出", (rate > 0 && rate < .1 ? "<0.1" : rate.toFixed(1)) + " tok/s",
      "输出 Token ÷ 整轮耗时，含等待和工具执行时间");
  }
  contextTurn.append(header, grid);
}

function setPrismContextOpen(open) {
  contextCompression?.setAttribute("aria-expanded", String(open));
  prismContextPopover?.classList.toggle("hidden", !open);
  if (open) renderContextTurn();
}

contextCompression?.addEventListener("click", () => {
  setPrismContextOpen(contextCompression.getAttribute("aria-expanded") !== "true");
});
$("#btn-prism-compact")?.addEventListener("click", () => {
  setPrismContextOpen(false);
  void compactCurrentConversation();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && contextCompression?.getAttribute("aria-expanded") === "true") {
    if (prismContextPopover?.contains(document.activeElement)) contextCompression.focus();
    setPrismContextOpen(false);
  }
});
const contextProgress = $("#context-progress");
const contextSummary = $("#context-summary");
let quotaTaskId = null;
let pendingQuotaModelRef = null;
let modelSwitchInProgress = false;
const planListWrap = $("#plan-list-wrap");
const btnPlanList = $("#btn-plan-list");
const planListCount = $("#plan-list-count");
const planListPopover = $("#plan-list-popover");
const planListItems = $("#plan-list-items");
const planListStatus = $("#plan-list-status");
const btnChangeReview = $("#btn-change-review");
const changeReviewPanel = $("#change-review-panel");
const workbenchResizer = $("#workbench-resizer");
const terminalView = $("#terminal-view");
const btnWorkbenchBrowser = $("#btn-workbench-browser");
const btnWorkbenchTerminal = $("#btn-workbench-terminal");
const browserTabMenu = $("#browser-tab-menu");
const browserTabList = $("#browser-tab-list");
const terminalTypeMenu = $("#terminal-type-menu");
const terminalOutput = $("#terminal-output");
const terminalCommandForm = $("#terminal-command-form");
const terminalCommandInput = $("#terminal-command");
const terminalCwd = $("#terminal-cwd");
const terminalTypeLabel = $("#terminal-type-label");
const btnStopTerminal = $("#btn-stop-terminal");
const workbenchHelpPopover = $("#workbench-help-popover");
const attachmentListEl = $("#attachment-list");
const tagBarEl = $("#tag-bar");
const imageRow = createAttachmentRow("图片");
const materialRow = createAttachmentRow("插件和资料");
materialRow.content.append(tagBarEl);
const btnNewTask = $("#btn-new-task");
const conversationMenuWrap = $("#conversation-menu-wrap");
const btnConversationMenu = $("#btn-conversation-menu");
const conversationMenuPopover = $("#conversation-menu-popover");
const btnWindowMinimize = $("#btn-window-minimize");
const btnWindowMaximize = $("#btn-window-maximize");
const btnWindowClose = $("#btn-window-close");
const titlebarMenuButtons = document.querySelectorAll("[data-window-menu]");
const displayZoomSelect = $("#display-zoom-select");
const displayZoomDisplay = $("#display-zoom-display");
const appVersionDisplay = $("#app-version");
const appVersionChannel = $("#app-version-channel");
let displayZoomLayoutFrame = null;
let refreshUpdates;
const statusDot = document.querySelector(".status-dot"); // 已移除，可能为 null
const statusText = $("#status-text");                    // 已移除，可能为 null

/* ---------------- 状态 ---------------- */
let sessionReady = false;
let isStreaming = false;
let isSwitchingTask = false;
const streamingTaskIds = new Set();
const queuedTasks = new Map();
const taskQueue = $("#task-queue");
initToolDisplay(document.documentElement, $("#tool-display"));
let followLiveOutput = true;
let mermaidDiagramEnabled = true;
let mermaidSettingsNeedSessionRefresh = false;
let cuaEnabled = true;
let cuaMarqueeEnabled = true;
let cuaSettingsNeedSessionRefresh = false;
/** 已发起但尚未收到 agent_start 的任务 */
const streamPendingTaskIds = new Set();
const stoppingTaskIds = new Set();
const taskDrafts = new Map();
const retryDrafts = new Map();
let renderedChatTaskId = null;
let pendingAttachments = [];
// 当前 AI 消息块（流式累积）
let currentAiRow = null;
let currentAiTextEl = null;
let currentAiText = "";
let pendingAgentStartRow = null;
let currentThinkingBody = null;
let currentAiHasContent = false;
let activeReadBatch = null;
const readToolEntries = new Map();
// 本地任务索引只保存导航元数据；消息内容由 Pi 的持久化会话文件保存。
const TASK_INDEX_STORAGE_KEY = "pi_task_index_v1";
const LEGACY_TASK_INDEX_STORAGE_KEYS = ["task_index_v1"];
const COLOR_THEME_STORAGE_KEY = "pi_color_theme";
const PRISM_APPEARANCE_STORAGE_KEY = "pi_prism_appearance";
const THINKING_LEVEL_STORAGE_KEY = "pi_thinking_level";
const BROWSER_OPEN_LOCATION_STORAGE_KEY = "pi_browser_open_location";
const WORKBENCH_WIDTH_STORAGE_KEY = "pi_workbench_width";
const BROWSER_TABS_STORAGE_KEY = "pi_workbench_browser_tabs_v1";
const THINKING_LEVEL_LABELS = {
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
};
const THEME_ICON_SOURCES = {
  light: {
    brand: "assets/logo-light.svg",
    task: "assets/icons/task-list.png",
    folder: "assets/icons/folder.png",
    attachment: "assets/icons/attachment.png",
    toggle: "assets/icons/sun.png",
  },
  dark: {
    brand: "assets/logo-dark.svg",
    task: "assets/icons/dark/task-list.png",
    folder: "assets/icons/dark/folder.png",
    attachment: "assets/icons/dark/attachment.png",
    toggle: "assets/icons/dark/moon.png",
  },
};
let colorTheme = "light";
let tasks = [];
let projects = [];
let activeTaskId = null;
let renameGesture = null;
const resumableTasks = new Set();
const workStage = new Map();
let executionMode = "ask";
let planPolicy = "smart";
const toolApprovalsByTask = new Map();
let compactionJustCompleted = false;
const activeTurnMetrics = new Map();
import { createTaskNotifications } from "./task-notifications.js";
const taskSignals = new Map();
let currentContextTokens = null;
// Keep transient retry and error notices scoped to the task that produced them.
// The main process can report the same failure through the event stream, state
// snapshot, and IPC rejection, so the renderer must merge those reports.
const errorNoticeByKey = new Map();
const retryNoticeByTask = new Map();
const ERROR_DEDUPE_WINDOW_MS = 8000;

const BLOCKING_OVERLAY_SELECTOR = [
  "#conversation-tool-overlay:not(.hidden)",
  "#archive-overlay:not(.hidden)",
  "#settings-overlay:not(.hidden)",
  "#integration-import-overlay:not(.hidden)",
  "#provider-model-config-modal:not(.hidden)",
  '#model-picker[aria-hidden="false"]',
  "#tool-approval-overlay:not(.hidden)",
  ".ui-modal-overlay:not(.hidden)",
  "dialog[open]",
].join(",");

function hasBlockingOverlay() {
  return Boolean(document.querySelector(BLOCKING_OVERLAY_SELECTOR));
}

function focusComposerWhenAvailable() {
  window.requestAnimationFrame(() => {
    if (document.visibilityState === "visible" && !hasBlockingOverlay()) {
      inputEl?.focus({ preventScroll: true });
    }
  });
}

function clearStartupInteractionBlockers() {
  document.querySelectorAll(
    "#conversation-tool-overlay, #archive-overlay, #settings-overlay, #integration-import-overlay, #provider-model-config-modal, #tool-approval-overlay"
  ).forEach((overlay) => {
    overlay.classList.add("hidden");
    overlay.setAttribute("aria-hidden", "true");
  });
  const modelPicker = $("#model-picker");
  modelPicker?.classList.remove("open");
  modelPicker?.classList.add("hidden");
  modelPicker?.setAttribute("aria-hidden", "true");
  changeReviewPanel?.classList.remove("open");
  changeReviewPanel?.setAttribute("aria-hidden", "true");
  appShell?.classList.remove("workbench-open");
}

window.addEventListener("focus", focusComposerWhenAvailable);
inputEl?.addEventListener("pointerup", () => window.setTimeout(focusComposerWhenAvailable, 0));

const EXECUTION_MODE_LABELS = {
  "read-only": "只读",
  ask: "每次确认",
  auto: "自动执行",
};
const PLAN_POLICY_LABELS = {
  explicit: "仅明确规划",
  smart: "智能规划",
  always: "总是规划",
};

/* ---------------- 工具 ---------------- */
let _restoring = false;
const CHAT_BOTTOM_THRESHOLD = 72;
const btnChatScrollBottom = $("#btn-chat-scroll-bottom");
let lastChatScrollTop = 0;
let lastChatScrollHeight = 0;
let userScrollIntentAt = 0;
let bottomSettleFrame = 0;
let bottomSettleTimer = 0;

function isNearChatBottom() {
  return chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight <= CHAT_BOTTOM_THRESHOLD;
}

function updateScrollBottomButton() {
  if (!btnChatScrollBottom) return;
  const dist = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight;
  btnChatScrollBottom.hidden = followLiveOutput || dist <= 160;
}

function pinChatBottomNow() {
  chatEl.scrollTop = chatEl.scrollHeight;
  lastChatScrollTop = chatEl.scrollTop;
  lastChatScrollHeight = chatEl.scrollHeight;
  updateScrollBottomButton();
}

function scheduleBottomSettle() {
  if (_restoring || !followLiveOutput) return;
  if (!bottomSettleFrame) {
    bottomSettleFrame = requestAnimationFrame(() => {
      bottomSettleFrame = requestAnimationFrame(() => {
        bottomSettleFrame = 0;
        if (!_restoring && followLiveOutput) pinChatBottomNow();
      });
    });
  }
  window.clearTimeout(bottomSettleTimer);
  bottomSettleTimer = window.setTimeout(() => {
    bottomSettleTimer = 0;
    if (!_restoring && followLiveOutput && chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight > 2) {
      pinChatBottomNow();
    }
  }, 180);
}

function scrollToBottom({ force = false } = {}) {
  if (_restoring) return;
  if (force) followLiveOutput = true;
  if (!followLiveOutput) {
    updateScrollBottomButton();
    return;
  }
  pinChatBottomNow();
  scheduleBottomSettle();
}

let toolScrollFrame = 0;
function scheduleToolScroll() {
  if (_restoring || !followLiveOutput || toolScrollFrame) return;
  const owner = renderedChatTaskId;
  toolScrollFrame = requestAnimationFrame(() => {
    toolScrollFrame = 0;
    if (owner === renderedChatTaskId && followLiveOutput) scrollToBottom();
  });
}

function markUserScrollIntent() {
  userScrollIntentAt = Date.now();
}

chatEl.addEventListener("wheel", (event) => {
  if (event.deltaY < 0) markUserScrollIntent();
  else if (isNearChatBottom()) followLiveOutput = true;
  else markUserScrollIntent();
}, { passive: true });
chatEl.addEventListener("touchstart", markUserScrollIntent, { passive: true });
chatEl.addEventListener("touchmove", markUserScrollIntent, { passive: true });
chatEl.addEventListener("pointerdown", markUserScrollIntent, { passive: true });
chatEl.addEventListener("keydown", (event) => {
  if (["ArrowUp", "PageUp", "Home"].includes(event.key)) markUserScrollIntent();
}, { passive: true });

chatEl.addEventListener("scroll", () => {
  if (_restoring) return;
  const curTop = chatEl.scrollTop;
  const curHeight = chatEl.scrollHeight;
  if (isNearChatBottom()) {
    followLiveOutput = true;
  } else {
    const userScrolledUp = curTop < lastChatScrollTop - 2 && curHeight >= lastChatScrollHeight - 2;
    const withinUserGesture = Date.now() - userScrollIntentAt < 450;
    if (userScrolledUp || withinUserGesture) {
      followLiveOutput = false;
    }
  }
  lastChatScrollTop = curTop;
  lastChatScrollHeight = curHeight;
  updateScrollBottomButton();
}, { passive: true });

btnChatScrollBottom?.addEventListener("click", () => {
  scrollToBottom({ force: true });
});

const chatFollowObserver = new MutationObserver(() => {
  if (_restoring || !followLiveOutput) return;
  if (chatEl.scrollHeight !== lastChatScrollHeight || chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight > 2) {
    scheduleBottomSettle();
  }
});
chatFollowObserver.observe(chatEl, { childList: true, subtree: true });

if (typeof ResizeObserver === "function") {
  const chatResizeObserver = new ResizeObserver(() => {
    if (_restoring || !followLiveOutput) {
      updateScrollBottomButton();
      return;
    }
    scheduleBottomSettle();
  });
  chatResizeObserver.observe(chatEl);
}
// The sheet adds scrollable end space without resizing the transcript viewport.
// Keep live output visible, but leave readers of earlier messages in place.
const sheetVisibility = new MutationObserver(() => scrollToBottom());
sheetVisibility.observe($("#composer-sheets"), { attributeFilter: ["class"] });
sheetVisibility.observe($("#message-queue"), { attributeFilter: ["hidden"] });
function hidePlaceholder() {
  // 同时隐藏当前 DOM 中的占位区（兼容缓存恢复后引用失效的情况）
  if (placeholderEl) placeholderEl.style.display = "none";
  const live = document.querySelector("#chat-placeholder");
  if (live) live.style.display = "none";
}
function escape(s) { return s; }

function themeIconSource(name) {
  return THEME_ICON_SOURCES[colorTheme][name];
}

function applyColorTheme(theme, persist = true) {
  colorTheme = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = colorTheme;
  document.querySelectorAll("[data-theme-icon]").forEach((icon) => {
    icon.src = themeIconSource(icon.dataset.themeIcon);
  });
  if (persist) localStorage.setItem(COLOR_THEME_STORAGE_KEY, colorTheme);
}

const prismPalettes = { obsidian: "dark", charcoal: "dark", crystal: "light", alabaster: "light" };
const prismValues = {
  background: ["dynamic", "solid", "custom"],
  palette: Object.keys(prismPalettes),
  accent: ["prism", "cobalt", "iris", "amber", "mono"],
  motion: ["off", "subtle", "standard", "ultra"],
  motionSpeed: ["1", "0.5", "0.2"],
};
let prismAppearance = null;
let solidPalette;
let studio;
const SOLID_PALETTE_KEY = "pi_solid_palette";

function updatePrismAppearance(patch, persist = true) {
  const root = document.documentElement;
  if (persist && patch.palette && prismAppearance.background === "solid") {
    solidPalette = patch.palette;
    localStorage.setItem(SOLID_PALETTE_KEY, solidPalette);
    patch = {};
  }
  prismAppearance = { ...prismAppearance, ...patch };
  const { background } = prismAppearance;
  const dynamic = background === "dynamic";
  const custom = background === "custom";
  const palette = dynamic ? prismAppearance.palette : custom ? studio.palette() : solidPalette;
  const active = dynamic ? prismAppearance : {
    background, palette, accent: "mono", motion: "standard", motionSpeed: "1", ambient: 0, scrim: 0,
  };
  Object.assign(root.dataset, active);
  if (root.dataset.theme !== prismPalettes[palette] || !persist) applyColorTheme(prismPalettes[palette], persist);
  $("#prism-options").hidden = !dynamic;
  $("#theme-palette").hidden = custom;
  $("#theme-studio").hidden = !custom;
  studio.activate(custom);
  if (persist && patch.background && custom) {
    $("#theme-studio").scrollIntoView({ block: "nearest" });
  }
  document.querySelectorAll("[data-prism-setting]").forEach((button) => {
    button.setAttribute("aria-pressed", String(active[button.dataset.prismSetting] === button.dataset.prismValue));
  });
  document.querySelectorAll("[data-prism-range]").forEach((input) => {
    const percent = Math.round(prismAppearance[input.dataset.prismRange] * 100);
    input.value = percent;
    document.getElementById(input.id + "-value").textContent = percent + "%";
  });
  if (persist) localStorage.setItem(PRISM_APPEARANCE_STORAGE_KEY, JSON.stringify(prismAppearance));
}

function initializeColorTheme() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(PRISM_APPEARANCE_STORAGE_KEY)) || {}; } catch {}
  const defaultPalette = localStorage.getItem(COLOR_THEME_STORAGE_KEY) === "dark" ? "obsidian" : "crystal";
  const initial = { palette: defaultPalette, background: "dynamic", accent: "prism", motion: "standard", motionSpeed: "1", ambient: 1, scrim: 0.28 };
  Object.entries(prismValues).forEach(([key, values]) => {
    if (values.includes(saved[key])) initial[key] = saved[key];
  });
  for (const key of ["ambient", "scrim"]) {
    if (Number.isFinite(saved[key])) initial[key] = Math.max(0, Math.min(1, saved[key]));
  }
  const savedSolid = localStorage.getItem(SOLID_PALETTE_KEY);
  solidPalette = prismValues.palette.includes(savedSolid) ? savedSolid : initial.palette;
  if (!prismValues.palette.includes(savedSolid)) localStorage.setItem(SOLID_PALETTE_KEY, solidPalette);
  studio = createThemeStudio($("#theme-studio"), () => updatePrismAppearance({}), prismPalettes[solidPalette]);
  updatePrismAppearance(initial, false);

  document.querySelectorAll("[data-prism-setting]").forEach((button) => {
    button.addEventListener("click", () => updatePrismAppearance({ [button.dataset.prismSetting]: button.dataset.prismValue }));
  });
  document.querySelectorAll("[data-prism-range]").forEach((input) => {
    input.addEventListener("input", () => updatePrismAppearance({ [input.dataset.prismRange]: Number(input.value) / 100 }));
  });
  const preloadIcons = () => {
    Object.values(THEME_ICON_SOURCES).forEach((themeIcons) => {
      Object.values(themeIcons).forEach((src) => {
        const image = new Image();
        image.src = src;
      });
    });
  };
  if ("requestIdleCallback" in window) window.requestIdleCallback(preloadIcons, { timeout: 1200 });
  else window.setTimeout(preloadIcons, 200);
}

function setWindowMaximizedState(isMaximized) {
  btnWindowMaximize?.classList.toggle("is-maximized", isMaximized);
  const label = isMaximized ? "还原窗口" : "最大化";
  btnWindowMaximize?.setAttribute("title", label);
  btnWindowMaximize?.setAttribute("aria-label", label);
}

async function initializeCloseToTray() {
  const row = $("#close-to-tray-row");
  const toggle = $("#toggle-close-to-tray");
  if (!row || !toggle || !window.piAgent?.getCloseToTray || !window.piAgent?.setCloseToTray) return;
  let enabled;
  const paint = () => {
    toggle.classList.toggle("is-enabled", enabled);
    toggle.setAttribute("aria-checked", String(enabled));
    const label = enabled ? "关闭窗口并在后台运行" : "关闭";
    btnWindowClose?.setAttribute("title", label);
    btnWindowClose?.setAttribute("aria-label", label);
  };
  try {
    enabled = await window.piAgent.getCloseToTray();
    if (typeof enabled !== "boolean") return;
    paint();
    row.hidden = false;
    row.style.removeProperty("display");
  } catch { return; }
  toggle.addEventListener("click", async () => {
    toggle.disabled = true;
    try {
      const saved = await window.piAgent.setCloseToTray(!enabled);
      if (typeof saved === "boolean") enabled = saved;
      paint();
    } catch {
      showToast("无法保存后台运行设置，已保留原选项。");
    } finally {
      toggle.disabled = false;
    }
  });
}
initializeCloseToTray();

async function initializeWindowControls() {
  if (!window.piAgent?.minimizeWindow) return;
  btnWindowMinimize?.addEventListener("click", () => window.piAgent.minimizeWindow());
  btnWindowMaximize?.addEventListener("click", async () => {
    setWindowMaximizedState(await window.piAgent.toggleMaximizeWindow());
  });
  btnWindowClose?.addEventListener("click", () => window.piAgent.closeWindow());
  window.piAgent.onWindowMaximizedChange(setWindowMaximizedState);
  setWindowMaximizedState(await window.piAgent.isWindowMaximized());
}

function renderDisplayZoom(info) {
  if (!info) return;
  if (displayZoomSelect) displayZoomSelect.value = String(info.zoom);
  if (displayZoomDisplay) displayZoomDisplay.textContent = info.label || "当前显示器";
  if (info.changed) stabilizeLayoutAfterDisplayZoom();
}

function stabilizeLayoutAfterDisplayZoom() {
  if (displayZoomLayoutFrame !== null) window.cancelAnimationFrame(displayZoomLayoutFrame);
  const shouldKeepChatAtBottom = followLiveOutput;
  displayZoomLayoutFrame = window.requestAnimationFrame(() => {
    displayZoomLayoutFrame = window.requestAnimationFrame(() => {
      displayZoomLayoutFrame = null;
      autoResize();
      setWorkbenchWidth(currentWorkbenchWidth());
      if (shouldKeepChatAtBottom) {
        chatEl.scrollTop = chatEl.scrollHeight;
        followLiveOutput = true;
      }
    });
  });
}

async function refreshDisplayZoom() {
  if (!window.piAgent?.getDisplayZoom) return;
  try {
    renderDisplayZoom(await window.piAgent.getDisplayZoom());
  } catch (error) {
    console.warn("Unable to get display zoom:", error);
  }
}

window.piAgent?.getAppVersion?.().then(info => {
  if (info?.channel !== "正式版") return;
  const logo = document.querySelector(".titlebar-logo");
  document.title = logo.title = "苹果Pi（正式版）";
  const label = document.createElement("span");
  label.style.cssText = "margin-left:7px;font-size:12px;font-weight:600;color:var(--nav-text,var(--text));white-space:nowrap";
  label.textContent = document.title;
  logo.append(label);
}).catch(error => console.warn("Unable to get release channel:", error));

async function refreshAppVersion() {
  if (!window.piAgent?.getAppVersion || !appVersionDisplay) return;
  try {
    const info = await window.piAgent.getAppVersion();
    appVersionDisplay.textContent = `v${info?.version || "—"}`;
    if (appVersionChannel) appVersionChannel.textContent = info?.channel || "";
  } catch (error) {
    appVersionDisplay.textContent = "—";
    if (appVersionChannel) appVersionChannel.textContent = "无法读取版本信息";
    console.warn("Unable to get app version:", error);
  }
}

function initializeDisplayZoom() {
  if (!displayZoomSelect || !window.piAgent?.getDisplayZoom) return;
  displayZoomSelect.addEventListener("change", async () => {
    try {
      renderDisplayZoom(await window.piAgent.setDisplayZoom(Number(displayZoomSelect.value)));
    } catch (error) {
      addError(`更新界面缩放失败：${error?.message ?? error}`);
      await refreshDisplayZoom();
    }
  });
  window.piAgent.onDisplayZoomChange?.(renderDisplayZoom);
  refreshDisplayZoom();
}

function initializeTitlebarMenus() {
  if (!window.piAgent?.openWindowMenu) return;
  titlebarMenuButtons.forEach((button) => {
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("click", async () => {
      if (button.getAttribute("aria-expanded") === "true") return;
      const rect = button.getBoundingClientRect();
      button.setAttribute("aria-expanded", "true");
      try {
        await window.piAgent.openWindowMenu(button.dataset.windowMenu, { x: rect.left, y: rect.bottom });
      } finally {
        button.setAttribute("aria-expanded", "false");
      }
    });
  });
  window.piAgent.onWindowMenuAction((action) => {
    if (action === "new-task") btnNewTask.click();
  });
}

function setConversationMenuOpen(isOpen) {
  if (!btnConversationMenu || !conversationMenuPopover) return;
  btnConversationMenu.setAttribute("aria-expanded", String(isOpen));
  conversationMenuPopover.classList.toggle("open", isOpen);
  conversationMenuPopover.setAttribute("aria-hidden", String(!isOpen));
}

btnConversationMenu?.addEventListener("click", (event) => {
  event.stopPropagation();
  setConversationMenuOpen(btnConversationMenu.getAttribute("aria-expanded") !== "true");
});

const conversationToolOverlay = $("#conversation-tool-overlay");
const conversationToolTitle = $("#conversation-tool-title");
const conversationToolBody = $("#conversation-tool-body");
const archiveOverlay = $("#archive-overlay");
const archiveList = $("#archive-list");

function openConversationTool(title, content) {
  if (!conversationToolOverlay || !conversationToolTitle || !conversationToolBody) return;
  conversationToolTitle.textContent = title;
  conversationToolBody.innerHTML = content;
  conversationToolOverlay.classList.remove("hidden");
  conversationToolOverlay.setAttribute("aria-hidden", "false");
}

function closeConversationTool() {
  conversationToolOverlay?.classList.add("hidden");
  conversationToolOverlay?.setAttribute("aria-hidden", "true");
}

async function createConversationBranch() {
  const source = currentTask();
  if (!source?.sessionFile) {
    addError("当前对话尚未生成可分支的会话记录。");
    return;
  }
  if (isStreaming) {
    addError("请先停止当前回复，再创建分支对话。");
    return;
  }
  const branch = {
    id: newId("task"),
    title: `${source.title || "对话"}（分支）`,
    projectId: source.projectId || null,
    sessionFile: null,
    forkSourceSessionFile: source.sessionFile,
    status: "idle",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    branchOfTaskId: source.id,
  };
  await switchTask(branch, true, true);
  if (!branch.sessionFile) return;
  delete branch.forkSourceSessionFile;
  tasks.unshift(branch);
  await saveTaskIndex();
  openTasksPanel();
}

function openConversationSearch() {
  openConversationTool("搜索当前对话", `
    <input id="conversation-search-input" class="conversation-search-input" type="search" autocomplete="off" placeholder="输入关键词搜索消息、代码或工具调用" aria-label="搜索当前对话" />
    <div id="conversation-search-results" class="conversation-search-results"><p>输入至少一个字符后显示结果。</p></div>`);
  const input = $("#conversation-search-input");
  const results = $("#conversation-search-results");
  const render = () => {
    const keyword = input.value.trim().toLowerCase();
    if (!keyword) { results.innerHTML = "<p>输入至少一个字符后显示结果。</p>"; return; }
    const rows = [...chatEl.querySelectorAll(".msg-row")];
    const matches = rows.filter((row) => row.textContent.toLowerCase().includes(keyword)).slice(0, 30);
    results.innerHTML = matches.length
      ? matches.map((row, index) => `<button type="button" class="conversation-search-result" data-search-result="${index}"><small>${row.classList.contains("user") ? "用户消息" : "助手消息"}</small><span>${escapeHtml(row.textContent.trim().replace(/\s+/g, " ").slice(0, 160))}</span></button>`).join("")
      : "<p>没有找到匹配内容。</p>";
    results.querySelectorAll("[data-search-result]").forEach((button) => button.addEventListener("click", () => {
      const row = matches[Number(button.dataset.searchResult)];
      if (!row) return;
      closeConversationTool();
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      row.classList.add("conversation-search-hit");
      setTimeout(() => row.classList.remove("conversation-search-hit"), 1200);
    }));
  };
  input.addEventListener("input", render);
  input.focus();
}

function openConversationExport() {
  openConversationTool("导出对话", `<p>导出会保留消息、代码块、工具调用和 Mermaid 源码。附件仅保留原始文件引用，不复制附件文件。</p><div class="conversation-tool-actions"><button type="button" data-export-format="json">导出 JSON</button><button type="button" class="primary" data-export-format="markdown">导出 Markdown</button></div>`);
  conversationToolBody.querySelectorAll("[data-export-format]").forEach((button) => button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const result = await window.piAgent.exportConversation(button.dataset.exportFormat, currentTask()?.title || "Pi 对话");
      if (result?.ok) closeConversationTool();
    } catch (error) {
      addError(`导出对话失败：${error?.message ?? error}`);
    } finally { button.disabled = false; }
  }));
}

function openConversationCopy() {
  openConversationTool("复制对话", `<p>选择复制范围。复制内容为纯文本，便于粘贴到文档、邮件或其他工具。</p><div class="conversation-tool-actions"><button type="button" data-copy-scope="assistant">仅复制助手回复</button><button type="button" class="primary" data-copy-scope="all">复制全部对话</button></div>`);
  conversationToolBody.querySelectorAll("[data-copy-scope]").forEach((button) => button.addEventListener("click", async () => {
    try {
      await window.piAgent.copyConversation(button.dataset.copyScope);
      button.textContent = "已复制";
      setTimeout(closeConversationTool, 420);
    } catch (error) { addError(`复制对话失败：${error?.message ?? error}`); }
  }));
}

async function buildConversationSummary() {
  const history = await window.piAgent.getHistory();
  const task = currentTask();
  const userRequests = history.filter((entry) => entry.role === "user").map((entry) => entry.text.trim()).filter(Boolean);
  const assistantMessages = history.filter((entry) => entry.role === "assistant").map((entry) => entry.text.trim()).filter(Boolean);
  const project = projectForTask(task);
  return [
    `目标：${userRequests.at(-1) || task?.title || "未命名对话"}`,
    project ? `项目：${project.name}` : "项目：未绑定项目",
    `进展：共 ${userRequests.length} 条用户消息、${assistantMessages.length} 条助手回复。`,
    userRequests.length > 1 ? `关键请求：\n${userRequests.slice(-4).map((text) => `- ${text.slice(0, 180)}`).join("\n")}` : "待办：补充下一步需求。",
  ].join("\n\n");
}

async function openConversationSummary() {
  const task = currentTask();
  if (!task) return;
  const draft = task.summary || await buildConversationSummary();
  openConversationTool("对话摘要", `<p>摘要保存在当前任务中，可在新对话或交接时直接复制使用。</p><textarea id="conversation-summary-input" class="conversation-summary-input" aria-label="对话摘要"></textarea><div class="conversation-tool-actions"><button type="button" data-summary-action="refresh">自动提取</button><button type="button" class="primary" data-summary-action="save">保存摘要</button></div>`);
  const input = $("#conversation-summary-input");
  input.value = draft;
  conversationToolBody.querySelector("[data-summary-action='refresh']")?.addEventListener("click", async (event) => {
    event.currentTarget.disabled = true;
    try { input.value = await buildConversationSummary(); } finally { event.currentTarget.disabled = false; }
  });
  conversationToolBody.querySelector("[data-summary-action='save']")?.addEventListener("click", () => {
    task.summary = input.value.trim();
    saveTaskIndex();
    closeConversationTool();
  });
}

async function openConversationInfo() {
  try {
    const info = await window.piAgent.getConversationInfo();
    const usage = info.contextUsage;
    const latencySamples = (currentTask()?.turnMetrics || [])
      .map((metrics) => Number(metrics?.firstOutputMs))
      .filter((value) => Number.isFinite(value) && value >= 0)
      .sort((left, right) => left - right);
    const percentile = (fraction) => {
      if (!latencySamples.length) return null;
      return latencySamples[Math.min(latencySamples.length - 1, Math.ceil(latencySamples.length * fraction) - 1)];
    };
    const p50 = percentile(0.5);
    const p95 = percentile(0.95);
    const rows = [
      ["任务", currentTask()?.title || "未命名对话"],
      ["项目", projectForTask(currentTask())?.name || "未绑定项目"],
      ["模型", info.model || "未选择"],
      ["推理强度", info.thinkingLevel || "关闭"],
      ["消息数", String(info.messageCount || 0)],
      ["上下文", usage?.contextWindow ? `${Number(usage.tokens || 0).toLocaleString()} / ${modelContextTitle({ ...directory.context(currentModelRef), ...usage })}` : "尚无统计"],
      ["软整理阈值", usage?.softBudget ? `${Number(usage.softBudget).toLocaleString()} Tokens` : "尚无统计"],
      ["首输出 P50 / P95", p50 === null ? "等待性能样本" : `${formatTurnLatency(p50)} / ${formatTurnLatency(p95)}`],
      ["工具范围", info.toolScope ? `${info.toolScope.activeToolCount || 0} 个工具 · ${info.toolScope.activeMcpServerCount || 0} 个 MCP` : "尚无统计"],
      ["会话文件", info.sessionFile || "尚未创建"],
      ["工作目录", info.cwd || "默认目录"],
    ];
    openConversationTool("会话信息", `<dl class="conversation-info-grid">${rows.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join("")}</dl>`);
  } catch (error) { addError(`读取会话信息失败：${error?.message ?? error}`); }
}

const ENVIRONMENT_GROUPS = [
  { id: "bundled", title: "应用内置", description: "随安装包提供，无需额外安装" },
  { id: "system", title: "系统必需", description: "保证桌面端基础能力可用" },
  { id: "optional", title: "可选工具", description: "按 Git 审查、脚本或本地模型功能按需安装" },
];

function environmentStateLabel(entry) {
  if (entry.state === "ready") return "已就绪";
  if (entry.state === "not-running") return "未运行";
  return entry.required ? "需要安装" : "未安装";
}

function renderEnvironmentReport(report) {
  const entries = Array.isArray(report?.entries) ? report.entries : [];
  const summary = report?.allRequiredReady
    ? `核心环境已就绪（${report.requiredReady}/${report.requiredTotal}）`
    : `核心环境待处理（${report?.requiredReady ?? 0}/${report?.requiredTotal ?? 0}）`;
  const groups = ENVIRONMENT_GROUPS.map((group) => {
    const groupEntries = entries.filter((entry) => entry.group === group.id);
    if (!groupEntries.length) return "";
    return `<section class="environment-group"><div class="environment-group-head"><div><h4>${group.title}</h4><p>${group.description}</p></div></div><div class="environment-list">${groupEntries.map((entry) => `<article class="environment-row state-${escapeHtml(entry.state || "missing")}"><span class="environment-indicator" aria-hidden="true"></span><div class="environment-info"><strong>${escapeHtml(entry.name)}</strong><small>${escapeHtml(entry.detail || "暂无状态信息")}</small></div><span class="environment-state">${environmentStateLabel(entry)}</span></article>`).join("")}</div></section>`;
  }).join("");
  return `<div class="environment-report"><div class="environment-summary ${report?.allRequiredReady ? "ready" : "attention"}"><div><strong>${summary}</strong><small>检测时间：${new Date(report?.checkedAt || Date.now()).toLocaleTimeString()}</small></div><button type="button" class="environment-refresh" data-action="refresh-environment">重新检测</button></div>${groups}</div>`;
}

async function openEnvironmentStatus() {
  openConversationTool("运行环境", '<div class="environment-loading">正在检测本机运行环境…</div>');
  const render = async () => {
    const refresh = conversationToolBody?.querySelector("[data-action='refresh-environment']");
    if (refresh) refresh.disabled = true;
    try {
      const report = await window.piAgent.getEnvironmentStatus();
      if (conversationToolOverlay?.classList.contains("hidden") || conversationToolTitle?.textContent !== "运行环境") return;
      conversationToolBody.innerHTML = renderEnvironmentReport(report);
      conversationToolBody.querySelector("[data-action='refresh-environment']")?.addEventListener("click", render);
    } catch (error) {
      if (!conversationToolOverlay?.classList.contains("hidden") && conversationToolTitle?.textContent === "运行环境") {
        conversationToolBody.innerHTML = `<div class="environment-loading is-error">环境检测失败：${escapeHtml(error?.message ?? error)}</div>`;
      }
    } finally {
      if (refresh) refresh.disabled = false;
    }
  };
  await render();
}

async function compactCurrentConversation() {
  if (isStreaming) { addError("请等待当前回复结束后再压缩上下文。"); return; }
  try {
    await window.piAgent.compactConversation();
  } catch (error) { addError(`压缩上下文失败：${error?.message ?? error}`); }
}

document.querySelectorAll("[data-action^='conversation-']").forEach((button) => button.addEventListener("click", async () => {
  const action = button.dataset.action;
  setConversationMenuOpen(false);
  if (action === "conversation-new") await createTask();
  if (action === "conversation-search") openConversationSearch();
  if (action === "conversation-export") openConversationExport();
  if (action === "conversation-fork") createConversationBranch();
  if (action === "conversation-compact") await compactCurrentConversation();
  if (action === "conversation-summary") await openConversationSummary();
  if (action === "conversation-copy") openConversationCopy();
  if (action === "conversation-archive") await archiveTask(currentTask());
  if (action === "conversation-info") await openConversationInfo();
}));

$("#btn-close-conversation-tool")?.addEventListener("click", closeConversationTool);
conversationToolOverlay?.querySelector(".conversation-tool-backdrop")?.addEventListener("click", closeConversationTool);

document.addEventListener("pointerdown", (event) => {
  if (conversationMenuWrap && !conversationMenuWrap.contains(event.target)) setConversationMenuOpen(false);
});

/* ---------------- 消息 DOM ---------------- */
const UI_SVG_FOLDER = `<svg viewBox="0 0 18 18" fill="none"><path d="M2.5 5.2a1.7 1.7 0 0 1 1.7-1.7h3l1.4 1.6h5.2a1.7 1.7 0 0 1 1.7 1.7v6a1.7 1.7 0 0 1-1.7 1.7H4.2a1.7 1.7 0 0 1-1.7-1.7v-7.6Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
const UI_SVG_MORE_DOTS = `<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>`;
const EXECUTION_MODE_ICONS = {
  "read-only": `<svg viewBox="0 0 18 18" fill="none"><path d="M2.2 9s2.5-4.4 6.8-4.4S15.8 9 15.8 9s-2.5 4.4-6.8 4.4S2.2 9 2.2 9Z" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><circle cx="9" cy="9" r="2.1" stroke="currentColor" stroke-width="1.55"/></svg>`,
  ask: `<svg viewBox="0 0 18 18" fill="none"><path d="M9 2.4 14.2 4.7v4c0 3.2-2.2 5.4-5.2 6.5-3-1.1-5.2-3.3-5.2-6.5v-4L9 2.4Z" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><path d="M6.8 9.1l1.5 1.5 3-3.1" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  auto: `<svg viewBox="0 0 18 18" fill="none"><path d="M10.1 2.4 4.2 10h4.4l-.7 5.6L13.8 8H9.4l.7-5.6Z" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/></svg>`,
};

function integrationIconMarkup(kind, className = "") {
  const extraClass = className ? ` ${className}` : "";
  if (kind === "skill") {
    return `<svg class="skill-line-icon${extraClass}" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false"><path d="M7.4 2.4 8.8 6.2 12.6 7.6 8.8 9 7.4 12.8 6 9 2.2 7.6 6 6.2 7.4 2.4Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/><path d="M12.6 2.7v2.2M11.5 3.8h2.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }
  return `<svg class="mcp-line-icon${extraClass}" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false"><path d="M6 2.6v2.8M10 2.6v2.8M4.4 5.4h7.2v1.8a3.6 3.6 0 0 1-3.6 3.6v0a3.6 3.6 0 0 1-3.6-3.6V5.4ZM8 10.8v2.6" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

const chatImages = createChatImages({open:openAttachmentImage, notify:showToast, localSource:attachmentImageSource});
const replyMedia = createReplyMediaGallery({
  openImage: openAttachmentImage,
  notify: showToast,
  api: window.piAgent,
  getTask: () => currentTask(),
  onLayoutChange: () => scrollToBottom(),
});

function addUserMsg(text, attachments = [], tags = [], pending = false) {
  if (!pending) collapseAndSealActivityGroup();
  hidePlaceholder();
  const row = document.createElement("div");
  row.className = "msg-row user";
  row.innerHTML = `<div class="msg-inner"><div class="message-tags"></div><div class="message-attachments"></div><div class="bubble"></div></div>`;
  // 渲染 Skill/MCP 标签（蓝色高亮 + 图标）
  const tagsEl = row.querySelector(".message-tags");
  if (tags.length) {
    tags.forEach((tag) => {
      const chip = document.createElement("span");
      chip.className = "tag-chip msg-tag";
      chip.innerHTML = `<span class="tag-icon">${integrationIconMarkup(tag.kind)}</span>${escapeIntegrationText(tag.name)}`;
      tagsEl.appendChild(chip);
    });
  } else tagsEl.remove();
  const attachmentEl = row.querySelector(".message-attachments");
  attachments.forEach((attachment) => {
    if (attachment.previewDataUrl || attachment.mimeType?.startsWith("image/")) {
      attachmentEl.append(chatImages.thumbnail(attachment, currentTask()));
      return;
    }
    const item = document.createElement("div");
    item.className = "message-attachment";
    item.title = attachment.path || attachment.name || "";
    const label = document.createElement("span");
    label.className = "message-attachment-name";
    label.textContent = attachment.name;
    item.appendChild(label);
    attachmentEl.appendChild(item);
  });
  if (attachments.length === 0) attachmentEl.remove();
  if (!text && attachmentEl.querySelector(".has-image") && !attachmentEl.querySelector(".message-attachment-name")) {
    row.querySelector(".bubble").remove();
  } else row.querySelector(".bubble").textContent = text || `已附加 ${attachments.length} 个文件`;
  chatEl.appendChild(row);
  scrollToBottom({ force: true });
  return row;
}

function showAgentStartingStatus() {
  if (pendingAgentStartRow || currentAiRow) return;
  hidePlaceholder();
  const row = document.createElement("div");
  row.className = "msg-row assistant agent-starting-row";
  row.innerHTML = `
    <div class="msg-inner">
      <div class="ai-status agent-starting-status" role="status">
        <span class="agent-starting-mark" aria-hidden="true"></span><span>Agent 正在启动…</span>
      </div>
    </div>`;
  chatEl.appendChild(row);
  pendingAgentStartRow = row;
  scrollToBottom({ force: true });
}

function clearAgentStartingStatus() {
  pendingAgentStartRow?.remove();
  pendingAgentStartRow = null;
}

const RUN_STAGE_LABELS = {
  accepted: "已收到请求，正在准备…",
  cancelling_idle_compaction: "正在停止后台上下文整理…",
  preparing_attachments: "正在读取附件与任务上下文…",
  applying_tool_scope: "正在收敛本轮可用工具…",
  tool_scope_ready: "工具范围已准备，正在组织请求…",
  prompt_ready: "上下文已准备，正在连接模型…",
  requesting_model: "已向模型发送请求，等待流式响应…",
  agent_started: "模型已开始推理…",
  stream_open: "模型已连接，正在生成…",
  first_thinking: "模型正在思考…",
  first_text: "模型正在回复…",
  waiting_slow: "模型响应较慢，等待中…",
  stream_timeout: "模型响应超时。",
};

function recordRunStageMetrics(event, taskId) {
  const active = activeTurnMetrics.get(taskId);
  if (!active) return;
  if (event.stage !== "complete") return;
  // An SDK attempt can fail and retry within the same desktop run.
  active.outcome = event.status;
  for (const name of ["elapsedMs", "firstOutputMs", "localPrepMs", "connectMs", "clientToHostMs", "agentStartMs", "streamOpenMs", "contextPrepareMs",
    "activeToolCount", "activeMcpServerCount", "toolSchemaBytes"]) {
    const value = event[name];
    if (typeof value === "number" && Number.isFinite(value)) active[name] = value;
  }
}

function formatLatencyMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function handleDesktopRunStage(event) {
  if (event?.stage === "stream_resumed") {
    document.querySelectorAll(".stream-wait-notice").forEach(el => el.remove());
    return;
  }
  if (event?.stage === "complete") {
    document.querySelectorAll(".stream-wait-notice").forEach(el => el.remove());
    const ttft = formatLatencyMs(event.firstOutputMs);
    const local = formatLatencyMs(event.localPrepMs);
    const conn = formatLatencyMs(event.connectMs);
    const tools = Number.isFinite(event.activeToolCount) ? ` · 工具 ${event.activeToolCount} 个` : "";
    const parts = [
      ttft ? `首字 ${ttft}` : "",
      local ? `本地 ${local}` : "",
      conn ? `建连 ${conn}` : "",
    ].filter(Boolean);
    if (parts.length) {
      const targetRow = lastFinalizedAiRow || currentAiRow;
      const summaryBtn = targetRow?.querySelector(".execution-summary-trigger, .ai-status");
      if (summaryBtn) {
        summaryBtn.title = `本轮延迟拆解：${parts.join(" · ")}${tools}`;
      }
    }
    return;
  }
  const label = RUN_STAGE_LABELS[event?.stage];
  if (!label) return;
  const sec = Number(event?.elapsedSec);
  const connectMs = Number(event?.connectMs);
  let text = label;
  if (event?.stage === "waiting_slow") {
    const phase = event.phase === "idle" ? "正在等待模型继续输出" : "正在等待模型首次响应";
    const elapsed = Number.isFinite(sec) && sec >= 0 ? `，已等待 ${sec} 秒` : "";
    const timeout = Number(event.timeoutSec);
    text = `${phase}${elapsed}${Number.isFinite(timeout) && timeout > 0 ? `，超时限制 ${timeout} 秒` : ""}。`;
  } else if (event?.stage === "stream_open" && Number.isFinite(connectMs) && connectMs > 0) {
    text = `模型已连接（${formatLatencyMs(connectMs)}），正在生成…`;
  }
  const isStallNotice = event?.stage === "waiting_slow" || event?.stage === "stream_timeout";
  if (isStallNotice) {
    const container = (currentAiRow || pendingAgentStartRow)?.querySelector(".msg-inner") ?? chatEl;
    if (container) {
      let notice = chatEl.querySelector(".stream-wait-notice");
      if (!notice) {
        notice = document.createElement("div");
        notice.className = "stream-wait-notice";
        notice.setAttribute("role", "status");
        if (container === chatEl) chatEl.insertBefore(notice, chatEl.querySelector(".steer-pending"));
        else container.appendChild(notice);
      }
      notice.textContent = text;
      scrollToBottom();
    }
    return;
  }
  const pending = pendingAgentStartRow?.querySelector(".agent-starting-status span:last-child");
  if (pending) { pending.textContent = text; return; }
  if (!currentAiRow || currentAiHasContent) return;
  const status = currentAiRow.querySelector(".ai-status span:last-child");
  if (status) status.textContent = text;
}

function handleSoftCompactionEvent(event) {
  if (event?.phase === "scheduled" && contextSummary) {
    contextSummary.textContent = `空闲时整理上下文（${formatContextTokenCount(event.contextTokens)} → ${formatContextTokenCount(event.budget)}）`;
  }
  if (event?.phase === "started") {
    contextProgress?.classList.add("is-compacting");
    if (contextSummary) contextSummary.textContent = "正在空闲整理上下文…";
  }
  if (["completed", "cancelled", "failed"].includes(event?.phase)) {
    contextProgress?.classList.remove("is-compacting");
  }
}

function attachmentImageSource(attachment) {
  // The cached square preview is low-resolution. Prefer the original local image.
  const path = attachment.path.replaceAll("\\", "/");
  if (/^(?:[a-z]:\/|\/(?!\/))/i.test(path) && /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(path)) {
    const url = new URL("file:///");
    url.pathname = path.replaceAll("%", "%25");
    return url.href;
  }
  return attachment.previewDataUrl;
}

function openAttachmentImage(source, meta = {}) {
  closeOtherComposerMenus();
  const dialog = document.createElement("dialog");
  dialog.className = "attachment-viewer";
  dialog.setAttribute("aria-label", "图片预览");
  const titleText = String(meta?.title || "图片预览").trim() || "图片预览";
  const dimsText = String(meta?.dims || "").trim();
  const filePath = typeof meta?.path === "string" && meta.path.trim() ? meta.path.trim() : null;
  dialog.innerHTML = `<div class="attachment-viewer-stage"><img alt="${escapeHtml(titleText)}"></div><button type="button" class="attachment-viewer-close" aria-label="关闭图片预览" autofocus>×</button>`;
  const image = dialog.querySelector("img");
  image.onerror = () => {
    dialog.close();
    showToast("无法打开图片，请检查原文件是否存在。");
  };
  image.src = source;

  const bar = document.createElement("div");
  bar.className = "attachment-viewer-bar";
  const info = document.createElement("div");
  info.className = "attachment-viewer-info";
  const titleEl = document.createElement("span");
  titleEl.className = "attachment-viewer-title";
  titleEl.textContent = titleText;
  titleEl.title = filePath || titleText;
  info.append(titleEl);
  if (dimsText) {
    const dimsEl = document.createElement("span");
    dimsEl.className = "attachment-viewer-dims";
    dimsEl.textContent = dimsText;
    info.append(dimsEl);
  }
  const actions = document.createElement("div");
  actions.className = "attachment-viewer-actions";

  async function toDataUrl(src) {
    if (src.startsWith("data:")) return src;
    const response = await fetch(src);
    if (!response.ok) throw new Error("原图不可用");
    const blob = await response.blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.readAsDataURL(blob);
    });
  }

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "复制图片";
  copyBtn.onclick = async (e) => {
    e.stopPropagation();
    try {
      const dataUrl = await toDataUrl(source);
      const res = await window.piAgent.copyChatImage(dataUrl);
      if (!res?.ok) throw new Error("未复制");
      showToast("图片已复制");
    } catch { showToast("复制图片失败"); }
  };
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.textContent = "另存为";
  saveBtn.onclick = async (e) => {
    e.stopPropagation();
    try {
      const dataUrl = await toDataUrl(source);
      const res = await window.piAgent.saveChatImage(dataUrl);
      if (res?.canceled) return;
      if (!res?.ok) throw new Error("未保存");
      showToast("图片已保存");
    } catch { showToast("保存图片失败"); }
  };
  actions.append(copyBtn, saveBtn);
  if (filePath) {
    const revealBtn = document.createElement("button");
    revealBtn.type = "button";
    revealBtn.textContent = "在文件夹中定位";
    revealBtn.onclick = async (e) => {
      e.stopPropagation();
      try { await window.piAgent.revealProjectFileInExplorer(filePath); }
      catch (err) { showToast(`打开文件夹失败：${err?.message || err}`); }
    };
    actions.append(revealBtn);
  }
  bar.append(info, actions);
  bar.addEventListener("click", (e) => e.stopPropagation());
  dialog.append(bar);

  dialog.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

function createAttachmentRow(label) {
  const row = document.createElement("div");
  row.className = "attachment-row";
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", label);
  const viewport = document.createElement("div");
  viewport.className = "attachment-viewport";
  const content = document.createElement("div");
  content.className = "attachment-track";
  viewport.append(content);

  function arrow(direction) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "attachment-scroll";
    button.title = (direction < 0 ? "向左查看" : "向右查看") + label;
    button.setAttribute("aria-label", button.title);
    button.innerHTML = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3l5 5-5 5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    button.onclick = () => viewport.scrollBy({
      left: direction * Math.max(1, viewport.clientWidth - 40),
      behavior: document.documentElement.dataset.motion === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
    return button;
  }
  const prev = arrow(-1), next = arrow(1);
  row.append(prev, viewport, next);
  attachmentListEl.append(row);
  function syncEdges() {
    prev.disabled = viewport.scrollLeft <= 1;
    next.disabled = viewport.scrollLeft + viewport.clientWidth >= viewport.scrollWidth - 1;
  }
  // Compare against the full row so visible arrows cannot keep themselves open.
  const observer = new ResizeObserver(() => {
    requestAnimationFrame(() => {
      row.classList.toggle("has-overflow", content.offsetWidth > row.clientWidth);
      syncEdges();
    });
  });
  observer.observe(row);
  observer.observe(content);
  viewport.addEventListener("scroll", syncEdges, { passive: true });
  return { content, viewport };
}

function renderPendingAttachments() {
  const images = document.createDocumentFragment();
  const files = document.createDocumentFragment();
  pendingAttachments.forEach((attachment) => {
    const card = document.createElement("div");
    card.className = "attachment-card";
    if (attachment.previewDataUrl || attachment.mimeType?.startsWith("image/")) {
      card.classList.add("is-image");
      const zoom = document.createElement("button");
      zoom.type = "button";
      zoom.className = "attachment-zoom";
      zoom.setAttribute("aria-label", "放大查看图片");
      zoom.setAttribute("aria-haspopup", "dialog");
      const preview = document.createElement("img");
      preview.className = "attachment-preview";
      preview.alt = "图片";
      preview.decoding = "async";
      preview.onerror = () => {
        preview.onerror = null;
        if (attachment.previewDataUrl) preview.src = attachment.previewDataUrl;
      };
      preview.src = attachmentImageSource(attachment) || "";
      zoom.append(preview);
      zoom.onclick = () => openAttachmentImage(preview.src);
      card.append(zoom);
    } else {
      card.title = attachment.path;
      const icon = document.createElement("span");
      icon.className = "attachment-file-icon";
      const extension = attachment.name.includes(".") ? attachment.name.split(".").pop().slice(0, 4).toUpperCase() : "FILE";
      icon.textContent = extension;
      const name = document.createElement("span");
      name.className = "attachment-name";
      name.textContent = attachment.name;
      card.append(icon, name);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.title = card.classList.contains("is-image") ? "移除图片" : `移除 ${attachment.name}`;
    remove.setAttribute("aria-label", remove.title);
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      pendingAttachments = pendingAttachments.filter((item) => item.path !== attachment.path);
      renderPendingAttachments();
      updateComposerState();
    });
    card.appendChild(remove);
    (card.classList.contains("is-image") ? images : files).append(card);
  });
  imageRow.content.replaceChildren(images);
  materialRow.content.replaceChildren(tagBarEl, files);
}

function appendAttachmentsToTask(taskId, items = []) {
  const validItems = (Array.isArray(items) ? items : []).filter((item) => item && item.path);
  if (!validItems.length) return 0;
  const task = tasks.find((entry) => entry.id === taskId);
  if (!task) return 0;
  const draft = taskId === activeTaskId
    ? readComposerDraft()
    : taskDrafts.get(taskId) ?? { text: task.draftText || "", tags: [], attachments: [] };
  const knownPaths = new Set(draft.attachments.map((attachment) => attachment.path));
  const additions = validItems.filter((attachment) => !knownPaths.has(attachment.path));
  if (!additions.length) return 0;
  draft.attachments.push(...additions);
  if (taskId === activeTaskId) {
    renderPendingAttachments();
    updateComposerState();
    inputEl.focus();
  } else {
    taskDrafts.set(taskId, draft);
  }
  return additions.length;
}

function readBlobAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取图片数据失败"));
    reader.readAsDataURL(blob);
  });
}

async function handleComposerPaste(event) {
  if (isSwitchingTask || (isCurrentTaskStreaming() && sendDuringRun === "direct")) return;
  const taskId = activeTaskId;
  const clipboardData = event.clipboardData;
  const imageFiles = [];
  if (clipboardData?.items) {
    for (const item of clipboardData.items) {
      if (item.kind === "file" && item.type?.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
  }
  if (!imageFiles.length && clipboardData?.files?.length) {
    for (const file of clipboardData.files) {
      if (file?.type?.startsWith("image/")) imageFiles.push(file);
    }
  }

  const plainText = clipboardData?.getData?.("text/plain") || "";
  if (imageFiles.length > 0) {
    event.preventDefault();
    try {
      const saved = [];
      for (const file of imageFiles.slice(0, 10)) {
        const dataUrl = await readBlobAsDataUrl(file);
        const meta = await window.piAgent.savePastedImage?.({
          dataUrl,
          mimeType: file.type || "image/png",
          name: file.name || "",
        });
        if (meta) saved.push(meta);
      }
      appendAttachmentsToTask(taskId, saved);
    } catch (error) {
      publishChatEvent(taskId, { type: "desktop_chat_error", message: `粘贴图片失败：${error?.message ?? error}` });
    }
    return;
  }

  // Windows 截图工具、微信/QQ 或资源管理器复制图片时，clipboardData 可能为空，交由主进程读取系统剪贴板
  if (!plainText && window.piAgent.readClipboardImage) {
    try {
      const nativeImages = await window.piAgent.readClipboardImage();
      if (Array.isArray(nativeImages) && nativeImages.length > 0) {
        event.preventDefault();
        appendAttachmentsToTask(taskId, nativeImages);
      }
    } catch (error) {
      publishChatEvent(taskId, { type: "desktop_chat_error", message: `读取剪贴板图片失败：${error?.message ?? error}` });
    }
  }
}

async function handleComposerDrop(event) {
  event.preventDefault();
  event.currentTarget?.classList.remove("is-drag-over");
  if (isSwitchingTask || (isCurrentTaskStreaming() && sendDuringRun === "direct")) return;
  const taskId = activeTaskId;
  const files = [...(event.dataTransfer?.files ?? [])];
  if (!files.length) return;
  try {
    const resolvedPaths = [];
    const fallbackImageFiles = [];
    for (const file of files.slice(0, 20)) {
      const nativePath = window.piAgent.getDroppedFilePath?.(file) || "";
      if (nativePath) resolvedPaths.push(nativePath);
      else if (file.type?.startsWith("image/")) fallbackImageFiles.push(file);
    }
    const attachments = [];
    if (resolvedPaths.length && window.piAgent.resolveAttachmentPaths) {
      const metas = await window.piAgent.resolveAttachmentPaths(resolvedPaths);
      if (Array.isArray(metas)) attachments.push(...metas);
    }
    for (const file of fallbackImageFiles.slice(0, 10)) {
      const dataUrl = await readBlobAsDataUrl(file);
      const meta = await window.piAgent.savePastedImage?.({
        dataUrl,
        mimeType: file.type || "image/png",
        name: file.name || "",
      });
      if (meta) attachments.push(meta);
    }
    appendAttachmentsToTask(taskId, attachments);
  } catch (error) {
    publishChatEvent(taskId, { type: "desktop_chat_error", message: `拖入附件失败：${error?.message ?? error}` });
  }
}

async function selectAttachments() {
  if (!sessionReady || isSwitchingTask || (isCurrentTaskStreaming() && sendDuringRun === "direct")) return;
  const taskId = activeTaskId;
  try {
    const selected = await window.piAgent.selectAttachments();
    appendAttachmentsToTask(taskId, selected);
  } catch (error) {
    publishChatEvent(taskId, { type: "desktop_chat_error", message: `添加附件失败：${error?.message ?? error}` });
  }
}

function copyCodeText(text, button) {
  const copy = navigator.clipboard?.writeText
    ? navigator.clipboard.writeText(text)
    : new Promise((resolve, reject) => {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand("copy");
      textarea.remove();
      copied ? resolve() : reject(new Error("Clipboard unavailable"));
    });

  copy.then(() => {
    button.classList.add("copied");
    button.title = "已复制";
    button.setAttribute("aria-label", "已复制代码");
    clearTimeout(button.copyResetTimer);
    button.copyResetTimer = setTimeout(() => {
      button.classList.remove("copied");
      button.title = "复制代码";
      button.setAttribute("aria-label", "复制代码");
    }, 1600);
  }).catch(() => {
    button.title = "复制失败";
    setTimeout(() => { button.title = "复制代码"; }, 1600);
  });
}

function appendCodeBlock(container, language, source) {
  const frame = document.createElement("section");
  frame.className = "code-block";
  const header = document.createElement("div");
  header.className = "code-block-header";
  const label = document.createElement("span");
  label.className = "code-block-language";
  label.textContent = language || "代码";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "code-copy-button";
  copy.title = "复制代码";
  copy.setAttribute("aria-label", "复制代码");
  copy.innerHTML = '<span class="code-copy-icon" aria-hidden="true"></span>';
  copy.addEventListener("click", () => copyCodeText(code.textContent, copy));
  header.append(label, copy);

  const body = document.createElement("div");
  body.className = "code-block-body";
  const lines = source.split("\n");
  const lineNumbers = document.createElement("span");
  lineNumbers.className = "code-line-numbers";
  lineNumbers.textContent = lines.map((_, index) => index + 1).join("\n");
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = source;
  pre.appendChild(code);
  body.append(lineNumbers, pre);
  frame.append(header, body);
  container.appendChild(frame);
}

function isMermaidLanguage(language) {
  return /^(?:mermaid|mmd)$/i.test(String(language ?? "").trim());
}

let mermaidRenderCount = 0;

function createMermaidDiagram(source, title = "Mermaid") {
  const figure = document.createElement("section");
  figure.className = "mermaid-diagram";
  const header = document.createElement("div");
  header.className = "mermaid-diagram-header";
  const label = document.createElement("span");
  label.className = "mermaid-diagram-title";
  label.textContent = title || "Mermaid";
  const actions = document.createElement("div");
  actions.className = "mermaid-diagram-actions";
  const copyCode = document.createElement("button");
  copyCode.type = "button";
  copyCode.className = "mermaid-copy-button";
  copyCode.title = "复制 Mermaid 代码";
  copyCode.setAttribute("aria-label", "复制 Mermaid 代码");
  copyCode.textContent = "复制代码";
  copyCode.addEventListener("click", () => copyCodeText(source, copyCode));
  const copyImage = document.createElement("button");
  copyImage.type = "button";
  copyImage.className = "mermaid-copy-button";
  copyImage.title = "复制图片";
  copyImage.setAttribute("aria-label", "复制图片");
  copyImage.textContent = "复制图片";
  copyImage.addEventListener("click", () => exportMermaidDiagram(figure, title, copyImage, "copy"));
  const saveImage = document.createElement("button");
  saveImage.type = "button";
  saveImage.className = "mermaid-copy-button";
  saveImage.title = "保存图片";
  saveImage.setAttribute("aria-label", "保存图片");
  saveImage.textContent = "保存图片";
  saveImage.addEventListener("click", () => exportMermaidDiagram(figure, title, saveImage, "save"));
  actions.append(copyCode, copyImage, saveImage);
  header.append(label, actions);
  const canvas = document.createElement("div");
  canvas.className = "mermaid-diagram-canvas";
  canvas.setAttribute("aria-label", title || "Mermaid 图表");
  figure.append(header, canvas);
  renderMermaidSource(canvas, source, figure);
  return figure;
}

async function mermaidDiagramPngDataUrl(figure) {
  const svg = figure.querySelector("svg");
  if (!svg) throw new Error("图表尚未渲染完成");
  const viewBox = svg.viewBox?.baseVal;
  const width = Math.max(1, Math.ceil(viewBox?.width || svg.clientWidth || 640));
  const height = Math.max(1, Math.ceil(viewBox?.height || svg.clientHeight || 360));
  const scale = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("浏览器无法导出图片");
  const serialized = new XMLSerializer().serializeToString(svg);
  const utf8 = new TextEncoder().encode(serialized);
  let binary = "";
  for (const byte of utf8) binary += String.fromCharCode(byte);
  const imageUrl = `data:image/svg+xml;base64,${btoa(binary)}`;
  const image = await new Promise((resolve, reject) => {
    const next = new Image();
    next.onload = () => resolve(next);
    next.onerror = () => reject(new Error("图表转换失败"));
    next.src = imageUrl;
  });
  context.scale(scale, scale);
  context.drawImage(image, 0, 0, width, height);
  return canvas.toDataURL("image/png");
}

async function exportMermaidDiagram(figure, title, button, action) {
  const originalLabel = button.textContent;
  button.disabled = true;
  try {
    const dataUrl = await mermaidDiagramPngDataUrl(figure);
    const result = action === "copy"
      ? await window.piAgent.copyMermaidDiagramPng(dataUrl)
      : await window.piAgent.saveMermaidDiagramPng(dataUrl, title);
    if (result?.canceled) return;
    button.textContent = action === "copy" ? "已复制" : "已保存";
    setTimeout(() => { button.textContent = originalLabel; }, 1400);
  } catch (error) {
    button.textContent = "失败";
    addError(`导出图表图片失败：${error?.message ?? error}`);
    setTimeout(() => { button.textContent = originalLabel; }, 1800);
  } finally {
    button.disabled = false;
  }
}

async function renderMermaidSource(canvas, source, figure) {
  const renderId = `pi-mermaid-${Date.now()}-${mermaidRenderCount += 1}`;
  try {
    const { default: mermaid } = await import("../node_modules/mermaid/dist/mermaid.esm.min.mjs");
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: colorTheme === "dark" ? "dark" : "default",
      flowchart: { htmlLabels: false },
    });
    const { svg } = await mermaid.render(renderId, source);
    canvas.innerHTML = svg;
    figure?.classList.remove("is-error");
    if (chatEl.contains(canvas)) scrollToBottom();
  } catch (error) {
    figure?.classList.add("is-error");
    canvas.textContent = `图表无法渲染：${String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 180)}`;
  }
}

function appendMermaidDiagram(container, source, title) {
  if (!mermaidDiagramEnabled) {
    appendCodeBlock(container, "mermaid", source);
    return;
  }
  container.appendChild(createMermaidDiagram(source, title));
}

const makeReplyRenderer = resolveFile => createAssistantRenderer({
  appendText: createProseRenderer({
    resolveFile, openUrl: openConversationUrl, openFile: (file) => window.piAgent.openProjectFile(file),
    onError: addError, appendCode: appendCodeBlock,
    appendImage: (parent, info) => replyMedia.appendInlineImage(parent, info),
  }),
  appendCode: appendCodeBlock,
  appendDiagram: appendMermaidDiagram, isDiagram: isMermaidLanguage,
});
const renderSegments = makeReplyRenderer();
let windowActivity = {
  visible: !document.hidden,
  focused: typeof document.hasFocus === "function" ? document.hasFocus() : true,
  minimized: false,
};
function getWindowRenderMode() {
  if (!windowActivity.visible || windowActivity.minimized || document.hidden) return "hidden";
  if (!windowActivity.focused) return "background";
  return "active";
}
const streamBuffer = createDeltaBuffer((type, text) => {
  if (type === "text_delta") appendAiText(text);
  else appendThinking(text);
}, window, { getMode: getWindowRenderMode });
function syncWindowActivityAttrs() {
  const mode = getWindowRenderMode();
  const rootEl = document.documentElement;
  if (mode === "hidden") {
    rootEl.dataset.windowHidden = "true";
    delete rootEl.dataset.windowBlurred;
  } else if (mode === "background") {
    delete rootEl.dataset.windowHidden;
    rootEl.dataset.windowBlurred = "true";
    streamBuffer.wake();
    window.__onWindowResumeVisuals?.();
  } else {
    delete rootEl.dataset.windowHidden;
    delete rootEl.dataset.windowBlurred;
    streamBuffer.wake();
    window.__onWindowResumeVisuals?.();
  }
}
window.piAgent?.onWindowActivity?.((state) => {
  if (state && typeof state === "object") {
    if (typeof state.visible === "boolean") windowActivity.visible = state.visible;
    if (typeof state.focused === "boolean") windowActivity.focused = state.focused;
    if (typeof state.minimized === "boolean") windowActivity.minimized = state.minimized;
  }
  syncWindowActivityAttrs();
});
document.addEventListener("visibilitychange", () => {
  windowActivity.visible = !document.hidden;
  syncWindowActivityAttrs();
});
window.addEventListener("focus", () => {
  windowActivity.focused = true;
  syncWindowActivityAttrs();
});
window.addEventListener("blur", () => {
  windowActivity.focused = false;
  syncWindowActivityAttrs();
});
syncWindowActivityAttrs();

function renderAssistantContent(container, text) {
  renderSegments(container, stripPlanPayload(text));
}

function addAssistantHistory(text) {
  hidePlaceholder();
  const row = document.createElement("div");
  row.className = "msg-row assistant";
  row.innerHTML = `<div class="msg-inner"><div class="ai-block"></div></div>`;
  renderAssistantContent(row.querySelector(".ai-block"), text);
  chatEl.appendChild(row);
}

async function restoreTaskHistory(historyOverride = null) {
  const task = currentTask();
  // Preview cursors are signed against the file, SDK cursors against the live session.
  const previewFile = historyOverride?.cursor && task?.sessionFile;
  const fetchPage = cursor => previewFile
    ? window.piAgent.previewTaskHistory(previewFile, { cursor })
    : window.piAgent.getHistory(task?.id, { cursor });
  let history = historyOverride;
  if (!history) {
    try {
      history = await fetchPage(null);
      if (currentTask() !== task) return;
    } catch (error) {
      console.warn("Unable to restore task history:", error);
      return;
    }
  }
  if (!(Array.isArray(history) ? history : history?.messages)?.length) {
    // 无历史：恢复默认占位文字，不清除 placeholder
    const p = document.querySelector("#chat-placeholder p");
    if (p && p.textContent === "正在恢复对话…") p.textContent = "描述你的任务，按发送与 Agent 开始对话。";
    return;
  }
  _restoring = true;
  try {
    const localUsage = Array.isArray(history) ? historyTurnUsage(history) : null;
    const entries = Array.isArray(task?.turnMetrics) ? task.turnMetrics.filter(Boolean) : [];
    const savedTurns = new Map(entries.map((entry) => [entry.turn, entry]));
    mountHistory(chatEl, history, (page, messages, offset, priorUsage) => {
      // Compare only with the actual first turn, never the top of a partial page.
      if (task && !task.titleSource && offset === 0) {
        const first = messages.find(message => message.role === "user")?.text;
        if (typeof first === "string" && first.trim()) {
          const original = first.trim();
          if (task.title === original.slice(0, 36) ||
              (task.recoveredAt && task.title === original.replace(/\s+/g, " ").slice(0, 80))) {
            task.titleSource = "auto";
          }
        }
      }
      const measured = localUsage?.slice(offset) ?? historyTurnUsage(messages, priorUsage);
      renderHistoryPage(page, messages, offset, task, measured, savedTurns);
    }, fetchPage);
  } finally {
    _restoring = false;
  }
  scrollToBottom({ force: true });
}

function renderHistoryPage(page, history, offset, task, measuredTurns, savedTurns) {
  const fragments = [];
  const assistantHistoryTexts = [];
  const assistantHistoryImages = [];
  const imageGroups = [];
  const historyToolArgs = new Map();
  let pendingHistoryToolImages = [];
  const results = [];
  const finishedTurns = new Set();
  let inspectedTurn = offset - 1;
  let hasStopReason = false;
  for (const message of history) {
    if (message.role === "user") {
      inspectedTurn += 1;
      hasStopReason = false;
    } else if (message.stopReason) {
      hasStopReason = true;
      if (message.stopReason === "stop") finishedTurns.add(inspectedTurn);
      else finishedTurns.delete(inspectedTurn);
    } else if (!hasStopReason && message.role === "assistant") finishedTurns.add(inspectedTurn);
  }
  let historyTurn = offset - 1;
  const appendHistoryMetrics = (turn) => {
    const saved = savedTurns.get(turn);
    const measured = measuredTurns[turn - offset];
    if (activeTurnMetrics.get(task?.id)?.turn === turn) return;
    if (saved?.tokenScope === "sdk_usage_v2") fragments.push(renderTurnMetricsHtml(saved));
    else if (measured && finishedTurns.has(turn)) fragments.push(renderTurnMetricsHtml({ ...saved, ...measured, turn }));
  };
  history.forEach((message) => {
    if (message.role === "user") {
      if (pendingHistoryToolImages.length) {
        const historyIndex = assistantHistoryTexts.push("") - 1;
        assistantHistoryImages[historyIndex] = pendingHistoryToolImages;
        pendingHistoryToolImages = [];
        fragments.push(`<div class="msg-row assistant"><div class="msg-inner"><div class="ai-block" data-history-index="${historyIndex}"></div></div></div>`);
      }
      if (historyTurn >= offset) appendHistoryMetrics(historyTurn);
      historyTurn += 1;
      const images = message.images?.length
        ? `<div class="message-attachments" data-images="${imageGroups.push(message.images) - 1}"></div>` : "";
      const bubble = message.text ? `<div class="bubble">${escapeHtml(message.text)}</div>` : "";
      fragments.push(`<div class="msg-row user"><div class="msg-inner">${images}${bubble}</div></div>`);
    }
    if (message.role === "assistant") {
      const historyIndex = assistantHistoryTexts.push(message.text) - 1;
      const mergedImages = [];
      if (pendingHistoryToolImages.length) {
        mergedImages.push(...pendingHistoryToolImages);
        pendingHistoryToolImages = [];
      }
      if (message.images?.length) mergedImages.push(...message.images);
      if (mergedImages.length) assistantHistoryImages[historyIndex] = mergedImages;
      fragments.push(`<div class="msg-row assistant"><div class="msg-inner"><div class="ai-block" data-history-index="${historyIndex}"></div></div></div>`);
    }
    if (message.role === "thinking") {
      if (!String(message.text ?? "").trim()) return;
      fragments.push(`<div class="msg-row assistant history-step-row"><div class="msg-inner"><div class="thinking" data-state="done">
        <button class="thinking-head" type="button" aria-expanded="false">
          <span class="thinking-chevron" aria-hidden="true">${UI_STEP_CHEVRON_SVG}</span>
          <span class="thinking-pulse" aria-hidden="true"></span>
          <span class="thinking-label">已思考</span>
          <span class="thinking-duration"></span>
          <span class="thinking-live-preview" aria-hidden="true"></span>
        </button>
        <div class="thinking-body" style="max-height:0">${escapeHtml(message.text)}</div>
      </div></div></div>`);
    }
    if (message.role === "toolCall") {
      if (isInternalPlanTool(message.name)) return;
      historyToolArgs.set(String(message.id), message.args);
      const pres = getToolPresentation(message.name, message.args);
      const summaryText = getToolSummary(message.name, message.args);
      fragments.push(`<div class="msg-row assistant history-step-row"><div class="msg-inner"><div class="tool-card tool-${pres.kind}" data-tool-id="${escapeHtml(message.id)}" data-tool-name="${escapeHtml(message.name)}">
        <button class="tool-head" type="button" aria-expanded="false">
          <span class="tool-icon" aria-hidden="true">${pres.icon}</span>
          <span class="tool-action">${pres.running}</span>
          <span class="tool-summary"${summaryText ? "" : " hidden"}>${escapeHtml(summaryText)}</span>
        </button>
        <div class="tool-body">
          <section class="tool-detail tool-input-detail"${message.args ? "" : " hidden"}>
            <div class="tool-detail-label">输入</div>
            <pre class="tool-input">${message.args ? escapeHtml(formatToolInput(message.args)) : ""}</pre>
          </section>
          <section class="tool-detail tool-output-detail" hidden>
            <div class="tool-detail-label">输出</div>
            <pre class="tool-output"></pre>
          </section>
        </div>
      </div></div></div>`);
    }
    if (message.role === "toolResult") {
      if (isInternalPlanTool(message.name)) return;
      const pres = getToolPresentation(message.name);
      const blocked = (message.isError || message.applePiExecuted === false) && isBlockedToolResult(message.applePiExecuted, message.result);
      const statusClass = blocked ? "blocked" : message.isError ? "error" : "done";
      const actionLabel = blocked ? `${pres.label}已阻止` : message.isError ? `${pres.label}失败` : pres.done;
      results.push({ id: String(message.id), actionLabel, statusClass, output: message.result || "" });
      if (!message.isError && !isInternalScreenshotTool(message.name) && message.images?.length) {
        pendingHistoryToolImages.push(...message.images);
      }
    }
  });
  if (pendingHistoryToolImages.length) {
    const historyIndex = assistantHistoryTexts.push("") - 1;
    assistantHistoryImages[historyIndex] = pendingHistoryToolImages;
    pendingHistoryToolImages = [];
    fragments.push(`<div class="msg-row assistant"><div class="msg-inner"><div class="ai-block" data-history-index="${historyIndex}"></div></div></div>`);
  }
  if (historyTurn >= offset) appendHistoryMetrics(historyTurn);
  page.innerHTML = fragments.join("");
  for (const group of page.querySelectorAll(".message-attachments[data-images]")) {
    for (const image of imageGroups[group.dataset.images]) group.append(chatImages.thumbnail(image, task));
  }
  page.querySelectorAll(".ai-block[data-history-index]").forEach((block) => {
    const historyIndex = Number(block.dataset.historyIndex);
    renderAssistantContent(block, assistantHistoryTexts[historyIndex] ?? "");
    const extraImages = assistantHistoryImages[historyIndex];
    if (extraImages?.length) replyMedia.appendBinaryImages(block, extraImages, task);
  });

  const cards = new Map([...page.querySelectorAll("[data-tool-id]")].map((card) => [card.dataset.toolId, card]));
  results.forEach(({ id, actionLabel, statusClass, output }) => {
    const card = cards.get(id);
    if (!card) return;
    card.querySelector(".tool-action").textContent = actionLabel;
    card.dataset.status = statusClass;
    const out = card.querySelector(".tool-output-detail");
    if (out) {
      out.hidden = false;
      out.querySelector(".tool-output").textContent = redactToolText(output);
    }
    if (statusClass === "error") {
      const errLine = extractCompactErrorLine(output);
      const summaryEl = card.querySelector(".tool-summary");
      if (summaryEl && errLine) {
        const base = summaryEl.textContent.trim();
        summaryEl.textContent = base ? `${base} · ${errLine}` : errLine;
        summaryEl.hidden = false;
      }
    }
    if (statusClass === "done" && isMermaidDiagramTool(card.dataset.toolName)) {
      renderMermaidToolCard(card, historyToolArgs.get(id));
    }
  });

  // 将连续的思考/工具历史步骤自动归入可折叠的过程时间线组，避免冗杂刷屏
  groupConsecutiveHistorySteps(page);

  if (botStudio) {
    page.querySelectorAll(".msg-row.assistant").forEach((row) => {
      if (row.querySelector(".inline-link.file-link")) {
        queueMicrotask(() => botStudio.attachDeliverablesTray(row, []));
      }
    });
  }

}

function escapeHtml(text) {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function addThinkingHistory(text) {
  const row = document.createElement("div");
  row.className = "msg-row assistant";
  const inner = document.createElement("div");
  inner.className = "msg-inner";
  const det = document.createElement("div");
  det.className = "thinking";
  det.dataset.state = "done";
  det.innerHTML = `<button class="thinking-head" type="button" aria-expanded="false"><span class="thinking-chevron" aria-hidden="true">${UI_STEP_CHEVRON_SVG}</span><span class="thinking-label">已思考</span></button><div class="thinking-body">${escapeIntegrationText(text)}</div>`;
  inner.appendChild(det);
  row.appendChild(inner);
  chatEl.appendChild(row);
}

function addToolCardHistory(id, name, args) {
  // 创建卡片壳子并填入输入参数；详细结果由后续 toolResult 填充
  addToolCard(id, name, "running", { args });
}

// 开始一条 AI 消息（返回容器）
function ensureAiBlock() {
  if (currentAiRow) return;
  clearAgentStartingStatus();
  hidePlaceholder();
  const row = document.createElement("div");
  row.className = "msg-row assistant";
  row.innerHTML = `
    <div class="msg-inner">
      <div class="ai-status"><span class="spin"></span><span>正在思考…</span></div>
      <div class="ai-block"></div>
    </div>`;
  // Keep output from the running step above any not-yet-consumed input.
  chatEl.insertBefore(row, chatEl.querySelector(".steer-pending"));
  currentAiRow = row;
  currentAiTextEl = row.querySelector(".ai-block");
  currentAiText = "";
  currentThinkingBody = null;
  currentAiHasContent = false;
  scrollToBottom();
}

const UI_STEP_CHEVRON_SVG = `<svg viewBox="0 0 12 12" fill="none"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
let activeActivityGroupRow = null;
let currentThinkingCard = null;
let currentThinkingStartAt = 0;

function extractLiveThinkingSnippet(text) {
  const cleaned = String(text ?? "").replace(/\r/g, "").trim();
  if (!cleaned) return "";
  const lines = cleaned.split("\n").map((line) => line.trim()).filter(Boolean);
  const tail = lines[lines.length - 1] || cleaned;
  return tail.length > 96 ? `…${tail.slice(-94)}` : tail;
}

function extractCompactErrorLine(result) {
  const raw = redactToolText(result || "").replace(/\r/g, "").trim();
  if (!raw) return "";
  const first = raw.split("\n").map((line) => line.trim()).find(Boolean) || "";
  return first.length > 72 ? `${first.slice(0, 70)}…` : first;
}

function createActivityGroupElement(expanded = true) {
  const row = document.createElement("div");
  row.className = "msg-row assistant activity-row";
  row.innerHTML = `
    <div class="msg-inner">
      <div class="activity-group${expanded ? " expanded" : ""}" data-activity-group>
        <button class="activity-group-head" type="button" aria-expanded="${expanded}">
          <span class="activity-chevron" aria-hidden="true">${UI_STEP_CHEVRON_SVG}</span>
          <span class="activity-summary-text">正在执行…</span>
        </button>
        <div class="activity-group-body"><div class="activity-group-timeline"></div></div>
      </div>
    </div>`;
  return row;
}

function updateActivityGroupSummary(row, isRunning = false) {
  if (!row) return;
  const group = row.querySelector(".activity-group");
  const timeline = row.querySelector(".activity-group-timeline");
  const summaryEl = row.querySelector(".activity-summary-text");
  const headBtn = row.querySelector(".activity-group-head");
  if (!group || !timeline || !summaryEl || !headBtn) return;

  const steps = [...timeline.children];
  if (steps.length === 0) return;

  const thinkCards = steps.filter((el) => el.classList.contains("thinking"));
  const toolCards = steps.filter((el) => el.classList.contains("tool-card"));
  const runningTool = toolCards.find((el) => el.dataset.status === "running");
  const activeThink = thinkCards.find((el) => el.dataset.state === "thinking");
  const errorCount = toolCards.filter((el) => el.dataset.status === "error").length;
  const blockedCount = toolCards.reduce((total, el) => total + Number(el.dataset.blockedCount ?? (el.dataset.status === "blocked" ? 1 : 0)), 0);

  let totalThinkSec = 0;
  thinkCards.forEach((el) => {
    const sec = Number(el.dataset.durationSec);
    if (Number.isFinite(sec) && sec > 0) totalThinkSec += sec;
  });

  if (isRunning || runningTool || activeThink) {
    const liveLabel = activeThink
      ? "正在思考…"
      : (runningTool?.querySelector(".tool-action")?.textContent || "正在执行…");
    summaryEl.textContent = `执行中（${steps.length} 步）· ${liveLabel}`;
  } else {
    const parts = [blockedCount ? `已处理 ${steps.length} 步` : `已执行 ${steps.length} 步`];
    if (totalThinkSec >= 0.1) parts.push(`思考 ${totalThinkSec.toFixed(1)}s`);
    else if (thinkCards.length > 0) parts.push(`思考 ${thinkCards.length} 次`);
    const executedTools = toolCards.filter((el) => el.dataset.status !== "blocked");
    const cmdCount = executedTools.filter((el) => el.classList.contains("tool-terminal")).length;
    const readCount = executedTools.filter((el) => el.classList.contains("tool-read") || el.classList.contains("tool-read-batch")).length;
    const otherTools = executedTools.length - cmdCount - readCount;
    if (cmdCount > 0) parts.push(`${cmdCount} 次命令`);
    if (readCount > 0) parts.push(`读取文件`);
    if (otherTools > 0) parts.push(`${otherTools} 次工具`);
    if (blockedCount > 0) parts.push(`已阻止 ${blockedCount} 次`);
    summaryEl.textContent = parts.join(" · ");
  }

  let errPill = headBtn.querySelector(".activity-error-pill");
  if (errorCount > 0) {
    if (!errPill) {
      errPill = document.createElement("span");
      errPill.className = "activity-error-pill";
      headBtn.appendChild(errPill);
    }
    errPill.textContent = `${errorCount} 处报错`;
  } else {
    errPill?.remove();
  }
}

function ensureActivityGroup() {
  if (activeActivityGroupRow?.isConnected) {
    return activeActivityGroupRow.querySelector(".activity-group-timeline");
  }
  const row = createActivityGroupElement(true);
  if (currentAiRow?.isConnected) {
    chatEl.insertBefore(row, currentAiRow);
  } else {
    chatEl.insertBefore(row, chatEl.querySelector(".steer-pending"));
  }
  const prevRow = row.previousElementSibling;
  if (prevRow?.classList?.contains("msg-row") && prevRow.classList.contains("assistant") && !prevRow.classList.contains("activity-row")) {
    const textLen = (prevRow.textContent || "").trim().length;
    if (textLen > 0 && textLen <= 260) prevRow.classList.add("step-narration-row");
  }
  activeActivityGroupRow = row;
  return row.querySelector(".activity-group-timeline");
}

function finishCurrentThinking() {
  if (!currentThinkingCard) return;
  const card = currentThinkingCard;
  const body = currentThinkingBody;
  const startedAt = currentThinkingStartAt;
  currentThinkingCard = null;
  currentThinkingBody = null;
  currentThinkingStartAt = 0;

  const text = (body?.textContent || "").trim();
  if (!text) {
    card.remove();
    if (activeActivityGroupRow?.isConnected) {
      const timeline = activeActivityGroupRow.querySelector(".activity-group-timeline");
      if (timeline && timeline.children.length === 0) {
        activeActivityGroupRow.remove();
        activeActivityGroupRow = null;
      } else {
        updateActivityGroupSummary(activeActivityGroupRow, true);
      }
    }
    return;
  }

  const elapsedSec = startedAt ? Math.max(0.1, (performance.now() - startedAt) / 1000) : 0;
  card.dataset.state = "done";
  if (elapsedSec > 0) card.dataset.durationSec = elapsedSec.toFixed(1);
  const labelEl = card.querySelector(".thinking-label");
  if (labelEl) labelEl.textContent = "已思考";
  const durEl = card.querySelector(".thinking-duration");
  if (durEl && elapsedSec > 0) durEl.textContent = `${elapsedSec.toFixed(1)}s`;
  const previewEl = card.querySelector(".thinking-live-preview");
  if (previewEl) previewEl.textContent = "";
  updateActivityGroupSummary(activeActivityGroupRow, true);
}

function collapseAndSealActivityGroup() {
  finishCurrentThinking();
  if (!activeActivityGroupRow?.isConnected) {
    activeActivityGroupRow = null;
    return;
  }
  const timeline = activeActivityGroupRow.querySelector(".activity-group-timeline");
  if (!timeline || timeline.children.length === 0) {
    activeActivityGroupRow.remove();
    activeActivityGroupRow = null;
    return;
  }
  updateActivityGroupSummary(activeActivityGroupRow, false);
  const group = activeActivityGroupRow.querySelector(".activity-group");
  const head = activeActivityGroupRow.querySelector(".activity-group-head");
  group?.classList.remove("expanded");
  head?.setAttribute("aria-expanded", "false");
  activeActivityGroupRow = null;
}

function groupConsecutiveHistorySteps(page) {
  const children = [...page.children];
  let run = [];
  const flushRun = () => {
    if (run.length === 0) return;
    const first = run[0];
    const groupRow = createActivityGroupElement(false);
    const timeline = groupRow.querySelector(".activity-group-timeline");
    run.forEach((stepRow) => {
      const card = stepRow.querySelector(".thinking, .tool-card");
      if (card) timeline.appendChild(card);
    });
    if (timeline.children.length > 0) {
      updateActivityGroupSummary(groupRow, false);
      page.insertBefore(groupRow, first);
    }
    run.forEach((stepRow) => stepRow.remove());
    run = [];
  };
  children.forEach((child) => {
    if (child.classList?.contains("history-step-row")) run.push(child);
    else flushRun();
  });
  flushRun();
}

function appendAiText(delta) {
  activeReadBatch = null;
  finishCurrentThinking();
  ensureAiBlock();
  currentAiText += delta;
  const visible = stripPlanPayload(currentAiText);
  if (visible.trim()) {
    if (!currentAiHasContent) {
      collapseAndSealActivityGroup();
      const status = currentAiRow.querySelector(".ai-status span:last-child");
      if (status) status.textContent = "正在回复…";
    }
    currentAiHasContent = true;
  }
  renderSegments(currentAiTextEl, visible, true);
  scrollToBottom();
}

function appendThinking(delta) {
  activeReadBatch = null;
  ensureAiBlock();
  // 保护：一旦正文已开始，后续 delta 不再归入 thinking
  // （某些模型流式事件顺序可能把正文误标为 thinking）
  if (currentAiHasContent) {
    appendAiText(delta);
    return;
  }
  if (!currentThinkingBody) {
    const timeline = ensureActivityGroup();
    const det = document.createElement("div");
    det.className = "thinking";
    det.dataset.state = "thinking";
    det.innerHTML = `
      <button class="thinking-head" type="button" aria-expanded="false">
        <span class="thinking-chevron" aria-hidden="true">${UI_STEP_CHEVRON_SVG}</span>
        <span class="thinking-pulse" aria-hidden="true"></span>
        <span class="thinking-label">正在思考</span>
        <span class="thinking-duration">0.1s</span>
        <span class="thinking-live-preview"></span>
      </button>
      <div class="thinking-body"></div>`;
    timeline.appendChild(det);
    currentThinkingCard = det;
    currentThinkingBody = det.querySelector(".thinking-body");
    currentThinkingStartAt = performance.now();
  }
  if (!currentThinkingBody.firstChild) currentThinkingBody.append(document.createTextNode(""));
  currentThinkingBody.firstChild.appendData(delta);
  if (currentThinkingCard) {
    const previewEl = currentThinkingCard.querySelector(".thinking-live-preview");
    if (previewEl) previewEl.textContent = extractLiveThinkingSnippet(currentThinkingBody.textContent);
    const durEl = currentThinkingCard.querySelector(".thinking-duration");
    if (durEl && currentThinkingStartAt) {
      durEl.textContent = `${Math.max(0.1, (performance.now() - currentThinkingStartAt) / 1000).toFixed(1)}s`;
    }
  }
  updateActivityGroupSummary(activeActivityGroupRow, true);
  scrollToBottom();
}

// 结束当前 AI 消息
function finalizeAiBlock({ clearPendingStatus = true } = {}) {
  streamBuffer.flush();
  if (clearPendingStatus) clearAgentStartingStatus();
  finishCurrentThinking();
  if (currentAiRow) {
    const completedRow = currentAiRow;
    renderAssistantContent(currentAiTextEl, currentAiText);
    completedRow.querySelector(".stream-wait-notice")?.remove();
    const status = completedRow.querySelector(".ai-status");
    if (status) status.remove(); // 完成后移除状态行
    const visibleText = stripPlanPayload(currentAiText).trim();
    const hasVisualMedia = Boolean(completedRow.querySelector(".reply-media-gallery, .reply-media-card"));
    if (!visibleText && !hasVisualMedia) {
      completedRow.remove();
    } else {
      lastFinalizedAiRow = completedRow;
    }
  }
  currentAiRow = null;
  currentAiTextEl = null;
  currentAiText = "";
  currentThinkingBody = null;
  currentThinkingCard = null;
  currentThinkingStartAt = 0;
  currentAiHasContent = false;
  scrollToBottom();
}

/* ---------------- 工具调用步骤 ---------------- */
const TOOL_SVG_ICONS = {
  terminal: `<svg viewBox="0 0 18 18" fill="none"><rect x="2.2" y="3.2" width="13.6" height="11.6" rx="2.2" stroke="currentColor" stroke-width="1.5"/><path d="M5.4 7.1 7.6 9.1 5.4 11.1M9.2 11.1h3.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  read: `<svg viewBox="0 0 18 18" fill="none"><path d="M4.5 2.5h5.8l3.2 3.2v9.8a1.2 1.2 0 0 1-1.2 1.2H4.5a1.2 1.2 0 0 1-1.2-1.2V3.7a1.2 1.2 0 0 1 1.2-1.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M10.1 2.7v3.2h3.2M6.2 9.2h5.6M6.2 12h4.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  write: `<svg viewBox="0 0 18 18" fill="none"><path d="M4.5 2.5h5.8l3.2 3.2v9.8a1.2 1.2 0 0 1-1.2 1.2H4.5a1.2 1.2 0 0 1-1.2-1.2V3.7a1.2 1.2 0 0 1 1.2-1.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M9 8.1v4.4M6.8 10.3h4.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  edit: `<svg viewBox="0 0 18 18" fill="none"><path d="M11.7 3.2a1.7 1.7 0 0 1 2.4 2.4l-7.2 7.2-3 .7.7-3 7.1-7.3Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M10.4 4.5l2.4 2.4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>`,
  grep: `<svg viewBox="0 0 18 18" fill="none"><circle cx="8" cy="8" r="4.6" stroke="currentColor" stroke-width="1.55"/><path d="m11.5 11.5 3.6 3.6" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg>`,
  find: `<svg viewBox="0 0 18 18" fill="none"><path d="M2.5 5.2a1.5 1.5 0 0 1 1.5-1.5h3l1.3 1.5h5.2a1.5 1.5 0 0 1 1.5 1.5v5.8a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="9.2" cy="9.5" r="2.1" stroke="currentColor" stroke-width="1.4"/><path d="m10.8 11.1 1.3 1.3" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>`,
  list: `<svg viewBox="0 0 18 18" fill="none"><path d="M6.2 5h8.6M6.2 9h8.6M6.2 13h6.6" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/><circle cx="3.6" cy="5" r="1" fill="currentColor"/><circle cx="3.6" cy="9" r="1" fill="currentColor"/><circle cx="3.6" cy="13" r="1" fill="currentColor"/></svg>`,
  search: `<svg viewBox="0 0 18 18" fill="none"><circle cx="9" cy="9" r="6.3" stroke="currentColor" stroke-width="1.5"/><path d="M2.9 9h12.2M9 2.7c1.9 1.7 2.8 3.9 2.8 6.3s-.9 4.6-2.8 6.3C7.1 13.6 6.2 11.4 6.2 9S7.1 4.4 9 2.7Z" stroke="currentColor" stroke-width="1.4"/></svg>`,
  diagram: `<svg viewBox="0 0 18 18" fill="none"><rect x="2.5" y="2.8" width="4.8" height="3.8" rx="1.1" stroke="currentColor" stroke-width="1.45"/><rect x="10.7" y="11.4" width="4.8" height="3.8" rx="1.1" stroke="currentColor" stroke-width="1.45"/><rect x="10.7" y="2.8" width="4.8" height="3.8" rx="1.1" stroke="currentColor" stroke-width="1.45"/><path d="M7.3 4.7h3.4M4.9 6.6v6.7h5.8" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  bot: `<svg viewBox="0 0 18 18" fill="none"><path d="M9 2.5v2.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><rect x="3.2" y="4.8" width="11.6" height="9.4" rx="2.6" stroke="currentColor" stroke-width="1.5"/><circle cx="6.8" cy="9.4" r="1" fill="currentColor"/><circle cx="11.2" cy="9.4" r="1" fill="currentColor"/><path d="M6.8 12h4.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  cua: `<svg viewBox="0 0 18 18" fill="none"><rect x="2.2" y="3" width="13.6" height="9.4" rx="1.8" stroke="currentColor" stroke-width="1.45"/><path d="M6.2 15h5.6M9 12.4V15" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/><path d="M7.6 5.9 11.4 8.2l-1.9.4-.6 1.8-1.3-4.5Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>`,
  ssh: `<svg viewBox="0 0 18 18" fill="none"><rect x="2.2" y="3" width="13.6" height="12" rx="2.2" stroke="currentColor" stroke-width="1.45"/><path d="M5.4 6.8 7.6 9l-2.2 2.2M9 11.4h3.6" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  generic: `<svg viewBox="0 0 18 18" fill="none"><path d="M11.6 3.5a3.3 3.3 0 0 0-4 4.2l-4 4a1.4 1.4 0 1 0 2 2l4-4a3.3 3.3 0 0 0 4.2-4L12 7.5l-1.5-1.5 1.1-2.5Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/></svg>`,
};

const TOOL_PRESENTATION = {
  bash: { label: "终端", icon: TOOL_SVG_ICONS.terminal, kind: "terminal", running: "正在运行", done: "运行了命令" },
  read: { label: "读取文件", icon: TOOL_SVG_ICONS.read, kind: "read", running: "正在读取", done: "读取了文件" },
  write: { label: "创建文件", icon: TOOL_SVG_ICONS.write, kind: "write", running: "正在创建", done: "创建了文件" },
  edit: { label: "编辑文件", icon: TOOL_SVG_ICONS.edit, kind: "edit", running: "正在编辑", done: "编辑了文件" },
  grep: { label: "搜索代码", icon: TOOL_SVG_ICONS.grep, kind: "grep", running: "正在搜索代码", done: "搜索了代码" },
  invoke_bot: { label: "协作 Bot", icon: TOOL_SVG_ICONS.bot, kind: "bot", running: "正在唤醒协作 Bot", done: "调用了协作 Bot" },
  find: { label: "查找文件", icon: TOOL_SVG_ICONS.find, kind: "find", running: "正在查找文件", done: "查找了文件" },
  ls: { label: "浏览文件", icon: TOOL_SVG_ICONS.list, kind: "list", running: "正在浏览文件", done: "浏览了文件" },
  web_search: { label: "联网搜索", icon: TOOL_SVG_ICONS.search, kind: "search", running: "正在联网搜索", done: "已联网搜索" },
  searxng_search: { label: "本地搜索", icon: TOOL_SVG_ICONS.search, kind: "search", running: "正在搜索本地引擎", done: "搜索了本地引擎" },
  "byted-web-search": { label: "联网搜索", icon: TOOL_SVG_ICONS.search, kind: "search", running: "正在联网搜索", done: "已联网搜索" },
  web_fetch: { label: "访问网页", icon: TOOL_SVG_ICONS.search, kind: "search", running: "正在访问网页", done: "访问了网页" },
  activate_automation_tools: { label: "启用自动化工具", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在启用自动化工具", done: "启用了自动化工具" },
  cua_screenshot: { label: "截取屏幕", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在截取屏幕", done: "截取了屏幕" },
  cua_click: { label: "点击桌面", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在点击桌面", done: "点击了桌面" },
  cua_move: { label: "移动鼠标", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在移动鼠标", done: "移动了鼠标" },
  cua_drag: { label: "鼠标拖拽", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在拖拽鼠标", done: "完成了拖拽" },
  cua_scroll: { label: "滚动桌面", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在滚动画面", done: "滚动了画面" },
  cua_type: { label: "键盘输入", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在键盘输入", done: "输入了文本" },
  cua_hotkey: { label: "快捷键", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在按下快捷键", done: "按下了快捷键" },
  cua_list_windows: { label: "桌面窗口", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在获取窗口列表", done: "获取了窗口列表" },
  cua_focus_window: { label: "切换窗口", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在切换窗口", done: "切换了窗口" },
  cua_ui_tree: { label: "读取控件树", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在读取窗口控件", done: "读取了窗口控件" },
  cua_ui_act: { label: "控件直操", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在操作窗口控件", done: "操作了窗口控件" },
  cua_batch: { label: "批量操控", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在批量执行桌面操作", done: "完成了批量桌面操作" },
  cua_wait: { label: "等待响应", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在等待界面稳定", done: "等待完成" },
  ssh_status: { label: "SSH 状态", icon: TOOL_SVG_ICONS.ssh, kind: "terminal", running: "正在查询远程服务器状态", done: "查询了远程服务器状态" },
  ssh_connect: { label: "连接服务器", icon: TOOL_SVG_ICONS.ssh, kind: "terminal", running: "正在连接远程服务器", done: "连接了远程服务器" },
  ssh_disconnect: { label: "断开服务器", icon: TOOL_SVG_ICONS.ssh, kind: "terminal", running: "正在断开远程服务器", done: "断开了远程服务器" },
  ssh_exec: { label: "远程命令", icon: TOOL_SVG_ICONS.ssh, kind: "terminal", running: "正在远程执行命令", done: "远程执行了命令" },
  ssh_read_file: { label: "读取远程文件", icon: TOOL_SVG_ICONS.ssh, kind: "read", running: "正在读取远程文件", done: "读取了远程文件" },
  ssh_write_file: { label: "写入远程文件", icon: TOOL_SVG_ICONS.ssh, kind: "write", running: "正在写入远程文件", done: "写入了远程文件" },
  ssh_transfer: { label: "远程传输", icon: TOOL_SVG_ICONS.ssh, kind: "terminal", running: "正在传输文件", done: "完成了文件传输" },
  browser_open: { label: "打开网页", icon: TOOL_SVG_ICONS.search, kind: "search", running: "正在后台打开网页", done: "打开了网页" },
  browser_inspect: { label: "读取网页", icon: TOOL_SVG_ICONS.read, kind: "read", running: "正在分析网页元素", done: "读取了网页快照" },
  browser_click: { label: "点击网页", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在后台点击元素", done: "点击了网页元素" },
  browser_type: { label: "填写网页", icon: TOOL_SVG_ICONS.write, kind: "write", running: "正在后台输入文本", done: "填写了网页内容" },
  browser_press_key: { label: "网页按键", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在发送按键", done: "发送了按键" },
  browser_scroll: { label: "滚动网页", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在滚动页面", done: "滚动了网页" },
  browser_screenshot: { label: "网页截图", icon: TOOL_SVG_ICONS.cua, kind: "cua", running: "正在后台截取网页", done: "截取了网页画面" },
};

const SENSITIVE_TOOL_KEY = /api[_-]?key|token|secret|password|authorization|cookie|credential/i;

function redactToolData(value, key = "") {
  if (SENSITIVE_TOOL_KEY.test(key)) return "[已隐藏]";
  if (Array.isArray(value)) return value.map((entry) => redactToolData(entry));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([entryKey, entryValue]) => [
      entryKey,
      redactToolData(entryValue, entryKey),
    ]));
  }
  return value;
}

function redactToolText(value) {
  return String(value ?? "")
    .replace(/\b(api[_-]?key|token|secret|password|authorization|cookie)\b\s*([=:])\s*([^\s,;"'}]+)/gi, "$1$2[已隐藏]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [已隐藏]");
}

function compactToolText(value, maxLength = 180) {
  const text = redactToolText(value).replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function getToolPath(args) {
  return args?.path ?? args?.file_path ?? args?.file ?? args?.directory ?? "";
}

function isWebSearchTool(name, args) {
  const normalized = String(name ?? "").toLowerCase();
  if (normalized.includes("web") || normalized.includes("search")) return true;
  const command = String(args?.command ?? "");
  return /byted[-_ ]?web[-_ ]?search|web[-_ ]?search|web_search|联网搜索/i.test(command);
}

function isMermaidDiagramTool(name) {
  return String(name ?? "").toLowerCase() === "create_mermaid_diagram";
}

function isInternalPlanTool(name) {
  return ["plan_create", "plan_update", "plan_replan"].includes(String(name ?? ""));
}

function getToolPresentation(name, args) {
  const normalized = String(name ?? "").toLowerCase();
  if (normalized === "invoke_bot") {
    const botId = String(args?.botId ?? "").trim();
    const bot = botId ? botStudio?.getBotById?.(botId) : null;
    const title = bot?.meta?.title || botId || "协作 Bot";
    const avatar = bot?.meta?.avatar
      ? `<span class="tool-bot-avatar">${escapeHtml(bot.meta.avatar)}</span>`
      : TOOL_SVG_ICONS.bot;
    return {
      label: title,
      icon: avatar,
      kind: "bot",
      running: `正在协作 · ${title}`,
      done: `已协作 · ${title}`,
    };
  }
  if (isMermaidDiagramTool(name)) {
    return { label: "Mermaid 图表", icon: TOOL_SVG_ICONS.diagram, kind: "diagram", running: "正在生成图表", done: "已生成图表" };
  }
  if (isWebSearchTool(name, args)) return TOOL_PRESENTATION.web_search;
  return TOOL_PRESENTATION[normalized] ?? {
    label: "工具调用",
    icon: TOOL_SVG_ICONS.generic,
    kind: "generic",
    running: "正在调用工具",
    done: "调用了工具",
  };
}

function getToolSummary(name, args) {
  const normalized = String(name ?? "").toLowerCase();
  if (normalized === "invoke_bot") {
    const botId = String(args?.botId ?? "").trim();
    const bot = botId ? botStudio?.getBotById?.(botId) : null;
    const modelRef = bot?.piConfig?.model || "";
    const modelName = modelRef ? getModelDisplayNameByRef(modelRef) : "";
    const taskText = compactToolText(args?.task ?? "", 90);
    return [modelName, taskText].filter(Boolean).join(" · ") || "执行协作子任务";
  }
  if (isMermaidDiagramTool(name)) return compactToolText(args?.title ?? args?.diagramType ?? "Mermaid 图表");
  if (isWebSearchTool(name, args)) {
    return compactToolText(args?.query ?? args?.search_query ?? args?.q ?? args?.command ?? "正在查询网络");
  }
  if (normalized === "bash") return compactToolText(args?.command ?? "执行命令");
  if (["read", "write", "edit", "ls"].includes(normalized)) return compactToolText(getToolPath(args) || "未指定路径");
  if (normalized === "grep") return compactToolText((args?.pattern ?? args?.query ?? getToolPath(args)) || "搜索内容");
  if (normalized === "find") return compactToolText((args?.pattern ?? args?.query ?? getToolPath(args)) || "查找文件");
  if (normalized === "cua_click") {
    const btn = args?.button === "right" ? "右键 " : Number(args?.clicks) >= 2 ? "双击 " : "";
    return `${btn}(${Math.round(Number(args?.x) || 0)}, ${Math.round(Number(args?.y) || 0)})`;
  }
  if (normalized === "cua_move") return `(${Math.round(Number(args?.x) || 0)}, ${Math.round(Number(args?.y) || 0)})`;
  if (normalized === "cua_drag") return `(${Math.round(Number(args?.fromX) || 0)}, ${Math.round(Number(args?.fromY) || 0)}) → (${Math.round(Number(args?.toX) || 0)}, ${Math.round(Number(args?.toY) || 0)})`;
  if (normalized === "cua_scroll") return Number(args?.deltaY) > 0 ? "向上滚动" : "向下滚动";
  if (normalized === "cua_type") return compactToolText(args?.text ?? "", 40) || "输入文本";
  if (normalized === "cua_hotkey") return compactToolText(args?.keys ?? "", 40) || "快捷键";
  if (normalized === "cua_focus_window") return compactToolText(args?.title ?? args?.processName ?? args?.hwnd ?? "目标窗口", 40);
  if (normalized === "cua_ui_tree") return compactToolText(args?.query ?? args?.windowTitle ?? args?.processName ?? "前台窗口控件树", 40);
  if (normalized === "cua_ui_act") {
    const act = args?.action === "type" ? `输入「${compactToolText(args?.text ?? "", 18)}」` : "点击";
    return compactToolText(`${act} ${args?.name ?? args?.controlType ?? "控件"}`, 48);
  }
  if (normalized === "cua_batch") {
    const count = Array.isArray(args?.actions) ? args.actions.length : 0;
    return count ? `连续执行 ${count} 步桌面动作` : "批量桌面操作";
  }
  if (normalized === "cua_wait") return `${Number(args?.ms) || 800}ms`;
  if (normalized === "cua_screenshot") return "获取桌面画面";
  if (normalized === "cua_list_windows") return "枚举可见窗口";
  if (normalized === "ssh_status") return "查看当前连接与已保存服务器";
  if (normalized === "ssh_connect") return compactToolText(args?.query ?? args?.serverId ?? "默认已保存服务器", 80);
  if (normalized === "ssh_disconnect") return "断开当前 SSH 会话";
  if (normalized === "ssh_exec") return compactToolText(args?.command ?? "执行远程命令", 120);
  if (normalized === "ssh_read_file" || normalized === "ssh_write_file") return compactToolText(args?.remotePath ?? "未指定远程路径", 120);
  if (normalized === "ssh_transfer") {
    const dir = args?.direction === "download" ? "下载" : "上传";
    return compactToolText(`${dir} ${args?.localPath ?? ""} ⇄ ${args?.remotePath ?? ""}`, 120);
  }
  if (normalized === "browser_open") return compactToolText(args?.url ?? "打开网页", 120);
  if (normalized === "browser_inspect") return "采集页面快照与元素引用";
  if (normalized === "browser_click") return compactToolText(args?.ref ?? args?.selector ?? "目标元素", 80);
  if (normalized === "browser_type") return compactToolText(`${args?.ref ?? args?.selector ?? "输入框"} · ${args?.text ?? ""}`, 100);
  if (normalized === "browser_press_key") return compactToolText(args?.key ?? "按键", 40);
  if (normalized === "browser_scroll") return compactToolText(args?.direction ?? "bottom", 40);
  if (normalized === "browser_screenshot") return "后台截取当前页面";
  return compactToolText((args?.query ?? args?.command ?? getToolPath(args)) || normalized || "执行操作");
}

function formatToolInput(args) {
  if (args === undefined) return "";
  try {
    return JSON.stringify(redactToolData(args), null, 2);
  } catch {
    return redactToolText(args);
  }
}

function formatToolOutput(result) {
  const text = redactToolText(result);
  return text.length > 3000 ? `${text.slice(0, 3000)}\n...（已截断）` : text;
}

function getToolCardParent() {
  finishCurrentThinking();
  return ensureActivityGroup();
}

function renderMermaidToolCard(card, args) {
  if (!mermaidDiagramEnabled) return;
  const source = String(args?.code ?? "").trim();
  if (!source) return;
  const previous = card.querySelector(".mermaid-diagram");
  if (previous?.dataset.source === source) return;
  previous?.remove();
  const diagram = createMermaidDiagram(source, String(args?.title ?? "Mermaid 图表").trim() || "Mermaid 图表");
  diagram.dataset.source = source;
  card.appendChild(diagram);
}

function renderReadBatch(batch) {
  const entries = [...batch._readEntries.values()];
  const runningCount = entries.filter((entry) => entry.status === "running").length;
  const errorCount = entries.filter((entry) => entry.status === "error").length;
  const blockedCount = entries.filter((entry) => entry.status === "blocked").length;
  const executedCount = entries.length - blockedCount;
  const action = batch.querySelector(".tool-action");
  action.textContent = runningCount
    ? `正在读取 ${runningCount} 个文件`
    : errorCount ? `读取 ${executedCount} 个文件（${errorCount} 个失败）`
    : executedCount ? `读取了 ${executedCount} 个文件` : "读取已阻止";
  const summaryEl = batch.querySelector(".tool-summary");
  if (summaryEl) {
    const names = entries.map((e) => {
      const raw = getToolSummary("read", e.args);
      return raw ? raw.split(/[\\/]/).pop() : "";
    }).filter(Boolean);
    const preview = names.slice(0, 2).join(", ") + (names.length > 2 ? ` 等 ${names.length} 个` : "");
    summaryEl.textContent = preview;
    summaryEl.hidden = !preview;
  }
  batch.dataset.status = runningCount ? "running" : errorCount ? "error" : executedCount ? "done" : "blocked";
  batch.dataset.blockedCount = String(blockedCount);
  batch.title = `Pi 工具：读取 ${entries.length} 个文件`;
  updateActivityGroupSummary(batch.closest(".activity-row"), runningCount > 0);

  const body = batch.querySelector(".tool-body");
  body.textContent = "";
  entries.forEach((entry, index) => {
    const section = document.createElement("section");
    section.className = "tool-batch-entry";
    const label = document.createElement("div");
    label.className = "tool-detail-label";
    label.textContent = `文件 ${index + 1} · ${getToolSummary("read", entry.args)}`;
    section.appendChild(label);
    if (entry.args !== undefined) {
      const input = document.createElement("pre");
      input.textContent = formatToolInput(entry.args);
      section.appendChild(input);
    }
    if (entry.result !== undefined) {
      const output = document.createElement("pre");
      output.textContent = formatToolOutput(entry.result);
      section.appendChild(output);
    }
    body.appendChild(section);
  });
}

function addReadBatchItem(id, status, { args, result } = {}) {
  hidePlaceholder();
  let reference = readToolEntries.get(id);
  let batch = reference?.batch;
  let entry = reference?.entry;
  if (!batch?.isConnected) {
    batch = activeReadBatch?.isConnected ? activeReadBatch : null;
  }
  if (!batch) {
    batch = document.createElement("div");
    batch.className = "tool-card tool-read-batch";
    batch._readEntries = new Map();
    batch.innerHTML = `
      <button class="tool-head" type="button" aria-expanded="false">
        <span class="tool-icon" aria-hidden="true">${TOOL_SVG_ICONS.read}</span>
        <span class="tool-action"></span>
        <span class="tool-summary" hidden></span>
      </button>
      <div class="tool-body"></div>`;
    getToolCardParent().appendChild(batch);
    activeReadBatch = batch;
  }
  if (!entry) {
    entry = { args, result, status };
    batch._readEntries.set(id, entry);
    readToolEntries.set(id, { batch, entry });
  } else {
    if (args !== undefined) entry.args = args;
    if (result !== undefined) entry.result = result;
    entry.status = status;
  }
  renderReadBatch(batch);
  scheduleToolScroll();
}

function addToolCard(id, name, status, { args, result } = {}) {
  clearAgentStartingStatus();
  hidePlaceholder();
  let card = chatEl.querySelector(`[data-tool-id="${CSS.escape(String(id))}"]`);
  const toolArgs = args ?? card?._toolArgs;
  const presentation = getToolPresentation(name, toolArgs);
  if (presentation.kind === "read") {
    addReadBatchItem(id, status, { args, result });
    return;
  }
  activeReadBatch = null;
  if (!card) {
    card = document.createElement("div");
    card.className = `tool-card tool-${presentation.kind}`;
    card.dataset.toolId = id;
    card.innerHTML = `
      <button class="tool-head" type="button" aria-expanded="false">
        <span class="tool-icon" aria-hidden="true"></span>
        <span class="tool-action"></span>
        <span class="tool-summary"></span>
      </button>
      <div class="tool-body">
        <section class="tool-detail tool-input-detail" hidden>
          <div class="tool-detail-label">输入</div>
          <pre class="tool-input"></pre>
        </section>
        <section class="tool-detail tool-output-detail" hidden>
          <div class="tool-detail-label">输出</div>
          <pre class="tool-output"></pre>
        </section>
      </div>`;
    getToolCardParent().appendChild(card);
  }
  // A live result can arrive while the user is reading the input.
  card.className = `tool-card tool-${presentation.kind}${card.classList.contains("expanded") ? " expanded" : ""}`;
  card.dataset.toolName = name;
  card.querySelector(".tool-icon").innerHTML = presentation.icon;
  const isRunning = status === "running";
  card.querySelector(".tool-action").textContent = isRunning
    ? presentation.running
    : status === "blocked" ? `${presentation.label}已阻止` : status === "error" ? `${presentation.label}失败` : presentation.done;
  const summary = card.querySelector(".tool-summary");
  const baseSummary = getToolSummary(name, toolArgs);
  const errLine = status === "error" && result !== undefined ? extractCompactErrorLine(result) : "";
  const finalSummary = errLine ? (baseSummary ? `${baseSummary} · ${errLine}` : errLine) : baseSummary;
  summary.textContent = finalSummary;
  summary.hidden = !finalSummary;
  card.title = `Pi 工具：${name}`;
  if (args !== undefined) {
    card._toolArgs = args;
    const inputDetail = card.querySelector(".tool-input-detail");
    inputDetail.hidden = false;
    inputDetail.querySelector(".tool-input").textContent = formatToolInput(args);
  }
  card.dataset.status = status;
  if (result !== undefined) {
    const outputDetail = card.querySelector(".tool-output-detail");
    outputDetail.hidden = false;
    outputDetail.querySelector(".tool-output").textContent = formatToolOutput(result);
    if (presentation.kind === "diagram" && status === "done") renderMermaidToolCard(card, card._toolArgs ?? toolArgs);
    if ((presentation.kind === "write" || presentation.kind === "edit") && status === "done") {
      const artifactPath = (card._toolArgs ?? toolArgs)?.path || (card._toolArgs ?? toolArgs)?.filePath;
      if (artifactPath) currentTurnArtifactRefs.add(String(artifactPath));
    }
  }
  updateActivityGroupSummary(card.closest(".activity-row"), isRunning);
  scheduleToolScroll();
}

function addLog(text, level = "info") {
  const method = level === "error" ? "error" : level === "warn" ? "warn" : "info";
  console[method](`[Pi Agent] ${text}`);
}

function errorScopeKey() {
  return String(renderedChatTaskId || activeTaskId || "global");
}

function normalizeErrorText(value) {
  return String(value ?? "")
    .replace(/Error invoking remote method '[^']+':\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function addError(text, recoveryHint = "") {
  clearAgentStartingStatus();
  hidePlaceholder();
  const message = normalizeErrorText(text);
  if (!message) return;
  const key = `${errorScopeKey()}::${message.slice(0, 500).toLowerCase()}`;
  const now = Date.now();
  const previous = errorNoticeByKey.get(key);
  if (previous && now - previous.lastSeenAt <= ERROR_DEDUPE_WINDOW_MS && previous.el.isConnected) {
    previous.lastSeenAt = now;
    if (recoveryHint) previous.hint = recoveryHint;
    else if (!previous.hint) previous.count += 1;
    const bar = previous.el.querySelector(".error-bar");
    if (bar) {
      bar.textContent = previous.hint ? `⚠️ ${message} · ${previous.hint}` : `⚠️ ${message}（已合并 ${previous.count} 次）`;
    }
    return previous.el;
  }

  const el = document.createElement("div");
  el.className = "msg-row assistant";
  el.innerHTML = `<div class="msg-inner"><div class="error-bar"></div></div>`;
  el.querySelector(".error-bar").textContent = `⚠️ ${message}${recoveryHint ? ` · ${recoveryHint}` : ""}`;
  chatEl.appendChild(el);
  errorNoticeByKey.set(key, { el, count: 1, lastSeenAt: now, hint: recoveryHint });
  scrollToBottom();
  return el;
}

function retryScopeKey() {
  return errorScopeKey();
}

function retryReasonLabel(errorMessage) {
  return /heap_pressure|memory pressure|\b503\b/i.test(String(errorMessage ?? ""))
    ? "服务暂时内存压力较高"
    : "服务暂时繁忙";
}

function showRetryNotice(event) {
  hidePlaceholder();
  const key = retryScopeKey();
  let entry = retryNoticeByTask.get(key);
  if (!entry || !entry.el.isConnected) {
    const el = document.createElement("div");
    el.className = "msg-row assistant";
    el.innerHTML = `<div class="msg-inner"><div class="retry-bar" role="status"></div></div>`;
    chatEl.appendChild(el);
    entry = { el };
    retryNoticeByTask.set(key, entry);
  }
  const attempt = Number(event.attempt) || 1;
  const maxAttempts = Number(event.maxAttempts) || 3;
  const delaySeconds = Math.max(1, Math.ceil((Number(event.delayMs) || 0) / 1000));
  const reason = retryReasonLabel(event.errorMessage);
  entry.el.classList.remove("retry-success", "retry-failed");
  entry.el.querySelector(".retry-bar").textContent = `${reason}，正在自动重试（${attempt}/${maxAttempts}），${delaySeconds} 秒后继续`;
  scrollToBottom();
}

function finishRetryNotice(event) {
  const key = retryScopeKey();
  const entry = retryNoticeByTask.get(key);
  if (!entry || !entry.el.isConnected) return;
  const bar = entry.el.querySelector(".retry-bar");
  if (event.success) {
    entry.el.classList.add("retry-success");
    bar.textContent = `服务已恢复，自动重试成功（${Number(event.attempt) || 1} 次）`;
    window.setTimeout(() => {
      entry.el.remove();
      if (retryNoticeByTask.get(key) === entry) retryNoticeByTask.delete(key);
    }, 2200);
  } else {
    entry.el.classList.add("retry-failed");
    bar.textContent = "自动重试未完成，正在显示最终错误";
    window.setTimeout(() => {
      entry.el.remove();
      if (retryNoticeByTask.get(key) === entry) retryNoticeByTask.delete(key);
    }, 1800);
  }
}

function isExpectedAbortMessage(value) {
  return /request was aborted|operation was aborted|aborterror/i.test(String(value ?? ""));
}

/* ---------------- 展开/折叠管理器（思考、工具调用、联网搜索） ---------------- */
const expandedDetail = ".tool-card.expanded, .thinking.expanded";

// IntersectionObserver：展开卡片的内容滚出视口上方时自动折叠
const cardCollapseObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting && entry.boundingClientRect.height > 0 && entry.boundingClientRect.bottom <= 0) {
      collapseCard(entry.target);
    }
  }
}, { root: null, rootMargin: "0px" });

let pendingDetailScroll = 0;
function expandCard(card, body) {
  const previous = chatEl.querySelector(expandedDetail);
  if (previous) collapseCard(previous);
  card.classList.add("expanded");
  const head = card.querySelector(".tool-head, .thinking-head");
  head?.setAttribute("aria-expanded", "true");
  if (body) cardCollapseObserver.observe(card);
  // Coalesce fast switches. No intermediate full-height measurements.
  if (previous) {
    cancelAnimationFrame(pendingDetailScroll);
    pendingDetailScroll = requestAnimationFrame(() => {
      if (chatEl.contains(card) && card.classList.contains("expanded"))
        head?.scrollIntoView({block:"nearest",behavior:"instant"});
    });
  }
}

function collapseCard(card) {
  cardCollapseObserver.unobserve(card);
  card.classList.remove("expanded");
  card.querySelector(".tool-head, .thinking-head")?.setAttribute("aria-expanded", "false");
}

// 统一事件委托：避免历史恢复、缓存恢复与实时流式卡片重复绑定点击事件
chatEl?.addEventListener("click", (event) => {
  const groupHead = event.target.closest(".activity-group-head");
  if (groupHead) {
    const group = groupHead.closest(".activity-group");
    if (!group) return;
    const next = !group.classList.contains("expanded");
    group.classList.toggle("expanded", next);
    groupHead.setAttribute("aria-expanded", String(next));
    return;
  }
  const toolHead = event.target.closest(".tool-card .tool-head");
  if (toolHead) {
    const card = toolHead.closest(".tool-card");
    const body = card?.querySelector(".tool-body");
    if (!card || !body) return;
    if (card.classList.contains("expanded")) collapseCard(card);
    else expandCard(card, body);
    return;
  }
  const thinkHead = event.target.closest(".thinking-head");
  if (thinkHead) {
    const card = thinkHead.closest(".thinking");
    const body = card?.querySelector(".thinking-body");
    if (!card || !body) return;
    if (card.classList.contains("expanded")) collapseCard(card);
    else expandCard(card, body);
  }
});

// 点击展开卡片 / thinking / 过程折叠组之外的任意位置 → 自动收起
document.addEventListener("click", (e) => {
  const insideGroup = e.target.closest(".activity-group");
  document.querySelectorAll(".activity-group.expanded").forEach((group) => {
    if (group === insideGroup) return;
    // 正在执行中的实时过程组不因点击空白处自动收起
    if (activeActivityGroupRow && activeActivityGroupRow.contains(group)) return;
    group.classList.remove("expanded");
    group.querySelector(".activity-group-head")?.setAttribute("aria-expanded", "false");
    group.querySelectorAll(expandedDetail).forEach((el) => {
      collapseCard(el);
    });
  });

  const inside = e.target.closest(".tool-card, .thinking, .tool-read-batch");
  if (inside) return;
  if (e.target.closest(".tool-body, .thinking-body")) return;
  chatEl.querySelectorAll(expandedDetail).forEach((el) => {
    collapseCard(el);
  });
});

/* ---------------- pi 事件 ---------------- */
function publishChatEvent(taskId, event) {
  if (!taskId || taskId === renderedChatTaskId) {
    renderChatEvent(event, taskId);
    return;
  }
  let queue = backgroundChatEvents.get(taskId);
  if (!queue) backgroundChatEvents.set(taskId, queue = []);
  // Coalesce adjacent streaming fragments to avoid keeping a DOM render per token.
  const last = queue.at(-1);
  const delta = event.assistantMessageEvent;
  const previous = last?.assistantMessageEvent;
  if (event.type === "message_update" && last?.type === event.type && delta?.delta &&
      previous?.type === delta.type && ["text_delta", "thinking_delta"].includes(delta.type)) {
    previous.delta += delta.delta;
  } else {
    queue.push(delta ? { ...event, assistantMessageEvent: { ...delta } } : event);
  }
}

function handleEvent(event) {
  if (!event?.type) return;
  const taskId = event.taskId ?? activeTaskId;
  if (event.taskId && !tasks.some((task) => task.id === taskId)) return;
  const turn = activeTurnMetrics.get(taskId);
  const stage = event.type === "desktop_run_stage" ? ({
    accepted:"准备中", preparing_attachments:"检查附件", requesting_model:"连接模型", first_thinking:"思考中",
    first_text:"生成中", waiting_slow:"等待响应", stream_timeout:"连接超时", stream_resumed:"生成中", complete:""
  })[event.stage] : event.type === "tool_execution_start" ? ({
    read:"读取文件",write:"写入文件",edit:"编辑文件",bash:"执行命令",plan_replan:"调整计划",plan_update:"更新计划"
  }[event.toolName] || "使用工具") : event.type === "auto_retry_start" ? "正在重连" :
    event.type === "message_end" && event.message?.role === "toolResult" ? "处理中" :
    event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta" ? "生成中" : undefined;
  if (stage !== undefined && stage !== workStage.get(taskId)) {
    workStage.set(taskId, stage);
    if (taskId === activeTaskId) updateComposerState();
  }
  if (event.type === "desktop_run_stage" && event.stage === "complete") {
    workStage.delete(taskId);
    if (event.resumable) resumableTasks.add(taskId);
    if (event.loopStopped) publishChatEvent(taskId,{type:'desktop_chat_error',message:'检测到重复工具调用，已停止本轮。请调整方案后再试。'});
    if (taskId === activeTaskId) scheduleChangeReviewRefresh();
    if (taskId === activeTaskId && event.verificationIssues) showToast("部分文件未通过检查，请查看工作台快照");
  }
  if (event.type === "message_start" && event.message?.role === "user") {
    const content = event.message.content;
    const text = typeof content === "string" ? content : content?.filter(c => c.type === "text").map(c => c.text).join("\n");
    const pending = pendingSteers.get(taskId);
    // The original prompt already has a row. Steers are consumed in SDK order,
    // including repeated text and commands expanded by the session.
    const headTicket = pending?.[0];
    const matchesPending = headTicket && (
      turn?.userStarted
      || headTicket.text === text
      || (headTicket.attachments?.length && (!headTicket.text || text.includes(headTicket.text)))
    );
    const ticket = matchesPending ? pending.shift() : null;
    if (pending && !pending.length) pendingSteers.delete(taskId);
    const imageParts = Array.isArray(content) ? content.filter((part) => part.type === "image") : [];
    if (turn?.userStarted || ticket) {
      if (turn) turn.turn++;
      if (text || ticket) publishChatEvent(taskId, { type: "desktop_steer", text, ticket, parts: imageParts });
    }
    if (turn && !turn.userStarted && imageParts.length) {
      publishChatEvent(taskId, { type: "desktop_sent_images", turn, parts: imageParts });
    }
    if (turn) turn.userStarted = true;
  }
  if (event.type === "sub_bot_progress") {
    if (turn) updateBotProgress(turn, event);
    if (taskId === activeTaskId) updateComposerState();
    return;
  }
  switch (event.type) {
    case "desktop_run_stage":
      recordRunStageMetrics(event, taskId);
      if (event.stage === "complete" && turn?.agentEnded && event.status === "completed") finishTurnMetrics(taskId);
      if (!RUN_STAGE_LABELS[event.stage] && !["stream_resumed", "complete"].includes(event.stage)) return;
      break;
    case "agent_start":
      if (queuedTasks.delete(taskId)) renderTaskList();
      streamPendingTaskIds.delete(taskId);
      if (turn) turn.agentStarted = true;
      markTaskStreaming(taskId, true);
      break;
    case "message_end": {
      const message = event.message;
      if (message?.role === "assistant" && turn) {
        if (message.stopReason !== "error" && message.stopReason !== "aborted") turn.naming?.reply(message.content);
        recordTurnUsage(turn.usage, message.usage);
      } else if (message?.role === "toolResult" && turn) {
        const executionTitle = turn.naming?.result(message);
        const path = turn.writes.get(message.toolCallId);
        if (path && !message.isError && message.applePiExecuted !== false) turn.outputs.add(path);
        turn.writes.delete(message.toolCallId);
        if (executionTitle) applyAutomaticTitle(tasks.find(task => task.id === taskId), executionTitle);
        recordToolCall(turn.usage, message.toolCallId, message.toolName, message.isError ? "error" : "done", message.content, message.applePiExecuted);
      }
      break;
    }
    case "tool_execution_start":
      turn?.naming?.start(event.toolCallId, event.toolName, event.args);
      if (turn && ["write", "edit"].includes(event.toolName))
        turn.writes.set(event.toolCallId, event.args?.path || event.args?.filePath);
      if (turn) recordToolCall(turn.usage, event.toolCallId, event.toolName);
      break;
    case "agent_end":
      if (turn) turn.agentEnded = !event.willRetry;
      clearToolApprovals(taskId);
      break;
    case "desktop_soft_compaction":
    case "message_start":
    case "message_update":
    case "auto_retry_start":
    case "auto_retry_end":
    case "compaction_start":
    case "compaction_end":
      break;
    default:
      return;
  }
  publishChatEvent(taskId, event);
  if (event.type === "agent_end" && turn?.agentEnded && turn.outcome === "completed") finishTurnMetrics(taskId);
}

function renderChatEvent(event, taskId) {
  if (event.type !== "message_update") streamBuffer.flush();
  switch (event.type) {
    case "desktop_queued_message":
      event.turn.userRow = addUserMsg(event.text, event.turn.draft.attachments, event.turn.draft.tags);
      showAgentStartingStatus();
      break;
    case "desktop_sent_images":
      if (event.turn.userRow) void chatImages.bindSent(event.turn.userRow, event.parts, currentTask())
        .catch(() => showToast("图片暂时只能从原文件打开"));
      break;
    case "desktop_pending_steer": {
      const ticket = event.ticket;
      if (ticket.failed) break;
      ticket.row = addUserMsg(ticket.text, ticket.attachments || [], [], true);
      ticket.row.classList.toggle("steer-pending", !ticket.ended);
      ticket.note = document.createElement("small");
      ticket.note.className = "steer-status";
      ticket.note.setAttribute("role", "status");
      ticket.note.textContent = ticket.ended ? "本轮已结束，未确认接收" : "等待当前步骤完成";
      ticket.row.querySelector(".msg-inner").append(ticket.note);
      scrollToBottom({force:true});
      break;
    }
    case "desktop_steer":
      finalizeAiBlock({ clearPendingStatus: false });
      if (event.ticket?.row) {
        collapseAndSealActivityGroup();
        event.ticket.note.remove();
        event.ticket.row.classList.remove("steer-pending");
        if (event.parts?.length) {
          void chatImages.bindSent(event.ticket.row, event.parts, currentTask())
            .catch(() => showToast("图片暂时只能从原文件打开"));
        }
        scrollToBottom();
      } else addUserMsg(event.text);
      break;
    case "desktop_run_stage":
      handleDesktopRunStage(event);
      break;
    case "desktop_soft_compaction":
      handleSoftCompactionEvent(event);
      break;
    case "desktop_turn_metrics":
      appendTurnMetrics(event.metrics);
      break;
    case "desktop_chat_error":
      addError(event.message, event.recoveryHint);
      break;
    case "desktop_rejected_turn":
      (event.userRow ?? event.turn?.userRow)?.remove();
      finalizeAiBlock();
      if (!chatEl.querySelector(".msg-row")) {
        placeholderEl.style.display = "";
        if (!chatEl.contains(placeholderEl)) chatEl.append(placeholderEl);
      }
      break;
    case "message_start":
      if (event.message?.role === "assistant") finalizeAiBlock({ clearPendingStatus: false });
      break;
    case "message_update": {
      const ev = event.assistantMessageEvent;
      if (ev?.type === "text_delta" || ev?.type === "thinking_delta") streamBuffer.push(ev.type, ev.delta);
      break;
    }
    case "message_end": {
      const msg = event.message;
      if (msg?.role === "assistant") {
        chatEl.querySelector(":scope > .stream-wait-notice")?.remove();
        const parts = Array.isArray(msg.content) ? msg.content : [];
        const text = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");
        const assistantImgs = parts.filter((part) => part?.type === "image" && typeof part.data === "string" && part.data.length > 0);
        if (text.length > currentAiText.length && text.startsWith(currentAiText)) appendAiText(text.slice(currentAiText.length));
        if (assistantImgs.length) {
          ensureAiBlock();
          replyMedia.appendBinaryImages(currentAiTextEl, assistantImgs, currentTask());
        }
        finalizeAiBlock();
      } else if (msg?.role === "toolResult") {
        const name = msg.toolName ?? "tool";
        if (isInternalPlanTool(name)) break;
        const parts = Array.isArray(msg.content) ? msg.content : [];
        const text = parts.filter((c) => c.type === "text").map((c) => c.text).join("\n");
        const callId = msg.toolCallId ?? `t-${Date.now()}`;
        const blocked = (msg.isError || msg.applePiExecuted === false) && isBlockedToolResult(msg.applePiExecuted, msg.content);
        addToolCard(callId, name, blocked ? "blocked" : msg.isError ? "error" : "done", {
          result: text || (msg.isError ? "(错误)" : "(无输出)"),
        });
        if (!msg.isError) {
          const cardEl = typeof CSS?.escape === "function"
            ? chatEl.querySelector(`[data-tool-id="${CSS.escape(String(callId))}"]`)
            : null;
          for (const imgPath of extractImagePathsFromTool(name, cardEl?._toolArgs, text)) {
            currentTurnArtifactRefs.add(imgPath);
          }
          if (!isInternalScreenshotTool(name)) {
            const toolImgs = parts.filter((part) => part?.type === "image" && typeof part.data === "string" && part.data.length > 0);
            if (toolImgs.length) currentTurnBinaryImages.push(...toolImgs);
          }
        }
      }
      break;
    }
    case "tool_execution_start":
      if (!isInternalPlanTool(event.toolName)) {
        addToolCard(event.toolCallId ?? `t-${Date.now()}`, event.toolName ?? "tool", "running", {
          args: event.args ?? {},
        });
      }
      break;
    case "auto_retry_start":
      showRetryNotice(event);
      break;
    case "auto_retry_end":
      finishRetryNotice(event);
      break;
    case "agent_end":
      finalizeAiBlock();
      collapseAndSealActivityGroup();
      if (currentTurnBinaryImages.length > 0) {
        let targetRow = lastFinalizedAiRow?.isConnected ? lastFinalizedAiRow : null;
        if (!targetRow) {
          hidePlaceholder();
          targetRow = document.createElement("div");
          targetRow.className = "msg-row assistant";
          targetRow.innerHTML = `<div class="msg-inner"><div class="ai-block"></div></div>`;
          chatEl.appendChild(targetRow);
          lastFinalizedAiRow = targetRow;
        }
        const targetHost = targetRow.querySelector(".ai-block") || targetRow;
        replyMedia.appendBinaryImages(targetHost, currentTurnBinaryImages, currentTask());
        currentTurnBinaryImages = [];
      }
      if (botStudio && lastFinalizedAiRow?.isConnected && (currentTurnArtifactRefs.size > 0 || lastFinalizedAiRow.querySelector(".inline-link.file-link"))) {
        const refs = [...currentTurnArtifactRefs];
        currentTurnArtifactRefs.clear();
        botStudio.attachDeliverablesTray(lastFinalizedAiRow, refs);
      }
      lastFinalizedAiRow = null;
      activeReadBatch = null;
      readToolEntries.clear();
      scrollToBottom();
      break;
    case "compaction_start":
      contextProgress?.classList.add("is-compacting");
      compactionJustCompleted = false;
      if (contextSummary) contextSummary.textContent = event.reason === "overflow" ? "上下文溢出，正在自动压缩" : "正在自动压缩上下文";
      break;
    case "compaction_end":
      contextProgress?.classList.remove("is-compacting");
      compactionJustCompleted = !event.aborted;
      setTimeout(async () => {
        if (activeTaskId !== taskId) return;
        try { updateState(await window.piAgent.getState()); } catch { /* Keep current context display. */ }
        compactionJustCompleted = false;
      }, 800);
      break;
  }
}

/* ---------------- 状态栏 ---------------- */
function updateState(state) {
  if (!state) return;
  const taskId = state.taskId ?? activeTaskId;
  if (state.taskId && !tasks.some((task) => task.id === taskId)) return;
  const wasStreaming = isStreaming;
  const turn = activeTurnMetrics.get(taskId);
  const queued = queueInfo(state);
  const prior = queuedTasks.get(taskId);
  if (queued) queuedTasks.set(taskId, queued);
  else queuedTasks.delete(taskId);
  if (prior?.label !== queued?.label) {
    const task = tasks.find(entry => entry.id === taskId);
    if (recordQueueTransition(task, queued, turn)) saveTaskIndex().catch(() => {});
    renderTaskList();
  }
  const busy = Boolean(state.isStreaming || state.busy || queued);
  if (busy) {
    if (turn) {
      turn.seenBusyState = true;
      if (queued) turn.wasQueued = true;
    }
    markTaskStreaming(taskId, true);
  } else if (!streamPendingTaskIds.has(taskId) || turn?.outcome || turn?.seenBusyState) {
    if (turn?.agentEnded && turn.outcome === "completed") finishTurnMetrics(taskId);
    else if (turn && ["failed", "aborted", "error"].includes(turn.outcome)) discardFailedTurn(taskId, turn.outcome !== "aborted");
    markTaskStreaming(taskId, false);
    if (state.errorMessage || ["failed","cancelled","aborted"].includes(state.runStatus)) readyMessages.delete(taskId);
    else queueMicrotask(() => drainMessages(taskId));
  }
  if (state.errorMessage && (turn || state.recoveryHint) && !isExpectedAbortMessage(state.errorMessage)) {
    publishChatEvent(taskId, { type: "desktop_chat_error", message: state.errorMessage, recoveryHint: state.recoveryHint });
  }
  if (statusDot) statusDot.classList.toggle("busy", isStreaming);
  if (statusText) statusText.textContent = isStreaming ? "运行中" : "就绪";
  if (taskId === activeTaskId) {
    updateComposerState();
    if (state.executionMode) renderExecutionMode(state.executionMode);
    if (state.planPolicy) renderPlanPolicy(state.planPolicy);
    if (state.modelRef && (!modelSwitchInProgress || state.modelRef === pendingQuotaModelRef)) {
      currentModelRef = state.modelRef;
      const stateModelName = typeof state.model === "object" ? state.model?.name : "";
      showModelBadge(currentModelRef, stateModelName);
    }
    const reportedContextTokens = state.contextUsage?.tokens;
    currentContextTokens = typeof reportedContextTokens === "number" && reportedContextTokens >= 0 ? reportedContextTokens : null;
    renderContextUsage(state.contextUsage);
    renderProviderQuota(state.providerQuota, state.modelRef || state.model);
    updateThinkingLevelControl(state);
  }
  if (wasStreaming && !isStreaming && (integrationsNeedSessionRefresh || mermaidSettingsNeedSessionRefresh || cuaSettingsNeedSessionRefresh)) {
    if (isSwitchingTask) return;
    integrationsNeedSessionRefresh = false;
    mermaidSettingsNeedSessionRefresh = false;
    cuaSettingsNeedSessionRefresh = false;
    recreateActiveTaskSession().catch((error) => addError(`应用运行配置失败：${error?.message ?? error}`));
  }
}

function renderExecutionMode(mode) {
  // A saved plan-only mode from an earlier release behaves as automatic mode.
  const normalizedMode = mode === "plan" ? "auto" : mode;
  executionMode = EXECUTION_MODE_LABELS[normalizedMode] ? normalizedMode : "ask";
  const label = EXECUTION_MODE_LABELS[executionMode];
  if (executionModeLabel) executionModeLabel.textContent = label;
  if (executionModeIcon) executionModeIcon.innerHTML = EXECUTION_MODE_ICONS[executionMode] ?? EXECUTION_MODE_ICONS.ask;
  if (btnExecutionMode) {
    btnExecutionMode.title = `执行模式：${label}`;
    btnExecutionMode.setAttribute("aria-label", `执行模式：${label}`);
  }
  executionModeMenu?.querySelectorAll("[data-execution-mode]").forEach((item) => {
    item.classList.toggle("active", item.dataset.executionMode === executionMode);
  });
  document.querySelectorAll("[data-settings-execution-mode]").forEach((btn) => {
    const active = btn.dataset.settingsExecutionMode === executionMode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
  });
}

function setExecutionModeMenuOpen(open) {
  if (!btnExecutionMode || !executionModeMenu) return;
  btnExecutionMode.setAttribute("aria-expanded", String(open));
  executionModeMenu.classList.toggle("open", open);
  executionModeMenu.setAttribute("aria-hidden", String(!open));
}

function renderPlanPolicy(policy) {
  planPolicy = PLAN_POLICY_LABELS[policy] ? policy : "smart";
  const label = PLAN_POLICY_LABELS[planPolicy];
  if (planPolicyLabel) planPolicyLabel.textContent = label;
  if (btnPlanPolicy) {
    btnPlanPolicy.title = `计划策略：${label}`;
    btnPlanPolicy.setAttribute("aria-label", `计划策略：${label}`);
  }
  planPolicyMenu?.querySelectorAll("[data-plan-policy]").forEach((item) => {
    item.classList.toggle("active", item.dataset.planPolicy === planPolicy);
  });
  document.querySelectorAll("[data-settings-plan-policy]").forEach((btn) => {
    const active = btn.dataset.settingsPlanPolicy === planPolicy;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
  });
}

function setPlanPolicyMenuOpen(open) {
  if (!btnPlanPolicy || !planPolicyMenu) return;
  btnPlanPolicy.setAttribute("aria-expanded", String(open));
  planPolicyMenu.classList.toggle("open", open);
  planPolicyMenu.setAttribute("aria-hidden", String(!open));
}

const CONTEXT_RING_CIRCUMFERENCE = 43.982;
function setContextRingVisual(percentOrNull) {
  const ringFill = $("#context-ring-fill");
  const hasVal = typeof percentOrNull === "number" && Number.isFinite(percentOrNull);
  const clamped = hasVal ? Math.max(0, Math.min(percentOrNull, 100)) : 0;
  if (ringFill) {
    const visualRatio = clamped > 0 ? Math.max(0.06, clamped / 100) : 0;
    ringFill.style.strokeDashoffset = String((CONTEXT_RING_CIRCUMFERENCE * (1 - visualRatio)).toFixed(2));
  }
  contextCompression?.classList.toggle("is-warn", hasVal && clamped >= 70 && clamped < 88);
  contextCompression?.classList.toggle("is-critical", hasVal && clamped >= 88);
}

function renderContextUsage(usage) {
  renderContextTurn();
  if (!contextProgress || !contextSummary) return;
  const contextWindow = typeof usage?.contextWindow === "number" ? usage.contextWindow : NaN;
  const tokens = typeof usage?.tokens === "number" ? usage.tokens : NaN;
  const hasContextWindow = Number.isFinite(contextWindow) && contextWindow > 0;
  const hasTokens = Number.isFinite(tokens) && tokens >= 0;
  const details = $("#prism-context-details");
  const capacity = modelContextTitle({ ...directory.context(currentModelRef), ...usage });
  if (details) details.textContent = hasContextWindow
    ? hasTokens ? `已用 ${tokens.toLocaleString()} tokens · ${capacity}` : capacity
    : "选择模型后显示上下文容量";
  const reportedPercent = typeof usage?.percent === "number" ? usage.percent : NaN;
  const percent = Number.isFinite(reportedPercent)
    ? reportedPercent
    : hasTokens && hasContextWindow ? (tokens / contextWindow) * 100 : null;
  window.PiPrism?.setContext(hasContextWindow && Number.isFinite(percent) ? Math.max(0, Math.min(percent, 100)) : null);
  if (!hasContextWindow) {
    contextProgress.style.setProperty("--context-progress", "0");
    contextProgress.setAttribute("aria-valuenow", "0");
    contextProgress.setAttribute("aria-valuetext", "尚未选择可报告上下文容量的模型");
    contextProgress.classList.remove("warn", "critical");
    setContextRingVisual(null);
    contextSummary.textContent = "—";
    contextCompression?.setAttribute("title", "上下文用量与自动压缩");
    return;
  }
  if (!Number.isFinite(percent)) {
    contextProgress.style.setProperty("--context-progress", "0");
    contextProgress.setAttribute("aria-valuenow", "0");
    contextProgress.setAttribute("aria-valuetext", "等待首轮回复后更新上下文用量");
    contextProgress.classList.remove("warn", "critical");
    setContextRingVisual(null);
    contextSummary.textContent = "—";
    contextCompression?.setAttribute("title", `${capacity} · 点击查看上下文`);
    return;
  }
  compactionJustCompleted = false;
  const clamped = Math.max(0, Math.min(percent, 100));
  contextProgress.style.setProperty("--context-progress", String(clamped / 100));
  contextProgress.setAttribute("aria-valuenow", String(Math.round(clamped)));
  contextProgress.setAttribute("aria-valuetext", `${formatContextTokenCount(tokens)} / ${formatContextTokenCount(contextWindow)}`);
  contextProgress.classList.toggle("warn", clamped >= 70 && clamped < 88);
  contextProgress.classList.toggle("critical", clamped >= 88);
  setContextRingVisual(clamped);
  contextSummary.textContent = `${Math.round(clamped)}%`;
  contextCompression?.setAttribute("title", `上下文 ${Math.round(clamped)}%（已用 ${tokens.toLocaleString()} tokens · ${capacity}）`);
}

function formatContextTokenCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return "0";
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (number >= 1_000) return `${(number / 1_000).toFixed(number >= 100_000 ? 0 : 1).replace(/\.0$/, "")}K`;
  return String(Math.round(number));
}

const PLAN_ITEM_STATUSES = new Set(["pending", "in_progress", "completed", "blocked", "skipped"]);
const PLAN_STATUS_LABELS = {
  pending: "等待执行", in_progress: "正在执行", completed: "已完成", blocked: "已阻塞", skipped: "已跳过",
};
const PLAN_STATUS_MARKS = { pending: "", in_progress: "·", completed: "✓", blocked: "!", skipped: "−" };
const PLAN_LIFECYCLE_LABELS = {
  draft: "待细化",
  awaiting_approval: "待确认",
  active: "执行中",
  completed: "已完成",
  cancelled: "已取消",
  superseded: "已替换",
};

function stablePlanItemId(text, index) {
  let hash = 0;
  for (const char of String(text)) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  return `plan-item-legacy-${index + 1}-${Math.abs(hash)}`;
}

function normalizePlanItems(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  return items.flatMap((item, index) => {
    const text = String(typeof item === "string" ? item : item?.text ?? item?.title ?? item?.name ?? "").replace(/\s+/g, " ").trim();
    const key = text.toLowerCase();
    if (!text || text.length > 160 || seen.has(key)) return [];
    seen.add(key);
    const status = PLAN_ITEM_STATUSES.has(item?.status) ? item.status : item?.done === true ? "completed" : "pending";
    const normalizeList = (value, maxLength = 120) => Array.isArray(value)
      ? value.map((entry) => String(entry ?? "").replace(/\s+/g, " ").trim()).filter((entry) => entry && entry.length <= maxLength).slice(0, 30)
      : [];
    return [{
      id: typeof item?.id === "string" && item.id ? item.id : stablePlanItemId(text, index),
      text,
      status,
      dependsOn: normalizeList(item?.dependsOn),
      startedAt: Number.isFinite(Number(item?.startedAt)) ? Number(item.startedAt) : null,
      completedAt: Number.isFinite(Number(item?.completedAt)) ? Number(item.completedAt) : null,
      evidence: normalizeList(item?.evidence, 500),
      toolCallIds: normalizeList(item?.toolCallIds),
      turnIds: normalizeList(item?.turnIds),
      blockedReason: typeof item?.blockedReason === "string" ? item.blockedReason.slice(0, 500) : null,
    }];
  }).slice(0, 8);
}

function normalizePlan(plan, taskId) {
  const items = normalizePlanItems(plan?.items);
  if (!items.length) return null;
  const createdAt = Number.isFinite(Number(plan?.createdAt)) ? Number(plan.createdAt) : Date.now();
  const status = ["draft", "awaiting_approval", "active", "completed", "cancelled", "superseded"].includes(plan?.status)
    ? plan.status
    : "active";
  return {
    id: typeof plan?.id === "string" && plan.id ? plan.id : `plan-legacy-${taskId || "task"}`,
    schemaVersion: 2,
    version: Math.max(1, Number.parseInt(plan?.version, 10) || 1),
    status,
    createdAt,
    updatedAt: Number.isFinite(Number(plan?.updatedAt)) ? Number(plan.updatedAt) : createdAt,
    intent: plan?.intent === "plan_only" ? "plan_only" : "execution",
    items,
    history: Array.isArray(plan?.history) ? plan.history.slice(-20) : [],
  };
}

function migrateTaskPlan(task) {
  if (!task?.plan) return null;
  const normalized = normalizePlan(task.plan, task.id);
  if (!normalized) return null;
  if (JSON.stringify(task.plan) !== JSON.stringify(normalized)) task.plan = normalized;
  return task.plan;
}

function currentPlan() {
  return migrateTaskPlan(currentTask());
}

function getPlanProgress(plan) {
  const executable = plan.items.filter((item) => item.status !== "skipped");
  return {
    completed: plan.items.filter((item) => item.status === "completed").length,
    total: executable.length,
    active: plan.items.filter((item) => item.status === "in_progress").length,
    blocked: plan.items.filter((item) => item.status === "blocked").length,
  };
}

function renderPlanList() {
  const plan = currentPlan();
  if (!planListWrap || !btnPlanList || !planListItems || !planListCount) return;
  const curStepWrap = $("#plan-current-step");
  const curStepText = $("#plan-current-step-text");
  planListWrap.classList.toggle("hidden", !plan);
  if (!plan) {
    if (planListStatus) planListStatus.textContent = "";
    if (curStepWrap) curStepWrap.hidden = true;
    if (curStepText) curStepText.textContent = "";
    btnPlanList.setAttribute("aria-expanded", "false");
    planListPopover.inert = true;
    planListPopover?.classList.remove("open");
    planListPopover?.setAttribute("aria-hidden", "true");
    return;
  }
  const progress = getPlanProgress(plan);
  planListCount.textContent = `${progress.completed}/${progress.total}`;
  if (planListStatus) planListStatus.textContent = PLAN_LIFECYCLE_LABELS[plan.status] || "";
  // The row shown in the handle is also the pivot of the opening animation.
  // Counts alone cannot locate it when tasks run out of order or are skipped.
  const allDone = progress.total > 0 && progress.completed === progress.total;
  const activeItem = plan.items.find(item => item.status === "in_progress")
    ?? plan.items.find(item => item.status === "blocked")
    ?? plan.items.find(item => item.status === "pending")
    ?? plan.items.filter(item => item.status === "completed").reduce((latest, item) =>
      (item.completedAt ?? 0) >= (latest?.completedAt ?? 0) ? item : latest, null)
    ?? plan.items.at(-1);
  const currentIndex = plan.items.indexOf(activeItem);
  const stepSummary = activeItem?.text ?? "";
  const stateLabel = allDone ? "全部完成" : PLAN_STATUS_LABELS[activeItem?.status];
  if (curStepWrap && curStepText) {
    curStepText.textContent = stepSummary;
    curStepWrap.hidden = !stepSummary;
    curStepWrap.classList.toggle("is-done", allDone);
    curStepWrap.dataset.state = activeItem?.status ?? "";
  }
  btnPlanList.title = `当前计划 ${progress.completed}/${progress.total} · ${stateLabel} · ${stepSummary}`;
  btnPlanList.setAttribute("aria-label", btnPlanList.title);
  if (allDone && planListStatus) planListStatus.textContent = "全部完成";
  planListItems.innerHTML = plan.items.map((item, index) => `
    <div class="plan-list-item ${item.status} ${item.status === "completed" ? "done" : ""}"
      data-phase="${index === currentIndex ? "current" : index < currentIndex ? "before" : "after"}"
      style="--step:${Math.abs(index - Math.max(0, currentIndex))}" title="${PLAN_STATUS_LABELS[item.status]}">
      <span class="plan-list-item-index">${index + 1}</span>
      <span class="plan-list-item-text">${escapeHtml(item.text)}</span>
      <span class="plan-list-item-check" aria-label="${PLAN_STATUS_LABELS[item.status]}">${PLAN_STATUS_MARKS[item.status]}</span>
    </div>`).join("");
  if (planListPopover.classList.contains("open")) fitPlanSheet();
}

function fitPlanSheet() {
  const header = $(".workspace-top-actions").getBoundingClientRect();
  const available = planListWrap.getBoundingClientRect().top - header.bottom - 20;
  planListItems.style.setProperty("--plan-space", Math.max(48, available) + "px");
  // Translated rows temporarily extend the scroll bounds. Measure the layout instead.
  const last = planListItems.lastElementChild;
  planListItems.toggleAttribute("data-scroll", !!last && last.offsetTop + last.offsetHeight > planListItems.clientHeight);
}
const planLayout = new ResizeObserver(() => {
  if (planListPopover.classList.contains("open")) fitPlanSheet();
});
planLayout.observe($("#workspace"));
planLayout.observe($(".composer"));

function setPlanListOpen(open) {
  if (!btnPlanList || !planListPopover || planListWrap.classList.contains("hidden")) return;
  if (open === planListPopover.classList.contains("open") || (open && planListWrap.inert)) return;
  if (open) {
    fitPlanSheet();
    // Measure actual wrapped rows. Keep the active step visible even for long plans.
    const current = planListItems.querySelector('[data-phase="current"]');
    const offset = current?.offsetTop ?? 0;
    planListItems.scrollTop = Math.max(0, offset - planListItems.clientHeight / 2);
    const drop = Math.max(0, offset - planListItems.scrollTop);
    planListItems.style.setProperty("--step-drop", drop + "px");
  }
  if (!open && planListPopover.contains(document.activeElement)) btnPlanList.focus({ preventScroll: true });
  planListPopover.inert = !open;
  btnPlanList.setAttribute("aria-expanded", String(open));
  planListPopover.classList.toggle("open", open);
  planListPopover.setAttribute("aria-hidden", String(!open));
}

function saveCurrentPlan(items) {
  const task = currentTask();
  const normalized = normalizePlanItems(items);
  if (!task || normalized.length < 2) return false;
  const now = Date.now();
  task.plan = {
    id: newId("plan"), schemaVersion: 2, version: 1, status: "active", createdAt: now, updatedAt: now, history: [],
    items: normalized.map((item) => ({ ...item, status: "pending", dependsOn: [], startedAt: null, completedAt: null, evidence: [], toolCallIds: [], turnIds: [], blockedReason: null })),
  };
  task.updatedAt = Date.now();
  renderPlanList();
  saveTaskIndex().catch((error) => console.warn("Unable to save task plan:", error));
  return true;
}

function extractPlanPayload(text) {
  const source = String(text ?? "")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/<\/??apple[_-]pi[_-]todo\b[^>]*>/gi, (tag) => tag.replace(/_/g, "-"));
  const match = source.match(/<apple-pi-todo\b[^>]*>\s*([\s\S]*?)\s*<\/apple-pi-todo>/i);
  if (!match) return null;
  const raw = match[1].trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const candidates = [raw];
  const objectStart = raw.indexOf("{");
  const objectEnd = raw.lastIndexOf("}");
  if (objectStart >= 0 && objectEnd > objectStart) candidates.push(raw.slice(objectStart, objectEnd + 1));
  for (const candidate of candidates) {
    try {
      const payload = JSON.parse(candidate);
      const rawItems = Array.isArray(payload) ? payload : payload?.todos ?? payload?.tasks ?? payload?.items;
      const items = normalizePlanItems(rawItems);
      if (items.length >= 2) return items;
    } catch { /* Continue with the next compatible payload shape. */ }
  }
  return null;
}

function stripPlanPayload(text) {
  return String(text ?? "")
    .replace(/&lt;apple[_-]pi[_-]todo\b[^&]*&gt;[\s\S]*?&lt;\/apple[_-]pi[_-]todo&gt;\s*/gi, "")
    .replace(/<apple[_-]pi[_-]todo\b[^>]*>[\s\S]*?<\/apple[_-]pi[_-]todo>\s*/gi, "")
    .replace(/<apple[_-]pi[_-]todo\b[^>]*>[\s\S]*$/gi, "")
    .trimStart();
}

function applyPlanUpdate(update) {
  const task = update?.taskId
    ? tasks.find((entry) => entry.id === update.taskId)
    : update?.sessionFile
    ? tasks.find((entry) => normalizeSessionPath(entry.sessionFile) === normalizeSessionPath(update.sessionFile))
    : currentTask();
  if (!task || !update || typeof update !== "object") return;
  if (!update.taskId && update.sessionFile && task.sessionFile && normalizeSessionPath(update.sessionFile) !== normalizeSessionPath(task.sessionFile)) return;
  const now = Number.isFinite(Number(update.updatedAt)) ? Number(update.updatedAt) : Date.now();
  const createdPlan = update.action === "create";
  if (createdPlan) {
    const plan = normalizePlan(update.plan, task.id);
    if (!plan) return;
    task.plan = plan;
  } else {
    const plan = migrateTaskPlan(task);
    if (!plan || plan.id !== update.planId) return;
    if (update.action === "replan") {
      const oldItemsByText = new Map(plan.items.map((item) => [item.text.toLowerCase(), item]));
      const nextItems = normalizePlanItems(update.items).map((item) => {
        const previous = oldItemsByText.get(item.text.toLowerCase());
        return previous ? { ...previous, id: item.id } : { ...item, status: "pending", dependsOn: [], startedAt: null, completedAt: null, evidence: [], toolCallIds: [], turnIds: [], blockedReason: null };
      });
      if (nextItems.length < 2) return;
      plan.history = [...plan.history, { version: plan.version, updatedAt: now, reason: String(update.reason ?? "").slice(0, 500), items: plan.items }].slice(-20);
      plan.items = nextItems;
      plan.version += 1;
    } else {
      const item = plan.items.find((entry) => entry.id === update.itemId);
      if (!item || item.status === "completed") return;
      if (update.action === "start") {
        plan.items.forEach((entry) => {
          if (entry.id !== item.id && entry.status === "in_progress") entry.status = "pending";
        });
        item.status = "in_progress";
        item.startedAt = item.startedAt ?? now;
        item.blockedReason = null;
      } else if (update.action === "complete" && String(update.evidence ?? "").trim()) {
        item.status = "completed";
        item.startedAt = item.startedAt ?? now;
        item.completedAt = now;
        item.evidence = [...item.evidence, String(update.evidence).trim()].slice(-30);
        item.blockedReason = null;
      } else if (update.action === "block" && String(update.reason ?? "").trim()) {
        item.status = "blocked";
        item.blockedReason = String(update.reason).trim();
      } else if (update.action === "skip" && String(update.reason ?? "").trim()) {
        item.status = "skipped";
        item.blockedReason = String(update.reason).trim();
      } else return;
      if (update.toolCallId) item.toolCallIds = [...item.toolCallIds, String(update.toolCallId)].slice(-30);
    }
    plan.updatedAt = now;
    plan.status = plan.items.every((item) => ["completed", "skipped"].includes(item.status))
      ? "completed"
      : plan.intent === "plan_only" ? "awaiting_approval" : "active";
  }
  const naming = activeTurnMetrics.get(task.id)?.naming;
  if (naming) applyAutomaticTitle(task, naming.plan(update));
  task.updatedAt = now;
  if (task.id === activeTaskId) {
    renderPlanList();
  }
  saveTaskIndex().catch((error) => console.warn("Unable to save plan update:", error));
}

function blockPlanItem(task, reason) {
  const plan = task?.plan;
  const item = plan?.items.find((entry) => entry.status === "in_progress");
  if (!plan || !item) return;
  applyPlanUpdate({
    action: "block",
    planId: plan.id,
    itemId: item.id,
    reason,
    sessionFile: task.sessionFile,
    updatedAt: Date.now(),
  });
}

function blockActivePlanItem(reason) {
  blockPlanItem(currentTask(), reason);
}

function formatTurnLatency(durationMs) {
  const milliseconds = Math.max(0, Math.round(Number(durationMs || 0)));
  if (milliseconds < 1_000) return `${milliseconds} ms`;
  if (milliseconds < 10_000) return `${(milliseconds / 1_000).toFixed(1)} 秒`;
  const seconds = Math.round(milliseconds / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}分${String(seconds % 60).padStart(2, "0")}秒` : `${seconds} 秒`;
}

function renderTurnMetricsHtml(metrics) {
  if (!metrics) return "";
  const summary = escapeHtml(formatTurnMetricsText(metrics));
  const detail = escapeHtml(formatTurnMetricsDetail(metrics));
  return `<div class="msg-row assistant turn-metrics-row" data-turn-metric="${Number(metrics.turn)}"><div class="msg-inner"><details class="turn-metrics"><summary class="turn-metrics-text">${summary}</summary><div class="turn-metrics-detail">${detail}</div></details></div></div>`;
}

function appendTurnMetrics(metrics) {
  if (!metrics || chatEl.querySelector(`[data-turn-metric="${metrics.turn}"]`)) return;
  chatEl.insertAdjacentHTML("beforeend", renderTurnMetricsHtml(metrics));
  scrollToBottom();
}

function applyAutomaticTitle(task, title) {
  if (!title || task?.titleSource !== "auto" || task.title === title || task.archivedAt) return;
  task.title = title;
  // Update only this task, without replacing another task's inline editor.
  for (const row of document.querySelectorAll(".tp-item[data-task-id]")) {
    if (row.dataset.taskId !== task.id) continue;
    const name = row.querySelector(".tp-name");
    if (!name) continue;
    name.textContent = title;
    displayTaskState(row, task);
  }
  renderActiveTitle();
}

function beginTurnMetrics(taskId, draft, previousTitle) {
  taskSignals.delete(taskId);
  const task = tasks.find(t => t.id === taskId);
  if (task) delete task.unreadOutcome;
  const turn = {
    writes: new Map(), outputs: new Set(),
    naming: tasks.find(task => task.id === taskId)?.titleSource === "auto" ? new TaskTitle() : null,
    turn: taskId === renderedChatTaskId ? countChatTurns(chatEl)
      : (tasks.find(t => t.id === taskId)?.turnMetrics?.at(-1)?.turn ?? -1) + 1,
    startedAt: Date.now(),
    usage: createTurnUsage(taskId === activeTaskId ? currentContextTokens : null),
    draft,
    previousTitle,
  };
  activeTurnMetrics.set(taskId, turn);
  return turn;
}

function finishTurnMetrics(taskId) {
  const active = activeTurnMetrics.get(taskId);
  if (!active) return;
  activeTurnMetrics.delete(taskId);
  const task = tasks.find((item) => item.id === taskId);
  if (!task) return;
  if (active.outcome === "completed" && active.agentEnded) {
    applyAutomaticTitle(task, active.naming?.title);
  }
  if (task.messageQueue?.length && !heldQueues.has(taskId) && !stoppingTaskIds.has(taskId) && active.outcome === "completed" && active.agentEnded) {
    readyMessages.add(taskId);
    queueMicrotask(() => drainMessages(taskId));
  }
  const metrics = {
    ...summarizeTurnUsage(active.usage),
    turn: active.turn,
    durationMs: active.elapsedMs ?? Date.now() - active.startedAt,
    firstOutputMs: active.firstOutputMs,
    clientToHostMs: active.clientToHostMs,
    localPrepMs: active.localPrepMs,
    connectMs: active.connectMs,
    agentStartMs: active.agentStartMs,
    streamOpenMs: active.streamOpenMs,
    contextPrepareMs: active.contextPrepareMs,
    activeToolCount: active.activeToolCount,
    activeMcpServerCount: active.activeMcpServerCount,
    toolSchemaBytes: active.toolSchemaBytes,
    completedAt: Date.now(),
  };
  includeBotUsage(metrics, active.bots);
  if (active.outcome === "completed" && active.agentEnded && !stoppingTaskIds.has(taskId))
    recordTaskSignal(taskId, "done", metrics.durationMs, active.outputs.size);
  task.turnMetrics = Array.isArray(task.turnMetrics) ? task.turnMetrics.filter((item) => item?.turn !== metrics.turn) : [];
  task.turnMetrics.push(metrics);
  if (taskId === activeTaskId) renderContextTurn();
  task.updatedAt = Date.now();
  publishChatEvent(taskId, { type: "desktop_turn_metrics", metrics });
  saveTaskIndex().catch((error) => console.warn("Unable to save turn metrics:", error));
}

function discardFailedTurn(taskId, failed = false) {
  if (failed && !stoppingTaskIds.has(taskId)) recordTaskSignal(taskId, "error");
  const active = activeTurnMetrics.get(taskId);
  if (!active) return;
  activeTurnMetrics.delete(taskId);
  readyMessages.delete(taskId);
  if (active.queueItem || tasks.find(t => t.id === taskId)?.messageQueue?.length) heldQueues.add(taskId);
  if (active.agentStarted) {
    if (!stoppingTaskIds.has(taskId) && active.outcome !== "aborted" && active.draft)
      retryDrafts.set(taskId, active.draft);
    updateComposerState();
    return;
  }
  const task = tasks.find((entry) => entry.id === taskId);
  if (task) {
    if (task.titleSource === "auto" && active.previousTitle === "新建任务" && task.title === active.titleAtSubmit) task.title = active.previousTitle;
    const currentDraft = taskId === activeTaskId ? readComposerDraft() : taskDrafts.get(taskId);
    if (active.queueItem) {
      delete task.queuedDraft;
      setMessages(task, [active.queueItem, ...(task.messageQueue ?? [])]);
    } else if (active.wasQueued || (!currentDraft?.text && !currentDraft?.attachments.length && !currentDraft?.tags.length)) {
      const restored = combineDraft(active.draft, currentDraft);
      taskDrafts.set(taskId, restored);
      task.draftText = restored.text;
      if (taskId === activeTaskId) restoreTaskDraft(taskId);
    }
    saveTaskIndex();
    renderTaskList();
  }
  publishChatEvent(taskId, { type: "desktop_rejected_turn", turn: active });
}

function handleTaskError(payload, fallbackTaskId = activeTaskId) {
  const taskId = typeof payload === "object" && payload ? payload.taskId ?? fallbackTaskId : fallbackTaskId;
  const message = typeof payload === "object" && payload ? payload.message : payload;
  if (taskId && !tasks.some((task) => task.id === taskId)) return;
  if (activeTurnMetrics.has(taskId) || streamingTaskIds.has(taskId)) {
    discardFailedTurn(taskId, !isExpectedAbortMessage(message));
    markTaskStreaming(taskId, false);
    clearToolApprovals(taskId);
  }
  if (!isExpectedAbortMessage(message)) publishChatEvent(taskId, { type: "desktop_chat_error", message });
}

btnPlanList?.addEventListener("click", (event) => {
  event.stopPropagation();
  setPlanListOpen(btnPlanList.getAttribute("aria-expanded") !== "true");
  if (document.documentElement.dataset.motion !== "off" && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    btnPlanList.animate([{ scale: ".98" }, { scale: "1.008", offset: .58 }, { scale: "1" }],
      { duration: 290, easing: "ease-out" });
  }
});
document.addEventListener("pointerdown", (event) => {
  if (!planListWrap?.contains(event.target) && !event.target.closest("#btn-mini-review")) setPlanListOpen(false);
});

btnExecutionMode?.addEventListener("click", (event) => {
  event.stopPropagation();
  setExecutionModeMenuOpen(btnExecutionMode.getAttribute("aria-expanded") !== "true");
});
executionModeMenu?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-execution-mode]");
  if (!button) return;
  const mode = button.dataset.executionMode;
  try {
    const result = await window.piAgent.setExecutionMode(mode);
    renderExecutionMode(result?.mode || mode);
    setExecutionModeMenuOpen(false);
  } catch (error) {
    addError(`切换执行权限失败：${error?.message ?? error}`);
  }
});
document.addEventListener("pointerdown", (event) => {
  if (!document.querySelector("#execution-mode-wrap")?.contains(event.target)) setExecutionModeMenuOpen(false);
});

btnPlanPolicy?.addEventListener("click", (event) => {
  event.stopPropagation();
  setPlanPolicyMenuOpen(btnPlanPolicy.getAttribute("aria-expanded") !== "true");
});
planPolicyMenu?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-plan-policy]");
  if (!button) return;
  const policy = button.dataset.planPolicy;
  try {
    const result = await window.piAgent.setPlanPolicy(policy);
    renderPlanPolicy(result?.policy || policy);
    setPlanPolicyMenuOpen(false);
  } catch (error) {
    addError(`切换计划策略失败：${error?.message ?? error}`);
  }
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest("#plan-policy-wrap, #btn-plan-policy")) setPlanPolicyMenuOpen(false);
});

/* ---------------- 项目与任务导航 ---------------- */
const menuTasksEl = $("#menu-tasks");
const tasksPanelEl = $("#tasks-panel");
const projectListEl = $("#project-list");
const unprojectedTaskListEl = $("#unprojected-task-list");
const projectBindingBtn = $("#btn-project-binding");
const projectBindingLabel = $("#project-binding-label");
const projectBindingPopover = $("#project-binding-popover");
const projectContextMenu = $("#project-context-menu");
const taskContextMenu = $("#task-context-menu");
const workspaceEl = $("#workspace");

function initChatWidth() {
  const key = "pi_chat_width";
  const buttons = [...document.querySelectorAll("#chat-width button")];
  function apply(value) {
    const width = buttons.some(button => button.value === value) ? value : "wide";
    workspaceEl.dataset.chatWidth = width;
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.value === width));
  }
  let saved;
  try { saved = localStorage.getItem(key); } catch { /* Storage may be unavailable. */ }
  apply(saved);
  for (const button of buttons) {
    button.addEventListener("click", () => {
      const atBottom = isNearChatBottom();
      apply(button.value);
      if (atBottom) scrollToBottom({ force: true });
      try { localStorage.setItem(key, button.value); } catch { /* Keep the session preference. */ }
    });
  }
  // Only the scrolling transcript reserves a gutter. Match its actual size at each zoom.
  new ResizeObserver(() => {
    // Keep the last gutter while Bot or Plugins hides the chat and composer.
    if (!chatEl.offsetWidth) return;
    const gutter = chatEl.offsetWidth - chatEl.clientWidth;
    workspaceEl.style.setProperty("--chat-scrollbar", gutter + "px");
  }).observe(chatEl);
}
initChatWidth();

function initGlobalRadius() {
  const root = document.documentElement;
  const toggle = $("#toggle-global-radius");
  const slider = $("#global-radius");
  const output = $("#radius-value");
  const key = "pi_global_radius";
  let saved;
  try { saved = JSON.parse(localStorage.getItem(key)); } catch { /* Use defaults. */ }
  if (Number.isInteger(saved?.radius)) slider.value = saved.radius;
  function apply(enabled, persist = true) {
    toggle.setAttribute("aria-checked", String(enabled));
    slider.disabled = !enabled;
    output.value = slider.value + "px";
    slider.setAttribute("aria-valuetext", slider.value + " 像素");
    root.toggleAttribute("data-unified-radius", enabled);
    if (enabled) root.style.setProperty("--global-radius", output.value);
    else root.style.removeProperty("--global-radius");
    if (persist) {
      try { localStorage.setItem(key, JSON.stringify({ enabled, radius: slider.valueAsNumber })); }
      catch { /* Keep the session preference. */ }
    }
  }
  apply(saved?.enabled === true, false);
  toggle.addEventListener("click", () => apply(slider.disabled));
  slider.addEventListener("input", () => apply(true));
}
initGlobalRadius();
const workspaceBotViewEl = $("#workspace-bot-view");
const workspacePluginsViewEl = $("#workspace-plugins-view");
const workspacePurgeViewEl = $("#workspace-purge-view");
const purgeView = initPurge(workspacePurgeViewEl);
const workspacePluginsBodyEl = $("#workspace-plugins-body");
const collapsedTasksPopEl = $("#collapsed-tasks-popover");
const collapsedTasksBodyEl = $("#collapsed-tasks-body");
const sidenavNavButtons = document.querySelectorAll(".sidenav-nav-btn[data-workspace-view]");
let activeWorkspaceView = "chat";
const COLLAPSED_PROJECTS_STORAGE_KEY = "pi-agent:collapsed-projects";

function loadCollapsedProjectIds() {
  try {
    const raw = localStorage.getItem(COLLAPSED_PROJECTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function toggleProjectCollapsed(projectId, collapsed) {
  if (!projectId) return;
  const set = loadCollapsedProjectIds();
  if (collapsed) set.add(projectId);
  else set.delete(projectId);
  try {
    localStorage.setItem(COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify([...set]));
  } catch {
    // ignore storage quota errors
  }
}

function newId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const chatCache = new Map();
const backgroundChatEvents = new Map();

function parseTaskIndex(rawValue) {
  if (!rawValue) return { tasks: [], projects: [], activeTaskId: null };
  try {
    const stored = JSON.parse(rawValue);
    return {
      tasks: Array.isArray(stored.tasks) ? stored.tasks : [],
      projects: Array.isArray(stored.projects) ? stored.projects : [],
      activeTaskId: typeof stored.activeTaskId === "string" ? stored.activeTaskId : null,
    };
  } catch {
    return { tasks: [], projects: [], activeTaskId: null };
  }
}

function normalizeProjectPath(projectPath) {
  return typeof projectPath === "string"
    ? projectPath.replace(/[\\/]+$/, "").toLowerCase()
    : "";
}

function normalizeSessionPath(sessionFile) {
  return typeof sessionFile === "string"
    ? sessionFile.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase()
    : "";
}

function mergeTaskIndexes(indexes) {
  const mergedProjects = [];
  const mergedTasks = [];
  const projectIdsByPath = new Map();
  const usedProjectIds = new Set();
  const taskIndexByKey = new Map();
  let preferredActiveTaskId = null;

  for (const index of indexes) {
    const projectIdMap = new Map();
    for (const originalProject of index.projects) {
      if (!originalProject || typeof originalProject !== "object") continue;
      const project = { ...originalProject };
      const normalizedPath = normalizeProjectPath(project.path);
      let resolvedId = normalizedPath ? projectIdsByPath.get(normalizedPath) : null;
      if (!resolvedId && typeof project.id === "string" && !usedProjectIds.has(project.id)) {
        resolvedId = project.id;
      }
      if (!resolvedId) resolvedId = newId("project");
      project.id = resolvedId;
      projectIdMap.set(originalProject.id, resolvedId);
      if (normalizedPath) projectIdsByPath.set(normalizedPath, resolvedId);
      if (!usedProjectIds.has(resolvedId)) {
        usedProjectIds.add(resolvedId);
        mergedProjects.push(project);
      }
    }

    for (const originalTask of index.tasks) {
      if (!originalTask || typeof originalTask !== "object" || typeof originalTask.id !== "string") continue;
      const task = { ...originalTask };
      if (task.projectId) task.projectId = projectIdMap.get(task.projectId) || task.projectId;
      const key = task.sessionFile ? `session:${normalizeSessionPath(task.sessionFile)}` : `id:${task.id}`;
      const existingIndex = taskIndexByKey.get(key);
      if (existingIndex === undefined) {
        taskIndexByKey.set(key, mergedTasks.length);
        mergedTasks.push(task);
      } else {
        const existing = mergedTasks[existingIndex];
        if ((task.updatedAt || 0) >= (existing.updatedAt || 0)) mergedTasks[existingIndex] = task;
      }
    }

    if (index.activeTaskId) preferredActiveTaskId = index.activeTaskId;
  }

  const validProjectIds = new Set(mergedProjects.map((project) => project.id));
  mergedTasks.forEach((task) => {
    if (task.projectId && !validProjectIds.has(task.projectId)) task.projectId = null;
  });
  return {
    tasks: mergedTasks,
    projects: mergedProjects,
    activeTaskId: mergedTasks.some((task) => task.id === preferredActiveTaskId) ? preferredActiveTaskId : null,
  };
}

async function loadTaskIndex() {
  if (!window.piAgent?.loadTaskIndex) return;
  try {
    const stored = await window.piAgent.loadTaskIndex();
    let merged = mergeTaskIndexes([stored]);
    if (stored?.schemaVersion !== 2 && merged.tasks.length === 0 && merged.projects.length === 0) {
      const legacyIndexes = LEGACY_TASK_INDEX_STORAGE_KEYS
        .map((key) => parseTaskIndex(localStorage.getItem(key)));
      legacyIndexes.push(parseTaskIndex(localStorage.getItem(TASK_INDEX_STORAGE_KEY)));
      merged = mergeTaskIndexes(legacyIndexes);
    }
    tasks = merged.tasks;
    projects = merged.projects;
    activeTaskId = merged.activeTaskId;
    let indexChanged = false;
    tasks.forEach((task) => {
      if (recoverQueuedDraft(task)) indexChanged = true;
      if (task.messageQueue) {
        const items = Array.isArray(task.messageQueue) ? task.messageQueue : [];
        task.messageQueue = items.filter(item => typeof item?.text === "string")
          .map(item => ({
            id: newId("message"), text: item.text,
            attachments: Array.isArray(item.attachments) ? item.attachments.filter(file => typeof file?.path === "string" && file.path && typeof file.name === "string") : [],
            tags: Array.isArray(item.tags) ? item.tags.filter(tag => tag?.id && ["mcp", "skill"].includes(tag.kind)) : [],
          })).filter(item => item.text.trim() || item.attachments.length);
        if (task.messageQueue.length) heldQueues.add(task.id);
        else delete task.messageQueue;
      }
      if (!task.plan) return;
      const before = JSON.stringify(task.plan);
      migrateTaskPlan(task);
      indexChanged ||= before !== JSON.stringify(task.plan);
    });
    purgeEmptyNewTasks();
    if (indexChanged || stored?.repairedCount || (!stored?.tasks?.length && !stored?.projects?.length && (tasks.length || projects.length))) {
      await saveTaskIndex();
    }
  } catch (error) {
    console.warn("Unable to load task index:", error);
  }
}

let pendingRecovery = null;
let recoveryFinished;
async function recoverMissingTaskSessions() {
  if (!window.piAgent?.recoverMissingTaskSessions) return;
  pendingRecovery = beginRecovery(tasks, projects);
  try {
    const recovery = await window.piAgent.recoverMissingTaskSessions();
    if (!recovery?.index) return;
    if (pendingRecovery.apply(recovery.index, tasks, projects)) {
      renderTaskList();
      await saveTaskIndex();
    }
  } catch (error) {
    // Session recovery is additive; a malformed legacy file must not block startup.
    console.warn("Unable to recover missing Pi sessions:", error);
  } finally {
    pendingRecovery = null;
  }
}

function releaseTask(task) {
  pendingRecovery?.exclude(task);
  resumableTasks.delete(task.id);
  workStage.delete(task.id);
  clearTaskResources(task.id, [taskSignals, chatCache, backgroundChatEvents, taskDrafts, retryDrafts, streamingTaskIds, readyMessages, heldQueues, steering, pendingSteers, editingDrafts,
    streamPendingTaskIds, stoppingTaskIds, activeTurnMetrics, retryNoticeByTask, queuedTasks], errorNoticeByKey);
  clearToolApprovals(task.id);
  isStreaming = streamingTaskIds.size > 0;
}

// 仅清理没有会话文件的临时草稿；任何已创建的 Pi 会话必须保留。
function purgeEmptyNewTasks() {
  let changed = false;
  for (let i = tasks.length - 1; i >= 0; i--) {
    const task = tasks[i];
    if (task.title !== "新建任务") continue;
    if (task.sessionFile || task.draftText || task.messageQueue?.length || task.lastMessageAt) continue;
    changed = true;
    tasks.splice(i, 1);
  }
  if (changed) {
    if (activeTaskId && !tasks.some((t) => t.id === activeTaskId)) activeTaskId = null;
    saveTaskIndex();
  }
}

function saveTaskIndex() {
  const save = window.piAgent?.saveTaskIndex;
  if (typeof save !== "function") return Promise.resolve();
  // Image previews are transient. Store only file references in queued drafts.
  const storedTasks = tasks.map(task => !task.messageQueue?.length ? task : {
    ...task, messageQueue: task.messageQueue.map(item => ({
      ...item, attachments: item.attachments?.map(({ path, name, size, mimeType }) => ({ path, name, size, mimeType })),
    })),
  });
  const pending = save({ tasks: storedTasks, projects, activeTaskId });
  pending.catch((error) => {
    console.warn("Unable to save task index:", error);
  });
  return pending;
}

function currentTask() {
  return tasks.find((task) => task.id === activeTaskId && !task.archivedAt) || null;
}

function projectForTask(task) {
  return task?.projectId ? projects.find((project) => project.id === task.projectId) || null : null;
}

function taskSortTime(task) {
  return Number(task?.lastRunAt ?? task?.updatedAt ?? task?.createdAt ?? 0) || 0;
}

function showEmptyTaskState() {
  activeTaskId = null;
  sessionReady = false;
  renderEmptyChat("点击“新建任务”开始对话。");
  restoreTaskDraft(null);
  renderPlanList();
  renderToolApproval({ open: false });
  hideLoadingBar();
  updateComposerState();
  updateProjectBinding();
}

function ensureActiveTask() {
  let task = currentTask();
  if (task) return task;
  task = {
    id: newId("task"),
    title: "新建任务",
    projectId: null,
    sessionFile: null,
    status: "idle",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  tasks.unshift(task);
  activeTaskId = task.id;
  saveTaskIndex();
  return task;
}

function setTaskStatus(task, status) {
  if (!task || task.status === status) return;
  task.status = status;
  if (status === "running") {
    const now = Date.now();
    task.lastRunAt = now;
    task.updatedAt = now;
  }
  saveTaskIndex();
  renderTaskList();
}

function renderActiveTitle() {
  const el = $("#active-task-title");
  if (activeWorkspaceView !== "chat" || el.dataset.editing) return;
  el.textContent = el.title = currentTask()?.title || "新对话";
}

function renderTaskList() {
  if (quotaTaskId !== activeTaskId) {
    quotaTaskId = activeTaskId;
    pendingQuotaModelRef = null;
    renderProviderQuota();
    renderContextUsage(null);
  }
  renderActiveTitle();
  if (renamingTaskId && document.querySelector(".tp-name-input")) return;
  projectListEl.innerHTML = "";
  unprojectedTaskListEl.innerHTML = "";

  const orderedProjects = [...projects].sort((a, b) => b.createdAt - a.createdAt);
  if (orderedProjects.length === 0) {
    projectListEl.innerHTML = `<div class="tp-empty">选择文件夹后会显示项目</div>`;
  } else {
    const collapsedProjects = loadCollapsedProjectIds();
    orderedProjects.forEach((project) => {
      const isCollapsed = collapsedProjects.has(project.id);
      const group = document.createElement("div");
      group.className = "tp-project" + (isCollapsed ? " collapsed" : "");
      const header = document.createElement("button");
      header.type = "button";
      header.className = "tp-project-header";
      header.setAttribute("aria-expanded", String(!isCollapsed));
      header.innerHTML = `<span class="tp-project-chevron" aria-hidden="true"><svg viewBox="0 0 12 12" fill="none"><path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="tp-project-icon ui-svg-icon" aria-hidden="true">${UI_SVG_FOLDER}</span><span class="tp-project-name"></span><span class="tp-project-more" aria-hidden="true">${UI_SVG_MORE_DOTS}</span>`;
      header.querySelector(".tp-project-name").textContent = project.name;
      header.title = project.path;
      bindProjectMenu(header, projectContextMenu, (x, y) => openProjectContextMenuAt(project, x, y, header));
      header.addEventListener("contextmenu", (event) => openProjectContextMenu(event, project));
      header.addEventListener("click", (event) => {
        if (event.target.closest(".tp-project-more")) {
          event.preventDefault();
          event.stopPropagation();
          const rect = event.target.getBoundingClientRect();
          openProjectContextMenuAt(project, rect.right, rect.bottom, header);
          return;
        }
        const nextCollapsed = !group.classList.contains("collapsed");
        group.classList.toggle("collapsed", nextCollapsed);
        header.setAttribute("aria-expanded", String(!nextCollapsed));
        toggleProjectCollapsed(project.id, nextCollapsed);
      });
      group.appendChild(header);

      const projectTasks = tasks
        .filter((task) => task.projectId === project.id && !task.archivedAt)
        .sort((a, b) => taskSortTime(b) - taskSortTime(a));
      const childrenWrap = document.createElement("div");
      childrenWrap.className = "tp-project-tasks-wrap";
      const children = document.createElement("div");
      children.className = "tp-project-tasks";
      if (projectTasks.length === 0) {
        children.innerHTML = `<div class="tp-empty">右键项目以新建任务</div>`;
      } else {
        projectTasks.forEach((task) => children.appendChild(makeTaskItem(task)));
      }
      childrenWrap.appendChild(children);
      group.appendChild(childrenWrap);
      projectListEl.appendChild(group);
    });
  }

  const unprojectedTasks = tasks
    .filter((task) => !task.projectId && !task.archivedAt)
    .sort((a, b) => taskSortTime(b) - taskSortTime(a));
  if (unprojectedTasks.length === 0) {
    unprojectedTaskListEl.innerHTML = `<div class="tp-empty">暂无非项目对话</div>`;
  } else {
    unprojectedTasks.forEach((task) => unprojectedTaskListEl.appendChild(makeTaskItem(task)));
  }
  updateProjectBinding();
}

function makeTaskItem(task) {
  const item = document.createElement("div");
  item.setAttribute("role", "button");
  item.tabIndex = 0;
  item.className = "tp-item" + (task.id === activeTaskId ? " active" : "");
  item.innerHTML = taskRowContent;
  const taskName = item.querySelector(".tp-name");
  taskName.textContent = task.title;
  displayTaskState(item, task);
  item.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || event.target.closest(".tp-name-input")) return;
    if (event.detail === 1) renameGesture = task.id === activeTaskId && !isSwitchingTask && event.target.closest(".tp-name") ? task.id : null;
  });
  item.addEventListener("click", (event) => {
    if (!event.target.closest(".tp-name-input")) {
      switchTask(task);
    }
  });
  item.addEventListener("keydown", (event) => {
    if (event.target.closest(".tp-name-input")) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      switchTask(task);
    }
  });
  item.addEventListener("dblclick", (event) => {
    if (event.target.closest(".tp-name-input")) return;
    event.preventDefault();
    event.stopPropagation();
    if (renameGesture !== task.id || activeTaskId !== task.id || isSwitchingTask || !event.target.closest(".tp-name")) return;
    renameGesture = null;
    window.getSelection()?.removeAllRanges();
    renameTask(task);
  });
  item.addEventListener("contextmenu", (event) => openTaskContextMenu(event, task));

  if (task.id === renamingTaskId) {
    const input = document.createElement("input");
    input.className = "tp-name-input";
    input.value = task.title;
    input.maxLength = 80;
    input.setAttribute("aria-label", "任务名称");
    taskName.replaceWith(input);
    item.removeAttribute("title");

    let resolved = false;
    const finishRename = (save) => {
      if (resolved) return;
      resolved = true;
      const nextTitle = input.value.trim();
      if (save && nextTitle) {
        task.title = nextTitle;
        task.titleSource = "manual";
        saveTaskIndex();
      }
      renamingTaskId = null;
      renderTaskList();
    };
    input.addEventListener("click", (event) => event.stopPropagation());
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        finishRename(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        finishRename(false);
      }
    });
    input.addEventListener("blur", () => finishRename(true));
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }
  return item;
}

const PROJECT_BINDING_ICONS = {
  bound: `<svg viewBox="0 0 20 20" fill="none"><path d="M2.75 6A1.75 1.75 0 0 1 4.5 4.25h3.1l1.7 1.85h6.2A1.75 1.75 0 0 1 17.25 7.85v6.4A1.75 1.75 0 0 1 15.5 16H4.5a1.75 1.75 0 0 1-1.75-1.75V6Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  unprojected: `<svg viewBox="0 0 20 20" fill="none"><path d="M4 5.2A2.2 2.2 0 0 1 6.2 3h7.6A2.2 2.2 0 0 1 16 5.2v6.6a2.2 2.2 0 0 1-2.2 2.2H8.6L5 16.8V14h-.2A2.2 2.2 0 0 1 4 11.8V5.2Z" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/></svg>`,
};

function renderProjectBindingPopover() {
  if (!projectBindingPopover) return;
  const activeProject = projectForTask(currentTask());
  const orderedProjects = [...projects].sort((a, b) => b.createdAt - a.createdAt);
  const frag = document.createDocumentFragment();
  orderedProjects.forEach((project) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.projectAction = "bind-project";
    btn.dataset.projectId = project.id;
    const isCurrent = activeProject?.id === project.id;
    btn.className = isCurrent ? "active" : "";
    btn.title = project.path;
    const nameSpan = document.createElement("span");
    nameSpan.textContent = project.name;
    btn.appendChild(nameSpan);
    if (isCurrent) {
      const check = document.createElement("span");
      check.textContent = "✓";
      btn.appendChild(check);
    }
    frag.appendChild(btn);
  });
  if (orderedProjects.length > 0) {
    const div = document.createElement("div");
    div.className = "project-pop-divider";
    frag.appendChild(div);
  }
  const unprojBtn = document.createElement("button");
  unprojBtn.type = "button";
  unprojBtn.dataset.projectAction = "unbind";
  unprojBtn.className = !activeProject ? "active" : "";
  unprojBtn.innerHTML = `<span>非项目对话</span>${!activeProject ? "<span>✓</span>" : ""}`;
  frag.appendChild(unprojBtn);

  const pickBtn = document.createElement("button");
  pickBtn.type = "button";
  pickBtn.dataset.projectAction = "reselect";
  pickBtn.textContent = "选择其他文件夹…";
  frag.appendChild(pickBtn);

  projectBindingPopover.replaceChildren(frag);
}

function updateProjectBinding() {
  const task = currentTask();
  const project = projectForTask(task);
  const wrap = $("#project-binding-wrap");
  const iconEl = $("#project-binding-icon");
  // 文件夹选择按钮仅在创建新会话且尚未固定为项目会话时显示
  const showFolderPicker = Boolean(task && task._isNewDraft);
  if (wrap) {
    wrap.classList.toggle("hidden", !showFolderPicker);
    if (!showFolderPicker) {
      projectBindingPopover.classList.remove("open");
      projectBindingPopover.setAttribute("aria-hidden", "true");
      projectBindingBtn.setAttribute("aria-expanded", "false");
    }
  }
  projectBindingLabel.textContent = project ? project.name : "选择文件夹";
  projectBindingBtn.classList.toggle("bound", Boolean(project));
  projectBindingBtn.title = project ? `已选项目：${project.name}（${project.path}）` : "选择项目文件夹（当前：非项目对话）";
  if (iconEl) iconEl.innerHTML = project ? PROJECT_BINDING_ICONS.bound : PROJECT_BINDING_ICONS.unprojected;
  if (projectBindingPopover.classList.contains("open")) renderProjectBindingPopover();
  const key = JSON.stringify([task?.id, project?.path]);
  if (reviewSelection !== key) {
    reviewSelection = key;
    scheduleChangeReviewRefresh();
  }
}

function setProviderQuotaOpen(open) {
  $("#btn-provider-quota").setAttribute("aria-expanded", String(open));
  const panel = $("#provider-quota-popover");
  panel.classList.toggle("hidden", !open);
  panel.setAttribute("aria-hidden", String(!open));
}

function quotaPeriod(minutes, compact = false) {
  if (minutes === 10080) return compact ? "周" : "每周额度";
  if (minutes % 1440 === 0) return compact ? `${minutes / 1440}d` : `${minutes / 1440} 天额度`;
  if (minutes % 60 === 0) return compact ? `${minutes / 60}h` : `${minutes / 60} 小时额度`;
  return compact ? `${minutes}m` : `${minutes} 分钟额度`;
}

function renderProviderQuota(snapshot, stateModel) {
  if (pendingQuotaModelRef && stateModel !== pendingQuotaModelRef) snapshot = null;
  const limits = (Array.isArray(snapshot?.limits) ? snapshot.limits : [])
    .filter((limit) => Number.isFinite(limit?.windowMinutes) && limit.windowMinutes > 0 && Number.isFinite(limit.remaining))
    .sort((a, b) => a.windowMinutes - b.windowMinutes);
  const widget = $("#provider-quota");
  if (!limits.length || !snapshot?.providerName) {
    widget.classList.add("hidden");
    setProviderQuotaOpen(false);
    return;
  }
  const remaining = (limit) => Math.round(Math.max(0, Math.min(100, limit.remaining)));
  const first = limits[0];
  $("#provider-quota-summary").textContent = `${quotaPeriod(first.windowMinutes, true)} · ${remaining(first)}%`;
  $("#btn-provider-quota").setAttribute("aria-label", `查看 ${snapshot.providerName} 额度，${quotaPeriod(first.windowMinutes)}剩余 ${remaining(first)}%`);
  $("#provider-quota-title").textContent = snapshot.providerName;
  $("#provider-quota-plan").textContent = snapshot.planName || "";
  $("#provider-quota-plan").hidden = !snapshot.planName;
  $("#provider-quota-limits").replaceChildren(...limits.map((limit) => {
    const label = quotaPeriod(limit.windowMinutes);
    const row = document.createElement("section");
    row.className = "provider-quota-limit";
    const head = document.createElement("div");
    const name = document.createElement("span");
    name.textContent = label;
    const value = document.createElement("strong");
    value.textContent = `${remaining(limit)}%`;
    head.append(name, value);
    const meter = document.createElement("meter");
    meter.value = remaining(limit);
    meter.max = 100;
    meter.setAttribute("aria-label", `${label}余量`);
    row.append(head, meter);
    if (Number.isFinite(limit.resetAt) && limit.resetAt > 0) {
      const resetDate = new Date(limit.resetAt * 1000);
      if (Number.isFinite(resetDate.getTime())) {
        const reset = document.createElement("small");
        reset.textContent = `${resetDate.toLocaleString()} 重置`;
        row.append(reset);
      }
    }
    return row;
  }));
  widget.classList.remove("hidden");
}

/* ---------------- 对话缓存（LRU DOM 缓存 + 加载进度条） ---------------- */
// 按任务 ID 缓存，恢复前同时核对会话文件。
const LOADING_BAR_DELAY = 150;
let _loadingBarTimer = null;
const _loadingBarEl = $("#chat-loading-bar");

function showLoadingBar() {
  if (!_loadingBarEl) return;
  clearTimeout(_loadingBarTimer);
  _loadingBarTimer = setTimeout(() => {
    _loadingBarEl.classList.remove("hidden");
  }, LOADING_BAR_DELAY);
}

function hideLoadingBar() {
  clearTimeout(_loadingBarTimer);
  _loadingBarTimer = null;
  if (_loadingBarEl) _loadingBarEl.classList.add("hidden");
}

const taskRowContent = '<span class="tp-name"></span><span class="tp-time"></span>';
const signalArt = {
  approval: '<g class="signal-bell"><path d="M5 14q3-2 3-6a6 6 0 0 1 12 0q0 4 3 6Z"/><path d="M12 17q2 2 4 0"/></g><path class="signal-ring" d="M3 8Q3 4 6 2m19 6q0-4-3-6"/>',
  queued: '<path class="signal-stack" d="M3 6l11-5 11 5-11 5Z"/><path class="signal-layer" d="M3 10l11 5 11-5"/><path d="M3 14l11 5 11-5"/>',
  running: '<path class="signal-back" d="M-24 10q6 -10 12 0t12 0t12 0t12 0t12 0t12 0t12 0"/><path class="signal-front" d="M-24 10q6 14 12 0t12 0t12 0t12 0t12 0t12 0t12 0"/>',
  done: '<path class="signal-tick" pathLength="1" d="M8 10l4 4 8-9"/><g class="signal-leaves" stroke-width="1.4"><path d="M9 18Q1 15 3 5M3 10l3-3M4.5 14l.6-3.5M4 13l-3-2M7 16l-4-.3"/><path d="M19 18Q27 15 25 5M25 10l-3-3M23.5 14l-.6-3.5M24 13l3-2M21 16l4-.3"/></g>',
  error: '<path class="signal-left" d="M1 11h4l3-6 3 8"/><path class="signal-right" d="M17 8l3 7 3-6h4"/><path class="signal-break" d="M16 2l-3 5m2 6-3 5"/>',
};
const isViewing = id => activeWorkspaceView === "chat" && renderedChatTaskId === id &&
  id === activeTaskId && !document.hidden && document.hasFocus();
const notifications = createTaskNotifications({ isViewing, openTask(id) {
  const task = tasks.find(t => t.id === id && !t.archivedAt);
  if (!task) return;
  if (task.projectId) toggleProjectCollapsed(task.projectId, false);
  void switchTask(task);
  if (id === activeTaskId && !isSwitchingTask) renderToolApproval();
}});
function markViewed(id) {
  if (!isViewing(id) || !sessionReady) return false;
  const task = currentTask();
  if (!task?.unreadOutcome) return;
  delete task.unreadOutcome;
  taskSignals.delete(id);
  refreshSignal(task);
  void saveTaskIndex().catch(() => {});
  return true;
}
window.addEventListener("focus", () => markViewed(activeTaskId));
function recordTaskSignal(id, kind, durationMs, artifactCount) {
  const task = tasks.find(t => t.id === id);
  if (!task || taskSignals.get(id)?.kind === kind) return;
  const signal = { kind, since: performance.now() };
  taskSignals.set(id, signal);
  if (!isViewing(id)) {
    task.unreadOutcome = kind;
    if (kind === "error") void saveTaskIndex().catch(() => {});
  } else setTimeout(() => {
    if (taskSignals.get(id) !== signal) return;
    taskSignals.delete(id);
    refreshSignal(task);
  }, 2300);
  refreshSignal(task);
  notifications.notify({taskId:id, title:task.title, kind, durationMs, artifactCount});
}
function refreshSignal(task) {
  for (const row of document.querySelectorAll(".tp-item[data-task-id]")) {
    if (row.dataset.taskId === task.id) displayTaskState(row, task);
  }
}

function displayTaskState(item, task) {
  item.dataset.taskId = task.id;
  const info = queuedTasks.get(task.id);
  const status = approvalLabel(task.id) || info?.label;
  item.classList.toggle("is-queued", Boolean(info));
  const result = taskSignals.get(task.id) || (["done","error"].includes(task.unreadOutcome)
    ? {kind:task.unreadOutcome, since:-1200} : null);
  const kind = approvalLabel(task.id) ? "approval" : info ? "queued" : result?.kind || (task.status === "running" ? "running" : "");
  const label = status || ({ running: "进行中", done: "已完成", error: "执行出错" })[kind];
  const slot = item.querySelector(".tp-time");
  item.dataset.signal = kind;
  if (kind) {
    slot.innerHTML = `<svg viewBox="0 0 28 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${signalArt[kind]}</svg>`;
    // Continue on the same frame when another task rebuilds the list.
    const elapsed = performance.now() - (result?.since ?? 0);
    if (status) {
      const text = document.createElement("span");
      text.className = "signal-description";
      text.textContent = status;
      slot.append(text);
    }
    slot.style.setProperty("--signal-delay", -(result ? Math.min(elapsed, 1200) : elapsed % 1600) + "ms");
  } else slot.textContent = status || "";
  item.title = label ? `${task.title} · ${info?.message || label}` : task.title;
  item.setAttribute("aria-label", item.title);
}

function readComposerDraft() {
  return { text: inputEl.value, tags: selectedTags, attachments: pendingAttachments };
}

function saveTaskDraft(task) {
  if (!task || renderedChatTaskId !== task.id) return;
  const draft = readComposerDraft();
  taskDrafts.set(task.id, draft);
  task.draftText = draft.text;
}

function restoreTaskDraft(taskId) {
  const persistedText = tasks.find((task) => task.id === taskId)?.draftText ?? "";
  const draft = taskDrafts.get(taskId) ?? { text: persistedText, tags: [], attachments: [] };
  if (inputEl.value !== draft.text) inputEl.value = draft.text;
  const updateRows = selectedTags.length || pendingAttachments.length || draft.tags.length || draft.attachments.length;
  selectedTags = draft.tags;
  pendingAttachments = draft.attachments;
  closeAutocomplete();
  if (updateRows) {
    renderTagBar();
    renderPendingAttachments();
    if (draft.tags.length || draft.attachments.length) requestAnimationFrame(() => {
      if (activeTaskId === taskId) imageRow.viewport.scrollLeft = materialRow.viewport.scrollLeft = 0;
    });
  }
  if (draft.text) autoResize();
  else inputEl.style.height = "";
}

function cacheRenderedTask(task) {
  streamBuffer.flush();
  if (!task || renderedChatTaskId !== task.id) return;
  const fragment = document.createDocumentFragment();
  const scrollTop = chatEl.scrollTop;
  for (const child of [...chatEl.childNodes]) {
    if (child !== placeholderEl && child.id !== "chat-loading-bar") fragment.append(child);
  }
  chatCache.set(task.id, {
    sessionFile: task.sessionFile, fragment, scrollTop, followLiveOutput,
    currentAiRow, currentAiTextEl, currentAiText, pendingAgentStartRow, currentAiHasContent,
    currentThinkingBody, currentThinkingCard, currentThinkingStartAt, activeActivityGroupRow,
    activeReadBatch, readToolEntries: [...readToolEntries],
  });
  // Keep a few more warm conversations on larger machines, but cap retained
  // DOM size as well as count. Never discard live or unconsumed event targets.
  const entry = chatCache.get(task.id);
  entry.nodes = fragment.querySelectorAll("*").length;
  const large = navigator.deviceMemory >= 8 || (!navigator.deviceMemory && navigator.hardwareConcurrency >= 8);
  const limit = large ? 4 : 3;
  let nodes = [...chatCache.values()].reduce((sum, item) => sum + item.nodes, 0);
  for (const [id, item] of chatCache) {
    if (chatCache.size <= limit && nodes <= (large ? 12000 : 8000)) break;
    if (id === task.id || streamingTaskIds.has(id) || backgroundChatEvents.has(id)) continue;
    nodes -= item.nodes;
    chatCache.delete(id);
  }
}

function renderEmptyChat(message) {
  streamBuffer.flush();
  renderedChatTaskId = null;
  currentAiRow = currentAiTextEl = pendingAgentStartRow = currentThinkingBody = currentThinkingCard = null;
  activeActivityGroupRow = activeReadBatch = null;
  currentAiText = "";
  currentThinkingStartAt = 0;
  currentAiHasContent = false;
  followLiveOutput = true;
  readToolEntries.clear();
  placeholderEl.style.display = "";
  placeholderEl.querySelector("p").textContent = message;
  chatEl.replaceChildren(...[_loadingBarEl, placeholderEl].filter(Boolean));
}

function attachTaskChat(task, cached) {
  if (cached) {
    if (cached.fragment.childNodes.length) {
      chatEl.replaceChildren(...[_loadingBarEl, cached.fragment].filter(Boolean));
    }
    ({
      currentAiRow, currentAiTextEl, currentAiText, pendingAgentStartRow, currentAiHasContent,
      currentThinkingBody, currentThinkingCard, currentThinkingStartAt, activeActivityGroupRow,
      activeReadBatch, followLiveOutput,
    } = cached);
    cached.readToolEntries.forEach(([id, entry]) => readToolEntries.set(id, entry));
    chatEl.scrollTop = cached.scrollTop;
  }
  renderedChatTaskId = task.id;
  const events = backgroundChatEvents.get(task.id);
  backgroundChatEvents.delete(task.id);
  events?.forEach((event) => renderChatEvent(event, task.id));
}

let previewedChatTask = null;
let pendingSelection = null;

async function switchTask(task, force = false, forkSession = false, forceNew = false, { silentUpgrade = false } = {}) {
  if (!task || modelSwitchInProgress) return false;
  if (activeWorkspaceView !== "chat") setWorkspaceView("chat");
  else closeCollapsedTasksPopover();
  if (isSwitchingTask) {
    if (!force && !forkSession && !forceNew) pendingSelection = task;
    return false;
  }
  if (!force && task.id === activeTaskId) {
    markViewed(task.id);
    return false;
  }
  if ((forkSession || forceNew) && streamingTaskIds.has(task.id)) return false;
  isSwitchingTask = true;

  const previousTask = currentTask();
  const previousReady = sessionReady;
  const keepRenderedPreview = Boolean(
    silentUpgrade
    && !forkSession
    && !forceNew
    && previewedChatTask
    && previewedChatTask.taskId === task.id
    && previewedChatTask.sessionFile === task.sessionFile
    && renderedChatTaskId === task.id
  );
  // 若上一个会话是刚新建且完全没有任何操作（无文字/附件/标签）的空草稿，切到其他会话时自动删除消失；
  // 若已输入草稿文字、添加附件或选中标签，则保留该会话并独立保存草稿。
  const prevDraft = previousTask && renderedChatTaskId === previousTask.id ? readComposerDraft() : null;
  const hasUnsentDraft = Boolean(
    prevDraft && (prevDraft.text.trim() || prevDraft.attachments.length || prevDraft.tags.length)
  );
  const dropUnusedDraft = Boolean(
    previousTask
    && previousTask.id !== task.id
    && previousTask._ephemeralDraft
    && !hasUnsentDraft
    && !streamingTaskIds.has(previousTask.id)
  );
  if (dropUnusedDraft) {
    const idx = tasks.findIndex((t) => t.id === previousTask.id);
    if (idx >= 0) tasks.splice(idx, 1);
    releaseTask(previousTask);
    if (previousTask.sessionFile) {
      window.piAgent.deleteSessionFile(previousTask.sessionFile).catch(() => {});
    }
  } else if (!keepRenderedPreview) {
    saveTaskDraft(previousTask);
    cacheRenderedTask(previousTask);
  }
  sessionReady = false;
  activeTaskId = task.id;
  const cached = !keepRenderedPreview && !forkSession && !forceNew && chatCache.get(task.id);
  const hit = cached && cached.sessionFile === task.sessionFile;
  let opening = true;
  let displayedFile = null;
  if (!keepRenderedPreview) {
    previewedChatTask = null;
    renderEmptyChat(task.sessionFile ? "正在恢复对话…" : "描述你的任务，按发送与 Agent 开始对话。");
    if (hit) {
      chatCache.delete(task.id);
      attachTaskChat(task, cached);
    }
    setPlanListOpen(false);
    restoreTaskDraft(task.id);
    currentContextTokens = null;
    contextProgress?.classList.remove("is-compacting");
    renderContextUsage(null);
    renderPlanList();
    renderTaskList();
    renderToolApproval({ open: false });
    updateComposerState();
    if (!hit) showLoadingBar();
  }

  try {
    const project = projectForTask(task);
    if (!hit && !keepRenderedPreview && !forceNew && !forkSession && task.sessionFile &&
        !streamingTaskIds.has(task.id) && !backgroundChatEvents.has(task.id) && window.piAgent.previewTaskHistory) {
      const file = task.sessionFile;
      Promise.resolve().then(() => window.piAgent.previewTaskHistory(file, {cursor:null})).then(async page => {
        if (!opening || currentTask() !== task || !page?.messages?.length) return;
        await restoreTaskHistory(page);
        if (!opening || currentTask() !== task) return;
        displayedFile = file;
        attachTaskChat(task);
      }).catch(error => console.warn("Unable to preview history:", error));
    }
    const result = await window.piAgent.createSession({
      taskId: task.id,
      cwd: project?.path,
      sessionFile: (forkSession ? task.forkSourceSessionFile || task.sessionFile : task.sessionFile) || undefined,
      forkSession,
      forceNew,
    });
    opening = false;
    if (result?.ok === false) throw new Error(result.message || "会话未能打开");
    task.sessionFile = result?.sessionFile || task.sessionFile;
    if (result?.resumable) resumableTasks.add(task.id);
    else resumableTasks.delete(task.id);
    if (keepRenderedPreview && previewedChatTask?.sessionFile === task.sessionFile) {
      previewedChatTask = null;
      attachTaskChat(task);
    } else if (!(hit && cached.sessionFile === task.sessionFile) && !(displayedFile && displayedFile === task.sessionFile)) {
      previewedChatTask = null;
      await restoreTaskHistory();
      attachTaskChat(task);
    }
    chatCache.delete(task.id);
    sessionReady = true;
    const saved = (!pendingSelection || pendingSelection === task) && markViewed(task.id);
    if (!saved && tasks.includes(task)) void saveTaskIndex().catch((error) => console.warn("Unable to save task selection:", error));
    return true;
  } catch (error) {
    console.error("Unable to switch task:", error);
    opening = false;
    if (hit) cacheRenderedTask(task);
    activeTaskId = dropUnusedDraft ? null : previousTask?.id ?? null;
    renderEmptyChat(previousTask ? "描述你的任务，按发送与 Agent 开始对话。" : "点击“新建任务”开始对话。");
    restoreTaskDraft(activeTaskId);
    if (previousTask && !dropUnusedDraft) {
      attachTaskChat(previousTask, chatCache.get(previousTask.id));
      chatCache.delete(previousTask.id);
      if (previousReady) {
        try {
          const previousProject = projectForTask(previousTask);
          await window.piAgent.createSession({ taskId: previousTask.id, cwd: previousProject?.path, sessionFile: previousTask.sessionFile });
          sessionReady = true;
        } catch (restoreError) {
          console.error("Unable to reactivate previous task:", restoreError);
        }
      }
    }
    renderTaskList();
    renderPlanList();
    addError(`创建会话失败：${error?.message ?? error}`);
    return false;
  } finally {
    hideLoadingBar();
    isSwitchingTask = false;
    if (isChangeReviewOpen()) scheduleChangeReviewRefresh();
    const next = pendingSelection;
    pendingSelection = null;
    if (next && tasks.includes(next) && next !== currentTask() && activeWorkspaceView === "chat")
      queueMicrotask(() => switchTask(next));
    for (const id of readyMessages) queueMicrotask(() => drainMessages(id));
    renderToolApproval();
    updateComposerState();
    focusComposerWhenAvailable();
  }
}

async function createTask(projectId = currentTask()?.projectId || null, { allowFolderPick = !projectId } = {}) {
  const task = {
    id: newId("task"),
    title: "新建任务",
    projectId,
    sessionFile: null,
    status: "idle",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    _ephemeralDraft: true,
    _isNewDraft: Boolean(allowFolderPick),
  };
  tasks.unshift(task);
  await saveTaskIndex();
  await switchTask(task, true);
  openTasksPanel();
}

async function recreateActiveTaskSession() {
  await switchTask(ensureActiveTask(), true, false, true);
}

function findOrCreateProject(folderPath) {
  const folderKey = normalizeProjectPath(folderPath);
  let project = projects.find((item) => normalizeProjectPath(item.path) === folderKey);
  if (!project) {
    const normalized = folderPath.replace(/[\\/]+$/, "");
    project = {
      id: newId("project"),
      path: folderPath,
      name: normalized.split(/[\\/]/).pop() || folderPath,
      createdAt: Date.now(),
    };
    projects.unshift(project);
  }
  return project;
}

async function chooseProjectFolder() {
  const folderPath = await window.piAgent.selectProjectFolder();
  if (!folderPath) return;
  const task = ensureActiveTask();
  const project = findOrCreateProject(folderPath);
  task.projectId = project.id;
  saveTaskIndex();
  await switchTask(task, true, Boolean(task.sessionFile));
  renderTaskList();
}

function unbindCurrentTask() {
  const task = currentTask();
  if (!task) return;
  task.projectId = null;
  saveTaskIndex();
  closeProjectBindingPopover();
  renderTaskList();
  switchTask(task, true, Boolean(task.sessionFile));
}

function completeTask(taskId = activeTaskId) {
  const task = tasks.find((entry) => entry.id === taskId);
  if (task?.status === "running") setTaskStatus(task, "idle");
}

function completeActiveTask() {
  completeTask(activeTaskId);
}

/* ---------------- 自定义删除 / 警示确认弹窗 ---------------- */
const uiConfirmOverlay = $("#ui-confirm-overlay");
const uiConfirmDialog = uiConfirmOverlay?.querySelector(".ui-confirm-dialog");
const uiConfirmIcon = $("#ui-confirm-icon");
const uiConfirmTitle = $("#ui-confirm-title");
const uiConfirmDesc = $("#ui-confirm-desc");
const uiConfirmCancel = $("#ui-confirm-cancel");
const uiConfirmOk = $("#ui-confirm-ok");
let uiConfirmResolver = null;
let activeContextTargetEl = null;
let confirmLockedTargetEl = null;

const UI_CONFIRM_ICONS = {
  danger: `<svg viewBox="0 0 20 20" fill="none"><path d="M10 3.2 17.2 16a1.1 1.1 0 0 1-.96 1.65H3.76A1.1 1.1 0 0 1 2.8 16L10 3.2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10 8v4M10 14.5h.01" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>`,
  warning: `<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.2" stroke="currentColor" stroke-width="1.6"/><path d="M10 6.6v4.4M10 13.7h.01" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>`,
};

function setContextTargetHighlight(el) {
  if (activeContextTargetEl && activeContextTargetEl !== confirmLockedTargetEl) {
    activeContextTargetEl.classList.remove("context-target");
  }
  activeContextTargetEl = el || null;
  if (activeContextTargetEl) activeContextTargetEl.classList.add("context-target");
}

function clearContextTargetHighlight(force = false) {
  if (activeContextTargetEl && (force || activeContextTargetEl !== confirmLockedTargetEl)) {
    activeContextTargetEl.classList.remove("context-target");
  }
  if (force && confirmLockedTargetEl) {
    confirmLockedTargetEl.classList.remove("context-target");
    confirmLockedTargetEl = null;
  }
  if (force || activeContextTargetEl !== confirmLockedTargetEl) activeContextTargetEl = null;
}

function closeUiConfirm(result) {
  if (!uiConfirmOverlay || uiConfirmOverlay.classList.contains("hidden")) return;
  uiConfirmOverlay.classList.add("hidden");
  uiConfirmOverlay.setAttribute("aria-hidden", "true");
  if (confirmLockedTargetEl) {
    confirmLockedTargetEl.classList.remove("context-target");
    confirmLockedTargetEl = null;
  }
  const resolve = uiConfirmResolver;
  uiConfirmResolver = null;
  resolve?.(Boolean(result));
}

let noticeTimeout;
function showToast(text) {
  const notice = $("#ui-toast");
  if (!notice) return;
  clearTimeout(noticeTimeout);
  notice.textContent = text;
  notice.classList.add("visible");
  notice.setAttribute("aria-hidden","false");
  noticeTimeout = setTimeout(()=>{
    notice.classList.remove("visible");
    notice.setAttribute("aria-hidden","true");
  },3500);
}

function showUiConfirm({
  title = "确认操作",
  message = "",
  confirmText = "确定",
  cancelText = "取消",
  tone = "danger",
  showCancel = true,
  targetEl = null,
} = {}) {
  if (!uiConfirmOverlay) return Promise.resolve(window.confirm(message));
  if (uiConfirmResolver) closeUiConfirm(false);
  confirmLockedTargetEl = targetEl || null;
  if (confirmLockedTargetEl) confirmLockedTargetEl.classList.add("context-target");
  if (uiConfirmTitle) uiConfirmTitle.textContent = title;
  if (uiConfirmDesc) uiConfirmDesc.textContent = message;
  if (uiConfirmIcon) uiConfirmIcon.innerHTML = tone === "warning" ? UI_CONFIRM_ICONS.warning : UI_CONFIRM_ICONS.danger;
  if (uiConfirmDialog) uiConfirmDialog.classList.toggle("is-warning", tone === "warning");
  if (uiConfirmCancel) {
    uiConfirmCancel.textContent = cancelText;
    uiConfirmCancel.hidden = !showCancel;
  }
  if (uiConfirmOk) {
    uiConfirmOk.textContent = confirmText;
    uiConfirmOk.className = tone === "danger" ? "ui-btn-danger" : "ui-btn-primary";
  }
  uiConfirmOverlay.classList.remove("hidden");
  uiConfirmOverlay.setAttribute("aria-hidden", "false");
  requestAnimationFrame(() => (showCancel ? uiConfirmCancel : uiConfirmOk)?.focus({ preventScroll: true }));
  return new Promise((resolve) => { uiConfirmResolver = resolve; });
}

uiConfirmOverlay?.querySelectorAll("[data-ui-confirm-cancel]").forEach((el) => {
  el.addEventListener("click", () => closeUiConfirm(false));
});
uiConfirmOk?.addEventListener("click", () => closeUiConfirm(true));

let contextProjectId = null;
function openProjectContextMenu(event, project) {
  event.preventDefault();
  closeTaskContextMenu();
  contextProjectId = project.id;
  setContextTargetHighlight(event.currentTarget);
  openContextMenu(projectContextMenu, event.clientX, event.clientY);
}

function openProjectContextMenuAt(project, clientX, clientY, targetEl = null) {
  closeTaskContextMenu();
  contextProjectId = project.id;
  setContextTargetHighlight(targetEl);
  openContextMenu(projectContextMenu, clientX, clientY);
}

function openContextMenu(menu, clientX, clientY) {
  menu.style.left = `${clientX}px`;
  menu.style.top = `${clientY}px`;
  menu.classList.add("open");
  menu.setAttribute("aria-hidden", "false");
  const margin = 8;
  menu.style.left = `${Math.max(margin, Math.min(clientX, window.innerWidth - menu.offsetWidth - margin))}px`;
  menu.style.top = `${Math.max(margin, Math.min(clientY, window.innerHeight - menu.offsetHeight - margin))}px`;
}

let contextTaskId = null;
let renamingTaskId = null;
function openTaskContextMenu(event, task) {
  event.preventDefault();
  closeProjectContextMenu();
  contextTaskId = task.id;
  setContextTargetHighlight(event.currentTarget);
  openContextMenu(taskContextMenu, event.clientX, event.clientY);
}

function renameTask(task) {
  renamingTaskId = task.id;
  renderTaskList();
}

function startActiveTitleInlineRename() {
  if (activeWorkspaceView !== "chat") return;
  const task = currentTask();
  const titleEl = $("#active-task-title");
  if (!task || !titleEl || titleEl.dataset.editing === "true") return;
  titleEl.dataset.editing = "true";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "active-task-title-input";
  input.value = task.title;
  input.maxLength = 80;
  input.setAttribute("aria-label", "修改任务名称");
  titleEl.textContent = "";
  titleEl.appendChild(input);

  let resolved = false;
  const finish = (save) => {
    if (resolved) return;
    resolved = true;
    delete titleEl.dataset.editing;
    const nextTitle = input.value.trim();
    if (save && nextTitle) {
      task.title = nextTitle;
      task.titleSource = "manual";
      saveTaskIndex();
    }
    titleEl.textContent = task.title;
    titleEl.title = task.title;
    renderTaskList();
  };
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("dblclick", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener("blur", () => finish(true));
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

$("#active-task-title")?.addEventListener("dblclick", (event) => {
  if (activeWorkspaceView !== "chat") return;
  event.preventDefault();
  window.getSelection()?.removeAllRanges();
  startActiveTitleInlineRename();
});

async function archiveTask(task) {
  if (isStreaming) {
    addError("请先停止正在运行的任务后再归档。");
    return;
  }
  task.archivedAt = Date.now();
  task.status = "idle";
  const wasActive = task.id === activeTaskId;
  if (wasActive) activeTaskId = null;
  saveTaskIndex();
  renderTaskList();
  if (wasActive) await createTask(task.projectId);
}

async function deleteTask(task, targetEl = null) {
  if (isStreaming) {
    addError("请先停止正在运行的任务后再删除。");
    clearContextTargetHighlight(true);
    return;
  }
  const confirmed = await showUiConfirm({
    title: "删除任务",
    message: `确定删除“${task.title}”吗？该任务及其本地会话记录将被永久删除。`,
    confirmText: "确认删除",
    cancelText: "取消",
    tone: "danger",
    targetEl,
  });
  if (!confirmed) return;
  const hasOtherReference = task.sessionFile && tasks.some((item) => item.id !== task.id
    && normalizeSessionPath(item.sessionFile) === normalizeSessionPath(task.sessionFile));
  task.deletingAt = Date.now();
  try {
    await saveTaskIndex();
  } catch {
    delete task.deletingAt;
    addError("删除准备失败，任务未被删除。");
    return;
  }
  let deletion = null;
  if (task.sessionFile) {
    try {
      if (!hasOtherReference) deletion = await window.piAgent.deleteSessionFile(task.sessionFile);
    } catch (error) {
      delete task.deletingAt;
      await saveTaskIndex().catch(() => {});
      addError(`删除会话文件失败，任务已保留：${error?.message ?? error}`);
      return;
    }
  }
  const wasActive = task.id === activeTaskId;
  const previousTasks = tasks;
  const previousActiveTaskId = activeTaskId;
  tasks = tasks.filter((item) => item.id !== task.id);
  if (wasActive) activeTaskId = null;
  try {
    await saveTaskIndex();
  } catch (error) {
    tasks = previousTasks;
    activeTaskId = previousActiveTaskId;
    delete task.deletingAt;
    if (deletion?.trashPath) await window.piAgent.restoreDeletedSessionFile(deletion.trashPath, task.sessionFile);
    await saveTaskIndex().catch(() => {});
    addError(`删除记录失败，任务已恢复：${error?.message ?? error}`);
    return;
  }
  releaseTask(task);
  renderTaskList();
  if (wasActive) {
    // 删除当前活跃任务后，优先切换到最近运行的其他任务；没有任务则保持空状态。
    const candidate = tasks
      .filter((t) => !t.archivedAt)
      .sort((a, b) => taskSortTime(b) - taskSortTime(a))[0];
    if (candidate) {
      await switchTask(candidate, true);
    } else showEmptyTaskState();
  }
}

async function deleteProject(project, targetEl = null) {
  await recoveryFinished;
  if (!projects.includes(project)) return;
  if (isStreaming) {
    addError("请先停止正在运行的任务后再删除项目。");
    clearContextTargetHighlight(true);
    return;
  }
  const projectTasks = tasks.filter((task) => task.projectId === project.id);
  const confirmedSessions = new Map(projectTasks.map(task => [task, task.sessionFile]));
  const taskLabel = projectTasks.length === 1 ? "1 个任务" : `${projectTasks.length} 个任务`;
  const confirmed = await showUiConfirm({
    title: "删除项目",
    message: `确定删除项目“${project.name}”吗？这将删除项目及其${taskLabel}的本地会话记录。项目文件和单独保存的项目记忆将保留。`,
    confirmText: "确认删除",
    cancelText: "取消",
    tone: "danger",
    targetEl,
  });
  if (!confirmed) return;

  const current = tasks.filter(task => task.projectId === project.id);
  if (!projects.includes(project) || isStreaming || current.length !== confirmedSessions.size ||
      current.some(task => !confirmedSessions.has(task) || confirmedSessions.get(task) !== task.sessionFile || task.deletingAt)) {
    addError('任务列表已变化，请核对后重新删除项目。');
    return;
  }
  const previousTasks = tasks;
  const previousProjects = projects;
  const previousActiveTaskId = activeTaskId;
  projectTasks.forEach((task) => { task.deletingAt = Date.now(); });
  try {
    await saveTaskIndex();
  } catch {
    projectTasks.forEach((task) => { delete task.deletingAt; });
    addError("删除项目准备失败，项目未被删除。");
    return;
  }
  const deletingActiveTask = projectTasks.some((task) => task.id === activeTaskId);
  const projectTaskIds = new Set(projectTasks.map((task) => task.id));
  const sessionFiles = [...new Set(projectTasks.map((task) => task.sessionFile).filter(Boolean))]
    .filter((sessionFile) => !tasks.some((task) => !projectTaskIds.has(task.id)
      && normalizeSessionPath(task.sessionFile) === normalizeSessionPath(sessionFile)));
  const failedDeletions = [];
  const deletions = [];
  for (const sessionFile of sessionFiles) {
    try {
      const deletion = await window.piAgent.deleteSessionFile(sessionFile);
      if (deletion?.trashPath) deletions.push({ ...deletion, sessionFile });
    } catch (error) {
      // The index still needs to be removed; report files that could not be removed.
      failedDeletions.push(error?.message ?? String(error));
    }
  }

  if (failedDeletions.length > 0) {
    projectTasks.forEach((task) => { delete task.deletingAt; });
    await Promise.all(deletions.map((item) => window.piAgent.restoreDeletedSessionFile(item.trashPath, item.sessionFile)));
    await saveTaskIndex().catch(() => {});
    addError(`删除项目失败，项目已保留：${failedDeletions[0]}`);
    return;
  }

  tasks = tasks.filter((task) => task.projectId !== project.id);
  projects = projects.filter((item) => item.id !== project.id);
  if (deletingActiveTask) activeTaskId = null;
  try {
    await saveTaskIndex();
  } catch (error) {
    tasks = previousTasks;
    projects = previousProjects;
    activeTaskId = previousActiveTaskId;
    projectTasks.forEach((task) => { delete task.deletingAt; });
    await Promise.all(deletions.map((item) => window.piAgent.restoreDeletedSessionFile(item.trashPath, item.sessionFile)));
    await saveTaskIndex().catch(() => {});
    addError(`删除项目记录失败，项目已恢复：${error?.message ?? error}`);
    return;
  }
  pendingRecovery?.excludeProject(project);
  projectTasks.forEach(releaseTask);
  renderTaskList();

  if (deletingActiveTask) {
    const candidate = tasks
      .filter((task) => !task.archivedAt)
      .sort((left, right) => taskSortTime(right) - taskSortTime(left))[0];
    if (candidate) await switchTask(candidate, true);
    else showEmptyTaskState();
  }
}

function closeProjectContextMenu(keepHighlight = false) {
  projectContextMenu.classList.remove("open");
  projectContextMenu.setAttribute("aria-hidden", "true");
  contextProjectId = null;
  if (!keepHighlight) clearContextTargetHighlight(false);
}

function closeTaskContextMenu(keepHighlight = false) {
  taskContextMenu.classList.remove("open");
  taskContextMenu.setAttribute("aria-hidden", "true");
  contextTaskId = null;
  if (!keepHighlight) clearContextTargetHighlight(false);
}

function closeProjectBindingPopover() {
  projectBindingPopover.classList.remove("open");
  projectBindingPopover.setAttribute("aria-hidden", "true");
  projectBindingBtn?.setAttribute("aria-expanded", "false");
}

const PANEL_ANIM_MS = 280;   // 任务面板高度动画时长（略大于 CSS .24s）
const SIDENAV_ANIM_MS = 260; // 侧边栏宽度动画时长（略大于 CSS .22s）

function openTasksPanel() {
  tasksPanelEl.classList.remove("settled"); // 展开动画期间 overflow:hidden
  tasksPanelEl.classList.add("open");
  menuTasksEl.classList.add("expanded");
  // 展开动画结束后再允许滚动（避免滚动条闪现）
  // 若面板因纯 CSS 编排有 delay（展开侧边栏后），延迟加上侧边栏时长
  const delayed = sidenavEl.classList.contains("panel-open") && !sidenavEl.classList.contains("collapsed");
  clearTimeout(openTasksPanel._t);
  openTasksPanel._t = setTimeout(
    () => tasksPanelEl.classList.add("settled"),
    PANEL_ANIM_MS + (delayed ? SIDENAV_ANIM_MS : 0)
  );
}
function closeTasksPanel() {
  tasksPanelEl.classList.remove("open");
  tasksPanelEl.classList.remove("settled");
  menuTasksEl.classList.remove("expanded");
  clearTimeout(openTasksPanel._t);
}

/* ---------------- 输入框自适应高度 ---------------- */
function autoResize() {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(inputEl.scrollHeight, 150) + "px";
}

/* ---------------- 交互 ---------------- */
// Message queues belong to conversations. The main process separately schedules
// resource contention between tasks; its "queued" state is still a busy turn.
const readyMessages = new Set();
const heldQueues = new Set();
const steering = new Set();
const pendingSteers = new Map();

async function insertSteer(id, text, attachments = []) {
  const pending = pendingSteers.get(id) ?? [];
  const list = Array.isArray(attachments) ? attachments : [];
  const ticket = { text: String(text ?? "").trim(), attachments: list };
  pending.push(ticket);
  pendingSteers.set(id, pending);
  publishChatEvent(id, { type: "desktop_pending_steer", ticket });
  try {
    const filePaths = list.map((f) => f?.path).filter(Boolean);
    const result = filePaths.length
      ? await window.piAgent.controlTurn(id, "steer", ticket.text, filePaths)
      : await window.piAgent.controlTurn(id, "steer", text);
    if (!result || result.ok === false) throw Error(result?.message || "追加指令失败");
  } catch (error) {
    const index = pending.indexOf(ticket);
    if (index < 0) return; // The SDK already confirmed delivery.
    pending.splice(index, 1);
    if (!pending.length && pendingSteers.get(id) === pending) pendingSteers.delete(id);
    ticket.failed = true;
    ticket.row?.remove();
    throw error;
  }
}
const editingDrafts = new Set();
const noMessages = Object.freeze([]);
let editingQueue = null;
let sendDuringRun = "queue";
const modeKey = "pi_send_during_run";
try { if (localStorage.getItem(modeKey) === "direct") sendDuringRun = "direct"; } catch {}
function paintSendMode() {
  for (const option of document.querySelectorAll("#during-run-mode button"))
    option.setAttribute("aria-pressed", String(option.value === sendDuringRun));
  $("#during-run-help").textContent = sendDuringRun === "queue"
    ? "当前任务完成后，按队列顺序逐条发送" : "将新消息追加到正在执行的任务中，已有队列保持原顺序";
}
paintSendMode();
$("#during-run-mode").addEventListener("click", event => {
  const option = event.target.closest("button");
  if (!option) return;
  sendDuringRun = option.value;
  try { localStorage.setItem(modeKey, sendDuringRun); } catch {}
  paintSendMode();
  updateComposerState();
});

function queueDraft(item) {
  return { text: item.text, attachments: item.attachments ?? [], tags: item.tags ?? [] };
}

const messageUI = createQueueUI({
  async sendNow(item) {
    const task = currentTask();
    if (!task?.messageQueue?.includes(item) || queueSendState() !== 'ready' ||
        (!item.text?.trim() && !item.attachments?.length) || item.tags?.length) return;
    const id = task.id;
    steering.add(id);
    updateComposerState();
    try {
      if (item.attachments?.length && window.piAgent.resolveAttachmentPaths) {
        const files = await window.piAgent.resolveAttachmentPaths(item.attachments.map((f) => f.path));
        if (!item.attachments.every((f) => files?.some((other) => other.path === f.path))) {
          throw Error("附件不可用，请确认原文件仍在后重试。");
        }
      }
      await insertSteer(id, item.text || "", item.attachments || []);
      if (task.messageQueue?.includes(item)) setMessages(task, task.messageQueue.filter(entry => entry !== item));
    } catch (error) {
      publishChatEvent(id, {type:'desktop_chat_error', message:error.message});
    } finally {
      steering.delete(id);
      updateComposerState();
      void drainMessages(id);
    }
  },
  editMessage(item) {
    const task = currentTask();
    if (isSwitchingTask || !task?.messageQueue?.includes(item)) return;
    const draft = combineDraft(queueDraft(item), readComposerDraft());
    if (task.messageQueue.length > 1 && !heldQueues.has(task.id)) editingDrafts.add(task.id);
    taskDrafts.set(task.id, draft);
    task.draftText = draft.text;
    restoreTaskDraft(task.id);
    setMessages(task, task.messageQueue.filter(entry => entry !== item));
    updateComposerState();
    inputEl.focus();
    inputEl.setSelectionRange(item.text.length, item.text.length);
    const images = draft.attachments.filter(file => file.mimeType?.startsWith("image/") && !file.previewDataUrl);
    if (images.length && window.piAgent.resolveAttachmentPaths) {
      window.piAgent.resolveAttachmentPaths(images.map(file => file.path)).then(files => {
        for (const file of images) file.previewDataUrl = files.find(meta => meta.path === file.path)?.previewDataUrl;
        if (pendingAttachments === draft.attachments) renderPendingAttachments();
      }).catch(() => showToast("图片预览不可用，请确认原文件仍在。"));
    }
  },
  change(items) {
    const task = currentTask();
    if (task) setMessages(task, items);
  },
  pause() {
    if (!currentTask()) return;
    heldQueues.add(activeTaskId);
    readyMessages.delete(activeTaskId);
    paintMessages();
  },
  resume() {
    const task = currentTask();
    if (!task || !sessionReady || isSwitchingTask) return;
    if (streamingTaskIds.has(task.id)) {
      heldQueues.delete(task.id);
      paintMessages();
      return;
    }
    editingDrafts.delete(task.id);
    heldQueues.delete(task.id);
    readyMessages.add(task.id);
    drainMessages(task.id);
  },
  editing(value) {
    const id = editingQueue;
    editingQueue = value ? activeTaskId : null;
    if (!value && id) queueMicrotask(() => drainMessages(id));
  },
});

function queueSendState() {
  const id = activeTaskId;
  if (steering.has(id)) return 'sending';
  if (!isCurrentTaskStreaming()) return '';
  return !isSwitchingTask && sessionReady && !modelSwitchInProgress && !queuedTasks.has(id) &&
    !stoppingTaskIds.has(id) && !streamPendingTaskIds.has(id) ? 'ready' : 'waiting';
}

function paintMessages() {
  const task = currentTask();
  const paused = heldQueues.has(activeTaskId) || (!isCurrentTaskStreaming() && (!readyMessages.has(activeTaskId) || editingDrafts.has(activeTaskId)) && !stoppingTaskIds.has(activeTaskId));
  messageUI.render(activeTaskId, task?.messageQueue ?? noMessages, paused, queueSendState());
}

function setMessages(task, items) {
  if (items.length) task.messageQueue = items;
  else {
    delete task.messageQueue;
    editingDrafts.delete(task.id);
    heldQueues.delete(task.id);
    readyMessages.delete(task.id);
  }
  if (task.id === activeTaskId) paintMessages();
  saveTaskIndex().catch(() => publishChatEvent(task.id, { type:"desktop_chat_error", message:"待发消息暂时无法保存，请勿退出应用。" }));
}

const checkingQueue = new Set();
async function drainMessages(id) {
  if (steering.has(id)) return;
  if (checkingQueue.has(id) || heldQueues.has(id) || !readyMessages.has(id) || editingDrafts.has(id) || editingQueue === id || streamingTaskIds.has(id) ||
      stoppingTaskIds.has(id) || isSwitchingTask || (id === activeTaskId && (!sessionReady || modelSwitchInProgress))) return;
  const task = tasks.find(t => t.id === id && !t.archivedAt);
  if (!task?.messageQueue?.length) {readyMessages.delete(id); return;}
  const [item, ...remaining] = task.messageQueue;
  if (item.attachments?.length && window.piAgent.resolveAttachmentPaths) {
    checkingQueue.add(id);
    try {
      const files = await window.piAgent.resolveAttachmentPaths(item.attachments.map(f=>f.path));
      if (!item.attachments.every(f=>files?.some(other=>other.path===f.path))) throw Error("附件不可用");
    } catch {
      heldQueues.add(id);
      readyMessages.delete(id);
      publishChatEvent(id,{type:"desktop_chat_error",message:"队列附件不可用，已暂停。请编辑消息并重新选择文件。"});
      if (id === activeTaskId) paintMessages();
      return;
    } finally { checkingQueue.delete(id); }
    if (!readyMessages.has(id) || heldQueues.has(id) || streamingTaskIds.has(id) || editingDrafts.has(id) || editingQueue===id || stoppingTaskIds.has(id) || isSwitchingTask || !tasks.includes(task)) return;
    if (task.messageQueue?.[0] !== item) return void drainMessages(id);
    remaining.splice(0,remaining.length,...task.messageQueue.slice(1));
  }
  readyMessages.delete(id);
  const snapshot = id === renderedChatTaskId ? messageUI.capture() : null;
  // Claim the head synchronously before any IPC or repeated idle notification.
  if (remaining.length) task.messageQueue = remaining;
  else delete task.messageQueue;
  void submitTurn(task, queueDraft(item), false, item, snapshot);
}

function sendDuringTask() {
  if (!sessionReady || isSwitchingTask || modelSwitchInProgress || stoppingTaskIds.has(activeTaskId)) return;
  const task = currentTask(), draft = readComposerDraft();
  if (!task || (!draft.text.trim() && !draft.attachments.length) || steering.has(task.id)) return;
  if (sendDuringRun === "direct") {
    if (draft.tags.length) {
      addError("直接发送暂不支持工具标签，请切换到队列模式发送工具标签。");
      return;
    }
    return steerCurrentTurn();
  }
  clearSentDraft(task);
  setMessages(task, [...(task.messageQueue ?? []), { id: newId("message"), ...draft }]);
  updateComposerState();
  inputEl.focus();
}

function clearSentDraft(task) {
  editingDrafts.delete(task.id);
  taskDrafts.delete(task.id);
  task.draftText = "";
  if (task.id === activeTaskId) restoreTaskDraft(task.id);
}

let sendMorphTimer = null;
function setSendStoppingState(button, nextStopping) {
  const wasStopping = button.classList.contains("is-stopping");
  if (wasStopping === nextStopping) return;
  button.classList.toggle("is-stopping", nextStopping);
  button.dataset.morph = nextStopping ? "to-stop" : "to-send";
  clearTimeout(sendMorphTimer);
  sendMorphTimer = setTimeout(() => {
    if (button.dataset.morph) delete button.dataset.morph;
  }, 480);
}

function updateComposerState() {
  if (!inputEl.value && !pendingAttachments.length && !selectedTags.length && editingDrafts.delete(activeTaskId)) {
    const id = activeTaskId;
    queueMicrotask(() => drainMessages(id));
  }
  paintMessages();
  const switching = isSwitchingTask || !sessionReady;
  const taskId = activeTaskId;
  const currentStreaming = isCurrentTaskStreaming();
  const stopping = stoppingTaskIds.has(taskId);
  const queued = queuedTasks.get(taskId);
  const running = currentStreaming && !queued && !switching && !stopping && !streamPendingTaskIds.has(taskId);
  const retry = !currentStreaming && !switching && retryDrafts.has(taskId) && !resumableTasks.has(taskId);
  const hasInput = Boolean(inputEl.value.trim() || pendingAttachments.length);
  $("#retry-turn").hidden = !retry;
  const progress = $("#turn-progress");
  const summaries = [...(activeTurnMetrics.get(taskId)?.bots?.values() ?? [])].map(botSummary);
  progress.title = summaries.join("\n") || workStage.get(taskId) || "运行中";
  progress.textContent = retry ? "上轮未完成" : workStage.get(taskId) || (summaries.length ? "助手协作" : "运行中");
  progress.classList.toggle("sr-only", !running);
  progress.hidden = !running && !retry;
  paintQueue(taskQueue, pendingAgentStartRow, queued, switching || stopping);
  const canSend = !switching && !modelSwitchInProgress && (inputEl.value.trim().length > 0 || pendingAttachments.length > 0);
  btnAttachment.disabled = switching || (currentStreaming && sendDuringRun === "direct") || stopping;
  if (currentStreaming && hasInput && !stopping) {
    const direct = sendDuringRun === "direct";
    btnSend.disabled = !canSend || steering.has(taskId) || (direct && !running);
    setSendStoppingState(btnSend, false);
    btnSend.title = direct ? "直接发送到当前任务" : "加入队列";
  } else if (currentStreaming || stopping) {
    btnSend.disabled = stopping || switching;
    setSendStoppingState(btnSend, true);
    btnSend.title = stopping ? "正在停止生成" : queued ? "取消排队" : "停止运行";
  } else {
    btnSend.disabled = !canSend;
    setSendStoppingState(btnSend, false);
    btnSend.title = isStreaming ? "发送（另有任务在后台运行）" : "发送";
  }
  const resume = resumableTasks.has(taskId) && !currentStreaming && !stopping && !hasInput && !selectedTags.length;
  btnSend.classList.toggle("is-resuming", resume);
  if (resume) {
    btnSend.disabled = switching || modelSwitchInProgress;
    btnSend.title = "继续上次中断的任务";
  }
  btnSend.setAttribute("aria-label", btnSend.title);
}

function markTaskStreaming(taskId, on) {
  if (!taskId) return;
  if (on) streamingTaskIds.add(taskId);
  else {
    if (queuedTasks.delete(taskId)) renderTaskList();
    for (const ticket of pendingSteers.get(taskId) ?? []) {
      ticket.ended = true;
      ticket.row?.classList.remove("steer-pending");
      if (ticket.note) ticket.note.textContent = "本轮已结束，未确认接收";
    }
    pendingSteers.delete(taskId);
    streamingTaskIds.delete(taskId);
    streamPendingTaskIds.delete(taskId);
  }
  isStreaming = streamingTaskIds.size > 0;
  const task = tasks.find((entry) => entry.id === taskId);
  if (on) setTaskStatus(task, "running");
  else completeTask(taskId);
  if (taskId === activeTaskId) updateComposerState();
}

function isCurrentTaskStreaming() {
  return streamingTaskIds.has(activeTaskId);
}

function isAnyTaskStreaming() {
  return streamingTaskIds.size > 0;
}

async function sendPrompt(overrideDraft = null) {
  if (modelSwitchInProgress || isSwitchingTask || !sessionReady || isCurrentTaskStreaming() || stoppingTaskIds.has(activeTaskId)) return;
  const task = currentTask();
  if (!task) return;
  return submitTurn(task, overrideDraft ?? readComposerDraft(), !overrideDraft);
}

async function submitTurn(task, draft, clearInput, queueItem = null, snapshot = null) {
  const visible = task.id === renderedChatTaskId;
  const text = draft.text.trim();
  if (!text && !draft.attachments.length) return;

  const origin = visible && clearInput && text ? captureText(inputEl) : null;
  retryDrafts.delete(task.id);
  resumableTasks.delete(task.id);
  const previousTitle = task.title;
  if (task.title === "新建任务" && task.titleSource !== "manual") {
    task.titleSource = "auto";
    task.title = provisionalTitle(text, draft.attachments[0]?.name);
  }
  if (task._ephemeralDraft || task._isNewDraft) {
    delete task._ephemeralDraft;
    delete task._isNewDraft;
    updateProjectBinding();
  }
  readyMessages.delete(task.id);
  const active = beginTurnMetrics(task.id, draft, previousTitle);
  active.titleAtSubmit = task.title;
  active.queueItem = queueItem;
  if (visible) {
    currentTurnArtifactRefs.clear();
    currentTurnBinaryImages = [];
    lastFinalizedAiRow = null;
    active.userRow = addUserMsg(text, draft.attachments, draft.tags);
    if (clearInput) clearSentDraft(task);
  } else {
    publishChatEvent(task.id, { type:"desktop_queued_message", text, turn:active });
  }
  streamPendingTaskIds.add(task.id);
  markTaskStreaming(task.id, true);
  if (visible) {
    showAgentStartingStatus();
    if (origin) {
      // A visual effect must never prevent dispatch of a submitted turn.
      try { flyText(origin, active.userRow, chatEl); }
      catch (error) { console.warn("Send animation unavailable", error); }
    }
    if (snapshot) {
      messageUI.fly(snapshot, active.userRow);
      requestAnimationFrame(() => {
        if (task.id === renderedChatTaskId && active.userRow.isConnected) scrollToBottom({ force:true });
      });
    }
  }
  // Persist the task and claimed queue head before starting a recoverable run.
  void saveTaskIndex().catch(()=>showToast("任务索引暂时无法保存"));
  try {
    const result = await window.piAgent.prompt(text, draft.attachments.map((attachment) => attachment.path), {
      taskId: task.id,
      queueIfBusy: true,
      clientSubmittedAt: active.startedAt,
      mcpServerIds: draft.tags.filter((tag) => tag.kind === "mcp").map((tag) => tag.id),
      skillIds: draft.tags.filter((tag) => tag.kind === "skill").map((tag) => tag.id),
      teamCollab: botStudio?.isTeamCollabEnabled?.() ?? true,
    }, task.id);
    if (result?.ok === false) throw new Error(result.message || "任务未能启动");
  } catch (error) {
    if (activeTurnMetrics.get(task.id) === active) handleTaskError(error?.message ?? error, task.id);
  }
}

async function resumeInterruptedTurn() {
  const task = currentTask();
  if (!task || !resumableTasks.has(task.id) || btnSend.disabled || isCurrentTaskStreaming()) return;
  const id = task.id;
  resumableTasks.delete(id);
  retryDrafts.delete(id);
  const turn = beginTurnMetrics(id, { text:"", attachments:[], tags:[] }, task.title);
  turn.titleAtSubmit = task.title;
  turn.userStarted = false;
  streamPendingTaskIds.add(id);
  markTaskStreaming(id, true);
  showAgentStartingStatus();
  try {
    const result = await window.piAgent.recoverTurn(id);
    if (!result?.ok) throw Error(result?.message || "无法继续该任务");
  } catch (error) {
    resumableTasks.add(id);
    if (activeTurnMetrics.get(id) === turn) handleTaskError(error.message,id);
    updateComposerState();
  }
}

async function stopCurrentTurn() {
  const taskId = activeTaskId;
  if (isSwitchingTask || stoppingTaskIds.has(taskId) || !isCurrentTaskStreaming()) return;
  readyMessages.delete(taskId);
  stoppingTaskIds.add(taskId);
  updateComposerState();
  try {
    const result = await window.piAgent.abort(taskId);
    if (result?.ok === false) throw new Error(result.message || "停止请求未成功");
    if (!result?.cancelledQueue) blockPlanItem(tasks.find((task) => task.id === taskId), "用户已停止当前轮执行");
    discardFailedTurn(taskId);
    clearToolApprovals(taskId);
    markTaskStreaming(taskId, false);
    publishChatEvent(taskId, { type: "agent_end" });
  } catch (error) {
    publishChatEvent(taskId, { type: "desktop_chat_error", message: `停止回复失败：${error?.message ?? error}` });
  } finally {
    stoppingTaskIds.delete(taskId);
    updateComposerState();
  }
}

async function steerCurrentTurn() {
  const taskId = activeTaskId;
  const text = inputEl.value;
  const attachments = [...pendingAttachments];
  if (steering.has(taskId) || (!text.trim() && !attachments.length) || selectedTags.length) return;
  steering.add(taskId);
  updateComposerState();
  try {
    await insertSteer(taskId, text, attachments);
    const task = tasks.find(t => t.id === taskId);
    const draft = taskId === activeTaskId ? readComposerDraft() : taskDrafts.get(taskId);
    const sameAttachments = (draft?.attachments?.length || 0) === attachments.length &&
      attachments.every((file, idx) => draft?.attachments?.[idx]?.path === file?.path);
    if (task && draft?.text === text && sameAttachments && !draft.tags.length) {
      clearSentDraft(task);
      saveTaskIndex().catch(() => {});
    }
  } catch (err) { publishChatEvent(taskId, { type: "desktop_chat_error", message: err.message }); }
  finally {
    steering.delete(taskId);
    updateComposerState();
    void drainMessages(taskId);
  }
}
$("#retry-turn").onclick = async () => {
  const id = activeTaskId, draft = retryDrafts.get(id);
  if (!draft || isCurrentTaskStreaming()) return;
  if (!await showUiConfirm({title:"重试上轮请求", message:"将重新发送上轮请求，已有草稿会保留。已执行的操作不会撤销，请先核对记录，避免重复操作。", confirmText:"重新发送",tone:"warning"})) return;
  if (id !== activeTaskId || isCurrentTaskStreaming()) return;
  if (retryDrafts.get(id) === draft) await sendPrompt(draft);
};
btnSend.addEventListener("click", () => {
  if (btnSend.classList.contains("is-resuming")) void resumeInterruptedTurn();
  else if (btnSend.classList.contains("is-stopping")) void stopCurrentTurn();
  else if (isCurrentTaskStreaming()) void sendDuringTask();
  else void sendPrompt();
});
$("#cancel-queue").addEventListener("click", () => {
  if (queuedTasks.has(activeTaskId)) void stopCurrentTurn();
});
inputEl.addEventListener("keydown", (e) => {
  // 自动补全下拉打开时，优先处理导航键
  if (autocompleteOpen) {
    if (e.key === "ArrowDown") { e.preventDefault(); moveAutocomplete(1); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); moveAutocomplete(-1); return; }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); confirmAutocomplete(); return; }
    if (e.key === "Escape") { e.preventDefault(); closeAutocomplete(); return; }
    if (e.key === "Tab") { e.preventDefault(); confirmAutocomplete(); return; }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (e.isComposing || e.repeat) return;
    if (isCurrentTaskStreaming()) {
      if (!btnSend.disabled) void sendDuringTask();
    } else void sendPrompt();
  }
});
let prewarmInputTimer = null;
let lastPrewarmRequestedAt = 0;
function scheduleConnectionPrewarm() {
  if (!inputEl.value.trim() || !window.piAgent?.prewarmConnection) return;
  const now = Date.now();
  if (now - lastPrewarmRequestedAt < 20_000) return;
  if (prewarmInputTimer !== null) return;
  prewarmInputTimer = setTimeout(() => {
    prewarmInputTimer = null;
    if (!inputEl.value.trim()) return;
    lastPrewarmRequestedAt = Date.now();
    void window.piAgent.prewarmConnection().catch(() => {});
  }, 120);
}
let draftSaveTimer;
inputEl.addEventListener("input", () => {
  const task = currentTask();
  clearTimeout(draftSaveTimer);
  if (task && sessionReady && !isSwitchingTask) {
    saveTaskDraft(task);
    draftSaveTimer = setTimeout(()=>saveTaskIndex().catch(()=>showToast("草稿暂时无法保存")),400);
  }
});
inputEl.addEventListener("input", () => { autoResize(); updateComposerState(); handleAutocompleteInput(); scheduleConnectionPrewarm(); });
chatEl.addEventListener("click", (event) => {
  const suggestion = event.target.closest("[data-task-draft]");
  if (!suggestion || inputEl.disabled) return;
  inputEl.value = suggestion.dataset.taskDraft;
  inputEl.dispatchEvent(new Event("input", { bubbles: true }));
  inputEl.focus();
});
inputEl.addEventListener("click", () => closeAutocomplete());
inputEl.addEventListener("blur", () => { setTimeout(() => closeAutocomplete(), 150); });
inputEl.addEventListener("paste", (event) => { void handleComposerPaste(event); });
document.addEventListener("paste", (event) => {
  if (event.defaultPrevented) return;
  if (event.target === inputEl || inputEl.contains(event.target)) return;
  const tag = String(event.target?.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || event.target?.isContentEditable) return;
  if (document.body.classList.contains("in-subview")) return;
  if (settingsOverlay && !settingsOverlay.classList.contains("hidden")) return;
  void handleComposerPaste(event);
});
const composerBoxEl = $(".composer-box");
if (composerBoxEl) {
  composerBoxEl.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    composerBoxEl.classList.add("is-drag-over");
  });
  composerBoxEl.addEventListener("dragleave", (event) => {
    if (!composerBoxEl.contains(event.relatedTarget)) composerBoxEl.classList.remove("is-drag-over");
  });
  composerBoxEl.addEventListener("drop", (event) => { void handleComposerDrop(event); });
}
btnAttachment.addEventListener("click", selectAttachments);

/* ═══════════════ MCP 自动补全 ═══════════════ */
const autocompleteEl = $("#autocomplete-dropdown");

let autocompleteOpen = false;
let autocompleteItems = [];   // 当前匹配项
let autocompleteIndex = 0;    // 当前高亮索引
let autocompleteStart = -1;   // 匹配文本在输入框中的起始位置
let autocompleteEnd = -1;     // 匹配文本在输入框中的结束位置（光标处）
let autocompletePrefix = "";  // 匹配到的原文前缀
let selectedTags = [];        // 已选标签 {kind, id, name}

// Skill 由模型按需选择，或通过加号菜单手动指定，不参与输入联想。
let autocompleteRequestId = 0;
let integrationCandidateCache = { expiresAt: 0, entries: null };

async function fetchIntegrationCandidates() {
  if (integrationCandidateCache.entries && integrationCandidateCache.expiresAt > Date.now()) {
    return integrationCandidateCache.entries;
  }
  try {
    const data = await window.piAgent.listIntegrations();
    const entries = (data.mcpServers || []).filter((m) => m.enabled !== false)
      .map((m) => ({ kind: "mcp", id: m.id, name: m.name, desc: m.source }));
    integrationCandidateCache = { entries, expiresAt: Date.now() + 5000 };
    return entries;
  } catch { return []; }
}

function invalidateIntegrationCandidateCache() {
  integrationCandidateCache = { expiresAt: 0, entries: null };
}

// 计算当前光标前的匹配前缀（≥2 个字符）
function currentMatchPrefix() {
  const pos = inputEl.selectionStart;
  const text = inputEl.value.slice(0, pos);
  const m = text.match(/([A-Za-z][A-Za-z0-9_\-]{1,})$/);
  if (!m) return null;
  return { prefix: m[1], start: pos - m[1].length };
}

async function handleAutocompleteInput() {
  const match = currentMatchPrefix();
  if (!match) { closeAutocomplete(); return; }
  const requestId = ++autocompleteRequestId;
  const inputSnapshot = inputEl.value;
  const cursorPosition = inputEl.selectionStart;
  autocompleteStart = match.start;
  autocompleteEnd = inputEl.selectionStart; // 光标位置（匹配前缀结束处）
  autocompletePrefix = match.prefix;
  const candidates = await fetchIntegrationCandidates();
  if (requestId !== autocompleteRequestId || inputEl.value !== inputSnapshot || inputEl.selectionStart !== cursorPosition) return;
  const lower = match.prefix.toLowerCase();
  // 重合度排序：前缀开头匹配 > 包含匹配 > 其他
  autocompleteItems = candidates
    .filter((c) => c.name.toLowerCase().includes(lower))
    .sort((a, b) => {
      const an = a.name.toLowerCase(), bn = b.name.toLowerCase();
      const aStart = an.startsWith(lower) ? 0 : 1;
      const bStart = bn.startsWith(lower) ? 0 : 1;
      if (aStart !== bStart) return aStart - bStart;
      return an.indexOf(lower) - bn.indexOf(lower);
    })
    .slice(0, 8);
  if (!autocompleteItems.length) { closeAutocomplete(); return; }
  autocompleteIndex = 0;
  renderAutocomplete();
}

function renderAutocomplete() {
  autocompleteEl.innerHTML = autocompleteItems.map((item, i) => {
    const icon = integrationIconMarkup(item.kind);
    return `<button class="ac-item ${item.kind}${i === autocompleteIndex ? " active" : ""}"
      role="option" data-index="${i}" aria-selected="${i === autocompleteIndex}">
      <span class="ac-icon">${icon}</span>
      <span class="ac-text">
        <div class="ac-name">${escapeIntegrationText(item.name)}</div>
        <div class="ac-desc">${escapeIntegrationText(item.desc)}</div>
      </span>
      <span class="ac-kind">MCP</span>
    </button>`;
  }).join("");
  autocompleteEl.classList.remove("hidden");
  autocompleteEl.setAttribute("aria-hidden", "false");
  closeOtherComposerMenus("autocomplete");
  autocompleteOpen = true;
  autocompleteEl.querySelectorAll(".ac-item").forEach((el) => {
    el.addEventListener("mousedown", (e) => { e.preventDefault(); confirmAutocomplete(Number(el.dataset.index)); });
    el.addEventListener("mousemove", () => { autocompleteIndex = Number(el.dataset.index); highlightAutocomplete(); });
  });
}

function highlightAutocomplete() {
  autocompleteEl.querySelectorAll(".ac-item").forEach((el, i) => {
    el.classList.toggle("active", i === autocompleteIndex);
    el.setAttribute("aria-selected", String(i === autocompleteIndex));
  });
  const active = autocompleteEl.querySelectorAll(".ac-item")[autocompleteIndex];
  active?.scrollIntoView({ block: "nearest" });
}

function moveAutocomplete(delta) {
  autocompleteIndex = (autocompleteIndex + delta + autocompleteItems.length) % autocompleteItems.length;
  highlightAutocomplete();
}

function confirmAutocomplete(index) {
  const item = autocompleteItems[index ?? autocompleteIndex];
  if (!item) return;
  // 用标签名替换输入框中匹配到的前缀文本（使用检测时记录的位置，避免点击后光标漂移）
  const before = inputEl.value.slice(0, autocompleteStart);
  const after = inputEl.value.slice(autocompleteEnd);
  // 只有当当前匹配前缀仍在输入框中时才替换（防止用户在此期间继续编辑）
  const currentMatch = inputEl.value.slice(autocompleteStart, autocompleteEnd);
  if (currentMatch !== autocompletePrefix) {
    closeAutocomplete();
    return;
  }
  // 删除输入框中匹配的前缀文本，光标回到删除处；标签只显示在标签栏
  inputEl.value = before + after;
  inputEl.setSelectionRange(before.length, before.length);
  // 记录标签并渲染
  if (!selectedTags.some((t) => t.id === item.id)) {
    selectedTags.push(item);
    renderTagBar();
  }
  closeAutocomplete();
  autoResize();
  updateComposerState();
  inputEl.focus();
}

function closeAutocomplete() {
  autocompleteRequestId += 1;
  autocompleteEl.classList.add("hidden");
  autocompleteEl.setAttribute("aria-hidden", "true");
  autocompleteOpen = false;
  autocompleteItems = [];
  autocompleteStart = -1;
  autocompleteEnd = -1;
  autocompletePrefix = "";
}

function renderTagBar() {
  if (!selectedTags.length) { tagBarEl.classList.add("hidden"); tagBarEl.innerHTML = ""; return; }
  tagBarEl.classList.remove("hidden");
  tagBarEl.innerHTML = selectedTags.map((tag, i) => {
    const icon = integrationIconMarkup(tag.kind);
    return `<span class="tag-chip" data-tag-index="${i}">
      <span class="tag-icon">${icon}</span>${escapeIntegrationText(tag.name)}
      <button class="tag-remove" data-remove="${i}" title="移除">×</button>
    </span>`;
  }).join("");
  tagBarEl.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedTags.splice(Number(btn.dataset.remove), 1);
      renderTagBar();
    });
  });
}

function renderWorkspacePluginsView() {
  if (!workspacePluginsBodyEl) return;
  const mcpList = integrationState.mcpServers ?? [];
  const skillList = Array.isArray(integrationState?.skills) ? integrationState.skills : [];
  workspacePluginsBodyEl.innerHTML = "";

  const renderGroup = (title, kind, items, emptyText) => {
    const section = document.createElement("div");
    const heading = document.createElement("div");
    heading.className = "subview-section-title";
    heading.textContent = `${title} (${items.length})`;
    section.appendChild(heading);

    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "subview-empty";
      empty.textContent = emptyText;
      section.appendChild(empty);
      workspacePluginsBodyEl.appendChild(section);
      return;
    }

    const grid = document.createElement("div");
    grid.className = "subview-grid";
    items.forEach((entry) => {
      const card = document.createElement("article");
      card.className = "subview-card";
      card.tabIndex = 0;
      card.setAttribute("role", "button");
      const top = document.createElement("div");
      top.className = "subview-card-top";
      const nameEl = document.createElement("strong");
      nameEl.textContent = entry.name || entry.id || "未命名插件";
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "menu-settings-toggle";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-checked", String(Boolean(entry.enabled)));
      toggle.title = entry.enabled ? "已启用" : "已停用";
      toggle.innerHTML = "<span></span>";
      toggle.addEventListener("click", async (event) => {
        event.stopPropagation();
        await setIntegrationEnabled(kind, entry.id, !entry.enabled);
        renderWorkspacePluginsView();
        if (activePluginDetail && activePluginDetail.kind === kind && activePluginDetail.id === entry.id) {
          const updated = (kind === "mcp" ? integrationState.mcpServers : integrationState.skills)?.find((i) => i.id === entry.id);
          if (updated) syncPluginDetailModalState(Boolean(updated.enabled));
        }
      });
      top.append(nameEl, toggle);

      const descText = entry.description || entry.command || entry.url || entry.source || "已安装的扩展";
      const desc = document.createElement("p");
      desc.textContent = descText;
      card.append(top, desc);
      card.addEventListener("click", (event) => {
        if (event.target.closest(".menu-settings-toggle")) return;
        openPluginDetailModal(kind, entry);
      });
      card.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          if (event.target.closest(".menu-settings-toggle")) return;
          event.preventDefault();
          openPluginDetailModal(kind, entry);
        }
      });
      grid.appendChild(card);
    });
    section.appendChild(grid);
    workspacePluginsBodyEl.appendChild(section);
  };

  renderGroup("MCP 服务器", "mcp", mcpList, "暂未配置 MCP 服务器，可在“设置 → 扩展与联网 → MCP 服务”扫描并导入。");
  renderGroup("Skill 技能", "skills", skillList, "暂未安装 Skill，可在“设置 → Skill 管理”导入。");
}

const pluginDetailOverlay = $("#plugin-detail-overlay");
const pluginDetailTitle = $("#plugin-detail-title");
const pluginDetailKind = $("#plugin-detail-kind");
const pluginDetailIcon = $("#plugin-detail-icon");
const pluginDetailStatusText = $("#plugin-detail-status-text");
const pluginDetailToggle = $("#plugin-detail-toggle");
const pluginDetailDesc = $("#plugin-detail-desc");
let activePluginDetail = null;

function syncPluginDetailModalState(enabled) {
  if (pluginDetailToggle) pluginDetailToggle.setAttribute("aria-checked", String(Boolean(enabled)));
  if (pluginDetailStatusText) pluginDetailStatusText.textContent = enabled ? "当前状态：已启用" : "当前状态：已停用";
}

function openPluginDetailModal(kind, entry) {
  if (!pluginDetailOverlay || !entry) return;
  activePluginDetail = { kind, id: entry.id };
  const isMcp = kind === "mcp";
  if (pluginDetailTitle) pluginDetailTitle.textContent = entry.name || entry.id || "未命名插件";
  if (pluginDetailKind) pluginDetailKind.textContent = isMcp ? "MCP 服务器" : "Skill 技能";
  if (pluginDetailIcon) pluginDetailIcon.innerHTML = integrationIconMarkup(isMcp ? "mcp" : "skill");
  if (pluginDetailDesc) {
    const details = [
      entry.description,
      entry.command ? `命令：${entry.command}` : "",
      entry.url ? `地址：${entry.url}` : "",
      entry.source ? `来源：${entry.source}` : "",
    ].filter(Boolean).join("\n\n");
    pluginDetailDesc.textContent = details || "暂无详细说明";
  }
  syncPluginDetailModalState(Boolean(entry.enabled));
  pluginDetailOverlay.classList.remove("hidden");
  pluginDetailOverlay.setAttribute("aria-hidden", "false");
}

function closePluginDetailModal() {
  if (!pluginDetailOverlay || pluginDetailOverlay.classList.contains("hidden")) return;
  pluginDetailOverlay.classList.add("hidden");
  pluginDetailOverlay.setAttribute("aria-hidden", "true");
  activePluginDetail = null;
}

pluginDetailOverlay?.querySelectorAll("[data-plugin-detail-close]").forEach((el) => {
  el.addEventListener("click", closePluginDetailModal);
});
$("#btn-plugin-detail-settings")?.addEventListener("click", () => {
  const targetPane = activePluginDetail?.kind === "skills" ? "skills" : "mcp";
  closePluginDetailModal();
  openSettings(targetPane);
});
pluginDetailToggle?.addEventListener("click", async () => {
  if (!activePluginDetail) return;
  const next = pluginDetailToggle.getAttribute("aria-checked") !== "true";
  syncPluginDetailModalState(next);
  await setIntegrationEnabled(activePluginDetail.kind, activePluginDetail.id, next);
  renderWorkspacePluginsView();
});

async function setWorkspaceView(view) {
  closeCollapsedTasksPopover();
  const next = view === "bot" || view === "plugins" || view === "purge" ? view : "chat";
  activeWorkspaceView = next;
  if (next === "chat") markViewed(activeTaskId);
  const inSubview = next !== "chat";
  workspaceEl?.classList.toggle("in-subview", inSubview);
  sidenavEl?.classList.toggle("in-subview", inSubview);
  workspaceBotViewEl?.classList.toggle("hidden", next !== "bot");
  workspacePluginsViewEl?.classList.toggle("hidden", next !== "plugins");
  workspacePurgeViewEl?.classList.toggle("hidden", next !== "purge");
  purgeView.setVisible(next === "purge");

  sidenavNavButtons.forEach((btn) => {
    const active = btn.dataset.workspaceView === next;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  });

  const titleEl = $("#active-task-title");
  if (titleEl) {
    const title = next === "bot" ? "Bot" : next === "plugins" ? "插件" : next === "purge" ? "Purge" : (currentTask()?.title || "新对话");
    titleEl.textContent = title;
    titleEl.title = title;
  }

  if (next === "plugins") {
    try {
      integrationState = await window.piAgent.listIntegrations();
    } catch {
      // keep existing integrationState on error
    }
    renderWorkspacePluginsView();
  }
  botStudio?.onWorkspaceViewChange?.(next);
}

sidenavNavButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.workspaceView;
    setWorkspaceView(activeWorkspaceView === target ? "chat" : target);
  });
});

document.querySelectorAll("[data-return-chat]").forEach((btn) => {
  btn.addEventListener("click", () => setWorkspaceView("chat"));
});

$("#btn-plugins-open-settings")?.addEventListener("click", () => {
  openSettings("mcp");
});

btnNewTask.addEventListener("click", () => {
  setWorkspaceView("chat");
  createTask(null, { allowFolderPick: true });
});
$("#btn-add-project-task")?.addEventListener("click", async (event) => {
  event.stopPropagation();
  const folderPath = await window.piAgent.selectProjectFolder();
  if (!folderPath) return;
  setWorkspaceView("chat");
  const project = findOrCreateProject(folderPath);
  toggleProjectCollapsed(project.id, false);
  await createTask(project.id, { allowFolderPick: false });
});
$("#btn-add-unprojected-task")?.addEventListener("click", async (event) => {
  event.stopPropagation();
  setWorkspaceView("chat");
  await createTask(null, { allowFolderPick: true });
});
projectBindingBtn.addEventListener("click", () => {
  renderProjectBindingPopover();
  const willOpen = !projectBindingPopover.classList.contains("open");
  projectBindingPopover.classList.toggle("open", willOpen);
  projectBindingPopover.setAttribute("aria-hidden", String(!willOpen));
  projectBindingBtn.setAttribute("aria-expanded", String(willOpen));
});
projectBindingPopover.addEventListener("click", async (event) => {
  const btn = event.target.closest("button");
  const action = btn?.dataset.projectAction;
  if (!action) return;
  if (action === "unbind") {
    unbindCurrentTask();
    return;
  }
  if (action === "bind-project") {
    const projectId = btn.dataset.projectId;
    const project = projects.find((item) => item.id === projectId);
    closeProjectBindingPopover();
    if (!project) return;
    const task = ensureActiveTask();
    if (task.projectId === project.id) return;
    task.projectId = project.id;
    saveTaskIndex();
    renderTaskList();
    await switchTask(task, true, Boolean(task.sessionFile));
    return;
  }
  if (action === "reselect") {
    closeProjectBindingPopover();
    chooseProjectFolder();
  }
});
projectContextMenu.addEventListener("click", async (event) => {
  const action = event.target.closest("button")?.dataset.projectContextAction;
  const project = projects.find((item) => item.id === contextProjectId);
  if (!action || !project) return;
  const targetEl = activeContextTargetEl;
  if (action === "delete-project") {
    closeProjectContextMenu(true);
    await deleteProject(project, targetEl);
    return;
  }
  closeProjectContextMenu(false);
  if (action === "new-task") await createTask(project.id);
  if (action === "memory") await openProjectMemory(project, targetEl);
});
taskContextMenu.addEventListener("click", async (event) => {
  const action = event.target.closest("button")?.dataset.taskContextAction;
  const task = tasks.find((item) => item.id === contextTaskId);
  if (!action || !task) return;
  const targetEl = activeContextTargetEl;
  if (action === "delete") {
    closeTaskContextMenu(true);
    await deleteTask(task, targetEl);
    return;
  }
  closeTaskContextMenu(false);
  if (action === "rename") renameTask(task);
  if (action === "archive") await archiveTask(task);
});

// 侧边栏折叠/展开
// 收缩：任务面板与侧边栏宽度并行动画，避免串行导致的停顿和拖沓。
// 展开：先开展侧边栏，再显示任务面板，避免窄栏下的文字闪动。
const sidenavEl = $("#sidenav");
const btnToggleSidenav = $("#btn-toggle-sidenav");
let sidenavAnimating = false;

function setSidenavCollapsed(collapsed) {
  sidenavEl.classList.toggle("collapsed", collapsed);
  btnToggleSidenav.title = collapsed ? "展开侧边栏" : "收起侧边栏";
  btnToggleSidenav.setAttribute("aria-label", collapsed ? "展开侧边栏" : "收起侧边栏");
}

// 等某元素指定属性的 transitionend（带超时兜底，防止事件漏发）
function afterTransition(el, prop, timeout) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; el.removeEventListener("transitionend", onEnd); resolve(); } };
    const onEnd = (e) => { if (e.target === el && e.propertyName === prop) finish(); };
    el.addEventListener("transitionend", onEnd);
    setTimeout(finish, timeout);
  });
}

btnToggleSidenav.addEventListener("click", async () => {
  if (sidenavAnimating) return;
  const willCollapse = !sidenavEl.classList.contains("collapsed");
  const panelOpen = tasksPanelEl.classList.contains("open");

  sidenavAnimating = true;
  try {
    if (willCollapse) {
      if (panelOpen) {
        // 两条过渡同一周期启动：面板淡出并收高，侧边栏同步收宽。
        // rAF 让浏览器先记录面板展开态，防止 max-height 过渡被合并成跳变。
        const wait = afterTransition(tasksPanelEl, "max-height", PANEL_ANIM_MS + 80);
        closeTasksPanel();
        menuTasksEl.classList.add("was-open");
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const sideWait = afterTransition(sidenavEl, "width", SIDENAV_ANIM_MS + 80);
        setSidenavCollapsed(true);
        await Promise.all([wait, sideWait]);
      } else {
        setSidenavCollapsed(true);
        await afterTransition(sidenavEl, "width", SIDENAV_ANIM_MS + 80);
      }
    } else {
      closeCollapsedTasksPopover();
      const reopen = menuTasksEl.classList.contains("was-open");
      if (reopen) {
        // 第一步：开展侧边栏，等宽度动画结束
        setSidenavCollapsed(false);
        await afterTransition(sidenavEl, "width", SIDENAV_ANIM_MS + 80);
        // 第二步：开面板
        openTasksPanel();
        menuTasksEl.classList.remove("was-open");
        await afterTransition(tasksPanelEl, "max-height", PANEL_ANIM_MS + 80);
      } else {
        setSidenavCollapsed(false);
        await afterTransition(sidenavEl, "width", SIDENAV_ANIM_MS + 80);
      }
    }
  } finally {
    sidenavAnimating = false;
  }
});

function closeCollapsedTasksPopover() {
  if (!collapsedTasksPopEl || collapsedTasksPopEl.getAttribute("aria-hidden") === "true") return;
  collapsedTasksPopEl.setAttribute("aria-hidden", "true");
  menuTasksEl.classList.remove("popover-open");
  if (sidenavEl.classList.contains("collapsed")) menuTasksEl.setAttribute("aria-expanded", "false");
}

function renderCollapsedTasksPopover() {
  if (!collapsedTasksBodyEl) return;
  collapsedTasksBodyEl.innerHTML = "";
  const collapsedProjects = loadCollapsedProjectIds();
  const orderedProjects = [...projects].sort((a, b) => b.createdAt - a.createdAt);

  const makePopTaskItem = (task) => {
    const item = document.createElement("button");
    item.type = "button";
    const isActive = activeWorkspaceView === "chat" && task.id === activeTaskId;
    item.className = "tp-item" + (isActive ? " active" : "");
    item.innerHTML = taskRowContent;
    item.querySelector(".tp-name").textContent = task.title;
    displayTaskState(item, task);
    item.addEventListener("click", () => {
      closeCollapsedTasksPopover();
      setWorkspaceView("chat");
      switchTask(task);
    });
    return item;
  };

  const projSection = document.createElement("div");
  projSection.className = "tp-section";
  projSection.innerHTML = `<div class="tp-title">项目</div><div class="tp-list"></div>`;
  const projList = projSection.querySelector(".tp-list");
  if (orderedProjects.length === 0) {
    projList.innerHTML = `<div class="tp-empty">选择文件夹后会显示项目</div>`;
  } else {
    orderedProjects.forEach((project) => {
      const isCollapsed = collapsedProjects.has(project.id);
      const group = document.createElement("div");
      group.className = "tp-project" + (isCollapsed ? " collapsed" : "");
      const header = document.createElement("button");
      header.type = "button";
      header.className = "tp-project-header";
      header.setAttribute("aria-expanded", String(!isCollapsed));
      header.innerHTML = `<span class="tp-project-chevron" aria-hidden="true"><svg viewBox="0 0 12 12" fill="none"><path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="tp-project-icon ui-svg-icon" aria-hidden="true">${UI_SVG_FOLDER}</span><span class="tp-project-name"></span>`;
      header.querySelector(".tp-project-name").textContent = project.name;
      header.title = project.path;
      header.addEventListener("click", () => {
        const nextCollapsed = !group.classList.contains("collapsed");
        group.classList.toggle("collapsed", nextCollapsed);
        header.setAttribute("aria-expanded", String(!nextCollapsed));
        toggleProjectCollapsed(project.id, nextCollapsed);
        renderTaskList();
      });
      group.appendChild(header);

      const projectTasks = tasks
        .filter((task) => task.projectId === project.id && !task.archivedAt)
        .sort((a, b) => taskSortTime(b) - taskSortTime(a));
      const wrap = document.createElement("div");
      wrap.className = "tp-project-tasks-wrap";
      const children = document.createElement("div");
      children.className = "tp-project-tasks";
      if (projectTasks.length === 0) {
        children.innerHTML = `<div class="tp-empty">暂无任务</div>`;
      } else {
        projectTasks.forEach((task) => children.appendChild(makePopTaskItem(task)));
      }
      wrap.appendChild(children);
      group.appendChild(wrap);
      projList.appendChild(group);
    });
  }
  collapsedTasksBodyEl.appendChild(projSection);

  const unprojectedTasks = tasks
    .filter((task) => !task.projectId && !task.archivedAt)
    .sort((a, b) => taskSortTime(b) - taskSortTime(a));
  const unprojSection = document.createElement("div");
  unprojSection.className = "tp-section";
  unprojSection.innerHTML = `<div class="tp-title">非项目对话</div><div class="tp-list"></div>`;
  const unprojList = unprojSection.querySelector(".tp-list");
  if (unprojectedTasks.length === 0) {
    unprojList.innerHTML = `<div class="tp-empty">暂无非项目对话</div>`;
  } else {
    unprojectedTasks.forEach((task) => unprojList.appendChild(makePopTaskItem(task)));
  }
  collapsedTasksBodyEl.appendChild(unprojSection);
}

function openCollapsedTasksPopover() {
  if (!collapsedTasksPopEl) return;
  renderCollapsedTasksPopover();
  collapsedTasksPopEl.setAttribute("aria-hidden", "false");
  menuTasksEl.classList.add("popover-open");
  menuTasksEl.setAttribute("aria-expanded", "true");
  const rect = menuTasksEl.getBoundingClientRect();
  const popRect = collapsedTasksPopEl.getBoundingClientRect();
  const top = Math.max(42, Math.min(rect.top - 6, window.innerHeight - popRect.height - 12));
  const left = Math.min(rect.right + 10, window.innerWidth - popRect.width - 12);
  collapsedTasksPopEl.style.left = `${left}px`;
  collapsedTasksPopEl.style.top = `${top}px`;
}

document.addEventListener("pointerdown", (event) => {
  if (!event.isTrusted) return;
  if (!collapsedTasksPopEl || collapsedTasksPopEl.getAttribute("aria-hidden") === "true") return;
  if (collapsedTasksPopEl.contains(event.target) || menuTasksEl.contains(event.target)) return;
  closeCollapsedTasksPopover();
}, true);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeCollapsedTasksPopover();
});
window.addEventListener("resize", closeCollapsedTasksPopover);
$("#btn-ctp-new-task")?.addEventListener("click", () => {
  closeCollapsedTasksPopover();
  setWorkspaceView("chat");
  createTask();
});

// "任务"菜单：展开态切换任务列表面板，折叠态在按钮右侧弹出任务列表气泡框
menuTasksEl.addEventListener("click", () => {
  if (sidenavEl.classList.contains("collapsed")) {
    const isOpen = collapsedTasksPopEl?.getAttribute("aria-hidden") === "false";
    if (isOpen) closeCollapsedTasksPopover();
    else openCollapsedTasksPopover();
    return;
  }
  document.querySelectorAll(".menu-item").forEach((x) => x.classList.remove("active"));
  menuTasksEl.classList.add("active");
  menuTasksEl.classList.remove("was-open");
  if (tasksPanelEl.classList.contains("open")) {
    closeTasksPanel();
    sidenavEl.classList.remove("panel-open");
  } else {
    openTasksPanel();
  }
});

function closeArchive() {
  archiveOverlay?.classList.add("hidden");
  archiveOverlay?.setAttribute("aria-hidden", "true");
}

function renderArchiveList() {
  if (!archiveList) return;
  const archived = tasks.filter((task) => task.archivedAt).sort((a, b) => b.archivedAt - a.archivedAt);
  if (!archived.length) {
    archiveList.innerHTML = '<div class="archive-empty">暂无归档对话</div>';
    return;
  }
  archiveList.innerHTML = archived.map((task) => {
    const project = projectForTask(task);
    const meta = `${project?.name || "非项目对话"} · ${formatArchiveTime(task.archivedAt)}`;
    return `<article class="archive-item"><div class="archive-item-main"><div class="archive-item-title">${escapeHtml(task.title || "未命名对话")}</div><div class="archive-item-meta">${escapeHtml(meta)}</div></div><div class="archive-item-actions"><button type="button" data-archive-action="restore" data-task-id="${escapeHtml(task.id)}">恢复</button><button type="button" class="danger" data-archive-action="delete" data-task-id="${escapeHtml(task.id)}">删除</button></div></article>`;
  }).join("");
  archiveList.querySelectorAll("[data-archive-action]").forEach((button) => button.addEventListener("click", async () => {
    const task = tasks.find((item) => item.id === button.dataset.taskId);
    if (!task) return;
    if (button.dataset.archiveAction === "restore") {
      task.archivedAt = null;
    saveTaskIndex();
      renderTaskList();
      renderArchiveList();
      return;
    }
    await deleteTask(task);
    renderArchiveList();
  }));
}

function openArchive() {
  renderArchiveList();
  archiveOverlay?.classList.remove("hidden");
  archiveOverlay?.setAttribute("aria-hidden", "false");
}

$("#btn-close-archive")?.addEventListener("click", closeArchive);
archiveOverlay?.querySelector(".conversation-tool-backdrop")?.addEventListener("click", closeArchive);

const toolApprovalOverlay = $("#tool-approval-overlay");
const toolApprovalDescription = $("#tool-approval-description");
const toolApprovalArgs = $("#tool-approval-args");

const btnTaskApproval = $("#btn-task-approval");
const btnApproveTool = $("#btn-approve-tool");
const btnDenyTool = $("#btn-deny-tool");
const resolvingApprovals = new Set();
let shownApprovalId = null;

function approvalLabel(taskId) {
  return toolApprovalsByTask.get(taskId)?.size ? "待确认" : "";
}

function renderToolApproval({ open = true } = {}) {
  const queue = toolApprovalsByTask.get(activeTaskId);
  const request = queue?.values().next().value;
  btnTaskApproval.hidden = !request;
  if (request) btnTaskApproval.textContent = queue.size > 1 ? `待确认 ${queue.size}` : "待确认";
  const show = Boolean(request && open && !isSwitchingTask && activeWorkspaceView === "chat");
  toolApprovalOverlay.classList.toggle("hidden", !show);
  toolApprovalOverlay.setAttribute("aria-hidden", String(!show));
  if (!show) {
    shownApprovalId = null;
    return;
  }
  const resolving = resolvingApprovals.has(request.approvalId);
  btnApproveTool.disabled = btnDenyTool.disabled = resolving;
  if (shownApprovalId === request.approvalId) return;
  shownApprovalId = request.approvalId;
  const title = currentTask()?.title || "当前任务";
  const isCuaReq = String(request.toolName || "").startsWith("cua_");
  const isSshReq = String(request.toolName || "").startsWith("ssh_");
  if (isCuaReq) {
    const pres = getToolPresentation(request.toolName, request.args);
    const summary = getToolSummary(request.toolName, request.args);
    toolApprovalDescription.textContent = `“${title}”中的 Agent 请求电脑操控：${pres.label}${summary ? ` · ${summary}` : ""}。允许后屏幕四周将亮起跑马灯提示，按 Alt+Shift+Esc 可随时停止。`;
  } else if (isSshReq) {
    const pres = getToolPresentation(request.toolName, request.args);
    const summary = getToolSummary(request.toolName, request.args);
    toolApprovalDescription.textContent = `“${title}”中的 Agent 请求远程服务器操作：${pres.label}${summary ? ` · ${summary}` : ""}。请确认目标与参数后允许。`;
  } else {
    toolApprovalDescription.textContent = `“${title}”中的 Agent 请求执行 ${request.toolName}。请确认是否允许本次操作。`;
  }
  toolApprovalArgs.textContent = JSON.stringify(request.args ?? {}, null, 2);
  $("#btn-defer-tool").focus();
}

const botPrompts = new Map();
let independentApproval = Promise.resolve();
function showToolApproval(request) {
  if (request?.independentBot && request.approvalId) {
    const id = request.approvalId;
    if (request.cancelled) {
      if (botPrompts.get(id) && botPrompts.get(id) === uiConfirmResolver) closeUiConfirm(false);
      botPrompts.delete(id);
      return;
    }
    botPrompts.set(id, null);
    independentApproval = independentApproval.then(async () => {
      if (!botPrompts.has(id)) return;
      const pending = showUiConfirm({ title: "独立 Bot 请求执行 " + request.toolName,
        message: request.taskId.slice(4) + "\n" + JSON.stringify(request.args ?? {}, null, 2),
        confirmText: "允许本次", cancelText: "拒绝", tone:"warning" });
      botPrompts.set(id, uiConfirmResolver);
      const approved = await pending;
      if (!botPrompts.delete(id)) return;
      await window.piAgent.resolveToolApproval(request.approvalId, approved, request.taskId);
    }).catch(err => console.warn("Bot 审批已失效",err));
    return;
  }
  const taskId = request?.taskId ?? activeTaskId;
  if (!request?.approvalId || !tasks.some((task) => task.id === taskId)) return;
  let queue = toolApprovalsByTask.get(taskId);
  if (!queue) toolApprovalsByTask.set(taskId, queue = new Map());
  if (queue.has(request.approvalId)) return;
  const pageTarget = ["browser_click", "browser_type", "browser_press_key", "browser_scroll"].includes(request.toolName)
    ? browserGuard.capture() : null;
  queue.set(request.approvalId, { ...request, taskId, pageTarget });
  notifications.notify({taskId, title:tasks.find(t => t.id === taskId)?.title, kind:"approval"});
  renderTaskList();
  if (taskId === activeTaskId) renderToolApproval({ open: queue.size === 1 || Boolean(shownApprovalId) });
}

function clearToolApprovals(taskId) {
  browserGuard.clear(taskId);
  if (!toolApprovalsByTask.delete(taskId)) return;
  renderTaskList();
  if (activeTaskId === taskId) renderToolApproval({ open: false });
}

async function resolveToolApproval(approved) {
  const taskId = activeTaskId;
  const queue = toolApprovalsByTask.get(taskId);
  const request = queue?.get(shownApprovalId);
  if (!request || resolvingApprovals.has(request.approvalId)) return;
  resolvingApprovals.add(request.approvalId);
  renderToolApproval();
  try {
    let pageChanged = false;
    if (approved && request.pageTarget) {
      const target = await request.pageTarget;
      if (toolApprovalsByTask.get(taskId)?.get(request.approvalId) !== request) return;
      pageChanged = !browserGuard.authorize(request, target);
    }
    const result = await window.piAgent.resolveToolApproval(request.approvalId, approved && !pageChanged, taskId, pageChanged);
    if (result?.ok === false) throw new Error(result.error || result.message || "确认请求已失效");
    if (pageChanged) publishChatEvent(taskId, { type: "desktop_chat_error", message: PAGE_CHANGED });
    queue.delete(request.approvalId);
    if (!queue.size && toolApprovalsByTask.get(taskId) === queue) toolApprovalsByTask.delete(taskId);
    renderTaskList();
  } catch (error) {
    browserGuard.revoke(request.approvalId);
    publishChatEvent(taskId, { type: "desktop_chat_error", message: `提交执行确认失败：${error?.message ?? error}` });
  } finally {
    resolvingApprovals.delete(request.approvalId);
    if (taskId === activeTaskId) {
      const wasOpen = Boolean(shownApprovalId);
      renderToolApproval({ open: wasOpen });
      if (wasOpen && !shownApprovalId) focusComposerWhenAvailable();
    }
  }
}

function deferToolApproval() {
  renderToolApproval({ open: false });
  btnTaskApproval.focus();
}

btnTaskApproval.addEventListener("click", () => renderToolApproval());
$("#btn-defer-tool").addEventListener("click", deferToolApproval);
toolApprovalOverlay.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    deferToolApproval();
  }
});
btnApproveTool.addEventListener("click", () => resolveToolApproval(true));
btnDenyTool.addEventListener("click", () => resolveToolApproval(false));

const turnReview = createTurnReview({getTaskId: () => activeTaskId,confirm:showUiConfirm});
const refreshGitReview = createReviewPanel({
  getTaskId: () => activeTaskId,
  async compose(text, run = false) {
    if (run) {
      if (isCurrentTaskStreaming() || isSwitchingTask || !sessionReady || modelSwitchInProgress) {
        await showUiConfirm({ title:"任务尚未就绪", message:"请等待当前任务完成后再开始测试。", showCancel:false, tone:"warning" });
        return;
      }
      setChangeReviewOpen(false);
      return sendPrompt({text,attachments:[],tags:[]});
    }
    setChangeReviewOpen(false);
    inputEl.value = [inputEl.value, text].filter(Boolean).join("\n");
    inputEl.dispatchEvent(new Event("input"));
    inputEl.focus();
  },
  getCwd: () => projectForTask(currentTask())?.path,
  confirm: showUiConfirm,
});
function refreshChangeReview() {
  return Promise.all([refreshGitReview(),turnReview.refresh()]);
}
const changeReviewView = $("#change-review-view");
const internalBrowserView = $("#internal-browser-view");
let internalBrowser = $("#internal-browser");
const browserAddress = $("#browser-address");
const browserBack = $("#btn-browser-back");
const browserForward = $("#btn-browser-forward");
const browserAutomationStatus = $("#browser-automation-status");
const browserAutomationOutput = $("#browser-automation-output");
const browserAutomationSelector = $("#browser-automation-selector");
const browserAutomationText = $("#browser-automation-text");
const browserAutomationButtons = [$("#btn-browser-inspect"), $("#btn-browser-click"), $("#btn-browser-type"), $("#btn-browser-scroll")].filter(Boolean);
const WORKBENCH_MIN_WIDTH = 320;
const WORKBENCH_MAX_WIDTH = 620;
const WORKBENCH_COMPACT_BREAKPOINT = 1050;
let workbenchResizeState = null;
let workbenchReviewRefreshTimer = null;
let reviewSelection = null;
let workbenchResizeFrame = null;
let workbenchWindowResizeFrame = null;

function isChangeReviewOpen() {
  return Boolean(appShell?.classList.contains("workbench-open"));
}

function maxWorkbenchWidth() {
  return Math.max(
    WORKBENCH_MIN_WIDTH,
    Math.min(WORKBENCH_MAX_WIDTH, Math.floor((appShell?.clientWidth || window.innerWidth) * 0.48))
  );
}

function currentWorkbenchWidth() {
  const stored = Number.parseFloat(getComputedStyle(appShell).getPropertyValue("--workbench-width"));
  return Number.isFinite(stored) ? stored : 420;
}

function setWorkbenchWidth(width, persist = false, maxWidthOverride = null, updateAccessibility = true) {
  if (!appShell) return;
  const maxWidth = Number.isFinite(maxWidthOverride) ? maxWidthOverride : maxWorkbenchWidth();
  const next = Math.round(Math.min(maxWidth, Math.max(WORKBENCH_MIN_WIDTH, Number(width) || 420)));
  appShell.style.setProperty("--workbench-width", `${next}px`);
  syncSidenavWidth?.();
  if (updateAccessibility) {
    workbenchResizer?.setAttribute("aria-valuemin", String(WORKBENCH_MIN_WIDTH));
    workbenchResizer?.setAttribute("aria-valuemax", String(maxWidth));
    workbenchResizer?.setAttribute("aria-valuenow", String(next));
  }
  if (persist) localStorage.setItem(WORKBENCH_WIDTH_STORAGE_KEY, String(next));
  return next;
}

function initializeSidenavResize() {
  const handle = $("#sidenav-resizer");
  const key = "pi_sidenav_width";
  const min = 180;
  const saved = Number(localStorage.getItem(key));
  let preferred = saved >= min && saved <= 480 ? saved : null;
  let drag = null;
  function sync(width = preferred) {
    const right = isChangeReviewOpen() && innerWidth > WORKBENCH_COMPACT_BREAKPOINT ? currentWorkbenchWidth() : 0;
    const max = Math.max(min, Math.min(480, appShell.clientWidth - right - 360));
    const actual = Math.round(Math.min(max, Math.max(min, width ?? (innerWidth <= 1000 ? 200 : 242))));
    appShell.style.setProperty("--nav-width", actual + "px");
    handle.setAttribute("aria-valuemin", min);
    handle.setAttribute("aria-valuemax", max);
    handle.setAttribute("aria-valuenow", actual);
    return actual;
  }
  function save(width) {
    preferred = width == null ? null : sync(width);
    if (preferred == null) {
      localStorage.removeItem(key);
      sync();
    } else localStorage.setItem(key, preferred);
  }
  function finish(event) {
    if (!drag || (event.pointerId != null && event.pointerId !== drag.id)) return;
    const {id, width} = drag;
    drag = null;
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    document.body.classList.remove("sidenav-resizing");
    if (event.type === "pointerup" && width != null) save(width);
    else sync();
  }
  handle.onpointerdown = event => {
    if (drag || event.button !== 0 || !event.isPrimary || sidenavAnimating) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    drag = {id:event.pointerId, x:event.clientX, start:sidenavEl.offsetWidth};
    document.body.classList.add("sidenav-resizing");
  };
  handle.onpointermove = event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (event.clientX !== drag.x || drag.width != null) {
      drag.width = sync(drag.start + event.clientX - drag.x);
    }
  };
  handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = finish;
  window.addEventListener("blur", finish);
  handle.ondblclick = () => save(null);
  handle.onkeydown = event => {
    const step = event.shiftKey ? 32 : 8;
    const width = Number(handle.getAttribute("aria-valuenow"));
    if (event.key === "ArrowLeft") save(width - step);
    else if (event.key === "ArrowRight") save(width + step);
    else if (event.key === "Home") save(min);
    else if (event.key === "End") save(480);
    else if (event.key === "Enter") save(null);
    else return;
    event.preventDefault();
  };
  new ResizeObserver(() => {
    handle.hidden = !sidenavEl.offsetWidth;
  }).observe(sidenavEl);
  new MutationObserver(() => { if (!drag) sync(); }).observe(appShell, {attributeFilter:["class"]});
  return sync;
}

let syncSidenavWidth;
function initializeWorkbenchLayout() {
  syncSidenavWidth = initializeSidenavResize();
  const stored = Number.parseFloat(localStorage.getItem(WORKBENCH_WIDTH_STORAGE_KEY));
  setWorkbenchWidth(Number.isFinite(stored) ? stored : 420);
  window.addEventListener("resize", () => {
    if (workbenchWindowResizeFrame !== null) return;
    workbenchWindowResizeFrame = window.requestAnimationFrame(() => {
      workbenchWindowResizeFrame = null;
      setWorkbenchWidth(currentWorkbenchWidth());
    });
  });

  workbenchResizer?.addEventListener("pointerdown", (event) => {
    if (!isChangeReviewOpen() || window.innerWidth <= WORKBENCH_COMPACT_BREAKPOINT || event.button !== 0) return;
    event.preventDefault();
    const maxWidth = maxWorkbenchWidth();
    const startWidth = currentWorkbenchWidth();
    workbenchResizeState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      maxWidth,
      pendingWidth: startWidth,
    };
    workbenchResizer.setPointerCapture?.(event.pointerId);
    document.body.classList.add("workbench-resizing");
  });

  window.addEventListener("pointermove", (event) => {
    if (!workbenchResizeState || event.pointerId !== workbenchResizeState.pointerId) return;
    const state = workbenchResizeState;
    state.pendingWidth = Math.min(state.maxWidth, Math.max(WORKBENCH_MIN_WIDTH, state.startWidth + state.startX - event.clientX));
    if (workbenchResizeFrame !== null) return;
    workbenchResizeFrame = window.requestAnimationFrame(() => {
      workbenchResizeFrame = null;
      if (!workbenchResizeState) return;
      setWorkbenchWidth(workbenchResizeState.pendingWidth, false, workbenchResizeState.maxWidth, false);
    });
  });

  const finishWorkbenchResize = (event) => {
    if (!workbenchResizeState || event.pointerId !== workbenchResizeState.pointerId) return;
    const state = workbenchResizeState;
    if (workbenchResizeFrame !== null) {
      window.cancelAnimationFrame(workbenchResizeFrame);
      workbenchResizeFrame = null;
    }
    setWorkbenchWidth(state.pendingWidth, true, state.maxWidth);
    workbenchResizeState = null;
    document.body.classList.remove("workbench-resizing");
  };
  window.addEventListener("pointerup", finishWorkbenchResize);
  window.addEventListener("pointercancel", finishWorkbenchResize);

  workbenchResizer?.addEventListener("keydown", (event) => {
    if (!isChangeReviewOpen() || window.innerWidth <= WORKBENCH_COMPACT_BREAKPOINT) return;
    const step = event.shiftKey ? 32 : 16;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setWorkbenchWidth(currentWorkbenchWidth() + step, true);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setWorkbenchWidth(currentWorkbenchWidth() - step, true);
    }
  });
}

function scheduleChangeReviewRefresh() {
  if (!isChangeReviewOpen() || isSwitchingTask) return;
  window.clearTimeout(workbenchReviewRefreshTimer);
  workbenchReviewRefreshTimer = window.setTimeout(() => {
    if (isChangeReviewOpen() && !isSwitchingTask) refreshChangeReview();
  }, 120);
}

function setChangeReviewOpen(open) {
  window.clearTimeout(workbenchReviewRefreshTimer);
  appShell?.classList.toggle("workbench-open", open);
  changeReviewPanel?.setAttribute("aria-hidden", String(!open));
  btnChangeReview?.setAttribute("aria-expanded", String(open));
  if (!open) setChangeReviewView("review");
}

function setChangeReviewView(view, { focus = true } = {}) {
  const showBrowser = view === "browser";
  const showTerminal = view === "terminal";
  turnReview.showPreview(view === "preview");
  changeReviewView?.classList.toggle("hidden", view !== "review");
  internalBrowserView?.classList.toggle("hidden", !showBrowser);
  terminalView?.classList.toggle("hidden", !showTerminal);
  document.querySelectorAll("[data-review-view]").forEach((button) => {
    button.classList.toggle("active", button.dataset.reviewView === view);
  });
  btnWorkbenchBrowser?.classList.toggle("active", showBrowser);
  btnWorkbenchTerminal?.classList.toggle("active", showTerminal);
  if (showBrowser) {
    clearTimeout(browserIdleTimer);
    browserIdleTimer = null;
    ensureInternalBrowserLoaded();
    updateBrowserNavigation();
    if (focus) internalBrowser?.focus();
  } else {
    scheduleBrowserIdleReclaim();
  }
  if (showTerminal) renderTerminalLocation();
}

let browserTabs = [];
let activeBrowserTabId = "";
const browserGuard = createBrowserApprovalGuard(internalBrowser, () => activeBrowserTabId);
let terminalType = localStorage.getItem("pi_workbench_terminal_type") === "cmd" ? "cmd" : "powershell";
let activeTerminalRequestId = null;

function browserTabLabel(url, fallback) {
  try { return new URL(url).hostname || fallback; } catch { return fallback; }
}

function loadBrowserTabs() {
  try { browserTabs = JSON.parse(localStorage.getItem(BROWSER_TABS_STORAGE_KEY) || "[]"); } catch { browserTabs = []; }
  browserTabs = browserTabs.filter((tab) => tab && typeof tab.id === "string" && typeof tab.url === "string");
  if (!browserTabs.length) browserTabs = [{ id: crypto.randomUUID(), title: "浏览器 1", url: "https://www.bing.com" }];
  activeBrowserTabId = browserTabs.some((tab) => tab.id === activeBrowserTabId) ? activeBrowserTabId : browserTabs[0].id;
  persistBrowserTabs();
}

function persistBrowserTabs() {
  localStorage.setItem(BROWSER_TABS_STORAGE_KEY, JSON.stringify(browserTabs));
}

function activeBrowserTab() {
  return browserTabs.find((tab) => tab.id === activeBrowserTabId) || browserTabs[0];
}

function setWorkbenchMenu(menu, open) {
  if (!menu) return;
  menu.classList.toggle("open", open);
  menu.setAttribute("aria-hidden", String(!open));
  const button = menu === browserTabMenu ? btnWorkbenchBrowser : btnWorkbenchTerminal;
  button?.setAttribute("aria-expanded", String(open));
}

function renderBrowserTabMenu() {
  if (!browserTabList) return;
  browserTabList.innerHTML = browserTabs.map((tab, index) => `<button type="button" role="menuitem" data-browser-tab-id="${escapeHtml(tab.id)}" class="${tab.id === activeBrowserTabId ? "selected" : ""}"><span>${escapeHtml(tab.title || `浏览器 ${index + 1}`)}</span><small>${escapeHtml(browserTabLabel(tab.url, "新页面"))}</small></button>`).join("");
  browserTabList.querySelectorAll("[data-browser-tab-id]").forEach((button) => button.addEventListener("click", () => switchBrowserTab(button.dataset.browserTabId)));
}

async function switchBrowserTab(tabId) {
  const next = browserTabs.find((tab) => tab.id === tabId);
  if (!next) return;
  browserGuard.invalidate();
  const current = activeBrowserTab();
  if (current && internalBrowser?.getURL?.()) current.url = internalBrowser.getURL();
  activeBrowserTabId = next.id;
  persistBrowserTabs();
  renderBrowserTabMenu();
  setWorkbenchMenu(browserTabMenu, false);
  setChangeReviewView("browser");
  if (browserAddress) browserAddress.value = next.url;
  await navigateInternalBrowser(next.url);
}

async function addBrowserTab() {
  const tab = { id: crypto.randomUUID(), title: `浏览器 ${browserTabs.length + 1}`, url: "https://www.bing.com" };
  browserTabs.push(tab);
  await switchBrowserTab(tab.id);
}

function renderTerminalLocation() {
  const projectPath = projectForTask(currentTask())?.path || "未选择项目";
  if (terminalCwd) terminalCwd.textContent = projectPath;
  if (terminalTypeLabel) terminalTypeLabel.textContent = terminalType === "cmd" ? "命令提示符" : "PowerShell";
  const prompt = $("#terminal-prompt");
  if (prompt) prompt.textContent = terminalType === "cmd" ? "CMD" : "PS";
}

function appendTerminalOutput(value, stream = "stdout") {
  if (!terminalOutput || !value) return;
  let next = terminalOutput.textContent + String(value);
  if (next.length > 220000) {
    next = "[已省略早期终端输出]\n" + next.slice(-180000);
  }
  terminalOutput.textContent = next;
  terminalOutput.classList.toggle("has-error", stream === "stderr");
  terminalOutput.scrollTop = terminalOutput.scrollHeight;
}

async function runTerminalCommand() {
  const command = terminalCommandInput?.value.trim();
  if (!command || activeTerminalRequestId) return;
  const projectPath = projectForTask(currentTask())?.path;
  const requestId = crypto.randomUUID();
  activeTerminalRequestId = requestId;
  terminalCommandInput.value = "";
  btnStopTerminal.disabled = false;
  appendTerminalOutput(`\n${terminalType === "cmd" ? "CMD" : "PS"} ${command}\n`);
  try {
    const result = await window.piAgent.runTerminalCommand({ requestId, cwd: projectPath, shellType: terminalType, command });
    appendTerminalOutput(`\n[进程结束：${result.code ?? "未知"}]\n`);
  } catch (error) {
    appendTerminalOutput(`\n[终端错误：${error?.message ?? error}]\n`, "stderr");
  } finally {
    if (activeTerminalRequestId === requestId) activeTerminalRequestId = null;
    btnStopTerminal.disabled = true;
  }
}

function updateBrowserNavigation() {
  if (!internalBrowser) return;
  browserBack.disabled = !internalBrowser.canGoBack?.();
  browserForward.disabled = !internalBrowser.canGoForward?.();
}

function normalizeBrowserAddress(value) {
  const input = String(value ?? "").trim();
  if (!input) return "https://www.bing.com";
  if (/^https?:\/\//i.test(input)) return input;
  if (/^[a-z0-9.-]+(?::\d+)?(?:\/|$)/i.test(input)) return `https://${input}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(input)}`;
}

function getBrowserOpenLocation() {
  return localStorage.getItem(BROWSER_OPEN_LOCATION_STORAGE_KEY) === "external" ? "external" : "internal";
}

function renderBrowserOpenLocation() {
  const location = getBrowserOpenLocation();
  document.querySelectorAll("[data-browser-location]").forEach((button) => {
    button.setAttribute("aria-checked", String(button.dataset.browserLocation === location));
  });
}

async function openConversationUrl(value) {
  const url = normalizeBrowserAddress(value);
  if (getBrowserOpenLocation() === "external") {
    await window.piAgent.openExternalUrl(url);
    return;
  }
  if (!isChangeReviewOpen()) setChangeReviewOpen(true);
  setChangeReviewView("browser");
  if (browserAddress) browserAddress.value = url;
  await navigateInternalBrowser(url);
}

let browserWebviewInitialized = false;
let browserWebviewReadyPromise = null;
let browserIdleTimer = null;
let browserAutomationDepth = 0;

function reclaimIdleInternalBrowser() {
  if (!internalBrowser || !browserWebviewInitialized || browserAutomationDepth > 0) return;
  if (isChangeReviewOpen() && internalBrowserView && !internalBrowserView.classList.contains("hidden")) return;
  const active = activeBrowserTab();
  const currentUrl = internalBrowser.getURL?.();
  if (active && currentUrl && /^https?:\/\//i.test(currentUrl)) {
    active.url = currentUrl;
    active.title = browserTabLabel(currentUrl, active.title);
    persistBrowserTabs();
  }
  const fresh = document.createElement("webview");
  fresh.id = "internal-browser";
  fresh.className = "internal-browser";
  fresh.setAttribute("partition", "persist:pi-browser");
  internalBrowser.replaceWith(fresh);
  internalBrowser = fresh;
  browserGuard.attach(fresh);
  bindInternalBrowserEvents(fresh);
  browserWebviewInitialized = false;
  browserWebviewReadyPromise = null;
}

function scheduleBrowserIdleReclaim() {
  clearTimeout(browserIdleTimer);
  browserIdleTimer = null;
  if (!browserWebviewInitialized || browserAutomationDepth > 0) return;
  if (isChangeReviewOpen() && internalBrowserView && !internalBrowserView.classList.contains("hidden")) return;
  browserIdleTimer = setTimeout(() => {
    browserIdleTimer = null;
    reclaimIdleInternalBrowser();
  }, 3 * 60 * 1000);
}

function ensureInternalBrowserLoaded(targetUrl) {
  if (!internalBrowser) return Promise.resolve();
  clearTimeout(browserIdleTimer);
  browserIdleTimer = null;
  const desired = normalizeBrowserAddress(targetUrl || activeBrowserTab()?.url || "https://www.bing.com");
  if (!browserWebviewInitialized && !internalBrowser.getAttribute("src")) {
    browserWebviewInitialized = true;
    browserWebviewReadyPromise = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        internalBrowser.removeEventListener("dom-ready", done);
        internalBrowser.removeEventListener("did-fail-load", done);
        resolve();
      };
      internalBrowser.addEventListener("dom-ready", done, { once: true });
      internalBrowser.addEventListener("did-fail-load", done, { once: true });
      setTimeout(done, 4000);
    });
    internalBrowser.setAttribute("src", desired);
    if (browserAddress) browserAddress.value = desired;
    return browserWebviewReadyPromise;
  }
  return browserWebviewReadyPromise || Promise.resolve();
}

async function navigateInternalBrowser(value) {
  if (!internalBrowser) return;
  const url = normalizeBrowserAddress(value);
  try {
    if (!browserWebviewInitialized && !internalBrowser.getAttribute("src")) {
      await ensureInternalBrowserLoaded(url);
      return;
    }
    await ensureInternalBrowserLoaded(url);
    await internalBrowser.loadURL(url);
  } catch (error) {
    addError(`浏览器无法打开页面：${error?.message ?? error}`);
  }
}

function setBrowserAutomationState(status, output) {
  if (browserAutomationStatus) browserAutomationStatus.textContent = status;
  if (output !== undefined && browserAutomationOutput) browserAutomationOutput.textContent = output;
}

async function runBrowserAutomation(action, payload = {}, taskId) {
  if (!internalBrowser) throw new Error("内置浏览器尚未初始化");
  clearTimeout(browserIdleTimer);
  browserIdleTimer = null;
  browserAutomationDepth++;
  try {
  if (action === "navigate") {
    const url = normalizeBrowserAddress(payload.url);
    if (!browserWebviewInitialized && !internalBrowser.getAttribute("src")) {
      await ensureInternalBrowserLoaded(url);
      if (browserAddress) browserAddress.value = url;
      return { action: "navigate", engine: "cdp", url };
    }
    await ensureInternalBrowserLoaded(url);
    await internalBrowser.loadURL(url);
    if (browserAddress) browserAddress.value = url;
    return { action: "navigate", engine: "cdp", url };
  }
  await ensureInternalBrowserLoaded();
  const identity = payload.approvalId ? browserGuard.consume(payload.approvalId, taskId, action) : null;
  if (typeof window.piAgent?.runBrowserCdpAction === "function" && typeof internalBrowser.getWebContentsId === "function") {
    const webContentsId = internalBrowser.getWebContentsId();
    let effectivePayload = payload;
    if (action === "screenshot" && typeof internalBrowser.getBoundingClientRect === "function") {
      const r = internalBrowser.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        effectivePayload = {
          ...payload,
          bounds: {
            x: Math.max(0, Math.round(r.left)),
            y: Math.max(0, Math.round(r.top)),
            width: Math.round(r.width),
            height: Math.round(r.height),
          },
        };
      }
    }
    const result = await window.piAgent.runBrowserCdpAction({
      webContentsId,
      action,
      payload: effectivePayload,
      expectedPage: identity,
    });
    if (result?.pageChanged) throw new Error(PAGE_CHANGED);
    return result;
  }
  throw new Error("内置浏览器原生 CDP 操控服务不可用");
  } finally {
    browserAutomationDepth = Math.max(0, browserAutomationDepth - 1);
    scheduleBrowserIdleReclaim();
  }
}

async function performBrowserAutomation(action) {
  const labels = { inspect: "读取页面", click: "点击元素", type: "填写内容", scroll: "滚动页面" };
  browserAutomationButtons.forEach((button) => { button.disabled = true; });
  setBrowserAutomationState(`正在${labels[action]}…`);
  try {
    const result = await runBrowserAutomation(action, {
      selector: browserAutomationSelector?.value.trim(),
      text: browserAutomationText?.value ?? "",
    });
    if (action === "inspect") {
      const elements = result.interactive.length
        ? result.interactive.map((item) => `• ${item.tag}${item.label ? `  ${item.label}` : ""}`).join("\n")
        : "未检测到可交互元素";
      setBrowserAutomationState(`已读取 ${result.interactive.length} 个可交互元素`, `${result.title}\n${result.url}\n\n${result.text || "页面没有可读取文本"}\n\n${elements}`);
    } else if (action === "click") {
      setBrowserAutomationState("已点击目标元素", `${result.tag}${result.label ? ` · ${result.label}` : ""}`);
    } else if (action === "type") {
      setBrowserAutomationState(`已输入 ${result.count} 个字符`, "文本已写入目标元素，并已触发 input / change 事件。");
    } else {
      setBrowserAutomationState("已滚动到页面底部", "页面正在平滑滚动到底部。");
    }
  } catch (error) {
    setBrowserAutomationState("自动化操作未完成", String(error?.message ?? error));
  } finally {
    browserAutomationButtons.forEach((button) => { button.disabled = false; });
  }
}

window.piAgent.onBrowserAutomationRequest?.(async ({ requestId, action, payload, taskId } = {}) => {
  if (!requestId) return;
  const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const restoreHostFocus = () => {
    if (!prevActive || prevActive === internalBrowser || !prevActive.isConnected) return;
    if (document.activeElement === internalBrowser || document.activeElement === document.body) {
      try { prevActive.focus({ preventScroll: true }); } catch {}
    }
  };
  try {
    if (!isChangeReviewOpen()) setChangeReviewOpen(true);
    setChangeReviewView("browser", { focus: false });
    restoreHostFocus();
    setBrowserAutomationState("Agent 正在后台操控浏览器（CDP）…");
    const result = await runBrowserAutomation(action, payload, taskId);
    requestAnimationFrame(restoreHostFocus);
    if (action === "inspect") {
      const elements = result.interactive?.length
        ? result.interactive.map((item) => `• [${item.ref || "?"}] ${item.tag}${item.label ? `  ${item.label}` : ""}`).join("\n")
        : "未检测到可交互元素";
      setBrowserAutomationState(`Agent 已读取 ${result.interactive?.length || 0} 个可交互元素`, `${result.title}\n${result.url}\n\n${result.text || "页面没有可读取文本"}\n\n${elements}`);
    } else if (action === "navigate") {
      setBrowserAutomationState("Agent 已打开页面", result.url);
    } else if (action === "screenshot") {
      setBrowserAutomationState("Agent 已完成后台截图", result.url || "");
    } else {
      setBrowserAutomationState("Agent 操作完成", JSON.stringify(result));
    }
    await window.piAgent.resolveBrowserAutomation(requestId, result);
  } catch (error) {
    requestAnimationFrame(restoreHostFocus);
    const message = String(error?.message ?? error);
    setBrowserAutomationState("Agent 浏览器操作未完成", message);
    if (message === PAGE_CHANGED) {
      publishChatEvent(taskId, { type: "desktop_chat_error", message });
      await window.piAgent.resolveBrowserAutomation(requestId, { pageChanged: true });
      return;
    }
    await window.piAgent.resolveBrowserAutomation(requestId, null, message);
  }
});

document.querySelectorAll("[data-review-view]").forEach((button) => {
  button.addEventListener("click", () => setChangeReviewView(button.dataset.reviewView));
});
btnWorkbenchBrowser?.addEventListener("click", () => {
  setChangeReviewView("browser");
  renderBrowserTabMenu();
  setWorkbenchMenu(browserTabMenu, !browserTabMenu.classList.contains("open"));
  setWorkbenchMenu(terminalTypeMenu, false);
});
$("#btn-add-browser-tab")?.addEventListener("click", addBrowserTab);
btnWorkbenchTerminal?.addEventListener("click", () => {
  setChangeReviewView("terminal");
  setWorkbenchMenu(terminalTypeMenu, !terminalTypeMenu.classList.contains("open"));
  setWorkbenchMenu(browserTabMenu, false);
});
terminalTypeMenu?.querySelectorAll("[data-terminal-type]").forEach((button) => {
  button.addEventListener("click", () => {
    terminalType = button.dataset.terminalType;
    localStorage.setItem("pi_workbench_terminal_type", terminalType);
    setChangeReviewView('terminal');
    setWorkbenchMenu(terminalTypeMenu, false);
  });
});
terminalCommandForm?.addEventListener("submit", (event) => { event.preventDefault(); runTerminalCommand(); });
btnStopTerminal?.addEventListener("click", () => activeTerminalRequestId && window.piAgent.stopTerminalCommand(activeTerminalRequestId));
window.piAgent.onTerminalOutput?.(({ requestId, stream, data }) => {
  if (requestId === activeTerminalRequestId) appendTerminalOutput(data, stream);
});
$("#btn-workbench-help")?.addEventListener("click", () => workbenchHelpPopover?.classList.remove("hidden"));
$("#btn-close-workbench-help")?.addEventListener("click", () => workbenchHelpPopover?.classList.add("hidden"));
document.addEventListener("click", (event) => {
  if (!event.target.closest(".workbench-tab-wrap")) {
    setWorkbenchMenu(browserTabMenu, false);
    setWorkbenchMenu(terminalTypeMenu, false);
  }
});
$("#browser-address-form")?.addEventListener("submit", (event) => {
  event.preventDefault();
  navigateInternalBrowser(browserAddress?.value);
});
browserBack?.addEventListener("click", () => internalBrowser?.canGoBack?.() && internalBrowser.goBack());
browserForward?.addEventListener("click", () => internalBrowser?.canGoForward?.() && internalBrowser.goForward());
$("#btn-browser-reload")?.addEventListener("click", () => internalBrowser?.reload());
$("#btn-browser-open-external")?.addEventListener("click", async () => {
  const rawUrl = (() => {
    try {
      const current = internalBrowser?.getURL?.() || "";
      if (current && current !== "about:blank") return current;
    } catch {}
    return browserAddress?.value?.trim() || activeBrowserTab()?.url || "https://www.bing.com";
  })();
  try {
    const url = normalizeBrowserAddress(rawUrl);
    await window.piAgent.openExternalUrl(url);
  } catch (error) {
    addError(`无法在外部浏览器打开：${error?.message ?? error}`);
  }
});
$("#btn-browser-inspect")?.addEventListener("click", () => performBrowserAutomation("inspect"));
$("#btn-browser-click")?.addEventListener("click", () => performBrowserAutomation("click"));
$("#btn-browser-type")?.addEventListener("click", () => performBrowserAutomation("type"));
$("#btn-browser-scroll")?.addEventListener("click", () => performBrowserAutomation("scroll"));
function bindInternalBrowserEvents(view) {
  if (!view) return;
  view.addEventListener("dom-ready", updateBrowserNavigation);
  const syncUrl = (event) => {
    if (browserAddress) browserAddress.value = event.url;
    const active = activeBrowserTab();
    if (active) { active.url = event.url; active.title = browserTabLabel(event.url, active.title); persistBrowserTabs(); renderBrowserTabMenu(); }
    updateBrowserNavigation();
  };
  view.addEventListener("did-navigate", syncUrl);
  view.addEventListener("did-navigate-in-page", syncUrl);
}
bindInternalBrowserEvents(internalBrowser);
document.querySelectorAll("[data-browser-location]").forEach((button) => {
  button.addEventListener("click", () => {
    localStorage.setItem(BROWSER_OPEN_LOCATION_STORAGE_KEY, button.dataset.browserLocation);
    renderBrowserOpenLocation();
  });
});

btnChangeReview?.addEventListener("click", async () => {
  if (isChangeReviewOpen()) {
    setChangeReviewOpen(false);
    return;
  }
  setChangeReviewOpen(true);
  await new Promise(resolve => window.requestAnimationFrame(resolve));
  if (!isChangeReviewOpen()) return;
  await refreshChangeReview();
});
$("#btn-close-change-review")?.addEventListener("click", () => setChangeReviewOpen(false));

// 点击软件其他位置：按相同动效收回
document.addEventListener("click", (e) => {
  if (!$("#prism-context-wrap")?.contains(e.target)) setPrismContextOpen(false);
  if (!projectBindingBtn.contains(e.target) && !projectBindingPopover.contains(e.target)) {
    closeProjectBindingPopover();
  }
  if (!projectContextMenu.contains(e.target)) closeProjectContextMenu();
  if (!taskContextMenu.contains(e.target)) closeTaskContextMenu();
});

// Esc 关闭（若顶层模态框已处理则不穿透关闭底层面板）
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if (uiConfirmOverlay && !uiConfirmOverlay.classList.contains("hidden")) return;
  if (projectContextMenu.contains(document.activeElement)) activeContextTargetEl?.focus();
  closeConversationTool();
  closeArchive();
  closeProjectContextMenu();
  closeTaskContextMenu();
});

/* ---------------- 启动 ---------------- */
(async function init() {
  try {
    // 暴露给外部（E2E / 调试）
    window._pi = { openSettings, closeSettings, openModelPicker, closeModelPicker, renderProviderList, renderModelPicker, saveCurrentPlan, renderPlanList };

    initializeWorkbenchLayout();
    loadBrowserTabs();
    renderBrowserTabMenu();
    renderTerminalLocation();
    window.piAgent.onEvent(handleEvent);
    window.piAgent.onState(updateState);
    window.piAgent.onPlanUpdate?.(applyPlanUpdate);
    window.piAgent.onToolApprovalRequested(showToolApproval);
    window.piAgent.onOpenAICodexLogin?.((event) => {
      void handleOpenAICodexLoginEvent(event);
    });
    window.piAgent.onError((payload) => {
      const [onlyRunningTask] = streamingTaskIds;
      handleTaskError(payload, streamingTaskIds.size === 1 ? onlyRunningTask : activeTaskId);
    });

    refreshUpdates = initializeUpdates(window.piAgent, () => openSettings("updates"));

    // A renderer can be restored with stale overlay classes after a prior
    // shutdown. Reset transient UI before any startup dialog is allowed to open.
    clearStartupInteractionBlockers();
    await loadTaskIndex();
    tasks.forEach((task) => { if (task.status === "running") task.status = "idle"; });
    const initialTask = currentTask() || tasks.find((task) => !task.archivedAt) || null;
    if (initialTask) activeTaskId = initialTask.id;

    // 1. 立即渲染 UI（不等待 SDK / 会话创建）
    renderTaskList();
    renderPlanList();
    openTasksPanel();
    if (!hasBlockingOverlay()) inputEl.focus();
    const placeholderText = document.querySelector("#chat-placeholder p");
    if (placeholderText) placeholderText.textContent = initialTask ? "正在恢复对话…" : "点击“新建任务”开始对话。";

    // 1.5 免 SDK 快速预渲染当前会话历史，让首屏在百毫秒级直接看到对话内容
    let previewRendered = false;
    if (initialTask?.sessionFile && window.piAgent.previewTaskHistory) {
      try {
        const preview = await window.piAgent.previewTaskHistory(initialTask.sessionFile, { cursor: null });
        if (currentTask() === initialTask && preview?.messages?.length) {
          await restoreTaskHistory(preview);
          renderedChatTaskId = initialTask.id;
          previewedChatTask = { taskId: initialTask.id, sessionFile: initialTask.sessionFile };
          previewRendered = true;
        }
      } catch { /* Fall back to standard session restore. */ }
    }
    // 让浏览器先完成首屏绘制，再触发主进程重型 SDK 加载（避免隐藏/最小化窗口下 rAF 挂起）
    await new Promise((resolve) => setTimeout(resolve, 16));
    recoveryFinished = recoverMissingTaskSessions();

    // 2. 并行恢复厂商配置与模式设置（减少串行往返）
    const configPromise = (async () => {
      await migrateLegacyPlaintextKeys();
      const [, , , execModeRes, planPolicyRes] = await Promise.all([
        refreshConfiguredProviders(),
        refreshCustomProviders(),
        refreshModelVisibilitySettings(),
        window.piAgent.getExecutionMode().catch(() => null),
        window.piAgent.getPlanPolicy().catch(() => null),
      ]);
      renderExecutionMode(execModeRes?.mode);
      renderPlanPolicy(planPolicyRes?.policy);
      const savedModel = localStorage.getItem("pi_current_model");
      const savedThinkingLevel = localStorage.getItem(THINKING_LEVEL_STORAGE_KEY);
      const savedProviderId = savedModel?.split("/")[0];
      if (savedModel && (!isProviderEnabled(savedProviderId) || !isModelVisible(savedProviderId, savedModel.slice(savedProviderId.length + 1)))) {
        localStorage.removeItem("pi_current_model");
      } else if (savedModel) {
        currentModelRef = savedModel;
        showModelBadge(savedModel);
      }
      if (savedThinkingLevel) await window.piAgent.setThinkingLevel(savedThinkingLevel);
    })();

    // 3. 后台静默挂载实时 SDK 会话（不覆盖已预渲染的历史画面）
    const sessionPromise = (async () => {
      await configPromise;
      let savedModel = localStorage.getItem('pi_current_model');
      if (savedModel) {
        try { await window.piAgent.setModel(savedModel); }
        catch (error) {
          console.warn('无法恢复上次选择的模型', error?.message);
          if (currentModelRef === savedModel) clearHiddenCurrentModel({ currentModelCleared: true });
          savedModel = null;
        }
      }

      if (isSwitchingTask || sessionReady || (activeTaskId && activeTaskId !== initialTask?.id)) return;
      if (!initialTask || !tasks.includes(initialTask) || initialTask.deletingAt) {
        showEmptyTaskState();
        return;
      }
      if (!previewRendered) activeTaskId = null;
      let opened = await switchTask(initialTask, true, false, false, { silentUpgrade: previewRendered });
      if (!opened) {
        const fallback = tasks.find((task) => task.id !== initialTask.id && !task.archivedAt);
        if (fallback) opened = await switchTask(fallback, true);
      }
      if (!opened) {
        showEmptyTaskState();
        return;
      }

      const state = await window.piAgent.getState();
      updateState(state);
      if (!savedModel) updateModelBadge(state);
    })();

    // 非关键目录和集成扫描移到会话就绪之后。
    await sessionPromise;
    window.requestIdleCallback(() => {
      Promise.allSettled([refreshModelContexts(), refreshMermaidDiagramSettings(), refreshCuaSettings(), initializeIntegrationImport()])
        .then(results => results.forEach(r => { if (r.status === "rejected") console.warn("后台设置加载失败", r.reason); }));
    }, { timeout: 1200 });
    focusComposerWhenAvailable();
  } catch (e) {
    document.querySelector("#chat-placeholder p").textContent = `启动失败：${e.message}`;
    console.error("init error", e);
  }
})();

/* ---------------- 厂商目录（基于 pi-ai 内置 Provider） ---------------- */
const directory = createModelDirectory(window.piAgent, PROVIDER_CATALOG,
  () => Object.keys(modelProviderEnablement).filter(id => modelProviderEnablement[id] === false));
const refreshModelContexts = directory.refresh;
let customProviderCatalog = [];
let modelVisibilitySettings = { hidden: {} };
const CUSTOM_PROVIDER_API_LABELS = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Generative AI",
};
function allProviderCatalog() { return directory.providers(); }

// 当前选择的模型（provider/model 格式，如 "openai/gpt-4o"）
let currentModelRef = null;

function getModelDisplayName(providerId, modelId) {
  const provider = allProviderCatalog().find((item) => item.id === providerId);
  const mapped = provider?.modelNames?.[modelId];
  return typeof mapped === "string" && mapped.trim() ? mapped.trim() : modelId;
}

function getModelDisplayNameByRef(ref) {
  const value = String(ref ?? "").trim();
  if (!value) return "";
  const sep = value.indexOf("/");
  if (sep <= 0) return value;
  return getModelDisplayName(value.slice(0, sep), value.slice(sep + 1));
}

function updateModelBadge(state) {
  const model = state?.model;
  let visibleName = "";
  if (typeof model === "object" && model) {
    const providerId = String(model.provider ?? "").trim();
    const modelId = String(model.id ?? "").trim();
    const stateRef = providerId && modelId ? `${providerId}/${modelId}` : currentModelRef;
    const rawName = typeof model.name === "string" ? model.name.trim() : "";
    const catalogName = providerId && modelId ? getModelDisplayName(providerId, modelId) : getModelDisplayNameByRef(stateRef);
    visibleName = (rawName && rawName !== modelId) ? rawName : (catalogName || rawName || modelId);
    showModelBadge(stateRef || currentModelRef, visibleName);
    return;
  }
  const fallback = typeof model === "string" ? model.trim() : "";
  showModelBadge(currentModelRef, getModelDisplayNameByRef(currentModelRef) || fallback);
}

function showModelBadge(ref, visibleName) {
  const rawId = ref && ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : (ref || "");
  const trimmedVisible = typeof visibleName === "string" ? visibleName.trim() : "";
  const catalogName = getModelDisplayNameByRef(ref);
  const modelName = (trimmedVisible && trimmedVisible !== rawId && trimmedVisible !== ref)
    ? trimmedVisible
    : (catalogName || trimmedVisible || rawId || "—");
  const badge = $("#current-model-btn");
  $("#current-model-name").textContent = modelName;
  const eqpName = $("#eqp-model-name");
  if (eqpName) eqpName.textContent = modelName;
  badge.dataset.modelRef = ref || modelName;
  badge.title = modelName === "—"
    ? "选择模型"
    : (rawId && modelName !== rawId ? `${modelName} (${rawId})` : (ref || modelName));
}

/* ---------------- API Key 状态 ----------------
   明文密钥只存主进程 auth.json；渲染进程仅缓存：
   - draftKeys：输入框预填用（localStorage，方便回填，非安全存储）
   - configuredProviders：来自主进程的"已配置厂商 id"列表（过滤/状态徽章的真相来源）
*/
let configuredProviders = [];
const OPENAI_CODEX_PROVIDER_ID = "openai-codex";
const OPENAI_CODEX_LOGIN_ACTIVE_STATES = new Set([
  "starting", "browser_opened", "awaiting_callback", "in_progress", "exchanging",
]);
let openAICodexLoginState = { state: "idle", detail: null };
const MODEL_PROVIDER_ENABLED_STORAGE_KEY = "pi_model_provider_enabled";
let modelProviderEnablement = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(MODEL_PROVIDER_ENABLED_STORAGE_KEY) || "{}");
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
})();
function isProviderEnabled(providerId) {
  return modelProviderEnablement[providerId] !== false;
}
function setProviderEnabled(providerId, enabled) {
  modelProviderEnablement[providerId] = Boolean(enabled);
  localStorage.setItem(MODEL_PROVIDER_ENABLED_STORAGE_KEY, JSON.stringify(modelProviderEnablement));
}
function removeProviderEnabledSetting(providerId) {
  delete modelProviderEnablement[providerId];
  localStorage.setItem(MODEL_PROVIDER_ENABLED_STORAGE_KEY, JSON.stringify(modelProviderEnablement));
}
async function refreshConfiguredProviders() {
  try { configuredProviders = await window.piAgent.listConfiguredProviders(); }
  catch { configuredProviders = []; }
  return configuredProviders;
}
async function refreshModelVisibilitySettings() {
  try { modelVisibilitySettings = await window.piAgent.getModelVisibilitySettings(); }
  catch { modelVisibilitySettings = { hidden: {} }; }
  return modelVisibilitySettings;
}
function isModelVisible(providerId, modelId) {
  return !modelVisibilitySettings?.hidden?.[providerId]?.includes(modelId);
}
async function refreshCustomProviders() {
  try {
    const providers = await window.piAgent.listCustomProviders();
    customProviderCatalog = providers.map((provider) => ({
      ...provider,
      icon: "assets/provider-icons/openai.svg",
      desc: `${CUSTOM_PROVIDER_API_LABELS[provider.api] || provider.api} · ${provider.baseUrl}`,
      models: provider.models.map((model) => model.id),
      modelNames: Object.fromEntries(provider.models.map((model) => [model.id, (model.name || "").trim() || model.id])),
      custom: true,
    }));
  } catch (error) {
    customProviderCatalog = [];
    console.warn("Unable to load custom providers:", error);
  }
  directory.setCustom(customProviderCatalog);
  if (currentModelRef) showModelBadge(currentModelRef);
  return customProviderCatalog;
}
function isProviderConfigured(id) {
  // 凭证只由主进程安全存储管理，渲染进程不保留明文副本。
  return configuredProviders.includes(id) ||
    customProviderCatalog.some((provider) => provider.id === id);
}

function isOpenAICodexLoginActive() {
  return OPENAI_CODEX_LOGIN_ACTIVE_STATES.has(openAICodexLoginState.state);
}

function openAICodexLoginMessage() {
  const detail = String(openAICodexLoginState.detail || "").trim();
  if (detail) return detail;
  if (openAICodexLoginState.state === "completed") return "ChatGPT 订阅已授权，可以选择 OpenAI Codex 模型。";
  if (openAICodexLoginState.state === "failed") return "授权未完成，请重试。";
  return "使用 ChatGPT Plus 或 Pro 订阅授权，无需填写 API Key。";
}

function renderOpenAICodexLoginPanel(configured) {
  const state = openAICodexLoginState.state;
  const active = isOpenAICodexLoginActive();
  const failed = state === "failed";
  const completed = configured && !active;
  const showManualFallback = active && ["browser_opened", "awaiting_callback"].includes(state);
  const buttonLabel = active ? "正在等待浏览器授权…" : completed ? "重新登录 ChatGPT" : "登录 ChatGPT";
  const statusLabel = active ? "正在授权" : completed ? "已授权" : failed ? "授权失败" : "尚未登录";

  return `
    <section class="oauth-login-panel ${active ? "is-active" : ""} ${failed ? "is-error" : ""}" aria-label="ChatGPT 订阅授权">
      <div class="oauth-login-copy">
        <span class="oauth-login-kicker">CHATGPT SUBSCRIPTION</span>
        <p>${escapeHtml(openAICodexLoginMessage())}</p>
      </div>
      <div class="oauth-login-actions">
        <button class="oauth-login-button" data-action="login-openai-codex" type="button" ${active ? "disabled" : ""}>${buttonLabel}</button>
        ${active ? '<button class="oauth-login-cancel" data-action="cancel-openai-codex-login" type="button">取消</button>' : ""}
      </div>
      <p class="oauth-login-status ${active ? "is-active" : failed ? "is-error" : completed ? "is-complete" : ""}" role="status"><span aria-hidden="true"></span>${statusLabel}</p>
      ${showManualFallback ? `
        <details class="oauth-login-manual">
          <summary>浏览器没有自动返回？</summary>
          <p>完成登录后，将浏览器地址栏中的完整回调链接粘贴到这里。</p>
          <form data-action="submit-openai-codex-callback" class="oauth-login-manual-form">
            <input name="callback" type="text" autocomplete="off" spellcheck="false" placeholder="http://localhost:1455/auth/callback?code=…" aria-label="OpenAI 授权回调链接" />
            <button type="submit">继续</button>
          </form>
        </details>` : ""}
    </section>`;
}

async function refreshOpenAICodexLoginUi() {
  if (modelSettings.adding() || settingsOverlay.classList.contains('hidden')) {
    await refreshConfiguredProviders();
    return renderModelPicker();
  }
  const viewState = captureProviderListView();
  if (!viewState.expandedProviderIds.includes(OPENAI_CODEX_PROVIDER_ID)) {
    viewState.expandedProviderIds.push(OPENAI_CODEX_PROVIDER_ID);
  }
  await renderProviderList({ viewState });
  renderModelPicker();
}

async function handleOpenAICodexLoginEvent(event) {
  if (!event || event.providerId !== OPENAI_CODEX_PROVIDER_ID) return;
  openAICodexLoginState = {
    state: typeof event.state === "string" ? event.state : "idle",
    detail: typeof event.detail === "string" ? event.detail : null,
  };
  try {
    await refreshOpenAICodexLoginUi();
  } catch (error) {
    console.warn("Unable to refresh OpenAI Codex login UI:", error);
  }
}

async function startOpenAICodexLogin() {
  if (isOpenAICodexLoginActive()) return;
  openAICodexLoginState = { state: "starting", detail: "正在准备 ChatGPT 授权…" };
  await refreshOpenAICodexLoginUi();
  try {
    const result = await window.piAgent.loginOpenAICodex();
    if (result?.cancelled) return;
    await refreshConfiguredProviders();
  } catch (error) {
    openAICodexLoginState = { state: "failed", detail: `授权失败：${error?.message ?? error}` };
    await refreshOpenAICodexLoginUi();
  }
}

async function cancelOpenAICodexLogin() {
  try {
    await window.piAgent.cancelOpenAICodexLogin();
  } catch (error) {
    addError(`取消 ChatGPT 授权失败：${error?.message ?? error}`);
  }
}

async function submitOpenAICodexCallback(form) {
  const input = form?.elements?.callback;
  const value = input?.value?.trim() || "";
  if (!value) {
    input?.focus();
    return;
  }
  const button = form.querySelector("button[type='submit']");
  if (button) button.disabled = true;
  try {
    await window.piAgent.submitOpenAICodexCallback(value);
  } catch (error) {
    addError(`提交授权回调失败：${error?.message ?? error}`);
    if (button) button.disabled = false;
  }
}

async function migrateLegacyPlaintextKeys() {
  const storageKey = "pi_api_keys";
  let legacyKeys = {};
  try { legacyKeys = JSON.parse(localStorage.getItem(storageKey) || "{}"); } catch { return; }
  const entries = Object.entries(legacyKeys).filter(([, key]) => typeof key === "string" && key.trim());
  if (!entries.length) {
    localStorage.removeItem(storageKey);
    return;
  }
  try {
    await Promise.all(entries.map(([providerId, apiKey]) => window.piAgent.saveApiKey(providerId, apiKey)));
    localStorage.removeItem(storageKey);
    await refreshConfiguredProviders();
  } catch (error) {
    console.warn("Legacy API key migration was not completed; keeping the local copy for recovery.", error);
  }
}

/* ---------------- 设置面板 ---------------- */
const settingsOverlay = $("#settings-overlay");
const btnCloseSettings = $("#btn-close-settings");
const mermaidDiagramToggle = $("#toggle-mermaid-diagram");
const cuaEnabledToggle = $("#toggle-cua-enabled");
const cuaMarqueeToggle = $("#toggle-cua-marquee");
const btnPreviewCuaOverlay = $("#btn-preview-cua-overlay");

const settingsButton = $("#btn-open-settings");
const sshView = initSshView(window.piAgent);
let restoreSettingsFocus = null;

function openSettings(tab = "general") {
  if (settingsOverlay.classList.contains("hidden")) {
    restoreSettingsFocus = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement : settingsButton;
  }
  settingsOverlay.classList.remove("hidden");
  settingsOverlay.setAttribute("aria-hidden", "false");
  settingsButton.setAttribute("aria-expanded", "true");
  switchSetTab(tab)?.focus();
  void refreshStreamTimeouts();
}

function closeSettings() {
  if (settingsOverlay.classList.contains("hidden")) return;
  if (closeProviderModelConfig() === false) return;
  sshView.show(false);
  modelSettings.reset();
  settingsOverlay.classList.add("hidden");
  settingsOverlay.setAttribute("aria-hidden", "true");
  settingsButton.setAttribute("aria-expanded", "false");
  (restoreSettingsFocus?.isConnected ? restoreSettingsFocus : settingsButton).focus();
}

const streamTimeoutFields = [$("#stream-first-event"), $("#stream-idle")];
const streamTimeoutButtons = [$("#stream-timeout-save"), $("#stream-timeout-defaults")];
const streamTimeoutStatus = $("#stream-timeout-status");
function setStreamTimeoutBusy(busy) {
  [...streamTimeoutFields, ...streamTimeoutButtons].forEach(el => { el.disabled = busy; });
}
function displayStreamTimeouts(settings) {
  streamTimeoutFields[0].value = settings.firstEventSec;
  streamTimeoutFields[1].value = settings.idleSec;
}
async function refreshStreamTimeouts() {
  setStreamTimeoutBusy(true);
  streamTimeoutStatus.textContent = "正在读取…";
  try {
    displayStreamTimeouts(await window.piAgent.getStreamTimeouts());
    streamTimeoutStatus.textContent = "";
    setStreamTimeoutBusy(false);
  } catch {
    streamTimeoutStatus.textContent = "读取失败，请重新打开设置重试。";
  }
}
async function saveStreamTimeouts(settings) {
  if (!Object.values(settings).every(value => Number.isInteger(value) && value >= 30 && value <= 1800)) {
    streamTimeoutStatus.textContent = "请输入 30–1800 之间的整数秒数。";
    return;
  }
  setStreamTimeoutBusy(true);
  streamTimeoutStatus.textContent = "正在保存…";
  try {
    displayStreamTimeouts(await window.piAgent.setStreamTimeouts(settings));
    streamTimeoutStatus.textContent = "已保存，下次模型请求起生效。";
  } catch {
    streamTimeoutStatus.textContent = "保存失败，请重试。";
  } finally { setStreamTimeoutBusy(false); }
}
streamTimeoutButtons[0].addEventListener("click", () => saveStreamTimeouts({ firstEventSec: Number(streamTimeoutFields[0].value), idleSec: Number(streamTimeoutFields[1].value) }));
streamTimeoutButtons[1].addEventListener("click", () => saveStreamTimeouts({ firstEventSec: 180, idleSec: 300 }));

function renderMermaidDiagramToggle() {
  if (!mermaidDiagramToggle) return;
  mermaidDiagramToggle.classList.toggle("is-enabled", mermaidDiagramEnabled);
  mermaidDiagramToggle.setAttribute("aria-checked", String(mermaidDiagramEnabled));
  mermaidDiagramToggle.title = mermaidDiagramEnabled ? "关闭 Mermaid 图表绘制" : "启用 Mermaid 图表绘制";
}

async function refreshMermaidDiagramSettings() {
  try {
    const settings = await window.piAgent.getMermaidDiagramSettings();
    mermaidDiagramEnabled = settings?.enabled !== false;
    renderMermaidDiagramToggle();
  } catch (error) {
    addError(`读取 Mermaid 设置失败：${error?.message ?? error}`);
  }
}

mermaidDiagramToggle?.addEventListener("click", async () => {
  const nextEnabled = !mermaidDiagramEnabled;
  mermaidDiagramToggle.disabled = true;
  try {
    const settings = await window.piAgent.setMermaidDiagramEnabled(nextEnabled);
    mermaidDiagramEnabled = settings?.enabled !== false;
    renderMermaidDiagramToggle();
    if (isStreaming) mermaidSettingsNeedSessionRefresh = true;
    else if (sessionReady) await recreateActiveTaskSession();
  } catch (error) {
    addError(`更新 Mermaid 设置失败：${error?.message ?? error}`);
  } finally {
    mermaidDiagramToggle.disabled = false;
  }
});

function renderCuaSettingsToggles() {
  if (cuaEnabledToggle) {
    cuaEnabledToggle.classList.toggle("is-enabled", cuaEnabled);
    cuaEnabledToggle.setAttribute("aria-checked", String(cuaEnabled));
    cuaEnabledToggle.title = cuaEnabled ? "关闭 CUA 电脑操控" : "开启 CUA 电脑操控";
  }
  if (cuaMarqueeToggle) {
    cuaMarqueeToggle.classList.toggle("is-enabled", cuaMarqueeEnabled);
    cuaMarqueeToggle.setAttribute("aria-checked", String(cuaMarqueeEnabled));
    cuaMarqueeToggle.title = cuaMarqueeEnabled ? "关闭电脑操控全屏跑马灯提示" : "开启电脑操控全屏跑马灯提示";
  }
}

async function refreshCuaSettings() {
  if (!window.piAgent.getCuaSettings) return;
  try {
    const settings = await window.piAgent.getCuaSettings();
    cuaEnabled = settings?.enabled !== false;
    cuaMarqueeEnabled = settings?.marqueeEnabled !== false;
    renderCuaSettingsToggles();
  } catch (error) {
    console.warn("Unable to read CUA settings:", error);
  }
}

cuaEnabledToggle?.addEventListener("click", async () => {
  if (!window.piAgent.setCuaSettings) return;
  const nextEnabled = !cuaEnabled;
  cuaEnabledToggle.disabled = true;
  try {
    const settings = await window.piAgent.setCuaSettings({ enabled: nextEnabled });
    cuaEnabled = settings?.enabled !== false;
    cuaMarqueeEnabled = settings?.marqueeEnabled !== false;
    renderCuaSettingsToggles();
    if (isStreaming) cuaSettingsNeedSessionRefresh = true;
    else if (sessionReady) await recreateActiveTaskSession();
  } catch (error) {
    addError(`更新 CUA 电脑操控设置失败：${error?.message ?? error}`);
  } finally {
    cuaEnabledToggle.disabled = false;
  }
});

cuaMarqueeToggle?.addEventListener("click", async () => {
  if (!window.piAgent.setCuaSettings) return;
  const nextMarquee = !cuaMarqueeEnabled;
  cuaMarqueeToggle.disabled = true;
  try {
    const settings = await window.piAgent.setCuaSettings({ marqueeEnabled: nextMarquee });
    cuaEnabled = settings?.enabled !== false;
    cuaMarqueeEnabled = settings?.marqueeEnabled !== false;
    renderCuaSettingsToggles();
  } catch (error) {
    addError(`更新跑马灯提示设置失败：${error?.message ?? error}`);
  } finally {
    cuaMarqueeToggle.disabled = false;
  }
});

btnPreviewCuaOverlay?.addEventListener("click", async () => {
  if (!window.piAgent.previewCuaOverlay) return;
  btnPreviewCuaOverlay.disabled = true;
  const origText = btnPreviewCuaOverlay.textContent;
  btnPreviewCuaOverlay.textContent = "展示中…";
  try {
    await window.piAgent.previewCuaOverlay(4500);
  } catch (error) {
    addError(`预览跑马灯失败：${error?.message ?? error}`);
  } finally {
    setTimeout(() => {
      btnPreviewCuaOverlay.disabled = false;
      btnPreviewCuaOverlay.textContent = origText;
    }, 1000);
  }
});

settingsButton.addEventListener("click", () => openSettings());
document.querySelector("[data-action='open-archive']").addEventListener("click", () => {
  closeSettings();
  openArchive();
});
document.querySelector("[data-action='open-environment']").addEventListener("click", () => {
  closeSettings();
  openEnvironmentStatus();
});
document.querySelector("[data-action='open-workbench-help']").addEventListener("click", () => {
  closeSettings();
  setChangeReviewOpen(true);
  workbenchHelpPopover?.classList.remove("hidden");
});

btnCloseSettings.addEventListener("click", closeSettings);
settingsOverlay.querySelector(".settings-backdrop").addEventListener("click", closeSettings);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && conversationMenuPopover?.classList.contains("open")) {
    setConversationMenuOpen(false);
    btnConversationMenu?.focus();
    return;
  }
  if (e.key === 'Escape' && (!providerModelConfigModal?.classList.contains('hidden') || !uiConfirmOverlay?.classList.contains('hidden'))) return;
  if (e.key === "Escape" && !settingsOverlay.classList.contains("hidden")) closeSettings();
});

// Tab & Subtab 切换（兼容旧版独立 Tab 别名）
const SETTINGS_TAB_ALIASES = {
  "local-models": { tab: "models", subtabGroup: "models", subtab: "local" },
  "mcp": { tab: "extensions", subtabGroup: "extensions", subtab: "mcp" },
  "skills": { tab: "extensions", subtabGroup: "extensions", subtab: "skills" },
  "web-search": { tab: "extensions", subtabGroup: "extensions", subtab: "web-search" },
  "features": { tab: "general" },
  "help": { tab: "about" },
};
const activeSettingsSubtabs = { models: "cloud", extensions: "mcp" };

function syncSettingsTeamCollabToggle() {
  const toggle = $("#toggle-settings-team-collab");
  if (!toggle) return;
  const enabled = botStudio?.isTeamCollabEnabled?.() ?? true;
  toggle.classList.toggle("is-enabled", enabled);
  toggle.setAttribute("aria-checked", String(enabled));
}

function syncSettingsMiniReviewToggle() {
  const toggle = $("#toggle-settings-mini-review");
  if (!toggle) return;
  const pinned = botStudio?.getMiniReviewDefaultPinned?.() ?? true;
  toggle.classList.toggle("is-enabled", pinned);
  toggle.setAttribute("aria-checked", String(pinned));
}

function syncSettingsProjectMemoryRow() {
  const meta = $("#settings-project-memory-meta");
  const btn = $("#btn-settings-project-memory");
  const project = projectForTask(currentTask());
  if (meta) {
    meta.textContent = project
      ? `当前项目：${project.name} · 保存跨会话背景说明与偏好约定`
      : "当前为非项目对话，绑定项目文件夹后可编辑项目长期记忆";
  }
  if (btn) btn.disabled = !project;
}

function syncGeneralSettingsPanel() {
  renderExecutionMode(executionMode);
  renderPlanPolicy(planPolicy);
  syncSettingsTeamCollabToggle();
  syncSettingsMiniReviewToggle();
  syncSettingsProjectMemoryRow();
  refreshMermaidDiagramSettings();
refreshCuaSettings();
  renderBrowserOpenLocation();
}

function switchSettingsSubtab(group, subtab) {
  if (!group || !subtab) return;
  activeSettingsSubtabs[group] = subtab;
  settingsOverlay.querySelectorAll(`.set-subtab[data-subtab-group="${group}"]`).forEach((btn) => {
    const active = btn.dataset.subtab === subtab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  settingsOverlay.querySelectorAll(`.set-subpane[data-subpane-group="${group}"]`).forEach((pane) => {
    pane.classList.toggle("hidden", pane.dataset.subpane !== subtab);
  });
  if (group === "models") {
    if (subtab === "cloud" && !modelSettings.adding()) renderProviderList();
    if (subtab === "local") renderLocalModelSettings();
  }
  if (group === "extensions") {
    if (subtab === "mcp" || subtab === "skills") renderIntegrationSettings();
    if (subtab === "web-search") { renderWebSearchSettings(); renderSearxngSettings(); }
  }
}

document.querySelectorAll(".set-tab").forEach((tab) => {
  tab.addEventListener("click", () => switchSetTab(tab.dataset.tab));
});
document.querySelectorAll(".set-subtab").forEach((btn) => {
  btn.addEventListener("click", () => switchSettingsSubtab(btn.dataset.subtabGroup, btn.dataset.subtab));
});

document.querySelectorAll("[data-settings-execution-mode]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.settingsExecutionMode;
    try {
      const result = await window.piAgent.setExecutionMode(mode);
      renderExecutionMode(result?.mode || mode);
    } catch (error) {
      addError(`切换执行模式失败：${error?.message ?? error}`);
    }
  });
});

const maxRunningSelect = $("#settings-max-running");
const maxRunningStatus = $("#max-running-status");
if (maxRunningSelect && maxRunningStatus) {
  let savedMaxRunning = 3;
  const validMaxRunning = (value) => Number.isInteger(value) && value >= 1 && value <= 5;
  const loadMaxRunning = async () => {
    try {
      const value = await window.piAgent.getMaxRunning?.();
      savedMaxRunning = validMaxRunning(value) ? value : 3;
      maxRunningSelect.value = String(savedMaxRunning);
      maxRunningStatus.textContent = "";
      maxRunningSelect.disabled = typeof window.piAgent.setMaxRunning !== "function";
    } catch (error) {
      maxRunningStatus.textContent = `读取失败：${error?.message ?? error}`;
    }
  };
  maxRunningSelect.addEventListener("change", async () => {
    const value = Number(maxRunningSelect.value);
    if (!validMaxRunning(value) || value === savedMaxRunning) return;
    maxRunningSelect.disabled = true;
    maxRunningStatus.textContent = "正在保存…";
    try {
      const result = await window.piAgent.setMaxRunning(value);
      if (!validMaxRunning(result)) throw new Error("返回值无效");
      savedMaxRunning = result;
      maxRunningSelect.value = String(result);
      maxRunningStatus.textContent = "";
    } catch (error) {
      maxRunningSelect.value = String(savedMaxRunning);
      maxRunningStatus.textContent = `保存失败：${error?.message ?? error}`;
    } finally {
      maxRunningSelect.disabled = false;
    }
  });
  void loadMaxRunning();
}

document.querySelectorAll("[data-settings-plan-policy]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const policy = btn.dataset.settingsPlanPolicy;
    try {
      const result = await window.piAgent.setPlanPolicy(policy);
      renderPlanPolicy(result?.policy || policy);
    } catch (error) {
      addError(`切换计划策略失败：${error?.message ?? error}`);
    }
  });
});

$("#toggle-settings-team-collab")?.addEventListener("click", async () => {
  const next = !(botStudio?.isTeamCollabEnabled?.() ?? true);
  await botStudio?.setTeamCollabEnabled?.(next);
  syncSettingsTeamCollabToggle();
});

$("#btn-settings-manage-bots")?.addEventListener("click", () => {
  closeSettings();
  setWorkspaceView("bot");
});

$("#toggle-settings-mini-review")?.addEventListener("click", () => {
  const next = !(botStudio?.getMiniReviewDefaultPinned?.() ?? true);
  botStudio?.setMiniReviewDefaultPinned?.(next);
  syncSettingsMiniReviewToggle();
});

$("#btn-settings-project-memory")?.addEventListener("click", async (event) => {
  const project = projectForTask(currentTask());
  if (!project) return;
  closeSettings();
  await openProjectMemory(project, event.currentTarget);
});

function switchSetTab(rawTabId) {
  const alias = SETTINGS_TAB_ALIASES[rawTabId];
  const tabId = alias ? alias.tab : rawTabId;
  const tabs = Array.from(settingsOverlay.querySelectorAll(".set-tab"));
  const active = tabs.find((tab) => tab.dataset.tab === tabId) || tabs[0];
  if (!active) return;
  const resolvedId = active.dataset.tab;
  tabs.forEach((tab) => {
    tab.classList.toggle("active", tab === active);
    if (tab === active) tab.setAttribute("aria-current", "true");
    else tab.removeAttribute("aria-current");
  });
  settingsOverlay.querySelectorAll(".set-pane").forEach((pane) => pane.classList.toggle("hidden", pane.dataset.pane !== resolvedId));
  sshView.show(resolvedId === 'ssh');
  const titleText = active.querySelector("span")?.textContent?.trim() || active.textContent.trim();
  $("#set-title").textContent = titleText;
  if (resolvedId === "general") syncGeneralSettingsPanel();
  if (resolvedId === "appearance") refreshDisplayZoom();
  if (resolvedId === "models") {
    const sub = alias?.subtabGroup === "models" ? alias.subtab : (activeSettingsSubtabs.models || "cloud");
    switchSettingsSubtab("models", sub);
  }
  if (resolvedId === "extensions") {
    const sub = alias?.subtabGroup === "extensions" ? alias.subtab : (activeSettingsSubtabs.extensions || "mcp");
    switchSettingsSubtab("extensions", sub);
  }
  if (resolvedId === "updates") refreshUpdates?.();
  if (resolvedId === "about") refreshAppVersion();
  if (resolvedId === "usage") openTokenActivity(settingsOverlay.querySelector('[data-pane="usage"]'));
  return active;
}

async function renderLocalModelSettings() {
  const list = $("#local-model-list");
  if (!list) return;
  list.innerHTML = `<div class="integration-empty">正在检测 Ollama、LM Studio 和 llama.cpp…</div>`;
  try {
    const runtimes = await window.piAgent.detectLocalModels();
    list.innerHTML = runtimes.map((runtime) => {
      const models = runtime.models?.length ? `${runtime.models.length} 个模型：${runtime.models.join("、")}` : runtime.detail || "未检测到模型";
      return `<article class="local-model-card ${runtime.available ? "online" : "offline"}">
        <span class="local-model-indicator" aria-hidden="true"></span>
        <div class="local-model-info"><div class="local-model-name">${escapeHtml(runtime.name)}</div><div class="local-model-meta">${escapeHtml(runtime.endpoint)} · ${escapeHtml(models)}</div></div>
        <button class="local-model-connect" type="button" data-local-runtime="${escapeHtml(runtime.id)}" ${runtime.available ? "" : "disabled"}>${runtime.available ? "接入" : "未启动"}</button>
      </article>`;
    }).join("");
    list.querySelectorAll("[data-local-runtime]").forEach((button) => {
      button.addEventListener("click", async () => {
        button.disabled = true;
        const original = button.textContent;
        button.textContent = "接入中";
        try {
          await window.piAgent.connectLocalModelRuntime(button.dataset.localRuntime);
          await Promise.all([refreshCustomProviders(), refreshConfiguredProviders(), refreshModelContexts()]);
          button.textContent = "已接入";
        } catch (error) {
          button.disabled = false;
          button.textContent = original;
          addError(`接入本地模型失败：${error?.message ?? error}`);
        }
      });
    });
  } catch (error) {
    list.innerHTML = `<div class="integration-empty">检测失败：${escapeHtml(error?.message ?? error)}</div>`;
  }
}

$("#btn-refresh-local-models")?.addEventListener("click", renderLocalModelSettings);

async function renderWebSearchSettings() {
  const status = document.querySelector("#web-search-status");
  const clearButton = document.querySelector("#btn-clear-tavily-key");
  if (!status || !clearButton) return;

  status.textContent = "正在检查";
  status.className = "web-search-status";
  try {
    const settings = await window.piAgent.getTavilySearchSettings();
    const hasApiKey = Boolean(settings?.hasApiKey);
    status.textContent = hasApiKey ? "正在使用个人 API Key" : "Keyless 免费模式";
    status.classList.add(hasApiKey ? "configured" : "keyless");
    clearButton.hidden = !hasApiKey;
  } catch (error) {
    status.textContent = "状态不可用";
    status.classList.add("error");
    addError(`读取联网搜索设置失败：${error?.message ?? error}`);
  }
}

async function saveTavilyApiKey() {
  const input = document.querySelector("#tavily-api-key");
  const button = document.querySelector("#btn-save-tavily-key");
  if (!input || !button) return;

  button.disabled = true;
  try {
    await window.piAgent.saveTavilyApiKey(input.value);
    input.value = "";
    await renderWebSearchSettings();
    button.textContent = "已保存";
    setTimeout(() => { button.textContent = "保存"; }, 1500);
  } catch (error) {
    addError(`保存 Tavily API Key 失败：${error?.message ?? error}`);
  } finally {
    button.disabled = false;
  }
}

document.querySelector("#btn-save-tavily-key")?.addEventListener("click", saveTavilyApiKey);
document.querySelector("#tavily-api-key")?.addEventListener("keydown", (event) => {
  if (event.key === "Enter") saveTavilyApiKey();
});
document.querySelector("#btn-clear-tavily-key")?.addEventListener("click", async () => {
  try {
    await window.piAgent.saveTavilyApiKey("");
    await renderWebSearchSettings();
  } catch (error) {
    addError(`清除 Tavily API Key 失败：${error?.message ?? error}`);
  }
});
document.querySelector("#btn-open-tavily-dashboard")?.addEventListener("click", async () => {
  try {
    await window.piAgent.openTavilyDashboard();
  } catch (error) {
    addError(`无法打开 Tavily 网站：${error?.message ?? error}`);
  }
});

// ---------- 本地 SearXNG 元搜索 ----------
let searxngState = { settings: null, status: null };

function setSearxngMessage(text, kind = "ok") {
  const message = document.querySelector("#searxng-message");
  if (!message) return;
  message.textContent = text;
  message.className = `web-search-help searxng-message ${kind}`;
  message.hidden = !text;
}

function renderSearxngStatus({ settings, status }, { syncInputs = false } = {}) {
  searxngState = { settings, status };
  const badge = document.querySelector("#searxng-status");
  if (badge) {
    badge.className = "web-search-status";
    if (status?.running) {
      badge.textContent = status.latencyMs != null ? `运行中 · ${status.latencyMs} ms` : "运行中";
      badge.classList.add("configured");
    } else {
      badge.textContent = "未运行";
      badge.classList.add("keyless");
    }
  }
  const setToggle = (selector, checked) => document.querySelector(selector)?.setAttribute("aria-checked", String(Boolean(checked)));
  setToggle("#searxng-toggle-enabled", settings?.enabled);
  setToggle("#searxng-toggle-autostart", settings?.autoStart);
  // Only write the inputs when explicitly asked (first load / after save) so a
  // status refresh never discards text the user has typed but not saved yet.
  if (syncInputs) {
    const urlInput = document.querySelector("#searxng-url");
    const dirInput = document.querySelector("#searxng-dir");
    if (urlInput) urlInput.value = settings?.url ?? "";
    if (dirInput) dirInput.value = settings?.dir ?? "";
  }
  const facts = document.querySelector("#searxng-facts");
  if (facts) {
    const environment = !settings?.dir ? "未设置部署目录"
      : !status?.dirExists ? "部署目录不存在"
      : !status?.configExists ? "缺少 searxng/settings.yml"
      : !status?.pythonExists ? "缺少 venv/Scripts/python.exe"
      : "就绪";
    const rows = [
      ["服务地址", status?.url ?? ""],
      ["部署目录", settings?.dir || "未设置"],
      ["运行环境", environment],
      ["可用引擎", status?.running ? `${status.enabledEngines ?? "—"} 个${status.version ? ` · 版本 ${status.version}` : ""}` : "服务未运行"],
      ["进程", status?.pid ? `PID ${status.pid}${status.managedByApp ? "（由苹果Pi 启动）" : ""}` : "—"],
    ];
    facts.innerHTML = rows
      .map(([term, detail]) => `<div class="searxng-fact"><dt>${escapeHtml(term)}</dt><dd>${escapeHtml(detail)}</dd></div>`)
      .join("");
  }
}

async function renderSearxngSettings() {
  const badge = document.querySelector("#searxng-status");
  const enabledToggle = document.querySelector("#searxng-toggle-enabled");
  if (!badge || !enabledToggle) return;
  badge.textContent = "正在检查";
  badge.className = "web-search-status";
  try {
    renderSearxngStatus(await window.piAgent.getSearxngSettings(), { syncInputs: true });
  } catch (error) {
    badge.textContent = "状态不可用";
    badge.classList.add("error");
    addError(`读取本地 SearXNG 设置失败：${error?.message ?? error}`);
  }
}

async function runSearxngAction(button, action) {
  if (!button) return;
  const label = button.textContent;
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    setSearxngMessage(String(error?.message ?? error), "error");
  } finally {
    button.textContent = label;
    button.disabled = false;
  }
}

async function saveSearxngSettings(patch, successText) {
  const result = await window.piAgent.saveSearxngSettings(patch);
  renderSearxngStatus(result, { syncInputs: true });
  setSearxngMessage(successText);
}

document.querySelector("#searxng-toggle-enabled")?.addEventListener("click", (event) => {
  const next = event.currentTarget.getAttribute("aria-checked") !== "true";
  runSearxngAction(event.currentTarget, () => saveSearxngSettings(
    { enabled: next },
    next ? "已启用 searxng_search，新会话生效。" : "已停用 searxng_search，新会话生效。",
  ));
});
document.querySelector("#searxng-toggle-autostart")?.addEventListener("click", (event) => {
  const next = event.currentTarget.getAttribute("aria-checked") !== "true";
  runSearxngAction(event.currentTarget, () => saveSearxngSettings(
    { autoStart: next },
    next ? "已开启：下次启动苹果Pi 时自动拉起本地服务。" : "已关闭：本地服务需手动启动。",
  ));
});
document.querySelector("#btn-searxng-save")?.addEventListener("click", (event) => runSearxngAction(
  event.currentTarget,
  () => saveSearxngSettings(
    { url: document.querySelector("#searxng-url")?.value, dir: document.querySelector("#searxng-dir")?.value },
    "本地 SearXNG 设置已保存。",
  ),
));
document.querySelector("#btn-searxng-check")?.addEventListener("click", (event) => runSearxngAction(event.currentTarget, async () => {
  renderSearxngStatus({ settings: searxngState.settings, status: await window.piAgent.checkSearxng() });
  setSearxngMessage(searxngState.status?.running ? "服务运行正常。" : "服务未运行，可点击「启动服务」。", searxngState.status?.running ? "ok" : "error");
}));
document.querySelector("#btn-searxng-start")?.addEventListener("click", (event) => runSearxngAction(event.currentTarget, async () => {
  event.currentTarget.textContent = "正在启动";
  const result = await window.piAgent.startSearxng();
  renderSearxngStatus({ settings: searxngState.settings, status: result.status });
  setSearxngMessage(result.alreadyRunning ? "服务已在运行，无需重复启动。" : "服务已启动，Agent 现在可以调用 searxng_search。");
}));
document.querySelector("#btn-searxng-stop")?.addEventListener("click", (event) => runSearxngAction(event.currentTarget, async () => {
  await window.piAgent.stopSearxng();
  renderSearxngStatus({ settings: searxngState.settings, status: await window.piAgent.checkSearxng() });
  setSearxngMessage(searxngState.status?.running ? "停止未完成，请稍后重试。" : "服务已停止。", searxngState.status?.running ? "error" : "ok");
}));
document.querySelector("#btn-searxng-open")?.addEventListener("click", async () => {
  try {
    await window.piAgent.openSearxng();
  } catch (error) {
    addError(`无法打开本地 SearXNG 网页：${error?.message ?? error}`);
  }
});

let integrationState = { skills: [], mcpServers: [] };
let integrationsNeedSessionRefresh = false;
let mcpHealthState = new Map();
let mcpHealthRefreshing = false;
let activeIntegrationImportKind = "all";

function escapeIntegrationText(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function renderIntegrationSettings() {
  try {
    integrationState = await window.piAgent.listIntegrations();
  } catch (error) {
    addError(`读取 Skill / MCP 配置失败：${error?.message ?? error}`);
    return;
  }
  renderIntegrationList("mcp", document.querySelector("#mcp-settings-list"), integrationState.mcpServers);
  renderIntegrationList("skill", document.querySelector("#skill-settings-list"), integrationState.skills);
  renderComposerMcpMenu();
  renderComposerSkillMenu();
}

function renderIntegrationList(kind, container, entries) {
  if (!container) return;
  if (!entries.length) {
    container.innerHTML = `<div class="integration-empty">暂无已导入的${kind === "mcp" ? " MCP 服务器" : " Skill"}</div>`;
    return;
  }
  container.innerHTML = entries.map((entry) => {
    const details = kind === "mcp" ? `${entry.source} · ${entry.type === "remote" ? "远程服务器" : "本地服务器"}` : `${entry.source}${entry.description ? ` · ${entry.description}` : ""}`;
    const label = kind === "mcp" ? "MCP 服务器" : "Skill";
    return `<div class="integration-card">
      <div class="integration-card-main"><div class="integration-card-name">${escapeIntegrationText(entry.name)}</div><div class="integration-card-meta">${escapeIntegrationText(details)}</div></div>
      <div class="integration-card-actions">
        <button class="integration-toggle" type="button" role="switch" aria-checked="${entry.enabled !== false}" data-integration-kind="${kind}" data-integration-id="${entry.id}" title="${entry.enabled !== false ? "关闭" : "启用"}" aria-label="${entry.enabled !== false ? "关闭" : "启用"}${label}：${escapeIntegrationText(entry.name)}"></button>
        <button class="integration-remove" type="button" data-integration-remove-kind="${kind}" data-integration-remove-id="${entry.id}" data-integration-remove-name="${escapeIntegrationText(entry.name)}" aria-label="删除${label}：${escapeIntegrationText(entry.name)}">删除</button>
      </div>
    </div>`;
  }).join("");
  container.querySelectorAll("[data-integration-id]").forEach((button) => {
    button.addEventListener("click", () => setIntegrationEnabled(button.dataset.integrationKind, button.dataset.integrationId, button.getAttribute("aria-checked") !== "true"));
  });
  container.querySelectorAll("[data-integration-remove-id]").forEach((button) => {
    button.addEventListener("click", () => removeIntegration(button.dataset.integrationRemoveKind, button.dataset.integrationRemoveId, button.dataset.integrationRemoveName));
  });
}

function renderComposerMcpMenu() {
  const list = document.querySelector("#mcp-menu-list");
  if (!list) return;
  const entries = integrationState.mcpServers || [];
  const refreshButton = document.querySelector("#btn-refresh-mcp-health");
  if (refreshButton) refreshButton.disabled = mcpHealthRefreshing;
  if (!entries.length) {
    list.innerHTML = `<div class="composer-menu-empty">暂无已导入的 MCP 服务器</div>`;
    return;
  }
  list.innerHTML = entries.map((entry) => {
    const health = mcpHealthState.get(entry.id) || { status: entry.enabled === false ? "disabled" : "unknown" };
    const description = mcpHealthDescription(health);
    return `<div class="composer-menu-row mcp-menu-row">
      <span class="mcp-health-dot ${escapeIntegrationText(health.status)}" title="${escapeIntegrationText(description)}"></span>
      <div class="mcp-menu-info"><span class="composer-menu-name" data-composer-add="mcp" data-composer-add-id="${entry.id}" data-composer-add-name="${escapeIntegrationText(entry.name)}" title="${escapeIntegrationText(entry.name)}">${escapeIntegrationText(entry.name)}</span><span class="mcp-health-text" title="${escapeIntegrationText(description)}">${escapeIntegrationText(description)}</span></div>
      <button class="integration-toggle" type="button" role="switch" aria-checked="${entry.enabled !== false}" data-composer-menu-kind="mcp" data-composer-menu-id="${entry.id}" title="${entry.enabled !== false ? "关闭" : "启用"}"></button>
    </div>`;
  }).join("");
  bindComposerMenuActions(list);
}
function renderComposerSkillMenu() {
  renderComposerMenu("skill", "#skill-menu-list", "Skill", integrationState.skills || []);
}

function mcpHealthDescription(health) {
  if (health.status === "healthy") return `正常 · ${health.toolCount} 个工具 · ${health.latencyMs} ms`;
  if (health.status === "checking") return "正在检测…";
  if (health.status === "disabled") return "已停用";
  if (health.status === "error") return `不可用 · ${health.message || "连接失败"}`;
  return "尚未检测";
}

async function refreshMcpHealth() {
  const entries = integrationState.mcpServers || [];
  if (!entries.length || mcpHealthRefreshing) return;
  mcpHealthRefreshing = true;
  entries.forEach((entry) => {
    mcpHealthState.set(entry.id, { status: entry.enabled === false ? "disabled" : "checking" });
  });
  renderComposerMcpMenu();
  try {
    const healthEntries = await window.piAgent.getMcpHealth();
    mcpHealthState = new Map(healthEntries.map((entry) => [entry.id, entry]));
  } catch (error) {
    entries.forEach((entry) => {
      if (entry.enabled !== false) mcpHealthState.set(entry.id, { status: "error", message: String(error?.message ?? error) });
    });
  } finally {
    mcpHealthRefreshing = false;
    renderComposerMcpMenu();
  }
}

function bindComposerMenuActions(list) {
  list.querySelectorAll("[data-composer-menu-id]").forEach((button) => {
    button.addEventListener("click", () => setIntegrationEnabled(button.dataset.composerMenuKind, button.dataset.composerMenuId, button.getAttribute("aria-checked") !== "true"));
  });
  list.querySelectorAll("[data-composer-add]").forEach((name) => {
    name.addEventListener("click", () => {
      const tag = { kind: name.dataset.composerAdd, id: name.dataset.composerAddId, name: name.dataset.composerAddName };
      if (!selectedTags.some((item) => item.id === tag.id)) {
        selectedTags.push(tag);
        renderTagBar();
      }
      closeAllComposerPopovers();
    });
  });
}

function renderComposerMenu(kind, listSelector, title, entries) {
  const list = document.querySelector(listSelector);
  if (!list) return;
  if (!entries.length) {
    list.innerHTML = `<div class="composer-menu-empty">暂无已导入的 ${title}</div>`;
    return;
  }
  list.innerHTML = entries.map((entry) =>
    `<div class="composer-menu-row">
      <span class="composer-menu-name" data-composer-add="${kind}" data-composer-add-id="${entry.id}" data-composer-add-name="${escapeIntegrationText(entry.name)}" title="${escapeIntegrationText(entry.name)}">${escapeIntegrationText(entry.name)}</span>
      <button class="integration-toggle" type="button" role="switch" aria-checked="${entry.enabled !== false}" data-composer-menu-kind="${kind}" data-composer-menu-id="${entry.id}" title="${entry.enabled !== false ? "关闭" : "启用"}"></button>
    </div>`).join("");
  bindComposerMenuActions(list);
}
function closeAllComposerPopovers() {
  document.querySelectorAll(".composer-menu-popover.open").forEach(p => {
    p.classList.remove("open");
    p.setAttribute("aria-hidden", "true");
    document.querySelector(`[aria-controls="${p.id}"]`)?.setAttribute("aria-expanded", "false");
  });
}

async function setIntegrationEnabled(kind, id, enabled) {
  try {
    integrationState = await window.piAgent.setIntegrationEnabled(kind, id, enabled);
    invalidateIntegrationCandidateCache();
    await renderIntegrationSettings();
    if (isStreaming) {
      integrationsNeedSessionRefresh = true;
    } else if (sessionReady) {
      await recreateActiveTaskSession();
    }
  } catch (error) {
    addError(`更新集成状态失败：${error?.message ?? error}`);
  }
}

async function removeIntegration(kind, id, name) {
  const label = kind === "mcp" ? "MCP 服务器" : "Skill";
  const confirmed = await showUiConfirm({
    title: `删除 ${label}`,
    message: `确定删除“${name}”吗？\n\n这只会移除苹果 Pi 中保存的${label}导入记录，不会删除原始配置文件或 Skill 文件夹。`,
    confirmText: "确认删除",
    cancelText: "取消",
    tone: "danger",
  });
  if (!confirmed) return;

  try {
    integrationState = await window.piAgent.removeIntegration(kind, id);
    mcpHealthState.delete(id);
    selectedTags = selectedTags.filter((tag) => !(tag.kind === kind && tag.id === id));
    renderTagBar();
    invalidateIntegrationCandidateCache();
    await renderIntegrationSettings();
    addLog(`已移除${label}：${name}`, "info");
    if (isStreaming) {
      integrationsNeedSessionRefresh = true;
    } else if (sessionReady) {
      await recreateActiveTaskSession();
    }
  } catch (error) {
    addError(`删除${label}失败：${error?.message ?? error}`);
  }
}

function importKindLabel(kind) {
  if (kind === "mcp") return "MCP 服务器";
  if (kind === "skill") return "Skill";
  return "已有配置";
}

function importKindCount(agent, kind) {
  if (kind === "mcp") return `${agent.mcpServers} MCP`;
  if (kind === "skill") return `${agent.skills} Skill`;
  return `${agent.mcpServers} MCP · ${agent.skills} Skill`;
}

function renderIntegrationImportDialog(preview, { rescan = false, kind = "all" } = {}) {
  const overlay = document.querySelector("#integration-import-overlay");
  const title = document.querySelector("#integration-import-title");
  const summary = document.querySelector("#integration-import-summary");
  const details = document.querySelector("#integration-import-details");
  const confirmButton = document.querySelector("#btn-confirm-integration-import");
  const dismissButton = document.querySelector("#btn-dismiss-integration-import");
  if (!overlay || !title || !summary || !details || !confirmButton || !dismissButton) return;
  activeIntegrationImportKind = kind;
  title.textContent = rescan ? `扫描并导入 ${importKindLabel(kind)}` : "导入已有配置";
  confirmButton.textContent = kind === "mcp" ? "导入 MCP（默认停用）" : kind === "skill" ? "导入 Skill" : "导入配置";
  dismissButton.textContent = rescan ? "取消" : "暂不导入";
  const agents = new Map();
  for (const entry of preview.mcpServers || []) {
    const group = agents.get(entry.source) || { source: entry.source, skills: 0, mcpServers: 0 };
    group.mcpServers += 1;
    agents.set(entry.source, group);
  }
  for (const entry of preview.skills || []) {
    const group = agents.get(entry.source) || { source: entry.source, skills: 0, mcpServers: 0 };
    group.skills += 1;
    agents.set(entry.source, group);
  }
  details.innerHTML = [...agents.values()].map((agent) => `
    <label class="integration-import-agent">
      <input class="integration-import-agent-checkbox" type="checkbox" data-integration-source="${escapeIntegrationText(agent.source)}" checked>
      <span class="integration-import-agent-name">${escapeIntegrationText(agent.source)}</span>
      <span class="integration-import-agent-count">${importKindCount(agent, kind)}</span>
    </label>`).join("");

  const updateSelectionSummary = () => {
    const selected = selectedIntegrationSources();
    confirmButton.disabled = selected.length === 0;
    const foundSummary = kind === "mcp"
      ? `${preview.mcpServers.length} 个 MCP 服务器`
      : kind === "skill"
        ? `${preview.skills.length} 个 Skill`
        : `${preview.skills.length} 个 Skill 和 ${preview.mcpServers.length} 个 MCP 服务器`;
    const importBehavior = kind === "mcp"
      ? "MCP 导入后默认停用，需要手动启用。"
      : kind === "skill"
        ? "新导入的 Skill 默认启用。"
        : "Skill 导入后默认启用；MCP 导入后默认停用，需要手动启用。";
    summary.textContent = selected.length
      ? `${rescan ? "扫描到" : "检测到"} ${foundSummary}。已选择 ${selected.length} 个 Agent，${importBehavior}`
      : "请选择至少一个 Agent 后导入。";
  };
  details.querySelectorAll("[data-integration-source]").forEach((checkbox) => checkbox.addEventListener("change", updateSelectionSummary));
  updateSelectionSummary();
  overlay.classList.remove("hidden");
  overlay.setAttribute("aria-hidden", "false");
}

function selectedIntegrationSources() {
  return [...document.querySelectorAll("[data-integration-source]:checked")].map((checkbox) => checkbox.dataset.integrationSource);
}

function closeIntegrationImportDialog() {
  const overlay = document.querySelector("#integration-import-overlay");
  overlay?.classList.add("hidden");
  overlay?.setAttribute("aria-hidden", "true");
  focusComposerWhenAvailable();
}

async function initializeIntegrationImport() {
  const overlay = document.querySelector("#integration-import-overlay");
  if (!overlay) return;
  try {
    const preview = await window.piAgent.getIntegrationImportPreview();
    if (!preview?.shouldPrompt) return;
    renderIntegrationImportDialog(preview, { kind: "all" });
  } catch (error) {
    console.warn("Unable to inspect existing integrations:", error);
  }
}

document.querySelector("#btn-confirm-integration-import")?.addEventListener("click", async () => {
  const button = document.querySelector("#btn-confirm-integration-import");
  button.disabled = true;
  try {
    integrationState = await window.piAgent.importIntegrationCandidates(selectedIntegrationSources(), activeIntegrationImportKind);
    invalidateIntegrationCandidateCache();
    closeIntegrationImportDialog();
    await renderIntegrationSettings();
    if (sessionReady && !isStreaming) await recreateActiveTaskSession();
  } catch (error) {
    addError(`导入 Skill / MCP 失败：${error?.message ?? error}`);
  } finally {
    button.disabled = false;
  }
});
document.querySelector("#btn-dismiss-integration-import")?.addEventListener("click", async () => {
  if (activeIntegrationImportKind === "all") await window.piAgent.dismissIntegrationImport();
  closeIntegrationImportDialog();
});
async function scanAndImportIntegrations(kind) {
  const label = importKindLabel(kind);
  try {
    const preview = await window.piAgent.getIntegrationImportPreview(true, kind);
    if (!preview?.shouldPrompt) {
      addLog(`未发现可导入的${label}`, "info");
      return;
    }
    renderIntegrationImportDialog(preview, { rescan: true, kind });
  } catch (error) {
    addError(`扫描${label}失败：${error?.message ?? error}`);
  }
}
document.querySelector("#btn-scan-mcp-integrations")?.addEventListener("click", () => scanAndImportIntegrations("mcp"));
document.querySelector("#btn-scan-skill-integrations")?.addEventListener("click", () => scanAndImportIntegrations("skill"));
for (const kind of ["mcp", "skill"]) {
  const trigger = $("#btn-" + kind + "-menu");
  const popover = $("#" + kind + "-menu-popover");
  trigger.setAttribute("aria-controls", popover.id);
  trigger.setAttribute("aria-expanded", "false");
  trigger.addEventListener("click", async (event) => {
    event.stopPropagation();
    const opening = !popover.classList.contains("open");
    closeAllComposerPopovers();
    if (!opening) return;
    // Open synchronously. A delayed integration scan must not reopen a dismissed menu.
    trigger.setAttribute("aria-expanded", "true");
    popover.classList.add("open");
    popover.setAttribute("aria-hidden", "false");
    await renderIntegrationSettings();
    if (kind === "mcp" && popover.classList.contains("open")) refreshMcpHealth();
  });
}
document.querySelector("#btn-refresh-mcp-health")?.addEventListener("click", (event) => {
  event.stopPropagation();
  refreshMcpHealth();
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest("#composer-plus-wrap, .composer-menu-popover")) closeAllComposerPopovers();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented || hasBlockingOverlay()) return;
  const menu = $(".composer-menu-popover.open");
  const trigger = (menu ? $(`[aria-controls="${menu.id}"]`) : null)
    ?? $("#btn-plan-list[aria-expanded='true'], .composer-top-strip button[aria-expanded='true'], #btn-execution-mode[aria-expanded='true'], #btn-plan-policy[aria-expanded='true'], #btn-team-collab[aria-expanded='true']");
  if (!trigger) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (menu) closeAllComposerPopovers();
  else trigger.click();
  const inPlus = composerPlusPopover?.contains(trigger);
  (inPlus ? btnComposerPlus : trigger)?.focus({ preventScroll: true });
}, true);

/* ---------------- 模型设置 ---------------- */
const providerModelConfigModal = $('#provider-model-config-modal');
function clearHiddenCurrentModel(result) {
  if (!result?.currentModelCleared) return false;
  currentModelRef = null;
  localStorage.removeItem('pi_current_model');
  showModelBadge(null);
  return true;
}
const { openProviderModelConfig, closeProviderModelConfig } = createProviderModelDialog({
  getCurrentModel: () => currentModelRef,
  onChanged: async (result, providerId) => {
    const cleared = clearHiddenCurrentModel(result);
    const viewState = captureProviderListView();
    await renderProviderList({ viewState });
    showModelBadge(currentModelRef);
    if (!cleared && currentModelRef?.startsWith(providerId + '/')) {
      try { updateState(await window.piAgent.getState()); } catch {}
    }
    renderModelPicker();
  },
});
const modelSettings = createModelSettings({
  providers: allProviderCatalog, current: () => currentModelRef, enabled: isProviderEnabled,
  configured: isProviderConfigured, visible: isModelVisible, enable: setProviderEnabled,
  forget: removeProviderEnabledSetting, loginPanel: renderOpenAICodexLoginPanel,
  login: startOpenAICodexLogin, cancelLogin: cancelOpenAICodexLogin, submitLogin: submitOpenAICodexCallback,
  loggedOut: () => { openAICodexLoginState = { state: 'idle', detail: '已退出 ChatGPT 登录。' }; },
  busy: () => isCurrentTaskStreaming() || isSwitchingTask || modelSwitchInProgress,
  confirm: showUiConfirm, openModels: openProviderModelConfig, refreshPicker: renderModelPicker,
  refresh: () => Promise.all([refreshConfiguredProviders(), refreshCustomProviders(), refreshModelVisibilitySettings(), refreshModelContexts()]),
  clear: async () => {
    await window.piAgent.setModel(null);
    clearHiddenCurrentModel({ currentModelCleared: true });
  },
});
function renderProviderList(options) { return modelSettings.renderProviderList(options); }
function captureProviderListView() { return modelSettings.captureProviderListView(); }

/* ---------------- 模型选择器弹窗 ---------------- */
const modelPicker = $("#model-picker");
const btnCurrentModel = $("#current-model-btn");
const picker = createModelPicker({
  root: modelPicker,
  trigger: btnCurrentModel,
  getCatalog: () => ({
    catalog: allProviderCatalog(),
    current: String(currentModelRef || btnCurrentModel.dataset.modelRef || "").trim(),
    enabled: isProviderEnabled,
    configured: isProviderConfigured,
    visible: isModelVisible,
    displayName: getModelDisplayName,
  }),
  refreshVisibility: refreshModelVisibilitySettings,
  refreshContexts: () => refreshModelContexts(),
  formatContext: (model) => formatModelContext(model),
  describeContext: (model) => modelContextTitle(model),
  manage: () => openSettings("models"),
  levels: THINKING_LEVEL_LABELS,
  getLevels: () => window.piAgent.getThinkingOptions(),
  setLevel: (value) => window.piAgent.setThinkingLevel(value),
  saveLevel: (value) => localStorage.setItem(THINKING_LEVEL_STORAGE_KEY, value),
  isLocked: () => modelSwitchInProgress || isCurrentTaskStreaming() || isSwitchingTask || stoppingTaskIds.has(activeTaskId),
  onError: addError,
  select: async (ref, displayName) => {
    modelSwitchInProgress = true;
    pendingQuotaModelRef = ref;
    try {
      renderProviderQuota();
      updateComposerState();
      const result = await window.piAgent.setModel(ref);
      if (result?.ok === false) throw new Error(result.message || "未能应用所选模型");
      currentModelRef = ref;
      showModelBadge(ref, displayName);
      localStorage.setItem("pi_current_model", ref);
      addLog(`已切换模型：${displayName || ref}`, "info");
    } finally {
      pendingQuotaModelRef = null;
      modelSwitchInProgress = false;
      queueMicrotask(() => drainMessages(activeTaskId));
      updateComposerState();
      void window.piAgent.getState().then(updateState).catch(() => {});
    }
  },
});

const performanceMode = $("#settings-performance");
function applyPerformanceMode(mode) {
  const help = {
    auto: "自动减少长对话的屏外绘制，保留工作台滑入动画。",
    fast: "减少屏外绘制，关闭工作台滑入动画和面板背景模糊。",
    visual: "保留完整的布局过渡和背景效果，长对话可能需要更多绘制时间。",
  };
  if (!Object.hasOwn(help, mode)) mode = "auto";
  performanceMode.value = document.documentElement.dataset.performance = mode;
  $("#performance-help").textContent = help[mode];
}
applyPerformanceMode(localStorage.getItem("pi_performance_mode"));
performanceMode.addEventListener("change", () => {
  applyPerformanceMode(performanceMode.value);
  localStorage.setItem("pi_performance_mode", performanceMode.value);
});
initializeColorTheme();
initializeWindowControls();
initializeTitlebarMenus();
initializeDisplayZoom();

/* ── GPT 风格 ＋ 聚合菜单与推理强度快调浮层 ── */
const btnComposerPlus = $("#btn-composer-plus");
const composerPlusPopover = $("#composer-plus-popover");
const effortQuickPopover = $("#effort-quick-popover");
const eqpLevelTitle = $("#eqp-level-title");
const eqpModelNameEl = $("#eqp-model-name");
const eqpOpenPickerBtn = $("#eqp-open-picker");
const eqpResetBtn = $("#eqp-reset-btn");
const eqpSliderWrap = $("#eqp-slider-wrap");
const eqpSlider = $("#eqp-slider");
const eqpSliderFill = $("#eqp-slider-fill");
const eqpOrbitCanvas = $("#eqp-orbit-canvas");
const eqpSliderDots = $("#eqp-slider-dots");
const eqpSliderThumb = $("#eqp-slider-thumb");
const eqpUnsupportedNote = $("#eqp-unsupported-note");

let quickEffortState = {
  level: "medium",
  levels: ["off", "low", "medium", "high"],
  labels: { ...THINKING_LEVEL_LABELS },
};
let quickEffortDragging = false;
let quickEffortPendingLevel = null;

function quickEffortLabel(level) {
  return quickEffortState.labels?.[level] || THINKING_LEVEL_LABELS[level] || level;
}

/* ── 方案 S4：天体星轨涡旋 Canvas 连续物理过渡引擎（增量角速度积分 + 全参数阻尼插值） ── */
const EQP_S4_RINGS = [
  { ox: -14, rx: 58, ry: 19, tilt: -0.14, speed: 2.35, color: [147, 197, 253], alpha: 0.74 },
  { ox: -48, rx: 112, ry: 24, tilt: 0.08, speed: -1.68, color: [196, 181, 253], alpha: 0.58 },
  { ox: -94, rx: 182, ry: 27, tilt: -0.05, speed: 1.28, color: [56, 189, 248], alpha: 0.50 },
  { ox: -156, rx: 266, ry: 29, tilt: 0.03, speed: -0.94, color: [129, 140, 248], alpha: 0.40 },
];

const EQP_S4_PALETTES = [
  // tier 0 (off / minimal): calm slate
  [[71, 85, 105], [86, 101, 122], [100, 116, 139]],
  // tier 1 (low): deep clean sapphire
  [[11, 59, 140], [20, 82, 184], [29, 100, 216]],
  // tier 2 (medium): cosmic dusk indigo
  [[7, 15, 34], [15, 32, 72], [24, 58, 138]],
  // tier 3 (high): deep velvet cosmos
  [[7, 12, 26], [15, 28, 61], [27, 56, 134]],
  // tier 4 (xhigh / max): rich luminous starlight indigo
  [[6, 11, 24], [16, 30, 68], [34, 68, 156]],
];

function eqpTargetParams(tier, level) {
  const palette = EQP_S4_PALETTES[Math.max(0, Math.min(4, tier))] || EQP_S4_PALETTES[0];
  const speed = level === "max"
    ? 1.24
    : (tier >= 4 ? 1.02 : (tier === 3 ? 0.80 : (tier === 2 ? 0.52 : 0.12)));
  const bloomR = tier >= 4 ? 138 : (tier === 3 ? 112 : (tier === 2 ? 84 : 36));
  const bloomAlpha = tier >= 4 ? 0.74 : (tier === 3 ? 0.54 : (tier === 2 ? 0.36 : 0));
  const arcSpan = tier >= 4 ? 1.50 : (tier === 3 ? 1.24 : (tier === 2 ? 0.96 : 0.55));
  const ringOpacity = [
    tier >= 2 ? 1 : 0,
    tier >= 2 ? (tier === 2 ? 0.85 : 1) : 0,
    tier >= 3 ? 1 : 0,
    tier >= 4 ? 1 : 0,
  ];
  const starBoost = tier >= 4 ? 1 : (tier === 3 ? 0.84 : (tier === 2 ? 0.66 : 0));
  const glassSheen = tier >= 2 ? 0.20 : (tier === 1 ? 0.12 : 0.06);
  return { palette, speed, bloomR, bloomAlpha, arcSpan, ringOpacity, starBoost, glassSheen };
}

const eqpOrbitState = {
  rafId: 0,
  lastMs: 0,
  initialized: false,
  tier: 0,
  level: "off",
  trackW: 236,
  targetCenterX: 150,
  // Continuously smoothed live animation state
  phase: 0,
  centerX: 150,
  speed: 0.12,
  bloomR: 36,
  bloomAlpha: 0,
  arcSpan: 0.55,
  starBoost: 0,
  glassSheen: 0.06,
  ringOpacity: [0, 0, 0, 0],
  bgRgb: [
    [71, 85, 105],
    [86, 101, 122],
    [100, 116, 139],
  ],
  orbiterSeed: (() => {
    let s = 404 >>> 0;
    const rnd = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
    return Array.from({ length: 28 }, (_, i) => ({
      ring: i % 4,
      angle: rnd() * Math.PI * 2,
      r: 0.95 + rnd() * 1.45,
      color: i % 3 === 0 ? "#ffffff" : (i % 3 === 1 ? "#7dd3fc" : "#c4b5fd"),
    }));
  })(),
};

function snapEqpOrbitToTarget() {
  const tgt = eqpTargetParams(eqpOrbitState.tier, eqpOrbitState.level);
  eqpOrbitState.centerX = eqpOrbitState.targetCenterX;
  eqpOrbitState.speed = tgt.speed;
  eqpOrbitState.bloomR = tgt.bloomR;
  eqpOrbitState.bloomAlpha = tgt.bloomAlpha;
  eqpOrbitState.arcSpan = tgt.arcSpan;
  eqpOrbitState.starBoost = tgt.starBoost;
  eqpOrbitState.glassSheen = tgt.glassSheen;
  eqpOrbitState.ringOpacity = [...tgt.ringOpacity];
  eqpOrbitState.bgRgb = tgt.palette.map((rgb) => [...rgb]);
  eqpOrbitState.initialized = true;
}

function stepEqpOrbitPhysics(dt) {
  const clampedDt = Math.min(0.06, Math.max(0.001, dt));
  const tgt = eqpTargetParams(eqpOrbitState.tier, eqpOrbitState.level);
  const kFast = 1 - Math.exp(-12 * clampedDt);
  const kSmooth = 1 - Math.exp(-6.8 * clampedDt);
  const kColor = 1 - Math.exp(-7.5 * clampedDt);

  const lerp = (a, b, f) => a + (b - a) * f;
  eqpOrbitState.centerX = quickEffortDragging
    ? eqpOrbitState.targetCenterX
    : lerp(eqpOrbitState.centerX, eqpOrbitState.targetCenterX, kFast);
  eqpOrbitState.speed = lerp(eqpOrbitState.speed, tgt.speed, kSmooth);
  eqpOrbitState.bloomR = lerp(eqpOrbitState.bloomR, tgt.bloomR, kSmooth);
  eqpOrbitState.bloomAlpha = lerp(eqpOrbitState.bloomAlpha, tgt.bloomAlpha, kSmooth);
  eqpOrbitState.arcSpan = lerp(eqpOrbitState.arcSpan, tgt.arcSpan, kSmooth);
  eqpOrbitState.starBoost = lerp(eqpOrbitState.starBoost, tgt.starBoost, kSmooth);
  eqpOrbitState.glassSheen = lerp(eqpOrbitState.glassSheen, tgt.glassSheen, kSmooth);

  let maxDelta = Math.abs(eqpOrbitState.centerX - eqpOrbitState.targetCenterX) * 0.02
    + Math.abs(eqpOrbitState.bloomAlpha - tgt.bloomAlpha)
    + Math.abs(eqpOrbitState.starBoost - tgt.starBoost);

  for (let i = 0; i < 4; i++) {
    eqpOrbitState.ringOpacity[i] = lerp(eqpOrbitState.ringOpacity[i], tgt.ringOpacity[i], kSmooth);
    maxDelta = Math.max(maxDelta, Math.abs(eqpOrbitState.ringOpacity[i] - tgt.ringOpacity[i]));
  }
  for (let s = 0; s < 3; s++) {
    for (let c = 0; c < 3; c++) {
      eqpOrbitState.bgRgb[s][c] = lerp(eqpOrbitState.bgRgb[s][c], tgt.palette[s][c], kColor);
      maxDelta = Math.max(maxDelta, Math.abs(eqpOrbitState.bgRgb[s][c] - tgt.palette[s][c]) / 255);
    }
  }

  // Incremental angular integration — orbits smoothly accelerate/decelerate with zero phase jumps
  eqpOrbitState.phase += clampedDt * eqpOrbitState.speed;
  return maxDelta;
}

function drawEqpOrbitFrame() {
  if (!eqpOrbitCanvas) return;
  const ctx = eqpOrbitCanvas.getContext("2d");
  if (!ctx) return;
  const dpr = 2;
  const cssW = Math.max(120, Math.round(eqpOrbitState.trackW || 236));
  const cssH = 32;
  const W = cssW * dpr;
  const H = cssH * dpr;
  if (eqpOrbitCanvas.width !== W || eqpOrbitCanvas.height !== H) {
    eqpOrbitCanvas.width = W;
    eqpOrbitCanvas.height = H;
  }
  eqpOrbitCanvas.style.width = `${cssW}px`;
  eqpOrbitCanvas.style.height = `${cssH}px`;

  const rgbStr = (arr) => `rgb(${Math.round(arr[0])}, ${Math.round(arr[1])}, ${Math.round(arr[2])})`;
  const bg = ctx.createLinearGradient(0, 0, W, 0);
  bg.addColorStop(0, rgbStr(eqpOrbitState.bgRgb[0]));
  bg.addColorStop(0.55, rgbStr(eqpOrbitState.bgRgb[1]));
  bg.addColorStop(1, rgbStr(eqpOrbitState.bgRgb[2]));
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const cx = Math.max(24, Math.min(W - 24, eqpOrbitState.centerX * dpr));
  const cy = H / 2;

  // Smoothly faded stellar bloom centered on thumb
  if (eqpOrbitState.bloomAlpha > 0.008) {
    const bloom = ctx.createRadialGradient(cx, cy, 4, cx, cy, Math.max(16, eqpOrbitState.bloomR));
    bloom.addColorStop(0, `rgba(191, 219, 254, ${eqpOrbitState.bloomAlpha.toFixed(3)})`);
    bloom.addColorStop(0.45, `rgba(59, 130, 246, ${(eqpOrbitState.bloomAlpha * 0.36).toFixed(3)})`);
    bloom.addColorStop(1, "rgba(7, 12, 26, 0)");
    ctx.fillStyle = bloom;
    ctx.fillRect(0, 0, W, H);
  }

  // Smoothly unfurled tilted elliptical starlight orbit rings (each fades & expands gracefully)
  const phase = eqpOrbitState.phase;
  for (let idx = 0; idx < EQP_S4_RINGS.length; idx++) {
    const ringAlpha = eqpOrbitState.ringOpacity[idx];
    if (ringAlpha <= 0.008) continue;
    const rg = EQP_S4_RINGS[idx];
    const scale = 0.84 + 0.16 * ringAlpha;
    const rx = rg.rx * scale;
    const ry = rg.ry * scale;
    const [r, g, b] = rg.color;

    ctx.save();
    ctx.translate(cx + rg.ox * scale, cy);
    ctx.rotate(rg.tilt);

    // Faint elliptical orbit track
    ctx.strokeStyle = `rgba(148, 163, 184, ${(0.17 * ringAlpha).toFixed(3)})`;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Luminous sweeping comet arc
    const a0 = phase * rg.speed + idx * 1.5;
    const strokeCol = `rgba(${r}, ${g}, ${b}, ${(rg.alpha * ringAlpha).toFixed(3)})`;
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 1.8 + 0.6 * ringAlpha;
    ctx.lineCap = "round";
    ctx.shadowColor = strokeCol;
    ctx.shadowBlur = 4 + 4 * ringAlpha;
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, a0, a0 + eqpOrbitState.arcSpan);
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Orbiting starlight points along the ring
    const starAlphaScale = ringAlpha * Math.max(0.25, eqpOrbitState.starBoost);
    for (const orb of eqpOrbitState.orbiterSeed) {
      if (orb.ring !== idx) continue;
      const a = orb.angle + phase * rg.speed * 1.15;
      const px = Math.cos(a) * rx;
      const py = Math.sin(a) * ry;
      const depth = 0.42 + 0.58 * ((Math.sin(a) + 1) / 2);
      ctx.globalAlpha = Math.min(1, depth * starAlphaScale);
      ctx.fillStyle = orb.color;
      ctx.beginPath();
      ctx.arc(px, py, orb.r * (0.7 + depth * 0.5), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  ctx.globalAlpha = 1;

  // Crisp top glass reflection
  if (eqpOrbitState.glassSheen > 0.01) {
    const hl = ctx.createLinearGradient(0, 0, 0, 18);
    hl.addColorStop(0, `rgba(255, 255, 255, ${eqpOrbitState.glassSheen.toFixed(3)})`);
    hl.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = hl;
    ctx.fillRect(0, 0, W, 18);
  }
}

function stopEqpOrbitAnimation() {
  if (eqpOrbitState.rafId) {
    cancelAnimationFrame(eqpOrbitState.rafId);
    eqpOrbitState.rafId = 0;
  }
  eqpOrbitState.lastMs = 0;
}

function syncEqpOrbitAnimation() {
  const isOpen = Boolean(effortQuickPopover?.classList.contains("open") && !effortQuickPopover.classList.contains("hidden"));
  if (!isOpen) {
    stopEqpOrbitAnimation();
    return;
  }
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  if (reduced) {
    stopEqpOrbitAnimation();
    snapEqpOrbitToTarget();
    drawEqpOrbitFrame();
    return;
  }
  if (!eqpOrbitState.initialized) {
    snapEqpOrbitToTarget();
    drawEqpOrbitFrame();
  }
  if (eqpOrbitState.rafId) return;
  eqpOrbitState.lastMs = performance.now();
  const loop = (now) => {
    const stillOpen = Boolean(effortQuickPopover?.classList.contains("open") && !effortQuickPopover.classList.contains("hidden"));
    if (!stillOpen) {
      eqpOrbitState.rafId = 0;
      eqpOrbitState.lastMs = 0;
      return;
    }
    const dt = (now - (eqpOrbitState.lastMs || now)) / 1000;
    eqpOrbitState.lastMs = now;
    const maxDelta = stepEqpOrbitPhysics(dt);
    drawEqpOrbitFrame();
    // On tier < 2, keep running smoothly until fade-out & color transition settle, then sleep at 0% CPU
    if (eqpOrbitState.tier < 2 && maxDelta < 0.004) {
      snapEqpOrbitToTarget();
      drawEqpOrbitFrame();
      eqpOrbitState.rafId = 0;
      eqpOrbitState.lastMs = 0;
      return;
    }
    eqpOrbitState.rafId = requestAnimationFrame(loop);
  };
  eqpOrbitState.rafId = requestAnimationFrame(loop);
}

function setComposerPlusOpen(open) {
  if (!btnComposerPlus || !composerPlusPopover) return;
  const next = Boolean(open);
  btnComposerPlus.setAttribute("aria-expanded", String(next));
  composerPlusPopover.classList.toggle("open", next);
  composerPlusPopover.setAttribute("aria-hidden", String(!next));
  if (next) {
    setExecutionModeMenuOpen(false);
    setPlanPolicyMenuOpen(false);
    setEffortQuickOpen(false);
  }
}

btnComposerPlus?.addEventListener("click", (event) => {
  event.stopPropagation();
  const willOpen = btnComposerPlus.getAttribute("aria-expanded") !== "true";
  setComposerPlusOpen(willOpen);
});
$("#btn-worktree").onclick = async event => {
  const button = event.currentTarget;
  const project = projectForTask(currentTask());
  const id = activeTaskId;
  if (!project?.path) return showUiConfirm({ title:"需要 Git 项目", message:"先为当前任务选择项目文件夹。", showCancel:false, tone:"warning" });
  if (!await showUiConfirm({title:"新建独立工作区", tone:"warning", confirmText:"新建任务",
    message:"基于 " + project.path + " 的最新提交新建本地分支和任务。未提交修改不会复制。工作区保留在用户目录的 .codex/worktrees 下。"})) return;
  if (activeTaskId !== id || isSwitchingTask) return;
  button.disabled = true;
  try {
    const tree = await window.piAgent.createTaskWorktree(project.path);
    const child = findOrCreateProject(tree.path);
    child.name = project.name + " · " + tree.branch;
    if (activeTaskId === id && !isSwitchingTask) await createTask(child.id);
    else { await saveTaskIndex(); renderTaskList(); }
  } catch (err) { addError(err.message); }
  finally { button.disabled = false; }
};
composerPlusPopover?.addEventListener("click", (event) => {
  const item = event.target.closest(".plus-menu-item");
  if (!item) return;
  setComposerPlusOpen(false);
}, true);

function resolveEffortIntensityTier(level, idx, count) {
  if (level === "max" || level === "xhigh") return 4;
  if (level === "high") return 3;
  if (level === "medium") return 2;
  if (level === "low") return 1;
  if (level === "off" || level === "minimal") return 0;
  if (count <= 1) return 0;
  const ratio = idx / (count - 1);
  if (ratio >= 0.85) return 4;
  if (ratio >= 0.6) return 3;
  if (ratio >= 0.35) return 2;
  return ratio > 0 ? 1 : 0;
}

function renderQuickEffortPopover() {
  if (!effortQuickPopover) return;
  const levels = Array.isArray(quickEffortState.levels) ? quickEffortState.levels : [];
  const current = quickEffortState.level || levels[0] || "off";
  const supported = levels.length >= 2;
  if (eqpModelNameEl) eqpModelNameEl.textContent = $("#current-model-name")?.textContent || "—";
  if (eqpLevelTitle) {
    eqpLevelTitle.textContent = supported
      ? quickEffortLabel(current)
      : "标准";
  }
  eqpSliderWrap?.classList.toggle("hidden", !supported);
  eqpUnsupportedNote?.classList.toggle("hidden", supported);
  if (!supported || !eqpSlider || !eqpSliderFill || !eqpSliderThumb || !eqpSliderDots) {
    effortQuickPopover.dataset.effortLevel = supported ? current : "off";
    effortQuickPopover.dataset.effortTier = "0";
    eqpOrbitState.tier = 0;
    eqpOrbitState.level = "off";
    stopEqpOrbitAnimation();
    return;
  }

  const count = levels.length;
  const idx = Math.max(0, levels.indexOf(current));
  const tier = resolveEffortIntensityTier(current, idx, count);
  effortQuickPopover.dataset.effortLevel = current;
  effortQuickPopover.dataset.effortTier = String(tier);
  eqpSlider.dataset.effortTier = String(tier);
  eqpSlider.setAttribute("aria-valuemin", "0");
  eqpSlider.setAttribute("aria-valuemax", String(count - 1));
  eqpSlider.setAttribute("aria-valuenow", String(idx));
  eqpSlider.setAttribute("aria-valuetext", quickEffortLabel(current));

  if (eqpSliderDots.childElementCount !== count) {
    eqpSliderDots.replaceChildren(...levels.map(() => {
      const dot = document.createElement("span");
      dot.className = "eqp-slider-dot";
      return dot;
    }));
  }
  [...eqpSliderDots.children].forEach((dot, dotIdx) => {
    dot.classList.toggle("is-passed", dotIdx <= idx);
  });

  const ratio = count > 1 ? idx / (count - 1) : 1;
  const trackW = eqpSlider.clientWidth || 236;
  const pad = 16;
  const usable = Math.max(1, trackW - pad * 2);
  const centerX = pad + ratio * usable;
  eqpSliderThumb.style.left = `${Math.round(centerX - 13)}px`;
  eqpSliderFill.style.width = `${Math.round(Math.min(trackW, centerX + 16))}px`;

  eqpOrbitState.tier = tier;
  eqpOrbitState.level = current;
  eqpOrbitState.trackW = trackW;
  eqpOrbitState.targetCenterX = centerX;
  if (!eqpOrbitState.initialized) {
    snapEqpOrbitToTarget();
    drawEqpOrbitFrame();
  }
  syncEqpOrbitAnimation();
}

function setEffortQuickOpen(open) {
  if (!effortQuickPopover || !btnCurrentModel) return;
  const next = Boolean(open);
  if (next) {
    setComposerPlusOpen(false);
    setExecutionModeMenuOpen(false);
    setProviderQuotaOpen(false);
    eqpOrbitState.initialized = false;
    effortQuickPopover.classList.remove("hidden");
    effortQuickPopover.setAttribute("aria-hidden", "false");
    btnCurrentModel.setAttribute("aria-expanded", "true");
    effortQuickPopover.classList.add("open");
    renderQuickEffortPopover();
    void window.piAgent.getThinkingOptions?.().then((state) => {
      if (state) updateThinkingLevelControl(state);
    }).catch(() => {});
  } else {
    stopEqpOrbitAnimation();
    eqpOrbitState.initialized = false;
    effortQuickPopover.classList.remove("open");
    effortQuickPopover.setAttribute("aria-hidden", "true");
    btnCurrentModel.setAttribute("aria-expanded", "false");
    effortQuickPopover.classList.add("hidden");
  }
}

async function applyQuickEffortLevel(nextLevel) {
  if (!nextLevel || nextLevel === quickEffortState.level) return;
  if (modelSwitchInProgress || isCurrentTaskStreaming() || isSwitchingTask || stoppingTaskIds.has(activeTaskId)) return;
  quickEffortState = { ...quickEffortState, level: nextLevel };
  renderQuickEffortPopover();
  try {
    const res = await window.piAgent.setThinkingLevel(nextLevel);
    if (res?.ok === false) throw new Error(res.message || "切换推理强度失败");
    localStorage.setItem(THINKING_LEVEL_STORAGE_KEY, nextLevel);
    updateThinkingLevelControl(res || { thinkingLevel: nextLevel, availableThinkingLevels: quickEffortState.levels });
  } catch (error) {
    addError(`切换推理强度失败：${error?.message ?? error}`);
  }
}

function indexFromSliderClientX(clientX) {
  const levels = quickEffortState.levels || [];
  if (levels.length < 2 || !eqpSlider) return 0;
  const rect = eqpSlider.getBoundingClientRect();
  const pad = 16;
  const usable = Math.max(1, rect.width - pad * 2);
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left - pad) / usable));
  return Math.round(ratio * (levels.length - 1));
}

eqpSlider?.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const levels = quickEffortState.levels || [];
  if (levels.length < 2) return;
  quickEffortDragging = true;
  eqpSlider.classList.add("is-dragging");
  eqpSlider.setPointerCapture?.(event.pointerId);
  const idx = indexFromSliderClientX(event.clientX);
  quickEffortPendingLevel = levels[idx];
  quickEffortState = { ...quickEffortState, level: quickEffortPendingLevel };
  renderQuickEffortPopover();
});
eqpSlider?.addEventListener("pointermove", (event) => {
  if (!quickEffortDragging) return;
  const levels = quickEffortState.levels || [];
  if (levels.length < 2) return;
  const idx = indexFromSliderClientX(event.clientX);
  if (levels[idx] !== quickEffortPendingLevel) {
    quickEffortPendingLevel = levels[idx];
    quickEffortState = { ...quickEffortState, level: quickEffortPendingLevel };
    renderQuickEffortPopover();
  }
});
const finishQuickEffortDrag = () => {
  if (!quickEffortDragging) return;
  quickEffortDragging = false;
  eqpSlider?.classList.remove("is-dragging");
  const target = quickEffortPendingLevel;
  quickEffortPendingLevel = null;
  if (target) {
    // 强制提交选中档位
    const prev = quickEffortState.level;
    quickEffortState = { ...quickEffortState, level: "" };
    void applyQuickEffortLevel(target || prev);
  }
};
eqpSlider?.addEventListener("pointerup", finishQuickEffortDrag);
eqpSlider?.addEventListener("pointercancel", finishQuickEffortDrag);
eqpSlider?.addEventListener("keydown", (event) => {
  const levels = quickEffortState.levels || [];
  if (levels.length < 2) return;
  const idx = Math.max(0, levels.indexOf(quickEffortState.level));
  if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
    event.preventDefault();
    void applyQuickEffortLevel(levels[Math.max(0, idx - 1)]);
  } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
    event.preventDefault();
    void applyQuickEffortLevel(levels[Math.min(levels.length - 1, idx + 1)]);
  }
});

eqpOpenPickerBtn?.addEventListener("click", () => {
  setEffortQuickOpen(false);
  void openModelPicker();
});

eqpResetBtn?.addEventListener("click", () => {
  const levels = quickEffortState.levels || [];
  const preferred = levels.includes("medium")
    ? "medium"
    : levels.includes("high")
      ? "high"
      : levels[Math.floor(levels.length / 2)];
  if (preferred && preferred !== quickEffortState.level) {
    void applyQuickEffortLevel(preferred);
  } else {
    void window.piAgent.getThinkingOptions?.().then((state) => {
      if (state) updateThinkingLevelControl(state);
    }).catch(() => {});
  }
});

btnCurrentModel.addEventListener("click", (event) => {
  event.stopPropagation();
  const isOpen = effortQuickPopover?.classList.contains("open");
  if (isOpen) {
    setEffortQuickOpen(false);
    return;
  }
  if ((quickEffortState.levels?.length ?? 0) >= 2) {
    setEffortQuickOpen(true);
  } else {
    void openModelPicker();
  }
});

$("#btn-provider-quota").addEventListener("click", (event) => {
  setProviderQuotaOpen(event.currentTarget.getAttribute("aria-expanded") !== "true");
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest("#provider-quota")) setProviderQuotaOpen(false);
  if (!event.target.closest("#composer-plus-wrap")) setComposerPlusOpen(false);
  if (!event.target.closest("#model-quick-wrap")) setEffortQuickOpen(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  // 顶层阻断型确认弹窗优先响应 Esc，避免误关底层弹窗或编辑表单
  if (uiConfirmOverlay && !uiConfirmOverlay.classList.contains("hidden")) {
    e.preventDefault();
    e.stopImmediatePropagation();
    closeUiConfirm(false);
    return;
  }
  if (pluginDetailOverlay && !pluginDetailOverlay.classList.contains("hidden")) {
    e.preventDefault();
    e.stopImmediatePropagation();
    closePluginDetailModal();
    return;
  }
  if (composerPlusPopover?.classList.contains("open")) {
    e.preventDefault();
    e.stopImmediatePropagation();
    setComposerPlusOpen(false);
    btnComposerPlus?.focus();
    return;
  }
  if (effortQuickPopover?.classList.contains("open")) {
    e.preventDefault();
    e.stopImmediatePropagation();
    setEffortQuickOpen(false);
    btnCurrentModel?.focus();
    return;
  }
  if (!modelPicker.classList.contains("hidden")) {
    e.preventDefault();
    e.stopImmediatePropagation();
    closeModelPicker();
    return;
  }
  if ($("#btn-provider-quota").getAttribute("aria-expanded") === "true") {
    e.preventDefault();
    e.stopImmediatePropagation();
    setProviderQuotaOpen(false);
    $("#btn-provider-quota").focus();
  }
});

function updateThinkingLevelControl(state) {
  picker.updateThinking(state);
  if (!state) return;
  const nextLabels = state.thinkingLevelLabels && typeof state.thinkingLevelLabels === "object"
    ? { ...THINKING_LEVEL_LABELS, ...state.thinkingLevelLabels }
    : (quickEffortState.labels || { ...THINKING_LEVEL_LABELS });
  const available = Array.isArray(state.availableThinkingLevels)
    ? [...new Set(state.availableThinkingLevels)].filter((name) => Object.hasOwn(nextLabels, name))
    : quickEffortState.levels;
  const nextLevel = state.thinkingLevel || quickEffortState.level || available[0] || "off";
  quickEffortState = {
    level: available.includes(nextLevel) ? nextLevel : (available[0] || nextLevel),
    levels: available,
    labels: nextLabels,
  };
  renderQuickEffortPopover();
}

function openModelPicker() {
  setProviderQuotaOpen(false);
  return picker.open();
}
function closeModelPicker() {
  picker.close();
}

function renderModelPicker() {
  return picker.refresh();
}

window.piAgent.onModelContextChanged?.(event => {
  if (!event?.providerId) return;
  directory.updateProvider(event);
  if (!modelPicker.classList.contains('hidden')) void renderModelPicker();
  if (currentModelRef?.startsWith(`${event.providerId}/`)) {
    const ref = currentModelRef;
    const task = activeTaskId;
    window.piAgent.getState(task).then(state => {
      if (task === activeTaskId && ref === currentModelRef && state?.modelRef === ref) renderContextUsage(state.contextUsage);
    }).catch(() => {});
  }
});

// ── 初始化 v2.1.0 Bot 工作台、团队协作面板与产物右键安全区菜单 ──
botStudio = initBotStudio({
  makeReplyRenderer,
  replyMedia,
  getAvailableModels: () => {
    const items = [];
    const seen = new Set();
    try {
      const configured = allProviderCatalog().filter((p) => isProviderEnabled(p.id) && isProviderConfigured(p.id));
      for (const provider of configured) {
        const models = Array.isArray(provider.models) ? provider.models : [];
        for (const m of models) {
          const modelId = typeof m === "string" ? m : String(m?.id ?? "").trim();
          if (!modelId || !isModelVisible(provider.id, modelId)) continue;
          const ref = `${provider.id}/${modelId}`;
          if (seen.has(ref)) continue;
          seen.add(ref);
          const label = getModelDisplayName(provider.id, modelId) || modelId;
          items.push({ ref, label: `${label} (${provider.name || provider.id})` });
        }
      }
    } catch {}
    return items;
  },
  getModelDisplayName: (ref) => getModelDisplayNameByRef(ref),
  getCurrentModelLabel: () => $("#current-model-name")?.textContent?.trim() || getModelDisplayNameByRef(currentModelRef) || "当前主模型",
  getProjects: () => projects.map((p) => ({ id: p.id, name: p.name, path: p.path })),
  resolveProjectPathByName: (name) => projects.find((p) => p.name === name)?.path || null,
  getCurrentCwd: () => projectForTask(currentTask())?.path || null,
  getIntegrations: () => ({
    mcp: (integrationState.mcpServers ?? []).filter((server) => server.enabled),
    skills: Array.isArray(integrationState?.skills) ? integrationState.skills : [],
  }),
  showUiConfirm: (opts) => showUiConfirm(opts),
  setWorkspaceView: (view) => setWorkspaceView(view),
  onTeamCollabChange: () => syncSettingsTeamCollabToggle(),
  onMiniReviewPrefChange: () => syncSettingsMiniReviewToggle(),
  onBotsLoaded: () => {
    syncSettingsTeamCollabToggle();
    syncSettingsMiniReviewToggle();
    chatEl.querySelectorAll(".tool-card.tool-bot").forEach((card) => {
      const toolArgs = card._toolArgs;
      if (!toolArgs) return;
      const pres = getToolPresentation("invoke_bot", toolArgs);
      const status = card.dataset.status || "done";
      const iconEl = card.querySelector(".tool-icon");
      const actEl = card.querySelector(".tool-action");
      const sumEl = card.querySelector(".tool-summary");
      if (iconEl) iconEl.innerHTML = pres.icon;
      if (actEl) {
        actEl.textContent = status === "running"
          ? pres.running
          : status === "blocked" ? `${pres.label}已阻止` : status === "error" ? `${pres.label}失败` : pres.done;
      }
      if (sumEl) {
        const s = getToolSummary("invoke_bot", toolArgs);
        sumEl.textContent = s;
        sumEl.hidden = !s;
      }
    });
  },
});

