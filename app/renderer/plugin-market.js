import { marked } from "../node_modules/marked/lib/marked.esm.js";

// Keep documentation inert. Neither remote HTML nor URLs are inserted into the DOM.
function renderReadme(container, text) {
  const inline = tokens => (tokens || []).map(t => {
    if (t.type === "image" || t.type === "html") return "";
    return t.tokens ? inline(t.tokens) : t.text || "";
  }).join("");
  function block(tag, value) {
    if (!value?.trim()) return;
    const el = document.createElement(tag);
    el.textContent = value.trim();
    container.append(el);
  }
  try {
    for (const t of marked.lexer(text || "")) {
      if (t.type === "list") {
        for (const item of t.items) block("p", "• " + inline(item.tokens));
      } else if (t.type === "table") {
        for (const row of [t.header, ...t.rows]) block("p", row.map(cell=>inline(cell.tokens)).join("  ·  "));
      } else if (t.type === "code") block("pre", t.text);
      else if (t.type !== "html") block(t.type === "heading" ? "h4" : "p", inline(t.tokens));
    }
  } catch { /* A malformed README cannot prevent installation. */ }
  if (!container.childElementCount) block("p", "暂无详细说明");
}

const typeName = type => ({extension:"扩展", skill:"技能", prompt:"提示词", theme:"主题"})[type.replace(/s$/, "")] || type;
const root = document.querySelector(
  "#workspace-plugins-view .workspace-subview-inner",
);
if (root) {
  const local = document.querySelector("#workspace-plugins-body");
  const box = document.createElement("div");
  box.id = "plugin-market";
  const tabs = document.createElement("div");
  tabs.className = "market-tabs";
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "插件管理");
  const panel = document.createElement("div");
  panel.className = "market-panel";
  panel.hidden = true;
  const mk = (tag, text, cls) => {
    const e = document.createElement(tag);
    if (text != null) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  };
  const button = (text, fn) => {
    const b = mk("button", text, "subview-secondary-btn");
    b.type = "button";
    b.addEventListener("click", fn);
    return b;
  };
  let source = localStorage.getItem("pi_market_source") === "index" ? "index" : "official",
    page = 1,
    query = "",
    seq = 0,
    installed = [],
    descriptions = new Map();
  const states = {
    official: { page: 1, query: "" },
    index: { page: 1, query: "" },
  };
  const localTab = button("本地插件", () => switchTab("local"));
  const marketTab = button("插件市场", () => switchTab("market"));
  const installedTab = button("已安装", () => switchTab("installed"));
  const sourceLabel = mk("label", "来源", "market-source");
  const sourceSelect = mk("select");
  sourceSelect.setAttribute("aria-label", "插件市场来源");
  sourceSelect.add(new Option("Pi 官方插件市场", "official"));
  sourceSelect.add(new Option("Pi Package Index", "index"));
  sourceSelect.value = source;
  sourceSelect.addEventListener("change", () => {
    states[source] = { page, query };
    source = sourceSelect.value;
    ({ page, query } = states[source]);
    localStorage.setItem("pi_market_source", source);
    load();
  });
  sourceLabel.append(sourceSelect);
  tabs.append(localTab, marketTab, installedTab, sourceLabel);
  box.append(tabs, panel);
  local.before(box);
  let tab = "local";
  function switchTab(next) {
    tab = next;
    root.parentElement.scrollTop = 0;
    ++seq;
    local.hidden = next !== "local";
    panel.hidden = next === "local";
    sourceLabel.hidden = next !== "market";
    for (const [b, id] of [
      [localTab, "local"],
      [marketTab, "market"],
      [installedTab, "installed"],
    ]) {
      b.className = id === next ? "ui-btn-primary" : "subview-secondary-btn";
      b.setAttribute("aria-pressed", String(id === next));
    }
    if (next === "market") load();
    else if (next === "installed") loadInstalled();
  }
  const api = window.piAgent || {};
  function status(text) {
    const line = mk("p", text, "market-status");
    line.setAttribute("role","status");
    panel.replaceChildren(line);
  }
  function error(e) {
    status(`加载失败：${e?.message || e}。请刷新重试。`);
    panel.append(
      button("刷新", () => (tab === "installed" ? loadInstalled() : load())),
    );
  }
  function translationControl(text, node) {
    let showing = false;
    const control = button("翻译简介", async () => {
      if (showing) {
        node.textContent = text || "暂无简介";
        showing = false;
        control.textContent = "查看翻译";
        return;
      }
      if (descriptions.has(text)) {
        node.textContent = descriptions.get(text);
        showing = true;
        control.textContent = "查看原文";
        return;
      }
      control.disabled = true;
      control.textContent = "翻译中…";
      try {
        if (!api.marketTranslate) throw new Error("翻译不可用");
        const result = await api.marketTranslate({ texts: [text] });
        if (!result?.[0]) throw new Error("翻译失败");
        descriptions.set(text, result[0]);
        node.textContent = result[0];
        showing = true;
        control.textContent = "查看原文";
      } catch {
        control.textContent = "翻译失败，重试";
      } finally {
        control.disabled = false;
      }
    });
    control.disabled = !text;
    control.className = "market-translate";
    control.title = "按需通过 MyMemory 翻译这条公开简介";
    return control;
  }
  async function load() {
    const token = ++seq;
    root.parentElement.scrollTop = 0;
    status("正在加载插件市场…");
    if (!api.marketList) {
      status("当前版本暂不支持插件市场。");
      return;
    }
    try {
      const data = await api.marketList({ source, query, page });
      if (token !== seq) return;
      const items = data.items || [];
      const toolbar = mk("form", null, "market-toolbar");
      const input = mk("input");
      input.type = "search";
      input.maxLength = 120;
      input.placeholder = "搜索插件";
      input.value = query;
      input.setAttribute("aria-label", "搜索插件");
      const search = mk("button", "搜索", "subview-secondary-btn");
      search.type = "submit";
      toolbar.append(input, search, button("刷新", load));
      toolbar.addEventListener("submit", (e) => {
        e.preventDefault();
        query = input.value.trim();
        page = 1;
        load();
      });
      const list = mk("div", null, "market-list");
      for (const item of items) {
        const card = mk("article", null, "market-card");
        card.setAttribute("data-card", "");
        const head = mk("div", null, "market-card-head");
        head.append(
          mk("strong", item.name),
          button("详情", () => detail(item.name,card)),
        );
        const desc = mk("p", item.description || "暂无简介");
        const meta = mk(
          "small",
          [item.author, ...(item.types || []).map(typeName), item.downloads ? item.downloads.toLocaleString("zh-CN")+" 次下载" : item.version]
            .filter(Boolean)
            .join(" · "),
        );
        const footer = mk("div", null, "market-card-foot");
        meta.title = meta.textContent;
        footer.append(meta,translationControl(item.description, desc));
        card.append(head, desc, footer);
        if (item.installed) head.querySelector("button").textContent = "已安装";
        list.append(card);
      }
      const pages = mk("div", null, "market-pages");
      const prev = button("上一页", () => {
        page--;
        load();
      });
      prev.disabled = page <= 1;
      const next = button("下一页", () => {
        page++;
        load();
      });
      next.disabled = page >= (data.totalPages || 1);
      pages.append(
        prev,
        mk("span", `第 ${data.page || page} / ${data.totalPages || 1} 页`),
        next,
      );
      panel.replaceChildren(toolbar);
      if (data.notice) panel.append(mk("p", data.notice, "market-note"));
      panel.append(list);
      if (!items.length)
        list.append(mk("p", "没有找到插件。", "market-status"));
      panel.append(pages);
    } catch (e) {
      if (token === seq) error(e);
    }
  }
  async function loadInstalled() {
    const token = ++seq;
    status("正在加载已安装插件…");
    if (!api.marketInstalled) {
      status("当前版本暂不支持插件市场。");
      return;
    }
    try {
      installed = await api.marketInstalled();
      if (token !== seq) return;
      panel.replaceChildren(
        button("刷新", loadInstalled),
        mk("p", "安装后默认停用，启用或停用将在新会话生效。", "market-note"),
      );
      if (!installed.length)
        panel.append(mk("p", "暂无已安装插件。", "market-status"));
      for (const item of installed) {
        const card = mk("article", null, "market-card");
        card.setAttribute("data-card", "");
        card.append(
          mk("strong", item.name),
          mk("p", item.description || "暂无简介"),
          mk(
            "small",
            `${item.version || ""} · ${item.enabled ? "已启用" : "已停用"}`,
          ),
        );
        const actions = mk("div", null, "market-actions");
        for (const [label, action] of [
          [item.enabled ? "停用" : "启用", item.enabled ? "disable" : "enable"],
          ["卸载", "remove"],
        ])
          actions.append(
            button(label, async (e) => {
              e.currentTarget.disabled = true;
              try {
                await api.marketManage({ name: item.name, action });
                if (tab === "installed" && token === seq) await loadInstalled();
              } catch (err) {
                if (tab === "installed" && token === seq) error(err);
              }
            }),
          );
        card.append(actions);
        panel.append(card);
      }
    } catch (e) {
      if (token === seq) error(e);
    }
  }
  async function detail(name, card) {
    const detailSource = source;
    const returnFocus = document.activeElement;
    const overlay = mk("div", null, "ui-modal-overlay market-detail");
    const backdrop = mk("div", null, "ui-modal-backdrop");
    const dialog = mk("section", null, "plugin-detail-dialog");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", name);
    const close = () => {
      overlay.remove();
      returnFocus?.focus();
    };
    backdrop.addEventListener("click", close);
    overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
        return;
      }
      if (e.key === "Tab") {
        const buttons = [...dialog.querySelectorAll("button:not(:disabled)")];
        if (!buttons.length) return;
        const first = buttons[0],
          last = buttons[buttons.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    });
    dialog.append(
      mk("h3", name),
      mk("p", "正在加载详情…"),
      button("关闭", close),
    );
    overlay.append(backdrop, dialog);
    document.body.append(overlay);
    dialog.querySelector("button").focus();
    try {
      const d = await api.marketDetail({ source: detailSource, name });
      if (!overlay.isConnected) return;
      const desc = mk("p", d.description || "暂无简介");
      const readme = mk("div", null, "market-readme");
      renderReadme(readme, d.readme);
      const body = mk("div", null, "plugin-detail-body");
      body.append(
        desc,
        mk(
          "p",
          [d.version, d.author, ...(d.types || []).map(typeName)].filter(Boolean).join(" · "),
        ),
        translationControl(d.description, desc),
        readme,
      );
      const install = button("安装", async () => {
        install.disabled = true;
        install.textContent = "安装中…";
        try {
          const result = await api.marketInstall({
            source: detailSource,
            name,
            version: d.version,
          });
          if (!result?.cancelled) {
            install.textContent = "已安装（默认停用）";
            card.querySelector(".market-card-head button").textContent = "已安装";
            message.textContent = "在「已安装」中启用后，新会话即可加载。";
          } else {
            install.disabled = false;
            install.textContent = "安装";
          }
        } catch (e) {
          install.disabled = false;
          install.textContent = "安装";
          message.textContent = `安装失败：${e?.message || e}`;
        }
      });
      install.disabled = !d.installable || d.installed;
      install.className = "ui-btn-primary";
      if (d.installed) install.textContent = "已安装";
      const message = mk(
        "p",
        d.reason || "安装后默认停用。启用后在新会话生效。",
        "market-note",
      );
      const footer = mk("div", null, "market-detail-actions");
      footer.append(button("关闭",close),install);
      dialog.replaceChildren(
        mk("h3", d.name),
        body,
        message,
        footer,
      );
      footer.querySelector("button").focus();
    } catch (e) {
      if (overlay.isConnected)
        dialog.replaceChildren(
          mk("p", `详情加载失败：${e?.message || e}`),
          button("关闭", close),
        );
      if (overlay.isConnected) dialog.querySelector("button")?.focus();
    }
  }
  switchTab("local");
}
