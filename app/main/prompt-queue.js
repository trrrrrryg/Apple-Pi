import { realpath } from "node:fs/promises";

// A queued turn may lose privileges while waiting, but may never gain any.
function restrictiveMode(previous, current) {
  if (previous === "read-only" || current === "read-only") return "read-only";
  return previous === "auto" && current === "auto" ? "auto" : "ask";
}

export class PromptQueue {
  #pending = new Map();

  constructor(service) {
    this.service = service;
  }

  submit(runtime, scope, execute) {
    const service = this.service;
    const mode = scope.checkpoint?.resuming
      ? restrictiveMode(scope.checkpoint.mode === 'read-only' ? 'read-only' : 'ask', service.executionMode)
      : service.executionMode;
    const request = { runtime, mode, scope, execute };
    const acquired = this.#acquire(request);
    if (acquired.ok) return this.#start(request, false);
    if (scope.queueIfBusy !== true) throw new Error(acquired.reason);

    const { promise, resolve, reject } = Promise.withResolvers();
    this.#pending.set(runtime.taskId, { ...request, resolve, reject });
    runtime.activePrompt = promise;
    runtime.status = "queued";
    runtime.startedAt = runtime.finishedAt = null;
    runtime.errorMessage = null;
    runtime.executionMode = mode;
    runtime.writeIntent = mode !== "read-only";
    runtime.queuePosition = this.#pending.size;
    runtime.queueReason = acquired.reason;
    runtime.touch();
    this.#notify(runtime);
    return promise;
  }

  #notify(runtime) {
    try {
      this.service.sendToRenderer("agent:state", this.service.getState(runtime.taskId));
    } catch (error) {
      console.warn("Task state notification failed:", error?.message);
    }
  }

  #acquire(request) {
    const { runtime } = request;
    request.mode = restrictiveMode(request.mode, this.service.executionMode);
    return this.service.scheduler.tryAcquire(runtime.taskId, {
      cwd: runtime.cwdLockKey,
      write: request.mode !== "read-only",
    });
  }

  cancel(runtime, drain = true) {
    const request = this.#pending.get(runtime.taskId);
    if (!request || request.runtime !== runtime) return false;
    this.#pending.delete(runtime.taskId);
    runtime.finish("cancelled");
    request.resolve({ cancelledQueue: true });
    this.#notify(runtime);
    if (drain) this.drain();
    return true;
  }

  cancelAll() {
    for (const { runtime } of this.#pending.values()) this.cancel(runtime, false);
  }

  drain() {
    // Reserve slots synchronously in insertion order.
    const service = this.service;
    let position = 0;
    for (const [taskId, request] of this.#pending) {
      const { runtime } = request;
      if (service.disposing || runtime.disposal || service.getRuntime(taskId) !== runtime) {
        this.cancel(runtime, false);
        continue;
      }
      const acquired = this.#acquire(request);
      if (acquired.ok) {
        this.#pending.delete(taskId);
        this.#start(request, true).then(request.resolve, request.reject);
        continue;
      }
      position++;
      if (runtime.queuePosition === position && runtime.queueReason === acquired.reason && runtime.executionMode === request.mode) continue;
      runtime.queuePosition = position;
      runtime.queueReason = acquired.reason;
      runtime.executionMode = request.mode;
      runtime.writeIntent = request.mode !== "read-only";
      this.#notify(runtime);
    }
  }

  #start(request, waited) {
    const { runtime, mode } = request;
    runtime.executionMode = mode;
    runtime.markStarting(mode !== "read-only");
    const promise = Promise.resolve().then(() => this.#execute(request, waited));
    runtime.activePrompt = promise;
    this.#notify(runtime);
    return promise;
  }

  async #execute({ runtime, scope, execute }, waited) {
    const service = this.service;
    let error = null;
    try {
      runtime.manualStop = false;
      runtime.journalRequest = scope.checkpoint;
      runtime.journalTurn = Date.now();
      service.turnJournal?.start(runtime);
      const run = service._startRunTiming(scope, runtime);
      await service._cancelSoftCompactionForPrompt(runtime);
      if (waited && !service._samePath(await realpath(runtime.cwd), runtime.cwdLockKey)) {
        throw new Error("排队期间项目目录已改变，请重新打开任务后发送。");
      }
      if (service.disposing || runtime.disposal) runtime.abortRequested = true;
      if (!runtime.abortRequested) {
        await execute(run);
        const message = runtime.session.agent?.state?.errorMessage;
        if (message && !runtime.abortRequested && runtime.sentToAgent) throw new Error(message);
      }
    } catch (failure) {
      if (!runtime.abortRequested) {
        error = failure;
        throw failure;
      }
    } finally {
      const cancelled = runtime.abortRequested;
      const outcome = cancelled ? "aborted" : error ? "failed" : "completed";
      try { service.turnJournal?.finish(runtime, outcome, error); }
      catch (e) { console.warn('无法更新任务记录', e.code); }
      runtime.sentToAgent = false;
      runtime.forbidCommands = false;
      service._clearPendingApprovals(runtime);
      if (service.browserOwner === runtime) service.browserOwner = null;
      service._releaseCuaOwner?.(runtime);
      service.scheduler.release(runtime.taskId);
      runtime.finish(cancelled ? "cancelled" : error ? "failed" : "idle", error?.message ?? error);
      try {
        if (cancelled || error) {
          service._blockPlanItemOnToolFailure("", cancelled ? "用户已停止当前轮执行" : error?.message, runtime);
        } else {
          runtime.planGate = null;
        }
        service._finishRunTiming(outcome, runtime);
        this.#notify(runtime);
        if (outcome === "completed") service._scheduleSoftCompaction(runtime);
      } finally {
        this.drain();
      }
    }
  }
}
