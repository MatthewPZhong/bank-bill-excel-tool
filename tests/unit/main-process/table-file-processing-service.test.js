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
  assert.equal((await service.importFiles(files, { flowId })).status, 'success');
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
  assert.match(result.message, /未命中任何分组 1 行（没有写进分组文件，仍在合并文件里）/);
  // 未命中的取值是字段值：结果提示里不出现，只在数据管理【查看】里看。
  assert.deepEqual(result.detailLines, [`输出位置：${result.outputDir}`, '未命中的取值可在「数据管理」的执行记录里点【查看】。']);
  assert.equal(JSON.stringify(result).includes('EUR'), false);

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
  // 写法不对的日期不当成「没选日期」去列出、导出全部记录。
  for (const date of ['2026-08', '2026/08/11', '2026-02-30', 20260811]) {
    const invalid = service.listRecords({ section: 'runs', date });
    assert.deepEqual([invalid.status, invalid.rows], ['error', undefined], String(date));
    const target = path.join(output, 'invalid-date.xlsx');
    assert.match((await service.exportRecords({ section: 'runs', date }, target)).message, /日期无效/, String(date));
    assert.equal(fs.existsSync(target), false);
  }

  // 运行成功后清空已选文件；默认输出目录记到流程上；活动日志不含字段值。
  assert.equal(service.state({ flowId }).selection.fileCount, 0);
  assert.equal(service.checkRunnable({ flowId }).message, '请先导入文件');
  assert.equal(catalog.getFlow(flowId).lastOutputDir, output);
  assert.equal(JSON.stringify(logs).includes('EUR'), false);
  // 活动日志的 details 是字符串数组（真实日志只收这种形式），计数都在里面。
  const finished = logs.find((entry) => /运行完成/.test(entry.message));
  assert.ok(Array.isArray(finished.details) && finished.details.every((line) => typeof line === 'string'));
  for (const line of ['流程：按币种拆分', '输入文件数：2', '输入行数：5', '输出文件数：3', '输出行数：4', '未命中行数：1']) {
    assert.ok(finished.details.includes(line), `活动日志缺少「${line}」`);
  }
  // 带数透表的 xlsx：sheet 数含数透 sheet。
  assert.deepEqual(detail.outputs.map((file) => file.sheetCount), [2, 2, 2]);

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
  await service.importFiles([...files, bad], { flowId });
  const selection = service.state({ flowId }).selection;
  assert.equal(selection.ok, false);
  assert.match(selection.message, /其中 1 个不能用：bad\.xlsx（表头与流程不一致）/);
  assert.ok(selection.detailLines.some((line) => line.includes('第 2 列：流程要求「Region」，文件是「amount」')));
  assert.ok(selection.detailLines.some((line) => line.includes('核对的是 sheet「Sheet1」')));
  assert.equal(service.checkRunnable({ flowId }).status, 'error');

  const single = service.saveFlow({ ...splitFlow({ alsoOutputMerged: false }), name: '单文件拆分', chain: 'split' }).id;
  await service.importFiles(files, { flowId: single });
  assert.match(service.state({ flowId: single }).selection.message, /「拆分」流程一次只处理 1 个文件，现在选了 2 个/);
  assert.equal(service.checkRunnable({ flowId: single }).status, 'error');
});

test('运行失败与取消都不留输出文件，执行记录照写', async (t) => {
  const { make, files, output, input } = await setup(t);
  const service = make();
  const flowId = service.saveFlow(splitFlow()).id;

  // 导入之后文件被换成表头不同的内容：运行时逐个 sheet 核对表头，整次失败。
  await service.importFiles(files, { flowId });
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
  await cancelService.importFiles([...files, path.join(input, 'day-2.xlsx')], { flowId });
  const pending = cancelService.run({ flowId, outputDir: output });
  assert.equal(cancelService.state({ flowId }).active.kind, 'run');
  assert.equal((await cancelService.importFiles(files, { flowId })).status, 'busy');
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
  await service.importFiles(files, { flowId });
  const warned = await service.run({ flowId, outputDir: output });
  assert.equal(warned.status, 'confirm');
  assert.ok(warned.detailLines.some((line) => line.startsWith('剩余空间：10 B')));
  assert.deepEqual(fs.readdirSync(output), []);
  assert.equal(service.takePendingRun(flowId), output);
  assert.equal(service.takePendingRun(flowId), '');
  assert.equal((await service.run({ flowId, outputDir: output, confirmLowSpace: true })).status, 'success');
});

test('已导入的文件只属于导入时所选的流程：换流程即清空，不能拿去运行另一个流程', async (t) => {
  const { make, files, output } = await setup(t);
  const service = make();
  const first = service.saveFlow(splitFlow()).id;
  const second = service.saveFlow({ ...splitFlow(), name: '另一种拆法' }).id;
  assert.equal((await service.importFiles(files)).message, '请先选择流程');
  await service.importFiles(files, { flowId: first });

  // 界面没刷新、直接拿另一个（表头相同的）流程运行：主进程自己拦住，不产生任何输出。
  assert.equal(service.checkRunnable({ flowId: second }).message, '请先导入文件');
  assert.equal((await service.run({ flowId: second, outputDir: output })).message, '请先导入文件');
  assert.deepEqual(fs.readdirSync(output), []);
  assert.equal(service.checkRunnable({ flowId: first }).status, 'ready');

  // 界面换到另一个流程：已选文件清掉，换回来也不再有。
  assert.equal(service.state({ flowId: second }).selection.fileCount, 0);
  assert.equal(service.state({ flowId: first }).selection.fileCount, 0);
  assert.equal(service.checkRunnable({ flowId: first }).message, '请先导入文件');

  // 删掉文件所属的流程同样清空。
  await service.importFiles(files, { flowId: second });
  assert.equal(service.state().selection.fileCount, 2);
  service.deleteFlow(second);
  assert.equal(service.state().selection.fileCount, 0);
});

test('文件已写好而执行记录存不进主库：照常报完成并提醒，清空已选文件，不让同一批文件被重跑', async (t) => {
  const { make, catalog, files, output } = await setup(t);
  const service = make({ catalog: { ...catalog, insertRun: () => { throw new Error('attempt to write a readonly database'); } } });
  const flowId = service.saveFlow(splitFlow()).id;
  await service.importFiles(files, { flowId });
  const result = await service.run({ flowId, outputDir: output });
  assert.equal(result.status, 'success', JSON.stringify(result));
  assert.equal(result.tone, 'warning');
  assert.match(result.message, /这次的执行记录没有保存成功，输出文件不受影响/);
  assert.ok(result.detailLines.includes('执行记录未保存：attempt to write a readonly database'));
  assert.equal(result.detailLines[0], `输出位置：${result.outputDir}`);
  assert.equal(fs.readdirSync(result.outputDir).length, 3);
  assert.equal(service.state({ flowId }).selection.fileCount, 0);
});

test('取消后没清理干净：不说「没有输出任何文件」，指出留下的文件夹', async (t) => {
  const { make, files, output } = await setup(t);
  const { EventEmitter } = require('node:events');
  const leftover = path.join(output, '按币种拆分_20260107_090000.处理中');
  const service = make({
    workerFactory: (filename, options) => {
      if (options.workerData.task !== 'run') return new Worker(filename, options);
      const fake = new EventEmitter();
      setImmediate(() => {
        fake.emit('message', { type: 'error', error: {
          message: '已取消运行', code: 'TABLE_FILE_CANCELLED', detailLines: [],
          runContext: { inputs: [], inputRowCount: 0, cleanupErrors: ['EPERM: operation not permitted'], pendingDir: leftover }
        } });
        fake.emit('exit', 0);
      });
      return fake;
    }
  });
  const flowId = service.saveFlow(splitFlow()).id;
  await service.importFiles(files, { flowId });
  const result = await service.run({ flowId, outputDir: output });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.message, '已取消运行，但有未写完的文件没能删除，请手动清理');
  assert.deepEqual(result.detailLines, ['清理未完成：EPERM: operation not permitted', `留下的文件不完整，请手动删除这个文件夹：${leftover}`]);
  assert.equal(service.listRecords({ section: 'runs' }).rows[0].outputDir, leftover);
});

test('重新导入时选了新一批文件，上一批就作废：新一批超限、读不了或被取消时不能再拿上一批运行', async (t) => {
  const { make, files, input } = await setup(t);
  const service = make();
  const flowId = service.saveFlow(splitFlow()).id;
  await service.importFiles(files, { flowId });
  assert.equal(service.checkRunnable({ flowId }).status, 'ready');
  const tooMany = Array.from({ length: 501 }, (_item, index) => path.join(input, `more-${index}.csv`));
  assert.match((await service.importFiles(tooMany, { flowId })).message, /一次最多选 500 个文件/);
  assert.equal(service.state({ flowId }).selection.fileCount, 0);
  assert.equal(service.checkRunnable({ flowId }).message, '请先导入文件');

  // 不是 UTF-8 的 csv：导入时指出，并带上怎么处理。
  const gbk = path.join(input, 'gbk.csv');
  fs.writeFileSync(gbk, Buffer.concat([Buffer.from('Currency,Region,Amount,Date\r\n'), Buffer.from([0xd6, 0xd0]), Buffer.from(',HK,1,2026-01-05\r\n')]));
  await service.importFiles([gbk], { flowId });
  const selection = service.state({ flowId }).selection;
  assert.match(selection.message, /gbk\.csv（读不了：文件「gbk\.csv」不是 UTF-8 编码/);
  assert.ok(selection.detailLines.some((line) => line.includes('另存为「CSV UTF-8')), selection.detailLines.join('|'));
});

test('上一次的运行结果只在它所属的流程下显示；导出的记录里文件名、流程名原样不变', async (t) => {
  const { make, files, output } = await setup(t);
  const service = make();
  const first = service.saveFlow({ ...splitFlow(), name: 'A_x0042_' }).id;
  const second = service.saveFlow({ ...splitFlow(), name: '另一种拆法' }).id;
  await service.importFiles(files, { flowId: first });
  assert.equal((await service.run({ flowId: first, outputDir: output })).status, 'success');
  assert.match(service.state({ flowId: first }).lastOutcome.message, /运行完成/);
  assert.equal(service.state({ flowId: second }).lastOutcome, null);
  assert.match(service.state({ flowId: first }).lastOutcome.message, /运行完成/, '换回来还在');

  const exportPath = path.join(output, 'runs.xlsx');
  assert.equal((await service.exportRecords({ section: 'outputs' }, exportPath)).status, 'success');
  const rows = (await readWorkbook(exportPath))[0].rows;
  assert.deepEqual(rows.slice(1).map((row) => [row[1], row[3]]), [['A_x0042_', 'A_x0042_.xlsx'], ['A_x0042_', 'USD.xlsx'], ['A_x0042_', 'HKD.xlsx']]);
  assert.equal(typeof rows[1][5], 'number', '大小、行数仍是数字');
});
