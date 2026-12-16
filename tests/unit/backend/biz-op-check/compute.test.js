'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cases } = require('../../../fixtures/biz-op-check-acceptance-cases.json');
const { cases: netFlowCases } = require('../../../fixtures/biz-op-check-net-flow-expected.json');
const { computeKey, mergeKeys, compareUtf8, intervalDates, reasonCodes } = require('../../../../src/backend/biz-op-check/compute');
const { canonicalizeDecimal } = require('../../../../src/backend/biz-op-check/decimal');

// 样例（v3.2.7 批准，净额版期望值）转成数据文件里的行：OP 行存规范十进制余额与描述，流水按日汇总入、出。
function calculate(fixture) {
  const opRow = (row) => ({ bu_display: 'BU-A', end_balance: canonicalizeDecimal(row.balance),
    entity: String(row.entity ?? '').trim() || null, customer_no: String(row.customer ?? '').trim() || null,
    account_type: String(row.accountType ?? '').trim() || null });
  const flows = fixture.flowRows.filter((row) => row.date > fixture.startDate && row.date <= fixture.endDate)
    .map((row) => ({ bu_display: 'BU-A', incoming: row.direction === '入' ? canonicalizeDecimal(row.amount) : '0',
      outgoing: row.direction === '出' ? canonicalizeDecimal(row.amount) : '0' }));
  const [, account, currency] = fixture.businessKey;
  return computeKey({ account, currency, start: fixture.startOpRows.map(opRow), end: fixture.endOpRows.map(opRow), flows },
    { startDate: fixture.startDate, endDate: fixture.endDate });
}
// D5：第 19 列只列原因，去掉旧版的「；详见核对说明:行号」。
const expectedValues = (caseId) => netFlowCases.find((item) => item.caseId === caseId).expected19Values
  .map((value, index) => (index === 18 && value !== null ? value.replace(/；详见核对说明:.*$/, '') : value));

for (const fixture of cases) {
  test(`${fixture.caseId} ${fixture.title}：19 列、原因与是否差异同批准样例`, () => {
    const result = calculate(fixture);
    assert.deepEqual(result.values, expectedValues(fixture.caseId));
    assert.deepEqual(reasonCodes(result.reasonBits), fixture.expectedReasonCodes);
    assert.equal(result.reasonBits !== 0, fixture.expectedInDifference);
  });
}

const exactAmountCases = [
  ['负数出账冲正增加余额', '1000', '1020', [['出', '-20']], ['0', '-20', '20', '1000', '0']],
  ['同方向正负冲正和入出混合保留原符号', '1000', '1075', [['入', '200'], ['入', '-35'], ['出', '100'], ['出', '-10']], ['165', '90', '75', '1000', '0']],
  ['正负流水抵消与负零规范化', '-0.00', '0', [['入', '0.1'], ['入', '-0.10'], ['出', '-0.00'], ['出', '0']], ['0', '0', '0', '0', '0']],
  ['超过安全整数范围的金额保持精确', '9007199254740993123456', '9007199254740993123457',
    [['入', '9007199254740993'], ['出', '9007199254740992']], ['9007199254740993', '9007199254740992', '1', '9007199254740993123456', '0']],
  ['十八位小数不经过浮点数', '0.123456789012345678', '0.123456789012345679',
    [['入', '0.100000000000000001'], ['出', '0.1']], ['0.100000000000000001', '0.1', '0.000000000000000001', '0.123456789012345678', '0']],
  ['大整数与十八位小数混合且保留微小差额', '9007199254740993.123456789012345678', '9007199254740993.42345678901234568',
    [['入', '0.5'], ['出', '0.199999999999999999']],
    ['0.5', '0.199999999999999999', '0.300000000000000001', '9007199254740993.123456789012345679', '-0.000000000000000001']]
];
for (const [title, startBalance, endBalance, rows, expected] of exactAmountCases) {
  test(`精确金额：${title}`, () => {
    const base = cases[0];
    const result = calculate({ ...base, startOpRows: [{ ...base.startOpRows[0], balance: startBalance }],
      endOpRows: [{ ...base.endOpRows[0], balance: endBalance }],
      flowRows: rows.map(([direction, amount]) => ({ date: base.endDate, direction, amount })) });
    // 期望值是独立写定的金额，不由被测的加减函数推出。
    assert.deepEqual(result.values.slice(10, 15), expected);
    assert.equal(result.values[17], '金额相等');
    assert.equal(result.reasonBits, 0);
  });
}

test('描述按完整的不同值集合比较；余额按数值比较', () => {
  const base = cases[0];
  const swapped = calculate({ ...base, startOpRows: [base.startOpRows[0], { ...base.startOpRows[0], entity: '主体B' }],
    endOpRows: [{ ...base.endOpRows[0], entity: '主体B' }, base.endOpRows[0]] });
  assert.equal(swapped.values[1], null);
  assert.equal(reasonCodes(swapped.reasonBits).includes('DESCRIPTION_CHANGED'), false);
  const added = calculate({ ...base, startOpRows: [base.startOpRows[0]],
    endOpRows: [base.endOpRows[0], { ...base.endOpRows[0], entity: '主体C' }] });
  assert.equal(reasonCodes(added.reasonBits).includes('DESCRIPTION_CHANGED'), true);
  const sameValue = calculate({ ...base, startOpRows: [{ ...base.startOpRows[0], balance: '1000.00' }, base.startOpRows[0]] });
  assert.equal(reasonCodes(sameValue.reasonBits).includes('START_BALANCE_CONFLICT'), false);
  const different = calculate({ ...base, startOpRows: [{ ...base.startOpRows[0], balance: '1000.01' }, base.startOpRows[0]] });
  assert.equal(reasonCodes(different.reasonBits).includes('START_BALANCE_CONFLICT'), true);
});

test('键序同 SQLite BINARY（UTF-8 字节序）；归并按键成组并拒绝乱序来源', () => {
  assert.ok(compareUtf8('', '😀') < 0);
  assert.ok(compareUtf8('Z', 'a') < 0);
  assert.ok(compareUtf8('ab', 'abc') < 0);
  const op = (account, currency, balance) => ({ account, currency, bu_display: 'B', end_balance: balance });
  const groups = [...mergeKeys([
    { role: 'start', rows: [op('001', 'USD', '1'), op('001', 'USD', '1'), op('002', 'EUR', '2')] },
    { role: 'end', rows: [op('001', 'EUR', '3'), op('002', 'EUR', '2')] },
    { role: 'flows', rows: [{ account: '001', currency: 'USD', bu_display: 'B', incoming: '0', outgoing: '0' }] }
  ])];
  assert.deepEqual(groups.map((group) => [group.account, group.currency, group.start.length, group.end.length, group.flows.length]),
    [['001', 'EUR', 0, 1, 0], ['001', 'USD', 2, 0, 1], ['002', 'EUR', 1, 1, 0]]);
  assert.throws(() => [...mergeKeys([{ role: 'start', rows: [op('002', 'USD', '1'), op('001', 'USD', '1')] }])],
    { code: 'BIZOP_SOURCE_ORDER_INVALID' });
});

test('区间 (S,E] 逐日跨年、跨闰日；同日或非法日期拒绝', () => {
  assert.deepEqual(intervalDates('2026-12-30', '2027-01-01'), ['2026-12-31', '2027-01-01']);
  assert.deepEqual(intervalDates('2028-02-28', '2028-03-01'), ['2028-02-29', '2028-03-01']);
  for (const [start, end] of [['2026-02-30', '2026-03-02'], ['2026-01-01', '2026-01-01'], ['2026-2-01', '2026-03-01'], ['2026-03-02', '2026-03-01']]) {
    assert.throws(() => intervalDates(start, end), { code: 'BIZOP_INTERVAL_INVALID' });
  }
});
