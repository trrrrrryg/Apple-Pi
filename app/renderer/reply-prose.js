import { marked } from "../node_modules/marked/lib/marked.esm.js";
import { canOpenReplyFile } from './reply-files.js';
import { isLocalImageRef } from './reply-media.js';

const extension = /\.(?:[cm]?js|tsx?|jsx|vue|html|css|scss|less|jsonl?|mdx?|txt|ya?ml|toml|ini|env|py|java|go|rs|c|h|cpp|hpp|cs|php|rb|swift|kt|sql|xml|sh|bat|ps1|png|jpe?g|gif|webp|svg|pdf|docx?|xlsx?|pptx?)/i;
const fileName = new RegExp(extension.source + "$", "i");
const mention = new RegExp(
  String.raw`(?:[a-z]:[\\/][^<>:"|?*\r\n]+?|(?<![\w.\-\u4e00-\u9fff])(?:[\w.\-\u4e00-\u9fff]+[\\/])*[\w.\-\u4e00-\u9fff]+)` +
  extension.source + String.raw`(?![a-z0-9_])`, "gi",
);

// Neither the text of a model reply nor a lexer token supplies a DOM tag or URL attribute.
export function replyLinkKind(target) {
  if (!target || /[\x00-\x1f\x7f]/.test(target)) return null;
  if (/^https?:\/\//i.test(target)) {
    try {
      const url = new URL(target);
      return url.hostname && !url.username && !url.password ? "url" : null;
    } catch { return null; }
  }
  if (/^[\\/]{2}/.test(target) || /[:<>"|?*]/.test(target.replace(/^[a-z]:[\\/]/i, ""))) return null;
  return fileName.test(target) ? "file" : null;
}

function node(parent, tag, className) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  parent.append(element);
  return element;
}

export function replyImageKind(target) {
  return isLocalImageRef(target) ? "local-image" : null;
}

export function createProseRenderer({ openUrl, openFile, onError, appendCode, resolveFile = file => file, appendImage = null }) {
  // Cache syntax only. Links and controls must be resolved for the current task.
  const parsed = new Map();
  let cachedChars = 0;
  function parse(text) {
    if (parsed.has(text)) return parsed.get(text);
    const parts = marked.lexer(text, { gfm: true });
    if (text.length >= 64 && text.length <= 32768) {
      while (parsed.size >= 96 || cachedChars + text.length > 262144) {
        const oldest = parsed.keys().next().value;
        cachedChars -= oldest.length;
        parsed.delete(oldest);
      }
      parsed.set(text, parts);
      cachedChars += text.length;
    }
    return parts;
  }
  function appendLink(parent, target, label, fallback = label) {
    const kind = replyLinkKind(target);
    if (!kind) {
      parent.append(fallback);
      return;
    }
    const visible = kind === 'file' && label && label !== target ? `${label}（${target}）` : label || target;
    if (kind === 'file') {
      target = resolveFile(target);
      if (!target || replyLinkKind(target) !== 'file') return parent.append(visible);
    }
    const link = node(parent, "button", `inline-link ${kind}-link`);
    link.type = "button";
    link.textContent = visible;
    link.title = `${kind === 'url' ? '打开链接' : canOpenReplyFile(target) ? '打开文件' : '在文件夹中显示'} · ${target}`;
    if (kind === "file") link.dataset.fileRef = target;
    link.addEventListener("click", async () => {
      try {
        await (kind === "url" ? openUrl(target) : openFile(target));
      } catch (error) {
        onError(`${kind === "url" ? "打开链接" : "打开文件"}失败：${error?.message ?? error}`);
      }
    });
  }

  function textWithFiles(parent, text) {
    let cursor = 0;
    if (extension.test(text)) {
      for (const match of text.matchAll(mention)) {
        if (match.index > cursor) parent.append(text.slice(cursor, match.index));
        appendLink(parent, match[0], match[0]);
        cursor = match.index + match[0].length;
      }
    }
    if (cursor < text.length) parent.append(text.slice(cursor));
  }

  // Give dense, unformatted Chinese replies visual breaks without rewriting the
  // transcript, Markdown, explicit line breaks, or file links.
  function proseText(parent, text) {
    if (text.length < 150 || /[\r\n]/.test(text) || !/[\u4e00-\u9fff]/.test(text)) {
      return textWithFiles(parent, text);
    }
    let start = 0;
    for (const match of text.matchAll(/[。！？]+[”’」』）】]*/gu)) {
      const end = match.index + match[0].length;
      if (end - start < 72 || text.length - end < 32) continue;
      textWithFiles(node(parent, "span", "reply-passage"), text.slice(start, end));
      start = end;
    }
    textWithFiles(start ? node(parent, "span", "reply-passage") : parent, text.slice(start));
  }

  function table(parent, token) {
    const wrapper = node(parent, "div", "reply-table");
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", `表格 · ${token.header.map((cell) => cell.text).join("、").slice(0, 100)}`);
    const grid = node(wrapper, "table");
    function row(group, cells, header) {
      const tr = node(group, "tr");
      for (const cell of cells) {
        const td = node(tr, header ? "th" : "td");
        if (header) td.scope = "col";
        if (cell.align === "center" || cell.align === "right") td.style.textAlign = cell.align;
        tokens(td, cell.tokens);
      }
    }
    row(node(grid, "thead"), token.header, true);
    const body = node(grid, "tbody");
    for (const cells of token.rows) row(body, cells, false);
  }

  function appendLocalImage(parent, token) {
    if (typeof appendImage !== "function" || replyImageKind(token.href) !== "local-image") {
      parent.append(token.raw ?? token.text ?? "");
      return;
    }
    const resolved = resolveFile(token.href);
    if (!resolved || replyImageKind(resolved) !== "local-image") {
      parent.append(token.raw ?? token.text ?? "");
      return;
    }
    appendImage(parent, {
      ref: resolved,
      rawRef: token.href,
      alt: token.text || "",
      title: token.title || "",
      raw: token.raw || "",
    });
  }

  function list(parent, token) {
    const group = node(parent, token.ordered ? "ol" : "ul");
    if (token.ordered) group.start = token.start;
    for (const item of token.items) {
      const li = node(group, "li");
      const marker = token.ordered && item.raw.match(/^\s*(\d+)[.)]/);
      if (marker) li.value = Number(marker[1]);
      if (item.task) li.append(item.checked ? "☑ " : "☐ ");
      tokens(li, item.tokens);
    }
  }

  function tokens(parent, items) {
    for (const token of items) {
      switch (token.type) {
        case "space": break;
        case "br": node(parent, "br"); break;
        case "hr": node(parent, "hr"); break;
        case "text":
          if (token.tokens) tokens(parent, token.tokens);
          else textWithFiles(parent, token.text);
          break;
        case "escape": parent.append(token.text); break;
        case "paragraph": {
          const imageTokens = [];
          const onlyLocalImages = typeof appendImage === "function" && token.tokens.length > 0 && token.tokens.every((item) => {
            if (item.type === "image" && replyImageKind(item.href) === "local-image") {
              imageTokens.push(item);
              return true;
            }
            if (item.type === "br") return true;
            if (item.type === "text" && !String(item.text ?? "").trim()) return true;
            return false;
          });
          if (onlyLocalImages && imageTokens.length > 0) {
            const gallery = node(parent, "div", "reply-media-gallery is-inline-gallery");
            gallery.dataset.count = imageTokens.length === 1 ? "1" : imageTokens.length === 2 ? "2" : "many";
            for (const imgToken of imageTokens) appendLocalImage(gallery, imgToken);
            break;
          }
          const paragraph = node(parent, "p");
          if (token.tokens.length === 1 && token.tokens[0].type === "text") proseText(paragraph, token.tokens[0].text);
          else tokens(paragraph, token.tokens);
          break;
        }
        case "image": appendLocalImage(parent, token); break;
        case "heading": tokens(node(parent, token.depth <= 2 ? "h2" : "h3"), token.tokens); break;
        case "blockquote": tokens(node(parent, "blockquote"), token.tokens); break;
        case "strong": tokens(node(parent, "strong"), token.tokens); break;
        case "em": tokens(node(parent, "em"), token.tokens); break;
        case "del": tokens(node(parent, "del"), token.tokens); break;
        case "code": appendCode(parent, token.lang || "", token.text); break;
        case "codespan": {
          const code = node(parent, "code", "reply-inline-code");
          if (replyLinkKind(token.text)) appendLink(code, token.text, token.text);
          else code.textContent = token.text;
          break;
        }
        case "link": {
          // GFM considers Chinese sentence punctuation part of an unbracketed URL.
          if (token.raw === token.href && /^https?:\/\//i.test(token.href)) {
            const target = token.href.split(/[。，！？；：、）】」》]/, 1)[0];
            appendLink(parent, target, target);
            if (target.length < token.raw.length) parent.append(token.raw.slice(target.length));
          } else appendLink(parent, token.href, token.text, token.raw);
          break;
        }
        case "table": table(parent, token); break;
        case "list": list(parent, token); break;
        // HTML, embedded images and unsupported syntax remain visible as literal source.
        default: parent.append(token.raw ?? token.text ?? "");
      }
    }
  }

  return function appendProse(container, text) {
    if (!text) return;
    const segment = node(container, "div", "ai-text-segment reply-prose");
    try {
      const parts = parse(text);
      const plain = parts.every((part) => part.type === "space" ||
        (part.type === "paragraph" && part.tokens.every((item) => item.type === "text")));
      if (plain && parts.filter(part => part.type === "paragraph").length <= 1) {
        segment.classList.add("reply-plain");
        proseText(segment, text);
      } else tokens(segment, parts);
    } catch {
      segment.classList.add("reply-plain");
      segment.textContent = text;
    }
  };
}
