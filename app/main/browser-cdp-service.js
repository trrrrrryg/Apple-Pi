import { guestPageIdentity } from "../renderer/browser-approval.js";

const KEY_DEFS = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

const MODIFIER_BITS = {
  alt: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

function computeModifiers(modifiers) {
  if (!Array.isArray(modifiers)) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    const bit = MODIFIER_BITS[String(mod || "").trim().toLowerCase()];
    if (bit) mask |= bit;
  }
  return mask;
}

function normalizeKeySpec(rawKey) {
  const input = String(rawKey || "").trim();
  if (!input) throw new Error("请指定要按下的按键名称");
  const lower = input.toLowerCase();
  if (KEY_DEFS[lower]) return KEY_DEFS[lower];
  if (input.length === 1) {
    const upper = input.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(input);
    return {
      key: input,
      code: isLetter ? `Key${upper}` : (isDigit ? `Digit${input}` : ""),
      keyCode: upper.charCodeAt(0),
      text: input,
    };
  }
  throw new Error(`暂不支持的按键：${input}`);
}

function buildTargetLookupScript(ref, selector, expectedPage) {
  const serializedRef = JSON.stringify(typeof ref === "string" ? ref.trim() : "");
  const serializedSelector = JSON.stringify(typeof selector === "string" ? selector.trim() : "");
  const serializedExpected = JSON.stringify(expectedPage ?? null);
  return `(() => {
    const expectedPage = ${serializedExpected};
    const pageChanged = () => expectedPage && (${guestPageIdentity})().some((v, i) => v !== expectedPage[i]);
    if (pageChanged()) return { __pageChanged: true };
    const ref = ${serializedRef};
    const selector = ${serializedSelector};
    let el = null;
    if (ref) {
      el = document.querySelector(\`[data-applepi-ref="\${CSS.escape(ref)}"]\`);
      if (!el) throw new Error("未找到元素引用 " + ref + "，请先重新调用 browser_inspect");
    } else if (selector) {
      try { el = document.querySelector(selector); } catch { throw new Error("CSS 选择器格式无效"); }
      if (!el) throw new Error("当前页面没有找到匹配元素：" + selector);
    } else {
      throw new Error("请提供元素引用 ref（推荐）或 CSS 选择器 selector");
    }
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    return el;
  })()`;
}

export function createBrowserCdpService({ getWebContentsById, getHostWebContents } = {}) {
  const attachedGuests = new Set();

  function detachGuest(guest) {
    if (!guest) return;
    attachedGuests.delete(guest);
    try {
      if (!guest.isDestroyed?.() && guest.debugger?.isAttached?.()) {
        guest.debugger.detach();
      }
    } catch {}
  }

  function resolveGuest(webContentsId) {
    const id = Number(webContentsId);
    if (!Number.isInteger(id) || id <= 0) throw new Error("内置浏览器实例无效");
    const guest = getWebContentsById?.(id);
    if (!guest || guest.isDestroyed?.()) throw new Error("内置浏览器页面已关闭或尚未就绪");
    const host = getHostWebContents?.();
    if (!host || guest.hostWebContents !== host) {
      throw new Error("无权控制非当前窗口所属的浏览器页面");
    }
    return guest;
  }

  function ensureDebugger(guest) {
    const dbg = guest.debugger;
    if (!dbg) throw new Error("当前浏览器环境不支持原生 CDP 调试接口");
    if (!dbg.isAttached()) {
      dbg.attach("1.3");
      if (!attachedGuests.has(guest)) {
        attachedGuests.add(guest);
        guest.once?.("destroyed", () => attachedGuests.delete(guest));
      }
    }
    return dbg;
  }

  async function evaluateValue(dbg, expression) {
    const res = await dbg.sendCommand("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: false,
    });
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "页面脚本执行失败";
      throw new Error(String(msg).replace(/^Error:\s*/, "").split("\n")[0]);
    }
    return res?.result?.value;
  }

  async function evaluateObject(dbg, expression) {
    const res = await dbg.sendCommand("Runtime.evaluate", {
      expression,
      returnByValue: false,
      awaitPromise: false,
      userGesture: false,
    });
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "定位目标元素失败";
      throw new Error(String(msg).replace(/^Error:\s*/, "").split("\n")[0]);
    }
    return res?.result;
  }

  async function dispatchKey(dbg, rawKey, modifiers = []) {
    const spec = normalizeKeySpec(rawKey);
    const modMask = computeModifiers(modifiers);
    const hasModifierTextBlock = (modMask & 2) !== 0 || (modMask & 4) !== 0 || (modMask & 1) !== 0;
    const base = {
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
      modifiers: modMask,
    };
    await dbg.sendCommand("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      ...base,
      ...(spec.text && !hasModifierTextBlock ? { text: spec.text } : {}),
    });
    await dbg.sendCommand("Input.dispatchKeyEvent", {
      type: "keyUp",
      ...base,
    });
  }

  async function run({ webContentsId, action, payload = {}, expectedPage = null } = {}) {
    const guest = resolveGuest(webContentsId);
    const dbg = ensureDebugger(guest);

    if (action === "inspect") {
      const script = `(() => {
        const visibleText = (v, limit = 120) => String(v || "").replace(/\\s+/g, " ").trim().slice(0, limit);
        const isVisible = (el) => {
          if (!(el instanceof Element)) return false;
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        const buildSelector = (el) => {
          if (el.id) return "#" + CSS.escape(el.id);
          const name = el.getAttribute("name");
          if (name) return el.tagName.toLowerCase() + '[name="' + CSS.escape(name) + '"]';
          const aria = el.getAttribute("aria-label");
          if (aria && aria.length <= 48) return el.tagName.toLowerCase() + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
          return el.tagName.toLowerCase();
        };
        document.querySelectorAll("[data-applepi-ref]").forEach((node) => node.removeAttribute("data-applepi-ref"));
        const candidates = [...document.querySelectorAll("a[href], button, input:not([type='hidden']), textarea, select, [role='button'], [role='link'], [role='textbox'], [role='checkbox'], [role='radio'], [role='tab'], [contenteditable='true']")]
          .filter(isVisible)
          .slice(0, 60);
        const interactive = candidates.map((el, idx) => {
          const ref = "e" + (idx + 1);
          el.setAttribute("data-applepi-ref", ref);
          const tag = el.tagName.toLowerCase();
          const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : undefined;
          const isPassword = type === "password";
          const rawValue = (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)
            ? (isPassword ? (el.value ? "[已隐藏]" : "") : visibleText(el.value, 80))
            : undefined;
          const item = {
            ref,
            tag,
            ...(el.getAttribute("role") ? { role: el.getAttribute("role") } : {}),
            label: visibleText(el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt"), 80),
            ...(type ? { type } : {}),
            ...(rawValue ? { value: rawValue } : {}),
            ...(tag === "a" && el.getAttribute("href") ? { href: visibleText(el.href, 140) } : {}),
            ...(el instanceof HTMLInputElement && (type === "checkbox" || type === "radio") ? { checked: el.checked } : {}),
            ...(el.disabled ? { disabled: true } : {}),
            selector: buildSelector(el),
          };
          return item;
        });
        return {
          action: "inspect",
          engine: "cdp",
          title: document.title || "未命名页面",
          url: location.href,
          scroll: {
            y: Math.round(window.scrollY || 0),
            height: Math.round(document.documentElement.scrollHeight || 0),
            viewport: Math.round(window.innerHeight || 0),
          },
          text: visibleText(document.body?.innerText, 4000),
          interactive,
        };
      })()`;
      return await evaluateValue(dbg, script);
    }

    if (action === "click") {
      const lookup = buildTargetLookupScript(payload.ref, payload.selector, expectedPage);
      const script = `(() => {
        const el = ${lookup};
        if (el && el.__pageChanged) return { pageChanged: true };
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) throw new Error("目标元素当前不可见或尺寸为零");
        const x = Math.max(1, Math.min(window.innerWidth - 1, rect.left + rect.width / 2));
        const y = Math.max(1, Math.min(window.innerHeight - 1, rect.top + rect.height / 2));
        const expectedPage = ${JSON.stringify(expectedPage ?? null)};
        if (expectedPage && (${guestPageIdentity})().some((v, i) => v !== expectedPage[i])) return { pageChanged: true };
        const mouseOpts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0, buttons: 1 };
        try { el.dispatchEvent(new PointerEvent("pointerdown", { ...mouseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true })); } catch {}
        el.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
        try { el.dispatchEvent(new PointerEvent("pointerup", { ...mouseOpts, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true })); } catch {}
        el.dispatchEvent(new MouseEvent("mouseup", { ...mouseOpts, buttons: 0 }));
        el.click();
        return {
          action: "click",
          engine: "cdp",
          tag: el.tagName.toLowerCase(),
          ref: el.getAttribute("data-applepi-ref") || null,
          label: String(el.getAttribute("aria-label") || el.innerText || el.value || "").replace(/\\s+/g, " ").trim().slice(0, 80),
        };
      })()`;
      const result = await evaluateValue(dbg, script);
      if (result?.pageChanged) return { pageChanged: true };
      return result;
    }

    if (action === "type") {
      const text = String(payload.text ?? "");
      const clear = payload.clear !== false;
      const submit = payload.submit === true;
      const lookup = buildTargetLookupScript(payload.ref, payload.selector, expectedPage);
      const script = `(() => {
        const el = ${lookup};
        if (el && el.__pageChanged) return { pageChanged: true };
        const expectedPage = ${JSON.stringify(expectedPage ?? null)};
        if (expectedPage && (${guestPageIdentity})().some((v, i) => v !== expectedPage[i])) return { pageChanged: true };
        if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) {
          throw new Error("目标元素不支持文本输入");
        }
        const text = ${JSON.stringify(text)};
        const shouldClear = ${JSON.stringify(clear)};
        const shouldSubmit = ${JSON.stringify(submit)};
        if (el.isContentEditable) {
          el.textContent = shouldClear ? text : ((el.textContent || "") + text);
        } else {
          const nextValue = shouldClear ? text : ((el.value || "") + text);
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, nextValue);
          else el.value = nextValue;
        }
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        if (shouldSubmit) {
          const kOpts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
          const ok = el.dispatchEvent(new KeyboardEvent("keydown", kOpts));
          el.dispatchEvent(new KeyboardEvent("keypress", kOpts));
          el.dispatchEvent(new KeyboardEvent("keyup", kOpts));
          if (ok && el.form) {
            if (typeof el.form.requestSubmit === "function") el.form.requestSubmit();
            else el.form.submit?.();
          }
        }
        return {
          action: "type",
          engine: "cdp",
          tag: el.tagName.toLowerCase(),
          ref: el.getAttribute("data-applepi-ref") || null,
          count: text.length,
          submitted: shouldSubmit,
        };
      })()`;
      const result = await evaluateValue(dbg, script);
      if (result?.pageChanged) return { pageChanged: true };
      return result;
    }

    if (action === "press_key") {
      const spec = normalizeKeySpec(payload.key);
      const modMask = computeModifiers(payload.modifiers);
      const script = `(() => {
        const expectedPage = ${JSON.stringify(expectedPage ?? null)};
        if (expectedPage && (${guestPageIdentity})().some((v, i) => v !== expectedPage[i])) return { pageChanged: true };
        const target = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : document.body;
        const spec = ${JSON.stringify(spec)};
        const mask = ${modMask};
        const opts = {
          key: spec.key,
          code: spec.code,
          keyCode: spec.keyCode,
          which: spec.keyCode,
          altKey: (mask & 1) !== 0,
          ctrlKey: (mask & 2) !== 0,
          metaKey: (mask & 4) !== 0,
          shiftKey: (mask & 8) !== 0,
          bubbles: true,
          cancelable: true,
        };
        target.dispatchEvent(new KeyboardEvent("keydown", opts));
        if (spec.text) target.dispatchEvent(new KeyboardEvent("keypress", opts));
        target.dispatchEvent(new KeyboardEvent("keyup", opts));
        return { action: "press_key", engine: "cdp", key: spec.key };
      })()`;
      const result = await evaluateValue(dbg, script);
      if (result?.pageChanged) return { pageChanged: true };
      return result;
    }

    if (action === "scroll") {
      const direction = String(payload.direction || "bottom").toLowerCase();
      const amount = Math.min(4000, Math.max(80, Number.isFinite(Number(payload.amount)) ? Number(payload.amount) : 600));
      if (expectedPage) {
        const changed = await evaluateValue(
          dbg,
          `(${guestPageIdentity})().some((v, i) => v !== ${JSON.stringify(expectedPage)}[i])`,
        );
        if (changed) return { pageChanged: true };
      }
      if (direction === "down" || direction === "up") {
        const deltaY = direction === "down" ? amount : -amount;
        await evaluateValue(dbg, `window.scrollBy({ top: ${deltaY}, behavior: "instant" })`);
      } else {
        const toTop = direction === "top";
        await evaluateValue(dbg, `window.scrollTo({ top: ${toTop ? 0 : "document.documentElement.scrollHeight"}, behavior: "instant" })`);
      }
      const scroll = await evaluateValue(dbg, `({ y: Math.round(window.scrollY || 0), height: Math.round(document.documentElement.scrollHeight || 0), viewport: Math.round(window.innerHeight || 0) })`);
      return { action: "scroll", engine: "cdp", direction, scroll };
    }

    if (action === "screenshot") {
      const withTimeout = (promise, ms, label) => Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(label)), ms)),
      ]);

      await withTimeout(
        evaluateValue(dbg, "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))"),
        250,
        "raf timeout",
      ).catch(() => {});

      const encodeImage = (image) => {
        if (!image || image.isEmpty?.()) return null;
        const useJpeg = typeof image.toJPEG === "function";
        const buf = useJpeg ? image.toJPEG(80) : image.toPNG();
        return {
          base64: Buffer.from(buf).toString("base64"),
          mimeType: useJpeg ? "image/jpeg" : "image/png",
        };
      };

      const captureWithRetry = async (fn, timeoutMs, label, maxAttempts = 4, delayMs = 220) => {
        let lastErr = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            const image = await withTimeout(fn(), timeoutMs, label);
            const result = encodeImage(image);
            if (result) return result;
            lastErr = new Error("empty");
          } catch (err) {
            lastErr = err;
            const msg = String(err?.message || err);
            if (!msg.includes("UnknownVizError") || attempt === maxAttempts) throw err;
          }
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
        throw lastErr || new Error("empty");
      };

      const errors = [];
      let encoded = null;
      let captureSource = "";

      // Tier 1: guest.capturePage()（最快且仅包含网页内容）
      if (typeof guest.capturePage === "function") {
        try {
          encoded = await captureWithRetry(() => guest.capturePage(), 2500, "guest.capturePage 超时", 4, 220);
          if (encoded) captureSource = "guest";
        } catch (err) {
          errors.push(`guest:${err?.message || err}`);
        }
      }

      // Tier 2: host.capturePage(bounds)（回退裁剪宿主窗口对应区域，绝不抢鼠标与焦点）
      if (!encoded) {
        const host = getHostWebContents?.();
        const bounds = payload?.bounds;
        if (host && !host.isDestroyed?.() && typeof host.capturePage === "function"
          && bounds && Number(bounds.width) > 0 && Number(bounds.height) > 0) {
          try {
            const rect = {
              x: Math.max(0, Math.round(Number(bounds.x) || 0)),
              y: Math.max(0, Math.round(Number(bounds.y) || 0)),
              width: Math.max(1, Math.round(Number(bounds.width))),
              height: Math.max(1, Math.round(Number(bounds.height))),
            };
            encoded = await captureWithRetry(() => host.capturePage(rect), 3000, "host.capturePage 超时", 2, 220);
            if (encoded) captureSource = "host";
          } catch (err) {
            errors.push(`host:${err?.message || err}`);
          }
        } else {
          errors.push("host:skipped");
        }
      }

      // Tier 3: CDP Page.captureScreenshot 兜底
      if (!encoded) {
        try {
          const shot = await withTimeout(
            dbg.sendCommand("Page.captureScreenshot", { format: "jpeg", quality: 80 }),
            3000,
            "Page.captureScreenshot 超时",
          );
          if (shot?.data) {
            encoded = { base64: shot.data, mimeType: "image/jpeg" };
            captureSource = "cdp";
          } else {
            errors.push("cdp:empty");
          }
        } catch (err) {
          errors.push(`cdp:${err?.message || err}`);
        }
      }

      if (!encoded) {
        throw new Error(`网页后台截图失败：${errors.join(" | ") || "未获取到有效画面"}`);
      }
      const meta = await evaluateValue(dbg, `({ title: document.title || "未命名页面", url: location.href })`).catch(() => ({}));
      return {
        action: "screenshot",
        engine: "cdp",
        captureSource,
        mimeType: encoded.mimeType,
        base64: encoded.base64,
        title: meta?.title || "",
        url: meta?.url || "",
      };
    }

    throw new Error(`不支持的浏览器 CDP 操作：${action}`);
  }

  function dispose() {
    for (const guest of [...attachedGuests]) detachGuest(guest);
  }

  return { run, dispose };
}
