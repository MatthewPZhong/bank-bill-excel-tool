'use strict';

// 线下调拨单制作：数据管理【查看】原始账单——第一个工作表的前若干行，按账单里显示的样子给出（日期、千分位不变成序号与原始数）；
//   以及找出没有读取、但有内容的其余工作表。只供查看与提示，不参与取值。

const path = require('node:path');
const XLSX = require('xlsx');

const { normalizeCell } = require('../file-service/common');
const { readRows } = require('../file-service/readers');
const { expandSheetRangeToContent } = require('../file-service/sheet-range');

const PREVIEW_MAX_ROWS = 2000;
const PREVIEW_MAX_COLUMNS = 200;

const text = (value) => (value === null || value === undefined ? '' : String(value));

function readSourcePreview(filePath, { maxRows = PREVIEW_MAX_ROWS, maxColumns = PREVIEW_MAX_COLUMNS } = {}) {
  let sheetName = '';
  let firstRowNumber = 1;
  let firstColumn = 0;
  let rows;
  // 多读一行，用来判断后面还有没有内容。
  if (path.extname(filePath).toLowerCase() === '.csv') {
    rows = readRows(filePath, { blankrows: true, maxRows: maxRows + 1 });
  } else {
    const workbook = XLSX.readFile(filePath, { sheetRows: maxRows + 1, cellDates: false });
    [sheetName] = workbook.SheetNames;
    const sheet = workbook.Sheets[sheetName];
    if (sheet && sheet['!ref']) {
      // v3.2.37（B161）：与生成调拨单的读取一致，声明的范围小于实际数据时按内容扩展
      expandSheetRangeToContent(sheet);
      const range = XLSX.utils.decode_range(sheet['!ref']);
      firstRowNumber = range.s.r + 1;
      firstColumn = range.s.c;
      rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '', blankrows: true });
    } else rows = [];
  }
  const truncatedRows = rows.length > maxRows;
  const visible = rows.slice(0, maxRows);
  const width = visible.reduce((max, row) => Math.max(max, row.length), 0);
  const columnCount = Math.min(width, maxColumns);
  return {
    sheetName,
    firstRowNumber,
    columns: Array.from({ length: columnCount }, (_unused, index) => XLSX.utils.encode_col(firstColumn + index)),
    rows: visible.map((row) => Array.from({ length: columnCount }, (_unused, index) => text(row[index]))),
    truncatedRows,
    truncatedColumns: width > maxColumns
  };
}

// 生成调拨单只读第一个工作表（同网银账单）。其余工作表有内容时返回 { readSheet, names }，没有则返回 null。
//   整表读取、不限行数：限了行数时，内容从更靠后的行才开始的工作表会读成空的。sheetStubs：没有计算结果的公式也算内容。
function listUnreadSheets(filePath, sheetNames) {
  if (!Array.isArray(sheetNames) || sheetNames.length < 2) return null;
  const [readSheet, ...others] = sheetNames;
  const workbook = XLSX.readFile(filePath, { sheets: others, cellDates: false, sheetStubs: true });
  const names = others.filter((name) => Object.entries(workbook.Sheets[name] || {})
    .some(([address, cell]) => !address.startsWith('!') && (cell.f !== undefined || normalizeCell(cell.v) !== '')));
  return names.length ? { readSheet, names } : null;
}

module.exports = { PREVIEW_MAX_ROWS, listUnreadSheets, readSourcePreview };
