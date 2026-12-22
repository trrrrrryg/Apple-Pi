import test from "node:test";
import assert from "node:assert/strict";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { piProviderConfig } from "../main/model-capacity.js";
import {
  getEffectiveThinkingLevels,
  getThinkingLevelLabelsForModel,
  normalizeThinkingLevel,
} from "../main/thinking-profiles.js";

test("custom models calibrate per-model thinking levels and official labels", () => {
  const cfg = piProviderConfig({
    id: "custom-magpie",
    name: "Magpie",
    baseUrl: "http://127.0.0.1:3425/v1",
    api: "openai-completions",
    models: [
      { id: "codex/gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, multimodal: true, contextWindow: 262144 },
      { id: "codex/gpt-6.1-terra", name: "GPT-6.1 Terra", reasoning: true, multimodal: true, contextWindow: 262144 },
      { id: "qoder/dfmodel", name: "DeepSeek-Flash", reasoning: true, multimodal: true, contextWindow: 1000000 },
      { id: "qoder/mmodel_latest", name: "MiniMax-M4", reasoning: true, multimodal: true, contextWindow: 1000000 },
      { id: "qoder/gmodel_latest", name: "GLM-5.4", reasoning: true, multimodal: true, contextWindow: 1000000 },
      { id: "plain-chat", name: "Plain Chat", reasoning: false, multimodal: false, contextWindow: 128000 },
    ],
  });

  const byId = Object.fromEntries(
    cfg.models.map((m) => [m.id, { ...m, provider: "custom-magpie", api: cfg.api, baseUrl: cfg.baseUrl }]),
  );

  // GPT-6.2 Sol: forced thinking 5 levels, top is Ultra
  const gpt62Levels = getEffectiveThinkingLevels(byId["codex/gpt-6.2-sol"], getSupportedThinkingLevels(byId["codex/gpt-6.2-sol"]));
  assert.deepEqual(gpt62Levels, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(getThinkingLevelLabelsForModel(byId["codex/gpt-6.2-sol"], gpt62Levels).max, "Ultra");

  // GPT-6.1 Terra: optional off + 5 levels = 6 levels, top is Ultra
  const gpt61Levels = getEffectiveThinkingLevels(byId["codex/gpt-6.1-terra"], getSupportedThinkingLevels(byId["codex/gpt-6.1-terra"]));
  assert.deepEqual(gpt61Levels, ["off", "low", "medium", "high", "xhigh", "max"]);
  assert.equal(getThinkingLevelLabelsForModel(byId["codex/gpt-6.1-terra"], gpt61Levels).max, "Ultra");

  // DeepSeek-Flash: 5 levels off/low/medium/high/max, top is Max
  const dsLevels = getEffectiveThinkingLevels(byId["qoder/dfmodel"], getSupportedThinkingLevels(byId["qoder/dfmodel"]));
  assert.deepEqual(dsLevels, ["off", "low", "medium", "high", "max"]);
  assert.equal(getThinkingLevelLabelsForModel(byId["qoder/dfmodel"], dsLevels).max, "Max");

  // MiniMax-M4: forced thinking 5 levels low/medium/high/xhigh/max, top is Max
  const mmLevels = getEffectiveThinkingLevels(byId["qoder/mmodel_latest"], getSupportedThinkingLevels(byId["qoder/mmodel_latest"]));
  assert.deepEqual(mmLevels, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(getThinkingLevelLabelsForModel(byId["qoder/mmodel_latest"], mmLevels).max, "Max");

  // GLM-5.4: forced thinking 4 levels low/medium/high/max, top is Max
  const glmLevels = getEffectiveThinkingLevels(byId["qoder/gmodel_latest"], getSupportedThinkingLevels(byId["qoder/gmodel_latest"]));
  assert.deepEqual(glmLevels, ["low", "medium", "high", "max"]);
  assert.equal(getThinkingLevelLabelsForModel(byId["qoder/gmodel_latest"], glmLevels).max, "Max");

  // Non-reasoning model stays ["off"]
  assert.deepEqual(getSupportedThinkingLevels(byId["plain-chat"]), ["off"]);
  assert.equal(byId["plain-chat"].thinkingLevelMap, undefined);
});

test("openai-codex deduplicates aliased minimal->low and labels max as Ultra; binary models label high as 深度思考", () => {
  const codexAstra = {
    id: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    provider: "openai-codex",
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  };
  const effective = getEffectiveThinkingLevels(codexAstra, getSupportedThinkingLevels(codexAstra));
  assert.deepEqual(effective, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(normalizeThinkingLevel(codexAstra, "minimal", effective), "low");
  assert.equal(getThinkingLevelLabelsForModel(codexAstra, effective).max, "Ultra");

  const mimo = {
    id: "mimo-v2.6-pro",
    name: "MiMo V2.6 Pro",
    provider: "xiaomi",
    reasoning: true,
    thinkingLevelMap: { off: "off", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null },
  };
  const mimoLevels = getEffectiveThinkingLevels(mimo, getSupportedThinkingLevels(mimo));
  assert.deepEqual(mimoLevels, ["off", "high"]);
  assert.equal(getThinkingLevelLabelsForModel(mimo, mimoLevels).high, "深度思考");
});
