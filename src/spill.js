import { rowSize } from './util.js';

// 溢写存储抽象：算子只依赖 createFile(name) -> { append(row), bytes, [Symbol.iterator] }
// 浏览器演示页使用内存实现；Node 测试另有真实临时文件实现（spill-node.js）。

export class MemSpillFile {
  constructor(name) {
    this.name = name;
    this.rows = [];
    this.bytes = 0;
  }
  append(row) {
    this.rows.push(row);
    this.bytes += rowSize(row);
  }
  get size() {
    return this.rows.length;
  }
  [Symbol.iterator]() {
    return this.rows[Symbol.iterator]();
  }
}

export class MemSpillStore {
  constructor() {
    this.files = [];
  }
  createFile(name) {
    const f = new MemSpillFile(name);
    this.files.push(f);
    return f;
  }
}
