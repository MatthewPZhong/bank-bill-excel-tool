'use strict';

// v3.2.26：Amazon Inbounds单管理仓储。表由 migrations.ensureAmazonInboundsSupport 建立。
//   只做读写，不做换算：制单日期、当天序号（batch_no）、USD、Ref 由服务层算好传入。
//   v3.2.32 起关联表行的键是（制单日期 batch_date, 当天序号 batch_no）：序号按天编，旧行保留 6 位全局流水。每个写操作一个事务，结束时修订号加 1；
//   调用方带上预检时读到的修订号（expectedRevision），事务内不一致即整体回滚（AmazonInboundsStateChangedError）。
//   覆盖或删除关联表行之前，把原行写进 amazon_inbounds_link_history。

const STATE_ID = 1;
const IN_CHUNK = 400;
const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 2000;

class AmazonInboundsStateChangedError extends Error {
  constructor(expected, actual) {
    super('数据已发生变化，请重新操作');
    this.name = 'AmazonInboundsStateChangedError';
    this.code = 'state-changed';
    this.expectedRevision = expected;
    this.actualRevision = actual;
  }
}

// v3.2.32 关联表加制单日期的迁移（migrations.rebuildAmazonInboundsLinkRows）在启动时备份或重建失败，会留着旧表、
//   下次启动重试。这期间按新口径的读写都做不了：概览、每个写事务和数据管理按日期读关联表的入口先核对，提示重启，
//   不让原始表之类先写进去、再在之后的读取里报错。
class AmazonInboundsMigrationPendingError extends Error {
  constructor() {
    super('Amazon Inbounds单关联表的升级（v3.2.32 增加制单日期）尚未完成，请重启应用后重试；仍不成功请查看活动日志');
    this.name = 'AmazonInboundsMigrationPendingError';
    this.code = 'migration-pending';
  }
}

function assertLinkRowsMigrated(db) {
  const column = db.prepare("SELECT 1 AS found FROM pragma_table_info('amazon_inbounds_link_rows') WHERE name = 'batch_date'").get();
  if (!column) throw new AmazonInboundsMigrationPendingError();
}

const LINK_SELECT = `
  id, batch_date AS batchDate, batch_no AS batchNo, file_name AS fileName, store_name AS storeName, amazon_seller_id AS amazonSellerId,
  statement_number AS statementNumber, shipment_number AS shipmentNumber, payable_inr AS payableInr,
  approved_by AS approvedBy, approved_on AS approvedOn, fx_rate AS fxRate, usd, seller_id AS sellerId, ref,
  raw_row_id AS rawRowId, raw_file_id AS rawFileId, run_id AS runId, updated_at AS updatedAt
`;
const RAW_ROW_SELECT = `
  r.id, r.file_id AS fileId, r.ordinal, r.seq_text AS seqText, r.store_name AS storeName,
  r.amazon_seller_id AS amazonSellerId, r.statement_number AS statementNumber, r.shipment_number AS shipmentNumber,
  r.payable_inr AS payableInr, r.approved_by AS approvedBy, r.approved_on_text AS approvedOnText,
  r.approved_on AS approvedOn, r.fingerprint
`;

// 关联表的排序：制单日期、当天序号。
const LINK_ORDER = 'batch_date, batch_no';

function compareLinkRows(left, right) {
  if (left.batchDate !== right.batchDate) return left.batchDate < right.batchDate ? -1 : 1;
  if (left.batchNo !== right.batchNo) return left.batchNo < right.batchNo ? -1 : 1;
  return 0;
}

// 按制单日期过滤（YYYYMMDD）；不给日期时不过滤。
function batchDateClause(batchDate) {
  return batchDate ? { where: 'WHERE batch_date = ?', params: [batchDate] } : { where: '', params: [] };
}

function getRevision(db) {
  const row = db.prepare('SELECT revision FROM amazon_inbounds_state WHERE id = ?').get(STATE_ID);
  return row ? row.revision : 0;
}

function bumpRevision(db) {
  db.prepare(`
    INSERT INTO amazon_inbounds_state (id, revision) VALUES (?, 1)
    ON CONFLICT(id) DO UPDATE SET revision = revision + 1
  `).run(STATE_ID);
  return getRevision(db);
}

// 写事务：先核对修订号（expectedRevision 为 null / undefined 时不核对），成功后修订号加 1。
function writeTransaction(db, expectedRevision, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    assertLinkRowsMigrated(db);
    const actual = getRevision(db);
    if (expectedRevision !== null && expectedRevision !== undefined && expectedRevision !== actual) {
      throw new AmazonInboundsStateChangedError(expectedRevision, actual);
    }
    const result = work();
    const revision = bumpRevision(db);
    db.exec('COMMIT');
    return { ...result, revision };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* 保留原错误 */ }
    throw error;
  }
}

function chunks(values, size = IN_CHUNK) {
  const result = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function placeholders(count) {
  return Array.from({ length: count }, () => '?').join(', ');
}

function likePattern(query) {
  return `%${String(query).replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function searchClause(query, columns) {
  const text = typeof query === 'string' ? query.trim() : '';
  if (!text) return { where: '', params: [] };
  const pattern = likePattern(text);
  return {
    where: `WHERE ${columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(' OR ')}`,
    params: columns.map(() => pattern)
  };
}

function pageOf({ offset, limit } = {}) {
  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
  return { offset: Number.isInteger(offset) && offset > 0 ? offset : 0, limit: size };
}

function recordHistory(db, operation, recordedAt, rows) {
  if (!rows.length) return;
  const insert = db.prepare(`
    INSERT INTO amazon_inbounds_link_history (operation, recorded_at, batch_no, snapshot_json, raw_row_id)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const row of rows) insert.run(operation, recordedAt, row.batchNo, JSON.stringify(row), row.rawRowId ?? null);
}

function linkRowsByIds(db, ids) {
  const rows = [];
  for (const part of chunks(ids)) {
    rows.push(...db.prepare(`SELECT ${LINK_SELECT} FROM amazon_inbounds_link_rows WHERE id IN (${placeholders(part.length)})`).all(...part));
  }
  return rows;
}

function insertLinkRows(db, rows, { runId = null, updatedAt }) {
  const insert = db.prepare(`
    INSERT INTO amazon_inbounds_link_rows (
      batch_date, batch_no, file_name, store_name, amazon_seller_id, statement_number, shipment_number, payable_inr,
      approved_by, approved_on, fx_rate, usd, seller_id, ref, raw_row_id, raw_file_id, run_id, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    insert.run(
      row.batchDate, row.batchNo, row.fileName, row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber,
      row.payableInr, row.approvedBy, row.approvedOn, row.fxRate, row.usd, row.sellerId, row.ref,
      row.rawRowId ?? null, row.rawFileId ?? null, row.runId ?? runId, updatedAt
    );
  }
}

// 某个制单日期现有的最大当天序号（只看 4 位号；旧行的 6 位全局流水不参与按天编号）。
function getMaxBatchNumber(db, batchDate) {
  const row = db.prepare(`
    SELECT MAX(batch_no) AS maxBatch FROM amazon_inbounds_link_rows WHERE batch_date = ? AND length(batch_no) = 4
  `).get(String(batchDate || ''));
  return row && row.maxBatch ? Number(row.maxBatch) : 0;
}

function getOverview(db) {
  assertLinkRowsMigrated(db);
  const pending = db.prepare(`
    SELECT COUNT(*) AS fileCount, COALESCE(SUM(row_count), 0) AS rowCount
    FROM amazon_inbounds_raw_files WHERE status = 'pending'
  `).get();
  const files = db.prepare('SELECT COUNT(*) AS total FROM amazon_inbounds_raw_files').get();
  const links = db.prepare('SELECT COUNT(*) AS total FROM amazon_inbounds_link_rows').get();
  return {
    revision: getRevision(db),
    pendingFileCount: pending.fileCount,
    pendingRowCount: pending.rowCount,
    rawFileCount: files.total,
    linkRowCount: links.total
  };
}

// 指纹 → 库内原始行（带所属文件的名称与状态）。
function findRawRowsByFingerprints(db, fingerprints) {
  const found = new Map();
  for (const part of chunks([...new Set(fingerprints)])) {
    const rows = db.prepare(`
      SELECT r.fingerprint, r.id AS rawRowId, r.file_id AS fileId, f.file_name AS fileName, f.status AS fileStatus
      FROM amazon_inbounds_raw_rows r JOIN amazon_inbounds_raw_files f ON f.id = r.file_id
      WHERE r.fingerprint IN (${placeholders(part.length)})
    `).all(...part);
    for (const row of rows) found.set(row.fingerprint, row);
  }
  return found;
}

// 新导入的原始表入库，状态为待制单。指纹唯一：有行已在库内时由唯一约束拦下并整体回滚。
function insertRawFiles(db, { files, importedAt, expectedRevision }) {
  return writeTransaction(db, expectedRevision, () => {
    const insertFile = db.prepare(`
      INSERT INTO amazon_inbounds_raw_files (file_name, imported_at, row_count, status) VALUES (?, ?, ?, 'pending')
    `);
    const insertRow = db.prepare(`
      INSERT INTO amazon_inbounds_raw_rows (
        file_id, ordinal, seq_text, store_name, amazon_seller_id, statement_number, shipment_number,
        payable_inr, approved_by, approved_on_text, approved_on, fingerprint
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const fileIds = [];
    let rowCount = 0;
    for (const file of files) {
      const fileId = Number(insertFile.run(file.fileName, importedAt, file.rows.length).lastInsertRowid);
      fileIds.push(fileId);
      for (const row of file.rows) {
        insertRow.run(
          fileId, row.ordinal, row.seqText, row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber,
          row.payableInr, row.approvedBy, row.approvedOnText, row.approvedOn, row.fingerprint
        );
        rowCount += 1;
      }
    }
    return { fileIds, rowCount };
  });
}

// 待制单的原始行，按文件导入顺序、文件内行序。
function listPendingRawRows(db) {
  return db.prepare(`
    SELECT ${RAW_ROW_SELECT}, f.file_name AS fileName
    FROM amazon_inbounds_raw_rows r JOIN amazon_inbounds_raw_files f ON f.id = r.file_id
    WHERE f.status = 'pending'
    ORDER BY f.id, r.ordinal
  `).all();
}

// 重新制单的输入：指定的原始行（同样的顺序）及各自现有的关联表行（没有则为 null）。
function listRemakeItems(db, rawRowIds) {
  const rawRows = [];
  for (const part of chunks([...new Set(rawRowIds)])) {
    rawRows.push(...db.prepare(`
      SELECT ${RAW_ROW_SELECT}, f.file_name AS fileName, f.status AS fileStatus
      FROM amazon_inbounds_raw_rows r JOIN amazon_inbounds_raw_files f ON f.id = r.file_id
      WHERE r.id IN (${placeholders(part.length)})
    `).all(...part));
  }
  rawRows.sort((left, right) => left.fileId - right.fileId || left.ordinal - right.ordinal);
  const linkByRawRow = new Map();
  for (const part of chunks(rawRows.map((row) => row.id))) {
    const rows = db.prepare(`
      SELECT ${LINK_SELECT} FROM amazon_inbounds_link_rows WHERE raw_row_id IN (${placeholders(part.length)})
    `).all(...part);
    for (const row of rows) linkByRawRow.set(row.rawRowId, row);
  }
  return rawRows.map((rawRow) => ({ rawRow, linkRow: linkByRawRow.get(rawRow.id) || null }));
}

// 制单 / 重新制单落库：写运行记录、新增关联表行、覆盖已有行的汇率 / USD / Ref，并把涉及的文件标为已制单。
//   inserts：新行（含 batchDate、batchNo、rawRowId、rawFileId）；updates：[{ id, fxRate, usd, ref }]。
//   运行记录的 ref 存制单日期，batch_from / batch_to 存本次涉及的行里最小、最大的 payment_id（日期-当天序号）。
function applyRun(db, { expectedRevision, kind, fxRate, ref, createdAt, inserts = [], updates = [], linkedFileIds = [], historyOperation }) {
  if (!inserts.length && !updates.length) throw new TypeError('没有需要制单的行');
  return writeTransaction(db, expectedRevision, () => {
    const before = linkRowsByIds(db, updates.map((item) => item.id));
    if (before.length !== updates.length) throw new AmazonInboundsStateChangedError(expectedRevision, getRevision(db));
    const batchNumbers = [...inserts, ...before].map((row) => `${row.batchDate}-${row.batchNo}`).sort();
    const runId = Number(db.prepare(`
      INSERT INTO amazon_inbounds_runs (kind, fx_rate, ref, row_count, batch_from, batch_to, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(kind, fxRate, ref, batchNumbers.length, batchNumbers[0], batchNumbers[batchNumbers.length - 1], createdAt).lastInsertRowid);

    recordHistory(db, historyOperation, createdAt, before);
    const update = db.prepare(`
      UPDATE amazon_inbounds_link_rows SET fx_rate = ?, usd = ?, ref = ?, run_id = ?, updated_at = ? WHERE id = ?
    `);
    for (const item of updates) update.run(item.fxRate, item.usd, item.ref, runId, createdAt, item.id);
    insertLinkRows(db, inserts, { runId, updatedAt: createdAt });

    const markLinked = db.prepare("UPDATE amazon_inbounds_raw_files SET status = 'linked' WHERE id = ?");
    for (const fileId of new Set(linkedFileIds)) markLinked.run(fileId);
    return {
      run: {
        id: runId, kind, fxRate, ref, createdAt, rowCount: batchNumbers.length,
        batchFrom: batchNumbers[0], batchTo: batchNumbers[batchNumbers.length - 1],
        insertedRows: inserts.length, updatedRows: updates.length
      }
    };
  });
}

function getRun(db, runId) {
  return db.prepare(`
    SELECT id, kind, fx_rate AS fxRate, ref, row_count AS rowCount, batch_from AS batchFrom, batch_to AS batchTo,
      created_at AS createdAt
    FROM amazon_inbounds_runs WHERE id = ?
  `).get(runId) || null;
}

// 关联表的一页，按制单日期、当天序号排序；给了 batchDate（YYYYMMDD）时只取这一天。
//   按内容查询由服务层在显示文本上做（金额、时间的显示写法与存储写法不同）。
function listLinkRows(db, options = {}) {
  assertLinkRowsMigrated(db);
  const { offset, limit } = pageOf(options);
  const { where, params } = batchDateClause(options.batchDate);
  const total = db.prepare(`SELECT COUNT(*) AS total FROM amazon_inbounds_link_rows ${where}`).get(...params).total;
  const rows = db.prepare(`
    SELECT ${LINK_SELECT} FROM amazon_inbounds_link_rows ${where} ORDER BY ${LINK_ORDER} LIMIT ? OFFSET ?
  `).all(...params, limit, offset);
  return { total, offset, rows };
}

function countLinkRows(db, { batchDate } = {}) {
  assertLinkRowsMigrated(db);
  const { where, params } = batchDateClause(batchDate);
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM amazon_inbounds_link_rows ${where}`).get(...params).total);
}

// 按 id 取关联表行，按制单日期、当天序号排序；已不存在的 id 不返回。
function listLinkRowsByIds(db, ids) {
  return linkRowsByIds(db, Array.isArray(ids) ? ids : []).sort(compareLinkRows);
}

function countLinkRowsByRun(db, runId) {
  return db.prepare('SELECT COUNT(*) AS total FROM amazon_inbounds_link_rows WHERE run_id = ?').get(runId).total;
}

// 某次运行的行现在的行数与 payment_id（制单日期-当天序号）起止，取法与运行记录相同（字符串最小、最大）。
//   回导可能改了这些行的日期、号码或删掉边界行，运行记录里存的起止会过时；没有行时 first、last 为 null。
function linkRowRangeByRun(db, runId) {
  const row = db.prepare(`
    SELECT COUNT(*) AS total, MIN(batch_date || '-' || batch_no) AS first, MAX(batch_date || '-' || batch_no) AS last
    FROM amazon_inbounds_link_rows WHERE run_id = ?
  `).get(runId);
  return { total: row.total, first: row.first ?? null, last: row.last ?? null };
}

// 已制单、但关联表里已经没有对应行的原始行（它的关联表行被回导删掉，或来源被换给了别的行），
//   连同它离开关联表时那一行的快照（没有留痕时为 null）。回导关联表时用来把恢复回来的行挂回原始行。
function listDetachedRawRows(db) {
  const rows = db.prepare(`
    SELECT r.id AS rawRowId, r.file_id AS rawFileId, r.store_name AS storeName, r.amazon_seller_id AS amazonSellerId,
      r.statement_number AS statementNumber, r.shipment_number AS shipmentNumber, r.payable_inr AS payableInr,
      r.approved_by AS approvedBy, r.approved_on AS approvedOn,
      (SELECT h.snapshot_json FROM amazon_inbounds_link_history h
        WHERE h.raw_row_id = r.id ORDER BY h.id DESC LIMIT 1) AS lastSnapshotJson
    FROM amazon_inbounds_raw_rows r JOIN amazon_inbounds_raw_files f ON f.id = r.file_id
    WHERE f.status = 'linked'
      AND NOT EXISTS (SELECT 1 FROM amazon_inbounds_link_rows l WHERE l.raw_row_id = r.id)
    ORDER BY r.id
  `).all();
  return rows.map(({ lastSnapshotJson, ...row }) => ({ ...row, lastSnapshot: lastSnapshotJson ? JSON.parse(lastSnapshotJson) : null }));
}

// 原始行在关联表里留过痕的写法（7 个业务列，不重复）：回导、重新制单、删除之前留下的每一份快照都算。
//   回导关联表时按这些写法把行认回原始行——导回的可能是较早导出的文件，行里是某一次更正之前的写法；
//   只按现在的写法认的话，认不出来的行会按号码沿用来源，而那个号可能已经是另一笔的了。
//   只列仍在库里的原始行；与它现在挂着的那一行写法相同的不列（调用方手里已经有了）。
const WRITING_COLUMNS = Object.freeze([
  ['storeName', 'store_name'], ['amazonSellerId', 'amazon_seller_id'], ['statementNumber', 'statement_number'],
  ['shipmentNumber', 'shipment_number'], ['payableInr', 'payable_inr'], ['approvedBy', 'approved_by'], ['approvedOn', 'approved_on']
]);

function listFormerLinkWritings(db) {
  const written = ([field]) => `json_extract(h.snapshot_json, '$.${field}')`;
  return db.prepare(`
    SELECT h.raw_row_id AS rawRowId, ${WRITING_COLUMNS.map((item) => `${written(item)} AS ${item[0]}`).join(', ')}
    FROM amazon_inbounds_link_history h
    JOIN amazon_inbounds_raw_rows r ON r.id = h.raw_row_id
    LEFT JOIN amazon_inbounds_link_rows l ON l.raw_row_id = h.raw_row_id
    WHERE l.id IS NULL OR NOT (${WRITING_COLUMNS.map((item) => `${written(item)} IS l.${item[1]}`).join(' AND ')})
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
    ORDER BY h.raw_row_id, MIN(h.id)
  `).all();
}

// 全部关联表行；给了 batchDate（YYYYMMDD）时只取这一天。
function listAllLinkRows(db, { batchDate } = {}) {
  assertLinkRowsMigrated(db);
  const { where, params } = batchDateClause(batchDate);
  return db.prepare(`SELECT ${LINK_SELECT} FROM amazon_inbounds_link_rows ${where} ORDER BY ${LINK_ORDER}`).all(...params);
}

function listLinkRowsByRun(db, runId) {
  return db.prepare(`SELECT ${LINK_SELECT} FROM amazon_inbounds_link_rows WHERE run_id = ? ORDER BY ${LINK_ORDER}`).all(runId);
}

// 导入时间的本机日期（YYYY-MM-DD）条件；不给日期时不限。
function importedDateClause(importedDate, alias = '') {
  return importedDate
    ? { condition: `substr(${alias}imported_at, 1, 10) = ?`, params: [importedDate] }
    : { condition: '', params: [] };
}

// 原始表文件列表：query 按文件名查，importedDate（YYYY-MM-DD）按导入时间的本机日期过滤，两者同时给时取交集。
function listRawFiles(db, { query, importedDate } = {}) {
  const search = searchClause(query, ['f.file_name']);
  const dated = importedDateClause(importedDate, 'f.');
  const conditions = [search.where.replace(/^WHERE /, ''), dated.condition].filter(Boolean);
  const where = conditions.length ? `WHERE ${conditions.map((item) => `(${item})`).join(' AND ')}` : '';
  return db.prepare(`
    SELECT f.id, f.file_name AS fileName, f.imported_at AS importedAt, f.row_count AS rowCount, f.status,
      (SELECT COUNT(*) FROM amazon_inbounds_link_rows l WHERE l.raw_file_id = f.id) AS linkRowCount
    FROM amazon_inbounds_raw_files f ${where} ORDER BY f.id DESC
  `).all(...search.params, ...dated.params);
}

// 待制单的原始表文件（导入顺序）：制单前核对文件名能不能生成 Ref。
function listPendingRawFiles(db) {
  return db.prepare(`
    SELECT id, file_name AS fileName, imported_at AS importedAt, row_count AS rowCount
    FROM amazon_inbounds_raw_files WHERE status = 'pending' ORDER BY id
  `).all();
}

// limit 给了就只取前这么多行（【查看】用）；file.rowCount 始终是整份的行数。
function getRawFile(db, fileId, { limit = null } = {}) {
  const file = db.prepare(`
    SELECT f.id, f.file_name AS fileName, f.imported_at AS importedAt, f.row_count AS rowCount, f.status,
      (SELECT COUNT(*) FROM amazon_inbounds_link_rows l WHERE l.raw_file_id = f.id) AS linkRowCount
    FROM amazon_inbounds_raw_files f WHERE f.id = ?
  `).get(fileId);
  if (!file) return null;
  const rows = Number.isInteger(limit)
    ? db.prepare(`SELECT ${RAW_ROW_SELECT} FROM amazon_inbounds_raw_rows r WHERE r.file_id = ? ORDER BY r.ordinal LIMIT ?`).all(fileId, limit)
    : db.prepare(`SELECT ${RAW_ROW_SELECT} FROM amazon_inbounds_raw_rows r WHERE r.file_id = ? ORDER BY r.ordinal`).all(fileId);
  return { file, rows };
}

// 某个导入日期（YYYY-MM-DD，本机日期）的文件数与合计行数；不给日期时为全部文件。导出前先看量，不读明细。
function summarizeRawFilesByImportedDate(db, { importedDate } = {}) {
  const { condition, params } = importedDateClause(importedDate);
  const found = db.prepare(`
    SELECT COUNT(*) AS fileCount, COALESCE(SUM(row_count), 0) AS rowCount
    FROM amazon_inbounds_raw_files ${condition ? `WHERE ${condition}` : ''}
  `).get(...params);
  return { fileCount: Number(found.fileCount), rowCount: Number(found.rowCount) };
}

// 某个导入日期的文件及其行（不给日期时为全部文件），按导入顺序。
function listRawFilesByImportedDate(db, { importedDate } = {}) {
  const { condition, params } = importedDateClause(importedDate);
  const files = db.prepare(`
    SELECT id, file_name AS fileName, imported_at AS importedAt, row_count AS rowCount, status
    FROM amazon_inbounds_raw_files ${condition ? `WHERE ${condition}` : ''}
    ORDER BY id
  `).all(...params);
  const rowsOf = db.prepare(`SELECT ${RAW_ROW_SELECT} FROM amazon_inbounds_raw_rows r WHERE r.file_id = ? ORDER BY r.ordinal`);
  return files.map((file) => ({ file, rows: rowsOf.all(file.id) }));
}

// 删除一个原始表文件：连同它的原始行、由它制单生成的关联表行一起删除，关联表行先留痕。在调用方的写事务里执行。
function removeRawFile(db, fileId, { expectedRevision, recordedAt, historyOperation }) {
  const file = db.prepare('SELECT id, file_name AS fileName FROM amazon_inbounds_raw_files WHERE id = ?').get(fileId);
  if (!file) throw new AmazonInboundsStateChangedError(expectedRevision, getRevision(db));
  const linkRows = db.prepare(`SELECT ${LINK_SELECT} FROM amazon_inbounds_link_rows WHERE raw_file_id = ? ORDER BY ${LINK_ORDER}`).all(fileId);
  recordHistory(db, historyOperation, recordedAt, linkRows);
  db.prepare('DELETE FROM amazon_inbounds_link_rows WHERE raw_file_id = ?').run(fileId);
  const deletedRawRows = Number(db.prepare('DELETE FROM amazon_inbounds_raw_rows WHERE file_id = ?').run(fileId).changes);
  db.prepare('DELETE FROM amazon_inbounds_raw_files WHERE id = ?').run(fileId);
  return { fileName: file.fileName, deletedRawRows, deletedLinkRows: linkRows.length };
}

function deleteRawFile(db, { fileId, ...options }) {
  return writeTransaction(db, options.expectedRevision, () => removeRawFile(db, fileId, options));
}

// 整批删除原始表文件（v3.2.37 数据管理【删除】）：一个事务，有一个文件删不了就都不删。
function deleteRawFiles(db, { fileIds, ...options }) {
  return writeTransaction(db, options.expectedRevision, () => {
    const removed = fileIds.map((fileId) => removeRawFile(db, fileId, options));
    const sum = (key) => removed.reduce((total, item) => total + item[key], 0);
    return { deletedFiles: removed.length, deletedRawRows: sum('deletedRawRows'), deletedLinkRows: sum('deletedLinkRows') };
  });
}

// 回导关联表（整表替换，或只替换某一个制单日期，由调用方给出的 removedIds / modified 决定）：删除、修改的行先留痕。
//   数据管理整批删除结果表 / 关联表（v3.2.37）也走这里，只传 removedIds。
//   修改的行与库里那一行的键（制单日期、当天序号）相同，键不改。来源（原始行、原始文件、运行 id）由调用方按业务列算好带在行上：
//   修改的行没带来源时保留原来的；新增的行没带时没有来源。来源可能在行之间互换，所以先清空再写，避免中途撞上唯一索引。
function replaceLinkRows(db, { expectedRevision, removedIds = [], modified = [], added = [], recordedAt, updateOperation, deleteOperation }) {
  return writeTransaction(db, expectedRevision, () => {
    const removedRows = linkRowsByIds(db, removedIds);
    const modifiedBefore = linkRowsByIds(db, modified.map((item) => item.id));
    if (removedRows.length !== removedIds.length || modifiedBefore.length !== modified.length) {
      throw new AmazonInboundsStateChangedError(expectedRevision, getRevision(db));
    }
    recordHistory(db, deleteOperation, recordedAt, removedRows);
    recordHistory(db, updateOperation, recordedAt, modifiedBefore);
    for (const part of chunks(removedIds)) {
      db.prepare(`DELETE FROM amazon_inbounds_link_rows WHERE id IN (${placeholders(part.length)})`).run(...part);
    }
    const beforeById = new Map(modifiedBefore.map((row) => [row.id, row]));
    for (const part of chunks(modified.map((item) => item.id))) {
      db.prepare(`UPDATE amazon_inbounds_link_rows SET raw_row_id = NULL WHERE id IN (${placeholders(part.length)})`).run(...part);
    }
    const update = db.prepare(`
      UPDATE amazon_inbounds_link_rows SET
        file_name = ?, store_name = ?, amazon_seller_id = ?, statement_number = ?, shipment_number = ?, payable_inr = ?,
        approved_by = ?, approved_on = ?, fx_rate = ?, usd = ?, seller_id = ?, ref = ?,
        raw_row_id = ?, raw_file_id = ?, run_id = ?, updated_at = ?
      WHERE id = ?
    `);
    for (const { id, row } of modified) {
      const source = row.rawRowId === undefined ? beforeById.get(id) : row;
      update.run(
        row.fileName, row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber, row.payableInr,
        row.approvedBy, row.approvedOn, row.fxRate, row.usd, row.sellerId, row.ref,
        source.rawRowId ?? null, source.rawFileId ?? null, source.runId ?? null, recordedAt, id
      );
    }
    insertLinkRows(db, added, { runId: null, updatedAt: recordedAt });
    return { removed: removedRows.length, modified: modified.length, added: added.length };
  });
}

function countLinkHistory(db) {
  return db.prepare('SELECT COUNT(*) AS total FROM amazon_inbounds_link_history').get().total;
}

function listLinkHistory(db, { batchNo } = {}) {
  const rows = batchNo
    ? db.prepare('SELECT operation, recorded_at AS recordedAt, batch_no AS batchNo, snapshot_json AS snapshotJson FROM amazon_inbounds_link_history WHERE batch_no = ? ORDER BY id').all(batchNo)
    : db.prepare('SELECT operation, recorded_at AS recordedAt, batch_no AS batchNo, snapshot_json AS snapshotJson FROM amazon_inbounds_link_history ORDER BY id').all();
  return rows.map(({ snapshotJson, ...rest }) => ({ ...rest, snapshot: JSON.parse(snapshotJson) }));
}

module.exports = {
  AmazonInboundsMigrationPendingError,
  AmazonInboundsStateChangedError,
  DEFAULT_PAGE_SIZE,
  applyRun,
  countLinkHistory,
  countLinkRows,
  countLinkRowsByRun,
  linkRowRangeByRun,
  deleteRawFile,
  deleteRawFiles,
  findRawRowsByFingerprints,
  getMaxBatchNumber,
  getOverview,
  getRawFile,
  getRevision,
  getRun,
  insertRawFiles,
  listAllLinkRows,
  listDetachedRawRows,
  listFormerLinkWritings,
  listLinkHistory,
  listLinkRows,
  listLinkRowsByIds,
  listLinkRowsByRun,
  listPendingRawFiles,
  listPendingRawRows,
  listRawFiles,
  listRawFilesByImportedDate,
  summarizeRawFilesByImportedDate,
  listRemakeItems,
  pageOf,
  replaceLinkRows
};
