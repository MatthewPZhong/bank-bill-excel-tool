const path = require('node:path');

function cloneRowsWithMetadata(rows = []) {
  const clonedRows = Array.isArray(rows)
    ? rows.map((row) => (Array.isArray(row) ? row.slice() : row))
    : [];

  if (Array.isArray(rows.rowMetas)) {
    clonedRows.rowMetas = rows.rowMetas.map((meta) => (meta ? { ...meta } : meta));
  }

  if (Array.isArray(rows.issues)) {
    clonedRows.issues = rows.issues.map((issue) => ({ ...issue }));
  }

  if (Array.isArray(rows.skippedRows)) {
    clonedRows.skippedRows = rows.skippedRows.map((row) => ({ ...row }));
  }

  if (Array.isArray(rows.simultaneousRows)) {
    clonedRows.simultaneousRows = rows.simultaneousRows.map((row) => ({ ...row }));
  }

  if (Array.isArray(rows.headerBreaks)) {
    clonedRows.headerBreaks = rows.headerBreaks.slice();
  }

  // v3.2.22：原表数据行数（file-service buildMappedRows，不可枚举）
  if (Number.isInteger(rows.sourceDataRowCount)) {
    Object.defineProperty(clonedRows, 'sourceDataRowCount', {
      value: rows.sourceDataRowCount, enumerable: false, writable: true, configurable: true
    });
  }

  if (rows.amountSplitMatchStats && typeof rows.amountSplitMatchStats === 'object') {
    clonedRows.amountSplitMatchStats = { ...rows.amountSplitMatchStats };
  }

  // v1.4.9 PR #16 review P1 Fix C: 平行克隆 billSplitMatchStats
  if (rows.billSplitMatchStats && typeof rows.billSplitMatchStats === 'object') {
    clonedRows.billSplitMatchStats = { ...rows.billSplitMatchStats };
  }

  // v3.2.19：原始账单预处理统计（过滤后没有账单行时提示）
  if (rows.preprocessRowFilterStats && typeof rows.preprocessRowFilterStats === 'object') {
    clonedRows.preprocessRowFilterStats = { ...rows.preprocessRowFilterStats };
  }

  // v3.2.21：原始账单预处理「跨 Sheet 回填」统计与补丁（导出明细时写出回填后的原始账单）
  if (rows.crossSheetBackfillStats && typeof rows.crossSheetBackfillStats === 'object') {
    clonedRows.crossSheetBackfillStats = { ...rows.crossSheetBackfillStats };
  }
  if (Array.isArray(rows.crossSheetBackfillPatches)) {
    clonedRows.crossSheetBackfillPatches = rows.crossSheetBackfillPatches.map((patch) => ({
      ...patch,
      cells: Array.isArray(patch && patch.cells) ? patch.cells.map((cell) => ({ ...cell })) : []
    }));
  }
  if (rows.crossSheetBackfillSource && typeof rows.crossSheetBackfillSource === 'object') {
    clonedRows.crossSheetBackfillSource = { ...rows.crossSheetBackfillSource };
  }

  // v3.2.19：重复账单过滤删除的源行号（确认去重后）
  if (rows.duplicateRowFilterStats && typeof rows.duplicateRowFilterStats === 'object') {
    clonedRows.duplicateRowFilterStats = {
      ...rows.duplicateRowFilterStats,
      droppedRowNumbers: Array.isArray(rows.duplicateRowFilterStats.droppedRowNumbers)
        ? rows.duplicateRowFilterStats.droppedRowNumbers.slice()
        : []
    };
  }

  // v3.2.26：「单一日期文件过滤原始账单」的开启标记与去掉的明细
  if (rows.singleDateFilter && typeof rows.singleDateFilter === 'object') {
    clonedRows.singleDateFilter = {
      ...rows.singleDateFilter,
      droppedRows: (Array.isArray(rows.singleDateFilter.droppedRows) ? rows.singleDateFilter.droppedRows : [])
        .map((row) => ({ ...row }))
    };
  }

  // v3.2.35：「存在Pending账单」的映射信息，处理后为处理结果（只读，共用同一对象）
  if (rows.pendingBill && typeof rows.pendingBill === 'object') {
    clonedRows.pendingBill = rows.pendingBill;
  }

  if (Array.isArray(rows.singleDateDroppedDays)) {
    clonedRows.singleDateDroppedDays = rows.singleDateDroppedDays.map((day) => ({ ...day }));
    if (rows.singleDateBankName !== undefined) clonedRows.singleDateBankName = rows.singleDateBankName;
  }

  if (Array.isArray(rows.singleDateKeptDays)) {
    clonedRows.singleDateKeptDays = rows.singleDateKeptDays.map((day) => ({ ...day }));
  }

  if (Array.isArray(rows.sourceRows)) {
    clonedRows.sourceRows = cloneRowsWithMetadata(rows.sourceRows);
  }

  return clonedRows;
}

function normalizeInputFilePaths(inputFilePathOrPaths, { dedupe = true } = {}) {
  const normalizedPaths = (Array.isArray(inputFilePathOrPaths) ? inputFilePathOrPaths : [inputFilePathOrPaths])
    .map((filePath) => String(filePath || '').trim())
    .filter((filePath) => filePath !== '')
    .map((filePath) => path.resolve(filePath));

  return dedupe ? Array.from(new Set(normalizedPaths)) : normalizedPaths;
}

function getStatementSessionKey({ templateId }) {
  return String(templateId || '');
}

function createStatementImportSession({ templateId, templateName }) {
  return {
    key: getStatementSessionKey({ templateId }),
    templateId,
    templateName,
    importCount: 0,
    currentBatchId: '',
    fileEntries: [],
    batches: []
  };
}

function getOrCreateStatementImportSession({ statementImportSessions, templateId, templateName }) {
  const sessionKey = getStatementSessionKey({ templateId });

  if (!statementImportSessions.has(sessionKey)) {
    statementImportSessions.set(
      sessionKey,
      createStatementImportSession({ templateId, templateName })
    );
  }

  return statementImportSessions.get(sessionKey);
}

function clearStatementExportCache(lastGeneratedExports, sessionKey = '') {
  if (!sessionKey || lastGeneratedExports.statementSessionKey !== sessionKey) {
    return;
  }

  lastGeneratedExports.allDetail = null;
  lastGeneratedExports.allBalance = null;
}

function pruneStatementImportSession(session) {
  session.batches = session.batches
    .map((batch) => ({
      ...batch,
      entryIds: batch.entryIds.filter((entryId) => session.fileEntries.some((entry) => entry.id === entryId))
    }))
    .filter((batch) => batch.entryIds.length > 0);

  if (!session.batches.some((batch) => batch.id === session.currentBatchId)) {
    session.currentBatchId = session.batches[session.batches.length - 1]?.id || '';
  }
}

function removeStatementSessionEntriesByFilePath(session, targetFilePath) {
  const normalizedPath = path.resolve(targetFilePath);
  const removedEntryIds = session.fileEntries
    .filter((entry) => entry.filePath === normalizedPath)
    .map((entry) => entry.id);

  if (!removedEntryIds.length) {
    return;
  }

  session.fileEntries = session.fileEntries.filter((entry) => entry.filePath !== normalizedPath);
  session.batches = session.batches.map((batch) => ({
    ...batch,
    entryIds: batch.entryIds.filter((entryId) => !removedEntryIds.includes(entryId))
  }));
  pruneStatementImportSession(session);
}

function buildStatementFileEntry({ buildEntryId, detailRows, filePath, matchedTemplateId = null }) {
  return {
    id: buildEntryId(),
    filePath: path.resolve(filePath),
    detailRows: cloneRowsWithMetadata(detailRows),
    matchedTemplateId: matchedTemplateId || null
  };
}

function getStatementSessionEntries(session, scope = 'all') {
  if (!session) {
    return [];
  }

  if (scope === 'current') {
    const currentBatch = session.batches.find((batch) => batch.id === session.currentBatchId);

    if (!currentBatch) {
      return [];
    }

    return currentBatch.entryIds
      .map((entryId) => session.fileEntries.find((entry) => entry.id === entryId))
      .filter(Boolean);
  }

  return session.fileEntries.slice();
}

function mergeMappedDetailRows(mappedRowsList = []) {
  const nonEmptyRows = mappedRowsList.filter((rows) => Array.isArray(rows) && rows.length > 0);

  if (!nonEmptyRows.length) {
    return [];
  }

  const mergedRows = [Array.isArray(nonEmptyRows[0][0]) ? nonEmptyRows[0][0].slice() : []];
  const mergedRowMetas = [];
  const mergedIssues = [];
  // v3.2.35「存在Pending账单」：分几次导入重做同一天时，记录里的原账单 / 反向明细会各带一次；合并时同一笔只计最后一次导入的
  const pendingBillKeyOf = (meta) => (meta && meta.pendingBillRecordKey
    ? JSON.stringify([meta.pendingBillRecordKey, meta.pendingBillRecord === 'reversal']) : '');
  const lastEntryByPendingBill = new Map();
  nonEmptyRows.forEach((rows, entryIndex) => (Array.isArray(rows.rowMetas) ? rows.rowMetas : []).forEach((meta) => {
    if (pendingBillKeyOf(meta)) lastEntryByPendingBill.set(pendingBillKeyOf(meta), entryIndex);
  }));

  nonEmptyRows.forEach((rows, entryIndex) => {
    const metas = Array.isArray(rows.rowMetas) ? rows.rowMetas : [];
    const isRepeated = (meta) => lastEntryByPendingBill.size > 0 && Boolean(pendingBillKeyOf(meta))
      && lastEntryByPendingBill.get(pendingBillKeyOf(meta)) !== entryIndex;
    rows.slice(1).forEach((row, index) => {
      if (isRepeated(metas[index])) return;
      mergedRows.push(Array.isArray(row) ? row.slice() : row);
    });
    metas.forEach((meta) => {
      if (!isRepeated(meta)) mergedRowMetas.push(meta ? { ...meta } : meta);
    });

    if (Array.isArray(rows.issues)) {
      rows.issues.forEach((issue) => {
        mergedIssues.push({ ...issue });
      });
    }
  });

  mergedRows.rowMetas = mergedRowMetas;
  mergedRows.issues = mergedIssues;
  return mergedRows;
}

function resolveSinglePreparedFieldValue(detailRows, fieldName, { buildFieldIndexMap, normalizeCell }) {
  if (!Array.isArray(detailRows) || detailRows.length <= 1) {
    return '';
  }

  const fieldIndexMap = buildFieldIndexMap(detailRows[0] || []);
  const fieldIndex = fieldIndexMap.get(normalizeCell(fieldName));

  if (fieldIndex === undefined) {
    return '';
  }

  const uniqueValues = Array.from(
    new Set(
      detailRows
        .slice(1)
        .map((row) => normalizeCell(Array.isArray(row) ? row[fieldIndex] : ''))
        .filter((value) => value !== '')
    )
  );

  return uniqueValues.length === 1 ? uniqueValues[0] : '';
}

function appendStatementSessionImport({
  buildBatchId,
  lastGeneratedExports,
  session,
  fileEntries = []
}) {
  const batchId = buildBatchId();
  const normalizedEntries = fileEntries.map((entry) => ({
    ...entry,
    detailRows: cloneRowsWithMetadata(entry.detailRows)
  }));

  session.importCount += 1;
  session.currentBatchId = batchId;
  session.fileEntries.push(...normalizedEntries);
  session.batches.push({
    id: batchId,
    entryIds: normalizedEntries.map((entry) => entry.id),
    importedAt: new Date().toISOString()
  });
  clearStatementExportCache(lastGeneratedExports, session.key);
  return batchId;
}

module.exports = {
  appendStatementSessionImport,
  buildStatementFileEntry,
  clearStatementExportCache,
  cloneRowsWithMetadata,
  createStatementImportSession,
  getOrCreateStatementImportSession,
  getStatementSessionEntries,
  getStatementSessionKey,
  mergeMappedDetailRows,
  normalizeInputFilePaths,
  pruneStatementImportSession,
  removeStatementSessionEntriesByFilePath,
  resolveSinglePreparedFieldValue
};
