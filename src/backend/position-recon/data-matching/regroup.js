'use strict';

// 平盘对账数据匹配·人工归在一起的一组重新核对（纯函数，🔴 资金口径，spec §4.12）：同一换汇渠道、同一个主对账ID 的平盘单与流水，按边、按币种比合计。
//   order = { seq, no, sell: { cur, amt }, buy: { cur, amt } }，flow = { id, side, cur, fee }；amt 为 null、fee 为空文本是金额不能用
// regroup({ sides, orders, flows }) → { [边]: { orders, flows, state, note } }，state：
//   matched  两种数据都有，每一种币种的合计都相等      diff  都有而合计不等或比不了，note 写差多少      open  这一边没有流水      alone  没有平盘单
const { SIDE_LABELS } = require('./definitions');
const { sumAmounts } = require('../fund-nature/values');
const { subtractCanonicalDecimals } = require('../../../main-process/financial-decimal');

// 每一种币种各自的合计：币种 → 金额。有币种或金额认不出的，整边合不起来，为 null。
function totalsOf(list) {
  if (list.some(({ cur, amt }) => cur === '' || amt === null)) return null;
  return new Map([...Map.groupBy(list, ({ cur }) => cur)].map(([cur, items]) => [cur, items.length === 1 ? items[0].amt : sumAmounts(items.map(({ amt }) => amt))]));
}
// 两边哪里不等；每一种币种都相等的为空文本。只有一头有的币种，写明另一头没有。
function compareSide(side, orders, flows) {
  const left = totalsOf(orders.map((order) => order[side]));
  const right = totalsOf(flows.map(({ cur, fee }) => ({ cur, amt: fee === '' ? null : fee })));
  if (!left || !right) return `${SIDE_LABELS[side]}：${left ? '银行流水有币种、金额或手续费' : '平盘单有币种或金额'}认不出的，合计比不了`;
  const parts = [...new Set([...left.keys(), ...right.keys()])].sort().filter((cur) => left.get(cur) !== right.get(cur)).map((cur) => {
    if (!right.has(cur)) return `平盘单合计 ${cur} ${left.get(cur)}，没有这个币种的银行流水`;
    if (!left.has(cur)) return `银行流水含手续费合计 ${cur} ${right.get(cur)}，没有这个币种的平盘单`;
    return `平盘单合计 ${cur} ${left.get(cur)}，银行流水含手续费合计 ${right.get(cur)}，差 ${subtractCanonicalDecimals(left.get(cur), right.get(cur))}`;
  });
  return parts.length ? `${SIDE_LABELS[side]}：${parts.join('；')}` : '';
}

function regroup({ sides, orders, flows }) {
  return Object.fromEntries(sides.map((side) => {
    const own = flows.filter((flow) => flow.side === side);
    if (!orders.length || !own.length) return [side, { orders, flows: own, state: orders.length ? 'open' : 'alone', note: '' }];
    const note = compareSide(side, orders, own);
    return [side, { orders, flows: own, state: note === '' ? 'matched' : 'diff', note }];
  }));
}

// 几张单、几行流水归在一起时的明细行：每张单、每行流水至少出现一次，不写成两两组合。
function pairUp(orders, flows) {
  return Array.from({ length: Math.max(orders.length, flows.length) }, (_item, index) => [orders[Math.min(index, orders.length - 1)], flows[Math.min(index, flows.length - 1)]]);
}

const differenceNote = (finalId, note) => `主对账ID ${finalId} 人工归在一起，合计仍不等。${note}`;

module.exports = { regroup, pairUp, differenceNote };
