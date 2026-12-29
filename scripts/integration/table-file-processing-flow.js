// 表格文件数据处理 集成验证（真实 AppDatabase 完整启动迁移 + 真实 xlsx / csv 读写 + 真实后台线程）
//   覆盖：首次启动建表且重启可重复迁移；流程保存后重启仍在；「合并 → 拆分」按多字段分组输出 xlsx，用另一套读取器（SheetJS）回读，
//         数透 sheet 排在明细前、指定为数字的字段是数值、账号的前导零保留、各输出文件行数与金额合计同独立写定的期望一致、行数守恒；
//         csv 输出带 BOM 且旁边有同名加「_汇总」的 xlsx；运行时文件表头已变则整次失败、不留输出文件夹、执行记录照写；
//         「拆分」流程选多个文件不运行；执行记录三栏的日期与查询、导出、删除（不动输出文件），重启后记录仍在；
//         首列为空的行不串列（用 SheetJS 逐格回读）；不是 UTF-8 的 csv 在导入时指出、不能运行；
//         公式没有保存计算结果的 xlsx 整次失败并指出单元格、执行记录照写；xls 里只有错误值的行照原文输出并计入「未计入求和」；
//         xlsx 文字里大写的 _XHHHH_ 写法在导入时就指出、不能运行；
//         csv 的引号没有关闭、金额里的逗号没加引号多拆出一列时整次失败并指出行号（混入省略了空列的正常短行也一样），
//         各行末尾统一多写逗号的照常输出并提醒核对，前一列带货币符号的余额被拆开时照常输出并提示核对，导出执行记录覆盖已有文件；
//         1904 日期系统的工作簿里，日期、时刻、时长写进明细与数透都不变；数据管理的日期写法不对时报错，不当成全部日期；
//         活动日志只记计数，不含字段值、金额与文件路径。
//   全部用例跑两遍：先用一个线程，再用几个线程（v3.2.38）。第二遍按随包清单与真实生产策略选档，只注入 Windows 平台事实与可用内存，
//         不代表 Windows 实机验收；最后核对除 .xls 以外的每次运行确实用了几个线程、内存额度全部归还。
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
const { createResourceGovernor } = require('../../src/main-process/background-execution/resource-governor');
const { registerMemoryGovernor, sealMemoryActivityInventory } = require('../../src/main-process/memory-activity');
const { createTableFileRunAdmission } = require('../../src/main-process/table-file-processing/run-admission');
const { createTableFileProcessingService } = require('../../src/main-process/table-file-processing/service');
const { loadProductionMemoryProfiles } = require('../../tests/helpers/production-memory-policy');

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

// 正式版在 16 GB、8 核的 Windows 电脑上取得的准入：真实的资源管理器、随包清单与生产策略。
function openWindowsAdmission() {
  sealMemoryActivityInventory();
  const profiles = loadProductionMemoryProfiles({
    runtime: { platform: 'win32', arch: 'x64', versions: { electron: '36.9.5' } },
    sampleMemory: () => ({ availableBytes: 8 * 1024 ** 3, sampledAt: Date.now() })
  });
  const governor = createResourceGovernor({
    budgets: { cpuSlots: 4, workerThreadSlots: 5, utilityProcessSlots: 1, ioHeavySlots: 2, memoryBytes: 4 * 1024 ** 3 },
    memoryAdmission: profiles.createProductionMemoryPolicy({ compatibilityMemoryBytes: 0, getGovernor: () => governor })
  });
  const unregister = registerMemoryGovernor(governor);
  const admission = createTableFileRunAdmission({ governor, isActionQualified: profiles.hasQualifiedTableFileProfile });
  return {
    options: { admissionProvider: () => admission, availableParallelism: () => 8, minParallelBytes: 1 },
    async close() {
      assert.equal((await admission.close()).closed, true);
      assert.equal(unregister(), true, '内存额度全部归还');
    }
  };
}

// 用同一套用例跑一遍；admission 为 null 时用一个线程。返回各用例的结果。
async function runCases(title, admission) {
  console.log(`==== 表格文件数据处理 流程、运行与执行记录 集成验证（${title}） ====`);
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
  const makeService = () => createTableFileProcessingService({ catalog: database.tableFileProcessingCatalog(), log: (entry) => logs.push(entry), now, ...(admission ? admission.options : {}) });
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
      const imported = await service.importFiles([inputs.a, inputs.b, inputs.c], { flowId: ids.split });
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
      await service.importFiles([inputs.a, inputs.b, inputs.c], { flowId: ids.csv });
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
      await service.importFiles([inputs.b, changing], { flowId: ids.split });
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
      await service.importFiles([inputs.a, inputs.b], { flowId: ids.single });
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
    ['首列为空的行不串列；不是 UTF-8 的 csv 在导入时就指出，不能运行', async () => {
      const headers = ['Memo', 'Account', 'Amount'];
      ids.memo = service.saveFlow({ name: '首列留空合并', chain: 'merge', config: { expectedHeaders: headers, output: { format: 'xlsx', fieldFormats: [] }, pivots: [] } }).id;
      // 第一列没有内容的行：xlsx 里这一格根本不存在。
      const sparse = file('首列留空.xlsx');
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Sheet1');
      sheet.addRow(headers);
      sheet.addRow([undefined, '00123', 12.5]);
      sheet.addRow(['备注', '00456', 10]);
      sheet.addRow([undefined, undefined, 3]);
      await workbook.xlsx.writeFile(sparse);
      await service.importFiles([sparse], { flowId: ids.memo });
      const result = await service.run({ flowId: ids.memo, outputDir: outputs });
      assert.equal(result.status, 'success', result.message);
      const merged = readBack(path.join(result.outputDir, '首列留空合并.xlsx'))[0];
      assert.deepEqual(merged.rows, [headers, [null, '00123', 12.5], ['备注', '00456', 10], [null, null, 3]], '每个值都留在原来的列');

      // GBK 编码的中文：按 UTF-8 读不出来，导入时就指出，不带着乱码继续处理。
      const gbk = file('地区-gbk.csv');
      fs.writeFileSync(gbk, Buffer.concat([Buffer.from('Memo,Account,Amount\r\n'), Buffer.from([0xd6, 0xd0]), Buffer.from(',00123,10\r\n')]));
      await service.importFiles([gbk], { flowId: ids.memo });
      const selection = service.state({ flowId: ids.memo }).selection;
      assert.equal(selection.ok, false);
      assert.match(selection.message, /不是 UTF-8 编码/);
      assert.equal(service.checkRunnable({ flowId: ids.memo }).status, 'error');
    }],
    ['公式没有保存计算结果的 xlsx 整次失败并指出单元格；xls 里只有错误值的行不丢、照原文输出并计数', async () => {
      const headers = ['Memo', 'Account', 'Amount'];
      // 程序直接生成、没经 Excel 计算的文件：公式单元格里没有结果。
      const formula = file('公式未计算.xlsx');
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Sheet1');
      sheet.addRow(headers);
      sheet.addRow(['备注', '00123', { formula: '1+1', result: 2 }]);
      sheet.addRow([undefined, undefined, { formula: '20+3' }]);
      await workbook.xlsx.writeFile(formula);
      await service.importFiles([formula], { flowId: ids.memo });
      const failed = await service.run({ flowId: ids.memo, outputDir: outputs });
      assert.equal(failed.status, 'error');
      assert.match(failed.message, /文件「公式未计算\.xlsx」里有公式没有保存计算结果/);
      assert.ok(failed.detailLines.some((line) => line.includes('单元格 C3')), failed.detailLines.join('|'));
      assert.equal(service.getRun(failed.runId).run.status, 'error');
      assert.equal(fs.readdirSync(outputs).some((name) => name.includes('.处理中')), false, '不留未写完的文件夹');

      // 账号里含大写的 _X0041_：读取库会把它读成另一个字，导入时就指出，不带着读错的值去分组。
      const escaped = file('大写转义.xlsx');
      const escapedBook = new ExcelJS.Workbook();
      const escapedSheet = escapedBook.addWorksheet('Sheet1');
      escapedSheet.addRow(headers);
      escapedSheet.addRow(['备注', 'AC_X0041_01', 10]);
      escapedSheet.addRow(['备注', 'ACA01', 20]);
      await escapedBook.xlsx.writeFile(escaped);
      await service.importFiles([escaped], { flowId: ids.memo });
      const escapedSelection = service.state({ flowId: ids.memo }).selection;
      assert.equal(escapedSelection.ok, false);
      assert.match(escapedSelection.message, /里有文字含「_X0041_」这样的写法/);
      assert.ok(escapedSelection.detailLines.some((line) => line.includes('CSV UTF-8')), escapedSelection.detailLines.join('|'));
      assert.equal(service.checkRunnable({ flowId: ids.memo }).status, 'error');

      // Excel 97–2003 文件里的错误值：一行只有它、与别的字段同在一行，都要留下。
      const book = XLSX.utils.book_new();
      const errors = XLSX.utils.aoa_to_sheet([headers, ['甲', '00123', 3], [null, null, null], ['乙', '00456', 7], ['丙', '00789', null]]);
      errors.C3 = { t: 'e', v: 7, w: '#DIV/0!' };
      errors.C5 = { t: 'e', v: 7, w: '#DIV/0!' };
      XLSX.utils.book_append_sheet(book, errors, 'Sheet1');
      const xls = file('含错误值.xls');
      XLSX.writeFile(book, xls, { bookType: 'biff8' });
      ids.errors = service.saveFlow({ name: '错误值合并', chain: 'merge', config: { expectedHeaders: headers, output: { format: 'xlsx', fieldFormats: [] },
        pivots: [{ sheetName: '合计', rowFields: ['Memo'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }, { field: 'Amount', agg: 'count' }], filters: [], totalRow: true }] } }).id;
      await service.importFiles([xls], { flowId: ids.errors });
      const result = await service.run({ flowId: ids.errors, outputDir: outputs });
      assert.equal(result.status, 'success', result.message);
      assert.equal(service.getRun(result.runId).run.inputRowCount, 4, '只有错误值的那一行也算一行');
      const sheets = readBack(path.join(result.outputDir, '错误值合并.xlsx'));
      const detail = sheets.find((item) => item.name !== '合计');
      assert.equal(detail.rows.length, 5);
      assert.deepEqual([detail.sheet.C2.v, detail.sheet.C3.w, detail.sheet.C4.v, detail.sheet.C5.w], [3, '#DIV/0!', 7, '#DIV/0!']);
      assert.deepEqual([detail.sheet.A3, detail.sheet.A5.v], [undefined, '丙']);
      assert.deepEqual(service.getRun(result.runId).run.detail.pivots[0].nonNumeric, [{ field: 'Amount', count: 2 }]);
      assert.ok(result.detailLines.some((line) => /求和字段 Amount/.test(line) && /2 个值未计入/.test(line)), result.detailLines.join('|'));
    }],
    ['csv 的引号没有关闭、或金额里的逗号没加引号多拆出一列：整次失败并指出行号，不留文件夹，执行记录照写；导出记录可覆盖已有文件', async () => {
      const headers = ['Memo', 'Currency', 'Amount'];
      ids.misaligned = service.saveFlow({ name: '错位合并', chain: 'merge', config: { expectedHeaders: headers, output: { format: 'xlsx', fieldFormats: [] },
        pivots: [{ sheetName: '合计', rowFields: ['Currency'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }] } }).id;
      const source = file('错位.csv');
      for (const [lines, reason] of [
        [['甲,USD,100', '"乙,USD,200', '丙,USD,300'], /文件「错位\.csv」第 3 行有引号没有关闭/],
        [['甲,USD,100', '乙,USD,1,234.56', '丙,USD,300'], /文件「错位\.csv」第 3 行比表头多出 1 列/]
      ]) {
        fs.writeFileSync(source, `\ufeff${[headers.join(','), ...lines].join('\r\n')}\r\n`);
        await service.importFiles([source], { flowId: ids.misaligned });
        const before = fs.readdirSync(outputs).sort();
        const failed = await service.run({ flowId: ids.misaligned, outputDir: outputs });
        assert.equal(failed.status, 'error');
        assert.match(failed.message, reason);
        assert.ok(failed.detailLines.some((line) => line.includes('重新导出')), failed.detailLines.join('|'));
        assert.deepEqual(fs.readdirSync(outputs).sort(), before, '不留输出');
        assert.equal(service.getRun(failed.runId).run.status, 'error');
      }
      // 每一行都不足 1 的小数逗号、行末又是空列：拆开后金额读成 0，同样失败。
      ids.decimal = service.saveFlow({ name: '小数逗号', chain: 'merge', config: { expectedHeaders: ['Currency', 'Amount', 'Memo'], output: { format: 'csv', fieldFormats: [] },
        pivots: [{ sheetName: '合计', rowFields: ['Currency'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }] } }).id;
      fs.writeFileSync(source, '\ufeffCurrency,Amount,Memo\r\nEUR,0,56,\r\nEUR,0,10,\r\n');
      await service.importFiles([source], { flowId: ids.decimal });
      const decimal = await service.run({ flowId: ids.decimal, outputDir: outputs });
      assert.equal(decimal.status, 'error');
      assert.match(decimal.message, /文件「错位\.csv」每一行都比表头多出 1 列，而且都有像是被逗号拆开的数字/);
      // 混入一条省略了空备注的正常短行：被拆开的那一行照样整次失败（release/v3.2.33 审查第 3 轮）。
      fs.writeFileSync(source, '\ufeffCurrency,Amount,Memo\r\nEUR,1234,56,\r\nEUR,100\r\n');
      await service.importFiles([source], { flowId: ids.decimal });
      const withShortRow = await service.run({ flowId: ids.decimal, outputDir: outputs });
      assert.equal(withShortRow.status, 'error');
      assert.match(withShortRow.message, /文件「错位\.csv」有 1 行比表头多出 1 列（第一处是第 2 行，不算空行），而且都有像是被逗号拆开的数字/);
      // 各行末尾统一多写一个逗号、没有像被拆开的数字：照常输出，运行完成后提醒核对。
      fs.writeFileSync(source, '\ufeffCurrency,Amount,Memo\r\nEUR,100,x,\r\nEUR,200,y,\r\n');
      await service.importFiles([source], { flowId: ids.decimal });
      const trailing = await service.run({ flowId: ids.decimal, outputDir: outputs });
      assert.equal(trailing.status, 'success', trailing.message);
      assert.match(trailing.message, /1 个 csv 文件每行末尾都比表头多出空列，请核对各列有没有错位/);
      assert.ok(trailing.detailLines.some((line) => line.includes('「错位.csv」每行末尾都比表头多 1 个空列')), trailing.detailLines.join('|'));
      // 前一列的余额带货币符号或币种代码、千分位没加引号（Note 省略）：照常输出并提示核对（release/v3.2.33 审查第 4 轮）。
      ids.prefixed = service.saveFlow({ name: '余额带币种', chain: 'merge', config: { expectedHeaders: ['Acct', 'Balance', 'Amount', 'Note'],
        output: { format: 'csv', fieldFormats: [] },
        pivots: [{ sheetName: '合计', rowFields: ['Acct'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }] } }).id;
      fs.writeFileSync(source, '\ufeffAcct,Balance,Amount,Note\r\nA,$1,234.56,120.75\r\nB,USD 2,345.67,500.42\r\n');
      await service.importFiles([source], { flowId: ids.prefixed });
      const prefixed = await service.run({ flowId: ids.prefixed, outputDir: outputs });
      assert.equal(prefixed.status, 'success', prefixed.message);
      assert.match(prefixed.message, /csv 里有 2 行的金额可能被逗号拆成了几列，请核对/);
      // 成对的引号照常：金额带千分位，备注里有逗号与换行。
      fs.writeFileSync(source, `\ufeff${[headers.join(','), '甲,USD,"1,234.56"', '"乙, 第一行\r\n第二行",USD,200'].join('\r\n')}\r\n`);
      await service.importFiles([source], { flowId: ids.misaligned });
      const result = await service.run({ flowId: ids.misaligned, outputDir: outputs });
      assert.equal(result.status, 'success', result.message);
      assert.deepEqual(readBack(path.join(result.outputDir, '错位合并.xlsx'))[0].rows, [['Currency', '求和：Amount'], ['USD', 1434.56], ['总计', 1434.56]]);

      const target = path.join(temporary, '执行记录.xlsx');
      fs.writeFileSync(target, '原来的内容');
      assert.equal((await service.exportRecords({ section: 'runs', search: '错位合并' }, target)).status, 'success');
      assert.equal(readBack(target)[0].rows.length, 4, '表头与三次运行');
      assert.deepEqual(fs.readdirSync(temporary).filter((name) => name.endsWith('.tmp')), []);
    }],
    ['1904 日期系统的工作簿：日期、时刻、累计时长写进明细与数透都不变；数据管理的日期写法不对时报错', async () => {
      const headers = ['Day', 'Clock', 'Elapsed', 'Amount'];
      ids.clock = service.saveFlow({ name: '时间合并', chain: 'merge', config: { expectedHeaders: headers, output: { format: 'xlsx', fieldFormats: [] },
        pivots: [{ sheetName: '合计', rowFields: ['Day', 'Clock', 'Elapsed'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: false }] } }).id;
      // 2026-12-18 在两种日期系统里的序号是 46374 与 44912；时刻、时长是同一个数。
      const write = (name, day, date1904) => {
        const sheet = XLSX.utils.aoa_to_sheet([headers, [day, 0.5, 1.0625, 3]]);
        for (const [cell, format] of [['A2', 'yyyy-mm-dd'], ['B2', 'h:mm:ss'], ['C2', '[h]:mm:ss']]) sheet[cell].z = format;
        const book = XLSX.utils.book_new();
        book.Workbook = { WBProps: { date1904 } };
        XLSX.utils.book_append_sheet(book, sheet, 'Sheet1');
        XLSX.writeFile(book, file(name));
        return file(name);
      };
      await service.importFiles([write('时间_1904.xlsx', 44912, true), write('时间_1900.xlsx', 46374, false)], { flowId: ids.clock });
      const result = await service.run({ flowId: ids.clock, outputDir: outputs });
      assert.equal(result.status, 'success', result.message);
      const sheets = readBack(path.join(result.outputDir, '时间合并.xlsx'));
      const { sheet } = sheets.find((item) => item.name !== '合计');
      for (const row of [2, 3]) {
        assert.deepEqual(['A', 'B', 'C'].map((name) => [sheet[`${name}${row}`].v, sheet[`${name}${row}`].w]),
          [[46374, '2026-12-18'], [0.5, '12:00:00'], [1.0625, '25:30:00']], `第 ${row} 行`);
      }
      assert.deepEqual(sheets.find((item) => item.name === '合计').rows.slice(1), [['2026-12-18', '12:00:00', '25:30:00', 6]]);

      const badDate = service.listRecords({ section: 'runs', search: '', date: '2026-02-31' });
      assert.deepEqual([badDate.status, badDate.message], ['error', '日期无效，请重新选择']);
    }],
    ['删除流程不影响已有执行记录；活动日志只记计数，不含字段值、金额与路径', async () => {
      assert.equal(service.deleteFlow(ids.csv).status, 'success');
      assert.equal(service.listRecords({ section: 'runs', search: '按币种出 csv' }).rows.length, 1);
      const finished = logs.filter((entry) => /运行完成/.test(entry.message));
      assert.ok(finished.length > 0);
      // details 是字符串数组（活动日志只收这种形式），计数确实写进去了。
      for (const entry of logs) assert.ok(Array.isArray(entry.details) && entry.details.every((line) => typeof line === 'string'));
      assert.ok(finished[0].details.includes('输入行数：9') && finished[0].details.includes('未命中行数：2'), finished[0].details.join('|'));
      const text = JSON.stringify(logs);
      for (const secret of ['00123', '00456', '1234.5', '1,234.50', temporary, 'USD-HK']) {
        assert.equal(text.includes(secret), false, `活动日志里不应出现「${secret}」`);
      }
    }],
    [admission ? '除 .xls 以外的每次运行都用了几个线程；没有剩下的内存额度' : '每次运行都只用一个线程，并注明原因', async () => {
      const runs = service.listRecords({ section: 'runs' }).rows.map((row) => service.getRun(row.id).run);
      assert.ok(runs.length > 10);
      for (const { flowName, message, detail: { performance } } of runs) {
        // 「错误值合并」的输入是 .xls。
        const reason = flowName === '错误值合并' ? '输入里有 .xls 文件' : (admission ? '' : '输入合计不到 20 MB');
        assert.deepEqual([performance.threads, performance.reason], [reason ? 1 : 6, reason], `${flowName}：${message}`);
      }
      if (admission) await admission.close();
    }]
  ];

  try {
    for (const [label, body] of cases) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await body();
        results.push({ label, ok: true });
        console.log(`PASS ${title}：${label}`);
      } catch (error) {
        results.push({ label: `${title}：${label}`, ok: false, error });
        console.log(`FAIL ${title}：${label}\n  ${error && error.stack ? error.stack : error}`);
      }
    }
  } finally {
    try { database.close(); } catch (_error) { /* 已关闭 */ }
    fs.rmSync(temporary, { recursive: true, force: true });
  }
  return results;
}

async function run() {
  const results = [...await runCases('一个线程', null), ...await runCases('几个线程', openWindowsAdmission())];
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
