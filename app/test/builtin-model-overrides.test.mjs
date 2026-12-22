import assert from "node:assert/strict";
import test from "node:test";

import {
  DEEPSEEK_VISION_MODEL_ID,
  getBuiltinModelMultimodalOverride,
  registerBuiltinModelOverrides,
} from "../main/builtin-model-overrides.js";

const sourceModel = {
  id: "deepseek-v4-flash",
  name: "DeepSeek V4 Flash",
  api: "openai-completions",
  baseUrl: "https://api.deepseek.com",
  provider: "deepseek",
  reasoning: true,
  input: ["text"],
  cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  compat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: "deepseek",
  },
  thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", max: "max" },
};

function createRuntime(models = [sourceModel]) {
  let currentModels = models;
  let registrations = 0;
  return {
    getModels(providerId) {
      assert.equal(providerId, "deepseek");
      return currentModels;
    },
    getModel(providerId, modelId) {
      assert.equal(providerId, "deepseek");
      return currentModels.find((model) => model.id === modelId);
    },
    registerProvider(providerId, config) {
      assert.equal(providerId, "deepseek");
      registrations += 1;
      currentModels = config.models;
    },
    models: () => currentModels,
    registrations: () => registrations,
  };
}

test("registers the vision model without dropping existing DeepSeek models", () => {
  const otherModel = { ...sourceModel, id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" };
  const runtime = createRuntime([sourceModel, otherModel]);

  assert.equal(registerBuiltinModelOverrides(runtime), true);

  const models = runtime.models();
  assert.deepEqual(models.slice(0, 2), [sourceModel, otherModel]);
  const visionModel = models.find((model) => model.id === DEEPSEEK_VISION_MODEL_ID);
  assert.ok(visionModel);
  assert.equal(visionModel.name, "DeepSeek V4 Flash Vision Exp");
  assert.deepEqual(visionModel.input, ["text", "image"]);
  for (const property of [
    "api", "baseUrl", "provider", "reasoning", "cost", "contextWindow", "maxTokens", "compat", "thinkingLevelMap",
  ]) {
    assert.deepEqual(visionModel[property], sourceModel[property], property);
  }
});

test("local multimodal capability applies only to the added model", () => {
  const runtime = createRuntime();
  registerBuiltinModelOverrides(runtime);

  assert.equal(getBuiltinModelMultimodalOverride(runtime, "deepseek", DEEPSEEK_VISION_MODEL_ID), true);
  assert.equal(getBuiltinModelMultimodalOverride(runtime, "deepseek", "deepseek-v4-flash"), null);
  assert.equal(getBuiltinModelMultimodalOverride(runtime, "openai", DEEPSEEK_VISION_MODEL_ID), null);
});

test("does not register the model twice", () => {
  const runtime = createRuntime();

  assert.equal(registerBuiltinModelOverrides(runtime), true);
  assert.equal(registerBuiltinModelOverrides(runtime), false);
  assert.equal(runtime.registrations(), 1);
  assert.equal(runtime.models().filter((model) => model.id === DEEPSEEK_VISION_MODEL_ID).length, 1);
});

test("uses an SDK-provided model's actual input metadata", () => {
  const textOnlyRuntime = createRuntime([
    sourceModel,
    { ...sourceModel, id: DEEPSEEK_VISION_MODEL_ID, input: ["text"] },
  ]);
  assert.equal(registerBuiltinModelOverrides(textOnlyRuntime), false);
  assert.equal(
    getBuiltinModelMultimodalOverride(textOnlyRuntime, "deepseek", DEEPSEEK_VISION_MODEL_ID),
    false
  );

  const imageRuntime = createRuntime([
    sourceModel,
    { ...sourceModel, id: DEEPSEEK_VISION_MODEL_ID, input: ["text", "image"] },
  ]);
  assert.equal(registerBuiltinModelOverrides(imageRuntime), false);
  assert.equal(
    getBuiltinModelMultimodalOverride(imageRuntime, "deepseek", DEEPSEEK_VISION_MODEL_ID),
    true
  );
});

test("fails clearly when the source model is unavailable", () => {
  const runtime = createRuntime([]);

  assert.throws(
    () => registerBuiltinModelOverrides(runtime),
    /source model deepseek-v4-flash is unavailable/
  );
  assert.equal(runtime.registrations(), 0);
});
