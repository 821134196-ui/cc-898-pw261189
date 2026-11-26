import { hashKey } from './util.js';

// 输出行签名：用于顺序无关的一致性校验
export function rowSig(r) {
  return `${r.key} ${r.buildId} ${r.probeId}`;
}

function sigHash(r) {
  const s = rowSig(r);
  return [hashKey(s, 101), hashKey(s, 701)];
}

// 输出行收集器：计数 + 可交换校验和（顺序无关），可选保留前 keepLimit 行用于展示/精确比对。
// 校验和为两个 32 位哈希的模 2^32 累加：模加法可交换且任意行数下都精确。
export class RowSink {
  constructor(keepLimit = 0) {
    this.keepLimit = keepLimit;
    this.count = 0;
    this.sumA = 0;
    this.sumB = 0;
    this.kept = [];
  }
  push(row) {
    this.count++;
    const [a, b] = sigHash(row);
    this.sumA = (this.sumA + a) >>> 0;
    this.sumB = (this.sumB + b) >>> 0;
    if (this.kept.length < this.keepLimit) this.kept.push(row);
  }
  get checksum() {
    return `${this.count}:${this.sumA.toString(16)}:${this.sumB.toString(16)}`;
  }
}

export function checksumsEqual(a, b) {
  return a.count === b.count && a.sumA === b.sumA && a.sumB === b.sumB;
}

// 精确多重集比对（要求两侧 sink 都完整保留了所有行）
export function multisetCompare(aRows, bRows) {
  if (aRows.length !== bRows.length) {
    return { ok: false, reason: `行数不同: ${aRows.length} vs ${bRows.length}` };
  }
  const cnt = new Map();
  for (const r of aRows) {
    const s = rowSig(r);
    cnt.set(s, (cnt.get(s) ?? 0) + 1);
  }
  for (const r of bRows) {
    const s = rowSig(r);
    const c = cnt.get(s);
    if (!c) return { ok: false, reason: `基准结果中不存在: ${s}` };
    if (c === 1) cnt.delete(s);
    else cnt.set(s, c - 1);
  }
  return cnt.size === 0 ? { ok: true } : { ok: false, reason: `${cnt.size} 个签名未匹配` };
}
