const PROVIDER_ID = "openai-codex";
const CODEX_API = "openai-codex-responses";
const FIRST_PARTY_BASE_URL = "https://chatgpt.com/backend-api";
const FALLBACK_MAX_AGE_SECONDS = 15 * 60;
const MAX_TIMEOUT_MS = 2_147_483_647;

export function isOpenAICodexQuotaModel(model) {
  if (model?.provider !== PROVIDER_ID || model?.api !== CODEX_API) return false;
  const baseUrl = typeof model.baseUrl === "string" ? model.baseUrl.trim().replace(/\/+$/, "") : "";
  return baseUrl === FIRST_PARTY_BASE_URL ||
    baseUrl === `${FIRST_PARTY_BASE_URL}/codex` ||
    baseUrl === `${FIRST_PARTY_BASE_URL}/codex/responses`;
}

function numericHeader(headers, name) {
  const raw = headers[name];
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function parseOpenAICodexQuota(headers, now = Date.now() / 1000) {
  return ["primary", "secondary"].flatMap((window) => {
    const prefix = `x-codex-${window}`;
    const used = numericHeader(headers, `${prefix}-used-percent`);
    const windowMinutes = numericHeader(headers, `${prefix}-window-minutes`);
    if (used === null || !Number.isSafeInteger(windowMinutes) || windowMinutes <= 0) return [];
    const reportedReset = numericHeader(headers, `${prefix}-reset-at`);
    const resetAt = Number.isSafeInteger(reportedReset) && reportedReset > 0 ? reportedReset : null;
    const expiresAt = resetAt ?? now + Math.min(windowMinutes * 60, FALLBACK_MAX_AGE_SECONDS);
    if (expiresAt <= now) return [];
    return [{ windowMinutes, remaining: Math.max(0, 100 - used), resetAt, expiresAt }];
  });
}

/** In-memory account limits learned from the provider's own responses. */
export class OpenAICodexQuota {
  #limits = [];
  #generation = 0;
  #authChanges = 0;
  #timer;

  constructor(onChange) {
    this.onChange = onChange;
  }

  beginCredentialChange() {
    this.#authChanges++;
    this.clear();
    return () => {
      this.#authChanges--;
      this.clear();
    };
  }

  clear() {
    const hadLimits = this.#limits.length > 0;
    this.#generation++;
    this.#limits = [];
    clearTimeout(this.#timer);
    if (hadLimits) this.onChange();
  }

  observeResponse(model, next) {
    if (this.#authChanges || !isOpenAICodexQuotaModel(model)) return next;
    const generation = this.#generation;
    return (response, responseModel) => {
      if (generation === this.#generation && isOpenAICodexQuotaModel(responseModel)) {
        if (response.status === 401 || response.status === 403) {
          this.clear();
        } else if ((response.status >= 200 && response.status < 300) || response.status === 429) {
          const limits = parseOpenAICodexQuota(response.headers ?? {});
          if (limits.length) {
            this.#limits = limits;
            this.#scheduleExpiry();
            this.onChange();
          }
        }
      }
      return next?.(response, responseModel);
    };
  }

  snapshot(model) {
    if (this.#authChanges || !isOpenAICodexQuotaModel(model)) return null;
    const now = Date.now() / 1000;
    const limits = this.#limits.filter((limit) => limit.expiresAt > now)
      .map(({ windowMinutes, remaining, resetAt }) => ({ windowMinutes, remaining, resetAt }));
    return limits.length ? { providerId: PROVIDER_ID, providerName: "OpenAI Codex", planName: null, limits } : null;
  }

  #scheduleExpiry() {
    clearTimeout(this.#timer);
    if (!this.#limits.length) return;
    const nextExpiry = Math.min(...this.#limits.map((limit) => limit.expiresAt));
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(nextExpiry * 1000 - Date.now())));
    this.#timer = setTimeout(() => {
      this.#limits = this.#limits.filter((limit) => limit.expiresAt > Date.now() / 1000);
      this.#scheduleExpiry();
      this.onChange();
    }, delay);
    this.#timer.unref();
  }
}
