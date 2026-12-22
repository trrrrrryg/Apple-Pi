import { resolveCustomThinkingLevelMap } from "./thinking-profiles.js";

export const FALLBACK_CONTEXT_WINDOW = 32_768;
const OLD_DEFAULT_WINDOW = 256 * 1024;
const MAX_CONTEXT = 100_000_000;
const contextKeys = [
  "context_length", "context_window", "contextWindow", "contextLength", "max_context_window", "maxContextWindow",
  "max_context_length", "maxContextLength", "context_size", "contextSize", "max_model_len", "max_position_embeddings",
  "n_ctx", "num_ctx", "inputTokenLimit", "input_token_limit", "max_input_tokens", "maxInputTokens", "max_context_tokens",
  "maxContextTokens", "max_input_length", "maxInputLength", "context_window_size", "max_sequence_length", "max_seq_len",
];
const outputKeys = [
  "max_output_tokens", "maxOutputTokens", "outputTokenLimit", "output_token_limit", "max_completion_tokens",
  "maxCompletionTokens", "max_completion_length", "maxTokens", "max_tokens",
];

function tokens(raw) {
  if (typeof raw === "string" && !/^\d+$/.test(raw.trim())) return null;
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_CONTEXT ? value : null;
}

function firstLimit(objects, keys) {
  for (const item of objects) {
    for (const key of keys) {
      const limit = tokens(item?.[key]);
      if (limit) return limit;
    }
  }
  return null;
}

export function readLimits(model) {
  const records = [model];
  for (const child of ["capabilities", "metadata", "top_provider", "limits", "limit", "config", "model_info", "details", "architecture", "parameters", "meta", "info", "modelInfo"]) {
    const record = model?.[child];
    if (record && typeof record === "object") records.push(record, record.limits, record.capabilities, record.config);
  }
  const nested = records.filter(Boolean).flatMap((item) => [item.limits, item.limit]).filter(Boolean);
  const window = firstLimit(records, contextKeys) ?? firstLimit(nested, ["context", "input"]);
  const output = firstLimit(records, outputKeys) ?? firstLimit(nested, ["output"]);
  return { ...(window && { contextWindow: window }), ...(output && { maxTokens: output }) };
}

// A bare id is usable only if every SDK entry with this exact id agrees.
// No substring stripping, case folding or inference from family names.
export function sdkIndex(models) {
  const ids = new Map();
  for (const model of models) {
    const contextWindow = tokens(model.contextWindow);
    if (!contextWindow || !model.id) continue;
    const maxTokens = tokens(model.maxTokens);
    if (!ids.has(model.id)) ids.set(model.id, { contextWindow, maxTokens });
    else {
      const prior = ids.get(model.id);
      if (prior?.contextWindow !== contextWindow) ids.set(model.id, null);
      else if (prior.maxTokens !== maxTokens) prior.maxTokens = null;
    }
  }
  return ids;
}

export function resolveLimits(model, index, prior, { stored = false, local = false } = {}) {
  const raw = readLimits(model);
  const sdk = local ? null : index?.get(model.id);
  const source = model.contextSource;
  const fromDirectory = raw.contextWindow && (["local", "provider"].includes(source) || (!source && !stored));
  const oldWindow = model.oneMillionContext === true ? 1_000_000 : raw.contextWindow;
  const legacy = oldWindow && (source === "legacy" || (!source && stored && oldWindow !== OLD_DEFAULT_WINDOW));
  const verified = prior && ["provider", "local"].includes(prior.contextSource);
  let contextWindow, contextSource;
  if (fromDirectory) {
    contextWindow = raw.contextWindow;
    contextSource = local ? "local" : "provider";
  } else if (verified) {
    ({ contextWindow, contextSource } = prior);
  } else if (sdk) {
    contextWindow = sdk.contextWindow;
    contextSource = "sdk";
  } else if (prior?.contextSource === "legacy" || legacy) {
    contextWindow = prior?.contextSource === "legacy" ? prior.contextWindow : oldWindow;
    contextSource = "legacy";
  } else {
    contextWindow = prior?.contextWindow || (stored && raw.contextWindow) || FALLBACK_CONTEXT_WINDOW;
    contextSource = "fallback";
  }
  const maxTokens = raw.maxTokens ?? prior?.maxTokens ?? sdk?.maxTokens;
  return { contextWindow, contextSource, ...(maxTokens && { maxTokens }) };
}

export function normalizeCustomModels(provider, index, previous = [], stored = false) {
  const source = Array.isArray(provider.models) ? provider.models
    : [{ ...provider, id: provider.modelId, name: provider.modelName }];
  const existing = new Map(previous.map((model) => [model.id, model]));
  return source.flatMap((value) => {
    const model = typeof value === "string" ? { id: value } : value;
    const id = typeof model?.id === "string" && model.id.trim();
    if (!id) return [];
    const prior = existing.get(id);
    return [{
      id,
      name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : prior?.name || id,
      reasoning: (model.reasoning ?? prior?.reasoning) === true,
      multimodal: (model.multimodal ?? prior?.multimodal) === true,
      // A dialog opened before a background refresh can still carry old metadata.
      ...resolveLimits(prior ?? { ...model, id }, index, prior, { stored, local: Boolean(provider.localRuntime) }),
    }];
  });
}

export function publicCustomProvider(provider) {
  const { id, name, baseUrl, api } = provider;
  return {
    id, name, baseUrl, api, fullUrl: provider.fullUrl === true, localRuntime: provider.localRuntime ?? null,
    models: provider.models.map((model) => ({ ...model })),
  };
}

export function piProviderConfig(provider) {
  return {
    name: provider.name, baseUrl: provider.baseUrl, api: provider.api,
    models: provider.models.map((model) => {
      const thinkingLevelMap = resolveCustomThinkingLevelMap({ ...model, provider: provider.id });
      return {
        id: model.id, name: model.name, reasoning: model.reasoning,
        ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
        input: model.multimodal ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens ?? Math.min(16_384, Math.floor(model.contextWindow / 4) || 1),
      };
    }),
  };
}

export function catalogModels(service, providerId) {
  const custom = new Map((service.customProviders ?? []).flatMap((provider) =>
    provider.models.map((model) => [`${provider.id}/${model.id}`, model])));
  return Object.fromEntries(service.modelRuntime.getModels(providerId).map((model) => {
    const ref = `${model.provider}/${model.id}`;
    const stored = custom.get(ref);
    const contextWindow = tokens(model.contextWindow);
    const maxTokens = stored ? stored.maxTokens : tokens(model.maxTokens);
    return [ref, {
      id: model.id,
      name: model.name || model.id,
      reasoning: model.reasoning === true,
      multimodal: model.input?.includes("image") === true,
      contextWindow: contextWindow ?? FALLBACK_CONTEXT_WINDOW,
      contextSource: stored?.contextSource ?? (contextWindow ? "sdk" : "fallback"),
      ...(maxTokens && { maxTokens }),
    }];
  }));
}

// setModel() would change the global default and append a fake model switch.
// For identical refs only replace the in-memory SDK metadata when idle.
export function syncSessionModel(service, runtime) {
  const session = runtime?.session;
  const model = session?.model;
  if (!model || runtime.isBusy() || runtime.disposal || runtime.manualCompaction || runtime.softCompaction?.promise ||
    session.isCompacting || session.agent.state.isStreaming) return false;
  const latest = service.modelRuntime.getModel(model.provider, model.id);
  if (!latest || latest === model) return false;
  session.agent.state.model = latest;
  return true;
}

export function publishCatalog(service, providerId) {
  if (service.disposing) return;
  for (const runtime of service.runtimes.values()) {
    if (runtime.session?.model?.provider !== providerId || !syncSessionModel(service, runtime)) continue;
    service.sendToRenderer("agent:state", service.getState(runtime.taskId));
  }
  service.sendToRenderer("agent:modelContextChanged", { providerId, models: catalogModels(service, providerId) });
}
