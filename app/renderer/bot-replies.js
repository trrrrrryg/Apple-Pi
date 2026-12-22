import { createDeltaBuffer } from "./chat-stream.js";
import { botFileTarget } from './reply-files.js';

function node(parent, className, text) {
  const element = document.createElement("div");
  element.className = className;
  if (text) element.textContent = text;
  parent.append(element);
  return element;
}

export function createBotReplies(host, makeReplyRenderer) {
  function user(parent, text) {
    const row = node(parent, "msg-row user");
    node(node(row, "msg-inner"), "bubble", text);
  }

  function assistant(parent) {
    const aiRow = node(parent, "msg-row assistant");
    const inner = node(aiRow, "msg-inner");
    const block = node(inner, "ai-block");
    const summary = node(block, "bot-steps-summary");
    summary.hidden = true;
    const content = node(block, "ai-text");
    const handle = { aiRow, inner, block, summary, content, text: '', steps: [] };
    handle.render = makeReplyRenderer(file => botFileTarget(file, handle.cwd));
    return handle;
  }

  function steps(handle, entries, running) {
    handle.summary.hidden = !entries.length;
    if (!entries.length) return;
    const labels = entries.map((item) => item.action || item.name || "tool");
    handle.summary.textContent = running
      ? `正在调用：${labels.at(-1)}…`
      : `已调用 ${entries.length} 项工具：${labels.join(" · ")}`;
  }

  function finish(handle, message) {
    handle.buffer?.flush();
    handle.block.classList.remove("streaming");
    steps(handle, message.steps?.length ? message.steps : handle.steps, false);
    handle.cwd = message.cwd || handle.cwd;
    handle.render(handle.content, String(message.text ?? ""));
    if (message.meta) node(node(handle.inner, "turn-metrics"), "turn-metrics-text", message.meta);
    if (host.contains(handle.aiRow)) host.scrollTop = host.scrollHeight;
  }

  function restore(history, active) {
    const fragment = document.createDocumentFragment();
    for (const message of history) {
      if (message.role === "user") user(fragment, message.text);
      else finish(assistant(fragment), message);
    }
    if (active) fragment.append(active.aiRow);
    host.replaceChildren(fragment);
    requestAnimationFrame(() => { host.scrollTop = host.scrollHeight; });
  }

  function start(text) {
    user(host, text);
    const handle = assistant(host);
    handle.block.classList.add("streaming");
    node(handle.content, "bot-thinking-hint", "正在思考…");
    handle.buffer = createDeltaBuffer(() => {
      const follow = host.contains(handle.aiRow) && host.scrollHeight - host.clientHeight - host.scrollTop <= 32;
      handle.render(handle.content, handle.text, true);
      if (follow) host.scrollTop = host.scrollHeight;
    });
    host.scrollTop = host.scrollHeight;
    return handle;
  }

  function fail(handle, message) {
    if (!handle) return;
    handle.buffer.flush();
    handle.block.classList.remove("streaming");
    handle.content.textContent = message;
    handle.content.style.color = "var(--danger)";
  }

  return { start, restore, finish, fail, steps };
}
