/**
 * 自动化工具按需路由（CUA 桌面操控 13 工具 + 内置浏览器自动化工具）
 * 目的：常规代码/文档/问答轮次不注入重型桌面与浏览器工具 Schema，大幅缩小首轮 Prompt 体量并降低首字延迟；
 * 当用户意图明确涉及桌面/网页操控，或模型主动调用轻量入口工具 activate_automation_tools 时立即展开并在本会话粘性保持。
 */

import { CUA_TOOL_NAMES } from "./cua-tools.js";

const DEFAULT_CUA_GUIDE = "优先调用 cua_list_windows / cua_focus_window / cua_ui_tree / cua_ui_act / cua_batch 高效完成桌面操作，仅在 UIA 定位不到控件时再截图点击。";

export const ACTIVATE_AUTOMATION_TOOLS_NAME = "activate_automation_tools";

const DESKTOP_INTENT_PATTERN = /(?:操控电脑|控制电脑|桌面操控|电脑操控|屏幕截图|截屏|截图|桌面|窗口|托盘|鼠标|点击|双击|右键|拖拽|滚轮|快捷键|热键|打开软件|打开应用|启动软件|切换窗口|微信|企业微信|wechat|weixin|\bqq\b|钉钉|飞书|网易云|音乐播放器|音量|桌面端|\bcua\b|\bgui\b|ui\s*automation)/i;

const BROWSER_INTENT_PATTERN = /(?:https?:\/\/|浏览器|网页|网站|页面|打开网址|访问网站|登录网站|网页搜索|抓网页|爬网页|点网页|内置浏览器|小红书|知乎|b站|bilibili|淘宝|京东|抖音|微博|github\.com|chatgpt\.com|\bbrowser\b|\bwebpage\b|\bwebsite\b)/i;

export function detectAutomationToolNeeds(text = "", { cuaEnabled = true, hasBrowserTools = true } = {}) {
  const raw = String(text ?? "");
  return {
    desktop: Boolean(cuaEnabled) && DESKTOP_INTENT_PATTERN.test(raw),
    browser: Boolean(hasBrowserTools) && BROWSER_INTENT_PATTERN.test(raw),
  };
}

export function isCuaToolName(name) {
  return CUA_TOOL_NAMES.has(name);
}

export function createActivateAutomationToolsTool({ onActivate, isCuaEnabled = () => true, cuaSystemPrompt = DEFAULT_CUA_GUIDE } = {}) {
  return {
    name: ACTIVATE_AUTOMATION_TOOLS_NAME,
    label: "启用自动化工具",
    description:
      "按需启用重型自动化工具集。仅当任务需要操控 Windows 桌面软件（desktop：截图、UI 树、点击、输入、热键、窗口切换）或操控内置浏览器（browser：打开网页、点击元素、表单填写、提取页面）时调用一次；调用后对应工具立即可用。",
    parameters: {
      type: "object",
      properties: {
        toolkit: {
          type: "string",
          enum: ["desktop", "browser", "both"],
          description: "要启用的工具集：desktop（桌面/CUA）、browser（内置浏览器）或 both（两者）。",
        },
        reason: {
          type: "string",
          description: "简短说明为什么需要启用该自动化工具集。",
        },
      },
      required: ["toolkit"],
      additionalProperties: false,
    },
    async execute(_callId, params = {}) {
      const toolkit = String(params?.toolkit || "").trim().toLowerCase();
      const wantDesktop = (toolkit === "desktop" || toolkit === "both") && Boolean(isCuaEnabled());
      const wantBrowser = toolkit === "browser" || toolkit === "both";
      const activated = await onActivate?.({ desktop: wantDesktop, browser: wantBrowser }) ?? {
        desktop: wantDesktop,
        browser: wantBrowser,
        tools: [],
      };
      const parts = [];
      if (activated.desktop) {
        parts.push("已启用 Windows 桌面操控（CUA）工具集。请遵循以下规范：\n" + (cuaSystemPrompt || DEFAULT_CUA_GUIDE));
      } else if (toolkit === "desktop" && !isCuaEnabled()) {
        parts.push("CUA 桌面操控当前已在设置中关闭，无法启用桌面操控工具。");
      }
      if (activated.browser) {
        parts.push("已启用内置浏览器 CDP 自动化工具集（browser_open / browser_inspect / browser_click / browser_type / browser_press_key / browser_scroll / browser_screenshot），全部在后台通过原生 CDP 执行，不会抢物理鼠标或窗口焦点。请先调用 browser_inspect 获取元素引用（e1, e2...），再执行交互。");
      }
      if (Array.isArray(activated.tools) && activated.tools.length) {
        parts.push(`当前可用自动化工具：${activated.tools.join(", ")}`);
      }
      return {
        content: [{ type: "text", text: parts.join("\n\n") || "未启用任何自动化工具。" }],
        details: activated,
      };
    },
  };
}
