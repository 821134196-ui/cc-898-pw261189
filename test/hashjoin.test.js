import test from 'node:test';
import assert from 'node:assert/strict';
import { hashJoin } from '../src/hashjoin.js';
import { baselineJoin } from '../src/baseline.js';
import { genRows } from '../src/datagen.js';
import { RowSink, checksumsEqual, multisetCompare } from '../src/sink.js';
import { NodeFileSpillStore } from '../src/spill-node.js';

const KB = 1024;

// 同时跑算子与基准，返回两者 sink 与指标
function runBoth(build, probe, cfg = {}, keepLimit = Infinity) {
  const joinSink = new RowSink(keepLimit);
  const res = hashJoin(build, probe, { ...cfg, sink: joinSink });
  const baseSink = baselineJoin(build, probe, new RowSink(keepLimit));
  return { metrics: res.metrics, joinSink, baseSink };
}

function assertConsistent(joinSink, baseSink, metrics, budget) {
  assert.equal(joinSink.count, baseSink.count, '输出行数应与基准一致');
  assert.ok(checksumsEqual(joinSink, baseSink), '输出校验和应与基准一致');
  const exact = multisetCompare(joinSink.kept, baseSink.kept);
  assert.ok(exact.ok, `精确多重集比对失败: ${exact.reason}`);
  assert.ok(metrics.peakMem <= budget, `峰值内存 ${metrics.peakMem} 超过预算 ${budget}`);
}

test('全内存：小数据不溢写，结果与基准一致', () => {
  const build = genRows({ n: 2000, seed: 1, distinct: 500, idPrefix: 'b' });
  const probe = genRows({ n: 2000, seed: 2, distinct: 500, idPrefix: 'p' });
  const budget = 1024 * KB;
  const { metrics, joinSink, baseSink } = runBoth(build, probe, { budgetBytes: budget });
  assertConsistent(joinSink, baseSink, metrics, budget);
  assert.equal(metrics.spillCount, 0, '不应发生溢写');
  assert.equal(metrics.fallbackCount, 0);
  assert.ok(metrics.peakMem > 0 && metrics.peakMem < budget);
});

test('倾斜溢写：超预算触发分区溢写与重分区，结果与基准一致', () => {
  const build = genRows({ n: 20000, seed: 3, hotFrac: 0.05, distinct: 2000, idPrefix: 'b' });
  const probe = genRows({ n: 20000, seed: 4, hotFrac: 0.01, distinct: 2000, idPrefix: 'p' });
  const budget = 64 * KB;
  const { metrics, joinSink, baseSink } = runBoth(build, probe, { budgetBytes: budget, fanout: 8 });
  assertConsistent(joinSink, baseSink, metrics, budget);
  assert.ok(metrics.spillCount > 0, '应发生溢写');
  assert.ok(metrics.totalSpilledBytes > 0);
  assert.ok(metrics.rounds >= 1);
});

test('单键超预算：触发确定备用策略，不无限递归，结果与基准一致', () => {
  // 热键 40% × 12000 行 ≈ 250KB，远超 64KB 预算
  const build = genRows({ n: 12000, seed: 5, hotFrac: 0.4, distinct: 2000, idPrefix: 'b' });
  const probe = genRows({ n: 12000, seed: 6, hotFrac: 0.01, distinct: 2000, idPrefix: 'p' });
  const budget = 64 * KB;
  const maxDepth = 3;
  const { metrics, joinSink, baseSink } = runBoth(build, probe, { budgetBytes: budget, fanout: 8, maxDepth });
  assertConsistent(joinSink, baseSink, metrics, budget);
  assert.ok(metrics.fallbackCount >= 1, '应触发备用策略');
  assert.ok(metrics.fallbackBlocks >= 2, '热键应被切成多个块');
  assert.ok(metrics.maxDepthReached <= maxDepth, '递归深度不得超过上限');
  const fb = metrics.partitions.filter((p) => p.strategy === 'fallback');
  assert.ok(fb.length >= 1, '应有分区标记为 fallback 策略');
});

test('极端：全部行同一键且超预算，块嵌套循环正确输出笛卡尔匹配', () => {
  const build = genRows({ n: 3000, seed: 7, hotFrac: 1.0, distinct: 1, idPrefix: 'b' });
  const probe = genRows({ n: 500, seed: 8, hotFrac: 1.0, distinct: 1, idPrefix: 'p' });
  const budget = 32 * KB;
  const { metrics, joinSink, baseSink } = runBoth(build, probe, { budgetBytes: budget, fanout: 4 }, 0);
  assert.equal(joinSink.count, 3000 * 500);
  assert.ok(checksumsEqual(joinSink, baseSink));
  assert.ok(metrics.peakMem <= budget, `峰值内存 ${metrics.peakMem} 超过预算`);
  assert.ok(metrics.fallbackCount >= 1);
});

test('空输入：空构建或空探测都输出 0 行', () => {
  const rows = genRows({ n: 1000, seed: 9, idPrefix: 'r' });
  for (const [b, p] of [[[], rows], [rows, []], [[], []]]) {
    const { metrics, joinSink, baseSink } = runBoth(b, p, { budgetBytes: 16 * KB });
    assert.equal(joinSink.count, 0);
    assert.equal(baseSink.count, 0);
    assert.ok(metrics.peakMem <= 16 * KB);
  }
});

test('确定性：相同输入与配置，两次运行输出完全一致（含顺序）', () => {
  const cfg = { budgetBytes: 64 * KB, fanout: 8 };
  const build = genRows({ n: 15000, seed: 10, hotFrac: 0.3, distinct: 1000, idPrefix: 'b' });
  const probe = genRows({ n: 15000, seed: 11, hotFrac: 0.02, distinct: 1000, idPrefix: 'p' });
  const r1 = runBoth(build, probe, cfg, 5000);
  const r2 = runBoth(build, probe, cfg, 5000);
  assert.equal(r1.joinSink.checksum, r2.joinSink.checksum);
  assert.deepEqual(r1.joinSink.kept, r2.joinSink.kept, '输出行顺序也应一致');
});

test('真实落盘：NodeFileSpillStore 写临时文件，结果与基准一致', () => {
  const store = new NodeFileSpillStore();
  try {
    const build = genRows({ n: 12000, seed: 12, hotFrac: 0.4, distinct: 800, idPrefix: 'b' });
    const probe = genRows({ n: 12000, seed: 13, hotFrac: 0.02, distinct: 800, idPrefix: 'p' });
    const budget = 48 * KB;
    const joinSink = new RowSink(Infinity);
    const { metrics } = hashJoin(build, probe, { budgetBytes: budget, spillStore: store, sink: joinSink });
    const baseSink = baselineJoin(build, probe, new RowSink(Infinity));
    assert.ok(store.files.length > 0, '应产生溢写文件');
    assertConsistent(joinSink, baseSink, metrics, budget);
  } finally {
    store.cleanup();
  }
});

test('深度递归：小扇出 + 均匀大数据，多轮重分区后终止且正确', () => {
  const build = genRows({ n: 40000, seed: 14, distinct: 5000, idPrefix: 'b' });
  const probe = genRows({ n: 40000, seed: 15, distinct: 5000, idPrefix: 'p' });
  const budget = 48 * KB;
  const maxDepth = 4;
  const { metrics, joinSink, baseSink } = runBoth(build, probe, { budgetBytes: budget, fanout: 4, maxDepth });
  assertConsistent(joinSink, baseSink, metrics, budget);
  assert.ok(metrics.maxDepthReached >= 1, '应发生重分区');
  assert.ok(metrics.maxDepthReached <= maxDepth);
});

test('哈希碰撞病态数据：达到最大深度后走备用策略而非死递归', () => {
  // distinct=1 让所有行永远落在同一子分区，重分区无法取得任何进展
  const build = genRows({ n: 5000, seed: 16, hotFrac: 0, distinct: 1, idPrefix: 'b' });
  const probe = genRows({ n: 800, seed: 17, hotFrac: 0, distinct: 1, idPrefix: 'p' });
  const budget = 32 * KB;
  const maxDepth = 2;
  const { metrics, joinSink, baseSink } = runBoth(build, probe, { budgetBytes: budget, fanout: 8, maxDepth }, 0);
  assert.equal(joinSink.count, 5000 * 800);
  assert.ok(checksumsEqual(joinSink, baseSink));
  assert.ok(metrics.maxDepthReached <= maxDepth, '递归深度必须被上限截断');
  assert.ok(metrics.fallbackCount >= 1, '必须走备用策略收尾');
  assert.ok(metrics.peakMem <= budget);
});
