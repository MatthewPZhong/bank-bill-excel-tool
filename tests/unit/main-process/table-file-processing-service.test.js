'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const ExcelJS = require('exceljs');
const { ensureTableFileProcessingSupport } = require('../../../src/backend/database/migrations');
const { createTableFileProcessingRepository } = require('../../../src/backend/database/table-file-processing-repository');
const { createTableFileProcessingService } = require('../../../src/main-process/table-file-processing/service');

// 合成数据：币种、地区、金额、日期四列；金额与名称均为虚构。
const HEADERS = ['Currency', 'Region', 'Amount', 'Date'];
async function writeSheet(filePath, rows, headers = HEADERS) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sheet1');
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-processing-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  ensureTableFileProcessingSupport(db);
  ensureTableFileProcessingSupport(db); // 建表可重复执行
  const logs = [];
  const catalog = createTableFileProcessingRepository(db);
  const make = (overrides = {}) => createTableFileProcessingService({
    catalog,
    log: (entry) => logs.push(entry),
    freeBytes: async () => Number.MAX_SAFE_INTEGER,
    workerFactory: (filename, options) => new Worker(filename, options),
    ...overrides
  });
  const input = path.join(dir, 'in');
  const output = path.join(dir, 'out');
  fs.mkdirSync(input);
  fs.mkdirSync(output);
  const a = await writeSheet(path.join(input, 'day-2.xlsx'), [['USD', 'HK', 10, '2026-01-05'], ['HKD', 'HK', 20, '2026-01-05'], ['EUR', 'DE', 30, '2026-01-06']]);
  const b = await writeSheet(path.join(input, 'day-10.xlsx'), [['USD', 'US', 1.5, '2026-01-07'], ['USD', 'HK', 2.5, '2026-01-07']]);
  return { dir, db, catalog, make, logs, input, output, files: [b, a] };
}

const splitFlow = (overrides = {}) => ({
  name: '按币种拆分',
  chain: 'merge-split',
  config: {
    expectedHeaders: HEADERS,
    sampleFileName: 'day-2.xlsx',
    alsoOutputMerged: true,
    split: { mode: 'field', groups: [
      { fileName: 'USD', conditions: [{ field: 'Currency', values: 'USD' }] },
      { fileName: 'HKD', conditions: [{ field: 'Currency', values: 'HKD\nJPY' }] }
    ] },
    output: { format: 'xlsx', fieldFormats: [] },
    pivots: [{ sheetName: '按地区', rowFields: ['Region'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }],
    ...overrides
  }
});

test('保存流程：校验不通过时不入库并说明原因，名称不可重复', async (t) => {
  const { make, catalog } = await setup(t);
  const service = make();
  const overlapping = splitFlow({ split: { mode: 'field', groups: [
    { fileName: 'A', conditions: [{ field: 'Currency', values: 'USD' }] },
    { fileName: 'B', conditions: [{ field: 'Region', values: 'HK' }] }
  ] } });
  const rejected = service.saveFlow(overlapping);
  assert.equal(rejected.status, 'error');
  assert.match(rejected.message, /分组 1「A」与分组 2「B」可能同时命中同一行/);
  assert.equal(catalog.listFlows().length, 0);

  const saved = service.saveFlow(splitFlow());
  assert.equal(saved.status, 'success');
  assert.match(service.saveFlow({ ...splitFlow(), name: ' 按币种拆分 ' }).message, /已经有名为/);
  const renamed = service.saveFlow({ ...splitFlow(), id: saved.id, name: '按币种拆分2' });
  assert.equal(renamed.status, 'success');
  assert.deepEqual(service.state().flows.map((flow) => [flow.name, flow.chainLabel, flow.format]), [['按币种拆分2', '合并 → 拆分', 'xlsx']]);
  assert.equal(service.getFlow(saved.id).flow.config.split.groups[1].conditions[0].values.join(','), 'HKD,JPY');
});

test('导入文件按文件名自然排序并核对表头；运行写出文件与执行记录，行数守恒', async (t) => {
  const { make, catalog, files, output, logs } = await setup(t);
  const service = make();
  const flowId = service.saveFlow(splitFlow()).id;

  assert.equal(service.checkRunnable({ flowId }).message, '请先导入文件');
  assert.equal((await service.importFiles(files)).status, 'success');
  const selection = service.state({ flowId }).selection;
  assert.equal(selection.ok, true);
  assert.deepEqual(selection.files.map((file) => file.fileName), ['day-2.xlsx', 'day-10.xlsx']);
  assert.match(selection.message, /已选 2 个文件.*表头与流程一致/);
  assert.equal(service.checkRunnable({ flowId }).status, 'ready');

  const result = await service.run({ flowId, outputDir: output });
  assert.equal(result.status, 'success', JSON.stringify(result));
  assert.equal(result.tone, 'warning');
  assert.match(result.message, /输入 2 个文件 5 行，输出 3 个文件（合并文件 5 行，拆分文件合计 4 行），行数核对一致。未命中任何分组 1 行/);
  assert.match(result.message, /输出文件夹：按币种拆分_\d{8}_\d{6}$/);
  assert.deepEqual(result.detailLines, [`输出位置：${result.outputDir}`, '未命中：Currency=EUR — 1 行']);

  const entries = fs.readdirSync(output);
  assert.equal(entries.length, 1);
  assert.match(entries[0], /^按币种拆分_\d{8}_\d{6}$/);
  const runDir = path.join(output, entries[0]);
  assert.deepEqual(fs.readdirSync(runDir).sort(), ['HKD.xlsx', 'USD.xlsx', '按币种拆分.xlsx']);
  const usd = await readWorkbook(path.join(runDir, 'USD.xlsx'));
  assert.deepEqual(usd.map((sheet) => sheet.name), ['按地区', 'COMMON']);
  assert.deepEqual(usd[0].rows, [['Region', '求和：Amount'], ['HK', 12.5], ['US', 1.5], ['总计', 14]]);
  assert.deepEqual(usd[1].rows.map((row) => row[2]), ['Amount', 10, 1.5, 2.5]);
  const merged = await readWorkbook(path.join(runDir, '按币种拆分.xlsx'));
  assert.equal(merged[1].rows.length, 6);

  const runs = service.listRecords({ section: 'runs' }).rows;
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].statusLabel, runs[0].inputFileCount, runs[0].inputRowCount, runs[0].outputFileCount, runs[0].outputRowCount, runs[0].unmatchedRowCount],
    ['成功', 2, 5, 3, 4, 1]);
  const detail = service.getRun(runs[0].id).run;
  assert.equal(detail.detail.conservation.balanced, true);
  assert.deepEqual(detail.detail.unmatched.combos, [{ values: ['EUR'], rowCount: 1 }]);
  assert.deepEqual(detail.inputs.map((file) => [file.fileName, file.rowCount]), [['day-2.xlsx', 3], ['day-10.xlsx', 2]]);
  assert.deepEqual(detail.outputs.map((file) => [file.fileName, file.kindLabel, file.rowCount]),
    [['按币种拆分.xlsx', '合并文件', 5], ['USD.xlsx', '分组文件', 3], ['HKD.xlsx', '分组文件', 1]]);
  assert.equal(detail.config.split.groups.length, 2);
  assert.equal(service.listRecords({ section: 'inputs' }).rows.length, 2);
  assert.equal(service.listRecords({ section: 'outputs', search: 'usd' }).rows.length, 1);
  assert.equal(service.listRecords({ section: 'runs', date: '2000-01-01' }).rows.length, 0);

  // 运行成功后清空已选文件；默认输出目录记到流程上；活动日志不含字段值。
  assert.equal(service.state({ flowId }).selection.fileCount, 0);
  assert.equal(service.checkRunnable({ flowId }).message, '请先导入文件');
  assert.equal(catalog.getFlow(flowId).lastOutputDir, output);
  assert.equal(JSON.stringify(logs).includes('EUR'), false);

  // 删除流程不影响记录；删除记录不动输出目录。
  assert.equal(service.deleteFlow(flowId).status, 'success');
  assert.equal(service.getRun(runs[0].id).run.flowName, '按币种拆分');
  const exportPath = path.join(output, 'records.xlsx');
  assert.equal((await service.exportRecords({ section: 'outputs' }, exportPath)).status, 'success');
  assert.equal((await readWorkbook(exportPath))[0].rows.length, 4);
  assert.equal(service.deleteRuns([runs[0].id]).deleted, 1);
  assert.equal(service.listRecords({ section: 'outputs' }).rows.length, 0);
  assert.equal(fs.existsSync(path.join(runDir, 'USD.xlsx')), true);
});

test('表头不符的文件在导入时指出；「拆分」流程只接受 1 个文件', async (t) => {
  const { make, files, input } = await setup(t);
  const service = make();
  const flowId = service.saveFlow(splitFlow()).id;
  const bad = await writeSheet(path.join(input, 'bad.xlsx'), [['USD', 1]], ['Currency', 'amount']);
  await service.importFiles([...files, bad]);
  const selection = service.state({ flowId }).selection;
  assert.equal(selection.ok, false);
  assert.match(selection.message, /其中 1 个不能用：bad\.xlsx（表头与流程不一致）/);
  assert.ok(selection.detailLines.some((line) => line.includes('第 2 列：流程要求「Region」，文件是「amount」')));
  assert.equal(service.checkRunnable({ flowId }).status, 'error');

  const single = service.saveFlow({ ...splitFlow({ alsoOutputMerged: false }), name: '单文件拆分', chain: 'split' }).id;
  await service.importFiles(files);
  assert.match(service.state({ flowId: single }).selection.message, /「拆分」流程一次只处理 1 个文件，现在选了 2 个/);
  assert.equal(service.checkRunnable({ flowId: single }).status, 'error');
});

test('运行失败与取消都不留输出文件，执行记录照写', async (t) => {
  const { make, files, output, input } = await setup(t);
  const service = make();
  const flowId = service.saveFlow(splitFlow()).id;

  // 导入之后文件被换成表头不同的内容：运行时逐个 sheet 核对表头，整次失败。
  await service.importFiles(files);
  await writeSheet(files[0], [['USD', 1]], ['Currency', 'Amount']);
  const failed = await service.run({ flowId, outputDir: output });
  assert.equal(failed.status, 'error');
  assert.match(failed.message, /运行失败：文件「day-10\.xlsx」的 sheet「Sheet1」表头与流程要求的不一致/);
  assert.deepEqual(fs.readdirSync(output), []);
  assert.equal(service.listRecords({ section: 'runs' }).rows[0].statusLabel, '失败');
  assert.equal(service.state({ flowId }).selection.fileCount, 2); // 失败后保留已选文件，可修正后重试

  // 取消：运行已受理、线程尚未启动时置取消标记；运行期间其他任务返回忙。
  await writeSheet(files[0], [['USD', 'US', 1.5, '2026-01-07']]);
  const cancelService = make();
  await cancelService.importFiles([...files, path.join(input, 'day-2.xlsx')]);
  const pending = cancelService.run({ flowId, outputDir: output });
  assert.equal(cancelService.state({ flowId }).active.kind, 'run');
  assert.equal((await cancelService.importFiles(files)).status, 'busy');
  cancelService.cancel();
  const cancelled = await pending;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.message, '已取消运行，没有输出任何文件');
  assert.deepEqual(fs.readdirSync(output), []);
  assert.deepEqual(cancelService.listRecords({ section: 'runs' }).rows.map((row) => row.statusLabel), ['已取消', '失败']);
});

test('磁盘空间不足时先提醒，确认后沿用所选目录继续', async (t) => {
  const { make, files, output } = await setup(t);
  const service = make({ freeBytes: async () => 10 });
  const flowId = service.saveFlow(splitFlow()).id;
  await service.importFiles(files);
  const warned = await service.run({ flowId, outputDir: output });
  assert.equal(warned.status, 'confirm');
  assert.ok(warned.detailLines.some((line) => line.startsWith('剩余空间：10 B')));
  assert.deepEqual(fs.readdirSync(output), []);
  assert.equal(service.takePendingRun(flowId), output);
  assert.equal(service.takePendingRun(flowId), '');
  assert.equal((await service.run({ flowId, outputDir: output, confirmLowSpace: true })).status, 'success');
});
