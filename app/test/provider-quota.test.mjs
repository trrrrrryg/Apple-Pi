import assert from "node:assert/strict";
import test from "node:test";
import { isOpenAICodexQuotaModel, OpenAICodexQuota, parseOpenAICodexQuota } from "../main/provider-quota.js";

const codexModel = {
  provider: "openai-codex",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api",
};

const primary = {
  "x-codex-primary-used-percent": "16.5",
  "x-codex-primary-window-minutes": "300",
};

test("reads reported windows and keeps zero remaining quota", () => {
  assert.deepEqual(parseOpenAICodexQuota({
    ...primary,
    "x-codex-primary-reset-at": "1800",
    "x-codex-secondary-used-percent": "102",
    "x-codex-secondary-window-minutes": "10080",
  }, 1000), [
    { windowMinutes: 300, remaining: 83.5, resetAt: 1800, expiresAt: 1800 },
    { windowMinutes: 10080, remaining: 0, resetAt: null, expiresAt: 1900 },
  ]);
});

test("ignores expired and malformed windows", () => {
  assert.deepEqual(parseOpenAICodexQuota({
    ...primary,
    "x-codex-primary-reset-at": "999",
    "x-codex-secondary-used-percent": "NaN",
    "x-codex-secondary-window-minutes": "10080",
  }, 1000), []);
  assert.deepEqual(parseOpenAICodexQuota({ ...primary, "x-codex-primary-window-minutes": 300 }, 1000), []);
});

test("trusts only the built-in Codex endpoint", () => {
  assert.equal(isOpenAICodexQuotaModel(codexModel), true);
  assert.equal(isOpenAICodexQuotaModel({ ...codexModel, baseUrl: "https://chatgpt.com/backend-api/codex/responses/" }), true);
  assert.equal(isOpenAICodexQuotaModel({ ...codexModel, baseUrl: "https://chatgpt.com.example.test/backend-api" }), false);
  assert.equal(isOpenAICodexQuotaModel({ ...codexModel, baseUrl: "https://chatgpt.com/backend-api?proxy=on" }), false);
  assert.equal(isOpenAICodexQuotaModel({ ...codexModel, provider: "openai" }), false);
});

test("preserves response callbacks and invalidates in-flight responses on auth change", async () => {
  let updates = 0;
  const quota = new OpenAICodexQuota(() => updates++);
  const response = { status: 429, headers: primary };
  const wrapped = quota.observeResponse(codexModel, async (actualResponse, actualModel) => {
    assert.equal(actualResponse, response);
    assert.equal(actualModel, codexModel);
    return "extension result";
  });
  assert.equal(await wrapped(response, codexModel), "extension result");
  assert.deepEqual(quota.snapshot(codexModel)?.limits, [{ windowMinutes: 300, remaining: 83.5, resetAt: null }]);
  assert.equal(quota.snapshot({ ...codexModel, provider: "openai" }), null);

  const finishCredentialChange = quota.beginCredentialChange();
  assert.equal(quota.observeResponse(codexModel, undefined), undefined);
  finishCredentialChange();
  await wrapped(response, codexModel);
  assert.equal(quota.snapshot(codexModel), null);
  assert.equal(updates, 2);
  quota.clear();
});

test("clears reported quota on a trusted auth failure", () => {
  const quota = new OpenAICodexQuota(() => {});
  const wrapped = quota.observeResponse(codexModel);
  wrapped({ status: 200, headers: primary }, codexModel);
  assert.ok(quota.snapshot(codexModel));
  wrapped({ status: 401, headers: {} }, codexModel);
  assert.equal(quota.snapshot(codexModel), null);
});
