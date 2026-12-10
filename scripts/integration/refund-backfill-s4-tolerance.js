// v3.2.27 中台退款订单回填：S4 日期差额边界可配置 e2e 集成验证（🔴 资金红线）
//   覆盖：临时 AppDatabase（init 内置场景种子）→ 按「退款订单回填设置」保存口径浅合并写 config.s4ToleranceDays →
//         按 main.js 运行快照口径读出场景 → 编排器 → 退款回填 writer 写出 → ExcelJS 回读两页。
//   断言：新装默认 21；配 30 天后差 25 天的行进回填页（模糊命中）、差 40 天的行进人工页且文案为「>30 天」；
//         老库无此键与无效配置均按 21 天，无效配置进错误报告。
//
// 用法：node scripts/integration/refund-backfill-s4-tolerance.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');

const { AppDatabase } = require('../../src/backend/database');
const { runReconciliation } = require('../../src/main-process/reconciliation-orchestrator');
const {
  writeRefundBackfillOutput,
  BACKFILL_SHEET_NAME,
  UNMATCHED_SHEET_NAME
} = require('../../src/main-process/refund-backfill-writer');
const { writeErrorReportOutputToPath } = require('../../src/main-process/bank-statement-io');
const { errorCodeToCause } = require('../../src/backend/file-service/error-causes');
const { createFundReconEvidenceProvider } = require('../../src/main-process/fund-recon-worker/evidence-provider');

let passed = 0;
let failed = 0;
const failures = [];

function assertEq(actual, expected, label) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; return; }
  failed++; failures.push({ label, actual, expected });
}
function assertTrue(cond, label) {
  if (cond) { passed++; return; }
  failed++; failures.push({ label, actual: cond, expected: true });
}

function findRefundScenario(appDb) {
  return appDb.listScenarios().find((item) => {
    const detail = appDb.getScenario(item.id);
    return detail && detail.category === 'builtin-fixed' && detail.config
      && detail.config.subCategory === 'refund-order-backfill';
  }) || null;
}

// 与 main.js bank-statement 运行快照同口径（启用后的完整场景 + 适用渠道列表）。
function runtimeScenario(appDb, meta) {
  return {
    ...appDb.getScenario(meta.id),
    enabled: true,
    displayIndex: meta.displayIndex,
    channelId: meta.channelId,
    _applicableChannelIds: appDb.getScenarioApplicableChannels(meta.id)
  };
}

// 与「退款订单回填设置」保存口径一致：以当前完整 config 为基底浅合并。
function saveRefundConfig(appDb, id, patch, removeKeys = []) {
  const config = { ...appDb.getScenario(id).config, ...patch };
  for (const key of removeKeys) delete config[key];
  appDb.updateScenario(id, { config });
}

const bank = (rowId, amount, billDate, extra = {}) => ({
  _rowId: rowId, ReconciliationId: `RID-${rowId}`, FundType: 'Ach Return', MerchantId: 'M001', Currency: 'USD',
  'Credit Amount': 0, 'Debit Amount': amount, BillDate: billDate, Channel: '工商', 地区: '上海',
  ChannelOrderNo: '', CustomerRef: '', 'Extra Information': '', 'Payment Detail': '', 'Drawee Name': '',
  ...extra
});
const refund = (serialNo, amount, extra = {}) => ({
  流水号: serialNo, 银行大账号: 'M001', 退款金额: amount, 币种: 'USD', 状态: 'SUBMITTED',
  银行打款流水号: '', 附言: '', valueDate: '2026-06-01',
  ...extra
});

// 退款 valueDate 固定 2026-06-01；三组金额各自成组，只能走 S4（无流水号等精准线索）。
function buildRunInput() {
  return {
    bankRows: [bank('d10', 100, '2026-06-11'), bank('d25', 200, '2026-06-26'), bank('d40', 300, '2026-07-11')],
    gwRows: [],
    refundContext: {
      refundOrderRows: [refund('REF-10', 100), refund('REF-25', 200), refund('REF-40', 300)],
      depositRows: []
    }
  };
}

async function readSheets(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const read = (sheetName, columns) => {
    const sheet = workbook.getWorksheet(sheetName);
    const header = sheet.getRow(1).values;
    const rows = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      rows.push(columns.map((name) => row.getCell(header.indexOf(name)).value));
    });
    return rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  };
  return {
    backfill: read(BACKFILL_SHEET_NAME, ['退款单号', '状态', '命中类型']),
    unmatched: read(UNMATCHED_SHEET_NAME, ['ReconciliationId', '报错/提示信息'])
  };
}

// 精准层（S1 银行打款流水号）多笔：fw 一条银行行对上两张退款单（正向）；rv1/rv2 两条银行行对上同一张退款单（反向）。
function buildMultiMatchInput() {
  return {
    bankRows: [
      bank('fw', 500, '2026-06-02', { ChannelOrderNo: 'PAY-FW' }),
      bank('rv1', 600, '2026-06-02', { ChannelOrderNo: 'PAY-RV' }),
      bank('rv2', 600, '2026-06-03', { ChannelOrderNo: 'PAY-RV' })
    ],
    gwRows: [],
    refundContext: {
      refundOrderRows: [
        refund('REF-FW1', 500, { 银行打款流水号: 'PAY-FW' }),
        refund('REF-FW2', 500, { 银行打款流水号: 'PAY-FW' }),
        refund('REF-RV', 600, { 银行打款流水号: 'PAY-RV' })
      ],
      depositRows: []
    }
  };
}

async function runCase(appDb, meta, outputPath, input = buildRunInput()) {
  const result = await runReconciliation({ ...input, scenarios: [runtimeScenario(appDb, meta)] });
  await writeRefundBackfillOutput(result.refundBackfillRows, result.refundUnmatchedRows, outputPath);
  return { result, sheets: await readSheets(outputPath) };
}

// 与 main.js 写错误报告同口径：传全量银行行（modifiedRows + unmatchedRows），按 _rowId 补银行行对账ID。
//   读回每行 [对账ID, 原因, 可能原因]。
async function readErrorReport(result, outputPath) {
  await writeErrorReportOutputToPath({
    warnings: result.errorReport,
    outputPath,
    bankRows: [...result.modifiedRows, ...(result.unmatchedRows || [])]
  });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(outputPath);
  const sheet = workbook.worksheets[0];
  const header = sheet.getRow(1).values;
  const rows = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    rows.push(['对账ID', '原因', '可能原因'].map((name) => row.getCell(header.indexOf(name)).value));
  });
  return rows;
}

const overText = (days) => `【报错】S4 金额币种已关联但银行账单日期早于退款提交日期或差异 >${days} 天，请人工介入`;

async function run() {
  console.log('==== 中台退款订单回填：S4 日期差额边界可配置 e2e 集成验证 ====');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refund-backfill-s4-tolerance-'));
  const appDb = new AppDatabase(path.join(tmpDir, 'tool-data.sqlite'));
  appDb.init();

  try {
    const meta = findRefundScenario(appDb);
    assertTrue(Boolean(meta), 'Step0.退款回填内置场景已随 init 写入');
    assertEq(appDb.getScenario(meta.id).config.s4ToleranceDays, 21, 'Step0.新装默认 s4ToleranceDays=21');

    // Step 1：新装默认 21 天
    const seeded = await runCase(appDb, meta, path.join(tmpDir, 'seeded.xlsx'));
    assertEq(seeded.sheets.backfill, [['REF-10', 'SUCCESS', '模糊命中']], 'Step1.默认 21：仅差 10 天的行回填');
    assertEq(seeded.sheets.unmatched, [['RID-d25', overText(21)], ['RID-d40', overText(21)]], 'Step1.差 25/40 天进人工页（>21 天）');
    // 错误报告文件：对账ID 为银行行 ReconciliationId，原因不含内部行号，可能原因不是「未知错误」。
    const seededReport = await readErrorReport(seeded.result, path.join(tmpDir, 'seeded-error-report.xlsx'));
    const overCause = errorCodeToCause('refund-backfill-date-over-tolerance');
    assertTrue(overCause !== '未知错误', 'Step1.超窗报错已登记可能原因');
    assertEq(seededReport.filter(([, reason]) => String(reason).includes('天容差')).sort(),
      [
        ['RID-d25', '银行行 S4 日期早于退款提交日期或超 21 天容差，报错人工介入', overCause],
        ['RID-d40', '银行行 S4 日期早于退款提交日期或超 21 天容差，报错人工介入', overCause]
      ], 'Step1.错误报告文件：对账ID、原因与可能原因');

    // Step 2：按设置页保存 30 天（浅合并，其余 config 不丢）
    const before = appDb.getScenario(meta.id).config;
    saveRefundConfig(appDb, meta.id, { s4ToleranceDays: 30 });
    const after = appDb.getScenario(meta.id).config;
    assertEq(after.s4ToleranceDays, 30, 'Step2.s4ToleranceDays=30 已持久化');
    assertEq([after.funcCategory, after.subCategory, after.bankPaymentSerialFuzzyMatchEnabled],
      [before.funcCategory, before.subCategory, before.bankPaymentSerialFuzzyMatchEnabled], 'Step2.其余 config 原样保留');
    const widened = await runCase(appDb, meta, path.join(tmpDir, 'widened.xlsx'));
    assertEq(widened.sheets.backfill, [['REF-10', 'SUCCESS', '模糊命中'], ['REF-25', 'SUCCESS', '模糊命中']],
      'Step2.30 天：差 25 天的行进回填页，命中类型为模糊命中');
    assertEq(widened.sheets.unmatched, [['RID-d40', overText(30)]], 'Step2.差 40 天进人工页，文案为 >30 天');
    assertEq(widened.result.stats.r5s4BackfilledCount, 2, 'Step2.退款回填计数');

    // Step 3：老库无此键 → 按 21 天
    saveRefundConfig(appDb, meta.id, {}, ['s4ToleranceDays']);
    assertEq(Object.prototype.hasOwnProperty.call(appDb.getScenario(meta.id).config, 's4ToleranceDays'), false, 'Step3.模拟老库无此键');
    const legacy = await runCase(appDb, meta, path.join(tmpDir, 'legacy.xlsx'));
    assertEq(legacy.sheets.backfill, [['REF-10', 'SUCCESS', '模糊命中']], 'Step3.老库按 21 天');
    assertTrue(!legacy.result.errorReport.some((w) => w.code === 'refund-backfill-invalid-s4-tolerance'), 'Step3.老库缺键不报配置无效');

    // Step 4：无效存储值（字符串）→ 按 21 天 + 错误报告提示
    saveRefundConfig(appDb, meta.id, { s4ToleranceDays: '30' });
    const invalid = await runCase(appDb, meta, path.join(tmpDir, 'invalid.xlsx'));
    assertEq(invalid.sheets.backfill, [['REF-10', 'SUCCESS', '模糊命中']], 'Step4.无效配置按 21 天');
    assertTrue(invalid.result.errorReport.some((w) => w.code === 'refund-backfill-invalid-s4-tolerance'
      && w.message.includes('已按默认 21 天处理')), 'Step4.无效配置进入错误报告');
    // 写出错误报告并读回：该行「原因」与「可能原因」都说明已按 21 天处理，不显示「未知错误」。
    const invalidReport = await readErrorReport(invalid.result, path.join(tmpDir, 'invalid-error-report.xlsx'));
    const toleranceRows = invalidReport.filter(([, reason]) => String(reason).includes('日期差额边界」配置无效'));
    assertEq(toleranceRows.length, 1, 'Step4.错误报告文件含一行配置无效记录');
    assertTrue(toleranceRows.length === 1 && String(toleranceRows[0][1]).includes('（"30"）')
      && String(toleranceRows[0][2]).includes('默认 21 天') && toleranceRows[0][2] !== '未知错误',
    'Step4.错误报告文件：原因含原值，可能原因说明按 21 天处理');

    // Step 5：后台 worker 路径——超出安全整数范围的存储值（只能手改库）不阻断快照，同样按 21 天 + 配置无效提示。
    saveRefundConfig(appDb, meta.id, { s4ToleranceDays: JSON.parse('10000000000000000') });
    // 只启用退款场景（其他种子场景如调拨消费方需要主进程派生证据，与本步无关），跑完恢复。
    const otherEnabledIds = appDb.listScenarios()
      .filter((item) => item.id !== meta.id && appDb.getScenario(item.id).enabled)
      .map((item) => item.id);
    for (const id of otherEnabledIds) appDb.updateScenario(id, { enabled: false });
    appDb.updateScenario(meta.id, { enabled: true });
    const provider = createFundReconEvidenceProvider();
    const workerSnapshot = provider.openRunSnapshot({
      databasePath: path.join(tmpDir, 'tool-data.sqlite'),
      bankRows: buildRunInput().bankRows
    });
    let workerResult;
    try {
      const refundScenarios = workerSnapshot.scenarios.filter((item) => item.id === meta.id);
      assertEq(refundScenarios.map((item) => item.config.s4ToleranceDays), ['10000000000000000'], 'Step5.快照内改写为原值文本');
      workerResult = await runReconciliation({ ...buildRunInput(), scenarios: refundScenarios, deps: workerSnapshot.deps });
    } finally {
      workerSnapshot.close();
      appDb.updateScenario(meta.id, { enabled: false });
      for (const id of otherEnabledIds) appDb.updateScenario(id, { enabled: true });
    }
    assertEq(workerResult.refundBackfillRows.map((row) => row['退款单号']), ['REF-10'], 'Step5.worker 路径按 21 天回填');
    assertTrue(workerResult.errorReport.some((w) => w.code === 'refund-backfill-invalid-s4-tolerance'
      && w.message.includes('（"10000000000000000"）')), 'Step5.worker 路径错误报告含配置无效与原值');

    // Step 6：正向 / 反向多笔报错写出错误报告：对账ID 为银行行 ReconciliationId，原因不含内部行号，可能原因写明未回填。
    saveRefundConfig(appDb, meta.id, { s4ToleranceDays: 21 });
    const multi = await runCase(appDb, meta, path.join(tmpDir, 'multi.xlsx'), buildMultiMatchInput());
    assertEq(multi.sheets.backfill, [], 'Step6.多笔均不回填');
    const multiReport = await readErrorReport(multi.result, path.join(tmpDir, 'multi-error-report.xlsx'));
    const forwardCause = errorCodeToCause('refund-backfill-multi-match');
    const reverseCause = errorCodeToCause('refund-backfill-reverse-multi-match');
    assertTrue(/未回填/.test(forwardCause) && /未回填/.test(reverseCause), 'Step6.多笔可能原因写明未回填');
    assertEq(multiReport.filter(([reconId]) => String(reconId).startsWith('RID-')).sort(), [
      ['RID-fw', '银行行关联到 2 条退款订单，报错人工介入', forwardCause],
      ['RID-rv1', '银行行与其他行同时命中同一退款订单（反向多笔），报错人工介入', reverseCause],
      ['RID-rv2', '银行行与其他行同时命中同一退款订单（反向多笔），报错人工介入', reverseCause]
    ], 'Step6.错误报告文件：正反向多笔的对账ID、原因与可能原因');
  } finally {
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const total = passed + failed;
  console.log(`\n==== ${passed}/${total} PASS ====`);
  if (failed > 0) {
    console.error('FAILURES:');
    failures.forEach((f) => {
      console.error(`  - ${f.label}: actual=${JSON.stringify(f.actual)} expected=${JSON.stringify(f.expected)}`);
    });
    process.exit(1);
  }
}

run().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
