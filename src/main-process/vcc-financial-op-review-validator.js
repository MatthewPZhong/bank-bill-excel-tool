'use strict';
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const sax = require('sax');
const { openRichWorkbook } = require('../backend/xlsx/rich-workbook');
const { openZipWithEntries } = require('../backend/xlsx/zip-reader');
const { decodeExcelStXstring } = require('../backend/xlsx/excel-text');
const { decimalComparable } = require('../backend/xlsx/number-date');
const { hashClosedFile } = require('./vcc-financial-op-output/file-evidence');
const { normalizeStaticStyle, stableSignature, resolveColorSpec } = require('../backend/xlsx/style-registry');
const { loadResultTemplateContract, RESULT_TEMPLATE_FILE_NAME } = require('../backend/vcc-financial-op/result-template-contract');
const { readReviewManifest, safePoint } = require('../backend/vcc-financial-op/review-export-plan');
const { outputProjectionCells, expectedDefinedNames } = require('./vcc-financial-op-review-writer');
const { reviewError, assertReviewCurrent } = require('../backend/vcc-financial-op/review-export-contract');
const {
  DETAIL_HEADERS, detailSheetNames, detailAutoFilterRef, headerCells, iterateDifferenceDetailCells
} = require('../backend/vcc-financial-op/review-difference-details');

const failure = (message) => reviewError('vcc-review-validation-failed', message);
function normalizedTemplateStyle(style) {
  const fill = { ...(style.fill || {}) };
  for (const key of ['fgColor', 'bgColor']) if (fill[key]) {
    const color = fill[key];
    fill[key] = { argb: resolveColorSpec(color.argb ? { rgb: color.argb } : color) };
  }
  return normalizeStaticStyle({ ...style, fill });
}
function actualCell(cell) {
  if (!cell) return { t: 'null', v: null, f: 'General' };
  if (cell.hasFormula || !['text', 'blank', 'number', 'boolean'].includes(cell.cellType)) throw failure('工作簿存在非预期公式或单元格类型');
  return { t: cell.cellType === 'blank' ? 'null' : cell.cellType,
    v: cell.cellType === 'blank' ? null : cell.cellType === 'number' ? cell.rawLexicalValue : cell.decodedSemanticValue,
    f: cell.sourceFormat || 'General' };
}
function assertCells(actual, expected, label) {
  for (let index = 0; index < expected.length; index += 1) {
    const wanted = expected[index], found = actual[index];
    if (found.t !== wanted.t || (wanted.t === 'number' ? decimalComparable(found.v) !== decimalComparable(wanted.v) : found.v !== wanted.v)
        || (wanted.t !== 'null' && found.f !== wanted.f)) throw failure(`${label} 第 ${index + 1} 列类型、值或显示格式不符`);
  }
}
async function xml(opened, name, handlers, signal, maxBytes = Infinity) {
  const entry = opened.entries.get(name);
  if (!entry) throw failure(`XLSX 缺少 ${name}`);
  const stream = await new Promise((resolve, reject) => opened.zip.openReadStream(entry, (error, value) => error ? reject(error) : resolve(value)));
  const parser = sax.parser(true, { trim: false, normalize: false, xmlns: true });
  parser.onopentag = (node) => handlers.open?.(node.local || node.name, Object.fromEntries(Object.values(node.attributes).map((a) => [a.local || a.name, a.value])));
  parser.onclosetag = (name) => handlers.close?.(String(name).replace(/^.*:/, ''));
  parser.ontext = (text) => handlers.text?.(text); parser.oncdata = parser.ontext;
  // yauzl also returns legacy fd-slicer streams for STORE entries. Their async
  // iterator can stall; use the event contract shared by the production Reader.
  stream.setEncoding('utf8');
  await new Promise((resolve, reject) => {
    let bytes = 0, settled = false;
    const finish = (error) => {
      if (settled) return; settled = true;
      signal?.removeEventListener('abort', aborted);
      stream.destroy(); error ? reject(error) : resolve();
    };
    const aborted = () => finish(signal.reason || failure('校验已取消'));
    stream.on('error', finish);
    stream.on('close', () => { if (!settled) finish(failure(`${name} 读取提前关闭`)); });
    stream.on('data', (chunk) => {
      if (settled) return;
      try {
        safePoint(signal); bytes += Buffer.byteLength(chunk);
        if (bytes > maxBytes) throw failure(`${name} 超过元数据预算`);
        parser.write(chunk);
      } catch (error) { finish(error); }
    });
    stream.on('end', () => { if (!settled) { try { parser.close(); finish(); } catch (error) { finish(error); } } });
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted();
  });
}
function normalizeRange(value) { return value.replace(/^'待确认表'!/, '待确认表!').replace(/\$/g, ''); }
function expandLineage(value) {
  return value.split(',').flatMap((part) => {
    const match = /^待确认表!M([1-9]\d*)(?::M([1-9]\d*))?$/.exec(normalizeRange(part));
    if (!match) throw failure(`调整引用越界或引用错误 Sheet：${value}`);
    const first = Number(match[1]), last = Number(match[2] || match[1]);
    if (last < first || last > 1048576) throw failure('调整引用行号非法');
    return Array.from({ length: last - first + 1 }, (_, index) => `待确认表!M${first + index}`);
  });
}
async function validateMetadata(filePath, sheet, projection, provenance, signal, detailSheets = [], detail = null) {
  const opened = await openZipWithEntries(path.basename(filePath), filePath, { rejectDuplicateEntries: true });
  try {
    const names = []; let currentName = null;
    await xml(opened, 'xl/workbook.xml', { open(name, attributes) {
      if (name === 'definedName') currentName = { ...attributes, value: '' };
    }, text(value) { if (currentName) currentName.value += value; }, close(name) {
      if (name === 'definedName') { names.push(currentName); currentName = null; }
    } }, signal, 16 * 1024 * 1024);
    const expectedNames = expectedDefinedNames(projection); let printAreas = 0;
    for (const name of names) {
      if (name.name === '_xlnm.Print_Area') {
        if (String(name.localSheetId) !== '0' || normalizeRange(name.value) !== `待确认表!A1:N${projection.rowCount}` || ++printAreas > 1) throw failure('待确认表打印范围不完整');
      } else {
        const expected = expectedNames.get(name.name);
        const ranges = expandLineage(name.value);
        if (!expected || JSON.stringify(ranges.sort()) !== JSON.stringify(expected.map(normalizeRange).sort()) || new Set(ranges).size !== ranges.length) throw failure('调整名称重复、错位或不符合血缘清单');
        expectedNames.delete(name.name);
      }
    }
    if (printAreas !== 1 || expectedNames.size) throw failure('打印范围或调整血缘引用缺失');
    const merges = [];
    await xml(opened, sheet.entryPath, { open(name, a) {
      if (name === 'mergeCell') merges.push(a.ref);
      if (['f', 'hyperlink', 'externalLink'].includes(name)) throw failure(`${sheet.name} 包含非预期公式或链接`);
    } }, signal);
    const expectedMerges = projection.rows.filter((r) => ['title', 'summary'].includes(r.kind)).map((r) =>
      r.kind === 'title' ? `A${r.rowNumber}:N${r.rowNumber}` : `B${r.rowNumber}:C${r.rowNumber}`);
    if (JSON.stringify(merges.sort()) !== JSON.stringify(expectedMerges.sort())) throw failure(`${sheet.name} 合并区域不符`);
    const relPath = path.posix.join(path.posix.dirname(sheet.entryPath), '_rels', `${path.posix.basename(sheet.entryPath)}.rels`);
    let commentPath = null;
    await xml(opened, relPath, { open(name, a) {
      if (name !== 'Relationship') return;
      if (a.TargetMode === 'External' || /(?:hyperlink|externalLink)/i.test(a.Type || '')) throw failure('工作簿包含非预期外链');
      if (a.Type?.endsWith('/comments')) {
        if (commentPath) throw failure('批注关系重复');
        commentPath = path.posix.normalize(path.posix.join(path.posix.dirname(sheet.entryPath), a.Target));
      }
    } }, signal, 1024 * 1024);
    if (!commentPath) throw failure('版本批注缺失');
    // 差异明细页只有值：不能有公式、链接、合并单元格，也不能挂任何关系（批注、超链接、外部链接）；
    // 筛选范围要覆盖表头和本页全部明细行。
    for (const [pageIndex, detailSheet] of detailSheets.entries()) {
      const filters = [];
      await xml(opened, detailSheet.entryPath, { open(name, attributes) {
        if (['f', 'hyperlink', 'externalLink', 'mergeCell'].includes(name)) throw failure(`${detailSheet.name} 包含非预期公式、链接或合并单元格`);
        if (name === 'autoFilter') filters.push(attributes.ref);
      } }, signal);
      if (filters.length !== 1 || filters[0] !== detailAutoFilterRef(detail, pageIndex)) throw failure(`${detailSheet.name} 筛选范围不符`);
      const detailRels = path.posix.join(path.posix.dirname(detailSheet.entryPath), '_rels', `${path.posix.basename(detailSheet.entryPath)}.rels`);
      if (opened.entries.has(detailRels)) {
        await xml(opened, detailRels, { open(name) {
          if (name === 'Relationship') throw failure(`${detailSheet.name} 存在非预期关系`);
        } }, signal, 1024 * 1024);
      }
    }
    const declaredSheets = new Set([sheet.entryPath, ...detailSheets.map((item) => item.entryPath)]);
    const comments = []; let current = null, collecting = false;
    await xml(opened, commentPath, { open(name, a) {
      if (name === 'comment') current = { ref: a.ref, text: '' };
      if (name === 't' && current) collecting = true;
    }, text(value) { if (current && collecting) current.text += value; }, close(name) {
      if (name === 't') collecting = false;
      if (name === 'comment') { comments.push(current); current = null; }
    } }, signal, 16 * 1024 * 1024);
    const wanted = `VCC Review Export\n${JSON.stringify(provenance)}`;
    if (comments.length !== 1 || comments[0].ref !== 'A1' || decodeExcelStXstring(comments[0].text) !== wanted) throw failure(`${sheet.name} 批注与冻结版本不符`);
    for (const name of opened.entries.keys()) {
      if (/^xl\/worksheets\/[^/]+\.xml$/i.test(name) && !declaredSheets.has(name)) throw failure('工作簿存在未声明数据 Sheet');
      if (/^xl\/(?:externalLinks|embeddings|vba)/i.test(name)) throw failure('工作簿存在非预期外部内容');
      if (/^xl\/comments[^/]*\.xml$/i.test(name) && name !== commentPath) throw failure('工作簿存在未声明批注');
      if (name.endsWith('.rels') && !/^xl\/worksheets\/_rels\//.test(name)) {
        await xml(opened, name, { open(tag, a) { if (tag === 'Relationship' && a.TargetMode === 'External') throw failure('工作簿存在外部关系'); } }, signal, 16 * 1024 * 1024);
      }
    }
  } finally { opened.zip.close(); }
}

// 差异明细逐行与业务库只读快照现取的明细比对，不依赖写出时的任何中间结果。
async function validateDifferenceDetails(workbook, { dbPath, request, detail, names, signal, onProgress }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    assertReviewCurrent(db, request);
    const rows = iterateDifferenceDetailCells(db, detail);
    let checked = 0;
    for (const [pageIndex, name] of names.entries()) {
      const pageRows = Math.min(detail.maxDataRowsPerSheet, detail.totalRows - pageIndex * detail.maxDataRowsPerSheet);
      let expectedRow = 1;
      await workbook.scanSheet(pageIndex + 1, (row) => {
        safePoint(signal);
        if (row.rowIndex !== expectedRow || row.hidden || row.cells.some((c) => c.columnIndex >= DETAIL_HEADERS.length)) {
          throw failure(`${name} 行序或列数不符`);
        }
        let expected;
        if (expectedRow === 1) expected = headerCells();
        else {
          const next = rows.next();
          if (next.done) throw failure(`${name} 多出明细行`);
          expected = next.value;
          checked += 1;
          if (checked % 20000 === 0) onProgress?.({ phase: 'validating-details', rows: checked, totalRows: detail.totalRows });
        }
        const cells = new Map(row.cells.map((cell) => [cell.columnIndex, cell]));
        assertCells(Array.from({ length: DETAIL_HEADERS.length }, (_unused, index) => actualCell(cells.get(index))), expected, `${name} 第 ${row.rowIndex} 行`);
        expectedRow += 1;
      }, (meta) => { if (meta.defaultRowHidden || meta.columns.some((c) => c.hidden)) throw failure(`${name} 存在隐藏行列`); });
      if (expectedRow - 2 !== pageRows) throw failure(`${name} 明细行缺失`);
    }
    if (!rows.next().done || checked !== detail.totalRows) throw failure('差异明细行数与数据不符');
    db.exec('COMMIT');
    if (detail.totalRows > 0) onProgress?.({ phase: 'validating-details', rows: checked, totalRows: detail.totalRows });
    return checked;
  } finally { db.close(); }
}

async function validateReviewWorkbook({ filePath, manifestPath, assetsDir = path.resolve(__dirname, '../../assets'), dbPath, request, signal, onProgress }) {
  const template = await loadResultTemplateContract({ templatePath: path.join(assetsDir, 'VCC财务OP校验', RESULT_TEMPLATE_FILE_NAME) });
  const { projection, provenance, detail = null } = readReviewManifest(manifestPath); let workbook;
  const expectedSheetNames = ['待确认表', ...detailSheetNames(detail)];
  try {
    workbook = await openRichWorkbook(filePath, { memoryBudgetBytes: 64 * 1024 * 1024, lruMaxEntries: 8192, cancelToken: { get cancelled() { return !!signal?.aborted; } } });
    if (workbook.date1904 || workbook.sheets.length !== expectedSheetNames.length
        || workbook.sheets.some((sheet, index) => sheet.name !== expectedSheetNames[index] || sheet.state !== 'visible')) throw failure('工作簿 Sheet 名称、数量、可见性或日期系统不符');
    const expectedRows = projection.rows.filter((row) => row.kind !== 'spacer'); let current = 0;
    await workbook.scanSheet(0, (row) => {
      safePoint(signal); const expected = expectedRows[current++];
      if (!expected || row.rowIndex !== expected.rowNumber || row.hidden || row.cells.some((c) => c.columnIndex >= 14)) throw failure('待确认表行序、主体或十四列结构不符');
      const cells = new Map(row.cells.map((cell) => [cell.columnIndex, cell]));
      assertCells(Array.from({ length: 14 }, (_, index) => actualCell(cells.get(index))), outputProjectionCells(expected), `待确认表第 ${row.rowIndex} 行`);
      const summaryAnchor = { openingBalance: 'opening', effectiveCalculatedBalance: 'calculated', systemBalance: 'system', effectiveDifference: 'difference' }[expected.summaryKey];
      if (expected.kind === 'header' || summaryAnchor) {
        for (let column = 3; column < 12; column += 1) {
          const style = workbook.getCellStyle(cells.get(column));
          const wanted = expected.kind === 'header'
            ? { fill: expected.balanced[column - 3] ? template.normalFill : template.abnormalFill }
            : template.anchors[summaryAnchor].cells[column].style;
          if (stableSignature(style.fill) !== stableSignature(normalizedTemplateStyle(wanted).fill)
              || (summaryAnchor && style.font.bold !== normalizedTemplateStyle(wanted).font.bold)) throw failure(`待确认表第 ${row.rowIndex} 行币种提示或汇总样式不符`);
        }
      }
    }, (meta) => { if (meta.defaultRowHidden || meta.columns.some((c) => c.hidden)) throw failure('待确认表存在隐藏行列'); });
    if (current !== expectedRows.length) throw failure('待确认表主体或行缺失');
    // 有差异组就要逐组核对，没有明细页（各组都没有行）时也一样。
    const detailRowCount = detail && detail.groups.length > 0
      ? await validateDifferenceDetails(workbook, { dbPath, request, detail, names: expectedSheetNames.slice(1), signal, onProgress })
      : 0;
    const [sheet, ...detailSheets] = workbook.sheets;
    await workbook.close(); workbook = null;
    onProgress?.({ phase: 'validating', sheets: expectedSheetNames.length });
    await validateMetadata(filePath, sheet, projection, provenance, signal, detailSheets, detail);
    const evidence = await hashClosedFile(filePath, () => safePoint(signal));
    return { ...evidence, sheetCount: expectedSheetNames.length, subjectCount: projection.blocks.length,
      resultRevision: provenance.resultRevision, detailRowCount };
  } finally { if (workbook) await workbook.close(); }
}
module.exports = { validateReviewWorkbook, validateMetadata, actualCell, assertCells };
