'use strict';

// v3.2.27 明细+余额账单模板的自动核对（spec：changes/v3.2.27/feat/statement-dual-template-check/spec.md §3.3、§3.4）：
//   按 账号 + 币种 + 日期 比对银行文件全量行与本次写出的明细的收支合计、笔数，发生额一致时再比余额；以及结论转成生成提示。
const assert = require('node:assert/strict');
const test = require('node:test');

const {
  DUAL_TEMPLATE_BANK_BALANCE_FIELD,
  DUAL_TEMPLATE_BALANCE_SKIP_REASON,
  DUAL_TEMPLATE_CHECK_WARNING_TYPE,
  buildDualTemplateCheckFailedWarning,
  buildDualTemplateCheckWarning,
  buildDualTemplateNotIncludedWarning,
  mergeDualTemplateBankRows,
  runDualTemplateCheck
} = require('../../../src/main-process/balance-check/dual-template-check');

const HEADER = ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', 'Debit Amount', 'Balance', 'Remark'];
const row = (merchantId, currency, billDate, credit = '', debit = '', balance = '') => [merchantId, currency, billDate, credit, debit, balance, ''];
const rows = (...items) => [HEADER, ...items];
const seed = (merchantId, currency, billDate, endBalance, generationMethod = '通过发生额计算') => ({
  merchantId, currency, billDate, endBalance, generationMethod
});
const itemOf = (check, billDate, merchantId = 'ACC1') => check.items.find((item) => item.billDate === billDate && item.merchantId === merchantId);

// 银行文件：ACC1 USD 两天，含明细三份文件的全部交易
const BANK = rows(
  row('ACC1', 'USD', '2026-12-01', '100.10', '', '1100.10'),
  row('ACC1', 'USD', '2026-12-01', '', '30.05', '1070.05'),
  row('ACC1', 'USD', '2026-12-01', '0.2', '', '1070.25'),
  row('ACC1', 'USD', '2026-12-02', '', '70.25', '1000')
);
const DETAIL = rows(
  row('ACC1', 'USD', '2026-12-01', '100.10'),
  row('ACC1', 'USD', '2026-12-01', '0.2'),
  row('ACC1', 'USD', '2026-12-01', '', '30.05'),
  row('ACC1', 'USD', '2026-12-02', '', '70.25')
);

test('发生额一致：收入、支出按 账号 + 币种 + 日期 分别合计，十进制精确相加；未传余额管理记录时不比余额', () => {
  const check = runDualTemplateCheck({ bankRows: BANK, detailRows: DETAIL });
  assert.deepEqual(check.items.map((item) => [item.billDate, item.status, item.bank, item.detail, item.balance]), [
    ['2026-12-01', 'matched', { credit: '100.3', debit: '30.05', count: 3 }, { credit: '100.3', debit: '30.05', count: 3 }, null],
    ['2026-12-02', 'matched', { credit: '0', debit: '70.25', count: 1 }, { credit: '0', debit: '70.25', count: 1 }, null]
  ]);
  assert.equal(check.balanceChecked, false);
  assert.deepEqual(check.summary, {
    accountCount: 1, matchedAccountCount: 1, dayCount: 2, amountMatchedDays: 2, amountMismatchedDays: 0, unreadableDays: 0, unverifiedDays: 0,
    countDifferDays: 0,
    balanceMatchedDays: 0, balanceMismatchedDays: 0, balanceSkippedDays: 0, balanceNotGeneratedDays: 0
  });
  // 0.1 + 0.2 这类二进制浮点误差不影响比较
  const float = runDualTemplateCheck({
    bankRows: rows(row('A', 'USD', '2026-12-01', '0.3')),
    detailRows: rows(row('A', 'USD', '2026-12-01', 0.1), row('A', 'USD', '2026-12-01', 0.2))
  });
  assert.deepEqual([float.items[0].status, float.items[0].creditDifference, float.items[0].countDiffers], ['matched', '0', true]);
});

test('发生额不一致：收入、支出各自比，差额 = 银行文件 − 明细；差额绝对值小于 0.005 才算一致', () => {
  const credit = runDualTemplateCheck({ bankRows: BANK, detailRows: rows(...DETAIL.slice(2)) });
  assert.deepEqual([itemOf(credit, '2026-12-01').status, itemOf(credit, '2026-12-01').creditDifference, itemOf(credit, '2026-12-01').debitDifference],
    ['amount-mismatched', '100.1', '0']);
  const debit = runDualTemplateCheck({ bankRows: BANK, detailRows: rows(...DETAIL.slice(1, 3), row('ACC1', 'USD', '2026-12-01', '', '30'), DETAIL[4]) });
  assert.deepEqual([itemOf(debit, '2026-12-01').status, itemOf(debit, '2026-12-01').debitDifference], ['amount-mismatched', '0.05']);
  // 收入与支出互相抵消的差额不算一致（净额相同、两项都不同）
  const offset = runDualTemplateCheck({
    bankRows: rows(row('A', 'USD', '2026-12-01', '10'), row('A', 'USD', '2026-12-01', '', '10')),
    detailRows: rows(row('A', 'USD', '2026-12-01', '15'), row('A', 'USD', '2026-12-01', '', '15'))
  });
  assert.equal(offset.items[0].status, 'amount-mismatched');
  const tolerance = (detailCredit) => runDualTemplateCheck({
    bankRows: rows(row('A', 'USD', '2026-12-01', '10')), detailRows: rows(row('A', 'USD', '2026-12-01', detailCredit))
  }).items[0].status;
  assert.deepEqual([tolerance('10.0049'), tolerance('10.005'), tolerance('9.995')], ['matched', 'amount-mismatched', 'amount-mismatched']);
  assert.equal(credit.summary.amountMismatchedDays, 1);
});

test('日期取并集：银行文件多一天、明细多一天都记不一致；只核对银行文件里出现过的账户', () => {
  const bankExtra = runDualTemplateCheck({ bankRows: BANK, detailRows: rows(...DETAIL.slice(1, 4)) });
  assert.deepEqual([itemOf(bankExtra, '2026-12-02').status, itemOf(bankExtra, '2026-12-02').detail.count], ['bank-only', 0]);
  const detailExtra = runDualTemplateCheck({ bankRows: BANK, detailRows: rows(...DETAIL.slice(1), row('ACC1', 'USD', '2026-12-03', '5')) });
  assert.deepEqual([itemOf(detailExtra, '2026-12-03').status, itemOf(detailExtra, '2026-12-03').bank.count], ['detail-only', 0]);
  assert.equal(detailExtra.summary.amountMismatchedDays, 1);

  // 明细里有、银行文件里没有的账户：只汇总，不逐日列出
  const otherAccount = runDualTemplateCheck({
    bankRows: BANK,
    detailRows: rows(...DETAIL.slice(1), row('ACC2', 'USD', '2026-12-01', '9'), row('ACC2', 'USD', '2026-12-02', '9'), row('ACC1', 'EUR', '2026-12-01', '1'))
  });
  assert.deepEqual(otherAccount.items.map((item) => item.merchantId), ['ACC1', 'ACC1']);
  assert.deepEqual(otherAccount.uncheckedDetailAccounts, [
    { merchantId: 'ACC1', currency: 'EUR', days: 1 }, { merchantId: 'ACC2', currency: 'USD', days: 2 }
  ]);
  assert.equal(otherAccount.summary.amountMismatchedDays, 0);
});

test('笔数：银行侧数收支不都为 0 的行，明细侧数写出的行；只有笔数不同时不算不一致', () => {
  const check = runDualTemplateCheck({
    bankRows: rows(row('A', 'USD', '2026-12-01', '60'), row('A', 'USD', '2026-12-01', '40'), row('A', 'USD', '2026-12-01', '0', '', '500'),
      row('A', 'USD', '2026-12-01', '', '', '500')),
    detailRows: rows(row('A', 'USD', '2026-12-01', '100'), row('A', 'USD', '2026-12-01', '0', '0'))
  });
  assert.deepEqual([check.items[0].status, check.items[0].bank.count, check.items[0].detail.count, check.items[0].countDiffers],
    ['matched', 2, 1, true]);
  assert.deepEqual([check.summary.countDifferDays, check.summary.amountMismatchedDays], [1, 0]);

  // 收入、支出都不为 0 的行：明细不导出这种行，银行侧照常计入 → 报不一致（spec A5）
  const both = runDualTemplateCheck({
    bankRows: rows(row('A', 'USD', '2026-12-01', '7', '3')), detailRows: rows(row('A', 'USD', '2026-12-01', '7', '3'))
  });
  assert.deepEqual([both.items[0].status, both.items[0].bank, both.items[0].detail],
    ['bank-only', { credit: '7', debit: '3', count: 1 }, { credit: '0', debit: '0', count: 0 }]);
});

test('账户键按币种大写比较；账号为空、日期为空的银行行不参与，按币种计数；金额读不成数字的那一天记为无法核对', () => {
  const check = runDualTemplateCheck({
    bankRows: rows(row('A', 'USD', '2026-12-01', '10'), row('', 'EUR', '2026-12-01', '5'), row('', 'EUR', '2026-12-02', '', '6'),
      row('', 'JPY', '2026-12-01', '1'), row('', 'GBP', '2026-12-01', '', '', '88'), row('A', 'USD', '', '3'), row('A', 'USD', '2026-12-02', 'abc')),
    detailRows: rows(row('A', 'usd', '2026-12-01', '10'), row('', 'USD', '2026-12-01', '4'))
  });
  assert.deepEqual(check.items.map((item) => [item.billDate, item.status, item.currency]),
    [['2026-12-01', 'matched', 'USD'], ['2026-12-02', 'unreadable', 'USD']]);
  assert.deepEqual(check.bankRowsWithoutAccount, [{ currency: 'EUR', count: 2 }, { currency: 'JPY', count: 1 }]);
  assert.equal(check.bankRowsWithoutDate, 1);
  assert.deepEqual([check.summary.unreadableDays, check.uncheckedDetailAccounts.length], [1, 0]);
});

test('余额检查：发生额一致时，余额管理当天的余额须等于银行文件当天出现过的某个余额，不看排列方向', () => {
  const balanceOf = (seeds, { bankRows = BANK, detailRows = DETAIL, balanceAdjustments = [] } = {}) => {
    const check = runDualTemplateCheck({ bankRows, detailRows, balanceSeeds: seeds, balanceAdjustments });
    return { check, first: itemOf(check, '2026-12-01').balance, second: itemOf(check, '2026-12-02') && itemOf(check, '2026-12-02').balance };
  };
  // 期末余额是当天最后一行，也可能是第一行（倒序文件）：只要当天出现过就算一致
  const matched = balanceOf([seed('ACC1', 'USD', '2026-12-01', 1070.25), seed('ACC1', 'USD', '2026-12-02', 1000)]);
  assert.deepEqual([matched.first.status, matched.second.status, matched.check.balanceChecked], ['matched', 'matched', true]);
  assert.deepEqual([matched.check.summary.balanceMatchedDays, matched.check.summary.balanceMismatchedDays], [2, 0]);
  assert.equal(balanceOf([seed('ACC1', 'USD', '2026-12-01', 1100.1)]).first.status, 'matched');
  // 币种写法不同（usd）照常找到记录
  assert.equal(balanceOf([seed('ACC1', 'usd', '2026-12-01', 1070.25)]).first.status, 'matched');

  const mismatched = balanceOf([seed('ACC1', 'USD', '2026-12-01', 1070.26), seed('ACC1', 'USD', '2026-12-02', 1000.004)]);
  assert.deepEqual([mismatched.first.status, mismatched.first.seedBalance, mismatched.first.bankFirstBalance, mismatched.first.bankLastBalance,
    mismatched.first.bankBalanceCount], ['mismatched', 1070.26, 1100.1, 1070.25, 3]);
  assert.equal(mismatched.second.status, 'matched', '差额绝对值小于 0.005 为一致');

  // 生成的记录先扣回截至该日的余额附加值再比；人工录入、余额账单的记录按原值
  const adjustments = [{ merchantId: 'ACC1', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 500 }];
  assert.equal(balanceOf([seed('ACC1', 'USD', '2026-12-01', 1570.25)], { balanceAdjustments: adjustments }).first.status, 'matched');
  assert.equal(balanceOf([seed('ACC1', 'USD', '2026-12-01', 1070.25)], { balanceAdjustments: adjustments }).first.status, 'mismatched');
  assert.equal(balanceOf([seed('ACC1', 'USD', '2026-12-01', 1070.25, '人工录入')], { balanceAdjustments: adjustments }).first.status, 'matched');
});

test('余额检查：发生额不一致的不比；没有记录、多条记录、银行文件没有余额、附加值超过两位小数的只记未比', () => {
  const R = DUAL_TEMPLATE_BALANCE_SKIP_REASON;
  const mismatch = runDualTemplateCheck({ bankRows: BANK, detailRows: rows(...DETAIL.slice(2)), balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 1)] });
  assert.equal(itemOf(mismatch, '2026-12-01').balance, null);

  const reasonOf = (options) => itemOf(runDualTemplateCheck({ bankRows: BANK, detailRows: DETAIL, ...options }), '2026-12-01').balance;
  assert.deepEqual(reasonOf({ balanceSeeds: [] }), { status: 'skipped', reason: R.noSeed });
  assert.deepEqual(reasonOf({ balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 1070.25), seed('ACC1', 'usd', '2026-12-01', 1070.25)] }),
    { status: 'skipped', reason: R.duplicateSeed });
  assert.deepEqual(reasonOf({
    balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 1070.255)],
    balanceAdjustments: [{ merchantId: 'ACC1', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 0.005 }]
  }), { status: 'skipped', reason: R.subCentAdjustment });
  const noBalance = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10')), detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10')),
    balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 10)]
  });
  assert.deepEqual(noBalance.items[0].balance, { status: 'skipped', reason: R.noBankBalance });
  assert.equal(noBalance.summary.balanceSkippedDays, 1);
});

test('多份银行文件合成一份：列按第一份的表头对齐，缺的列留空', () => {
  const other = [['BillDate', 'MerchantId', 'Credit Amount', 'Currency'], ['2026-12-03', 'ACC1', '8', 'USD']];
  const merged = mergeDualTemplateBankRows([BANK, other, null, []]);
  // 末尾多两列：行来源（这一行所在的文件是不是按币种取账号的模板读的）、有读不出的单元格的标记
  assert.deepEqual(merged[0], HEADER.concat(merged[0].slice(-2)));
  assert.equal(merged[0].length, HEADER.length + 2);
  assert.equal(merged.length, BANK.length + 1);
  assert.deepEqual(merged.at(-1), ['ACC1', 'USD', '2026-12-03', '8', '', '', '', '', '']);
  assert.deepEqual(mergeDualTemplateBankRows([]), [[]]);
  // 已合并过的行再合并：不重复加来源列
  assert.deepEqual(mergeDualTemplateBankRows([merged])[0], merged[0]);
});

test('多个银行模板混用：按币种取账号的文件里账号为空记“币种未维护大账号”，按账号列取账号的文件里记“账号为空”，互不混淆', () => {
  const currencyOnlyFile = rows(row('', 'EUR', '2026-12-01', '5'), row('ACC1', 'USD', '2026-12-01', '1'));
  const accountColumnFile = rows(row('', 'USD', '2026-12-01', '7'), row('', 'USD', '2026-12-01', '', '2'));
  const check = runDualTemplateCheck({
    bankRows: mergeDualTemplateBankRows([{ rows: currencyOnlyFile, currencyOnly: true }, { rows: accountColumnFile, currencyOnly: false }]),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '1'))
  });
  assert.deepEqual(check.bankRowsWithUnmappedCurrency, [{ currency: 'EUR', count: 1 }]);
  assert.deepEqual(check.bankRowsWithoutAccount, [{ currency: 'USD', count: 2 }]);
  const warning = buildDualTemplateCheckWarning({ check });
  assert.equal(warning.summary, '余额校验：1 个账户、1 天发生额一致（本次没有生成余额，未比余额）；'
    + '银行文件有 1 个币种未维护大账号（1 行），未核对；银行文件有 2 行账号为空，未核对');
  assert.ok(warning.detailLines.includes('银行文件里以下币种未维护大账号，未核对：EUR（1 行）；请在明细+余额账单模板的映射关系管理 → MerchantId【映射管理】中补上'));
  assert.ok(warning.detailLines.includes('银行文件里账号为空的行未核对，按币种：USD（2 行）'));
});

// v3.2.38「需要币种映射」：读取时在 rowMetas 里标出币种写法没有配置的行
test('币种写法没有配置的银行行：不算进任何账户，单独计数并写明去【映射设置】补；其中只有余额的行可能正是相等的那一笔，不判余额不一致', () => {
  const unconfigured = { currencyValueUnmapped: true };
  const run = (extraRows, extraMetas) => {
    const bank = rows(row('ACC1', 'USD', '2026-12-01', '10', '', '110'), ...extraRows);
    bank.rowMetas = [{}, ...extraMetas].map((meta, index) => ({ sourceRowNumber: index + 2, ...meta }));
    return runDualTemplateCheck({
      bankRows: mergeDualTemplateBankRows([{ rows: bank, currencyOnly: true }]),
      detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10')),
      balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 120)]
    });
  };
  const amountRows = [row('ACC1', 'CA', '2026-12-01', '5'), row('', 'CA', '2026-12-02', '', '6'), row('', 'EUR', '2026-12-01', '7'), row('ACC1', 'BR', '2026-12-01')];
  const check = run(amountRows, [unconfigured, unconfigured, {}, unconfigured]);
  assert.deepEqual(check.items.map((item) => [item.currency, item.billDate, item.status, item.balance.status]), [['USD', '2026-12-01', 'matched', 'mismatched']]);
  // 收支、余额都没有的行（BR）不算；没有维护大账号的币种（EUR）仍单独记
  assert.deepEqual(check.bankRowsWithUnconfiguredCurrency, [{ currency: 'CA', count: 2 }]);
  assert.deepEqual([check.bankRowsWithUnmappedCurrency, check.bankRowsWithoutAccount], [[{ currency: 'EUR', count: 1 }], []]);
  const warning = buildDualTemplateCheckWarning({ check });
  assert.equal(warning.level, 'warning');
  assert.match(warning.summary, /；银行文件有 1 种币种写法没有在【映射设置】中配置（2 行），未核对；银行文件有 1 个币种未维护大账号（1 行），未核对$/);
  assert.ok(warning.detailLines.includes('银行文件里以下币种写法没有在「需要币种映射」的【映射设置】中配置，也不是币种代码，未核对：CA（2 行）；'
    + '请在明细+余额账单模板的映射关系管理中补上'));

  const withBalanceOnly = run([row('ACC1', 'CA', '2026-12-01', '', '', '120')], [unconfigured]);
  assert.deepEqual(withBalanceOnly.items[0].balance, { status: 'skipped', reason: DUAL_TEMPLATE_BALANCE_SKIP_REASON.bankFileIncomplete });
  assert.deepEqual(withBalanceOnly.bankRowsWithUnconfiguredCurrency, [{ currency: 'CA', count: 1 }]);
  // 只影响它自己的账号与日期；账号或日期认不出时才放宽。别的日期、别的账号余额不同照样报不一致
  const balanceStatusWith = (merchantId, billDate) => run([row(merchantId, 'CA', billDate, '', '', '120')], [unconfigured]).items[0].balance.status;
  assert.deepEqual([['ACC1', '2026-12-01'], ['', '2026-12-01'], ['ACC1', ''], ['ACC1', '不是日期'], ['', '']].map((scope) => balanceStatusWith(...scope)), Array(5).fill('skipped'));
  assert.deepEqual([['ACC1', '2026-11-30'], ['', '2026-12-02'], ['ACC2', '2026-12-01'], ['ACC2', '']].map((scope) => balanceStatusWith(...scope)), Array(4).fill('mismatched'));
});

test('银行余额取源值：会计写法的负数按负数比，不被读成正数；写法无法确认的不参与比对、不判一致', () => {
  const BANK_HEADER = ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', 'Debit Amount', 'Balance', DUAL_TEMPLATE_BANK_BALANCE_FIELD];
  const bankOf = (balance) => [BANK_HEADER, ['ACC1', 'USD', '2026-12-01', '10', '', '', balance]];
  const detail = rows(row('ACC1', 'USD', '2026-12-01', '10'));
  const balanceOf = (balance, endBalance) => runDualTemplateCheck({
    bankRows: bankOf(balance), detailRows: detail, balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', endBalance)]
  }).items[0].balance;
  // (1,200.50) 是 -1200.50：余额管理 +1200.50 时不一致，-1200.50 时一致
  assert.equal(balanceOf('(1,200.50)', 1200.5).status, 'mismatched');
  assert.equal(balanceOf('(1,200.50)', -1200.5).status, 'matched');
  assert.equal(balanceOf('1,200.50', 1200.5).status, 'matched');
  assert.equal(balanceOf(1200.5, 1200.5).status, 'matched');
  // 写法无法确认（带文字、科学计数、位数存不下）：未比，写明原因
  ['1200.50 CR', '1.2e3', '100000000000000.01'].forEach((text) => {
    assert.deepEqual(balanceOf(text, 1200.5), { status: 'skipped', reason: DUAL_TEMPLATE_BALANCE_SKIP_REASON.bankBalanceUnreadable }, text);
  });
  // 当天另有读得出的余额：相等即一致；都不相等时，读不出的那一个可能正是相等的，记未比而不是不一致
  const mixed = (endBalance) => runDualTemplateCheck({
    bankRows: [BANK_HEADER, ['ACC1', 'USD', '2026-12-01', '4', '', '', '900'], ['ACC1', 'USD', '2026-12-01', '6', '', '', '906 CR']],
    detailRows: detail, balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', endBalance)]
  }).items[0].balance;
  assert.equal(mixed(900).status, 'matched');
  assert.deepEqual(mixed(906), { status: 'skipped', reason: DUAL_TEMPLATE_BALANCE_SKIP_REASON.bankBalanceUnreadable });
  const warning = buildDualTemplateCheckWarning({
    check: runDualTemplateCheck({ bankRows: bankOf('1200.50 CR'), detailRows: detail, balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 1200.5)] })
  });
  assert.deepEqual([warning.level, warning.summary], ['warning', '余额校验：1 个账户、1 天发生额一致，其中 0 天余额一致、1 天未比余额']);
  assert.match(warning.detailLines[1], /未比余额（银行文件这一天有余额的写法无法确认）/);
});

test('只比本次生成的余额：不在本次生成余额的明细里的账户或日期，余额管理里即使有历史记录也不拿来比', () => {
  // 渠道里 ACC1 出余额、ACC2 只出明细；余额管理里恰有 ACC2 当天的历史记录，且与银行余额相等
  const bank = rows(row('ACC1', 'USD', '2026-12-01', '10', '', '110'), row('ACC2', 'USD', '2026-12-01', '5', '', '55'));
  const detail = rows(row('ACC1', 'USD', '2026-12-01', '10'), row('ACC2', 'USD', '2026-12-01', '5'));
  const check = runDualTemplateCheck({
    bankRows: bank, detailRows: detail, balanceDetailRows: rows(row('ACC1', 'USD', '2026-12-01', '10')),
    balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 110), seed('ACC2', 'USD', '2026-12-01', 55)]
  });
  assert.equal(itemOf(check, '2026-12-01', 'ACC1').balance.status, 'matched');
  assert.deepEqual(itemOf(check, '2026-12-01', 'ACC2').balance, { status: 'skipped', reason: DUAL_TEMPLATE_BALANCE_SKIP_REASON.notGenerated });
  assert.deepEqual([check.summary.balanceMatchedDays, check.summary.balanceSkippedDays, check.summary.balanceNotGeneratedDays], [1, 1, 1]);
  // 按设置不出余额：只作说明，不逐日列出
  const warning = buildDualTemplateCheckWarning({ check });
  assert.deepEqual([warning.level, warning.summary],
    ['notice', '余额校验：2 个账户、2 天发生额一致，其中 1 天余额一致、1 天本次没有生成余额']);
  assert.equal(warning.detailLines.length, 1);
  // 不传 balanceDetailRows：按明细的全部行
  const all = runDualTemplateCheck({
    bankRows: bank, detailRows: detail, balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 110), seed('ACC2', 'USD', '2026-12-01', 55)]
  });
  assert.equal(all.summary.balanceMatchedDays, 2);
});

test('明细里会写出、却归不到账户或日期的行：计数并提示未核对，不让结论看起来全部一致', () => {
  const check = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10'), row('ACC1', 'USD', '', '30'), row('', 'USD', '2026-12-01', '', '4'),
      // 收支都为空的行不写进明细，不计
      row('ACC1', 'USD', '', '', ''))
  });
  assert.deepEqual([check.detailRowsWithoutDate, check.detailRowsWithoutAccount], [1, 1]);
  const warning = buildDualTemplateCheckWarning({ check });
  assert.equal(warning.level, 'warning');
  assert.equal(warning.summary, '余额校验：1 个账户、1 天发生额一致（本次没有生成余额，未比余额）；明细有 1 行账号为空，未核对；明细有 1 行账单日期为空，未核对');
  assert.ok(warning.detailLines.includes('明细里账号或账单日期为空的行已写进明细账单，但归不到账户或日期，没有参与核对'));
});

test('银行文件某天只有余额、收支为 0，明细也没有这一天：两边都没有交易，不算一个核对日（spec D11）', () => {
  const check = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10', '', '110'), row('ACC1', 'USD', '2026-12-02', '', '', '777'), row('ACC1', 'USD', '2026-12-03', '0', '0.00', '777')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10'))
  });
  assert.deepEqual(check.items.map((item) => [item.billDate, item.status]), [['2026-12-01', 'matched']]);
  // 明细有这一天的交易、银行文件只有余额行：照常列出并记不一致
  const detailOnly = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-02', '', '', '777')), detailRows: rows(row('ACC1', 'USD', '2026-12-02', '3'))
  });
  assert.deepEqual(detailOnly.items.map((item) => [item.billDate, item.status]), [['2026-12-02', 'detail-only']]);
});

// release/v3.2.27 集成审查第 1 轮 P2：银行文件列出了账户（账号、币种、日期都有），只是收支都为 0、余额为空——账户仍在银行文件里，
//   明细在它上面的交易按「银行当天无交易」记不一致，不当成不在银行文件中的账户；这种行不计笔数，也不单独成为核对日
test('银行文件里只有收支为 0、余额为空的行的账户：仍算在银行文件里，明细的交易记不一致', () => {
  const zeroOnly = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '0', '0')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10'))
  });
  assert.deepEqual(zeroOnly.items.map((item) => [item.billDate, item.status, item.bank.count]), [['2026-12-01', 'detail-only', 0]]);
  assert.deepEqual([zeroOnly.uncheckedDetailAccounts, zeroOnly.summary.amountMismatchedDays], [[], 1]);
  // 明细也没有这个账户的交易：没有核对日，不报不一致
  const bothEmpty = runDualTemplateCheck({ bankRows: rows(row('ACC1', 'USD', '2026-12-01', '', '')), detailRows: rows(row('ACC2', 'USD', '2026-12-01', '5')) });
  assert.deepEqual([bothEmpty.items, bothEmpty.uncheckedDetailAccounts.map((account) => account.merchantId)], [[], ['ACC2']]);
  // 缺日期的这种行不能说明银行文件覆盖了这个账户：照旧算不在银行文件中
  const withoutDate = runDualTemplateCheck({ bankRows: rows(row('ACC1', 'USD', '', '0', '0')), detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10')) });
  assert.deepEqual([withoutDate.items, withoutDate.uncheckedDetailAccounts.length, withoutDate.summary.amountMismatchedDays], [[], 1, 0]);
});

test('只有一边有这一天的交易：即使那一边当天收支相互冲正、合计为 0，也记不一致（Codex 第 2 轮 P1）', () => {
  const offsetting = [row('ACC1', 'USD', '2026-12-01', '100'), row('ACC1', 'USD', '2026-12-01', '-100')];
  const next = row('ACC1', 'USD', '2026-12-02', '10');
  const bankOnly = runDualTemplateCheck({ bankRows: rows(...offsetting, next), detailRows: rows(next) });
  assert.deepEqual(bankOnly.items.map((item) => [item.billDate, item.status, item.bank.count, item.detail.count]),
    [['2026-12-01', 'bank-only', 2, 0], ['2026-12-02', 'matched', 1, 1]]);
  assert.equal(buildDualTemplateCheckWarning({ check: bankOnly }).summary, '余额校验：1 天发生额不一致');
  const detailOnly = runDualTemplateCheck({ bankRows: rows(next), detailRows: rows(...offsetting, next) });
  assert.deepEqual(detailOnly.items.map((item) => [item.billDate, item.status]), [['2026-12-01', 'detail-only'], ['2026-12-02', 'matched']]);
});

test('有不一致、又有按设置不出余额的账户：摘要里两者都写', () => {
  const check = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10', '', '110'), row('ACC2', 'USD', '2026-12-01', '5', '', '55')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10'), row('ACC2', 'USD', '2026-12-01', '7')),
    balanceDetailRows: rows(row('ACC2', 'USD', '2026-12-01', '7')),
    balanceSeeds: []
  });
  const warning = buildDualTemplateCheckWarning({ check });
  assert.deepEqual([warning.level, warning.summary], ['warning', '余额校验：1 天发生额不一致；1 天本次没有生成余额']);
});

test('银行文件没有读完整时找不到相等的余额记未比，不判余额不一致；有不一致时摘要同样写出未比余额的天数', () => {
  const seeds = [{ merchantId: 'ACC1', currency: 'USD', billDate: '2026-12-01', endBalance: 100, generationMethod: '通过发生额计算' }];
  const input = {
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10', '', '90')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10')),
    balanceSeeds: seeds
  };
  assert.equal(runDualTemplateCheck(input).items[0].balance.status, 'mismatched');
  const incomplete = runDualTemplateCheck({ ...input, bankBalancesIncomplete: true });
  assert.deepEqual([incomplete.items[0].balance.status, incomplete.items[0].balance.reason], ['skipped', 'bank-file-incomplete']);
  // 相等的余额读到了：照常记一致
  const matched = runDualTemplateCheck({ ...input, bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10', '', '100')), bankBalancesIncomplete: true });
  assert.equal(matched.items[0].balance.status, 'matched');
  // 另一天发生额不一致：摘要里仍写出未比余额的那一天
  const mixed = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10', '', '90'), row('ACC1', 'USD', '2026-12-02', '5', '', '95')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10'), row('ACC1', 'USD', '2026-12-02', '7')),
    balanceSeeds: seeds,
    bankBalancesIncomplete: true
  });
  assert.equal(buildDualTemplateCheckWarning({ check: mixed }).summary, '余额校验：1 天发生额不一致；1 天未比余额');
});

test('只有余额的银行行缺账号、币种或日期：计数提示，找不到相等的余额时记未比；摘要的账户数只算有一致日的账户', () => {
  const seeds = [{ merchantId: 'ACC1', currency: 'USD', billDate: '2026-12-01', endBalance: 200, generationMethod: '通过发生额计算' }];
  const check = runDualTemplateCheck({
    // 第 4 行有账号、日期，只缺币种（release/v3.2.27 集成审查第 5 轮 P2：提示里要写到币种）
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10', '', '100'), row('ACC1', 'USD', '', '', '', '200'), row('', 'USD', '2026-12-01', '', '', '300'),
      row('ACC1', '', '2026-12-01', '', '', '400')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10')),
    balanceSeeds: seeds
  });
  assert.equal(check.bankBalanceRowsUnattributed, 3);
  assert.deepEqual([check.items[0].balance.status, check.items[0].balance.reason], ['skipped', 'bank-file-incomplete']);
  const warning = buildDualTemplateCheckWarning({ check });
  assert.equal(warning.level, 'warning');
  assert.match(warning.summary, /银行文件有 3 行只有余额，且账号、币种或账单日期为空（或日期无效），其中的余额未参与核对/);

  // 账户 B 唯一的一天无法核对：不算进“一致”的账户数
  const partial = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10'), row('ACC2', 'USD', '2026-12-01', '10000000000000')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10'), row('ACC2', 'USD', '2026-12-01', '10000000000000'))
  });
  assert.deepEqual([partial.summary.accountCount, partial.summary.matchedAccountCount], [2, 1]);
  assert.match(buildDualTemplateCheckWarning({ check: partial }).summary, /^余额校验：1 个账户、1 天发生额一致/);
});

test('币种为空的行不参与核对（缺币种时不同币种的差额会相互抵消），两边分别计数提示', () => {
  // 同一账号同一天：银行 USD 100、EUR 20，明细 USD 20、EUR 100；都没有币种时两边合计都是 120
  const check = runDualTemplateCheck({
    bankRows: rows(row('ACC1', '', '2026-12-01', '100'), row('ACC1', '', '2026-12-01', '20')),
    detailRows: rows(row('ACC1', '', '2026-12-01', '20'), row('ACC1', '', '2026-12-01', '100'))
  });
  assert.equal(check.items.length, 0);
  assert.deepEqual([check.bankRowsWithoutCurrency, check.detailRowsWithoutCurrency], [2, 2]);
  const warning = buildDualTemplateCheckWarning({ check });
  assert.equal(warning.level, 'warning');
  assert.match(warning.summary, /银行文件有 2 行币种为空，未核对；明细有 2 行币种为空，未核对/);
  assert.doesNotMatch(warning.summary, /一致/);
});

test('银行行里有读不出的单元格：所在的那一天整天记无法核对，不计入一致', () => {
  // 第 2 行的支出是没有结果的公式（读出来是空白）：这一天只有收入 10 看上去与明细相符
  const bank = Object.assign(rows(row('ACC1', 'USD', '2026-12-01', '10', '', '110'), row('ACC1', 'USD', '2026-12-02', '5', '', '115')),
    { rowMetas: [{ sourceRowNumber: 2 }, { sourceRowNumber: 3 }] });
  const input = {
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10'), row('ACC1', 'USD', '2026-12-02', '5')),
    balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 110), seed('ACC1', 'USD', '2026-12-02', 115)]
  };
  const clean = runDualTemplateCheck({ ...input, bankRows: mergeDualTemplateBankRows([{ rows: bank }]) });
  assert.deepEqual(clean.items.map((item) => item.status), ['matched', 'matched']);
  const flagged = runDualTemplateCheck({ ...input, bankRows: mergeDualTemplateBankRows([{ rows: bank, unverifiedRowNumbers: new Set([2]) }]) });
  assert.deepEqual(flagged.items.map((item) => [item.billDate, item.status]), [['2026-12-01', 'unreadable'], ['2026-12-02', 'matched']]);
  // 摘要与逐日说明写银行文件里有单元格的值无法确认，不说金额读不成数字（release/v3.2.27 集成审查第 4 轮 P2）
  const flaggedWarning = buildDualTemplateCheckWarning({ check: flagged });
  assert.match(flaggedWarning.summary, /^余额校验：1 个账户、1 天发生额与余额一致；1 天银行文件里有单元格的值无法确认，未核对/);
  assert.doesNotMatch(flaggedWarning.summary, /无法读成数字/);
  // 读不出的格使这一行看上去既没有发生额也没有余额时同样算
  const blank = Object.assign(rows(row('ACC1', 'USD', '2026-12-01'), row('ACC1', 'USD', '2026-12-01', '10')),
    { rowMetas: [{ sourceRowNumber: 2 }, { sourceRowNumber: 3 }] });
  const blankCheck = runDualTemplateCheck({
    bankRows: mergeDualTemplateBankRows([{ rows: blank, unverifiedRowNumbers: [2] }]), detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10'))
  });
  assert.deepEqual(blankCheck.items.map((item) => item.status), ['unreadable']);
});

test('逐日明细有条数上限时不一致的排在前面；余额不一致的那一天同时写出笔数不同', () => {
  const dates = Array.from({ length: 51 }, (_, index) => new Date(Date.UTC(2026, 8, 1 + index)).toISOString().slice(0, 10));
  const bankRows = rows(...dates.map((date) => row('ACC1', 'USD', date, '10')));
  // 前 50 天明细拆成两笔 5（只是笔数不同），最后一天明细是 11（金额不一致）
  const detailRows = rows(...dates.flatMap((date, index) => (index < 50
    ? [row('ACC1', 'USD', date, '5'), row('ACC1', 'USD', date, '5')] : [row('ACC1', 'USD', date, '11')])));
  const warning = buildDualTemplateCheckWarning({ check: runDualTemplateCheck({ bankRows, detailRows }) });
  assert.match(warning.summary, /1 天发生额不一致；50 天笔数不同/);
  const itemLines = warning.detailLines.filter((line) => /账单日期：/.test(line));
  assert.match(itemLines[0], new RegExp(`账单日期：${dates[50]}`), '唯一的金额差异排在最前');

  const both = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '100', '', '110')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '60'), row('ACC1', 'USD', '2026-12-01', '40')),
    balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 111)]
  });
  const line = buildDualTemplateCheckWarning({ check: both }).detailLines.find((item) => /账单日期：.*余额不一致/.test(item));
  assert.match(line, /余额不一致，余额管理 111.*笔数不同（银行文件 1 笔，明细 2 笔）/);
});

test('银行余额是数值时按数值的有效位数判断；Excel 存不下的位数记无法确认', () => {
  const seeds = [{ merchantId: 'ACC1', currency: 'USD', billDate: '2026-12-01', endBalance: 100000000000000.02, generationMethod: '明细账单中的Balance' }];
  const check = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10', '', 100000000000000.02)),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10')),
    balanceSeeds: seeds
  });
  assert.deepEqual([check.items[0].balance.status, check.items[0].balance.reason], ['skipped', 'bank-balance-unreadable']);
  // 数值大到存不下两位小数（1000000000000000.05 读出来已是整数、有效位数很少）同样无法确认
  const huge = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10', '', 1000000000000000)),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10')),
    balanceSeeds: [{ ...seeds[0], endBalance: 1000000000000000 }]
  });
  assert.deepEqual([huge.items[0].balance.status, huge.items[0].balance.reason], ['skipped', 'bank-balance-unreadable']);
  // 按原文还原成文本的长整数同样按这个上限判断
  const restored = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '10', '', '10000000000000000')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '10')),
    balanceSeeds: [{ ...seeds[0], endBalance: 10000000000000000 }]
  });
  assert.deepEqual([restored.items[0].balance.status, restored.items[0].balance.reason], ['skipped', 'bank-balance-unreadable']);
});

test('金额大到数值存不下两位小数时记为无法核对，不把一分钱的差当成一致；一个账户一天几万笔照常相加', () => {
  const huge = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '100000000000000.01')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '100000000000000.02'))
  });
  assert.deepEqual(huge.items.map((item) => item.status), ['unreadable']);
  assert.match(buildDualTemplateCheckWarning({ check: huge }).summary, /1 天有金额无法读成数字或超出可精确核对的范围，未核对/);
  // 上限以内的大额照常精确比较
  const large = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '9999999999999.01')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '9999999999999.02'))
  });
  assert.deepEqual([large.items[0].status, large.items[0].creditDifference], ['amount-mismatched', '-0.01']);
  // 低于上限、但十进制原文数值存不下的（位数很多的三位小数）同样不按数值比
  const lossy = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '9000000000000.001')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '9000000000000.006'))
  });
  assert.deepEqual(lossy.items.map((item) => item.status), ['unreadable']);
  // 整数部分 13 位、带三位小数：映射时可能已被舍入成相邻的数（按正负号拆分等），同样不按数值比；两位小数照常
  const rounded = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '9000000000000.002')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '9000000000000.002'))
  });
  assert.deepEqual(rounded.items.map((item) => item.status), ['unreadable']);
  const twoDecimals = runDualTemplateCheck({
    bankRows: rows(row('ACC1', 'USD', '2026-12-01', '9000000000000.25')),
    detailRows: rows(row('ACC1', 'USD', '2026-12-01', '9000000000000.25'))
  });
  assert.deepEqual(twoDecimals.items.map((item) => item.status), ['matched']);
  const many = Array.from({ length: 70000 }, () => row('ACC1', 'USD', '2026-12-01', '1'));
  const bulk = runDualTemplateCheck({ bankRows: rows(...many), detailRows: rows(...many) });
  assert.deepEqual([bulk.items[0].status, bulk.items[0].bank, bulk.items[0].creditDifference],
    ['matched', { credit: '70000', debit: '0', count: 70000 }, '0']);
});

test('提示：银行文件没有读完整、余额附加值读不了时为 warning，并写明未核对的部分', () => {
  const check = runDualTemplateCheck({ bankRows: BANK, detailRows: DETAIL });
  const warning = buildDualTemplateCheckWarning({
    check,
    logTemplateLabel: '模板编号 9',
    bankFileNotes: [{
      summary: '1 份银行文件有内容没有读取（汇总行之后或工作表范围之外），未核对这部分',
      detailLines: ['银行文件「全量.xlsx」第 5 行……其后第 6 行还有内容没有读取'],
      logLine: '1 份银行文件有内容没有读取（汇总行之后或工作表范围之外）'
    }],
    balanceUnavailableReason: '余额附加值文件无法读取'
  });
  assert.equal(warning.level, 'warning');
  assert.equal(warning.summary, '余额校验：1 个账户、2 天发生额一致（余额附加值文件无法读取，未比余额）；'
    + '1 份银行文件有内容没有读取（汇总行之后或工作表范围之外），未核对这部分');
  assert.equal(warning.detailLines[1], '银行文件「全量.xlsx」第 5 行……其后第 6 行还有内容没有读取');
  assert.deepEqual(warning.logDetailLines.slice(1), ['1 份银行文件有内容没有读取（汇总行之后或工作表范围之外）']);
  assert.doesNotMatch(warning.logDetailLines.join('\n'), /全量\.xlsx/);
  // 有不一致时原因另列
  const mismatch = buildDualTemplateCheckWarning({
    check: runDualTemplateCheck({ bankRows: BANK, detailRows: rows() }), balanceUnavailableReason: '余额附加值文件无法读取'
  });
  assert.equal(mismatch.summary, '余额校验：2 天发生额不一致；余额附加值文件无法读取，未比余额');
});

test('活动日志里的币种只写三个字母的代码：币种列里是账号等内容时不原样写进日志', () => {
  const check = runDualTemplateCheck({
    bankRows: mergeDualTemplateBankRows([{
      rows: rows(row('', '6222000011112222', '2026-12-01', '5'), row('ACC1', '6222000011112222', '2026-12-01', '5'), row('ACC1', 'usd', '2026-12-01', '5')),
      currencyOnly: true
    }]),
    detailRows: rows(row('ACC7', '6222000011112222', '2026-12-01', '9'))
  });
  const warning = buildDualTemplateCheckWarning({ check });
  const logText = warning.logDetailLines.join('\n');
  assert.doesNotMatch(logText, /6222000011112222/);
  assert.match(logText, /（未识别的币种）（1 行）/);
  assert.match(logText, /币种：USD，账单日期：2026-12-01/);
  // 报错文件里照原样写，供核对
  assert.match(warning.detailLines.join('\n'), /6222000011112222（1 行）/);
});

test('提示：全部一致时只作说明（notice）；摘要写账户数、天数与“发生额与余额一致”', () => {
  const check = runDualTemplateCheck({
    bankRows: BANK, detailRows: DETAIL, balanceSeeds: [seed('ACC1', 'USD', '2026-12-01', 1070.25), seed('ACC1', 'USD', '2026-12-02', 1000)]
  });
  const warning = buildDualTemplateCheckWarning({ check, templateLabel: '渠道 A-全量', logTemplateLabel: '模板编号 9', fileNames: ['全量.csv'] });
  assert.deepEqual([warning.type, warning.level, warning.summary],
    [DUAL_TEMPLATE_CHECK_WARNING_TYPE, 'notice', '余额校验：1 个账户、2 天发生额与余额一致']);
  assert.deepEqual(warning.detailLines, ['余额校验（模板「渠道 A-全量」，银行文件：全量.csv）：1 个账户、2 天发生额与余额一致']);
  assert.deepEqual(warning.logDetailLines, ['余额校验（模板编号 9）：1 个账户、2 天发生额与余额一致']);

  // 本次没有生成余额：照常说明，不写“余额一致”
  const noBalance = buildDualTemplateCheckWarning({ check: runDualTemplateCheck({ bankRows: BANK, detailRows: DETAIL }) });
  assert.deepEqual([noBalance.level, noBalance.summary], ['notice', '余额校验：1 个账户、2 天发生额一致（本次没有生成余额，未比余额）']);
});

test('提示：有不一致或未核对的部分时为 warning，逐条列出；活动日志里的账号只写位数、不写金额', () => {
  const check = runDualTemplateCheck({
    bankRows: mergeDualTemplateBankRows([{ rows: rows(...BANK.slice(1), row('', 'EUR', '2026-12-01', '5')), currencyOnly: true }]),
    detailRows: rows(...DETAIL.slice(2), row('ACC9988', 'USD', '2026-12-01', '9')),
    balanceSeeds: [seed('ACC1', 'USD', '2026-12-02', 999)]
  });
  const warning = buildDualTemplateCheckWarning({
    check, templateLabel: '渠道 A-全量', logTemplateLabel: '模板编号 9', fileNames: ['全量.csv']
  });
  assert.equal(warning.level, 'warning');
  assert.equal(warning.summary,
    '余额校验：1 天发生额不一致，1 天余额不一致；1 个账户不在银行文件中，未核对；银行文件有 1 个币种未维护大账号（1 行），未核对');
  assert.deepEqual(warning.detailLines.slice(1), [
    '银行账号：ACC1，币种：USD，账单日期：2026-12-01：发生额不一致，银行文件 收入 100.3 / 支出 30.05（3 笔），明细 收入 0.2 / 支出 30.05（2 笔），差额 收入 100.1 / 支出 0',
    '银行账号：ACC1，币种：USD，账单日期：2026-12-02：发生额一致，余额不一致，余额管理 999（通过发生额计算），银行文件当天余额 首笔 1000 / 末笔 1000（共 1 个）',
    '以下账户的明细不在银行文件中，未核对：ACC9988 USD',
    '银行文件里以下币种未维护大账号，未核对：EUR（1 行）；请在明细+余额账单模板的映射关系管理 → MerchantId【映射管理】中补上',
    '提示：银行文件须与同一账户的其他明细文件在同一次导入里；分开导入时，银行文件所在的那一次会报不一致'
  ]);
  const logText = warning.logDetailLines.join('\n');
  assert.doesNotMatch(logText, /ACC1|ACC9988|100\.3|999|渠道 A-全量|全量\.csv/);
  assert.match(logText, /账号（4 位），币种：USD，账单日期：2026-12-01：发生额不一致/);
  assert.match(logText, /账号（7 位） USD/);

  // 只有笔数不同、未比余额：warning，写明原因
  const notes = buildDualTemplateCheckWarning({
    check: runDualTemplateCheck({
      bankRows: rows(row('A', 'USD', '2026-12-01', '60', '', '60'), row('A', 'USD', '2026-12-01', '40', '', '100')),
      detailRows: rows(row('A', 'USD', '2026-12-01', '100')),
      balanceSeeds: []
    })
  });
  assert.deepEqual([notes.level, notes.summary], ['warning', '余额校验：1 个账户、1 天发生额一致，其中 0 天余额一致、1 天未比余额；1 天笔数不同']);
  assert.equal(notes.detailLines[1],
    '银行账号：A，币种：USD，账单日期：2026-12-01：发生额一致，笔数不同（银行文件 2 笔，明细 1 笔），未比余额（余额管理里没有这一天的记录）');
  // 账号为空的行：模板按账号列取账号时的写法
  const blank = buildDualTemplateCheckWarning({
    check: runDualTemplateCheck({ bankRows: rows(row('', 'USD', '2026-12-01', '5')), detailRows: rows() })
  });
  assert.deepEqual([blank.level, blank.summary], ['warning', '余额校验：银行文件里没有可核对的交易；银行文件有 1 行账号为空，未核对']);
});

test('提示：不一致明细最多列 50 条，其余只计数', () => {
  const days = Array.from({ length: 60 }, (_item, index) => `2026-${String(Math.floor(index / 28) + 1).padStart(2, '0')}-${String((index % 28) + 1).padStart(2, '0')}`);
  const check = runDualTemplateCheck({ bankRows: rows(...days.map((day) => row('A', 'USD', day, '1'))), detailRows: rows() });
  const warning = buildDualTemplateCheckWarning({ check });
  assert.equal(warning.summary, '余额校验：60 天发生额不一致');
  assert.equal(warning.detailLines.filter((line) => line.includes('明细没有这一天的交易')).length, 50);
  assert.ok(warning.detailLines.includes('……其余 10 条不再列出'));
});

test('提示：本次导入不含银行文件时只作说明；未能核对时为 warning，日志不写原因原文', () => {
  const notIncluded = buildDualTemplateNotIncludedWarning({ templateLabels: ['渠道 A-全量'], logTemplateLabels: ['模板编号 9'] });
  assert.deepEqual([notIncluded.type, notIncluded.level, notIncluded.summary],
    [DUAL_TEMPLATE_CHECK_WARNING_TYPE, 'notice', '余额校验：本次导入不含明细+余额账单模板的文件，未核对']);
  assert.deepEqual(notIncluded.logDetailLines, ['余额校验：本次导入不含明细+余额账单模板（模板编号 9）的文件，未核对']);

  const failed = buildDualTemplateCheckFailedWarning({ reason: '文件「6222 全量.csv」不存在', detailLines: ['第 3 行'], logReason: '错误代码 FILE_READ' });
  // 原因可能带文件名：只进报错文件，摘要（会写进活动日志）不带
  assert.deepEqual([failed.level, failed.summary, failed.detailLines], ['warning', '余额校验未能进行',
    ['余额校验未能进行：文件「6222 全量.csv」不存在', '第 3 行']]);
  assert.deepEqual(failed.logDetailLines, ['余额校验未能进行：错误代码 FILE_READ']);
});
