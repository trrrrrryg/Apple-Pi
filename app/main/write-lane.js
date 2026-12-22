import path from "node:path";
import fs from "node:fs/promises";

// Terminal commands and Git operations are barriers. Independent text files
// may proceed in parallel, including work in separate worktrees.
let barrier = Promise.resolve();
const writers = new Map();

export async function fileIdentity(cwd, file) {
  // The SDK expands shorthand and normalizes Unicode spaces. Use a barrier
  // when a literal path might not identify its actual target.
  if (!cwd || !file || /^[@~]|[^\S \t\r\n]/u.test(file)) return null;
  const absolute = path.resolve(cwd, file);
  const canonical = await fs.realpath(absolute).catch(async () => {
    const parent = await fs.realpath(path.dirname(absolute)).catch(() => null);
    return parent && path.join(parent, path.basename(absolute));
  });
  return canonical && process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function serialWrite(fn, key = null, signal) {
  if (signal?.aborted) return Promise.reject(new Error("任务已停止"));
  const pending = key ? [barrier, writers.get(key)] : [barrier, ...writers.values()];
  // A cancelled waiter returns immediately, but its place in the dependency
  // chain must still wait for the previous writer before the next may start.
  let onAbort;
  const cancelled = signal && new Promise((_, reject) => {
    onAbort = () => reject(new Error("任务已停止"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const next = Promise.all(pending).then(() => {
    signal?.removeEventListener("abort", onAbort);
    if (signal?.aborted) throw new Error("任务已停止");
    return fn();
  });
  const settled = next.catch(() => {});
  if (!key) barrier = settled;
  else {
    writers.set(key, settled);
    settled.then(() => { if (writers.get(key) === settled) writers.delete(key); });
  }
  return signal ? Promise.race([next, cancelled]) : next;
}
