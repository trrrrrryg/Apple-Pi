import test from "node:test";
import assert from "node:assert/strict";
import { ConnectionWarmer, resolveWarmupOrigin } from "../main/connection-warmer.js";
import {
  ACTIVATE_AUTOMATION_TOOLS_NAME,
  createActivateAutomationToolsTool,
  detectAutomationToolNeeds,
} from "../main/automation-tool-router.js";

test("resolveWarmupOrigin extracts safe remote/HTTPS origins and skips plain HTTP loopback", () => {
  assert.equal(resolveWarmupOrigin({ provider: "openai-codex" }), "https://chatgpt.com");
  assert.equal(resolveWarmupOrigin({ provider: "deepseek" }), "https://api.deepseek.com");
  assert.equal(resolveWarmupOrigin({ provider: "custom-relay", baseUrl: "https://relay.example.com/v1" }), "https://relay.example.com");
  assert.equal(resolveWarmupOrigin({ provider: "custom-magpie", baseUrl: "http://127.0.0.1:3425/v1" }), null);
  assert.equal(resolveWarmupOrigin("file:///C:/secret.txt"), null);
  assert.equal(resolveWarmupOrigin(null), null);
});

test("ConnectionWarmer deduplicates concurrent calls, honors cooldown, and sends no auth headers", async () => {
  let clock = 10_000;
  const calls = [];
  let releaseFirst;
  const warmer = new ConnectionWarmer({
    now: () => clock,
    cooldownMs: 25_000,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 1) {
        await new Promise((resolve) => { releaseFirst = resolve; });
      }
      clock += 42;
      return { status: 405 };
    },
  });

  const p1 = warmer.warm({ provider: "custom-relay", baseUrl: "https://relay.example.com/v1" });
  const p2 = warmer.warm({ provider: "custom-relay", baseUrl: "https://relay.example.com/v1/chat/completions" });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://relay.example.com");
  assert.equal(calls[0].init.method, "HEAD");
  assert.equal(calls[0].init.headers, undefined);
  assert.equal(r1.ok, true);
  assert.equal(r1.skipped, false);
  assert.equal(r1.elapsedMs, 42);
  assert.deepEqual(r2, r1);

  // Within 25s cooldown -> skipped cleanly
  clock += 5_000;
  const r3 = await warmer.warm({ provider: "custom-relay", baseUrl: "https://relay.example.com/v1" });
  assert.equal(r3.skipped, true);
  assert.equal(r3.reason, "cooldown");
  assert.equal(calls.length, 1);

  // After cooldown -> warms again
  clock += 25_000;
  const r4 = await warmer.warm({ provider: "custom-relay", baseUrl: "https://relay.example.com/v1" });
  assert.equal(r4.ok, true);
  assert.equal(r4.skipped, false);
  assert.equal(calls.length, 2);
});

test("detectAutomationToolNeeds keeps ordinary coding/chat prompts lean and activates desktop/browser on intent", () => {
  assert.deepEqual(detectAutomationToolNeeds("帮我写一个 Python 快速排序并分析时间复杂度"), {
    desktop: false,
    browser: false,
  });
  assert.deepEqual(detectAutomationToolNeeds("请打开微信给文件传输助手发一句你好"), {
    desktop: true,
    browser: false,
  });
  assert.deepEqual(detectAutomationToolNeeds("请打开 https://github.com 查看最新的 release"), {
    desktop: false,
    browser: true,
  });
  assert.deepEqual(detectAutomationToolNeeds("截屏并打开内置浏览器访问知乎"), {
    desktop: true,
    browser: true,
  });
  assert.deepEqual(detectAutomationToolNeeds("请帮我截屏并点击桌面", { cuaEnabled: false }), {
    desktop: false,
    browser: false,
  });
});

test("activate_automation_tools gateway invokes activation callback and returns CUA guidelines", async () => {
  const activatedArgs = [];
  const tool = createActivateAutomationToolsTool({
    isCuaEnabled: () => true,
    onActivate: async (args) => {
      activatedArgs.push(args);
      return { ...args, tools: ["cua_screenshot", "cua_ui_tree"] };
    },
  });
  assert.equal(tool.name, ACTIVATE_AUTOMATION_TOOLS_NAME);
  const res = await tool.execute("call-1", { toolkit: "desktop", reason: "需要操作微信" });
  assert.deepEqual(activatedArgs, [{ desktop: true, browser: false }]);
  assert.match(res.content[0].text, /Windows 桌面操控（CUA）工具集/);
  assert.match(res.content[0].text, /cua_screenshot/);
});
