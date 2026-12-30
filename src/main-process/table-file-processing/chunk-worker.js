'use strict';

// 表格文件数据处理的处理线程。协调线程（parallel-engine.js）把输入切成块分下来，每块分两步：
//   chunk：解析，做与单线程引擎（engine.js 的 onDataRow）相同的逐行检查、分组、格式转换与数透累计，报回每个输出文件有几行、用到哪些样式；
//   render：协调线程按块的先后定好行号与样式编号，据此写出行文字并压缩。
//   行号、样式编号与任何跨块的先后都由协调线程决定，这里不推算。
// 另外两件不分块的事也在这里做：把一份 csv 从头到尾核对一遍（shape），写完后扫描一张生成的工作表（verify）。

const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const { openToolboxXlsxPass } = require('../../backend/toolbox-format/xlsx-pass');
const { ToolboxExcelTextError } = require('../../backend/xlsx/excel-text');
const { TOOLBOX_PROJECTION_PROFILES, createScannedToolboxCell, createScannedToolboxRow, toMatchValue } = require('../../backend/xlsx/model');
const { renderRowXml } = require('../../backend/xlsx/row-xml-renderer');
const { deflateSegment, joinSegments } = require('../../backend/xlsx/segmented-zip-writer');
const { SHEET_DATA_CLOSING } = require('../../backend/xlsx/sheet-chunker');
const { openSpilledSharedStrings } = require('../../backend/xlsx/shared-strings-provider');
const { SourceStyleRegistry, createSourceStyleRegistryFromOoxml } = require('../../backend/xlsx/style-registry');
const { scanXlsxSheet } = require('../../backend/xlsx/xlsx-sheet-scanner');
const { createCsvRowParser } = require('../../backend/file-service/csv-row-parser');
const { formatCsvLine } = require('../../backend/table-file-processing/csv-writer');
const { createPivotPart } = require('../../backend/table-file-processing/pivot');
const { ToolboxOutputValidationError, createRowProjector, scanGeneratedSheet } = require('../toolbox-output-writer');
const {
  READER_OPTIONS,
  TableFileRunError,
  applyFieldFormats,
  assertFormulasComputed,
  compileFlow,
  createRowAccess,
  createUnmatchedCounter,
  hasContentBeyondMatchText,
  headerRowText,
  projectDetailCell
} = require('./run-common');

// 单条 csv 记录的上限，同 toolbox-format/csv-pass.js 的 CSV_STREAM_DEFAULT_RECORD_CHARS（那个模块会带进 SheetJS，不在这里引用）。
const MAX_CSV_RECORD_CHARS = 16 * 1024 * 1024;
const CSV_SHEET_NAME = 'CSV';
// 比这短的片段不单独压缩：交原文，由协调线程攒够再压。
const RAW_PART_BYTES = 16 * 1024;
// 写出行文字时每攒到这么多字符就先压缩一次，不把一整块的文字都留在内存里。
const RENDER_TEXT_LENGTH = 2 * 1024 * 1024;
// 一块展开后估算最多占这么多：很短的引用可能展开成很长的文字，一块里也可能全是不同的数透行键。再多，分给线程的堆
//   （table-file-memory-profiles.js）就不够了；真的用完时线程会被强行结束，极少数时候整个程序会跟着中止，所以事先就停下。
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const SHARED_STRINGS_OPTIONS = Object.freeze({ directReadCacheBytes: 16 * 1024 * 1024, lruMaxEntries: 8192, strictClose: true, keepLeadingBom: true });
const FAILURE_SUFFIX = '，本次没有输出任何文件';

// 样式在各输出文件里的进度：登记过（计入预算）、要过编号（真正写出过）。
const REGISTERED = 1;
const NUMBERED = 2;

// 内容没有错，只是不能用多线程处理；说明给使用者看。
class UnsupportedChunkError extends Error {}
class CsvReadError extends Error {}

// 单元格内容的错误原样报出；其余（文件结构、读盘、意料之外的）由协调线程把这份文件从头顺序读一遍，得到准确的说明：
//   文件损坏时，解压出来的后半截是乱的，在哪里先读不下去要以顺序读取为准。
function errorKind(error) {
  if (error instanceof UnsupportedChunkError) return 'unsupported';
  if (error instanceof CsvReadError) return 'read';
  const inCell = error instanceof TableFileRunError || error instanceof ToolboxOutputValidationError || error instanceof ToolboxExcelTextError;
  return inCell ? 'row' : 'unknown';
}

function describeError(error) {
  const { name, message, code, detailLines, context } = error instanceof Error ? error : new Error(String(error));
  return {
    name: String(name),
    message,
    ...(code ? { code: String(code) } : {}),
    ...(Array.isArray(detailLines) ? { detailLines: detailLines.map(String) } : {}),
    ...(context && typeof context === 'object' ? { context: JSON.parse(JSON.stringify(context)) } : {})
  };
}

// 可以连同内存一起转交的字节：小的 Buffer 与别的内容共用一段内存，要另抄一份；只占一小截的也抄，不把整段都交过去。
const ownBytes = (bytes) => (bytes.length * 2 >= bytes.buffer.byteLength ? bytes : new Uint8Array(bytes));

function createChunkProcessor({ cancelToken = { cancelled: false } } = {}) {
  let compiled = null;
  let firstGroup = 0;
  let outputCount = 0;
  let projector = null;
  let stopFlag = null;
  const access = createRowAccess();
  const sources = new Map();
  const sheets = new Map();
  const chunks = new Map();
  const shapes = new Map();
  const token = { get cancelled() { return cancelToken.cancelled || (stopFlag !== null && Atomics.load(stopFlag, 0) !== 0); } };

  // 样式（来源样式 + 数字格式）在本线程里的编号 slot：第一次遇到时分配，连同定义报给协调线程。
  let newSlots = [];
  let slotCount = 0;
  let styleProgress = []; // [输出][slot]
  let styleNumbers = []; // [输出][slot]，协调线程给的编号
  let skippedPivots = []; // [输出] → 不必再累计的数透表（已超出上限、不会输出）
  // 按列记住上一格的样式；绝大多数格子与上一行同列的相同。
  let lastStyles = [];
  let lastLayout = null;

  function setup({ flow, stopBuffer }) {
    compiled = compileFlow(flow);
    firstGroup = compiled.wantsMerged ? 1 : 0;
    outputCount = firstGroup + (compiled.fieldMode ? compiled.split.groups.length : 0);
    projector = compiled.format === 'xlsx' ? createRowProjector({ projectCell: projectDetailCell }) : null;
    stopFlag = stopBuffer ? new Int32Array(stopBuffer) : null;
    styleProgress = Array.from({ length: outputCount }, () => []);
    styleNumbers = Array.from({ length: outputCount }, () => []);
    skippedPivots = Array.from({ length: outputCount }, () => new Set());
  }

  function skipPivots({ pivots }) {
    for (const [output, index] of pivots) skippedPivots[output].add(index);
  }

  // ---- 来源文件与工作表 ----

  function openSource({ sourceId, kind, filePath, registryId, styles, date1904, sharedStrings }) {
    const registry = kind === 'csv'
      ? new SourceStyleRegistry(registryId)
      : createSourceStyleRegistryFromOoxml({ sourceRegistryId: registryId, ...styles }).registry;
    sources.set(sourceId, {
      kind,
      filePath,
      registry,
      date1904: date1904 === true,
      sharedStrings: sharedStrings && sharedStrings.spill
        ? openSpilledSharedStrings(sharedStrings.spill, SHARED_STRINGS_OPTIONS)
        : (sharedStrings && sharedStrings.values) || [],
      slots: new Map(),
      defaultStyleRef: registry.compoundRef(registry.defaultStyleRef)
    });
    lastStyles = [];
    lastLayout = null;
  }

  async function closeSource({ sourceId }) {
    const source = sources.get(sourceId);
    if (!source) return;
    sources.delete(sourceId);
    for (const [sheetId, sheet] of sheets) if (sheet.source === source) sheets.delete(sheetId);
    if (typeof source.sharedStrings.close === 'function') await source.sharedStrings.close();
  }

  function openSheet({ sheetId, sourceId, sheet, prefix, headerRowIndex }) {
    sheets.set(sheetId, { source: sources.get(sourceId), sheet, prefix: prefix ? Buffer.from(prefix) : null, headerRowIndex });
  }

  // 逐行交出一块里的全部行（含空行）。csv 的行号从 rowBase + 1 起，xlsx 用文件里写的行号。
  async function readRows({ sheet: { source, sheet, prefix }, bytes }, rowBase, onRow) {
    if (source.kind === 'csv') { readCsvRows(source, bytes, rowBase, onRow); return; }
    await scanXlsxSheet({
      zip: { openReadStream: (_entry, callback) => callback(null, Readable.from([prefix, bytes, SHEET_DATA_CLOSING], { objectMode: false })) },
      sheetEntry: {},
      sheet,
      sourceFile: source.filePath,
      sourceRegistry: source.registry,
      date1904: source.date1904,
      sharedStrings: source.sharedStrings,
      cancelToken: token,
      rejectUppercaseXstringEscape: READER_OPTIONS.xlsxRejectUppercaseEscape,
      blankUncachedFormulas: READER_OPTIONS.xlsxBlankUncachedFormulas,
      onRow
    });
  }

  // 读取规则同整份读取（csv-pass.js）；读不了的地方只记下「读不了」，准确的说明来自 shape。
  function readCsvRows(source, bytes, rowBase, onRow) {
    const reject = () => { throw new CsvReadError('这一块 csv 读不了'); };
    let text = '';
    try { text = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(bytes); } catch (_error) { reject(); }
    const { filePath, defaultStyleRef } = source;
    let rowIndex = rowBase;
    const parser = createCsvRowParser({
      onQuoteError: reject,
      onRecordTooLong: reject,
      maxRecordChars: MAX_CSV_RECORD_CHARS,
      onRow: (values) => {
        rowIndex += 1;
        const cells = values.map((value, columnIndex) => createScannedToolboxCell(
          value, value, 'text', value, null, defaultStyleRef, 1900, 'General', filePath, CSV_SHEET_NAME, rowIndex, columnIndex, null
        ));
        onRow(createScannedToolboxRow({ cells, rowIndex, sourceFile: filePath, sourceSheet: CSV_SHEET_NAME }, defaultStyleRef));
      }
    });
    parser.push(text);
    parser.end();
  }

  // 每一行都交给 onRow。有内容的行，在表头之后的是数据行，交给 onDataRow；其余的（应当只有表头）交给 onHeader。
  //   有没有内容，判定同 toolbox-format-io.js 与单线程引擎。
  async function readDataRows(chunk, rowBase, { onDataRow, onHeader = () => {}, onRow = () => {} }) {
    const { headerRowIndex, source } = chunk.sheet;
    const profile = source.kind === 'csv' ? TOOLBOX_PROJECTION_PROFILES.CSV_LEGACY : TOOLBOX_PROJECTION_PROFILES.XLSX_LEGACY;
    await readRows(chunk, rowBase, (row) => {
      onRow(row);
      if (!row.cells.some((cell) => toMatchValue(cell, profile) !== '') && !hasContentBeyondMatchText(row)) return;
      if (row.rowIndex > headerRowIndex) onDataRow(row);
      else onHeader(row);
    });
  }

  // ---- 样式 ----

  function slotOf(source, column, styleRef, numFmtOverride) {
    const last = lastStyles[column];
    if (last !== undefined && last.styleRef === styleRef && last.numFmtOverride === numFmtOverride) return last.slot;
    const reference = styleRef ? styleRef.styleRef : null;
    const key = numFmtOverride ? `${reference}\u0000${numFmtOverride}` : reference;
    let slot = source.slots.get(key);
    if (slot === undefined) {
      slot = slotCount;
      slotCount += 1;
      source.slots.set(key, slot);
      newSlots.push([slot, styleRef ? { sourceRegistryId: styleRef.sourceRegistryId, styleRef: reference } : null, numFmtOverride || null]);
    }
    lastStyles[column] = { styleRef, numFmtOverride, slot };
    return slot;
  }

  // 一行里与内容无关的部分：各格的列号与样式、行样式。与上一行相同时共用同一个对象，省内存，也不必再逐格查有没有新样式。
  function layoutOf(source, row, projection) {
    const { cells, columns, numFmtOverrides } = projection;
    const rowStyleRef = row.rowStyleRef || row.effectiveStyleRef;
    const rowSlot = row.customFormat && rowStyleRef ? slotOf(source, 0, rowStyleRef, undefined) : -1;
    const slots = new Array(cells.length);
    for (let index = 0; index < cells.length; index += 1) {
      slots[index] = slotOf(source, columns[index], cells[index].effectiveStyleRef || null, numFmtOverrides[index]);
    }
    if (lastLayout && lastLayout.rowSlot === rowSlot && lastLayout.slots.length === slots.length) {
      let same = true;
      for (let index = 0; same && index < slots.length; index += 1) {
        same = lastLayout.slots[index] === slots[index] && lastLayout.columns[index] === columns[index];
      }
      if (same) return lastLayout;
    }
    lastLayout = { columns, slots, rowSlot, progress: new Uint8Array(outputCount), numbers: new Array(outputCount) };
    return lastLayout;
  }

  // 记下这一行在某个输出文件里新用到的样式：[输出, slot, 登记或取编号, 这一块的第几个数据行, 位置]。
  //   先后同逐行写出：先登记行样式与各格样式，真正写出的行再按同样的先后取编号。位置只在样式太多而报错时用到。
  function noteStyles(state, output, layout, written, row, cells) {
    const target = written ? NUMBERED : REGISTERED;
    if (layout.progress[output] >= target) return;
    layout.progress[output] = target;
    const progress = styleProgress[output];
    const note = (slot, step, { sourceFile, sourceSheet, rowIndex, columnIndex }) => {
      if ((progress[slot] || 0) >= step) return;
      progress[slot] = step;
      state.styleEvents.push([output, slot, step, state.rowCount, step === REGISTERED ? { sourceFile, sourceSheet, rowIndex, columnIndex } : null]);
    };
    for (let step = REGISTERED; step <= target; step += 1) {
      if (layout.rowSlot >= 0) note(layout.rowSlot, step, row);
      for (let index = 0; index < layout.slots.length; index += 1) note(layout.slots[index], step, cells[index]);
    }
  }

  // ---- 一块数据 ----

  function emitRow(state, output, row) {
    const part = state.parts[output];
    if (projector) {
      const projection = projector.project(row);
      if (!projection.supported) throw new UnsupportedChunkError('有的行不能直接写成文字');
      if (!projection.rendered) {
        const layout = layoutOf(state.source, row, projection);
        const { bodies, hasValues, height, hidden, outlineLevel } = projection;
        projection.rendered = { layout, columns: layout.columns, bodies, hasValues, height, hidden, outlineLevel };
        for (const body of bodies) state.textLength += body.length;
      }
      const { rendered } = projection;
      if (!state.dry) noteStyles(state, output, rendered.layout, rendered.hasValues || rendered.height > 0, row, projection.cells);
      part.rows.push(rendered);
    } else {
      if (state.lineRow !== row) {
        const values = new Array(Math.max(compiled.headers.length, access.width()));
        for (let column = 0; column < values.length; column += 1) values[column] = access.rawText(column);
        state.line = formatCsvLine(values);
        state.lineRow = row;
      }
      part.text += state.line;
      state.textLength += state.line.length;
    }
    part.rowCount += 1;
    for (const pivot of part.activePivots) {
      const before = pivot.byteSize;
      pivot.accumulate(access);
      state.pivotBytes += pivot.byteSize - before;
    }
  }

  // 文字按两字节一个字符算；数透累计交出去时要另抄一份。
  function assertChunkFits({ textLength, pivotBytes }) {
    if ((textLength + pivotBytes) * 2 <= MAX_CHUNK_BYTES) return;
    throw new UnsupportedChunkError(textLength > pivotBytes ? '有很多单元格的文字特别长' : '数透表的行太多');
  }

  // 与单线程引擎的 onDataRow 逐步对应，先后不能变：出错时报哪一处、计到第几行都取决于它。
  function processDataRow(state, sourceRow) {
    const { formats, wantsMerged, fieldMode, matchGroup, needsAccess } = compiled;
    assertFormulasComputed(sourceRow.cells, state.source.filePath, FAILURE_SUFFIX);
    state.rowCount += 1;
    if (needsAccess) access.reset(sourceRow);
    const index = fieldMode ? matchGroup(access) : -1;
    const written = wantsMerged || index >= 0;
    const row = written && formats.length > 0 ? applyFieldFormats(sourceRow, access, formats, state.nonNumeric) : sourceRow;
    if (wantsMerged) emitRow(state, 0, row);
    if (index >= 0) {
      emitRow(state, firstGroup + index, row);
      state.splitRowCount += 1;
    } else if (fieldMode) state.unmatched.addRow(access);
    assertChunkFits(state);
  }

  async function processRows(chunk, rowBase, dry) {
    const state = {
      dry,
      source: chunk.sheet.source,
      rowCount: 0,
      splitRowCount: 0,
      readRowCount: 0,
      firstRow: 0,
      lastRow: 0,
      header: '', // csv：表头及它之前第一个有内容的行
      nonNumeric: new Map(),
      unmatched: createUnmatchedCounter(compiled.unmatchedColumns, Infinity),
      parts: Array.from({ length: outputCount }, (_item, output) => {
        const pivots = compiled.pivots.map((pivot, index) => (skippedPivots[output].has(index) ? null : createPivotPart(pivot, compiled.columnOf)));
        return { rowCount: 0, rows: [], text: '', pivots, activePivots: pivots.filter(Boolean) };
      }),
      textLength: 0,
      pivotBytes: 0,
      styleEvents: [],
      lineRow: null,
      line: '',
      failure: null
    };
    try {
      await readDataRows(chunk, rowBase, {
        onDataRow: (row) => processDataRow(state, row),
        onHeader: (row) => { if (state.source.kind === 'csv') state.header ||= headerRowText(row); },
        onRow: (row) => {
          state.readRowCount += 1;
          if (state.firstRow === 0) state.firstRow = row.rowIndex;
          state.lastRow = row.rowIndex;
        }
      });
    } catch (error) {
      state.failure = { kind: errorKind(error), error: describeError(error) };
    }
    return state;
  }

  // rowBase 只对 csv 有意义：这一块之前有多少行。不是第一块时协调线程也还不知道，先给表头的行号（之后的行都不会当成表头）；
  //   行号只在报错时要用，那时再按准确的行号重做一遍（redo）。
  async function processChunk({ chunkId, sheetId, bytes, rowBase }) {
    const chunk = { sheet: sheets.get(sheetId), bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), parts: null };
    const state = await processRows(chunk, rowBase, false);
    chunk.parts = state.parts.map(({ rows }) => rows);
    chunks.set(chunkId, chunk);
    const transfer = [];
    const outputs = state.parts.map((part) => {
      const output = { rowCount: part.rowCount, pivots: part.pivots.map((pivot) => pivot && pivot.exportPart()), text: null };
      if (!projector && part.rowCount > 0) {
        output.text = ownBytes(Buffer.from(part.text, 'utf8'));
        transfer.push(output.text.buffer);
      }
      return output;
    });
    const slots = newSlots;
    newSlots = [];
    return {
      result: {
        rowCount: state.rowCount,
        splitRowCount: state.splitRowCount,
        readRowCount: state.readRowCount,
        firstRow: state.firstRow,
        lastRow: state.lastRow,
        header: state.header,
        nonNumeric: [...state.nonNumeric],
        unmatched: state.unmatched.list(),
        outputs,
        newSlots: slots,
        styleEvents: state.styleEvents,
        failure: state.failure
      },
      transfer
    };
  }

  // 按准确的行号重做一块，取得出错那一行的说明（单元格位置要对得上原文件）。
  async function redoChunk({ chunkId, rowBase }) {
    const { failure } = await processRows(chunks.get(chunkId), rowBase, true);
    return { result: failure };
  }

  // 一块里每个数据行属于哪个分组，以及数透表用到的各列取值：触发数透上限的那一块由协调线程逐行重放。
  //   不写到任何文件的行不交：它们不进数透表，文字也不受 assertChunkFits 限制（共享字符串里的长文字，每引用一次就要另抄一份）。
  async function listPivotRows({ chunkId, rowBase }) {
    const { columnOf, fieldMode, matchGroup, pivots, wantsMerged } = compiled;
    const columns = [...new Set(pivots.flatMap((pivot) => [
      ...pivot.rowFields, ...(pivot.columnField ? [pivot.columnField] : []),
      ...pivot.filters.map((filter) => filter.field), ...pivot.valueFields.map((value) => value.field)
    ]))].map(columnOf);
    const chunk = chunks.get(chunkId);
    const rows = [];
    const onDataRow = (row) => {
      access.reset(row);
      const group = fieldMode ? matchGroup(access) : -1;
      if (group < 0 && !wantsMerged) return;
      rows.push([group, columns.map((column) => access.text(column)), columns.map((column) => {
        const cell = access.cell(column);
        return cell && cell.cellType === 'number' ? { cellType: 'number', rawLexicalValue: cell.rawLexicalValue, sourceFormat: cell.sourceFormat } : null;
      })]);
    };
    await readDataRows(chunk, rowBase, { onDataRow });
    return { result: { columns, rows } };
  }

  // segments：[输出, 起始行号, 行数]，同一输出的各段首尾相接、合起来就是这一块在该输出里的全部行。之后这一块不再需要。
  function renderChunk({ chunkId, segments, numbers }) {
    const { parts } = chunks.get(chunkId);
    chunks.delete(chunkId);
    for (const [output, slot, number] of numbers) styleNumbers[output][slot] = number;
    const used = new Array(outputCount).fill(0);
    const transfer = [];
    const rendered = segments.map(([output, startRow, rowCount]) => {
      const rows = parts[output];
      const known = styleNumbers[output];
      const compressed = [];
      let text = '';
      for (let index = 0; index < rowCount; index += 1) {
        const row = rows[used[output] + index];
        // 没有内容也没有行高的行不写出，行号照样占用（同 ExcelJS）。
        if (!row.hasValues && !row.height) continue;
        const { layout } = row;
        const styleIds = layout.numbers[output] || (layout.numbers[output] = layout.slots.map((slot) => known[slot]));
        text += renderRowXml(row, startRow + index, layout.rowSlot >= 0 ? known[layout.rowSlot] : 0, styleIds);
        if (text.length >= RENDER_TEXT_LENGTH) {
          compressed.push(deflateSegment(Buffer.from(text, 'utf8')));
          text = '';
        }
      }
      used[output] += rowCount;
      const raw = Buffer.from(text, 'utf8');
      if (compressed.length === 0 && raw.length < RAW_PART_BYTES) {
        const part = { raw: ownBytes(raw) };
        transfer.push(part.raw.buffer);
        return part;
      }
      const part = joinSegments([...compressed, deflateSegment(raw)]);
      part.data = ownBytes(part.data);
      transfer.push(part.data.buffer);
      return part;
    });
    return { result: rendered, transfer };
  }

  // ---- 不分块的事 ----

  // 把一份 csv 按原来的读法从头读到尾，核对列数（csv-shape.js 的判定依赖行的先后）。编码、引号、列错位、文件中途变化都以这里为准。
  //   返回 { accepted, shape, checksum } 或 { accepted, misaligned | failure }：accepted 为通过核对的数据行数；
  //   checksum 为读到的全部原文的 CRC-32，协调线程据此核对切块时读到的是同一份内容。
  async function checkShape({ shapeId, filePath }) {
    // 只有这一件事要用到整份读取的代码（会带进 SheetJS），用到时才加载。
    const { streamMergeInputFile } = require('../toolbox-merge-io');
    const { createCsvShapeCheck } = require('../../backend/table-file-processing/csv-shape');
    const progress = { stopAfter: Infinity };
    shapes.set(shapeId, progress);
    let check = null;
    let accepted = 0;
    let misaligned = null;
    let checksum = 0;
    const enough = { get cancelled() { return token.cancelled || misaligned !== null || accepted >= progress.stopAfter; } };
    try {
      await streamMergeInputFile(filePath, {
        cancelToken: enough,
        afterBatch: () => {}, // 只为与单线程引擎用同样的分段：同一段里有几处错时，报哪一处取决于分段
        readerOptions: { ...READER_OPTIONS, csvOnSourceBytes: (bytes) => { checksum = zlib.crc32(bytes, checksum); } },
        isExtraMeaningfulRow: hasContentBeyondMatchText,
        onSheetHeader: (info) => {
          check = createCsvShapeCheck({
            headerWidth: info.rawHeaderCells.length, amountColumns: compiled.amountColumns, keyColumns: compiled.keyColumns
          });
        },
        onDataRow: (row) => {
          misaligned = check.addRow(row.cells, row.rowIndex, row.quotedColumns);
          if (!misaligned) accepted += 1;
        }
      });
      return { result: { accepted, shape: check.finish(), checksum } };
    } catch (error) {
      if (misaligned) return { result: { accepted, misaligned } };
      if (accepted >= progress.stopAfter) return { result: { accepted } };
      return { result: { accepted, failure: describeError(error) } };
    } finally {
      shapes.delete(shapeId);
    }
  }

  // 只要核对完前 afterRows 行就够了：后面的行不会再影响结果。
  function stopShape({ shapeId, afterRows }) {
    const progress = shapes.get(shapeId);
    if (progress) progress.stopAfter = afterRows;
  }

  async function verifySheet({ filePath, sheetIndex }) {
    const pass = await openToolboxXlsxPass(filePath, { cancelToken: token });
    try {
      return { result: await scanGeneratedSheet(pass, pass.sheets[sheetIndex], { cancelToken: token }) };
    } finally {
      await pass.close();
    }
  }

  // 改动共用状态（样式进度、各块数据）的消息严格按收到的先后逐个处理；整份核对与回读各做各的，与它们交错。
  const ORDERED = Object.freeze({
    setup, source: openSource, sheet: openSheet, chunk: processChunk, redo: redoChunk, 'pivot-rows': listPivotRows, 'skip-pivots': skipPivots,
    render: renderChunk, 'close-source': closeSource
  });
  const INDEPENDENT = Object.freeze({ shape: checkShape, 'stop-shape': stopShape, verify: verifySheet });
  let previous = Promise.resolve();

  return {
    // 返回 { result, transfer }。
    handle(message) {
      const run = async (handler) => (await handler(message)) || { result: null };
      if (Object.hasOwn(INDEPENDENT, message.type)) return run(INDEPENDENT[message.type]);
      const current = previous.then(() => run(ORDERED[message.type]));
      previous = current.catch(() => {});
      return current;
    }
  };
}

// 在 port 上应答：收到 { id, message }，处理后回 { id, result } 或 { id, error }。
function serveChunkProcessor(port, options) {
  const processor = createChunkProcessor(options);
  // 收到的内容还原不出来（多半是内存不够）：答复不了是哪一次，关掉端口，协调线程按线程退出处理。
  port.on('messageerror', () => port.close());
  port.on('message', ({ id, message }) => {
    processor.handle(message).then(
      ({ result, transfer }) => port.postMessage({ id, result }, transfer || []),
      (error) => port.postMessage({ id, error: describeError(error) })
    );
  });
}

module.exports = { NUMBERED, REGISTERED, createChunkProcessor, serveChunkProcessor };
