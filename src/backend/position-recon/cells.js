'use strict';

// 平盘对账·单元格的存放与取值（🔴 资金口径：金额、日期只从这里取）。
// 导入时把 xlsx/rich-workbook 扫描出的单元格压成可存进 SQLite 的 JSON 值，写出时原样还原：
//   null                    空单元格
//   '文本'                  文本单元格
//   { v, f, t }             其他单元格：v 写出值（数值 / 布尔 / 文本），f 写出时的数字格式（无则 null），t 比较用文本
// 比较用文本：数值取规范十进制写法（不经浮点）；日历日期（带日期格式的数值、日期类型单元格）取 YYYY-MM-DD（带时间时保留到秒）。
const { projectOutputCell } = require('../xlsx/model');
const { classifyNumberFormatFor } = require('../xlsx/number-date');
const { canonicalizeDecimal } = require('../../main-process/financial-decimal');

const DAY_MS = 86400000;

function rawText(cell) {
  if (!cell || cell.cellType === 'blank') return '';
  const value = cell.cellType === 'number' || cell.cellType === 'date' ? cell.rawLexicalValue : cell.decodedSemanticValue;
  return String(value ?? '').trim();
}

// Excel 日期序号（含小数的时间部分）→ 'YYYY-MM-DD' 或 'YYYY-MM-DD HH:mm:ss'；越界或无效返回 null。
function serialToDateText(lexical, date1904) {
  let token;
  try { token = canonicalizeDecimal(lexical); } catch (_error) { return null; }
  if (!/^\d{1,7}(?:\.\d+)?$/.test(token)) return null;
  const [dayPart, fraction = ''] = token.split('.');
  const day = Number(dayPart);
  if ((!date1904 && (day < 1 || day === 60)) || day > (date1904 ? 2957003 : 2958465)) return null;
  const base = Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31);
  const date = new Date(base + (day - (!date1904 && day > 60 ? 1 : 0)) * DAY_MS).toISOString().slice(0, 10);
  if (!fraction || /^0+$/.test(fraction)) return date;
  const seconds = Math.min(86399, Math.round(Number(`0.${fraction}`) * 86400));
  const pad = (value) => String(value).padStart(2, '0');
  return `${date} ${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

function canonicalNumberText(lexical) {
  try { return canonicalizeDecimal(lexical); } catch (_error) { return lexical; }
}

// 这个数值是不是日历日期（按它实际用到的那一段格式看）。只显示时间的（时刻、时长）、按金额那一段显示的、
// 条件写得看不出用哪一段的都不是：按原数值存取，1904 工作簿里也不做日期换算（换算会给金额、时长加 1462）。
function isCalendarDate(cell) {
  // 公共分类会把 AM/PM 里的 m 当成月份，先去掉。
  const format = classifyNumberFormatFor(String(cell.sourceFormat || 'General').replace(/am\/pm|a\/p/gi, ''), cell.rawLexicalValue);
  return Boolean(format) && (format.kind === 'date' || format.kind === 'datetime');
}

// 🔴 比较用文本 t 一律由实际写出的值推出：把导出的文件再读进来，得到的 t 与导入时相同（回导调整靠它按业务主键认行）。
function encodeCell(cell) {
  if (!cell || cell.cellType === 'blank') return null;
  if (cell.cellType === 'text') return String(cell.decodedSemanticValue ?? '');
  const calendar = cell.cellType === 'number' && isCalendarDate(cell);
  // 共享的写出口径按整条格式判断日期并做 1904 换算；不是日历日期的数值按 1900 处理，即不换算。
  const projected = projectOutputCell(cell.cellType === 'number' && !calendar ? { ...cell, sourceDateSystem: 1900 } : cell);
  let value = projected.value && typeof projected.value === 'object' ? String(projected.value.error) : projected.value;
  let format = projected.numFmtOverride;
  let text = rawText(cell);
  const sourceFormat = cell.sourceFormat || 'General';
  // 写出时没有另给格式的数值、日期单元格沿用原格式（日期类型的单元格写出的是序号，没有格式会显示成裸数字）。
  if (format === null && (cell.cellType === 'number' || cell.cellType === 'date')) format = sourceFormat === 'General' ? null : sourceFormat;
  if (calendar || cell.cellType === 'date') {
    // 日期：写出的是 1900 日期系统的序号，文本取它对应的年月日（带时间时到秒）。日期类型不做时区换算。
    const fromSerial = typeof value === 'number' ? serialToDateText(String(value), false) : null;
    if (fromSerial) text = fromSerial;
    else if (cell.cellType === 'date') text = text.replace('T', ' ').replace(/(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i, '');
    // 换不成序号、只能按文本写出的，写出的就是比较用的这段文本。
    if (typeof value === 'string') { value = text; format = '@'; }
  } else if (cell.cellType === 'number') {
    // 其余数值取规范十进制写法：同一个数在文件里可以写成 123、123.0 或 1.23E2。
    text = canonicalNumberText(text);
    // 位数太多只能按文本写出时，写出的就是这个规范写法（否则写出 "123.0"、读回来就不再是 "123"）。
    if (typeof value === 'string') value = text;
  } else if (cell.cellType === 'boolean') {
    text = cell.decodedSemanticValue ? 'TRUE' : 'FALSE';
  }
  return { v: value === undefined ? null : value, f: format || null, t: text };
}

// 比较用文本：首尾空白不计（含不换行空格等；单号、业务主键、渠道、币种都按这个比，见 spec I21）。
function textOf(stored) {
  if (stored === null || stored === undefined) return '';
  return (typeof stored === 'string' ? stored : String(stored.t ?? '')).trim();
}

// 规范十进制文本（可直接比较相等）；空、无法解析返回 null。
function amountOf(stored) {
  const text = textOf(stored);
  if (text === '') return null;
  try { return canonicalizeDecimal(text); } catch (_error) { return null; }
}

// 日期所在的天序号（自 1970-01-01 起的天数，不含时区换算）；只认年在前的明确写法，含 8 位 YYYYMMDD。无效返回 null。
function dayOf(stored) {
  const text = textOf(stored);
  const token = /^\d{8}$/.test(text) ? `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}` : text;
  const match = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.exec(token);
  if (!match) return null;
  const year = Number(match[1]); const month = Number(match[3]); const day = Number(match[4]);
  const value = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || value.getUTCFullYear() !== year || value.getUTCMonth() !== month - 1 || value.getUTCDate() !== day) return null;
  return Math.round(value.getTime() / DAY_MS);
}

// 写出：{ value, numFmt }。文本一律按文本写出（numFmt '@'），避免长数字、前导零被 Excel 改写。
function outputOf(stored) {
  if (stored === null || stored === undefined) return { value: null, numFmt: null };
  if (typeof stored === 'string') return { value: stored, numFmt: '@' };
  return { value: stored.v, numFmt: stored.f || (typeof stored.v === 'string' ? '@' : null) };
}

module.exports = { rawText, encodeCell, textOf, amountOf, dayOf, outputOf, serialToDateText };
