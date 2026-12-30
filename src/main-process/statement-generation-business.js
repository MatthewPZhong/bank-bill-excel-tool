'use strict';

const fs = require('node:fs');
const path = require('node:path');

const {
  BALANCE_SEED_GENERATION_METHODS,
  ORIGINAL_VALUE_SEED_GENERATION_METHODS,
  findPreviousBalanceSeed,
  describeOriginalValueSeedSource,
  formatBalanceSeedGenerationMethod,
  isOriginalValueSeedMethod,
  readBalanceSeedRecords,
  splitTemplateName
} = require('../backend/balance-seed-store');
const { readBalanceAdjustments, resolveBalanceAdjustment } = require('../backend/balance-adjustment-store');
const {
  buildDetailExportRows,
  calculateEndingBalanceFromAmounts,
  extractHeaders,
  FileValidationError,
  normalizeCell,
  parseDateValue,
  parseNumericValue,
  sumAmounts,
  verifyStatementEndingBalance,
  writeBalanceWorkbook,
  writeWorkbookRows
} = require('../backend/file-service');
const { isZeroOrBlankAmount } = require('../backend/file-service/normalizers');
const {
  cloneRowsWithMetadata,
  getStatementSessionEntries,
  mergeMappedDetailRows,
  resolveSinglePreparedFieldValue
} = require('./statement-session');
const { createBalanceSourceCheck } = require('./statement-balance-sources');
const {
  createStatementGenerationHelpers,
  noValidBillDateError,
  parseRequiredBillDateCell,
  pendingBalanceSeedAccounts,
  requireBillDateIndex,
  balanceAccountKey,
  selectBalanceAccountRows,
  statementOutputName
} = require('./statement-generation');

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatDateLabel(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function today() {
  return formatDateLabel(new Date());
}

function buildDateRangeLabel(billDates) {
  const sorted = [...new Set(billDates)].sort();
  if (sorted.length === 0) return '';
  return sorted.length === 1 ? sorted[0] : `${sorted[0]}~${sorted[sorted.length - 1]}`;
}

function buildFieldIndexMap(headerRow) {
  const result = new Map();
  headerRow.forEach((value, index) => {
    const key = normalizeCell(value);
    if (key && !result.has(key)) result.set(key, index);
  });
  return result;
}

// 必填口径与写出前的只读校验共用（见 statement-generation.js 的 requireBillDateIndex、parseRequiredBillDateCell）
function parseRequiredBillDates(detailRows) {
  const index = requireBillDateIndex(detailRows[0] || []);
  const dates = [];
  for (const row of detailRows.slice(1)) {
    const parsed = parseRequiredBillDateCell(row[index]);
    if (parsed) dates.push(formatDateLabel(parsed));
  }
  if (!dates.length) throw noValidBillDateError();
  return dates;
}

function numeric(raw, label, allowBlank) {
  if (!normalizeCell(raw)) return allowBlank ? null : 0;
  const value = parseNumericValue(raw);
  if (value === null) throw new FileValidationError('FILE_READ', `${label} 不是有效数字`);
  return value;
}

function balanceTemplateRow(fields, values) {
  const normalized = new Map(Object.entries(values).map(([key, value]) => [normalizeCell(key), value]));
  return fields.map((field) => {
    const normalizedField = normalizeCell(field);
    return normalized.has(normalizedField) ? normalized.get(normalizedField) : '';
  });
}

function balancePrompt(templateName, bankName, merchantId, currency, targetBillDate) {
  return { templateName, bankName, merchantId, currency, targetBillDate };
}

function resolveSeedRecord(resolver, prompt) {
  const seed = typeof resolver === 'function' ? resolver(prompt) : null;
  if (!seed || seed.endBalance === null || seed.endBalance === undefined) return null;
  return seed;
}

// 工具生成的余额（账单里的余额 / 通过发生额计算）是输出值，已含截至那天的余额附加值
function seedIncludesAdjustment(seed) {
  const generationMethod = normalizeCell(seed.generationMethod);
  return generationMethod === BALANCE_SEED_GENERATION_METHODS.statement
    || generationMethod === BALANCE_SEED_GENERATION_METHODS.calculated;
}

// 账单里的余额首日按种子推导多候选余额时取账单原值：生成的种子（账单里的余额 / 通过发生额计算）
// 是输出值，已含截至种子日的余额附加值，先扣回；人工录入的种子按账单原值（与发生额计算以人工种子为起点、叠加全部附加值同口径）。
function statementSeedOriginalBalance(seed, balanceAdjustments, { merchantId, currency }) {
  if (!seedIncludesAdjustment(seed)) return seed.endBalance;
  const seedAdjustment = resolveBalanceAdjustment(balanceAdjustments, {
    merchantId, currency, dateLabel: normalizeCell(seed.billDate)
  });
  return seedAdjustment ? sumAmounts([seed.endBalance, -seedAdjustment]) : seed.endBalance;
}

function requireSeedRecord(resolver, prompt) {
  const seed = resolveSeedRecord(resolver, prompt);
  if (seed) return seed;
  throw new FileValidationError('BALANCE_SEED_REQUIRED', '因首次导入余额，请导入上一个账单日余额用于余额校验', {
    context: prompt
  });
}

const BALANCE_SEED_MISMATCH_MESSAGE = '上一账单日余额与账单对不上，请核对后重新补录';

// 已有种子但首日多个候选余额都对不上（v3.2.16 D7）：仍走补录提示，附上种子与当日收支、候选余额，
// 让用户知道是已有余额填错了，而不是缺余额；补录弹窗据此说明原因并预填种子日期与金额。
// 种子日期与首日之间缺日期时（v3.2.17 D3）写明缺的日期，建议补录首日前一天（不预填种子金额）。
function buildBalanceSeedMismatch({ seed, anchor, dateLabel, verification }) {
  const gap = Boolean(anchor.date) && isBalanceDateGap(anchor.date, dateLabel);
  return {
    seedDate: anchor.date,
    seedBalance: seed.endBalance,
    // 只用于提示文案：按显示名称（「账单里的余额」显示为「明细账单里的余额」，v3.2.24）
    seedGenerationMethod: formatBalanceSeedGenerationMethod(
      normalizeCell(seed.generationMethod) || BALANCE_SEED_GENERATION_METHODS.manual
    ),
    anchorBalance: anchor.balance,
    billDate: dateLabel,
    creditAmount: verification.creditAmountSum,
    debitAmount: verification.debitAmountSum,
    expectedBalance: verification.expectedBalance,
    statementBalances: Array.isArray(verification.candidateBalances) ? verification.candidateBalances.slice() : [],
    missingFrom: gap ? shiftDateLabel(anchor.date, 1) : '',
    missingTo: gap ? shiftDateLabel(dateLabel, -1) : '',
    suggestedSeedDate: gap ? shiftDateLabel(dateLabel, -1) : anchor.date
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const BALANCE_GAP_CONFIRM_MESSAGE = '账单日期不连续，请确认是否补录断档前一日的期末余额';

function dateLabelToUtcDay(dateLabel) {
  const [year, month, day] = String(dateLabel).split('-').map(Number);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function utcDayToDateLabel(utcDay) {
  const date = new Date(utcDay * DAY_MS);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function shiftDateLabel(dateLabel, days) {
  return utcDayToDateLabel(dateLabelToUtcDay(dateLabel) + days);
}

// 按自然日判断：锚点日期的下一天早于当前账单日即为断档。
function isBalanceDateGap(anchorDate, dateLabel) {
  return dateLabelToUtcDay(dateLabel) - dateLabelToUtcDay(anchorDate) > 1;
}

// 账单里的余额非首日多个余额都对不上（D7）：写明账号与币种；与上一账单日之间缺日期时写明缺的日期（D13）。
function buildStatementBalanceUnresolvedMessage({ merchantId, currency, dateLabel, anchorDate }) {
  const message = `银行账号 ${merchantId}${currency ? `（${currency}）` : ' '}${dateLabel} 的期末余额无法根据收支金额推导`;
  if (!anchorDate || !isBalanceDateGap(anchorDate, dateLabel)) return message;
  const missingFrom = shiftDateLabel(anchorDate, 1);
  const missingTo = shiftDateLabel(dateLabel, -1);
  const singleDay = missingFrom === missingTo;
  return `${message}：上一账单日是 ${anchorDate}，中间缺 ${singleDay ? missingFrom : `${missingFrom} ~ ${missingTo}`}，`
    + `请核对导入的账单是否漏了${singleDay ? '这天' : '这几天'}的交易`;
}

function balanceGapKey({ templateName, merchantId, currency, anchorDate, targetBillDate }) {
  return [templateName, merchantId, currency, anchorDate, targetBillDate]
    .map((value) => normalizeCell(value))
    .join('|');
}

const BALANCE_MISMATCH_CONFIRM_MESSAGE = '账单余额与上一日余额加当日收支不一致，请核查或确认按账单余额生成';
const BALANCE_MISMATCH_KEY_PREFIX = 'mismatch';

// 余额不一致确认键（按分）：上一日余额的日期与金额、当日收入与支出合计、账单余额任一变化需重新确认。
// 与断档键共用确认集合，以前缀区分。
function balanceMismatchKey({
  templateName,
  merchantId,
  currency,
  billDate,
  anchorDate,
  anchorBalance,
  creditAmount,
  debitAmount,
  statementBalance
}) {
  return [
    BALANCE_MISMATCH_KEY_PREFIX,
    templateName,
    merchantId,
    currency,
    billDate,
    anchorDate,
    Number(anchorBalance).toFixed(2),
    Number(creditAmount).toFixed(2),
    Number(debitAmount).toFixed(2),
    Number(statementBalance).toFixed(2)
  ].map((value) => normalizeCell(value)).join('|');
}

// 被替换的是余额账单补入的记录时写明来源（v3.2.24，见 describeOriginalValueSeedSource）
const balanceSeedReplaceConfirmMessage = (replacements) => `${describeOriginalValueSeedSource(
  replacements.map((replacement) => replacement.generationMethod)
)}的期末余额与本次余额不一致，请核查或确认替换`;
const BALANCE_SEED_REPLACE_KEY_PREFIX = 'seed-replace';

// 人工补录替换确认键（按分）：人工补录值或本次余额（原值）变化需重新确认。与断档、不一致键共用确认集合，以前缀区分。
function balanceSeedReplaceKey({ templateName, merchantId, currency, billDate, manualBalance, balance }) {
  return [
    BALANCE_SEED_REPLACE_KEY_PREFIX,
    templateName,
    merchantId,
    currency,
    billDate,
    Number(manualBalance).toFixed(2),
    Number(balance).toFixed(2)
  ].map((value) => normalizeCell(value)).join('|');
}

// 两个余额按分比较：各自保留两位小数后不同才算不同
const isSameToCent = (left, right) => Number(Number(left).toFixed(2)) === Number(Number(right).toFixed(2));

const BALANCE_SOURCE_CONFIRM_MESSAGE = '当天余额已由别的账单算出，这次的账单没有包含那些交易，请返回重选或确认覆盖';
const BALANCE_SOURCE_KEY_PREFIX = 'source';

// 覆盖别的账单算出的余额的确认键（v3.2.38）：已有余额的来源（没有来源的旧记录按金额）、这次的来源任一变化需重新确认。
//   不含本次余额：确认之后才补录上一账单日余额、改了本次余额的，不重复询问
function balanceSourceKey({ templateName, merchantId, currency, billDate, existing, sourceFiles }) {
  const identityOf = (files) => files.map(({ sha256, rowCount, rowsDigest }) => [sha256, rowCount, rowsDigest]);
  return `${BALANCE_SOURCE_KEY_PREFIX}|${JSON.stringify([
    templateName, merchantId, currency, billDate,
    existing.sourceFiles ? identityOf(existing.sourceFiles) : Number(existing.endBalance).toFixed(2),
    sourceFiles ? identityOf(sourceFiles) : null
  ])}`;
}

// 账户（无歧义的 balanceAccountKey）+ 账单日期；日期为 YYYY-MM-DD，不含 @（release 审查：原样拼接时含 @@ 的不同账户同日的
//   人工补录会互相遮住，回写不触发替换确认）
function balanceSeedRecordKey(record) {
  return `${balanceAccountKey(normalizeCell(record.merchantId), normalizeCell(record.currency))}@@${normalizeCell(record.billDate)}`;
}

// 同一账单日的人工补录种子：按 账户 + 日期（balanceSeedRecordKey）索引（未写生成方式的旧记录按人工录入读取）。
// seenManualBalanceSeeds（可选，本次运行里见过的人工补录，key 同上）：先按当前种子同步——当前为人工补录的记下
// 最新值，已没有种子的日期去掉（用户删除）；某日当前为工具生成、而这里记着人工补录时，仍按该人工补录比对。
// 工具按同值回写把人工补录改成工具生成后，与该日余额不同的回写仍须确认替换（v3.2.16 Codex 审查 P1）。
function indexManualBalanceSeeds(existingBalanceSeeds, seenManualBalanceSeeds = null) {
  const currentRecords = (Array.isArray(existingBalanceSeeds) ? existingBalanceSeeds : []).filter(Boolean);
  // v3.2.24：「余额账单」种子与人工录入同口径（银行原值），与同日生成结果不一致时同样须确认替换。
  const isManual = (record) => isOriginalValueSeedMethod(record.generationMethod) &&
    record.endBalance !== null && record.endBalance !== undefined;
  const index = new Map();
  const generatedKeys = new Set();
  currentRecords.forEach((record) => {
    if (isManual(record)) index.set(balanceSeedRecordKey(record), record);
    else generatedKeys.add(balanceSeedRecordKey(record));
  });
  if (seenManualBalanceSeeds instanceof Map) {
    const currentKeys = new Set(currentRecords.map(balanceSeedRecordKey));
    [...seenManualBalanceSeeds.keys()].forEach((key) => {
      if (!currentKeys.has(key)) seenManualBalanceSeeds.delete(key);
    });
    index.forEach((record, key) => seenManualBalanceSeeds.set(key, { ...record }));
    generatedKeys.forEach((key) => {
      if (seenManualBalanceSeeds.has(key)) index.set(key, seenManualBalanceSeeds.get(key));
    });
  }
  return index;
}

// 余额链的账户键：MerchantId + 币种（均已规整）。deriveBalanceRecords、scanBalanceSeedStatus 与
//   resolveAccountBalanceModes 共用，保证按账户取余额方式时与余额分组同口径。
const BALANCE_MODE_ORDER = Object.freeze(['none', 'statement', 'calculated']);

// v3.2.21（D2、D3）：渠道组内子模板余额方式不同时，按条目（各自子模板的余额方式）收集账户 → 余额方式。
//   entries：[{ templateName, balanceMode: 'none' | 'statement' | 'calculated', detailRows }]
//   同一账户出现在不同余额方式的条目中即为冲突。不参与判断的行：
//   - MerchantId 为空：无法归属账户（如多大账号模板在选择大账号之前的临时行），选定账号后生成前再判断一次。
//     账单日期为空的行照常参与：账户由 MerchantId + 币种确定，这类行同样进明细（release 审查：不出余额子模板中
//     无日期的支出与另一子模板同账户的收入不能因此放行，否则余额只计其中一部分）；
//   - 收支都为空或 0 的行（口径同 buildDetailExportRows 跳过的行）：不进明细也不进余额。收支同时有值的行照常参与，
//     它会让生成报错，不能因跳过它而放行冲突、让多组生成先写出前几组。
//   判断冲突时币种不区分大小写（同一账户的 usd / USD 是同一条余额链）；modeByAccount 仍按余额分组的原样账户键
//   （balanceAccountKey），不改变种子查找口径。
function resolveAccountBalanceModes(entries = []) {
  const accounts = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const rows = entry && Array.isArray(entry.detailRows) ? entry.detailRows : [];
    if (rows.length < 2) continue;
    const indexes = buildFieldIndexMap(Array.isArray(rows[0]) ? rows[0] : []);
    const merchantIndex = indexes.get('MerchantId');
    const currencyIndex = indexes.get('Currency');
    const creditIndex = indexes.get('Credit Amount');
    const debitIndex = indexes.get('Debit Amount');
    if (merchantIndex === undefined) continue;
    for (const row of rows.slice(1)) {
      if (!Array.isArray(row)) continue;
      const merchantId = normalizeCell(row[merchantIndex]);
      if (!merchantId) continue;
      if (
        creditIndex !== undefined && debitIndex !== undefined
        && isZeroOrBlankAmount(row[creditIndex]) && isZeroOrBlankAmount(row[debitIndex])
      ) continue;
      const currency = currencyIndex === undefined ? '' : normalizeCell(row[currencyIndex]);
      const compareKey = balanceAccountKey(merchantId, currency.toUpperCase());
      if (!accounts.has(compareKey)) {
        accounts.set(compareKey, { merchantId, currency, keys: new Set(), modes: new Set(), templates: new Map() });
      }
      const account = accounts.get(compareKey);
      account.keys.add(balanceAccountKey(merchantId, currency));
      account.modes.add(entry.balanceMode);
      const templateKey = `${entry.templateName}@@${entry.balanceMode}`;
      if (!account.templates.has(templateKey)) {
        account.templates.set(templateKey, { templateName: entry.templateName, balanceMode: entry.balanceMode });
      }
    }
  }
  const modeByAccount = {};
  const conflicts = [];
  for (const account of accounts.values()) {
    if (account.modes.size === 1) {
      const mode = [...account.modes][0];
      account.keys.forEach((key) => { modeByAccount[key] = mode; });
      continue;
    }
    conflicts.push({
      merchantId: account.merchantId,
      currency: account.currency,
      templates: [...account.templates.values()].sort((left, right) => (
        BALANCE_MODE_ORDER.indexOf(left.balanceMode) - BALANCE_MODE_ORDER.indexOf(right.balanceMode)
      ))
    });
  }
  conflicts.sort((left, right) =>
    left.merchantId.localeCompare(right.merchantId, 'zh-Hans-CN') ||
    left.currency.localeCompare(right.currency, 'zh-Hans-CN'));
  return { modeByAccount, conflicts };
}

function deriveBalanceRecords({
  detailRows,
  templateName,
  balanceTemplateFields,
  mode = 'statement',
  // v3.2.21（D2）：账户键 → 余额方式。给出时各账户按自己的方式生成（渠道组内子模板余额方式不同）；
  //   表中没有的账户按 mode。不给时全部按 mode，行为与此前一致。
  modeByAccount = null,
  resolvePreviousBalanceSeed = null,
  balanceAdjustments = [],
  acknowledgedBalanceGapKeys = null,
  acknowledgedBalanceMismatchKeys = null,
  existingBalanceSeeds = [],
  seenManualBalanceSeeds = null,
  acknowledgedBalanceSeedReplaceKeys = null,
  // v3.2.26：「单一日期文件过滤原始账单」去掉了明细的 账户 + 日期。这几天已经做过、余额在余额管理里，不是缺失的日期：
  //   文件里前后两天之间夹着这样的一天时，从余额管理的余额接着算，不从文件里更早的那一天接着算。
  filteredDays = null,
  // v3.2.38：这次导入的全部文件（不分模板组）。给出时核对当天已有余额的来源、余额记录写明来源，见 statement-balance-sources.js；
  //   droppedSourceRows 为处理时去掉的行 [{ row, sourceFile, sourceRowNumber, uncounted }]，uncounted 为去掉它、又没有计入的设置
  importSourceFiles = null,
  droppedSourceRows = [],
  acknowledgedBalanceSourceKeys = null
}) {
  const indexes = buildFieldIndexMap(detailRows[0] || []);
  const balanceIndex = indexes.get('Balance');
  const dateIndex = indexes.get('BillDate');
  const merchantIndex = indexes.get('MerchantId');
  const rowMetas = Array.isArray(detailRows.rowMetas) ? detailRows.rowMetas : [];
  const accountModes = modeByAccount && typeof modeByAccount === 'object' ? modeByAccount : null;
  const resolveAccountMode = (key) => (
    accountModes && Object.prototype.hasOwnProperty.call(accountModes, key) ? accountModes[key] : mode
  );
  const missingBalanceColumnError = () => new FileValidationError('FILE_READ', '当前模板未配置 Balance 字段，无法生成余额账单');
  if (!accountModes && mode === 'statement' && balanceIndex === undefined) {
    throw missingBalanceColumnError();
  }
  if (dateIndex === undefined) throw new FileValidationError('FILE_READ', '当前模板必须映射 BillDate 字段');
  if (merchantIndex === undefined) {
    throw new FileValidationError('FILE_READ', '当前模板启用 Balance 时必须映射 MerchantId 字段');
  }
  const filteredDatesByAccount = new Map();
  (Array.isArray(filteredDays) ? filteredDays : []).forEach(({ merchantId, currency, billDate }) => {
    const key = balanceAccountKey(merchantId, currency);
    if (!filteredDatesByAccount.has(key)) filteredDatesByAccount.set(key, []);
    filteredDatesByAccount.get(key).push(billDate);
  });
  // previousDate 与 dateLabel 之间最晚的一个“已经做过”的日期，取余额管理里那一天的余额；没有时返回 null。
  //   这一天之后还有缺口时，可改用缺口里补录的银行原值；不取更晚的计算余额：那可能来自另一条计算链，会掩盖断档
  const resolveFilteredDaySeed = (group, prompt, previousDate, dateLabel) => {
    const filteredDate = (filteredDatesByAccount.get(balanceAccountKey(group.merchantId, group.currency)) || [])
      .filter((date) => date > previousDate && date < dateLabel)
      .sort()
      .at(-1);
    if (!filteredDate) return null;
    const seed = resolveSeedRecord(resolvePreviousBalanceSeed, { ...prompt, targetBillDate: shiftDateLabel(filteredDate, 1) });
    if (!seed || normalizeCell(seed.billDate) !== filteredDate) return null;
    if (!isBalanceDateGap(filteredDate, dateLabel)) return seed;
    const original = resolveSeedRecord(resolvePreviousBalanceSeed, { ...prompt, generationMethod: ORIGINAL_VALUE_SEED_GENERATION_METHODS });
    return original && normalizeCell(original.billDate) > filteredDate ? original : seed;
  };
  // 首个保留日之前有去掉的日期，且余额管理的余额不早于它：等于接着“已经做过”的那一天算
  const continuesFromFilteredDay = (group, seed, dateLabel) => (
    filteredDatesByAccount.get(balanceAccountKey(group.merchantId, group.currency)) || []
  ).some((date) => date < dateLabel && date <= normalizeCell(seed.billDate));
  const groups = new Map();
  const missingMerchantIdRows = [];
  detailRows.slice(1).forEach((row, rowIndex) => {
    const rawDate = row[dateIndex];
    if (!normalizeCell(rawDate)) return;
    const parsedDate = parseDateValue(rawDate);
    if (!parsedDate) throw new FileValidationError('FILE_READ', `账单日期存在无效值：${normalizeCell(rawDate)}`);
    const merchantId = normalizeCell(row[merchantIndex]);
    if (!merchantId) {
      missingMerchantIdRows.push({
        sourceRowNumber: rowMetas[rowIndex]?.sourceRowNumber || rowIndex + 2,
        dateLabel: formatDateLabel(parsedDate)
      });
      return;
    }
    const dateLabel = formatDateLabel(parsedDate);
    const currency = normalizeCell(row[indexes.get('Currency')]);
    const key = balanceAccountKey(merchantId, currency);
    const accountMode = resolveAccountMode(key);
    // 不出余额的账户只进明细（调用方通常已剔除，这里兜底）。
    if (accountMode === 'none') return;
    if (accountMode === 'statement' && balanceIndex === undefined) throw missingBalanceColumnError();
    if (!groups.has(key)) groups.set(key, { merchantId, currency, mode: accountMode, dates: new Map() });
    const group = groups.get(key);
    if (!group.dates.has(dateLabel)) group.dates.set(dateLabel, []);
    group.dates.get(dateLabel).push({
      balanceValue: accountMode === 'statement' ? numeric(row[balanceIndex], `${dateLabel} 的 Balance`, true) : null,
      creditAmount: numeric(row[indexes.get('Credit Amount')], `${dateLabel} 的 Credit Amount`, false),
      debitAmount: numeric(row[indexes.get('Debit Amount')], `${dateLabel} 的 Debit Amount`, false),
      meta: rowMetas[rowIndex] || null
    });
  });
  if (missingMerchantIdRows.length) {
    throw new FileValidationError(
      'FILE_READ',
      '当前模板启用 Balance 时，导入文件中的 MerchantId 不能为空',
      {
        detailLines: missingMerchantIdRows.map(
          (row) => `第${row.sourceRowNumber}行，账单日期：${row.dateLabel}`
        ),
        context: { templateName }
      }
    );
  }
  const orderedGroups = [...groups.values()].sort((left, right) =>
    left.merchantId.localeCompare(right.merchantId, 'zh-Hans-CN') ||
    left.currency.localeCompare(right.currency, 'zh-Hans-CN'));
  if (!orderedGroups.length) {
    throw new FileValidationError('FILE_READ', '导入文件中未找到可用于余额账单的账单日期');
  }
  const bank = splitTemplateName(templateName);
  const records = [];
  const seedRecords = [];
  const billDates = new Set();
  const pendingBalanceGaps = [];
  const skippedBalanceGaps = [];
  const pendingBalanceMismatches = [];
  const confirmedBalanceMismatches = [];
  const manualSeedByDate = indexManualBalanceSeeds(existingBalanceSeeds, seenManualBalanceSeeds);
  const pendingBalanceSeedReplacements = [];
  const confirmedBalanceSeedReplacements = [];
  const inspectBalanceSource = Array.isArray(importSourceFiles) ? createBalanceSourceCheck({
    importFiles: importSourceFiles,
    existingSeeds: existingBalanceSeeds,
    seedKeyOf: balanceSeedRecordKey,
    // 账户与日期按各行映射出的值，与上面分组同口径；日期读不出的不属于任何一天
    listDroppedRows: () => droppedSourceRows.map(({ row, sourceFile, sourceRowNumber, uncounted }) => {
      const parsedDate = parseDateValue(row[dateIndex]);
      return {
        key: parsedDate ? balanceSeedRecordKey({
          merchantId: row[merchantIndex], currency: row[indexes.get('Currency')], billDate: formatDateLabel(parsedDate)
        }) : '',
        sourceFile,
        sourceRowNumber,
        creditAmount: parseNumericValue(row[indexes.get('Credit Amount')]) || 0,
        debitAmount: parseNumericValue(row[indexes.get('Debit Amount')]) || 0,
        uncounted
      };
    })
  }) : null;
  const pendingBalanceSourceConflicts = [];
  const confirmedBalanceSourceConflicts = [];
  const balanceSourceConfirmError = () => new FileValidationError('BALANCE_SOURCE_CONFIRM_REQUIRED', BALANCE_SOURCE_CONFIRM_MESSAGE, {
    context: { templateName, bankName: bank.bankName, sourceConflicts: pendingBalanceSourceConflicts }
  });
  // 当天已有的余额由别的文件算出、这次没有包含那些交易（v3.2.38）。没有来源信息的旧记录只在金额不同时算；
  //   endBalance 为将要写入的余额，算不出时为 null（没有来源信息的此时无从比较，不算）
  const noteBalanceSourceConflict = (group, dateLabel, balanceSource, endBalance) => {
    const { existing, missing, sourceFiles, uncountedFiles } = balanceSource || {};
    if (!existing) return;
    if (missing ? !missing.length : (endBalance === null || isSameToCent(endBalance, existing.endBalance))) return;
    const conflict = {
      templateName,
      bankName: bank.bankName,
      merchantId: group.merchantId,
      currency: group.currency,
      billDate: dateLabel,
      existingBalance: existing.endBalance,
      existingFileNames: (existing.sourceFiles || []).map((file) => file.name),
      missingFileNames: (missing || []).map((file) => file.name),
      sourceUnknown: !missing,
      fileNames: (sourceFiles || []).map((file) => file.name),
      // 这次也选了、但当天有明细去掉后没有计入的文件，按去掉它的设置归拢 [{ setting, fileNames }]
      uncountedFiles,
      balance: endBalance,
      difference: endBalance === null ? null : sumAmounts([endBalance, -existing.endBalance])
    };
    conflict.key = balanceSourceKey({ ...conflict, existing, sourceFiles });
    if (acknowledgedBalanceSourceKeys && acknowledgedBalanceSourceKeys.has(conflict.key)) {
      confirmedBalanceSourceConflicts.push(conflict);
    } else {
      pendingBalanceSourceConflicts.push(conflict);
    }
  };
  for (const group of orderedGroups) {
    const groupMode = group.mode;
    let previousEndBalance = null;
    let previousStatementBalance = null;
    let previousDate = null;
    let lastAdjustment = 0;
    for (const dateLabel of [...group.dates.keys()].sort()) {
      const entries = group.dates.get(dateLabel);
      const prompt = balancePrompt(templateName, bank.bankName, group.merchantId, group.currency, dateLabel);
      const seedRecordKey = balanceSeedRecordKey({ merchantId: group.merchantId, currency: group.currency, billDate: dateLabel });
      const balanceSource = inspectBalanceSource ? inspectBalanceSource(seedRecordKey, entries) : null;
      const filteredDaySeed = previousDate === null ? null : resolveFilteredDaySeed(group, prompt, previousDate, dateLabel);
      let endBalance;
      if (groupMode === 'calculated') {
        let anchor = null;
        let continuedSeed = filteredDaySeed;
        if (previousDate === null) {
          const seed = requireSeedRecord(resolvePreviousBalanceSeed, prompt);
          if (continuesFromFilteredDay(group, seed, dateLabel)) continuedSeed = seed;
          anchor = { date: normalizeCell(seed.billDate), endBalance: seed.endBalance, source: 'seed' };
        } else {
          anchor = filteredDaySeed
            ? { date: normalizeCell(filteredDaySeed.billDate), endBalance: filteredDaySeed.endBalance, source: 'seed' }
            : { date: previousDate, endBalance: previousEndBalance, source: 'file' };
          // 断档中有人工录入的种子（用户补录的期末余额）时，改用该种子接着算。
          // 计算种子已含余额附加值，且可能来自另一条计算链，不作断档锚点。
          // v3.2.24：「余额校验」从余额账单补入的种子同为银行原值，同样可作断档锚点。
          if (isBalanceDateGap(anchor.date, dateLabel)) {
            const seed = resolveSeedRecord(resolvePreviousBalanceSeed, {
              ...prompt,
              generationMethod: ORIGINAL_VALUE_SEED_GENERATION_METHODS
            });
            if (seed && normalizeCell(seed.billDate) > anchor.date) {
              continuedSeed = null;
              anchor = { date: normalizeCell(seed.billDate), endBalance: seed.endBalance, source: 'seed' };
            }
          }
        }
        // 种子锚点沿用首日口径：余额附加值从 0 起累计。
        if (anchor.source === 'seed') lastAdjustment = 0;
        // 接着去掉的那一天算：工具生成的余额已含截至那天的附加值，从那里累计，不重复叠加（没有去掉明细时的口径见 backlog B32，未改）。
        //   按现在的附加值设置推算那天含多少；那天之后才改过或删过附加值会差一个附加值（用户 2026-12-04 决定不检查，spec D6）
        if (continuedSeed && seedIncludesAdjustment(continuedSeed)) {
          lastAdjustment = resolveBalanceAdjustment(balanceAdjustments, {
            merchantId: group.merchantId, currency: group.currency, dateLabel: normalizeCell(continuedSeed.billDate)
          });
        }
        if (isBalanceDateGap(anchor.date, dateLabel)) {
          const gap = {
            templateName,
            bankName: bank.bankName,
            merchantId: group.merchantId,
            currency: group.currency,
            anchorDate: anchor.date,
            anchorSource: anchor.source,
            targetBillDate: dateLabel,
            missingFrom: shiftDateLabel(anchor.date, 1),
            missingTo: shiftDateLabel(dateLabel, -1),
            suggestedSeedDate: shiftDateLabel(dateLabel, -1)
          };
          gap.key = balanceGapKey(gap);
          if (acknowledgedBalanceGapKeys && acknowledgedBalanceGapKeys.has(gap.key)) {
            skippedBalanceGaps.push(gap);
          } else {
            pendingBalanceGaps.push(gap);
          }
        }
        endBalance = calculateEndingBalanceFromAmounts({
          previousEndBalance: anchor.endBalance,
          entries
        });
      } else {
        // 账单里的余额逐日校验（v3.2.16）：预期 = 上一日余额 + 当日收入 − 当日支出。
        // 每组首日的上一日余额取最新种子（生成的种子先扣回附加值），之后取上一日的账单原值（不含附加值）。
        if (!entries.some((entry) => entry.balanceValue !== null)) {
          throw new FileValidationError('FILE_READ', `${dateLabel} 未找到期末余额`);
        }
        let anchor;
        let anchorSeed = null;
        if (previousDate === null || filteredDaySeed) {
          anchorSeed = filteredDaySeed || requireSeedRecord(resolvePreviousBalanceSeed, prompt);
          anchor = {
            date: normalizeCell(anchorSeed.billDate),
            balance: statementSeedOriginalBalance(anchorSeed, balanceAdjustments, group),
            source: 'seed'
          };
        } else {
          anchor = { date: previousDate, balance: previousStatementBalance, source: 'statement' };
        }
        const verification = verifyStatementEndingBalance({ anchorBalance: anchor.balance, entries, dateLabel });
        if (verification.status === 'unresolved') {
          // 当天的账单不全时余额也会对不上：先问来源，不引导用户去改本来正确的上一日余额（v3.2.38）
          noteBalanceSourceConflict(group, dateLabel, balanceSource, null);
          if (pendingBalanceSourceConflicts.length) throw balanceSourceConfirmError();
          // 多个候选都不符：首日提示重新补录上一账单日余额并说明对不上的明细（D7），之后的日期不生成（不提供确认继续）。
          if (anchor.source === 'seed') {
            throw new FileValidationError('BALANCE_SEED_REQUIRED', BALANCE_SEED_MISMATCH_MESSAGE, {
              context: {
                ...prompt,
                seedMismatch: buildBalanceSeedMismatch({ seed: anchorSeed, anchor, dateLabel, verification })
              }
            });
          }
          throw new FileValidationError('FILE_READ', buildStatementBalanceUnresolvedMessage({
            merchantId: group.merchantId,
            currency: group.currency,
            dateLabel,
            anchorDate: anchor.date
          }));
        }
        if (verification.status === 'mismatch') {
          const mismatch = {
            templateName,
            bankName: bank.bankName,
            merchantId: group.merchantId,
            currency: group.currency,
            billDate: dateLabel,
            anchorDate: anchor.date,
            anchorSource: anchor.source,
            anchorBalance: anchor.balance,
            creditAmount: verification.creditAmountSum,
            debitAmount: verification.debitAmountSum,
            expectedBalance: verification.expectedBalance,
            statementBalance: verification.endBalance,
            difference: verification.difference,
            missingFrom: '',
            missingTo: ''
          };
          if (anchor.date && isBalanceDateGap(anchor.date, dateLabel)) {
            mismatch.missingFrom = shiftDateLabel(anchor.date, 1);
            mismatch.missingTo = shiftDateLabel(dateLabel, -1);
          }
          mismatch.key = balanceMismatchKey(mismatch);
          if (acknowledgedBalanceMismatchKeys && acknowledgedBalanceMismatchKeys.has(mismatch.key)) {
            confirmedBalanceMismatches.push(mismatch);
          } else {
            pendingBalanceMismatches.push(mismatch);
          }
        }
        // 不一致的一天无论是否确认都以账单余额为准，下一日从它接着校验，一次列全全部差异。
        endBalance = verification.endBalance;
        previousStatementBalance = endBalance;
      }
      const cumulative = resolveBalanceAdjustment(balanceAdjustments, {
        merchantId: group.merchantId, currency: group.currency, dateLabel
      });
      if (groupMode === 'calculated') {
        // 发生额计算沿用上一日已调整余额，只叠加附加值增量（跨导入口径见 backlog B32，未改）。
        const incrementalAdjustment = Math.round((cumulative - lastAdjustment) * 100) / 100;
        if (incrementalAdjustment && endBalance !== null) {
          endBalance = sumAmounts([endBalance, incrementalAdjustment]);
        }
      } else if (cumulative && endBalance !== null) {
        // 账单里的余额每天取账单原值，叠加截至当日的附加值累计额（PRD v1.4.6：当日及之后余额 = 原始余额 + 附加值）。
        endBalance = sumAmounts([endBalance, cumulative]);
      }
      // 同一账单日已有人工补录种子、且与本次余额（原值，不含附加值；人工种子同口径）不一致时，回写前须确认替换（v3.2.16）。
      const manualSeed = manualSeedByDate.get(seedRecordKey);
      if (manualSeed && endBalance !== null) {
        const originalBalance = sumAmounts([endBalance, -cumulative]);
        const difference = sumAmounts([originalBalance, -manualSeed.endBalance]);
        if (!isSameToCent(originalBalance, manualSeed.endBalance)) {
          const replacement = {
            templateName,
            bankName: bank.bankName,
            merchantId: group.merchantId,
            currency: group.currency,
            billDate: dateLabel,
            balanceSource: groupMode === 'calculated' ? 'calculated' : 'statement',
            // v3.2.24：被替换记录的生成方式（人工录入 / 余额账单），确认提示据此说明来源；不进确认键
            generationMethod: normalizeCell(manualSeed.generationMethod),
            manualBalance: manualSeed.endBalance,
            balance: originalBalance,
            difference,
            adjustment: cumulative,
            writtenBalance: endBalance
          };
          replacement.key = balanceSeedReplaceKey(replacement);
          if (acknowledgedBalanceSeedReplaceKeys && acknowledgedBalanceSeedReplaceKeys.has(replacement.key)) {
            confirmedBalanceSeedReplacements.push(replacement);
          } else {
            pendingBalanceSeedReplacements.push(replacement);
          }
        }
      }
      noteBalanceSourceConflict(group, dateLabel, balanceSource, endBalance);
      lastAdjustment = cumulative;
      previousEndBalance = endBalance;
      previousDate = dateLabel;
      billDates.add(dateLabel);
      records.push(balanceTemplateRow(balanceTemplateFields, {
        银行名称: bank.bankName, 所在地: bank.location, 币种: group.currency,
        银行账号: group.merchantId, 账单日期: dateLabel, 期初余额: '',
        期初可用余额: '', 期末余额: endBalance, 期末可用余额: ''
      }));
      seedRecords.push({
        merchantId: group.merchantId, currency: group.currency, billDate: dateLabel, endBalance,
        generationMethod: groupMode === 'calculated'
          ? BALANCE_SEED_GENERATION_METHODS.calculated
          : BALANCE_SEED_GENERATION_METHODS.statement,
        ...(balanceSource && balanceSource.sourceFiles ? { sourceFiles: balanceSource.sourceFiles } : {})
      });
    }
  }
  // 全部分组算完后统一询问；抛错发生在写余额表和计算种子之前。
  // 来源放在最前（v3.2.38）：当天的账单没有选全时，断档、不一致都可能由此而来。
  if (pendingBalanceSourceConflicts.length) throw balanceSourceConfirmError();
  if (pendingBalanceGaps.length) {
    throw new FileValidationError('BALANCE_GAP_CONFIRM_REQUIRED', BALANCE_GAP_CONFIRM_MESSAGE, {
      context: { templateName, bankName: bank.bankName, gaps: pendingBalanceGaps }
    });
  }
  if (pendingBalanceMismatches.length) {
    throw new FileValidationError('BALANCE_MISMATCH_CONFIRM_REQUIRED', BALANCE_MISMATCH_CONFIRM_MESSAGE, {
      context: { templateName, bankName: bank.bankName, mismatches: pendingBalanceMismatches }
    });
  }
  // 替换人工补录放在最后：余额本身已确认（或相符）后，才问是否覆盖人工补录。
  if (pendingBalanceSeedReplacements.length) {
    throw new FileValidationError('BALANCE_SEED_REPLACE_CONFIRM_REQUIRED', balanceSeedReplaceConfirmMessage(pendingBalanceSeedReplacements), {
      context: { templateName, bankName: bank.bankName, replacements: pendingBalanceSeedReplacements }
    });
  }
  return {
    records,
    billDates: [...billDates].sort(),
    seedRecords,
    skippedBalanceGaps,
    confirmedBalanceMismatches,
    confirmedBalanceSeedReplacements,
    confirmedBalanceSourceConflicts,
    // 已确认替换的种子键（balanceSeedRecordKey）：调用方写入后从“见过的人工补录”中去掉。
    confirmedBalanceSeedReplacementKeys: confirmedBalanceSeedReplacements.map(balanceSeedRecordKey)
  };
}

function scanBalanceSeedStatus({ detailRows, templateName }, storageRoot) {
  const indexes = buildFieldIndexMap(detailRows[0] || []);
  const merchantIndex = indexes.get('MerchantId');
  const currencyIndex = indexes.get('Currency');
  const dateIndex = indexes.get('BillDate');
  if (merchantIndex === undefined || dateIndex === undefined) return { total: 0, missing: 0 };
  const earliest = new Map();
  for (const row of detailRows.slice(1)) {
    const merchantId = normalizeCell(row[merchantIndex]);
    const currency = currencyIndex === undefined ? '' : normalizeCell(row[currencyIndex]);
    const parsed = parseDateValue(row[dateIndex]);
    if (!merchantId || !parsed) continue;
    const dateLabel = formatDateLabel(parsed);
    const key = balanceAccountKey(merchantId, currency);
    if (!earliest.has(key) || dateLabel < earliest.get(key).dateLabel) {
      earliest.set(key, { merchantId, currency, dateLabel });
    }
  }
  const bankName = splitTemplateName(templateName).bankName;
  const missingIndexByKey = new Map();
  const missingAccounts = [];
  let missing = 0;
  for (const [key, account] of earliest) {
    if (!findPreviousBalanceSeed(storageRoot, { bankName, ...account, beforeBillDate: account.dateLabel })) {
      missing += 1;
      missingIndexByKey.set(key, missing);
      missingAccounts.push({
        merchantId: account.merchantId,
        currency: account.currency,
        targetBillDate: account.dateLabel
      });
    }
  }
  // v3.2.17：补录余额「导入余额文件」按此清单匹配；顺序与 deriveBalanceRecords 的分组顺序（逐个提示补录的顺序）一致。
  missingAccounts.sort((left, right) =>
    left.merchantId.localeCompare(right.merchantId, 'zh-Hans-CN') ||
    left.currency.localeCompare(right.currency, 'zh-Hans-CN'));
  return { total: earliest.size, missing, missingIndexByKey, missingAccounts };
}


function createGenerationHelpers(options) {
  const storageRoot = path.resolve(options.storageRoot);
  const balanceTemplatePath = path.resolve(options.balanceTemplatePath);
  const artifactPaths = options.artifactPaths;
  const usedKinds = new Set();
  fs.mkdirSync(storageRoot, { recursive: true });
  const helpers = createStatementGenerationHelpers({
    appendLog() { throw new Error('Statement generation system failure'); },
    buildDateRangeLabel,
    buildDetailExportRows,
    buildFieldIndexMap,
    buildStatementOutputFilePath({ kind, templateName, merchantId, outputTag, dateRangeLabel, internalSuffix }) {
      if (!artifactPaths[kind] || usedKinds.has(kind)) throw new Error(`Unplanned Statement artifact: ${kind}`);
      usedKinds.add(kind);
      const dateLabel = dateRangeLabel || today();
      const displayMerchantId = merchantId && merchantId.length > 4 ? merchantId.slice(-4) : merchantId;
      const fileName = displayMerchantId
        ? `${templateName}-${displayMerchantId}-${outputTag}-${dateLabel}.xlsx`
        : `${templateName}-${outputTag}-${dateLabel}.xlsx`;
      return {
        outputFilePath: artifactPaths[kind],
        outputFileName: fileName,
        internalSuffix
      };
    },
    cloneRowsWithMetadata,
    deriveBalanceRecords,
    ensureStorageRoot: () => storageRoot,
    extractHeaders,
    FileValidationError,
    findPreviousBalanceSeed,
    readBalanceSeedRecords,
    getAcknowledgedBalanceGapKeys: options.getAcknowledgedBalanceGapKeys,
    getBalanceTemplatePath: () => balanceTemplatePath,
    getStatementSessionEntries,
    mergeMappedDetailRows,
    normalizeCell,
    parseRequiredBillDates,
    readBalanceAdjustments,
    resolveSinglePreparedFieldValue,
    scanBalanceSeedStatus: (input) => scanBalanceSeedStatus(input, storageRoot),
    splitTemplateName,
    // E09-C Worker is staging-only. Automatic seed persistence remains outside the dormant path
    // until it can join an explicit Main settlement boundary.
    storeGeneratedBalanceSeeds() {},
    writeBalanceWorkbook,
    writeWorkbookRows
  });

  function prepareBalanceGroup(config, preparedBatch, detailExportRows) {
    if (!preparedBatch.balanceRequested) {
      return { requested: false, failed: false, records: [], billDates: [], warnings: [] };
    }
    if (!config.mappingByTargetField.MerchantId) {
      throw new FileValidationError('FILE_READ', '当前模板启用 Balance 时必须映射 MerchantId 字段');
    }
    const effectiveDetailRows = Array.isArray(detailExportRows.sourceRows)
      ? detailExportRows.sourceRows
      : preparedBatch.detailRows;
    let balanceSeedStatus = { missing: 0, missingIndexByKey: new Map() };
    try {
      if (!fs.existsSync(balanceTemplatePath)) {
        throw new FileValidationError('FILE_READ', '未找到余额账单模板，请确认文件已放入 assets 目录');
      }
      const balanceTemplateFields = extractHeaders(balanceTemplatePath);
      if (!balanceTemplateFields.length) {
        throw new FileValidationError('FILE_READ', '余额账单模板为空或不可读，请重新确认');
      }
      balanceSeedStatus = scanBalanceSeedStatus({
        detailRows: effectiveDetailRows,
        templateName: statementOutputName(config)
      }, storageRoot);
      const templateBankName = splitTemplateName(statementOutputName(config)).bankName;
      const balanceAdjustments = readBalanceAdjustments(storageRoot, templateBankName);
      // 断档“不补录”与余额不一致“确认继续”共用会话确认集合（键以类型前缀区分）。
      const acknowledgedBalanceKeys = typeof options.getAcknowledgedBalanceGapKeys === 'function'
        ? options.getAcknowledgedBalanceGapKeys()
        : null;
      const balanceResult = deriveBalanceRecords({
        detailRows: effectiveDetailRows,
        templateName: statementOutputName(config),
        balanceTemplateFields,
        mode: preparedBatch.balanceMode,
        balanceAdjustments,
        acknowledgedBalanceGapKeys: acknowledgedBalanceKeys,
        acknowledgedBalanceMismatchKeys: acknowledgedBalanceKeys,
        acknowledgedBalanceSeedReplaceKeys: acknowledgedBalanceKeys,
        existingBalanceSeeds: readBalanceSeedRecords(storageRoot, templateBankName),
        filteredDays: preparedBatch.detailRows.singleDateDroppedDays || null,
        resolvePreviousBalanceSeed: ({ bankName, merchantId, currency, targetBillDate, generationMethod }) => (
          findPreviousBalanceSeed(storageRoot, {
            bankName,
            merchantId,
            currency,
            beforeBillDate: targetBillDate,
            generationMethod
          })
        )
      });
      return {
        requested: true,
        failed: false,
        records: balanceResult.records,
        billDates: balanceResult.billDates,
        warnings: [
          ...(balanceResult.skippedBalanceGaps.length
            ? [{ type: 'balance-gap-skipped', gaps: balanceResult.skippedBalanceGaps }]
            : []),
          ...(balanceResult.confirmedBalanceMismatches.length
            ? [{ type: 'balance-mismatch-confirmed', mismatches: balanceResult.confirmedBalanceMismatches }]
            : []),
          ...(balanceResult.confirmedBalanceSeedReplacements.length
            ? [{ type: 'balance-seed-replace-confirmed', replacements: balanceResult.confirmedBalanceSeedReplacements }]
            : [])
        ]
      };
    } catch (error) {
      if (!(error instanceof FileValidationError)) throw error;
      if (error.code === 'BALANCE_GAP_CONFIRM_REQUIRED') {
        return {
          requested: true,
          failed: true,
          records: [],
          billDates: [],
          warnings: [{
            type: 'balance-gap-confirm',
            message: error.message,
            gaps: Array.isArray(error.context?.gaps) ? error.context.gaps : []
          }]
        };
      }
      if (error.code === 'BALANCE_MISMATCH_CONFIRM_REQUIRED') {
        return {
          requested: true,
          failed: true,
          records: [],
          billDates: [],
          warnings: [{
            type: 'balance-mismatch-confirm',
            message: error.message,
            mismatches: Array.isArray(error.context?.mismatches) ? error.context.mismatches : []
          }]
        };
      }
      if (error.code === 'BALANCE_SEED_REPLACE_CONFIRM_REQUIRED') {
        return {
          requested: true,
          failed: true,
          records: [],
          billDates: [],
          warnings: [{
            type: 'balance-seed-replace-confirm',
            message: error.message,
            replacements: Array.isArray(error.context?.replacements) ? error.context.replacements : []
          }]
        };
      }
      if (error.code !== 'BALANCE_SEED_REQUIRED') {
        return {
          requested: true,
          failed: true,
          records: [],
          billDates: [],
          warnings: [{ type: 'balance-generate-failed', message: error.message }]
        };
      }
      const promptMerchantId = normalizeCell(error.context?.merchantId);
      const promptCurrency = normalizeCell(error.context?.currency);
      const promptKey = balanceAccountKey(promptMerchantId, promptCurrency);
      return {
        requested: true,
        failed: true,
        records: [],
        billDates: [],
        warnings: [{
          type: 'balance-seed-required',
          message: error.message,
          prompt: {
            templateName: statementOutputName(config),
            bankName: error.context?.bankName || splitTemplateName(statementOutputName(config)).bankName,
            merchantId: promptMerchantId,
            currency: promptCurrency,
            targetBillDate: normalizeCell(error.context?.targetBillDate),
            queueIndex: balanceSeedStatus.missingIndexByKey?.get(promptKey) || 1,
            queueTotal: balanceSeedStatus.missing || 1,
            pendingAccounts: pendingBalanceSeedAccounts(balanceSeedStatus),
            ...(error.context?.seedMismatch
              ? {
                  seedMismatch: {
                    ...error.context.seedMismatch,
                    statementBalances: [...(error.context.seedMismatch.statementBalances || [])]
                  }
                }
              : {})
          }
        }]
      };
    }
  }

  function generateStatementFilesFromGroups({
    groups,
    scope = 'current',
    includeDetail = true,
    includeBalance = false
  }) {
    if (!Array.isArray(groups) || groups.length < 2) {
      throw new TypeError('Grouped Statement generation requires at least two template groups');
    }
    const preparedGroups = groups.map(({ config, fileEntries }) => {
      const preparedBatch = helpers.buildPreparedStatementBatchFromEntries({ config, fileEntries });
      const detailExportRows = buildDetailExportRows(cloneRowsWithMetadata(preparedBatch.detailRows));
      // Reuse the production helper once per template authority for amount rejection,
      // warnings and date validation, without writing an intermediate workbook.
      const baseline = helpers.generateStatementFiles({
        config,
        preparedBatch,
        scope,
        includeDetail: false,
        includeBalance: false
      });
      const balance = includeBalance
        ? prepareBalanceGroup(config, preparedBatch, detailExportRows)
        : { requested: false, failed: false, records: [], billDates: [], warnings: [] };
      return { config, preparedBatch, detailExportRows, baseline, balance };
    });

    const warnings = preparedGroups.flatMap(({ baseline, balance }) => [
      ...(baseline.warnings || []),
      ...balance.warnings
    ]);
    const result = {
      detail: null,
      balance: null,
      message: '',
      warnings,
      balanceRequested: preparedGroups.some(({ preparedBatch }) => preparedBatch.balanceRequested),
      unmatchedAmountSplitFiles: preparedGroups.flatMap(
        ({ baseline }) => baseline.unmatchedAmountSplitFiles || []
      ),
      unmatchedBillSplitFiles: preparedGroups.flatMap(
        ({ baseline }) => baseline.unmatchedBillSplitFiles || []
      ),
      emptyPreprocessedFiles: preparedGroups.flatMap(
        ({ baseline }) => baseline.emptyPreprocessedFiles || []
      )
    };

    if (includeDetail) {
      const header = preparedGroups[0].detailExportRows[0] || [];
      if (preparedGroups.some(({ detailExportRows }) =>
        JSON.stringify(detailExportRows[0] || []) !== JSON.stringify(header))) {
        throw new FileValidationError(
          'FILE_READ',
          '按文件名匹配的模板导出字段不一致，无法生成同一明细账单'
        );
      }
      const rows = [header.slice()];
      for (const { detailExportRows } of preparedGroups) {
        rows.push(...detailExportRows.slice(1).map((row) => row.slice()));
      }
      writeWorkbookRows({ rows, outputFilePath: artifactPaths.detail });
      result.detail = {
        filePath: artifactPaths.detail,
        fileName: path.basename(artifactPaths.detail),
        templateName: statementOutputName(preparedGroups[0].config)
      };
    }

    if (includeBalance) {
      const requestedGroups = preparedGroups.filter(({ balance }) => balance.requested);
      if (requestedGroups.length > 0 && requestedGroups.every(({ balance }) => !balance.failed)) {
        const records = requestedGroups.flatMap(({ balance }) => balance.records);
        const balanceTemplateFields = extractHeaders(balanceTemplatePath);
        writeBalanceWorkbook({
          templateFilePath: balanceTemplatePath,
          records,
          templateFields: balanceTemplateFields,
          outputFilePath: artifactPaths.balance
        });
        result.balance = {
          filePath: artifactPaths.balance,
          fileName: path.basename(artifactPaths.balance),
          templateName: statementOutputName(preparedGroups[0].config)
        };
      }
    }

    if (result.detail && result.balance) result.message = '明细账单可导出，余额账单可导出';
    else if (result.detail) result.message = '明细账单可导出';
    else if (result.balance) result.message = '余额账单可导出';
    return result;
  }

  return Object.freeze({ ...helpers, generateStatementFilesFromGroups });
}

module.exports = {
  buildDateRangeLabel,
  buildFieldIndexMap,
  createGenerationHelpers,
  deriveBalanceRecords,
  parseRequiredBillDates,
  resolveAccountBalanceModes,
  selectBalanceAccountRows,
  scanBalanceSeedStatus
};
