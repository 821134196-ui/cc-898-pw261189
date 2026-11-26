// 图表渲染的 Node 冒烟测试：纯函数部分不依赖 DOM。
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderStackedArea, fmtCompact, SLOT_COLORS } from '../web/charts.js';

test('renderStackedArea：层数、预算线、几何映射正确', () => {
  const x = [0, 100, 200, 300];
  const vals = [
    [10, 20, 30, 40],
    [5, 5, 10, 10],
    [0, 0, 0, 0], // 全零系列不应绘制
  ];
  const { svg, geom } = renderStackedArea({
    mode: 'light',
    x,
    vals,
    colors: SLOT_COLORS.light,
    budget: 60,
    budgetLabel: '预算 60 B',
  });
  assert.ok(svg.startsWith('<svg'), '应返回 SVG');
  const fills = svg.match(/fill-opacity="0.14"/g) ?? [];
  assert.equal(fills.length, 2, '全零系列不绘制面积');
  assert.ok(svg.includes('预算 60 B'), '应包含预算标注');
  assert.ok(Number.isFinite(geom.pw) && geom.pw > 0);
  assert.equal(geom.n, 4);
});

test('renderStackedArea：单点与全零输入不崩溃', () => {
  const a = renderStackedArea({ x: [0], vals: [[0]], colors: SLOT_COLORS.light });
  assert.ok(a.svg.includes('<svg'));
  const b = renderStackedArea({ x: [0, 1], vals: [[0, 0]], colors: SLOT_COLORS.light });
  assert.ok(b.svg.includes('<svg'));
});

test('fmtCompact：坐标轴紧凑格式', () => {
  assert.equal(fmtCompact(0), '0');
  assert.equal(fmtCompact(999), '999');
  assert.equal(fmtCompact(1500), '1.5K');
  assert.equal(fmtCompact(50000), '50K');
  assert.equal(fmtCompact(2_500_000), '2.5M');
});
