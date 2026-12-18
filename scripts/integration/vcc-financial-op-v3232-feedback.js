// VCC财务OP校验 v3.2.32 集成测试（同事 2026-12-17 反馈）
//   真实 XLSX + 真实导入、计算、读写与待确认表导出 Worker：
//   链路一：系统财务OP 里新主体只有部分币种 → 缺的币种按 0 补齐入库并留痕 → 补录新主体期初 → 运行 →
//           导出待确认表（勾选与不勾选「附带差异明细」）→ 数据管理导出系统财务OP 的校验原表与校验表
//   链路二：首月 2026-08 运行并归档 → 2026-11 因上月未归档不能运行 → 解归档 2026-08 → 删除首月期初（首月清空）→
//           直接运行 2026-11 并录入首月期初 → 归档；2026-08 改为早于首月
//   链路三（release 审查）：系统财务OP 的账单日期是按 mm/dd/yyyy 显示的 Excel 日期，经真实导入 Worker 按单元格实际日期
//           定账期，另一个月的余额不会顶替本月
//
// 用户可见输出契约与跨模块数据流变化，须端到端核对真实 XLSX 读写。
//
// 用法：node scripts/integration/vcc-financial-op-v3232-feedback.js

'use strict';

const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const ROOT = path.resolve(__dirname, '../..');
const { createVccFinancialOpService } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-service'));
const { writeDatasetWorkbook } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-dataset-writer'));
const { writeImportAuditWorkbook } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-audit-writer'));
const { SUPPORTED_CURRENCIES } = require(path.join(ROOT, 'src/backend/vcc-financial-op/definitions'));
const {
  T, archiveSourcesFor, channelRow, companionSheets, createEnvironment, importPaths, seedArchive, writeSheets, zeroBalances
} = require(path.join(ROOT, 'tests/helpers/vcc-dispute-import'));

let passed = 0;
let failed = 0;
const failures = [];

function assertEq(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed += 1;
  else {
    failed += 1;
    failures.push({ label, actual, expected });
  }
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
}

async function readSheets(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  return workbook.worksheets.map((sheet) => {
    const headers = sheet.getRow(1).values.slice(1);
    const rows = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) rows.push(Object.fromEntries(headers.map((header, index) => [header, row.getCell(index + 1).value ?? ''])));
    });
    return { name: sheet.name, headers, rows };
  });
}

const operationContext = (taskKey) => ({
  taskRunId: `integration-${taskKey}-${Date.now()}`, taskKey, moduleId: 'vcc-financial-op',
  parentRunId: `integration-${taskKey}`, operationKey: `integration-${taskKey}-${Date.now()}`
});

function createService(env) {
  return createVccFinancialOpService({
    database: { db: env.db, dbPath: env.dbPath }, assetsDir: path.join(ROOT, 'assets'), appVersion: '3.2.32', buildSha: 'integration'
  });
}

async function calculate(service, targetMonth) {
  const preflight = await service.preflightRun({ targetMonth });
  return service.calculate({ targetMonth, expectedInputFingerprint: preflight.inputFingerprint },
    operationContext('vccFinancialOp:run:calculate'));
}

async function archive(service, runId) {
  const result = await service.getRunResult(runId);
  return service.archive({
    runId, expectedResultRevision: result.resultRevision, expectedPreviewToken: result.previewTokens.archive,
    taskGeneration: result.taskGeneration
  }, undefined, operationContext('vccFinancialOp:run:archive'));
}

function detailRow(month, subject, overrides) {
  return { BillDate: `${month}-01`, 公司主体: subject, 业务部门: 'VCC', 对手部门: 'OPS', 出入方向: 'in', 我方币种: 'USD', ...overrides };
}

async function zeroFillAndDetailsChain() {
  console.log('---- 链路一：缺币种按 0 补齐、差异明细 ----');
  const month = '2026-06';
  const env = createEnvironment({ dbPath: 'tool-data.sqlite' });
  seedArchive(env, '2026-05', { PPHK: { USD: '100' } });
  const service = createService(env);
  try {
    const systemRows = [
      ...SUPPORTED_CURRENCIES.map((币种) => ({ 主体: 'PPHK', 币种, 财务余额: '0' })),
      // 新主体：一个只有 USD，一个只有三个币种。
      { 主体: 'PPUK', 币种: 'USD', 财务余额: '10' },
      ...[['USD', '0'], ['EUR', '3'], ['GBP', '0']].map(([币种, 财务余额]) => ({ 主体: 'PPUS', 币种, 财务余额 }))
    ].map((row) => ({ 账单日期: `${month}-30`, 业务部门: 'VCC', 财务主体余额: row.财务余额, 创建时间: `${month}-30 00:00:00`, ...row }));
    const file = writeSheets(env, [
      { name: '充值', type: T.RECHARGE, rows: [
        detailRow(month, 'PPHK', { 订单号: 'R-HK', 业务子类型: '充值', 我方到账金额: '1' }),
        detailRow(month, 'PPUK', { 订单号: 'R-UK', 业务子类型: '充值', 我方到账金额: '10' }),
        detailRow(month, 'PPUS', { 订单号: 'R-US', 业务子类型: '充值', 我方币种: 'EUR', 我方到账金额: '3' })
      ] },
      { name: '费用', type: T.FEE_FX, rows: [detailRow(month, 'PPHK', { 订单号: 'F-HK', 业务子类型: '手续费', 我方到账金额: '2' })] },
      { name: 'Pending', type: T.PENDING, rows: [{ PendingBizId: 'P-HK', 平账账期: month, 主体: 'PPHK', 对账类型: 'VCC_clearing_credit',
        金额: '5', 币种: 'USD', 流水_币种: 'EUR', 流水_对账金额: '5', channel: 'TRIBE' }] },
      { name: '通道', type: T.CHANNEL, rows: [channelRow({ 渠道订单号: 'X-HK', 主对账id: '', 账单日期: `${month}-10`, billdate: `${month}-12` })] },
      { name: '系统', type: T.SYSTEM_OP, rows: systemRows }
    ], '2026-06 全部原表.xlsx');

    // Step 1：导入，缺的币种按 0 补齐
    const imported = await importPaths(env, [file], { month, noDisputeDeclared: true, service });
    const system = imported.byType.system_op;
    assertEq([system.status, system.insertedCount, system.formatErrorCount], ['success', 3, 0], '三个主体都入库，没有异常过滤');
    assertEq(system.zeroFills.map((item) => [item.subject, item.currencies.length]), [['PPUK', 8], ['PPUS', 6]],
      '导入结果列出按 0 补齐的主体与币种数');
    const auditPath = path.join(env.dir, '导出明细.xlsx');
    await writeImportAuditWorkbook({ db: env.db, recordId: system.recordId, outputPath: auditPath });
    const [audit] = await readSheets(auditPath);
    const zeroRows = audit.rows.filter((row) => row['分类'] === '按 0 补齐');
    assertEq([zeroRows.length, zeroRows.filter((row) => row['幂等键'] === 'PPUK').map((row) => row['异常字段'])],
      [14, SUPPORTED_CURRENCIES.filter((currency) => currency !== 'USD')], '导出明细逐个主体×币种列出「按 0 补齐」');

    // Step 2：新主体补录期初后运行
    const blocked = await calculate(service, month);
    assertEq([blocked.code, blocked.missingOpeningSubjects], ['missing-opening-balance', ['PPUK', 'PPUS']], '新主体缺期初时提示补录');
    await service.initializeOpening({ targetMonth: month, entries: [
      { subject: 'PPUK', balances: zeroBalances() }, { subject: 'PPUS', balances: zeroBalances() }
    ] }, operationContext('vccFinancialOp:opening:initialize'));
    const calculated = await calculate(service, month);
    assertEq(calculated.status, 'calculated', '补录期初后可以运行');
    const balance = (subject, currency) => calculated.balances.find((row) => row.subject === subject && row.currency === currency);
    assertEq([balance('PPUK', 'USD').calculatedBalance, balance('PPUS', 'EUR').calculatedBalance, balance('PPUK', 'JPY').calculatedBalance],
      ['10', '3', '0'], '新主体按期初与发生额计算');

    // Step 3：导出待确认表（真实 Worker 写出与回读）
    const runResult = await service.getRunResult(calculated.runId);
    const exportReview = async (name, includeDifferenceDetails) => {
      const filePath = path.join(env.dir, `${name}.xlsx`);
      const response = await service.exportReviewTable({
        runId: calculated.runId, expectedResultRevision: runResult.resultRevision,
        expectedInputFingerprint: runResult.inputFingerprint, includeDifferenceDetails
      }, { tempRoot: path.join(env.dir, 'tasks'), chooseTarget: async () => ({ filePath, canceled: false }) });
      return { response, sheets: await readSheets(filePath) };
    };
    const plain = await exportReview('待确认表-不附明细', false);
    assertEq([plain.response.status, plain.sheets.map((sheet) => sheet.name)], ['success', ['待确认表']], '不勾选时只有确认页');
    const withDetails = await exportReview('待确认表-附明细', true);
    const detail = withDetails.sheets.find((sheet) => sheet.name === '差异明细');
    assertEq([withDetails.response.status, withDetails.sheets.map((sheet) => sheet.name), withDetails.response.detailRowCount],
      ['success', ['待确认表', '差异明细'], detail.rows.length], '勾选时确认页后接「差异明细」，行数与结果一致');
    const groups = new Map();
    for (const row of detail.rows) {
      const key = `${row['主体']}/${row['差异币种']}`;
      groups.set(key, (groups.get(key) || 0) + Number(row['计入本币种金额']));
    }
    const unbalanced = calculated.balances.filter((row) => Number(row.calculatedBalance) !== Number(row.systemBalance)
      && Number(row.periodAmount) !== 0);
    assertEq([...groups.keys()].sort(), unbalanced.map((row) => `${row.subject}/${row.currency}`).sort(),
      '差异明细只列有差异且有发生额的主体×币种（补零后平的 PPUK、PPUS 不列）');
    assertEq(unbalanced.map((row) => Number(groups.get(`${row.subject}/${row.currency}`).toFixed(6))),
      unbalanced.map((row) => Number(row.periodAmount)), '每组「计入本币种金额」合计等于当月发生额');
    const pending = detail.rows.filter((row) => row['来源表'] === 'VCC_移除归档Pending账单').map((row) => [row['差异币种'], row['计入本币种金额']]);
    assertEq(pending.sort(), [['EUR', 5], ['USD', -5]].sort(), 'Pending 行按流水币种和 Pending 币种分别列入两组');
    assertEq([...new Set(detail.rows.map((row) => row['原表文件名']))], ['2026-06 全部原表.xlsx'], '明细带原表文件名');

    // Step 4：数据管理导出系统财务OP
    const exportDataset = async (targetKind) => {
      const outputPath = path.join(env.dir, `system-${targetKind}.xlsx`);
      await writeDatasetWorkbook({ db: env.db, targetMonth: month, sourceType: T.SYSTEM_OP, targetKind, outputPath,
        archiveSources: archiveSourcesFor(env, T.SYSTEM_OP, month) });
      return (await readSheets(outputPath))[0].rows;
    };
    const raw = await exportDataset('raw');
    assertEq([raw.length, raw.filter((row) => row['主体'] === 'PPUK').length], [13, 1], '校验原表只导出文件里真有的行');
    const check = await exportDataset('check');
    const ukRows = check.filter((row) => row['主体'] === 'PPUK');
    assertEq([check.length, ukRows.length, ukRows.filter((row) => row['币种'] !== 'USD').every((row) => Number(row['财务余额']) === 0)],
      [27, 9, true], '校验表补齐九个币种，补齐的行财务余额为 0');
  } finally {
    await service.terminate();
    env.close();
  }
}

async function firstMonthResetChain() {
  console.log('---- 链路二：删除首月期初后从后面的月份重新开始 ----');
  const env = createEnvironment({ dbPath: 'tool-data.sqlite' });
  const service = createService(env);
  const firstMonth = () => env.db.prepare('SELECT first_month FROM vcc_fin_op_module_state').get().first_month;
  const importMonth = (month) => importPaths(env, [writeSheets(env, [
    ...companionSheets({ month, subjects: ['PPHK'] }),
    { name: '通道', type: T.CHANNEL, rows: [channelRow({ 渠道订单号: `X-${month}`, 主对账id: '', 账单日期: `${month}-10`, billdate: `${month}-12` })] }
  ], `${month}.xlsx`)], { month, noDisputeDeclared: true, service });
  const openingTarget = async (month) => service.previewDataTargetDeletion({ targetMonth: month, targetType: 'opening_initialization' });
  try {
    await importMonth('2026-08');
    assertEq((await calculate(service, '2026-08')).code, 'missing-opening-balance', '第一次使用：运行的月份要求首月期初');
    await service.initializeOpening({ targetMonth: '2026-08', entries: [{ subject: 'PPHK', balances: zeroBalances({ USD: '100' }) }] },
      operationContext('vccFinancialOp:opening:initialize'));
    const august = await calculate(service, '2026-08');
    assertEq([(await archive(service, august.runId)).status, firstMonth()], ['archived', '2026-08'], '2026-08 成为首月并归档');

    await importMonth('2026-11');
    const novemberBlocked = await calculate(service, '2026-11');
    assertEq(novemberBlocked.status === 'calculated', false, '2026-10 没有归档时 2026-11 不能运行');
    const archivedOpening = await openingTarget('2026-08');
    assertEq([archivedOpening.deletable, archivedOpening.code], [false, 'opening-archived'], '首月已归档时不能删首月期初');

    const unarchivePreview = await service.previewUnarchive({ targetMonth: '2026-08' });
    const unarchived = await service.unarchiveMonth({ targetMonth: '2026-08', expectedPreviewToken: unarchivePreview.previewToken,
      taskGeneration: unarchivePreview.taskGeneration, confirmCascade: true }, undefined, operationContext('vccFinancialOp:run:unarchive'));
    assertEq(unarchived.status, 'unarchived', '解归档 2026-08');
    const preview = await openingTarget('2026-08');
    assertEq([preview.deletable, preview.resetsFirstMonth, preview.firstMonth], [true, true, '2026-08'], '全模块没有归档：预览写明首月将清空');
    const removed = await service.deleteDataTarget({ targetMonth: '2026-08', targetType: 'opening_initialization',
      expectedPreviewToken: preview.previewToken, taskGeneration: preview.taskGeneration, reason: '集成验证' },
    null, operationContext('vccFinancialOp:data-manager:delete-target'));
    assertEq([removed.status, removed.firstMonthReset, removed.firstMonth, firstMonth()], ['deleted', true, null, null], '删除首月期初后首月清空');

    const november = await calculate(service, '2026-11');
    assertEq([november.code, november.missingOpeningSubjects], ['missing-opening-balance', ['PPHK']], '直接运行 2026-11：弹出首月期初初始化');
    await service.initializeOpening({ targetMonth: '2026-11', entries: [{ subject: 'PPHK', balances: zeroBalances({ USD: '7' }) }] },
      operationContext('vccFinancialOp:opening:initialize'));
    const recalculated = await calculate(service, '2026-11');
    const usd = recalculated.balances.find((row) => row.subject === 'PPHK' && row.currency === 'USD');
    assertEq([recalculated.status, usd.openingBalance, firstMonth()], ['calculated', '7', '2026-11'], '2026-11 成为新首月，期初取本次录入');
    assertEq((await archive(service, recalculated.runId)).status, 'archived', '2026-11 归档');
    assertEq((await service.preflightRun({ targetMonth: '2026-08' })).openingState.code, 'target-before-first-month', '2026-08 早于新首月');
    const keep = await openingTarget('2026-11');
    assertEq([keep.deletable, keep.resetsFirstMonth], [false, false], '新首月已归档：不能删期初，首月不会清空');
  } finally {
    await service.terminate();
    env.close();
  }
}

async function usDateChain() {
  console.log('---- 链路三：账单日期是 mm/dd/yyyy 显示的 Excel 日期 ----');
  const month = '2026-06';
  const env = createEnvironment({ dbPath: 'tool-data.sqlite' });
  const service = createService(env);
  try {
    const systemRows = [
      { 账单日期: '2026-06-11', 主体: 'PPUK', 币种: 'USD', 财务余额: '100' },
      { 账单日期: '2026-11-06', 主体: 'PPUK', 币种: 'USD', 财务余额: '700' }
    ].map((row) => ({ 业务部门: 'VCC', 财务主体余额: row.财务余额, 创建时间: `${month}-30 00:00:00`, ...row }));
    const file = writeSheets(env, [
      { name: '充值', type: T.RECHARGE, rows: [detailRow(month, 'PPUK', { 订单号: 'R-UK', 业务子类型: '充值', 我方到账金额: '10' })] },
      { name: '系统', type: T.SYSTEM_OP, rows: systemRows }
    ], 'us-dates.xlsx');
    // 账单日期改成 Excel 日期序列值，按 mm/dd/yyyy 显示：46184 显示 06/11/2026（6 月 11 日），46332 显示 11/06/2026（11 月 6 日）。
    const book = XLSX.readFile(file);
    const sheet = book.Sheets['系统'];
    [['A2', 46184], ['A3', 46332]].forEach(([ref, serial]) => { sheet[ref] = { t: 'n', v: serial, z: 'mm/dd/yyyy' }; });
    XLSX.writeFile(book, file);
    const imported = await importPaths(env, [file], { month, noDisputeDeclared: true, service });
    const system = imported.byType.system_op;
    const stored = env.db.prepare('SELECT balances_json, raw_json FROM vcc_fin_op_system_snapshots WHERE subject = ?').get('PPUK');
    assertEq([system.status, system.insertedCount, stored && JSON.parse(stored.balances_json).USD, stored && JSON.parse(stored.raw_json).rows.length],
      ['success', 1, '100', 1], '6 月按实际日期只取 06/11/2026 那一行（USD 100），11/06/2026 的 700 不顶替本月');
  } finally {
    await service.terminate();
    env.close();
  }
}

async function run() {
  console.log('==== VCC 财务OP v3.2.32 反馈集成验证 ====');
  await zeroFillAndDetailsChain();
  await firstMonthResetChain();
  await usDateChain();
  const total = passed + failed;
  console.log(`\n==== ${passed}/${total} PASS ====`);
  if (failed > 0) {
    console.error('FAILURES:');
    failures.forEach((failure) => console.error(
      `  - ${failure.label}: expected=${JSON.stringify(failure.expected)} actual=${JSON.stringify(failure.actual)}`
    ));
    process.exit(1);
  }
}

run().catch((error) => {
  console.error('FATAL', error);
  process.exit(1);
});
