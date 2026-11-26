// 执行展示页：生成倾斜样例 -> 运行内存受限哈希连接 -> 与基准算法校验 -> 渲染指标/图表/明细。
import { hashJoin } from '../src/hashjoin.js';
import { baselineJoin } from '../src/baseline.js';
import { genDataset, PRESETS } from '../src/datagen.js';
import { RowSink, checksumsEqual, multisetCompare } from '../src/sink.js';
import { fmtBytes } from '../src/util.js';
import { renderStackedArea, attachCrosshair, buildLegend, SLOT_COLORS, fmtCompact } from './charts.js';

const $ = (id) => document.getElementById(id);
const EXACT_LIMIT = 200000; // 输出行数不超过该值时做精确多重集比对，否则用顺序无关校验和
const SAMPLE_ROWS = 100;
const INPUT_IDS = ['budgetKB', 'fanout', 'maxDepth', 'seed', 'buildRows', 'probeRows', 'buildHotFrac', 'probeHotFrac', 'distinct', 'payloadSize'];

let lastRun = null;

function mode() {
  const t = document.documentElement.dataset.theme;
  if (t) return t;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

const FRAC_IDS = new Set(['buildHotFrac', 'probeHotFrac']); // 预设存小数，页面输入为百分比

function fillPreset(key) {
  const p = PRESETS[key];
  if (!p) return;
  for (const id of INPUT_IDS) $(id).value = FRAC_IDS.has(id) ? p.cfg[id] * 100 : p.cfg[id];
}

function readCfg() {
  const num = (id, min, max, dflt) => {
    const v = Number($(id).value);
    return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : dflt;
  };
  return {
    budgetKB: num('budgetKB', 16, 2048, 128),
    fanout: Math.round(num('fanout', 2, 8, 8)),
    maxDepth: Math.round(num('maxDepth', 0, 6, 3)),
    seed: Math.round(num('seed', 1, 9999, 1)),
    buildRows: Math.round(num('buildRows', 0, 200000, 10000)),
    probeRows: Math.round(num('probeRows', 0, 200000, 10000)),
    buildHotFrac: num('buildHotFrac', 0, 100, 0) / 100,
    probeHotFrac: num('probeHotFrac', 0, 100, 0) / 100,
    distinct: Math.round(num('distinct', 1, 100000, 1000)),
    payloadSize: Math.round(num('payloadSize', 0, 200, 24)),
  };
}

async function run() {
  const cfg = readCfg();
  const btn = $('run');
  btn.disabled = true;
  const status = $('runStatus');
  try {
    status.textContent = '生成倾斜样例数据…';
    await new Promise((r) => setTimeout(r, 30));
    const t0 = performance.now();
    const data = genDataset(cfg);
    const t1 = performance.now();

    status.textContent = '执行内存受限哈希连接…';
    await new Promise((r) => setTimeout(r, 30));
    const sink = new RowSink(EXACT_LIMIT);
    const { metrics } = hashJoin(data.build, data.probe, {
      budgetBytes: cfg.budgetKB * 1024,
      fanout: cfg.fanout,
      maxDepth: cfg.maxDepth,
      sink,
    });
    const t2 = performance.now();

    status.textContent = '运行基准算法并校验…';
    await new Promise((r) => setTimeout(r, 30));
    const baseSink = baselineJoin(data.build, data.probe, new RowSink(EXACT_LIMIT));
    const t3 = performance.now();

    const countsEqual = sink.count === baseSink.count;
    const sumsEqual = checksumsEqual(sink, baseSink);
    let exact = null;
    if (sink.count <= EXACT_LIMIT && baseSink.count <= EXACT_LIMIT) {
      exact = multisetCompare(sink.kept, baseSink.kept).ok;
    }
    lastRun = {
      cfg,
      metrics,
      sink,
      baseSink,
      ok: countsEqual && sumsEqual && exact !== false,
      countsEqual,
      sumsEqual,
      exact,
      ms: { gen: t1 - t0, join: t2 - t1, base: t3 - t2 },
    };
    renderAll(lastRun);
    status.textContent = `完成：连接 ${Math.round(t2 - t1)} ms · 基准 ${Math.round(t3 - t2)} ms`;
  } catch (err) {
    status.textContent = `出错：${err.message}`;
    throw err;
  } finally {
    btn.disabled = false;
  }
}

function renderAll(r) {
  $('summary').hidden = false;
  $('charts').hidden = false;
  $('details').hidden = false;
  renderVerdict(r);
  renderTiles(r);
  renderCharts(r);
  renderPartTable(r);
  renderOutTable(r);
  renderEventLog(r);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function renderVerdict(r) {
  const box = $('verdict');
  box.textContent = '';
  const badge = el('div', `verdict-badge ${r.ok ? 'good' : 'bad'}`);
  badge.append(el('span', 'verdict-icon', r.ok ? '✓' : '✗'));
  const txt = el('div');
  txt.append(el('div', 'verdict-title', r.ok ? '输出行与基准算法一致' : '输出行与基准算法不一致'));
  const parts = [
    `行数 ${r.sink.count.toLocaleString()} vs ${r.baseSink.count.toLocaleString()}（${r.countsEqual ? '一致' : '不一致'}）`,
    `顺序无关校验和${r.sumsEqual ? '一致' : '不一致'}`,
  ];
  if (r.exact === true) parts.push('精确多重集比对通过');
  if (r.exact === null) parts.push(`输出超 ${EXACT_LIMIT.toLocaleString()} 行，未做精确比对`);
  txt.append(el('div', 'verdict-sub', parts.join(' · ')));
  badge.append(txt);
  box.append(badge);
}

function renderTiles(r) {
  const m = r.metrics;
  const box = $('tiles');
  box.textContent = '';
  const budget = r.cfg.budgetKB * 1024;
  const ratio = m.peakMem / budget;
  const tiles = [
    { label: '输出行数', value: m.outputRows.toLocaleString() },
    { label: '峰值内存', value: fmtBytes(m.peakMem), sub: `预算 ${fmtBytes(budget)} 的 ${(ratio * 100).toFixed(1)}%`, meter: ratio },
    { label: '溢写总量', value: fmtBytes(m.totalSpilledBytes), sub: `${m.spillCount} 次溢写` },
    {
      label: '备用策略',
      value: m.fallbackCount ? `${m.fallbackCount} 次` : '未触发',
      sub: m.fallbackCount ? `${m.fallbackBlocks} 个块嵌套循环块` : '递归深度内解决',
    },
    { label: '分区轮次', value: `${m.rounds}`, sub: `最大递归深度 ${m.maxDepthReached}` },
    { label: '连接耗时', value: `${Math.round(r.ms.join)} ms`, sub: `数据生成 ${Math.round(r.ms.gen)} ms` },
  ];
  for (const t of tiles) {
    const tile = el('div', 'tile');
    tile.append(el('div', 'tile-label', t.label));
    tile.append(el('div', 'tile-value', t.value));
    if (t.sub) tile.append(el('div', 'tile-sub', t.sub));
    if (t.meter !== undefined) {
      const meter = el('div', 'meter');
      const fill = el('div', 'meter-fill m-ok'); // 算子设计上会贴近预算运行，占用率高是正常状态
      fill.style.width = `${Math.min(100, t.meter * 100).toFixed(1)}%`;
      meter.append(fill);
      tile.append(meter);
    }
    box.append(tile);
  }
}

function renderCharts(r) {
  const md = mode();
  const colors = SLOT_COLORS[md];
  const names = Array.from({ length: r.cfg.fanout }, (_, i) => `P${i}`);
  const tl = r.metrics.timeline;
  const x = tl.map((p) => p.t);
  const memVals = names.map((_, i) => tl.map((p) => p.memByRoot[i]));
  const spillVals = names.map((_, i) => tl.map((p) => p.spilledByRoot[i]));
  drawArea($('memChart'), {
    mode: md, names, colors, x, vals: memVals,
    budget: r.cfg.budgetKB * 1024, budgetLabel: `预算 ${fmtBytes(r.cfg.budgetKB * 1024)}`,
  });
  drawArea($('spillChart'), { mode: md, names, colors, x, vals: spillVals });
}

function drawArea(container, spec) {
  container.textContent = '';
  const { svg, geom } = renderStackedArea({
    mode: spec.mode,
    x: spec.x,
    vals: spec.vals,
    colors: spec.colors,
    budget: spec.budget ?? null,
    budgetLabel: spec.budgetLabel ?? '',
    yFmt: fmtBytes,
    xFmt: fmtCompact,
  });
  container.innerHTML = svg; // 内容为本地生成的坐标与 P0..Pn 名称，无不可信数据
  container.appendChild(buildLegend(spec.names, spec.colors));
  attachCrosshair(container, geom, { ...spec, yFmt: fmtBytes });
}

const STRATEGY = {
  memory: ['驻留内存', 'b-neutral'],
  repartition: ['重分区', 'b-info'],
  fallback: ['备用策略', 'b-warn'],
  pending: ['—', 'b-neutral'],
};

function renderPartTable(r) {
  const colors = SLOT_COLORS[mode()];
  const table = $('partTable');
  table.textContent = '';
  const head = el('tr');
  for (const h of ['分区', '深度', '最终策略', '构建行', '探测行', '构建字节', '溢写字节', '状态']) {
    head.append(el('th', h === '分区' || h === '最终策略' || h === '状态' ? '' : 'num', h));
  }
  const thead = el('thead');
  thead.append(head);
  table.append(thead);
  const body = el('tbody');
  for (const rec of r.metrics.partitions) {
    const tr = el('tr');
    const name = el('td');
    const chip = el('span', 'p-chip');
    chip.style.background = colors[rec.root % colors.length];
    name.append(chip, document.createTextNode(` ${rec.path}`));
    tr.append(name);
    tr.append(el('td', 'num', `${rec.depth}`));
    const [label, cls] = STRATEGY[rec.strategy] ?? STRATEGY.pending;
    const st = el('td');
    st.append(el('span', `badge ${cls}`, label));
    tr.append(st);
    tr.append(el('td', 'num', rec.buildRows.toLocaleString()));
    tr.append(el('td', 'num', rec.probeRows.toLocaleString()));
    tr.append(el('td', 'num', fmtBytes(rec.buildBytes)));
    tr.append(el('td', 'num', fmtBytes(rec.spilledBytes)));
    tr.append(el('td', '', rec.state === 'done' ? '完成' : rec.state));
    body.append(tr);
  }
  table.append(body);
}

function renderOutTable(r) {
  const table = $('outTable');
  table.textContent = '';
  const thead = el('thead');
  const head = el('tr');
  for (const h of ['#', '连接键', '构建行 ID', '探测行 ID']) head.append(el('th', h === '#' ? 'num' : '', h));
  thead.append(head);
  table.append(thead);
  const body = el('tbody');
  const rows = r.sink.kept.slice(0, SAMPLE_ROWS);
  rows.forEach((row, i) => {
    const tr = el('tr');
    tr.append(el('td', 'num', `${i + 1}`));
    tr.append(el('td', '', row.key));
    tr.append(el('td', '', row.buildId));
    tr.append(el('td', '', row.probeId));
    body.append(tr);
  });
  table.append(body);
  $('outNote').textContent = `共 ${r.sink.count.toLocaleString()} 行，展示前 ${rows.length} 行`;
}

const EVENT_DOT = {
  spill: 'd-serious',
  'fallback-start': 'd-warn',
  'fallback-block': 'd-warn',
  'fallback-skip': 'd-warn',
  load: 'd-good',
};

function renderEventLog(r) {
  const box = $('eventLog');
  box.textContent = '';
  const MAX = 800;
  const events = r.metrics.events;
  const shown = events.length > MAX ? events.slice(-MAX) : events;
  if (events.length > MAX) {
    box.append(el('div', 'event-row', `… 省略前 ${events.length - MAX} 条 …`));
  }
  for (const e of shown) {
    const row = el('div', 'event-row');
    row.append(el('span', `e-dot ${EVENT_DOT[e.type] ?? 'd-muted'}`));
    row.append(el('span', 'e-t', `t=${e.t.toLocaleString()}`));
    row.append(el('span', 'e-d', `D${e.depth}`));
    row.append(el('span', 'e-msg', e.msg));
    box.append(row);
  }
}

function init() {
  const sel = $('preset');
  for (const [key, p] of Object.entries(PRESETS)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = p.label;
    sel.append(opt);
  }
  sel.value = 'hotkey';
  fillPreset('hotkey');
  sel.addEventListener('change', () => fillPreset(sel.value));
  $('run').addEventListener('click', run);
  $('themeToggle').addEventListener('click', () => {
    const next = mode() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    $('themeToggle').textContent = next === 'dark' ? '切换浅色' : '切换暗色';
    if (lastRun) renderCharts(lastRun);
  });
  if (mode() === 'dark') $('themeToggle').textContent = '切换浅色';
  run();
}

init();
