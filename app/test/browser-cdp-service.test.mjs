import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserCdpService } from "../main/browser-cdp-service.js";
import { createBrowserAutomationTools } from "../main/browser-automation-tools.js";

function createFakeDebugger(handler) {
  let attached = false;
  const commands = [];
  return {
    commands,
    isAttached: () => attached,
    attach: (version) => {
      assert.equal(version, "1.3");
      attached = true;
    },
    detach: () => {
      attached = false;
    },
    sendCommand: async (method, params) => {
      commands.push({ method, params });
      return handler(method, params);
    },
  };
}

test("browser-cdp-service enforces host ownership and runs inspect/click/type/press_key/scroll/screenshot", async () => {
  const host = {};
  const foreignHost = {};
  const events = new Map();

  let pageChangedFlag = false;
  const dbg = createFakeDebugger((method, params) => {
    if (method === "Runtime.evaluate") {
      if (params.returnByValue === false) {
        return { result: { objectId: "obj-input-1" } };
      }
      if (params.expression.includes('action: "inspect"')) {
        return {
          result: {
            value: {
              action: "inspect",
              engine: "cdp",
              title: "测试页",
              url: "https://example.test/",
              scroll: { y: 0, height: 1200, viewport: 600 },
              text: "欢迎访问测试页",
              interactive: [{ ref: "e1", tag: "button", label: "提交", selector: "#submit" }],
            },
          },
        };
      }
      if (params.expression.includes('action: "click"')) {
        if (pageChangedFlag) return { result: { value: { pageChanged: true } } };
        return { result: { value: { action: "click", engine: "cdp", tag: "button", ref: "e1", label: "提交" } } };
      }
      if (params.expression.includes('action: "type"')) {
        if (pageChangedFlag) return { result: { value: { pageChanged: true } } };
        return { result: { value: { action: "type", engine: "cdp", tag: "input", ref: "e2", count: 4, submitted: true } } };
      }
      if (params.expression.includes('action: "press_key"')) {
        if (pageChangedFlag) return { result: { value: { pageChanged: true } } };
        return { result: { value: { action: "press_key", engine: "cdp", key: "Enter" } } };
      }
      if (params.expression.includes("some((v, i)")) {
        return { result: { value: pageChangedFlag } };
      }
      if (params.expression.includes("scrollHeight")) {
        return { result: { value: { y: 600, height: 1200, viewport: 600 } } };
      }
      return { result: { value: { w: 1000, h: 800, title: "测试页", url: "https://example.test/" } } };
    }
    if (method === "Runtime.callFunctionOn") {
      return { result: { value: pageChangedFlag ? { pageChanged: true } : { tag: "input", ref: "e2" } } };
    }
    if (method === "Page.captureScreenshot") {
      return { data: "ZmFrZS1qcGVn" };
    }
    return {};
  });

  const guest = {
    hostWebContents: host,
    isDestroyed: () => false,
    debugger: dbg,
    once: (name, fn) => events.set(name, fn),
  };
  const foreignGuest = {
    hostWebContents: foreignHost,
    isDestroyed: () => false,
    debugger: createFakeDebugger(() => ({})),
    once: () => {},
  };

  const service = createBrowserCdpService({
    getWebContentsById: (id) => (id === 10 ? guest : id === 99 ? foreignGuest : null),
    getHostWebContents: () => host,
  });

  // 拒绝操控不属于当前窗口的 webContents
  await assert.rejects(() => service.run({ webContentsId: 99, action: "inspect" }), /无权控制/);

  const snap = await service.run({ webContentsId: 10, action: "inspect" });
  assert.equal(snap.engine, "cdp");
  assert.equal(snap.interactive[0].ref, "e1");

  const clicked = await service.run({
    webContentsId: 10,
    action: "click",
    payload: { ref: "e1" },
    expectedPage: [1, "doc", "https://example.test/"],
  });
  assert.equal(clicked.action, "click");
  assert.equal(clicked.ref, "e1");
  assert.equal(dbg.commands.some((c) => c.method === "Input.dispatchMouseEvent" || c.method === "DOM.focus"), false);

  // 页面变更时阻断点击
  pageChangedFlag = true;
  const blocked = await service.run({
    webContentsId: 10,
    action: "click",
    payload: { ref: "e1" },
    expectedPage: [1, "doc", "https://example.test/"],
  });
  assert.equal(blocked.pageChanged, true);
  pageChangedFlag = false;

  const typed = await service.run({
    webContentsId: 10,
    action: "type",
    payload: { ref: "e2", text: "你好世界", submit: true },
  });
  assert.equal(typed.count, 4);
  assert.equal(typed.submitted, true);
  assert.equal(dbg.commands.some((c) => c.method === "DOM.focus" || c.method === "Input.insertText"), false);
  assert.ok(dbg.commands.some((c) => c.method === "Runtime.evaluate" && c.params.userGesture === false && c.params.expression.includes("你好世界")));

  const pressed = await service.run({ webContentsId: 10, action: "press_key", payload: { key: "Enter" } });
  assert.equal(pressed.key, "Enter");

  const scrolled = await service.run({ webContentsId: 10, action: "scroll", payload: { direction: "down", amount: 500 } });
  assert.equal(scrolled.direction, "down");
  assert.ok(dbg.commands.some((c) => c.method === "Runtime.evaluate" && c.params.expression.includes("window.scrollBy({ top: 500")));

  const shot = await service.run({ webContentsId: 10, action: "screenshot" });
  assert.equal(shot.base64, "ZmFrZS1qcGVn");
  assert.equal(shot.mimeType, "image/jpeg");

  service.dispose();
  assert.equal(dbg.isAttached(), false);
});

test("browser-automation-tools exposes CDP press_key and multimodal screenshot", async () => {
  const calls = [];
  const tools = Object.fromEntries(
    createBrowserAutomationTools(async (action, payload) => {
      calls.push({ action, payload });
      if (action === "screenshot") {
        return { action: "screenshot", engine: "cdp", mimeType: "image/jpeg", base64: "abc", title: "页", url: "https://example.test" };
      }
      return { ok: true, action };
    }).map((tool) => [tool.name, tool]),
  );

  assert.ok(tools.browser_press_key);
  assert.ok(tools.browser_screenshot);
  await tools.browser_press_key.execute("c1", { key: "Escape" });
  assert.deepEqual(calls[0], { action: "press_key", payload: { key: "Escape", modifiers: undefined } });

  const shotRes = await tools.browser_screenshot.execute("c2", {});
  assert.equal(shotRes.content[0].type, "text");
  assert.equal(shotRes.content[1].type, "image");
  assert.equal(shotRes.content[1].data, "abc");
});

test("browser-cdp-service falls back to host.capturePage(bounds) on UnknownVizError", async () => {
  const capturedRects = [];
  const host = {
    isDestroyed: () => false,
    capturePage: async (rect) => {
      capturedRects.push(rect);
      return {
        isEmpty: () => false,
        toJPEG: () => Buffer.from("host-crop-jpeg"),
      };
    },
  };
  const dbg = createFakeDebugger((method) => {
    if (method === "Runtime.evaluate") return { result: { value: { title: "页", url: "https://example.test" } } };
    return {};
  });
  const guest = {
    hostWebContents: host,
    isDestroyed: () => false,
    capturePage: async () => { throw new Error("UnknownVizError"); },
    debugger: dbg,
    once: () => {},
  };
  const service = createBrowserCdpService({
    getWebContentsById: () => guest,
    getHostWebContents: () => host,
  });
  const shot = await service.run({
    webContentsId: 7,
    action: "screenshot",
    payload: { bounds: { x: 400, y: 80, width: 520, height: 600 } },
  });
  assert.equal(shot.captureSource, "host");
  assert.equal(shot.mimeType, "image/jpeg");
  assert.equal(Buffer.from(shot.base64, "base64").toString(), "host-crop-jpeg");
  assert.deepEqual(capturedRects, [{ x: 400, y: 80, width: 520, height: 600 }]);
  service.dispose();
});
