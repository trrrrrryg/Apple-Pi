const sources = {
  sdk: '内置模型目录', provider: '服务商返回', local: '本地运行时',
  legacy: '沿用旧设置，服务商未确认', fallback: '服务商未声明，按临时预算计算',
};

export function formatModelContext(model) {
  const value = Number(model?.contextWindow);
  if (!Number.isSafeInteger(value) || value <= 0 || model.contextSource === 'fallback') return '未知';
  const unit = value % 1000 === 0 ? 1000 : value % 1024 === 0 ? 1024 : 1000;
  const scaled = value >= unit ** 2 ? value / unit ** 2 : value / unit;
  const text = value < 1000 ? String(value) : `${+scaled.toFixed(1)}${value >= unit ** 2 ? 'M' : 'K'}`;
  return model.contextSource === 'legacy' ? `≈${text}` : text;
}

export function modelContextTitle(model) {
  const value = Number(model?.contextWindow);
  if (!Number.isSafeInteger(value) || value <= 0) return '暂未获取上下文长度';
  const source = sources[model.contextSource] || '模型配置';
  const field = model.contextSource === 'fallback' ? '临时预算' : '上下文';
  return `${field} ${value.toLocaleString('zh-CN')} tokens · ${source}`;
}

// Resolve IDs by provider, never by a loose display-name or suffix match.
export function catalogWithRuntimeModels(builtins, custom, records) {
  const byProvider = new Map();
  for (const [ref, model] of Object.entries(records)) {
    const separator = ref.indexOf('/');
    if (separator <= 0 || separator === ref.length - 1 || !model) continue;
    const key = ref.slice(0, separator);
    const id = ref.slice(separator + 1);
    if (!byProvider.has(key)) byProvider.set(key, new Map());
    byProvider.get(key).set(id, model.name || id);
  }
  const result = builtins.map(provider => {
    const available = byProvider.get(provider.id);
    if (!available) return provider;
    const featured = provider.models.filter(id => available.has(id));
    return { ...provider, models: [...new Set([...featured, ...available.keys()])], modelNames: Object.fromEntries(available) };
  });
  return result.concat(custom);
}

export function createModelDirectory(api, builtins, disabled = () => []) {
  let contexts = {};
  let custom = [];
  let catalog = builtins;
  const providerRevisions = new Map();
  const rebuild = () => { catalog = catalogWithRuntimeModels(builtins, custom, contexts); };
  const version = providerId => providerRevisions.get(providerId) ?? 0;
  function updateProvider({ providerId, models }) {
    if (!providerId || !models || typeof models !== 'object') return;
    providerRevisions.set(providerId, version(providerId) + 1);
    contexts = { ...contexts, ...models };
    rebuild();
  }
  async function refresh() {
    const before = new Map();
    for (const ref of Object.keys(contexts)) before.set(ref.slice(0, ref.indexOf('/')), version(ref.slice(0, ref.indexOf('/'))));
    const operation = async () => {
      try {
        const result = await api.getModelContextWindowSettings(disabled());
        if (result?.models && typeof result.models === 'object') {
          // Keep pushes received during this read; take all other providers from it.
          const next = {};
          for (const [ref, value] of Object.entries(result.models)) {
            const id = ref.slice(0, ref.indexOf('/'));
            if (version(id) === (before.get(id) ?? 0)) next[ref] = value;
          }
          for (const [ref, value] of Object.entries(contexts)) {
            const id = ref.slice(0, ref.indexOf('/'));
            if (version(id) > (before.get(id) ?? 0)) next[ref] = value;
          }
          contexts = next;
          rebuild();
        }
      } catch { /* Keep the last successful snapshot while IPC is reconnecting. */ }
      return contexts;
    };
    return operation();
  }
  return {
    refresh, updateProvider, providers: () => catalog, context: ref => contexts[ref],
    setCustom(providers) { custom = providers; rebuild(); },
    setDisabled(ids) { disabled = ids; },
  };
}
