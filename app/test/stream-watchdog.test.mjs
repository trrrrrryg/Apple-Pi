import test from "node:test";
import assert from "node:assert/strict";
import { wrapStreamWithWatchdog } from "../main/stream-watchdog.js";
import { recoveryState } from "../main/request-recovery.js";

const mockModel = { api: "openai-completions", provider: "demo", id: "demo-model" };

test("watchdog aborts hung request before first event and emits retryable timeout error", async () => {
  let slowFired = 0;
  let timeoutFired = 0;
  let childAborted = false;

  const hungBase = (_model, _ctx, opts) => {
    opts.signal.addEventListener("abort", () => { childAborted = true; });
    return {
      async *[Symbol.asyncIterator]() {
        await new Promise(() => {}); // Never yields
      },
      async result() {
        await new Promise(() => {});
      },
    };
  };

  const watched = wrapStreamWithWatchdog(hungBase, {
    firstEventTimeoutMs: 120,
    idleTimeoutMs: 120,
    slowNoticeMs: 40,
    onSlow: () => { slowFired += 1; },
    onTimeout: () => { timeoutFired += 1; },
  });

  const stream = await watched(mockModel, {}, {});
  const events = [];
  for await (const ev of stream) events.push(ev);
  const finalMsg = await stream.result();

  assert.equal(childAborted, true);
  assert.ok(slowFired >= 1);
  assert.equal(timeoutFired, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "error");
  assert.equal(finalMsg.stopReason, "error");
  assert.match(finalMsg.errorMessage, /Request timed out/);
  assert.equal(recoveryState(finalMsg.errorMessage).errorKind, "network");
});

test("watchdog resets on progress and aborts mid-stream stalls while keeping partial content", async () => {
  let timeoutPhase = null;
  const partialMsg = {
    role: "assistant",
    content: [{ type: "text", text: "前半段输出" }],
    provider: "demo",
    model: "demo-model",
  };

  const stallMidway = (_model, _ctx, opts) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: partialMsg };
      await new Promise((r) => setTimeout(r, 35));
      yield { type: "text_delta", delta: "前半段输出", partial: partialMsg };
      await new Promise((resolve) => opts.signal.addEventListener("abort", resolve, { once: true }));
    },
    async result() {
      return partialMsg;
    },
  });

  const watched = wrapStreamWithWatchdog(stallMidway, {
    firstEventTimeoutMs: 150,
    idleTimeoutMs: 90,
    slowNoticeMs: 30,
    onTimeout: ({ phase }) => { timeoutPhase = phase; },
  });

  const stream = await watched(mockModel, {}, {});
  const events = [];
  for await (const ev of stream) events.push(ev);
  const finalMsg = await stream.result();

  assert.equal(timeoutPhase, "idle");
  assert.equal(events.at(-1).type, "error");
  assert.equal(finalMsg.stopReason, "error");
  assert.deepEqual(finalMsg.content, partialMsg.content);
  assert.match(finalMsg.errorMessage, /流式输出中断/);
});

test("watchdog passes normal streams through without false timeouts", async () => {
  let timeoutFired = 0;
  const doneMsg = { role: "assistant", content: [{ type: "text", text: "完成" }], stopReason: "stop" };
  const healthyBase = () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: doneMsg };
      await new Promise((r) => setTimeout(r, 20));
      yield { type: "text_delta", delta: "完成", partial: doneMsg };
      yield { type: "done", reason: "stop", message: doneMsg };
    },
    async result() {
      return doneMsg;
    },
  });

  const watched = wrapStreamWithWatchdog(healthyBase, {
    firstEventTimeoutMs: 200,
    idleTimeoutMs: 200,
    slowNoticeMs: 100,
    onTimeout: () => { timeoutFired += 1; },
  });

  const stream = await watched(mockModel, {}, {});
  const types = [];
  for await (const ev of stream) types.push(ev.type);
  assert.deepEqual(types, ["start", "text_delta", "done"]);
  assert.equal(timeoutFired, 0);
  assert.equal((await stream.result()).stopReason, "stop");
});

test("watchdog respects explicit parent abort without reporting timeout", async () => {
  let timeoutFired = 0;
  const parent = new AbortController();
  const waitingBase = (_model, _ctx, opts) => ({
    async *[Symbol.asyncIterator]() {
      await new Promise((resolve) => opts.signal.addEventListener("abort", resolve, { once: true }));
    },
    async result() {
      return { role: "assistant", content: [], stopReason: "aborted" };
    },
  });

  const watched = wrapStreamWithWatchdog(waitingBase, {
    firstEventTimeoutMs: 400,
    idleTimeoutMs: 400,
    slowNoticeMs: 200,
    onTimeout: () => { timeoutFired += 1; },
  });

  const stream = await watched(mockModel, {}, { signal: parent.signal });
  setTimeout(() => parent.abort(new Error("user stopped")), 30);
  const events = [];
  for await (const ev of stream) events.push(ev);

  assert.equal(timeoutFired, 0);
  assert.equal(events.length, 0);
});
