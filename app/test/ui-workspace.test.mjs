import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createDeltaBuffer } from '../renderer/chat-stream.js';
import { createHistoryPager, countChatTurns } from '../renderer/chat-history.js';
import { beginRecovery, clearTaskResources, recordQueueTransition, recoverQueuedDraft } from '../renderer/task-recovery.js';
import { combineDraft, queueInfo } from '../renderer/task-controls.js';
import { createUpdateInstall } from '../renderer/update-install.js';

test('frame buffer preserves 50k characters, types and task boundaries', () => {
  let scheduled = 0;
  const scheduler = {
    requestAnimationFrame(callback) { this.next = callback; return scheduled++; },
    cancelAnimationFrame() { this.next = null; },
  };
  const events = [];
  const stream = createDeltaBuffer((...args) => events.push(args), scheduler);
  stream.push('thinking_delta', '思考');
  const text = '苹果Pi '.repeat(10000);
  for (const c of text) stream.push('text_delta', c);
  assert.equal(scheduled, 1);
  stream.flush();
  assert.equal(scheduler.next, null);
  stream.push('text_delta', '下一会话');
  scheduler.next();
  stream.flush();
  assert.deepEqual(events, [['thinking_delta', '思考'], ['text_delta', text], ['text_delta', '下一会话']]);
});

test('loads complete turns and counts hidden turns without re-numbering', () => {
  const roles = ['user', 'thinking', 'toolCall', 'toolResult', 'assistant', 'assistant'];
  const history = Array.from({ length: 1200 }, (_, i) => ({ role: roles[i % 6], i }));
  const next = createHistoryPager(history);
  let messages = [];
  let page;
  do {
    page = next();
    assert.equal(page.messages[0].role, 'user');
    assert.equal(page.messages.at(-1).role, 'assistant');
    assert.ok(page.messages.length <= 55);
    messages = [...page.messages, ...messages];
    const chat = {
      querySelector: () => ({ dataset: { omittedTurns: String(page.omittedTurns) } }),
      querySelectorAll: () => [...messages.filter(({ role }) => role === 'user'), { role: 'user' }],
    };
    assert.equal(countChatTurns(chat), 201);
  } while (page.hasMore);
  assert.deepEqual(messages, history);
});

test('late recovery only appends unseen sessions and preserves edits, live references and deletions', () => {
  const a = { id: 'a', title: '旧', sessionFile: 'C:\\old', projectId: 'a' };
  const b = { id: 'b', sessionFile: 'C:\\b', projectId: 'b' };
  const c = { id: 'c', sessionFile: 'C:\\c', projectId: 'a' };
  const projects = [{ id: 'a', path: 'D:/a' }, { id: 'b', path: 'D:/b' }];
  const tasks = [a, b, c];
  const snapshot = structuredClone({ tasks, projects });
  const recovery = beginRecovery(tasks, projects);
  tasks.splice(1);
  projects.pop();
  a.title = '新';
  a.sessionFile = 'C:/new';
  const justOpened = { id: 'fresh', sessionFile: 'C:/live' };
  tasks.push(justOpened);
  snapshot.tasks.push(
    { id: 'd', sessionFile: 'c:/other', projectId: 'b' },
    { id: 'e', sessionFile: 'c:/live' },
    { id: 'f', sessionFile: 'c:/old' },
    { id: 'g', sessionFile: 'c:/missing', projectId: 'a' },
  );
  assert.ok(recovery.apply(snapshot, tasks, projects));
  assert.equal(tasks[0], a);
  assert.equal(a.title, '新');
  assert.equal(tasks[1], justOpened);
  assert.deepEqual(tasks.map((t) => t.id), ['a', 'fresh', 'g']);
  assert.equal(projects.length, 1);
  assert.equal(recovery.apply(snapshot, tasks, projects), false);
});

test('resource cleanup removes only the deleted task', () => {
  const cache = new Map([['a', {}], ['aa', {}]]);
  const statuses = new Set(['a', 'aa']);
  const errors = new Map([['a::failure', {}], ['aa::failure', {}]]);
  clearTaskResources('a', [cache, statuses], errors);
  assert.deepEqual([...cache.keys()], ['aa']);
  assert.deepEqual([...statuses], ['aa']);
  assert.deepEqual([...errors.keys()], ['aa::failure']);
});

test('queue state and restored draft preserve new text, attachments and tools', () => {
  assert.equal(queueInfo({ queued: false }), null);
  assert.equal(queueInfo({ queued: true, queueReason: '全局已满' }).label, '排队中');
  assert.equal(queueInfo({ queued: true, queueReason: '同目录写入', queuePosition: 3 }).message, '队列第 3 位 · 等待项目写入完成');
  const original = { text: '请求', tags: [{ kind: 'skill', id: 'a' }], attachments: [{ path: 'a' }] };
  const other = { text: '新增', tags: [{ kind: 'mcp', id: 'a' }], attachments: [{ path: 'a' }] };
  const restored = combineDraft(original, other);
  assert.equal(restored.text, '请求\n新增');
  assert.equal(restored.tags.length, 2);
  assert.equal(restored.attachments.length, 1);
});

test('restart restores only waiting text once and never replays a started request', () => {
  const task = { id: 'a', status: 'running', draftText: '后续' };
  recordQueueTransition(task, true, { draft: { text: '等待中', attachments: [{ path: 'private' }] } });
  const saved = structuredClone(task);
  assert.equal(JSON.stringify(saved).includes('private'), false);
  assert.ok(recoverQueuedDraft(saved));
  assert.equal(saved.status, 'idle');
  assert.equal(saved.draftText, '等待中\n后续');
  assert.equal(recoverQueuedDraft(saved), false);
  recordQueueTransition(task, false);
  assert.equal(recoverQueuedDraft(task), false);
  assert.equal(task.draftText, '后续');
});

test('verified update requires manual restart with retry available while busy', async () => {
  const button = () => ({ classList: { remove() {} } });
  const download = button(), check = button(), bannerText = {}, status = {};
  let attempts = 0;
  const installer = createUpdateInstall({ bannerText, download, status, check, install: async () => {
    if (++attempts === 1) throw new Error('仍有任务在执行');
    return { ok: true };
  } });
  installer.downloaded('2.5.0', true);
  assert.equal(attempts, 0);
  assert.equal(check.textContent, '重启安装');
  await installer.restart();
  assert.equal(status.textContent, '仍有任务在执行');
  assert.equal(download.disabled, false);
  await installer.restart();
  assert.equal(attempts, 2);
  assert.equal(check.disabled, true);
});

test('update restart cancellation re-enables buttons silently without error text', async () => {
  const button = () => ({ classList: { remove() {} }, disabled: false });
  const download = button(), check = button(), bannerText = {}, status = {};
  let calls = 0;
  const installer = createUpdateInstall({
    bannerText,
    download,
    status,
    check,
    install: async () => {
      calls++;
      return { ok: false, cancelled: true };
    },
  });
  installer.downloaded('1.3.0', false);
  const initialStatus = status.textContent;
  await installer.restart();
  assert.equal(calls, 1);
  assert.equal(download.disabled, false);
  assert.equal(check.disabled, false);
  assert.equal(status.textContent, initialStatus);
  assert.equal(bannerText.textContent, initialStatus);
});
