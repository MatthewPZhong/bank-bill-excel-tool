'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { bundle, numberTickets, comparePieces } = require('../../../../src/backend/position-recon/data-matching/bundles');
const { sumIdentity } = require('../../../../src/backend/position-recon/data-matching/identities');
const { referenceBundle, canonicalBundle } = require('../../../helpers/position-match-reference');
const { randomBundleInput, createCoverage } = require('../../../helpers/position-match-random');

const USD = (amt) => ({ cur: 'USD', amt });
const HKD = (amt) => ({ cur: 'HKD', amt });
// 网关单写成「种类:单号」，后面是卖出、买入两边的币种金额。
const gateway = (key, sell, buy) => { const [kind, no] = key.split(':'); return { key, kind, no, transfer: kind === 'transfer', sell, buy }; };
// 一行付款流水（卖出 USD），to 是它对着的几张网关单。没有写的：没有手续费、第 100 天、单号各不相同、不是合并账单。
const pay = (id, amt, to = [], more = {}) => ({ id, bizId: id, side: 'sell', cur: 'USD', raw: 'USD', amt, fee: amt, reconId: `R-${id}`, channelKey: 'SCB', merged: false, bad: '', orders: to.map(({ key }) => key), bill: 100, value: 100, ...more });
const collect = (id, amt, to, more) => pay(id, amt, to, { side: 'buy', cur: 'HKD', raw: 'HKD', ...more }); // 收款流水（买入 HKD）

// 出账单两张另一边相同（780）、一张不同（790），另有一张 200 的、一张 50 的；调拨单 100 与 200 的。
const [O1, O2, O3] = [gateway('outbound:O1', USD('100'), HKD('780')), gateway('outbound:O2', USD('100'), HKD('780')), gateway('outbound:O3', USD('100'), HKD('790'))];
const [O4, O5] = [gateway('outbound:O4', USD('200'), HKD('1560')), gateway('outbound:O5', USD('50'), HKD('390'))];
const [T1, T2] = [gateway('transfer:T1', USD('100'), HKD('780')), gateway('transfer:T2', USD('200'), HKD('1560'))];

const text = (money) => (money ? `${money.cur} ${money.amt}` : '?');
const pieceText = ({ rows }) => rows.map(({ id }) => id).sort().join('+');
const unitText = (unit) => `${text(unit)} [${unit.alts.map(pieceText).join(' | ')}]`;
const keyText = ({ sell, buy, counts }) => `${text(sell)} / ${text(buy)} ${counts.join('+')}`;
const nosOf = (orders) => orders.map(({ no }) => no).join('、');
// 归成的几笔写成「网关单 含费合计 [用到的行]」：合成一笔的几行用 + 连，几个里只认一个的用 | 隔开；没有归成的写成 { 行: 原因 }。
// 行与网关单倒过来给，结果须相同。
function settle(rows, orders) {
  const result = bundle({ rows, orders });
  assert.deepEqual(canonicalBundle(bundle({ rows: [...rows].reverse(), orders: [...orders].reverse() })), canonicalBundle(result), '与行、网关单的先后无关');
  const { tickets, blocks, blocked } = result;
  const made = [...tickets.map((ticket) => `${ticket.identity || (ticket.choices.length ? `分不出 ${nosOf(ticket.orders)}` : '没有网关单')} ${[ticket.units.sell, ticket.units.buy].filter(Boolean).map(unitText).join('，')}`),
    ...blocks.flatMap((block) => block.shared.map(({ unit, members }) => `共用 ${nosOf(members.map((at) => block.tickets[at].orders[0]))} ${unitText(unit)}`))].sort();
  return [made, Object.fromEntries(blocked.flatMap(({ rows: list, reason }) => list.map(({ id }) => [id, reason])))];
}
// 只有一张票时：要找的四个值，与另看的币种。
function wanted(rows, orders) {
  const { tickets, blocks, blocked } = bundle({ rows, orders });
  assert.deepEqual([tickets.length, blocks.length, blocked.length], [1, 0, 0]);
  const [{ keys, choices, otherCur }] = tickets;
  return { keys: keys.map(keyText), choices: choices.map(keyText), otherCur };
}

test('已合并的子账单：单号、渠道、币种都相同的合成一行，发生额与含费金额各自相加，对着的网关单也合在一起', () => {
  const bill = { merged: true, reconId: 'R1' };
  const [a, b] = [pay('a', '60', [O1], { ...bill, fee: '61' }), pay('b', '30', [O1], bill)];
  // 合成一行就是一张单对一行，不比金额；没有合成的两行加起来不等于 100，对不上。
  assert.deepEqual(settle([a, b], [O1]), [['outbound:O1 USD 91 [a+b]'], {}]);
  for (const other of [{ merged: false }, { reconId: '' }, { reconId: 'R2' }, { channelKey: 'UBS' }, { cur: 'EUR' }]) {
    assert.deepEqual(settle([a, { ...b, ...other }], [O1]), [[], { a: 'gateway-mismatch', b: 'gateway-mismatch' }], JSON.stringify(other));
  }
  assert.deepEqual(settle([{ ...a, reconId: '' }, { ...b, reconId: '' }], [O1]), [[], { a: 'gateway-mismatch', b: 'gateway-mismatch' }], '都没有单号的不合');
  assert.deepEqual(settle([pay('a', '100', [T1], bill), collect('b', '780', [T1], bill)], [T1]), [['transfer:T1 USD 100 [a]，HKD 780 [b]'], {}], '方向不同的不合');
  assert.deepEqual(settle([pay('a', '120', [O1], bill), pay('b', '180', [O4], bill)], [O1, O4]), [['共用 O1、O4 USD 300 [a+b]'], {}], '一行对着 O1、一行对着 O4，合起来两张都对着');
  assert.deepEqual(settle([pay('a', '0.1', [], bill), pay('b', '0.2', [], bill)], []), [['没有网关单 USD 0.3 [a+b]'], {}]);
  // 有一行的手续费不能用，整笔的含费金额就没有：其余几行是同一笔凑不齐，不是与网关单对不上。
  assert.deepEqual(settle([a, { ...b, fee: '', bad: 'fee-invalid' }], [O1]), [[], { a: 'merged-incomplete', b: 'fee-invalid' }]);
});

test('一张单对一行流水：直接归，金额、币种不同也归', () => {
  assert.deepEqual(settle([pay('a', '90', [O1])], [O1]), [['outbound:O1 USD 90 [a]'], {}]);
  assert.deepEqual(settle([pay('a', '90', [O1], { cur: 'EUR' })], [O1]), [['outbound:O1 EUR 90 [a]'], {}]);
  const unknown = gateway('outbound:O9', null, HKD('780'));
  assert.deepEqual(settle([pay('a', '90', [unknown])], [unknown]), [['outbound:O9 USD 90 [a]'], {}]);
});

test('一张单对几行流水：合计相等的合成一笔；单行就相等的只认一行、其余重复；都不等的对不上', () => {
  assert.deepEqual(settle([pay('a', '60', [O1]), pay('b', '40', [O1])], [O1]), [['outbound:O1 USD 100 [a+b]'], {}]);
  // 可选的按先后排：b 早一天到账。
  assert.deepEqual(settle([pay('a', '100', [O1]), pay('b', '100', [O1], { bill: 99 }), pay('c', '30', [O1])], [O1]), [['outbound:O1 USD 100 [b | a]'], { c: 'repeat' }]);
  assert.deepEqual(settle([pay('a', '100', [O1], { bill: null }), pay('b', '100', [O1])], [O1]), [['outbound:O1 USD 100 [b | a]'], {}], '日期认不出的排最后');
  assert.deepEqual(settle([pay('a', '100', [O1]), pay('b', '5', [O1], { fee: '0' })], [O1]), [['outbound:O1 USD 100 [a+b]'], {}], '合计相等的先算，哪怕其中一行就相等');
  assert.deepEqual(settle([pay('a', '60', [O1]), pay('b', '30', [O1])], [O1]), [[], { a: 'gateway-mismatch', b: 'gateway-mismatch' }]);
  assert.deepEqual(settle([pay('a', '60', [O1]), pay('b', '40', [O1], { cur: 'EUR' })], [O1]), [[], { a: 'gateway-mismatch', b: 'gateway-mismatch' }], '币种不同的不能相加');
  for (const sell of [null, USD(null), { cur: 'EUR', amt: '100' }]) {
    const other = gateway('outbound:O9', sell, HKD('780'));
    assert.deepEqual(settle([pay('a', '60', [other]), pay('b', '40', [other])], [other]), [[], { a: 'gateway-mismatch', b: 'gateway-mismatch' }], `网关单这一边是 ${text(sell)}`);
  }
});

test('先看整组的含费合计、发生额合计；都不等的先用含费金额归，对不上的那几堆再用发生额归；归成以后的金额一律是含费的', () => {
  const [a, b] = [pay('a', '60', [], { fee: '61' }), pay('b', '40')];
  for (const amt of ['101', '100']) {
    const order = gateway('outbound:O9', USD(amt), HKD('780'));
    assert.deepEqual(settle([a, b].map((row) => ({ ...row, orders: [order.key] })), [order]), [['outbound:O9 USD 101 [a+b]'], {}], `网关单 ${amt}`);
  }
  // 含费时已经认出 a，就不再看发生额（发生额等于 100 的是 b）。
  assert.deepEqual(settle([pay('a', '99', [O1], { fee: '100' }), pay('b', '100', [O1], { fee: '101' })], [O1]), [['outbound:O1 USD 100 [a]'], { b: 'repeat' }]);
  // 含费时已经判为分不出是哪张的，不再用发生额另找（发生额 90 只等于 T4）。
  const [T3, T4] = [gateway('transfer:T3', USD('100'), HKD('790')), gateway('transfer:T4', USD('90'), HKD('700'))];
  assert.deepEqual(settle([pay('a', '90', [T1, T3, T4], { fee: '100' })], [T1, T3, T4]), [[], { a: 'gateway-ambiguous' }]);
  // 有一行没有含费金额，不影响别的行：等于 101 的那张按含费认 a，等于 100 的按发生额认 a。
  const rows = (order) => [pay('a', '100', [order], { fee: '101' }), pay('b', '50', [order], { fee: '', bad: 'fee-invalid' })];
  const order = gateway('outbound:O9', USD('101'), HKD('780'));
  assert.deepEqual(settle(rows(order), [order]), [['outbound:O9 USD 101 [a]'], { b: 'fee-invalid' }]);
  assert.deepEqual(settle(rows(O1), [O1]), [['outbound:O1 USD 101 [a]'], { b: 'fee-invalid' }]);

  // 几张单对几行，手续费只收在一行上：发生额合计等于各单合计的，整组按发生额拆开。
  const few = [pay('a', '100', [O1, O4], { fee: '101' }), pay('b', '200', [O1, O4])];
  assert.deepEqual(settle(few, [O1, O4]), [['outbound:O1 USD 101 [a]', 'outbound:O4 USD 200 [b]'], {}]);
  // 先看的是整组：按含费一行一行认的话，a 会先占住 101 的那张，b 就没有着落了。
  assert.deepEqual(settle([pay('a', '100', [O1, order], { fee: '101' }), pay('b', '101', [O1, order], { fee: '102' })], [O1, order]), [['outbound:O1 USD 101 [a]', 'outbound:O9 USD 102 [b]'], {}]);
  // 还差一张单的流水、两种合计都不等：含费认得出 b，剩下的 a 与它对着的单再用发生额比。
  assert.deepEqual(settle(few.map((row) => ({ ...row, orders: [...row.orders, O5.key] })), [O1, O4, O5]), [['outbound:O1 USD 101 [a]', 'outbound:O4 USD 200 [b]'], {}]);
  // 发生额也对不上的，写第一遍的差额。
  const { blocked: [{ reason, note }] } = bundle({ rows: [pay('a', '90', [O1, O4], { fee: '91' }), few[1]], orders: [O1, O4] });
  assert.deepEqual([reason, note], ['gateway-mismatch', '网关单 O1 USD 100，1 行流水合计 USD 91，差 9']);
});

test('几张单对几行、合计正好相等：大单拆成几行、每行恰好又等于小单的，都归得出去，不算重复', () => {
  const rows = ['a', 'b', 'c'].map((id, index) => pay(id, '100', [O1, O4], { bill: 100 + index }));
  assert.deepEqual(settle(rows, [O1, O4]), [['outbound:O1 USD 100 [a]', 'outbound:O4 USD 200 [b+c]'], {}]);
  // 合计不等的，多出来的才是重复。
  assert.deepEqual(settle([...rows, pay('d', '100', [O1, O4], { bill: 103 })], [O1, O4]), [['outbound:O1 USD 100 [a | b | c | d]'], {}]);
});

test('与网关单对不上时写明几行流水的合计与差额：币种不同的不写合计，按发生额比的写发生额', () => {
  const noteOf = (rows, orders) => { const { blocked } = bundle({ rows, orders }); return blocked.find(({ reason }) => reason === 'gateway-mismatch').note; };
  assert.equal(noteOf([pay('a', '60', [O1], { fee: '61' }), pay('b', '30', [O1], { fee: '30' })], [O1]), '网关单 O1 USD 100，2 行流水合计 USD 91，差 9');
  assert.equal(noteOf([pay('a', '60', [O1], { fee: '61' }), pay('b', '30', [O1], { fee: '', bad: 'fee-invalid' })], [O1]), '网关单 O1 USD 100，2 行流水的发生额合计 USD 90，差 10', '有一行的手续费认不出');
  assert.equal(noteOf([pay('a', '60', [O1]), pay('b', '40', [O1], { cur: 'EUR' })], [O1]), '网关单 O1 USD 100，2 行流水');
  // 含费 101、120、80 都对不上，改用发生额：a 归 O1，剩下 119 + 79 与 O4 的 200 差 2（含费合计正好 200，不能写成差 0）。
  assert.equal(noteOf([pay('a', '100', [O1, O4], { fee: '101' }), pay('b', '119', [O4], { fee: '120' }), pay('c', '79', [O4], { fee: '80' })], [O1, O4]), '网关单 O4 USD 200，2 行流水的发生额合计 USD 198，差 2');
  const other = gateway('outbound:O1', null, HKD('780'));
  assert.equal(noteOf([pay('a', '60', [other]), pay('b', '30', [other])], [other]), '网关单 O1 没有卖出金额，2 行流水合计 USD 90，核对不了');
  assert.equal(noteOf([pay('a', '60', [other, O4]), pay('b', '30', [other, O4])], [other, O4]), '网关单 O1、O4 有的没有卖出金额，或币种不同，2 行流水合计 USD 90，核对不了');
});

test('一行流水对几张单：合计相等的是多对1；恰好一张相等的认那张；几张都相等的看另一边', () => {
  const row = (amt, orders) => settle([pay('a', amt, orders)], orders);
  assert.deepEqual(row('300', [O1, O4]), [['共用 O1、O4 USD 300 [a]'], {}]);
  assert.deepEqual(row('200', [O1, O4]), [['outbound:O4 USD 200 [a]'], {}]);
  assert.deepEqual(row('100', [O2, O1]), [['outbound:O1 USD 100 [a]'], {}], '另一边相同：取单号最小的');
  assert.deepEqual(row('100', [O1, O3]), [['分不出 O1、O3 USD 100 [a]'], {}], '另一边不同：等字段规则、原主对账ID 指到其中一张');
  assert.deepEqual(row('100', [O1, O3, O4]), [['分不出 O1、O3 USD 100 [a]'], {}], '只列金额相等的');
  assert.deepEqual(row('70', [O1, O4]), [[], { a: 'gateway-mismatch' }]);
  assert.deepEqual(settle([pay('a', '300', [O1, O4], { cur: 'EUR' })], [O1, O4]), [[], { a: 'gateway-mismatch' }], '币种不同当作不等');
  // 有调拨单的分不出就不配：调拨单的两边要给同一张平盘单。
  const T3 = gateway('transfer:T3', USD('100'), HKD('790'));
  assert.deepEqual(row('100', [T1, T3]), [[], { a: 'gateway-ambiguous' }]);
  assert.deepEqual(row('100', [O1, T3]), [[], { a: 'gateway-ambiguous' }]);
  assert.deepEqual(row('100', [T1, gateway('transfer:T0', USD('100'), HKD('780'))]), [['transfer:T0 USD 100 [a]'], {}]);
  // 另一边都没有的也算相同；只有币种、币种不同的不算相同。
  const unknown = [gateway('outbound:O7', USD('100'), null), gateway('outbound:O6', USD('100'), null)];
  assert.deepEqual(row('100', unknown), [['outbound:O6 USD 100 [a]'], {}]);
  assert.deepEqual(row('100', [gateway('outbound:O7', USD('100'), HKD(null)), gateway('outbound:O6', USD('100'), { cur: 'EUR', amt: null })]), [[], { a: 'gateway-ambiguous' }], '哪一张的另一边都没有金额');
});

test('几张单对几行流水，同一金额的一样多：各配一张，对着的单少的先挑，再按先后，挑单号最小的', () => {
  assert.deepEqual(settle([pay('a', '100', [O1, O3], { bill: 101 }), pay('b', '100', [O1, O3])], [O1, O3]), [['outbound:O1 USD 100 [b]', 'outbound:O3 USD 100 [a]'], {}]);
  // a 早到，但它对着两张；b 只对着 O1。让 a 先挑走 O1，b 就没有了。
  assert.deepEqual(settle([pay('a', '100', [O1, O3], { bill: 99 }), pay('b', '100', [O1])], [O1, O3]), [['outbound:O1 USD 100 [b]', 'outbound:O3 USD 100 [a]'], {}]);
  // 各金额分开对。c 对着的 O1 已经给了 a，剩下的 O4 金额又不等。
  assert.deepEqual(settle([pay('a', '100', [O1]), pay('c', '100', [O1, O4]), pay('d', '200', [O4])], [O1, O4]), [['outbound:O1 USD 100 [a | c]', 'outbound:O4 USD 200 [d]'], {}]);
});

test('几张单对几行流水，对不满：另一边都相同的照样挑，不同的留下，剩一行的等指到其中一张，剩几行的看整组', () => {
  assert.deepEqual(settle([pay('a', '100', [O1, O2]), pay('c', '200', [O2, O4])], [O2, O1, O4]), [['outbound:O1 USD 100 [a]', 'outbound:O4 USD 200 [c]'], {}]);
  assert.deepEqual(settle([pay('a', '100', [O1, O3]), pay('c', '200', [O3, O4])], [O1, O3, O4]), [['outbound:O4 USD 200 [c]', '分不出 O1、O3 USD 100 [a]'], {}], '与一行对着 O1、O3 相同');
  const O6 = gateway('outbound:O6', USD('100'), HKD('770'));
  assert.deepEqual(settle([pay('a', '100', [O1, O3, O6]), pay('b', '100', [O1, O3, O6])], [O1, O3, O6]), [[], { a: 'gateway-mismatch', b: 'gateway-mismatch' }], '三张合计 300，与两行的 200 不等');
});

test('几张单对几行流水，流水不少却对不满：分不出是哪张的照样分不出，不因为旁边多一行就归给单号小的', () => {
  // a、b 都只能归 O1，c 对着三张：三行三张，却只对得上两张。
  const O6 = gateway('outbound:O6', USD('100'), HKD('770'));
  const [a, b, c] = [pay('a', '100', [O1]), pay('b', '100', [O1]), pay('c', '100', [O1, O3, O6])];
  const left = '分不出 O3、O6 USD 100 [c]';
  assert.deepEqual(settle([a, c], [O1, O3, O6]), [['outbound:O1 USD 100 [a]', left], {}], '没有多出来的一行时');
  assert.deepEqual(settle([a, b, c], [O1, O3, O6]), [['outbound:O1 USD 100 [a | b]', left], {}]);
  assert.deepEqual(settle([a, b, pay('d', '100', [O1]), c], [O1, O3, O6]), [['outbound:O1 USD 100 [a | b | d]', left], {}], '行比单还多也一样');
  // 剩下的两张另一边相同，归给哪张都一样。
  const O7 = gateway('outbound:O7', USD('100'), HKD('770'));
  assert.deepEqual(settle([a, b, pay('c', '100', [O1, O6, O7])], [O1, O6, O7]), [['outbound:O1 USD 100 [a | b]', 'outbound:O6 USD 100 [c]'], {}]);
  // 调拨单分不出就不配。
  const [T3, T4] = [gateway('transfer:T3', USD('100'), HKD('790')), gateway('transfer:T4', USD('100'), HKD('770'))];
  assert.deepEqual(settle([pay('a', '100', [T1]), pay('b', '100', [T1]), pay('c', '100', [T1, T3, T4])], [T1, T3, T4]), [['transfer:T1 USD 100 [a | b]'], { c: 'gateway-ambiguous' }]);
});

test('几张单对几行流水，流水较多：多出来的与它对着的一张单里已有的一起，只认一行', () => {
  // d 金额也是 100，但它对着的是 50 的那张。
  assert.deepEqual(settle([pay('a', '100', [O1]), pay('b', '100', [O1, O5]), pay('c', '50', [O5]), pay('d', '100', [O5])], [O1, O5]),
    [['outbound:O1 USD 100 [a | b]', 'outbound:O5 USD 50 [c]'], { d: 'gateway-mismatch' }]);
  assert.deepEqual(settle(['c', 'a', 'b'].map((id) => pay(id, '100', [O1, O3])), [O1, O3]), [['outbound:O1 USD 100 [a | c]', 'outbound:O3 USD 100 [b]'], {}]);
});

test('几张单对几行流水，剩下的合计相等：整组按多对1；只剩一张单的，几行合成一笔归给它', () => {
  assert.deepEqual(settle([pay('a', '300', [O1, O4]), pay('c', '50', [O4, O5])], [O1, O4, O5]), [['outbound:O5 USD 50 [c]', '共用 O1、O4 USD 300 [a]'], {}]);
  assert.deepEqual(settle([pay('a', '120', [O1, O4]), pay('b', '180', [O4]), pay('c', '50', [O4, O5])], [O1, O4, O5]), [['outbound:O5 USD 50 [c]', '共用 O1、O4 USD 300 [a+b]'], {}]);
  assert.deepEqual(settle([pay('a', '60', [O1]), pay('b', '40', [O1, O5]), pay('c', '50', [O5])], [O1, O5]), [['outbound:O1 USD 100 [a+b]', 'outbound:O5 USD 50 [c]'], {}]);
  // 剩下的合计不等，或币种不同：对不上，已经一一对上的照旧。
  assert.deepEqual(settle([pay('a', '310', [O1, O4]), pay('c', '50', [O4, O5])], [O1, O4, O5]), [['outbound:O5 USD 50 [c]'], { a: 'gateway-mismatch' }]);
  assert.deepEqual(settle([pay('a', '150', [O1, O4]), pay('b', '150', [O1, O4], { cur: 'EUR' })], [O1, O4]), [[], { a: 'gateway-mismatch', b: 'gateway-mismatch' }]);
});

test('几张单对几行流水：只归给自己对着的单；先到的占了别人唯一能用的就换着对，对上的要最多', () => {
  const [A, B, C] = ['A', 'B', 'C'].map((no, at) => gateway(`inbound:${no}`, USD(String(100 + at)), HKD('780')));
  // f1 对着 A、B，f2、f3 对着 A、C。f1 先拿 A 的话，f2、f3 只剩 C 一张。
  const [f1, f2, f3] = [[A, B], [A, C], [A, C]].map((to, at) => collect(`f${at + 1}`, '780', to));
  assert.deepEqual(settle([f1, f2, f3], [A, B, C]), [['inbound:A HKD 780 [f2]', 'inbound:B HKD 780 [f1]', 'inbound:C HKD 780 [f3]'], {}]);
  // 换不开的才是多出来的：f4 对着 C，C 只能给一行，f3 与 A 的那一行一起，只认一行。
  assert.deepEqual(settle([f1, f2, f3, collect('f4', '780', [C])], [A, B, C]), [['inbound:A HKD 780 [f2 | f3]', 'inbound:B HKD 780 [f1]', 'inbound:C HKD 780 [f4]'], {}]);
});

test('几张单对几行流水：一一对上以后，剩下的按还对着的单重新分开，各组各比各的合计', () => {
  const O6 = gateway('outbound:O6', USD('100'), HKD('770'));
  // c 对着 O4、O5，拿走 O5。剩下 a 对着 O1、O4，e、f 对着 O6，互不相干。
  const rows = (more) => [pay('a', '300', [O1, O4]), pay('c', '50', [O4, O5]), pay('e', '40', [O5, O6]), pay('f', more, [O6])];
  assert.deepEqual(settle(rows('60'), [O1, O4, O5, O6]), [['outbound:O5 USD 50 [c]', 'outbound:O6 USD 100 [e+f]', '共用 O1、O4 USD 300 [a]'], {}]);
  assert.deepEqual(settle(rows('50'), [O1, O4, O5, O6]), [['outbound:O5 USD 50 [c]', '共用 O1、O4 USD 300 [a]'], { e: 'gateway-mismatch', f: 'gateway-mismatch' }], '一组对不上不影响另一组');
  // 剩下两组都是整组。
  const [O7, O8] = [gateway('outbound:O7', USD('30'), HKD('234')), gateway('outbound:O8', USD('70'), HKD('546'))];
  assert.deepEqual(settle([pay('a', '300', [O1, O4]), pay('c', '50', [O4, O5]), pay('d', '100', [O5, O7, O8])], [O1, O4, O5, O7, O8]),
    [['outbound:O5 USD 50 [c]', '共用 O1、O4 USD 300 [a]', '共用 O7、O8 USD 100 [d]'], {}]);
  // 对着的单都已经归出去了，金额又都不相等：对不上。
  const { blocked } = bundle({ rows: [pay('a', '100', [O1]), pay('b', '100', [O1, O5]), pay('c', '50', [O5]), pay('d', '70', [O5])], orders: [O1, O5] });
  assert.deepEqual(blocked.map(({ rows: [row], reason, note }) => [row.id, reason, note]), [['d', 'gateway-mismatch', '对着的网关单 O5 都已有金额相等的流水']]);
});

test('对着的关系很长的一串也对得上：对上的要最多，前面的照样先挑', () => {
  // 第 i 行对着第 i、i+1 张，最后一行对着第 0、1 张：先到先得时最后一行没有，要一路换过去。
  const chain = (count) => {
    const orders = Array.from({ length: count }, (_value, at) => gateway(`outbound:G${String(at).padStart(5, '0')}`, USD('100'), HKD(String(700 + at))));
    const rows = orders.map((_order, at) => pay(at, '100', at < count - 1 ? [orders[at], orders[at + 1]] : [orders[0], orders[1]], { bizId: String(at).padStart(5, '0'), bill: at }));
    const { tickets, blocks, blocked } = bundle({ rows, orders });
    assert.deepEqual([tickets.length, blocks.length, blocked.length], [count, 0, 0]);
    return tickets.map(({ identity, units }) => [units.sell.alts[0].rows[0].id, Number(identity.slice('outbound:G'.length))]).sort(([left], [right]) => left - right).map(([, at]) => at);
  };
  assert.deepEqual(chain(6), [0, 2, 3, 4, 5, 1]);
  assert.equal(new Set(chain(1000)).size, 1000);
  assert.equal(new Set(chain(4000)).size, 4000);
});

test('只认一行的几行手续费不同：分不出是哪一行，都留着，要找的值每种含费金额各给一项', () => {
  // 含费 102、101 都不等于 100，按发生额才认出来；b 早到。
  const [a, b] = [pay('a', '100', [O1], { fee: '102' }), pay('b', '100', [O1], { fee: '101', bill: 99 })];
  assert.deepEqual(settle([a, b], [O1]), [['outbound:O1 USD 101 [b | a]'], {}]);
  assert.deepEqual(wanted([a, b], [O1]).keys, ['USD 101 / HKD 780 sell', 'USD 102 / HKD 780 sell']);
  assert.deepEqual(wanted([a, b, pay('c', '100', [O1], { fee: '102', bill: 98 })], [O1]).keys, ['USD 102 / HKD 780 sell', 'USD 101 / HKD 780 sell'], '含费相同的合成一项');
  const same = { reconId: 'R1', orders: [] };
  assert.deepEqual(settle([{ ...a, ...same }, { ...b, ...same }], []), [['没有网关单 USD 101 [b | a]'], {}]);
  assert.deepEqual(wanted([{ ...a, ...same }, { ...b, ...same }], []).keys, ['USD 101 / ? sell', 'USD 102 / ? sell']);
  const half = gateway('outbound:O9', USD('100'), HKD(null));
  assert.deepEqual(wanted([a, b].map((row) => ({ ...row, orders: [half.key] })), [half]), { keys: ['USD 101 / ? sell', 'USD 102 / ? sell'], choices: [], otherCur: 'HKD' });
  // 调拨单两边都有几种：先两边都用流水的，逐个组合，再各用一边。
  const [c, d] = [collect('c', '780', [T1], { fee: '778' }), collect('d', '780', [T1], { fee: '779' })];
  assert.deepEqual(wanted([...[a, b].map((row) => ({ ...row, orders: [T1.key] })), c, d], [T1]).keys, ['USD 101 / HKD 778 sell+buy', 'USD 101 / HKD 779 sell+buy', 'USD 102 / HKD 778 sell+buy', 'USD 102 / HKD 779 sell+buy',
    'USD 101 / HKD 780 sell', 'USD 102 / HKD 780 sell', 'USD 100 / HKD 778 buy', 'USD 100 / HKD 779 buy']);
  // 有一行不能自动配的，只去掉那一行，剩下的照它自己的含费金额找。
  assert.deepEqual(settle([a, { ...b, bad: 'merged-incomplete' }], [O1]), [['outbound:O1 USD 102 [a]'], { b: 'merged-incomplete' }]);
});

test('有一行不能自动配的：几行合成的一笔整个不用，它写自己的原因，其余的写同一笔凑不齐；几行里只认一行的，只去掉那一行', () => {
  const bad = { bad: 'merged-incomplete' };
  assert.deepEqual(settle([pay('a', '100', [O1], bad)], [O1]), [[], { a: 'merged-incomplete' }]);
  const lost = { bad: 'type-direction' };
  assert.deepEqual(settle([pay('a', '60', [O1]), pay('b', '40', [O1], lost)], [O1]), [[], { a: 'merged-incomplete', b: 'type-direction' }]);
  assert.deepEqual(settle([pay('a', '100', [O1]), pay('b', '100', [O1], lost)], [O1]), [['outbound:O1 USD 100 [a]'], { b: 'type-direction' }], '几行里只认一行的');
  assert.deepEqual(settle([pay('a', '100', [O1], lost), pay('b', '100', [O1], lost)], [O1]), [[], { a: 'type-direction', b: 'type-direction' }]);
  assert.deepEqual(settle([pay('a', '100', [O1, O3], bad)], [O1, O3]), [[], { a: 'merged-incomplete' }]);
  assert.deepEqual(settle([pay('a', '100', [], bad), pay('b', '100')], []), [['没有网关单 USD 100 [b]'], { a: 'merged-incomplete' }]);
  // 共用的那一笔不用了，两张单收款那一边的流水仍各自成票。
  assert.deepEqual(settle([pay('a', '300', [T1, T2], bad), collect('c', '780', [T1]), collect('d', '1560', [T2])], [T1, T2]), [['transfer:T1 HKD 780 [c]', 'transfer:T2 HKD 1560 [d]'], { a: 'merged-incomplete' }]);
});

test('没有网关单的流水：一行一笔；单号、渠道、币种、发生额都相同的几行只认一行', () => {
  const [a, b] = [pay('a', '100', [], { reconId: 'R1' }), pay('b', '100', [], { reconId: 'R1', bill: 99 })];
  assert.deepEqual(settle([a, b], []), [['没有网关单 USD 100 [b | a]'], {}]);
  const apart = ['没有网关单 USD 100 [a]', '没有网关单 USD 100 [b]'];
  assert.deepEqual(settle([a, { ...b, channelKey: 'UBS' }], []), [apart, {}]);
  assert.deepEqual(settle([a, { ...b, reconId: 'R2' }], []), [apart, {}]);
  assert.deepEqual(settle([a, b].map((row) => ({ ...row, reconId: '' })), []), [apart, {}], '没有单号的不算相同');
  assert.deepEqual(settle([a, { ...b, amt: '90', fee: '100' }], []), [apart, {}], '发生额不同，含费相同也不算');
  assert.deepEqual(settle([a, { ...b, cur: 'EUR' }], []), [['没有网关单 EUR 100 [b]', '没有网关单 USD 100 [a]'], {}]);
  assert.deepEqual(settle([a, { ...b, side: 'buy' }], []), [apart, {}]);
});

test('单号、渠道、币种、发生额都相同的几行，有的有网关单、有的没有：是同一笔，只认有网关单的', () => {
  const [a, b] = [pay('a', '100', [O1], { reconId: 'R1' }), pay('b', '100', [], { reconId: 'R1', bill: 99 })];
  const alone = '没有网关单 USD 100 [b]';
  assert.deepEqual(settle([a, b], [O1]), [['outbound:O1 USD 100 [a]'], { b: 'repeat' }]);
  assert.equal(bundle({ rows: [a, b], orders: [O1] }).blocked[0].note, '与流水 a 是同一笔，只认有网关单的那一行');
  assert.deepEqual(settle([a, { ...b, fee: '101' }], [O1]), [['outbound:O1 USD 100 [a]'], { b: 'repeat' }], '手续费不同也是');
  for (const other of [{ reconId: 'R2' }, { reconId: '' }, { channelKey: 'UBS' }]) assert.deepEqual(settle([a, { ...b, ...other }], [O1]), [['outbound:O1 USD 100 [a]', alone].sort(), {}], JSON.stringify(other));
  assert.deepEqual(settle([a, { ...b, amt: '90', fee: '100' }], [O1]), [['outbound:O1 USD 100 [a]', alone].sort(), {}], '发生额不同的不是');
  // 一头是已合并的几行：按合计认。
  const subs = (orders) => [['s1', '40'], ['s2', '60']].map(([id, amt]) => pay(id, amt, orders, { reconId: 'R1', merged: true }));
  assert.deepEqual(settle([...subs([O1]), b], [O1]), [['outbound:O1 USD 100 [s1+s2]'], { b: 'repeat' }]);
  assert.deepEqual(settle([...subs([]), a], [O1]), [['outbound:O1 USD 100 [a]'], { s1: 'repeat', s2: 'repeat' }]);
  // 有网关单的那一行自己不能用、或没有归成的：没有网关单的照样是一笔。
  assert.deepEqual(settle([{ ...a, bad: 'type-direction' }, b], [O1]), [[alone], { a: 'type-direction' }]);
  assert.deepEqual(settle([a, pay('c', '30', [O4]), pay('d', '40', [O4]), { ...b, reconId: 'R-c', amt: '30', fee: '30' }], [O1, O4]), [['outbound:O1 USD 100 [a]', '没有网关单 USD 30 [b]'].sort(), { c: 'gateway-mismatch', d: 'gateway-mismatch' }]);
  // 有网关单的与别的行合成了一笔：看的是它自己的金额，不是合起来的。
  assert.deepEqual(settle([pay('e', '40', [O1], { reconId: 'R1' }), pay('f', '60', [O1]), b], [O1]), [['outbound:O1 USD 100 [e+f]', alone].sort(), {}]);
  assert.deepEqual(settle([pay('e', '40', [O1], { reconId: 'R1' }), pay('f', '60', [O1]), { ...b, amt: '40', fee: '40' }], [O1]), [['outbound:O1 USD 100 [e+f]'], { b: 'repeat' }]);
  // 共用流水的也算归成了。
  assert.deepEqual(settle([pay('a', '300', [T1, T2], { reconId: 'R1' }), pay('b', '300', [], { reconId: 'R1' })], [T1, T2]), [['共用 T1、T2 USD 300 [a]'], { b: 'repeat' }]);
});

test('要找的四个值：流水一边用含费金额，另一边用网关单的；调拨单两边都有流水的依次试三项', () => {
  const [out, into] = [pay('a', '100', [T1], { fee: '101' }), collect('b', '780', [T1], { fee: '779' })];
  assert.deepEqual(wanted([out, into], [T1]), { keys: ['USD 101 / HKD 779 sell+buy', 'USD 101 / HKD 780 sell', 'USD 100 / HKD 779 buy'], choices: [], otherCur: '' });
  assert.deepEqual(wanted([out], [T1]).keys, ['USD 101 / HKD 780 sell']);
  assert.deepEqual(wanted([into], [T1]).keys, ['USD 100 / HKD 779 buy']);
  // 网关单没有金额的一边，没有用到它的那一项。
  for (const [sell, buy, keys] of [[USD('100'), HKD(null), ['USD 101 / HKD 779 sell+buy', 'USD 100 / HKD 779 buy']], [null, HKD('780'), ['USD 101 / HKD 779 sell+buy', 'USD 101 / HKD 780 sell']], [USD(null), null, ['USD 101 / HKD 779 sell+buy']]]) {
    assert.deepEqual(wanted([out, into], [gateway('transfer:T1', sell, buy)]).keys, keys);
  }
  const inbound = gateway('inbound:I1', USD('100'), HKD('780'));
  assert.deepEqual(wanted([collect('b', '775', [inbound])], [inbound]).keys, ['USD 100 / HKD 775 buy']);
  assert.deepEqual(wanted([collect('b', '775', [])], []), { keys: ['? / HKD 775 buy'], choices: [], otherCur: '' });
});

test('网关单没有另一边的金额：只比自己这一边，另看币种；自己这一边的含费金额或发生额要与网关单相等', () => {
  const order = (sell, buy) => gateway('outbound:O9', sell, buy);
  const one = { keys: ['USD 101 / ? sell'], choices: [], otherCur: 'HKD' };
  for (const amt of ['101', '100']) assert.deepEqual(wanted([pay('a', '100', [order()], { fee: '101' })], [order(USD(amt), HKD(null))]), one, `网关单 ${amt}`);
  assert.deepEqual(wanted([pay('a', '100', [order()], { fee: '101' })], [order(USD('100'), null)]), { ...one, otherCur: '' });
  for (const sell of [USD('102'), USD(null), null, { cur: 'EUR', amt: '100' }]) {
    assert.deepEqual(settle([pay('a', '100', [order()], { fee: '101' })], [order(sell, HKD(null))]), [[], { a: 'gateway-mismatch' }], text(sell));
  }
});

test('分不出是哪张网关单的：不定标识，每个不同的另一边各给一项；没有金额的不给', () => {
  const [same, none] = [gateway('outbound:O6', USD('100'), HKD('780')), gateway('outbound:O7', USD('100'), HKD(null))];
  const orders = [O1, O3, same, none];
  const rows = [pay('a', '100', orders)];
  assert.deepEqual(wanted(rows, orders), { keys: [], choices: ['USD 100 / HKD 780 sell', 'USD 100 / HKD 790 sell'], otherCur: '' });
  const [{ identity, transfer, orders: kept }] = bundle({ rows, orders }).tickets;
  assert.deepEqual([identity, transfer, nosOf(kept)], ['', false, 'O1、O3、O6、O7']);
});

// —— 归法不止一种的几笔 ——

// 写成「哪一边 几张单：行 → 归得给的几张」。
const poolsOf = (rows, orders) => bundle({ rows, orders }).pools.map(({ side, tickets, facing }) => `${side} ${tickets.map(({ identity }) => identity.split(':')[1]).join('、')}：${[...facing].map(([piece, list]) => `${pieceText(piece)} → ${list.map(({ identity }) => identity.split(':')[1]).join('、')}`).sort().join('；')}`);

test('金额相同的几行对着几张单，归法不止一种的另外记下，配对以前看着平盘单换', () => {
  const both = [pay('a', '100', [O1, O3]), pay('b', '100', [O1, O3])];
  assert.deepEqual(poolsOf(both, [O3, O1]), ['sell O1、O3：a → O1、O3；b → O1、O3']);
  assert.deepEqual(poolsOf([both[0], pay('b', '100', [O1]), pay('c', '100', [O3])], [O1, O3]), ['sell O1、O3：a → O1、O3；b → O1；c → O3'], '多出来的一行可以跟着哪一张');
  assert.deepEqual(poolsOf([pay('a', '100', [O1]), pay('b', '100', [O1]), pay('d', '200', [O4])], [O1, O4]), [], '只有一种归法');
  assert.deepEqual(poolsOf([pay('a', '100', [O1, O3])], [O1, O3]), [], '分不出的没有归出去');
  // 分不出的那几张不在里面。
  const O6 = gateway('outbound:O6', USD('100'), HKD('770'));
  assert.deepEqual(poolsOf([pay('a', '100', [O1]), pay('c', '100', [O1, O3, O6])], [O1, O3, O6]), []);
  // 按发生额归成、含费金额不同的不换：谁归给谁，要找的金额就不同。
  assert.deepEqual(poolsOf([{ ...both[0], fee: '101' }, { ...both[1], fee: '102' }], [O1, O3]), []);
  assert.deepEqual(poolsOf([{ ...both[0], fee: '101' }, { ...both[1], fee: '101' }], [O1, O3]), ['sell O1、O3：a → O1、O3；b → O1、O3']);
  // 有一行不能用的，去掉它以后换；与别的单共用流水的几张单里的不换。
  assert.deepEqual(poolsOf([both[0], { ...both[1], bad: 'type-direction' }], [O1, O3]), ['sell O1、O3：a → O1、O3']);
  const T3 = gateway('transfer:T3', USD('100'), HKD('790'));
  assert.deepEqual(poolsOf([collect('e', '1570', [T1, T3]), pay('a', '100', [T1, T3]), pay('b', '100', [T1, T3])], [T1, T3]), []);
  // 几行合成的一笔：每一行都对着那张单才换得过去；原来归给的那张总在里面，免得换的时候丢了。
  const bill = (second) => [['s1', '40', [O1, O3]], ['s2', '60', second]].map(([id, amt, orders]) => pay(id, amt, orders, { reconId: 'R1', merged: true }));
  assert.deepEqual(poolsOf([...bill([O1, O3]), both[1]], [O1, O3]), ['sell O1、O3：b → O1、O3；s1+s2 → O1、O3']);
  assert.deepEqual(poolsOf([...bill([O1]), both[1]], [O1, O3]), ['sell O1、O3：b → O1、O3；s1+s2 → O1、O3']);
  assert.deepEqual(poolsOf([...bill([O1]), both[1], pay('c', '100', [O1])], [O1, O3]), ['sell O1、O3：b → O1、O3；c → O1；s1+s2 → O1']);
});

test('单比流水多、另一边又都相同的：空着的单也记下，两边都没有流水的只在这里，不算一张票', () => {
  const T6 = gateway('transfer:T6', USD('100'), HKD('780'));
  const { tickets, pools: [pool, ...rest] } = bundle({ rows: [pay('a', '100', [T1, T6])], orders: [T6, T1] });
  assert.deepEqual([tickets.map(({ identity }) => identity), rest.length], [['transfer:T1'], 0]);
  assert.deepEqual([pool.side, pool.tickets.map(({ identity, units }) => [identity, Boolean(units.sell), Boolean(units.buy)])], ['sell', [['transfer:T1', true, false], ['transfer:T6', false, false]]]);
  // 收款那边已经有流水的，本来就是一张票。
  const late = bundle({ rows: [pay('a', '100', [T1, T6]), collect('c', '780', [T6])], orders: [T1, T6] });
  assert.deepEqual(late.tickets.map(({ identity }) => identity).sort(), ['transfer:T1', 'transfer:T6']);
  assert.equal(late.pools[0].tickets.find(({ identity }) => identity === 'transfer:T6'), late.tickets.find(({ identity }) => identity === 'transfer:T6'));
  // 两边都换得：两边用同一张空票。
  const both = bundle({ rows: [pay('a', '100', [T1, T6]), collect('c', '780', [T1, T6])], orders: [T1, T6] });
  assert.deepEqual(both.pools.map(({ side }) => side), ['sell', 'buy']);
  assert.deepEqual(both.pools[0].tickets, both.pools[1].tickets);
  assert.ok(both.pools[0].tickets.every((ticket, index) => ticket === both.pools[1].tickets[index]));
});

test('一小组里“对着”超过 5000 处的：对上的仍最多，不再换着归', () => {
  const made = (count) => {
    const orders = Array.from({ length: count }, (_value, at) => gateway(`outbound:X${String(at).padStart(3, '0')}`, USD('100'), HKD('780')));
    const { tickets, pools, blocked } = bundle({ rows: orders.map((_order, at) => pay(at, '100', orders, { bizId: `B${String(at).padStart(3, '0')}` })), orders });
    return [tickets.length, pools.length, blocked.length];
  };
  assert.deepEqual([made(70), made(71)], [[70, 1, 0], [71, 0, 0]]);
});

// —— 共用流水的几张单 ——

const blockOf = (rows, orders) => {
  const { tickets, blocks, blocked } = bundle({ rows, orders });
  assert.deepEqual([tickets.length, blocks.length, blocked.length], [0, 1, 0]);
  const [{ tickets: inside, shared, split, total }] = blocks;
  const ticketText = ({ identity, units, keys }) => [identity, units.sell && unitText(units.sell), units.buy && unitText(units.buy), ...keys.map(keyText)];
  return { tickets: inside.map(ticketText), shared: shared.map(({ side, unit, members }) => [side, unitText(unit), members]).sort(), split, total: total && ticketText(total) };
};

test('多对1：各单自己的一边放在自己的票上，共用的另放；合计用的票只有每张单都有流水的那几边', () => {
  const [a, c, d] = [pay('a', '300', [T1, T2]), collect('c', '780', [T1]), collect('d', '1555', [T2])];
  assert.deepEqual(blockOf([a, c, d], [T2, T1]), {
    tickets: [['transfer:T1', null, 'HKD 780 [c]', 'USD 100 / HKD 780 sell+buy'], ['transfer:T2', null, 'HKD 1555 [d]', 'USD 200 / HKD 1555 sell+buy']],
    shared: [['sell', 'USD 300 [a]', [0, 1]]], split: true, total: ['sum:["transfer:T1","transfer:T2"]', 'USD 300 [a]', 'HKD 2335 [c+d]', 'USD 300 / HKD 2335 sell+buy'] });
  // 只有 T1 的收款到了：合计只比卖出，买入用两张网关单的合计。
  assert.deepEqual(blockOf([a, c], [T1, T2]), {
    tickets: [['transfer:T1', null, 'HKD 780 [c]', 'USD 100 / HKD 780 sell+buy'], ['transfer:T2', null, null, 'USD 200 / HKD 1560 sell']],
    shared: [['sell', 'USD 300 [a]', [0, 1]]], split: true, total: [sumIdentity([T1.key, T2.key]), 'USD 300 [a]', null, 'USD 300 / HKD 2340 sell'] });
  // 收款那一边也是一行抵两张。
  assert.deepEqual(blockOf([a, collect('e', '2340', [T1, T2])], [T1, T2]), {
    tickets: [['transfer:T1', null, null, 'USD 100 / HKD 780 sell+buy'], ['transfer:T2', null, null, 'USD 200 / HKD 1560 sell+buy']],
    shared: [['buy', 'HKD 2340 [e]', [0, 1]], ['sell', 'USD 300 [a]', [0, 1]]], split: true, total: [sumIdentity([T1.key, T2.key]), 'USD 300 [a]', 'HKD 2340 [e]', 'USD 300 / HKD 2340 sell+buy'] });
  // 出账单、混着的也可以：标识里是各张单自己的 key，单号里有加号、与别的单拼起来一样也分得开。只认一行的，合计里各种搭配都可以选。
  assert.deepEqual(blockOf([pay('a', '300', [O1, O4])], [O4, O1]).total, [sumIdentity([O1.key, O4.key]), 'USD 300 [a]', null, 'USD 300 / HKD 2340 sell']);
  assert.equal(blockOf([pay('a', '300', [O1, T2])], [O1, T2]).total[0], sumIdentity([O1.key, T2.key]));
  assert.deepEqual(blockOf([a, collect('c', '780', [T1]), collect('b', '780', [T1], { bill: 99 }), collect('d', '1560', [T2])], [T1, T2]).total[2], 'HKD 2340 [b+d | c+d]');
  assert.equal(bundle({ rows: [a], orders: [T1, T2] }).blocks[0].total.transfer, false);
  // 搭配超过 200 种的只给一种：各笔都取先后在最前的那一行。
  const many = (count) => [a, ...[[T1, '780', 14, 'c'], [T2, '1560', count, 'd']].flatMap(([order, amt, size, name]) => Array.from({ length: size }, (_value, at) => collect(`${name}${String(at).padStart(2, '0')}`, amt, [order], { bill: 120 - at })))];
  const altsOf = (count) => bundle({ rows: many(count), orders: [T1, T2] }).blocks[0].total.units.buy.alts.map(pieceText);
  assert.deepEqual([altsOf(14).length, altsOf(15)], [196, ['c13+d14']]);
  // 没到齐的那一边已有的几笔不算金额，另外带着：它们的原主对账ID、字段规则指到别处的，不能按合计配。
  const restOf = (rows) => bundle({ rows, orders: [T1, T2] }).blocks[0].total.rest.map(unitText);
  assert.deepEqual([restOf([a, c]), restOf([a, c, d]), restOf([a])], [['HKD 780 [c]'], [], []]);
});

test('多对1 能不能拆开：每一笔共用的流水，含费金额都要等于它那几张单的合计', () => {
  // 发生额 300 正好，手续费 1：归成一组，但拆不开，只能按 301 找一张。
  const block = blockOf([pay('a', '300', [T1, T2], { fee: '301' }), collect('e', '2340', [T1, T2])], [T1, T2]);
  assert.deepEqual([block.split, block.total.at(-1)], [false, 'USD 301 / HKD 2340 sell+buy']);
  assert.equal(blockOf([pay('a', '299', [T1, T2], { fee: '300' })], [T1, T2]).split, true);
});

test('多对1：两边的共用关系接在一起；没有一边每张单都有流水的、合计不同币种的，没有按合计找的票', () => {
  // T1、T2 共用付款，T2、T3 共用收款：三张单一组，卖出缺 T3，买入缺 T1。
  const T3 = gateway('transfer:T3', USD('50'), HKD('390'));
  assert.deepEqual(blockOf([pay('a', '300', [T1, T2]), collect('e', '1950', [T2, T3])], [T1, T2, T3]), {
    tickets: [['transfer:T1', null, null, 'USD 100 / HKD 780 sell'], ['transfer:T2', null, null, 'USD 200 / HKD 1560 sell+buy'], ['transfer:T3', null, null, 'USD 50 / HKD 390 buy']],
    shared: [['buy', 'HKD 1950 [e]', [1, 2]], ['sell', 'USD 300 [a]', [0, 1]]], split: true, total: null });
  const euro = gateway('transfer:T3', USD('200'), { cur: 'EUR', amt: '180' });
  const { split, total } = blockOf([pay('a', '300', [T1, euro])], [T1, euro]);
  assert.deepEqual([split, total], [true, null], 'HKD 与 EUR 不能相加');
  // 收款到了的按流水的币种看：网关单都是 HKD，有一笔到账是 EUR。
  assert.equal(blockOf([pay('a', '300', [T1, T2]), collect('c', '780', [T1]), collect('d', '180', [T2], { cur: 'EUR' })], [T1, T2]).total, null);
});

test('多对1 里有一张单自己那一边的几行手续费不同：分不出是哪一行，这几行不配，其余照常', () => {
  const rows = [pay('a', '300', [T1, T2]), collect('c', '780', [T1], { fee: '778' }), collect('d', '780', [T1], { fee: '779' }), collect('e', '1560', [T2])];
  assert.deepEqual(settle(rows, [T1, T2]), [['共用 T1、T2 USD 300 [a]'], { c: 'gateway-ambiguous', d: 'gateway-ambiguous' }]);
  const { blocks: [{ tickets, total }] } = bundle({ rows, orders: [T1, T2] });
  assert.deepEqual([...tickets, total].map(({ keys }) => keys.map(keyText)), [['USD 100 / HKD 780 sell'], ['USD 200 / HKD 1560 sell+buy'], ['USD 300 / HKD 2340 sell']]);
});

test('多对1 的单数乘行数超过 100 万：标出来，不按合计配；各张单的票照旧，还能拆开配', () => {
  const many = Array.from({ length: 1000 }, (_, index) => gateway(`transfer:T${1000 + index}`, USD('1'), HKD('8')));
  const made = (count) => bundle({ rows: [pay('a', '1000', many), ...many.slice(0, count).map((one, index) => collect(`c${index}`, '8', [one]))], orders: many }).blocks.map(({ tickets, split, isCrowded, total }) => [tickets.length, split, isCrowded, keyText(total.keys[0])]);
  assert.deepEqual([made(999), made(1000)], [[[1000, true, false, 'USD 1000 / HKD 8000 sell']], [[1000, true, true, 'USD 1000 / HKD 8000 sell+buy']]]);
});

test('多对1 的行数按行数最多的那种认法算：几笔里只认一笔、行数不同时，不看排在前面的是哪一笔', () => {
  const many = Array.from({ length: 999 }, (_, index) => gateway(`transfer:T${1000 + index}`, USD('1'), HKD('8')));
  // T1000 的收款来了两次：一次一行，一次是 3 行子账单合起来。只认一次，认哪一次配对时才定。
  const parts = (bill) => ['3', '3', '2'].map((amt, index) => collect(`d${index}`, amt, [many[0]], { reconId: 'R-1', merged: true, bill }));
  const made = (rows) => bundle({ rows: [pay('a', '999', many), ...many.slice(1).map((one, index) => collect(`c${index}`, '8', [one])), ...rows], orders: many }).blocks.map((block) => [block.isCrowded,
    block.tickets.find(({ units }) => units.buy && units.buy.alts.length > 1)?.units.buy.alts.map(({ rows: list }) => list.length)]);
  // 999 张单 × 1000 行 = 99.9 万；× 1002 行 = 100.1 万。
  assert.deepEqual([made([collect('z', '8', [many[0]])]), made([collect('z', '8', [many[0]], { bill: 99 }), ...parts(100)]), made([collect('z', '8', [many[0]], { bill: 101 }), ...parts(100)])],
    [[[false, undefined]], [[true, [1, 3]]], [[true, [3, 1]]]]);
});

test('多对1 里有一张单缺任何一边的金额：整组不成立，连它们自己那一边的流水也不配', () => {
  const none = gateway('transfer:T2', USD('200'), HKD(null));
  assert.deepEqual(settle([pay('a', '300', [T1, none]), collect('c', '780', [T1]), collect('d', '1560', [none])], [T1, none]), [[], { a: 'gateway-ambiguous', c: 'gateway-ambiguous', d: 'gateway-ambiguous' }]);
});

test('没有归成的写明原因：差多少、已经有哪一行', () => {
  const noteOf = (rows, orders) => bundle({ rows, orders }).blocked.map(({ note }) => note);
  assert.deepEqual(noteOf([pay('a', '60', [O1]), pay('b', '30', [O1])], [O1]), ['网关单 O1 USD 100，2 行流水合计 USD 90，差 10']);
  assert.deepEqual(noteOf([pay('a', '290', [O1, O4])], [O1, O4]), ['网关单 O1、O4 共 2 张，合计 USD 300，1 行流水合计 USD 290，差 10']);
  assert.deepEqual(noteOf([pay('a', '100', [O1]), pay('b', '30', [O1])], [O1]), ['网关单 O1 已有金额相等的流水 a，这一行多出来']);
});

test('编号：票按最早的 BillDate、最小的 BizId 排，共用的流水也算；一组取里面最小的', () => {
  const rows = [pay('d', '1', [], { bill: null }), pay('c', '2', [], { bill: 101 }), pay('b', '3'), pay('a', '4', [], { bill: 101 }), pay('m', '300', [T1, T2], { bill: 101 }), collect('n', '1560', [T2], { bill: 99 })];
  const result = bundle({ rows, orders: [T1, T2] });
  assert.equal(numberTickets(result, 50), 56);
  const named = [...result.tickets.map((ticket) => [ticket.id, pieceText((ticket.units.sell || ticket.units.buy).alts[0])]), ...result.blocks.flatMap(({ tickets }) => tickets.map((ticket) => [ticket.id, ticket.identity]))];
  assert.deepEqual(named.sort(([left], [right]) => left - right), [[50, 'transfer:T2'], [51, 'b'], [52, 'a'], [53, 'c'], [54, 'transfer:T1'], [55, 'd']]);
  assert.equal(result.blocks[0].id, 50);
  assert.equal(numberTickets(bundle({ rows, orders: [T1, T2] })), 6, '默认从 0 起');
});

test('一笔由十几万行子账单合成也归得了', () => {
  const bill = { merged: true, reconId: 'R1' };
  const rows = Array.from({ length: 150000 }, (_value, at) => pay(at, '1', [O1], { ...bill, bizId: `B${String(at).padStart(6, '0')}`, bill: 100 + (at % 7) }));
  const order = { ...O1, sell: USD('150000') };
  const result = bundle({ rows: [...rows].reverse(), orders: [order] });
  const [{ units, keys }] = result.tickets;
  assert.deepEqual([keys.map(keyText), units.sell.alts[0].rows.length, units.sell.alts[0].rows[0].id], [['USD 150000 / HKD 780 sell'], 150000, 0]);
  assert.equal(numberTickets(result), 1);
});

test('随机数据：与独立写的对照实现逐组相同，各种情形都走到', () => {
  const coverage = createCoverage();
  for (let seed = 1; seed <= 1500; seed += 1) {
    const input = randomBundleInput(seed);
    const result = bundle(input);
    assert.deepEqual(canonicalBundle(result), canonicalBundle(referenceBundle(input)), `种子 ${seed}`);
    coverage.note(input);
    // 只认一个的几个按先后排（上面的比较不看它们的先后）。
    const units = [...result.tickets, ...result.blocks.flatMap((block) => [...block.tickets, ...block.shared.map(({ unit }) => ({ units: { sell: unit, buy: null } }))])].flatMap((ticket) => [ticket.units.sell, ticket.units.buy]).filter(Boolean);
    for (const { alts } of units) {
      const ranks = alts.map(({ rows }) => ({ bill: Math.min(...rows.map((row) => row.bill ?? Infinity)), rows: rows.map(({ bizId }) => ({ bizId })).sort((left, right) => (left.bizId < right.bizId ? -1 : 1)) }));
      assert.deepEqual(ranks, [...ranks].sort(comparePieces), `种子 ${seed}`);
    }
  }
  assert.deepEqual(coverage.missing(), []);
});
