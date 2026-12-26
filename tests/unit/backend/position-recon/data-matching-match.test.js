'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = '../../../../src/backend/position-recon/data-matching';
const { matchGroup } = require(`${BASE}/match`);
const { dayNumber } = require(`${BASE}/dates`);
const { defaultProfile, normalizeProfile } = require(`${BASE}/config`);
const { sumIdentity } = require(`${BASE}/identities`);
const { randomizer } = require('../../../helpers/position-fund-random');
const { randomMatchInput, createCoverage } = require('../../../helpers/position-match-random');

// 平盘单都是卖出 CNY、买入 USD，没有写的是 700 / 100，只给交割日期；流水只给 BillDate。按默认配置，相差几天就是两个日期相减，同一天是精准。
const CUR = { sell: 'CNY', buy: 'USD' };
const money = (side, amt) => (amt === null ? null : { cur: CUR[side], amt });
const order = (id, settle, { sell = '700', buy = '100', ...more } = {}) => ({ id, no: `SO-${id}`, sell: { cur: 'CNY', raw: 'CNY', amt: sell }, buy: { cur: 'USD', raw: 'USD', amt: buy },
  days: { settle, bill: null, trade: null, create: null, sellValue: null, buyValue: null }, need: { sell: true, buy: true }, holders: { sell: [], buy: [] }, mainId: '', pointed: { sell: false, buy: false }, refs: [], ...more });

// 一笔流水。days 只写一个日期的是一行，行的 id 同票；否则写成几个可选的，每个是几行 [行 id, BillDate, 其他]。row 是每一行都有的。
const unitOf = (id, side, amt, days, row = {}) => ({ side, cur: CUR[side], amt, alts: (Array.isArray(days) ? days : [[[id, days]]]).map((rows) => ({
  rows: rows.map(([rowId, bill, own]) => ({ id: rowId, bizId: `B${rowId}`, side, cur: CUR[side], raw: CUR[side], bill, value: null, mainId: '', rule: null, ...row, ...own })) })) });
const keyOf = (sell, buy, ...counts) => ({ sell: money('sell', sell), buy: money('buy', buy), counts });
const gatewayOf = (kind, no, sell, buy) => ({ key: `${kind}:${no}`, kind, no, transfer: kind === 'transfer', sell: money('sell', sell), buy: money('buy', buy) });
const ticketOf = (id, kind, units, keys, more) => ({ id, identity: kind && `${kind}:G${id}`, transfer: kind === 'transfer', orders: kind ? [gatewayOf(kind, `G${id}`, '700', '100')] : [],
  units: { sell: null, buy: null, ...units }, keys, choices: [], otherCur: '', bound: null, ...more });
// 只有一边有流水的票：sell、buy 是要找的平盘单的两边，另一边不知道的写 null（没有网关单的都不知道）。
const oneSided = (kind, side) => (id, days, { sell = '700', buy = '100', row, ...more } = {}) => {
  const four = { sell, buy, ...(kind ? {} : { [side === 'sell' ? 'buy' : 'sell']: null }) };
  return ticketOf(id, kind, { [side]: unitOf(id, side, four[side], days, row) }, [keyOf(four.sell, four.buy, side)], more);
};
const [pay, collect] = [oneSided('outbound', 'sell'), oneSided('inbound', 'buy')]; // 出账、入账
const [transferOut, transferIn] = [oneSided('transfer', 'sell'), oneSided('transfer', 'buy')]; // 调拨单，只有付款（收款）流水
const [looseOut, looseIn] = [oneSided('', 'sell'), oneSided('', 'buy')]; // 没有网关单的付款、收款
// 两边都有流水的调拨单，收款那一行的 id 加 100。paid、got 是两边流水的含费金额，网关单是 700 / 100。
const transfer = (id, paidOn, gotOn, { paid = '700', got = '100' } = {}) => ticketOf(id, 'transfer', { sell: unitOf(id, 'sell', paid, paidOn), buy: unitOf(id + 100, 'buy', got, gotOn) },
  [keyOf(paid, got, 'sell', 'buy'), keyOf(paid, '100', 'sell'), keyOf('700', got, 'buy')]);
// 一行付款对着几张出账单 [单号, 买入金额]，分不出是哪张。
const choice = (id, day, gateways, row) => ({ ...ticketOf(id, '', { sell: unitOf(id, 'sell', '700', day, row) }, []), orders: gateways.map(([no, buy]) => gatewayOf('outbound', no, '700', buy)),
  choices: [...new Set(gateways.map(([, buy]) => buy))].map((buy) => keyOf('700', buy, 'sell')) });
// 按合计配的几张单的标识。
const totalId = (kind, ...ids) => sumIdentity(ids.map((id) => `${kind}:G${id}`));
// 一笔付款抵几张单，票的 id 是 11、12（付款那一行是 10），或另给。每张写成 [卖出, 买入, 自己那笔收款的日期, 绑定]，后两项没有的不写。fee 是付款的含费金额，不写就正好等于几张单的合计。
function block(day, members, { fee, kind = 'transfer', row, ids = [11, 12] } = {}) {
  const sumOf = (at) => String(members.reduce((sum, member) => sum + Number(member[at]), 0));
  const paid = unitOf(Math.min(...ids) - 1, 'sell', fee ?? sumOf(0), day, row);
  const tickets = members.map(([sell, buy, got = null, bound = null], at) => ticketOf(ids[at], kind, got === null ? {} : { buy: unitOf(ids[at], 'buy', buy, got) }, [keyOf(sell, buy, 'sell', ...(got === null ? [] : ['buy']))], { bound }));
  const got = tickets.every(({ units }) => units.buy) ? { side: 'buy', cur: 'USD', amt: sumOf(1), alts: [{ rows: tickets.flatMap(({ units }) => units.buy.alts[0].rows) }] } : null;
  const total = { identity: totalId(kind, ...tickets.map(({ id }) => id)), transfer: false, orders: tickets.flatMap((item) => item.orders), units: { sell: paid, buy: got },
    keys: [keyOf(paid.amt, sumOf(1), 'sell', ...(got ? ['buy'] : []))], choices: [], otherCur: '', rest: got ? [] : tickets.map(({ units }) => units.buy).filter(Boolean) };
  return { id: Math.min(...ids), tickets, shared: [{ side: 'sell', unit: paid, members: tickets.map((_ticket, at) => at) }], split: paid.amt === sumOf(0), total };
}

// 每次都把平盘单、票倒过来再跑一遍，结果须相同。
function run(orders, tickets, { profile = {}, blocks = [], shadows = [], vetoes = [] } = {}) {
  const input = { profile: { ...defaultProfile(), ...profile }, orders, tickets, blocks, shadows, vetoes, withTrace: true };
  const result = matchGroup(input);
  const { pairs, ambiguous } = matchGroup({ ...input, orders: [...orders].reverse(), tickets: [...tickets].reverse(), blocks: [...blocks].reverse() });
  assert.deepEqual([pairs, ambiguous], [result.pairs, result.ambiguous], '与平盘单、票的先后无关');
  return result;
}
// 配上的写成「平盘单 哪一边 票 命中 相差天数」，同一张平盘单买入在前。
const show = ({ order: id, side, ticket, exact, gap }) => `${id} ${side === 'sell' ? '卖' : '买'} ${ticket} ${exact ? '精准' : '模糊'} ${gap}`;
const match = (...input) => run(...input).pairs.map(show);

// —— 日期、分轮 ——

test('两张同样金额的单：几天以内的先配，拖了很久才付的那张留着不配', () => {
  // SO-1 交割 12-01，拖到 12-21 才付；SO-2 交割 12-10，12-11 正常付。
  const orders = [order(1, dayNumber('2026-12-01')), order(2, dayNumber('2026-12-10'))];
  const tickets = [pay(11, dayNumber('2026-12-11')), pay(12, dayNumber('2026-12-21'))];
  assert.deepEqual(match(orders, tickets), ['2 卖 11 模糊 1']);
  // 不先配近的，两张都配得上，却都配错。
  assert.deepEqual(match(orders, tickets, { profile: { nearDays: 14 } }), ['1 卖 11 模糊 10', '2 卖 12 模糊 11']);
});

test('三种先后设置：晚几天、早几天各在第几轮配上，超过 14 天的不配', () => {
  const roundOf = (gap, profile) => run([order(1, 100)], [pay(11, 100 + gap)], { profile }).trace[0]?.round ?? '不配';
  const gaps = [0, 1, 7, 8, 14, 15, -1, -7, -8, -14, -15];
  const rounds = (direction) => gaps.map((gap) => roundOf(gap, { direction }));
  assert.deepEqual(rounds('late'), [0, 0, 0, 1, 1, '不配', 2, 2, 3, 3, '不配']);
  assert.deepEqual(rounds('early'), [0, 2, 2, 3, 3, '不配', 0, 0, 1, 1, '不配']);
  assert.deepEqual(rounds('either'), [0, 0, 0, 1, 1, '不配', 0, 0, 1, 1, '不配']);
  assert.deepEqual([2, 3, 4].map((gap) => roundOf(gap, { nearDays: 3 })), [0, 0, 1]);
  // 精准的不看远近、先后，总在第一轮。
  const { dates } = normalizeProfile({ dates: { sell: { exact: { bill: { relation: 'either', lateDays: 20, earlyDays: 20 } } } } });
  assert.deepEqual([20, -20, 21].map((gap) => roundOf(gap, { dates })), [0, 0, '不配']);
  // 一张单，早 3 天、晚 10 天各有一笔。
  const chosen = (direction) => match([order(1, 100)], [pay(11, 97), pay(12, 110)], { profile: { direction } })[0];
  assert.deepEqual(['late', 'early', 'either'].map(chosen), ['1 卖 12 模糊 10', '1 卖 11 模糊 -3', '1 卖 11 模糊 -3']);
});

test('前一轮配上的，后一轮不再拆', () => {
  // 第一轮只有 1 与 11（7 天）；2 要的也是 11（12 天），与 12 差 15 天。
  const [orders, tickets] = [[order(1, 100), order(2, 95)], [pay(11, 107), pay(12, 110)]];
  assert.deepEqual(match(orders, tickets), ['1 卖 11 模糊 7']);
  assert.deepEqual(match(orders, tickets, { profile: { nearDays: 14 } }), ['1 卖 12 模糊 10', '2 卖 11 模糊 12'], '同在一轮里的一起求');
});

test('同样的金额付了两次：只配一笔，差得少的先，一样的取靠前的', () => {
  assert.deepEqual(match([order(1, 100)], [pay(11, 103), pay(12, 101)]), ['1 卖 12 模糊 1']);
  assert.deepEqual(match([order(1, 100)], [pay(11, 101), pay(12, 101)]), ['1 卖 11 模糊 1']);
  assert.deepEqual(match([order(1, 100), order(2, 100)], [pay(11, 101)]), ['1 卖 11 模糊 1'], '反过来，一笔流水只配一张单');
});

test('几张单、几笔流水交叉时求整体最优：精准的多，配上的多，合计天数少，原币种写法相同，单号靠前', () => {
  assert.deepEqual(match([order(1, 100), order(2, 101)], [pay(11, 101), pay(12, 102)]), ['1 卖 12 模糊 2', '2 卖 11 精准 0'], '两种配法都是两条边、共 2 天');
  // 1 与 11、2 与 12 都在 7 天以内，但为了 2 与 11 同一天，这一轮只配一条；1 与 12 差 8 天，下一轮配上。
  assert.deepEqual(match([order(1, 100), order(2, 101)], [pay(11, 101), pay(12, 108)]), ['1 卖 12 模糊 8', '2 卖 11 精准 0']);
  // 离 11 最近的是 2（1 天），给了 2，1 在 7 天以内就没有了。
  assert.deepEqual(match([order(1, 100), order(2, 103)], [pay(11, 104), pay(12, 110)]), ['1 卖 11 模糊 4', '2 卖 12 模糊 7']);
  // 离 11 最近的是 2（早 1 天），给了 2，1 与 12 差 5 天，合计 6 天。
  const either = { profile: { direction: 'either' } };
  assert.deepEqual(match([order(1, 100), order(2, 103)], [pay(11, 102), pay(12, 105)], either), ['1 卖 11 模糊 2', '2 卖 12 模糊 2']);
  const cnh = { row: { raw: 'CNH' } };
  const orders = [{ ...order(1, 100), sell: { cur: 'CNY', raw: 'CNH', amt: '700' } }];
  assert.deepEqual(match(orders, [pay(11, 101), pay(12, 101, cnh)]), ['1 卖 12 模糊 1']);
  assert.deepEqual(match(orders, [pay(11, 101), pay(12, 102, cnh)]), ['1 卖 11 模糊 1'], '差得少比写法相同要紧');
  assert.deepEqual(match([order(1, 100), order(2, 102)], [pay(11, 101)], either), ['1 卖 11 模糊 1'], '晚 1 天与早 1 天一样好');
});

test('金额、币种、这一边要不要配', () => {
  assert.deepEqual(match([order(1, 100)], [pay(11, 100, { buy: '101' }), pay(12, 100, { sell: '701' })]), [], '四个值都要相同');
  assert.deepEqual(match([{ ...order(1, 100), buy: { cur: 'HKD', raw: 'HKD', amt: '100' } }], [pay(11, 100)]), []);
  assert.deepEqual(match([order(1, 100, { need: { sell: false, buy: true } })], [pay(11, 100), looseOut(12, 100), collect(13, 100)]), ['1 买 13 精准 0']);
  assert.deepEqual(match([order(1, 100, { buy: null })], [pay(11, 100), looseIn(12, 100)]), [], '平盘单的金额不能用');
  assert.deepEqual(match([order(1, 100, { buy: null })], [looseOut(12, 100)]), ['1 卖 12 精准 0'], '另一边能用的照样配');
});

test('几行里只认一行的取最好的一行；几行合成一笔的，每一行都要在范围内，按最晚的算', () => {
  const used = (pieces, direction = 'late') => run([order(1, 100)], [pay(11, pieces)], { profile: { direction } }).pairs.map(({ rows, exact, gap }) => `${rows.join('+')} ${exact ? '精准' : '模糊'} ${gap}`)[0];
  assert.equal(used([[[31, 103]], [[33, 101]], [[32, 101]]]), '32 模糊 1', '同一天的取 BizId 最小的');
  assert.equal(used([[[31, 101]], [[32, 100]]]), '32 精准 0');
  assert.equal(used([[[31, 99]], [[32, 104]]]), '32 模糊 4', '先要晚的');
  assert.equal(used([[[31, 99]], [[32, 104]]], 'either'), '31 模糊 -1');
  assert.equal(used([[[31, 100], [32, 103]]]), '31+32 模糊 3');
  assert.equal(used([[[31, 100], [32, 100]]]), '31+32 精准 0');
  assert.equal(used([[[31, 100], [32, 115]]]), undefined);
});

// —— 调拨单、占用者 ——

test('调拨单的两边只配给同一张平盘单：一边在这一轮范围内就算，另一边一并算上，超出范围的不算', () => {
  // 分开看，付款与 1、收款与 2 都是同一天。
  assert.deepEqual(match([order(1, 100), order(2, 105)], [transfer(11, 100, 105)]), ['1 买 11 模糊 5', '1 卖 11 精准 0']);
  // 收款差 10 天，不用等到下一轮：等的话付款就给了 12。
  assert.deepEqual(match([order(1, 100)], [transfer(11, 100, 110), pay(12, 100)]), ['1 买 11 模糊 10', '1 卖 11 精准 0']);
  // 收款差 15 天：只算付款。买入留着，别的网关单、没有网关单的都不能顶上；调拨单没有收款流水的，没有网关单的可以补上。
  const late = [transfer(11, 100, 115), collect(12, 101)];
  assert.deepEqual(match([order(1, 100)], late), ['1 卖 11 精准 0']);
  assert.deepEqual(match([order(1, 100)], [...late, looseIn(13, 103)]), ['1 卖 11 精准 0']);
  assert.deepEqual(match([order(1, 100)], [transferOut(11, 100), looseIn(13, 103)]), ['1 买 13 模糊 3', '1 卖 11 精准 0']);
});

test('调拨单只有一边有流水：平盘单的另一边不拿别的网关单来顶，没有网关单的流水可以补上', () => {
  const tickets = [transferOut(11, 100), transferIn(12, 101), collect(13, 101)];
  assert.deepEqual(match([order(1, 100)], tickets), ['1 卖 11 精准 0']);
  assert.deepEqual(match([order(1, 100)], [...tickets, looseIn(14, 103)]), ['1 买 14 模糊 3', '1 卖 11 精准 0']);
  // 一边已经给了出账单的，调拨单也不能来配另一边；入账单可以。
  assert.deepEqual(match([order(1, 100)], [pay(11, 100), transferIn(12, 110)]), ['1 卖 11 精准 0']);
  assert.deepEqual(match([order(1, 100)], [pay(11, 100), collect(12, 110)]), ['1 买 12 模糊 10', '1 卖 11 精准 0']);
});

test('买入那一边以前的批次配过：看当时是谁占着，决定谁能来配卖出', () => {
  const canPay = (...holders) => [transferOut, pay, looseOut].map((ticket) => match([order(1, 100, { need: { sell: true, buy: false }, holders: { sell: [], buy: holders } })], [ticket(11, 100)]).length > 0);
  assert.deepEqual(canPay('transfer:G9'), [false, false, true], '别的调拨单占着');
  assert.deepEqual(canPay('transfer:G11'), [true, false, true], '就是这张调拨单的另一边');
  assert.deepEqual(canPay('inbound:G9'), [false, true, true]);
  assert.deepEqual(canPay(), [true, true, true], '占着的流水没有网关单');
  assert.deepEqual(canPay('inbound:G9', 'transfer:G9'), [false, false, true], '人工归在一起的整组，里面有别的调拨单');
  assert.deepEqual(canPay('transfer:G11', 'transfer:G9'), [true, false, true], '人工归在一起的整组，里面有这张调拨单');
});

test('调拨单两边都有流水：先找两边都等于流水的平盘单，没有才退到只对一边；开始时就定下，不管那张能不能配', () => {
  // 收款手续费 1，到账 99，网关单写 100。
  const short = transfer(11, 100, 101, { got: '99' });
  const [asGateway, asFlow] = [order(1, 100), order(2, 100, { buy: '99' })];
  assert.deepEqual(match([asGateway], [short]), ['1 卖 11 精准 0'], '只有卖出对上，收款留着');
  assert.deepEqual(match([asGateway, asFlow], [short]), ['2 买 11 模糊 1', '2 卖 11 精准 0']);
  assert.deepEqual(match([asGateway, { ...asFlow, need: { sell: false, buy: false } }], [short]), []);
  assert.deepEqual(match([asGateway], [transfer(11, 100, 101, { paid: '701' })]), ['1 买 11 模糊 1'], '付款多了 1，只有买入对上');
});

test('调拨单两边都带手续费、没有两边都相等的平盘单：付款相等的、收款相等的一起比，不先认定是哪一边', () => {
  // 付款 701、收款 101，网关单 700 / 100。
  const both = transfer(11, 100, 100, { paid: '701', got: '101' });
  const [byPaid, byGot, whole] = [order(1, 100, { sell: '701' }), order(2, 100, { buy: '101' }), order(3, 100, { sell: '701', buy: '101' })];
  assert.deepEqual([match([byPaid], [both]), match([byGot], [both])], [['1 卖 11 精准 0'], ['2 买 11 精准 0']]);
  assert.deepEqual(match([byPaid, byGot], [both]), ['1 卖 11 精准 0'], '一样好的，取靠前的');
  // 原主对账ID 指着收款相等的那张：付款那边对得上一张，不会把它排除在外。
  for (const unit of Object.values(both.units)) for (const { rows: [row] } of unit.alts) row.mainId = 'M';
  assert.deepEqual(match([byPaid, { ...byGot, mainId: 'M' }], [both]), ['2 买 11 精准 0']);
  // 付款相等的那张差了 40 天，收款相等的照常按日期配。
  const plain = transfer(11, 100, 100, { paid: '701', got: '101' });
  assert.deepEqual(match([order(1, 60, { sell: '701' }), byGot], [plain]), ['2 买 11 精准 0']);
  assert.deepEqual(match([order(1, 98, { sell: '701' }), byGot], [plain]), ['2 买 11 精准 0'], '精准的在前');
  // 有两边都相等的，只看它：它自己配不了，也不退成只对一边。
  assert.deepEqual(match([byPaid, byGot, whole], [plain]), ['3 买 11 精准 0', '3 卖 11 精准 0']);
  assert.deepEqual(match([byPaid, byGot, { ...whole, need: { sell: false, buy: false } }], [plain]), []);
});

// —— 多对1 ——

const [ONE, TWO] = [['700', '100'], ['1400', '200']]; // 两张单，合计 2100 / 300
const [double, whole] = [{ sell: '1400', buy: '200' }, { sell: '2100', buy: '300' }];

test('一笔付款抵几张调拨单：每张单的四个值都有平盘单就逐张配，否则按合计找一张', () => {
  const orders = [order(1, 100), order(2, 100, double), order(3, 100, whole)];
  const both = [[...ONE, 101], [...TWO, 102]]; // 两张单各有自己的收款
  assert.deepEqual(match(orders, [], { blocks: [block(100, both)] }), ['1 买 11 模糊 1', '1 卖 11 精准 0', '2 买 12 模糊 2', '2 卖 12 精准 0']);
  assert.deepEqual(match([orders[0], orders[2]], [], { blocks: [block(100, both)] }), ['3 买 11 模糊 2', '3 卖 11 精准 0'], '没有 1400 / 200 的');
  // 付款多 7 块手续费，不等于两张单的合计：不能拆开，按 2107 / 300 找。
  assert.deepEqual(match([...orders, order(4, 100, { sell: '2107', buy: '300' })], [], { blocks: [block(100, both, { fee: '2107' })] }), ['4 买 11 模糊 2', '4 卖 11 精准 0']);
  assert.deepEqual(match(orders, [], { blocks: [block(100, both, { fee: '2107' })] }), []);
  // 两张单四个值相同，平盘单也要有两张；先取最好的一张。
  const twins = { blocks: [block(100, [ONE, ONE])] };
  assert.deepEqual(match([order(1, 100), order(3, 100, double)], [], twins), ['3 卖 11 精准 0']);
  for (const ids of [[11, 12], [12, 11]]) assert.deepEqual(match([order(1, 99), order(2, 100)], [], { blocks: [block(100, [ONE, ONE], { ids })] }), ['1 卖 11 模糊 1', '2 卖 12 精准 0'], '两种配法一样好：id 小的对 id 小的');
  assert.deepEqual(match([orders[2]], [], { blocks: [block(100, [ONE, TWO], { ids: [14, 15] }), block(100, [ONE, TWO])] }), ['3 卖 11 精准 0'], '几组抢一张：id 小的先');
});

test('多对1 要么整组配上，要么整组不配：几张单的日期要在同一轮里都够得着', () => {
  const orders = [order(1, 100), order(2, 92, double), order(3, 100, whole)]; // 与 2 差 8 天
  const blocks = [block(100, [ONE, TWO])];
  const { pairs, trace } = run(orders, [], { blocks });
  assert.deepEqual(pairs.map(show), ['1 卖 11 精准 0', '2 卖 12 模糊 8']);
  assert.deepEqual(trace.map(({ pass, round }) => [pass, round]), [['block', 1]]);
  assert.deepEqual(match(orders, [pay(21, 103)], { blocks }), ['1 卖 21 模糊 3'], '1 在前一轮配掉了：整组不配，也不改按合计找 3');
  assert.deepEqual(match([orders[0], order(2, 85, double), orders[2]], [], { blocks }), []);
  // 同一轮里先配多对1。
  assert.deepEqual(match([order(1, 101), order(2, 100, double)], [pay(21, 101)], { blocks: [block(102, [ONE, TWO])] }), ['1 卖 11 模糊 1', '2 卖 12 模糊 2']);
});

test('按合计配上的，几张单一起占着那张平盘单：别的调拨单、网关单不来顶它的另一边', () => {
  const blocks = [block(100, [ONE, TWO])];
  const rivals = [transferIn(21, 101, whole), collect(22, 101, whole)];
  const { pairs } = run([order(3, 100, whole)], rivals, { blocks });
  assert.deepEqual(pairs.map((pair) => [show(pair), pair.identity, pair.block]), [['3 卖 11 精准 0', 'sum:["transfer:G11","transfer:G12"]', 11]]);
  assert.deepEqual(match([order(3, 100, whole)], [...rivals, looseIn(23, 104, whole)], { blocks }), ['3 买 23 模糊 4', '3 卖 11 精准 0']);
  assert.deepEqual(match([order(3, 100, whole)], rivals, { blocks: [block(100, [ONE, TWO], { kind: 'outbound' })] }), ['3 买 22 模糊 1', '3 卖 11 精准 0'], '几张出账单的，入账单可以来配');
  // 平盘单的另一边已经有网关单的，也不能按合计配。
  const held = (...holders) => match([order(3, 100, { ...whole, need: { sell: true, buy: false }, holders: { sell: [], buy: holders } })], [], { blocks }).length;
  assert.deepEqual([held('transfer:G9'), held('inbound:G9'), held()], [0, 0, 1]);
});

// —— 原主对账ID ——

const marked = (mainId) => ({ row: { mainId } });

test('原主对账ID 相同的最先配，不看天数；四个值仍要相同', () => {
  const mine = order(1, 100, { mainId: 'M1' });
  const { pairs } = run([mine], [pay(11, 160, marked('M1')), pay(12, 100)]);
  assert.deepEqual(pairs.map((pair) => [show(pair), pair.step]), [['1 卖 11 模糊 60', 'origin']], '12 是同一天的，也让给 11');
  assert.deepEqual(match([mine], [pay(11, 100, marked('M1'))]), ['1 卖 11 精准 0']);
  assert.deepEqual(match([mine], [pay(11, null, marked('M1'))]), ['1 卖 11 模糊 null'], '日期认不出也配');
  assert.deepEqual(match([mine], [pay(11, null, marked('M1')), pay(12, 160, marked('M1'))]), ['1 卖 12 模糊 60'], '日期认得出的先');
  assert.deepEqual(match([mine], [pay(11, 100, { ...marked('M1'), buy: '101' })]), []);
  assert.deepEqual(match([order(1, 100)], [pay(11, 160)]), [], '都没有原值的不算相同');
  assert.deepEqual([160, 101].map((day) => match([mine], [pay(11, day, marked('M2'))])), [[], ['1 卖 11 模糊 1']], '原值不同的按日期配');
});

test('原主对账ID：一笔几行里填了的只有一个值才算，空着的行不算不同；几行里认一行的认相同的那行；调拨单另一边没有原值也行，有就要相同', () => {
  const mine = order(1, 100, { mainId: 'M1' });
  const several = (...mains) => match([mine], [pay(11, [mains.map((mainId, at) => [31 + at, 160 + at, { mainId }])])]);
  assert.deepEqual([several('M1', 'M1'), several('M1', ''), several('', 'M1'), several('', ''), several('M1', 'M2')], [['1 卖 11 模糊 61'], ['1 卖 11 模糊 61'], ['1 卖 11 模糊 61'], [], []]);
  const { pairs } = run([mine], [pay(11, [[[31, 100]], [[32, 160, { mainId: 'M1' }]]])]);
  assert.deepEqual(pairs.map(({ rows, gap }) => [rows, gap]), [[[32], 60]], '31 是同一天的，但原值相同的是 32');
  // 平盘单 2 没有能用的原值：几行里没有原值的那一行，也不能按这一步配给它。
  assert.deepEqual(match([order(2, 100), order(3, 100, { mainId: 'M3' })], [pay(11, [[[31, 160]], [[32, 160, { mainId: 'M1' }]]])]), []);
  const both = (paid, got) => match([mine], [transfer(11, [[[31, 160, { mainId: paid }]]], [[[32, 170, { mainId: got }]]])]);
  assert.deepEqual([both('M1', ''), both('', 'M1'), both('M1', 'M2'), both('', '')], [['1 买 11 模糊 70', '1 卖 11 模糊 60'], ['1 买 11 模糊 70', '1 卖 11 模糊 60'], [], []]);
  // 收款是两行，一行写着、一行空着：不挡付款那一边。
  const half = (first, second) => match([mine], [transfer(11, [[[31, 160, { mainId: 'M1' }]]], [[[32, 170, { mainId: first }], [33, 171, { mainId: second }]]])]);
  assert.deepEqual([half('M1', ''), half('M1', 'M2')], [['1 买 11 模糊 71', '1 卖 11 模糊 60'], []]);
});

test('原主对账ID：只比一边的不受那两条限制', () => {
  // 同一个订单号的两张，买入不同；12 的四个值与 1 相同，只是超出了日期范围。
  const orders = [order(1, 100, { mainId: 'M1' }), order(2, 100, { mainId: 'M1', buy: '101' })];
  assert.deepEqual(match(orders, [looseOut(11, 160, marked('M1')), pay(12, 160)]), ['1 卖 11 模糊 60']);
});

test('多对1 的整组只按同一个原主对账ID 配：几张单各有各的原值，不能凑成一组', () => {
  // 两张单的收款各有原值，共用的付款没有；都晚了 20 天，按日期配不上。mains：每张单收款那一笔的原值，几个的是几行里只认一行。
  const give = (...mains) => { const item = block(120, [[...ONE, 120], [...TWO, 120]]);
    item.tickets.forEach(({ units: { buy } }, at) => { const [{ rows: [row] }] = buy.alts; buy.alts = mains[at].map((mainId, index) => ({ rows: [{ ...row, id: 31 + 10 * at + index, bizId: `B${31 + 10 * at + index}`, mainId }] })); });
    return { blocks: [item] }; };
  const orders = (first, second) => [order(1, 100, { mainId: first }), order(2, 100, { ...double, mainId: second })];
  assert.deepEqual(match(orders('M1', 'M2'), [], give(['M1'], ['M2'])), []);
  const both = ['1 买 11 模糊 20', '1 卖 11 模糊 20', '2 买 12 模糊 20', '2 卖 12 模糊 20'];
  assert.deepEqual(match(orders('M1', 'M1'), [], give(['M1'], ['M1'])), both);
  // 按文本从小到大逐个试：M1 凑不齐，M2 凑得齐。
  assert.deepEqual(match([...orders('M2', 'M2'), order(3, 100, { mainId: 'M1' })], [], give(['M1', 'M2'], ['M1', 'M2'])), both);
  assert.deepEqual(match([...orders('M2', 'M1'), order(3, 100, { mainId: 'M1' })], [], give(['M1', 'M2'], ['M1', 'M2'])), ['2 买 12 模糊 20', '2 卖 12 模糊 20', '3 买 11 模糊 20', '3 卖 11 模糊 20']);
});

// —— 字段规则 ——

const ruled = (refs, more) => ({ row: { rule: { refs, single: false, lateDays: 14, earlyDays: 14, ...more } } });
const aimed = (id, settle, refs, more) => order(id, settle, { refs, pointed: { sell: true, buy: false }, ...more }); // 被付款流水按规则指到的平盘单

test('字段规则只指到一个订单号的算精准；指到几个的只当筛选条件，在它们里面按日期配', () => {
  const { pairs } = run([aimed(1, 100, ['k1']), order(2, 105)], [pay(11, 105, ruled(['k1'], { single: true }))]);
  assert.deepEqual(pairs.map((pair) => [show(pair), pair.step]), [['1 卖 11 精准 5', 'rule']]);
  const orders = [aimed(1, 100, ['k1']), aimed(2, 104, ['k1', 'k2']), order(3, 105)];
  assert.deepEqual(match(orders, [pay(11, 105, ruled(['k1']))]), ['2 卖 11 模糊 1'], '3 是同一天的，但没有指到');
  assert.deepEqual(match(orders, [pay(11, 104, ruled(['k1']))]), ['2 卖 11 精准 0']);
  const single = (value) => ruled(['k1'], { single: value }).row;
  assert.deepEqual([true, false].map((value) => match([orders[0]], [pay(11, [[[31, 101, single(true)], [32, 101, single(value)]]])])), [['1 卖 11 精准 1'], ['1 卖 11 模糊 1']], '一笔几行的要每一行都是');
  // 规则的先配：12 与 1 是同一天。
  assert.deepEqual(match([order(1, 100, { refs: ['k1'] })], [pay(11, 103, ruled(['k1'])), pay(12, 100)]), ['1 卖 11 模糊 3']);
});

test('字段规则指到的那张没有配成：不改配别的；那张的这一边也不再按日期配，另一边照常', () => {
  const same = order(2, 105);
  assert.deepEqual(match([aimed(1, 105, ['k1'], { buy: '101' }), same], [pay(11, 105, ruled(['k1']))]), [], '指到的金额不同');
  const near = pay(11, 105, ruled(['k1'], { lateDays: 4 }));
  assert.deepEqual(match([aimed(1, 100, ['k1']), same], [near]), [], '超出规则自己的天数');
  assert.deepEqual(match([aimed(1, 100, ['k1'])], [near, pay(12, 100), looseOut(13, 100), collect(14, 100)]), ['1 买 14 精准 0']);
  assert.deepEqual([4, 5].map((earlyDays) => match([aimed(1, 100, ['k1'])], [pay(11, 95, ruled(['k1'], { earlyDays }))])), [[], ['1 卖 11 模糊 -5']]);
  // 天数只看规则自己的，分轮照旧。
  const far = run([aimed(1, 100, ['k1'])], [pay(11, 130, ruled(['k1'], { lateDays: 30 }))]);
  assert.deepEqual([far.pairs.map(show), far.trace[0].round], [['1 卖 11 模糊 30'], 1]);
});

test('字段规则：一笔几行的每一行都要指到同一张；调拨单有一边指到就行，两边都指到的要同一张；多对1 的每一张都要在指到的里面', () => {
  const rule = (...refs) => (refs.length ? ruled(refs).row : {});
  const orders = [aimed(1, 100, ['k1']), aimed(2, 100, ['k2'])];
  const several = (...rows) => match(orders, [pay(11, [rows.map((refs, at) => [31 + at, 100, rule(...refs)])])]);
  assert.deepEqual([several(['k2'], ['k1', 'k2']), several(['k2'], []), several(['k1'], ['k2'])], [['2 卖 11 精准 0'], [], []]);
  const both = (paid, got) => match(orders, [transfer(11, [[[31, 100, rule(...paid)]]], [[[32, 101, rule(...got)]]])]);
  assert.deepEqual([both(['k2'], []), both([], ['k2']), both(['k1'], ['k2'])], [['2 买 11 模糊 1', '2 卖 11 精准 0'], ['2 买 11 模糊 1', '2 卖 11 精准 0'], []]);
  const blocks = [block(100, [ONE, TWO], { row: rule('k1', 'k2') })];
  assert.deepEqual(match([orders[0], aimed(2, 100, ['k2'], double)], [], { blocks }), ['1 卖 11 精准 0', '2 卖 12 精准 0']);
  assert.deepEqual(match([orders[0], aimed(2, 100, ['k3'], double)], [], { blocks }), []);
  // 没有被指到的多对1，要等规则的配完（31 那一组指到的是别的单）。
  const elsewhere = block(100, [ONE, TWO], { ids: [31, 32], row: rule('k9') });
  assert.deepEqual(match([orders[0], order(2, 100, double)], [pay(21, 103, ruled(['k1']))], { blocks: [block(100, [ONE, TWO]), elsewhere] }), ['1 卖 21 模糊 3']);
});

test('多对1 按规则配，每张单都要有流水被规则指到；只有一部分指到的，也不改按日期配', () => {
  const members = [[...ONE, 101], [...TWO, 102]];
  const rule = { refs: ['k1'], single: false, lateDays: 14, earlyDays: 14 };
  const pointedBlock = (...at) => { const item = block(100, members); for (const index of at) item.tickets[index].units.buy.alts[0].rows[0].rule = rule; return { blocks: [item] }; };
  const orders = [{}, double].map((money, at) => order(at + 1, 100, { ...money, refs: ['k1'], pointed: { sell: false, buy: at === 0 } }));
  assert.deepEqual([[0], [1]].map((at) => match(orders, [], pointedBlock(...at))), [[], []]);
  assert.deepEqual(run(orders, [], pointedBlock(0, 1)).pairs.map((pair) => [show(pair), pair.step]), [['1 买 11 模糊 1', 'rule'], ['1 卖 11 精准 0', 'rule'], ['2 买 12 模糊 2', 'rule'], ['2 卖 12 精准 0', 'rule']]);
  // 没有被指到的那张单照样给它留着：没有网关单的付款不来顶。
  assert.deepEqual(match(orders, [looseOut(21, 100, double)], pointedBlock(0)), []);
});

test('分不出是哪张网关单的：原主对账ID、字段规则正好指到其中一张时才配，算给对得上的里面单号最小的；不按日期配', () => {
  const gateways = [['O9', '100'], ['O3', '101'], ['O2', '100']];
  const found = (orders, day, row) => run(orders, [choice(11, day, gateways, row)]).pairs.map((pair) => [show(pair), pair.step, pair.identity]);
  assert.deepEqual(found([order(1, 100, { mainId: 'M1' }), order(2, 130, { buy: '101' })], 130, { mainId: 'M1' }), [['1 卖 11 模糊 30', 'origin', 'outbound:O2']]);
  assert.deepEqual(found([order(1, 100), aimed(2, 100, ['k1'], { buy: '101' })], 101, ruled(['k1']).row), [['2 卖 11 模糊 1', 'rule', 'outbound:O3']]);
  assert.deepEqual(found([order(1, 100)], 100), []);
  const taken = { need: { sell: false, buy: false } };
  assert.deepEqual(found([order(1, 100, { mainId: 'M1', ...taken }), order(2, 100)], 100, { mainId: 'M1' }), [], '指到的那张不能配：四个值相同的 2 也不按日期配');
  // 指到的两张各是一项：还是分不出，哪怕其中一张不能配。
  const second = aimed(2, 100, ['k1'], { buy: '101' });
  for (const more of [{}, taken]) assert.deepEqual(found([aimed(1, 100, ['k1'], more), second], 100, ruled(['k1']).row), []);
  assert.deepEqual(found([second, aimed(3, 100, ['k1'], { buy: '105' })], 100, ruled(['k1']).row), [['2 卖 11 精准 0', 'rule', 'outbound:O3']], '3 不在这几项里');
});

// —— 几行里只认一行、手续费又不同 ——

// 付款的几行 [行 id, BillDate, 含费金额, 其他]，不知道是哪一行；kind 为空的没有网关单。
const eitherOf = (id, kind, rows, more) => {
  const alts = rows.map(([rowId, bill, fee, own]) => ({ rows: [{ id: rowId, bizId: `B${rowId}`, side: 'sell', cur: 'CNY', raw: 'CNY', bill, value: null, mainId: '', rule: null, fee, ...own }] }));
  const amounts = [...new Set(rows.map(([, , fee]) => fee))];
  return ticketOf(id, kind, { sell: { side: 'sell', cur: 'CNY', amt: amounts[0], alts } }, amounts.map((amt) => keyOf(amt, kind ? '100' : null, 'sell')), more);
};

test('几行里只认一行、手续费又不同的：配给哪张平盘单，就认含费金额与它相同的那一行', () => {
  const orders = [order(1, 100, { sell: '701' }), order(2, 100, { sell: '702' })];
  const rowsOf = (...input) => run(...input).pairs.map((pair) => [show(pair), pair.rows, pair.step]);
  for (const kind of ['outbound', '']) {
    assert.deepEqual(rowsOf(orders, [eitherOf(11, kind, [[31, 100, '701'], [32, 100, '702']])]), [['1 卖 11 精准 0', [31], 'date']]);
    assert.deepEqual(rowsOf(orders, [eitherOf(11, kind, [[31, 130, '701'], [32, 101, '702']])]), [['2 卖 11 模糊 1', [32], 'date']], '含费 701 的那一行超出日期范围');
    // 几种金额一起求最优：12 只能配 1，11 就让出来配 2。
    const single = eitherOf(12, kind, [[33, 100, '701']]);
    assert.deepEqual(rowsOf(orders, [eitherOf(11, kind, [[31, 100, '701'], [32, 100, '702']]), single]), [['1 卖 12 精准 0', [33], 'date'], ['2 卖 11 精准 0', [32], 'date']]);
    // 原主对账ID、字段规则只指到其中一行的，认那一行。
    const mine = [orders[0], { ...orders[1], mainId: 'M1' }];
    assert.deepEqual(rowsOf(mine, [eitherOf(11, kind, [[31, 100, '701'], [32, 100, '702', { mainId: 'M1' }]])]), [['2 卖 11 精准 0', [32], 'origin']]);
    const rule = { rule: { refs: ['k2'], single: false, lateDays: 14, earlyDays: 14 } };
    assert.deepEqual(rowsOf([orders[0], { ...orders[1], refs: ['k2'], pointed: { sell: true, buy: false } }], [eitherOf(11, kind, [[31, 100, '701'], [32, 101, '702', rule]])]), [['2 卖 11 模糊 1', [32], 'rule']]);
    assert.deepEqual(rowsOf([orders[0]], [eitherOf(11, kind, [[31, 100, '701'], [32, 101, '702', rule]])]), [], '没有被指到的那一行也不改按日期配');
    // 人工取消过 1 与 31：还有 2 与 32。
    assert.deepEqual(rowsOf(orders, [eitherOf(11, kind, [[31, 100, '701'], [32, 100, '702']])], { vetoes: [{ order: 1, row: 31 }] }), [['2 卖 11 精准 0', [32], 'date']]);
  }
  assert.deepEqual(rowsOf(orders, [eitherOf(11, 'transfer', [[31, 100, '701'], [32, 100, '702']], { bound: 2 })]), [['2 卖 11 精准 0', [32], 'date']], '以前的批次另一边配给了 2');
  assert.deepEqual(rowsOf(orders, [eitherOf(11, 'transfer', [[31, 100, '701'], [32, 100, '703']], { bound: 2 })]), []);
});

test('几行里只认一行、手续费又不同的：留着的、分不出的、同金额多候选，都按它的每一种金额看', () => {
  const orders = [order(1, 100, { sell: '701' }), order(2, 100, { sell: '702' })];
  const either = (kind, first = 100) => eitherOf(11, kind, [[31, first, '701'], [32, 100, '702']]);
  // 有网关单的这一笔超出日期范围还没有配上，两种金额的平盘单都给它留着。
  const late = eitherOf(11, 'outbound', [[31, 130, '701'], [32, 130, '702']]);
  assert.deepEqual(match(orders, [late, looseOut(12, 100, { sell: '701' }), looseOut(13, 100, { sell: '702' })]), []);
  // 没有网关单、两张平盘单的另一边不同：分不出是哪张。
  const apart = [orders[0], { ...orders[1], buy: { cur: 'USD', raw: 'USD', amt: '101' } }];
  assert.deepEqual(run(apart, [either('')]).ambiguous, [{ ticket: 11, orders: [1, 2], total: 2 }]);
  assert.deepEqual(match([apart[0]], [either('')]), ['1 卖 11 精准 0']);
  // 12 配 1。11 的含费 701 那一行在日期范围内才算 1 的另一个候选；32 在范围内，可它是 702。
  const manyOf = (first) => run([orders[0]], [either('outbound', first), pay(12, 100, { sell: '701' })]).pairs.map(({ many }) => many);
  assert.deepEqual([100, 130].map(manyOf), [[true], [false]]);
});

// —— 只比一边 ——

test('只比一边：平盘单另有四个值都相同、还没有配上的流水，就给它留着', () => {
  const loose = looseOut(21, 101);
  const taken = ['1 卖 21 模糊 1'];
  assert.deepEqual(match([order(1, 100)], [loose]), taken);
  assert.deepEqual(match([order(1, 100)], [loose, pay(11, 120)]), [], '11 差 20 天，自己也配不上');
  assert.deepEqual(match([order(1, 100)], [loose, choice(11, 100, [['O1', '101'], ['O2', '100']])]), [], '分不出是哪张网关单的，有一项相同');
  assert.deepEqual(match([order(1, 100)], [loose], { blocks: [block(120, [ONE, TWO])] }), [], '多对1 里的一张');
  assert.deepEqual(match([order(1, 100)], [loose], { blocks: [block(120, [ONE, [...TWO, null, -1]])] }), [], '整组都不会配的也算');
  // 前一组里 12 的收款被指到、11 没有，后一组都没有：没有被指到的，本来就不能配给已经被指到的平盘单，不用给它留着。没有被指到的平盘单照样留着。
  const blocks = [block(150, [ONE, [...TWO, [[[12, 101, ruled(['k9']).row]]]]]), block(150, [ONE, TWO], { ids: [14, 15] })];
  assert.deepEqual(match([aimed(1, 100, ['k1'])], [looseOut(21, 101, ruled(['k1']))], { blocks }), taken);
  assert.deepEqual(match([order(1, 100)], [loose], { blocks: [blocks[0]] }), []);
  // 有几笔四个值相同的，有一笔能配就留着：调拨单不能与别的网关单同占一张，两边都有流水的配不了只剩一边的，取消过的不能。
  const only = (...holders) => [order(1, 100, { need: { sell: true, buy: false }, holders: { sell: [], buy: holders } })];
  assert.deepEqual(match(only('inbound:G9'), [loose, pay(11, 120), transferOut(12, 120)]), []);
  assert.deepEqual(match(only(), [loose, transferOut(11, 120), transfer(12, 120, 120)]), []);
  assert.deepEqual(match([order(1, 100)], [loose, pay(11, 120), pay(12, 120)], { vetoes: [{ order: 1, row: 12 }] }), []);
  // 不留的：流水在另一边、别的金额、已经配给别的单、人工取消过、按规则指到的是别的单。
  assert.deepEqual(match([order(1, 100)], [loose, collect(11, 120), pay(12, 120, { buy: '101' })]), taken);
  assert.deepEqual(match([order(1, 100), order(2, 120)], [loose, pay(11, 120)]), [...taken, '2 卖 11 精准 0']);
  assert.deepEqual(match([order(1, 100)], [loose, pay(11, 120)], { vetoes: [{ order: 1, row: 11 }] }), taken);
  assert.deepEqual(match([order(1, 100)], [loose, pay(11, 120, ruled(['k9']))]), taken);
  // 第②步还没有确认的流水：同一边、四个值相同的才留。
  const shadow = (side, buy) => match([order(1, 100)], [loose], { shadows: [{ side, sell: money('sell', '700'), buy: money('buy', buy) }] });
  assert.deepEqual([shadow('sell', '100'), shadow('buy', '100'), shadow('sell', '101')], [[], taken, taken]);
});

test('只比一边：候选平盘单的另一边不止一种、流水又不够每张都配上的，整群不配，写出是哪几张', () => {
  const results = (orders, tickets, profile) => { const { pairs, ambiguous } = run(orders, tickets, { profile }); return [pairs.map(show), ambiguous.map(({ ticket, orders: list }) => `${ticket}：${list}`)]; };
  const orders = [order(1, 100), order(2, 100, { buy: '101' })];
  assert.deepEqual(results(orders, [looseOut(21, 101)]), [[], ['21：1,2']]);
  assert.deepEqual(results(orders, [looseOut(21, 101), looseOut(22, 101)]), [['1 卖 21 模糊 1', '2 卖 22 模糊 1'], []], '流水够');
  assert.deepEqual(results([order(1, 100), order(2, 100)], [looseOut(21, 101)]), [['1 卖 21 模糊 1'], []], '另一边相同');
  for (const buy of [{ cur: 'HKD', raw: 'HKD', amt: '100' }, { cur: 'USD', raw: 'USD', amt: null }]) assert.deepEqual(results([orders[0], { ...order(2, 100), buy }], [looseOut(21, 101)]), [[], ['21：1,2']]);
  // 三张单、三笔流水，张数够；可是 1、2 都只够得着 21，最多配上两张。
  const [far, wide] = [[order(1, 90), order(2, 90, { buy: '101' }), order(3, 110, { buy: '102' })], { direction: 'either', nearDays: 14 }];
  assert.deepEqual(results(far, [looseOut(21, 104), looseOut(22, 111), looseOut(23, 112)], wide), [[], ['21：1,2,3', '22：3', '23：3']]);
  // 不连在一起的各看各的；最多列 5 张。
  assert.deepEqual(results([...orders, order(3, 160, { buy: '102' })], [looseOut(21, 101), looseOut(22, 161)]), [['3 卖 22 模糊 1'], ['21：1,2']]);
  assert.deepEqual(results([1, 2, 3, 4, 5, 6, 7].map((id) => order(id, 100, { buy: `10${id % 2}` })), [looseOut(21, 101)]), [[], ['21：1,2,3,4,5']]);
  assert.deepEqual(results([...orders, order(3, 100, { sell: '702' })], [looseIn(21, 101), looseOut(22, 101)]), [[], ['21：1,3', '22：1,2']]);
});

test('只比一边：每一轮先只配精准的；这一轮不够的，范围放宽以后再试', () => {
  // 只看精准时只有 1 一张候选；一起看就有 1、2 两张。
  assert.deepEqual(match([order(1, 100), order(2, 99, { buy: '101' })], [looseOut(21, 100)]), ['1 卖 21 精准 0']);
  // 只看晚的，22 够不着 2、3，三张单只能配上两张；到了也看早的那一轮，三张都够。
  const { pairs, ambiguous, trace } = run([order(1, 100), order(2, 104, { buy: '101' }), order(3, 105, { buy: '102' })], [looseOut(21, 101), looseOut(22, 102), looseOut(23, 106)]);
  assert.deepEqual([pairs.map(show), ambiguous, trace.map(({ round }) => round)], [['1 卖 21 模糊 1', '2 卖 22 模糊 -2', '3 卖 23 模糊 1'], [], [2]]);
});

test('只比一边：字段规则只指到一个订单号的，不受这两条限制', () => {
  const orders = [aimed(1, 100, ['k1']), aimed(2, 100, ['k1'], { buy: '101' })];
  const kept = pay(11, 150, ruled(['k1'])); // 四个值与 1 相同，超出规则的天数
  const loose = (single) => looseOut(21, 101, ruled(['k1'], { single }));
  assert.deepEqual([true, false].map((single) => match(orders, [loose(single)])), [['1 卖 21 精准 1'], []]);
  assert.deepEqual([true, false].map((single) => match([orders[0]], [loose(single), kept])), [['1 卖 21 精准 1'], []]);
});

test('只比一边：网关单另一边只知道币种的，币种也要相同', () => {
  const orders = [{ ...order(1, 100), buy: { cur: 'HKD', raw: 'HKD', amt: '100' } }, order(2, 100)];
  assert.deepEqual(match(orders, [pay(11, 101, { buy: null, otherCur: 'USD' })]), ['2 卖 11 模糊 1']);
  assert.deepEqual(match(orders, [pay(11, 101, { buy: null, otherCur: 'EUR' })]), []);
  assert.deepEqual(run(orders, [pay(11, 101, { buy: null })]).ambiguous, [{ ticket: 11, orders: [1, 2], total: 2 }]);
  const eight = Array.from({ length: 8 }, (_value, index) => ({ ...order(index + 1, 100), buy: { cur: 'HKD', raw: 'HKD', amt: String(100 + index) } }));
  assert.deepEqual(run(eight, [pay(11, 101, { buy: null })]).ambiguous, [{ ticket: 11, orders: [1, 2, 3, 4, 5], total: 8 }], '只点名前几张，另记一共几张');
  // 调拨单也一样，占用者照看。
  const held = [order(1, 100, { need: { sell: true, buy: false }, holders: { sell: [], buy: ['inbound:G9'] } }), order(2, 100)];
  assert.deepEqual(match(held, [transferOut(11, 101, { buy: null })]), ['2 卖 11 模糊 1']);
});

// —— 人工取消、以前的批次 ——

test('人工取消过的一对不再配：改配别的平盘单、改认别的一行；一笔里有一行取消过的整笔都不能', () => {
  const vetoes = [{ order: 1, row: 11 }];
  assert.deepEqual(match([order(1, 100), order(2, 103)], [pay(11, 100)], { vetoes }), ['2 卖 11 模糊 -3']);
  assert.deepEqual(match([order(1, 100)], [pay(11, 100), pay(12, 105)], { vetoes }), ['1 卖 12 模糊 5']);
  assert.deepEqual(run([order(1, 100)], [pay(11, [[[11, 100]], [[12, 105]]])], { vetoes }).pairs.map(({ rows, gap }) => [rows, gap]), [[[12], 5]]);
  assert.deepEqual(match([order(1, 100)], [pay(11, [[[10, 100], [11, 100]]])], { vetoes }), []);
  // 只认一行的几行里取消过一行：别的都相同的另一张票，还是可以用同一天的那一行。
  const either = (id) => pay(id, [[[id, 100]], [[id + 10, 105]]]);
  assert.deepEqual(run([order(1, 100)], [either(11), either(12)], { vetoes }).pairs.map(({ rows, gap }) => [rows, gap]), [[[12], 0]]);
  assert.deepEqual(match([order(1, 100)], [transfer(11, 100, 100)], { vetoes }), [], '调拨单的付款取消过，收款也不单独配');
  assert.deepEqual(match([order(1, 100)], [transfer(11, 100, 100), transfer(12, 100, 100)], { vetoes: [{ order: 1, row: 111 }] }), ['1 买 12 精准 0', '1 卖 12 精准 0'], '两张同样的调拨单，只有一张的收款取消过，不能互换');
  assert.deepEqual(match([order(1, 100, { mainId: 'M1' })], [pay(11, 100, marked('M1'))], { vetoes }), []);
  assert.deepEqual(match([order(1, 100), order(2, 100, double)], [], { blocks: [block(100, [ONE, TWO])], vetoes: [{ order: 2, row: 10 }] }), [], '多对1 整组不配');
});

test('以前的批次另一边配给过一张平盘单的调拨单：只能配给那一张，那一边的金额不再比', () => {
  // 2 的买入以前配给了 G11 的收款，当时按 101 对上；G11 的网关单写的是 100，与 1 的四个值相同。
  const prior = order(2, 100, { buy: '101', need: { sell: true, buy: false }, holders: { sell: [], buy: ['transfer:G11'] } });
  const bound = (day, more) => transferOut(11, day, { bound: 2, ...more });
  assert.deepEqual(match([order(1, 101), prior], [bound(101)]), ['2 卖 11 模糊 1']);
  assert.deepEqual(match([order(1, 101), { ...prior, buy: { cur: 'USD', raw: 'USD', amt: '100' } }], [bound(101)]), ['2 卖 11 模糊 1'], '1 是同一天的，四个值也都相同');
  assert.deepEqual(match([order(1, 101), prior], [bound(101, { sell: '701' })]), [], '自己这一边的金额仍要相同');
  assert.deepEqual(match([order(1, 120), prior], [bound(120)]), [], '天数也要在范围内');
  assert.deepEqual(match([order(1, 101)], [bound(101, { bound: -1 })]), [], '那一张这次不在');
  assert.deepEqual(match([prior], [bound(120), looseOut(21, 101)]), [], '只比一边的也给它留着');
  // 以前是人工配的：那一边的金额不能用也照样配；没有记下占着的是哪张网关单，同一天、同样金额的票与平盘单也不能与绑定的互换。
  assert.deepEqual(match([order(1, 101), { ...prior, buy: { cur: 'USD', raw: 'USD', amt: null } }], [bound(101)]), ['2 卖 11 模糊 1']);
  const same = [1, 2].map((id) => order(id, 100, { need: { sell: true, buy: false } }));
  assert.deepEqual(match(same, [transferOut(11, 100), transferOut(12, 100, { bound: 1 })]), ['1 卖 12 精准 0', '2 卖 11 精准 0']);
});

test('多对1 里有绑定的：那一张只配它绑定的；绑定的平盘单这次不在，整组不配；按合计找的要是绑定的那张', () => {
  const prior = order(2, 100, { buy: '101', need: { sell: true, buy: false }, holders: { sell: [], buy: ['transfer:G11'] } });
  const orders = [order(1, 100), prior, order(3, 100, double)];
  const split = { blocks: [block(100, [[...ONE, null, 2], TWO])] };
  assert.deepEqual(match(orders, [], split), ['2 卖 11 精准 0', '3 卖 12 精准 0']);
  assert.deepEqual(match([orders[0], { ...prior, buy: { cur: 'USD', raw: 'USD', amt: null } }, orders[2]], [], split), ['2 卖 11 精准 0', '3 卖 12 精准 0'], '绑定的那张买入的金额不能用');
  assert.deepEqual(match(orders, [], { blocks: [block(100, [[...ONE, null, -1], TWO])] }), []);
  const dearer = [4, 5].map((id) => order(id, 100, { sell: '2107', buy: '300' }));
  const byTotal = (first, second) => match(dearer, [], { blocks: [block(100, [[...ONE, null, first], [...TWO, null, second]], { fee: '2107' })] });
  assert.deepEqual([byTotal(null, null), byTotal(5, null), byTotal(5, 5), byTotal(4, 5)], [['4 卖 11 精准 0'], ['5 卖 11 精准 0'], ['5 卖 11 精准 0'], []]);
});

test('多对1 以前按合计配过一边的：另一边这次才合成一笔到账，仍按合计配给那一张；占着的是别的网关单就不行', () => {
  // 上一批一笔付款抵 G11+G12，按合计配给了 3；这一批两张单的收款合成一笔 300 到账。
  const got = (more) => { const own = block(100, [['100', '700', null, 3], ['200', '1400', null, 3]], { ids: [21, 22] });
    const unit = { ...unitOf(20, 'buy', '300', 101) };
    return { ...own, shared: [{ side: 'buy', unit, members: [0, 1] }], total: { ...own.total, identity: totalId('transfer', 11, 12), orders: ['G11', 'G12'].map((no) => gatewayOf('transfer', no, '700', '100')), units: { sell: null, buy: unit }, keys: [keyOf('2100', '300', 'buy')] },
      tickets: own.tickets.map((ticket, at) => ({ ...ticket, units: { sell: null, buy: null }, keys: [at ? keyOf('1400', '200', 'buy') : keyOf('700', '100', 'buy')] })), ...more }; };
  const prior = (...holders) => order(3, 100, { sell: '2100', buy: '300', need: { sell: false, buy: true }, holders: { sell: holders, buy: [] } });
  assert.deepEqual(match([prior(totalId('transfer', 11, 12))], [], { blocks: [got()] }), ['3 买 21 模糊 1']);
  assert.deepEqual(match([prior()], [], { blocks: [got()] }), ['3 买 21 模糊 1'], '那一边是人工配的，没有记下网关单');
  assert.deepEqual(match([prior('transfer:G11', 'transfer:G12')], [], { blocks: [got()] }), ['3 买 21 模糊 1'], '那一边是人工配的，记着整组的几张单');
  for (const holders of [['transfer:G11'], [totalId('transfer', 11, 13)], ['transfer:G11', 'transfer:G13'], ['transfer:G11+G12'], ['inbound:I9']]) assert.deepEqual(match([prior(...holders)], [], { blocks: [got()] }), [], holders.join());
});

test('同一天、同样金额的几张单或几笔流水，有一处不同就不能当成一样的来配', () => {
  const only = (holder, more) => ({ need: { sell: true, buy: false }, holders: { sell: [], buy: holder ? [holder] : [] }, ...more }); // 买入以前配过，由 holder 占着
  const [cny, cnh] = ['CNY', 'CNH'].map((raw) => ({ cur: 'CNY', raw, amt: '700' }));
  const vetoes = [{ order: 1, row: 11 }];
  for (const [name, orders, tickets, expected, more] of [
    ['平盘单的原币种写法', [{ ...order(1, 100), sell: cny }, { ...order(2, 100), sell: cnh }], [pay(11, 101, { row: { raw: 'CNH' } })], ['2 卖 11 模糊 1']],
    ['平盘单的另一边还能不能配', [order(1, 100, only('')), order(2, 100)], [transfer(11, 100, 100)], ['2 买 11 精准 0', '2 卖 11 精准 0']],
    ['两行可选的，其中一行以前配没配过', [order(1, 100), order(2, 103)], [11, 12].map((id) => transferOut(id, [[[id * 10, 103, { paid: id === 11 }]], [[id * 10 + 1, 100]]])), ['1 卖 12 精准 0', '2 卖 11 精准 0']],
    ['平盘单由谁占着', [order(1, 100, only('transfer:G9')), order(2, 100, only('inbound:G9'))], [pay(11, 100)], ['2 卖 11 精准 0']],
    ['平盘单的原主对账ID', [order(1, 100, { mainId: 'M1' }), order(2, 100, { mainId: 'M2' })], [pay(11, 160, marked('M2'))], ['2 卖 11 模糊 60']],
    ['平盘单与流水人工取消过', [order(1, 100), order(2, 100)], [pay(11, 100)], ['2 卖 11 精准 0'], { vetoes }],
    ['流水与平盘单人工取消过', [order(1, 100)], [pay(11, 100), pay(12, 100)], ['1 卖 12 精准 0'], { vetoes }],
    ['调拨单对上几边', [order(1, 100)], [transfer(11, 100, 100, { got: '99' }), transfer(12, 100, 100)], ['1 买 12 精准 0', '1 卖 12 精准 0']],
    ['网关单另一边的币种', [order(1, 100)], ['HKD', 'USD'].map((otherCur, at) => pay(11 + at, 100, { buy: null, otherCur })), ['1 卖 12 精准 0']],
    ['有没有网关单', [order(1, 100, only('transfer:G9'))], [pay(11, 100, { buy: null }), looseOut(12, 100)], ['1 卖 12 精准 0']],
    ['是不是占着平盘单的那张调拨单', [order(1, 100, only('transfer:G12'))], [transferOut(11, 100), transferOut(12, 100)], ['1 卖 12 精准 0']],
    ['流水的原主对账ID', [order(1, 100, { mainId: 'M1' })], [pay(11, 160, marked('M2')), pay(12, 160, marked('M1'))], ['1 卖 12 模糊 60']],
    ['规则指到哪张', [aimed(1, 100, ['k1']), aimed(2, 100, ['k2'])], [pay(11, 101, ruled(['k2'])), pay(12, 101, ruled(['k1']))], ['1 卖 12 模糊 1', '2 卖 11 模糊 1']],
    ['规则的天数', [aimed(1, 100, ['k1'])], [pay(11, 105, ruled(['k1'], { lateDays: 4 })), pay(12, 105, ruled(['k1']))], ['1 卖 12 模糊 5']],
    ['规则是不是只指到一个订单号', [aimed(1, 100, ['k1'])], [pay(11, 105, ruled(['k1'])), pay(12, 105, ruled(['k1'], { single: true }))], ['1 卖 12 精准 5']]
  ]) assert.deepEqual(match(orders, tickets, more), expected, name);
});

// —— 结果的写法 ——

test('「同金额多候选」：日期范围内还有别的四个值相同的平盘单或流水，不管能不能配、有没有配掉', () => {
  const manyOf = (orders, tickets, more) => run(orders, tickets, more).pairs.map(({ order: id, many }) => `${id} ${many}`).join();
  assert.equal(manyOf([order(1, 100)], [pay(11, 101)]), '1 false');
  assert.deepEqual([114, 115].map((day) => manyOf([order(1, 100)], [pay(11, 101), pay(12, day)])), ['1 true', '1 false']);
  assert.deepEqual([115, 116].map((day) => manyOf([order(1, 100), order(2, day, { need: { sell: false, buy: false } })], [pay(11, 101)])), ['1 true', '1 false']);
  assert.equal(manyOf([order(1, 100), order(2, 101)], [pay(11, 100), pay(12, 101)]), '1 true,2 true');
  assert.equal(manyOf([order(1, 100)], [pay(11, 101), looseOut(12, 101), collect(13, 101), pay(14, 101, { buy: '101' })]), '1 false,1 false', '只比一边的、另一边的、金额不同的不算');
  assert.equal(manyOf([order(1, 100)], [pay(11, 101), choice(12, 101, [['O1', '101'], ['O2', '100']])]), '1 true');
  // 只比一边的，看这一边相同的。
  assert.equal(manyOf([order(1, 100), order(2, 103, { buy: '101' })], [looseOut(21, 100)]), '1 true');
  assert.equal(manyOf([order(1, 100)], [looseOut(21, 100), looseOut(22, 101)]), '1 true');
  // 另一边只知道币种的，币种不同的不算。
  const hkd = { ...order(2, 100), buy: { cur: 'HKD', raw: 'HKD', amt: '100' } };
  const known = (id, otherCur) => pay(id, 101, { buy: null, otherCur });
  assert.deepEqual([[order(1, 100), hkd], [order(1, 100), order(2, 100)]].map((orders) => manyOf(orders, [known(11, 'USD')])), ['1 false', '1 true']);
  assert.deepEqual(['HKD', 'USD'].map((cur) => manyOf([order(1, 100)], [known(11, 'USD'), known(12, cur)])), ['1 false', '1 true']);
  // 绑定的只看它绑定的那张。
  const prior = order(2, 100, { need: { sell: true, buy: false }, holders: { sell: [], buy: ['transfer:G11'] } });
  assert.equal(manyOf([order(1, 100), prior], [transferOut(11, 101, { bound: 2 })]), '2 false');
  // 同一组多对1 用掉的不算，别的照算。
  const twins = { blocks: [block(100, [ONE, ONE])] };
  assert.equal(manyOf([order(1, 100), order(2, 100)], [], twins), '1 false,2 false');
  assert.equal(manyOf([order(1, 100), order(2, 100), order(3, 100)], [], twins), '1 true,2 true');
});

test('结果的各个字段；没有要求时不记求解的经过', () => {
  const input = { profile: defaultProfile(), orders: [order(2, 100), order(1, 100)], tickets: [collect(12, 100), pay(11, 101), looseOut(13, 100, { sell: '5' })] };
  const pairs = [
    { order: 1, ticket: 12, side: 'buy', rows: [12], exact: true, gap: 0, step: 'date', stage: 'four', many: true, block: null, identity: 'inbound:G12' },
    { order: 1, ticket: 11, side: 'sell', rows: [11], exact: false, gap: 1, step: 'date', stage: 'four', many: true, block: null, identity: 'outbound:G11' }];
  assert.deepEqual(matchGroup(input), { pairs, ambiguous: [], trace: [] });
  const entry = { step: 'date', stage: 'four', round: 0, single: false, exactOnly: false, rest: false };
  assert.deepEqual(matchGroup({ ...input, withTrace: true }), { pairs, ambiguous: [], trace: [{ ...entry, pass: 'sell', pairs: [[1, 11]] }, { ...entry, pass: 'buy', pairs: [[1, 12]] }] });
  assert.deepEqual(matchGroup({ profile: defaultProfile(), orders: [], tickets: [] }), { pairs: [], ambiguous: [], trace: [] });
});

test('整组里几张票一起找：先挑的一张不会占掉另一张唯一能用的', () => {
  // 付款 116，两张单的收款 116、127。11 对 1 是 -4、-4，对 2 是 +6、+6；12 对 2 差 17 天，只能对 1。
  const blocks = [block(116, [[...ONE, 116], [...ONE, 127]])];
  assert.deepEqual(match([order(1, 120), order(2, 110)], [], { blocks }), ['1 买 12 模糊 7', '1 卖 12 模糊 -4', '2 买 11 模糊 6', '2 卖 11 模糊 6']);
  assert.deepEqual(match([order(1, 120), order(2, 100)], [], { blocks }), [], '有一张找不到，整组不配');
});

test('求最优时算上调拨单范围外的另一边：两边都配得上的先于只有一边的', () => {
  // 11 只有付款，12 的收款晚 8 天，要到下一轮；付款都是当天。
  assert.deepEqual(match([order(1, 100)], [transferOut(11, 100), transfer(12, 100, 108)]), ['1 买 12 模糊 8', '1 卖 12 精准 0']);
});

test('按合计找一张平盘单的：原主对账ID 相同的先配、不看日期；超出日期范围的照样留着；都是出账单的可以和入账单各配一边', () => {
  const total = { sell: '2100', buy: '300' };
  const origin = { row: { mainId: 'OLD' }, kind: 'outbound' };
  const old = order(3, 120, { ...total, mainId: 'OLD' });
  const { pairs } = run([old, order(4, 100, total)], [], { blocks: [block(100, [ONE, TWO], origin)] });
  assert.deepEqual(pairs.map((pair) => [show(pair), pair.step]), [['3 卖 11 模糊 -20', 'origin']]);
  // 能拆开配、却又指着合计那张的，也先认那一张。
  assert.deepEqual(match([order(1, 100), order(2, 100, double), old], [], { blocks: [block(100, [ONE, TWO], origin)] }), ['3 卖 11 模糊 -20']);
  // 晚 20 天的那笔留着这张平盘单，没有网关单的不配给它。
  const loose = looseOut(13, 100, total);
  assert.deepEqual(match([order(3, 100, total)], [loose]), ['3 卖 13 精准 0']);
  assert.deepEqual(match([order(3, 100, total)], [loose], { blocks: [block(120, [ONE, TWO])] }), []);
  const blocks = (kind) => ({ blocks: [block(108, [ONE, TWO], { kind })] });
  assert.deepEqual(match([order(3, 100, total)], [collect(13, 100, total)], blocks('outbound')), ['3 买 13 精准 0', '3 卖 11 模糊 8']);
  assert.deepEqual(match([order(3, 100, total)], [collect(13, 100, total)], blocks('transfer')), ['3 买 13 精准 0'], '调拨单的另一边不拿别的网关单来顶');
  // 两组的合计一样，买入以前由第一组的两张单配着：卖出要留给第一组，不能因为第二组也是这个合计就当成一样的。
  const prior = order(3, 100, { ...total, need: { sell: true, buy: false }, holders: { sell: [], buy: ['transfer:G11', 'transfer:G12'] } });
  const [first, second] = [block(120, [ONE, TWO]), block(120, [ONE, TWO], { ids: [21, 22] })];
  assert.deepEqual([[first, second], [first], [second]].map((list) => match([prior], [loose], { blocks: list })), [[], [], ['3 卖 13 精准 0']]);
});

test('按合计找一张平盘单的：没到齐的那一边已有的流水，原主对账ID、字段规则指到别处的，不能配；不看它的日期与取消', () => {
  // 合计 2100 / 300，付款是一笔；收款只到了一张单的那一笔（行 11），晚 40 天。
  const found = (target, got, { row, vetoes } = {}) => {
    const item = block(100, [[...ONE, 140], TWO], { row });
    Object.assign(item.tickets[0].units.buy.alts[0].rows[0], got);
    return run([target], [], { blocks: [item], vetoes }).pairs.map((pair) => `${show(pair)} ${pair.step}`);
  };
  // 早 30 天，只有原主对账ID 相同才配得上。
  const old = order(3, 130, { sell: '2100', buy: '300', mainId: 'OLD' });
  const paid = { row: { mainId: 'OLD' } };
  for (const mainId of ['OLD', '']) assert.deepEqual(found(old, { mainId }, paid), ['3 卖 11 模糊 -30 origin'], mainId);
  assert.deepEqual(found(old, { mainId: 'M9' }, paid), []);
  assert.deepEqual(found(old, { mainId: 'OLD' }), ['3 卖 11 模糊 -30 origin'], '付款没有原值，收款的有');
  assert.deepEqual(found(old, { mainId: 'OLD' }, { ...paid, vetoes: [{ order: 3, row: 11 }] }), ['3 卖 11 模糊 -30 origin'], '取消过的是收款那一对');
  // 同一天，收款由规则指到别的单、指到这一张、没有指到。
  const rule = (ref) => ({ rule: { refs: [ref], single: true, lateDays: 14, earlyDays: 14 } });
  const near = order(3, 100, { sell: '2100', buy: '300', refs: ['k3'], pointed: { sell: false, buy: true } });
  assert.deepEqual([found(near, rule('k9')), found(near, {})], [[], ['3 卖 11 精准 0 date']]);
  // 规则只指到收款那张单、没有指到另一张：不当成规则指到的，也不改按日期配。
  assert.deepEqual(found(near, rule('k3')), []);
});

test('只认一行时，以前批次配过的在前：又来的一行离得更近也顶不掉它；它自己够不着这张单、取消过的，才轮到又来的那一行', () => {
  // 11 有两行可选：行 1 以前配过、晚 days 天，行 2 是又来的、同一天。
  const choose = (days, first = {}, second = {}, target = {}, more = {}) => run([order(1, 100, target)], [transferOut(11, [[[1, 100 + days, { paid: true, ...first }]], [[2, 100, second]]])], more).pairs.map(({ rows, gap, step }) => `${rows.join('+')} ${gap} ${step}`);
  assert.deepEqual([choose(3), choose(-9), choose(3, { paid: false })], [['1 3 date'], ['1 -9 date'], ['2 0 date']]);
  assert.deepEqual(choose(20), ['2 0 date'], '晚 20 天，超出日期范围');
  // 又来的那一行写着平盘单的原主对账ID：先认它。两行都写着的，仍是以前配过的在前。
  assert.deepEqual(choose(3, {}, { mainId: 'M' }, { mainId: 'M' }), ['2 0 origin']);
  assert.deepEqual(choose(20, { mainId: 'M' }, { mainId: 'M' }, { mainId: 'M' }), ['1 20 origin']);
  // 取消过的那一行不算。
  assert.deepEqual(choose(3, {}, {}, {}, { vetoes: [{ order: 1, row: 1 }] }), ['2 0 date']);
});

test('只认一行时，以前配过的那一行与又来的一行各有合适的平盘单：只看以前那一行配得上的几张，别的单不能靠又来的一行把整笔抢走', () => {
  // 行 1 以前配过、第 128 天，行 2 又来、第 100 天。
  const again = (more = {}) => transferOut(11, [[[1, 128, { paid: true }]], [[2, 100]]], more);
  const choose = (orders, tickets, more) => run(orders, tickets, more).pairs.map(({ order: id, side, ticket, rows, gap }) => `${id} ${side === 'sell' ? '卖' : '买'} ${ticket}:${rows.join('+')} ${gap}`);
  const [near, far] = [order(1, 100), order(2, 128)];
  assert.deepEqual(choose([near, far], [again()]), ['2 卖 11:1 0'], '第 100 天的那张单由又来的一行配得上，也不算数');
  assert.deepEqual(choose([near, order(2, 120)], [again()]), ['2 卖 11:1 8'], '以前那一行要放宽到第二轮才配得上：前一轮先不让又来的一行配');
  assert.deepEqual(choose([near], [again()]), ['1 卖 11:2 0'], '以前那一行哪张都配不上，才轮到又来的一行');
  // 以前那一行配得上的单被别的票配走了：再求一次，轮到又来的一行。
  assert.deepEqual(choose([near, far], [again(), transferOut(12, 128)]), ['2 卖 11:1 0'], '同样好的，靠前的票先配');
  assert.deepEqual(choose([near, far], [again({ id: 13 }), transferOut(12, 128)]), ['1 卖 13:2 0', '2 卖 12:12 0']);
  // 没有网关单的、出账单的也一样；没有以前配过的，照常挑最好的。
  for (const make of [pay, looseOut]) assert.deepEqual(choose([near, far], [make(11, [[[1, 128, { paid: true }]], [[2, 100]]])]), ['2 卖 11:1 0']);
  assert.deepEqual(choose([near, far], [transferOut(11, [[[1, 128]], [[2, 100]]])]), ['1 卖 11:2 0']);
});

test('只认一行时，以前配过的那一行按规则指到几张、最后还是配不上：又来的、规则只指到一个订单号的那一行照样配给它指的那张', () => {
  const rule = (refs, single = false) => ({ rule: { refs, single, lateDays: 14, earlyDays: 14 } });
  for (const [side, make, other] of [['sell', looseOut, 'buy'], ['buy', looseIn, 'sell']]) {
    // 两张单这一边相同、另一边不同：1 是 k1，2 是 k2。行 1 以前配过，行 2 又来。
    const target = (id, day, ref, more = {}) => order(id, day, { refs: [ref], pointed: { sell: side === 'sell', buy: side === 'buy' }, ...more });
    const [one, two] = [target(1, 100, 'k1'), target(2, 100, 'k2', { [other]: '999' })];
    const again = (first, second = rule(['k1'], true), day = 100) => make(13, [[[1, day, { paid: true, ...first }]], [[2, day, second]]]);
    const choose = (orders, tickets, more) => run(orders, tickets, more).pairs.map(({ order: id, ticket, rows, step }) => `${id} ${ticket}:${rows.join('+')} ${step}`);
    const wait = (item) => ({ shadows: [{ side, sell: { cur: item.sell.cur, amt: item.sell.amt }, buy: { cur: item.buy.cur, amt: item.buy.amt } }] });
    // 行 1 指到两张，另一边不同、分不出是哪张。
    assert.deepEqual(choose([one, two], [again(rule(['k1', 'k2']))]), ['1 13:2 rule'], side);
    // 行 1 只指到 1，可 1 要留给第②步还没确认的那一笔；规则只指到一个订单号的不受这一条限制。
    assert.deepEqual(choose([one], [again(rule(['k1', 'k9']))], wait(one)), ['1 13:2 rule'], side);
    // 又来的一行也指到几张、或超出规则的天数，仍不配；以前那一行自己配得上的，还是认它。
    assert.deepEqual(choose([one, two], [again(rule(['k1', 'k2']), rule(['k1']))]), [], side);
    assert.deepEqual(choose([one, two], [again(rule(['k1', 'k2']), rule(['k1'], true), 115)]), [], side);
    assert.deepEqual(choose([one, target(3, 100, 'k2')], [again(rule(['k1', 'k2']))]), ['1 13:1 rule'], side);
    // 行 1 只够得着 1，到最后一轮 1 被更近的 14 配走；行 2 只指到 2，2 也要留给还没确认的。
    const later = target(2, 110, 'k2', { [other]: '999' });
    assert.deepEqual(choose([one, later], [again(rule(['k1']), rule(['k2'], true), 110), make(14, 109, { row: rule(['k1']) })], { ...wait(later), profile: { direction: 'either' } }), ['1 14:14 rule', '2 13:2 rule'], side);
  }
});

test('多对1 里有一张单自己的收款来了两行、一行以前配过：几张单按那一行配得齐的，只这样配；配不齐才看又来的一行', () => {
  // 付款在第 100 天。收款一行以前配过、第 108 天，一行又来、第 100 天：第 90 天的平盘单只有又来的那行够得着，第 110 天的两行都够得着。
  const got = (id, day = 108) => [[[id, day, { paid: true }]], [[id + 1, 100]]];
  const pick = (orders, members) => run(orders, [], { blocks: [block(100, members)] }).pairs.filter(({ side }) => side === 'buy').map(({ order: id, ticket, rows, gap }) => `${id} ${ticket}:${rows.join('+')} ${gap}`);
  const [early, late, other] = [order(1, 90), order(3, 110), order(2, 100, double)];
  const single = [[...ONE, got(21)], TWO];
  assert.deepEqual(pick([early, late, other], single), ['3 11:21 -2'], '第 90 天的那张由又来的一行在前一轮就配得上，也不算数');
  assert.deepEqual(pick([early, other], single), ['1 11:22 10'], '以前那一行晚 18 天，配不齐，才认又来的一行');
  assert.deepEqual(pick([order(1, 100), other], single), ['1 11:21 8'], '晚 8 天要到第二轮：前一轮不先让又来的一行配');
  // 两张单各有这样的收款、却只有一张平盘单是以前那两行够得着的：按它们配不齐，两行都看。
  const two = [[...ONE, got(21)], [...ONE, got(31, 111)]];
  assert.deepEqual(pick([early, late], two), ['1 11:22 10', '3 12:31 1']);
  assert.deepEqual(pick([late, order(4, 112)], two), ['3 11:21 -2', '4 12:31 -1']);
});

test('留着的一边逐张看：规则指到的是哪张就留哪张，与单号先后无关', () => {
  // 12 的收款由规则指到 refs 是 a 的那张，付款、收款都晚 20 天；13、14 是没有网关单的付款。
  const rule = { refs: ['a'], single: true, lateDays: 14, earlyDays: 14 };
  const late = transfer(12, 120, 120);
  late.units.buy = unitOf(112, 'buy', '100', 120, { rule });
  for (const [first, second, free] of [['a', 'b', 2], ['b', 'a', 1]]) {
    const orders = [first, second].map((ref, at) => order(at + 1, 100, { refs: [ref], pointed: { sell: false, buy: true } }));
    assert.deepEqual(match(orders, [late, looseOut(13, 100), looseOut(14, 100)]), [`${free} 卖 13 精准 0`]);
  }
});

test('一笔内各行的先后不影响结果', () => {
  // 三笔各两行，只有 12 的第一行没有 ValueDate；两张平盘单，配哪两笔都一样好。
  const orders = [1, 2].map((id) => order(id, 100, { days: { settle: 100, bill: 100, trade: null, create: null, sellValue: null, buyValue: null } }));
  const paid = (id, isSwapped, value = 100) => { const rows = [[id * 10, 100, { value }], [id * 10 + 1, 101, { value: 101 }]]; return pay(id, [isSwapped ? rows.reverse() : rows]); };
  const plain = [paid(11), paid(12, false, null), paid(13)];
  for (const swapped of [[true, false, false], [false, true, false], [false, false, true], [true, true, true]]) {
    assert.deepEqual(match(orders, [paid(11, swapped[0]), paid(12, swapped[1], null), paid(13, swapped[2])]), match(orders, plain), String(swapped));
  }
});

test('随机数据：每一次求解都与对照实现推演的相同，打乱先后结果不变，各种情形都走到', () => {
  const coverage = createCoverage();
  for (let seed = 1; seed <= 1500; seed += 1) {
    const input = randomMatchInput(seed);
    const before = JSON.stringify(input);
    const result = matchGroup({ ...input, withTrace: true });
    assert.doesNotThrow(() => coverage.note(input, result), `种子 ${seed}`);
    const { int } = randomizer(seed);
    const shuffled = (list) => list.map((item) => [int(1000), item]).sort(([left], [right]) => left - right).map(([, item]) => item);
    const { pairs, ambiguous } = matchGroup({ ...input, orders: shuffled(input.orders), tickets: shuffled(input.tickets), blocks: shuffled(input.blocks) });
    assert.deepEqual([pairs, ambiguous], [result.pairs, result.ambiguous], `种子 ${seed}`);
    assert.equal(JSON.stringify(input), before, `种子 ${seed}：传进来的不能改`);
  }
  assert.deepEqual(coverage.missing(), []);
});
