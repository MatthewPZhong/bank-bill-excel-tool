'use strict';

// v3.2.29 通道明细预处理：主体匹配、PPHK 兜底、空值回填与不回填的原因。
const test = require('node:test');
const assert = require('node:assert/strict');
const { SOURCE_TYPES, getSourceDefinition } = require('../../../../src/backend/vcc-financial-op/definitions');
const { createChannelPreprocessor } = require('../../../../src/backend/vcc-financial-op/channel-dispute-match');
const { channelRow } = require('../../../helpers/vcc-dispute-import');

const definition = getSourceDefinition(SOURCE_TYPES.CHANNEL);
const DISPUTE = Object.freeze({
  id: 7, mainReconId: 'R-1', subject: 'PPUK', billDate: '2026-06-12',
  settlementCurrency: 'USD', settlementAmount: '12', receivedAmount: '10'
});

function preprocessor({ dispute = DISPUTE, claim = null, targetMonth = '2026-06' } = {}) {
  return createChannelPreprocessor({
    targetMonth,
    findDispute: (key) => (dispute && key === dispute.mainReconId ? dispute : null),
    findMatchedOrder: () => claim
  });
}

function run(overrides, { matchCellType, ...options } = {}) {
  const values = definition.headers.map((header) => channelRow(overrides)[header] ?? '');
  const result = preprocessor(options).process(values, matchCellType);
  return {
    ...result,
    at: (field) => result.values[definition.indexes[field]],
    filled: Object.fromEntries(result.backfills.map((item) => [item.field, item.corrected])),
    sources: result.backfills.map((item) => item.source),
    sourceValues: values
  };
}

test('匹配上取拒付主体，主对账id 首尾空白不影响；没匹配上或为空填 PPHK', () => {
  assert.equal(run({}).subject, 'PPUK');
  assert.equal(run({ 主对账id: '  R-1 ' }).subject, 'PPUK');
  for (const key of ['R-2', 'r-1', '', '   ']) {
    const row = run({ 主对账id: key });
    assert.equal(row.subject, 'PPHK', JSON.stringify(key));
    assert.equal(row.dispute, null);
  }
});

test('没有空值时原样返回，不产生回填', () => {
  const row = run({});
  assert.equal(row.values, row.sourceValues);
  assert.deepEqual([row.backfills.length, row.problem], [0, null]);
});

test('匹配上的空值取拒付明细同名列', () => {
  const row = run({ billdate: ' ', 结算币种: '', 结算金额: '', 实际到账金额: '' });
  assert.deepEqual(row.filled, { billdate: '2026-06-12', 结算币种: 'USD', 实际到账金额: '10', 结算金额: '12' });
  assert.deepEqual(row.sources, ['拒付明细·BillDate', '拒付明细·结算币种', '拒付明细·实际到账金额', '拒付明细·结算金额']);
  assert.equal(row.backfills[0].original, ' ', '记录保留原始空白');
  assert.equal(row.sourceValues[definition.indexes['实际到账金额']], '', '不改动传入的原始行');
});

test('没匹配上的空值用本行其他列补，结算金额不补', () => {
  const row = run({ 主对账id: 'X', billdate: '', 结算币种: '', 结算金额: '', 实际到账金额: '' });
  assert.deepEqual(row.filled, { billdate: '2026-06-10', 结算币种: 'GBP', 实际到账金额: '8' });
  assert.deepEqual(row.sources, ['本行·账单日期', '本行·清算币种', '本行·清算金额']);
  assert.equal(row.at('结算金额'), '');
  assert.equal(run({ 主对账id: 'X', 账单日期: '46183', billdate: '' }).at('billdate'), '2026-06-10', 'Excel 日期序号按日期写入');
});

test('只补参与本行计算的列：CITI 不补，billdate 晚于月末不补结算列', () => {
  const citi = run({ 通道名称: 'CITI', billdate: '', 结算币种: '', 实际到账金额: '' });
  assert.deepEqual([citi.subject, citi.backfills.length, citi.problem], ['PPUK', 0, null]);
  const late = run({ billdate: '2026-07-01', 结算币种: '', 实际到账金额: '' });
  assert.equal(late.backfills.length, 0);
  // billdate 先补，再按补后的日期判断取哪一组。
  const lateByDispute = run({ billdate: '', 结算币种: '', 实际到账金额: '' },
    { dispute: { ...DISPUTE, billDate: '2026-07-02' } });
  assert.deepEqual(lateByDispute.filled, { billdate: '2026-07-02' });
  assert.equal(run({ billdate: '2026-06-30', 实际到账金额: '' }).at('实际到账金额'), '10', '月末当天仍用结算列');
});

test('币种和金额只缺一个时，已有的那个须与来源一致', () => {
  assert.deepEqual(run({ 实际到账金额: '' }).filled, { 实际到账金额: '10' });
  assert.deepEqual(run({ 结算币种: '', 实际到账金额: '10.00' }).filled, { 结算币种: 'USD' });
  const currency = run({ 结算币种: 'EUR', 实际到账金额: '' });
  assert.match(currency.problem.message, /结算币种“EUR”与拒付明细币种“USD”不一致/);
  assert.equal(currency.values, currency.sourceValues, '判为异常时不保留半截回填');
  const amount = run({ billdate: '', 结算币种: '', 实际到账金额: '9' });
  assert.match(amount.problem.message, /实际到账金额“9”与拒付明细金额“10”不一致/);
  assert.equal(amount.backfills.length, 0);
  assert.match(run({ 主对账id: 'X', 结算币种: 'USD', 实际到账金额: '' }).problem.message, /与本行清算币种“GBP”不一致/);
  assert.equal(run({ 结算币种: 'CNH', 实际到账金额: '' }, { dispute: { ...DISPUTE, settlementCurrency: 'CNY' } })
    .at('实际到账金额'), '10', 'CNH 与 CNY 视为同一币种');
});

test('来源为空、不合规或拒付金额为负时不补', () => {
  assert.match(run({ 主对账id: 'X', 清算币种: '', 实际到账金额: '', 结算币种: '' }).problem.message, /本行清算币种或金额为空或不合规/);
  assert.match(run({ 主对账id: 'X', 清算金额: 'abc', 实际到账金额: '', 结算币种: '' }).problem.message, /为空或不合规/);
  assert.match(run({ 实际到账金额: '' }, { dispute: { ...DISPUTE, receivedAmount: '-10' } }).problem.message, /负数/);
  assert.match(run({ 主对账id: 'X', billdate: '', 账单日期: '2026-06' }).problem.message, /账单日期无法解析为具体日期/);
});

test('有值但格式不对不自动改，由行映射过滤', () => {
  for (const overrides of [{ billdate: '日期' }, { 结算币种: 'usd' }, { 实际到账金额: 'abc' }]) {
    const row = run(overrides);
    assert.deepEqual([row.backfills.length, row.problem], [0, null], JSON.stringify(overrides));
  }
});

test('一条拒付只对应一条通道行：其他渠道订单号再匹配到时过滤，不论金额是否为空；同一行重导不受限', () => {
  for (const overrides of [{}, { 实际到账金额: '' }, { 通道名称: 'CITI' }, { billdate: '2026-07-01' }]) {
    const { problem, backfills } = run(overrides, { claim: 'CH-9' });
    assert.deepEqual([problem?.field, backfills.length], ['主对账id', 0], JSON.stringify(overrides));
    assert.match(problem.message, /拒付明细“R-1”已匹配已导入的渠道订单号“CH-9”/);
    assert.equal(run(overrides, { claim: 'CH-1' }).problem, null, '同一渠道订单号重导');
  }
  assert.equal(run({ 主对账id: 'X' }, { claim: 'CH-9' }).problem, null, '没匹配上的行不受影响');

  const shared = preprocessor();
  const rowOf = (orderNo) => definition.headers.map((header) => channelRow({ 渠道订单号: orderNo, 实际到账金额: '' })[header] ?? '');
  assert.equal(shared.process(rowOf('CH-1')).problem, null);
  const second = shared.process(rowOf('CH-2'));
  assert.equal(second.problem, null, 'CH-1 未确认（因其他字段被过滤）时不占用');
  shared.confirm(second, 'CH-2');
  assert.match(shared.process(rowOf('CH-3')).problem.message, /已匹配同批渠道订单号“CH-2”/);
});

test('主对账id 不是文本单元格时，只有能无损还原的整数参与匹配', () => {
  const dispute = { ...DISPUTE, mainReconId: '20260612001' };
  for (const type of ['s', 'inlineStr', 'str', undefined]) {
    assert.equal(run({ 主对账id: 'X' }, { matchCellType: type }).problem, null, String(type));
  }
  const at = (value, matchCellType) => run({ 主对账id: value }, { dispute, matchCellType });
  assert.deepEqual([at('20260612001', 'n').subject, at('20260612001', 'n').problem], ['PPUK', null]);
  assert.equal(at('', 'n').problem, null, '空单元格按没有匹配处理');
  for (const [value, type] of [['1234567890123456', 'n'], ['1.2345678901234E+18', 'n'], ['12.5', 'n'], ['#N/A', 'e']]) {
    const { problem } = at(value, type);
    assert.equal(problem?.field, '主对账id', value);
    assert.match(problem.message, type === 'e' ? /是错误值“#N\/A”/ : /从源系统重新导出.*不要在 Excel 里直接改成文本/);
  }
});

test('结算金额仅在币种与到账金额都和拒付一致时补', () => {
  assert.deepEqual(run({ 结算金额: '' }).filled, { 结算金额: '12' });
  assert.equal(run({ 结算金额: '', 实际到账金额: '9' }).backfills.length, 0);
  assert.equal(run({ 结算金额: '', 结算币种: 'EUR' }).backfills.length, 0);
});
