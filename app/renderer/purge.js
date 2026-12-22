export function initPurge(root) {
  const body = root.querySelector('#purge-body');
  const api = window.piAgent;
  let visible = false, busy = false, state = null, error = '', query = '', pendingRefresh = false;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const button = (action, label, disabled = false) => `<button type="button" class="subview-secondary-btn" data-action="${action}" ${disabled || busy ? 'disabled' : ''}>${label}</button>`;
  const toggle = (key, label, detail, checked, disabled = false) => `<div class="purge-row"><div><strong>${label}</strong><p>${detail}</p></div><button type="button" class="subview-toggle" role="switch" aria-label="${label}" aria-checked="${!!checked}" data-toggle="${key}" ${disabled || busy ? 'disabled' : ''}><span></span></button></div>`;
  function library(s,personas) {
    const matches = personas.filter(p => `${p.name} ${p.description}`.toLowerCase().includes(query.toLowerCase()));
    return `<button type="button" data-persona="" aria-pressed="${!s.personaId}" class="purge-persona ${!s.personaId ? 'selected' : ''}" ${busy ? 'disabled' : ''}><strong>跟随全局</strong><span>${!s.personaId ? '已选择' : '选择'}</span></button>${matches.map(p => `<button type="button" data-persona="${esc(p.id)}" aria-pressed="${s.personaId === p.id}" class="purge-persona ${s.personaId === p.id ? 'selected' : ''}" ${busy ? 'disabled' : ''}><span><strong>${esc(p.name)}</strong><small>${esc(p.description || '暂无描述')}${p.chars ? ` · ${esc(p.chars)} 字` : ''}</small></span><span>${s.personaId === p.id ? '已选择' : '选择'}</span></button>`).join('') || '<p>没有匹配的人设。</p>'}`;
  }
  function render() {
    const focus = document.activeElement;
    const focusKey = ['toggle','action','persona'].find(k => focus?.dataset?.[k] !== undefined);
    const top = body.querySelector('.purge-list')?.scrollTop || 0;
    if (!state) { body.innerHTML = `<div class="purge-card" data-card>${error ? `<p role="alert">${esc(error)}</p>${button('refresh','重试')}` : '<p role="status">正在读取 Purge 状态…</p>'}</div>`; return; }
    const s = state, personas = Array.isArray(s.personas) ? s.personas : [], targets = Array.isArray(s.targets) ? s.targets : [];
    const chosen = personas.find(p => p.id === (s.personaId || s.activeId));
    body.innerHTML = `${error ? `<div class="purge-alert" role="alert">${esc(error)} ${button('refresh','重试')}</div>` : ''}${s.warning ? `<div class="purge-alert" role="status">${esc(s.warning)}</div>` : ''}
      <div class="purge-card" data-card>
        <div class="purge-heading">
          <div><h3>本机服务</h3><p><span class="purge-dot ${s.running ? 'online' : ''}"></span>${s.installed ? (s.running ? '在线' : '离线') : '未找到 agent-purge'}${s.version ? ` · ${esc(s.version)}` : ''}</p></div>
          <div class="purge-actions">${s.installed ? (s.running ? '' : button('start','启动服务')) + button('open','打开原控制台') : button('locate','选择本机安装')}${button('refresh','刷新')}</div>
        </div>
        ${toggle('autoStart','随苹果 Pi 启动','在后台启动 agent-purge。关闭此开关不会退出已运行的服务。',s.autoStart,!s.installed && !s.autoStart)}
        ${toggle('allowAgent','允许 Agent 调整','允许 Agent 启动服务、调整自启动、切换或停用本版人设。',s.allowAgent,!s.installed && !s.allowAgent)}
      </div>
      <div class="purge-card" data-card>
        <h3>当前人设</h3>
        <p class="purge-current">${esc(chosen?.name || (s.personaId ? '所选人设不可用' : '未选择人设'))} <span>${s.personaId ? '本地选择' : '跟随全局'}</span></p>
        ${s.paused && !s.warning ? '<p class="purge-notice">原控制台已全局暂停，人设当前不会生效。</p>' : ''}
        ${toggle('enabled','应用于苹果 Pi','下次发送普通消息时，人设正文会随请求发给模型。Bot 保留独立设定。',s.enabled,!s.enabled && !chosen)}
      </div>
      <div class="purge-card" data-card>
        <h3>人设库</h3>
        <p>选择后需开启「应用于苹果 Pi」。本版选择不影响其他软件。</p>
        <input id="purge-search" type="search" placeholder="搜索人设" aria-label="搜索人设" value="${esc(query)}">
        <div class="purge-list">${library(s,personas)}</div>
      </div>
      <div class="purge-card" data-card>
        <h3>已接管外部工具</h3>
        <p>只读概览，更多管理请前往原控制台。</p>
        <div class="purge-targets">${targets.length ? targets.map(t => `<span>${esc(t.name)} · ${t.active ? '已接管' : '未接管'}</span>`).join('') : '<span>暂无工具</span>'}</div>
      </div>`;
    body.querySelector('.purge-list').scrollTop = top;
    if (focus?.id === 'purge-search') {
      const input = body.querySelector('#purge-search');
      input.focus({preventScroll:true});
      input.setSelectionRange(focus.selectionStart,focus.selectionEnd);
    } else if (focusKey) {
      [...body.querySelectorAll('[data-' + focusKey + ']')].find(el => el.dataset[focusKey] === focus.dataset[focusKey])?.focus({preventScroll:true});
    }
  }
  async function run(method, arg) {
    if (busy) { pendingRefresh = true; return; }
    busy = true; error = '';
    body.setAttribute('aria-busy','true');
    if (!state) render();
    try { if (typeof api[method] !== 'function') throw new Error('Purge 接口不可用'); state = await api[method](...(arg === undefined ? [] : [arg])); }
    catch (e) { error = e?.message?.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || '操作失败，请重试'; }
    finally { body.removeAttribute('aria-busy'); busy = false; if (visible) render(); if (pendingRefresh && visible) { pendingRefresh = false; run('purgeStatus'); } }
  }
  body.addEventListener('click', e => {
    const toggleEl = e.target.closest('[data-toggle]');
    const persona = e.target.closest('[data-persona]');
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (toggleEl) run('purgeSave', { [toggleEl.dataset.toggle]: toggleEl.getAttribute('aria-checked') !== 'true' });
    else if (persona) run('purgeSave', { personaId: persona.dataset.persona });
    else if (action) run(({refresh:'purgeStatus', start:'purgeStart', open:'purgeOpen', locate:'purgeLocate'})[action]);
  });
  body.addEventListener('input', e => {
    if (e.target.id !== 'purge-search') return;
    query = e.target.value;
    const list = body.querySelector('.purge-list');
    list.innerHTML = library(state,state.personas);
    list.scrollTop = 0;
  });
  api.onPurgeChanged?.(() => { if (visible) run('purgeStatus'); });
  window.addEventListener('focus', () => { if (visible) run('purgeStatus'); });
  return { setVisible(value) { visible = value; if (visible) run('purgeStatus'); } };
}
