import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BotService, exportLobeBotJson, normalizeLobeBot } from "../main/bot-service.js";
import { BOT_INVOKE_TOOL_NAME, createBotCollaborationConstraint, createBotTools, isBotTool } from "../main/bot-tools.js";
import { normalizeExecutionScope } from "../main/prompt-optimization.js";

test("BotService persists bots, teamCollab setting, LobeChat JSON import/export, and chat history", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "applepi-bot-test-"));
  try {
    const svc = new BotService({ dataDir: tmpDir });
    const initial = await svc.listBots();
    assert.equal(initial.bots.length, 3);
    assert.equal(initial.teamCollabEnabled, true);

    const callableBefore = await svc.listCallableBots();
    assert.equal(callableBefore.length, 2);

    await svc.setTeamCollabEnabled(false);
    const settings = await svc.getTeamCollabSettings();
    assert.equal(settings.teamCollabEnabled, false);

    const sampleJson = JSON.stringify({
      identifier: "test-lobe-bot",
      author: "tester",
      locale: "zh-CN",
      meta: { title: "测试专家", avatar: "🧪", description: "用于验证导入", tags: ["测试", "编程"] },
      config: { systemRole: "你是一名严谨的测试工程师。" },
    });
    const imported = await svc.importLobeJson(sampleJson);
    assert.equal(imported.importedCount, 1);
    assert.equal(imported.firstBotId, "test-lobe-bot");

    await svc.setBotGlobalCallable("test-lobe-bot", true);
    const exported = await svc.exportLobeJson("test-lobe-bot");
    const reparsed = normalizeLobeBot(JSON.parse(exported.json), "custom");
    assert.equal(reparsed.meta.title, "测试专家");
    assert.equal(reparsed.piConfig.globalCallable, true);

    await svc.appendBotChatMessages("test-lobe-bot", [
      { role: "user", text: "你好" },
      { role: "assistant", text: "已收到" },
    ]);
    const hist = await svc.getBotChatHistory("test-lobe-bot");
    assert.equal(hist.length, 2);

    // Reload from disk with a fresh instance
    const svc2 = new BotService({ dataDir: tmpDir });
    const reloaded = await svc2.listBots();
    assert.equal(reloaded.teamCollabEnabled, false);
    assert.ok(reloaded.bots.some((b) => b.identifier === "test-lobe-bot"));
    assert.equal((await svc2.getBotChatHistory("test-lobe-bot")).length, 2);

    await svc2.deleteBot("test-lobe-bot");
    assert.equal((await svc2.getBot("test-lobe-bot")), null);
    assert.equal((await svc2.getBotChatHistory("test-lobe-bot")).length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("createBotTools invokes callable specialist bots and rejects unknown botId", async () => {
  const callableBots = [
    normalizeLobeBot({
      identifier: "reviewer",
      meta: { title: "审查官", avatar: "🛡️", description: "代码审查", tags: ["代码"] },
      config: { systemRole: "审查代码" },
      piConfig: { globalCallable: true, whenToUse: "改动完成后复核" },
    }),
  ];
  const directive = createBotCollaborationConstraint(callableBots);
  assert.match(directive, /invoke_bot/);
  assert.match(directive, /botId="reviewer"/);

  let invokedArgs = null;
  const [tool] = createBotTools({
    listCallableBots: async () => callableBots,
    runSubBot: async (args) => {
      invokedArgs = args;
      return { ok: true, botId: args.bot.identifier, botTitle: args.bot.meta.title, modelRef: "qoder/dfmodel", steps: [], result: "无风险" };
    },
  });
  assert.equal(tool.name, BOT_INVOKE_TOOL_NAME);
  assert.equal(isBotTool(tool.name), true);

  const okRes = await tool.execute("call-1", { botId: "reviewer", task: "检查主流程", contextFiles: ["a.js"] });
  assert.equal(invokedArgs.bot.identifier, "reviewer");
  assert.deepEqual(invokedArgs.contextFiles, ["a.js"]);
  assert.match(okRes.content[0].text, /无风险/);

  await assert.rejects(
    () => tool.execute("call-2", { botId: "nonexistent", task: "测试" }),
    /未找到可协作的 Bot/,
  );

  const scopeOn = normalizeExecutionScope({ teamCollab: true }, [], []);
  const scopeOff = normalizeExecutionScope({ teamCollab: false }, [], []);
  assert.equal(scopeOn.teamCollab, true);
  assert.equal(scopeOff.teamCollab, false);
});
