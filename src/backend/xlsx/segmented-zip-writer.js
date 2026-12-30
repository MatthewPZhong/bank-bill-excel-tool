'use strict';

// 按顺序写 ZIP，一个条目的内容可以由多段拼成，其中一些段由别的线程压缩好再送来。
//   每段各自压缩、以 sync flush 结束（按字节对齐、不带结束标记），首尾相接就是一个完整的 deflate 流；
//   整个条目的 CRC32 由各段的 CRC32 与长度合并算出，不必把内容再过一遍。
//   条目按 openEntry 的先后写出；段先占位、后填入，前面的没到就先不写，所以文件内容与填入的先后无关。
//   文件头、数据描述与中央目录的写法同现用的 archiver（compress-commons）：平时不带 ZIP64 字段，大小或位置超过 4 GB 时才写。

const { EventEmitter } = require('node:events');
const zlib = require('node:zlib');

const CRC32_POLYNOMIAL = 0xedb88320;
const ZIP64_LIMIT = 0xffffffff;
const METHOD_DEFLATED = 8;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const VERSION_DATA_DESCRIPTOR = 20;
const VERSION_ZIP64 = 45;
const MADE_BY_UNIX = (3 << 8) | VERSION_ZIP64;
const REGULAR_FILE_0644 = 0x81a40020;
// 没压缩的内容攒到这么多再压一段：段太碎，压缩率和速度都会变差。
const RAW_SEGMENT_BYTES = 64 * 1024;
const EMPTY = Buffer.alloc(0);

// a、b 为按位反转表示的多项式，返回 a·b mod P。
function multiplyModP(a, b) {
  let mask = 0x80000000;
  let factor = b;
  let product = 0;
  for (;;) {
    if (a & mask) {
      product ^= factor;
      if ((a & (mask - 1)) === 0) return product >>> 0;
    }
    mask >>>= 1;
    factor = factor & 1 ? (factor >>> 1) ^ CRC32_POLYNOMIAL : factor >>> 1;
  }
}

// POWERS[n] = x^(2^n) mod P
const POWERS = [0x40000000];
for (let index = 1; index < 32; index += 1) POWERS.push(multiplyModP(POWERS[index - 1], POWERS[index - 1]));

// 两段内容首尾相接后的 CRC32：first、second 为各自的 CRC32，secondLength 为后一段的字节数。
function combineCrc32(first, second, secondLength) {
  let shift = 0x80000000;
  let remaining = secondLength;
  for (let power = 3; remaining > 0; power += 1) {
    if (remaining % 2 === 1) shift = multiplyModP(POWERS[power & 31], shift);
    remaining = Math.floor(remaining / 2);
  }
  return (multiplyModP(shift, first) ^ second) >>> 0;
}

/**
 * 把一段内容压成可以拼进条目的片段：{ data, crc, length }。last 为真时带结束标记，只能是条目的最后一段。
 */
function deflateSegment(content, { level = zlib.constants.Z_BEST_SPEED, last = false } = {}) {
  const { Z_FINISH, Z_SYNC_FLUSH } = zlib.constants;
  const data = zlib.deflateRawSync(content, { level, chunkSize: 128 * 1024, finishFlush: last ? Z_FINISH : Z_SYNC_FLUSH });
  return {
    // zlib 给的是整段缓冲里的一小截，等着写盘的片段很多时会多占好几倍内存：用不到一半就另抄一份。
    data: data.length * 2 >= data.buffer.byteLength ? data : Buffer.from(data),
    crc: zlib.crc32(content),
    length: content.length
  };
}

// 把首尾相接的几个片段（deflateSegment 的结果，都不带结束标记）并成一个。
function joinSegments(segments) {
  if (segments.length === 1) return segments[0];
  return {
    data: Buffer.concat(segments.map(({ data }) => data)),
    crc: segments.reduce((crc, segment) => combineCrc32(crc, segment.crc >>> 0, segment.length), 0),
    length: segments.reduce((length, segment) => length + segment.length, 0)
  };
}

function dosDateTime(date) {
  const year = Math.min(2043, Math.max(1980, date.getUTCFullYear()));
  const day = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const time = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  return ((day << 16) | time) >>> 0;
}

function uint64(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
}

class SegmentedZipEntry {
  constructor(owner, name) {
    this.owner = owner;
    this.name = Buffer.from(name, 'latin1');
    this.parts = [];
    this.nextPart = 0;
    this.started = false;
    this.ended = false;
    this.offset = 0;
    this.crc = 0;
    this.size = 0;
    this.compressedSize = 0;
    this.gathered = [];
    this.gatheredBytes = 0;
  }

  // 接着写没压缩的内容（文本按 UTF-8）。
  write(content) {
    if (this.ended) throw new Error('ZIP 条目已结束');
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    if (bytes.length === 0) return;
    this.parts.push({ ready: true, raw: bytes });
    this.owner._hold(bytes.length);
    this.owner._pump();
  }

  // 在当前位置占一段，内容之后再填；填入之前，这个位置之后的内容都不写出。
  //   fill({ raw }) 填没压缩的内容；fill({ data, crc, length }) 填 deflateSegment 的结果（不能是带结束标记的）。
  reserve() {
    if (this.ended) throw new Error('ZIP 条目已结束');
    const { owner } = this;
    const part = { ready: false, raw: null, segment: null };
    this.parts.push(part);
    return Object.freeze({
      fill(content) {
        if (owner.aborted) return;
        if (part.ready) throw new Error('ZIP 片段重复填入');
        if (content.raw) part.raw = content.raw;
        else {
          if (!Number.isSafeInteger(content.length) || content.length < 0 || !Number.isInteger(content.crc)) throw new TypeError('ZIP 片段缺少校验值或长度');
          part.segment = content;
        }
        part.ready = true;
        owner._hold((content.raw || content.data).length);
        owner._pump();
      }
    });
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.owner._pump();
  }

  // 写出已经就绪的部分；整个条目写完时返回 true。
  _flush() {
    if (!this.started) this._begin();
    while (this.nextPart < this.parts.length) {
      const part = this.parts[this.nextPart];
      if (!part.ready) break;
      this.parts[this.nextPart] = undefined;
      this.nextPart += 1;
      if (part.segment) {
        this._deflateGathered(false);
        this._emit(part.segment);
        this.owner._hold(-part.segment.data.length);
      } else {
        this.gathered.push(part.raw);
        this.gatheredBytes += part.raw.length;
        if (this.gatheredBytes >= RAW_SEGMENT_BYTES) this._deflateGathered(false);
      }
    }
    if (this.nextPart < this.parts.length) return false;
    this.parts = [];
    this.nextPart = 0;
    if (!this.ended) return false;
    this._deflateGathered(true);
    this._writeDescriptor();
    return true;
  }

  _begin() {
    this.started = true;
    this.offset = this.owner.offset;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(VERSION_DATA_DESCRIPTOR, 4);
    header.writeUInt16LE(FLAG_DATA_DESCRIPTOR, 6);
    header.writeUInt16LE(METHOD_DEFLATED, 8);
    header.writeUInt32LE(this.owner.dosTime, 10);
    // 校验值与两个大小写在内容之后的数据描述里，这里是 0。
    header.writeUInt16LE(this.name.length, 26);
    this.owner._write(Buffer.concat([header, this.name]));
  }

  _deflateGathered(last) {
    if (this.gatheredBytes === 0 && !last) return;
    const content = this.gathered.length === 1 ? this.gathered[0] : Buffer.concat(this.gathered, this.gatheredBytes);
    this.gathered = [];
    this.gatheredBytes = 0;
    this._emit(deflateSegment(content.length > 0 ? content : EMPTY, { level: this.owner.level, last }));
    this.owner._hold(-content.length);
  }

  _emit({ data, crc, length }) {
    this.crc = combineCrc32(this.crc, crc >>> 0, length);
    this.size += length;
    this.compressedSize += data.length;
    this.owner._write(data);
  }

  _writeDescriptor() {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(0x08074b50, 0);
    head.writeUInt32LE(this.crc, 4);
    if (this._oversized()) {
      this.owner._write(Buffer.concat([head, uint64(this.compressedSize), uint64(this.size)]));
      return;
    }
    const sizes = Buffer.alloc(8);
    sizes.writeUInt32LE(this.compressedSize, 0);
    sizes.writeUInt32LE(this.size, 4);
    this.owner._write(Buffer.concat([head, sizes]));
  }

  _oversized() {
    return this.size > this.owner.zip64Limit || this.compressedSize > this.owner.zip64Limit;
  }

  _centralHeader() {
    const farOffset = this.offset > this.owner.zip64Limit;
    const zip64 = this._oversized() || farOffset;
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(MADE_BY_UNIX, 4);
    header.writeUInt16LE(zip64 ? VERSION_ZIP64 : VERSION_DATA_DESCRIPTOR, 6);
    header.writeUInt16LE(FLAG_DATA_DESCRIPTOR, 8);
    header.writeUInt16LE(METHOD_DEFLATED, 10);
    header.writeUInt32LE(this.owner.dosTime, 12);
    header.writeUInt32LE(this.crc, 16);
    header.writeUInt32LE(zip64 ? ZIP64_LIMIT : this.compressedSize, 20);
    header.writeUInt32LE(zip64 ? ZIP64_LIMIT : this.size, 24);
    header.writeUInt16LE(this.name.length, 28);
    header.writeUInt16LE(zip64 ? 28 : 0, 30);
    header.writeUInt32LE(REGULAR_FILE_0644, 38);
    header.writeUInt32LE(farOffset ? ZIP64_LIMIT : this.offset, 42);
    if (!zip64) return Buffer.concat([header, this.name]);
    const extra = Buffer.alloc(4);
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(24, 2);
    return Buffer.concat([header, this.name, extra, uint64(this.size), uint64(this.compressedSize), uint64(this.offset)]);
  }
}

/**
 * stream：输出文件流，由调用方创建；finalize 写完后结束它。
 * append / finalize / abort 与 'error' 事件的用法同 archiver，供 ExcelJS 的 WorkbookWriter 直接使用。
 * onFailure(error)：写盘失败时马上通知一次。
 * zip64Limit 只供测试调低。
 */
class SegmentedZipWriter extends EventEmitter {
  constructor({ stream, level = zlib.constants.Z_BEST_SPEED, date = new Date(), zip64Limit = ZIP64_LIMIT, onFailure = () => {} }) {
    super();
    this.stream = stream;
    this.level = level;
    this.dosTime = dosDateTime(date);
    this.zip64Limit = zip64Limit;
    this.offset = 0;
    this.entries = [];
    this.current = 0;
    this.names = new Set();
    this.aborted = false;
    this.finalized = false;
    this.failure = null;
    this.onFailure = onFailure;
    this.waiters = new Set();
    // 已收到、还没交给文件流的字节数（在等前面的片段，或还没攒够一段）。
    this.heldBytes = 0;
    stream.on('error', (error) => this._fail(error));
  }

  openEntry(name) {
    if (this.finalized || this.aborted) throw new Error('ZIP 已结束');
    const cleaned = String(name).replace(/^\/+/, '');
    if (!/^[\x20-\x7e]+$/.test(cleaned)) throw new Error(`ZIP 条目名只支持 ASCII：${cleaned}`);
    if (this.names.has(cleaned)) throw new Error(`ZIP 条目重复：${cleaned}`);
    this.names.add(cleaned);
    const entry = new SegmentedZipEntry(this, cleaned);
    this.entries.push(entry);
    return entry;
  }

  append(content, { name }) {
    const entry = this.openEntry(name);
    entry.write(content);
    entry.end();
    return this;
  }

  finalize() {
    if (this.finalized || this.aborted) return;
    // 写盘已经失败时后面的都没有写，照实报出原因，不能说成条目没写完。
    if (this.failure) throw this.failure;
    this._pump();
    if (this.current < this.entries.length) throw new Error('ZIP 还有没写完的条目，不能结束');
    this.finalized = true;
    const start = this.offset;
    for (const entry of this.entries) this._write(entry._centralHeader());
    const length = this.offset - start;
    const count = this.entries.length;
    const zip64 = count > 0xffff || length > this.zip64Limit || start > this.zip64Limit;
    if (zip64) {
      const record = Buffer.alloc(24);
      record.writeUInt32LE(0x06064b50, 0);
      record.writeUInt32LE(44, 4);
      record.writeUInt16LE(VERSION_ZIP64, 12);
      record.writeUInt16LE(VERSION_ZIP64, 14);
      const locator = Buffer.alloc(8);
      locator.writeUInt32LE(0x07064b50, 0);
      const disks = Buffer.alloc(4);
      disks.writeUInt32LE(1, 0);
      this._write(Buffer.concat([
        record, uint64(count), uint64(count), uint64(length), uint64(start),
        locator, uint64(start + length), disks
      ]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(zip64 ? 0xffff : count, 8);
    end.writeUInt16LE(zip64 ? 0xffff : count, 10);
    end.writeUInt32LE(zip64 ? ZIP64_LIMIT : length, 12);
    end.writeUInt32LE(zip64 ? ZIP64_LIMIT : start, 16);
    this._write(end);
    this.stream.end();
  }

  // 放弃：不再写出，也不再理会之后填入的片段；文件流由调用方关闭。
  abort() {
    this.aborted = true;
    this.entries = [];
    this.current = 0;
    this._settle();
  }

  // 已交给文件流、还没落盘的字节数。
  get pendingBytes() { return this.stream.writableLength; }

  // 等到未落盘的字节数不超过 limitBytes；写盘失败时抛出该错误。
  async waitBelow(limitBytes) {
    if (!this.failure && !this.aborted && this.pendingBytes > limitBytes) {
      await new Promise((resolve) => { this.waiters.add({ limitBytes, resolve }); });
    }
    if (this.failure) throw this.failure;
  }

  _settle() {
    for (const waiter of this.waiters) {
      if (this.failure || this.aborted || this.pendingBytes <= waiter.limitBytes) {
        this.waiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  _hold(bytes) { this.heldBytes += bytes; }

  // 以第一处失败为准。
  _fail(error) {
    if (!this.failure) {
      this.failure = error;
      this.onFailure(error);
    }
    this._settle();
  }

  _write(buffer) {
    this.offset += buffer.length;
    // 写盘失败时先回调，文件流关闭之后才发出 'error'；中间这段时间也不能当成已经写好。
    this.stream.write(buffer, (error) => {
      if (error) this._fail(error);
      else if (this.waiters.size > 0) this._settle();
    });
  }

  _pump() {
    if (this.aborted || this.failure) return;
    while (this.current < this.entries.length && this.entries[this.current]._flush()) this.current += 1;
  }
}

module.exports = { SegmentedZipWriter, combineCrc32, deflateSegment, joinSegments };
