'use strict';

// v3.2.30：业务OP校验的目录表（建表见 migrations.ensureBizOpCheckSupport）。主库只存目录：
//   每份数据（类型 + 日期 + BU）与每个结果版本各一行，批量数据在 {userData}/run-data/biz-op-check/ 下各自的 SQLite 文件里。
//   id 为 AUTOINCREMENT、不复用：重新导入一定得到新 id，结果按所用数据的 id 判断输入是否变过。

const IN_CHUNK = 400;
const DATASET_SELECT = `id, kind, data_date AS dataDate, bu_key AS buKey, bu_display AS buDisplay, row_count AS rowCount,
  key_count AS keyCount, sources_json AS sourcesJson, source_digest AS sourceDigest, file_rel_path AS fileRelPath,
  imported_at AS importedAt`;
const RESULT_SELECT = `id, start_date AS startDate, end_date AS endDate, version, input_fingerprint AS inputFingerprint,
  inputs_json AS inputsJson, bu_count AS buCount, full_rows AS fullRows, diff_rows AS diffRows,
  reason_counts_json AS reasonCountsJson, file_rel_path AS fileRelPath, created_at AS createdAt`;

function dataset(row) {
  if (!row) return null;
  const { sourcesJson, ...rest } = row;
  return { ...rest, sources: JSON.parse(sourcesJson) };
}
function result(row) {
  if (!row) return null;
  const { inputsJson, reasonCountsJson, ...rest } = row;
  return { ...rest, inputs: JSON.parse(inputsJson), reasonCounts: JSON.parse(reasonCountsJson) };
}
function chunks(values) {
  const list = [...values];
  const parts = [];
  for (let index = 0; index < list.length; index += IN_CHUNK) parts.push(list.slice(index, index + IN_CHUNK));
  return parts;
}
function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = work();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* 保留原错误 */ }
    throw error;
  }
}

function createBizOpCheckRepository(db) {
  const selectDatasets = (where, params = []) => db.prepare(`SELECT ${DATASET_SELECT} FROM biz_op_check_datasets ${where}`)
    .all(...params).map(dataset);
  const selectByIds = (table, select, ids, map) => chunks(ids).flatMap((part) => db.prepare(
    `SELECT ${select} FROM ${table} WHERE id IN (${part.map(() => '?').join(',')})`).all(...part).map(map));

  return Object.freeze({
    listDatasets() { return selectDatasets('ORDER BY data_date DESC, kind, bu_key, id'); },
    listDatasetsByDates(kind, dates) {
      return chunks(dates).flatMap((part) => selectDatasets(
        `WHERE kind = ? AND data_date IN (${part.map(() => '?').join(',')}) ORDER BY data_date, bu_key`, [kind, ...part]));
    },
    // 同一（类型，日期，BU）整体替换：同一事务内删旧行、插新行。返回新行与被替换的文件路径（提交后由调用方删除）。
    replaceDatasets(entries, importedAt) {
      return transaction(db, () => {
        const find = db.prepare('SELECT id, file_rel_path AS fileRelPath FROM biz_op_check_datasets WHERE kind = ? AND data_date = ? AND bu_key = ?');
        const remove = db.prepare('DELETE FROM biz_op_check_datasets WHERE id = ?');
        const insert = db.prepare(`INSERT INTO biz_op_check_datasets (kind, data_date, bu_key, bu_display, row_count, key_count,
          sources_json, source_digest, file_rel_path, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const replacedFiles = [];
        const ids = [];
        for (const entry of entries) {
          const old = find.get(entry.kind, entry.dataDate, entry.buKey);
          if (old) { remove.run(old.id); replacedFiles.push(old.fileRelPath); }
          ids.push(Number(insert.run(entry.kind, entry.dataDate, entry.buKey, entry.buDisplay, entry.rowCount, entry.keyCount,
            JSON.stringify(entry.sources), entry.sourceDigest, entry.fileRelPath, importedAt).lastInsertRowid));
        }
        return { datasets: selectByIds('biz_op_check_datasets', DATASET_SELECT, ids, dataset), replacedFiles };
      });
    },
    deleteDatasets(ids) {
      return transaction(db, () => {
        const rows = selectByIds('biz_op_check_datasets', DATASET_SELECT, ids, dataset);
        const remove = db.prepare('DELETE FROM biz_op_check_datasets WHERE id = ?');
        for (const row of rows) remove.run(row.id);
        return { deleted: rows, files: rows.map((row) => row.fileRelPath) };
      });
    },
    listResults() {
      return db.prepare(`SELECT ${RESULT_SELECT} FROM biz_op_check_results ORDER BY created_at DESC, id DESC`).all().map(result);
    },
    getResult(id) { return result(db.prepare(`SELECT ${RESULT_SELECT} FROM biz_op_check_results WHERE id = ?`).get(id)); },
    findResult(startDate, endDate, inputFingerprint) {
      return result(db.prepare(`SELECT ${RESULT_SELECT} FROM biz_op_check_results
        WHERE start_date = ? AND end_date = ? AND input_fingerprint = ? ORDER BY version DESC LIMIT 1`).get(startDate, endDate, inputFingerprint));
    },
    // 版本号按区间只增不减：删掉的版本号不再使用，导出的文件名不会与之前导出的不同结果重名。
    insertResult(entry, createdAt) {
      return transaction(db, () => {
        db.prepare(`INSERT INTO biz_op_check_versions (start_date, end_date, last_version) VALUES (?, ?, 1)
          ON CONFLICT(start_date, end_date) DO UPDATE SET last_version = last_version + 1`).run(entry.startDate, entry.endDate);
        const { last_version: version } = db.prepare('SELECT last_version FROM biz_op_check_versions WHERE start_date = ? AND end_date = ?')
          .get(entry.startDate, entry.endDate);
        const id = db.prepare(`INSERT INTO biz_op_check_results (start_date, end_date, version, input_fingerprint, inputs_json, bu_count,
          full_rows, diff_rows, reason_counts_json, file_rel_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(entry.startDate, entry.endDate, version, entry.inputFingerprint, JSON.stringify(entry.inputs), entry.buCount,
            entry.fullRows, entry.diffRows, JSON.stringify(entry.reasonCounts), entry.fileRelPath, createdAt).lastInsertRowid;
        return result(db.prepare(`SELECT ${RESULT_SELECT} FROM biz_op_check_results WHERE id = ?`).get(Number(id)));
      });
    },
    deleteResults(ids) {
      return transaction(db, () => {
        const rows = selectByIds('biz_op_check_results', RESULT_SELECT, ids, result);
        const remove = db.prepare('DELETE FROM biz_op_check_results WHERE id = ?');
        for (const row of rows) remove.run(row.id);
        return { deleted: rows, files: rows.map((row) => row.fileRelPath) };
      });
    },
    // 启动清理用：目录表登记的全部文件。
    listFiles() {
      return [
        ...db.prepare("SELECT 'dataset' AS kind, id, file_rel_path AS fileRelPath FROM biz_op_check_datasets").all(),
        ...db.prepare("SELECT 'result' AS kind, id, file_rel_path AS fileRelPath FROM biz_op_check_results").all()
      ];
    },
    removeEntries({ datasetIds = [], resultIds = [] }) {
      return transaction(db, () => {
        for (const id of datasetIds) db.prepare('DELETE FROM biz_op_check_datasets WHERE id = ?').run(id);
        for (const id of resultIds) db.prepare('DELETE FROM biz_op_check_results WHERE id = ?').run(id);
      });
    }
  });
}

module.exports = { createBizOpCheckRepository };
