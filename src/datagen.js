import { mulberry32 } from './util.js';

const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

// 倾斜数据生成：hotFrac 的行使用同一个热键，其余行均匀分布在 distinct 个键上
export function genRows({ n, seed = 1, hotKey = 'HOT', hotFrac = 0, distinct = 1000, payloadSize = 24, idPrefix = 'r' }) {
  const rng = mulberry32(seed);
  const rows = new Array(n);
  for (let i = 0; i < n; i++) {
    const key = rng() < hotFrac ? hotKey : `k${(rng() * distinct) | 0}`;
    let pl = '';
    for (let j = 0; j < payloadSize; j++) pl += CHARS[(rng() * CHARS.length) | 0];
    rows[i] = { key, id: `${idPrefix}${i}`, payload: pl };
  }
  return rows;
}

export function genDataset(cfg) {
  return {
    build: genRows({
      n: cfg.buildRows,
      seed: cfg.seed,
      hotFrac: cfg.buildHotFrac,
      distinct: cfg.distinct,
      payloadSize: cfg.payloadSize,
      idPrefix: 'b',
    }),
    probe: genRows({
      n: cfg.probeRows,
      seed: cfg.seed + 1,
      hotFrac: cfg.probeHotFrac,
      distinct: cfg.distinct,
      payloadSize: cfg.payloadSize,
      idPrefix: 'p',
    }),
  };
}

// 演示页预设样例
export const PRESETS = {
  memory: {
    label: '① 均匀小数据（全部驻留内存）',
    cfg: { budgetKB: 256, fanout: 8, maxDepth: 3, buildRows: 3000, probeRows: 3000, buildHotFrac: 0, probeHotFrac: 0, distinct: 800, payloadSize: 24, seed: 7 },
  },
  skew: {
    label: '② 倾斜构建侧（溢写 + 多轮重分区）',
    cfg: { budgetKB: 128, fanout: 8, maxDepth: 3, buildRows: 30000, probeRows: 30000, buildHotFrac: 0.05, probeHotFrac: 0.01, distinct: 2000, payloadSize: 24, seed: 11 },
  },
  hotkey: {
    label: '③ 极端热键（单键超预算 → 确定备用策略）',
    cfg: { budgetKB: 128, fanout: 8, maxDepth: 3, buildRows: 20000, probeRows: 20000, buildHotFrac: 0.4, probeHotFrac: 0.01, distinct: 2000, payloadSize: 24, seed: 5 },
  },
  uniform: {
    label: '④ 均匀大数据（分区溢写）',
    cfg: { budgetKB: 96, fanout: 8, maxDepth: 3, buildRows: 50000, probeRows: 50000, buildHotFrac: 0, probeHotFrac: 0, distinct: 20000, payloadSize: 24, seed: 3 },
  },
};
