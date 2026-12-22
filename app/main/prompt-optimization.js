const MIN_SOFT_CONTEXT_TOKENS = 8 * 1024;
const DEFAULT_SOFT_CONTEXT_TOKENS = 64 * 1024;

function normalizedIds(value, knownIds) {
  const known = new Set(Array.isArray(knownIds) ? knownIds : []);
  return [...new Set((Array.isArray(value) ? value : [])
    .filter((id) => typeof id === "string" && known.has(id)))]
    .sort((left, right) => left.localeCompare(right));
}

/**
 * Convert renderer-provided selection data into a safe, deterministic scope.
 * Unknown IDs are ignored so the renderer never controls arbitrary tool names.
 */
export function normalizeExecutionScope(scope, knownMcpServerIds = [], knownSkillIds = []) {
  return {
    mcpServerIds: normalizedIds(scope?.mcpServerIds, knownMcpServerIds),
    skillIds: normalizedIds(scope?.skillIds, knownSkillIds),
    ...(typeof scope?.teamCollab === "boolean" ? { teamCollab: scope.teamCollab } : {}),
    taskId: typeof scope?.taskId === "string" ? scope.taskId.slice(0, 160) : null,
    clientSubmittedAt: Number.isFinite(Number(scope?.clientSubmittedAt))
      ? Number(scope.clientSubmittedAt)
      : null,
  };
}

/** Build the deterministic active tool list for one agent turn. */
export function buildActiveToolNames(baseToolNames, mcpToolNamesByServerId, selectedMcpServerIds) {
  const names = new Set(Array.isArray(baseToolNames) ? baseToolNames : []);
  const selected = new Set(Array.isArray(selectedMcpServerIds) ? selectedMcpServerIds : []);
  for (const [serverId, toolNames] of mcpToolNamesByServerId instanceof Map ? mcpToolNamesByServerId : []) {
    if (!selected.has(serverId)) continue;
    for (const name of toolNames || []) names.add(name);
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

/**
 * Keep short-context models proportional while capping large-context models at
 * a useful latency budget.  Compaction still retains the SDK's recent context.
 */
export function getSoftContextBudget(contextWindow) {
  const windowTokens = Math.floor(Number(contextWindow));
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return null;

  const target = windowTokens <= 128 * 1024
    ? Math.floor(windowTokens * 0.375)
    : Math.floor(windowTokens * 0.25);
  const safeMinimum = Math.min(MIN_SOFT_CONTEXT_TOKENS, Math.floor(windowTokens / 2));
  const budget = Math.max(safeMinimum, Math.min(DEFAULT_SOFT_CONTEXT_TOKENS, target));
  // Leave a small request/response reserve even for unusually small contexts.
  return Math.max(safeMinimum, Math.min(budget, Math.max(safeMinimum, windowTokens - 4 * 1024)));
}

export function shouldScheduleSoftCompaction({ tokens, contextWindow, messageCount = 0 }) {
  const budget = getSoftContextBudget(contextWindow);
  return Boolean(
    budget
      && Number.isFinite(Number(tokens))
      && Number(tokens) > budget
      && Number(messageCount) >= 8,
  );
}

/** Estimate the provider-visible portion of custom tool definitions without serializing executors. */
export function estimateToolSchemaBytes(tools) {
  const safeTools = (Array.isArray(tools) ? tools : []).map((tool) => ({
    name: tool?.name ?? "",
    label: tool?.label ?? "",
    description: tool?.description ?? "",
    parameters: tool?.parameters ?? {},
    promptSnippet: tool?.promptSnippet ?? "",
    promptGuidelines: tool?.promptGuidelines ?? [],
  }));
  return Buffer.byteLength(JSON.stringify(safeTools), "utf8");
}

/** Stable order protects request-prefix caching when MCP servers return tools in a different order. */
export function sortToolsByName(tools) {
  return [...(Array.isArray(tools) ? tools : [])]
    .sort((left, right) => String(left?.name ?? "").localeCompare(String(right?.name ?? "")));
}
