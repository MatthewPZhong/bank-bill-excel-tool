// 表格文件数据处理 集成验证（真实 AppDatabase 完整启动迁移 + 真实 xlsx / csv 读写 + 真实后台线程）
//   覆盖：首次启动建表且重启可重复迁移；流程保存后重启仍在；「合并 → 拆分」按多字段分组输出 xlsx，用另一套读取器（SheetJS）回读，
//         数透 sheet 排在明细前、指定为数字的字段是数值、账号的前导零保留、各输出文件行数与金额合计同独立写定的期望一致、行数守恒；
//         csv 输出带 BOM 且旁边有同名加「_汇总」的 xlsx；运行时文件表头已变则整次失败、不留输出文件夹、执行记录照写；
//         「拆分」流程选多个文件不运行；执行记录三栏的日期与查询、导出、删除（不动输出文件），重启后记录仍在；
//         活动日志只记计数，不含字段值、金额与文件路径。
//
// 流程与执行记录在主库 table_file_*；明细行不进任何数据库。全部数据为临时合成数据。
// 用法：node scripts/integration/table-file-processing-flow.js

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { AppDatabase } = require('../../src/backend/database');
const { createTableFileProcessingService } = require('../../src/main-process/table-file-processing/service');

const TABLES = ['table_file_flows', 'table_file_run_inputs', 'table_file_run_outputs', 'table_file_runs'];
const HEADERS = ['Currency', 'Region', 'Account', 'Amount', 'Date'];
const day = (d) => new Date(Date.UTC(2026, 7, d));

async function writeSheet(filePath, rows, headers = HEADERS) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sheet1');
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  sheet.getColumn(3).numFmt = '@'; // 账号按文本写，保留前导零
  sheet.getColumn(5).numFmt = 'yyyy-mm-dd';
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}

// 用 SheetJS 回读（与写出所用的实现不是同一套）。
function readBack(filePath) {
  const workbook = XLSX.readFile(filePath, { cellNF: true });
  return workbook.SheetNames.map((name) => ({
    name,
    sheet: workbook.Sheets[name],
    rows: XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: null, raw: true })
  }));
}

async function run() {
  console.log('==== 表格文件数据处理 流程、运行与执行记录 集成验证 ====');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-processing-flow-'));
  const userData = path.join(temporary, 'userData');
  const files = path.join(temporary, 'files');
  const outputs = path.join(temporary, 'outputs');
  for (const directory of [userData, files, outputs]) fs.mkdirSync(directory, { recursive: true });
  const dbPath = path.join(userData, 'tool-data.sqlite');
  const file = (name) => path.join(files, name);

  const logs = [];
  let tick = 0;
  // 每次取时间往后推 1 秒：两次运行的输出文件夹名不同。
  const now = () => new Date(2026, 7, 11, 9, 30, tick++);
  let database = new AppDatabase(dbPath);
  database.init();
  const makeService = () => createTableFileProcessingService({ catalog: database.tableFileProcessingCatalog(), log: (entry) => logs.push(entry), now });
  let service = makeService();
  const results = [];
  const ids = {};
  const inputs = {};
  let firstRun = null;

  const splitFlow = {
    name: '月度流水拆分',
    chain: 'merge-split',
    config: {
      expectedHeaders: HEADERS,
      sampleFileName: '流水_2.xlsx',
      alsoOutputMerged: true,
      split: { mode: 'field', groups: [
        { fileName: 'USD-HK', conditions: [{ field: 'Currency', values: 'USD' }, { field: 'Region', values: 'HK' }] },
        { fileName: 'USD-其他', conditions: [{ field: 'Currency', values: 'USD' }, { field: 'Region', values: 'US\nSG' }] },
        { fileName: 'HKD', conditions: [{ field: 'Currency', values: 'HKD' }] }
      ] },
      output: { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }] },
      pivots: [{ sheetName: '按地区', rowFields: ['Region'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }, { field: 'Amount', agg: 'count' }], filters: [], totalRow: true }]
    }
  };

  const cases = [
    ['首次启动建表，重启时迁移可重复执行', async () => {
      const names = () => database.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'table_file_%' ORDER BY name`)
        .all().map((row) => row.name);
      assert.deepEqual(names(), TABLES);
      database.close();
      database = new AppDatabase(dbPath);
      database.init();
      service = makeService();
      assert.deepEqual(names(), TABLES);
      assert.equal(database.getEnabledModules().includes('table-file-processing'), false, '默认不启用，由用户从功能收纳里打开');
    }],
    ['保存流程：分组重叠不让保存；保存后重启仍在，序号按位次连续', async () => {
      const overlapping = { ...splitFlow, config: { ...splitFlow.config, split: { mode: 'field', groups: [
        { fileName: 'A', conditions: [{ field: 'Currency', values: 'USD' }] },
        { fileName: 'B', conditions: [{ field: 'Region', values: 'HK' }] }
      ] } } };
      const rejected = service.saveFlow(overlapping);
      assert.equal(rejected.status, 'error');
      assert.match(rejected.message, /可能同时命中同一行，不能保存/);
      ids.split = service.saveFlow(splitFlow).id;
      ids.csv = service.saveFlow({ name: '按币种出 csv', chain: 'merge-split', config: { ...splitFlow.config, alsoOutputMerged: false,
        split: { mode: 'field', groups: [{ fileName: 'USD', conditions: [{ field: 'Currency', values: 'USD' }] }] }, output: { format: 'csv', fieldFormats: [] } } }).id;
      ids.single = service.saveFlow({ name: '单文件按行拆', chain: 'split', config: { expectedHeaders: HEADERS, split: { mode: 'rows', rowsPerFile: 100 },
        output: { format: 'xlsx', fieldFormats: [] }, pivots: [] } }).id;
      ids.temp = service.saveFlow({ name: '临时', chain: 'merge', config: { expectedHeaders: HEADERS, output: { format: 'xlsx', fieldFormats: [] }, pivots: [] } }).id;
      assert.equal(service.deleteFlow(ids.temp).status, 'success');
      database.close();
      database = new AppDatabase(dbPath);
      database.init();
      service = makeService();
      assert.deepEqual(service.state().flows.map((flow) => [flow.name, flow.chainLabel, flow.format]),
        [['月度流水拆分', '合并 → 拆分', 'xlsx'], ['按币种出 csv', '合并 → 拆分', 'csv'], ['单文件按行拆', '拆分', 'xlsx']]);
      assert.deepEqual(service.getFlow(ids.split).flow.config.split.groups[1].conditions[1], { field: 'Region', values: ['US', 'SG'] });
    }],
    ['合并 → 拆分：按文件名自然排序读入，多字段分组输出 xlsx，行数与金额守恒', async () => {
      // 金额：xlsx 里是数字，csv 里是带千分位 / 括号负数的文本；账号带前导零。
      inputs.a = await writeSheet(file('流水_10.xlsx'), [['USD', 'HK', '00123', 100.5, day(5)], ['HKD', 'HK', '00456', 20, day(6)], ['EUR', 'DE', '00789', 7, day(6)]]);
      inputs.b = await writeSheet(file('流水_2.xlsx'), [['USD', 'US', '00123', 0.1, day(5)], ['USD', 'HK', '00123', 0.2, day(7)], ['USD', 'SG', '00999', 3, day(7)]]);
      inputs.c = file('流水_3.csv');
      fs.writeFileSync(inputs.c, 'Currency,Region,Account,Amount,Date\r\nUSD,HK,00123,"1,234.50",2026-08-05\r\nHKD,HK,00456,(5),2026-08-08\r\nUSD,JP,00321,9,2026-08-08\r\n');
      const imported = await service.importFiles([inputs.a, inputs.b, inputs.c]);
      assert.equal(imported.status, 'success', imported.message);
      const selection = service.state({ flowId: ids.split }).selection;
      assert.deepEqual(selection.files.map((item) => item.fileName), ['流水_2.xlsx', '流水_3.csv', '流水_10.xlsx']);
      assert.equal(selection.ok, true, selection.message);

      firstRun = await service.run({ flowId: ids.split, outputDir: outputs });
      assert.equal(firstRun.status, 'success', `${firstRun.message}\n${(firstRun.detailLines || []).join('\n')}`);
      assert.match(firstRun.message, /输入 3 个文件 9 行，输出 4 个文件（合并文件 9 行，拆分文件合计 7 行），行数核对一致。未命中任何分组 2 行/);
      assert.equal(path.dirname(firstRun.outputDir), outputs);
      assert.match(path.basename(firstRun.outputDir), /^月度流水拆分_20260811_0930\d{2}$/);
      assert.deepEqual(fs.readdirSync(firstRun.outputDir).sort(), ['HKD.xlsx', 'USD-HK.xlsx', 'USD-其他.xlsx', '月度流水拆分.xlsx'].sort());
      assert.deepEqual(fs.readdirSync(outputs), [path.basename(firstRun.outputDir)], '不留「处理中」临时文件夹');

      // 独立写定的期望：每个文件的（账号, 金额）按读入顺序。
      const expected = {
        'USD-HK.xlsx': [['00123', 0.2], ['00123', 1234.5], ['00123', 100.5]],
        'USD-其他.xlsx': [['00123', 0.1], ['00999', 3]],
        'HKD.xlsx': [['00456', -5], ['00456', 20]],
        '月度流水拆分.xlsx': [['00123', 0.1], ['00123', 0.2], ['00999', 3], ['00123', 1234.5], ['00456', -5], ['00321', 9], ['00123', 100.5], ['00456', 20], ['00789', 7]]
      };
      const pivotTotals = { 'USD-HK.xlsx': [1335.2, 3], 'USD-其他.xlsx': [3.1, 2], 'HKD.xlsx': [15, 2], '月度流水拆分.xlsx': [1369.3, 9] };
      let splitRows = 0;
      for (const [name, rows] of Object.entries(expected)) {
        const sheets = readBack(path.join(firstRun.outputDir, name));
        assert.deepEqual(sheets.map((item) => item.name), ['按地区', 'COMMON'], `${name}：数透 sheet 排在明细前`);
        const detail = sheets[1];
        assert.deepEqual(detail.rows[0], HEADERS);
        assert.deepEqual(detail.rows.slice(1).map((row) => [row[2], row[3]]), rows, `${name} 的明细`);
        assert.equal(detail.sheet.C2.t, 's', `${name}：账号保持文本`);
        assert.equal(detail.sheet.D2.t, 'n', `${name}：金额是数值`);
        assert.deepEqual(sheets[0].rows.at(-1), ['总计', ...pivotTotals[name]], `${name} 的数透表只汇总自己的数据`);
        if (name !== '月度流水拆分.xlsx') splitRows += rows.length;
      }
      assert.equal(splitRows + 2, 9, '拆分文件行数 + 未命中行数 = 输入行数');
      // 日期：xlsx 来源的日期单元格仍是日期数值，csv 来源的是文字。
      const merged = readBack(path.join(firstRun.outputDir, '月度流水拆分.xlsx'))[1];
      assert.equal(merged.sheet.E2.t, 'n');
      assert.equal(merged.sheet.E5.v, '2026-08-05');
      assert.equal(service.state({ flowId: ids.split }).selection.fileCount, 0, '运行成功后清空已选文件');
    }],
    ['csv 输出带 BOM，数透表另存为同名加「_汇总」的 xlsx', async () => {
      await service.importFiles([inputs.a, inputs.b, inputs.c]);
      const result = await service.run({ flowId: ids.csv, outputDir: outputs });
      assert.equal(result.status, 'success', result.message);
      assert.deepEqual(fs.readdirSync(result.outputDir).sort(), ['USD.csv', 'USD_汇总.xlsx'].sort());
      const bytes = fs.readFileSync(path.join(result.outputDir, 'USD.csv'));
      assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      assert.deepEqual(bytes.subarray(3).toString('utf8').split('\r\n'), [
        'Currency,Region,Account,Amount,Date',
        'USD,US,00123,0.1,2026-08-05',
        'USD,HK,00123,0.2,2026-08-07',
        'USD,SG,00999,3,2026-08-07',
        'USD,HK,00123,"1,234.50",2026-08-05',
        'USD,JP,00321,9,2026-08-08',
        'USD,HK,00123,100.5,2026-08-05',
        ''
      ]);
      const summary = readBack(path.join(result.outputDir, 'USD_汇总.xlsx'));
      assert.deepEqual(summary.map((item) => item.name), ['按地区']);
      assert.deepEqual(summary[0].rows.at(-1), ['总计', 1347.3, 6]);
    }],
    ['运行时文件表头已变：整次失败，不留输出文件夹，执行记录照写', async () => {
      const changing = await writeSheet(file('流水_20.xlsx'), [['USD', 'HK', '00123', 1, day(9)]]);
      await service.importFiles([inputs.b, changing]);
      await writeSheet(changing, [['USD', 'HK', '00123', 1, day(9)]], ['Currency', 'Region', 'Account', 'Amt', 'Date']);
      const before = fs.readdirSync(outputs).length;
      const failed = await service.run({ flowId: ids.split, outputDir: outputs });
      assert.equal(failed.status, 'error');
      assert.match(failed.message, /流水_20\.xlsx/);
      assert.ok(failed.detailLines.some((line) => /流程要求「Amount」，文件是「Amt」/.test(line)), failed.detailLines.join('\n'));
      assert.equal(fs.readdirSync(outputs).length, before, '没有新增任何文件夹');
      const record = service.listRecords({ section: 'runs' }).rows[0];
      assert.deepEqual([record.flowName, record.status, record.outputFileCount, record.outputDir], ['月度流水拆分', 'error', 0, '']);
      assert.equal(service.state({ flowId: ids.split }).selection.fileCount, 2, '失败后保留已选文件以便重试');
    }],
    ['「拆分」流程只接受 1 个文件：选了多个时不运行', async () => {
      await service.importFiles([inputs.a, inputs.b]);
      const selection = service.state({ flowId: ids.single }).selection;
      assert.equal(selection.ok, false);
      assert.match(selection.message, /一次只处理 1 个文件.*改用「合并 → 拆分」/);
      const before = service.listRecords({ section: 'runs' }).rows.length;
      const refused = await service.run({ flowId: ids.single, outputDir: outputs });
      assert.equal(refused.status, 'error');
      assert.equal(service.listRecords({ section: 'runs' }).rows.length, before, '没有开始运行，不写执行记录');
    }],
    ['执行记录：三栏按日期与关键字查询，导出后可回读，删除只删记录；重启后仍在', async () => {
      const runs = service.listRecords({ section: 'runs', date: '2026-08-11' }).rows;
      assert.deepEqual(runs.map((row) => [row.flowName, row.statusLabel, row.inputFileCount, row.inputRowCount, row.outputFileCount, row.outputRowCount, row.unmatchedRowCount]), [
        ['月度流水拆分', '失败', 2, 3, 0, 0, 0],
        ['按币种出 csv', '成功', 3, 9, 2, 6, 3],
        ['月度流水拆分', '成功', 3, 9, 4, 7, 2]
      ]);
      assert.equal(service.listRecords({ section: 'runs', date: '2026-08-12' }).rows.length, 0);
      assert.equal(service.listRecords({ section: 'runs', search: 'csv' }).rows.length, 1);
      assert.deepEqual(service.listRecords({ section: 'outputs', search: '汇总' }).rows.map((row) => [row.fileName, row.kindLabel]), [['USD_汇总.xlsx', '汇总文件']]);
      assert.equal(service.listRecords({ section: 'inputs', search: '流水_3' }).rows.length, 2);

      const detail = service.getRun(firstRun.runId).run;
      assert.deepEqual(detail.detail.conservation, { inputRowCount: 9, mergedRowCount: 9, splitRowCount: 7, unmatchedRowCount: 2, balanced: true });
      assert.deepEqual(detail.detail.unmatched.combos.map((combo) => [combo.values, combo.rowCount]).sort(), [[['EUR', 'DE'], 1], [['USD', 'JP'], 1]]);
      assert.equal(detail.config.split.groups.length, 3, '记录里留有当时的流程配置');
      assert.deepEqual(detail.outputs.map((item) => item.fileName).sort(), ['HKD.xlsx', 'USD-HK.xlsx', 'USD-其他.xlsx', '月度流水拆分.xlsx'].sort());

      const exportPath = path.join(temporary, '执行记录.xlsx');
      const exported = await service.exportRecords({ section: 'runs', date: '2026-08-11', search: '成功' }, exportPath);
      assert.equal(exported.status, 'success', exported.message);
      const sheet = readBack(exportPath)[0];
      assert.equal(sheet.name, '执行记录');
      assert.deepEqual(sheet.rows[0].slice(0, 5), ['运行时间', '流程名称', '处理链路', '结果', '输入文件数']);
      assert.deepEqual(sheet.rows.slice(1).map((row) => [row[1], row[3], row[5], row[7], row[8]]), [['按币种出 csv', '成功', 9, 6, 3], ['月度流水拆分', '成功', 9, 7, 2]]);

      const failedId = runs[0].id;
      assert.equal(service.deleteRuns([failedId]).status, 'success');
      assert.equal(fs.existsSync(firstRun.outputDir), true, '删除记录不动输出目录里的文件');
      database.close();
      database = new AppDatabase(dbPath);
      database.init();
      service = makeService();
      assert.deepEqual(service.listRecords({ section: 'runs' }).rows.map((row) => row.statusLabel), ['成功', '成功']);
      assert.equal(service.listRecords({ section: 'inputs' }).rows.length, 6);
      assert.equal(service.getRun(failedId).status, 'error');
    }],
    ['删除流程不影响已有执行记录；活动日志只记计数，不含字段值、金额与路径', async () => {
      assert.equal(service.deleteFlow(ids.csv).status, 'success');
      assert.equal(service.listRecords({ section: 'runs', search: 'csv' }).rows.length, 1);
      assert.ok(logs.some((entry) => /运行完成/.test(entry.message)));
      const text = JSON.stringify(logs);
      for (const secret of ['00123', '00456', '1234.5', '1,234.50', temporary, 'USD-HK']) {
        assert.equal(text.includes(secret), false, `活动日志里不应出现「${secret}」`);
      }
    }]
  ];

  try {
    for (const [label, body] of cases) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await body();
        results.push({ label, ok: true });
        console.log(`PASS ${label}`);
      } catch (error) {
        results.push({ label, ok: false, error });
        console.log(`FAIL ${label}\n  ${error && error.stack ? error.stack : error}`);
      }
    }
  } finally {
    try { database.close(); } catch (_error) { /* 已关闭 */ }
    fs.rmSync(temporary, { recursive: true, force: true });
  }

  const passed = results.filter((item) => item.ok).length;
  console.log(`\n==== ${passed}/${results.length} PASS ====`);
  if (passed !== results.length) {
    console.error('FAILURES:');
    results.filter((item) => !item.ok).forEach((item) => console.error(`  - ${item.label}: ${item.error && item.error.message}`));
    process.exit(1);
  }
}

run().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
