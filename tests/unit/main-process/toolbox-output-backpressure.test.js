'use strict';

// 工具箱导出 / 合并的写出反压：读取器的批边界钩子、输出流的只计量模式与水位等待、导出结果不变。

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const test = require('node:test');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { installBoundedWorkbookStreams } = require('../../../src/main-process/bounded-workbook-streams');
const {
  OUTPUT_BACKPRESSURE_HIGH_WATER_BYTES,
  OUTPUT_BACKPRESSURE_LOW_WATER_BYTES,
  OUTPUT_BACKPRESSURE_MAX_ROW_CHARS,
  createOutputBackpressureHook,
  createToolboxOutputWriter
} = require('../../../src/main-process/toolbox-output-writer');
const { exportToolboxFilter, exportToolboxMultiFilters } = require('../../../src/main-process/toolbox-format-operations');
const { mergeToolboxFilesToXlsx } = require('../../../src/main-process/toolbox-merge-io');
const { openToolboxBiff8Pass, openToolboxCsvPass } = require('../../../src/backend/toolbox-format');
const { scanXlsxSheet } = require('../../../src/backend/xlsx/xlsx-sheet-scanner');
const { SourceStyleRegistry } = require('../../../src/backend/xlsx/style-registry');

const tempDirs = [];
test.after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-output-backpressure-'));
  tempDirs.push(dir);
  return dir;
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readSheets(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  return workbook.worksheets.map((sheet) => ({
    name: sheet.name,
    rows: sheet.getSheetValues().slice(1).map((row) => (row || []).slice(1))
  }));
}

// ── 输出流：只计量、等待回落、合并写入 ──────────────────────────────────────────
function streamFixture(options) {
  const callbacks = [];
  const chunks = [];
  const sink = new Writable({ highWaterMark: 32, write(chunk, _encoding, callback) { chunks.push(chunk); callbacks.push(callback); } });
  const zip = new EventEmitter();
  zip.append = (source) => source.pipe(sink);
  const writer = { stream: new EventEmitter(), zip, _openStream() {} };
  const flow = installBoundedWorkbookStreams(writer, { maxInFlightBytes: 512, maxSingleRecordBytes: 256, highWaterMark: 32, ...options });
  return { writer, flow, sink, callbacks, chunks };
}
async function releaseAll(callbacks) {
  for (let round = 0; round < 50; round += 1) {
    while (callbacks.length) callbacks.shift()();
    // eslint-disable-next-line no-await-in-loop
    await tick();
  }
}

test('只计量模式：超过预算不抛错，waitBelow 等到未写入量回落到指定值', async () => {
  const { writer, flow, sink, callbacks } = streamFixture({ rejectOverBudget: false });
  const stream = writer._openStream('sheet.xml');
  assert.doesNotThrow(() => stream.write(Buffer.alloc(300)), '单条超过 maxSingleRecordBytes 也不拒绝');
  for (let n = 0; n < 4; n += 1) stream.write(Buffer.alloc(200));
  assert.equal(flow.snapshot().pendingBytes, 1100, '超过 maxInFlightBytes 也不拒绝');
  await flow.waitBelow(1100);
  let reached = false;
  const waiting = flow.waitBelow(250).then(() => { reached = true; });
  await tick();
  assert.equal(reached, false, '下游没有取走数据时保持等待');
  while (!reached) {
    assert.ok(callbacks.length > 0, '等待期间下游应当有可完成的写入');
    callbacks.shift()();
    // eslint-disable-next-line no-await-in-loop
    await tick();
    if (!reached) assert.ok(flow.snapshot().pendingBytes > 250);
  }
  await waiting;
  assert.ok(flow.snapshot().pendingBytes <= 250);
  assert.equal(flow.snapshot().peakPendingBytes, 1100);
  await releaseAll(callbacks);
  stream.end();
  await tick();
  sink.destroy();
});

test('只计量模式：等待期间下游出错，waitBelow 以该错误失败，后续写入抛同一错误', async () => {
  const { writer, flow, sink } = streamFixture({ rejectOverBudget: false });
  const stream = writer._openStream('sheet.xml');
  stream.write(Buffer.alloc(400));
  stream.write(Buffer.alloc(400));
  const waiting = flow.waitBelow(0);
  writer.zip.emit('error', Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  await assert.rejects(waiting, { code: 'ENOSPC' });
  await assert.rejects(flow.waitBelow(0), { code: 'ENOSPC' });
  assert.throws(() => stream.write(Buffer.alloc(1)), { code: 'ENOSPC' });
  flow.abort();
  sink.destroy();
});

test('合并写入：连续文本攒够长度才交给下游，字节顺序与逐条写入相同，end 交出余量', async () => {
  const { writer, flow, sink, callbacks, chunks } = streamFixture({ rejectOverBudget: false, coalesceChars: 16 });
  const stream = writer._openStream('sheet.xml');
  const expected = [];
  const text = (value) => { stream.write(value); expected.push(Buffer.from(value)); };
  text('<r>一</r>');
  assert.equal(flow.snapshot().pendingBytes, 0, '未攒够时不向下游写入');
  text('<r>二二</r>');
  text('<r>3</r>');
  assert.ok(flow.snapshot().pendingBytes > 0, '攒够后整块交出');
  text('<r>4</r>');
  // 非文本写入（ExcelJS 的 StringBuf、Buffer）先把攒着的文本交出去再写，顺序不乱。
  stream.write({ toBuffer: () => Buffer.from('<buf/>') });
  expected.push(Buffer.from('<buf/>'));
  stream.write(Buffer.from('<raw/>'));
  expected.push(Buffer.from('<raw/>'));
  text('<tail/>');
  stream.end();
  await releaseAll(callbacks);
  assert.equal(Buffer.concat(chunks).toString('utf8'), Buffer.concat(expected).toString('utf8'));
  assert.equal(flow.snapshot().pendingBytes, 0);
  sink.destroy();
});

test('合并写入：drain 先交出攒着的文本再等待', async () => {
  const { writer, flow, sink, callbacks, chunks } = streamFixture({ rejectOverBudget: false, coalesceChars: 1024 });
  const stream = writer._openStream('sheet.xml');
  stream.write('<r/>');
  const drained = flow.drain();
  await releaseAll(callbacks);
  await drained;
  assert.equal(Buffer.concat(chunks).toString('utf8'), '<r/>');
  stream.end();
  await tick();
  sink.destroy();
});

// ── 钩子：没有输出超过高水位时不等待 ────────────────────────────────────────────
test('批边界钩子：未超过高水位返回 undefined；超过的输出各自等到低水位', async () => {
  assert.ok(OUTPUT_BACKPRESSURE_LOW_WATER_BYTES < OUTPUT_BACKPRESSURE_HIGH_WATER_BYTES);
  const waits = [];
  const fake = (name, pending) => ({
    name,
    pendingOutputBytes: pending,
    waitOutputBelow: async (limit) => { waits.push([name, limit]); }
  });
  const writers = [fake('a', 100), fake('b', 101), fake('c', 500), null, { name: 'no-flow' }];
  const hook = createOutputBackpressureHook(() => writers, { highWaterBytes: 100, lowWaterBytes: 10 });
  const waiting = hook();
  assert.ok(waiting && typeof waiting.then === 'function');
  await waiting;
  assert.deepEqual(waits, [['b', 10], ['c', 10]]);
  writers.forEach((writer) => { if (writer && 'pendingOutputBytes' in writer) writer.pendingOutputBytes = 100; });
  assert.equal(hook(), undefined);
  assert.equal(createOutputBackpressureHook(() => [])(), undefined);
});

// ── 写出器：边写边等，未写入量有界，结果与不开启时一致 ─────────────────────────────
function plainCell(columnIndex, outputValue) {
  return { isExplicitCell: true, columnIndex, outputValue };
}
const WIDE_TEXT = '交易摘要说明文字'.repeat(12);
function emitBatches(writer, { batches, rowsPerBatch, hook }) {
  return (async () => {
    let waited = 0;
    let seq = 0;
    for (let batch = 0; batch < batches; batch += 1) {
      for (let n = 0; n < rowsPerBatch; n += 1) {
        seq += 1;
        writer.emitRow({ cells: [plainCell(0, String(seq)), plainCell(1, WIDE_TEXT), plainCell(2, WIDE_TEXT)] });
      }
      const waiting = hook ? hook() : undefined;
      if (waiting) {
        waited += 1;
        // eslint-disable-next-line no-await-in-loop
        await waiting;
      }
    }
    return { waited, rows: seq };
  })();
}

test('写出器开启反压：批间等待使未写入量不超过高水位加一批，输出与不开启时逐格相同', async () => {
  const dir = tempDir();
  const options = (name, extra) => ({
    savePath: path.join(dir, name),
    normalizedHeaders: ['序号', '摘要一', '摘要二'],
    rawHeaderCells: [plainCell(0, '序号'), plainCell(1, '摘要一'), plainCell(2, '摘要二')],
    sourceRegistryResolver: new Map(),
    // 分成三个 Sheet：换页时上一页的输出流结束，攒着的文本须先交出。
    maxRowsPerSheet: 25000,
    ...extra
  });
  // 每批约 2000 行 × 约 650 字节 ≈ 1.3 MB 的工作表 XML，共约 40 MB。
  const shape = { batches: 30, rowsPerBatch: 2000 };

  const plain = createToolboxOutputWriter(options('plain.xlsx'));
  assert.equal(plain.pendingOutputBytes, 0, '未开启时不计量');
  await plain.waitOutputBelow(0);
  await emitBatches(plain, shape);
  const plainResult = await plain.commitAndValidate();

  const writer = createToolboxOutputWriter(options('backpressure.xlsx', { outputBackpressure: true }));
  const hook = createOutputBackpressureHook(() => [writer]);
  const summary = await emitBatches(writer, { ...shape, hook });
  assert.ok(summary.waited >= 1, '输出超过高水位时至少等待过一次');
  const peak = writer.bufferStats.peakPendingBytes;
  assert.ok(peak > OUTPUT_BACKPRESSURE_HIGH_WATER_BYTES, `应当触及高水位，实际峰值 ${peak}`);
  assert.ok(peak < OUTPUT_BACKPRESSURE_HIGH_WATER_BYTES + 3 * 1024 ** 2, `峰值应不超过高水位加一批，实际 ${peak}`);
  const result = await writer.commitAndValidate();

  assert.deepEqual([result.dataRowCount, result.sheetCount], [plainResult.dataRowCount, plainResult.sheetCount]);
  assert.equal(result.sheetCount, 3);
  assert.equal(result.dataRowCount, summary.rows);
  assert.deepEqual(await readSheets(result.filePath), await readSheets(plainResult.filePath));
});

test('写出器开启反压后仍是同步 emitRow：一批内超过有界模式的预算也不拒绝', async () => {
  const dir = tempDir();
  const writer = createToolboxOutputWriter({
    savePath: path.join(dir, 'burst.xlsx'),
    normalizedHeaders: ['序号', '摘要'],
    rawHeaderCells: [plainCell(0, '序号'), plainCell(1, '摘要')],
    sourceRegistryResolver: new Map(),
    outputBackpressure: true
  });
  // 不让出事件循环连续写约 12 MB，超过有界模式默认的 8 MiB 在途预算。
  for (let seq = 1; seq <= 30000; seq += 1) writer.emitRow({ cells: [plainCell(0, String(seq)), plainCell(1, WIDE_TEXT)] });
  assert.ok(writer.pendingOutputBytes > 8 * 1024 ** 2);
  await writer.waitOutputBelow(OUTPUT_BACKPRESSURE_LOW_WATER_BYTES);
  assert.ok(writer.pendingOutputBytes <= OUTPUT_BACKPRESSURE_LOW_WATER_BYTES);
  const result = await writer.commitAndValidate();
  assert.equal(result.dataRowCount, 30000);
});

// ── 读取器的批边界钩子 ───────────────────────────────────────────────────────
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
function sheetXml(rowCount) {
  let rows = '';
  for (let r = 1; r <= rowCount; r += 1) rows += `<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="B${r}" t="inlineStr"><is><t>行${r}</t></is></c></row>`;
  return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${NS}"><sheetData>${rows}</sheetData></worksheet>`;
}
async function scanXlsx(xml, chunkSize, extra = {}) {
  const bytes = Buffer.from(xml, 'utf8');
  const chunks = [];
  for (let index = 0; index < bytes.length; index += chunkSize) chunks.push(bytes.subarray(index, index + chunkSize));
  const registry = new SourceStyleRegistry('after-batch-test');
  registry.bindXf(0, {});
  const rows = [];
  const summary = await scanXlsxSheet({
    zip: { openReadStream(_entry, callback) { callback(null, extra.makeStream ? extra.makeStream(chunks) : Readable.from(chunks)); } },
    sheetEntry: { fileName: 'xl/worksheets/sheet1.xml' },
    sheet: { name: 'S', sheetIndex: 0, state: 'visible' },
    sourceFile: 'fixture.xlsx',
    sourceRegistry: registry,
    sharedStrings: extra.sharedStrings || [],
    onRow: (row) => {
      rows.push(extra.keepRows === false ? null : row.cells.map((cell) => cell.rawLexicalValue));
      if (extra.onRowSeen) extra.onRowSeen(rows.length);
      if (extra.onRow) extra.onRow(row, registry);
    },
    ...(extra.afterBatch ? { afterBatch: extra.afterBatch } : {})
  });
  return { summary: { rowCount: summary.rowCount, explicitCellCount: summary.explicitCellCount }, rows, chunkCount: chunks.length };
}

test('XLSX 扫描：每个解压块后调用钩子；返回 Promise 时暂停到它完成，返回空值时不暂停，结果不变', async () => {
  const xml = sheetXml(400);
  const baseline = await scanXlsx(xml, 512);
  let seen = 0;
  const deltas = [];
  let calls = 0;
  const waited = await scanXlsx(xml, 512, {
    onRowSeen: (count) => { seen = count; },
    afterBatch: () => {
      calls += 1;
      if (calls % 2 === 0) return undefined;
      const before = seen;
      return sleep(1).then(() => { deltas.push(seen - before); });
    }
  });
  assert.equal(calls, waited.chunkCount, '每个解压块调用一次');
  assert.ok(deltas.length >= 10);
  assert.ok(deltas.every((delta) => delta === 0), '钩子等待期间不应有新行回调');
  assert.deepEqual(waited.rows, baseline.rows);
  assert.deepEqual(waited.summary, baseline.summary);
  assert.equal(waited.summary.rowCount, 400);
});

test('XLSX 扫描：钩子同步抛错或 Promise 拒绝都使扫描以该错误失败', async () => {
  const xml = sheetXml(200);
  const boom = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  await assert.rejects(scanXlsx(xml, 256, { afterBatch: () => { throw boom; } }), { code: 'ENOSPC' });
  let calls = 0;
  await assert.rejects(scanXlsx(xml, 256, { afterBatch: () => { calls += 1; return calls === 3 ? Promise.reject(boom) : undefined; } }), { code: 'ENOSPC' });
  assert.equal(calls, 3, '失败后不再读取后续块');
});

test('XLSX 扫描：一个解压块内部按小段调用钩子，块内也能暂停、失败，结果与整块处理相同', async () => {
  const xml = sheetXml(400);
  const bytes = Buffer.byteLength(xml, 'utf8');
  const baseline = await scanXlsx(xml, bytes);
  assert.equal(baseline.chunkCount, 1);
  let seen = 0;
  let calls = 0;
  const seenAtCall = [];
  const deltas = [];
  const waited = await scanXlsx(xml, bytes, {
    onRowSeen: (count) => { seen = count; },
    afterBatch: () => {
      calls += 1;
      seenAtCall.push(seen);
      if (calls % 3 !== 0) return undefined;
      const before = seen;
      return sleep(1).then(() => { deltas.push(seen - before); });
    }
  });
  assert.equal(calls, Math.ceil(bytes / 1024), '每 1024 字节的工作表 XML 调用一次');
  assert.ok(calls > 20);
  // 两次调用之间交付的行数有界（每行约 80 字节），不再是整块 400 行。
  const steps = seenAtCall.map((count, index) => count - (index ? seenAtCall[index - 1] : 0));
  assert.ok(Math.max(...steps) <= 20, `两次钩子之间最多 ${Math.max(...steps)} 行`);
  assert.ok(deltas.length >= 5 && deltas.every((delta) => delta === 0), '块内等待期间不应有新行回调');
  assert.deepEqual(waited.rows, baseline.rows);
  assert.deepEqual(waited.summary, baseline.summary);

  // 流在块内等待期间已经结束：仍处理完余下的小段再收尾。
  const drained = await scanXlsx(xml, bytes, { makeStream: drainedStream, afterBatch: () => sleep(1) });
  assert.deepEqual(drained.rows, baseline.rows);

  // 块内的钩子拒绝或同步抛错：扫描以该错误失败，不再处理余下的小段。
  const boom = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  for (const failing of [() => Promise.reject(boom), () => { throw boom; }]) {
    let failCalls = 0;
    let rowsAtFailure = 0;
    let rowsSeen = 0;
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(scanXlsx(xml, bytes, {
      onRowSeen: (count) => { rowsSeen = count; },
      afterBatch: () => { failCalls += 1; if (failCalls === 5) { rowsAtFailure = rowsSeen; return failing(); } return undefined; }
    }), { code: 'ENOSPC' });
    assert.equal(failCalls, 5);
    assert.equal(rowsSeen, rowsAtFailure, '失败后不再交付新行');
    assert.ok(rowsSeen < 400);
  }
});

test('XLSX 共享字符串密集的工作表：很短的引用展开成长文本，未写出量仍被水位限制', async () => {
  // 300 行 × 6 格都引用同一段 3 万字的共享字符串：工作表 XML 只有约 50 KB，写出时展开成约 160 MiB 文本。
  //   这里用 60 行（约 32 MiB）；按整个解压块检查时第一次检查前会全部积压。
  const long = '长'.repeat(30000);
  const ROWS = 60;
  const COLUMNS = 6;
  const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
  let body = '<row r="1">' + letters.map((letter, index) => `<c r="${letter}1" t="inlineStr"><is><t>c${index + 1}</t></is></c>`).join('') + '</row>';
  for (let r = 2; r <= ROWS + 1; r += 1) body += `<row r="${r}">${letters.map((letter) => `<c r="${letter}${r}" t="s"><v>0</v></c>`).join('')}</row>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${NS}"><sheetData>${body}</sheetData></worksheet>`;
  const high = 2 * 1024 * 1024;
  let writer = null;
  let peak = 0;
  const hook = createOutputBackpressureHook(() => (writer ? [writer] : []), { highWaterBytes: high, lowWaterBytes: 512 * 1024 });
  await scanXlsx(xml, Buffer.byteLength(xml, 'utf8'), {
    sharedStrings: [long],
    keepRows: false,
    onRow: (row, registry) => {
      if (!writer) {
        writer = createToolboxOutputWriter({
          savePath: path.join(tempDir(), 'dense-out.xlsx'), normalizedHeaders: letters.map((_, index) => `c${index + 1}`), rawHeaderCells: [],
          sourceRegistryResolver: () => registry, outputBackpressure: true
        });
        return;
      }
      writer.emitRow(row);
      peak = Math.max(peak, writer.pendingOutputBytes);
    },
    afterBatch: hook
  });
  const result = await writer.commitAndValidate();
  assert.equal(result.dataRowCount, ROWS);
  // 1024 字节的工作表 XML 至多约 40 个引用，每个展开约 90 KB。
  const sliceBytes = 40 * 30000 * 3;
  assert.ok(peak > high, `夹具应当真的越过高水位：${peak}`);
  assert.ok(peak <= high + 2 * sliceBytes, `未写出量峰值 ${peak} 应不超过高水位加两段（${high + 2 * sliceBytes}）`);
});

test('写出反压下的单行上限：文本总量超过上限的行在写出前被拒绝；未开启反压时不限制', async () => {
  const dir = tempDir();
  const options = (name, extra) => ({
    savePath: path.join(dir, name), normalizedHeaders: ['a', 'b', 'c'], rawHeaderCells: [], sourceRegistryResolver: new Map(), ...extra
  });
  const text = '长'.repeat(400);
  const within = { cells: [plainCell(0, text), plainCell(1, text), plainCell(2, 12345)] };
  const wide = { cells: [plainCell(0, text), plainCell(1, text), plainCell(2, text)] };

  const limited = createToolboxOutputWriter(options('limited.xlsx', { outputBackpressure: true, maxRowChars: 1000 }));
  limited.emitRow(within);
  assert.throws(() => limited.emitRow(wide), (error) => {
    assert.equal(error.code, 'TOOLBOX_OUTPUT_ROW_LIMIT');
    assert.equal(error.name, 'ToolboxOutputValidationError');
    assert.match(error.message, /单行内容超过工具箱的写出上限/);
    assert.ok(error.detailLines.some((line) => line === '单行文本上限：1000 字符'));
    assert.equal(JSON.stringify([error.message, error.detailLines]).includes('长长'), false, '错误里不带单元格内容');
    return true;
  });
  assert.equal(limited.dataRowCount, 1, '超限的行没有进入输出');
  await limited.abort();

  const unlimited = createToolboxOutputWriter(options('unlimited.xlsx', { maxRowChars: 1000 }));
  unlimited.emitRow(wide);
  assert.equal((await unlimited.commitAndValidate()).dataRowCount, 1);

  // 表头是每个 Sheet 都要同步写出的一整行：超限时在创建输出流之前拒绝，不留下半个文件。
  const wideHeaders = [text, text, text];
  const headerPath = path.join(dir, 'header.xlsx');
  assert.throws(() => createToolboxOutputWriter(options('header.xlsx', {
    normalizedHeaders: wideHeaders, rawHeaderCells: wideHeaders.map((value, index) => ({ ...plainCell(index, value), sourceFile: 'source.csv', sourceSheet: 'CSV' })),
    outputBackpressure: true, maxRowChars: 1000
  })), (error) => {
    assert.equal(error.code, 'TOOLBOX_OUTPUT_ROW_LIMIT');
    assert.deepEqual(error.detailLines, ['单行文本上限：1000 字符', '来源：source.csv', 'Sheet：CSV', '位置：表头第 3 列']);
    return true;
  });
  assert.equal(fs.existsSync(headerPath), false, '超限的表头不创建输出文件');
  const plainHeader = createToolboxOutputWriter(options('header-plain.xlsx', { normalizedHeaders: wideHeaders, maxRowChars: 1000 }));
  assert.equal((await plainHeader.commitAndValidate()).dataRowCount, 0);

  assert.equal(OUTPUT_BACKPRESSURE_MAX_ROW_CHARS, 4 * 1024 ** 2);
  assert.throws(() => createToolboxOutputWriter(options('bad.xlsx', { outputBackpressure: true, maxRowChars: 0 })), TypeError);
});

test('XLSX 宽行：一行很多单元格引用同一段长文本时，上限内的行使未写出量不超过高水位加一行，超过上限的行被拒绝', async () => {
  const long = '长'.repeat(30000);
  const columnName = (index) => {
    let value = index + 1;
    let name = '';
    while (value > 0) { name = String.fromCharCode(65 + ((value - 1) % 26)) + name; value = Math.floor((value - 1) / 26); }
    return name;
  };
  // 每行的工作表 XML 只有几 KB（跨好几个 1024 字节的分段），写出时展开成几 MiB 到十几 MiB。
  const sheet = (columns, rows) => {
    let body = '<row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row>';
    for (let r = 2; r <= rows + 1; r += 1) {
      body += `<row r="${r}">`;
      for (let c = 0; c < columns; c += 1) body += `<c r="${columnName(c)}${r}" t="s"><v>0</v></c>`;
      body += '</row>';
    }
    return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${NS}"><sheetData>${body}</sheetData></worksheet>`;
  };
  const run = async (columns, rows) => {
    const xml = sheet(columns, rows);
    let writer = null;
    let peak = 0;
    const hook = createOutputBackpressureHook(() => (writer ? [writer] : []), { highWaterBytes: 1024 * 1024, lowWaterBytes: 256 * 1024 });
    try {
      await scanXlsx(xml, Buffer.byteLength(xml, 'utf8'), {
        sharedStrings: [long],
        keepRows: false,
        onRow: (row, registry) => {
          if (!writer) {
            writer = createToolboxOutputWriter({
              savePath: path.join(tempDir(), 'wide-row.xlsx'), normalizedHeaders: Array.from({ length: columns }, (_, index) => `c${index + 1}`),
              rawHeaderCells: [], sourceRegistryResolver: () => registry, outputBackpressure: true
            });
            return;
          }
          writer.emitRow(row);
          peak = Math.max(peak, writer.pendingOutputBytes);
        },
        afterBatch: hook
      });
    } catch (error) {
      await writer.abort();
      return { error, peak, rows: writer.dataRowCount };
    }
    const result = await writer.commitAndValidate();
    return { peak, rows: result.dataRowCount };
  };
  // 100 列 × 3 万字 = 300 万字符（约 9 MiB），在上限内：每行之后都检查，积压不超过高水位加一行。
  const rowBytes = 100 * 30000 * 3;
  const allowed = await run(100, 6);
  assert.equal(allowed.error, undefined);
  assert.equal(allowed.rows, 6);
  assert.ok(allowed.peak > rowBytes, `夹具应当真的写出过一整行：${allowed.peak}`);
  assert.ok(allowed.peak <= 1024 * 1024 + rowBytes + 512 * 1024, `未写出量峰值 ${allowed.peak} 应不超过高水位加一行`);
  // 150 列 × 3 万字 = 450 万字符，超过 4 Mi 字符的上限：在拼出这一行之前拒绝。
  const rejected = await run(150, 3);
  assert.equal(rejected.error && rejected.error.code, 'TOOLBOX_OUTPUT_ROW_LIMIT');
  assert.equal(rejected.rows, 0);
  assert.equal(rejected.peak, 0);
});

// 所有块与结束标记都已在缓冲里的流：读走最后一块时流即宣告结束，pause 挡不住随后的 end。
function drainedStream(chunks) {
  const stream = new Readable({ read() {} });
  for (const chunk of chunks) stream.push(chunk);
  stream.push(null);
  return stream;
}

test('XLSX 扫描：最后一块的钩子还没完成时流已结束，扫描等钩子完成才结束，钩子拒绝则扫描失败', async () => {
  const xml = sheetXml(200);
  const baseline = await scanXlsx(xml, 256);
  let calls = 0;
  let lastHookDone = false;
  const waited = await scanXlsx(xml, 256, {
    makeStream: drainedStream,
    afterBatch: () => {
      calls += 1;
      const mine = calls;
      return sleep(5).then(() => { if (mine === baseline.chunkCount) lastHookDone = true; });
    }
  });
  assert.equal(calls, baseline.chunkCount);
  assert.equal(lastHookDone, true, '扫描结束时最后一块的钩子已经完成');
  assert.deepEqual(waited.rows, baseline.rows);
  assert.deepEqual(waited.summary, baseline.summary);

  const boom = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  let rejectCalls = 0;
  await assert.rejects(scanXlsx(xml, 256, {
    makeStream: drainedStream,
    afterBatch: () => {
      rejectCalls += 1;
      return rejectCalls === baseline.chunkCount ? sleep(5).then(() => { throw boom; }) : undefined;
    }
  }), { code: 'ENOSPC' });
  assert.equal(rejectCalls, baseline.chunkCount, '拒绝发生在最后一块的钩子里');
});

test('XLS 宽行导出：很多单元格引用同一段长文本时，未写出量仍被水位限制，不随行数累积', async () => {
  // 60 行 × 250 格、每格 255 字（SheetJS 写 BIFF8 时单格最多 255 字）：写出共约 11 MiB 文本；
  //   按固定 2000 行成批时第一次检查前会全部积压。
  const dir = tempDir();
  const filePath = path.join(dir, 'wide.xls');
  const long = '长'.repeat(255);
  const COLUMNS = 250;
  const ROWS = 60;
  const data = [['序号', ...Array.from({ length: COLUMNS }, (_, column) => 'c' + (column + 1))]];
  for (let seq = 1; seq <= ROWS; seq += 1) data.push([seq, ...Array.from({ length: COLUMNS }, () => long)]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(data), 'Data');
  XLSX.writeFile(workbook, filePath, { bookType: 'biff8' });

  const pass = await openToolboxBiff8Pass(filePath);
  const writer = createToolboxOutputWriter({
    savePath: path.join(dir, 'wide-out.xlsx'), normalizedHeaders: data[0], rawHeaderCells: [],
    sourceRegistryResolver: () => pass.sourceRegistry, outputBackpressure: true
  });
  const high = 2 * 1024 * 1024;
  const hook = createOutputBackpressureHook(() => [writer], { highWaterBytes: high, lowWaterBytes: 512 * 1024 });
  let peak = 0;
  let header = true;
  try {
    await pass.scanSheet(0, {
      onRow: (row) => {
        if (header) { header = false; return; }
        writer.emitRow(row);
        peak = Math.max(peak, writer.pendingOutputBytes);
      },
      afterBatch: hook
    });
    const result = await writer.commitAndValidate();
    assert.equal(result.dataRowCount, ROWS);
  } finally { await pass.close(); }
  const rowBytes = COLUMNS * 255 * 3;
  assert.ok(peak > high, '夹具应当真的越过高水位：' + peak);
  assert.ok(peak <= high + 2 * rowBytes, `未写出量峰值 ${peak} 应不超过高水位加两行（${high + 2 * rowBytes}）`);
});

function createXls(dir, rowCount) {
  const filePath = path.join(dir, `rows-${rowCount}.xls`);
  const data = [['序号', '分组']];
  for (let seq = 1; seq <= rowCount; seq += 1) data.push([seq, seq % 2 ? '甲' : '乙']);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(data), 'Data');
  XLSX.writeFile(workbook, filePath, { bookType: 'biff8' });
  return filePath;
}

test('XLS 扫描：每张表的每一行之后都调用钩子并等待（许多小工作表的工作簿）', async () => {
  const filePath = path.join(tempDir(), 'small-sheets.xls');
  const workbook = XLSX.utils.book_new();
  for (let sheet = 1; sheet <= 3; sheet += 1) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['序号'], [sheet], [sheet + 10]]), `S${sheet}`);
  }
  XLSX.writeFile(workbook, filePath, { bookType: 'biff8' });
  const pass = await openToolboxBiff8Pass(filePath);
  try {
    let rowsSeen = 0;
    const seenAtCall = [];
    let waitedRows = null;
    for (let sheet = 0; sheet < 3; sheet += 1) {
      // eslint-disable-next-line no-await-in-loop
      await pass.scanSheet(sheet, {
        onRow: () => { rowsSeen += 1; },
        afterBatch: () => {
          seenAtCall.push(rowsSeen);
          if (seenAtCall.length !== 3) return undefined;
          return sleep(1).then(() => { waitedRows = rowsSeen; });
        }
      });
      if (sheet === 0) assert.equal(waitedRows, 3, '第一张表的扫描等到最后一行的钩子完成才结束');
    }
    assert.deepEqual(seenAtCall, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const boom = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    await assert.rejects(pass.scanSheet(0, { afterBatch: () => Promise.reject(boom) }), { code: 'ENOSPC' });
  } finally { await pass.close(); }
});

test('XLS 扫描：没有钩子时仍同步返回；有钩子时每行之后调用并等待，结果相同', async () => {
  const filePath = createXls(tempDir(), 4500);
  const collect = async (extra = {}) => {
    const pass = await openToolboxBiff8Pass(filePath);
    const rows = [];
    try {
      const returned = pass.scanSheet(0, { onRow: (row) => { rows.push(row.cells.map((cell) => cell.rawLexicalValue)); }, ...extra });
      const isPromise = !!returned && typeof returned.then === 'function';
      const summary = await returned;
      return { rows, isPromise, rowCount: summary.rowCount, pass };
    } finally { await pass.close(); }
  };
  const baseline = await collect();
  assert.equal(baseline.isPromise, false, '没有钩子时保持同步扫描');
  assert.equal(baseline.rowCount, 4501);

  const seenAtCall = [];
  let rowsSeen = 0;
  const pass = await openToolboxBiff8Pass(filePath);
  const rows = [];
  const scanning = pass.scanSheet(0, {
    onRow: (row) => { rowsSeen += 1; rows.push(row.cells.map((cell) => cell.rawLexicalValue)); },
    afterBatch: () => {
      seenAtCall.push(rowsSeen);
      if (seenAtCall.length === 2000) return sleep(1).then(() => { assert.equal(rowsSeen, 2000, '等待期间不应有新行回调'); });
      return undefined;
    }
  });
  assert.equal(typeof scanning.then, 'function');
  assert.throws(() => pass.scanSheet(0, {}), /不允许并发扫描/, '异步扫描未结束前仍占用 pass');
  const summary = await scanning;
  // 行宽没有上界（很多单元格可引用同一段长文本），所以不按固定行数成批：每行之后检查一次。
  assert.deepEqual(seenAtCall, Array.from({ length: 4501 }, (_, index) => index + 1));
  assert.equal(summary.rowCount, 4501);
  assert.deepEqual(rows, baseline.rows);
  assert.doesNotThrow(() => pass.scanSheet(0, {}), '结束后可再次扫描');

  const boom = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  await assert.rejects(pass.scanSheet(0, { afterBatch: () => Promise.reject(boom) }), { code: 'ENOSPC' });
  assert.doesNotThrow(() => pass.scanSheet(0, {}), '钩子失败后释放扫描占用');
  await pass.close();
});

test('CSV 整文件读取路径：每行之后调用钩子并等待', async () => {
  const filePath = path.join(tempDir(), 'materialized.csv');
  fs.writeFileSync(filePath, `H1,H2\n${'a,1\n'.repeat(4500)}`);
  // 低内存档上限内的 CSV 走整文件读取。
  const pass = await openToolboxCsvPass(filePath, { csvMaxSourceBytes: 1024 * 1024 });
  assert.equal(pass.streaming, false);
  let rowsSeen = 0;
  const seenAtCall = [];
  const summary = await pass.scanSheet(0, {
    onRow: () => { rowsSeen += 1; },
    afterBatch: () => {
      seenAtCall.push(rowsSeen);
      if (seenAtCall.length === 2000) return sleep(1).then(() => { assert.equal(rowsSeen, 2000); });
      return undefined;
    }
  });
  assert.deepEqual(seenAtCall, Array.from({ length: 4501 }, (_, index) => index + 1));
  assert.equal(summary.rowCount, 4501);
  pass.close();

  // 小文件：合并许多小文件时每个文件都检查，并等钩子完成。
  const small = path.join(tempDir(), 'small.csv');
  fs.writeFileSync(small, 'H1,H2\na,1\nb,2\n');
  const smallPass = await openToolboxCsvPass(small, { csvMaxSourceBytes: 1024 * 1024 });
  let smallRows = 0;
  let waitedAt = null;
  await smallPass.scanSheet(0, { onRow: () => { smallRows += 1; }, afterBatch: () => (smallRows === 3 ? sleep(1).then(() => { waitedAt = smallRows; }) : undefined) });
  assert.equal(waitedAt, 3);
  const boom = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  await assert.rejects(smallPass.scanSheet(0, { afterBatch: () => Promise.reject(boom) }), { code: 'ENOSPC' });
  smallPass.close();
});

// ── 导出 / 合并：开启反压与读取选项后结果不变 ─────────────────────────────────────
function writeCsv(filePath, rowCount, groupOf) {
  const lines = ['序号,分组,摘要'];
  for (let seq = 1; seq <= rowCount; seq += 1) lines.push(`${seq},${groupOf(seq)},${WIDE_TEXT}`);
  fs.writeFileSync(filePath, `${lines.join('\r\n')}\r\n`);
}

test('按字段值导出：输出超过高水位的分块读取 CSV，开启反压后命中行数、输入行数与内容同未开启', async () => {
  const dir = tempDir();
  const source = path.join(dir, 'source.csv');
  // 6 万行 × 约 300 字节 ≈ 18 MB，全部命中时工作表 XML 约 25 MB，超过高水位。
  writeCsv(source, 60000, () => '甲');
  const plain = await exportToolboxFilter({ filePath: source, field: '分组', values: ['甲'], savePath: path.join(dir, 'plain.xlsx') });
  const bounded = await exportToolboxFilter({
    filePath: source, field: '分组', values: ['甲'], savePath: path.join(dir, 'bounded.xlsx'), outputBackpressure: true
  });
  assert.deepEqual([bounded.matchedCount, bounded.inputDataRowCount], [plain.matchedCount, plain.inputDataRowCount]);
  assert.equal(bounded.matchedCount, 60000);
  assert.deepEqual(await readSheets(bounded.savePath), await readSheets(plain.savePath));
});

test('短行密集的 CSV：一块读取解析出几十万行，块内分段检查使未写出量不超过高水位太多', async () => {
  const dir = tempDir();
  const source = path.join(dir, 'dense.csv');
  const ROWS = 200000;
  fs.writeFileSync(source, 'H\n' + 'x\n'.repeat(ROWS)); // 约 400 KB，整个文件不到一块
  const pass = await openToolboxCsvPass(source, {});
  assert.equal(pass.streaming, true);
  let writer = null;
  let peak = 0;
  const hook = createOutputBackpressureHook(() => (writer ? [writer] : []));
  await pass.scanSheet(0, {
    onRow: (row) => {
      if (!writer) {
        writer = createToolboxOutputWriter({
          savePath: path.join(dir, 'dense.xlsx'), normalizedHeaders: ['H'], rawHeaderCells: [],
          sourceRegistryResolver: () => pass.sourceRegistry, outputBackpressure: true
        });
        return;
      }
      writer.emitRow(row);
      peak = Math.max(peak, writer.pendingOutputBytes);
    },
    afterBatch: hook
  });
  pass.close();
  const result = await writer.commitAndValidate();
  assert.equal(result.dataRowCount, ROWS);
  assert.ok(peak > OUTPUT_BACKPRESSURE_HIGH_WATER_BYTES, `夹具应当真的越过高水位：${peak}`);
  // 一段 16 Ki 字符至多约 8000 行，每行展开约 90 字节。
  assert.ok(peak <= OUTPUT_BACKPRESSURE_HIGH_WATER_BYTES + 2 * 1024 ** 2, `未写出量峰值 ${peak} 应不超过高水位加一段`);
});

test('多文件导出与合并：开启反压后各输出内容同未开启，字段不存在时仍整批失败并清理', async () => {
  const dir = tempDir();
  const source = path.join(dir, 'source.csv');
  writeCsv(source, 3000, (seq) => (seq % 3 === 0 ? '乙' : '甲'));
  const groups = (prefix) => [
    { field: '分组', values: ['甲'], savePath: path.join(dir, `${prefix}-a.xlsx`), fileName: 'a.xlsx' },
    { field: '分组', values: ['乙'], savePath: path.join(dir, `${prefix}-b.xlsx`), fileName: 'b.xlsx' },
    { field: '分组', values: ['不存在'], savePath: path.join(dir, `${prefix}-c.xlsx`), fileName: 'c.xlsx' }
  ];
  const plain = await exportToolboxMultiFilters({ filePath: source, groups: groups('plain') });
  const bounded = await exportToolboxMultiFilters({ filePath: source, groups: groups('bounded'), outputBackpressure: true });
  assert.deepEqual(bounded.files.map((file) => file.matchedCount), [2000, 1000, 0]);
  assert.deepEqual(bounded.files.map((file) => file.matchedCount), plain.files.map((file) => file.matchedCount));
  for (let index = 0; index < 3; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await readSheets(bounded.files[index].savePath), await readSheets(plain.files[index].savePath));
  }

  const failing = [groups('fail')[0], { field: '没有这一列', values: ['x'], savePath: path.join(dir, 'fail-x.xlsx'), fileName: 'x.xlsx' }];
  await assert.rejects(exportToolboxMultiFilters({ filePath: source, groups: failing, outputBackpressure: true }),
    { name: 'ToolboxSplitFieldNotFoundError' });
  assert.equal(fs.existsSync(failing[0].savePath), false, '失败后不留下半成品');

  const second = path.join(dir, 'second.csv');
  writeCsv(second, 500, () => '丙');
  const mergedPlain = await mergeToolboxFilesToXlsx({ filePaths: [source, second], savePath: path.join(dir, 'merged-plain.xlsx') });
  const mergedBounded = await mergeToolboxFilesToXlsx({
    filePaths: [source, second], savePath: path.join(dir, 'merged-bounded.xlsx'), outputBackpressure: true
  });
  assert.equal(mergedBounded.dataRowCount, 3500);
  assert.equal(mergedBounded.dataRowCount, mergedPlain.dataRowCount);
  assert.deepEqual(await readSheets(mergedBounded.filePath), await readSheets(mergedPlain.filePath));
});
