'use strict';

// v3.2.17 的人工补录入口已在 v3.2.29 移除；历史补录记录仍须能重放血缘、导出原表与导出明细。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ExcelJS = require('exceljs');
const repository = require('../../../../src/backend/vcc-financial-op-db/repository');
const { inspectWorkbookImportPlan, resolveImportPlan } = require('../../../../src/backend/vcc-financial-op/workbook-import-plan');
const { writeDatasetWorkbook } = require('../../../../src/main-process/vcc-financial-op-dataset-writer');
const {
  MONTH, T, archiveSourcesFor, channelRow, createEnvironment, importSheets, rewriteAsManualCorrections, writeSheets
} = require('../../../helpers/vcc-dispute-import');

const channelSheet = (overrides) => [{ name: '通道', type: T.CHANNEL, rows: [
  channelRow(), channelRow({ 渠道订单号: 'CH-2', 通道名称: 'CITI', 交易币种: 'EUR', ...overrides })
] }];

test('历史人工补录：从补录前原件重放后血缘通过，导出显示补录后的值，分类仍为人工补录', async (t) => {
  const env = createEnvironment();
  t.after(() => env.close());
  const result = await importSheets(env, channelSheet({ 交易金额: '7' }), { noDisputeDeclared: true });
  assert.equal(result.status, 'success');
  await rewriteAsManualCorrections(env, {
    manual: writeSheets(env, channelSheet({ 交易金额: 'abc' })),
    corrections: [{ sheetName: '通道', sourceRow: 3, key: 'CH-2', field: '交易金额', original: 'abc', corrected: '7' }]
  });
  const outputPath = path.join(env.dir, 'raw-export.xlsx');
  const exported = await writeDatasetWorkbook({
    db: env.db, targetMonth: MONTH, sourceType: T.CHANNEL, targetKind: 'raw', outputPath,
    archiveSources: archiveSourcesFor(env, T.CHANNEL)
  });
  assert.equal(exported.dataCount, 2);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(outputPath);
  const sheet = workbook.worksheets[0];
  const headers = sheet.getRow(1).values.slice(1);
  assert.deepEqual([2, 3].map((row) => sheet.getRow(row).getCell(headers.indexOf('交易金额') + 1).value), ['', '7'].map((value) => value || null));

  const { recordId } = result.byType.channel;
  const [audit] = [...repository.iterateExportableImportAnomalies(env.db, recordId)];
  assert.deepEqual([audit.category, audit.idempotency_key, audit.description], ['channel_correction', 'CH-2', '原值 abc → 新值 7']);
  assert.equal(repository.countExportableImportAnomalies(env.db, recordId), 1);

  env.db.exec("UPDATE vcc_fin_op_channel_corrections SET original_value = 'xyz'");
  await assert.rejects(writeDatasetWorkbook({
    db: env.db, targetMonth: MONTH, sourceType: T.CHANNEL, targetKind: 'raw', outputPath,
    archiveSources: archiveSourcesFor(env, T.CHANNEL)
  }), { code: 'archive-row-integrity-failure' }, '原件与补录原值对不上时不导出');
});

test('不再接受人工主体与补录：非空参数直接拒绝', async (t) => {
  const env = createEnvironment();
  t.after(() => env.close());
  const plan = await inspectWorkbookImportPlan([writeSheets(env, channelSheet({ 交易金额: '' }))], { targetMonth: MONTH });
  assert.equal(Object.hasOwn(plan.sources[0], 'channelCorrectionCandidates'), false);
  const request = { planId: plan.planId, targetMonth: MONTH, excludedSheetIds: [] };
  const [{ sourceId }] = plan.sources;
  for (const [field, values] of Object.entries({
    subjectBySourceId: [{ [sourceId]: 'PPUK' }, ['PPUK'], 'PPUK', 1, true, new Map([[sourceId, 'PPUK']]), new Set(['PPUK']), new Array(2), new Date(0)],
    channelCorrections: [[{ sourceId, sourceRow: 3, fields: { 交易金额: '1' } }], { [sourceId]: { billdate: '2026-06-11' } }, '2026-06-11', 1, true,
      new Map([[sourceId, { billdate: '2026-06-11' }]]), new Set([1]), new Array(2), new Date(0)]
  })) {
    for (const value of values) {
      assert.throws(() => resolveImportPlan(plan, { ...request, [field]: value }), { code: 'vcc-import-plan-invalid' }, `${field} ${Object.prototype.toString.call(value)} ${JSON.stringify(value)}`);
    }
    for (const blank of [undefined, null, [], {}]) assert.equal(resolveImportPlan(plan, { ...request, [field]: blank }).length, 1);
  }
  assert.equal(resolveImportPlan(plan, request).length, 1);
});
