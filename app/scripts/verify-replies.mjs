import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

// Synthetic conversation in verify-desktop's disposable userData directory.
const question = '能否测试一下智能体团队协作能力？';
const answer = [
  '**三位专家都返回了结果，协作流程正常。** 《查找排序详解》可以用于复习，转换脚本还需修正。',
  '',
  '## 三位专家的检查结果',
  '',
  '| 专家 | 主要发现 | 建议 |',
  '| --- | --- | --- |',
  '| **文档排版师** | 11 个代码块、公式和两张表格都在 | 删掉开头重复的两句说明 |',
  '| **代码审查官** | 脚本可能把代码里的 `# 注释` 当作标题 | 识别标题前先跳过代码块 |',
  '| **界面交互顾问** | 两种箭头的显示样式不一致 | 统一箭头和表格前的引导语 |',
  '',
  '## 建议先做两件事',
  '',
  '1. **修复脚本。** 用含注释的代码块做一次转换，确认目录中没有多出标题。',
  '2. **核对复习范围。** 原文没有覆盖基数排序，若考试要求这一项，需另行补充。',
].join('\n');

export async function prepareReply(profile, cwd) {
  const timestamp = new Date().toISOString();
  const now = Date.now();
  const sessionFile = path.join(profile, 'sessions', 'demo.jsonl');
  const entries = [
    { type: 'session', version: 3, id: 'demo', timestamp, cwd },
    { type: 'message', id: '00000001', parentId: null, timestamp,
      message: { role: 'user', content: question, timestamp: now } },
    { type: 'message', id: '00000002', parentId: '00000001', timestamp,
      message: { role: 'assistant', content: [{ type: 'text', text: answer }], stopReason: 'stop', timestamp: now } },
  ];
  await fs.mkdir(path.dirname(sessionFile));
  await fs.writeFile(sessionFile, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  await fs.writeFile(path.join(profile, 'task-index.json'), JSON.stringify({
    schemaVersion: 2, activeTaskId: 'review',
    projects: [{ id: 'demo', name: '复习资料', path: cwd, createdAt: now }],
    tasks: [{ id: 'review', projectId: 'demo', title: '团队协作测试', sessionFile, status: 'idle', createdAt: now, updatedAt: now }],
  }));
}

export async function verifyReply({ send, evaluate, until, screenshot }) {
  await send('Emulation.setDeviceMetricsOverride', { width: 1340, height: 880, deviceScaleFactor: 1, mobile: false });
  await until(() => evaluate(`!!document.querySelector('#chat .reply-prose table')`));
  // A history preview can paint before the live SDK session finishes opening.
  await until(() => evaluate("piAgent.getHistory('review').then(rows => rows.some(row => row.role === 'assistant')).catch(() => false)"));
  const result = await evaluate(`(async () => {
    await document.fonts.ready;
    const chat = document.querySelector('#chat');
    const prose = chat.querySelector('.reply-prose');
    const history = await piAgent.getHistory('review');
    return {
      headings: prose.querySelectorAll('h2').length,
      rows: prose.querySelectorAll('tbody tr').length,
      items: prose.querySelectorAll('ol li').length,
      bold: prose.querySelectorAll('strong').length,
      source: history.find(entry => entry.role === 'assistant')?.text,
      question: chat.querySelector('.msg-row.user .bubble').textContent,
      overflow: chat.scrollWidth > chat.clientWidth + 1,
    };
  })()`);
  assert.equal(result.source, answer);
  assert.equal(result.question, question);
  assert.equal(result.headings, 2);
  assert.equal(result.rows, 3);
  assert.equal(result.items, 2);
  assert.ok(result.bold >= 3 && !result.overflow);
  await evaluate("document.querySelector('#btn-open-settings').click(); document.querySelector('[data-tab=general]').click(); true");
  const widths = [];
  for (const value of ['narrow', 'wide', 'full']) {
    const bounds = await evaluate(`(() => {
      document.querySelector('#chat-width button[value=${value}]').click();
      const prose = document.querySelector('#chat .reply-prose').getBoundingClientRect();
      const composer = document.querySelector('#workspace > .composer .composer-box').getBoundingClientRect();
      return { left: Math.abs(prose.left - composer.left), right: Math.abs(prose.right - composer.right), width: prose.width };
    })()`);
    assert.ok(bounds.left <= 1 && bounds.right <= 1, `${value}: ${JSON.stringify(bounds)}`);
    widths.push(bounds.width);
  }
  assert.ok(widths[0] < widths[1] && widths[1] < widths[2], JSON.stringify(widths));
  const radii = await evaluate(`(() => {
    const selectors = ['.settings-modal', '#workspace > .composer .composer-box', '#chat .msg-row.user .bubble'];
    const read = () => selectors.map(s => getComputedStyle(document.querySelector(s)).borderTopLeftRadius);
    const initial = read();
    document.querySelector('#toggle-global-radius').click();
    const slider = document.querySelector('#global-radius');
    slider.value = '30'; slider.dispatchEvent(new Event('input', {bubbles:true}));
    const enabled = read();
    document.querySelector('#toggle-global-radius').click();
    const restored = read();
    document.querySelector('#toggle-global-radius').click();
    slider.value = '12'; slider.dispatchEvent(new Event('input', {bubbles:true}));
    document.querySelector('#toggle-global-radius').click();
    document.querySelector('#chat-width button[value=wide]').click();
    document.querySelector('#btn-close-settings').click();
    return {initial, enabled, restored};
  })()`);
  assert.deepEqual(radii.enabled, ['30px', '30px', '30px']);
  assert.deepEqual(radii.restored, radii.initial);
  console.log('PASS: chat widths align and increase; unified radius applies and restores', widths, radii);
  await screenshot('structured-reply');
  const clip = await evaluate(`(() => {
    const prose = document.querySelector('#chat .reply-prose').getBoundingClientRect();
    const top = document.querySelector('#chat .msg-row.user .bubble').getBoundingClientRect().top;
    return {x: prose.x - 16, y: top - 12, width: prose.width + 32, height: prose.bottom - top + 28, scale: 2};
  })()`);
  await screenshot('structured-detail', clip);
  for (const [palette, canvas, bubble] of [
    ['obsidian', 'rgb(33, 33, 33)', 'rgb(50, 50, 50)'],
    ['crystal', 'rgb(255, 255, 255)', 'rgb(243, 243, 243)'],
  ]) {
    await evaluate(`(() => {
      const choose = name => document.querySelector('[data-prism-value="' + name + '"]').click();
      choose('solid');
      choose('${palette}');
      document.querySelector('#input').focus();
    })()`);
    await until(() => evaluate(`getComputedStyle(document.querySelector('#workspace')).backgroundColor === '${canvas}'`));
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.msg-row.user .bubble')).backgroundColor"), bubble);
    await evaluate("new Promise(resolve => setTimeout(() => resolve(true), 450))");
    await screenshot('solid-' + palette);
  }
  await evaluate("document.querySelector('[data-prism-value=dynamic]').click()");
  console.log('PASS: reopened SDK session, intact Markdown, user text, headings, expert table and next steps');
}
