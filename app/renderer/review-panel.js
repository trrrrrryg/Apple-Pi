function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function button(text, handler, danger = false) {
  const el = node('button', danger ? 'danger' : '', text);
  el.type = 'button';
  el.addEventListener('click', handler);
  return el;
}

function diff(title, content, controls) {
  const details = node('details');
  const added = content.match(/^\+(?!\+\+)/gm)?.length || 0;
  const removed = content.match(/^-(?!--)/gm)?.length || 0;
  details.append(node('summary', '', `${title}  +${added}  −${removed}`));
  details.ontoggle = () => {
    if (!details.open || details.querySelector('pre')) return;
    const [head, ...parts] = content.split(/(?=^@@ )/m);
    if (!controls || !parts.length) return details.append(node('pre', 'change-review-diff', content));
    details.append(node('pre', 'change-review-diff', head));
    parts.forEach((body, index) => {
      const bar = node('div', 'review-tools');
      controls(bar, index, body);
      details.append(bar, node('pre', 'change-review-diff', body));
    });
  };
  return details;
}

export function createReviewPanel({ getCwd, getTaskId, confirm, compose }) {
  const api = window.piAgent;
  const list = document.getElementById('change-review-list');
  const status = document.getElementById('change-review-status');
  const root = document.getElementById('change-review-root');
  const hidden = new Set();
  let generation = 0;
  let displayedKey;
  let displayedReview;
  let request = 0;
  status.setAttribute('role', 'status');

  return async function refresh() {
    const cwd = getCwd();
    const taskId = getTaskId?.();
    const ticket = ++request;
    const key = JSON.stringify([cwd, taskId]);
    if (displayedKey !== key) {
      generation++;
      displayedKey = key;
      displayedReview = null;
      list.replaceChildren();
      status.textContent = '正在读取 Git 改动…';
      root.textContent = cwd || '';
    }
    let id = generation;
    const valid = () => id === generation && cwd === getCwd() && taskId === getTaskId?.();
    const fail = error => {
      if (!valid()) return;
      displayedReview = null;
      status.replaceChildren(node('span', 'review-failure', error.message), button('刷新', refresh));
    };
    status.setAttribute('aria-busy', 'true');
    try {
      const review = await api.getChangeReview(cwd);
      if (ticket !== request || !valid()) return;
      // Recheck revisions on every refresh, but retain expanded diffs, comment
      // drafts and scroll position when the returned review has not changed.
      if (displayedReview && sameReview(displayedReview, review)) return;
      id = ++generation;
      const render = () => {
      if (!valid()) return;
      list.replaceChildren();
      root.textContent = review.root;
      if (!review.isGitRepository) {
        status.textContent = '当前文件夹不是 Git 项目';
        list.append(node('div', 'change-review-empty', '选择 Git 项目后，即可查看待审查文件。'));
        return;
      }
      const act = async (event, fn, message) => {
        const control = event.currentTarget;
        if (!valid() || control.disabled) return;
        control.disabled = true;
        try {
          if (message && !(await confirm({ title: '回退未暂存改动', message, confirmText: '确认回退', cancelText: '取消', tone: 'danger' }))) return;
          if (!valid()) return;
          await fn();
          if (valid()) await refresh();
        } catch (error) { fail(error); }
        finally { control.disabled = false; }
      };
      const comment = (bar, file, body) => {
        const select = node('select');
        select.setAttribute('aria-label', '选择要评论的行');
        let line = Number(body.match(/\+(\d+)/)?.[1]);
        for (const row of body.split('\n').slice(1)) {
          if (!/^[ +]/.test(row)) continue;
          const option = node('option', '', 'L' + line + ' ' + row.slice(1, 55));
          option.value = String(line++);
          select.append(option);
          if (select.length >= 500) break;
        }
        if (!select.length) return;
        const input = node('input');
        input.placeholder = '行评论或修改要求';
        input.setAttribute('aria-label', input.placeholder);
        bar.append(select, input, button('交给 Agent', () => {
          if (valid()) compose(file + ':' + select.value + ' ' + (input.value.trim() || '请检查这一行的改动') +
            '。请核对当前版本，修复问题并运行相关测试。若失败请分析原因、修复并复测。');
        }));
      };
      for (const point of review.edits ?? []) {
        const card = node('article','change-review-file');
        card.append(node('code','change-review-file-name', point.file));
        const revert = (e, index) => act(e, () => api.revertToolEdit(cwd, point.id, index),
          '仅撤销本轮对 ' + point.file + (index == null ? ' 的文本修改' : ' 这一块的修改') + '，文件有后续变化时会停止。');
        card.append(diff('本任务 · ' + new Date(point.startedAt).toLocaleTimeString(), point.patch,
          point.patch.includes('\nnew file mode ') ? null : (bar, i) => bar.append(button('撤销此块', e => revert(e,i), true))));
        const tools = node('div','review-tools');
        tools.append(button('撤销该轮对此文件的修改', e => revert(e,null),true));
        card.append(tools);
        list.append(card);
      }
      for (const point of review.undo.slice().reverse()) {
        const row = node('div', 'review-undo', point.path);
        row.append(button('撤销回退', e => act(e, () => api.undoRevert(cwd, point.id))));
        list.append(row);
      }
      const files = review.files.filter(item => !hidden.has(item.revision));
      status.textContent = `${files.length} 个文件` + (review.total > review.files.length ? `（共 ${review.total} 个，仅显示部分）` : '');
      status.append(button('刷新', refresh));
      if (files.length) status.append(button('测试并修复', async () => {
        if (!valid() || !await confirm({title:'测试并修复', message:'将发送一条新请求，让 Agent 运行相关测试、修复本次改动引起的问题并复测。沿用当前执行权限，已有草稿会保留。', confirmText:'开始', tone:'warning'})) return;
        if (valid()) compose("请检查当前 Git 改动，找出项目已有的相关测试并运行。根据失败信息修复本次修改导致的问题，复测并报告结果。保留其他手动改动，不提交代码。", true);
      }));
      if (files.length !== review.files.length) status.append(button('显示已隐藏', () => { hidden.clear(); render(); }));
      if (!files.length) list.append(node('div', 'change-review-empty', '没有待显示的改动'));
      for (const file of files) {
        const card = node('article', 'change-review-file');
        const header = node('div', 'change-review-file-head');
        const actions = node('div', 'change-review-file-actions');
        const args = [cwd, file.path, file.revision];
        header.append(node('code', 'change-review-file-name', file.path), node('span', 'change-review-file-status', file.status), actions);
        if (file.canAccept) actions.append(button('暂存', e => act(e, () => api.acceptChangeFile(...args))));
        if (file.revision) actions.append(button('隐藏', () => { hidden.add(file.revision); render(); }));
        if (file.canRevert) actions.append(button('回退', e => act(e, () => api.revertChangeFile(...args),
          `将 ${file.path} 的未暂存内容恢复到暂存区版本，包括手动编辑。暂存区保持原样。本次运行中可撤销最近 10 次回退。`), true));
        card.append(header);
        if (file.stagedDiff) card.append(diff('已暂存', file.stagedDiff));
        if (file.diff) card.append(diff(file.isUntracked ? '未跟踪文件' : '未暂存', file.diff, file.isUntracked ? null : (bar, i, body) => {
          if (file.canAccept) bar.append(button('暂存此块', e => act(e, () => api.reviewHunk(...args,i,'stage'))));
          if (file.canRevert) bar.append(button('回退此块', e => act(e, () => api.reviewHunk(...args,i,'revert'),
            '此操作包括该块中的手动编辑。确认回退？'), true));
          comment(bar, file.path, body);
        }));
        if (file.reason) card.append(node('div', 'review-undo', file.reason));
        list.append(card);
      }
      };
      render();
      displayedReview = review;
    } catch (error) { if (ticket === request) fail(error); }
    finally { if (ticket === request) status.removeAttribute('aria-busy'); }
  };
}

function sameReview(a, b) {
  if (a.root !== b.root || a.isGitRepository !== b.isGitRepository || a.total !== b.total) return false;
  return ['files','undo','edits'].every(key => {
    const left = a[key] ?? [], right = b[key] ?? [];
    return left.length === right.length && left.every((item, i) => {
      const other = right[i], keys = Object.keys(item);
      return keys.length === Object.keys(other).length && keys.every(field => item[field] === other[field]);
    });
  });
}
