'use strict';

// 平盘对账数据匹配·整条运行的随机数据与期望结果（只给测试用）：造几团互不相干的平盘单、流水、网关单，混在一个批次里运行；
// 期望的结果一团一团地算：归笔照对照实现（position-match-reference.js），配对用正式的纯函数、同时由对照实现核对它没有配错（一样好的配法有几种时，
// 对照不规定取哪一种），再与落库的结果逐条比。渠道、单号、金额均为虚构；同一个种子结果相同。
const { randomizer, randomProfile, numberTickets } = require('./position-match-random');
const { referenceBundle, referenceDeal, verifyMatch } = require('./position-match-reference');
const { matchGroup } = require('../../src/backend/position-recon/data-matching/match');
const { BOTH, P, F, order, writeoff, flow, gateway, dayOf, dateText, matchedRows, orderGaps, flowGaps } = require('./position-match-files');

const SIDES = ['sell', 'buy'];
const OFFSETS = [0, 0, 0, 0, 1, 2, 5, 7, 7, 8, 14, 15, 20, -1, -2, -5, -7, -8, -14, -15];
const PAYOUT = '换汇下发类-逐笔核对';
const dateOf = (day) => new Date(Date.UTC(2026, 9, 1) + day * 86400000).toISOString().slice(5, 10);
const otherSide = (side) => (side === 'sell' ? 'buy' : 'sell');
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round = (value) => Math.round(value * 100) / 100;

// 字段规则：流水的 CustomerRef 等于（或包含）平盘单的备注，其次流水的 PayeeName 等于平盘单的扩展信息。
const REFS = [{ field: 'CustomerRef', orderField: '备注' }, { field: 'ChannelOrderNo', orderField: '扩展信息' }];
function randomRules({ chance, pick }) {
  return SIDES.flatMap((side) => REFS.filter(() => chance(0.6)).map(({ field, orderField }) => ({ side, enabled: true, conditions: [{ field, operator: pick(['等于', '等于', '包含']), orderField }],
    lateDays: pick([14, 14, 3, 30]), earlyDays: pick([14, 14, 3]) })));
}

// 一团：几张平盘单、几张网关单、对着它们的流水。space 是这一团自己的金额，与别的团不重复，两三笔合起来也不会等于别的团的。
function addCluster(r, { channel, space, name }) {
  const { chance, pick, int } = r;
  const buyCur = pick(['HKD', 'HKD', 'CNY', 'CNH']);
  const shapes = [1, 2, 3].map((times) => ({ sell: ['USD', space * 1000 + 100 * times], buy: [buyCur, space * 7000 + 780 * times] }));
  const palette = pick([[0], [0], [0, 1], [0, 1, 2], [0, 0, 1]]).map((at) => shapes[at]);
  const mood = pick(['date', 'date', 'rule', 'origin', 'mixed']);
  const orders = []; const flows = []; const gateways = [];
  for (let at = 1 + int(4); at; at -= 1) {
    const index = orders.length;
    const shape = pick(palette);
    const buy = chance(0.12) ? [buyCur, shape.buy[1] + 10] : [buyCur === 'CNH' && chance(0.3) ? 'CNY' : buyCur, chance(0.03) ? 0 : shape.buy[1]];
    const day = 40 + index * pick([0, 1, 3, 9]) + int(3);
    const twin = index && chance(0.12) ? orders[index - 1].no : null;
    const info = { biz: `${name}P${pick(['a', 'b', 'c', 'd'])}${index}`, no: twin || `${name}N${9 - index}${int(9)}`, sell: shape.sell, buy, day, billDay: day + pick([0, 0, 0, 1, -1]), tradeDay: chance(0.1) ? null : day - int(3), valueDay: chance(0.1) ? null : day + int(3),
      main: chance({ date: 0.05, rule: 0.05, origin: 0.8, mixed: 0.4 }[mood]) ? pick([`${name}M${index}`, `${name}M${index}`, `${name}M0`, '/']) : null, refs: REFS.map((_ref, k) => (chance(0.7) ? `${name}R${k}${chance(0.12) ? 0 : index}` : null)) };
    orders.push(info);
  }
  let serial = 0;
  // 一行流水，照着 target 那张平盘单的日期造。
  const add = (side, amount, target, more = {}) => {
    const bill = target.day + pick(OFFSETS);
    const [cur, total] = [amount[0], amount[1] || 780];
    const fee = chance(0.12) ? pick([0.5, 1, -0.5]) : null;
    const isKept = fee !== null && chance(0.7); // 加上手续费才等于
    serial += 1;
    const useRef = { date: 0.05, rule: 0.7, origin: 0.05, mixed: 0.4 }[mood];
    flows.push({ biz: `${name}F${pick(['x', 'y', 'z'])}${serial}`, side, cur: cur === 'CNH' && chance(0.3) ? 'CNY' : cur, amount: round(isKept ? total - fee : total), fee: chance(0.03) ? 'bad' : fee, bill: chance(0.04) ? null : bill, value: chance(0.15) ? null : bill + pick([0, 0, 1, 2]),
      recon: `${name}X${serial}`, bank: 'HSBC-SG', merged: false, partial: false, pending: chance(0.05), wrongType: chance(0.02), link: [],
      main: chance({ date: 0.05, rule: 0.05, origin: 0.85, mixed: 0.4 }[mood]) ? target.main : null, refs: REFS.map((_ref, k) => (chance(useRef) ? (chance(0.85) ? target.refs[k] : `${name}R${k}9`) : null)), ...more });
  };
  // 一笔钱写成几行：一行、几行已合并、几行没合并、重复的两行。
  const spread = (side, [cur, total], target, link) => {
    const share = int(100);
    const recon = `${name}L${serial}`;
    if (share < 62 || !total) { add(side, [cur, total], target, { link }); return; }
    if (share < 88) {
      const merged = share < 80;
      const first = round(total * 0.4);
      const waits = merged && chance(0.2) ? pick([[true, false], [false, true], [true, true]]) : [false, false]; // 哪一行还没在第②步确认；同一笔的其余行就都凑不齐
      const partial = merged && (waits.includes(true) || chance(0.08));
      const common = { link, recon: merged || chance(0.5) ? recon : `${recon}z`, merged, partial };
      const main = chance(0.5) ? target.main : null;
      add(side, [cur, first], target, { ...common, pending: waits[0], main }); add(side, [cur, round(total - first)], target, { ...common, pending: waits[1], main: chance(0.8) ? main : null });
      return;
    }
    add(side, [cur, total], target, { link, recon }); add(side, [cur, total], target, { link, recon });
  };
  for (let at = int(5); at; at -= 1) {
    const target = pick(orders);
    const kind = pick(['transfer', 'transfer', 'inbound', 'outbound']);
    const other = chance(0.1) ? [target.buy[0], target.buy[1] + 10] : target.buy;
    const sides = kind === 'transfer' ? SIDES.filter((side) => chance(side === 'sell' ? 0.85 : 0.7)) : [kind === 'inbound' ? 'buy' : 'sell'];
    const blank = (side, money) => (sides.includes(side) || !chance(0.12) ? [money[0] === 'CNH' ? 'CNY' : money[0], money[1] || null] : pick([null, [money[0] === 'CNH' ? 'CNY' : money[0], null]]));
    const make = (aim, buy) => { const gate = gateway(`${name}G${gateways.length}`, blank('sell', aim.sell), blank('buy', buy), kind); gateways.push(gate); return gate; };
    const gate = make(target, other);
    if (chance(0.18)) { // 一行对两张单
      const second = pick(orders);
      const more = make(second, second.buy);
      const side = sides[0] || 'sell';
      const money = [target[side][0], round((gate[side]?.[1] ?? 100) + (more[side]?.[1] ?? 100))];
      add(side, money, target, { link: [gate, more] });
      if (kind === 'transfer' && chance(0.5)) for (const [one, aim] of [[gate, target], [more, second]]) if (chance(0.7)) spread(otherSide(side), aim[otherSide(side)], aim, [one]);
      continue;
    }
    for (const side of sides) spread(side, side === 'sell' ? target.sell : other, target, [gate]);
  }
  for (let at = int(3); at; at -= 1) { const target = pick(orders); const side = pick(SIDES); spread(side, target[side], target, []); }
  return { channel, name, orders, flows, gateways };
}

function randomRun(seed) {
  const r = randomizer(seed);
  const profile = { ...randomProfile(r, false), rules: r.chance(0.5) ? randomRules(r) : [] };
  const channels = [{ channel: 'FX-A', method: BOTH, sides: SIDES }, { channel: 'FX-B', method: PAYOUT, sides: ['sell'] }];
  const clusters = Array.from({ length: 2 + r.int(4) }, (_item, index) => addCluster(r, { channel: r.chance(0.75) ? 'FX-A' : 'FX-B', space: 10 ** index, name: `K${index}` }));
  return { profile, channels, clusters, shuffle: r.shuffle };
}
// 运行用的输入。shuffle：各行的先后打乱。
function inputOf({ profile, channels, clusters }, shuffle = (list) => list) {
  const textOf = (day) => (day === null ? null : dateText(dateOf(day)));
  const orders = clusters.flatMap(({ channel, orders: list }) => list.map((item) => order({ biz: item.biz, no: item.no, channel, sell: item.sell, buy: item.buy, settle: dateOf(item.day), bill: dateOf(item.billDay), main: item.main,
    交易时间: textOf(item.tradeDay), 创建时间: textOf(item.tradeDay), 'Valuedate(SELL)': textOf(item.valueDay), 'Valuedate(BUY)': textOf(item.valueDay), 备注: item.refs[0], 扩展信息: item.refs[1] })));
  const flows = clusters.flatMap(({ channel, flows: list }) => list.map((item) => flow({ biz: item.biz, [item.side]: [item.cur, item.amount], fx: channel, fee: item.fee, bill: item.bill === null ? null : dateOf(item.bill), value: item.value === null ? null : dateOf(item.value),
    recon: item.recon, bank: item.bank, merged: item.merged, partial: item.partial, pending: item.pending, link: item.link, main: item.main, CustomerRef: item.refs[0], ChannelOrderNo: item.refs[1],
    type: item.wrongType ? (item.side === 'sell' ? 'FX-buy' : 'FX-sell') : null })));
  return { orders: shuffle(orders), flows: shuffle(flows), channels: channels.map(({ channel, method }) => ({ channel, method })), config: { general: profile } };
}

// —— 期望的结果：一团一团照文字算 ——

const amountText = (value) => (value ? String(round(value)) : null);
const numberOf = (day) => (day === null ? null : dayOf(dateOf(day)));
const curOf = (cur) => (cur === 'CNH' ? 'CNY' : cur);
function expectedOf({ profile, channels, clusters }) {
  const pairs = []; const flowGaps = []; const openOrders = [];
  const sidesOf = new Map(channels.map(({ channel, sides }) => [channel, sides]));
  for (const { channel, orders, flows } of clusters) {
    const sides = sidesOf.get(channel);
    const ranked = [...orders].sort((a, b) => byText(a.no, b.no) || byText(a.biz, b.biz));
    const usesTwice = (main) => new Set(orders.filter((item) => item.main === main).map(({ no }) => no)).size > 1;
    // 参与的流水：第②步待确认的、只核对付款的渠道里的收款不参与。
    const mine = flows.filter((item) => !item.pending && sides.includes(item.side));
    // 字段规则：排在前面、指到了平盘单的那一组。
    const rules = profile.rules.map((rule, index) => ({ ...rule, index, at: REFS.findIndex(({ field }) => field === rule.conditions[0].field) }));
    const refId = new Map(); // 规则序号与取值 → 编号
    const pointsTo = (rule, item, target) => { const [left, right] = [item.refs[rule.at], target.refs[rule.at]]; return Boolean(left && right) && (rule.conditions[0].operator === '等于' ? left === right : left.includes(right)); };
    const ruleOf = (item) => {
      for (const rule of rules.filter(({ side }) => side === item.side)) {
        const hits = orders.filter((target) => pointsTo(rule, item, target));
        if (!hits.length) continue;
        const values = [...new Set(hits.map((target) => `${rule.index} ${target.refs[rule.at]}`))];
        for (const value of values) if (!refId.has(value)) refId.set(value, refId.size + 1);
        return { refs: values.map((value) => refId.get(value)), single: new Set(hits.map(({ no }) => no)).size === 1, lateDays: rule.lateDays, earlyDays: rule.earlyDays, hits };
      }
      return null;
    };
    const excluded = mine.filter((item) => item.wrongType && item.fee !== 'bad');
    for (const item of excluded) flowGaps.push([item.biz, 'type-direction']);
    const billOf = (item) => [item.recon, item.side, curOf(item.cur)].join();
    const broken = new Set(excluded.filter(({ merged }) => merged).map(billOf));
    const ruled = new Map(mine.map((item) => [item.biz, ruleOf(item)]));
    const rowOf = (item) => {
      const total = item.fee === 'bad' ? '' : amountText(item.amount + (item.fee || 0));
      const rule = ruled.get(item.biz);
      return { id: item.biz, bizId: item.biz, side: item.side, cur: curOf(item.cur), raw: item.cur, amt: amountText(item.amount), fee: total, reconId: item.recon, channelKey: item.bank, merged: item.merged,
        bad: total === '' ? 'fee-invalid' : item.merged && (item.partial || broken.has(billOf(item))) ? 'merged-incomplete' : '', orders: item.link.map(({ key }) => key), bill: numberOf(item.bill), value: numberOf(item.value),
        mainId: item.main && item.main !== '/' ? item.main : '', rule: rule ? { refs: rule.refs, single: rule.single, lateDays: rule.lateDays, earlyDays: rule.earlyDays } : null };
    };
    const kept = mine.filter((item) => !excluded.includes(item));
    const rows = kept.map(rowOf);
    const moneyOf = (money) => (money ? { cur: curOf(money[0]), amt: amountText(money[1]) } : null);
    const gatewaysOf = (items) => [...new Map(items.flatMap(({ link }) => link).map((gate) => [gate.key, { key: gate.key, kind: gate.kind, no: gate.no, transfer: gate.kind === 'transfer', sell: moneyOf(gate.sell), buy: moneyOf(gate.buy) }])).values()];
    const { tickets, blocks, pools, blocked } = referenceBundle({ rows, orders: gatewaysOf(kept) });
    for (const { rows: list, reason } of blocked) for (const { id } of list) flowGaps.push([id, reason]);
    for (const ticket of [...tickets, ...blocks.flatMap((block) => block.tickets)]) ticket.bound = null;
    const list = ranked.map((item, index) => {
      const bad = SIDES.some((side) => sides.includes(side) && !item[side][1]);
      const each = (value) => Object.fromEntries(SIDES.map((side) => [side, value(side)]));
      return { id: index + 1, no: item.no, sell: { cur: curOf(item.sell[0]), raw: item.sell[0], amt: amountText(item.sell[1]) }, buy: { cur: curOf(item.buy[0]), raw: item.buy[0], amt: amountText(item.buy[1]) },
        days: { settle: numberOf(item.day), bill: numberOf(item.billDay), trade: numberOf(item.tradeDay), create: numberOf(item.tradeDay), sellValue: numberOf(item.valueDay), buyValue: numberOf(item.valueDay) }, need: each((side) => !bad && sides.includes(side)), holders: { sell: [], buy: [] },
        mainId: item.main && item.main !== '/' && !usesTwice(item.main) ? item.main : '', pointed: each((side) => mine.some((entry) => entry.side === side && ruled.get(entry.biz)?.hits.includes(item))),
        refs: [...refId].filter(([value]) => rules.some((rule) => value === `${rule.index} ${item.refs[rule.at]}`)).map(([, id]) => id) };
    });
    referenceDeal(pools, list);
    numberTickets({ tickets, blocks });
    // 第②步待确认的流水留着的：与已确认的一起归笔，归出来含待确认流水的票（共用流水的几张单整组算，连同按合计找的那张）要找的四个值；还有它们对着的网关单自己的四个值。
    const waiting = flows.filter((item) => item.pending && sides.includes(item.side));
    const isWaiting = (unit) => Boolean(unit) && unit.alts.some((piece) => piece.rows.some(({ id }) => waiting.some(({ biz }) => biz === id)));
    const together = referenceBundle({ rows: [...kept, ...waiting].map(rowOf).map((row) => ({ ...row, bad: row.fee === '' ? 'fee-invalid' : '' })), orders: gatewaysOf([...kept, ...waiting]) });
    const waitingTickets = [...together.tickets.filter(({ units }) => isWaiting(units.sell) || isWaiting(units.buy)),
      ...together.blocks.filter((block) => [...block.shared.map(({ unit }) => unit), ...block.tickets.flatMap(({ units }) => [units.sell, units.buy])].some(isWaiting)).flatMap((block) => [...block.tickets, block.total]).filter(Boolean)];
    const shadows = [...waitingTickets.flatMap(({ keys, choices }) => [...keys, ...choices]).flatMap(({ sell, buy, counts }) => counts.map((side) => ({ side, sell, buy }))),
      ...waiting.flatMap((item) => item.link.map((gate) => ({ side: item.side, sell: moneyOf(gate.sell), buy: moneyOf(gate.buy) })))].filter(({ sell, buy }) => sell?.amt && buy?.amt);
    const input = { profile, orders: list, tickets, blocks, shadows, vetoes: [] };
    const result = matchGroup({ ...structuredClone(input), withTrace: true });
    verifyMatch(input, result);
    const found = result.pairs;
    // 主对账ID：共用流水的几张平盘单写同一个，按原主对账ID 配上的保留原值，其余取最小的业务订单号。
    const groups = ranked.map((_item, index) => index);
    const users = Map.groupBy(found.flatMap((pair) => pair.rows.map((id) => ({ id, at: pair.order - 1 }))), ({ id }) => id);
    for (let again = true; again;) { again = false; for (const list2 of users.values()) { const low = Math.min(...list2.map(({ at }) => groups[at])); for (const { at } of list2) if (groups[at] !== low) { groups[at] = low; again = true; } } }
    const idOf = (group) => { const origin = found.filter((pair) => pair.step === 'origin' && groups[pair.order - 1] === group).map((pair) => pair.order).sort((a, b) => a - b)[0]; return origin ? ranked[origin - 1].main : ranked[Math.min(...groups.map((value, at) => (value === group && found.some((pair) => pair.order === at + 1) ? at : Infinity)))].no; };
    for (const { order: at, side, rows: list2, exact, gap, step, stage, many, identity } of found) for (const id of list2) {
      pairs.push({ order: ranked[at - 1].biz, side, flow: id, hit: exact ? 'exact' : 'fuzzy', source: step, four: stage === 'four' ? 1 : 0, gap, many: many ? 1 : 0, identity, id: idOf(groups[at - 1]) });
    }
    for (const [index, item] of ranked.entries()) for (const side of sides) if (!found.some((pair) => pair.order === index + 1 && pair.side === side)) openOrders.push(`${item.biz} ${side}`);
  }
  return { pairs: pairs.sort((a, b) => byText(a.order, b.order) || byText(b.side, a.side) || byText(a.flow, b.flow)), flowGaps: flowGaps.sort((a, b) => byText(a[0], b[0])), openOrders: openOrders.sort() };
}

// —— 与期望逐条比，不同的写成文字；相同为空文本 ——

const PAIR_KEYS = ['order', 'side', 'flow', 'hit', 'source', 'four', 'gap', 'many', 'identity', 'id'];
const without = (list, others) => { const known = new Set(others); return list.filter((item) => !known.has(item)); };
function differences(name, wanted, found) {
  const [less, more] = [without(wanted, found), without(found, wanted)];
  return less.length || more.length || wanted.length !== found.length ? `${name}不同\n  少 ${less.join('\n     ')}\n  多 ${more.join('\n     ')}` : '';
}
function compareRun(expected, run) {
  const textOf = (row) => JSON.stringify(PAIR_KEYS.map((key) => row[key]));
  const gaps = new Map(flowGaps(run).map(({ flow: biz, reason }) => [biz, reason]));
  return differences('配对', expected.pairs.map(textOf), matchedRows(run).map(textOf))
    || differences('流水不配的原因', expected.flowGaps.map(([biz, reason]) => `${biz} ${reason}`), expected.flowGaps.map(([biz]) => `${biz} ${gaps.get(biz)}`))
    || differences('平盘单不平的一边', expected.openOrders, orderGaps(run).map((gap) => `${gap.order} ${gap.side}`).sort());
}

// —— 回导调整：随机造，照 spec §4.12 直接算出应有的结果 ——

const readRows = ({ query }) => ({
  orders: query("SELECT o.biz_id AS biz, c.name AS channel, c.sides, o.sell_cur, o.sell_amt, o.buy_cur, o.buy_amt, o.main_id AS main, o.auto_id AS auto, o.auto_hit AS autoHit, o.final_id AS id, o.hit FROM orders o JOIN channels c ON c.id = o.ch WHERE o.kind = 'matching' ORDER BY o.biz_id"),
  flows: query("SELECT f.biz_id AS biz, c.name AS channel, f.side, f.cur, f.fee, f.auto_id AS auto, f.auto_hit AS autoHit, f.final_id AS id, f.hit FROM flows f JOIN channels c ON c.id = f.ch WHERE f.kind = 'matching' ORDER BY f.biz_id")
});
// 取消几行、挪到别的组、归成新的一组、填和自动结果相同的。返回调整表的各行。
function randomAdjustments(seed, run) {
  const { chance, pick, int, shuffle } = randomizer(seed + 31);
  const { orders, flows } = readRows(run);
  const rows = new Map();
  const put = (make, biz, value) => rows.set(`${make === P} ${biz}`, make(biz, value));
  for (const channel of new Set(orders.map((row) => row.channel))) {
    const [mine, theirs] = [orders, flows].map((list) => list.filter((row) => row.channel === channel));
    const used = [...new Set([...mine, ...theirs].map(({ auto }) => auto).filter(Boolean))];
    const some = (list, most) => shuffle(list).slice(0, int(most));
    for (const row of some(mine, 3)) put(P, row.biz, chance(0.6) ? '' : pick([...used, `${channel}-new`]));
    for (const row of some(theirs, 3)) put(F, row.biz, chance(0.5) ? '' : pick([...used, `${channel}-new`]));
    if (!theirs.length || !chance(0.6)) continue;
    // 照样子归一组：金额相等的一张单与一行流水，或随便几张、几行。
    const order = pick(mine);
    const same = theirs.filter((row) => order[`${row.side}_cur`] === row.cur && order[`${row.side}_amt`] === row.fee);
    const value = pick([`${channel}-own`, ...used]);
    put(P, order.biz, value);
    if (chance(0.3)) put(P, pick(mine).biz, value);
    for (const row of [pick(same.length ? same : theirs), ...some(theirs, 2)]) put(F, row.biz, value);
    if (chance(0.3)) { const row = pick(mine); put(P, row.biz, row.auto); }
  }
  return shuffle([...rows.values()]);
}
const cents = (text) => (text === null || text === '' ? NaN : Math.round(Number(text) * 100));
// 每一种币种的净额都是 0 才算相等：平盘单记正、流水记负；有认不出的（NaN）不算。
const isBalanced = (list) => [...Map.groupBy(list, ({ cur }) => cur).values()].every((items) => items.reduce((sum, { amt, sign }) => sum + sign * cents(amt), 0) === 0);
// 应有的结果：{ rows: ['P 平盘单 主对账ID 命中类型'], open: ['平盘单 边'], diff: ['主对账ID 边'], gone: [流水], groups: [{ side, orders, flows }], cancelled: ['平盘单 流水'] }。
function expectedAfter(run, adjustments) {
  const { orders, flows } = readRows(run);
  const all = [...orders.map((row) => ({ ...row, type: 'P' })), ...flows.map((row) => ({ ...row, type: 'F' }))];
  const values = new Map(adjustments.map(([data, biz, value]) => [`${data === P('')[0] ? 'P' : 'F'} ${biz}`, value]));
  const touched = new Set(); // 动到的组
  for (const row of all) {
    row.id = values.get(`${row.type} ${row.biz}`) ?? row.auto;
    row.hit = row.autoHit;
    row.moved = row.id !== row.auto;
    if (row.moved) { row.hit = ''; for (const id of [row.auto, row.id]) if (id) touched.add(`${row.channel} ${id}`); }
  }
  const [open, diff, groups] = [[], [], []];
  const autoOpen = new Set(orderGaps(run).filter(({ reason }) => reason !== 'manual-diff').map((gap) => `${gap.order} ${gap.side}`));
  for (const [key, members] of Map.groupBy(all.filter(({ id }) => id), (row) => `${row.channel} ${row.id}`)) {
    const [mine, theirs] = ['P', 'F'].map((type) => members.filter((row) => row.type === type));
    if (!touched.has(key)) { for (const { biz } of mine) for (const side of SIDES) if (autoOpen.has(`${biz} ${side}`)) open.push(`${biz} ${side}`); continue; }
    for (const row of members) [row.id, row.hit] = mine.length && theirs.length ? [row.id, 'manual'] : ['', ''];
    if (!mine.length || !theirs.length) continue;
    for (const side of JSON.parse(mine[0].sides)) {
      const got = theirs.filter((row) => row.side === side);
      if (!got.length) { open.push(...mine.map(({ biz }) => `${biz} ${side}`)); continue; }
      groups.push({ side, orders: mine.map(({ biz }) => biz), flows: got.map(({ biz }) => biz) });
      if (!isBalanced([...mine.map((row) => ({ cur: row[`${side}_cur`], amt: row[`${side}_amt`], sign: 1 })), ...got.map((row) => ({ cur: row.cur, amt: row.fee, sign: -1 }))])) diff.push(`${mine[0].id} ${side}`);
    }
  }
  for (const row of all) if (row.type === 'P' && !row.id) open.push(...JSON.parse(row.sides).map((side) => `${row.biz} ${side}`));
  const idOf = new Map(all.map((row) => [`${row.type} ${row.biz}`, row.id]));
  const together = ({ order, flow }) => idOf.get(`P ${order}`) !== '' && idOf.get(`P ${order}`) === idOf.get(`F ${flow}`);
  const cancelled = [...new Set(matchedRows(run).filter((pair) => !together(pair)).map((pair) => `${pair.order} ${pair.flow}`))].sort();
  return { rows: all.map((row) => `${row.type} ${row.biz} ${row.id} ${row.hit}`).sort(), open: open.sort(), diff: diff.sort(), gone: all.filter((row) => row.type === 'F' && !row.id).map(({ biz }) => biz).sort(), groups, cancelled };
}
function compareAdjusted(expected, run) {
  const { orders, flows } = readRows(run);
  const gaps = orderGaps(run);
  const pairs = matchedRows(run).filter(({ hit }) => hit === 'manual');
  const problem = differences('每行的去向', expected.rows, [...orders.map((row) => `P ${row.biz} ${row.id} ${row.hit}`), ...flows.map((row) => `F ${row.biz} ${row.id} ${row.hit}`)].sort())
    || differences('平盘单缺的一边', expected.open, gaps.filter(({ reason }) => reason !== 'manual-diff').map((gap) => `${gap.order} ${gap.side}`).sort())
    || differences('合计不等的', expected.diff, gaps.filter(({ reason }) => reason === 'manual-diff').map((gap) => `${orders.find(({ biz }) => biz === gap.order).id} ${gap.side}`).sort())
    || differences('流水不平', expected.gone, flowGaps(run).map((gap) => gap.flow).sort())
    || differences('取消过的', expected.cancelled, run.query('SELECT order_biz AS "order", flow_biz AS flow FROM vetoes WHERE active = 1').map((row) => `${row.order} ${row.flow}`).sort());
  if (problem) return problem;
  // 归在一起的每张单、每行流水都出现在明细里，而且不与组外的写在一起。
  for (const { side, orders: mine, flows: theirs } of expected.groups) {
    const rows = pairs.filter((pair) => pair.side === side && mine.includes(pair.order));
    if (rows.some((pair) => !theirs.includes(pair.flow)) || new Set(rows.map((pair) => pair.order)).size !== mine.length || new Set(rows.map((pair) => pair.flow)).size !== theirs.length) return `明细不全：${side} ${mine} 对 ${theirs}，实际 ${JSON.stringify(rows)}`;
  }
  return '';
}

// —— 不平说明 ——

// 说明里点到的事都要是真的：不经过被测的查找，直接看结果里的各行自己算。返回不实的说明。
// seen 记下核对过哪几种说法：说明的文字改了、这里没有跟着改的，用例靠它发现。
function checkNotes({ query }, seen = new Set()) {
  const flows = query('SELECT biz_id AS biz, ch, kind, side, cur, amt, fee, link FROM flows');
  const orders = query("SELECT biz_id AS biz, order_no AS no, ch, sell_cur, sell_amt, buy_cur, buy_amt FROM orders WHERE kind = 'matching'");
  const pairs = query('SELECT o.biz_id AS "order", o.order_no AS no, p.side, f.biz_id AS flow FROM pairs p JOIN orders o ON o.seq = p.oseq JOIN flows f ON f.id = p.flow WHERE p.active = 1');
  const links = Map.groupBy(query('SELECT * FROM links'), ({ link }) => link);
  const paired = new Set(pairs.map(({ flow: biz }) => biz));
  const moneyOf = (row, side) => [row[`${side}_cur`], row[`${side}_amt`]];
  const isSame = ([cur, amt], [otherCur, otherAmt]) => cur === otherCur && amt === otherAmt;
  const ownOf = (item) => [item.cur, item.fee || item.amt];
  const gatesOf = (item) => links.get(item.link) || [];
  // 流水的网关单里金额等于它的那几张，没有的是全部；另一边有流水的按那几行实际的金额，没有的按网关单上的。
  const mineOf = (item) => { const same = gatesOf(item).filter((gate) => [item.fee, item.amt].some((amt) => isSame(moneyOf(gate, item.side), [item.cur, amt]))); return same.length ? same : gatesOf(item); };
  const fits = (gate, row, side) => {
    const wanted = moneyOf(row, otherSide(side));
    const [cur, amt] = moneyOf(gate, otherSide(side));
    const paid = flows.filter((item) => item.kind === 'matching' && item.side === otherSide(side) && gatesOf(item).some(({ key }) => key === gate.key)).map(ownOf);
    if (cur !== '' && cur !== wanted[0]) return false;
    return paid.length ? paid.some((money) => isSame(money, wanted)) : cur === '' || amt === null || amt === wanted[1];
  };
  const isMatch = (item, row, side) => item.ch === row.ch && item.kind === 'matching' && item.side === side && item.cur !== '' && item.amt !== null && isSame(ownOf(item), moneyOf(row, side)) && (item.link === '' || mineOf(item).some((gate) => fits(gate, row, side)));
  const namesOf = (text) => text.replace(/ 等 \d+ 个$/, '').split('、').map((name) => name.replace(/^(流水|平盘单) /, ''));
  const isPaired = (no, names) => names.every((name) => pairs.some((pair) => (pair.no || pair.order) === no && pair.flow === name)); // 两边都配了的，点名时写在一起

  const wrong = [];
  const check = (isTrue, text) => { if (!isTrue) wrong.push(text); };
  const isClean = (note) => !/undefined|null|NaN|\[object|[\u4e00-\u9fff] +[\u4e00-\u9fff]/.test(note);
  for (const { biz, side, reason, note } of query('SELECT o.biz_id AS biz, g.side, g.reason, g.note FROM order_gaps g JOIN orders o ON o.seq = g.oseq WHERE g.active = 1')) {
    const text = `平盘单 ${biz} ${side} ${reason}：${note}`;
    const row = orders.find((item) => item.biz === biz);
    check((note !== '' || reason === 'invalid') && isClean(note), text);
    if (/^没有(卖出|买入) \S+ \S+（/.test(note)) { seen.add('没有这样的流水'); check(!flows.some((item) => isMatch(item, row, side) && !paired.has(item.biz)), `${text} ⇒ 有没配上的`); }
    const given = note.match(/^币种金额相同的流水 (.+?) ?配给了平盘单 (\S+)$/);
    if (given) { seen.add('流水配给了别的'); check(isPaired(given[2], namesOf(given[1])), `${text} ⇒ 没有配给它`); }
  }
  for (const { biz, side, reason, note } of query('SELECT f.biz_id AS biz, f.side, g.reason, g.note FROM flow_gaps g JOIN flows f ON f.id = g.flow WHERE g.active = 1')) {
    const text = `流水 ${biz} ${reason}：${note}`;
    const item = flows.find((row) => row.biz === biz);
    check((note !== '' || reason === 'invalid') && isClean(note), text);
    const none = note.match(/^没有(卖出|买入) (\S+) (\S+?)(?:、(?:卖出|买入) (.+?))? 的平盘单$/);
    if (none) {
      seen.add('没有这样的平盘单');
      const others = none[4] ? none[4].split(' 或 ').map((money) => money.split(' ')) : [];
      check(!orders.some((row) => row.ch === item.ch && isSame(moneyOf(row, side), [none[2], none[3]]) && (!others.length || others.some(([cur, amt]) => row[`${otherSide(side)}_cur`] === cur && (!amt || row[`${otherSide(side)}_amt`] === amt)))), `${text} ⇒ 其实有`);
    }
    const taken = note.match(/平盘单 (\S+) 的币种金额相同，已经配给流水 ([^。；]+?)$/);
    if (taken) { seen.add('平盘单配给了别的'); check(isPaired(taken[1], namesOf(taken[2])), `${text} ⇒ 没有配给它`); }
  }
  return wrong;
}

// —— 连续几个批次 ——

// 几次运行的输入：第一次多数都在；以后有的行这次不在、有的临时不能自动配（借贷方向与 FundType 相反、第①步只处理了一部分、同一笔的子账单有一行待确认），收款可以晚到，数据本身不变。
// 另有一行付款付两三张调拨单，收款合成一笔，第二次才到。
function randomSequence(seed, rounds = 3) {
  const { chance, pick, int } = randomizer(seed * 7919 + 11);
  const channels = chance(0.5) ? [{ channel: 'FX-A', method: PAYOUT }] : null;
  const dayOfMonth = () => `12-${10 + int(4)}`;
  const tickets = Array.from({ length: 3 + int(4) }, (_item, at) => ({ at, usd: 100 * (1 + int(2)), day: dayOfMonth(), isSplit: chance(0.25), hasReceipt: chance(0.6) }));
  const parts = Array.from({ length: chance(0.6) ? 2 + int(2) : 0 }, (_item, at) => ({ at, usd: 10 * (1 + int(4)), day: dayOfMonth() }));
  const [sum, late] = [parts.reduce((total, { usd }) => total + usd, 0), dayOfMonth()];
  const [money, hkd] = [(usd) => ['USD', usd], (usd) => ['HKD', round(usd * 7.8)]];
  const links = parts.map(({ at, usd }) => gateway(`B${at}`, money(usd), hkd(usd)));
  const extra = parts.length && chance(0.5) ? [{ name: 'X', ...pick(parts), day: dayOfMonth() }] : [];
  return Array.from({ length: rounds }, (_item, index) => {
    const isFirst = index === 0;
    const [orders, flows, writeoffs] = [[], [], []];
    const isHere = () => isFirst || chance(0.8);
    const isOff = (share) => !isFirst && chance(share);
    const addOrder = (biz, usd, day) => {
      if (!isHere()) return;
      orders.push(order({ biz, no: `N-${biz}`, sell: money(usd), buy: hkd(usd), settle: day }));
      if (isOff(0.1)) writeoffs.push(writeoff({ no: `N-${biz}`, key: `${biz}-1` }), writeoff({ no: `N-${biz}`, key: `${biz}-2`, done: true }));
    };
    for (const { at, usd, day, isSplit, hasReceipt } of tickets) {
      const base = { bill: day, link: gateway(`T${at}`, money(usd), hkd(usd)) };
      addOrder(`P${at}`, usd, day);
      if (isSplit) {
        const isShort = isOff(0.3);
        flows.push(...[0.4, 0.6].map((share, part) => flow({ biz: `F${at}-${part}`, sell: money(usd * share), recon: `R${at}`, merged: true, partial: isShort, pending: isShort && part === 1, ...base })));
      } else if (isHere()) flows.push(flow({ biz: `F${at}`, sell: money(usd), ...base, ...(isOff(0.25) ? { type: 'FX-buy' } : {}) }));
      if (!channels && hasReceipt && (!isFirst || chance(0.5))) flows.push(flow({ biz: `G${at}`, buy: hkd(usd), ...base }));
    }
    for (const { at, usd, day } of parts) addOrder(`Q${at}`, usd, day);
    for (const { name, usd, day } of extra) if (!isFirst) addOrder(name, usd, day);
    if (parts.length) {
      flows.push(flow({ biz: 'B-out', sell: money(sum), link: links, bill: '12-10' }));
      if (!channels && !isFirst) flows.push(flow({ biz: 'B-in', buy: hkd(sum), link: links, bill: late }));
    }
    return { channels, orders, flows, writeoffs };
  });
}

module.exports = { randomRun, inputOf, expectedOf, compareRun, randomAdjustments, expectedAfter, compareAdjusted, checkNotes, randomSequence };
