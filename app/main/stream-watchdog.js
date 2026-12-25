export const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 180_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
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
export function validateStreamTimeouts(value) {
  const { firstEventSec, idleSec } = value ?? {};
  if (![firstEventSec, idleSec].every(n => Number.isInteger(n) && n >= 30 && n <= 1800)) {
    throw new Error("首次响应和流式静默时间必须是 30 到 1800 秒之间的整数");
  }
  return { firstEventSec, idleSec };
}

const expired = Symbol("expired");
const cancelled = Symbol("cancelled");

// The first deadline includes opening the transport. Only actual SDK progress
// starts a fresh idle window. Cancellation must work even for a stuck iterator.
export function wrapStreamWithWatchdog(baseStreamFn, config = {}) {
  return async function watchedStreamFunction(model, context, options = {}) {
    const limits = config.getTimeouts?.();
    const firstMs = Math.max(50, limits?.firstEventSec * 1000 || Number(config.firstEventTimeoutMs) || DEFAULT_FIRST_EVENT_TIMEOUT_MS);
    const idleMs = Math.max(50, limits?.idleSec * 1000 || Number(config.idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS);
    const slowMs = Math.max(0, Number(config.slowNoticeMs ?? DEFAULT_SLOW_NOTICE_MS));
    const controller = new AbortController();
    const parent = options.signal;
    const started = performance.now();
    let since = started, phase = "first_event", slow = false, nextNotice = slowMs;
    let partial = null, final = null;
    const limit = () => phase === "first_event" ? firstMs : idleMs;
    function notify(name) {
      const now = performance.now();
      try {
        config[name]?.({ phase, elapsedMs: now - started, waitMs: now - since,
          timeoutMs: limit(), message: final?.errorMessage });
      } catch { /* A status update must not terminate the stream. */ }
    }

    async function waitFor(start) {
      if (parent?.aborted) return cancelled;
      const elapsed = performance.now() - since;
      if (elapsed >= limit()) return expired;
      let timer, notice, stop;
      try {
        const deadline = new Promise(resolve => {
          stop = () => resolve(cancelled);
          parent?.addEventListener("abort", stop, { once:true });
          timer = setTimeout(() => resolve(expired), Math.ceil(limit() - elapsed));
          if (slowMs > 0 && nextNotice < limit() && config.onSlow) {
            const remind = () => {
              slow = true;
              notify("onSlow");
              nextNotice = performance.now() - since + 15000;
              if (nextNotice < limit()) notice = setTimeout(remind, 15000);
            };
            notice = setTimeout(remind, Math.max(0, nextNotice - elapsed));
          }
        });
        return await Promise.race([deadline, start()]);
      } catch (error) {
        if (parent?.aborted) return cancelled;
        throw error;
      } finally {
        clearTimeout(timer);
        clearTimeout(notice);
        parent?.removeEventListener("abort", stop);
      }
    }

    function terminate(outcome) {
      if (outcome === cancelled || parent?.aborted) {
        final = { ...buildTimeoutMessage(model, partial, "Operation was aborted"), stopReason:"aborted" };
        controller.abort(parent?.reason);
        return;
      }
      const sec = Math.max(1, Math.round(limit() / 1000));
      const detail = phase === "first_event" ? `模型超过 ${sec} 秒未返回响应`
        : `模型流式输出中断（连续 ${sec} 秒未收到新内容）`;
      final = buildTimeoutMessage(model, partial, "Request timed out: " + detail + "。");
      notify("onTimeout");
      controller.abort(new Error(final.errorMessage));
    }

    const upstream = await waitFor(() => baseStreamFn(model, context, {
      ...options, signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal,
      // Let the watchdog report the timeout before a provider's idle timer.
      timeoutMs: Math.max(options.timeoutMs || 0, firstMs + idleMs + 5000),
    }));
    if (upstream === expired || upstream === cancelled) terminate(upstream);
    let iterating = false, drain;
    const watched = {
      async *[Symbol.asyncIterator]() {
        iterating = true;
        if (!final) {
          const iterator = upstream[Symbol.asyncIterator]();
          try {
            while (!final) {
              const next = await waitFor(() => iterator.next());
              if (next === expired || next === cancelled) {
                terminate(next);
                break;
              }
              if (next.done) {
                if (typeof upstream.result !== "function") return;
                const result = await waitFor(() => upstream.result());
                if (result !== expired && result !== cancelled) { final = result; return; }
                terminate(result);
                break;
              }
              const event = next.value;
              if (event?.partial) partial = event.partial;
              if (event?.type && event.type !== "start") {
                if (slow && !["done", "error"].includes(event.type)) notify("onResume");
                slow = false;
                nextNotice = slowMs;
                phase = "idle";
                since = performance.now();
              }
              if (event?.type === "done") final = event.message;
              if (event?.type === "error") final = event.error;
              yield event;
              if (final) return;
            }
          } finally {
            if (!final) controller.abort();
            if (controller.signal.aborted) {
              try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch {}
            }
          }
        }
        if (final?.stopReason === "error") yield {type:"error", reason:"error", error:final};
      },
      async result() {
        // SDK compaction requests only result(), without iterating events.
        // Consume through the same deadlines instead of waiting indefinitely.
        if (!final && !iterating && !drain) {
          drain = (async () => {
            for await (const _event of watched) { /* consume for progress */ }
          })();
        }
        if (drain) await drain;
        return final ?? (typeof upstream?.result === "function" ? upstream.result() : partial);
      },
    };
    return watched;
  };
}
