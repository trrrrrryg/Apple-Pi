import { resolveLimits, readLimits } from "./model-capacity.js";

export const CUSTOM_PROVIDER_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);
const REASONING_MODEL_PATTERN = /(?:thinking|reason|codex|gpt-5|gpt-6|\bo1\b|\bo3\b|\bo4\b|deepseek|glm-|minimax|kimi|qwen3|qwq|opus|sonnet|gemini-2\.5|gemini-3|gemini-4|grok-3|grok-4|dfmodel|gmodel|mmodel)/i;

export function resolveCustomBaseUrl(value, api, fullUrl) {
  const parsed = new URL(value.trim());
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("请检查 Base URL");
  parsed.hash = "";
  const version = api === "google-generative-ai" ? "v1beta" : "v1";
  const pathname = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = !fullUrl && !new RegExp(`/${version}$`, "i").test(pathname) ? `${pathname}/${version}` : pathname;
  return parsed.toString().replace(/\/$/, "");
}

export function normalizeFetchedModels(payload, api, index, local = false, prior = []) {
  const source = [payload, payload?.data, payload?.models, payload?.data?.models].find(Array.isArray) ?? [];
  const saved = new Map(prior.map((model) => [model.id, model]));
  const seen = new Set();
  const models = [];
  for (const model of source) {
    const rawId = typeof model === "string" ? model : model?.id ?? model?.key ?? model?.model ?? model?.name;
    if (typeof rawId !== "string") continue;
    const id = api === "google-generative-ai" ? rawId.trim().replace(/^models\//, "") : rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = [model?.display_name, model?.displayName, model?.name].find((v) => typeof v === "string" && v.trim())?.trim() || id;
    const reasoning = [model?.reasoning, model?.capabilities?.reasoning].find((v) => typeof v === "boolean")
      ?? (REASONING_MODEL_PATTERN.test(`${id} ${name}`) || (api === "anthropic-messages" && /opus|sonnet/i.test(id)));
    const multimodal = model?.multimodal === true || model?.capabilities?.vision === true ||
      model?.input?.includes?.("image") === true || model?.architecture?.input_modalities?.includes?.("image") === true;
    const limits = resolveLimits({ id, ...readLimits(model) }, index, saved.get(id), { local });
    models.push({ id, name, reasoning, multimodal, ...limits });
  }
  return models;
}

async function jsonRequest(endpoint, options) {
  const response = await fetch(endpoint, { method: "GET", ...options, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => undefined);
    if ([401, 403].includes(response.status)) throw new Error("模型服务拒绝了 API Key，请检查密钥权限");
    if (response.status === 404) throw new Error("未找到模型列表接口，请检查 Base URL、完整 URL 开关和 API 协议");
    throw new Error(`获取模型列表失败（HTTP ${response.status}）`);
  }
  return response.json();
}

async function localDirectory(base, runtime, options, ids) {
  // Local-only inspection endpoints. No completion or inference requests.
  if (runtime === "ollama") {
    const { models } = await jsonRequest(new URL("/api/tags", base), options);
    const running = await jsonRequest(new URL("/api/ps", base), options).catch(() => null);
    const loaded = new Map((running?.models ?? []).map((m) => [m.name, m.context_length]));
    const entries = Array.isArray(models) ? models : [];
    for (const entry of entries) {
      if (loaded.get(entry.name)) entry.context_length = loaded.get(entry.name);
      if (readLimits(entry).contextWindow || !ids.has(entry.name) || options.signal.aborted) continue;
      const info = await jsonRequest(new URL("/api/show", base), {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: options.signal,
        body: JSON.stringify({ model: entry.name }),
      }).catch(() => null);
      const architecture = info?.model_info?.["general.architecture"];
      entry.context_length = info?.model_info?.[`${architecture}.context_length`];
    }
    return entries;
  }
  if (runtime === "lm-studio") {
    const payload = await jsonRequest(new URL("/api/v0/models", base), options).catch(() => null);
    if (Array.isArray(payload?.data) && payload.data.length) {
      return payload.data.map((model) => ({ ...model, context_length: model.loaded_context_length || model.max_context_length }));
    }
  }
  const payload = await jsonRequest(base, options);
  if (runtime === "llama-cpp" && payload?.data?.length === 1) {
    const props = await jsonRequest(new URL("/props", base), options).catch(() => null);
    if (props?.default_generation_settings?.n_ctx) payload.data[0].n_ctx = props.default_generation_settings.n_ctx;
  }
  return payload;
}

export async function queryDirectory(input, index, signal, savedProvider = null) {
  const api = String(input.api ?? "openai-completions");
  const apiKey = String(input.apiKey ?? "").trim();
  if (!CUSTOM_PROVIDER_APIS.has(api)) throw new Error("不支持的 API 协议");
  if (!input.baseUrl) throw new Error("请先填写 Base URL");
  if (!apiKey) throw new Error("请先填写 API Key 后再获取模型列表");
  let endpoint;
  try {
    endpoint = new URL(resolveCustomBaseUrl(input.baseUrl, api, Boolean(savedProvider) || input.fullUrl === true));
  } catch {
    throw new Error("Base URL 必须是有效的 HTTP 或 HTTPS 地址");
  }
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/models`;
  const local = savedProvider?.localRuntime && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
  const headers = { Accept: "application/json" };
  if (!local) {
    if (api === "anthropic-messages") {
      endpoint.searchParams.set("limit", "100");
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    } else if (api === "google-generative-ai") {
      headers["x-goog-api-key"] = apiKey;
    } else {
      headers.Authorization = `Bearer ${apiKey}`;
    }
  }
  let payload;
  try {
    payload = local
      ? await localDirectory(endpoint, savedProvider.localRuntime, { headers, signal }, new Set(savedProvider.models.map((m) => m.id)))
      : await jsonRequest(endpoint, { headers, signal });
  } catch (error) {
    if (signal.aborted) throw new Error("获取模型列表超时或已取消，请检查网络或服务地址");
    if (error instanceof SyntaxError) throw new Error("模型服务返回了无法识别的列表数据");
    if (error instanceof TypeError) throw new Error("无法连接模型服务，请检查 Base URL 和网络连接");
    throw error;
  }
  const models = normalizeFetchedModels(payload, api, index, Boolean(local), savedProvider?.models);
  if (!models.length) throw new Error("模型服务未返回可用模型，请手动添加模型 ID");
  return { models };
}
