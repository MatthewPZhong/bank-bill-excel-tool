'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { FileValidationError } = require('../file-service/common');
const { parseCsvText, readRows, readCsvRowsWithinBudget } = require('../file-service/readers');
const { createCsvRowParser, lastAsciiBoundary } = require('../file-service/csv-row-parser');
const {
  createToolboxCell,
  createToolboxRow,
  createToolboxSheetMeta
} = require('../xlsx/model');
const { SourceStyleRegistry } = require('../xlsx/style-registry');

const CSV_SHEET_NAME = 'CSV';
const FILE_READ_MESSAGE = '文件为空或不可读，请重新导入';
const FILE_CHANGED_MESSAGE = '文件在读取过程中发生变化，请重新选择文件后重试';

// 普通档的 CSV 分块读取、增量解析：内存占用与文件大小无关，只与块长和单行大小有关。
//   每块在最后一个 ASCII 字节之后切开再解码，结果与整文件一次 toString('utf-8') 相同（见 csv-row-parser.js）。
//   低内存档（csvMaxSourceBytes）仍走有界整文件读取，不受此开关影响。
const CSV_STREAM_CHUNK_BYTES = 1024 * 1024;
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
//   不先取大小再另行打开读取——取大小之后文件变大，也不会读过上限。
//   - 纯文本：直接用读到的字节解析，结果与 readLegacyCsvRowsAllowEmpty 相同（同一个 parseCsvText；没有有效行时为空表）。
//   - 内容是 Excel 容器（readers.js 把它交给读取库按路径另行读取）：沿用旧读取，读完核对文件在此期间没有变化。
//   - 打不开、不是普通文件：交回旧读取按原样报告。
function readMaterializedCsvRowsWithinBudget(filePath, budget) {
  if (!budget || !Number.isSafeInteger(budget.maxBytes) || budget.maxBytes < 1) throw new TypeError('CSV 整读上限无效');
  const overBudget = () => new FileValidationError(budget.code, budget.message);
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (_error) {
    return readLegacyCsvRowsAllowEmpty(filePath);
  }
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) return readLegacyCsvRowsAllowEmpty(filePath);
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
    const raw = buffer.subarray(0, size);
    if (path.extname(filePath).toLowerCase() !== '.csv' || hasExcelContainerMagic(raw)) {
      const rows = readLegacyCsvRowsAllowEmpty(filePath);
      const after = fs.fstatSync(fd);
      let current = null;
      try { current = fs.statSync(filePath); } catch (_error) { /* 路径已不可用：按变化处理 */ }
      const unchanged = current && [after, current].every((stat) => (
        stat.size === before.size && stat.mtimeMs === before.mtimeMs && stat.ino === before.ino && stat.dev === before.dev
      ));
      if (!unchanged) throw new FileValidationError('FILE_READ', FILE_CHANGED_MESSAGE);
      return rows;
    }
    const body = size >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF ? raw.subarray(3) : raw;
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
function probeStreamableCsv(filePath) {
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
  } catch (_error) {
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
  constructor({ filePath, rows, sourceRegistry, maxRowBytes, streamRecordBudgetBytes, chunkBytes = CSV_STREAM_CHUNK_BYTES }) {
    this.filePath = filePath;
    this.sourceFile = path.basename(filePath);
    this.format = 'csv';
    this.rows = rows;
    this.streaming = rows === null;
    this.chunkBytes = chunkBytes;
    this.maxRowBytes = maxRowBytes;
    // 分块读取时单条记录的读取预算（调用方传了 maxRowBytes 才有，如按行拆分）；undefined 表示不限制。
    this.streamRecordBudgetBytes = streamRecordBudgetBytes;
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
      const emitLegacyRow = (sourceRow) => {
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
          sourceSheet: sheet.name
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
      // 单条记录的读取预算：记录还在累积时就拒绝，不等整条读完（未闭合的引号、没有换行的超长内容会让
      //   一条记录吞掉文件的剩余部分）。按字符计的记录上限与按字节计的缓冲上限口径一致：
      //   UTF-8 每个 UTF-16 码元至多 3 字节，缓冲超过 3 倍预算时字符数必然超过预算。
      const recordBudget = this.streamRecordBudgetBytes;
      const rejectRecord = () => {
        throw Object.assign(new FileValidationError('EXECUTION_ROW_MEMORY_LIMIT',
          '当前 CSV 单行内容超过本次读取预算，请检查文件中是否有未闭合的引号或缺失的换行后重试'), {
          detailLines: [`单行读取预算约 ${Math.max(1, Math.round(recordBudget / (1024 * 1024)))} MiB。`]
        });
      };
      const parser = createCsvRowParser({ onRow: emitRow,
        ...(recordBudget !== undefined ? { maxRecordChars: recordBudget, onRecordTooLong: rejectRecord } : {}) });
      let buffer = Buffer.allocUnsafe(this.chunkBytes);
      let filled = 0;
      // 缓冲开头已确认不含 ASCII 字节的长度：切开后留下的余量必然不含 ASCII，找边界时不再重复扫描。
      let asciiFree = 0;
      let position = 0;
      let remaining = opened.size;
      let atStart = true;
      while (remaining > 0) {
        // 整个缓冲区里没有任何 ASCII 字节（没有逗号、换行）时扩容后继续读，直到出现可以切开的位置。
        //   有单条记录预算时先核对：还没切开的内容已经超过预算就不再扩容。
        if (recordBudget !== undefined && filled > recordBudget * 3) rejectRecord();
        if (filled === buffer.length) {
          const grown = Buffer.allocUnsafe(buffer.length * 2);
          buffer.copy(grown, 0, 0, filled);
          buffer = grown;
        } else if (buffer.length > this.chunkBytes && filled < this.chunkBytes) {
          // 超长的无 ASCII 字段已经交出去：缩回标准大小，不让扩容后的缓冲一直留着。
          const shrunk = Buffer.allocUnsafe(this.chunkBytes);
          buffer.copy(shrunk, 0, 0, filled);
          buffer = shrunk;
        }
        let read;
        try {
          // 每次最多读一块：缓冲扩容过也不放大后续批次（批边界钩子按批检查写出水位）。
          read = fs.readSync(fd, buffer, filled, Math.min(this.chunkBytes, buffer.length - filled, remaining), position);
        } catch (error) {
          throw readFailure(error);
        }
        if (read === 0) break;
        position += read;
        remaining -= read;
        filled += read;
        let from = 0;
        if (atStart) {
          // 文件开头的 UTF-8 BOM 只去一次；不足 3 字节时等读够再判断。
          if (filled < 3 && remaining > 0) continue;
          if (filled >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) from = 3;
          atStart = false;
        }
        const cut = remaining === 0 ? filled : lastAsciiBoundary(buffer, filled, Math.max(asciiFree, from));
        if (cut > from) {
          parser.push(buffer.toString('utf8', from, cut));
          buffer.copyWithin(0, cut, filled);
          filled -= cut;
        } else if (from > 0) {
          buffer.copyWithin(0, from, filled);
          filled -= from;
        }
        asciiFree = filled;
        assertNotCancelled(options.cancelToken);
        // 每块之后让出事件循环：取消消息、内存监控的定时器与写出端的落盘才有机会执行。
        // eslint-disable-next-line no-await-in-loop
        await yieldToEventLoop();
        // 调用方的批边界钩子：返回 Promise 时等它完成再读下一块。
        // eslint-disable-next-line no-await-in-loop
        if (typeof options.afterBatch === 'function') await options.afterBatch();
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
      if (filled > 0) parser.push(buffer.toString('utf8', 0, filled));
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
function willStreamToolboxCsv(filePath) {
  const absolutePath = path.resolve(filePath);
  return csvStreamingEnabled && path.extname(absolutePath).toLowerCase() === '.csv' &&
    probeStreamableCsv(absolutePath) !== null;
}

async function openToolboxCsvPass(filePath, options = {}) {
  const absolutePath = path.resolve(filePath);
  assertNotCancelled(options.cancelToken);
  // 普通档且扩展名确为 .csv、内容不是 Excel 容器时分块读取；其余情形（低内存档、开关关闭、空文件、
  //   打不开、伪装成 csv 的 Excel 文件）沿用整文件读取，结果与报错同旧版。
  const streamable = options.csvMaxSourceBytes === undefined && willStreamToolboxCsv(absolutePath);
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
    ...(streamable && Number.isSafeInteger(options.maxRowBytes) && options.maxRowBytes > 0
      ? { streamRecordBudgetBytes: options.maxRowBytes } : {}),
    ...(Number.isSafeInteger(options.csvStreamChunkBytes) && options.csvStreamChunkBytes > 0
      ? { chunkBytes: options.csvStreamChunkBytes } : {})
  });
}

module.exports = {
  CSV_SHEET_NAME,
  CSV_STREAM_CHUNK_BYTES,
  setToolboxCsvStreamingEnabled,
  willStreamToolboxCsv,
  ToolboxCsvCancelledError,
  ToolboxCsvPass,
  hasExcelContainerMagic,
  openToolboxCsvPass,
  readLegacyCsvRowsAllowEmpty
};
