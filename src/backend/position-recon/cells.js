'use strict';

// 平盘对账·单元格的存放与取值（🔴 资金口径：金额、日期只从这里取）。
// 导入时把 xlsx/rich-workbook 扫描出的单元格压成可存进 SQLite 的 JSON 值，写出时原样还原：
//   null                    空单元格
//   '文本'                  文本单元格
//   { v, f, t }             其他单元格：v 写出值（数值 / 布尔 / 文本），f 写出时的数字格式（无则 null），t 比较用文本
// 比较用文本：数值取原表的十进制写法（不经浮点）；带日期格式的数值与日期单元格取 YYYY-MM-DD（带时间时保留到秒）。
const { projectOutputCell } = require('../xlsx/model');
const { classifyExcelNumberFormat } = require('../xlsx/number-date');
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

function encodeCell(cell) {
  if (!cell || cell.cellType === 'blank') return null;
  if (cell.cellType === 'text') return String(cell.decodedSemanticValue ?? '');
  const projected = projectOutputCell(cell);
  const value = projected.value && typeof projected.value === 'object' ? String(projected.value.error) : projected.value;
  let format = projected.numFmtOverride;
  let text = rawText(cell);
  const sourceFormat = cell.sourceFormat || 'General';
  // 写出时没有另给格式的数值、日期单元格沿用原格式（日期类型的单元格写出的是序号，没有格式会显示成裸数字）。
  if (format === null && (cell.cellType === 'number' || cell.cellType === 'date')) format = sourceFormat === 'General' ? null : sourceFormat;
  if (cell.cellType === 'number') {
    const { kind } = classifyExcelNumberFormat(String(sourceFormat).replace(/am\/pm|a\/p/gi, ''));
    if (kind === 'date' || kind === 'datetime') text = serialToDateText(cell.rawLexicalValue, cell.sourceDateSystem === 1904) || text;
    // 其余数值取规范十进制写法：同一个数在文件里可以写成 123、123.0 或 1.23E2，单号、业务主键、日期按这个文本比较，
    //   与写出的值（数值 123）再读回来得到的文本一致。
    else text = canonicalNumberText(text);
  } else if (cell.cellType === 'date') {
    // 日期类型取所写的年月日时分秒，不做时区换算：去掉小数秒与时区后缀（Z、+08:00）。
    text = text.replace('T', ' ').replace(/(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i, '');
  } else if (cell.cellType === 'boolean') {
    text = cell.decodedSemanticValue ? 'TRUE' : 'FALSE';
  }
  return { v: value === undefined ? null : value, f: format || null, t: text };
}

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
