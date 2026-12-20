'use strict';

// 没加引号的数字被逗号拆成几格的识别（线下调拨单、表格文件数据处理共用）。只看写法像不像，是不是真被拆开由调用方结合列数判断。
//   textAt(column)：这一行某一列的内容；isAmountText(text)：拼回去的写法是不是一个金额，由调用方按自己的口径给。
//   原文里写了引号的格不会是被逗号拆出来的（"100","12" 就是两列），textAt 由调用方用 unquotedTextAt 包一层：
//   这样的格给出一个引号，既接不上数字，也不是空白。

const { normalizeCell } = require('./common');

// 15 位有效数字按印度式（12,34,567.89）最多写成 7 段。
const MAX_SPLIT_PARTS = 7;

// 从 column 起的几格是不是一个千分位金额被逗号拆开：两格（1 | 234.56、001 | 234.56）或更多（1 | 234 | 567.89，印度式 12 | 34 | 567.89）。
//   返回拆成几格，不是时为 0。
function splitAmountParts(textAt, column, isAmountText) {
  let next = normalizeCell(textAt(column + 1));
  if (!/^\d{2}/.test(next)) return 0;
  let text = normalizeCell(textAt(column));
  const head = /(?:^|\D)(\d{1,3})$/.exec(text);
  if (!head || Number(head[1]) === 0) return 0;
  for (let parts = 2; parts <= MAX_SPLIT_PARTS; parts += 1) {
    text += `,${next}`;
    if (/^\d{3}(?:\D|$)/.test(next) && isAmountText(text)) return parts;
    if (!/^\d{2,3}$/.test(next)) return 0;
    next = normalizeCell(textAt(column + parts));
  }
  return 0;
}

// 相邻两格像一个小数逗号的金额被拆开时（1234,56 → 1234 | 56；1.234,56 → 1.234 | 56），返回拼回去的写法（1234.56）；不像时为空串。
//   单看一行分不清（后面可能本来就是一列两位数的代码），见 createDecimalSplitCheck。
function splitDecimalText(textAt, column, isAmountText) {
  const [head, tail] = [normalizeCell(textAt(column)), normalizeCell(textAt(column + 1))];
  if (!/(?:^|\D)(?:\d+|\d{1,3}(?:\.\d{3})+)$/.test(head) || /\.\d{1,2}$|\.\d{4,}$/.test(head) || !/^\d{1,2}(?!\d)/.test(tail)) return '';
  const text = `${head.replaceAll('.', '')}.${tail}`;
  return isAmountText(text) ? text : '';
}

// 前一格的数字被拆开、后半截落在 column 这一格：余额 1,234.56 没加引号 → 1 | 234.56，后面的金额列读到 234.56。
//   原来在这一列的金额往后挪了，所以那里还得是金额或空白才算像；后面是币种、账号的，前一格本来就是序号一类的短数字。
function isTailOfSplitAmount(textAt, column, isAmountText) {
  const parts = column > 0 ? splitAmountParts(textAt, column - 1, isAmountText) : 0;
  if (!parts) return false;
  const moved = normalizeCell(textAt(column + parts - 1));
  return moved === '' || isAmountText(moved);
}

// 小数逗号同理：5000,25 与 1234,50 两列 → 5000 | 25 | 1234 | 50，金额列读到 25。挪走的金额自己也要像被拆开，或是空白。
function splitDecimalTailText(textAt, column, isAmountText) {
  if (column === 0 || (normalizeCell(textAt(column + 1)) !== '' && !splitDecimalText(textAt, column + 1, isAmountText))) return '';
  return splitDecimalText(textAt, column - 1, isAmountText);
}

// 逐行累计：每一行都有金额列像小数逗号被拆开，而且不全是零（拼回去以后看：0 | 56 是 0.56，不是零）才算。
function createDecimalSplitCheck({ amountColumns, isAmountText }) {
  let every = amountColumns.length > 0;
  let hasValue = false;
  let rowCount = 0;
  return {
    add(textAt) {
      rowCount += 1;
      if (!every) return;
      const texts = amountColumns
        .map((column) => splitDecimalText(textAt, column, isAmountText) || splitDecimalTailText(textAt, column, isAmountText)).filter(Boolean);
      if (!texts.length) every = false;
      else if (!hasValue) hasValue = texts.some((text) => /[1-9]/.test(text));
    },
    isEveryRowSplit: () => rowCount > 0 && every && hasValue
  };
}

const unquotedTextAt = (textAt, quotedColumns) => (quotedColumns ? (column) => (quotedColumns.includes(column) ? '"' : textAt(column)) : textAt);

module.exports = { createDecimalSplitCheck, isTailOfSplitAmount, splitAmountParts, unquotedTextAt };
