'use strict';
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { withBoundedWorkbook } = require('./bounded-xlsx-writer');
const { encodeExcelStXstring } = require('../backend/xlsx/excel-text');
const { loadResultTemplateContract, RESULT_TEMPLATE_FILE_NAME } = require('../backend/vcc-financial-op/result-template-contract');
const { encodeAdjustmentLineageName } = require('../backend/vcc-financial-op/adjustment-lineage');
const { adjustmentReasonRowHeight } = require('./vcc-financial-op-writer');
const { readReviewManifest, safePoint } = require('../backend/vcc-financial-op/review-export-plan');
const { projectionCell, assertReviewCurrent, reviewError } = require('../backend/vcc-financial-op/review-export-contract');
const {
  DETAIL_HEADERS, detailSheetNames, detailAutoFilterRef, headerCells, iterateDifferenceDetailCells
} = require('../backend/vcc-financial-op/review-difference-details');

const DETAIL_COLUMN_WIDTHS = [12, 9, 22, 26, 14, 12, 14, 20, 24, 16, 14, 11, 14, 10, 14, 9, 32, 14, 9, 28];
const DETAIL_PROGRESS_EVERY_ROWS = 20000;
if (DETAIL_COLUMN_WIDTHS.length !== DETAIL_HEADERS.length) throw new Error('差异明细列宽与表头列数不一致');

const clone = (value) => JSON.parse(JSON.stringify(value));
function expectedDefinedNames(projection) {
  const names = new Map();
  for (const row of projection.rows.filter((r) => r.kind === 'adjustment')) {
    const name = encodeAdjustmentLineageName(row.rowKey, row.currency);
    if (!names.has(name)) names.set(name, []);
    names.get(name).push(`'待确认表'!$M$${row.rowNumber}`);
  }
  return names;
}
function outputProjectionCells(row) {
  const values = Array.from({ length: 14 }, (_unused, index) => row.cells[index] ? projectionCell(row.cells[index]) : { t: 'null', v: null, f: 'General' });
  if (row.kind === 'summary') values[2] = { t: 'null', v: null, f: '@' };
  if (row.kind === 'title') for (let index = 1; index < 14; index += 1) values[index] = { t: 'null', v: null, f: '@' };
  return values;
}
function fillRow(row, cells) {
  cells.forEach((value, index) => {
    const cell = row.getCell(index + 1);
    cell.value = value.t === 'null' ? null : value.t === 'number' ? Number(value.v)
      : value.t === 'text' ? encodeExcelStXstring(value.v) : value.v;
    cell.numFmt = value.f;
  });
}

// 空单元格不写：上百万行时省下的样式和字节可观，回读时缺省即为空。
function fillDetailRow(row, cells) {
  cells.forEach((value, index) => {
    if (value.t === 'null') return;
    const cell = row.getCell(index + 1);
    cell.value = value.t === 'number' ? Number(value.v) : encodeExcelStXstring(value.v);
    cell.numFmt = value.f;
  });
}

// 差异明细接在确认页后面，满 1,048,575 行续下一张。行从业务库只读快照现取，先核对结果和数据集版本没变；
// 每组行数与准备阶段一致，取完后不能多出行（见 iterateDifferenceDetailCells）。有差异组却没有明细行时
// 不建页，但照样取一遍，核对各组仍没有行、发生额仍为 0。
async function writeDifferenceDetails(session, { dbPath, request, detail, signal, onProgress }) {
  const names = detailSheetNames(detail);
  if (!detail || detail.groups.length === 0) return { sheetCount: 0, rowCount: 0 };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    assertReviewCurrent(db, request);
    const rows = iterateDifferenceDetailCells(db, detail);
    let written = 0;
    for (const [pageIndex, name] of names.entries()) {
      const sheet = session.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
      sheet.columns = DETAIL_COLUMN_WIDTHS.map((width) => ({ width }));
      sheet.autoFilter = detailAutoFilterRef(detail, pageIndex);
      const header = sheet.getRow(1);
      fillDetailRow(header, headerCells());
      header.font = { bold: true };
      await session.commitRow(header);
      for (let rowNumber = 2; rowNumber <= detail.maxDataRowsPerSheet + 1; rowNumber += 1) {
        const next = rows.next();
        if (next.done) break;
        const row = sheet.getRow(rowNumber);
        fillDetailRow(row, next.value);
        await session.commitRow(row);
        written += 1;
        if (written % DETAIL_PROGRESS_EVERY_ROWS === 0) {
          safePoint(signal);
          onProgress?.({ phase: 'writing-details', rows: written, totalRows: detail.totalRows });
        }
      }
      await session.commitSheet(sheet);
    }
    // 再取一次让最后一组完成行数核对；准备阶段之后多出来的行也在这里发现。
    if (!rows.next().done || written !== detail.totalRows) {
      throw reviewError('state-changed', '差异明细行数已变化，请重新计算或核对后导出');
    }
    db.exec('COMMIT');
    if (detail.totalRows > 0) onProgress?.({ phase: 'writing-details', rows: written, totalRows: detail.totalRows });
    return { sheetCount: names.length, rowCount: written };
  } finally { db.close(); }
}

async function writeReviewWorkbook({ filePath, manifestPath, assetsDir, dbPath, request, signal, onProgress }) {
  const contract = await loadResultTemplateContract({ templatePath: path.join(assetsDir, 'VCC财务OP校验', RESULT_TEMPLATE_FILE_NAME) });
  const { projection, provenance, detail = null } = readReviewManifest(manifestPath);
  return withBoundedWorkbook({ filePath, signal, safePoint: () => safePoint(signal) }, async (session) => {
    const sheet = session.addWorksheet('待确认表', { pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true,
      fitToWidth: 1, fitToHeight: 0, printArea: `A1:N${projection.rowCount}` }, views: [{ state: 'frozen', ySplit: 2 }] });
    sheet.columns = contract.columns.map((column, index) => ({ width: index === 13 ? Math.max(28, column.width || 0)
      : index === 2 ? Math.max(30, column.width || 0) : Math.max(index > 2 ? 14 : 12, column.width || 0) }));
    for (const planned of projection.rows) {
      const row = sheet.getRow(planned.rowNumber);
      if (planned.kind === 'spacer') { await session.commitRow(row); continue; }
      const summaryAnchor = { openingBalance: 'opening', effectiveCalculatedBalance: 'calculated', systemBalance: 'system', effectiveDifference: 'difference' }[planned.summaryKey];
      const anchor = planned.kind === 'header' ? contract.headerRow
        : contract.anchors[summaryAnchor || (planned.kind === 'adjustment' ? 'adjustment' : 'classified')] || contract.anchors.classified || contract.headerRow;
      for (let index = 0; index < 14; index += 1) {
        row.getCell(index + 1).style = clone(anchor.cells[index].style);
        row.getCell(index + 1).alignment = { ...row.getCell(index + 1).alignment, vertical: 'middle',
          horizontal: index >= 3 && index <= 12 ? 'right' : 'left', wrapText: index === 2 || index === 13 };
      }
      fillRow(row, outputProjectionCells(planned));
      row.height = planned.kind === 'detail' || planned.kind === 'adjustment' ? 48 : 24;
      if (planned.kind === 'adjustment') row.height = adjustmentReasonRowHeight(planned.cells[13].display, sheet.getColumn(14).width, 48);
      if (planned.kind === 'title') {
        row.font = { name: '微软雅黑', size: 12, bold: true };
        sheet.mergeCells(planned.rowNumber, 1, planned.rowNumber, 14);
        if (planned.rowNumber === 1) row.getCell(1).note = encodeExcelStXstring(`VCC Review Export\n${JSON.stringify(provenance)}`);
      }
      if (planned.kind === 'summary') sheet.mergeCells(planned.rowNumber, 2, planned.rowNumber, 3);
      if (planned.kind === 'header') {
        planned.balanced.forEach((balanced, index) => { row.getCell(index + 4).fill = clone(balanced ? contract.normalFill : contract.abnormalFill); });
      }
      await session.commitRow(row);
    }
    for (const [name, ranges] of expectedDefinedNames(projection)) for (const range of ranges) session.writer.definedNames.add(range, name);
    await session.commitSheet(sheet);
    onProgress?.({ phase: 'writing', sheets: 1 });
    const details = await writeDifferenceDetails(session, { dbPath, request, detail, signal, onProgress });
    return { subjectCount: projection.blocks.length, sheetCount: 1 + details.sheetCount, resultRevision: provenance.resultRevision,
      differenceDetailsIncluded: Boolean(detail), detailSheetCount: details.sheetCount, detailRowCount: details.rowCount };
  });
}

module.exports = { writeReviewWorkbook, outputProjectionCells, expectedDefinedNames };
