'use strict';

// 流式读取 .xlsx 工作表第 1 行表头（设置 → 模板文件的导入预检使用：平盘链接原始表、银行对账单识别结构）。
// v3.2.26 平盘后端清空时自 backend/position-reconciliation-import/xlsx-reader.js 逐字迁入，读法与错误码不变
// （changes/v3.2.26/feat/position-backend-reset/techdoc.md §二）。

const crypto = require('node:crypto');
const path = require('node:path');

const {
  openZipWithEntries,
  WORKBOOK_ENTRY_NAME,
  WORKBOOK_RELS_ENTRY_NAME
} = require('../../backend/xlsx/zip-reader');
const { scanSheetRows } = require('../../backend/big-table-import/row-scanner');
const {
  TOOLBOX_XLSX_METADATA_LIMITS,
  findRelationshipEntry,
  parseWorkbookRelationships,
  parseWorkbookXml,
  readToolboxMetadataEntryAsString
} = require('../../backend/xlsx/workbook-parts');
const { ToolboxXlsxFormatError } = require('../../backend/xlsx/xlsx-sheet-scanner');
const {
  createSourceStyleRegistryFromOoxml
} = require('../../backend/xlsx/style-registry');
const {
  loadSharedStringsProvider
} = require('../../backend/xlsx/shared-strings-provider');
const { PositionReconciliationError } = require('./position-structures');

const POSITION_SST_MEMORY_BUDGET_BYTES = 64 * 1024 * 1024;
const POSITION_SST_LRU_MAX_ENTRIES = 8192;
const HEADER_SCAN_MAX_COLUMNS = 1024;
const WORKSHEET_RELATIONSHIP_SUFFIX = '/worksheet';

function text(value) {
  return value == null ? '' : String(value).trim();
}

function normalizeHeaderRow(values) {
  const normalized = Array.isArray(values) ? values.map((value) => text(value)) : [];
  while (normalized.length > 0 && normalized[normalized.length - 1] === '') normalized.pop();
  return normalized;
}

function workbookInvalid(sourceFile, error) {
  if (error instanceof PositionReconciliationError) return error;
  if (error && error.code === 'TOOLBOX_XLSX_CANCELLED') {
    return new PositionReconciliationError(
      'position-import-cancelled',
      '平盘导入已取消'
    );
  }
  if (error && String(error.code || '').startsWith('position-import-')) {
    return new PositionReconciliationError(
      error.code,
      error.message || `无法读取 Excel：${sourceFile}`,
      Array.isArray(error.detailLines) ? error.detailLines : []
    );
  }
  const detailLines = [];
  if (error && error.message) detailLines.push(error.message);
  if (error && error.context) detailLines.push(JSON.stringify(error.context));
  return new PositionReconciliationError(
    'position-workbook-invalid',
    `无法读取 Excel：${sourceFile}`,
    detailLines
  );
}

function relationshipIsWorksheet(relationship) {
  return relationship &&
    relationship.targetMode !== 'External' &&
    String(relationship.type || '').endsWith(WORKSHEET_RELATIONSHIP_SUFFIX);
}

function mapWorkbookSheets(workbook, relationships, entries, sourceFile) {
  const used = new Set();
  return workbook.sheets.map((sheet, sheetIndex) => {
    const relationship = relationships.get(String(sheet.relationshipId || ''));
    if (!relationshipIsWorksheet(relationship) ||
        !relationship.target ||
        !entries.has(relationship.target)) {
      throw new ToolboxXlsxFormatError(
        `工作表“${sheet.name}”的 relationship 无效或目标不存在`,
        {
          sourceFile,
          sheetName: sheet.name,
          sheetIndex,
          relationshipId: sheet.relationshipId
        }
      );
    }
    if (used.has(relationship.target)) {
      throw new ToolboxXlsxFormatError(
        `多个工作表指向同一 worksheet entry：${relationship.target}`,
        { sourceFile, sheetName: sheet.name, sheetIndex }
      );
    }
    used.add(relationship.target);
    return Object.freeze({
      name: sheet.name,
      state: sheet.state,
      sheetIndex,
      relationshipId: sheet.relationshipId,
      entryPath: relationship.target
    });
  });
}

async function openPositionWorkbook(filePath, options = {}) {
  const absolutePath = path.resolve(String(filePath || ''));
  const sourceFile = path.basename(absolutePath);
  const { zip, entries } = await openZipWithEntries(sourceFile, absolutePath, {
    rejectDuplicateEntries: true
  });
  let sharedStrings = null;
  try {
    const workbookEntry = entries.get(WORKBOOK_ENTRY_NAME);
    const relsEntry = entries.get(WORKBOOK_RELS_ENTRY_NAME);
    if (!workbookEntry || !relsEntry) {
      throw new ToolboxXlsxFormatError('xlsx 缺少 workbook.xml 或 workbook.xml.rels', {
        sourceFile
      });
    }
    const workbookXml = await readToolboxMetadataEntryAsString(zip, workbookEntry, {
      sourceFile,
      partName: 'workbook.xml',
      limitBytes: TOOLBOX_XLSX_METADATA_LIMITS.workbook
    });
    const relsXml = await readToolboxMetadataEntryAsString(zip, relsEntry, {
      sourceFile,
      partName: 'workbook.xml.rels',
      limitBytes: TOOLBOX_XLSX_METADATA_LIMITS.relationships
    });
    const workbook = parseWorkbookXml(workbookXml);
    const relationships = parseWorkbookRelationships(relsXml);
    const sheets = mapWorkbookSheets(workbook, relationships, entries, sourceFile);
    if (sheets.length === 0) {
      throw new ToolboxXlsxFormatError('xlsx 未声明任何工作表', { sourceFile });
    }

    const stylesEntry = findRelationshipEntry(
      entries,
      relationships,
      'styles',
      'xl/styles.xml',
      { sourceFile, relationshipLabel: 'styles' }
    );
    const themeEntry = findRelationshipEntry(
      entries,
      relationships,
      'theme',
      'xl/theme/theme1.xml',
      { sourceFile, relationshipLabel: 'theme' }
    );
    const sharedStringsEntry = findRelationshipEntry(
      entries,
      relationships,
      'sharedStrings',
      'xl/sharedStrings.xml',
      { sourceFile, relationshipLabel: 'sharedStrings' }
    );
    const stylesXml = stylesEntry
      ? await readToolboxMetadataEntryAsString(zip, stylesEntry, {
        sourceFile,
        partName: 'styles.xml',
        limitBytes: TOOLBOX_XLSX_METADATA_LIMITS.styles
      })
      : '';
    const themeXml = themeEntry
      ? await readToolboxMetadataEntryAsString(zip, themeEntry, {
        sourceFile,
        partName: 'theme',
        limitBytes: TOOLBOX_XLSX_METADATA_LIMITS.theme
      })
      : '';
    const registryId = `position-${crypto.randomUUID()}`;
    const styleResult = createSourceStyleRegistryFromOoxml({
      sourceRegistryId: registryId,
      stylesXml,
      themeXml,
      requireStylesXml: !!stylesEntry,
      requireThemeXml: !!themeEntry
    });
    sharedStrings = await loadSharedStringsProvider(zip, sharedStringsEntry, {
      sourceFile,
      tempRoot: options.sstTempRoot,
      memoryBudgetBytes: options.sstMemoryBudgetBytes === undefined
        ? POSITION_SST_MEMORY_BUDGET_BYTES : options.sstMemoryBudgetBytes,
      lruMaxEntries: options.sstLruMaxEntries === undefined
        ? POSITION_SST_LRU_MAX_ENTRIES : options.sstLruMaxEntries,
      preserveOnClose: options.preserveSstOnClose,
      cancelToken: options.cancelToken
    });

    let closed = false;
    return {
      filePath: absolutePath,
      sourceFile,
      zip,
      entries,
      sheets,
      relationships,
      date1904: workbook.date1904,
      sharedStrings,
      sourceRegistry: styleResult.registry,
      themeColors: styleResult.themeColors,
      async close() {
        if (closed) return;
        closed = true;
        try {
          if (sharedStrings) await sharedStrings.close();
        } finally {
          try { zip.close(); } catch (_error) {}
        }
      }
    };
  } catch (error) {
    if (sharedStrings) {
      try { await sharedStrings.close(); } catch (_closeError) {}
    }
    try { zip.close(); } catch (_closeError) {}
    throw workbookInvalid(sourceFile, error);
  }
}

function openEntryStream(zip, entry) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error) reject(error);
      else resolve(stream);
    });
  });
}

async function readPhysicalHeader(workbook, sheet, cancelToken = null) {
  const entry = workbook.entries.get(sheet.entryPath);
  const stream = await openEntryStream(workbook.zip, entry);
  let header = [];
  await scanSheetRows({
    stream,
    expectedHeaders: new Array(HEADER_SCAN_MAX_COLUMNS).fill(''),
    sharedStrings: workbook.sharedStrings,
    valueColumnWhitelist: null,
    onRow: ({ rowR, values }) => {
      if (cancelToken && cancelToken.cancelled) {
        const error = new Error('平盘导入已取消');
        error.code = 'position-import-cancelled';
        throw error;
      }
      if (rowR !== 1) return;
      header = normalizeHeaderRow(values);
      const stop = new Error('header-read');
      stop.__stopParsing = true;
      throw stop;
    }
  });
  return header;
}

module.exports = {
  HEADER_SCAN_MAX_COLUMNS,
  openPositionWorkbook,
  readPhysicalHeader
};
