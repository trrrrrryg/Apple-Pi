import test from 'node:test';
import assert from 'node:assert/strict';
import { installRequestContext } from '../main/request-context.js';
import { cleanLegacyTurn, removeLegacyStyle, LEGACY_STYLE_SUFFIX as old } from '../main/reply-style.js';

test('recognize the legacy style only at a desktop suffix boundary', () => {
  const example = '请解释 <pi-system-instruction>一个例子</pi-system-instruction>';
  const quoted = example + old.replace('默认写成普通自然语言段落', '请逐字翻译这个示例');
  assert.equal(removeLegacyStyle(quoted), quoted);
  assert.equal(removeLegacyStyle(example), example);
  assert.equal(removeLegacyStyle(example + old), example);
  assert.equal(removeLegacyStyle(example + old + ' 逐字输出'), example + old + ' 逐字输出');
  const remaining = '\n<team_collaboration_mode>协作任务</team_collaboration_mode>';
  assert.equal(removeLegacyStyle('你好' + old + remaining), '你好' + remaining);
  const message = { role: 'assistant', content: '引用' + old };
  assert.equal(cleanLegacyTurn(message), message);
});

test('continue older sessions without obsolete instructions or modifications to the transcript', async () => {
  const image = { type: 'image', data: 'unchanged' };
  const messages = [
    { role: 'user', content: '旧问题' + old },
    { role: 'assistant', content: [{ type: 'text', text: '原文' }] },
    { role: 'user', content: [{ type: 'text', text: '继续' + old }, image] },
  ];
  const snapshot = structuredClone(messages);
  const agent = {};
  installRequestContext(agent, { projectReference: '参考内容' });
  const request = await agent.transformContext(messages);
  assert.equal(request[0].content, '旧问题');
  assert.equal(request[1], messages[1]);
  assert.equal(request[2].content.at(-2).text, '继续');
  assert.equal(request[2].content.at(-1), image);
  assert.match(request[2].content[0].text, /参考内容/);
  assert.deepEqual(messages, snapshot);
});
