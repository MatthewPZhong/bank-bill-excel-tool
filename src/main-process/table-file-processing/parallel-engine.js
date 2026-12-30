'use strict';

// 表格文件数据处理的多线程引擎（协调线程）。结果与单线程引擎（engine.js）相同，每个输出文件的内容逐字节一致。
//   输入切成块，分给几个处理线程（chunk-worker.js）解析、检查、分组；凡是取决于先后的事都在这里按块的先后做：
//   核对表头、累计行数与数透、给样式编号、定下每块在各输出文件里占哪几行。定好之后处理线程才生成并压缩行文字，这里按次序拼进文件。
//   全部写完后，各张工作表分给处理线程同时回读核对。
//   切不开的文件、处理线程意外退出、写出的内容核对不上：抛 ParallelFallbackError，由调用方清理后改用一个线程从头处理。

const fs = require('node:fs');
const path = require('node:path');
const { PassThrough, Readable } = require('node:stream');
const zlib = require('node:zlib');
const { willStreamToolboxCsv } = require('../../backend/toolbox-format/csv-pass');
const { openToolboxXlsxPass } = require('../../backend/toolbox-format/xlsx-pass');
const { CsvChunker } = require('../../backend/table-file-processing/csv-chunker');
const { mergePivotParts } = require('../../backend/table-file-processing/pivot');
const { TOOLBOX_PROJECTION_PROFILES } = require('../../backend/xlsx/model');
const { SHEET_DATA_CLOSING, SheetChunker, SheetSplitError } = require('../../backend/xlsx/sheet-chunker');
const { scanXlsxSheet } = require('../../backend/xlsx/xlsx-sheet-scanner');
const { closeZip } = require('../../backend/xlsx/zip-lifecycle');
const { openZipEntryReadStream, openZipWithEntries } = require('../../backend/xlsx/zip-reader');
const { createHeaderInfo, isHiddenSheet, isToolboxRowMeaningful } = require('../toolbox-format-io');
const { detectToolboxInputKind } = require('../toolbox-input-kind');
const { streamMergeInputFile } = require('../toolbox-merge-io');
const { ToolboxOutputValidationError } = require('../toolbox-output-writer');
const { NUMBERED } = require('./chunk-worker');
const { PARALLEL_FALLBACK, THREAD_FAILED, createThreadScheduler } = require('./thread-pool');
const {
  FAILURE_SUFFIX,
  OUTPUT_KINDS,
  READER_OPTIONS,
  TableFileRunError,
  createInputCheck,
  createRowCheck,
  createSink,
  csvMisalignedError,
  describeReadError,
  hasContentBeyondMatchText,
  headerRowText,
  inputChangedError,
  openFlowRun
} = require('./run-common');

// 每个处理线程手头最多几块：一块在做、一块等着，线程不用等协调线程。
const CHUNKS_PER_THREAD = 2;
const CSV_BLOCK_BYTES = 1024 * 1024;
// 全部输出文件合计，等着写盘的内容最多攒这么多，超过就先不读，降到一半以下再继续：输出可能有三十来个文件，不能各算各的。
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
// 全部输出文件合计，已经写好、在等前面的块写好才能接上去的内容最多攒这么多，超过就先不派新的块。
const MAX_HELD_BYTES = 16 * 1024 * 1024;
// 共享字符串不超过这么大时直接交给各线程一份，更大的写到临时文件，各线程只读打开。
const SHARED_STRINGS_MEMORY_BYTES = 8 * 1024 * 1024;
// 协调线程自己只读几行表头，用不着大的缓存。
const SHARED_STRINGS_CACHE_BYTES = 1024 * 1024;
// 事先试切每张工作表的开头：写法合不合适，看开头一小段就知道。
const PROBE_BYTES = 64 * 1024;
// 样式表比这大的不分给几个线程：每个线程都要解析一份，解析时的占用约为原文的十倍。平常的文件只有几十 KB。
const MAX_STYLES_BYTES = 4 * 1024 * 1024;
// 协调线程的堆（table-file-memory-profiles.js）里留给数透表的部分，按估算比较：累计的占用，加上 csv 的汇总文件（整个放在内存里写，每格约 450 字节）。
//   超出就改用一个线程。真的把堆用完时线程会被强行结束，极少数时候整个程序会跟着中止，所以不等到那一步。
const PIVOT_MEMORY_BYTES = 160 * 1024 * 1024;
const SUMMARY_CELL_BYTES = 450;

// 这批文件不能用多线程处理完，改用一个线程从头做。reason 给使用者看，写进执行记录；文件名、系统的报错放在末尾的括号里，活动日志不写这一段。
class ParallelFallbackError extends Error {
  constructor(reason, cause = undefined) {
    super(`改用一个线程处理：${reason}`, { cause });
    this.name = 'ParallelFallbackError';
    this.code = PARALLEL_FALLBACK;
    this.reason = reason;
  }
}

const splitFallback = (error, fileName) => new ParallelFallbackError(`${error.message}（${fileName}）`, error);

// 处理线程随答复报来的错误（chunk-worker.js 的 describeError）还原成 Error。
const restoreError = ({ message, ...fields }) => Object.assign(new Error(message), fields);
// 代码出错或内存不够（JS 自带的错误类型），不是给使用者看的说明。
const isUnexpected = (error) => error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError;
const asBuffer = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const isMeaningful = (row) => isToolboxRowMeaningful(row, TOOLBOX_PROJECTION_PROFILES.XLSX_LEGACY) || hasContentBeyondMatchText(row);

// 返回可以逐段取用（for await）的流。没有压缩的条目，底层给的流读到末尾时不通知这样取用的一方，会一直等下去；接到 PassThrough 上就能正常结束。
function openEntryStream(zip, entry) {
  return new Promise((resolve, reject) => {
    openZipEntryReadStream(zip, entry, (error, stream) => {
      if (error) { reject(error); return; }
      const content = new PassThrough();
      stream.on('error', (streamError) => content.destroy(streamError));
      content.on('close', () => { stream.unpipe(content); stream.destroy(); });
      resolve(stream.pipe(content));
    });
  });
}

/**
 * 开始之前先看每个文件能不能切块，免得处理到一半才发现、前面都白做。打不开、内容有错的文件在这里不管，轮到它时再报。
 */
async function assertSplittable(filePaths, cancelToken) {
  for (const filePath of filePaths) {
    if (cancelToken.cancelled) return;
    let kind = '';
    let streamable = false;
    try {
      kind = detectToolboxInputKind(filePath);
      streamable = kind === 'csv' && willStreamToolboxCsv(filePath, { throwOnReadError: true });
    } catch (_error) { continue; }
    if (kind === 'xls') throw new ParallelFallbackError('输入里有 .xls 文件');
    if (kind === 'csv' && !streamable) throw new ParallelFallbackError('有的 csv 只能整份读取');
    // eslint-disable-next-line no-await-in-loop
    if (kind === 'xlsx') await probeWorksheets(filePath);
  }
}

async function probeWorksheets(filePath) {
  let zip = null;
  try {
    const opened = await openZipWithEntries(path.basename(filePath), filePath, { rejectDuplicateEntries: true });
    zip = opened.zip;
    for (const [name, entry] of opened.entries) {
      if (/^xl\/styles\.xml$/i.test(name) && entry.uncompressedSize > MAX_STYLES_BYTES) throw new SheetSplitError('文件里的样式特别多');
      if (!/^xl\/worksheets\/[^/]+\.xml$/i.test(name)) continue;
      // eslint-disable-next-line no-await-in-loop
      const chunker = new SheetChunker(await openEntryStream(zip, entry), { targetBytes: PROBE_BYTES });
      // eslint-disable-next-line no-await-in-loop
      try { await chunker.readPrefix(); await chunker.nextRows(); } finally { await chunker.close(); }
    }
  } catch (error) {
    if (error instanceof SheetSplitError) throw splitFallback(error, path.basename(filePath));
  } finally {
    if (zip) await closeZip(zip).catch(() => {});
  }
}

/**
 * flow、filePaths、cancelToken、onProgress 同 engine.js 的 runFlow。directory：调用方建好的输出文件夹（run-directory.js 的 createRunDirectory），
 * 由调用方在成功之后改成正式名称（publishRun）、在失败之后删除；pool：thread-pool.js 的 createPortPool，由调用方关闭；
 * tempRoot：本次运行专用的临时文件夹，由调用方删除；inputVersions：点运行时各输入文件的版本（文件 → input-version.js 的结果），每份打开前后、读完之后各核对一次。
 * 不支持按行数拆分。成功返回运行结果；失败抛错，错误上带 runContext，要改用一个线程时抛 ParallelFallbackError，这时输出文件都已关上。
 * chunkBytes：{ xlsx, csv } 每块的目标大小，不传时用各切块器的默认值；maxRowsPerSheet：每张工作表的行数上限；pivotMemoryLimit：数透表最多占多少内存；
 * sharedStringsMemory：共享字符串超过多大就写到临时文件；maxPendingBytes、maxHeldBytes 见上。这几项只供测试调小。
 */
async function runParallelFlow({
  flow, filePaths, directory, inputVersions = null, cancelToken = { cancelled: false }, onProgress = () => {}, pool, tempRoot, chunkBytes = {}, maxRowsPerSheet,
  pivotMemoryLimit = PIVOT_MEMORY_BYTES, sharedStringsMemory = SHARED_STRINGS_MEMORY_BYTES, maxPendingBytes = MAX_PENDING_BYTES, maxHeldBytes = MAX_HELD_BYTES
}) {
  await assertSplittable(filePaths, cancelToken);
  // 进度里带上各输入文件读到的行数：这个线程要是突然退出，主进程只能据此写执行记录。
  const run = await openFlowRun({
    flow, filePaths, directory, inputVersions, cancelToken, onProgress: (progress) => onProgress({ ...progress, inputs: run.inputsSoFar() })
  });
  const { compiled } = run;
  const { format, split, wantsMerged, fieldMode, rowsMode } = compiled;
  const threads = createThreadScheduler(pool);
  const stopBuffer = new SharedArrayBuffer(4);
  const openSources = new Map(); // 编号 → 打开着的 xlsx（csv 为 null），处理线程那边也开着；一打开就登记，不论停在哪一步都会关上
  const styleDefinitions = Array.from({ length: pool.size }, () => new Map()); // 线程 → slot → [来源样式, 数字格式]
  const firstGroup = wantsMerged ? 1 : 0;
  const sinks = []; // 先合并文件，再各分组，与处理线程的编号一致
  let registeredStyles = []; // [输出][线程] → slot → 登记后的样式
  const unfinished = new Set();
  let failure = null;
  let settling = Promise.resolve();
  let lastSheetId = 0;
  let lastChunkId = 0;

  // 第一处失败为准，写盘失败由写出器随时报来。让处理线程手头的事尽快停下，让等着分派的都醒来。
  function fail(error) {
    if (failure) return;
    failure = error;
    Atomics.store(new Int32Array(stopBuffer), 0, 1);
    threads.stop(error);
  }
  // 已经失败、已经取消时抛错。
  function assertRunning() {
    if (failure) throw failure;
    run.assertNotCancelled();
  }
  // 同一件事，给这里自己用的读取器：正在读的马上停下。
  const stopToken = { get cancelled() { return failure !== null || cancelToken.cancelled; } };
  // 按次序做的事：前一步做完才做下一步，有一步失败后面的都不做。读到的错误也这样排队，保证报的是最靠前的一处。
  function inOrder(step) {
    settling = settling.then(async () => { if (!failure) await step(); }).catch(fail);
  }

  // ---- 读取 ----

  async function readInputs() {
    for (let index = 0; index < run.sources.length; index += 1) {
      assertRunning();
      // rowsBefore：处理到这份文件之前的行数。
      const source = { id: index, filePath: run.sources[index], rowsBefore: 0 };
      inOrder(() => { run.beginInput(); source.rowsBefore = run.inputRowCount; });
      try {
        // 核对过才打开。不能也排到前面的文件结算之后：轮到时这一份多半已经读完，中途换过、又换了回来就看不出了。
        // eslint-disable-next-line no-await-in-loop
        await run.assertInputUnchanged(source.filePath);
        // eslint-disable-next-line no-await-in-loop
        if (detectToolboxInputKind(source.filePath) === 'csv') await readCsv(source);
        // eslint-disable-next-line no-await-in-loop
        else await readXlsx(source);
      } catch (error) {
        inOrder(async () => { throw error instanceof TableFileRunError ? error : await explainReadFailure(source, error); });
        return;
      }
    }
  }

  // 一份文件读不下去时，用原来的读法把它从头读一遍：读不了就照它的说明报；读得了，说明只是不能分块，才整批改用一个线程。
  //   顺序读取可能比分块处理读得更远，多出来的行没有检查过，更靠前的错也许就在里面，所以各项检查也照单线程引擎重做。
  async function explainReadFailure({ filePath }, error) {
    // 换过、改过的照这个报：读到的说不准是哪一份，改用一个线程从头重做也是白做。
    await run.assertInputUnchanged(filePath);
    if (error instanceof SheetSplitError) return splitFallback(error, run.activeFileName);
    const settledRowCount = run.inputRowCount;
    const inputCheck = createInputCheck(run);
    const checkRow = createRowCheck(compiled);
    const restoreCounts = run.restartInput();
    try {
      await streamMergeInputFile(filePath, {
        cancelToken: stopToken,
        afterBatch: async () => {}, // 读取的分段与节奏要同单线程引擎：有几处错时，先报哪一处取决于此
        readerOptions: READER_OPTIONS,
        isExtraMeaningfulRow: hasContentBeyondMatchText,
        onSheetHeader: (info) => inputCheck.sheetHeader(info, detectToolboxInputKind(info.sourceFilePath) === 'csv'),
        onDataRow: (row) => {
          inputCheck.dataRow(row);
          if (run.inputRowCount > settledRowCount) checkRow(row); // 前面的行分块处理时已经查过
        }
      });
    } catch (readError) {
      if (stopToken.cancelled) restoreCounts();
      return describeReadError(readError, run.activeFileName, FAILURE_SUFFIX);
    }
    restoreCounts();
    return new ParallelFallbackError(`有的文件不能分成几块同时读（${run.activeFileName}）`, error);
  }

  // 让各处理线程都打开这份来源。之后分给它们的块、样式都凭 sourceId 对应。
  function openSource({ id }, message) {
    threads.broadcast({ type: 'source', sourceId: id, ...message }).catch(fail);
  }
  // 各线程先关，协调线程再关（共享字符串的临时文件随之删除）；有的线程已经退出时，协调线程这边照样要关。
  async function closeSource(sourceId) {
    const pass = openSources.get(sourceId);
    openSources.delete(sourceId);
    try {
      await threads.broadcast({ type: 'close-source', sourceId });
    } finally {
      // 临时文件一时删不掉（如被杀毒软件占用）不影响结果，最后由调用方整个删除。
      if (pass) await pass.close().catch(() => {});
    }
  }
  // 一份来源的块都结算过了。不等它关完，接着处理后面的。
  function endInput({ id }, sheetCount) {
    run.endInput(sheetCount);
    threads.track(closeSource(id)).catch(fail);
  }
  // 找到了一张工作表的表头：告诉各处理线程，之后按 sheetId 分派它的块。lastRow：之前的块读到第几行。
  function openSheet(source, sheet, prefix, headerInfo, lastRow = 0) {
    const sheetId = lastSheetId += 1;
    const headerRowIndex = headerInfo.headerRow.rowIndex;
    threads.broadcast({ type: 'sheet', sheetId, sourceId: source.id, sheet, prefix, headerRowIndex }).catch(fail);
    inOrder(async () => {
      try {
        openOutputs(headerInfo);
      } catch (error) {
        await run.assertInputUnchanged(source.filePath); // 换过、改过的照这个报，同 explainReadFailure
        throw error;
      }
    });
    // lastRow：已结算的最后一行（xlsx）；readRowCount、dataRowCount：已结算的行数与其中的数据行数（csv）；readHeader：结算时读到的表头（csv）；
    //   shape 等见 checkCsvShape。
    return { source, sheetId, headerRowIndex, lastRow, readRowCount: 0, dataRowCount: 0, readHeader: '', shape: null, shapeThread: 0, shapeResult: null };
  }

  async function waitForOutput() {
    if (sinks.reduce((total, { writer }) => total + writer.pendingOutputBytes, 0) <= maxPendingBytes) return;
    await Promise.all(sinks.map(({ writer }) => writer.waitOutputBelow(maxPendingBytes / 2 / sinks.length)));
  }
  // csv 的内容按次序交来，不会有等着接上去的。
  const canHoldMore = () => format === 'csv' || sinks.reduce((total, { writer }) => total + writer.bufferStats.heldBytes, 0) <= maxHeldBytes;
  // readShare：读到这一块末尾时，整份文件大约已读的比例。
  async function dispatch(sheet, bytes, { rowBase = 0, firstRow = null, readShare }) {
    let thread;
    try {
      await waitForOutput();
      thread = await threads.acquire(CHUNKS_PER_THREAD, canHoldMore);
      assertRunning();
    } catch (error) {
      // 写盘失败、取消都与这份文件的内容无关，直接报，不必重读它。
      fail(error);
      throw error;
    }
    const chunkId = lastChunkId += 1;
    const reply = threads.call(thread, { type: 'chunk', chunkId, sheetId: sheet.sheetId, bytes, rowBase }, [bytes.buffer]);
    reply.catch(() => {}); // 轮到结算时再处理
    inOrder(async () => {
      const result = await reply;
      run.activeShare = readShare;
      await settle({ thread, chunkId, sheet, firstRow, rowBase }, result);
    });
  }

  async function readXlsx(source) {
    let styles = null; // 样式表与主题的原文：各处理线程据此建出同样的来源样式表，编号与这边一致
    const pass = await openToolboxXlsxPass(source.filePath, {
      ...READER_OPTIONS, cancelToken: stopToken, sharedStringsMode: 'adaptive', sstTempRoot: path.join(tempRoot, String(source.id)),
      sharedStringsKeepLeadingBom: true, memoryBudgetBytes: sharedStringsMemory, cacheMaxBytes: SHARED_STRINGS_CACHE_BYTES,
      onStyleParts: (parts) => { styles = parts; }
    });
    openSources.set(source.id, pass);
    // 打开之后再核对一次：与打开之前的那次都对得上，打开的就是点运行时的那一份。
    await run.assertInputUnchanged(source.filePath);
    run.resolver.set(pass.sourceRegistryId, pass.sourceRegistry);
    const spill = typeof pass.sharedStrings.describeSpill === 'function' ? pass.sharedStrings.describeSpill() : null;
    openSource(source, {
      kind: 'xlsx', filePath: pass.filePath, registryId: pass.sourceRegistryId, styles, date1904: pass.date1904,
      sharedStrings: spill ? { spill } : { values: pass.sharedStrings.values }
    });
    const visibleSheets = pass.sheets.filter((sheet) => !isHiddenSheet(sheet));
    const sizeOf = (sheet) => pass.entries.get(sheet.entryPath).uncompressedSize;
    const totalSize = visibleSheets.reduce((sum, sheet) => sum + sizeOf(sheet), 0);
    let sizeBefore = 0; // 前面几张表的大小合计
    let sheetCount = 0;
    for (const sheet of visibleSheets) {
      // eslint-disable-next-line no-await-in-loop, no-loop-func
      if (await readSheet(pass, sheet, source, (readSize) => (sizeBefore + readSize) / totalSize)) sheetCount += 1;
      sizeBefore += sizeOf(sheet);
    }
    if (sheetCount === 0) throw new Error('没有可见的内容');
    inOrder(async () => {
      await run.assertInputUnchanged(source.filePath);
      endInput(source, sheetCount);
    });
  }

  // 读一张工作表，返回它有没有内容。第一个有内容的行是表头，在切出来的块里找：表头与数据取自同一次读到的内容，不会是两个版本拼起来的。
  //   表头之前整块都没有内容的块在这里就读完了，从表头所在的那一块起才分给处理线程。
  async function readSheet(pass, sheet, source, readShareAt) {
    const entry = pass.entries.get(sheet.entryPath);
    const chunker = new SheetChunker(await openEntryStream(pass.zip, entry), { targetBytes: chunkBytes.xlsx });
    try {
      const prefix = await chunker.readPrefix();
      const blank = { shape: null, lastRow: 0 }; // 表头之前的那些块
      let table = null;
      let readSize = prefix.length;
      // eslint-disable-next-line no-await-in-loop
      for (let rows = await chunker.nextRows(); rows; rows = await chunker.nextRows()) {
        readSize += rows.bytes.length;
        if (!table) {
          // eslint-disable-next-line no-await-in-loop
          const found = await findXlsxHeader(pass, sheet, prefix, rows.bytes);
          if (found.headerInfo) table = openSheet(source, sheet, prefix, found.headerInfo, blank.lastRow);
          else if (!startsInOrder({ sheet: blank, firstRow: rows.firstRow }, found)) throw new Error('工作表的行号接不上');
          else blank.lastRow = found.lastRow;
        }
        // eslint-disable-next-line no-await-in-loop
        if (table) await dispatch(table, rows.bytes, { firstRow: rows.firstRow, readShare: readShareAt(readSize) });
      }
      await checkOutsideRows(pass, sheet, prefix, chunker);
      // ZIP 目录在打开文件时就读好了，之后被原地改写的部分与里面记的校验值对不上。
      if (chunker.checksum !== entry.crc32) throw new SheetSplitError('工作表的内容与文件里记的校验值对不上');
      return table !== null;
    } finally {
      await chunker.close();
    }
  }

  // 照原来的严格规则解析一张工作表；content 是它的内容，Buffer 的迭代器。只用来找表头、核对结构，用不到日期系统与主题色。
  function scanContent(pass, sheet, content, options) {
    return scanXlsxSheet({
      zip: { openReadStream: (_entry, callback) => callback(null, Readable.from(content, { objectMode: false })) },
      sheetEntry: {},
      sheet,
      sourceFile: pass.filePath,
      sourceRegistry: pass.sourceRegistry,
      sharedStrings: pass.sharedStrings,
      rejectUppercaseXstringEscape: READER_OPTIONS.xlsxRejectUppercaseEscape,
      blankUncachedFormulas: READER_OPTIONS.xlsxBlankUncachedFormulas,
      ...options
    });
  }

  // 一块行里第一个有内容的行，读到就停；没有时把整块读完，给出它的行数与首尾行号。
  async function findXlsxHeader(pass, sheet, prefix, bytes) {
    const found = { headerInfo: null, readRowCount: 0, firstRow: 0, lastRow: 0, failure: null };
    try {
      await scanContent(pass, sheet, [prefix, bytes, SHEET_DATA_CLOSING], {
        cancelToken: { get cancelled() { return found.headerInfo !== null || stopToken.cancelled; } },
        onRow: (row, sheetMeta) => {
          if (found.headerInfo) return;
          found.readRowCount += 1;
          found.firstRow ||= row.rowIndex;
          found.lastRow = row.rowIndex;
          if (!isMeaningful(row)) return;
          const info = createHeaderInfo({ pass, row, sheetMeta, sheet, projectionProfile: TOOLBOX_PROJECTION_PROFILES.XLSX_LEGACY });
          found.headerInfo = { ...info, headers: info.normalizedHeaders.slice(), sheetName: info.sourceSheet };
        }
      });
    } catch (error) {
      if (!found.headerInfo) throw error;
    }
    return found;
  }

  // 行以外的部分（列宽、合并单元格、结尾等）照原来的严格规则核对：开头接上结尾，就是一张没有行的工作表。
  function checkOutsideRows(pass, sheet, prefix, chunker) {
    return scanContent(pass, sheet, (async function* outsideRows() { yield prefix; yield* chunker.rest(); }()), {
      cancelToken: stopToken,
      afterBatch: () => {}, // 只为与单线程引擎用同样的分段：特别长的注释算不算超长取决于分段
      onRow: () => { throw new Error('工作表的行不在预期的位置'); }
    });
  }

  async function readCsv(source) {
    const { filePath } = source;
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      // 打开之后再核对一次：与打开之前的那次都对得上，打开的就是点运行时的那一份。另外两遍（找表头、核对列数）再与这一遍读到的内容比。
      await run.assertInputUnchanged(filePath);
      const headerInfo = await findCsvHeader(filePath);
      openSources.set(source.id, null);
      openSource(source, { kind: 'csv', filePath: headerInfo.sourceFilePath, registryId: headerInfo.sourceRegistryId });
      const table = openSheet(source, { name: headerInfo.sourceSheet }, null, headerInfo);
      checkCsvShape(table);

      const chunker = new CsvChunker({ targetBytes: chunkBytes.csv });
      const rowBaseOf = (first) => (first ? 0 : table.headerRowIndex);
      let first = true;
      let checksum = 0;
      let dispatched = 0; // 派出去的字节数
      const block = Buffer.allocUnsafeSlow(CSV_BLOCK_BYTES);
      let position = 0;
      for (;;) {
        // 只读到开始时的末尾：别的程序正在往后写的话，不跟着读下去。
        // eslint-disable-next-line no-await-in-loop
        const length = await fillBlock(handle, block, position, size - position);
        if (length === 0) break;
        const start = position === 0 && length >= 3 && block[0] === 0xef && block[1] === 0xbb && block[2] === 0xbf ? 3 : 0;
        position += length;
        checksum = zlib.crc32(block.subarray(0, length), checksum);
        for (const bytes of chunker.push(block.subarray(start, length))) {
          dispatched += bytes.length;
          // eslint-disable-next-line no-await-in-loop
          await dispatch(table, bytes, { rowBase: rowBaseOf(first), readShare: dispatched / size });
          first = false;
        }
        if (chunker.stuck) {
          // 引号没有关闭时，整份核对会说明是哪一行；真有这么长的一行，改用一个线程读。
          inOrder(() => checkCsvShapeUpTo(table, table.dataRowCount + 1));
          throw new SheetSplitError('csv 里有特别长的一行');
        }
      }
      const rest = chunker.takeRest();
      if (rest) await dispatch(table, rest, { rowBase: rowBaseOf(first), readShare: 1 });
      inOrder(() => endCsv(table, headerInfo, checksum));
    } finally {
      await handle.close();
    }
  }

  // 一份 csv 的块都结算过了：等整份核对做完，看几遍读到的是不是同一份内容。checksum：切块时读到的全部原文的 CRC-32。
  async function endCsv(table, headerInfo, checksum) {
    const result = await finishedShape(table);
    await assertCsvShape(table, result, Infinity);
    await run.assertInputUnchanged(table.source.filePath);
    // 表头不同的话，旧表头会配上新数据，金额就归到别的列上了。
    if (result.checksum !== checksum || headerRowText(headerInfo.headerRow) !== table.readHeader) throw inputChangedError(run.activeFileName);
    if (result.accepted !== table.dataRowCount) throw new ParallelFallbackError('csv 分块读到的行数与整份读到的不一致');
    run.addCsvShape(result.shape);
    endInput(table.source, 1);
  }

  async function findCsvHeader(filePath) {
    let headerInfo = null;
    try {
      await streamMergeInputFile(filePath, {
        cancelToken: { get cancelled() { return headerInfo !== null || stopToken.cancelled; } },
        readerOptions: READER_OPTIONS,
        isExtraMeaningfulRow: hasContentBeyondMatchText,
        sourceRegistryResolver: run.resolver,
        onSheetHeader: (info) => { headerInfo = info; }
      });
    } catch (error) {
      if (!headerInfo) throw error;
    }
    return headerInfo;
  }

  // 整份核对列数、编码与引号（chunk-worker.js 的 checkShape），与分块处理同时进行。
  //   核对只能由一个线程从头做到尾，期间不给它别的块：轮流做会拖慢这份文件，其余线程都得等它。
  function checkCsvShape(table) {
    table.shapeThread = threads.reserve();
    table.shape = threads.call(table.shapeThread, { type: 'shape', shapeId: table.sheetId, filePath: table.source.filePath }).then((result) => {
      table.shapeResult = result;
      return result;
    }).finally(() => threads.unreserve(table.shapeThread));
    table.shape.catch(() => {}); // 轮到结算时再处理
  }

  // 等整份核对做完。等的时候失败或取消的，核对是被叫停的，不能当成文件有问题，行数也不能按它的算。
  async function finishedShape(table) {
    const result = await table.shape;
    assertRunning();
    return result;
  }

  // 整份核对发现的问题在前 rowCount 个数据行之内时报出。
  async function assertCsvShape(table, { accepted, misaligned, failure: readFailure }, rowCount) {
    if ((!misaligned && !readFailure) || accepted >= rowCount) return;
    // 换过、改过的照这个报：整份核对可能读到了后来才写进去的内容，查出的问题、数到的行都不作数。
    await run.assertInputUnchanged(table.source.filePath);
    run.inputRowCount = table.source.rowsBefore + accepted;
    throw misaligned
      ? csvMisalignedError(run.activeFileName, misaligned)
      : describeReadError(restoreError(readFailure), run.activeFileName, FAILURE_SUFFIX);
  }

  // 让整份核对至少做完前 rowCount 个数据行，其中有问题就在这里报出。
  async function checkCsvShapeUpTo(table, rowCount) {
    await threads.call(table.shapeThread, { type: 'stop-shape', shapeId: table.sheetId, afterRows: rowCount });
    await assertCsvShape(table, await finishedShape(table), rowCount);
  }

  // ---- 按块的先后结算 ----

  function openOutputs(headerInfo) {
    run.checkSheetHeader(headerInfo);
    if (run.headerInfo) return;
    run.headerInfo = headerInfo;
    const add = (kind, baseName) => {
      const sink = createSink(run, { kind, baseName }, {
        outputBackpressure: true, segmentedOutput: true, scanSheet: verifySheet, maxRowsPerSheet, onWriteFailure: fail
      });
      sinks.push(sink);
      unfinished.add(sink);
    };
    if (wantsMerged) add(OUTPUT_KINDS.MERGED, flow.name);
    if (fieldMode) for (const group of split.groups) add(OUTPUT_KINDS.GROUP, group.fileName);
    registeredStyles = sinks.map(() => Array.from({ length: pool.size }, () => new Map()));
  }

  async function settle(chunk, result) {
    // 等这一块的时候已经失败的，处理线程是被叫停的，不能当成文件有问题。
    assertRunning();
    const { sheet } = chunk;
    // xlsx 的行号接不上时，顺序读取读到这一块的第一行就会报错，先于这一块里别的问题。
    if (!startsInOrder(chunk, result)) throw await explainReadFailure(sheet.source, new Error('这一块的行号与前面的接不上'));
    const numbers = await numberStyles(chunk, result);
    if (sheet.shapeResult) await assertCsvShape(sheet, sheet.shapeResult, sheet.dataRowCount + result.rowCount);
    if (result.failure) throw await describeFailure(chunk, result);
    advance(chunk, result);
    run.inputRowCount += result.rowCount;
    run.splitRowCount += result.splitRowCount;
    for (const [field, count] of result.nonNumeric) run.nonNumeric.set(field, (run.nonNumeric.get(field) || 0) + count);
    run.unmatched.merge(result.unmatched);
    await accumulatePivots(chunk, result.outputs);
    placeRows(chunk, result.outputs, numbers);
    run.reportProgress('reading');
  }

  // 处理线程报来的样式按先后登记、取编号，返回这一块新取到的编号 [输出, slot, 编号]。
  async function numberStyles({ thread, sheet, rowBase }, { newSlots, styleEvents }) {
    const definitions = styleDefinitions[thread];
    for (const [slot, ...definition] of newSlots) definitions.set(slot, definition);
    const numbers = [];
    for (const [output, slot, step, rowCount, where] of styleEvents) {
      const { writer } = sinks[output];
      const styles = registeredStyles[output][thread];
      if (step === NUMBERED) { numbers.push([output, slot, writer.styleNumber(styles.get(slot))]); continue; }
      let style = null;
      try {
        const position = sheet.shape ? { ...where, rowIndex: where.rowIndex - rowBase + sheet.readRowCount } : where;
        style = writer.registerSourceStyle(...definitions.get(slot), position);
      } catch (error) {
        // csv 的列数、编码与引号先于样式检查，同一行里也是。
        // eslint-disable-next-line no-await-in-loop
        if (sheet.shape) await checkCsvShapeUpTo(sheet, sheet.dataRowCount + rowCount);
        run.inputRowCount += rowCount;
        throw error;
      }
      if (!style) throw new ParallelFallbackError('有的单元格样式不完整');
      styles.set(slot, style);
    }
    return numbers;
  }

  // 这一块处理到第 result.rowCount 个数据行时出的错，换成给使用者看的说明。
  async function describeFailure({ thread, chunkId, sheet, rowBase }, { failure: { kind, error }, rowCount }) {
    if (kind === 'unsupported') return splitFallback(restoreError(error), run.activeFileName);
    if (kind === 'unknown') return explainReadFailure(sheet.source, restoreError(error));
    let described = error;
    if (sheet.shape) {
      // csv 的列数、编码与引号问题以整份核对为准，看哪一处在前。
      await checkCsvShapeUpTo(sheet, kind === 'read' ? Infinity : sheet.dataRowCount + rowCount);
      if (kind === 'read') return explainReadFailure(sheet.source, restoreError(error));
      if (rowBase !== sheet.readRowCount) {
        ({ error: described } = await threads.call(thread, { type: 'redo', chunkId, rowBase: sheet.readRowCount }));
      }
    }
    await run.assertInputUnchanged(sheet.source.filePath); // 换过、改过的照这个报，同 explainReadFailure
    run.inputRowCount += rowCount;
    return describeReadError(restoreError(described), run.activeFileName, FAILURE_SUFFIX);
  }

  // xlsx 每块内部的行号由读取器核对递增，这里核对块与块之间。firstRow 是切块时看到的第一行的行号（表头所在的第一块没有），
  //   另一个是处理线程实际读到的，两个应当相同；一行也没读到，只能是因为第一行就读不下去。
  function startsInOrder({ sheet, firstRow }, { readRowCount, firstRow: actualFirstRow, failure: chunkFailure }) {
    if (sheet.shape) return true;
    if (firstRow !== null && firstRow <= sheet.lastRow) return false;
    if (readRowCount === 0) return firstRow === null || chunkFailure !== null;
    return actualFirstRow > sheet.lastRow && (firstRow === null || firstRow === actualFirstRow);
  }

  // 这一块没有错，计入已结算的行。
  function advance({ sheet, rowBase }, { readRowCount, rowCount, lastRow, header }) {
    sheet.readHeader ||= header;
    if (sheet.shape) {
      if (rowBase === 0 && readRowCount < sheet.headerRowIndex) throw new ParallelFallbackError('csv 的第一块里没有表头');
      sheet.readRowCount += readRowCount;
      sheet.dataRowCount += rowCount;
    } else if (readRowCount > 0) sheet.lastRow = lastRow;
  }

  async function accumulatePivots({ thread, chunkId, rowBase }, outputs) {
    const targets = [];
    outputs.forEach(({ rowCount, pivots }, output) => {
      if (rowCount > 0) pivots.forEach((part, index) => { if (part) targets.push({ output, index, accumulator: sinks[output].accumulators[index], part }); });
    });
    if (targets.length === 0) return;
    if (!mergePivotParts(targets, run.pivotBudget)) {
      await replayPivots({ thread, chunkId, rowBase });
      // 超出上限的表不会输出，各线程不必再为它累计。
      const pivots = targets.filter(({ accumulator }) => accumulator.overflowed).map(({ output, index }) => [output, index]);
      threads.broadcast({ type: 'skip-pivots', pivots }).catch(fail);
    }
    if (pivotMemoryBytes() > pivotMemoryLimit) throw new ParallelFallbackError('数透表的行太多');
  }

  function pivotMemoryBytes() {
    let accumulated = 0;
    let largestSummary = 0;
    for (const { accumulators } of sinks) {
      accumulated += accumulators.reduce((total, accumulator) => total + accumulator.byteSize, 0);
      largestSummary = Math.max(largestSummary, accumulators.reduce((total, accumulator) => total + accumulator.outputCellCount, 0));
    }
    return accumulated + (format === 'csv' ? largestSummary * SUMMARY_CELL_BYTES : 0);
  }

  // 有的表会在这一块里触发上限：取回各行的取值，照原来的办法逐行累加。
  async function replayPivots({ thread, chunkId, rowBase }) {
    const { columns, rows } = await threads.call(thread, { type: 'pivot-rows', chunkId, rowBase });
    const positions = new Map(columns.map((column, index) => [column, index]));
    for (const [group, texts, cells] of rows) {
      const access = { text: (column) => texts[positions.get(column)], cell: (column) => cells[positions.get(column)] };
      if (wantsMerged) for (const accumulator of sinks[0].accumulators) accumulator.accumulate(access);
      if (group >= 0) for (const accumulator of sinks[firstGroup + group].accumulators) accumulator.accumulate(access);
    }
  }

  // 定下这一块在各输出文件里的位置，交给处理线程写出行文字；写好后填进占好的位置，这个线程才算腾出来。
  function placeRows({ thread, chunkId }, outputs, numbers) {
    const segments = [];
    const slots = [];
    outputs.forEach(({ rowCount, text }, output) => {
      if (rowCount === 0) return;
      const sink = sinks[output];
      sink.addRows(rowCount);
      if (format === 'csv') { sink.writer.emitBlock(asBuffer(text), rowCount); return; }
      for (const segment of sink.writer.reserveRows(rowCount)) {
        segments.push([output, segment.startRow, segment.rowCount]);
        slots.push(segment.slot);
      }
    });
    threads.track(threads.call(thread, { type: 'render', chunkId, segments, numbers }).then((parts) => {
      parts.forEach((part, index) => slots[index].fill(part.raw ? { raw: asBuffer(part.raw) } : { ...part, data: asBuffer(part.data) }));
      threads.release(thread);
    })).catch((error) => fail(error.code === THREAD_FAILED ? error : new ParallelFallbackError('处理线程写出的内容拼不进文件', error)));
  }

  // ---- 收尾 ----

  async function verifySheet(filePath, sheetIndex) {
    const thread = await threads.acquire(1);
    try {
      return await threads.call(thread, { type: 'verify', filePath, sheetIndex });
    } finally {
      threads.release(thread);
    }
  }

  // 各 xlsx 同时收尾，主要是等各线程回读核对。csv 收尾本身很快，旁边的汇总文件却要整个放在内存里写，所以一份一份做。
  async function finishOutputs() {
    const finishSink = async (sink) => {
      try {
        assertRunning();
        const result = await sink.finish();
        unfinished.delete(sink);
        run.finishedOutputs += result.outputs.length;
        run.reportProgress('finishing', true);
        return result;
      } catch (error) {
        // 核对不上的文件不发布，改用一个线程重做；写盘失败等照实报出。
        const { cause } = error;
        fail(error instanceof ToolboxOutputValidationError
          ? new ParallelFallbackError(cause && cause.code === THREAD_FAILED ? cause.message : '写出的文件没有通过核对', error) : error);
        return null;
      }
    };
    const results = [];
    if (format === 'csv') for (const sink of sinks) results.push(await finishSink(sink));
    else results.push(...await Promise.all(sinks.map(finishSink)));
    if (failure) throw failure;
    for (const result of results) run.addOutputs(result);
  }

  // 数据、磁盘的问题照实报出；多线程自己出的问题改用一个线程重做。
  function describeRunFailure(error) {
    if (error.code === THREAD_FAILED) return new ParallelFallbackError(error.message, error);
    if (error.code === 'TABLE_FILE_ROW_CONSERVATION') return new ParallelFallbackError('输入与输出的行数对不上', error);
    return isUnexpected(error) ? new ParallelFallbackError(`处理时出了意外（${error.message}）`, error) : error;
  }

  // 等处理线程手头的事都结束、来源文件都关上：文件还开着的话，Windows 上删不掉临时文件夹。
  async function releaseThreads() {
    await threads.idle();
    await Promise.allSettled([...openSources.keys()].map(closeSource));
  }

  try {
    if (rowsMode) throw new ParallelFallbackError('按行数拆分不支持多线程');
    threads.broadcast({ type: 'setup', flow: { chain: flow.chain, config: flow.config }, stopBuffer }).catch(fail);
    await run.measureInputs();
    await readInputs().catch(fail);
    await settling;
    await threads.idle();
    assertRunning();
    if (!run.headerInfo) throw new TableFileRunError('没有找到可处理的数据，请重新选择文件');
    run.reportProgress('finishing', true);
    await finishOutputs();
    return run.complete();
  } catch (error) {
    fail(error);
    await releaseThreads();
    throw await run.fail(describeRunFailure(failure), unfinished);
  }
}

// 从 position 起尽量读满 block，最多 limit 字节，返回读到的字节数；到文件末尾时可能不满。
async function fillBlock(handle, block, position, limit) {
  const wanted = Math.min(block.length, limit);
  let length = 0;
  while (length < wanted) {
    // eslint-disable-next-line no-await-in-loop
    const { bytesRead } = await handle.read(block, length, wanted - length, position + length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return length;
}

module.exports = { PARALLEL_FALLBACK, ParallelFallbackError, runParallelFlow };
