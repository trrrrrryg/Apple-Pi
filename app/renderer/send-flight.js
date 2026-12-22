// The input collapses as soon as its draft clears. Measure before that happens.
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
let cancelFlight;

export function captureText(input) {
  cancelFlight?.();
  if (!input.animate || reduced.matches || document.documentElement.dataset.motion === 'off') return;
  const rect = input.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const style = getComputedStyle(input);
  return {
    x: rect.left + input.clientLeft + parseFloat(style.paddingLeft),
    y: rect.top + input.clientTop + parseFloat(style.paddingTop),
    height: rect.height,
    scroll: input.scrollTop / Math.max(1, input.scrollHeight - input.clientHeight),
    color: style.color,
  };
}

export function flyText(origin, row, chat) {
  const target = row.querySelector('.bubble');
  const rect = target.getBoundingClientRect();
  const viewport = chat.getBoundingClientRect();
  if (!rect.width || rect.bottom <= viewport.top || rect.top >= viewport.bottom) return;
  const { motion, motionSpeed } = document.documentElement.dataset;
  const base = motion === 'subtle' ? 310 : motion === 'ultra' ? 550 : 470;
  const duration = Math.min(940, base / (Number(motionSpeed) || 1));

  // Keep one real message in the transcript. The shell alone expands so glyphs
  // keep their normal proportions. Reuse the live user bubble's theme selectors.
  const layer = document.createElement('div');
  layer.className = 'msg-row user send-flight';
  layer.inert = true;
  layer.setAttribute('aria-hidden','true');
  const shell = target.cloneNode(false);
  const label = document.createElement('span');
  label.textContent = target.textContent;
  const style = getComputedStyle(target);
  const px = parseFloat(style.paddingLeft) + target.clientLeft;
  const py = parseFloat(style.paddingTop) + target.clientTop;
  Object.assign(label.style, {
    font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
    whiteSpace: style.whiteSpace, wordBreak: style.wordBreak, overflowWrap: style.overflowWrap,
    padding: py + 'px ' + px + 'px', color: style.color,
  });
  layer.style.width = rect.width + 'px';
  layer.style.height = rect.height + 'px';
  layer.append(shell, label);

  // A small spring in the shell keeps the text itself at a constant scale.
  const strength = motion === 'subtle' ? .35 : motion === 'ultra' ? 1.25 : 1;
  const ease = 'cubic-bezier(.32,0,.22,1)';
  const stretchX = strength * Math.min(1, 340 / rect.width);
  const stretchY = strength * Math.min(1, 72 / rect.height);
  const squash = (offset, x, y) => ({
    offset, easing:ease, opacity:1,
    transform:`scale(${1 + x * stretchX},${1 + y * stretchY})`,
  });
  shell.animate([
    {offset:0, opacity:0, transform:'scale(.82,.58)', easing:'cubic-bezier(.17,.65,.3,1)'},
    squash(.17, .028, .09),
    squash(.31, -.012, -.035),
    squash(.49, 0, 0),
    squash(.70, .018, -.054),
    squash(.84, -.008, .022),
    squash(1, 0, 0),
  ], {duration});
  label.animate([{color:origin.color},{color:style.color}],{duration:duration * .2, easing:ease});

  const excess = Math.max(0, rect.height - origin.height - 2 * py);
  const offset = excess * origin.scroll;
  const startX = origin.x - px, startY = origin.y - py - offset;
  const move = layer.animate([
    {transform: `translate3d(${startX}px,${startY}px,0)`},
    {transform: `translate3d(${rect.left}px,${rect.top}px,0)`},
  ], {delay:duration * .13, duration:duration * .57, fill:'both', easing:'cubic-bezier(.34,0,.23,1)'});

  // Add a bounded rebound to the flight, independent of scroll correction.
  const vx = rect.left - startX, vy = rect.top - startY;
  const bounce = strength * Math.min(.075, 9 / Math.max(1, Math.hypot(vx,vy)));
  const recoil = (offset, k) => ({
    offset, easing:ease, transform:`translate3d(${vx*bounce*k}px,${vy*bounce*k}px,0)`,
  });
  const settle = layer.animate([
    recoil(0, 0), recoil(.50, 0), recoil(.70, 1), recoil(.86, -.25), recoil(1, 0),
  ], {duration, composite:'add'});
  chat.parentElement.append(layer);
  target.classList.add('send-landing');
  let raf;
  function finish() {
    if (cancelFlight !== finish) return;
    cancelAnimationFrame(raf);
    layer.remove();
    target.classList.remove('send-landing');
    cancelFlight = null;
  }
  cancelFlight = finish;
  settle.onfinish = settle.oncancel = move.oncancel = finish;
  function frame() {
    if (!target.isConnected || reduced.matches || document.documentElement.dataset.motion === 'off') return finish();
    // The first assistant update may scroll the transcript during the flight.
    const end = target.getBoundingClientRect();
    const bounds = chat.getBoundingClientRect();
    if (Math.abs(end.width - rect.width) > 1 || end.bottom <= bounds.top || end.top >= bounds.bottom) return finish();
    const k = move.effect.getComputedTiming().progress ?? 0;
    const dx = end.left - rect.left, dy = end.top - rect.top;
    if (dx || dy || layer.style.translate) layer.style.translate = `${dx * k}px ${dy * k}px`;
    const y = startY * (1 - k) + end.top * k;
    if (excess || y < bounds.top || end.bottom > bounds.bottom) {
      const top = Math.max(offset * (1 - k), bounds.top - y);
      const bottom = Math.max((excess - offset) * (1 - k), (y + rect.height - bounds.bottom) * k);
      layer.style.clipPath = `inset(${top}px 0 ${bottom}px)`;
    } else if (layer.style.clipPath) layer.style.clipPath = '';
    raf = requestAnimationFrame(frame);
  }
  frame();
}
