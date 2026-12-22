function searchable(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase();
}

export function pickerGroups({ catalog, current = "", enabled, configured, visible, displayName }) {
  const groups = [];
  const seen = new Set();
  let currentGroup = null;
  let eligible = 0;
  for (const provider of catalog) {
    const { id, name = id } = provider;
    if (!enabled(id) || !(configured(id) || current.startsWith(`${id}/`))) continue;
    eligible++;
    const group = { id, name, models: [] };
    for (const source of provider.models ?? []) {
      const modelId = typeof source === "string" ? source : source?.id;
      if (!modelId || !visible(id, modelId)) continue;
      const ref = `${id}/${modelId}`;
      if (seen.has(ref)) continue;
      seen.add(ref);
      const label = displayName(id, modelId) || modelId;
      const selected = ref === current || (!current.includes("/") && current === modelId && !currentGroup);
      const model = { ref, label, selected, key: searchable(`${name} ${label} ${ref}`) };
      if (selected) {
        currentGroup = group;
        group.models.unshift(model);
      } else group.models.push(model);
    }
    if (!group.models.length) continue;
    if (group === currentGroup) groups.unshift(group);
    else groups.push(group);
  }
  return { groups, eligible };
}

export function sameCatalog(a, b) {
  if (a.eligible !== b.eligible || a.groups.length !== b.groups.length) return false;
  return a.groups.every((group, i) => {
    const other = b.groups[i];
    return group.id === other.id && group.name === other.name && group.models.length === other.models.length &&
      group.models.every(({ ref, label, selected }, j) => {
        const next = other.models[j];
        return ref === next.ref && label === next.label && selected === next.selected;
      });
  });
}

export function filterGroups(groups, query) {
  const words = searchable(query).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return groups;
  return groups.map((group) => ({
    ...group, models: group.models.filter(({ key }) => words.every((word) => key.includes(word))),
  })).filter((group) => group.models.length);
}

export function pickerPosition({ width, height, anchor, panelWidth }) {
  const margin = 10;
  const left = Math.max(margin, Math.min(anchor.left, width - panelWidth - margin));
  const bottom = Math.max(margin, Math.min(height - anchor.top + 7, height - 210));
  return { left, bottom, available: Math.max(0, height - bottom - margin) };
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

export function createModelPicker({
  root, trigger, getCatalog, refreshVisibility, refreshContexts, formatContext, describeContext,
  manage, select, levels, setLevel, getLevels, saveLevel, isLocked, onError,
}) {
  const panel = root.querySelector(".mp-popover");
  const search = root.querySelector("#mp-search");
  const list = root.querySelector("#mp-list");
  const status = root.querySelector("#mp-status");
  const effort = root.querySelector("#mp-effort-levels");
  const effortValue = root.querySelector("#mp-effort-value");
  const effortBadge = document.querySelector("#current-effort-badge");
  let catalog = { groups: [], eligible: 0 };
  let contexts = {};
  let generation = 0;
  let session = 0;
  let level = "off";
  let choices = [];
  let labels = levels;
  let levelVersion = 0;
  let busy = false;
  const isOpen = () => root.getAttribute("aria-hidden") === "false";

  function position() {
    if (!isOpen()) return;
    const { left, bottom, available } = pickerPosition({
      width: window.innerWidth, height: window.innerHeight,
      anchor: trigger.getBoundingClientRect(), panelWidth: panel.offsetWidth,
    });
    panel.style.left = `${left}px`;
    panel.style.bottom = `${bottom}px`;
    panel.style.setProperty("--model-picker-available", `${available}px`);
  }

  function notify(message = "") {
    status.hidden = !message;
    status.textContent = message;
  }

  function applyContext(button) {
    const model = contexts[button.dataset.select] ?? {};
    const label = formatContext(model);
    const title = describeContext(model);
    button.title = [button.dataset.displayName, button.dataset.select, title].filter(Boolean).join("\n");
    button.querySelector(".mp-capacity").textContent = label;
    button.setAttribute("aria-label", `${button.dataset.displayName}，上下文 ${label}`);
  }

  function draw() {
    const groups = filterGroups(catalog.groups, search.value);
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.select : null;
    const fragment = document.createDocumentFragment();
    let restore;
    if (!groups.length) {
      const message = catalog.groups.length ? "未找到匹配的模型，试试其他关键词。"
        : catalog.eligible ? "暂无可见模型，请在管理中调整显示设置。" : "暂无可用模型，请先添加或启用厂商。";
      const empty = element("div", "mp-empty", message);
      empty.setAttribute("role", "status");
      fragment.append(empty);
    }
    for (const group of groups) {
      const section = element("div", "mp-group");
      section.setAttribute("role", "group");
      section.setAttribute("aria-label", group.name);
      section.append(element("div", "mp-group-head", group.name));
      for (const model of group.models) {
        const button = element("button", model.selected ? "mp-item current" : "mp-item");
        button.type = "button";
        button.dataset.select = model.ref;
        button.dataset.displayName = model.label;
        button.setAttribute("aria-pressed", String(model.selected));
        button.append(element("span", "mp-item-name", model.label), element("span", "mp-capacity"));
        applyContext(button);
        section.append(button);
        if (focused === model.ref) restore = button;
      }
      fragment.append(section);
    }
    list.replaceChildren(fragment);
    if (focused) (restore ?? search).focus({ preventScroll: true });
  }

  async function refresh() {
    const revision = ++generation;
    // Fill capacities independently so a slow provider does not block search.
    const metadata = Promise.resolve().then(refreshContexts).catch(() => ({}));
    try {
      await refreshVisibility();
      if (revision !== generation) return;
      catalog = pickerGroups(getCatalog());
      draw();
      const next = await metadata;
      if (revision !== generation) return;
      contexts = next ?? {};
      const latest = pickerGroups(getCatalog());
      if (sameCatalog(catalog, latest)) list.querySelectorAll(".mp-item").forEach(applyContext);
      else {
        catalog = latest;
        draw();
      }
    } catch (error) {
      if (revision === generation) notify(`读取模型失败：${error.message ?? error}`);
    }
  }

  function renderEffort(index = Math.max(0, choices.indexOf(level))) {
    const text = labels[choices[index]] || "";
    effort.valueAsNumber = index;
    effort.setAttribute("aria-valuetext", text);
    effort.style.setProperty("--progress", `${100 * index / Math.max(1, choices.length - 1)}%`);
    effortValue.textContent = text;
    effortValue.title = text;
  }

  function updateThinking(state) {
    if (!state?.thinkingLevel && !Array.isArray(state?.availableThinkingLevels)) return;
    levelVersion++;
    const supported = state.availableThinkingLevels;
    if (Array.isArray(supported) || state.thinkingLevelLabels) {
      labels = { ...levels, ...state.thinkingLevelLabels };
    }
    if (Array.isArray(supported)) {
      choices = [...new Set(supported)].filter((name) => Object.hasOwn(labels, name));
      effort.max = String(Math.max(0, choices.length - 1));
    }
    const index = Math.max(0, choices.indexOf(state.thinkingLevel || level));
    level = choices[index] || "off";
    renderEffort(index);
    const hidden = choices.length < 2;
    if (hidden && document.activeElement === effort) search.focus();
    effort.closest(".mp-effort").hidden = hidden;
    effortBadge.hidden = hidden || level === "off";
    effortBadge.textContent = effortBadge.hidden ? "" : labels[level];
    if (state.thinkingLevel && choices.length) saveLevel(level);
  }

  function open() {
    const opened = ++session;
    root.inert = false;
    root.classList.remove("hidden");
    root.setAttribute("aria-hidden", "false");
    trigger.setAttribute("aria-expanded", "true");
    notify();
    search.value = "";
    catalog = { groups: [], eligible: 0 };
    list.replaceChildren(element("div", "mp-empty", "正在读取模型…"));
    list.scrollTop = 0;
    position();
    // Startup/task switches can have a pending composer focus callback. Publish
    // the open state before moving focus so that callback sees the dialog.
    root.classList.add("open");
    search.focus({ preventScroll: true });
    const snapshot = levelVersion;
    void Promise.resolve().then(getLevels).then((state) => {
      if (snapshot === levelVersion && opened === session) updateThinking(state);
    }).catch(() => {});
    return refresh();
  }

  function close() {
    if (!isOpen()) return;
    renderEffort();
    session++;
    generation++;
    root.classList.remove("open");
    trigger.setAttribute("aria-expanded", "false");
    trigger.focus({ preventScroll: true });
    root.inert = true;
    root.setAttribute("aria-hidden", "true");
    root.classList.add("hidden");
  }

  async function commit(button) {
    const changingLevel = !button;
    const targetLevel = choices[effort.valueAsNumber];
    if (busy || (changingLevel && (!targetLevel || targetLevel === level || !isOpen()))) {
      if (changingLevel) renderEffort();
      return;
    }
    if (isLocked()) {
      if (changingLevel) renderEffort();
      notify(`请等待当前任务结束后再切换${changingLevel ? "推理强度" : "模型"}。`);
      return;
    }
    const opened = session;
    busy = true;
    panel.setAttribute("aria-busy", "true");
    notify();
    try {
      if (changingLevel) {
        const result = await setLevel(targetLevel);
        if (result?.ok === false) throw new Error(result.message);
        updateThinking(result);
      } else {
        await select(button.dataset.select, button.dataset.displayName);
        if (opened === session) close();
        else if (isOpen()) void refresh();
      }
    } catch (error) {
      const msg = `切换${changingLevel ? "推理强度" : "模型"}失败：${error.message ?? error}`;
      if (isOpen()) notify(msg);
      else onError(msg);
    } finally {
      if (changingLevel) renderEffort();
      busy = false;
      panel.removeAttribute("aria-busy");
    }
  }

  root.addEventListener("keydown", (event) => {
    if (event.isComposing) {
      event.stopPropagation();
      return;
    }
    const { key, target } = event;
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (key === "Tab") {
      const controls = [...panel.querySelectorAll("input,button,select")].filter((el) => !el.disabled && el.offsetWidth);
      if (target === (event.shiftKey ? controls[0] : controls.at(-1))) {
        event.preventDefault();
        (event.shiftKey ? controls.at(-1) : controls[0]).focus();
      }
      return;
    }
    if (target !== search && !target.matches(".mp-item")) return;
    const options = [...list.querySelectorAll(".mp-item")];
    if (target === search && key === "Enter") {
      event.preventDefault();
      options[0]?.click();
      return;
    }
    if (target === search && (key === "Home" || key === "End")) return;
    const index = options.indexOf(target);
    const next = { ArrowDown: index + 1, ArrowUp: index < 0 ? options.length - 1 : index - 1,
      Home: 0, End: options.length - 1 }[key];
    if (next === undefined) return;
    event.preventDefault();
    if (next === -1) search.focus();
    else options[next]?.focus();
  });

  search.addEventListener("input", () => { list.scrollTop = 0; notify(); draw(); });
  root.querySelector(".mp-backdrop").addEventListener("click", close);
  root.querySelector("#btn-close-picker").addEventListener("click", close);
  root.querySelector("#mp-manage").addEventListener("click", () => { close(); manage(); });
  effort.addEventListener("input", () => {
    renderEffort(busy ? undefined : effort.valueAsNumber);
  });
  effort.addEventListener("change", () => void commit());
  list.addEventListener("click", (event) => {
    const button = event.target.closest("button.mp-item");
    if (button) void commit(button);
  });
  window.addEventListener("resize", position);
  return { open, close, refresh, updateThinking };
}
