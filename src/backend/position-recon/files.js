'use strict';

// 平盘对账的数据文件（侧库 DDL 的唯一真相；主库只存目录，见 database/position-recon-repository.js）。
//   inputs/<uuid>.sqlite   一份输入表（差错中心全量表 / 平盘交易对账单 / 账单修复表）：rows
//   runs/<uuid>.sqlite     当前待确认的运行结果：writeoff_rows、statement_rows、adjustments、final_rows、matching_rows
//   batches/<uuid>.sqlite  一个已确认批次：结构同运行结果，final_rows / matching_rows 已按调整与确认状态重算
// 输入与批次文件在 staging 里写好、fsync 后由服务改名到位，之后只读；运行结果文件在回导调整时由后台线程改写 adjustments。
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const FORMAT_VERSION = '1';

const DDL = Object.freeze({
  meta: 'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  // k1 / k2：检索键。全量表为（换汇渠道，订单号），对账单为（换汇渠道，业务订单号），修复表为空。cells：JSON 数组（见 cells.js）。
  inputRows: 'CREATE TABLE rows (seq INTEGER PRIMARY KEY, k1 TEXT, k2 TEXT, cells TEXT NOT NULL)',
  // 所选渠道的全量表行（含不参与配对的），hit / rule / pair_no / partner_seq / writeoff_type / link_id 为自动配对结果。
  writeoffRows: `CREATE TABLE writeoff_rows (seq INTEGER PRIMARY KEY, channel TEXT NOT NULL, biz_key TEXT NOT NULL,
    order_no TEXT NOT NULL, participated INTEGER NOT NULL, hit TEXT NOT NULL, rule TEXT NOT NULL, pair_no INTEGER,
    partner_seq INTEGER, writeoff_type TEXT NOT NULL, link_id TEXT NOT NULL, remark TEXT NOT NULL, extension TEXT NOT NULL,
    statement_matches INTEGER NOT NULL, cells TEXT NOT NULL)`,
  statementRows: `CREATE TABLE statement_rows (seq INTEGER PRIMARY KEY, channel TEXT NOT NULL, order_no TEXT NOT NULL,
    cells TEXT NOT NULL)`,
  adjustments: `CREATE TABLE adjustments (seq INTEGER PRIMARY KEY, biz_key TEXT NOT NULL, action TEXT NOT NULL,
    writeoff_type TEXT NOT NULL, link_id TEXT NOT NULL)`,
  // 最终销账的行（自动命中 + 调整）。hit：precise / fuzzy / manual。
  finalRows: `CREATE TABLE final_rows (seq INTEGER PRIMARY KEY, channel TEXT NOT NULL, hit TEXT NOT NULL, pair_no INTEGER,
    writeoff_type TEXT NOT NULL, link_id TEXT NOT NULL, adjusted INTEGER NOT NULL)`,
  // 匹配表的状态列（其余列取 statement_rows.cells 与固定默认值）。
  matchingRows: `CREATE TABLE matching_rows (seq INTEGER PRIMARY KEY, channel TEXT NOT NULL, process_status TEXT NOT NULL,
    hit_label TEXT NOT NULL, confirm_status TEXT NOT NULL)`,
  indexes: `CREATE INDEX writeoff_rows_channel ON writeoff_rows (channel, seq);
    CREATE INDEX final_rows_channel ON final_rows (channel, seq);
    CREATE INDEX matching_rows_channel ON matching_rows (channel, seq)`
});

function invalidFile(message) { return Object.assign(new Error(message), { code: 'POSITION_RECON_DATA_FILE_INVALID' }); }

// 只在 staging 中新建：不写日志、不同步，写完由 fsyncFile 一次落盘。
function createFile(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = FILE; PRAGMA cache_size = -8192');
  return db;
}
function openReadonly(filePath) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  db.exec('PRAGMA cache_size = -2048');
  return db;
}
// 回导调整、确认时改写已有文件：用回滚日志，中途失败不留半截数据。
function openWritable(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA cache_size = -8192');
  return db;
}
function writeMeta(db, values) {
  const upsert = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [key, value] of Object.entries({ format: FORMAT_VERSION, ...values })) upsert.run(key, String(value));
}
function readMeta(db) {
  return Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value]));
}
// 读前核对文件身份：目录表与文件内记录不一致时拒绝使用。
function assertMeta(db, expected) {
  const meta = readMeta(db);
  if (meta.format !== FORMAT_VERSION) throw invalidFile('数据文件格式不受支持');
  for (const [key, value] of Object.entries(expected)) {
    if (meta[key] !== String(value)) throw invalidFile('数据文件与目录记录不一致');
  }
  return meta;
}
function createResultTables(db) {
  db.exec([DDL.meta, DDL.writeoffRows, DDL.statementRows, DDL.adjustments, DDL.finalRows, DDL.matchingRows].join(';\n'));
}
function fsyncFile(filePath) {
  const fd = fs.openSync(filePath, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

module.exports = { FORMAT_VERSION, DDL, createFile, openReadonly, openWritable, writeMeta, readMeta, assertMeta, createResultTables, fsyncFile };
