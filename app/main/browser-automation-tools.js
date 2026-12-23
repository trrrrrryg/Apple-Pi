import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

function asToolResult(result) {
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
}

/** Browser operations run silently inside the embedded webview through native CDP (no OS mouse/focus steal). */
export function createBrowserAutomationTools(runBrowserAutomation) {
  const execute = async (action, payload = {}, callId) => {
    if (typeof runBrowserAutomation !== "function") throw new Error("浏览器自动化工作区不可用");
    return runBrowserAutomation(action, payload, callId);
  };
  return [
    defineTool({
      name: "browser_open",
      label: "打开浏览器页面",
      description: "Open a URL or search query in the embedded desktop browser workspace in the background (never moves the physical mouse or steals focus).",
      parameters: Type.Object({ url: Type.String({ description: "URL or search query to open" }) }),
      execute: async (_id, params) => asToolResult(await execute("navigate", { url: params.url })),
    }),
    defineTool({
      name: "browser_inspect",
      label: "读取浏览器页面",
      description: "Capture a compact page snapshot of the embedded browser via CDP: title, URL, scroll position, visible text (up to 4000 chars), and up to 60 interactive elements tagged with stable refs (e1, e2, ...). Always call this before browser_click or browser_type.",
      parameters: Type.Object({}),
      executionMode: "parallel",
      execute: async () => asToolResult(await execute("inspect")),
    }),
    defineTool({
      name: "browser_click",
      label: "点击网页元素",
      description: "Click an element in the embedded browser in the background via CDP mouse events (never moves the OS cursor or steals window focus). Prefer ref from browser_inspect (e.g. 'e3'), or pass a CSS selector.",
      parameters: Type.Object({
        ref: Type.Optional(Type.String({ description: "Element ref returned by browser_inspect (e.g. 'e3')." })),
        selector: Type.Optional(Type.String({ description: "Fallback CSS selector if ref is unavailable." })),
      }),
      execute: async (id, params) => asToolResult(await execute("click", { ref: params?.ref, selector: params?.selector }, id)),
    }),
    defineTool({
      name: "browser_type",
      label: "填写网页文本",
      description: "Focus and type text into an input, textarea, or contenteditable element inside the embedded browser via CDP Input.insertText (background, no OS focus steal). Supports optional clear and submit (Enter).",
      parameters: Type.Object({
        ref: Type.Optional(Type.String({ description: "Element ref returned by browser_inspect (e.g. 'e2')." })),
        selector: Type.Optional(Type.String({ description: "Fallback CSS selector if ref is unavailable." })),
        text: Type.String({ description: "Text to enter" }),
        clear: Type.Optional(Type.Boolean({ description: "Clear existing value before typing (default true)." })),
        submit: Type.Optional(Type.Boolean({ description: "Press Enter after typing (default false)." })),
      }),
      execute: async (id, params) => asToolResult(await execute("type", {
        ref: params?.ref,
        selector: params?.selector,
        text: params.text,
        clear: params?.clear,
        submit: params?.submit,
      }, id)),
    }),
    defineTool({
      name: "browser_press_key",
      label: "网页按键",
      description: "Dispatch a keyboard key inside the embedded browser via CDP (e.g. Enter, Escape, Tab, ArrowDown, Backspace, or a single character with optional modifiers).",
      parameters: Type.Object({
        key: Type.String({ description: "Key name such as Enter, Escape, Tab, ArrowDown, Space, or single letter." }),
        modifiers: Type.Optional(Type.Array(Type.String(), { description: "Optional modifiers: ctrl, alt, shift, meta." })),
      }),
      execute: async (id, params) => asToolResult(await execute("press_key", {
        key: params.key,
        modifiers: params?.modifiers,
      }, id)),
    }),
    defineTool({
      name: "browser_scroll",
      label: "滚动浏览器页面",
      description: "Scroll the embedded browser page via CDP mouseWheel (down/up) or jump to top/bottom.",
      parameters: Type.Object({
        direction: Type.Optional(Type.Union([
          Type.Literal("down"),
          Type.Literal("up"),
          Type.Literal("bottom"),
          Type.Literal("top"),
        ], { description: "Scroll direction (default 'bottom')." })),
        amount: Type.Optional(Type.Number({ description: "Pixels to scroll for down/up (default 600)." })),
      }),
      execute: async (id, params) => asToolResult(await execute("scroll", {
        direction: params?.direction ?? "bottom",
        amount: params?.amount,
      }, id)),
    }),
    defineTool({
      name: "browser_screenshot",
      label: "网页后台截图",
      description: "Capture a screenshot of the embedded browser page in the background via CDP Page.captureScreenshot (does not touch the desktop cursor or focus).",
      parameters: Type.Object({}),
      execute: async () => {
        const res = await execute("screenshot");
        const { base64, mimeType, ...meta } = res || {};
        const content = [{ type: "text", text: JSON.stringify(meta, null, 2) }];
        if (base64) {
          content.push({ type: "image", data: base64, mimeType: mimeType || "image/jpeg" });
        }
        return { content };
      },
    }),
  ];
}
