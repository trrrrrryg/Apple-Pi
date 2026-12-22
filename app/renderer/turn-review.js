const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
const time = value => value ? new Date(value).toLocaleString() : '';
const action = (label, fn) => { const b = el('button', label); b.type = 'button'; b.addEventListener('click', fn); return b; };

export function createTurnReview({ getTaskId, confirm }) {
  const history = document.getElementById('turn-review-history');
  const preview = document.getElementById('turn-review-preview');
  let generation = 0;
  let selection = 0;
  let displayedTask;
  let displayedData;
  let reloadPreview;
  let requestId = 0;
  const api = window.piAgent;
  async function refresh() {
    const task = getTaskId(); const ticket = ++requestId;
    const changed = displayedTask !== task;
    if (changed) { ++generation; ++selection; displayedData = null; reloadPreview = null; displayedTask = task; }
    let current = generation;
    const valid = () => current === generation && task === getTaskId();
    if (!task) { history.replaceChildren(el('p', '选择任务以查看记录。')); preview.replaceChildren(el('p', '选择任务以查看成果。')); return; }
    if (changed) { history.replaceChildren(el('p', '正在读取任务记录…')); preview.replaceChildren(el('p', '正在读取成果…')); }
    try {
      const data = await api.getTurnReview(task); if (ticket !== requestId || !valid()) return;
      const signature = JSON.stringify(data);
      if (displayedData === signature) {
        // A file may change on disk without changing the task's artifact list.
        if (!preview.classList.contains('hidden')) await reloadPreview?.();
        return;
      }
      const expanded = [...history.querySelectorAll('details')].map(el=>el.open);
      const prior = preview.querySelector('select')?.selectedOptions[0]?.textContent;
      reloadPreview = null;
      current = ++generation; ++selection;
      displayedData = signature;
      history.replaceChildren(); preview.replaceChildren();
      const timeline = el('details'); timeline.append(el('summary', `任务时间线 (${data.timeline.length})`));
      if (!data.timeline.length) timeline.append(el('p', '暂无任务记录。'));
      let timelineMounted = false;
      const mountTimeline = () => { if (timelineMounted) return; timelineMounted = true; for (const item of data.timeline) { const row = el('div', null, 'turn-review-row'); row.append(el('strong', item.label), el('small', [time(item.time), item.status].filter(Boolean).join(' · ')), el('p', item.detail)); timeline.append(row); } };
      timeline.addEventListener('toggle', () => { if (timeline.open) mountTimeline(); });
      const snapshots = el('details'); snapshots.append(el('summary', `快照 (${data.snapshots.length})`));
      if (!data.snapshots.length) snapshots.append(el('p', '暂无快照。'));
      for (const item of data.snapshots) {
        const row = el('div', null, 'turn-review-row'); row.append(el('code', item.path), el('small', [time(item.createdAt), item.status, item.verification].filter(Boolean).join(' · ')));
        const restore = action('恢复快照', async () => { restore.disabled = true; try { if (!await confirm({title:'恢复快照', message:item.status === '新建' ? `回退将移除本次创建的 ${item.path}，确认继续？` : `将 ${item.path} 恢复为写入前的版本。文件已有其他改动时会取消恢复。`, confirmText:'恢复', cancelText:'取消', tone:'danger'})) return; if (!valid()) return; await api.restoreSnapshot(task, item.id); if (valid()) await refresh(); } catch (error) { if (valid()) row.append(el('p', error.message || '恢复失败', 'turn-review-error')); } finally { restore.disabled = !item.canRestore; } });
        restore.disabled = !item.canRestore; row.append(restore); snapshots.append(row);
      }
      snapshots.insertBefore(el('p','仅记录项目内由写入或编辑工具修改的普通文件，每个最多 16 MB。终端改动请查看 Git 审查。'),snapshots.children[1] || null);
      timeline.open = !!expanded[0]; if (timeline.open) mountTimeline(); snapshots.open = !!expanded[1];
      history.append(timeline, snapshots);
      if (!data.artifacts.length) { preview.append(el('p', '暂无可预览的成果。')); return; }
      const picker = el('select'); picker.setAttribute('aria-label', '选择成果');
      data.artifacts.forEach((item, i) => { const option = el('option', item.path); option.value = String(i); picker.append(option); });
      const content = el('div', null, 'turn-review-content'); preview.append(picker, content);
      async function show() {
        const item = data.artifacts[Number(picker.value)]; const request = ++selection; content.replaceChildren(el('p', '正在读取成果…'));
        try { const result = await api.previewArtifact(task, item.id); if (!valid() || request !== selection) return; content.replaceChildren();
          if (result.kind === 'image' && /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(result.data)) { const img = el('img'); img.src = result.data; img.alt = item.path; content.append(img); }
          else if (result.kind === 'text') content.append(el('pre', result.data));
          else content.append(el('p', '此文件无法在此预览。'));
          if (result.truncated) content.append(el('p', '内容已截断。'));
          content.append(action('在外部打开', async () => { try { await api.openProjectFile(result.path || item.path); } catch (error) { content.append(el('p', error.message || '打开失败', 'turn-review-error')); } }));
        } catch (error) { if (valid() && request === selection) content.replaceChildren(el('p', error.message || '预览失败', 'turn-review-error')); }
      }
      const index = data.artifacts.findIndex(item=>item.path===prior);
      if (index>=0) picker.selectedIndex=index;
      reloadPreview = show;
      picker.addEventListener('change', show);
      if (!preview.classList.contains('hidden')) await show();
    } catch (error) { if (ticket === requestId && valid()) { ++generation; ++selection; reloadPreview = null; displayedData = null; history.replaceChildren(el('p', error.message || '读取失败', 'turn-review-error'), action('重试', refresh)); preview.replaceChildren(el('p', '成果读取失败。')); } }
  }
  return { refresh, showPreview(show) {
    const opening = show && preview.classList.contains('hidden');
    preview.classList.toggle('hidden', !show);
    if (opening && displayedTask === getTaskId()) void reloadPreview?.();
  } };
}
