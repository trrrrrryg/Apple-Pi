export function queueInfo(state) {
  if (!state.queued) return null;
  const project = /同目录|写入|项目目录|cwd|write/i.test(state.queueReason ?? "");
  const position = Number.isSafeInteger(state.queuePosition) && state.queuePosition > 0
    ? `队列第 ${state.queuePosition} 位` : "排队中";
  return {
    label: project ? "等待项目写入" : "排队中",
    message: `${position} · ${project ? "等待项目写入完成" : "等待空闲任务名额"}`,
  };
}

export function paintQueue(composer, row, info, disabled) {
  composer.hidden = !info;
  const status = composer.querySelector('[role="status"]');
  if (status.textContent !== (info?.message || "")) status.textContent = info?.message || "";
  composer.querySelector("button").disabled = disabled;
  const label = row?.querySelector(".agent-starting-status span:last-child");
  if (label && info) {
    row.dataset.queued = "true";
    label.textContent = info.label;
  } else if (label && row.dataset.queued) {
    delete row.dataset.queued;
    label.textContent = "Agent 正在启动…";
  }
}

export function combineDraft(submitted, newer) {
  if (!newer || !(newer.text || newer.attachments.length || newer.tags.length)) return submitted;
  const merge = (original, extra, key) => [...new Map(
    [...original, ...extra].map((item) => [key(item), item])
  ).values()];
  return {
    text: [submitted.text, newer.text].filter(Boolean).join("\n"),
    attachments: merge(submitted.attachments, newer.attachments, (item) => item.path),
    tags: merge(submitted.tags, newer.tags, (tag) => `${tag.kind}:${tag.id}`),
  };
}

export function initToolDisplay(root, choices) {
  const key = "pi_tool_display";
  let preferred;
  try { preferred = localStorage.getItem(key); } catch { /* use default */ }
  const radios = [...choices.querySelectorAll("input")];
  function display(mode) {
    root.dataset.toolDisplay = radios.some((radio) => radio.value === mode) ? mode : "standard";
    radios.forEach((radio) => { radio.checked = radio.value === root.dataset.toolDisplay; });
  }
  display(preferred);
  choices.addEventListener("change", (event) => {
    display(event.target.value);
    try { localStorage.setItem(key, root.dataset.toolDisplay); } catch { /* keep this session's choice */ }
  });
}

export function bindProjectMenu(header, menu, open) {
  header.setAttribute("aria-keyshortcuts", "Shift+F10");
  header.setAttribute("aria-controls", menu.id);
  header.addEventListener("keydown", (event) => {
    if (!(event.key === "F10" && event.shiftKey) && event.key !== "ContextMenu") return;
    event.preventDefault();
    const rect = header.getBoundingClientRect();
    open(rect.left + 12, rect.bottom);
    menu.querySelector("button").focus();
  });
}
