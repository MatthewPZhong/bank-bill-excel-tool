'use strict';

// 线下调拨单制作：账单的版面核对——有没有另一段与模板不同的表头、有没有没读取的内容、csv 有没有多出来的列。
//   读取只认与模板完全一致的表头，其后一律按它的列位置取值；另一段表头换了列名或列序时，付款、收款账户会取反。
//   以下的列下标都指行数组 rows 里的下标（从工作表有内容的第一列起算），不是从 A 列起算。

const fs = require('node:fs');

const { isStandaloneSummaryLabel, normalizeCell } = require('../file-service/common');
const { createDecimalSplitCheck, isTailOfSplitAmount, splitAmountParts, unquotedTextAt } = require('../file-service/csv-split-number');

const DECORATION = /^[-–—=_*\s]+$/;

const textOf = (cell) => {
  const text = normalizeCell(cell);
  return DECORATION.test(text) ? '' : text;
};

// 另一段表头：看映射到日期、金额的列。这些列里有认得出的日期或数字，就是交易行；写的是认不出的文字，才像表头。
//   日期列、金额列都写着文字的直接算；只有其中一种的，整行还要没有一个日期或数字，并且写着文字的是金额列，或整行填了一半以上
//   （说明、落款常写在第一列，也就是日期列）。日期、金额都不从账单列取时，按整行没有日期和数字、又含两个以上模板列名判断。
function isForeignHeader(cells, { names, dateColumns, amountColumns, isData }) {
  const keyColumns = [...dateColumns, ...amountColumns];
  if (keyColumns.some((column) => isData(cells[column]))) return false;
  const written = (columns) => columns.some((column) => textOf(cells[column]) !== '');
  if (written(dateColumns) && written(amountColumns)) return true;
  if (keyColumns.length && !written(keyColumns)) return false;
  if (cells.some(isData)) return false;
  if (written(amountColumns)) return true;
  const texts = cells.map(textOf).filter(Boolean);
  return keyColumns.length
    ? texts.length >= Math.max(2, Math.ceil(names.size / 2))
    : new Set(texts.filter((text) => names.has(text))).size >= 2;
}

// rows：工作表从 firstRowNumber 起的逐行读取值；headerRowNumbers：与模板一致的表头行号（升序）；readRowNumbers：读取了的数据行；
// markedRowNumbers：有公式或错误值的行（读取值可能是空白）；endRowNumber：读取停在哪一行（汇总行），没有则不传；firstColumn：模板第一列；isData、isDate：一格是不是日期或数字、是不是日期。
// 返回 { foreignHeaderRows：另一段不同的表头, unreadRows：有内容但没有读取的行 }。
function inspectHeaderLayout({
  rows, firstRowNumber, headerRowNumbers, readRowNumbers, markedRowNumbers = new Set(), endRowNumber = Infinity, templateHeaders, firstColumn, dateColumns, amountColumns, isData, isDate
}) {
  const names = new Set(templateHeaders.filter(Boolean));
  const firstHeader = headerRowNumbers[0];
  const headers = new Set(headerRowNumbers);
  const read = new Set(readRowNumbers);
  const foreignHeaderRows = new Set();
  const unreadRows = [];
  // 第一段表头之前的「一行列名 + 下面有日期和数字的行」：列名过半与模板相同的是另一段账单；其余多为账户摘要，只列出行号。
  let above = null;
  rows.forEach((row, index) => {
    const cells = Array.isArray(row) ? row : [];
    const rowNumber = firstRowNumber + index;
    if (headers.has(rowNumber)) return;
    if (rowNumber > firstHeader) {
      if (rowNumber < endRowNumber && isForeignHeader(cells, { names, dateColumns, amountColumns, isData })) foreignHeaderRows.add(rowNumber);
      const marked = rowNumber > endRowNumber && markedRowNumbers.has(rowNumber);
      if (read.has(rowNumber) || (!marked && !cells.some((cell) => textOf(cell) !== ''))) return;
      // 汇总行本身，以及其后单独的汇总标签，不算没读取的内容；说明里只是带这几个字的（「本月总收入金额调整」）仍算。
      if (rowNumber < endRowNumber || !isStandaloneSummaryLabel(normalizeCell(cells[firstColumn]))) unreadRows.push(rowNumber);
      return;
    }
    const dataCount = cells.filter(isData).length;
    if (!dataCount) {
      const texts = cells.map(textOf).filter(Boolean);
      const sameKind = new Set(texts.filter((text) => names.has(text))).size > Math.max(1, names.size / 2);
      if (sameKind || texts.length >= Math.max(2, Math.min(3, names.size / 2))) above = { rowNumber, sameKind };
    } else if (above && dataCount >= 2 && cells.some(isDate)) {
      if (above.sameKind) foreignHeaderRows.add(above.rowNumber);
      else unreadRows.push(rowNumber);
    }
  });
  return { foreignHeaderRows: [...foreignHeaderRows], unreadRows };
}

// csv 各数据行比表头多出来的列。每行都在末尾多出同样几个空列的，是导出工具习惯性多写的分隔符，不影响取值；
//   各行列数不一、多出来的列有内容、金额列被拆开，或者每一行都有被拆开的数字（多出的列就是这么来的），说明有逗号没加引号，
//   后面的列都错了位。amountColumns、accountColumns：映射到金额、账户的列；金额列先看自己有没有被拆开；
//   其余的列里，拆出来的几格全是账户列的不算（相邻的两个账号 123、456）。
//   行末少写了空列时，拆开后列数可能正好对得上，看不出多列：金额列像被拆开、或金额列与账户列读到的像是前一列被拆开的后半截
//   （余额 1,234.56 → 1 | 234.56），这样的行记在 splitRows 里，只提示。
//   quotedColumns：各行写了引号的列（与 rows 一一对应），它们不会是被逗号拆出来的。
// 返回 { brokenRows: Map<行号, 多出的列数>, splitRows: Set<行号>, trailingColumns: 每行末尾多出的空列数 }。
function inspectCsvColumns({ rows, quotedColumns, firstRowNumber, headerRowNumbers, readRowNumbers, amountColumns, accountColumns, isAmountText }) {
  const rowOf = (rowNumber) => rows[rowNumber - firstRowNumber] || [];
  const lines = readRowNumbers.map((rowNumber) => {
    const cells = rowOf(rowNumber);
    const textAt = unquotedTextAt((column) => cells[column], quotedColumns && quotedColumns[rowNumber - firstRowNumber]);
    return { rowNumber, cells, textAt, extra: cells.length - rowOf(headerRowNumbers.filter((number) => number < rowNumber).at(-1)).length };
  });
  const uniform = new Set(lines.map(({ extra }) => extra)).size === 1;
  const accounts = new Set(accountColumns);
  const allSplit = uniform && lines.every(({ cells, textAt }) => cells.some((_cell, column) => {
    const parts = splitAmountParts(textAt, column, isAmountText);
    return parts > 0 && !Array.from({ length: parts }, (_part, index) => column + index).every((index) => accounts.has(index));
  }));
  const decimalSplit = createDecimalSplitCheck({ amountColumns, isAmountText });
  lines.forEach(({ textAt }) => decimalSplit.add(textAt));
  const allDecimalSplit = decimalSplit.isEveryRowSplit();
  const isSplit = ({ textAt }) => allDecimalSplit || amountColumns.some((column) => splitAmountParts(textAt, column, isAmountText) > 0);
  const isShifted = ({ textAt }) => amountColumns.some((column) => isTailOfSplitAmount(textAt, column, isAmountText))
    || accountColumns.some((column) => column > 0 && !accounts.has(column - 1) && splitAmountParts(textAt, column - 1, isAmountText) > 0);
  const broken = lines.filter((line) => line.extra > 0 && (
    !uniform || allSplit || isSplit(line) || line.cells.slice(-line.extra).some((cell) => normalizeCell(cell) !== '')
  ));
  return {
    brokenRows: new Map(broken.map(({ rowNumber, extra }) => [rowNumber, extra])),
    splitRows: new Set(lines.filter((line) => line.extra <= 0 && (isSplit(line) || isShifted(line))).map(({ rowNumber }) => rowNumber)),
    trailingColumns: uniform && !broken.length ? Math.max(0, lines[0].extra) : 0
  };
}

// 扩展名是 .xls、内容却是逗号分隔的文本：SheetJS 会把各行补成一样宽，看不出没加引号的千分位多拆出了一列。
//   分隔符的判断与 SheetJS 相同：sep= 声明优先，否则取开头 1024 个字符里引号外最多的一种，一样多时逗号优先。
//   带 UTF-8 BOM 的按 UTF-8 解码后再数，其余按单字节；引号外一个分隔符都没有时按逗号。
function isCommaSeparatedText(filePath) {
  const content = fs.readFileSync(filePath);
  const hasBom = content[0] === 0xEF && content[1] === 0xBB && content[2] === 0xBF;
  const text = content.subarray(hasBom ? 3 : 0).toString(hasBom ? 'utf8' : 'latin1');
  if (/^\s*</.test(text)) return false;
  if (text.startsWith('sep=')) return text[4] === ',';
  const unquoted = text.slice(0, 1024).split('"').filter((_part, index) => index % 2 === 0).join('');
  const count = (separator) => unquoted.split(separator).length - 1;
  return text.includes(',') && ['\t', ';', '|'].every((separator) => count(',') >= count(separator));
}

module.exports = { inspectCsvColumns, inspectHeaderLayout, isCommaSeparatedText };
