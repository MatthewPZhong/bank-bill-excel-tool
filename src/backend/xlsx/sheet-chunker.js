'use strict';

// 把解压后的工作表 XML 按行切成若干块，供几个线程分头解析。
//   工作表 = 开头（到 `<sheetData>` 为止，含列宽与命名空间）+ 若干块行 + 结尾（从 `</sheetData>` 起）。
//   每块都从 `<row` 开始、由若干整行组成，首尾相接就是原来的全部行；开头 + 一块行 + SHEET_DATA_CLOSING 是一张完整的小工作表，
//   用原来的扫描器解析，严格检查不变。开头 + 结尾另由调用方扫描一遍，检查行以外的结构。
//   只处理常见写法。注释、CDATA、处理指令里可能藏着看似标签的文字，标签可能带前缀，行可能没写行号（要靠前一行推算）：
//   遇到这些就抛 SheetSplitError，由调用方改用一个线程从头顺序读取，不在这里另写一套解析。内容本身有错（没写完整）抛普通的错误。

const zlib = require('node:zlib');
const { createStrictXmlTokenizer } = require('./strict-xml-tokenizer');

const SHEET_DATA_CLOSING = Buffer.from('</sheetData></worksheet>');
const DEFAULT_TARGET_BYTES = 1024 * 1024;
// 开头这么长还没出现 `<sheetData`（每一块都要带着开头解析一遍），或这么长一段里没有可以切开的行：不是常见写法。
const MAX_PREFIX_BYTES = 512 * 1024;
const MAX_GAP_BYTES = 8 * 1024 * 1024;
// 扫描器不接受超过 65536 个字符的属性（例如条件格式的 sqref），报不报错还取决于内容分几段交给它，切块之后就与顺序读取不同了。
//   少写一个引号时，后面的许多行还会被整个并进一个属性，行数却照样对得上，所以这样的属性一个都不能放过：
//   双引号括着的，要连续这么多字节都没有双引号才可能有（很长的一段文字也会算进来，只是改用一个线程而已）；
//   单引号括着的，从「='」起这么多字节里没有下一个单引号。
const MAX_ATTRIBUTE_BYTES = 65536;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;
const EQUALS = 0x3d;
const LESS_THAN = 0x3c;
const SLASH = 0x2f;
const GREATER_THAN = 0x3e;
const EXCLAMATION = 0x21;
const QUESTION = 0x3f;

class SheetSplitError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'SheetSplitError';
    this.code = 'XLSX_SHEET_NOT_SPLITTABLE';
  }
}

const isBlank = (byte) => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
const isNameEnd = (byte) => byte === GREATER_THAN || byte === SLASH || isBlank(byte);

// bytes 里从 from 起有没有「<」跟着指定字符；中间可以隔着空白，解析器也认。只找那个少见的字符，再看它前面是不是「<」。
function hasMarkup(bytes, character, from) {
  for (let at = bytes.indexOf(character, from); at >= 0; at = bytes.indexOf(character, at + 1)) {
    let before = at - 1;
    while (before >= 0 && isBlank(bytes[before])) before -= 1;
    if (before >= 0 && bytes[before] === LESS_THAN) return true;
  }
  return false;
}

// 每一块都接在开头后面解析，所以开头必须正好停在「行还没开始」的地方，也就是直接接上结尾就是一张没有行的工作表。
//   `<sheetData`、「>」也可能写在某个属性里面：停在那里的话，后面整块整块的行都会并进那个属性，行数却照样对得上。
function assertReadyForRows(prefix) {
  const tokenizer = createStrictXmlTokenizer();
  try {
    tokenizer.write(prefix);
    tokenizer.write(SHEET_DATA_CLOSING);
    tokenizer.end();
  } catch (_error) { throw new SheetSplitError('工作表的写法不常见'); }
}

class SheetChunker {
  // source：解压后的工作表内容，Buffer 的异步迭代器。
  constructor(source, { targetBytes = DEFAULT_TARGET_BYTES, maxGapBytes = MAX_GAP_BYTES } = {}) {
    this.source = source[Symbol.asyncIterator]();
    this.targetBytes = targetBytes;
    this.maxGapBytes = Math.max(maxGapBytes, targetBytes);
    this.buffer = Buffer.alloc(0);
    this.length = 0;
    this.inspected = 0;
    this.unquoted = 0; // 读到的内容末尾已有多少字节没有双引号
    this.singleQuoted = -1; // 末尾有还没关上的「='」时，它之后已有多少字节；没有时为 -1
    this.lastCharacter = 0; // 读到的最后一个不是空白的字节
    this.sourceEnded = false;
    this.rowsEnded = false;
    this.checksum = 0; // 读过的内容的 CRC-32，rest 取完之后就是整张表的
  }

  // 读到 `<sheetData>` 为止，返回开头的字节。`<sheetData/>`（空白工作表）同样算在开头里，这时没有行可取。
  async readPrefix() {
    for (;;) {
      const bytes = this._bytes();
      const at = bytes.indexOf('<sheetData');
      if (at >= 0 && at + 10 < bytes.length) {
        const end = bytes.indexOf(GREATER_THAN, at);
        if (end >= 0) {
          if (!isNameEnd(bytes[at + 10])) throw new SheetSplitError('工作表的写法不常见');
          this.rowsEnded = bytes[end - 1] === SLASH;
          const prefix = Buffer.from(bytes.subarray(0, end + 1));
          this._assertPlainPrefix(prefix);
          if (!this.rowsEnded) assertReadyForRows(prefix);
          this._discard(end + 1);
          return prefix;
        }
      }
      if (this.length > MAX_PREFIX_BYTES) throw new SheetSplitError('工作表的写法不常见');
      // eslint-disable-next-line no-await-in-loop
      if (!(await this._fill())) throw new SheetSplitError('工作表的写法不常见');
    }
  }

  // 下一块行：{ bytes, firstRow }，全部给完后返回 null。每块不超过 targetBytes，除非一行就有这么长。bytes 独占自己的内存，可以直接转交给别的线程。
  //   firstRow 为这一块第一行的行号；开头那一块不要求写行号，为 null。
  async nextRows() {
    if (this.rowsEnded) return null;
    for (;;) {
      const tail = this._inspect();
      const end = tail >= 0 ? tail : this.length;
      const cut = end > this.targetBytes ? this._findCut(end) : null;
      if (cut) {
        const chunk = this._take(cut.at);
        this.nextFirstRow = cut.row;
        return chunk;
      }
      if (tail >= 0) {
        this.rowsEnded = true;
        return tail > 0 ? this._take(tail) : null;
      }
      if (this.length > this.maxGapBytes) throw new SheetSplitError('工作表里有特别长的一行');
      // eslint-disable-next-line no-await-in-loop
      if (!(await this._fill())) throw new Error('工作表内容不完整');
    }
  }

  // 行都取完之后剩下的内容（通常从 `</sheetData>` 起），逐段给出。
  async* rest() {
    if (!this.rowsEnded) throw new Error('工作表的行还没有取完');
    if (this.length > 0) yield Buffer.from(this._bytes());
    this.length = 0;
    for (let bytes = await this._read(); bytes; bytes = await this._read()) yield bytes;
  }

  async close() {
    this.buffer = Buffer.alloc(0);
    this.length = 0;
    if (typeof this.source.return === 'function') await this.source.return();
  }

  _bytes() { return this.buffer.subarray(0, this.length); }

  // 接着读一段，读完了返回 null。凡是读到的内容都在这里累计校验值、查有没有特别长的属性。
  async _read() {
    const { done, value } = await this.source.next();
    if (done) return null;
    this.checksum = zlib.crc32(value, this.checksum);
    this._assertShortAttributes(value);
    return value;
  }

  async _fill() {
    if (this.sourceEnded) return false;
    const value = await this._read();
    if (!value) { this.sourceEnded = true; return false; }
    if (this.length + value.length > this.buffer.length) {
      const grown = Buffer.allocUnsafeSlow(Math.max(this.targetBytes + 256 * 1024, (this.length + value.length) * 2));
      this.buffer.copy(grown, 0, 0, this.length);
      this.buffer = grown;
    }
    value.copy(this.buffer, this.length);
    this.length += value.length;
    return true;
  }

  // bytes 是紧接着读到的内容。
  _assertShortAttributes(bytes) {
    // 从上一个双引号跳到它后面 MAX_ATTRIBUTE_BYTES 之内最远的一个，跳不过去就是太长了。
    let last = -1 - this.unquoted;
    while (last + MAX_ATTRIBUTE_BYTES + 1 < bytes.length) {
      const next = bytes.lastIndexOf(DOUBLE_QUOTE, last + MAX_ATTRIBUTE_BYTES + 1);
      if (next < 0 || next <= last) throw new SheetSplitError('工作表里有特别长的内容');
      last = next;
    }
    const final = bytes.lastIndexOf(DOUBLE_QUOTE);
    this.unquoted = final < 0 ? this.unquoted + bytes.length : bytes.length - 1 - final;
    this._assertShortSingleQuoted(bytes);
    this.lastCharacter = this._characterBefore(bytes, bytes.length);
  }

  // 每个「='」（中间可以隔着空白）都当作属性的开头，不管它是不是文字、公式里碰巧写的：后面不远有单引号就没有影响。
  _assertShortSingleQuoted(bytes) {
    const assertShort = (length) => { if (length > MAX_ATTRIBUTE_BYTES) throw new SheetSplitError('工作表里有特别长的内容'); };
    let at = bytes.indexOf(SINGLE_QUOTE);
    if (this.singleQuoted >= 0) {
      this.singleQuoted += at < 0 ? bytes.length : at;
      assertShort(this.singleQuoted);
      if (at >= 0) this.singleQuoted = -1;
    }
    while (at >= 0) {
      const next = bytes.indexOf(SINGLE_QUOTE, at + 1);
      if (this._characterBefore(bytes, at) === EQUALS) {
        const length = (next < 0 ? bytes.length : next) - at - 1;
        assertShort(length);
        if (next < 0) this.singleQuoted = length;
      }
      at = next;
    }
  }

  // bytes 里 at 之前最近的一个不是空白的字节，可能在更早读到的内容里。
  _characterBefore(bytes, at) {
    let before = at - 1;
    while (before >= 0 && isBlank(bytes[before])) before -= 1;
    return before >= 0 ? bytes[before] : this.lastCharacter;
  }

  // 去掉前 count 个字节，剩下的留在原来的内存里往前挪。
  _discard(count) {
    this.buffer.copy(this.buffer, 0, count, this.length);
    this.length -= count;
    this.inspected = 0;
  }

  // 前 count 个字节作为一块交出去（连同整段内存），剩下的抄到新的内存里。
  _take(count) {
    const taken = this.buffer.subarray(0, count);
    const left = this.length - count;
    const next = Buffer.allocUnsafeSlow(Math.max(this.targetBytes + 256 * 1024, left * 2));
    this.buffer.copy(next, 0, count, this.length);
    this.buffer = next;
    this.length = left;
    this.inspected = 0;
    const firstRow = this.nextFirstRow === undefined ? null : this.nextFirstRow;
    this.nextFirstRow = undefined;
    return { bytes: taken, firstRow };
  }

  _assertPlainPrefix(prefix) {
    const start = prefix.length >= 3 && prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf ? 3 : 0;
    let from = start;
    if (prefix[start] === LESS_THAN && prefix[start + 1] === QUESTION) {
      const end = prefix.indexOf('?>', start);
      const declaration = end < 0 ? '' : prefix.latin1Slice(start, end);
      const encoding = /\sencoding\s*=\s*["']([^"']*)["']/.exec(declaration);
      if (!/^<\?xml\s/.test(declaration) || (encoding && !/^utf-?8$/i.test(encoding[1]))) throw new SheetSplitError('工作表不是 UTF-8 编码');
      from = end + 2;
    }
    if (hasMarkup(prefix, EXCLAMATION, from) || hasMarkup(prefix, QUESTION, from)) throw new SheetSplitError('工作表里有注释或特殊标记');
  }

  // 检查新读到的内容，返回 `</sheetData` 的位置（还没读到时为 -1）。
  _inspect() {
    const bytes = this._bytes();
    const from = Math.max(0, this.inspected - 11);
    const tail = bytes.indexOf('</sheetData', from);
    const rows = tail >= 0 ? bytes.subarray(0, tail) : bytes;
    if (hasMarkup(rows, EXCLAMATION, from) || hasMarkup(rows, QUESTION, from)) throw new SheetSplitError('工作表里有注释或特殊标记');
    this.inspected = this.length;
    return tail;
  }

  // 可以切开的位置，即某一行的 `<row`（前面的行都完整）：targetBytes 之内最靠后的一个，没有时取之后、end 之前的第一个。标签还没读全的不算。
  _findCut(end) {
    const bytes = this.buffer.subarray(0, end);
    for (let at = bytes.lastIndexOf('<row', this.targetBytes); at > 0; at = bytes.lastIndexOf('<row', at - 1)) {
      const row = this._rowNumberAt(bytes, at);
      if (row !== null) return { at, row };
    }
    for (let at = bytes.indexOf('<row', this.targetBytes + 1); at >= 0; at = bytes.indexOf('<row', at + 1)) {
      const row = this._rowNumberAt(bytes, at);
      if (row !== null) return { at, row };
    }
    return null;
  }

  // at 处的 `<row` 标签写的行号；标签没读全，或不是 row 标签时返回 null。
  _rowNumberAt(bytes, at) {
    const end = bytes.indexOf(GREATER_THAN, at);
    if (end < 0 || !isNameEnd(bytes[at + 4])) return null;
    const row = /\sr\s*=\s*["'](\d+)["']/.exec(bytes.latin1Slice(at, end));
    if (!row) throw new SheetSplitError('工作表的行没有写行号');
    return Number(row[1]);
  }
}

module.exports = { SHEET_DATA_CLOSING, SheetChunker, SheetSplitError };
