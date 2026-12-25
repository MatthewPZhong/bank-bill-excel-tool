'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { bundle, numberTickets, comparePieces } = require('../../../../src/backend/position-recon/data-matching/bundles');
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
  // 有一行的手续费不能用，整笔的含费金额就没有。
  assert.deepEqual(settle([a, { ...b, fee: '', bad: 'fee-invalid' }], [O1]), [[], { a: 'gateway-mismatch', b: 'fee-invalid' }]);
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

test('先都用含费金额比，一笔都没有归成的整组再用发生额比；归成以后的金额一律是含费的', () => {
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
  // 有一行没有含费金额，整组直接用发生额：等于 101 的那张对不上，等于 100 的认 a。
  const rows = (order) => [pay('a', '100', [order], { fee: '101' }), pay('b', '50', [order], { fee: '', bad: 'fee-invalid' })];
  const order = gateway('outbound:O9', USD('101'), HKD('780'));
  assert.deepEqual(settle(rows(order), [order]), [[], { a: 'gateway-mismatch', b: 'gateway-mismatch' }]);
  assert.deepEqual(settle(rows(O1), [O1]), [['outbound:O1 USD 101 [a]'], { b: 'repeat' }]);
});

test('与网关单对不上时写明几行流水的合计与差额：币种不同的不写合计，有一行手续费认不出的用发生额', () => {
  const noteOf = (rows, orders) => { const { blocked } = bundle({ rows, orders }); return blocked.find(({ reason }) => reason === 'gateway-mismatch').note; };
  assert.equal(noteOf([pay('a', '60', [O1], { fee: '61' }), pay('b', '30', [O1], { fee: '30' })], [O1]), '网关单 O1 USD 100，2 行流水合计 USD 91，差 9');
  assert.equal(noteOf([pay('a', '60', [O1], { fee: '61' }), pay('b', '30', [O1], { fee: '', bad: 'fee-invalid' })], [O1]), '网关单 O1 USD 100，2 行流水合计 USD 90，差 10');
  assert.equal(noteOf([pay('a', '60', [O1]), pay('b', '40', [O1], { cur: 'EUR' })], [O1]), '网关单 O1 USD 100，2 行流水');
  const other = gateway('outbound:O1', null, HKD('780'));
  assert.equal(noteOf([pay('a', '60', [other]), pay('b', '30', [other])], [other]), '网关单 O1 有的没有卖出金额或币种不同，与2 行流水合计 USD 90核对不了');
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

test('几张单对几行流水，流水较少：另一边都相同的照样挑，不同的留给整组', () => {
  assert.deepEqual(settle([pay('a', '100', [O1, O2]), pay('c', '200', [O2, O4])], [O2, O1, O4]), [['outbound:O1 USD 100 [a]', 'outbound:O4 USD 200 [c]'], {}]);
  assert.deepEqual(settle([pay('a', '100', [O1, O3]), pay('c', '200', [O3, O4])], [O1, O3, O4]), [['outbound:O4 USD 200 [c]'], { a: 'gateway-mismatch' }], 'O1、O3 合计 200，与 a 不等');
});

test('几张单对几行流水，流水较多：只有一张单的几行只认一行，有几张单的多出来的重复', () => {
  // d 金额也是 100，但它对着的是 50 的那张。
  assert.deepEqual(settle([pay('a', '100', [O1]), pay('b', '100', [O1, O5]), pay('c', '50', [O5]), pay('d', '100', [O5])], [O1, O5]),
    [['outbound:O1 USD 100 [a | b]', 'outbound:O5 USD 50 [c]'], { d: 'gateway-mismatch' }]);
  assert.deepEqual(settle(['c', 'a', 'b'].map((id) => pay(id, '100', [O1, O3])), [O1, O3]), [['outbound:O1 USD 100 [a]', 'outbound:O3 USD 100 [b]'], { c: 'repeat' }]);
});

test('几张单对几行流水，剩下的合计相等：整组按多对1；只剩一张单的，几行合成一笔归给它', () => {
  assert.deepEqual(settle([pay('a', '300', [O1, O4]), pay('c', '50', [O4, O5])], [O1, O4, O5]), [['outbound:O5 USD 50 [c]', '共用 O1、O4 USD 300 [a]'], {}]);
  assert.deepEqual(settle([pay('a', '120', [O1, O4]), pay('b', '180', [O4]), pay('c', '50', [O4, O5])], [O1, O4, O5]), [['outbound:O5 USD 50 [c]', '共用 O1、O4 USD 300 [a+b]'], {}]);
  assert.deepEqual(settle([pay('a', '60', [O1]), pay('b', '40', [O1, O5]), pay('c', '50', [O5])], [O1, O5]), [['outbound:O1 USD 100 [a+b]', 'outbound:O5 USD 50 [c]'], {}]);
  // 剩下的合计不等，或币种不同：对不上，已经一一对上的照旧。
  assert.deepEqual(settle([pay('a', '310', [O1, O4]), pay('c', '50', [O4, O5])], [O1, O4, O5]), [['outbound:O5 USD 50 [c]'], { a: 'gateway-mismatch' }]);
  assert.deepEqual(settle([pay('a', '150', [O1, O4]), pay('b', '150', [O1, O4], { cur: 'EUR' })], [O1, O4]), [[], { a: 'gateway-mismatch', b: 'gateway-mismatch' }]);
});

test('只认一行的几行手续费不同：以 BizId 最小的为准，其余重复', () => {
  // 含费 102、101 都不等于 100，按发生额才认出来；b 早到，但准的是 a。
  const [a, b] = [pay('a', '100', [O1], { fee: '102' }), pay('b', '100', [O1], { fee: '101', bill: 99 })];
  assert.deepEqual(settle([a, b], [O1]), [['outbound:O1 USD 102 [a]'], { b: 'repeat' }]);
  assert.deepEqual(settle([a, b, pay('c', '100', [O1], { fee: '102', bill: 98 })], [O1]), [['outbound:O1 USD 102 [c | a]'], { b: 'repeat' }]);
  const same = { reconId: 'R1', orders: [] };
  assert.deepEqual(settle([{ ...a, ...same }, { ...b, ...same }], []), [['没有网关单 USD 102 [a]'], { b: 'repeat' }]);
  // 先去掉手续费不同的，再看有没有不能自动配的。
  assert.deepEqual(settle([a, { ...b, bad: 'merged-incomplete' }], [O1]), [['outbound:O1 USD 102 [a]'], { b: 'repeat' }]);
  assert.deepEqual(settle([{ ...a, bad: 'merged-incomplete' }, b], [O1]), [[], { a: 'merged-incomplete', b: 'repeat' }]);
});

test('有一行不能自动配的，整笔都不用：它写自己的原因，其余的对不上', () => {
  const bad = { bad: 'merged-incomplete' };
  assert.deepEqual(settle([pay('a', '100', [O1], bad)], [O1]), [[], { a: 'merged-incomplete' }]);
  assert.deepEqual(settle([pay('a', '60', [O1]), pay('b', '40', [O1], bad)], [O1]), [[], { a: 'gateway-mismatch', b: 'merged-incomplete' }]);
  assert.deepEqual(settle([pay('a', '100', [O1]), pay('b', '100', [O1], bad)], [O1]), [[], { a: 'gateway-mismatch', b: 'merged-incomplete' }], '几行里只认一行的也一样');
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
    shared: [['sell', 'USD 300 [a]', [0, 1]]], split: true, total: ['transfer:T1+T2', 'USD 300 [a]', 'HKD 2335 [c+d]', 'USD 300 / HKD 2335 sell+buy'] });
  // 只有 T1 的收款到了：合计只比卖出，买入用两张网关单的合计。
  assert.deepEqual(blockOf([a, c], [T1, T2]), {
    tickets: [['transfer:T1', null, 'HKD 780 [c]', 'USD 100 / HKD 780 sell+buy'], ['transfer:T2', null, null, 'USD 200 / HKD 1560 sell']],
    shared: [['sell', 'USD 300 [a]', [0, 1]]], split: true, total: ['transfer:T1+T2', 'USD 300 [a]', null, 'USD 300 / HKD 2340 sell'] });
  // 收款那一边也是一行抵两张。
  assert.deepEqual(blockOf([a, collect('e', '2340', [T1, T2])], [T1, T2]), {
    tickets: [['transfer:T1', null, null, 'USD 100 / HKD 780 sell+buy'], ['transfer:T2', null, null, 'USD 200 / HKD 1560 sell+buy']],
    shared: [['buy', 'HKD 2340 [e]', [0, 1]], ['sell', 'USD 300 [a]', [0, 1]]], split: true, total: ['transfer:T1+T2', 'USD 300 [a]', 'HKD 2340 [e]', 'USD 300 / HKD 2340 sell+buy'] });
  // 出账单也可以：标识的种类取第一张单的，其中有调拨单的写调拨单。只认一行的，合计里取最前面的一行。
  assert.deepEqual(blockOf([pay('a', '300', [O1, O4])], [O4, O1]).total, ['outbound:O1+O4', 'USD 300 [a]', null, 'USD 300 / HKD 2340 sell']);
  assert.equal(blockOf([pay('a', '300', [O1, T2])], [O1, T2]).total[0], 'transfer:O1+T2');
  assert.deepEqual(blockOf([a, collect('c', '780', [T1]), collect('b', '780', [T1], { bill: 99 }), collect('d', '1560', [T2])], [T1, T2]).total[2], 'HKD 2340 [b+d]');
  assert.equal(bundle({ rows: [a], orders: [T1, T2] }).blocks[0].total.transfer, false);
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
      const ranks = alts.map(({ rows }) => ({ bill: Math.min(...rows.map((row) => row.bill ?? Infinity)), bizId: rows.map((row) => row.bizId).sort()[0] }));
      assert.deepEqual(ranks, [...ranks].sort(comparePieces), `种子 ${seed}`);
    }
  }
  assert.deepEqual(coverage.missing(), []);
});
