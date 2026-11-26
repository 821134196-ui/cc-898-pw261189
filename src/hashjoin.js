// 内存受限的本地哈希连接算子（Hybrid/Grace Hash Join）。
//
// 工作流程：
//   1. 构建侧按 hash(key, depth) % fanout 分区，先在内存中缓冲；
//      内存超预算时，把当前最大的内存分区溢写到 SpillStore（混合策略：其余分区继续驻留）。
//   2. 探测侧同样分区：命中驻留分区立即探测输出，否则写入对应分区的探测溢写文件。
//   3. 每个溢写分区对递归处理：
//        - 构建侧能装进预算       -> 直接装入内存做一轮内存哈希连接；
//        - 装不下且可继续细分     -> 换哈希种子重分区（depth+1，深度有上限 maxDepth）；
//        - 装不下且不能细分       -> 确定备用策略（见下），绝不无限递归。
//
// 确定的备用策略（单键超预算 / 达到最大递归深度时触发）：
//   块嵌套循环连接 —— 把构建侧溢写文件按预算切成若干块，每块装入内存建哈希表，
//   然后完整扫描一遍探测侧溢写文件输出匹配。每个构建行恰好属于一个块，
//   因此每个 (build, probe) 匹配对恰好输出一次；块数有限，必然终止；
//   内存峰值 <= 预算 + 单行。确定性：块边界只取决于行序与行大小。
//
// 内存核算：只有算子自己缓冲的行计入 memUsed（输入流与输出流不计），
// 不变式：memUsed <= budgetBytes（单行自身超预算的极端情形除外，此时该行单独成块继续处理）。

import { rowSize, hashKey } from './util.js';
import { RowSink } from './sink.js';
import { MemSpillStore } from './spill.js';

export const DEFAULTS = {
  budgetBytes: 128 * 1024,
  fanout: 8,
  maxDepth: 3,
  loadFactor: 0.95, // 判定“装得下”的安全系数
  sampleEvery: 512, // 每处理多少行记录一次时间线采样
};

export function hashJoin(buildRows, probeRows, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  cfg.spillStore ??= new MemSpillStore();
  const sink = cfg.sink ?? new RowSink(cfg.keepLimit ?? 0);
  const j = new Joiner(cfg, sink);
  j.run(buildRows, probeRows);
  return { sink, metrics: j.metrics };
}

function buildTable(rows) {
  const t = new Map();
  for (const r of rows) {
    const a = t.get(r.key);
    if (a) a.push(r);
    else t.set(r.key, [r]);
  }
  return t;
}

class Joiner {
  constructor(cfg, sink) {
    this.cfg = cfg;
    this.sink = sink;
    this.memUsed = 0;
    this.t = 0; // 已处理行数（构建+探测），作为时间线横轴
    this.activeParts = null; // 当前轮次分区（内存归因到根分区用）
    this.partsByPath = new Map();
    this.metrics = {
      config: { budgetBytes: cfg.budgetBytes, fanout: cfg.fanout, maxDepth: cfg.maxDepth },
      events: [],
      timeline: [],
      partitions: [],
      peakMem: 0,
      totalSpilledBytes: 0,
      spillCount: 0,
      fallbackCount: 0,
      fallbackBlocks: 0,
      rounds: 0,
      maxDepthReached: 0,
      outputRows: 0,
    };
  }

  track(delta) {
    this.memUsed += delta;
    if (this.memUsed > this.metrics.peakMem) this.metrics.peakMem = this.memUsed;
  }

  emit(b, p) {
    this.metrics.outputRows++;
    this.sink.push({ key: b.key, buildId: b.id, probeId: p.id });
  }

  log(type, msg, depth) {
    this.metrics.events.push({ t: this.t, depth, type, msg });
    this.sample();
  }

  sample() {
    const fan = this.cfg.fanout;
    const memByRoot = new Array(fan).fill(0);
    const spilledByRoot = new Array(fan).fill(0);
    if (this.activeParts) {
      for (const p of this.activeParts) memByRoot[p.rec.root] += p.bufBytes;
    }
    for (const rec of this.partsByPath.values()) spilledByRoot[rec.root] += rec.spilledBytes;
    this.metrics.timeline.push({
      t: this.t,
      mem: this.memUsed,
      spilled: this.metrics.totalSpilledBytes,
      memByRoot,
      spilledByRoot,
    });
  }

  run(buildRows, probeRows) {
    this.log('start', `连接开始：构建 ${buildRows.length} 行 / 探测 ${probeRows.length} 行，预算 ${this.cfg.budgetBytes} B`, 0);
    this.round(buildRows, probeRows, 0, '');
    this.metrics.partitions = [...this.partsByPath.values()].sort((a, b) =>
      a.path.localeCompare(b.path, undefined, { numeric: true })
    );
    this.log('done', `连接完成：输出 ${this.metrics.outputRows} 行`, 0);
  }

  round(buildIterable, probeIterable, depth, prefix) {
    const { fanout, budgetBytes, loadFactor, sampleEvery } = this.cfg;
    this.metrics.rounds++;
    this.metrics.maxDepthReached = Math.max(this.metrics.maxDepthReached, depth);
    const saved = this.activeParts;
    const parts = [];
    for (let i = 0; i < fanout; i++) {
      const path = prefix ? `${prefix}.${i}` : `${i}`;
      const rec = {
        path,
        root: +path.split('.')[0],
        depth,
        buildRows: 0,
        probeRows: 0,
        buildBytes: 0,
        probeBytes: 0,
        spilledBytes: 0,
        strategy: 'pending',
        state: 'building',
      };
      this.partsByPath.set(path, rec);
      parts.push({ i, path, rec, buf: [], bufBytes: 0, buildFile: null, probeFile: null });
    }
    this.activeParts = parts;
    this.log('round-start', `第 ${depth + 1} 轮分区开始（${prefix ? '父分区 ' + prefix : '顶层'}，扇出 ${fanout}）`, depth);

    // ---- 构建阶段：分区缓冲，超预算则溢写最大分区
    let n = 0;
    for (const row of buildIterable) {
      const p = parts[hashKey(row.key, depth) % fanout];
      const s = rowSize(row);
      p.rec.buildRows++;
      p.rec.buildBytes += s;
      if (p.buildFile) {
        p.buildFile.append(row);
        p.rec.spilledBytes += s;
        this.metrics.totalSpilledBytes += s;
      } else {
        // 先腾空间再入行：保证任意时刻 memUsed <= budgetBytes
        while (this.memUsed + s > budgetBytes) {
          if (!this.spillLargest(parts)) break; // 无可溢写（单行即超预算），放行
        }
        if (p.buildFile) {
          // 腾空间时本分区被溢写了，直接写文件
          p.buildFile.append(row);
          p.rec.spilledBytes += s;
          this.metrics.totalSpilledBytes += s;
        } else {
          p.buf.push(row);
          p.bufBytes += s;
          this.track(s);
        }
      }
      if ((++n & (sampleEvery - 1)) === 0) this.sample();
    }

    // ---- 探测阶段：驻留分区立即探测，溢写分区写探测文件
    const tables = new Map();
    for (const p of parts) if (!p.buildFile) tables.set(p.i, buildTable(p.buf));
    n = 0;
    for (const row of probeIterable) {
      const idx = hashKey(row.key, depth) % fanout;
      const p = parts[idx];
      const s = rowSize(row);
      p.rec.probeRows++;
      p.rec.probeBytes += s;
      const t = tables.get(idx);
      if (t) {
        const bs = t.get(row.key);
        if (bs) for (const b of bs) this.emit(b, row);
      } else {
        p.probeFile ??= this.cfg.spillStore.createFile(`probe-${p.path}`);
        p.probeFile.append(row);
        p.rec.spilledBytes += s;
        this.metrics.totalSpilledBytes += s;
      }
      if ((++n & (sampleEvery - 1)) === 0) this.sample();
    }

    // ---- 释放驻留分区
    for (const p of parts) {
      if (!p.buildFile) {
        this.track(-p.bufBytes);
        p.buf = [];
        p.bufBytes = 0;
        p.rec.strategy = 'memory';
        p.rec.state = 'done';
      }
    }
    this.log('round-probed', `第 ${depth + 1} 轮探测完成`, depth);

    // ---- 处理溢写分区对
    for (const p of parts) {
      if (!p.buildFile) continue;
      const bf = p.buildFile;
      const pf = p.probeFile;
      if (bf.bytes <= budgetBytes * loadFactor) {
        // 装得下：直接装入内存做一轮内存哈希连接
        p.rec.strategy = 'memory';
        this.log('load', `分区 ${p.path} 装入内存（${bf.bytes} B / ${bf.size ?? '?'} 行）`, depth);
        for (const row of bf) {
          const s = rowSize(row);
          p.buf.push(row);
          p.bufBytes += s;
          this.track(s);
        }
        const t = buildTable(p.buf);
        if (pf) {
          for (const row of pf) {
            const bs = t.get(row.key);
            if (bs) for (const b of bs) this.emit(b, row);
          }
        }
        this.track(-p.bufBytes);
        p.buf = [];
        p.bufBytes = 0;
        p.rec.state = 'done';
      } else {
        const single = this.singleKeyExceeds(bf);
        const tooDeep = depth + 1 > this.cfg.maxDepth;
        if (single || tooDeep) {
          p.rec.strategy = 'fallback';
          this.fallbackJoin(p, bf, pf, single ? '单键数据量超预算' : '达到最大递归深度');
        } else {
          p.rec.strategy = 'repartition';
          this.log('repartition', `分区 ${p.path}（${bf.bytes} B）装不下，换哈希种子重分区`, depth);
          this.round(bf, pf ?? [], depth + 1, p.path);
          p.rec.state = 'done';
        }
      }
    }

    this.activeParts = saved;
    this.log('round-end', `第 ${depth + 1} 轮结束`, depth);
  }

  // 溢写当前最大的内存分区（混合策略）。返回是否有分区被溢写。
  spillLargest(parts) {
    let v = null;
    for (const p of parts) {
      if (!p.buildFile && p.bufBytes > 0 && (!v || p.bufBytes > v.bufBytes)) v = p;
    }
    if (!v) return false; // 极端情形：单行即超预算，留在内存中继续（见文件头说明）
    v.buildFile = this.cfg.spillStore.createFile(`build-${v.path}`);
    for (const row of v.buf) v.buildFile.append(row);
    v.rec.spilledBytes += v.bufBytes;
    this.metrics.totalSpilledBytes += v.bufBytes;
    this.metrics.spillCount++;
    this.log('spill', `分区 ${v.path} 构建侧溢写 ${v.bufBytes} B（${v.buf.length} 行）`, v.rec.depth);
    this.track(-v.bufBytes);
    v.buf = [];
    v.bufBytes = 0;
    return true;
  }

  // 确定性检测：溢写文件中是否存在单个键的数据量超过预算（重分区不可能装下）
  singleKeyExceeds(file) {
    const counts = new Map();
    let max = 0;
    for (const row of file) {
      const s = rowSize(row);
      const v = (counts.get(row.key) ?? 0) + s;
      counts.set(row.key, v);
      if (v > max) max = v;
      if (counts.size > 8192) return false; // 键足够分散，重分区仍有意义
    }
    return max > this.cfg.budgetBytes * this.cfg.loadFactor;
  }

  // 确定备用策略：块嵌套循环连接。内存 <= 预算，必然终止，每个匹配对恰好输出一次。
  fallbackJoin(p, bf, pf, reason) {
    const budget = this.cfg.budgetBytes;
    this.metrics.fallbackCount++;
    this.log('fallback-start', `分区 ${p.path} 启用确定备用策略（块嵌套循环）：${reason}`, p.rec.depth);
    if (!pf) {
      p.rec.state = 'done';
      this.log('fallback-skip', `分区 ${p.path} 探测侧为空，无需扫描`, p.rec.depth);
      return;
    }
    p.buf = [];
    p.bufBytes = 0;
    const flush = () => {
      if (!p.buf.length) return;
      const t = buildTable(p.buf);
      for (const row of pf) {
        const bs = t.get(row.key);
        if (bs) for (const b of bs) this.emit(b, row);
      }
      this.metrics.fallbackBlocks++;
      this.log(
        'fallback-block',
        `分区 ${p.path} 备用块 #${this.metrics.fallbackBlocks}：${p.buf.length} 行 / ${p.bufBytes} B，全量扫描探测侧`,
        p.rec.depth
      );
      this.track(-p.bufBytes);
      p.buf = [];
      p.bufBytes = 0;
    };
    for (const row of bf) {
      const s = rowSize(row);
      if (p.bufBytes + s > budget && p.buf.length) flush();
      p.buf.push(row);
      p.bufBytes += s;
      this.track(s);
    }
    flush();
    p.rec.state = 'done';
  }
}
