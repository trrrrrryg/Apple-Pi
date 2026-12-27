export const PAGE_CHANGED = "浏览器页面已变化或无法核实，操作已被阻止。请重新确认页面并发起操作。";

// Also check inside the guest, in the same script as the action. Navigation can
// commit between checking the webview and executing JavaScript in its document.
export function guestPageIdentity() {
  return [performance.timeOrigin, window.navigation?.currentEntry?.id, location.href];
}

export function createBrowserApprovalGuard(initialView, currentTab) {
  let view = initialView;
  let generation = 0;
  let listenerController = null;
  const approved = new Map();
  const invalidate = () => { generation++; };
  const onEvent = (detail) => {
    if (detail.isMainFrame !== false) invalidate();
  };
  function bindView(nextView) {
    listenerController?.abort();
    listenerController = null;
    view = nextView;
    invalidate();
    if (!view?.addEventListener) return;
    listenerController = new AbortController();
    const signal = listenerController.signal;
    for (const event of ["did-start-navigation", "did-navigate", "did-navigate-in-page", "destroyed", "render-process-gone"]) {
      view.addEventListener(event, onEvent, { signal });
    }
  }
  bindView(initialView);

  function matches(target) {
    try {
      return Boolean(target && target.generation === generation && target.tab === currentTab()
        && target.guest === view.getWebContentsId() && !view.isLoadingMainFrame()
        && target.identity[2] === view.getURL());
    } catch {
      return false;
    }
  }

  async function capture() {
    let timer;
    try {
      if (!currentTab() || !view || view.isLoadingMainFrame()) return null;
      const target = { generation, tab: currentTab(), guest: view.getWebContentsId() };
      target.identity = await Promise.race([
        view.executeJavaScript(`(${guestPageIdentity})()`),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 3000); }),
      ]);
      const [origin, entry, url] = target.identity ?? [];
      return Number.isFinite(origin) && entry && url && matches(target) ? target : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    attach: bindView,
    capture,
    invalidate,
    authorize(request, target) {
      if (!matches(target)) return false;
      approved.set(request.approvalId, { taskId: request.taskId, name: request.toolName, target });
      return true;
    },
    consume(approvalId, taskId, action) {
      const record = approved.get(approvalId);
      approved.delete(approvalId);
      if (record?.taskId !== taskId || record?.name !== "browser_" + action || !matches(record?.target)) {
        throw new Error(PAGE_CHANGED);
      }
      return record.target.identity;
    },
    revoke(approvalId) { approved.delete(approvalId); },
    clear(taskId) {
      for (const [id, record] of approved) if (record.taskId === taskId) approved.delete(id);
    },
  };
}
