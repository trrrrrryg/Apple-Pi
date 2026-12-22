import { test } from "node:test";
import assert from "node:assert/strict";
import { installTurnControls } from "../main/turn-controls.js";

test("command prohibition blocks approval and direct bash execution", async () => {
  let ran = false;
  const tool = { name: "bash", execute() { ran = true; } };
  const agent = { state: { tools: [tool] } };
  installTurnControls({ agent }, { forbidCommands: true });
  assert.equal((await agent.beforeToolCall({ toolCall: { name: "bash" } })).block, true);
  await assert.rejects(tool.execute("id", {}), /禁止执行命令/);
  assert.equal(ran, false);
});

test("journal runs around writes and rejects execution when preflight fails", async () => {
  const calls = [];
  const tool = { name: "write", execute: async () => { calls.push("execute"); return "ok"; } };
  const runtime = { cwd: process.cwd() };
  const journal = {
    beforeTool: async (_runtime, event) => { calls.push(`before:${event.id}`); },
    afterTool: async (_runtime, event) => { calls.push(`after:${event.result}`); },
  };
  installTurnControls({ agent: { state: { tools: [tool] } } }, runtime, () => journal);
  await tool.execute("one", { path: "test-file" });
  assert.deepEqual(calls, ["before:one", "execute", "after:ok"]);
  journal.beforeTool = async () => { throw new Error("preflight"); };
  await assert.rejects(tool.execute("two", { path: "test-file" }), /preflight/);
  assert.equal(calls.length, 3);
});
