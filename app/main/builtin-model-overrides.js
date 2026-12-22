const DEEPSEEK_PROVIDER_ID = "deepseek";
const DEEPSEEK_VISION_SOURCE_CANDIDATES = ["deepseek-flash", "deepseek-v4-flash"];
export const DEEPSEEK_VISION_MODEL_ID = "deepseek-v4-flash-vision-exp";

export function getBuiltinModelMultimodalOverride(modelRuntime, providerId, modelId) {
  if (providerId !== DEEPSEEK_PROVIDER_ID || modelId !== DEEPSEEK_VISION_MODEL_ID) {
    return null;
  }
  const model = modelRuntime?.getModel(providerId, modelId);
  return model ? model.input?.includes("image") === true : null;
}

export function registerBuiltinModelOverrides(modelRuntime) {
  const models = [...modelRuntime.getModels(DEEPSEEK_PROVIDER_ID)];
  if (models.some((model) => model.id === DEEPSEEK_VISION_MODEL_ID)) {
    return false;
  }

  const source = DEEPSEEK_VISION_SOURCE_CANDIDATES
    .map((id) => models.find((model) => model.id === id))
    .find(Boolean);
  if (!source) {
    throw new Error(`Unable to register ${DEEPSEEK_VISION_MODEL_ID}: source model deepseek-v4-flash is unavailable`);
  }

  modelRuntime.registerProvider(DEEPSEEK_PROVIDER_ID, {
    models: [
      ...models,
      {
        ...source,
        id: DEEPSEEK_VISION_MODEL_ID,
        name: "DeepSeek V4 Flash Vision Exp",
        input: ["text", "image"],
      },
    ],
  });
  return true;
}
