'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = '../../../../src/backend/position-recon/data-matching';
const { bundle, bindTicket } = require(`${BASE}/bundles`);
const { dealPools } = require(`${BASE}/pools`);
const { referenceDeal, canonicalBundle } = require('../../../helpers/position-match-reference');
const { randomizer } = require('../../../helpers/position-fund-random');
const { randomBundleInput, randomMatchInput, createCoverage } = require('../../../helpers/position-match-random');

const USD = (amt) => ({ cur: 'USD', amt });
const HKD = (amt) => ({ cur: 'HKD', amt });
const gateway = (key, sell, buy) => { const [kind, no] = key.split(':'); return { key, kind, no, transfer: kind === 'transfer', sell, buy }; };
// 一行付款流水，to 是它对着的几张网关单。main 是原主对账ID，ref 是字段规则指到的取值。
const pay = (id, to, { main = '', ref = '', bill = 100, ...more } = {}) => ({ id, bizId: id, side: 'sell', cur: 'USD', raw: 'USD', amt: '100', fee: '100', reconId: `R-${id}`, channelKey: 'SCB', merged: false, bad: '',
  orders: to.map(({ key }) => key), bill, value: null, mainId: main, rule: ref ? { refs: [ref], single: true, lateDays: 14, earlyDays: 14 } : null, ...more });
const collect = (id, to, more) => pay(id, to, { side: 'buy', cur: 'HKD', raw: 'HKD', amt: '780', fee: '780', ...more });
// 平盘单都是卖出 USD 100；买入 780、790、770 各对着一张出账单。
const order = (id, buy, { main = '', ref = '', settle = 100, need = true } = {}) => ({ id, no: `SO-${id}`, sell: { ...USD('100'), raw: 'USD' }, buy: { ...HKD(buy), raw: 'HKD' }, days: { settle }, need: { sell: need, buy: need }, holders: { sell: [], buy: [] }, mainId: main, refs: ref ? [ref] : [] });
const [O1, O2, O3] = [gateway('outbound:O1', USD('100'), HKD('780')), gateway('outbound:O2', USD('100'), HKD('790')), gateway('outbound:O3', USD('100'), HKD('770'))];
const [T1, T2, T3] = ['T1', 'T2', 'T3'].map((no) => gateway(`transfer:${no}`, USD('100'), HKD('780')));

// 归好、换好以后的全部票。bounds：{ 网关单标识: { sell|buy: 这一边只能配给哪张平盘单的 id } }。
function dealt(rows, gateways, orders, bounds = {}) {
  const bundled = bundle({ rows, orders: gateways });
  for (const ticket of new Set([...bundled.tickets, ...bundled.pools.flatMap(({ tickets }) => tickets)])) { Object.assign(ticket.bounds, bounds[ticket.identity]); bindTicket(ticket); }
  return dealPools(bundled, orders);
}
// 写成「单号 [各笔]」，只列这一边有流水的；流水、网关单、平盘单倒过来给，结果须相同。
function deal(rows, gateways, orders, { side = 'sell', bounds } = {}) {
  const run = (...input) => dealt(...input, bounds).filter(({ units }) => units[side]).map(({ identity, units }) => `${identity.split(':')[1]} [${units[side].alts.map(({ rows: inside }) => inside.map(({ id }) => id).join('+')).join(' | ')}]`).sort();
  const result = run(rows, gateways, orders);
  assert.deepEqual(run([...rows].reverse(), [...gateways].reverse(), [...orders].reverse()), result, '与先后无关');
  return result;
}

test('几行同额的流水对着几张单：原主对账ID 指到谁的平盘单就归给谁，不按先后', () => {
  const orders = [order(1, '780', { main: 'M1' }), order(2, '790', { main: 'M2' })];
  assert.deepEqual(deal([pay('a', [O1, O2]), pay('b', [O1, O2])], [O1, O2], orders), ['O1 [a]', 'O2 [b]'], '都没有原值：按先后');
  assert.deepEqual(deal([pay('a', [O1, O2], { main: 'M2' }), pay('b', [O1, O2], { main: 'M1' })], [O1, O2], orders), ['O1 [b]', 'O2 [a]']);
  assert.deepEqual(deal([pay('a', [O1, O2]), pay('b', [O1, O2], { main: 'M1' })], [O1, O2], orders), ['O1 [b]', 'O2 [a]'], '只有一行有原值，别的让开');
  // 原值指到的平盘单，币种金额与这张单对不上的不算：当作写着别处的，让别的先归。
  assert.deepEqual(deal([pay('a', [O1, O2], { main: 'M9' }), pay('b', [O1, O2])], [O1, O2], [...orders, order(9, '795', { main: 'M9' })]), ['O1 [b]', 'O2 [a]']);
});

test('几行同额的流水对着几张单：再看字段规则指到谁，原主对账ID 的在前', () => {
  const orders = [order(1, '780', { main: 'M1', ref: 'k1' }), order(2, '790', { main: 'M2', ref: 'k2' })];
  assert.deepEqual(deal([pay('a', [O1, O2], { ref: 'k2' }), pay('b', [O1, O2], { ref: 'k1' })], [O1, O2], orders), ['O1 [b]', 'O2 [a]']);
  assert.deepEqual(deal([pay('a', [O1, O2], { ref: 'k1' }), pay('b', [O1, O2], { main: 'M1' })], [O1, O2], orders), ['O1 [b]', 'O2 [a]'], '两行都指到 O1 那张，原值的先定');
});

test('几行同额的流水对着几张单：都没有指到的，交割日期早的单先挑，不看单号；这一边不用配的、日期认不出的平盘单不算', () => {
  const rows = [pay('a', [O1, O2], { bill: 101 }), pay('b', [O1, O2], { bill: 105 })];
  assert.deepEqual(deal(rows, [O1, O2], [order(1, '780', { settle: 105 }), order(2, '790', { settle: 101 })]), ['O1 [b]', 'O2 [a]']);
  assert.deepEqual(deal(rows, [O1, O2], [order(1, '780', { settle: 101 }), order(2, '790', { settle: 105 })]), ['O1 [a]', 'O2 [b]']);
  assert.deepEqual(deal(rows, [O1, O2], [order(1, '780', { settle: 103 }), order(2, '790', { settle: 101, need: false }), order(3, '790', { settle: 105 })]), ['O1 [a]', 'O2 [b]'], '早的那张已经不用配');
  assert.deepEqual(deal(rows, [O1, O2], [order(1, '780', { settle: null }), order(2, '790', { settle: 101 })]), ['O1 [b]', 'O2 [a]'], '交割日期认不出的排最后');
  assert.deepEqual(deal(rows, [O1, O2], [order(2, '790', { settle: 101 })]), ['O1 [b]', 'O2 [a]'], '没有平盘单的排最后');
});

test('两张四个值都相同的调拨单：付款跟着各自收款指到的平盘单', () => {
  const orders = [order(1, '780', { main: 'M1' }), order(2, '780', { main: 'M2' })];
  const rows = [pay('a', [T1, T2], { main: 'M2' }), pay('b', [T1, T2], { main: 'M1' }), collect('c', [T1], { main: 'M1' }), collect('d', [T2], { main: 'M2' })];
  assert.deepEqual(deal(rows, [T1, T2], orders), ['T1 [b]', 'T2 [a]']);
  // 收款也对着两张：先定付款，再定收款，同一张调拨单的付款、收款指到同一张平盘单。
  const both = (c, d) => [rows[0], rows[1], collect('c', [T1, T2], { main: c }), collect('d', [T1, T2], { main: d })];
  for (const [c, d, paid] of [['M1', 'M2', ['T1 [b]', 'T2 [a]']], ['M2', 'M1', ['T1 [a]', 'T2 [b]']]]) assert.deepEqual([deal(both(c, d), [T1, T2], orders), deal(both(c, d), [T1, T2], orders, { side: 'buy' })], [paid, ['T1 [c]', 'T2 [d]']]);
  // 收款以前已经配过的，付款只看那一张。
  for (const [id, paid] of [[2, ['T1 [a]', 'T2 [b]']], [1, ['T1 [b]', 'T2 [a]']]]) assert.deepEqual(deal([rows[0], rows[1]], [T1, T2], orders, { bounds: { 'transfer:T1': { sell: id } } }), paid);
  // 付款写着原值、收款有字段规则指到别的单：不归到一起。
  const marked = [order(1, '780', { main: 'M1', ref: 'k1' }), order(2, '780', { main: 'M2', ref: 'k2' })];
  assert.deepEqual(deal([pay('a', [T1, T2], { main: 'M2' }), pay('b', [T1, T2]), collect('c', [T1], { ref: 'k1' }), collect('d', [T2])], [T1, T2], marked), ['T1 [b]', 'T2 [a]']);
  // 收款没有指向的 T1 单号在前，收款也写着 M1 的 T2 更般配。
  assert.deepEqual(deal([pay('a', [T1, T2], { main: 'M1' }), pay('b', [T1, T2], { bill: 101 }), collect('c', [T1]), collect('d', [T2], { main: 'M1' })], [T1, T2], orders), ['T1 [b]', 'T2 [a]']);
});

test('付款、收款都能换着归的：另一边按原主对账ID 指着同一张平盘单的在前，按规则指着好几张、其中有它的在后', () => {
  const sides = (rows, orders) => ['sell', 'buy'].map((side) => deal(rows, [T1, T2], orders, { side }));
  // 付款 b 与收款 c 都写着 M1；付款 a 的规则指着两张，先到账。收款跟着 b，不跟着 a。
  const orders = [order(1, '780', { main: 'M1', ref: 'k' }), order(2, '780', { ref: 'k' })];
  assert.deepEqual(sides([pay('a', [T1, T2], { ref: 'k', bill: 90 }), pay('b', [T1, T2], { main: 'M1', bill: 110 }), collect('c', [T1, T2], { main: 'M1' })], orders), [['T1 [b]', 'T2 [a]'], ['T1 [c]']]);
  // 以前就配给了那一张的，也在前。
  const marked = [pay('a', [T1, T2], { ref: 'k' }), pay('b', [T1, T2]), collect('c', [T1], { ref: 'k', bill: 90 })];
  assert.deepEqual(deal(marked, [T1, T2], orders), ['T1 [a]', 'T2 [b]']);
  assert.deepEqual(deal(marked, [T1, T2], orders, { bounds: { 'transfer:T2': { sell: 1 } } }), ['T1 [b]', 'T2 [a]']);
  // 多出来的一笔也一样：T1、T2 都有它指到的，跟着另一边写着 M1 的 T2，不跟着收款先到的 T1。
  const three = [pay('a', [T1, T2], { ref: 'k' }), pay('b', [T1, T2], { ref: 'k' }), pay('x', [T1, T2], { ref: 'k' }), collect('c', [T1], { ref: 'k', bill: 90 }), collect('d', [T2], { main: 'M1' })];
  assert.deepEqual(deal(three, [T1, T2], orders), ['T1 [b]', 'T2 [a | x]']);
  // 占住的是收款按原主对账ID 指着的 M2 那张，不是先后在前、只按规则指着的那张：后面的 y 照样指得到它，归给收款也指着它的 T2。
  const refs = (...list) => ({ rule: { refs: list, single: list.length === 1, lateDays: 14, earlyDays: 14 } });
  const both = [pay('x', [T1, T2], refs('k1', 'k2')), pay('y', [T2, T3], refs('k1')), collect('c', [T1], refs('k1')), collect('d', [T1], { main: 'M2' }), collect('e', [T2], { ...refs('k1'), bill: 110 }), collect('f', [T3], { bill: 90 })];
  assert.deepEqual(deal(both, [T1, T2, T3], [order(1, '780', { ref: 'k1' }), order(2, '780', { main: 'M2', ref: 'k2' })]), ['T1 [x]', 'T2 [y]']);
});

test('付款、收款都能换着归的：收款换好以后，付款再看一遍', () => {
  // 归笔时收款 c 先放在 T2，而 T2 只能给付款 b；c 让到 T3 以后，写着同一个 M2 的付款 a 才跟得过去。
  const rows = [pay('a', [T1, T2, T3], { main: 'M2' }), pay('b', [T2], { main: 'M1' }), collect('c', [T2, T3], { main: 'M2' })];
  const orders = [order(1, '780', { main: 'M1' }), order(2, '780', { main: 'M2' }), order(3, '780')];
  assert.deepEqual(['sell', 'buy'].map((side) => deal(rows, [T1, T2, T3], orders, { side })), [['T2 [b]', 'T3 [a]'], ['T3 [c]']]);
});

test('写着原主对账ID 的几笔各归一张：先到的占了只有后一笔能归的那张，就挪到别的空单上', () => {
  const orders = [order(1, '780', { main: 'M1' }), order(2, '780', { main: 'M2' })];
  // 收款在 T1 上，a 先到、先占 T1；b 只对着 T1。a 挪到 T2，两笔都还指着自己的平盘单；没写指向的 c 是多出来的。
  const rows = [pay('a', [T1, T2], { main: 'M2', bill: 90 }), pay('b', [T1], { main: 'M1' }), pay('c', [T1, T2], { bill: 110 }), collect('k', [T1])];
  assert.deepEqual(deal(rows, [T1, T2], orders).map((text) => text.replace(' | c', '')), ['T1 [b]', 'T2 [a]']);
  // 再来一行写着 M2 的，与挪开的那一笔算重复，不跟着原来那张单。
  assert.deepEqual(deal([rows[0], rows[1], pay('e', [T1, T2], { main: 'M2', bill: 120 }), rows[3]], [T1, T2], orders), ['T1 [b]', 'T2 [a | e]']);
});

test('写着原主对账ID 的几笔各归一张：挪过去就不如原来的，不挪', () => {
  const orders = [order(1, '780', { main: 'M1' }), order(2, '780', { main: 'M2', ref: 'k' })];
  const pays = [pay('a', [T1, T2], { main: 'M2', bill: 90 }), pay('b', [T1], { main: 'M1' }), pay('c', [T1, T2], { bill: 110 })];
  const at = (gateway, ...list) => list.map((aim, index) => collect(`${gateway.no}-${index}`, [gateway], aim));
  const [M1, M2, K] = [{ main: 'M1' }, { main: 'M2' }, { ref: 'k' }];
  const kept = ['T1 [a | b]', 'T2 [c]'];
  // T2 的收款写着 M1：a 到那里就不指着自己的平盘单了。
  assert.deepEqual(deal([...pays, collect('k', [T1]), ...at(T2, M1)], [T1, T2], orders), kept);
  // T1 的收款也写着 M2：T2 没有收款，或收款只按字段规则指到，都不如 T1。
  assert.deepEqual(deal([...pays, ...at(T1, M1, K)], [T1, T2], orders), kept);
  assert.deepEqual(deal([...pays, ...at(T1, M1, M2), ...at(T2, K)], [T1, T2], orders), kept);
  // T2 换成买入 790 的：那里没有 a 的平盘单。
  assert.deepEqual(deal([pay('a', [T1, O2], { main: 'M2', bill: 90 }), pays[1], pay('c', [T1, O2], { bill: 110 })], [T1, O2], orders), ['O2 [c]', 'T1 [a | b]']);
});

test('写着原主对账ID 的几笔各归一张：挪开以后还是归不成的，一切照旧', () => {
  // O3 只有 b 能归，O2 只有 a、d 能归：b 归到 T1、d 归到 T2，都会空出一张。
  const orders = ['M1', 'M2', 'M3'].map((main, index) => order(index + 1, '780', { main }));
  const rows = [pay('a', [T1, T2, O2], { main: 'M1', bill: 90 }), pay('b', [T1, O3], { main: 'M2', bill: 95 }), pay('d', [T2, O2], { main: 'M3' }), pay('z', [T1, T2], { bill: 110 })];
  assert.deepEqual(deal(rows, [T1, T2, O2, O3], orders), ['O2 [d]', 'O3 [b]', 'T1 [a]', 'T2 [z]']);
});

test('另一边按原主对账ID 认得到平盘单、自己写着别的原主对账ID 的：不放到那张单上，免得两边都认不成', () => {
  const both = (rows, orders) => ['sell', 'buy'].map((side) => deal(rows, [T1, T2], orders, { side }));
  const orders = [order(1, '780', { main: 'M1' }), order(2, '780')];
  // a 写着 M1、c 写着找不到的 M9：各在一张单上，a 才能按 M1 配。c 没写的话，两边在一张单上。
  assert.deepEqual(both([pay('a', [T1, T2], { main: 'M1' }), collect('c', [T1, T2], { main: 'M9' })], orders), [['T2 [a]'], ['T1 [c]']]);
  assert.deepEqual(both([pay('a', [T1, T2], { main: 'M1' }), collect('c', [T1, T2])], orders), [['T1 [a]'], ['T1 [c]']]);
  // a 写着的 M8 也找不到平盘单，没有可以保住的：照旧放在一起。
  assert.deepEqual(both([pay('a', [T1, T2], { main: 'M8' }), collect('c', [T1, T2], { main: 'M9' })], orders), [['T1 [a]'], ['T1 [c]']]);
  // 收款以前就只能配给平盘单 2 的，写着的 M1 也认不到。
  const fixed = [pay('a', [T1, T2], { main: 'M9' }), collect('c', [T1], { main: 'M1' })];
  assert.deepEqual([deal(fixed, [T1, T2], orders), deal(fixed, [T1, T2], orders, { bounds: { 'transfer:T1': { buy: 2 } } })], [['T2 [a]'], ['T1 [a]']]);
  // 还有没写原主对账ID 的一行，那张单就留给它。
  assert.deepEqual(deal([pay('a', [T1, T2, T3], { main: 'M9' }), pay('b', [T1, T2, T3]), collect('c', [T1], { main: 'M1' })], [T1, T2, T3], orders), ['T1 [b]', 'T2 [a]']);
});

test('一行流水对着几张四个值都相同的调拨单：归给另一边已经有着落的那张；要找的平盘单已经不缺这一边、这次不在的，排在后面', () => {
  const [one, late] = [[order(1, '780')], (id) => collect('d', [T2], { bill: 100, main: id })];
  const a = pay('a', [T1, T2]);
  assert.deepEqual(deal([a], [T1, T2], one), ['T1 [a]'], '都没有收款：按单号');
  assert.deepEqual(deal([a, late('')], [T1, T2], one), ['T2 [a]'], '收款到了的在前');
  assert.deepEqual(deal([a], [T1, T2], one, { bounds: { 'transfer:T2': { sell: 1 } } }), ['T2 [a]'], '收款以前配过的在前');
  // T1 的收款以前配给的那张这次不在、已经不缺付款、付款金额不同：都轮不到。
  const others = [order(1, '780'), order(2, '780', { need: false }), { ...order(3, '780'), sell: { ...USD('90'), raw: 'USD' } }];
  for (const id of [-1, 2, 3]) assert.deepEqual(deal([a], [T1, T2], others, { bounds: { 'transfer:T1': { sell: id } } }), ['T2 [a]'], String(id));
  // 流水自己写着 M1，T2 的收款写着别的：宁可归给没有收款的 T1。
  const marked = [order(1, '780', { main: 'M1' }), order(2, '780', { main: 'M2' })];
  assert.deepEqual(deal([pay('a', [T1, T2], { main: 'M1' }), late('M2')], [T1, T2], marked), ['T1 [a]']);
  assert.deepEqual(deal([pay('a', [T1, T2], { main: 'M1' }), late('M1')], [T1, T2], marked), ['T2 [a]']);
  // 换好以后：两边都没有流水的票去掉，空着的票归到流水就算一张；要找的值按新归的重新定。
  const [ticket, ...rest] = dealt([a, late('')], [T1, T2], one);
  assert.deepEqual([ticket.identity, ticket.keys.map(({ counts }) => counts.join('+')), rest.length], ['transfer:T2', ['sell+buy', 'sell', 'buy'], 0]);
  // 从空票换来的，只能配给哪张也跟着定。
  assert.deepEqual(dealt([a], [T1, T2], one, { 'transfer:T2': { sell: 1 } }).map(({ identity, bound }) => [identity, bound]), [['transfer:T2', 1]]);
});

test('要找的平盘单最早的交割日期都相同：另一边先到账的那张先挑', () => {
  const rows = [pay('a', [T1, T2]), pay('b', [T1, T2], { bill: 104 }), collect('c', [T1], { bill: 105 }), collect('d', [T2], { bill: 101 })];
  assert.deepEqual(deal(rows, [T1, T2], [order(1, '780'), order(2, '780')]), ['T1 [b]', 'T2 [a]']);
  assert.deepEqual(deal([...rows.slice(0, 3), collect('d', [T2], { bill: null })], [T1, T2], [order(1, '780'), order(2, '780')]), ['T1 [a]', 'T2 [b]'], '日期认不出的排最后');
});

test('一张平盘单的这一边只用得上一笔：同一个原值的第二笔不去填别的单，跟着已经归好的那一张；没有别的可填时才填', () => {
  const orders = [order(1, '780', { main: 'M1' }), order(2, '780')];
  const twice = [pay('a', [T1, T2], { main: 'M1' }), pay('b', [T1, T2], { main: 'M1' })];
  const later = pay('e', [T1, T2], { bill: 109 });
  assert.deepEqual(deal([...twice, later], [T1, T2], orders), ['T1 [a | b]', 'T2 [e]']);
  assert.deepEqual(deal(twice, [T1, T2], orders), ['T1 [a]', 'T2 [b]']);
  // 归好的那一张不一定单号在前：a 只对着 T2。
  assert.deepEqual(deal([pay('a', [T2], { main: 'M1' }), pay('b', [T1, T2], { main: 'M1', bill: 101 }), later], [T1, T2], orders), ['T1 [e]', 'T2 [a | b]']);
  // 规则指到的也一样。
  const ruled = [order(1, '780', { ref: 'k1' }), order(2, '780')];
  assert.deepEqual(deal([pay('a', [T1, T2], { ref: 'k1' }), pay('b', [T1, T2], { ref: 'k1' }), later], [T1, T2], ruled), ['T1 [a | b]', 'T2 [e]']);
});

test('写着别处的一笔：避开另一边另有指向的，把最急着填的让给别的；多出来的也避开', () => {
  const orders = [order(1, '780', { settle: 100 }), order(2, '790', { settle: 105 })];
  // a 写着的平盘单不在这里，归给交割日期晚的那张。
  const [a, b] = [pay('a', [O1, O2], { main: 'M9' }), pay('b', [O1, O2])];
  assert.deepEqual(deal([a, b], [O1, O2], orders), ['O1 [b]', 'O2 [a]']);
  // 已经不缺这一边的更靠后。
  assert.deepEqual(deal([a, b], [O1, O2], [order(1, '780', { settle: 100, need: false }), orders[1]]), ['O1 [a]', 'O2 [b]']);
  // T1、T2 的收款各写着别的，都避不开：照平常的先后。
  const marked = [order(1, '780', { main: 'M1' }), order(2, '780', { main: 'M2' })];
  const faced = (list) => list.map((row) => ({ ...row, orders: [T1.key, T2.key] }));
  assert.deepEqual(deal([...faced([a, b]), collect('c', [T1], { main: 'M1' }), collect('d', [T2], { main: 'M2' })], [T1, T2], marked), ['T1 [a]', 'T2 [b]']);
  // 两笔都写着 M9：T1 的日期更近，但它的收款写着 M1，都跟着 T2。
  const [near, far] = [order(1, '781', { main: 'M1', settle: 100 }), order(2, '782', { settle: 110 })];
  const rows = [pay('e', [T1]), pay('x', [T1, T2], { main: 'M9', bill: 101 }), pay('y', [T1, T2], { main: 'M9', bill: 101 }), collect('c', [T1], { main: 'M1', fee: '781' }), collect('d', [T2], { fee: '782' })];
  assert.deepEqual(deal(rows, [T1, T2], [near, far]), ['T1 [e]', 'T2 [x | y]']);
  assert.deepEqual(deal(rows.map((row) => ({ ...row, mainId: '' })), [T1, T2], [near, far]), ['T1 [e | y]', 'T2 [x]']);
});

test('流水比单少：空着的是后面那几张，不拆开已经般配的', () => {
  const gates = [T1, T2, T3];
  const [a, b] = [pay('a', gates, { main: 'M2' }), pay('b', gates)];
  const orders = [order(1, '780', { main: 'M1' }), order(2, '780', { main: 'M2' })];
  assert.deepEqual(deal([a, b, collect('c', [T3], { main: 'M2' })], gates, orders), ['T1 [b]', 'T3 [a]']);
  assert.deepEqual(deal([a, b, collect('c', [T2]), collect('d', [T3])], gates, orders), ['T2 [a]', 'T3 [b]']);
});

test('多出来的一行：指到哪张就与那张的一起，只认一行；都没有指到的，归给交割日期离它最近的那张', () => {
  const orders = [order(1, '780', { main: 'M1', settle: 100 }), order(2, '790', { main: 'M2', settle: 120 })];
  const to = [O1, O2];
  assert.deepEqual(deal([pay('a', to, { main: 'M1' }), pay('b', to, { main: 'M2' }), pay('c', to, { main: 'M2', bill: 101 })], to, orders), ['O1 [a]', 'O2 [b | c]']);
  assert.deepEqual(deal([pay('a', to, { bill: 100 }), pay('b', to, { bill: 119 }), pay('c', to, { bill: 121 })], to, orders), ['O1 [a]', 'O2 [b | c]']);
  assert.deepEqual(deal([pay('a', to, { bill: 100 }), pay('b', to, { bill: 102 }), pay('c', to, { bill: 121 })], to, orders), ['O1 [a]', 'O2 [b | c]'], '一张归一行，先后在前的先定');
  assert.deepEqual(deal([pay('a', to, { bill: 100 }), pay('b', to, { bill: 119 }), pay('c', to, { bill: null })], to, orders), ['O1 [a | c]', 'O2 [b]'], '日期认不出的归给最前面的');
});

test('几行合成一笔的：原主对账ID 看填了的，规则要每一行都指到同一张；另一边那一笔只要有一行指着别的，就排在没有指到什么的后面', () => {
  const orders = [order(1, '780', { main: 'M1', ref: 'k1' }), order(2, '790', { main: 'M2', ref: 'k2' })];
  const to = [O1, O2];
  const two = (name, first, second, more = {}) => [['1', '40', first], ['2', '60', second]].map(([no, amt, marks]) => pay(`${name}${no}`, to, { amt, fee: amt, reconId: `R-${name}`, merged: true, ...marks, ...more }));
  const kept = ['O1 [a1+a2]', 'O2 [b]'];
  const moved = ['O1 [b]', 'O2 [a1+a2]'];
  // 没有共同指到一张的，当作写着别处，让到后面。
  for (const [name, first, second, wanted] of [['都写着 M1', { main: 'M1' }, { main: 'M1' }, kept], ['都写着 M2', { main: 'M2' }, { main: 'M2' }, moved], ['有一行没写', { main: 'M1' }, {}, kept], ['两行写的不同', { main: 'M1' }, { main: 'M2' }, moved], ['两行写的不同，倒过来', { main: 'M2' }, { main: 'M1' }, moved],
    ['规则都指到 O1 那张', { ref: 'k1' }, { ref: 'k1' }, kept], ['规则都指到 O2 那张', { ref: 'k2' }, { ref: 'k2' }, moved], ['有一行没有指到', { ref: 'k1' }, {}, moved]]) {
    assert.deepEqual(deal([...two('a', first, second), pay('b', to)], to, orders), wanted, name);
  }
  // 第一行指到两张，第二行只指到 O2 那张：共同的是 O2。
  const both = two('a', { ref: 'k1' }, { ref: 'k2' });
  both[0].rule = { ...both[0].rule, refs: ['k1', 'k2'] };
  assert.deepEqual(deal([...both, pay('b', to)], to, orders), moved);

  // 两张调拨单的四个值相同，付款 a 指到哪张都行：避开收款已经写着别的那张。
  const into = (name, first, second) => [['1', '300', first], ['2', '480', second]].map(([no, amt, marks]) => collect(`${name}${no}`, [T1], { amt, fee: amt, reconId: `R-${name}`, merged: true, ...marks }));
  const same = [order(1, '780', { main: 'M1', ref: 'k1' })];
  for (const marks of [{ main: 'M1' }, { ref: 'k1' }]) {
    const other = marks.main ? { main: 'M9' } : { ref: 'k9' };
    const rows = (first) => [pay('a', [T1, T2], marks), pay('b', [T1, T2]), ...into('c', first, {}), collect('d', [T2])];
    assert.deepEqual([deal(rows({}), [T1, T2], same), deal(rows(other), [T1, T2], same)], [['T1 [a]', 'T2 [b]'], ['T1 [b]', 'T2 [a]']], JSON.stringify(marks));
  }
});

test('网关单另一边只有币种、或什么都没有的：币种相同的、任何币种的平盘单都算它要找的；两边都有流水的，与流水、与网关单相同的都算', () => {
  const [half, none] = [gateway('outbound:O4', USD('100'), HKD(null)), gateway('outbound:O6', USD('100'), null)];
  const euro = { ...order(1, '780', { main: 'M1' }), buy: { cur: 'EUR', raw: 'EUR', amt: '91' } };
  const [a, b] = [pay('a', [half, none], { main: 'M1' }), pay('b', [half, none])];
  assert.deepEqual(deal([a, b], [half, none], [euro]), ['O4 [b]', 'O6 [a]'], 'O4 的另一边是 HKD，不找 EUR 的');
  assert.deepEqual(deal([a, b], [half, none], [order(1, '780', { main: 'M1' })]), ['O4 [a]', 'O6 [b]']);
  const other = gateway('outbound:O5', USD('100'), { cur: 'EUR', amt: null });
  assert.deepEqual(deal([pay('a', [half, other], { main: 'M1' }), pay('b', [half, other])], [half, other], [euro]), ['O4 [b]', 'O5 [a]']);
  // T1 的收款带 1 元手续费：781 的、780 的都是 T1 要找的。
  const rows = (main) => [pay('a', [T1, T2]), pay('b', [T1, T2], { main }), collect('c', [T1], { fee: '781' }), collect('d', [T2])];
  for (const buy of ['781', '780']) assert.deepEqual(deal(rows('M1'), [T1, T2], [order(1, buy, { main: 'M1' })]), ['T1 [b]', 'T2 [a]'], buy);
});

test('一笔对一张的取法：对着的少的先定，再按先后，每一笔取还能让别的都有着落的第一张', () => {
  // a、b、c 都对着 O1：O3 只有 a 能去，b 在前，取 O1。
  assert.deepEqual(deal([pay('a', [O1, O3]), pay('b', [O1, O2]), pay('c', [O1, O2])], [O1, O2, O3], []), ['O1 [b]', 'O2 [c]', 'O3 [a]']);
});

test('归给它以后，别的单就没有流水了的，不归：几张单都要有一行', () => {
  // b 只对着 O1；a 指到 O1，归过去的话 b 没有地方，O2 也没有流水。
  const orders = [order(1, '780', { main: 'M1' }), order(2, '790', { main: 'M2' })];
  assert.deepEqual(deal([pay('a', [O1, O2], { main: 'M1' }), pay('b', [O1])], [O1, O2], orders), ['O1 [b]', 'O2 [a]']);
  assert.deepEqual(deal([pay('a', [O1, O2], { main: 'M1' }), pay('b', [O1]), pay('c', [O2, O3]), pay('d', [O3])], [O1, O2, O3], [...orders, order(3, '770')]), ['O1 [a | b]', 'O2 [c]', 'O3 [d]'], 'O2 另有一行时就归得过去');
});

test('规则指到几张平盘单的：占哪一张按平盘单先后，不看规则里写的先后；多出来的一笔，指到的随便哪张已经归好了一张票，就跟着那张票', () => {
  const orders = [order(1, '780', { ref: 'a' }), order(2, '780', { ref: 'b' })];
  const by = (id, ...refs) => pay(id, [T1, T2], { rule: { refs, single: refs.length === 1, lateDays: 14, earlyDays: 14 } });
  // 1 先占了平盘单 1，2 再来就不算指到它，3 占平盘单 2。
  for (const refs of [['a', 'b'], ['b', 'a']]) assert.deepEqual(deal([by(1, ...refs), by(2, 'a'), by(3, 'b')], [T1, T2], orders), ['T1 [1 | 2]', 'T2 [3]'], refs.join());
  // 3 两张都指得到，两张都已经归好：跟着先后在前的那张票。
  for (const refs of [['a', 'b'], ['b', 'a']]) assert.deepEqual(deal([by(1, 'b'), by(2, 'a'), by(3, ...refs)], [T1, T2], orders), ['T1 [1 | 3]', 'T2 [2]'], refs.join());
});

test('一笔写着的原主对账ID 指得到的，不看它的规则指到谁：按规则归走了，配对时还是会被原主对账ID 拉去给别的', () => {
  const orders = [order(1, '780', { ref: 'a' }), order(2, '780', { main: 'M2' })];
  const rows = [pay(1, [T1, T2], { main: 'M2', ref: 'a' }), pay(2, [T1, T2]), collect(3, [T1], { ref: 'a' })];
  // T1 的收款指着平盘单 1：1 的规则也指着它，但 1 是平盘单 2 的。
  assert.deepEqual(deal(rows, [T1, T2], orders), ['T1 [2]', 'T2 [1]']);
  // 原值指不到的，照样看规则；另一边那一笔也一样。
  assert.deepEqual(deal([{ ...rows[0], mainId: 'M9' }, ...rows.slice(1)], [T1, T2], orders), ['T1 [1]', 'T2 [2]']);
  assert.deepEqual(deal([pay(1, [T1, T2], { ref: 'a' }), pay(2, [T1, T2]), collect(3, [T1], { ref: 'a', main: 'M9' })], [T1, T2], orders), ['T1 [1]', 'T2 [2]']);
});

test('怎么换，流水都一行不多、一行不少：合并的几行对着的单不同，同组里另有几张单共用流水', () => {
  const orders = [order(1, '780'), order(2, '780'), order(3, '780')];
  const part = (id, fee, to) => pay(id, to, { amt: fee, fee, merged: true, reconId: 'R9' });
  // 4+5 归给了 T2，第一行没有对着它。
  assert.deepEqual(deal([part(4, '60', [T1]), part(5, '40', [T1, T2]), pay(1, [T1, T3], { bill: 30 })], [T1, T2, T3], orders), ['T1 [1]', 'T2 [4+5]']);
  assert.deepEqual(deal([part(4, '60', [T1]), part(5, '40', [T2]), pay(1, [T1, T2])], [T1, T2], orders), ['T1 [1]', 'T2 [4+5]']);
  // 随便造的归笔数据，不经对照：换以前归出去的每一行，换以后都还在，只在一处。
  const rowsOf = (tickets) => tickets.flatMap(({ units }) => ['sell', 'buy'].flatMap((side) => (units[side] ? units[side].alts.flatMap(({ rows }) => rows.map(({ id }) => id)) : []))).sort((left, right) => left - right);
  let swapped = 0;
  for (let seed = 1; seed <= 3000; seed += 1) {
    const bundled = bundle(randomBundleInput(seed));
    if (!bundled.pools.length) continue;
    const before = rowsOf(bundled.tickets);
    assert.deepEqual(rowsOf(dealPools(bundled, [])), before, `种子 ${seed}`);
    swapped += 1;
  }
  assert.ok(swapped > 200, `有得换的只有 ${swapped} 组`);
});

test('四个值相同的平盘单有十几万张时也能归', () => {
  const orders = Array.from({ length: 140000 }, (_item, index) => order(index + 1, '780', { ref: 'x' }));
  assert.equal(dealt([pay('a', [O1, O2], { ref: 'x' }), pay('b', [O1, O2])], [O1, { ...O2, buy: HKD('780') }], orders).length, 2);
});

test('随机数据：谁归给谁都与对照实现推演的相同，打乱先后结果不变，各种情形都走到', () => {
  const coverage = createCoverage();
  const textOf = (tickets) => canonicalBundle({ tickets, blocks: [], pools: [], blocked: [] }).tickets;
  let changed = 0;
  for (let seed = 1; seed <= 700; seed += 1) {
    const input = randomMatchInput(seed, false);
    coverage.note(input);
    const { int } = randomizer(seed);
    const shuffled = (list) => list.map((item) => [int(1000), item]).sort(([left], [right]) => left - right).map(([, item]) => item);
    const [mine, mixed, wanted] = [structuredClone(input), structuredClone(input), structuredClone(input)];
    // 一个 pool 里的票是归笔时按单号排好的，不打乱；各个 pool 仍是先卖出、后买入。
    const pools = shuffled(mixed.pools).sort((left, right) => (left.side === right.side ? 0 : left.side === 'sell' ? -1 : 1)).map(({ side, tickets, facing }) => ({ side, tickets, facing: new Map(shuffled([...facing]).map(([piece, to]) => [piece, shuffled(to)])) }));
    const expected = textOf(referenceDeal(wanted, wanted.orders));
    assert.deepEqual(textOf(dealPools(mine, mine.orders)), expected, `种子 ${seed}`);
    assert.deepEqual(textOf(dealPools({ tickets: shuffled(mixed.tickets), pools }, shuffled(mixed.orders))), expected, `种子 ${seed}：打乱先后`);
    if (JSON.stringify(textOf(input.tickets)) !== JSON.stringify(expected)) changed += 1;
  }
  assert.ok(changed > 200, `换过的只有 ${changed} 组`);
  assert.deepEqual(coverage.missing(), []);
});
