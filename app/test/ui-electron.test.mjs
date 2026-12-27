// Run with APPLE_PI_UI_TEST=1 node --test test/ui-electron.test.mjs.
// Uses the real local renderer, a disposable profile and an in-memory IPC fixture.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { structuredFixture, checkHistory, checkNarrowReplies } from './structured-ui-fixture.mjs';

function fixture() {
  const callbacks = {};
  const tasks = ['a', 'b'].map((id) => ({ id, title: id, sessionFile: id, projectId: 'p', status: 'idle' }));
  const projects = [{ id: 'p', name: '演示', path: 'C:/demo' }];
  let active = 'a';
  let resolveScan;
  const api = {
    loadTaskIndex: async () => structuredClone({ tasks, projects, activeTaskId: 'a' }),
    recoverMissingTaskSessions: () => new Promise((resolve) => { resolveScan = resolve; }),
    createSession: async ({ taskId }) => { active = taskId; return { ok: true, sessionFile: active }; },
    getHistory: async (id, page) => {
      if (id !== 'a') return { messages: [] };
      const end = page.cursor?.before ?? 1000;
      const start = end - 50;
      return { messages: Array.from({ length: 50 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user', text: `对话 ${start + i}`, stopReason: 'stop',
        ...(start + i === 900 ? { images: [{ id: 'history-image', mimeType: 'image/png' }] } : {}),
      })), omittedTurns: start / 2, hasMore: start > 0, cursor: { before: start } };
    },
    getChatImage: async (request) => { (window.imageRequests ??= []).push(request); return window.originalImage; },
    copyChatImage: async (source) => { window.copiedImage = source; return { ok: true }; },
    saveChatImage: async (source) => { window.savedImage = source; return { ok: true }; },
    getState: async () => ({ taskId: active }),
    resolveAttachmentPaths: async paths => paths.map(path=>({path})),
    selectAttachments: async () => [{name:'示例.png',path:'C:/demo/示例.png',mimeType:'image/png'}, {name:'资料.pdf',path:'C:/demo/资料.pdf'}],
    listIntegrations: async () => ({ skills: [], mcpServers: [] }),
    getProjectMemory: async () => ({ text: '原有约定', enabled: true, revision: 'test' }),
    getUpdateStatus: async () => ({ enabled: true }),
    getMermaidDiagramSettings: async () => ({ enabled: true }),
    getStreamTimeouts: async () => window.timeoutSettings ?? { firstEventSec: 180, idleSec: 300 },
    setStreamTimeouts: async settings => { if (window.failTimeoutSave) throw Error('save failed'); return window.timeoutSettings = settings; },
    prompt: async (text, files, scope) => {
      window.scope = scope;
      window.sentFiles = files;
      (window.sent ??= []).push([scope.taskId, text]);
      callbacks.onState({ taskId: scope.taskId, queued: true, queueReason: '同目录写入', queuePosition: 2 });
      return { ok: true };
    },
    controlTurn: async (id,action,text) => {
      window.lastControl={id,action,text};
      if (window.rejectQueueSend) throw Error('模拟追加失败');
      return {paused:action==="pause"};
    },
    resolveToolApproval: async (...args) => { window.lastDecision=args; return {ok:true}; },
    abort: async (taskId) => {
      (window.aborts ??= []).push(taskId);
      callbacks.onState({ taskId, queued: false, busy: false });
      return { ok: true, cancelledQueue: true };
    },
    installUpdate: async () => { throw new Error('仍有任务在执行'); },
  };
  window.piAgent = new Proxy(api, {
    get: (target, name) => target[name] || (name.startsWith('on')
      ? (fn) => { callbacks[name] = fn; return () => {}; } : async () => []),
  });
  window.originalImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX8AAAAASUVORK5CYII=';
  window.mock = { callbacks, recover: () => resolveScan({ index: { tasks, projects } }) };
}

async function verify() {
  const $ = (selector) => document.querySelector(selector);
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const until = async (condition, label) => {
    for (let n = 0; n < 150; n++) {
      if (condition()) return;
      await frame();
    }
    throw new Error(label + ' ' + $('#chat')?.innerText.slice(0, 100));
  };
  const chat = $('#chat');
  const { callbacks, recover } = window.mock;
  await until(() => $('.load-earlier'), '未能在后台恢复前显示历史');
  assert(chat.querySelectorAll('.msg-row:not(.turn-metrics-row)').length === 50, '首屏数量错误');
  assert($('[data-turn-metric]').dataset.turnMetric === '475', '统计编号偏移');
  assert(chat.innerText.includes('对话 999'), '缺失最新一轮');
  $('#btn-open-settings').click();
  await until(() => !$('#stream-first-event').disabled, '超时设置未加载');
  assert($('#stream-first-event').value === '180' && $('#stream-idle').value === '300', '默认超时错误');
  $('#stream-first-event').value = '29'; $('#stream-timeout-save').click();
  assert($('#stream-timeout-status').textContent.includes('整数'), '无效秒数未提示');
  $('#stream-first-event').value = '240'; $('#stream-idle').value = '360'; $('#stream-timeout-save').click();
  await until(() => window.timeoutSettings?.firstEventSec === 240 && !$('#stream-timeout-save').disabled, '超时未保存');
  window.failTimeoutSave = true; $('#stream-timeout-defaults').click();
  await until(() => $('#stream-timeout-status').textContent.includes('失败'), '保存失败未提示');
  window.failTimeoutSave = false; $('#stream-timeout-defaults').click();
  await until(() => window.timeoutSettings?.firstEventSec === 180 && !$('#stream-timeout-save').disabled, '恢复默认失败');
  $('#btn-close-settings').click();
  recover();
  await frame();
  {
    const input = $('#input');
    const saved = window.piAgent.listIntegrations;
    window.piAgent.listIntegrations = async () => ({
      skills: [{id:'animation', name:'animation-vocabulary', enabled:true}],
      mcpServers: [{id:'maps', name:'maps-service', enabled:true}]
    });
    const type = async text => {
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles:true }));
      await frame();
    };
    try {
      await type('帮我制作 animation');
      assert($('#autocomplete-dropdown').classList.contains('hidden'), '输入技能名时弹出推荐');
      await type('maps');
      assert($('#autocomplete-dropdown .ac-item.mcp') && !$('#autocomplete-dropdown').classList.contains('hidden'), 'MCP 补全丢失');
      await type('animation');
      assert($('#autocomplete-dropdown').classList.contains('hidden'), '旧补全未关闭');
    } finally {
      window.piAgent.listIntegrations = saved;
      await type('');
    }
  }
  const event = (type, data = {}) => callbacks.onEvent({ type, taskId: 'a', ...data });
  const delta = (text) => event('message_update', { assistantMessageEvent: { type: 'text_delta', delta: text } });
  const select = (title) => [...document.querySelectorAll('#sidenav .tp-item')]
    .find((item) => item.querySelector('.tp-name').textContent === title).click();
  callbacks.onState({taskId:'a',availableThinkingLevels:['low','high'],thinkingLevel:'high'});
  $('#context-compression').click();
  $('#current-model-btn').click();
  assert($('#prism-context-popover').classList.contains('hidden') && $('#effort-quick-popover').classList.contains('open'), '模型弹窗未收起上下文');
  $('#context-compression').click();
  assert(!$('#prism-context-popover').classList.contains('hidden') && !$('#effort-quick-popover').classList.contains('open'), '上下文未收起模型弹窗');
  $('#context-compression').click();
  event('agent_start');
  assert(!$('#turn-actions'), '旧任务操作栏仍然存在');
  assert(['#send-options', '#send-options-menu', '#steer-turn', '#abort-turn', '#pause-turn', '#stop-turn'].every(selector => !$(selector)), '旧控制或重复停止按钮仍然存在');
  const queueInput = $('#input');
  const clipGap = () => $('.composer-box').getBoundingClientRect().top - chat.getBoundingClientRect().bottom;
  const normalGap = clipGap();
  const checkClip = () => {
    assert(Math.abs(clipGap() - normalGap) < 1, '计划或队列上移了对话裁切线');
    assert(parseFloat(getComputedStyle(chat).paddingBottom) >= 40, '末条消息未预留卡片空间');
  };
  const queueText = (value) => { queueInput.value = value; queueInput.dispatchEvent(new Event('input', { bubbles: true })); };
  $('#during-run-mode [value=queue]').click();
  $('#btn-attachment').click();
  const files = () => document.querySelectorAll('#attachment-list .attachment-card').length;
  await until(() => files() === 2,'运行中未添加附件');
  queueText('附件测试');
  $('#btn-send').click();
  checkClip();
  $('#composer-sheets').classList.add('queue-has-plan');
  checkClip();
  $('#composer-sheets').classList.remove('queue-has-plan');
  assert($('#message-queue .message-queue-summary').textContent === '附件测试' && !$('#message-queue img'), '缩略队列暴露附件');
  queueText('草稿');
  $('#message-queue [data-action=edit]').click();
  assert(queueInput.value === '附件测试\n草稿' && files() === 2,'编辑未恢复附件与草稿');
  $('#btn-send').click();
  $('#message-queue [data-action=delete]').click();
  queueText('第一条');
  $('#btn-send').click();
  await until(() => $('#message-queue').innerText.includes('第一条'), '点击未加入消息队列');
  queueText('第二条');
  queueInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await until(() => $('#message-queue').innerText.includes('待发送 2'), 'Enter 未加入消息队列');
  assert(!window.lastControl, '排队不应打断当前任务');
  queueText('保留草稿');
  const steerRows = text => [...chat.querySelectorAll('.msg-row.user')].filter(row => row.querySelector('.msg-inner')?.textContent.includes(text));
  window.rejectQueueSend=true;
  $('#message-queue [data-action=send-now]').click();
  await until(()=>window.lastControl && !$('#message-queue [data-action=send-now]').disabled,'失败后未恢复按钮');
  assert($('#message-queue').innerText.includes('待发送 2'),'失败丢失队列');
  assert(steerRows('第一条').length === 0, '失败后未移除临时气泡');
  window.rejectQueueSend=false;
  $('#message-queue [data-action=send-now]').click();
  await until(()=>$('#message-queue').innerText.includes('待发送 1'),'立即发送未出队');
  assert(window.lastControl.action==='steer' && window.lastControl.text==='第一条' &&
    queueInput.value==='保留草稿' && $('#message-queue').innerText.includes('第二条'),'立即发送影响其他消息');
  assert(steerRows('第一条').length === 1 && steerRows('第一条')[0].querySelector('.steer-status')?.textContent === '等待当前步骤完成', '立即发送未显示等待气泡');
  event('message_start', { message: { role: 'user', content: [{type:'text', text:'第一条'}] } });
  assert(steerRows('第一条').length === 1 && !steerRows('第一条')[0].querySelector('.steer-status'), '延后回传重复气泡或未清除等待状态');
  event('message_start', { message: { role: 'assistant' } });
  delta('队列追加后的回复');
  await until(() => chat.innerText.includes('队列追加后的回复'), '追加后回复未显示');
  assert(steerRows('第一条')[0].compareDocumentPosition([...chat.querySelectorAll('.msg-row')].find(row => row.textContent.includes('队列追加后的回复'))) & Node.DOCUMENT_POSITION_FOLLOWING, '追加后回复未显示在气泡下方');
  window.lastControl=null;
  queueText('第一条');
  $('#btn-send').click();
  $('#message-queue [data-action=toggle]').click();
  $('#message-queue [data-action=first]').click();
  $('#message-queue [data-action=toggle]').click();
  $('#message-queue [data-action=toggle]').click();
  $('#message-queue .message-queue-item [data-action=move]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert($('#message-queue .message-queue-item-text').textContent === '第二条', '队列排序失败');
  $('#message-queue .message-queue-item [data-action=edit]').click();
  assert(queueInput.value.includes('第二条') && !$('#message-queue').innerText.includes('第二条'), '编辑未回填并出队');
  queueText('已编辑');
  $('#btn-send').click();
  $('#message-queue [data-action=toggle]').click();
  assert($('#message-queue').innerText.includes('已编辑'), '编辑后未重新排队');
  $('#message-queue .message-queue-item [data-action=delete]').click();
  $('#message-queue [data-action=delete]').click();
  assert($('#message-queue').hidden, '删除队列失败');
  $('#composer-sheets').classList.add('queue-has-plan');
  checkClip();
  $('#composer-sheets').classList.remove('queue-has-plan');
  assert(Math.abs(clipGap() - normalGap) < 1, '收起后对话裁切线偏移');
  $('#during-run-mode [value=direct]').click();
  queueText('直接发送');
  $('#btn-send').click();
  await until(() => window.lastControl?.action === 'steer', '直接发送未 steer');
  assert(window.lastControl.id === 'a' && window.lastControl.text === '直接发送', '直接发送内容或任务错误');
  assert(steerRows('直接发送').length === 1 && steerRows('直接发送')[0].querySelector('.steer-status'), '直接发送未立即显示等待气泡');
  event('message_start', { message: { role: 'user', content: '直接发送' } });
  assert(steerRows('直接发送').length === 1 && !steerRows('直接发送')[0].querySelector('.steer-status'), '直接发送回传后重复或仍在等待');
  await until(() => queueInput.value === '', '直接发送未完成');
  $('#during-run-mode [value=queue]').click();
  queueText('剩余队列');
  $('#btn-send').click();
  await until(() => $('#message-queue').innerText.includes('剩余队列'), '剩余队列未创建');
  $('#btn-send').click();
  await until(() => window.aborts?.length === 1 && !$('#btn-send').classList.contains('is-stopping'), '空输入停止未调用 abort');
  assert(window.aborts[0] === 'a' && $('#message-queue').innerText.includes('剩余队列'), '空输入停止任务或队列错误');
  callbacks.onState({taskId:'a',busy:true});
  event('agent_start');
  queueText('保留测试');
  assert(!$('#btn-send').classList.contains('is-stopping'), '运行中输入文字后未切换为发送按钮');
  assert(document.querySelectorAll('.composer-actions .send-btn').length === 1, '运行中输入文字后出现多个发送/停止按钮');
  queueText('');
  assert($('#btn-send').classList.contains('is-stopping'), '清空文字后未切回停止按钮');
  $('#btn-send').click();
  await until(() => window.aborts?.length === 2 && !$('#btn-send').classList.contains('is-stopping'), '切回停止后未调用 abort');
  assert(window.aborts[1] === 'a' && queueInput.value === '' && $('#message-queue').innerText.includes('剩余队列'), '停止任务丢失队列');
  queueText('');
  $('#message-queue [data-action=delete]').click();
  callbacks.onState({taskId:'a',busy:true});
  event('agent_start');
  callbacks.onToolApprovalRequested({independentBot:true, taskId:'bot:b', approvalId:'x', toolName:'write', args:{path:'demo.js'}});
  await until(() => $('#ui-confirm-desc').textContent.includes('demo.js'),'缺少独立审批');
  $('#ui-confirm-cancel').click();
  await until(() => window.lastDecision?.[0] === 'x','审批没有返回');
  assert(!window.lastDecision[1] && window.lastDecision[2] === 'bot:b','拒绝发给了其他会话');
  event('message_start', { message: { role: 'assistant' } });
  const prefix = '开头\n```js\nconsole.log(1)\n```\n```mermaid\ngraph LR\nA-->B\n```\n';
  for (const chunk of [prefix.slice(0, 4), prefix.slice(4, 17), prefix.slice(17)]) {
    delta(chunk);
    await frame();
  }
  event('desktop_run_stage', {stage:'waiting_slow', phase:'idle', elapsedSec:42, timeoutSec:300});
  assert($('.stream-wait-notice')?.textContent.includes('42 秒') && $('.stream-wait-notice').textContent.includes('300 秒'), '流式静默提示错误');
  assert(!$('.stream-wait-notice').textContent.includes('重试'), '等待提示错误承诺重试');
  assert(chat.innerText.includes('console.log(1)'), '等待提示覆盖了已有内容');
  event('desktop_run_stage', {stage:'stream_resumed'});
  assert(!$('.stream-wait-notice'), '恢复后等待提示未清除');
  event('desktop_run_stage', {stage:'stream_timeout'});
  assert($('.stream-wait-notice') && !$('.stream-wait-notice').textContent.includes('重试'), '超时提示错误承诺重试');
  event('desktop_run_stage', {stage:'stream_resumed'});
  const code = $('.code-block');
  const diagram = $('.mermaid-diagram');
  assert(code && diagram && code.querySelector('code').textContent === 'console.log(1)', '闭合代码或图表缺失');
  const text = '苹果Pi '.repeat(10000);
  for (const c of text.slice(0, 25000)) delta(c);
  select('b');
  await until(() => !$('.load-earlier') && !$('#btn-attachment')?.disabled, '未能切换到 b');
  delta(text.slice(25000));
  select('a');
  await until(() => $('.load-earlier'), '未能恢复 a');
  await frame();
  assert($('.code-block') === code && $('.mermaid-diagram') === diagram, '切换重建了闭合节点');
  chat.scrollTop = 0;
  await frame();
  const anchor = $('.load-earlier').nextElementSibling;
  const top = anchor.getBoundingClientRect().top;
  $('.load-earlier').click();
  await frame();
  assert(chat.innerText.includes('对话 900'), '翻页未追加更早的消息');
  assert(Math.abs(anchor.getBoundingClientRect().top - top) < 2, '历史锚点漂移');
  const imageRow = [...chat.querySelectorAll('.msg-row.user')].find(row => row.textContent.includes('对话 900'));
  const imageButton = imageRow?.querySelector('.message-attachment.has-image');
  assert(imageButton && !imageRow.querySelector('.message-attachment-name') && imageRow.querySelector('.bubble')?.textContent === '对话 900', '历史图片或正文显示错误');
  imageButton.scrollIntoView();
  await until(() => imageButton.querySelector('img').naturalWidth > 0, '历史图片缩略图未加载');
  const openImage = async () => {
    await until(() => $('.attachment-viewer[open] img')?.src === window.originalImage, '未打开原图');
    $('.attachment-viewer button').click();
    await until(() => !$('.attachment-viewer'), '图片预览未关闭');
  };
  imageButton.click();
  await openImage();
  const menuAction = label => {
    $('#input').focus({preventScroll:true});
    imageButton.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, clientX:100, clientY:100 }));
    const action = [...document.querySelectorAll('.chat-image-menu [role=menuitem]')].find(item => item.textContent === label);
    assert(action, `缺少图片操作 ${label}`);
    action.click();
  };
  menuAction('打开');
  await openImage();
  menuAction('复制');
  await until(() => window.copiedImage === window.originalImage, '复制未使用原图');
  menuAction('下载');
  await until(() => window.savedImage === window.originalImage, '下载未使用原图');
  assert(window.imageRequests.every(request => request.taskId === 'a' && request.sessionFile === 'a' && request.id === 'history-image'), '历史图片请求定位错误');
  const scroll = chat.scrollTop;
  delta('尾');
  event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: prefix + text + '尾' }] } });
  event('agent_end');
  callbacks.onState({ taskId: 'a', busy: false });
  assert(chat.scrollTop === scroll, '上翻历史时被强制拉到底部');
  assert(chat.querySelector('.msg-row:last-child .ai-text-segment:last-child')?.textContent === '\n' + text + '尾', '流式正文丢失或重复');
  assert($('.code-block') === code && $('.mermaid-diagram') === diagram, '结束时重建了闭合节点');
  await until(() => diagram.querySelector('svg'), '图表未成功加载');
  const input = $('#input');
  input.value = '排队测试';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  $('#btn-send').click();
  await until(() => !$('#task-queue').hidden, '队列提示未出现');
  assert(window.scope.queueIfBusy && $('#task-queue').innerText.includes('等待项目写入'), '队列原因错误');
  assert($('#sidenav .is-queued .tp-time').textContent === '等待项目写入', '侧栏状态错误');
  $('#cancel-queue').click();
  await until(() => input.value === '排队测试' && $('#task-queue').hidden, '取消后草稿未恢复');
  callbacks.onState({ taskId: 'a', errorMessage: '429', recoveryHint: '请稍后继续' });
  callbacks.onError({ taskId: 'a', message: '429' });
  const errors = [...chat.querySelectorAll('.error-bar')];
  assert(errors.length === 2 && errors[0].textContent.includes('模拟追加失败') &&
    errors[1].textContent.includes('请稍后继续'), '失败建议重复或丢失');
  const submit = text => { queueText(text); $('#btn-send').click(); };
  const start = () => {
    callbacks.onState({taskId:'a',busy:true});
    event('agent_start');
    event('message_start', {message:{role:'user'}});
  };
  const finish = (status = 'completed') => {
    event('agent_end');
    event('desktop_run_stage', {stage:'complete',status});
    callbacks.onState({taskId:'a',busy:false});
  };
  window.sent = [];
  submit('当前请求');
  start();
  submit('先排入');
  $('#message-queue [data-action=hold]').click();
  assert($('#message-queue [data-action=resume]') && $('#btn-send.is-stopping'), '暂停队列影响当前任务');
  $('#message-queue [data-action=resume]').click();
  assert($('#message-queue [data-action=hold]'),'运行中未能恢复队列');
  assert(!$('#message-queue [data-action=toggle]'), '单条不应展开');
  $('#btn-attachment').click();
  await until(() => files() === 2,'自动出队测试缺少附件');
  submit('拖至队首');
  submit('第三条');
  $('.message-queue-header').click();
  const rows = document.querySelectorAll('.message-queue-item');
  const dataTransfer = new DataTransfer();
  rows[1].querySelector('[data-action=move]').dispatchEvent(new DragEvent('dragstart',{dataTransfer}));
  rows[0].dispatchEvent(new DragEvent('drop',{dataTransfer}));
  assert($('.message-queue-item-text').textContent.startsWith('拖至队首'), '拖拽顺序错误');
  event('agent_end',{willRetry:true});
  await frame();
  assert(window.sent.length === 1, '重试时提前出队');
  start();
  finish();
  await until(() => window.sent.length === 2, '成功后未自动出队');
  assert(window.sentFiles.join(',') === 'C:/demo/示例.png,C:/demo/资料.pdf', '自动出队时丢失附件');
  assert(window.sent[1][1] === '拖至队首' && !$('.queue-flight') && document.querySelectorAll('.message-queue-item').length === 2,'展开出队异常');
  start();
  $('.message-queue-header').click();
  $('#message-queue [data-action=edit]').click();
  assert(input.value.includes('先排入'), '编辑未回填草稿');
  finish();
  await frame();
  assert(window.sent.length === 2,'编辑时不应抢发');
  queueText('改后发送');
  $('#btn-send').click();
  await until(() => window.sent.length === 3, '编辑后未恢复');
  assert(window.sent[2][1] === '改后发送', '未发送修改后的内容');
  start();
  finish('failed');
  await frame();
  assert(window.sent.length === 3 && $('#message-queue [data-action=resume]'), '失败后未暂停');
  $('#message-queue [data-action=resume]').click();
  start();
  submit('后台继续');
  select('b');
  await until(() => !$('.load-earlier') && !$('#btn-attachment').disabled, '切换失败');
  queueText('保留另一对话的草稿');
  finish();
  await until(() => window.sent.length === 5, '未在后台推进');
  assert(window.sent[4].join('/') === 'a/后台继续' && input.value === '保留另一对话的草稿' && $('#message-queue').hidden, '跨会话误发送或草稿丢失');
  select('a');
  await until(() => chat.innerText.includes('后台继续'), '后台气泡丢失');
  start();
  submit('停止后保留');
  $('#btn-send').click();
  await until(() => $('#message-queue [data-action=resume]'), '停止后未暂停');
  assert(window.sent.length === 5, '停止后仍出队');
  $('#message-queue [data-action=delete]').click();
  $('#tool-display [value=compact]').click();
  assert(localStorage.getItem('pi_tool_display') === 'compact', '外观选择未持久化');
  callbacks.onUpdateDownloaded({ version: '3.0' });
  assert($('#btn-update-download').textContent === '重启安装', '未显示安装按钮');
  $('#btn-update-download').click();
  await until(() => $('#update-status').textContent.includes('仍有任务'), '安装错误未反馈');
  $('.tp-project-header').dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
  assert($('#project-context-menu').contains(document.activeElement), '键盘菜单焦点丢失');
  $('[data-project-context-action=memory]').click();
  await until(() => $('#notes-text:enabled'), '项目记忆未打开');
  const escape = () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true,
  }));
  $('#notes-text').value = '编辑中的约定';
  escape();
  assert($('.notes-confirm[open] [value=cancel]') === document.activeElement, '放弃确认应默认继续编辑');
  escape();
  await until(() => !$('.notes-confirm'), '放弃确认未退出');
  assert($('.project-notes[open]') && $('#notes-text').value === '编辑中的约定', '取消放弃后草稿丢失');
  $('#notes-text').value = '';
  $('.project-notes form').requestSubmit();
  assert($('.notes-confirm[open] h3')?.textContent.includes('删除'), '清空记忆未二次确认');
  $('.notes-confirm [value=cancel]').click();
  await until(() => !$('.notes-confirm'), '删除确认未退出');
  $('.project-notes').close();
  await until(() => !$('.project-notes'), '项目记忆未退出');
  document.documentElement.dataset.motion = 'off';
  $('#btn-execution-mode').click();
  assert($('#execution-mode-menu').getAnimations().length === 0, '关闭动效后仍有菜单动画');
  escape();
  assert($('#execution-mode-menu').getAttribute('aria-hidden') === 'true', 'Esc 未关闭权限菜单');
  $('#btn-composer-plus').click();
  $('#btn-mcp-menu').click();
  $('#btn-composer-plus').click();
  $('#btn-skill-menu').click();
  await frame();
  assert(!$('#mcp-menu-popover.open') && $('#skill-menu-popover.open'), '异步刷新重新打开了上一个菜单');
  escape();
  assert(document.activeElement === $('#btn-composer-plus'), '菜单关闭后焦点未回到可见的更多操作按钮');
  return { messages: chat.querySelectorAll('.msg-row').length, chars: text.length, viewport: innerWidth };
}

async function verifyToolDetails() {
  const chat = document.querySelector('#chat');
  const emit = (type, data) => window.mock.callbacks.onEvent({ type, taskId: 'a', ...data });
  const start = (toolCallId, toolName) => emit('tool_execution_start', { toolCallId, toolName, args: { path: 'demo.txt' } });
  const check = (current) => {
    const open = chat.querySelectorAll('.tool-card.expanded, .thinking.expanded');
    const pressed = chat.querySelectorAll(':is(.tool-head, .thinking-head)[aria-expanded=true]');
    if (open.length !== Number(!!current) || pressed.length !== open.length ||
        (current && (open[0] !== current || !current.contains(pressed[0])))) throw Error('操作详情展开状态不一致');
  };
  start('first', 'inspect');
  start('second', 'screenshot');
  start('third', 'read');
  const first = chat.querySelector('[data-tool-id=first]');
  const second = chat.querySelector('[data-tool-id=second]');
  const batch = chat.querySelector('.tool-read-batch');
  const toggle = card => card.querySelector('.tool-head').click();
  toggle(first);
  emit('message_end', { message: { role: 'toolResult', toolCallId: 'first', toolName: 'inspect',
    content: [{ type: 'text', text: '示例输出\n'.repeat(100) }] } });
  check(first);
  first.querySelector('.tool-output').click();
  check(first);
  toggle(second);
  check(second);
  toggle(batch);
  check(batch);
  toggle(batch);
  check(null);
  await Promise.allSettled([first, second, batch].flatMap(card =>
    card.querySelector('.tool-body').getAnimations().map(animation => animation.finished)));
  if ([first, second, batch].some(card => card.querySelector('.tool-body').offsetHeight > 0)) {
    throw Error('快速切换后仍有详情残留');
  }
}

async function verifySendFlight() {
  const $ = selector => document.querySelector(selector);
  const check = (value, label) => { if (!value) throw Error(label); };
  const wait = async fn => {
    for (let i=0;i<200;i++) {
      if (fn()) return;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    throw Error('Timed out: ' + fn.toString());
  };
  await wait(()=>$('.load-earlier') && !$('#input').disabled);
  window.mock.recover();
  const input = $('#input'), chat = $('#chat'), root = document.documentElement;
  const type = text => {
    input.value = text;
    input.dispatchEvent(new Event('input',{bubbles:true}));
  };
  const select = name => [...document.querySelectorAll('.tp-name')].find(el=>el.textContent===name).click();
  const submit = async (text, key=false) => {
    type(text);
    await wait(()=>!$('#btn-send').disabled);
    const count = window.sent?.length || 0;
    if (key) input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    else $('#btn-send').click();
    check(window.sent?.length === count+1 && window.sent.at(-1)[1] === text, 'prompt delayed or duplicated');
    check(input.value === '', 'draft not cleared');
  };
  root.dataset.motion='standard';
  root.dataset.motionSpeed='0.5';
  type('就绪检查');
  await wait(()=>!$('#btn-send').disabled);
  type('');
  const originalPrompt = window.piAgent.prompt;
  window.piAgent.prompt = async (text, files, scope) => {
    if (scope.taskId !== 'b') return originalPrompt(text, files, scope);
    (window.sent ??= []).push([scope.taskId, text]);
    return {ok:true};
  };
  select('b');
  await wait(()=>!$('.load-earlier') && !input.disabled && $('.tp-item.active .tp-name')?.textContent==='b');
  await wait(()=>$('#chat-loading-bar').classList.contains('hidden'));
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  const text = '把今天的想法整理成一份小结。';
  const source = input.getBoundingClientRect();
  await submit(text);
  const flight = $('.send-flight'), bubble = $('#chat .msg-row.user .bubble');
  check(flight?.inert && flight.textContent === text && bubble.textContent === text, 'missing first flight');
  check(Math.abs(flight.getBoundingClientRect().left-source.left)<22 && Math.abs(flight.getBoundingClientRect().top-source.top)<22,'wrong origin');
  check(getComputedStyle(bubble).opacity === '0', 'duplicate bubble');
  window.sendFrames = flight.getAnimations({subtree:true});
  for (const animation of window.sendFrames) animation.pause();
  let last, mid = false, overshoot = 0;
  while (flight.isConnected) {
    last = flight.getBoundingClientRect();
    overshoot = Math.max(overshoot, bubble.getBoundingClientRect().top - last.top);
    if (last.top < source.top-45 && last.top > bubble.getBoundingClientRect().top+40) mid=true;
    await new Promise(resolve=>requestAnimationFrame(resolve));
  }
  const end = bubble.getBoundingClientRect();
  check(overshoot > 3 && overshoot <= 9.5, 'expected bounded spring overshoot, got '+overshoot);
  check(mid && Math.abs(last.left-end.left)<4 && Math.abs(last.top-end.top)<4,'flight missed landing '+JSON.stringify({source,last,end,mid,connected:bubble.isConnected,sent:window.sent}));
  check(getComputedStyle(bubble).opacity==='1' && chat.querySelectorAll('.msg-row.user').length===1,'message not restored');
  select('a');
  await wait(()=>$('.load-earlier') && !input.disabled);
  await wait(()=>$('#chat-loading-bar').classList.contains('hidden'));
  await submit('第一行\n第二行，测试跟随滚动。',true);
  check($('.send-flight') && $('.send-landing'),'Enter did not animate');
  chat.scrollTop -= 50;
  await wait(()=>!$('.send-flight'));
  check(!$('.send-landing'),'scroll cleanup');
  const stop = async () => {
    $('#cancel-queue').click();
    await wait(()=>$('#task-queue').hidden && !$('#btn-send').classList.contains('is-stopping'));
  };
  await stop();
  root.dataset.motion='off';
  await submit('关闭动画');
  check(!$('.send-flight') && !$('.send-landing'),'motion off');
  await stop();
  root.dataset.motion='standard';
  window.readyForReduced = true;
  await wait(()=>matchMedia('(prefers-reduced-motion: reduce)').matches);
  await submit('系统减少动态效果');
  check(!$('.send-flight') && !$('.send-landing'),'system reduced motion');
  await stop();
  window.reducedDone = true;
  await wait(()=>!matchMedia('(prefers-reduced-motion: reduce)').matches);
  await submit('多行输入，保留换行与内容。\n'.repeat(13).trim());
  check($('.send-flight'),'multiline flight');
  select('b');
  await wait(()=>!$('.send-flight') && !$('.load-earlier'));
  check(!$('.send-landing'),'task change cleanup');
  return 'Click, first message, Enter, scrolling, disabled motion, multiline and task change passed';
}

async function verifyRecovery() {
  const $ = s=>document.querySelector(s);
  const check=(ok,reason)=>{ if (!ok) throw Error(reason); };
  async function wait(fn,label) {
    for(let n=0;n<200;n++){ if(fn())return;await new Promise(r=>setTimeout(r,35)); }
    throw Error(label);
  }
  await wait(()=>$('.tp-item.active') && window.mock && $('#input') && !$('#input').disabled,'workspace ready');
  window.mock.recover();
  window.piAgent.createSession=async({taskId})=>({ok:true,sessionFile:taskId,resumable:taskId==='b'});
  window.piAgent.recoverTurn=async(id)=>{(window.resumes??=[]).push(id);return {ok:true};};
  window.piAgent.getChangeReview=async()=>({root:'C:/demo',isGitRepository:false});
  window.piAgent.getTurnReview=async()=>({
    timeline:[{label:'写入文件',detail:'report.md',status:'成功',time:Date.now()}],
    snapshots:[{id:'1',path:'report.md',status:'已修改',verification:'已回读',createdAt:Date.now(),canRestore:true}],
    artifacts:[{id:'1',path:'report.md'}]
  });
  window.piAgent.previewArtifact=async()=>({kind:'text',data:'# 本周项目摘要\n\n已完成 5 项任务，项目文件已核对。\n\n标签示例 <img> 按纯文本展示。'});
  const name=()=>[...document.querySelectorAll('.tp-name')].find(n=>n.textContent==='b');
  const mouse=(el,kind,detail)=>el.dispatchEvent(new MouseEvent(kind,{bubbles:true,detail}));
  mouse(name(),'mousedown',1); name().click();
  await wait(()=>$('#btn-send.is-resuming:not(:disabled)'), 'right arrow missing');
  mouse(name(),'mousedown',2); mouse(name(),'dblclick',2);
  check(!$('.tp-name-input'),'unselected task renamed');
  mouse(name(),'mousedown',1);name().click();mouse(name(),'mousedown',2);mouse(name(),'dblclick',2);
  await wait(()=>$('.tp-name-input')===document.activeElement,'selected rename failed');
  $('.tp-name-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  $('#btn-change-review').click();
  await wait(()=>$('#turn-review-history summary'),'review not populated');
  document.querySelectorAll('#turn-review-history details').forEach(d=>d.open=true);
  check($('#turn-review-history').innerText.includes('report.md'),'missing snapshots');
  await new Promise(r=>setTimeout(r,450));
  check(getComputedStyle($('#btn-send svg')).transform!=='none','arrow not rotated');
  check($('#turn-review-history').clientHeight>0,'invisible review');
}

async function verifyUpdates() {
  const $ = q => document.querySelector(q);
  const check = (ok, label) => {if (!ok) throw Error(label);};
  const tick = () => new Promise(resolve => setTimeout(resolve,120));
  const {callbacks} = window.mock;
  const state = {enabled:true,currentVersion:'1.1.1',latestVersion:'1.2.0',releaseNotes:'新功能\n<img src=x>',releaseDate:'2026-12-21'};
  window.piAgent.getUpdateStatus = async () => state;
  let downloads = 0;
  window.piAgent.downloadUpdate = async () => { downloads++; callbacks.onUpdateDownloadProgress({percent:52}); };
  callbacks.onUpdateAvailable({...state,version:state.latestVersion});
  await tick();
  const badge = $('#update-banner');
  const a = badge.getBoundingClientRect(), b = $('#btn-open-settings').getBoundingClientRect();
  console.log('settings/update',b.x,b.width,a.x,a.width,a.y,b.y);
  check(a.width && a.left>=b.right-1 && a.right<=$('#sidenav').getBoundingClientRect().right+1 && Math.abs(a.y-b.y)<6,'badge overflow');
  badge.click();
  await tick();
  check($('[data-pane="updates"]').offsetWidth && $('#update-release-notes').textContent===state.releaseNotes && !$('#update-release-notes img'),'release page');
  check($('#update-current').textContent==='v1.1.1' && $('#update-latest').textContent==='v1.2.0','version mismatch');
  check(downloads===0,'automatic download');
  $('#btn-update-download').click();
  await tick();
  check(downloads===1 && $('#update-progress-bar').value===52,'download progress');
  callbacks.onUpdateError({message:'签名无效'});
  check($('#btn-update-download').offsetWidth && !$('#btn-update-download').disabled && $('#update-status').textContent.includes('签名无效'),'retry unavailable');
  $('#btn-update-download').click();
  callbacks.onUpdateDownloaded({version:'1.2.0'});
  callbacks.onUpdateInstallDeferred({version:'1.2.0',installOnQuit:true});
  check(downloads===2 && $('#btn-update-download').textContent==='重启安装' && $('#update-status').textContent.includes('退出'),'deferred');
  $('#btn-update-download').click();
  await tick();
  check($('#update-status').textContent.includes('仍有任务'),'busy');
  return true;
}

async function verifySidebar(win, wc) {
  const run = code => wc.executeJavaScript(code);
  const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
  const check = (value,label) => { if (!value) throw Error(label); };
  const mouse = (type,x,clickCount=1) => wc.debugger.sendCommand('Input.dispatchMouseEvent',
    {type,x,y:190,button:'left',buttons:type==='mouseReleased'?0:1,clickCount});
  const sizes = async () => {
    await wc.capturePage(undefined,{stayHidden:true,stayAwake:true});
    await wait(450);
    const result=await run(`(()=>{
      document.querySelectorAll("#app,#sidenav,#workspace,#change-review-panel").forEach(el=>el.getAnimations().forEach(a=>a.finish()));
      const b=q=>document.querySelector(q).getBoundingClientRect();
      return [b('#sidenav').width,b('#workspace').left,b('#workspace').width,b('#sidenav-resizer').width];
    })()`);
    console.log('nav, chat x, chat width, handle',result);
    check(Math.abs(result[0]-result[1])<1 && result[2]>=359,'chat overlap');
    return result;
  };
  win.setContentSize(1220,760);
  await wc.capturePage(undefined,{stayHidden:true,stayAwake:true});
  await wait(750);
  const drag = async x => {
    const [width]=await sizes();
    check(await run(`document.elementFromPoint(${width},190)?.id==='sidenav-resizer' && getComputedStyle(document.querySelector('#sidenav-resizer')).cursor==='col-resize'`),'missing handle');
    await mouse('mousePressed',width);
    await mouse('mouseMoved',x);
    await mouse('mouseReleased',x);
    return (await sizes())[0];
  };
  check(await drag(345)===345,'drag right');
  check(await drag(50)===180,'lower bound');
  check(await drag(700)===480,'upper bound');
  await new Promise(resolve=>{wc.once('did-finish-load',resolve);wc.reload();});
  await wait(1200);
  check((await sizes())[0]===480,'reload');
  await run("document.querySelector('#btn-change-review').click();true");
  check((await sizes())[0]<480,'workbench clamp');
  win.setContentSize(970,760);
  check((await sizes())[3]===0,'workbench hides handle');
  await run("document.querySelector('#btn-close-change-review').click();true");
  check((await sizes())[0]===480,'restore width');
  win.setContentSize(640,760);
  check((await sizes())[0]===280,'small window clamp');
  win.setContentSize(970,760);
  check((await sizes())[0]===480,'grow window');
  await run("document.querySelector('#btn-toggle-sidenav').click();true");
  await wait(550);
  check((await sizes())[3]===0,'collapsed');
  await run("document.querySelector('#btn-toggle-sidenav').click();true");
  await wait(550);
  check((await sizes())[0]===480,'expanded');
  await mouse('mousePressed',480,2);
  await mouse('mouseReleased',480,2);
  check((await sizes())[0]===200,'reset');
  await run("document.querySelector('#sidenav-resizer').focus();true");
  await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  check((await sizes())[0]===208,'keyboard');
}

async function runWindow(app, BrowserWindow) {
  const win = new BrowserWindow({ show: false, width: 760, height: 760,
    webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  win.setOpacity(0);
  win.showInactive();
  const wc = win.webContents;
  const errors = [];
  wc.on('console-message', (details) => {
    if (details.level === 'error') errors.push(details.message);
  });
  try {
    // Attach to a live document before asking Chromium to run the fixture on navigation.
    await win.loadURL('about:blank');
    wc.debugger.attach();
    await wc.debugger.sendCommand('Page.enable');
    await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: `(${fixture})()` });
    if (process.env.APPLE_PI_UPDATE_UI === '1') {
      await win.loadFile(process.env.APPLE_PI_UPDATE_RENDERER || path.resolve(import.meta.dirname,'../renderer/index.html'));
      await wc.executeJavaScript("document.querySelector('#app').style.setProperty('--nav-width','180px')");
      await wc.capturePage(undefined,{stayHidden:true,stayAwake:true});
      await new Promise(resolve=>setTimeout(resolve,700));
      await wc.executeJavaScript('('+verifyUpdates.toString()+')()');
      if (process.env.APPLE_PI_UPDATE_SHOT) {
        await wc.executeJavaScript("document.querySelectorAll('#settings-overlay,#settings-overlay *').forEach(el=>el.getAnimations().forEach(a=>{if(Number.isFinite(a.effect.getTiming().iterations)) a.finish()}))");
        await wc.capturePage(undefined,{stayHidden:true,stayAwake:true});
        await new Promise(resolve=>setTimeout(resolve,400));
        const image=await wc.capturePage(undefined,{stayHidden:true,stayAwake:true});
        await fs.writeFile(process.env.APPLE_PI_UPDATE_SHOT,image.toPNG());
      }
      if (errors.length) throw Error(errors.join('\n'));
      app.exit(0);
      return;
    }
    if (process.env.APPLE_PI_SIDEBAR_UI === '1') {
      await win.loadFile(process.env.APPLE_PI_SIDEBAR_RENDERER || path.resolve(import.meta.dirname,'../renderer/index.html'));
      await verifySidebar(win,wc);
      if (errors.length) throw Error(errors.join('\n'));
      app.exit(0);
      return;
    }
    await win.loadFile(process.env.APPLE_PI_SEND_UI && process.env.APPLE_PI_SEND_RENDERER || path.resolve(import.meta.dirname, '../renderer/index.html'));
    if (process.env.APPLE_PI_SEND_UI) {
      const dir = process.env.APPLE_PI_SEND_UI;
      await fs.mkdir(dir,{recursive:true});
      await wc.capturePage(undefined,{stayHidden:true,stayAwake:true});
      const run = wc.executeJavaScript(`(${verifySendFlight})()`);
      const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
      const shots = async () => {
        for (let n=0;n<200;n++) {
          if (await wc.executeJavaScript("!!window.sendFrames")) break;
          await delay(25);
        }
        for (const [name,ms] of [['wrap',110],['travel',365],['spring',658],['arrive',937]]) {
          await wc.executeJavaScript(`window.sendFrames.forEach(a=>a.currentTime=${ms})`);
          await wc.executeJavaScript('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
          await wc.capturePage(undefined,{stayHidden:true,stayAwake:true});
          await delay(110);
          const image=await wc.capturePage(undefined,{stayHidden:true,stayAwake:true});
          await fs.writeFile(path.join(dir,name+'.png'),image.toPNG());
        }
        await wc.executeJavaScript('window.sendFrames.filter(a=>a.currentTime<a.effect.getComputedTiming().endTime).forEach(a=>a.play())');
        for (const [flag,value] of [['readyForReduced','reduce'],['reducedDone','no-preference']]) {
          for (let n=0;n<200;n++) {
            if (await wc.executeJavaScript('!!window.'+flag)) break;
            await delay(20);
          }
          await wc.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value}]});
        }
      };
      const [result] = await Promise.all([run,shots()]);
      console.log(result);
      if (errors.length) throw Error(errors.join('\n'));
      app.exit(0); return;
    }
    if (process.env.APPLE_PI_TURN_UI) {
      win.setContentSize(1320,860);
      await wc.executeJavaScript(`(${verifyRecovery})()`);
      const dir=process.env.APPLE_PI_TURN_UI;
      await fs.mkdir(dir,{recursive:true});
      await new Promise(r=>setTimeout(r,850));
      await wc.capturePage(undefined,{stayHidden:true});
      await new Promise(r=>setTimeout(r,300));
      await fs.writeFile(path.join(dir,'review.png'),(await wc.capturePage(undefined,{stayHidden:true})).toPNG());
      await wc.executeJavaScript(`document.querySelector('[data-review-view=preview]').click()`);
      await new Promise(r=>setTimeout(r,400));
      await fs.writeFile(path.join(dir,'preview.png'),(await wc.capturePage(undefined,{stayHidden:true})).toPNG());
      await wc.executeJavaScript(`(()=>{
        const content=document.querySelector('#turn-review-preview pre');
        if(!content?.innerText.includes('<img') || !content.clientHeight || content.querySelector('img'))throw Error('preview unsafe or invisible');
        const send=document.querySelector('#btn-send');
        send.click(); send.click();
        if(window.resumes?.join()!=='b'||window.sent?.length)throw Error('duplicate recovery');
      })()`);
      console.log('Recovery, rename, snapshots, timeline and preview passed'); app.exit(0); return;
    }
    await wc.capturePage(undefined, { stayHidden: true, stayAwake: true });
    const result = await wc.executeJavaScript(`(${verify})()`);
    await wc.executeJavaScript(`(${verifyToolDetails})()`);
    win.setContentSize(1210, 840);
    await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: `(${structuredFixture})()` });
    await win.loadFile(path.resolve(import.meta.dirname, '../renderer/index.html'));
    await wc.capturePage(undefined, { stayHidden: true, stayAwake: true });
    console.log(await wc.executeJavaScript(`(${checkHistory})()`));
    if (process.env.APPLE_PI_UI_SCREENSHOT) {
      const image = await wc.capturePage(undefined, { stayHidden: true, stayAwake: true });
      await fs.writeFile(process.env.APPLE_PI_UI_SCREENSHOT, image.toPNG());
    }
    win.setContentSize(610, 760);
    console.log(await wc.executeJavaScript(`(${checkNarrowReplies})()`));
    if (errors.length) throw new Error(errors.join('\n'));
    console.log(result);
    app.exit(0);
  } catch (error) {
    console.error(error, errors);
    app.exit(1);
  }
}

if (process.versions.electron) {
  process.on('uncaughtException', (e) => { console.error(e); process.exit(1); });
  const { app, BrowserWindow } = await import('electron');
  app.whenReady().then(() => runWindow(app, BrowserWindow)).catch((error) => {
    console.error(error);
    app.exit(1);
  });
} else {
  const { test } = await import('node:test');
  test('isolated Electron workspace smoke', { skip: process.env.APPLE_PI_UI_TEST !== '1' }, async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'apple-pi-ui-'));
    try {
      const binary = createRequire(import.meta.url)('electron');
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_TEST_CONTEXT;
      await fs.writeFile(path.join(temp, 'package.json'), JSON.stringify({ name: 'ui-smoke', main: 'index.cjs' }));
      await fs.writeFile(path.join(temp, 'index.cjs'), `import(${JSON.stringify(import.meta.url)}).catch(e=>{console.error(e);process.exit(1)})`);
      // Keep the transparent test window rendering on machines without an active GPU surface.
      const result = spawnSync(binary, [temp, '--disable-gpu', '--disable-backgrounding-occluded-windows', `--user-data-dir=${path.join(temp, 'profile')}`], {
        env, stdio: 'inherit', timeout: 150000, windowsHide: true,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Electron exited with ${result.status}`);
    } finally {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
