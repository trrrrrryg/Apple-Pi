import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { ProjectMemory } from '../main/project-memory.js';
import { localIpc, registerWorkspaceIpc } from '../main/workspace-ipc.js';
import { getChangeReview, revertChangeFile, acceptChangeFile, undoRevert } from '../main/change-review-service.js';
import policy from '../main/update-policy.cjs';

async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apple-pi-local-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('project notes isolate projects, serialize edits, persist, disable and delete', async t => {
  const root = await temporary(t);
  const a = path.join(root, '甲');
  const b = path.join(root, '乙');
  await Promise.all([fs.mkdir(a), fs.mkdir(b)]);
  const notes = new ProjectMemory(root);
  const record = { ...await notes.load(a), text: '使用中文' };
  await assert.rejects(notes.save(b, record), /已变化/);
  await assert.rejects(notes.save(a, { ...record, text: 'a'.repeat(4001) }), /4000/);
  const saved = notes.save(a, record);
  await assert.rejects(notes.save(a, record), /已变化/);
  assert.equal(await new ProjectMemory(root).forPrompt(a), record.text);
  assert.equal(await notes.forPrompt(b), '');
  const off = await notes.save(a, { ...await saved, enabled: false });
  assert.equal(await notes.forPrompt(a), '');
  await notes.save(a, { ...off, text: '' });
  assert.deepEqual(await fs.readdir(notes.folder), []);
  assert.deepEqual(await fs.readdir(a), []);
});

test('IPC limits desktop operations to the main local frame and current project', () => {
  const entry = path.resolve('renderer/index.html');
  const frame = { url: pathToFileURL(entry).href };
  const sender = { mainFrame: frame };
  const handlers = new Map();
  const bridge = localIpc({ handle: (name, action) => handlers.set(name, action) }, () => sender, entry);
  bridge.handle('ok', () => 123);
  const event = { sender, senderFrame: frame };
  assert.equal(handlers.get('ok')(event), 123);
  assert.throws(() => handlers.get('ok')({ ...event, senderFrame: { ...frame } }), /主窗口/);
  assert.throws(() => handlers.get('ok')({ ...event, sender: { mainFrame: frame } }), /主窗口/);
  registerWorkspaceIpc(bridge, { getActiveRuntime: () => ({ cwd: path.resolve('one') }) });
  assert.throws(() => handlers.get('changes:getReview')(event, { cwd: path.resolve('two') }), /项目/);
  frame.url = 'https://example.invalid';
  assert.throws(() => handlers.get('ok')(event), /主窗口/);
});

test('release requires both a trusted publisher and an HTTPS directory', () => {
  assert.equal(policy.releaseConfig({}, {}).publish, null);
  const env = { APPLE_PI_UPDATE_URL: 'https://example.org/feed', APPLE_PI_PUBLISHER: 'Test Org' };
  const release = policy.releaseConfig({}, env);
  assert.equal(release.publish.url, 'https://example.org/feed/');
  assert.equal(release.win.signtoolOptions.publisherName, 'Test Org');
  assert.equal(release.forceCodeSigning, true);
  for (const url of ['http://example.org', 'file:///test', 'https://a:b@example.org', 'https://example.org/?key=a']) {
    assert.throws(() => policy.releaseConfig({}, { ...env, APPLE_PI_UPDATE_URL: url }));
  }
  assert.throws(() => policy.releaseConfig({}, { APPLE_PI_UPDATE_URL: env.APPLE_PI_UPDATE_URL }));
});

test('Git review handles Unicode, staged edits, stale diffs, untracked files and undo', async t => {
  const dir = await temporary(t);
  // Use a local read-only object reference to an existing HEAD. No commits or remote access.
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git('init', '--quiet');
  const readSource = (...args) => execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
  const objects = readSource('rev-parse', '--path-format=absolute', '--git-path', 'objects');
  await fs.writeFile(path.join(dir, '.git/objects/info/alternates'), objects.replaceAll('\\', '/') + '\n');
  git('update-ref', 'HEAD', readSource('rev-parse', 'HEAD'));
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.sparseCheckout', 'true');
  await fs.writeFile(path.join(dir, '.git/info/sparse-checkout'), '/only-test-*\n');
  git('read-tree', '-mu', 'HEAD');
  const name = 'only-test-中文 [1] 文本.txt';
  const file = path.join(dir, name);
  const find = async () => (await getChangeReview(dir)).files.find(item => item.path === name);
  await fs.writeFile(file, 'original\n');
  const untracked = await find();
  assert.equal(untracked.canRevert, false);
  await assert.rejects(revertChangeFile(dir, name, untracked.revision));
  await acceptChangeFile(dir, name, untracked.revision);
  await fs.writeFile(file, 'edited\n');
  const initial = await find();
  assert.equal(initial.canRevert, true);
  await fs.writeFile(file, 'manual\n');
  await assert.rejects(revertChangeFile(dir, name, initial.revision), /刷新/);
  await assert.rejects(acceptChangeFile(dir, name, initial.revision), /刷新/);
  assert.equal(await fs.readFile(file, 'utf8'), 'manual\n');
  const result = await revertChangeFile(dir, name, (await find()).revision);
  assert.equal(await fs.readFile(file, 'utf8'), 'original\n');
  assert.equal(git('show', ':' + name), 'original\n');
  await undoRevert(dir, result.id);
  assert.equal(await fs.readFile(file, 'utf8'), 'manual\n');
  const second = await revertChangeFile(dir, name, (await find()).revision);
  await fs.writeFile(file, 'new edit\n');
  await assert.rejects(undoRevert(dir, second.id), /刷新/);
  assert.equal(await fs.readFile(file, 'utf8'), 'new edit\n');
});

test('Git review keeps status order and limit with concurrent inspection', async t => {
  const dir = await temporary(t);
  execFileSync('git', ['init', '--quiet'], { cwd: dir, windowsHide: true });
  await Promise.all(Array.from({ length: 205 }, (_, i) =>
    fs.writeFile(path.join(dir, `file-${String(i).padStart(3, '0')}.txt`), String(i))));
  const review = await getChangeReview(dir, 'task');
  assert.equal(review.total, 205);
  assert.equal(review.files.length, 200);
  assert.deepEqual(review.files.map(item => item.path),
    Array.from({ length: 200 }, (_, i) => `file-${String(i).padStart(3, '0')}.txt`));
});
