'use strict';

// v3.2.24「余额校验」模式（spec：changes/v3.2.24/feat/balance-check/spec.md §3.4）。
// 余额账单逐行与「设置 → 余额管理」的记录（balance-seeds 文件）按 账号 + 币种 + 日期 比对；余额管理没有的记录补入，
// 生成方式为「余额账单」；已有记录一律不改。本模块不读原始账单、不弹窗：行由 main.js 按余额账单模板映射后传入。

const path = require('node:path');
const {
  BALANCE_SEED_GENERATION_METHODS,
  appendMissingBalanceSeedRecords,
  formatBalanceSeedGenerationMethod,
  getBalanceSeedFilePath,
  readBalanceSeedRecordsStrict,
  splitTemplateName
} = require('../../backend/balance-seed-store');
const { readBalanceAdjustmentsStrict, resolveBalanceAdjustment } = require('../../backend/balance-adjustment-store');
const { normalizeCell, parseDateValue, sumAmounts } = require('../../backend/file-service');

const BALANCE_CHECK_STATUS = Object.freeze({
  matched: '一致',
  mismatched: '不一致',
  added: '余额管理缺失，已补入',
  invalid: '无法校验'
});

// 与制作网银账单核对期末余额同一容差（normalizers.js verifyStatementEndingBalance）：差额的绝对值小于 0.005 为一致。
const BALANCE_CHECK_TOLERANCE = 0.005;

const BALANCE_CHECK_SHEET_NAME = '余额校验结果';
const BALANCE_CHECK_RESULT_HEADERS = Object.freeze([
  '渠道', '账号', '币种', '日期', '余额账单余额', '余额管理余额', '余额管理生成方式',
  '余额附加值', '差额', '校验结果', '说明', '来源文件', '行号'
]);

// 结果表「行号」一格与说明里引用的行号最多写这么长（Excel 单元格上限 32767 字符）；超出时截断并注明总行数。
const ROW_NUMBER_TEXT_LIMIT = 1000;

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatDateLabel(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 余额账单的余额只认明确的金额写法：可带正负号、千分位逗号、小数；整体用括号括起表示负数（会计写法）。
// 其余写法（科学计数法 1e3、带币种符号或文字、多个小数点等）不猜，返回 null，由调用方记为无法校验：
// 明细映射用的清洗（只留数字、小数点和符号）会把 (1,200.50) 读成正数、把 1e3 读成 13，不能用来确定银行原值。
function parseStatementBalance(sourceValue) {
  if (typeof sourceValue === 'number') return Number.isFinite(sourceValue) ? sourceValue : null;
  let text = normalizeCell(sourceValue);
  if (!text) return null;
  let negative = false;
  const bracketed = /^[(（]\s*(.*?)\s*[)）]$/.exec(text);
  if (bracketed) {
    negative = true;
    text = bracketed[1];
    if (/^[+-]/.test(text)) return null;
  }
  if (!/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(text)) return null;
  const value = Number(text.replaceAll(',', ''));
  if (!Number.isFinite(value)) return null;
  return negative ? -value : value;
}

// 余额文件在磁盘上的文件名（不含目录），Unicode 规整并转小写：渠道「A/B-HK」「A:B-London」都写进 A-B.json，
// Windows、macOS 默认的文件系统又不区分大小写。同一批余额账单按它判断「是不是同一个余额文件里的同一条记录」。
function balanceSeedFileKeyOf(ownerName) {
  const bankName = splitTemplateName(ownerName).bankName;
  if (!bankName) return '';
  return path.basename(getBalanceSeedFilePath('', bankName)).normalize('NFC').toLowerCase();
}

function issuesByRowNumber(mappedRows) {
  const byRow = new Map();
  (Array.isArray(mappedRows && mappedRows.issues) ? mappedRows.issues : []).forEach((issue) => {
    if (!issue || !Number.isInteger(Number(issue.rowNumber))) return;
    const rowNumber = Number(issue.rowNumber);
    if (!byRow.has(rowNumber)) byRow.set(rowNumber, new Set());
    byRow.get(rowNumber).add(issue.type);
  });
  return byRow;
}

// 映射后的行（mappedRows[0] 为目标字段表头，其后每行与 rowMetas 同序）→ 余额账单行。
// 四个字段全空的行（空白行、表尾说明等映射后无内容的行）不计入；其余有问题的行保留并注明原因，不静默丢弃：
// 缺字段、日期无效、余额写法无法确认、币种没有匹配到唯一币种、账号等长数字无法核对原值。
function extractBalanceStatementRows({ mappedRows, ownerName, fileName }) {
  const rows = Array.isArray(mappedRows) ? mappedRows : [];
  const header = (rows[0] || []).map((value) => normalizeCell(value));
  const indexOf = (field) => header.indexOf(field);
  const merchantIndex = indexOf('MerchantId');
  const currencyIndex = indexOf('Currency');
  const dateIndex = indexOf('BillDate');
  const balanceIndex = indexOf('Balance');
  const rowMetas = Array.isArray(rows.rowMetas) ? rows.rowMetas : [];
  const rowIssues = issuesByRowNumber(rows);
  const cell = (row, index) => (index >= 0 ? row[index] : '');
  const result = [];

  rows.slice(1).forEach((row, index) => {
    const meta = rowMetas[index] || null;
    const rowNumber = meta && Number.isInteger(Number(meta.sourceRowNumber)) ? Number(meta.sourceRowNumber) : index + 2;
    const merchantId = normalizeCell(cell(row, merchantIndex));
    const currency = normalizeCell(cell(row, currencyIndex));
    const rawDate = cell(row, dateIndex);
    const invalidDateText = meta ? normalizeCell(meta.invalidBillDateText) : '';
    const dateText = invalidDateText || (rawDate instanceof Date ? formatDateLabel(rawDate) : normalizeCell(rawDate));
    // 余额取源值（清洗前，见 buildMappedRows 的 balanceStatement）；没有源值时（直接传入映射结果）取映射后的值，同一规则解析。
    const sourceBalance = meta && Object.prototype.hasOwnProperty.call(meta, 'sourceBalance')
      ? meta.sourceBalance
      : cell(row, balanceIndex);
    const balanceText = normalizeCell(sourceBalance);
    if (!merchantId && !currency && !dateText && !balanceText) return;

    const parsedDate = dateText && !invalidDateText ? parseDateValue(rawDate) : null;
    const balance = balanceText ? parseStatementBalance(sourceBalance) : null;
    const issueTypes = rowIssues.get(rowNumber) || new Set();
    const reasons = [];
    if (!merchantId) reasons.push('缺账号');
    if (issueTypes.has('long-number-unverified')) {
      reasons.push('账号等长数字超出可精确读取的位数，无法确认原值（请把该列设为文本格式后重新导入）');
    }
    if (!currency) reasons.push('缺币种');
    else if (issueTypes.has('currency-unmapped')) reasons.push(`币种「${currency}」未在币种映射表中匹配到唯一币种`);
    if (!parsedDate) reasons.push(dateText ? `日期无效（原文「${dateText}」）` : '缺日期');
    if (balance === null) reasons.push(balanceText ? `余额写法无法确认（原文「${balanceText}」）` : '缺余额');

    result.push({
      ownerName: normalizeCell(ownerName),
      fileName: normalizeCell(fileName),
      rowNumber,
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

// 行号：连续的压成区间（5-7），多个文件时按文件分列；过长时截断并注明总行数，保证结果表总能写出。
function formatRowNumbers(rows) {
  const byFile = new Map();
  rows.forEach((row) => {
    if (!byFile.has(row.fileName)) byFile.set(row.fileName, []);
    byFile.get(row.fileName).push(Number(row.rowNumber));
  });
  const rangesOf = (numbers) => {
    const sorted = Array.from(new Set(numbers)).sort((left, right) => left - right);
    const parts = [];
    let start = null;
    let previous = null;
    sorted.forEach((value) => {
      if (start !== null && value === previous + 1) {
        previous = value;
        return;
      }
      if (start !== null) parts.push(start === previous ? String(start) : `${start}-${previous}`);
      start = value;
      previous = value;
    });
    if (start !== null) parts.push(start === previous ? String(start) : `${start}-${previous}`);
    return parts.join('、');
  };
  const text = byFile.size > 1
    ? Array.from(byFile, ([fileName, numbers]) => `${fileName}:${rangesOf(numbers)}`).join('；')
    : rangesOf(rows.map((row) => Number(row.rowNumber)));
  if (text.length <= ROW_NUMBER_TEXT_LIMIT) return text;
  return `${text.slice(0, ROW_NUMBER_TEXT_LIMIT)}…（共 ${rows.length} 行）`;
}

function sourceOf(rows) {
  const fileNames = [];
  rows.forEach((row) => {
    if (row.fileName && !fileNames.includes(row.fileName)) fileNames.push(row.fileName);
  });
  return { fileName: fileNames.join('、'), rowNumber: formatRowNumbers(rows) };
}

function baseItem(row, rows) {
  return {
    ownerName: row.ownerName,
    bankName: splitTemplateName(row.ownerName).bankName,
    seedFileKey: balanceSeedFileKeyOf(row.ownerName),
    merchantId: row.merchantId,
    currency: row.currency,
    billDate: row.billDate,
    statementBalance: row.balance,
    ...sourceOf(rows)
  };
}

// 同一余额文件 + 账号 + 币种 + 日期 的多行：余额数值完全相同才合并为一条；有任何不同则各行都记为无法校验，不比对、不写入。
// （这里不用校验容差：100 与 100.004 合并后补入哪一个取决于行的先后顺序。）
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
    const key = JSON.stringify([balanceSeedFileKeyOf(row.ownerName), row.merchantId, row.currency, row.billDate]);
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
    if (entry.rows.every((row) => row.balance === first.balance)) {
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

// 差额 = 余额账单余额 − 可比余额，原样写出（判为一致时也不改成 0，结果表里的数字对得上两列余额）。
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
    difference,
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

// items：consolidateBalanceStatementRows 的结果。返回 { results, written }：results 与 items 同序；written 为本次补入的记录。
// 分两步：先读（每个余额文件、每家银行的余额附加值各读一次，均为无损读取——文件损坏或有读不出来的记录即报错，此时还
// 没有任何写入）并比对已有记录；再按余额文件把缺失的记录一次补入（不覆盖，整份文件读一次、写一次）。
function runBalanceCheck({
  items,
  storageRoot,
  readSeeds = readBalanceSeedRecordsStrict,
  readAdjustments = readBalanceAdjustmentsStrict,
  appendMissingSeeds = appendMissingBalanceSeedRecords
}) {
  const list = Array.isArray(items) ? items : [];
  const seedCache = new Map();
  const adjustmentCache = new Map();
  const fileKeyOf = (item) => item.seedFileKey || balanceSeedFileKeyOf(item.ownerName);
  const seedsOf = (item) => {
    const key = fileKeyOf(item);
    if (!seedCache.has(key)) seedCache.set(key, readSeeds(storageRoot, item.bankName));
    return seedCache.get(key);
  };
  const adjustmentsOf = (bankName) => {
    if (!adjustmentCache.has(bankName)) adjustmentCache.set(bankName, readAdjustments(storageRoot, bankName));
    return adjustmentCache.get(bankName);
  };

  const results = new Array(list.length);
  const pendingByFile = new Map();
  list.forEach((item, index) => {
    if (item.invalidReason) {
      results[index] = invalidResult(item);
      return;
    }
    if (!item.bankName) {
      results[index] = invalidResult({ ...item, invalidReason: '渠道名称为空，无法确定余额文件' });
      return;
    }
    // 余额附加值在写入前读好：补入时若发现记录已存在要改按已有记录比对，不能到那时才发现附加值文件读不了。
    const adjustments = adjustmentsOf(item.bankName);
    const existing = findSeed(seedsOf(item), item);
    if (existing) {
      results[index] = compareWithSeed(item, existing, adjustments);
      return;
    }
    const key = fileKeyOf(item);
    if (!pendingByFile.has(key)) pendingByFile.set(key, { bankName: item.bankName, entries: [] });
    pendingByFile.get(key).entries.push({ index, item });
  });

  // 某个余额文件写入失败时，此前已写完的文件不回滚（各文件独立、重跑幂等）：随错误带出，调用方照常写活动日志。
  const written = [];
  try {
    pendingByFile.forEach(({ bankName, entries }) => {
      const outcome = appendMissingSeeds(storageRoot, bankName, entries.map(({ index, item }) => ({
        index,
        templateName: item.ownerName,
        merchantId: item.merchantId,
        currency: item.currency,
        billDate: item.billDate,
        endBalance: item.statementBalance
      })), { generationMethod: BALANCE_SEED_GENERATION_METHODS.balanceStatement });
      if (!outcome || !Array.isArray(outcome.written) || !Array.isArray(outcome.existing)
        || outcome.written.length + outcome.existing.length !== entries.length) {
        throw new Error('余额写入失败：余额文件返回了无法识别的结果');
      }
      outcome.written.forEach(({ incoming, record }) => {
        const item = list[incoming.index];
        written.push({ ...record, ownerName: item.ownerName });
        results[incoming.index] = {
          ...item,
          status: BALANCE_CHECK_STATUS.added,
          seedBalance: null,
          seedGenerationMethod: '',
          adjustment: null,
          difference: null,
          note: `已按余额账单补入余额管理，生成方式为「${BALANCE_SEED_GENERATION_METHODS.balanceStatement}」`
        };
      });
      // 读取比对之后被别处写入了同一条：不覆盖，按现有记录比对。
      outcome.existing.forEach(({ incoming, record }) => {
        const item = list[incoming.index];
        results[incoming.index] = compareWithSeed(item, record, adjustmentsOf(item.bankName));
      });
    });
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
  balanceSeedFileKeyOf,
  buildBalanceCheckSheetRows,
  consolidateBalanceStatementRows,
  extractBalanceStatementRows,
  formatBalanceCheckSummary,
  parseStatementBalance,
  runBalanceCheck,
  summarizeBalanceCheckResults
};
