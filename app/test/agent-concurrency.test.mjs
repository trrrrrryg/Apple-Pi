import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "apple-pi-concurrency-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = path.join(root, "pi-settings");
const electron = `data:text/javascript,${encodeURIComponent(`
  export const app = { getPath: () => ${JSON.stringify(root)} };
  export const safeStorage = {};
  export const shell = {};
`)}`;
const electronHook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { shortCircuit: true, url: electron } : next(specifier, context);
  },
});
const { AgentService } = await import("../main/agent-service.js");
electronHook.deregister();

test("prewarm resolves the selected provider and complete model ID before session creation", async () => {
  const model = { provider: "example", id: "family/model" };
  const service = {
    currentModelRef: "example/family/model",
    _parseModelRef: AgentService.prototype._parseModelRef,
    modelRuntime: { getModel(...args) {
      assert.deepEqual(args, [model.provider, model.id]);
      return model;
    }},
    connectionWarmer: { warm: async target => target },
  };
  assert.equal(await AgentService.prototype.prewarmActiveModelConnection.call(service), model);
});

test.after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await fs.rm(root, { recursive: true, force: true });
});

async function fixture(t) {
  const events = [];
  const service = new AgentService((channel, value) => events.push({ channel, value }));
  const releases = [];
  t.after(async () => {
    releases.forEach((release) => release());
    await service.dispose();
  });
  service.planPolicy = "off";
  await service.saveApiKey("openai", "synthetic-concurrency-test-key");
  const [model] = service.modelRuntime.getModels("openai");
  await service.setCurrentModel(`openai/${model.id}`);

  return {
    service,
    events,
    releases,
    async open(taskId, directory = taskId) {
      const cwd = path.join(root, directory);
      await fs.mkdir(cwd, { recursive: true });
      const session = await service.createSession({ taskId, cwd });
      session.agent.streamFunction = (selectedModel) => answer(selectedModel);
      return session;
    },
  };
}

function answer(model, { content = [{ type: "text", text: "Fixture response" }], reason = "stop", signal, releases } = {}) {
  const stream = createAssistantMessageEventStream();
  function finish(stopReason) {
    const message = {
      role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
      stopReason, timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    if (stopReason === "aborted") stream.push({ type: "error", reason: "aborted", error: message });
    else stream.push({ type: "done", reason: stopReason, message });
    stream.end();
  }
  if (releases) {
    releases.push(() => finish(reason));
    signal?.addEventListener("abort", () => finish("aborted"), { once: true });
    if (signal?.aborted) finish("aborted");
  } else {
    finish(reason);
  }
  return stream;
}

async function matching(events, channel, predicate) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const match = events.find((entry) => entry.channel === channel && predicate(entry.value));
    if (match) return match.value;
    await delay(10);
  }
  assert.fail(`Timed out waiting for ${channel}`);
}

test("two non-project chats run concurrently in automatic mode with no explicit cwd", { timeout: 15000 }, async t => {
  const { service, events, releases } = await fixture(t);
  const ids = ["nonproject-a", "nonproject-b"];
  for (const taskId of ids) {
    const session = await service.createSession({ taskId });
    session.agent.streamFunction = (model, _context, { signal }) => answer(model, { signal, releases });
  }
  service.executionMode = "auto";
  const runs = ids.map(taskId => service.prompt("Hello", [], {taskId, queueIfBusy:true}));
  await Promise.all(ids.map(id => matching(events, "agent:event", e => e.taskId === id && e.type === "agent_start")));
  assert.equal(service.scheduler.listRunning().length, 2);
  assert.ok(ids.every(id => !service.getState(id).queued));
  releases.forEach(release => release());
  await Promise.all(runs);
});

test("three SDK sessions run independently across switches and share a project within the global cap", async (t) => {
  const { service, events, releases, open } = await fixture(t);
  const first = await open("first");
  const second = await open("second");
  const third = await open("third", "first");
  await open("fourth");
  for (const session of [first, second, third]) {
    session.agent.streamFunction = (model, _context, { signal }) => answer(model, { signal, releases });
  }

  const firstRun = service.prompt("First task", [], { taskId: "first" });
  const secondRun = service.prompt("Second task", [], { taskId: "second" });
  const thirdRun = service.prompt("Third task", [], { taskId: "third" });
  assert.throws(() => service.prompt("Fourth task", [], { taskId: "fourth" }), /全局并发上限/);
  assert.throws(() => service.continue("second"), /正在运行/);
  await Promise.all(["first", "second", "third"].map((id) => matching(events, "agent:event", (event) => event.taskId === id && event.type === "agent_start")));

  assert.equal(await service.createSession({ taskId: "second" }), second);
  assert.equal(service.getState().taskId, "second");
  const desktop = (session, id) => session.agent.beforeToolCall({
    toolCall: { name: "cua_list_windows", id }, args: {}, messages: [],
  });
  assert.equal((await desktop(first, "desktop-one"))?.block, undefined);
  assert.equal((await desktop(third, "desktop-blocked"))?.block, true);
  await service.abort("first");
  assert.equal((await desktop(third, "desktop-free"))?.block, undefined);
  assert.equal(service.getState("first").runStatus, "cancelled");
  assert.equal(service.getState("second").busy, true);
  assert.equal(service.getState("third").busy, true);
  releases.forEach((release) => release());
  await Promise.all([firstRun, secondRun, thirdRun]);
  assert.equal(service.getState("second").runStatus, "idle");
  assert.equal(service.getState("third").runStatus, "idle");
  assert.equal(service.getHistory("second").find((entry) => entry.role === "user").text, "Second task");
  assert.equal(service.getHistory("third").find((entry) => entry.role === "user").text, "Third task");
  assert.deepEqual(service.getSessionInfo().runningTasks, []);
  assert.throws(() => service.continue("second"), /没有可继续/);
  first.agent.streamFunction = (model) => answer(model);
  await service.continue("first");
  assert.equal(service.getState("first").runStatus, "idle");
});

test("stopping preflight and recovering from a rejected prompt release the targeted task", async (t) => {
  const { service, open, releases } = await fixture(t);
  const session = await open("preflight");
  await open("other");
  const realPrompt = session.prompt.bind(session);
  let reachedPreflight;
  const ready = new Promise((resolve) => { reachedPreflight = resolve; });
  let allowStart;
  const waiting = new Promise((resolve) => { allowStart = resolve; });
  releases.push(allowStart);
  session.prompt = async (_text, options) => {
    reachedPreflight();
    await waiting;
    options.preflightResult(true);
    assert.fail("A cancelled SDK preflight reached the model");
  };
  const run = service.prompt("Pending", [], { taskId: "preflight" });
  await ready;
  assert.equal(service.getState("preflight").runStatus, "starting");
  const stopped = service.abort("preflight");
  allowStart();
  await Promise.all([run, stopped]);
  assert.equal(service.getState("preflight").runStatus, "cancelled");
  assert.equal(service.getState().taskId, "other");
  assert.equal(service.getHistory("preflight").length, 0);

  session.prompt = realPrompt;
  await assert.rejects(service.prompt("Bad file", [path.join(root, "missing")], { taskId: "preflight" }));
  assert.equal(service.getState("preflight").runStatus, "failed");
  assert.equal(service.getState("preflight").busy, false);
  await service.prompt("Retry", [], { taskId: "preflight" });
  assert.equal(service.getState("preflight").runStatus, "idle");
});

test("the shared browser is reserved across approval and released when the owner stops", async (t) => {
  const { service, events, open } = await fixture(t);
  const actions = [];
  service.runBrowserAutomation = async (action, _payload, taskId) => {
    actions.push([taskId, action]);
    return { title: "Fixture" };
  };
  const first = await open("browser-a");
  const second = await open("browser-b");
  function request(session, id, name, args) {
    let calls = 0;
    session.agent.streamFunction = (model) => ++calls === 1
      ? answer(model, { reason: "toolUse", content: [{ type: "toolCall", id, name, arguments: args }] })
      : answer(model);
  }
  request(first, "a", "browser_click", { selector: "button" });
  const run = service.prompt("Click", [], { taskId: "browser-a" });
  await matching(events, "agent:approvalRequested", (event) => event.taskId === "browser-a");
  request(second, "b", "browser_inspect", {});
  await service.prompt("Inspect", [], { taskId: "browser-b" });
  assert.deepEqual(actions, []);
  const denied = service.getHistory("browser-b").find((entry) => entry.role === "toolResult");
  assert.equal(denied.applePiExecuted, false);
  assert.match(denied.result, /其他任务/);
  await service.abort("browser-a");
  await run;
  request(second, "b2", "browser_inspect", {});
  await service.prompt("Inspect again", [], { taskId: "browser-b" });
  assert.deepEqual(actions, [["browser-b", "inspect"]]);
});

test("browser page approvals are scoped to one call and invalidation is recorded as blocked", async (t) => {
  const { service, events, open } = await fixture(t);
  const taskId = "page-approval";
  const session = await open(taskId);
  const dispatched = [];
  for (const phase of ["changed-before-approval", "changed-before-execution", "unchanged"]) {
    let calls = 0;
    session.agent.streamFunction = (model) => ++calls === 1
      ? answer(model, { reason: "toolUse", content: [{ type: "toolCall", id: phase, name: "browser_click", arguments: { selector: "#target" } }] })
      : answer(model);
    service.runBrowserAutomation = async (action, payload, owner) => {
      dispatched.push([owner, action, payload.approvalId]);
      return phase === "changed-before-execution" ? { pageChanged: true } : { action };
    };
    events.length = 0;
    const run = service.prompt(phase, [], { taskId });
    const { approvalId } = await matching(events, "agent:approvalRequested", (event) => event.taskId === taskId);
    const stale = phase === "changed-before-approval";
    assert.ok(service.resolveToolApproval(approvalId, !stale, taskId, stale).ok);
    await run;
    assert.deepEqual(dispatched.splice(0), stale ? [] : [[taskId, "click", approvalId]]);
    assert.ok(service.resolveToolApproval(approvalId, true, taskId).stale);
    const result = service.getHistory(taskId).find((entry) => entry.role === "toolResult" && entry.id === phase);
    assert.equal(result.applePiExecuted, phase === "unchanged");
    assert.equal(result.isError, phase !== "unchanged");
  }
});

test("approvals and executed tool results carry the producing task's identity", async (t) => {
  const { service, events, open } = await fixture(t);
  const pending = await open("pending");
  const approved = await open("approved");
  for (const [session, id] of [[pending, "pending"], [approved, "approved"]]) {
    let calls = 0;
    session.agent.streamFunction = (model) => ++calls === 1
      ? answer(model, { reason: "toolUse", content: [{ type: "toolCall", id: `write-${id}`, name: "write", arguments: { path: "fixture.txt", content: id } }] })
      : answer(model);
  }
  const pendingRun = service.prompt("First approval", [], { taskId: "pending" });
  const approvedRun = service.prompt("Second approval", [], { taskId: "approved" });
  const [first, second] = await Promise.all(["pending", "approved"].map((id) => matching(events, "agent:approvalRequested", (request) => request.taskId === id)));
  assert.equal(service.resolveToolApproval(second.approvalId, true, "pending").stale, true);
  await service.abort("pending");
  assert.equal(service.resolveToolApproval(first.approvalId, true, "pending").stale, true);
  assert.equal(service.resolveToolApproval(second.approvalId, true, "approved").ok, true);
  await Promise.all([pendingRun, approvedRun]);
  assert.equal(await fs.readFile(path.join(root, "approved", "fixture.txt"), "utf8"), "approved");
  await assert.rejects(fs.readFile(path.join(root, "pending", "fixture.txt"), "utf8"), { code: "ENOENT" });
  const results = events.filter((entry) => entry.channel === "agent:event" && entry.value.type === "message_end" && entry.value.message?.role === "toolResult");
  assert.equal(results.find(({ value }) => value.taskId === "approved")?.value.message.applePiExecuted, true);
  assert.equal(results.find(({ value }) => value.taskId === "pending")?.value.message.applePiExecuted, false);
  for (const [taskId, session, executed] of [["pending", pending, false], ["approved", approved, true]]) {
    assert.equal(service.getHistory(taskId).find((entry) => entry.role === "toolResult")?.applePiExecuted, executed);
    const entries = (await fs.readFile(session.sessionFile, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(entries.find((entry) => entry.message?.role === "toolResult")?.message.applePiExecuted, executed);
  }
});
