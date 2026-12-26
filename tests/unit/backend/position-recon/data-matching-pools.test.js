'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = '../../../../src/backend/position-recon/data-matching';
const { bundle } = require(`${BASE}/bundles`);
const { dealPools } = require(`${BASE}/pools`);
const { referenceDeal, canonicalBundle } = require('../../../helpers/position-match-reference');
const { randomizer } = require('../../../helpers/position-fund-random');
const { randomMatchInput, createCoverage } = require('../../../helpers/position-match-random');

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
const [T1, T2] = [gateway('transfer:T1', USD('100'), HKD('780')), gateway('transfer:T2', USD('100'), HKD('780'))];

// 归完再换，写成「单号 [各笔]」；流水、网关单、平盘单倒过来给，结果须相同。bound：{ 网关单标识: 平盘单 id }。
function deal(rows, gateways, orders, { side = 'sell', bound = {} } = {}) {
  const run = (list, gates, targets) => {
    const { tickets, pools } = bundle({ rows: list, orders: gates });
    for (const ticket of tickets) ticket.bound = bound[ticket.identity] ?? null;
    dealPools(pools, targets);
    return tickets.filter(({ units }) => units[side]).map(({ identity, units }) => `${identity.split(':')[1]} [${units[side].alts.map(({ rows: inside }) => inside.map(({ id }) => id).join('+')).join(' | ')}]`).sort();
  };
  const result = run(rows, gateways, orders);
  assert.deepEqual(run([...rows].reverse(), [...gateways].reverse(), [...orders].reverse()), result, '与先后无关');
  return result;
}

test('几行同额的流水对着几张单：原主对账ID 指到谁的平盘单就归给谁，不按先后', () => {
  const orders = [order(1, '780', { main: 'M1' }), order(2, '790', { main: 'M2' })];
  assert.deepEqual(deal([pay('a', [O1, O2]), pay('b', [O1, O2])], [O1, O2], orders), ['O1 [a]', 'O2 [b]'], '都没有原值：按先后');
  assert.deepEqual(deal([pay('a', [O1, O2], { main: 'M2' }), pay('b', [O1, O2], { main: 'M1' })], [O1, O2], orders), ['O1 [b]', 'O2 [a]']);
  assert.deepEqual(deal([pay('a', [O1, O2]), pay('b', [O1, O2], { main: 'M1' })], [O1, O2], orders), ['O1 [b]', 'O2 [a]'], '只有一行有原值，别的让开');
  // 原值指到的平盘单，币种金额与这张单对不上的不算。
  assert.deepEqual(deal([pay('a', [O1, O2], { main: 'M9' }), pay('b', [O1, O2])], [O1, O2], [...orders, order(9, '795', { main: 'M9' })]), ['O1 [a]', 'O2 [b]']);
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
  // T1 以前配给了 1，只看那一张。
  assert.deepEqual(deal([rows[0], rows[1]], [T1, T2], orders, { bound: { 'transfer:T1': 2 } }), ['T1 [a]', 'T2 [b]']);
  assert.deepEqual(deal([rows[0], rows[1]], [T1, T2], orders, { bound: { 'transfer:T1': 1 } }), ['T1 [b]', 'T2 [a]']);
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
  for (const [name, first, second, wanted] of [['都写着 M2', { main: 'M2' }, { main: 'M2' }, moved], ['有一行没写', { main: 'M2' }, {}, moved], ['两行写的不同', { main: 'M2' }, { main: 'M1' }, kept],
    ['规则都指到 O2 那张', { ref: 'k2' }, { ref: 'k2' }, moved], ['有一行没有指到', { ref: 'k2' }, {}, kept]]) {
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

test('随机数据：谁归给谁都与对照实现推演的相同，打乱先后结果不变，各种情形都走到', () => {
  const coverage = createCoverage();
  const textOf = ({ tickets }) => canonicalBundle({ tickets, blocks: [], pools: [], blocked: [] });
  let changed = 0;
  for (let seed = 1; seed <= 700; seed += 1) {
    const input = randomMatchInput(seed, false);
    coverage.note(input);
    const { int } = randomizer(seed);
    const shuffled = (list) => list.map((item) => [int(1000), item]).sort(([left], [right]) => left - right).map(([, item]) => item);
    const [mine, mixed, expected] = [structuredClone(input), structuredClone(input), structuredClone(input)];
    dealPools(mine.pools, mine.orders);
    dealPools(mixed.pools.map(({ facing, ...pool }) => ({ ...pool, facing: new Map(shuffled([...facing])) })), shuffled(mixed.orders));
    referenceDeal(expected.pools, expected.orders);
    assert.deepEqual(textOf(mine), textOf(expected), `种子 ${seed}`);
    assert.deepEqual(textOf(mixed), textOf(expected), `种子 ${seed}：打乱先后`);
    if (JSON.stringify(textOf(input)) !== JSON.stringify(textOf(expected))) changed += 1;
  }
  assert.ok(changed > 200, `换过的只有 ${changed} 组`);
  assert.deepEqual(coverage.missing(), []);
});
