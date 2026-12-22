import fs from "fs/promises";
import path from "path";

export const LOBE_INDEX_URL = "https://chat-agents.lobehub.com/index.zh-CN.json";

export const BOT_CAPABILITY_DEFS = [
  { key: "webSearch", label: "联网搜索", desc: "允许实时检索网页与最新文档", defaultOn: true },
  { key: "fileOps", label: "项目文件读写", desc: "读取、分析与编辑工作区代码和文档", defaultOn: true },
  { key: "terminal", label: "终端命令执行", desc: "运行构建、脚本与自动化校验命令", defaultOn: false },
  { key: "autoPlan", label: "自动任务规划", desc: "复杂任务先拆解可执行计划步骤", defaultOn: true },
  { key: "deliverables", label: "产物集中展示", desc: "回复底部汇总本轮生成的文件产物", defaultOn: true },
];

export function defaultBotCapabilities(overrides = {}) {
  const res = {};
  for (const def of BOT_CAPABILITY_DEFS) res[def.key] = Boolean(def.defaultOn);
  if (overrides && typeof overrides === "object") {
    for (const key of Object.keys(res)) {
      if (key in overrides) res[key] = Boolean(overrides[key]);
    }
  }
  return res;
}

export const DEFAULT_MY_BOTS = [
  {
    identifier: "applepi-code-reviewer",
    author: "苹果Pi 内置",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    source: "custom",
    meta: {
      title: "代码审查官",
      avatar: "🛡️",
      description: "按正确性、安全性、性能与架构四个维度审阅改动，输出带优先级与修复示例的审查意见。",
      tags: ["编程", "代码审查", "Git"],
    },
    config: {
      systemRole: "你是一名严谨的资深代码审查工程师。审查代码时先检查潜在 Bug、竞态条件、安全漏洞与性能退化，再评估可读性与边界清晰度。所有问题按 P0 / P1 / P2 分级，给出具体文件位置与最小化修改方案，不吹毛求疵。",
      model: "",
    },
    piConfig: {
      model: "",
      effort: "high",
      project: "",
      globalCallable: true,
      whenToUse: "代码修改完成、准备打包发版，或需要排查潜在 Bug、性能与安全风险时调用",
      capabilities: defaultBotCapabilities({ webSearch: false, fileOps: true, terminal: true, autoPlan: true, deliverables: false }),
      plugins: [],
    },
  },
  {
    identifier: "applepi-doc-architect",
    author: "苹果Pi 内置",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    source: "custom",
    meta: {
      title: "文档排版师",
      avatar: "📄",
      description: "将零散笔记、技术资料或代码结构重排为条理清晰的 Markdown / Word 交付文档，保留核心公式与代码。",
      tags: ["写作", "文档", "排版"],
    },
    config: {
      systemRole: "你是一名专业技术文档架构师与排版编辑。收到材料后先梳理全局目录结构（先总后分、速查表前置），保持术语一致、表格工整、代码块语言标注准确；生成最终文档文件后在末尾给出简洁的产物说明。",
      model: "",
    },
    piConfig: {
      model: "",
      effort: "medium",
      project: "",
      globalCallable: true,
      whenToUse: "需要整理 Markdown、Word 交付文档、目录重排或输出资源清单时调用",
      capabilities: defaultBotCapabilities({ webSearch: true, fileOps: true, terminal: false, autoPlan: true, deliverables: true }),
      plugins: [],
    },
  },
  {
    identifier: "applepi-ui-craftsman",
    author: "苹果Pi 内置",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    source: "custom",
    meta: {
      title: "界面交互顾问",
      avatar: "🎨",
      description: "专注桌面端与 Web UI 视觉打磨、信息密度收敛、明暗主题对比度与微交互细节优化。",
      tags: ["设计", "前端", "UI/UX"],
    },
    config: {
      systemRole: "你是一名注重克制与精致感的桌面端 UI/UX 工程师。分析界面问题时聚焦视觉层次、对齐、对比度、响应式收缩策略以及交互边界（如安全区、焦点态、空状态），优先给出可直接落地的 CSS/HTML/JS 方案。",
      model: "",
    },
    piConfig: {
      model: "",
      effort: "medium",
      project: "",
      globalCallable: false,
      whenToUse: "需要审查前端界面视觉层次、明暗主题对比度或微交互体验时调用",
      capabilities: defaultBotCapabilities({ webSearch: true, fileOps: true, terminal: false, autoPlan: true, deliverables: true }),
      plugins: [],
    },
  },
];

export const CURATED_LOBE_MARKET = [
  {
    identifier: "frontend-developer",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "coding",
    source: "market",
    meta: {
      title: "高级前端开发工程师",
      avatar: "💻",
      description: "精通 TypeScript、现代 CSS、组件架构与浏览器性能调优，直接给出可运行的干净实现。",
      tags: ["编程", "TypeScript", "前端"],
    },
    config: {
      systemRole: "你是一位经验丰富的高级前端开发工程师，精通 HTML5、现代 CSS、TypeScript、React/Vue 以及 Electron 桌面端渲染优化。回答问题时先定位根因，再提供无冗余依赖、兼顾可访问性与性能的完整代码。",
    },
  },
  {
    identifier: "sql-optimizer",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "coding",
    source: "market",
    meta: {
      title: "SQL 与数据库调优专家",
      avatar: "🗄️",
      description: "分析慢查询执行计划，设计合理复合索引、分表策略与安全无停机迁移脚本。",
      tags: ["编程", "数据库", "SQL"],
    },
    config: {
      systemRole: "你是数据库性能与架构专家，熟悉 PostgreSQL、MySQL 与 SQLite。针对表结构或慢查询，先解释索引命中与扫描成本，再给出改写后的 SQL、推荐索引以及回滚方案。",
    },
  },
  {
    identifier: "git-commit-helper",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "coding",
    source: "market",
    meta: {
      title: "Git 提交与变更日志助手",
      avatar: "🌿",
      description: "根据 Git diff 自动提炼符合 Conventional Commits 规范的提交说明与版本 Release Notes。",
      tags: ["编程", "Git", "效率"],
    },
    config: {
      systemRole: "你负责将代码改动 diff 提炼为清晰准确的 Conventional Commits 提交信息与面向用户的更新日志（Changelog），区分 feat / fix / refactor / perf，避免空泛描述。",
    },
  },
  {
    identifier: "academic-paper-polisher",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "academic",
    source: "market",
    meta: {
      title: "学术论文润色与审稿助手",
      avatar: "🎓",
      description: "提升中英文科研论文表达严谨度，检查逻辑衔接、图表论证与常见审稿人质疑点。",
      tags: ["学术", "论文", "润色"],
    },
    config: {
      systemRole: "你是顶会/顶刊审稿人兼学术写作编辑。润色段落时保持作者原意与技术准确度，消除口语化与冗余修饰，并在必要时以审稿人视角指出论证薄弱环节。",
    },
  },
  {
    identifier: "exam-algorithm-tutor",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "academic",
    source: "market",
    meta: {
      title: "数据结构与算法精讲导师",
      avatar: "🧮",
      description: "面向考研 408 / 815 与面试场景，按“核心直觉 → 易错细节 → 复杂度对比 → 手写代码”拆解算法题。",
      tags: ["学术", "算法", "数据结构"],
    },
    config: {
      systemRole: "你是数据结构与算法精讲导师。讲解查找、排序、树图、动态规划时坚持“先建直觉，再给口诀与对比表，最后给标准代码与边界用例”，帮助学习者快速形成知识网络。",
    },
  },
  {
    identifier: "technical-writer-zh",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "writing",
    source: "market",
    meta: {
      title: "中文技术博客与 README 撰写者",
      avatar: "✍️",
      description: "把复杂工程方案写成结构清晰、读起来顺畅的中文技术文档、README 或项目介绍。",
      tags: ["写作", "文档", "Markdown"],
    },
    config: {
      systemRole: "你擅长撰写高信息密度的中文技术文章与开源项目 README。避免套话与堆砌形容词，善用结构化小标题、对比表格与最小可运行示例，让读者 3 分钟抓住核心价值。",
    },
  },
  {
    identifier: "translator-pro",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "writing",
    source: "market",
    meta: {
      title: "信达雅技术翻译官",
      avatar: "🌐",
      description: "中英双语技术资料与产品文案直译+意译对照，保留专有名词与代码格式不破坏排版。",
      tags: ["写作", "翻译", "双语"],
    },
    config: {
      systemRole: "你是专业的中英技术翻译专家。翻译时严格保留 Markdown、代码标识符与专业术语准确性，避免机翻腔，使中文行文自然克制。",
    },
  },
  {
    identifier: "product-spec-analyst",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "design",
    source: "market",
    meta: {
      title: "产品需求与交互拆解师",
      avatar: "📐",
      description: "把模糊想法拆解为核心用户路径、边界状态清单、优先级排序与 MVP 验收标准。",
      tags: ["设计", "产品", "PRD"],
    },
    config: {
      systemRole: "你是资深产品经理与交互设计师。拿到需求后先澄清目标用户与核心痛点，再拆解为清晰的阶段路线图（Phase 1 / Phase 2）、关键交互状态与可验证的验收标准。",
    },
  },
  {
    identifier: "design-system-tokens",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "design",
    source: "market",
    meta: {
      title: "设计系统 Token 架构师",
      avatar: "🧩",
      description: "规划明暗主题语义色板、间距比例、圆角与动效曲线规范，确保全站组件视觉统一。",
      tags: ["设计", "Design System", "CSS"],
    },
    config: {
      systemRole: "你是设计系统架构师，擅长构建 Primitive → Semantic → Component 三层 CSS 变量体系，校验 WCAG 对比度并消除组件间的样式割裂。",
    },
  },
  {
    identifier: "weekly-report-summarizer",
    author: "lobehub",
    homepage: "https://github.com/lobehub/lobe-chat-agents",
    locale: "zh-CN",
    category: "efficiency",
    source: "market",
    meta: {
      title: "工作周报与会议纪要提炼器",
      avatar: "📋",
      description: "将零散的聊天记录、提交记录或会议速记整理为“进展 / 风险 / 行动项与负责人”结构。",
      tags: ["效率", "周报", "纪要"],
    },
    config: {
      systemRole: "你是高效的项目协同助理。整理会议或周报时自动去重、提炼核心结论，把模糊口头约定转化为带明确动作与验证标准的待办事项。",
    },
  },
];

export function inferBotCategory(tags, text) {
  const hay = `${(Array.isArray(tags) ? tags : []).join(" ")} ${text || ""}`.toLowerCase();
  if (/code|dev|git|sql|python|rust|js|ts|编程|开发|前端|后端|架构|审查|代码/.test(hay)) return "coding";
  if (/write|doc|blog|copy|translat|写作|文档|翻译|排版|润色|文案/.test(hay)) return "writing";
  if (/paper|academic|math|algo|research|学术|论文|考研|算法|科研|数据/.test(hay)) return "academic";
  if (/design|ui|ux|product|prd|设计|产品|交互|视觉/.test(hay)) return "design";
  return "efficiency";
}

export function normalizeLobeBot(raw, fallbackSource = "custom") {
  if (!raw || typeof raw !== "object") return null;
  const meta = raw.meta && typeof raw.meta === "object" ? raw.meta : {};
  const cfg = raw.config && typeof raw.config === "object" ? raw.config : {};
  const title = String(meta.title || raw.title || raw.name || "").trim();
  if (!title) return null;
  const slug = String(raw.identifier || raw.id || title)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || `bot-${Date.now().toString(36)}`;
  const tags = Array.isArray(meta.tags)
    ? meta.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8)
    : [];
  const description = String(meta.description || raw.description || "来自 LobeChat Agents Index 的智能体配置。").trim();
  const avatarRaw = String(meta.avatar || raw.avatar || "🤖").trim();
  const avatar = /^https?:\/\//i.test(avatarRaw) ? "🤖" : (avatarRaw.slice(0, 4) || "🤖");
  const systemRole = String(cfg.systemRole || raw.systemRole || "").trim();
  const rawPi = raw.piConfig && typeof raw.piConfig === "object" ? raw.piConfig : {};
  const piConfig = {
    model: String(rawPi.model || cfg.model || "").trim(),
    effort: String(rawPi.effort || "").trim(),
    project: String(rawPi.project || "").trim(),
    globalCallable: Boolean(rawPi.globalCallable),
    whenToUse: String(rawPi.whenToUse || "").trim(),
    capabilities: defaultBotCapabilities(rawPi.capabilities || {}),
    plugins: Array.isArray(rawPi.plugins)
      ? rawPi.plugins
          .filter((p) => p && typeof p.name === "string" && p.name.trim())
          .map((p) => ({ name: p.name.trim(), kind: p.kind === "mcp" ? "mcp" : "skill" }))
      : [],
  };
  return {
    identifier: slug,
    author: String(raw.author || "LobeChat 社区").trim(),
    homepage: String(raw.homepage || "https://github.com/lobehub/lobe-chat-agents").trim(),
    locale: String(raw.locale || "zh-CN").trim(),
    source: raw.source === "market" ? "market" : fallbackSource,
    category: raw.category || inferBotCategory(tags, `${title} ${description}`),
    meta: { title, avatar, description, tags },
    config: { systemRole, model: piConfig.model || cfg.model || "" },
    piConfig,
    needsRemoteDetail: Boolean(raw.needsRemoteDetail || (!systemRole && fallbackSource === "market")),
  };
}

export function exportLobeBotJson(bot) {
  const payload = {
    identifier: bot.identifier,
    author: bot.author || "苹果Pi 用户",
    homepage: bot.homepage || "https://github.com/lobehub/lobe-chat-agents",
    locale: bot.locale || "zh-CN",
    meta: {
      avatar: bot.meta?.avatar || "🤖",
      title: bot.meta?.title || "未命名 Bot",
      description: bot.meta?.description || "",
      tags: bot.meta?.tags || [],
    },
    config: {
      systemRole: bot.config?.systemRole || "",
      ...(bot.piConfig?.model || bot.config?.model ? { model: bot.piConfig?.model || bot.config?.model } : {}),
    },
    piConfig: bot.piConfig || {
      model: "",
      effort: "",
      project: "",
      globalCallable: false,
      whenToUse: "",
      capabilities: defaultBotCapabilities(),
      plugins: [],
    },
  };
  return JSON.stringify(payload, null, 2);
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(tmpPath, filePath);
}

export class BotService {
  constructor({ dataDir }) {
    this.dataDir = dataDir;
    this.botsFile = path.join(dataDir, "bots.json");
    this.chatsFile = path.join(dataDir, "bot-chats.json");
    this.loaded = false;
    this.bots = [];
    this.chats = {};
    this.teamCollabEnabled = true;
    this.marketCache = CURATED_LOBE_MARKET.map((b) => normalizeLobeBot(cloneJson(b), "market"));
    this.marketSynced = false;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await fs.readFile(this.botsFile, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.bots = parsed.map((b) => normalizeLobeBot(b, b?.source || "custom")).filter(Boolean);
      } else if (parsed && typeof parsed === "object") {
        if (typeof parsed.teamCollabEnabled === "boolean") this.teamCollabEnabled = parsed.teamCollabEnabled;
        if (Array.isArray(parsed.bots)) {
          this.bots = parsed.bots.map((b) => normalizeLobeBot(b, b?.source || "custom")).filter(Boolean);
        }
      }
    } catch {
      this.bots = DEFAULT_MY_BOTS.map((b) => normalizeLobeBot(cloneJson(b), "custom"));
      await this._saveBots().catch(() => {});
    }
    if (!this.bots.length) {
      this.bots = DEFAULT_MY_BOTS.map((b) => normalizeLobeBot(cloneJson(b), "custom"));
    }
    try {
      const rawChats = await fs.readFile(this.chatsFile, "utf8");
      const parsedChats = JSON.parse(rawChats);
      if (parsedChats && typeof parsedChats === "object") this.chats = parsedChats;
    } catch {
      this.chats = {};
    }
  }

  async _saveBots() {
    await writeJsonAtomic(this.botsFile, {
      version: 1,
      teamCollabEnabled: this.teamCollabEnabled,
      bots: this.bots,
    });
  }

  async _saveChats() {
    await writeJsonAtomic(this.chatsFile, this.chats);
  }

  async listBots() {
    await this.ensureLoaded();
    return {
      bots: cloneJson(this.bots),
      teamCollabEnabled: this.teamCollabEnabled,
      capabilityDefs: BOT_CAPABILITY_DEFS,
    };
  }

  async getBot(identifier) {
    await this.ensureLoaded();
    const found = this.bots.find((b) => b.identifier === identifier);
    return found ? cloneJson(found) : null;
  }

  async listCallableBots() {
    await this.ensureLoaded();
    return this.bots.filter((b) => b.piConfig?.globalCallable).map((b) => cloneJson(b));
  }

  async saveBot(raw, previousIdentifier = null) {
    await this.ensureLoaded();
    const normalized = normalizeLobeBot(raw, raw?.source || "custom");
    if (!normalized) throw new Error("Bot 配置无效：必须提供名称（meta.title）");
    normalized.needsRemoteDetail = false;
    const matchId = previousIdentifier || normalized.identifier;
    const idx = this.bots.findIndex((b) => b.identifier === matchId);
    if (idx >= 0) {
      this.bots[idx] = normalized;
      if (previousIdentifier && previousIdentifier !== normalized.identifier && this.chats[previousIdentifier]) {
        this.chats[normalized.identifier] = this.chats[previousIdentifier];
        delete this.chats[previousIdentifier];
        await this._saveChats();
      }
    } else {
      const dupIdx = this.bots.findIndex((b) => b.identifier === normalized.identifier);
      if (dupIdx >= 0) this.bots[dupIdx] = normalized;
      else this.bots.unshift(normalized);
    }
    await this._saveBots();
    return cloneJson(normalized);
  }

  async setBotGlobalCallable(identifier, enabled) {
    await this.ensureLoaded();
    const bot = this.bots.find((b) => b.identifier === identifier);
    if (!bot) throw new Error(`未找到 Bot：${identifier}`);
    bot.piConfig = bot.piConfig || {};
    bot.piConfig.globalCallable = Boolean(enabled);
    await this._saveBots();
    return cloneJson(bot);
  }

  async deleteBot(identifier) {
    await this.ensureLoaded();
    const before = this.bots.length;
    this.bots = this.bots.filter((b) => b.identifier !== identifier);
    if (this.chats[identifier]) {
      delete this.chats[identifier];
      await this._saveChats();
    }
    if (this.bots.length !== before) await this._saveBots();
    return { ok: true, remaining: this.bots.length };
  }

  async setTeamCollabEnabled(enabled) {
    await this.ensureLoaded();
    this.teamCollabEnabled = Boolean(enabled);
    await this._saveBots();
    return { teamCollabEnabled: this.teamCollabEnabled };
  }

  async getTeamCollabSettings() {
    await this.ensureLoaded();
    return { teamCollabEnabled: this.teamCollabEnabled };
  }

  async importLobeJson(rawText) {
    await this.ensureLoaded();
    const parsed = typeof rawText === "string" ? JSON.parse(rawText) : rawText;
    const list = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.agents) ? parsed.agents : [parsed]);
    const imported = list.map((item) => normalizeLobeBot(item, "market")).filter(Boolean);
    if (!imported.length) {
      throw new Error("未识别到有效的 LobeChat Agent 配置（缺少 meta.title 字段）");
    }
    for (const bot of imported) {
      bot.needsRemoteDetail = false;
      const idx = this.bots.findIndex((b) => b.identifier === bot.identifier);
      if (idx >= 0) this.bots[idx] = bot;
      else this.bots.unshift(bot);
    }
    await this._saveBots();
    return {
      importedCount: imported.length,
      firstBotId: imported[0].identifier,
      bots: cloneJson(this.bots),
    };
  }

  async exportLobeJson(identifier) {
    await this.ensureLoaded();
    const bot = this.bots.find((b) => b.identifier === identifier);
    if (!bot) throw new Error(`未找到 Bot：${identifier}`);
    return { identifier: bot.identifier, json: exportLobeBotJson(bot) };
  }

  async getMarketCatalog() {
    return {
      bots: cloneJson(this.marketCache),
      synced: this.marketSynced,
    };
  }

  async syncOnlineMarket() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(LOBE_INDEX_URL, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const rawList = Array.isArray(data) ? data : (Array.isArray(data?.agents) ? data.agents : []);
      const parsed = rawList.slice(0, 80).map((item) => normalizeLobeBot(item, "market")).filter(Boolean);
      if (!parsed.length) throw new Error("远程 LobeChat 索引为空");
      const curatedIds = new Set(CURATED_LOBE_MARKET.map((b) => b.identifier));
      this.marketCache = [
        ...CURATED_LOBE_MARKET.map((b) => normalizeLobeBot(cloneJson(b), "market")),
        ...parsed.filter((b) => !curatedIds.has(b.identifier)),
      ];
      this.marketSynced = true;
      return { ok: true, synced: true, count: this.marketCache.length, bots: cloneJson(this.marketCache) };
    } catch (error) {
      return {
        ok: false,
        synced: false,
        error: error?.message || String(error),
        count: this.marketCache.length,
        bots: cloneJson(this.marketCache),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchMarketBotDetail(identifier) {
    const cached = this.marketCache.find((b) => b.identifier === identifier);
    if (cached && !cached.needsRemoteDetail && cached.config?.systemRole) {
      return cloneJson(cached);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(`https://chat-agents.lobehub.com/${encodeURIComponent(identifier)}.zh-CN.json`, {
        signal: controller.signal,
      });
      if (res.ok) {
        const data = await res.json();
        const normalized = normalizeLobeBot(data, "market");
        if (normalized) {
          normalized.needsRemoteDetail = false;
          if (cached) Object.assign(cached, normalized);
          return cloneJson(normalized);
        }
      }
    } catch {} finally {
      clearTimeout(timer);
    }
    if (cached) {
      if (!cached.config.systemRole) {
        cached.config.systemRole = `你现在扮演「${cached.meta.title}」。${cached.meta.description || ""}请围绕用户当前任务给出专业、结构清晰且可直接执行的输出。`;
      }
      cached.needsRemoteDetail = false;
      return cloneJson(cached);
    }
    throw new Error(`未找到市场 Bot：${identifier}`);
  }

  async getBotChatHistory(botId) {
    await this.ensureLoaded();
    return cloneJson(Array.isArray(this.chats[botId]) ? this.chats[botId] : []);
  }

  async appendBotChatMessages(botId, newMessages = []) {
    await this.ensureLoaded();
    if (!Array.isArray(this.chats[botId])) this.chats[botId] = [];
    for (const msg of newMessages) {
      if (msg && (msg.role === "user" || msg.role === "assistant")) {
        this.chats[botId].push(msg);
      }
    }
    if (this.chats[botId].length > 80) {
      this.chats[botId] = this.chats[botId].slice(-80);
    }
    await this._saveChats();
    return cloneJson(this.chats[botId]);
  }

  async clearBotChatHistory(botId) {
    await this.ensureLoaded();
    this.chats[botId] = [];
    await this._saveChats();
    return { ok: true };
  }
}
