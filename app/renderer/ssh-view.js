function formatServerLabel(server) {
  const user = server.username ? `${server.username}@` : '';
  return `${user}${server.host}:${server.port}`;
}

function formatModeLabel(mode) {
  return mode === 'key' ? '密钥登录' : '密码登录';
}

function escapeShellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function initSshView(api) {
  const view = document.querySelector('#ssh-view');
  const badge = document.querySelector('#ssh-badge');
  const indicator = document.querySelector('#btn-ssh-indicator');
  const indicatorLabel = document.querySelector('#ssh-indicator-label');
  view.innerHTML = `
    <div class="ssh-subtabs-bar">
      <div class="set-subtabs ssh-subtabs" role="tablist" aria-label="远程连接导航">
        <button type="button" id="ssh-tab-connect" class="set-subtab active" role="tab" aria-selected="true" data-ssh-tab="connect">远程连接</button>
        <button type="button" id="ssh-tab-servers" class="set-subtab" role="tab" aria-selected="false" data-ssh-tab="servers">已保存服务器<span id="ssh-servers-count" class="ssh-tab-count" hidden>0</span></button>
      </div>
    </div>

    <div id="ssh-pane-connect" class="ssh-subpane" role="tabpanel" aria-labelledby="ssh-tab-connect">
      <header class="ssh-head">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="3"/><path d="m6 9 3 3-3 3m6 0h5"/></svg>
        <strong>SSH 远程连接</strong><span id="ssh-status" role="status">未连接</span>
        <button id="ssh-disconnect" type="button" hidden>断开</button>
      </header>
      <p id="ssh-error" role="alert" hidden></p>
      <form id="ssh-auth" autocomplete="off">
        <fieldset>
          <label id="ssh-name-row">服务器备注名（选填）<input id="ssh-name" placeholder="例如：生产服务器、个人云主机" spellcheck="false" maxlength="64"></label>
          <div class="ssh-address">
            <label>服务器地址<input id="ssh-host" required placeholder="域名或 IP 地址" spellcheck="false" maxlength="253"></label>
            <label>端口<input id="ssh-port" required type="number" min="1" max="65535" value="22"></label>
          </div>
          <label id="ssh-auth-mode-row">认证方式<select id="ssh-mode">
            <option value="password">SSH 密码登录</option>
            <option value="key">密钥直接登录</option>
          </select></label>
          <div id="ssh-cred-row" class="ssh-cred-row">
            <label id="ssh-user-row">用户名<input id="ssh-user" required placeholder="服务器登录用户名" spellcheck="false" maxlength="128"></label>
            <label id="ssh-password-row">登录密码<input id="ssh-password" type="password" autocomplete="new-password" required placeholder="连接成功后将加密保存到本机"></label>
          </div>
          <div id="ssh-identity" hidden>
            <div class="ssh-key-head">
              <span>本机 Ed25519 公钥</span>
              <div class="ssh-key-actions">
                <button type="button" id="ssh-copy-cmd" hidden>复制部署命令</button>
                <button type="button" id="ssh-copy">生成密钥</button>
              </div>
            </div>
            <textarea readonly id="ssh-key" aria-label="本机公钥" rows="3" placeholder="请点击右上角“生成密钥”获取本机公钥，再将其添加到目标服务器的 ~/.ssh/authorized_keys"></textarea>
          </div>
          <p id="ssh-hint"></p>
          <button id="ssh-connect" type="submit">连接并保存服务器</button>
        </fieldset>
      </form>
      <div id="ssh-console" hidden>
        <div class="ssh-peer"><strong id="ssh-target"></strong><button type="button" id="ssh-clear">清屏</button><button type="button" id="ssh-stop" disabled>停止</button></div>
        <pre id="ssh-output" class="terminal-output" tabindex="0" aria-label="远程命令输出"></pre>
        <form id="ssh-exec" class="terminal-command-form"><span>SSH</span><input id="ssh-command" autocomplete="off" spellcheck="false" required aria-label="远程命令" placeholder="在远程服务器上运行命令"><button type="submit">运行</button></form>
        <small>已接入对话模型：现在可直接在对话中让 AI 查询服务器、排查日志、编辑配置或上传部署。每条手动命令独立执行。</small>
      </div>
    </div>

    <div id="ssh-pane-servers" class="ssh-subpane hidden" role="tabpanel" aria-labelledby="ssh-tab-servers" hidden>
      <div id="ssh-servers-summary" class="ssh-servers-summary">
        <div class="ssh-summary-left">
          <span id="ssh-summary-dot" class="ssh-status-dot" aria-hidden="true"></span>
          <span id="ssh-summary-text">当前未连接任何服务器</span>
        </div>
        <div class="ssh-summary-actions">
          <button type="button" id="ssh-summary-open-console" hidden>查看终端</button>
          <button type="button" id="ssh-add-server" class="ssh-primary-ghost">+ 添加服务器</button>
        </div>
      </div>
      <p id="ssh-servers-error" class="ssh-error-box" role="alert" hidden></p>
      <div id="ssh-server-list" class="ssh-server-list"></div>
    </div>
  `;

  const el = (name) => view.querySelector('#ssh-' + name);
  const mode = el('mode');
  const hostInput = el('host');
  const portInput = el('port');
  const userInput = el('user');
  const nameInput = el('name');
  const password = el('password');
  const key = el('key');
  const command = el('command');

  let activeTab = 'connect';
  let phase = 'idle';
  let generation = 0;
  let loaded = false;
  let savedServers = [];
  let activeStatus = { connected: false, serverId: null, name: null, host: null, port: null, username: null, mode: null };
  let connectingServerId = null;

  try {
    const recent = JSON.parse(localStorage.getItem('applepi.ssh.last') || '{}');
    hostInput.value = recent.host || '';
    portInput.value = recent.port || 22;
    userInput.value = recent.username || '';
    if (recent.useKey) mode.value = 'key';
  } catch {}

  function setError(targetId, reason) {
    const box = el(targetId);
    if (!box) return;
    box.textContent = reason ? String(reason.message || reason).replace(/^.*?Error: /, '') : '';
    box.hidden = !reason;
  }

  function error(reason) {
    setError('error', reason);
  }

  function serversError(reason) {
    setError('servers-error', reason);
  }

  function setActiveTab(tab) {
    activeTab = tab === 'servers' ? 'servers' : 'connect';
    const isConnect = activeTab === 'connect';
    el('tab-connect').classList.toggle('active', isConnect);
    el('tab-connect').setAttribute('aria-selected', String(isConnect));
    el('tab-servers').classList.toggle('active', !isConnect);
    el('tab-servers').setAttribute('aria-selected', String(!isConnect));
    el('pane-connect').classList.toggle('hidden', !isConnect);
    el('pane-connect').hidden = !isConnect;
    el('pane-servers').classList.toggle('hidden', isConnect);
    el('pane-servers').hidden = isConnect;
    if (!isConnect) {
      password.value = '';
      serversError();
      void refreshServers();
    }
  }

  function renderServers() {
    const countBadge = el('servers-count');
    countBadge.textContent = String(savedServers.length);
    countBadge.hidden = savedServers.length === 0;

    const connected = phase === 'ready' || phase === 'running' || Boolean(activeStatus?.connected);
    const dot = el('summary-dot');
    dot.classList.toggle('is-connected', connected);
    el('summary-text').textContent = connected && activeStatus?.host
      ? `当前已连接：${formatServerLabel(activeStatus)}`
      : (connected && el('target').textContent ? `当前已连接：${el('target').textContent}` : '当前未连接任何服务器');
    const hasConnectedCard = savedServers.some((s) => s.connected);
    el('summary-open-console').hidden = !(connected && !hasConnectedCard);

    const list = el('server-list');
    list.replaceChildren();

    if (savedServers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ssh-servers-empty';
      const title = document.createElement('strong');
      title.textContent = '暂无已保存的服务器';
      const desc = document.createElement('p');
      desc.textContent = '在“远程连接”中通过密码登录或密钥验证连接成功后，服务器会自动出现在这里。';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ssh-empty-cta';
      btn.textContent = '前往添加服务器';
      btn.onclick = () => setActiveTab('connect');
      empty.append(title, desc, btn);
      list.append(empty);
      return;
    }

    for (const server of savedServers) {
      const card = document.createElement('article');
      card.className = 'ssh-server-card' + (server.connected ? ' is-connected' : '');
      card.dataset.serverId = server.id;

      const info = document.createElement('div');
      info.className = 'ssh-server-info';

      const titleRow = document.createElement('div');
      titleRow.className = 'ssh-server-title-row';

      const statusDot = document.createElement('span');
      statusDot.className = 'ssh-status-dot' + (server.connected ? ' is-connected' : '');
      statusDot.setAttribute('aria-hidden', 'true');

      const name = document.createElement('strong');
      name.className = 'ssh-server-name';
      name.textContent = server.name || `${server.host}:${server.port}`;

      const statePill = document.createElement('span');
      statePill.className = 'ssh-server-status' + (server.connected ? ' is-connected' : '');
      statePill.textContent = server.connected ? '已连接' : '未连接';

      const modePill = document.createElement('span');
      modePill.className = 'ssh-auth-pill';
      modePill.textContent = formatModeLabel(server.mode);

      titleRow.append(statusDot, name, statePill, modePill);

      const meta = document.createElement('div');
      meta.className = 'ssh-server-meta';
      meta.textContent = formatServerLabel(server);

      info.append(titleRow, meta);

      const actions = document.createElement('div');
      actions.className = 'ssh-server-actions';

      if (server.connected) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'ssh-btn-primary';
        openBtn.textContent = '查看终端';
        openBtn.onclick = () => setActiveTab('connect');

        const discBtn = document.createElement('button');
        discBtn.type = 'button';
        discBtn.textContent = '断开';
        discBtn.onclick = async () => {
          serversError();
          reset();
          try {
            await api.sshDisconnect();
            await refreshServers();
          } catch (e) {
            serversError(e);
          }
        };
        actions.append(openBtn, discBtn);
      } else {
        const isConnectingThis = connectingServerId === server.id;
        const connBtn = document.createElement('button');
        connBtn.type = 'button';
        connBtn.className = 'ssh-btn-primary';
        connBtn.textContent = isConnectingThis ? '连接中…' : '连接';
        connBtn.disabled = phase === 'connecting' || connectingServerId !== null;
        connBtn.onclick = () => void handleConnectSaved(server);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'ssh-btn-danger';
        delBtn.textContent = '删除';
        delBtn.disabled = isConnectingThis;
        delBtn.onclick = () => void handleDeleteServer(server);

        actions.append(connBtn, delBtn);
      }

      card.append(info, actions);
      list.append(card);
    }
  }

  function render() {
    const connected = phase === 'ready' || phase === 'running';
    const waiting = phase === 'connecting';
    const isKeyMode = mode.value === 'key';
    const hasKey = Boolean(key.value);

    el('auth').hidden = connected;
    el('console').hidden = !connected;
    el('auth').querySelector('fieldset').disabled = phase !== 'idle';
    el('disconnect').hidden = !(connected || waiting);
    el('disconnect').textContent = waiting ? '取消' : '断开';
    el('stop').disabled = phase !== 'running';
    el('exec').querySelector('button').disabled = phase !== 'ready';
    el('status').textContent = ({
      idle: '未连接',
      connecting: isKeyMode ? '验证并连接中…' : '连接中…',
      ready: '已连接',
      running: '执行中',
      generating: '生成中…',
    })[phase];
    badge.textContent = connected ? '已连接' : '';
    view.classList.toggle('ssh-connected', connected);
    if (indicator) {
      indicator.hidden = !connected;
      const targetText = activeStatus?.host ? formatServerLabel(activeStatus) : (el('target')?.textContent || '');
      const shortName = activeStatus?.name && activeStatus.name !== `${activeStatus.host}:${activeStatus.port}`
        ? activeStatus.name
        : (activeStatus?.host || targetText || '已连接');
      if (indicatorLabel) indicatorLabel.textContent = `SSH · ${shortName}`;
      indicator.title = targetText
        ? `已连接 ${targetText} · 对话中的模型可直接调用远程命令与文件工具（点击管理）`
        : '已连接远程服务器 · 对话中的模型可直接调用调试与部署（点击管理）';
    }

    // 密钥登录模式下动态隐藏用户名与登录密码输入框
    el('cred-row').hidden = isKeyMode;
    userInput.required = !isKeyMode;
    el('user-row').hidden = isKeyMode;
    password.required = !isKeyMode;
    el('password-row').hidden = isKeyMode;
    el('identity').hidden = !isKeyMode;

    hostInput.placeholder = isKeyMode ? '域名或 IP（可选填 用户名@主机）' : '域名或 IP 地址';
    el('copy').textContent = hasKey ? '复制公钥' : '生成密钥';
    el('copy-cmd').hidden = !hasKey;
    el('hint').textContent = isKeyMode
      ? '请先将本机公钥写入目标服务器的 ~/.ssh/authorized_keys，再点击“验证并连接”。验证成功后自动保存当前服务器（默认自动尝试 root / ubuntu 等常用账号）。'
      : '输入用户名与密码通过 SSH 连接，连接成功后将加密保存到本机“已保存服务器”，方便下次直接连接。首次连接需核对服务器指纹。';
    el('connect').textContent = isKeyMode ? '验证并连接' : '连接并保存服务器';
    el('connect').disabled = isKeyMode && !hasKey;
    renderServers();
  }

  function reset(reason) {
    generation++;
    phase = 'idle';
    connectingServerId = null;
    activeStatus = { connected: false, serverId: null, name: null, host: null, port: null, username: null, mode: null };
    password.value = '';
    command.value = '';
    el('output').textContent = '';
    el('target').textContent = '';
    error(reason);
    render();
  }

  function output(text) {
    const log = el('output');
    log.textContent = (log.textContent + text).slice(-150000);
    log.scrollTop = log.scrollHeight;
  }

  async function readKey() {
    if (!api.sshPublicKey) return;
    try {
      key.value = (await api.sshPublicKey()) || '';
      render();
    } catch (e) {
      if (mode.value === 'key') error(e);
    }
  }

  async function refreshServers() {
    try {
      const [list, status] = await Promise.all([
        api.sshListServers ? api.sshListServers() : Promise.resolve([]),
        api.sshStatus ? api.sshStatus() : Promise.resolve(null),
      ]);
      savedServers = Array.isArray(list) ? list : [];
      if (status && typeof status === 'object') {
        activeStatus = status;
        if (status.connected && status.host) {
          el('target').textContent = formatServerLabel(status);
          el('target').title = el('target').textContent;
          if (phase === 'idle') phase = 'ready';
        } else if (!status.connected && !status.connecting && (phase === 'ready' || phase === 'running')) {
          phase = 'idle';
          el('target').textContent = '';
        }
      }
      render();
    } catch (e) {
      serversError(e);
    }
  }

  async function handleConnectSaved(server) {
    if (!server?.id || connectingServerId !== null || phase === 'connecting') return;
    const id = ++generation;
    serversError();
    error();
    connectingServerId = server.id;
    phase = 'connecting';
    render();
    try {
      const status = await api.sshConnectSaved(server.id);
      if (id !== generation) return;
      connectingServerId = null;
      activeStatus = status || { connected: true, serverId: server.id, ...server };
      el('target').textContent = formatServerLabel(activeStatus);
      el('target').title = el('target').textContent;
      phase = 'ready';
      setActiveTab('connect');
      render();
      await refreshServers();
      if (!view.classList.contains('hidden')) command.focus();
    } catch (e) {
      if (id === generation) {
        connectingServerId = null;
        phase = 'idle';
        serversError(e);
        render();
        await refreshServers();
      }
    }
  }

  async function handleDeleteServer(server) {
    serversError();
    try {
      const next = await api.sshDeleteServer(server.id);
      savedServers = Array.isArray(next) ? next : savedServers.filter((item) => item.id !== server.id);
      renderServers();
    } catch (e) {
      serversError(e);
    }
  }

  el('tab-connect').onclick = () => setActiveTab('connect');
  el('tab-servers').onclick = () => setActiveTab('servers');
  el('add-server').onclick = () => setActiveTab('connect');
  el('summary-open-console').onclick = () => setActiveTab('connect');

  mode.onchange = () => {
    password.value = '';
    error();
    render();
    if (mode.value === 'key' && !key.value) void readKey();
  };

  el('copy').onclick = async () => {
    error();
    if (key.value) {
      try {
        await navigator.clipboard.writeText(key.value);
        el('copy').textContent = '已复制';
        setTimeout(() => { if (key.value) el('copy').textContent = '复制公钥'; }, 1600);
      } catch {
        key.select();
        error('请按 Ctrl+C 复制公钥');
      }
      return;
    }
    phase = 'generating';
    render();
    try {
      key.value = await api.sshGenerate();
    } catch (e) {
      error(e);
    } finally {
      phase = 'idle';
      render();
    }
  };

  el('copy-cmd').onclick = async () => {
    error();
    if (!key.value) return;
    const quoted = escapeShellSingleQuote(key.value.trim());
    const cmd = `mkdir -p ~/.ssh && chmod 700 ~/.ssh && grep -qF ${quoted} ~/.ssh/authorized_keys 2>/dev/null || echo ${quoted} >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
    try {
      await navigator.clipboard.writeText(cmd);
      el('copy-cmd').textContent = '已复制命令';
      setTimeout(() => { el('copy-cmd').textContent = '复制部署命令'; }, 1800);
    } catch {
      error('请手动复制公钥并写入服务器 ~/.ssh/authorized_keys');
    }
  };

  el('auth').onsubmit = async (event) => {
    event.preventDefault();
    if (phase !== 'idle') return;
    const id = ++generation;
    const selectedMode = mode.value;
    const isKeyMode = selectedMode === 'key';
    const target = {
      name: nameInput.value.trim(),
      host: hostInput.value.trim(),
      port: Number(portInput.value),
      username: isKeyMode ? '' : userInput.value.trim(),
    };
    error();
    phase = 'connecting';
    render();
    try {
      const resultPromise = api.sshConnect({
        ...target,
        mode: selectedMode,
        password: isKeyMode ? undefined : password.value,
      });
      password.value = '';
      const result = await resultPromise;
      if (id !== generation) return;
      const connectedUser = result?.username || target.username;
      const connectedHost = result?.host || target.host;
      const connectedPort = result?.port || target.port;
      try {
        localStorage.setItem('applepi.ssh.last', JSON.stringify({
          host: connectedHost,
          port: connectedPort,
          username: isKeyMode ? '' : connectedUser,
          useKey: isKeyMode,
        }));
      } catch {}
      activeStatus = {
        connected: true,
        serverId: null,
        name: target.name || `${connectedHost}:${connectedPort}`,
        host: connectedHost,
        port: connectedPort,
        username: connectedUser,
        mode: isKeyMode ? 'key' : 'password',
      };
      el('target').textContent = formatServerLabel(activeStatus);
      el('target').title = el('target').textContent;
      phase = 'ready';
      render();
      await refreshServers();
      if (!view.classList.contains('hidden')) command.focus();
    } catch (e) {
      if (id === generation) reset(e);
    } finally {
      if (mode.value === 'key') void readKey();
    }
  };

  el('disconnect').onclick = async () => {
    reset();
    try {
      await api.sshDisconnect();
      await refreshServers();
    } catch (e) {
      error(e);
    }
  };

  el('clear').onclick = () => { el('output').textContent = ''; };
  el('stop').onclick = () => api.sshStop().catch(error);

  el('exec').onsubmit = async (event) => {
    event.preventDefault();
    if (phase !== 'ready' || !command.value.trim()) return;
    const id = generation;
    const text = command.value;
    command.value = '';
    phase = 'running';
    render();
    error();
    output('$ ' + text + '\n');
    try {
      const result = await api.sshRun(text);
      if (id === generation) {
        output('\n[退出 ' + (result.signal || result.code || (result.code === 0 ? '0' : '已停止')) + ']\n');
      }
    } catch (e) {
      if (id === generation) error(e);
    } finally {
      if (id === generation) {
        phase = 'ready';
        render();
      }
    }
  };

  api.onSshEvent?.((event) => {
    if (event.type === 'closed') {
      if (['connecting', 'ready', 'running'].includes(phase)) reset('SSH 连接已断开');
      void refreshServers();
    }
    if (event.type === 'connected' && event.status) {
      activeStatus = event.status;
      if (event.status.host) {
        el('target').textContent = formatServerLabel(event.status);
        el('target').title = el('target').textContent;
      }
      if (phase === 'idle') phase = 'ready';
      render();
      void refreshServers();
    }
    if (event.type === 'output' && phase === 'running') output(event.data);
  });

  render();

  return {
    show(visible) {
      view.classList.toggle('hidden', !visible);
      if (!visible) {
        password.value = '';
        return;
      }
      if (!loaded) {
        loaded = true;
        void readKey();
      }
      void refreshServers();
    },
  };
}
