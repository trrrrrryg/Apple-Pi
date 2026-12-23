export function initSshView(api) {
  const view = document.querySelector('#ssh-view');
  const badge = document.querySelector('#ssh-badge');
  view.innerHTML = `
    <header class="ssh-head">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="3"/><path d="m6 9 3 3-3 3m6 0h5"/></svg>
      <strong>SSH 远程连接</strong><span id="ssh-status" role="status">未连接</span>
      <button id="ssh-disconnect" hidden>断开</button>
    </header>
    <p id="ssh-error" role="alert" hidden></p>
    <form id="ssh-auth" autocomplete="off">
      <fieldset>
        <div class="ssh-address">
          <label>服务器地址<input id="ssh-host" required placeholder="域名或 IP 地址" spellcheck="false" maxlength="253"></label>
          <label>端口<input id="ssh-port" required type="number" min="1" max="65535" value="22"></label>
        </div>
        <label>用户名<input id="ssh-user" required placeholder="服务器登录用户名" spellcheck="false" maxlength="128"></label>
        <label>认证方式<select id="ssh-mode">
          <option value="password">密码登录</option>
          <option value="deploy">生成并部署公钥</option>
          <option value="key">使用本机密钥</option>
        </select></label>
        <label id="ssh-password-row">登录密码<input id="ssh-password" type="password" autocomplete="new-password" required placeholder="仅用于本次连接"></label>
        <div id="ssh-identity" hidden>
          <div class="ssh-key-head">本机 Ed25519 公钥<button type="button" id="ssh-copy">复制公钥</button></div>
          <textarea readonly id="ssh-key" aria-label="本机公钥" rows="3" placeholder="尚未生成密钥"></textarea>
        </div>
        <p id="ssh-hint"></p>
        <button id="ssh-connect" type="submit">连接服务器</button>
      </fieldset>
    </form>
    <div id="ssh-console" hidden>
      <div class="ssh-peer"><strong id="ssh-target"></strong><button id="ssh-clear">清屏</button><button id="ssh-stop" disabled>停止</button></div>
      <pre id="ssh-output" class="terminal-output" tabindex="0" aria-label="远程命令输出"></pre>
      <form id="ssh-exec" class="terminal-command-form"><span>SSH</span><input id="ssh-command" autocomplete="off" spellcheck="false" required aria-label="远程命令" placeholder="在远程服务器上运行命令"><button type="submit">运行</button></form>
      <small>每条命令独立执行。切换目录请使用 cd 路径 &amp;&amp; 命令。</small>
    </div>`;
  const el = name => view.querySelector('#ssh-' + name);
  const mode = el('mode'), password = el('password'), key = el('key'), command = el('command');
  let phase = 'idle', generation = 0, loaded = false;
  try {
    const recent = JSON.parse(localStorage.getItem('applepi.ssh.last') || '{}');
    el('host').value = recent.host || '';
    el('port').value = recent.port || 22;
    el('user').value = recent.username || '';
    if (recent.useKey) mode.value = 'key';
  } catch {}
  function error(reason) {
    el('error').textContent = reason ? String(reason.message || reason).replace(/^.*?Error: /,'') : '';
    el('error').hidden = !reason;
  }
  function render() {
    const connected = phase === 'ready' || phase === 'running';
    const waiting = phase === 'connecting';
    el('auth').hidden = connected;
    el('console').hidden = !connected;
    el('auth').querySelector('fieldset').disabled = phase !== 'idle';
    el('disconnect').hidden = !(connected || waiting);
    el('disconnect').textContent = waiting ? '取消' : '断开';
    el('stop').disabled = phase !== 'running';
    el('exec').querySelector('button').disabled = phase !== 'ready';
    el('status').textContent = ({idle:'未连接',connecting:mode.value==='deploy'?'部署并连接中…':'连接中…',ready:'已连接',running:'执行中',generating:'生成中…'})[phase];
    badge.textContent = connected ? '已连接' : '';
    view.classList.toggle('ssh-connected', connected);
    password.required = mode.value !== 'key';
    el('password-row').hidden = !password.required;
    el('identity').hidden = mode.value === 'password';
    el('copy').textContent = key.value ? '复制公钥' : '生成密钥';
    el('hint').textContent = ({
      password:'密码不会保存。首次连接时请核对服务器指纹。',
      deploy:'首次使用会自动生成密钥。将用密码登录 Linux 或 Unix 服务器，向 ~/.ssh/authorized_keys 追加本机公钥，然后用密钥重新连接。',
      key:'请先将上方公钥添加到服务器，或选择“生成并部署公钥”。私钥加密保存在本机。'
    })[mode.value];
    el('connect').textContent = mode.value === 'deploy' ? '部署公钥并连接' : '连接服务器';
    el('connect').disabled = mode.value === 'key' && !key.value;
  }
  function reset(reason) {
    generation++;
    phase = 'idle';
    password.value = command.value = el('output').textContent = el('target').textContent = '';
    error(reason);
    render();
  }
  function output(text) {
    const log = el('output');
    log.textContent = (log.textContent + text).slice(-150000);
    log.scrollTop = log.scrollHeight;
  }
  async function readKey() {
    try { key.value = await api.sshPublicKey() || ''; render(); }
    catch (e) { if (mode.value !== 'password') error(e); }
  }
  mode.onchange = () => { password.value = ''; error(); render(); };
  el('copy').onclick = async () => {
    error();
    if (key.value) {
      try { await navigator.clipboard.writeText(key.value); el('copy').textContent = '已复制'; }
      catch { key.select(); error('请按 Ctrl+C 复制公钥'); }
      return;
    }
    phase = 'generating'; render();
    try { key.value = await api.sshGenerate(); }
    catch (e) { error(e); }
    finally { phase = 'idle'; render(); }
  };
  el('auth').onsubmit = async event => {
    event.preventDefault();
    if (phase !== 'idle') return;
    const id = ++generation;
    const target = {host:el('host').value.trim(),port:Number(el('port').value),username:el('user').value.trim()};
    error(); phase = 'connecting'; render();
    try {
      const result = api.sshConnect({...target,mode:mode.value,password:password.required ? password.value : undefined});
      password.value = '';
      await result;
      if (id !== generation) return;
      const useKey = mode.value !== 'password';
      try { localStorage.setItem('applepi.ssh.last', JSON.stringify({...target,useKey})); } catch {}
      el('target').textContent = target.username + '@' + target.host + ':' + target.port;
      el('target').title = el('target').textContent;
      if (useKey) mode.value = 'key';
      phase = 'ready'; render();
      if (!view.classList.contains('hidden')) command.focus();
    } catch (e) { if (id === generation) reset(e); }
    finally { if (mode.value !== 'password') void readKey(); }
  };
  el('disconnect').onclick = async () => {
    reset();
    try { await api.sshDisconnect(); } catch(e) { error(e); }
  };
  el('clear').onclick = () => { el('output').textContent = ''; };
  el('stop').onclick = () => api.sshStop().catch(error);
  el('exec').onsubmit = async event => {
    event.preventDefault();
    if (phase !== 'ready' || !command.value.trim()) return;
    const id = generation, text = command.value;
    command.value = ''; phase = 'running'; render(); error();
    output('$ ' + text + '\n');
    try {
      const result = await api.sshRun(text);
      if (id === generation) output('\n[退出 ' + (result.signal || result.code || (result.code===0?'0':'已停止')) + ']\n');
    } catch (e) { if (id === generation) error(e); }
    finally { if (id === generation) { phase = 'ready'; render(); } }
  };
  api.onSshEvent?.(event => {
    if (event.type === 'closed' && ['connecting','ready','running'].includes(phase)) reset('SSH 连接已断开');
    if (event.type === 'output' && phase === 'running') output(event.data);
  });
  render();
  return {show(visible) {
    view.classList.toggle('hidden', !visible);
    if (!visible) { password.value = ''; return; }
    if (!loaded) { loaded = true; void readKey(); }
  }};
}
