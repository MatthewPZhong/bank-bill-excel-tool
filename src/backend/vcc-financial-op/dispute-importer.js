'use strict';

const { SOURCE_TYPES, SOURCE_LABELS } = require('./definitions');
const { normalizeYearMonth } = require('./row-mapper');
const { createOpeningToken, saveRawCount, stopsWholeImport, throwIfCancelled } = require('./detail-importer');
const { mapDisputeRow } = require('./dispute-rows');
const { streamDetailRows, openWorkbookSheets } = require('./workbook-reader');
const { sheetReaderOptions } = require('./reader-budgets');
const { measureStage, measureStageSync } = require('./import-metrics');
const { attachSourceIdentity, assertSourceFileMatchesSync, sourceIdentityFromError } = require('./source-lineage');
const repository = require('../vcc-financial-op-db/repository');
const {
  monthHasChannelRows,
  monthIsArchived,
  saveImportRecordPreprocess
} = require('../vcc-financial-op-db/dispute-repository');

const LABEL = SOURCE_LABELS[SOURCE_TYPES.DISPUTE];
const MAX_MESSAGE_ROWS = 20;

// 读到的行依次放进 rows：中途失败时，调用方仍知道已经读取了多少行。
async function readDisputeRows({
  rows, files, targetMonth, recordId, onProgress, shouldCancel, readerBudgets, checkMemory, metrics
}) {
  const openingToken = createOpeningToken({ shouldCancel, checkMemory });
  for (const file of files) {
    throwIfCancelled(shouldCancel);
    let workbook;
    try {
      workbook = await measureStage(metrics, 'open', () => (
        openWorkbookSheets(file.filePath, { ...sheetReaderOptions(readerBudgets), cancelToken: openingToken })
      ));
      metrics?.add('files', 1);
      metrics?.add('sourceBytes', file.sizeBytes);
      for (const sheet of file.sheets || [file]) {
        const result = await measureStage(metrics, 'read', () => streamDetailRows(file.filePath, SOURCE_TYPES.DISPUTE, {
          workbook,
          sheetName: sheet.sheetName,
          sheetIndex: sheet.sheetIndex,
          headerRow: sheet.headerRow,
          sourceHeaders: sheet.sourceHeaders,
          onDataRow: ({ rowR, values, sourceFile, sheetName, keyCellType, cellTypeOf }) => {
            throwIfCancelled(shouldCancel);
            if (checkMemory) checkMemory();
            rows.push({
              ...mapDisputeRow({
                values, keyCellType, cellTypeOf, sheetName, sourceRow: rowR, sourceFile: file.fileName || sourceFile
              }),
              importSourceId: Number(file.importSourceId),
              targetMonth
            });
          },
          onProgress: (progress) => {
            if (typeof onProgress !== 'function') return;
            onProgress({
              phase: 'reading', recordId, sourceType: SOURCE_TYPES.DISPUTE,
              sourceFile: file.fileName || progress.sourceFile, sheetName: progress.sheetName, rows: rows.length
            });
          }
        }));
        metrics?.add('sheets', 1);
        metrics?.add('rows', result.rowCount);
        if (result.rowCount === 0) {
          throw Object.assign(new Error(`${result.sourceFile} / ${sheet.sheetName || result.sheetName}：${LABEL}没有数据行`), {
            code: 'empty-source-shard'
          });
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
    // 首次登记的 SHA-256 与实际解析必须是同一份内容。
    await measureStage(metrics, 'hash', () => assertSourceFileMatchesSync(file));
  }
  throwIfCancelled(shouldCancel);
  // 最后一次检查内存：之后写正式表，不再因内存中止。
  if (checkMemory) checkMemory();
}

// 逐行定处置：不合规 → 异常；同键同内容 → 跳过；同键不同内容（库内或同批）→ 冲突，保留旧行。
function classifyDisputeRows(db, rows) {
  const findExisting = db.prepare(`
    SELECT target_month, content_hash FROM vcc_fin_op_dispute_rows WHERE main_recon_id = ?
  `);
  const firstInBatch = new Map();
  const mixedKeys = new Set();
  for (const row of rows) {
    if (row.problems.length > 0) continue;
    const first = firstInBatch.get(row.mainReconId);
    if (!first) firstInBatch.set(row.mainReconId, row);
    else if (first.contentHash !== row.contentHash) mixedKeys.add(row.mainReconId);
  }
  const accepted = [];
  const anomalies = [];
  const crossMonthIds = {};
  let skippedCount = 0;
  const addAnomaly = (row, category, field, description, existingContentHash = null) => anomalies.push({
    category,
    importSourceId: row.importSourceId,
    idempotencyKey: row.mainReconId,
    sourceFile: row.sourceFile,
    sheetName: row.sheetName,
    sourceRow: row.sourceRow,
    abnormalFields: field,
    description,
    incomingContentHash: row.contentHash,
    existingContentHash
  });
  for (const row of rows) {
    if (row.problems.length > 0) {
      addAnomaly(row, row.category, row.problems.map((problem) => problem.field),
        row.problems.map((problem) => problem.message).join('；'));
      continue;
    }
    const existing = findExisting.get(row.mainReconId);
    if (existing && existing.content_hash !== row.contentHash) {
      addAnomaly(row, 'idempotent_conflict', ['主对账ID'],
        `主对账ID 已随 ${existing.target_month} 账期导入，主体、日期、币种或金额不一致，保留旧行`, existing.content_hash);
    } else if (mixedKeys.has(row.mainReconId)) {
      addAnomaly(row, 'idempotent_conflict', ['主对账ID'], '同一导入批次内主对账ID相同，但主体、日期、币种或金额不一致');
    } else if (existing) {
      skippedCount += 1;
      if (existing.target_month !== row.targetMonth) {
        (crossMonthIds[existing.target_month] ||= []).push(row.mainReconId);
      }
    } else if (firstInBatch.get(row.mainReconId) === row) {
      accepted.push(row);
    } else {
      skippedCount += 1;
    }
  }
  const count = (category) => anomalies.filter((anomaly) => anomaly.category === category).length;
  return {
    accepted,
    anomalies,
    crossMonthIds,
    skippedCount,
    invalidKeyCount: count('invalid_key'),
    formatErrorCount: count('format_error'),
    conflictCount: count('idempotent_conflict')
  };
}

function rejectMessage(classified) {
  const rows = classified.anomalies.slice(0, MAX_MESSAGE_ROWS)
    .map((anomaly) => `${anomaly.sourceFile} / ${anomaly.sheetName} 第 ${anomaly.sourceRow} 行：${anomaly.description}`);
  const rest = classified.anomalies.length - rows.length;
  return `${LABEL}有 ${classified.anomalies.length} 行异常，整组未导入：${rows.join('；')}${rest > 0 ? `；另有 ${rest} 行` : ''}`;
}

function writeDisputeRows(db, { recordId, targetMonth, rows }) {
  const classified = classifyDisputeRows(db, rows);
  const base = {
    rawCount: rows.length,
    skippedCount: classified.skippedCount,
    invalidKeyCount: classified.invalidKeyCount,
    conflictCount: classified.conflictCount,
    formatErrorCount: classified.formatErrorCount
  };
  const fail = (status, errorMessage) => repository.finishImportRecord(db, recordId, {
    ...base, status, rolledBackCount: classified.accepted.length, errorMessage
  });
  if (classified.anomalies.length > 0) {
    repository.addImportAnomalies(db, recordId, classified.anomalies);
    fail(classified.conflictCount > 0 ? 'failed_conflict' : 'failed_validation', rejectMessage(classified));
    return;
  }
  // 已有通道明细时再补拒付，会让已入库的通道行主体与新拒付不一致；全部重复的重导不受影响。
  const archived = monthIsArchived(db, targetMonth);
  if (classified.accepted.length > 0 && (archived || monthHasChannelRows(db, targetMonth))) {
    const message = archived
      ? `${targetMonth} 已归档，不能再新增${LABEL}；需要补录时请先解归档，再删除该月通道明细，与${LABEL}一起重新导入`
      : `${targetMonth} 已有通道明细，不能再新增${LABEL}；请先删除该月通道明细，再与${LABEL}一起重新导入`;
    repository.addFileFailureAnomaly(db, recordId, { message });
    fail('failed_validation', message);
    return;
  }
  const insert = db.prepare(`
    INSERT INTO vcc_fin_op_dispute_rows (
      main_recon_id, content_hash, hash_version, target_month, subject, bill_date,
      settlement_currency, settlement_amount, received_amount,
      import_record_id, import_source_id, sheet_name, source_row
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of classified.accepted) {
    insert.run(row.mainReconId, row.contentHash, row.hashVersion, targetMonth, row.subject, row.billDate,
      row.settlementCurrency, row.settlementAmount, row.receivedAmount,
      recordId, row.importSourceId, row.sheetName, row.sourceRow);
  }
  saveImportRecordPreprocess(db, recordId, { version: 1, crossMonthIds: classified.crossMonthIds });
  repository.finishImportRecord(db, recordId, {
    ...base,
    insertedCount: classified.accepted.length,
    status: classified.accepted.length === 0 ? 'all_skipped'
      : (classified.skippedCount > 0 ? 'success_with_skips' : 'success')
  });
}

// 整组成功或整组不入库：月约 2 万行，读入内存后在单个事务里一次写入。
async function importDisputeGroup({
  db, targetMonth, files, recordId, onProgress, shouldCancel,
  readerBudgets = undefined, checkMemory = null, metrics = null
}) {
  const normalizedMonth = normalizeYearMonth(targetMonth);
  if (!normalizedMonth) throw new Error(`导入账期格式无效：${targetMonth}`);
  if (!Array.isArray(files) || files.length === 0) throw new Error('逻辑原表至少需要一个文件');
  const rows = [];
  let failure = null;
  try {
    await readDisputeRows({
      rows, files, targetMonth: normalizedMonth, recordId, onProgress, shouldCancel, readerBudgets, checkMemory, metrics
    });
  } catch (error) { failure = error; }
  if (!failure) {
    // 先记下读取行数：随后写入失败时整个事务回滚，由失败收口按它计为回滚。
    saveRawCount(db, recordId, rows.length);
    if (typeof onProgress === 'function') onProgress({ phase: 'committing', recordId, sourceType: SOURCE_TYPES.DISPUTE, rows: rows.length });
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (failure) {
      repository.addFileFailureAnomaly(db, recordId, { ...sourceIdentityFromError(failure), message: failure.message });
      // 没有读完就不逐行判定：已读取的行全部计为回滚。
      repository.finishImportRecord(db, recordId, {
        status: 'failed_validation', rawCount: rows.length, rolledBackCount: rows.length, errorMessage: failure.message
      });
    } else {
      measureStageSync(metrics, 'write', () => writeDisputeRows(db, { recordId, targetMonth: normalizedMonth, rows }));
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* 保留主错误 */ }
    throw error;
  }
  // 取消与内存不足停止整次导入，其余读取错误只把拒付明细记为失败（通道明细随后由门禁拦下）。
  if (stopsWholeImport(failure)) throw failure;
}

module.exports = { classifyDisputeRows, importDisputeGroup };
