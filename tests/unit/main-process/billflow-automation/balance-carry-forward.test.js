'use strict';

// v3.2.25 Billflow 自动化：无交易结转（spec §4.6，资金口径 A5）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { originalBalanceOf, outputBalanceOf, planCarryForward } = require('../../../../src/main-process/billflow-automation/balance-carry-forward');

const CALCULATED = '通过发生额计算';
const STATEMENT = '账单里的余额';
const MANUAL = '人工录入';
const BALANCE_STATEMENT = '余额账单';

function seed(merchantId, currency, billDate, endBalance, generationMethod = STATEMENT, extra = {}) {
  return { merchantId, currency, billDate, endBalance, generationMethod, templateName: 'CITI-GB', ...extra };
}

function plan(records, { startDate = '2026-11-25', endDate = '2026-11-25', adjustments = [] } = {}) {
  return planCarryForward({ records, adjustments, startDate, endDate, templateName: 'CITI-GB' });
}

function rows(additions) {
  return additions.map((record) => [record.merchantId, record.currency, record.billDate, record.endBalance]);
}

test('当天没有记录的账号沿用上一日余额补一条；当天已有记录的不动', () => {
  const result = plan([
    seed('A001', 'USD', '2026-11-24', 1000),
    seed('A002', 'USD', '2026-11-24', 500),
    seed('A002', 'USD', '2026-11-25', 650)
  ]);
  assert.deepEqual(rows(result.additions), [['A001', 'USD', '2026-11-25', 1000]]);
  assert.deepEqual(result.additions[0], {
    merchantId: 'A001',
    currency: 'USD',
    billDate: '2026-11-25',
    endBalance: 1000,
    generationMethod: CALCULATED,
    carryForward: true,
    templateName: 'CITI-GB'
  });
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.unanchored, []);
});

test('多日区间逐日结转；区间中间已有的记录保留并作为之后日期的上一日余额', () => {
  const result = plan([
    seed('A001', 'USD', '2026-11-22', 100),
    seed('A001', 'USD', '2026-11-24', 300)
  ], { startDate: '2026-11-23', endDate: '2026-11-26' });
  assert.deepEqual(rows(result.additions), [
    ['A001', 'USD', '2026-11-23', 100],
    ['A001', 'USD', '2026-11-25', 300],
    ['A001', 'USD', '2026-11-26', 300]
  ]);
});

test('同一账号不同币种各自结转；账号 + 币种是独立的余额链', () => {
  const result = plan([
    seed('A001', 'USD', '2026-11-24', 100),
    seed('A001', 'HKD', '2026-11-24', 900)
  ]);
  assert.deepEqual(rows(result.additions), [
    ['A001', 'HKD', '2026-11-25', 900],
    ['A001', 'USD', '2026-11-25', 100]
  ]);
});

test('断档：上一条记录与缺失日之间还缺日期时不结转，报出账号与缺的日期', () => {
  const result = plan([
    seed('A001', 'USD', '2026-11-21', 100),
    seed('A002', 'USD', '2026-11-24', 200)
  ]);
  assert.deepEqual(rows(result.additions), [['A002', 'USD', '2026-11-25', 200]]);
  assert.deepEqual(result.gaps, [{
    merchantId: 'A001',
    currency: 'USD',
    anchorDate: '2026-11-21',
    missingFrom: '2026-11-22',
    missingTo: '2026-11-24',
    targetDate: '2026-11-25'
  }]);
});

test('区间起点之前就缺日期：整个区间都不结转', () => {
  const result = plan([seed('A001', 'USD', '2026-11-20', 100)], { startDate: '2026-11-23', endDate: '2026-11-24' });
  assert.deepEqual(result.additions, []);
  assert.equal(result.gaps.length, 1);
  assert.equal(result.gaps[0].missingFrom, '2026-11-21');
  assert.equal(result.gaps[0].missingTo, '2026-11-22');
});

test('任务日期之前没有任何记录的账号不结转（当时还没有余额），单独列出', () => {
  const result = plan([
    seed('A001', 'USD', '2026-11-26', 100, MANUAL),
    seed('A002', 'USD', '2026-11-24', 50)
  ], { startDate: '2026-11-24', endDate: '2026-11-27' });
  // A001：11-24、11-25 之前没有记录；11-26 已有；11-27 由 11-26 结转
  assert.deepEqual(rows(result.additions), [
    ['A001', 'USD', '2026-11-27', 100],
    ['A002', 'USD', '2026-11-25', 50],
    ['A002', 'USD', '2026-11-26', 50],
    ['A002', 'USD', '2026-11-27', 50]
  ]);
  assert.deepEqual(result.unanchored, [{ merchantId: 'A001', currency: 'USD', from: '2026-11-24', to: '2026-11-25' }]);
});

test('余额附加值：生成的记录先扣回截至其日期的附加值，再叠加截至结转日的附加值', () => {
  const adjustments = [
    { merchantId: 'A001', currency: 'USD', effectiveDate: '2026-11-20', adjustmentValue: 10 },
    { merchantId: 'A001', currency: 'USD', effectiveDate: '2026-11-26', adjustmentValue: 5 }
  ];
  // 11-24 的生成记录 1010 = 银行原值 1000 + 附加值 10
  const result = plan([seed('A001', 'USD', '2026-11-24', 1010, STATEMENT)], {
    startDate: '2026-11-25', endDate: '2026-11-27', adjustments
  });
  assert.deepEqual(rows(result.additions), [
    ['A001', 'USD', '2026-11-25', 1010],
    ['A001', 'USD', '2026-11-26', 1015],
    ['A001', 'USD', '2026-11-27', 1015]
  ]);
  // 每一条结转记录扣回附加值后都是同一个银行原值，不会逐日重复叠加
  result.additions.forEach((record) => assert.equal(originalBalanceOf(record, adjustments), 1000));
});

test('余额附加值：上一日是银行原值口径（人工录入 / 余额账单）时不扣回，直接叠加截至结转日的附加值', () => {
  const adjustments = [{ merchantId: 'A001', currency: 'USD', effectiveDate: '2026-11-20', adjustmentValue: 10 }];
  for (const method of [MANUAL, BALANCE_STATEMENT]) {
    const result = plan([seed('A001', 'USD', '2026-11-24', 1000, method)], { adjustments });
    assert.deepEqual(rows(result.additions), [['A001', 'USD', '2026-11-25', 1010]], method);
  }
  // 上一日是此前的结转记录（通过发生额计算）：按生成的记录扣回
  const carried = plan([seed('A001', 'USD', '2026-11-24', 1010, CALCULATED, { carryForward: true })], { adjustments });
  assert.deepEqual(rows(carried.additions), [['A001', 'USD', '2026-11-25', 1010]]);
});

test('小数金额不产生浮点尾差', () => {
  const adjustments = [{ merchantId: 'A001', currency: 'USD', effectiveDate: '2026-11-25', adjustmentValue: 0.2 }];
  const result = plan([seed('A001', 'USD', '2026-11-24', 0.1, MANUAL)], { adjustments });
  assert.equal(result.additions[0].endBalance, 0.3);
});

test('重复运行幂等：把结转结果并入记录后再算一遍，没有新的结转', () => {
  const records = [seed('A001', 'USD', '2026-11-24', 100)];
  const first = plan(records, { startDate: '2026-11-25', endDate: '2026-11-26' });
  const second = plan([...records, ...first.additions], { startDate: '2026-11-25', endDate: '2026-11-26' });
  assert.equal(first.additions.length, 2);
  assert.deepEqual(second.additions, []);
});

test('没有余额记录的范围不产生任何结转', () => {
  assert.deepEqual(plan([]), { additions: [], gaps: [], unanchored: [], foreign: [] });
});

// 多个渠道共用一份余额文件：一个账号在文件里只有一条余额链
test('共用余额文件：另一个渠道已写入当天记录时不算缺失、也不重复结转；账号最新记录归其他渠道时本渠道不再结转', () => {
  // 本渠道只看得到 11-24（如渠道改名前的旧记录）；11-25 由同一文件里的另一个渠道写入
  const visible = [seed('A001', 'USD', '2026-11-24', 100)];
  const chain = [...visible, seed('A001', 'USD', '2026-11-25', 100, CALCULATED, { templateName: 'CITI-LU' })];
  const sameDay = planCarryForward({ records: visible, chainRecords: chain, startDate: '2026-11-25', endDate: '2026-11-25', templateName: 'CITI-GB' });
  assert.deepEqual(sameDay.additions, []);
  assert.deepEqual(sameDay.gaps, [], '不因为看不到另一个渠道写的记录而误报断档');
  assert.deepEqual(sameDay.foreign, [{ merchantId: 'A001', currency: 'USD' }]);
  // 次日：不把该账号从另一个渠道名下改记到本渠道
  const nextDay = planCarryForward({ records: visible, chainRecords: chain, startDate: '2026-11-26', endDate: '2026-11-26', templateName: 'CITI-GB' });
  assert.deepEqual([nextDay.additions, nextDay.gaps, nextDay.foreign], [[], [], [{ merchantId: 'A001', currency: 'USD' }]]);
  // 文件里其他账号的记录不会被本渠道结转
  const other = planCarryForward({
    records: visible,
    chainRecords: [...visible, seed('B009', 'USD', '2026-11-24', 5, STATEMENT, { templateName: 'CITI-LU' })],
    startDate: '2026-11-25', endDate: '2026-11-25', templateName: 'CITI-GB'
  });
  assert.deepEqual(rows(other.additions), [['A001', 'USD', '2026-11-25', 100]]);
});

test('共用余额文件：上一日余额取整份文件里的记录，晚于任务日期的他人记录不影响归属', () => {
  const visible = [seed('A001', 'USD', '2026-11-23', 100), seed('A001', 'USD', '2026-11-25', 130)];
  // 11-24 由另一个渠道写入（本渠道看不到），11-27 也是别人的但晚于任务日期
  const chain = [
    ...visible,
    seed('A001', 'USD', '2026-11-24', 120, STATEMENT, { templateName: 'CITI-LU' }),
    seed('A001', 'USD', '2026-11-27', 999, STATEMENT, { templateName: 'CITI-LU' })
  ];
  const result = planCarryForward({ records: visible, chainRecords: chain, startDate: '2026-11-24', endDate: '2026-11-26', templateName: 'CITI-GB' });
  assert.deepEqual(rows(result.additions), [['A001', 'USD', '2026-11-26', 130]]);
  assert.deepEqual([result.gaps, result.foreign], [[], []]);
});

test('余额账单的输出值：生成的记录原样输出；银行原值口径的记录叠加截至当日的余额附加值', () => {
  const adjustments = [{ merchantId: 'A001', currency: 'USD', effectiveDate: '2026-11-20', adjustmentValue: 10 }];
  assert.equal(outputBalanceOf(seed('A001', 'USD', '2026-11-24', 1010, STATEMENT), adjustments), 1010);
  assert.equal(outputBalanceOf(seed('A001', 'USD', '2026-11-24', 1010, CALCULATED, { carryForward: true }), adjustments), 1010);
  assert.equal(outputBalanceOf(seed('A001', 'USD', '2026-11-24', 1000, MANUAL), adjustments), 1010);
  assert.equal(outputBalanceOf(seed('A001', 'USD', '2026-11-24', 1000, BALANCE_STATEMENT), adjustments), 1010);
  // 附加值生效日之前、没有附加值的账号：原样
  assert.equal(outputBalanceOf(seed('A001', 'USD', '2026-11-19', 1000, MANUAL), adjustments), 1000);
  assert.equal(outputBalanceOf(seed('A002', 'USD', '2026-11-24', 1000, MANUAL), adjustments), 1000);
  // 同一账号连续几天没有交易：人工录入当天与之后的结转输出值相同
  const carried = plan([seed('A001', 'USD', '2026-11-24', 1000, MANUAL)], { adjustments });
  assert.equal(outputBalanceOf(carried.additions[0], adjustments), 1010);
});

test('生成前核对任务首日（checkStartDate）：首日已有生成的记录、上一条记录早于前一天时算断档；银行原值口径的记录可作起点', () => {
  const check = (records, options = {}) => planCarryForward({
    records, adjustments: [], startDate: '2026-11-25', endDate: '2026-11-26', templateName: 'CITI-GB', checkStartDate: true, ...options
  });
  for (const method of [STATEMENT, CALCULATED]) {
    const result = check([seed('A001', 'USD', '2026-11-23', 1000), seed('A001', 'USD', '2026-11-25', 1100, method)]);
    assert.deepEqual(result.gaps, [{
      merchantId: 'A001', currency: 'USD', anchorDate: '2026-11-23',
      missingFrom: '2026-11-24', missingTo: '2026-11-24', targetDate: '2026-11-25'
    }]);
    assert.deepEqual(result.additions, []);
  }
  // 结转记录不是人确认过的余额，同样不能遮住断档
  assert.equal(check([
    seed('A001', 'USD', '2026-11-23', 1000), seed('A001', 'USD', '2026-11-25', 1000, CALCULATED, { carryForward: true })
  ]).gaps.length, 1);
  // 人工录入 / 余额账单：断档后的起点，照常往后结转
  for (const method of [MANUAL, BALANCE_STATEMENT]) {
    const result = check([seed('A001', 'USD', '2026-11-23', 1000), seed('A001', 'USD', '2026-11-25', 1100, method)]);
    assert.deepEqual(result.gaps, []);
    assert.deepEqual(rows(result.additions), [['A001', 'USD', '2026-11-26', 1100]]);
  }
  // 前一天有记录、或之前没有任何记录：不算断档
  assert.deepEqual(check([seed('A001', 'USD', '2026-11-24', 1000), seed('A001', 'USD', '2026-11-25', 1100)]).gaps, []);
  assert.deepEqual(check([seed('A001', 'USD', '2026-11-25', 1100)]).gaps, []);
  // 不带 checkStartDate（生成之后的那一遍）：首日的记录是本次生成的，不核对
  assert.deepEqual(plan([seed('A001', 'USD', '2026-11-23', 1000), seed('A001', 'USD', '2026-11-25', 1100)]).gaps, []);
});
