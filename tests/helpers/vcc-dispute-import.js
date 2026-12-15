'use strict';

// VCC 拒付明细 + 通道明细的导入环境：真实 XLSX → 预检计划 → 存档交接 → importFiles。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const { DatabaseSync } = require('node:sqlite');
const { ensureVccFinancialOpTablesSupport } = require('../../src/backend/vcc-financial-op-db/migrations');
const { createArchiveRepository } = require('../../src/backend/database/archive-repository');
const { SOURCE_TYPES: T, SUPPORTED_CURRENCIES, SYSTEM_OP_HEADERS, getSourceDefinition } = require('../../src/backend/vcc-financial-op/definitions');
const { inspectWorkbookImportPlan, resolveImportPlan } = require('../../src/backend/vcc-financial-op/workbook-import-plan');
const { buildMemberFiles, handoffMetadata } = require('../../src/backend/vcc-financial-op/import-handoff');
const { hashSourceFile } = require('../../src/backend/vcc-financial-op/source-lineage');
const { importFiles } = require('../../src/backend/vcc-financial-op/import-service');

const MONTH = '2026-06';

function createEnvironment({ dbPath = ':memory:' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcc-dispute-'));
  const db = new DatabaseSync(dbPath === ':memory:' ? dbPath : path.join(dir, dbPath));
  db.exec('PRAGMA foreign_keys = ON');
  db.exec("CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT, updated_at TEXT DEFAULT (datetime('now')))");
  ensureVccFinancialOpTablesSupport(db, { autoUpgradeEmptyV1: true });
  const archive = createArchiveRepository(db);
  archive.ensureSchema();
  return {
    db, dir, archive, month: MONTH, taskCount: 0,
    dbPath: dbPath === ':memory:' ? null : path.join(dir, dbPath),
    close() { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

function disputeRow(overrides = {}) {
  return {
    主对账ID: 'R-1', 公司主体: 'PPUK', BillDate: '2026-06-12', 结算币种: 'USD', 结算金额: '12', 渠道手续费: '-2',
    实际到账金额: '10', ...overrides
  };
}

function channelRow(overrides = {}) {
  return {
    渠道订单号: 'CH-1', 账单日期: '2026-06-10', 主对账id: 'R-1', 通道名称: 'TRIBE', 借贷方向: 'in', billdate: '2026-06-12',
    清算币种: 'GBP', 清算金额: '8', 结算币种: 'USD', 结算金额: '12', 实际到账金额: '10', ...overrides
  };
}

// sheets：[{ name, type, rows }]，rows 为 { 表头: 值 }；值可为 SheetJS 单元格对象。
function writeSheets(env, sheets, fileName) {
  const book = XLSX.utils.book_new();
  for (const sheet of sheets) {
    const headers = sheet.type === T.SYSTEM_OP ? SYSTEM_OP_HEADERS : getSourceDefinition(sheet.type).headers;
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
      headers, ...sheet.rows.map((row) => headers.map((header) => row[header] ?? ''))
    ]), sheet.name || sheet.type);
  }
  const filePath = path.join(env.dir, fileName || `input-${fs.readdirSync(env.dir).length}.xlsx`);
  XLSX.writeFile(book, filePath);
  return filePath;
}

// service 传入 createVccFinancialOpService 实例时，预检与导入都经真实 worker。
async function importPaths(env, filePaths, { month = env.month, noDisputeDeclared = false, service = null, ...options } = {}) {
  const taskRunId = `dispute-task-${env.taskCount += 1}`;
  const plan = service
    ? await service.inspectSelectedFiles(filePaths, null, null, month)
    : await inspectWorkbookImportPlan(filePaths, { targetMonth: month });
  const files = buildMemberFiles(resolveImportPlan(plan, {
    planId: plan.planId, targetMonth: month, excludedSheetIds: [], noDisputeDeclared
  }));
  const batch = env.archive.createBatch({
    moduleId: 'vcc-financial-op', moduleCode: 'VCCFINOP', moduleName: 'VCC',
    operationKey: taskRunId, taskKey: 'vccFinancialOp:import:apply', taskRunId, parentRunId: taskRunId,
    localDate: '2026-12-13', retentionUntil: '2027-02-11'
  }).batch;
  env.db.prepare('UPDATE archive_batches SET task_run_id = ?, task_key = ? WHERE id = ?')
    .run(taskRunId, 'vccFinancialOp:import:apply', batch.id);
  for (const [index, file] of files.entries()) {
    const artifact = env.archive.addArtifact(batch.id, {
      artifactKey: `input:${index}`, direction: 'input', role: 'input',
      sourceOperation: 'vccFinancialOp:import:apply', originalName: file.fileName, sourcePath: file.filePath,
      metadata: handoffMetadata(file, taskRunId)
    });
    env.archive.startArtifactAttempt(artifact.id);
    env.archive.completeArtifact(artifact.id, {
      sha256: file.sha256, sizeBytes: file.sizeBytes, relativePath: `blobs/${file.sha256}`,
      fingerprint: { sizeBytes: file.sizeBytes, mtimeMs: 1, ctimeMs: 1, ino: '1' }
    });
    file.archiveArtifactId = artifact.id;
  }
  const archiveHandoffFiles = { version: 2, taskRunId, files };
  const result = service
    ? await service.importSelectedFiles({ targetMonth: month, files, noDisputeDeclared }, null, {
      batchId: batch.id, batchNumber: batch.batchNumber, taskRunId, taskKey: 'vccFinancialOp:import:apply',
      moduleId: 'vcc-financial-op', parentRunId: taskRunId, operationKey: taskRunId
    }, archiveHandoffFiles)
    : await importFiles({
      db: env.db, targetMonth: month, batchId: taskRunId, files, noDisputeDeclared, archiveHandoffFiles,
      provenance: { appVersion: '3.2.29', buildSha: 'dispute-test' },
      ...options
    });
  return { ...result, byType: Object.fromEntries(result.records.map((record) => [record.sourceType, record])) };
}

function importSheets(env, sheets, options) {
  return importPaths(env, [writeSheets(env, sheets)], options);
}

// { sourceId, filePath, sha256, sizeBytes }：校验原表导出所需的存档原件。
function archiveSourcesFor(env, sourceType, month = env.month) {
  return env.db.prepare(`
    SELECT source.id, artifact.source_path, source.source_sha256, source.source_size_bytes
    FROM vcc_fin_op_import_sources AS source
    JOIN vcc_fin_op_import_records AS record ON record.id = source.import_record_id
    JOIN archive_artifacts AS artifact ON artifact.id = source.archive_artifact_id
    WHERE record.source_type = ? AND record.target_month = ?
  `).all(sourceType, month).map((row) => ({
    sourceId: Number(row.id), filePath: row.source_path, sha256: row.source_sha256, sizeBytes: Number(row.source_size_bytes)
  }));
}

// 除通道、拒付外其余四类原表，使一个账期可以运行。subjects 为系统财务OP 的主体；明细行归第一个主体。
function companionSheets({ month = MONTH, subjects, balances = {} }) {
  const [subject] = subjects;
  const day = `${month}-01`;
  const lastDay = `${month}-${String(new Date(Number(month.slice(0, 4)), Number(month.slice(5)), 0).getDate()).padStart(2, '0')}`;
  const detail = (overrides) => ({ BillDate: day, 公司主体: subject, 业务部门: 'VCC', 对手部门: 'OPS',
    出入方向: 'in', 我方币种: 'USD', ...overrides });
  return [
    { name: '充值', type: T.RECHARGE, rows: [detail({ 订单号: `R-${month}`, 业务子类型: '充值', 我方到账金额: '1' })] },
    { name: '费用', type: T.FEE_FX, rows: [detail({ 订单号: `F-${month}`, 业务子类型: '手续费', 我方到账金额: '2' })] },
    { name: 'Pending', type: T.PENDING, rows: [{ PendingBizId: `P-${month}`, 平账账期: month, 主体: subject, 对账类型: 'VCC_clearing_credit',
      金额: '5', 币种: 'USD', 流水_币种: 'USD', 流水_对账金额: '5', channel: 'TRIBE' }] },
    { name: '系统', type: T.SYSTEM_OP, rows: subjects.flatMap((name) => SUPPORTED_CURRENCIES.map((币种) => ({
      账单日期: lastDay, 主体: name, 业务部门: 'VCC', 币种, 财务余额: balances[name]?.[币种] ?? '0',
      财务主体余额: balances[name]?.[币种] ?? '0', 创建时间: `${lastDay} 00:00:00`
    }))) }
  ];
}

function zeroBalances(overrides = {}) {
  return Object.fromEntries(SUPPORTED_CURRENCIES.map((currency) => [currency, overrides[currency] ?? '0']));
}

// 直接写入某月归档余额（含归档 run），作为下月期初来源；firstMonth 缺省为该月。
function seedArchive(env, month, balancesBySubject, { firstMonth = month } = {}) {
  env.db.prepare('UPDATE vcc_fin_op_module_state SET first_month = ? WHERE singleton_id = 1').run(firstMonth);
  const runId = env.db.prepare(`
    INSERT INTO vcc_fin_op_runs (target_month, status, input_revisions_json) VALUES (?, 'archived', '{}')
  `).run(month).lastInsertRowid;
  for (const [subject, balances] of Object.entries(balancesBySubject)) {
    env.db.prepare(`
      INSERT INTO vcc_fin_op_archives (target_month, subject, balances_json, run_id) VALUES (?, ?, ?, ?)
    `).run(month, subject, JSON.stringify(zeroBalances(balances)), runId);
  }
}

// 把自动回填导入改造成 v3.2.17 人工补录后的库：记录改标为人工、去掉取值来源；
// manual 为补录前的原件路径（各字段原值与导入用的文件不同），存档与来源登记随之改指该原件。
async function rewriteAsManualCorrections(env, { manual, corrections = [] } = {}) {
  env.db.exec("UPDATE vcc_fin_op_channel_corrections SET origin = 'manual', value_source = NULL");
  if (!manual) return;
  const { sha256, sizeBytes } = await hashSourceFile(manual);
  const source = env.db.prepare(`
    SELECT source.id, source.archive_artifact_id, source.import_record_id
    FROM vcc_fin_op_import_sources AS source
    JOIN vcc_fin_op_import_records AS record ON record.id = source.import_record_id
    WHERE record.source_type = 'channel'
  `).get();
  env.db.prepare('UPDATE vcc_fin_op_import_sources SET source_sha256 = ?, source_size_bytes = ? WHERE id = ?')
    .run(sha256, sizeBytes, source.id);
  env.db.prepare(`UPDATE archive_blobs SET sha256 = ?, size_bytes = ?
    WHERE id = (SELECT blob_id FROM archive_artifacts WHERE id = ?)`).run(sha256, sizeBytes, source.archive_artifact_id);
  env.db.prepare(`
    UPDATE archive_artifacts SET source_path = ?, original_name = ?,
      metadata_json = json_set(metadata_json, '$.vccSourceSha256', ?, '$.vccSourceSizeBytes', ?) WHERE id = ?
  `).run(manual, path.basename(manual), sha256, sizeBytes, source.archive_artifact_id);
  env.db.prepare('UPDATE vcc_fin_op_import_sources SET source_file_name = ? WHERE id = ?').run(path.basename(manual), source.id);
  const insert = env.db.prepare(`
    INSERT INTO vcc_fin_op_channel_corrections (
      import_record_id, import_source_id, target_month, sheet_name, source_row, idempotency_key,
      field_name, original_value, corrected_value, created_app_version, created_build_sha, origin
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '3.2.17', 'legacy', 'manual')
  `);
  for (const item of corrections) {
    insert.run(source.import_record_id, source.id, env.month, item.sheetName, item.sourceRow, item.key,
      item.field, item.original, item.corrected);
  }
}

module.exports = {
  MONTH, T, archiveSourcesFor, channelRow, companionSheets, createEnvironment, disputeRow, importPaths, importSheets,
  rewriteAsManualCorrections, seedArchive, writeSheets, zeroBalances
};
