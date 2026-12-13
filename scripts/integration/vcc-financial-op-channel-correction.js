// VCC财务OP校验「历史人工补录」集成测试
//   v3.2.17 的预检人工补录入口已在 v3.2.29 移除，历史记录仍须可读、可导出。覆盖：
//   1. 原件保留补录前的值，校验原表按补录记录还原后血缘通过，导出显示补录后的值，末尾带主体
//   2. 校验表发生额按补录后的值
//   3. 导入记录【导出明细】仍归“人工补录”，写明原值与新值
//
// 用户可见输出契约（校验原表、校验表、导出明细），须端到端核对真实 XLSX 读写。
//
// 用法：node scripts/integration/vcc-financial-op-channel-correction.js

'use strict';

const path = require('node:path');
const ExcelJS = require('exceljs');

const ROOT = path.resolve(__dirname, '../..');
const { writeDatasetWorkbook } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-dataset-writer'));
const { writeImportAuditWorkbook } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-audit-writer'));
const {
  MONTH, T, archiveSourcesFor, channelRow, createEnvironment, importSheets, rewriteAsManualCorrections, writeSheets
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

async function readSheetRows(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.worksheets[0];
  const headers = sheet.getRow(1).values.slice(1);
  const rows = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber > 1) rows.push(Object.fromEntries(headers.map((header, index) => [header, row.getCell(index + 1).value ?? ''])));
  });
  return rows;
}

function channelSheets(values) {
  return [{ name: '通道', type: T.CHANNEL, rows: [
    channelRow({ 渠道订单号: 'CH-OK' }),
    channelRow({ 渠道订单号: 'CH-AMOUNT', 实际到账金额: values.received }),
    channelRow({ 渠道订单号: 'CH-CITI', 通道名称: 'CITI', 交易币种: 'EUR', 交易金额: values.citi })
  ] }];
}

async function run() {
  console.log('==== VCC 财务OP历史人工补录集成验证 ====');
  const env = createEnvironment({ dbPath: 'tool-data.sqlite' });
  try {
    const imported = await importSheets(env, channelSheets({ received: '20.50', citi: '7' }), { noDisputeDeclared: true });
    await rewriteAsManualCorrections(env, {
      manual: writeSheets(env, channelSheets({ received: '', citi: 'abc' })),
      corrections: [
        { sheetName: '通道', sourceRow: 3, key: 'CH-AMOUNT', field: '实际到账金额', original: '', corrected: '20.50' },
        { sheetName: '通道', sourceRow: 4, key: 'CH-CITI', field: '交易金额', original: 'abc', corrected: '7' }
      ]
    });
    const exportDataset = async (targetKind) => {
      const outputPath = path.join(env.dir, `${targetKind}.xlsx`);
      await writeDatasetWorkbook({
        db: env.db, targetMonth: MONTH, sourceType: T.CHANNEL, targetKind, outputPath,
        archiveSources: archiveSourcesFor(env, T.CHANNEL)
      });
      return readSheetRows(outputPath);
    };
    assertEq((await exportDataset('raw')).map((row) => [row['渠道订单号'], row['实际到账金额'], row['交易金额'], row['主体']]), [
      ['CH-OK', '10', '', 'PPHK'], ['CH-AMOUNT', '20.50', '', 'PPHK'], ['CH-CITI', '10', '7', 'PPHK']
    ], '校验原表显示补录后的值并带主体，血缘校验通过');
    assertEq((await exportDataset('check')).map((row) => [row['渠道订单号'], row['统计币种'], row['发生额']]), [
      ['CH-OK', 'USD', '10'], ['CH-AMOUNT', 'USD', '20.5'], ['CH-CITI', 'EUR', '7']
    ], '校验表发生额按补录后的值');
    const auditPath = path.join(env.dir, '导出明细.xlsx');
    await writeImportAuditWorkbook({ db: env.db, recordId: imported.byType.channel.recordId, outputPath: auditPath });
    assertEq((await readSheetRows(auditPath)).map((row) => [row['幂等键'], row['分类'], row['说明']]), [
      ['CH-AMOUNT', '人工补录', '原值 （空） → 新值 20.50'], ['CH-CITI', '人工补录', '原值 abc → 新值 7']
    ], '导出明细仍归人工补录');
  } finally {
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
