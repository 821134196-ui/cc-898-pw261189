// 轻量 SVG 堆叠面积图：渲染（纯函数，可单测）+ 十字线 tooltip（DOM 交互）。
// 配色为 dataviz 校验通过的 8 槽分类色板；文字一律使用文本令牌色，不用系列色。
import { fmtBytes } from '../src/util.js';

export const SLOT_COLORS = {
  light: ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6', '#e34948'],
  dark: ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9085e9', '#e66767'],
};

const CHROME = {
  light: { grid: '#e1e0d9', axis: '#c3c2b7', muted: '#898781', secondary: '#52514e' },
  dark: { grid: '#2c2c2a', axis: '#383835', muted: '#898781', secondary: '#c3c2b7' },
};

export function fmtCompact(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n % 1e6 === 0 ? 0 : 1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}K`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return `${Math.round(n)}`;
}

function niceTicks(max, target = 4) {
  if (!(max > 0)) return [0];
  const raw = max / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  let step = 10 * mag;
  for (const s of [1, 2, 2.5, 5, 10]) {
    if (s * mag >= raw) {
      step = s * mag;
      break;
    }
  }
  const ticks = [];
  for (let v = 0; v <= max + step * 1e-9; v += step) ticks.push(v);
  return ticks;
}

// 渲染堆叠面积图，返回 { svg, geom }；geom 供十字线做像素->样本映射。
export function renderStackedArea({
  mode = 'light',
  width = 780,
  height = 260,
  x,
  vals, // vals[series][sample]
  colors,
  budget = null,
  budgetLabel = '',
  yFmt = fmtBytes,
  xFmt = fmtCompact,
}) {
  const ch = CHROME[mode] ?? CHROME.light;
  const ml = 70, mr = 16, mt = 14, mb = 30;
  const pw = width - ml - mr, ph = height - mt - mb;
  const n = x.length;
  const S = vals.length;
  const totals = new Array(n).fill(0);
  for (let s = 0; s < S; s++) for (let i = 0; i < n; i++) totals[i] += vals[s][i];
  let dataMax = Math.max(1, ...totals);
  if (budget) dataMax = Math.max(dataMax, budget);
  const yMax = dataMax * 1.06;
  const xMin = x[0];
  const xMax = x[n - 1] === x[0] ? x[0] + 1 : x[n - 1];
  const X = (i) => ml + ((x[i] - xMin) / (xMax - xMin)) * pw;
  const Y = (v) => mt + ph - (v / yMax) * ph;
  const f = (v) => v.toFixed(1);

  let out = '';
  // 横向网格线 + y 轴刻度（实线发丝线，文字用次要墨色）
  for (const t of niceTicks(dataMax, 4)) {
    const y = Y(t);
    out += `<line x1="${ml}" y1="${f(y)}" x2="${ml + pw}" y2="${f(y)}" stroke="${ch.grid}" stroke-width="1"/>`;
    out += `<text x="${ml - 8}" y="${f(y + 3)}" text-anchor="end" font-size="11" fill="${ch.secondary}">${yFmt(t)}</text>`;
  }
  // 基线
  out += `<line x1="${ml}" y1="${f(Y(0))}" x2="${ml + pw}" y2="${f(Y(0))}" stroke="${ch.axis}" stroke-width="1"/>`;
  // x 轴刻度
  for (const t of niceTicks(xMax, 5)) {
    out += `<text x="${f(ml + (t / xMax) * pw)}" y="${height - 8}" text-anchor="middle" font-size="11" fill="${ch.secondary}">${xFmt(t)}</text>`;
  }
  // 堆叠层：10% 左右透明度填充 + 1.5px 顶边线
  let prev = new Array(n).fill(0);
  for (let s = 0; s < S; s++) {
    const top = vals[s].map((v, i) => prev[i] + v);
    if (vals[s].some((v) => v > 0)) {
      let d = `M${f(X(0))},${f(Y(top[0]))}`;
      for (let i = 1; i < n; i++) d += `L${f(X(i))},${f(Y(top[i]))}`;
      for (let i = n - 1; i >= 0; i--) d += `L${f(X(i))},${f(Y(prev[i]))}`;
      out += `<path d="${d}Z" fill="${colors[s]}" fill-opacity="0.14"/>`;
      let dl = `M${f(X(0))},${f(Y(top[0]))}`;
      for (let i = 1; i < n; i++) dl += `L${f(X(i))},${f(Y(top[i]))}`;
      out += `<path d="${dl}" fill="none" stroke="${colors[s]}" stroke-width="1.5" stroke-opacity="0.9" stroke-linejoin="round"/>`;
    }
    prev = top;
  }
  // 预算阈值线（实线 + 直接标注）
  if (budget) {
    const y = Y(budget);
    out += `<line x1="${ml}" y1="${f(y)}" x2="${ml + pw}" y2="${f(y)}" stroke="${ch.muted}" stroke-width="1.5"/>`;
    out += `<text x="${ml + pw}" y="${f(y - 5)}" text-anchor="end" font-size="11" fill="${ch.secondary}">${budgetLabel}</text>`;
  }
  const svg = `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="堆叠面积图">${out}</svg>`;
  return { svg, geom: { width, height, ml, mt, pw, ph, xMin, xMax, n } };
}

export function buildLegend(names, colors) {
  const el = document.createElement('div');
  el.className = 'chart-legend';
  names.forEach((name, i) => {
    const item = document.createElement('span');
    item.className = 'legend-item';
    const sw = document.createElement('span');
    sw.className = 'legend-sw';
    sw.style.background = colors[i];
    const tx = document.createElement('span');
    tx.textContent = name;
    item.append(sw, tx);
    el.appendChild(item);
  });
  return el;
}

// 十字线 + tooltip：一个 tooltip 列出该 X 处所有系列；支持键盘左右移动。
export function attachCrosshair(container, geom, spec) {
  const svg = container.querySelector('svg');
  if (!svg || geom.n === 0) return;
  const ch = CHROME[spec.mode] ?? CHROME.light;
  const NS = 'http://www.w3.org/2000/svg';
  const cross = document.createElementNS(NS, 'line');
  cross.setAttribute('stroke', ch.muted);
  cross.setAttribute('stroke-width', '1');
  cross.setAttribute('y1', geom.mt);
  cross.setAttribute('y2', geom.mt + geom.ph);
  cross.style.display = 'none';
  svg.appendChild(cross);
  const overlay = document.createElementNS(NS, 'rect');
  overlay.setAttribute('x', geom.ml);
  overlay.setAttribute('y', geom.mt);
  overlay.setAttribute('width', geom.pw);
  overlay.setAttribute('height', geom.ph);
  overlay.setAttribute('fill', 'transparent');
  svg.appendChild(overlay);

  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  tip.hidden = true;
  container.appendChild(tip);

  let cur = -1;
  const xAt = (i) => geom.ml + ((spec.x[i] - geom.xMin) / (geom.xMax - geom.xMin)) * geom.pw;

  function show(i) {
    cur = Math.max(0, Math.min(geom.n - 1, i));
    const gx = xAt(cur);
    cross.setAttribute('x1', gx);
    cross.setAttribute('x2', gx);
    cross.style.display = '';
    tip.textContent = '';
    const head = document.createElement('div');
    head.className = 'tip-head';
    head.textContent = `已处理 ${spec.x[cur].toLocaleString()} 行`;
    tip.appendChild(head);
    let total = 0;
    spec.names.forEach((name, s) => {
      const v = spec.vals[s][cur];
      total += v;
      const row = document.createElement('div');
      row.className = 'tip-row';
      const key = document.createElement('span');
      key.className = 'tip-key';
      key.style.background = spec.colors[s];
      const val = document.createElement('strong');
      val.textContent = spec.yFmt(v);
      const nm = document.createElement('span');
      nm.className = 'tip-name';
      nm.textContent = name;
      row.append(key, val, nm);
      tip.appendChild(row);
    });
    const tot = document.createElement('div');
    tot.className = 'tip-row tip-total';
    const tv = document.createElement('strong');
    tv.textContent = spec.yFmt(total);
    const tn = document.createElement('span');
    tn.className = 'tip-name';
    tn.textContent = '合计';
    tot.append(document.createElement('span'), tv, tn);
    tip.appendChild(tot);
    tip.hidden = false;
    const cw = container.clientWidth || geom.width;
    const px = (gx / geom.width) * cw;
    tip.style.left = '';
    tip.style.right = '';
    if (px > cw * 0.62) tip.style.right = `${cw - px + 12}px`;
    else tip.style.left = `${px + 12}px`;
    tip.style.top = '8px';
  }
  function hide() {
    cross.style.display = 'none';
    tip.hidden = true;
  }
  overlay.addEventListener('pointermove', (e) => {
    const r = svg.getBoundingClientRect();
    const gx = ((e.clientX - r.left) / r.width) * geom.width;
    show(Math.round(((gx - geom.ml) / geom.pw) * (geom.n - 1)));
  });
  overlay.addEventListener('pointerleave', hide);
  container.tabIndex = 0;
  container.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      show((cur < 0 ? geom.n - 1 : cur) + (e.key === 'ArrowRight' ? 1 : -1));
    }
  });
  container.addEventListener('focus', () => show(geom.n - 1));
  container.addEventListener('blur', hide);
}
