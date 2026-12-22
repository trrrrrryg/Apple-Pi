/**
 * 按模型家族与具体版本校准思考程度档位（数量 + 底层映射 + 前端展示命名）。
 * 既用于内置 SDK 模型的冗余档位去重与官方命名展示，
 * 也用于自定义厂商（如 Magpie / OpenRouter / NewAPI 等代理）模型注册时的精准校准。
 */

export const DEFAULT_THINKING_LEVEL_LABELS = Object.freeze({
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
});

export const DEFAULT_CUSTOM_THINKING_LEVEL_MAP = Object.freeze({
  off: "none",
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
});

function modelFingerprint(model) {
  const parts = [model?.id, model?.name, model?.provider]
    .filter((v) => typeof v === "string" && v.trim())
    .map((v) => v.toLowerCase());
  return parts.join(" ");
}

/**
 * 为自定义厂商的推理模型解析最贴合真实模型的 thinkingLevelMap。
 * 若用户/上游已显式传入 thinkingLevelMap，则优先保留。
 */
export function resolveCustomThinkingLevelMap(model) {
  if (!model?.reasoning) return undefined;
  if (model.thinkingLevelMap && typeof model.thinkingLevelMap === "object") {
    return { ...model.thinkingLevelMap };
  }
  const fp = modelFingerprint(model);

  // ── OpenAI GPT-6 / GPT-5.6 / Codex 家族 ──
  // 强制推理型（Astra / 6.1-Sol / 6.2-Sol / 5.6-Cyber / 6-Cyber）：5 档 low ~ max (Ultra)
  if (/\bgpt-6(\.\d+)?[-_\s]?(astra|cyber)\b/.test(fp)
    || /\bgpt-6\.[12][-_\s]?sol\b/.test(fp)
    || /\bgpt-5\.6[-_\s]?cyber\b/.test(fp)) {
    return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  }
  // 支持关闭的 GPT-6 / 5.6 / Daybreak（Luna / 6-Sol / 6.1-Terra / 5.6-Luna/Sol/Terra）：6 档 off ~ max (Ultra)
  if (/\bgpt-6(\.\d+)?\b/.test(fp) || /\bgpt-5\.6\b/.test(fp) || /\bgpt-daybreak\b/.test(fp)) {
    return { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  }
  // GPT-5.2 ~ 5.5 Pro：3 档 medium / high / xhigh
  if (/\bgpt-5\.[2-5][-_\s]?pro\b/.test(fp)) {
    return { off: null, minimal: null, low: null, medium: "medium", high: "high", xhigh: "xhigh", max: null };
  }
  // GPT-5.2 ~ 5.5 / 5.3-codex：5 档 off / low / medium / high / xhigh
  if (/\bgpt-5\.[2-5]\b/.test(fp)) {
    return { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null };
  }
  // GPT-5.1：4 档 off / low / medium / high
  if (/\bgpt-5\.1\b/.test(fp)) {
    return { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
  }
  // GPT-5 / mini / nano：4 档 minimal / low / medium / high
  if (/\bgpt-5\b/.test(fp)) {
    return { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null };
  }
  // OpenAI o3 / o4：3 档 low / medium / high
  if (/\bo[34](?:[-_\s]?(pro|mini))?\b/.test(fp)) {
    return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
  }

  // ── DeepSeek 家族 ──
  // DeepSeek-Flash / V4.1-Flash / V4-Flash：5 档 off / low / medium / high / max
  if (/\bdeepseek[-_\s]?(?:v4(?:\.\d+)?[-_\s]?)?flash\b/.test(fp) || /\bdfmodel\b/.test(fp)) {
    return { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: "max" };
  }
  // DeepSeek V4 Pro / R1 / Reasoner：3 档 off / high / max
  if (/\bdeepseek\b/.test(fp)) {
    return { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" };
  }

  // ── MiniMax 家族 ──
  // MiniMax M4 / M3.1-Flash：强制推理 5 档 low / medium / high / xhigh / max
  if (/\bminimax[-_\s]?(m4|m3\.1)\b/.test(fp) || /\bmmodel_latest\b/.test(fp)) {
    return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  }
  if (/\bminimax\b/.test(fp)) {
    return { off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null };
  }

  // ── 智谱 GLM 家族 ──
  // GLM-5.4 / GLM-5.3：强制推理 4 档 low / medium / high / max
  if (/\bglm[-_\s]?5\.[34]\b/.test(fp) || /\bgmodel_latest\b/.test(fp)) {
    return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: "max" };
  }
  // GLM-5.2：3 档 off / high / max
  if (/\bglm[-_\s]?5\.2\b/.test(fp)) {
    return { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" };
  }

  // ── Anthropic Claude 家族 ──
  if (/\bclaude[-_\s]?(opus|sonnet)[-_\s]?5[-_\s.]?5\b/.test(fp)) {
    return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  }
  if (/\bclaude[-_\s]?haiku[-_\s]?5[-_\s.]?5\b/.test(fp)) {
    return { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  }
  if (/\bclaude[-_\s]?fable[-_\s]?5\b/.test(fp)) {
    return { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  }
  if (/\bclaude[-_\s]?(opus|sonnet)[-_\s]?(5|4[-_\s.]?[78])\b/.test(fp)) {
    return { off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  }
  if (/\bclaude[-_\s]?(opus|sonnet)[-_\s]?4[-_\s.]?6\b/.test(fp)) {
    return { off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: "max" };
  }

  // ── Google Gemini / Gemma 家族 ──
  if (/\bgemini[-_\s]?4[-_\s]?(hydrogen|neon)\b/.test(fp)) {
    return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null };
  }
  if (/\bgemini[-_\s]?(4[-_\s]?(argon|carbon)|3\.[78][-_\s]?flash|3\.\d+[-_\s]?pro)\b/.test(fp)) {
    return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
  }
  if (/\bgemini[-_\s]?3(\.\d+)?[-_\s]?flash\b/.test(fp)) {
    return { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null };
  }
  if (/\bgemma[-_\s]?4\b/.test(fp)) {
    return { off: null, minimal: "minimal", low: null, medium: null, high: "high", xhigh: null, max: null };
  }

  // ── xAI Grok 家族 ──
  if (/\bgrok[-_\s]?4\.[5-9]\b/.test(fp)) {
    return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null };
  }
  if (/\bgrok[-_\s]?4\.3\b/.test(fp)) {
    return { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null };
  }

  // ── Kimi / Moonshot 家族 ──
  if (/\b(kimi|k3(\.\d+)?)\b/.test(fp)) {
    return { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" };
  }

  // ── 小米 MiMo 家族 ──
  if (/\bmimo[-_\s]?v?2\.6\b/.test(fp)) {
    return { off: "off", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null };
  }

  // 其他未知自定义推理模型：通用 6 档（关闭 ~ 最大）
  return { ...DEFAULT_CUSTOM_THINKING_LEVEL_MAP };
}

/**
 * 去除内置 SDK 中的冗余别名档位（例如 openai-codex 中 minimal 与 low 均映射到 "low"）。
 */
export function getEffectiveThinkingLevels(model, rawLevels) {
  const list = Array.isArray(rawLevels) ? [...new Set(rawLevels)] : ["off"];
  if (!model?.thinkingLevelMap || list.length < 2) return list;
  const map = model.thinkingLevelMap;
  if (list.includes("minimal") && list.includes("low") && map.minimal === "low" && (map.low === "low" || map.low === undefined)) {
    return list.filter((lv) => lv !== "minimal");
  }
  return list;
}

/**
 * 当已保存档位指向被去重的别名（如 codex 的 minimal -> low）时，规范化到有效档位。
 */
export function normalizeThinkingLevel(model, level, effectiveLevels) {
  if (!Array.isArray(effectiveLevels) || effectiveLevels.length === 0) return level || "off";
  if (effectiveLevels.includes(level)) return level;
  if (level === "minimal" && model?.thinkingLevelMap?.minimal === "low" && effectiveLevels.includes("low")) {
    return "low";
  }
  return effectiveLevels[0];
}

/**
 * 返回针对当前模型校准后的各档位官方展示名称。
 * 例如：GPT-6 / Codex 最高档显示 "Ultra"；DeepSeek / Claude / MiniMax / GLM / Kimi 最高档显示 "Max"；
 * MiMo 等开关型思考模型显示 "关闭" / "深度思考"。
 */
export function getThinkingLevelLabelsForModel(model, availableLevels = []) {
  const levels = Array.isArray(availableLevels) ? availableLevels : [];
  const fp = modelFingerprint(model);

  // 开关型思考模型（仅 off + high，如 MiMo V2.6）
  if (levels.length === 2 && levels[0] === "off" && levels[1] === "high") {
    return {
      ...DEFAULT_THINKING_LEVEL_LABELS,
      off: "关闭",
      high: "深度思考",
    };
  }

  // OpenAI GPT-6 / GPT-5.6 / Codex 家族：最高档校准为 Ultra
  if (/\bgpt-(?:6|5\.6|daybreak)\b/.test(fp) || model?.provider === "openai-codex") {
    return {
      ...DEFAULT_THINKING_LEVEL_LABELS,
      xhigh: "超高",
      max: "Ultra",
    };
  }

  // DeepSeek / Claude / MiniMax / GLM / Kimi / Qwen：最高档校准为 Max
  if (/\b(deepseek|dfmodel|claude|minimax|mmodel_latest|glm|gmodel_latest|kimi|k3|qwen)\b/.test(fp)
    || ["deepseek", "anthropic", "minimax", "minimax-cn", "zai", "kimi-coding"].includes(model?.provider)) {
    return {
      ...DEFAULT_THINKING_LEVEL_LABELS,
      xhigh: "超高",
      max: "Max",
    };
  }

  // Google Gemini / Gemma：极低 / 低 / 中 / 高 / 极高
  if (/\b(gemini|gemma)\b/.test(fp) || ["google", "google-vertex", "google-ai-ultra"].includes(model?.provider)) {
    return {
      ...DEFAULT_THINKING_LEVEL_LABELS,
      xhigh: "极高",
      max: "Max",
    };
  }

  // xAI Grok：关闭 / 低 / 中 / 高 / 超高
  if (/\bgrok\b/.test(fp) || model?.provider === "xai") {
    return {
      ...DEFAULT_THINKING_LEVEL_LABELS,
      xhigh: "超高",
      max: "Max",
    };
  }

  return { ...DEFAULT_THINKING_LEVEL_LABELS };
}
