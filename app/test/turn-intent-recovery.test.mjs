import { test } from "node:test";
import assert from "node:assert/strict";
import { beginIntentTurn, boundSdkRetries, guardIntent, guardToolLoop, lastUserText } from "../main/request-recovery.js";

test("resumed intent carries restrictions and a new turn resets loop state", () => {
  const runtime = {};
  beginIntentTurn(runtime, "继续", "请只读检查，不要执行命令");
  assert.deepEqual(runtime.intentRestrictions, { readOnly: true, noCommands: true });
  assert.equal(lastUserText([{ role: "user", content: [{ type: "text", text: "只读" }] }, { role: "assistant" }]), "只读");
  beginIntentTurn(runtime, "正常执行");
  assert.deepEqual(runtime.intentRestrictions, { readOnly: false, noCommands: false });
});

test("identical consecutive tool calls stop and abort after three attempts", () => {
  let aborted = 0;
  const runtime = { session: { agent: { abort: () => aborted++ } } };
  beginIntentTurn(runtime, "");
  const call = { toolCall: { name: "read" }, args: { path: "a" } };
  for (let i = 0; i < 3; i++) assert.equal(guardToolLoop(runtime, call), undefined);
  assert.equal(guardToolLoop(runtime, call).block, true);
  assert.equal(runtime.abortRequested, true);
  assert.equal(aborted, 1);
});

test("SDK retries are bounded and disabled after potentially mutating invocation", () => {
  const runtime = { invocationIds: new Set() };
  const settings = boundSdkRetries({ getRetrySettings: () => ({ enabled: true, maxRetries: 20, baseDelayMs: 10 }), getProviderRetrySettings: () => ({ maxRetries: 8 }) }, runtime);
  assert.equal(settings.getRetrySettings().maxRetries, 2);
  assert.equal(settings.getRetrySettings().enabled, true);
  assert.equal(settings.getProviderRetrySettings().maxRetries, 0);
  runtime.invocationIds.add("write");
  assert.equal(settings.getRetrySettings().enabled, false);
});

test("explicit restrictions block unknown or delegated tools", () => {
  const runtime = { intentRestrictions: { readOnly: true, noCommands: false } };
  const call = (name, readOnlyTool = false, botTool = false) => guardIntent(runtime, name, { readOnlyTool, botTool });
  assert.equal(call("write").block, true);
  assert.equal(call("bash").block, true);
  assert.equal(call("read_custom_command").block, true);
  assert.equal(call("bot", false, true).block, true);
  assert.equal(call("read", true), undefined);
  runtime.intentRestrictions = { readOnly: false, noCommands: true };
  assert.equal(call("bash").block, true);
  assert.equal(call("activate_automation_tools").block, true);
  assert.equal(call("write"), undefined);
});
