const { createHash } = require('node:crypto');
const { normalizeCell } = require('./common');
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

// rows[0] 为表头，rowNumbers 与 rows 对应（缺省为所在位置）。amountsByRow：各行算出的收支（见 collectRowAmounts），一起算进指纹：
//   指纹相同的两行收支一定相同，与银行用哪一列表示收支方向、各列怎么排、哪几列略过不比都无关 ⚠️ 资金口径
//   ordinalColumns：序号列，只看有没有内容，不看是几；ignoredColumns：不算交易内容的列
function digestSourceRows({ rows, rowNumbers = [], amountsByRow = new Map(), ordinalColumns = [], ignoredColumns = [] }) {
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
    createHash('sha256').update(JSON.stringify([amountsByRow.get(rowNumberAt(index)) || [], cells])).digest()
      .copy(digests, rowNumberAt(index) * ROW_DIGEST_BYTES, 0, ROW_DIGEST_BYTES);
  }
  return digests;
}

function readRowDigest(digests, rowNumber) {
  return digests.readBigUInt64BE(rowNumber * ROW_DIGEST_BYTES);
}

// 各源行算出的收支：Map（源行号 → [[收入, 支出], …]，拆分成几行的依次列出），没有收支的行不记
function collectRowAmounts(mappedRows) {
  const columns = ['Credit Amount', 'Debit Amount'].map((field) => mappedRows[0].indexOf(field));
  const amountsByRow = new Map();
  mappedRows.rowMetas.forEach(({ sourceRowNumber }, index) => {
    const amounts = columns.map((column) => normalizeCell(mappedRows[index + 1][column]));
    if (amounts.every((amount) => isZeroOrBlankAmount(amount))) return;
    if (!amountsByRow.has(sourceRowNumber)) amountsByRow.set(sourceRowNumber, []);
    amountsByRow.get(sourceRowNumber).push(amounts);
  });
  return amountsByRow;
}

// 一份文件里各源行的指纹。sourceRows 为表头以下的全部行，判断序号列用；rows 为其中进入映射的行（去掉「过滤账单」过滤掉的，回填的已
//   填上）；headerBreaks 为后面各段表头的行号。outsideCells：模板表头范围以外的单元格（readers.js includeOutsideCells），接在后面一起
//   算——两笔只在模板没有取的流水号上不同，也不是同一笔。stateColumns：「存在Pending账单」的状态列，同一天重新下载后只是状态变了，
//   仍是同一笔
function digestMappedSourceRows({
  mappedRows, rows, rowNumbers, sourceRows, sourceRowNumbers, headerBreaks, outsideCells, keepColumns, stateColumns
}) {
  const withOutsideCells = (cells, rowNumber) => {
    const outside = outsideCells && outsideCells.get(rowNumber);
    return outside ? cells.concat(outside) : cells;
  };
  const amountsByRow = collectRowAmounts(mappedRows);
  let segment = 0;
  const segments = sourceRowNumbers.map((rowNumber) => {
    while (headerBreaks[segment] < rowNumber) segment += 1;
    return segment;
  });
  const ordinalColumns = findOrdinalColumns(sourceRows.map((cells, index) => withOutsideCells(cells, sourceRowNumbers[index])), {
    keepColumns,
    segments,
    isTransaction: (index) => amountsByRow.has(sourceRowNumbers[index])
  });
  return digestSourceRows({
    rows: rows.map((cells, index) => withOutsideCells(cells, rowNumbers[index])),
    rowNumbers,
    amountsByRow,
    ordinalColumns,
    ignoredColumns: stateColumns
  });
}

module.exports = { digestMappedSourceRows, digestSourceRows, findOrdinalColumns, readRowDigest };
