'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const {
  SOURCE_TYPES,
  SOURCE_LABELS,
  PENDING_HEADERS,
  getSourceDefinition
} = require('./definitions');
const {
  mapDetailRow,
  mappedRowToInsertParams,
  normalizeYearMonth,
  pendingCanonicalValues
} = require('./row-mapper');
const { mappedContentHashForStoredVersion } = require('./mapped-lineage-contract');
const { inspectSourceFiles, streamDetailRows, openWorkbookSheets } = require('./workbook-reader');
const {
  attachSourceIdentity,
  assertSourceFileMatchesSync,
  hashSourceFiles,
  sourceIdentityFromError
} = require('./source-lineage');
const repository = require('../vcc-financial-op-db/repository');
const { createChannelPreprocessor } = require('./channel-dispute-match');
const {
  createDisputeLookup,
  createPreprocessScratchWriter,
  ensurePreprocessScratch,
  parseImportRecordPreprocess,
  promoteChannelPreprocess,
  rejectDuplicateDisputeClaims
} = require('../vcc-financial-op-db/dispute-repository');

const DETAIL_SOURCE_TYPES = new Set([
  SOURCE_TYPES.RECHARGE,
  SOURCE_TYPES.FEE_FX,
  SOURCE_TYPES.CHANNEL,
  SOURCE_TYPES.PENDING
]);
const IMPORT_CANCELLED_CODE = 'vcc-import-cancelled';
const STAGING_COMMIT_INTERVAL = 50000;

function throwIfCancelled(shouldCancel) {
  if (typeof shouldCancel !== 'function' || !shouldCancel()) return;
  const error = new Error('VCC 财务OP导入已取消，已读取数据未进入有效数据集');
  error.code = IMPORT_CANCELLED_CODE;
  throw error;
}

function commitStagingProgress(db, recordId, rawCount) {
  db.exec('COMMIT');
  db.prepare(`
    UPDATE vcc_fin_op_import_records
    SET raw_count = ?
    WHERE id = ? AND status = 'importing'
  `).run(rawCount, recordId);
  db.exec('BEGIN IMMEDIATE');
}

// SQLITE_FULL（含扩展码）：导入暂存区或主库所在磁盘写满时给出可读原因。
function describeDiskFull(error) {
  if (!error || (Number(error.errcode) & 0xff) !== 13) return error;
  if (!String(error.message || '').startsWith('磁盘空间不足')) {
    error.message = `磁盘空间不足，导入已中止，请清理磁盘后重试（${error.message}）`;
  }
  return error;
}

function safeRollback(db) {
  try { db.exec('ROLLBACK'); } catch (_error) { /* ignore */ }
}

function sourceFileNames(files) {
  return files.map((file) => path.basename(file.filePath));
}

function parseRawJson(value) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_error) {
    return [];
  }
}

function comparableRawValues(sourceType, rawJson, rawContractVersion) {
  const values = parseRawJson(rawJson);
  if (sourceType !== SOURCE_TYPES.PENDING) {
    const definition = getSourceDefinition(sourceType);
    return { headers: definition ? definition.headers : [], values };
  }
  return {
    headers: PENDING_HEADERS,
    values: pendingCanonicalValues(values, rawContractVersion)
  };
}

function diffFieldNames(
  sourceType,
  leftRawJson,
  rightRawJson,
  leftSubject = '',
  rightSubject = '',
  leftRawContractVersion = 1,
  rightRawContractVersion = 1
) {
  const definition = getSourceDefinition(sourceType);
  if (!definition) return [];
  const left = comparableRawValues(sourceType, leftRawJson, leftRawContractVersion);
  const right = comparableRawValues(sourceType, rightRawJson, rightRawContractVersion);
  const fields = left.headers.filter((_header, index) => (
    String(left.values[index] ?? '') !== String(right.values[index] ?? '')
  ));
  if (sourceType === SOURCE_TYPES.CHANNEL && String(leftSubject) !== String(rightSubject)) {
    fields.push('公司主体');
  }
  return fields;
}

function recordResult(db, recordId) {
  const row = repository.getImportRecord(db, recordId);
  return {
    recordId,
    batchId: row.batch_id,
    targetMonth: row.target_month,
    sourceType: row.source_type,
    status: row.status,
    rawCount: Number(row.raw_count) || 0,
    insertedCount: Number(row.inserted_count) || 0,
    skippedCount: Number(row.skipped_count) || 0,
    invalidKeyCount: Number(row.invalid_key_count) || 0,
    conflictCount: Number(row.conflict_count) || 0,
    formatErrorCount: Number(row.format_error_count) || 0,
    rolledBackCount: Number(row.rolled_back_count) || 0,
    anomalyCount: Number(row.anomaly_count) || 0,
    archiveState: row.archive_state || repository.refreshImportRecordArchiveState(db, recordId),
    sourceFiles: repository.listImportSources(db, recordId),
    preprocess: parseImportRecordPreprocess(row),
    errorMessage: row.error_message || ''
  };
}

function hasEffectiveRawJson(db) {
  return db.prepare('PRAGMA table_info(vcc_fin_op_effective_rows)').all()
    .some((row) => row.name === 'raw_json');
}

// 有效行只留内容哈希：把本次的行按旧主体重算一次，与旧哈希相同才说明只有主体变了。
function onlySubjectChanged(incoming, existing) {
  const mapped = mapDetailRow({
    sourceType: existing.source_type,
    targetMonth: incoming.target_month,
    values: parseRawJson(incoming.raw_json),
    assignedSubject: existing.subject,
    sourceFile: '',
    sheetName: '',
    sourceRow: existing.source_row
  });
  return mappedContentHashForStoredVersion(existing, mapped) === existing.content_hash;
}

function updateConflictComparisons(db, recordId, sourceType) {
  if (!hasEffectiveRawJson(db)) {
    const conflictRows = db.prepare(`
      SELECT id, target_month, idempotency_key, content_hash, raw_json, raw_contract_version,
             subject, existing_effective_id
      FROM vcc_fin_op_import_staging_rows
      WHERE import_record_id = ? AND disposition = 'idempotent_conflict'
      ORDER BY id
    `).all(recordId);
    const findPeer = db.prepare(`
      SELECT id, raw_json, raw_contract_version, subject
      FROM vcc_fin_op_import_staging_rows
      WHERE import_record_id = ? AND idempotency_key = ? AND content_hash <> ?
      ORDER BY id
      LIMIT 1
    `);
    const findExisting = db.prepare(`
      SELECT source_type, subject, content_hash, hash_version, import_record_id, source_row
      FROM vcc_fin_op_effective_rows WHERE id = ?
    `);
    const appendMessage = db.prepare(`
      UPDATE vcc_fin_op_import_staging_rows SET validation_message = validation_message || ? WHERE id = ?
    `);
    const update = db.prepare(`
      UPDATE vcc_fin_op_import_staging_rows
      SET comparison_import_row_id = ?, diff_fields_json = ?
      WHERE id = ?
    `);
    for (const row of conflictRows) {
      if (row.existing_effective_id !== null) {
        const existing = sourceType === SOURCE_TYPES.CHANNEL ? findExisting.get(row.existing_effective_id) : null;
        const subjectChanged = Boolean(existing) && existing.subject !== row.subject;
        const contentChanged = !subjectChanged || !onlySubjectChanged(row, existing);
        update.run(null, JSON.stringify([
          ...(subjectChanged ? ['公司主体'] : []), ...(contentChanged ? ['业务内容'] : [])
        ]), row.id);
        if (subjectChanged && contentChanged) appendMessage.run('；其他业务内容（含自动回填的值）也有变化', row.id);
        continue;
      }
      const peer = findPeer.get(recordId, row.idempotency_key, row.content_hash);
      update.run(
        peer ? peer.id : null,
        JSON.stringify(peer
          ? diffFieldNames(
              sourceType,
              row.raw_json,
              peer.raw_json,
              row.subject,
              peer.subject,
              row.raw_contract_version,
              peer.raw_contract_version
            )
          : ['业务内容']),
        row.id
      );
    }
    return;
  }
  const conflictRows = db.prepare(`
    SELECT i.id, i.idempotency_key, i.content_hash, i.raw_json, i.raw_contract_version, i.subject,
           i.existing_effective_id, e.raw_json AS existing_raw_json,
           e.raw_contract_version AS existing_raw_contract_version,
           e.subject AS existing_subject
    FROM vcc_fin_op_import_staging_rows i
    LEFT JOIN vcc_fin_op_effective_rows e ON e.id = i.existing_effective_id
    WHERE i.import_record_id = ? AND i.disposition = 'idempotent_conflict'
    ORDER BY i.id
  `).all(recordId);
  const findPeer = db.prepare(`
    SELECT id, raw_json, raw_contract_version, subject
    FROM vcc_fin_op_import_staging_rows
    WHERE import_record_id = ? AND idempotency_key = ? AND content_hash <> ?
    ORDER BY id
    LIMIT 1
  `);
  const update = db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows
    SET comparison_import_row_id = ?, diff_fields_json = ?
    WHERE id = ?
  `);
  for (const row of conflictRows) {
    let comparisonId = null;
    let comparisonRaw = row.existing_raw_json;
    let comparisonRawContractVersion = row.existing_raw_contract_version;
    let comparisonSubject = row.existing_subject;
    if (!comparisonRaw) {
      const peer = findPeer.get(recordId, row.idempotency_key, row.content_hash);
      if (peer) {
        comparisonId = peer.id;
        comparisonRaw = peer.raw_json;
        comparisonRawContractVersion = peer.raw_contract_version;
        comparisonSubject = peer.subject;
      }
    }
    update.run(
      comparisonId,
      JSON.stringify(diffFieldNames(
        sourceType,
        row.raw_json,
        comparisonRaw || '[]',
        row.subject,
        comparisonSubject,
        row.raw_contract_version,
        comparisonRawContractVersion
      )),
      row.id
    );
  }
}

// 一次按处置结果分组计数，代替逐类 COUNT（暂存行百万级时省去多次全量扫描）。
function countDispositions(db, recordId) {
  const counts = {
    accepted: 0,
    idempotent_skip: 0,
    idempotent_conflict: 0,
    invalid_key: 0,
    format_error: 0,
    rolled_back: 0
  };
  for (const row of db.prepare(`
    SELECT disposition, COUNT(*) AS row_count
    FROM vcc_fin_op_import_staging_rows
    WHERE import_record_id = ? AND disposition IS NOT NULL
    GROUP BY disposition
  `).all(recordId)) {
    if (Object.hasOwn(counts, row.disposition)) counts[row.disposition] = Number(row.row_count) || 0;
  }
  return counts;
}

function hasArchivedDataset(db, targetMonth, sourceType) {
  return Boolean(db.prepare(`
    SELECT 1
    FROM vcc_fin_op_archives
    WHERE target_month = ?
    UNION ALL
    SELECT 1
    FROM vcc_fin_op_datasets
    WHERE target_month = ? AND dataset_type = ? AND data_status = 'archived'
    LIMIT 1
  `).get(targetMonth, targetMonth, sourceType));
}

function finalizeFailedRows(db, recordId, sourceType, message) {
  db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows
    SET disposition = 'rolled_back', validation_message = COALESCE(validation_message, ?)
    WHERE import_record_id = ? AND disposition IS NULL
  `).run(message, recordId);
  updateConflictComparisons(db, recordId, sourceType);

  const counts = countDispositions(db, recordId);
  const invalidKeyCount = counts.invalid_key;
  const conflictCount = counts.idempotent_conflict;
  const formatErrorCount = counts.format_error;
  const rolledBackCount = counts.rolled_back;
  const skippedCount = counts.idempotent_skip;
  const rawCount = invalidKeyCount + conflictCount + formatErrorCount + rolledBackCount + skippedCount;
  const status = conflictCount > 0 ? 'failed_conflict' : 'failed_validation';
  repository.persistStagingAnomalies(db, recordId);
  const anomalyCount = repository.addFileFailureAnomaly(db, recordId, { message });
  repository.finishImportRecord(db, recordId, {
    status,
    rawCount,
    invalidKeyCount,
    conflictCount,
    formatErrorCount,
    skippedCount,
    rolledBackCount,
    anomalyCount,
    errorMessage: message
  });
  repository.clearImportStagingRows(db, recordId);
}

// 与已有有效行同键的暂存行一遍判定：内容相同为幂等跳过，不同为幂等冲突。
// 有效行在 (source_type, idempotency_key) 上唯一，因此与原先两次带子查询的 UPDATE 等价。
function markRowsAgainstEffective(db, recordId) {
  db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows AS incoming
    SET disposition = CASE WHEN effective.content_hash = incoming.content_hash
                           THEN 'idempotent_skip' ELSE 'idempotent_conflict' END,
        existing_effective_id = effective.id,
        validation_field = CASE WHEN effective.content_hash = incoming.content_hash
                                THEN incoming.validation_field ELSE 'idempotency_key' END,
        validation_message = CASE WHEN effective.content_hash = incoming.content_hash
                                  THEN '同键同内容，幂等跳过，未参与重复计算'
                                  WHEN incoming.source_type = '${SOURCE_TYPES.CHANNEL}' AND effective.subject <> incoming.subject
                                  THEN '主体由“' || effective.subject || '”变为“' || incoming.subject
                                    || '”（通道主体按拒付明细自动确定），已保留旧行；要按新主体计算，请删除该月通道明细后与拒付明细一起重新导入'
                                  ELSE '同一业务键对应的原始业务内容不一致' END
    FROM vcc_fin_op_effective_rows AS effective
    WHERE incoming.import_record_id = ?
      AND incoming.disposition IS NULL
      AND effective.source_type = incoming.source_type
      AND effective.idempotency_key = incoming.idempotency_key
  `).run(recordId);
}

// 同一导入批次内同键异内容：全部标为冲突（与已有有效行的比较已在 markRowsAgainstEffective 完成）。
function markMixedBatchKeys(db, recordId) {
  const mixedKeys = db.prepare(`
    SELECT idempotency_key
    FROM vcc_fin_op_import_staging_rows
    WHERE import_record_id = ? AND disposition IS NULL
    GROUP BY idempotency_key
    HAVING COUNT(DISTINCT content_hash) > 1
  `).all(recordId).map((row) => row.idempotency_key);
  const markMixed = db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows
    SET disposition = 'idempotent_conflict',
        validation_field = 'idempotency_key',
        validation_message = '同一导入批次内业务键相同但原始业务内容不一致'
    WHERE import_record_id = ? AND idempotency_key = ? AND disposition IS NULL
  `);
  for (const key of mixedKeys) markMixed.run(recordId, key);
}

function filteredRowMessage(sourceType, counts) {
  const parts = [];
  if (counts.invalidKeyCount > 0) parts.push(`空键 ${counts.invalidKeyCount} 行`);
  if (counts.formatErrorCount > 0) parts.push(`格式异常 ${counts.formatErrorCount} 行`);
  if (counts.conflictCount > 0) parts.push(`幂等冲突 ${counts.conflictCount} 行`);
  return parts.length > 0
    ? `${SOURCE_LABELS[sourceType]}已过滤异常数据：${parts.join('、')}`
    : '';
}

function promoteRows(db, recordId, targetMonth, sourceType, channelPreprocessing) {
  db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows
    SET disposition = 'accepted'
    WHERE id IN (
      SELECT MIN(id)
      FROM vcc_fin_op_import_staging_rows
      WHERE import_record_id = ? AND disposition IS NULL
      GROUP BY idempotency_key
    )
  `).run(recordId);

  if (hasEffectiveRawJson(db)) {
    db.prepare(`
      INSERT INTO vcc_fin_op_effective_rows (
        source_type, idempotency_key_raw, idempotency_key, content_hash, hash_version,
        raw_contract_version,
        target_month, subject, stat_currency, signed_amount,
        business_department, counterparty_department, business_sub_type,
        channel_name, mid, recon_type,
        pending_currency, pending_amount, flow_currency, flow_amount, currency_mismatch,
        source_file, sheet_name, source_row, raw_json, import_record_id, import_source_id
      )
      SELECT
        source_type, idempotency_key_raw, idempotency_key, content_hash, hash_version,
        raw_contract_version,
        target_month, subject, stat_currency, signed_amount,
        business_department, counterparty_department, business_sub_type,
        channel_name, mid, recon_type,
        pending_currency, pending_amount, flow_currency, flow_amount, currency_mismatch,
        source_file, sheet_name, source_row, raw_json, import_record_id, import_source_id
      FROM vcc_fin_op_import_staging_rows
      WHERE import_record_id = ? AND disposition = 'accepted'
      ORDER BY id
    `).run(recordId);
  } else {
    db.prepare(`
      INSERT INTO vcc_fin_op_effective_rows (
        source_type, idempotency_key, content_hash, hash_version, raw_contract_version,
        target_month, subject, stat_currency, signed_amount,
        business_department, counterparty_department, business_sub_type,
        channel_name, mid, recon_type,
        pending_currency, pending_amount, flow_currency, flow_amount, currency_mismatch,
        import_record_id, import_source_id, sheet_name, source_row
      )
      SELECT
        source_type, idempotency_key, content_hash, hash_version, raw_contract_version,
        target_month, subject, stat_currency, signed_amount,
        business_department, counterparty_department, business_sub_type,
        channel_name, mid, recon_type,
        pending_currency, pending_amount, flow_currency, flow_amount, currency_mismatch,
        import_record_id, import_source_id, sheet_name, source_row
      FROM vcc_fin_op_import_staging_rows
      WHERE import_record_id = ? AND disposition = 'accepted'
      ORDER BY id
    `).run(recordId);
  }

  // fallback 只给尚未绑定存档原件的来源兜底；生产导入在写入前已绑定 ready 原件，
  // 读取方（dataset writer / review export）对已绑定来源只走原件，写入即是死数据。
  db.prepare(`
    INSERT INTO vcc_fin_op_effective_raw_fallback (
      effective_row_id, import_source_id, raw_contract_version, raw_json
    )
    SELECT effective.id, staging.import_source_id,
           staging.raw_contract_version, staging.raw_json
    FROM vcc_fin_op_import_staging_rows staging
    JOIN vcc_fin_op_import_sources source
      ON source.id = staging.import_source_id
    JOIN vcc_fin_op_effective_rows effective
      ON effective.source_type = staging.source_type
     AND effective.idempotency_key = staging.idempotency_key
    WHERE staging.import_record_id = ? AND staging.disposition = 'accepted'
      AND source.archive_artifact_id IS NULL
    ON CONFLICT(effective_row_id) DO UPDATE SET
      import_source_id = excluded.import_source_id,
      raw_contract_version = excluded.raw_contract_version,
      raw_json = excluded.raw_json
  `).run(recordId);

  db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows AS incoming
    SET disposition = 'idempotent_skip',
        existing_effective_id = (
          SELECT effective.id
          FROM vcc_fin_op_effective_rows effective
          WHERE effective.source_type = incoming.source_type
            AND effective.idempotency_key = incoming.idempotency_key
          LIMIT 1
        ),
        validation_message = '同键同内容，幂等跳过，未参与重复计算'
    WHERE incoming.import_record_id = ? AND incoming.disposition IS NULL
  `).run(recordId);

  const counts = countDispositions(db, recordId);
  const insertedCount = counts.accepted;
  const skippedCount = counts.idempotent_skip;
  const invalidKeyCount = counts.invalid_key;
  const conflictCount = counts.idempotent_conflict;
  const formatErrorCount = counts.format_error;
  const rolledBackCount = counts.rolled_back;
  const rawCount = insertedCount + skippedCount + invalidKeyCount
    + conflictCount + formatErrorCount + rolledBackCount;
  const filteredCount = invalidKeyCount + conflictCount + formatErrorCount;
  const status = insertedCount === 0
    ? (filteredCount > 0
      ? (conflictCount > 0 ? 'failed_conflict' : 'failed_validation')
      : 'all_skipped')
    : (skippedCount > 0 || filteredCount > 0 ? 'success_with_skips' : 'success');

  const anomalyCount = repository.persistStagingAnomalies(db, recordId);
  repository.finishImportRecord(db, recordId, {
    status,
    rawCount,
    insertedCount,
    skippedCount,
    invalidKeyCount,
    conflictCount,
    formatErrorCount,
    rolledBackCount,
    anomalyCount,
    errorMessage: filteredRowMessage(sourceType, {
      invalidKeyCount,
      conflictCount,
      formatErrorCount
    })
  });

  // 匹配关系、自动回填记录与有效行同一事务写入，只含本次成为有效数据的行。
  if (channelPreprocessing) {
    promoteChannelPreprocess(db, { recordId, targetMonth, insertedCount, ...channelPreprocessing });
  }

  if (insertedCount > 0) {
    db.prepare(`
      INSERT INTO vcc_fin_op_datasets (
        target_month, dataset_type, data_status, generated_at
      ) VALUES (
        ?, ?, 'unprocessed',
        COALESCE(
          (SELECT finished_at FROM vcc_fin_op_import_records WHERE id = ?),
          datetime('now', 'localtime')
        )
      )
      ON CONFLICT(target_month, dataset_type) DO UPDATE SET
        data_status = 'unprocessed', archived_run_id = NULL,
        revision = vcc_fin_op_datasets.revision + 1,
        generated_at = excluded.generated_at,
        updated_at = datetime('now', 'localtime')
    `).run(targetMonth, sourceType, recordId);
  }

  repository.clearImportStagingRows(db, recordId);
}

function classifyAndPromote(db, recordId, targetMonth, sourceType, { channelPreprocessing = null } = {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    markRowsAgainstEffective(db, recordId);
    markMixedBatchKeys(db, recordId);
    // 须在幂等判定之后：被过滤的行不占用拒付；须在候选行计数之前。
    if (channelPreprocessing) rejectDuplicateDisputeClaims(db, recordId);

    const candidateCount = Number(db.prepare(`
      SELECT COUNT(*) AS row_count
      FROM vcc_fin_op_import_staging_rows
      WHERE import_record_id = ? AND disposition IS NULL
    `).get(recordId).row_count) || 0;
    if (candidateCount > 0 && hasArchivedDataset(db, targetMonth, sourceType)) {
      const message = `${targetMonth} 已归档，禁止向 ${SOURCE_LABELS[sourceType]} 新增有效数据`;
      finalizeFailedRows(db, recordId, sourceType, message);
      db.exec('COMMIT');
      return recordResult(db, recordId);
    }

    updateConflictComparisons(db, recordId, sourceType);
    promoteRows(db, recordId, targetMonth, sourceType, channelPreprocessing);
    db.exec('COMMIT');
    return recordResult(db, recordId);
  } catch (error) {
    safeRollback(db);
    throw error;
  }
}

async function importDetailGroup({
  db,
  batchId,
  targetMonth,
  sourceType,
  files,
  recordId: preparedRecordId,
  onProgress,
  shouldCancel,
  // 通道明细的自动主体与空值回填：{ noDisputeDeclared, provenance }。生产导入必传；
  // 未传时按 Sheet 已带的主体导入（重放旧交接清单与底层用例）。
  channelPreprocessing = null
}) {
  if (!DETAIL_SOURCE_TYPES.has(sourceType)) throw new Error(`不是明细原表类型：${sourceType}`);
  const normalizedMonth = normalizeYearMonth(targetMonth);
  if (!normalizedMonth) throw new Error(`导入账期格式无效：${targetMonth}`);
  if (!Array.isArray(files) || files.length === 0) throw new Error('逻辑原表至少需要一个文件');

  let importFiles = files;
  let recordId = preparedRecordId;
  if (!recordId) {
    const hashedFiles = await hashSourceFiles(files);
    recordId = repository.createImportRecord(db, {
      batchId,
      targetMonth: normalizedMonth,
      sourceType,
      sourceFiles: sourceFileNames(hashedFiles)
    });
    importFiles = hashedFiles.map((file, index) => ({
      ...file,
      sourceOrdinal: index + 1,
      importSourceId: repository.createImportSource(db, recordId, {
        sourceOrdinal: index + 1,
        fileName: file.fileName,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes
      })
    }));
  }
  const insert = db.prepare(repository.STAGING_ROW_INSERT_SQL);
  let rawCount = 0;
  let preprocessor = null;
  let writePreprocess = null;
  if (channelPreprocessing) {
    if (sourceType !== SOURCE_TYPES.CHANNEL) throw new Error('只有通道明细需要预处理');
    ensurePreprocessScratch(db);
    preprocessor = createChannelPreprocessor({ targetMonth: normalizedMonth, ...createDisputeLookup(db) });
    writePreprocess = createPreprocessScratchWriter(db, recordId);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const file of importFiles) {
      throwIfCancelled(shouldCancel);
      let workbook;
      try {
        workbook = await openWorkbookSheets(file.filePath);
        for (const selectedSheet of file.sheets || [file]) {
          throwIfCancelled(shouldCancel);
          const fileResult = await streamDetailRows(file.filePath, sourceType, {
          workbook,
          sheetName: selectedSheet.sheetName,
          sheetIndex: selectedSheet.sheetIndex,
          headerRow: selectedSheet.headerRow,
          // 导入时结构（设置 → 模板文件用户版本，见 source-structure.js）：读出的 values 已对应回内置列序。
          sourceHeaders: selectedSheet.sourceHeaders,
          onDataRow: ({ rowR, values, sourceFile, sheetName, keyCellType, cellTypeOf }) => {
            throwIfCancelled(shouldCancel);
            const processed = preprocessor ? preprocessor.process(values, cellTypeOf) : null;
            const mapped = mapDetailRow({
              sourceType,
              values: processed ? processed.values : values,
              targetMonth: normalizedMonth,
              assignedSubject: processed ? processed.subject : selectedSheet.subject,
              preprocessProblem: processed ? processed.problem : null,
              sourceFile: file.fileName || sourceFile,
              sheetName,
              sourceRow: rowR,
              keyCellType
            });
            if (!Number.isSafeInteger(Number(file.importSourceId))) {
              throw new Error(`VCC 导入来源未登记：${path.basename(file.filePath)}`);
            }
            const params = mappedRowToInsertParams(recordId, mapped);
            const inserted = insert.run(params[0], Number(file.importSourceId), ...params.slice(1));
            if (processed && mapped.disposition === null && (processed.dispute || processed.backfills.length > 0)) {
              writePreprocess(Number(inserted.lastInsertRowid), processed);
            }
            rawCount += 1;
            if (rawCount % STAGING_COMMIT_INTERVAL === 0) {
              commitStagingProgress(db, recordId, rawCount);
            }
          },
          onProgress: (progress) => {
            if (typeof onProgress === 'function') {
              onProgress({
                phase: 'reading',
                recordId,
                sourceType,
                sourceFile: file.fileName || progress.sourceFile,
                sheetName: progress.sheetName,
                rows: rawCount
              });
            }
          }
          });
          if (fileResult.rowCount === 0) {
            const error = new Error(`${fileResult.sourceFile} / ${selectedSheet.sheetName || fileResult.sheetName}：${SOURCE_LABELS[sourceType]}没有数据行`);
            error.code = 'empty-source-shard';
            throw error;
          }
        }
      } catch (error) {
        throw attachSourceIdentity(error, file);
      } finally {
        if (workbook) await workbook.close();
      }
      // 首次 SHA 记录与实际解析必须属于同一份字节内容。解析完成后、任何
      // effective 提升前再次全量核对；不一致只会留下文件级失败事件。
      assertSourceFileMatchesSync(file);
    }
    throwIfCancelled(shouldCancel);
    if (rawCount === 0) throw new Error(`${SOURCE_LABELS[sourceType]}没有有效数据行`);
    db.exec('COMMIT');
  } catch (error) {
    describeDiskFull(error);
    const wasCancelled = error && error.code === IMPORT_CANCELLED_CODE;
    try {
      db.prepare(`
        UPDATE vcc_fin_op_import_staging_rows
        SET disposition = 'rolled_back',
            validation_message = COALESCE(validation_message, '原表读取未完成，整表未导入')
        WHERE import_record_id = ? AND disposition IS NULL
      `).run(recordId);
      const counts = countDispositions(db, recordId);
      const invalidKeyCount = counts.invalid_key;
      const formatErrorCount = counts.format_error;
      const rolledBackCount = counts.rolled_back;
      repository.persistStagingAnomalies(db, recordId);
      const anomalyCount = repository.addFileFailureAnomaly(db, recordId, {
        ...sourceIdentityFromError(error),
        message: error.message
      });
      repository.finishImportRecord(db, recordId, {
        status: 'failed_validation',
        rawCount,
        invalidKeyCount,
        formatErrorCount,
        rolledBackCount,
        anomalyCount,
        errorMessage: error.message
      });
      repository.clearImportStagingRows(db, recordId);
      db.exec('COMMIT');
    } catch (persistError) {
      safeRollback(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        const anomalyCount = repository.addFileFailureAnomaly(db, recordId, {
          ...sourceIdentityFromError(error),
          message: `${error.message}；异常分类保存失败：${persistError.message}`
        });
        repository.finishImportRecord(db, recordId, {
          status: 'failed_validation',
          rawCount,
          rolledBackCount: rawCount,
          anomalyCount,
          errorMessage: error.message
        });
        repository.clearImportStagingRows(db, recordId);
        db.exec('COMMIT');
      } catch (fallbackError) {
        safeRollback(db);
        throw fallbackError;
      }
    }
    if (wasCancelled) throw error;
    return recordResult(db, recordId);
  }

  if (typeof onProgress === 'function') {
    onProgress({
      phase: 'committing',
      recordId,
      sourceType,
      rows: rawCount
    });
  }
  return classifyAndPromote(db, recordId, normalizedMonth, sourceType, { channelPreprocessing });
}

async function importDetailBatch({
  db,
  targetMonth,
  files,
  onProgress,
  shouldCancel,
  batchId = crypto.randomUUID()
}) {
  const normalizedMonth = normalizeYearMonth(targetMonth);
  if (!normalizedMonth) throw new Error(`导入账期格式无效：${targetMonth}`);
  if (!Array.isArray(files) || files.length === 0) throw new Error('请选择至少一个原表文件');

  throwIfCancelled(shouldCancel);
  const hashedFiles = await hashSourceFiles(files);
  const grouped = new Map();
  for (const file of hashedFiles) {
    if (!DETAIL_SOURCE_TYPES.has(file.sourceType)) {
      throw new Error(`明细导入批次包含非明细原表：${file.sourceType || 'unknown'}`);
    }
    if (!grouped.has(file.sourceType)) grouped.set(file.sourceType, []);
    grouped.get(file.sourceType).push(file);
  }

  repository.createImportBatch(db, {
    id: batchId,
    targetMonth: normalizedMonth,
    fileCount: hashedFiles.length
  });

  const records = [];
  const recordIds = new Map();
  let outerError = null;
  try {
    for (const [sourceType, sourceFiles] of grouped) {
      const recordId = repository.createImportRecord(db, {
        batchId,
        targetMonth: normalizedMonth,
        sourceType,
        sourceFiles: sourceFileNames(sourceFiles)
      });
      recordIds.set(sourceType, recordId);
      grouped.set(sourceType, sourceFiles.map((file, index) => ({
        ...file,
        sourceOrdinal: index + 1,
        importSourceId: repository.createImportSource(db, recordId, {
          sourceOrdinal: index + 1,
          fileName: file.fileName,
          sha256: file.sha256,
          sizeBytes: file.sizeBytes
        })
      })));
    }
    for (const [sourceType, sourceFiles] of grouped) {
      throwIfCancelled(shouldCancel);
      records.push(await importDetailGroup({
        db,
        batchId,
        targetMonth: normalizedMonth,
        sourceType,
        files: sourceFiles,
        recordId: recordIds.get(sourceType),
        onProgress,
        shouldCancel
      }));
    }
  } catch (error) {
    outerError = error;
  }

  const failures = records.filter((record) => record.status.startsWith('failed'));
  if (outerError) {
    try {
      repository.failImportBatch(db, batchId, {
        errorCode: outerError.code || 'runtime-import-error',
        message: outerError.message || '导入运行异常，导入事务未完成',
        ...sourceIdentityFromError(outerError)
      });
    } catch (finalizeError) {
      outerError.message = `${outerError.message}；失败记录即时收口失败：${finalizeError.message}`;
    }
    throw outerError;
  }
  const status = failures.length > 0 ? 'completed_with_errors' : 'success';
  repository.finishImportBatch(db, batchId, status);
  return { batchId, targetMonth: normalizedMonth, status, records };
}

async function inspectAndPrepareFiles(filePaths, subjectByPath = {}) {
  const inspected = await inspectSourceFiles(filePaths);
  return inspected.map((file) => ({
    ...file,
    subject: file.requiresSubject ? String(subjectByPath[file.filePath] || '').trim() : ''
  }));
}

module.exports = {
  DETAIL_SOURCE_TYPES,
  IMPORT_CANCELLED_CODE,
  STAGING_COMMIT_INTERVAL,
  throwIfCancelled,
  diffFieldNames,
  classifyAndPromote,
  importDetailGroup,
  importDetailBatch,
  inspectAndPrepareFiles
};
