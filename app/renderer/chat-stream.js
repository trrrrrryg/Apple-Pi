// A single pending frame belongs to the currently attached conversation.
// Switching tasks or processing a structural event must drain it synchronously.
export function createDeltaBuffer(consume, scheduler = window, options = {}) {
  const getMode = typeof options?.getMode === "function" ? options.getMode : () => "active";
  const backgroundIntervalMs = Number.isFinite(options?.backgroundIntervalMs) ? Math.max(16, options.backgroundIntervalMs) : 140;
  const setTimer = scheduler.setTimeout?.bind(scheduler) ?? setTimeout;
  const clearTimer = scheduler.clearTimeout?.bind(scheduler) ?? clearTimeout;
  let frame = null;
  let timer = null;
  let pending = [];
  function cancelScheduled() {
    if (frame !== null) {
      scheduler.cancelAnimationFrame(frame);
      frame = null;
    }
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }
  function schedule() {
    if (frame !== null || timer !== null || !pending.length) return;
    const mode = getMode();
    if (mode === "hidden") return;
    if (mode === "background") timer = setTimer(flush, backgroundIntervalMs);
    else frame = scheduler.requestAnimationFrame(flush);
  }
  function flush() {
    cancelScheduled();
    const chunks = pending;
    pending = [];
    for (const { type, text } of chunks) consume(type, text);
  }
  function push(type, text) {
    if (!text) return;
    const last = pending.at(-1);
    if (last?.type === type) last.text += text;
    else pending.push({ type, text });
    schedule();
  }
  function wake() {
    schedule();
  }
  return { push, flush, wake };
}

// For pipe tables use the normal GFM renderer, parsing only the new complete
// rows with the same header. Keep the unfinished line as plain text.
function previewTable(state, pending, appendText) {
  const text = pending.data;
  const end = text.lastIndexOf("\n") + 1;
  if (!end) return;
  let rows = text.slice(0, end);
  if (!state.table) {
    const header = rows.match(/^\s*\|[^\n]+\n[ \t]*\|[ :|\t-]+\r?\n/);
    if (!header) return;
    const fragment = document.createDocumentFragment();
    appendText(fragment, header[0]);
    const body = fragment.querySelector("table tbody");
    if (!body) return;
    state.table = { body, header: header[0] };
    state.draft.before(fragment);
    pending.deleteData(0, header[0].length);
    rows = rows.slice(header[0].length);
  }
  if (!rows) return;
  if (/^(?![ \t]*\|).+/m.test(rows)) { state.table = null; return; }
  const fragment = document.createDocumentFragment();
  appendText(fragment, state.table.header + rows);
  const batch = fragment.querySelector("table tbody");
  if (!batch || batch.rows.length !== rows.split("\n").length - 1) return;
  state.table.body.append(...Array.from(batch.rows));
  pending.deleteData(0, rows.length);
}

// During streaming, commit only complete prose blocks. On finalization lex the
// prose region once for references and list continuations that cross blank lines.
function appendPreview(container, state, text, appendText) {
  if (!text) return;
  if (!state.tail) {
    state.table = null;
    state.previewScan = 0;
    state.tail = document.createElement("div");
    state.tail.className = "reply-preview";
    state.draft = document.createElement("div");
    state.draft.className = "ai-text-segment";
    state.draft.append(document.createTextNode(""));
    state.tail.append(state.draft);
    container.append(state.tail);
  }
  const pending = state.draft.firstChild;
  pending.appendData(text);
  if (!text.includes("\n")) return;
  if (state.table && /^[ \t]*\r?\n/.test(pending.data)) state.table = null;
  const source = pending.data;
  const boundary = /\r?\n[ \t]*\r?\n|^#{1,6}[ \t][^\n]*\n/gm;
  let end = 0;
  // Scan only the unfinished last line and newly appended text. A long table
  // with no paragraph break otherwise gets rescanned on every frame.
  const scanFrom = Math.max(0, state.previewScan || 0);
  for (const match of source.slice(scanFrom).matchAll(boundary)) end = scanFrom + match.index + match[0].length;
  const lastLineBreak = source.lastIndexOf("\n");
  state.previewScan = Math.max(0, lastLineBreak);
  if (!end) {
    previewTable(state, pending, appendText);
    state.previewScan = Math.max(0, pending.data.lastIndexOf("\n"));
    return;
  }
  if (state.table) {
    // 先把紧贴空白行之前的末尾表格行冲刷进活动表格，避免变成裸竖线文本
    previewTable(state, pending, appendText);
    state.table = null;
    const rem = pending.data;
    let remEnd = 0;
    for (const match of rem.matchAll(boundary)) remEnd = match.index + match[0].length;
    if (!remEnd) {
      state.previewScan = Math.max(0, rem.lastIndexOf("\n"));
      return;
    }
    const committed = document.createDocumentFragment();
    const trimmed = rem.slice(0, remEnd).trimEnd();
    if (trimmed) {
      appendText(committed, trimmed);
      state.draft.before(committed);
    }
    pending.deleteData(0, remEnd);
    state.previewScan = Math.max(0, pending.data.lastIndexOf("\n"));
    return;
  }
  const committed = document.createDocumentFragment();
  appendText(committed, source.slice(0, end).trimEnd());
  state.draft.before(committed);
  pending.deleteData(0, end);
  state.previewScan = Math.max(0, pending.data.lastIndexOf("\n"));
}

function updateOpenCode(container, state, language, body, appendCode) {
  if (!state.tail) {
    appendCode(container, language, "");
    state.tail = container.lastElementChild;
    state.code = state.tail.querySelector("code");
    state.code.append(document.createTextNode(""));
    state.numbers = state.tail.querySelector(".code-line-numbers").firstChild;
    state.line = 1;
  }
  state.tail.querySelector(".code-block-language").textContent = language || "代码";
  const delta = body.slice(state.code.firstChild.length);
  state.code.firstChild.appendData(delta);
  let numbers = "";
  for (let i = delta.indexOf("\n"); i !== -1; i = delta.indexOf("\n", i + 1)) {
    numbers += `\n${++state.line}`;
  }
  if (numbers) state.numbers.appendData(numbers);
}

// Finalized segments use the same link, code and diagram renderers as history.
export function createAssistantRenderer({ appendText, appendCode, appendDiagram, isDiagram }) {
  const states = new WeakMap();
  return function render(container, source, streaming = false) {
    let state = states.get(container);
    if (!state || !source.startsWith(state.source)) {
      container.replaceChildren();
      state = { source: "", cursor: 0, tail: null, inCode: false };
      states.set(container, state);
    }
    // A delimiter can arrive one backtick at a time across different frames.
    let scan = Math.max(state.cursor, state.source.length - 2);
    while (true) {
      const boundary = source.indexOf("```", scan);
      const end = boundary < 0 ? source.length : boundary;
      const pending = streaming && boundary < 0;
      if (!pending) {
        state.tail?.remove();
        state.tail = null;
      }
      if (state.inCode) {
        const raw = source.slice(state.cursor, end);
        const split = raw.indexOf("\n");
        const language = (split < 0 ? raw : raw.slice(0, split)).trim();
        const code = split < 0 ? "" : raw.slice(split + 1);
        if (pending) updateOpenCode(container, state, language, code, appendCode);
        else if (boundary >= 0 && isDiagram(language)) appendDiagram(container, code.replace(/\n$/, ""));
        else appendCode(container, language, code.replace(/\n$/, ""));
      } else if (pending) {
        appendPreview(container, state, source.slice(Math.max(state.cursor, state.source.length)), appendText);
      } else if (end > state.cursor) {
        appendText(container, source.slice(state.cursor, end));
      }
      if (boundary < 0) break;
      state.inCode = !state.inCode;
      state.cursor = scan = end + 3;
    }
    if (streaming) state.source = source;
    else states.delete(container);
  };
}
