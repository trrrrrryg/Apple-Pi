const DAY = 86400000;
const key = ms => new Date(ms).toISOString().slice(0, 10);
const label = ms => key(ms).slice(5).replace("-", "/");
const number = n => n.toLocaleString("en-US");
const monday = ms => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;
const periods = ["今日", "昨日", "本周", "本月", "累计"];
const money = value => value > 0 && value < .0001 ? "< $0.0001" : "$" + value.toFixed(4);

// Encode local calendar dates as UTC midnights so DST never shifts a column.
export function activityData(days, year, now = new Date()) {
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const month = Date.UTC(now.getFullYear(), now.getMonth(), 1);
  const starts = [today, today - DAY, monday(today), month, -Infinity];
  const totals = starts.map(() => ({ tokens: 0, cost: 0, calls: 0, priced: 0 }));
  const byDay = new Map();
  for (const row of days) {
    const time = Date.parse(row.date);
    if (!(time <= today)) continue;
    byDay.set(time, row.tokens);
    starts.forEach((start, i) => {
      if (time < start || (i === 1 && time === today)) return;
      for (const field of Object.keys(totals[i])) totals[i][field] += row[field];
    });
  }
  const first = Date.UTC(year, 0, 1);
  const end = Date.UTC(year + 1, 0, 1) - DAY;
  const weeks = [];
  const dates = [];
  for (let t = monday(first); t <= end; t += DAY * 7) {
    const start = Math.max(t, first);
    const last = Math.min(t + 6 * DAY, end, today);
    const week = { start, last, tokens: 0 };
    weeks.push(week);
    for (let date = start; date <= last; date += DAY) {
      const tokens = byDay.get(date) || 0;
      dates.push({ date, tokens, col: weeks.length, row: (date - t) / DAY + 1 });
      week.tokens += tokens;
    }
  }
  return { totals, weeks, dates };
}

function charts({ dates, weeks }) {
  const peak = Math.max(1, ...dates.map(d => d.tokens));
  const level = n => n ? Math.ceil(5 * Math.sqrt(n / peak)) : 0;
  const cells = dates.map(({ date, tokens, col, row }, i) =>
    `<button type="button" data-day="${i}" tabindex="${i === dates.length - 1 ? 0 : -1}" aria-label="${key(date)} · ${number(tokens)} Tokens" class="ta-cell l${level(tokens)}" style="grid-area:${row}/${col}"></button>`).join("");
  const months = Array.from({ length: 12 }, (_, i) => `<span>${i+1}月</span>`).join("");
  const valid = weeks.filter(w => w.start <= w.last);
  const max = Math.max(1, ...valid.map(w => w.tokens));
  const coords = valid.map((w,i) => [1000 * (i + .5) / weeks.length, 110 - 100 * w.tokens / max]);
  const line = coords.map(p => p.join(",")).join(" ");
  const hits = valid.map(({start, last, tokens}, i) =>
    `<button type="button" data-week="${i}" tabindex="${i === valid.length - 1 ? 0 : -1}" aria-label="${label(start)} – ${label(last)} · ${number(tokens)} Tokens" style="--y:${coords[i][1]/1.2}%"></button>`).join("");
  return `<div class="ta-scroll"><div class="ta-plot" style="--cols:${weeks.length}">
    <div class="ta-grid" role="group" aria-label="每日用量，方向键切换日期">${cells}</div>
    <div class="ta-months">${months}</div>
    <div class="ta-line-head"><strong>每周用量</strong><span>单周峰值　${number(Math.max(...valid.map(w => w.tokens)))} Tokens</span></div>
    <div class="ta-line" role="group" aria-label="每周用量，左右键切换周">
      <svg viewBox="0 0 1000 120" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="ta-fill" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".23"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>
        <polygon points="${coords[0][0]},120 ${line} ${coords.at(-1)[0]},120" fill="url(#ta-fill)"/>
        <polyline points="${line}" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
      </svg>${hits}
    </div><div class="ta-months">${months}</div>
    </div></div>`;
}

function bindChart(pane) {
  const tip = pane.querySelector(".ta-tip");
  const plot = pane.querySelector(".ta-plot");
  const show = e => {
    const target = e.target.closest("button");
    tip.hidden = !target;
    if (!target) return;
    tip.textContent = target.getAttribute("aria-label");
    const rect = target.getBoundingClientRect();
    const box = pane.getBoundingClientRect();
    const x = rect.left + rect.width / 2 - box.left - tip.offsetWidth / 2;
    tip.style.left = Math.max(2, Math.min(x, pane.clientWidth - tip.offsetWidth - 2)) + "px";
    const y = rect.top - box.top;
    tip.style.top = pane.scrollTop + (y < 40 ? rect.bottom - box.top + 3 : y - tip.offsetHeight - 5) + "px";
  };
  plot.onpointerover = show;
  plot.addEventListener("focusin", show);
  const hide = () => { tip.hidden = true; };
  plot.addEventListener("focusout", hide);
  plot.onpointerleave = pane.onscroll = plot.parentElement.onscroll = hide;
  plot.onkeydown = e => {
    const day = e.target.hasAttribute("data-day");
    const move = { ArrowUp:-1, ArrowDown:1, ArrowLeft:day ? -7 : -1, ArrowRight:day ? 7 : 1 }[e.key];
    if (!move) return;
    e.preventDefault();
    const next = plot.querySelector(day ? `[data-day="${+e.target.dataset.day + move}"]` : `[data-week="${+e.target.dataset.week + move}"]`);
    if (next) {
      e.target.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
    }
  };
}

let generation = 0;
export async function openTokenActivity(pane) {
  const request = ++generation;
  pane.innerHTML = '<p role="status">正在统计本地用量…</p>';
  try {
    const { days, partial } = await window.piAgent.getTokenUsage();
    if (request !== generation) return;
    const now = new Date();
    const current = now.getFullYear();
    const earliest = Math.min(current, ...days.map(d => Number(d.date.slice(0,4))));
    const years = Array.from({ length: current - earliest + 1 }, (_, i) => current - i);
    pane.innerHTML = `<div class="ta-head"><strong>用量与费用</strong><div class="ta-period" role="group" aria-label="统计周期">
      ${periods.map(p => `<button type="button">${p}</button>`).join("")}</div></div>
      <div class="ta-summary" aria-live="polite"></div>
      <div class="ta-head"><strong>Token 活动</strong><div class="ta-tools">
      <span class="ta-scale">少 ${[0,1,2,3,4,5].map(i => `<i class="ta-cell l${i}"></i>`).join("")} 多</span>
      <select aria-label="活动年份">${years.map(y => `<option value="${y}">${y} 年</option>`).join("")}</select></div></div>
      <div class="ta-charts"></div><div class="ta-tip" hidden></div>
      <div class="ta-foot"><span>${partial ? "部分记录缺失或无法读取。 " : ""}${!days.length ? "暂无用量记录。 " : ""}按本地时间统计，周一开始，跨年周仅计所选年份。<br>包含本机会话和新版记录的 Bot 用量，费用为美元估算值。</span><button type="button">刷新</button></div>`;
    const select = pane.querySelector("select");
    const buttons = [...pane.querySelectorAll(".ta-period button")];
    const summary = activityData(days, current, now);
    function choose(index) {
      buttons.forEach((b,i) => b.setAttribute("aria-pressed", String(i === index)));
      const {tokens, cost, priced, calls} = summary.totals[index];
      const price = !calls ? "暂无调用" : !priced ? "暂无价格" : money(cost);
      const coverage = priced && priced < calls ? ` · 仅 ${priced}/${calls} 次有价格` : "";
      pane.querySelector(".ta-summary").innerHTML = `<div><b>${number(tokens)}</b> Tokens</div><span>${number(calls)} 次调用　·　预估费用 ${price}${coverage}</span>`;
    }
    buttons.forEach((b,i) => b.onclick = () => choose(i));
    choose(0);
    select.onchange = () => {
      const data = +select.value === current ? summary : activityData(days, +select.value, now);
      pane.querySelector(".ta-charts").innerHTML = charts(data);
      bindChart(pane);
      const scroller = pane.querySelector(".ta-scroll");
      scroller.scrollLeft = scroller.scrollWidth * data.dates.length / 365 - scroller.clientWidth;
    };
    select.onchange();
    pane.querySelector(".ta-foot button").onclick = () => openTokenActivity(pane);
  } catch (error) {
    if (request !== generation) return;
    console.warn("Token activity unavailable", error);
    pane.innerHTML = '<p role="alert">无法读取本地用量。 <button type="button">重试</button></p>';
    pane.querySelector("button").onclick = () => openTokenActivity(pane);
  }
}
