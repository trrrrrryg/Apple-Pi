import { materialCSS, groupedTheme, groupFor, groups, wantsAcrylic } from "./theme-materials.js";
// @dpawlikowski/liquid-glass 0.3.0, only the DOM filter and its constants.
import { injectLiquidGlassFilter } from "./vendor/liquid-glass/inject-filter.js";

const finishes = { default: "默认", solid: "实色", gradient: "渐变", acrylic: "亚克力", blur: "模糊", glass: "玻璃" };
const empty = dark => ({ dark, image: "", x: 50, y: 50, zoom: 100, parts: {} });
const options = obj => Object.entries(obj).map(([key, title]) => `<option value="${key}">${title}</option>`).join("");
const range = (id, title, min, max) => `<label class="ts-range">${title}<input type="range" data-field="${id}" min="${min}" max="${max}"><output></output></label>`;
const picker = (id, title) => `<label class="ts-color"><input type="color" data-field="${id}">${title}</label>`;
const imagePattern = /^data:image\/webp;base64,[a-z0-9+/=]+$/i;

// Commit the image and its component settings together, outside localStorage's small quota.
async function storeTheme(value) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("pi-theme-studio", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("themes");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("themes", value ? "readwrite" : "readonly");
      const store = tx.objectStore("themes");
      const req = value ? store.put(value, "custom") : store.get("custom");
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

async function resizeImage(file) {
  if (!/^image\/(png|jpeg|webp|avif)$/.test(file.type) || file.size > 24 * 1024 ** 2) throw Error();
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL("image/webp", .91);
    if (!imagePattern.test(url)) throw Error();
    return url;
  } finally { bitmap.close(); }
}

export function createThemeStudio(host, onApply, theme) {
  injectLiquidGlassFilter({ id: "pi-glass", animate: false, baseFrequency: 0.013, scale: 14, numOctaves: 1, regionMargin: "4%", regionSize: "108%" });
  // CSS blur mixes transparent pixels into the outer edge. Restore opacity
  // without moving the wallpaper or changing the blur radius at the corners.
  const edge = document.createElementNS("http://www.w3.org/2000/svg", "filter");
  edge.id = "pi-rail-edge";
  edge.setAttribute("color-interpolation-filters", "sRGB");
  edge.innerHTML = '<feComponentTransfer><feFuncA type="linear" slope="6"/></feComponentTransfer>';
  document.getElementById("pi-glass").after(edge);
  host.innerHTML = `
    <div class="ts-controls">
    <div class="ts-row"><strong>主题编辑器</strong>
      <label>基础配色 <select id="ts-base"><option value="light">浅色</option><option value="dark">深色</option></select></label>
    </div>
    <div class="ts-row"><span>背景图片</span><div>
      <input id="ts-file" type="file" accept="image/png,image/jpeg,image/webp,image/avif" hidden>
      <button id="ts-pick">选择图片</button> <button id="ts-clear">移除</button>
    </div></div>
    <div id="ts-position">${range("x","水平",0,100)}${range("y","垂直",0,100)}${range("zoom","缩放",100,250)}</div>
    <div id="ts-sidebar" class="ts-row">
      <label>侧边栏 <select id="ts-sidebar-mode"><option value="show">显示</option><option value="hide">隐藏</option></select></label>
      <label>侧栏与顶栏壁纸 <select id="ts-sidebar-image"><option value="auto">跟随材质</option><option value="show">显示壁纸</option><option value="hide">隐藏壁纸</option></select></label>
    </div>
    <div class="ts-row"><label>组件 <select id="ts-part">${options(groups)}</select></label>
      <button id="ts-copy" title="将当前材质复制到其他组件">应用到全部组件</button>
    </div>
    <div class="ts-finishes">${Object.entries(finishes).map(([k,t])=>`<button data-kind="${k}">${t}</button>`).join("")}</div>
    <div id="ts-params">
      <div class="ts-row">${picker("color","底色")}${picker("end","渐变末色")}${picker("text","文字")}<button id="ts-auto">跟随配色</button></div>
      ${range("opacity","不透明度",0,100)}${range("angle","角度",0,360)}${range("blur","模糊",0,50)}${range("radius","圆角",0,50)}
      <small id="ts-material-note"></small>
    </div>
    </div>
    <div class="ts-preview">
    <div class="ts-row"><strong>实时预览</strong><small>点击组件编辑 · 拖动背景定位</small></div>
    <div id="theme-sample">
      <img id="theme-sample-wallpaper" alt="" draggable="false" hidden>
      <div data-sample="titlebar">苹果 Pi　　 文件　 编辑　 视图</div>
      <div data-sample="sidenav"><span data-sample="button">＋ 新建任务</span>项目<br>　我的工作区<br>　设计方案</div>
      <div data-sample="workspace">
        <div data-sample="toolbar">项目工作区　　 ···</div>
        <span data-sample="user">整理今天的项目进展</span>
        <div data-sample="assistant">已更新项目摘要。<div data-sample="code">notes.md　 +12</div></div>
        <div data-sample="composer">发送消息… <b data-sample="send">↑</b></div>
        <aside><div data-sample="card">输出内容<br>项目摘要</div><div data-sample="popup">导出对话</div><div data-sample="settings">⚙ 设置</div><div data-sample="workbench">工作台</div></aside>
      </div>
    </div>
    </div>
    <div class="ts-row ts-actions"><button id="ts-reset">重置主题</button><small role="status"></small><div><button id="ts-cancel">撤销编辑</button> <button id="ts-save">保存并应用</button></div></div>`;
  const $ = s => host.querySelector(s);
  const status = $('[role="status"]'), part = $("#ts-part"), sample = $("#theme-sample");
  const wall = document.getElementById("theme-wallpaper"), mini = $("#theme-sample-wallpaper");
  const style = document.createElement("style"), preview = document.createElement("style");
  document.head.append(style, preview);
  let saved = empty(theme === "dark"), draft = structuredClone(saved), active = false;
  let ready = false, pending = false;
  const fields = [...host.querySelectorAll("[data-field]")];
  // Filter one copy of the wallpaper before clipping it to the connected L.
  // A clipped backdrop-filter would also blur the adjacent chat in Chromium.
  function createRail(shell, nav, bar) {
    const layer = document.createElement("div");
    layer.className = "ts-rail";
    layer.setAttribute("aria-hidden", "true");
    layer.innerHTML = '<div><img alt="" draggable="false" hidden></div><span></span>';
    shell.append(layer);
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const size = entry.borderBoxSize[0];
        if (entry.target === nav) layer.style.setProperty("--nav-size", size.inlineSize + "px");
        else layer.style.setProperty("--bar-size", size.blockSize + "px");
      }
    });
    observer.observe(nav, {box:"border-box"});
    observer.observe(bar, {box:"border-box"});
    return layer.querySelector("img");
  }
  const railWall = createRail(document.getElementById("app"), document.getElementById("sidenav"), document.getElementById("app-titlebar"));
  const railMini = createRail(sample, $('[data-sample="sidenav"]'), $('[data-sample="titlebar"]'));
  // Bound the chat backdrop below its independently painted header.
  for (const [workspace, header] of [
    [document.getElementById("workspace"), document.querySelector(".workspace-top-actions")],
    [sample.querySelector('[data-sample="workspace"]'), sample.querySelector('[data-sample="toolbar"]')]
  ]) {
    const layer = document.createElement("div");
    layer.className = "ts-chat-surface";
    layer.setAttribute("aria-hidden", "true");
    workspace.append(layer);
    new ResizeObserver(([entry]) => {
      layer.style.top = entry.borderBoxSize[0].blockSize + "px";
    }).observe(header, {box:"border-box"});
  }
  const defaults = () => ({
    kind: "default", color: draft.dark ? "#242630" : "#f8faff", end: draft.dark ? "#414f78" : "#b6d6ff",
    text: "", opacity: 100, blur: 16, angle: 135,
    radius: part.value === "workspace" ? 17 : 12,
  });
  const current = () => draft.parts[part.value] || defaults();
  function setWall(img, url) {
    img.hidden = !url;
    if (!url) img.removeAttribute("src");
    else if (img.getAttribute("src") !== url) img.src = url;
  }
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "titlebar-menu-button";
  toggle.id = "ts-toggle-sidebar";
  toggle.hidden = true;
  toggle.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="1" y="2" width="14" height="12" rx="2"/><path d="M6 2v12"/></svg>';
  document.querySelector(".titlebar-menu").prepend(toggle);
  function showSidebar(show) {
    document.documentElement.toggleAttribute("data-show-sidebar", show);
    toggle.title = show ? "隐藏侧边栏" : "显示侧边栏";
    toggle.setAttribute("aria-label", toggle.title);
    toggle.setAttribute("aria-expanded", String(show));
  }
  toggle.onclick = () => showSidebar(!document.documentElement.hasAttribute("data-show-sidebar"));
  let materialRequest = 0;
  async function syncWindow() {
    const request = ++materialRequest;
    const enable = active && wantsAcrylic(saved);
    const root = document.documentElement;
    if (!enable) root.removeAttribute("data-window-acrylic");
    const applied = await window.piAgent.setWindowAcrylic(enable).catch(() => false);
    if (request === materialRequest) root.toggleAttribute("data-window-acrylic", applied === true);
  }
  for (const query of ["(prefers-reduced-transparency: reduce)", "(forced-colors: active)"]) {
    matchMedia(query).addEventListener("change", syncWindow);
  }
  function isStudioVisible() {
    return Boolean(host && !host.hidden && host.offsetParent !== null && !host.closest(".hidden"));
  }
  function needsRailWallpaper() {
    return Boolean(active && saved.image && saved.sidebarImage !== "show" && saved.sidebarImage !== "hide"
      && ["acrylic", "blur", "glass"].includes(saved.parts?.sidenav?.kind));
  }
  function activate(enabled) {
    active = enabled;
    toggle.hidden = !(enabled && saved.image && saved.hideSidebar === true);
    showSidebar(false);
    style.textContent = enabled ? materialCSS(saved) : "";
    setWall(wall, enabled && saved.image);
    setWall(railWall, needsRailWallpaper() ? saved.image : "");
    syncWindow();
  }
  function render(message) {
    if (message !== undefined) status.textContent = message;
    const p = current();
    $("#ts-base").value = draft.dark ? "dark" : "light";
    $("#ts-clear").hidden = $("#ts-position").hidden = $("#ts-sidebar").hidden = !draft.image;
    $("#ts-sidebar-mode").value = draft.hideSidebar ? "hide" : "show";
    $("#ts-sidebar-image").value = draft.sidebarImage || "auto";
    $("#ts-params").hidden = p.kind === "default";
    $("#ts-copy").disabled = p.kind === "default";
    $("#ts-auto").disabled = !p.text;
    host.querySelectorAll("[data-kind]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.kind === p.kind)));
    for (const input of fields) {
      const key = input.dataset.field;
      if (key === "radius") input.min = part.value === "workspace" ? "1" : "0";
      const value = draft[key] ?? p[key];
      input.value = key === "text" && !value ? (draft.dark ? "#f4f4f5" : "#1c2028") : value;
      input.parentElement.hidden = (key === "radius" && part.value === "sidenav") ||
        (["angle","end"].includes(key) && p.kind !== "gradient") ||
        (key === "blur" && !["blur","acrylic","glass"].includes(p.kind));
      if (input.type === "range") input.nextElementSibling.textContent = value + (key === "angle" ? "°" : ["radius","blur"].includes(key) ? "px" : "%");
    }
    const note = $("#ts-material-note");
    note.textContent = ({
      acrylic: !draft.image && ["workspace","sidenav"].includes(part.value)
        ? "保存后在支持的 Windows 上启用系统亚克力。预览使用局部磨砂。"
        : "局部磨砂保留背景内容。移除壁纸后，主窗口各分区可使用系统亚克力。",
      glass: "降低模糊值和不透明度，可更清楚地看到背景折射。"
    })[p.kind] || "";
    note.hidden = !note.textContent;
    sample.dataset.dark = draft.dark;
    sample.dataset.photo = Boolean(draft.image);
    if (isStudioVisible()) {
      setWall(mini, draft.image);
      setWall(railMini, draft.image);
      preview.textContent = materialCSS(draft, true);
    } else {
      setWall(mini, "");
      setWall(railMini, "");
      preview.textContent = "";
    }
  }
  const changed = () => render("未保存");
  function select(key) {
    part.value = groupFor(key);
    render();
    sample.querySelectorAll("[data-sample]").forEach(el => el.classList.toggle("ts-selected", groupFor(el.dataset.sample) === part.value));
  }
  part.onchange = () => select(part.value);
  $("#ts-sidebar-mode").onchange = e => { draft.hideSidebar = e.target.value === "hide"; changed(); };
  $("#ts-sidebar-image").onchange = e => { draft.sidebarImage = e.target.value; changed(); };
  $("#ts-base").onchange = e => { draft.dark = e.target.value === "dark"; changed(); };
  host.querySelectorAll("[data-kind]").forEach(b => b.onclick = () => {
    const kind = b.dataset.kind;
    if (kind === "default") delete draft.parts[part.value];
    else if (kind !== current().kind) draft.parts[part.value] = { ...current(), kind,
      opacity: ({ glass: 38, acrylic: 68, blur: 22 })[kind] ?? (part.value === "workspace" && draft.image ? 35 : 100) };
    changed();
  });
  fields.forEach(input => input.oninput = () => {
    const key = input.dataset.field;
    const target = ["x","y","zoom"].includes(key) ? draft : draft.parts[part.value];
    target[key] = input.type === "range" ? input.valueAsNumber : input.value;
    changed();
  });
  $("#ts-auto").onclick = () => { current().text = ""; changed(); };
  $("#ts-copy").onclick = () => {
    const p = current();
    for (const key of Object.keys(groups)) draft.parts[key] = {...p, radius:key === "workspace" ? p.radius || 17 : p.radius};
    changed();
  };
  $("#ts-clear").onclick = () => { draft.image = ""; changed(); };
  $("#ts-pick").onclick = () => $("#ts-file").click();
  function busy(value) {
    pending = value;
    host.inert = value;
    host.setAttribute("aria-busy", String(value));
  }
  $("#ts-file").onchange = async e => {
    const file = e.target.files[0];
    if (!file || pending) return;
    e.target.value = "";
    busy(true);
    status.textContent = "正在处理图片…";
    try {
      const image = await resizeImage(file);
      Object.assign(draft, {image, x:50, y:50, zoom:100});
      changed();
    } catch { status.textContent = "请选择 24 MB 以内的 PNG、JPEG、WebP 或 AVIF 图片"; }
    finally { busy(false); }
  };
  let drag;
  sample.onpointerdown = e => {
    if (e.button !== 0) return;
    drag = { id:e.pointerId, startX:e.clientX, startY:e.clientY, x:draft.x, y:draft.y, key:e.target.closest("[data-sample]")?.dataset.sample };
    sample.setPointerCapture(e.pointerId);
  };
  sample.onpointermove = e => {
    if (!draft.image || !mini.naturalWidth || !drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
    if (Math.hypot(dx,dy) < 4 && !drag.moved) return;
    drag.moved = true;
    const {width, height} = sample.getBoundingClientRect();
    const scale = Math.max(width/mini.naturalWidth, height/mini.naturalHeight)*draft.zoom/100;
    const clamp = n => Math.max(0, Math.min(100, Math.round(n)));
    const w = mini.naturalWidth*scale - width, h = mini.naturalHeight*scale - height;
    if (w > 1) draft.x = clamp(drag.x - dx*100/w);
    if (h > 1) draft.y = clamp(drag.y - dy*100/h);
    changed();
  };
  sample.onpointerup = e => {
    if (drag && !drag.moved && drag.key) select(drag.key);
    drag = null;
  };
  sample.onlostpointercapture = () => { drag = null; };
  $("#ts-cancel").onclick = () => { draft = structuredClone(saved); render("已撤销编辑"); };
  $("#ts-reset").onclick = () => { draft = empty(saved.dark); changed(); };
  $("#ts-save").onclick = async () => {
    if (!ready || pending) return;
    busy(true);
    try {
      await storeTheme(draft);
      saved = structuredClone(draft);
      if (active) onApply();
      render("已保存");
    } catch { status.textContent = "保存失败，请检查本地存储空间"; }
    finally { busy(false); }
  };
  busy(true);
  storeTheme().then(value => {
    if (value && typeof value.dark === "boolean" && value.parts && typeof value.parts === "object") {
      saved = groupedTheme(value);
      if (!imagePattern.test(saved.image)) saved.image = "";
      draft = structuredClone(saved);
    }
    ready = true;
    render("");
    if (active) onApply();
  }).catch(() => { status.textContent = "读取本地主题失败，请重启后重试"; })
    .finally(() => busy(false));
  render("正在读取…");
  let lastStudioVisible = isStudioVisible();
  const syncStudioVisibility = () => {
    const visible = isStudioVisible();
    if (visible === lastStudioVisible) return;
    lastStudioVisible = visible;
    if (visible) {
      setWall(mini, draft.image);
      setWall(railMini, draft.image);
      preview.textContent = materialCSS(draft, true);
    } else {
      setWall(mini, "");
      setWall(railMini, "");
      preview.textContent = "";
    }
  };
  const studioVisObserver = new MutationObserver(syncStudioVisibility);
  for (const el of [document.getElementById("settings-overlay"), document.querySelector('.set-pane[data-pane="appearance"]'), host]) {
    if (el) studioVisObserver.observe(el, { attributes: true, attributeFilter: ["class", "hidden"] });
  }
  return {activate, palette: () => saved.dark ? "obsidian" : "crystal"};
}
