'use strict';

// v3.2.29 VCC拒付明细逐行校验与规范化（预检、导入、导出复核共用同一份规则）。
const crypto = require('node:crypto');
const { PARTIAL_INLINE_CELL_TYPE, UNCACHED_FORMULA_CELL_TYPE } = require('../big-table-import/row-scanner');
const { EXCEL_ERROR_LITERALS } = require('../file-service/common');
const { canonicalizeDecimal } = require('../../main-process/financial-decimal');
const { MAX_FRACTION_DIGITS, MAX_EXCEL_SIGNIFICANT_DIGITS, canonicalizeVccAmount, decimalMetrics } = require('./amount-rules');
const { SOURCE_TYPES, getSourceDefinition } = require('./definitions');
const { TEXT_CELL_TYPES, cellText, hasInnerControlChar, isUnsupportedChineseDate, normalizeDate, normalizeIncomingVccCurrency } = require('./row-mapper');

const DISPUTE_HASH_VERSION = 1;

// 数值单元格经 Excel 另存后按 17 位写出（4.35 → 4.3499999999999996），Excel 里看到的仍是 4.35。
// 只还原这种尾数：原值有 2 位以上小数、恰好是该双精度数按自身位数写出的结果，且 15 位写法是同一个双精度数。
// 其余（如文本 900000000000000.01）是真正超精度，原样交给金额校验拒绝，不能先转成双精度数再判断。
function amountText(raw) {
  if (raw.replace(/e.*$/i, '').replace(/\D/g, '').replace(/^0+/, '').length <= MAX_EXCEL_SIGNIFICANT_DIGITS) return raw;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed === 0) return raw;
  const exact = canonicalizeDecimal(raw);
  const { fractionDigits, significantDigits } = decimalMetrics(exact);
  if (fractionDigits <= MAX_FRACTION_DIGITS || significantDigits > 100) return raw;
  if (canonicalizeDecimal(parsed.toPrecision(significantDigits)) !== exact) return raw;
  const rounded = parsed.toPrecision(MAX_EXCEL_SIGNIFICANT_DIGITS);
  return Number(rounded) === parsed ? rounded : raw;
}

// 比对内容只含必填的六列（主对账ID、主体、BillDate、结算币种、结算金额、实际到账金额）；其余列（如系统更新时间）变化不算内容变化。
function disputeContentHash(row) {
  return crypto.createHash('sha256').update(JSON.stringify([
    row.mainReconId, row.subject, row.billDate, row.settlementCurrency, row.settlementAmount, row.receivedAmount
  ]), 'utf8').digest('hex');
}

// 单元格里读出来的不是有效内容时返回原因：这些情况读出来像普通文本或空值，只能按单元格类型识别。
function cellProblem(field, value, cellType) {
  if (cellType === UNCACHED_FORMULA_CELL_TYPE) return `${field}是没有计算结果的公式，请用 Excel 打开原表、重新计算并保存`;
  if (cellType === PARTIAL_INLINE_CELL_TYPE) return `${field}的文字分段设置了格式，无法完整读取，请用 Excel 打开原表、另存为 .xlsx`;
  if (cellType === 'b') return `${field}是逻辑值（TRUE/FALSE），不是有效内容`;
  // 公式失效留下的错误值也可能已存成文本
  if (cellType === 'e' || EXCEL_ERROR_LITERALS.has(value.toUpperCase())) return `${field}“${value}”是 Excel 错误值`;
  if (hasInnerControlChar(value)) return `${field}中间带有换行等看不见的字符，请在原表中删除`;
  return value ? null : `${field}不能为空`;
}

// values 为内置列序；cellTypeOf(列名) 为单元格类型，返回 undefined 时不核对。problems 非空时该行不合规，category 为 invalid_key / format_error。
function mapDisputeRow({ values, keyCellType, cellTypeOf = () => undefined, sheetName, sourceRow, sourceFile = '' }) {
  const { indexes, keyHeader } = getSourceDefinition(SOURCE_TYPES.DISPUTE);
  const valueOf = (field, cellType) => cellText(values[indexes[field]], cellType);
  const problems = [];
  const read = (field, parse) => {
    try {
      const cellType = cellTypeOf(field);
      const value = valueOf(field, cellType);
      const problem = cellProblem(field, value, cellType);
      if (problem) throw new Error(problem);
      return parse(value);
    } catch (error) {
      problems.push(Object.freeze({ field, message: error.message }));
      return null;
    }
  };
  const mainReconId = valueOf(keyHeader, keyCellType);
  let category = 'format_error';
  const keyProblem = cellProblem(keyHeader, mainReconId, keyCellType)
    || (keyCellType !== undefined && !TEXT_CELL_TYPES.has(keyCellType)
      ? `${keyHeader}必须在 Excel 中存为文本，数值型业务键无法保证无损读取` : null);
  if (keyProblem) {
    category = 'invalid_key';
    problems.push(Object.freeze({ field: keyHeader, message: keyProblem }));
  }
  const row = {
    mainReconId,
    subject: read('公司主体', (value) => value),
    billDate: read('BillDate', (value) => {
      const billDate = normalizeDate(value, { strict: true });
      if (billDate) return billDate;
      throw new Error(isUnsupportedChineseDate(value)
        ? `BillDate“${value}”无法解析为有效日期（写了年、月、日的只认 2026年6月12日 这种写法，请改为 2026-06-12）`
        : `BillDate“${value}”无法解析为有效日期（须是 2000～2099 年的日期）`);
    }),
    settlementCurrency: read('结算币种', (value) => normalizeIncomingVccCurrency(value, '结算币种').businessCurrency),
    settlementAmount: read('结算金额', (value) => canonicalizeVccAmount(amountText(value), '结算金额')),
    receivedAmount: read('实际到账金额', (value) => canonicalizeVccAmount(amountText(value), '实际到账金额')),
    sourceFile,
    sheetName,
    sourceRow,
    hashVersion: DISPUTE_HASH_VERSION
  };
  return {
    ...row,
    contentHash: problems.length === 0 ? disputeContentHash(row) : null,
    category: problems.length === 0 ? null : category,
    problems
  };
}

module.exports = { DISPUTE_HASH_VERSION, disputeContentHash, mapDisputeRow };
