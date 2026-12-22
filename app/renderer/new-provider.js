import { formatModelContext, modelContextTitle } from './model-context.js';

export function showCustomProvider(root, { back, saved }) {
  root.innerHTML = `<section class="ms-create">
    <header><button class="ms-back" id="btn-back-to-provider-list" type="button" aria-label="返回模型设置">←</button><h4>添加自定义服务</h4></header>
    <form id="custom-provider-form" autocomplete="off">
      <div class="ms-fields">
        <label>服务名称<input name="name" required maxlength="60" placeholder="例如 Magpie"></label>
        <label>协议<select name="api"><option value="openai-completions">OpenAI Chat Completions</option><option value="openai-responses">OpenAI Responses</option><option value="anthropic-messages">Anthropic Messages</option><option value="google-generative-ai">Google Generative AI</option></select></label>
        <div class="ms-address"><div><label for="ms-url">服务地址</label><label><input name="fullUrl" type="checkbox">使用完整路径</label></div>
          <input name="baseUrl" id="ms-url" required type="url" spellcheck="false" placeholder="https://api.example.com"></div>
        <label>API Key<input name="apiKey" type="password" required autocomplete="new-password" placeholder="输入服务密钥"></label>
      </div>
      <header><h4>模型</h4><button type="button" class="ms-manage" id="btn-fetch-custom-models">获取模型列表</button>
        <button id="btn-add-custom-model" class="ms-manage" type="button">＋ 手动添加</button></header>
      <p id="custom-model-catalog-status" role="status">勾选需要的模型，或直接填写模型 ID。上下文长度自动识别。</p>
      <div class="ms-directory" hidden><input type="search" placeholder="搜索模型名称或 ID" aria-label="搜索可用模型"><div class="ms-options"></div></div>
      <section class="ms-drafts"><div class="ms-columns"><span>模型 ID</span><span>显示名称</span><span>上下文</span><span>推理</span><span>图片</span></div><div id="custom-model-list"></div></section>
      <footer><span class="ms-error" role="alert"></span><button class="ms-primary" type="submit">添加服务</button></footer>
    </form></section>`;
  const form = root.querySelector('form');
  const el = name => form.elements.namedItem(name);
  const find = selector => root.querySelector(selector);
  const list = find('#custom-model-list');
  const status = find('#custom-model-catalog-status');
  const directory = find('.ms-directory');
  const search = directory.querySelector('input');
  const options = find('.ms-options');
  const fetchBtn = find('#btn-fetch-custom-models');
  const submit = find('[type="submit"]');
  const error = find('.ms-error');
  const previous = find('#btn-back-to-provider-list');
  let revision = 0;
  const models = new Map();
  const rows = () => [...list.children];
  const idOf = row => row.querySelector('.custom-model-id').value.trim();
  const selected = id => rows().find(row => idOf(row) === id);
  function connection() {
    return { api: el('api').value, fullUrl: el('fullUrl').checked, baseUrl: el('baseUrl').value.trim(), apiKey: el('apiKey').value.trim() };
  }
  function sync(row, fill = false) {
    const model = models.get(idOf(row));
    const badge = row.querySelector('output');
    badge.textContent = model ? formatModelContext(model) : '自动';
    badge.title = model ? modelContextTitle(model) : '保存后自动识别上下文长度';
    if (!fill) return;
    row.querySelector('.custom-model-name').value = model?.name && model.name !== model.id ? model.name : '';
    row.querySelector('.ms-reason').checked = model?.reasoning === true;
    row.querySelector('.ms-vision').checked = model?.multimodal === true;
  }
  function drawOptions() {
    const q = search.value.toLowerCase().trim();
    const ids = new Set(rows().map(idOf));
    const fragment = document.createDocumentFragment();
    for (const model of models.values()) {
      if (q && !`${model.id} ${model.name || ''}`.toLowerCase().includes(q)) continue;
      const item = document.createElement('label');
      item.innerHTML = '<input type="checkbox"><span></span><small></small>';
      const check = item.querySelector('input');
      check.dataset.addModel = model.id;
      check.checked = ids.has(model.id);
      item.querySelector('span').textContent = model.name && model.name !== model.id ? `${model.name} · ${model.id}` : model.id;
      item.querySelector('small').textContent = formatModelContext(model);
      item.title = modelContextTitle(model);
      fragment.append(item);
    }
    if (!fragment.childNodes.length) fragment.append('没有匹配的模型');
    options.replaceChildren(fragment);
  }
  function append(id = '') {
    const row = document.createElement('div');
    row.className = 'ms-draft';
    row.innerHTML = `<input aria-label="模型 ID" class="custom-model-id" maxlength="160" placeholder="模型 ID" spellcheck="false">
      <input aria-label="显示名称" class="custom-model-name" maxlength="160" placeholder="可选">
      <output aria-label="上下文"></output><label><input type="checkbox" aria-label="支持推理" class="ms-reason"><span>推理</span></label>
      <label><input type="checkbox" aria-label="支持图片" class="ms-vision"><span>图片</span></label>
      <button type="button" aria-label="移除此模型" title="移除">×</button>`;
    list.append(row);
    const input = row.querySelector('.custom-model-id');
    input.value = id;
    sync(row, true);
    input.oninput = () => { sync(row, true); if (models.size) drawOptions(); };
    row.querySelector('button').onclick = () => { row.remove(); if (models.size) drawOptions(); };
    return input;
  }
  options.onchange = event => {
    const check = event.target;
    const id = check.dataset.addModel;
    if (!id) return;
    if (check.checked && !selected(id)) {
      const empty = selected('');
      if (empty) { empty.querySelector('.custom-model-id').value = id; sync(empty, true); }
      else append(id);
    } else if (!check.checked) selected(id)?.remove();
  };
  function invalidate() {
    revision++;
    fetchBtn.disabled = false;
    models.clear();
    directory.hidden = true;
    options.replaceChildren();
    el('baseUrl').placeholder = el('fullUrl').checked ? 'https://api.example.com/v1' : 'https://api.example.com';
    for (const row of rows()) sync(row);
    status.textContent = '保存后自动识别上下文长度，也可获取模型列表批量选择。';
  }
  for (const key of ['baseUrl','apiKey','api','fullUrl']) el(key).oninput = invalidate;
  search.oninput = drawOptions;
  search.onkeydown = e => { if (e.key === 'Enter') e.preventDefault(); };
  fetchBtn.onclick = async () => {
    if (!el('baseUrl').reportValidity() || !el('apiKey').reportValidity()) return;
    const ticket = ++revision;
    fetchBtn.disabled = true;
    status.textContent = '正在读取模型目录…';
    error.textContent = '';
    try {
      const result = await window.piAgent.fetchCustomProviderModels(connection());
      if (ticket !== revision || !form.isConnected) return;
      models.clear();
      for (const m of result.models) if (m.id) models.set(m.id, m);
      status.textContent = `找到 ${models.size} 个模型，勾选后可在下方编辑。`;
      directory.hidden = !models.size;
      for (const row of rows()) sync(row);
      search.value = '';
      drawOptions();
      search.focus();
    } catch (e) {
      if (ticket === revision) status.textContent = `${e.message}。可直接填写模型 ID。`;
    } finally { if (ticket === revision) fetchBtn.disabled = false; }
  };
  function getModels() {
    const seen = new Set();
    const result = [];
    for (const row of rows()) {
      const id = idOf(row);
      const name = row.querySelector('.custom-model-name').value.trim();
      if (!id && !name) continue;
      if (!id || seen.has(id)) {
        row.querySelector('.custom-model-id').focus();
        throw new Error(id ? `重复的模型 ID：${id}` : '请填写模型 ID');
      }
      seen.add(id);
      const meta = models.get(id);
      result.push({ id, name: name || id, reasoning: row.querySelector('.ms-reason').checked,
        multimodal: row.querySelector('.ms-vision').checked, contextWindow: meta?.contextWindow,
        contextSource: meta?.contextSource, maxTokens: meta?.maxTokens });
    }
    if (!result.length) throw new Error('请选择或填写至少一个模型');
    return result;
  }
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    error.textContent = '';
    try {
      const input = { ...connection(), name: el('name').value.trim(), models: getModels() };
      form.inert = previous.disabled = submit.disabled = true;
      const provider = await window.piAgent.createCustomProvider(input);
      el('apiKey').value = '';
      if (form.isConnected) await saved(provider);
    } catch (e) { error.textContent = e.message || '添加服务失败'; }
    finally { form.inert = previous.disabled = submit.disabled = false; }
  };
  find('#btn-add-custom-model').onclick = () => append().focus();
  previous.onclick = back;
  append();
  el('name').focus();
}
