'use strict';

// v3.2.33：线下调拨单制作仓储。表由 migrations.ensureOfflineAllocationSupport 建立。
//   只做读写：映射校验、取值、行内容键由服务层算好传入。每个写操作一个事务，结束时修订号加 1；
//   带上读取时的修订号（expectedRevision）的写入，事务内不一致即整体回滚。

const { FIELD_KEYS } = require('../offline-allocation/definitions');

const STATE_ID = 1;
const IN_CHUNK = 400;
const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 2000;
const STATE_CHANGED_CODE = 'state-changed';

class OfflineAllocationStateChangedError extends Error {
  constructor(expected, actual) {
    super('数据已发生变化，请重新操作');
    this.name = 'OfflineAllocationStateChangedError';
    this.code = STATE_CHANGED_CODE;
    this.expectedRevision = expected;
    this.actualRevision = actual;
  }
}

const FIELD_COLUMNS = FIELD_KEYS.join(', ');
const ROW_SELECT = `
  r.id, r.file_id AS fileId, r.source_row_number AS sourceRowNumber, f.file_name AS fileName, f.imported_at AS importedAt,
  ${FIELD_KEYS.map((key) => `r.${key}`).join(', ')}
`;
const FILE_SELECT = `
  id, batch_id AS batchId, file_name AS fileName, file_extension AS extension, size_bytes AS sizeBytes, sha256,
  template_name AS templateName, row_count AS rowCount, imported_at AS importedAt
`;

function getRevision(db) {
  const row = db.prepare('SELECT revision FROM offline_allocation_state WHERE id = ?').get(STATE_ID);
  return row ? row.revision : 0;
}

function writeTransaction(db, expectedRevision, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const actual = getRevision(db);
    if (expectedRevision !== null && expectedRevision !== undefined && expectedRevision !== actual) {
      throw new OfflineAllocationStateChangedError(expectedRevision, actual);
    }
    const result = work();
    db.prepare(`
      INSERT INTO offline_allocation_state (id, revision) VALUES (?, 1)
      ON CONFLICT(id) DO UPDATE SET revision = revision + 1
    `).run(STATE_ID);
    const revision = getRevision(db);
    db.exec('COMMIT');
    return { ...result, revision };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* 保留原错误 */ }
    throw error;
  }
}

function chunks(values) {
  const result = [];
  for (let index = 0; index < values.length; index += IN_CHUNK) result.push(values.slice(index, index + IN_CHUNK));
  return result;
}

const placeholders = (count) => Array.from({ length: count }, () => '?').join(', ');

function pageOf({ offset, limit } = {}) {
  return {
    offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
    limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE
  };
}

// 生成日期（YYYY-MM-DD，空为全部）与查询文字（任一列包含即命中）。
function filterClause({ date = '', query = '' } = {}, dateColumn, searchColumns) {
  const conditions = [];
  const params = [];
  if (date) {
    conditions.push(`substr(${dateColumn}, 1, 10) = ?`);
    params.push(date);
  }
  const text = typeof query === 'string' ? query.trim() : '';
  if (text) {
    const pattern = `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    conditions.push(`(${searchColumns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    params.push(...searchColumns.map(() => pattern));
  }
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

// ---------- 模板 ----------

// 账号按字节读：Electron 自带的 SQLite 读文字列时遇到空字符（NUL）就截断、也不报错，旧版本存下的 00A<NUL>B 会变成另一个账号 00A（资金红线）。
//   整段读出来，保存、制单、导出时才拦得住；已截断的话，改别的内容再保存就会把错的写回去。
const TEXT_DECODER = new TextDecoder('utf-8', { ignoreBOM: true });
const fullText = (bytes) => (bytes && bytes.length ? TEXT_DECODER.decode(bytes) : '');

function templateFromRow(db, row) {
  return {
    id: row.id,
    name: row.name,
    headers: JSON.parse(row.headers_json),
    headersKey: row.headers_key,
    featureFilters: JSON.parse(row.feature_filters_json),
    rowFilter: JSON.parse(row.row_filter_json),
    dateFormat: row.date_format,
    updatedAt: row.updated_at,
    mappings: db.prepare(`
      SELECT field, mode, sources_json AS sourcesJson, CAST(value AS BLOB) AS value FROM offline_allocation_mappings WHERE template_id = ? ORDER BY rowid
    `).all(row.id).map(({ sourcesJson, value, ...mapping }) => ({ ...mapping, value: fullText(value), sources: JSON.parse(sourcesJson) })),
    accountMappings: db.prepare(`
      SELECT CAST(bill_account AS BLOB) AS billAccount, CAST(office_account AS BLOB) AS officeAccount
      FROM offline_allocation_account_mappings WHERE template_id = ? ORDER BY ordinal
    `).all(row.id).map((mapping) => ({ billAccount: fullText(mapping.billAccount), officeAccount: fullText(mapping.officeAccount) })),
    allocationStrategies: db.prepare(`
      SELECT payer_account AS payerAccount, payee_account AS payeeAccount
      FROM offline_allocation_strategies WHERE template_id = ? ORDER BY ordinal
    `).all(row.id).map((strategy) => ({ ...strategy }))
  };
}

function listTemplates(db) {
  return db.prepare('SELECT * FROM offline_allocation_templates ORDER BY name, id').all().map((row) => templateFromRow(db, row));
}

function getTemplate(db, templateId) {
  const row = db.prepare('SELECT * FROM offline_allocation_templates WHERE id = ?').get(templateId);
  return row ? templateFromRow(db, row) : null;
}

function writeMappings(db, templateId, mappings) {
  db.prepare('DELETE FROM offline_allocation_mappings WHERE template_id = ?').run(templateId);
  const insert = db.prepare('INSERT INTO offline_allocation_mappings (template_id, field, mode, sources_json, value) VALUES (?, ?, ?, ?, ?)');
  mappings.forEach((mapping) => insert.run(templateId, mapping.field, mapping.mode, JSON.stringify(mapping.sources), mapping.value));
}

function writeAccountMappings(db, templateId, accountMappings) {
  db.prepare('DELETE FROM offline_allocation_account_mappings WHERE template_id = ?').run(templateId);
  const insert = db.prepare(`
    INSERT INTO offline_allocation_account_mappings (template_id, ordinal, bill_account, office_account) VALUES (?, ?, ?, ?)
  `);
  accountMappings.forEach((mapping, index) => insert.run(templateId, index + 1, mapping.billAccount, mapping.officeAccount));
}

function writeAllocationStrategies(db, templateId, allocationStrategies) {
  db.prepare('DELETE FROM offline_allocation_strategies WHERE template_id = ?').run(templateId);
  const insert = db.prepare('INSERT INTO offline_allocation_strategies (template_id, ordinal, payer_account, payee_account) VALUES (?, ?, ?, ?)');
  allocationStrategies.forEach((strategy, index) => insert.run(templateId, index + 1, strategy.payerAccount, strategy.payeeAccount));
}

function insertTemplate(db, template, updatedAt) {
  const templateId = Number(db.prepare(`
    INSERT INTO offline_allocation_templates (name, headers_json, headers_key, feature_filters_json, row_filter_json, date_format, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    template.name, JSON.stringify(template.headers), template.headersKey, JSON.stringify(template.featureFilters),
    JSON.stringify(template.rowFilter), template.dateFormat, updatedAt
  ).lastInsertRowid);
  writeMappings(db, templateId, template.mappings);
  writeAccountMappings(db, templateId, template.accountMappings);
  writeAllocationStrategies(db, templateId, template.allocationStrategies);
  return templateId;
}

function removeTemplate(db, templateId) {
  db.prepare('DELETE FROM offline_allocation_mappings WHERE template_id = ?').run(templateId);
  db.prepare('DELETE FROM offline_allocation_account_mappings WHERE template_id = ?').run(templateId);
  db.prepare('DELETE FROM offline_allocation_strategies WHERE template_id = ?').run(templateId);
  return Number(db.prepare('DELETE FROM offline_allocation_templates WHERE id = ?').run(templateId).changes);
}

// 新增模板；replaceIds 里的旧模板（模板配置里的同名模板）在同一事务内先删掉。
function saveTemplates(db, { templates, replaceIds = [], updatedAt, expectedRevision }) {
  return writeTransaction(db, expectedRevision, () => {
    replaceIds.forEach((templateId) => removeTemplate(db, templateId));
    return { templateIds: templates.map((template) => insertTemplate(db, template, updatedAt)) };
  });
}

// 只更新传入的项；模板已不存在时报修订冲突，让界面重新读取。
function updateTemplate(db, { templateId, changes, updatedAt, expectedRevision }) {
  return writeTransaction(db, expectedRevision, () => {
    const columns = [];
    const params = [];
    const set = (column, value) => {
      columns.push(`${column} = ?`);
      params.push(value);
    };
    if (changes.name !== undefined) set('name', changes.name);
    if (changes.headers !== undefined) {
      set('headers_json', JSON.stringify(changes.headers));
      set('headers_key', changes.headersKey);
    }
    if (changes.featureFilters !== undefined) set('feature_filters_json', JSON.stringify(changes.featureFilters));
    if (changes.rowFilter !== undefined) set('row_filter_json', JSON.stringify(changes.rowFilter));
    if (changes.dateFormat !== undefined) set('date_format', changes.dateFormat);
    set('updated_at', updatedAt);
    const updated = db.prepare(`UPDATE offline_allocation_templates SET ${columns.join(', ')} WHERE id = ?`).run(...params, templateId);
    if (!Number(updated.changes)) throw new OfflineAllocationStateChangedError(expectedRevision, getRevision(db));
    if (changes.mappings !== undefined) writeMappings(db, templateId, changes.mappings);
    if (changes.accountMappings !== undefined) writeAccountMappings(db, templateId, changes.accountMappings);
    if (changes.allocationStrategies !== undefined) writeAllocationStrategies(db, templateId, changes.allocationStrategies);
    return {};
  });
}

function deleteTemplate(db, { templateId, expectedRevision }) {
  return writeTransaction(db, expectedRevision, () => ({ deleted: removeTemplate(db, templateId) }));
}

// ---------- 原始账单与调拨单 ----------

function getOverview(db) {
  const count = (table) => db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
  return {
    revision: getRevision(db),
    templateCount: count('offline_allocation_templates'),
    fileCount: count('offline_allocation_source_files'),
    rowCount: count('offline_allocation_rows')
  };
}

function findSourceFilesBySha256(db, digests) {
  return chunks([...new Set(digests)]).flatMap((part) => db.prepare(`
    SELECT ${FILE_SELECT} FROM offline_allocation_source_files WHERE sha256 IN (${placeholders(part.length)})
  `).all(...part));
}

// 行内容键 → 已有该内容的全部来源文件 { fileId, fileName, importedAt }（excludeFileIds：本次要替换掉的文件不算）。
function findContentKeyOwners(db, { contentKeys, excludeFileIds = [] }) {
  const owners = new Map();
  const excluded = new Set(excludeFileIds);
  chunks([...new Set(contentKeys)]).forEach((part) => {
    db.prepare(`
      SELECT DISTINCT r.content_key AS contentKey, r.file_id AS fileId, f.file_name AS fileName, f.imported_at AS importedAt
      FROM offline_allocation_rows r JOIN offline_allocation_source_files f ON f.id = r.file_id
      WHERE r.content_key IN (${placeholders(part.length)}) ORDER BY r.file_id
    `).all(...part).forEach(({ contentKey, ...file }) => {
      if (!excluded.has(file.fileId)) owners.set(contentKey, [...(owners.get(contentKey) || []), file]);
    });
  });
  return owners;
}

function removeSourceFile(db, fileId) {
  const rowCount = Number(db.prepare('DELETE FROM offline_allocation_rows WHERE file_id = ?').run(fileId).changes);
  const deleted = Number(db.prepare('DELETE FROM offline_allocation_source_files WHERE id = ?').run(fileId).changes);
  return { deleted, rowCount };
}

// 一次导入：先删掉被替换的同内容文件及其行，再按选择顺序写入。行号顺序即导出顺序。
function commitImport(db, { batchId, files, replaceFileIds = [], importedAt, expectedRevision }) {
  return writeTransaction(db, expectedRevision, () => {
    const replacedRowCount = replaceFileIds.reduce((total, fileId) => total + removeSourceFile(db, fileId).rowCount, 0);
    const insertFile = db.prepare(`
      INSERT INTO offline_allocation_source_files (batch_id, file_name, file_extension, size_bytes, sha256, template_name, row_count, imported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRow = db.prepare(`
      INSERT INTO offline_allocation_rows (file_id, source_row_number, ${FIELD_COLUMNS}, content_key)
      VALUES (?, ?, ${placeholders(FIELD_KEYS.length)}, ?)
    `);
    let rowCount = 0;
    files.forEach((file) => {
      const fileId = Number(insertFile.run(
        batchId, file.fileName, file.extension, file.sizeBytes, file.sha256, file.templateName, file.rows.length, importedAt
      ).lastInsertRowid);
      file.rows.forEach((row) => insertRow.run(fileId, row.sourceRowNumber, ...row.values, row.contentKey));
      rowCount += file.rows.length;
    });
    return { rowCount, fileCount: files.length, replacedRowCount };
  });
}

const ROW_FROM = 'FROM offline_allocation_rows r JOIN offline_allocation_source_files f ON f.id = r.file_id';
const rowFilter = (filter) => filterClause(filter, 'f.imported_at', [...FIELD_KEYS.map((key) => `r.${key}`), 'f.file_name']);
const fileFilter = (filter) => filterClause(filter, 'imported_at', ['file_name', 'template_name']);

const toRow = (row) => ({
  id: row.id,
  fileId: row.fileId,
  fileName: row.fileName,
  importedAt: row.importedAt,
  sourceRowNumber: row.sourceRowNumber,
  values: FIELD_KEYS.map((key) => row[key])
});

// 最近生成的排在最前面，同一次导入内保持账单里的顺序。
function listRows(db, payload = {}) {
  const { where, params } = rowFilter(payload);
  const { offset, limit } = pageOf(payload);
  return {
    revision: getRevision(db),
    total: db.prepare(`SELECT COUNT(*) AS total ${ROW_FROM} ${where}`).get(...params).total,
    rows: db.prepare(`SELECT ${ROW_SELECT} ${ROW_FROM} ${where} ORDER BY f.imported_at DESC, r.id LIMIT ? OFFSET ?`)
      .all(...params, limit, offset).map(toRow)
  };
}

function countRows(db, payload = {}) {
  const { where, params } = rowFilter(payload);
  return db.prepare(`SELECT COUNT(*) AS total ${ROW_FROM} ${where}`).get(...params).total;
}

// 导出用：按生成先后排列，逐行读取。batchId 给出时只取那一次导入生成的行。
function listRowsForExport(db, { date = '', query = '', batchId = '' } = {}) {
  if (batchId) {
    return db.prepare(`SELECT ${ROW_SELECT} ${ROW_FROM} WHERE f.batch_id = ? ORDER BY r.id`).all(batchId).map(toRow);
  }
  const { where, params } = rowFilter({ date, query });
  return db.prepare(`SELECT ${ROW_SELECT} ${ROW_FROM} ${where} ORDER BY r.id`).all(...params).map(toRow);
}

function countBatchRows(db, batchId) {
  return db.prepare(`SELECT COUNT(*) AS total ${ROW_FROM} WHERE f.batch_id = ?`).get(batchId).total;
}

function listSourceFiles(db, payload = {}) {
  const { where, params } = fileFilter(payload);
  const { offset, limit } = pageOf(payload);
  return {
    revision: getRevision(db),
    total: db.prepare(`SELECT COUNT(*) AS total FROM offline_allocation_source_files ${where}`).get(...params).total,
    // 全部符合条件的账单（不只这一页）生成的调拨单行数，整批删除前告知。
    rowTotal: db.prepare(`SELECT COALESCE(SUM(row_count), 0) AS total FROM offline_allocation_source_files ${where}`).get(...params).total,
    files: db.prepare(`SELECT ${FILE_SELECT} FROM offline_allocation_source_files ${where} ORDER BY imported_at DESC, id LIMIT ? OFFSET ?`)
      .all(...params, limit, offset).map((file) => ({ ...file }))
  };
}

function getSourceFile(db, fileId) {
  const row = db.prepare(`SELECT ${FILE_SELECT} FROM offline_allocation_source_files WHERE id = ?`).get(fileId);
  return row ? { ...row } : null;
}

function listStoredFileNames(db) {
  return db.prepare('SELECT sha256, file_extension AS extension FROM offline_allocation_source_files').all()
    .map((file) => `${file.sha256}.${file.extension}`);
}

function deleteSourceFile(db, { fileId, expectedRevision }) {
  return writeTransaction(db, expectedRevision, () => {
    const result = removeSourceFile(db, fileId);
    if (!result.deleted) throw new OfflineAllocationStateChangedError(expectedRevision, getRevision(db));
    return result;
  });
}

// 数据管理【删除】（v3.2.37）：按列表同样的条件整批删除，条数与确认时看到的（expectedCount）不一致就整体回滚。
//   调拨单行删掉后原始账单保留，账单上记的行数改成剩下的行数。
function deleteRows(db, { date, query, expectedCount, expectedRevision }) {
  return writeTransaction(db, expectedRevision, () => {
    const { where, params } = rowFilter({ date, query });
    const fileIds = db.prepare(`SELECT DISTINCT r.file_id AS fileId ${ROW_FROM} ${where}`).all(...params).map((row) => row.fileId);
    const rowCount = Number(db.prepare(`DELETE FROM offline_allocation_rows WHERE id IN (SELECT r.id ${ROW_FROM} ${where})`).run(...params).changes);
    if (rowCount !== expectedCount) throw new OfflineAllocationStateChangedError(expectedRevision, getRevision(db));
    const recount = db.prepare(`
      UPDATE offline_allocation_source_files SET row_count = (SELECT COUNT(*) FROM offline_allocation_rows WHERE file_id = ?) WHERE id = ?
    `);
    fileIds.forEach((fileId) => recount.run(fileId, fileId));
    return { rowCount };
  });
}

// 原始账单连同由它生成的调拨单行一起删除；返回删掉的文件，存档由服务层清理。
function deleteSourceFiles(db, { date, query, expectedCount, expectedRevision }) {
  return writeTransaction(db, expectedRevision, () => {
    const { where, params } = fileFilter({ date, query });
    const files = db.prepare(`SELECT ${FILE_SELECT} FROM offline_allocation_source_files ${where}`).all(...params).map((file) => ({ ...file }));
    if (files.length !== expectedCount) throw new OfflineAllocationStateChangedError(expectedRevision, getRevision(db));
    return { files, rowCount: files.reduce((total, file) => total + removeSourceFile(db, file.id).rowCount, 0) };
  });
}

const OPERATIONS = Object.freeze({
  commitImport,
  countBatchRows,
  countRows,
  deleteRows,
  deleteSourceFile,
  deleteSourceFiles,
  deleteTemplate,
  findContentKeyOwners,
  findSourceFilesBySha256,
  getOverview,
  getRevision,
  getSourceFile,
  getTemplate,
  listRows,
  listRowsForExport,
  listSourceFiles,
  listStoredFileNames,
  listTemplates,
  saveTemplates,
  updateTemplate
});

// 绑定到主库连接；getDb 每次取当前连接（主库可能在运行中重新打开）。
function createOfflineAllocationStore(getDb) {
  return Object.freeze(Object.fromEntries(
    Object.entries(OPERATIONS).map(([name, operation]) => [name, (payload) => operation(getDb(), payload)])
  ));
}

module.exports = { STATE_CHANGED_CODE, createOfflineAllocationStore };
