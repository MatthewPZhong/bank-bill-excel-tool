'use strict';

// 已合并的子账单合成一笔（🔴 资金口径，资金性质 spec I43；「平盘资金性质校验」与「平盘对账数据匹配」共用）。
// 几笔资金可能合并成一笔处理，银行对账单上只有各笔子账单（「合并状态」含「已合并」），没有总额行：
// ReconciliationId、渠道、方向、币种都相同的子账单合起来才是那一笔。
const { DIRECTION } = require('./fund-nature/fund-types');
const { sumAmounts } = require('./fund-nature/values');

// 一行子账单属于哪一组。不是已合并的，或没有 ReconciliationId、方向判不出、金额认不出的，不合，为 null。
// 付款只在本次的银行对账单里找（资金性质 spec §4.4），补导的买入方对账单里的付款不与它合（src：是哪一份）；收款两份一起找，合在一起。
const billKey = ({ merged, reconId, direction, currency, channelKey, amount, src }) => (merged && reconId && [DIRECTION.CREDIT, DIRECTION.DEBIT].includes(direction) && amount !== null
  ? JSON.stringify([reconId, direction, currency, channelKey, direction === DIRECTION.DEBIT ? src : 0]) : null);

// 分组：只给出两行以上的组，各组、组内各行都按原来的先后。
function groupBills(rows, keyOf = billKey) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    if (groups.has(key)) groups.get(key).push(row); else groups.set(key, [row]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

// 一组的合计。加手续费之后的金额写法同单行（values.js bankColumns）：有一行的手续费不能用，整组就不能用（空文本）；
// 都没有手续费的为 null；否则有手续费的用加后的、没有的用发生额。
function sumBills(rows) {
  const amount = sumAmounts(rows.map((row) => row.amount));
  if (rows.some((row) => row.amountWithFee === '')) return { amount, amountWithFee: '' };
  return { amount, amountWithFee: rows.every((row) => row.amountWithFee === null) ? null : sumAmounts(rows.map((row) => row.amountWithFee ?? row.amount)) };
}

module.exports = { groupBills, sumBills };
