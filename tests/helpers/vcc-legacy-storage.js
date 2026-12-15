'use strict';

// 把当前结构的 VCC 库退回 v3.2.28（或更早、没有补录记录表）的形态，用于升级用例。
const NEW_TABLES = Object.freeze([
  'vcc_fin_op_channel_dispute_matches', 'vcc_fin_op_dispute_rows', 'vcc_fin_op_subject_openings'
]);
const TYPE_CHECK_TABLES = Object.freeze(['vcc_fin_op_import_records', 'vcc_fin_op_dataset_deletions']);

function tableSchema(db, tableName) {
  return db.prepare(`
    SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type, name
  `).all(tableName).map((row) => ({ ...row }));
}

function downgradeToV3228(db, { dropCorrections = false } = {}) {
  db.exec('PRAGMA foreign_keys = OFF');
  for (const tableName of NEW_TABLES) db.exec(`DROP TABLE ${tableName}`);
  if (dropCorrections) db.exec('DROP TABLE vcc_fin_op_channel_corrections');
  else {
    db.exec('DROP INDEX idx_vcc_fin_op_channel_corrections_month');
    db.exec('ALTER TABLE vcc_fin_op_channel_corrections DROP COLUMN origin');
    db.exec('ALTER TABLE vcc_fin_op_channel_corrections DROP COLUMN value_source');
  }
  db.exec('ALTER TABLE vcc_fin_op_import_records DROP COLUMN preprocess_json');
  for (const tableName of TYPE_CHECK_TABLES) {
    const dependents = tableSchema(db, tableName).filter((item) => item.type !== 'table');
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
    const columns = db.prepare(`PRAGMA table_info(${tableName})`).all().map((row) => row.name).join(', ');
    const sequence = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(tableName);
    const legacy = sql.replace(", 'dispute'", '').replace(tableName, `${tableName}_old`);
    if (legacy.includes("'dispute'")) throw new Error(`${tableName} 未退回旧约束`);
    db.exec(legacy);
    db.exec(`INSERT INTO ${tableName}_old (${columns}) SELECT ${columns} FROM ${tableName}`);
    db.exec(`DROP TABLE ${tableName}`);
    db.exec(`ALTER TABLE ${tableName}_old RENAME TO ${tableName}`);
    for (const item of dependents) db.exec(item.sql);
    db.prepare('DELETE FROM sqlite_sequence WHERE name LIKE ?').run(`${tableName}%`);
    if (sequence) db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(tableName, sequence.seq);
  }
}

module.exports = { NEW_TABLES, TYPE_CHECK_TABLES, downgradeToV3228, tableSchema };
