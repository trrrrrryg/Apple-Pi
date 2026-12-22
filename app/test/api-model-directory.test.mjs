import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeCustomModels, readLimits, resolveLimits, sdkIndex } from "../main/model-capacity.js";
import { normalizeFetchedModels, queryDirectory } from "../main/model-directory.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-models-fixture-"));
const previous = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = path.join(root, "pi");
const originalFetch = globalThis.fetch;
const unexpected = [];
globalThis.fetch = (url, options) => {
  const parsed = new URL(url.url ?? url);
  if (parsed.hostname !== "127.0.0.1") {
    unexpected.push(parsed.hostname);
    throw new Error("Fixture accepts loopback only");
  }
  return originalFetch(url, options);
};
const electron = `data:text/javascript,${encodeURIComponent(`
  export const app = { getPath: () => ${JSON.stringify(root)} };
  export const safeStorage = {};
  export const shell = {};
`)}`;
const hook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electron } : next(name, context);
  },
});
const { AgentService } = await import("../main/agent-service.js");
hook.deregister();
test.after(async () => {
  globalThis.fetch = originalFetch;
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous;
  await fs.rm(root, { recursive: true, force: true });
  assert.deepEqual(unexpected, []);
});

test("preserve exact directory ids and separate output limits from context", () => {
  const { contextWindow, maxTokens } = readLimits({ top_provider: { context_length: "200001", max_completion_tokens: 8000 } });
  assert.equal(contextWindow, 200001);
  assert.equal(maxTokens, 8000);
  for (const key of ["contextWindow", "context_length", "max_context_window", "inputTokenLimit", "context_window"]) {
    assert.equal(readLimits({ metadata: { limits: { [key]: "521234" } } }).contextWindow, 521234);
  }
  for (const value of [NaN, true, "-42", "1M", 0, Infinity, 0.3, 1e12, {}, []]) {
    assert.deepEqual(readLimits({ contextWindow: value }), {});
  }
  const rows = normalizeFetchedModels({ data: [
    { id: "qoder/gmodel_latest", max_tokens: 512 }, { id: "qoder/gmodel_latest" }, { id: "models/vendor/a", context_length: 90001 },
    ...Array.from({ length: 250 }, (_, i) => `x-${i}`),
  ] }, "openai-completions");
  assert.equal(rows.length, 252);
  assert.equal(rows[0].contextSource, "fallback");
  assert.notEqual(rows[0].contextWindow, 512);
  assert.equal(rows[0].maxTokens, 512);
  assert.equal(rows[1].id, "models/vendor/a");
  const [gemini] = normalizeFetchedModels({ models: [{ name: "models/google/c", inputTokenLimit: 1_048_576, outputTokenLimit: 65536 }] }, "google-generative-ai");
  assert.equal(gemini.id, "google/c");
  assert.equal(gemini.maxTokens, 65536);
  assert.equal(gemini.contextWindow, 1_048_576);
  assert.equal(resolveLimits({ id: "output-only", max_output_tokens: 65536 }).maxTokens, 65536);
  assert.equal(readLimits({ metadata: { limits: { context: 125789 } } }).contextWindow, 125789);
});

test("SDK fallback only accepts unambiguous exact ids and preserves legacy capacities", () => {
  const index = sdkIndex([{ id: "a", contextWindow: 32001 }, { id: "a", contextWindow: 128000 }, { id: "b", contextWindow: 54000 }]);
  for (const id of ["alias/b", "B", "b-latest", "a"]) assert.equal(resolveLimits({ id }, index).contextSource, "fallback");
  assert.deepEqual(resolveLimits({ id: "b" }, index), { contextWindow: 54000, contextSource: "sdk" });
  const models = normalizeCustomModels({ models: [
    { id: "legacy", oneMillionContext: true }, { id: "old", contextWindow: 262144 }, { id: "b", contextWindow: 1_000_000 },
  ] }, index, [], true);
  assert.deepEqual(models.map(({ contextWindow, contextSource }) => [contextWindow, contextSource]), [
    [1_000_000, "legacy"], [262144, "fallback"], [54000, "sdk"],
  ]);
});

async function startServer(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test("local metadata requests, protocol headers, abort and redirect boundaries", async (t) => {
  const requests = [];
  const baseUrl = await startServer(t, (request, response) => {
    requests.push([request.method, request.url, request.headers]);
    const json = (obj) => response.end(JSON.stringify(obj));
    if (request.url === "/api/tags") return json({ models: [{ name: "local/model" }] });
    if (request.url === "/api/ps") return json({ models: [] });
    if (request.url === "/api/show") return json({ model_info: { "general.architecture": "q", "q.context_length": 12345 } });
    if (request.url === "/api/v0/models") return json({ data: [{ id: "local/model", loaded_context_length: 11234, max_context_length: 16000 }] });
    if (request.url === "/props") return json({ default_generation_settings: { n_ctx: 4096 } });
    if (request.url.startsWith("/redirect")) return response.writeHead(302, { Location: "/other" }).end();
    if (request.url.startsWith("/slow")) return response.writeHead(200).write("{");
    return json({ data: [{ id: "local/model", max_output_tokens: 1024 }] });
  });
  const input = { apiKey: "test-token", baseUrl: `${baseUrl}/v1` };
  for (const [runtime, expected] of [["ollama", 12345], ["llama-cpp", 4096], ["lm-studio", 11234]]) {
    const result = await queryDirectory(input, null, AbortSignal.timeout(2000), { localRuntime: runtime, models: [{ id: "local/model" }] });
    assert.equal(result.models[0].contextWindow, expected);
    assert.equal(result.models[0].contextSource, "local");
  }
  assert.ok(requests.every(([, , headers]) => !headers.authorization));
  await queryDirectory({ ...input, api: "anthropic-messages" }, null, AbortSignal.timeout(2000));
  assert.equal(requests.at(-1)[2]["x-api-key"], input.apiKey);
  await queryDirectory({ ...input, baseUrl, api: "google-generative-ai" }, null, AbortSignal.timeout(2000));
  assert.equal(requests.at(-1)[2]["x-goog-api-key"], input.apiKey);
  await assert.rejects(queryDirectory({ ...input, baseUrl: `${baseUrl}/redirect` }, null, AbortSignal.timeout(2000)));
  assert.ok(!requests.some(([, url]) => url === "/other"));
  await assert.rejects(queryDirectory({ ...input, baseUrl: `${baseUrl}/slow` }, null, AbortSignal.timeout(50)), /超时/);
});

test("automatic custom directory, deduplication, idle and busy sessions, bot selection, cache, offline and credential change", { timeout: 25_000 }, async (t) => {
  const id = "qoder/gmodel_latest";
  const calls = [];
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  let limit = 196_608;
  let offline = false;
  const baseUrl = await startServer(t, async (req, res) => {
    calls.push([req.url, req.method, req.headers.authorization]);
    if (calls.length === 1) {
      first.resolve();
      await release.promise;
    }
    if (offline) return res.writeHead(503).end();
    res.end(JSON.stringify({ data: [{ id, context_window: limit, max_output_tokens: 6500 }, { id: "extra" }] }));
  });
  const events = [];
  const create = () => new AgentService((channel, state) => events.push([channel, state]));
  let service = create();
  t.after(async () => { release.resolve(); await service.dispose(); });
  const { models: initial } = await service.getModelContextWindowSettings();
  const builtin = service.modelRuntime.getModels("openai").find((m) => m.contextWindow !== 262144);
  const key = `openai/${builtin.id}`;
  assert.equal(initial[key].contextWindow, builtin.contextWindow);
  assert.equal(initial[key].contextSource, "sdk");
  assert.equal(initial[key].name, builtin.name);
  assert.equal(initial[key].maxTokens, builtin.maxTokens);
  await service.setModelMultimodal("openai", builtin.id, false);
  assert.equal(service.modelRuntime.getModel("openai", builtin.id).contextWindow, builtin.contextWindow);
  const provider = await service.createCustomProvider({ name: "MAGPIE", baseUrl, apiKey: "mock-token", models: [{ id, name: "Alias" }] });
  const ref = `${provider.id}/${id}`;
  await first.promise;
  assert.equal((await service.getModelContextWindowSettings()).models[ref].contextSource, "fallback");
  const refresh = service.fetchConfiguredCustomProviderModels(provider.id);
  release.resolve();
  const fetched = await refresh;
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["/v1/models", "GET", "Bearer mock-token"]);
  assert.equal(fetched.models[0].contextWindow, limit);
  assert.equal((await service.listCustomProviders())[0].models.length, 1);
  assert.equal((await service.getProviderModelConfiguration(provider.id)).models[0].maxTokens, 6500);
  assert.ok(events.some(([channel, payload]) => channel === "agent:modelContextChanged" && payload.models[ref]?.contextWindow === limit));
  await service.setCurrentModel(ref);
  const a = await service.createSession({ taskId: "a", cwd: root });
  const b = await service.createSession({ taskId: "b", cwd: root });
  assert.equal(a.model.id, id);
  assert.equal(a.model.contextWindow, limit);
  assert.equal(service.getState("a").contextUsage.contextWindow, limit);
  service.getRuntime("a").markRunning();
  limit = 235001;
  await service.fetchConfiguredCustomProviderModels(provider.id);
  assert.equal(a.model.contextWindow, 196608);
  assert.equal(b.model.contextWindow, limit);
  service.getRuntime("a").markIdle();
  assert.equal(service.getState("a").contextUsage.contextWindow, limit);
  const bot = await service._createIsolatedBotSession({ bot: { piConfig: { model: ref } }, cwd: root });
  assert.equal(bot.session.model.contextWindow, limit);
  assert.equal(bot.session.model.maxTokens, 6500);
  bot.session.dispose();
  await service.updateCustomProviderModels(provider.id, [{ id, visible: false, contextWindow: 196608, contextSource: "provider" }]);
  assert.equal((await service.getProviderModelConfiguration(provider.id)).models[0].visible, false);
  assert.equal(service.currentModelRef, null);
  assert.equal(service.modelRuntime.getModel(provider.id, id).contextWindow, limit);
  await service.dispose();
  const cache = await fs.readFile(path.join(root, "model-directory-cache.json"), "utf8");
  assert.ok(!cache.includes("mock-token") && !cache.includes(baseUrl));
  service = create();
  const restored = (await service.getModelContextWindowSettings()).models[ref];
  assert.equal(restored.contextWindow, limit);
  assert.equal(restored.contextSource, "provider");
  assert.equal(calls.length, 2);
  offline = true;
  await assert.rejects(service.fetchConfiguredCustomProviderModels(provider.id), /503/);
  assert.equal((await service.getModelContextWindowSettings()).models[ref].contextWindow, limit);
  offline = false;
  limit = 99991;
  await service.saveApiKey(provider.id, "updated-key");
  await service.fetchConfiguredCustomProviderModels(provider.id);
  assert.equal(calls.at(-1)[2], "Bearer updated-key");
  assert.equal((await service.modelRuntime.getAuth(provider.id)).auth.apiKey, "updated-key");
  assert.equal(service.modelRuntime.getModel(provider.id, id).contextWindow, limit);
  assert.ok(calls.every(([url, method]) => url === "/v1/models" && method === "GET"));
  await service.dispose();
  service = create();
  assert.equal((await service.getModelContextWindowSettings()).models[ref].contextWindow, limit);
  await service.deleteCustomProvider(provider.id);
  assert.equal((await service.getModelContextWindowSettings()).models[ref], undefined);
});

test("existing providers wait for preferences, disabled providers cancel in-flight queries and allow explicit refresh", { timeout: 12000 }, async (t) => {
  let count = 0;
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const baseUrl = await startServer(t, (req, res) => {
    count++;
    if (count === 2) {
      started.resolve();
      res.once("close", () => cancelled.resolve());
      return;
    }
    res.end(JSON.stringify({ data: [{ id: "mock/id", context_length: 89000 + count }] }));
  });
  let service = new AgentService(() => {});
  t.after(() => service.dispose());
  const options = { name: "Disabled", baseUrl, apiKey: "test-fixture" };
  const preview = await service.fetchCustomProviderModels(options);
  const provider = await service.createCustomProvider({ ...options, models: preview.models });
  const ref = `${provider.id}/mock/id`;
  await service.dispose();
  assert.equal(count, 1);
  await fs.unlink(path.join(root, "model-directory-cache.json"));
  service = new AgentService(() => {});
  await service.listCustomProviders();
  assert.equal((await service.getModelContextWindowSettings([provider.id])).models[ref].contextWindow, 89001);
  await service.getProviderModelConfiguration(provider.id);
  await service.setCurrentModel(ref);
  await service.saveApiKey(provider.id, "replaced-token");
  await service.getModelContextWindowSettings();
  assert.equal(count, 1);
  await service.getModelContextWindowSettings([]);
  await started.promise;
  await service.getModelContextWindowSettings([provider.id]);
  await cancelled.promise;
  const explicit = await service.fetchConfiguredCustomProviderModels(provider.id);
  assert.equal(explicit.models[0].contextWindow, 89003);
  assert.equal(count, 3);
  await service.deleteCustomProvider(provider.id);
});
