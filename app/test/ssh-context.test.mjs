import test from 'node:test';
import assert from 'node:assert/strict';
import { createSshContextPrompt } from '../main/ssh-tools.js';
import { removeLegacyStyle, cleanLegacyTurn } from '../main/reply-style.js';
import { installRequestContext } from '../main/request-context.js';
import { TaskIndexService } from '../main/task-index-service.js';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const servers = [{ id: 'one', name: 'server', host: 'example.test', port: 22, username: 'user', mode: 'key' }];
const connected = createSshContextPrompt({ ...servers[0], connected: true }, servers);
const saved = createSshContextPrompt({}, servers);

test('clean only complete generated suffixes, including before team and plan', () => {
  for (const block of [connected, saved]) {
    for (const rest of ['', '\n\n<team_collaboration_mode>team</team_collaboration_mode>', '\n\n<apple-pi-plan-required>plan</apple-pi-plan-required>']) {
      assert.equal(removeLegacyStyle(`请求\n\n${block}${rest}`), `请求${rest}`);
    }
    assert.equal(removeLegacyStyle(`示例\n\n${block}\n请解释`), `示例\n\n${block}\n请解释`);
    assert.equal(removeLegacyStyle(`示例\n\n${block.replace('不要', '请不要')}`), `示例\n\n${block.replace('不要', '请不要')}`);
    assert.equal(removeLegacyStyle(`示例\n\n${block.slice(0, -5)}`), `示例\n\n${block.slice(0, -5)}`);
  }
  const example = '请解释 <apple-pi-ssh-context>示例</apple-pi-ssh-context>';
  assert.equal(removeLegacyStyle(example), example);
  const assistant = { role: 'assistant', content: `引用\n\n${connected}` };
  assert.equal(cleanLegacyTurn(assistant), assistant);
});

test('earlier count-only template and multiline server names are hidden', () => {
  const old = '<apple-pi-ssh-context>\n本机已保存 1 台 SSH 服务器（当前未连接）。如用户要求操作远程服务器，请先调用 ssh_status 查看列表，再调用 ssh_connect 连接目标服务器。\n</apple-pi-ssh-context>';
  const multiline = { ...servers[0], name: '测试\n节点', connected: true };
  const list = [...servers, multiline];
  for (const block of [old, createSshContextPrompt({}, list), createSshContextPrompt(multiline, list)]) {
    assert.equal(removeLegacyStyle('你好\n\n' + block), '你好');
  }
});

test('model context gets current SSH state without changing stored turns or another runtime', async () => {
  const history = [{ role: 'user', content: `旧问题\n\n${saved}` }, { role: 'user', content: [{ type: 'text', text: '新问题' }] }];
  const before = structuredClone(history);
  const runtime = { sshContextPrompt: connected };
  const agent = {};
  installRequestContext(agent, runtime);
  const request = await agent.transformContext(history);
  assert.equal(request[0].content, '旧问题');
  assert.equal(request[1].content.at(-1).text, connected);
  assert.deepEqual(history, before);
  runtime.sshContextPrompt = '';
  assert.deepEqual((await agent.transformContext(history))[1], history[1]);
  const other = {};
  installRequestContext(other, {});
  assert.deepEqual((await other.transformContext(history))[1], history[1]);
});

test('recovered task title excludes SSH data without rewriting the session', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-ssh-title-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new TaskIndexService(root);
  await mkdir(service.sessionsRoot, { recursive: true });
  const file = path.join(service.sessionsRoot, 'history.jsonl');
  const original = [
    JSON.stringify({ type: 'session', cwd: root, timestamp: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ type: 'message', message: { role: 'user', content: `你好\n\n${saved}` } }),
  ].join('\n');
  await writeFile(file, original);
  await service.save({ tasks: [], projects: [] });
  const recovered = await service.recoverMissingSessions();
  assert.equal(recovered.index.tasks[0].title, '你好');
  assert.equal(await readFile(file, 'utf8'), original);
});
