import test from "node:test";
import assert from "node:assert/strict";
import { historyFromMessages } from "../main/session-history.js";
import {
  createTurnUsage, recordTurnUsage, recordToolCall, summarizeTurnUsage,
  historyTurnUsage, formatTurnMetricsText, formatTurnMetricsDetail,
} from "../renderer/turn-metrics.js";

test("one SDK usage per reply, including tools, multiple blocks and empty content", () => {
  const history = historyFromMessages([
    { role: "user", content: "Read" },
    { role: "assistant", content: [{ type: "toolCall", name: "read", id: "a" }], usage: { input: 90, output: 10, reasoning: 4, cacheRead: 30, cacheWrite: 5 } },
    { role: "toolResult", toolName: "read", toolCallId: "a", content: [] },
    { role: "assistant", content: [{ type: "thinking", thinking: "ok" }, { type: "text", text: "A" }, { type: "text", text: "B" }], usage: { totalTokens: 160, input: 140, output: 20, reasoning: 5 } },
    { role: "user", content: "Next" },
    { role: "assistant", content: [], usage: { totalTokens: 176, input: 170, output: 6 } },
  ]);
  const [first, second] = historyTurnUsage(history);
  assert.equal(first.tokens, 295);
  assert.equal(first.deltaTokens, 160);
  assert.equal(first.outputTokens, 30);
  assert.equal(first.toolCallCount, 1);
  assert.equal(second.tokens, 176);
  assert.equal(second.deltaTokens, 16);
  assert.equal(second.toolCallCount, 0);
});

test("separate task metrics and deduplicate results, separating failed and rejected calls", () => {
  const a = createTurnUsage(100);
  const b = createTurnUsage(500);
  recordTurnUsage(a, { totalTokens: 180, input: 140, output: 40 });
  recordTurnUsage(b, { totalTokens: 600, input: 580, output: 20 });
  recordToolCall(a, "1", "read");
  recordToolCall(a, "1", "read", "done");
  recordToolCall(a, "1", "read", "done");
  recordToolCall(a, "2", "read", "error", "missing file");
  recordToolCall(b, "1", "write", "error", [{ text: "用户拒绝执行此操作" }]);
  const first = summarizeTurnUsage(a);
  const second = summarizeTurnUsage(b);
  assert.equal(first.tokens, 180);
  assert.equal(first.deltaTokens, 80);
  assert.equal(first.toolCallCount, 2);
  assert.equal(first.failedToolCount, 1);
  assert.equal(second.blockedToolCount, 1);
  assert.equal(second.toolCallCount, 0);
  assert.equal(second.deltaTokens, 100);
  assert.doesNotMatch(formatTurnMetricsText({ ...second, activeToolCount: 14 }), /14|调用/);
  assert.match(formatTurnMetricsDetail({ ...second, activeToolCount: 14 }), /可用工具 14/);
});

test("an execution marker takes precedence over text and SDK start events", () => {
  const usage = createTurnUsage();
  recordToolCall(usage, "a", "read", "error", "用户拒绝执行此操作", true);
  recordToolCall(usage, "b", "read", "error", "invalid arguments", false);
  recordToolCall(usage, "c", "read");
  const summary = summarizeTurnUsage(usage);
  assert.equal(summary.toolCallCount, 1);
  assert.equal(summary.failedToolCount, 1);
  assert.equal(summary.blockedToolCount, 1);
  assert.equal(summary.pendingToolCount, 1);
});

test("missing data, explicit zero and context reductions do not invent usage", () => {
  const a = createTurnUsage(1000);
  recordTurnUsage(a, null);
  assert.match(formatTurnMetricsText(summarizeTurnUsage(a)), /未返回/);
  recordTurnUsage(a, { totalTokens: 23 });
  assert.equal(summarizeTurnUsage(a).partialUsage, true);
  assert.equal(summarizeTurnUsage(a).deltaTokens, null);
  const b = createTurnUsage(1000);
  recordTurnUsage(b, { totalTokens: 0, input: 0, output: 0 });
  assert.equal(summarizeTurnUsage(b).deltaTokens, null);
  assert.equal(summarizeTurnUsage(b).tokens, 0);
  assert.equal(formatTurnMetricsText({ ...summarizeTurnUsage(b), firstOutputMs: null }), "0 Tokens");
});
