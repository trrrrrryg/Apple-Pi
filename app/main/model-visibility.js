/**
 * Persistent, provider-scoped model visibility settings.
 *
 * The renderer only ever receives the hidden model identifiers.  Keeping the
 * normalization here makes the on-disk file tolerant of older or hand-edited
 * versions without letting malformed entries affect the model picker.
 */
export function normalizeModelVisibility(value) {
  const source = value && typeof value === "object" && value.hidden && typeof value.hidden === "object"
    ? value.hidden
    : {};
  const hidden = {};

  for (const [providerId, modelIds] of Object.entries(source)) {
    if (typeof providerId !== "string" || !providerId.trim() || !Array.isArray(modelIds)) continue;
    const uniqueIds = [...new Set(
      modelIds.filter((modelId) => typeof modelId === "string" && modelId.trim()).map((modelId) => modelId.trim())
    )];
    if (uniqueIds.length) hidden[providerId.trim()] = uniqueIds;
  }

  return { hidden };
}

export function isModelVisible(settings, providerId, modelId) {
  if (typeof providerId !== "string" || typeof modelId !== "string") return true;
  const hidden = normalizeModelVisibility(settings).hidden;
  return !hidden[providerId]?.includes(modelId);
}

export function setStoredModelVisibility(settings, providerId, modelId, visible) {
  if (typeof providerId !== "string" || !providerId.trim()) throw new Error("厂商标识无效");
  if (typeof modelId !== "string" || !modelId.trim()) throw new Error("模型标识无效");

  const next = normalizeModelVisibility(settings);
  const normalizedProviderId = providerId.trim();
  const normalizedModelId = modelId.trim();
  const ids = new Set(next.hidden[normalizedProviderId] ?? []);
  if (visible === true) ids.delete(normalizedModelId);
  else ids.add(normalizedModelId);

  if (ids.size) next.hidden[normalizedProviderId] = [...ids];
  else delete next.hidden[normalizedProviderId];
  return next;
}

export function removeProviderVisibility(settings, providerId) {
  const next = normalizeModelVisibility(settings);
  if (typeof providerId === "string" && providerId.trim()) delete next.hidden[providerId.trim()];
  return next;
}

export function retainProviderModelVisibility(settings, providerId, modelIds) {
  const next = normalizeModelVisibility(settings);
  if (typeof providerId !== "string" || !providerId.trim()) return next;
  const available = new Set(
    Array.isArray(modelIds)
      ? modelIds.filter((modelId) => typeof modelId === "string" && modelId.trim()).map((modelId) => modelId.trim())
      : []
  );
  const retained = (next.hidden[providerId.trim()] ?? []).filter((modelId) => available.has(modelId));
  if (retained.length) next.hidden[providerId.trim()] = retained;
  else delete next.hidden[providerId.trim()];
  return next;
}
