const selectors = {
  workspace: '#workspace', sidenav: '#sidenav', titlebar: '#app-titlebar',
  toolbar: '.workspace-top-actions', workbench: '#change-review-panel',
  user: '.msg-row.user .bubble',
  assistant: '.msg-row.assistant .ai-block', composer: ':is(.composer-box,.bot-composer-box)',
  settings: ':is(.settings-modal,.menu-settings-modal)',
  popup: `:is(dialog, [role="dialog"], [role="alertdialog"], [role="menu"], .ui-toast,
    .composer-menu-popover, .project-binding-popover,
    .account-popover, .prism-context-popover, .provider-quota-popover, .autocomplete-dropdown,
    .project-context-menu, .task-context-menu, .artifact-context-menu, .context-submenu,
    .workbench-tab-menu):not(.settings-modal,.menu-settings-modal)`,
  card: `:is(.plan-card, .message-queue-card, [data-card], .tool-card, .attachment-card, .local-model-card,
    .integration-card, .bot-card, .subview-card, .deliverable-card, .deliverables-tray,
    .bot-global-card, .provider-card)`,
  button: ':is(.new-task-btn, .prism-suggestions button, .bot-starter-chip, .team-chip, .task-approval-chip, .ui-btn-ghost:not(.ui-btn-ghost-danger), .general-setting-btn, .subview-secondary-btn, .project-binding-btn, .bot-card-action):not(:disabled)',
  send: '.send-btn:not(:disabled):not(.is-stopping)',
  code: '.code-block',
};
const interaction = ':is(:hover,:active,:focus-visible,[aria-expanded="true"],[aria-pressed="true"])';
const composerTools = '.composer-box :is(.composer-ghost-icon-btn,.composer-ghost-mode-btn,.context-ring-btn,.composer-ghost-model-btn,#retry-turn):not(:disabled)' + interaction;
const number = (value, fallback, min, max) => typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
const color = (value, fallback) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
const rgba = (hex, alpha) => `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${alpha})`;

export const frames = ['workspace', 'toolbar', 'sidenav', 'titlebar', 'workbench'];

// Group settings, never the backdrop geometry: each member paints its own bounds.
export const groups = {
  workspace: "对话区与标题", sidenav: "侧栏与顶栏",
  assistant: "助手回复", card: "卡片、按钮与输入框",
  send: "发送按钮", code: "代码块",
};
const members = {
  workspace: ['toolbar','workbench'],
  sidenav: ['titlebar'],
  card: ['popup','settings','button','user','composer'],
};
export function groupFor(key) {
  return Object.keys(members).find(group => members[group].includes(key)) ?? key;
}

// Prefer the preview group's primary value. Only persist on explicit save.
export function groupedTheme(value) {
  const { titlebarImage, independentParts, ...theme } = value;
  const parts = { ...value.parts };
  for (const [group, aliases] of Object.entries(members)) {
    for (const key of aliases) {
      if (!parts[group] && parts[key]) parts[group] = { ...parts[key] };
      delete parts[key];
    }
  }
  return { ...theme, parts, sidebarImage: value.sidebarImage ?? titlebarImage ?? 'auto' };
}

export function wantsAcrylic(config) {
  return !config?.image && ['workspace','sidenav'].some(key => config?.parts?.[key]?.kind === 'acrylic');
}

/** Generate scoped CSS from validated theme settings. Image data is never interpolated. */
export function materialCSS(config = {}, preview = false) {
  if (!config || typeof config !== 'object') config = {};
  const root = preview ? '#theme-sample' : ':root[data-background="custom"]';
  const parts = config.parts && typeof config.parts === 'object' ? config.parts : {};
  const image = typeof config.image === 'string' && config.image.startsWith('data:image/webp;base64,');
  const corner = number(parts.workspace?.radius, 17, 0, 50) || 17;
  const shell = preview ? '#theme-sample' : root + ' #app';
  let css = parts.workspace?.kind ? `${shell}{--shell-corner:${corner}px}` : '';
  if (image) {
    const x = number(config.x, 50, 0, 100), y = number(config.y, 50, 0, 100), zoom = number(config.zoom, 100, 100, 250) / 100;
    const wall = preview ? '#theme-sample-wallpaper' : '#theme-wallpaper';
    css += `${preview ? root : `${root} body`}{overflow:hidden;}${root} ${wall}{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:${x}% ${y}%;transform:scale(${zoom});transform-origin:${x}% ${y}%;z-index:${preview ? -2 : 0};pointer-events:none;}`;
    css += `${shell} > .ts-rail img{object-position:${x}% ${y}%;transform:scale(${zoom});transform-origin:${x}% ${y}%}`;
    if (!preview) css += `${root} #app{background:transparent;position:relative;z-index:1;}`;
    if (config.hideSidebar === true) {
      css += preview
        ? '#theme-sample{grid-template-columns:1fr}#theme-sample [data-sample="sidenav"]{display:none}'
        : root + ':not([data-show-sidebar]) #sidenav{display:none!important}';
    }
  }
  for (const [key, selector] of Object.entries(selectors)) {
    const frame = frames.includes(key);
    const target = preview ? `[data-sample="${key}"]` : selector;
    // Match the panel's ID-scoped default shadow without raising specificity for every popup.
    const review = !preview && key === 'popup' ? ', ' + root + ' #workspace > #mini-review-panel.mini-review-panel' : '';
    const owner = root + ' ' + target + review;
    let scope = key === 'workspace' ? owner + ' > .ts-chat-surface' : owner;
    if (!preview && key === 'button') {
      const tools = root + ' :is(.titlebar-menu-button,.workspace-top-actions .top-icon-btn):not(:disabled)';
      scope += ', ' + tools + interaction;
    }
    // Keep the composer controls transparent at rest and the send button independent.
    const paintsTools = !preview && key === 'button';
    const toolsScope = root + ' ' + composerTools;
    if (paintsTools) scope += ', ' + toolsScope;
    const rail = key === 'sidenav' || key === 'titlebar';
    const mode = config.sidebarImage;
    const group = groupFor(key);
    const p = parts[group] ?? (group === 'card' ? parts.composer : undefined);
    const valid = p && typeof p === 'object' && ['solid','gradient','acrylic','blur','glass'].includes(p.kind);
    const paper = rail ? (preview ? 'var(--rail)' : 'var(--prism-shell)') : (preview ? 'var(--paper)' : 'var(--prism-canvas)');
    if (frame && !valid && (image || wantsAcrylic(config))) {
      const fallback = image && (!rail || mode === 'show') ? 'transparent' : paper;
      const rule = `${scope}{background:${fallback}!important}`;
      css += !preview && key === 'workbench' ? `@media (width > 1050px){${rule}}` : rule;
    }
    if (!valid) continue;
    const base = color(p.color, '#808080'), end = color(p.end, base);
    const opaque = image && rail && mode === 'hide';
    const alpha = opaque ? 1 : number(p.opacity, 70, 0, 100) / 100;
    const blur = number(p.blur, 16, 0, 50), radius = number(p.radius, 14, 0, 50);
    const tint = rgba(base, alpha), finish = rgba(end, alpha);
    let background = tint;
    if (p.kind === 'gradient') background = `linear-gradient(${number(p.angle, 135, 0, 360)}deg,${tint},${finish})`;
    if (p.kind === 'acrylic') background = `url("assets/acrylic-noise.svg"),linear-gradient(155deg,#ffffff12,transparent 65%),${tint}`;
    if (p.kind === 'glass') background = `linear-gradient(128deg,#ffffff38,transparent 27%,transparent 72%,#b6dcff1a),radial-gradient(ellipse at 85% 0%,#ffffff24,transparent 52%),${tint}`;
    const text = color(p.text, '');
    const showWall = image && rail && mode === 'show';
    const frosted = !showWall && !opaque && ['acrylic','blur','glass'].includes(p.kind);
    const filter = frosted ? `blur(${blur}px)` + ({
      glass: ' url("#pi-glass") saturate(135%)',
      acrylic: ' saturate(155%) contrast(94%)'
    }[p.kind] || '') : 'none';
    // An OS backdrop spans the window. Keep a solid backing under other frames.
    if (frame && !image && p.kind !== 'acrylic') {
      if (background.endsWith(tint)) background = background.slice(0, -tint.length) + `linear-gradient(${tint},${tint})`;
      background += ',' + paper;
    }
    if (showWall) background = 'transparent';
    // A filter on the composer itself stops nested menus sampling the page behind it.
    // Keep the stacking order, but paint the material behind the controls instead.
    const composerLayer = !preview && key === 'composer' && frosted;
    if (composerLayer) {
      css += `${owner}{position:relative;z-index:0;background:transparent!important;border-radius:${radius}px!important}`;
      scope = owner + '::before';
    }
    const declarations = [
      'background:' + background + '!important',
      'backdrop-filter:' + filter + '!important',
    ];
    // Only override inner neutral surfaces when their container paints a material.
    if (!preview && ['settings','popup','card'].includes(key)) {
      declarations.push('--bg:var(--pi-inset)', '--bg-panel:var(--pi-selected)',
        '--prism-surface:var(--pi-selected)');
    }
    if (composerLayer) declarations.push('content:""', 'position:absolute', 'inset:0', 'z-index:-1',
      'pointer-events:none', 'border-radius:inherit!important');
    else if (!frame) declarations.push('border-radius:' + radius + 'px!important');
    if (text) css += `${paintsTools ? scope : owner}{color:${text}!important;--text:${text};${rail ? '--nav-text:' + text + ';--text-dim:' + text : ''}}`;
    if (rail) {
      css += `${owner}{background:transparent!important;backdrop-filter:none!important}`;
      if (key === 'titlebar' || showWall) continue;
      const layer = shell + ' > .ts-rail';
      css += `${layer}{display:block}${layer} > span{background:${background}}`;
      if (image && frosted) css += `${layer} > div{filter:${filter}${blur > 0 ? ' url("#pi-rail-edge")' : ''}}`;
      else css += `${layer} > div{display:none}`;
      css += `@media (forced-colors:active){${layer}{display:none}}`;
      continue;
    }
    if (!text && key === 'send') declarations.push('color:' + (config.dark ? '#f6f7fa' : '#23262d') + '!important');
    if (!frame && p.kind === 'glass') declarations.push('box-shadow:inset 0 1px 0 #ffffffa6,inset 1px 0 1px #d6f5ff75,inset -1px -1px 1px #c3baff52,inset 0 -3px 9px #ffffff17,0 5px 18px #12234512');
    if (!preview && key === 'assistant') {
      // Extend the tinted surface into the gutter, keeping prose aligned to the composer.
      declarations.push('--reply-pad:min(14px, var(--chat-inset, 24px) - 4px)',
        'padding:10px var(--reply-pad)', 'margin-inline:calc(-1 * var(--reply-pad))',
        'width:calc(100% + 2 * var(--reply-pad))');
    }
    css += scope + '{' + declarations.join(';') + '}';
    if (paintsTools) {
      // Primary actions follow the card shape but keep their paired foreground and fill.
      css += `${root} .ui-btn-primary{border-radius:${radius}px}`;
      css += `${toolsScope} .effort-inline-text{color:color-mix(in srgb,currentColor 78%,transparent)}`;
      if (p.kind !== 'glass') css += `${toolsScope}{box-shadow:inset 0 0 0 1px color-mix(in srgb,currentColor 18%,transparent)}`;
    }
    if (!preview && key === 'button') css += `${owner}:hover{filter:brightness(${config.dark ? 1.12 : .93})}${owner}:active{filter:brightness(.86)}`;
    if (!preview && key === 'send') css += `${scope}:hover{filter:brightness(${config.dark ? 1.12 : .93})}`;
    if (frosted) css += `@media (forced-colors:active){${scope}{background:Canvas!important;backdrop-filter:none!important}}`;
    if (!preview && key === 'code') {
      css += owner + ' .code-block-header{background:var(--pi-inset)}';
      css += owner + ' :is(.code-block-language,.code-copy-button:not(.copied)){color:inherit}';
    }
    if (!preview && key === 'settings') {
      css += root + ' #settings-overlay .set-nav{background:transparent}';
    }
    if (!preview && text && key === 'composer') css += root + ' :is(.composer-box,.bot-composer-box) textarea{color:' + text + '!important}';
  }
  return css;
}
