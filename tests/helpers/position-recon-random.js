'use strict';

// 平盘订单销账处理·随机造数据与配置（只给测试用）：渠道、单号、金额均为虚构。
const { WRITEOFF_HEADERS } = require('../../src/backend/position-recon/definitions');

// 可复现的伪随机数。
function randomOf(seed) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}
const pick = (random, list) => list[Math.floor(random() * list.length)];

// 取值范围故意很窄：同一渠道里币种金额相同、相反的行很多，各层都有不止一个候选。
function randomCells(random, index) {
  const [sell, buy] = pick(random, [['USD', 'EUR'], ['EUR', 'USD'], ['USD', 'USD'], ['usd', 'EUR'], ['EUR', ' usd ']]);
  const amounts = pick(random, [['100', '92'], ['92', '100'], ['100.00', '92.0'], ['100', '100'], ['', '92'], ['abc', '92']]);
  const flip = sell.trim().toUpperCase() === 'EUR';
  const values = {
    业务主键: `K${index}`,
    账单日期: pick(random, ['2026-12-01', '2026-12-01', '2026-12-02', '2026-12-05', '20261203 09:30:00', '', 'n/a']),
    订单类型: pick(random, ['平盘交易单', '平盘交易单', '渠道账单', '手工单', '']),
    处理结果: random() < 0.9 ? '未处理' : '已处理',
    订单号: random() < 0.15 ? '' : `O${Math.floor(random() * 30)}`,
    关联原单号: random() < 0.5 ? `O${Math.floor(random() * 30)}` : '',
    主对账单号: pick(random, ['M1', 'M2', 'M3', '']),
    销账说明: pick(random, ['REF AB1234', 'REF AB5678', 'ab1234', 'AB1234', '']),
    换汇渠道: pick(random, ['JPM-US', 'JPM-US', 'CITI-SG', 'BOA-US']),
    卖出币种: sell, 卖出金额: flip ? amounts[1] : amounts[0], 买入币种: buy, 买入金额: flip ? amounts[0] : amounts[1],
    核对币种: pick(random, ['USD', 'usd', 'EUR', ''])
  };
  return WRITEOFF_HEADERS.map((header) => values[header] ?? null);
}
function randomProfile(random) {
  const feature = random() < 0.4;
  const custom = [];
  const conditionPool = [
    { field: '主对账单号', operator: '等于', otherField: '主对账单号' },
    { field: '销账说明', operator: '包含', otherField: '销账说明' },
    { field: '卖出币种', operator: '等于', otherField: '买入币种' },
    { field: '卖出金额', operator: '等于', otherField: '买入金额' },
    { field: '备注', operator: '等于', otherField: '备注' },
    { field: '订单号', operator: '等于', otherField: '关联原单号' }];
  for (let group = Math.floor(random() * 3); group > 0; group -= 1) {
    custom.push({ conditions: Array.from({ length: 1 + Math.floor(random() * 2) }, () => pick(random, conditionPool)) });
  }
  return {
    backfill: { 平盘交易单: { writeoffType: '交易对冲', linkIdField: pick(random, ['业务主键', '订单号']) },
      渠道账单: { writeoffType: '资金关联销账', linkIdField: pick(random, ['业务主键', '订单号']) } },
    precise: {
      featureValueMatchEnabled: feature,
      featureValues: feature ? [{ id: 'f1', name: '说明', sourceField: '销账说明', separator: 'space', length: 6, letterPrefixCount: 2 }] : [],
      featureValueMatchRule: feature ? { featureValueId: 'f1', operator: pick(random, ['等于', '包含']), targetField: pick(random, ['销账说明', '主对账单号']) } : null,
      customRules: custom
    },
    fuzzy: { dateTolerance: pick(random, [null, null, 0, 1, 3]) }
  };
}

module.exports = { randomOf, pick, randomCells, randomProfile };
