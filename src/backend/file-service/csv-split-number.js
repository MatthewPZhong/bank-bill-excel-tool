'use strict';

// 没加引号的数字被逗号拆成几格的识别（线下调拨单、表格文件数据处理共用）。只看写法像不像，是不是真被拆开由调用方结合列数判断。
//   textAt(column)：这一行某一列的内容；isAmountText(text)：拼回去的写法是不是一个金额，由调用方按自己的口径给。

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

// 相邻两格像不像一个小数逗号的金额被拆开（1234,56 → 1234 | 56；1.234,56 → 1.234 | 56）。
//   单看一行分不清（后面可能本来就是一列两位数的代码），调用方要每一行都像才算。
function isSplitDecimal(textAt, column, isAmountText) {
  const [head, tail] = [normalizeCell(textAt(column)), normalizeCell(textAt(column + 1))];
  return /(?:^|\D)(?:\d+|\d{1,3}(?:\.\d{3})+)$/.test(head) && !/\.\d{1,2}$|\.\d{4,}$/.test(head) && /^\d{1,2}(?!\d)/.test(tail)
    && isAmountText(`${head.replaceAll('.', '')}.${tail}`);
}

module.exports = { isSplitDecimal, splitAmountParts };
