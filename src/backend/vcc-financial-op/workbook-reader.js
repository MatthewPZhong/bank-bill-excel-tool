'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const {
  BigTableImportError,
  openZipWithEntries,
  locateSheets,
  readEntryAsString,
  WORKBOOK_ENTRY_NAME
} = require('../xlsx/zip-reader');
const { scanSheetRows } = require('../big-table-import/row-scanner');
const {
  loadSharedStringsProvider
} = require('../xlsx/shared-strings-provider');
const { parseWorkbookXml } = require('../xlsx/workbook-parts');
const {
  SOURCE_TYPES,
  SYSTEM_OP_HEADERS,
  detectDetailSourceType,
  getSourceDefinition,
  headersEqual,
  isLegacyPendingHeaders,
  isSystemOpHeaders,
  normalizeHeader,
  normalizeHeaderRow
} = require('./definitions');
const { createSourceProjection } = require('./source-structure');
const {
  legacyPendingUpgradeDetails,
  pendingHeaderCandidate,
  pendingHeaderMismatchDetails
} = require('./pending-template-contract');

const SST_MEMORY_BUDGET_BYTES = 64 * 1024 * 1024;
const SST_LRU_MAX_ENTRIES = 8192;
const PREVIEW_COLUMN_COUNT = 64;
const PREVIEW_MEANINGFUL_ROWS = 220;

function openReadStream(zip, entry) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error) reject(error);
      else resolve(stream);
    });
  });
}

const SHARED_STRINGS_ENTRY_NAME = 'xl/sharedStrings.xml';

// 只读 ZIP 目录，数出工作表文件的个数，供预检决定用几个线程；不作为有哪些工作表的依据。
async function countWorksheets(filePath) {
  const { zip, entries } = await openZipWithEntries(path.basename(filePath), filePath);
  try {
    return [...entries.keys()].filter((name) => /^xl\/worksheets\/[^/]+\.xml$/i.test(name)).length;
  } finally {
    zip.close();
  }
}

// options.reusableSharedStrings = { provider, entryPath }：同一文件已由另一个读取器载入的共享字符串。
//   仅当它来自同一个 ZIP 条目时才直接使用（两处载入走同一个解析函数，取值相同），由原读取器负责关闭；否则照常自行载入。
async function openWorkbookSheets(filePath, options = {}) {
  const sourceFile = path.basename(filePath);
  const opened = await openZipWithEntries(sourceFile, filePath, { rejectDuplicateEntries: true });
  let sharedStrings = null;
  let ownsSharedStrings = true;
  const closeSharedStrings = async () => {
    if (sharedStrings && ownsSharedStrings) await sharedStrings.close();
  };
  const sstTempRoot = options.sstTempRoot || path.join(
    os.tmpdir(),
    `vcc-fin-op-sst-${crypto.randomUUID()}`
  );
  try {
    const workbookEntry = opened.entries.get(WORKBOOK_ENTRY_NAME);
    if (!workbookEntry) {
      throw new BigTableImportError(`${sourceFile}：xlsx 缺少 workbook.xml`, []);
    }
    const workbookMetadata = parseWorkbookXml(
      await readEntryAsString(opened.zip, workbookEntry)
    );
    if (workbookMetadata.date1904) {
      throw new BigTableImportError(
        `${sourceFile}：暂不支持 1904 日期系统`,
        ['请将工作簿日期系统改为 1900 后重新导入，避免账期偏移']
      );
    }
    const sheets = await locateSheets(opened.zip, opened.entries);
    const missing = sheets.filter((sheet) => !sheet.entryPath || !opened.entries.has(sheet.entryPath));
    if (missing.length) {
      throw new BigTableImportError(`${sourceFile}：工作表关系缺失或已损坏`, missing.map((sheet) => sheet.name));
    }
    const resolved = sheets
      .filter((sheet) => sheet.entryPath && opened.entries.has(sheet.entryPath))
      .map((sheet, sheetIndex) => ({ ...sheet, sheetIndex, entry: opened.entries.get(sheet.entryPath) }));
    if (resolved.length === 0) {
      throw new BigTableImportError(`${sourceFile}：未找到可读取的数据 sheet`, []);
    }
    const sharedStringsEntry = opened.entries.get(SHARED_STRINGS_ENTRY_NAME) || null;
    const reusable = options.reusableSharedStrings;
    if (reusable && reusable.provider && reusable.entryPath === (sharedStringsEntry ? SHARED_STRINGS_ENTRY_NAME : null)) {
      sharedStrings = reusable.provider;
      ownsSharedStrings = false;
    } else sharedStrings = await loadSharedStringsProvider(opened.zip, sharedStringsEntry, {
      sourceFile,
      tempRoot: sstTempRoot,
      memoryBudgetBytes: options.sstMemoryBudgetBytes === undefined
        ? SST_MEMORY_BUDGET_BYTES : options.sstMemoryBudgetBytes,
      lruMaxEntries: options.sstLruMaxEntries === undefined
        ? SST_LRU_MAX_ENTRIES : options.sstLruMaxEntries,
      directReadCacheBytes: options.sstDirectReadCacheBytes,
      cancelToken: options.cancelToken
    });
    let closed = false;
    return {
      ...opened,
      sourceFile,
      sheets: resolved,
      sharedStrings,
      date1904: false,
      sstTempRoot,
      async close() {
        if (closed) return;
        closed = true;
        try {
          await closeSharedStrings();
        } finally {
          try { opened.zip.close(); } catch (_error) { /* ignore */ }
        }
      }
    };
  } catch (error) {
    try { await closeSharedStrings(); } catch (_closeError) { /* ignore */ }
    try { opened.zip.close(); } catch (_closeError) { /* ignore */ }
    throw error;
  }
}

async function previewSheet(workbook, sheet, maxRows = PREVIEW_MEANINGFUL_ROWS) {
  const rows = [];
  const stream = await openReadStream(workbook.zip, sheet.entry);
  await scanSheetRows({
    stream,
    expectedHeaders: new Array(PREVIEW_COLUMN_COUNT).fill(''),
    sharedStrings: workbook.sharedStrings,
    valueColumnWhitelist: null,
    collectAllColumns: true,
    onRow: ({ rowR, values, hasAnyCellText }) => {
      if (!hasAnyCellText) return;
      rows.push({ rowR, values: normalizeHeaderRow(values) });
      if (rows.length >= maxRows) {
        const stop = new Error('preview complete');
        stop.__stopParsing = true;
        stop.__stopValue = null;
        throw stop;
      }
    }
  });
  return rows;
}

function findSystemOpHeaders(rows) {
  return (rows || []).filter((row) => isSystemOpHeaders(row.values));
}

function systemHeaderCandidate(rows) {
  const expectedSet = new Set(SYSTEM_OP_HEADERS);
  let best = null;
  for (const row of rows || []) {
    const actual = normalizeHeaderRow(row.values);
    const uniqueOverlap = new Set(actual.filter((header) => expectedSet.has(header))).size;
    const positionMatches = SYSTEM_OP_HEADERS.reduce((count, header, index) => (
      count + (actual[index] === header ? 1 : 0)
    ), 0);
    if (uniqueOverlap < Math.ceil(SYSTEM_OP_HEADERS.length / 2)) continue;
    const candidate = { ...row, actual, uniqueOverlap, positionMatches };
    if (!best
      || candidate.uniqueOverlap > best.uniqueOverlap
      || (candidate.uniqueOverlap === best.uniqueOverlap
        && candidate.positionMatches > best.positionMatches)) {
      best = candidate;
    }
  }
  return best;
}

function systemHeaderMismatchDetails(candidate) {
  const actual = candidate ? candidate.actual : [];
  const details = [
    `正式模板要求 ${SYSTEM_OP_HEADERS.length} 列，实际识别到 ${actual.length} 列`,
    '请使用 assets/VCC财务OP校验/系统财务OP.xlsx，并保留完整表头及原顺序'
  ];
  const mismatchCount = Math.max(actual.length, SYSTEM_OP_HEADERS.length);
  for (let index = 0; index < mismatchCount && details.length < 8; index++) {
    const expectedHeader = SYSTEM_OP_HEADERS[index] || '（无此列）';
    const actualHeader = actual[index] || '（缺失）';
    if (expectedHeader !== actualHeader) {
      details.push(`第 ${index + 1} 列应为“${expectedHeader}”，实际为“${actualHeader}”`);
    }
  }
  return details;
}

function pendingContractError(sourceFile, message, detailLines) {
  const error = new BigTableImportError(`${sourceFile}：${message}`, detailLines || []);
  error.code = 'pending-template-contract-mismatch';
  return error;
}

function legacyPendingTemplateError(sourceFile, matches = []) {
  return pendingContractError(
    sourceFile,
    '模板已更新，请使用 46 列 VCC_移除归档Pending账单.xlsx',
    [
      ...matches.map((match) => `${match.sheetName}：第 ${match.headerRow} 行`),
      ...legacyPendingUpgradeDetails()
    ]
  );
}

async function inspectSourceFile(filePath) {
  const workbook = await openWorkbookSheets(filePath);
  try {
    const previews = [];
    const detailMatches = [];
    const legacyPendingMatches = [];
    for (const sheet of workbook.sheets) {
      const rows = await previewSheet(workbook, sheet);
      previews.push({ sheetName: sheet.name, rows });
      for (const row of rows) {
        if (isLegacyPendingHeaders(row.values)) {
          legacyPendingMatches.push({ sheetName: sheet.name, headerRow: row.rowR });
          break;
        }
        const sourceType = detectDetailSourceType(row.values);
        if (sourceType) {
          detailMatches.push({ sourceType, sheetName: sheet.name, headerRow: row.rowR });
          break;
        }
      }
    }

    const systemMatches = previews.flatMap((preview) => (
      findSystemOpHeaders(preview.rows).map((header) => ({
        sheetName: preview.sheetName,
        headerRow: header.rowR
      }))
    ));
    if (detailMatches.length > 1 && systemMatches.length === 0 && legacyPendingMatches.length === 0) {
      throw new BigTableImportError(
        `${workbook.sourceFile}：检测到多张校验原表 sheet，拒绝只读取其中一张`,
        detailMatches.map((match) => `${match.sheetName}：${match.sourceType}`)
      );
    }
    if (systemMatches.length > 1 && detailMatches.length === 0 && legacyPendingMatches.length === 0) {
      throw new BigTableImportError(
        `${workbook.sourceFile}：检测到多处系统财务OP完整表头，拒绝只读取其中一处`,
        systemMatches.map((match) => `${match.sheetName}：第 ${match.headerRow} 行`)
      );
    }
    const recognizedCount = detailMatches.length + systemMatches.length + legacyPendingMatches.length;
    if (recognizedCount > 1) {
      throw new BigTableImportError(
        `${workbook.sourceFile}：检测到多个可识别业务表，拒绝静默选择其中一个`,
        [
          ...detailMatches.map((match) => `${match.sheetName}：${match.sourceType}`),
          ...systemMatches.map((match) => `${match.sheetName}：${SOURCE_TYPES.SYSTEM_OP}`),
          ...legacyPendingMatches.map((match) => `${match.sheetName}：旧 48 列 Pending 模板`)
        ]
      );
    }
    if (legacyPendingMatches.length === 1) {
      throw legacyPendingTemplateError(workbook.sourceFile, legacyPendingMatches);
    }
    if (detailMatches.length === 1) {
      const match = detailMatches[0];
      const definition = getSourceDefinition(match.sourceType);
      return {
        filePath,
        fileName: workbook.sourceFile,
        sourceType: match.sourceType,
        sheetName: match.sheetName,
        headerRow: match.headerRow,
        requiresSubject: definition.requiresFileSubject === true
      };
    }

    if (systemMatches.length > 1) {
      throw new BigTableImportError(
        `${workbook.sourceFile}：检测到多处系统财务OP完整表头，拒绝只读取其中一处`,
        systemMatches.map((match) => `${match.sheetName}：第 ${match.headerRow} 行`)
      );
    }
    if (systemMatches.length === 1) {
      return {
        filePath,
        fileName: workbook.sourceFile,
        sourceType: SOURCE_TYPES.SYSTEM_OP,
        sheetName: systemMatches[0].sheetName,
        headerRow: systemMatches[0].headerRow,
        requiresSubject: false
      };
    }

    const malformedPendingHeaders = previews
      .map((preview) => ({
        sheetName: preview.sheetName,
        candidate: pendingHeaderCandidate(preview.rows)
      }))
      .filter((entry) => entry.candidate)
      .sort((left, right) => (
        right.candidate.uniqueOverlap - left.candidate.uniqueOverlap
        || right.candidate.positionMatches - left.candidate.positionMatches
      ));
    if (malformedPendingHeaders.length > 0) {
      const malformed = malformedPendingHeaders[0];
      throw pendingContractError(
        workbook.sourceFile,
        'Pending 原表表头与最新正式模板不一致',
        [
          `${malformed.sheetName}：第 ${malformed.candidate.rowR} 行`,
          ...pendingHeaderMismatchDetails(malformed.candidate)
        ]
      );
    }

    const malformedSystemHeaders = previews
      .map((preview) => ({
        sheetName: preview.sheetName,
        candidate: systemHeaderCandidate(preview.rows)
      }))
      .filter((entry) => entry.candidate)
      .sort((left, right) => (
        right.candidate.uniqueOverlap - left.candidate.uniqueOverlap
        || right.candidate.positionMatches - left.candidate.positionMatches
      ));
    if (malformedSystemHeaders.length > 0) {
      const malformed = malformedSystemHeaders[0];
      throw new BigTableImportError(
        `${workbook.sourceFile}：系统财务OP表头与正式模板不一致`,
        [
          `${malformed.sheetName}：第 ${malformed.candidate.rowR} 行`,
          ...systemHeaderMismatchDetails(malformed.candidate)
        ]
      );
    }

    throw new BigTableImportError(
      `${workbook.sourceFile}：无法识别为 VCC 财务OP校验原表`,
      [
        '请确认文件表头与 assets/VCC财务OP校验 中对应的正式模板完全一致',
        '系统财务OP请使用 assets/VCC财务OP校验/系统财务OP.xlsx；旧 YYMMOP 横表不再支持'
      ]
    );
  } finally {
    await workbook.close();
  }
}

// 设置 → 模板文件导入预检：与正式导入相同的流式读法读出第 1 个工作表首个非空行（核对模板表头读取口径）。
async function readFirstSheetHeaderRow(filePath) {
  const workbook = await openWorkbookSheets(filePath);
  try {
    const rows = await previewSheet(workbook, workbook.sheets[0], 1);
    return rows.length ? rows[0].values : [];
  } finally {
    await workbook.close();
  }
}

async function inspectSourceFiles(filePaths) {
  const results = [];
  for (const filePath of filePaths || []) results.push(await inspectSourceFile(filePath));
  return results;
}

async function findDetailSheet(workbook, definition, selection = {}) {
  if (selection.sheetName !== undefined) {
    const sheet = workbook.sheets.find((item) => item.name === selection.sheetName);
    if (!sheet || (selection.sheetIndex !== undefined && sheet.sheetIndex !== selection.sheetIndex)) {
      throw new BigTableImportError(`${workbook.sourceFile}：指定的 Sheet 定位已变化`, [String(selection.sheetName)]);
    }
    if (Number.isSafeInteger(selection.headerRow) && selection.headerRow >= 1 && selection.headerRow <= 1048576) {
      return { sheet, headerRow: selection.headerRow, sourceType: definition.sourceType };
    }
    const rows = await previewSheet(workbook, sheet);
    const headers = rows.filter((row) => headersEqual(row.values, definition.headers));
    if (headers.length !== 1 || (selection.headerRow !== undefined && headers[0].rowR !== selection.headerRow)) {
      throw new BigTableImportError(`${workbook.sourceFile} / ${sheet.name}：指定 Sheet 表头与导入计划不一致`, []);
    }
    return { sheet, headerRow: headers[0].rowR, sourceType: definition.sourceType };
  }
  const detailMatches = [];
  const systemMatches = [];
  const legacyPendingMatches = [];
  const pendingCandidates = [];
  for (const sheet of workbook.sheets) {
    const rows = await previewSheet(workbook, sheet, PREVIEW_MEANINGFUL_ROWS);
    for (const row of rows.filter((entry) => isLegacyPendingHeaders(entry.values))) {
      legacyPendingMatches.push({ sheet, headerRow: row.rowR });
    }
    const pendingCandidate = pendingHeaderCandidate(rows);
    if (pendingCandidate) pendingCandidates.push({ sheet, candidate: pendingCandidate });
    const header = rows.find((row) => detectDetailSourceType(row.values));
    if (header) {
      detailMatches.push({
        sheet,
        headerRow: header.rowR,
        sourceType: detectDetailSourceType(header.values)
      });
    }
    for (const header of findSystemOpHeaders(rows)) {
      systemMatches.push({ sheet, headerRow: header.rowR });
    }
  }
  const recognizedCount = detailMatches.length + systemMatches.length + legacyPendingMatches.length;
  if (recognizedCount > 1) {
    throw new BigTableImportError(
      `${workbook.sourceFile}：正式导入时检测到多个可识别业务表，拒绝静默选择其中一个`,
      [
        ...detailMatches.map((match) => `${match.sheet.name}：${match.sourceType}`),
        ...systemMatches.map((match) => `${match.sheet.name}：${SOURCE_TYPES.SYSTEM_OP}`),
        ...legacyPendingMatches.map((match) => `${match.sheet.name}：旧 48 列 Pending 模板`)
      ]
    );
  }
  if (definition.sourceType === SOURCE_TYPES.PENDING && legacyPendingMatches.length === 1) {
    throw legacyPendingTemplateError(workbook.sourceFile, legacyPendingMatches.map((match) => ({
      sheetName: match.sheet.name,
      headerRow: match.headerRow
    })));
  }
  const match = detailMatches[0];
  if (match && match.sourceType === definition.sourceType) return match;
  if (definition.sourceType === SOURCE_TYPES.PENDING && pendingCandidates.length > 0) {
    const malformed = pendingCandidates.sort((left, right) => (
      right.candidate.uniqueOverlap - left.candidate.uniqueOverlap
      || right.candidate.positionMatches - left.candidate.positionMatches
    ))[0];
    throw pendingContractError(
      workbook.sourceFile,
      'Pending 原表表头与最新正式模板不一致',
      [
        `${malformed.sheet.name}：第 ${malformed.candidate.rowR} 行`,
        ...pendingHeaderMismatchDetails(malformed.candidate)
      ]
    );
  }
  return null;
}

async function streamDetailRows(filePath, sourceType, options = {}) {
  return streamRowsWithDefinition(filePath, sourceType, options, getSourceDefinition(sourceType));
}

async function streamStoredDetailRows(filePath, sourceType, rawContractVersion, options) {
  const { getRawContractHeaders } = require('./definitions');
  const base = getSourceDefinition(sourceType);
  const headers = getRawContractHeaders(sourceType, rawContractVersion);
  return streamRowsWithDefinition(filePath, sourceType, options, { ...base, headers,
    indexes: Object.fromEntries(headers.map((header, index) => [header, index])) });
}

// 只读部分列时，某行的这些列都等于表头文字：可能是重复表头，须整行解码才能确认。
class PartialHeaderRowError extends Error {
  constructor(rowR) {
    super(`第 ${rowR} 行需要整行读取后才能判断是否为重复表头`);
    this.name = 'PartialHeaderRowError';
    this.code = 'vcc-partial-header-row';
  }
}

// sourceHeaders：导入时结构（用户版本，见 source-structure.js）。表头定位、业务键单元格类型按它取，
//   读出的行立即对应回 definition.headers 的内置列序，onDataRow 收到的 values 始终为内置列序。
// onlyHeaders：数据行只解码这些内置列（其余列为空串），用于只判断少数字段的预检；
//   遇到疑似重复表头的行抛 PartialHeaderRowError，由调用方改为整行读取重来。
async function streamRowsWithDefinition(filePath, sourceType, {
  onDataRow, onProgress, workbook: sharedWorkbook, sourceHeaders, onlyHeaders = null, ...selection
} = {}, canonicalDefinition) {
  if (!canonicalDefinition) throw new Error(`不支持的明细原表类型：${sourceType}`);
  const projection = createSourceProjection(canonicalDefinition.headers, sourceHeaders);
  const definition = projection.custom
    ? { ...canonicalDefinition, headers: projection.headers,
      indexes: Object.fromEntries(projection.headers.map((header, index) => [header, index])) }
    : canonicalDefinition;
  const onlyIndexes = onlyHeaders
    ? [...new Set(onlyHeaders.map((header) => projection.sourceIndexOfCanonical(header)).filter((index) => index >= 0))]
    : null;
  if (onlyIndexes && onlyIndexes.length === 0) throw new TypeError('只读部分列时至少需要一个有效列');
  // 整行等于表头时首列（只读部分列时为所选各列）必然等于表头文字：先比这几列，绝大多数数据行不必整行规范化。
  const headerProbeIndexes = onlyIndexes || [0];
  const looksLikeHeader = (values) => headerProbeIndexes.every((index) => (
    normalizeHeader(values[index]) === definition.headers[index]
  ));
  const workbook = sharedWorkbook || await openWorkbookSheets(filePath);
  try {
    const found = await findDetailSheet(workbook, definition, selection);
    if (!found) {
      throw new BigTableImportError(`${workbook.sourceFile}：未找到 ${sourceType} 对应的原表 sheet`, []);
    }
    const stream = await openReadStream(workbook.zip, found.sheet.entry);
    let rowCount = 0;
    await scanSheetRows({
      stream,
      expectedHeaders: definition.headers,
      sharedStrings: workbook.sharedStrings,
      valueColumnWhitelist: onlyIndexes ? new Set(onlyIndexes) : null,
      cellTypeColumnWhitelist: new Set([definition.indexes[definition.keyHeader]]),
      collectAllColumns: (rowR) => rowR === found.headerRow,
      onRow: ({ rowR, values, hasAnyCellText, cellTypes }) => {
        if (rowR === found.headerRow) {
          if (!headersEqual(values, definition.headers)) {
            if (sourceType === SOURCE_TYPES.PENDING && !projection.custom) {
              if (isLegacyPendingHeaders(values)) {
                throw legacyPendingTemplateError(workbook.sourceFile, [{
                  sheetName: found.sheet.name,
                  headerRow: rowR
                }]);
              }
              throw pendingContractError(
                workbook.sourceFile,
                'Pending 原表表头在读取期间与最新模板不一致',
                pendingHeaderMismatchDetails({ actual: normalizeHeaderRow(values) })
              );
            }
            throw new BigTableImportError(`${workbook.sourceFile}：原表表头在读取期间发生变化`, []);
          }
          return;
        }
        if (rowR < found.headerRow || !hasAnyCellText) return;
        const suspect = looksLikeHeader(values);
        if (suspect && onlyIndexes) throw new PartialHeaderRowError(rowR);
        if (suspect && headersEqual(values, definition.headers)) {
          const error = new BigTableImportError(`${workbook.sourceFile} / ${found.sheet.name}：第 ${rowR} 行存在重复业务表头`, []);
          error.code = 'vcc-sheet-ambiguous';
          throw error;
        }
        rowCount += 1;
        onDataRow({
          rowR,
          values: projection.project(values),
          sourceFile: workbook.sourceFile,
          sheetName: found.sheet.name,
          keyCellType: cellTypes && cellTypes[definition.indexes[definition.keyHeader]]
        });
        if (rowCount % 10000 === 0 && typeof onProgress === 'function') {
          onProgress({ sourceFile: workbook.sourceFile, sheetName: found.sheet.name, rowCount });
        }
      }
    });
    if (typeof onProgress === 'function') onProgress({ sourceFile: workbook.sourceFile, sheetName: found.sheet.name, rowCount });
    return { sourceFile: workbook.sourceFile, sheetName: found.sheet.name, rowCount };
  } finally {
    if (!sharedWorkbook) await workbook.close();
  }
}

module.exports = {
  PartialHeaderRowError,
  streamStoredDetailRows,
  PREVIEW_COLUMN_COUNT,
  PREVIEW_MEANINGFUL_ROWS,
  countWorksheets,
  openWorkbookSheets,
  findSystemOpHeaders,
  systemHeaderCandidate,
  systemHeaderMismatchDetails,
  pendingContractError,
  legacyPendingTemplateError,
  inspectSourceFile,
  inspectSourceFiles,
  readFirstSheetHeaderRow,
  streamDetailRows
};
