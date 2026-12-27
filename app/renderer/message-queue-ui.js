export function createQueueUI({ change, resume, pause, editing, editMessage, sendNow }) {
  let sendState = '';
  const host = document.querySelector('#message-queue');
  let task = null,
    items = [],
    expanded = false,
    dragId = null,
    lastItems = null,
    lastPaused = null;
  const sheets = host.parentElement;
  const plan = document.querySelector('#plan-list-wrap');
  let planVisible = false;
  const workspace = document.querySelector('#workspace');
  function syncPlan() {
    const visible =
      !plan.classList.contains('hidden') && !workspace.classList.contains('mr-plan-transferred');
    if (visible === planVisible) return;
    planVisible = visible;
    sheets.classList.toggle('queue-has-plan', visible);
    plan.classList.toggle('queue-sheet-enter', visible && !host.hidden);
  }
  const observer = new MutationObserver(syncPlan);
  for (const el of [workspace, plan]) observer.observe(el, { attributes: true, attributeFilter: ['class'] });
  syncPlan();
  const button = (label, action, title = label) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    if (action === 'edit' || action === 'delete') {
      el.innerHTML =
        action === 'edit'
          ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 12.5l.5-3L10.8 2.2l3 3-7.3 7.3zM9.5 3.5l3 3"/></svg>'
          : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2h5.8l.6-8.2M6.5 6.5v4M9.5 6.5v4"/></svg>';
    }
    if (action === 'toggle')
      el.innerHTML =
        '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="' +
        (expanded ? 'M4 6l4 4 4-4' : 'M4 10l4-4 4 4') +
        '"/></svg>';
    el.title = title;
    el.setAttribute('aria-label', title);
    el.dataset.action = action;
    return el;
  };
  function finishEdit() {
    if (dragId !== null) editing(false);
    dragId = null;
  }
  function update(next) {
    items = next;
    change(next);
  }
  function move(id, delta) {
    const from = items.findIndex((item) => item.id === id),
      to = from + delta;
    if (from < 0 || to < 0 || to >= items.length) return;
    const next = items.slice();
    [next[from], next[to]] = [next[to], next[from]];
    update(next);
    draw();
    host.querySelector(`[data-index="${to}"] [data-action="move"]`)?.focus();
  }
  function draw() {
    if (items.length < 2) expanded = false;
    const wasHidden = host.hidden;
    host.hidden = !items.length;
    if (wasHidden && items.length) {
      host.classList.toggle('queue-enter-delayed', planVisible);
    }
    syncPlan();
    if (!items.length) {
      host.replaceChildren();
      return;
    }
    const card = document.createElement('div');
    card.className = 'message-queue-card';
    if (!wasHidden) card.classList.add('queue-no-entry');
    const header = document.createElement('div');
    header.className = 'message-queue-header';
    const title = document.createElement('span');
    title.className = 'message-queue-title';
    title.textContent = `待发送 ${items.length}`;
    title.dataset.count = '队列 ' + items.length;
    header.append(title);
    if (!expanded) {
      const summary = document.createElement('span');
      summary.className = 'message-queue-summary';
      const first = items[0];
      summary.textContent = [first.text, ...(first.attachments ?? []).map((file) => file.name)].filter(Boolean).join(' · ') || '附件消息';
      header.append(summary);
    }
    if (items.length > 1) {
      header.classList.add('queue-expandable');
      header.onclick = (e) => {
        if (!e.target.closest('button')) {
          expanded = !expanded;
          draw();
        }
      };
      const toggle = button(expanded ? '收起' : '展开', 'toggle');
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.onclick = () => {
        expanded = !expanded;
        draw();
      };
      header.append(toggle);
    }
    if (host.dataset.paused === 'true') {
      const b = button('继续', 'resume');
      b.onclick = resume;
      b.title = "继续待发队列";
      header.append(b);
    } else if (pause) {
      const b = button('Ⅱ','hold','暂停待发队列，不影响当前任务');
      b.onclick = pause;
      header.append(b);
    }
    if (!expanded) addActions(header, items[0]);
    card.append(header);
    if (expanded) {
      const list = document.createElement('div');
      list.className = 'message-queue-list';
      items.forEach((item, index) => {
        const row = document.createElement('div');
        row.className = 'message-queue-item';
        row.dataset.index = index;
        if (items.length > 1) {
          const grip = button('⠿', 'move', '拖动排序，或使用上下方向键');
          grip.draggable = true;
          grip.onkeydown = (e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              move(item.id, e.key === 'ArrowUp' ? -1 : 1);
            }
          };
          grip.ondragstart = (e) => {
            dragId = item.id;
            editing(true);
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', String(item.id));
          };
          grip.ondragend = () => {
            finishEdit();
            draw();
          };
          row.ondragover = (e) => {
            if (!dragId) return;
            e.preventDefault();
            row.classList.toggle('drop-target', dragId !== item.id);
          };
          row.ondragleave = (e) => {
            if (!row.contains(e.relatedTarget)) row.classList.remove('drop-target');
          };
          row.ondrop = (e) => {
            if (!dragId) return;
            e.preventDefault();
            const from = items.findIndex((i) => i.id === dragId);
            if (from >= 0 && from !== index) {
              const next = items.slice();
              next.splice(index, 0, next.splice(from, 1)[0]);
              update(next);
            }
            finishEdit();
            draw();
          };
          row.append(grip);
          if (index > 0) {
            const first = button("↑","first","移到队首");
            first.onclick = () => update([item,...items.filter(entry=>entry!==item)]);
            row.append(first);
          }
        }
        const text = document.createElement('span');
        text.className = 'message-queue-item-text';
        text.textContent = [item.text, ...(item.attachments ?? []).map(file => file.name), ...(item.tags ?? []).map(tag => tag.name)].filter(Boolean).join(' · ') || '附件消息';
        row.append(text);
        addActions(row, item);
        list.append(row);
      });
      card.append(list);
    }
    host.replaceChildren(card);
  }
  function addActions(parent, item) {
    if (sendNow && sendState && (item.text?.trim() || item.attachments?.length) && !item.tags?.length) {
      const send = button('立即发送', 'send-now', '立即发送到当前任务');
      send.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2l12 6-12 6 2-6zM4 8h10"/></svg>';
      send.onclick = () => sendNow(item);
      send.disabled = sendState !== 'ready';
      parent.append(send);
    }
    const edit = button('编辑', 'edit');
    edit.onclick = () => {
      expanded = false;
      editMessage(item);
    };
    parent.append(edit);
    const remove = button('删除', 'delete');
    remove.onclick = () => {
      const index = items.indexOf(item);
      update(items.filter((i) => i.id !== item.id));
      const buttons = host.querySelectorAll('[data-action=delete]');
      (buttons[Math.min(index, buttons.length - 1)] ?? document.querySelector('#input')).focus();
    };
    edit.disabled = remove.disabled = sendState === 'sending';
    parent.append(remove);
  }
  return {
    collapse() {
      if (!expanded || dragId !== null) return;
      expanded = false;
      draw();
    },
    render(taskId, nextItems, paused, state = '') {
      const changedTask = task !== taskId;
      if (changedTask) {
        finishEdit();
        expanded = false;
        task = taskId;
        lastItems = null;
      }
      items = nextItems || [];
      host.dataset.paused = String(!!paused);
      if (dragId !== null) return;
      if (!changedTask && lastItems === nextItems && lastPaused === paused && sendState === state) return;
      sendState = state;
      lastItems = nextItems;
      lastPaused = paused;
      if (items.length < 2) expanded = false;
      draw();
    },
    capture() {
      if (expanded || !items.length || !host.firstElementChild) return null;
      const node = host.firstElementChild;
      return { rect: node.getBoundingClientRect(), clone: node.cloneNode(true) };
    },
    fly(snapshot, userRow) {
      const target = userRow?.querySelector('.bubble');
      if (
        !snapshot ||
        !target ||
        matchMedia('(prefers-reduced-motion: reduce)').matches ||
        document.documentElement.dataset.motion === 'off'
      )
        return;
      const { rect: start, clone } = snapshot;
      if (!start.width || !target.offsetWidth) return;
      clone.inert = true;
      clone.classList.add('queue-no-entry', 'queue-flight');
      Object.assign(clone.style, {
        position: 'fixed',
        inset: 'auto',
        margin: '0',
        zIndex: '9999',
        pointerEvents: 'none',
      });
      document.body.append(clone);
      const header = clone.firstElementChild;
      header.style.width = start.width + 'px';
      const label = document.createElement('div');
      const style = getComputedStyle(target);
      label.textContent = target.textContent;
      Object.assign(label.style, {
        position: 'absolute',
        inset: '0',
        padding: style.padding,
        font: style.font,
        whiteSpace: style.whiteSpace,
        overflowWrap: 'anywhere',
        color: style.color,
      });
      clone.append(label);
      const from = getComputedStyle(clone);
      const corners = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map((side) => {
        const prop = 'border' + side + 'Radius';
        return [
          prop.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase()),
          parseFloat(from[prop]),
          parseFloat(style[prop]),
        ];
      });
      target.style.visibility = 'hidden';
      host.firstElementChild?.animate(
        [
          { transform: 'translateY(40px)', clipPath: 'inset(0 0 40px)', opacity: 0 },
          { transform: 'none', clipPath: 'inset(0)', opacity: 1 },
        ],
        { duration: 300, easing: 'cubic-bezier(.2,.8,.2,1)' },
      );
      // The transcript can move while the agent starts. Follow the real bubble
      // each frame instead of flying to an obsolete scroll position.
      const started = performance.now();
      function frame() {
        const t = Math.min(1, (performance.now() - started) / 360);
        if (t >= 1 || !target.isConnected || !target.offsetWidth) {
          clone.remove();
          target.style.visibility = '';
          return;
        }
        const end = target.getBoundingClientRect();
        const k = 1 - (1 - t) ** 3;
        const lerp = (a, b) => a + (b - a) * k + 'px';
        for (const prop of ['left', 'top', 'width', 'height'])
          clone.style[prop] = lerp(start[prop], end[prop]);
        for (const [prop, a, b] of corners) clone.style.setProperty(prop, lerp(a, b), 'important');
        header.style.opacity = Math.max(0, 1 - 4 * t);
        label.style.opacity = Math.min(1, Math.max(0, (t - 0.2) * 2));
        clone.style.opacity = String(Math.min(1, (1 - t) * 5));
        target.style.visibility = t > 0.8 ? '' : 'hidden';
        requestAnimationFrame(frame);
      }
      frame();
    },
  };
}
