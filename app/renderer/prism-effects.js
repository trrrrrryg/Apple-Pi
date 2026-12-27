/* Obsidian Prism host logic adapted for Apple Pi, 2026-12-11.
   Upstream: RMvdesi/obsidian-prism, f7568cea57672d0d51dcee96d4f2e52b4a87601e (GPL-3.0-only).
   The home glyph host and conversation idle optics share a task-independent timeline here. */
(() => {
  const root = document.documentElement;
  const workspace = document.querySelector("#workspace");
  const rippleHost = document.querySelector(".prism-ripple-host");
  const horizonHost = document.querySelector(".horizon-aura-host");
  const vialCanvas = document.querySelector("#context-vial-canvas");
  if (!workspace || !rippleHost || !horizonHost) return;

  const core = window.__agCsRippleCore;
  const conv = window.__agPrismConvAura;
  const field = { canvas: rippleHost.querySelector("canvas"), renderer: null, prefer2D: false, recovery: 0 };
  const glow = { canvas: horizonHost.querySelector("canvas"), renderer: null, prefer2D: false, recovery: 0 };
  const vial = vialCanvas?.getContext("2d");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const { cellWidth, cellHeight } = core?.RIPPLE ?? {};
  const aura = { x: 0, y: 0, radius: 230, strength: 0, active: false };
  let theme;
  let fieldSize;
  let fieldDirty = true;
  let waves;
  let pointer;
  let lastMove;
  let carriedDistance = 0;
  let frame = 0;
  let fieldTime = 0;
  let lastFieldDraw = 0;
  let horizonTime = 0;
  let lastHorizonDraw = 0;
  let horizonCost = 0;
  let horizonTimer = 0;
  let vialValue = null;
  let vialStart = 0;
  let vialOrigin = 0;
  let visibleVialValue = 0;
  let vialDirty = false;

  function motionEnabled() {
    return !reduced.matches && root.dataset.motion !== "off" && !document.hidden && document.hasFocus()
      && root.dataset.windowHidden !== "true" && root.dataset.windowBlurred !== "true";
  }

  function readTheme() {
    const css = getComputedStyle(root);
    const dark = root.dataset.theme === "dark";
    const palette = root.dataset.palette;
    const warm = palette === "alabaster" || palette === "charcoal";
    const accent = root.dataset.accent;
    theme = {
      dark,
      ambient: root.dataset.background === "dynamic"
        ? (core?.parseAmbientScale(root.dataset.ambient) ?? Number(root.dataset.ambient ?? 1)) : 0,
      scrim: clamp(Number(root.dataset.scrim ?? 0.28), 0, 1),
      speed: clamp(Number(root.dataset.motionSpeed ?? 1), 0.2, 1),
      mode: root.dataset.motion,
      spectrum: !accent || accent === "prism" ? (warm ? "warm" : "default") : accent,
      fontFamily: css.getPropertyValue("--font-mono").trim() || "ui-monospace, Consolas, monospace",
      ink: core?.parseCssColorToRgb(css.getPropertyValue("--prism-glyph-ink")),
      fieldWave: core?.parseCssColorToRgb(css.getPropertyValue("--prism-glyph-wave")),
      wave: css.getPropertyValue("--prism-wave").trim(),
      light: css.getPropertyValue("--prism-light").trim(),
    };
    root.style.setProperty("--prism-ambient", String(theme.ambient));
  }

  function replaceCanvas(layer) {
    const fresh = layer.canvas.cloneNode(false);
    delete fresh.dataset.ready;
    layer.canvas.replaceWith(fresh);
    layer.canvas = fresh;
  }

  function mount(layer) {
    const create = () => {
      const canvas = layer.canvas;
      const options = {
        prefer2D: layer.prefer2D,
        onContextLost: () => recoverContext(layer, canvas),
      };
      if (layer === glow) return core.mountBrandHorizonGlow(canvas, { ...options, conv: true });
      return core.createGlyphField(canvas, fieldSize.cols, fieldSize.rows, waves, options);
    };
    if (!layer.prefer2D) {
      try {
        const renderer = create();
        if (renderer.mode !== "none") {
          layer.prefer2D = renderer.mode === "2d";
          return renderer;
        }
        renderer.dispose(true);
      } catch {
        // Shader or surface initialization failed. Use the original 2D renderer.
      }
      // A canvas with a bound WebGL context cannot subsequently bind a 2D context.
      replaceCanvas(layer);
      layer.prefer2D = true;
    }
    try {
      return create();
    } catch {
      return null;
    }
  }

  function initEngines() {
    if (!core) return;
    if (!glow.renderer && conv) glow.renderer = mount(glow);
    if (field.recovery || field.renderer?.isContextLost()) return;
    const width = rippleHost.clientWidth;
    const height = rippleHost.clientHeight;
    if (!width || !height) return;
    const cols = Math.ceil(width / cellWidth);
    const rows = Math.ceil(height / cellHeight);
    const dpr = Math.min(devicePixelRatio || 1, theme.mode === "subtle" ? 1 : theme.mode === "ultra" ? 2 : 1.5);
    if (fieldSize?.width === width && fieldSize?.height === height && fieldSize?.dpr === dpr) return;

    const gridWidth = cols * cellWidth;
    const gridHeight = rows * cellHeight;
    const gridChanged = fieldSize?.cols !== cols || fieldSize?.rows !== rows;
    fieldSize = { width, height, cols, rows, dpr };
    field.canvas.style.width = `${gridWidth}px`;
    field.canvas.style.height = `${gridHeight}px`;
    const pixelWidth = Math.round(gridWidth * dpr);
    const pixelHeight = Math.round(gridHeight * dpr);
    if (field.canvas.width !== pixelWidth) field.canvas.width = pixelWidth;
    if (field.canvas.height !== pixelHeight) field.canvas.height = pixelHeight;
    if (gridChanged) waves = core.createWaveField(cols, rows);
    if (field.renderer?.mode !== "none" && field.renderer?.resize(cols, rows, waves, dpr)) return;

    field.renderer?.dispose(true);
    field.renderer = mount(field);
  }

  function recoverContext(layer, canvas) {
    if (layer.canvas !== canvas || layer.recovery || layer.renderer?.mode !== "webgl2") return;
    delete canvas.dataset.ready;
    if (layer === glow) {
      clearTimeout(horizonTimer);
      horizonTimer = lastHorizonDraw = 0;
      horizonHost.setAttribute("data-unavailable", "");
    }

    // The upstream listener rebuilds WebGL resources before this listener runs.
    const restored = () => {
      clearTimeout(layer.recovery);
      layer.recovery = 0;
      refresh();
    };
    canvas.addEventListener("webglcontextrestored", restored, { once: true });
    layer.recovery = setTimeout(() => {
      layer.recovery = 0;
      canvas.removeEventListener("webglcontextrestored", restored);
      if (!layer.renderer.isContextLost()) {
        refresh();
        return;
      }
      try {
        layer.renderer.dispose(true);
      } catch {
        // The GPU surface is already unavailable.
      }
      replaceCanvas(layer);
      layer.prefer2D = true;
      layer.renderer = null;
      if (layer === field) fieldSize = undefined;
      refresh();
    }, 500);
  }

  function paintHorizon(refreshFrame = false) {
    clearTimeout(horizonTimer);
    horizonTimer = 0;
    const renderer = glow.renderer;
    const available = renderer && renderer.mode !== "none" && !renderer.isContextLost();
    horizonHost.toggleAttribute("data-unavailable", !available);
    if (!available || document.hidden) return;
    if (refreshFrame) {
      const rawDpr = devicePixelRatio || 1;
      const dpr = theme.mode === "ultra"
        ? core.resolveHorizonDpr(rawDpr, 0.9)
        : Math.max(0.75, core.resolveHorizonDpr(rawDpr, 0.75));
      renderer.resize(horizonHost.clientWidth, horizonHost.clientHeight, dpr);
      renderer.invalidate();
    }
    if (!theme.ambient) {
      renderer.clear();
      lastHorizonDraw = 0;
      return;
    }
    const animate = motionEnabled();
    const now = performance.now();
    if (animate && lastHorizonDraw) horizonTime += clamp(now - lastHorizonDraw, 0, 200) * theme.speed;
    lastHorizonDraw = animate ? now : 0;
    const optics = conv.computeConvAuraOptics("idle", 0, horizonTime, theme.dark, false);
    if (theme.dark && theme.spectrum === "warm") {
      optics.strength *= 0.9;
      optics.reach *= 0.93;
    }
    const params = {
      ...optics, dark: theme.dark, ambientIntensity: theme.ambient,
      spectrum: theme.spectrum, conv: true, continuous: true,
    };
    const drawStarted = performance.now();
    if (animate) renderer.draw(horizonTime, params);
    else renderer.drawStaticSnapshot(horizonTime, params);
    horizonCost = horizonCost * 0.85 + (performance.now() - drawStarted) * 0.15;
    glow.canvas.dataset.ready = "";
    if (animate) {
      const baseline = renderer.mode === "2d" ? 110 : theme.mode === "ultra" ? 40 : theme.mode === "subtle" ? 110 : 56;
      // Keep the same elapsed-time animation while reducing work on slower devices.
      const interval = Math.min(200, Math.max(baseline, Math.ceil(horizonCost * 4)));
      horizonTimer = setTimeout(paintHorizon, interval);
    }
  }

  function paintField(now) {
    const renderer = field.renderer;
    if (!renderer || renderer.mode === "none" || renderer.isContextLost() || !theme.ambient) return false;
    const animate = motionEnabled();
    const wasActive = aura.active;
    const age = animate && pointer ? now - pointer.at : 1200;
    const fade = clamp((1200 - Math.max(age, 750)) / 450, 0, 1);
    aura.active = fade > 0;
    aura.x = aura.active ? pointer.x : 0;
    aura.y = aura.active ? pointer.y : 0;
    aura.strength = theme.ambient * fade * fade * (3 - 2 * fade);
    if (fieldDirty || (animate && (aura.active || wasActive || renderer.busy()))) {
      const elapsed = animate && lastFieldDraw ? clamp(now - lastFieldDraw, 0, 50) * theme.speed : 0;
      lastFieldDraw = now;
      fieldTime += elapsed;
      if (animate) waves.advance(elapsed / 1000, 12);
      renderer.draw(fieldTime, {
        ink: theme.ink,
        wave: theme.fieldWave,
        fontFamily: theme.fontFamily,
        dark: theme.dark,
        spectrum: theme.spectrum,
        alphaScale: 1,
        ambientIntensity: theme.ambient,
        prismStrength: theme.ambient * (theme.spectrum === "mono" ? 0.45 : 1),
        aura,
        auraPhase: fieldTime * 0.0006,
      }, !animate);
      field.canvas.dataset.ready = "";
      fieldDirty = false;
    }
    return animate && (aura.active || renderer.busy());
  }

  function updateCalmZone() {
    if (!field.renderer || !fieldSize) return;
    // Keep the reading zone stable when a conversation is opened or new turns render.
    const { width, height } = fieldSize;
    const readingWidth = Math.min(830, width * 0.7);
    field.renderer.setCalmZones([{
      x: (width - readingWidth) / 2, y: height * 0.21, w: readingWidth, h: height * 0.58,
      alpha: 1 - theme.scrim,
    }]);
  }

  function fitVial() {
    const width = vialCanvas.clientWidth;
    const height = vialCanvas.clientHeight;
    if (!width || !height) return [0, 0];
    const ratio = Math.min(devicePixelRatio || 1, 1.5);
    const pixels = [Math.round(width * ratio), Math.round(height * ratio)];
    if (vialCanvas.width !== pixels[0] || vialCanvas.height !== pixels[1]) {
      vialCanvas.width = pixels[0];
      vialCanvas.height = pixels[1];
    }
    vial.setTransform(ratio, 0, 0, ratio, 0, 0);
    return [width, height];
  }

  function drawVial(now) {
    if (!vial || vialValue === null) return false;
    const [width, height] = fitVial();
    if (!width || !height) return false;
    const progress = motionEnabled() ? clamp((now - vialStart) * theme.speed / 580, 0, 1) : 1;
    visibleVialValue = vialOrigin + (vialValue - vialOrigin) * (1 - (1 - progress) ** 3);
    vial.clearRect(0, 0, width, height);
    vial.save();
    vial.beginPath();
    vial.roundRect(0.5, 0.5, width - 1, height - 1, height / 2);
    vial.clip();
    vial.fillStyle = theme.dark ? "#283445" : "#dce5f5";
    vial.fillRect(0, 0, width, height);
    const fill = width * visibleVialValue / 100;
    const liquid = vial.createLinearGradient(0, 0, 0, height);
    liquid.addColorStop(0, theme.wave);
    liquid.addColorStop(1, theme.light);
    const swing = Math.sin(progress * Math.PI * 3) * (1 - progress) * 3;
    if (visibleVialValue > 0) {
      vial.beginPath();
      vial.moveTo(0, 0);
      vial.lineTo(fill - swing, 0);
      vial.bezierCurveTo(fill + 3, 4, fill - 3, height - 4, fill + swing, height);
      vial.lineTo(0, height);
      vial.closePath();
      vial.fillStyle = liquid;
      vial.fill();
    }
    vial.fillStyle = "#ffffff35";
    vial.fillRect(3, 2, width - 6, 2);
    vial.restore();
    vialCanvas.dataset.ready = "";
    return progress < 1;
  }

  function drawFrame(now) {
    frame = 0;
    const fieldActive = paintField(now);
    const vialActive = vialDirty && drawVial(now);
    vialDirty = vialActive;
    if (fieldActive || vialActive) wake();
    else lastFieldDraw = 0;
  }

  function wake() {
    if (!frame && !document.hidden) frame = requestAnimationFrame(drawFrame);
  }

  function refresh() {
    clearTimeout(horizonTimer);
    horizonTimer = 0;
    if (document.hidden) return;
    readTheme();
    if (root.dataset.background !== "dynamic") {
      // Release GPU/WebGL surfaces whenever switching off dynamic background.
      if (field.renderer) {
        try { field.renderer.dispose?.(true); } catch {}
        field.renderer = null;
        fieldSize = undefined;
        field.canvas.width = 0;
        field.canvas.height = 0;
      }
      if (glow.renderer) {
        try { glow.renderer.dispose?.(true); } catch {}
        glow.renderer = null;
        glow.canvas.width = 0;
        glow.canvas.height = 0;
      }
      if (vialValue !== null) {
        vialDirty = true;
        wake();
      }
      return;
    }
    initEngines();
    updateCalmZone();
    fieldDirty = vialDirty = true;
    field.renderer?.invalidate();
    paintHorizon(true);
    wake();
  }

  function toGrid(event) {
    const rect = rippleHost.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function clearPointer() {
    pointer = lastMove = undefined;
    carriedDistance = 0;
  }

  const INTERACTIVE_OR_CONTENT_SELECTOR = [
    "button", "a", "input", "select", "textarea", "[role='button']", "[contenteditable]",
    ".thinking", ".tool-card", ".tool-read-batch", "[data-card]", ".bubble", ".code-block",
    ".mermaid-diagram", ".mermaid-block", ".plan-card", ".composer-box", ".workspace-top-actions",
    ".subview-card", ".plan-list-popover", ".composer-menu-popover", ".conversation-menu-popover",
    ".project-binding-popover", ".provider-quota-popover", ".prism-context-popover", ".popover",
    ".composer-plus-popover", ".effort-quick-popover", ".mini-review-panel", ".mini-review-modal-overlay", ".deliverables-tray",
    ".prism-suggestions", ".home-metrics-strip", ".placeholder-suggestions",
  ].join(", ");

  function acceptsPointer(target) {
    return target instanceof Element && !target.closest(INTERACTIVE_OR_CONTENT_SELECTOR);
  }

  workspace.addEventListener("pointermove", (event) => {
    if (!motionEnabled() || !theme.ambient) return;
    const { x, y } = toGrid(event);
    const now = performance.now();
    const rim = event.target.closest("[data-prism-rim]");
    if (rim) {
      const box = rim.getBoundingClientRect();
      rim.style.setProperty("--prism-pointer-x", `${event.clientX - box.left}px`);
      rim.style.setProperty("--prism-pointer-y", `${event.clientY - box.top}px`);
      rim.style.setProperty("--prism-rim-color", `color-mix(in srgb, ${theme.wave} 9%, transparent)`);
    }
    if (!waves || !field.renderer || field.renderer.mode === "none" || field.renderer.isContextLost()) return;
    if (!rim && lastMove && acceptsPointer(event.target)) {
      const distance = Math.hypot(x - lastMove.x, y - lastMove.y);
      const speed = distance / Math.max(0.004, (now - lastMove.at) / 1000);
      if (speed >= 220) {
        carriedDistance += distance;
        if (carriedDistance >= 42) {
          carriedDistance = Math.min(20, carriedDistance - 42);
          waves.skimmer(Math.floor(x / cellWidth), Math.floor(y / cellHeight), clamp((speed - 220) / 1800, 0.05, 1));
        }
      } else carriedDistance *= 0.85;
    } else carriedDistance = 0;
    pointer = lastMove = { x, y, at: now };
    wake();
  }, { passive: true });

  workspace.addEventListener("pointerleave", () => {
    clearPointer();
    if (theme?.ambient && motionEnabled()) wake();
  }, { passive: true });

  workspace.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !acceptsPointer(event.target) || !motionEnabled() || !theme.ambient || !waves ||
        !field.renderer || field.renderer.mode === "none" || field.renderer.isContextLost()) return;
    const { x, y } = toGrid(event);
    waves.disturb(Math.floor(x / cellWidth), Math.floor(y / cellHeight));
    field.renderer.invalidate();
    wake();
  }, { passive: true });

  function sleep() {
    clearTimeout(horizonTimer);
    if (frame) cancelAnimationFrame(frame);
    horizonTimer = frame = lastFieldDraw = lastHorizonDraw = 0;
    clearPointer();
  }

  function updateMotion() {
    sleep();
    if (fieldSize && waves?.active() && !motionEnabled()) {
      const { cols, rows, dpr } = fieldSize;
      waves = core.createWaveField(cols, rows);
      field.renderer?.resize(cols, rows, waves, dpr);
    }
    refresh();
  }

  window.addEventListener("blur", sleep);
  window.addEventListener("focus", refresh);
  window.addEventListener("resize", refresh);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) sleep();
    else refresh();
  });
  reduced.addEventListener("change", updateMotion);
  new ResizeObserver(refresh).observe(workspace);
  new MutationObserver(updateMotion).observe(root, {
    attributes: true,
    attributeFilter: ["data-background", "data-theme", "data-palette", "data-accent", "data-motion", "data-motion-speed", "data-ambient", "data-scrim"],
  });

  window.PiPrism = {
    setContext(percent) {
      if (!vial || !vialCanvas) return;
      const next = Number.isFinite(percent) ? clamp(percent, 0, 100) : null;
      if (vialValue === next) return;
      vialOrigin = visibleVialValue;
      vialStart = performance.now();
      vialValue = next;
      vialDirty = true;
      vialCanvas.toggleAttribute("data-has-value", next !== null);
      vialCanvas.toggleAttribute("data-ready", next !== null);
      wake();
    },
  };

  refresh();
})();
