'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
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
const { sheetReaderOptions } = require('./reader-budgets');
const { measureStage, measureStageSync } = require('./import-metrics');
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
// 停止整次导入的错误：用户取消，或内存不足（接着读下一张原表只会再次中止）。其余读取错误只把当前原表记为失败。
const IMPORT_STOP_CODES = new Set([IMPORT_CANCELLED_CODE, 'EXECUTION_MEMORY_LIMIT_EXCEEDED', 'EXECUTION_SYSTEM_MEMORY_PRESSURE']);
const STAGING_COMMIT_INTERVAL = 50000;
const MEMORY_SAMPLE_INTERVAL = 10000;
const CONFLICT_BATCH_ROWS = 200;
const GIB = 1024 ** 3;
const WRITE_CACHE_MAX_BYTES = GIB / 2;
// 有效行中取自中转行的列；旧存储契约（v1）的有效行还保存业务键原值、来源文件与整行原文。
const EFFECTIVE_COLUMNS = `
  source_type, idempotency_key, content_hash, hash_version, raw_contract_version,
  target_month, subject, stat_currency, signed_amount,
  business_department, counterparty_department, business_sub_type,
  channel_name, mid, recon_type,
  pending_currency, pending_amount, flow_currency, flow_amount, currency_mismatch,
  import_record_id, import_source_id, sheet_name, source_row`;
const LEGACY_EFFECTIVE_COLUMNS = `${EFFECTIVE_COLUMNS}, idempotency_key_raw, source_file, raw_json`;

function throwIfCancelled(shouldCancel) {
  if (typeof shouldCancel !== 'function' || !shouldCancel()) return;
  const error = new Error('VCC 财务OP导入已取消，已读取数据未进入有效数据集');
  error.code = IMPORT_CANCELLED_CODE;
  throw error;
}

function stopsWholeImport(error) {
  return Boolean(error) && IMPORT_STOP_CODES.has(error.code);
}

// 载入共享字符串可能要几十秒，期间也响应取消和内存检查；两者都以抛错中止，错误原样透出。
function createOpeningToken({ shouldCancel, checkMemory }) {
  return {
    get cancelled() {
      throwIfCancelled(shouldCancel);
      if (checkMemory) checkMemory();
      return false;
    }
  };
}

function saveRawCount(db, recordId, rawCount) {
  db.prepare(`
    UPDATE vcc_fin_op_import_records
    SET raw_count = ?
    WHERE id = ? AND status = 'importing'
  `).run(rawCount, recordId);
}

function commitStagingProgress(db, recordId, rawCount) {
  db.exec('COMMIT');
  saveRawCount(db, recordId, rawCount);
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
//   row 的 target_month、raw_json 取自本次的行，其余列取自已有有效行。
function onlySubjectChanged(row) {
  const mapped = mapDetailRow({
    sourceType: row.source_type,
    targetMonth: row.target_month,
    values: parseRawJson(row.raw_json),
    assignedSubject: row.subject,
    sourceFile: '',
    sheetName: '',
    sourceRow: row.source_row
  });
  return mappedContentHashForStoredVersion(row, mapped) === row.content_hash;
}

// 通道主体按拒付明细自动确定，同一行的主体可能与旧行不同：区分只有主体变了，还是其他内容也变了。
function describeSubjectConflicts(db) {
  const nextRows = db.prepare(`
    SELECT incoming.id, incoming.target_month, raw.raw_json,
           effective.source_type, effective.subject, effective.content_hash, effective.hash_version,
           effective.import_record_id, effective.source_row
    FROM vcc_fin_op_import_staging_rows AS incoming
    CROSS JOIN vcc_fin_op_effective_rows AS effective ON effective.id = incoming.existing_effective_id
    CROSS JOIN ${repository.STAGING_RAW_TABLE} AS raw ON raw.id = incoming.id
    WHERE incoming.disposition = 'idempotent_conflict' AND incoming.id > ?
      AND effective.subject <> incoming.subject
    ORDER BY incoming.id
    LIMIT ${CONFLICT_BATCH_ROWS}
  `);
  const update = db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows
    SET diff_fields_json = ?, validation_message = validation_message || ?
    WHERE id = ?
  `);
  let rows = nextRows.all(0);
  while (rows.length > 0) {
    for (const row of rows) {
      const contentChanged = !onlySubjectChanged(row);
      update.run(
        JSON.stringify(['公司主体', ...(contentChanged ? ['业务内容'] : [])]),
        contentChanged ? '；其他业务内容（含自动回填的值）也有变化' : '',
        row.id
      );
    }
    rows = nextRows.all(rows.at(-1).id);
  }
}

// 为冲突行记下对端与不同的字段。分批处理，冲突再多也不会整批读进内存。
function updateConflictComparisons(db, sourceType) {
  const effectiveHasRaw = hasEffectiveRawJson(db);
  if (!effectiveHasRaw) {
    // 有效行不保存原文，与已有有效行冲突时只能说明业务内容不同；通道另外区分主体。
    db.prepare(`
      UPDATE vcc_fin_op_import_staging_rows
      SET diff_fields_json = '["业务内容"]'
      WHERE disposition = 'idempotent_conflict' AND existing_effective_id IS NOT NULL
    `).run();
    if (sourceType === SOURCE_TYPES.CHANNEL) describeSubjectConflicts(db);
  }
  const nextConflictRows = db.prepare(`
    SELECT incoming.id, incoming.idempotency_key, incoming.content_hash, incoming.raw_contract_version,
           incoming.subject, raw.raw_json,
           ${effectiveHasRaw
    ? 'effective.raw_json AS existing_raw_json, effective.raw_contract_version AS existing_raw_contract_version, effective.subject AS existing_subject'
    : 'NULL AS existing_raw_json'}
    FROM vcc_fin_op_import_staging_rows AS incoming
    JOIN ${repository.STAGING_RAW_TABLE} AS raw ON raw.id = incoming.id
    ${effectiveHasRaw ? 'LEFT JOIN vcc_fin_op_effective_rows AS effective ON effective.id = incoming.existing_effective_id' : ''}
    WHERE incoming.disposition = 'idempotent_conflict' AND incoming.id > ?
      ${effectiveHasRaw ? '' : 'AND incoming.existing_effective_id IS NULL'}
    ORDER BY incoming.id
    LIMIT ${CONFLICT_BATCH_ROWS}
  `);
  const findPeer = db.prepare(`
    SELECT peer.id, peer.raw_contract_version, peer.subject, raw.raw_json
    FROM vcc_fin_op_import_staging_rows AS peer
    JOIN ${repository.STAGING_RAW_TABLE} AS raw ON raw.id = peer.id
    WHERE peer.idempotency_key = ? AND peer.content_hash <> ?
    ORDER BY peer.id
    LIMIT 1
  `);
  const update = db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows
    SET comparison_import_row_id = ?, diff_fields_json = ?
    WHERE id = ?
  `);
  let rows = nextConflictRows.all(0);
  while (rows.length > 0) {
    for (const row of rows) {
      const peer = row.existing_raw_json
        ? { id: null, raw_json: row.existing_raw_json, raw_contract_version: row.existing_raw_contract_version, subject: row.existing_subject }
        : findPeer.get(row.idempotency_key, row.content_hash);
      update.run(
        peer ? peer.id : null,
        JSON.stringify(peer
          ? diffFieldNames(sourceType, row.raw_json, peer.raw_json, row.subject, peer.subject,
            row.raw_contract_version, peer.raw_contract_version)
          : ['业务内容']),
        row.id
      );
    }
    rows = nextConflictRows.all(rows.at(-1).id);
  }
}

// 已判定去向的行数；未判定（disposition 为空）的行不在其中。只扫异常行的小索引，不扫全部中转行。
function countDispositions(db) {
  const counts = {
    idempotent_skip: 0,
    idempotent_conflict: 0,
    invalid_key: 0,
    format_error: 0
  };
  for (const row of db.prepare(`
    SELECT disposition, COUNT(*) AS row_count
    FROM vcc_fin_op_import_staging_rows
    WHERE disposition IS NOT NULL
    GROUP BY disposition
  `).all()) {
    if (!Object.hasOwn(counts, row.disposition)) throw new Error(`VCC 导入中转行去向未知：${row.disposition}`);
    counts[row.disposition] = Number(row.row_count) || 0;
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

// 整表未导入：尚未判定的行全部计为回滚。中转行随后丢弃，不逐行改标记。
function finalizeFailedRows(db, recordId, sourceType, rawCount, message) {
  updateConflictComparisons(db, sourceType);

  const counts = countDispositions(db);
  const invalidKeyCount = counts.invalid_key;
  const conflictCount = counts.idempotent_conflict;
  const formatErrorCount = counts.format_error;
  const skippedCount = counts.idempotent_skip;
  const rolledBackCount = rawCount - invalidKeyCount - conflictCount - formatErrorCount - skippedCount;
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
}

// 与已有有效行同键的中转行：内容相同为幂等跳过，不同为幂等冲突。有效行在 (source_type, idempotency_key) 上唯一。
//   先按业务键次序同时走两边的索引找出同键的行，再按中转行次序更新：业务键乱序时也不会每行随机读一次。
function markRowsAgainstEffective(db, sourceType) {
  const matched = Number(db.prepare(`
    INSERT INTO temp.vcc_fin_op_import_staging_matches (staging_id, effective_id)
    SELECT incoming.id, effective.id
    FROM temp.vcc_fin_op_import_staging_rows AS incoming INDEXED BY idx_vcc_fin_op_staging_key
    CROSS JOIN vcc_fin_op_effective_rows AS effective
      ON effective.source_type = ? AND effective.idempotency_key = incoming.idempotency_key
    WHERE incoming.idempotency_key IS NOT NULL
    ORDER BY incoming.id
  `).run(sourceType).changes);
  if (matched === 0) return;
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
    FROM temp.vcc_fin_op_import_staging_matches AS matched
    CROSS JOIN vcc_fin_op_effective_rows AS effective ON effective.id = matched.effective_id
    WHERE incoming.id = matched.staging_id AND incoming.disposition IS NULL
  `).run();
}

// 批内出现不止一次的业务键：一遍索引扫描得出。其中可能含已判定的行，使用时再按 disposition 排除。
function collectRepeatedKeys(db) {
  return Number(db.prepare(`
    INSERT INTO temp.vcc_fin_op_import_staging_repeats (idempotency_key)
    SELECT idempotency_key
    FROM temp.vcc_fin_op_import_staging_rows INDEXED BY idx_vcc_fin_op_staging_key
    WHERE idempotency_key IS NOT NULL
    GROUP BY idempotency_key
    HAVING COUNT(*) > 1
  `).run().changes);
}

// 同一导入批次内同键异内容：全部标为冲突（与已有有效行的比较已在 markRowsAgainstEffective 完成）。
function markMixedBatchKeys(db) {
  db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows
    SET disposition = 'idempotent_conflict',
        validation_field = 'idempotency_key',
        validation_message = '同一导入批次内业务键相同但原始业务内容不一致'
    WHERE disposition IS NULL AND id IN (
      SELECT member.id
      FROM (
        SELECT incoming.idempotency_key
        FROM temp.vcc_fin_op_import_staging_repeats AS repeated
        CROSS JOIN temp.vcc_fin_op_import_staging_rows AS incoming INDEXED BY idx_vcc_fin_op_staging_key
          ON incoming.idempotency_key = repeated.idempotency_key
        WHERE incoming.disposition IS NULL
        GROUP BY incoming.idempotency_key
        HAVING COUNT(DISTINCT incoming.content_hash) > 1
      ) AS mixed
      CROSS JOIN temp.vcc_fin_op_import_staging_rows AS member INDEXED BY idx_vcc_fin_op_staging_key
        ON member.idempotency_key = mixed.idempotency_key
    )
  `).run();
}

// 同一导入批次内同键同内容：读取顺序最早的一行留待写入，其余幂等跳过。
function markDuplicateBatchRows(db) {
  db.prepare(`
    UPDATE vcc_fin_op_import_staging_rows
    SET disposition = 'idempotent_skip',
        validation_message = '同键同内容，幂等跳过，未参与重复计算'
    WHERE id IN (
      SELECT id
      FROM (
        SELECT incoming.id,
               ROW_NUMBER() OVER (PARTITION BY incoming.idempotency_key ORDER BY incoming.id) AS position
        FROM temp.vcc_fin_op_import_staging_repeats AS repeated
        CROSS JOIN temp.vcc_fin_op_import_staging_rows AS incoming INDEXED BY idx_vcc_fin_op_staging_key
          ON incoming.idempotency_key = repeated.idempotency_key
        WHERE incoming.disposition IS NULL
      )
      WHERE position > 1
    )
  `).run();
}

// 写正式表时，业务键唯一索引按乱序的位置插入；缓存放得下大部分索引页，才不会几乎每行都读写一次磁盘。
//   只影响速度。取可用内存超出 1 GiB 部分的一半，最多 512 MiB；不比连接原有的缓存大时不调整。返回恢复函数。
function enlargeWriteCache(db, availableBytes = os.freemem()) {
  const previous = Number(db.prepare('PRAGMA main.cache_size').get().cache_size);
  const pageSize = Number(db.prepare('PRAGMA main.page_size').get().page_size);
  const previousBytes = previous < 0 ? -previous * 1024 : previous * pageSize;
  const bytes = Math.min(WRITE_CACHE_MAX_BYTES, (availableBytes - GIB) / 2);
  if (bytes <= previousBytes) return () => {};
  db.exec(`PRAGMA main.cache_size = -${Math.floor(bytes / 1024)}`);
  return () => { db.exec(`PRAGMA main.cache_size = ${previous}`); };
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

// 把没有判定为异常、冲突或重复的中转行写入正式表。rawCount 是读取阶段数出的行数，用来核对行数守恒。
function promoteRows(db, recordId, targetMonth, sourceType, { rawCount, channelPreprocessing }) {
  markDuplicateBatchRows(db);

  const effectiveHasRaw = hasEffectiveRawJson(db);
  const columns = effectiveHasRaw ? LEGACY_EFFECTIVE_COLUMNS : EFFECTIVE_COLUMNS;
  const insertedCount = Number(db.prepare(`
    INSERT INTO vcc_fin_op_effective_rows (${columns})
    SELECT ${columns}
    FROM vcc_fin_op_import_staging_rows AS incoming
    ${effectiveHasRaw ? `CROSS JOIN ${repository.STAGING_RAW_TABLE} AS raw ON raw.id = incoming.id` : ''}
    WHERE incoming.disposition IS NULL
    ORDER BY incoming.id
  `).run().changes);

  // fallback 只给尚未绑定存档原件的来源兜底；生产导入在写入前已绑定 ready 原件，
  // 读取方（dataset writer / review export）对已绑定来源只走原件，写入即是死数据。
  const hasUnboundSource = Boolean(db.prepare(`
    SELECT 1 FROM vcc_fin_op_import_sources
    WHERE import_record_id = ? AND archive_artifact_id IS NULL
    LIMIT 1
  `).get(recordId));
  if (hasUnboundSource) {
    db.prepare(`
      INSERT INTO vcc_fin_op_effective_raw_fallback (
        effective_row_id, import_source_id, raw_contract_version, raw_json
      )
      SELECT effective.id, staging.import_source_id,
             staging.raw_contract_version, raw.raw_json
      FROM vcc_fin_op_import_staging_rows staging
      JOIN ${repository.STAGING_RAW_TABLE} raw ON raw.id = staging.id
      JOIN vcc_fin_op_import_sources source
        ON source.id = staging.import_source_id
      JOIN vcc_fin_op_effective_rows effective
        ON effective.source_type = staging.source_type
       AND effective.idempotency_key = staging.idempotency_key
      WHERE staging.disposition IS NULL
        AND source.archive_artifact_id IS NULL
      ON CONFLICT(effective_row_id) DO UPDATE SET
        import_source_id = excluded.import_source_id,
        raw_contract_version = excluded.raw_contract_version,
        raw_json = excluded.raw_json
    `).run();
  }

  const counts = countDispositions(db);
  const skippedCount = counts.idempotent_skip;
  const invalidKeyCount = counts.invalid_key;
  const conflictCount = counts.idempotent_conflict;
  const formatErrorCount = counts.format_error;
  const accountedCount = insertedCount + skippedCount + invalidKeyCount + conflictCount + formatErrorCount;
  if (accountedCount !== rawCount) {
    throw new Error(`${SOURCE_LABELS[sourceType]}行数不守恒：读取 ${rawCount} 行，去向合计 ${accountedCount} 行，整表未导入`);
  }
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
}

// 业务数据已提交，清理失败不影响结果：下一个导入记录开始前会再清一次，连接关闭时临时文件也会删除。
function releaseStaging(db, metrics) {
  try {
    measureStageSync(metrics, 'cleanup', () => repository.discardImportStaging(db));
  } catch (_error) { /* 见上 */ }
}

// 判定中转行的去向并写入正式表。rawCount 为读取阶段写入中转区的行数。
function classifyAndPromote(db, recordId, targetMonth, sourceType, {
  rawCount,
  channelPreprocessing = null,
  metrics = null
}) {
  let restoreCache = () => {};
  try {
    // 只写临时文件，放在事务之前，不占用主库的写锁。
    measureStageSync(metrics, 'index', () => repository.indexImportStaging(db));
    db.exec('BEGIN IMMEDIATE');
    measureStageSync(metrics, 'dedupe', () => {
      markRowsAgainstEffective(db, sourceType);
      if (collectRepeatedKeys(db) > 0) markMixedBatchKeys(db);
      // 须在幂等判定之后：被过滤的行不占用拒付；须在判断有没有可写入的行之前。
      if (channelPreprocessing) rejectDuplicateDisputeClaims(db, recordId);
    });

    const hasCandidates = () => Boolean(db.prepare(`
      SELECT 1 FROM vcc_fin_op_import_staging_rows WHERE disposition IS NULL LIMIT 1
    `).get());
    if (hasArchivedDataset(db, targetMonth, sourceType) && hasCandidates()) {
      const message = `${targetMonth} 已归档，禁止向 ${SOURCE_LABELS[sourceType]} 新增有效数据`;
      finalizeFailedRows(db, recordId, sourceType, rawCount, message);
    } else {
      updateConflictComparisons(db, sourceType);
      restoreCache = enlargeWriteCache(db);
      measureStageSync(metrics, 'write', () => promoteRows(db, recordId, targetMonth, sourceType, { rawCount, channelPreprocessing }));
    }
    measureStageSync(metrics, 'commit', () => db.exec('COMMIT'));
  } catch (error) {
    safeRollback(db);
    throw describeDiskFull(error);
  } finally {
    restoreCache();
  }
  releaseStaging(db, metrics);
  return recordResult(db, recordId);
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
  channelPreprocessing = null,
  readerBudgets = undefined,
  // 只在读取阶段调用；开始去重和写正式表之后不再因内存中止。
  checkMemory = null,
  metrics = null
}) {
  if (!DETAIL_SOURCE_TYPES.has(sourceType)) throw new Error(`不是明细原表类型：${sourceType}`);
  const normalizedMonth = normalizeYearMonth(targetMonth);
  if (!normalizedMonth) throw new Error(`导入账期格式无效：${targetMonth}`);
  if (!Array.isArray(files) || files.length === 0) throw new Error('逻辑原表至少需要一个文件');
  if (channelPreprocessing && sourceType !== SOURCE_TYPES.CHANNEL) throw new Error('只有通道明细需要预处理');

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
  repository.prepareImportStaging(db);
  const writeStagingRow = repository.createStagingRowWriter(db);
  const openingToken = createOpeningToken({ shouldCancel, checkMemory });
  let rawCount = 0;
  let preprocessor = null;
  let writePreprocess = null;
  if (channelPreprocessing) {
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
        workbook = await measureStage(metrics, 'open', () => (
          openWorkbookSheets(file.filePath, { ...sheetReaderOptions(readerBudgets), cancelToken: openingToken })
        ));
        metrics?.add('files', 1);
        metrics?.add('sourceBytes', file.sizeBytes);
        for (const selectedSheet of file.sheets || [file]) {
          throwIfCancelled(shouldCancel);
          const fileResult = await measureStage(metrics, 'read', () => streamDetailRows(file.filePath, sourceType, {
          workbook,
          sheetName: selectedSheet.sheetName,
          sheetIndex: selectedSheet.sheetIndex,
          headerRow: selectedSheet.headerRow,
          // 导入时结构（设置 → 模板文件用户版本，见 source-structure.js）：读出的 values 已对应回内置列序。
          sourceHeaders: selectedSheet.sourceHeaders,
          onDataRow: ({ rowR, values, sourceFile, sheetName, keyCellType, cellTypeOf }) => {
            throwIfCancelled(shouldCancel);
            if (checkMemory) checkMemory();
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
            const stagingRowId = writeStagingRow(
              Number(file.importSourceId), mappedRowToInsertParams(recordId, mapped), mapped.rawJson
            );
            if (processed && mapped.disposition === null && (processed.dispute || processed.backfills.length > 0)) {
              writePreprocess(stagingRowId, processed);
            }
            rawCount += 1;
            if (metrics && rawCount % MEMORY_SAMPLE_INTERVAL === 0) metrics.sampleMemory();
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
          }));
          metrics?.add('sheets', 1);
          metrics?.add('rows', fileResult.rowCount);
          if (fileResult.rowCount === 0) {
            const error = new Error(`${fileResult.sourceFile} / ${selectedSheet.sheetName || fileResult.sheetName}：${SOURCE_LABELS[sourceType]}没有数据行`);
            error.code = 'empty-source-shard';
            throw error;
          }
        }
      } catch (error) {
        throw attachSourceIdentity(error, file);
      } finally {
        if (workbook) {
          metrics?.addSharedStrings(workbook.sharedStrings);
          await workbook.close();
        }
      }
      // 首次 SHA 记录与实际解析必须属于同一份字节内容。解析完成后、任何
      // effective 提升前再次全量核对；不一致只会留下文件级失败事件。
      await measureStage(metrics, 'hash', () => assertSourceFileMatchesSync(file));
    }
    throwIfCancelled(shouldCancel);
    // 最后一次检查内存：之后开始写正式表，不再因内存中止。
    if (checkMemory) checkMemory();
    if (rawCount === 0) throw new Error(`${SOURCE_LABELS[sourceType]}没有有效数据行`);
    // 失败收口以这里保存的读取行数为准：中转行少了也不会少算。
    saveRawCount(db, recordId, rawCount);
    db.exec('COMMIT');
  } catch (error) {
    describeDiskFull(error);
    try {
      // 已读取、未判定为异常的行全部计为回滚；中转行随后丢弃，不逐行改标记。
      const counts = countDispositions(db);
      const invalidKeyCount = counts.invalid_key;
      const formatErrorCount = counts.format_error;
      const rolledBackCount = rawCount - invalidKeyCount - formatErrorCount;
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
        db.exec('COMMIT');
      } catch (fallbackError) {
        safeRollback(db);
        throw fallbackError;
      }
    }
    releaseStaging(db, metrics);
    if (stopsWholeImport(error)) throw error;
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
  return classifyAndPromote(db, recordId, normalizedMonth, sourceType, { rawCount, channelPreprocessing, metrics });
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
  createOpeningToken,
  saveRawCount,
  stopsWholeImport,
  throwIfCancelled,
  diffFieldNames,
  classifyAndPromote,
  enlargeWriteCache,
  importDetailGroup,
  importDetailBatch,
  inspectAndPrepareFiles
};
