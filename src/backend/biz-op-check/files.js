'use strict';

// 业务OP校验的数据文件：一份数据（类型 + 日期 + BU）一个 SQLite 文件，一个结果版本一个 SQLite 文件。
// 文件在 staging 里写好、fsync 后由服务改名到 datasets/ 或 results/，之后只读打开。
// 表都是按（账户号，币种）排序存放的 WITHOUT ROWID 表，计算时按主键顺序读，不需要排序。
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const FORMAT_VERSION = '1';
const RESULT_COLUMNS = Object.freeze(Array.from({ length: 19 }, (_, index) => `c${String(index + 1).padStart(2, '0')}`));

const DDL = Object.freeze({
  meta: (schema) => `CREATE TABLE ${schema}.meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`,
  OP: (schema) => `CREATE TABLE ${schema}.op_rows (account TEXT NOT NULL, currency TEXT NOT NULL, seq INTEGER NOT NULL,
    bu_display TEXT NOT NULL, entity TEXT, customer_no TEXT, account_type TEXT, end_balance TEXT NOT NULL,
    PRIMARY KEY (account, currency, seq)) WITHOUT ROWID`,
  FLOW: (schema) => `CREATE TABLE ${schema}.flow_sums (account TEXT NOT NULL, currency TEXT NOT NULL, bu_display TEXT NOT NULL,
    incoming TEXT NOT NULL, outgoing TEXT NOT NULL, row_count INTEGER NOT NULL, PRIMARY KEY (account, currency)) WITHOUT ROWID`,
  result: (schema) => `CREATE TABLE ${schema}.result_rows (seq INTEGER PRIMARY KEY, is_diff INTEGER NOT NULL, reasons INTEGER NOT NULL,
    ${RESULT_COLUMNS.map((name) => `${name} TEXT`).join(', ')})`
});
const READ_SQL = Object.freeze({
  OP: 'SELECT account, currency, bu_display, entity, customer_no, account_type, end_balance FROM op_rows ORDER BY account, currency, seq',
  FLOW: 'SELECT account, currency, bu_display, incoming, outgoing FROM flow_sums ORDER BY account, currency'
});

function invalidFile(message) { return Object.assign(new Error(message), { code: 'BIZOP_DATA_FILE_INVALID' }); }

// 只在 staging 中新建：不写日志、不同步，写完由 fsyncFile 一次落盘。
function createFile(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = FILE; PRAGMA cache_size = -8192');
  return db;
}
function openReadonly(filePath) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  db.exec('PRAGMA cache_size = -1024');
  return db;
}
function writeMeta(db, schema, values) {
  const insert = db.prepare(`INSERT INTO ${schema}.meta (key, value) VALUES (?, ?)`);
  for (const [key, value] of Object.entries({ format: FORMAT_VERSION, ...values })) insert.run(key, String(value));
}
// 读前核对文件身份：目录表与文件内记录的类型、日期、BU 不一致时拒绝使用。
function assertMeta(db, expected) {
  const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value]));
  if (meta.format !== FORMAT_VERSION) throw invalidFile('数据文件格式不受支持');
  for (const [key, value] of Object.entries(expected)) {
    if (meta[key] !== String(value)) throw invalidFile('数据文件与目录记录不一致');
  }
  return meta;
}
function fsyncFile(filePath) {
  const fd = fs.openSync(filePath, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

module.exports = { FORMAT_VERSION, RESULT_COLUMNS, DDL, READ_SQL, createFile, openReadonly, writeMeta, assertMeta, fsyncFile };
