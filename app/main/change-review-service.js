import { serialWrite } from "./write-lane.js";
import { createTwoFilesPatch } from "diff";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { promisify } from "node:util";
import path from "node:path";
import os from "node:os";

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  try {
    const { stdout, stderr } = await execFileAsync("git", ['--literal-pathspecs', ...args], {
      cwd,
      windowsHide: true,
      maxBuffer: 6 * 1024 * 1024,
    });
    return { stdout, stderr };
  } catch (error) {
    const message = String(error?.stderr || error?.message || "Git operation failed").trim();
    throw new Error(message);
  }
}

async function repoRoot(cwd) {
  const { stdout } = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return fs.realpath(stdout.trimEnd());
}

export function createTaskWorktree(cwd) {
  return exclusive(cwd, async root => {
    const head = await headId(root);
    if (!head) throw new Error("项目还没有提交，无法建立独立工作区");
    const id = randomUUID().slice(0,12);
    const base = path.join(os.homedir(), ".codex", "worktrees", "pi-" + id);
    const target = path.join(base, path.basename(root));
    const branch = "codex/pi-" + id;
    await git(root, ["worktree","add","-b",branch,target,head]);
    return { path:target, branch };
  });
}

function validatePath(root, filePath) {
  const absolute = path.resolve(root, filePath);
  const relative = path.relative(root, absolute);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('文件不在当前 Git 项目内');
  return relative.split(path.sep).join('/');
}

const changes = new Map();
const checkpoints = new Map();
const hash = data => createHash('sha256').update(data).digest('hex');
const stale = '文件、暂存区或项目已变化，请刷新改动审查后再试';
const maxBytes = 2 * 1024 * 1024;

async function headId(root) {
  const { stdout } = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => ({ stdout: '' }));
  return stdout.trim();
}

async function statusFiles(root, file) {
  const { stdout } = await git(root, ['status', '--porcelain=v1', '-z', '-uall', ...(file ? ['--', file] : [])]);
  const records = stdout.split('\0');
  const files = [];
  for (let i = 0; i < records.length && records[i]; i++) {
    const status = records[i].slice(0, 2);
    const name = records[i].slice(3);
    if (/[RC]/.test(status)) i++;
    files.push({ status, path: validatePath(root, name) });
  }
  return files;
}

async function snapshot(root, file, head, status) {
  const absolute = path.join(root, file);
  const stat = await fs.lstat(absolute).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!stat?.isFile() || stat.size > maxBytes || await fs.realpath(absolute) !== absolute) return null;
  const content = await fs.readFile(absolute);
  if (content.includes(0) || !Buffer.from(content.toString('utf8')).equals(content)) return null;
  const { stdout: index } = await git(root, ['ls-files', '--stage', '-z', '--', file]);
  if (index && !/^100(644|755) /.test(index)) return null;
  return { revision: hash(JSON.stringify([root, file, head, status, index, stat.mode, hash(content)])), content };
}

async function inspectFile(root, head, { path: file, status }) {
  const item = { path: file, status, isUntracked: status === '??', canRevert: false, canAccept: false, diff: '', stagedDiff: '' };
  if (![' M', 'MM', 'AM', 'M ', 'A ', '??', ' D', 'D '].includes(status)) return { ...item, reason: '重命名、冲突或特殊文件请在 Git 中处理' };
  const snapshotBefore = await snapshot(root, file, head, status);
  if (!snapshotBefore) return { ...item, reason: '已删除、二进制、大文件或链接，请在 Git 中处理' };
  const options = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
  if (!item.isUntracked && status[0] !== ' ') item.stagedDiff = (await git(root, [...options, '--cached', '--', file])).stdout;
  if (status[1] === 'M') item.diff = (await git(root, [...options, '--', file])).stdout;
  if (item.isUntracked) item.diff = snapshotBefore.content.toString();
  item.revision = hash(JSON.stringify([snapshotBefore.revision, item.stagedDiff, item.diff]));
  item.snapshotRevision = snapshotBefore.revision;
  item.canAccept = item.isUntracked || (status[1] === 'M' && /^@@ /m.test(item.diff));
  item.canRevert = Boolean(head && status[1] === 'M' && /^@@ /m.test(item.diff) && !/^old mode /m.test(item.diff));
  return item;
}

export async function getChangeReview(cwd, taskId) {
  let root;
  try {
    root = await repoRoot(cwd);
  } catch {
    return {
      isGitRepository: false,
      root: path.resolve(cwd),
      files: [],
    };
  }
  const [entries, head] = await Promise.all([statusFiles(root), headId(root)]);
  const files = [];
  let size = 0;
  for (let offset = 0; offset < Math.min(entries.length, 200) && size <= 8 * 1024 * 1024; offset += 4) {
    const batch = entries.slice(offset, Math.min(offset + 4, 200));
    const inspected = await Promise.all(batch.map(entry => inspectFile(root, head, entry)
      .catch(() => ({ ...entry, reason: '读取失败，请刷新或在 Git 中检查' }))));
    for (const item of inspected) {
      if (size > 8 * 1024 * 1024) break;
      files.push(item);
      size += (item.diff?.length || 0) + (item.stagedDiff?.length || 0);
    }
  }
  const undo = [...checkpoints].filter(([, value]) => value.root === root).map(([id, value]) => ({ id, path: value.path }));
  return { isGitRepository: true, root, files, total: entries.length, undo,
    edits: [...edits.values()].filter(p => p.root === root && p.taskId === taskId)
      .map(({ id, file, runId, patch, startedAt }) => ({ id, file, runId, patch, startedAt })).reverse() };
}

function exclusive(cwd, callback) {
  return serialWrite(() => mutate(cwd, callback));
}

async function mutate(cwd, callback) {
  const root = await repoRoot(cwd);
  if (changes.has(root)) throw new Error('正在处理此项目的变更，请稍后重试');
  changes.set(root, true);
  try { return await callback(root); } finally { changes.delete(root); }
}

async function reviewed(root, file, revision) {
  if (!revision || file !== validatePath(root, file)) throw new Error(stale);
  const [entry] = await statusFiles(root, file);
  if (entry?.path !== file) throw new Error(stale);
  const item = await inspectFile(root, await headId(root), entry);
  if (item.revision !== revision || (await snapshot(root, file, await headId(root), entry.status))?.revision !== item.snapshotRevision) {
    throw new Error(stale);
  }
  return item;
}

export function acceptChangeFile(cwd, file, revision) {
  return exclusive(cwd, async root => {
    const item = await reviewed(root, file, revision);
    if (!item.canAccept) throw new Error('仅可暂存已审阅的文本文件');
    await applyPatch(root, item.isUntracked ? newFilePatch(file, item.diff) : item.diff, false, true);
    return { ok: true };
  });
}

function newFilePatch(file, text) {
  const a = JSON.stringify('a/' + file);
  const b = JSON.stringify('b/' + file);
  const header = `diff --git ${a} ${b}\nnew file mode 100644\n`;
  if (!text) return header;
  const lines = text.split('\n');
  const terminated = text.endsWith('\n');
  if (terminated) lines.pop();
  return `${header}--- /dev/null\n+++ ${b}\n@@ -0,0 +1,${lines.length} @@\n+${lines.join('\n+')}\n` +
    (terminated ? '' : '\\ No newline at end of file\n');
}

// Apply only the reviewed patch. Staging never re-reads a possibly newer worktree version.
function applyPatch(root, patch, reverse, cached = false) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['apply', '--whitespace=nowarn', ...(cached ? ['--cached'] : []), ...(reverse ? ['--reverse'] : []), '-'], {
      cwd: root, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(stale)));
    child.stdin.end(patch);
  });
}

export function revertChangeFile(cwd, file, revision) {
  return exclusive(cwd, async root => {
    const item = await reviewed(root, file, revision);
    if (!item.canRevert) throw new Error('仅可回退已审阅的未暂存文本改动');
    await applyPatch(root, item.diff, true);
    const [entry] = await statusFiles(root, file);
    const after = await snapshot(root, file, await headId(root), entry?.status ?? '');
    if (!after) throw new Error('已回退，但文件状态已变化，请在 Git 中检查');
    const id = randomUUID();
    checkpoints.set(id, { root, path: file, patch: item.diff, revision: after.revision });
    if (checkpoints.size > 10) checkpoints.delete(checkpoints.keys().next().value);
    return { ok: true, id };
  });
}

export function undoRevert(cwd, id) {
  return exclusive(cwd, async root => {
    const point = checkpoints.get(id);
    if (!point || point.root !== root) throw new Error(stale);
    const [entry] = await statusFiles(root, point.path);
    const current = await snapshot(root, point.path, await headId(root), entry?.status ?? '');
    if (current?.revision !== point.revision) throw new Error(stale);
    await applyPatch(root, point.patch, false);
    checkpoints.delete(id);
    return { ok: true };
  });
}

// Only SDK text edits with a known pre-image are attributed to a task.
// Never infer ownership from an entire dirty working tree.
const edits = new Map();

export async function beginToolEdit(runtime, name) {
  const root = await repoRoot(runtime.cwd);
  const file = validatePath(root, path.resolve(runtime.cwd, name));
  if (file.split("/").some(part => part.toLowerCase() === ".git")) return null;
  const head = await headId(root);
  const before = await snapshot(root, file, head, '');
  if (!before) {
    const target = path.join(root,file);
    if (await fs.lstat(target).catch(err => { if (err.code !== "ENOENT") throw err; })) return null;
    if (await fs.realpath(path.dirname(target)) !== path.dirname(target)) return null;
    if ((await git(root, ["ls-files","--stage","-z","--",file])).stdout) return null;
  }
  return { root, file, head, before: before ?? { absent:true, content:Buffer.alloc(0) }, taskId: runtime.taskId,
    runId: runtime.runTiming.id, startedAt: runtime.runTiming.startedAt };
}

function makePatch(file, before, after) {
  const a = JSON.stringify("a/" + file), b = JSON.stringify("b/" + file);
  const diff = createTwoFilesPatch(a, b, before, after, '', '', { timeout: 150, maxEditLength: 6000 });
  if (!diff || !/^@@ /m.test(diff)) return null;
  return 'diff --git ' + a + ' ' + b + '\n' + diff.slice(diff.indexOf('--- '));
}

export async function finishToolEdit(point) {
  const { root, file, head, before, runId } = point;
  const after = await snapshot(root, file, head, '');
  if (!after || before.revision === after.revision) return;
  const last = [...edits.values()].reverse().find(e => e.root === root && e.file === file);
  const merge = last?.runId === runId && last.revision === before.revision;
  if (merge) point.before = last.before;
  if (point.before.absent && (await statusFiles(root,file))[0]?.status !== "??") return;
  const patch = point.before.absent ? newFilePatch(file, after.content.toString()) :
    makePatch(file, point.before.content.toString(), after.content.toString());
  if (merge) edits.delete(last.id);
  if (!patch) return;
  const id = randomUUID();
  edits.set(id, { ...point, id, patch, revision: after.revision });
  let bytes = 0;
  for (const e of [...edits.values()].reverse()) {
    bytes += e.before.content.length + Buffer.byteLength(e.patch);
    if (bytes > 24 * 1024 * 1024 || edits.size > 80 && e === edits.values().next().value) edits.delete(e.id);
  }
}

function oneHunk(diff, index, reverse) {
  const [header, ...parts] = diff.split(/(?=^@@ )/m);
  if (!Number.isSafeInteger(index) || !parts[index] || /^old mode /m.test(header)) throw new Error(stale);
  // Other hunks are absent from the target. Anchor both ranges at the
  // corresponding pre-image line, accounting for zero-length ranges.
  const body = parts[index].replace(/^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)? @@/, (_, a, ac='', b, bc='') => {
    const base = reverse ? Number(b) + (bc === ',0') : Number(a) + (ac === ',0');
    return '@@ -' + (base - (ac === ',0')) + ac + ' +' + (base - (bc === ',0')) + bc + ' @@';
  });
  return header.replace(/^index .*\n/m, '') + body;
}

export function revertToolEdit(cwd, taskId, id, index = null) {
  return exclusive(cwd, async root => {
    const e = edits.get(id);
    if (!e || e.root !== root || e.taskId !== taskId || await headId(root) !== e.head) throw new Error(stale);
    const current = await snapshot(root, e.file, e.head, '');
    if (current?.revision !== e.revision) throw new Error(stale);
    if (e.before.absent && (index != null || (await statusFiles(root,e.file))[0]?.status !== "??")) throw new Error(stale);
    await applyPatch(root, index == null ? e.patch : oneHunk(e.patch, index, true), true);
    edits.delete(id);
    if (index != null) await finishToolEdit(e);
    return { ok: true };
  });
}

export function reviewHunk(cwd, file, revision, index, action) {
  return exclusive(cwd, async root => {
    const item = await reviewed(root, file, revision);
    const reverse = action === 'revert';
    if (item.isUntracked || !(reverse ? item.canRevert : action === 'stage' && item.canAccept)) throw new Error(stale);
    const patch = oneHunk(item.diff, index, reverse);
    await applyPatch(root, patch, reverse, !reverse);
    if (reverse) {
      const [entry] = await statusFiles(root, file);
      const after = await snapshot(root, file, await headId(root), entry?.status ?? '');
      if (after) {
        checkpoints.set(randomUUID(), { root, path: file, patch, revision: after.revision });
        if (checkpoints.size > 10) checkpoints.delete(checkpoints.keys().next().value);
      }
    }
    return { ok: true };
  });
}
