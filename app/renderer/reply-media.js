// 苹果Pi · 对话内生成图片直接展示模块（本地生成图 + 二进制返回图）
// 严格仅接受已校验的本地图片路径与受限 MIME 的二进制图片，绝不自动加载外链 URL 图片。

export const LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const BINARY_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const SKIP_EXTRACTION_TOOLS = new Set(["read", "grep", "find", "ls"]);
const TOOL_PATH_FIELDS = [
  "path", "filePath", "output", "outputPath", "output_path",
  "savePath", "save_path", "dest", "destination", "filename", "file",
];

const MEDIA_ICONS = {
  zoom: `<svg viewBox="0 0 18 18" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="4.8" stroke="currentColor" stroke-width="1.5"/><path d="m11.7 11.7 3.5 3.5M8 5.9v4.2M5.9 8h4.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  copy: `<svg viewBox="0 0 18 18" fill="none" aria-hidden="true"><rect x="6.5" y="6.5" width="8.5" height="8.5" rx="1.6" stroke="currentColor" stroke-width="1.5"/><path d="M11.5 6.5V4.6A1.6 1.6 0 0 0 9.9 3H4.6A1.6 1.6 0 0 0 3 4.6v5.3a1.6 1.6 0 0 0 1.6 1.6h1.9" stroke="currentColor" stroke-width="1.5"/></svg>`,
  save: `<svg viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M9 3v8.2M5.8 8.2 9 11.4l3.2-3.2M3.2 13.5v.6a1.4 1.4 0 0 0 1.4 1.4h8.8a1.4 1.4 0 0 0 1.4-1.4v-.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  folder: `<svg viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M2.5 5.2a1.7 1.7 0 0 1 1.7-1.7h3l1.4 1.6h5.2a1.7 1.7 0 0 1 1.7 1.7v6a1.7 1.7 0 0 1-1.7 1.7H4.2a1.7 1.7 0 0 1-1.7-1.7v-7.6Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/></svg>`,
  more: `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>`,
};

export function isLocalImageRef(target) {
  if (typeof target !== "string") return false;
  const trimmed = target.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (/^(?:data|javascript|file|blob):/i.test(trimmed)) return false;
  if (/^[\\/]{2}/.test(trimmed)) return false;
  const withoutDrive = trimmed.replace(/^[a-z]:[\\/]/i, "");
  if (/[:<>"|?*]/.test(withoutDrive)) return false;
  return LOCAL_IMAGE_EXT_RE.test(trimmed);
}

export function isInternalScreenshotTool(toolName) {
  return /^(?:cua_|browser_)/i.test(String(toolName || ""));
}

function cleanCandidatePath(raw) {
  return String(raw || "")
    .trim()
    .replace(/^['"`(（\[]+/, "")
    .replace(/['"`)\）\].,;:!?，。；：！？]+$/, "")
    .trim();
}

export function extractImagePathsFromTool(toolName, args, resultText) {
  const name = String(toolName || "").trim().toLowerCase();
  if (SKIP_EXTRACTION_TOOLS.has(name) || isInternalScreenshotTool(name)) return [];

  const found = [];
  const seen = new Set();
  const push = (raw) => {
    const candidate = cleanCandidatePath(raw);
    if (!candidate || !isLocalImageRef(candidate)) return;
    const key = candidate.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(candidate);
  };

  if (args && typeof args === "object") {
    for (const field of TOOL_PATH_FIELDS) {
      if (typeof args[field] === "string") push(args[field]);
    }
  }

  const text = String(resultText || "").slice(0, 24000);
  if (text && LOCAL_IMAGE_EXT_RE.test(text)) {
    // Strip URLs first so "https://..." can never look like "s://..." or relative paths.
    let remaining = text.replace(/\b(?:https?|data|file|blob):[^\s"'`<>)\]]+/gi, " ");
    // 1) Quoted Windows or relative paths (preserves spaces & Chinese characters)
    const quotedRe = /["'`]([^"'`\r\n]+?\.(?:png|jpe?g|webp|gif|bmp|avif))["'`]/gi;
    remaining = remaining.replace(quotedRe, (_full, inner) => {
      if (found.length < 8) push(inner);
      return " ";
    });
    // 2) Unquoted Windows drive paths (require word boundary before drive letter)
    const winAbsRe = /(?<![a-z0-9_])[a-z]:[\\/][^<>:"|?*\r\n]+?\.(?:png|jpe?g|webp|gif|bmp|avif)(?![a-z0-9_])/gi;
    remaining = remaining.replace(winAbsRe, (match) => {
      if (found.length < 8) push(match);
      return " ";
    });
    // 3) Remaining unquoted relative paths or filenames
    const relRe = /(?<![a-z0-9_:\-\/.\\])(?:[\w.\-\u4e00-\u9fff]+[\\/])*[\w.\-\u4e00-\u9fff]+\.(?:png|jpe?g|webp|gif|bmp|avif)(?![a-z0-9_])/gi;
    for (const m of remaining.matchAll(relRe)) {
      if (m[0]) push(m[0]);
      if (found.length >= 8) break;
    }
  }

  return found.slice(0, 8);
}

export function toLocalFileUrl(filePath) {
  const normalized = String(filePath || "").replaceAll("\\", "/");
  if (/^[a-z]:\//i.test(normalized)) {
    const drive = normalized.slice(0, 2);
    const rest = normalized.slice(3).split("/").map((seg) => encodeURIComponent(seg)).join("/");
    return `file:///${drive}/${rest}`;
  }
  if (normalized.startsWith("/")) {
    return `file://${normalized.split("/").map((seg) => encodeURIComponent(seg)).join("/")}`;
  }
  return "";
}

function classifyAspect(width, height) {
  if (!width || !height) return "landscape";
  const ratio = width / height;
  if (ratio > 1.22) return "landscape";
  if (ratio < 0.82) return "portrait";
  return "square";
}

function extFromMime(mimeType) {
  const m = String(mimeType || "").toLowerCase();
  if (m === "image/jpeg") return "JPG";
  if (m === "image/webp") return "WEBP";
  if (m === "image/gif") return "GIF";
  return "PNG";
}

function extFromPath(filePath) {
  const match = /\.([a-z0-9]+)$/i.exec(String(filePath || ""));
  return match ? match[1].toUpperCase() : "";
}

function basenameOf(filePath) {
  return String(filePath || "").split(/[\\/]/).pop() || String(filePath || "");
}

async function sourceToDataUrl(source) {
  if (!source) throw new Error("图片不可用");
  if (source.startsWith("data:")) return source;
  const response = await fetch(source);
  if (!response.ok) throw new Error("原图不可用");
  const blob = await response.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}

async function rasterizeToPngDataUrl(source) {
  const image = new Image();
  image.src = source;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, image.naturalWidth);
  canvas.height = Math.max(1, image.naturalHeight);
  if (canvas.width * canvas.height > 40_000_000) throw new Error("图片过大");
  canvas.getContext("2d").drawImage(image, 0, 0);
  return canvas.toDataURL("image/png");
}

function createActionButton(title, iconSvg, className = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className ? `reply-media-btn ${className}` : "reply-media-btn";
  button.title = title;
  button.setAttribute("aria-label", title);
  button.innerHTML = iconSvg;
  return button;
}

const MAX_CACHE_ENTRIES = 120;
const CACHE_TTL_MS = 15_000;

export function createReplyMediaGallery({
  openImage,
  notify = () => {},
  api = null,
  getTask = () => null,
  onLayoutChange = () => {},
} = {}) {
  const resolvedCache = new Map();
  const binaryReaders = new WeakMap();

  const binaryObserver = typeof IntersectionObserver === "function"
    ? new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue;
        binaryObserver.unobserve(target);
        const loader = binaryReaders.get(target);
        if (loader) void loader();
      }
    }, { rootMargin: "200px" })
    : null;

  async function resolveCached(ref) {
    if (!api?.resolveProjectFilePath) return null;
    const key = `${getTask()?.id || "global"}::${String(ref || "").trim().toLowerCase()}`;
    const now = Date.now();
    const cached = resolvedCache.get(key);
    if (cached && now - cached.at < CACHE_TTL_MS) return cached.value;
    try {
      const info = await api.resolveProjectFilePath(ref);
      const value = info?.ok && info.path && isLocalImageRef(info.path) ? info : null;
      while (resolvedCache.size >= MAX_CACHE_ENTRIES) {
        resolvedCache.delete(resolvedCache.keys().next().value);
      }
      resolvedCache.set(key, { at: now, value });
      return value;
    } catch {
      return null;
    }
  }

  async function performCopy(getSource) {
    try {
      const source = await getSource();
      const dataUrl = await sourceToDataUrl(source);
      let res = await api?.copyChatImage?.(dataUrl);
      if (!res?.ok) res = await api?.copyChatImage?.(await rasterizeToPngDataUrl(dataUrl));
      if (!res?.ok) throw new Error("未复制");
      notify("图片已复制");
    } catch {
      notify("复制图片失败，请确认原图是否可用。");
    }
  }

  async function performSave(getSource) {
    try {
      const source = await getSource();
      const dataUrl = await sourceToDataUrl(source);
      const res = await api?.saveChatImage?.(dataUrl);
      if (res?.canceled) return;
      if (!res?.ok) throw new Error("未保存");
      notify("图片已保存");
    } catch {
      notify("保存图片失败，请确认原图是否可用。");
    }
  }

  function buildCard({ title = "", extLabel = "", filePath = null, inlineRef = null }) {
    const card = document.createElement("figure");
    card.className = "reply-media-card is-loading";
    card.dataset.aspect = "landscape";
    if (inlineRef) card.dataset.inlineImageRef = inlineRef;
    if (filePath) {
      card.dataset.artifactPath = filePath;
      card.dataset.artifactName = basenameOf(filePath);
      const ext = extFromPath(filePath);
      if (ext) card.dataset.artifactExt = ext.toLowerCase();
    }

    const stage = document.createElement("div");
    stage.className = "reply-media-stage";
    stage.tabIndex = 0;
    stage.setAttribute("role", "button");
    stage.setAttribute("aria-label", `放大预览${title ? `：${title}` : "图片"}`);

    const img = document.createElement("img");
    img.className = "reply-media-img";
    img.alt = title || "生成的图片";
    img.decoding = "async";
    stage.append(img);

    const actions = document.createElement("div");
    actions.className = "reply-media-actions";

    let currentSource = "";
    let currentPath = filePath || null;
    let currentDims = "";
    const getSource = async () => {
      if (!currentSource) throw new Error("图片尚未加载");
      return currentSource;
    };

    const btnZoom = createActionButton("放大预览", MEDIA_ICONS.zoom);
    const btnCopy = createActionButton("复制图片", MEDIA_ICONS.copy);
    const btnSave = createActionButton("另存为", MEDIA_ICONS.save);
    const btnFolder = createActionButton("在文件夹中定位", MEDIA_ICONS.folder);
    const btnMore = createActionButton("更多操作（右键同样可打开）", MEDIA_ICONS.more, "reply-media-more");
    btnFolder.hidden = !currentPath;
    btnMore.hidden = !currentPath;

    const triggerOpen = () => {
      if (!currentSource) return;
      openImage?.(currentSource, {
        title: captionTitle.textContent || title || "生成的图片",
        path: currentPath,
        dims: currentDims,
      });
    };

    btnZoom.addEventListener("click", (e) => { e.stopPropagation(); triggerOpen(); });
    btnCopy.addEventListener("click", (e) => { e.stopPropagation(); void performCopy(getSource); });
    btnSave.addEventListener("click", (e) => { e.stopPropagation(); void performSave(getSource); });
    btnFolder.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!currentPath || !api?.revealProjectFileInExplorer) return;
      try { await api.revealProjectFileInExplorer(currentPath); }
      catch (err) { notify(`无法打开所在文件夹：${err?.message || err}`); }
    });
    actions.append(btnZoom, btnCopy, btnSave, btnFolder, btnMore);
    stage.append(actions);

    stage.addEventListener("click", triggerOpen);
    stage.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        triggerOpen();
      }
    });

    const caption = document.createElement("figcaption");
    caption.className = "reply-media-caption";
    const captionTitle = document.createElement("span");
    captionTitle.className = "reply-media-title";
    captionTitle.textContent = title || (filePath ? basenameOf(filePath) : "生成图片");
    captionTitle.title = currentPath || title || "";
    const captionMeta = document.createElement("span");
    captionMeta.className = "reply-media-meta";
    captionMeta.textContent = extLabel || "图片";
    caption.append(captionTitle, captionMeta);

    card.append(stage, caption);

    function applyFilePath(nextPath, resolvedExt) {
      currentPath = nextPath;
      card.dataset.artifactPath = nextPath;
      card.dataset.artifactName = basenameOf(nextPath);
      const ext = (resolvedExt || extFromPath(nextPath)).toLowerCase();
      if (ext) card.dataset.artifactExt = ext;
      if (!title) captionTitle.textContent = basenameOf(nextPath);
      captionTitle.title = nextPath;
      btnFolder.hidden = false;
      btnMore.hidden = false;
    }

    function setSource(src, { fallbackExt = extLabel, onError } = {}) {
      currentSource = src;
      img.onload = () => {
        card.classList.remove("is-loading");
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        card.dataset.aspect = classifyAspect(w, h);
        currentDims = w && h ? `${w} × ${h}` : "";
        const ext = (fallbackExt || extFromPath(currentPath)).toUpperCase();
        captionMeta.textContent = currentDims
          ? (ext ? `${currentDims} · ${ext}` : currentDims)
          : (ext || "图片");
        onLayoutChange?.();
      };
      img.onerror = () => {
        card.classList.remove("is-loading");
        if (onError) onError();
        else {
          card.classList.add("is-error");
          captionMeta.textContent = "无法加载";
        }
      };
      img.src = src;
    }

    return { card, applyFilePath, setSource };
  }

  function replaceWithFallback(card, label, rawFallback) {
    const fallback = document.createElement("span");
    fallback.className = "reply-media-missing";
    fallback.textContent = label || rawFallback || "图片暂不可用";
    fallback.title = rawFallback || label || "";
    card.replaceWith(fallback);
  }

  function appendInlineImage(parent, { ref, rawRef, alt, title, raw }) {
    const label = String(alt || title || "").trim() || basenameOf(ref);
    const { card, applyFilePath, setSource } = buildCard({
      title: label,
      extLabel: extFromPath(ref),
      filePath: ref,
      inlineRef: rawRef || ref,
    });
    parent.append(card);

    void resolveCached(ref).then((info) => {
      if (!card.isConnected) return;
      if (!info) {
        replaceWithFallback(card, `${label}（未找到本地图片）`, raw || ref);
        onLayoutChange?.();
        return;
      }
      applyFilePath(info.path, info.ext);
      const src = info.fileUrl || toLocalFileUrl(info.path);
      if (!src) {
        replaceWithFallback(card, `${label}（无法读取本地图片）`, raw || info.path);
        onLayoutChange?.();
        return;
      }
      setSource(src, {
        fallbackExt: info.ext || extFromPath(info.path),
        onError: () => {
          if (card.isConnected) replaceWithFallback(card, `${label}（图片加载失败）`, raw || info.path);
          onLayoutChange?.();
        },
      });
    });
    return card;
  }

  function collectRenderedPaths(host) {
    const set = new Set();
    if (!host) return set;
    host.querySelectorAll(".reply-media-card").forEach((card) => {
      const p = card.dataset.artifactPath;
      const r = card.dataset.inlineImageRef;
      if (p) set.add(p.toLowerCase());
      if (r) set.add(r.toLowerCase());
    });
    return set;
  }

  function appendResolvedImages(host, resolvedItems = []) {
    if (!host || !resolvedItems.length) return null;
    const existing = collectRenderedPaths(host);
    const fresh = resolvedItems.filter((item) => {
      const p = String(item?.path || "").trim();
      return p && isLocalImageRef(p) && !existing.has(p.toLowerCase());
    });
    if (!fresh.length) return null;

    const section = document.createElement("section");
    section.className = "reply-media-gallery is-deliverable-gallery";
    section.setAttribute("aria-label", "生成的图片");
    section.dataset.count = fresh.length === 1 ? "1" : fresh.length === 2 ? "2" : "many";

    for (const item of fresh) {
      const src = item.fileUrl || toLocalFileUrl(item.path);
      if (!src) continue;
      const { card, applyFilePath, setSource } = buildCard({
        title: item.name || basenameOf(item.path),
        extLabel: String(item.ext || extFromPath(item.path)).toUpperCase(),
        filePath: item.path,
      });
      applyFilePath(item.path, item.ext);
      section.append(card);
      setSource(src, {
        fallbackExt: item.ext || extFromPath(item.path),
        onError: () => {
          card.remove();
          if (!section.children.length) section.remove();
        },
      });
    }
    if (!section.children.length) return null;

    const tray = host.querySelector(".deliverables-tray");
    if (tray) host.insertBefore(section, tray);
    else host.append(section);
    onLayoutChange?.();
    return section;
  }

  function appendBinaryImages(host, images = [], task = null) {
    if (!host || !Array.isArray(images) || !images.length) return null;
    const valid = images.filter((img) => {
      if (!img) return false;
      const mime = String(img.mimeType || "").toLowerCase();
      if (!BINARY_IMAGE_MIMES.has(mime)) return false;
      return Boolean((typeof img.data === "string" && img.data.length > 0) || (typeof img.id === "string" && /^[a-f0-9]{64}$/.test(img.id)));
    });
    if (!valid.length) return null;

    const section = document.createElement("section");
    section.className = "reply-media-gallery is-binary-gallery";
    section.setAttribute("aria-label", "生成的图片");
    section.dataset.count = valid.length === 1 ? "1" : valid.length === 2 ? "2" : "many";

    for (let i = 0; i < valid.length; i += 1) {
      const item = valid[i];
      const extLabel = extFromMime(item.mimeType);
      const label = valid.length > 1 ? `生成图片 ${i + 1}` : "生成图片";
      const { card, setSource } = buildCard({ title: label, extLabel });
      section.append(card);
      if (typeof item.data === "string" && item.data.length > 0) {
        setSource(`data:${item.mimeType.toLowerCase()};base64,${item.data}`, { fallbackExt: extLabel });
      } else {
        const load = async () => {
          try {
            const activeTask = task || getTask();
            const dataUrl = await api?.getChatImage?.({
              taskId: activeTask?.id,
              sessionFile: activeTask?.sessionFile,
              id: item.id,
            });
            if (!card.isConnected) return;
            if (!dataUrl) throw new Error("原图不可用");
            setSource(dataUrl, { fallbackExt: extLabel });
          } catch {
            if (card.isConnected) {
              card.classList.remove("is-loading");
              card.classList.add("is-error");
              const meta = card.querySelector(".reply-media-meta");
              if (meta) meta.textContent = "不可用";
            }
          }
        };
        if (binaryObserver) {
          binaryReaders.set(card, load);
          binaryObserver.observe(card);
        } else {
          void load();
        }
      }
    }

    const tray = host.querySelector(".deliverables-tray");
    if (tray) host.insertBefore(section, tray);
    else host.append(section);
    onLayoutChange?.();
    return section;
  }

  return {
    appendInlineImage,
    appendResolvedImages,
    appendBinaryImages,
    collectRenderedPaths,
  };
}
