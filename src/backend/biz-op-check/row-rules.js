'use strict';

// 业务OP校验：表头识别与逐行校验（单元格规则沿用 v3.2.7 已批准的 E01–E03）。
// 输入是 xlsx/rich-workbook 扫描出的行（cells 为 { columnIndex, cellType, rawLexicalValue, decodedSemanticValue,
// sourceFormat, sourceDateSystem, hasFormula }）；输出只含计算要用的字段，任何一处不合格都记入 errors。
const { OP_HEADERS, FLOW_HEADERS, TOLERANCE } = require('./definitions');
const { canonicalHeaderMapping, describeHeaderMismatch } = require('../file-service/header-structure-diff');
const { classifyExcelNumberFormat } = require('../xlsx/number-date');
const { canonicalizeDecimal, add, subtract, compare, absolute } = require('./decimal');

class CellRuleError extends Error {}
function reject(message) { throw new CellRuleError(message); }

function cellText(cell) {
  if (!cell || cell.cellType === 'blank') return '';
  return String(cell.cellType === 'number' || cell.cellType === 'date' ? cell.rawLexicalValue : cell.decodedSemanticValue ?? '').trim();
}
// E01：文本账户原样（保留前导零）；数值账户只接受不超过 15 位的非负整数，纯零格式按位数补零。
function accountText(cell) {
  const text = cellText(cell);
  if (text === '') reject('账户不能为空');
  if (cell.cellType === 'text') return text;
  if (cell.cellType !== 'number') reject('账户必须是文本或可信整数');
  const token = canonicalizeDecimal(cell.rawLexicalValue);
  if (!/^\d{1,15}$/.test(token)) reject('数值账户只接受不超过 15 位的非负整数；长账户请使用文本');
  const format = cell.sourceFormat || 'General';
  if (format === 'General' || format === '@') return token;
  if (/^0+$/.test(format)) return token.padStart(format.length, '0');
  return reject('数值账户包含复杂显示格式，无法确定真实身份');
}
function amountText(cell) {
  if (!cell || (cell.cellType !== 'number' && cell.cellType !== 'text')) reject('金额必须是有效十进制数');
  try { return canonicalizeDecimal(cell.cellType === 'number' ? cell.rawLexicalValue : cell.decodedSemanticValue); }
  catch (error) { return reject(error.message); }
}
// E03：Excel 序号须带日期格式；文本须年在前（含 8 位 YYYYMMDD），不接受歧义写法和时区。
function dateText(cell) {
  if (!cell) reject('日期不能为空');
  if (cell.cellType === 'number') {
    // 只认带日期部分的格式：纯时间（hh:mm、h:mm AM/PM）与累计时长（[h]:mm:ss）不是账单日期。
    //   共享分类器会把 AM/PM 里的 M 当成月份，先去掉 AM/PM 标记再分类。
    const { kind } = classifyExcelNumberFormat(String(cell.sourceFormat || 'General').replace(/am\/pm|a\/p/gi, ''));
    if (kind !== 'date' && kind !== 'datetime') reject('数值日期必须有明确日期格式，不能猜测普通数字或时间');
    const token = canonicalizeDecimal(cell.rawLexicalValue);
    if (!/^\d{1,7}(?:\.\d+)?$/.test(token)) reject('Excel 日期序号无效');
    const day = Number(token.split('.')[0]);
    const date1904 = cell.sourceDateSystem === 1904;
    if ((!date1904 && (day < 1 || day === 60)) || day > (date1904 ? 2957003 : 2958465)) reject('Excel 日期越界或属于虚构的 1900-02-29');
    return new Date(Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31)
      + (day - (!date1904 && day > 60 ? 1 : 0)) * 86400000).toISOString().slice(0, 10);
  }
  if (cell.cellType !== 'text' && cell.cellType !== 'date') reject('日期类型无效');
  const text = cellText(cell);
  const token = /^\d{8}$/.test(text) ? `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}` : text;
  const match = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?)?$/.exec(token);
  if (!match) reject('日期须为年在前的明确日期，不接受歧义日期或时区');
  const year = Number(match[1]); const month = Number(match[3]); const day = Number(match[4]);
  const value = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || value.getUTCFullYear() !== year || value.getUTCMonth() !== month - 1 || value.getUTCDate() !== day
      || Number(match[5] || 0) > 23 || Number(match[6] || 0) > 59 || Number(match[7] || 0) > 59) reject('日期不存在或时间越界');
  return value.toISOString().slice(0, 10);
}
function structuralErrors(cells, width) {
  const errors = [];
  for (const cell of cells) {
    if (cell.hasFormula) errors.push(`第 ${cell.columnIndex + 1} 列含公式，请提供原始值`);
    if (cell.cellType === 'error') errors.push(`第 ${cell.columnIndex + 1} 列含 Excel 错误值`);
    // 空字符存进 SQLite 后读回会在该处截断，不同的账户、BU 可能被当成同一个。
    else if (cellText(cell).includes('\u0000')) errors.push(`第 ${cell.columnIndex + 1} 列含空字符（U+0000），请删除后再导入`);
    if (cell.columnIndex >= width && (cell.hasFormula || cellText(cell) !== '')) errors.push(`第 ${cell.columnIndex + 1} 列超出原表模板`);
  }
  return errors;
}

// flowHeaders：设置 → 模板文件「流水对账单」当前用户版本的表头；内置版本时为 null（28 列）。OP 不随模板版本变化。
function detectHeader(row, { flowHeaders = null } = {}) {
  if (row.rowIndex !== 1) reject('表头必须位于第一行');
  const cells = [];
  for (const cell of row.cells) cells[cell.columnIndex] = cell;
  const flow = flowHeaders || FLOW_HEADERS;
  for (const [kind, headers] of [['OP', OP_HEADERS], ['FLOW', flow]]) {
    if (!structuralErrors(row.cells, headers.length).length && headers.every((header, index) => cellText(cells[index]) === header)) return kind;
  }
  const width = Math.max(0, ...row.cells.map((cell) => cell.columnIndex + 1));
  const actual = Array.from({ length: width }, (_, index) => cellText(cells[index]));
  const lines = describeHeaderMismatch({ sheets: [{ name: '', headers: actual }],
    candidates: [{ name: '业务 OP 账单', headers: OP_HEADERS }, { name: '流水对账单', headers: flow, versionLabel: flowHeaders ? '用户版本' : '' }] });
  return reject(`表头须与业务 OP 账单 23 列或流水对账单 ${flow.length} 列完全一致：${lines.slice(0, 12).join('；')}`);
}

const LAYOUTS = Object.freeze({
  OP: Object.freeze({ headers: OP_HEADERS, date: 0, bu: 1, account: 4, currency: 6, optionalDates: [14, 21, 22],
    amounts: [7, 8, 9, 10, 11], optionalAmounts: [12, 13] }),
  FLOW: Object.freeze({ headers: FLOW_HEADERS, date: 1, bu: 6, account: 11, currency: 14, optionalDates: [16, 17, 20, 26, 27],
    amounts: [13], optionalAmounts: [] })
});

// 读一个文件的数据行。流水按导入时的模板结构读取时，单元格按 canonicalHeaderMapping 对应回内置 28 列下标。
// read(row) 对空行返回 null；同一文件出现第二个 BU（OP 还有第二个日期）时，该行记错误。
function createRowReader(kind, { sourceHeaders = null } = {}) {
  const layout = LAYOUTS[kind];
  if (!layout) throw new TypeError('未知导入类型');
  const { headers } = layout;
  const sourceIndex = kind === 'FLOW' && Array.isArray(sourceHeaders) && sourceHeaders.length
    ? canonicalHeaderMapping(FLOW_HEADERS, sourceHeaders).sourceIndex : null;
  const width = sourceIndex ? sourceHeaders.length : headers.length;
  const cells = new Array(headers.length);
  const bySource = sourceIndex ? new Array(width) : null;
  let firstBu = null;
  let firstDate = null;
  return Object.freeze({ kind, read(row) {
    const errors = structuralErrors(row.cells, width);
    if (!errors.length && row.cells.every((cell) => cellText(cell) === '')) return null;
    cells.fill(undefined);
    if (sourceIndex) {
      bySource.fill(undefined);
      for (const cell of row.cells) if (cell.columnIndex < width) bySource[cell.columnIndex] = cell;
      sourceIndex.forEach((source, index) => { if (source >= 0) cells[index] = bySource[source]; });
    } else for (const cell of row.cells) if (cell.columnIndex < width) cells[cell.columnIndex] = cell;
    const field = (index, parser) => {
      try { return parser(cells[index]); } catch (error) {
        if (!(error instanceof CellRuleError)) throw error;
        errors.push(`${headers[index]}：${error.message}`);
        return null;
      }
    };
    const date = field(layout.date, dateText);
    const account = field(layout.account, accountText);
    for (const index of layout.optionalDates) if (cellText(cells[index]) !== '') field(index, dateText);
    const amounts = layout.amounts.map((index) => field(index, amountText));
    for (const index of layout.optionalAmounts) if (cellText(cells[index]) !== '') field(index, amountText);
    const buCell = cells[layout.bu];
    const buDisplay = cellText(buCell);
    const buKey = buDisplay.toLowerCase();
    if (!buKey || (buCell.cellType !== 'text' && buCell.cellType !== 'number')) errors.push(`${headers[layout.bu]}：不能为空且须为文本或编号`);
    const currencyCell = cells[layout.currency];
    const currency = cellText(currencyCell).toUpperCase();
    if (!currency || currencyCell.cellType !== 'text') errors.push('币种：必须是非空文本');
    if (buKey) {
      if (firstBu !== null && firstBu !== buKey) errors.push('一个文件只能包含一个 BU');
      else firstBu = buKey;
    }
    if (kind === 'OP') {
      if (date) {
        if (firstDate !== null && firstDate !== date) errors.push('一个 OP 文件只能包含一个日期');
        else firstDate = date;
      }
      if (!errors.length) {
        const [begin, amount, incoming, outgoing, end] = amounts;
        const d1 = absolute(subtract(amount, subtract(incoming, outgoing)));
        const d2 = absolute(subtract(end, add(begin, amount)));
        if (compare(d1, TOLERANCE) > 0) errors.push(`发生额不等于入减出，差额 ${d1}`);
        if (compare(d2, TOLERANCE) > 0) errors.push(`期末不等于期初加发生额，差额 ${d2}`);
      }
      return { errors, date, buKey, buDisplay, account, currency, endBalance: amounts[4],
        entity: cellText(cells[3]) || null, customerNo: cellText(cells[2]) || null, accountType: cellText(cells[5]) || null };
    }
    const direction = cellText(cells[8]);
    if (direction !== '入' && direction !== '出') errors.push('出入方向：只接受“入”或“出”');
    return { errors, date, buKey, buDisplay, account, currency, direction, amount: amounts[0] };
  } });
}

module.exports = { detectHeader, createRowReader, cellText, accountText, amountText, dateText, CellRuleError };
