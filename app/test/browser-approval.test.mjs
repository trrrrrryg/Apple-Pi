import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserApprovalGuard } from "../renderer/browser-approval.js";

const request = { taskId: "a", approvalId: "first", toolName: "browser_click" };
function fixture() {
  const view = Object.assign(new EventTarget(), {
    tab: "one", url: "https://example.test/", guest: 5, loading: false,
    getURL() { return this.url; },
    getWebContentsId() { return this.guest; },
    isLoadingMainFrame() { return this.loading; },
    async executeJavaScript() { return [12, "document", this.url]; },
  });
  return { view, guard: createBrowserApprovalGuard(view, () => view.tab) };
}

test("page approval can be used only once, by its task and for the approved action", async () => {
  const { guard, view } = fixture();
  const target = await guard.capture();
  for (const [task, action] of [["b", "click"], ["a", "type"], ["a", "click"]]) {
    assert.ok(guard.authorize(request, target));
    if (task === "a" && action === "click") {
      assert.deepEqual(guard.consume("first", task, action), [12, "document", view.url]);
    } else assert.throws(() => guard.consume("first", task, action), /已被阻止/);
    assert.throws(() => guard.consume("first", "a", "click"), /已被阻止/);
  }
});

test("navigation before approval or after approval but before dispatch invalidates the page", async () => {
  for (const change of [
    (view) => { view.guest++; },
    (view) => { view.tab = "other"; },
    (view) => { view.loading = true; },
    (view) => { view.url += "#changed"; },
    (_, guard) => guard.invalidate(),
    ...["did-start-navigation", "did-navigate", "did-navigate-in-page", "destroyed", "render-process-gone"]
      .map((type) => (view) => view.dispatchEvent(new Event(type))),
  ]) {
    const { view, guard } = fixture();
    const target = await guard.capture();
    assert.ok(guard.authorize(request, target));
    change(view, guard);
    assert.throws(() => guard.consume("first", "a", "click"), /已被阻止/);
    assert.equal(guard.authorize(request, target), false);
  }
});

test("missing document, in-flight navigation and cancellation fail closed", async () => {
  const { guard, view } = fixture();
  assert.ok(guard.authorize(request, await guard.capture()));
  guard.clear("a");
  assert.throws(() => guard.consume("first", "a", "click"), /已被阻止/);
  const target = guard.capture();
  guard.invalidate();
  assert.equal(await target, null);
  view.executeJavaScript = async () => { throw new Error("guest gone"); };
  assert.equal(await guard.capture(), null);
  assert.equal(guard.authorize(request, null), false);
});
