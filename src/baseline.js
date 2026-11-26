// 基准算法：无内存限制的朴素内存哈希连接，作为正确性参照。
import { RowSink } from './sink.js';

export function baselineJoin(build, probe, sink = new RowSink(Infinity)) {
  const ht = new Map();
  for (const b of build) {
    const a = ht.get(b.key);
    if (a) a.push(b);
    else ht.set(b.key, [b]);
  }
  for (const p of probe) {
    const bs = ht.get(p.key);
    if (bs) for (const b of bs) sink.push({ key: b.key, buildId: b.id, probeId: p.id });
  }
  return sink;
}
