// Executed in a fresh, sandboxed renderer before its own scripts run.
export function installModelFixture({ width, theme, builtin }) {
  const custom = 'magpie';
  const models = [
    ['openai/gpt-6.2-sol', 'GPT-6.2 Sol', 1000000, 'provider'],
    ['openai/gpt-6.2-luna', 'GPT-6.2 Luna', 128000, 'sdk'],
    ['openai/gpt-6.2-terra', 'GPT-6.2 Terra', 256000, 'legacy'],
    ['labs/preview/auto', 'GPT-6.2 Auto', 256000, 'fallback'],
  ].map(([id, name, contextWindow, contextSource], i) => ({
    id, name, contextWindow, contextSource, visible: true, reasoning: i !== 3, multimodal: i === 0,
  }));
  const provider = {
    id: custom, name: 'MAGPIE', baseUrl: 'https://magpie.example.invalid/v1', api: 'openai-responses', models,
  };
  const builtins = ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp',
    ...Array.from({ length: 25 }, (_, i) => `deepseek-v4-preview-${i + 1}`),
  ].map((id, i) => ({
    id, name: id, visible: true, multimodal: i === 2, reasoning: true, contextWindow: 128000, contextSource: 'sdk',
  }));
  const fetched = ['Nova', 'Nova Pro', 'Orion'].map(name => ({
    id: 'labs/' + name.toLowerCase().replaceAll(' ', '-'), name, visible: true, reasoning: true,
    contextWindow: 64000, contextSource: 'provider', multimodal: false,
  }));
  const ref = model => `${custom}/${model.id}`;
  const trace = window.modelFixture = {
    width, theme, builtin, models: structuredClone(models), fetched, sets: [], levels: [], saves: [],
    unexpected: [], errors: [], visibility: [], created: [],
  };
  addEventListener('unhandledrejection', e => trace.errors.push(String(e.reason)));
  addEventListener('error', e => trace.errors.push(e.message));
  const index = {
    activeTaskId: 'test', projects: [{ id: 'project', name: '工作区', path: 'C:/demo' }],
    tasks: [{ id: 'test', title: '新建任务', sessionFile: 'test', projectId: 'project', status: 'idle' }],
  };
  let current = ref(models[0]);
  let effort = 'medium';
  localStorage.setItem('pi_current_model', current);
  localStorage.setItem('pi_color_theme', theme);
  const selected = () => provider.models.find(m => current === ref(m));
  const thinking = () => selected()?.reasoning
    ? { thinkingLevel: effort, availableThinkingLevels: ['off', 'low', 'medium', 'high'] }
    : { thinkingLevel: 'off', availableThinkingLevels: ['off'] };
  const catalog = () => [...provider.models.map(model => [ref(model), model]),
    ...builtins.map(model => ['deepseek/' + model.id, model])];
  const api = {
    loadTaskIndex: async () => structuredClone(index),
    recoverMissingTaskSessions: async () => ({ index: structuredClone(index) }),
    createSession: async () => ({ ok: true, sessionFile: 'test' }),
    getHistory: async () => [],
    getState: async () => ({
      taskId: 'test', modelRef: current, model: { ...selected(), provider: custom }, ...thinking(),
      contextUsage: { tokens: 0, contextWindow: selected()?.contextWindow },
    }),
    getUpdateStatus: async () => ({ enabled: false }),
    getMermaidDiagramSettings: async () => ({ enabled: true }),
    listIntegrations: async () => ({ skills: [], mcpServers: [] }),
    listConfiguredProviders: async () => [custom,...(builtin?['deepseek']:[]),...(trace.grok?['xai']:[])],
    onGrokDevice: fn => { trace.device=fn; },
    loginGrok: () => new Promise(resolve=>{
      trace.finishGrok=ok=>{ trace.grok=ok; resolve({ok}); };
      trace.device({host:'accounts.x.ai',code:'SAMPLE'});
    }),
    cancelGrok: async () => trace.finishGrok(false),
    listCustomProviders: async () => structuredClone([provider, ...trace.created]),
    getModelVisibilitySettings: async () => ({ hidden: { deepseek: builtins.filter(m => !m.visible).map(m => m.id) } }),
    getModelMultimodalCapabilities: async () => Object.fromEntries(catalog().map(([key, m]) =>
      [key, { enabled: m.multimodal, supported: true }])),
    getModelContextWindowSettings: async () => ({
      models: Object.fromEntries(catalog().map(([key, { contextWindow, contextSource }]) =>
        [key, { contextWindow, contextSource }])),
    }),
    getProviderModelConfiguration: async id => ({
      providerId: id, providerName: id === custom ? provider.name : 'DeepSeek', custom: id === custom,
      models: structuredClone(id === custom ? provider.models : builtins),
    }),
    setModelVisibility: async (id, modelId, visible) => {
      trace.visibility.push([id, modelId, visible]);
      builtins.find(m => m.id === modelId).visible = visible;
      return { ok: true, currentModelCleared: false };
    },
    getThinkingOptions: async () => thinking(),
    setThinkingLevel: async value => {
      trace.levels.push(value);
      effort = value;
      return thinking();
    },
    setModel: async value => {
      trace.sets.push(value);
      current = value;
      return { ok: true };
    },
    fetchConfiguredCustomProviderModels: async () => ({ models: structuredClone([...fetched, fetched[0]]) }),
    fetchCustomProviderModels: async () => ({ models: structuredClone(fetched) }),
    createCustomProvider: async ({ name, models, baseUrl, api }) => {
      const created = { id: 'demo-provider', name, models, baseUrl, api };
      trace.created.push(structuredClone(created));
      return created;
    },
    updateCustomProviderModels: async (id, draft) => {
      trace.saves.push(structuredClone({ id, draft }));
      provider.models = structuredClone(draft);
      return { ok: true, currentModelCleared: false };
    },
  };
  window.piAgent = new Proxy(api, {
    get(target, name) {
      if (name in target) return target[name];
      if (String(name).startsWith('on')) return () => () => {};
      return async () => {
        if (/^(setModelContext|prompt|saveApiKey|deleteCustom)/.test(name)) trace.unexpected.push(name);
        return [];
      };
    },
  });
}
