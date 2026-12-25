'use strict';

const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { openZipWithEntries, WORKBOOK_ENTRY_NAME, WORKBOOK_RELS_ENTRY_NAME } = require('./zip-reader');
const { TOOLBOX_XLSX_METADATA_LIMITS, findRelationshipEntry, parseWorkbookRelationships,
  parseWorkbookXml, relationshipTypeAllowed, readToolboxMetadataEntryAsString } = require('./workbook-parts');
const { createSourceStyleRegistryFromOoxml } = require('./style-registry');
const { scanXlsxSheet } = require('./xlsx-sheet-scanner');
const { loadSharedStringsProvider, openSpilledSharedStrings } = require('./shared-strings-provider');
const { closeZip } = require('./zip-lifecycle');

function invalid(message) { const error = new Error(message); error.code = 'RICH_XLSX_WORKBOOK_INVALID'; return error; }
// 组合既有中性解析器；单声明页检查先于 styles/SST，包含隐藏页。
async function openRichWorkbook(filePath, options = {}, singleSheet = false) {
  const maxSheets = options.maxSheets ?? 4096;
  if (!Number.isSafeInteger(maxSheets) || maxSheets < 1 || maxSheets > 4096) throw invalid('工作表读取预算非法');
  const limits = { ...TOOLBOX_XLSX_METADATA_LIMITS };
  if (options.metadataLimits !== undefined) {
    if (!options.metadataLimits || typeof options.metadataLimits !== 'object' || Array.isArray(options.metadataLimits)) throw invalid('元数据读取预算非法');
    for (const [key, value] of Object.entries(options.metadataLimits)) {
      if (!Object.hasOwn(limits, key) || !Number.isSafeInteger(value) || value < 1 || value > limits[key]) throw invalid('元数据读取预算不能放宽安全上限');
      limits[key] = value;
    }
  }
  const sourceFile = path.basename(filePath);
  const { zip, entries } = await openZipWithEntries(sourceFile, filePath, { rejectDuplicateEntries: true });
  let sharedStrings;
  let closePromise;
  const close = () => {
    if (!closePromise) closePromise = (async () => {
      const errors = [];
      try { if (sharedStrings) await sharedStrings.close(); } catch (error) { errors.push(error); }
      try { await closeZip(zip); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'XLSX 读取资源关闭未确认');
    })();
    return closePromise;
  };
  try {
    const metadata = (entry, label, limit) => readToolboxMetadataEntryAsString(zip, entry,
      { sourceFile, partName: label, limitBytes: limit });
    if (!entries.has(WORKBOOK_ENTRY_NAME) || !entries.has(WORKBOOK_RELS_ENTRY_NAME)) throw invalid('工作簿缺少 workbook 或 relationships');
    const workbook = parseWorkbookXml(await metadata(entries.get(WORKBOOK_ENTRY_NAME), 'workbook.xml', limits.workbook));
    const relationships = parseWorkbookRelationships(await metadata(entries.get(WORKBOOK_RELS_ENTRY_NAME), 'workbook.xml.rels', limits.relationships));
    if (singleSheet && workbook.sheets.length !== 1) throw invalid('每个输入文件必须恰好声明一个工作表（包含隐藏页）');
    if (!workbook.sheets.length || workbook.sheets.length > maxSheets) throw invalid('工作表数量超出读取预算');
    const paths = new Set();
    const sheets = workbook.sheets.map((declared, sheetIndex) => {
      const relationship = relationships.get(declared.relationshipId);
      if (!relationship || relationship.targetMode === 'External' || !relationshipTypeAllowed(relationship.type, 'worksheet')
          || !entries.has(relationship.target) || paths.has(relationship.target)) throw invalid('工作表关系无效、重复或目标不存在');
      paths.add(relationship.target);
      return Object.freeze({ ...declared, sheetIndex, entryPath: relationship.target });
    });
    const sheet = sheets[0];
    const related = (kind, fallback) => findRelationshipEntry(entries, relationships, kind, fallback,
      { sourceFile, relationshipLabel: kind });
    const styles = related('styles', 'xl/styles.xml');
    const theme = related('theme', 'xl/theme/theme1.xml');
    const registry = createSourceStyleRegistryFromOoxml({ sourceRegistryId: `rich-${randomUUID()}`,
      stylesXml: styles ? await metadata(styles, 'styles.xml', limits.styles) : '',
      themeXml: theme ? await metadata(theme, 'theme', limits.theme) : '',
      requireStylesXml: !!styles, requireThemeXml: !!theme,
      // 默认不传：样式表里登记的条目数与实际不符就拒绝。
      allowStyleCountMismatch: options.allowStyleCountMismatch === true });
    const sharedStringsEntry = related('sharedStrings', 'xl/sharedStrings.xml');
    // options.spilledSharedStrings：同一文件已由另一个线程载入并写到临时文件的共享字符串（见 describeSharedStringsSpill）。
    const spilled = options.spilledSharedStrings;
    if (spilled && spilled.entryPath !== sharedStringsEntry?.fileName) throw invalid('共享字符串与工作簿不对应');
    // 别处载入的共享字符串已经按那一次的口径解过码，这里再要求严格解码也查不出来：两个选项不能同时用。
    if (spilled && options.rejectUppercaseXstringEscape === true) throw invalid('严格解码不能复用已载入的共享字符串');
    const readBudgets = { lruMaxEntries: options.lruMaxEntries, cacheMaxBytes: options.cacheMaxBytes,
      directReadCacheBytes: options.directReadCacheBytes, strictClose: true };
    sharedStrings = spilled ? openSpilledSharedStrings(spilled, readBudgets)
      : await loadSharedStringsProvider(zip, sharedStringsEntry, {
        sourceFile, tempRoot: options.sstTempRoot ?? path.join(os.tmpdir(), `rich-xlsx-sst-${randomUUID()}`),
        memoryBudgetBytes: options.memoryBudgetBytes, cancelToken: options.cancelToken, ...readBudgets,
        // 默认不传：解码行为不变。见 excel-text.js 的 rejectUppercaseEscape。
        ...(options.rejectUppercaseXstringEscape === true ? { rejectUppercaseXstringEscape: true } : {})
      });
    let scanning = false;
    async function scanSheet(index, onRow, onSheetMeta, onCellLexical) {
      if (scanning || closePromise || !sheets[index]) throw invalid('读取已关闭、并发扫描或页索引无效');
      scanning = true;
      const selected = sheets[index];
      try { return await scanXlsxSheet({ zip, sheetEntry: entries.get(selected.entryPath), sheet: selected, sourceFile,
        sourceRegistry: registry.registry, date1904: workbook.date1904, sharedStrings,
        themeColors: registry.themeColors, cancelToken: options.cancelToken, maxRowBytes: options.maxRowBytes, onRow, onSheetMeta, onCellLexical,
        ...(options.rejectUppercaseXstringEscape === true ? { rejectUppercaseXstringEscape: true } : {}) }); }
      finally { scanning = false; }
    }
    return Object.freeze({ sheet, sheets: Object.freeze(sheets), date1904: workbook.date1904, sharedStrings, close,
      sharedStringsEntryPath: sharedStringsEntry ? sharedStringsEntry.fileName : null,
      // 各工作表解压后的字节数，用来比较大小。
      sheetBytes: Object.freeze(sheets.map(({ entryPath }) => entries.get(entryPath).uncompressedSize)),
      // 共享字符串已写到临时文件时，返回可传给另一个线程的只读打开信息；仍在内存里时为 null。
      describeSharedStringsSpill() {
        const spill = typeof sharedStrings.describeSpill === 'function' ? sharedStrings.describeSpill() : null;
        return spill && Object.freeze({ ...spill, entryPath: sharedStringsEntry.fileName });
      },
      getCellStyle(cell) {
        if (cell?.effectiveStyleRef?.sourceRegistryId !== registry.registry.sourceRegistryId) throw invalid('单元格样式不属于当前工作簿');
        return registry.registry.get(cell.effectiveStyleRef.styleRef);
      },
      scanSheet, scan(onRow) { return scanSheet(0, onRow); } });
  } catch (error) {
    try { await close(); } catch (closeError) { throw new AggregateError([error, closeError], '工作簿读取失败且资源关闭未确认', { cause: error }); }
    throw error;
  }
}

function openSingleSheetRichWorkbook(filePath, options = {}) { return openRichWorkbook(filePath, options, true); }

module.exports = { openSingleSheetRichWorkbook, openRichWorkbook };
