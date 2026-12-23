import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import path from "node:path";

export const SSH_READ_ONLY_TOOL_NAMES = new Set([
  "ssh_status",
  "ssh_connect",
  "ssh_disconnect",
  "ssh_read_file",
]);

export const SSH_ACTION_TOOL_NAMES = new Set([
  "ssh_exec",
  "ssh_write_file",
  "ssh_transfer",
]);

export const SSH_TOOL_NAMES = new Set([
  ...SSH_READ_ONLY_TOOL_NAMES,
  ...SSH_ACTION_TOOL_NAMES,
]);

export const SSH_INTENT_PATTERN = /(?:\bssh\b|\bsftp\b|远程服务器|远程主机|远程连接|服务器|云主机|云服务器|连上.*服务器|连接.*服务器|已连接.*服务器|部署|上线|远程日志)/i;

export function isSshTool(name) {
  return SSH_TOOL_NAMES.has(String(name ?? ""));
}

function asJsonResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function sanitizeServerForModel(server) {
  if (!server || typeof server !== "object") return null;
  return {
    id: server.id || null,
    name: server.name || null,
    host: server.host || null,
    port: server.port ?? 22,
    username: server.username || null,
    mode: server.mode || null,
    connected: Boolean(server.connected),
  };
}

function formatServerTarget(status) {
  if (!status?.host) return "未知服务器";
  const user = status.username ? `${status.username}@` : "";
  return `${user}${status.host}:${status.port ?? 22}`;
}

function formatSavedServerBrief(server) {
  const s = sanitizeServerForModel(server);
  if (!s) return "";
  const modeLabel = s.mode === "key" ? "密钥" : "密码";
  const title = s.name && s.name !== `${s.host}:${s.port}` ? s.name : formatServerTarget(s);
  return `- ${title} (${formatServerTarget(s)}, ${modeLabel}, id=${s.id})`;
}

export function createSshContextPrompt(status, savedServersOrCount = []) {
  const savedList = Array.isArray(savedServersOrCount)
    ? savedServersOrCount.map(sanitizeServerForModel).filter(Boolean)
    : [];
  const savedCount = Array.isArray(savedServersOrCount)
    ? savedList.length
    : Math.max(0, Number(savedServersOrCount) || 0);

  if (status?.connected && status?.host) {
    const label = status.name && status.name !== `${status.host}:${status.port}`
      ? `${status.name}（${formatServerTarget(status)}）`
      : formatServerTarget(status);
    const modeLabel = status.mode === "key" ? "密钥登录" : "密码登录";
    const lines = [
      "<apple-pi-ssh-context>",
      `当前已通过 SSH 连接远程服务器：${label}，认证方式：${modeLabel}。`,
      "请直接调用 ssh_status / ssh_exec / ssh_read_file / ssh_write_file / ssh_transfer 工具查询、调试或部署这台远程服务器；不要使用本地 bash 去代替远程操作。",
    ];
    if (savedList.length > 1) {
      lines.push("本机其他已保存服务器（可用 ssh_connect 或工具参数 server 切换）：");
      lines.push(...savedList.map(formatSavedServerBrief));
    }
    lines.push("</apple-pi-ssh-context>");
    return lines.join("\n");
  }
  if (savedCount > 0) {
    const lines = [
      "<apple-pi-ssh-context>",
      `本机已保存 ${savedCount} 台 SSH 服务器（当前未连接）：`,
      ...(savedList.length ? savedList.map(formatSavedServerBrief) : []),
      "当用户要求查看、调试、部署或连接服务器时，请直接调用 ssh_connect（或在 ssh_exec / ssh_read_file / ssh_write_file / ssh_transfer 中直接调用，工具会按需自动连接唯一已保存服务器或按 server 参数匹配连接），不要让用户手动去设置页点击连接。",
      "</apple-pi-ssh-context>",
    ];
    return lines.join("\n");
  }
  return "";
}

function formatExecOutput(result) {
  const target = formatServerTarget(result?.target);
  const lines = [
    `目标服务器: ${target}`,
    `命令: ${result?.command ?? ""}`,
    ...(result?.cwd ? [`工作目录: ${result.cwd}`] : []),
    `状态: ${result?.timedOut ? "超时已中止" : (result?.exitCode === 0 ? "成功" : "结束")}` +
      ` (exitCode=${result?.exitCode ?? "null"}, 耗时=${result?.durationMs ?? 0}ms` +
      `${result?.signal ? `, signal=${result.signal}` : ""}` +
      `${result?.truncated ? ", 输出已截断" : ""})`,
  ];
  if (result?.stdout) lines.push("", "--- stdout ---", result.stdout);
  if (result?.stderr) lines.push("", "--- stderr ---", result.stderr);
  if (!result?.stdout && !result?.stderr) lines.push("", "(无输出)");
  return lines.join("\n");
}

function resolveLocalPath(rawPath, getCwd) {
  const value = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!value || value.includes("\0")) throw new Error("本地文件路径无效");
  if (path.isAbsolute(value)) return path.resolve(value);
  const baseDir = typeof getCwd === "function" ? getCwd() : process.cwd();
  return path.resolve(baseDir || process.cwd(), value);
}

function matchSavedServers(servers, serverId, query) {
  if (serverId) {
    const exact = servers.find((s) => s.id === serverId);
    return exact ? [exact] : [];
  }
  const keyword = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (!keyword) {
    return servers.length === 1 ? [servers[0]] : servers;
  }
  const idMatch = servers.find((s) => String(s.id || "").toLowerCase() === keyword);
  if (idMatch) return [idMatch];
  const exactMatches = servers.filter((s) => {
    const userHost = `${s.username || ""}@${s.host || ""}`.toLowerCase();
    const userHostPort = `${userHost}:${s.port ?? 22}`;
    return String(s.name || "").toLowerCase() === keyword
      || String(s.host || "").toLowerCase() === keyword
      || userHost === keyword
      || userHostPort === keyword;
  });
  if (exactMatches.length > 0) return exactMatches;
  return servers.filter((s) => {
    const label = `${s.name || ""} ${s.username || ""}@${s.host || ""}:${s.port ?? 22}`.toLowerCase();
    return label.includes(keyword);
  });
}

async function ensureConnected(controller, serverHint = "") {
  const service = controller.getService();
  const status = service.status();
  const hint = typeof serverHint === "string" ? serverHint.trim() : "";
  if (status?.connected && !hint) return status;
  const saved = (await service.listServers()).map(sanitizeServerForModel).filter(Boolean);
  if (status?.connected && hint) {
    const active = sanitizeServerForModel({ ...status, id: status.serverId, connected: true });
    if (active && matchSavedServers([active], "", hint).length === 1) return status;
  }
  if (saved.length === 0) {
    if (status?.connected) return status;
    throw new Error("本机暂无已保存的 SSH 服务器，请先在「设置 → 远程连接」添加并连接一次服务器。");
  }
  const matches = matchSavedServers(saved, "", hint);
  if (matches.length === 0) {
    const list = saved.map(formatSavedServerBrief).join("\n");
    throw new Error(`未找到匹配「${hint}」的已保存服务器。可选服务器：\n${list}`);
  }
  if (matches.length > 1) {
    const list = matches.map(formatSavedServerBrief).join("\n");
    throw new Error(`本机有多台已保存服务器，请通过 server 参数或 ssh_connect 指定目标服务器：\n${list}`);
  }
  return controller.connectSaved(matches[0].id);
}

export function createSshTools({ getSshController, getCwd = () => process.cwd() } = {}) {
  const requireController = () => {
    const controller = typeof getSshController === "function" ? getSshController() : null;
    if (!controller || typeof controller.getService !== "function") {
      throw new Error("SSH 远程连接服务不可用");
    }
    return controller;
  };

  return [
    defineTool({
      name: "ssh_status",
      label: "查询 SSH 状态",
      description:
        "Inspect the currently connected SSH server and list saved SSH servers configured in Settings -> 远程连接 (never exposes passwords or private keys). " +
        "Call this first when unsure whether a remote server is already connected or which saved server to connect.",
      parameters: Type.Object({}),
      execute: async () => {
        const service = requireController().getService();
        const status = service.status();
        const saved = await service.listServers();
        return asJsonResult({
          connected: Boolean(status?.connected),
          activeServer: status?.connected ? sanitizeServerForModel({ ...status, id: status.serverId, connected: true }) : null,
          savedServers: (Array.isArray(saved) ? saved : []).map(sanitizeServerForModel),
        });
      },
    }),

    defineTool({
      name: "ssh_connect",
      label: "连接已保存服务器",
      description:
        "Connect to a saved SSH server configured in Settings -> 远程连接 using its encrypted stored credentials or local Ed25519 key (no manual user action needed). " +
        "Provide serverId or query (server name/host/user@host). If omitted and only one server is saved, connects to it automatically.",
      parameters: Type.Object({
        serverId: Type.Optional(Type.String({ description: "Exact server ID returned by ssh_status." })),
        query: Type.Optional(Type.String({ description: "Server name, hostname, IP, or user@host to match." })),
      }),
      execute: async (_id, params = {}) => {
        const controller = requireController();
        const service = controller.getService();
        const saved = (await service.listServers()).map(sanitizeServerForModel).filter(Boolean);
        if (saved.length === 0) {
          throw new Error("本机暂无已保存的 SSH 服务器，请先在「设置 → 远程连接」添加并连接一次服务器。");
        }
        const serverId = typeof params?.serverId === "string" ? params.serverId.trim() : "";
        const query = typeof params?.query === "string" ? params.query.trim() : "";
        const matches = matchSavedServers(saved, serverId, query);
        if (matches.length === 0) {
          return asJsonResult({
            connected: false,
            error: "未找到匹配的已保存服务器",
            candidates: saved,
          });
        }
        if (matches.length > 1) {
          return asJsonResult({
            connected: false,
            error: "匹配到多台已保存服务器，请指定 serverId",
            candidates: matches,
          });
        }
        const target = matches[0];
        const status = await controller.connectSaved(target.id);
        return asJsonResult({
          connected: Boolean(status?.connected),
          activeServer: sanitizeServerForModel({ ...status, id: status?.serverId, connected: true }),
        });
      },
    }),

    defineTool({
      name: "ssh_disconnect",
      label: "断开 SSH 连接",
      description: "Disconnect the currently active SSH session.",
      parameters: Type.Object({}),
      execute: async () => {
        const controller = requireController();
        if (typeof controller.disconnect === "function") controller.disconnect();
        else controller.getService().disconnect();
        return asJsonResult({ connected: false });
      },
    }),

    defineTool({
      name: "ssh_exec",
      label: "远程执行命令",
      description:
        "Execute a shell command on the connected remote SSH server (non-interactive). " +
        "If disconnected, automatically connects to the matching saved server (or the sole saved server). " +
        "Use this for remote inspection, logs, Docker/systemd status, builds, restarts, and deployments instead of local bash.",
      parameters: Type.Object({
        command: Type.String({ description: "Shell command to execute on the remote server." }),
        cwd: Type.Optional(Type.String({ description: "Optional remote working directory (cd into it before running command)." })),
        timeoutSec: Type.Optional(Type.Number({ description: "Timeout in seconds (1-300, default 60)." })),
        server: Type.Optional(Type.String({ description: "Optional saved server id, name, host, or user@host to auto-connect/switch to." })),
      }),
      execute: async (_id, params = {}, signal) => {
        const controller = requireController();
        await ensureConnected(controller, params?.server);
        const service = controller.getService();
        const timeoutSec = Number(params?.timeoutSec);
        const timeoutMs = Number.isFinite(timeoutSec) ? Math.min(300, Math.max(1, timeoutSec)) * 1000 : 60_000;
        const result = await service.execCapture(params?.command, {
          cwd: params?.cwd || "",
          timeoutMs,
          signal,
        });
        return {
          content: [{ type: "text", text: formatExecOutput(result) }],
          details: result,
        };
      },
    }),

    defineTool({
      name: "ssh_read_file",
      label: "读取远程文件",
      description:
        "Read a text file from the connected remote SSH server via SFTP (supports ~/ expansion). " +
        "If disconnected, automatically connects to the matching saved server (or the sole saved server).",
      parameters: Type.Object({
        remotePath: Type.String({ description: "Path to the file on the remote server (supports ~/)." }),
        maxBytes: Type.Optional(Type.Number({ description: "Maximum bytes to read (default 131072, max 524288)." })),
        server: Type.Optional(Type.String({ description: "Optional saved server id, name, host, or user@host to auto-connect/switch to." })),
      }),
      execute: async (_id, params = {}) => {
        const controller = requireController();
        await ensureConnected(controller, params?.server);
        const service = controller.getService();
        const result = await service.readRemoteFile(params?.remotePath, { maxBytes: params?.maxBytes });
        const header = `[远程文件] ${formatServerTarget(result.target)} ${result.path} (${result.size} bytes${result.truncated ? ", 已截断" : ""})`;
        return {
          content: [{ type: "text", text: `${header}\n\n${result.content}` }],
          details: { target: result.target, path: result.path, size: result.size, truncated: result.truncated },
        };
      },
    }),

    defineTool({
      name: "ssh_write_file",
      label: "写入远程文件",
      description:
        "Create or overwrite a text file on the connected remote SSH server via SFTP (creates parent directories when mkdirp is true, max 5 MiB). " +
        "If disconnected, automatically connects to the matching saved server (or the sole saved server).",
      parameters: Type.Object({
        remotePath: Type.String({ description: "Destination file path on the remote server (supports ~/)." }),
        content: Type.String({ description: "Full UTF-8 text content to write." }),
        mkdirp: Type.Optional(Type.Boolean({ description: "Create missing parent directories (default true)." })),
        server: Type.Optional(Type.String({ description: "Optional saved server id, name, host, or user@host to auto-connect/switch to." })),
      }),
      execute: async (_id, params = {}) => {
        const controller = requireController();
        await ensureConnected(controller, params?.server);
        const service = controller.getService();
        const result = await service.writeRemoteFile(params?.remotePath, params?.content, {
          mkdirp: params?.mkdirp !== false,
        });
        return asJsonResult(result);
      },
    }),

    defineTool({
      name: "ssh_transfer",
      label: "传输远程文件",
      description:
        "Upload a local file or directory to the connected SSH server, or download a remote file to the local machine via SFTP. " +
        "If disconnected, automatically connects to the matching saved server (or the sole saved server). " +
        "Relative local paths are resolved against the current project directory. Directory uploads skip symlinks, .git, node_modules, and .DS_Store by default.",
      parameters: Type.Object({
        direction: Type.Union([Type.Literal("upload"), Type.Literal("download")], {
          description: "Transfer direction: upload (local -> remote) or download (remote -> local).",
        }),
        localPath: Type.String({ description: "Local file/directory path (absolute or relative to current workspace)." }),
        remotePath: Type.String({ description: "Remote file/directory path (supports ~/ for home directory)." }),
        exclude: Type.Optional(Type.Array(Type.String(), {
          description: "Optional extra file/directory names to skip when uploading a directory.",
        })),
        server: Type.Optional(Type.String({ description: "Optional saved server id, name, host, or user@host to auto-connect/switch to." })),
      }),
      execute: async (_id, params = {}) => {
        const controller = requireController();
        await ensureConnected(controller, params?.server);
        const service = controller.getService();
        const localAbs = resolveLocalPath(params?.localPath, getCwd);
        if (params?.direction === "upload") {
          const opts = Array.isArray(params?.exclude) && params.exclude.length
            ? { exclude: params.exclude }
            : undefined;
          const result = await service.uploadPath(localAbs, params?.remotePath, opts);
          return asJsonResult(result);
        }
        if (params?.direction === "download") {
          const result = await service.downloadFile(params?.remotePath, localAbs);
          return asJsonResult(result);
        }
        throw new Error("direction 必须为 upload 或 download");
      },
    }),
  ];
}
