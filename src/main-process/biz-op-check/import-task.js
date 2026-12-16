'use strict';

// 业务OP校验·导入（在后台线程运行）：逐个文件读表头识别类型、逐行校验，合格行写进临时库；
// 全部文件都没有问题时，按（类型，日期，BU）分组生成数据文件。任一行不合格整批不生成，返回失败明细。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openSingleSheetRichWorkbook } = require('../../backend/xlsx/rich-workbook');
const { detectHeader, createRowReader } = require('../../backend/biz-op-check/row-rules');
const { DecimalSum } = require('../../backend/biz-op-check/decimal');
const { compareUtf8 } = require('../../backend/biz-op-check/compute');
const { DDL, createFile, writeMeta, fsyncFile } = require('../../backend/biz-op-check/files');
const { FLOW_HEADERS } = require('../../backend/biz-op-check/definitions');

const MIB = 1024 * 1024;
const READER_BUDGETS = Object.freeze({ memoryBudgetBytes: 32 * MIB, directReadCacheBytes: 16 * MIB, lruMaxEntries: 8192 });
const COMMIT_EVERY = 20000;
const REPORT_LIMIT = 10000;
const RULE_VERSION = 'biz-op-check-v1';
const MESSAGE_LIMIT = 2000;

// 失败原因可能带着很长的原值；报告单元格有 32,767 字符上限，每条截到 MESSAGE_LIMIT，不拆开代理对。
function clip(message) {
  const text = String(message);
  if (text.length <= MESSAGE_LIMIT) return text;
  const end = /[\uD800-\uDBFF]/.test(text[MESSAGE_LIMIT - 1]) ? MESSAGE_LIMIT - 1 : MESSAGE_LIMIT;
  return `${text.slice(0, end)}…（共 ${text.length} 字）`;
}
// 模板用户版本的表头与内置 28 列完全相同时按内置版本处理，同一原件的来源摘要不因此改变。
function effectiveFlowHeaders(headers) {
  if (!Array.isArray(headers) || !headers.length) return null;
  return headers.length === FLOW_HEADERS.length && headers.every((header, index) => header === FLOW_HEADERS[index]) ? null : headers;
}

async function sha256File(filePath, checkCancel) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })) { checkCancel(); hash.update(chunk); }
  return hash.digest('hex');
}
function digestOf(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

function openStaging(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = FILE; PRAGMA cache_size = -16384;
    CREATE TABLE op_raw (seq INTEGER PRIMARY KEY, file_index INTEGER NOT NULL, data_date TEXT NOT NULL, bu_key TEXT NOT NULL,
      bu_display TEXT NOT NULL, account TEXT NOT NULL, currency TEXT NOT NULL, entity TEXT, customer_no TEXT, account_type TEXT,
      end_balance TEXT NOT NULL);
    CREATE TABLE flow_raw (seq INTEGER PRIMARY KEY, file_index INTEGER NOT NULL, data_date TEXT NOT NULL, bu_key TEXT NOT NULL,
      bu_display TEXT NOT NULL, account TEXT NOT NULL, currency TEXT NOT NULL, direction TEXT NOT NULL, amount TEXT NOT NULL)`);
  return db;
}

// files：[{ path, name }]；flowHeaders：流水模板当前用户版本表头（内置版本为 null）；
// existingDigests：{ 'kind|date|buKey': sourceDigest }，来源完全相同的分组不重新生成（保持原数据 id 不变）。
async function runImport({ files, flowHeaders: requestedHeaders = null, stagingDir, existingDigests = {} }, { checkCancel, progress = () => {} }) {
  const flowHeaders = effectiveFlowHeaders(requestedHeaders);
  const staging = openStaging(path.join(stagingDir, 'import.sqlite'));
  const insertOp = staging.prepare(`INSERT INTO op_raw (file_index, data_date, bu_key, bu_display, account, currency, entity,
    customer_no, account_type, end_balance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertFlow = staging.prepare(`INSERT INTO flow_raw (file_index, data_date, bu_key, bu_display, account, currency, direction,
    amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const cancelToken = { get cancelled() { try { checkCancel(); return false; } catch (_error) { return true; } } };
  const errors = [];
  let errorCount = 0;
  const addError = (entry) => { errorCount += 1; if (errors.length < REPORT_LIMIT) errors.push({ ...entry, message: clip(entry.message) }); };
  const summaries = [];
  try {
    staging.exec('BEGIN');
    let pending = 0;
    for (const [fileIndex, file] of files.entries()) {
      checkCancel();
      const summary = { name: file.name, sha256: null, kind: null, rows: 0 };
      summaries.push(summary);
      let workbook = null;
      try {
        summary.sha256 = await sha256File(file.path, checkCancel);
        // 同一批里选了两份内容完全相同的文件：合并会让每个账户都成为“多个OP”或流水翻倍，整批拒绝。
        const duplicate = summaries.findIndex((other) => other !== summary && other.sha256 === summary.sha256);
        if (duplicate >= 0) throw new Error(`与本批第 ${duplicate + 1} 个文件（${summaries[duplicate].name}）内容完全相同`);
        workbook = await openSingleSheetRichWorkbook(file.path, { ...READER_BUDGETS, cancelToken,
          sstTempRoot: path.join(stagingDir, `sst-${fileIndex}-${randomUUID()}`) });
        let reader = null;
        await workbook.scan((row) => {
          if (!reader) {
            summary.kind = detectHeader(row, { flowHeaders });
            reader = createRowReader(summary.kind, { sourceHeaders: summary.kind === 'FLOW' ? flowHeaders : null });
            return;
          }
          const item = reader.read(row);
          if (!item) return;
          summary.rows += 1;
          if (summary.rows % 1024 === 0) { checkCancel(); if (summary.rows % 20480 === 0) progress({ phase: 'reading', file: file.name, rows: summary.rows }); }
          if (item.errors.length) {
            addError({ file: file.name, row: row.rowIndex, kind: summary.kind, message: item.errors.join('；') });
            return;
          }
          if (errorCount) return;
          if (summary.kind === 'OP') {
            insertOp.run(fileIndex, item.date, item.buKey, item.buDisplay, item.account, item.currency, item.entity,
              item.customerNo, item.accountType, item.endBalance);
          } else {
            insertFlow.run(fileIndex, item.date, item.buKey, item.buDisplay, item.account, item.currency, item.direction, item.amount);
          }
          if (++pending >= COMMIT_EVERY) { staging.exec('COMMIT; BEGIN'); pending = 0; }
        });
        // 摘要与读到的内容须是同一份文件：读取期间文件被替换（如另存、同步）时整批不导入。
        if (await sha256File(file.path, checkCancel) !== summary.sha256) {
          addError({ file: file.name, row: null, kind: summary.kind, message: '文件在导入过程中被修改，请确认后重新导入' });
        } else if (!reader) addError({ file: file.name, row: null, kind: null, message: '文件是空的，没有表头' });
        else if (!summary.rows) addError({ file: file.name, row: null, kind: summary.kind, message: '文件没有数据行' });
      } catch (error) {
        if (error && error.code === 'BIZOP_CANCELLED') throw error;
        checkCancel();
        addError({ file: file.name, row: null, kind: summary.kind, message: error && error.message ? error.message : String(error) });
      } finally {
        if (workbook) await workbook.close();
      }
    }
    staging.exec('COMMIT');
    if (errorCount) return { status: 'rejected', errorCount, errors, files: summaries };
    progress({ phase: 'building' });
    const groups = buildGroups(staging, { files: summaries, flowHeaders, existingDigests, stagingDir, checkCancel });
    checkCancel();
    return { status: 'success', files: summaries, groups };
  } finally {
    staging.close();
  }
}

function buildGroups(staging, { files, flowHeaders, existingDigests, stagingDir, checkCancel }) {
  staging.exec(`CREATE INDEX op_raw_group ON op_raw (data_date, bu_key, account, currency, seq);
    CREATE INDEX flow_raw_group ON flow_raw (data_date, bu_key, account, currency)`);
  const groups = [];
  for (const kind of ['OP', 'FLOW']) {
    const table = kind === 'OP' ? 'op_raw' : 'flow_raw';
    const list = staging.prepare(`SELECT data_date AS dataDate, bu_key AS buKey, MIN(bu_display) AS buDisplay, COUNT(*) AS rowCount
      FROM ${table} GROUP BY data_date, bu_key ORDER BY data_date, bu_key`).all();
    const sourcesOf = staging.prepare(`SELECT file_index AS fileIndex, COUNT(*) AS rows FROM ${table}
      WHERE data_date = ? AND bu_key = ? GROUP BY file_index ORDER BY file_index`);
    for (const group of list) {
      checkCancel();
      const sources = sourcesOf.all(group.dataDate, group.buKey)
        .map(({ fileIndex, rows }) => ({ name: files[fileIndex].name, sha256: files[fileIndex].sha256, rows }));
      // 来源摘要：类型、读取口径、流水模板结构与来源原件（不论顺序）都相同，才算同一份数据。
      const sourceDigest = digestOf({ ruleVersion: RULE_VERSION, kind, flowHeaders: kind === 'FLOW' ? flowHeaders : null,
        files: sources.map((source) => source.sha256).sort() });
      const entry = { kind, dataDate: group.dataDate, buKey: group.buKey, buDisplay: group.buDisplay, rowCount: group.rowCount,
        sources, sourceDigest };
      if (existingDigests[`${kind}|${group.dataDate}|${group.buKey}`] === sourceDigest) {
        groups.push({ ...entry, unchanged: true });
        continue;
      }
      const fileName = `${randomUUID()}.sqlite`;
      const filePath = path.join(stagingDir, fileName);
      entry.keyCount = kind === 'OP' ? writeOpDataset(staging, filePath, entry, checkCancel) : writeFlowDataset(staging, filePath, entry, checkCancel);
      fsyncFile(filePath);
      groups.push({ ...entry, fileName });
    }
  }
  return groups;
}

function attachDataset(staging, filePath) {
  createFile(filePath).close();
  staging.prepare('ATTACH DATABASE ? AS ds').run(filePath);
  staging.exec('PRAGMA ds.journal_mode = OFF; PRAGMA ds.synchronous = OFF; BEGIN');
}
function detachDataset(staging) { staging.exec('COMMIT; DETACH DATABASE ds'); }

function writeOpDataset(staging, filePath, entry, checkCancel) {
  attachDataset(staging, filePath);
  try {
    staging.exec(`${DDL.meta('ds')}; ${DDL.OP('ds')}`);
    writeMeta(staging, 'ds', { kind: 'OP', date: entry.dataDate, bu: entry.buKey });
    staging.prepare(`INSERT INTO ds.op_rows SELECT account, currency, seq, bu_display, entity, customer_no, account_type, end_balance
      FROM op_raw WHERE data_date = ? AND bu_key = ? ORDER BY account, currency, seq`).run(entry.dataDate, entry.buKey);
    const { keys } = staging.prepare('SELECT COUNT(*) AS keys FROM (SELECT 1 FROM ds.op_rows GROUP BY account, currency)').get();
    checkCancel();
    detachDataset(staging);
    return keys;
  } catch (error) {
    try { staging.exec('ROLLBACK'); } catch (_error) { /* 未开始事务 */ }
    try { staging.exec('DETACH DATABASE ds'); } catch (_error) { /* 未挂上 */ }
    throw error;
  }
}

// 流水按键汇总当日入、出合计（精确十进制），BU 显示值取 UTF-8 字节序最小的一个（同 SQLite MIN）。
function writeFlowDataset(staging, filePath, entry, checkCancel) {
  attachDataset(staging, filePath);
  try {
    staging.exec(`${DDL.meta('ds')}; ${DDL.FLOW('ds')}`);
    writeMeta(staging, 'ds', { kind: 'FLOW', date: entry.dataDate, bu: entry.buKey });
    const insert = staging.prepare('INSERT INTO ds.flow_sums VALUES (?, ?, ?, ?, ?, ?)');
    let current = null;
    let keys = 0;
    let scanned = 0;
    const flush = () => {
      if (!current) return;
      insert.run(current.account, current.currency, current.bu, current.incoming.toString(), current.outgoing.toString(), current.rows);
      keys += 1;
    };
    const rows = staging.prepare(`SELECT account, currency, bu_display AS bu, direction, amount FROM flow_raw
      WHERE data_date = ? AND bu_key = ? ORDER BY account, currency`).iterate(entry.dataDate, entry.buKey);
    for (const row of rows) {
      if (!current || current.account !== row.account || current.currency !== row.currency) {
        flush();
        current = { account: row.account, currency: row.currency, bu: row.bu, incoming: new DecimalSum(), outgoing: new DecimalSum(), rows: 0 };
      } else if (compareUtf8(row.bu, current.bu) < 0) current.bu = row.bu;
      (row.direction === '入' ? current.incoming : current.outgoing).add(row.amount);
      current.rows += 1;
      if (++scanned % 1024 === 0) checkCancel();
    }
    flush();
    checkCancel();
    detachDataset(staging);
    return keys;
  } catch (error) {
    try { staging.exec('ROLLBACK'); } catch (_error) { /* 未开始事务 */ }
    try { staging.exec('DETACH DATABASE ds'); } catch (_error) { /* 未挂上 */ }
    throw error;
  }
}

module.exports = { runImport, RULE_VERSION };
