import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DESKTOP_RESPONSE_STYLE_SYSTEM_PROMPT } from "../main/reply-style.js";
import { CuaService, mapImagePointToScreen, parseHotkeyInput } from "../main/cua-service.js";
import { CUA_ACTION_TOOL_NAMES, CUA_READ_ONLY_TOOL_NAMES, CUA_TOOL_NAMES, createCuaTools, isCuaTool } from "../main/cua-tools.js";

test("system prompt instructs brief narration before tool calls", () => {
  assert.match(DESKTOP_RESPONSE_STYLE_SYSTEM_PROMPT, /每次发起工具调用/);
  assert.match(DESKTOP_RESPONSE_STYLE_SYSTEM_PROMPT, /简短/);
  assert.match(DESKTOP_RESPONSE_STYLE_SYSTEM_PROMPT, /避免静默连续调用/);
});

test("parseHotkeyInput normalizes string and array combos", () => {
  assert.deepEqual(parseHotkeyInput("Ctrl+Shift+S"), ["Ctrl", "Shift", "S"]);
  assert.deepEqual(parseHotkeyInput([" ctrl ", "", "c"]), ["ctrl", "c"]);
  assert.deepEqual(parseHotkeyInput(""), []);
});

test("mapImagePointToScreen scales screenshot coordinates to multi-monitor physical bounds", () => {
  const capture = {
    displayIndex: 1,
    screenX: 1920,
    screenY: 0,
    screenWidth: 2560,
    screenHeight: 1440,
    imageWidth: 1280,
    imageHeight: 720,
  };
  const mid = mapImagePointToScreen({ x: 640, y: 360 }, capture);
  assert.equal(mid.screenX, 1920 + 1280);
  assert.equal(mid.screenY, 720);
  assert.equal(mid.displayIndex, 1);
  assert.equal(mid.normX, 0.5);
  assert.equal(mid.normY, 0.5);

  const clamped = mapImagePointToScreen({ x: 9999, y: -50 }, capture);
  assert.equal(clamped.screenX, 1920 + 2560);
  assert.equal(clamped.screenY, 0);
});

test("createCuaTools exposes 13 tools with multimodal screenshot, UIA, and batch support", async () => {
  const calls = [];
  const tools = createCuaTools(async (action, payload) => {
    calls.push({ action, payload });
    if (action === "screenshot") {
      return {
        displayIndex: 0,
        screenWidth: 1920,
        screenHeight: 1080,
        imageWidth: 1024,
        imageHeight: 576,
        mimeType: "image/jpeg",
        base64: "AAAA",
      };
    }
    return { ok: true, action };
  });

  assert.equal(tools.length, 13);
  for (const tool of tools) {
    assert.equal(isCuaTool(tool.name), true);
    assert.equal(CUA_TOOL_NAMES.has(tool.name), true);
  }
  assert.equal(CUA_READ_ONLY_TOOL_NAMES.has("cua_screenshot"), true);
  assert.equal(CUA_READ_ONLY_TOOL_NAMES.has("cua_ui_tree"), true);
  assert.equal(CUA_ACTION_TOOL_NAMES.has("cua_click"), true);
  assert.equal(CUA_ACTION_TOOL_NAMES.has("cua_ui_act"), true);
  assert.equal(CUA_ACTION_TOOL_NAMES.has("cua_batch"), true);
  assert.equal(CUA_READ_ONLY_TOOL_NAMES.has("cua_click"), false);

  const shotTool = tools.find((t) => t.name === "cua_screenshot");
  const result = await shotTool.execute("call-1", { maxWidth: 1280 });
  assert.equal(result.content.length, 2);
  assert.equal(result.content[0].type, "text");
  assert.doesNotMatch(result.content[0].text, /base64/);
  assert.deepEqual(result.content[1], { type: "image", mimeType: "image/jpeg", data: "AAAA" });

  const clickTool = tools.find((t) => t.name === "cua_click");
  await clickTool.execute("call-2", { x: 100, y: 200, button: "left", clicks: 1 });
  assert.equal(calls[1].action, "click");
  assert.equal(calls[1].payload.x, 100);
});

test("CuaService captures real Windows desktop screenshot and window list cleanly", {
  skip: process.platform !== "win32",
}, async () => {
  const statuses = [];
  const service = new CuaService({
    overlay: { updateStatus: (text) => statuses.push(text) },
  });
  try {
    const shot = await service.screenshot({ maxWidth: 960, quality: 70 });
    assert.ok(shot.screenWidth > 0 && shot.screenHeight > 0);
    assert.ok(shot.imageWidth > 0 && shot.imageWidth <= 960);
    assert.equal(shot.mimeType, "image/jpeg");
    const buf = Buffer.from(shot.base64, "base64");
    assert.ok(buf.length > 1000, "screenshot JPEG should be non-trivial");
    assert.equal(buf[0], 0xff);
    assert.equal(buf[1], 0xd8);

    const winRes = await service.listWindows({ includeHidden: true });
    assert.ok(Array.isArray(winRes.windows));
    assert.ok(winRes.windows.length > 0, "should enumerate at least one desktop or tray window");
    for (const w of winRes.windows.slice(0, 5)) {
      assert.equal(typeof w.isVisible, "boolean");
      assert.equal(typeof w.isTrayHidden, "boolean");
    }
    const uiRes = await service.uiTree({ maxItems: 30, maxDepth: 6 });
    assert.ok(Array.isArray(uiRes.elements));
    assert.equal(typeof uiRes.activeWindowTitle, "string");
    assert.ok(statuses.some((s) => s.includes("截")));
  } finally {
    service.dispose();
  }
});

test("renderer paste and CUA UI hooks are wired in index.html and preload", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const [html, preload, renderer] = await Promise.all([
    fs.readFile(path.join(root, "renderer", "index.html"), "utf8"),
    fs.readFile(path.join(root, "preload", "preload.cjs"), "utf8"),
    fs.readFile(path.join(root, "renderer", "renderer.js"), "utf8"),
  ]);
  assert.match(html, /id="toggle-cua-enabled"/);
  assert.match(html, /id="toggle-cua-marquee"/);
  assert.match(html, /id="btn-preview-cua-overlay"/);
  assert.match(preload, /savePastedImage:/);
  assert.match(preload, /readClipboardImage:/);
  assert.match(preload, /previewCuaOverlay:/);
  assert.match(renderer, /handleComposerPaste/);
  assert.match(renderer, /handleComposerDrop/);
  assert.match(renderer, /cua_screenshot:/);
});
