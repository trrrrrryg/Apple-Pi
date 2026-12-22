import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TEAM_REPLY_GUIDANCE } from './reply-style.js';

export const BOT_INVOKE_TOOL_NAME = "invoke_bot";

export function isBotTool(name) {
  return name === BOT_INVOKE_TOOL_NAME;
}

/**
 * Build a concise prompt directive listing all currently callable specialist Bots.
 * Only exposes id, title, and trigger scenario so the parent context stays lean.
 */
export function createBotCollaborationConstraint(callableBots = []) {
  if (!Array.isArray(callableBots) || !callableBots.length) return "";
  const lines = callableBots.map((bot) => {
    const title = bot.meta?.title || bot.identifier;
    const when = (bot.piConfig?.whenToUse || bot.meta?.description || "").replace(/\s+/g, " ").trim();
    const tags = Array.isArray(bot.meta?.tags) && bot.meta.tags.length ? ` [${bot.meta.tags.slice(0, 3).join("/")}]` : "";
    return `- botId="${bot.identifier}" (${title}${tags}): ${when || "按角色专长协作处理子任务"}`;
  });
  return [
    "",
    "<team_collaboration_mode>",
    "当前任务已开启「智能体团队协作」。你可以使用 `invoke_bot` 工具将适合的子任务委派给以下已创建的专家 Bot，它们会使用各自配置的专属模型与提示词独立完成并返回结果：",
    ...lines,
    "使用准则：",
    "1. 当任务包含上述某个或多个 Bot 擅长的环节（如代码审查、文档排版、架构/UI 分析等）时，主动调用 `invoke_bot` 协作完成；简单问答无需强行调用。",
    "2. 委派 `task` 时给出清晰背景、目标文件与验收标准，并在收到 Bot 返回结果后综合整理再回复用户。",
    `3. ${TEAM_REPLY_GUIDANCE}`,
    "</team_collaboration_mode>",
  ].join("\n");
}

export function createBotTools({ listCallableBots, runSubBot }) {
  return [
    defineTool({
      name: BOT_INVOKE_TOOL_NAME,
      label: "调用协作 Bot",
      description: "Delegate a focused sub-task to a configured specialist Bot (Sub-Agent) enabled for team collaboration. The Bot runs in an isolated session with its own system prompt, model, and scoped capabilities, and returns its analysis or result.",
      promptSnippet: "invoke_bot - 唤醒已启用的专长 Bot 协同完成子任务",
      promptGuidelines: [
        "仅在当前任务开启团队协作且子任务匹配某个专家 Bot 专长时调用 invoke_bot。",
        "调用时必须传入准确的 botId 与清晰自包含的 task 描述；如需 Bot 检查特定文件，通过 contextFiles 列出路径。",
      ],
      executionMode: "parallel",
      parameters: Type.Object({
        botId: Type.String({ minLength: 1, maxLength: 120, description: "Target Bot identifier from the available team list" }),
        task: Type.String({ minLength: 1, maxLength: 4000, description: "Clear, self-contained instructions for the specialist Bot" }),
        contextFiles: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 12 })),
      }),
      execute: async (toolCallId, params, signal, onUpdate) => {
        const callable = await listCallableBots();
        const target = callable.find((b) => b.identifier === params.botId);
        if (!target) {
          const validIds = callable.map((b) => b.identifier).join(", ") || "（无可用 Bot）";
          throw new Error(`未找到可协作的 Bot "${params.botId}"。当前可用 botId: ${validIds}`);
        }
        const result = await runSubBot({
          bot: target,
          task: params.task,
          contextFiles: Array.isArray(params.contextFiles) ? params.contextFiles : [],
          toolCallId,
          signal,
          onUpdate,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          details: {
            botId: target.identifier,
            botTitle: target.meta?.title || target.identifier,
            botAvatar: target.meta?.avatar || "🤖",
            modelRef: result.modelRef || "",
            stepCount: result.steps?.length || 0,
          },
        };
      },
    }),
  ];
}
