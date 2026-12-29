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

test('回读核对时取消：核对完手头这张工作表就停，不等整个文件核对完', async (t) => {
  const { files, output } = await setup(t);
  const cancelToken = { cancelled: false };
  const seen = [];
  t.mock.method(Date, 'now', (() => { let at = 0; return () => { at += 1000; return at; }; })()); // 每次上报都隔得够久，不会被略过
  await assert.rejects(run(flowOf(), files, output, {
    cancelToken,
    maxRowsPerSheet: 1,
    onProgress: (progress) => {
      if (progress.phase !== 'finishing') return;
      seen.push(progress);
      if (seen.length === 2) cancelToken.cancelled = true;
    }
  }), (error) => error.code === 'TABLE_FILE_CANCELLED');
  assert.deepEqual(seen.map((progress) => progress.outputFileCount), [0, 0], '第一个文件还没核对完就停了');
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

// —— 以下为审查后补的回归用例 ——

const cellGrid = async (filePath, sheetName, columns) => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.getWorksheet(sheetName);
  const rows = [];
  sheet.eachRow({ includeEmpty: true }, (row) => {
    const line = [];
    for (let column = 1; column <= columns; column += 1) line.push(row.getCell(column).value);
    rows.push(line);
  });
  return rows;
};

test('第一列为空的行不串列：合并文件与分组文件里每个值都留在原来的列', async (t) => {
  const { input, output } = await setup(t);
  const headers = ['Memo', 'ID', 'Amount'];
  // 第一列（以及前两列）没有内容的行：xlsx 里这些格子根本不存在。
  const source = await writeWorkbook(path.join(input, 'sparse.xlsx'), [['S1', [[undefined, 'B', 12.5], ['memo', 'B', 10], [undefined, undefined, 3], [undefined, 'C', 7]], headers]]);
  const flow = normalizeFlow({ name: '首列留空', chain: 'merge-split', config: {
    expectedHeaders: headers, alsoOutputMerged: true,
    split: { mode: 'field', groups: [{ fileName: 'B', conditions: [{ field: 'ID', values: 'B' }] }] },
    output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }] },
    pivots: [{ sheetName: '按 ID', rowFields: ['ID'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }]
  } });
  const result = await run(flow, [source], output);
  assert.deepEqual(await cellGrid(path.join(result.outputDir, '首列留空.xlsx'), 'COMMON', 3),
    [headers, [null, 'B', 12.5], ['memo', 'B', 10], [null, null, 3], [null, 'C', 7]]);
  assert.deepEqual(await cellGrid(path.join(result.outputDir, 'B.xlsx'), 'COMMON', 3), [headers, [null, 'B', 12.5], ['memo', 'B', 10]]);
  // 明细与数透表一致；带数透表的文件 sheet 数含数透 sheet。
  assert.deepEqual(await cellGrid(path.join(result.outputDir, 'B.xlsx'), '按 ID', 2), [['ID', '求和：Amount'], ['B', 22.5], ['总计', 22.5]]);
  assert.deepEqual(result.outputs.map((item) => [item.fileName, item.sheetCount]), [['首列留空.xlsx', 2], ['B.xlsx', 2]]);
});

// release/v3.2.33 PR #282 审查：csv 输出逐列取值，首列不存在的行曾每取一列都从头找一遍；改为按列号建索引后，值仍留在原来的列。
test('csv 输出：首列为空的行逐列取值不串列', async (t) => {
  const { input, output } = await setup(t);
  const headers = ['Memo', 'ID', 'Amount', 'Date'];
  const source = await writeWorkbook(path.join(input, 'sparse.xlsx'), [['S1', [[undefined, 'B', 12.5, day(5)], ['memo', 'B', 10, day(6)],
    [undefined, undefined, 3, day(7)], [undefined, 'C', 7, day(8)]], headers]]);
  const flow = normalizeFlow({ name: '首列留空', chain: 'merge-split', config: {
    expectedHeaders: headers, alsoOutputMerged: true,
    split: { mode: 'field', groups: [{ fileName: 'B', conditions: [{ field: 'ID', values: 'B' }] }] },
    output: { format: 'csv', fieldFormats: [] },
    pivots: []
  } });
  const result = await run(flow, [source], output);
  assert.equal(fs.readFileSync(path.join(result.outputDir, '首列留空.csv'), 'utf8'),
    '\ufeffMemo,ID,Amount,Date\r\n,B,12.5,2026-01-05\r\nmemo,B,10,2026-01-06\r\n,,3,2026-01-07\r\n,C,7,2026-01-08\r\n');
  assert.equal(fs.readFileSync(path.join(result.outputDir, 'B.csv'), 'utf8'), '\ufeffMemo,ID,Amount,Date\r\n,B,12.5,2026-01-05\r\nmemo,B,10,2026-01-06\r\n');
});

test('不是 UTF-8 的 csv（如 GBK）：读表头时就报错；运行时整次失败、不留输出，不把乱码当数据处理', async (t) => {
  const { input, output } = await setup(t);
  const headers = ['ID', 'Amount'];
  const gbk = path.join(input, 'gbk.csv');
  fs.writeFileSync(gbk, Buffer.concat([Buffer.from('ID,Amount\r\n'), Buffer.from([0xd6, 0xd0]), Buffer.from(',10\r\n'), Buffer.from([0xce, 0xc4]), Buffer.from(',20\r\n')]));
  await assert.rejects(inspectFileHeader(gbk), /文件「gbk\.csv」不是 UTF-8 编码/);
  const flow = normalizeFlow({ name: '编码', chain: 'merge', config: { expectedHeaders: headers, output: { format: 'csv', fieldFormats: [] }, pivots: [] } });
  await assert.rejects(run(flow, [gbk], output), (error) => {
    assert.match(error.message, /不是 UTF-8 编码/);
    assert.ok(error.detailLines.some((line) => line.includes('另存为「CSV UTF-8')));
    return true;
  });
  assert.deepEqual(fs.readdirSync(output), []);

  // UTF-8 的中文（带不带 BOM）照常处理。
  const utf8 = path.join(input, 'utf8.csv');
  fs.writeFileSync(utf8, '\ufeffID,Amount\r\n中,10\r\n文,20\r\n');
  const result = await run(flow, [utf8], output);
  assert.equal(fs.readFileSync(path.join(result.outputDir, '编码.csv'), 'utf8'), '\ufeffID,Amount\r\n中,10\r\n文,20\r\n');
});

// release/v3.2.33 审查第 1 轮 P1（资金红线）：吞进一格的行既不在输出里，也不计入输入行数，行数核对照样通过。
test('csv 的引号没有关闭、或写在文字中间又夹着逗号与换行：整次失败并指出行号，不把后面的行并进一格', async (t) => {
  const { input, output } = await setup(t);
  const headers = ['ID', 'Memo', 'Amount'];
  const flow = normalizeFlow({ name: '引号', chain: 'merge', config: { expectedHeaders: headers, output: { format: 'csv', fieldFormats: [] },
    pivots: [{ sheetName: '按 ID', rowFields: ['ID'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: false }] } });
  const source = path.join(input, 'memo.csv');
  for (const [body, line] of [
    ['A,"付货款,100\r\nB,付运费,200\r\nC,付仓租,300\r\n', 2],
    ['A,x,1\r\n\r\nA,5" pipe,100\r\nB,6" pipe,200\r\n', 4],
    ['A,"付货款,100\r\nB,"付运费,200\r\nC,付仓租,300\r\n', 2]
  ]) {
    fs.writeFileSync(source, `ID,Memo,Amount\r\n${body}`);
    await assert.rejects(run(flow, [source], output), (error) => {
      assert.match(error.message, new RegExp(`文件「memo\\.csv」第 ${line} 行有引号`));
      assert.ok(error.detailLines.some((item) => item.includes('重新导出')));
      return true;
    }, body);
    assert.deepEqual(fs.readdirSync(output), []);
  }
  // 成对的引号（含逗号、换行、转义）与只是文字里的英寸号照常处理。
  fs.writeFileSync(source, 'ID,Memo,Amount\r\nA,"付货款, ""12"" 月\r\n第二行",100\r\nB,SALE 2" X",200\r\n');
  const result = await run(flow, [source], output);
  assert.equal(result.inputRowCount, 2);
});

// release/v3.2.33 审查第 1 轮自查：没加引号的 1,234.56 多拆出一列，数透把 1 加到「234.56」这个币种上，行数核对照样通过。
test('csv 的行比表头多出列：整次失败并指出行号；行末统一多写的逗号照常；列数对得上但像被拆开的，运行完成后提示', async (t) => {
  const { input, output } = await setup(t);
  const headers = ['ID', 'Amount', 'Currency', 'Memo'];
  const flow = normalizeFlow({ name: '列数', chain: 'merge', config: { expectedHeaders: headers, output: { format: 'csv', fieldFormats: [] },
    pivots: [{ sheetName: '按币种', rowFields: ['Currency'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }] } });
  const source = path.join(input, 'bill.csv');
  const write = (header, rows) => fs.writeFileSync(source, [header, ...rows, ''].join('\r\n'));
  const pivotOf = async (result) => (await readWorkbook(path.join(result.outputDir, '列数_汇总.xlsx')))[0].rows;

  for (const [rows, where] of [
    [['B,100,USD,x', 'A,1,234.56,USD,y'], /第 3 行比表头多出 1 列/],
    [['B,100,USD,', '', 'A,1,234.56,USD,'], /第 3 行比表头多出 1 列/],
    [['A,1,234.56,USD,', 'B,22,000,USD,'], /每一行都比表头多出 1 列/],
    // 全部不足 1 的小数逗号（审查第 2 轮 P1）。
    [['A,0,56,USD,', 'B,-0,01,USD,'], /每一行都比表头多出 1 列/],
    // 混入一条省略了空备注的正常短行（审查第 3 轮 P1）。
    [['A,1234,56,USD,', 'B,100,USD'], /有 1 行比表头多出 1 列（第一处是第 2 行，不算空行），而且都有像是被逗号拆开的数字/]
  ]) {
    write(headers.join(','), rows);
    await assert.rejects(run(flow, [source], output), (error) => {
      assert.equal(error.code, 'TABLE_FILE_CSV_MISALIGNED');
      assert.match(error.message, where);
      assert.ok(error.message.startsWith('文件「bill.csv」'));
      assert.ok(error.detailLines.some((line) => line.includes('引号')));
      return true;
    });
    assert.deepEqual(fs.readdirSync(output), []);
  }

  // 数据行末尾都多写一个逗号、表头没有：各列没有错位，运行完成后提醒核对。
  write(headers.join(','), ['A,"1,234.56",USD,x,', 'B,100,USD,,', 'C,1,USD']);
  let result = await run(flow, [source], output);
  assert.deepEqual(await pivotOf(result), [['Currency', '求和：Amount'], ['USD', 1335.56], ['总计', 1335.56]]);
  assert.deepEqual([result.detail.suspectedSplits, result.detail.csvTrailingColumns], [[], [{ fileName: 'bill.csv', extra: 1 }]]);
  const trailingSummary = summarizeRun(result);
  assert.equal(trailingSummary.tone, 'warning');
  assert.match(trailingSummary.message, /1 个 csv 文件每行末尾都比表头多出空列，请核对各列有没有错位/);
  assert.ok(trailingSummary.detailLines.some((line) => line.includes('「bill.csv」每行末尾都比表头多 1 个空列')));

  // 金额与后面的两位代码各自加了引号，本来就是两列（审查第 2 轮 P2）。
  write(headers.join(','), ['"A","100","12","x",', '"B","250","12","y",']);
  result = await run(flow, [source], output, { runStamp: '20260107_090003' });
  assert.deepEqual(await pivotOf(result), [['Currency', '求和：Amount'], ['12', 350], ['总计', 350]]);
  assert.deepEqual(result.detail.suspectedSplits, []);

  // 行末的空列省略时列数正好对得上：照常输出，提示核对。
  write(headers.join(','), ['B,100,USD,x', 'A,1,234.56,USD']);
  result = await run(flow, [source], output, { runStamp: '20260107_090001' });
  assert.deepEqual([result.detail.suspectedSplits, result.detail.csvTrailingColumns], [[{ fileName: 'bill.csv', rowCount: 1, rowIndex: 3 }], []]);
  const summary = summarizeRun(result);
  assert.equal(summary.tone, 'warning');
  assert.match(summary.message, /csv 里有 1 行的金额可能被逗号拆成了几列，请核对/);
  assert.ok(summary.detailLines.some((line) => line.includes('「bill.csv」有 1 行') && line.includes('第 3 行')));

  // xlsx 的单元格自带坐标：表头右边的备注、相邻的短数字都不影响取值。
  const workbook = await writeWorkbook(path.join(input, 'bill.xlsx'), [['S1', [['A', 1, 'USD', 'x', 'note'], ['B', 1, '234', 'y']], headers]]);
  result = await run(flow, [workbook], output, { runStamp: '20260107_090002' });
  assert.equal(result.inputRowCount, 2);
  assert.deepEqual(result.detail.suspectedSplits, []);
});

// release/v3.2.33 审查第 2 轮：1904 日期系统的工作簿里，累计时长写进明细 xlsx 时多了 1462 天（25:30 变成 35113:30）；
//   23:59:59.9 这样的时刻在数透表里变成 1900-01-01。
test('1904 日期系统的工作簿：明细里的时长、当天时刻保持原值，日期照常换算；分组、数透与 1900 的工作簿一致', async (t) => {
  const { input, output } = await setup(t);
  const headers = ['ID', 'Elapsed', 'Clock', 'Date', 'Amount'];
  const formats = ['General', '[h]:mm:ss', 'h:mm:ss', 'yyyy-mm-dd', '0.00'];
  // 同一批内容存成两种日期系统：日期的序列号差 1462，时长与时刻相同。
  const save = async (name, date1904, rows) => {
    const workbook = new ExcelJS.Workbook();
    workbook.properties.date1904 = date1904;
    const sheet = workbook.addWorksheet('S1');
    sheet.addRow(headers);
    rows.forEach((row) => sheet.addRow(row));
    formats.forEach((numFmt, index) => { sheet.getColumn(index + 1).numFmt = numFmt; });
    const filePath = path.join(input, name);
    await workbook.xlsx.writeFile(filePath);
    return filePath;
  };
  const rowsOf = (shift, prefix) => [[`${prefix}1`, 1.0625, 0.5, 46027 - shift, 10], [`${prefix}2`, 0.25, 0.999999, 46028 - shift, 20], [`${prefix}3`, -0.5, 0, 46029 - shift, 40]];
  const sources = [await save('a-1900.xlsx', false, rowsOf(0, 'A')), await save('b-1904.xlsx', true, rowsOf(1462, 'B'))];
  const flow = (format) => normalizeFlow({ name: '时长', chain: 'merge-split', config: {
    expectedHeaders: headers, alsoOutputMerged: true,
    split: { mode: 'field', groups: [{ fileName: '一天多', conditions: [{ field: 'Elapsed', values: '25:30:00' }] }] },
    output: { format, fieldFormats: [] },
    pivots: [{ sheetName: '按时刻', rowFields: ['Clock'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: false }]
  } });

  const result = await run(flow('xlsx'), sources, output);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path.join(result.outputDir, '时长.xlsx'));
  assert.equal(Boolean(workbook.properties.date1904), false);
  const detail = workbook.getWorksheet('COMMON');
  // ExcelJS 把日期格式的数字读成 Date，换回序列号再比。
  const serialOf = (value) => (value instanceof Date ? Math.round((value.getTime() / 86400000 + 25569) * 1e6) / 1e6 : value);
  const grid = [2, 3, 4, 5, 6, 7].map((row) => [1, 2, 3, 4, 5].map((column) => serialOf(detail.getRow(row).getCell(column).value)));
  assert.deepEqual(grid, [...rowsOf(0, 'A'), ...rowsOf(0, 'B')]);
  assert.deepEqual([2, 3, 4].map((column) => detail.getRow(5).getCell(column).numFmt), ['[h]:mm:ss', 'h:mm:ss', 'yyyy-mm-dd'], '格式照旧');
  const pivot = [['Clock', '求和：Amount'], ['00:00:00', 120], ['12:00:00', 20]];
  assert.deepEqual((await readWorkbook(path.join(result.outputDir, '时长.xlsx')))[0], { name: '按时刻', rows: pivot });
  assert.deepEqual(summarize(result.outputs), [['时长.xlsx', 'merged', 6], ['一天多.xlsx', 'group', 2]]);

  const csv = await run(flow('csv'), sources, output, { runStamp: '20260107_090001' });
  assert.deepEqual(fs.readFileSync(path.join(csv.outputDir, '时长.csv'), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).slice(1), ['A', 'B'].flatMap((prefix) => [
    `${prefix}1,25:30:00,12:00:00,2026-01-05,10`, `${prefix}2,06:00:00,00:00:00,2026-01-06,20`, `${prefix}3,-12:00:00,00:00:00,2026-01-07,40`
  ]));
});

// release/v3.2.33 审查第 3 轮（资金红线）：只有零值一段写成时间的金额格式，正数在 csv 里变成 2026-12-01、数透不计入；1904 的还会多 1462。
test('金额格式只有零值一段写成时间：两种日期系统的工作簿，明细、分组与数透都按原来的金额', async (t) => {
  const { input, output } = await setup(t);
  const numFmt = '#,##0.00;[Red](#,##0.00);hh:mm';
  const sources = [];
  for (const date1904 of [false, true]) {
    const workbook = new ExcelJS.Workbook();
    workbook.properties.date1904 = date1904;
    const sheet = workbook.addWorksheet('S1');
    sheet.addRow(['ID', 'Amount']);
    sheet.addRow([date1904 ? 'B' : 'A', 46357]).getCell(2).numFmt = numFmt;
    sources.push(path.join(input, date1904 ? 'b-1904.xlsx' : 'a-1900.xlsx'));
    await workbook.xlsx.writeFile(sources.at(-1));
  }
  const flow = (format) => normalizeFlow({ name: '分段格式', chain: 'merge-split', config: {
    expectedHeaders: ['ID', 'Amount'], alsoOutputMerged: true,
    split: { mode: 'field', groups: [{ fileName: '这一笔', conditions: [{ field: 'Amount', values: '46357' }] }] },
    output: { format, fieldFormats: [] },
    pivots: [{ sheetName: '合计', rowFields: ['ID'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }]
  } });
  const pivot = [['ID', '求和：Amount'], ['A', 46357], ['B', 46357], ['总计', 92714]];

  const csv = await run(flow('csv'), sources, output);
  assert.equal(fs.readFileSync(path.join(csv.outputDir, '分段格式.csv'), 'utf8').replace(/^\uFEFF/, '').trim().replace(/\r/g, ''), 'ID,Amount\nA,46357\nB,46357');
  assert.deepEqual((await readWorkbook(path.join(csv.outputDir, '分段格式_汇总.xlsx')))[0].rows, pivot);

  const xlsx = await run(flow('xlsx'), sources, output, { runStamp: '20260107_090001' });
  assert.deepEqual(summarize(xlsx.outputs), [['分段格式.xlsx', 'merged', 2], ['这一笔.xlsx', 'group', 2]]);
  assert.deepEqual(xlsx.detail.nonNumeric, []);
  const { rows } = (await readWorkbook(path.join(xlsx.outputDir, '分段格式.xlsx')))[0];
  assert.deepEqual(rows, pivot);
  const detail = new ExcelJS.Workbook();
  await detail.xlsx.readFile(path.join(xlsx.outputDir, '分段格式.xlsx'));
  // ExcelJS 按整条格式把它读成 Date，换回文件里的数值再比。
  const amounts = [2, 3].map((row) => detail.getWorksheet('COMMON').getRow(row).getCell(2));
  assert.deepEqual(amounts.map(({ value, numFmt: shown }) => [value instanceof Date ? value.getTime() / 86400000 + 25569 : value, shown]), [[46357, numFmt], [46357, numFmt]]);
});

// release/v3.2.33 审查第 4 轮：分段格式里按数字那一段显示的超长数字写进明细 xlsx 时转成了浮点，两个 18 位账号成了同一个数；
//   未指定字段格式的应与常规格式一样按文本保留原文。
test('分段格式里按数字那一段显示的超长数字：明细 xlsx 按文本保留原文，两种日期系统一样；短的照常是数字', async (t) => {
  const JSZip = require('jszip');
  const { input, output } = await setup(t);
  const numFmt = '0;[Red](0);hh:mm';
  const written = ['123456789012345678', '123456789012345679', '42'];
  const sources = [];
  for (const date1904 of [false, true]) {
    const workbook = new ExcelJS.Workbook();
    workbook.properties.date1904 = date1904;
    const sheet = workbook.addWorksheet('S1');
    sheet.addRow(['ID', 'Account']);
    written.forEach((_, index) => { sheet.addRow([`${date1904 ? 'B' : 'A'}${index}`, 11 + index]).getCell(2).numFmt = numFmt; });
    const file = path.join(input, date1904 ? 'b-1904.xlsx' : 'a-1900.xlsx');
    await workbook.xlsx.writeFile(file);
    // ExcelJS 写数值会先转成浮点，把占位的 11、12、13 换成文件里写全的数。
    const zip = await JSZip.loadAsync(fs.readFileSync(file));
    const sheetPath = 'xl/worksheets/sheet1.xml';
    let xml = await zip.file(sheetPath).async('string');
    written.forEach((value, index) => { xml = xml.replace(`<v>${11 + index}</v>`, `<v>${value}</v>`); });
    zip.file(sheetPath, xml);
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    sources.push(file);
  }
  const result = await run(flowOf({ chain: 'merge', name: '长账号' }, { expectedHeaders: ['ID', 'Account'] }), sources, output);
  const detail = new ExcelJS.Workbook();
  await detail.xlsx.readFile(path.join(result.outputDir, '长账号.xlsx'));
  const cells = [2, 3, 4, 5, 6, 7].map((row) => detail.getWorksheet('COMMON').getRow(row).getCell(2));
  // ExcelJS 按整条格式把短的读成 Date，换回文件里的数值再比。
  assert.deepEqual(cells.map(({ value }) => (value instanceof Date ? value.getTime() / 86400000 + 25569 : value)),
    [...written.slice(0, 2), 42, ...written.slice(0, 2), 42]);
});

test('未命中的取值组合：值里含控制字符时不会把两种组合并成一种，也不会拆错格', async (t) => {
  const { input, output } = await setup(t);
  const source = path.join(input, 'combo.csv');
  fs.writeFileSync(source, 'ID,Region,Amount\r\nA\u0000B,C,1\r\nA,B\u0000C,2\r\nA,B\u0000C,3\r\nUSD,HK,4\r\n');
  const flow = normalizeFlow({ name: '组合', chain: 'split', config: { expectedHeaders: ['ID', 'Region', 'Amount'], split: { mode: 'field', groups: [
    { fileName: 'A', conditions: [{ field: 'ID', values: 'USD' }, { field: 'Region', values: 'HK' }] }
  ] }, output: { format: 'csv', fieldFormats: [] }, pivots: [] } });
  const result = await run(flow, [source], output);
  assert.deepEqual(result.detail.unmatched.combos, [{ values: ['A', 'B\u0000C'], rowCount: 2 }, { values: ['A\u0000B', 'C'], rowCount: 1 }]);
  assert.equal(result.detail.unmatched.comboCount, 2);
});

test('中途失败：输入清单仍按顺序列全，读完的文件有行数，没读到的记 0', async (t) => {
  const { input, output, files } = await setup(t);
  const bad = await writeWorkbook(path.join(input, 'day-3.xlsx'), [['S1', [['USD', 1]], ['Currency', 'amount']]]);
  await assert.rejects(run(flowOf(), [...files, bad], output), (error) => {
    assert.equal(error.code, 'TABLE_FILE_HEADER_MISMATCH');
    assert.deepEqual(error.runContext.inputs.map((item) => [item.fileName, item.rowCount, item.byteSize > 0]),
      [['day-2.xlsx', 3, true], ['day-3.xlsx', 0, true], ['day-10.csv', 0, true]]);
    return true;
  });
  assert.deepEqual(fs.readdirSync(output), []);
});

test('csv 旁边的汇总 xlsx：形如「_x0042_」的文本按 Excel 的写法转义，不会被读成另一个值', async (t) => {
  const { input, output } = await setup(t);
  const source = path.join(input, 'ids.csv');
  fs.writeFileSync(source, 'ID,Amount\r\nA_x0042_,10\r\nAB,20\r\n');
  const flow = normalizeFlow({ name: '转义', chain: 'merge', config: { expectedHeaders: ['ID', 'Amount'], output: { format: 'csv', fieldFormats: [] },
    pivots: [{ sheetName: '按 ID', rowFields: ['ID'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: false }] } });
  const result = await run(flow, [source], output);
  assert.deepEqual(await cellGrid(path.join(result.outputDir, '转义_汇总.xlsx'), '按 ID', 2), [['ID', '求和：Amount'], ['A_x0042_', 10], ['AB', 20]]);
});

test('输出目录里已有同名的「处理中」文件夹（别的任务的）：换一个名字，不动它', async (t) => {
  const { output, files } = await setup(t);
  const other = path.join(output, '流水处理_20260107_090000.处理中');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'theirs.txt'), 'keep');
  const result = await run(flowOf(), files, output);
  assert.equal(path.basename(result.outputDir), '流水处理_20260107_090000_2');
  assert.equal(fs.readFileSync(path.join(other, 'theirs.txt'), 'utf8'), 'keep');
});

test('公式没有保存计算结果（程序生成、没经 Excel 重算的 xlsx）：整次失败并指出单元格，不把它当空白继续算', async (t) => {
  const { input, output } = await setup(t);
  const headers = ['Memo', 'ID', 'Amount'];
  const build = async (name, rows) => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S1');
    sheet.addRow(headers);
    for (const row of rows) sheet.addRow(row);
    const filePath = path.join(input, name);
    await workbook.xlsx.writeFile(filePath);
    return filePath;
  };
  const flow = normalizeFlow({ name: '公式', chain: 'merge', config: { expectedHeaders: headers, output: { format: 'xlsx', fieldFormats: [] },
    pivots: [{ sheetName: '按 ID', rowFields: ['ID'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }] } });

  // 与其他字段同在一行的未计算公式。
  const beside = await build('beside.xlsx', [['x', 'C', { formula: '10+15' }]]);
  await assert.rejects(run(flow, [beside], output), (error) => {
    assert.equal(error.code, 'TABLE_FILE_FORMULA_UNCOMPUTED');
    assert.match(error.message, /文件「beside\.xlsx」里有公式没有保存计算结果/);
    assert.ok(error.detailLines[0].includes('sheet「S1」的单元格 C2'));
    return true;
  });
  // 整行只有一个未计算的公式：读取层会把它当空行，这里同样要拦住。
  const alone = await build('alone.xlsx', [['y', 'D', 1], [undefined, undefined, { formula: '20+3' }]]);
  await assert.rejects(run(flow, [alone], output), (error) => error.code === 'TABLE_FILE_FORMULA_UNCOMPUTED' && error.detailLines[0].includes('C3'));
  assert.deepEqual(fs.readdirSync(output), []);

  // 有计算结果的公式（含结果为空文本的）照常处理，按结果取值。
  const computed = await build('computed.xlsx', [['y', 'D', { formula: '1+1', result: 2 }], ['z', 'D', { formula: 'IF(1=1,"","")', result: '' }], ['w', 'D', { formula: '2*4', result: 8 }]]);
  const result = await run(flow, [computed], output);
  assert.equal(result.inputRowCount, 3);
  assert.deepEqual(await cellGrid(path.join(result.outputDir, '公式.xlsx'), '按 ID', 2), [['ID', '求和：Amount'], ['D', 10], ['总计', 10]]);
});

// release/v3.2.33 审查第 1 轮 P1（资金红线）：标着文本类型、没有保存结果的公式读成空文本，整行只有它时被当成空行丢掉。
test('公式没有保存计算结果的其他写法（标着文本类型没有 <v>、<v/> 是空的）：同样整次失败并指出单元格', async (t) => {
  const { input, output } = await setup(t);
  const JSZip = require('jszip');
  const headers = ['ID', 'Amount'];
  const build = async (name, change) => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S1');
    sheet.addRow(headers);
    sheet.addRow(['A', 1]);
    sheet.getCell('A3').value = { formula: 'CONCATENATE("B","")', result: 'B' };
    sheet.getCell('B4').value = { formula: '70+7', result: 77 };
    const filePath = path.join(input, name);
    await workbook.xlsx.writeFile(filePath);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const part = 'xl/worksheets/sheet1.xml';
    const xml = await zip.file(part).async('string');
    const changed = change(xml);
    assert.notEqual(changed, xml);
    zip.file(part, changed);
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    return filePath;
  };
  const flow = normalizeFlow({ name: '公式写法', chain: 'merge', config: { expectedHeaders: headers, output: { format: 'csv', fieldFormats: [] }, pivots: [] } });
  for (const [name, change, cell] of [
    ['str-no-value.xlsx', (xml) => xml.replace('<v>B</v>', ''), 'A3'],
    ['number-no-value.xlsx', (xml) => xml.replace('<v>77</v>', ''), 'B4'],
    ['number-empty-value.xlsx', (xml) => xml.replace('<v>77</v>', '<v></v>'), 'B4'],
    ['number-self-closed.xlsx', (xml) => xml.replace('<v>77</v>', '<v/>'), 'B4']
  ]) {
    const source = await build(name, change);
    await assert.rejects(run(flow, [source], output), (error) => {
      assert.equal(error.code, 'TABLE_FILE_FORMULA_UNCOMPUTED', `${name}：${error.message}`);
      assert.ok(error.detailLines[0].includes(`单元格 ${cell}`), error.detailLines[0]);
      return true;
    });
    assert.deepEqual(fs.readdirSync(output), []);
  }
  // 结果就是空文本（Excel 写作 <v></v>）：读得到，照常；整行只有它时看上去就是空行。
  const empty = await build('empty-text.xlsx', (xml) => xml.replace('<v>B</v>', '<v></v>'));
  assert.equal((await run(flow, [empty], output)).inputRowCount, 2);
});

test('xls 里的错误值：只有错误值的行不被当成空行丢掉，照原文输出，求和时计入「未计入」', async (t) => {
  const { input, output } = await setup(t);
  const XLSX = require('xlsx');
  const book = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([['Amount', 'Memo'], [3, 'a'], [null, null], [7, 'b'], [null, 'c']]);
  sheet.A3 = { t: 'e', v: 7, w: '#DIV/0!' }; // 整行只有这个错误值
  sheet.A5 = { t: 'e', v: 7, w: '#DIV/0!' }; // 与其他字段同在一行
  XLSX.utils.book_append_sheet(book, sheet, 'S');
  const source = path.join(input, 'errors.xls');
  XLSX.writeFile(book, source, { bookType: 'biff8' });
  const flowFor = (format) => normalizeFlow({ name: `错误值-${format}`, chain: 'merge', config: { expectedHeaders: ['Amount', 'Memo'], output: { format, fieldFormats: [] },
    pivots: [{ sheetName: '合计', rowFields: ['Memo'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }] } });

  const csv = await run(flowFor('csv'), [source], output);
  assert.equal(csv.inputRowCount, 4);
  assert.equal(fs.readFileSync(path.join(csv.outputDir, '错误值-csv.csv'), 'utf8'), '\ufeffAmount,Memo\r\n3,a\r\n#DIV/0!,\r\n7,b\r\n#DIV/0!,c\r\n');
  assert.deepEqual(csv.detail.pivots[0].nonNumeric, [{ field: 'Amount', count: 2 }]);

  const xlsx = await run(flowFor('xlsx'), [source], output, { runStamp: '20260107_090001' });
  assert.equal(xlsx.inputRowCount, 4);
  assert.equal(xlsx.outputs[0].rowCount, 4);
  const back = XLSX.readFile(path.join(xlsx.outputDir, '错误值-xlsx.xlsx')).Sheets.COMMON;
  assert.deepEqual([back.A2.v, back.A3.w, back.A4.v, back.A5.w, back.B5.v], [3, '#DIV/0!', 7, '#DIV/0!', 'c']);
});

test('中途失败：当前文件已经读过的 sheet 数照记', async (t) => {
  const { input, output } = await setup(t);
  const source = await writeWorkbook(path.join(input, 'two-sheets.xlsx'), [
    ['S1', [['USD', 'HK', 1, day(5)], ['USD', 'HK', 2, day(5)]]],
    ['S2', [['USD', 1]], ['Currency', 'amount']]
  ]);
  await assert.rejects(run(flowOf(), [source], output), (error) => {
    assert.deepEqual(error.runContext.inputs.map((item) => [item.fileName, item.sheetCount, item.rowCount]), [['two-sheets.xlsx', 1, 2]]);
    assert.deepEqual(error.runContext.cleanupErrors, []);
    return true;
  });
});

test('运行时探测 csv 文件头出错：整次失败，不退回按乱码处理的整文件读取', async (t) => {
  const { input, output } = await setup(t);
  const gbk = path.join(input, 'gbk.csv');
  fs.writeFileSync(gbk, Buffer.concat([Buffer.from('ID,Amount\r\n'), Buffer.from([0xd6, 0xd0]), Buffer.from(',10\r\n'), Buffer.from([0xce, 0xc4]), Buffer.from(',20\r\n')]));
  const flow = normalizeFlow({ name: '探测', chain: 'merge', config: { expectedHeaders: ['ID', 'Amount'], output: { format: 'csv', fieldFormats: [] },
    pivots: [{ sheetName: '按 ID', rowFields: ['ID'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: false }] } });
  const original = fs.openSync;
  let failed = false;
  t.mock.method(fs, 'openSync', (target, ...rest) => {
    if (!failed && path.resolve(String(target)) === gbk) { failed = true; throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); }
    return original.call(fs, target, ...rest);
  });
  await assert.rejects(run(flow, [gbk], output));
  assert.equal(failed, true, '故障确实注入到了探测上');
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(output), []);
});

test('清理未写完的文件：某个文件一时删不掉、随后整个文件夹删掉了，不算没清理干净', async (t) => {
  const { input, output } = await setup(t);
  const good = path.join(input, 'a.csv');
  const bad = path.join(input, 'b.csv');
  fs.writeFileSync(good, 'Currency,Region,Amount,Date\nUSD,HK,1,2026-01-05\n');
  fs.writeFileSync(bad, 'Currency,amount\nUSD,1\n');
  const flow = flowOf({}, { output: { format: 'csv', fieldFormats: [] } });
  const original = fs.promises.rm;
  let blocked = 0;
  t.mock.method(fs.promises, 'rm', async (target, options) => {
    // 单个 csv 删不掉（文件一时被占用）；删整个文件夹照常成功。
    if (String(target).endsWith('.csv') && !(options && options.recursive)) { blocked += 1; throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }); }
    return original.call(fs.promises, target, options);
  });
  await assert.rejects(run(flow, [good, bad], output), (error) => {
    assert.equal(error.code, 'TABLE_FILE_HEADER_MISMATCH');
    assert.deepEqual(error.runContext.cleanupErrors, []);
    return true;
  });
  t.mock.restoreAll();
  assert.ok(blocked > 0, '故障确实注入到了单文件删除上');
  assert.deepEqual(fs.readdirSync(output), []);
});

test('汇总工作簿等文件关闭后才算写完：写不进去时报错，不覆盖已有文件', async (t) => {
  const { output } = await setup(t);
  const { writeWorkbookFile } = require('../../../src/main-process/table-file-processing/workbook-file');
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('S').addRow(['a', 1]);
  const target = path.join(output, 'book.xlsx');
  const size = await writeWorkbookFile(workbook, target);
  assert.equal(size, fs.statSync(target).size);
  assert.ok(size > 0);
  await assert.rejects(writeWorkbookFile(workbook, target), (error) => error.code === 'EEXIST');
  assert.equal(fs.statSync(target).size, size, '已有文件不动');
  await assert.rejects(writeWorkbookFile(workbook, path.join(output, 'missing', 'book.xlsx')), (error) => error.code === 'ENOENT');
  assert.ok((await writeWorkbookFile(workbook, target, { overwrite: true })) > 0);
});

// release/v3.2.33 审查第 1 轮 P1：导出执行记录覆盖已有文件时直接清空原文件再写，中途失败原来的文件就没了。
test('覆盖已有文件：写到一半失败、或最后替换不了时，原来的文件原样保留，不留临时文件；成功时沿用原文件的权限', async (t) => {
  const { output } = await setup(t);
  const { writeWorkbookFile } = require('../../../src/main-process/table-file-processing/workbook-file');
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('S').addRow(['新', 1]);
  const target = path.join(output, '执行记录.xlsx');
  fs.writeFileSync(target, '原来的内容');
  const untouched = () => {
    assert.equal(fs.readFileSync(target, 'utf8'), '原来的内容');
    assert.deepEqual(fs.readdirSync(output), ['执行记录.xlsx']);
  };
  const broken = { xlsx: { async write(stream) { stream.write('半截'); throw new Error('磁盘已满'); } } };
  await assert.rejects(writeWorkbookFile(broken, target, { overwrite: true }), /磁盘已满/);
  untouched();
  t.mock.method(fs.promises, 'rename', async () => { throw Object.assign(new Error('EPERM: 文件正被其他程序占用'), { code: 'EPERM' }); });
  await assert.rejects(writeWorkbookFile(workbook, target, { overwrite: true }), (error) => error.code === 'EPERM');
  t.mock.restoreAll();
  untouched();

  if (process.platform !== 'win32') fs.chmodSync(target, 0o600);
  const size = await writeWorkbookFile(workbook, target, { overwrite: true });
  assert.equal(size, fs.statSync(target).size);
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual((await readWorkbook(target))[0].rows, [['新', 1]]);
  assert.deepEqual(fs.readdirSync(output), ['执行记录.xlsx']);
});

test('表头行里的未计算公式：读表头时就报错，运行时整次失败（首列、末列、整行、第二个 sheet）', async (t) => {
  const { input, output } = await setup(t);
  const build = async (name, sheets) => {
    const workbook = new ExcelJS.Workbook();
    for (const [sheetName, rows] of sheets) {
      const sheet = workbook.addWorksheet(sheetName);
      for (const row of rows) sheet.addRow(row);
    }
    const filePath = path.join(input, name);
    await workbook.xlsx.writeFile(filePath);
    return filePath;
  };
  const uncomputed = (error, cell) => error.code === 'TABLE_FILE_FORMULA_UNCOMPUTED' && error.detailLines[0].includes(cell);
  const last = await build('last.xlsx', [['S', [['ID', { formula: '"Amount"' }], ['x', 23]]]]);
  const first = await build('first.xlsx', [['S', [[{ formula: '"ID"' }, 'Amount'], ['x', 23]]]]);
  const whole = await build('whole.xlsx', [['S', [[{ formula: '"ID"' }, { formula: '"Amount"' }], ['ID', 'Amount'], ['x', 23]]]]);
  await assert.rejects(inspectFileHeader(last), (error) => uncomputed(error, 'sheet「S」的单元格 B1') && !error.message.includes('本次没有输出'));
  await assert.rejects(inspectFileHeader(first), (error) => uncomputed(error, 'A1'));
  await assert.rejects(inspectFileHeader(whole), (error) => uncomputed(error, 'A1'), '整行只有未计算公式的表头行不被跳过去');

  const flow = normalizeFlow({ name: '表头公式', chain: 'merge', config: { expectedHeaders: ['ID'], output: { format: 'csv', fieldFormats: [] }, pivots: [] } });
  // 流程的预期表头恰好只有「ID」：不能因为读不到第二列的列名就当成表头一致、照常输出。
  await assert.rejects(run(flow, [last], output), (error) => uncomputed(error, 'B1') && error.message.includes('本次没有输出任何文件'));
  const second = await build('second.xlsx', [['S1', [['ID'], ['x']]], ['S2', [[{ formula: '"ID"' }], ['y']]]]);
  await assert.rejects(run(flow, [second], output), (error) => uncomputed(error, 'sheet「S2」的单元格 A1'));
  assert.deepEqual(fs.readdirSync(output), []);

  // 表头是有计算结果的公式：照常按结果当列名。
  const computed = await build('computed.xlsx', [['S', [[{ formula: '"ID"', result: 'ID' }], ['x']]]]);
  assert.deepEqual((await inspectFileHeader(computed)).headers, ['ID']);
  assert.equal((await run(flow, [computed], output)).inputRowCount, 1);
});

test('xlsx 文字里大写的 _XHHHH_ 写法：读表头、运行时都拒绝并说明，不把两个不同的标识读成同一个', async (t) => {
  const { input, output } = await setup(t);
  const build = async (name, rows, { inline = false } = {}) => {
    const filePath = path.join(input, name);
    if (inline) {
      // 内联文字（不走共享文字表）：用流式写出器、关掉共享文字表。
      const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: filePath, useSharedStrings: false });
      const sheet = workbook.addWorksheet('S');
      for (const row of [['ID', 'Amount'], ...rows]) sheet.addRow(row).commit();
      await workbook.commit();
      return filePath;
    }
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.addRow(['ID', 'Amount']);
    for (const row of rows) sheet.addRow(row);
    await workbook.xlsx.writeFile(filePath);
    return filePath;
  };
  const flow = normalizeFlow({ name: '转义', chain: 'split', config: { expectedHeaders: ['ID', 'Amount'], split: { mode: 'field', groups: [
    { fileName: 'A', conditions: [{ field: 'ID', values: 'ACA01' }] },
    { fileName: 'B', conditions: [{ field: 'ID', values: 'AC_X0041_01' }] }
  ] }, output: { format: 'csv', fieldFormats: [] }, pivots: [] } });
  const ambiguous = (error) => {
    assert.equal(error.code, 'TABLE_FILE_TEXT_AMBIGUOUS_ESCAPE');
    assert.match(error.message, /里有文字含「_X0041_」这样的写法/);
    assert.ok(error.detailLines.some((line) => line.includes('CSV UTF-8')));
    return true;
  };

  // 共享文字表里的：打开文件时就能发现，读表头（导入、读取样例）即拒绝。
  const shared = await build('shared.xlsx', [['AC_X0041_01', 10], ['ACA01', 20]]);
  await assert.rejects(inspectFileHeader(shared), (error) => ambiguous(error) && error.message.includes('shared.xlsx') && !error.message.includes('本次没有输出'));
  await assert.rejects(run(flow, [shared], output), (error) => ambiguous(error) && error.message.includes('本次没有输出任何文件') && error.detailLines[0].includes('查找「_X0041_」'));
  // 内联文字：运行读到那一行时拒绝，并指出单元格。
  const inline = await build('inline.xlsx', [['ACA01', 20], ['AC_X0041_01', 10]], { inline: true });
  await assert.rejects(run(flow, [inline], output), (error) => ambiguous(error) && error.detailLines[0].includes('sheet「S」的单元格 A3'), '内联文字给出位置');
  assert.deepEqual(fs.readdirSync(output), []);

  // 小写的 _x0041_ 照 Excel 的读法解开；已保护的字面串（_x005F_X0041_ 读出来就是 _X0041_）不受影响。
  const lower = await build('lower.xlsx', [['AC_x0041_01', 1]]);
  const lowerRun = await run(flow, [lower], output, { runStamp: '20260107_090001' });
  assert.equal(fs.readFileSync(path.join(lowerRun.outputDir, 'A.csv'), 'utf8'), '\ufeffID,Amount\r\nACA01,1\r\n');
  const literal = await build('literal.xlsx', [['AC_x005F_X0041_01', 2]]);
  const literalRun = await run(flow, [literal], output, { runStamp: '20260107_090002' });
  assert.equal(fs.readFileSync(path.join(literalRun.outputDir, 'B.csv'), 'utf8'), '\ufeffID,Amount\r\nAC_X0041_01,2\r\n');
  // csv 没有这种转义：照字面处理。
  const csv = path.join(input, 'plain.csv');
  fs.writeFileSync(csv, 'ID,Amount\nAC_X0041_01,3\nACA01,4\n');
  const csvRun = await run(flow, [csv], output, { runStamp: '20260107_090003' });
  assert.equal(fs.readFileSync(path.join(csvRun.outputDir, 'A.csv'), 'utf8'), '\ufeffID,Amount\r\nACA01,4\r\n');
  assert.equal(fs.readFileSync(path.join(csvRun.outputDir, 'B.csv'), 'utf8'), '\ufeffID,Amount\r\nAC_X0041_01,3\r\n');
});
