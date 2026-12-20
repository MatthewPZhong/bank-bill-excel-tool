'use strict';

// 线下调拨单制作：日期与金额的取值规整（纯函数）。金额按十进制文本处理，不经浮点运算。

const { normalizeCell } = require('../file-service/common');
const { normalizeDateExportValue, stripDateTimeSuffix } = require('../file-service/normalizers');

// Excel 的数值只保留 15 位有效数字，超过的金额写进单元格再读回来会变。
const EXCEL_SIGNIFICANT_DIGITS = 15;
const AMOUNT_MAX_SCALE = 12;
const AMOUNT_PROBLEM = Object.freeze({ INVALID: 'invalid', PRECISION: 'precision' });

function expandExponent(text) {
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(text);
  if (!match) return text;
  const [, sign, integer, fraction = '', exponent] = match;
  const digits = integer + fraction;
  const point = integer.length + Number(exponent);
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

// 去前导零、末尾零后的十进制文本；不是普通十进制写法时返回空串。
function canonicalDecimal(text) {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(String(text));
  if (!match) return '';
  const integer = match[2].replace(/^0+(?=\d)/, '');
  const fraction = (match[3] || '').replace(/0+$/, '');
  const body = fraction ? `${integer}.${fraction}` : integer;
  return match[1] === '-' && body !== '0' ? `-${body}` : body;
}

function significantDigits(decimal) {
  return decimal.replace(/[-.]/g, '').replace(/^0+/, '').replace(/0+$/, '').length;
}

function excelExactDecimal(decimal) {
  const scale = decimal.includes('.') ? decimal.length - decimal.indexOf('.') - 1 : 0;
  return significantDigits(decimal) <= EXCEL_SIGNIFICANT_DIGITS && scale <= AMOUNT_MAX_SCALE
    && canonicalDecimal(expandExponent(String(Number(decimal)))) === decimal;
}

// 千分位：西式 1,234,567 与印度式 12,34,567 都收；逗号当小数点的欧式写法（1.234,56）不收，由调用方提示。
const PLAIN_NUMBER = /^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})?(?:\.\d*)?$/;
// 首尾的币种代码或货币符号（USD 1,234.56、$1,234.56、S$1,234.56、1,234.56 USD）。
const LEADING_UNIT = /^(?:[A-Za-z]{3}(?![A-Za-z])|[A-Za-z]{0,3}\p{Sc})\s*(.+)$/u;
const TRAILING_UNIT = /^(.+?)\s*(?:(?<![A-Za-z])[A-Za-z]{3}|\p{Sc})$/u;

// 金额单元格 → { ok, value: 十进制文本 }；空白为 { ok: true, value: '' }；认不出时 { ok: false, problem }。
//   数值单元格取 15 位有效数字的写法，去掉公式带出的浮点尾差（0.1+0.2 存成 0.30000000000000004）。
function parseAmount(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { ok: false, problem: AMOUNT_PROBLEM.INVALID };
    if (Number.isInteger(raw) && !Number.isSafeInteger(raw)) return { ok: false, problem: AMOUNT_PROBLEM.PRECISION };
    const rounded = Number(raw.toPrecision(EXCEL_SIGNIFICANT_DIGITS));
    // 取整改动的不只是尾差（99999999999999.99 这类 16 位以上的数）：不悄悄取整。
    if (Math.abs(raw - rounded) > 1e-6) return { ok: false, problem: AMOUNT_PROBLEM.PRECISION };
    const value = canonicalDecimal(expandExponent(String(rounded)));
    return excelExactDecimal(value) ? { ok: true, value } : { ok: false, problem: AMOUNT_PROBLEM.PRECISION };
  }
  const text = normalizeCell(raw).replace(/[\u00A0\u202F]/g, ' ').replace(/，/g, ',');
  if (!text) return { ok: true, value: '' };
  let body = text;
  let negative = false;
  const bracketed = /^\((.+)\)$/.exec(body) || /^（(.+)）$/.exec(body);
  if (bracketed) {
    negative = true;
    body = bracketed[1].trim();
  }
  let signTaken = negative;
  // 符号在前（-100）或在后（100-）。括号里又带符号、或出现两个符号：意思不明，不猜。
  const takeSign = () => {
    const leading = /^([+\-−])\s*(.+)$/.exec(body);
    const trailing = leading ? null : /^(.+?)\s*([+\-−])$/.exec(body);
    if (!leading && !trailing) return true;
    if (signTaken) return false;
    signTaken = true;
    negative = (leading ? leading[1] : trailing[2]) !== '+';
    body = leading ? leading[2] : trailing[1];
    return true;
  };
  const invalid = { ok: false, problem: AMOUNT_PROBLEM.INVALID };
  if (!takeSign()) return invalid;
  const unit = LEADING_UNIT.exec(body) || TRAILING_UNIT.exec(body);
  if (unit) {
    body = unit[1].trim();
    if (!takeSign()) return invalid;
  }
  if (!/\d/.test(body) || !PLAIN_NUMBER.test(body)) return invalid;
  const digits = body.replaceAll(',', '').replace(/\.$/, '');
  const value = canonicalDecimal(`${negative ? '-' : ''}${digits.startsWith('.') ? `0${digits}` : digits}`);
  return value && excelExactDecimal(value) ? { ok: true, value } : { ok: false, problem: AMOUNT_PROBLEM.PRECISION };
}

// 日期 → YYYY-MM-DD；认不出时返回空串。带时分秒的只取日期部分；不存在的日期不滚到下个月（不回退到 JavaScript Date）。
function parseDateText(text, { dateFormat = 'auto', excelDateSystem = '1900' } = {}) {
  const candidate = stripDateTimeSuffix(text);
  const { date } = normalizeDateExportValue(candidate, { dateParseOrder: dateFormat, excelDateSystem, looseFallback: false });
  if (!date) return '';
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 年份在后的分隔写法里日、月的先后：'DMY' / 'MDY'（有一个数大于 12，只能这样读），'either'（两种都读得通），''（不涉及先后）。
function dateOrderOf(text) {
  const match = /^(\d{1,2})[-/.](\d{1,2})[-/.](?:\d{4}|\d{2})$/.exec(stripDateTimeSuffix(text));
  if (!match) return '';
  const [first, second] = [Number(match[1]), Number(match[2])];
  if (first === second) return '';
  if (first > 12) return 'DMY';
  return second > 12 ? 'MDY' : 'either';
}

// 带时分秒的 Excel 日期序号（46374.5）取日期部分，范围同网银账单映射。
function dateCellText(value, { textInferredValues = false } = {}) {
  if (!textInferredValues && typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)
    && value > 365 && value < 200000) {
    return String(Math.floor(value));
  }
  return normalizeCell(value);
}

module.exports = { AMOUNT_PROBLEM, canonicalDecimal, dateCellText, dateOrderOf, excelExactDecimal, expandExponent, parseAmount, parseDateText };
