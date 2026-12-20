'use strict';

// v3.2.33：表格文件数据处理——单元格的文本值与转数字判定。
//   文本值用于分组匹配、数透表的行 / 列标签与 csv 输出；日期格式的数字转成日期文字（读取器给的是 Excel 序列号）。

const {
  classifyNumberFormatFor,
  classifyNumericLexical,
  serial1904To1900
} = require('../xlsx/number-date');
const { canonicalizeDecimal } = require('../biz-op-check/decimal');

const MS_PER_DAY = 86400000;
const MAX_EXCEL_SERIAL = 2958465; // 9999-12-31
const MIN_NORMAL_NUMBER = 2 ** -1022;
const PLAIN_DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const THOUSANDS_DECIMAL = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*)?$/;

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

function clockText(seconds) {
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

// 1900 日期系统的序列号 → 日期文字。带时间部分时附 hh:mm:ss；纯时间（整数部分为 0）只给时间。超范围返回 null。
function serialToDateText(serial) {
  const value = Number(serial);
  if (!Number.isFinite(value) || value < 0 || value >= MAX_EXCEL_SERIAL + 1) return null;
  let days = Math.floor(value);
  let seconds = Math.round((value - days) * 86400);
  // 没有日期的时刻四舍五入到整秒后满一天（23:59:59.9）：回到 00:00:00，不进位成 1900-01-01。
  if (days === 0) return clockText(seconds % 86400);
  if (seconds >= 86400) { days += 1; seconds = 0; }
  let dateText;
  if (days === 60) {
    dateText = '1900-02-29'; // Excel 沿用的并不存在的一天
  } else {
    // 序列号 61 起以 1899-12-30 为零点；60 之前差一天。
    const epoch = Date.UTC(1899, 11, days > 60 ? 30 : 31);
    const date = new Date(epoch + days * MS_PER_DAY);
    dateText = `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  }
  return seconds === 0 ? dateText : `${dateText} ${clockText(seconds)}`;
}

// 时长 → 总时数的文字，如 1.0625 天给 25:30:00，负的带负号。超范围返回 null。
function durationText(serial) {
  const value = Number(serial);
  if (!Number.isFinite(value) || Math.abs(value) >= MAX_EXCEL_SERIAL + 1) return null;
  const seconds = Math.round(Math.abs(value) * 86400);
  return `${value < 0 && seconds > 0 ? '-' : ''}${clockText(seconds)}`;
}

// 数值按格式显示成什么：'date'（日期、时间）、'number'，或 'unclear'。分段格式（正数；负数；零，或带条件）只看这个数用到的
//   那一段：零值一段写成时间的金额格式，正数仍是金额（release/v3.2.33 审查第 3 轮）。条件写得看不出用哪一段的是 'unclear'：
//   文字按原来的数值给，求和时按转不成数字计，1904 工作簿里不换算。
function numberKind(cell) {
  if (cell.cellType !== 'number') return '';
  const format = classifyNumberFormatFor(cell.sourceFormat || 'General', cell.rawLexicalValue);
  if (!format) return 'unclear';
  return format.isDateLike ? 'date' : 'number';
}

function isDateFormattedNumber(cell) {
  return numberKind(cell) === 'date';
}

// 只显示时间的单元格里是时长还是当天时刻：累计时长格式（[h]:mm）与负数是 'duration'，不足一天的是 'clock'；
//   值带日期的、显示日期的格式返回 ''。时长与时刻在 1900 与 1904 两种日期系统里数值相同，不换算
//   （换算会给时长加 1462 天，或多出 1904-01-01 这样的日期，与另一种工作簿里的同一时刻对不上）。
function timeValueKind(cell) {
  // 公共分类会把 AM/PM 里的 m 当成月份，先去掉（同 biz-op-check/row-rules.js）。
  const format = classifyNumberFormatFor(String(cell.sourceFormat || 'General').replace(/am\/pm|a\/p/gi, ''), cell.rawLexicalValue);
  const value = Number(cell.rawLexicalValue);
  if (cell.cellType !== 'number' || !format || format.kind !== 'time' || !Number.isFinite(value)) return '';
  if (format.isElapsedTime || value < 0) return 'duration';
  return value < 1 ? 'clock' : '';
}

// 写进 1900 日期系统的工作簿时要不要按日期换算：只有日历日期要；时长、当天时刻，以及按金额那一段显示的数，两种日期系统里数值相同。
function isCalendarDateNumber(cell) {
  return isDateFormattedNumber(cell) && !timeValueKind(cell);
}

// 只显示时间的数（时长、当天时刻）。
function isTimeNumber(cell) {
  return Boolean(timeValueKind(cell));
}

function dateCellText(cell) {
  const raw = String(cell.rawLexicalValue == null ? '' : cell.rawLexicalValue);
  let serial = raw;
  const timeKind = timeValueKind(cell);
  if (timeKind) {
    const text = timeKind === 'duration' ? durationText(raw) : serialToDateText(raw);
    return text === null ? raw : text;
  }
  if (cell.sourceDateSystem === 1904) {
    try { serial = serial1904To1900(raw); } catch (_error) { return raw; }
  }
  const text = serialToDateText(serial);
  return text === null ? raw : text;
}

function isoDateCellText(cell) {
  const raw = String(cell.rawLexicalValue == null ? '' : cell.rawLexicalValue);
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2}))?)?/);
  if (!match) return raw;
  if (!match[2]) return match[1];
  const time = `${match[2]}:${match[3] || '00'}`;
  return time === '00:00:00' ? match[1] : `${match[1]} ${time}`;
}

// 单元格的文本值（未去首尾空格）。空白与不存在的单元格返回 ''。
function cellText(cell) {
  if (!cell) return '';
  switch (cell.cellType) {
    case 'text':
      return cell.decodedSemanticValue == null ? '' : String(cell.decodedSemanticValue);
    case 'number':
      return isDateFormattedNumber(cell)
        ? dateCellText(cell)
        : String(cell.rawLexicalValue == null ? '' : cell.rawLexicalValue);
    case 'date':
      return isoDateCellText(cell);
    case 'boolean':
      return cell.decodedSemanticValue ? 'TRUE' : 'FALSE';
    case 'error':
      return String(cell.decodedSemanticValue || cell.rawLexicalValue || '#VALUE!');
    case 'blank':
      return '';
    default:
      return cell.matchProjectionValue == null ? '' : String(cell.matchProjectionValue);
  }
}

// 把文本规整成十进制写法：只认英式千分位（逗号严格三位一组）与括号负数，其余写法原样返回由调用方判定。
function normalizeNumberText(text) {
  let value = String(text == null ? '' : text).trim();
  if (value === '') return '';
  let negative = false;
  const bracket = value.match(/^\(\s*([^()]+?)\s*\)$/);
  if (bracket) {
    if (/^[+-]/.test(bracket[1])) return value;
    negative = true;
    value = bracket[1];
  }
  if (THOUSANDS_DECIMAL.test(value)) value = value.replace(/,/g, '');
  if (!PLAIN_DECIMAL.test(value)) return String(text).trim();
  return negative ? `-${value}` : value;
}

/**
 * 文本单元格转数字（字段格式指定为「数字」时用）。
 * 返回 { kind: 'blank' } | { kind: 'number', value } | { kind: 'text' }；
 * text 表示转不成或超过 15 位有效数字，调用方保留原文本并计数。
 */
function convertTextToNumber(text) {
  const candidate = normalizeNumberText(text);
  if (candidate === '') return { kind: 'blank' };
  if (!PLAIN_DECIMAL.test(candidate)) return { kind: 'text' };
  const classified = classifyNumericLexical(candidate, 'General');
  if (!classified || classified.outputType !== 'number') return { kind: 'text' };
  return { kind: 'number', value: classified.outputValue };
}

/**
 * 求和用的十进制值：返回规范十进制文本，转不成返回 null，空白返回 ''。
 * xlsx 里的数字单元格按 15 位有效数字取值（与 Excel 显示一致）；文本按原文精确解析。
 */
function decimalForSum(cell, text) {
  if (cell && cell.cellType === 'number') {
    // 日期格式的单元格不是金额：不论能不能转成日期文字（越界的序列号转不成），都按「转不成数字」计；看不出是不是日期的也一样。
    if (numberKind(cell) !== 'number') return null;
    const numeric = Number(cell.rawLexicalValue);
    if (!Number.isFinite(numeric)) return null;
    // 比最小正规数还小的非零值，转成浮点会丢位甚至变成 0（1e-400）：按文件里的原文算。0 本身走哪条都一样。
    if (Math.abs(numeric) < MIN_NORMAL_NUMBER) return exactDecimal(String(cell.rawLexicalValue).trim());
    return canonicalizeDecimal(numeric.toPrecision(15));
  }
  const candidate = normalizeNumberText(text);
  if (candidate === '') return '';
  return exactDecimal(candidate);
}

function exactDecimal(candidate) {
  if (!PLAIN_DECIMAL.test(candidate)) return null;
  try {
    return canonicalizeDecimal(candidate);
  } catch (_error) {
    return null;
  }
}

function significantDigits(canonical) {
  return String(canonical).replace(/^-/, '').replace('.', '').replace(/^0+/, '').length;
}

// 一行里几个字段的值拼成分组用的键。除最后一段外都带上长度：值里有什么字符都不会让两组不同的值得到同一个键。
function compositeKey(row, columns) {
  const last = columns.length - 1;
  let key = '';
  for (let index = 0; index <= last; index += 1) {
    const text = row.text(columns[index]);
    key += index < last ? `${text.length}:${text}` : text;
  }
  return key;
}

module.exports = {
  cellText,
  compositeKey,
  convertTextToNumber,
  decimalForSum,
  isCalendarDateNumber,
  isTimeNumber,
  normalizeNumberText,
  serialToDateText,
  significantDigits
};
