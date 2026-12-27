'use strict';

// 平盘资金性质校验·比较用的币种、金额与流水的检索列（🔴 资金口径）。只用来比较，表里的原值不改。
const { textOf, amountOf, dayOf, sameDataValue } = require('../cells');
const { absoluteDecimal, addCanonicalDecimals, compareCanonicalDecimals } = require('../../../main-process/financial-decimal');
const { DIRECTION } = require('./fund-types');
const { B, MERGED_MARK } = require('./definitions');

// CNY 与 CNH 按相同币种算（spec D12），不分大小写。
function currencyKey(value) {
  const code = String(value ?? '').trim().toUpperCase();
  return code === 'CNH' ? 'CNY' : code;
}

const SIGNIFICANT_DIGITS = 15;
// 规范十进制文本取 15 位有效数字（四舍五入）。
function roundSignificant(text) {
  const negative = text.startsWith('-');
  const [integerPart, fractionPart = ''] = (negative ? text.slice(1) : text).split('.');
  const digits = `${integerPart}${fractionPart}`;
  const start = digits.search(/[1-9]/);
  if (start < 0 || digits.length - start <= SIGNIFICANT_DIGITS) return text;
  const keep = start + SIGNIFICANT_DIGITS;
  const rounded = String(BigInt(digits.slice(0, keep)) + (digits[keep] >= '5' ? 1n : 0n)).padStart(keep, '0');
  const point = integerPart.length + (rounded.length - keep);
  const padded = rounded.padEnd(point, '0').padEnd(digits.length + (rounded.length - keep), '0');
  const integer = padded.slice(0, point).replace(/^0+(?=\d)/, '');
  const fraction = padded.slice(point).replace(/0+$/, '');
  return `${negative ? '-' : ''}${integer || '0'}${fraction ? `.${fraction}` : ''}`;
}
// 比较用的金额：规范十进制文本，不经浮点；空、认不出为 null。
// 数值单元格先取 15 位有效数字（spec I13）：Excel 只保证 15 位，用 Excel 另存过的文件会把 1.1 存成 1.1000000000000001。
// 写成文本的数字按所写的全部数位比。
function comparableAmount(stored) {
  const text = amountOf(stored);
  return text === null || typeof stored === 'string' ? text : roundSignificant(text);
}
// 判断两行内容是不是一样时用的值：金额按上面的口径比，其余同 cells.js sameDataValue。type：'amount' | 'date' | ''。
const comparableValue = (stored, type) => (type === 'amount' ? comparableAmount(stored) : null) ?? sameDataValue(stored, type);
const isZero = (amount) => amount === '0';
const absolute = (amount) => (amount === null ? null : absoluteDecimal(amount));
const sumAmounts = (amounts) => amounts.reduce((total, amount) => addCanonicalDecimals(total, amount), '0');

// 流水的借贷方向与发生额（绝对值）：借贷两列里一列不为 0、另一列为空或 0。
function directionOf(credit, debit) {
  const blank = (stored) => textOf(stored) === '';
  const creditAmount = comparableAmount(credit);
  const debitAmount = comparableAmount(debit);
  const none = (stored, amount) => blank(stored) || (amount !== null && isZero(amount));
  const has = (amount) => amount !== null && !isZero(amount);
  if (has(creditAmount) && none(debit, debitAmount)) return { direction: DIRECTION.CREDIT, amount: absolute(creditAmount) };
  if (has(debitAmount) && none(credit, creditAmount)) return { direction: DIRECTION.DEBIT, amount: absolute(debitAmount) };
  return { direction: has(debitAmount) ? DIRECTION.DEBIT_ONLY_KNOWN : DIRECTION.UNKNOWN, amount: null };
}
// 流水的检索列。amountWithFee：发生额 + Extra Fee。没有手续费（空或 0）时为 null；有手续费却不能用（认不出，或加上后为负）时为空文本，这一行的金额不能比（spec D5）。
function bankColumns(cells) {
  const { direction, amount } = directionOf(cells[B.credit], cells[B.debit]);
  const fee = comparableAmount(cells[B.extraFee]);
  let amountWithFee = null;
  if (amount !== null && textOf(cells[B.extraFee]) !== '' && !(fee !== null && isZero(fee))) {
    const total = fee === null ? null : addCanonicalDecimals(amount, fee);
    amountWithFee = total !== null && compareCanonicalDecimals(total, '0') >= 0 ? total : '';
  }
  return {
    channel: textOf(cells[B.channel]), region: textOf(cells[B.region]), fundType: textOf(cells[B.fundType]), direction,
    currency: currencyKey(textOf(cells[B.currency])), currencyText: textOf(cells[B.currency]), amount, amountWithFee, reconId: textOf(cells[B.reconId]), orderNo: textOf(cells[B.orderNo]),
    customerRef: textOf(cells[B.customerRef]), merchantId: textOf(cells[B.merchantId]), bizId: textOf(cells[B.bizId]), fxChannel: textOf(cells[B.fxChannel]),
    billDate: dayOf(cells[B.billDate]), valueDate: dayOf(cells[B.valueDate]), merged: textOf(cells[B.mergeStatus]).includes(MERGED_MARK)
  };
}

module.exports = { currencyKey, roundSignificant, comparableAmount, comparableValue, isZero, absolute, sumAmounts, directionOf, bankColumns };
