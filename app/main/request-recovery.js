const recoveryRules = [
  ["network", /Request timed out: 模型/i, "请核对已执行的操作后点击继续。若频繁超时，可在设置 → 通用中延长模型等待时间。"],
  ["quota", /insufficient[_ ]quota|quota exceeded|billing|credit balance|usage limit reached|额度不足|余额不足/i, "账户额度不足，请核对额度或切换模型。"],
  ["auth", /\b40[13]\b|invalid[_ ]api[_ ]key|unauthenticated|unauthorized|forbidden|no api key/i, "请检查模型凭据和访问权限。"],
  ["context", /context[_ ](?:length|window|overflow)|too many tokens|prompt is too long|上下文超限/i, "请压缩会话或选用更大上下文的模型。"],
  ["rate_limit", /\b429\b|rate[_ ]limit|too many requests/i, "请求频率已达上限，请稍后继续。"],
  ["network", /fetch failed|network|timed? ?out|ECONN|EAI_AGAIN|ENOTFOUND|socket hang up/i, "请检查网络，确认已执行的操作后继续。"],
  ["provider", /\b50[0234]\b|overloaded|server_error/i, "模型服务暂时异常，请稍后继续或切换模型。"],
  ["disk_full", /ENOSPC|磁盘空间不足/i, "磁盘空间不足。请先释放空间，再检查上次写入的文件。"],
  ["file_busy", /EBUSY|resource busy|另一个程序正在使用/i, "文件正被占用。请关闭占用程序，核对文件后继续。"],
  ["filesystem", /ENOENT|EACCES|EPERM/i, "请检查文件路径、目录权限和磁盘空间。"],
];

export function recoveryState(message) {
  if (!message) return { errorKind: null, recoveryHint: null };
  const [errorKind, , recoveryHint] = recoveryRules.find(([, pattern]) => pattern.test(message))
    ?? ["unknown", null, "请检查最近的工具结果和任务状态，再决定是否继续。"];
  return { errorKind, recoveryHint };
}

function bounded(value, min, max, fallback) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

// Keep the SDK's cancellation and exponential backoff. The SDK resumes after
// the last message, never replaying a whole desktop prompt. Disable additional
// provider retries and fail closed after any potentially mutating invocation.
export function boundSdkRetries(settings, runtime) {
  const turnSettings = settings.getRetrySettings.bind(settings);
  const providerSettings = settings.getProviderRetrySettings.bind(settings);
  settings.getRetrySettings = () => {
    const saved = turnSettings();
    const maxRetries = bounded(saved.maxRetries, 0, 2, 2);
    return {
      ...saved,
      enabled: saved.enabled === true && maxRetries > 0 && !runtime?.invocationIds.size,
      maxRetries,
      baseDelayMs: bounded(saved.baseDelayMs, 100, 5_000, 2_000),
    };
  };
  settings.getProviderRetrySettings = () => ({ ...providerSettings(), maxRetries: 0 });
  return settings;
}

export function reserveInvocation(runtime, id) {
  if (!id) return { block: true, reason: "缺少工具调用编号，请重新发起操作。" };
  if (runtime.invocationIds.has(id)) return { block: true, reason: "该调用已处理，已阻止重复执行。" };
  runtime.invocationIds.add(id);
}

export function intentRestrictions(text) {
  const value = String(text ?? "");
  return {
    readOnly: /只读|仅(?:查看|阅读|检查|分析|审查)|(?:不要|禁止)(?:修改|更改|写入)(?=\s*(?:任何|所有|文件|项目|代码|磁盘|[，。；,;]|$))|\bread[ -]only\b|\b(?:do not|don't|never)\s+(?:modify|edit|write|change)\b/i.test(value),
    noCommands: /(?:不要|禁止|不得|请勿|不能|不可以|别)\s*(?:运行|执行|使用|调用)\s*(?:(?:任何的?|所有)\s*)?(?:终端|shell|bash|命令|指令)|\b(?:do not|don't|never)\s+(?:run|execute|use)\s+(?:any\s+)?(?:commands?|shell|bash)\b/i.test(value),
  };
}

export function beginIntentTurn(runtime, ...texts) {
  const intents = texts.map(intentRestrictions);
  runtime.intentRestrictions = { readOnly: intents.some(i => i.readOnly), noCommands: intents.some(i => i.noCommands) };
  runtime.forbidCommands = runtime.intentRestrictions.noCommands;
  runtime.loopStopped = false;
  runtime.toolHistory = [];
  runtime.lastToolSignature = null;
  runtime.sameToolCalls = 0;
}

export function guardIntent(runtime, name, { readOnlyTool, planTool, botTool }) {
  if (runtime.intentRestrictions?.readOnly && !planTool && (botTool || !readOnlyTool)) return { block: true, reason: "用户要求只读，已阻止此操作。" };
  if (runtime.intentRestrictions?.noCommands && !planTool && (botTool || (!readOnlyTool && !["write", "edit"].includes(name)))) return { block: true, reason: "用户禁止执行命令，已阻止此操作。" };
}

export function lastUserText(messages = []) {
  const message = [...messages].reverse().find(item => item?.role === "user");
  if (typeof message?.content === "string") return message.content;
  return Array.isArray(message?.content) ? message.content.filter(item => item?.type === "text").map(item => item.text ?? "").join("\n") : "";
}

export function guardToolLoop(runtime, context) {
  let signature;
  try { signature = JSON.stringify([context?.toolCall?.name, context?.args]); }
  catch { signature = String(context?.toolCall?.name); }
  runtime.sameToolCalls = signature === runtime.lastToolSignature ? (runtime.sameToolCalls ?? 0) + 1 : 1;
  runtime.lastToolSignature = signature;
  const recent = runtime.toolHistory ??= [];
  recent.push(signature);
  if (recent.length>12) recent.shift();
  const cyclic = [2,3].some(size=>recent.length>=4*size && recent.slice(-3*size).every((sig,i)=>sig===recent[recent.length-4*size+i]));
  if (runtime.sameToolCalls < 4 && !cyclic) return;
  runtime.loopStopped = true;
  runtime.abortRequested = true;
  try { runtime.session?.agent?.abort?.(); } catch { /* cancellation is best effort */ }
  return { block: true, reason: "工具重复调用次数过多，已停止当前轮。" };
}

// Rebuild the interrupted turn's write guard from the SDK transcript. Works
// after reopening a saved session as well as continuing in the same process.
export function guardContinuation(runtime, isReadOnly) {
  const messages = runtime.session.agent.state.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user") break;
    if (message.role === "toolResult" && message.toolCallId && message.applePiExecuted !== false && !isReadOnly(message.toolName)) {
      runtime.invocationIds.add(message.toolCallId);
    }
  }
}
