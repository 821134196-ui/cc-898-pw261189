// 行模型与基础工具。行格式: { key: string, id: string, payload: string }

// 模拟每行在哈希表中的固定开销（对象头 + 哈希桶指针等），计入内存核算
export const ROW_OVERHEAD = 24;

export function rowSize(row) {
  return ROW_OVERHEAD + String(row.key).length + (row.payload ? row.payload.length : 0);
}

// 确定性伪随机数（mulberry32），保证样例可复现
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 确定性字符串哈希（FNV-1a + 混合），seed 用于让每一轮重分区使用不同的哈希函数
export function hashKey(key, seed = 0) {
  let h = (0x811c9dc5 ^ Math.imul((seed | 0) + 1, 0x9e3779b1)) >>> 0;
  const s = String(key);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
