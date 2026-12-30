// 业务OP校验 集成验证（真实 AppDatabase 完整启动迁移 + 真实 xlsx 读写 + 真实后台线程）
//   覆盖：首次启动建表且重启可重复迁移；OP 与流水一次多选导入；任一行不合格整批不导入并生成失败报告；
//         区间运行后导出差异 / 完整结果，用另一套读取器回读，逐行与独立写定的期望一致（账户前导零、金额为数值、容差边界）；
//         重启后结果仍在、孤儿文件与暂存目录被清理（不是本模块生成的文件保留）；按（类型，日期，BU）重新导入后旧结果标「输入已变更」、旧结果仍可导出、
//         重新运行得 v2；相同文件再次导入不建新数据；删除某天流水后运行前检查提示缺数据；活动日志不含账户号与金额。
//
// 目录表在主库 biz_op_check_*，数据与结果在 {userData}/run-data/biz-op-check/ 下各自的 SQLite 文件；全部数据为临时合成数据。
// 用法：node scripts/integration/biz-op-check-pipeline.js

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { AppDatabase } = require('../../src/backend/database');
const { OP_HEADERS, FLOW_HEADERS, RESULT_HEADERS } = require('../../src/backend/biz-op-check/definitions');
const { createBizOpCheckService } = require('../../src/main-process/biz-op-check/service');

const TABLES = ['biz_op_check_datasets', 'biz_op_check_results', 'biz_op_check_versions'];

// OP 行：账单日期、BU、客户编号、主体、账户号、账户类型、币种、期初、发生额、入、出、期末（其余列留空）。
const opRow = (date, bu, account, currency, balance) => {
  const row = Array(OP_HEADERS.length).fill(null);
  Object.assign(row, { 0: date, 1: bu, 2: 'C-合成', 3: '合成主体', 4: account, 5: '客资', 6: currency,
    7: balance, 8: '0', 9: '0', 10: '0', 11: balance });
  return row;
};
// 流水行：账单日期、业务部门、出入方向、账户编号、对账金额、币种。
const flowRow = (date, bu, account, direction, amount, currency) => {
  const row = Array(FLOW_HEADERS.length).fill(null);
  Object.assign(row, { 1: date, 6: bu, 8: direction, 11: account, 13: amount, 14: currency });
  return row;
};

async function writeSheet(filePath, headers, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sheet1');
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  // 账户号按文本写，保留前导零。
  sheet.getColumn(headers === OP_HEADERS ? 5 : 12).numFmt = '@';
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}

// 用 SheetJS 回读（与写出所用的 ExcelJS 不是同一套实现）。
function readBack(filePath) {
  const workbook = XLSX.readFile(filePath, { cellNF: true });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true });
  return { names: workbook.SheetNames, header: rows[0], rows: rows.slice(1), sheet };
}

async function run() {
  console.log('==== 业务OP校验 导入、运行、导出与数据管理 集成验证 ====');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-op-check-pipeline-'));
  const userData = path.join(temporary, 'userData');
  const files = path.join(temporary, 'files');
  const outputs = path.join(temporary, 'outputs');
  const storage = path.join(temporary, 'documents');
  for (const directory of [userData, files, outputs, storage]) fs.mkdirSync(directory, { recursive: true });
  const dbPath = path.join(userData, 'tool-data.sqlite');
  const dataRoot = path.join(userData, 'run-data', 'biz-op-check');
  const file = (name) => path.join(files, name);

  const logs = [];
  let database = new AppDatabase(dbPath);
  database.init();
  const makeService = () => createBizOpCheckService({ catalog: database.bizOpCheckCatalog(), userDataDir: userData,
    storageRoot: () => storage, log: (entry) => logs.push(entry), now: () => new Date(2026, 7, 11, 9, 30, 0) });
  let service = makeService();
  const results = [];
  let firstResult = null;

  const inputs = {};
  const cases = [
    ['首次启动建表，重启时迁移可重复执行', async () => {
      const names = () => database.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'biz_op_check_%' ORDER BY name`)
        .all().map((row) => row.name);
      assert.deepEqual(names(), TABLES);
      database.close();
      database = new AppDatabase(dbPath);
      database.init();
      service = makeService();
      assert.deepEqual(names(), TABLES);
    }],
    ['OP 与流水一次多选导入：两个 BU、两个日期，流水文件含两天', async () => {
      // 001 平；002 差 10；003 只在终止日出现（缺起始 OP）；101（HKD）差 0.01，在容差内。
      inputs.opStartA = await writeSheet(file('OP_0808_A.xlsx'), OP_HEADERS,
        [opRow('2026-08-08', 'BU-A', '001', 'USD', '1000'), opRow('2026-08-08', 'BU-A', '002', 'USD', '500')]);
      inputs.opStartB = await writeSheet(file('OP_0808_B.xlsx'), OP_HEADERS, [opRow('2026-08-08', 'BU-B', '101', 'HKD', '200')]);
      inputs.opEndA = await writeSheet(file('OP_0810_A.xlsx'), OP_HEADERS, [opRow('2026-08-10', 'BU-A', '001', 'USD', '1100'),
        opRow('2026-08-10', 'BU-A', '002', 'USD', '470'), opRow('2026-08-10', 'BU-A', '003', 'USD', '10')]);
      inputs.opEndB = await writeSheet(file('OP_0810_B.xlsx'), OP_HEADERS, [opRow('2026-08-10', 'BU-B', '101', 'HKD', '200.01')]);
      inputs.flowA = await writeSheet(file('流水_A.xlsx'), FLOW_HEADERS, [flowRow('2026-08-09', 'BU-A', '001', '入', '150', 'USD'),
        flowRow('2026-08-09', 'BU-A', '002', '出', '20', 'USD'), flowRow('2026-08-10', 'BU-A', '001', '出', '50', 'USD')]);
      inputs.flowB = await writeSheet(file('流水_B.xlsx'), FLOW_HEADERS, [flowRow('2026-08-09', 'BU-B', '101', '入', '5', 'HKD'),
        flowRow('2026-08-10', 'BU-B', '101', '出', '5', 'HKD')]);
      const imported = await service.importFiles({ filePaths: Object.values(inputs) });
      assert.equal(imported.status, 'success', imported.message);
      assert.equal(imported.imported.length, 8);
      assert.equal(imported.rows, 12, 'OP 7 行 + 流水 5 行');
      const state = service.getState();
      assert.deepEqual([state.opDates, state.flowDates], [['2026-08-10', '2026-08-08'], ['2026-08-10', '2026-08-09']]);
    }],
    ['任一行不合格整批不导入，失败报告写明文件、行号与原因', async () => {
      const before = service.listData();
      const bad = await writeSheet(file('流水_坏.xlsx'), FLOW_HEADERS, [flowRow('2026-08-11', 'BU-A', '001', '入', '1', 'USD'),
        flowRow('2026-08-11', 'BU-A', '001', '借', '1', 'USD')]);
      const good = await writeSheet(file('OP_0811_A.xlsx'), OP_HEADERS, [opRow('2026-08-11', 'BU-A', '001', 'USD', '1101')]);
      const rejected = await service.importFiles({ filePaths: [good, bad] });
      assert.equal(rejected.status, 'rejected');
      assert.equal(rejected.errorCount, 1);
      assert.deepEqual(service.listData(), before, '整批不导入');
      assert.equal(path.dirname(rejected.reportPath), path.join(storage, 'error-reports', '2026-08-11'));
      assert.equal(path.basename(rejected.reportPath), '业务OP校验失败报告_20260811_093000.xlsx');
      const report = readBack(rejected.reportPath);
      assert.deepEqual(report.header, ['文件名', '行号', '类型', '失败原因']);
      assert.deepEqual(report.rows.map((row) => row.slice(0, 3)), [['流水_坏.xlsx', 3, '流水']]);
      assert.match(report.rows[0][3], /出入方向：只接受“入”或“出”/);
      assert.deepEqual(fs.readdirSync(path.join(dataRoot, 'staging')), [], '暂存目录已清空');
    }],
    ['运行 (08-08, 08-10]：全部 4 行，差异 2 行', async () => {
      const preflight = service.preflightRun({ startDate: '2026-08-08', endDate: '2026-08-10' });
      assert.deepEqual([preflight.status, preflight.buCount, preflight.missing, preflight.warnings], ['ready', 2, [], []]);
      const outcome = await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' });
      assert.equal(outcome.status, 'success', outcome.message);
      firstResult = outcome.result;
      assert.deepEqual([firstResult.version, firstResult.buCount, firstResult.fullRows, firstResult.diffRows, firstResult.stale], [1, 2, 4, 2, false]);
      assert.deepEqual(firstResult.reasons, [{ label: '金额不平', count: 1 }, { label: '缺起始OP', count: 1 }]);
      const again = await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' });
      assert.deepEqual([again.status, again.result.id], ['reused', firstResult.id], '数据未变时沿用结果，不建新版本');
    }],
    ['导出差异 / 完整结果，回读逐行与期望一致（账户前导零为文本、金额为数值、容差内不算差异）', async () => {
      const diffPath = path.join(outputs, service.resolveExport({ resultId: firstResult.id, mode: 'diff' }).defaultFileName);
      const fullPath = path.join(outputs, service.resolveExport({ resultId: firstResult.id, mode: 'full' }).defaultFileName);
      assert.equal(path.basename(diffPath), '业务OP校验结果表_2026-08-08~08-10_v1.xlsx');
      assert.equal(path.basename(fullPath), '业务OP校验结果原表_2026-08-08~08-10_v1.xlsx');
      assert.equal((await service.exportResult({ resultId: firstResult.id, mode: 'diff', targetPath: diffPath })).rows, 2);
      assert.equal((await service.exportResult({ resultId: firstResult.id, mode: 'full', targetPath: fullPath })).rows, 4);
      const diff = readBack(diffPath);
      const full = readBack(fullPath);
      assert.deepEqual(diff.names, ['20260808 VS 20260810']);
      assert.deepEqual(diff.header, [...RESULT_HEADERS]);
      assert.deepEqual(full.header, [...RESULT_HEADERS]);
      // 列：业务方、账户号、币种、入、出、合计流水、核对差额（起始期末 − (终止期末 − 合计流水)）、核对结论、异常说明。
      //   期望值按 D1 口径手算写定：002 为 500 − (470 + 20) = 10；101 为 200 − 200.01 = −0.01，在 0.01 容差内。
      const pick = (row) => [row[0], row[3], row[5], row[10], row[11], row[12], row[14], row[17], row[18]];
      assert.deepEqual(full.rows.map(pick), [
        ['BU-A', '001', 'USD', 150, 50, 100, 0, '金额相等', null],
        ['BU-A', '002', 'USD', 0, 20, -20, 10, '金额不平', '金额不平'],
        ['BU-A', '003', 'USD', 0, 0, 0, null, '无法计算；缺起始OP', '缺起始OP'],
        ['BU-B', '101', 'HKD', 5, 5, 0, -0.01, '金额相等', null]
      ]);
      assert.deepEqual(diff.rows.map((row) => [row[3], row[18]]), [['002', '金额不平'], ['003', '缺起始OP']]);
      assert.equal(diff.sheet.D2.t, 's', '账户号写为文本');
      assert.equal(diff.sheet.L2.t, 'n', '金额写为数值');
    }],
    ['重启后结果仍在；孤儿文件与暂存目录被清理，不是本模块生成的文件保留', async () => {
      database.close();
      const orphan = '5f0e9c1a-2b3d-4e5f-8a7b-6c5d4e3f2a10.sqlite';
      fs.writeFileSync(path.join(dataRoot, 'datasets', orphan), 'x');
      // v3.2.30 release 审查：用户放进来或另存到这里的文件不删
      fs.writeFileSync(path.join(dataRoot, 'results', '业务OP校验结果表.xlsx'), 'user');
      fs.mkdirSync(path.join(dataRoot, 'staging', 'left-over'), { recursive: true });
      database = new AppDatabase(dbPath);
      database.init();
      service = makeService();
      const state = service.getState();
      assert.deepEqual(state.results.map((item) => [item.id, item.version, item.stale]), [[firstResult.id, 1, false]]);
      assert.equal(fs.existsSync(path.join(dataRoot, 'datasets', orphan)), false);
      assert.equal(fs.readFileSync(path.join(dataRoot, 'results', '业务OP校验结果表.xlsx'), 'utf8'), 'user');
      fs.rmSync(path.join(dataRoot, 'results', '业务OP校验结果表.xlsx'));
      assert.deepEqual(fs.readdirSync(path.join(dataRoot, 'staging')), []);
      assert.equal(fs.readdirSync(path.join(dataRoot, 'datasets')).length, 8);
    }],
    ['按（类型，日期，BU）重新导入：旧结果标「输入已变更」仍可导出，重新运行得 v2；相同文件再导入不建新数据', async () => {
      const fixed = await writeSheet(file('OP_0810_A_更正.xlsx'), OP_HEADERS, [opRow('2026-08-10', 'BU-A', '001', 'USD', '1100'),
        opRow('2026-08-10', 'BU-A', '002', 'USD', '480'), opRow('2026-08-10', 'BU-A', '003', 'USD', '10')]);
      const replaced = await service.importFiles({ filePaths: [fixed] });
      assert.deepEqual([replaced.status, replaced.replaced, replaced.imported.length], ['success', 1, 1]);
      assert.equal(service.listData().op.length, 4, '同日其他 BU 的 OP 保留');
      assert.equal(service.resolveExport({ resultId: firstResult.id, mode: 'diff' }).stale, true);
      const unconfirmed = await service.exportResult({ resultId: firstResult.id, mode: 'diff', targetPath: path.join(outputs, 'v1-again.xlsx') });
      assert.equal(unconfirmed.status, 'confirm-stale', '未确认时不导出');
      const oldExport = await service.exportResult({ resultId: firstResult.id, mode: 'diff', targetPath: path.join(outputs, 'v1-again.xlsx'), confirmStale: true });
      assert.equal(oldExport.rows, 2, '旧结果是独立快照');
      const rerun = await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' });
      assert.deepEqual([rerun.status, rerun.result.version, rerun.result.diffRows, rerun.result.stale], ['success', 2, 1, false]);
      const unchanged = await service.importFiles({ filePaths: [fixed] });
      assert.equal(unchanged.status, 'unchanged');
      assert.equal(fs.readdirSync(path.join(dataRoot, 'datasets')).length, 8, '被替换的旧数据文件已删除');
    }],
    ['删除某天的流水后，运行前检查指出缺失，不能运行', async () => {
      const day = service.listData().flow.filter((item) => item.dataDate === '2026-08-10').map((item) => item.id);
      const deleted = await service.deleteData({ datasetIds: day });
      assert.deepEqual([deleted.status, deleted.datasets], ['success', 2]);
      const preflight = service.preflightRun({ startDate: '2026-08-08', endDate: '2026-08-10' });
      assert.deepEqual([preflight.status, preflight.missing], ['missing', ['2026-08-10 没有流水']]);
      assert.equal((await service.run({ startDate: '2026-08-08', endDate: '2026-08-10' })).status, 'missing');
      assert.equal(service.getState().results.every((item) => item.stale), true, '结果保留并标为输入已变更');
    }],
    ['活动日志只记文件数、行数与日期，不出现账户号、BU 与金额', async () => {
      // 耗时每次不同，可能碰巧含有下面的数字（如 470 毫秒），核对时去掉
      const text = JSON.stringify(logs).replace(/elapsedMs=\d+/g, 'elapsedMs=');
      assert.ok(logs.length >= 6, `日志条数 ${logs.length}`);
      for (const secret of ['BU-A', 'BU-B', '"001"', '1100', '470', '200.01', '合成主体']) {
        assert.equal(text.includes(secret), false, `日志不应包含 ${secret}`);
      }
    }]
  ];

  try {
    for (const [label, body] of cases) {
      try {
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
