'use strict';

// Amazon Inbounds单管理：把本次选中的原始表与库内原始表按行指纹比对（纯函数）。
//   全部是新数据 → 可入库；新旧混合或批内有重复行 → 阻断；全部一致 → 看这些行是否已制单。

const { RAW_FILE_STATUS } = require('./definitions');

const IMPORT_KIND = Object.freeze({
  NEW: 'new',
  MIXED: 'mixed',
  BATCH_DUPLICATE: 'batch-duplicate',
  EXISTING_PENDING: 'existing-pending',
  REMAKE: 'remake'
});
const MAX_DETAIL_LINES = 50;

// files：[{ fileName, rows: [{ rowNumber, fingerprint, ... }] }]
// existingByFingerprint：Map<fingerprint, { rawRowId, fileId, fileName, fileStatus }>（库内已有的行）
function classifyImport(files, existingByFingerprint) {
  const existing = existingByFingerprint instanceof Map ? existingByFingerprint : new Map();
  const firstSeen = new Map();
  const duplicateLines = [];
  const summaries = [];
  const matched = [];
  let totalRows = 0;
  let existingRows = 0;

  for (const file of files) {
    let fileExisting = 0;
    for (const row of file.rows) {
      totalRows += 1;
      const seen = firstSeen.get(row.fingerprint);
      if (seen) {
        duplicateLines.push(`${file.fileName} 第 ${row.rowNumber} 行 与 ${seen.fileName} 第 ${seen.rowNumber} 行 完全相同`);
      } else {
        firstSeen.set(row.fingerprint, { fileName: file.fileName, rowNumber: row.rowNumber });
      }
      const hit = existing.get(row.fingerprint);
      if (hit) {
        fileExisting += 1;
        matched.push(hit);
      }
    }
    existingRows += fileExisting;
    summaries.push({ fileName: file.fileName, rowCount: file.rows.length, existingRows: fileExisting, newRows: file.rows.length - fileExisting });
  }

  const base = { files: summaries, totalRows, existingRows, newRows: totalRows - existingRows };
  const fileLines = summaries.map((item) => (
    `${item.fileName}：与之前导入的原始表一致 ${item.existingRows} 行，不一致 ${item.newRows} 行`
  ));
  if (duplicateLines.length) {
    const shown = duplicateLines.slice(0, MAX_DETAIL_LINES);
    if (duplicateLines.length > MAX_DETAIL_LINES) shown.push(`……共 ${duplicateLines.length} 处`);
    // 同一批里还有别的问题（新旧混合）时一次说全，不用改完重复再导一次才知道。
    return { ...base, kind: IMPORT_KIND.BATCH_DUPLICATE, detailLines: [...shown, ...fileLines] };
  }
  if (existingRows === 0) return { ...base, kind: IMPORT_KIND.NEW };
  if (existingRows < totalRows) return { ...base, kind: IMPORT_KIND.MIXED, detailLines: fileLines };
  const pendingRows = matched.filter((item) => item.fileStatus !== RAW_FILE_STATUS.LINKED).length;
  if (pendingRows > 0) return { ...base, kind: IMPORT_KIND.EXISTING_PENDING, pendingRows };
  return { ...base, kind: IMPORT_KIND.REMAKE, rawRowIds: matched.map((item) => item.rawRowId) };
}

module.exports = {
  IMPORT_KIND,
  classifyImport
};
