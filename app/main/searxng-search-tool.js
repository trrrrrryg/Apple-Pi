import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const SEARCH_TIMEOUT_MS = 20_000;
const CATEGORIES = ["general", "images", "videos", "it", "news", "science", "files"];

function formatSearchResults(query, results) {
  if (!Array.isArray(results) || results.length === 0) {
    return `本地 SearXNG 未找到与“${query}”相关的网页结果。`;
  }
  return results
    .map((item, index) => {
      const result = item ?? {};
      const title = String(result.title || "未命名页面").trim();
      const url = String(result.url || "").trim();
      const content = String(result.content || "").trim().slice(0, 800);
      const date = result.publishedDate ? `发布: ${String(result.publishedDate).trim()}` : "";
      return [`${index + 1}. ${title}`, `链接: ${url}`, `摘要: ${content}`, date].filter(Boolean).join("\n");
    })
    .join("\n\n");
}

function createRequestSignal(signal) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("本地搜索超时")), SEARCH_TIMEOUT_MS);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return { signal: controller.signal, dispose: () => clearTimeout(timeout) };
}

function buildSearchUrl(baseUrl, params) {
  const query = new URLSearchParams({ q: params.query.trim(), format: "json" });
  if (params.language && params.language !== "all") query.set("language", params.language);
  if (params.time_range) query.set("time_range", params.time_range);
  if (params.category && params.category !== "general") query.set("categories", params.category);
  return `${baseUrl}/search?${query.toString()}`;
}

/**
 * The model is handed exactly one web search tool, so competing guidelines cannot
 * push it towards a quota-limited provider: the local SearXNG tool while it is
 * enabled, and the Tavily tool otherwise.
 */
export function chooseWebSearchTools({ webSearchEnabled = true, searxngEnabled = false, tavilyTool, searxngTool }) {
  if (!webSearchEnabled) return [];
  if (!searxngEnabled || !searxngTool) return tavilyTool ? [tavilyTool] : [];
  if (!tavilyTool) return [searxngTool];
  return [{ ...searxngTool, async execute(id, params, signal) {
    signal?.throwIfAborted();
    let failure;
    try {
      const result = await searxngTool.execute(id, params, signal);
      if (result.details?.resultCount !== 0 || !result.details?.unresponsiveEngines?.length) return result;
      failure = '本地搜索引擎未响应';
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      failure = error.message;
    }
    signal?.throwIfAborted();
    try {
      const result = await tavilyTool.execute(id, {
        query:params.query, max_results:params.max_results, time_range:params.time_range,
        topic:params.category === 'news' ? 'news' : undefined,
      }, signal);
      const note = ['本地搜索不可用，已使用 Tavily。'];
      if (params.language) note.push('备用搜索未限定语言。');
      if (params.category && !['general','news'].includes(params.category)) note.push('备用搜索未限定类别，请核实结果。');
      return {...result, content:[{type:'text',text:note.join('')}, ...result.content]};
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error(`${failure}。备用搜索失败：${error.message}`);
    }
  }}];
}

/** The base URL is resolved on every call so settings changes apply to the next search. */
export function createSearxngSearchTool(getBaseUrl) {
  let limitedUrl, retryAt = 0;
  return defineTool({
    name: "searxng_search",
    label: "本地搜索",
    description:
      "Search the live web through the local SearXNG metasearch engine (Bing, 360search, Yandex, bilibili, GitHub, ...). " +
      "Free and without quota limits. Use it for current facts, product documentation, news, and sources. Return cited links in the final answer.",
    promptSnippet: "searxng_search - 通过本地 SearXNG 元搜索获取实时网页结果",
    promptGuidelines: ["遇到时效性或需要核实的信息时，使用 searxng_search 联网搜索，并在回答中附上来源链接。"],
    executionMode: "parallel",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 500, description: "Search query" }),
      max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Maximum number of results, default 5" })),
      language: Type.Optional(Type.String({ description: "SearXNG language code such as zh-CN or en, default zh-CN" })),
      time_range: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")], {
        description: "Restrict results to a recent period",
      })),
      category: Type.Optional(
        Type.Union(CATEGORIES.map((category) => Type.Literal(category)), { description: "Result category, default general" })
      ),
    }),
    execute: async (_toolCallId, params, signal) => {
      const baseUrl = String(await getBaseUrl() || "").replace(/\/+$/, "");
      if (limitedUrl === baseUrl && Date.now() < retryAt) throw Error("本地搜索限流中");
      if (!baseUrl) throw new Error("本地 SearXNG 尚未配置：请在「设置 → 扩展与联网 → 联网搜索」中填写服务地址");
      const request = createRequestSignal(signal);
      const url = buildSearchUrl(baseUrl, { ...params, language: params.language || "zh-CN" });
      try {
        const response = await fetch(url, { headers: { Accept: "application/json" }, signal: request.signal });
        if (response.status === 429) {
          limitedUrl = baseUrl;
          retryAt = Date.now() + 60_000;
        }
        const body = await response.text();
        if (!response.ok) {
          if (response.status === 403) {
            throw new Error("SearXNG 拒绝 JSON 接口：请在 searxng/settings.yml 的 search.formats 中加入 json");
          }
          throw new Error(`SearXNG 搜索失败：HTTP ${response.status}`);
        }
        let payload = null;
        try {
          payload = JSON.parse(body);
        } catch {}
        if (!Array.isArray(payload?.results)) {
          throw new Error("SearXNG 返回的不是 JSON：请确认 searxng/settings.yml 的 search.formats 含 json，且地址指向 SearXNG 实例");
        }
        const all = Array.isArray(payload.results) ? payload.results : [];
        const limit = params.max_results ?? 5;
        const results = all.slice(0, limit);
        const unresponsive = Array.isArray(payload?.unresponsive_engines) ? payload.unresponsive_engines.map((entry) => entry?.[0]).filter(Boolean) : [];
        const text = formatSearchResults(params.query.trim(), results) + (unresponsive.length ? `\n\n（未响应的引擎：${unresponsive.join("、")}）` : "");
        return {
          content: [{ type: "text", text }],
          details: { provider: "searxng", resultCount: results.length, totalResults: all.length, unresponsiveEngines: unresponsive },
        };
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? new Error("本地搜索已停止");
        if (request.signal.aborted) throw new Error(`本地 SearXNG 搜索超时（${SEARCH_TIMEOUT_MS / 1000} 秒）`);
        const cause = error?.cause;
        if (cause && !String(error?.message).startsWith("SearXNG")) {
          throw new Error(`本地 SearXNG 未响应（${cause.code || cause.name || error.name}）：请在「设置 → 扩展与联网 → 联网搜索」中启动服务`);
        }
        throw error;
      } finally {
        request.dispose();
      }
    },
  });
}
