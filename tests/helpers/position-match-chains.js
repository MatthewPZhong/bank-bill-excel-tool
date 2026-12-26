'use strict';

// 平盘对账数据匹配·接着以前的批次再跑：随机造一串运行，照 changes/v3.2.38/feat/position-data-matching/techdoc.md §5.6 的文字另写一份对照（只给测试用）。
// 不看正式实现怎么分群、怎么预筛：以前的批次整份读进来，可以放开的组先全放开，整个渠道重配，没有用着的收回来，再来一遍，直到不用再收。
// 归笔、换着归照对照实现（position-match-reference.js）；配对用正式的纯函数、由对照核对没有配错（一样好的配法有几种时，对照不规定取哪一种）。渠道、单号、金额均为虚构；同一个种子结果相同。
const { randomizer, randomProfile, numberTickets } = require('./position-match-random');
const { referenceBundle, referenceDeal, verifyMatch } = require('./position-match-reference');
const { matchGroup } = require('../../src/backend/position-recon/data-matching/match');
const { createGaps, combineGaps } = require('../../src/backend/position-recon/data-matching/dates');
const { normalizeProfile } = require('../../src/backend/position-recon/data-matching/config');
const { BOTH, order, writeoff, flow, gateway, dayOf, dateText, matchedRows, orderGaps, flowGaps } = require('./position-match-files');

const SIDES = ['sell', 'buy'];
const PAYOUT = '换汇下发类-逐笔核对';
const TRANSFER = 'transfer:';
const IN_PLAY = ['', 'fee-invalid', 'merged-incomplete']; // 能拿去归笔的
const otherSide = (side) => (side === 'sell' ? 'buy' : 'sell');
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round = (value) => Math.round(value * 100) / 100;
const textOf = (value) => (value ? String(round(value)) : null);
const curOf = (cur) => (cur === 'CNH' ? 'CNY' : cur);
const dateOf = (day) => new Date(Date.UTC(2026, 10, 20) + day * 86400000).toISOString().slice(5, 10);
const numberOf = (day) => (day === null ? null : dayOf(dateOf(day)));
const addUp = (list) => String(round(list.reduce((sum, amt) => sum + Number(amt), 0)));

// —— 造数 ——

const SHAPES = [{ sell: ['USD', 100], buy: ['HKD', 780] }, { sell: ['USD', 100], buy: ['HKD', 781] }, { sell: ['USD', 200], buy: ['HKD', 1560] }];
const REFS = ['CustomerRef', '备注'];
// 一串运行用的各行。first 是第一次出现在第几次运行里；同一行前后几次都是同一个对象，变动直接改在上面。
function createChain(seed) {
  const r = randomizer(seed * 6007 + 5);
  const { chance, pick, int } = r;
  // 一半的专看放开：先少写原主对账ID，两次运行之间再成对地写上，金额种类也少，配过的才会让出来。
  const isDense = chance(0.5);
  const palette = pick(isDense ? [[0, 0, 0, 1], [0]] : [[0, 0, 0, 1], [0, 0, 1, 2], [0, 0, 2], [0]]).map((at) => SHAPES[at]);
  const useRules = chance(0.25);
  const payout = chance(0.25);
  const channels = [{ channel: 'FX-A', method: payout ? PAYOUT : BOTH, sides: payout ? ['sell'] : SIDES }, { channel: 'FX-B', method: BOTH, sides: SIDES }];
  const profile = { ...(chance(0.6) ? normalizeProfile({}, '') : randomProfile(r, false)), rules: useRules ? [{ side: pick(SIDES), enabled: true, conditions: [{ field: REFS[0], operator: '等于', orderField: REFS[1] }], lateDays: 14, earlyDays: 14 }] : [] };
  const wide = pick([1, 1, 3, 6]);
  const channelOf = () => (chance(isDense ? 0.98 : 0.92) ? 'FX-A' : 'FX-B');
  const mainOf = (share) => (chance(share) ? `M${int(3)}` : null);
  const firstOf = () => pick([0, 0, 0, 1, 1, 2]);
  const share = isDense ? 0.1 : pick([0.15, 0.4, 0.6]); // 写着原主对账ID 的有多少
  const orders = []; const flows = []; const gates = [];
  for (let at = 2 + int(4); at; at -= 1) {
    const index = orders.length;
    const shape = pick(palette);
    const day = 30 + int(4) * wide;
    orders.push({ biz: `P${pick(['a', 'b', 'c'])}${index}`, no: index && chance(0.06) ? orders[index - 1].no : `N${9 - index}`, ch: channelOf(), sell: shape.sell, buy: shape.buy, day, main: mainOf(share), partly: false, ref: `R${index}`, first: firstOf() });
  }
  const addFlow = (side, [cur, total], more = {}) => {
    const fee = chance(0.08) ? pick([1, -1]) : null;
    const item = { biz: `F${pick(['x', 'y', 'z'])}${flows.length}`, ch: channelOf(), side, cur, amount: round(chance(0.7) && fee ? total - fee : total), fee, bill: 30 + int(5) * wide - pick([0, 0, 0, 2]), main: mainOf(share), recon: chance(0.2) ? `X${int(2)}` : `Y${flows.length}`, bank: 'HSBC-SG',
      merged: false, partial: false, pending: false, wrongType: false, link: [], ref: useRules && chance(0.4) ? `R${int(orders.length)}` : null, first: firstOf(), ...more };
    flows.push(item);
  };
  // 一笔钱：一行、几行已合并、几行没合并、又来一行。
  const spread = (side, money, link) => {
    const [cur, total] = money;
    const kind = int(100);
    if (kind < 60) { addFlow(side, money, { link }); return; }
    if (kind < 80) {
      const more = { link, recon: `L${flows.length}`, merged: true, main: mainOf(share), ...(chance(0.7) ? { first: firstOf() } : {}) };
      addFlow(side, [cur, round(total * 0.4)], more); addFlow(side, [cur, round(total * 0.6)], more);
      return;
    }
    if (kind < 87) { addFlow(side, [cur, round(total * 0.4)], { link }); addFlow(side, [cur, round(total * 0.6)], { link }); return; }
    const recon = `L${flows.length}`;
    addFlow(side, money, { link, recon }); addFlow(side, money, { link, recon });
  };
  const makeGate = () => { const shape = pick(palette); const kind = pick(['transfer', 'transfer', 'transfer', 'outbound', 'inbound']); const gate = gateway(`T${gates.length}`, shape.sell, shape.buy, kind); gates.push(gate); return gate; };
  const sidesOf = (gate) => (gate.kind === 'transfer' ? SIDES : [gate.kind === 'outbound' ? 'sell' : 'buy']);
  for (let at = 1 + int(4); at; at -= 1) {
    const gate = makeGate();
    if (chance(isDense ? 0.35 : 0.2)) { // 一行付几张单
      const more = makeGate();
      const side = pick(SIDES);
      if (sidesOf(gate).includes(side) && sidesOf(more).includes(side)) {
        spread(side, [gate[side][0], gate[side][1] + more[side][1]], [gate, more]);
        for (const one of [gate, more]) if (one.kind === 'transfer' && chance(0.5)) spread(otherSide(side), one[otherSide(side)], [one]);
        continue;
      }
    }
    for (const side of sidesOf(gate)) if (chance(side === 'sell' ? 0.9 : 0.7)) spread(side, gate[side], [gate]);
  }
  for (let at = int(3); at; at -= 1) { const side = pick(SIDES); spread(side, pick(palette)[side], []); }

  // 两次运行之间的变动。
  const isLinkable = (gate, side) => sidesOf(gate).includes(side);
  function change() {
    const [target, item] = [pick(orders), flows.length ? pick(flows) : null];
    const kind = int(100);
    if (kind < 22 || !item) target.main = chance(0.75) ? `M${int(3)}` : null;
    else if (kind < 55) item.main = chance(0.8) ? (chance(0.6) ? target.main : `M${int(3)}`) : null;
    else if (kind < 72) { const list = r.shuffle(gates.filter((gate) => isLinkable(gate, item.side))); item.link = list.slice(0, pick([0, 1, 1, 1, 2])); }
    else if (kind < 78) item.fee = pick([null, 1, -1, 'bad']);
    else if (kind < 82) item.wrongType = !item.wrongType;
    else if (kind < 85) target.partly = !target.partly;
    else if (kind < 88) item.pending = !item.pending;
    else if (kind < 91) item.ch = item.ch === 'FX-A' ? 'FX-B' : 'FX-A';
    else if (kind < 93) target.ch = target.ch === 'FX-A' ? 'FX-B' : 'FX-A';
    else if (kind < 96) item.partial = item.merged && !item.partial;
    else { const gate = pick(gates); const shape = pick(SHAPES); if (gate.kind === 'transfer') Object.assign(gate, { sell: shape.sell, buy: shape.buy }); }
  }
  // 给一张平盘单与币种相同的流水写上同一个值：一边或两边，网关单对得上的优先，已合并的多半整笔写。
  function agree() {
    const target = pick(orders);
    const value = chance(0.85) ? `A${orders.indexOf(target)}` : `M${int(3)}`;
    if (chance(0.9)) target.main = value;
    const gate = chance(0.6) ? pick([...gates.filter(({ sell, buy }) => sell[1] === target.sell[1] && buy[1] === target.buy[1]), null]) : null;
    for (const side of pick([SIDES, SIDES, ['sell'], ['buy']])) {
      const fit = flows.filter((item) => item.side === side && item.cur === target[side][0] && (!gate || item.link.includes(gate)));
      if (!fit.length) continue;
      const item = pick(fit);
      for (const row of flows) if (row === item || (item.merged && row.recon === item.recon && row.side === side && chance(0.85))) row.main = value;
    }
  }
  let index = -1;
  return { r, rounds: 3 + int(2),
    // 下一次运行的各行（抄一份，后面的变动不影响它）。
    next() {
      index += 1;
      if (index) for (let at = int(isDense ? 3 : 4); at; at -= 1) change();
      if (index && isDense) for (let at = 1 + int(3); at; at -= 1) agree();
      const isHere = (row) => row.first <= index && !(index && chance(0.1));
      return structuredClone({ profile, channels, orders: orders.filter(isHere), flows: flows.filter(isHere) });
    } };
}
// 运行用的输入。
function chainInput({ profile, channels, orders, flows }, shuffle = (list) => list) {
  const writeoffs = [...new Set(orders.filter(({ partly }) => partly).map(({ no }) => no))].flatMap((no) => [writeoff({ no, key: `${no}-1` }), writeoff({ no, key: `${no}-2`, done: true })]);
  return { channels: channels.map(({ channel, method }) => ({ channel, method })), config: { general: profile }, writeoffs,
    orders: shuffle(orders.map((item) => order({ biz: item.biz, no: item.no, channel: item.ch, sell: item.sell, buy: item.buy, settle: dateOf(item.day), main: item.main, 交易时间: dateText(dateOf(item.day)), 创建时间: dateText(dateOf(item.day)),
      'Valuedate(SELL)': dateText(dateOf(item.day)), 'Valuedate(BUY)': dateText(dateOf(item.day)), [REFS[1]]: item.ref }))),
    flows: shuffle(flows.map((item) => flow({ biz: item.biz, [item.side]: [item.cur, item.amount], fx: item.ch, fee: item.fee, bill: dateOf(item.bill), recon: item.recon, bank: item.bank, merged: item.merged, partial: item.partial, pending: item.pending, link: item.link, main: item.main,
      [REFS[0]]: item.ref, type: item.wrongType ? (item.side === 'sell' ? 'FX-buy' : 'FX-sell') : null }))) };
}

// —— 以前的批次 ——

const readBatch = ({ query }) => {
  const list = (sql) => query(sql);
  const links = Map.groupBy(list('SELECT link, key, kind, order_no AS no FROM links ORDER BY link, n'), ({ link }) => link);
  return {
    orders: list('SELECT o.seq, o.biz_id AS biz, o.order_no AS no, c.name AS ch, o.kind, o.bad, o.final_id AS id, o.main_id AS main, o.sell_cur, o.sell_amt, o.buy_cur, o.buy_amt FROM orders o JOIN channels c ON c.id = o.ch'),
    flows: list('SELECT f.id AS seq, f.biz_id AS biz, c.name AS ch, f.kind, f.side, f.cur, f.amt, f.fee, f.main_id AS main, f.final_id AS id, f.recon_id AS recon, f.bank_key AS bank, f.merged, f.link FROM flows f LEFT JOIN channels c ON c.id = f.ch').map((row) => ({ ...row, gates: links.get(row.link) || [] })),
    pairs: list('SELECT oseq, side, flow, hit, four, identity FROM pairs WHERE active = 1'),
    orderGaps: list('SELECT oseq, side, reason, held FROM order_gaps WHERE active = 1'), flowGaps: list('SELECT flow, reason, held FROM flow_gaps WHERE active = 1'),
    vetoes: list('SELECT order_biz AS "order", flow_biz AS flow FROM vetoes WHERE active = 1')
  };
};
// 标识说的是不是（也含）这张网关单：就是它，或几张单按合计配的、里面有它。
const isUsing = (identity, { key, kind, no }) => identity === key || (identity.startsWith(`${kind}:`) && identity.slice(kind.length + 1).split('+').includes(no) && identity.includes('+'));
const isSettledGap = ({ held, reason }) => !held && reason !== 'prior-batch';

// 本次的各行：平盘单排好先后（id 从 1 起），流水写成比较用的样子。
function readRound({ channels, orders, flows }) {
  const sidesOf = new Map(channels.map(({ channel, sides }) => [channel, sides]));
  const money = ([cur, amt]) => ({ cur: curOf(cur), raw: cur, amt: textOf(amt) });
  // 同一订单号只要有一行是第①步只处理了一部分的，这个订单号的都不能自动配。
  const partly = new Set(orders.filter((item) => item.partly).map((item) => `${item.no}`));
  return {
    orders: [...orders].sort((a, b) => byText(a.no, b.no) || byText(a.biz, b.biz)).map((item, at) => ({ ...item, id: at + 1, sell: money(item.sell), buy: money(item.buy), sides: sidesOf.get(item.ch), main: item.main || '', bad: partly.has(item.no) ? 'partly-written-off' : '', prior: {} })),
    flows: flows.map((item) => {
      const fee = item.fee === 'bad' ? '' : textOf(item.amount + (item.fee || 0));
      const bad = fee === '' ? 'fee-invalid' : item.wrongType ? 'type-direction' : item.merged && item.partial ? 'merged-incomplete' : '';
      return { ...item, id: item.biz, cur: curOf(item.cur), raw: item.cur, amt: textOf(item.amount), fee, main: item.main || '', bad, isMatching: !item.pending && sidesOf.get(item.ch).includes(item.side), link: item.link.map(({ key }) => key).join('|'), gates: item.link, prior: null };
    })
  };
}

// —— §5.6 各步 ——

// 每一行最近一次有结论的批次。
function findConclusions(now, olds) {
  for (const item of now.orders) for (const side of item.sides) {
    olds.some(({ orders, pairs, orderGaps: gaps }, batch) => {
      const old = orders.find((row) => row.biz === item.biz && row.kind === 'matching');
      if (!old) return false;
      const matched = pairs.some((pair) => pair.oseq === old.seq && pair.side === side);
      if (!matched && !(old.bad !== 'biz-id' && gaps.some((gap) => gap.oseq === old.seq && gap.side === side && isSettledGap(gap)))) return false;
      const changed = old.ch !== item.ch || SIDES.some((at) => old[`${at}_cur`] !== item[at].cur || old[`${at}_amt`] !== item[at].amt);
      item.prior[side] = { batch, old, matched, changed, same: !changed && old.main === item.main };
      return true;
    });
  }
  for (const item of now.flows.filter(({ isMatching }) => isMatching)) {
    olds.some(({ flows, flowGaps: gaps }, batch) => {
      const old = flows.find((row) => row.biz === item.biz && row.kind === 'matching');
      if (!old || !(old.id !== '' || gaps.some((gap) => gap.flow === old.seq && isSettledGap(gap)))) return false;
      const changed = old.ch !== item.ch || old.side !== item.side || old.cur !== item.cur || old.amt !== item.amt || old.fee !== item.fee;
      item.prior = { batch, old, matched: old.id !== '', changed, relinked: old.link !== item.link, same: !changed && old.main === item.main };
      return true;
    });
  }
}
// 那次写同一个主对账ID 的，每一边一组。members 里 row 是这次的行，认不到为 null。
function findGroups(now, olds) {
  const groups = new Map();
  const seen = (batch, ch, id, side) => { const key = JSON.stringify([batch, ch, id, side]); if (!groups.has(key)) groups.set(key, { batch, ch, id, side }); };
  for (const item of now.orders) for (const [side, { batch, old, matched }] of Object.entries(item.prior)) if (matched) seen(batch, old.ch, old.id, side);
  for (const { prior } of now.flows) if (prior?.matched) seen(prior.batch, prior.old.ch, prior.old.id, prior.old.side);
  for (const group of groups.values()) {
    const { orders, flows, pairs } = olds[group.batch];
    const isIn = (row) => row.ch === group.ch && row.id === group.id;
    group.orders = orders.filter((old) => isIn(old) && pairs.some((pair) => pair.oseq === old.seq && pair.side === group.side))
      .map((old) => ({ old, row: now.orders.find((item) => item.prior[group.side]?.batch === group.batch && item.prior[group.side].old === old) || null }));
    group.flows = flows.filter((old) => isIn(old) && old.side === group.side).map((old) => ({ old, row: now.flows.find((item) => item.prior?.batch === group.batch && item.prior.old === old) || null }));
    group.pairs = pairs.filter((pair) => pair.side === group.side && group.orders.some(({ old }) => old.seq === pair.oseq)).map((pair) => ({ ...pair }));
    group.manual = group.pairs.some(({ hit }) => hit === 'manual');
    const members = [...group.orders.map((member) => ({ ...member, prior: member.row?.prior[group.side] })), ...group.flows.map((member) => ({ ...member, prior: member.row?.prior }))];
    group.state = members.some(({ prior }) => prior?.changed) ? 'changed' : members.some(({ row }) => !row || (row.bad !== '' && !group.manual)) ? 'closed' : 'carry';
    for (const { row } of group.orders) if (row) row.prior[group.side].group = group;
    for (const { row } of group.flows) if (row) row.prior.group = group;
  }
  return [...groups.values()];
}
// 对着的网关单与那次不同了：标识照这次的重算。
function renewIdentities(groups) {
  const renewed = [];
  for (const group of groups.filter(({ state }) => state !== 'changed')) {
    const rowOf = (pair) => group.flows.find(({ old }) => old.seq === pair.flow)?.row || null;
    for (const pairs of Map.groupBy(group.pairs, ({ oseq }) => oseq).values()) {
      const here = pairs.filter(rowOf);
      if (!here.some((pair) => rowOf(pair).prior.relinked)) continue;
      const change = (list, identity) => { for (const pair of list) if (pair.identity !== identity) { pair.identity = identity; renewed.push({ group, pair }); } };
      if (group.manual) {
        for (const pair of here) { const { gates } = rowOf(pair); if (!gates.some(({ key }) => key === pair.identity)) change([pair], gates.length === 1 ? gates[0].key : ''); }
        continue;
      }
      const [{ identity }] = pairs;
      const lists = here.map((pair) => rowOf(pair).gates);
      const [kind, nos] = [identity.slice(0, identity.indexOf(':')), identity.slice(identity.indexOf(':') + 1).split('+')];
      const isStill = identity !== '' && (lists.every((gates) => gates.some(({ key }) => key === identity)) || (nos.length > 1 && lists.every((gates) => gates.some((gate) => gate.kind === kind && nos.includes(gate.no)))
        && nos.every((no) => lists.flat().some((gate) => gate.kind === kind && gate.no === no))));
      if (isStill) continue;
      const common = lists[0].filter(({ key }) => lists.every((gates) => gates.some((gate) => gate.key === key)));
      change(pairs, group.orders.length === 1 && common.length === 1 ? common[0].key : '');
    }
  }
  // 一张调拨单只对着一张平盘单：撞上了听没有重算的，都是重算的听最近的批次，还分不出的写空。
  const isRenewed = (pair) => renewed.some((item) => item.pair === pair);
  const carried = groups.filter(({ state, manual }) => state === 'carry' && !manual);
  const holding = new Map();
  for (const { group, pair } of renewed) {
    if (!carried.includes(group) || !pair.identity.startsWith(TRANSFER)) continue;
    const ch = group.ch;
    const key = `${ch} ${pair.identity}`;
    if (holding.has(key)) continue;
    const all = carried.filter((item) => item.ch === ch).flatMap((item) => item.pairs.filter(({ identity }) => identity === pair.identity).map((found) => ({ pair: found, batch: item.batch, order: item.orders.find(({ old }) => old.seq === found.oseq).row, isNew: isRenewed(found) })));
    holding.set(key, all);
  }
  for (const all of holding.values()) {
    const [olds, news] = [all.filter(({ isNew }) => !isNew), all.filter(({ isNew }) => isNew)];
    const latest = Math.min(...news.map(({ batch }) => batch));
    const kept = new Set((olds.length ? olds : news.filter(({ batch }) => batch === latest)).map(({ order: row }) => row));
    for (const { pair, order: row } of news) if (kept.size > 1 || !kept.has(row)) pair.identity = '';
  }
}
// 一组的平盘单由哪几张网关单占着。
function holdersOf(group, row) {
  if (!group.manual) { const { old } = group.orders.find((member) => member.row === row); return [...new Set(group.pairs.filter(({ oseq }) => oseq === old.seq).map(({ identity }) => identity).filter(Boolean))]; }
  return [...new Set(group.pairs.flatMap(({ identity, flow: seq }) => { const { old, row: item } = group.flows.find((member) => member.old.seq === seq); return identity !== '' ? [identity] : (item || old).gates.map(({ key }) => key); }))].sort();
}
// 本来就按原主对账ID 配着的，不放开。
function isAgreed(group, now) {
  const written = group.flows.map(({ row }) => row).filter((row) => row && row.main !== '');
  return group.orders.some(({ old, row }) => row && row.main !== '' && (written.some(({ main }) => main === row.main)
    || (!written.length && now.flows.some((item) => item.isMatching && item.bad === '' && item.ch === row.ch && item.side !== group.side && item.main === row.main
      && item.gates.some(({ key }) => key.startsWith(TRANSFER) && group.pairs.some((pair) => pair.oseq === old.seq && pair.identity === key))))));
}
const isKept = (group) => Boolean(group) && (group.state === 'carry' || group.state === 'closed');

// 以前配过、现在仍算数的流水：{ row, group, side, cur, amt, fee, recon, bank, merged, linked, batch, id, keys: 用掉的网关单, isExact, ordersBy(网关单): 经它配给了哪几张平盘单 }。
function findPaid(now, olds, groups) {
  const paid = [];
  const add = (source, gates, pairs, { batch, ch, id, side, ...more }) => {
    const { orders, pairs: all } = olds[batch];
    const exact = gates.filter((gate) => pairs.some(({ identity }) => isUsing(identity, gate)));
    const used = exact.length ? exact : gates;
    const orderOf = (seq) => { const { biz, no } = orders.find((old) => old.seq === seq); return { biz, no: no || biz }; };
    const team = pairs.some(({ hit }) => hit === 'manual') ? orders.filter((old) => old.ch === ch && old.id === id && all.some((pair) => pair.oseq === old.seq && pair.side === side)).map(({ seq }) => orderOf(seq)) : null;
    paid.push({ side: source.side, cur: source.cur, amt: source.amt, fee: source.fee, recon: source.recon, bank: source.bank.toLowerCase(), merged: Boolean(source.merged), linked: gates.length > 0, batch, id, keys: used.map(({ key }) => key), isExact: exact.length > 0,
      ordersBy: (gate) => team || pairs.filter(({ identity }) => !exact.length || isUsing(identity, gate)).map(({ oseq }) => orderOf(oseq)), biz: source.biz, ...more });
  };
  for (const row of now.flows) if (row.isMatching && row.prior?.matched && isKept(row.prior.group)) add(row, row.gates, row.prior.group.pairs.filter((pair) => pair.flow === row.prior.old.seq), { ...row.prior.group, row, group: row.prior.group, orders: undefined, flows: undefined, pairs: undefined });
  const seen = new Set(now.flows.filter(({ isMatching }) => isMatching).map(({ biz }) => biz));
  olds.forEach(({ flows, flowGaps: gaps, pairs }, batch) => {
    for (const old of flows) {
      if (old.kind !== 'matching' || seen.has(old.biz) || !(old.id !== '' || gaps.some((gap) => gap.flow === old.seq && isSettledGap(gap)))) continue;
      seen.add(old.biz);
      const isChanged = groups.some((group) => group.batch === batch && group.ch === old.ch && group.id === old.id && group.side === old.side && group.state === 'changed');
      if (old.id !== '' && !isChanged) add(old, old.gates, pairs.filter((pair) => pair.flow === old.seq), { batch, ch: old.ch, id: old.id, side: old.side, row: null, group: null });
    }
  });
  return paid;
}
// 又来一行的：流水 → 原因；还有各行对着的网关单里，以前已经被别的流水用掉的（usedBy）。
function findRepeats(now, paid, isHeld) {
  const marks = new Map(); const usedBy = new Map();
  const open = now.flows.filter((row) => row.isMatching && !isHeld(row));
  const isOwn = (row) => Boolean(row.prior?.matched);
  const inBill = (row) => row.merged && row.recon !== '';
  const billOf = (row) => JSON.stringify([row.recon, row.ch, row.side, row.cur, row.bank.toLowerCase()]);
  const amountsOf = (row) => { const rows = inBill(row) ? open.filter((item) => item.merged && billOf(item) === billOf(row)) : [row]; return [addUp(rows.map(({ amt }) => amt)), ...(rows.some(({ fee }) => fee === '') ? [] : [addUp(rows.map(({ fee }) => fee))])]; };
  for (const row of open) {
    const usersOf = (key) => paid.filter((item) => item.side === row.side && item.keys.includes(key));
    let used = row.gates.filter(({ key }) => usersOf(key).length);
    if (isOwn(row)) {
      const { pairs } = row.prior.group;
      const own = pairs.filter((pair) => pair.flow === row.prior.old.seq);
      const exact = row.gates.filter((gate) => own.some(({ identity }) => isUsing(identity, gate)));
      used = used.filter((gate) => !(exact.length ? exact : row.gates).includes(gate));
    } else if (used.length) {
      const rest = row.gates.filter((gate) => !used.includes(gate));
      const amounts = amountsOf(row);
      const isSame = (gate) => gate[row.side] && curOf(gate[row.side][0]) === row.cur && amounts.includes(textOf(gate[row.side][1]));
      const isPaidAs = ({ key }) => usersOf(key).some((item) => item.cur === row.cur && !(item.merged && item.recon !== '') && [item.amt, item.fee].some((amt) => amt !== '' && amounts.includes(amt)));
      if (!rest.length || (!rest.some(isSame) && used.some((gate) => isSame(gate) || isPaidAs(gate)))) { marks.set(row, 'repeat'); continue; }
    }
    if (used.length) usedBy.set(row, used.map(({ key }) => key));
  }
  // 单号、银行渠道、方向、币种都相同的，看发生额。
  const alikeOf = (row) => JSON.stringify([row.recon, row.bank.toLowerCase(), row.side, row.cur]);
  for (const [key, rows] of Map.groupBy(open.filter((row) => row.recon !== '' && !isOwn(row)), alikeOf)) {
    const olds = paid.filter((item) => alikeOf(item) === key);
    const [singles, subs] = [olds.filter(({ merged }) => !merged), olds.filter(({ merged }) => merged)];
    const bills = [...Map.groupBy(subs, ({ batch }) => batch).values(), ...Map.groupBy(subs, ({ batch, id }) => JSON.stringify([batch, id])).values()].map((list) => ({ amt: addUp(list.map(({ amt }) => amt)), linked: list.some(({ linked }) => linked) }));
    const has = (list, amt, linked) => list.some((item) => item.amt === amt && !(linked && item.linked));
    for (const row of rows.filter(({ merged }) => !merged)) if (!marks.has(row) && (has(singles, row.amt, row.gates.length > 0) || has(bills, row.amt, row.gates.length > 0))) marks.set(row, 'repeat');
    const parts = rows.filter(({ merged }) => merged);
    if (!parts.length) continue;
    const total = addUp(parts.map(({ amt }) => amt));
    const reason = has(bills, total, false) || has(singles, total, parts.some(({ gates }) => gates.length > 0)) ? 'repeat' : bills.length ? 'merged-incomplete' : '';
    if (reason) for (const row of parts) if (!marks.has(row)) marks.set(row, reason);
  }
  return { marks, usedBy };
}
// 调拨单的这一边只能配给哪张平盘单：平盘单的 id；-1 是不能配给别的；没有限制的为 null。isFree：这一组现在是不是放开着。
function boundTo(now, paid, isFree, { ch, key, no, side }) {
  const all = paid.filter((item) => item.side === otherSide(side) && item.keys.includes(key) && !isFree(item.group));
  const users = all.some(({ isExact }) => isExact) ? all.filter(({ isExact }) => isExact) : all;
  const targets = new Set(users.flatMap(({ ordersBy }) => ordersBy({ key, kind: 'transfer', no })).map(({ biz }) => biz));
  if (!targets.size) return null;
  const found = targets.size === 1 ? now.orders.find((item) => targets.has(item.biz) && item.ch === ch) : null;
  return found ? found.id : -1;
}

// 一个渠道照现在的情形归笔、配对。free 是放开的组；isTrial 只做原主对账ID 那一步。
function solve(now, ch, { profile, paid, usedBy, vetoes, free, isTrial }) {
  const isFree = (group) => free.has(group);
  const isHeld = (group) => isKept(group) && !isFree(group);
  const all = now.flows.filter((row) => row.isMatching && row.ch === ch);
  const play = all.filter((row) => IN_PLAY.includes(row.bad) && !isHeld(row.prior?.group));
  const billOf = (row) => JSON.stringify([row.recon, row.side, row.cur, row.bank]);
  const broken = new Set(all.filter((row) => row.merged && !play.includes(row)).map(billOf));
  const isUsed = (key, side) => paid.some((item) => item.side === side && item.keys.includes(key) && !isFree(item.group));
  const gatesOf = (row) => row.gates.filter(({ key }) => !((usedBy.get(row) || []).includes(key) && isUsed(key, row.side)));
  // 字段规则（只有「等于」）：指到的平盘单与它同一个取值。
  const [rule] = profile.rules;
  const orders = now.orders.filter((item) => item.ch === ch);
  const ruleOf = (row) => { const hits = rule && rule.side === row.side && row.ref ? orders.filter(({ ref }) => ref === row.ref) : []; return hits.length ? { refs: [row.ref], single: new Set(hits.map(({ no }) => no)).size === 1, lateDays: rule.lateDays, earlyDays: rule.earlyDays } : null; };
  const rowOf = (row, bad) => ({ id: row.id, bizId: row.biz, side: row.side, cur: row.cur, raw: row.raw, amt: row.amt, fee: row.fee, reconId: row.recon, channelKey: row.bank, merged: row.merged, bad, orders: gatesOf(row).map(({ key }) => key), bill: numberOf(row.bill), value: numberOf(row.bill), mainId: row.main, rule: ruleOf(row) });
  const moneyOf = (money) => (money ? { cur: curOf(money[0]), amt: textOf(money[1]) } : null);
  const gatewaysOf = (rows) => [...new Map(rows.flatMap(gatesOf).map((gate) => [gate.key, { key: gate.key, kind: gate.kind, no: gate.no, transfer: gate.kind === 'transfer', sell: moneyOf(gate.sell), buy: moneyOf(gate.buy) }])).values()];
  const { tickets, blocks, pools, blocked } = referenceBundle({ rows: play.map((row) => rowOf(row, row.bad || (row.merged && row.recon !== '' && broken.has(billOf(row)) ? 'merged-incomplete' : ''))), orders: gatewaysOf(play) });
  for (const { ticket, sides } of [...tickets.map((ticket) => ({ ticket, sides: SIDES.filter((side) => ticket.units[side]) })), ...blocks.flatMap((block) => block.tickets.map((ticket) => ({ ticket, sides: ticket.keys[0].counts })))]) {
    ticket.bound = ticket.transfer && sides.length === 1 ? boundTo(now, paid, isFree, { ch, key: ticket.identity, no: ticket.identity.slice(TRANSFER.length), side: sides[0] }) : null;
  }
  const isShared = (main) => new Set(orders.filter((item) => item.main === main).map(({ no }) => no)).size > 1;
  const pointing = all.map((row) => ({ side: row.side, rule: ruleOf(row) })).filter((item) => item.rule);
  const list = orders.map((item) => {
    const day = numberOf(item.day);
    const [need, holders, pointed] = [{}, { sell: [], buy: [] }, {}];
    for (const side of SIDES) {
      const group = item.prior[side]?.group;
      need[side] = item.bad === '' && item.sides.includes(side) && !isHeld(group);
      if (isHeld(group)) holders[side] = holdersOf(group, item);
      pointed[side] = pointing.some((entry) => entry.side === side && entry.rule.refs.includes(item.ref));
    }
    return { id: item.id, no: item.no, sell: item.sell, buy: item.buy, days: { settle: day, bill: day, trade: day, create: day, sellValue: day, buyValue: day }, need, holders, pointed, mainId: item.main !== '' && !isShared(item.main) ? item.main : '', refs: pointing.some((entry) => entry.rule.refs.includes(item.ref)) ? [item.ref] : [] };
  });
  referenceDeal(pools, list);
  numberTickets({ tickets, blocks });
  // 第②步待确认的流水留着的平盘单，不给只比一边的流水（spec §4.6）。
  const waiting = now.flows.filter((row) => row.pending && row.ch === ch && orders[0]?.sides.includes(row.side));
  const isWaiting = (unit) => Boolean(unit) && unit.alts.some((piece) => piece.rows.some(({ id }) => waiting.some((row) => row.id === id)));
  const together = referenceBundle({ rows: [...play, ...waiting].map((row) => rowOf(row, row.fee === '' ? 'fee-invalid' : '')), orders: gatewaysOf([...play, ...waiting]) });
  const kept = [...together.tickets.filter(({ units }) => SIDES.some((side) => isWaiting(units[side]))),
    ...together.blocks.filter((block) => [...block.shared.map(({ unit }) => unit), ...block.tickets.flatMap(({ units }) => [units.sell, units.buy])].some(isWaiting)).flatMap((block) => [...block.tickets, block.total])].filter(Boolean);
  const shadows = [...kept.flatMap(({ keys, choices }) => [...keys, ...choices]).flatMap(({ sell, buy, counts }) => counts.map((side) => ({ side, sell, buy }))),
    ...waiting.flatMap((row) => row.gates.map((gate) => ({ side: row.side, sell: moneyOf(gate.sell), buy: moneyOf(gate.buy) })))].filter(({ sell, buy }) => sell?.amt && buy?.amt);
  const refused = vetoes.flatMap((item) => { const target = orders.find(({ biz }) => biz === item.order); return target && now.flows.some(({ biz }) => biz === item.flow) ? [{ order: target.id, row: item.flow }] : []; });
  const input = { profile, orders: list, tickets, blocks, shadows, vetoes: refused };
  const result = matchGroup({ ...structuredClone(input), withTrace: !isTrial, originOnly: isTrial });
  if (!isTrial) verifyMatch(input, result);
  return { pairs: result.pairs, tickets, blocks, blocked };
}

// 占用者容得下这张票（techdoc §5.4 条件 3）。
function isWelcome({ identity, transfer, orders }, holders, isTotal) {
  if (!orders.length || !holders.length) return true;
  const isTransfer = orders.some((gate) => gate.transfer);
  if (!isTransfer && !transfer) return !holders.some((holder) => holder.startsWith(TRANSFER));
  return holders.includes(identity) || (isTotal && orders.every(({ key }) => holders.includes(key)));
}
// 配出来的各项：一张票一项，共用流水的整组合成一项。every 是这一项里全部的流水，没有配上的那一边、只认一笔的其余几行也在内。
function itemsOf({ pairs, tickets, blocks }) {
  const own = ({ units, rest = [] }) => [units.sell, units.buy, ...rest];
  return [...Map.groupBy(pairs, ({ ticket, block }) => (block === null ? `票 ${ticket}` : `组 ${block}`)).values()].map((list) => {
    const block = blocks.find(({ id }) => id === list[0].block);
    const units = block ? [...block.tickets.flatMap(own), ...block.shared.map(({ unit }) => unit)] : own(tickets.find(({ id }) => id === list[0].ticket));
    return { list, block, every: units.filter(Boolean).flatMap(({ alts }) => alts.flatMap(({ rows }) => rows.map(({ id }) => id))) };
  });
}
// 试配出来的各项里，有理由的用得着放开哪几组。
function neededGroups(now, solved, free) {
  const needed = new Set();
  const orderAt = (id) => now.orders.find((item) => item.id === id);
  const flowAt = (id) => now.flows.find((row) => row.id === id);
  const freedOf = (prior) => (prior?.group && free.has(prior.group) ? prior.group : null);
  for (const { list, block, every } of itemsOf(solved)) {
    const wanted = [];
    let hasReason = false;
    for (const { order: id, side, rows } of list) {
      const [own, theirs] = [orderAt(id).prior[side], rows.map((row) => flowAt(row).prior)];
      const mine = freedOf(own);
      if (mine && theirs.every((prior) => freedOf(prior) === mine)) continue; // 原来就是同一组
      if (!own?.same || theirs.some((prior) => !prior?.same || prior.relinked || prior.batch !== own.batch)) hasReason = true;
      wanted.push(mine, ...theirs.map(freedOf));
    }
    if (!hasReason) continue;
    const homes = list.map(({ order: id, side }) => freedOf(orderAt(id).prior[side]));
    const taken = list.flatMap(({ rows }) => rows);
    for (const id of every) if (!taken.includes(id)) { const group = freedOf(flowAt(id).prior); if (!homes.includes(group)) wanted.push(group); }
    for (const { order: id, ticket, identity } of list) for (const side of SIDES) {
      if (list.some((pair) => pair.order === id && pair.side === side)) continue;
      const group = freedOf(orderAt(id).prior[side]);
      const owner = block ? block.tickets.find((item) => item.id === ticket && item.identity === identity) || block.total : solved.tickets.find((item) => item.id === ticket);
      if (group && !isWelcome({ ...owner, identity }, holdersOf(group, orderAt(id)), Boolean(block) && owner === block.total)) wanted.push(group);
    }
    for (const group of wanted) if (group) needed.add(group);
  }
  return needed;
}

// 这一次应有的结果。batches 是以前的批次，新的在前。
function expectedNext(input, batches) {
  const olds = batches.map(readBatch);
  const now = readRound(input);
  findConclusions(now, olds);
  const groups = findGroups(now, olds);
  renewIdentities(groups);
  const freeable = new Set(groups.filter((group) => group.state === 'carry' && !group.manual && !isAgreed(group, now)));
  const paid = findPaid(now, olds, groups);
  const { marks, usedBy } = findRepeats(now, paid, (row) => isKept(row.prior?.group) && !freeable.has(row.prior.group));
  for (const [row, reason] of marks) if (row.bad === '') row.bad = reason;
  const context = { profile: input.profile, paid, usedBy, vetoes: olds[0]?.vetoes || [] };
  const channels = input.channels.map(({ channel }) => channel);
  // 先都放开，没有用着的收回来，再试，直到不用再收。
  let free = freeable;
  for (let isDone = !free.size; !isDone;) {
    const needed = new Set(channels.flatMap((ch) => [...neededGroups(now, solve(now, ch, { ...context, free, isTrial: true }), free)]));
    const kept = new Set([...free].filter((group) => needed.has(group)));
    isDone = kept.size === free.size;
    free = kept;
  }

  const pairs = []; const gaps = []; const used = [];
  const gapsOf = createGaps(input.profile);
  const held = groups.filter((group) => isKept(group) && !free.has(group));
  for (const group of held.filter(({ state }) => state === 'carry')) {
    for (const list of Map.groupBy(group.pairs, ({ oseq }) => oseq).values()) {
      const { row: target } = group.orders.find(({ old }) => old.seq === list[0].oseq);
      const rows = list.map((pair) => group.flows.find(({ old }) => old.seq === pair.flow).row);
      const day = numberOf(target.day);
      const { gap } = combineGaps(rows.map((row) => gapsOf.freeGap(group.side, { bill: numberOf(row.bill), value: numberOf(row.bill) }, { settle: day, bill: day, trade: day, create: day, sellValue: day, buyValue: day })));
      const source = group.manual ? 'prior-manual' : target.main === group.id && rows.every(({ main }) => main === group.id) ? 'origin' : 'prior';
      list.forEach((pair, at) => pairs.push({ target, side: group.side, flow: rows[at].biz, hit: group.manual ? 'manual' : pair.hit, source, four: pair.four, gap, many: 0, identity: pair.identity }));
    }
  }
  for (const ch of channels) {
    const solved = solve(now, ch, { ...context, free, isTrial: false });
    const { pairs: found, blocked } = solved;
    for (const { order: id, side, rows, exact, gap, step, stage, many, identity } of found) for (const biz of rows) pairs.push({ target: now.orders.find((item) => item.id === id), side, flow: biz, hit: exact ? 'exact' : 'fuzzy', source: step, four: stage === 'four' ? 1 : 0, gap, many: many ? 1 : 0, identity });
    for (const { rows, reason } of blocked) for (const { id } of rows) gaps.push([id, reason]);
    used.push(...itemsOf(solved).filter(({ list }) => list[0].step === 'origin'));
  }
  const heldRows = held.filter(({ state }) => state === 'closed').flatMap((group) => group.flows.map(({ row }) => row).filter(Boolean));
  for (const row of now.flows.filter(({ isMatching }) => isMatching)) if (heldRows.includes(row)) gaps.push([row.biz, row.bad || 'prior-batch']); else if (!IN_PLAY.includes(row.bad) && !pairs.some((pair) => pair.flow === row.biz)) gaps.push([row.biz, row.bad]);

  // 主对账ID：共用流水的、人工归在一起的几张平盘单写同一个（spec §4.9）。
  const root = new Map(now.orders.map((item) => [item, item]));
  const find = (item) => { let at = item; while (root.get(at) !== at) at = root.get(at); return at; };
  const join = (list) => { for (const item of list) root.set(find(item), find(list[0])); };
  for (const list of Map.groupBy(pairs, (pair) => pair.flow).values()) join(list.map(({ target }) => target));
  for (const group of held.filter(({ state, manual }) => state === 'carry' && manual)) join(group.orders.map(({ row }) => row));
  const idOf = (target) => {
    const members = now.orders.filter((item) => find(item) === find(target) && pairs.some((pair) => pair.target === item)); // 已按先后排好
    const claims = members.flatMap((item, at) => [
      ...SIDES.map((side) => item.prior[side]?.group).filter((group) => held.includes(group)).map((group) => ({ level: group.manual && group.state === 'carry' ? 1 : 3, batch: group.batch, at, value: group.id })),
      ...(item.main !== '' && pairs.some((pair) => pair.target === item && pair.source === 'origin') ? [{ level: 2, batch: 0, at, value: item.main }] : []), { level: 4, batch: 0, at, value: item.no }]);
    return claims.sort((a, b) => a.level - b.level || a.batch - b.batch || a.at - b.at)[0].value;
  };
  const isOpen = (item, side) => !pairs.some((pair) => pair.target === item && pair.side === side);
  const wasted = [...free].filter((group) => !used.some(({ list, every }) => list.some(({ order: id }) => group.orders.some(({ row }) => row.id === id)) || group.flows.some(({ row }) => every.includes(row.id))));
  return { released: [...free], groups, freeable: [...freeable], wasted, marks,
    pairs: pairs.map(({ target, ...pair }) => ({ order: target.biz, ...pair, id: idOf(target) })), flowGaps: gaps,
    openOrders: now.orders.flatMap((item) => item.sides.filter((side) => isOpen(item, side)).map((side) => `${item.biz} ${side}`)) };
}

const PAIR_KEYS = ['order', 'side', 'flow', 'hit', 'source', 'four', 'gap', 'many', 'identity', 'id'];
function differences(name, wanted, found) {
  const [less, more] = [wanted.filter((item) => !found.includes(item)), found.filter((item) => !wanted.includes(item))];
  return less.length || more.length || wanted.length !== found.length ? `${name}不同\n  少 ${less.sort().join('\n     ')}\n  多 ${more.sort().join('\n     ')}` : '';
}
// 与期望逐条比，不同的写成文字；相同为空文本。
function compareNext(expected, run) {
  const lineOf = (row) => JSON.stringify(PAIR_KEYS.map((key) => row[key]));
  const gaps = new Map(flowGaps(run).map(({ flow: biz, reason }) => [biz, reason]));
  return differences('配对', expected.pairs.map(lineOf), matchedRows(run).map(lineOf))
    || differences('流水不配的原因', expected.flowGaps.map(([biz, reason]) => `${biz} ${reason}`), expected.flowGaps.map(([biz]) => `${biz} ${gaps.get(biz)}`))
    || differences('平盘单不平的一边', expected.openOrders, orderGaps(run).filter(({ reason }) => reason !== 'manual-diff').map((gap) => `${gap.order} ${gap.side}`))
    || (expected.wasted.length ? `白白放开的组：${expected.wasted.map(({ id, side }) => `${id} ${side}`)}` : '');
}

module.exports = { createChain, chainInput, expectedNext, compareNext };
