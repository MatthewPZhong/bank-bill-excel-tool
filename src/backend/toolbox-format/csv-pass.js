'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { FileValidationError } = require('../file-service/common');
const { parseCsvText, readRows, readCsvRowsWithinBudget } = require('../file-service/readers');
const { createCsvQuoteError, createCsvRowParser } = require('../file-service/csv-row-parser');
const {
  createToolboxCell,
  createToolboxRow,
  createToolboxSheetMeta
} = require('../xlsx/model');
const { SourceStyleRegistry } = require('../xlsx/style-registry');

const CSV_SHEET_NAME = 'CSV';
const FILE_READ_MESSAGE = '文件为空或不可读，请重新导入';
const FILE_CHANGED_MESSAGE = '文件在读取过程中发生变化，请重新选择文件后重试';
const FILE_MISMATCH_MESSAGE = '文件内容与扩展名不一致或文件已损坏，请重新导入';

// 普通档的 CSV 分块读取、增量解析：内存占用与文件大小无关，只与块长和单行大小有关。
//   每块交给流式 UTF-8 解码器（TextDecoder，stream 模式）：块尾不完整的字节序列（至多 3 字节）由解码器留到下一块，
//   结果与整文件一次 toString('utf-8') 逐字符相同（含无法解码的字节被替换成 U+FFFD 的位置与个数）。
//   读取缓冲固定为一块，不随字段长度增长。低内存档（csvMaxSourceBytes）仍走有界整文件读取，不受此开关影响。
const CSV_STREAM_CHUNK_BYTES = 1024 * 1024;
// 调用方没有给单行读取预算（拆分导出、合并）时的默认上限，按记录原文的字符数计。没有上限时，一段没有换行的
//   超长内容或未闭合的引号会让一条记录吞掉文件的剩余部分。16 Mi 字符高于任何写得出去的行：开启反压的写出器
//   单行文本上限是 4 Mi 字符，原文里的引号转义至多使它翻倍。
const CSV_STREAM_DEFAULT_RECORD_CHARS = 16 * 1024 * 1024;
// 有批边界钩子时，一块解码出的文本按这个长度分段喂给解析器，段间调用钩子：短行密集的文件一块（1 MiB）
//   就能解析出几十万行，写出时每行展开成几十字节的 XML，整块交付后才检查会让未写出量越过高水位好几倍。
const CSV_AFTER_BATCH_SLICE_CHARS = 16 * 1024;
let csvStreamingEnabled = true;

// 代码级回退与测试用开关（生产代码不调用）：关闭后普通档回到整文件读取（与 v3.2.25 及更早版本相同）。
//   只影响之后新打开的 pass；模块级状态每个线程各一份，回退时要在实际读取的线程（worker）里关闭。
//   关闭后按行拆分对 CSV 恢复 64 MiB 上限（assertSourceBudget 经 willStreamToolboxCsv 判定）。
function setToolboxCsvStreamingEnabled(enabled) {
  csvStreamingEnabled = enabled !== false;
}

class ToolboxCsvCancelledError extends Error {
  constructor(message = '工具箱 CSV 读取已取消') {
    super(message);
    this.name = 'ToolboxCsvCancelledError';
    this.code = 'TOOLBOX_CSV_CANCELLED';
  }
}

function hasExcelContainerMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  return (
    buffer[0] === 0xD0 &&
    buffer[1] === 0xCF &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xE0
  ) || (
    buffer[0] === 0x50 &&
    buffer[1] === 0x4B &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  );
}

function readLegacyCsvRowsAllowEmpty(filePath) {
  try {
    return readRows(filePath);
  } catch (error) {
    const isLegacyEmptyError = error instanceof FileValidationError &&
      error.code === 'FILE_READ' &&
      error.message === FILE_READ_MESSAGE;
    if (!isLegacyEmptyError) throw error;

    let raw;
    try {
      raw = fs.readFileSync(filePath);
    } catch (_readError) {
      // 文件缺失、目录或权限错误继续保持 readers.js 的既有对外错误。
      throw error;
    }
    if (hasExcelContainerMagic(raw)) {
      // 伪装扩展名由上层 magic 路由处理；损坏容器不能被误报成空 CSV。
      throw error;
    }

    // 既有 CSV parser 对可读纯文本没有格式拒绝分支；此处唯一差异是允许无有意义行的表进入统一策略层。
    return [];
  }
}

// 普通档整读且带大小上限（按行拆分传入 csvMaterializedBudget）：从同一个句柄限额读取，多读一个字节判定超限。
//   不先取大小再另行打开读取——取大小之后文件变大，也不会读过上限。带上限的读取不回退到按路径的旧读取
//   （那条路没有上限）：
//   - 纯文本：直接用读到的字节解析，结果与 readLegacyCsvRowsAllowEmpty 相同（同一个 parseCsvText；没有有效行时为空表）。
//   - 打不开、不是普通文件：报读取失败（与旧读取对这类路径的报错相同）。
//   - 文件头是 Excel 容器的魔数：旧读取会把它交给读取库按路径另行读取，这里不这么做，按内容与扩展名不一致拒绝。
//     真正的 Excel 文件在进入这里之前已按魔数路由到 XLS / XLSX 读取，走到这里的只有文件头残缺或中途被替换的文件。
function readMaterializedCsvRowsWithinBudget(filePath, budget) {
  if (!budget || !Number.isSafeInteger(budget.maxBytes) || budget.maxBytes < 1) throw new TypeError('CSV 整读上限无效');
  const overBudget = () => new FileValidationError(budget.code, budget.message);
  const unreadable = (cause) => Object.assign(new FileValidationError('FILE_READ', FILE_READ_MESSAGE), { cause });
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (error) {
    throw unreadable(error);
  }
  try {
    let raw;
    try {
      const before = fs.fstatSync(fd);
      if (!before.isFile()) throw unreadable();
      if (before.size > budget.maxBytes) throw overBudget();
      let buffer = Buffer.allocUnsafe(Math.min(budget.maxBytes, before.size) + 1);
      let size = 0;
      for (;;) {
        const read = fs.readSync(fd, buffer, size, buffer.length - size, size);
        if (read === 0) break;
        size += read;
        if (size > budget.maxBytes) throw overBudget();
        if (size === buffer.length) {
          const grown = Buffer.allocUnsafe(Math.min(budget.maxBytes + 1, buffer.length * 2));
          buffer.copy(grown, 0, 0, size);
          buffer = grown;
        }
      }
      raw = buffer.subarray(0, size);
    } catch (error) {
      if (error instanceof FileValidationError) throw error;
      throw unreadable(error);
    }
    if (path.extname(filePath).toLowerCase() !== '.csv' || hasExcelContainerMagic(raw)) {
      throw new FileValidationError('FILE_READ', FILE_MISMATCH_MESSAGE);
    }
    const body = raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF ? raw.subarray(3) : raw;
    return parseCsvText(body.toString('utf-8'));
  } finally {
    fs.closeSync(fd);
  }
}

function assertNotCancelled(cancelToken) {
  if (cancelToken && cancelToken.cancelled) {
    throw new ToolboxCsvCancelledError();
  }
}

function assertSynchronousCallback(result, callbackName) {
  if (result && typeof result.then === 'function') {
    throw new TypeError(`ToolboxCsvPass 的 ${callbackName} 必须是同步回调`);
  }
}

// 打开时判断能否分块读取：返回 { bomBytes }，或 null（交回整文件读取，由它给出与旧版相同的结果或报错）。
//   null 的情形：打不开、不是普通文件、空文件（旧路径按空表处理）、内容其实是 Excel 容器（旧路径交给读取库）。
function probeStreamableCsv(filePath, { throwOnReadError = false } = {}) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return null;
    const head = Buffer.alloc(4);
    const read = fs.readSync(fd, head, 0, 4, 0);
    const magic = head.subarray(0, read);
    if (hasExcelContainerMagic(magic)) return null;
    return { bomBytes: read >= 3 && magic[0] === 0xEF && magic[1] === 0xBB && magic[2] === 0xBF ? 3 : 0 };
  } catch (error) {
    // 严格 UTF-8 模式不能退回整文件读取（那条路径按 UTF-8 宽松解码）：读不了就报读不了。
    if (throwOnReadError) throw Object.assign(new FileValidationError('FILE_READ', FILE_READ_MESSAGE), { cause: error });
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_closeError) { /* 打开阶段的探测，关闭失败不影响后续读取 */ }
    }
  }
}

function yieldToEventLoop() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

class ToolboxCsvPass {
  // rows 为数组：已整文件读入（低内存档、开关关闭或回退）；rows 为 null：扫描时分块读取。
  constructor({ filePath, rows, sourceRegistry, maxRowBytes, streamRecordBudgetBytes, chunkBytes = CSV_STREAM_CHUNK_BYTES, rejectInvalidUtf8 = false,
    rejectAmbiguousQuotes = false, onSourceBytes = null }) {
    this.filePath = filePath;
    this.sourceFile = path.basename(filePath);
    this.format = 'csv';
    this.rows = rows;
    this.streaming = rows === null;
    this.chunkBytes = chunkBytes;
    this.maxRowBytes = maxRowBytes;
    // 分块读取时单条记录的读取预算（调用方传了 maxRowBytes 才有，如按行拆分）；undefined 表示不限制。
    this.streamRecordBudgetBytes = streamRecordBudgetBytes;
    // 调用方要求时，分块读取遇到不是 UTF-8 的字节即报错；默认仍解码成替换字符（工具箱原有行为）。
    this.rejectInvalidUtf8 = rejectInvalidUtf8 === true;
    // 调用方要求时，会把后面的列或行并进一格的引号（没关闭、写在文字中间）即报错；默认仍宽松处理（工具箱原有行为）。
    this.rejectAmbiguousQuotes = rejectAmbiguousQuotes === true;
    // 分块读取时每读到一段原文就交给调用方看一眼（只在回调期间有效）：同一份文件要读几遍时，据此核对各遍读到的是不是同样的内容。
    this.onSourceBytes = onSourceBytes;
    this.sourceRegistry = sourceRegistry;
    this.sourceRegistryId = sourceRegistry.sourceRegistryId;
    this.closed = false;
    this.scanActive = false;
    this.sheets = Object.freeze([
      Object.freeze({
        name: CSV_SHEET_NAME,
        state: 'visible',
        sheetIndex: 0,
        type: 'worksheet'
      })
    ]);
  }

  getSourceRegistry(sourceRegistryId = this.sourceRegistryId) {
    return sourceRegistryId === this.sourceRegistryId ? this.sourceRegistry : null;
  }

  _resolveSheet(sheetOrIndex) {
    if (Number.isInteger(sheetOrIndex)) return this.sheets[sheetOrIndex] || null;
    if (sheetOrIndex && this.sheets.includes(sheetOrIndex)) return sheetOrIndex;
    if (sheetOrIndex && Number.isInteger(sheetOrIndex.sheetIndex)) {
      return this.sheets[sheetOrIndex.sheetIndex] || null;
    }
    return null;
  }

  async scanSheet(sheetOrIndex, options = {}) {
    if (this.closed) throw new Error('ToolboxCsvPass 已关闭');
    if (this.scanActive) throw new Error('同一 ToolboxCsvPass 不允许并发扫描多个 Sheet');
    const sheet = this._resolveSheet(sheetOrIndex);
    if (!sheet) throw new RangeError('未找到指定 CSV Sheet');
    assertNotCancelled(options.cancelToken);

    this.scanActive = true;
    try {
      const defaultStyleRef = this.sourceRegistry.compoundRef(
        this.sourceRegistry.defaultStyleRef
      );
      const sheetMeta = createToolboxSheetMeta({
        name: sheet.name,
        sheetIndex: sheet.sheetIndex,
        state: sheet.state,
        date1904: false,
        columns: [],
        sourceRegistryId: this.sourceRegistryId,
        sourceFile: this.filePath,
        themeColors: {}
      });
      if (typeof options.onSheetMeta === 'function') {
        const result = options.onSheetMeta(sheetMeta);
        assertSynchronousCallback(result, 'onSheetMeta');
      }
      assertNotCancelled(options.cancelToken);

      let explicitCellCount = 0;
      let maxColumnIndex = -1;
      let rowCount = 0;
      const emitLegacyRow = (sourceRow, quotedColumns = null) => {
        const rowOffset = rowCount;
        rowCount += 1;
        assertNotCancelled(options.cancelToken);
        const legacyRow = Array.isArray(sourceRow) ? sourceRow : [];
        if (this.maxRowBytes !== undefined) {
          // 在创建带样式的 cell 对象前计入结构及词法值，防止极宽单行击穿低档堆。
          const rowBytes = legacyRow.reduce((bytes, value) => bytes + 512 + String(value ?? '').length * 4, 64);
          if (rowBytes > this.maxRowBytes) throw new FileValidationError('EXECUTION_INPUT_PROFILE_UNSUITABLE',
            '当前 CSV 单行结构超出本次低内存读取容量，请在资源充足后重试');
        }
        const cells = legacyRow.map((value, columnIndex) => {
          const lexicalValue = value == null ? '' : String(value);
          explicitCellCount += 1;
          maxColumnIndex = Math.max(maxColumnIndex, columnIndex);
          return createToolboxCell({
            rawLexicalValue: lexicalValue,
            cachedValue: lexicalValue,
            cellType: 'text',
            decodedSemanticValue: lexicalValue,
            matchProjectionValue: lexicalValue,
            sourceStyleId: null,
            effectiveStyleRef: defaultStyleRef,
            isExplicitCell: true,
            sourceDateSystem: 1900,
            sourceFormat: 'General',
            sourceFile: this.filePath,
            sourceSheet: sheet.name,
            rowIndex: rowOffset + 1,
            columnIndex
          });
        });
        const row = createToolboxRow({
          cells,
          rowIndex: rowOffset + 1,
          height: null,
          hidden: false,
          outlineLevel: 0,
          sourceStyleId: null,
          effectiveStyleRef: defaultStyleRef,
          customFormat: false,
          sourceFile: this.filePath,
          sourceSheet: sheet.name,
          quotedColumns
        });
        if (typeof options.onRow === 'function') {
          const result = options.onRow(row, sheetMeta);
          assertSynchronousCallback(result, 'onRow');
        }
        assertNotCancelled(options.cancelToken);
      };

      if (this.streaming) {
        await this._streamRows(emitLegacyRow, options);
      } else {
        const afterBatch = typeof options.afterBatch === 'function' ? options.afterBatch : null;
        // 整文件读取的行没有按字节成批的依据：每行之后都调用钩子，不需要等待时钩子返回空值。
        for (let rowOffset = 0; rowOffset < this.rows.length; rowOffset += 1) {
          emitLegacyRow(this.rows[rowOffset]);
          if (afterBatch) {
            const waiting = afterBatch();
            // eslint-disable-next-line no-await-in-loop
            if (waiting) await waiting;
          }
        }
      }

      return {
        sheetMeta,
        rowCount,
        explicitCellCount,
        maxColumnIndex,
        cancelled: false
      };
    } finally {
      this.scanActive = false;
    }
  }

  // 分块读取并逐行回调。读取范围固定为打开时的文件长度；结束时长度或修改时间与打开时不同即报错，
  //   不把两个版本拼出来的内容当作结果。回调（含取消、调用方主动中止）抛出的错误原样向外传。
  async _streamRows(emitRow, options) {
    const readFailure = (cause) => Object.assign(new FileValidationError('FILE_READ', FILE_READ_MESSAGE), { cause });
    let fd;
    try {
      fd = fs.openSync(this.filePath, 'r');
    } catch (error) {
      throw readFailure(error);
    }
    try {
      let opened;
      try {
        opened = fs.fstatSync(fd);
      } catch (error) {
        throw readFailure(error);
      }
      // 单条记录的读取预算（字符数）：记录还在累积时就拒绝，不等整条读完（未闭合的引号、没有换行的超长内容
      //   会让一条记录吞掉文件的剩余部分）。调用方给了 maxRowBytes 用它，否则用默认上限。
      const recordBudget = this.streamRecordBudgetBytes;
      const rejectRecord = () => {
        throw Object.assign(new FileValidationError('EXECUTION_ROW_MEMORY_LIMIT',
          '当前 CSV 单行内容超过本次读取预算，请检查文件中是否有未闭合的引号或缺失的换行后重试'), {
          detailLines: [`单行读取预算约 ${Math.max(1, Math.round(recordBudget / (1024 * 1024)))} MiB。`]
        });
      };
      const parser = createCsvRowParser({ onRow: emitRow,
        ...(this.rejectAmbiguousQuotes ? { onQuoteError: (info) => { throw createCsvQuoteError(path.basename(this.filePath), info); } } : {}),
        ...(recordBudget !== undefined ? { maxRecordChars: recordBudget, onRecordTooLong: rejectRecord } : {}) });
      const afterBatch = typeof options.afterBatch === 'function' ? options.afterBatch : null;
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: this.rejectInvalidUtf8 });
      const decode = (chunk) => {
        try {
          return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
        } catch (error) {
          if (!this.rejectInvalidUtf8 || !(error instanceof TypeError)) throw error;
          throw Object.assign(new FileValidationError('CSV_ENCODING_NOT_UTF8',
            `文件「${path.basename(this.filePath)}」不是 UTF-8 编码，无法准确读取其中的文字`), {
            detailLines: ['请在 Excel 里另存为「CSV UTF-8（逗号分隔）」或 xlsx 后重新导入。']
          });
        }
      };
      // 把解码出的文本交给解析器。有批边界钩子时分小段交付，段间调用钩子，返回 Promise 时等它完成。
      //   text 是文件里从 from 到 position 的那一段；钩子得到的比例只算到已经交付的地方，小文件一次就全部读进来了，不能算作处理完。
      const feed = async (text, from) => {
        if (text.length === 0) return;
        if (!afterBatch) {
          parser.push(text);
          return;
        }
        let delivered = from; // 交付到文件的第几个字节：一块里可能前面全是数字、后面全是中文，不能按字符数折算
        for (let offset = 0; offset < text.length; offset += CSV_AFTER_BATCH_SLICE_CHARS) {
          const slice = text.slice(offset, offset + CSV_AFTER_BATCH_SLICE_CHARS);
          parser.push(slice);
          delivered = offset + slice.length < text.length ? Math.min(position, delivered + Buffer.byteLength(slice)) : position;
          const waiting = afterBatch(delivered / opened.size);
          // eslint-disable-next-line no-await-in-loop
          if (waiting) await waiting;
          assertNotCancelled(options.cancelToken);
        }
      };
      const buffer = Buffer.allocUnsafe(this.chunkBytes);
      // 文件开头不足 3 字节的内容先攒着，读够再判断 BOM。
      let head = null;
      let position = 0;
      let remaining = opened.size;
      let atStart = true;
      while (remaining > 0) {
        let read;
        try {
          read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), position);
        } catch (error) {
          throw readFailure(error);
        }
        if (read === 0) break;
        const from = position;
        position += read;
        remaining -= read;
        let chunk = buffer.subarray(0, read);
        if (this.onSourceBytes) this.onSourceBytes(chunk);
        if (atStart) {
          // 文件开头的 UTF-8 BOM 只去一次。
          head = head ? Buffer.concat([head, chunk]) : chunk;
          if (head.length < 3 && remaining > 0) {
            head = Buffer.from(head);
            continue;
          }
          chunk = head.length >= 3 && head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF ? head.subarray(3) : head;
          head = null;
          atStart = false;
        }
        // eslint-disable-next-line no-await-in-loop
        await feed(decode(chunk), from);
        assertNotCancelled(options.cancelToken);
        // 每块之后让出事件循环：取消消息、内存监控的定时器与写出端的落盘才有机会执行。
        // eslint-disable-next-line no-await-in-loop
        await yieldToEventLoop();
        assertNotCancelled(options.cancelToken);
      }
      let closing;
      try {
        closing = fs.fstatSync(fd);
      } catch (error) {
        throw readFailure(error);
      }
      if (remaining > 0 || closing.size !== opened.size || closing.mtimeMs !== opened.mtimeMs) {
        throw new FileValidationError('FILE_READ', FILE_CHANGED_MESSAGE);
      }
      // 文件末尾不完整的字节序列在这里解码成替换字符（与整段解码相同）；严格模式下报错。
      await feed(decode(), position);
      parser.end();
    } finally {
      try { fs.closeSync(fd); } catch (_closeError) { /* 只读句柄，关闭失败不覆盖扫描结果或原始错误 */ }
    }
  }

  async scanSheets(options = {}) {
    const includeSheet = typeof options.includeSheet === 'function'
      ? options.includeSheet
      : () => true;
    const summaries = [];
    for (const sheet of this.sheets) {
      assertNotCancelled(options.cancelToken);
      if (!includeSheet(sheet)) continue;
      // eslint-disable-next-line no-await-in-loop
      const summary = await this.scanSheet(sheet, {
        cancelToken: options.cancelToken,
        onSheetMeta: options.onSheetMeta
          ? (meta) => options.onSheetMeta(meta, sheet)
          : null,
        onRow: options.onRow
          ? (row, meta) => options.onRow(row, meta, sheet)
          : null
      });
      assertNotCancelled(options.cancelToken);
      summaries.push(summary);
    }
    return summaries;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.rows = null;
  }
}

// 普通档打开这个文件时是否分块读取（否则整文件读入）。openToolboxCsvPass 与按行拆分的读取预算
//   （toolbox-row-split/contracts.js 的 assertSourceBudget）共用这一个判定，两边不得各写一套。
function willStreamToolboxCsv(filePath, probeOptions) {
  const absolutePath = path.resolve(filePath);
  return csvStreamingEnabled && path.extname(absolutePath).toLowerCase() === '.csv' &&
    probeStreamableCsv(absolutePath, probeOptions) !== null;
}

async function openToolboxCsvPass(filePath, options = {}) {
  const absolutePath = path.resolve(filePath);
  assertNotCancelled(options.cancelToken);
  // 普通档且扩展名确为 .csv、内容不是 Excel 容器时分块读取；其余情形（低内存档、开关关闭、空文件、
  //   打不开、伪装成 csv 的 Excel 文件）沿用整文件读取，结果与报错同旧版。
  const streamable = options.csvMaxSourceBytes === undefined &&
    willStreamToolboxCsv(absolutePath, { throwOnReadError: options.csvRejectInvalidUtf8 === true });
  // 普通档没能分块读取、只能整份读入时的文件大小上限（按行拆分传入）：以这里实际选定的读取方式为准，
  //   不依赖调用方先前的探测结果（两次探测之间文件或读取结果可能不同）。
  //   上限作用于实际读取的字节数（见 readMaterializedCsvRowsWithinBudget）。
  const materializedBudget = options.csvMaterializedBudget;
  const rows = streamable ? null : (options.csvMaxSourceBytes === undefined
    ? (materializedBudget
      ? readMaterializedCsvRowsWithinBudget(absolutePath, materializedBudget)
      : readLegacyCsvRowsAllowEmpty(absolutePath))
    : readCsvRowsWithinBudget(absolutePath, options.csvMaxSourceBytes));
  assertNotCancelled(options.cancelToken);
  const sourceRegistryId = options.sourceRegistryId ||
    `csv-${crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex')}`;
  const sourceRegistry = new SourceStyleRegistry(sourceRegistryId);
  return new ToolboxCsvPass({
    filePath: absolutePath,
    rows,
    sourceRegistry,
    maxRowBytes: options.csvMaxSourceBytes === undefined ? undefined : options.maxRowBytes,
    ...(streamable ? { streamRecordBudgetBytes: Number.isSafeInteger(options.maxRowBytes) && options.maxRowBytes > 0
      ? options.maxRowBytes : CSV_STREAM_DEFAULT_RECORD_CHARS } : {}),
    ...(Number.isSafeInteger(options.csvStreamChunkBytes) && options.csvStreamChunkBytes > 0
      ? { chunkBytes: options.csvStreamChunkBytes } : {}),
    rejectInvalidUtf8: options.csvRejectInvalidUtf8 === true,
    rejectAmbiguousQuotes: options.csvRejectAmbiguousQuotes === true,
    ...(typeof options.csvOnSourceBytes === 'function' ? { onSourceBytes: options.csvOnSourceBytes } : {})
  });
}

module.exports = {
  CSV_FILE_CHANGED_MESSAGE: FILE_CHANGED_MESSAGE,
  CSV_SHEET_NAME,
  CSV_AFTER_BATCH_SLICE_CHARS,
  CSV_STREAM_CHUNK_BYTES,
  CSV_STREAM_DEFAULT_RECORD_CHARS,
  setToolboxCsvStreamingEnabled,
  willStreamToolboxCsv,
  ToolboxCsvCancelledError,
  ToolboxCsvPass,
  hasExcelContainerMagic,
  openToolboxCsvPass,
  readLegacyCsvRowsAllowEmpty
};
