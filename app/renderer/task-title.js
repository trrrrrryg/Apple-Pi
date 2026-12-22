// Per-turn signals stay in memory. Persist only the short title and its ownership.
function label(value) {
  if (typeof value !== "string") return "";
  const text = value.slice(0, 512).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/[*#\x60]/g, "").replace(/\s+/g, " ").trim().replace(/[。！？.!?，,；;：:]+$/, "");
  if (!text || /[\\/<>{}|]|(?:secret|password|token|api[_-]?key|密钥|密码)\s*[:=]|(?:sk-|ghp_|Bearer\s+)[\w-]{6,}/i.test(text)) return "";
  if (/^(?:git|npm|pip3?|pnpm|yarn|curl|ssh|powershell|pwsh|cmd|python3?|node|bash)\s+\S|(?:^|\s)--?[\w-]+(?:\s|=)|\b[\w.-]+@[\w.-]+\.\w+/i.test(text)) return "";
  if (/^(?:继续|好的?|你好|收到|已完成|已处理|完成任务|处理任务|执行任务|执行计划|当前任务|新建任务|新对话|任务计划|任务执行|谢谢|OK)$/i.test(text)) return "";
  return Array.from(text).slice(0, 26).join("").trim();
}

function fileName(value) {
  return typeof value === "string" ? label(value.split(/[\\/]/).pop()) : "";
}

export function provisionalTitle(text, attachment) {
  const parts = String(text || "").slice(0, 500).split(/[。！？\n，,；;]/);
  for (const part of parts) {
    const goal = label(part.trim().replace(/^(?:(?:请你|请|能否|可以|麻烦你|帮我|给我|我想要?|我需要|现在|直接|一下)\s*)+/, ""));
    if (goal && goal.length >= 3) return goal;
  }
  return fileName(attachment) || "新对话";
}

function operation(name, args) {
  if (name === "write" || name === "edit") {
    const file = fileName(args?.path ?? args?.file_path);
    if (!file) return;
    const document = /\.(?:docx?|xlsx?|pptx?|pdf|md|csv|html?|txt|png|jpe?g|svg|gif|mp4)$/i.test(file);
    return { priority: document ? 75 : 45, title: (name === "write" ? "生成 " : "修改 ") + file };
  }
  if (name === "bash" && typeof args?.command === "string") {
    // Only keep a repository name, never shell text, URL credentials or arguments.
    const command = args.command.slice(0, 4096);
    const repo = command.match(/\bgit\s+clone\s+(?:--?\S+\s+)*["']?(?:https?:\/\/|git@)[^\s"']*\/([\w.-]+)(?=["'\s?#;&]|$)/i)?.[1]?.replace(/\.git$/i, "");
    const install = /\b(?:(?:pip3?|npm|pnpm|yarn|uv)\s+(?:install|ci|sync)|dotnet\s+(?:restore|build)|cargo\s+build)\b/i.test(command);
    if (repo || install) return { repo, install };
  }
}

// A tool start is only a proposal. Wait for its matching successful result.
export class TaskTitle {
  #pending = new Map();
  #best = "";
  #priority = 0;
  #repo = "";
  #install = false;

  #offer(value, priority) {
    const title = label(value);
    if (title && priority > this.#priority) {
      this.#priority = priority;
      this.#best = title;
    }
  }

  plan(update) {
    if (!update.toolCallId || !["create","replan"].includes(update.action)) return;
    const title = label(update.taskTitle);
    if (title) {
      this.#best = title;
      this.#priority = 100;
      return title;
    }
    const steps = update.items ?? update.plan?.items ?? [];
    for (const step of steps) {
      const text = step.text?.trim();
      if (text && /^(?:制作|生成|编写|导出|整理|修复|优化|实现|设计|重构|部署|安装|配置|搭建|开发|构建|转换|添加)/.test(text)) this.#offer(text, 65);
    }
  }

  start(id, name, args) {
    const op = operation(name, args);
    if (id && op) this.#pending.set(id, op);
  }

  result(message) {
    const op = this.#pending.get(message.toolCallId);
    this.#pending.delete(message.toolCallId);
    if (!op || message.isError || message.applePiExecuted === false) return;
    if (op.repo) this.#repo = op.repo;
    if (op.install) this.#install = true;
    if (this.#repo) this.#offer((this.#install ? "安装并配置 " : "克隆 ") + this.#repo, this.#install ? 90 : 80);
    if (op.title) this.#offer(op.title, op.priority);
    // Show a recognized deliverable while work continues. Weaker signals wait for completion.
    if (this.#priority >= 75) return this.#best;
  }

  reply(content) {
    const text = Array.isArray(content) ? content.find(p => p.type === "text")?.text : content;
    if (typeof text !== "string") return;
    const lead = text.trim().slice(0, 300);
    const heading = lead.match(/^#{1,4}\s+([^\n]+)/)?.[1] ?? lead.match(/^\*\*([^*\n]{3,36})\*\*/)?.[1];
    if (heading && !/^(?:总结|结论|结果|说明|验证结果|修改内容|执行结果|主要问题|下一步|完成情况|已完成)/.test(heading)) this.#offer(heading, 60);
    const action = lead.match(/^(?:我)?(?:已经|已)(?:成功)?(生成|创建|编写|导出|整理|修复|优化|实现|设计|部署|安装|配置|搭建|重构|完成)(?:了)?\s*([^，。！；：\n]+)/);
    if (action && action[2].trim().length >= 3) this.#offer((action[1] === "完成" ? "" : action[1]) + action[2], 55);
  }

  get title() { return this.#best; }
}
