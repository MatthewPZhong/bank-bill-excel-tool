// VCC财务OP校验「拒付明细匹配与自动回填」集成测试
//   真实 XLSX + 真实导入 worker + 真实读写 worker，走完 预检 → 导入 → 期初 → 运行 → 导出 → 删除 → 重导：
//   1. 缺少拒付明细时拦下通道明细；拒付明细有不合规的行时整个计划不能提交
//   2. 匹配上的取拒付主体，没匹配上的填 PPHK；空值都从本行补（拒付明细只定主体）；币种与金额拼不上的按异常过滤
//   3. 新主体补录期初后按主体、币种计算发生额
//   4. 通道原表带主体列，拒付校验表带是否匹配与渠道订单号，导出明细列出自动回填
//   5. 已有通道明细时不能删拒付；先删通道再删拒付后重导，结果与首次一致；重复导入全部幂等跳过
//
// 用户可见输出契约与跨模块数据流变化，须端到端核对真实 XLSX 读写。
//
// 用法：node scripts/integration/vcc-financial-op-dispute-backfill.js

'use strict';

const path = require('node:path');
const ExcelJS = require('exceljs');

const ROOT = path.resolve(__dirname, '../..');
const { createVccFinancialOpService } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-service'));
const { writeDatasetWorkbook } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-dataset-writer'));
const { writeImportAuditWorkbook } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-audit-writer'));
const {
  MONTH, T, archiveSourcesFor, channelRow, companionSheets, createEnvironment, disputeRow, importPaths, seedArchive,
  writeSheets, zeroBalances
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

async function errorCode(work) {
  try { await work(); return 'resolved'; } catch (error) { return error && error.code; }
}

async function readSheetRows(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.worksheets[0];
  const headers = sheet.getRow(1).values.slice(1);
  const rows = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber > 1) rows.push(Object.fromEntries(headers.map((header, index) => [header, row.getCell(index + 1).value ?? ''])));
  });
  return { headers, rows };
}

const SUBJECTS = ['PPHK', 'PPUK', 'PPUS'];
const DISPUTES = [
  disputeRow({ 主对账ID: 'R-UK', 公司主体: 'PPUK', 结算币种: 'GBP', 结算金额: '22', 实际到账金额: '20' }),
  disputeRow({ 主对账ID: 'R-US', 公司主体: 'PPUS', BillDate: '2026-06-15' }),
  // 次月初的拒付：对应账单日期在月末的通道行。拒付的 BillDate、币种和金额都不用来补通道行。
  disputeRow({ 主对账ID: 'R-LATE', 公司主体: 'PPUS', BillDate: '2026-07-02' }),
  disputeRow({ 主对账ID: 'R-UNUSED', 公司主体: 'PPUK' })
];
const CHANNELS = [
  channelRow({ 渠道订单号: 'C1-匹配也用本行补', 主对账id: 'R-UK', billdate: '', 结算币种: '', 结算金额: '', 实际到账金额: '' }),
  channelRow({ 渠道订单号: 'C2-匹配不补', 主对账id: 'R-US', 实际到账金额: '7' }),
  channelRow({ 渠道订单号: 'C3-匹配次月走清算', 主对账id: 'R-LATE', 账单日期: '2026-06-30', billdate: '2026-07-02' }),
  channelRow({ 渠道订单号: 'C4-未匹配用本行补', 主对账id: '', billdate: '', 结算币种: '', 实际到账金额: '', 清算币种: 'HKD', 清算金额: '30' }),
  channelRow({ 渠道订单号: 'C5-CITI', 主对账id: '', 通道名称: 'CITI', 交易币种: 'EUR', 交易金额: '5', 借贷方向: 'out' }),
  channelRow({ 渠道订单号: 'C6-拼不上', 主对账id: '', 结算币种: 'USD', 实际到账金额: '', 清算币种: 'HKD' })
];

async function run() {
  console.log('==== VCC 财务OP拒付匹配与自动回填集成验证 ====');
  const env = createEnvironment({ dbPath: 'tool-data.sqlite' });
  seedArchive(env, '2026-05', { PPHK: { USD: '100' } });
  const service = createVccFinancialOpService({
    database: { db: env.db, dbPath: env.dbPath }, assetsDir: path.join(ROOT, 'assets'), appVersion: '3.2.29', buildSha: 'integration'
  });
  const amounts = () => env.db.prepare(`
    SELECT idempotency_key, subject, stat_currency, signed_amount FROM vcc_fin_op_effective_rows
    WHERE source_type = 'channel' ORDER BY idempotency_key
  `).all().map((row) => [row.idempotency_key.slice(0, 2), row.subject, row.stat_currency, row.signed_amount]);
  const expectedAmounts = [
    ['C1', 'PPUK', 'GBP', '8'], ['C2', 'PPUS', 'USD', '7'], ['C3', 'PPUS', 'GBP', '8'],
    ['C4', 'PPHK', 'HKD', '30'], ['C5', 'PPHK', 'EUR', '-5']
  ];
  const operationContext = (taskKey) => ({
    taskRunId: `integration-${taskKey}`, taskKey, moduleId: 'vcc-financial-op', parentRunId: `integration-${taskKey}`,
    operationKey: `integration-${taskKey}`
  });
  const deleteTarget = async (targetType) => {
    const preview = await service.previewDataTargetDeletion({ targetMonth: MONTH, targetType });
    return service.deleteDataTarget({
      targetMonth: MONTH, targetType, expectedPreviewToken: preview.previewToken, taskGeneration: preview.taskGeneration, reason: '集成验证'
    }, null, operationContext('vccFinancialOp:data-manager:delete-target'));
  };
  try {
    const companions = writeSheets(env, companionSheets({ subjects: SUBJECTS }), '其他原表.xlsx');
    const channelFile = writeSheets(env, [{ name: '通道', type: T.CHANNEL, rows: CHANNELS }], '通道明细.xlsx');
    const disputeFile = writeSheets(env, [{ name: '拒付', type: T.DISPUTE, rows: DISPUTES }], '拒付明细.xlsx');
    const badDisputeFile = writeSheets(env, [{ name: '拒付', type: T.DISPUTE, rows: [disputeRow({ 公司主体: '' })] }], '拒付明细-缺主体.xlsx');

    // Step 1：门禁
    const plan = await service.inspectSelectedFiles([channelFile], null, null, MONTH);
    assertEq([plan.disputeStatus.state, plan.disputeStatus.hasChannelRows], ['none', false], '预检计划附带本月拒付明细状态');
    assertEq(await errorCode(async () => service.assertImportDisputeRequirement({
      targetMonth: MONTH, inspectedFiles: [{ sheets: plan.sources }], noDisputeDeclared: false
    })), 'vcc-dispute-required', '没有拒付明细时拦下通道明细');
    assertEq(await errorCode(() => importPaths(env, [badDisputeFile, channelFile], { service })),
      'vcc-dispute-rows-invalid', '拒付明细有不合规的行时整个计划不能提交');
    assertEq(env.db.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_import_records').get().n, 0, '被拦下的导入不留任何记录');

    // Step 2：匹配与回填
    const first = await importPaths(env, [channelFile, companions, disputeFile], { service });
    const channelRecord = first.byType.channel;
    assertEq([first.byType.dispute.insertedCount, channelRecord.insertedCount, channelRecord.formatErrorCount], [4, 5, 1],
      '拒付先入库，通道五行有效、一行按异常过滤');
    assertEq([channelRecord.preprocess.matchedRowCount, channelRecord.preprocess.fallbackRowCount,
      channelRecord.preprocess.backfilledRowCount, channelRecord.preprocess.unmatchedDisputeCount], [3, 2, 2, 1], '导入记录带匹配与回填行数');
    assertEq(amounts(), expectedAmounts, '主体、币种、发生额符合匹配与取数规则');

    // Step 3：新主体期初与计算
    const preflight = await service.preflightRun({ targetMonth: MONTH });
    const calculate = (fingerprint) => service.calculate(
      { targetMonth: MONTH, expectedInputFingerprint: fingerprint }, operationContext('vccFinancialOp:run:calculate')
    );
    const blocked = await calculate(preflight.inputFingerprint);
    assertEq([blocked.code, blocked.missingOpeningSubjects], ['missing-opening-balance', ['PPUK', 'PPUS']], '新主体缺期初时提示补录');
    await service.initializeOpening({ targetMonth: MONTH, note: '集成验证', entries: [
      { subject: 'PPUK', balances: zeroBalances({ GBP: '1' }) }, { subject: 'PPUS', balances: zeroBalances() }
    ] }, operationContext('vccFinancialOp:opening:initialize'));
    const calculated = await calculate((await service.preflightRun({ targetMonth: MONTH })).inputFingerprint);
    assertEq(calculated.status, 'calculated', '补录期初后可以计算');
    const balance = (subject, currency) => {
      const row = calculated.balances.find((item) => item.subject === subject && item.currency === currency);
      return [row.openingBalance, row.periodAmount, row.calculatedBalance];
    };
    assertEq([balance('PPUK', 'GBP'), balance('PPUS', 'GBP'), balance('PPHK', 'HKD')],
      [['1', '8', '9'], ['0', '8', '8'], ['0', '30', '30']], '各主体期初、发生额、计算余额正确');

    // Step 4：导出
    const exportDataset = async (sourceType, targetKind) => {
      const outputPath = path.join(env.dir, `${sourceType}-${targetKind}.xlsx`);
      await writeDatasetWorkbook({ db: env.db, targetMonth: MONTH, sourceType, targetKind, outputPath,
        archiveSources: archiveSourcesFor(env, sourceType) });
      return readSheetRows(outputPath);
    };
    const channelRaw = await exportDataset(T.CHANNEL, 'raw');
    assertEq([channelRaw.headers.length, channelRaw.headers.at(-1), channelRaw.rows.map((row) => row['主体'])],
      [39, '主体', ['PPUK', 'PPUS', 'PPUS', 'PPHK', 'PPHK']], '通道校验原表末尾带主体列');
    const disputeCheck = await exportDataset(T.DISPUTE, 'check');
    assertEq(disputeCheck.rows.map((row) => [row['主对账ID'], row['是否匹配'], String(row['渠道订单号']).slice(0, 2)]), [
      ['R-UK', '是', 'C1'], ['R-US', '是', 'C2'], ['R-LATE', '是', 'C3'], ['R-UNUSED', '否', '']
    ], '拒付校验表带是否匹配与渠道订单号');
    const auditPath = path.join(env.dir, '导出明细.xlsx');
    await writeImportAuditWorkbook({ db: env.db, recordId: channelRecord.recordId, outputPath: auditPath });
    const backfills = (await readSheetRows(auditPath)).rows.filter((row) => row['分类'] === '自动回填');
    assertEq(backfills.map((row) => `${String(row['幂等键']).slice(0, 2)}/${row['异常字段']}`), [
      'C1/billdate', 'C1/结算币种', 'C1/实际到账金额', 'C4/billdate', 'C4/结算币种', 'C4/实际到账金额'
    ], '导出明细逐字段列出自动回填');

    // Step 5：删除与重导
    assertEq(await errorCode(() => deleteTarget(T.DISPUTE)), 'dispute-channel-exists', '已有通道明细时不能删拒付明细');
    const replay = await importPaths(env, [channelFile, disputeFile], { service });
    assertEq([replay.byType.dispute.status, replay.byType.channel.insertedCount, replay.byType.channel.skippedCount,
      replay.byType.channel.conflictCount], ['all_skipped', 0, 5, 0], '重复导入全部幂等跳过');
    const removedChannel = await deleteTarget(T.CHANNEL);
    const removedDispute = await deleteTarget(T.DISPUTE);
    assertEq([removedChannel.deletedDataCount, removedDispute.deletedDataCount,
      env.db.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_channel_dispute_matches').get().n], [5, 4, 0], '先删通道再删拒付，匹配关系一并清除');
    await importPaths(env, [disputeFile], { service });
    const again = await importPaths(env, [channelFile], { service });
    assertEq([again.byType.channel.insertedCount, amounts()], [5, expectedAmounts], '拒付先导、通道后导，结果与同批导入一致');
  } finally {
    await service.terminate();
    env.close();
  }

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
