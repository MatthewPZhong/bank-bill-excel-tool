'use strict';

// v3.2.29 存储补齐：合同版本不变，旧的 v3 / v2 库在断言前一次补齐新表、新列并放宽原表类型约束。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { AppDatabase } = require('../../../../src/backend/database');
const { upgradeVccStorageFile } = require('../../../../src/backend/vcc-financial-op-db/storage-upgrade');
const {
  assertVccStorageContract, registerVccStorageWriteCapability
} = require('../../../../src/backend/vcc-financial-op-db/storage-contract');
const {
  ensureVccStorageCompletion, vccStorageCompletionRequired
} = require('../../../../src/backend/vcc-financial-op-db/storage-completion');
const { NEW_TABLES, TYPE_CHECK_TABLES, downgradeToV3228, tableSchema } = require('../../../helpers/vcc-legacy-storage');

function open(file, options = {}) {
  const db = new DatabaseSync(file, options);
  registerVccStorageWriteCapability(db);
  return db;
}

// 收尾统一在一个钩子里先关连接再删目录：Windows 上库文件仍打开时删不掉。
function cleanup(t, directory) {
  const resources = [];
  t.after(() => {
    for (const resource of resources) resource.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return (resource) => { resources.push(resource); return resource; };
}

// 一个带导入 / 删除记录、有效行与历史人工补录的旧库。
function legacyDatabase(t, options) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vcc-completion-'));
  const closeLater = cleanup(t, directory);
  const file = path.join(directory, 'tool-data.sqlite');
  const app = new AppDatabase(file);
  app.init();
  app.close();
  const db = open(file);
  db.exec(`
    INSERT INTO vcc_fin_op_import_batches (id, target_month, file_count, status) VALUES ('b1', '2026-06', 1, 'success');
    INSERT INTO vcc_fin_op_import_records (id, batch_id, target_month, source_type, status, source_files_json)
      VALUES (3, 'b1', '2026-06', 'channel', 'success', '["a.xlsx"]'), (9, 'b1', '2026-06', 'system_op', 'success', '[]');
    UPDATE sqlite_sequence SET seq = 41 WHERE name = 'vcc_fin_op_import_records';
    INSERT INTO vcc_fin_op_import_sources (id, import_record_id, source_ordinal, source_file_name, source_sha256, source_size_bytes)
      VALUES (5, 3, 1, 'a.xlsx', '${'a'.repeat(64)}', 10);
    INSERT INTO vcc_fin_op_effective_rows (source_type, idempotency_key, content_hash, hash_version, raw_contract_version,
      target_month, subject, stat_currency, signed_amount, import_record_id, import_source_id, sheet_name, source_row)
      VALUES ('channel', 'CH-1', 'h', 2, 1, '2026-06', '甲', 'USD', '10', 3, 5, '通道', 2);
    INSERT INTO vcc_fin_op_channel_corrections (import_record_id, import_source_id, target_month, sheet_name, source_row,
      idempotency_key, field_name, original_value, corrected_value)
      VALUES (3, 5, '2026-06', '通道', 2, 'CH-1', '实际到账金额', '', '10');
  `);
  downgradeToV3228(db, options);
  const before = {
    records: rows(db, 'vcc_fin_op_import_records'),
    effective: rows(db, 'vcc_fin_op_effective_rows'),
    schema: Object.fromEntries(TYPE_CHECK_TABLES.map((name) => [name, tableSchema(db, name)])),
    full: db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all()
  };
  db.close();
  return { file, before, closeLater };
}

function rows(db, tableName) {
  return db.prepare(`SELECT * FROM ${tableName} ORDER BY id`).all().map((row) => ({ ...row }));
}

test('v3.2.28 库升级：补三张表、三列并放宽约束；数据、自增序号、索引与写保护原样保留，重复执行幂等', (t) => {
  const { file, before, closeLater } = legacyDatabase(t);
  let db = open(file);
  assert.equal(vccStorageCompletionRequired(db), true);
  assert.throws(() => db.exec(`INSERT INTO vcc_fin_op_import_records (batch_id, target_month, source_type)
    VALUES ('b1', '2026-06', 'dispute')`), /CHECK constraint failed/);
  db.close();

  assert.deepEqual(upgradeVccStorageFile(file), { upgraded: false, fromVersion: 3, toVersion: 3 });
  db = closeLater(open(file));
  assert.equal(assertVccStorageContract(db).tableCount, 27);
  assert.equal(vccStorageCompletionRequired(db), false);
  assert.deepEqual(rows(db, 'vcc_fin_op_import_records').map(({ preprocess_json: _json, ...row }) => row), before.records);
  assert.deepEqual(rows(db, 'vcc_fin_op_effective_rows'), before.effective);
  assert.deepEqual(rows(db, 'vcc_fin_op_channel_corrections').map((row) => [row.origin, row.value_source]), [['manual', null]],
    '历史补录记录为人工');
  for (const tableName of TYPE_CHECK_TABLES) {
    const sideObjects = (schema) => schema.filter((item) => item.type !== 'table');
    assert.deepEqual(sideObjects(tableSchema(db, tableName)), sideObjects(before.schema[tableName]), tableName);
  }
  for (const tableName of NEW_TABLES) {
    assert.equal(tableSchema(db, tableName).filter((item) => item.type === 'trigger').length, 3, tableName);
  }
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  const inserted = db.prepare(`INSERT INTO vcc_fin_op_import_records (batch_id, target_month, source_type)
    VALUES ('b1', '2026-06', 'dispute')`).run();
  assert.equal(Number(inserted.lastInsertRowid), 42, '自增序号延续，不复用已删除记录的编号');
  assert.equal(ensureVccStorageCompletion(db), false);
  assert.deepEqual(upgradeVccStorageFile(file), { upgraded: false, fromVersion: 3, toVersion: 3 });
});

test('v3.2.16 库（同时没有补录记录表）一次补齐', (t) => {
  const { file, before, closeLater } = legacyDatabase(t, { dropCorrections: true });
  upgradeVccStorageFile(file);
  const db = closeLater(open(file, { readOnly: true }));
  assert.equal(assertVccStorageContract(db).tableCount, 27);
  assert.equal(tableSchema(db, 'vcc_fin_op_channel_corrections').filter((item) => item.type === 'trigger').length, 3);
  assert.deepEqual(rows(db, 'vcc_fin_op_effective_rows'), before.effective);
});

test('补齐中途任一步失败、或库另有不合规处：整体回滚，结构与数据不变，之后可重试', (t) => {
  const { file, before, closeLater } = legacyDatabase(t);
  const schema = () => {
    const db = open(file, { readOnly: true });
    try { return db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(); } finally { db.close(); }
  };
  for (const stage of [...TYPE_CHECK_TABLES.map((name) => `after-widen:${name}`), 'after-tables']) {
    assert.throws(() => upgradeVccStorageFile(file, {
      faultInjector: (current) => { if (current === stage) throw new Error(`中断 ${stage}`); }
    }), new RegExp(`中断 ${stage}`));
    assert.deepEqual(schema(), before.full, stage);
  }
  let db = open(file);
  const guard = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vcc_storage_contract_v3_guard_vcc_fin_op_runs_insert'").get().sql;
  db.exec('DROP TRIGGER vcc_storage_contract_v3_guard_vcc_fin_op_runs_insert');
  db.close();
  const damaged = schema();
  assert.throws(() => upgradeVccStorageFile(file), { code: 'vcc-storage-contract-mismatch' });
  assert.deepEqual(schema(), damaged);
  db = open(file);
  db.exec(guard);
  db.close();
  upgradeVccStorageFile(file);
  db = closeLater(open(file, { readOnly: true }));
  assert.deepEqual(rows(db, 'vcc_fin_op_effective_rows'), before.effective);
});

test('事务内调用须已关闭外键；自行开事务时恢复原外键设置', (t) => {
  const { file, closeLater } = legacyDatabase(t);
  const db = closeLater(open(file));
  db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
  assert.throws(() => ensureVccStorageCompletion(db), { code: 'vcc-storage-completion-failed' });
  db.exec('ROLLBACK');
  assert.equal(ensureVccStorageCompletion(db), true);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
});

test('AppDatabase.init 直接打开 v3.2.28 库', (t) => {
  const { file, closeLater } = legacyDatabase(t);
  const app = closeLater(new AppDatabase(file));
  app.init();
  assert.equal(assertVccStorageContract(app.db).tableCount, 27);
  assert.equal(app.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
});
