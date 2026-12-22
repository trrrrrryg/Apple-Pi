import { formatModelContext, modelContextTitle } from "./model-context.js";

const esc = (v) => String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const sources = { provider: "厂商", local: "本地", sdk: "SDK", legacy: "历史配置", fallback: "默认值" };
const clean = (m) => ({ ...m, id: m.id.trim(), name: m.name?.trim() || m.id.trim(), visible: m.visible !== false });
const fingerprint = (models) => JSON.stringify(models.map((m) => {
  const { id, name, reasoning, multimodal, visible } = clean(m);
  return [id, name, !!reasoning, !!multimodal, visible];
}));
function copyContext(model, record) {
  for (const key of ['contextWindow', 'contextSource', 'maxTokens']) {
    if (record?.[key] != null) model[key] = record[key];
    else delete model[key];
  }
}
const button = (action, label, primary = false) => `<button type="button" data-action="${action}" class="pmd-btn${primary ? ' pmd-primary' : ''}">${label}</button>`;

function context(model) {
  if (!model.contextWindow) return '<span class="pmd-context" title="保存后按模型 ID 匹配">待匹配</span>';
  return `<span class="pmd-context" title="${esc(modelContextTitle(model))}">${esc(formatModelContext(model))}<small>${sources[model.contextSource] || '默认值'}</small></span>`;
}

function identity(m) {
  return `<span class="pmd-identity"><strong title="${esc(m.name || m.id)}">${esc(m.name || m.id)}</strong>${m.name && m.id !== m.name ? `<small title="${esc(m.id)}">${esc(m.id)}</small>` : ''}</span>`;
}

export function createProviderModelDialog(hooks) {
  const api = window.piAgent;
  const modal = document.getElementById("provider-model-config-modal");
  const root = modal.querySelector("#provider-model-config-content");
  const close = modal.querySelector("#btn-close-provider-model-config");
  const find = (selector) => root.querySelector(selector);
  const action = (key) => find(`[data-action="${key}"]`);
  let state;
  const active = (id) => !!id && hooks.getCurrentModel() === `${state.providerId}/${id}`;
  const dirty = () => state.custom && fingerprint(state.models) !== state.base;
  const status = (text, error = false) => {
    const el = find("#provider-model-config-status");
    el.textContent = text;
    el.dataset.tone = error ? "error" : "info";
  };

  function updateContexts(updates) {
    const s = state;
    const cells = root.querySelectorAll('[data-index] .pmd-context');
    for (const [id, record] of updates) s.metadata.set(id, { ...record });
    for (const list of [s.models, s.catalog]) {
      list?.forEach((m, i) => {
        const record = updates.get(m.id.trim());
        if (!record) return;
        copyContext(m, record);
        if ((s.remote ? s.catalog : s.models) !== list) return;
        const cell = cells[i];
        if (cell) cell.outerHTML = context(m);
      });
    }
  }

  api.onModelContextChanged?.(({ providerId, models }) => {
    if (!state || state.providerId !== providerId) return;
    const prefix = `${providerId}/`;
    updateContexts(new Map(Object.entries(models || {}).filter(([ref]) => ref.startsWith(prefix))
      .map(([ref, record]) => [ref.slice(prefix.length), record])));
  });

  function closeProviderModelConfig() {
    if (!state) return true;
    if (state.busy) return false;
    if (dirty()) {
      const prompt = find(".pmd-discard");
      prompt.hidden = false;
      find(".pmd-editor").inert = true;
      action("keep-editing").focus();
      return false;
    }
    dismiss();
    return true;
  }

  function dismiss() {
    const { trigger, providerId } = state;
    state = null;
    modal.classList.add("hidden");
    modal.setAttribute("aria-hidden", "true");
    // Keep the panel at its current height while it fades out. A new open
    // replaces the content itself and must not be cleared by an old exit.
    Promise.allSettled(modal.getAnimations().map(animation => animation.finished)).then(() => {
      if (!state) root.replaceChildren();
    });
    const replacement = [...document.querySelectorAll('[data-action="configure-provider-models"]')].find(el => el.dataset.provider === providerId);
    (trigger?.isConnected ? trigger : replacement)?.focus();
  }

  async function openProviderModelConfig(providerId, trigger = document.activeElement) {
    if (state && !closeProviderModelConfig()) return;
    const s = state = { providerId, trigger, query: "", remoteQuery: "", selected: new Set(), catalog: [], metadata: new Map() };
    modal.classList.remove("hidden");
    modal.setAttribute("aria-hidden", "false");
    const title = modal.querySelector("#provider-model-config-title");
    const kicker = modal.querySelector("#provider-model-config-kicker");
    title.textContent = "模型配置";
    kicker.textContent = providerId;
    root.innerHTML = '<p class="pmd-empty" role="status">正在读取模型配置…</p>';
    close.focus();
    try {
      const config = await api.getProviderModelConfiguration(providerId);
      if (state !== s) return;
      s.capabilities = config.custom ? {} : await api.getModelMultimodalCapabilities().catch(() => ({}));
      if (state !== s) return;
      s.custom = !!config.custom;
      s.models = config.models.map(clean);
      s.base = fingerprint(s.models);
      for (const m of s.models) {
        if (s.metadata.has(m.id)) copyContext(m, s.metadata.get(m.id));
        else s.metadata.set(m.id, { ...m });
      }
      title.textContent = `${config.providerName || providerId} · 模型配置`;
      kicker.textContent = s.custom ? "自定义厂商" : "内置厂商";
      render();
    } catch (error) {
      if (s !== state) return;
      root.innerHTML = `<div class="pmd-empty" role="alert">读取失败，${esc(error.message)} ${button('reload', '重试')}</div>`;
    }
  }

  function row(m, index, ids) {
    const { custom, remote, selected, capabilities, providerId, models } = state;
    const current = active(m.id);
    const name = esc(m.name || m.id || '新模型');
    if (remote) return `<label class="pmd-row pmd-choice" data-index="${index}">
      <input type="checkbox" data-fetched-id="${esc(m.id)}" aria-label="选择 ${name}" ${ids.has(m.id) ? 'disabled' : selected.has(m.id) ? 'checked' : ''}>
      ${identity(m)}${context(m)}<span class="pmd-hint">${ids.has(m.id) ? '已添加' : m.reasoning ? '支持推理' : ''}</span></label>`;
    const imageBlocked = !custom && !m.multimodal && capabilities?.[`${providerId}/${m.id}`]?.supported === false;
    const toggle = (field, title, attrs, reason = '') => `<label class="pmd-switch" title="${esc(reason || title)}">
      <span class="pmd-mobile">${title}</span><input type="checkbox" role="switch" ${attrs} data-model-index="${index}" data-field="${field}"
        aria-label="${title} ${name}${reason ? '，' + esc(reason) : ''}" ${m[field] ? 'checked' : ''} ${reason ? 'disabled' : ''}></label>`;
    return `<div class="pmd-row ${custom ? 'pmd-custom' : 'pmd-builtin'}" data-index="${index}">
      ${custom ? `<input type="text" data-custom-model-id data-field="id" value="${esc(m.id)}" maxlength="160" placeholder="模型 ID" title="${esc(m.id)}" aria-label="模型 ID" ${current ? 'readonly' : ''}>
        <input type="text" data-custom-model-name data-field="name" value="${esc(m.name)}" maxlength="160" placeholder="显示名称（可选）" aria-label="显示名称">` : identity(m)}
      ${context(m)}${custom ? toggle('reasoning', '推理', 'data-custom-model-reasoning') : ''}
      ${toggle('multimodal', '图像', 'data-action="toggle-model-image"', imageBlocked ? '厂商未声明图像支持' : '')}
      ${current ? '<span class="pmd-current" title="请先切换对话模型再隐藏或移除">当前</span>' : toggle('visible', '显示', 'data-action="toggle-model-visibility"')}
      ${custom ? `<button type="button" class="pmd-remove" data-action="remove-custom-dialog-model" data-model-index="${index}" aria-label="移除 ${name}" title="${current ? '请先切换对话模型' : '移除模型'}" ${current || models.length <= 1 ? 'disabled' : ''}>×</button>` : ''}
    </div>`;
  }

  function render(focus = '#pmd-search') {
    const { custom, remote, models, catalog, query, remoteQuery } = state;
    const ids = new Set(models.map(m => m.id.trim()));
    const columns = remote ? ['','可用模型','上下文','状态'] : custom ? ['模型 ID','显示名称','上下文','推理','图像','显示',''] : ['模型名称 / ID','上下文','图像','显示'];
    root.innerHTML = `<div class="pmd-editor">
      <div class="pmd-tools">${remote ? button('back-to-models', '‹ 返回配置') : ''}
        <input id="pmd-search" type="search" placeholder="搜索模型名称或 ID" aria-label="搜索模型名称或 ID" value="${esc(remote ? remoteQuery : query)}">
        ${custom ? button('fetch-configured-custom-models', remote ? '刷新列表' : '获取模型列表') : button('reload', '刷新')}
        ${remote ? button('select-results', '全选结果') : custom ? button('add-custom-dialog-model', '＋ 手动添加') : button('show-all-provider-models', '全部显示')}
      </div>
      <div class="pmd-list" role="group" aria-label="${remote ? '可用模型' : '模型配置'}" style="--pmd-rows:${Math.max(3, Math.min(12, (remote ? catalog : models).length))}">
        <div class="pmd-row pmd-head ${remote ? 'pmd-choice' : custom ? 'pmd-custom' : 'pmd-builtin'}">${columns.map(c => `<span>${c}</span>`).join('')}</div>
        ${(remote ? catalog : models).map((m, i) => row(m, i, ids)).join('')}
        <div class="pmd-empty" hidden></div>
      </div>
      <div class="pmd-foot"><span class="pmd-count"></span><p id="provider-model-config-status" role="status" aria-live="polite"></p>
        ${remote ? button('add-fetched-dialog-model', '加入所选', true) : custom ? button('close-provider-model-config','取消') + button('save-custom-dialog-models','保存模型配置',true) : button('close-provider-model-config','完成',true)}</div>
      </div><div class="pmd-discard" hidden role="alert"><strong>放弃未保存的模型配置？</strong>${button('discard', '放弃更改')}${button('keep-editing','继续编辑',true)}</div>`;
    status(remote ? '勾选后加入配置，再保存。' : custom ? '图像指图片输入，显示控制对话列表。' : '修改即时保存，隐藏后不在对话列表显示。');
    filter();
    find(focus)?.focus();
  }

  function filter() {
    const { remote, models, catalog } = state;
    const list = remote ? catalog : models;
    const key = find('#pmd-search').value.trim().toLowerCase();
    let count = 0;
    for (const el of root.querySelectorAll('[data-index]')) {
      const m = list[el.dataset.index];
      el.hidden = !`${m.name} ${m.id}`.toLowerCase().includes(key);
      if (!el.hidden) count++;
    }
    const empty = find('.pmd-empty');
    empty.hidden = count > 0;
    empty.textContent = key ? '没有匹配的模型，请换个名称或 ID。' : remote ? '厂商未返回模型，可刷新列表或返回手动添加。' : '暂无模型';
    find('.pmd-count').textContent = `${count} / ${list.length} 个模型`;
    if (remote) selection();
  }

  const choices = () => [...root.querySelectorAll('.pmd-choice:not([hidden]) input:enabled')];
  function selection() {
    const add = action('add-fetched-dialog-model');
    const available = choices();
    add.textContent = `加入所选 (${state.selected.size})`;
    add.disabled = !state.selected.size;
    action('select-results').disabled = !available.length;
    action('select-results').textContent = available.some(el => !el.checked) || !available.length ? '全选结果' : '取消全选';
  }

  async function fetchModels() {
    const s = state;
    const btn = action('fetch-configured-custom-models');
    if (s.fetching) return;
    s.fetching = true;
    btn.disabled = true;
    btn.textContent = '获取中…';
    try {
      const result = await api.fetchConfiguredCustomProviderModels(s.providerId);
      if (state !== s || !btn.isConnected || s.busy || find('.pmd-editor').inert) return;
      const map = new Map();
      for (const m of result.models ?? []) if (m.id?.trim()) map.set(m.id.trim(), clean(m));
      updateContexts(map);
      s.catalog = [...map.values()];
      const ids = new Set(s.models.map(m => m.id.trim()));
      s.selected = new Set([...s.selected].filter(id => map.has(id) && !ids.has(id)));
      s.remote = true;
      render();
    } catch (error) {
      if (state === s && btn.isConnected) status(`获取失败，${error.message}`, true);
    } finally {
      s.fetching = false;
      btn.disabled = false;
      btn.textContent = s.remote ? '刷新列表' : '获取模型列表';
    }
  }

  function addRows(manual) {
    const s = state;
    const ids = new Set(s.models.map(m => m.id.trim()));
    const selected = s.catalog.filter(m => s.selected.has(m.id) && !ids.has(m.id));
    const start = s.models.length;
    if (manual) s.models.push({ id: '', name: '', reasoning: true, multimodal: false, visible: true });
    else {
      for (const m of selected) {
        s.metadata.set(m.id, m);
        s.models.push({ ...m, visible: true });
      }
      s.selected.clear();
    }
    s.remote = false;
    s.query = '';
    render(`[data-index="${start}"] [data-custom-model-id]`);
    status(manual ? '填写模型 ID 后保存。' : `已加入 ${selected.length} 个模型，保存后生效。`);
  }

  function validate(models) {
    const ids = new Set();
    for (const [i, m] of models.entries()) {
      if (!m.id || ids.has(m.id)) {
        state.query = '';
        render(`[data-index="${i}"] [data-custom-model-id]`);
        status(m.id ? `模型 ID 重复，${m.id}` : '请填写模型 ID。', true);
        return false;
      }
      ids.add(m.id);
    }
    if (!models.length || [...state.metadata.keys()].some(id => active(id) && !models.some(m => m.id === id && m.visible))) {
      status('请保留当前使用的模型并保持显示。', true);
      return false;
    }
    return true;
  }

  async function commit(changes = []) {
    const s = state;
    const models = s.models.map(clean);
    if (s.busy || (s.custom && !validate(models))) return;
    const editor = find('.pmd-editor');
    const focus = document.activeElement;
    const id = s.providerId;
    editor.inert = s.busy = true;
    close.focus();
    status('正在保存…');
    let result, failure;
    try {
      if (s.custom) {
        const latest = await api.getProviderModelConfiguration(id);
        if (fingerprint(latest.models) !== s.base) throw new Error('模型配置已在其他位置变更，请重新打开后核对。');
        const byId = new Map(latest.models.map(m => [m.id, m]));
        for (const model of models) {
          const record = byId.get(model.id);
          if (record) copyContext(model, record);
        }
        result = await api.updateCustomProviderModels(id, models);
      } else {
        for (const [model, key, checked] of changes) {
          if (key === 'visible' && !checked && active(model.id)) throw new Error('请先切换当前模型。');
          result = key === 'visible' ? await api.setModelVisibility(id, model.id, checked) : await api.setModelMultimodal(id, model.id, checked);
          model[key] = checked;
        }
      }
    } catch (error) { failure = error; }
    if (result) {
      try { await hooks.onChanged(result, id); }
      catch (error) { failure ||= new Error(`已保存，界面刷新失败。${error.message}`); }
    }
    editor.inert = s.busy = false;
    if (s.custom && result) s.base = fingerprint(models);
    if (s.custom && !failure) return dismiss();
    for (const input of root.querySelectorAll('[data-field][type=checkbox]')) input.checked = !!s.models[input.dataset.modelIndex][input.dataset.field];
    status(failure ? failure.message : '已保存', !!failure);
    focus?.focus();
  }

  root.addEventListener('input', ({ target: el }) => {
    const s = state;
    if (s.busy) return;
    if (el.id === 'pmd-search') {
      s[s.remote ? 'remoteQuery' : 'query'] = el.value;
      filter();
    } else if (el.type === 'text') {
      const row = el.closest('[data-index]');
      const m = s.models[row.dataset.index];
      m[el.dataset.field] = el.value;
      if (el.dataset.field === 'id') {
        copyContext(m, s.metadata.get(m.id.trim()));
        row.querySelector('.pmd-context').outerHTML = context(m);
        el.title = m.id;
      }
    }
  });

  root.addEventListener('change', ({ target: el }) => {
    if (el.type !== 'checkbox' || state.busy) return;
    if (el.hasAttribute('data-fetched-id')) {
      state.selected[el.checked ? 'add' : 'delete'](el.dataset.fetchedId);
      return selection();
    }
    const m = state.models[el.dataset.modelIndex];
    if (state.custom) m[el.dataset.field] = el.checked;
    else commit([[m, el.dataset.field, el.checked]]);
  });

  root.addEventListener('click', (event) => {
    const btn = event.target.closest('button');
    const s = state;
    if (!btn || !s || s.busy) return;
    switch (btn.dataset.action) {
      case 'reload': return openProviderModelConfig(s.providerId, s.trigger);
      case 'fetch-configured-custom-models': return fetchModels();
      case 'back-to-models': s.remote = false; return render();
      case 'select-results': {
        const items = choices(), checked = items.some(el => !el.checked);
        for (const el of items) {
          el.checked = checked;
          s.selected[checked ? 'add' : 'delete'](el.dataset.fetchedId);
        }
        return selection();
      }
      case 'show-all-provider-models': return commit(s.models.filter(m => !m.visible).map(m => [m, 'visible', true]));
      case 'save-custom-dialog-models': return commit();
      case 'add-fetched-dialog-model': return addRows(false);
      case 'add-custom-dialog-model': return addRows(true);
      case 'remove-custom-dialog-model':
        s.models.splice(Number(btn.dataset.modelIndex), 1);
        render();
        return status('已移除，保存后生效。');
      case 'close-provider-model-config': return closeProviderModelConfig();
      case 'discard': return dismiss();
      case 'keep-editing':
        find('.pmd-discard').hidden = true;
        find('.pmd-editor').inert = false;
        find('#pmd-search').focus();
    }
  });

  close.addEventListener('click', closeProviderModelConfig);
  modal.querySelector('.provider-model-config-backdrop').addEventListener('click', closeProviderModelConfig);
  modal.addEventListener('keydown', (event) => {
    if (event.isComposing || !state) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (find('.pmd-discard:not([hidden])')) action('keep-editing').click();
      else if (state.remote) action('back-to-models').click();
      else closeProviderModelConfig();
    } else if (event.key === 'Tab') {
      const items = [...modal.querySelectorAll('button:enabled,input:enabled')].filter(el => el.getClientRects().length && !el.closest('[inert]'));
      if (event.target === (event.shiftKey ? items[0] : items.at(-1))) {
        event.preventDefault();
        (event.shiftKey ? items.at(-1) : items[0]).focus();
      }
    }
  });
  return { openProviderModelConfig, closeProviderModelConfig };
}
