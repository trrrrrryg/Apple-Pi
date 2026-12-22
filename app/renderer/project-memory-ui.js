// A modal <dialog> sits above the workbench's z-index stack. Keep confirmations
// in the same top layer, with the app's alert styles and native focus trapping.
function removeAfterExit(dialog) {
  dialog.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
  const pending = dialog.getAnimations().map(animation => animation.finished);
  if (document.hidden || !pending.length) return dialog.remove();
  // Chromium may suspend the animation timeline if the window becomes hidden.
  const cleanup = setTimeout(() => dialog.remove(), 400);
  Promise.allSettled(pending).then(() => { clearTimeout(cleanup); dialog.remove(); });
}

function confirmNotes(deleting) {
  const dialog = document.createElement('dialog');
  dialog.className = 'ui-confirm-dialog notes-confirm';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-labelledby', 'notes-confirm-title');
  dialog.setAttribute('aria-describedby', 'notes-confirm-body');
  dialog.innerHTML = `<form method="dialog">
    <div class="ui-confirm-copy">
      <h3 id="notes-confirm-title">${deleting ? '删除项目记忆？' : '放弃未保存的修改？'}</h3>
      <p id="notes-confirm-body">${deleting ? '此项目保存在本机的记忆将被删除。' : '关闭后，本次修改将不会保存。'}</p>
    </div>
    <div class="ui-confirm-actions">
      <button class="ui-btn-ghost" value="cancel" autofocus>继续编辑</button>
      <button class="ui-btn-danger" value="confirm">${deleting ? '删除记忆' : '放弃修改'}</button>
    </div>
  </form>`;
  document.body.append(dialog);
  dialog.onkeydown = event => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      dialog.close('cancel');
    }
  };
  dialog.showModal();
  return new Promise(resolve => {
    dialog.onclose = () => {
      removeAfterExit(dialog);
      resolve(dialog.returnValue === 'confirm');
    };
  });
}

export async function openProjectMemory(project, triggerElement) {
  if (!project?.path || document.querySelector('.project-notes')) return;
  const { name, path } = project;
  const dialog = document.createElement('dialog');
  dialog.className = 'project-notes';
  dialog.setAttribute('aria-labelledby', 'notes-heading');
  dialog.innerHTML = `<form>
    <h2 id="notes-heading">项目记忆</h2>
    <strong></strong><small class="notes-path"></small>
    <label for="notes-text">项目约定与偏好</label>
    <textarea id="notes-text" disabled maxlength="4000" rows="8" placeholder="例如：测试使用 npm test，优先复用现有组件。"></textarea>
    <div class="notes-options"><label><input type="checkbox" disabled> 在新请求中附带记忆</label><output></output></div>
    <small>保存在本机，按项目目录区分。启用后，后续请求会将内容发送给所选模型。请勿填写密钥。清空并保存可删除本地记忆。</small>
    <div role="status"></div>
    <footer><button type="button">取消</button><button type="submit" disabled>保存</button></footer>
  </form>`;
  const get = s => dialog.querySelector(s);
  get('strong').textContent = name || path;
  get('.notes-path').textContent = path;
  const text = get('textarea');
  const enabled = get('input');
  const save = get('[type=submit]');
  const cancel = get('[type=button]');
  const status = get('[role=status]');
  const count = () => { get('output').textContent = `${text.value.length} / 4000`; };
  let initial, saving = false, confirming = false;
  const confirm = async deleting => {
    confirming = true;
    try { return await confirmNotes(deleting) && dialog.open; }
    finally { confirming = false; }
  };
  const close = async () => {
    if (saving || confirming) return;
    if (initial && (initial.text !== text.value || initial.enabled !== enabled.checked) && !await confirm(false)) return;
    dismiss();
  };
  dialog.oncancel = event => { event.preventDefault(); close(); };
  dialog.onkeydown = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) close();
  };
  const cleanup = () => {
    dialog.onclose = null;
    removeAfterExit(dialog);
    triggerElement?.focus?.({ preventScroll: true });
  };
  dialog.onclose = cleanup;
  function dismiss() {
    dialog.close();
    // The native close event waits for an animation frame even when occluded.
    if (document.hidden) cleanup();
  }
  cancel.onclick = close;
  text.oninput = count;
  get('form').onsubmit = async event => {
    event.preventDefault();
    if (saving || confirming || !initial) return;
    if (!text.value.trim() && initial.text && !await confirm(true)) return;
    saving = save.disabled = cancel.disabled = enabled.disabled = text.disabled = true;
    status.textContent = '正在保存…';
    try {
      await window.piAgent.saveProjectMemory(path, { text: text.value, enabled: enabled.checked, revision: initial.revision });
      dismiss();
    } catch (error) {
      status.textContent = error.message;
      saving = save.disabled = cancel.disabled = enabled.disabled = text.disabled = false;
      text.focus();
    }
  };
  document.body.append(dialog);
  dialog.showModal();
  status.textContent = '正在读取…';
  try {
    initial = await window.piAgent.getProjectMemory(path);
    if (!dialog.open) return;
    text.value = initial.text;
    enabled.checked = initial.enabled;
    save.disabled = text.disabled = enabled.disabled = false;
    count();
    text.focus();
    status.textContent = '';
  } catch (error) { status.textContent = error.message; }
}
