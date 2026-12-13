'use strict';

const {
  ensureVccChannelCorrectionsTable,
  getVccStorageContractVersion,
  registerVccStorageWriteCapability,
  vccStorageGuardTriggerDefinition
} = require('./storage-contract');

// 合同版本不变、但随程序版本新增的 VCC 结构统一在这里补齐：
//   v3.2.17 vcc_fin_op_channel_corrections（通道明细补录记录）
//   v3.2.29 拒付有效行、通道匹配关系、新主体期初三张表，补录记录来源列、导入记录预处理摘要列，
//           以及导入记录 / 删除记录的原表类型约束增加“拒付明细”。
// 合同断言要求受保护表集合严格一致，所以必须在断言之前调用。旧库可能同时缺多项，一次补齐。

const DISPUTE_SOURCE_TYPE = 'dispute';
const COMPLETION_TABLES_SQL = Object.freeze({
  // 唯一键全局唯一（不分账期）：月末通道行对应的拒付可能落在次月初的文件里。
  vcc_fin_op_dispute_rows: `
    CREATE TABLE IF NOT EXISTS vcc_fin_op_dispute_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      main_recon_id TEXT NOT NULL UNIQUE,
      content_hash TEXT NOT NULL,
      hash_version INTEGER NOT NULL DEFAULT 1,
      target_month TEXT NOT NULL,
      subject TEXT NOT NULL,
      bill_date TEXT NOT NULL,
      settlement_currency TEXT NOT NULL,
      settlement_amount TEXT NOT NULL,
      received_amount TEXT NOT NULL,
      import_record_id INTEGER NOT NULL,
      import_source_id INTEGER NOT NULL,
      sheet_name TEXT NOT NULL,
      source_row INTEGER NOT NULL CHECK (source_row >= 1),
      first_imported_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (import_record_id) REFERENCES vcc_fin_op_import_records(id),
      FOREIGN KEY (import_source_id) REFERENCES vcc_fin_op_import_sources(id)
    );
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_dispute_rows_month
      ON vcc_fin_op_dispute_rows(target_month, id);
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_dispute_rows_source
      ON vcc_fin_op_dispute_rows(import_source_id, sheet_name, source_row);
  `,
  vcc_fin_op_channel_dispute_matches: `
    CREATE TABLE IF NOT EXISTS vcc_fin_op_channel_dispute_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_month TEXT NOT NULL,
      channel_order_no TEXT NOT NULL UNIQUE,
      main_recon_id TEXT NOT NULL,
      dispute_row_id INTEGER NOT NULL,
      import_record_id INTEGER NOT NULL,
      import_source_id INTEGER NOT NULL,
      sheet_name TEXT NOT NULL,
      source_row INTEGER NOT NULL CHECK (source_row >= 1),
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (dispute_row_id) REFERENCES vcc_fin_op_dispute_rows(id),
      FOREIGN KEY (import_record_id) REFERENCES vcc_fin_op_import_records(id),
      FOREIGN KEY (import_source_id) REFERENCES vcc_fin_op_import_sources(id)
    );
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_channel_dispute_matches_month
      ON vcc_fin_op_channel_dispute_matches(target_month, id);
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_channel_dispute_matches_dispute
      ON vcc_fin_op_channel_dispute_matches(dispute_row_id, id);
  `,
  // 非首月新出现主体的期初单独存放：opening_balances 只允许首月，写入其他月份会在启动时锁住整个模块。
  vcc_fin_op_subject_openings: `
    CREATE TABLE IF NOT EXISTS vcc_fin_op_subject_openings (
      target_month TEXT NOT NULL,
      subject TEXT NOT NULL,
      balances_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      initialization_note TEXT NOT NULL,
      initialized_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      created_app_version TEXT,
      created_build_sha TEXT,
      PRIMARY KEY (target_month, subject)
    );
  `
});
const CHANNEL_CORRECTIONS_TABLE = 'vcc_fin_op_channel_corrections';
const SOURCE_TYPE_CHECK_TABLES = Object.freeze([
  'vcc_fin_op_import_records',
  'vcc_fin_op_dataset_deletions'
]);
const ADDED_COLUMNS = Object.freeze([
  [CHANNEL_CORRECTIONS_TABLE, 'origin', "origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual', 'auto'))"],
  [CHANNEL_CORRECTIONS_TABLE, 'value_source', 'value_source TEXT'],
  ['vcc_fin_op_import_records', 'preprocess_json', 'preprocess_json TEXT']
]);
const CORRECTIONS_MONTH_INDEX = 'idx_vcc_fin_op_channel_corrections_month';
const SOURCE_TYPE_CHECK_RE = /CHECK\s*\(\s*source_type\s+IN\s*\(([^()]*)\)\s*\)/gi;

function completionError(message) {
  return Object.assign(new Error(`VCC 存储结构补齐失败：${message}`), {
    code: 'vcc-storage-completion-failed'
  });
}

function schemaEntry(db, type, name) {
  return db.prepare('SELECT name, tbl_name, sql FROM sqlite_master WHERE type = ? AND name = ?')
    .get(type, name) || null;
}

function tableExists(db, tableName) {
  return schemaEntry(db, 'table', tableName) !== null;
}

function tableHasColumn(db, tableName, columnName) {
  return db.prepare(`PRAGMA table_info(${tableName})`).all().some((row) => row.name === columnName);
}

// 没有原表类型约束的旧表无需放宽；约束里已含拒付明细的也不动。
function sourceTypeCheckNeedsWidening(db, tableName) {
  const entry = schemaEntry(db, 'table', tableName);
  if (!entry) return false;
  const checks = [...String(entry.sql).matchAll(SOURCE_TYPE_CHECK_RE)];
  if (checks.length === 0) return false;
  if (checks.length > 1) throw completionError(`${tableName} 的原表类型约束不唯一`);
  return !checks[0][1].includes(`'${DISPUTE_SOURCE_TYPE}'`);
}

function vccStorageCompletionRequired(db) {
  if (!tableExists(db, CHANNEL_CORRECTIONS_TABLE)) return true;
  if (Object.keys(COMPLETION_TABLES_SQL).some((tableName) => !tableExists(db, tableName))) return true;
  if (ADDED_COLUMNS.some(([tableName, columnName]) => (
    tableExists(db, tableName) && !tableHasColumn(db, tableName, columnName)
  ))) return true;
  if (!schemaEntry(db, 'index', CORRECTIONS_MONTH_INDEX)) return true;
  return SOURCE_TYPE_CHECK_TABLES.some((tableName) => sourceTypeCheckNeedsWidening(db, tableName));
}

// SQLite 不能就地修改 CHECK，只能重建：新表 → 原样复制 → 核对 → 换名 → 还原索引、触发器与自增序号。
// 两张表都只随导入 / 删除次数增长（不是按明细行），复制代价很小。被其他表的外键引用，调用前外键必须关闭。
function widenSourceTypeCheck(db, tableName) {
  const entry = schemaEntry(db, 'table', tableName);
  const tempName = `${tableName}_type_rebuild`;
  const widened = String(entry.sql).replace(SOURCE_TYPE_CHECK_RE, (check, values) => (
    check.replace(values, `${values.trimEnd()}, '${DISPUTE_SOURCE_TYPE}'`)
  ));
  const createSql = widened.replace(
    new RegExp(`^(\\s*CREATE\\s+TABLE\\s+)(?:"${tableName}"|${tableName})(?=[\\s(])`, 'i'),
    `$1${tempName}`
  );
  if (createSql === widened) throw completionError(`${tableName} 的建表语句无法识别`);
  const dependents = db.prepare(`
    SELECT type, name, sql FROM sqlite_master
    WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'index' THEN 1 ELSE 2 END, rowid
  `).all(tableName);
  const sequence = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(tableName);
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all()
    .map((row) => `"${String(row.name).replace(/"/g, '""')}"`).join(', ');

  db.exec(createSql);
  db.exec(`INSERT INTO ${tempName} (${columns}) SELECT ${columns} FROM ${tableName} ORDER BY id`);
  const mismatch = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM ${tableName}) AS before_count,
      (SELECT COUNT(*) FROM ${tempName}) AS after_count,
      EXISTS (SELECT ${columns} FROM ${tableName} EXCEPT SELECT ${columns} FROM ${tempName}) AS missing,
      EXISTS (SELECT ${columns} FROM ${tempName} EXCEPT SELECT ${columns} FROM ${tableName}) AS unexpected
  `).get();
  if (Number(mismatch.before_count) !== Number(mismatch.after_count)
      || Number(mismatch.missing) !== 0 || Number(mismatch.unexpected) !== 0) {
    throw completionError(`${tableName} 重建前后数据不一致`);
  }
  db.exec(`DROP TABLE ${tableName}`);
  db.exec(`ALTER TABLE ${tempName} RENAME TO ${tableName}`);
  for (const dependent of dependents) db.exec(String(dependent.sql));
  db.prepare('DELETE FROM sqlite_sequence WHERE name IN (?, ?)').run(tableName, tempName);
  if (sequence) {
    db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(tableName, Number(sequence.seq));
  }
  if (sourceTypeCheckNeedsWidening(db, tableName)) {
    throw completionError(`${tableName} 的原表类型约束未更新`);
  }
}

function installGuards(db, tableName, version) {
  if (version < 2) return;
  for (const operation of ['insert', 'update', 'delete']) {
    db.exec(vccStorageGuardTriggerDefinition(tableName, operation, version).createSql);
  }
}

function applyCompletion(db, faultInjector) {
  const version = getVccStorageContractVersion(db);
  // 换名会重新解析全部触发器，写保护引用的能力函数须已在本连接注册。
  if (version >= 2) registerVccStorageWriteCapability(db, version);
  ensureVccChannelCorrectionsTable(db);
  for (const [tableName, columnName, definition] of ADDED_COLUMNS) {
    if (!tableHasColumn(db, tableName, columnName)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${definition}`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS ${CORRECTIONS_MONTH_INDEX}
    ON ${CHANNEL_CORRECTIONS_TABLE}(target_month, import_record_id)`);
  for (const tableName of SOURCE_TYPE_CHECK_TABLES) {
    if (sourceTypeCheckNeedsWidening(db, tableName)) widenSourceTypeCheck(db, tableName);
    if (faultInjector) faultInjector(`after-widen:${tableName}`);
  }
  for (const [tableName, sql] of Object.entries(COMPLETION_TABLES_SQL)) {
    db.exec(sql);
    installGuards(db, tableName, version);
  }
  if (faultInjector) faultInjector('after-tables');
}

// 幂等；已补齐时只读几条 schema 信息。
// 调用方已开事务时在其事务内执行（须已关闭外键）；否则自行关闭外键并开事务，失败整体回滚。
// beforeCommit：自行开事务时在提交前执行（合同断言），抛错同样整体回滚。
function ensureVccStorageCompletion(db, { faultInjector = null, beforeCommit = null } = {}) {
  if (!vccStorageCompletionRequired(db)) return false;
  const foreignKeysOn = () => Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys) === 1;
  if (db.isTransaction) {
    if (foreignKeysOn()) throw completionError('事务内补齐要求先关闭外键');
    applyCompletion(db, faultInjector);
    return true;
  }
  const restoreForeignKeys = foreignKeysOn();
  if (restoreForeignKeys) db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      applyCompletion(db, faultInjector);
      if (beforeCommit) beforeCommit();
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) {
        try { db.exec('ROLLBACK'); } catch (rollbackError) { error.rollbackError = rollbackError; }
      }
      throw error;
    }
  } finally {
    if (restoreForeignKeys) db.exec('PRAGMA foreign_keys = ON');
  }
  return true;
}

module.exports = {
  ensureVccStorageCompletion,
  vccStorageCompletionRequired
};
