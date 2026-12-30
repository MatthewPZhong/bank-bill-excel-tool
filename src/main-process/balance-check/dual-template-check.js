'use strict';

// v3.2.27「明细+余额账单」模板的自动核对（spec：changes/v3.2.27/feat/statement-dual-template-check/spec.md §3.3）。
// 纯函数，不读写文件与数据库：
// - bankRows：银行文件按「明细+余额账单」模板不过滤地读出的全部行（表头行 + 数据行；余额取 DUAL_TEMPLATE_BANK_BALANCE_FIELD
//   列的源值，没有这一列时取 Balance 列）；
// - detailRows：本次导入、同一渠道的明细行（表头行 + 数据行；其中会导出的行才是写出的明细，口径同 buildDetailExportRows）；
// - balanceDetailRows：其中本次用来生成余额的行（渠道里有不出余额的账户时是 detailRows 的子集，缺省同 detailRows）；
// - balanceSeeds：余额管理里本渠道的记录。本次生成写出了余额账单时传入，否则传 null（不比余额）；
// - balanceAdjustments：本渠道的余额附加值（生成的记录比对前先扣回，同余额校验模式）。
// 只比对、不补入：结果由调用方（main.js）转成生成提示，不写余额管理。

const { normalizeCell } = require('../../backend/file-service/common');
const { isLosslessDecimalText } = require('../../backend/file-service/decimal-text');
const {
  isDetailExportAmountRow, isZeroOrBlankAmount, parseDateValue, parseNumericValue
} = require('../../backend/file-service/normalizers');
const { BALANCE_SEED_GENERATION_METHODS } = require('../../backend/balance-seed-store');
const { addDecimals, createSeedBalanceMatcher, hasSubCentAdjustment, parseStatementBalance } = require('./index');

// 银行侧的两个附加列（由调用方在重读银行文件、合并多份文件时加上，不是导出字段）：
//   余额源值：「Balance（余额校验）」所选列清洗前的值。明细映射的金额清洗会把 (1,200.50) 读成正数，余额按
//     parseStatementBalance（余额校验模式同一解析）确认原值，写法无法确认的不参与比对。
//   行来源：这一行所在的文件是不是按「原始账单仅有币种无账户号」取账号的模板读的（账号为空即币种没有维护大账号）；
//     这一行的币种写法没有在「需要币种映射」的【映射设置】中配置（v3.2.38，读取时记在 rowMetas[].currencyValueUnmapped）。
const DUAL_TEMPLATE_BANK_BALANCE_FIELD = '__DualTemplateBankBalance__';
// 银行行里有读不出的单元格（Excel 错误值、没有结果的公式）时在这一列写标记：这一行的发生额、余额都无法确认
const DUAL_TEMPLATE_BANK_UNVERIFIED_FIELD = '__DualTemplateBankUnverified__';
const DUAL_TEMPLATE_BANK_ORIGIN_FIELD = '__DualTemplateBankOrigin__';
const DUAL_TEMPLATE_BANK_ORIGIN_CURRENCY_ONLY = 'currency-only';
const DUAL_TEMPLATE_BANK_ORIGIN_CURRENCY_VALUE = 'currency-value';

// 发生额按数值相加：不小于这个数的金额（整数部分 14 位及以上）数值已存不下两位小数，不核对（记为无法核对）
const EXACT_AMOUNT_LIMIT = 1e13;
const PRECISE_DECIMAL_AMOUNT_LIMIT = 1e12;

const DUAL_TEMPLATE_CHECK_STATUS = Object.freeze({
  matched: 'matched',
  amountMismatched: 'amount-mismatched',
  bankOnly: 'bank-only',
  detailOnly: 'detail-only',
  unreadable: 'unreadable'
});

const DUAL_TEMPLATE_BALANCE_STATUS = Object.freeze({
  matched: 'matched',
  mismatched: 'mismatched',
  skipped: 'skipped'
});

// 不比余额的原因
const DUAL_TEMPLATE_BALANCE_SKIP_REASON = Object.freeze({
  noSeed: 'no-seed',
  duplicateSeed: 'duplicate-seed',
  noBankBalance: 'no-bank-balance',
  bankBalanceUnreadable: 'bank-balance-unreadable',
  // 银行文件有内容没有读取（汇总行之后、工作表范围之外、跨 Sheet 回填跳过的行）：相等的余额可能在没读到的行里
  bankFileIncomplete: 'bank-file-incomplete',
  subCentAdjustment: 'sub-cent-adjustment',
  // 这个账户这一天不在本次用来生成余额的明细里（渠道里不出余额的账户等）：余额管理里即使有记录也不是本次生成的
  notGenerated: 'not-generated'
});

function fieldIndexes(headerRow) {
  const indexes = new Map();
  (Array.isArray(headerRow) ? headerRow : []).forEach((field, index) => {
    const name = normalizeCell(field);
    if (name && !indexes.has(name)) indexes.set(name, index);
  });
  return indexes;
}

// 与余额生成同一口径（deriveBalanceRecords）：解析后按自然日
function dateLabelOf(value) {
  if (normalizeCell(value) === '') return '';
  const date = parseDateValue(value);
  if (!date) return null;
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 账户键：账号 + 币种（大写）。三个子模板的币种写法可能不同（按币种取账号的模板写成大写代码，另两个保留源文件写法），
//   与余额校验模式按大写币种比对同一考虑（balance-check/index.js seedKeyOf）。
function accountKeyOf(merchantId, currency) {
  return JSON.stringify([merchantId, String(currency ?? '').toUpperCase()]);
}

// 账号 + 日期（不看币种），认不出的一项为空
function balanceDayKeyOf(merchantId, dateLabel) {
  return JSON.stringify([merchantId, dateLabel || '']);
}

// 空值按 0；读不成数字、或大到数值存不下两位小数的返回 null（该行所在的 账号 + 币种 + 日期 记为无法核对）
function amountOf(value) {
  if (isZeroOrBlankAmount(value)) return 0;
  const amount = parseNumericValue(value);
  if (amount === null || Math.abs(amount) >= EXACT_AMOUNT_LIMIT) return null;
  // 金额的十进制原文数值存不下（9000000000000.001 这类位数很多的写法）时同样不按数值比
  const text = normalizeCell(value).replaceAll(',', '').replace(/^\+/, '');
  if (typeof value !== 'number' && /^-?\d+(?:\.\d+)?$/.test(text) && !isLosslessDecimalText(text, amount)) return null;
  // 整数部分达到 13 位、又带两位以上小数：这个量级的数值分不清相邻的千分位，映射时（按正负号拆分等）可能已被舍入成另一个数
  if (Math.abs(amount) >= PRECISE_DECIMAL_AMOUNT_LIMIT && /^-?\d+\.\d+$/.test(text)
    && text.split('.')[1].replace(/0+$/, '').length > 2) return null;
  return amount;
}

function sumText(values) {
  return addDecimals(values.map((value) => ({ value, sign: 1 }))).text;
}

function differenceOf(leftValues, rightValues) {
  return addDecimals(
    leftValues.map((value) => ({ value, sign: 1 })).concat(rightValues.map((value) => ({ value, sign: -1 })))
  );
}

// 按 账号 + 币种 + 日期 汇总一侧的行。
//   exportedOnly（明细侧）：只算会导出的行（收入、支出恰有一个不为 0），与写出的明细账单同一口径；
//   银行侧算全部行，笔数只数收入、支出不都为 0 的行。
//   excludeAccount（可选，v3.2.31）：银行文件含多个地区的账户、本次按地区分组核对时，跳过归别的组核对的账户。
function summarizeRows(rows, { exportedOnly, excludeAccount = null }) {
  const list = Array.isArray(rows) ? rows : [];
  const indexes = fieldIndexes(list[0]);
  const merchantIndex = indexes.get('MerchantId');
  const currencyIndex = indexes.get('Currency');
  const dateIndex = indexes.get('BillDate');
  const creditIndex = indexes.get('Credit Amount');
  const debitIndex = indexes.get('Debit Amount');
  const balanceIndex = indexes.has(DUAL_TEMPLATE_BANK_BALANCE_FIELD)
    ? indexes.get(DUAL_TEMPLATE_BANK_BALANCE_FIELD) : indexes.get('Balance');
  const originIndex = indexes.get(DUAL_TEMPLATE_BANK_ORIGIN_FIELD);
  const unverifiedIndex = exportedOnly ? undefined : indexes.get(DUAL_TEMPLATE_BANK_UNVERIFIED_FIELD);
  const cell = (row, index) => (index === undefined ? '' : row[index]);
  const accounts = new Map();
  // 有发生额却归不到账户或日期的行：按币种计数（账号为空；按币种取账号的文件里即币种未维护大账号，分开记）、
  //   计数（日期为空或无效）
  const rowsWithoutAccount = new Map();
  const rowsWithUnmappedCurrency = new Map();
  // v3.2.38：币种写法没有在【映射设置】中配置的行：不知道是哪个币种，归不到账户。其中只有余额的行记下账号与日期（认不出的留空），
  //   这一天的余额可能就在其中
  const rowsWithUnconfiguredCurrency = new Map();
  const unconfiguredBalanceDays = new Set();
  let rowsWithoutDate = 0;
  // 只有余额、没有发生额，又归不到账户或日期的行：其中的余额没有参与比对
  let balanceRowsUnattributed = 0;
  // 账号、币种齐全，只缺日期：按地区分组核对时已定位到本地区，由本地区报告
  let balanceRowsWithoutDate = 0;
  // 有发生额、有账号却没有币种的行：核对按 账号 + 币种 + 日期，缺币种时不同币种的金额会混在一起相互抵消
  let rowsWithoutCurrency = 0;
  const excluded = new Map();

  for (let rowIndex = 1; rowIndex < list.length; rowIndex += 1) {
    const row = list[rowIndex];
    if (!Array.isArray(row)) continue;
    const creditRaw = cell(row, creditIndex);
    const debitRaw = cell(row, debitIndex);
    const hasAmount = !(isZeroOrBlankAmount(creditRaw) && isZeroOrBlankAmount(debitRaw));
    if (exportedOnly && !isDetailExportAmountRow(creditRaw, debitRaw, {
      hasCredit: creditIndex !== undefined, hasDebit: debitIndex !== undefined
    })) continue;
    const balanceRaw = cell(row, balanceIndex);
    const hasBalance = !exportedOnly && normalizeCell(balanceRaw) !== '';
    // 行里有读不出的单元格：发生额、余额都无法确认（收入是 #N/A 时读出来是空白，这一行看上去没有发生额）
    const unverified = normalizeCell(cell(row, unverifiedIndex)) !== '';
    // 银行侧收支都为 0、余额为空的行：不计入当天的交易，但账号、币种、日期都有时账户照样登记——明细在这个账户上的交易按
    //   「银行当天无交易」比对，不当成不在银行文件中的账户（release/v3.2.27 集成审查第 1 轮 P2）
    const accountOnly = !hasAmount && !hasBalance && !unverified;
    if (accountOnly && exportedOnly) continue;

    const merchantId = normalizeCell(cell(row, merchantIndex));
    const currency = normalizeCell(cell(row, currencyIndex));
    const origin = normalizeCell(cell(row, originIndex));
    if (origin === DUAL_TEMPLATE_BANK_ORIGIN_CURRENCY_VALUE) {
      if (accountOnly) continue;
      rowsWithUnconfiguredCurrency.set(currency, (rowsWithUnconfiguredCurrency.get(currency) || 0) + 1);
      if (!hasAmount && hasBalance) unconfiguredBalanceDays.add(balanceDayKeyOf(merchantId, dateLabelOf(cell(row, dateIndex))));
      continue;
    }
    if (!merchantId) {
      if (hasAmount) {
        const counter = origin === DUAL_TEMPLATE_BANK_ORIGIN_CURRENCY_ONLY
          ? rowsWithUnmappedCurrency : rowsWithoutAccount;
        counter.set(currency, (counter.get(currency) || 0) + 1);
      } else if (hasBalance) {
        balanceRowsUnattributed += 1;
      }
      continue;
    }
    if (!currency) {
      if (hasAmount) rowsWithoutCurrency += 1;
      else if (hasBalance) balanceRowsUnattributed += 1;
      continue;
    }
    if (excludeAccount) {
      const accountKey = accountKeyOf(merchantId, currency);
      if (!excluded.has(accountKey)) excluded.set(accountKey, Boolean(excludeAccount(merchantId, currency)));
      if (excluded.get(accountKey)) continue;
    }
    const dateLabel = dateLabelOf(cell(row, dateIndex));
    if (!dateLabel) {
      if (hasAmount) rowsWithoutDate += 1;
      else if (hasBalance) balanceRowsWithoutDate += 1;
      continue;
    }

    const key = accountKeyOf(merchantId, currency);
    if (!accounts.has(key)) accounts.set(key, { merchantId, currency, days: new Map() });
    if (accountOnly) continue;
    const account = accounts.get(key);
    if (!account.days.has(dateLabel)) account.days.set(dateLabel, emptyDay());
    const day = account.days.get(dateLabel);
    if (unverified) {
      // 这一天的收支合计、余额都缺少可靠依据：整天记无法核对（原因在银行文件的说明里按行列出）
      day.unreadable = true;
      day.balanceUnreadable = true;
      day.cellsUnverified = true;
      continue;
    }
    if (hasAmount) {
      const credit = amountOf(creditRaw);
      const debit = amountOf(debitRaw);
      if (credit === null || debit === null) {
        day.unreadable = true;
      } else {
        if (credit !== 0) day.credits.push(credit);
        if (debit !== 0) day.debits.push(debit);
        day.count += 1;
      }
    }
    if (hasBalance) {
      // 数值单元格大到存不下两位小数（1000000000000000.05 读出来已是整数）时同样无法确认原值
      //   （按原文还原成文本的长整数同样按这个上限判断）
      const parsedBalance = parseStatementBalance(balanceRaw);
      const balance = parsedBalance !== null && Math.abs(parsedBalance) >= EXACT_AMOUNT_LIMIT ? null : parsedBalance;
      if (balance === null) day.balanceUnreadable = true;
      else day.balances.push(balance);
    }
  }

  return {
    accounts, rowsWithoutAccount, rowsWithUnmappedCurrency, rowsWithUnconfiguredCurrency, rowsWithoutDate,
    balanceRowsUnattributed, balanceRowsWithoutDate, unconfiguredBalanceDays, rowsWithoutCurrency
  };
}

function emptyDay() {
  return { credits: [], debits: [], count: 0, balances: [], balanceUnreadable: false, unreadable: false };
}

function indexSeeds(balanceSeeds) {
  const index = new Map();
  (Array.isArray(balanceSeeds) ? balanceSeeds : []).forEach((seed) => {
    if (!seed) return;
    const key = JSON.stringify([
      normalizeCell(seed.merchantId), String(seed.currency ?? '').toUpperCase(), normalizeCell(seed.billDate)
    ]);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(seed);
  });
  return index;
}

// 余额检查（spec D10）：余额管理里这一天的记录（生成的记录先扣回余额附加值）应等于银行文件当天出现过的某个余额值。
//   不依赖银行文件里交易的排列方向。
function checkBalance({ merchantId, currency, billDate, bankDay, seedIndex, balanceAdjustments, bankBalancesIncomplete }) {
  const skipped = (reason) => ({ status: DUAL_TEMPLATE_BALANCE_STATUS.skipped, reason });
  const seeds = seedIndex.get(JSON.stringify([merchantId, String(currency ?? '').toUpperCase(), billDate])) || [];
  if (!seeds.length) return skipped(DUAL_TEMPLATE_BALANCE_SKIP_REASON.noSeed);
  if (seeds.length > 1) return skipped(DUAL_TEMPLATE_BALANCE_SKIP_REASON.duplicateSeed);
  if (!bankDay.balances.length) {
    if (bankDay.balanceUnreadable) return skipped(DUAL_TEMPLATE_BALANCE_SKIP_REASON.bankBalanceUnreadable);
    return skipped(bankBalancesIncomplete
      ? DUAL_TEMPLATE_BALANCE_SKIP_REASON.bankFileIncomplete : DUAL_TEMPLATE_BALANCE_SKIP_REASON.noBankBalance);
  }
  const seed = seeds[0];
  if (normalizeCell(seed.generationMethod) === BALANCE_SEED_GENERATION_METHODS.calculated
    && hasSubCentAdjustment(seed, balanceAdjustments)) {
    return skipped(DUAL_TEMPLATE_BALANCE_SKIP_REASON.subCentAdjustment);
  }
  // 扣回附加值后的可比余额只算一次，再逐个比银行当天的余额（按交易列出余额时一天可能几万个）
  const matched = bankDay.balances.some(createSeedBalanceMatcher(seed, balanceAdjustments));
  // 没有相等的余额、当天又有写法无法确认的余额：相等的可能正是读不出的那一个，不判不一致
  if (!matched && bankDay.balanceUnreadable) return skipped(DUAL_TEMPLATE_BALANCE_SKIP_REASON.bankBalanceUnreadable);
  // 银行文件没有读完整时同理：没读到的行里可能有相等的余额（只记日终余额的行被回填跳过等）
  if (!matched && bankBalancesIncomplete) return skipped(DUAL_TEMPLATE_BALANCE_SKIP_REASON.bankFileIncomplete);
  return {
    status: matched ? DUAL_TEMPLATE_BALANCE_STATUS.matched : DUAL_TEMPLATE_BALANCE_STATUS.mismatched,
    seedBalance: seed.endBalance,
    seedGenerationMethod: normalizeCell(seed.generationMethod),
    bankFirstBalance: bankDay.balances[0],
    bankLastBalance: bankDay.balances[bankDay.balances.length - 1],
    bankBalanceCount: bankDay.balances.length
  };
}

function countRows(rowsByCurrency) {
  return [...rowsByCurrency.entries()]
    .map(([currency, count]) => ({ currency, count }))
    .sort((left, right) => left.currency.localeCompare(right.currency));
}

function runDualTemplateCheck({
  bankRows, detailRows, balanceDetailRows = null, balanceSeeds = null, balanceAdjustments = [],
  // 银行文件有内容没有读取时为 true：找不到相等的余额时记未比，不判余额不一致
  bankBalancesIncomplete = false,
  excludeBankAccount = null,
  // 同一批按地区分组核对时，归不到账户、日期的银行行只由其中一组报告，别的组传 false
  reportsUnattributed = true
} = {}) {
  const bank = summarizeRows(bankRows, { exportedOnly: false, excludeAccount: excludeBankAccount });
  const detail = summarizeRows(detailRows, { exportedOnly: true });
  // 有只记余额却归不到账户或日期的行：相等的余额可能就在其中，找不到相等的余额时记未比
  const balancesIncomplete = Boolean(bankBalancesIncomplete) || bank.balanceRowsUnattributed + bank.balanceRowsWithoutDate > 0;
  // 币种写法没有配置的余额行同理，但只影响它自己的账号与日期，账号或日期认不出时才放宽（v3.2.38）
  const balancesIncompleteOn = (merchantId, billDate) => balancesIncomplete
    || [[merchantId, billDate], ['', billDate], [merchantId, ''], ['', '']]
      .some(([account, dateLabel]) => bank.unconfiguredBalanceDays.has(balanceDayKeyOf(account, dateLabel)));
  const checkBalances = Array.isArray(balanceSeeds);
  const seedIndex = checkBalances ? indexSeeds(balanceSeeds) : null;
  // 只比本次生成的余额：账户这一天须在本次用来生成余额的明细里（余额管理里别的日子、别的账户的历史记录不拿来比）。
  //   与发生额核对是同一批明细时（正常生成余额、无需按账户模式筛行）直接用上面的汇总，不在主进程里再汇总一遍
  //   （release/v3.2.27 集成审查第 3 轮 P3）
  const separateBalanceRows = Array.isArray(balanceDetailRows) && balanceDetailRows !== detailRows;
  const balanceSource = checkBalances
    ? (separateBalanceRows ? summarizeRows(balanceDetailRows, { exportedOnly: true }) : detail)
    : null;
  const generatedBalanceDay = (key, billDate) => {
    const account = balanceSource.accounts.get(key);
    return Boolean(account && account.days.has(billDate));
  };
  const items = [];

  const bankAccountKeys = [...bank.accounts.keys()].sort();
  bankAccountKeys.forEach((key) => {
    const bankAccount = bank.accounts.get(key);
    const detailAccount = detail.accounts.get(key) || { days: new Map() };
    const dates = [...new Set([...bankAccount.days.keys(), ...detailAccount.days.keys()])].sort();
    dates.forEach((billDate) => {
      const bankDay = bankAccount.days.get(billDate) || null;
      const detailDay = detailAccount.days.get(billDate) || null;
      // 银行文件这一天只有余额、没有发生额的行（期初余额、非交易日的日终余额），明细也没有这一天：两边都没有交易，
      //   不算一个核对日（spec D11：日期并集按有发生额的日期取）；这一天本次也没有生成余额，无余额可比
      if (bankDay && !bankDay.count && !bankDay.unreadable && !detailDay) return;
      const left = bankDay || emptyDay();
      const right = detailDay || emptyDay();
      const item = {
        merchantId: bankAccount.merchantId,
        currency: bankAccount.currency,
        billDate,
        bank: { credit: sumText(left.credits), debit: sumText(left.debits), count: left.count },
        detail: { credit: sumText(right.credits), debit: sumText(right.debits), count: right.count },
        countDiffers: left.count !== right.count,
        balance: null
      };
      if (left.unreadable || right.unreadable) {
        // cellsUnverified：银行文件这一天有单元格的值无法确认的行（错误值、编码、数值账号的显示、合并单元格等），不是金额读不成数字
        items.push({
          ...item, status: DUAL_TEMPLATE_CHECK_STATUS.unreadable, ...(left.cellsUnverified ? { cellsUnverified: true } : {})
        });
        return;
      }
      const creditDifference = differenceOf(left.credits, right.credits);
      const debitDifference = differenceOf(left.debits, right.debits);
      item.creditDifference = creditDifference.text;
      item.debitDifference = debitDifference.text;
      const amountsMatch = creditDifference.withinTolerance && debitDifference.withinTolerance;
      // 只有一边有这一天的交易：记不一致（spec D11），即使那一边当天的收支相互冲正、合计为 0
      if (!bankDay || !bankDay.count) {
        // 银行文件没有这一天的交易（可能只有余额行），明细有
        item.status = DUAL_TEMPLATE_CHECK_STATUS.detailOnly;
      } else if (!detailDay) {
        item.status = DUAL_TEMPLATE_CHECK_STATUS.bankOnly;
      } else {
        item.status = amountsMatch ? DUAL_TEMPLATE_CHECK_STATUS.matched : DUAL_TEMPLATE_CHECK_STATUS.amountMismatched;
      }
      if (checkBalances && item.status === DUAL_TEMPLATE_CHECK_STATUS.matched) {
        item.balance = generatedBalanceDay(key, billDate)
          ? checkBalance({
            merchantId: item.merchantId, currency: item.currency, billDate, bankDay: left, seedIndex, balanceAdjustments,
            bankBalancesIncomplete: balancesIncompleteOn(item.merchantId, billDate)
          })
          : { status: DUAL_TEMPLATE_BALANCE_STATUS.skipped, reason: DUAL_TEMPLATE_BALANCE_SKIP_REASON.notGenerated };
      }
      items.push(item);
    });
  });

  // 明细里有、银行文件里没有的账户：只汇总，不逐日列出
  const uncheckedDetailAccounts = [...detail.accounts.entries()]
    .filter(([key]) => !bank.accounts.has(key))
    .map(([, account]) => ({ merchantId: account.merchantId, currency: account.currency, days: account.days.size }))
    .sort((left, right) => left.merchantId.localeCompare(right.merchantId) || left.currency.localeCompare(right.currency));

  const isStatus = (status) => (item) => item.status === status;
  const amountMismatched = items.filter((item) => (
    item.status === DUAL_TEMPLATE_CHECK_STATUS.amountMismatched
      || item.status === DUAL_TEMPLATE_CHECK_STATUS.bankOnly
      || item.status === DUAL_TEMPLATE_CHECK_STATUS.detailOnly
  ));
  const matched = items.filter(isStatus(DUAL_TEMPLATE_CHECK_STATUS.matched));
  const balanceOf = (status) => matched.filter((item) => item.balance && item.balance.status === status);
  const total = (rowsByCurrency) => [...rowsByCurrency.values()].reduce((sum, count) => sum + count, 0);
  return {
    items,
    uncheckedDetailAccounts,
    bankRowsWithoutAccount: reportsUnattributed ? countRows(bank.rowsWithoutAccount) : [],
    bankRowsWithUnmappedCurrency: reportsUnattributed ? countRows(bank.rowsWithUnmappedCurrency) : [],
    bankRowsWithUnconfiguredCurrency: reportsUnattributed ? countRows(bank.rowsWithUnconfiguredCurrency) : [],
    bankRowsWithoutDate: bank.rowsWithoutDate,
    // 会写进明细、却归不到账户或日期的行：没有参与核对
    detailRowsWithoutAccount: total(detail.rowsWithoutAccount) + total(detail.rowsWithUnmappedCurrency),
    detailRowsWithoutDate: detail.rowsWithoutDate,
    bankBalanceRowsUnattributed: (reportsUnattributed ? bank.balanceRowsUnattributed : 0) + bank.balanceRowsWithoutDate,
    bankRowsWithoutCurrency: reportsUnattributed ? bank.rowsWithoutCurrency : 0,
    detailRowsWithoutCurrency: detail.rowsWithoutCurrency,
    balanceChecked: checkBalances,
    summary: {
      accountCount: new Set(items.map((item) => accountKeyOf(item.merchantId, item.currency))).size,
      // 至少有一天发生额一致的账户数（整个账户都无法核对的不算进“一致”的范围）
      matchedAccountCount: new Set(matched.map((item) => accountKeyOf(item.merchantId, item.currency))).size,
      dayCount: items.length,
      amountMatchedDays: matched.length,
      amountMismatchedDays: amountMismatched.length,
      unreadableDays: items.filter(isStatus(DUAL_TEMPLATE_CHECK_STATUS.unreadable)).length,
      // 其中因银行文件有单元格的值无法确认而未核对的天数
      unverifiedDays: items.filter((item) => item.status === DUAL_TEMPLATE_CHECK_STATUS.unreadable && item.cellsUnverified).length,
      countDifferDays: matched.filter((item) => item.countDiffers).length,
      balanceMatchedDays: balanceOf(DUAL_TEMPLATE_BALANCE_STATUS.matched).length,
      balanceMismatchedDays: balanceOf(DUAL_TEMPLATE_BALANCE_STATUS.mismatched).length,
      balanceSkippedDays: balanceOf(DUAL_TEMPLATE_BALANCE_STATUS.skipped).length,
      balanceNotGeneratedDays: balanceOf(DUAL_TEMPLATE_BALANCE_STATUS.skipped)
        .filter((item) => item.balance.reason === DUAL_TEMPLATE_BALANCE_SKIP_REASON.notGenerated).length
    }
  };
}

// 多份银行文件（同一渠道的一个或多个明细+余额账单模板）的行合成一份：列按第一份的表头对齐，末尾加一列行来源。
//   每一份是行数组，或 { rows, currencyOnly }（这份文件按「原始账单仅有币种无账户号」取账号）。
function mergeDualTemplateBankRows(rowSets) {
  const sets = (Array.isArray(rowSets) ? rowSets : [])
    .map((set) => (Array.isArray(set) ? { rows: set, currencyOnly: false } : set))
    .filter((set) => set && Array.isArray(set.rows) && Array.isArray(set.rows[0]));
  if (!sets.length) return [[]];
  const header = sets[0].rows[0].map((field) => normalizeCell(field))
    .filter((field) => field !== DUAL_TEMPLATE_BANK_ORIGIN_FIELD && field !== DUAL_TEMPLATE_BANK_UNVERIFIED_FIELD);
  const merged = [header.concat(DUAL_TEMPLATE_BANK_ORIGIN_FIELD, DUAL_TEMPLATE_BANK_UNVERIFIED_FIELD)];
  sets.forEach(({ rows, currencyOnly, unverifiedRowNumbers }) => {
    // unverifiedRowNumbers：有读不出的单元格的源行号；按行的元数据（rowMetas，与数据行一一对应）对上
    const unverified = unverifiedRowNumbers instanceof Set ? unverifiedRowNumbers : new Set(unverifiedRowNumbers || []);
    const metas = Array.isArray(rows.rowMetas) ? rows.rowMetas : [];
    const own = rows[0].map((field) => normalizeCell(field));
    const columnOf = header.map((field) => own.indexOf(field));
    const origin = currencyOnly ? DUAL_TEMPLATE_BANK_ORIGIN_CURRENCY_ONLY : '';
    for (let index = 1; index < rows.length; index += 1) {
      const row = rows[index];
      if (!Array.isArray(row)) continue;
      const mergedRow = columnOf.map((column) => (column < 0 ? '' : row[column]));
      const meta = metas[index - 1];
      mergedRow.push(
        meta && meta.currencyValueUnmapped ? DUAL_TEMPLATE_BANK_ORIGIN_CURRENCY_VALUE : origin,
        meta && unverified.has(meta.sourceRowNumber) ? '1' : ''
      );
      merged.push(mergedRow);
    }
  });
  return merged;
}

// ---- 生成提示 ----
// 核对结论转成制作网银账单的提示（warnings 里的一项）：
//   level 'notice'：只作说明（全部一致，或本次导入不含银行文件），摘要接在成功提示后面，不附报错文件；
//   level 'warning'：有不一致、未核对的部分或未能核对，与其他导入提示一样列出明细。
//   detailLines 进报错文件与明细弹窗（含账号与金额，供核对）；logDetailLines 进活动日志（账号只写位数，不写金额）。
const DUAL_TEMPLATE_CHECK_WARNING_TYPE = 'dual-template-check';
const DUAL_TEMPLATE_CHECK_DETAIL_LIMIT = 50;
const DUAL_TEMPLATE_CHECK_ACCOUNT_LIMIT = 20;

const BALANCE_SKIP_REASON_TEXT = Object.freeze({
  [DUAL_TEMPLATE_BALANCE_SKIP_REASON.noSeed]: '余额管理里没有这一天的记录',
  [DUAL_TEMPLATE_BALANCE_SKIP_REASON.duplicateSeed]: '余额管理里这一天有多条记录',
  [DUAL_TEMPLATE_BALANCE_SKIP_REASON.noBankBalance]: '银行文件这一天没有读到余额',
  [DUAL_TEMPLATE_BALANCE_SKIP_REASON.bankBalanceUnreadable]: '银行文件这一天有余额的写法无法确认',
  [DUAL_TEMPLATE_BALANCE_SKIP_REASON.bankFileIncomplete]: '银行文件有内容没有读取，无法确认当天的余额',
  [DUAL_TEMPLATE_BALANCE_SKIP_REASON.subCentAdjustment]: '余额附加值有超过两位小数的，无法还原生成时叠加的金额',
  [DUAL_TEMPLATE_BALANCE_SKIP_REASON.notGenerated]: '本次没有为这个账户生成这一天的余额'
});

function maskedAccount(merchantId) {
  return `账号（${String(merchantId ?? '').length} 位）`;
}

// 活动日志里的币种：只写三个字母的币种代码。源表错位或映射有误时币种列里可能是账号等内容（币种规整保留原文）
function currencyForLog(currency) {
  const text = normalizeCell(currency);
  if (!text) return '(空)';
  return /^[A-Za-z]{3}$/.test(text) ? text.toUpperCase() : '（未识别的币种）';
}

function describeItem(item, { forLog }) {
  const account = forLog ? maskedAccount(item.merchantId) : `银行账号：${item.merchantId}`;
  const head = `${account}，币种：${forLog ? currencyForLog(item.currency) : (item.currency || '(空)')}，账单日期：${item.billDate}`;
  const side = (label, value) => `${label} 收入 ${value.credit} / 支出 ${value.debit}（${value.count} 笔）`;
  switch (item.status) {
    case DUAL_TEMPLATE_CHECK_STATUS.amountMismatched:
      return forLog
        ? `${head}：发生额不一致`
        : `${head}：发生额不一致，${side('银行文件', item.bank)}，${side('明细', item.detail)}，`
          + `差额 收入 ${item.creditDifference} / 支出 ${item.debitDifference}`;
    case DUAL_TEMPLATE_CHECK_STATUS.bankOnly:
      return forLog
        ? `${head}：明细没有这一天的交易`
        : `${head}：明细没有这一天的交易，${side('银行文件', item.bank)}`;
    case DUAL_TEMPLATE_CHECK_STATUS.detailOnly:
      return forLog
        ? `${head}：银行文件没有这一天的交易`
        : `${head}：银行文件没有这一天的交易，${side('明细', item.detail)}`;
    case DUAL_TEMPLATE_CHECK_STATUS.unreadable:
      return item.cellsUnverified
        ? `${head}：银行文件里有单元格的值无法确认，未核对`
        : `${head}：有金额无法读成数字或超出可精确核对的范围，未核对`;
    default:
      break;
  }
  const balance = item.balance;
  const countNote = item.countDiffers ? `笔数不同（银行文件 ${item.bank.count} 笔，明细 ${item.detail.count} 笔）` : '';
  if (balance && balance.status === DUAL_TEMPLATE_BALANCE_STATUS.mismatched) {
    return (forLog
      ? `${head}：发生额一致，余额不一致`
      : `${head}：发生额一致，余额不一致，余额管理 ${balance.seedBalance}（${balance.seedGenerationMethod || '未注明生成方式'}），`
        + `银行文件当天余额 首笔 ${balance.bankFirstBalance} / 末笔 ${balance.bankLastBalance}（共 ${balance.bankBalanceCount} 个）`)
      + (countNote ? `，${countNote}` : '');
  }
  const notes = [];
  if (countNote) notes.push(countNote);
  // 本次没有为这个账户生成余额的不逐日列出（渠道里不出余额的账户，按设置如此）
  if (balance && balance.status === DUAL_TEMPLATE_BALANCE_STATUS.skipped
    && balance.reason !== DUAL_TEMPLATE_BALANCE_SKIP_REASON.notGenerated) {
    notes.push(`未比余额（${BALANCE_SKIP_REASON_TEXT[balance.reason] || '原因未知'}）`);
  }
  return notes.length ? `${head}：发生额一致，${notes.join('，')}` : '';
}

// templateLabel：报错文件里写模板名；logTemplateLabel：活动日志里写的模板标识（模板名可能以账号命名，由调用方给出脱敏后的写法）。
// bankFileNotes：银行文件没有读完整等情形（[{ summary, detailLines, logLine }]，由调用方按读取结果给出）。
// balanceUnavailableReason：本次生成了余额、却无法比余额的原因（余额附加值文件读不了等），不为空时 check 须是不比余额的结果。
function buildDualTemplateCheckWarning({
  check, templateLabel = '', logTemplateLabel = '', fileNames = [], bankFileNotes = [], balanceUnavailableReason = ''
}) {
  const { summary } = check;
  const balanceNotMatchedDays = summary.balanceMismatchedDays;
  const notGeneratedDays = summary.balanceNotGeneratedDays || 0;
  const balanceUncheckedDays = summary.balanceSkippedDays - notGeneratedDays;
  const headParts = [];
  let balanceReasonShown = false;
  if (!summary.dayCount) {
    headParts.push('银行文件里没有可核对的交易');
  } else if (summary.amountMismatchedDays || balanceNotMatchedDays) {
    if (summary.amountMismatchedDays) headParts.push(`${summary.amountMismatchedDays} 天发生额不一致`);
    if (balanceNotMatchedDays) headParts.push(`${balanceNotMatchedDays} 天余额不一致`);
  } else if (summary.amountMatchedDays) {
    const scopeText = `${summary.matchedAccountCount} 个账户、${summary.amountMatchedDays} 天`;
    if (!check.balanceChecked) {
      balanceReasonShown = true;
      headParts.push(`${scopeText}发生额一致（${balanceUnavailableReason ? `${balanceUnavailableReason}，未比余额` : '本次没有生成余额，未比余额'}）`);
    } else if (summary.balanceSkippedDays) {
      const balanceParts = [`${summary.balanceMatchedDays} 天余额一致`];
      if (balanceUncheckedDays) balanceParts.push(`${balanceUncheckedDays} 天未比余额`);
      if (notGeneratedDays) balanceParts.push(`${notGeneratedDays} 天本次没有生成余额`);
      headParts.push(`${scopeText}发生额一致，其中 ${balanceParts.join('、')}`);
    } else {
      headParts.push(`${scopeText}发生额与余额一致`);
    }
  }
  const notes = (Array.isArray(bankFileNotes) ? bankFileNotes : []).filter((note) => note && note.summary);
  // 只作说明、不把结论变成 warning 的附加项
  const extraNotices = [];
  const extraParts = notes.map((note) => String(note.summary));
  if (balanceUnavailableReason && !balanceReasonShown) extraParts.push(`${balanceUnavailableReason}，未比余额`);
  // 有不一致时摘要先写不一致：按设置不出余额的天数另列，不漏掉
  const mismatchHead = Boolean(summary.dayCount && (summary.amountMismatchedDays || balanceNotMatchedDays));
  if (mismatchHead && notGeneratedDays) extraNotices.push(`${notGeneratedDays} 天本次没有生成余额`);
  // 发生额一致、已生成余额却没能比的天数：有不一致时也写出（否则逐日明细超出条数上限后看不到）
  if (mismatchHead && balanceUncheckedDays > 0) extraParts.push(`${balanceUncheckedDays} 天未比余额`);
  const unverifiedDays = summary.unverifiedDays || 0;
  if (unverifiedDays) extraParts.push(`${unverifiedDays} 天银行文件里有单元格的值无法确认，未核对`);
  if (summary.unreadableDays > unverifiedDays) {
    extraParts.push(`${summary.unreadableDays - unverifiedDays} 天有金额无法读成数字或超出可精确核对的范围，未核对`);
  }
  if (summary.countDifferDays) extraParts.push(`${summary.countDifferDays} 天笔数不同`);
  if (check.uncheckedDetailAccounts.length) {
    extraParts.push(`${check.uncheckedDetailAccounts.length} 个账户不在银行文件中，未核对`);
  }
  const sumCounts = (entries) => (Array.isArray(entries) ? entries : []).reduce((total, entry) => total + entry.count, 0);
  const unmappedCurrencies = Array.isArray(check.bankRowsWithUnmappedCurrency) ? check.bankRowsWithUnmappedCurrency : [];
  const unmappedCurrencyRows = sumCounts(unmappedCurrencies);
  const rowsWithoutAccount = sumCounts(check.bankRowsWithoutAccount);
  const unconfiguredCurrencies = Array.isArray(check.bankRowsWithUnconfiguredCurrency) ? check.bankRowsWithUnconfiguredCurrency : [];
  const unconfiguredCurrencyRows = sumCounts(unconfiguredCurrencies);
  if (unconfiguredCurrencyRows) {
    extraParts.push(`银行文件有 ${unconfiguredCurrencies.length} 种币种写法没有在【映射设置】中配置（${unconfiguredCurrencyRows} 行），未核对`);
  }
  if (unmappedCurrencyRows) {
    extraParts.push(`银行文件有 ${unmappedCurrencies.length} 个币种未维护大账号（${unmappedCurrencyRows} 行），未核对`);
  }
  if (rowsWithoutAccount) extraParts.push(`银行文件有 ${rowsWithoutAccount} 行账号为空，未核对`);
  if (check.bankRowsWithoutDate) extraParts.push(`银行文件有 ${check.bankRowsWithoutDate} 行账单日期为空或无效，未核对`);
  if (check.bankRowsWithoutCurrency) extraParts.push(`银行文件有 ${check.bankRowsWithoutCurrency} 行币种为空，未核对`);
  if (check.detailRowsWithoutCurrency) extraParts.push(`明细有 ${check.detailRowsWithoutCurrency} 行币种为空，未核对`);
  if (check.bankBalanceRowsUnattributed) {
    // 归不到账户或日期的原因可能是账号、币种为空或日期为空、无效（release/v3.2.27 集成审查第 5 轮 P2）
    extraParts.push(`银行文件有 ${check.bankBalanceRowsUnattributed} 行只有余额，且账号、币种或账单日期为空（或日期无效），其中的余额未参与核对`);
  }
  if (check.detailRowsWithoutAccount) extraParts.push(`明细有 ${check.detailRowsWithoutAccount} 行账号为空，未核对`);
  if (check.detailRowsWithoutDate) extraParts.push(`明细有 ${check.detailRowsWithoutDate} 行账单日期为空，未核对`);

  const hasMismatch = Boolean(summary.amountMismatchedDays || balanceNotMatchedDays);
  const level = hasMismatch || !summary.dayCount || extraParts.length || balanceUnavailableReason
    || (check.balanceChecked && balanceUncheckedDays)
    ? 'warning'
    : 'notice';
  // 结论之间用逗号，未核对 / 提示类的各项之间用分号（各项自己带逗号）
  const conclusionText = [headParts.join('，')].concat(extraParts, extraNotices).filter(Boolean).join('；');
  const summaryText = `余额校验：${conclusionText}`;

  const buildLines = (forLog) => {
    const lines = [
      forLog
        ? `余额校验（${logTemplateLabel || '明细+余额账单模板'}）：${conclusionText}`
        : `余额校验（模板「${templateLabel}」${fileNames.length ? `，银行文件：${fileNames.join('、')}` : ''}）：${conclusionText}`
    ];
    notes.forEach((note) => {
      if (forLog) {
        if (note.logLine) lines.push(String(note.logLine));
      } else {
        (Array.isArray(note.detailLines) ? note.detailLines : []).forEach((line) => lines.push(String(line)));
      }
    });
    // 条数有上限：发生额 / 余额不一致的排在前面，其次是无法核对的，笔数不同、未比余额这类说明排在最后
    const itemPriority = (item) => {
      if ([DUAL_TEMPLATE_CHECK_STATUS.amountMismatched, DUAL_TEMPLATE_CHECK_STATUS.bankOnly, DUAL_TEMPLATE_CHECK_STATUS.detailOnly]
        .includes(item.status)) return 0;
      if (item.balance && item.balance.status === DUAL_TEMPLATE_BALANCE_STATUS.mismatched) return 0;
      return item.status === DUAL_TEMPLATE_CHECK_STATUS.unreadable ? 1 : 2;
    };
    const itemLines = check.items.map((item, index) => ({ item, index }))
      .sort((left, right) => itemPriority(left.item) - itemPriority(right.item) || left.index - right.index)
      .map(({ item }) => describeItem(item, { forLog })).filter(Boolean);
    itemLines.slice(0, DUAL_TEMPLATE_CHECK_DETAIL_LIMIT).forEach((line) => lines.push(line));
    if (itemLines.length > DUAL_TEMPLATE_CHECK_DETAIL_LIMIT) {
      lines.push(`……其余 ${itemLines.length - DUAL_TEMPLATE_CHECK_DETAIL_LIMIT} 条不再列出`);
    }
    const currencyText = (currency) => (forLog ? currencyForLog(currency) : (currency || '(空)'));
    if (check.uncheckedDetailAccounts.length) {
      const shown = check.uncheckedDetailAccounts.slice(0, DUAL_TEMPLATE_CHECK_ACCOUNT_LIMIT)
        .map((account) => `${forLog ? maskedAccount(account.merchantId) : account.merchantId} ${currencyText(account.currency)}`);
      const more = check.uncheckedDetailAccounts.length - shown.length;
      lines.push(`以下账户的明细不在银行文件中，未核对：${shown.join('、')}${more > 0 ? ` 等 ${check.uncheckedDetailAccounts.length} 个` : ''}`);
    }
    const byCurrency = (entries) => entries.map((entry) => `${currencyText(entry.currency)}（${entry.count} 行）`).join('、');
    if (unconfiguredCurrencyRows) {
      lines.push(`银行文件里以下币种写法没有在「需要币种映射」的【映射设置】中配置，也不是币种代码，未核对：${byCurrency(unconfiguredCurrencies)}；`
        + '请在明细+余额账单模板的映射关系管理中补上');
    }
    if (unmappedCurrencyRows) {
      lines.push(`银行文件里以下币种未维护大账号，未核对：${byCurrency(unmappedCurrencies)}；`
        + '请在明细+余额账单模板的映射关系管理 → MerchantId【映射管理】中补上');
    }
    if (rowsWithoutAccount) lines.push(`银行文件里账号为空的行未核对，按币种：${byCurrency(check.bankRowsWithoutAccount)}`);
    if (check.detailRowsWithoutAccount || check.detailRowsWithoutDate) {
      lines.push('明细里账号或账单日期为空的行已写进明细账单，但归不到账户或日期，没有参与核对');
    }
    // 只在发生额不一致时提示：分开导入影响的是发生额
    if (summary.amountMismatchedDays) {
      lines.push('提示：银行文件须与同一账户的其他明细文件在同一次导入里；分开导入时，银行文件所在的那一次会报不一致');
    }
    return lines;
  };

  return {
    type: DUAL_TEMPLATE_CHECK_WARNING_TYPE,
    level,
    summary: summaryText,
    detailLines: buildLines(false),
    logDetailLines: buildLines(true)
  };
}

// 本渠道有明细+余额账单子模板，但本次导入里没有按它读取的文件。
//   摘要不写模板名（模板名可能以账号命名，摘要会写进活动日志）；模板名只写进报错文件。
function buildDualTemplateNotIncludedWarning({ templateLabels = [], logTemplateLabels = [] }) {
  const text = (labels) => `余额校验：本次导入不含${labels.map((label) => `「${label}」`).join('、')}的文件，未核对`;
  return {
    type: DUAL_TEMPLATE_CHECK_WARNING_TYPE,
    level: 'notice',
    summary: '余额校验：本次导入不含明细+余额账单模板的文件，未核对',
    detailLines: [text(templateLabels)],
    logDetailLines: [`余额校验：本次导入不含明细+余额账单模板（${logTemplateLabels.join('、')}）的文件，未核对`]
  };
}

// 未能核对（文件已移走、读取失败、模板设置失效等）：只提示，不影响已写出的文件。
//   原因可能带文件名、模板名（可能以账号命名）：只写进报错文件，不进提示摘要（摘要会写进活动日志）。
function buildDualTemplateCheckFailedWarning({ reason = '', detailLines = [], logReason = '' }) {
  const summary = '余额校验未能进行';
  return {
    type: DUAL_TEMPLATE_CHECK_WARNING_TYPE,
    level: 'warning',
    summary,
    detailLines: [`${summary}：${reason || '原因未知'}`].concat(Array.isArray(detailLines) ? detailLines : []),
    logDetailLines: [`${summary}：${logReason || '详见报错文件'}`]
  };
}

module.exports = {
  DUAL_TEMPLATE_BANK_BALANCE_FIELD,
  DUAL_TEMPLATE_BANK_UNVERIFIED_FIELD,
  DUAL_TEMPLATE_CHECK_WARNING_TYPE,
  buildDualTemplateCheckFailedWarning,
  buildDualTemplateCheckWarning,
  buildDualTemplateNotIncludedWarning,
  mergeDualTemplateBankRows,
  DUAL_TEMPLATE_BALANCE_SKIP_REASON,
  DUAL_TEMPLATE_BALANCE_STATUS,
  DUAL_TEMPLATE_CHECK_STATUS,
  runDualTemplateCheck
};
