'use strict';

// v3.2.29 VCC拒付明细逐行校验与规范化（预检、导入、导出复核共用同一份规则）。
const crypto = require('node:crypto');
const { canonicalizeVccAmount } = require('./amount-rules');
const { SOURCE_TYPES, getSourceDefinition } = require('./definitions');
const { TEXT_CELL_TYPES, normalizeDate, normalizeIncomingVccCurrency } = require('./row-mapper');

const DISPUTE_HASH_VERSION = 1;
// 公司主体会成为通道明细的主体：公式失效留下的 Excel 错误值不可能是主体，预检就拦下。
const EXCEL_ERROR_TEXT = /^#(?:N\/A|REF!|VALUE!|NAME\?|DIV\/0!|NULL!|NUM!)$/i;

function text(value) {
  return String(value == null ? '' : value).trim();
}

// 数值单元格经 Excel 另存后按 17 位写出（4.35 → 4.3499999999999996），Excel 里看到的仍是 4.35。
// 仅当 15 位写法与原值是同一个双精度数时按 15 位取值；真正超精度的金额照旧报错。
function amountText(value) {
  const raw = text(value);
  if (raw.replace(/e.*$/i, '').replace(/\D/g, '').replace(/^0+/, '').length <= 15) return raw;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return raw;
  const rounded = parsed.toPrecision(15);
  return Number(rounded) === parsed ? rounded : raw;
}

// 比对内容只含匹配与回填用到的列；其余列（如系统更新时间）变化不算内容变化。
function disputeContentHash(row) {
  return crypto.createHash('sha256').update(JSON.stringify([
    row.mainReconId, row.subject, row.billDate, row.settlementCurrency, row.settlementAmount, row.receivedAmount
  ]), 'utf8').digest('hex');
}

// values 为内置列序。problems 非空时该行不合规，category 为 invalid_key / format_error。
function mapDisputeRow({ values, keyCellType, sheetName, sourceRow, sourceFile = '' }) {
  const { indexes, keyHeader } = getSourceDefinition(SOURCE_TYPES.DISPUTE);
  const valueOf = (field) => values[indexes[field]];
  const problems = [];
  const read = (field, parse) => {
    try {
      if (!text(valueOf(field))) throw new Error(`${field}不能为空`);
      return parse(valueOf(field));
    } catch (error) {
      problems.push(Object.freeze({ field, message: error.message }));
      return null;
    }
  };
  const mainReconId = text(valueOf(keyHeader));
  let category = 'format_error';
  if (!mainReconId) {
    category = 'invalid_key';
    problems.push(Object.freeze({ field: keyHeader, message: `${keyHeader}不能为空或仅含空白` }));
  } else if (keyCellType !== undefined && !TEXT_CELL_TYPES.has(keyCellType)) {
    category = 'invalid_key';
    problems.push(Object.freeze({
      field: keyHeader,
      message: `${keyHeader}必须在 Excel 中存为文本，数值型业务键无法保证无损读取`
    }));
  }
  const row = {
    mainReconId,
    subject: read('公司主体', (value) => {
      if (EXCEL_ERROR_TEXT.test(text(value))) throw new Error(`公司主体“${text(value)}”是 Excel 错误值`);
      return text(value);
    }),
    billDate: read('BillDate', (value) => {
      const billDate = normalizeDate(value);
      if (!billDate) throw new Error(`BillDate“${text(value)}”无法解析为有效日期`);
      return billDate;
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
