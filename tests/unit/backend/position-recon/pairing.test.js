'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WRITEOFF_HEADERS, HIT } = require('../../../../src/backend/position-recon/definitions');
const { buildRowView, pairRows } = require('../../../../src/backend/position-recon/pairing');
const { normalizeConfig } = require('../../../../src/backend/position-recon/match-rules');

let nextSeq = 0;
// 默认是一行可参与的平盘交易单：卖 USD 100 买 EUR 92。
function row(overrides = {}, extras = {}) {
  const values = {
    业务主键: `K${nextSeq + 1}`, 账单日期: '2026-12-01', 订单类型: '平盘交易单', 处理结果: '未处理', 订单号: `O${nextSeq + 1}`,
    换汇渠道: 'JPM-US', 卖出币种: 'USD', 卖出金额: '100', 买入币种: 'EUR', 买入金额: '92', ...overrides
  };
  nextSeq += 1;
  return buildRowView({ seq: nextSeq, cells: WRITEOFF_HEADERS.map((header) => values[header] ?? null), ...extras });
}
const reverse = (overrides = {}, extras = {}) => row({ 卖出币种: 'EUR', 卖出金额: '92', 买入币种: 'USD', 买入金额: '100', ...overrides }, extras);
const run = (rows, config) => pairRows(rows, { config: normalizeConfig(config) });
test.beforeEach(() => { nextSeq = 0; });

test('通用精准命中：关联原单号指向对方订单号且买卖相反互抵', () => {
  const a = row({ 订单号: 'A1' });
  const b = reverse({ 订单号: 'B1', 关联原单号: 'A1' });
  const { outcomes, stats } = run([a, b]);
  assert.deepEqual(outcomes.get(a.seq), { hit: HIT.PRECISE, rule: 'origin', pairNo: 1, writeoffType: '交易对冲', linkId: 'K1', partnerSeq: b.seq });
  assert.equal(outcomes.get(b.seq).linkId, 'K1');
  assert.deepEqual(stats, { rows: 2, participated: 2, precise: 2, fuzzy: 0, missed: 0, pairs: 1 });
});

test('关联原单号对上但金额不能轧平时不算精准命中，也不模糊命中', () => {
  const a = row({ 订单号: 'A1' });
  const b = reverse({ 关联原单号: 'A1', 买入金额: '100.01' });
  assert.equal(run([a, b]).outcomes.size, 0);
});

test('同方向金额相同不算轧平', () => {
  assert.equal(run([row(), row()]).outcomes.size, 0);
});

test('金额按十进制数值比较，币种忽略大小写与首尾空格', () => {
  const a = row({ 卖出金额: '1,000.50', 卖出币种: ' usd ' });
  const b = reverse({ 买入金额: '1000.5' });
  assert.equal(run([a, b]).outcomes.get(a.seq).hit, HIT.FUZZY);
});

test('只在同一换汇渠道、同一订单类型内配对', () => {
  const a = row();
  assert.equal(run([a, reverse({ 换汇渠道: 'CITI-SG' })]).outcomes.size, 0);
  nextSeq = 0;
  assert.equal(run([row(), reverse({ 订单类型: '渠道账单' })]).outcomes.size, 0);
});

test('处理结果不是未处理的行不参与，也不能作为对方行', () => {
  const a = row();
  const b = reverse({ 处理结果: '已处理' });
  const { outcomes, stats } = run([a, b]);
  assert.equal(outcomes.size, 0);
  assert.deepEqual([stats.participated, stats.missed], [1, 1]);
});

test('其他订单类型、金额或币种缺失的行不配对，计入未命中', () => {
  const { outcomes, stats } = run([row({ 订单类型: '期权交易单' }), reverse({ 订单类型: '期权交易单' }),
    row({ 卖出金额: '' }), reverse({ 买入币种: '' }), row({ 买入金额: 'abc' })]);
  assert.equal(outcomes.size, 0);
  assert.equal(stats.missed, 5);
});

test('渠道账单回填资金关联销账，关联ID 可改取订单号', () => {
  const a = row({ 订单类型: '渠道账单', 订单号: 'C-9' });
  const b = reverse({ 订单类型: '渠道账单' });
  const config = { general: { backfill: { 渠道账单: { writeoffType: '资金关联销账', linkIdField: '订单号' } } } };
  const outcome = run([a, b], config).outcomes.get(b.seq);
  assert.deepEqual([outcome.writeoffType, outcome.linkId], ['资金关联销账', 'C-9']);
});

test('关联ID 取这一对里原表行序靠前的那行，即使发起匹配的是靠后的行', () => {
  const a = row({ 订单号: 'A1' });
  const b = reverse({ 关联原单号: 'A1' });
  const outcome = run([a, b]).outcomes;
  assert.equal(outcome.get(a.seq).linkId, 'K1');
  assert.equal(outcome.get(b.seq).rule, 'origin');
});

test('关联ID 取不到值时不配对', () => {
  const a = row({ 订单号: '' });
  const b = reverse();
  const config = { general: { backfill: { 平盘交易单: { writeoffType: '交易对冲', linkIdField: '订单号' } } } };
  assert.equal(run([a, b], config).outcomes.size, 0);
});

test('精准层全部先于模糊层：靠后的行有关联原单号时，靠前的行不会先被模糊配走', () => {
  const first = reverse({ 订单号: 'X1' });
  const target = reverse({ 订单号: 'X2' });
  const origin = row({ 关联原单号: 'X2' });
  const { outcomes } = run([first, target, origin]);
  assert.equal(outcomes.get(origin.seq).partnerSeq, target.seq);
  assert.equal(outcomes.get(origin.seq).hit, HIT.PRECISE);
  assert.equal(outcomes.has(first.seq), false);
});

test('一行只命中一次；精准多候选取行序最靠前的', () => {
  const a = row({ 关联原单号: 'DUP' });
  const b1 = reverse({ 订单号: 'DUP' });
  const b2 = reverse({ 订单号: 'DUP' });
  const { outcomes, stats } = run([a, b1, b2]);
  assert.equal(outcomes.get(a.seq).partnerSeq, b1.seq);
  assert.equal(outcomes.has(b2.seq), false);
  assert.equal(stats.pairs, 1);
});

test('模糊命中：多候选取账单日期差最小的，再取行序最靠前的', () => {
  const a = row({ 账单日期: '2026-12-10' });
  const far = reverse({ 账单日期: '2026-12-01' });
  const near1 = reverse({ 账单日期: '2026-12-12' });
  const near2 = reverse({ 账单日期: '2026-12-08' });
  const { outcomes } = run([a, far, near1, near2]);
  assert.equal(outcomes.get(a.seq).partnerSeq, near1.seq);
  assert.equal(outcomes.get(a.seq).hit, HIT.FUZZY);
});

test('日期差额边界：超出边界或日期无效的候选不命中；留空不限', () => {
  const config = { general: { fuzzy: { dateTolerance: 2 } } };
  assert.equal(run([row({ 账单日期: '2026-12-01' }), reverse({ 账单日期: '2026-12-04' })], config).outcomes.size, 0);
  nextSeq = 0;
  assert.equal(run([row({ 账单日期: '2026-12-01' }), reverse({ 账单日期: '2026-12-03' })], config).outcomes.size, 2);
  nextSeq = 0;
  assert.equal(run([row({ 账单日期: '2026-12-01' }), reverse({ 账单日期: '' })], config).outcomes.size, 0);
  nextSeq = 0;
  assert.equal(run([row({ 账单日期: '2026-01-01' }), reverse({ 账单日期: '' })]).outcomes.size, 2);
});

test('特征值匹配：本行取出的特征值与对方行字段比较，且须轧平', () => {
  const config = { general: { precise: { featureValueMatchEnabled: true,
    featureValues: [{ id: '1', name: '备注单号', sourceField: '备注', separator: 'space', length: 6, letterPrefixCount: 2, digitsOnly: true }],
    featureValueMatchRule: { targetField: '订单号', operator: '包含', featureValueId: '1' } } } };
  const a = row({}, { remark: 'hedge for FX1234 today' });
  const decoy = reverse({ 订单号: 'ZZ-0000' });
  const b = reverse({ 订单号: 'REF-FX1234-01' });
  const { outcomes } = run([a, decoy, b], config);
  assert.deepEqual([outcomes.get(a.seq).partnerSeq, outcomes.get(a.seq).rule, outcomes.get(a.seq).hit], [b.seq, 'feature', HIT.PRECISE]);
  assert.equal(outcomes.has(decoy.seq), false);
});

test('自定义规则：同组条件全部满足才精准命中，多组任一组满足即可', () => {
  const config = { general: { precise: { customRules: [
    { conditions: [{ field: '主对账单号', operator: '等于', otherField: '主对账单号' }, { field: '销账说明', operator: '包含', otherField: '订单号' }] },
    { conditions: [{ field: '扩展信息', operator: '等于', otherField: '订单号' }] }
  ] } } };
  const a = row({ 主对账单号: 'M1', 销账说明: 'see O-77' });
  const half = reverse({ 主对账单号: 'M1', 订单号: 'O-78' });
  const full = reverse({ 主对账单号: 'M1', 订单号: 'O-77' });
  let outcomes = run([a, half, full], config).outcomes;
  assert.deepEqual([outcomes.get(a.seq).partnerSeq, outcomes.get(a.seq).rule], [full.seq, 'custom']);
  nextSeq = 0;
  const c = row({}, { extension: 'O-9' });
  const d = reverse({ 订单号: 'O-9' });
  outcomes = run([c, d], config).outcomes;
  assert.equal(outcomes.get(c.seq).rule, 'custom');
});

test('自定义规则里币种与币种、金额与金额的「等于」与轧平同一口径：大小写、98 与 98.00 不影响，选中的是规则指向的那一行', () => {
  // K1 与 K2、K3 都能轧平；规则指向 K3（主对账单号相同）。K3 的币种写成小写、金额写成文本 98.00 / 100.00。
  const build = (third) => [row({ 主对账单号: 'M1', 买入金额: '98' }), reverse({ 主对账单号: 'M2', 卖出金额: '98' }),
    reverse({ 主对账单号: 'M1', 账单日期: '2026-12-03', 卖出金额: '98', ...third })];
  const same = { field: '主对账单号', operator: '等于', otherField: '主对账单号' };
  const cases = [
    [{ field: '卖出币种', operator: '等于', otherField: '买入币种' }, { 卖出币种: 'eur', 买入币种: 'usd' }],
    [{ field: '卖出金额', operator: '等于', otherField: '买入金额' }, { 卖出金额: '98.00', 买入金额: '100.00' }],
    [{ field: '核对币种', operator: '等于', otherField: '核对币种' }, { 核对币种: ' usd ' }]];
  for (const [condition, third] of cases) {
    nextSeq = 0;
    const rows = build(third);
    if (condition.field === '核对币种') rows[0].fields[WRITEOFF_HEADERS.indexOf('核对币种')] = 'USD';
    const { outcomes } = run(rows, { general: { precise: { customRules: [{ conditions: [same, condition] }] } } });
    assert.deepEqual([outcomes.get(1).rule, outcomes.get(1).partnerSeq, outcomes.has(2)], ['custom', 3, false], JSON.stringify(condition));
  }
  // 其余字段、「包含」仍按文本比：订单号大小写不同不算相等。
  nextSeq = 0;
  const textRows = [row({ 订单号: 'ab1' }), reverse({ 订单号: 'AB1' })];
  assert.equal(run(textRows, { general: { precise: { customRules: [{ conditions: [{ field: '订单号', operator: '等于', otherField: '订单号' }] }] } } })
    .outcomes.get(1).rule, 'fuzzy');
  // 金额字段与别的字段比、金额的「包含」也按文本比。
  nextSeq = 0;
  const mixed = [row({ 买入金额: '98', 销账说明: '98.00' }), reverse({ 卖出金额: '98', 销账说明: '100.00' })];
  assert.equal(run(mixed, { general: { precise: { customRules: [{ conditions: [{ field: '卖出金额', operator: '等于', otherField: '销账说明' }] }] } } })
    .outcomes.get(1).rule, 'fuzzy');
});

test('自定义规则的比较值为空时不成立', () => {
  const config = { general: { precise: { customRules: [{ conditions: [{ field: '主对账单号', operator: '等于', otherField: '主对账单号' }] }] } } };
  const a = row();
  const b = reverse();
  assert.equal(run([a, b], config).outcomes.get(a.seq).rule, 'fuzzy');
});

test('按渠道配置：有专属配置的渠道用专属配置，其余用通用', () => {
  const config = { general: { fuzzy: { dateTolerance: 0 } },
    channels: { 'CITI-SG': { backfill: { 平盘交易单: { writeoffType: '其他', linkIdField: '订单号' } } } } };
  const a = row({ 账单日期: '2026-12-01' });
  const b = reverse({ 账单日期: '2026-12-05' });
  const c = row({ 换汇渠道: 'CITI-SG', 账单日期: '2026-12-01', 订单号: 'C1' });
  const d = reverse({ 换汇渠道: 'CITI-SG', 账单日期: '2026-12-05' });
  const { outcomes } = run([a, b, c, d], config);
  assert.equal(outcomes.has(a.seq), false);
  assert.deepEqual([outcomes.get(d.seq).writeoffType, outcomes.get(d.seq).linkId, outcomes.get(d.seq).pairNo], ['其他', 'C1', 1]);
});

test('配对序号按每对靠前那行的行序编号', () => {
  const rows = [row({ 卖出金额: '5' }), row(), reverse(), reverse({ 买入金额: '5' })];
  const { outcomes } = run(rows);
  assert.deepEqual(rows.map((item) => outcomes.get(item.seq).pairNo), [1, 2, 2, 1]);
});

test('轧平键不会被字段内容冒充：币种里夹着控制字符拼出相同的串也不算轧平', () => {
  // 两行的币种、金额实际并不互抵；旧的键用 U+0001 把四个字段连起来，这两行会连出同一个串。
  const a = row({ 卖出币种: 'USD\u000110\u0001GBP', 卖出金额: '100', 买入币种: 'EUR', 买入金额: '92' });
  const b = row({ 卖出币种: 'GBP\u0001100\u0001EUR', 卖出金额: '92', 买入币种: 'USD', 买入金额: '10' });
  assert.equal(run([a, b]).outcomes.size, 0);
  // 渠道与订单类型的分组同理。
  const c = row({ 换汇渠道: 'JPM\u0001平盘交易单', 订单类型: 'X' });
  const d = reverse({ 换汇渠道: 'JPM', 订单类型: '平盘交易单\u0001X' });
  assert.equal(run([c, d]).outcomes.size, 0);
});
