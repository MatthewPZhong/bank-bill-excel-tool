const { createHash } = require('node:crypto');
const { normalizeCell } = require('./common');

// 账单源行的内容指纹（v3.2.38，spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md §2）：余额记录据此判断当天已有余额
//   用到的那几行，这次的文件里有没有（statement-balance-sources.js）。第 n 行的指纹放在 n × 8 字节处，n 为源行号。
const ROW_DIGEST_BYTES = 8;

// 序号列：从 1 起逐行加一，或倒着数到 1；有几段表头时每段可以各自从 1 起。同一笔交易在银行重新下载的账单里序号会变，
//   不算交易内容。空格略过；第一个有内容的格不是正整数、或有序号的行不到一半时不算。
function isOrdinalColumn(rows, column) {
  let ascending = true;
  let descending = true;
  let previous = 0;
  let count = 0;
  for (let index = 1; index < rows.length; index += 1) {
    const text = normalizeCell(rows[index] && rows[index][column]);
    if (text === '') continue;
    if (!/^0*[1-9]\d{0,6}$/.test(text)) {
      if (!count) return false;
      continue;
    }
    const value = Number(text);
    ascending = ascending && (value === 1 || value === previous + 1);
    descending = descending && (!count || previous === 1 || value === previous - 1);
    if (!ascending && !descending) return false;
    previous = value;
    count += 1;
  }
  return count > 0 && count * 2 >= rows.length - 1 && (ascending || previous === 1);
}

// rows[0] 为表头。keepColumns：不能当成序号略过的列（发生额、余额取值的列：只有一笔 1 元的账单看起来也像序号）
function findOrdinalColumns(rows, keepColumns = new Set()) {
  const width = Array.isArray(rows[0]) ? rows[0].length : 0;
  return Array.from({ length: width }, (_item, column) => column)
    .filter((column) => !keepColumns.has(column) && isOrdinalColumn(rows, column));
}

// rows[0] 为表头，rowNumbers 与 rows 对应（缺省为所在位置）。ignoredColumns：不算交易内容的列
function digestSourceRows({ rows, rowNumbers = [], ignoredColumns = [] }) {
  const ignored = new Set(ignoredColumns);
  const rowNumberAt = (index) => rowNumbers[index] || index + 1;
  let lastRowNumber = 0;
  for (let index = 1; index < rows.length; index += 1) lastRowNumber = Math.max(lastRowNumber, rowNumberAt(index));
  const digests = Buffer.alloc((lastRowNumber + 1) * ROW_DIGEST_BYTES);
  for (let index = 1; index < rows.length; index += 1) {
    const cells = Array.from(rows[index] || [], (value, column) => (ignored.has(column) ? '' : normalizeCell(value)));
    while (cells.length && cells[cells.length - 1] === '') cells.pop();
    createHash('sha256').update(JSON.stringify(cells)).digest()
      .copy(digests, rowNumberAt(index) * ROW_DIGEST_BYTES, 0, ROW_DIGEST_BYTES);
  }
  return digests;
}

function readRowDigest(digests, rowNumber) {
  return digests.readBigUInt64BE(rowNumber * ROW_DIGEST_BYTES);
}

module.exports = { digestSourceRows, findOrdinalColumns, readRowDigest };
