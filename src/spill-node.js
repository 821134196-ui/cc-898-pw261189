// Node 专用：真实写临时目录的溢写存储（JSONL），用于验证“本地落盘”路径。
// 浏览器请勿导入本文件。
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rowSize } from './util.js';

class NodeSpillFile {
  constructor(name, path) {
    this.name = name;
    this.path = path;
    this.bytes = 0;
    this.rows = 0;
    this.buf = [];
  }
  append(row) {
    this.buf.push(JSON.stringify(row));
    this.bytes += rowSize(row);
    this.rows++;
    if (this.buf.length >= 4096) this.flush();
  }
  flush() {
    if (this.buf.length) {
      appendFileSync(this.path, this.buf.join('\n') + '\n');
      this.buf = [];
    }
  }
  *[Symbol.iterator]() {
    this.flush();
    const txt = readFileSync(this.path, 'utf8');
    if (!txt) return;
    for (const line of txt.split('\n')) {
      if (line) yield JSON.parse(line);
    }
  }
}

export class NodeFileSpillStore {
  constructor(dir) {
    this.dir = dir ?? mkdtempSync(join(tmpdir(), 'hj-spill-'));
    this.files = [];
  }
  createFile(name) {
    const path = join(this.dir, name.replace(/[^a-z0-9.-]/gi, '_') + '.jsonl');
    writeFileSync(path, '');
    const f = new NodeSpillFile(name, path);
    this.files.push(f);
    return f;
  }
  cleanup() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
