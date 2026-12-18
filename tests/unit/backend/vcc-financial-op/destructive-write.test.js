'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const {
  ensureVccFinancialOpTablesSupport
} = require('../../../../src/backend/vcc-financial-op-db/migrations');
const {
  VCC_STORAGE_CONTRACT_VERSION,
  createSlimEffectiveRowsTable,
  setVccStorageContractVersion
} = require('../../../../src/backend/vcc-financial-op-db/storage-contract');
const {
  VCC_MUTATION_OPERATIONS
} = require('../../../../src/backend/vcc-financial-op/mutation-policy');
const {
  previewUnarchiveSnapshot,
  previewDeleteTargetSnapshot,
  DELETE_TARGET_TYPES
} = require('../../../../src/backend/vcc-financial-op/read-snapshot');
const {
  executeDestructiveMutationWithSafeAudit
} = require('../../../../src/backend/vcc-financial-op/destructive-write');
const {
  LEGACY_FIXTURE_PATH,
  createCurrentRawEvidence
} = require('./_archive-evidence-fixture');

function createTempDb(t, { legacy = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcc-destructive-write-test-'));
  const dbPath = path.join(root, 'tool-data.sqlite');
  if (legacy) fs.copyFileSync(LEGACY_FIXTURE_PATH, dbPath);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  ensureVccFinancialOpTablesSupport(db);
  db.close();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return dbPath;
}

function replaceEffectiveRowsWithSlimSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
  `);
  createSlimEffectiveRowsTable(db, 'vcc_fin_op_effective_rows_v2_test');
  db.exec(`
    INSERT INTO vcc_fin_op_effective_rows_v2_test (
      id, source_type, idempotency_key, content_hash, hash_version,
      raw_contract_version, legacy_content_hash, target_month, subject,
      stat_currency, signed_amount, business_department, counterparty_department,
      business_sub_type, channel_name, mid, recon_type, pending_currency,
      pending_amount, flow_currency, flow_amount, currency_mismatch,
      import_record_id, import_source_id, sheet_name, source_row, first_imported_at
    )
    SELECT
      id, source_type, idempotency_key, content_hash, hash_version,
      raw_contract_version, legacy_content_hash, target_month, subject,
      stat_currency, signed_amount, business_department, counterparty_department,
      business_sub_type, channel_name, mid, recon_type, pending_currency,
      pending_amount, flow_currency, flow_amount, currency_mismatch,
      import_record_id, import_source_id, sheet_name, source_row, first_imported_at
    FROM vcc_fin_op_effective_rows;
    PRAGMA foreign_keys = OFF;
    DROP TABLE vcc_fin_op_effective_rows;
    ALTER TABLE vcc_fin_op_effective_rows_v2_test RENAME TO vcc_fin_op_effective_rows;
  `);
  setVccStorageContractVersion(db, VCC_STORAGE_CONTRACT_VERSION);
  ensureVccFinancialOpTablesSupport(db);
  db.exec('PRAGMA foreign_keys = ON');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

function seedCurrentArchived(dbPath) {
  const raw = createCurrentRawEvidence();
  const run = raw.runs[0];
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  db.prepare(`
    INSERT INTO vcc_fin_op_runs (
      id, target_month, status, input_revisions_json, result_revision,
      input_fingerprint, created_at, updated_at, archived_at
    ) VALUES (?, ?, 'archived', ?, ?, ?, ?, ?, ?)
  `).run(
    run.id,
    raw.targetMonth,
    JSON.stringify(run.inputRevisions),
    run.resultRevision,
    run.inputFingerprint,
    run.createdAt,
    run.updatedAt,
    run.archivedAt
  );
  const insertDataset = db.prepare(`
    INSERT INTO vcc_fin_op_datasets (
      target_month, dataset_type, data_status, archived_run_id,
      revision, generated_at, updated_at
    ) VALUES (?, ?, 'archived', ?, ?, ?, ?)
  `);
  for (const dataset of raw.datasets) {
    insertDataset.run(
      raw.targetMonth,
      dataset.datasetType,
      run.id,
      dataset.revision,
      dataset.generatedAt,
      dataset.updatedAt
    );
  }
  const insertRow = db.prepare(`
    INSERT INTO vcc_fin_op_run_rows (
      id, run_id, subject, row_kind, source_type,
      category_major, category_minor, currency, amount
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of raw.runRows) {
    insertRow.run(
      row.id, row.runId, row.subject, row.rowKind, row.sourceType,
      row.categoryMajor, row.categoryMinor, row.currency, row.amount
    );
  }
  const insertBalance = db.prepare(`
    INSERT INTO vcc_fin_op_run_balances (
      run_id, subject, currency, opening_balance, period_amount,
      calculated_balance, system_balance, difference
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const balance of raw.storedRunBalances) {
    insertBalance.run(
      balance.runId, balance.subject, balance.currency, balance.openingBalance,
      balance.periodAmount, balance.calculatedBalance, balance.systemBalance, balance.difference
    );
  }
  const insertAdjustment = db.prepare(`
    INSERT INTO vcc_fin_op_run_adjustments (
      id, run_id, row_key, subject, source_type, category_major, category_minor,
      currency, adjustment_amount, reason, sequence,
      created_at, created_app_version, created_build_sha
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const adjustment of raw.runAdjustments) {
    insertAdjustment.run(
      adjustment.id, adjustment.runId, adjustment.rowKey, adjustment.subject,
      adjustment.sourceType, adjustment.categoryMajor, adjustment.categoryMinor,
      adjustment.currency, adjustment.adjustmentAmount, adjustment.reason,
      adjustment.sequence, adjustment.createdAt,
      adjustment.createdAppVersion, adjustment.createdBuildSha
    );
  }
  const insertArchive = db.prepare(`
    INSERT INTO vcc_fin_op_archives (
      target_month, subject, balances_json, run_id, archived_at
    ) VALUES (?, ?, ?, ?, ?)
  `);
  for (const archive of raw.archives) {
    insertArchive.run(
      raw.targetMonth,
      archive.subject,
      JSON.stringify(archive.balances),
      archive.runId,
      archive.archivedAt
    );
  }
  db.close();
  return raw;
}

function preview(dbPath, targetMonth, taskGeneration = 0) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA query_only = ON; PRAGMA foreign_keys = ON; BEGIN DEFERRED');
  try {
    const result = previewUnarchiveSnapshot(db, { targetMonth, taskGeneration });
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

function execute(dbPath, targetMonth, snapshot, onProgress = null) {
  return executeDestructiveMutationWithSafeAudit({
    dbPath,
    action: VCC_MUTATION_OPERATIONS.UNARCHIVE_MONTH,
    payload: {
      targetMonth,
      expectedPreviewToken: snapshot.previewToken
    },
    taskGeneration: snapshot.taskGeneration,
    appVersion: '3.1.9',
    buildSha: 'c2-test',
    onProgress
  });
}

function executeDelete(dbPath, snapshot) {
  return executeDestructiveMutationWithSafeAudit({
    dbPath,
    action: VCC_MUTATION_OPERATIONS.DELETE_DATA_TARGET,
    payload: {
      targetMonth: snapshot.targetMonth,
      targetType: snapshot.targetType,
      expectedPreviewToken: snapshot.previewToken,
      reason: 'C2 删除测试'
    },
    taskGeneration: snapshot.taskGeneration,
    appVersion: '3.1.9',
    buildSha: 'c2-test'
  });
}

function seedCalculatedRunWithChildren(db, targetMonth) {
  const runId = Number(db.prepare(`
    INSERT INTO vcc_fin_op_runs (
      target_month, status, input_revisions_json, result_revision,
      input_fingerprint, created_at, updated_at
    ) VALUES (?, 'calculated', '{}', 1, ?, '2026-08-11 10:00:00', '2026-08-11 10:00:00')
  `).run(targetMonth, 'a'.repeat(64)).lastInsertRowid);
  db.prepare(`
    INSERT INTO vcc_fin_op_run_adjustments (
      run_id, row_key, subject, source_type, category_major, category_minor,
      currency, adjustment_amount, reason, sequence
    ) VALUES (?, ?, 'PPHK', 'recharge_refund', '充值', '', 'USD', '1', '测试', 1)
  `).run(runId, `v1:${'b'.repeat(64)}`);
  db.prepare(`
    INSERT INTO vcc_fin_op_run_rows (
      run_id, subject, row_kind, source_type, category_major, category_minor,
      currency, amount
    ) VALUES (?, 'PPHK', 'movement', 'recharge_refund', '充值', '', 'USD', '1')
  `).run(runId);
  db.prepare(`
    INSERT INTO vcc_fin_op_run_balances (
      run_id, subject, currency, opening_balance, period_amount,
      calculated_balance, system_balance, difference
    ) VALUES (?, 'PPHK', 'USD', '1', '1', '2', '2', '0')
  `).run(runId);
  db.prepare(`
    INSERT INTO vcc_fin_op_pending_summary_rows (
      run_id, subject, channel_name, currency_mismatch,
      flow_currency, pending_currency, recon_type, flow_amount, pending_amount
    ) VALUES (?, 'PPHK', 'CITI', 0, 'USD', 'USD', 'normal', '1', '1')
  `).run(runId);
  db.prepare(`
    INSERT INTO vcc_fin_op_pending_currency_totals (run_id, subject, currency, amount)
    VALUES (?, 'PPHK', 'USD', '1')
  `).run(runId);
  return runId;
}

function deletePreview(dbPath, targetMonth, targetType) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA query_only = ON; PRAGMA foreign_keys = ON; BEGIN DEFERRED');
  try {
    const result = previewDeleteTargetSnapshot(db, {
      targetMonth,
      targetType,
      taskGeneration: 0
    });
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

function seedSuccessfulImportRecord(db, targetMonth, sourceType) {
  const batchId = `batch-${targetMonth}-${sourceType}`;
  db.prepare(`
    INSERT INTO vcc_fin_op_import_batches (
      id, target_month, status, file_count, started_at, finished_at
    ) VALUES (?, ?, 'success', 1, '2026-08-11 08:00:00', '2026-08-11 08:05:00')
  `).run(batchId, targetMonth);
  return Number(db.prepare(`
    INSERT INTO vcc_fin_op_import_records (
      batch_id, target_month, source_type, source_files_json, status,
      raw_count, inserted_count, started_at, finished_at
    ) VALUES (?, ?, ?, '[]', 'success', 1, 1,
              '2026-08-11 08:00:00', '2026-08-11 08:05:00')
  `).run(batchId, targetMonth, sourceType).lastInsertRowid);
}

function seedLegacyUnresolvedAttempt(db, targetMonth) {
  const batchId = `legacy-unresolved-${targetMonth}`;
  db.prepare(`
    INSERT INTO vcc_fin_op_import_batches (
      id, target_month, status, file_count, started_at, finished_at
    ) VALUES (?, ?, 'failed', 1,
      '2026-08-11 08:00:00', '2026-08-11 08:01:00')
  `).run(batchId, targetMonth);
  db.prepare(`
    INSERT INTO vcc_fin_op_import_records (
      batch_id, target_month, source_type, source_files_json, status,
      resolution_status, started_at, finished_at
    ) VALUES (?, ?, 'recharge_refund', '[]', 'failed_validation', 'unresolved',
      '2026-08-11 08:00:00', '2026-08-11 08:01:00')
  `).run(batchId, targetMonth);
}

function seedDataset(db, targetMonth, sourceType, revision = 3) {
  db.prepare(`
    INSERT INTO vcc_fin_op_datasets (
      target_month, dataset_type, data_status, archived_run_id,
      revision, generated_at, updated_at
    ) VALUES (?, ?, 'unprocessed', NULL, ?, '2026-08-11 08:05:00', '2026-08-11 08:05:00')
  `).run(targetMonth, sourceType, revision);
}

function unarchiveState(dbPath, targetMonth) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const run = db.prepare(`
      SELECT id, status, result_revision, input_fingerprint, archived_at
      FROM vcc_fin_op_runs WHERE target_month = ?
    `).get(targetMonth);
    const datasets = db.prepare(`
      SELECT dataset_type, data_status, archived_run_id, revision
      FROM vcc_fin_op_datasets WHERE target_month = ? ORDER BY dataset_type
    `).all(targetMonth);
    const archiveCount = Number(db.prepare(`
      SELECT COUNT(*) AS count FROM vcc_fin_op_archives WHERE target_month = ?
    `).get(targetMonth).count);
    const pendingFactCount = Number(db.prepare(`
      SELECT COUNT(*) AS count FROM vcc_fin_op_effective_rows
      WHERE target_month = ? AND source_type = 'pending_archive_removal'
    `).get(targetMonth).count);
    const audit = db.prepare(`
      SELECT status, preview_token, evidence_json, app_version, build_sha
      FROM vcc_fin_op_operation_audit
      WHERE target_month = ? AND operation_type = 'unarchive'
      ORDER BY id DESC LIMIT 1
    `).get(targetMonth);
    return { run, datasets, archiveCount, pendingFactCount, audit };
  } finally {
    db.close();
  }
}

test('current v2 解归档忽略旧 unresolved 失败审计并按 N+7 提交', (t) => {
  const dbPath = createTempDb(t);
  const raw = seedCurrentArchived(dbPath);
  const setup = new DatabaseSync(dbPath);
  setup.exec('PRAGMA foreign_keys = ON');
  seedLegacyUnresolvedAttempt(setup, raw.targetMonth);
  setup.close();
  const snapshot = preview(dbPath, raw.targetMonth);
  assert.equal(snapshot.archiveContract, 'current-five-dataset');
  assert.equal(snapshot.canUnarchive, true);
  const phases = [];
  const result = execute(
    dbPath,
    raw.targetMonth,
    snapshot,
    (progress) => phases.push(progress.phase)
  );
  const state = unarchiveState(dbPath, raw.targetMonth);
  assert.deepEqual(phases, [
    'validating', 'preserving-audit', 'applying', 'verifying', 'committed'
  ]);
  assert.equal(result.status, 'unarchived');
  assert.equal(result.archiveContract, 'current-five-dataset');
  assert.equal(state.run.status, 'calculated');
  assert.equal(state.run.archived_at, null);
  assert.equal(state.run.result_revision, raw.runs[0].resultRevision);
  assert.equal(state.run.input_fingerprint, raw.runs[0].inputFingerprint);
  assert.equal(state.archiveCount, 0);
  assert.equal(state.datasets.length, 5);
  assert.ok(state.datasets.every((row) => (
    row.data_status === 'unprocessed' && row.archived_run_id === null
  )));
  assert.equal(state.audit.status, 'success');
  assert.equal(state.audit.preview_token, snapshot.previewToken);
  assert.equal(state.audit.app_version, '3.1.9');
  assert.equal(state.audit.build_sha, 'c2-test');
  assert.equal(JSON.parse(state.audit.evidence_json).expectedTotalChanges, 8);
});

test('真实 v3.1.7 fixture 由同一生产写入口按 N+6 解归档且不创建 Pending', (t) => {
  const dbPath = createTempDb(t, { legacy: true });
  const snapshot = preview(dbPath, '2026-06');
  assert.equal(snapshot.archiveContract, 'legacy-v3.1.7-four-dataset');
  assert.equal(snapshot.canUnarchive, true);
  const result = execute(dbPath, '2026-06', snapshot);
  const state = unarchiveState(dbPath, '2026-06');
  assert.equal(result.status, 'unarchived');
  assert.equal(result.archiveContract, 'legacy-v3.1.7-four-dataset');
  assert.equal(state.run.status, 'calculated');
  assert.equal(state.run.result_revision, 0);
  assert.equal(state.run.input_fingerprint, null);
  assert.equal(state.datasets.length, 4);
  assert.equal(state.datasets.some((row) => row.dataset_type === 'pending_archive_removal'), false);
  assert.equal(state.pendingFactCount, 0);
  assert.equal(state.archiveCount, 0);
  assert.equal(JSON.parse(state.audit.evidence_json).expectedTotalChanges, 7);
  assert.equal(JSON.parse(state.audit.evidence_json).minimumSafeAppVersion, '3.1.9');
});

test('result delete 显式删除五张 child 后按 1+R+ΣC 删除 runs', (t) => {
  const dbPath = createTempDb(t);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  const runId = seedCalculatedRunWithChildren(db, '2026-07');
  db.close();
  const snapshot = deletePreview(dbPath, '2026-07', DELETE_TARGET_TYPES.RESULT);
  assert.equal(snapshot.deletable, true);
  const result = executeDelete(dbPath, snapshot);
  assert.deepEqual(result.deletedRunIds, [runId]);
  const verify = new DatabaseSync(dbPath, { readOnly: true });
  for (const tableName of [
    'vcc_fin_op_run_adjustments',
    'vcc_fin_op_run_rows',
    'vcc_fin_op_run_balances',
    'vcc_fin_op_pending_summary_rows',
    'vcc_fin_op_pending_currency_totals',
    'vcc_fin_op_runs'
  ]) {
    assert.equal(verify.prepare(`SELECT COUNT(*) AS count FROM ${tableName}`).get().count, 0);
  }
  const audit = verify.prepare(`
    SELECT evidence_json FROM vcc_fin_op_operation_audit
    WHERE operation_type = 'delete_unarchived_result' AND status = 'success'
  `).get();
  assert.equal(JSON.parse(audit.evidence_json).expectedTotalChanges, 7);
  assert.deepEqual(JSON.parse(audit.evidence_json).symbols, {
    R: 1, C_adj: 1, C_row: 1, C_bal: 1, C_ps: 1, C_pc: 1, O: 0
  });
  verify.close();
});

function seedFirstMonthOpening(dbPath, { otherMonthRun = null } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  seedCalculatedRunWithChildren(db, '2026-07');
  if (otherMonthRun) seedCalculatedRunWithChildren(db, otherMonthRun);
  db.prepare(`
    UPDATE vcc_fin_op_module_state
    SET first_month = '2026-07', updated_at = '2026-08-11 09:00:00'
    WHERE singleton_id = 1
  `).run();
  db.prepare(`
    INSERT INTO vcc_fin_op_opening_balances (
      target_month, subject, balances_json, content_hash,
      initialization_note, initialized_at
    ) VALUES ('2026-07', 'PPHK', '{}', 'opening-hash', '人工核对', '2026-08-11 09:00:00')
  `).run();
  seedLegacyUnresolvedAttempt(db, '2026-07');
  const moduleBefore = db.prepare('SELECT * FROM vcc_fin_op_module_state').get();
  db.close();
  return moduleBefore;
}

function openingDeleteAudit(dbPath) {
  const verify = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      openingCount: verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_opening_balances').get().count,
      moduleState: verify.prepare('SELECT * FROM vcc_fin_op_module_state').get(),
      evidence: JSON.parse(verify.prepare(`
        SELECT evidence_json FROM vcc_fin_op_operation_audit
        WHERE operation_type = 'delete_opening_initialization' AND status = 'success'
      `).get().evidence_json)
    };
  } finally { verify.close(); }
}

test('opening delete：全模块无归档、其他月份无结果时首月一并清空，五 child 显式预算 +1 步', (t) => {
  const dbPath = createTempDb(t);
  const moduleBefore = seedFirstMonthOpening(dbPath);
  const snapshot = deletePreview(dbPath, '2026-07', DELETE_TARGET_TYPES.OPENING);
  assert.deepEqual([snapshot.deletable, snapshot.resetsFirstMonth, snapshot.firstMonth], [true, true, '2026-07']);
  const result = executeDelete(dbPath, snapshot);
  assert.deepEqual([result.deletedOpeningCount, result.deletedRunCount, result.firstMonth, result.firstMonthReset], [1, 1, null, true]);
  const state = openingDeleteAudit(dbPath);
  assert.equal(state.openingCount, 0);
  assert.equal(state.moduleState.first_month, null);
  assert.notEqual(state.moduleState.updated_at, moduleBefore.updated_at);
  assert.deepEqual({ ...state.moduleState, first_month: moduleBefore.first_month, updated_at: moduleBefore.updated_at }, { ...moduleBefore },
    '只改首月与更新时间');
  assert.equal(state.evidence.expectedTotalChanges, 9);
  assert.deepEqual(state.evidence.firstMonthReset, { from: '2026-07' });
});

test('opening delete：其他月份仍有结果时首月保持只读', (t) => {
  const dbPath = createTempDb(t);
  const moduleBefore = seedFirstMonthOpening(dbPath, { otherMonthRun: '2026-08' });
  const snapshot = deletePreview(dbPath, '2026-07', DELETE_TARGET_TYPES.OPENING);
  assert.deepEqual([snapshot.deletable, snapshot.resetsFirstMonth], [true, false]);
  const result = executeDelete(dbPath, snapshot);
  assert.deepEqual([result.deletedOpeningCount, result.deletedRunCount, result.firstMonth, result.firstMonthReset], [1, 1, '2026-07', false]);
  const state = openingDeleteAudit(dbPath);
  assert.equal(state.openingCount, 0);
  assert.deepEqual(state.moduleState, moduleBefore);
  assert.equal(state.evidence.expectedTotalChanges, 8);
  assert.equal(Object.hasOwn(state.evidence, 'firstMonthReset'), false);
});

test('opening delete：预览后别的月份多出结果，执行按状态变化拒绝，首月与期初都不动', (t) => {
  const dbPath = createTempDb(t);
  const moduleBefore = seedFirstMonthOpening(dbPath);
  const snapshot = deletePreview(dbPath, '2026-07', DELETE_TARGET_TYPES.OPENING);
  assert.equal(snapshot.resetsFirstMonth, true);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  seedCalculatedRunWithChildren(db, '2026-08');
  db.close();
  assert.throws(() => executeDelete(dbPath, snapshot), { code: 'state-changed' });
  const verify = new DatabaseSync(dbPath, { readOnly: true });
  assert.deepEqual(verify.prepare('SELECT * FROM vcc_fin_op_module_state').get(), moduleBefore);
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_opening_balances').get().count, 1);
  verify.close();
});

test('opening delete 对多期初月与 first-month 冲突均在首写前阻断且零 rollback audit', (t) => {
  const scenarios = [{
    reason: 'multiple-opening-months',
    openingMonths: ['2026-07', '2026-08']
  }, {
    reason: 'first-month-opening-conflict',
    openingMonths: ['2026-08']
  }];
  for (const scenario of scenarios) {
    const dbPath = createTempDb(t);
    const db = new DatabaseSync(dbPath);
    db.prepare(`
      UPDATE vcc_fin_op_module_state SET first_month = '2026-07'
      WHERE singleton_id = 1
    `).run();
    const insertOpening = db.prepare(`
      INSERT INTO vcc_fin_op_opening_balances (
        target_month, subject, balances_json, content_hash,
        initialization_note, initialized_at
      ) VALUES (?, 'PPHK', '{}', ?, '人工核对', '2026-08-11 09:00:00')
    `);
    for (const month of scenario.openingMonths) insertOpening.run(month, `hash-${month}`);
    const before = {
      openings: Number(db.prepare(`
        SELECT COUNT(*) AS count FROM vcc_fin_op_opening_balances
      `).get().count),
      audits: Number(db.prepare(`
        SELECT COUNT(*) AS count FROM vcc_fin_op_operation_audit
      `).get().count)
    };
    db.close();

    const snapshot = deletePreview(dbPath, '2026-07', DELETE_TARGET_TYPES.OPENING);
    assert.equal(snapshot.deletable, false);
    assert.equal(snapshot.code, 'vcc-first-month-migration-blocked');
    assert.match(snapshot.message, new RegExp(scenario.reason === 'multiple-opening-months'
      ? '多个首月期初初始化月份'
      : '首月状态.*冲突'));
    assert.throws(() => executeDelete(dbPath, snapshot), {
      code: 'vcc-first-month-migration-blocked'
    });

    const verify = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(verify.prepare(`
      SELECT COUNT(*) AS count FROM vcc_fin_op_opening_balances
    `).get().count, before.openings);
    assert.equal(verify.prepare(`
      SELECT COUNT(*) AS count FROM vcc_fin_op_operation_audit
    `).get().count, before.audits);
    verify.close();
  }
});

test('detail source delete 在清 FK 前物化 Q 行并按 2+R+ΣC+2Q+E+D+M 删除 orphan facts', (t) => {
  const dbPath = createTempDb(t);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  seedCalculatedRunWithChildren(db, '2026-07');
  const recordId = seedSuccessfulImportRecord(db, '2026-07', 'recharge_refund');
  const effectiveId = Number(db.prepare(`
    INSERT INTO vcc_fin_op_effective_rows (
      source_type, idempotency_key_raw, idempotency_key, content_hash,
      raw_contract_version, target_month, subject, stat_currency, signed_amount,
      source_file, sheet_name, source_row, raw_json, import_record_id, first_imported_at
    ) VALUES ('recharge_refund', 'raw-key', 'key', 'hash', 1,
              '2026-07', 'PPHK', 'USD', '10', 'detail.xlsx', 'Sheet1', 2,
              '["raw"]', ?, '2026-08-11 08:05:00')
  `).run(recordId).lastInsertRowid);
  const auditRowId = Number(db.prepare(`
    INSERT INTO vcc_fin_op_import_rows (
      import_record_id, source_type, target_month, idempotency_key_raw,
      idempotency_key, content_hash, raw_contract_version, subject,
      stat_currency, signed_amount, source_file, sheet_name, source_row,
      raw_json, disposition, existing_effective_id
    ) VALUES (?, 'recharge_refund', '2026-07', 'raw-key', 'key', 'hash', 1,
              'PPHK', 'USD', '10', 'detail-copy.xlsx', 'Sheet1', 3,
              '["copy"]', 'idempotent_skip', ?)
  `).run(recordId, effectiveId).lastInsertRowid);
  const nonTargetRecordId = seedSuccessfulImportRecord(db, '2026-08', 'recharge_refund');
  const nonTargetEffectiveId = Number(db.prepare(`
    INSERT INTO vcc_fin_op_effective_rows (
      source_type, idempotency_key_raw, idempotency_key, content_hash,
      raw_contract_version, target_month, subject, stat_currency, signed_amount,
      source_file, sheet_name, source_row, raw_json, import_record_id, first_imported_at
    ) VALUES ('recharge_refund', 'other-raw-key', 'other-key', 'other-hash', 1,
              '2026-08', 'PPHK', 'USD', '20', 'other-detail.xlsx', 'Sheet1', 4,
              '["other"]', ?, '2026-08-11 08:06:00')
  `).run(nonTargetRecordId).lastInsertRowid);
  db.close();

  const snapshot = deletePreview(dbPath, '2026-07', 'recharge_refund');
  assert.equal(snapshot.deletable, true);
  assert.equal(snapshot.datasetRevision, null, 'D=0 orphan fact 不伪造 dataset');
  const result = executeDelete(dbPath, snapshot);
  assert.equal(result.deletedDataCount, 1);
  assert.equal(result.invalidatedRunCount, 1);
  assert.equal(result.deletedImportRecordCount, 1);

  const verify = new DatabaseSync(dbPath, { readOnly: true });
  const auditRow = verify.prepare(`
    SELECT existing_effective_id, existing_raw_json_snapshot,
           existing_raw_contract_version_snapshot, existing_subject_snapshot,
           existing_source_file_snapshot, existing_sheet_name_snapshot,
           existing_source_row_snapshot, existing_import_record_id_snapshot,
           existing_imported_at_snapshot
    FROM vcc_fin_op_import_rows WHERE id = ?
  `).get(auditRowId);
  assert.deepEqual({ ...auditRow }, {
    existing_effective_id: null,
    existing_raw_json_snapshot: '["raw"]',
    existing_raw_contract_version_snapshot: 1,
    existing_subject_snapshot: 'PPHK',
    existing_source_file_snapshot: 'detail.xlsx',
    existing_sheet_name_snapshot: 'Sheet1',
    existing_source_row_snapshot: 2,
    existing_import_record_id_snapshot: recordId,
    existing_imported_at_snapshot: '2026-08-11 08:05:00'
  });
  assert.equal(verify.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_effective_rows
    WHERE target_month = '2026-07' AND source_type = 'recharge_refund'
  `).get().count, 0);
  assert.equal(verify.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_effective_rows WHERE id = ?
  `).get(nonTargetEffectiveId).count, 1, '大表固定 scope 不得误删非目标月事实');
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_datasets').get().count, 0);
  const deletion = verify.prepare('SELECT * FROM vcc_fin_op_dataset_deletions').get();
  assert.equal(deletion.dataset_revision, null);
  assert.equal(deletion.deleted_data_count, 1);
  assert.equal(deletion.invalidated_run_count, 1);
  const audit = verify.prepare(`
    SELECT evidence_json FROM vcc_fin_op_operation_audit
    WHERE operation_type = 'delete-source-dataset' AND status = 'success'
  `).get();
  assert.equal(JSON.parse(audit.evidence_json).orphanDataset, true);
  assert.equal(JSON.parse(audit.evidence_json).expectedTotalChanges, 12);
  verify.close();
});

test('storage contract v2 slim effective 删除同步清 fallback 与异常引用且不依赖 legacy raw', (t) => {
  const dbPath = createTempDb(t);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  seedCalculatedRunWithChildren(db, '2026-07');
  const recordId = seedSuccessfulImportRecord(db, '2026-07', 'recharge_refund');
  seedDataset(db, '2026-07', 'recharge_refund', 8);
  const sourceId = Number(db.prepare(`
    INSERT INTO vcc_fin_op_import_sources (
      import_record_id, source_ordinal, source_file_name,
      source_sha256, source_size_bytes, archive_state
    ) VALUES (?, 1, 'slim.xlsx', ?, 128, 'pending')
  `).run(recordId, 'a'.repeat(64)).lastInsertRowid);
  const effectiveId = Number(db.prepare(`
    INSERT INTO vcc_fin_op_effective_rows (
      source_type, idempotency_key_raw, idempotency_key, content_hash,
      raw_contract_version, target_month, subject, stat_currency, signed_amount,
      source_file, sheet_name, source_row, raw_json,
      import_record_id, import_source_id, first_imported_at
    ) VALUES ('recharge_refund', 'slim-key', 'slim-key', ?, 1,
              '2026-07', 'PPHK', 'USD', '10', 'slim.xlsx', 'Sheet1', 2,
              '["slim-key"]', ?, ?, '2026-08-17 08:05:00')
  `).run('b'.repeat(64), recordId, sourceId).lastInsertRowid);
  db.prepare(`
    INSERT INTO vcc_fin_op_effective_raw_fallback (
      effective_row_id, import_source_id, raw_contract_version, raw_json
    ) VALUES (?, ?, 1, '["slim-key"]')
  `).run(effectiveId, sourceId);
  db.prepare(`
    INSERT INTO vcc_fin_op_import_anomalies (
      import_record_id, import_source_id, effective_row_id,
      source_type, target_month, idempotency_key,
      source_file_name, sheet_name, source_row, category,
      abnormal_fields_json, description, diff_fields_json
    ) VALUES (?, ?, ?, 'recharge_refund', '2026-07', 'slim-key',
              'slim.xlsx', 'Sheet1', 2, 'idempotent_conflict',
              '["业务内容"]', '冲突证据', '["业务内容"]')
  `).run(recordId, sourceId, effectiveId);
  replaceEffectiveRowsWithSlimSchema(db);
  db.close();

  const snapshot = deletePreview(dbPath, '2026-07', 'recharge_refund');
  assert.equal(snapshot.deletable, true);
  const result = executeDelete(dbPath, snapshot);
  assert.equal(result.deletedDataCount, 1);
  assert.equal(result.deletedImportRecordCount, 1);

  const verify = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(verify.prepare(`
    SELECT COUNT(*) AS n FROM vcc_fin_op_effective_rows
    WHERE target_month = '2026-07' AND source_type = 'recharge_refund'
  `).get().n, 0);
  assert.equal(verify.prepare(`
    SELECT COUNT(*) AS n FROM vcc_fin_op_effective_raw_fallback
  `).get().n, 0);
  assert.equal(verify.prepare(`
    SELECT effective_row_id FROM vcc_fin_op_import_anomalies
    WHERE import_record_id = ?
  `).get(recordId).effective_row_id, null);
  assert.equal(verify.prepare(`
    SELECT dataset_deletion_id IS NOT NULL AS deleted
    FROM vcc_fin_op_import_records WHERE id = ?
  `).get(recordId).deleted, 1);
  verify.close();
});

test('system source delete 先补 B 再物化/清除 A，按固定公式保留唯一 accepted audit', (t) => {
  const dbPath = createTempDb(t);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  seedCalculatedRunWithChildren(db, '2026-07');
  const recordId = seedSuccessfulImportRecord(db, '2026-07', 'system_op');
  seedDataset(db, '2026-07', 'system_op', 4);
  db.prepare(`
    INSERT INTO vcc_fin_op_system_snapshots (
      target_month, subject, balances_json, content_hash,
      source_file, sheet_name, source_row, raw_json,
      import_record_id, imported_at
    ) VALUES ('2026-07', 'PPHK', '{"USD":"10"}', 'system-hash',
              'system.xlsx', 'Validate', 2, '{"raw":1}', ?, '2026-08-11 08:05:00')
  `).run(recordId);
  db.close();

  const snapshot = deletePreview(dbPath, '2026-07', 'system_op');
  assert.equal(snapshot.deletable, true);
  const result = executeDelete(dbPath, snapshot);
  assert.equal(result.deletedDataCount, 1);
  assert.equal(result.invalidatedRunCount, 1);
  assert.equal(result.deletedImportRecordCount, 1);

  const verify = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_system_snapshots').get().count, 0);
  const attempt = verify.prepare(`
    SELECT disposition, existing_snapshot_id, comparison_attempt_id,
           existing_balances_json_snapshot, existing_raw_json_snapshot,
           existing_source_file_snapshot, existing_sheet_name_snapshot,
           existing_source_row_snapshot, existing_import_record_id_snapshot,
           existing_imported_at_snapshot, message
    FROM vcc_fin_op_system_snapshot_attempts
  `).get();
  assert.deepEqual({ ...attempt }, {
    disposition: 'accepted',
    existing_snapshot_id: null,
    comparison_attempt_id: null,
    existing_balances_json_snapshot: '{"USD":"10"}',
    existing_raw_json_snapshot: '{"raw":1}',
    existing_source_file_snapshot: 'system.xlsx',
    existing_sheet_name_snapshot: 'Validate',
    existing_source_row_snapshot: 2,
    existing_import_record_id_snapshot: recordId,
    existing_imported_at_snapshot: '2026-08-11 08:05:00',
    message: '历史快照删除前补录首次成功导入审计'
  });
  const audit = verify.prepare(`
    SELECT evidence_json FROM vcc_fin_op_operation_audit
    WHERE operation_type = 'delete-source-dataset' AND status = 'success'
  `).get();
  assert.deepEqual(JSON.parse(audit.evidence_json).symbols, {
    R: 1, C_adj: 1, C_row: 1, C_bal: 1, C_ps: 1, C_pc: 1,
    B: 1, A: 1, S: 1, D: 1, M: 1
  });
  assert.equal(JSON.parse(audit.evidence_json).expectedTotalChanges, 14);
  verify.close();
});

test('source delete 在 M=0 时整事务回滚并只写一条受保护 failure audit', (t) => {
  const dbPath = createTempDb(t);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  const recordId = seedSuccessfulImportRecord(db, '2026-07', 'recharge_refund');
  db.prepare(`
    UPDATE vcc_fin_op_import_records
    SET status = 'failed_validation', inserted_count = 0
    WHERE id = ?
  `).run(recordId);
  db.prepare(`
    INSERT INTO vcc_fin_op_effective_rows (
      source_type, idempotency_key_raw, idempotency_key, content_hash,
      target_month, subject, stat_currency, signed_amount,
      source_file, sheet_name, source_row, raw_json, import_record_id
    ) VALUES ('recharge_refund', 'raw-key', 'key', 'hash',
              '2026-07', 'PPHK', 'USD', '10', 'detail.xlsx', 'Sheet1', 2, '[]', ?)
  `).run(recordId);
  seedDataset(db, '2026-07', 'recharge_refund');
  db.close();
  const snapshot = deletePreview(dbPath, '2026-07', 'recharge_refund');
  assert.throws(() => executeDelete(dbPath, snapshot), { code: 'delete-invariant-failed' });
  const verify = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_effective_rows').get().count, 1);
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_datasets').get().count, 1);
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_dataset_deletions').get().count, 0);
  assert.equal(verify.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_operation_audit
    WHERE status = 'rolled_back' AND operation_type = 'delete-source-dataset'
  `).get().count, 1);
  verify.close();
});

test('preview 后真实 run evidence 改变返回 state-changed，业务不删且 failure audit 可追溯', (t) => {
  const dbPath = createTempDb(t);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  const runId = seedCalculatedRunWithChildren(db, '2026-07');
  db.close();
  const snapshot = deletePreview(dbPath, '2026-07', DELETE_TARGET_TYPES.RESULT);
  const mutate = new DatabaseSync(dbPath);
  mutate.prepare(`UPDATE vcc_fin_op_runs SET updated_at = '2026-08-11 11:00:00' WHERE id = ?`).run(runId);
  mutate.close();
  assert.throws(() => executeDelete(dbPath, snapshot), { code: 'state-changed' });
  const verify = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_runs').get().count, 1);
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_run_rows').get().count, 1);
  assert.equal(verify.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_operation_audit
    WHERE status = 'success'
  `).get().count, 0);
  assert.equal(verify.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_operation_audit
    WHERE status = 'rolled_back' AND operation_type = 'delete_unarchived_result'
  `).get().count, 1);
  verify.close();
});

test('单一中途 fault 回滚已删五 child 与事务内 success audit', (t) => {
  const dbPath = createTempDb(t);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  const runId = seedCalculatedRunWithChildren(db, '2026-07');
  db.close();
  const snapshot = deletePreview(dbPath, '2026-07', DELETE_TARGET_TYPES.RESULT);
  assert.throws(() => executeDestructiveMutationWithSafeAudit({
    dbPath,
    action: VCC_MUTATION_OPERATIONS.DELETE_DATA_TARGET,
    payload: {
      targetMonth: snapshot.targetMonth,
      targetType: snapshot.targetType,
      expectedPreviewToken: snapshot.previewToken,
      reason: '中途故障回滚测试'
    },
    taskGeneration: snapshot.taskGeneration,
    appVersion: '3.1.9',
    buildSha: 'c2-test',
    hooks: {
      business: {
        beforeStep({ plannedStep }) {
          if (plannedStep.stepId !== 'delete.runs') return;
          const error = new Error('injected-mid-step-delete-fault');
          error.code = 'injected-delete-fault';
          throw error;
        }
      }
    }
  }), { code: 'injected-delete-fault' });

  const verify = new DatabaseSync(dbPath, { readOnly: true });
  for (const tableName of [
    'vcc_fin_op_run_adjustments',
    'vcc_fin_op_run_rows',
    'vcc_fin_op_run_balances',
    'vcc_fin_op_pending_summary_rows',
    'vcc_fin_op_pending_currency_totals',
    'vcc_fin_op_runs'
  ]) {
    assert.equal(
      verify.prepare(`SELECT COUNT(*) AS count FROM ${tableName} WHERE ${
        tableName === 'vcc_fin_op_runs' ? 'id' : 'run_id'
      } = ?`).get(runId).count,
      1,
      `${tableName} 必须随事务完整回滚`
    );
  }
  assert.equal(verify.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_operation_audit
    WHERE operation_type = 'delete_unarchived_result' AND status = 'success'
  `).get().count, 0);
  assert.equal(verify.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_operation_audit
    WHERE operation_type = 'delete_unarchived_result' AND status = 'rolled_back'
  `).get().count, 1);
  verify.close();
});

test('未知 VCC trigger 在首写前阻断 delete 且数据库零 failure audit', (t) => {
  const dbPath = createTempDb(t);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  seedCalculatedRunWithChildren(db, '2026-07');
  db.close();
  const snapshot = deletePreview(dbPath, '2026-07', DELETE_TARGET_TYPES.RESULT);
  const mutate = new DatabaseSync(dbPath);
  mutate.exec(`
    CREATE TRIGGER unsafe_c2_trigger
    AFTER DELETE ON vcc_fin_op_runs
    BEGIN
      UPDATE vcc_fin_op_module_state SET updated_at = updated_at WHERE singleton_id = 1;
    END
  `);
  mutate.close();
  assert.throws(() => executeDelete(dbPath, snapshot), { code: 'vcc-trigger-policy-violation' });
  const verify = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_runs').get().count, 1);
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM vcc_fin_op_operation_audit').get().count, 0);
  verify.close();
});

test('级联解归档：须明确确认；目标月恢复待确认，后续月份结果连同调整删除并写入审计，原表数据不动', (t) => {
  const dbPath = createTempDb(t);
  const raw = seedCurrentArchived(dbPath);
  assert.equal(raw.targetMonth, '2026-07');
  const setup = new DatabaseSync(dbPath);
  setup.exec('PRAGMA foreign_keys = ON');
  const calculatedLater = seedCalculatedRunWithChildren(setup, '2026-08');
  seedDataset(setup, '2026-08', 'recharge_refund');
  const archivedLater = seedCalculatedRunWithChildren(setup, '2026-09');
  setup.prepare(`
    UPDATE vcc_fin_op_runs SET status = 'archived', archived_at = '2026-10-01 09:00:00' WHERE id = ?
  `).run(archivedLater);
  setup.prepare(`
    INSERT INTO vcc_fin_op_archives (target_month, subject, balances_json, run_id, archived_at)
    VALUES ('2026-09', 'PPHK', '{}', ?, '2026-10-01 09:00:00')
  `).run(archivedLater);
  setup.prepare(`
    INSERT INTO vcc_fin_op_datasets (
      target_month, dataset_type, data_status, archived_run_id, revision, generated_at, updated_at
    ) VALUES ('2026-09', 'recharge_refund', 'archived', ?, 1, '2026-09-30 00:00:00', '2026-09-30 00:00:00')
  `).run(archivedLater);
  const effectiveBefore = setup.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_effective_rows').get().n;
  setup.close();

  const snapshot = preview(dbPath, '2026-07');
  assert.equal(snapshot.canUnarchive, true);
  assert.equal(snapshot.code, '');
  assert.deepEqual(snapshot.dependentMonths, ['2026-08', '2026-09']);
  assert.deepEqual(snapshot.cascade.months, ['2026-08', '2026-09']);
  assert.deepEqual(snapshot.cascade.runs.map((run) => [run.targetMonth, run.status, run.adjustmentCount]), [
    ['2026-08', 'calculated', 1],
    ['2026-09', 'archived', 1]
  ]);
  assert.equal(snapshot.cascade.adjustmentCount, 2);

  assert.throws(
    () => execute(dbPath, '2026-07', snapshot),
    (error) => error.code === 'unarchive-cascade-confirmation-required'
      && error.dependentMonths.join(',') === '2026-08,2026-09'
  );
  assert.equal(unarchiveState(dbPath, '2026-07').run.status, 'archived', '未确认时不改任何状态');

  const result = executeDestructiveMutationWithSafeAudit({
    dbPath,
    action: VCC_MUTATION_OPERATIONS.UNARCHIVE_MONTH,
    payload: {
      targetMonth: '2026-07',
      expectedPreviewToken: snapshot.previewToken,
      confirmCascade: true
    },
    taskGeneration: snapshot.taskGeneration,
    appVersion: '3.2.17',
    buildSha: 'cascade-test'
  });
  assert.equal(result.status, 'unarchived');
  assert.equal(result.cascade, true);
  assert.deepEqual(result.laterMonths, ['2026-08', '2026-09']);
  assert.equal(result.deletedRunCount, 2);
  assert.equal(result.deletedAdjustmentCount, 2);

  // createTempDb 先注册了删目录的 after；Windows 上须在测试内关库后才能删除。
  const verify = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const target = verify.prepare(`
      SELECT status, archived_at, adjustment_cycle FROM vcc_fin_op_runs WHERE target_month = '2026-07'
    `).get();
    assert.deepEqual({ ...target }, { status: 'calculated', archived_at: null, adjustment_cycle: 1 });
    assert.equal(verify.prepare(`SELECT COUNT(*) AS n FROM vcc_fin_op_runs WHERE target_month > '2026-07'`).get().n, 0);
    assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_archives').get().n, 0);
    for (const tableName of [
      'vcc_fin_op_run_adjustments',
      'vcc_fin_op_run_rows',
      'vcc_fin_op_run_balances',
      'vcc_fin_op_pending_summary_rows',
      'vcc_fin_op_pending_currency_totals'
    ]) {
      assert.equal(verify.prepare(`
        SELECT COUNT(*) AS n FROM ${tableName} WHERE run_id IN (?, ?)
      `).get(calculatedLater, archivedLater).n, 0, tableName);
    }
    assert.deepEqual(verify.prepare(`
      SELECT target_month, data_status, archived_run_id FROM vcc_fin_op_datasets
      WHERE target_month > '2026-07' ORDER BY target_month
    `).all().map((row) => ({ ...row })), [
      { target_month: '2026-08', data_status: 'unprocessed', archived_run_id: null },
      { target_month: '2026-09', data_status: 'unprocessed', archived_run_id: null }
    ]);
    assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM vcc_fin_op_effective_rows').get().n, effectiveBefore);
    const audit = verify.prepare(`
      SELECT status, run_id, evidence_json FROM vcc_fin_op_operation_audit
      WHERE operation_type = 'unarchive_cascade' AND status = 'success'
    `).get();
    const evidence = JSON.parse(audit.evidence_json);
    assert.equal(Number(audit.run_id), raw.runs[0].id);
    assert.deepEqual(evidence.laterMonths, ['2026-08', '2026-09']);
    assert.deepEqual(evidence.deletedRuns.map((run) => [run.targetMonth, run.status]), [
      ['2026-08', 'calculated'],
      ['2026-09', 'archived']
    ]);
    assert.deepEqual(evidence.deletedAdjustments.map((row) => [
      row.targetMonth, row.currency, row.adjustmentAmount, row.reason
    ]), [
      ['2026-08', 'USD', '1', '测试'],
      ['2026-09', 'USD', '1', '测试']
    ]);
    assert.deepEqual(evidence.deletedArchives.map((row) => [row.targetMonth, row.subject, row.balancesJson]), [
      ['2026-09', 'PPHK', '{}']
    ], '被删的已归档余额快照写入审计');
    assert.equal(evidence.minimumSafeAppVersion, '3.2.17');
    assert.equal(evidence.expectedTotalChanges, 8 + 1 + 2 + 2 + 2 + 2 + 2 + 2 + 1);
  } finally {
    verify.close();
  }
});

test('级联解归档预览后后续月份又有变化时按陈旧 token 拒绝', (t) => {
  const dbPath = createTempDb(t);
  seedCurrentArchived(dbPath);
  const setup = new DatabaseSync(dbPath);
  setup.exec('PRAGMA foreign_keys = ON');
  const laterRunId = seedCalculatedRunWithChildren(setup, '2026-08');
  setup.close();
  const snapshot = preview(dbPath, '2026-07');
  assert.equal(snapshot.cascade.adjustmentCount, 1);
  const change = new DatabaseSync(dbPath);
  change.prepare(`UPDATE vcc_fin_op_runs SET result_revision = 2, updated_at = '2026-08-12 00:00:00' WHERE id = ?`)
    .run(laterRunId);
  change.close();
  assert.throws(
    () => executeDestructiveMutationWithSafeAudit({
      dbPath,
      action: VCC_MUTATION_OPERATIONS.UNARCHIVE_MONTH,
      payload: { targetMonth: '2026-07', expectedPreviewToken: snapshot.previewToken, confirmCascade: true },
      taskGeneration: snapshot.taskGeneration,
      appVersion: '3.2.17',
      buildSha: 'cascade-test'
    }),
    (error) => error.code === 'state-changed'
  );
  assert.equal(unarchiveState(dbPath, '2026-07').run.status, 'archived');
});
