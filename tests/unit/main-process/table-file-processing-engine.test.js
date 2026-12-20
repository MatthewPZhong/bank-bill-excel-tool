'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { normalizeFlow } = require('../../../src/backend/table-file-processing/flow-config');
const { runFlow, inspectFileHeader } = require('../../../src/main-process/table-file-processing/engine');
const { summarizeRun } = require('../../../src/main-process/table-file-processing/service');

// 合成数据：币种、地区、金额、日期四列；金额与名称均为虚构。
const HEADERS = ['Currency', 'Region', 'Amount', 'Date'];
const day = (d) => new Date(Date.UTC(2026, 0, d));
async function writeWorkbook(filePath, sheets) {
  const workbook = new ExcelJS.Workbook();
  for (const [name, rows, headers = HEADERS] of sheets) {
    const sheet = workbook.addWorksheet(name);
    sheet.addRow(headers);
    for (const row of rows) sheet.addRow(row);
    sheet.getColumn(4).numFmt = 'yyyy-mm-dd';
  }
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}
async function readWorkbook(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  return workbook.worksheets.map((sheet) => {
    const rows = [];
    sheet.eachRow((row) => rows.push(row.values.slice(1)));
    return { name: sheet.name, rows };
  });
}
async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-processing-engine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'in');
  const output = path.join(dir, 'out');
  fs.mkdirSync(input);
  fs.mkdirSync(output);
  // 日期列在 xlsx 里是日期格式的数字，在 csv 里是文字；金额在 csv 里带千分位、括号负数和一个转不成数字的值。
  const first = await writeWorkbook(path.join(input, 'day-2.xlsx'), [['S1', [['USD', 'HK', 100.5, day(5)], ['HKD', 'HK', 20, day(6)], ['EUR', 'DE', 7, day(6)]]]]);
  const second = path.join(input, 'day-10.csv');
  fs.writeFileSync(second, 'Currency,Region,Amount,Date\nUSD,HK,"1,234.50",2026-01-05\nHKD,HK,(5),2026-01-08\nUSD,HK,abc,2026-01-05\n');
  return { dir, input, output, files: [first, second] };
}
const flowOf = (overrides = {}, config = {}) => normalizeFlow({
  name: '流水处理',
  chain: 'merge-split',
  ...overrides,
  config: {
    expectedHeaders: HEADERS,
    split: { mode: 'field', groups: [
      { fileName: 'USD', conditions: [{ field: 'Currency', values: 'USD' }] },
      { fileName: 'HKD', conditions: [{ field: 'Currency', values: 'HKD' }] }
    ] },
    output: { format: 'xlsx', fieldFormats: [] },
    pivots: [],
    ...config
  }
});
const run = (flow, filePaths, outputDir, extra = {}) => runFlow({ flow, filePaths, outputDir, runStamp: '20260107_090000', ...extra });
const summarize = (outputs) => outputs.map((item) => [item.fileName, item.kind, item.rowCount]);

test('xlsx 输出：字段格式转数字、转不成的保留文本并计数；数透 sheet 排在明细前；日期单元格按日期文字匹配分组', async (t) => {
  const { files, output } = await setup(t);
  const flow = flowOf({}, {
    alsoOutputMerged: true,
    split: { mode: 'field', groups: [
      { fileName: '五号', conditions: [{ field: 'Date', values: '2026-01-05' }] },
      { fileName: '六号', conditions: [{ field: 'Date', values: '2026-01-06' }] }
    ] },
    output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }] },
    pivots: [{ sheetName: '按币种', rowFields: ['Currency'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }, { field: 'Amount', agg: 'count' }], filters: [], totalRow: true }]
  });
  const result = await run(flow, files, output);

  assert.equal(path.basename(result.outputDir), '流水处理_20260107_090000');
  assert.deepEqual(fs.readdirSync(output), ['流水处理_20260107_090000'], '临时文件夹已改名，不留「处理中」');
  assert.deepEqual(summarize(result.outputs).sort(), [['五号.xlsx', 'group', 3], ['六号.xlsx', 'group', 2], ['流水处理.xlsx', 'merged', 6]]);
  assert.deepEqual(result.inputs.map((item) => [item.fileName, item.rowCount]), [['day-2.xlsx', 3], ['day-10.csv', 3]], '按文件名自然排序后处理');
  assert.deepEqual(result.detail.conservation, { inputRowCount: 6, mergedRowCount: 6, splitRowCount: 5, unmatchedRowCount: 1, balanced: true });
  assert.deepEqual(result.detail.unmatched.combos, [{ values: ['2026-01-08'], rowCount: 1 }]);
  // 同一个值写进合并文件与分组文件，只记一次（按输入的值计，不按输出文件计）。
  assert.deepEqual(result.detail.nonNumeric, [{ field: 'Amount', count: 1 }]);

  const merged = await readWorkbook(path.join(result.outputDir, '流水处理.xlsx'));
  assert.deepEqual(merged.map((sheet) => sheet.name), ['按币种', 'COMMON']);
  assert.deepEqual(merged[0].rows, [
    ['Currency', '求和：Amount', '计数：Amount'],
    ['EUR', 7, 1],
    ['HKD', 15, 2],
    ['USD', 1335, 3],
    ['总计', 1357, 6]
  ]);
  const amounts = merged[1].rows.slice(1).map((row) => row[2]);
  assert.deepEqual(amounts, [100.5, 20, 7, 1234.5, -5, 'abc']);
  const fifth = await readWorkbook(path.join(result.outputDir, '五号.xlsx'));
  assert.deepEqual(fifth[1].rows.slice(1).map((row) => [row[0], row[2]]), [['USD', 100.5], ['USD', 1234.5], ['USD', 'abc']]);
  assert.deepEqual(fifth[0].rows.at(-1), ['总计', 1335, 3], '每个输出文件的数透表只汇总自己的数据');
});

test('csv 输出：带 BOM，日期写成日期文字，数透表另存为同名加「_汇总」的 xlsx；没有数据的分组只有表头', async (t) => {
  const { files, output } = await setup(t);
  const flow = flowOf({}, {
    split: { mode: 'field', groups: [
      { fileName: 'USD', conditions: [{ field: 'Currency', values: 'USD' }] },
      { fileName: 'JPY', conditions: [{ field: 'Currency', values: 'JPY' }] }
    ] },
    output: { format: 'csv', fieldFormats: [{ field: 'Amount', type: 'number' }] },
    pivots: [{ sheetName: '按地区', rowFields: ['Region'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: false }]
  });
  const result = await run(flow, files, output);
  assert.deepEqual(summarize(result.outputs).sort(), [
    ['JPY.csv', 'group', 0], ['JPY_汇总.xlsx', 'summary', 0], ['USD.csv', 'group', 3], ['USD_汇总.xlsx', 'summary', 0]
  ].sort());
  const text = fs.readFileSync(path.join(result.outputDir, 'USD.csv'), 'utf8');
  assert.equal(text, '\ufeffCurrency,Region,Amount,Date\r\nUSD,HK,100.5,2026-01-05\r\nUSD,HK,"1,234.50",2026-01-05\r\nUSD,HK,abc,2026-01-05\r\n');
  assert.equal(fs.readFileSync(path.join(result.outputDir, 'JPY.csv'), 'utf8'), '\ufeffCurrency,Region,Amount,Date\r\n');
  assert.deepEqual(result.detail.emptyOutputs, ['JPY.csv']);
  assert.deepEqual(result.detail.nonNumeric, [], 'csv 里没有数据格式，字段格式不生效也不计数');
  const summary = await readWorkbook(path.join(result.outputDir, 'USD_汇总.xlsx'));
  assert.deepEqual(summary, [{ name: '按地区', rows: [['Region', '求和：Amount'], ['HK', 1335]] }]);
  assert.equal(result.outputRowCount, 3);
  assert.equal(result.unmatchedRowCount, 3);
});

test('按行数拆分：整批当一个整体按顺序切，文件名带三位序号；多 sheet 的文件逐 sheet 读入', async (t) => {
  const { input, output } = await setup(t);
  const rows = (from, count) => Array.from({ length: count }, (_item, index) => ['USD', 'HK', from + index, day(5)]);
  const a = await writeWorkbook(path.join(input, 'part-1.xlsx'), [['S1', rows(1, 120)], ['S2', rows(121, 30)]]);
  const b = await writeWorkbook(path.join(input, 'part-2.xlsx'), [['S1', rows(151, 100)]]);
  const flow = flowOf({ name: '按行' }, { split: { mode: 'rows', rowsPerFile: 100 } });
  const result = await run(flow, [b, a], output);
  assert.deepEqual(summarize(result.outputs), [['按行_001.xlsx', 'chunk', 100], ['按行_002.xlsx', 'chunk', 100], ['按行_003.xlsx', 'chunk', 50]]);
  assert.deepEqual(result.inputs.map((item) => [item.fileName, item.sheetCount, item.rowCount]), [['part-1.xlsx', 2, 150], ['part-2.xlsx', 1, 100]]);
  const second = await readWorkbook(path.join(result.outputDir, '按行_002.xlsx'));
  assert.deepEqual([second[0].rows[1][2], second[0].rows.at(-1)[2]], [101, 200], '跨文件、跨 sheet 连续');
  assert.equal(result.unmatchedRowCount, 0);

  // 同一秒里再跑一次：文件夹名加序号，不覆盖上一次的输出。
  const again = await run(flow, [a], output);
  assert.equal(path.basename(again.outputDir), '按行_20260107_090000_2');
});

test('未命中、也不进合并文件的行不计入「未转成数字」', async (t) => {
  const { files, output } = await setup(t);
  const flow = flowOf({}, {
    split: { mode: 'field', groups: [{ fileName: 'HKD', conditions: [{ field: 'Currency', values: 'HKD' }] }] },
    output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }] }
  });
  const result = await run(flow, files, output);
  assert.deepEqual(summarize(result.outputs), [['HKD.xlsx', 'group', 2]]);
  assert.equal(result.unmatchedRowCount, 4);
  assert.deepEqual(result.detail.nonNumeric, [], 'abc 所在的行没有写进任何文件');
  const sheets = await readWorkbook(path.join(result.outputDir, 'HKD.xlsx'));
  assert.deepEqual(sheets[0].rows.slice(1).map((row) => row[2]), [20, -5]);
});

test('「合并」链路：多个文件合成一个，行数等于输入之和', async (t) => {
  const { files, output } = await setup(t);
  const result = await run(flowOf({ chain: 'merge', name: '合并流水' }), files, output);
  assert.deepEqual(summarize(result.outputs), [['合并流水.xlsx', 'merged', 6]]);
  assert.deepEqual(result.detail.conservation, { inputRowCount: 6, mergedRowCount: 6, splitRowCount: null, unmatchedRowCount: 0, balanced: true });
  const merged = await readWorkbook(path.join(result.outputDir, '合并流水.xlsx'));
  assert.deepEqual(merged[0].rows.slice(1).map((row) => row[2]), [100.5, 20, 7, '1,234.50', '(5)', 'abc'], '没有指定字段格式时跟随源文件');
});

test('任一文件表头不符：整次失败，不留任何输出，并指出是哪个文件哪一列', async (t) => {
  const { input, files, output } = await setup(t);
  const bad = await writeWorkbook(path.join(input, 'day-3.xlsx'), [['S1', [['USD', 'HK', 1, day(5)]], ['Currency', 'Region', 'Amt', 'Date']]]);
  await assert.rejects(run(flowOf(), [...files, bad], output), (error) => {
    assert.equal(error.code, 'TABLE_FILE_HEADER_MISMATCH');
    assert.match(error.message, /day-3\.xlsx/);
    assert.ok(error.detailLines.some((line) => /第 3 列：流程要求「Amount」，文件是「Amt」/.test(line)), error.detailLines.join('\n'));
    assert.deepEqual(error.runContext.cleanupErrors, []);
    return true;
  });
  assert.deepEqual(fs.readdirSync(output), []);
});

test('文件写完后文件夹改名失败：保留已核对的输出并提示手动改名，不当作失败删掉', async (t) => {
  const { files, output } = await setup(t);
  const result = await run(flowOf({ chain: 'merge', name: '合并流水' }), files, output, {
    renameDirectory: async () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); }
  });
  assert.equal(path.basename(result.outputDir), '合并流水_20260107_090000.处理中');
  assert.equal(result.detail.pendingNameKept, true);
  assert.equal(result.detail.conservation.balanced, true);
  assert.deepEqual(fs.readdirSync(result.outputDir), ['合并流水.xlsx']);
  const summary = summarizeRun(result);
  assert.equal(summary.tone, 'warning');
  assert.match(summary.message, /输出文件夹未能改成正式名称，文件已全部写完/);
  assert.match(summary.detailLines.join('\n'), /文件夹仍叫「合并流水_20260107_090000\.处理中」.*可手动去掉名称末尾的「\.处理中」/);
});

test('输入只有表头、没有数据行：照常输出只有表头的文件，并给出提醒', async (t) => {
  const { input, output } = await setup(t);
  const empty = await writeWorkbook(path.join(input, 'empty.xlsx'), [['S1', []]]);
  const result = await run(flowOf({ chain: 'merge', name: '空表' }), [empty], output);
  assert.deepEqual(summarize(result.outputs), [['空表.xlsx', 'merged', 0]]);
  const summary = summarizeRun(result);
  assert.equal(summary.tone, 'warning');
  assert.match(summary.message, /输入 1 个文件 0 行.*输入文件里没有数据行，输出只有表头/);
});

test('按行数拆分超过文件数上限：中途失败时清理干净，不误报清理失败', async (t) => {
  const { input, output } = await setup(t);
  const rows = Array.from({ length: 1001 }, (_item, index) => ['USD', 'HK', index, day(5)]);
  const big = await writeWorkbook(path.join(input, 'big.xlsx'), [['S1', rows]]);
  // 绕过保存时「每份至少 100 行」的校验，直接给引擎一个每份 1 行的配置，触发 1000 个文件的上限。
  const flow = flowOf({ name: '按行' }, { split: { mode: 'rows', rowsPerFile: 100 } });
  flow.config.split.rowsPerFile = 1;
  await assert.rejects(run(flow, [big], output), (error) => {
    assert.match(error.message, /会超过 1000 个文件，请调大每份行数/);
    assert.deepEqual(error.runContext.cleanupErrors, []);
    return true;
  });
  assert.deepEqual(fs.readdirSync(output), []);
});

test('取消运行：停止并清理，不留输出', async (t) => {
  const { files, output } = await setup(t);
  const cancelToken = { cancelled: false };
  await assert.rejects(run(flowOf(), files, output, {
    cancelToken,
    onProgress: (progress) => { if (progress.phase === 'reading') cancelToken.cancelled = true; }
  }), (error) => error.code === 'TABLE_FILE_CANCELLED');
  assert.deepEqual(fs.readdirSync(output), []);
});

test('读取表头：只读第一个有内容的 sheet 的表头，不读数据行', async (t) => {
  const { files } = await setup(t);
  const xlsx = await inspectFileHeader(files[0]);
  assert.equal(xlsx.fileName, 'day-2.xlsx');
  assert.equal(xlsx.sheetName, 'S1');
  assert.deepEqual(xlsx.headers, HEADERS);
  assert.deepEqual((await inspectFileHeader(files[1])).headers, HEADERS);
});
