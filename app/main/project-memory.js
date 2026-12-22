import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const limit = 4000;

function validate({ text, enabled }) {
  if (typeof text !== 'string' || text.length > limit || text.includes('\0') || typeof enabled !== 'boolean') {
    throw new Error(`请使用 ${limit} 字以内的纯文本`);
  }
}

export class ProjectMemory {
  constructor(userData) {
    this.folder = path.join(userData, 'project-memory');
    this.writes = Promise.resolve();
  }

  async identify(cwd) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('请先选择项目目录');
    const real = await fs.realpath(cwd);
    if (!(await fs.stat(real)).isDirectory()) throw new Error('项目目录无效');
    const key = digest(process.platform === 'win32' ? real.toLowerCase() : real);
    return path.join(this.folder, key + '.json');
  }

  async read(file) {
    try {
      const raw = await fs.readFile(file, 'utf8');
      const record = JSON.parse(raw);
      validate(record);
      return { text: record.text, enabled: record.enabled, revision: digest(file + raw) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('项目记忆读取失败，请检查本地记录后再试');
      return { text: '', enabled: true, revision: digest(file) };
    }
  }

  async load(cwd) {
    return this.read(await this.identify(cwd));
  }

  save(cwd, { text, enabled, revision }) {
    const write = this.writes.then(async () => {
      validate({ text, enabled });
      const file = await this.identify(cwd);
      const current = await this.read(file);
      if (current.revision !== revision) throw new Error('项目或记忆已变化，请复制当前编辑内容后重新打开');
      if (!text.trim()) {
        await fs.rm(file, { force: true });
      } else {
        await fs.mkdir(this.folder, { recursive: true, mode: 0o700 });
        const tmp = file + '.' + randomUUID() + '.tmp';
        try {
          await fs.writeFile(tmp, JSON.stringify({ text, enabled }), { flag: 'wx', mode: 0o600 });
          await fs.rename(tmp, file);
        } finally {
          await fs.rm(tmp, { force: true });
        }
      }
      return this.read(file);
    });
    this.writes = write.catch(() => {});
    return write;
  }

  async forPrompt(cwd) {
    try {
      const { text, enabled } = await this.load(cwd);
      if (!enabled || !text) return '';
      return text;
    } catch (error) {
      console.warn('[ProjectMemory] 已跳过不可用的项目记忆', error.message);
      return '';
    }
  }
}
