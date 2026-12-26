// Invoked by the opt-in Electron smoke test with its existing isolated profile.
export function structuredFixture() {
  const now = Date.now();
  const titles = ['三位专家的上线建议', '灰度发布方案', '整理回归测试清单', '检查任务恢复逻辑'];
  const tasks = titles.map((title, i) => ({
    id: 'task' + i, sessionFile: 'history' + i, title, projectId: 'demo', status: 'idle',
    updatedAt: now - i * i * 300_000,
  }));
  const projects = [{ id: 'demo', name: '苹果 Pi 桌面端', path: 'C:/example/apple-pi' }];
  const report = [
    '三位专家都建议**先小范围试用**。优先解决断网后重复提交的问题，验证通过后再逐步扩大范围。',
    '', '## 三位专家的判断', '',
    '| 专家 | 主要发现 | 建议 |',
    '| --- | --- | --- |',
    '| **产品体验** | 请求超时后，用户不知道任务是否已提交 | 显示任务状态和上次提交时间 |',
    '| **工程实现** | 断网重试可能重复创建同一任务 | 复用原任务编号，先查询再重试 |',
    '| **质量保障** | 现有用例只覆盖正常提交 | 增加断网、重启和重复点击用例 |',
    '', '## 建议按这个顺序推进', '',
    '1. **先修复重复提交。** 使用同一个 `taskId` 重试，并核对服务端记录。',
    '2. **再验证恢复流程。** 在提交前后分别断网，确认恢复后只保留一条任务。',
    '3. **最后扩大试用。** 先让一个小组使用，确认任务记录一致后再全量开放。',
    '', '> 如果同一任务出现两条记录，暂停扩大试用，保留日志并核对任务编号。',
  ].join('\n');
  const extra = [
    '### 验收材料', '', '- `src/app.js`', '- [查看文档](https://example.org/docs?a=1&b=2)',
    '- [代码说明](docs/guide.md)', '- [说明文档](scripts/sample.bat)', '- https://example.org。查看下一节。', '', '| 名称 | 格式 | 原因 | 负责人 | 备注 |',
    '| --- | --- | --- | --- | --- |', '| A\\|B | `x` | 输入 | 工程 | ' + 'path/'.repeat(100) + ' |',
    '', '5. 一', '9. 二', '', '<img src=x onerror="window.unsafe=true">', '',
    '<script>window.unsafe = true</script>', '', '[无效](javascript:alert(1)) ![图片](https://example.org/a.jpg)',
  ].join('\n');
  const bot = { identifier: 'demo-bot', meta: { title: '评审助手' }, piConfig: {} };
  const user = '请汇总三位专家的意见，告诉我能不能上线，以及接下来先做什么。';
  const getHistory = async (id) => ({ messages: id === 'task0'
    ? [{ role: 'user', text: user }, { role: 'assistant', text: report, stopReason: 'stop', usage: { input: 2048, output: 438 } }]
    : [{ role: 'user', text: '**原始用户输入**' }, { role: 'assistant', text: '普通回复\n保留换行。' },
      { role: 'assistant', text: extra }], hasMore: false, omittedTurns: 0 });
  localStorage.setItem('pi_browser_open_location', 'external');
  Object.assign(window.piAgent, {
    getHistory,
    loadTaskIndex: async () => ({ tasks, projects, activeTaskId: 'task0' }),
    getState: async () => ({ taskId: 'task0', modelRef: 'deepseek/DeepSeek-V4-Pro', model: { name: 'DeepSeek V4 Pro' },
      contextUsage: { tokens: 2486, contextWindow: 128000, percent: 2 } }),
    openProjectFile: async (ref) => { window.mock.file = ref; },
    openExternalUrl: async (url) => { window.mock.url = url; },
    resolveProjectFilePath: async (ref) => ({ ok: true, path: ref, name: ref.split('/').pop(), ext: ref.split('.').pop() }),
    listBots: async () => ({ bots: [bot] }),
    getBotChatHistory: async () => [{ role: 'user', text: '**原始输入**' }, { role: 'assistant', text: report + '\n\n`README.md`', steps: [{ name: '检查清单' }] }],
  });
  Object.assign(window.mock, { report, extra });
}

export async function checkHistory() {
  const until = async (condition, label) => {
    for (let i = 0; i < 240; i++) {
      if (condition()) return;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    throw new Error(label);
  };
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  const $ = (selector) => document.querySelector(selector);
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  Object.assign(window.mock, { assert, until, $, frame });
  await until(() => $('#chat .reply-prose h2'), '主聊天历史未排版');
  const root = $('#chat .reply-prose');
  assert(root.querySelectorAll('table th[scope=col]').length === 3, '表头不完整');
  assert(root.querySelectorAll('table tbody tr').length === 3, '缺少专家行');
  assert(root.querySelectorAll('h2').length === 2 && root.querySelectorAll('ol li').length === 3, '缺少标题或序号');
  assert(root.querySelector('strong') && root.querySelector('blockquote') && root.querySelector('code'), '强调、引用或行内代码丢失');
  await document.fonts.ready;
  await until(() => $('#tasks-panel.settled'), '未等待到侧栏展开');
  assert(parseFloat(getComputedStyle(root.querySelector('blockquote')).marginTop) >= 12, '引用间距过小');
  assert(parseFloat(getComputedStyle(root.querySelector('h2')).fontSize) > parseFloat(getComputedStyle(root).fontSize), '标题层级不清晰');
  const { createProseRenderer } = await import('./reply-prose.js');
  const sample = document.createElement('div');
  const dense = '需要先确认任务执行情况，再检查网络连接，最后判断是否有必要重试。'.repeat(8);
  createProseRenderer({})(sample, dense);
  assert(sample.querySelectorAll('.reply-passage').length > 1 && sample.textContent === dense, '长中文段落未分组或原文发生变化');
  assert(getComputedStyle($('#menu-tasks .label')).userSelect === 'none', '侧栏按钮标签可选中');
  await frame();
  await frame();
  return { proseHeight: root.offsetHeight, chatHeight: $('#chat').clientHeight, contentHeight: $('#chat').scrollHeight };
}

export async function checkNarrowReplies() {
  const { callbacks, $, assert, until, frame, report, extra } = window.mock;
  const chat = $('#chat');
  const history = $('#chat .reply-prose').textContent;
  const event = (type, data = {}) => callbacks.onEvent({ type, taskId: 'task0', ...data });
  const delta = (text) => event('message_update', { assistantMessageEvent: { type: 'text_delta', delta: text } });
  event('agent_start');
  event('message_start', { message: { role: 'assistant' } });
  const first = report.indexOf('## 建议');
  delta(report.slice(0, first));
  await frame();
  const live = chat.lastElementChild;
  assert(live.querySelector('table') && live.querySelector('strong'), '完整段落在流式阶段没有格式化');
  for (let i = first; i < report.length; i += 23) {
    delta(report.slice(i, i + 23));
    await frame();
  }
  event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: report }] } });
  event('agent_end');
  callbacks.onState({ taskId: 'task0', busy: false });
  assert(live.querySelector('.reply-prose').textContent === history, '主聊天流式与历史结果不一致');
  [...document.querySelectorAll('#sidenav .tp-item')].find((item) => item.textContent.includes('灰度发布')).click();
  await until(() => $('#chat .reply-prose h3'), '第二个任务未恢复');
  assert($('#chat .bubble').textContent === '**原始用户输入**', '用户输入被格式化');
  assert($('#chat .reply-plain').textContent === '普通回复\n保留换行。', '普通回复被改写');
  assert($('#chat td').textContent === 'A|B', '表格转义竖线丢失');
  assert($('#chat li[value="9"]') && $('#chat ul li'), '列表编号丢失');
  assert(!window.unsafe && !$('#chat .reply-prose :is(script,img,iframe,a)') && chat.innerText.includes('<img'), 'HTML 未以字面量显示');
  assert(chat.querySelectorAll('.url-link').length === 2, '不安全链接被激活');
  assert([...chat.querySelectorAll('.url-link')].at(-1).textContent === 'https://example.org' && chat.innerText.includes('。查看下一节。'), '中文句号误入网址');
  const script = $('[data-file-ref="scripts/sample.bat"]');
  assert(script.textContent.includes('sample.bat') && script.title.includes('文件夹中显示'), '链接未标明真实脚本目标');
  $('#chat .url-link').click();
  $('#chat [data-file-ref="docs/guide.md"]').click();
  await frame();
  assert(window.mock.file === 'docs/guide.md' && window.mock.url === 'https://example.org/docs?a=1&b=2', '链接分派错误');
  assert($('#chat .deliverables-tray') && $('#chat code .file-link'), '项目文件或托盘未保留');
  const table = $('#chat .reply-table');
  table.focus();
  assert(document.activeElement === table && table.scrollWidth > table.clientWidth && chat.scrollWidth <= chat.clientWidth, '窄屏表格滚动或焦点错误');
  $('#menu-bot').click();
  const bot = $('#bot-chat-messages');
  await until(() => bot.querySelector('table') && bot.clientWidth, 'Bot 历史未排版');
  assert(!bot.querySelector('.file-link') && bot.innerText.includes('README.md'), '旧 Bot 回复错误关联当前项目');
  assert(bot.querySelector('.bubble').textContent === '**原始输入**' && bot.querySelector('.bot-steps-summary').textContent.includes('检查清单'), 'Bot 历史的原文或步骤丢失');
  const input = $('#bot-chat-input');
  const send = $('#btn-bot-send');
  const assertButton = running => {
    const arrow = send.querySelector('.send-arrow');
    const stop = send.querySelector('.send-stop');
    assert(arrow && stop && !!arrow.offsetWidth === !running && !!stop.offsetWidth === running, 'Bot 发送和停止图标未互斥');
    assert(send.getAttribute('aria-label') === (running ? '停止生成' : '发送'), 'Bot 发送按钮状态错误');
  };
  assert(!$('.workspace-top-actions').offsetHeight, 'Bot 页面有多余的顶部工具栏');
  assert(getComputedStyle(input).fontFamily === getComputedStyle($('#input')).fontFamily, 'Bot 输入框字体未跟随主对话');
  assertButton(false);
  input.value = '开始复查';
  input.dispatchEvent(new Event('input'));
  send.click();
  assertButton(true);
  const emit = (type, data) => callbacks.onBotEvent({ type, botId: 'demo-bot', ...data });
  emit('start', { cwd: 'D:/project B' });
  emit('tool_start', { toolName: '复查' });
  emit('tool_end', { toolName: '复查' });
  const code = 'const x = "<img>";\n'.repeat(1000);
  const md = report + '\n\n```js\n' + code + '```\n\n```mermaid\ngraph LR\nA-->B\n```\n\n';
  emit('delta', { delta: md });
  await frame();
  const row = bot.lastElementChild;
  const block = row.querySelector('.code-block');
  const diagram = row.querySelector('.mermaid-diagram');
  assert(row.querySelector('table') && block?.querySelector('code').textContent === code.trimEnd() && block.querySelector('.code-copy-button'), 'Bot 流式表格或长代码块缺失');
  emit('delta', { delta: extra });
  emit('done', { text: md + extra, meta: '完成' });
  assertButton(false);
  await until(() => diagram?.querySelector('svg'), 'Bot 图表未加载');
  assert(row.isConnected && row.querySelector('.code-block') === block && row.querySelector('.mermaid-diagram') === diagram, 'Bot 终态重建了闭合节点');
  assert(row.querySelector('[data-file-ref="D:/project B/docs/guide.md"]'), 'Bot 文件目录与当前项目混淆');
  const selection = window.getSelection();
  selection.selectAllChildren(row);
  const selected = selection.toString();
  selection.removeAllRanges();
  assert(selected.includes('查看文档') && selected.includes('docs/guide.md') && selected.includes('const x ='), '正文链接或代码无法选中');
  assert(!/复制代码|复制图片|保存图片/.test(selected), '跨图表选择混入操作文字');
  let copied;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { copied = text; } } });
  try {
    block.querySelector('.code-copy-button').click();
    assert(copied === code.trimEnd(), '复制代码改变了原文');
  } finally { delete navigator.clipboard; }
  assert(row.querySelector('.bot-steps-summary').textContent.includes('复查') && row.querySelector('h3'), 'Bot 即时步骤或后续内容丢失');
  assert(!window.unsafe && !row.querySelector('.reply-prose :is(img,script)'), 'Bot HTML 未隔离');
  return { viewport: innerWidth, codeLines: 1000, botTables: row.querySelectorAll('table').length };
}
