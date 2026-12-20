'use strict';

// v3.2.33：表格文件数据处理——csv 各行的列数核对。
//   csv 没有单元格坐标，各列全靠逗号数出来：金额 1,234.56 没加引号时多拆出一列，从那里起后面的列都错了位，
//   数透把金额加到别的组、分组选错行，行数核对却照样通过。判定与线下调拨单（offline-allocation/header-layout.js）同一思路：
//   - 多出的列里有内容，或各行多出的列数不一样：错位；
//   - 每一行都在末尾多出同样几个空列：导出工具多写的分隔符，照常，运行完成后提醒核对。但这样的行全都像有数字被拆开时，
//     多出的列就是这么来的，也算错位；
//   - 其余的行：像被拆开、拼回去又更说得通的，只计数，由调用方提示。拆开的判断见 file-service/csv-split-number.js。
//   比表头少列的行不参与列数比较。逐行判断，不留原文（文件可能有上千万行）。

const { createSplitNumberCheck } = require('../file-service/csv-split-number');

// 1,234.56、(1,234.56)、-1,234.56、1,234.56-、1,234.56CR、1,234.56 USD。
const AMOUNT_TEXT = /^[-+(]?\d[\d,]*(?:\.\d+)?(?:\s*[-)]|\s*[A-Za-z]{1,3})?$/;
const isAmountText = (text) => AMOUNT_TEXT.test(text);

/**
 * headerWidth：表头行的列数（含没有列名的列）；amountColumns：要当数字用的列（求和字段、格式指定为「数字」的字段）；
 * keyColumns：分组、数透用到的其余列。
 * addRow(cells, rowIndex, quotedColumns)：逐行调用，返回 null，或错位的那一行 { rowIndex, extra }；quotedColumns 为写了引号的列下标（可空）。
 * finish()：全部行看完后调用，返回 { misaligned: null | { extra, rowCount, firstRowIndex, everyRow }, suspected: { rowCount, rowIndex }, trailing }；
 *   misaligned 为多出列的行全都错位（everyRow：没有比表头少列的行，每一行都是），suspected 为像被拆开的行数与其中第一行，
 *   trailing 为每行末尾统一多出、按多余分隔符处理的空列数。
 */
function createCsvShapeCheck({ headerWidth, amountColumns, keyColumns = [] }) {
  const isFilled = (cell) => String(cell.rawLexicalValue == null ? '' : cell.rawLexicalValue).trim() !== '';
  let reference = null; // 第一个不比表头少列的数据行
  let rowCount = 0;
  let extraRowCount = 0;
  const splits = createSplitNumberCheck({ amountColumns, relevantColumns: [...new Set([...amountColumns, ...keyColumns])], isAmountText });

  return {
    addRow(cells, rowIndex, quotedColumns = null) {
      const extra = cells.length - headerWidth;
      rowCount += 1;
      if (extra > 0) extraRowCount += 1;
      if (extra > 0 && cells.slice(headerWidth).some(isFilled)) return { rowIndex, extra };
      if (extra >= 0) {
        if (!reference) reference = { rowIndex, extra };
        // 两行多出的列数不同：多得更多的那一行是错位的。
        else if (extra !== reference.extra) return extra > reference.extra ? { rowIndex, extra } : reference;
      }
      splits.add(cells.map((cell) => (cell ? cell.rawLexicalValue : '')), quotedColumns, rowIndex, headerWidth);
      return null;
    },
    finish() {
      const extra = reference ? Math.max(0, reference.extra) : 0;
      const { everyExtraRowSplit, suspected } = splits.finish();
      if (extra > 0 && everyExtraRowSplit) {
        return {
          misaligned: { extra, rowCount: extraRowCount, firstRowIndex: reference.rowIndex, everyRow: extraRowCount === rowCount },
          suspected: { rowCount: 0, rowIndex: 0 },
          trailing: 0
        };
      }
      return { misaligned: null, suspected: { rowCount: suspected.rowCount, rowIndex: suspected.rowIndex }, trailing: extra };
    }
  };
}

module.exports = { createCsvShapeCheck };
