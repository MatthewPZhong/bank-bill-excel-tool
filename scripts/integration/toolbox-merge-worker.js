'use strict';
// 合并表格经真实隔离 worker 生成：Main 原始 prepare / execute + 真实 dispatchLargeSplit（mergeFiles 作业）
//   + large-split-worker + 真实发布器；csv / xls / 多 sheet xlsx 混合输入，正式 xlsx 回读后与同线程生成的结果逐格比对。
//   覆盖表头不一致（错误跨 worker 往返）、缺批次上下文与回传字段。
//   另与改动前的读写方式（CSV 整文件读取、不开启写出反压）直接生成的文件逐格比对，含单元格类型与数字格式。
//   不覆盖：Electron 主进程内的内存与卡顿（见本机 GUI 实测）、Windows 实机。
// 用法：node scripts/integration/toolbox-merge-worker.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');
const { loadHandlers, setup } = require('../../tests/helpers/toolbox-main-handlers');
const { dispatchLargeSplit } = require('../../src/main-process/toolbox-large-split-dispatch');
const { mergeToolboxFilesToXlsx } = require('../../src/main-process/toolbox-merge-io');
const { setToolboxCsvStreamingEnabled } = require('../../src/backend/toolbox-format/csv-pass');

const HEADER = ['币种', '金额', '备注'];
const rowsFor = (label, count) => Array.from({ length: count }, (_, index) => [['人民币', '美元'][index % 2], String(index + 1), `${label}-${index + 1}`]);
const BATCH_CONTEXT = { batchId: 7, batchNumber: 'MERGE-WORKER-1', taskRunId: 'merge-worker-run', taskKey: 'toolbox:merge',
  moduleId: 'toolbox', parentRunId: 'merge-worker-parent', operationKey: 'merge-worker-operation' };


// ── 与改动前的读写方式对照 ─────────────────────────────────────────────────────
// 同线程替身与真实 worker 用的是同一套新读写路径（CSV 分块读取、写出反压），两者一致不能说明输出没有变。
//   这里另用改动前的方式直接生成一份：CSV 整文件读取（关闭分块读取开关，只影响本线程，worker 线程不受影响）、
//   不开启写出反压，再与真实 worker 发布的文件逐格比对，保留单元格类型与数字格式，不统一转成字符串。
async function withLegacyReadWrite(generate) {
  setToolboxCsvStreamingEnabled(false);
  try {
    return await generate();
  } finally {
    setToolboxCsvStreamingEnabled(true);
  }
}
function typedCell(cell) {
  const value = cell.value instanceof Date ? { date: cell.value.toISOString() } : cell.value;
  return [cell.type, value, cell.numFmt || ''];
}
async function readTypedWorkbook(filePath) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(filePath);
  return book.worksheets.map((sheet) => {
    const rows = [];
    sheet.eachRow({ includeEmpty: true }, (row) => {
      const cells = [];
      row.eachCell({ includeEmpty: true }, (cell) => cells.push(typedCell(cell)));
      rows.push(cells);
    });
    return { name: sheet.name, state: sheet.state, rows };
  });
}

const cleanups = [];
const checks = [];
function check(name, fn) { checks.push({ name, fn }); }

async function createEnv({ mismatch = false } = {}) {
  const env = setup((fn) => cleanups.push(fn));
  const csv = path.join(env.root, 'a.csv');
  fs.writeFileSync(csv, [HEADER, ...rowsFor('csv', 40)].map((row) => row.join(',')).join('\r\n') + '\r\n');
  const xls = path.join(env.root, 'b.xls');
  const legacy = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(legacy, XLSX.utils.aoa_to_sheet([HEADER, ...rowsFor('xls', 30)]), '数据');
  XLSX.writeFile(legacy, xls, { bookType: 'biff8' });
  const xlsx = path.join(env.root, 'c.xlsx');
  const book = new ExcelJS.Workbook();
  const visible = book.addWorksheet('一');
  [HEADER, ...rowsFor('xlsx-1', 50)].forEach((row) => visible.addRow(row));
  const hidden = book.addWorksheet('隐藏', { state: 'hidden' });
  [HEADER, ...rowsFor('hidden', 5)].forEach((row) => hidden.addRow(row));
  const second = book.addWorksheet('二');
  [mismatch ? ['币种', '金额', '摘要'] : HEADER, ...rowsFor('xlsx-2', 20)].forEach((row) => second.addRow(row));
  await book.xlsx.writeFile(xlsx);
  return { ...env, inputs: [csv, xls, xlsx] };
}
function load(env, { realWorker }) {
  const dispatched = [];
  const overrides = { showImportOpenDialog: async (scopeName) => ({ canceled: false,
    filePaths: scopeName === 'toolbox' ? env.inputs : [env.output] }) };
  if (realWorker) {
    overrides.dispatchLargeSplit = (input) => {
      const carrier = dispatchLargeSplit(input);
      dispatched.push({ input, closed: carrier.closed });
      return carrier;
    };
  }
  return { ...loadHandlers(env, overrides), dispatched };
}
async function readWorkbook(filePath) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(filePath);
  return book.worksheets.map((sheet) => {
    const rows = [];
    sheet.eachRow({ includeEmpty: true }, (row) => rows.push(row.values.slice(1).map((value) => (value == null ? '' : String(value)))));
    return { name: sheet.name, rows };
  });
}

check('csv + xls + 多 sheet xlsx：合并经真实 worker 生成，回读与同线程结果一致，隐藏 sheet 不参与', async () => {
  const baselineEnv = await createEnv();
  const baseline = await load(baselineEnv, { realWorker: false }).run('toolbox:merge');
  assert.equal(baseline.result.status, 'success', JSON.stringify(baseline.result));
  const env = await createEnv();
  const { run, dispatched, calls } = load(env, { realWorker: true });
  const { result } = await run('toolbox:merge');
  assert.equal(result.status, 'success', JSON.stringify(result));
  assert.deepEqual(dispatched.map((item) => item.input.op), ['mergeFiles']);
  assert.equal((await dispatched[0].closed).spawned, true, '生成应在已创建并退出的 worker 内完成');
  assert.deepEqual(dispatched[0].input.filePaths.map((filePath) => path.basename(filePath)), ['a.csv', 'b.xls', 'c.xlsx']);
  assert.match(calls.publicationOptions.taskId, /^toolbox-merge-\d/);
  const actual = await readWorkbook(result.filePath);
  assert.deepEqual(actual, await readWorkbook(baseline.result.filePath));
  assert.equal(actual.length, 1);
  assert.equal(actual[0].rows.length, 1 + 40 + 30 + 50 + 20, '表头 + 四张可见表的数据行，隐藏表不计');
  assert.deepEqual(actual[0].rows[1], ['人民币', '1', 'csv-1']);
  assert.deepEqual(actual[0].rows.at(-1), ['美元', '20', 'xlsx-2-20']);
  assert.equal(actual[0].rows.some((row) => String(row[2]).startsWith('hidden-')), false);
  assert.deepEqual(result.warningSummary, baseline.result.warningSummary);
  assert.equal(fs.existsSync(path.dirname(dispatched[0].input.savePath)), false, '发布后临时目录已清理');
});

check('真实 worker 的合并结果与改动前读写方式生成的文件逐格相同（含类型与数字格式）', async () => {
  const env = setup((fn) => cleanups.push(fn));
  const header = ['币种', '金额', '日期', '标记'];
  const csv = path.join(env.root, 'typed-a.csv');
  fs.writeFileSync(csv, `\uFEFF${[header, ...Array.from({ length: 30 }, (_, index) => ['人民币', `${index}.50`, '2026-01-02', index % 2 ? 'TRUE' : '00012'])]
    .map((row) => row.map((cell) => `"${cell}"`).join(',')).join('\r\n')}\r\n`);
  const xls = path.join(env.root, 'typed-b.xls');
  const legacyBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(legacyBook, XLSX.utils.aoa_to_sheet([header, ...Array.from({ length: 30 }, (_, index) => [
    '美元', index * 1.25, new Date(Date.UTC(2026, 1, 1 + (index % 28))), index % 2 === 0])], { cellDates: true }), '数据');
  XLSX.writeFile(legacyBook, xls, { bookType: 'biff8' });
  const xlsx = path.join(env.root, 'typed-c.xlsx');
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('一');
  sheet.addRow(header);
  for (let index = 0; index < 30; index += 1) {
    const row = sheet.addRow(['港币', index * 2.5, new Date(Date.UTC(2026, 2, 1 + (index % 28))), { formula: `B${index + 2}>10`, result: index * 2.5 > 10 }]);
    row.getCell(2).numFmt = '#,##0.00';
    row.getCell(3).numFmt = 'yyyy-mm-dd';
  }
  await book.xlsx.writeFile(xlsx);
  const typedEnv = { ...env, inputs: [csv, xls, xlsx] };

  const legacyPath = path.join(env.root, 'legacy-merged.xlsx');
  await withLegacyReadWrite(() => mergeToolboxFilesToXlsx({ filePaths: typedEnv.inputs, savePath: legacyPath }));
  const { run, dispatched } = load(typedEnv, { realWorker: true });
  const { result } = await run('toolbox:merge');
  assert.equal(result.status, 'success', JSON.stringify(result));
  assert.equal((await dispatched[0].closed).spawned, true);
  const typed = await readTypedWorkbook(result.filePath);
  assert.deepEqual(typed, await readTypedWorkbook(legacyPath));
  assert.equal(typed[0].rows.length, 1 + 90);
  const kinds = new Set(typed[0].rows.slice(1).flatMap((row) => row.map((cell) => cell[0])));
  assert.ok(kinds.size >= 3, `单元格类型种类：${[...kinds].join(',')}`);
});

check('表头不一致：worker 内的报错跨线程后，消息、明细行与错误代码与同线程一致，不发布', async () => {
  const baselineEnv = await createEnv({ mismatch: true });
  const baseline = await load(baselineEnv, { realWorker: false }).run('toolbox:merge');
  assert.equal(baseline.result.status, 'failed');
  const env = await createEnv({ mismatch: true });
  const { run, dispatched, calls } = load(env, { realWorker: true });
  const { result } = await run('toolbox:merge');
  assert.equal(result.status, 'failed');
  assert.ok(result.message && result.detailLines.length > 0, JSON.stringify(result));
  assert.deepEqual([result.message, result.detailLines, result.code], [baseline.result.message, baseline.result.detailLines, baseline.result.code]);
  assert.equal((await dispatched[0].closed).spawned, true);
  assert.equal(calls.publication, 0);
  assert.deepEqual(fs.readdirSync(env.output), []);
  assert.equal(fs.existsSync(path.dirname(dispatched[0].input.savePath)), false, '失败后临时目录已清理');
});

check('回传只含固定字段：不带逐文件路径清单', async () => {
  const env = await createEnv();
  const savePath = path.join(env.root, 'direct.xlsx');
  const result = await dispatchLargeSplit({ op: 'mergeFiles', filePaths: env.inputs, savePath, sheetBaseName: 'COMMON', batchContext: BATCH_CONTEXT }).promise;
  assert.deepEqual(Object.keys(result).sort(), ['baseHeaders', 'byteSize', 'dataRowCount', 'fileCount', 'inputSheetCount', 'outputId',
    'savePath', 'sha256', 'sheetCount', 'skippedEmptySheetCount', 'skippedHiddenSheetCount', 'styleStats', 'warningSummary']);
  assert.deepEqual([result.outputId, result.fileCount, result.inputSheetCount, result.skippedHiddenSheetCount, result.dataRowCount, result.sheetCount],
    ['merge-1', 3, 4, 1, 140, 1]);
  assert.deepEqual(result.baseHeaders, HEADER);
  assert.equal(result.byteSize, fs.statSync(savePath).size);
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
});

check('缺批次上下文：worker 拒绝合并，不生成文件', async () => {
  const env = await createEnv();
  const savePath = path.join(env.root, 'no-context.xlsx');
  await assert.rejects(dispatchLargeSplit({ op: 'mergeFiles', filePaths: env.inputs, savePath }).promise, /batchContext 缺失/);
  assert.equal(fs.existsSync(savePath), false);
});

(async () => {
  console.log('==== 工具箱合并 worker 集成验证 ====');
  let passed = 0;
  const failures = [];
  try {
    for (const { name, fn } of checks) {
      try {
        await fn();
        passed += 1;
        console.log(`PASS ${name}`);
      } catch (error) {
        failures.push(name);
        console.log(`FAIL ${name}\n  ${error && error.stack ? error.stack : error}`);
      }
    }
  } finally {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  }
  console.log(`\n==== ${passed}/${checks.length} ${failures.length ? 'FAIL' : 'PASS'} ====`);
  if (failures.length) {
    console.error('FAILURES', failures);
    process.exitCode = 1;
  }
})().catch((error) => { console.error('FAILURES', error); process.exitCode = 1; });
