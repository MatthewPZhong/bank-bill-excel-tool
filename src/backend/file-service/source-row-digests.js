const { createHash } = require('node:crypto');
const { normalizeCell } = require('./common');
const { hasReplacementCharacter } = require('./csv-encoding');
const { isZeroOrBlankAmount } = require('./normalizers');

// 账单源行的内容指纹（v3.2.38，spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md §2）：余额记录据此判断当天已有余额
//   用到的那几行，这次的文件里有没有（statement-balance-sources.js）。第 n 行的指纹放在 n × 8 字节处，n 为源行号。
const ROW_DIGEST_BYTES = 8;

// 序号列：从 1 起逐行加一，或倒着数到 1；有几段表头时每段可以各自从 1 起。同一笔交易在银行重新下载的账单里序号会变，
//   不算交易内容。空格略过；第一个有内容的格不是正整数、有收支的行里是别的内容（流水号 1、T100）、或有序号的行不到一半时不算。
//   segments：各行属于第几段表头；isTransaction(index)：该行有没有收支
function isOrdinalColumn(rows, column, { segments, isTransaction }) {
  let ascending = true;
  let descending = true;
  let previous = 0;
  let previousIndex = 0;
  let count = 0;
  for (let index = 1; index < rows.length; index += 1) {
    const text = normalizeCell(rows[index] && rows[index][column]);
    if (text === '') continue;
    if (!/^0*[1-9]\d{0,6}$/.test(text)) {
      if (!count || isTransaction(index)) return false;
      continue;
    }
    const value = Number(text);
    const isNewSegment = segments[index] !== segments[previousIndex];
    ascending = ascending && (value === previous + 1 || (value === 1 && isNewSegment));
    descending = descending && (!count || value === previous - 1 || (previous === 1 && isNewSegment));
    if (!ascending && !descending) return false;
    previous = value;
    previousIndex = index;
    count += 1;
  }
  return count > 0 && count * 2 >= rows.length - 1 && (ascending || previous === 1);
}

// rows[0] 为表头（没有列名的列也看）。keepColumns：不能当成序号略过的列（发生额、余额取值的列：只有一笔 1 元的账单看起来也像序号）
function findOrdinalColumns(rows, { keepColumns = new Set(), segments = [], isTransaction = () => false } = {}) {
  const width = rows.reduce((widest, row) => Math.max(widest, Array.isArray(row) ? row.length : 0), 0);
  return Array.from({ length: width }, (_item, column) => column)
    .filter((column) => !keepColumns.has(column) && isOrdinalColumn(rows, column, { segments, isTransaction }));
}

// 各行单元格的指纹。rows[0] 为表头，rowNumbers 与 rows 对应（缺省为所在位置）。ordinalColumns：序号列，只看有没有内容，不看是几；
//   ignoredColumns：不算交易内容的列
function digestSourceRows({ rows, rowNumbers = [], ordinalColumns = [], ignoredColumns = [] }) {
  const ordinals = new Set(ordinalColumns);
  const ignored = new Set(ignoredColumns);
  const rowNumberAt = (index) => rowNumbers[index] || index + 1;
  let lastRowNumber = 0;
  for (let index = 1; index < rows.length; index += 1) lastRowNumber = Math.max(lastRowNumber, rowNumberAt(index));
  const digests = Buffer.alloc((lastRowNumber + 1) * ROW_DIGEST_BYTES);
  for (let index = 1; index < rows.length; index += 1) {
    const cells = Array.from(rows[index] || [], (value, column) => {
      const text = ignored.has(column) ? '' : normalizeCell(value);
      return text && ordinals.has(column) ? 0 : text;
    });
    while (cells.length && cells[cells.length - 1] === '') cells.pop();
    createHash('sha256').update(JSON.stringify(cells)).digest()
      .copy(digests, rowNumberAt(index) * ROW_DIGEST_BYTES, 0, ROW_DIGEST_BYTES);
  }
  return digests;
}

// 源行在某个账户某一天的指纹：单元格的指纹合上它那天计入的收支 amounts（[[收入, 支出], …]，拆分成几行的依次列出）。
//   指纹相同的两行收支一定相同，与银行用哪一列表示收支方向、各列怎么排、哪几列略过不比都无关 ⚠️ 资金口径
function readRowDigest(digests, rowNumber, amounts) {
  const offset = rowNumber * ROW_DIGEST_BYTES;
  return createHash('sha256').update(digests.subarray(offset, offset + ROW_DIGEST_BYTES)).update(JSON.stringify(amounts)).digest()
    .readBigUInt64BE(0);
}

// 有收支的源行：映射结果里收入、支出至少一个不为 0
function collectTransactionRows(mappedRows) {
  const columns = ['Credit Amount', 'Debit Amount'].map((field) => mappedRows[0].indexOf(field));
  return new Set(mappedRows.rowMetas
    .filter((_meta, index) => columns.some((column) => !isZeroOrBlankAmount(normalizeCell(mappedRows[index + 1][column]))))
    .map((meta) => meta.sourceRowNumber));
}

// 一份文件里各源行的指纹。sourceRows 为表头以下的全部行（回填的已填上），判断序号列用；rows 为其中进入映射的行（去掉「过滤账单」
//   过滤掉的）；headerBreaks 为后面各段表头的行号。
//   - outsideCells：模板表头范围以外的单元格（readers.js includeOutsideCells），接在后面一起算——两笔只在模板没有取的流水号上
//     不同，也不是同一笔。
//   - textRows、columnOffset：文本型 .xls 的单元格原文（readers.js readTextWorkbookRows）与模板第一列所在的列，给出时整行用原文：
//     读取库会把写法不同的编号读成同一个数（1E05 与 100000、0012 与 12）。
//   - byteRows：csv 有读不出的文字时，各行的原始字节（readers.js readCsvByteRows）。含有读不出的文字的行整行用它，否则流水号
//     Rあ 与 Rい 读出来一样，不同的两笔会当成同一笔。
//   - stateColumns：「存在Pending账单」的状态列，同一天重新下载后只是状态变了，仍是同一笔
function digestMappedSourceRows({
  mappedRows, rows, rowNumbers, sourceRows, sourceRowNumbers, headerBreaks, outsideCells, textRows, byteRows, columnOffset, keepColumns, stateColumns
}) {
  const allCellsOf = (cells, rowNumber) => {
    const originalCells = (texts) => cells.map((_value, column) => texts[columnOffset + column] || '')
      .concat(texts.slice(0, columnOffset), texts.slice(columnOffset + cells.length));
    const texts = textRows && textRows[rowNumber - 1];
    if (texts) return originalCells(texts);
    const outside = outsideCells && outsideCells.get(rowNumber);
    const allCells = outside ? cells.concat(outside) : cells;
    const bytes = byteRows && allCells.some(hasReplacementCharacter) ? byteRows[rowNumber - 1] : null;
    return bytes ? originalCells(bytes) : allCells;
  };
  const transactionRows = collectTransactionRows(mappedRows);
  let segment = 0;
  const segments = sourceRowNumbers.map((rowNumber) => {
    while (headerBreaks[segment] < rowNumber) segment += 1;
    return segment;
  });
  const ordinalColumns = findOrdinalColumns(sourceRows.map((cells, index) => allCellsOf(cells, sourceRowNumbers[index])), {
    keepColumns,
    segments,
    isTransaction: (index) => transactionRows.has(sourceRowNumbers[index])
  });
  return digestSourceRows({
    rows: rows.map((cells, index) => allCellsOf(cells, rowNumbers[index])),
    rowNumbers,
    ordinalColumns,
    ignoredColumns: stateColumns
  });
}

module.exports = { digestMappedSourceRows, digestSourceRows, findOrdinalColumns, readRowDigest };
