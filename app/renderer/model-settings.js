import { showCustomProvider } from './new-provider.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch]);
const chevron = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const magnifier = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.5"><circle cx="6.7" cy="6.7" r="4.75"/><path d="m10.2 10.2 3.8 3.8" stroke-linecap="round"/></svg>';

function providerHost(p) {
  if (!p.custom) return p.desc;
  try { return new URL(p.baseUrl).host; } catch { return '自定义服务'; }
}

function connection(p, configured, hooks) {
  const codex = p.id === 'openai-codex';
  let inner;
  if (p.localRuntime) inner = '<p>在「本地模型」中检测和接入本机服务。</p>';
  else if (codex) inner = hooks.loginPanel(configured);
  else if (p.envKey || p.custom) {
    inner = `<form data-action="save-key" class="ms-key">
      <label>API Key<input type="password" required class="api-key-input" autocomplete="new-password"
        placeholder="${configured ? '已保存，输入新密钥以更新' : '输入 ' + escape(p.envKey)}"></label>
      <button class="ms-primary" type="submit">${configured ? '更新' : '保存'}</button>
    </form>`;
  } else inner = `<p>${p.id === 'github-copilot' ? '使用 GitHub Copilot 的 OAuth 登录凭证。' :
    ['google-vertex','amazon-bedrock'].includes(p.id) ? '从本机云平台默认凭证读取授权。' : '使用服务商 Token Plan 订阅凭证。'}</p>`;
  if (p.id === 'xai') {
    inner = `<section class="ms-grok">
      <div class="ms-grok-actions">
        <button type="button" class="ms-primary" data-action="login-grok">${configured ? '切换 Grok 账号' : '登录 Grok 账号'}</button>
        <button type="button" class="general-setting-btn" data-action="cancel-grok" hidden>取消授权</button>
      </div>
      <div class="ms-grok-status" role="status"></div>
      <details><summary>使用 xAI API Key</summary>${inner}</details>
    </section>`;
  }
  const remove = p.custom ? '删除服务' : p.id === 'xai' ? '断开连接' : codex ? '退出登录' : '清除密钥';
  return `${inner}<div class="ms-connection-footer"><span>${escape(p.custom ? `${p.api} · ${providerHost(p)}` : p.desc)}</span>
    ${configured && (p.custom || codex || p.envKey) ? `<button type="button" data-action="remove">${remove}</button>` : ''}</div>`;
}

export function createModelSettings(hooks) {
  const root = document.querySelector('#provider-list');
  const pane = root.closest('.set-pane');
  const api = window.piAgent;
  let generation = 0;
  let formActive = false;
  let grokPending = false;
  let grokMessage = '';
  function paintGrok() {
    const card = root.querySelector('[data-provider-id="xai"]');
    if (!card) return;
    card.querySelector('.ms-grok-status').textContent = grokMessage || '使用 SuperGrok 或 X Premium 账号在浏览器中授权。';
    card.querySelector('[data-action="cancel-grok"]').hidden = !grokPending;
    for (const el of card.querySelectorAll('[data-action="login-grok"], [data-action="remove"], .ms-key input, .ms-key button')) el.disabled = grokPending;
  }
  api.onGrokDevice?.(({code,host}) => {
    if (!grokPending) return;
    grokMessage = '请在 ' + host + ' 完成授权，设备码为 ' + code + '。请勿将此码发给他人。';
    paintGrok();
  });
  async function confirmGrokReplace() {
    return !hooks.configured('xai') || hooks.confirm({
      title:'更换 Grok 连接',message:'新凭证将替换当前保存的 Grok 账号或 API Key，是否继续？',
      confirmText:'继续',cancelText:'取消',
    });
  }

  function captureProviderListView() {
    return {
      expandedProviderIds: [...root.querySelectorAll('.expanded')].map(card => card.dataset.providerId),
      scrollTop: root.querySelector('.ms-results')?.scrollTop ?? 0, query: root.querySelector('#provider-search')?.value || '',
    };
  }

  function row(p, configured, active, expanded) {
    const id = escape(p.id);
    const enabled = hooks.enabled(p.id);
    const visible = p.models.filter(m => hooks.visible(p.id, m)).length;
    const summary = configured ? `${visible} 个可选模型` : providerHost(p);
    const logo = p.custom ? `<span class="ms-monogram">${escape(Array.from(p.name)[0]?.toUpperCase())}</span>`
      : `<img src="${escape(p.icon)}" alt="" width="22" height="22">`;
    const status = active ? '<span class="ms-active">使用中</span>' : '';
    return `<section class="ms-provider${expanded ? ' expanded' : ''}" data-provider-id="${id}" data-provider="${id}">
      <div class="ms-row">
        <button type="button" data-action="toggle" aria-controls="ms-panel-${id}" aria-expanded="${expanded}" title="${escape(p.name)} · 连接设置">
          ${logo}<span class="ms-name">${escape(p.name)}</span>${status}
          <span class="ms-meta" title="${escape(summary)}">${escape(summary)}</span>
        </button>
        ${configured ? `<button type="button" class="ms-manage" data-action="configure-provider-models" data-provider="${id}" aria-label="管理 ${escape(p.name)} 的模型">管理模型</button>
          <label class="provider-enable-switch" title="在对话中启用此服务"><input type="checkbox" role="switch" data-action="toggle-provider-enabled" aria-label="启用 ${escape(p.name)}" ${enabled ? 'checked' : ''}><span></span></label>` : ''}
        <button class="ms-chevron" type="button" data-action="toggle" aria-label="${escape(p.name)} 连接设置" title="连接设置" aria-expanded="${expanded}" aria-controls="ms-panel-${id}">${chevron}</button>
      </div>
      <div class="ms-connection" id="ms-panel-${id}" ${expanded ? '' : 'hidden'}>${connection(p, configured, hooks)}
        <div class="ms-error" role="alert"></div>
      </div>
    </section>`;
  }

  function showError(card, message) {
    expand(card, true);
    card.querySelector('.ms-error').textContent = message;
  }

  function expand(card, open) {
    card.classList.toggle('expanded', open);
    card.querySelector('.ms-connection').hidden = !open;
    for (const btn of card.querySelectorAll('[data-action="toggle"]')) btn.setAttribute('aria-expanded', String(open));
  }

  function filter() {
    const query = root.querySelector('#provider-search').value.toLowerCase().trim().split(/\s+/);
    let count = 0;
    for (const group of root.querySelectorAll('.ms-group')) {
      let total = 0;
      for (const card of group.querySelectorAll('.ms-provider')) {
        card.hidden = !query.every(word => card.searchText.includes(word));
        if (!card.hidden) total++;
      }
      group.hidden = !total;
      group.querySelector('.ms-total').textContent = total;
      count += total;
    }
    root.querySelector('.ms-empty').hidden = count > 0;
  }

  async function renderProviderList({ viewState = null, feedback = '' } = {}) {
    const ticket = ++generation;
    formActive = false;
    await hooks.refresh();
    if (ticket !== generation) return;
    const list = hooks.providers();
    const byId = new Map(list.map(p => [p.id, p]));
    const active = hooks.current()?.split('/')[0];
    const connected = list.filter(p => hooks.configured(p.id));
    connected.sort((a, b) => Number(b.id === active) - Number(a.id === active));
    const remaining = list.filter(p => !hooks.configured(p.id));
    const section = (providers, heading, configured) => providers.length ? `
      <div class="ms-group"><h4>${heading}<span class="ms-total"></span></h4>
        <div class="ms-rows">${providers.map(p => row(p, configured, active === p.id,
          !!viewState?.expandedProviderIds?.includes(p.id))).join('')}</div></div>` : '';
    root.innerHTML = `<div class="ms-toolbar">
      <label class="ms-search">${magnifier}<input id="provider-search" type="search" placeholder="搜索服务商或模型" aria-label="搜索服务商或模型" autocomplete="off"></label>
      <button id="btn-open-custom-provider" class="ms-primary" type="button">＋ 添加服务</button>
    </div><div class="ms-results"><div class="ms-feedback" role="status"></div>
    ${section(connected, '已配置', true)}${section(remaining, '可接入服务', false)}
    <div class="ms-empty" hidden>没有匹配的服务或模型。<button type="button">清除搜索</button></div></div>`;
    const results = root.querySelector('.ms-results');
    root.querySelector('.ms-feedback').textContent = feedback;
    const search = root.querySelector('#provider-search');
    search.value = viewState?.query || '';
    search.addEventListener('input', () => { results.scrollTop = 0; filter(); });
    search.addEventListener('keydown', e => {
      if (e.key === 'Escape' && search.value) {
        e.stopPropagation(); e.preventDefault(); search.value = ''; filter();
      }
    });
    root.querySelector('.ms-empty button').onclick = () => { search.value = ''; filter(); search.focus(); };
    for (const card of root.querySelectorAll('.ms-provider')) {
      const p = byId.get(card.dataset.providerId);
      card.searchText = [p.name, p.id, p.desc, ...p.models, ...Object.values(p.modelNames || {})].join(' ').toLowerCase();
      wire(card, p);
    }
    filter();
    results.scrollTop = viewState?.scrollTop || 0;
    root.querySelector('#btn-open-custom-provider').onclick = () => {
      const view = captureProviderListView();
      generation++;
      formActive = true;
      pane.scrollTop = 0;
      showCustomProvider(root, {
        back: async () => { await renderProviderList({ viewState: view }); root.querySelector('#btn-open-custom-provider')?.focus(); },
        saved: async provider => {
          hooks.enable(provider.id, true);
          await renderProviderList({ feedback: `已添加 ${provider.name}` });
          hooks.refreshPicker();
        },
      });
    };
  }

  function wire(card, p) {
    const id = p.id;
    const control = name => card.querySelector(`[data-action="${name}"]`);
    for (const btn of card.querySelectorAll('[data-action="toggle"]')) btn.onclick = () => {
      expand(card, !card.classList.contains('expanded'));
      if (card.classList.contains('expanded')) card.querySelector('[data-action="login-grok"],input[type="password"]')?.focus({ preventScroll: true });
    };
    const configure = control('configure-provider-models');
    if (configure) configure.onclick = () => hooks.openModels(id, configure);
    const isCurrent = () => hooks.current()?.startsWith(`${id}/`);
    async function run(button, action) {
      if (card.dataset.saving) return false;
      if (isCurrent() && hooks.busy()) { showError(card, '请等待当前回复结束后再更改连接。'); return false; }
      card.dataset.saving = '1';
      button.disabled = true;
      card.querySelector('.ms-error').textContent = '';
      try { await action(); return true; }
      catch (e) { showError(card, e.message || '保存失败，请重试。'); return false; }
      finally { button.disabled = false; delete card.dataset.saving; }
    }
    const toggle = control('toggle-provider-enabled');
    if (toggle) toggle.onchange = async () => {
      const enabled = toggle.checked;
      const ok = await run(toggle, async () => {
        if (!enabled && isCurrent()) { await hooks.clear(); card.querySelector('.ms-active')?.remove(); }
        hooks.enable(id, enabled);
        hooks.refreshPicker();
        await hooks.refresh();
      });
      if (!ok) toggle.checked = hooks.enabled(id);
    };
    if (id === 'xai') {
      paintGrok();
      const login = control('login-grok');
      login.onclick = () => run(login, async () => {
        if (grokPending || !await confirmGrokReplace()) return;
        grokPending = true;
        grokMessage = '正在请求 Grok 授权…';
        paintGrok();
        try {
          const result = await api.loginGrok();
          if (!result?.ok) { grokMessage = '已取消授权，可重新登录。'; return; }
          grokMessage = 'Grok 账号已连接。';
          hooks.enable(id,true);
          if (root.querySelector('.ms-results') && !formActive) {
            await renderProviderList({viewState:captureProviderListView(),feedback:'Grok 已连接，可在对话中选择模型。'});
          } else await hooks.refresh();
          hooks.refreshPicker();
        } catch (error) {
          grokMessage = String(error.message || '授权失败，请重试。').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
        } finally {
          grokPending = false;
          paintGrok();
        }
      });
      control('cancel-grok').onclick = async () => {
        try { await api.cancelGrok(); }
        catch { showError(card,'取消失败，请重试。'); }
      };
    }
    const save = control('save-key');
    if (save) save.onsubmit = async e => {
      e.preventDefault();
      const key = save.querySelector('input').value.trim();
      if (!key) return showError(card, '请输入有效的 API Key。');
      await run(save.querySelector('button'), async () => {
        if (id === 'xai' && !await confirmGrokReplace()) return;
        await api.saveApiKey(id, key);
        if (id === 'xai') grokMessage = '已使用 xAI API Key 连接。';
        save.reset();
        const viewState = captureProviderListView();
        viewState.expandedProviderIds = viewState.expandedProviderIds.filter(item => item !== id);
        await renderProviderList({ viewState, feedback: `已保存 ${p.name} 的密钥` });
        hooks.refreshPicker();
      });
    };
    const remove = control('remove');
    if (remove) remove.onclick = async () => {
      if (!await hooks.confirm({ title: remove.textContent, message: `确定要对 ${p.name} 执行“${remove.textContent}”吗？`,
        confirmText: remove.textContent, cancelText: '取消', tone: 'danger' })) return;
      await run(remove, async () => {
        if (p.custom) { await api.deleteCustomProvider(id); hooks.forget(id); }
        else { await api.saveApiKey(id, ''); if (id === 'openai-codex') hooks.loggedOut(); }
        if (id === 'xai') grokMessage = '';
        if (isCurrent()) await hooks.clear();
        await renderProviderList({ feedback: `已移除 ${p.name} 的连接` });
        hooks.refreshPicker();
      });
    };
    control('login-openai-codex')?.addEventListener('click', hooks.login);
    control('cancel-openai-codex-login')?.addEventListener('click', hooks.cancelLogin);
    control('submit-openai-codex-callback')?.addEventListener('submit', e => {
      e.preventDefault(); hooks.submitLogin(e.currentTarget);
    });
  }
  function reset() {
    generation++;
    formActive = false;
    root.replaceChildren();
  }
  return { renderProviderList, captureProviderListView, reset, adding: () => formActive };
}
