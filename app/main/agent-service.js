import { recordBotUsage } from "./token-usage.js";
import { marketPaths } from './plugin-store.js';
import { createPurgeTool, purgeExtension } from './purge-tool.js';
import { installTurnControls } from "./turn-controls.js";
/**
 * AgentService —— pi SDK 在主进程的封装层
 * 职责：
 *  1. 创建/管理 pi Agent 会话（createAgentSession）
 *  2. 订阅 pi 事件流，通过回调推送给主进程（再由 IPC 广播到渲染进程）
 *  3. 暴露 prompt / abort / continue / 模型切换等控制接口
 *  4. 预留 beforeToolCall 审批钩子（当前 demo 自动放行，可扩展为弹窗确认）
 *
 * 说明：所有 API Key / OAuth token 都只存在于主进程，渲染进程永远接触不到。
 */
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { app, safeStorage, shell } from "electron";
import { createTavilyWebSearchTool } from "./tavily-web-search.js";
import { createSearxngSearchTool, chooseWebSearchTools } from "./searxng-search-tool.js";
import { createMermaidDiagramTool } from "./mermaid-diagram.js";
import { IntegrationService, createSkillTools } from "./integration-service.js";
import { McpRuntime } from "./mcp-runtime.js";
import { createBrowserAutomationTools } from "./browser-automation-tools.js";
import { createCuaTools, CUA_READ_ONLY_TOOL_NAMES, isCuaTool } from "./cua-tools.js";
import { createSshTools, createSshContextPrompt, SSH_READ_ONLY_TOOL_NAMES, SSH_TOOL_NAMES, SSH_INTENT_PATTERN } from "./ssh-tools.js";
import { createPlanTools, createStructuredPlan, isPlanTool } from "./plan-tools.js";
import { BotService } from "./bot-service.js";
import { BOT_INVOKE_TOOL_NAME, createBotCollaborationConstraint, createBotTools, isBotTool } from "./bot-tools.js";
import { PLAN_POLICIES, classifyPlanIntent, createDraftPlanItems, isPlanOnlyIntent } from "./plan-policy.js";
import { TaskRuntime, TaskScheduler } from "./task-runtime.js";
import { PromptQueue } from "./prompt-queue.js";
import { AuthStorage, PI_MODEL_DATA_DIR } from "./pi-sdk-adapter.js";
import { COMPACTION_GUIDANCE, installRequestContext, loadProjectReference } from "./request-context.js";
import { DESKTOP_RESPONSE_STYLE_SYSTEM_PROMPT, removeLegacyStyle } from './reply-style.js';
import { beginIntentTurn, boundSdkRetries, guardContinuation, guardIntent, guardToolLoop, lastUserText, recoveryState, reserveInvocation } from "./request-recovery.js";
import { DEFAULT_FIRST_EVENT_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS, validateStreamTimeouts, wrapStreamWithWatchdog } from "./stream-watchdog.js";
import { OpenAICodexQuota } from "./provider-quota.js";
import { detectLocalModelRuntimes } from "./local-model-service.js";
import { CUSTOM_PROVIDER_APIS, resolveCustomBaseUrl } from "./model-directory.js";
import { ModelDiscovery } from "./model-discovery.js";
import {
  catalogModels, FALLBACK_CONTEXT_WINDOW, normalizeCustomModels, piProviderConfig,
  publicCustomProvider, publishCatalog, sdkIndex, syncSessionModel,
} from "./model-capacity.js";
import {
  getEffectiveThinkingLevels,
  getThinkingLevelLabelsForModel,
  normalizeThinkingLevel,
} from "./thinking-profiles.js";
import { ConnectionWarmer } from "./connection-warmer.js";
import {
  ACTIVATE_AUTOMATION_TOOLS_NAME,
  createActivateAutomationToolsTool,
  detectAutomationToolNeeds,
} from "./automation-tool-router.js";
import { resolveProjectFileReference } from "./project-file-resolver.js";
import { canOpenReplyFile } from '../renderer/reply-files.js';
import { extractSessionEvents, historyFromMessages, historyFromSessionEvents } from "./session-history.js";
import {
  buildActiveToolNames,
  estimateToolSchemaBytes,
  getSoftContextBudget,
  normalizeExecutionScope,
  shouldScheduleSoftCompaction,
  sortToolsByName,
} from "./prompt-optimization.js";
import {
  isModelVisible,
  normalizeModelVisibility,
  removeProviderVisibility,
  retainProviderModelVisibility,
  setStoredModelVisibility,
} from "./model-visibility.js";
import {
  getBuiltinModelMultimodalOverride,
  registerBuiltinModelOverrides,
} from "./builtin-model-overrides.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";

const IMAGE_MIME_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
]);
const TEXT_FILE_EXTENSIONS = new Set([
  ".txt", ".md", ".mdx", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".env", ".csv", ".tsv",
  ".js", ".cjs", ".mjs", ".ts", ".tsx", ".jsx", ".html", ".css", ".scss", ".less", ".vue",
  ".py", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".go", ".rs", ".php", ".rb", ".swift", ".kt",
  ".sql", ".xml", ".sh", ".bat", ".ps1", ".log", ".properties", ".cfg",
]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 1024 * 1024;
const TAVILY_SETTINGS_FILE = "tavily-search.json";
const CUSTOM_PROVIDERS_FILE = "custom-providers.json";
const MODEL_MULTIMODAL_FILE = "model-multimodal.json";
const MODEL_VISIBILITY_FILE = "model-visibility.json";
const MERMAID_DIAGRAM_SETTINGS_FILE = "mermaid-diagram.json";
const CUA_SETTINGS_FILE = "cua-settings.json";
const CUA_SYSTEM_PROMPT = [
  "<apple-pi-cua>",
  "你具备高速原生 Windows 桌面操控（CUA）工具：窗口管理（cua_list_windows、cua_focus_window）、UI 控件直操（cua_ui_tree、cua_ui_act）、批量流水线（cua_batch）以及视觉坐标操作（cua_screenshot、cua_click、cua_move、cua_drag、cua_scroll、cua_type、cua_hotkey、cua_wait）。",
  "仅当用户明确要求操控桌面应用或系统窗口时调用 cua_* 工具；纯文件读写、终端命令或网页任务优先使用对应专用工具（网页一律优先调用后台无抢鼠无抢焦的 browser_* CDP 内置浏览器工具，禁止用 cua_* 操控网页）。",
  "极速操作准则（大幅提速、避免多余轮次）：",
  "1. 切/唤起软件：优先用 cua_focus_window（支持中文名如“微信”、进程名如“Weixin”或 hwnd，能直接还原最小化与托盘常驻窗口；严禁用 bash 重新运行 Weixin.exe 以免多开登录界面，也勿盲点底部会放大位移的程序坞图标）。",
  "2. 免截屏直操优先：窗口切至前台后，优先用 cua_ui_tree 读取控件树或直接用 cua_ui_act 按控件名点击/输入（50ms 级、零坐标误差）；仅当软件自绘控件缺少无障碍名称或需要视觉核对时，再调用 cua_screenshot。",
  "3. 批量合并：凡是连续确定的多步操作（例如：聚焦窗口 → 点击输入框 → 输入文字并回车 / 点击发送），尽量合并为一次 cua_batch 调用（可附 captureAfter='ui_tree' 或 'screenshot' 一次验收），不要拆成每步一次截屏+一次点击。",
  "4. 防误输入：调用 cua_type 前确保目标软件已处于前台（焦点仍在苹果Pi自身窗口时会自动拦截）。每次操控前用 1 句简短中文告知用户操作目的。",
  "</apple-pi-cua>",
].join("\n");
const EXECUTION_MODE_SETTINGS_FILE = "execution-mode.json";
const PLAN_POLICY_SETTINGS_FILE = "plan-policy.json";
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const EXECUTION_MODES = new Set(["read-only", "ask", "auto"]);
const LEGACY_PLAN_EXECUTION_MODE = "plan";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "list", "ls", "glob", "web_search", "tavily_search", "searxng_search", "create_mermaid_diagram", "browser_inspect", "browser_screenshot", ACTIVATE_AUTOMATION_TOOLS_NAME, ...CUA_READ_ONLY_TOOL_NAMES, ...SSH_READ_ONLY_TOOL_NAMES]);
const WRITE_OR_EXECUTE_TOOL_PATTERN = /(^|[_:-])(write|edit|patch|delete|remove|move|rename|mkdir|exec|bash|shell|terminal|command|install|git|run)([_:-]|$)/i;
const SOFT_COMPACTION_IDLE_MS = 1_200;
const DEFAULT_BASH_TIMEOUT_SEC = 120;
const SUB_BOT_TIMEOUT_MS = 180_000;
const MERMAID_REQUEST_PATTERN = /流程图|架构图|时序图|状态图|关系图|实体关系图|ER\s*图|甘特图|思维导图|用例图|flowchart|architecture\s*diagram|sequence\s*diagram|state\s*diagram|relationship\s*diagram|use\s*case|gantt|mind\s*map/i;
const MERMAID_PROMPT_SUFFIX = "\n\n<pi-mermaid-tool-requirement>这是图表请求。你必须先调用 create_mermaid_diagram 生成图表，不要直接输出 Mermaid 代码块。请选择正确的 diagramType，并提交完整、可渲染的 Mermaid 代码。</pi-mermaid-tool-requirement>";
const MERMAID_CODE_SUFFIX = "\n\n<pi-mermaid-code-requirement>这是图表请求。Mermaid 图表绘制当前已关闭。不要调用 create_mermaid_diagram；请仅输出一个完整的 ```mermaid 代码块，不要将其渲染为图片。</pi-mermaid-code-requirement>";

function createPlanConstraint(plan, intent) {
  const planOnly = isPlanOnlyIntent(intent);
  return [
    "\n\n<apple-pi-plan-required>",
    "当前任务必须维护结构化计划。宿主已先创建草稿计划，计划 ID：" + plan.id + "。",
    "在调用任何修改文件、执行命令、安装依赖、发布部署或其他实现工具前，先调用 plan_replan，并使用该计划 ID 将草稿替换为 2 到 8 项面向当前任务、可独立验证的步骤。",
    "细化后，开始每个步骤前调用 plan_update action=start；验证完成后调用 action=complete 并提供证据；阻塞或跳过时写明原因。",
    planOnly
      ? "用户本轮只要求计划或方案：请细化计划并说明结果，不要修改文件、执行命令、安装依赖、发布或部署。"
      : "完成计划细化后，是否执行后续变更必须遵守当前执行权限。计划只通过计划工具维护，最终答复可使用 Markdown 总结结果。",
    "</apple-pi-plan-required>",
  ].join("\n");
}

function createSelectedSkillsConstraint(skillIds) {
  if (!Array.isArray(skillIds) || skillIds.length === 0) return "";
  return [
    "\n\n<apple-pi-selected-skills>",
    "用户已为本轮选择 Skill。仅可通过 use_skill 加载以下已选 Skill；任务匹配时应在执行前先读取其说明：",
    skillIds.join(", "),
    "</apple-pi-selected-skills>",
  ].join("\n");
}

function escapeFileName(value) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function requiresMermaidDiagram(text) {
  return MERMAID_REQUEST_PATTERN.test(String(text ?? ""));
}

function stripPromptSuffixes(text) {
  return removeLegacyStyle(String(text ?? ""))
    .replace(MERMAID_PROMPT_SUFFIX, "")
    .replace(MERMAID_CODE_SUFFIX, "")
    .replace(/\n*<apple-pi-selected-skills>[\s\S]*?<\/apple-pi-selected-skills>/g, "")
    .replace(/\n*<apple-pi-plan-required>[\s\S]*?<\/apple-pi-plan-required>/g, "")
    .replace(/\n*<apple-pi-cua-active>[\s\S]*?<\/apple-pi-cua-active>/g, "")
    .replace(/\n*<team_collaboration_mode>[\s\S]*?<\/team_collaboration_mode>/g, "");
}

export class AgentService {
  /** @param {(channel: string, payload: unknown) => void} sendToRenderer */
  constructor(sendToRenderer, runBrowserAutomation, opts = {}) {
    this.sendToRenderer = sendToRenderer;
    /** @type {Map<string, TaskRuntime>} taskId → 独立运行单元 */
    this.runtimes = new Map();
    this.activeTaskId = null;
    this.sessionCreations = new Map();
    this.sessionOwners = new WeakMap();
    this.activationSequence = 0;
    this.disposing = false;
    this.limitPath = path.join(app.getPath("userData"), "task-concurrency.json");
    this.streamTimeoutPath = path.join(app.getPath("userData"), "stream-timeouts.json");
    this.streamTimeouts = {
      firstEventSec: DEFAULT_FIRST_EVENT_TIMEOUT_MS / 1000,
      idleSec: DEFAULT_IDLE_TIMEOUT_MS / 1000,
    };
    try {
      this.streamTimeouts = validateStreamTimeouts(JSON.parse(fsSync.readFileSync(this.streamTimeoutPath, "utf8")));
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("无法读取模型超时设置，使用默认值");
    }
    this.scheduler = new TaskScheduler();
    try {
      const { maxRunning } = JSON.parse(fsSync.readFileSync(this.limitPath, "utf8"));
      if (Number.isInteger(maxRunning) && maxRunning >= 1 && maxRunning <= 5) this.scheduler.setMaxRunning(maxRunning);
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("无法读取并行任务数，使用默认值");
    }
    this.promptQueue = new PromptQueue(this);
    this.projectMemory = null;
    this.modelRuntime = null;
    this._initPromise = null;
    this.bundledModelCapabilities = new Map();
    this.authStorage = AuthStorage.create(); // 默认 auth.json 路径
    this.providerQuota = new OpenAICodexQuota(() => {
      if (this.session?.model?.provider === "openai-codex") {
        try { this.sendToRenderer("agent:state", this._snapshotState()); } catch { /* Optional telemetry must not interrupt the agent. */ }
      }
    });
    this.currentModelRef = null; // "provider/model"
    this.currentThinkingLevel = null;
    this.customProviders = null;
    this.modelVisibility = null;
    this.integrations = new IntegrationService();
    this.mcpRuntime = new McpRuntime();
    this._tavilyTool = null;
    this._mermaidDiagramTool = null;
    this.mermaidDiagramEnabled = null;
    this.mcpToolGroup = null;
    this.modelMultimodalOverrides = null;
    this.modelDiscovery = new ModelDiscovery(this, app.getPath("userData"));
    this._runSequence = 0;
    this.executionMode = "ask";
    this.executionModeLoad = null;
    this.planPolicy = "smart";
    this.planPolicyLoad = null;
    this.pendingApprovals = new Map();
    // OAuth 登录是一个需要浏览器跳转、回调和可选手动粘贴的短生命周期流程。
    // 只允许同时进行一个，避免两个授权窗口争抢同一个 localhost 回调端口。
    this.openAICodexLogin = null;
    this.runBrowserAutomation = runBrowserAutomation;
    this.browserOwner = null;
    this.cuaService = opts?.cuaService || null;
    this.cuaOverlay = opts?.cuaOverlay || null;
    this.sshService = opts?.sshService || null;
    this.cuaSettings = null;
    this.cuaOwner = null;
    this.sessionRoot = path.join(app.getPath("userData"), "sessions");
    this.sessionTrashRoot = path.join(app.getPath("userData"), "session-trash");
    this.botService = opts?.botService || new BotService({ dataDir: app.getPath("userData") });
    this.purgeService = opts.purgeService;
    this.searxngService = opts.searxngService || null;
    this._searxngTool = null;
    this.activeBotRuns = new Map();
    this.connectionWarmer = opts?.connectionWarmer || new ConnectionWarmer();
    this.lazyAutomationTools = opts?.lazyAutomationTools === true;
    this._codexQuotaLastRefreshAt = 0;
    this.idleRuntimeMax = Number.isInteger(opts?.idleRuntimeMax) ? Math.max(0, opts.idleRuntimeMax) : 4;
    this.idleRuntimeTtlMs = Number.isFinite(opts?.idleRuntimeTtlMs) ? Math.max(0, opts.idleRuntimeTtlMs) : 5 * 60 * 1000;
    this._idleEvictTimer = setInterval(() => {
      void this.evictIdleRuntimes();
    }, 120_000);
    this._idleEvictTimer.unref?.();
  }

  /** 回收空闲且超出 LRU 上限或 TTL 的历史任务运行时，释放主进程 V8 内存。 */
  evictIdleRuntimes({ now = Date.now(), includeTtl = true } = {}) {
    const protectedIds = new Set();
    if (this.activeTaskId) protectedIds.add(this.activeTaskId);
    for (const pending of this.pendingApprovals.values()) {
      if (pending?.taskId) protectedIds.add(pending.taskId);
    }
    const candidates = [];
    for (const runtime of this.runtimes.values()) {
      if (!runtime || protectedIds.has(runtime.taskId)) continue;
      if (runtime.isBusy() || runtime.manualCompaction || runtime.disposal) continue;
      if (this.sessionCreations.has(runtime.taskId)) continue;
      candidates.push(runtime);
    }
    candidates.sort((a, b) => (a.lastActiveAt || a.createdAt || 0) - (b.lastActiveAt || b.createdAt || 0));
    const toEvict = [];
    const remaining = [];
    for (const runtime of candidates) {
      const last = runtime.lastActiveAt || runtime.createdAt || 0;
      if (includeTtl && this.idleRuntimeTtlMs > 0 && now - last >= this.idleRuntimeTtlMs) {
        toEvict.push(runtime);
      } else {
        remaining.push(runtime);
      }
    }
    const overflow = remaining.length - this.idleRuntimeMax;
    if (overflow > 0) {
      toEvict.push(...remaining.slice(0, overflow));
    }
    for (const runtime of toEvict) {
      void this._disposeRuntime(runtime).catch(() => {});
    }
    return toEvict.map((runtime) => runtime.taskId);
  }

  /** 对当前活跃模型所在厂商 origin 发起轻量 TLS/Keep-Alive 预热（静默无副作用） */
  prewarmActiveModelConnection(opts = {}) {
    let model = this.session?.model ?? null;
    if (!model && this.currentModelRef && this.modelRuntime) {
      const [provider, modelId] = this._parseModelRef(this.currentModelRef);
      if (provider && modelId) model = this.modelRuntime.getModel(provider, modelId);
    }
    if (!model) return Promise.resolve({ ok: false, skipped: true, reason: "no_model", origin: null, elapsedMs: 0 });
    return this.connectionWarmer.warm(model, opts);
  }

  /** 解析任务 ID：优先显式 taskId，其次当前活跃任务。 */
  _resolveTaskId(taskId) {
    if (taskId == null) return this.activeTaskId;
    return typeof taskId === "string" ? taskId.trim() || null : null;
  }

  /** @returns {TaskRuntime|null} */
  getRuntime(taskId) {
    const id = this._resolveTaskId(taskId);
    return id ? this.runtimes.get(id) ?? null : null;
  }

  getActiveRuntime() {
    return this.activeTaskId ? this.runtimes.get(this.activeTaskId) ?? null : null;
  }

  get session() { return this.getActiveRuntime()?.session ?? null; }
  get currentCwd() { return this.getActiveRuntime()?.cwd ?? null; }

  _activateRuntime(runtime, activation) {
    if (activation !== this.activationSequence) return;
    this.activeTaskId = runtime.taskId;
    runtime.touch();
    this.sendToRenderer("agent:state", this._snapshotState(runtime.taskId));
    void this.evictIdleRuntimes({ includeTtl: false });
  }

  _createRuntime(taskId, cwd, sessionFile = null) {
    const runtime = new TaskRuntime(taskId, { cwd, sessionFile });
    this.runtimes.set(taskId, runtime);
    return runtime;
  }

  async _disposeRuntime(runtime) {
    if (!runtime || this.runtimes.get(runtime.taskId) !== runtime) return;
    if (runtime.disposal) return runtime.disposal;
    runtime.disposal = (async () => {
      await this.abort(runtime.taskId).catch(() => undefined);
      await this._cancelSoftCompactionForPrompt(runtime);
      if (runtime.manualCompaction) {
        runtime.session?.abortCompaction?.();
        await runtime.manualCompaction.catch(() => undefined);
      }
      try { runtime.unsubscribe?.(); } catch { /* Already detached. */ }
      try { runtime.session?.dispose?.(); } catch (error) {
        console.warn("Unable to dispose task session:", error?.message ?? error);
      }
      this._releaseMcpGroup(runtime.mcpGroup);
      runtime.unsubscribe = null;
      runtime.session = null;
      this.scheduler.release(runtime.taskId);
      this.runtimes.delete(runtime.taskId);
      if (this.activeTaskId === runtime.taskId) this.activeTaskId = null;
    })();
    return runtime.disposal;
  }

  _stampEvent(event, taskId, sessionFile) {
    if (!event || typeof event !== "object") return event;
    return { ...event, taskId, sessionFile: sessionFile ?? null };
  }

  _sendEvent(event, runtime) {
    const taskId = runtime?.taskId ?? null;
    const sessionFile = runtime?.session?.sessionFile ?? runtime?.sessionFile ?? null;
    this.sendToRenderer("agent:event", this._stampEvent(event, taskId, sessionFile));
    if (["turn_end", "agent_end", "session_compact", "session_compaction"].includes(event?.type)) {
      this.sendToRenderer("agent:state", this._snapshotState(taskId));
    }
  }

  _isManagedSessionFile(sessionFile) {
    if (typeof sessionFile !== "string" || !sessionFile.trim()) return false;
    const root = path.resolve(this.sessionRoot);
    const target = path.resolve(sessionFile);
    const relative = path.relative(root, target);
    return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative) && path.extname(target).toLowerCase() === ".jsonl";
  }

  async _cloneLegacySessionFile(sessionFile) {
    const source = path.resolve(sessionFile);
    if (this._isManagedSessionFile(source)) return source;
    const raw = await fs.readFile(source, "utf8");
    const firstLineEnd = raw.indexOf("\n");
    const headerText = (firstLineEnd < 0 ? raw : raw.slice(0, firstLineEnd)).trim();
    const header = JSON.parse(headerText);
    if (header?.type !== "session") throw new Error("无法迁移无效的历史会话文件");
    delete header.parentSession;
    await fs.mkdir(this.sessionRoot, { recursive: true });
    const target = path.join(this.sessionRoot, `legacy-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.jsonl`);
    const remainder = firstLineEnd < 0 ? "" : raw.slice(firstLineEnd + 1);
    await fs.writeFile(target, `${JSON.stringify(header)}\n${remainder}`, "utf8");
    return target;
  }

  _getExecutionModePath() {
    return path.join(app.getPath("userData"), EXECUTION_MODE_SETTINGS_FILE);
  }

  _getPlanPolicyPath() {
    return path.join(app.getPath("userData"), PLAN_POLICY_SETTINGS_FILE);
  }

  async _ensureExecutionMode() {
    return this.executionModeLoad ??= this._loadExecutionMode();
  }

  async _loadExecutionMode() {
    try {
      const saved = JSON.parse(await fs.readFile(this._getExecutionModePath(), "utf8"));
      if (saved?.mode === LEGACY_PLAN_EXECUTION_MODE) {
        // The former plan-only mode is now part of automatic execution.
        this.executionMode = "auto";
        await fs.writeFile(this._getExecutionModePath(), JSON.stringify({ ...saved, mode: "auto" }, null, 2), "utf8");
      } else if (EXECUTION_MODES.has(saved?.mode)) {
        this.executionMode = saved.mode;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") console.warn("Unable to load execution mode:", error);
    }
  }

  setStreamTimeouts(value) {
    const settings = validateStreamTimeouts(value);
    const temp = this.streamTimeoutPath + "." + randomUUID() + ".tmp";
    try {
      fsSync.writeFileSync(temp, JSON.stringify(settings), { flag:"wx" });
      fsSync.renameSync(temp, this.streamTimeoutPath);
    } catch (error) {
      try { fsSync.unlinkSync(temp); } catch {}
      throw error;
    }
    this.streamTimeouts = settings;
    return settings;
  }

  setMaxRunning(maxRunning) {
    if (!Number.isInteger(maxRunning) || maxRunning < 1 || maxRunning > 5) throw new Error("并行任务数必须是 1 到 5 的整数");
    const temp = this.limitPath + ".tmp";
    fsSync.writeFileSync(temp, JSON.stringify({ maxRunning }));
    fsSync.renameSync(temp, this.limitPath);
    this.scheduler.setMaxRunning(maxRunning);
    this.promptQueue.drain();
    return maxRunning;
  }

  async getExecutionMode() {
    await this._ensureExecutionMode();
    return { mode: this.executionMode };
  }

  async setExecutionMode(mode) {
    await this._ensureExecutionMode();
    if (!EXECUTION_MODES.has(mode)) throw new Error("不支持的执行权限模式");
    this.executionMode = mode;
    this.promptQueue.drain();
    await fs.writeFile(this._getExecutionModePath(), JSON.stringify({ mode }, null, 2), "utf8");
    this.sendToRenderer("agent:state", this._snapshotState());
    return this.getExecutionMode();
  }

  async _ensurePlanPolicy() {
    return this.planPolicyLoad ??= this._loadPlanPolicy();
  }

  async _loadPlanPolicy() {
    try {
      const saved = JSON.parse(await fs.readFile(this._getPlanPolicyPath(), "utf8"));
      if (PLAN_POLICIES.has(saved?.policy)) this.planPolicy = saved.policy;
    } catch (error) {
      if (error?.code !== "ENOENT") console.warn("Unable to load plan policy:", error);
    }
  }

  async getPlanPolicy() {
    await this._ensurePlanPolicy();
    return { policy: this.planPolicy };
  }

  async setPlanPolicy(policy) {
    await this._ensurePlanPolicy();
    if (!PLAN_POLICIES.has(policy)) throw new Error("不支持的计划策略");
    this.planPolicy = policy;
    await fs.writeFile(this._getPlanPolicyPath(), JSON.stringify({ policy }, null, 2), "utf8");
    this.sendToRenderer("agent:state", this._snapshotState());
    return this.getPlanPolicy();
  }

  _isReadOnlyTool(name) {
    const normalized = String(name ?? "").toLowerCase();
    if (READ_ONLY_TOOLS.has(normalized)) return true;
    return /^(read|list|search|web_search|tavily|glob|grep|find)/i.test(normalized) && !WRITE_OR_EXECUTE_TOOL_PATTERN.test(normalized);
  }

  _handlePlanGate(context, runtime) {
    const gate = runtime.planGate;
    if (!gate) return undefined;
    const name = String(context?.toolCall?.name ?? "tool");
    if (isPlanTool(name) || isBotTool(name) || this._isReadOnlyTool(name)) return undefined;
    if (gate.planOnly) {
      return { block: true, reason: "用户本轮只要求生成计划或方案，不能执行修改、命令、安装、发布等操作。" };
    }
    if (!gate.refined) {
      return { block: true, reason: `请先使用 plan_replan 细化计划 ${gate.planId}，然后再执行实现操作。` };
    }
    // 可信进度：细化后首次进入实现前要求先 start 标明进度；启动后不再因跨步骤或工具试错反复拦截。
    if (!gate.started && !gate.startedOnce) {
      return {
        block: true,
        reason: `计划 ${gate.planId} 已细化。开始实现前请先调用 plan_update action=start，标明当前步骤，再执行修改类工具。`,
      };
    }
    return undefined;
  }

  _emitPlanUpdate(update, runtime) {
    this.sendToRenderer("agent:planUpdate", {
      ...update,
      taskId: runtime.taskId,
      sessionFile: runtime.session?.sessionFile ?? runtime.sessionFile,
    });
  }

  _beginPlanGate(intent, runtime) {
    const plan = createStructuredPlan(createDraftPlanItems(), { status: "draft" });
    plan.intent = isPlanOnlyIntent(intent) ? "plan_only" : "execution";
    const gate = {
      planId: plan.id,
      refined: false,
      started: false,
      startedOnce: false,
      planOnly: plan.intent === "plan_only",
      activeItemId: null,
    };
    runtime.planGate = gate;
    this._emitPlanUpdate({ action: "create", plan, source: "host", updatedAt: plan.updatedAt }, runtime);
    return { gate, plan };
  }

  _recordPlanTransition(update, runtime) {
    const gate = runtime.planGate;
    if (!gate || !update) return;
    if (update.action === "create" && update.plan?.id) {
      gate.planId = update.plan.id;
      gate.refined = update.plan.status !== "draft";
      gate.started = false;
      gate.startedOnce = false;
      gate.activeItemId = null;
    } else if (update.action === "replan" && update.planId === gate.planId) {
      gate.refined = true;
      gate.started = Boolean(gate.activeItemId);
    } else if (update.action === "start" && update.planId === gate.planId) {
      gate.refined = true;
      gate.started = true;
      gate.startedOnce = true;
      gate.activeItemId = update.itemId ?? null;
    } else if ((update.action === "complete" || update.action === "block" || update.action === "skip")
      && update.planId === gate.planId && update.itemId === gate.activeItemId) {
      gate.started = false;
      gate.activeItemId = null;
    }
  }

  /** 工具失败时将当前计划项标记为阻塞，避免假进度。 */
  _blockPlanItemOnToolFailure(toolName, errorMessage, runtime) {
    const gate = runtime.planGate;
    if (!gate?.refined || !gate.activeItemId) return;
    const reason = String(errorMessage || `工具 ${toolName} 执行失败`).slice(0, 300);
    const update = {
      action: "block",
      planId: gate.planId,
      itemId: gate.activeItemId,
      reason,
      evidence: "",
      toolCallId: null,
      updatedAt: Date.now(),
      source: "auto-tool-failure",
    };
    this._recordPlanTransition(update, runtime);
    this._emitPlanUpdate(update, runtime);
  }

  async _handleToolApproval(context, signal, runtime) {
    const name = String(context?.toolCall?.name ?? "tool");
    const mode = runtime.executionMode ?? this.executionMode;
    const cancelled = () => ({ block: true, reason: "用户已停止当前轮执行" });
    if (runtime.abortRequested || signal?.aborted) return cancelled();
    const intentReadTool = READ_ONLY_TOOLS.has(name.toLowerCase()) && name !== ACTIVATE_AUTOMATION_TOOLS_NAME;
    const intentBlock = guardIntent(runtime, name, { readOnlyTool: intentReadTool, planTool: isPlanTool(name), botTool: isBotTool(name) });
    if (intentBlock) return intentBlock;
    if (isPlanTool(name) || isBotTool(name)) return undefined;
    if (mode === "auto") return undefined;
    if (mode === "read-only" && !this._isReadOnlyTool(name)) {
      return { block: true, reason: "当前为只读模式。该操作可能修改文件或执行命令，已被阻止。" };
    }
    if (mode === "read-only" || this._isReadOnlyTool(name)) return undefined;

    const approvalId = `approval-${randomUUID()}`;
    const pageAction = ["browser_click", "browser_type", "browser_press_key", "browser_scroll"].includes(name);
    return new Promise((resolve) => {
      const settle = (result) => {
        if (!this.pendingApprovals.delete(approvalId)) return;
        signal?.removeEventListener("abort", abort);
        if (pageAction && !result) runtime.browserApprovals.set(context.toolCall.id, approvalId);
        resolve(result);
      };
      const abort = () => {
        settle(cancelled());
        if (runtime.independentBot) this.sendToRenderer("agent:approvalRequested", {approvalId, independentBot:true, cancelled:true});
      };
      this.pendingApprovals.set(approvalId, { runtime, settle, abort, pageAction });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.sendToRenderer("agent:approvalRequested", {
          taskId: runtime.taskId,
          approvalId,
          independentBot: runtime.independentBot === true,
          toolName: name,
          args: context?.args ?? {},
          mode,
        });
      } catch {
        settle({ block: true, reason: "无法显示操作审批，该操作已被阻止。" });
      }
    });
  }

  resolveToolApproval(approvalId, approved, taskId = null, pageChanged = false) {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry || (taskId && entry.runtime.taskId !== taskId)) return { ok:false, stale:true };
    if (taskId && !entry.runtime.independentBot && this.getRuntime(taskId) !== entry.runtime) return { ok:false, stale:true };
    if (entry.pageAction && pageChanged) {
      entry.settle({ block: true, reason: "浏览器页面已变化或无法核实，操作已被阻止。请重新确认页面并发起操作。" });
    } else {
      entry.settle(approved ? undefined : { block: true, reason: "用户拒绝执行此操作" });
    }
    return { ok: true };
  }

  _clearPendingApprovals(runtime) {
    for (const entry of this.pendingApprovals.values()) {
      if (entry.runtime === runtime) entry.abort();
    }
  }

  async detectLocalModels() {
    return detectLocalModelRuntimes();
  }

  async openProjectFileReference(reference) {
    const resolved = await resolveProjectFileReference({
      cwd: this.currentCwd || process.cwd(),
      reference,
    });
    if (!canOpenReplyFile(resolved.path) || !canOpenReplyFile(await fs.realpath(resolved.path))) {
      shell.showItemInFolder(resolved.path);
      return { ok: true, path: resolved.path, resolvedBy: resolved.resolvedBy, revealed: true };
    }
    const result = await shell.openPath(resolved.path);
    if (result) throw new Error(result);
    return { ok: true, path: resolved.path, resolvedBy: resolved.resolvedBy };
  }

  async resolveProjectFilePath(reference) {
    const resolved = await resolveProjectFileReference({
      cwd: this.currentCwd || process.cwd(),
      reference,
    });
    return {
      ok: true,
      path: resolved.path,
      fileUrl: pathToFileURL(resolved.path).href,
      isImage: /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(resolved.path),
      name: path.basename(resolved.path),
      dir: path.basename(path.dirname(resolved.path)),
      ext: path.extname(resolved.path).replace(/^\./, "").toLowerCase(),
      resolvedBy: resolved.resolvedBy,
    };
  }

  async revealProjectFileInExplorer(reference) {
    const resolved = await resolveProjectFileReference({
      cwd: this.currentCwd || process.cwd(),
      reference,
    });
    shell.showItemInFolder(resolved.path);
    return { ok: true, path: resolved.path };
  }

  async openProjectFileWithSystem(reference) {
    const resolved = await resolveProjectFileReference({
      cwd: this.currentCwd || process.cwd(),
      reference,
    });
    if (process.platform === "win32") {
      const child = spawn("rundll32.exe", ["shell32.dll,OpenAs_RunDLL", resolved.path], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      return { ok: true, path: resolved.path };
    }
    const result = await shell.openPath(resolved.path);
    if (result) throw new Error(result);
    return { ok: true, path: resolved.path };
  }

  async listOpenWithApps(reference) {
    const resolved = await resolveProjectFileReference({
      cwd: this.currentCwd || process.cwd(),
      reference,
    });
    const ext = path.extname(resolved.path).replace(/^\./, "").toLowerCase();
    if (process.platform !== "win32") return { ok: true, ext, apps: [] };

    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localApp = process.env.LOCALAPPDATA || "";
    const winDir = process.env.SystemRoot || "C:\\Windows";

    const firstExisting = (candidates) => candidates.find((p) => p && fsSync.existsSync(p)) || null;
    const wpsDir = firstExisting([
      path.join(localApp, "Kingsoft", "WPS Office", "ksolaunch.exe"),
      path.join(pf86, "Kingsoft", "WPS Office", "ksolaunch.exe"),
      path.join(pf, "Kingsoft", "WPS Office", "ksolaunch.exe"),
    ]);
    const catalog = {
      word: {
        name: "Microsoft Word",
        exe: firstExisting([
          path.join(pf, "Microsoft Office", "root", "Office16", "WINWORD.EXE"),
          path.join(pf86, "Microsoft Office", "root", "Office16", "WINWORD.EXE"),
          path.join(pf, "Microsoft Office", "Office16", "WINWORD.EXE"),
        ]),
      },
      excel: {
        name: "Microsoft Excel",
        exe: firstExisting([
          path.join(pf, "Microsoft Office", "root", "Office16", "EXCEL.EXE"),
          path.join(pf86, "Microsoft Office", "root", "Office16", "EXCEL.EXE"),
        ]),
      },
      ppt: {
        name: "Microsoft PowerPoint",
        exe: firstExisting([
          path.join(pf, "Microsoft Office", "root", "Office16", "POWERPNT.EXE"),
          path.join(pf86, "Microsoft Office", "root", "Office16", "POWERPNT.EXE"),
        ]),
      },
      wps: { name: "WPS Office", exe: wpsDir },
      vscode: {
        name: "VS Code",
        exe: firstExisting([
          path.join(localApp, "Programs", "Microsoft VS Code", "Code.exe"),
          path.join(pf, "Microsoft VS Code", "Code.exe"),
        ]),
      },
      cursor: {
        name: "Cursor",
        exe: firstExisting([
          path.join(localApp, "Programs", "cursor", "Cursor.exe"),
        ]),
      },
      typora: {
        name: "Typora",
        exe: firstExisting([
          path.join(pf, "Typora", "Typora.exe"),
          path.join(localApp, "Programs", "Typora", "Typora.exe"),
        ]),
      },
      edge: {
        name: "Microsoft Edge",
        exe: firstExisting([
          path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
          path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
        ]),
      },
      chrome: {
        name: "Google Chrome",
        exe: firstExisting([
          path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(localApp, "Google", "Chrome", "Application", "chrome.exe"),
        ]),
      },
      notepad: {
        name: "记事本",
        exe: firstExisting([path.join(winDir, "System32", "notepad.exe")]),
      },
    };

    let keys = ["vscode", "cursor", "notepad"];
    if (["doc", "docx", "rtf"].includes(ext)) keys = ["word", "wps", "vscode"];
    else if (["xls", "xlsx", "csv"].includes(ext)) keys = ["excel", "wps", "vscode", "notepad"];
    else if (["ppt", "pptx"].includes(ext)) keys = ["ppt", "wps"];
    else if (ext === "pdf") keys = ["edge", "chrome", "wps"];
    else if (["md", "markdown", "txt", "json", "log", "yaml", "yml"].includes(ext)) keys = ["vscode", "typora", "cursor", "notepad"];
    else if (["html", "htm", "svg", "png", "jpg", "jpeg", "webp"].includes(ext)) keys = ["edge", "chrome", "vscode"];

    const apps = keys
      .map((k) => catalog[k])
      .filter((entry) => entry && entry.exe)
      .map(({ name, exe }) => ({ name, exePath: exe }));
    return { ok: true, ext, path: resolved.path, apps };
  }

  async openProjectFileWithApp(reference, exePath) {
    const resolved = await resolveProjectFileReference({
      cwd: this.currentCwd || process.cwd(),
      reference,
    });
    const cleanExe = String(exePath || "").trim();
    if (!cleanExe || !fsSync.existsSync(cleanExe)) {
      throw new Error("所选程序路径不可用，请选择其他应用");
    }
    const child = spawn(cleanExe, [resolved.path], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
    return { ok: true, path: resolved.path, exePath: cleanExe };
  }

  async connectLocalRuntime(runtime) {
    await this._ensureRuntime();
    const runtimes = await this.detectLocalModels();
    const found = runtimes.find((item) => item.id === runtime && item.available);
    if (!found) throw new Error("未检测到此本地模型服务，请先启动对应服务后重试");
    const existing = (this.customProviders ?? []).find((provider) => provider.localRuntime === runtime);
    if (existing) {
      this.modelDiscovery.schedule(existing);
      return publicCustomProvider(existing);
    }

    const models = found.models.length ? found.modelDetails ?? found.models : [{ id: "default", name: "default" }];
    return this.createCustomProvider({
      name: found.name,
      baseUrl: found.providerBaseUrl,
      api: "openai-completions",
      fullUrl: false,
      models,
      // OpenAI-compatible local runtimes do not require a secret, but Pi's
      // credential layer needs a value to register the provider.
      apiKey: "local-runtime",
      localRuntime: runtime,
    });
  }

  _getCachedTavilyTool() {
    if (!this._tavilyTool) {
      this._tavilyTool = createTavilyWebSearchTool(() => this._getTavilyApiKey());
    }
    return this._tavilyTool;
  }

  /** Local SearXNG search; the URL is read per call so settings changes apply immediately. */
  _getCachedSearxngTool() {
    if (!this._searxngTool) {
      this._searxngTool = createSearxngSearchTool(async () => (await this.searxngService?.getSettings())?.url ?? "");
    }
    return this._searxngTool;
  }

  async isSearxngSearchEnabled() {
    return Boolean(this.searxngService && (await this.searxngService.getSettings()).enabled);
  }

  _getMermaidDiagramTool() {
    if (!this._mermaidDiagramTool) this._mermaidDiagramTool = createMermaidDiagramTool();
    return this._mermaidDiagramTool;
  }

  _getMermaidDiagramSettingsPath() {
    return path.join(app.getPath("userData"), MERMAID_DIAGRAM_SETTINGS_FILE);
  }

  async getMermaidDiagramSettings() {
    if (typeof this.mermaidDiagramEnabled !== "boolean") {
      try {
        const saved = JSON.parse(await fs.readFile(this._getMermaidDiagramSettingsPath(), "utf8"));
        this.mermaidDiagramEnabled = saved?.enabled !== false;
      } catch (error) {
        if (error?.code !== "ENOENT") console.warn("Unable to read Mermaid diagram settings:", error);
        this.mermaidDiagramEnabled = true;
      }
    }
    return { enabled: this.mermaidDiagramEnabled };
  }

  async setMermaidDiagramEnabled(enabled) {
    this.mermaidDiagramEnabled = enabled !== false;
    const targetPath = this._getMermaidDiagramSettingsPath();
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, JSON.stringify({ enabled: this.mermaidDiagramEnabled }, null, 2), "utf8");
    return { enabled: this.mermaidDiagramEnabled };
  }

  _getCuaSettingsPath() {
    return path.join(app.getPath("userData"), CUA_SETTINGS_FILE);
  }

  async getCuaSettings() {
    if (!this.cuaSettings) {
      try {
        const saved = JSON.parse(await fs.readFile(this._getCuaSettingsPath(), "utf8"));
        this.cuaSettings = {
          enabled: saved?.enabled !== false,
          marqueeEnabled: saved?.marqueeEnabled !== false,
        };
      } catch (error) {
        if (error?.code !== "ENOENT") console.warn("Unable to read CUA settings:", error);
        this.cuaSettings = { enabled: true, marqueeEnabled: true };
      }
    }
    return { ...this.cuaSettings, supported: process.platform === "win32" };
  }

  async setCuaSettings(patch = {}) {
    const current = await this.getCuaSettings();
    this.cuaSettings = {
      enabled: typeof patch?.enabled === "boolean" ? patch.enabled : current.enabled,
      marqueeEnabled: typeof patch?.marqueeEnabled === "boolean" ? patch.marqueeEnabled : current.marqueeEnabled,
    };
    const targetPath = this._getCuaSettingsPath();
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, JSON.stringify(this.cuaSettings, null, 2), "utf8");
    if (!this.cuaSettings.enabled && this.cuaOwner) {
      this._releaseCuaOwner(this.cuaOwner);
    }
    return { ...this.cuaSettings, supported: process.platform === "win32" };
  }

  _releaseCuaOwner(runtime = null) {
    if (runtime && this.cuaOwner !== runtime) return;
    if (!this.cuaOwner) return;
    this.cuaOwner = null;
    try { this.cuaOverlay?.hide?.(); } catch {}
    try { this.sendToRenderer("cua:state", { active: false, taskId: null }); } catch {}
  }

  _keyForServers(servers) {
    return JSON.stringify((servers || []).map((s) => s.id).sort());
  }

  _acquireMcpGroup(enabledMcpServers) {
    if (!enabledMcpServers.length) return null;
    const key = this._keyForServers(enabledMcpServers);
    if (this.mcpToolGroup?.key !== key) {
      const previous = this.mcpToolGroup;
      const host = new McpRuntime();
      const toolsPromise = host.createTools(enabledMcpServers);
      const group = { key, host, tools: toolsPromise, ready: false, resolvedTools: [], users: 0 };
      toolsPromise.then(
        (tools) => { group.ready = true; group.resolvedTools = Array.isArray(tools) ? tools : []; },
        () => { group.ready = true; group.resolvedTools = []; }
      );
      this.mcpToolGroup = group;
      this._closeUnusedMcpGroup(previous);
    }
    this.mcpToolGroup.users += 1;
    return this.mcpToolGroup;
  }

  _releaseMcpGroup(group) {
    if (!group) return;
    group.users -= 1;
    this._closeUnusedMcpGroup(group);
  }

  _closeUnusedMcpGroup(group) {
    if (group && group !== this.mcpToolGroup && !group.users) {
      return group.tools.catch(() => undefined).then(() => group.host.closeAll());
    }
  }

  _getToolScopeMetrics(runtime = this.getActiveRuntime()) {
    const target = runtime?.session;
    const activeToolNames = target?.getActiveToolNames?.() ?? [];
    const activeTools = activeToolNames
      .map((name) => target?.getToolDefinition?.(name))
      .filter(Boolean);
    const usage = this._getContextUsage(target);
    return {
      activeToolCount: activeToolNames.length,
      activeMcpServerCount: runtime?.toolScope.mcpServerIds.length ?? 0,
      toolSchemaBytes: estimateToolSchemaBytes(activeTools),
      contextTokens: usage?.tokens ?? null,
      contextWindow: usage?.contextWindow ?? null,
    };
  }

  _startRunTiming(scope, runtime) {
    const startedAt = Date.now();
    const run = {
      id: `run-${startedAt}-${++this._runSequence}`,
      taskId: runtime.taskId,
      sessionFile: runtime.session?.sessionFile ?? runtime.sessionFile,
      clientSubmittedAt: scope?.clientSubmittedAt ?? null,
      startedAt,
      marks: { accepted: startedAt },
    };
    runtime.runTiming = run;
    this._emitRunStage("accepted", this._getToolScopeMetrics(runtime), run);
    return run;
  }

  _emitRunStage(stage, details, run) {
    if (!run) return;
    const at = Date.now();
    if (run && !run.marks[stage]) run.marks[stage] = at;
    const elapsedMs = run ? Math.max(0, at - run.startedAt) : null;
    this.sendToRenderer("agent:event", {
      type: "desktop_run_stage",
      runId: run?.id ?? null,
      taskId: run?.taskId ?? null,
      sessionFile: run.sessionFile,
      stage,
      at,
      elapsedMs,
      ...details,
    });
  }

  _recordSessionTiming(event, runtime) {
    const run = runtime.runTiming;
    if (!run || !event?.type) return;
    if (event.type === "agent_start" && !run.marks.agent_started) {
      this._emitRunStage("agent_started", this._getToolScopeMetrics(runtime), run);
      return;
    }
    if (event.type === "message_start" && event.message?.role === "assistant" && !run.marks.stream_open) {
      const now = Date.now();
      const baseAt = run.marks.http_sent ?? run.marks.requesting_model ?? run.startedAt;
      const connectAt = run.marks.http_connected ?? now;
      const connectMs = Math.max(0, connectAt - baseAt);
      this._emitRunStage("stream_open", { ...this._getToolScopeMetrics(runtime), connectMs }, run);
      return;
    }
    if (event.type === "message_update") {
      const type = event.assistantMessageEvent?.type;
      if (type === "thinking_delta" && event.assistantMessageEvent?.delta && !run.marks.first_thinking) {
        this._emitRunStage("first_thinking", this._getToolScopeMetrics(runtime), run);
      }
      if (type === "text_delta" && event.assistantMessageEvent?.delta && !run.marks.first_text) {
        this._emitRunStage("first_text", this._getToolScopeMetrics(runtime), run);
      }
    }
  }

  _finishRunTiming(status, runtime) {
    syncSessionModel(this, runtime);
    const run = runtime.runTiming;
    if (!run) return;
    const elapsedFor = (stage) => Number.isFinite(run.marks[stage]) ? Math.max(0, run.marks[stage] - run.startedAt) : null;
    const firstThinkingMs = elapsedFor("first_thinking");
    const firstTextMs = elapsedFor("first_text");
    const firstOutputMs = firstThinkingMs != null && firstTextMs != null
      ? Math.min(firstThinkingMs, firstTextMs)
      : (firstTextMs ?? firstThinkingMs);
    const localPrepMs = elapsedFor("requesting_model") ?? elapsedFor("prompt_ready");
    const sendBase = run.marks.http_sent ?? run.marks.requesting_model ?? run.startedAt;
    const connectedAt = run.marks.http_connected ?? run.marks.stream_open ?? null;
    const connectMs = Number.isFinite(connectedAt) ? Math.max(0, connectedAt - sendBase) : null;
    const clientToHostMs = Number.isFinite(run.clientSubmittedAt)
      ? Math.max(0, Math.min(60_000, run.startedAt - run.clientSubmittedAt))
      : null;
    const scopeMetrics = this._getToolScopeMetrics(runtime);
    if (status === "completed" && firstOutputMs != null) {
      const modelLabel = runtime.session?.model?.id || this.currentModelRef || "unknown";
      console.log(
        `[Latency] model=${modelLabel} local=${localPrepMs ?? "-"}ms connect=${connectMs ?? "-"}ms ` +
        `ttft=${firstOutputMs}ms tools=${scopeMetrics.activeToolCount}`
      );
    }
    this._emitRunStage("complete", {
      status, loopStopped: runtime.loopStopped === true, resumable: runtime.resumeAvailable === true, verificationIssues: runtime.verificationIssues || 0,
      clientToHostMs,
      localPrepMs,
      connectMs,
      contextPrepareMs: elapsedFor("prompt_ready"),
      toolScopeMs: elapsedFor("tool_scope_ready"),
      agentStartMs: elapsedFor("agent_started"),
      streamOpenMs: elapsedFor("stream_open"),
      firstThinkingMs,
      firstTextMs,
      firstOutputMs,
      ...scopeMetrics,
    }, run);
    runtime.runTiming = null;
  }

  _applyExecutionScope(scope, runtime) {
    const { session: targetSession, toolScope } = runtime;
    const knownMcpServerIds = [...toolScope.mcpToolNames.keys()];
    const normalized = normalizeExecutionScope(scope, knownMcpServerIds, toolScope.enabledSkillIds);
    let nextToolNames = buildActiveToolNames(toolScope.baseToolNames, toolScope.mcpToolNames, normalized.mcpServerIds);
    if (!this.purgeService?.allowAgent) nextToolNames = nextToolNames.filter(name => name !== 'purge_control');
    const teamCollabActive = normalized.teamCollab ?? this.botService.teamCollabEnabled;
    const hasCallableBots = this.botService.loaded
      ? this.botService.bots.some((b) => b.piConfig?.globalCallable)
      : true;
    if (!teamCollabActive || !hasCallableBots) {
      nextToolNames = nextToolNames.filter((name) => name !== BOT_INVOKE_TOOL_NAME);
    }
    if (this.lazyAutomationTools) {
      const activeAuto = runtime.automationToolsActive ?? { desktop: false, browser: false };
      if (!activeAuto.desktop && toolScope.cuaToolNames?.size) {
        nextToolNames = nextToolNames.filter((name) => !toolScope.cuaToolNames.has(name));
      }
      if (!activeAuto.browser && toolScope.browserToolNames?.size) {
        nextToolNames = nextToolNames.filter((name) => !toolScope.browserToolNames.has(name));
      }
    }
    if (toolScope.sshToolNames?.size && runtime.sshToolsActive !== true) {
      nextToolNames = nextToolNames.filter((name) => !toolScope.sshToolNames.has(name));
    }
    if (runtime.intentRestrictions?.noCommands || runtime.intentRestrictions?.readOnly) {
      nextToolNames = nextToolNames.filter(name => !guardIntent(runtime,name,{
        readOnlyTool: READ_ONLY_TOOLS.has(name.toLowerCase()) && name !== ACTIVATE_AUTOMATION_TOOLS_NAME,
        planTool: isPlanTool(name), botTool: isBotTool(name)
      }));
    }
    const currentToolNames = [...(targetSession.getActiveToolNames?.() ?? [])]
      .sort((left, right) => left.localeCompare(right));
    const changed = currentToolNames.length !== nextToolNames.length
      || currentToolNames.some((name, index) => name !== nextToolNames[index]);
    if (changed) targetSession.setActiveToolsByName(nextToolNames);
    toolScope.mcpServerIds = normalized.mcpServerIds;
    toolScope.skillIds = normalized.skillIds;
    toolScope.teamCollab = teamCollabActive;
    return { normalized: { ...normalized, teamCollab: teamCollabActive }, changed, ...this._getToolScopeMetrics(runtime) };
  }

  async _cancelSoftCompactionForPrompt(runtime) {
    const pending = runtime.softCompaction;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
      this._sendEvent({ type: "desktop_soft_compaction", phase: "cancelled" }, runtime);
    }
    if (!pending.promise) return;
    this._emitRunStage("cancelling_idle_compaction", {}, runtime.runTiming);
    runtime.session?.abortCompaction?.();
    await pending.promise.catch(() => undefined);
  }

  _scheduleSoftCompaction(runtime) {
    const { session, softCompaction: pending } = runtime;
    if (!session || runtime.disposal || pending.timer || pending.promise || runtime.manualCompaction || runtime.isBusy()) return;
    const usage = this._getContextUsage(session);
    const messageCount = session.agent?.state?.messages?.length ?? 0;
    if (!shouldScheduleSoftCompaction({ ...usage, messageCount })) return;

    const budget = getSoftContextBudget(usage.contextWindow);
    this._sendEvent({
      type: "desktop_soft_compaction",
      phase: "scheduled",
      contextTokens: usage.tokens,
      budget,
    }, runtime);
    pending.timer = setTimeout(() => {
      pending.timer = null;
      this._runSoftCompaction(runtime).catch((error) => {
        console.warn("Idle context compaction failed:", error?.message ?? error);
      });
    }, SOFT_COMPACTION_IDLE_MS);
  }

  async _runSoftCompaction(runtime) {
    const { session, softCompaction: pending } = runtime;
    if (!session || runtime.disposal || runtime.isBusy() || runtime.manualCompaction || session.isCompacting) return;
    const usage = this._getContextUsage(session);
    const messageCount = session.agent?.state?.messages?.length ?? 0;
    if (!shouldScheduleSoftCompaction({ ...usage, messageCount })) return;

    const budget = getSoftContextBudget(usage.contextWindow);
    this._sendEvent({
      type: "desktop_soft_compaction",
      phase: "started",
      contextTokens: usage.tokens,
      budget,
    }, runtime);
    pending.promise = Promise.resolve().then(async () => {
      try {
        await session.compact(COMPACTION_GUIDANCE);
        this._sendEvent({ type: "desktop_soft_compaction", phase: "completed" }, runtime);
      } catch (error) {
        const message = String(error?.message ?? error);
        if (!/compaction cancelled|already compacted|nothing to compact/i.test(message)) {
          this._sendEvent({ type: "desktop_soft_compaction", phase: "failed", message: message.slice(0, 180) }, runtime);
          throw error;
        }
        this._sendEvent({ type: "desktop_soft_compaction", phase: "cancelled" }, runtime);
      } finally {
        pending.promise = null;
        this.sendToRenderer("agent:state", this._snapshotState(runtime.taskId));
      }
    });
    return pending.promise;
  }

  /** 惰性初始化 ModelRuntime（只做一次） */
  _ensureRuntime() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      // 显式把持久化的凭证存储注入 ModelRuntime
      this.modelRuntime = await ModelRuntime.create({ credentials: this.authStorage });
      try {
        registerBuiltinModelOverrides(this.modelRuntime);
      } catch (error) {
        console.warn("Unable to register built-in model overrides:", error?.message ?? error);
      }
      this.sdkModels = sdkIndex(this.modelRuntime.getModels());
      await this._registerStoredCustomProviders();
      await this._loadModelMultimodalOverrides();
      this._applyStoredModelMultimodalOverrides();
      return this.modelRuntime;
    })().catch((error) => {
      this._initPromise = null;
      this.modelRuntime = null;
      throw error;
    });
    return this._initPromise;
  }

  _getCustomProvidersPath() {
    return path.join(app.getPath("userData"), CUSTOM_PROVIDERS_FILE);
  }

  _getModelMultimodalPath() {
    return path.join(app.getPath("userData"), MODEL_MULTIMODAL_FILE);
  }

  _getModelVisibilityPath() {
    return path.join(app.getPath("userData"), MODEL_VISIBILITY_FILE);
  }

  async _loadModelVisibility() {
    if (this.modelVisibility) return this.modelVisibility;
    try {
      const saved = JSON.parse(await fs.readFile(this._getModelVisibilityPath(), "utf8"));
      this.modelVisibility = normalizeModelVisibility(saved);
    } catch {
      this.modelVisibility = { hidden: {} };
    }
    return this.modelVisibility;
  }

  async _writeModelVisibility() {
    const targetPath = this._getModelVisibilityPath();
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, JSON.stringify(normalizeModelVisibility(this.modelVisibility), null, 2), "utf8");
  }

  async _loadModelMultimodalOverrides() {
    if (this.modelMultimodalOverrides) return this.modelMultimodalOverrides;
    try {
      const saved = JSON.parse(await fs.readFile(this._getModelMultimodalPath(), "utf8"));
      const overrides = saved?.overrides;
      this.modelMultimodalOverrides = overrides && typeof overrides === "object" && !Array.isArray(overrides)
        ? Object.fromEntries(Object.entries(overrides).filter(([, value]) => typeof value === "boolean"))
        : {};
    } catch (error) {
      if (error?.code !== "ENOENT") console.warn("Unable to read model multimodal settings:", error);
      this.modelMultimodalOverrides = {};
    }
    return this.modelMultimodalOverrides;
  }

  async _writeModelMultimodalOverrides() {
    await fs.writeFile(
      this._getModelMultimodalPath(),
      JSON.stringify({ overrides: this.modelMultimodalOverrides ?? {} }, null, 2),
      "utf8"
    );
  }

  async _readCustomProviders() {
    try {
      const saved = JSON.parse(await fs.readFile(this._getCustomProvidersPath(), "utf8"));
      if (!Array.isArray(saved?.providers)) return [];
      return saved.providers.flatMap((provider) => {
        if (!provider || typeof provider.id !== "string" || typeof provider.name !== "string" ||
          typeof provider.baseUrl !== "string" || typeof provider.api !== "string") return [];
        const models = normalizeCustomModels(provider, this.sdkModels, [], true);
        return models.length ? [{ ...provider, fullUrl: provider.fullUrl !== false, models }] : [];
      });
    } catch (error) {
      if (error?.code !== "ENOENT") console.warn("Unable to read custom providers:", error);
      return [];
    }
  }

  async _writeCustomProviders(providers) {
    const targetPath = this._getCustomProvidersPath();
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, JSON.stringify({ providers }, null, 2), "utf8");
  }

  async _registerStoredCustomProviders() {
    this.customProviders = await this._readCustomProviders();
    await this.modelDiscovery.restore(this.customProviders);
    for (const provider of this.customProviders) {
      try {
        this.modelRuntime.registerProvider(provider.id, piProviderConfig(provider));
      } catch (error) {
        console.warn(`Unable to register custom provider ${provider.id}:`, error?.message ?? error);
      }
    }
  }

  async listCustomProviders() {
    await this._ensureRuntime();
    return (this.customProviders ?? []).map(publicCustomProvider);
  }

  async getModelVisibilitySettings() {
    await this._ensureRuntime();
    return normalizeModelVisibility(await this._loadModelVisibility());
  }

  async getProviderModelConfiguration(providerId) {
    await this._ensureRuntime();
    const normalizedProviderId = String(providerId ?? "").trim();
    if (!normalizedProviderId) throw new Error("请选择需要配置的厂商");
    const models = Object.values(catalogModels(this, normalizedProviderId));
    if (!models.length) throw new Error("未找到该厂商的可配置模型");

    const visibility = await this._loadModelVisibility();
    const customProvider = (this.customProviders ?? []).find((provider) => provider.id === normalizedProviderId);
    this.modelDiscovery.schedule(customProvider);
    return {
      providerId: normalizedProviderId,
      providerName: customProvider?.name ?? normalizedProviderId,
      custom: Boolean(customProvider),
      models: models.map((model) => ({
        ...model,
        visible: isModelVisible(visibility, normalizedProviderId, model.id),
      })),
    };
  }

  async setModelVisibility(providerId, modelId, visible) {
    await this._ensureRuntime();
    const normalizedProviderId = String(providerId ?? "").trim();
    const normalizedModelId = String(modelId ?? "").trim();
    if (!this.modelRuntime.getModel(normalizedProviderId, normalizedModelId)) {
      throw new Error("未找到需要配置的模型");
    }

    this.modelVisibility = setStoredModelVisibility(
      await this._loadModelVisibility(),
      normalizedProviderId,
      normalizedModelId,
      visible === true
    );
    await this._writeModelVisibility();

    const currentModelCleared = visible !== true &&
      this.currentModelRef === this._modelRef(normalizedProviderId, normalizedModelId);
    if (currentModelCleared) this.currentModelRef = null;
    return { ...(await this.getModelVisibilitySettings()), currentModelCleared };
  }

  async updateCustomProviderModels(providerId, models) {
    await this._ensureRuntime();
    const normalizedProviderId = String(providerId ?? "").trim();
    const provider = (this.customProviders ?? []).find((item) => item.id === normalizedProviderId);
    if (!provider) throw new Error("未找到自定义厂商");

    const normalizedModels = normalizeCustomModels({ models, localRuntime: provider.localRuntime }, this.sdkModels, provider.models);
    if (!normalizedModels.length) throw new Error("自定义厂商至少需要保留一个模型");
    const duplicate = normalizedModels.find((model, index) => normalizedModels.findIndex((item) => item.id === model.id) !== index);
    if (duplicate) throw new Error(`模型 ID 重复：${duplicate.id}`);

    this.modelRuntime.registerProvider(normalizedProviderId, piProviderConfig({ ...provider, models: normalizedModels }));
    provider.models = normalizedModels;
    this.modelVisibility = retainProviderModelVisibility(
      await this._loadModelVisibility(),
      normalizedProviderId,
      normalizedModels.map((model) => model.id)
    );
    for (const model of models) {
      if (typeof model?.visible === "boolean" && typeof model.id === "string" && model.id.trim()) {
        this.modelVisibility = setStoredModelVisibility(this.modelVisibility, normalizedProviderId, model.id, model.visible);
      }
    }
    await Promise.all([this._writeCustomProviders(this.customProviders), this._writeModelVisibility()]);

    const [currentProviderId, currentModelId] = this._parseModelRef(this.currentModelRef);
    const currentModelCleared = currentProviderId === normalizedProviderId &&
      !normalizedModels.some((model) => model.id === currentModelId && isModelVisible(this.modelVisibility, normalizedProviderId, model.id));
    if (currentModelCleared) this.currentModelRef = null;
    publishCatalog(this, provider.id);
    this.modelDiscovery.schedule(provider);
    return { provider: publicCustomProvider(provider), currentModelCleared };
  }

  _modelRef(providerId, modelId) {
    return `${providerId}/${modelId}`;
  }

  _parseModelRef(modelRef) {
    const separator = String(modelRef ?? "").indexOf("/");
    if (separator <= 0) return ["", ""];
    return [modelRef.slice(0, separator), modelRef.slice(separator + 1)];
  }

  _isCustomProvider(providerId) {
    return (this.customProviders ?? []).some((provider) => provider.id === providerId);
  }

  _getBundledModelMultimodalSupport(providerId, modelId) {
    const localOverride = getBuiltinModelMultimodalOverride(this.modelRuntime, providerId, modelId);
    if (localOverride !== null) return localOverride;
    if (this._isCustomProvider(providerId)) return null;
    if (!this.bundledModelCapabilities.has(providerId)) {
      const dataPath = path.join(PI_MODEL_DATA_DIR, `${providerId}.json`);
      try {
        const models = JSON.parse(fsSync.readFileSync(dataPath, "utf8"));
        this.bundledModelCapabilities.set(
          providerId,
          new Map(Object.entries(models).map(([id, model]) => [id, model?.input?.includes("image") === true]))
        );
      } catch {
        this.bundledModelCapabilities.set(providerId, new Map());
      }
    }
    const models = this.bundledModelCapabilities.get(providerId);
    return models.has(modelId) ? models.get(modelId) : false;
  }

  _applyStoredModelMultimodalOverrides() {
    const overrides = this.modelMultimodalOverrides ?? {};
    const providerIds = new Set(
      this.modelRuntime.getModels().map((model) => model.provider).filter((providerId) =>
        Object.keys(overrides).some((modelRef) => modelRef.startsWith(`${providerId}/`))
      )
    );
    for (const providerId of providerIds) {
      if (!this._isCustomProvider(providerId)) this._applyProviderModelOverrides(providerId);
    }
  }

  _applyProviderModelOverrides(providerId) {
    const models = this.modelRuntime.getModels(providerId);
    if (!models.length) return;
    const overrides = this.modelMultimodalOverrides ?? {};

    this.modelRuntime.registerProvider(providerId, {
      models: models.map((model) => {
        const ref = this._modelRef(providerId, model.id);
        const supported = this._getBundledModelMultimodalSupport(providerId, model.id);
        const multimodal = supported === true
          ? (Object.hasOwn(overrides, ref) ? overrides[ref] : model.input.includes("image"))
          : model.input.includes("image");
        const { provider: _provider, ...config } = model;
        return { ...config, input: multimodal ? ["text", "image"] : ["text"] };
      }),
    });
  }

  async getModelMultimodalCapabilities() {
    await this._ensureRuntime();
    return Object.fromEntries(
      this.modelRuntime.getModels().map((model) => [
        this._modelRef(model.provider, model.id),
        this._isCustomProvider(model.provider)
          ? { enabled: model.input.includes("image"), supported: null, manual: true }
          : {
              enabled: model.input.includes("image"),
              supported: this._getBundledModelMultimodalSupport(model.provider, model.id) === true,
              manual: false,
            },
      ])
    );
  }

  async setModelMultimodal(providerId, modelId, enabled) {
    await this._ensureRuntime();
    const multimodal = enabled === true;
    const model = this.modelRuntime.getModel(providerId, modelId);
    if (!model) throw new Error("未找到需要设置的模型");

    const customProvider = (this.customProviders ?? []).find((provider) => provider.id === providerId);
    if (customProvider) {
      const target = customProvider.models.find((item) => item.id === modelId);
      if (!target) throw new Error("未找到需要设置的自定义模型");
      target.multimodal = multimodal;
      await this._writeCustomProviders(this.customProviders);
      this.modelRuntime.registerProvider(providerId, piProviderConfig(customProvider));
    } else {
      if (multimodal && this._getBundledModelMultimodalSupport(providerId, modelId) !== true) {
        throw new Error("该内置模型未声明支持图片输入，无法启用多模态");
      }
      const overrides = await this._loadModelMultimodalOverrides();
      overrides[this._modelRef(providerId, modelId)] = multimodal;
      await this._writeModelMultimodalOverrides();
      this._applyProviderModelOverrides(providerId);
    }
    publishCatalog(this, providerId);
    return this.getModelMultimodalCapabilities();
  }

  async setProviderMultimodal(providerId, enabled) {
    await this._ensureRuntime();
    const modelIds = this.modelRuntime.getModels(providerId).map((model) => model.id);
    if (!modelIds.length) throw new Error("该厂商没有可设置的模型");
    const multimodal = enabled === true;
    const customProvider = (this.customProviders ?? []).find((provider) => provider.id === providerId);

    if (customProvider) {
      customProvider.models.forEach((model) => { model.multimodal = multimodal; });
      await this._writeCustomProviders(this.customProviders);
      this.modelRuntime.registerProvider(providerId, piProviderConfig(customProvider));
    } else {
      const overrides = await this._loadModelMultimodalOverrides();
      modelIds.forEach((modelId) => {
        const supported = this._getBundledModelMultimodalSupport(providerId, modelId) === true;
        overrides[this._modelRef(providerId, modelId)] = supported && multimodal;
      });
      await this._writeModelMultimodalOverrides();
      this._applyProviderModelOverrides(providerId);
    }
    publishCatalog(this, providerId);
    return this.getModelMultimodalCapabilities();
  }

  async getModelContextWindowSettings(disabledProviderIds) {
    await this._ensureRuntime();
    this.modelDiscovery.setDisabled(disabledProviderIds);
    for (const provider of this.customProviders) this.modelDiscovery.schedule(provider);
    return { models: catalogModels(this) };
  }

  async fetchCustomProviderModels(input = {}) {
    await this._ensureRuntime();
    return this.modelDiscovery.preview(input);
  }

  async fetchConfiguredCustomProviderModels(providerId) {
    await this._ensureRuntime();
    const provider = this.customProviders.find((item) => item.id === String(providerId ?? "").trim());
    if (!provider) throw new Error("未找到自定义厂商");
    return this.modelDiscovery.refresh(provider);
  }

  async createCustomProvider(input = {}) {
    const name = String(input.name ?? "").trim();
    const api = String(input.api ?? "openai-completions");
    const fullUrl = input.fullUrl === true;
    const baseUrlInput = String(input.baseUrl ?? "").trim();
    const apiKey = String(input.apiKey ?? "").trim();
    await this._ensureRuntime();
    const models = normalizeCustomModels(input, this.sdkModels);
    if (new Set(models.map((model) => model.id)).size !== models.length) throw new Error("模型 ID 重复");
    if (!name || !baseUrlInput || !models.length || !apiKey) throw new Error("请填写厂商名称、Base URL、至少一个模型 ID 和 API Key");
    if (!CUSTOM_PROVIDER_APIS.has(api)) throw new Error("不支持的 API 协议");
    try {
      resolveCustomBaseUrl(baseUrlInput, api, fullUrl);
    } catch {
      throw new Error("Base URL 必须是有效的 HTTP 或 HTTPS 地址");
    }

    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "provider";
    const providers = [...(this.customProviders ?? [])];
    let id = `custom-${slug}`;
    let suffix = 2;
    while (providers.some((provider) => provider.id === id) || this.modelRuntime.getProvider(id)) id = `custom-${slug}-${suffix++}`;
    const provider = {
      id,
      name,
      baseUrl: resolveCustomBaseUrl(baseUrlInput, api, fullUrl),
      fullUrl,
      api,
      models,
      localRuntime: typeof input.localRuntime === "string" ? input.localRuntime : null,
    };

    this.modelRuntime.registerProvider(id, piProviderConfig(provider));
    try {
      await this.authStorage.modify(id, async () => ({ type: "api_key", key: apiKey }));
      await this.modelRuntime.refresh({ allowNetwork: false });
      providers.push(provider);
      await this._writeCustomProviders(providers);
      this.customProviders = providers;
    } catch (error) {
      this.modelRuntime.unregisterProvider(id);
      throw error;
    }
    this.modelDiscovery.created(provider, apiKey);
    return publicCustomProvider(provider);
  }

  async deleteCustomProvider(providerId) {
    await this._ensureRuntime();
    const providers = (this.customProviders ?? []).filter((provider) => provider.id !== providerId);
    if (providers.length === (this.customProviders ?? []).length) throw new Error("未找到自定义厂商");
    this.modelDiscovery.invalidate(this.customProviders.find((item) => item.id === providerId));
    await this._writeCustomProviders(providers);
    this.customProviders = providers;
    this.modelRuntime.unregisterProvider(providerId);
    await this.authStorage.delete(providerId);
    await this.modelRuntime.refresh({ allowNetwork: false });
    this.modelVisibility = removeProviderVisibility(await this._loadModelVisibility(), providerId);
    await this._writeModelVisibility();
    if (this.currentModelRef?.startsWith(`${providerId}/`)) this.currentModelRef = null;
    return { ok: true };
  }

  /**
   * 持久化（或清除）某厂商的 API Key 到主进程 auth.json。
   * 渲染进程永远不接触明文密钥。
   */
  async saveApiKey(providerId, apiKey) {
    if (providerId !== 'xai') return this._saveProviderKey(providerId, apiKey);
    if (this.grokLogin || this.grokSaving) throw Error('请先完成或取消 Grok 登录。');
    this.grokSaving = true;
    try { return await this._saveProviderKey(providerId, apiKey); }
    finally { this.grokSaving = false; }
  }

  async _saveProviderKey(providerId, apiKey) {
    await this._ensureRuntime();
    const provider = this.customProviders.find((item) => item.id === providerId);
    this.modelDiscovery.invalidate(provider);
    const finishQuotaChange = providerId === "openai-codex" ? this.providerQuota.beginCredentialChange() : null;
    try {
      if (apiKey && apiKey.trim()) {
        const key = apiKey.trim();
        await this.authStorage.modify(providerId, async () => ({ type: "api_key", key }));
        // 让运行中的 ModelRuntime 立即识别新凭证
        if (provider) await this.modelRuntime.refresh({ allowNetwork: false });
        else await this.modelRuntime.setRuntimeApiKey(providerId, key, { allowNetwork: false });
      } else {
        await this.authStorage.delete(providerId);
        if (provider) await this.modelRuntime.refresh({ allowNetwork: false });
        else await this.modelRuntime.removeRuntimeApiKey(providerId);
      }
    } finally {
      finishQuotaChange?.();
    }
    if (apiKey?.trim()) this.modelDiscovery.schedule(provider);
    return { ok: true };
  }

  /** 列出已配置密钥的厂商 id（不含明文） */
  async listConfiguredProviders() {
    const infos = await this.authStorage.list();
    return infos.map((c) => c.providerId ?? c.provider ?? c.id).filter(Boolean);
  }

  _emitOpenAICodexLogin(state, detail = null) {
    this.sendToRenderer("agent:openAICodexLogin", {
      providerId: "openai-codex",
      state,
      detail: typeof detail === "string" && detail.trim() ? detail.trim().slice(0, 500) : null,
    });
  }

  _waitForOpenAICodexManualCallback(prompt, signal) {
    const activeLogin = this.openAICodexLogin;
    if (!activeLogin) return Promise.reject(new Error("OpenAI Codex 登录已结束"));

    this._emitOpenAICodexLogin("awaiting_callback", prompt?.message || "请在浏览器中完成登录。若未自动跳回，可粘贴回调链接。");
    return new Promise((resolve, reject) => {
      let settled = false;
      let manualCallback = null;
      const finish = (callback) => (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (activeLogin.manualCallback === manualCallback) activeLogin.manualCallback = null;
        callback(value);
      };
      const onAbort = () => finish(reject)(new Error("Login cancelled"));
      manualCallback = {
        resolve: finish(resolve),
        reject: finish(reject),
      };
      activeLogin.manualCallback = manualCallback;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * 使用 Pi 内置的 OpenAI Codex OAuth 流程登录 ChatGPT Plus/Pro。
   * Pi 会启动 localhost 回调服务；浏览器完成授权后，凭证由 ModelRuntime
   * 写入已有的 AuthStorage，渲染进程始终拿不到 token。
   */
  async loginOpenAICodex() {
    if (this.openAICodexLogin) throw new Error("OpenAI Codex 正在登录，请先完成或取消当前授权");

    const modelRuntime = await this._ensureRuntime();
    const controller = new AbortController();
    const login = { controller, manualCallback: null };
    this.openAICodexLogin = login;
    this._emitOpenAICodexLogin("starting", "正在准备 ChatGPT 授权…");
    const finishQuotaChange = this.providerQuota.beginCredentialChange();

    try {
      // Do not call ModelRuntime.login here. It delegates to ModelsStore.login
      // and then waits for an online refresh of every registered provider. The
      // browser callback has already supplied and persisted the Codex OAuth
      // credential at that point, so a slow or unreachable unrelated provider
      // left the settings UI incorrectly stuck at “waiting for browser
      // authorization”. Refresh locally, without network, only after login.
      const credential = await modelRuntime.models.login("openai-codex", "oauth", {
        signal: controller.signal,
        prompt: async (prompt) => {
          if (prompt?.type === "select") return "browser";
          if (prompt?.type === "manual_code") {
            // Pi cancels this signal as soon as its localhost listener receives
            // the browser redirect. Using it also cleans up the optional manual
            // callback promise instead of leaving it pending after success.
            return this._waitForOpenAICodexManualCallback(prompt, prompt.signal ?? controller.signal);
          }
          throw new Error("OpenAI Codex 请求了当前界面不支持的登录步骤");
        },
        notify: (event) => {
          if (event?.type === "auth_url") {
            this._emitOpenAICodexLogin("browser_opened", "已在默认浏览器中打开 ChatGPT 登录页面。");
            void shell.openExternal(event.url).catch((error) => {
              this._emitOpenAICodexLogin("failed", `无法打开浏览器：${error?.message ?? error}`);
            });
          } else if (event?.type === "progress") {
            this._emitOpenAICodexLogin("in_progress", event.message || "正在完成授权…");
          } else if (event?.type === "info") {
            this._emitOpenAICodexLogin("in_progress", event.message || "请按提示完成授权。");
          }
        },
      });
      await modelRuntime.refresh({ allowNetwork: false });
      this._emitOpenAICodexLogin("completed", "ChatGPT 订阅已授权，可以选择 OpenAI Codex 模型。");
      return { ok: true, accountId: typeof credential?.accountId === "string" ? credential.accountId : null };
    } catch (error) {
      const message = String(error?.message ?? error);
      if (/login cancelled|abort/i.test(message)) {
        this._emitOpenAICodexLogin("cancelled", "已取消 ChatGPT 授权。");
        return { ok: false, cancelled: true };
      }
      this._emitOpenAICodexLogin("failed", message);
      throw error;
    } finally {
      finishQuotaChange();
      if (this.openAICodexLogin === login) this.openAICodexLogin = null;
    }
  }

  submitOpenAICodexCallback(value) {
    const callback = String(value ?? "").trim();
    if (!callback) throw new Error("请粘贴浏览器地址栏中的完整回调链接或授权码");
    if (callback.length > 16_000) throw new Error("回调内容过长");
    const pending = this.openAICodexLogin?.manualCallback;
    if (!pending) throw new Error("当前没有等待手动输入的 ChatGPT 授权");
    pending.resolve(callback);
    this._emitOpenAICodexLogin("exchanging", "正在验证授权信息…");
    return { ok: true };
  }

  cancelOpenAICodexLogin() {
    const login = this.openAICodexLogin;
    if (!login) return { ok: false, stale: true };
    login.controller.abort();
    login.manualCallback?.reject(new Error("Login cancelled"));
    return { ok: true };
  }

  _getTavilySettingsPath() {
    return path.join(app.getPath("userData"), TAVILY_SETTINGS_FILE);
  }

  async _getTavilyApiKey() {
    try {
      const raw = await fs.readFile(this._getTavilySettingsPath(), "utf8");
      const saved = JSON.parse(raw);
      if (!saved?.encryptedApiKey || !safeStorage.isEncryptionAvailable()) return null;
      return safeStorage.decryptString(Buffer.from(saved.encryptedApiKey, "base64")) || null;
    } catch (error) {
      if (error?.code !== "ENOENT") console.warn("Unable to read Tavily search settings:", error);
      return null;
    }
  }

  async saveTavilyApiKey(apiKey) {
    const key = String(apiKey ?? "").trim();
    const targetPath = this._getTavilySettingsPath();
    await fs.mkdir(path.dirname(targetPath), { recursive: true });

    if (!key) {
      await fs.rm(targetPath, { force: true });
      return { ok: true, hasApiKey: false };
    }
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("当前系统无法安全保存 Tavily API Key");
    }

    const encryptedApiKey = safeStorage.encryptString(key).toString("base64");
    await fs.writeFile(targetPath, JSON.stringify({ encryptedApiKey }), "utf8");
    this._tavilyTool = null;
    return { ok: true, hasApiKey: true };
  }

  async getTavilySearchSettings() {
    return { hasApiKey: Boolean(await this._getTavilyApiKey()) };
  }

  getIntegrationImportPreview(force = false, kind = "all") {
    return this.integrations.getImportPreview(force, kind);
  }

  async importIntegrationCandidates(selectedSources, kind = "all") {
    const integrations = await this.integrations.importCandidates(selectedSources, kind);
    this._invalidateToolCaches();
    return integrations;
  }

  dismissIntegrationImport() {
    return this.integrations.dismissImport();
  }

  getIntegrations() {
    return this.integrations.getIntegrations();
  }

  async getMcpHealth() {
    const servers = await this.integrations.getMcpServersForHealth();
    return this.mcpRuntime.getHealth(servers);
  }

  async setIntegrationEnabled(kind, id, enabled) {
    const integrations = await this.integrations.setEnabled(kind, id, enabled);
    this._invalidateToolCaches();
    return integrations;
  }

  async removeIntegration(kind, id) {
    const integrations = await this.integrations.removeIntegration(kind, id);
    this._invalidateToolCaches();
    return integrations;
  }

  _invalidateToolCaches() {
    const previous = this.mcpToolGroup;
    this.mcpToolGroup = null;
    this._closeUnusedMcpGroup(previous);
  }

  /** Apply the selected model to the active session and use it for new sessions. */
  async setCurrentModel(modelRef) {
    const nextModelRef = modelRef || null;
    const session = this.session;
    const [nextProviderId, nextModelId] = this._parseModelRef(nextModelRef);
    if (nextModelRef && !nextProviderId) throw new Error("模型标识无效");
    if (nextProviderId) {
      await this._ensureRuntime();
      if (!isModelVisible(await this._loadModelVisibility(), nextProviderId, nextModelId)) {
        throw new Error("该模型已在模型配置中隐藏，请先显示后再选择");
      }
      this.modelDiscovery.schedule(this.customProviders.find((p) => p.id === nextProviderId));
      const model = this.modelRuntime.getModel(nextProviderId, nextModelId);
      if (!model) throw new Error("未找到所选模型");
      if (session !== this.session) throw new Error("当前任务已切换，请重新选择模型");
      if (session) {
        if (this.getActiveRuntime()?.isBusy() || session.agent?.state?.isStreaming) throw new Error("请等待当前回复结束后再切换模型");
        await session.setModel(model);
        syncSessionModel(this, this.sessionOwners.get(session));
      }
    }
    this.currentModelRef = nextModelRef;
    if (nextModelRef && session && session === this.session) this.sendToRenderer("agent:state", this._snapshotState());
    void this.prewarmActiveModelConnection();
    return { ok: true };
  }

  getThinkingOptions() {
    const model = this.session?.model ?? null;
    const rawLevels = this.session?.getAvailableThinkingLevels?.() ?? [...THINKING_LEVELS];
    const availableLevels = getEffectiveThinkingLevels(model, rawLevels);
    const rawLevel = this.session?.thinkingLevel ?? this.currentThinkingLevel ?? "off";
    const thinkingLevel = normalizeThinkingLevel(model, rawLevel, availableLevels);
    const thinkingLevelLabels = getThinkingLevelLabelsForModel(model, availableLevels);
    return { thinkingLevel, availableThinkingLevels: availableLevels, thinkingLevelLabels };
  }

  setThinkingLevel(level) {
    if (!THINKING_LEVELS.has(level)) throw new Error("不支持的推理强度");
    if (this.getActiveRuntime()?.isBusy()) throw new Error("请等待当前回复结束后再切换推理强度");
    this.currentThinkingLevel = level;
    if (this.session) {
      this.session.setThinkingLevel(level);
      this.currentThinkingLevel = this.session.thinkingLevel;
      this.sendToRenderer("agent:state", this._snapshotState());
    }
    return this.getThinkingOptions();
  }

  /**
   * 创建一个新会话。
   * @param {{ cwd?: string, sessionFile?: string, forkSession?: boolean, sessionManager?: any, taskId?: string }} opts
   */
  createSession(opts = {}) {
    if (this.disposing) throw new Error("应用正在关闭");
    const taskId = typeof opts.taskId === "string" && opts.taskId.trim()
      ? opts.taskId.trim()
      : (this.activeTaskId || `task-${randomUUID()}`);
    const activation = ++this.activationSequence;
    const previous = this.sessionCreations.get(taskId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this._createOrActivateSession(taskId, activation, opts));
    this.sessionCreations.set(taskId, next);
    const clear = () => {
      if (this.sessionCreations.get(taskId) === next) this.sessionCreations.delete(taskId);
    };
    next.then(clear, clear);
    return next;
  }

  async _createOrActivateSession(taskId, activation, opts) {
    if (this.disposing) throw new Error("应用正在关闭");
    const t0 = Date.now();
    const cwd = path.resolve(opts.cwd || process.cwd());
    const cwdLockKey = await fs.realpath(cwd).catch(() => cwd);
    const existing = this.runtimes.get(taskId);
    const sameFile = this._samePath(opts.sessionFile, existing?.session?.sessionFile);
    if (existing?.session && !existing.disposal && !opts.sessionManager && !opts.forkSession && !opts.forceNew && !opts.refreshMcp
      && (!opts.cwd || this._samePath(cwdLockKey, existing.cwdLockKey)) && (!opts.sessionFile || sameFile)) {
      this._activateRuntime(existing, activation);
      return existing.session;
    }
    if (existing?.isBusy() || existing?.manualCompaction) throw new Error("请先停止当前任务，再更换任务会话");

    // Reserve an existing JSONL before setup so two task IDs cannot append to the same history.
    const source = opts.sessionManager?.getSessionFile?.() ?? (!opts.forkSession && opts.sessionFile ? opts.sessionFile : null);
    const sessionFile = this._isManagedSessionFile(source) ? path.resolve(source) : null;
    const sessionIsReserved = () => sessionFile && [...this.runtimes.values()].some((runtime) => runtime !== existing && this._samePath(runtime.sessionFile, sessionFile));
    if (sessionIsReserved()) throw new Error("此会话已在另一个任务中打开");
    if (existing) await this._disposeRuntime(existing);
    if (sessionIsReserved()) throw new Error("此会话已在另一个任务中打开");
    const runtime = this._createRuntime(taskId, cwd, sessionFile);
    runtime.cwdLockKey = cwdLockKey;
    try {
      const session = await this._initializeTaskSession(runtime, opts, t0);
      this._activateRuntime(runtime, activation);
      return session;
    } catch (error) {
      await this._disposeRuntime(runtime);
      throw error;
    }
  }

  _samePath(left, right) {
    if (!left || !right) return false;
    return path.relative(path.resolve(left), path.resolve(right)) === "";
  }

  async _initializeTaskSession(runtime, opts, t0) {
    const { taskId, cwd, toolScope } = runtime;
    const defaultModelRef = !opts.sessionFile && !opts.sessionManager ? this.currentModelRef : null;
    const defaultThinkingLevel = !opts.sessionFile && !opts.sessionManager ? this.currentThinkingLevel : null;

    // Independent local reads overlap model registry initialization. Permissions
    // must still be loaded before any tool is exposed to the new session.
    const t1 = Date.now();
    const [modelRuntime, enabledMcpServers, enabledSkills, diagram, cuaSettings, paths] = await Promise.all([
      this._ensureRuntime(),
      this.integrations.getEnabledMcpServers(),
      this.integrations.getEnabledSkills(),
      this.getMermaidDiagramSettings(),
      this.getCuaSettings(),
      marketPaths(app.getPath('userData')),
      this._ensureExecutionMode(),
      this._ensurePlanPolicy(),
      this.botService.ensureLoaded(),
    ]);
    const t3 = Date.now();
    runtime.mcpGroup = this._acquireMcpGroup(enabledMcpServers);
    runtime.mcpPending = false;
    runtime.pendingMcpServerIds = [];
    let mcpTools = [];
    if (runtime.mcpGroup) {
      if (runtime.mcpGroup.ready) {
        mcpTools = runtime.mcpGroup.resolvedTools;
      } else {
        const pendingMarker = Symbol("mcp_pending");
        const fastResult = await Promise.race([
          runtime.mcpGroup.tools.catch(() => []),
          new Promise((resolve) => setTimeout(() => resolve(pendingMarker), 160)),
        ]);
        if (fastResult === pendingMarker) {
          runtime.mcpPending = true;
          runtime.pendingMcpServerIds = enabledMcpServers.map((s) => s.id).filter(Boolean);
          mcpTools = [];
        } else {
          mcpTools = Array.isArray(fastResult) ? fastResult : [];
        }
      }
    }
    const t4 = Date.now();
    const skillTools = enabledSkills.length ? createSkillTools(async () => {
      const skills = await this.integrations.getEnabledSkills();
      if (toolScope.skillIds.length === 0) return skills;
      const selected = new Set(toolScope.skillIds);
      return skills.filter((skill) => selected.has(skill.id));
    }) : [];
    const t5 = Date.now();
    toolScope.enabledSkillIds = enabledSkills.map((skill) => skill.id).filter(Boolean);

    const { enabled: mermaidDiagramEnabled } = diagram;
    const cuaEnabled = cuaSettings.enabled && cuaSettings.supported && Boolean(this.cuaService);

    const agentDir = getAgentDir();
    const settingsManager = boundSdkRetries(SettingsManager.create(cwd, agentDir), runtime);
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      additionalExtensionPaths: paths,
      extensionFactories: this.purgeService ? [purgeExtension(this.purgeService)] : [],
      agentDir,
      settingsManager,
      appendSystemPromptOverride: (appendedPrompts) => [
        ...appendedPrompts,
        DESKTOP_RESPONSE_STYLE_SYSTEM_PROMPT,
        ...(cuaEnabled && !this.lazyAutomationTools ? [CUA_SYSTEM_PROMPT] : []),
      ],
    });
    await resourceLoader.reload();
    let sessionManager = opts.sessionManager ?? null;
    const t6 = Date.now();

    const tavilyTool = this._getCachedTavilyTool();
    const mermaidDiagramTool = this._getMermaidDiagramTool();
    const planTools = createPlanTools((update) => {
      this._recordPlanTransition(update, runtime);
      this._emitPlanUpdate(update, runtime);
    });
    const blockedBrowserCalls = new Set();
    const browserAutomationTools = createBrowserAutomationTools(async (action, payload, callId) => {
      if (this.browserOwner !== runtime || runtime.abortRequested) throw new Error("当前任务未持有浏览器");
      if (!this.runBrowserAutomation) throw new Error("浏览器自动化工作区不可用");
      if (runtime.executionMode === "ask" && ["click", "type", "press_key", "scroll"].includes(action)) {
        const approvalId = runtime.browserApprovals.get(callId);
        runtime.browserApprovals.delete(callId);
        const result = approvalId
          ? await this.runBrowserAutomation(action, { ...payload, approvalId }, runtime.taskId)
          : null;
        if (!approvalId || result?.pageChanged) {
          blockedBrowserCalls.add(callId);
          throw new Error("浏览器审批已失效，操作已被阻止。请重新确认页面并发起操作。");
        }
        return result;
      }
      return this.runBrowserAutomation(action, payload, runtime.taskId);
    });
    const browserToolNames = new Set(browserAutomationTools.map((tool) => tool.name));
    const cuaTools = cuaEnabled
      ? createCuaTools(async (action, payload) => {
          if (this.cuaOwner !== runtime || runtime.abortRequested) throw new Error("当前任务未持有电脑操控权限");
          const latestCua = await this.getCuaSettings();
          if (!latestCua.enabled) throw new Error("CUA 电脑操控已在设置中关闭");
          this.cuaOverlay?.show?.({
            title: "苹果Pi 正在操控你的电脑",
            statusText: "正在执行桌面操作…",
            marqueeEnabled: latestCua.marqueeEnabled !== false,
          });
          this.sendToRenderer("cua:state", { active: true, taskId: runtime.taskId, action });
          if (typeof this.cuaService[action] !== "function") throw new Error(`不支持的 CUA 操作：${action}`);
          return this.cuaService[action](payload);
        })
      : [];
    runtime.automationToolsActive = runtime.automationToolsActive ?? { desktop: false, browser: false };
    const cuaToolNames = new Set(cuaTools.map((tool) => tool.name));
    toolScope.browserToolNames = browserToolNames;
    toolScope.cuaToolNames = cuaToolNames;
    const activateAutomationTool = this.lazyAutomationTools
      ? createActivateAutomationToolsTool({
          isCuaEnabled: () => cuaEnabled,
          cuaSystemPrompt: CUA_SYSTEM_PROMPT,
          onActivate: async ({ desktop, browser }) => {
            if (desktop && cuaEnabled) runtime.automationToolsActive.desktop = true;
            if (browser) runtime.automationToolsActive.browser = true;
            this._applyExecutionScope({
              mcpServerIds: toolScope.mcpServerIds,
              skillIds: toolScope.skillIds,
              teamCollab: toolScope.teamCollab,
            }, runtime);
            const active = [
              ...(runtime.automationToolsActive.desktop ? [...cuaToolNames] : []),
              ...(runtime.automationToolsActive.browser ? [...browserToolNames] : []),
            ];
            return {
              desktop: runtime.automationToolsActive.desktop,
              browser: runtime.automationToolsActive.browser,
              tools: active,
            };
          },
        })
      : null;
    const botTools = createBotTools({
      listCallableBots: () => this.botService.listCallableBots(),
      runSubBot: (args) => this._runSubBotSession({ ...args, parentRuntime: runtime }),
    });
    const sshTools = this.sshService
      ? createSshTools({
          getSshController: () => this.sshService,
          getCwd: () => runtime.cwd || this.currentCwd || process.cwd(),
        })
      : [];
    toolScope.sshToolNames = new Set(sshTools.map((tool) => tool.name));
    runtime.sshToolsActive = runtime.sshToolsActive === true;
    const customTools = sortToolsByName([
      ...(this.purgeService ? [createPurgeTool(this.purgeService)] : []),
      ...chooseWebSearchTools({
        searxngEnabled: await this.isSearxngSearchEnabled(),
        tavilyTool,
        searxngTool: this._getCachedSearxngTool(),
      }),
      ...(mermaidDiagramEnabled ? [mermaidDiagramTool] : []),
      ...planTools,
      ...botTools,
      ...(activateAutomationTool ? [activateAutomationTool] : []),
      ...browserAutomationTools,
      ...cuaTools,
      ...sshTools,
      ...skillTools,
      ...mcpTools,
    ]);
    const createWithManager = (manager) => createAgentSession({
      modelRuntime,
      sessionManager: manager,
      cwd,
      agentDir,
      settingsManager,
      resourceLoader,
      customTools,
    });

    if (!sessionManager) {
      if (opts.forkSession && opts.sessionFile) {
        const sourceSessionFile = await this._cloneLegacySessionFile(opts.sessionFile);
        sessionManager = SessionManager.forkFrom(sourceSessionFile, cwd, this.sessionRoot);
      } else if (opts.sessionFile) {
        const sessionFile = await this._cloneLegacySessionFile(opts.sessionFile);
        sessionManager = SessionManager.open(sessionFile, this.sessionRoot, cwd);
      } else {
        sessionManager = SessionManager.create(cwd, this.sessionRoot);
      }
    }
    const { session } = await createWithManager(sessionManager);
    const t7 = Date.now();

    runtime.session = session;
    installRequestContext(session.agent, runtime);
    runtime.sessionFile = session.sessionFile ?? null;
    this.sessionOwners.set(session, runtime);
    for (const tool of mcpTools) {
      const serverId = tool.__applePiMcpServerId;
      if (!serverId) continue;
      const toolNames = toolScope.mcpToolNames.get(serverId) ?? [];
      toolNames.push(tool.name);
      toolScope.mcpToolNames.set(serverId, toolNames);
    }
    const mcpToolNames = new Set(mcpTools.map((tool) => tool.name));
    toolScope.baseToolNames = [...(session.getActiveToolNames?.() ?? [])]
      .filter((name) => !mcpToolNames.has(name))
      .sort((left, right) => left.localeCompare(right));
    this._applyExecutionScope({}, runtime);
    if (runtime.mcpPending && runtime.mcpGroup) {
      runtime.mcpGroup.tools.then((lateTools) => {
        this._attachLateMcpTools(runtime, lateTools);
      }).catch(() => {
        runtime.mcpPending = false;
        runtime.pendingMcpServerIds = [];
      });
    }

    const stream = session.agent.streamFunction;
    const CODEX_QUOTA_REFRESH_INTERVAL_MS = 10 * 60_000;
    const baseStreamWithQuota = (model, context, options) => {
      const activeRun = runtime.runTiming;
      if (activeRun && !activeRun.marks.http_sent) activeRun.marks.http_sent = Date.now();
      const baseOnResponse = (response, responseModel) => {
        if (activeRun && !activeRun.marks.http_connected) activeRun.marks.http_connected = Date.now();
        return options?.onResponse?.(response, responseModel);
      };
      const onResponse = this.providerQuota.observeResponse(model, baseOnResponse);
      const cacheRetention = options?.cacheRetention ?? "short";
      const isCodexQuotaModel = onResponse !== baseOnResponse;
      if (!isCodexQuotaModel) {
        return stream.call(session.agent, model, context, { ...options, onResponse: baseOnResponse, cacheRetention });
      }
      // 优先让 openai-codex 走原生 WebSocket 长连接（auto）；仅在尚未获取额度且距上次探测 >=10 分钟时借用一次 SSE 同步额度头
      const now = Date.now();
      const needsQuotaSeed = !this.providerQuota.snapshot(model)
        && (now - this._codexQuotaLastRefreshAt >= CODEX_QUOTA_REFRESH_INTERVAL_MS);
      let transport = options?.transport || "auto";
      if (needsQuotaSeed && (!options?.transport || options.transport === "auto")) {
        transport = "sse";
        this._codexQuotaLastRefreshAt = now;
      }
      return stream.call(session.agent, model, context, { ...options, onResponse, transport, cacheRetention });
    };
    session.agent.streamFunction = wrapStreamWithWatchdog(baseStreamWithQuota, {
      getTimeouts: () => this.streamTimeouts,
      onSlow: ({ phase, waitMs, timeoutMs }) => {
        this._emitRunStage("waiting_slow", { phase, elapsedSec: Math.round(waitMs / 1000), timeoutSec: timeoutMs / 1000 }, runtime.runTiming);
      },
      onResume: () => this._emitRunStage("stream_resumed", {}, runtime.runTiming),
      onTimeout: ({ phase, waitMs, timeoutMs }) => {
        this._emitRunStage("stream_timeout", { phase, elapsedSec: Math.round(waitMs / 1000), timeoutSec: timeoutMs / 1000 }, runtime.runTiming);
      },
    });

    const extensionBeforeToolCall = session.agent.beforeToolCall;
    session.agent.beforeToolCall = async (context, signal) => {
      if (runtime.abortRequested || signal?.aborted) return { block: true, reason: "用户已停止当前轮执行" };
      const loop = guardToolLoop(runtime, context);
      if (loop) return loop;
      if (context?.toolCall?.name === "bash" && context.args && typeof context.args === "object" && context.args.timeout === undefined) {
        context.args.timeout = DEFAULT_BASH_TIMEOUT_SEC;
      }
      if (!this._isReadOnlyTool(context.toolCall.name) && !isPlanTool(context.toolCall.name)) {
        const repeated = reserveInvocation(runtime, context.toolCall.id);
        if (repeated) return repeated;
      }
      const extensionResult = await extensionBeforeToolCall?.call(session.agent, context, signal);
      if (extensionResult?.block) return extensionResult;
      const planResult = this._handlePlanGate(context, runtime);
      if (planResult?.block) return planResult;
      // The desktop has one webview. Reserve it before approval, including between SDK calls.
      if (browserToolNames.has(context.toolCall.name)) {
        if (!runtime.isBusy() || runtime.abortRequested || signal?.aborted) return { block: true, reason: "任务已停止" };
        if (this.browserOwner && this.browserOwner !== runtime) {
          return { block: true, reason: "内置浏览器正由其他任务使用，请等待该轮完成后再试。" };
        }
        this.browserOwner = runtime;
      }
      if (isCuaTool(context.toolCall.name)) {
        if (!runtime.isBusy() || runtime.abortRequested || signal?.aborted) return { block: true, reason: "任务已停止" };
        if (this.cuaOwner && this.cuaOwner !== runtime) {
          return { block: true, reason: "电脑操控正由其他任务占用，请等待该轮完成后再试。" };
        }
        this.cuaOwner = runtime;
      }
      return this._handleToolApproval(context, signal, runtime);
    };
    const extensionAfterToolCall = session.agent.afterToolCall;
    session.agent.afterToolCall = (context, signal) => {
      if (!blockedBrowserCalls.delete(context.toolCall.id)) runtime.executedToolCallIds.add(context.toolCall.id);
      return extensionAfterToolCall?.call(session.agent, context, signal);
    };

    installTurnControls(session, runtime, () => this.turnJournal);

    if (defaultModelRef) {
      const [providerId, modelId] = this._parseModelRef(defaultModelRef);
      const model = modelRuntime.getModel(providerId, modelId);
      if (model) {
        try {
          await session.setModel(model);
        } catch (e) {
          this.sendToRenderer("agent:error", { taskId, message: `模型 ${defaultModelRef} 设置失败：${e?.message ?? e}` });
        }
      } else {
        this.sendToRenderer("agent:error", { taskId, message: `未找到模型：${defaultModelRef}` });
      }
    }
    syncSessionModel(this, runtime);
    if (defaultThinkingLevel) session.setThinkingLevel(defaultThinkingLevel);
    const t8 = Date.now();

    runtime.unsubscribe = session.subscribe((event) => {
      this._handleSessionEvent(event, runtime);
    });
    console.log(
      `[AgentService.createSession] task=${taskId} total=${t8 - t0}ms | dispose=${t1 - t0} startup=${t3 - t1} ` +
      `mcpTools=${t4 - t3} skillTools=${t5 - t4} sessionManager=${t6 - t5} ` +
      `createAgentSession=${t7 - t6} setModel=${t8 - t7}`
    );
    if (session.model) void this.connectionWarmer.warm(session.model);
    return session;
  }

  _handleSessionEvent(event, runtime) {
    if (event?.type === "agent_start" && runtime.isBusy()) {
      runtime.sentToAgent = true;
      runtime.status = "running";
      this.sendToRenderer("agent:state", this._snapshotState(runtime.taskId));
      if (runtime.abortRequested) runtime.session?.agent.abort();
    }
    const toolResult = event?.type === "message_end" && event.message?.role === "toolResult";
    if (toolResult) {
      // The SDK appends this same message to the session log after notifying subscribers.
      event.message.applePiExecuted = runtime.executedToolCallIds.delete(event.message.toolCallId);
    }
    this._recordSessionTiming(event, runtime);
    this._sendEvent(event, runtime);
  }

  _attachLateMcpTools(runtime, lateTools) {
    if (!runtime || !runtime.mcpPending || !runtime.session || runtime.disposal) return;
    runtime.mcpPending = false;
    runtime.pendingMcpServerIds = [];
    const tools = Array.isArray(lateTools) ? lateTools : [];
    if (!tools.length) return;
    const { session, toolScope } = runtime;
    const existingNames = new Set((session._customTools ?? []).map((t) => t?.name).filter(Boolean));
    let added = false;
    for (const tool of tools) {
      if (!tool?.name || existingNames.has(tool.name)) continue;
      if (Array.isArray(session._customTools)) session._customTools.push(tool);
      existingNames.add(tool.name);
      const serverId = tool.__applePiMcpServerId;
      if (serverId) {
        const list = toolScope.mcpToolNames.get(serverId) ?? [];
        if (!list.includes(tool.name)) list.push(tool.name);
        toolScope.mcpToolNames.set(serverId, list);
      }
      added = true;
    }
    if (added && typeof session._refreshToolRegistry === "function") {
      try {
        session._refreshToolRegistry();
        this._applyExecutionScope({
          mcpServerIds: toolScope.mcpServerIds,
          skillIds: toolScope.skillIds,
          teamCollab: toolScope.teamCollab,
        }, runtime);
      } catch (error) {
        console.warn("[McpRuntime] 后台补挂 MCP 工具失败:", error?.message ?? error);
      }
    }
  }

  /** 发送用户消息 */
  prompt(text, paths = [], scope = {}) {
    const runtime = this._requireAvailableRuntime(scope?.taskId);
    const knownMcpIds = [...new Set([
      ...runtime.toolScope.mcpToolNames.keys(),
      ...(runtime.pendingMcpServerIds ?? []),
    ])];
    const executionScope = {
      teamCollab: this.botService.teamCollabEnabled === true,
      ...normalizeExecutionScope(scope, knownMcpIds, runtime.toolScope.enabledSkillIds),
      queueIfBusy: scope?.queueIfBusy === true,
    };
    const filePaths = Array.isArray(paths) ? paths.filter((value) => typeof value === "string") : [];
    const userText = text?.trim() || "";
    if (this.turnJournal) {
      executionScope.checkpoint = scope.recoveryPoint || {
        text:userText, paths:filePaths, mcpServerIds:executionScope.mcpServerIds, skillIds:executionScope.skillIds,
        teamCollab:executionScope.teamCollab
      };
    }
    const planIntent = classifyPlanIntent(userText, this.planPolicy);
    return this.promptQueue.submit(runtime, executionScope, async (run) => {
      beginIntentTurn(runtime, userText, typeof scope?.originalIntentText === "string" ? scope.originalIntentText : "");
      this._emitRunStage("preparing_attachments", this._getToolScopeMetrics(runtime), run);
      const [
        { fileText, images },
        ,
        { enabled: mermaidEnabled },
        projectReference,
        lateMcpTools,
      ] = await Promise.all([
        this._prepareAttachments(filePaths),
        this.botService.ensureLoaded(),
        this.getMermaidDiagramSettings(),
        loadProjectReference(this.projectMemory, runtime),
        runtime.mcpPending && executionScope.mcpServerIds.length > 0 && runtime.mcpGroup
          ? runtime.mcpGroup.tools.catch(() => [])
          : Promise.resolve(null),
      ]);
      if (runtime.abortRequested) return;
      runtime.projectReference = projectReference;

      this._emitRunStage("applying_tool_scope", this._getToolScopeMetrics(runtime), run);
      if (lateMcpTools) {
        this._attachLateMcpTools(runtime, lateMcpTools);
      }
      let injectDesktopPrompt = false;
      if (this.lazyAutomationTools) {
        const needs = detectAutomationToolNeeds(userText, {
          cuaEnabled: Boolean(runtime.toolScope.cuaToolNames?.size),
          hasBrowserTools: Boolean(runtime.toolScope.browserToolNames?.size),
        });
        if (needs.desktop && !runtime.automationToolsActive.desktop) {
          runtime.automationToolsActive.desktop = true;
          injectDesktopPrompt = true;
        }
        if (needs.browser && !runtime.automationToolsActive.browser) {
          runtime.automationToolsActive.browser = true;
        }
      }
      const sshContextPrompt = await this._loadSshContext(runtime, userText);
      if (scope.recoveryPoint) guardContinuation(runtime, name => this._isReadOnlyTool(name) || isPlanTool(name));
      const appliedScope = this._applyExecutionScope(executionScope, runtime);
      this._emitRunStage("tool_scope_ready", appliedScope, run);
      const promptText = [userText, fileText].filter(Boolean).join("\n\n") || "请查看所附文件。";
      let enforcedPrompt = requiresMermaidDiagram(userText)
        ? `${promptText}${mermaidEnabled ? MERMAID_PROMPT_SUFFIX : MERMAID_CODE_SUFFIX}`
        : promptText;
      enforcedPrompt += createSelectedSkillsConstraint(appliedScope.normalized.skillIds);
      if (injectDesktopPrompt) {
        enforcedPrompt = `${enforcedPrompt}\n\n<apple-pi-cua-active>\n${CUA_SYSTEM_PROMPT}\n</apple-pi-cua-active>`;
      }
      if (appliedScope.normalized.teamCollab) {
        const callableBots = await this.botService.listCallableBots();
        const collabDirective = createBotCollaborationConstraint(callableBots);
        if (collabDirective) enforcedPrompt = `${enforcedPrompt}${collabDirective}`;
      }

      runtime.planGate = null;
      if (planIntent.shouldPlan) {
        const { plan } = this._beginPlanGate(planIntent, runtime);
        enforcedPrompt = `${enforcedPrompt}${createPlanConstraint(plan, planIntent)}`;
      }
      this._emitRunStage("prompt_ready", {
        ...this._getToolScopeMetrics(runtime),
        attachmentCount: Array.isArray(filePaths) ? filePaths.length : 0,
      }, run);
      this._emitRunStage("requesting_model", this._getToolScopeMetrics(runtime), run);
      runtime.sshContextPrompt = sshContextPrompt;
      try {
        await this._promptSession(runtime, enforcedPrompt, images, true);
      } finally {
        runtime.sshContextPrompt = "";
      }
    });
  }

  async _loadSshContext(runtime, userText) {
    if (!this.sshService) return "";
    try {
      const client = this.sshService.getService();
      const saved = await client.listServers().catch(() => []);
      const status = client.status();
      if (status?.connected || saved.length || SSH_INTENT_PATTERN.test(userText)) {
        runtime.sshToolsActive = true;
      }
      return runtime.sshToolsActive ? createSshContextPrompt(status, saved) : "";
    } catch {
      return ""; // SSH 查询失败不影响普通本地对话
    }
  }

  _requireAvailableRuntime(taskId) {
    const runtime = this.getRuntime(taskId);
    if (!runtime?.session || runtime.disposal || this.sessionCreations.has(runtime.taskId) || this.disposing) {
      throw new Error(taskId
        ? `任务 ${taskId} 尚未创建会话，请先打开该任务。`
        : "会话尚未创建，请先调用 createSession()");
    }
    if (runtime.isBusy() || runtime.manualCompaction) {
      throw new Error(runtime.taskId === this.activeTaskId
        ? "Agent 正在处理上一条消息，请等待其停止或完成。"
        : `任务 ${runtime.taskId} 正在运行，不能重复发送。`);
    }
    return runtime;
  }

  async _promptSession(runtime, text, images = [], projectReferenceReady = false) {
    if (runtime.abortRequested) return;
    if (!projectReferenceReady) {
      runtime.projectReference = await loadProjectReference(this.projectMemory, runtime);
      if (runtime.abortRequested) return;
    }
    runtime.sdkInvocation = true;
    try {
      await runtime.session.prompt(text, {
        images: images.length ? images : undefined,
        preflightResult: (accepted) => {
          // The SDK waits for extension, authentication and compaction work before starting its agent.
          if (accepted && runtime.abortRequested) throw new Error("Operation was aborted");
        },
      });
    } finally {
      runtime.sdkInvocation = false;
    }
  }

  async _prepareAttachments(filePaths) {
    if (!Array.isArray(filePaths)) return { fileText: "", images: [] };

    const textParts = [];
    const images = [];
    for (const filePath of filePaths) {
      if (typeof filePath !== "string" || !filePath) continue;
      const stats = await fs.stat(filePath);
      if (!stats.isFile()) throw new Error(`附件不是文件：${filePath}`);

      const extension = path.extname(filePath).toLowerCase();
      const fileName = escapeFileName(filePath);
      const imageMimeType = IMAGE_MIME_TYPES.get(extension);
      if (imageMimeType) {
        if (stats.size > MAX_IMAGE_BYTES) throw new Error(`图片过大：${path.basename(filePath)}，最大支持 10 MB`);
        const data = (await fs.readFile(filePath)).toString("base64");
        images.push({ type: "image", mimeType: imageMimeType, data });
        textParts.push(`<file name="${fileName}"></file>`);
        continue;
      }

      if (TEXT_FILE_EXTENSIONS.has(extension)) {
        if (stats.size > MAX_TEXT_FILE_BYTES) throw new Error(`文本文件过大：${path.basename(filePath)}，最大支持 1 MB`);
        const content = await fs.readFile(filePath, "utf8");
        textParts.push(`<file name="${fileName}">\n${content}\n</file>`);
        continue;
      }

      textParts.push(`<file name="${fileName}">已附加此文件。请使用 read 工具读取该文件内容。</file>`);
    }
    return { fileText: textParts.join("\n"), images };
  }

  /** 为 Bot 构建受能力开关与父任务权限下限约束的隔离会话 */
  async _createIsolatedBotSession({ bot, cwd, parentMode = "auto", parentRuntime }) {
    const modelRuntime = await this._ensureRuntime();
    const resolvedCwd = cwd || this.currentCwd || process.cwd();
    const agentDir = getAgentDir();
    const settingsManager = boundSdkRetries(SettingsManager.create(resolvedCwd, agentDir), parentRuntime);
    const botRole = String(bot?.config?.systemRole || "").trim()
      || `你现在扮演「${bot?.meta?.title || "专长 Bot"}」。${bot?.meta?.description || ""}`;
    const resourceLoader = new DefaultResourceLoader({
      cwd: resolvedCwd,
      additionalExtensionPaths: await marketPaths(app.getPath('userData')),
      agentDir,
      settingsManager,
      appendSystemPromptOverride: (appendedPrompts) => [
        ...appendedPrompts,
        DESKTOP_RESPONSE_STYLE_SYSTEM_PROMPT,
        botRole,
      ],
    });
    await resourceLoader.reload();

    const caps = bot?.piConfig?.capabilities || {};
    const selectedPlugins = Array.isArray(bot?.piConfig?.plugins) ? bot.piConfig.plugins : [];
    const selectedMcpNames = new Set(selectedPlugins.filter((p) => p.kind === "mcp").map((p) => p.name));
    const selectedSkillNames = new Set(selectedPlugins.filter((p) => p.kind === "skill").map((p) => p.name));

    const tavilyTool = this._getCachedTavilyTool();
    const [enabledMcpServers, enabledSkills] = await Promise.all([
      this.integrations.getEnabledMcpServers(),
      this.integrations.getEnabledSkills(),
    ]);
    const matchingSkills = enabledSkills.filter((s) => selectedSkillNames.has(s.name) || selectedSkillNames.has(s.id));
    const skillTools = matchingSkills.length ? createSkillTools(async () => matchingSkills) : [];

    let botMcpTools = [];
    if (selectedMcpNames.size && enabledMcpServers.length) {
      const mcpGroup = this._acquireMcpGroup(enabledMcpServers);
      try {
        const allMcpTools = await (mcpGroup?.tools ?? []);
        botMcpTools = allMcpTools.filter(
          (t) => selectedMcpNames.has(t.__applePiMcpServerId) || selectedMcpNames.has(t.__applePiMcpServerName)
        );
      } catch {}
    }

    let botSshTools = [];
    if (this.sshService) {
      try {
        const sshClient = this.sshService.getService();
        const sshStatus = sshClient.status();
        const savedServers = await sshClient.listServers().catch(() => []);
        if (sshStatus?.connected || savedServers.length > 0) {
          botSshTools = createSshTools({
            getSshController: () => this.sshService,
            getCwd: () => resolvedCwd,
          });
        }
      } catch {}
    }

    const customTools = sortToolsByName([
      ...chooseWebSearchTools({
        webSearchEnabled: Boolean(caps.webSearch),
        searxngEnabled: await this.isSearxngSearchEnabled(),
        tavilyTool,
        searxngTool: this._getCachedSearxngTool(),
      }),
      ...botSshTools,
      ...skillTools,
      ...botMcpTools,
    ]);

    const { session } = await createAgentSession({
      modelRuntime,
      sessionManager: SessionManager.inMemory(resolvedCwd),
      cwd: resolvedCwd,
      agentDir,
      settingsManager,
      resourceLoader,
      customTools,
    });

    const activeNames = [...(session.getActiveToolNames?.() ?? [])];
    const readOnlyParent = parentMode === "read-only";
    const allowedNames = activeNames.filter((name) => {
      if (isBotTool(name)) return false;
      if (SSH_TOOL_NAMES.has(name)) {
        if (SSH_READ_ONLY_TOOL_NAMES.has(name)) return Boolean(caps.terminal || caps.fileOps);
        return Boolean(caps.terminal) && !readOnlyParent;
      }
      if (name === "bash") return Boolean(caps.terminal) && !readOnlyParent;
      if (name === "write" || name === "edit") return Boolean(caps.fileOps) && !readOnlyParent;
      if (name === "read" || name === "grep" || name === "find" || name === "ls") return Boolean(caps.fileOps);
      return true;
    });
    session.setActiveToolsByName(allowedNames);

    const preferredRef = bot?.piConfig?.model || bot?.config?.model || this.currentModelRef || "";
    let appliedModelRef = "";
    if (preferredRef && preferredRef.includes("/")) {
      const [providerId, modelId] = this._parseModelRef(preferredRef);
      const model = modelRuntime.getModel(providerId, modelId);
      if (model) {
        try {
          await session.setModel(model);
          appliedModelRef = preferredRef;
        } catch {}
      }
    }
    if (!appliedModelRef && this.currentModelRef && this.currentModelRef.includes("/")) {
      const [providerId, modelId] = this._parseModelRef(this.currentModelRef);
      const fallbackModel = modelRuntime.getModel(providerId, modelId);
      if (fallbackModel) {
        try {
          await session.setModel(fallbackModel);
          appliedModelRef = this.currentModelRef;
        } catch {}
      }
    }
    if (session.model) session.agent.state.model = modelRuntime.getModel(session.model.provider, session.model.id) ?? session.model;
    const botBaseStream = session.agent.streamFunction;
    session.agent.streamFunction = wrapStreamWithWatchdog((model, context, options) =>
      botBaseStream.call(session.agent, model, context, options), { getTimeouts: () => this.streamTimeouts });
    const preferredEffort = bot?.piConfig?.effort || "";
    if (preferredEffort) {
      try { session.setThinkingLevel(preferredEffort); } catch {}
    }

    // Both standalone and delegated Bot sessions run in memory.
    session.subscribe(event => {
      if (event.type === "message_end" && event.message?.role === "assistant" && event.message.usage) {
        recordBotUsage(this.sessionRoot, event.message.usage).catch(err => console.warn("Bot usage write failed", err.code));
      }
    });
    return { session, appliedModelRef: appliedModelRef || (session.model ? `${session.model.provider}/${session.model.id}` : "") };
  }

  /** 主任务通过 invoke_bot 唤醒专长子 Bot 协同执行 */
  async _runSubBotSession({ bot, task, contextFiles = [], signal, onUpdate, parentRuntime }) {
    const cwd = parentRuntime?.cwd || this.currentCwd || process.cwd();
    const parentMode = parentRuntime?.executionMode ?? this.executionMode ?? "ask";
    const { session, appliedModelRef } = await this._createIsolatedBotSession({ bot, cwd, parentMode, parentRuntime });
    if (signal?.aborted || parentRuntime.abortRequested || parentRuntime.disposal) {
      await session.dispose?.();
      throw new Error("主任务已停止，协作 Bot 随之终止");
    }

    const steps = [];
    const startedAt = Date.now();
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: null };
    const invocationId = randomUUID();
    let partial = false, succeeded = false, hasUsage = false;
    const report = (phase, extra = {}) => this._sendEvent({ type: "sub_bot_progress", invocationId, partial, botId: bot.identifier, botTitle: bot.meta?.title || bot.identifier, phase, elapsedMs: Date.now() - startedAt, usage: hasUsage ? { ...usage } : null, ...extra }, parentRuntime);
    report("start", { modelRef: appliedModelRef });
    let outputText = "";
    const onAbort = () => { try { session.agent?.abort?.(); } catch {} };
    signal?.addEventListener("abort", onAbort, { once: true });

    const prevBeforeTool = session.agent.beforeToolCall;
    session.agent.beforeToolCall = async (ctx, sig) => {
      if (parentRuntime?.abortRequested || signal?.aborted || sig?.aborted) {
        return { block: true, reason: "主任务已停止，协作 Bot 随之终止" };
      }
      if (ctx?.toolCall?.name === "bash" && ctx.args && typeof ctx.args === "object" && ctx.args.timeout === undefined) {
        ctx.args.timeout = DEFAULT_BASH_TIMEOUT_SEC;
      }
      const extRes = await prevBeforeTool?.call(session.agent, ctx, sig);
      if (extRes?.block) return extRes;
      const toolName = String(ctx?.toolCall?.name ?? "");
      if (parentMode === "read-only" && !this._isReadOnlyTool(toolName)) {
        return { block: true, reason: "主任务处于只读模式，协作 Bot 禁止修改或执行命令" };
      }
      const planResult = this._handlePlanGate(ctx, parentRuntime);
      if (planResult?.block) return planResult;
      if (!this._isReadOnlyTool(toolName)) {
        const repeated = reserveInvocation(parentRuntime, ctx.toolCall.id && `bot:${bot.identifier}:${ctx.toolCall.id}`);
        if (repeated) return repeated;
      }
      const approvalSignal = signal && sig ? AbortSignal.any([signal, sig]) : signal ?? sig;
      return this._handleToolApproval(ctx, approvalSignal, parentRuntime);
    };

    installTurnControls(session, parentRuntime, () => this.turnJournal);

    const unsub = session.subscribe((event) => {
      if (event?.type === "message_update") {
        const ae = event.assistantMessageEvent;
        if (ae?.type === "text_delta" && ae.delta) outputText += ae.delta;
      } else if (event?.type === "message_end" && event.message?.role === "assistant") {
        const value = { ...event.message.usage };
        if (!Number.isFinite(value.totalTokens)) {
          if (Number.isFinite(value.input) && Number.isFinite(value.output))
            value.totalTokens = value.input + value.output + (value.cacheRead ?? 0) + (value.cacheWrite ?? 0);
          else partial = true;
        }
        for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
          if (Number.isFinite(value[key]) && value[key] >= 0) { usage[key] += value[key]; if (key === "totalTokens") hasUsage = true; }
        }
        if (Number.isFinite(value.cost?.total) && value.cost.total >= 0) usage.cost = (usage.cost ?? 0) + value.cost.total;
        report("usage");
      } else if (event?.type === "tool_execution_start") {
        const filePath = typeof event.args?.path === "string" ? event.args.path : typeof event.args?.file_path === "string" ? event.args.file_path : null;
        report("tool_start", { toolName: event.toolName, filePath });
        steps.push({ name: event.toolName, filePath, status: "running" });
        try {
          onUpdate?.({
            content: [{ type: "text", text: `Bot「${bot.meta?.title}」正在执行：${event.toolName}` }],
          });
        } catch {}
      } else if (event?.type === "tool_execution_end") {
        const last = [...steps].reverse().find((s) => s.name === event.toolName && s.status === "running");
        if (last) last.status = event.isError ? "error" : "done";
        report("tool_end", { toolName: event.toolName, filePath: last?.filePath ?? null, isError: Boolean(event.isError) });
      }
    });

    try {
      const filesHint = contextFiles.length
        ? `\n\n相关参考文件：\n${contextFiles.map((f) => `- ${f}`).join("\n")}`
        : "";
      const delegatedPrompt = `主 Agent 委派子任务：\n${task}${filesHint}\n\n请直接围绕该子任务给出结构化、可验证的专业结论或执行结果。`;
      let botTimer = null;
      try {
        await Promise.race([
          session.prompt(delegatedPrompt),
          new Promise((_, reject) => {
            botTimer = setTimeout(() => {
              try { session.agent?.abort?.(); } catch {}
              reject(new Error(`协作 Bot「${bot.meta?.title || bot.identifier}」执行超时（超过 ${Math.round(SUB_BOT_TIMEOUT_MS / 1000)} 秒），已自动终止并返回控制权。`));
            }, SUB_BOT_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(botTimer);
      }
      if (!outputText.trim()) {
        const msgs = session.agent?.state?.messages ?? [];
        const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
        if (lastAssistant && Array.isArray(lastAssistant.content)) {
          outputText = lastAssistant.content
            .filter((c) => c?.type === "text" && c.text)
            .map((c) => c.text)
            .join("\n")
            .trim();
        }
      }
      succeeded = true;
      return {
        ok: true,
        botId: bot.identifier,
        botTitle: bot.meta?.title || bot.identifier,
        modelRef: appliedModelRef,
        usage: hasUsage ? { ...usage } : null,
        elapsedMs: Date.now() - startedAt,
        steps,
        result: outputText.trim() || "已完成分析，但未返回文本内容。",
      };
    } finally {
      report("done", { isError: !succeeded });
      signal?.removeEventListener("abort", onAbort);
      try { unsub?.(); } catch {}
      try { await session.dispose?.(); } catch {}
    }
  }

  /** Grok Bot 分栏工作台：右侧直接与指定 Bot 进行真实流式对话 */
  async promptBot({ botId, text, cwd = null } = {}) {
    await Promise.all([this.botService.ensureLoaded(), this._ensureExecutionMode()]);
    const bot = await this.botService.getBot(botId);
    if (!bot) throw new Error(`未找到 Bot：${botId}`);
    const userText = String(text || "").trim();
    if (!userText) throw new Error("请输入消息内容");
    if (this.activeBotRuns.has(botId)) {
      throw new Error(`Bot「${bot.meta?.title}」正在回复中，请稍候或先停止。`);
    }

    const runId = `bot-run-${randomUUID()}`;
    const controller = new AbortController();
    const runState = { runId, botId, controller, session: null, aborted: false };
    this.activeBotRuns.set(botId, runState);


    const emitBot = (payload) => {
      try { this.sendToRenderer("bot:event", { botId, runId, ...payload }); } catch {}
    };

    const resolvedCwd = cwd || this.currentCwd || process.cwd();
    const steps = [];
    let fullText = "";

    try {
      const history = await this.botService.getBotChatHistory(botId);
      await this.botService.appendBotChatMessages(botId, [{ role: "user", text: userText, createdAt: Date.now() }]);
      emitBot({ type: "start", cwd: resolvedCwd });
      const { session, appliedModelRef } = await this._createIsolatedBotSession({
        bot,
        cwd: resolvedCwd,
        parentMode: this.executionMode || "ask",
      });
      runState.session = session;
      if (runState.aborted) {
        await session.dispose?.();
        emitBot({ type: "done", aborted: true, text: "", steps, modelRef: appliedModelRef });
        return { ok: true, aborted: true };
      }

      const botRuntime = { independentBot: true, taskId: `bot:${botId}`, cwd: resolvedCwd, executionMode: this.executionMode || "ask", abortRequested: false, browserApprovals: new Map() };
      const previousBefore = session.agent.beforeToolCall;
      session.agent.beforeToolCall = async (context, signal) => {
        if (runState.aborted || controller.signal.aborted || signal?.aborted) return { block: true, reason: "用户已停止当前轮执行" };
        const prior = await previousBefore?.call(session.agent, context, signal);
        if (prior?.block) return prior;
        const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        return this._handleToolApproval(context, combined, botRuntime);
      };
      installTurnControls(session, botRuntime, () => this.turnJournal);
      const unsub = session.subscribe((event) => {
        if (runState.aborted) return;
        if (event?.type === "message_update") {
          const ae = event.assistantMessageEvent;
          if (ae?.type === "text_delta" && ae.delta) {
            fullText += ae.delta;
            emitBot({ type: "delta", delta: ae.delta });
          } else if (ae?.type === "thinking_delta" && ae.delta) {
            emitBot({ type: "thinking", delta: ae.delta });
          }
        } else if (event?.type === "tool_execution_start") {
          const step = { action: event.toolName, summary: typeof event.args === "object" ? JSON.stringify(event.args).slice(0, 90) : "", status: "running" };
          steps.push(step);
          emitBot({ type: "tool_start", toolName: event.toolName, args: event.args });
        } else if (event?.type === "tool_execution_end") {
          const last = [...steps].reverse().find((s) => s.action === event.toolName && s.status === "running");
          if (last) last.status = event.isError ? "error" : "done";
          emitBot({ type: "tool_end", toolName: event.toolName, isError: Boolean(event.isError) });
        }
      });

      const recentCtx = history.slice(-8).map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.text}`).join("\n");
      const promptWithCtx = recentCtx
        ? `以下是你与用户最近的对话上下文：\n${recentCtx}\n\n用户最新消息：\n${userText}`
        : userText;

      try {
        await session.prompt(promptWithCtx);
      } finally {
        try { unsub?.(); } catch {}
        try { await session.dispose?.(); } catch {}
      }

      const finalText = fullText.trim() || (runState.aborted ? "（已停止生成）" : "已完成处理。");
      const meta = `${appliedModelRef || "默认模型"}${bot.piConfig?.effort ? ` · 推理 ${bot.piConfig.effort}` : ""}`;
      await this.botService.appendBotChatMessages(botId, [{
        role: "assistant",
        text: finalText,
        cwd: resolvedCwd,
        steps,
        meta,
        createdAt: Date.now(),
      }]);
      emitBot({ type: "done", aborted: runState.aborted, text: finalText, steps, meta, modelRef: appliedModelRef, cwd: resolvedCwd });
      return { ok: true, text: finalText, steps, meta, modelRef: appliedModelRef };
    } catch (error) {
      const msg = error?.message || String(error);
      if (!runState.aborted) emitBot({ type: "error", message: msg });
      throw error;
    } finally {
      this.activeBotRuns.delete(botId);
    }
  }

  abortBot(botId) {
    const run = this.activeBotRuns.get(botId);
    if (!run) return { ok: false };
    run.aborted = true;
    try { run.controller.abort(); } catch {}
    try { run.session?.agent?.abort?.(); } catch {}
    return { ok: true };
  }

  /** 中止当前或指定任务的运行 */
  async abort(taskId = null) {
    const runtime = this.getRuntime(taskId);
    if (runtime && this.promptQueue.cancel(runtime)) return { cancelledQueue: true };
    const activePrompt = runtime?.activePrompt;
    if (!activePrompt) return;
    runtime.abortRequested = true;
    runtime.resumeTurn?.();
    this._clearPendingApprovals(runtime);
    if (this.cuaOwner === runtime) {
      this.cuaService?.abortActiveActions?.();
      this._releaseCuaOwner(runtime);
    }
    try {
      if (runtime.sdkInvocation) runtime.session.abortCompaction?.();
      if (runtime.sentToAgent) await runtime.session.abort();
    } finally {
      await activePrompt.catch(() => undefined);
    }
  }

  /** 从上次中断处继续 */
  continue(taskId = null) {
    const runtime = this._requireAvailableRuntime(taskId);
    const lastMessage = runtime.session.agent.state.messages.at(-1);
    const interruptedReply = lastMessage?.role === "assistant" && ["aborted", "error"].includes(lastMessage.stopReason);
    if (!interruptedReply && !["user", "toolResult"].includes(lastMessage?.role)) throw new Error("此任务没有可继续的回复");
    return this.promptQueue.submit(runtime, {}, async (run) => {
      const userText = stripPromptSuffixes(lastUserText(runtime.session.agent.state.messages));
      beginIntentTurn(runtime, userText);
      guardContinuation(runtime, (name) => this._isReadOnlyTool(name) || isPlanTool(name));
      const sshWasActive = runtime.sshToolsActive;
      runtime.sshContextPrompt = await this._loadSshContext(runtime, userText);
      try {
        if (runtime.abortRequested) return;
        if (!sshWasActive && runtime.sshToolsActive) this._applyExecutionScope(runtime.toolScope, runtime);
        this._emitRunStage("requesting_model", this._getToolScopeMetrics(runtime), run);
        if (interruptedReply) {
          await this._promptSession(runtime, '请继续完成上一条任务。先核对工具执行记录和当前状态，勿重复已完成的写入或外部操作。');
        } else {
          runtime.projectReference = await loadProjectReference(this.projectMemory, runtime);
          if (runtime.abortRequested) return;
          await runtime.session.agent.continue();
          await runtime.session.waitForIdle?.();
        }
      } finally {
        runtime.sshContextPrompt = "";
      }
    });
  }

  /** 获取当前状态快照 */
  getState(taskId = null) {
    return this._snapshotState(taskId);
  }

  /** 为侧栏任务切换提供可安全渲染的基础对话文本。 */
  getHistory(taskId = null) {
    const session = this.getRuntime(taskId)?.session;
    const state = session?.agent?.state ?? session?.state;
    return historyFromMessages(state?.messages, stripPromptSuffixes);
  }

  async getHistoryForSessionFile(sessionFile) {
    const target = path.resolve(String(sessionFile ?? ""));
    if (!this._isManagedSessionFile(target)) throw new Error("只能读取本软件管理的会话历史");
    const runtime = [...this.runtimes.values()].find((item) => item.session && this._samePath(item.session.sessionFile, target));
    if (runtime) return this.getHistory(runtime.taskId);
    const raw = await fs.readFile(target, "utf8");
    return historyFromSessionEvents(extractSessionEvents(raw), stripPromptSuffixes);
  }

  getConversationInfo() {
    const state = this._snapshotState();
    return {
      ...this.getSessionInfo(),
      model: state?.model ?? null,
      thinkingLevel: state?.thinkingLevel ?? null,
      messageCount: state?.messageCount ?? 0,
      contextUsage: state?.contextUsage ?? null,
      toolScope: state?.toolScope ?? null,
    };
  }

  getConversationExport(format = "markdown") {
    const history = this.getHistory();
    const normalizedFormat = format === "json" ? "json" : "markdown";
    if (normalizedFormat === "json") {
      return { format: normalizedFormat, content: JSON.stringify({ exportedAt: new Date().toISOString(), ...this.getConversationInfo(), messages: history }, null, 2) };
    }
    const content = history.map((entry) => {
      if (entry.role === "user") return `## 用户\n\n${entry.text}`;
      if (entry.role === "assistant") return `## 助手\n\n${entry.text}`;
      if (entry.role === "thinking") return `> 推理过程\n> ${String(entry.text).replace(/\n/g, "\n> ")}`;
      if (entry.role === "toolCall") return `> 工具调用：\`${entry.name}\`\n\n\`\`\`json\n${JSON.stringify(entry.args ?? {}, null, 2)}\n\`\`\``;
      if (entry.role === "toolResult") return `> 工具结果：\`${entry.name}\`\n\n\`\`\`\n${entry.result ?? ""}\n\`\`\``;
      return "";
    }).filter(Boolean).join("\n\n---\n\n");
    return { format: normalizedFormat, content: `# Pi 对话导出\n\n导出时间：${new Date().toLocaleString()}\n\n${content}` };
  }

  getConversationText(scope = "all") {
    return this.getHistory()
      .filter((entry) => scope !== "assistant" || entry.role === "assistant")
      .map((entry) => {
        if (entry.role === "toolCall") return `[工具调用：${entry.name}]\n${JSON.stringify(entry.args ?? {}, null, 2)}`;
        if (entry.role === "toolResult") return `[工具结果：${entry.name}]\n${entry.result ?? ""}`;
        return entry.text ?? "";
      })
      .filter(Boolean)
      .join("\n\n");
  }

  async compactConversation(taskId = null) {
    const runtime = this._requireAvailableRuntime(taskId);
    const session = runtime.session;
    runtime.manualCompaction = (async () => {
      await this._cancelSoftCompactionForPrompt(runtime);
      if (runtime.disposal) throw new Error("任务会话正在关闭");
      const before = session.getContextUsage?.() ?? null;
      const result = await session.compact(COMPACTION_GUIDANCE);
      const after = session.getContextUsage?.() ?? null;
      return { before, after, summary: result?.summary ?? null };
    })();
    try {
      return await runtime.manualCompaction;
    } finally {
      runtime.manualCompaction = null;
      this.sendToRenderer("agent:state", this._snapshotState(runtime.taskId));
    }
  }

  /** 仅返回任务索引需要的会话定位信息。 */
  getSessionInfo(session = null) {
    const runtime = session ? this.sessionOwners.get(session) : this.getActiveRuntime();
    return {
      taskId: runtime?.taskId ?? null,
      sessionFile: session?.sessionFile ?? runtime?.session?.sessionFile ?? null,
      cwd: runtime?.cwd ?? null,
      runningTasks: this.scheduler.listRunning().map((item) => item.taskId),
    };
  }

  /** 删除 Pi 保存的单个会话文件，仅允许操作默认 sessions 目录中的 JSONL 文件。 */
  async deleteSessionFile(sessionFile) {
    if (typeof sessionFile !== "string" || !sessionFile.trim()) {
      throw new Error("缺少会话文件路径");
    }

    const target = path.resolve(sessionFile);
    const matchingRuntime = [...this.runtimes.values()].find(
      (runtime) => runtime.session && path.resolve(runtime.session.sessionFile ?? "") === target,
    );

    if (!this._isManagedSessionFile(target)) {
      if (matchingRuntime || path.resolve(this.session?.sessionFile ?? "") === target) {
        await this.abort(matchingRuntime?.taskId ?? null);
        await this.disposeSession(matchingRuntime?.taskId ?? null);
      }
      return { ok: true, legacyDetached: true };
    }

    if (matchingRuntime || path.resolve(this.session?.sessionFile ?? "") === target) {
      await this.abort(matchingRuntime?.taskId ?? null);
      await this.disposeSession(matchingRuntime?.taskId ?? null);
    }
    try {
      await fs.mkdir(this.sessionTrashRoot, { recursive: true });
      const trashPath = path.join(this.sessionTrashRoot, `${Date.now()}-${path.basename(target)}`);
      await fs.rename(target, trashPath);
      return { ok: true, trashPath };
    } catch (error) {
      if (error?.code === "ENOENT") return { ok: true, alreadyMissing: true };
      throw error;
    }
  }

  async restoreDeletedSessionFile(trashPath, sessionFile) {
    if (!this._isManagedSessionFile(sessionFile) || typeof trashPath !== "string") return;
    await fs.rename(trashPath, sessionFile).catch(() => {});
  }

  /** 释放会话：不传 taskId 时释放当前焦点；传 taskId 只释放该任务；传 { all: true } 释放全部。 */
  async disposeSession(taskIdOrOptions = null) {
    const options = taskIdOrOptions && typeof taskIdOrOptions === "object" ? taskIdOrOptions : null;
    if (options?.all) {
      this.promptQueue.cancelAll();
      await Promise.allSettled(this.sessionCreations.values());
      await Promise.all([...this.runtimes.values()].map((runtime) => this._disposeRuntime(runtime)));
      this.activeTaskId = null;
      return;
    }

    const taskId = this._resolveTaskId(options ? options.taskId : taskIdOrOptions);
    if (!taskId) return;
    const runtime = this.getRuntime(taskId);
    if (runtime) this.promptQueue.cancel(runtime);
    await this.sessionCreations.get(taskId)?.catch(() => undefined);
    await this._disposeRuntime(this.runtimes.get(taskId));
  }

  async dispose() {
    this.disposing = true;
    if (this._idleEvictTimer) {
      clearInterval(this._idleEvictTimer);
      this._idleEvictTimer = null;
    }
    this.grokLogin?.abort();
    this._releaseCuaOwner();
    const closeDiscovery = this.modelDiscovery.close();
    this.cancelOpenAICodexLogin();
    await this.disposeSession({ all: true });
    this.providerQuota.clear();
    const group = this.mcpToolGroup;
    this.mcpToolGroup = null;
    await Promise.all([closeDiscovery, this._closeUnusedMcpGroup(group), this.mcpRuntime.closeAll()]);
  }

  _snapshotState(taskId = null) {
    const runtime = this.getRuntime(taskId);
    syncSessionModel(this, runtime);
    const session = runtime?.session;
    if (!session) return null;
    const s = session.agent?.state ?? session.state;
    if (!s) return null;
    const rawLevels = session.getAvailableThinkingLevels?.() ?? ["off"];
    const availableThinkingLevels = getEffectiveThinkingLevels(s.model, rawLevels);
    const thinkingLevel = normalizeThinkingLevel(s.model, s.thinkingLevel, availableThinkingLevels);
    const thinkingLevelLabels = getThinkingLevelLabelsForModel(s.model, availableThinkingLevels);
    return {
      taskId: runtime.taskId,
      isStreaming: s.isStreaming,
      model: s.model?.id ?? s.model?.name ?? null,
      modelRef: s.model?.provider && s.model?.id ? this._modelRef(s.model.provider, s.model.id) : null,
      thinkingLevel,
      availableThinkingLevels,
      thinkingLevelLabels,
      messageCount: s.messages?.length ?? 0,
      pendingToolCalls: s.pendingToolCalls ? [...s.pendingToolCalls] : [],
      executionMode: this.executionMode,
      planPolicy: this.planPolicy,
      contextUsage: this._getContextUsage(session),
      providerQuota: this.providerQuota.snapshot(s.model),
      toolScope: this._getToolScopeMetrics(runtime),
      errorMessage: runtime.errorMessage,
      ...recoveryState(runtime.errorMessage),
      ...runtime.queueState(),
      effectiveExecutionMode: runtime.executionMode ?? this.executionMode,
      busy: runtime.isBusy(),
      paused: Boolean(runtime.pauseGate),
      runStatus: runtime.status,
    };
  }

  _getContextUsage(session = null) {
    const target = session ?? this.session;
    const usage = target?.getContextUsage?.();
    const model = target?.model;
    const contextWindow = Number(usage?.contextWindow) > 0
      ? Number(usage.contextWindow)
      : Number(model?.contextWindow) > 0
        ? Number(model.contextWindow)
        : FALLBACK_CONTEXT_WINDOW;
    const tokens = typeof usage?.tokens === "number" ? usage.tokens : NaN;
    const hasTokens = Number.isFinite(tokens) && tokens >= 0;
    const percent = typeof usage?.percent === "number" ? usage.percent : NaN;
    return {
      tokens: hasTokens ? tokens : null,
      contextWindow,
      percent: Number.isFinite(percent) ? percent : hasTokens ? (tokens / contextWindow) * 100 : null,
      softBudget: getSoftContextBudget(contextWindow),
    };
  }
}
