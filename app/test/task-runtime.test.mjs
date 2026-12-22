import assert from "node:assert/strict";
import test from "node:test";
import { TaskRuntime, TaskScheduler } from "../main/task-runtime.js";

test("TaskRuntime tracks busy state and snapshots", () => {
  const runtime = new TaskRuntime("task-a", { cwd: "C:\\proj\\a" });
  assert.equal(runtime.isBusy(), false);
  runtime.markRunning(true);
  assert.equal(runtime.isBusy(), true);
  assert.equal(runtime.status, "running");
  assert.equal(runtime.writeIntent, true);
  const snap = runtime.snapshot();
  assert.equal(snap.taskId, "task-a");
  assert.equal(snap.busy, true);
  runtime.markIdle();
  assert.equal(runtime.isBusy(), false);
  assert.equal(runtime.status, "idle");
});

test("TaskScheduler enforces global concurrency cap", () => {
  const scheduler = new TaskScheduler({ maxRunning: 2 });
  assert.equal(scheduler.tryAcquire("t1", { cwd: "C:\\a", write: true }).ok, true);
  assert.equal(scheduler.tryAcquire("t2", { cwd: "C:\\b", write: true }).ok, true);
  const denied = scheduler.tryAcquire("t3", { cwd: "C:\\c", write: true });
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /全局并发上限/);
  scheduler.release("t1");
  assert.equal(scheduler.tryAcquire("t3", { cwd: "C:\\c", write: true }).ok, true);
});

test("TaskScheduler admits concurrent tasks in the same cwd", () => {
  const scheduler = new TaskScheduler({ maxRunning: 5 });
  assert.equal(scheduler.tryAcquire("w1", { cwd: "C:\\same", write: true }).ok, true);
  assert.equal(scheduler.tryAcquire("w2", { cwd: "C:\\same\\", write: true }).ok, true);
  assert.equal(scheduler.tryAcquire("r1", { cwd: "C:\\same", write: false }).ok, true);
  // 不同目录可并行
  assert.equal(scheduler.tryAcquire("w3", { cwd: "C:\\other", write: true }).ok, true);
});

test("TaskScheduler treats repeated acquire of the same task as success", () => {
  const scheduler = new TaskScheduler({ maxRunning: 1 });
  assert.equal(scheduler.tryAcquire("same", { cwd: "C:\\x", write: true }).ok, true);
  assert.equal(scheduler.tryAcquire("same", { cwd: "C:\\x", write: true }).ok, true);
  assert.equal(scheduler.listRunning().length, 1);
});

test("plan tool detection stays explicit for plan gate", async () => {
  const { isPlanTool } = await import("../main/plan-tools.js");
  assert.equal(isPlanTool("plan_create"), true);
  assert.equal(isPlanTool("plan_update"), true);
  assert.equal(isPlanTool("plan_replan"), true);
  assert.equal(isPlanTool("write"), false);
});
