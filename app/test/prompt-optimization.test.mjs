import test from "node:test";
import assert from "node:assert/strict";
import {
  buildActiveToolNames,
  estimateToolSchemaBytes,
  getSoftContextBudget,
  normalizeExecutionScope,
  shouldScheduleSoftCompaction,
  sortToolsByName,
} from "../main/prompt-optimization.js";

test("execution scope only accepts known IDs and stays deterministic", () => {
  const scope = normalizeExecutionScope({
    mcpServerIds: ["mcp-b", "unknown", "mcp-a", "mcp-a"],
    skillIds: ["skill-z", "unknown", "skill-a"],
    taskId: "task-1",
    clientSubmittedAt: 123,
  }, ["mcp-a", "mcp-b"], ["skill-a", "skill-z"]);

  assert.deepEqual(scope, {
    mcpServerIds: ["mcp-a", "mcp-b"],
    skillIds: ["skill-a", "skill-z"],
    taskId: "task-1",
    clientSubmittedAt: 123,
  });
});

test("active tools keep platform tools and add only selected MCP servers", () => {
  const tools = buildActiveToolNames(
    ["read", "write", "tavily_search"],
    new Map([
      ["mcp-search", ["mcp_search_query"]],
      ["mcp-unity", ["mcp_unity_scene", "mcp_unity_logs"]],
    ]),
    ["mcp-unity"],
  );

  assert.deepEqual(tools, ["mcp_unity_logs", "mcp_unity_scene", "read", "tavily_search", "write"]);
});

test("soft context budget is proportional for smaller models and capped for large models", () => {
  assert.equal(getSoftContextBudget(32 * 1024), 12 * 1024);
  assert.equal(getSoftContextBudget(128 * 1024), 48 * 1024);
  assert.equal(getSoftContextBudget(256 * 1024), 64 * 1024);
  assert.equal(getSoftContextBudget(1_000_000), 64 * 1024);
  assert.equal(shouldScheduleSoftCompaction({ tokens: 64 * 1024 + 1, contextWindow: 256 * 1024, messageCount: 8 }), true);
  assert.equal(shouldScheduleSoftCompaction({ tokens: 64 * 1024 + 1, contextWindow: 256 * 1024, messageCount: 7 }), false);
});

test("schema estimation excludes executor functions and sorting is stable", () => {
  const tools = [
    { name: "z_tool", description: "z", parameters: { type: "object" }, execute: () => "ignored" },
    { name: "a_tool", description: "a", parameters: { type: "object" }, execute: () => "ignored" },
  ];
  assert.deepEqual(sortToolsByName(tools).map((tool) => tool.name), ["a_tool", "z_tool"]);
  assert.ok(estimateToolSchemaBytes(tools) > 20);
});
