'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');

const {
  EXCEL_CELL_TEXT_MAX_UTF16_UNITS,
  assertExcelCellTextLength
} = require('./excel-text');
const {
  loadToolboxSharedStrings
} = require('./workbook-parts');
// 公共缺省值独立于业务域；业务 adapter 显式选择自己的有效预算。
const DEFAULT_SST_MEMORY_BUDGET_BYTES = 64 * 1024 * 1024;
const DEFAULT_SST_LRU_MAX_ENTRIES = 8192;

const INDEX_RECORD_BYTES = 12;
const LENGTH_PREFIX_BYTES = 4;
const MAX_SST_PAYLOAD_BYTES = EXCEL_CELL_TEXT_MAX_UTF16_UNITS * 4;
// 落盘改为批量读写（v3.2.27）：文件格式不变，只减少系统调用次数。
//   写：攒满固定缓冲才写出；读：顺序访问时从未命中的那一条起预读一段，随机访问只读这一条。
//   缓冲大小固定、不随文件增长，且不小于一条记录的上限（长度前缀 + 内容）。
const SPILL_BIN_BUFFER_BYTES = Math.max(256 * 1024, LENGTH_PREFIX_BYTES + MAX_SST_PAYLOAD_BYTES);
const SPILL_IDX_BUFFER_RECORDS = 4096;
const READ_AHEAD_MIN_RECORDS = 16;
const READ_AHEAD_MIN_BYTES = 4096;
// 随机读缓存模式下，跳过不多于这么多条仍算向前读：只读取部分列时，一行里的新值在共享字符串表中隔几条才取一条。
//   取大于原表最大列数的值。扩大预读的条件与它一致：上一窗口平均每这么多条至少用到一条。
const FORWARD_GAP_RECORDS = 64;
// 窗口之后又直读了这么多条仍没再用到窗口，就当它已作废（例如从头再读一遍工作表），允许在别处重新建立。
const STALE_WINDOW_DIRECT_READS = 64;
const UINT32_RANGE = 0x100000000;
const MAX_SAFE_OFFSET_HIGH = 0x1FFFFF;
// 落盘后逐条解码。缺省的解码器把每条开头的 U+FEFF 当作字节顺序标记去掉，取回的文字与写入的不同；要求一字不差的调用方传 keepLeadingBom。
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const EXACT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// 索引记录里的内容偏移（8 字节小端）；超出安全整数范围返回 -1。
function indexedOffset(buffer, at) {
  const high = buffer.readUInt32LE(at + 4);
  return high > MAX_SAFE_OFFSET_HIGH ? -1 : high * UINT32_RANGE + buffer.readUInt32LE(at);
}

class PositionSharedStringsError extends Error {
  constructor(message, detailLines = []) {
    super(message);
    this.name = 'PositionSharedStringsError';
    this.code = 'position-import-parser-parity-unproven';
    this.detailLines = Array.isArray(detailLines) ? detailLines.slice() : [];
  }
}

class MemorySharedStringsProvider {
  constructor(values = []) {
    this.values = values;
    this.mode = 'memory';
    this.count = values.length;
    this.closed = false;
  }

  get(index) {
    if (this.closed) throw new PositionSharedStringsError('shared strings provider 已关闭');
    return Number.isSafeInteger(index) && index >= 0 ? this.values[index] : undefined;
  }

  async close() {
    this.closed = true;
    this.values.length = 0;
  }
}

class AdaptiveSharedStringsProvider {
  constructor({
    tempRoot,
    memoryBudgetBytes = DEFAULT_SST_MEMORY_BUDGET_BYTES,
    lruMaxEntries = DEFAULT_SST_LRU_MAX_ENTRIES,
    preserveOnClose = false,
    cacheMaxBytes,
    directReadCacheBytes,
    strictClose = false,
    keepLeadingBom = false
  } = {}) {
    const budget = Number(memoryBudgetBytes);
    const lruSize = Number(lruMaxEntries);
    if (!Number.isSafeInteger(budget) || budget < 1) {
      throw new TypeError('SST memory budget 必须是正安全整数');
    }
    if (!Number.isSafeInteger(lruSize) || lruSize < 1) {
      throw new TypeError('SST LRU 上限必须是正安全整数');
    }
    if (cacheMaxBytes !== undefined && (!Number.isSafeInteger(cacheMaxBytes) || cacheMaxBytes < 1)) {
      throw new TypeError('SST 字节缓存上限必须是正安全整数');
    }
    if (directReadCacheBytes !== undefined) {
      if (!Number.isSafeInteger(directReadCacheBytes) || directReadCacheBytes < 2) {
        throw new TypeError('SST 随机读缓存上限必须是正安全整数');
      }
      if (cacheMaxBytes !== undefined) throw new TypeError('SST 随机读缓存与字节缓存上限不能同时指定');
    }
    // 缺省路径不能解析为 cwd；只有本实例独占创建的目录才能清理。
    this.tempRoot = typeof tempRoot === 'string' && tempRoot.trim() ? path.resolve(tempRoot) : '';
    this.tempRootIdentity = null;
    this.ownedSpillFiles = [];
    this.memoryBudgetBytes = budget;
    this.lruMaxEntries = lruSize;
    this.preserveOnClose = preserveOnClose === true;
    this.cacheMaxBytes = cacheMaxBytes;
    this.directReadCacheBytes = directReadCacheBytes;
    this.strictClose = strictClose === true;
    this.decoder = keepLeadingBom === true ? EXACT_UTF8_DECODER : UTF8_DECODER;
    this.cacheBytes = 0;
    this.peakCacheBytes = 0;
    this.peakMemoryBytes = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.closeError = null;
    this.mode = 'memory';
    this.count = 0;
    this.estimatedMemoryBytes = 0;
    this.values = [];
    this.binPath = '';
    this.idxPath = '';
    this.binFd = null;
    this.idxFd = null;
    this.binOffset = 0;
    this.cache = new Map();
    this.evictionOrder = null;
    this.hitsSinceEviction = 0;
    // 随机读缓存（directReadCacheBytes）：两代各占一半预算，见 _rememberDirect。
    this.recentDirect = new Map();
    this.olderDirect = new Map();
    this.recentDirectBytes = 0;
    this.olderDirectBytes = 0;
    this.diskReads = 0;
    this.closed = false;
    this.readOnly = false;
    // 写缓冲：尚未写出的 sst.bin / sst.idx 字节；binOffset 与 count 始终是逻辑末尾。
    this.binWrite = null;
    this.binWriteLength = 0;
    this.binFlushedOffset = 0;
    this.idxWrite = null;
    this.idxWriteLength = 0;
    this.idxFlushedCount = 0;
    // 读窗口：从 windowFirst 起连续 windowCount 条的索引记录与对应的 sst.bin 字节。
    this.windowIdx = null;
    this.windowBin = null;
    this.windowFirst = 0;
    this.windowCount = 0;
    this.windowBinStart = 0;
    this.readAheadRecords = READ_AHEAD_MIN_RECORDS;
    this.readAheadBytes = READ_AHEAD_MIN_BYTES;
    this.windowServed = 0;
    this.directReadsSinceWindow = 0;
    this.lastDirectIndex = -2;
    this.directIdx = null;
  }

  _assertOpen() {
    if (this.closed) throw new PositionSharedStringsError('shared strings provider 已关闭');
  }

  _openDiskMode() {
    if (this.mode === 'disk') return;
    if (!this.tempRoot) {
      throw new PositionSharedStringsError('SST 超过内存预算但未提供临时目录');
    }
    // 已存在的目录（包括 cwd、符号链接和另一读取任务的目录）一律不接管。
    fs.mkdirSync(this.tempRoot, { mode: 0o700 });
    this.tempRootIdentity = fs.lstatSync(this.tempRoot, { bigint: true });
    this.binPath = path.join(this.tempRoot, 'sst.bin');
    this.idxPath = path.join(this.tempRoot, 'sst.idx');
    this.binFd = fs.openSync(this.binPath, 'wx+', 0o600);
    this.ownedSpillFiles.push({ path: this.binPath, identity: fs.fstatSync(this.binFd, { bigint: true }) });
    this.idxFd = fs.openSync(this.idxPath, 'wx+', 0o600);
    this.ownedSpillFiles.push({ path: this.idxPath, identity: fs.fstatSync(this.idxFd, { bigint: true }) });
    this.binWrite = Buffer.allocUnsafe(SPILL_BIN_BUFFER_BYTES);
    this.idxWrite = Buffer.allocUnsafe(SPILL_IDX_BUFFER_RECORDS * INDEX_RECORD_BYTES);
    this.mode = 'disk';
    const buffered = this.values;
    this.values = [];
    this.count = 0;
    for (const value of buffered) this._appendDisk(value);
    this.estimatedMemoryBytes = 0;
  }

  _discardPendingWrites() {
    this.binWriteLength = 0;
    this.idxWriteLength = 0;
  }

  // 记录先进写缓冲，缓冲满才写出；文件内容与逐条写出时逐字节相同。
  _appendDisk(value) {
    const payloadLength = Buffer.byteLength(value, 'utf8');
    if (payloadLength > MAX_SST_PAYLOAD_BYTES) {
      throw new PositionSharedStringsError('单个 shared string 超出索引长度上限');
    }
    const recordBytes = LENGTH_PREFIX_BYTES + payloadLength;
    if (!Number.isSafeInteger(this.binOffset + recordBytes)) {
      throw new PositionSharedStringsError('SST spill 文件偏移超出安全范围');
    }
    const payloadOffset = this.binOffset + LENGTH_PREFIX_BYTES;
    // 两个缓冲需要的写出都在改动任一缓冲之前完成：写出失败时本条尚未进入任何缓冲，之后再追加不会让索引与内容错位。
    if (this.binWriteLength + recordBytes > this.binWrite.length) this._flushBin();
    if (this.idxWriteLength === this.idxWrite.length) this._flushIdx();
    this.binWrite.writeUInt32LE(payloadLength, this.binWriteLength);
    if (payloadLength > 0) {
      this.binWrite.write(value, this.binWriteLength + LENGTH_PREFIX_BYTES, payloadLength, 'utf8');
    }
    this.binWriteLength += recordBytes;
    this.idxWrite.writeUInt32LE(payloadOffset % UINT32_RANGE, this.idxWriteLength);
    this.idxWrite.writeUInt32LE(Math.floor(payloadOffset / UINT32_RANGE), this.idxWriteLength + 4);
    this.idxWrite.writeUInt32LE(payloadLength, this.idxWriteLength + 8);
    this.idxWriteLength += INDEX_RECORD_BYTES;
    this.binOffset = payloadOffset + payloadLength;
    this.count += 1;
  }

  _flushBin() {
    if (this.binWriteLength === 0) return;
    this._writeExact(this.binFd, this.binWrite.subarray(0, this.binWriteLength), this.binFlushedOffset, 'sst.bin');
    this.binFlushedOffset += this.binWriteLength;
    this.binWriteLength = 0;
  }

  _flushIdx() {
    if (this.idxWriteLength === 0) return;
    this._writeExact(this.idxFd, this.idxWrite.subarray(0, this.idxWriteLength),
      this.idxFlushedCount * INDEX_RECORD_BYTES, 'sst.idx');
    this.idxFlushedCount += this.idxWriteLength / INDEX_RECORD_BYTES;
    this.idxWriteLength = 0;
  }

  // 任何读盘之前、以及保留落盘文件的关闭之前调用。
  _flushDisk() {
    this._flushBin();
    this._flushIdx();
  }

  append(value) {
    this._assertOpen();
    if (this.readOnly) throw new PositionSharedStringsError('只读打开的 shared strings 不能写入');
    const normalized = String(value == null ? '' : value);
    assertExcelCellTextLength(normalized);
    if (this.mode === 'disk') {
      this._appendDisk(normalized);
      return;
    }
    const estimate = this.cacheMaxBytes === undefined
      ? Buffer.byteLength(normalized, 'utf8') + 16 : this._charge(normalized);
    if (this.estimatedMemoryBytes + estimate > this.memoryBudgetBytes) {
      this._openDiskMode();
      this._appendDisk(normalized);
      return;
    }
    this.values.push(normalized);
    this.estimatedMemoryBytes += estimate;
    this.peakMemoryBytes = Math.max(this.peakMemoryBytes, this.estimatedMemoryBytes);
    this.count = this.values.length;
  }

  // 已写到临时文件的内容所在位置，供其他线程用 openSpilledSharedStrings 只读打开；仍在内存里时返回 null。
  //   文件仍归本实例所有：其他线程全部关闭之后才能关闭本实例（Windows 上打开着的文件删不干净）。
  describeSpill() {
    this._assertOpen();
    if (this.mode !== 'disk') return null;
    this._flushDisk();
    return Object.freeze({ binPath: this.binPath, idxPath: this.idxPath, binBytes: this.binOffset, count: this.count });
  }

  _charge(value) {
    return Math.max(Buffer.byteLength(value, 'utf8'), value.length * 2) + 64;
  }

  _forget(index) {
    if (!this.cache.has(index)) return;
    if (this.cacheMaxBytes !== undefined) this.cacheBytes -= this._charge(this.cache.get(index));
    this.cache.delete(index);
  }

  _remember(index, value) {
    this._forget(index);
    const chargedBytes = this.cacheMaxBytes === undefined ? 0 : this._charge(value);
    if (this.cacheMaxBytes !== undefined && chargedBytes > this.cacheMaxBytes) return;
    this.cache.set(index, value);
    this.cacheBytes += chargedBytes;
    while (this.cache.size > this.lruMaxEntries || (this.cacheMaxBytes !== undefined && this.cacheBytes > this.cacheMaxBytes)) {
      this._forget(this._oldestCachedIndex());
    }
    this.peakCacheBytes = Math.max(this.peakCacheBytes, this.cacheBytes);
  }

  // Map 按插入顺序迭代、命中时删除再插入，所以最先迭代到的存活条目就是最久未使用的一条。
  //   每次新建迭代器都要从表头跳过已删除的空位，缓存条目多时淘汰一次的开销与条目数成正比；
  //   常驻迭代器只向前走：它走过的条目都已被淘汰或删除，下一条存活条目仍是最久未使用的那条。
  //   迭代器不前进时会让引擎保留它所在的旧表：连续命中（每次删除再插入）期间旧表越积越多，
  //   所以命中次数超过缓存条数仍未发生淘汰时由 get 丢弃迭代器，下次淘汰再从表头新建。
  _oldestCachedIndex() {
    this.hitsSinceEviction = 0;
    let next = this.evictionOrder ? this.evictionOrder.next() : null;
    if (!next || next.done) {
      this.evictionOrder = this.cache.keys();
      next = this.evictionOrder.next();
    }
    return next.value;
  }

  // 随机读缓存：共享字符串按首次出现的顺序存放，逐行读表时新值总是顺序出现（走预读窗口），回头取的才是会再用到的旧值。
  //   所以只缓存随机读到的值；预读窗口里的值不进缓存，不会把旧值挤掉。
  //   新值进当前代，当前代满一半预算就整代变成上一代、原上一代整体丢弃；上一代里命中的搬回当前代。
  //   命中不重排、淘汰不逐条进行，条目数多时开销也不随之增长。
  _rememberDirect(index, value) {
    const chargedBytes = this._charge(value);
    const generationBytes = Math.floor(this.directReadCacheBytes / 2);
    if (chargedBytes > generationBytes) return;
    if (this.recentDirectBytes + chargedBytes > generationBytes) {
      this.olderDirect = this.recentDirect;
      this.olderDirectBytes = this.recentDirectBytes;
      this.recentDirect = new Map();
      this.recentDirectBytes = 0;
    }
    this.recentDirect.set(index, value);
    this.recentDirectBytes += chargedBytes;
    this.peakCacheBytes = Math.max(this.peakCacheBytes, this.recentDirectBytes + this.olderDirectBytes);
  }

  _recallDirect(index) {
    const recent = this.recentDirect.get(index);
    if (recent !== undefined) return recent;
    const older = this.olderDirect.get(index);
    if (older !== undefined) this._rememberDirect(index, older);
    return older;
  }

  _writeExact(fd, buffer, position, label) {
    let offset = 0;
    while (offset < buffer.length) {
      const bytesWritten = fs.writeSync(
        fd,
        buffer,
        offset,
        buffer.length - offset,
        position + offset
      );
      if (bytesWritten <= 0) {
        throw new PositionSharedStringsError(`${label} 写入不完整`);
      }
      offset += bytesWritten;
    }
  }

  _readExact(fd, buffer, position, label) {
    let offset = 0;
    while (offset < buffer.length) {
      this.diskReads += 1;
      const bytesRead = fs.readSync(
        fd,
        buffer,
        offset,
        buffer.length - offset,
        position + offset
      );
      if (bytesRead <= 0) {
        throw new PositionSharedStringsError(`${label} 已截断`);
      }
      offset += bytesRead;
    }
  }

  // 读不满或读盘抛错时返回 false，由调用方退回逐条路径：只有被请求的那一条自己读不出来才报错，
  //   预读范围内其他记录的读盘故障不影响当前这一条。
  _readFully(fd, buffer, length, position) {
    try {
      let offset = 0;
      while (offset < length) {
        this.diskReads += 1;
        const bytesRead = fs.readSync(fd, buffer, offset, length - offset, position + offset);
        if (bytesRead <= 0) return false;
        offset += bytesRead;
      }
      return true;
    } catch (_error) {
      return false;
    }
  }

  _decodePayload(payload) {
    try {
      const value = this.decoder.decode(payload);
      assertExcelCellTextLength(value);
      return value;
    } catch (error) {
      throw new PositionSharedStringsError(
        'sst.bin 包含无效 UTF-8 或超长文本',
        [error && error.message ? error.message : String(error)]
      );
    }
  }

  // 从 index 起预读一段连续记录。记录必须首尾相接且整段落在窗口缓冲内；
  //   第一条就不满足时返回 false（文件异常由逐条路径报错）。
  _fillWindow(index) {
    if (!this.windowIdx) {
      this.windowIdx = Buffer.allocUnsafe(SPILL_IDX_BUFFER_RECORDS * INDEX_RECORD_BYTES);
      this.windowBin = Buffer.allocUnsafe(SPILL_BIN_BUFFER_BYTES);
    }
    this.windowCount = 0;
    this.windowServed = 0;
    const wanted = Math.min(this.readAheadRecords, this.count - index);
    if (!this._readFully(this.idxFd, this.windowIdx, wanted * INDEX_RECORD_BYTES, index * INDEX_RECORD_BYTES)) {
      return false;
    }
    const firstOffset = indexedOffset(this.windowIdx, 0);
    if (firstOffset < LENGTH_PREFIX_BYTES) return false;
    const binStart = firstOffset - LENGTH_PREFIX_BYTES;
    let end = binStart;
    let records = 0;
    while (records < wanted) {
      const at = records * INDEX_RECORD_BYTES;
      const length = this.windowIdx.readUInt32LE(at + 8);
      if (indexedOffset(this.windowIdx, at) !== end + LENGTH_PREFIX_BYTES || length > MAX_SST_PAYLOAD_BYTES) break;
      const next = end + LENGTH_PREFIX_BYTES + length;
      // 被请求的第一条总是读入；其后的记录受本次预读字节上限约束，避免两条相邻访问就读入大段无关内容。
      if (next - binStart > this.windowBin.length || (records > 0 && next - binStart > this.readAheadBytes)) break;
      end = next;
      records += 1;
    }
    if (records === 0 || !this._readFully(this.binFd, this.windowBin, end - binStart, binStart)) return false;
    this.windowFirst = index;
    this.windowCount = records;
    this.windowBinStart = binStart;
    return true;
  }

  _readWindowed(index) {
    this.windowServed += 1;
    this.directReadsSinceWindow = 0;
    const at = (index - this.windowFirst) * INDEX_RECORD_BYTES;
    const length = this.windowIdx.readUInt32LE(at + 8);
    const start = indexedOffset(this.windowIdx, at) - this.windowBinStart;
    if (this.windowBin.readUInt32LE(start - LENGTH_PREFIX_BYTES) !== length) return this._readRecord(index);
    return this._decodePayload(this.windowBin.subarray(start, start + length));
  }

  // 本次未命中该不该预读：'continue' 为紧接上一窗口、扩大预读；'start' 为刚出现向前读的迹象、从最小段开始；null 为只读这一条。
  //   预读与只读一条同样是两次读盘，因此判断失误只会多读几 KB，不会增加读盘次数。
  _readAheadMode(index) {
    const pastWindow = this.windowCount > 0 ? index - this.windowFirst - this.windowCount : -1;
    const pastDirect = index - this.lastDirectIndex;
    if (this.directReadCacheBytes !== undefined) {
      if (pastWindow >= 0 && pastWindow <= FORWARD_GAP_RECORDS) {
        return this.windowServed * FORWARD_GAP_RECORDS >= this.windowCount ? 'continue' : 'start';
      }
      // 回头取旧值时，两条旧值恰好挨得近不算向前读：否则会丢掉正在使用的窗口。
      const replaceable = this.windowCount === 0 || pastWindow > 0 ||
        this.directReadsSinceWindow >= STALE_WINDOW_DIRECT_READS;
      return replaceable && pastDirect > 0 && pastDirect <= FORWARD_GAP_RECORDS ? 'start' : null;
    }
    // 缺省模式只认严格相邻：紧接窗口末尾、且上一窗口至少一半的记录确实被取用过，才算顺序读取；
    //   只是恰好落在窗口末尾的跳读按随机读取处理。
    if (pastWindow === 0 && this.windowServed * 2 >= this.windowCount) return 'continue';
    return pastDirect === 1 ? 'start' : null;
  }

  // 只读这一条：索引一次，长度前缀与内容合并一次。任何异常迹象都退回逐条路径。
  _readDirect(index) {
    if (!this.directIdx) this.directIdx = Buffer.allocUnsafe(INDEX_RECORD_BYTES);
    if (!this._readFully(this.idxFd, this.directIdx, INDEX_RECORD_BYTES, index * INDEX_RECORD_BYTES)) {
      return this._readRecord(index);
    }
    const offset = indexedOffset(this.directIdx, 0);
    const length = this.directIdx.readUInt32LE(8);
    if (offset < LENGTH_PREFIX_BYTES || length > MAX_SST_PAYLOAD_BYTES) return this._readRecord(index);
    const record = Buffer.allocUnsafe(LENGTH_PREFIX_BYTES + length);
    if (!this._readFully(this.binFd, record, record.length, offset - LENGTH_PREFIX_BYTES) ||
        record.readUInt32LE(0) !== length) {
      return this._readRecord(index);
    }
    return this._decodePayload(record.subarray(LENGTH_PREFIX_BYTES));
  }

  get(index) {
    this._assertOpen();
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.count) return undefined;
    if (this.mode === 'memory') return this.values[index];
    const directCache = this.directReadCacheBytes !== undefined;
    if (directCache && index >= this.windowFirst && index < this.windowFirst + this.windowCount) {
      // 窗口里的值从不进随机读缓存，先看窗口可省去两次注定落空的查找。
      this.cacheMisses += 1;
      return this._readWindowed(index);
    }
    const cached = directCache ? this._recallDirect(index) : this.cache.get(index);
    if (cached !== undefined && directCache) {
      this.cacheHits += 1;
      return cached;
    }
    if (cached !== undefined) {
      // 命中只调整最近使用顺序：缓存内容与计费字节数不变，无需重新计费或淘汰。
      this.cacheHits += 1;
      this.cache.delete(index);
      this.cache.set(index, cached);
      if (this.evictionOrder !== null) {
        this.hitsSinceEviction += 1;
        if (this.hitsSinceEviction > this.cache.size) this.evictionOrder = null;
      }
      return cached;
    }
    this.cacheMisses += 1;
    if (this.binWriteLength > 0 || this.idxWriteLength > 0) this._flushDisk();

    let value;
    const inWindow = index - this.windowFirst;
    if (inWindow >= 0 && inWindow < this.windowCount) {
      value = this._readWindowed(index);
    } else {
      // 只有顺序访问才预读：刚开始时从最小段（16 条且 4 KiB）读起，紧接上一窗口时把条数与字节上限各加倍。
      const readAhead = this._readAheadMode(index);
      let filled = false;
      if (readAhead) {
        this.readAheadRecords = readAhead === 'continue'
          ? Math.min(SPILL_IDX_BUFFER_RECORDS, this.readAheadRecords * 2) : READ_AHEAD_MIN_RECORDS;
        this.readAheadBytes = readAhead === 'continue'
          ? Math.min(SPILL_BIN_BUFFER_BYTES, this.readAheadBytes * 2) : READ_AHEAD_MIN_BYTES;
        filled = this._fillWindow(index);
      }
      if (filled) {
        value = this._readWindowed(index);
      } else {
        value = this._readDirect(index);
        this.lastDirectIndex = index;
        this.directReadsSinceWindow += 1;
        if (directCache) this._rememberDirect(index, value);
      }
    }
    if (!directCache) this._remember(index, value);
    return value;
  }

  // 逐条路径：三次读取、逐项校验。落盘文件异常时由这里报出与改动前相同的错误。
  _readRecord(index) {
    const record = Buffer.allocUnsafe(INDEX_RECORD_BYTES);
    this._readExact(this.idxFd, record, index * INDEX_RECORD_BYTES, 'sst.idx');
    const offsetBig = record.readBigUInt64LE(0);
    const length = record.readUInt32LE(8);
    if (offsetBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PositionSharedStringsError('sst.idx offset 超出安全范围');
    }
    const offset = Number(offsetBig);
    if (offset < LENGTH_PREFIX_BYTES) {
      throw new PositionSharedStringsError('sst.idx offset 非法');
    }
    const prefix = Buffer.allocUnsafe(LENGTH_PREFIX_BYTES);
    this._readExact(this.binFd, prefix, offset - LENGTH_PREFIX_BYTES, 'sst.bin length prefix');
    if (prefix.readUInt32LE(0) !== length) {
      throw new PositionSharedStringsError('sst.bin 与 sst.idx 长度不一致');
    }
    if (length > MAX_SST_PAYLOAD_BYTES) {
      throw new PositionSharedStringsError('sst.idx 文本长度超出 Excel 单元格上限');
    }
    const payload = Buffer.allocUnsafe(length);
    if (length > 0) this._readExact(this.binFd, payload, offset, 'sst.bin payload');
    return this._decodePayload(payload);
  }

  async close() {
    if (this.closeError) throw this.closeError;
    if (this.closed) return;
    this.closed = true;
    const errors = [];
    // 落盘文件随后即被删除时不必写出缓冲；显式保留时必须写出，写不出要报错而不是留下不完整的文件。
    let flushError = null;
    if (this.preserveOnClose && this.mode === 'disk') {
      try { this._flushDisk(); } catch (error) { flushError = error; }
    }
    this.binWrite = null;
    this.idxWrite = null;
    this.binWriteLength = 0;
    this.idxWriteLength = 0;
    this.windowIdx = null;
    this.windowBin = null;
    this.windowCount = 0;
    this.directIdx = null;
    if (this.binFd !== null) {
      try { fs.closeSync(this.binFd); } catch (error) { errors.push(error); }
      this.binFd = null;
    }
    if (this.idxFd !== null) {
      try { fs.closeSync(this.idxFd); } catch (error) { errors.push(error); }
      this.idxFd = null;
    }
    this.values.length = 0;
    this.cache.clear();
    this.recentDirect.clear();
    this.olderDirect.clear();
    this.recentDirectBytes = 0;
    this.olderDirectBytes = 0;
    this.evictionOrder = null;
    this.cacheBytes = 0;
    this.estimatedMemoryBytes = 0;
    if (flushError) errors.unshift(flushError);
    if (errors.length && (this.strictClose || flushError)) {
      this.closeError = this.strictClose
        ? new AggregateError(errors, 'SST 文件关闭未确认，保留临时文件') : flushError;
      throw this.closeError;
    }
    if (this.tempRootIdentity && !this.preserveOnClose) {
      try {
        const sameIdentity = (actual, owned) => actual.dev === owned.dev && actual.ino === owned.ino;
        const root = await fs.promises.lstat(this.tempRoot, { bigint: true });
        if (!root.isDirectory() || !sameIdentity(root, this.tempRootIdentity)) {
          throw new PositionSharedStringsError('SST 临时目录身份已变化，停止清理');
        }
        for (const file of this.ownedSpillFiles) {
          const actual = await fs.promises.lstat(file.path, { bigint: true });
          if (!actual.isFile() || !sameIdentity(actual, file.identity)) {
            throw new PositionSharedStringsError('SST 临时文件身份已变化，停止清理');
          }
          await fs.promises.unlink(file.path);
        }
        // 不递归删除；出现非本实例创建的文件时保留目录并报错。
        await fs.promises.rmdir(this.tempRoot);
      } catch (error) {
        this.closeError = error;
        throw error;
      }
    }
  }
}

// 以只读方式打开另一个实例已写完的临时文件（describeSpill 的返回值），各自有独立的文件句柄、预读窗口与缓存。
//   关闭时只关句柄，不删除文件。
function openSpilledSharedStrings({ binPath, idxPath, binBytes, count }, options = {}) {
  const provider = new AdaptiveSharedStringsProvider({
    lruMaxEntries: options.lruMaxEntries,
    cacheMaxBytes: options.cacheMaxBytes,
    directReadCacheBytes: options.directReadCacheBytes,
    strictClose: options.strictClose,
    keepLeadingBom: options.keepLeadingBom
  });
  provider.readOnly = true;
  provider.mode = 'disk';
  provider.count = count;
  provider.binOffset = binBytes;
  try {
    provider.binFd = fs.openSync(binPath, 'r');
    provider.idxFd = fs.openSync(idxPath, 'r');
    if (fs.fstatSync(provider.binFd).size !== binBytes || fs.fstatSync(provider.idxFd).size !== count * INDEX_RECORD_BYTES) {
      throw new PositionSharedStringsError('shared strings 临时文件不完整');
    }
    return provider;
  } catch (error) {
    for (const fd of [provider.binFd, provider.idxFd]) {
      if (fd === null) continue;
      try { fs.closeSync(fd); } catch (_error) { /* 保留原错误 */ }
    }
    throw error;
  }
}

async function loadSharedStringsProvider(zip, entry, options = {}) {
  if (!entry) return new MemorySharedStringsProvider();
  const provider = new AdaptiveSharedStringsProvider(options);
  const cancelToken = options.cancelToken && typeof options.cancelToken === 'object'
    ? options.cancelToken
    : null;

  try {
    await loadToolboxSharedStrings(zip, entry, options.sourceFile || '', {
      skipDeclaredSizeLimit: true,
      cancelToken,
      ...(options.rejectUppercaseXstringEscape === true ? { rejectUppercaseXstringEscape: true } : {}),
      onValue(value) {
        provider.append(value);
      },
      // 载入结束即写出剩余缓冲：写盘失败仍在打开阶段报出并由下面的失败路径清理，不留到调用方首次读取时；
      //   放在载入函数内部，使它与缓冲写满时的写盘失败得到同样的错误映射。
      onComplete() {
        if (provider.mode === 'disk') provider._flushDisk();
      }
    });
    return provider;
  } catch (error) {
    // 载入已失败，落盘内容本就不完整：收尾时不再写出剩余缓冲，免得同一故障再报一次、盖住已映射的载入错误。
    provider._discardPendingWrites();
    try { await provider.close(); }
    catch (closeError) {
      if (options.strictClose === true) throw new AggregateError([error, closeError], 'SST 读取失败且关闭未确认', { cause: error });
      throw closeError;
    }
    throw error;
  }
}

module.exports = {
  INDEX_RECORD_BYTES,
  LENGTH_PREFIX_BYTES,
  PositionSharedStringsError,
  MemorySharedStringsProvider,
  AdaptiveSharedStringsProvider,
  loadSharedStringsProvider,
  openSpilledSharedStrings
};
