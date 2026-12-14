'use strict';

// v3.2.29 拒付明细校验原表/校验表、通道原表主体列、自动回填审计与原件引用。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { EXPORT_KINDS, inspectDatasetExport, writeDatasetWorkbook } = require('../../../src/main-process/vcc-financial-op-dataset-writer');
const { writeImportAuditWorkbook } = require('../../../src/main-process/vcc-financial-op-audit-writer');
const {
  activeReferenceCounts, reconcileVccImportArchiveLineage
} = require('../../../src/main-process/vcc-financial-op-archive-lineage');
const {
  readVccDatasetSourceSnapshotFromDb
} = require('../../../src/main-process/read-only-exports/vcc-financial-op/query');
const { EXPORT_ONLY_STRUCTURES } = require('../../../src/backend/vcc-financial-op/definitions');
const { inspectWorkbookImportPlan } = require('../../../src/backend/vcc-financial-op/workbook-import-plan');
const {
  MONTH, T, archiveSourcesFor, channelRow, createEnvironment, disputeRow, importSheets
} = require('../../helpers/vcc-dispute-import');

async function environment(t) {
  const env = createEnvironment();
  t.after(() => env.close());
  env.result = await importSheets(env, [
    { name: '拒付A', type: T.DISPUTE, rows: [disputeRow({ 卡组: 'VISA' }), disputeRow({ 主对账ID: 'R-2' }), disputeRow({ 主对账ID: 'R-4' })] },
    { name: '拒付B', type: T.DISPUTE, rows: [disputeRow({ 主对账ID: 'R-3', 公司主体: 'PPUS', 结算币种: 'CNH' })] },
    { name: '通道', type: T.CHANNEL, rows: [
      channelRow({ 结算币种: '', 实际到账金额: '', 结算金额: '' }),
      channelRow({ 渠道订单号: 'CH-2', 主对账id: 'R-4' }),
      channelRow({ 渠道订单号: 'CH-3', 主对账id: 'R-3', 结算币种: 'CNY', 实际到账金额: '3' }),
      channelRow({ 渠道订单号: 'CH-4', 主对账id: '', billdate: '' })
    ] }
  ]);
  assert.equal(env.result.status, 'success');
  env.export = async (sourceType, targetKind, overrides = {}) => {
    const outputPath = path.join(env.dir, `out-${sourceType}-${targetKind}.xlsx`);
    const result = await writeDatasetWorkbook({
      db: env.db, targetMonth: MONTH, sourceType, targetKind, outputPath,
      archiveSources: archiveSourcesFor(env, sourceType), ...overrides
    });
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(outputPath);
    const rows = [];
    book.worksheets[0].eachRow((row) => rows.push(row.values.slice(1)));
    return { result, name: book.worksheets[0].name, headers: rows[0],
      records: rows.slice(1).map((values) => Object.fromEntries(rows[0].map((header, index) => [header, values[index] ?? '']))) };
  };
  return env;
}

test('拒付明细校验原表为 37 列原值；校验表末尾给出是否匹配与渠道订单号', async (t) => {
  const env = await environment(t);
  const raw = await env.export(T.DISPUTE, EXPORT_KINDS.RAW);
  assert.deepEqual([raw.name, raw.headers.length, raw.result.dataCount], ['VCC拒付明细', 37, 4]);
  assert.deepEqual(raw.records.map((row) => [row.主对账ID, row.公司主体, row.结算币种, row.卡组]),
    [['R-1', 'PPUK', 'USD', 'VISA'], ['R-2', 'PPUK', 'USD', ''], ['R-4', 'PPUK', 'USD', ''], ['R-3', 'PPUS', 'CNH', '']]);
  const check = await env.export(T.DISPUTE, EXPORT_KINDS.CHECK);
  assert.equal(check.name, 'VCC拒付明细_校验表');
  assert.deepEqual(check.headers.slice(-2), ['是否匹配', '渠道订单号']);
  assert.deepEqual(check.records.map((row) => [row.主对账ID, row.是否匹配, row.渠道订单号]),
    [['R-1', '是', 'CH-1'], ['R-2', '否', ''], ['R-4', '是', 'CH-2'], ['R-3', '是', 'CH-3']]);
});

test('拒付明细校验表显示入库并用于回填的值：日期不显示序列号，金额不带浮点尾数，CNH 记为 CNY', async (t) => {
  const env = createEnvironment();
  t.after(() => env.close());
  await importSheets(env, [{ name: '拒付', type: T.DISPUTE, rows: [disputeRow({
    BillDate: { t: 'n', v: 46185, z: 'yyyy-mm-dd' }, 结算币种: 'CNH', 结算金额: '1,200.50', 实际到账金额: { t: 'n', v: 4.35 }
  })] }]);
  const outputPath = path.join(env.dir, 'out.xlsx');
  const read = async (targetKind) => {
    await writeDatasetWorkbook({ db: env.db, targetMonth: MONTH, sourceType: T.DISPUTE, targetKind, outputPath,
      archiveSources: archiveSourcesFor(env, T.DISPUTE) });
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(outputPath);
    const [headers, values] = [1, 2].map((index) => book.worksheets[0].getRow(index).values.slice(1));
    return Object.fromEntries(headers.map((header, index) => [header, String(values[index] ?? '')]));
  };
  const fields = ['主对账ID', '公司主体', 'BillDate', '结算币种', '结算金额', '实际到账金额'];
  const pick = (row) => fields.map((field) => row[field]);
  assert.deepEqual(pick(await read(EXPORT_KINDS.CHECK)), ['R-1', 'PPUK', '2026-06-12', 'CNY', '1200.5', '4.35']);
  assert.deepEqual(pick(await read(EXPORT_KINDS.RAW)), ['R-1', 'PPUK', '46185', 'CNH', '1,200.50', '4.35'], '校验原表仍是原值');
});

test('通道明细校验原表末尾带主体，回填后的值与校验表一致', async (t) => {
  const env = await environment(t);
  const raw = await env.export(T.CHANNEL, EXPORT_KINDS.RAW);
  assert.deepEqual([raw.headers.length, raw.headers.at(-1)], [39, '主体']);
  assert.deepEqual(raw.records.map((row) => [row.渠道订单号, row.主体, row.结算币种, row.实际到账金额, row.billdate]), [
    ['CH-1', 'PPUK', 'USD', '10', '2026-06-12'], ['CH-2', 'PPUK', 'USD', '10', '2026-06-12'],
    ['CH-3', 'PPUS', 'CNY', '3', '2026-06-12'], ['CH-4', 'PPHK', 'USD', '10', '2026-06-10']
  ]);
  const check = await env.export(T.CHANNEL, EXPORT_KINDS.CHECK);
  assert.deepEqual(check.records.map((row) => [row.渠道订单号, row.公司主体, row.统计币种, row.发生额]), [
    ['CH-1', 'PPUK', 'USD', '10'], ['CH-2', 'PPUK', 'USD', '10'], ['CH-3', 'PPUS', 'CNY', '3'], ['CH-4', 'PPHK', 'USD', '10']
  ]);
});

test('软件导出的通道校验原表、拒付校验表不能重新导入，提示不指向模板文件', async (t) => {
  const env = await environment(t);
  for (const [sourceType, targetKind] of [[T.CHANNEL, EXPORT_KINDS.RAW], [T.DISPUTE, EXPORT_KINDS.CHECK]]) {
    const exported = await env.export(sourceType, targetKind);
    assert.ok(EXPORT_ONLY_STRUCTURES.some((item) => item.sourceType === sourceType
      && JSON.stringify(item.headers) === JSON.stringify(exported.headers)), '禁止导入的结构与实际导出表头一致');
    const plan = await inspectWorkbookImportPlan([path.join(env.dir, `out-${sourceType}-${targetKind}.xlsx`)]);
    const [diagnostic] = plan.sources[0].diagnostics;
    assert.deepEqual([plan.sources[0].status, diagnostic.code], ['invalid', 'vcc-exported-structure']);
    assert.match(JSON.stringify(diagnostic), /不能重新导入，请使用源系统导出的原表/);
    assert.doesNotMatch(JSON.stringify(diagnostic), /模板文件/);
  }
});

test('存档原件被改动或缺失时拒付导出失败，不生成文件', async (t) => {
  const env = await environment(t);
  await assert.rejects(env.export(T.DISPUTE, EXPORT_KINDS.RAW, { archiveSources: [] }), { code: 'archive-lineage-unavailable' });
  env.db.exec("UPDATE vcc_fin_op_dispute_rows SET content_hash = 'x' WHERE main_recon_id = 'R-2'");
  await assert.rejects(env.export(T.DISPUTE, EXPORT_KINDS.CHECK), { code: 'archive-row-integrity-failure' });
  env.db.exec("UPDATE vcc_fin_op_import_sources SET archive_state = 'failed'");
  assert.equal(inspectDatasetExport(env.db, MONTH, T.DISPUTE, EXPORT_KINDS.RAW).code, 'archive-integrity-failure');
  assert.equal(fs.existsSync(path.join(env.dir, `out-${T.DISPUTE}-raw.xlsx`)), false);
});

test('导出明细把自动回填单列一类，写明原值、新值与取值来源', async (t) => {
  const env = await environment(t);
  const outputPath = path.join(env.dir, 'audit.xlsx');
  await writeImportAuditWorkbook({ db: env.db, recordId: env.result.byType.channel.recordId, outputPath });
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(outputPath);
  const rows = [];
  book.worksheets[0].eachRow((row, number) => { if (number > 1) rows.push(row.values.slice(1)); });
  assert.deepEqual(rows.map((row) => [row[0], row[3], row[4]]), [
    ['CH-1', '自动回填', '结算币种'], ['CH-1', '自动回填', '实际到账金额'], ['CH-1', '自动回填', '结算金额'],
    ['CH-4', '自动回填', 'billdate']
  ]);
  assert.match(rows[1][5], /原值 （空） → 新值 10；取值来源：/);
});

test('导出来源快照随拒付行与匹配关系变化；原件在拒付行存续期间保持引用', async (t) => {
  const env = await environment(t);
  const digest = () => readVccDatasetSourceSnapshotFromDb({
    db: env.db, targetMonth: MONTH, sourceType: T.DISPUTE, targetKind: EXPORT_KINDS.CHECK, archiveSources: archiveSourcesFor(env, T.DISPUTE)
  }).evidence.sourceDigest;
  const before = digest();
  assert.equal(digest(), before);
  const [{ sourceId }] = archiveSourcesFor(env, T.DISPUTE);
  assert.equal(activeReferenceCounts(env.db).get(sourceId), 4);
  const holds = () => env.archive.listArtifactHoldsByOwner('vcc-financial-op', 'vcc-import-source').map((hold) => Number(hold.ownerId));
  reconcileVccImportArchiveLineage({ db: env.db, archiveRepository: env.archive });
  assert.ok(holds().includes(sourceId));
  env.db.exec('DELETE FROM vcc_fin_op_channel_dispute_matches');
  assert.notEqual(digest(), before);
  env.db.exec('DELETE FROM vcc_fin_op_dispute_rows');
  reconcileVccImportArchiveLineage({ db: env.db, archiveRepository: env.archive });
  assert.equal(holds().includes(sourceId), false, '拒付行删除后释放原件');
});
