import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { wrapStreamWithWatchdog } from "../main/stream-watchdog.js";
import { createSshContextPrompt } from "../main/ssh-tools.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "apple-pi-api-queue-"));
const previousDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = path.join(root, "sdk");
const electron = `data:text/javascript,${encodeURIComponent(`
  export const app = { getPath: () => ${JSON.stringify(root)} };
  export const safeStorage = {}, clipboard = {}, dialog = {}, nativeImage = {};
  export const shell = {};
`)}`;
const hook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electron } : next(name, context);
  },
});
const { AgentService } = await import("../main/agent-service.js");
await import("../main/session-ipc.js");
hook.deregister();
test.after(async () => {
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousDir;
  await fs.rm(root, { recursive: true, force: true });
});

async function fixture(t) {
  const states = [];
  const started = [];
  const service = new AgentService((channel, value) => {
    if (channel === "agent:state") states.push(value);
  });
  const gates = new Map();
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    if (!service.disposing) await service.dispose();
  });
  await service.saveApiKey("openai", "temporary-synthetic-key");
  const [model] = service.modelRuntime.getModels("openai");
  await service.setCurrentModel(`openai/${model.id}`);
  service.planPolicy = "off";
  return {
    service, states, started,
    async open(taskId, directory = taskId, wait = false) {
      const cwd = path.join(root, directory);
      await fs.mkdir(cwd, { recursive: true });
      const session = await service.createSession({ taskId, cwd });
      session.agent.streamFunction = () => assert.fail("Unexpected model request");
      if (wait !== "sdk") {
        if (wait) gates.set(taskId, Promise.withResolvers());
        session.prompt = async () => {
          started.push([taskId, service.getState(taskId).effectiveExecutionMode]);
          if (wait) await gates.get(taskId).promise;
        };
      }
      return session;
    },
    send: (taskId) => service.prompt("Hello", [], { taskId, queueIfBusy: true }),
    release: (taskId) => gates.get(taskId).resolve(),
  };
}

test("parallel limit persists, drains on increase, and never interrupts work on decrease", { timeout: 15000 }, async t => {
  const { service, open, send, release } = await fixture(t);
  t.after(() => fs.rm(path.join(root, "task-concurrency.json"), {force:true}));
  assert.equal(service.scheduler.maxRunning, 3);
  for (const invalid of [0, 6, 1.5, "2", null]) assert.throws(() => service.setMaxRunning(invalid));
  assert.equal(service.setMaxRunning(1), 1);
  const restored = new AgentService(() => {});
  assert.equal(restored.scheduler.maxRunning, 1);
  await restored.dispose();
  for (const id of ["one","two","three"]) await open(id, "common", true);
  const first = send("one"), second = send("two");
  assert.equal(service.getState("two").queued, true);
  service.setMaxRunning(5);
  assert.equal(service.getState("two").queued, false);
  service.setMaxRunning(1);
  const third = send("three");
  assert.equal(service.scheduler.listRunning().length, 2);
  release("one"); await first;
  assert.equal(service.getState("three").queued, true);
  release("two"); await second;
  release("three"); await third;
});

test("admit waiting tasks in FIFO order regardless of directory", { timeout: 15000 }, async (t) => {
  const { service, states, started, open, send, release } = await fixture(t);
  service.scheduler.setMaxRunning(2);
  await open("first", "shared", true);
  await open("second", "second", true);
  await open("conflict", "shared", true);
  await open("other");
  await open("last", "shared");
  const first = send("first");
  const second = send("second");
  const conflict = send("conflict");
  const other = send("other");
  const last = send("last");
  assert.equal(service.getState("conflict").busy, true);
  assert.equal(service.getState("other").queuePosition, 2);
  assert.equal(service.getState("last").queuePosition, 3);
  assert.throws(() => send("conflict"), /正在运行/);
  await assert.rejects(service.createSession({ taskId: "other", forceNew: true }), /停止/);
  await service.createSession({ taskId: "second" });
  release("second");
  await second;
  assert.equal(service.getState().taskId, "second");
  assert.equal(service.getState("conflict").queued, false);
  assert.match(service.getState("other").queueReason, /全局/);
  assert.equal(service.getState("last").queuePosition, 2);
  release("first");
  await Promise.all([first, other, last]);
  release("conflict");
  await conflict;
  assert.deepEqual(started.map(([id]) => id), ["first", "second", "conflict", "other", "last"]);
  assert.ok(states.some((s) => s.taskId === "last" && s.queued && s.queuePosition === 1));
  assert.equal(service.getState("last").queuePosition, 0);
  assert.deepEqual(service.getSessionInfo().runningTasks, []);
});

test("abort, dispose and shutdown settle waiting promises without execution", { timeout: 15000 }, async (t) => {
  const { service, started, open, send, release } = await fixture(t);
  service.scheduler.setMaxRunning(1);
  await open("owner", "shared", true);
  for (const id of ["cancel", "close", "shutdown"]) await open(id, "shared");
  const owner = send("owner");
  const waiting = [send("cancel"), send("close"), send("shutdown")];
  assert.deepEqual(await service.abort("cancel"), { cancelledQueue: true });
  assert.equal(service.getState("cancel").runStatus, "cancelled");
  assert.equal(service.getState("cancel").busy, false);
  await service.disposeSession("close");
  assert.equal(service.getState("shutdown").queuePosition, 1);
  const disposing = service.dispose();
  release("owner");
  await Promise.all([owner, disposing]);
  for (const result of await Promise.all(waiting)) assert.deepEqual(result, { cancelledQueue: true });
  assert.ok(started.every(([id]) => id === "owner"));
  assert.equal(service.runtimes.size, 0);
  assert.deepEqual(service.scheduler.listRunning(), []);
});

test("capture permissions, tool selection and attachments at submission, allow concurrent readers", async (t) => {
  const { service, started, open, send, release } = await fixture(t);
  await open("writer", "shared", true);
  await open("reader", "shared");
  await open("waiting", "shared");
  service.executionMode = "auto";
  const writer = send("writer");
  service.executionMode = "read-only";
  await send("reader");
  service.scheduler.setMaxRunning(1);
  service.executionMode = "ask";
  const scope = { queueIfBusy: true, taskId: "waiting", teamCollab: false, mcpServerIds: [] };
  const files = [];
  const pending = service.prompt("Hello", files, scope);
  scope.teamCollab = true;
  files.push(path.join(root, "missing.txt"));
  service.executionMode = "auto";
  release("writer");
  await Promise.all([writer, pending]);
  assert.deepEqual(started.at(-1), ["waiting", "ask"]);
  assert.equal(service.getRuntime("waiting").toolScope.teamCollab, false);
  assert.ok(started.some(([id, mode]) => id === "reader" && mode === "read-only"));
});

test("queued junctions reject changed directory targets and unblock next request", async (t) => {
  const { service, started, open, send, release } = await fixture(t);
  service.scheduler.setMaxRunning(1);
  await open("owner", "real", true);
  const alias = path.join(root, "alias");
  await fs.symlink(path.join(root, "real"), alias, "junction");
  await open("alias");
  await open("successor", "real");
  const owner = send("owner");
  const moved = send("alias");
  const successor = send("successor");
  assert.equal(service.getState("alias").queued, true);
  await fs.unlink(alias);
  await fs.mkdir(alias);
  release("owner");
  await assert.rejects(moved, /目录已改变/);
  await Promise.all([owner, successor]);
  assert.deepEqual(started.map(([id]) => id), ["owner", "successor"]);
});

function reply(model, { error, call } = {}) {
  const stream = createAssistantMessageEventStream();
  const message = {
    role: "assistant", content: [call ?? { type: "text", text: "result" }],
    api: model.api, provider: model.provider, model: model.id,
    stopReason: error ? "error" : call ? "toolUse" : "stop", errorMessage: error, timestamp: Date.now(),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  stream.push(error ? { type: "error", reason: "error", error: message } : { type: "done", reason: message.stopReason, message });
  stream.end();
  return stream;
}

test("project reference refreshes each SDK prompt and never enters stored history", async (t) => {
  const { service, open, send } = await fixture(t);
  const session = await open("reference", "reference", "sdk");
  let reads = 0;
  service.projectMemory = { forPrompt: async (cwd) => cwd === path.join(root, "reference") ? `memory-${++reads}` : "" };
  const requests = [];
  session.agent.streamFunction = (model, context) => {
    requests.push(JSON.stringify(context.messages));
    return reply(model);
  };
  await send("reference");
  await send("reference");
  assert.match(requests[0], /memory-1/);
  assert.doesNotMatch(requests[1], /memory-1/);
  assert.match(requests[1], /memory-2/);
  assert.doesNotMatch(JSON.stringify(service.getHistory()), /memory-/);
  assert.doesNotMatch(await fs.readFile(session.sessionFile, "utf8"), /memory-/);
});

test("SDK SSH context is current and excluded from history and exports", async (t) => {
  const { service, open } = await fixture(t);
  const session = await open("ssh-context", "ssh-context", "sdk");
  const server = { id: "one", name: "fixture", host: "ssh-fixture.example", port: 22, username: "tester", mode: "key" };
  let connected = true;
  service.sshService = { getService: () => ({
    status: () => connected ? { ...server, connected: true } : { connected: false },
    listServers: async () => connected ? [server] : [],
  }) };
  const requests = [];
  session.agent.streamFunction = (model, context) => {
    requests.push(JSON.stringify(context.messages));
    return reply(model);
  };
  await service.prompt("first request", [], { taskId: "ssh-context" });
  assert.match(requests[0], /apple-pi-ssh-context/);
  assert.match(requests[0], /ssh-fixture\.example/);
  assert.doesNotMatch(await fs.readFile(session.sessionFile, "utf8"), /apple-pi-ssh-context|ssh-fixture\.example/);
  for (const content of [JSON.stringify(service.getHistory()), service.getConversationExport("markdown").content, service.getConversationExport("json").content]) {
    assert.doesNotMatch(content, /apple-pi-ssh-context|ssh-fixture\.example/);
    assert.match(content, /first request/);
  }
  connected = false;
  await service.prompt("second request", [], { taskId: "ssh-context" });
  assert.doesNotMatch(requests[1], /apple-pi-ssh-context|ssh-fixture\.example/);
  assert.match(requests[1], /second request/);

  const first = session.agent.state.messages.find(message => message.role === "user");
  const legacy = createSshContextPrompt({ ...server, connected: true }, [server]);
  if (typeof first.content === "string") first.content += `\n\n${legacy}`;
  else first.content[0].text += `\n\n${legacy}`;
  const disk = path.join(service.sessionRoot, 'old-ssh.jsonl');
  const original = JSON.stringify({ type: 'message', message: first });
  await fs.writeFile(disk, original);
  assert.equal((await service.getHistoryForSessionFile(disk))[0].text, 'first request');
  assert.equal(await fs.readFile(disk, 'utf8'), original);
  assert.doesNotMatch(service.getConversationText(), /apple-pi-ssh-context|ssh-fixture\.example/);
  for (const content of [JSON.stringify(service.getHistory()), service.getConversationExport("markdown").content, service.getConversationExport("json").content]) {
    assert.doesNotMatch(content, /apple-pi-ssh-context|ssh-fixture\.example/);
    assert.match(content, /first request/);
  }
});

test('both continuation paths refresh temporary SSH context', async t => {
  const { service, open } = await fixture(t);
  const session = await open('ssh-resume', 'ssh-resume', 'sdk');
  let host = 'initial.example';
  service.sshService = { getService: () => ({
    status: () => ({ host, port: 22, connected: true }), listServers: async () => [],
  }) };
  const requests = [];
  session.agent.streamFunction = (model, context) => {
    requests.push(JSON.stringify(context.messages));
    return reply(model);
  };
  await service.prompt('查看远程服务器', [], { taskId: 'ssh-resume' });
  session.agent.state.messages.at(-1).stopReason = 'aborted';
  host = 'reconnected.example';
  await service.continue('ssh-resume');
  assert.match(requests.at(-1), /reconnected\.example/);
  assert.doesNotMatch(requests.at(-1), /initial\.example/);
  session.agent.state.messages.push({ role: 'user', content: '继续', timestamp: Date.now() });
  host = 'last.example';
  await service.continue('ssh-resume');
  assert.match(requests.at(-1), /last\.example/);
  assert.doesNotMatch(requests.at(-1), /reconnected\.example/);
  assert.equal(service.getRuntime('ssh-resume').sshContextPrompt, '');
});

test('desktop and isolated bots receive reply guidance without adding it to user history', async t => {
  const { service, open } = await fixture(t);
  const session = await open('structured', 'structured', 'sdk');
  const sent = [];
  const capture = (model, context) => {
    const system = context.systemPrompt
      ?? (context.messages ?? [])
        .filter((m) => m.role === 'system')
        .map((m) => {
          const contentText = typeof m.content === 'string'
            ? m.content
            : (m.content ?? []).map((p) => p?.text ?? '').join('\n');
          const sectionText = m.sections && typeof m.sections === 'object'
            ? Object.values(m.sections).map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join('\n')
            : '';
          return [contentText, sectionText].filter(Boolean).join('\n');
        })
        .join('\n');
    const nonSystemMessages = (context.messages ?? []).filter((m) => m.role !== 'system');
    sent.push({ system, messages: JSON.stringify(nonSystemMessages) });
    return reply(model);
  };
  session.agent.streamFunction = capture;
  const expert = { identifier: 'reviewer', config: { systemRole: '独立校对技术文档。' }, meta: { title: '文档排版师' } };
  service.botService.listCallableBots = async () => [expert];
  const text = '能否测试一下智能体团队协作能力';
  await service.prompt(text, [], { taskId: 'structured', teamCollab: true });
  assert.match(sent[0].messages, /文档排版师/);
  assert.match(sent[0].messages, /实际角色/);
  assert.equal(service.getHistory()[0].text, text);
  const prompt = '只返回 JSON，不要添加解释';
  await service.prompt(prompt, [], { taskId: 'structured', teamCollab: false });
  assert.equal(service.getHistory().filter(item => item.role === 'user').at(-1).text, prompt);
  assert.doesNotMatch(service.getConversationExport().content, /team_collaboration_mode|pi-system-instruction|apple-pi-desktop-assistant/);
  const { session: bot } = await service._createIsolatedBotSession({ bot: expert, cwd: path.join(root, 'structured') });
  t.after(() => bot.dispose());
  bot.agent.streamFunction = capture;
  await bot.prompt('校对这份文档');
  assert.equal(sent.length, 3);
  assert.match(sent[2].system, /独立校对技术文档/);
  for (const { system, messages } of sent) {
    assert.match(system, /优先遵循用户指定/);
    assert.match(system, /## 小标题/);
    assert.match(system, /简短表格/);
    assert.match(system, /create_mermaid_diagram/);
    assert.match(system, /每段只讲一个意思/);
    assert.doesNotMatch(messages, /pi-system-instruction|apple-pi-desktop-assistant/);
  }
});

test("stream timeout preferences survive restart and reject invalid or failed writes", async t => {
  const { service } = await fixture(t);
  const defaults = { firstEventSec:180, idleSec:300 };
  const saved = { firstEventSec:240, idleSec:480 };
  const target = service.streamTimeoutPath;
  t.after(() => fs.rm(target, { force:true }));
  assert.deepEqual(service.streamTimeouts, defaults);
  for (const invalid of [null, {}, {firstEventSec:29,idleSec:300}, {firstEventSec:30,idleSec:1801},
    {firstEventSec:30.5,idleSec:60}, {firstEventSec:180,idleSec:"90"}]) {
    assert.throws(() => service.setStreamTimeouts(invalid), /整数/);
  }
  assert.deepEqual(service.setStreamTimeouts(saved), saved);
  const restored = new AgentService(() => {});
  t.after(() => restored.dispose());
  assert.deepEqual(restored.streamTimeouts, saved);
  restored.streamTimeoutPath = path.join(root, "missing-dir", "settings.json");
  assert.throws(() => restored.setStreamTimeouts(defaults), /ENOENT/);
  assert.deepEqual(restored.streamTimeouts, saved);
});

test("SDK retries a stalled model stream but never replays after a write", { timeout:15000 }, async t => {
  const { service, open, send } = await fixture(t);
  const session = await open("stalled", "stalled", "sdk");
  const events = [];
  session.subscribe(e => { if (e.type === "auto_retry_start") events.push(e.attempt); });
  service.executionMode = "auto";
  let attempts = 0;
  const stall = () => ({
    async *[Symbol.asyncIterator]() {
      yield {type:"thinking_delta", delta:"partial"};
      await new Promise(() => {});
    },
  });
  session.agent.streamFunction = wrapStreamWithWatchdog(model =>
    ++attempts === 1 ? stall() : reply(model), {idleTimeoutMs:70});
  await send("stalled");
  assert.equal(attempts, 2);
  assert.deepEqual(events, [1]);
  const call = {type:"toolCall", id:"once", name:"write", arguments:{path:"once.txt", content:"saved"}};
  session.agent.streamFunction = wrapStreamWithWatchdog(model =>
    ++attempts === 3 ? reply(model, {call}) : stall(), {idleTimeoutMs:70});
  await assert.rejects(send("stalled"), /流式输出中断/);
  assert.equal(attempts, 4);
  assert.deepEqual(events, [1]);
  assert.equal(await fs.readFile(path.join(root,"stalled","once.txt"),"utf8"), "saved");
  assert.match(service.getState().recoveryHint, /核对/);
});

test("SDK retries transient failures, but stops after a write with a recovery hint", { timeout: 15000 }, async (t) => {
  const { service, open, send } = await fixture(t);
  const session = await open("retry", "retry", "sdk");
  const error = "503 Server Error: service unavailable";
  service.executionMode = "auto";
  let attempts = 0;
  session.agent.streamFunction = (model) => reply(model, ++attempts === 1 ? { error } : {});
  await send("retry");
  assert.equal(attempts, 2);
  const call = { type: "toolCall", id: "write-once", name: "write", arguments: { path: "test.txt", content: "saved" } };
  session.agent.streamFunction = (model) => reply(model, ++attempts === 3 ? { call } : { error });
  await assert.rejects(send("retry"), /503/);
  assert.equal(attempts, 4);
  assert.equal(await fs.readFile(path.join(root, "retry", "test.txt"), "utf8"), "saved");
  assert.equal(service.getState().errorKind, "provider");
  assert.ok(service.getState().recoveryHint);
  const repeated = { ...call, arguments: { ...call.arguments, content: "unexpected replay" } };
  session.agent.streamFunction = (model) => reply(model, ++attempts === 5 ? { call: repeated } : {});
  await service.continue("retry");
  assert.equal(await fs.readFile(path.join(root, "retry", "test.txt"), "utf8"), "saved");
  const lastResult = service.getHistory().findLast((message) => message.role === "toolResult");
  assert.equal(lastResult.applePiExecuted, false);
  assert.match(lastResult.result, /重复执行/);
});

test("a delegated write uses its parent approval and is cancelled on stop before or during execution", { timeout: 8000 }, async (t) => {
  const { service, open } = await fixture(t);
  await open("parent");
  const parentRuntime = service.getRuntime("parent");
  parentRuntime.executionMode = "ask";
  const controller = new AbortController();
  const approved = Promise.withResolvers();
  service.sendToRenderer = (channel, payload) => {
    if (channel === "agent:approvalRequested") approved.resolve(payload);
  };
  let requests = 0;
  let disposed = 0;
  service._createIsolatedBotSession = async () => ({ session: {
    agent: {},
    subscribe() {},
    async prompt() {
      requests++;
      const decision = await this.agent.beforeToolCall({ toolCall: { name: "write", id: "sub1" } }, new AbortController().signal);
      assert.equal(decision.block, true);
    },
    dispose() { disposed++; },
  } });
  const args = { bot: { identifier: "fake" }, task: "test", parentRuntime, signal: controller.signal };
  const pending = service._runSubBotSession(args);
  const approval = await approved.promise;
  assert.equal(approval.taskId, "parent");
  assert.equal(approval.mode, "ask");
  controller.abort();
  await pending;
  assert.equal(service.pendingApprovals.size, 0);
  await assert.rejects(service._runSubBotSession(args), /已停止/);
  assert.equal(requests, 1);
  assert.equal(disposed, 2);
});

test('desktop checkpoint survives service restart with SDK transcript, constrained continuation and snapshots', {timeout:30000}, async t=>{
  const {TurnJournal}=await import('../main/turn-journal.js');
  const {registerSessionIpc}=await import('../main/session-ipc.js');
  const {service,open}=await fixture(t);
  service.turnJournal=new TurnJournal(root);
  const id='restart-demo';
  const session=await open(id,id,'sdk');
  service.executionMode='auto';
  const call={type:'toolCall',id:'write-test',name:'write',arguments:{path:'report.json',content:'{"ok":true}'}};
  let n=0;
  session.agent.streamFunction=model=>reply(model,++n===1 ? {call}:{error:'503 Server Error'});
  await assert.rejects(service.prompt('请制作报告，不要执行命令',[],{taskId:id}),/503/);
  const file=session.sessionFile;
  const rt=service.getRuntime(id);
  assert.equal(service.turnJournal.review(rt).snapshots[0].verification,'JSON 解析通过');
  await service.dispose();
  const second=await fixture(t);
  const s=second.service;
  s.turnJournal=new TurnJournal(root);
  s.executionMode='auto';
  const handlers={};
  registerSessionIpc({ipcMain:{handle(){}},handleAgent:(k,fn)=>handlers[k]=fn,send(){}});
  const info=await handlers['agent:createSession'](s,null,{taskId:id,cwd:path.join(root,id),sessionFile:file});
  assert.equal(info.resumable,true);
  const restored=s.getRuntime(id);
  let ctx;
  restored.session.agent.streamFunction=(model,c)=>{
    ctx=JSON.stringify(c.messages);
    assert.equal(restored.executionMode,'ask');
    assert.equal(restored.intentRestrictions.noCommands,true);
    return reply(model);
  };
  await handlers['agent:recover'](s,null,id);
  await restored.activePrompt;
  assert.match(ctx,/write-test/);
  assert.match(ctx,/从上次中断处继续/);
  assert.equal(s.turnJournal.record(restored).data.checkpoint,undefined);
  assert.throws(()=>handlers['agent:recover'](s,null,id),/不可继续/);
});


// A dedicated child ends between a successful write and the model's next response.
// The parent starts a new service against the same temporary profile.
test('hard process exit after a real SDK write resumes without a second write', {timeout:25000}, async t=>{
  const {spawnSync}=await import('node:child_process');
  const {TurnJournal}=await import('../main/turn-journal.js');
  const {registerSessionIpc}=await import('../main/session-ipc.js');
  const cwd=path.join(root,'hard-exit');
  await fs.mkdir(cwd,{recursive:true});
  const child=`
    import {registerHooks} from 'node:module';
    import fs from 'node:fs';
    import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
    import {TurnJournal} from './main/turn-journal.js';
    const root=${JSON.stringify(root)}, cwd=${JSON.stringify(cwd)};
    registerHooks({resolve(name,c,next){return name==='electron'?{shortCircuit:true,url:${JSON.stringify(electron)}}:next(name,c)}});
    const {AgentService}=await import('./main/agent-service.js');
    ${reply.toString()}
    const service=new AgentService(()=>{});
    await service.saveApiKey('openai','temporary-synthetic-key');
    const [model]=service.modelRuntime.getModels('openai');
    await service.setCurrentModel('openai/'+model.id);
    service.planPolicy='off';service.executionMode='auto';service.turnJournal=new TurnJournal(root);
    const session=await service.createSession({taskId:'hard',cwd});
    fs.writeFileSync(cwd+'/session.txt', session.sessionFile);
    let n=0;
    session.agent.streamFunction=m=>{
      if(++n===2)process.exit(42);
      return reply(m,{call:{type:'toolCall',id:'before-crash',name:'write',arguments:{path:'out.txt',content:'keep'}}})
    };
    await service.prompt('先写入文件再继续核对',[],{taskId:'hard'});
  `;
  const proc=spawnSync(process.execPath,['--input-type=module','-e',child],{cwd:path.resolve(import.meta.dirname,'..'),timeout:15000,encoding:'utf8'});
  assert.equal(proc.status,42,proc.stderr);
  assert.equal(await fs.readFile(path.join(cwd,'out.txt'),'utf8'),'keep');
  const {service}=await fixture(t);
  service.turnJournal=new TurnJournal(root);
  const hooks={};
  registerSessionIpc({ipcMain:{handle(){}},handleAgent:(k,fn)=>hooks[k]=fn,send(){}});
  const sessionFile=await fs.readFile(path.join(cwd,'session.txt'),'utf8');
  const info=await hooks['agent:createSession'](service,null,{taskId:'hard',cwd,sessionFile});
  assert.equal(info.resumable,true);
  const rt=service.getRuntime('hard');
  assert.equal(rt.isBusy(),false);
  let received;
  rt.session.agent.streamFunction=(m,c)=>{received=JSON.stringify(c.messages);return reply(m);};
  await hooks['agent:recover'](service,null,'hard');
  await rt.activePrompt;
  assert.match(received,/文件验收/);
  assert.match(received,/先写入文件再继续核对/);
  assert.equal(service.turnJournal.review(rt).snapshots.length,1);
  assert.equal(service.turnJournal.record(rt).data.checkpoint,undefined);
});
