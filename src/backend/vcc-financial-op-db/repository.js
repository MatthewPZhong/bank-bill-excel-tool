'use strict';

const {
  diagnoseFirstMonthFacts,
  readFirstMonthFacts
} = require('./state-model');
const { PREPROCESS_SCRATCH_TABLES } = require('./dispute-repository');

const IMPORT_ROW_INSERT_SQL = `
  INSERT INTO vcc_fin_op_import_rows (
    import_record_id, source_type, target_month,
    idempotency_key_raw, idempotency_key, content_hash, hash_version, raw_contract_version,
    subject, stat_currency, signed_amount,
    business_department, counterparty_department, business_sub_type,
    channel_name, mid, recon_type,
    pending_currency, pending_amount, flow_currency, flow_amount, currency_mismatch,
    source_file, sheet_name, source_row, raw_json,
    disposition, validation_field, validation_message
  ) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
  )
`;

// 导入中转行只在单次导入期间存在，一次只放一个导入记录的行。生产导入在本连接建同名 TEMP 表，
// 未限定库名的中转 SQL 自动落到 TEMP 表（SQLite 名称解析 temp 优先于 main），数据不进主库与 WAL。
//   每行原始 JSON 另放一个一次性临时库：正常行用不到它，分开后去重和写正式表不再反复读过整行原文，用完整个丢弃。
//   主库同名表（含 raw_json）保留，只用于收口旧版本中断的导入。
//   列须与主库 vcc_fin_op_import_staging_rows 一致，少两列：raw_json 在 STAGING_RAW_TABLE，created_at 没有用到。
//   读取期间只维护异常行的小索引；业务键索引读完后由 indexImportStaging 一次建成，乱序的键才不会逐行随机写盘。
const STAGING_RAW_SCHEMA = 'vcc_fin_op_import_scratch';
const STAGING_RAW_TABLE = `${STAGING_RAW_SCHEMA}.vcc_fin_op_import_staging_raw`;
const STAGING_TEMP_TABLES = Object.freeze([
  // 通道预处理的匹配与回填按中转行 id 关联，跟中转行一起丢弃：id 每个导入记录都从 1 起，不能留到下一个记录。
  ...PREPROCESS_SCRATCH_TABLES,
  'vcc_fin_op_import_staging_matches',
  'vcc_fin_op_import_staging_repeats',
  'vcc_fin_op_import_staging_rows'
]);
const STAGING_TEMP_SQL = `
  CREATE TEMP TABLE vcc_fin_op_import_staging_rows (
    id INTEGER PRIMARY KEY,
    import_record_id INTEGER NOT NULL,
    import_source_id INTEGER NOT NULL,
    source_type TEXT NOT NULL,
    target_month TEXT NOT NULL,
    idempotency_key_raw TEXT,
    idempotency_key TEXT,
    content_hash TEXT,
    hash_version INTEGER NOT NULL DEFAULT 1,
    raw_contract_version INTEGER NOT NULL DEFAULT 1,
    subject TEXT,
    stat_currency TEXT,
    signed_amount TEXT,
    business_department TEXT,
    counterparty_department TEXT,
    business_sub_type TEXT,
    channel_name TEXT,
    mid TEXT,
    recon_type TEXT,
    pending_currency TEXT,
    pending_amount TEXT,
    flow_currency TEXT,
    flow_amount TEXT,
    currency_mismatch INTEGER,
    source_file TEXT NOT NULL,
    sheet_name TEXT NOT NULL,
    source_row INTEGER NOT NULL,
    disposition TEXT CHECK (disposition IS NULL OR disposition IN (
      'accepted', 'idempotent_skip', 'idempotent_conflict',
      'invalid_key', 'format_error', 'rolled_back'
    )),
    validation_field TEXT,
    validation_message TEXT,
    existing_effective_id INTEGER,
    comparison_import_row_id INTEGER,
    diff_fields_json TEXT
  );
  CREATE INDEX temp.idx_vcc_fin_op_staging_marked
    ON vcc_fin_op_import_staging_rows(disposition) WHERE disposition IS NOT NULL;
  -- 与已有有效行同键的中转行；批内出现不止一次的业务键。
  CREATE TEMP TABLE vcc_fin_op_import_staging_matches (
    staging_id INTEGER PRIMARY KEY,
    effective_id INTEGER NOT NULL
  );
  CREATE TEMP TABLE vcc_fin_op_import_staging_repeats (
    idempotency_key TEXT PRIMARY KEY
  ) WITHOUT ROWID;
`;
const STAGING_TEMP_CACHE_KIB = 64 * 1024;

const STAGING_ROW_INSERT_SQL = `
  INSERT INTO temp.vcc_fin_op_import_staging_rows (
    id, import_source_id, import_record_id, source_type, target_month,
    idempotency_key_raw, idempotency_key, content_hash, hash_version, raw_contract_version,
    subject, stat_currency, signed_amount,
    business_department, counterparty_department, business_sub_type,
    channel_name, mid, recon_type,
    pending_currency, pending_amount, flow_currency, flow_amount, currency_mismatch,
    source_file, sheet_name, source_row,
    disposition, validation_field, validation_message
  ) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
  )
`;

// 丢弃本连接的中转数据。只能在事务外调用：连同临时库一起丢弃后无法回滚。
function discardImportStaging(db) {
  if (db.isTransaction) throw new Error('VCC 导入暂存区必须在事务外清理');
  db.exec(STAGING_TEMP_TABLES.map((name) => `DROP TABLE IF EXISTS temp.${name};`).join(' '));
  const attached = db.prepare('PRAGMA database_list').all().some((row) => row.name === STAGING_RAW_SCHEMA);
  if (attached) db.exec(`DETACH DATABASE ${STAGING_RAW_SCHEMA}`);
}

// 为下一个导入记录准备空的中转区；上一次的残留一并清掉。
function prepareImportStaging(db) {
  if (db.isTransaction) throw new Error('VCC 导入暂存区必须在事务外创建');
  // TEMP 表落在 SQLite 临时文件而非内存，百万行暂存不占用 worker 内存。
  //   这项与下面的 temp.cache_size 是导入连接的固定设置，只影响临时表，导入后不恢复。
  db.exec('PRAGMA temp_store = FILE');
  discardImportStaging(db);
  db.exec(`PRAGMA temp.cache_size = -${STAGING_TEMP_CACHE_KIB}`);
  db.exec(STAGING_TEMP_SQL);
  // 空文件名表示一次性临时库：DETACH 或连接关闭时文件随即删除。
  db.exec(`ATTACH DATABASE '' AS ${STAGING_RAW_SCHEMA}`);
  db.exec(`CREATE TABLE ${STAGING_RAW_TABLE} (id INTEGER PRIMARY KEY, raw_json TEXT NOT NULL)`);
}

// 返回逐行写入函数：rowParams 取自 mappedRowToInsertParams，返回该行的中转行 id（从 1 起，与读取顺序一致）。
function createStagingRowWriter(db) {
  const insertRow = db.prepare(STAGING_ROW_INSERT_SQL);
  const insertRaw = db.prepare(`INSERT INTO ${STAGING_RAW_TABLE} (id, raw_json) VALUES (?, ?)`);
  let rowId = 0;
  return (importSourceId, rowParams, rawJson) => {
    rowId += 1;
    insertRaw.run(rowId, rawJson);
    insertRow.run(rowId, importSourceId, ...rowParams);
    return rowId;
  };
}

// 全部行读完后一次建成业务键索引：建索引先排序再顺序写，比逐行插入少大量随机读写。
function indexImportStaging(db) {
  db.exec(`
    CREATE INDEX temp.idx_vcc_fin_op_staging_key
      ON vcc_fin_op_import_staging_rows(idempotency_key, content_hash)
  `);
}

function createImportBatch(db, { id, targetMonth, fileCount }) {
  db.prepare(`
    INSERT INTO vcc_fin_op_import_batches (id, target_month, file_count)
    VALUES (?, ?, ?)
  `).run(id, targetMonth, fileCount);
  return id;
}

function finishImportBatch(db, batchId, status, errorMessage = null) {
  db.prepare(`
    UPDATE vcc_fin_op_import_batches
    SET status = ?, error_message = ?, finished_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(status, errorMessage, batchId);
}

function createImportRecord(db, { batchId, targetMonth, sourceType, sourceFiles }) {
  const result = db.prepare(`
    INSERT INTO vcc_fin_op_import_records (
      batch_id, target_month, source_type, source_files_json
    ) VALUES (?, ?, ?, ?)
  `).run(batchId, targetMonth, sourceType, JSON.stringify(sourceFiles || []));
  return Number(result.lastInsertRowid);
}

function createImportSource(db, recordId, source) {
  const sha256 = String(source.sha256 || '').trim().toLowerCase();
  const sizeBytes = Number(source.sizeBytes);
  const ordinal = Number(source.sourceOrdinal);
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new TypeError('VCC 来源 SHA-256 非法');
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new TypeError('VCC 来源大小非法');
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) throw new TypeError('VCC 来源序号非法');
  const archiveArtifactId = normalizedPositiveInteger(
    source.archiveArtifactId,
    'VCC 来源 artifact ID'
  );
  const result = db.prepare(`
    INSERT INTO vcc_fin_op_import_sources (
      import_record_id, source_ordinal, source_file_name,
      source_sha256, source_size_bytes, archive_artifact_id,
      archive_state, bound_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now', 'localtime') END)
  `).run(
    recordId,
    ordinal,
    String(source.fileName || ''),
    sha256,
    sizeBytes,
    archiveArtifactId,
    archiveArtifactId === null ? 'pending' : 'ready',
    archiveArtifactId
  );
  return Number(result.lastInsertRowid);
}

function listImportSources(db, recordId) {
  return db.prepare(`
    SELECT * FROM vcc_fin_op_import_sources
    WHERE import_record_id = ? ORDER BY source_ordinal, id
  `).all(recordId).map((row) => ({
    id: Number(row.id),
    importRecordId: Number(row.import_record_id),
    sourceOrdinal: Number(row.source_ordinal),
    fileName: row.source_file_name,
    sha256: row.source_sha256,
    sizeBytes: Number(row.source_size_bytes),
    archiveArtifactId: row.archive_artifact_id == null ? null : Number(row.archive_artifact_id),
    archiveState: row.archive_state,
    lastErrorCode: row.last_error_code || '',
    lastErrorMessage: row.last_error_message || '',
    boundAt: row.bound_at || null
  }));
}

function normalizedPositiveInteger(value, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  const normalized = Number(value);
  if (!Number.isSafeInteger(normalized) || normalized < 1) {
    throw new TypeError(`${fieldName} 非法`);
  }
  return normalized;
}

function resolveImportSourceForRecord(db, recordId, payload = {}) {
  const normalizedRecordId = normalizedPositiveInteger(recordId, 'VCC 导入记录 ID');
  const importSourceId = normalizedPositiveInteger(
    payload.importSourceId,
    'VCC 导入异常来源 ID'
  );
  const sourceOrdinal = normalizedPositiveInteger(
    payload.sourceOrdinal,
    'VCC 导入异常来源序号'
  );
  const fileName = String(payload.fileName || payload.sourceFile || '');
  let source = null;
  if (importSourceId !== null) {
    source = db.prepare(`
      SELECT * FROM vcc_fin_op_import_sources
      WHERE id = ? AND import_record_id = ?
    `).get(importSourceId, normalizedRecordId);
    if (!source) throw new Error('VCC 导入异常来源不属于目标导入记录');
  } else if (sourceOrdinal !== null) {
    source = db.prepare(`
      SELECT * FROM vcc_fin_op_import_sources
      WHERE import_record_id = ? AND source_ordinal = ?
    `).get(normalizedRecordId, sourceOrdinal);
    if (!source) throw new Error('VCC 导入异常来源序号不属于目标导入记录');
  } else if (fileName) {
    const matches = db.prepare(`
      SELECT * FROM vcc_fin_op_import_sources
      WHERE import_record_id = ? AND source_file_name = ?
      ORDER BY source_ordinal, id
    `).all(normalizedRecordId, fileName);
    if (matches.length !== 1) {
      throw new Error(matches.length === 0
        ? 'VCC 导入异常文件名不属于目标导入记录'
        : 'VCC 导入异常文件名在目标导入记录内不唯一');
    }
    source = matches[0];
  }
  if (sourceOrdinal !== null && source && Number(source.source_ordinal) !== sourceOrdinal) {
    throw new Error('VCC 导入异常来源 ID 与来源序号不一致');
  }
  if (fileName && source && source.source_file_name !== fileName) {
    throw new Error('VCC 导入异常来源 ID 与文件名不一致');
  }
  return source || null;
}

function refreshImportRecordArchiveState(db, recordId) {
  const row = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN archive_state = 'ready' THEN 1 ELSE 0 END) AS ready_count,
      SUM(CASE WHEN archive_state = 'failed' THEN 1 ELSE 0 END) AS failed_count,
      SUM(CASE WHEN archive_state = 'unavailable' THEN 1 ELSE 0 END) AS unavailable_count
    FROM vcc_fin_op_import_sources
    WHERE import_record_id = ?
  `).get(recordId);
  const total = Number(row.total) || 0;
  let state = 'pending';
  if (total === 0) state = 'unavailable';
  else if (Number(row.ready_count) === total) state = 'ready';
  else if (Number(row.failed_count) > 0) state = 'failed';
  else if (Number(row.unavailable_count) === total) state = 'unavailable';
  db.prepare(`
    UPDATE vcc_fin_op_import_records SET archive_state = ?
    WHERE id = ? AND archive_state IS NOT ?
  `).run(state, recordId, state);
  return state;
}

function finishImportRecord(db, recordId, result) {
  const status = String(result.status || '');
  db.prepare(`
    UPDATE vcc_fin_op_import_records
    SET status = ?, raw_count = ?, inserted_count = ?, skipped_count = ?,
        invalid_key_count = ?, conflict_count = ?, format_error_count = ?,
        rolled_back_count = ?, anomaly_count = COALESCE(?, (
          SELECT COUNT(*) FROM vcc_fin_op_import_anomalies WHERE import_record_id = ?
        )), error_message = ?,
        resolution_status = 'not_applicable', resolved_at = NULL, resolution_note = NULL,
        resolution_action = NULL,
        finished_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(
    status,
    result.rawCount || 0,
    result.insertedCount || 0,
    result.skippedCount || 0,
    result.invalidKeyCount || 0,
    result.conflictCount || 0,
    result.formatErrorCount || 0,
    result.rolledBackCount || 0,
    result.anomalyCount === undefined ? null : Number(result.anomalyCount) || 0,
    recordId,
    result.errorMessage || null,
    recordId
  );
  if (status.startsWith('failed')) {
    db.prepare(`
      UPDATE vcc_fin_op_import_sources
      SET archive_state = 'unavailable',
          updated_at = datetime('now', 'localtime')
      WHERE import_record_id = ? AND archive_state = 'pending'
    `).run(recordId);
    refreshImportRecordArchiveState(db, recordId);
  }
}

function persistStagingAnomalies(db, recordId) {
  db.prepare(`
    INSERT INTO vcc_fin_op_import_anomalies (
      import_record_id, import_source_id, effective_row_id,
      source_type, target_month, idempotency_key,
      source_file_name, sheet_name, source_row, category,
      abnormal_fields_json, description,
      incoming_content_hash, existing_content_hash, diff_fields_json
    )
    SELECT
      staging.import_record_id,
      staging.import_source_id,
      staging.existing_effective_id,
      staging.source_type,
      staging.target_month,
      staging.idempotency_key,
      staging.source_file,
      staging.sheet_name,
      staging.source_row,
      staging.disposition,
      CASE
        WHEN COALESCE(staging.validation_field, '') = '' THEN '[]'
        ELSE json_array(staging.validation_field)
      END,
      COALESCE(staging.validation_message, '导入异常'),
      staging.content_hash,
      COALESCE(effective.content_hash, comparison.content_hash),
      COALESCE(staging.diff_fields_json, '[]')
    FROM vcc_fin_op_import_staging_rows staging
    LEFT JOIN vcc_fin_op_effective_rows effective ON effective.id = staging.existing_effective_id
    LEFT JOIN vcc_fin_op_import_staging_rows comparison
      ON comparison.id = staging.comparison_import_row_id
    WHERE staging.import_record_id = ?
      AND staging.disposition IN ('invalid_key', 'format_error', 'idempotent_conflict')
      AND NOT EXISTS (
        SELECT 1 FROM vcc_fin_op_import_anomalies anomaly
        WHERE anomaly.import_record_id = staging.import_record_id
          AND anomaly.import_source_id = staging.import_source_id
          AND anomaly.source_row = staging.source_row
          AND anomaly.category = staging.disposition
      )
    ORDER BY staging.disposition, staging.id
  `).run(recordId);
  const count = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_import_anomalies WHERE import_record_id = ?
  `).get(recordId).count) || 0;
  db.prepare(`
    UPDATE vcc_fin_op_import_records SET anomaly_count = ? WHERE id = ?
  `).run(count, recordId);
  return count;
}

function addFileFailureAnomaly(db, recordId, payload = {}) {
  const record = getImportRecord(db, recordId);
  if (!record) throw new Error(`导入记录不存在：${recordId}`);
  const source = resolveImportSourceForRecord(db, recordId, payload);
  const existing = db.prepare(`
    SELECT 1 FROM vcc_fin_op_import_anomalies
    WHERE import_record_id = ? AND category = 'file_failure'
    LIMIT 1
  `).get(recordId);
  if (!existing) {
    db.prepare(`
      INSERT INTO vcc_fin_op_import_anomalies (
        import_record_id, import_source_id, source_type, target_month,
        source_file_name, category, abnormal_fields_json, description,
        diff_fields_json
      ) VALUES (?, ?, ?, ?, ?, 'file_failure', '[]', ?, '[]')
    `).run(
      recordId,
      source ? Number(source.id) : null,
      record.source_type,
      record.target_month,
      String((source && source.source_file_name) || payload.fileName || payload.sourceFile || ''),
      String(payload.message || '导入文件处理失败')
    );
  }
  return persistStagingAnomalies(db, recordId);
}

const IMPORT_ANOMALY_CATEGORIES = new Set([
  'invalid_key',
  'format_error',
  'idempotent_conflict',
  'system_subject_error',
  'file_failure'
]);

function addImportAnomaly(db, recordId, payload = {}) {
  const record = getImportRecord(db, recordId);
  if (!record) throw new Error(`导入记录不存在：${recordId}`);
  const category = String(payload.category || 'format_error');
  if (!IMPORT_ANOMALY_CATEGORIES.has(category)) {
    throw new TypeError(`VCC 导入异常分类非法：${category}`);
  }
  const importSourceId = payload.importSourceId == null
    ? null
    : Number(payload.importSourceId);
  if (importSourceId !== null && !Number.isSafeInteger(importSourceId)) {
    throw new TypeError('VCC 导入异常来源 ID 非法');
  }
  const source = importSourceId === null
    ? null
    : resolveImportSourceForRecord(db, recordId, payload);
  const abnormalFields = Array.isArray(payload.abnormalFields)
    ? payload.abnormalFields.map((value) => String(value)).filter(Boolean)
    : [];
  const diffFields = Array.isArray(payload.diffFields)
    ? payload.diffFields.map((value) => String(value)).filter(Boolean)
    : [];
  db.prepare(`
    INSERT INTO vcc_fin_op_import_anomalies (
      import_record_id, import_source_id, effective_row_id,
      source_type, target_month, idempotency_key,
      source_file_name, sheet_name, source_row, category,
      abnormal_fields_json, description,
      incoming_content_hash, existing_content_hash, diff_fields_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    recordId,
    importSourceId,
    payload.effectiveRowId == null ? null : Number(payload.effectiveRowId),
    record.source_type,
    record.target_month,
    payload.idempotencyKey == null ? null : String(payload.idempotencyKey),
    String((source && source.source_file_name) || payload.sourceFile || ''),
    payload.sheetName == null ? null : String(payload.sheetName),
    payload.sourceRow == null ? null : Number(payload.sourceRow),
    category,
    JSON.stringify(abnormalFields),
    String(payload.description || '导入异常'),
    payload.incomingContentHash == null ? null : String(payload.incomingContentHash),
    payload.existingContentHash == null ? null : String(payload.existingContentHash),
    JSON.stringify(diffFields)
  );
  const count = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM vcc_fin_op_import_anomalies WHERE import_record_id = ?
  `).get(recordId).count) || 0;
  db.prepare(`
    UPDATE vcc_fin_op_import_records SET anomaly_count = ? WHERE id = ?
  `).run(count, recordId);
  return count;
}

// 整组逐行异常一次写入，条数只回写一次。
function addImportAnomalies(db, recordId, anomalies) {
  const record = getImportRecord(db, recordId);
  if (!record) throw new Error(`导入记录不存在：${recordId}`);
  const insert = db.prepare(`
    INSERT INTO vcc_fin_op_import_anomalies (
      import_record_id, import_source_id, source_type, target_month, idempotency_key,
      source_file_name, sheet_name, source_row, category,
      abnormal_fields_json, description, incoming_content_hash, existing_content_hash, diff_fields_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')
  `);
  for (const anomaly of anomalies) {
    if (!IMPORT_ANOMALY_CATEGORIES.has(anomaly.category)) {
      throw new TypeError(`VCC 导入异常分类非法：${anomaly.category}`);
    }
    insert.run(
      recordId,
      anomaly.importSourceId,
      record.source_type,
      record.target_month,
      anomaly.idempotencyKey || null,
      String(anomaly.sourceFile || ''),
      anomaly.sheetName,
      anomaly.sourceRow,
      anomaly.category,
      JSON.stringify(anomaly.abnormalFields || []),
      String(anomaly.description || '导入异常'),
      anomaly.incomingContentHash || null,
      anomaly.existingContentHash || null
    );
  }
}

function clearImportStagingRows(db, recordId) {
  return Number(db.prepare(`
    DELETE FROM vcc_fin_op_import_staging_rows WHERE import_record_id = ?
  `).run(recordId).changes) || 0;
}

function addImportError(db, recordId, error) {
  db.prepare(`
    INSERT INTO vcc_fin_op_import_errors (
      import_record_id, source_file, sheet_name, source_row,
      field_name, error_code, message
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    recordId,
    error.sourceFile || null,
    error.sheetName || null,
    error.sourceRow || null,
    error.fieldName || null,
    error.errorCode || 'import-error',
    error.message || '导入失败'
  );
}

function getImportRecord(db, recordId) {
  return db.prepare('SELECT * FROM vcc_fin_op_import_records WHERE id = ?').get(recordId) || null;
}

function getImportBatch(db, batchId) {
  return db.prepare('SELECT * FROM vcc_fin_op_import_batches WHERE id = ?').get(batchId) || null;
}

function listImportRecordsByBatch(db, batchId) {
  return db.prepare(`
    SELECT *
    FROM vcc_fin_op_import_records
    WHERE batch_id = ?
    ORDER BY id
  `).all(batchId);
}

function listImportMonths(db) {
  return db.prepare(`
    SELECT target_month AS yearMonth, MAX(started_at) AS latestImportedAt
    FROM vcc_fin_op_import_records
    GROUP BY target_month
    ORDER BY target_month DESC
  `).all();
}

function listImportRecords(db, yearMonth) {
  return db.prepare(`
    SELECT r.*, b.file_count AS batch_file_count
    FROM vcc_fin_op_import_records r
    JOIN vcc_fin_op_import_batches b ON b.id = r.batch_id
    WHERE r.target_month = ?
    ORDER BY r.started_at DESC, r.id DESC
  `).all(yearMonth);
}

const LEGACY_ERROR_CATEGORY_SQL = `
  CASE
    WHEN record.source_type = 'system_op'
      AND (lower(COALESCE(import_error.error_code, '')) LIKE '%subject%'
        OR COALESCE(import_error.field_name, '') IN ('公司主体', '主体', 'subject'))
      THEN 'system_subject_error'
    WHEN import_error.source_row IS NULL AND import_error.field_name IS NULL
      THEN 'file_failure'
    ELSE 'format_error'
  END
`;

const LEGACY_ERROR_NOT_IN_ROWS_SQL = `
  NOT EXISTS (
    SELECT 1
    FROM vcc_fin_op_import_rows AS legacy_row
    WHERE legacy_row.import_record_id = import_error.import_record_id
      AND legacy_row.disposition IN ('invalid_key', 'format_error', 'idempotent_conflict')
      AND COALESCE(legacy_row.source_row, -1) = COALESCE(import_error.source_row, -1)
      AND COALESCE(
        NULLIF(legacy_row.validation_message, ''),
        CASE legacy_row.disposition
          WHEN 'invalid_key' THEN '幂等键缺失或无效'
          WHEN 'format_error' THEN '原表字段格式错误'
          ELSE '相同幂等键对应内容不一致'
        END
      ) = import_error.message
  )
`;

function compactImportAnomalyCount(db, recordId) {
  return Number(db.prepare(`
    SELECT COUNT(*) AS count
    FROM vcc_fin_op_import_anomalies
    WHERE import_record_id = ?
  `).get(recordId).count) || 0;
}

function countExportableImportAnomalies(db, recordId) {
  return countImportAnomalyRows(db, recordId)
    + countChannelCorrectionAuditRows(db, recordId)
    + countSystemZeroFillAuditRows(db, recordId);
}

function countImportAnomalyRows(db, recordId) {
  const normalizedRecordId = Number(recordId);
  const compactCount = compactImportAnomalyCount(db, normalizedRecordId);
  if (compactCount > 0) return compactCount;

  const legacyRowCount = Number(db.prepare(`
    SELECT COUNT(*) AS count
    FROM vcc_fin_op_import_rows
    WHERE import_record_id = ?
      AND disposition IN ('invalid_key', 'format_error', 'idempotent_conflict')
  `).get(normalizedRecordId).count) || 0;
  const legacyErrors = db.prepare(`
    SELECT COUNT(*) AS count,
           COALESCE(SUM(CASE WHEN category = 'file_failure' THEN 1 ELSE 0 END), 0)
             AS file_failure_count
    FROM (
      SELECT ${LEGACY_ERROR_CATEGORY_SQL} AS category
      FROM vcc_fin_op_import_errors AS import_error
      JOIN vcc_fin_op_import_records AS record ON record.id = import_error.import_record_id
      WHERE import_error.import_record_id = ?
        AND ${LEGACY_ERROR_NOT_IN_ROWS_SQL}
    )
  `).get(normalizedRecordId);
  const record = getImportRecord(db, normalizedRecordId);
  const syntheticFileFailure = record
    && String(record.status || '').startsWith('failed')
    && Number(legacyErrors.file_failure_count) === 0
    ? 1
    : 0;
  return legacyRowCount + (Number(legacyErrors.count) || 0) + syntheticFileFailure;
}

// 与 countExportableImportAnomalies 同一口径，按账期一次分组统计，避免列表逐条查询。
function countExportableImportAnomaliesByMonth(db, yearMonth) {
  const counts = new Map();
  const compact = new Map(db.prepare(`
    SELECT anomaly.import_record_id AS record_id, COUNT(*) AS count
    FROM vcc_fin_op_import_anomalies AS anomaly
    JOIN vcc_fin_op_import_records AS record ON record.id = anomaly.import_record_id
    WHERE record.target_month = ?
    GROUP BY anomaly.import_record_id
  `).all(yearMonth).map((row) => [Number(row.record_id), Number(row.count) || 0]));
  const legacyRows = new Map(db.prepare(`
    SELECT legacy_row.import_record_id AS record_id, COUNT(*) AS count
    FROM vcc_fin_op_import_rows AS legacy_row
    JOIN vcc_fin_op_import_records AS record ON record.id = legacy_row.import_record_id
    WHERE record.target_month = ?
      AND legacy_row.disposition IN ('invalid_key', 'format_error', 'idempotent_conflict')
    GROUP BY legacy_row.import_record_id
  `).all(yearMonth).map((row) => [Number(row.record_id), Number(row.count) || 0]));
  const legacyErrors = new Map(db.prepare(`
    SELECT record_id, COUNT(*) AS count,
           COALESCE(SUM(CASE WHEN category = 'file_failure' THEN 1 ELSE 0 END), 0)
             AS file_failure_count
    FROM (
      SELECT import_error.import_record_id AS record_id,
             ${LEGACY_ERROR_CATEGORY_SQL} AS category
      FROM vcc_fin_op_import_errors AS import_error
      JOIN vcc_fin_op_import_records AS record ON record.id = import_error.import_record_id
      WHERE record.target_month = ?
        AND ${LEGACY_ERROR_NOT_IN_ROWS_SQL}
    )
    GROUP BY record_id
  `).all(yearMonth).map((row) => [Number(row.record_id), {
    count: Number(row.count) || 0,
    fileFailureCount: Number(row.file_failure_count) || 0
  }]));
  const corrections = new Map();
  if (db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vcc_fin_op_channel_corrections'
  `).get()) {
    for (const row of db.prepare(`
      SELECT import_record_id AS record_id, COUNT(*) AS count
      FROM vcc_fin_op_channel_corrections WHERE target_month = ?
      GROUP BY import_record_id
    `).all(yearMonth)) corrections.set(Number(row.record_id), Number(row.count) || 0);
  }
  for (const row of !supportsSystemZeroFillAudit(db) ? [] : db.prepare(`
    SELECT attempt.import_record_id AS record_id, COUNT(*) AS count
    ${SYSTEM_ZERO_FILL_FROM_SQL}
    JOIN vcc_fin_op_import_records AS record ON record.id = attempt.import_record_id
    WHERE record.target_month = ? AND ${SYSTEM_ZERO_FILL_WHERE_SQL}
    GROUP BY attempt.import_record_id
  `).all(yearMonth)) {
    const recordId = Number(row.record_id);
    corrections.set(recordId, (corrections.get(recordId) || 0) + (Number(row.count) || 0));
  }
  for (const record of db.prepare(`
    SELECT id, status FROM vcc_fin_op_import_records WHERE target_month = ?
  `).all(yearMonth)) {
    const recordId = Number(record.id);
    const compactCount = compact.get(recordId) || 0;
    // 自动回填、人工补录与按 0 补齐都不是导入异常，在两种异常口径上一样追加。
    const correctionCount = corrections.get(recordId) || 0;
    if (compactCount > 0) {
      counts.set(recordId, compactCount + correctionCount);
      continue;
    }
    const errors = legacyErrors.get(recordId) || { count: 0, fileFailureCount: 0 };
    const syntheticFileFailure = String(record.status || '').startsWith('failed')
      && errors.fileFailureCount === 0
      ? 1
      : 0;
    counts.set(recordId, (legacyRows.get(recordId) || 0) + errors.count + syntheticFileFailure + correctionCount);
  }
  return counts;
}

function* iterateChannelCorrectionAuditRows(db, recordId) {
  const exists = db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vcc_fin_op_channel_corrections'
  `).get();
  if (!exists) return;
  yield* db.prepare(`
    SELECT correction.idempotency_key,
           COALESCE(source.source_file_name, '') AS source_file_name,
           correction.source_row,
           CASE WHEN correction.origin = 'auto' THEN 'channel_backfill' ELSE 'channel_correction' END AS category,
           json_array(correction.field_name) AS abnormal_fields_json,
           '[]' AS diff_fields_json,
           '原值 ' || CASE WHEN correction.original_value = '' THEN '（空）' ELSE correction.original_value END
             || ' → 新值 ' || correction.corrected_value
             || CASE WHEN COALESCE(correction.value_source, '') = '' THEN ''
                     ELSE '；取值来源：' || correction.value_source END AS description
    FROM vcc_fin_op_channel_corrections AS correction
    LEFT JOIN vcc_fin_op_import_sources AS source ON source.id = correction.import_source_id
    WHERE correction.import_record_id = ?
    ORDER BY correction.id
  `).iterate(Number(recordId));
}

function countChannelCorrectionAuditRows(db, recordId) {
  const exists = db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vcc_fin_op_channel_corrections'
  `).get();
  if (!exists) return 0;
  return Number(db.prepare(`
    SELECT COUNT(*) AS row_count FROM vcc_fin_op_channel_corrections WHERE import_record_id = ?
  `).get(Number(recordId)).row_count) || 0;
}

// 系统财务OP 缺的币种按 0 计入（v3.2.32）：只看本导入记录真正入库的快照，每个补零币种一行。
// raw_json 损坏时按没有补零处理，不让导出明细整体失败；补零标记本身由数据管理导出逐行核验。
const SYSTEM_ZERO_FILL_FROM_SQL = `
  FROM vcc_fin_op_system_snapshot_attempts AS attempt
  JOIN json_each(
    CASE WHEN json_valid(attempt.raw_json) THEN attempt.raw_json ELSE '{}' END,
    '$.zeroFilledCurrencies'
  ) AS filled
`;
const SYSTEM_ZERO_FILL_WHERE_SQL = `
  attempt.disposition = 'accepted' AND filled.type = 'text'
`;
// 极老的审计表只有关联 ID 和处置列（迁移不补 raw_json 等列），那时也没有补零，按无补零记录处理。
const SYSTEM_ZERO_FILL_COLUMNS = Object.freeze([
  'import_record_id', 'disposition', 'subject', 'source_file', 'source_row', 'import_source_id', 'raw_json'
]);
function supportsSystemZeroFillAudit(db) {
  const names = new Set(db.prepare('PRAGMA table_info(vcc_fin_op_system_snapshot_attempts)').all().map((column) => column.name));
  return SYSTEM_ZERO_FILL_COLUMNS.every((name) => names.has(name));
}

function* iterateSystemZeroFillAuditRows(db, recordId) {
  if (!supportsSystemZeroFillAudit(db)) return;
  yield* db.prepare(`
    SELECT attempt.subject AS idempotency_key,
           COALESCE(source.source_file_name, attempt.source_file, '') AS source_file_name,
           attempt.source_row,
           'system_zero_fill' AS category,
           json_array(filled.value) AS abnormal_fields_json,
           '[]' AS diff_fields_json,
           '文件中没有 ' || filled.value || ' 行，财务余额按 0 计入' AS description
    ${SYSTEM_ZERO_FILL_FROM_SQL}
    LEFT JOIN vcc_fin_op_import_sources AS source ON source.id = attempt.import_source_id
    WHERE attempt.import_record_id = ? AND ${SYSTEM_ZERO_FILL_WHERE_SQL}
    ORDER BY attempt.id, filled.key
  `).iterate(Number(recordId));
}

function countSystemZeroFillAuditRows(db, recordId) {
  if (!supportsSystemZeroFillAudit(db)) return 0;
  return Number(db.prepare(`
    SELECT COUNT(*) AS row_count
    ${SYSTEM_ZERO_FILL_FROM_SQL}
    WHERE attempt.import_record_id = ? AND ${SYSTEM_ZERO_FILL_WHERE_SQL}
  `).get(Number(recordId)).row_count) || 0;
}

// 导入完成提示用：按主体列出补了哪些币种，主体顺序与入库顺序一致。
function listSystemZeroFills(db, recordId) {
  if (!supportsSystemZeroFillAudit(db)) return [];
  const bySubject = new Map();
  for (const row of db.prepare(`
    SELECT attempt.subject, filled.value AS currency
    ${SYSTEM_ZERO_FILL_FROM_SQL}
    WHERE attempt.import_record_id = ? AND ${SYSTEM_ZERO_FILL_WHERE_SQL}
    ORDER BY attempt.id, filled.key
  `).iterate(Number(recordId))) {
    if (!bySubject.has(row.subject)) bySubject.set(row.subject, []);
    bySubject.get(row.subject).push(String(row.currency));
  }
  return [...bySubject].map(([subject, currencies]) => ({ subject, currencies }));
}

// 导出明细：真正异常之后追加“自动回填”（v3.2.29）与历史“人工补录”（v3.2.17）记录，每个被修改字段一行；
// 再追加系统财务OP“按 0 补齐”（v3.2.32），每个补零币种一行。
function* iterateExportableImportAnomalies(db, recordId) {
  yield* iterateImportAnomalyRows(db, recordId);
  yield* iterateChannelCorrectionAuditRows(db, recordId);
  yield* iterateSystemZeroFillAuditRows(db, recordId);
}

function* iterateImportAnomalyRows(db, recordId) {
  const normalizedRecordId = Number(recordId);
  if (compactImportAnomalyCount(db, normalizedRecordId) > 0) {
    yield* db.prepare(`
      SELECT idempotency_key, source_file_name, source_row, category,
             abnormal_fields_json, diff_fields_json, description
      FROM vcc_fin_op_import_anomalies
      WHERE import_record_id = ?
      ORDER BY id
    `).iterate(normalizedRecordId);
    return;
  }

  yield* db.prepare(`
    SELECT idempotency_key,
           COALESCE(source_file, '') AS source_file_name,
           source_row,
           disposition AS category,
           CASE WHEN validation_field IS NULL OR validation_field = ''
                THEN '[]' ELSE json_array(validation_field) END AS abnormal_fields_json,
           COALESCE(NULLIF(diff_fields_json, ''), '[]') AS diff_fields_json,
           COALESCE(
             NULLIF(validation_message, ''),
             CASE disposition
               WHEN 'invalid_key' THEN '幂等键缺失或无效'
               WHEN 'format_error' THEN '原表字段格式错误'
               ELSE '相同幂等键对应内容不一致'
             END
           ) AS description
    FROM vcc_fin_op_import_rows
    WHERE import_record_id = ?
      AND disposition IN ('invalid_key', 'format_error', 'idempotent_conflict')
    ORDER BY id
  `).iterate(normalizedRecordId);

  let hasFileFailure = false;
  for (const row of db.prepare(`
    SELECT NULL AS idempotency_key,
           COALESCE(import_error.source_file, '') AS source_file_name,
           import_error.source_row AS source_row,
           ${LEGACY_ERROR_CATEGORY_SQL} AS category,
           CASE WHEN import_error.field_name IS NULL OR import_error.field_name = ''
                THEN '[]' ELSE json_array(import_error.field_name) END AS abnormal_fields_json,
           '[]' AS diff_fields_json,
           import_error.message AS description
    FROM vcc_fin_op_import_errors AS import_error
    JOIN vcc_fin_op_import_records AS record ON record.id = import_error.import_record_id
    WHERE import_error.import_record_id = ?
      AND ${LEGACY_ERROR_NOT_IN_ROWS_SQL}
    ORDER BY import_error.id
  `).iterate(normalizedRecordId)) {
    if (row.category === 'file_failure') hasFileFailure = true;
    yield row;
  }

  const record = getImportRecord(db, normalizedRecordId);
  if (record && String(record.status || '').startsWith('failed') && !hasFileFailure) {
    let sourceFiles = [];
    try { sourceFiles = JSON.parse(record.source_files_json || '[]'); } catch (_error) {}
    yield {
      idempotency_key: null,
      source_file_name: Array.isArray(sourceFiles) ? String(sourceFiles[0] || '') : '',
      source_row: null,
      category: 'file_failure',
      abnormal_fields_json: '[]',
      diff_fields_json: '[]',
      description: record.error_message || '导入事务失败并已回滚'
    };
  }
}

function countImportRowsByDisposition(db, recordId) {
  const rows = db.prepare(`
    SELECT disposition, COUNT(*) AS row_count
    FROM vcc_fin_op_import_staging_rows
    WHERE import_record_id = ?
    GROUP BY disposition
  `).all(recordId);
  return Object.fromEntries(rows.map((row) => [row.disposition || 'pending', Number(row.row_count) || 0]));
}

function countLegacyImportRowsByDisposition(db, recordId) {
  const rows = db.prepare(`
    SELECT disposition, COUNT(*) AS row_count
    FROM vcc_fin_op_import_rows
    WHERE import_record_id = ?
    GROUP BY disposition
  `).all(recordId);
  return Object.fromEntries(rows.map((row) => [row.disposition || 'pending', Number(row.row_count) || 0]));
}

function persistLegacyImportAnomalies(db, recordId) {
  db.prepare(`
    INSERT INTO vcc_fin_op_import_anomalies (
      import_record_id, import_source_id, effective_row_id,
      source_type, target_month, idempotency_key,
      source_file_name, sheet_name, source_row, category,
      abnormal_fields_json, description,
      incoming_content_hash, existing_content_hash, diff_fields_json
    )
    SELECT
      legacy.import_record_id,
      NULL,
      legacy.existing_effective_id,
      legacy.source_type,
      legacy.target_month,
      legacy.idempotency_key,
      COALESCE(legacy.source_file, ''),
      legacy.sheet_name,
      legacy.source_row,
      legacy.disposition,
      CASE
        WHEN COALESCE(legacy.validation_field, '') = '' THEN '[]'
        ELSE json_array(legacy.validation_field)
      END,
      COALESCE(
        NULLIF(legacy.validation_message, ''),
        CASE legacy.disposition
          WHEN 'invalid_key' THEN '幂等键缺失或无效'
          WHEN 'format_error' THEN '原表字段格式错误'
          ELSE '相同幂等键对应内容不一致'
        END
      ),
      legacy.content_hash,
      COALESCE(effective.content_hash, comparison.content_hash),
      COALESCE(NULLIF(legacy.diff_fields_json, ''), '[]')
    FROM vcc_fin_op_import_rows AS legacy
    LEFT JOIN vcc_fin_op_effective_rows AS effective
      ON effective.id = legacy.existing_effective_id
    LEFT JOIN vcc_fin_op_import_rows AS comparison
      ON comparison.id = legacy.comparison_import_row_id
    WHERE legacy.import_record_id = ?
      AND legacy.disposition IN ('invalid_key', 'format_error', 'idempotent_conflict')
      AND NOT EXISTS (
        SELECT 1 FROM vcc_fin_op_import_anomalies AS anomaly
        WHERE anomaly.import_record_id = legacy.import_record_id
          AND anomaly.source_file_name = COALESCE(legacy.source_file, '')
          AND COALESCE(anomaly.source_row, -1) = COALESCE(legacy.source_row, -1)
          AND anomaly.category = legacy.disposition
      )
    ORDER BY legacy.id
  `).run(recordId);

  for (const error of db.prepare(`
    SELECT import_error.source_file, import_error.sheet_name, import_error.source_row,
           import_error.field_name, import_error.error_code, import_error.message,
           ${LEGACY_ERROR_CATEGORY_SQL} AS category
    FROM vcc_fin_op_import_errors AS import_error
    JOIN vcc_fin_op_import_records AS record ON record.id = import_error.import_record_id
    WHERE import_error.import_record_id = ?
      AND ${LEGACY_ERROR_NOT_IN_ROWS_SQL}
    ORDER BY import_error.id
  `).all(recordId)) {
    const category = error.category;
    const duplicate = db.prepare(`
      SELECT 1 FROM vcc_fin_op_import_anomalies
      WHERE import_record_id = ?
        AND source_file_name = ?
        AND COALESCE(source_row, -1) = COALESCE(?, -1)
        AND category = ?
        AND description = ?
      LIMIT 1
    `).get(recordId, String(error.source_file || ''), error.source_row, category, error.message);
    if (duplicate) continue;
    addImportAnomaly(db, recordId, {
      category,
      sourceFile: error.source_file || '',
      sheetName: error.sheet_name,
      sourceRow: error.source_row,
      abnormalFields: error.field_name ? [error.field_name] : [],
      description: error.message
    });
  }
  return compactImportAnomalyCount(db, recordId);
}

function finalizeImportingRecords(db, records, {
  rowMessage,
  recordMessage,
  auditMessage
}) {
  for (const record of records) {
    db.prepare(`
      UPDATE vcc_fin_op_import_rows
      SET disposition = 'rolled_back',
          validation_message = COALESCE(validation_message, ?)
      WHERE import_record_id = ? AND disposition IS NULL
    `).run(rowMessage, record.id);
    // 中转行随后整批清掉，尚未判定的行直接计为回滚，不逐行改标记。
    const { pending: undecidedCount = 0, ...stagingCounts } = countImportRowsByDisposition(db, record.id);
    stagingCounts.rolled_back = (stagingCounts.rolled_back || 0) + undecidedCount;
    const legacyCounts = countLegacyImportRowsByDisposition(db, record.id);
    const counts = {};
    for (const disposition of [
      'accepted', 'idempotent_skip', 'invalid_key', 'idempotent_conflict',
      'format_error', 'rolled_back'
    ]) {
      counts[disposition] = (stagingCounts[disposition] || 0) + (legacyCounts[disposition] || 0);
    }
    if (counts.accepted > 0) {
      throw new Error(`导入记录 ${record.id} 含未完成但已 accepted 的 legacy 宽行，禁止猜测恢复`);
    }
    // v3.2.17 起导入暂存在 worker 连接的 TEMP 表中，worker 崩溃或被强制结束后暂存行随连接消失；
    // 已在检查点持久化的读取行数（raw_count）不能被解释为 0：差额计为回滚，保持六类计数守恒。
    const persistedRow = db.prepare(`
      SELECT raw_count FROM vcc_fin_op_import_records WHERE id = ?
    `).get(record.id);
    const persistedRawCount = Number(persistedRow && persistedRow.raw_count) || 0;
    const countedRawCount = Object.values(counts).reduce((sum, count) => sum + count, 0);
    if (persistedRawCount > countedRawCount) {
      counts.rolled_back = (counts.rolled_back || 0) + (persistedRawCount - countedRawCount);
    }
    const rawCount = Object.values(counts).reduce((sum, count) => sum + count, 0);
    persistStagingAnomalies(db, record.id);
    persistLegacyImportAnomalies(db, record.id);
    finishImportRecord(db, record.id, {
      status: counts.idempotent_conflict > 0 ? 'failed_conflict' : 'failed_validation',
      rawCount,
      skippedCount: counts.idempotent_skip || 0,
      invalidKeyCount: counts.invalid_key || 0,
      conflictCount: counts.idempotent_conflict || 0,
      formatErrorCount: counts.format_error || 0,
      rolledBackCount: counts.rolled_back || 0,
      errorMessage: recordMessage
    });
    const failurePayload = record.failureSource || {};
    addFileFailureAnomaly(db, record.id, { ...failurePayload, message: auditMessage });
    clearImportStagingRows(db, record.id);
    db.prepare(`DELETE FROM vcc_fin_op_import_rows WHERE import_record_id = ?`).run(record.id);
  }
}

function resolveBatchFailureSource(db, batchId, payload) {
  const importSourceId = normalizedPositiveInteger(
    payload.importSourceId,
    'VCC 导入异常来源 ID'
  );
  const sourceOrdinal = normalizedPositiveInteger(
    payload.sourceOrdinal,
    'VCC 导入异常来源序号'
  );
  const fileName = String(payload.fileName || payload.sourceFile || '');
  if (importSourceId === null && sourceOrdinal === null && !fileName) return null;
  const matches = db.prepare(`
    SELECT source.*, record.batch_id
    FROM vcc_fin_op_import_sources AS source
    JOIN vcc_fin_op_import_records AS record ON record.id = source.import_record_id
    WHERE record.batch_id = ?
      AND (? IS NULL OR source.id = ?)
      AND (? IS NULL OR source.source_ordinal = ?)
      AND (? = '' OR source.source_file_name = ?)
    ORDER BY source.id
  `).all(
    batchId,
    importSourceId, importSourceId,
    sourceOrdinal, sourceOrdinal,
    fileName, fileName
  );
  if (matches.length !== 1) {
    throw new Error(matches.length === 0
      ? 'VCC 导入异常来源不属于目标导入批次'
      : 'VCC 导入异常来源在目标导入批次内不唯一');
  }
  const source = matches[0];
  if (sourceOrdinal !== null && Number(source.source_ordinal) !== sourceOrdinal) {
    throw new Error('VCC 导入异常来源 ID 与来源序号不一致');
  }
  if (fileName && source.source_file_name !== fileName) {
    throw new Error('VCC 导入异常来源 ID 与文件名不一致');
  }
  return source;
}

function failImportBatch(db, batchId, {
  message = '导入运行异常，导入事务未完成',
  importSourceId,
  sourceOrdinal,
  fileName,
  sourceFile
} = {}) {
  const normalizedMessage = String(message || '导入运行异常，导入事务未完成');
  db.exec('BEGIN IMMEDIATE');
  try {
    const failureSource = resolveBatchFailureSource(db, batchId, {
      importSourceId,
      sourceOrdinal,
      fileName,
      sourceFile
    });
    const records = db.prepare(`
      SELECT id
      FROM vcc_fin_op_import_records
      WHERE batch_id = ? AND status = 'importing'
    `).all(batchId).map((record) => ({
      ...record,
      failureSource: failureSource && Number(failureSource.import_record_id) === Number(record.id)
        ? {
            importSourceId: Number(failureSource.id),
            sourceOrdinal: Number(failureSource.source_ordinal),
            fileName: failureSource.source_file_name
          }
        : null
    }));
    finalizeImportingRecords(db, records, {
      rowMessage: '导入运行异常，整表未导入',
      recordMessage: normalizedMessage,
      auditMessage: `${normalizedMessage}；已确认暂存行没有进入有效数据集`
    });
    db.prepare(`
      UPDATE vcc_fin_op_import_batches
      SET status = 'failed', error_message = ?, finished_at = datetime('now', 'localtime')
      WHERE id = ? AND status = 'importing'
    `).run(normalizedMessage, batchId);
    db.exec('COMMIT');
    // 失败记录已收口，本连接的中转数据不再需要。清不掉不影响收口：下次导入前会再清一次，连接关闭时临时文件也会删除。
    try { discardImportStaging(db); } catch (_discardError) { /* 见上 */ }
    return records.length;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* ignore */ }
    throw error;
  }
}

function recoverInterruptedImports(db) {
  const records = db.prepare(`
    SELECT id FROM vcc_fin_op_import_records WHERE status = 'importing'
  `).all();
  const batchCount = Number(db.prepare(`
    SELECT COUNT(*) AS row_count FROM vcc_fin_op_import_batches WHERE status = 'importing'
  `).get().row_count) || 0;
  if (records.length === 0 && batchCount === 0) return 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    finalizeImportingRecords(db, records, {
      rowMessage: '应用异常退出，导入未完成',
      recordMessage: '应用异常退出，导入事务未完成',
      auditMessage: '检测到未完成的导入记录，已确认没有数据进入有效数据集'
    });
    db.prepare(`
      UPDATE vcc_fin_op_import_batches
      SET status = 'failed', error_message = '应用异常退出，导入未完成',
          finished_at = datetime('now', 'localtime')
      WHERE status = 'importing'
    `).run();
    db.exec('COMMIT');
    return records.length;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* ignore */ }
    throw error;
  }
}

function getVccFinancialOpModuleState(db) {
  const facts = readFirstMonthFacts(db);
  const diagnostic = diagnoseFirstMonthFacts(facts);
  return {
    firstMonth: facts.firstMonth,
    openingMonths: facts.openingMonths,
    migrationDiagnostic: diagnostic.blocked ? diagnostic : null
  };
}

function claimVccFinancialOpFirstMonth(db, targetMonth) {
  const before = getVccFinancialOpModuleState(db);
  if (before.migrationDiagnostic) {
    return { claimed: false, firstMonth: before.firstMonth, diagnostic: before.migrationDiagnostic };
  }
  if (before.firstMonth !== null) {
    return {
      claimed: false,
      firstMonth: before.firstMonth,
      conflict: before.firstMonth !== targetMonth
    };
  }
  const result = db.prepare(`
    UPDATE vcc_fin_op_module_state
    SET first_month = ?, updated_at = datetime('now', 'localtime')
    WHERE singleton_id = 1 AND first_month IS NULL
  `).run(targetMonth);
  const after = getVccFinancialOpModuleState(db);
  return {
    claimed: Number(result.changes) === 1,
    firstMonth: after.firstMonth,
    conflict: after.firstMonth !== targetMonth,
    diagnostic: after.migrationDiagnostic
  };
}

module.exports = {
  IMPORT_ROW_INSERT_SQL,
  STAGING_RAW_TABLE,
  prepareImportStaging,
  discardImportStaging,
  createStagingRowWriter,
  indexImportStaging,
  createImportBatch,
  finishImportBatch,
  createImportRecord,
  createImportSource,
  finishImportRecord,
  persistStagingAnomalies,
  addFileFailureAnomaly,
  addImportAnomaly,
  addImportAnomalies,
  clearImportStagingRows,
  addImportError,
  getImportBatch,
  getImportRecord,
  listImportRecordsByBatch,
  listImportSources,
  listImportMonths,
  listImportRecords,
  countExportableImportAnomalies,
  countExportableImportAnomaliesByMonth,
  iterateExportableImportAnomalies,
  iterateSystemZeroFillAuditRows,
  countSystemZeroFillAuditRows,
  listSystemZeroFills,
  countImportRowsByDisposition,
  failImportBatch,
  recoverInterruptedImports,
  refreshImportRecordArchiveState,
  getVccFinancialOpModuleState,
  claimVccFinancialOpFirstMonth
};
