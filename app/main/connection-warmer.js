/**
 * ConnectionWarmer —— 厂商 HTTP/TLS 长连接预热器
 * 在应用启动、切换模型、或用户开始输入时，提前向目标厂商的 origin 发起轻量 HEAD 探测，
 * 触发 DNS 解析 + TCP/TLS 握手并填充 Undici/Node 全局 Keep-Alive 连接池，
 * 显著降低首轮发包建连耗时（不携带任何 API Key / Token）。
 */

const KNOWN_PROVIDER_ORIGINS = Object.freeze({
  "openai-codex": "https://chatgpt.com/backend-api/codex/responses",
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com",
  "google-ai-ultra": "https://generativelanguage.googleapis.com",
  deepseek: "https://api.deepseek.com",
  zai: "https://api.z.ai",
  minimax: "https://api.minimax.io",
  "minimax-cn": "https://api.minimaxi.com",
  "kimi-coding": "https://api.kimi.com",
  xai: "https://api.x.ai",
  xiaomi: "https://api.xiaomimimo.com",
  openrouter: "https://openrouter.ai",
});

function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host.startsWith("127.");
}

export function resolveWarmupOrigin(target) {
  let raw = "";
  if (typeof target === "string") {
    raw = target.trim();
  } else if (target && typeof target === "object") {
    raw = typeof target.baseUrl === "string" && target.baseUrl.trim()
      ? target.baseUrl.trim()
      : (KNOWN_PROVIDER_ORIGINS[target.provider] || "");
  }
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // 本机明文 HTTP 回环无 DNS/TLS 耗时，跳过预热避免干扰本地服务或代理日志
    if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export class ConnectionWarmer {
  constructor({
    fetchImpl = globalThis.fetch,
    cooldownMs = 25_000,
    timeoutMs = 3_500,
    now = () => Date.now(),
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.cooldownMs = Math.max(1_000, Number(cooldownMs) || 25_000);
    this.timeoutMs = Math.max(500, Number(timeoutMs) || 3_500);
    this.now = now;
    this.lastWarmedAt = new Map();
    this.inFlight = new Map();
  }

  async warm(target, { force = false } = {}) {
    const origin = resolveWarmupOrigin(target);
    if (!origin || typeof this.fetchImpl !== "function") {
      return { ok: false, skipped: true, reason: "invalid_origin", origin: null, elapsedMs: 0 };
    }
    const existing = this.inFlight.get(origin);
    if (existing) return existing;

    const currentTime = this.now();
    const last = this.lastWarmedAt.get(origin) ?? 0;
    if (!force && last > 0 && currentTime - last < this.cooldownMs) {
      return { ok: true, skipped: true, reason: "cooldown", origin, elapsedMs: 0 };
    }

    const startedAt = this.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();

    const task = (async () => {
      try {
        await this.fetchImpl(origin, {
          method: "HEAD",
          cache: "no-store",
          redirect: "manual",
          signal: controller.signal,
        });
        const finishedAt = this.now();
        this.lastWarmedAt.set(origin, finishedAt);
        return { ok: true, skipped: false, origin, elapsedMs: Math.max(0, finishedAt - startedAt) };
      } catch (error) {
        // 即使返回网络错误或超时，也记录短暂冷却避免在断网时高频重试
        this.lastWarmedAt.set(origin, this.now());
        return {
          ok: false,
          skipped: false,
          origin,
          elapsedMs: Math.max(0, this.now() - startedAt),
          error: error?.name === "AbortError" ? "timeout" : (error?.message || "warmup_failed"),
        };
      } finally {
        clearTimeout(timer);
        this.inFlight.delete(origin);
      }
    })();

    this.inFlight.set(origin, task);
    return task;
  }

  reset() {
    this.lastWarmedAt.clear();
  }
}
