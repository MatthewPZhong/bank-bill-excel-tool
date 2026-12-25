'use strict';

// 平盘对账·单元格的存放与取值（🔴 资金口径：金额、日期只从这里取）。
// 导入时把 xlsx/rich-workbook 扫描出的单元格压成可存进 SQLite 的 JSON 值，写出时原样还原：
//   null                    空单元格
//   '文本'                  文本单元格
//   { v, f, t }             其他单元格：v 写出值（数值 / 布尔 / 文本），f 写出时的数字格式（无则 null），t 比较用文本
// 比较用文本：数值取规范十进制写法（不经浮点）；日历日期（带日期格式的数值、日期类型单元格）取 YYYY-MM-DD（带时间时保留到秒）。
const { projectOutputCell } = require('../xlsx/model');
const { classifyExcelNumberFormat, classifyNumberFormatFor } = require('../xlsx/number-date');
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

// 这个数值显示成日历日期吗（按它实际用到的那一段格式看）。只显示时间的（时刻、时长）、按金额那一段显示的、
// 条件写得看不出用哪一段的都不是。
function hasCalendarFormat(lexical, sourceFormat) {
  // 公共分类会把 AM/PM 里的 m 当成月份，先去掉。
  const format = classifyNumberFormatFor(String(sourceFormat || 'General').replace(/am\/pm|a\/p/gi, ''), lexical);
  return Boolean(format) && (format.kind === 'date' || format.kind === 'datetime');
}

// 把写出的数值（1900 日期系统、格式 format）再读进来会得到的比较用文本。
function rereadNumberText(value, format) {
  const lexical = String(value);
  return (hasCalendarFormat(lexical, format || 'General') && serialToDateText(lexical, false)) || canonicalNumberText(lexical);
}
// 最后一道核对：写出的数值再读进来须是同一个文本，否则按文本写出这段比较用文本（标识不能在一来一回之间变成另一个）。
const roundTripSafe = (stored) => (typeof stored.v !== 'number' || rereadNumberText(stored.v, stored.f) === stored.t
  ? stored : { v: stored.t, f: '@', t: stored.t });

// 小数在文件里有两种写法：Excel 存盘按 17 位有效数字写（8.2 写成 8.1999999999999993），程序导出的按最短写法写（0.1 + 0.7 写成 0.7999999999999999），都是同一个双精度数。
// text（规范十进制写法）是其中一种就返回最短的写法，否则返回 null。没有小数的不算：十几位的长编号末几位不能变。
function shortestDecimal(text) {
  if (!text.includes('.')) return null;
  const value = Number(text);
  const shortest = canonicalNumberText(String(value));
  return shortest === text || canonicalNumberText(value.toPrecision(17)) === text ? shortest : null;
}

// 数值单元格。只有日历日期（格式是日期、数值也确实落在日期范围内）才按日期存取并做 1904 → 1900 的换算；
// 其余一律是普通数值：原数值不动（套了日期格式的金额、时刻、时长在 1904 工作簿里也不加 1462），位数超出浮点精度的按文本写出。
// excelDecimals：位数超出只是因为 Excel 按 17 位存盘的，仍按数值存。
function encodeNumber(cell, { excelDecimals = false }) {
  const sourceFormat = cell.sourceFormat || 'General';
  const lexical = cell.rawLexicalValue;
  const written = hasCalendarFormat(lexical, sourceFormat) ? serialToDateText(lexical, cell.sourceDateSystem === 1904) : null;
  if (written !== null) {
    const serial = projectOutputCell(cell).value;
    const text = typeof serial === 'number' ? serialToDateText(String(serial), false) : null;
    // 序号转成浮点时进到了第二天（46357.999999999998 这样离午夜不到一个浮点刻度的时间）：按文本写出所写的年月日时分秒，日期不能变。
    if (text === null || text.slice(0, 10) !== written.slice(0, 10)) return { v: written, f: '@', t: written };
    // 换算后的序号可能落到格式的另一段（带条件的格式）：那样再读回来就不是日期了，改用等价的日期格式。
    const format = hasCalendarFormat(String(serial), sourceFormat) ? sourceFormat : (text.length > 10 ? 'yyyy-mm-dd hh:mm:ss' : 'yyyy-mm-dd');
    return roundTripSafe({ v: serial, f: format, t: text });
  }
  // 共享的写出口径见到带日期、时间写法的格式就按日期处理（换算、且不查精度）；这里已确定不是日期，按常规格式取写出值。
  const dateLike = classifyExcelNumberFormat(sourceFormat).isDateLike;
  const projected = projectOutputCell(dateLike ? { ...cell, sourceFormat: 'General', sourceDateSystem: 1900 } : cell);
  // 规范十进制写法：同一个数在文件里可以写成 123、123.0 或 1.23E2。
  const text = canonicalNumberText(rawText(cell));
  if (typeof projected.value !== 'number') {
    const shortest = excelDecimals ? shortestDecimal(text) : null;
    if (shortest !== null) return roundTripSafe({ v: Number(text), f: sourceFormat === 'General' ? null : sourceFormat, t: shortest });
    // 位数太多只能按文本写出时，写出的就是这个规范写法（否则写出 "123.0"、读回来就不再是 "123"）。
    return { v: text, f: '@', t: text };
  }
  const format = dateLike ? sourceFormat : (projected.numFmtOverride ?? (sourceFormat === 'General' ? null : sourceFormat));
  return roundTripSafe({ v: projected.value, f: format || null, t: text });
}

// 🔴 比较用文本 t 一律由实际写出的值推出：把导出的文件再读进来，得到的 t 与导入时相同（回导调整靠它按业务主键认行）。
// options.excelDecimals：见 encodeNumber；资金性质校验的各表打开，销账的不打开（超过 15 位的一律按文本写出）。
function encodeCell(cell, options = {}) {
  if (!cell || cell.cellType === 'blank') return null;
  if (cell.cellType === 'text') return String(cell.decodedSemanticValue ?? '');
  if (cell.cellType === 'number') return encodeNumber(cell, options);
  const projected = projectOutputCell(cell);
  let value = projected.value && typeof projected.value === 'object' ? String(projected.value.error) : projected.value;
  let format = projected.numFmtOverride;
  let text = rawText(cell);
  if (cell.cellType === 'date') {
    // 日期类型：写出的是 1900 日期系统的序号，文本取它对应的年月日（带时间时到秒），不做时区换算；没有另给格式时沿用原格式。
    const sourceFormat = cell.sourceFormat || 'General';
    if (format === null) format = sourceFormat === 'General' ? null : sourceFormat;
    const written = text.replace('T', ' ').replace(/(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i, '');
    const fromSerial = typeof value === 'number' ? serialToDateText(String(value), false) : null;
    // 换不成序号的、序号转成浮点时进到了第二天的：按文本写出所写的年月日时分秒。
    if (fromSerial === null || fromSerial.slice(0, 10) !== written.slice(0, 10)) return { v: written, f: '@', t: written };
    text = fromSerial;
    // 原格式只显示时间（或不是日期格式）时，读回来认不出这是日期：改用带年月日的格式。
    if (!hasCalendarFormat(String(value), format || 'General')) format = fromSerial.length > 10 ? 'yyyy-mm-dd hh:mm:ss' : 'yyyy-mm-dd';
    return roundTripSafe({ v: value, f: format, t: text });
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

// 日期所在的天序号（自 1970-01-01 起的天数）；只认年在前的明确写法，含 8 位 YYYYMMDD。无效返回 null。
// 后面可以带时间（到分、到秒或带小数秒）与时区后缀（Z、+08:00、+0800）：取所写的年月日，不做时区换算；时间须是有效的时分秒。
const DAY_PATTERN = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?: ?(?:Z|[+-](\d{2}):?(\d{2})))?)?$/i;
function dayOf(stored) {
  const text = textOf(stored);
  // 八位年月日（后面可以接着时间：20261201 09:30:00、20261201T09:30:00Z）先补上分隔符。
  const token = text.replace(/^(\d{4})(\d{2})(\d{2})(?=$|[ T])/, '$1-$2-$3');
  const match = DAY_PATTERN.exec(token);
  if (!match) return null;
  if (match[5] !== undefined && (Number(match[5]) > 23 || Number(match[6]) > 59 || Number(match[7] ?? 0) > 59)) return null;
  // 时区偏移须成立（至多 ±14:00）；偏移只用来判断这个时间戳写得对不对，不参与换算。
  if (match[8] !== undefined && (Number(match[9]) > 59 || Number(match[8]) * 60 + Number(match[9]) > 14 * 60)) return null;
  const year = Number(match[1]); const month = Number(match[3]); const day = Number(match[4]);
  const value = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || value.getUTCFullYear() !== year || value.getUTCMonth() !== month - 1 || value.getUTCDate() !== day) return null;
  return Math.round(value.getTime() / DAY_MS);
}

// 单元格所写的时刻：自 1970-01-01 起的毫秒数，不做时区换算；认不出返回 null。只用来查重：比较用文本只到秒，
// 同一个时间存成日期数值与写成文本，带毫秒时会差一秒，这里两种写法都取到毫秒。
const TIME_PART = /[ T](\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?/i;
function momentOfSerial(serial) {
  if (!(serial >= 1 && serial < 2958466)) return null;
  const total = Math.round(serial * DAY_MS);
  const day = Math.floor(total / DAY_MS);
  // Excel 把 1900 年算成闰年：第 60 天不存在，之前的日子少减一天。
  return total - (day < 60 ? 25568 : 25569) * DAY_MS;
}
function momentOf(stored) {
  const text = textOf(stored);
  if (text === '') return null;
  const fromSerial = typeof stored === 'object' && typeof stored.v === 'number' ? momentOfSerial(stored.v) : null;
  if (fromSerial !== null) return fromSerial;
  const day = dayOf(text);
  // 日期列里没有套日期格式的序号、存成文本的序号。
  if (day === null) return momentOfSerial(Number(amountOf(text) ?? NaN));
  const [, hour = 0, minute = 0, second = 0, fraction = 0] = TIME_PART.exec(text) || [];
  return day * DAY_MS + (Number(hour) * 3600 + Number(minute) * 60 + Number(second)) * 1000 + Math.round(Number(fraction) * 1000);
}

// 查重用的值：同一份数据换了单元格格式、数字存成文本、空白换成空字符串，得到的都相同；真的不同的仍不同。
// type：'amount' 按精确数值比（1234 与 1,234.00、1.234E3 相同），'date' 按时刻比；认不出的、其余各列（单号 123 与 123.0 是两个）按比较用文本比。
// 只用来判断两行数据是不是一样，不参与配对，也不写出。日期返回数字、其余返回文本，两者不会相撞。
function sameDataValue(stored, type) {
  const value = type === 'amount' ? amountOf(stored) : type === 'date' ? momentOf(stored) : null;
  return value === null ? textOf(stored) : value;
}

// 写出：{ value, numFmt }。文本一律按文本写出（numFmt '@'），避免长数字、前导零被 Excel 改写。
function outputOf(stored) {
  if (stored === null || stored === undefined) return { value: null, numFmt: null };
  if (typeof stored === 'string') return { value: stored, numFmt: '@' };
  return { value: stored.v, numFmt: stored.f || (typeof stored.v === 'string' ? '@' : null) };
}

// 程序拼出来的说明写进一格：长得放不下的截断并写明（不能因为一格写不下就整份导不出来）。
const NOTE_MAX = 30000;
const clipNote = (text) => (text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX)}…（太长，后面的没有写出）` : text);

module.exports = { rawText, encodeCell, textOf, sameDataValue, amountOf, dayOf, outputOf, serialToDateText, NOTE_MAX, clipNote };
