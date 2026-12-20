'use strict';

// v3.2.33：表格文件数据处理——csv 各行的列数核对。
//   csv 没有单元格坐标，各列全靠逗号数出来：金额 1,234.56 没加引号时多拆出一列，从那里起后面的列都错了位，
//   数透把金额加到别的组、分组选错行，行数核对却照样通过。判定与线下调拨单（offline-allocation/header-layout.js）同一思路：
//   - 多出的列里有内容，或各行多出的列数不一样：错位；
//   - 每一行都在末尾多出同样几个空列：导出工具多写的分隔符，照常。但每一行都有像被拆开的数字时，多出的列就是这么来的，也算错位；
//   - 行末省略了空列时，拆开后列数可能正好对得上：金额列像被拆开的行只计数，由调用方提示。
//   比表头少列的行不参与列数比较。逐行判断，不留原文（文件可能有上千万行）。

const { isSplitDecimal, splitAmountParts } = require('../file-service/csv-split-number');

// 1,234.56、(1,234.56)、-1,234.56、1,234.56-、1,234.56CR、1,234.56 USD。
const AMOUNT_TEXT = /^[-+(]?\d[\d,]*(?:\.\d+)?(?:\s*[-)]|\s*[A-Za-z]{1,3})?$/;
const isAmountText = (text) => AMOUNT_TEXT.test(text);

/**
 * headerWidth：表头行的列数（含没有列名的列）；amountColumns：要当数字用的列（求和字段、格式指定为「数字」的字段）。
 * addRow(cells, rowIndex)：逐行调用，返回 null，或错位的那一行 { rowIndex, extra }。
 * finish()：全部行看完后调用，返回 { misaligned: null | { extra }, suspected: { rowCount, rowIndex } }；
 *   misaligned 为每一行都错位，suspected 为列数对得上、但金额列像被拆开的行数与其中第一行。
 */
function createCsvShapeCheck({ headerWidth, amountColumns }) {
  let cells = [];
  const textAt = (column) => (cells[column] ? cells[column].rawLexicalValue : '');
  const isFilled = (cell) => String(cell.rawLexicalValue == null ? '' : cell.rawLexicalValue).trim() !== '';
  let reference = null; // 第一个不比表头少列的数据行
  let everyRowSplit = true;
  let rowCount = 0;
  let firstRowIndex = 0;
  let everyRowDecimal = amountColumns.length > 0;
  let hasNonZeroDecimal = false;
  const suspected = { rowCount: 0, rowIndex: 0 };

  function noteDecimalSplit() {
    const columns = amountColumns.filter((column) => isSplitDecimal(textAt, column, isAmountText));
    if (columns.length === 0) everyRowDecimal = false;
    else if (!hasNonZeroDecimal) hasNonZeroDecimal = columns.some((column) => /[1-9]/.test(textAt(column)));
  }

  return {
    addRow(rowCells, rowIndex) {
      cells = rowCells;
      rowCount += 1;
      if (rowCount === 1) firstRowIndex = rowIndex;
      const extra = cells.length - headerWidth;
      if (extra > 0 && cells.slice(headerWidth).some(isFilled)) return { rowIndex, extra };
      if (extra >= 0) {
        if (!reference) reference = { rowIndex, extra };
        // 两行多出的列数不同：多得更多的那一行是错位的。
        else if (extra !== reference.extra) return extra > reference.extra ? { rowIndex, extra } : reference;
        if (extra > 0 && everyRowSplit) everyRowSplit = cells.some((_cell, column) => splitAmountParts(textAt, column, isAmountText) > 0);
      }
      if (everyRowDecimal) noteDecimalSplit();
      if (amountColumns.some((column) => splitAmountParts(textAt, column, isAmountText) > 0)) {
        if (suspected.rowCount === 0) suspected.rowIndex = rowIndex;
        suspected.rowCount += 1;
      }
      return null;
    },
    finish() {
      cells = [];
      const everyDecimal = rowCount > 0 && everyRowDecimal && hasNonZeroDecimal;
      const extra = reference ? reference.extra : 0;
      return {
        misaligned: extra > 0 && (everyRowSplit || everyDecimal) ? { extra } : null,
        suspected: everyDecimal ? { rowCount, rowIndex: firstRowIndex } : { ...suspected }
      };
    }
  };
}

module.exports = { createCsvShapeCheck };
