'use strict';

// v3.2.17 通道明细预检补录的血缘重建：从存档原件读回的行先按补录记录还原为导入时的取值，
// 再交给 assertMappedLineage 比对内容哈希。原件存档不改，补录记录见 vcc_fin_op_channel_corrections。
const { SOURCE_TYPES, getSourceDefinition } = require('./definitions');

function correctionsTableExists(db) {
  return Boolean(db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vcc_fin_op_channel_corrections'
  `).get());
}

// 返回按原件坐标查补录记录的函数：(importSourceId, sheetName, sourceRow) → { field: { original, corrected } } 或 null。
// 自动回填可达几十万条，逐行走唯一索引查询，不整份读进内存。
function createChannelCorrectionLookup(db) {
  if (!correctionsTableExists(db)) return () => null;
  const hasCorrections = db.prepare(`
    SELECT 1 FROM vcc_fin_op_channel_corrections WHERE import_source_id = ? LIMIT 1
  `);
  const findRow = db.prepare(`
    SELECT field_name, original_value, corrected_value
    FROM vcc_fin_op_channel_corrections
    WHERE import_source_id = ? AND sheet_name = ? AND source_row = ?
    ORDER BY id
  `);
  const correctedSources = new Map();
  return (importSourceId, sheetName, sourceRow) => {
    const sourceId = Number(importSourceId);
    if (!sourceId) return null;
    if (!correctedSources.has(sourceId)) correctedSources.set(sourceId, Boolean(hasCorrections.get(sourceId)));
    if (!correctedSources.get(sourceId)) return null;
    const rows = findRow.all(sourceId, String(sheetName), Number(sourceRow));
    if (rows.length === 0) return null;
    return Object.fromEntries(rows.map((row) => [row.field_name, Object.freeze({
      original: String(row.original_value),
      corrected: String(row.corrected_value)
    })]));
  };
}

// values 为内置列序。原件中的值必须等于补录原值（存档原件）或已等于补录新值（导入时保存的 fallback），
// 否则视为血缘不一致，由调用方按完整性故障处理。
function applyChannelCorrections(values, corrections, onMismatch) {
  if (!corrections) return values;
  const definition = getSourceDefinition(SOURCE_TYPES.CHANNEL);
  const next = [...values];
  for (const [field, { original, corrected }] of Object.entries(corrections)) {
    const index = definition.indexes[field];
    if (index === undefined) {
      onMismatch(field);
      continue;
    }
    const current = String(values[index] == null ? '' : values[index]);
    if (current === corrected) continue;
    if (current !== original) {
      onMismatch(field);
      continue;
    }
    next[index] = corrected;
  }
  return next;
}

module.exports = {
  createChannelCorrectionLookup,
  applyChannelCorrections
};
