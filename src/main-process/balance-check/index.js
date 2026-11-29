'use strict';

// v3.2.24「余额校验」模式（spec：changes/v3.2.24/feat/balance-check/spec.md §3.4）。
// 余额账单逐行与「设置 → 余额管理」的记录（balance-seeds 文件）按 账号 + 币种 + 日期 比对；余额管理没有的记录补入，
// 生成方式为「余额账单」；已有记录一律不改。本模块不读原始账单、不弹窗：行由 main.js 按余额账单模板映射后传入。

const {
  BALANCE_SEED_GENERATION_METHODS,
  formatBalanceSeedGenerationMethod,
  readBalanceSeedRecords,
  splitTemplateName,
  upsertBalanceSeedRecord
} = require('../../backend/balance-seed-store');
const { readBalanceAdjustments, resolveBalanceAdjustment } = require('../../backend/balance-adjustment-store');
const { normalizeCell, parseDateValue, parseNumericValue, sumAmounts } = require('../../backend/file-service');

const BALANCE_CHECK_STATUS = Object.freeze({
  matched: '一致',
  mismatched: '不一致',
  added: '余额管理缺失，已补入',
  invalid: '无法校验'
});

// 与制作网银账单核对期末余额同一容差（normalizers.js verifyStatementEndingBalance）。
const BALANCE_CHECK_TOLERANCE = 0.005;

const BALANCE_CHECK_SHEET_NAME = '余额校验结果';
const BALANCE_CHECK_RESULT_HEADERS = Object.freeze([
  '渠道', '账号', '币种', '日期', '余额账单余额', '余额管理余额', '余额管理生成方式',
  '余额附加值', '差额', '校验结果', '说明', '来源文件', '行号'
]);

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatDateLabel(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function sameAmount(left, right) {
  return Math.abs(sumAmounts([left, -right])) < BALANCE_CHECK_TOLERANCE;
}

// 映射后的行（mappedRows[0] 为目标字段表头，其后每行与 rowMetas 同序）→ 余额账单行。
// 四个字段全空的行（空白行、表尾说明等映射后无内容的行）不计入；其余缺字段的行保留并注明原因，不静默丢弃。
function extractBalanceStatementRows({ mappedRows, ownerName, fileName }) {
  const rows = Array.isArray(mappedRows) ? mappedRows : [];
  const header = (rows[0] || []).map((value) => normalizeCell(value));
  const indexOf = (field) => header.indexOf(field);
  const merchantIndex = indexOf('MerchantId');
  const currencyIndex = indexOf('Currency');
  const dateIndex = indexOf('BillDate');
  const balanceIndex = indexOf('Balance');
  const rowMetas = Array.isArray(rows.rowMetas) ? rows.rowMetas : [];
  const cell = (row, index) => (index >= 0 ? row[index] : '');
  const result = [];

  rows.slice(1).forEach((row, index) => {
    const merchantId = normalizeCell(cell(row, merchantIndex));
    const currency = normalizeCell(cell(row, currencyIndex));
    const rawDate = cell(row, dateIndex);
    const rawBalance = cell(row, balanceIndex);
    const dateText = rawDate instanceof Date ? formatDateLabel(rawDate) : normalizeCell(rawDate);
    const balanceText = normalizeCell(rawBalance);
    if (!merchantId && !currency && !dateText && !balanceText) return;

    const parsedDate = dateText ? parseDateValue(rawDate) : null;
    const balance = balanceText ? parseNumericValue(rawBalance) : null;
    const reasons = [];
    if (!merchantId) reasons.push('缺账号');
    if (!currency) reasons.push('缺币种');
    if (!parsedDate) reasons.push('日期缺失或无效');
    if (balance === null) reasons.push(balanceText ? '余额不是有效数字' : '缺余额');

    const meta = rowMetas[index];
    result.push({
      ownerName: normalizeCell(ownerName),
      fileName: normalizeCell(fileName),
      rowNumber: meta && Number.isInteger(Number(meta.sourceRowNumber)) ? Number(meta.sourceRowNumber) : index + 2,
      merchantId,
      currency,
      billDate: parsedDate ? formatDateLabel(parsedDate) : dateText,
      balance,
      balanceText,
      invalidReason: reasons.join('、')
    });
  });

  return result;
}

function sourceOf(rows) {
  const fileNames = [];
  rows.forEach((row) => {
    if (row.fileName && !fileNames.includes(row.fileName)) fileNames.push(row.fileName);
  });
  // 多个文件时行号带文件名，避免「第 3 行」不知道是哪份文件的。
  const rowNumbers = fileNames.length > 1
    ? rows.map((row) => `${row.fileName}:${row.rowNumber}`)
    : rows.map((row) => String(row.rowNumber));
  return { fileName: fileNames.join('、'), rowNumber: rowNumbers.join('、') };
}

function baseItem(row, rows) {
  return {
    ownerName: row.ownerName,
    bankName: splitTemplateName(row.ownerName).bankName,
    merchantId: row.merchantId,
    currency: row.currency,
    billDate: row.billDate,
    statementBalance: row.balance,
    ...sourceOf(rows)
  };
}

// 同一渠道（银行段）+ 账号 + 币种 + 日期 的多行：余额相同合并为一条；不同则各行都记为无法校验，不比对、不写入。
function consolidateBalanceStatementRows(rows) {
  // 保持首次出现的顺序：无效行原位保留，同键的行归到首行的位置。
  const ordered = [];
  const groups = new Map();

  (Array.isArray(rows) ? rows : []).forEach((row) => {
    if (row.invalidReason) {
      ordered.push({
        item: {
          ...baseItem(row, [row]),
          statementBalance: row.balance === null ? row.balanceText : row.balance,
          invalidReason: row.invalidReason
        }
      });
      return;
    }
    const bankName = splitTemplateName(row.ownerName).bankName;
    const key = JSON.stringify([bankName, row.merchantId, row.currency, row.billDate]);
    let group = groups.get(key);
    if (!group) {
      group = { rows: [] };
      groups.set(key, group);
      ordered.push(group);
    }
    group.rows.push(row);
  });

  const result = [];
  ordered.forEach((entry) => {
    if (entry.item) {
      result.push(entry.item);
      return;
    }
    const [first] = entry.rows;
    if (entry.rows.every((row) => sameAmount(row.balance, first.balance))) {
      result.push(baseItem(first, entry.rows));
      return;
    }
    const conflictRows = sourceOf(entry.rows).rowNumber;
    entry.rows.forEach((row) => {
      result.push({
        ...baseItem(row, [row]),
        invalidReason: `余额账单内不一致：同一账号、币种、日期有多个不同余额（第 ${conflictRows} 行）`
      });
    });
  });
  return result;
}

function findSeed(seedRecords, item) {
  return (Array.isArray(seedRecords) ? seedRecords : []).find((record) => (
    record.merchantId === item.merchantId
    && record.currency === item.currency
    && record.billDate === item.billDate
  )) || null;
}

// 生成的记录（账单里的余额 / 通过发生额计算）存的是输出值，已含截至该日的余额附加值：先扣回，按银行原值比对。
// 人工录入、余额账单存的就是银行原值。与 statement-generation-business.js statementSeedOriginalBalance 同口径。
function comparableSeedBalance(seed, balanceAdjustments) {
  const method = normalizeCell(seed.generationMethod);
  const includesAdjustment = method === BALANCE_SEED_GENERATION_METHODS.statement
    || method === BALANCE_SEED_GENERATION_METHODS.calculated;
  if (!includesAdjustment) return { comparable: seed.endBalance, adjustment: null };
  const adjustment = resolveBalanceAdjustment(Array.isArray(balanceAdjustments) ? balanceAdjustments : [], {
    merchantId: seed.merchantId,
    currency: seed.currency,
    dateLabel: seed.billDate
  });
  return {
    comparable: adjustment ? sumAmounts([seed.endBalance, -adjustment]) : seed.endBalance,
    adjustment: adjustment || 0
  };
}

function compareWithSeed(item, seed, balanceAdjustments) {
  const { comparable, adjustment } = comparableSeedBalance(seed, balanceAdjustments);
  const difference = sumAmounts([item.statementBalance, -comparable]);
  const matched = Math.abs(difference) < BALANCE_CHECK_TOLERANCE;
  return {
    ...item,
    status: matched ? BALANCE_CHECK_STATUS.matched : BALANCE_CHECK_STATUS.mismatched,
    seedBalance: seed.endBalance,
    seedGenerationMethod: formatBalanceSeedGenerationMethod(seed.generationMethod),
    adjustment,
    difference: matched ? 0 : difference,
    note: adjustment
      ? `余额管理余额已含余额附加值 ${adjustment}，按扣回后的 ${comparable} 比对`
      : ''
  };
}

function invalidResult(item) {
  return {
    ...item,
    status: BALANCE_CHECK_STATUS.invalid,
    seedBalance: null,
    seedGenerationMethod: '',
    adjustment: null,
    difference: null,
    note: item.invalidReason
  };
}

// items：consolidateBalanceStatementRows 的结果。按银行段读一次余额文件与余额附加值；缺失的记录逐条补入（不覆盖）。
// 返回 { results, written }：results 与 items 同序；written 为本次补入的记录（供活动日志）。
function runBalanceCheck({
  items,
  storageRoot,
  readSeeds = readBalanceSeedRecords,
  readAdjustments = readBalanceAdjustments,
  upsertSeed = upsertBalanceSeedRecord
}) {
  const seedCache = new Map();
  const adjustmentCache = new Map();
  const seedsOf = (bankName) => {
    if (!seedCache.has(bankName)) seedCache.set(bankName, readSeeds(storageRoot, bankName));
    return seedCache.get(bankName);
  };
  const adjustmentsOf = (bankName) => {
    if (!adjustmentCache.has(bankName)) adjustmentCache.set(bankName, readAdjustments(storageRoot, bankName));
    return adjustmentCache.get(bankName);
  };
  const written = [];

  const checkItem = (item) => {
    if (item.invalidReason) return invalidResult(item);
    if (!item.bankName) return invalidResult({ ...item, invalidReason: '渠道名称为空，无法确定余额文件' });

    const existing = findSeed(seedsOf(item.bankName), item);
    if (existing) return compareWithSeed(item, existing, adjustmentsOf(item.bankName));

    const outcome = upsertSeed(storageRoot, {
      templateName: item.ownerName,
      merchantId: item.merchantId,
      currency: item.currency,
      billDate: item.billDate,
      endBalance: item.statementBalance,
      generationMethod: BALANCE_SEED_GENERATION_METHODS.balanceStatement,
      overwrite: false
    });
    // 读取之后被别处写入了同一条：不覆盖，按现有记录比对。
    if (outcome && outcome.status === 'confirm-overwrite' && outcome.existingRecord) {
      seedCache.delete(item.bankName);
      return compareWithSeed(item, outcome.existingRecord, adjustmentsOf(item.bankName));
    }
    if (!outcome || outcome.status !== 'success') {
      throw new Error('余额写入失败：余额文件返回了无法识别的结果');
    }
    seedsOf(item.bankName).push(outcome.record);
    written.push({ ...outcome.record, ownerName: item.ownerName });
    return {
      ...item,
      status: BALANCE_CHECK_STATUS.added,
      seedBalance: null,
      seedGenerationMethod: '',
      adjustment: null,
      difference: null,
      note: `已按余额账单补入余额管理，生成方式为「${BALANCE_SEED_GENERATION_METHODS.balanceStatement}」`
    };
  };

  // 中途失败（如另一家银行的余额文件损坏）时，此前已补入的记录不回滚（逐条独立、重跑幂等）：
  // 随错误带出，调用方照常写活动日志，补入不留无记录的写入。
  let results;
  try {
    results = (Array.isArray(items) ? items : []).map(checkItem);
  } catch (error) {
    if (error && typeof error === 'object') error.balanceCheckWritten = written;
    throw error;
  }

  return { results, written };
}

function summarizeBalanceCheckResults(results) {
  const summary = { total: 0, matched: 0, mismatched: 0, added: 0, invalid: 0 };
  (Array.isArray(results) ? results : []).forEach((result) => {
    summary.total += 1;
    if (result.status === BALANCE_CHECK_STATUS.matched) summary.matched += 1;
    else if (result.status === BALANCE_CHECK_STATUS.mismatched) summary.mismatched += 1;
    else if (result.status === BALANCE_CHECK_STATUS.added) summary.added += 1;
    else summary.invalid += 1;
  });
  return summary;
}

function formatBalanceCheckSummary(summary) {
  return `共 ${summary.total} 条：一致 ${summary.matched}，不一致 ${summary.mismatched}，`
    + `缺失已补入 ${summary.added}，无法校验 ${summary.invalid}`;
}

function blankIfNull(value) {
  return value === null || value === undefined ? '' : value;
}

// 结果工作表：首行为表头。账号、币种、日期按文本写出；金额按数值写出。
function buildBalanceCheckSheetRows(results) {
  const rows = [BALANCE_CHECK_RESULT_HEADERS.slice()];
  (Array.isArray(results) ? results : []).forEach((result) => {
    rows.push([
      result.ownerName || '',
      result.merchantId || '',
      result.currency || '',
      result.billDate || '',
      blankIfNull(result.statementBalance),
      blankIfNull(result.seedBalance),
      result.seedGenerationMethod || '',
      blankIfNull(result.adjustment),
      blankIfNull(result.difference),
      result.status || '',
      result.note || '',
      result.fileName || '',
      result.rowNumber || ''
    ]);
  });
  return rows;
}

module.exports = {
  BALANCE_CHECK_RESULT_HEADERS,
  BALANCE_CHECK_SHEET_NAME,
  BALANCE_CHECK_STATUS,
  BALANCE_CHECK_TOLERANCE,
  buildBalanceCheckSheetRows,
  consolidateBalanceStatementRows,
  extractBalanceStatementRows,
  formatBalanceCheckSummary,
  runBalanceCheck,
  summarizeBalanceCheckResults
};
