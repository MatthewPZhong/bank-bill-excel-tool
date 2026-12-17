'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  SOURCE_TYPES,
  SOURCE_LABELS
} = require('./definitions');
const { normalizeYearMonth } = require('./row-mapper');
const { inspectSourceFiles } = require('./workbook-reader');
const { freezeHandoffV2, buildMemberFiles, membersDigest, assertArtifactMember, handoffError } = require('./import-handoff');
const { createArchiveRepository } = require('../database/archive-repository');
const {
  DETAIL_SOURCE_TYPES,
  importDetailGroup,
  throwIfCancelled
} = require('./detail-importer');
const {
  importSystemOpWorkbookGroup,
  systemRecordResult
} = require('./system-op-importer');
const { importDisputeGroup } = require('./dispute-importer');
const repository = require('../vcc-financial-op-db/repository');
const {
  countDisputeRows,
  disputeGapMessage,
  getDisputeImportState,
  parseImportRecordPreprocess
} = require('../vcc-financial-op-db/dispute-repository');
const { hashSourceFiles, sourceIdentityFromError } = require('./source-lineage');

const IMPORT_BATCH_ID_MAX_LENGTH = 256;
const IMPORT_BATCH_ID_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function normalizeImportBatchId(value) {
  const candidate = value === undefined ? crypto.randomUUID() : value;
  if (typeof candidate !== 'string') {
    throw new TypeError('VCC 导入批次号必须是字符串');
  }
  if (!candidate || candidate !== candidate.trim()) {
    throw new TypeError('VCC 导入批次号不能为空或包含首尾空白');
  }
  if (candidate.length > IMPORT_BATCH_ID_MAX_LENGTH) {
    throw new TypeError(`VCC 导入批次号不能超过 ${IMPORT_BATCH_ID_MAX_LENGTH} 个字符`);
  }
  if (IMPORT_BATCH_ID_CONTROL_PATTERN.test(candidate)) {
    throw new TypeError('VCC 导入批次号不能包含控制字符');
  }
  return candidate;
}

function importHandoffMismatch(message) {
  const error = new Error(`VCC 导入输入与业务前耐久证据不一致：${message}`);
  error.code = 'vcc-import-handoff-mismatch';
  return error;
}

function freezeImportArchiveHandoffFiles(value, batchId) {
  const normalizedBatchId = normalizeImportBatchId(batchId);
  if (value?.version === 2) return freezeHandoffV2(value, normalizedBatchId);
  if (!Array.isArray(value) || value.length === 0) {
    throw importHandoffMismatch('缺少输入文件证据');
  }
  const paths = new Set();
  const sourceIdentities = new Set();
  const ordinals = new Map();
  const descriptors = value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw importHandoffMismatch(`第 ${index + 1} 项格式无效`);
    }
    const metadata = entry.metadata && typeof entry.metadata === 'object'
      ? entry.metadata
      : {};
    const rawPath = String(entry.filePath || '');
    if (!rawPath.trim()) throw importHandoffMismatch(`第 ${index + 1} 项缺少路径`);
    const filePath = path.resolve(rawPath);
    const sourceType = String(entry.sourceType || metadata.vccSourceType || '');
    if (!Object.values(SOURCE_TYPES).includes(sourceType)) {
      throw importHandoffMismatch(`第 ${index + 1} 项来源类型无效`);
    }
    const sourceOrdinal = Number(entry.sourceOrdinal ?? metadata.vccSourceOrdinal);
    if (!Number.isSafeInteger(sourceOrdinal) || sourceOrdinal < 1) {
      throw importHandoffMismatch(`第 ${index + 1} 项来源序号无效`);
    }
    const sha256 = String(entry.sha256 || entry.expectedSha256 || '').trim().toLowerCase();
    if (!SHA256_PATTERN.test(sha256)) {
      throw importHandoffMismatch(`第 ${index + 1} 项 SHA-256 无效`);
    }
    const sizeBytes = Number(entry.sizeBytes ?? entry.byteSize ?? entry.expectedSizeBytes);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      throw importHandoffMismatch(`第 ${index + 1} 项字节数无效`);
    }
    const taskRunId = String(
      entry.taskRunId || metadata.vccTaskRunId || metadata.vccImportBatchId || ''
    );
    if (taskRunId !== normalizedBatchId) {
      throw importHandoffMismatch(`第 ${index + 1} 项任务身份无效`);
    }
    const archiveArtifactId = Number(entry.archiveArtifactId);
    if (!Number.isSafeInteger(archiveArtifactId) || archiveArtifactId < 1) {
      throw importHandoffMismatch(`第 ${index + 1} 项 artifact 身份无效`);
    }
    const expectedOrdinal = (ordinals.get(sourceType) || 0) + 1;
    ordinals.set(sourceType, expectedOrdinal);
    if (sourceOrdinal !== expectedOrdinal) {
      throw importHandoffMismatch(`第 ${index + 1} 项来源顺序无效`);
    }
    const sourceIdentity = `${sourceType}\u0000${sourceOrdinal}`;
    if (paths.has(filePath) || sourceIdentities.has(sourceIdentity)) {
      throw importHandoffMismatch(`第 ${index + 1} 项来源重复`);
    }
    paths.add(filePath);
    sourceIdentities.add(sourceIdentity);
    return Object.freeze({
      filePath,
      sourceType,
      sourceOrdinal,
      sha256,
      sizeBytes,
      taskRunId,
      archiveArtifactId
    });
  });
  return Object.freeze(descriptors);
}

function assertImportArchiveHandoffMatches(hashedFiles, handoffFiles, batchId) {
  const descriptors = freezeImportArchiveHandoffFiles(handoffFiles, batchId);
  if (!Array.isArray(hashedFiles) || hashedFiles.length !== descriptors.length) {
    throw importHandoffMismatch('输入文件数量已变化');
  }
  for (let index = 0; index < hashedFiles.length; index += 1) {
    const actual = hashedFiles[index];
    const expected = descriptors[index];
    if (!actual
        || path.resolve(String(actual.filePath || '')) !== expected.filePath
        || String(actual.sourceType || '') !== expected.sourceType
        || String(actual.sha256 || '').toLowerCase() !== expected.sha256
        || Number(actual.sizeBytes) !== expected.sizeBytes) {
      throw importHandoffMismatch(`第 ${index + 1} 项路径、类型、SHA-256 或字节数已变化`);
    }
  }
  return descriptors;
}

function statVerifiedArchiveFiles(files, archiveHandoffFiles) {
  const expectedFiles = Array.isArray(archiveHandoffFiles && archiveHandoffFiles.files)
    ? archiveHandoffFiles.files
    : [];
  return Object.freeze(files.map((file, index) => {
    const filePath = path.resolve(String(file && file.filePath || ''));
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw handoffError('输入原件不是普通文件');
    const expected = expectedFiles[index] || {};
    return Object.freeze({
      ...file,
      filePath,
      fileName: path.basename(filePath),
      sha256: String(expected.sha256 || ''),
      sizeBytes: Number(stat.size)
    });
  }));
}

// 同一批里拒付明细固定最先处理：通道明细的主体依赖它。其余原表保持所选文件的顺序。
function orderSourceGroups(grouped) {
  return new Map([...grouped].sort(([left], [right]) => (
    Number(right === SOURCE_TYPES.DISPUTE) - Number(left === SOURCE_TYPES.DISPUTE)
  )));
}

// 通道明细必须在本月拒付明细之后导入；确实没有拒付的月份由用户声明。返回拒绝原因，允许时返回空串。
function channelGateMessage(db, { targetMonth, disputeRecord, noDisputeDeclared }) {
  if (disputeRecord && disputeRecord.status.startsWith('failed')) {
    return `本批 VCC拒付明细未导入成功，通道明细未导入。拒付明细的原因：${disputeRecord.errorMessage}`;
  }
  // 本批拒付一行都没新增、该月也没有自己的拒付行：多半是选错了月份的文件，先不动千万行的通道明细。
  // 用户确认无误后单独重新导入通道明细即可（预检会再次提示）。
  if (disputeRecord && disputeRecord.insertedCount === 0 && countDisputeRows(db, targetMonth) === 0) {
    const months = Object.keys(disputeRecord.preprocess?.crossMonthSkips || {}).sort();
    return `本批 VCC拒付明细全部已随 ${months.join('、')} 导入，${targetMonth} 没有新增拒付行，通道明细未导入。请确认是否选错文件；确认无误时，单独重新导入通道明细即可`;
  }
  return noDisputeDeclared ? '' : disputeGapMessage({ targetMonth, ...getDisputeImportState(db, targetMonth) });
}

function assertNoDisputeDeclaration(db, { targetMonth, noDisputeDeclared, hasDisputeFiles }) {
  if (!noDisputeDeclared) return;
  if (hasDisputeFiles || getDisputeImportState(db, targetMonth).state !== 'none') {
    const error = new Error(`${targetMonth} 已有 VCC拒付明细，不能同时声明「本月无拒付明细」`);
    error.code = 'vcc-no-dispute-declaration-conflict';
    throw error;
  }
}

function failRecordBeforeReading(db, recordId, message) {
  db.exec('BEGIN IMMEDIATE');
  try {
    repository.addFileFailureAnomaly(db, recordId, { message });
    repository.finishImportRecord(db, recordId, { status: 'failed_validation', errorMessage: message });
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* 保留主错误 */ }
    throw error;
  }
}

function detailRecordResult(record, db) {
  const sourceFiles = repository.listImportSources(db, record.recordId);
  return {
    ...record,
    sourceLabel: SOURCE_LABELS[record.sourceType],
    anomalyCount: Number(record.anomalyCount) || 0,
    archiveState: repository.refreshImportRecordArchiveState(db, record.recordId),
    sourceFiles
  };
}

function storedRecordResult(record, db) {
  return {
    recordId: Number(record.id),
    batchId: record.batch_id,
    targetMonth: record.target_month,
    sourceType: record.source_type,
    sourceLabel: SOURCE_LABELS[record.source_type],
    status: record.status,
    rawCount: Number(record.raw_count) || 0,
    insertedCount: Number(record.inserted_count) || 0,
    skippedCount: Number(record.skipped_count) || 0,
    invalidKeyCount: Number(record.invalid_key_count) || 0,
    conflictCount: Number(record.conflict_count) || 0,
    formatErrorCount: Number(record.format_error_count) || 0,
    rolledBackCount: Number(record.rolled_back_count) || 0,
    anomalyCount: Number(record.anomaly_count) || 0,
    archiveState: repository.refreshImportRecordArchiveState(db, Number(record.id)),
    sourceFiles: repository.listImportSources(db, Number(record.id)),
    preprocess: parseImportRecordPreprocess(record),
    errorMessage: record.error_message || '',
    // 批次中途取消或失败时，已入库的系统财务OP 补零也要能在提示里列出（v3.2.32）。
    ...(record.source_type === SOURCE_TYPES.SYSTEM_OP
      ? { zeroFills: repository.listSystemZeroFills(db, Number(record.id)) }
      : {})
  };
}

async function inspectFiles(filePaths) {
  return inspectSourceFiles(filePaths);
}

async function importFiles({
  db,
  targetMonth,
  files,
  onProgress,
  shouldCancel,
  batchId,
  archiveHandoffFiles,
  noDisputeDeclared = false,
  provenance = null,
  readerBudgets = undefined,
  checkMemory = null,
  metrics = null
}) {
  const normalizedBatchId = normalizeImportBatchId(batchId);
  const normalizedMonth = normalizeYearMonth(targetMonth);
  if (!normalizedMonth) throw new Error(`导入账期格式无效：${targetMonth}`);
  if (!Array.isArray(files) || files.length === 0) throw new Error('请选择至少一个原表文件');
  const isWorkbookPlan = archiveHandoffFiles?.version === 2;
  for (const file of files) {
    if (!file || (!isWorkbookPlan && !Object.values(SOURCE_TYPES).includes(file.sourceType))) {
      throw new Error('存在未识别的原表文件');
    }
  }
  throwIfCancelled(shouldCancel);
  // 工作簿计划路径的输入是主进程刚用 resolveVerifiedArtifact 校验过 SHA-256 的存档副本，
  // 这里只核对路径与字节数；各导入器在解析后、首条业务写入前仍会整文件复核 SHA-256。
  const frozenHandoff = isWorkbookPlan ? freezeHandoffV2(archiveHandoffFiles, normalizedBatchId) : null;
  const hashedFiles = isWorkbookPlan
    ? statVerifiedArchiveFiles(files, frozenHandoff)
    : await hashSourceFiles(files);
  let exactFiles;
  if (isWorkbookPlan) {
    const handoff = frozenHandoff;
    const expectedFiles = buildMemberFiles(files);
    if (handoff.files.length !== files.length) throw handoffError('物理文件数变化');
    exactFiles = hashedFiles.map((actual, index) => {
      const expected = handoff.files[index];
      if (actual.filePath !== expected.filePath || actual.sha256 !== expected.sha256 || actual.sizeBytes !== expected.sizeBytes
          || expected.physicalFileId !== expectedFiles[index].physicalFileId
          || membersDigest(expected.members) !== membersDigest(expectedFiles[index].members)) throw handoffError('输入文件或成员发生变化');
      return { ...actual, fileName: expected.fileName, archiveArtifactId: expected.archiveArtifactId,
        members: expected.members };
    });
  } else {
    const descriptors = assertImportArchiveHandoffMatches(hashedFiles, archiveHandoffFiles, normalizedBatchId);
    exactFiles = hashedFiles.map((file, index) => ({ ...file, archiveArtifactId: descriptors[index].archiveArtifactId }));
  }
  let grouped = new Map();
  for (const file of exactFiles) {
    const members = isWorkbookPlan ? [...file.members].sort((a, b) => a.sheets[0].sheetIndex - b.sheets[0].sheetIndex)
      : [{ sourceType: file.sourceType }];
    for (const member of members) {
      if (!grouped.has(member.sourceType)) grouped.set(member.sourceType, []);
      grouped.get(member.sourceType).push({ ...file, sourceType: member.sourceType,
        ...(isWorkbookPlan ? { sheets: member.sheets, sourceOrdinal: member.sourceOrdinal } : {}) });
    }
  }
  grouped = orderSourceGroups(grouped);
  assertNoDisputeDeclaration(db, {
    targetMonth: normalizedMonth, noDisputeDeclared, hasDisputeFiles: grouped.has(SOURCE_TYPES.DISPUTE)
  });

  const records = [];
  const recordIds = new Map();
  const rowsReadByType = new Map();
  const reportProgress = (progress) => {
    if (progress.phase === 'reading') rowsReadByType.set(progress.sourceType,
      Math.max(rowsReadByType.get(progress.sourceType) || 0, Number(progress.rows) || 0));
    onProgress?.(progress);
  };
  let outerError = null;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      repository.createImportBatch(db, { id: normalizedBatchId, targetMonth: normalizedMonth, fileCount: exactFiles.length });
      const archive = isWorkbookPlan ? createArchiveRepository(db) : null;
    for (const [sourceType, sourceFiles] of grouped) {
      const recordId = repository.createImportRecord(db, {
        batchId: normalizedBatchId,
        targetMonth: normalizedMonth,
        sourceType,
        sourceFiles: sourceFiles.map((file) => file.fileName || path.basename(file.filePath))
      });
      recordIds.set(sourceType, recordId);
      grouped.set(sourceType, sourceFiles.map((file, index) => ({
        ...file,
        sourceOrdinal: index + 1,
        importSourceId: repository.createImportSource(db, recordId, {
          sourceOrdinal: index + 1,
          fileName: file.fileName,
          sha256: file.sha256,
          sizeBytes: file.sizeBytes,
          archiveArtifactId: file.archiveArtifactId
        })
      })));
      if (archive) {
        for (const file of grouped.get(sourceType)) {
          const artifact = archive.getArtifact(file.archiveArtifactId);
          if (!artifact || artifact.status !== 'ready') throw handoffError('输入原件尚未 ready');
          assertArtifactMember(artifact, { id: file.importSourceId, source_type: sourceType, batch_id: normalizedBatchId,
            source_ordinal: file.sourceOrdinal, source_sha256: file.sha256, source_size_bytes: file.sizeBytes,
            source_file_name: file.fileName }, archive.getBatch(artifact.batchId));
          archive.addArtifactHold(file.archiveArtifactId, { ownerModule: 'vcc-financial-op', ownerType: 'vcc-import-source',
            ownerId: String(file.importSourceId), reason: `VCC 导入来源 ${file.importSourceId} 在业务写入前保护原件` });
        }
      }
    }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* keep primary */ }
      recordIds.clear();
      throw error;
    }
    // 百万行的临时数据放在文件里，不占用 worker 内存；明细导入在此基础上建自己的中转区。
    db.exec('PRAGMA temp_store = FILE');
    for (const [sourceType, sourceFiles] of grouped) {
      throwIfCancelled(shouldCancel);
      if (sourceType === SOURCE_TYPES.DISPUTE) {
        const recordId = recordIds.get(sourceType);
        await importDisputeGroup({
          db, targetMonth: normalizedMonth, files: sourceFiles, recordId, onProgress: reportProgress, shouldCancel,
          readerBudgets, checkMemory, metrics
        });
        records.push(storedRecordResult(repository.getImportRecord(db, recordId), db));
        continue;
      }
      if (sourceType === SOURCE_TYPES.CHANNEL) {
        const recordId = recordIds.get(sourceType);
        const message = channelGateMessage(db, {
          targetMonth: normalizedMonth,
          disputeRecord: records.find((record) => record.sourceType === SOURCE_TYPES.DISPUTE),
          noDisputeDeclared
        });
        if (message) {
          failRecordBeforeReading(db, recordId, message);
          // 供完成提示区分：没有读表就被拦下，还是读过表后因自身原因失败
          records.push({ ...storedRecordResult(repository.getImportRecord(db, recordId), db), heldByDispute: true });
          continue;
        }
      }
      if (DETAIL_SOURCE_TYPES.has(sourceType)) {
        const record = await importDetailGroup({
          db,
          batchId: normalizedBatchId,
          targetMonth: normalizedMonth,
          sourceType,
          files: sourceFiles,
          recordId: recordIds.get(sourceType),
          onProgress: reportProgress,
          shouldCancel,
          channelPreprocessing: sourceType === SOURCE_TYPES.CHANNEL ? { noDisputeDeclared, provenance } : null,
          readerBudgets,
          checkMemory,
          metrics
        });
        records.push(detailRecordResult(record, db));
      } else if (sourceType === SOURCE_TYPES.SYSTEM_OP) {
        const systemRecord = detailRecordResult(systemRecordResult(await importSystemOpWorkbookGroup({
          db,
          batchId: normalizedBatchId,
          targetMonth: normalizedMonth,
          files: sourceFiles,
          recordId: recordIds.get(sourceType),
          onProgress: reportProgress,
          shouldCancel,
          readerBudgets,
          checkMemory,
          metrics
        })), db);
        // 文件里没有、按 0 计入的币种，供导入完成提示列出（v3.2.32）。
        records.push({ ...systemRecord, zeroFills: repository.listSystemZeroFills(db, systemRecord.recordId) });
      } else {
        throw new Error(`不支持的 VCC 财务OP原表类型：${sourceType}`);
      }
    }
  } catch (error) {
    outerError = error;
  }

  const failures = records.filter((record) => record.status.startsWith('failed'));
  if (outerError) {
    try {
      repository.failImportBatch(db, normalizedBatchId, {
        errorCode: outerError.code || 'runtime-import-error',
        message: outerError.message || '导入运行异常，导入事务未完成',
        ...sourceIdentityFromError(outerError)
      });
    } catch (finalizeError) {
      outerError.message = `${outerError.message}；失败记录即时收口失败：${finalizeError.message}`;
    }
    const finalizedRecords = [...recordIds.values()]
      .map((recordId) => repository.getImportRecord(db, recordId))
      .filter(Boolean)
      .map((record) => storedRecordResult(record, db));
    outerError.partialResult = Object.freeze({
      batchId: normalizedBatchId,
      targetMonth: normalizedMonth,
      status: 'error',
      partialCommitted: finalizedRecords.some((record) => (
        ['success', 'success_with_skips', 'all_skipped'].includes(record.status)
      )),
      records: Object.freeze(finalizedRecords)
    });
    throw outerError;
  }
  const status = failures.length > 0 ? 'completed_with_errors' : 'success';
  const physicalFileCount = exactFiles.length;
  const businessSheetCount = exactFiles.reduce((count, file) => count + (file.sheets?.length || 1), 0);
  const readRowCount = records.reduce((count, record) => count + (record.sourceType === SOURCE_TYPES.SYSTEM_OP
    ? rowsReadByType.get(record.sourceType) || 0 : Number(record.rawCount) || 0), 0);
  onProgress?.({ phase: 'summarizing', physicalFileCount, businessSheetCount, rows: readRowCount });
  repository.finishImportBatch(db, normalizedBatchId, status);
  return { batchId: normalizedBatchId, targetMonth: normalizedMonth, status, records,
    physicalFileCount, businessSheetCount, ...(isWorkbookPlan ? { readRowCount } : {}) };
}

module.exports = {
  assertImportArchiveHandoffMatches,
  freezeImportArchiveHandoffFiles,
  normalizeImportBatchId,
  inspectFiles,
  importFiles,
  storedRecordResult
};
