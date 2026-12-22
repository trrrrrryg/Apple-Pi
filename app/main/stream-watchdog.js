export const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 65_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 75_000;
export const DEFAULT_SLOW_NOTICE_MS = 25_000;

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function buildTimeoutMessage(model, partial, errorMessage) {
  return {
    role: "assistant",
    content: Array.isArray(partial?.content) ? partial.content : [],
    api: partial?.api ?? model?.api ?? "openai-completions",
    provider: partial?.provider ?? model?.provider ?? "unknown",
    model: partial?.model ?? model?.id ?? "unknown",
    usage: partial?.usage ?? emptyUsage(),
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

/**
 * 为 LLM 流式调用包装首包超时 + 流式静默看门狗。
 * - 首包超过 firstEventTimeoutMs 无响应，或流式过程中超过 idleTimeoutMs 无新事件时：
 *   主动中止底层卡死的 HTTP/SSE 连接，并向上游 agent-loop 返回标准 error 事件（带 "Request timed out"），
 *   使 SDK 重试机制或前端“继续”恢复流程能够接管，彻底避免无限期挂起。
 * - 若父级 signal 主动中止（用户点击停止），原样透传，不误报超时。
 */
export function wrapStreamWithWatchdog(baseStreamFn, config = {}) {
  const firstEventTimeoutMs = Math.max(50, Number(config.firstEventTimeoutMs) || DEFAULT_FIRST_EVENT_TIMEOUT_MS);
  const idleTimeoutMs = Math.max(50, Number(config.idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS);
  const slowNoticeMs = Math.max(0, Number(config.slowNoticeMs ?? DEFAULT_SLOW_NOTICE_MS));
  const onSlow = typeof config.onSlow === "function" ? config.onSlow : null;
  const onTimeout = typeof config.onTimeout === "function" ? config.onTimeout : null;

  return async function watchedStreamFunction(model, context, options = {}) {
    const parentSignal = options?.signal;
    const controller = new AbortController();
    let userAborted = Boolean(parentSignal?.aborted);
    const onParentAbort = () => {
      userAborted = true;
      controller.abort(parentSignal.reason ?? new Error("Operation was aborted"));
    };
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort(parentSignal.reason ?? new Error("Operation was aborted"));
      else parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }

    const cleanupParentListener = () => {
      try { parentSignal?.removeEventListener("abort", onParentAbort); } catch {}
    };

    const startedAt = Date.now();
    let lastPartial = null;
    let timedOutResult = null;
    let seenProgress = false;

    const makeTimeoutErrorText = (phase, timeoutMs) => {
      const sec = Math.max(1, Math.round(timeoutMs / 1000));
      return phase === "first_event"
        ? `Request timed out: 模型超过 ${sec} 秒未返回响应，已自动断开卡死连接。`
        : `Request timed out: 模型流式输出中断（超过 ${sec} 秒无新内容），已自动断开连接。`;
    };

    const triggerTimeout = (phase, timeoutMs) => {
      const errorMessage = makeTimeoutErrorText(phase, timeoutMs);
      timedOutResult = buildTimeoutMessage(model, lastPartial, errorMessage);
      try { onTimeout?.({ phase, elapsedMs: Date.now() - startedAt, timeoutMs, message: errorMessage }); } catch {}
      controller.abort(new Error(errorMessage));
      return timedOutResult;
    };

    // 1. 等待底层 streamFunction 返回流对象（防止建连阶段卡死）
    let slowTimer = null;
    let openTimer = null;
    let upstream = null;
    try {
      if (slowNoticeMs > 0 && slowNoticeMs < firstEventTimeoutMs) {
        slowTimer = setTimeout(() => {
          if (!userAborted && !timedOutResult) {
            try { onSlow?.({ phase: "first_event", elapsedMs: Date.now() - startedAt }); } catch {}
          }
        }, slowNoticeMs);
      }
      upstream = await Promise.race([
        Promise.resolve().then(() => baseStreamFn(model, context, { ...options, signal: controller.signal })),
        new Promise((resolve) => {
          openTimer = setTimeout(() => {
            if (!userAborted) triggerTimeout("first_event", firstEventTimeoutMs);
            resolve(null);
          }, firstEventTimeoutMs);
        }),
      ]);
    } catch (error) {
      clearTimeout(slowTimer);
      clearTimeout(openTimer);
      cleanupParentListener();
      throw error;
    } finally {
      clearTimeout(slowTimer);
      clearTimeout(openTimer);
    }

    if (timedOutResult) {
      cleanupParentListener();
      const synthetic = timedOutResult;
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "error", reason: "error", error: synthetic };
        },
        async result() {
          return synthetic;
        },
      };
    }

    // 2. 包装流迭代过程：每个事件都重置静默看门狗
    let finalResolved = null;
    const wrapped = {
      async *[Symbol.asyncIterator]() {
        const iterator = upstream[Symbol.asyncIterator]();
        try {
          while (true) {
            const phase = seenProgress ? "idle" : "first_event";
            const limitMs = seenProgress ? idleTimeoutMs : firstEventTimeoutMs;
            let stepTimer = null;
            let stepSlowTimer = null;
            let stepTimedOut = false;

            if (slowNoticeMs > 0 && slowNoticeMs < limitMs) {
              stepSlowTimer = setTimeout(() => {
                if (!userAborted && !timedOutResult) {
                  try { onSlow?.({ phase, elapsedMs: Date.now() - startedAt }); } catch {}
                }
              }, slowNoticeMs);
            }

            let nextResult;
            try {
              nextResult = await Promise.race([
                iterator.next(),
                new Promise((resolve) => {
                  stepTimer = setTimeout(() => {
                    stepTimedOut = true;
                    resolve({ done: true, value: undefined });
                  }, limitMs);
                }),
              ]);
            } catch (error) {
              if (timedOutResult) {
                yield { type: "error", reason: "error", error: timedOutResult };
                return;
              }
              throw error;
            } finally {
              clearTimeout(stepTimer);
              clearTimeout(stepSlowTimer);
            }

            if (stepTimedOut && !userAborted) {
              const errMsg = triggerTimeout(phase, limitMs);
              finalResolved = errMsg;
              try { iterator.return?.().catch(() => {}); } catch {}
              yield { type: "error", reason: "error", error: errMsg };
              return;
            }

            if (nextResult.done) break;
            const event = nextResult.value;
            if (event?.partial) lastPartial = event.partial;
            if (event?.type && event.type !== "start") seenProgress = true;
            if (event?.type === "done" && event.message) finalResolved = event.message;
            if (event?.type === "error" && event.error) finalResolved = event.error;
            yield event;
          }
        } finally {
          cleanupParentListener();
        }
      },
      async result() {
        if (timedOutResult) return timedOutResult;
        if (finalResolved) return finalResolved;
        if (typeof upstream?.result === "function") return upstream.result();
        return lastPartial;
      },
    };
    return wrapped;
  };
}
