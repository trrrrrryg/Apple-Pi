import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { serialWrite } from "./write-lane.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sortToolsByName } from "./prompt-optimization.js";

// Opening a conversation must not wait indefinitely for an unavailable MCP.
// Slow servers can still be retried later from the MCP health panel.
const MCP_CONNECT_TIMEOUT_MS = 2500;
const MCP_TOOL_CALL_TIMEOUT_MS = 60_000;

function safeToolName(serverName, toolName) {
  return `mcp_${serverName}_${toolName}`.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96);
}

const MCP_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MCP_MAX_IMAGE_BASE64_LENGTH = Math.ceil((10 * 1024 * 1024) / 3) * 4;

function extractMcpImages(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const images = [];
  for (const part of parts) {
    if (part?.type !== "image") continue;
    const mimeType = typeof part.mimeType === "string" ? part.mimeType.toLowerCase().trim() : "";
    if (!MCP_IMAGE_MIME_TYPES.has(mimeType)) continue;
    if (typeof part.data !== "string" || !part.data.length || part.data.length > MCP_MAX_IMAGE_BASE64_LENGTH) continue;
    images.push({ type: "image", data: part.data, mimeType });
  }
  return images;
}

function resultToText(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const text = parts.map((part) => {
    if (part.type === "text") return part.text;
    if (part.type === "resource") return part.resource?.text ?? part.resource?.uri ?? "[资源]";
    if (part.type === "resource_link") return `${part.name}: ${part.uri}`;
    if (part.type === "image") return `[图片：${part.mimeType}]`;
    if (part.type === "audio") return `[音频：${part.mimeType}]`;
    return "[MCP 返回内容]";
  }).filter(Boolean);
  if (result?.structuredContent) text.push(JSON.stringify(result.structuredContent, null, 2));
  return text.join("\n\n") || "MCP 工具未返回文本内容。";
}

function healthErrorMessage(error) {
  const message = String(error?.message ?? error ?? "连接失败")
    .replace(/(Bearer\s+)[^\s,;]+/gi, "$1***")
    .replace(/(https?:\/\/)[^\s@/]+@/gi, "$1***@")
    .replace(/([?&](?:token|key|api[_-]?key)=)[^&#\s]+/gi, "$1***");
  return message.slice(0, 180);
}

export class McpRuntime {
  constructor() {
    this.connections = new Map();
    this.connecting = new Map();
    this.toolDefinitions = [];
    this.toolServerIds = new Map();
  }

  async closeAll() {
    const active = [...this.connections.values()];
    this.connections.clear();
    this.toolDefinitions = [];
    this.toolServerIds.clear();
    await Promise.allSettled(active.map(async ({ client, transport }) => {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }));
  }

  _serverConfigKey(server) {
    return JSON.stringify({
      id: server.id,
      type: server.type,
      command: server.config?.command,
      args: server.config?.args,
      env: server.config?.env,
      cwd: server.config?.cwd,
      url: server.config?.url,
      transport: server.config?.transport,
      headers: server.config?.headers,
    });
  }

  async _connect(server) {
    const existing = this.connections.get(server.id);
    if (existing && this._serverConfigKey(existing.server) === this._serverConfigKey(server)) {
      return existing;
    }

    const configKey = this._serverConfigKey(server);
    const pending = this.connecting.get(server.id);
    if (pending?.configKey === configKey) return pending.promise;

    const client = new Client({ name: "apple-pi-desktop", version: "1.0.0" });
    const transport = server.type === "remote"
      ? server.config.transport === "sse"
        ? new SSEClientTransport(new URL(server.config.url), {
          eventSourceInit: { headers: server.config.headers ?? {} },
          requestInit: { headers: server.config.headers ?? {} },
        })
        : new StreamableHTTPClientTransport(new URL(server.config.url), { requestInit: { headers: server.config.headers ?? {} } })
      : new StdioClientTransport({
        command: server.config.command,
        args: server.config.args ?? [],
        env: { ...process.env, ...(server.config.env ?? {}) },
        cwd: server.config.cwd,
        stderr: "pipe",
      });

    const closePendingConnection = async () => {
      await Promise.allSettled([
        client.close(),
        transport.close(),
      ]);
    };
    const connectionPromise = (async () => {
      let timeoutId = null;
      try {
        const connection = await Promise.race([
          (async () => {
            await client.connect(transport);
            const listed = await client.listTools();
            return { client, transport, tools: listed.tools ?? [], server };
          })(),
          new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
              reject(new Error(`MCP server ${server.name} connection timed out after ${MCP_CONNECT_TIMEOUT_MS}ms`));
            }, MCP_CONNECT_TIMEOUT_MS);
          }),
        ]);
        this.connections.set(server.id, connection);
        return connection;
      } catch (error) {
        await closePendingConnection();
        throw error;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    })();

    this.connecting.set(server.id, { configKey, promise: connectionPromise });
    try {
      return await connectionPromise;
    } finally {
      const current = this.connecting.get(server.id);
      if (current?.promise === connectionPromise) this.connecting.delete(server.id);
    }
  }

  async createTools(servers) {
    const sortedServers = [...(servers || [])].sort((left, right) => String(left?.id ?? "").localeCompare(String(right?.id ?? "")));
    const neededIds = new Set(sortedServers.map((s) => s.id));
    // 关闭不再需要的连接
    for (const [id, connection] of this.connections.entries()) {
      if (!neededIds.has(id)) {
        this.connections.delete(id);
        connection.client.close().catch(() => {});
        connection.transport.close().catch(() => {});
      }
    }

    const results = await Promise.allSettled(sortedServers.map((server) => this._connect(server)));
    const definitions = [];
    const runtime = this;
    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      const connection = result.value;
      for (const tool of [...connection.tools].sort((left, right) => String(left?.name ?? "").localeCompare(String(right?.name ?? "")))) {
        const name = safeToolName(connection.server.name, tool.name);
        const toolName = tool.name;
        const serverName = connection.server.name;
        const serverId = connection.server.id;
        const definition = defineTool({
          name,
          label: `${serverName}: ${toolName}`,
          description: tool.description || `Call ${toolName} from the ${serverName} MCP server.`,
          parameters: Type.Unsafe(tool.inputSchema ?? { type: "object", properties: {} }),
          executionMode: "parallel",
          execute: async (_id, params, signal) => {
            if (signal?.aborted) throw new Error("MCP 工具调用已停止");
            const conn = runtime.connections.get(serverId);
            if (!conn) throw new Error(`MCP server ${serverName} 未连接`);
            const controller = new AbortController();
            const stopped = Promise.withResolvers();
            const stop = (error) => {
              stopped.reject(error);
              controller.abort(error);
            };
            const onAbort = () => stop(new Error("MCP 工具调用已停止"));
            signal?.addEventListener("abort", onAbort, { once: true });
            let timeoutId;
            try {
              const call = () => {
                timeoutId = setTimeout(() => stop(new Error(`MCP 工具 ${serverName}:${toolName} 执行超时，已中止调用。`)), MCP_TOOL_CALL_TIMEOUT_MS);
                return conn.client.callTool(
                  { name: toolName, arguments: params },
                  undefined,
                  { timeout: MCP_TOOL_CALL_TIMEOUT_MS, signal: controller.signal },
                );
              };
              // The caller may stop waiting before the transport settles. Keep
              // the write barrier tied to the underlying call in that case.
              const pending = tool.annotations?.readOnlyHint === true
                ? call() : serialWrite(call, null, controller.signal);
              const response = await Promise.race([pending, stopped.promise]);
              const text = resultToText(response);
              if (response?.isError) throw new Error(text);
              const images = extractMcpImages(response);
              return { content: [{ type: "text", text }, ...images], details: { server: serverName, tool: toolName } };
            } finally {
              if (timeoutId) clearTimeout(timeoutId);
              signal?.removeEventListener("abort", onAbort);
            }
          },
        });
        // This is host-only metadata. Pi ignores unknown tool fields, while the
        // desktop host uses it to turn a selected MCP server into a real tool
        // allowlist rather than a prompt-only label.
        definition.__applePiMcpServerId = serverId;
        definitions.push(definition);
      }
    }
    this.toolDefinitions = sortToolsByName(definitions);
    this.toolServerIds = new Map(this.toolDefinitions.map((tool) => [tool.name, tool.__applePiMcpServerId]).filter(([, serverId]) => typeof serverId === "string"));
    const unavailable = results.filter((result) => result.status === "rejected");
    if (unavailable.length) {
      console.warn(`[McpRuntime] ${unavailable.length} MCP server(s) were unavailable while opening the session.`);
    }
    return this.toolDefinitions;
  }

  /** Return the MCP server ID that owns each generated Pi tool name. */
  getToolServerIds() {
    return new Map(this.toolServerIds);
  }

  async getHealth(servers) {
    const checks = (servers || []).map(async (server) => {
      const base = { id: server.id, name: server.name, enabled: server.enabled !== false };
      if (server.enabled === false) return { ...base, status: "disabled", toolCount: 0, latencyMs: null };
      if (server.configError || !server.config) {
        return { ...base, status: "error", toolCount: 0, latencyMs: null, message: "MCP 配置无法读取" };
      }
      const startedAt = Date.now();
      let timeoutId = null;
      try {
        const connection = await Promise.race([
          this._connect(server),
          new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("连接超时（8 秒）")), 8000); }),
        ]);
        return {
          ...base,
          status: "healthy",
          toolCount: connection.tools.length,
          latencyMs: Date.now() - startedAt,
        };
      } catch (error) {
        return {
          ...base,
          status: "error",
          toolCount: 0,
          latencyMs: Date.now() - startedAt,
          message: healthErrorMessage(error),
        };
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    });
    return Promise.all(checks);
  }
}
