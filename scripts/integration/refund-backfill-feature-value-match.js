// v3.2.28 中台退款订单回填：精准命中设置 ·「根据特征值匹配」e2e 集成验证（🔴 资金红线：命中即回填 SUCCESS）
//   覆盖：临时 AppDatabase（init 内置场景种子）→ 按设置页口径浅合并写 featureValues / featureValueMatchRule（两个子弹窗）
//         与 featureValueMatchEnabled（父弹窗【保存】）→ 按 main.js 运行快照口径读出场景 → 编排器 → 退款回填 writer 写出 →
//         ExcelJS 回读两页（命中类型、匹配命中详情、标黄列）→ 错误报告文件；后台 worker 快照路径同口径。
//   断言：新装默认关闭；只写特征值与规则、未勾选时结果与新装逐字一致；勾选后特征值命中的行按「精准命中」回填（含原本 S4 超窗进人工页、
//         原本 S4 模糊命中两种），详情写明特征值与规则，银行侧取值列标黄，入金 BizId 进跨期提醒；取消勾选恢复原结果；
//         配置无效时本层不执行、其余结果不变并进错误报告；worker 路径结论与主路径一致。
//
// 用法：node scripts/integration/refund-backfill-feature-value-match.js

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
const { streamLinkedRowsToInsert } = require('../../src/main-process/linked-table-stream-source');
const { BANK_DEPOSIT_SIGNATURE } = require('../../src/constants/table-signatures');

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

const INVALID_CODE = 'refund-backfill-invalid-feature-value-match';
const YELLOW = 'FFFFFF00';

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

// 与设置页保存口径一致：子弹窗与父弹窗都以当前完整 config 为基底浅合并，只覆盖各自的键。
function saveRefundConfig(appDb, id, patch) {
  appDb.updateScenario(id, { config: { ...appDb.getScenario(id).config, ...patch } });
}

const FEATURE = {
  id: '1', name: '参考号', sourceField: 'Payment Detail', separator: 'partial',
  length: null, letterPrefixCount: null, digitsOnly: false, sample: 'REF-ZQ7781', partialStart: 5
};
const RULE = { depositField: 'CustomerRef', operator: '包含', featureValueId: '1' };

const bank = (rowId, amount, billDate, paymentDetail) => ({
  _rowId: rowId, ReconciliationId: `RID-${rowId}`, FundType: 'Ach Return', MerchantId: 'M001', Currency: 'USD',
  'Credit Amount': 0, 'Debit Amount': amount, BillDate: billDate, Channel: '工商', 地区: '上海',
  ChannelOrderNo: '', CustomerRef: '', 'Extra Information': '', 'Payment Detail': paymentDetail, 'Drawee Name': ''
});
const refund = (serialNo, amount, payNo) => ({
  流水号: serialNo, 银行大账号: 'M001', 退款金额: amount, 币种: 'USD', 状态: 'SUBMITTED',
  银行打款流水号: payNo, 附言: '', valueDate: '2026-06-01'
});
const deposit = (bizId, reconId, customerRef) => ({
  BizId: bizId, BillDate: '2026-05-28', ValueDate: '2026-05-28', Channel: '工商', 地区: '上海', MerchantId: 'M900',
  Currency: 'USD', 'Credit Amount': 1, 'Debit Amount': 0, ReconciliationId: reconId, ChannelOrderNo: '',
  CustomerRef: customerRef, 'Payment Detail': '', FundType: 'Inbound'
});

// 退款 valueDate 固定 2026-06-01；三组金额各自成组，无流水号等值线索（ChannelOrderNo/CustomerRef 为空）。
//   fv：BillDate 晚 49 天（S4 超窗）——未勾选进人工页；特征值 ZQ7781 被入金 CustomerRef 包含 → 勾选后精准命中。
//   s4：BillDate 晚 10 天——未勾选为 S4 模糊命中；特征值 AB1234 对得上 → 勾选后改为精准命中。
//   no：BillDate 晚 10 天——特征值 NOPE99 对不上 → 勾选前后都是 S4 模糊命中。
function buildRunInput() {
  return {
    bankRows: [
      bank('fv', 100, '2026-07-20', 'REF-ZQ7781'),
      bank('s4', 200, '2026-06-11', 'REF-AB1234'),
      bank('no', 300, '2026-06-11', 'REF-NOPE99')
    ],
    gwRows: [],
    refundContext: {
      refundOrderRows: [refund('REF-FV', 100, 'PAY-FV'), refund('REF-S4', 200, 'PAY-S4'), refund('REF-NO', 300, 'PAY-NO')],
      depositRows: [
        deposit('BIZ-FV', 'PAY-FV', 'CUST ZQ7781'),
        deposit('BIZ-S4', 'PAY-S4', 'AB1234'),
        deposit('BIZ-NO', 'PAY-NO', 'OTHER')
      ]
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
      const yellow = [];
      header.forEach((name, index) => {
        const fill = row.getCell(index).fill;
        if (fill && fill.fgColor && fill.fgColor.argb === YELLOW) yellow.push(name);
      });
      rows.push([...columns.map((name) => row.getCell(header.indexOf(name)).value), yellow]);
    });
    return rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  };
  return {
    backfill: read(BACKFILL_SHEET_NAME, ['退款单号', '状态', '命中类型', '匹配命中详情']),
    unmatched: read(UNMATCHED_SHEET_NAME, ['ReconciliationId', '报错/提示信息'])
  };
}

async function runCase(appDb, meta, outputPath) {
  const result = await runReconciliation({ ...buildRunInput(), scenarios: [runtimeScenario(appDb, meta)] });
  await writeRefundBackfillOutput(result.refundBackfillRows, result.refundUnmatchedRows, outputPath);
  return { result, sheets: await readSheets(outputPath) };
}

// 与 main.js 写错误报告同口径：传全量银行行，读回每行 [对账ID, 原因, 可能原因]。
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

const detail = (fv, depVal) => `"银行对账单Payment Detail里的特征值${fv}"匹配上了"银行对账单入金表CustomerRef的${depVal}"`
  + '（特征值「参考号」，规则：入金银行对账单CustomerRef包含特征值）';

// 后台 worker 路径：只启用退款场景（其他种子场景如调拨消费方需要主进程派生证据，与本步无关），跑完恢复。
async function runWorkerCase(appDb, meta, databasePath) {
  const otherEnabledIds = appDb.listScenarios()
    .filter((item) => item.id !== meta.id && appDb.getScenario(item.id).enabled)
    .map((item) => item.id);
  for (const id of otherEnabledIds) appDb.updateScenario(id, { enabled: false });
  appDb.updateScenario(meta.id, { enabled: true });
  const snapshot = createFundReconEvidenceProvider().openRunSnapshot({ databasePath, bankRows: buildRunInput().bankRows });
  try {
    const scenarios = snapshot.scenarios.filter((item) => item.id === meta.id);
    const result = await runReconciliation({ ...buildRunInput(), scenarios, deps: snapshot.deps });
    return { config: scenarios[0] && scenarios[0].config, result };
  } finally {
    snapshot.close();
    appDb.updateScenario(meta.id, { enabled: false });
    for (const id of otherEnabledIds) appDb.updateScenario(id, { enabled: true });
  }
}

async function run() {
  console.log('==== 中台退款订单回填：根据特征值匹配 e2e 集成验证 ====');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refund-backfill-feature-value-'));
  const databasePath = path.join(tmpDir, 'tool-data.sqlite');
  const appDb = new AppDatabase(databasePath);
  appDb.init();

  try {
    const meta = findRefundScenario(appDb);
    assertTrue(Boolean(meta), 'Step0.退款回填内置场景已随 init 写入');
    const seededConfig = appDb.getScenario(meta.id).config;
    assertEq(seededConfig.featureValueMatchEnabled, false, 'Step0.新装默认不勾选「根据特征值匹配」');
    assertEq(['featureValues', 'featureValueMatchRule'].filter((key) => key in seededConfig), [], 'Step0.新装无特征值与匹配规则');

    // Step 1：新装（未勾选）基线
    const seeded = await runCase(appDb, meta, path.join(tmpDir, 'seeded.xlsx'));
    const s4Detail = (row) => row[3];
    assertEq(seeded.sheets.backfill.map((row) => row.slice(0, 3)),
      [['REF-NO', 'SUCCESS', '模糊命中'], ['REF-S4', 'SUCCESS', '模糊命中']], 'Step1.基线：两行 S4 模糊命中');
    assertEq(seeded.sheets.unmatched.map((row) => row.slice(0, 2)),
      [['RID-fv', '【报错】S4 金额币种已关联但银行账单日期早于退款提交日期或差异 >21 天，请人工介入']], 'Step1.基线：超窗行进人工页');
    assertTrue(seeded.sheets.backfill.every((row) => !String(s4Detail(row)).includes('特征值')), 'Step1.基线详情不含特征值');

    // Step 2：【管理】与【匹配规则】保存（子弹窗只写各自的键），未勾选 → 结果与新装逐字一致
    saveRefundConfig(appDb, meta.id, { featureValues: [FEATURE] });
    saveRefundConfig(appDb, meta.id, { featureValueMatchRule: RULE });
    const saved = appDb.getScenario(meta.id).config;
    assertEq([saved.featureValues, saved.featureValueMatchRule, saved.featureValueMatchEnabled], [[FEATURE], RULE, false],
      'Step2.特征值与规则已持久化，勾选状态不变');
    assertEq([saved.funcCategory, saved.subCategory, saved.bankPaymentSerialFuzzyMatchEnabled, saved.s4ToleranceDays],
      [seededConfig.funcCategory, seededConfig.subCategory, seededConfig.bankPaymentSerialFuzzyMatchEnabled, seededConfig.s4ToleranceDays],
      'Step2.其余 config 原样保留');
    const configuredOff = await runCase(appDb, meta, path.join(tmpDir, 'configured-off.xlsx'));
    assertEq(configuredOff.sheets, seeded.sheets, 'Step2.未勾选：回填页与人工页逐字一致');

    // Step 3：父弹窗勾选并【保存】→ 特征值命中按「精准命中」回填
    saveRefundConfig(appDb, meta.id, { featureValueMatchEnabled: true });
    assertEq(appDb.getScenario(meta.id).config.featureValues, [FEATURE], 'Step3.父弹窗保存不覆盖特征值');
    const enabled = await runCase(appDb, meta, path.join(tmpDir, 'enabled.xlsx'));
    assertEq(enabled.sheets.backfill, [
      ['REF-FV', 'SUCCESS', '精准命中', detail('ZQ7781', 'CUST ZQ7781'), ['Payment Detail']],
      seeded.sheets.backfill[0],
      ['REF-S4', 'SUCCESS', '精准命中', detail('AB1234', 'AB1234'), ['Payment Detail']]
    ], 'Step3.超窗行与原 S4 模糊行改为精准命中（详情、只标黄银行侧取值列）；对不上的行不变');
    assertEq(enabled.sheets.unmatched, [], 'Step3.人工页清空');
    assertEq([...enabled.result.refundHitDepositBizIds].sort(), ['BIZ-FV', 'BIZ-S4'], 'Step3.入金 BizId 进跨期提醒');
    assertEq(enabled.result.stats.r5s4BackfilledCount, 3, 'Step3.退款回填计数');
    assertTrue(!enabled.result.errorReport.some((w) => w.code === INVALID_CODE), 'Step3.有效配置不报配置无效');
    const fvRow = enabled.result.refundBackfillRows.find((row) => row['退款单号'] === 'REF-FV');
    assertEq([fvRow && fvRow['渠道流水号'], fvRow && fvRow['银行打款流水号']], ['RID-fv', 'PAY-FV'], 'Step3.回填渠道流水号为银行行 ReconciliationId');

    // Step 4：取消勾选并保存 → 恢复原结果（特征值与规则保留）
    saveRefundConfig(appDb, meta.id, { featureValueMatchEnabled: false });
    const unchecked = await runCase(appDb, meta, path.join(tmpDir, 'unchecked.xlsx'));
    assertEq(unchecked.sheets, seeded.sheets, 'Step4.取消勾选：结果与新装逐字一致');
    assertEq(appDb.getScenario(meta.id).config.featureValueMatchRule, RULE, 'Step4.规则保留');

    // Step 5：库里残留无效规则（「不等于」已去掉，只能手改库）+ 勾选 → 本层不执行，其余结果不变，进错误报告
    saveRefundConfig(appDb, meta.id, { featureValueMatchEnabled: true, featureValueMatchRule: { ...RULE, operator: '不等于' } });
    const invalid = await runCase(appDb, meta, path.join(tmpDir, 'invalid.xlsx'));
    assertEq(invalid.sheets, seeded.sheets, 'Step5.配置无效：回填页与人工页同未勾选');
    const invalidWarnings = invalid.result.errorReport.filter((w) => w.code === INVALID_CODE);
    assertEq(invalidWarnings.length, 1, 'Step5.错误报告含一条配置无效');
    const report = await readErrorReport(invalid.result, path.join(tmpDir, 'invalid-error-report.xlsx'));
    const invalidRows = report.filter(([, reason]) => String(reason).includes('根据特征值匹配'));
    assertEq(invalidRows.length, 1, 'Step5.错误报告文件含一行配置无效记录');
    assertTrue(invalidRows.length === 1 && String(invalidRows[0][1]).includes('「不等于」不受支持')
      && invalidRows[0][2] === errorCodeToCause(INVALID_CODE) && invalidRows[0][2] !== '未知错误',
    'Step5.错误报告文件：原因写明不受支持的比较方式，可能原因已登记');

    // Step 6：后台 worker 快照路径——有效配置结论与主路径一致；起始位为超出安全整数的数（只能手改库；库按 JSON 文本存，
    //   Infinity 存不进去）时快照不阻断、按配置无效处理
    saveRefundConfig(appDb, meta.id, { featureValueMatchRule: RULE });
    const workerValid = await runWorkerCase(appDb, meta, databasePath);
    assertEq(workerValid.config && [workerValid.config.featureValueMatchEnabled, workerValid.config.featureValues, workerValid.config.featureValueMatchRule],
      [true, [FEATURE], RULE], 'Step6.快照带出三个配置键');
    assertEq(workerValid.result.refundBackfillRows.map((row) => [row['退款单号'], row['命中类型'], row['匹配命中详情']]),
      enabled.result.refundBackfillRows.map((row) => [row['退款单号'], row['命中类型'], row['匹配命中详情']]),
      'Step6.worker 路径回填结果同主路径');
    saveRefundConfig(appDb, meta.id, { featureValues: [{ ...FEATURE, partialStart: JSON.parse('10000000000000000') }] });
    const mainUnsafe = await runCase(appDb, meta, path.join(tmpDir, 'unsafe.xlsx'));
    const workerInvalid = await runWorkerCase(appDb, meta, databasePath);
    assertEq(workerInvalid.config && workerInvalid.config.featureValues, [{ ...FEATURE, partialStart: -1 }], 'Step6.快照内只改写坏值');
    assertEq(workerInvalid.result.errorReport.filter((w) => w.code === INVALID_CODE).map((w) => w.message),
      mainUnsafe.result.errorReport.filter((w) => w.code === INVALID_CODE).map((w) => w.message), 'Step6.配置无效提示同主路径');
    assertEq(workerInvalid.result.refundBackfillRows.map((row) => row['退款单号']).sort(), ['REF-NO', 'REF-S4'], 'Step6.配置无效时按未勾选回填');
    assertTrue(workerInvalid.result.errorReport.some((w) => w.code === INVALID_CODE && w.message.includes('起始位须为 1–200 的整数')),
      'Step6.worker 路径错误报告含配置无效与原因');

    // Step 7（🔴 资金红线）：入金表经生产流式导入落库。按数值存放的长流水号（Excel 数值单元格）落库为舍入后的标准写法
    //   文本，原文已无法确认 → 不按特征值命中；同样长度的文本单元格原文可信 → 照常精准命中。
    saveRefundConfig(appDb, meta.id, { featureValues: [FEATURE], featureValueMatchRule: { ...RULE, operator: '等于' } });
    const depositFile = path.join(tmpDir, 'deposit-long-number.xlsx');
    const depositBook = new ExcelJS.Workbook();
    const depositSheet = depositBook.addWorksheet('Sheet1');
    depositSheet.addRow(BANK_DEPOSIT_SIGNATURE.expectedHeaders);
    for (const [bizId, reconId, customerRef] of [['BIZ-NUM', 'PAY-NUM', 9007199254740992], ['BIZ-TXT', 'PAY-TXT', '9007199254740993']]) {
      const values = { ...deposit(bizId, reconId, customerRef), 'Credit Amount': 1, 'Debit Amount': 0 };
      depositSheet.addRow(BANK_DEPOSIT_SIGNATURE.expectedHeaders.map((header) => values[header] ?? ''));
    }
    await depositBook.xlsx.writeFile(depositFile);
    const importedDeposits = [];
    const { matched } = await streamLinkedRowsToInsert(depositFile, BANK_DEPOSIT_SIGNATURE, (row) => { importedDeposits.push(row); }, (row) => row);
    assertTrue(matched, 'Step7.入金表经流式导入定位到表头');
    assertEq(importedDeposits.map((row) => [row.BizId, row.CustomerRef]), [['BIZ-NUM', '9007199254740992'], ['BIZ-TXT', '9007199254740993']],
      'Step7.数值单元格落库为标准写法文本（类型已丢失），文本单元格保留原文');
    const longResult = await runReconciliation({
      bankRows: [bank('num', 100, '2026-07-20', 'REF-9007199254740992'), bank('txt', 200, '2026-07-20', 'REF-9007199254740993')],
      gwRows: [],
      refundContext: {
        refundOrderRows: [refund('REF-NUM', 100, 'PAY-NUM'), refund('REF-TXT', 200, 'PAY-TXT')],
        depositRows: importedDeposits
      },
      scenarios: [runtimeScenario(appDb, meta)]
    });
    assertEq(longResult.refundBackfillRows.map((row) => [row['退款单号'], row['命中类型']]), [['REF-TXT', '精准命中']],
      'Step7.只有文本单元格的长流水号按特征值精准命中');
    assertTrue(longResult.refundUnmatchedRows.some((row) => row.ReconciliationId === 'RID-num'),
      'Step7.数值单元格的长流水号不命中，银行行留在人工页');
  } finally {
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const total = passed + failed;
  console.log(`\n==== ${passed}/${total} PASS ====`);
  if (failed > 0) {
    for (const failure of failures) {
      console.log(`  ✗ ${failure.label}\n    actual:   ${JSON.stringify(failure.actual)}\n    expected: ${JSON.stringify(failure.expected)}`);
    }
    process.exitCode = 1;
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
