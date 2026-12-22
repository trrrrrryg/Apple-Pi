// Page boundaries are user turns, so a tool result never loses its invocation.
export function createHistoryPager(history, limit = 50) {
  let end = history.length;
  let omittedTurns = history.reduce((sum, message) => sum + Number(message.role === "user"), 0);
  return function nextPage() {
    let start = Math.max(0, end - Math.max(1, limit));
    while (start > 0 && history[start].role !== "user") start--;
    const messages = history.slice(start, end);
    omittedTurns -= messages.filter((message) => message.role === "user").length;
    end = start;
    return { messages, omittedTurns, hasMore: start > 0 };
  };
}

export function countChatTurns(chat) {
  const omitted = chat.querySelector(".load-earlier")?.dataset.omittedTurns;
  return Number(omitted || 0) + chat.querySelectorAll(".msg-row.user").length;
}

export function mountHistory(chat, history, renderPage, fetchPage) {
  const next = Array.isArray(history) ? createHistoryPager(history) : null;
  let cursor;
  const button = document.createElement("button");
  button.className = "load-earlier";
  button.type = "button";
  button.textContent = "加载更早的消息";
  function insert(previous, { messages, omittedTurns, hasMore, priorUsage, cursor: following }) {
    const page = document.createElement("div");
    renderPage(page, messages, omittedTurns, priorUsage);
    cursor = following;
    const anchor = button.nextElementSibling;
    const before = anchor?.getBoundingClientRect().top;
    button.dataset.omittedTurns = String(omittedTurns);
    button.after(...page.childNodes);
    if (!hasMore) {
      if (previous && document.activeElement === button && anchor) {
        anchor.tabIndex = -1;
        anchor.focus({ preventScroll: true });
      }
      button.remove();
    }
    if (anchor && chat.contains(anchor)) chat.scrollTop += anchor.getBoundingClientRect().top - before;
  }
  button.addEventListener("click", async (event) => {
    // Avoid collapsing open tool cards in the document's outside-click handler.
    event.stopPropagation();
    if (button.getAttribute('aria-busy') === 'true') return;
    button.setAttribute('aria-busy', 'true');
    button.textContent = '正在加载…';
    try {
      const result = next ? next() : await fetchPage(cursor);
      if (chat.contains(button)) insert(true, result);
      button.textContent = '加载更早的消息';
    } catch (error) {
      button.textContent = '加载失败，点击重试';
      button.title = error.message;
    } finally {
      button.removeAttribute('aria-busy');
    }
  });
  chat.replaceChildren(button);
  insert(false, next ? next() : history);
}
