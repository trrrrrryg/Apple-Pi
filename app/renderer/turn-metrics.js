function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function createTurnUsage(contextTokensAtStart = null) {
  return {
    baseline: count(contextTokensAtStart),
    tokens: null,
    deltaTokens: null,
    deltaUnavailable: false,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    incomplete: false,
    calls: new Map(),
  };
}

export function recordTurnUsage(acc, usage) {
  const input = count(usage?.input);
  const output = count(usage?.output);
  const read = count(usage?.cacheRead);
  const write = count(usage?.cacheWrite);
  // Pi's SDK splits cache tokens out of input and includes reasoning in output.
  const prompt = input === null ? null : input + (read ?? 0) + (write ?? 0);
  const sum = prompt !== null && output !== null ? prompt + output : null;
  const total = count(usage?.totalTokens) ?? sum;
  if (total === null) {
    acc.incomplete = true;
    acc.baseline = null;
    return;
  }
  acc.tokens = (acc.tokens ?? 0) + total;
  for (const [key, value] of Object.entries({ inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write })) {
    if (value !== null) acc[key] = (acc[key] ?? 0) + value;
  }
  // Compare successive context sizes, never add prior generated output a second time.
  if (sum !== null && acc.baseline !== null && prompt >= acc.baseline) {
    acc.deltaTokens = (acc.deltaTokens ?? 0) + sum - acc.baseline;
  } else {
    acc.deltaTokens = null;
    acc.deltaUnavailable = true;
  }
  acc.baseline = sum;
}

export function isBlockedToolResult(executed, content) {
  if (typeof executed === "boolean") return !executed;
  // Pre-2.0.1 history has no SDK execution marker.
  const text = Array.isArray(content) ? content.map(part => part?.text ?? "").join("\n") : String(content);
  return /用户拒绝执行此操作|已被阻止|Tool execution was blocked|请先使用 plan_replan|开始实现前请先调用 plan_update|用户本轮只要求生成计划/.test(text);
}

export function recordToolCall(acc, id, name, status = "pending", content = "", executed) {
  if (!id) return;
  if (status === "pending" && acc.calls.has(id)) return;
  if (executed === false || (status === "error" && isBlockedToolResult(executed, content))) {
    status = "blocked";
  }
  acc.calls.set(id, status);
}

export function summarizeTurnUsage(acc) {
  const states = [...acc.calls.values()];
  return {
    tokenScope: "sdk_usage_v2",
    tokens: acc.tokens,
    partialUsage: acc.incomplete,
    deltaTokens: acc.incomplete || acc.deltaUnavailable ? null : acc.deltaTokens,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    toolCallCount: states.filter(status => status === "done" || status === "error").length,
    failedToolCount: states.filter(status => status === "error").length,
    blockedToolCount: states.filter(status => status === "blocked").length,
    pendingToolCount: states.filter(status => status === "pending").length,
  };
}

export function historyTurnUsage(history, priorUsage) {
  const turns = [];
  let acc;
  const prior = createTurnUsage(0);
  if (priorUsage !== undefined) recordTurnUsage(prior, priorUsage);
  for (const entry of history) {
    if (entry.role === "user") {
      acc = createTurnUsage(acc ? acc.baseline : prior.baseline);
      turns.push(acc);
      continue;
    }
    if (!acc) continue;
    if (Object.hasOwn(entry, "usage")) recordTurnUsage(acc, entry.usage);
    if (entry.role === "toolCall") recordToolCall(acc, entry.id, entry.name);
    if (entry.role === "toolResult") recordToolCall(acc, entry.id, entry.name, entry.isError ? "error" : "done", entry.result, entry.applePiExecuted);
  }
  return turns.map(summarizeTurnUsage);
}

function duration(ms) {
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60000) return Number((ms / 1000).toFixed(1)) + " 秒";
  const seconds = Math.round(ms / 1000);
  return Math.floor(seconds / 60) + "分" + String(seconds % 60).padStart(2, "0") + "秒";
}

export function formatTurnMetricsText(metrics) {
  if (!metrics) return "本轮完成";
  const items = [];
  if (Number.isFinite(metrics.durationMs)) items.push("用时 " + duration(metrics.durationMs));
  if (Number.isFinite(metrics.firstOutputMs)) items.push("首输出 " + duration(metrics.firstOutputMs));
  if (metrics.toolCallCount > 0) items.push("调用 " + metrics.toolCallCount + " 次工具");
  if (metrics.blockedToolCount > 0) items.push("已阻止 " + metrics.blockedToolCount + " 次");
  if (count(metrics.tokens) === null) items.push("Token 未返回");
  else items.push((metrics.partialUsage ? "已知 " : "") + metrics.tokens.toLocaleString("en-US") + " Tokens");
  return items.join(" · ");
}

export function formatTurnMetricsDetail(metrics) {
  const lines = [];
  for (const [key, label] of [["clientToHostMs","提交到主进程"],["localPrepMs","本地准备"],["connectMs","请求至响应"],["firstOutputMs","首输出总耗时"]]) {
    if (Number.isFinite(metrics?.[key])) lines.push(label + " " + Math.round(metrics[key]) + " ms");
  }
  for (const [key, label] of [
    ["tokens", "SDK 返回总量"], ["inputTokens", "输入（不含缓存）"], ["outputTokens", "输出（含推理）"],
    ["cacheReadTokens", "缓存读取"], ["cacheWriteTokens", "缓存写入"], ["deltaTokens", "上下文增量估算"],
    ["toolCallCount", "工具调用"], ["failedToolCount", "其中失败"], ["blockedToolCount", "已阻止"],
    ["pendingToolCount", "未返回结果"], ["activeToolCount", "可用工具"], ["activeMcpServerCount", "启用的 MCP 服务"],
    ["toolSchemaBytes", "工具定义大小（字节）"],
  ]) {
    const value = count(metrics?.[key]);
    if (value !== null) lines.push(label + " " + value.toLocaleString("en-US"));
  }
  if (metrics?.bots?.length) {
    lines.push("主任务 " + (metrics.mainTokens ?? "未知"));
    lines.push(...metrics.bots.map(botSummary));
  }
  if (metrics?.partialUsage) lines.push("部分请求缺少用量，以上仅汇总已返回的数据");
  return lines.join("\n");
}

export function updateBotProgress(turn, event) {
  const bots = turn.bots ??= new Map();
  const bot = bots.get(event.invocationId) ?? { title: event.botTitle, files: [] };
  if (event.filePath && !bot.files.includes(event.filePath)) bot.files.push(event.filePath);
  bot.elapsedMs = event.elapsedMs;
  bot.usage = event.usage;
  bot.partial = event.partial;
  bot.status = event.phase === "done" ? (event.isError ? "未完成" : "已完成")
    : event.phase === "tool_start" ? event.toolName : "处理中";
  bots.set(event.invocationId, bot);
}

export function botSummary(bot) {
  return [bot.title, bot.status, duration(bot.elapsedMs),
    bot.usage ? (bot.partial ? "已知 " : "") + bot.usage.totalTokens + " Tokens" : "用量未知",
    ...(Number.isFinite(bot.usage?.cost) && bot.usage.cost > 0 ? ["估算 $" + bot.usage.cost.toFixed(5)] : []),
    ...bot.files].join(" · ");
}

export function includeBotUsage(metrics, bots) {
  if (!bots?.size) return;
  metrics.bots = [...bots.values()];
  metrics.mainTokens = metrics.tokens;
  metrics.deltaTokens = null;
  for (const bot of metrics.bots) {
    if (bot.partial || !bot.usage || metrics.tokens == null) metrics.partialUsage = true;
    for (const [key, field] of Object.entries({tokens:"totalTokens",inputTokens:"input",
        outputTokens:"output",cacheReadTokens:"cacheRead",cacheWriteTokens:"cacheWrite"})) {
      const value = count(bot.usage?.[field]);
      if (value !== null) metrics[key] = (metrics[key] ?? 0) + value;
    }
  }
}
