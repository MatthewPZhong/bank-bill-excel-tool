const path = require('node:path');
const { cloneDetailRowsWith } = require('../backend/file-service/duplicate-source-rows');
const { PENDING_BILL_LABEL } = require('../backend/file-service/pending-bill');
const { objectToRow, rowToObject } = require('../backend/file-service/pending-bill-plan');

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

  // v3.2.38：合并明细里要等选定大账号才能核对币种的合并组（file-service/merge-currency.js；只读，共用同一对象）
  if (Array.isArray(rows.mergeCurrencyChecks)) {
    clonedRows.mergeCurrencyChecks = rows.mergeCurrencyChecks;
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

  // v3.2.38：来自哪些文件（只读，共用同一对象，rowMetas[].sourceFile 指向其中一个），以及处理时去掉的行
  if (Array.isArray(rows.sourceFiles)) clonedRows.sourceFiles = rows.sourceFiles.slice();
  if (Array.isArray(rows.droppedSourceRows)) clonedRows.droppedSourceRows = rows.droppedSourceRows.slice();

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

  session.fileEntries = settlePendingBillRowsBeforeRemoval(session.fileEntries, normalizedPath).filter((entry) => entry.filePath !== normalizedPath);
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

  // 之后的导入重做过的「存在Pending账单」行先在整个会话里去掉，再由调用方按模板、渠道、地区分组：重做它的条目可能分到别的组
  //   （如子模板移出了渠道、已删除），分组之后就看不到了
  return dropSupersededPendingBillRows(session.fileEntries.slice());
}

// v3.2.35「存在Pending账单」：分几次导入重做同一天时，同一笔（原账单、反向明细按账户与币种分开）以最后一次重做它的导入为准，
//   那次没有输出（已取消、已作废）的也不再取之前的。decided、pendingBillToken 见 pending-bill-plan.js。
function lastPendingBillBatches(mappedRowsList) {
  const lastBatchByToken = new Map();
  mappedRowsList.forEach((rows) => {
    const pendingBill = rows && rows.pendingBill;
    ((pendingBill && pendingBill.decided) || []).forEach((token) => lastBatchByToken.set(token, pendingBill.batch));
  });
  return lastBatchByToken;
}

// 去掉已被之后的导入取代的行；没有要去掉的原样返回，原数组不改。
//   作废的（之后那次的文件里没有这一笔）去掉后没有计入，另记进 droppedSourceRows（见 duplicate-source-rows.js dropSourceRows），核对当天
//   余额的来源时不算包含：那次导入不一定是当天的全部账单，用户也可能没有确认覆盖。按记录补进来的行不来自文件，不记
function dropSupersededRows(mappedRowsList) {
  const lastBatchByToken = lastPendingBillBatches(mappedRowsList);
  if (!lastBatchByToken.size) return mappedRowsList;
  const voided = new Set(mappedRowsList.flatMap((rows) => {
    const pendingBill = rows && rows.pendingBill;
    return ((pendingBill && pendingBill.voided) || []).filter((token) => lastBatchByToken.get(token) === pendingBill.batch);
  }));
  const isSuperseded = (rows, meta) => Boolean(meta && meta.pendingBillToken) && (meta.pendingBillWithdrawn === true
    || (lastBatchByToken.has(meta.pendingBillToken) && lastBatchByToken.get(meta.pendingBillToken) !== (rows.pendingBill && rows.pendingBill.batch)));
  return mappedRowsList.map((rows) => {
    const metas = rows && Array.isArray(rows.rowMetas) ? rows.rowMetas : [];
    if (!metas.some((meta) => isSuperseded(rows, meta))) return rows;
    const kept = cloneDetailRowsWith(rows, rows.filter((_row, index) => index === 0 || !isSuperseded(rows, metas[index - 1])));
    kept.rowMetas = metas.filter((meta) => !isSuperseded(rows, meta));
    // 有行已被之后的导入取代：生成分组时据此略过没有交易的组
    kept.pendingBillReplaced = true;
    if (rows.sourceFiles) {
      kept.droppedSourceRows = (rows.droppedSourceRows || []).concat(metas.flatMap((meta, index) => (
        isSuperseded(rows, meta) && (meta.pendingBillVoided || voided.has(meta.pendingBillToken)) && !meta.pendingBillRecord
          ? [{ row: rows[index + 1], sourceRowNumber: Number(meta.sourceRowNumber), sourceFile: meta.sourceFile, uncounted: PENDING_BILL_LABEL }]
          : []
      )));
    }
    return kept;
  });
}

// 同一模板 / 渠道的全部条目里去掉已被取代的行，条目本身不改。按地区拆开之前须先去掉：取代它的那次导入在这个地区可能没有
//   勾选本功能的条目，拆开后就看不到了
function dropSupersededPendingBillRows(entries) {
  const kept = dropSupersededRows(entries.map((entry) => entry && entry.detailRows));
  return entries.map((entry, index) => (entry && entry.detailRows !== kept[index] ? { ...entry, detailRows: kept[index] } : entry));
}

// 覆盖旧记录、移除 filePath 的条目之前：那次导入是最后一次重做某一笔的，移除后【导出全部】会退回更早导入里的旧内容，与已写入的
//   余额、记录对不上。原条目不改，返回新的条目：
//   - 判定为不计入的（withdrawn：已取消、已作废），更早导入里的标为 pendingBillWithdrawn，不再取用，其中作废的另标 pendingBillVoided。
//     不删：之后重做又计入时还要换到这里；
//   - 照常写出的，把最后写出的内容（金额、日期可能更正过）换到更早导入里的同一笔上；更早没有这一笔的随文件去掉
function settlePendingBillRowsBeforeRemoval(entries, filePath) {
  const lastBatchByToken = lastPendingBillBatches(entries.map((entry) => entry.detailRows));
  if (!lastBatchByToken.size) return entries;
  const metasOf = (entry) => (entry.detailRows && entry.detailRows.rowMetas) || [];
  const batchOf = (entry) => entry.detailRows && entry.detailRows.pendingBill && entry.detailRows.pendingBill.batch;
  // 不计入的每一笔 → 是不是作废的
  const withdrawn = new Map();
  const lastRows = new Map();
  entries.filter((entry) => entry.filePath === filePath && batchOf(entry)).forEach((entry) => {
    const isLast = (token) => lastBatchByToken.get(token) === batchOf(entry);
    const voided = new Set(entry.detailRows.pendingBill.voided);
    (entry.detailRows.pendingBill.withdrawn || []).filter(isLast).forEach((token) => withdrawn.set(token, voided.has(token)));
    metasOf(entry).forEach((meta, index) => {
      const token = meta && meta.pendingBillToken;
      if (!token || !isLast(token)) return;
      if (meta.pendingBillWithdrawn) {
        withdrawn.set(token, Boolean(meta.pendingBillVoided));
        return;
      }
      if (!lastRows.has(token)) lastRows.set(token, []);
      lastRows.get(token).push(rowToObject(entry.detailRows[0], entry.detailRows[index + 1]));
    });
  });
  // 换到哪个条目：其余条目里最后一个有这一笔的
  const holders = new Map();
  entries.filter((entry) => entry.filePath !== filePath).forEach((entry) => metasOf(entry).forEach((meta) => {
    if (meta && lastRows.has(meta.pendingBillToken)) holders.set(meta.pendingBillToken, entry);
  }));
  if (!withdrawn.size && !holders.size) return entries;
  const indexOf = new Map(entries.map((entry, index) => [entry, index]));
  const isWithdrawn = (meta) => Boolean(meta) && withdrawn.has(meta.pendingBillToken);
  return entries.map((entry, index) => {
    if (entry.filePath === filePath || !entry.detailRows) return entry;
    const held = metasOf(entry).some((meta) => meta && holders.get(meta.pendingBillToken) === entry);
    // 之后的导入不再写明重做了它（如同一次导入的其他文件，整批共用一份 decided），否则换好的这一行仍会被当成已取代。
    //   更早的保留：再覆盖一次时要靠它们判断哪一行是最后的
    const isReleased = (token) => holders.has(token) && index > indexOf.get(holders.get(token)) && batchOf(holders.get(token)) !== batchOf(entry);
    const pendingBill = entry.detailRows.pendingBill;
    const released = Boolean(pendingBill && (pendingBill.decided || []).some(isReleased));
    const hidden = metasOf(entry).some(isWithdrawn);
    if (!held && !released && !hidden) return entry;
    const detailRows = held ? replacePendingBillRows(entry, holders, lastRows) : cloneDetailRowsWith(entry.detailRows, entry.detailRows.slice());
    if (released) detailRows.pendingBill = { ...pendingBill, decided: pendingBill.decided.filter((token) => !isReleased(token)) };
    if (hidden) {
      detailRows.rowMetas = detailRows.rowMetas.map((meta) => (isWithdrawn(meta)
        ? { ...meta, pendingBillWithdrawn: true, ...(withdrawn.get(meta.pendingBillToken) ? { pendingBillVoided: true } : {}) } : meta));
    }
    return { ...entry, detailRows };
  });
}

// 条目里由 holders 指定换到这里的每一笔，内容换成 lastRows 里的；一笔有几行时行数可能不同，都放在原来第一行的位置
function replacePendingBillRows(entry, holders, lastRows) {
  const source = entry.detailRows;
  const rows = [source[0]];
  const rowMetas = [];
  const replaced = new Set();
  source.slice(1).forEach((row, index) => {
    const meta = source.rowMetas[index];
    const token = meta && meta.pendingBillToken;
    if (!token || holders.get(token) !== entry) {
      rows.push(row);
      rowMetas.push(meta);
      return;
    }
    if (replaced.has(token)) return;
    replaced.add(token);
    const { sourceRowNumber, pendingBillRecord } = meta;
    lastRows.get(token).forEach((item) => {
      rows.push(objectToRow(source[0], item));
      // sourceFile 为 null：内容取自已移除的文件，不是这一行原来的，核对当天余额的来源时按说不清处理（v3.2.38）
      rowMetas.push({
        ...(sourceRowNumber ? { sourceRowNumber } : {}), ...(pendingBillRecord ? { pendingBillRecord } : {}), pendingBillToken: token, sourceFile: null
      });
    });
  });
  const next = cloneDetailRowsWith(source, rows);
  next.rowMetas = rowMetas;
  return next;
}

// v3.2.38：这些条目来自哪些文件（buildMappedRows 的 sourceFiles）
function collectSourceFiles(entries) {
  return Array.from(new Set((Array.isArray(entries) ? entries : []).flatMap((entry) => (
    (entry && entry.detailRows && entry.detailRows.sourceFiles) || []
  ))));
}

// 行（rowMetas 或 droppedSourceRows 的一项）没有记来自哪个文件时，按这组行的 sourceFiles 补上；说不清的为 null
function withSourceFile(item, sourceFiles) {
  return item.sourceFile === undefined ? { ...item, sourceFile: sourceFiles.length === 1 ? sourceFiles[0] : null } : { ...item };
}

// v3.2.38：处理时去掉的明细，各自带上来自哪个文件
function listDroppedSourceRows(rows) {
  const sourceFiles = rows && Array.isArray(rows.sourceFiles) ? rows.sourceFiles : [];
  return ((rows && rows.droppedSourceRows) || []).map((item) => withSourceFile(item, sourceFiles));
}

// v3.2.38：合并后各文件的源行号会重复，逐行记下来自哪个文件（rowMetas[].sourceFile），说不清的为 null；已合并过的行沿用原来记下的
function mergeMappedDetailRows(mappedRowsList = []) {
  const nonEmptyRows = dropSupersededRows(mappedRowsList.filter((rows) => Array.isArray(rows) && rows.length > 0));

  if (!nonEmptyRows.length) {
    return [];
  }

  const mergedRows = [Array.isArray(nonEmptyRows[0][0]) ? nonEmptyRows[0][0].slice() : []];
  const mergedRowMetas = [];
  const mergedIssues = [];
  const sourceFiles = new Set();
  const droppedSourceRows = [];
  const tracksSourceFile = nonEmptyRows.some((rows) => Array.isArray(rows.sourceFiles));

  nonEmptyRows.forEach((rows) => {
    const metas = Array.isArray(rows.rowMetas) ? rows.rowMetas : [];
    const rowsSourceFiles = Array.isArray(rows.sourceFiles) ? rows.sourceFiles : [];
    rowsSourceFiles.forEach((sourceFile) => sourceFiles.add(sourceFile));
    droppedSourceRows.push(...listDroppedSourceRows(rows));
    rows.slice(1).forEach((row) => mergedRows.push(Array.isArray(row) ? row.slice() : row));
    metas.forEach((meta) => {
      if (!meta) mergedRowMetas.push(meta);
      else mergedRowMetas.push(tracksSourceFile ? withSourceFile(meta, rowsSourceFiles) : { ...meta });
    });

    if (Array.isArray(rows.issues)) {
      rows.issues.forEach((issue) => {
        mergedIssues.push({ ...issue });
      });
    }
  });

  mergedRows.rowMetas = mergedRowMetas;
  mergedRows.issues = mergedIssues;
  if (sourceFiles.size) mergedRows.sourceFiles = Array.from(sourceFiles);
  if (droppedSourceRows.length) mergedRows.droppedSourceRows = droppedSourceRows;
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
  collectSourceFiles,
  listDroppedSourceRows,
  createStatementImportSession,
  dropSupersededPendingBillRows,
  getOrCreateStatementImportSession,
  getStatementSessionEntries,
  getStatementSessionKey,
  mergeMappedDetailRows,
  normalizeInputFilePaths,
  pruneStatementImportSession,
  removeStatementSessionEntriesByFilePath,
  resolveSinglePreparedFieldValue
};
