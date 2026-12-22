import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const CUA_READ_ONLY_TOOL_NAMES = new Set([
  "cua_screenshot",
  "cua_list_windows",
  "cua_ui_tree",
  "cua_wait",
]);

export const CUA_ACTION_TOOL_NAMES = new Set([
  "cua_click",
  "cua_move",
  "cua_drag",
  "cua_scroll",
  "cua_type",
  "cua_hotkey",
  "cua_focus_window",
  "cua_ui_act",
  "cua_batch",
]);

export const CUA_TOOL_NAMES = new Set([
  ...CUA_READ_ONLY_TOOL_NAMES,
  ...CUA_ACTION_TOOL_NAMES,
]);

export function isCuaTool(name) {
  return CUA_TOOL_NAMES.has(String(name ?? ""));
}

function asTextResult(result) {
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
}

/**
 * CUA（Computer Use Agent）桌面操控工具集。
 * 截屏工具直接返回多模态图像块，坐标操作自动按最近一次截屏的分辨率映射到真实屏幕物理坐标。
 */
export function createCuaTools(runCuaAction) {
  const execute = async (action, payload = {}, callId = null) => {
    if (typeof runCuaAction !== "function") throw new Error("CUA 电脑操控服务不可用");
    return runCuaAction(action, payload, callId);
  };

  return [
    defineTool({
      name: "cua_screenshot",
      label: "截取电脑屏幕",
      description:
        "Capture the current Windows desktop screen as an image for visual inspection before clicking or typing. " +
        "Returns screenshot pixel dimensions (imageWidth x imageHeight) and active window info. " +
        "All subsequent cua_click / cua_move / cua_drag / cua_scroll coordinates use this screenshot's pixel space.",
      parameters: Type.Object({
        displayIndex: Type.Optional(Type.Number({ description: "Display index (0-based). Omit for primary monitor." })),
        maxWidth: Type.Optional(Type.Number({ description: "Max output image width in pixels (640-1920, default 1280)." })),
      }),
      execute: async (id, params) => {
        const res = await execute("screenshot", {
          displayIndex: params?.displayIndex ?? -1,
          maxWidth: params?.maxWidth ?? 1024,
        }, id);
        const { base64, mimeType, ...meta } = res || {};
        const content = [{ type: "text", text: JSON.stringify(meta, null, 2) }];
        if (base64) {
          content.push({ type: "image", mimeType: mimeType || "image/jpeg", data: base64 });
        }
        return { content };
      },
    }),
    defineTool({
      name: "cua_ui_tree",
      label: "读取窗口控件树",
      description:
        "FAST (~50ms, no screenshot needed): Read interactive UI Automation controls (Button, Edit, ListItem, TabItem, MenuItem, etc.) of the foreground or specified desktop window with exact names and coordinates. Prefer this over cua_screenshot whenever inspecting standard desktop UI.",
      parameters: Type.Object({
        windowTitle: Type.Optional(Type.String({ description: "Optional window title substring (defaults to foreground window)" })),
        processName: Type.Optional(Type.String({ description: "Optional process name (defaults to foreground window)" })),
        query: Type.Optional(Type.String({ description: "Optional keyword filter for control name or type" })),
        maxItems: Type.Optional(Type.Number({ description: "Max controls to return (10-160, default 80)" })),
        maxDepth: Type.Optional(Type.Number({ description: "Max tree depth (2-14, default 8)" })),
      }),
      execute: async (id, params) => asTextResult(await execute("uiTree", params ?? {}, id)),
    }),
    defineTool({
      name: "cua_ui_act",
      label: "按控件名直接操作",
      description:
        "FAST (no screenshot needed): Find a control in the foreground (or named) window by name/controlType via Windows UI Automation and click, double-click, right-click, or type into it directly.",
      parameters: Type.Object({
        name: Type.Optional(Type.String({ description: "Control name or substring, e.g. '文件传输助手', '发送', '搜索'" })),
        controlType: Type.Optional(Type.String({ description: "Optional UIA control type: Button, Edit, ListItem, MenuItem, TabItem, Hyperlink, CheckBox, Document" })),
        action: Type.Optional(Type.Union([
          Type.Literal("click"),
          Type.Literal("double_click"),
          Type.Literal("right_click"),
          Type.Literal("type"),
        ], { description: "Action to perform (default: click)" })),
        text: Type.Optional(Type.String({ description: "Text to type when action='type'" })),
        pressEnter: Type.Optional(Type.Boolean({ description: "Press Enter after typing (default: false)" })),
        matchIndex: Type.Optional(Type.Number({ description: "0-based match index if multiple controls match (default: 0)" })),
        windowTitle: Type.Optional(Type.String({ description: "Optional target window title" })),
        processName: Type.Optional(Type.String({ description: "Optional target process name" })),
      }),
      execute: async (id, params) => asTextResult(await execute("uiAct", params ?? {}, id)),
    }),
    defineTool({
      name: "cua_batch",
      label: "批量执行桌面操作",
      description:
        "HIGH-SPEED BATCH: Execute a sequence of up to 15 desktop actions in ONE tool call (saves multiple round-trips!). Supported step ops: focus_window, ui_click, ui_type, click, move, drag, scroll, type, hotkey, wait. Optionally capture 'ui_tree' or 'screenshot' at the end.",
      parameters: Type.Object({
        actions: Type.Array(Type.Object({
          op: Type.String({ description: "Step op: focus_window | ui_click | ui_type | click | move | drag | scroll | type | hotkey | wait" }),
          title: Type.Optional(Type.String()),
          processName: Type.Optional(Type.String()),
          hwnd: Type.Optional(Type.String()),
          name: Type.Optional(Type.String()),
          controlType: Type.Optional(Type.String()),
          x: Type.Optional(Type.Number()),
          y: Type.Optional(Type.Number()),
          fromX: Type.Optional(Type.Number()),
          fromY: Type.Optional(Type.Number()),
          toX: Type.Optional(Type.Number()),
          toY: Type.Optional(Type.Number()),
          button: Type.Optional(Type.String()),
          clicks: Type.Optional(Type.Number()),
          deltaY: Type.Optional(Type.Number()),
          deltaX: Type.Optional(Type.Number()),
          text: Type.Optional(Type.String()),
          pressEnter: Type.Optional(Type.Boolean()),
          keys: Type.Optional(Type.String()),
          ms: Type.Optional(Type.Number()),
        }), { minItems: 1, maxItems: 15 }),
        captureAfter: Type.Optional(Type.Union([
          Type.Literal("none"),
          Type.Literal("ui_tree"),
          Type.Literal("screenshot"),
        ], { description: "Optional verification snapshot after batch completes (default: none)" })),
      }),
      execute: async (id, params) => {
        const res = await execute("batch", params ?? {}, id);
        if (res?.screenshot?.base64) {
          const { base64, mimeType, ...shotMeta } = res.screenshot;
          const summary = { ...res, screenshot: shotMeta };
          return {
            content: [
              { type: "text", text: JSON.stringify(summary, null, 2) },
              { type: "image", mimeType: mimeType || "image/jpeg", data: base64 },
            ],
          };
        }
        return asTextResult(res);
      },
    }),
    defineTool({
      name: "cua_click",
      label: "点击桌面坐标",
      description:
        "Move the mouse cursor and click at (x, y) using the pixel coordinates of the latest cua_screenshot image.",
      parameters: Type.Object({
        x: Type.Number({ description: "X coordinate in latest screenshot pixels" }),
        y: Type.Number({ description: "Y coordinate in latest screenshot pixels" }),
        button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")], {
          description: "Mouse button (default: left)",
        })),
        clicks: Type.Optional(Type.Number({ description: "Number of clicks (1 for single click, 2 for double click)" })),
      }),
      execute: async (id, params) => asTextResult(await execute("click", params, id)),
    }),
    defineTool({
      name: "cua_move",
      label: "移动鼠标指针",
      description: "Move the mouse cursor to (x, y) in latest cua_screenshot pixel coordinates (for hovering).",
      parameters: Type.Object({
        x: Type.Number({ description: "X coordinate in latest screenshot pixels" }),
        y: Type.Number({ description: "Y coordinate in latest screenshot pixels" }),
      }),
      execute: async (id, params) => asTextResult(await execute("move", params, id)),
    }),
    defineTool({
      name: "cua_drag",
      label: "鼠标拖拽",
      description: "Press and drag the mouse from (fromX, fromY) to (toX, toY) in latest cua_screenshot pixel coordinates.",
      parameters: Type.Object({
        fromX: Type.Number({ description: "Start X coordinate in screenshot pixels" }),
        fromY: Type.Number({ description: "Start Y coordinate in screenshot pixels" }),
        toX: Type.Number({ description: "Target X coordinate in screenshot pixels" }),
        toY: Type.Number({ description: "Target Y coordinate in screenshot pixels" }),
        button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")])),
      }),
      execute: async (id, params) => asTextResult(await execute("drag", params, id)),
    }),
    defineTool({
      name: "cua_scroll",
      label: "滚动桌面滚轮",
      description: "Scroll the mouse wheel vertically or horizontally. Negative deltaY scrolls down; positive scrolls up.",
      parameters: Type.Object({
        x: Type.Optional(Type.Number({ description: "Optional X coordinate in screenshot pixels to scroll at" })),
        y: Type.Optional(Type.Number({ description: "Optional Y coordinate in screenshot pixels to scroll at" })),
        deltaY: Type.Optional(Type.Number({ description: "Vertical scroll delta (negative=down e.g. -360, positive=up e.g. 360)" })),
        deltaX: Type.Optional(Type.Number({ description: "Horizontal scroll delta" })),
      }),
      execute: async (id, params) => asTextResult(await execute("scroll", params, id)),
    }),
    defineTool({
      name: "cua_type",
      label: "键盘输入文本",
      description: "Type Unicode text (supports Chinese and English directly) into the currently focused desktop input. Automatically blocks accidental typing into Apple Pi's own window unless allowSelfWindow is true.",
      parameters: Type.Object({
        text: Type.String({ description: "Text to type" }),
        pressEnter: Type.Optional(Type.Boolean({ description: "Press Enter after typing (default: false)" })),
        allowSelfWindow: Type.Optional(Type.Boolean({ description: "Allow typing even if Apple Pi itself is foreground (default: false)" })),
      }),
      execute: async (id, params) => asTextResult(await execute("type", params, id)),
    }),
    defineTool({
      name: "cua_hotkey",
      label: "按下桌面快捷键",
      description: "Press a keyboard key or hotkey combination such as 'Enter', 'Escape', 'Ctrl+C', 'Ctrl+V', 'Alt+Tab', 'Win+R'.",
      parameters: Type.Object({
        keys: Type.String({ description: "Key or '+'-separated key combo, e.g. 'Ctrl+S', 'Alt+F4', 'Enter', 'Tab'" }),
      }),
      execute: async (id, params) => asTextResult(await execute("hotkey", params, id)),
    }),
    defineTool({
      name: "cua_list_windows",
      label: "查看桌面窗口列表",
      description: "List top-level Windows desktop windows including tray-hidden background apps (such as WeChat/Weixin, QQ, DingTalk) with title, processName, hwnd, isVisible, isTrayHidden, and bounds.",
      parameters: Type.Object({
        includeHidden: Type.Optional(Type.Boolean({ description: "Include tray-minimized / background app windows (default: true)" })),
      }),
      execute: async (id, params) => asTextResult(await execute("listWindows", params ?? {}, id)),
    }),
    defineTool({
      name: "cua_focus_window",
      label: "切换桌面窗口",
      description: "Restore and bring a target Windows desktop app to the foreground by Chinese/English title, processName (e.g. 'Weixin', '微信', 'chrome'), or hwnd. Automatically wakes tray-minimized background apps.",
      parameters: Type.Object({
        title: Type.Optional(Type.String({ description: "Window title or common Chinese/English app name (e.g. '微信', 'Chrome')" })),
        processName: Type.Optional(Type.String({ description: "Process name (with or without .exe, e.g. 'Weixin', 'WeChat', 'chrome')" })),
        hwnd: Type.Optional(Type.String({ description: "Exact window handle from cua_list_windows" })),
      }),
      execute: async (id, params) => asTextResult(await execute("focusWindow", params, id)),
    }),
    defineTool({
      name: "cua_wait",
      label: "等待界面响应",
      description: "Wait 100-5000ms for a desktop application, animation, or window transition to finish before taking the next screenshot.",
      parameters: Type.Object({
        ms: Type.Optional(Type.Number({ description: "Milliseconds to wait (100-5000, default 800)" })),
      }),
      execute: async (id, params) => asTextResult(await execute("wait", params, id)),
    }),
  ];
}
