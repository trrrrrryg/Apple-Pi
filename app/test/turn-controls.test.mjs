import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createTaskWorktree, getChangeReview, reviewHunk, revertToolEdit } from "../main/change-review-service.js";
import { installTurnControls } from "../main/turn-controls.js";


test("tool edits retain manual work, isolate tasks and hunks, reject stale changes", async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),"pi-turn-"));
  t.after(() => fs.rm(cwd,{recursive:true,force:true}));
  const git = (...args) => execFileSync("git",args,{cwd,windowsHide:true,encoding:"utf8"});
  const file = "有 空格.txt", target = path.join(cwd,file);
  git("init","-q"); git("config","core.autocrlf","false");
  const original = Array.from({length:30},(_,i)=>i+"\n").join("");
  await fs.writeFile(target, original);
  git("add",file); git("-c","user.email=test@example.com","-c","user.name=Test","commit","-qm","start");
  const manual = original.replace("14\n","手动\n");
  await fs.writeFile(target, manual);
  const tool = {name:"write",execute:(_,args)=>fs.writeFile(target,args.content)};
  const runtime = {taskId:"A",cwd,runTiming:{id:"run",startedAt:1}};
  installTurnControls({agent:{state:{tools:[tool]}}},runtime);
  const changed = manual.replace("0\n","a\nb\n").replace("29\n","c\n");
  await tool.execute("x",{path:file,content:changed});
  const review = () => getChangeReview(cwd,"A");
  const [e] = (await review()).edits;
  assert.ok(e);
  await assert.rejects(revertToolEdit(cwd,"B",e.id));
  await revertToolEdit(cwd,"A",e.id,1);
  assert.equal(await fs.readFile(target,"utf8"), manual.replace("0\n","a\nb\n"));
  await revertToolEdit(cwd,"A",(await review()).edits[0].id);
  assert.equal(await fs.readFile(target,"utf8"),manual);
  await tool.execute("y",{path:file,content:changed});
  const next = await review();
  await fs.appendFile(target,"more");
  await assert.rejects(revertToolEdit(cwd,"A",next.edits[0].id));
  await assert.rejects(reviewHunk(cwd,file,next.files[0].revision,1,"stage"));
  await reviewHunk(cwd,file,(await review()).files[0].revision,1,"stage");
  assert.equal(git("show",":"+file),manual);
  const fresh = "new.txt";
  const created = { name:"write", execute:()=>fs.writeFile(path.join(cwd,fresh),"new") };
  const agent = {state:{tools:[created]}};
  installTurnControls({agent},runtime);
  const copy = {...created};
  agent.state.tools=[copy];
  await agent.beforeToolCall({});
  assert.equal(copy.execute,created.execute);
  await copy.execute("z",{path:fresh});
  const added = (await review()).edits.find(e => e.file === fresh);
  assert.ok(added);
  await revertToolEdit(cwd,"A",added.id);
  await assert.rejects(fs.stat(path.join(cwd,fresh)),{code:"ENOENT"});
  const home = await fs.mkdtemp(path.join(os.tmpdir(),"pi-home-"));
  t.after(() => fs.rm(home,{recursive:true,force:true}));
  t.mock.method(os,"homedir",()=>home);
  const tree = await createTaskWorktree(cwd);
  assert.ok(tree.path.startsWith(home + path.sep));
  assert.equal(await fs.readFile(path.join(tree.path,file),"utf8"),original);
  assert.equal(await fs.readFile(target,"utf8"),changed+"more");
});
test("parallel writes serialize; pause resumes or aborts before dispatch", async () => {
  let active=0;
  const make = runtime => {
    const tool={name:"bash",async execute(){assert.equal(++active,1);await new Promise(r=>setTimeout(r,10));active--;}};
    const agent={state:{tools:[tool]}};
    installTurnControls({agent},runtime);
    return tool;
  };
  await Promise.all([make({}).execute(),make({}).execute()]);
  const controller=new AbortController();
  const pending=make({pauseGate:new Promise(()=>{})}).execute("",{},controller.signal);
  controller.abort();
  await assert.rejects(pending,/停止/);
});

test("per-file lanes allow parallel files and order Git barriers",async()=>{
  const {serialWrite} = await import("../main/write-lane.js");
  const log = [];
  const first = serialWrite(async()=>{await new Promise(resolve=>setTimeout(resolve,15));log.push(1)},"same");
  const second = serialWrite(()=>log.push(2),"same");
  const other = serialWrite(()=>log.push(0),"other");
  const git = serialWrite(()=>log.push(3));
  await Promise.all([first,second,other,git,serialWrite(()=>log.push(4),"other")]);
  assert.deepEqual(log,[0,1,2,3,4]);
});

test("installed file tools queue, cancel waiters, and recover from failure", async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-lanes-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
  const started = deferred(), release = deferred(), otherStarted = deferred();
  const calls = [];
  const tool = { name: "write", async execute(id) {
    calls.push(id);
    if (id === "first") { started.resolve(); await release.promise; }
    if (id === "other") otherStarted.resolve();
    if (id === "failure") throw new Error("write failed");
  } };
  installTurnControls({ agent: { state: { tools: [tool] } } }, { cwd });
  const first = tool.execute("first", { path: "a.txt" });
  await started.promise;
  const abort = new AbortController();
  const second = tool.execute("cancelled", { path: "a.txt" }, abort.signal);
  const third = tool.execute("third", { path: "a.txt" });
  const other = tool.execute("other", { path: "b.txt" });
  await otherStarted.promise;
  abort.abort();
  await assert.rejects(second, /停止/);
  assert.deepEqual(calls, ["first", "other"]);
  release.resolve();
  await Promise.all([first, third, other]);
  assert.deepEqual(calls, ["first", "other", "third"]);
  await assert.rejects(tool.execute("failure", { path: "a.txt" }), /write failed/);
  await tool.execute("recovered", { path: "a.txt" });
  assert.equal(calls.at(-1), "recovered");
});
