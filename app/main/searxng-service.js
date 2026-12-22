import fs from "node:fs/promises";
import fsSync from "node:fs";
import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SETTINGS_FILE = "searxng-search.json";
const HEALTH_TIMEOUT_MS = 3500;
const CONFIG_TIMEOUT_MS = 5000;
const START_TIMEOUT_MS = 30000;
const START_POLL_MS = 500;
const STOP_WAIT_MS = 5000;
const NETSTAT_TIMEOUT_MS = 8000;

export const SEARXNG_DEFAULTS = Object.freeze({
  enabled: true, // expose the searxng_search tool to the agent
  autoStart: true, // start the local service together with the app
  url: "http://127.0.0.1:8888",
  dir: "", // deployment directory holding venv/ and searxng/settings.yml
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const QUOTES = /^["'“”]+|["'“”]+$/g;
const TRAILING_SLASHES = /[\\/]+$/;

/** Only a loopback address can be a process on this machine. */
export function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

export function urlPort(value) {
  const parsed = new URL(value);
  return parsed.port || (parsed.protocol === "https:" ? "443" : "80");
}

export function normalizeSearxngUrl(value) {
  let next = String(value ?? "").trim();
  if (!next) next = SEARXNG_DEFAULTS.url;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(next)) next = `http://${next}`;
  let parsed;
  try {
    parsed = new URL(next);
  } catch {
    throw new Error("SearXNG 地址格式不正确，例如 http://127.0.0.1:8888");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("SearXNG 地址只支持 http:// 或 https://");
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error("SearXNG 地址只需填写协议、主机和端口，例如 http://127.0.0.1:8888");
  }
  return parsed.origin;
}

export function normalizeSearxngDir(value) {
  let next = String(value ?? "").trim();
  for (let previous = null; previous !== next;) {
    previous = next;
    next = next.replace(QUOTES, "").replace(TRAILING_SLASHES, "");
  }
  // Keep "C:" as "C:\" so path.join() does not turn it into a drive-relative path.
  if (/^[a-z]:$/i.test(next)) next = `${next}\\`;
  return next;
}

export function searxngPythonPath(dir, platform = process.platform) {
  return platform === "win32" ? path.join(dir, "venv", "Scripts", "python.exe") : path.join(dir, "venv", "bin", "python");
}

export function searxngSettingsPath(dir) {
  return path.join(dir, "searxng", "settings.yml");
}

/** Fetches `route` and always drains the body so keep-alive connections are released. */
async function probe(url, route, timeoutMs) {
  const started = Date.now();
  try {
    const response = await fetch(new URL(route, url), { signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text().catch(() => "");
    return { ok: response.ok, status: response.status, latencyMs: Date.now() - started, text };
  } catch (error) {
    const cause = error?.cause;
    const reason = typeof cause === "string" ? cause : cause?.code || error?.name || String(error);
    return { ok: false, latencyMs: Date.now() - started, error: reason };
  }
}

function parseJson(text) {
  try {
    const payload = JSON.parse(text);
    return isRecord(payload) ? payload : null;
  } catch {
    return null;
  }
}

async function findPidByPort(port, { platform = process.platform } = {}) {
  try {
    if (platform === "win32") {
      const { stdout } = await execFileAsync("netstat", ["-ano", "-p", "tcp"], {
        timeout: NETSTAT_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const columns = line.trim().split(/\s+/);
        // TCP  127.0.0.1:8888  0.0.0.0:0  LISTENING  1234
        if (columns.length >= 5 && columns[1].endsWith(`:${port}`) && columns[3].toUpperCase() === "LISTENING") {
          const pid = Number(columns[4]);
          if (Number.isInteger(pid) && pid > 0) return pid;
        }
      }
      return null;
    }
    const { stdout } = await execFileAsync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      timeout: NETSTAT_TIMEOUT_MS, maxBuffer: 1024 * 1024,
    });
    const pid = Number(stdout.trim().split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function readTail(file, bytes = 600) {
  try {
    const handle = await fs.open(file, "r");
    try {
      const { size } = await handle.stat();
      if (!size) return "";
      const length = Math.min(size, bytes);
      const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
      return buffer.toString("utf8").trim();
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

function defaultLauncher({ python, settingsFile }) {
  return { command: python, args: ["-m", "searx.webapp"], settingsFile };
}

export function createSearxngService({ dataDir, openExternal = async () => {}, platform = process.platform, env = process.env,
  launcher = defaultLauncher } = {}) {
  if (!dataDir) throw new Error("SearxngService 需要 dataDir");
  const file = path.join(dataDir, SETTINGS_FILE);
  let cached = parseSettings(readSettingsSync(file));
  let child = null; // process spawned by this app
  let starting = null;
  let saving = Promise.resolve();

  function readSettingsSync(target) {
    try {
      return JSON.parse(fsSync.readFileSync(target, "utf8"));
    } catch {
      return {};
    }
  }

  function parseSettings(saved) {
    if (!isRecord(saved)) saved = {};
    const next = { ...SEARXNG_DEFAULTS };
    for (const key of ["enabled", "autoStart"]) {
      if (typeof saved[key] === "boolean") next[key] = saved[key];
    }
    try {
      next.url = normalizeSearxngUrl(saved.url);
    } catch {
      next.url = SEARXNG_DEFAULTS.url;
    }
    next.dir = normalizeSearxngDir(saved.dir);
    return next;
  }

  async function getSettings() {
    return { ...cached };
  }

  async function doSave(patch) {
    const current = await getSettings();
    const input = isRecord(patch) ? patch : {};
    const next = {
      enabled: typeof input.enabled === "boolean" ? input.enabled : current.enabled,
      autoStart: typeof input.autoStart === "boolean" ? input.autoStart : current.autoStart,
      url: normalizeSearxngUrl(typeof input.url === "string" ? input.url : current.url),
      dir: normalizeSearxngDir(typeof input.dir === "string" ? input.dir : current.dir),
    };
    await fs.mkdir(dataDir, { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(next, null, 2), "utf8");
    await fs.rename(temp, file);
    cached = next;
    return { ...next };
  }

  // Serialize writes: the two toggles can be clicked in quick succession and
  // each save merges onto the previous settings.
  function save(patch) {
    const run = () => doSave(patch);
    const result = saving.then(run, run);
    saving = result.catch(() => {});
    return result;
  }

  async function isRunning(url = null) {
    const target = url || (await getSettings()).url;
    return (await probe(target, "/healthz", HEALTH_TIMEOUT_MS)).ok;
  }

  /** True when the endpoint answers /config with a SearXNG engine list. */
  async function isSearxng(url = null) {
    const target = url || (await getSettings()).url;
    const config = await probe(target, "/config", HEALTH_TIMEOUT_MS);
    return config.ok && Array.isArray(parseJson(config.text)?.engines);
  }

  /** PID of the local listener, only when `url` points at this machine. */
  async function findLocalPid(url) {
    const parsed = new URL(url);
    if (!isLoopbackHost(parsed.hostname)) return null;
    return findPidByPort(urlPort(url), { platform });
  }

  async function status() {
    const current = await getSettings();
    const [health, config] = await Promise.all([
      probe(current.url, "/healthz", HEALTH_TIMEOUT_MS),
      probe(current.url, "/config", CONFIG_TIMEOUT_MS),
    ]);
    const payload = config.ok ? parseJson(config.text) : null;
    const version = payload?.version ?? null;
    const enabledEngines = Array.isArray(payload?.engines) ? payload.engines.filter((engine) => engine?.enabled).length : null;
    const pid = health.ok ? await findLocalPid(current.url) : null;
    let dirExists = false;
    let configExists = false;
    let pythonExists = false;
    if (current.dir) {
      const exists = async (target, directory = false) => {
        try {
          const stat = await fs.stat(target);
          return directory ? stat.isDirectory() : stat.isFile();
        } catch {
          return false;
        }
      };
      [dirExists, configExists, pythonExists] = await Promise.all([
        exists(current.dir, true),
        exists(searxngSettingsPath(current.dir)),
        exists(searxngPythonPath(current.dir, platform)),
      ]);
    }
    return {
      ...current,
      running: health.ok,
      latencyMs: health.ok ? health.latencyMs : null,
      healthError: health.ok ? null : health.error,
      pid,
      version,
      enabledEngines,
      dirExists,
      configExists,
      pythonExists,
      managedByApp: Boolean(child),
    };
  }

  async function killTree(pid) {
    try {
      if (platform === "win32") await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 8000, windowsHide: true });
      else process.kill(pid, "SIGTERM");
      return true;
    } catch {
      return false;
    }
  }

  function isAlive(proc) {
    return Boolean(proc) && proc.exitCode === null && proc.signalCode === null && !proc.killed;
  }

  async function start() {
    const current = await getSettings();
    // A real SearXNG answers /config with engines; a service this app spawned is
    // recognised by its child handle even if it is only partially initialised.
    if ((await isSearxng(current.url)) || (isAlive(child) && (await isRunning(current.url)))) {
      return { ok: true, alreadyRunning: true, status: await status() };
    }
    if (await isRunning(current.url)) {
      throw new Error(`服务地址 ${current.url} 上的程序不是 SearXNG（/healthz 有响应但 /config 无引擎列表），请修改服务地址或先停止该程序`);
    }
    if (starting) return starting;

    starting = (async () => {
      if (!current.dir) throw new Error("尚未填写 SearXNG 部署目录");
      const settingsFile = searxngSettingsPath(current.dir);
      const python = searxngPythonPath(current.dir, platform);
      const [dirStat, configStat, pythonStat] = await Promise.all(
        [current.dir, settingsFile, python].map((target) => fs.stat(target).catch(() => null)),
      );
      if (!dirStat?.isDirectory()) throw new Error(`找不到 SearXNG 部署目录：${current.dir}`);
      if (!configStat?.isFile()) throw new Error(`找不到配置文件：${settingsFile}`);
      if (launcher === defaultLauncher && !pythonStat?.isFile()) throw new Error(`找不到 Python 运行环境：${python}`);
      const { command, args } = launcher({ python, settingsFile, dir: current.dir });

      const outPath = path.join(current.dir, "searxng.out.log");
      const errPath = path.join(current.dir, "searxng.err.log");
      let outFd;
      let errFd;
      let proc;
      try {
        outFd = fsSync.openSync(outPath, "a");
        errFd = fsSync.openSync(errPath, "a");
        proc = spawn(command, args, {
          cwd: current.dir,
          env: { ...env, SEARXNG_SETTINGS_PATH: settingsFile, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1" },
          stdio: ["ignore", outFd, errFd],
          windowsHide: true,
        });
      } finally {
        // The child inherits its own copies; the parent handles must be closed here.
        if (outFd !== undefined) fsSync.closeSync(outFd);
        if (errFd !== undefined) fsSync.closeSync(errFd);
      }
      child = proc;
      let spawnError = "";
      proc.once("error", (error) => {
        spawnError = error.message;
        if (child === proc) child = null;
      });
      proc.once("exit", () => {
        if (child === proc) child = null;
      });

      const deadline = Date.now() + START_TIMEOUT_MS;
      while (Date.now() < deadline && proc.exitCode === null && !spawnError) {
        await sleep(START_POLL_MS);
        if (await isRunning(current.url)) return { ok: true, alreadyRunning: false, status: await status() };
      }
      if (spawnError) throw new Error(`SearXNG 启动失败：${spawnError}`);
      if (proc.exitCode !== null) {
        const tail = await readTail(errPath);
        throw new Error(`SearXNG 进程已退出（代码 ${proc.exitCode}）${tail ? `：${tail}` : ""}`);
      }
      await killTree(proc.pid);
      throw new Error(`SearXNG 在 ${START_TIMEOUT_MS / 1000} 秒内未就绪，已停止本次启动（请确认服务地址的端口与 searxng/settings.yml 的 server.port 一致）`);
    })().finally(() => {
      starting = null;
    });
    return starting;
  }

  async function stop({ waitMs = STOP_WAIT_MS } = {}) {
    const current = await getSettings();
    const killed = new Set();
    const proc = child;
    child = null;
    if (isAlive(proc)) {
      killed.add(proc.pid);
      // Keep tracking the child if the kill failed so dispose() / a retry can try again.
      if (!(await killTree(proc.pid))) child = proc;
    }
    // Only end a local listener that really is SearXNG; a remote address or a
    // foreign program on the same port must never be touched.
    const pid = await findLocalPid(current.url);
    if (pid && (await isSearxng(current.url))) {
      killed.add(pid);
      await killTree(pid);
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && killed.size && (await isRunning(current.url))) await sleep(250);
    return { ok: true, killed: [...killed], running: await isRunning(current.url) };
  }

  async function openWebUi() {
    const current = await getSettings();
    await openExternal(`${current.url}/`);
    return { ok: true };
  }

  /** Quit path: only stops the process this app started, without probing or discovery. */
  async function dispose() {
    const proc = child;
    if (!proc) return;
    child = null;
    try {
      if (isAlive(proc)) await killTree(proc.pid);
    } catch (error) {
      console.warn("[SearXNG] 停止服务失败:", error.message);
    }
  }

  return {
    get autoStart() {
      return cached.autoStart;
    },
    getSettings,
    save,
    isRunning,
    isSearxng,
    status,
    start,
    stop,
    openWebUi,
    dispose,
    settingsFile: file,
    // exposed for tests
    _spawnedProcess: () => child,
  };
}
