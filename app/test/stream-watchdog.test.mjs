import test from "node:test";
import assert from "node:assert/strict";
import { wrapStreamWithWatchdog } from "../main/stream-watchdog.js";
import { recoveryState } from "../main/request-recovery.js";

const mockModel = { api: "openai-completions", provider: "demo", id: "demo-model" };

test("summary callers using result alone share the same idle watchdog", { timeout:2000 }, async () => {
  const watched = wrapStreamWithWatchdog(() => ({
    async *[Symbol.asyncIterator]() {
      yield {type:"text_delta", delta:"x"};
      await new Promise(() => {});
    },
    result: () => new Promise(() => {}),
  }), {idleTimeoutMs:60});
  const stream = await watched(mockModel, {});
  const [one, two] = await Promise.all([stream.result(), stream.result()]);
  assert.equal(one, two);
  assert.match(one.errorMessage, /流式输出中断/);
});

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

test("opening and start markers share one first-response deadline", async () => {
  const stages = [];
  const watched = wrapStreamWithWatchdog(async () => {
    await new Promise(resolve => setTimeout(resolve, 85));
    return {
      async *[Symbol.asyncIterator]() {
        yield {type:"start"};
        await new Promise(resolve => setTimeout(resolve, 100));
        yield {type:"done", message:{stopReason:"stop"}};
      },
    };
  }, { firstEventTimeoutMs:145, slowNoticeMs:25,
    onSlow: e => stages.push(e.phase), onTimeout:e => stages.push(e.phase) });
  const stream = await watched(mockModel, {});
  const events = await Array.fromAsync(stream);
  assert.equal(events.at(-1).type, "error");
  assert.deepEqual(stages, ["first_event","first_event"]);
});

test("slow streams recover without truncating content and read limits per request", async () => {
  let limits = { firstEventSec:180, idleSec:300 };
  const seen = [];
  const watched = wrapStreamWithWatchdog(() => ({
    async *[Symbol.asyncIterator]() {
      await new Promise(resolve => setTimeout(resolve, 40));
      yield {type:"thinking_delta", delta:"x"};
      await new Promise(resolve => setTimeout(resolve, 40));
      yield {type:"text_delta", delta:"y"};
      yield {type:"done", message:{stopReason:"stop"}};
    },
  }), { slowNoticeMs:15, getTimeouts:() => limits,
    onSlow:e => seen.push(e.timeoutMs), onResume:e => seen.push(e.phase) });
  const stream = await watched(mockModel, {});
  limits = { firstEventSec:240, idleSec:480 };
  for (const s of [stream, await watched(mockModel, {})]) {
    assert.deepEqual((await Array.fromAsync(s)).map(e => e.type), ["thinking_delta","text_delta","done"]);
  }
  assert.deepEqual(seen,[180000,"first_event",300000,"idle",240000,"first_event",480000,"idle"]);
});

test("cancel interrupts uncooperative open, iterator and result immediately", {timeout:2000}, async () => {
  const never = () => new Promise(() => {});
  for (const stage of ["open","next","result"]) {
    const parent = new AbortController();
    const watched = wrapStreamWithWatchdog(() => stage === "open" ? never() : {
      async *[Symbol.asyncIterator]() { if (stage === "next") await never(); },
      result:never,
    });
    setTimeout(() => parent.abort(), 25);
    const stream = await watched(mockModel, {}, {signal:parent.signal});
    assert.deepEqual(await Array.fromAsync(stream), []);
    assert.equal((await stream.result()).stopReason, "aborted");
  }
});
