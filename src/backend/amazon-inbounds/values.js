'use strict';

// Amazon Inbounds单管理：取值规整与换算（纯函数）。
//   金额、汇率、USD 一律按十进制文本处理，换算用整数运算，不经浮点。

const crypto = require('node:crypto');

const { decimalComparable, gregorianTupleToExcelSerial, parseOoxmlWallClock } = require('../xlsx/number-date');
const {
  BATCH_NUMBER_DIGITS,
  BATCH_NUMBER_MAX,
  FX_RATE_MAX_DECIMALS,
  FX_RATE_MAX_INTEGER_DIGITS,
  LEGACY_BATCH_NUMBER_DIGITS,
  REF_FILE_SUFFIX_DIGITS,
  USD_DECIMALS
} = require('./definitions');

const MONTH_NAMES = Object.freeze(['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']);
const SECONDS_PER_DAY = 86400;
const MILLISECONDS_PER_DAY = SECONDS_PER_DAY * 1000;
// Excel 的数值只保留 15 位有效数字：超过的金额、汇率写进数值单元格后读回来会变。
const EXCEL_SIGNIFICANT_DIGITS = 15;
// 整数、小数部分各自最多 15 位：更大或更小的数写进数值单元格是指数写法，展开后太长，读取时不收。
const EXCEL_DECIMAL_MAX_INTEGER_DIGITS = 15;
const EXCEL_DECIMAL_MAX_SCALE = 15;
const MAX_DECIMAL_TEXT_LENGTH = 64;
const DECIMAL_PROBLEM = Object.freeze({ INVALID: 'invalid', PRECISION: 'precision', RANGE: 'range' });
const pad2 = (value) => String(value).padStart(2, '0');

// 字符串去首尾空格；数值写成不带指数的十进制文本；其余为空串。
function cellText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? numberToDecimalText(value) : '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value).trim();
}

// 指数形式的数字写法展开成普通的十进制写法（1e-7 → 0.0000001），其余原样返回。
function expandExponent(text) {
  const match = text.match(/^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i);
  if (!match) return text;
  const [, sign, integer, fraction = '', exponentText] = match;
  const exponent = Number(exponentText);
  const digits = integer + fraction;
  const pointIndex = integer.length + exponent;
  if (pointIndex <= 0) return `${sign}0.${'0'.repeat(-pointIndex)}${digits}`;
  if (pointIndex >= digits.length) return `${sign}${digits}${'0'.repeat(pointIndex - digits.length)}`;
  return `${sign}${digits.slice(0, pointIndex)}.${digits.slice(pointIndex)}`;
}

// JS 数值的最短十进制写法，指数形式展开。
function numberToDecimalText(value) {
  return expandExponent(String(Object.is(value, -0) ? 0 : value));
}

// 只认不带千分位、不带指数的十进制写法。返回 { negative, digits: BigInt, scale } 或 null。
function parseDecimal(value) {
  const text = cellText(value);
  const match = text.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const fraction = (match[3] || '').replace(/0+$/, '');
  const digits = BigInt(match[2] + fraction);
  return { negative: match[1] === '-' && digits !== 0n, digits, scale: fraction.length };
}

function decimalToText({ negative, digits, scale }) {
  const raw = digits.toString().padStart(scale + 1, '0');
  const integer = raw.slice(0, raw.length - scale);
  const fraction = scale ? raw.slice(raw.length - scale).replace(/0+$/, '') : '';
  const body = fraction ? `${integer}.${fraction}` : integer;
  return negative && digits !== 0n ? `-${body}` : body;
}

// 规整后的十进制文本（去前导零、去末尾零），不是合法数字时返回空串。
function canonicalDecimal(value) {
  const parsed = parseDecimal(value);
  return parsed ? decimalToText(parsed) : '';
}

function decimalsEqual(left, right) {
  const a = canonicalDecimal(left);
  return a !== '' && a === canonicalDecimal(right);
}

// 十进制文本能不能写成 Excel 数值再原样读回来。入库的文本金额、汇率、制单算出的 USD，与读 xlsx 数值单元格用同一个口径：
//   有效数字（去掉前导零与末尾零之后的位数）不超过 15 位，整数、小数部分各不超过 15 位。
//   返回空串表示可以，否则是 DECIMAL_PROBLEM 里的原因。过长的写法直接按超出范围处理，不拿去做大数运算。
function excelDecimalProblem(value) {
  const text = cellText(value);
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(text)) return DECIMAL_PROBLEM.INVALID;
  if (text.length > MAX_DECIMAL_TEXT_LENGTH) return DECIMAL_PROBLEM.RANGE;
  const { digits, scale } = parseDecimal(text);
  const written = digits.toString();
  if (written.replace(/0+$/, '').length > EXCEL_SIGNIFICANT_DIGITS) return DECIMAL_PROBLEM.PRECISION;
  if (scale > EXCEL_DECIMAL_MAX_SCALE || written.length - scale > EXCEL_DECIMAL_MAX_INTEGER_DIGITS) return DECIMAL_PROBLEM.RANGE;
  return '';
}

function isExcelExactDecimal(value) {
  return excelDecimalProblem(value) === '';
}

// xlsx 数值单元格的原文（可能带指数）→ 不带指数的十进制文本，位数与原文一致；不是数字时返回空串。
function decimalLexicalToText(lexical) {
  const text = String(lexical == null ? '' : lexical).trim();
  if (!text || text.length > MAX_DECIMAL_TEXT_LENGTH) return '';
  let plain;
  try {
    plain = decimalComparable(text);
  } catch (_error) {
    return '';
  }
  return typeof plain === 'string' && plain.length <= MAX_DECIMAL_TEXT_LENGTH ? plain : '';
}

// xlsx 数值单元格里的数是不是一个 15 位有效数字以内的十进制数：按 15 位取整后读回来必须还是同一个浮点数。
//   Excel 存文件时常把 1.1 写成 1.1000000000000001（同一个浮点数的 17 位写法），这种照常读成 1.1。
//   不是同一个浮点数的不收：可能是公式带出来的计算尾差（0.1+0.2 存的是 0.30000000000000004），也可能确实写着
//   第 16 位以后的数字（99999999999999.99）。两者分不开——金额大到一定程度后相邻两个浮点数的间隔就超过一分，
//   “只差一两个间隔算尾差”会把后一种悄悄取整入账。
//   原文本身还得是这个浮点数的写法（15、16 或 17 位有效数字，Excel 写 17 位）：比浮点数能表示的更长的原文
//   （500000000000000.01）在转成数值时小数就已经丢了，光比较两个浮点数看不出来。
const FLOAT_WRITTEN_DIGITS = Object.freeze([EXCEL_SIGNIFICANT_DIGITS, 16, 17]);
function numericLexicalLosesPrecision(lexical) {
  const plain = decimalLexicalToText(lexical);
  if (!plain) return false;
  const number = Number(String(lexical).trim());
  if (!Number.isFinite(number) || number === 0) return false;
  if (Number(number.toPrecision(EXCEL_SIGNIFICANT_DIGITS)) !== number) return true;
  const written = canonicalDecimal(plain);
  return !FLOAT_WRITTEN_DIGITS.some((digits) => canonicalDecimal(expandExponent(number.toPrecision(digits))) === written);
}

// xlsx 数值单元格当作金额、汇率读：取这个浮点数的 15 位有效数字写法（1.1000000000000001 → 1.1）。
//   取整会不会改掉数值，由调用方用 numericLexicalLosesPrecision 判断。
function numericLexicalToDecimal(lexical) {
  if (!decimalLexicalToText(lexical)) return '';
  const number = Number(String(lexical).trim());
  if (!Number.isFinite(number)) return '';
  return canonicalDecimal(numberToDecimalText(Number(number.toPrecision(EXCEL_SIGNIFICANT_DIGITS))));
}

// 界面显示用：小数位不足 minDecimals 时补零，超出的不截断、不舍入；grouping 为 true 时整数部分加千分位。
function formatDecimalDisplay(value, minDecimals = 0, { grouping = false } = {}) {
  const text = canonicalDecimal(value);
  if (!text) return cellText(value);
  const negative = text.startsWith('-');
  const [integer, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const shownInteger = grouping ? integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : integer;
  const shownFraction = fraction.padEnd(minDecimals, '0');
  return `${negative ? '-' : ''}${shownInteger}${shownFraction ? `.${shownFraction}` : ''}`;
}

// 汇率：正数，整数部分不超过 9 位，小数不超过 8 位。
function validateFxRate(value) {
  const text = typeof value === 'string' ? value.trim() : cellText(value);
  if (!text) return { ok: false, message: '请输入汇率' };
  const match = text.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return { ok: false, message: '汇率只能是数字，例如 94.598329' };
  if (match[1].replace(/^0+(?=\d)/, '').length > FX_RATE_MAX_INTEGER_DIGITS) return { ok: false, message: '汇率数值过大' };
  if ((match[2] || '').length > FX_RATE_MAX_DECIMALS) {
    return { ok: false, message: `汇率最多 ${FX_RATE_MAX_DECIMALS} 位小数` };
  }
  const problem = excelDecimalProblem(text);
  if (problem === DECIMAL_PROBLEM.PRECISION) return { ok: false, message: `汇率最多 ${EXCEL_SIGNIFICANT_DIGITS} 位有效数字` };
  if (problem) return { ok: false, message: '汇率的写法过长' };
  const parsed = parseDecimal(text);
  if (!parsed || parsed.digits === 0n) return { ok: false, message: '汇率必须大于 0' };
  return { ok: true, fxRate: decimalToText(parsed) };
}

// USD = ROUND(INR ÷ 汇率, 2)，四舍五入、远离 0（与 Excel ROUND 一致）。入参不是合法数字或汇率不为正时返回空串。
function usdFromInr(inrValue, fxRateValue) {
  const inr = parseDecimal(inrValue);
  const fx = parseDecimal(fxRateValue);
  if (!inr || !fx || fx.digits === 0n || fx.negative) return '';
  const numerator = inr.digits * (10n ** BigInt(fx.scale + USD_DECIMALS));
  const denominator = fx.digits * (10n ** BigInt(inr.scale));
  let quotient = numerator / denominator;
  if ((numerator % denominator) * 2n >= denominator) quotient += 1n;
  return decimalToText({ negative: inr.negative, digits: quotient, scale: USD_DECIMALS });
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function validWallClock(tuple) {
  const { year, month, day, hour, minute, second } = tuple;
  if (![year, month, day, hour, minute, second].every(Number.isInteger)) return false;
  if (year < 1900 || year > 9999 || month < 1 || month > 12) return false;
  const monthDays = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > monthDays[month - 1]) return false;
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function wallClockToIso(tuple) {
  return `${String(tuple.year).padStart(4, '0')}-${pad2(tuple.month)}-${pad2(tuple.day)}`
    + `T${pad2(tuple.hour)}:${pad2(tuple.minute)}:${pad2(tuple.second)}`;
}

function isoToWallClock(iso) {
  const match = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const tuple = { year, month, day, hour, minute, second };
  return validWallClock(tuple) ? tuple : null;
}

function to24Hour(hour, meridiem) {
  if (hour < 1 || hour > 12) return -1;
  const upper = meridiem.toUpperCase();
  if (upper === 'AM') return hour === 12 ? 0 : hour;
  return hour === 12 ? 12 : hour + 12;
}

// Approved_On 的文本写法：
//   Sep  5 2026  5:32AM（来源系统导出）、2026/9/5 5:32 AM（关联表显示值）、2026-09-05 05:32[:00]（24 小时）。
function parseApprovedOnText(value) {
  const text = String(value == null ? '' : value).trim().replace(/\s+/g, ' ');
  if (!text) return '';
  let tuple = null;
  let match = text.match(/^([A-Za-z]{3}) (\d{1,2}) (\d{4}) (\d{1,2}):(\d{2})(?::(\d{2}))? ?([AaPp][Mm])$/);
  if (match) {
    const month = MONTH_NAMES.indexOf(match[1].toLowerCase()) + 1;
    tuple = {
      year: Number(match[3]), month, day: Number(match[2]),
      hour: to24Hour(Number(match[4]), match[7]), minute: Number(match[5]), second: Number(match[6] || 0)
    };
  }
  if (!tuple) {
    match = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2}) (\d{1,2}):(\d{2})(?::(\d{2}))? ?([AaPp][Mm])$/);
    if (match) {
      tuple = {
        year: Number(match[1]), month: Number(match[2]), day: Number(match[3]),
        hour: to24Hour(Number(match[4]), match[7]), minute: Number(match[5]), second: Number(match[6] || 0)
      };
    }
  }
  if (!tuple) {
    match = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (match) {
      tuple = {
        year: Number(match[1]), month: Number(match[2]), day: Number(match[3]),
        hour: Number(match[4] || 0), minute: Number(match[5] || 0), second: Number(match[6] || 0)
      };
    }
  }
  return tuple && validWallClock(tuple) ? wallClockToIso(tuple) : '';
}

// 秒以下的取法，日期序号和 ISO 日期单元格共用：先取到毫秒，再四舍五入到秒。
//   同一时刻不管文件里用哪种写法，读出来必须是同一秒（时间参与 7 个业务列的比对，差一秒就成了另一笔）。
//   序号是浮点数，半秒的时刻存成序号后多半不是正好一半，直接取整会偏到下面去；先取到毫秒把这点误差
//   （不到千分之一毫秒）消掉。精确到毫秒以下的时间不在考虑范围内。
function millisecondsToSeconds(milliseconds) {
  return Math.floor((milliseconds + 500) / 1000);
}

// Excel 1900 日期系统的序号 → 墙上时间。序号 60 是 Excel 虚构的 1900-02-29，不认。
function excelSerialToIso(serial) {
  if (typeof serial !== 'number' || !Number.isFinite(serial) || serial < 1 || serial >= 2958466) return '';
  let days = Math.floor(serial);
  let seconds = millisecondsToSeconds(Math.round((serial - days) * MILLISECONDS_PER_DAY));
  if (seconds >= SECONDS_PER_DAY) { days += 1; seconds -= SECONDS_PER_DAY; }
  if (days === 60) return '';
  const epoch = Date.UTC(1899, 11, days > 60 ? 30 : 31);
  const date = new Date(epoch + days * SECONDS_PER_DAY * 1000);
  const tuple = {
    year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
    hour: Math.floor(seconds / 3600), minute: Math.floor((seconds % 3600) / 60), second: seconds % 60
  };
  return validWallClock(tuple) ? wallClockToIso(tuple) : '';
}

// xlsx 日期单元格（t="d"）的 ISO 原文 → 墙上时间：按原文的年月日时分秒取，不经本机时区换算（时区后缀不参与）。
//   秒以下直接看原文的小数位，取法与日期序号相同（millisecondsToSeconds）。
function isoLexicalToIso(lexical) {
  const tuple = parseOoxmlWallClock(String(lexical == null ? '' : lexical));
  if (!tuple) return '';
  const fraction = /^\d+$/.test(tuple.fractionalSecond || '') ? tuple.fractionalSecond : '';
  // 小数位的前 3 位是毫秒，第 4 位决定毫秒的进位。
  const milliseconds = Math.floor((Number(`${fraction}0000`.slice(0, 4)) + 5) / 10);
  const carry = millisecondsToSeconds(milliseconds);
  // 进位可能跨分、跨日、跨年，借日历运算；只用 UTC 字段，与本机时区无关。
  const date = new Date(Date.UTC(tuple.year, tuple.month - 1, tuple.day, tuple.hour, tuple.minute, tuple.second + carry));
  const rounded = {
    year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
    hour: date.getUTCHours(), minute: date.getUTCMinutes(), second: date.getUTCSeconds()
  };
  return validWallClock(rounded) ? wallClockToIso(rounded) : '';
}

// 单元格值（文本或 Excel 序号）→ 规整后的墙上时间；无法识别时返回空串。
function parseApprovedOn(value) {
  if (typeof value === 'number') return excelSerialToIso(value);
  return parseApprovedOnText(value);
}

function isoToExcelSerial(iso) {
  if (!isoToWallClock(iso)) return null;
  const serial = Number(gregorianTupleToExcelSerial(iso));
  return Number.isFinite(serial) ? serial : null;
}

function approvedOnText(iso, withSeconds) {
  const tuple = isoToWallClock(iso);
  if (!tuple) return '';
  const hour12 = tuple.hour % 12 === 0 ? 12 : tuple.hour % 12;
  const seconds = withSeconds && tuple.second ? `:${pad2(tuple.second)}` : '';
  return `${tuple.year}/${tuple.month}/${tuple.day} ${hour12}:${pad2(tuple.minute)}${seconds} ${tuple.hour < 12 ? 'AM' : 'PM'}`;
}

// 与关联表模板的显示格式一致：2026/9/5 5:32 AM（只到分钟）。
function formatApprovedOnDisplay(iso) {
  return approvedOnText(iso, false);
}

// 能原样读回来的文本写法：秒不为 0 时带上秒（2026/9/5 5:32:07 AM），parseApprovedOnText 读回同一个时间。
function formatApprovedOnText(iso) {
  return approvedOnText(iso, true);
}

// 以下 BatchNumber / batchNo 指当天序号（库里的 batch_no），不是关联表「Batch #」列显示的值（见 displayBatchNumber）。
// digits：4 位（v3.2.32 起按天编号）或 6 位（之前的全局流水，旧写法）。
function isBatchNumberText(value, digits = BATCH_NUMBER_DIGITS) {
  return typeof value === 'string' && new RegExp(`^\\d{${digits}}$`).test(value);
}

function formatBatchNumber(number, digits = BATCH_NUMBER_DIGITS) {
  if (!Number.isInteger(number) || number < 1 || number > 10 ** digits - 1) return '';
  return String(number).padStart(digits, '0');
}

// 单元格里的序号：文本或数值都接受，不足 digits 位的补前导零（Excel 把文本转成数值后会丢前导零）；全 0 不是有效号码。
function normalizeBatchNumber(value, digits = BATCH_NUMBER_DIGITS) {
  const text = cellText(value);
  if (!new RegExp(`^\\d{1,${digits}}$`).test(text)) return '';
  return formatBatchNumber(Number(text), digits);
}

// 从当天现有最大号往后取 count 个；超过 9999 时返回 null。
function allocateBatchNumbers(maxExisting, count) {
  const start = (Number.isInteger(maxExisting) && maxExisting > 0 ? maxExisting : 0) + 1;
  if (!Number.isInteger(count) || count < 0) return null;
  if (count > 0 && start + count - 1 > BATCH_NUMBER_MAX) return null;
  return Array.from({ length: count }, (_item, index) => formatBatchNumber(start + index));
}

// 制单日期：本机日期 YYYYMMDD。当天序号按它每天从 0001 起编，payment_id 与 Ref 都以它开头。
function batchDateFromDate(date) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
}

// YYYYMMDD 是不是一个真实的日期。
function isCompactCalendarDate(text) {
  const match = String(text == null ? '' : text).match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  return validWallClock({ year, month, day, hour: 0, minute: 0, second: 0 });
}

// YYYY-MM-DD（界面日期框的值）→ YYYYMMDD；不是真实日期时返回空串。
function compactDateFromIso(text) {
  const match = String(text == null ? '' : text).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '';
  const compact = `${match[1]}${match[2]}${match[3]}`;
  return isCompactCalendarDate(compact) ? compact : '';
}

// 制单文件名的后 6 位：去掉扩展名后取最后 6 个字符，必须是 6 位数字（PS-123456.csv → 123456），否则为空串。
//   PS-123456 (1).csv 这类改过名的副本不认：Ref 会写进付款，不猜。
function fileNameRefSuffix(fileName) {
  const name = String(fileName == null ? '' : fileName);
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const suffix = stem.slice(-REF_FILE_SUFFIX_DIGITS);
  return new RegExp(`^\\d{${REF_FILE_SUFFIX_DIGITS}}$`).test(suffix) ? suffix : '';
}

// Ref = 制单日期 YYYYMMDD + 4 位当天序号 + "-" + 文件名后 6 位，如 202612170001-123456。文件名不合规时返回空串。
function buildRef(batchDate, batchNo, fileName) {
  const suffix = fileNameRefSuffix(fileName);
  if (!suffix || !isCompactCalendarDate(batchDate) || !isBatchNumberText(batchNo)) return '';
  return `${batchDate}${batchNo}-${suffix}`;
}

const REF_PATTERN = new RegExp(`^(\\d{8})(\\d{${BATCH_NUMBER_DIGITS}})-(\\d{${REF_FILE_SUFFIX_DIGITS}})$`);
const LEGACY_REF_PATTERN = /^\d{8}$/;

// 关联表里的 Ref → { ref, batchDate, batchNo, fileSuffix, legacy }；认不出来时返回 null。
//   新写法：日期须是真实日期，batchNo 取 Ref 里的 4 位当天序号（从 0001 起，0000 不认），fileSuffix 为文件后 6 位（可以全是 0）。
//   旧写法（v3.2.32 之前制单）：8 位数字，就是制单日期；当时只校验 8 位数字，这里照旧，batchNo、fileSuffix 为空（序号在 Batch # 列，6 位）。
function parseLinkRef(value) {
  const text = cellText(value);
  const match = text.match(REF_PATTERN);
  if (match) {
    if (!isCompactCalendarDate(match[1]) || !normalizeBatchNumber(match[2])) return null;
    return { ref: text, batchDate: match[1], batchNo: match[2], fileSuffix: match[3], legacy: false };
  }
  return LEGACY_REF_PATTERN.test(text) ? { ref: text, batchDate: text, batchNo: '', fileSuffix: '', legacy: true } : null;
}

// 关联表「Batch #」列的值（v3.2.33）：文件后 6 位，取自这一行的 Ref；同一个文件的行都相同，不能当行的键。
//   旧写法（Ref 只有 8 位日期）的行仍是原来的 6 位流水：payment_id 里的号只存在这一列，换掉后导出再导回就认不出是哪一行。
function displayBatchNumber(row) {
  const parsedRef = parseLinkRef(row.ref);
  return parsedRef && !parsedRef.legacy ? parsedRef.fileSuffix : row.batchNo;
}

// 回导时「Batch #」列与新写法 Ref 的核对：等于 Ref 的后 6 位；或等于 Ref 里的 4 位当天序号（v3.2.32 导出的文件是这样写的）。
//   Excel 转成数值丢掉的前导零先补上。文件后 6 位可以是 000000，所以不用 normalizeBatchNumber（它不认全 0）。
function batchCellMatchesRef(value, parsedRef) {
  const text = cellText(value);
  if (!/^\d+$/.test(text)) return false;
  return text.padStart(REF_FILE_SUFFIX_DIGITS, '0') === parsedRef.fileSuffix
    || text.padStart(BATCH_NUMBER_DIGITS, '0') === parsedRef.batchNo;
}

// payment_id = 制单日期 YYYYMMDD + "-" + 当天序号。旧行的制单日期就是它的 8 位 Ref，所以旧行的 payment_id 不变。
function buildPaymentId(batchDate, batchNo) {
  return `${batchDate}-${batchNo}`;
}

// 7 个业务列的指纹：文本去首尾空格，金额按数值，时间按解析结果。
function rawRowFingerprint(row) {
  const payload = JSON.stringify([
    row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber,
    row.payableInr, row.approvedBy, row.approvedOn
  ]);
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

module.exports = {
  allocateBatchNumbers,
  batchCellMatchesRef,
  batchDateFromDate,
  buildPaymentId,
  buildRef,
  canonicalDecimal,
  cellText,
  compactDateFromIso,
  DECIMAL_PROBLEM,
  decimalLexicalToText,
  decimalsEqual,
  displayBatchNumber,
  excelDecimalProblem,
  excelSerialToIso,
  fileNameRefSuffix,
  formatApprovedOnDisplay,
  formatApprovedOnText,
  formatBatchNumber,
  formatDecimalDisplay,
  isBatchNumberText,
  isCompactCalendarDate,
  isExcelExactDecimal,
  isoLexicalToIso,
  isoToExcelSerial,
  isoToWallClock,
  normalizeBatchNumber,
  numberToDecimalText,
  numericLexicalLosesPrecision,
  numericLexicalToDecimal,
  parseApprovedOn,
  parseApprovedOnText,
  parseDecimal,
  parseLinkRef,
  rawRowFingerprint,
  usdFromInr,
  validateFxRate
};
