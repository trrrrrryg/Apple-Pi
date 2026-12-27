import test from "node:test";
import assert from "node:assert/strict";
import { McpRuntime } from "../main/mcp-runtime.js";
import { serialWrite } from "../main/write-lane.js";

for (const reason of ["abort", "timeout"]) {
  test("MCP keeps the write barrier through delayed transport settlement after " + reason, async t => {
    const runtime = new McpRuntime();
    const started = Promise.withResolvers(), gate = Promise.withResolvers();
    runtime._connect = async server => ({
      server, client: { callTool: () => { started.resolve(); return gate.promise; } },
      transport: { close: async () => {} }, tools: [{ name: "update" }],
    });
    const [tool] = await runtime.createTools([{id:"test",name:"test"}]);
    runtime.connections.set("test", await runtime._connect({id:"test",name:"test"}));
    t.mock.timers.enable({apis:["setTimeout"]});
    const controller = new AbortController();
    const pending = tool.execute("one", {}, controller.signal);
    await started.promise;
    if (reason === "timeout") t.mock.timers.tick(60001);
    else controller.abort();
    await assert.rejects(pending, /已停止|超时/);
    let ran = false;
    const next = serialWrite(() => { ran = true; }, "file");
    await new Promise(resolve => setImmediate(resolve));
    try { assert.equal(ran, false); } finally { gate.resolve({content:[]}); }
    await next;
    assert.equal(ran, true);
  });
}

test("MCP tool definitions and server ownership stay deterministic", async () => {
  const runtime = new McpRuntime();
  runtime._connect = async (server) => ({
    server,
    client: { callTool: async () => ({ content: [{ type: "text", text: "ok" }] }) },
    transport: { close: async () => {} },
    tools: server.id === "server-a"
      ? [{ name: "zeta", inputSchema: { type: "object" } }, { name: "alpha", inputSchema: { type: "object" } }]
      : [{ name: "beta", inputSchema: { type: "object" } }],
  });

  const tools = await runtime.createTools([
    { id: "server-b", name: "Beta Server" },
    { id: "server-a", name: "Alpha Server" },
  ]);

  assert.deepEqual(tools.map((tool) => tool.name), [
    "mcp_alpha_server_alpha",
    "mcp_alpha_server_zeta",
    "mcp_beta_server_beta",
  ]);
  assert.deepEqual([...runtime.getToolServerIds().entries()], [
    ["mcp_alpha_server_alpha", "server-a"],
    ["mcp_alpha_server_zeta", "server-a"],
    ["mcp_beta_server_beta", "server-b"],
  ]);
});

test("MCP tool results preserve valid image blocks and drop unsupported MIME types", async () => {
  const runtime = new McpRuntime();
  const pngData = Buffer.from("89504e470d0a1a0a11223344", "hex").toString("base64");
  runtime._connect = async (server) => ({
    server,
    client: {
      callTool: async () => ({
        content: [
          { type: "text", text: "生成完成" },
          { type: "image", mimeType: "image/png", data: pngData },
          { type: "image", mimeType: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=" },
          { type: "image", mimeType: "image/webp", data: "" },
        ],
      }),
    },
    transport: { close: async () => {} },
    tools: [{ name: "generate_image", inputSchema: { type: "object" } }],
  });

  const [tool] = await runtime.createTools([{ id: "img-srv", name: "Imagen" }]);
  runtime.connections.set("img-srv", await runtime._connect({ id: "img-srv", name: "Imagen" }));
  const result = await tool.execute("call-1", { prompt: "cat" });
  assert.equal(result.content.length, 2);
  assert.equal(result.content[0].type, "text");
  assert.match(result.content[0].text, /生成完成/);
  assert.deepEqual(result.content[1], { type: "image", mimeType: "image/png", data: pngData });
});
