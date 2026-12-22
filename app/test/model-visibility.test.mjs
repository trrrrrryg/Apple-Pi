import assert from "node:assert/strict";
import test from "node:test";
import {
  isModelVisible,
  normalizeModelVisibility,
  removeProviderVisibility,
  retainProviderModelVisibility,
  setStoredModelVisibility,
} from "../main/model-visibility.js";

test("normalizes invalid and duplicate hidden-model entries", () => {
  assert.deepEqual(
    normalizeModelVisibility({
      hidden: {
        openai: ["gpt-5", "gpt-5", "", 7],
        "": ["ignored"],
        anthropic: "not-an-array",
      },
    }),
    { hidden: { openai: ["gpt-5"] } }
  );
});

test("stores hidden and visible model choices without affecting other providers", () => {
  const hidden = setStoredModelVisibility({ hidden: { anthropic: ["claude-sonnet"] } }, "openai", "gpt-5", false);
  assert.equal(isModelVisible(hidden, "openai", "gpt-5"), false);
  assert.equal(isModelVisible(hidden, "anthropic", "claude-sonnet"), false);

  const restored = setStoredModelVisibility(hidden, "openai", "gpt-5", true);
  assert.equal(isModelVisible(restored, "openai", "gpt-5"), true);
  assert.deepEqual(restored, { hidden: { anthropic: ["claude-sonnet"] } });
});

test("cleans visibility entries when custom models or providers are removed", () => {
  const retained = retainProviderModelVisibility(
    { hidden: { custom: ["keep", "removed"], openai: ["gpt-5"] } },
    "custom",
    ["keep", "new"]
  );
  assert.deepEqual(retained, { hidden: { custom: ["keep"], openai: ["gpt-5"] } });
  assert.deepEqual(removeProviderVisibility(retained, "custom"), { hidden: { openai: ["gpt-5"] } });
});
