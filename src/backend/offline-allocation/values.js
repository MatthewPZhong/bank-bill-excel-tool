'use strict';

// 线下调拨单制作：日期与金额的取值规整（纯函数）。金额按十进制文本处理，不经浮点运算。

const { normalizeCell } = require('../file-service/common');
const { normalizeDateExportValue } = require('../file-service/normalizers');

// Excel 的数值只保留 15 位有效数字，超过的金额写进单元格再读回来会变。
const EXCEL_SIGNIFICANT_DIGITS = 15;
// 账单存成数值的金额按 8 位以内小数认。公式、系统换算会在后面留下浮点尾差（1000 − 999.9 = 0.10000000000002274）：
//   离 6 位小数不到 0.00000005 的取到 6 位，离 8 位小数不到 0.000000001 的取到 8 位。
const NUMBER_TAILS = [{ places: 6, limit: '0.00000005' }, { places: 8, limit: '0.000000001' }];
// 有效数字这么少的不会是计算留下的尾差（0.0000000000001、0.012345678901），原样采用。
const SHORT_DIGITS = 12;
const AMOUNT_PROBLEM = Object.freeze({ INVALID: 'invalid', PRECISION: 'precision' });

function expandExponent(text) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?e([+-]?\d+)$/i.exec(text);
  if (!match || !(match[2] || match[3])) return text;
  const [, sign, integer, fraction = '', exponent] = match;
  const digits = integer + fraction;
  const point = integer.length + Number(exponent);
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

// 去前导零、末尾零后的十进制文本；不是普通十进制写法时返回空串。
function canonicalDecimal(text) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(String(text));
  if (!match || !(match[2] || match[3])) return '';
  const integer = (match[2] || '0').replace(/^0+(?=\d)/, '');
  const fraction = (match[3] || '').replace(/0+$/, '');
  const body = fraction ? `${integer}.${fraction}` : integer;
  return match[1] === '-' && body !== '0' ? `-${body}` : body;
}

function significantDigits(decimal) {
  return decimal.replace(/[-.]/g, '').replace(/^0+/, '').replace(/0+$/, '').length;
}

function excelExactDecimal(decimal) {
  return significantDigits(decimal) <= EXCEL_SIGNIFICANT_DIGITS && canonicalDecimal(expandExponent(String(Number(decimal)))) === decimal;
}

const placesOf = (decimal) => (decimal.split('.')[1] || '').length;
// 十进制文本 → 以 10^-scale 为单位的整数。
const scaledInteger = (decimal, scale) => BigInt(decimal.replace('.', '') + '0'.repeat(scale - placesOf(decimal)));

// 以下两个都逐位计算，不经浮点运算：阈值附近的浮点误差会把该拦的放过去。
function differsLessThan(left, right, limit) {
  const scale = Math.max(placesOf(left), placesOf(right), placesOf(limit));
  const difference = scaledInteger(left, scale) - scaledInteger(right, scale);
  return (difference < 0n ? -difference : difference) < scaledInteger(limit, scale);
}

function roundDecimal(decimal, places) {
  if (placesOf(decimal) <= places) return decimal;
  const negative = decimal.startsWith('-');
  const body = negative ? decimal.slice(1) : decimal;
  const unit = 10n ** BigInt(placesOf(body) - places);
  const digits = ((scaledInteger(body, placesOf(body)) + unit / 2n) / unit).toString().padStart(places + 1, '0');
  return canonicalDecimal(`${negative ? '-' : ''}${digits.slice(0, -places)}.${digits.slice(-places)}`);
}

// 十进制文本去掉浮点尾差；本来就有 16 位以上有效数字的（123456789.1234567、99999999999999.98）返回空串，由调用方拦下，不悄悄取整。
function withoutTail(decimal) {
  const digits = significantDigits(decimal);
  if (digits <= SHORT_DIGITS) return decimal;
  for (const { places, limit } of NUMBER_TAILS) {
    const rounded = roundDecimal(decimal, places);
    if (significantDigits(rounded) <= EXCEL_SIGNIFICANT_DIGITS && differsLessThan(decimal, rounded, limit)) return rounded;
  }
  return digits <= EXCEL_SIGNIFICANT_DIGITS ? decimal : '';
}

const decimalOfNumber = (number) => withoutTail(canonicalDecimal(expandExponent(String(number))));

// 文件里写的十进制原文读成数值后，取到的金额与按原文取的不同（1234567890.0000001 读成 1234567890）。
function losesDigits(literal, number) {
  return !Number.isFinite(number) || withoutTail(literal) !== decimalOfNumber(number);
}

// 千分位：西式 1,234,567 与印度式 12,34,567 都收；逗号当小数点的欧式写法（1.234,56）不收，由调用方提示。
const PLAIN_NUMBER = /^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})?(?:\.\d*)?$/;
// 首尾的币种代码或货币符号（USD 1,234.56、$1,234.56、S$1,234.56、1,234.56 USD）。字母只认币种代码和货币符号前的地区缩写，
//   其他字母（FEE 100、ABC123）可能是费用标签或业务编号，不当成金额。
const LEADING_UNIT = /^([A-Za-z]*)\s*(\p{Sc}?)\s*([^A-Za-z\s].*)$/u;
const TRAILING_UNIT = /^(.*[^A-Za-z\s\p{Sc}])\s*([A-Za-z]*)\s*(\p{Sc}?)$/u;
const SYMBOL_PREFIXES = new Set(['US', 'HK', 'NT', 'NZ', 'CA', 'AU', 'SG', 'MX', 'A', 'C', 'R', 'S', 'RMB']);

function stripCurrencyUnit(body, currencyCodes) {
  const isCode = (letters) => letters.toUpperCase() === 'RMB' || currencyCodes.has(letters.toUpperCase());
  const isUnit = (letters, symbol) => !letters || isCode(letters) || (symbol && SYMBOL_PREFIXES.has(letters.toUpperCase()));
  const leading = LEADING_UNIT.exec(body);
  if (leading && (leading[1] || leading[2])) return isUnit(leading[1], leading[2]) ? leading[3] : null;
  const trailing = TRAILING_UNIT.exec(body);
  if (trailing && (trailing[2] || trailing[3])) return isUnit(trailing[2], trailing[3]) ? trailing[1] : null;
  return body;
}

// 金额单元格 → { ok, value: 十进制文本 }；空白为 { ok: true, value: '' }；认不出时 { ok: false, problem }。
//   currencyCodes：币种映射表里的代码（大写）。
function parseAmount(raw, { currencyCodes = new Set() } = {}) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { ok: false, problem: AMOUNT_PROBLEM.INVALID };
    const value = Number.isInteger(raw) && !Number.isSafeInteger(raw) ? '' : decimalOfNumber(raw);
    return value && excelExactDecimal(value) ? { ok: true, value } : { ok: false, problem: AMOUNT_PROBLEM.PRECISION };
  }
  const text = normalizeCell(raw).replace(/[\u00A0\u202F]/g, ' ').replace(/，/g, ',');
  if (!text) return { ok: true, value: '' };
  let body = text;
  let negative = false;
  let signTaken = false;
  // 括号表示负数；符号在前（-100）或在后（100-）。括号里又带符号、或出现两个符号：意思不明，不猜。
  const takeSign = () => {
    const bracketed = /^\((.+)\)$/.exec(body) || /^（(.+)）$/.exec(body);
    if (bracketed) {
      if (signTaken) return false;
      signTaken = true;
      negative = true;
      body = bracketed[1].trim();
    }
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
  const unitless = stripCurrencyUnit(body, currencyCodes);
  if (unitless === null) return invalid;
  if (unitless !== body) {
    body = unitless.trim();
    if (!takeSign()) return invalid;
  }
  if (!/\d/.test(body) || !PLAIN_NUMBER.test(body)) return invalid;
  const digits = body.replaceAll(',', '').replace(/\.$/, '');
  const value = canonicalDecimal(`${negative ? '-' : ''}${digits.startsWith('.') ? `0${digits}` : digits}`);
  return value && excelExactDecimal(value) ? { ok: true, value } : { ok: false, problem: AMOUNT_PROBLEM.PRECISION };
}

// 时间后面的时区：常见缩写，或 +08:00 一类的时差（时差不超过 14 小时）。其他字母（12:30 OUT）是业务内容，不当成时区。
const TIME_ZONES = ['UTC', 'GMT', 'SGT', 'HKT', 'CST', 'CDT', 'EST', 'EDT', 'MST', 'MDT', 'PST', 'PDT', 'BST', 'WET', 'WEST', 'CET', 'CEST', 'EET', 'EEST',
  'MSK', 'TRT', 'GST', 'PKT', 'IST', 'ICT', 'WIB', 'MYT', 'PHT', 'JST', 'KST', 'AWST', 'ACST', 'AEST', 'AEDT', 'NZST', 'NZDT'].join('|');
const UTC_OFFSET = '[+-](?:(?:0?\\d|1[0-3])(?::?[0-5]\\d)?|14(?::?00)?)';
const TIME = '(\\d{1,2})[:.](\\d{2})(?:[:.](\\d{2})(?:\\.\\d+)?)?(?:\\s*([AaPp][Mm]))?';
const ZONE = `(?:\\s*\\(?(?:Z|(?:${TIME_ZONES})(?:\\s*${UTC_OFFSET})?|${UTC_OFFSET})\\)?)?`;
const DATE_AND_TIME = new RegExp(`^(.*?\\S)(?:[Tt]|\\s*[,，]\\s*|\\s+)${TIME}${ZONE}$`);
const DASHED_DATE_AND_TIME = new RegExp(`^(\\d{4}-\\d{1,2}-\\d{1,2})-${TIME}${ZONE}$`);

// 去掉日期后面一段完整、有效的时分秒（可带 AM/PM 与时区）。时间或时差无效、时间后面还有别的内容（第二段时间、另一个日期等）时
//   原样返回，其中的冒号留在文字里，由 parseDateText 按认不出处理。
function dateWithoutTime(value) {
  const text = normalizeCell(value);
  const match = DATE_AND_TIME.exec(text) || DASHED_DATE_AND_TIME.exec(text);
  if (!match) return text;
  const [, date, hour, minute, second = '0', half] = match;
  const hourValid = half ? Number(hour) >= 1 && Number(hour) <= 12 : Number(hour) <= 23;
  return hourValid && Number(minute) <= 59 && Number(second) <= 59 ? date : text;
}

// 日期 → YYYY-MM-DD；认不出时返回空串。带时分秒的只取日期部分；不存在的日期不滚到下个月（不回退到 JavaScript Date）。
function parseDateText(text, { dateFormat = 'auto', excelDateSystem = '1900' } = {}) {
  const candidate = dateWithoutTime(text);
  // 还留着时间的：时间或时差无效，或有第二段时间，意思不明，不再往下去（后面的解析会宽松地再去一次）。
  if (/\d\s*:\s*\d/.test(candidate) || dateWithoutTime(candidate) !== candidate) return '';
  const { date } = normalizeDateExportValue(candidate, { dateParseOrder: dateFormat, excelDateSystem, looseFallback: false });
  if (!date) return '';
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 年份在后的分隔写法里日、月的先后：'DMY' / 'MDY'（有一个数大于 12，只能这样读），'either'（两种都读得通），''（不涉及先后）。
function dateOrderOf(text) {
  const match = /^(\d{1,2})[-/.](\d{1,2})[-/.](?:\d{4}|\d{2})$/.exec(dateWithoutTime(text));
  if (!match) return '';
  const [first, second] = [Number(match[1]), Number(match[2])];
  if (first === second) return '';
  if (first > 12) return 'DMY';
  return second > 12 ? 'MDY' : 'either';
}

// 年份在后的八位数字日期（09012026）：一律按日在前读，不受模板的日期格式影响；月在前也读得通时返回 true。
function isAmbiguousEightDigitDate(text) {
  const match = /^(\d{2})(\d{2})(?:19|20)\d{2}$/.exec(dateWithoutTime(text));
  return Boolean(match) && match[1] !== match[2] && Number(match[1]) <= 12 && Number(match[2]) <= 12;
}

// 带时分秒的 Excel 日期序号（46374.5）取日期部分，范围同网银账单映射。
function dateCellText(value, { textInferredValues = false } = {}) {
  if (!textInferredValues && typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)
    && value > 365 && value < 200000) {
    return String(Math.floor(value));
  }
  return normalizeCell(value);
}

// Excel 里单独的时间（12:00 存成 0.5）。
const isTimeOfDay = (value, { textInferredValues = false } = {}) => !textInferredValues && typeof value === 'number' && value >= 0 && value < 1;

// 币种映射表里的代码（大写），认金额首尾的币种、核对币种列都用它。
const currencyCodesOf = (currencyMappings) => new Set(currencyMappings.map((item) => normalizeCell(item.englishCode).toUpperCase()).filter(Boolean));

module.exports = {
  AMOUNT_PROBLEM, canonicalDecimal, currencyCodesOf, dateCellText, dateOrderOf, excelExactDecimal, expandExponent, isAmbiguousEightDigitDate,
  isTimeOfDay, losesDigits, parseAmount, parseDateText
};
