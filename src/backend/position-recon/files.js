'use strict';

// 平盘对账的数据文件（侧库 DDL 的唯一真相；主库只存目录，见 database/position-recon-repository.js）。
//   inputs/<uuid>.sqlite   一份输入表（差错中心全量表 / 平盘交易对账单 / 账单修复表，可由多个 xlsx 文件合成）：rows；对账单另有 orders
//   runs/<uuid>.sqlite     当前待确认的运行结果：writeoff_rows、statement_rows、adjustments、final_rows、matching_rows
//   batches/<uuid>.sqlite  一个已确认批次：结构同运行结果，final_rows / matching_rows 已按调整与确认状态重算
// 三类文件都在 staging 里写好、fsync 后由服务改名到位，之后只读；回导调整、结果确认都是把当前结果复制一份到 staging、
// 在副本上重算后由主库事务切换过去。staging 里的文件中途失败就整个丢弃，所以一律不写回滚日志。
// 一张表可以有上千万行：行数据只在 SQLite 里流转（按行号顺序写、排序与分组交给 SQLite 落盘去做），内存里不放整表。
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const FORMAT_VERSION = '2';
// 行号：一份输入可以由多个 xlsx 文件合成，seq = 文件序号 × SEQ_FILE_STRIDE + 文件内行号（Excel 单表至多 1048576 行）。
// 只有一个文件时 seq 就是文件内行号。
const SEQ_FILE_STRIDE = 2097152;
const seqOf = (fileIndex, rowIndex) => fileIndex * SEQ_FILE_STRIDE + rowIndex;
const locateSeq = (seq) => ({ fileIndex: Math.floor(seq / SEQ_FILE_STRIDE), row: seq % SEQ_FILE_STRIDE });

const DDL = Object.freeze({
  meta: 'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  // k1 / k2：检索键。全量表为（换汇渠道，订单号），对账单为（换汇渠道，业务订单号），修复表为空。
  // k3 / flag：只有全量表有——业务主键、是否待销账（「处理结果」= 未处理）。cells：JSON 数组（见 cells.js）。
  inputRows: 'CREATE TABLE rows (seq INTEGER PRIMARY KEY, k1 TEXT, k2 TEXT, k3 TEXT, flag INTEGER, cells TEXT NOT NULL)',
  // 只有对账单有：每个业务订单号在表内最前一行的备注、扩展信息，与这个订单号的行数（运行时按订单号带出，spec I6）。
  inputOrders: `CREATE TABLE orders (order_no TEXT PRIMARY KEY, remark TEXT NOT NULL, extension TEXT NOT NULL, n INTEGER NOT NULL)
    WITHOUT ROWID`,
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
  finalRows: `CREATE TABLE final_rows (seq INTEGER PRIMARY KEY, channel TEXT NOT NULL, order_no TEXT NOT NULL, hit TEXT NOT NULL, pair_no INTEGER,
    writeoff_type TEXT NOT NULL, link_id TEXT NOT NULL, adjusted INTEGER NOT NULL)`,
  // 匹配表的状态列（其余列取 statement_rows.cells 与固定默认值）。
  matchingRows: `CREATE TABLE matching_rows (seq INTEGER PRIMARY KEY, channel TEXT NOT NULL, process_status TEXT NOT NULL,
    hit_label TEXT NOT NULL, confirm_status TEXT NOT NULL)`,
  // writeoff_rows_hit：待确认表按命中类型、配对序号取行（只含待销账的行）。
  // writeoff_rows_biz_key：回导调整按业务主键找行（上千万行时不必整表扫一遍）。
  indexes: `CREATE INDEX writeoff_rows_hit ON writeoff_rows (hit, pair_no, seq) WHERE participated = 1;
    CREATE INDEX writeoff_rows_biz_key ON writeoff_rows (biz_key) WHERE participated = 1;
    CREATE INDEX final_rows_channel ON final_rows (channel, seq);
    CREATE INDEX matching_rows_channel ON matching_rows (channel, seq)`
});

function invalidFile(message) { return Object.assign(new Error(message), { code: 'POSITION_RECON_DATA_FILE_INVALID' }); }

// 应用开着的时候数据文件也可能被删掉。挂接一个不存在的文件时 SQLite 会在原位置新建一个空的，重启后就认不出它已经丢失，所以打开之前先看一眼。
// lostMessage：丢了的话给用户的说明，写明是哪一份、怎么办。
const lostInput = (label) => `「${label}」的数据文件已丢失，请重新导入`;
const LOST_RUN = '运行结果的数据文件已丢失，请重新点击【开始运行】';
const lostBatch = (batchNo) => `批次 ${batchNo} 的数据文件已丢失，不能再查看、导出，请到【配置/数据管理】里删除这个批次`;
function assertPresent(filePath, lostMessage = '数据文件已丢失') {
  if (!isPresent(filePath)) throw invalidFile(lostMessage);
}
// 空文件也是丢失：数据文件写好后才改名到位，不会是空的。
function isPresent(filePath) {
  try { return fs.statSync(filePath).size > 0; } catch (error) { if (error && error.code === 'ENOENT') return false; throw error; }
}

// 只在 staging 中新建或改写副本：不写日志、不同步，写完由 fsyncFile 一次落盘。排序、分组的中间结果放临时文件，不占内存。
const STAGING_PRAGMAS = 'PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = FILE; PRAGMA cache_size = -32768';
function createFile(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec(STAGING_PRAGMAS);
  return db;
}
// 把一份已有的数据文件复制到 staging 并打开改写（目标须不存在；文件系统支持时用写时复制，不真的搬一遍数据）。lostMessage 见 assertPresent。
function copyForRewrite(sourcePath, targetPath, lostMessage) {
  assertPresent(sourcePath, lostMessage);
  fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  const db = new DatabaseSync(targetPath);
  db.exec(STAGING_PRAGMAS);
  return db;
}
function attachFile(db, name, filePath) {
  if (!/^[a-z]+$/.test(name)) throw new TypeError('挂接名无效');
  db.prepare(`ATTACH DATABASE ? AS ${name}`).run(filePath);
}
// 把另一个数据文件挂到同一个连接上（只读取；须在事务之外）。name 是固定的标识，不取自数据；lostMessage 见 assertPresent。
function attach(db, name, filePath, lostMessage) {
  assertPresent(filePath, lostMessage);
  attachFile(db, name, filePath);
}
// 挂一个用完即删的中间库（staging 内，新建）：放排序、分组用的中间表，不写日志。
function attachScratch(db, name, filePath) {
  attachFile(db, name, filePath);
  db.exec(`PRAGMA ${name}.journal_mode = OFF; PRAGMA ${name}.synchronous = OFF`);
}
function openReadonly(filePath, lostMessage) {
  assertPresent(filePath, lostMessage);
  const db = new DatabaseSync(filePath, { readOnly: true });
  db.exec('PRAGMA temp_store = FILE; PRAGMA cache_size = -2048');
  return db;
}
function writeMeta(db, values) {
  const upsert = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [key, value] of Object.entries({ format: FORMAT_VERSION, ...values })) upsert.run(key, String(value));
}
// schema：挂接名（见 attach）；不给则读连接自己的文件。
function readMeta(db, schema = 'main') {
  if (!/^[a-z]+$/.test(schema)) throw new TypeError('挂接名无效');
  return Object.fromEntries(db.prepare(`SELECT key, value FROM ${schema}.meta`).all().map((row) => [row.key, row.value]));
}
// 读前核对文件身份：目录表与文件内记录不一致时拒绝使用。format：这个功能的数据文件用的格式版本。
function assertMeta(db, expected, schema = 'main', format = FORMAT_VERSION) {
  const meta = readMeta(db, schema);
  if (meta.format !== format) throw invalidFile('数据文件格式不受支持');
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

module.exports = { FORMAT_VERSION, SEQ_FILE_STRIDE, seqOf, locateSeq, DDL, lostInput, LOST_RUN, lostBatch, isPresent, invalidFile, attach, attachScratch, createFile, copyForRewrite, openReadonly, writeMeta, readMeta, assertMeta, createResultTables, fsyncFile };
