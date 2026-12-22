import path from "node:path";

/**
 * TaskRuntime + TaskScheduler
 * 每个任务独立运行单元；调度器负责全局并发限制。
 */

export const TASK_STATUSES = new Set(["idle", "queued", "starting", "running", "failed", "cancelled"]);

export class TaskRuntime {
  /**
   * @param {string} taskId
   * @param {{ cwd?: string, sessionFile?: string|null }} meta
   */
  constructor(taskId, meta = {}) {
    if (!taskId || typeof taskId !== "string") throw new Error("TaskRuntime requires a taskId");
    this.taskId = taskId;
    this.cwd = meta.cwd ? String(meta.cwd) : null;
    this.cwdLockKey = this.cwd;
    this.sessionFile = meta.sessionFile ? String(meta.sessionFile) : null;
    this.session = null;
    this.unsubscribe = null;
    this.activePrompt = null;
    this.disposal = null;
    this.abortRequested = false;
    this.sentToAgent = false;
    this.sdkInvocation = false;
    this.planGate = null;
    this.executionMode = null;
    this.queuePosition = 0;
    this.queueReason = "";
    this.projectReference = "";
    this.invocationIds = new Set();
    this.executedToolCallIds = new Set();
    this.browserApprovals = new Map();
    this.toolScope = { baseToolNames: [], mcpToolNames: new Map(), enabledSkillIds: [], mcpServerIds: [], skillIds: [] };
    this.mcpGroup = null;
    this.softCompaction = { timer: null, promise: null };
    this.manualCompaction = null;
    this.runTiming = null;
    this.status = "idle";
    this.errorMessage = null;
    this.createdAt = Date.now();
    this.lastActiveAt = Date.now();
    this.startedAt = null;
    this.finishedAt = null;
    /** 当前会话是否可能写文件（用于调度） */
    this.writeIntent = true;
  }

  touch() {
    this.lastActiveAt = Date.now();
    return this;
  }

  isBusy() {
    return Boolean(this.activePrompt) || this.status === "queued" || this.status === "running" || this.status === "starting";
  }

  markRunning(writeIntent = true) {
    this.markStarting(writeIntent);
    this.status = "running";
    return this;
  }

  markStarting(writeIntent = true) {
    this.queuePosition = 0;
    this.queueReason = "";
    this.writeIntent = writeIntent !== false;
    this.status = "starting";
    this.startedAt = Date.now();
    this.finishedAt = null;
    this.errorMessage = null;
    return this.touch();
  }

  finish(status, message = null) {
    this.resumeTurn?.();
    this.status = status;
    this.activePrompt = null;
    this.abortRequested = false;
    this.executionMode = null;
    this.queuePosition = 0;
    this.queueReason = "";
    this.projectReference = "";
    this.invocationIds.clear();
    this.executedToolCallIds.clear();
    this.browserApprovals.clear();
    this.errorMessage = status === "failed" ? String(message ?? "unknown error").slice(0, 500) : null;
    this.finishedAt = Date.now();
    return this.touch();
  }

  markIdle() {
    return this.finish("idle");
  }

  markFailed(message) {
    return this.finish("failed", message);
  }

  snapshot() {
    return {
      taskId: this.taskId,
      cwd: this.cwd,
      sessionFile: this.sessionFile,
      status: this.status,
      busy: this.isBusy(),
      ...this.queueState(),
      writeIntent: this.writeIntent,
      errorMessage: this.errorMessage,
      planGate: this.planGate
        ? { planId: this.planGate.planId, refined: Boolean(this.planGate.refined), planOnly: Boolean(this.planGate.planOnly) }
        : null,
      startedAt: this.startedAt,
      lastActiveAt: this.lastActiveAt,
    };
  }

  queueState() {
    return { queued: this.status === "queued", queuePosition: this.queuePosition, queueReason: this.queueReason };
  }
}

// Task slots bound model concurrency. Tool writes are coordinated by write-lane.
export class TaskScheduler {
  /**
   * @param {{ maxRunning?: number }} limits
   */
  constructor(limits = {}) {
    this.maxRunning = clampInt(limits.maxRunning, 1, 5, 3);
    /** @type {Map<string, { cwd: string|null, write: boolean }>} */
    this.running = new Map();
  }

  setMaxRunning(value) {
    this.maxRunning = clampInt(value, 1, 5, this.maxRunning);
    return this.maxRunning;
  }

  /**
   * @param {string} taskId
   * @param {{ cwd?: string|null, write?: boolean }} opts
   * @returns {{ ok: true } | { ok: false, reason: string }}
   */
  tryAcquire(taskId, opts = {}) {
    if (!taskId) return { ok: false, reason: "缺少任务 ID" };
    const write = opts.write !== false;
    const cwd = normalizeCwd(opts.cwd);
    // 同一任务重复 acquire（续跑）视为已占用成功
    if (this.running.has(taskId)) return { ok: true };

    if (this.running.size >= this.maxRunning) {
      return { ok: false, reason: `已达全局并发上限（${this.maxRunning}）。请等待其他任务完成。` };
    }

    this.running.set(taskId, { cwd, write });
    return { ok: true };
  }

  release(taskId) {
    return this.running.delete(taskId);
  }

  isRunning(taskId) {
    return this.running.has(taskId);
  }

  listRunning() {
    return [...this.running.entries()].map(([taskId, meta]) => ({ taskId, ...meta }));
  }

  clear() {
    this.running.clear();
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeCwd(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return null;
  const windowsPath = process.platform === "win32" || /^(?:[a-z]:[\\/]|\\\\)/i.test(cwd);
  const pathApi = windowsPath ? path.win32 : path.posix;
  const resolved = pathApi.resolve(cwd);
  return windowsPath ? resolved.toLowerCase() : resolved;
}
