'use strict';

// v3.2.25 Billflow 自动化：银行对照表（银行代码 → 网银账单渠道 / 普通模板）仓储。
//   表由 migrations.ensureAutomationInstitutionBindingSupport 建立；整表替换，在同一事务内完成。
//   渠道 / 模板被删除（或普通模板被归入渠道）后，对应行在读取时标记为失效，由调用方忽略；下次保存时清掉。
//   spec：changes/v3.2.25/feat/billflow-automation/spec.md §4.2

const OWNER_KINDS = Object.freeze({ channel: 'channel', template: 'template' });
const INSTITUTION_CODE_MAX_LENGTH = 64;

function createBindingError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  error.rowNumber = Number.isSafeInteger(extra.rowNumber) ? extra.rowNumber : 0;
  error.context = extra.context || {};
  return error;
}

function normalizeInstitutionCode(value) {
  return String(value === null || value === undefined ? '' : value).trim();
}

// 银行代码比对：去首尾空格、不区分大小写。
function institutionCodeKey(value) {
  return normalizeInstitutionCode(value).toUpperCase();
}

function resolveOwnerName(db, ownerKind, ownerId) {
  if (ownerKind === OWNER_KINDS.channel) {
    const row = db.prepare('SELECT name FROM statement_channels WHERE id = ?').get(ownerId);
    return row ? String(row.name || '') : '';
  }
  // 只有不属于任何渠道的普通模板可以单独对应银行；归入渠道的模板由渠道代表。
  const row = db.prepare('SELECT name FROM templates WHERE id = ? AND channel_id IS NULL').get(ownerId);
  return row ? String(row.name || '') : '';
}

function listBindings(db) {
  return db.prepare(`
    SELECT id, institution_code AS institutionCode, owner_kind AS ownerKind, owner_id AS ownerId,
      row_index AS rowIndex, created_at AS createdAt, updated_at AS updatedAt
    FROM automation_institution_bindings
    ORDER BY row_index ASC, id ASC
  `).all().map((row) => {
    const ownerKind = String(row.ownerKind);
    const ownerId = Number(row.ownerId);
    const ownerName = resolveOwnerName(db, ownerKind, ownerId);
    return {
      institutionCode: String(row.institutionCode),
      ownerKind,
      ownerId,
      ownerName,
      valid: ownerName !== '',
      rowIndex: Number(row.rowIndex),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
  });
}

// 校验整表：银行代码非空、所选渠道 / 模板存在、同一银行代码 + 同一渠道不重复。返回规范化后的行。
function normalizeBindingRows(db, rows) {
  if (!Array.isArray(rows)) {
    throw createBindingError('AUTOMATION_BINDING_PAYLOAD_INVALID', '银行对照内容无效，请重新打开后再试');
  }
  const seen = new Map();
  return rows.map((row, index) => {
    const rowNumber = index + 1;
    const institutionCode = normalizeInstitutionCode(row && row.institutionCode);
    if (!institutionCode) {
      throw createBindingError('AUTOMATION_BINDING_CODE_REQUIRED', `第 ${rowNumber} 行：请填写银行代码`, { rowNumber });
    }
    if (institutionCode.length > INSTITUTION_CODE_MAX_LENGTH) {
      throw createBindingError(
        'AUTOMATION_BINDING_CODE_TOO_LONG',
        `第 ${rowNumber} 行：银行代码不能超过 ${INSTITUTION_CODE_MAX_LENGTH} 个字符`,
        { rowNumber }
      );
    }
    const ownerKind = String((row && row.ownerKind) || '').trim();
    const ownerId = Number(row && row.ownerId);
    if (!Object.values(OWNER_KINDS).includes(ownerKind) || !Number.isSafeInteger(ownerId) || ownerId <= 0) {
      throw createBindingError('AUTOMATION_BINDING_OWNER_REQUIRED', `第 ${rowNumber} 行：请选择渠道`, { rowNumber });
    }
    const ownerName = resolveOwnerName(db, ownerKind, ownerId);
    if (!ownerName) {
      throw createBindingError(
        'AUTOMATION_BINDING_OWNER_NOT_FOUND',
        `第 ${rowNumber} 行：所选渠道已不存在，请重新选择`,
        { rowNumber, context: { ownerKind, ownerId } }
      );
    }
    const key = `${institutionCodeKey(institutionCode)}\u0001${ownerKind}\u0001${ownerId}`;
    if (seen.has(key)) {
      throw createBindingError(
        'AUTOMATION_BINDING_DUPLICATED',
        `第 ${rowNumber} 行：与第 ${seen.get(key)} 行重复（同一银行代码对应了同一个渠道）`,
        { rowNumber }
      );
    }
    seen.set(key, rowNumber);
    return { institutionCode, ownerKind, ownerId, ownerName, key };
  });
}

function replaceBindings(db, rows, now = new Date().toISOString()) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const normalized = normalizeBindingRows(db, rows);
    const createdAtByKey = new Map(db.prepare(`
      SELECT institution_code AS institutionCode, owner_kind AS ownerKind, owner_id AS ownerId, created_at AS createdAt
      FROM automation_institution_bindings
    `).all().map((row) => [
      `${institutionCodeKey(row.institutionCode)}\u0001${row.ownerKind}\u0001${Number(row.ownerId)}`,
      row.createdAt
    ]));
    db.exec('DELETE FROM automation_institution_bindings');
    const insert = db.prepare(`
      INSERT INTO automation_institution_bindings
        (institution_code, owner_kind, owner_id, row_index, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    normalized.forEach((row, index) => {
      insert.run(row.institutionCode, row.ownerKind, row.ownerId, index, createdAtByKey.get(row.key) || now, now);
    });
    db.exec('COMMIT');
    return normalized.length;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

module.exports = {
  OWNER_KINDS,
  INSTITUTION_CODE_MAX_LENGTH,
  institutionCodeKey,
  normalizeInstitutionCode,
  listBindings,
  replaceBindings
};
