import assert from "node:assert/strict";
import test from "node:test";
import { COMPACTION_GUIDANCE, installRequestContext, loadProjectReference } from "../main/request-context.js";
import { boundSdkRetries, recoveryState, reserveInvocation } from "../main/request-recovery.js";
import { TaskRuntime } from "../main/task-runtime.js";

test("summarize earlier long output only, preserving diagnostic lines, attachments and original records", async () => {
  const output = `start${"a".repeat(8_000)}\nERROR: diagnostic\n${"x".repeat(9_000)}end`;
  const image = { type: "image", mimeType: "image/png", data: "fixture" };
  const previous = { role: "toolResult", content: [{ type: "text", text: output }, image], toolCallId: "previous-id" };
  const current = { ...previous, toolCallId: "latest-id" };
  const user = { role: "user", content: [{ type: "text", text: "question" }, image] };
  const history = [previous, user, current];
  const before = structuredClone(history);
  const signal = new AbortController().signal;
  let calls = 0;
  const agent = { transformContext(messages, receivedSignal) {
    assert.equal(receivedSignal, signal);
    calls++;
    return messages;
  } };
  const runtime = { projectReference: "sample reference" };
  installRequestContext(agent, runtime);
  const first = await agent.transformContext(history, signal);
  const text = first[0].content[0].text;
  assert.match(text, /^start/);
  assert.match(text, /end$/);
  assert.match(text, /ERROR: diagnostic/);
  assert.match(text, /previous-id/);
  assert.ok(text.length < 12000);
  assert.equal(first[0].content[1], image);
  assert.equal(first[2], current);
  assert.match(first[1].content[0].text, /sample reference/);
  assert.equal(first[1].content[2], image);
  runtime.projectReference = "";
  const next = await agent.transformContext(history, signal);
  assert.equal(next[0], first[0]);
  assert.equal(next[1], user);
  assert.equal(calls, 2);
  assert.deepEqual(history, before);
  assert.match(COMPACTION_GUIDANCE, /禁止事项/);
});

test("bound references and avoid adding synthetic users when there is no user message", async () => {
  const runtime = { projectReference: "unused" };
  const agent = {};
  installRequestContext(agent, runtime);
  assert.deepEqual(await agent.transformContext([]), []);
  const memory = { forPrompt: async () => "a".repeat(100_000) };
  assert.equal((await loadProjectReference(memory, runtime)).length, 8000);
  assert.equal(await loadProjectReference(null, runtime), "");
});

test("bound SDK backoff per session, honor disabled retry and cancel retries after side effects", () => {
  const runtime = new TaskRuntime("example");
  const saved = { enabled: true, maxRetries: 100, baseDelayMs: 60_000 };
  const manager = boundSdkRetries({
    getRetrySettings: () => saved,
    getProviderRetrySettings: () => ({ maxRetries: 20, timeoutMs: 60000 }),
  }, runtime);
  assert.deepEqual(manager.getRetrySettings(), { enabled: true, maxRetries: 2, baseDelayMs: 5000 });
  assert.deepEqual(manager.getProviderRetrySettings(), { maxRetries: 0, timeoutMs: 60000 });
  assert.equal(saved.maxRetries, 100);
  assert.equal(reserveInvocation(runtime, "write-1"), undefined);
  assert.ok(reserveInvocation(runtime, "write-1").block);
  assert.ok(reserveInvocation(runtime, "").block);
  assert.equal(manager.getRetrySettings().enabled, false);
  runtime.markIdle();
  assert.equal(manager.getRetrySettings().enabled, true);
  saved.enabled = false;
  assert.equal(manager.getRetrySettings().enabled, false);
});

test("recovery categories distinguish account exhaustion from transient rate limiting", () => {
  for (const [error, kind] of [
    ["429 insufficient_quota", "quota"], ["429 Too many requests", "rate_limit"],
    ["401 Unauthorized", "auth"], ["context_length_exceeded", "context"],
    ["ETIMEDOUT", "network"], ["503", "provider"], ["ENOENT", "filesystem"], ["?", "unknown"],
  ]) {
    assert.equal(recoveryState(error).errorKind, kind);
    assert.ok(recoveryState(error).recoveryHint);
  }
  assert.deepEqual(recoveryState(null), { errorKind: null, recoveryHint: null });
});
