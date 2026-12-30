'use strict';

// 把 csv 的字节流切成若干块，每块都是若干完整的记录，供几个线程分头解析。
//   csv 解析（file-service/csv-row-parser.js）里每个 `"` 都让「在不在引号内」翻转一次（引号内的 "" 翻转两次，等于没变），
//   所以从文件开头数起，`"` 的个数是偶数时的换行一定在引号外，切在那里与整份解析的结果相同。
//   UTF-8 的多字节字符里不会出现 0x22、0x0A、0x0D，直接在字节上数。
//   换行认 \r\n、\n 与单独的 \r，同解析器一致。

const DEFAULT_TARGET_BYTES = 512 * 1024;
// 这么长还没有可以切开的换行：多半是引号没有关闭，再读下去整份文件都会攒在内存里。
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const QUOTE = 0x22;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

class CsvChunker {
  constructor({ targetBytes = DEFAULT_TARGET_BYTES, maxRecordBytes = MAX_RECORD_BYTES } = {}) {
    this.targetBytes = targetBytes;
    this.maxRecordBytes = maxRecordBytes;
    this.buffer = Buffer.alloc(0);
    this.length = 0;
    this.quoted = false;
    this.lastBreak = 0;
  }

  // 接上一段内容，返回已经凑够大小的各块。每块独占自己的内存，可以直接转交给别的线程。
  push(bytes) {
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += this.targetBytes) {
      this._append(bytes.subarray(offset, offset + this.targetBytes));
      if (this.length >= this.targetBytes && this.lastBreak > 0) chunks.push(this._take(this.lastBreak));
    }
    return chunks;
  }

  // 手头的内容太长，还没有可以切开的换行：调用方不要再接着读。
  get stuck() { return this.lastBreak === 0 && this.length > this.maxRecordBytes; }

  // 手头剩下的全部内容，最后一条记录可以没有换行；没有时返回 null。
  takeRest() {
    return this.length > 0 ? this._take(this.length) : null;
  }

  _append(bytes) {
    if (this.length + bytes.length > this.buffer.length) {
      const grown = Buffer.allocUnsafeSlow(Math.max(this.targetBytes * 2, (this.length + bytes.length) * 2));
      this.buffer.copy(grown, 0, 0, this.length);
      this.buffer = grown;
    }
    bytes.copy(this.buffer, this.length);
    const { buffer } = this;
    const end = this.length + bytes.length;
    let { quoted, lastBreak } = this;
    for (let index = this.length; index < end; index += 1) {
      const byte = buffer[index];
      if (byte > QUOTE) continue;
      if (byte === QUOTE) quoted = !quoted;
      else if (quoted) continue;
      else if (byte === LINE_FEED) lastBreak = index + 1;
      // 紧跟着的是不是 \n 还不知道（正好在这一段的末尾）时先不算，后面总有别的换行可用。
      else if (byte === CARRIAGE_RETURN && index + 1 < end && buffer[index + 1] !== LINE_FEED) lastBreak = index + 1;
    }
    this.length = end;
    this.quoted = quoted;
    this.lastBreak = lastBreak;
  }

  _take(count) {
    const taken = this.buffer.subarray(0, count);
    const left = this.length - count;
    const next = Buffer.allocUnsafeSlow(Math.max(this.targetBytes * 2, left * 2));
    this.buffer.copy(next, 0, count, this.length);
    this.buffer = next;
    this.length = left;
    this.lastBreak = 0;
    return taken;
  }
}

module.exports = { CsvChunker };
