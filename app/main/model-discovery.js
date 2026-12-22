import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { piProviderConfig, publishCatalog, resolveLimits } from "./model-capacity.js";
import { queryDirectory, resolveCustomBaseUrl } from "./model-directory.js";

const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;

function fingerprint(provider) {
  return createHash("sha256").update(JSON.stringify([
    provider.id, provider.baseUrl, provider.api, provider.localRuntime,
  ])).digest("hex");
}

function previewKey(api, baseUrl, key) {
  return createHash("sha256").update(JSON.stringify([api, baseUrl, key.trim()])).digest("hex");
}

function mergeMetadata(provider, models, index) {
  const lookup = new Map(models.map((model) => [model.id, model]));
  return provider.models.map((model) => {
    const incoming = lookup.get(model.id);
    if (!incoming) return model;
    const limits = resolveLimits(incoming, index, model, { local: Boolean(provider.localRuntime), stored: true });
    return { ...model, ...limits };
  });
}

export class ModelDiscovery {
  #cache = new Map();
  #pending = new Map();
  #retryAfter = new Map();
  #disabled = null;
  #preview = null;
  #write = Promise.resolve();

  constructor(service, userData) {
    this.service = service;
    this.file = path.join(userData, "model-directory-cache.json");
  }

  async restore(providers) {
    try {
      const stored = JSON.parse(await fs.readFile(this.file, "utf8"));
      for (const provider of providers) {
        const key = fingerprint(provider);
        const entry = stored?.[key];
        if (!Array.isArray(entry?.models) || !entry.models.every((m) => typeof m?.id === "string")) continue;
        provider.models = mergeMetadata(provider, entry.models, this.service.sdkModels);
        this.#cache.set(key, entry);
      }
    } catch { /* Missing or damaged metadata must never block registration. */ }
  }

  #persist() {
    this.#write = this.#write.then(async () => {
      const temporary = `${this.file}.${process.pid}.tmp`;
      try {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        await fs.writeFile(temporary, JSON.stringify(Object.fromEntries(this.#cache)), "utf8");
        await fs.rename(temporary, this.file);
      } finally {
        await fs.unlink(temporary).catch(() => {});
      }
    }).catch(() => console.warn("模型目录缓存写入失败，本次使用内存中的元数据。"));
    return this.#write;
  }

  setDisabled(ids) {
    if (ids === undefined && this.#disabled) return;
    this.#disabled = new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []);
    for (const [provider, request] of this.#pending) {
      if (!this.#disabled.has(provider.id) || !request.automatic) continue;
      request.controller.abort();
      this.#pending.delete(provider);
    }
  }

  async preview(input) {
    const result = await queryDirectory(input, this.service.sdkModels, AbortSignal.timeout(10_000));
    const api = input.api ?? "openai-completions";
    const baseUrl = resolveCustomBaseUrl(input.baseUrl, api, input.fullUrl === true);
    this.#preview = {
      key: previewKey(api, baseUrl, input.apiKey), checkedAt: Date.now(),
      models: result.models.map(({ id, contextWindow, contextSource, maxTokens }) => ({ id, contextWindow, contextSource, maxTokens })),
    };
    return result;
  }

  created(provider, apiKey) {
    const preview = this.#preview;
    if (!provider.localRuntime && preview && Date.now() - preview.checkedAt < 60_000 &&
      preview.key === previewKey(provider.api, provider.baseUrl, apiKey)) {
      this.#preview = null;
      const ids = new Set(provider.models.map((m) => m.id));
      const matched = preview.models.filter((m) => ids.has(m.id));
      if (matched.length === ids.size) {
        this.#apply(provider, matched);
        return;
      }
    }
    this.schedule(provider, { created: true });
  }

  schedule(provider, { created = false } = {}) {
    if (!provider || this.service.disposing) return;
    if (!created && (!this.#disabled || this.#disabled.has(provider.id))) return;
    const now = Date.now();
    const entry = this.#cache.get(fingerprint(provider));
    const ttl = provider.localRuntime ? RETRY_MS : REFRESH_MS;
    if (entry && now >= entry.checkedAt && now - entry.checkedAt < ttl) {
      const checked = new Set(entry.models.map((m) => m.id));
      if (provider.models.every((m) => checked.has(m.id))) return;
    }
    if ((this.#retryAfter.get(provider) ?? 0) > now) return;
    this.refresh(provider, true).catch(() => {});
  }

  refresh(provider, automatic = false) {
    if (this.service.disposing) return Promise.reject(new Error("应用正在关闭"));
    const active = this.#pending.get(provider);
    if (active) return active.promise;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    const promise = this.#fetch(provider, signal).catch((error) => {
      if (!controller.signal.aborted) this.#retryAfter.set(provider, Date.now() + RETRY_MS);
      throw error;
    }).finally(() => {
      if (this.#pending.get(provider)?.controller === controller) this.#pending.delete(provider);
    });
    this.#pending.set(provider, { controller, promise, automatic });
    return promise;
  }

  async #fetch(provider, signal) {
    const service = this.service;
    const credential = await service.authStorage.read(provider.id);
    if (credential?.type !== "api_key" || typeof credential.key !== "string" || !credential.key.trim()) {
      throw new Error("该自定义厂商尚未保存 API Key");
    }
    signal.throwIfAborted();
    const input = { baseUrl: provider.baseUrl, api: provider.api, apiKey: credential.key };
    const result = await queryDirectory(input, service.sdkModels, signal, provider);
    signal.throwIfAborted();
    if (service.disposing || !service.customProviders.includes(provider)) throw new Error("厂商配置已变更");
    await this.#apply(provider, result.models);
    return result;
  }

  #apply(provider, entries) {
    const service = this.service;
    const models = mergeMetadata(provider, entries, service.sdkModels);
    const changed = models.some((model, i) => ["contextSource", "contextWindow", "maxTokens"].some((key) => model[key] !== provider.models[i][key]));
    if (changed) {
      service.modelRuntime.registerProvider(provider.id, piProviderConfig({ ...provider, models }));
      provider.models = models;
      publishCatalog(service, provider.id);
    }
    this.#retryAfter.delete(provider);
    this.#cache.set(fingerprint(provider), {
      checkedAt: Date.now(),
      models: models.map(({ id, contextWindow, contextSource, maxTokens }) => ({ id, contextWindow, contextSource, maxTokens })),
    });
    return this.#persist();
  }

  invalidate(provider) {
    if (!provider) return;
    this.#pending.get(provider)?.controller.abort();
    this.#pending.delete(provider);
    this.#retryAfter.delete(provider);
    if (this.#cache.delete(fingerprint(provider))) void this.#persist();
  }

  async close() {
    for (const { controller } of this.#pending.values()) controller.abort();
    await this.#write;
  }
}
