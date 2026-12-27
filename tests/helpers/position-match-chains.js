'use strict';

// 平盘对账数据匹配·接着以前的批次再跑：随机造一串运行，照 changes/v3.2.36/feat/position-data-matching/techdoc.md §5.6（认重复的两处以 v3.2.37 同名目录的 techdoc §3.3 为准）的文字另写一份对照（只给测试用）。
// 不看正式实现怎么预筛：以前的批次整份读进来；能放开的组照文字连成一群一群，每群先全放开，整个渠道重配，没有用着的收回来，再来一遍，直到不用再收。
// 归笔、换着归照对照实现（position-match-reference.js）；配对用正式的纯函数、由对照核对没有配错（一样好的配法有几种时，对照不规定取哪一种）。渠道、单号、金额均为虚构；同一个种子结果相同。
const { randomizer, randomProfile, numberTickets } = require('./position-match-random');
const { connected, gatesIn, hasTransfer, billsOf, splitAcross, referenceBundle, referenceDeal, waitingKeys, verifyMatch } = require('./position-match-reference');
const { matchGroup } = require('../../src/backend/position-recon/data-matching/match');
const { createGaps, combineGaps } = require('../../src/backend/position-recon/data-matching/dates');
const { normalizeProfile } = require('../../src/backend/position-recon/data-matching/config');
const { BOTH, order, writeoff, flow, gateway, dayOf, dateText } = require('./position-match-files');

const SIDES = ['sell', 'buy'];
const PAYOUT = '换汇下发类-逐笔核对';
const NETTED = '平盘账单类-汇总轧差核对';
const OUT = { CHANNEL: '渠道不核对', SIDE: '渠道不核对这一边', DONE: '第①步处理过', SAME: '买卖同币种' }; // 在表里、这次却不参与匹配的
const SPLIT = 'channel-split'; // 同一笔分在几个换汇渠道
const NO_ID = 'no-main-id'; // 没有可写的主对账ID
const IN_PLAY = ['', 'fee-invalid', 'merged-incomplete']; // 能拿去归笔的
const MOST_TRIES = 200; // 一群最多收这么多遍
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
// 几种少见的情形，光靠随机很难碰上：各摆几行，再排好以后几次运行以前怎么变，与其余的行混在一起。
// kit：order(金额)、gate(金额, 单号, 种类)、flow(边, 金额) 各加一行，later(第几次, 变动)；sides 是 FX-A 要核对的边，FX-C 不核对或只核对付款。金额用自己的一套，别的行都不是这些数。skip：第几次运行里不在，可以有几次。
const times = (count) => ({ sell: ['USD', 35 * count], buy: ['HKD', 273 * count] });
const SMALL = times(1);
const [ON, FAR] = [{ day: 31 }, { day: 41 }];
const SCENES = [
  // 配过的流水后来写着另一张单的原主对账ID：要让出来。
  ({ r: { chance, int }, sides, order, gate, flow, later }) => {
    const link = [gate(SMALL)];
    const [, target] = [order(SMALL, ON), order(SMALL, { day: 33 })];
    const rows = sides.filter((side) => side === 'sell' || chance(0.7)).map((side) => flow(side, SMALL[side], { bill: 31, link }));
    later(1 + int(2), () => { for (const row of [target, ...rows]) row.main = 'A9'; });
  },
  // 平盘单改了金额，它的流水又改对着别的流水用着的那张网关单；别的流水有时说不准用的是哪一张。
  ({ r: { pick }, sides, order, gate, flow, later }) => {
    const [T0, T1, T2] = [gate(SMALL), gate(SMALL), gate(SMALL)];
    const side = pick(sides);
    const [target] = [order(SMALL, ON), order(SMALL, FAR), order(SMALL, { ...ON, first: 1 })];
    const [own, other] = [flow(side, SMALL[side], { bill: 31, link: [pick([T0, T1])] }), flow(side, SMALL[side], { bill: 41, link: [pick([T0, T2, T2])] })];
    later(1, () => { target[otherSide(side)] = [target[otherSide(side)][0], 270]; own.link = pick([[T0], [T0], [T0, T1]]); other.link = pick([other.link, [T0, T2], [T0, T1]]); });
  },
  // 又来一行：以前配过的那一行因为平盘单改了金额又进来配，日期不如新来的那一行。
  ({ r: { pick }, sides, order, gate, flow, later }) => {
    const [side, link] = [pick(sides), [gate(SMALL)]];
    const [target] = [order(SMALL, ON), order(SMALL, { day: 35, first: 1 })];
    flow(side, SMALL[side], { bill: 31, link }); flow(side, SMALL[side], { bill: 35, link, first: 1 });
    later(1, () => { target[otherSide(side)] = [target[otherSide(side)][0], 270]; });
  },
  // 合并账单里有以前配过、这次变了金额的行，整笔的合计等于已经配过的另一行；有时又多出一行从来没有配过的。
  ({ r: { chance }, order, flow, later }) => {
    const isAdded = chance(0.6);
    order(times(4), ON); order(times(4), { day: 32, first: 1 }); order(times(isAdded ? 1 : 3), ON);
    flow('sell', times(4).sell, { bill: 31, recon: 'L9' });
    const part = flow('sell', SMALL.sell, { bill: 31, recon: 'L9', merged: true });
    flow('sell', times(2).sell, { bill: 31, recon: 'L9', merged: true, first: isAdded ? 1 : 0 });
    later(1, () => { part.amount = times(2).sell[1]; });
  },
  // 两张单的流水后来对着同一张调拨单：有的按合计占着它，有的在别的渠道，有的是更早的批次配的。有时还有一张单，单号恰好是两张的用 + 拼起来的。
  ({ r: { chance, pick }, order, gate, flow, later }) => {
    const [T0, T1, T2, T3] = [gate(SMALL), gate(SMALL), gate(SMALL), gate(SMALL)];
    const isSum = chance(0.35);
    const isBoth = !isSum && chance(0.6); // 两张都改
    const [ch, skips] = [pick(['FX-A', 'FX-A', 'FX-B']), pick(isBoth ? [[1], [null, 1]] : [[], [1], [1], [null, 1]])]; // 中间一次不在的，配上它的批次就比另一张的早
    order(times(isSum ? 2 : 1), { ...ON, skip: skips[0] }); order(SMALL, { ...FAR, ch, skip: skips[1] });
    const one = flow('sell', times(isSum ? 2 : 1).sell, { bill: 31, skip: skips[0], link: isSum ? [T0, T1] : [T0] });
    const two = flow('sell', SMALL.sell, { bill: 41, ch, skip: skips[1], link: [T2] });
    if (isSum && chance(0.6)) flow('buy', times(2).buy, { bill: 31, first: pick([0, 1]), link: [gate(times(2), `${T0.no}+${T1.no}`)] });
    later(2, () => { two.link = [T0]; if (isBoth) one.link = two.link = [T3]; });
  },
  // 平盘单与自己的流水写着同一个原主对账ID，那张调拨单另一边的有时写着别的；自己的流水有时没有写。另有一行也写着这张单的。
  ({ r: { chance, pick }, order, gate, flow, later }) => {
    const [T0, T1, T2] = [gate(SMALL), gate(SMALL), gate(SMALL)];
    const isSum = chance(0.4);
    const money = times(isSum ? 2 : 1);
    const [target, own] = [order(money, ON), flow('sell', money.sell, { bill: 31, link: isSum ? [T0, T1] : [T0] })];
    const more = flow('sell', money.sell, { bill: 31, first: 1 });
    const isWide = !isSum && chance(0.6); // 另一边的那行还付着另一张单，那张单分在两个渠道；这时自己那张的金额也更正过
    const theirs = flow('buy', times(isWide ? 2 : 1).buy, { bill: 31, first: 1, link: isWide ? [T0, T2] : [T0] });
    if (isWide) flow('buy', SMALL.buy, { bill: 31, ch: 'FX-B', first: 1, link: [T2] });
    later(1, () => { target.main = more.main = 'B9'; own.main = isSum ? pick([null, null, 'B9']) : pick([null, 'B9', 'B9']); theirs.main = isSum ? pick(['B9', 'B9', 'C9']) : pick(['B9', 'C9', 'C9']); if (isWide) T0.buy = ['HKD', 270]; if (chance(0.15)) order(money, { ...FAR, main: 'B9' }); });
  },
  // 写着原主对账ID 的流水，它那张调拨单的另一边到了别的渠道：配不成，不为它放开。
  ({ order, gate, flow, later }) => {
    const link = [gate(SMALL)];
    const [, target] = [order(SMALL, ON), order(SMALL, { day: 33 })];
    const rows = [flow('sell', SMALL.sell, { bill: 31, link }), flow('sell', ['USD', 36], { bill: 31 })]; // 另一行金额不符，只是也写着
    flow('buy', SMALL.buy, { bill: 31, ch: 'FX-B', first: 1, link });
    later(1, () => { for (const row of [target, ...rows]) row.main = 'A9'; });
  },
  // 两处各自要让出来的，流水的单号又恰好相同：各按自己那一处的假定看是不是又来一行的。有时其中一行有网关单。
  ({ r: { pick }, order, gate, flow, later }) => {
    const [, one, two] = [order(SMALL, ON), order(SMALL, { day: 33 }), order(SMALL, FAR)];
    const at = pick([null, null, 0, 1]);
    const linkOf = (index) => (at === index ? { link: [gate(SMALL)] } : {});
    const own = flow('sell', SMALL.sell, { bill: 31, recon: 'L9', ...linkOf(0) });
    flow('sell', SMALL.sell, { bill: 41 });
    const again = flow('sell', SMALL.sell, { bill: 41, recon: 'L9', first: 1, ...linkOf(1) });
    later(1, () => { own.main = one.main = 'A9'; again.main = two.main = 'B9'; });
  },
  // 同一笔资金的两行到了两个渠道：对着同一张出账单，或单号相同、至少一行没有网关单；两边都有单等着它。有时其中一头是合并的两行。
  ({ r: { chance, pick, int }, order, gate, flow }) => {
    const [link, way] = [[gate(SMALL, undefined, 'outbound')], int(4)];
    const links = way === 0 ? [link, link] : pick([[[], []], [link, []], [[], link]]);
    order(SMALL, ON); order(SMALL, { ...ON, ch: 'FX-B' });
    const cut = way && chance(0.4) ? int(2) : null;
    const first = pick([0, 0, 1]);
    ['FX-A', 'FX-B'].forEach((ch, at) => {
      const more = { bill: 31, ch, link: links[at], recon: way ? 'L9' : undefined, first: at ? first : 0 };
      if (at === cut) for (const amount of [21, 14]) flow('sell', ['USD', amount], { ...more, merged: true });
      else flow('sell', SMALL.sell, more);
    });
  },
  // 几张调拨单四个值都相同，付款、收款的行都对着不止一张，先后到：后到的那一边要认以前已经配好的单，空着的那张也许就是。有时后来写上原主对账ID。
  ({ r: { chance, pick, int, some }, order, gate, flow, later }) => {
    const alike = Array.from({ length: 2 + int(2) }, () => gate(SMALL));
    const targets = Array.from({ length: alike.length }, () => order(SMALL, { day: pick([31, 31, 33, 41]) }));
    const [early, late] = pick([SIDES, ['buy', 'sell']]);
    const facing = (share) => (chance(share) ? alike : some(alike, 1 + int(2))); // 先到的多半只对着其中一两张，占着的就不总是单号最小的
    const rows = [[early, pick([1, 1, 2, 2, 3]), [0, 0, 0, 1], 0.3], [late, pick([1, 2, 2, 3]), [1, 1, 2], 0.7]].flatMap(([side, count, firsts, share]) => Array.from({ length: count }, () => flow(side, SMALL[side], { bill: pick([31, 31, 33, 41]), first: pick(firsts), link: facing(share) })));
    later(1, () => { if (chance(0.5)) for (const row of some(rows, 2)) { const target = pick(targets); row.main = target.main = `A${targets.indexOf(target)}`; } });
  },
  // 同一笔合并账单里，只有一行的调拨单分在两个渠道。
  ({ r: { pick }, order, gate, flow }) => {
    const [T0, T1] = [gate(SMALL), gate(SMALL)];
    order(times(2), ON); order(SMALL, ON);
    for (const T of [T0, T1]) flow('sell', SMALL.sell, { bill: 31, recon: 'L9', merged: true, link: [T] });
    flow('buy', SMALL.buy, { bill: 31, ch: 'FX-B', first: pick([0, 0, 1]), link: [T1] });
  },
  // 配好以后，平盘单或它的一行流水改到不核对（或不核对这一边）的渠道，或由第①步处理掉、有时金额也改了；另有一张平盘单等着，下一次又轮到它或流水。配好的付款有时到那时不在，调拨单的收款有时后到。
  // 不该拿来比的几种也有：流水又回到待确认、同一个 BizId 又来一张内容不同的、那张平盘单在后来的一次里先另有了结论。
  ({ r: { chance, pick }, sides, order, gate, flow, later }) => {
    const [link, skip] = [[gate(SMALL)], pick([null, null, 1])];
    const [target, spare] = [order(SMALL, ON), order(SMALL, { day: 33, first: pick([0, 1]) })];
    const rows = sides.map((side) => flow(side, SMALL[side], { bill: 31, link, first: side === 'buy' ? pick([0, 1]) : 0, skip: side === 'sell' ? skip : null }));
    const leave = (row) => {
      const isFlow = rows.includes(row);
      if (chance(0.35)) row.ch = 'FX-C';
      else Object.assign(row, isFlow && chance(0.2) ? { pending: true } : { done: true }, isFlow ? { amount: pick([row.amount, row.amount, 36]) } : { buy: pick([row.buy, row.buy, ['HKD', 270]]) });
    };
    const isLate = skip === 1 && chance(0.4);
    later(1, () => { if (isLate) target.buy = ['HKD', 270]; else leave(skip || chance(0.5) ? target : pick(rows)); });
    later(2, () => leave(isLate ? target : chance(0.5) ? spare : pick(rows)));
    if (chance(0.25)) order(times(2), { biz: target.biz, ch: pick(['FX-A', 'FX-C', 'FX-C']), first: pick([1, 1, 2]) });
    if (chance(0.25)) later(1, () => { for (const row of [target, spare, ...rows]) row.main = 'C9'; }); // 两张平盘单写着同一个原主对账ID，走了的那张只要还在这个渠道就算共用
  },
  // 两处各自要让出来的，两行流水后来才改成同一个单号，至多一行有网关单：放开以后只认一行，要放在一起试，免得白白让出一处。
  ({ r: { pick }, order, gate, flow, later }) => {
    const [, , one, two] = [order(SMALL, ON), order(SMALL, FAR), order(SMALL, { day: 33 }), order(SMALL, { day: 43 })];
    const at = pick([null, 0, 0, 1, 1]);
    const [own, other] = [31, 41].map((bill, index) => flow('sell', SMALL.sell, { bill, recon: `L${8 + index}`, link: at === index ? [gate(SMALL)] : [] }));
    later(1, () => { other.recon = own.recon; own.main = one.main = 'A9'; other.main = two.main = 'B9'; });
  },
  // 同一个业务订单号的两张平盘单各配各的，主对账ID 碰巧相同；后来只有一处变了、不在，另一处照旧。
  ({ r: { chance, pick }, sides, order, gate, flow, later }) => {
    const spots = [31, 41].map((day) => { const link = [gate(SMALL)]; return [order(SMALL, { day, no: 'N20' }), ...sides.map((side) => flow(side, SMALL[side], { bill: day, link }))]; });
    const [target, ...rows] = pick(spots);
    if (chance(0.4)) pick([target, ...rows]).skip = pick([1, 2]);
    else later(pick([1, 1, 2]), () => { if (chance(0.5)) target.buy = ['HKD', 270]; else pick(rows).amount = 36; });
  },
  // 两张单先后记着同一张调拨单、那时彼此不在场，后来碰到一起：听最近的。没有听的那一处，付款（有时只是合并账单里的一行）这次不在，它对着的几张都算用掉。
  ({ r: { chance, pick }, order, gate, flow, later }) => {
    const [T0, T1, T2, T3] = [gate(SMALL), gate(SMALL), gate(SMALL), gate(SMALL)];
    const isMerged = chance(0.4);
    order(SMALL, { ...ON, skip: 1 }); order(SMALL, FAR); order(SMALL, { day: 33, first: 2 });
    const gone = { bill: 31, link: [T0, T1], skip: [1, 2] };
    if (isMerged) { const part = flow('sell', ['USD', 21], { ...gone, recon: 'L9', merged: true, skip: 1 }); flow('sell', ['USD', 14], { ...gone, recon: 'L9', merged: true }); later(2, () => { part.link = [T3]; }); }
    else flow('sell', SMALL.sell, gone);
    const two = flow('sell', SMALL.sell, { bill: 41, link: [T2] });
    later(1, () => { two.link = [T0]; });
    const side = pick(SIDES);
    flow(side, SMALL[side], { bill: 33, link: [T1], first: 2 });
  },
  // 共用一行付款的两张单，后到的收款只写着其中一张的；付款有时也写着，有时改对着别的几张、说不准是哪张。两张单有时都写着同一个值。
  ({ r: { chance, pick, shuffle }, order, gate, flow, later }) => {
    const [T0, T1, T2, T3, T4] = Array.from({ length: 5 }, () => gate(SMALL));
    const targets = [order(SMALL, ON), order(SMALL, ON)];
    const own = flow('sell', times(2).sell, { bill: 31, link: [T0, T1] });
    const late = flow('buy', SMALL.buy, { bill: 31, first: pick([0, 1, 1]), link: [pick([T0, T1])] });
    later(1, () => {
      const [one, two] = shuffle(targets);
      one.main = late.main = 'C7';
      if (chance(0.4)) { own.link = [T2, T3, T4]; late.link = [T2]; } else own.main = pick([null, 'C7', 'C7']);
      if (chance(0.3)) two.main = pick(['C7', 'C7', 'D7']);
    });
  },
  // 付款对着两张调拨单，配在一张上，那张的收款与平盘单写着同一个值（本来就按它配着，几个订单号都写着也算）；另一张的收款写着更早那张平盘单的，也要这笔付款。
  // 有时是付款与平盘单写着同一个值、自己那张的收款却写着别的：换到另一张上仍是原来那一对。
  ({ r: { chance, pick }, order, gate, flow, later }) => {
    const [T0, T1] = [gate(SMALL), gate(SMALL)];
    const isSame = chance(0.35);
    const [one, two, other] = [order(SMALL, ON), order(SMALL, { day: pick([29, 29, 33]), first: 1 }), order(SMALL, FAR)];
    const own = flow('sell', SMALL.sell, { bill: 31, link: [T0, T1] });
    const [back, late] = [flow('buy', SMALL.buy, { bill: 31, first: pick([0, 1]), link: [T0] }), flow('buy', SMALL.buy, { bill: 33, first: isSame ? 3 : 1, link: [T1] })];
    later(1, () => { one.main = 'C7'; (isSame ? own : back).main = 'C7'; if (isSame) back.main = 'C9'; else other.main = pick(['C7', 'C7', null]); two.main = late.main = 'D7'; });
  },
  // 共用一行付款的两张单，付款后来又多认出一张调拨单，那张的收款写着别的平盘单的；原来那两张只有一张填了，或都没有填、填得不一样。
  ({ r: { pick }, order, gate, flow, later }) => {
    const [T0, T1, T2] = [gate(SMALL), gate(SMALL), gate(times(2))];
    const [one, two, other] = [order(SMALL, ON), order(SMALL, ON), order(times(2), { day: 33 })];
    const own = flow('sell', times(2).sell, { bill: 31, link: [T0, T1] });
    const [back, late] = [flow('buy', SMALL.buy, { bill: 31, first: pick([0, 0, 1]), link: [T0] }), flow('buy', times(2).buy, { bill: 33, first: 1, link: [T2] })];
    later(1, () => { own.link = [T0, T1, T2]; other.main = late.main = 'D7'; const value = pick(['C7', 'C7', null]); one.main = back.main = value; two.main = pick([null, null, value, 'E7']); });
  },
  // 几个订单号都写着、用不上的原主对账ID，后来只剩一张单写着：两行自己都没有变，原来那两组里有别的行变过才改配。
  ({ r: { pick }, order, gate, flow, later }) => {
    const [, two, twin] = [order(SMALL, { ...ON, main: 'E7' }), order(SMALL, { day: 33 }), order(times(2), { ...FAR, main: 'E7' })];
    const own = flow('sell', SMALL.sell, { bill: 31, link: [gate(SMALL)] });
    flow('sell', SMALL.sell, { bill: 33, main: 'E7', link: [gate(SMALL)] });
    later(1, () => { twin.main = null; pick([() => { two.main = 'E8'; }, () => { two.buy = ['HKD', 270]; }, () => { own.main = 'E8'; }, () => {}])(); });
  },
  // 新来的收款写着另一张单的，它那张调拨单的付款以前配给了别的单；付款还对着一张收款更早的，让到那一张去才配得成。有时付款是合并账单，后来又多出一行，与那张对不上了。
  ({ r: { chance, pick }, order, gate, flow, later }) => {
    const [T0, T1] = [gate(SMALL), gate(SMALL)];
    const [, two] = [order(SMALL, ON), order(SMALL, { day: 33 })];
    const more = { bill: 31, link: [T0], recon: 'L9', merged: true };
    if (chance(0.3)) { flow('sell', ['USD', 21], more); flow('sell', ['USD', 14], more); flow('sell', ['USD', 7], { ...more, first: 1, link: [] }); }
    else { flow('sell', SMALL.sell, { bill: 31, link: [T0, T1] }); flow('buy', SMALL.buy, { bill: pick([29, 29, 35]), first: 1, link: [T1] }); }
    const late = flow('buy', SMALL.buy, { bill: 33, first: 1, link: [T0] });
    later(1, () => { two.main = late.main = 'A9'; });
  },
  // 新来的一行对着的两张都用掉了，用掉它们的两行各另对着一张空着的：只让出这张票的那一处。
  ({ r: { pick }, sides, order, gate, flow, later }) => {
    const [T0, T1, T2, T3] = [gate(SMALL), gate(SMALL), gate(SMALL), gate(SMALL)];
    const [, , target] = [order(SMALL, ON), order(SMALL, FAR), order(SMALL, { day: 33 })];
    const side = pick(sides);
    flow(side, SMALL[side], { bill: 31, link: [T0, T2] }); flow(side, SMALL[side], { bill: 41, link: [T1, T3] });
    const late = flow(side, SMALL[side], { bill: 33, first: 1, link: [T0, T1] });
    later(1, () => { target.main = late.main = 'A9'; });
  },
  // 一行收款付两张单，付款只来了一张的。中间一次只有另一张与收款在：它的卖出又有了一次没有配上的结论，与付款那一组不相干。后来另有一张四个值相同的。
  ({ r: { pick }, order, gate, flow }) => {
    const [T0, T1] = [gate(SMALL), gate(SMALL)];
    const at = pick([0, 1]);
    [0, 1].forEach((index) => order(SMALL, { ...ON, skip: index === at ? 1 : null }));
    order(SMALL, { ...ON, first: pick([1, 2, 2]) });
    flow('sell', SMALL.sell, { bill: 31, link: [T0], skip: 1 });
    flow('buy', times(2).buy, { bill: 31, link: [T0, T1] });
  },
  // 配过的一对要换到另一张调拨单上，才配得成新来的收款；那一张以前由别的单用着。
  ({ order, gate, flow, later }) => {
    const [T0, T1] = [gate(SMALL), gate(SMALL)];
    const [target] = [order(SMALL, ON), order(SMALL, FAR)];
    const own = flow('sell', SMALL.sell, { bill: 31, link: [T0] });
    flow('sell', SMALL.sell, { bill: 41, link: [T0, T1] }); flow('buy', SMALL.buy, { bill: 41, link: [T1] });
    const late = flow('buy', SMALL.buy, { bill: 31, first: 1, link: [T1] });
    later(1, () => { own.link = [T0, T1]; target.main = late.main = 'A9'; });
  },
  // 同一笔钱来了三次，隔着一笔才连得起来：头一笔先到、配上；中间那一笔与它同一张网关单、最后一笔没有网关单而与中间那一笔同单号，或者倒过来（头一笔没有网关单）。另有一张一样的平盘单空着，不能配给最后一笔。
  // 有时其中一笔是已合并的两行，也许只有一行对着网关单；中间那一笔的两行，有时一行早就到了、单独配给过一张小额的，单号更正以后才合成一笔。有时头一笔那张平盘单后来改了金额，就不算配过了。
  // 中间那一笔有时另对着一张别的网关单：金额不同的、两张都不同的、两张合起来才等于它的，或两张都与它相同、说不准的；那一张有时也有自己的一行。三笔有时都带手续费，网关单有的等于含手续费的，有的只等于发生额。
  ({ r: { chance, pick }, sides, order, gate, flow, later }) => {
    const [side, byGate] = [pick(sides), chance(0.5)];
    const [cur, total] = SMALL[side];
    const worth = (amount) => gate({ ...SMALL, [side]: [cur, amount] });
    const fee = pick([null, null, null, 5]);
    const paid = total - (fee || 0);
    const [mine, theirs] = pick([[total, null], [total, null], [total, null], [total, total - 10], [total, total - 10], [paid, total - 10], [paid, total], [total - 3, total - 10], [round(total * 0.6), round(total * 0.4)], [total, total]]);
    const link = [worth(mine)];
    const wide = theirs === null ? link : [...link, worth(theirs)];
    if (theirs !== null && chance(0.4)) { order({ ...SMALL, [side]: [cur, theirs] }, { day: 33 }); flow(side, [cur, theirs], { bill: 33, link: [wide[1]], first: pick([0, 1, 2]) }); }
    const [target] = [order(SMALL, ON), order(SMALL, { day: 33 })];
    const pieces = [{ bill: 31, link: byGate ? link : [], recon: 'L7' }, { bill: pick([33, 41]), link: wide, recon: byGate ? 'L8' : 'L7', first: 1 }, { bill: 33, link: byGate ? [] : link, recon: byGate ? 'L8' : 'L6', first: pick([1, 1, 2]) }];
    const cut = pick([-1, -1, 0, 1, 2]);
    pieces.forEach((more, index) => {
      if (index !== cut) { flow(side, [cur, paid], { ...more, fee }); return; }
      const [small, isEarly] = [[cur, round(paid * 0.4)], index === 1 && chance(0.4)];
      const part = flow(side, small, { ...more, merged: true, ...(isEarly ? { recon: 'L5', first: 0, bill: 31 } : {}) });
      flow(side, [cur, round(paid * 0.6)], { ...more, fee, link: pick([more.link, []]), merged: true });
      if (!isEarly) return;
      const own = order({ ...SMALL, [side]: small }, ON);
      later(1, () => { part.recon = more.recon; own[otherSide(side)] = [own[otherSide(side)][0], 270]; });
    });
    if (chance(0.25)) later(2, () => { target[otherSide(side)] = [target[otherSide(side)][0], 270]; });
  },
  // 又来一行对着两张金额都与它不同的网关单，其中一张以前由一笔（多半是合并账单）用掉了，它的金额只与那一笔的合计、或其中一行子账单相同。那一笔有时没有网关单，靠又来的同一笔才知道用掉了哪张；那一笔的几行有时分给两张单，或有一行手续费认不出。
  ({ r: { chance, pick }, order, gate, flow }) => {
    const [T0, T1] = [34, 33].map((amount) => gate({ ...SMALL, sell: ['USD', amount] }, undefined, 'outbound'));
    const [isImplied, amount] = [chance(0.5), pick([35, 35, 35, 21])];
    order(SMALL, ON); order({ ...SMALL, sell: ['USD', amount] }, { day: 33, first: 1 });
    const own = { bill: 31, recon: 'L9', link: isImplied ? [] : [T0], skip: pick([null, 1]) };
    if (chance(0.75)) { flow('sell', ['USD', 21], { ...own, merged: true }); flow('sell', ['USD', 14], { ...own, merged: true, ...(chance(0.2) ? { fee: pick([1, 'bad']) } : {}), ...(chance(0.2) ? { skip: 1 } : {}) }); }
    else flow('sell', SMALL.sell, own);
    if (isImplied) flow('sell', SMALL.sell, { bill: 31, recon: 'L9', link: [T0], first: 1 });
    flow('sell', ['USD', amount], { bill: 33, link: [T0, T1], first: pick([1, 1, 2]) });
  },
  // 更正过的一行与新来的一行合成一笔合并账单，多半只有更正过的那一行还对着别人用掉的那张网关单：整笔的合计正好是那一张的，是又来了一遍。有时没有新来的，那一行是自己更正。
  ({ r: { chance, pick }, order, gate, flow, later }) => {
    const [T0, T1] = [35, 33].map((amount) => gate({ ...SMALL, sell: ['USD', amount] }, undefined, 'outbound'));
    order(SMALL, ON); order({ ...SMALL, sell: ['USD', 21] }, ON); order(SMALL, { day: 33, first: 1 });
    flow('sell', SMALL.sell, { bill: 31, link: [T0] });
    const part = flow('sell', ['USD', 21], { bill: 31, recon: 'L9', merged: true, link: [T1] });
    const isAdded = chance(0.8);
    if (isAdded) flow('sell', ['USD', 21], { bill: 33, recon: 'L9', merged: true, link: pick([[T1], [T1], [T0, T1], []]), first: 1 });
    later(1, () => { part.amount = isAdded ? 14 : 35; part.link = [T0, T1]; });
  },
  // 调拨单两边都另有手续费：平盘单一张照实际付的、一张照实际收的，有时还有一张两边都照实际的；原主对账ID 有时写在其中一张上。
  ({ r: { chance, pick }, order, gate, flow, later }) => {
    const link = [gate(SMALL)];
    const targets = [[36, 273], [35, 274], ...(chance(0.3) ? [[36, 274]] : [])].map(([sell, buy]) => order({ sell: ['USD', sell], buy: ['HKD', buy] }, { day: pick([31, 31, 33, 41]), first: pick([0, 0, 1]) }));
    const rows = SIDES.map((side) => flow(side, SMALL[side], { bill: 31, fee: 1, link, first: side === 'buy' ? pick([0, 0, 1]) : 0 }));
    if (chance(0.7)) later(pick([0, 1]), () => { pick(targets).main = 'A9'; for (const row of rows) row.main = 'A9'; });
  },
  // 以前配过的一行与它的平盘单一起更正了金额，又进来配；同一笔又来的一行另有一张日期更近的平盘单。有时还有一笔也要旧行的那一张。
  ({ r: { chance, pick }, sides, order, gate, flow, later }) => {
    const side = pick(sides);
    const [[cur, amount], link] = [SMALL[side], pick([[], [gate(SMALL)]])];
    const target = order({ ...SMALL, [side]: [cur, amount + 1] }, FAR);
    order(SMALL, { ...ON, first: pick([0, 1]) });
    const own = flow(side, [cur, amount + 1], { bill: 41, recon: 'L9', link });
    flow(side, SMALL[side], { bill: 31, recon: 'L9', link, first: 1 });
    if (chance(0.4)) flow(side, SMALL[side], { bill: pick([41, 43]), first: 1 });
    later(1, () => { own.amount = amount; target[side] = [cur, amount]; });
  }
];
const OFTEN = [0, 0, 4, 5, 7, 7, 9, 9, 11, 11, 11, 11, 12, 12, 12]; // 第一种按种子轮着摆，每种都碰得到；其余随机，要紧而不易碰上的多摆几次：要让出来的、后来对着同一张调拨单的、各处写着同一个原主对账ID 的、单号相同要一起试的、几张调拨单四个值都相同的、改到不核对的渠道的
// 一串运行用的各行。first 是第一次出现在第几次运行里；同一行前后几次都是同一个对象，变动直接改在上面。
function createChain(seed) {
  const r = randomizer(seed * 6007 + 5);
  const { chance, pick, int } = r;
  // 一半多的专看放开：先少写原主对账ID，两次运行之间再成对地写上，金额种类也少，配过的才会让出来。
  const isDense = chance(0.6);
  const palette = pick(isDense ? [[0, 0, 0, 1], [0]] : [[0, 0, 0, 1], [0, 0, 1, 2], [0, 0, 2], [0]]).map((at) => SHAPES[at]);
  const useRules = chance(0.25);
  const payout = chance(0.2);
  const channels = [{ channel: 'FX-A', method: payout ? PAYOUT : BOTH, sides: payout ? ['sell'] : SIDES }, { channel: 'FX-B', method: BOTH, sides: SIDES },
    chance(0.5) ? { channel: 'FX-C', method: PAYOUT, sides: ['sell'] } : { channel: 'FX-C', method: NETTED, sides: [] }]; // 只有后来改到 FX-C 去的
  const profile = { ...(chance(0.6) ? normalizeProfile({}, '') : randomProfile(r, false)), rules: useRules ? [{ side: pick(SIDES), enabled: true, conditions: [{ field: REFS[0], operator: '等于', orderField: REFS[1] }], lateDays: 14, earlyDays: 14 }] : [] };
  const wide = pick([1, 1, 3, 6]);
  const channelOf = () => (chance(isDense ? 0.98 : 0.92) ? 'FX-A' : 'FX-B');
  const mainOf = (share) => (chance(share) ? `M${int(3)}` : null);
  const firstOf = () => pick([0, 0, 0, 1, 1, 2]);
  const share = isDense ? 0.1 : pick([0.15, 0.4, 0.6]); // 写着原主对账ID 的有多少
  const orders = []; const flows = []; const gates = [];
  const addOrder = ({ sell, buy }, more) => { const at = orders.length; orders.push({ biz: `P${pick(['a', 'b', 'c'])}${at}`, no: `N${9 - at}`, ch: 'FX-A', sell, buy, day: 31, main: null, partly: false, done: false, ref: `R${at}`, first: 0, ...more }); return orders[at]; };
  for (let at = 2 + int(4); at; at -= 1) addOrder(pick(palette), { ch: channelOf(), day: 30 + int(4) * wide, main: mainOf(share), first: firstOf(), ...(orders.length && chance(0.06) ? { no: orders.at(-1).no } : {}) });
  // 有的 BizId 有两三张内容不同的：自动配不了，只能人工归组。单号多半各不相同，有的两张相同，有的没有单号；偶尔连 BizId 也没有。
  const twins = chance(0.55) ? [Object.assign(pick(orders), { first: 0 })] : [];
  const isAlone = twins.length > 0 && chance(0.75); // 有自己的金额与调拨单：付款先到、归给其中一张，收款后到
  if (isAlone) Object.assign(twins[0], times(5), { ch: 'FX-A' });
  for (let left = twins.length && pick([1, 1, 2]); left; left -= 1) {
    const [one] = twins;
    const shape = chance(0.8) ? one : pick(palette);
    twins.push({ ...one, no: pick([`N${9 - orders.length}`, `N${9 - orders.length}`, '', one.no]), sell: shape.sell, buy: shape.buy, day: one.day + pick([0, 1, wide]), main: mainOf(share) });
    orders.push(twins.at(-1));
  }
  if (twins.length && chance(isAlone ? 0.6 : 0.15)) twins[0].no = '';
  if (!twins.length && chance(0.1)) pick(orders).biz = '';
  const addFlow = (side, [cur, total], more = {}) => {
    const fee = chance(0.08) ? pick([1, -1]) : null;
    const item = { biz: `F${pick(['x', 'y', 'z'])}${flows.length}`, ch: channelOf(), side, cur, amount: round(chance(0.7) && fee ? total - fee : total), fee, bill: 30 + int(5) * wide - pick([0, 0, 0, 2]), main: mainOf(share), recon: chance(0.2) ? `X${int(2)}` : `Y${flows.length}`, bank: 'HSBC-SG',
      merged: false, partial: false, pending: false, wrongType: false, done: false, link: [], ref: useRules && chance(0.4) ? `R${int(orders.length)}` : null, first: firstOf(), ...more };
    flows.push(item);
    return item;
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
  const addGate = ({ sell, buy }, no = `T${gates.length}`, kind = 'transfer') => { gates.push(gateway(no, sell, buy, kind)); return gates.at(-1); };
  const makeGate = () => {
    const last = gates.slice(-2).map(({ no }) => no);
    return addGate(pick(palette), last.length > 1 && chance(0.1) ? last.join('+') : undefined, pick(['transfer', 'transfer', 'transfer', 'outbound', 'inbound'])); // 有的真单号就是前两张的用 + 拼起来的
  };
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

  const acts = [[], [], [], []]; // 少见的情形排在第几次运行以前的变动
  const plain = { ch: 'FX-A', fee: null, main: null, ref: null, first: 0 };
  const later = (at, act) => acts[at].push(act);
  const addPlain = (side, [cur, amount], more) => addFlow(side, [cur, amount], { ...plain, amount, ...more, recon: more?.recon ?? `Z${flows.length}` });
  if (isAlone) { const more = { bill: twins[0].day, link: [addGate(times(5))] }; addPlain('sell', times(5).sell, more); addPlain('buy', times(5).buy, { ...more, first: pick([1, 1, 2]) }); }
  const pool = chance(0.6) ? { orders: [...orders], flows: [...flows] } : { orders, flows }; // 随机的变动多半不碰少见的情形里的行
  for (let at = 0, count = pick([0, 1, 1, 2, 2, 2, 2, 3]); at < count; at += 1) SCENES[at ? pick([...SCENES.keys(), ...OFTEN]) : seed % SCENES.length]({ r, sides: channels[0].sides, order: addOrder, gate: addGate, flow: addPlain, later });

  // 两次运行之间的变动。
  const isLinkable = (gate, side) => sidesOf(gate).includes(side);
  // 改到不核对（或不核对这一边）的渠道，已合并的整笔一起；第①步处理掉，又退回来；流水的方向变了；买卖改成同一种币。
  function leave(target, item, kind) {
    if (kind < 4) target.ch = 'FX-C';
    else if (kind < 7) for (const row of flows) { if (row === item || (item.merged && row.merged && row.recon === item.recon && row.side === item.side)) row.ch = 'FX-C'; }
    else if (kind < 10) target.done = !target.done;
    else if (kind === 14) target.buy = [target.buy[0] === target.sell[0] ? 'HKD' : target.sell[0], target.buy[1]];
    else if (!item.merged) { // 合并账单里的一行，渠道账单要各行都认到才算
      if (kind < 13) item.done = !item.done; else Object.assign(item, { side: otherSide(item.side), link: item.link.filter((gate) => isLinkable(gate, otherSide(item.side))) });
    }
  }
  function change() {
    const [target, item] = [pick(pool.orders), pool.flows.length ? pick(pool.flows) : null];
    const kind = int(122);
    if (kind < 22 || !item) target.main = chance(0.75) ? `M${int(3)}` : null;
    else if (kind >= 107) leave(target, item, kind - 107);
    else if (kind > 103) { const side = pick(SIDES); target[side] = pick(palette)[side]; }
    else if (kind < 55) item.main = chance(0.8) ? (chance(0.6) ? target.main : `M${int(3)}`) : null;
    else if (kind < 72) { const list = r.shuffle(gates.filter((gate) => isLinkable(gate, item.side))); item.link = list.slice(0, pick([0, 1, 1, 1, 2])); }
    else if (kind < 78) item.fee = pick([null, 1, -1, 'bad']);
    else if (kind < 82) item.wrongType = !item.wrongType;
    else if (kind < 85) target.partly = !target.partly;
    else if (kind < 88) item.pending = !item.pending;
    else if (kind < 91) item.ch = item.ch === 'FX-A' ? 'FX-B' : 'FX-A';
    else if (kind < 93) target.ch = target.ch === 'FX-A' ? 'FX-B' : 'FX-A';
    else if (kind < 96) item.partial = item.merged && !item.partial;
    else if (kind < 100) { const gate = pick(gates); const shape = pick(SHAPES); if (gate.kind === 'transfer') Object.assign(gate, { sell: shape.sell, buy: shape.buy }); }
    else item.amount = chance(0.5) ? round(item.amount / 2) : pick(SHAPES)[item.side][1];
  }
  // 给一张平盘单与币种相同的流水写上同一个值：一边或两边，网关单对得上的优先，已合并的多半整笔写。
  function agree() {
    const target = pick(pool.orders);
    const value = chance(0.85) ? `A${orders.indexOf(target)}` : `M${int(3)}`;
    if (chance(0.9)) target.main = value;
    const gate = chance(0.6) ? pick([...gates.filter(({ sell, buy }) => sell[1] === target.sell[1] && buy[1] === target.buy[1]), null]) : null;
    for (const side of pick([SIDES, SIDES, ['sell'], ['buy']])) {
      const fit = pool.flows.filter((item) => item.side === side && item.cur === target[side][0] && (!gate || item.link.includes(gate)));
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
      for (const act of acts[index] || []) act();
      if (index) for (let at = int(isDense ? 3 : 4); at; at -= 1) change();
      if (index && isDense) for (let at = 1 + int(3); at; at -= 1) agree();
      // BizId 重复的几张：以后有时只剩其中一张，有时单号改了、没有了，有时又都在。
      const only = index && twins.length && chance(0.7) ? pick([twins[0], ...twins]) : null;
      if (index && twins.length && chance(0.25)) pick(twins).no = pick(['', twins[0].no, `N${int(10)}`, 'N0']);
      if (only && chance(0.2)) only.buy = [only.buy[0], only.buy[1] + pick([1, -1])]; // 那次人工归过组的，以后更正了金额又没有配上
      const isHere = (row) => row.first <= index && ![].concat(row.skip ?? []).includes(index) && !(index && chance(0.1)) && !(only && twins.includes(row) && row !== only);
      const method = index && chance(0.06) ? { method: PAYOUT, sides: ['sell'] } : {}; // 渠道分工偶尔改过：FX-A 那一次只核对付款
      const linked = (row) => ({ ...row, link: gates.filter((gate) => row.link.includes(gate)) }); // 几张网关单总按同一个先后写
      return structuredClone({ profile, channels: channels.map((item, at) => ({ ...item, ...(at ? {} : method) })), orders: orders.filter(isHere), flows: flows.filter(isHere).map(linked) });
    } };
}
// 全量表里只处理了一部分的、都处理过了的订单号；没有单号的查不到。
function numbersOf(orders) {
  const [partly, done] = ['partly', 'done'].map((key) => new Set(orders.filter((item) => item[key] && item.no).map(({ no }) => no)));
  return [partly, new Set([...done].filter((no) => !partly.has(no)))];
}
// 运行用的输入。
function chainInput({ profile, channels, orders, flows }, shuffle = (list) => list) {
  const [partly, done] = numbersOf(orders);
  const writeoffs = [...[...partly].flatMap((no) => [writeoff({ no, key: `${no}-1` }), writeoff({ no, key: `${no}-2`, done: true })]), ...[...done].map((no) => writeoff({ no, key: `${no}-1`, done: true })),
    ...flows.filter((item) => item.done).map(({ biz, ch }) => writeoff({ no: `B-${biz}`, key: biz, channel: ch, done: true, 订单类型: '渠道账单' }))];
  return { channels: channels.map(({ channel, method }) => ({ channel, method })), config: { general: profile }, writeoffs,
    orders: shuffle(orders.map((item) => order({ biz: item.biz, no: item.no, channel: item.ch, sell: item.sell, buy: item.buy, settle: dateOf(item.day), main: item.main, 交易时间: dateText(dateOf(item.day)), 创建时间: dateText(dateOf(item.day)),
      'Valuedate(SELL)': dateText(dateOf(item.day)), 'Valuedate(BUY)': dateText(dateOf(item.day)), [REFS[1]]: item.ref }))),
    flows: shuffle(flows.map((item) => flow({ biz: item.biz, [item.side]: [item.cur, item.amount], fx: item.ch, fee: item.fee, bill: dateOf(item.bill), recon: item.recon, bank: item.bank, merged: item.merged, partial: item.partial, pending: item.pending, link: item.link, main: item.main,
      [REFS[0]]: item.ref, type: item.wrongType ? (item.side === 'sell' ? 'FX-buy' : 'FX-sell') : null }))) };
}

// —— 以前的批次 ——

const linkText = (gates) => gates.map(({ key }) => key).join('|'); // 对着哪几张网关单；结果库里记的关联号是摘要，不拿来比
const readBatch = ({ query }) => {
  const links = Map.groupBy(query('SELECT link, key, kind, order_no AS no FROM links ORDER BY link, n'), ({ link }) => link);
  return {
    orders: query('SELECT o.seq, o.biz_id AS biz, o.order_no AS no, c.name AS ch, o.kind, o.bad, o.grp, o.final_id AS id, o.main_id AS main, o.sell_cur, o.sell_amt, o.buy_cur, o.buy_amt FROM orders o JOIN channels c ON c.id = o.ch'),
    flows: query('SELECT f.id AS seq, f.biz_id AS biz, c.name AS ch, f.kind, f.side, f.cur, f.amt, f.fee, f.main_id AS main, f.final_id AS id, f.recon_id AS recon, f.bank_key AS bank, f.merged, f.link FROM flows f LEFT JOIN channels c ON c.id = f.ch').map((row) => ({ ...row, gates: links.get(row.link) || [] })).map((row) => ({ ...row, link: linkText(row.gates) })),
    pairs: query('SELECT oseq, side, flow, auto, hit, four, many, identity FROM pairs WHERE active = 1'),
    orderGaps: query('SELECT oseq, side, reason, held FROM order_gaps WHERE active = 1'), flowGaps: query('SELECT flow, reason, held FROM flow_gaps WHERE active = 1'),
    vetoes: query('SELECT order_biz AS "order", flow_biz AS flow FROM vetoes WHERE active = 1')
  };
};
const isSettledGap = ({ held, reason }) => !held && reason !== 'prior-batch';
const isUsing = (identity, { key }) => gatesIn(identity).includes(key); // 标识说的是不是（也含）这张网关单
const transfersIn = (identity) => gatesIn(identity).filter(hasTransfer);
const bankOf = ({ bank }) => bank.toLowerCase();
const billOf = (row) => JSON.stringify([row.recon, row.ch, row.side, row.cur, bankOf(row)]); // 这次的同一笔合并账单

// 本次的各行：平盘单排好先后（id 从 1 起），流水写成比较用的样子。table 是表里全部的平盘单，orders 只有参与匹配的。out 是不参与的原因，参与的为空；idle 见 findConclusions。
function readRound({ profile, channels, orders, flows }) {
  const sidesOf = new Map(channels.map(({ channel, sides }) => [channel, sides]));
  const money = ([cur, amt]) => ({ cur: curOf(cur), raw: cur, amt: textOf(amt) });
  const [partly, done] = numbersOf(orders); // 按订单号看：只处理了一部分的，这个订单号的都不能自动配；都处理过了的不参与
  // 用到的列都相同的几行只算一行；BizId 为空的、参与的里面 BizId 相同而用到的列不同的几张，都不能自动配。
  const usedOf = ({ biz, ch, no, sell, buy, day, main, ref }) => JSON.stringify([biz, ch, no, sell, buy, day, main || '', profile.rules.length ? ref : '']);
  const table = [...Map.groupBy(orders, usedOf).values()].map(([first]) => first).sort((a, b) => byText(a.no, b.no) || byText(a.biz, b.biz)).map((item) => {
    const [sides, sell, buy] = [sidesOf.get(item.ch), money(item.sell), money(item.buy)];
    return { ...item, sell, buy, sides, main: item.main || '', out: !sides.length ? OUT.CHANNEL : done.has(item.no) ? OUT.DONE : sell.cur === buy.cur ? OUT.SAME : '', prior: {}, idle: {} };
  });
  const isUnknown = ({ biz }, some) => biz === '' || some.filter((item) => item.biz === biz).length > 1;
  const matching = table.filter(({ out }) => !out);
  matching.forEach((item, at) => Object.assign(item, { id: at + 1, bad: isUnknown(item, matching) ? 'biz-id' : partly.has(item.no) ? 'partly-written-off' : '' }));
  for (const item of table) item.isRepeated = isUnknown(item, table);
  const items = flows.map((item) => {
    const [fee, sides] = [item.fee === 'bad' ? '' : textOf(item.amount + (item.fee || 0)), sidesOf.get(item.ch)];
    const bad = fee === '' ? 'fee-invalid' : item.wrongType ? 'type-direction' : item.merged && item.partial ? 'merged-incomplete' : '';
    const out = item.pending ? '待确认' : !sides.length ? OUT.CHANNEL : item.done ? OUT.DONE : !sides.includes(item.side) ? OUT.SIDE : '';
    return { ...item, id: item.biz, cur: curOf(item.cur), raw: item.cur, amt: textOf(item.amount), fee, main: item.main || '', bad, out, isMatching: !out, link: linkText(item.link), gates: item.link, prior: null, idle: null };
  });
  const split = splitAcross(items.filter(({ isMatching }) => isMatching));
  for (const item of items) item.isSplit = split.has(item);
  return { table, orders: matching, flows: items };
}

// —— §5.6 各步 ——

// 一张平盘单的一边最近一次有结论的批次，没有为 null。changed 是渠道、币种、金额与那次不同了，两边都看。
function lastOrderBatch(item, side, olds) {
  for (const [batch, { orders, pairs, orderGaps: gaps }] of olds.entries()) {
    const isMatched = (old) => pairs.some((pair) => pair.oseq === old.seq && pair.side === side);
    const all = orders.filter((row) => row.biz === item.biz && row.kind === 'matching');
    // 那次有几张 BizId 相同、内容不同的：单号相同的恰好一张就是它（没有单号的认不出，不算相同）；分不出的，其中有配上的算认不准，都没有配上的这个批次不算。
    const named = all.length > 1 ? all.filter((row) => row.no !== '' && row.no === item.no) : all;
    if (all.length > 1 && named.length !== 1) { if ((named.length ? named : all).some(isMatched)) return { batch, isUnsure: true }; continue; }
    const [old] = named;
    if (!old) continue;
    const matched = isMatched(old);
    if (!matched && !(old.bad !== 'biz-id' && gaps.some((gap) => gap.oseq === old.seq && gap.side === side && isSettledGap(gap)))) continue;
    const changed = old.ch !== item.ch || SIDES.some((at) => old[`${at}_cur`] !== item[at].cur || old[`${at}_amt`] !== item[at].amt);
    return { batch, old, matched, changed, same: !changed && old.main === item.main };
  }
  return null;
}
// 一行流水的，另看方向与含费金额。
function lastFlowBatch(item, olds) {
  for (const [batch, { flows, flowGaps: gaps }] of olds.entries()) {
    const old = flows.find((row) => row.biz === item.biz && row.kind === 'matching');
    if (!old || !(old.id !== '' || gaps.some((gap) => gap.flow === old.seq && isSettledGap(gap)))) continue;
    const changed = old.ch !== item.ch || old.side !== item.side || old.cur !== item.cur || old.amt !== item.amt || old.fee !== item.fee;
    return { batch, old, matched: old.id !== '', changed, relinked: old.link !== item.link, same: !changed && old.main === item.main };
  }
  return null;
}
// 每一行最近一次有结论的批次：参与匹配的写进 prior；在表里、这次却不参与匹配（或渠道不核对这一边）的写进 idle，只为看以前那一组变了没有。
// 这次 BizId 不止一张的，认不准是哪一张，与第②步还没确认的流水都不写。那次 BizId 不止一张的，不参与的不比变了没有。
function findConclusions(now, olds) {
  for (const item of now.table) for (const side of SIDES) {
    const isIn = !item.out && item.sides.includes(side);
    const last = (isIn ? item.bad === 'biz-id' : item.isRepeated) ? null : lastOrderBatch(item, side, olds);
    if (last && isIn) item.prior[side] = last;
    if (last && !isIn) item.idle[side] = { ...last, changed: last.changed && last.old.bad !== 'biz-id', why: item.out || OUT.SIDE };
  }
  for (const item of now.flows) {
    const last = item.pending ? null : lastFlowBatch(item, olds);
    if (item.isMatching) item.prior = last; else if (last) item.idle = { ...last, why: item.out };
  }
}
// 一个批次里算一组的，每一边各算各的。自动配的按那次记下的第几组（grp，每次的结果都由 compareNext 核对过）；那次由人工调整过、整组重算过的，按渠道与主对账ID。
function teamsOf({ orders, flows, pairs }, batch) {
  const [orderAt, flowAt] = [orders, flows].map((rows) => new Map(rows.map((old) => [old.seq, old])));
  const keyOf = ({ oseq, side, auto }) => { const { ch, grp, id } = orderAt.get(oseq); return JSON.stringify([side, ch, auto, auto ? grp : id]); };
  return [...Map.groupBy(pairs, keyOf).values()].map((list) => {
    const [mine, theirs] = [new Set(list.map(({ oseq }) => orderAt.get(oseq))), new Set(list.map(({ flow: seq }) => flowAt.get(seq)))];
    const [{ ch, id }] = mine;
    return { batch, ch, id, side: list[0].side, manual: list.some(({ hit }) => hit === 'manual'), orders: [...mine], flows: [...theirs], pairs: list.map((pair) => ({ ...pair, was: pair.identity })) };
  });
}
// 以前各组这次怎样。各行里 row 是这次参与匹配的那一行，没有为 null；idle 是在表里、却不参与的；都要它最近一次有结论的就是这一次。
// isChanged：比出来变了；或这次在表里、在后来的批次里有结论而没有配上（那次 BizId 不止一张的，业务订单号也相同才是它）。没有一行参与匹配的组也看：变了的，它以前配过的不再算数。
function findGroups(now, olds) {
  const groups = olds.flatMap(teamsOf);
  for (const group of groups) {
    const { batch, side, manual } = group;
    const memberOf = (old, item, prior, idle) => {
      const last = prior || idle;
      const isThis = last?.batch === batch && last.old === old;
      const isLater = last?.batch < batch && (old.bad !== 'biz-id' || (old.no !== '' && old.no === item.no));
      return { old, row: isThis && prior ? item : null, idle: isThis && !prior ? idle : null, isChanged: isThis ? last.changed : isLater && !last.isUnsure && !last.matched };
    };
    group.orders = group.orders.map((old) => { const item = now.table.find(({ biz, prior, idle }) => biz === old.biz && (prior[side] || idle[side])); return memberOf(old, item, item?.prior[side], item?.idle[side]); });
    group.flows = group.flows.map((old) => { const item = now.flows.find(({ biz }) => biz === old.biz); return memberOf(old, item, item?.prior, item?.idle); });
    const members = [...group.orders, ...group.flows];
    group.state = members.some(({ isChanged }) => isChanged) ? 'changed' : members.some(({ row }) => !row || (row.bad !== '' && !manual)) ? 'closed' : 'carry';
    for (const { row } of group.orders) if (row) row.prior[side].group = group;
    for (const { row } of group.flows) if (row) row.prior.group = group;
  }
  return groups;
}
const isInUse = ({ orders, flows }) => [...orders, ...flows].some(({ row }) => row); // 有这次参与匹配的行的组
// 组里有一行那次以后变过：渠道、币种金额、原主对账ID、网关单，或后来的批次里没有配上。
const isMoved = ({ orders, flows, side, state }) => state === 'changed' || orders.some(({ row }) => row && !row.prior[side].same) || flows.some(({ row }) => row && (!row.prior.same || row.prior.relinked));
// 对着的网关单与那次不同了：标识照这次的重算。
function renewIdentities(groups) {
  const renewed = new Set();
  for (const group of groups.filter(({ state }) => state !== 'changed')) {
    const rowOf = (pair) => group.flows.find(({ old }) => old.seq === pair.flow)?.row || null;
    const keysOf = (pair) => rowOf(pair).gates.map(({ key }) => key);
    for (const pairs of Map.groupBy(group.pairs, ({ oseq }) => oseq).values()) {
      const here = pairs.filter(rowOf);
      if (!here.some((pair) => rowOf(pair).prior.relinked)) continue;
      const change = (list, identity) => { for (const pair of list) if (pair.identity !== identity) { pair.identity = identity; renewed.add(pair); } };
      if (group.manual) { for (const pair of here) { const keys = keysOf(pair); if (!keys.includes(pair.identity)) change([pair], keys.length === 1 ? keys[0] : ''); } continue; }
      // 在场各行都还对着它的不变；按合计配的，各行都对着其中的、每张也都有行对着的，也不变。
      const [gates, lists] = [gatesIn(pairs[0].identity), here.map(keysOf)];
      if (gates.length && lists.every((keys) => keys.some((key) => gates.includes(key))) && gates.every((gate) => lists.some((keys) => keys.includes(gate)))) continue;
      const common = lists[0].filter((key) => lists.every((keys) => keys.includes(key)));
      change(pairs, group.orders.length === 1 && common.length === 1 ? common[0] : '');
    }
  }
  // 一张调拨单只对着一张平盘单（BizId 相同的是同一张），沿用的、不再配的都算，不分换汇渠道，按合计配的逐张看：撞上了先听没有重算的；没有重算的不止一张、或都是重算的，听其中最近的批次；要听的里面仍有两张平盘单的都不听。没有听的写空。
  // 各张都按写空以前的样子看，有一张要写空的，整个标识写空；这一组里不在场的流水，也不再算就经它配上的（isCleared）。
  const claims = Map.groupBy(groups.filter(({ state, manual }) => state !== 'changed' && !manual).flatMap((group) => group.pairs.flatMap((pair) => transfersIn(pair.identity)
    .map((key) => ({ key, pair, batch: group.batch, isNew: renewed.has(pair), target: group.orders.find(({ old }) => old.seq === pair.oseq).old.biz })))), ({ key }) => key);
  const lost = [...claims.values()].flatMap((list) => {
    const olds = list.filter(({ isNew }) => !isNew);
    const kept = olds.length ? olds : list;
    const latest = Math.min(...kept.map(({ batch }) => batch));
    const heard = new Set(kept.filter(({ batch }) => batch === latest).map(({ target }) => target));
    return list.filter(({ target }) => heard.size > 1 || !heard.has(target)).map(({ pair }) => pair);
  });
  for (const pair of lost) Object.assign(pair, { identity: '', isCleared: true });
}
// 一组的平盘单由哪几张网关单占着。
function holdersOf(group, row) {
  if (!group.manual) { const { old } = group.orders.find((member) => member.row === row); return [...new Set(group.pairs.filter(({ oseq }) => oseq === old.seq).map(({ identity }) => identity).filter(Boolean))]; }
  return [...new Set(group.pairs.flatMap(({ identity, flow: seq }) => { const { old, row: item } = group.flows.find((member) => member.old.seq === seq); return identity !== '' ? [identity] : (item || old).gates.map(({ key }) => key); }))].sort();
}
const isKept = (group) => Boolean(group) && (group.state === 'carry' || group.state === 'closed');
const isHeld = (group, free) => isKept(group) && !free.has(group); // 沿用、不再配的；free 是当时放开着的组
const isAuto = (row) => row.bad === '' && !row.isSplit; // 能自动配的流水；判成可能重复的仍算，放开了别的组也许就不重复了
const isShared = (now, ch, main) => new Set(now.table.filter((item) => item.ch === ch && item.main === main).map(({ no }) => no)).size > 1; // 同渠道里不参与匹配的平盘单也算
// 本来就按原主对账ID 配着的，不放开：几张平盘单、组里的流水、它们那几张调拨单另一边的流水，填了的都是同一个值，平盘单与流水里各至少有一行填了。这个值被几个订单号共用也算。
function isAgreed(group, now) {
  const mains = [...new Set(group.orders.map(({ row }) => row.main).filter(Boolean))];
  if (mains.length !== 1) return false;
  const transfers = group.pairs.flatMap(({ identity }) => transfersIn(identity));
  const theirs = now.flows.filter((row) => row.isMatching && isAuto(row) && row.ch === group.ch && row.side !== group.side && row.gates.some(({ key }) => transfers.includes(key)));
  const written = [...group.flows.map(({ row }) => row), ...theirs].filter(({ main }) => main !== '');
  return written.length > 0 && written.every(({ main }) => main === mains[0]);
}

const numberKey = (row) => JSON.stringify([row.recon, bankOf(row), row.side, row.cur]);
// 以前配过、现在仍算数的流水：{ row, group: 能放开的才写, side, cur, amt, fee, recon, bank, merged, linked, batch, id, keys: 用掉的网关单, isExact, ordersBy(网关单): 经它配给了那个批次里的哪几张平盘单 }。
function findPaid(now, olds, groups) {
  const paid = [];
  const add = (source, pairs, group, row) => {
    const { gates } = source;
    const exact = gates.filter((gate) => pairs.some(({ identity }) => isUsing(identity, gate)));
    const used = exact.length ? exact : gates;
    const oldOf = (seq) => ({ ...group.orders.find(({ old }) => old.seq === seq).old, batch: group.batch });
    paid.push({ side: source.side, cur: source.cur, amt: source.amt, fee: source.fee, recon: source.recon, bank: source.bank, merged: Boolean(source.merged), row, group: row && group, linked: gates.length > 0, batch: group.batch, id: group.id,
      keys: used.map(({ key }) => key), isExact: exact.length > 0,
      ordersBy: (gate) => (group.manual ? group.orders.map(({ old }) => old.seq) : pairs.filter(({ identity }) => !exact.length || isUsing(identity, gate)).map(({ oseq }) => oseq)).map(oldOf) });
  };
  for (const row of now.flows) if (row.isMatching && isKept(row.prior?.group)) add(row, row.prior.group.pairs.filter((pair) => pair.flow === row.prior.old.seq), row.prior.group, row);
  // 不在场的按那个批次里的算，只有标识因为撞上了写空的不再算就经它配上。
  const seen = new Set(now.flows.filter(({ isMatching }) => isMatching).map(({ biz }) => biz));
  olds.forEach(({ flows, flowGaps: gaps }, batch) => {
    for (const old of flows) {
      if (old.kind !== 'matching' || seen.has(old.biz) || !(old.id !== '' || gaps.some((gap) => gap.flow === old.seq && isSettledGap(gap)))) continue;
      seen.add(old.biz);
      const group = groups.find((item) => item.batch === batch && item.flows.some((member) => member.old === old));
      if (group && group.state !== 'changed') add(old, group.pairs.filter((pair) => pair.flow === old.seq).map((pair) => ({ ...pair, identity: pair.isCleared ? '' : pair.was })), group, null);
    }
  });
  return paid;
}
// 以前配过的分成一笔一笔：单独一行的各是一笔；已合并的，同一个批次里的合起来一笔，按主对账ID 分开也各是一笔。
function paidBills(olds) {
  const subs = olds.filter(({ merged }) => merged);
  return [...olds.filter(({ merged }) => !merged).map((item) => [item]), ...Map.groupBy(subs, ({ batch }) => batch).values(), ...Map.groupBy(subs, ({ batch, id }) => JSON.stringify([batch, id])).values()]
    .map((list) => ({ list, isBill: list[0].merged, amt: addUp(list.map(({ amt }) => amt)), linked: list.some(({ linked }) => linked) }));
}
// 一笔付的是它对着的哪几张网关单：只对着一张的就是它；几张合计正好等于它的，全部；其次恰好一张等于它的；有几张等于它的说不准，一张都不算；都不等的分不出，全部。金额只看含手续费的合计，有一行手续费认不出的也分不出。
function gatesPaidBy(list) {
  const [{ side, cur }] = list;
  const gates = [...new Map(list.flatMap((row) => row.gates).map((gate) => [gate.key, gate])).values()];
  if (gates.length < 2) return gates;
  const amountAt = (gate) => (gate[side] && curOf(gate[side][0]) === cur ? textOf(gate[side][1]) : null);
  if (list.some(({ fee }) => fee === '')) return gates;
  const mine = addUp(list.map(({ fee }) => fee));
  const theirs = gates.map(amountAt);
  if (theirs.every((amt) => amt !== null) && mine === addUp(theirs)) return gates;
  const equal = gates.filter((_gate, at) => theirs[at] === mine);
  return equal.length === 0 ? gates : equal.length === 1 ? equal : [];
}
// 靠同一笔认出来的 [{ key: 网关单, side, list: 以前那一笔的各行, same: 与它单号、金额都相同的各行 }]：以前的一笔没有网关单，这次没有着落的一笔（不全是以前配过的）与它相同、各行都能自动配、对着网关单，它付的那几张也算以前那一笔用掉。
// 只拿来认又来一行的；same 里的各行自己照单号判。
function impliedUses(open, paid) {
  const uses = [];
  for (const [key, rows] of Map.groupBy(open.filter(({ recon }) => recon !== ''), numberKey)) {
    const bare = paidBills(paid.filter((item) => numberKey(item) === key)).filter(({ linked }) => !linked);
    const news = [...rows.filter(({ merged }) => !merged).map((row) => [row]), rows.filter(({ merged }) => merged)].filter(({ length }) => length).map((list) => ({ list, amt: addUp(list.map(({ amt }) => amt)) }));
    for (const { list, amt } of news) {
      if (list.some(({ bad }) => bad !== '') || list.every((row) => row.prior?.matched)) continue;
      const faced = gatesPaidBy(list);
      const same = new Set(news.filter((other) => other.amt === amt).flatMap((other) => other.list));
      for (const old of bare) if (old.amt === amt) for (const { key: gate } of faced) uses.push({ key: gate, side: list[0].side, list: old.list, same });
    }
  }
  return uses;
}
const isPart = ({ merged, recon }) => Boolean(merged) && recon !== ''; // 合并账单里的一行
// 一笔的发生额、含手续费的金额；有一行手续费认不出的没有后一个。
const amountsOf = (rows) => [addUp(rows.map(({ amt }) => amt)), ...(rows.some(({ fee }) => fee === '') ? [] : [addUp(rows.map(({ fee }) => fee))])];
// 一行流水自己以前用掉的网关单：那次就经这几张配上的；分不出的，对着的都算。没有配过的没有。
function ownKeys(row) {
  if (!row.prior?.matched) return [];
  const pairs = row.prior.group.pairs.filter((pair) => pair.flow === row.prior.old.seq);
  const exact = row.gates.filter((gate) => pairs.some(({ identity }) => isUsing(identity, gate)));
  return (exact.length ? exact : row.gates).map(({ key }) => key);
}
// 一行流水对着的一张网关单，同一边由以前别的哪几行用掉了：以前配过的，与靠同一笔认出来的（一笔一项）。别的流水只是对着、分不出用的是哪张的，自己以前也用着的那几张不算。
const directUsers = (paid, key, row) => paid.filter((item) => item.side === row.side && item.keys.includes(key) && (item.isExact || !ownKeys(row).includes(key)));
const impliedUsers = (uses, key, row) => (ownKeys(row).includes(key) ? [] : uses.filter((use) => use.key === key && use.side === row.side && !use.same.has(row)).map(({ list }) => list));
const usersOfGate = (paid, uses, key, row) => [...directUsers(paid, key, row), ...impliedUsers(uses, key, row).flat()];
// 又来一行的：marks 是流水 → 原因，grounds 是据以这样判的以前各行；还有各行对着的网关单里，以前已经被别的流水用掉、不再算的（usedBy）。放开了的组当作没有配过：它们的流水没有着落，它们用掉的不算。
function findRepeats(now, allPaid, free) {
  const marks = new Map(); const grounds = new Map(); const usedBy = new Map();
  const mark = (row, reason, items) => { marks.set(row, reason); grounds.set(row, items); };
  const open = now.flows.filter((row) => row.isMatching && !isHeld(row.prior?.group, free));
  const paid = allPaid.filter(({ group }) => !free.has(group));
  const isOwn = (row) => Boolean(row.prior?.matched);
  const uses = impliedUses(open, paid);
  // 这一行所在的一笔里没有着落的各行；以前配过的一行所在的各笔（paidBills 的分法）。单独一行的都是它自己。
  const pieceOf = (row) => (isPart(row) ? open.filter((item) => isPart(item) && billOf(item) === billOf(row)) : [row]);
  const billsWith = (item) => (isPart(item) ? paidBills(paid.filter((other) => numberKey(other) === numberKey(item))).filter(({ isBill, list }) => isBill && list.includes(item)).map(({ list }) => list) : [[item]]);
  for (const row of open) {
    const usersOf = (key) => usersOfGate(paid, uses, key, row);
    const used = row.gates.filter(({ key }) => usersOf(key).length);
    if (!used.length) continue;
    const [rest, piece] = [row.gates.filter((gate) => !used.includes(gate)), pieceOf(row)];
    const amounts = amountsOf(piece);
    // 与网关单比：先看含手续费的合计，对着的几张（用掉的也算）里一张都不等于它，才看发生额合计。
    const worth = (gate) => (gate[row.side] && curOf(gate[row.side][0]) === row.cur ? textOf(gate[row.side][1]) : null);
    const [plain, withFee] = amounts;
    const told = row.gates.some((gate) => worth(gate) === withFee) ? withFee : plain;
    const isSame = (gate) => worth(gate) === told;
    const isPaidAs = ({ key }) => [...directUsers(paid, key, row).flatMap(billsWith), ...impliedUsers(uses, key, row)].some((list) => list[0].cur === row.cur && amountsOf(list).some((amt) => amounts.includes(amt)));
    // 一张都不剩的，自己以前配过的也算重复，不退成只比一边。还有剩的：这一笔的各行都是以前配过的照常配剩下的，不然要看金额。
    if (!rest.length || (!piece.every(isOwn) && !rest.some(isSame) && used.some((gate) => isSame(gate) || isPaidAs(gate)))) mark(row, 'repeat', used.flatMap(({ key }) => usersOf(key)));
    else usedBy.set(row, used.map(({ key }) => key));
  }
  const byGate = new Map(grounds); // 照网关单判的
  // 单号、银行渠道、方向、币种都相同的，看发生额。
  for (const [key, rows] of Map.groupBy(open.filter((row) => row.recon !== ''), numberKey)) {
    const olds = paidBills(paid.filter((item) => numberKey(item) === key));
    const [singles, bills] = [olds.filter(({ isBill }) => !isBill), olds.filter(({ isBill }) => isBill)];
    const alike = (olders, amt, linked) => olders.filter((item) => item.amt === amt && !(linked && item.linked)).flatMap(({ list }) => list);
    for (const row of rows.filter((item) => !item.merged && !isOwn(item))) if (!marks.has(row)) { const found = alike([...singles, ...bills], row.amt, row.gates.length > 0); if (found.length) mark(row, 'repeat', found); }
    // 合并账单按没有着落的全部行合计，自己以前配过、这次按新的处理的也在内；里面至少有一行是从来没有配过的才看，判出来的整笔都算。
    const parts = rows.filter(({ merged }) => merged);
    if (parts.every(isOwn)) continue;
    const total = addUp(parts.map(({ amt }) => amt));
    const found = [...alike(bills, total, false), ...alike(singles, total, parts.some(({ gates }) => gates.length > 0))];
    if (found.length || bills.length) for (const row of parts) if (!marks.has(row)) mark(row, found.length ? 'repeat' : 'merged-incomplete', found.length ? found : bills.flatMap(({ list }) => list));
  }
  // 没有网关单、从来没有配过的，跟着同一个换汇渠道里与它同一笔而有网关单的那一笔：那一笔里有能自动配的一行照网关单判成了重复，它也是。
  const pieces = billsOf(now.flows.filter(({ isMatching }) => isMatching));
  for (const { list, ch, key } of pieces.filter(({ isLinked }) => !isLinked)) {
    const rows = pieces.filter((other) => other.isLinked && other.ch === ch && other.key === key).flatMap((other) => other.list).filter((row) => row.bad === '' && byGate.has(row));
    if (rows.length) for (const row of list) if (open.includes(row) && !isOwn(row) && !marks.has(row)) mark(row, 'repeat', rows.flatMap((other) => byGate.get(other)));
  }
  return { marks, grounds, usedBy, uses };
}
// 调拨单的这一边以外、占着另一边的以前各行：标识就是它的优先，没有才看对着几张、分不出的。
function usersAcross(paid, free, { key, side }) {
  const all = paid.filter((item) => item.side === otherSide(side) && item.keys.includes(key) && !free.has(item.group));
  return all.some(({ isExact }) => isExact) ? all.filter(({ isExact }) => isExact) : all;
}
// 调拨单的这一边只能配给哪张平盘单：平盘单的 id；-1 是不能配给别的；没有限制的为 null。
function boundTo(now, paid, free, { ch, key, side }) {
  const targets = usersAcross(paid, free, { key, side }).flatMap(({ ordersBy }) => ordersBy({ key }));
  if (!targets.length) return null;
  // 有几张按那几个批次里的行算：同一批次里 BizId 相同的两行是两张，不同批次里的是同一张。只有一张、那次它的 BizId 重复的，业务订单号也要与这次那张相同，两头都为空的不算。
  const [{ biz }] = targets;
  const isOne = biz !== '' && targets.every((item) => item.biz === biz) && [...Map.groupBy(targets, ({ batch }) => batch).values()].every((list) => new Set(list.map(({ seq }) => seq)).size === 1);
  const found = now.orders.filter((item) => item.biz === biz && item.ch === ch);
  return isOne && found.length === 1 && targets.every(({ bad, no }) => bad !== 'biz-id' || (no !== '' && no === found[0].no)) ? found[0].id : -1;
}

// 一行没有着落的流水不自动配的原因：自己的、可能重复的、分在几个换汇渠道的，依次看；没有为空。
const reasonOf = (row, marks) => row.bad || marks.get(row) || (row.isSplit ? SPLIT : '');
// 一个渠道照现在的情形归笔、配对。free 是放开的组，marks、usedBy 是照它判出来的又来一行的；isTrial 只做原主对账ID 那一步。
function solve(now, ch, { profile, paid, vetoes, free, repeats: { marks, usedBy }, isTrial }) {
  const all = now.flows.filter((row) => row.isMatching && row.ch === ch);
  const play = all.filter((row) => IN_PLAY.includes(reasonOf(row, marks)) && !isHeld(row.prior?.group, free));
  const broken = new Set(all.filter((row) => row.merged && !play.includes(row)).map(billOf));
  const gatesOf = (row) => row.gates.filter(({ key }) => !usedBy.get(row)?.includes(key));
  // 字段规则（只有「等于」）：指到的平盘单与它同一个取值。
  const [rule] = profile.rules;
  const orders = now.orders.filter((item) => item.ch === ch);
  const ruleOf = (row) => { const hits = rule && rule.side === row.side && row.ref ? orders.filter(({ ref }) => ref === row.ref) : []; return hits.length ? { refs: [row.ref], single: new Set(hits.map(({ no }) => no)).size === 1, lateDays: rule.lateDays, earlyDays: rule.earlyDays } : null; };
  const rowOf = (row, bad) => ({ id: row.id, bizId: row.biz, side: row.side, cur: row.cur, raw: row.raw, amt: row.amt, fee: row.fee, reconId: row.recon, channelKey: row.bank, merged: row.merged, bad, orders: gatesOf(row).map(({ key }) => key), bill: numberOf(row.bill), value: numberOf(row.bill), mainId: row.main, rule: ruleOf(row), paid: Boolean(row.prior?.matched) });
  const moneyOf = (money) => (money ? { cur: curOf(money[0]), amt: textOf(money[1]) } : null);
  const gatewaysOf = (rows) => [...new Map(rows.flatMap(gatesOf).map((gate) => [gate.key, { key: gate.key, kind: gate.kind, no: gate.no, transfer: gate.kind === 'transfer', sell: moneyOf(gate.sell), buy: moneyOf(gate.buy) }])).values()];
  const { tickets, blocks, pools, blocked } = referenceBundle({ rows: play.map((row) => rowOf(row, reasonOf(row, marks) || (row.merged && row.recon !== '' && broken.has(billOf(row)) ? 'merged-incomplete' : ''))), orders: gatewaysOf(play) });
  // 换着归要用：每一边以前配给了谁，空票也要给；只有一边有流水的，这张票就只能配给那一张。
  const spares = new Set(pools.flatMap((pool) => pool.tickets).filter((ticket) => !tickets.includes(ticket)));
  for (const { ticket, sides } of [...[...tickets, ...spares].map((item) => ({ ticket: item, sides: SIDES.filter((side) => item.units[side]) })), ...blocks.flatMap((block) => block.tickets.map((ticket) => ({ ticket, sides: ticket.keys[0].counts })))]) {
    ticket.bounds = Object.fromEntries(SIDES.map((side) => [side, ticket.transfer ? boundTo(now, paid, free, { ch, key: ticket.identity, side }) : null]));
    ticket.bound = sides.length === 1 ? ticket.bounds[sides[0]] : null;
  }
  const pointing = all.map((row) => ({ side: row.side, rule: ruleOf(row) })).filter((item) => item.rule);
  const list = orders.map((item) => {
    const day = numberOf(item.day);
    const [need, holders, pointed] = [{}, { sell: [], buy: [] }, {}];
    for (const side of SIDES) {
      const { group, isUnsure } = item.prior[side] || {};
      need[side] = item.bad === '' && item.sides.includes(side) && !isUnsure && !isHeld(group, free); // 认不准以前是哪一张的，这一边关掉，没有占用者
      if (isHeld(group, free)) holders[side] = holdersOf(group, item);
      pointed[side] = pointing.some((entry) => entry.side === side && entry.rule.refs.includes(item.ref));
    }
    return { id: item.id, no: item.no, sell: item.sell, buy: item.buy, days: { settle: day, bill: day, trade: day, create: day, sellValue: day, buyValue: day }, need, holders, pointed, mainId: item.main !== '' && !isShared(now, ch, item.main) ? item.main : '', refs: pointing.some((entry) => entry.rule.refs.includes(item.ref)) ? [item.ref] : [] };
  });
  const dealt = referenceDeal({ tickets, pools }, list);
  numberTickets({ tickets: dealt, blocks });
  // 第②步待确认的流水留着的平盘单，不给只比一边的流水（spec §4.6）。
  const waiting = now.flows.filter((row) => row.pending && row.ch === ch && orders[0]?.sides.includes(row.side));
  const together = referenceBundle({ rows: [...play, ...waiting].map((row) => rowOf(row, row.fee === '' ? 'fee-invalid' : '')), orders: gatewaysOf([...play, ...waiting]) });
  const shadows = [...waitingKeys(together, ({ id }) => waiting.some((row) => row.id === id)).flatMap(({ sell, buy, counts }) => counts.map((side) => ({ side, sell, buy }))),
    ...waiting.flatMap((row) => row.gates.map((gate) => ({ side: row.side, sell: moneyOf(gate.sell), buy: moneyOf(gate.buy) })))].filter(({ sell, buy }) => sell?.amt && buy?.amt);
  const refused = vetoes.flatMap((item) => (now.flows.some(({ biz }) => biz === item.flow) ? orders.filter(({ biz }) => biz === item.order).map(({ id }) => ({ order: id, row: item.flow })) : []));
  const input = { profile, orders: list, tickets: dealt, blocks, shadows, vetoes: refused };
  const result = matchGroup({ ...structuredClone(input), withTrace: !isTrial, originOnly: isTrial });
  if (!isTrial) verifyMatch(input, result);
  return { pairs: result.pairs, tickets: dealt, blocks, blocked };
}

// —— 因原主对账ID 放开 ——

// 占用者容得下这张票（techdoc §5.4 条件 3）。
function isWelcome({ identity, orders }, holders, isTotal) {
  if (!orders.length) return true;
  if (!orders.some((gate) => gate.transfer)) return !holders.some(hasTransfer);
  return !holders.length || holders.includes(identity) || (isTotal && orders.every(({ key }) => holders.includes(key)));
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
// 一个渠道里试配出来的各项，只留有理由的：{ ch, list: 配上的各对，owner 是各自那张票, wanted: 直接用得着放开的几组 }。
function reasonedItems(now, ch, solved, free) {
  const orderAt = (id) => now.orders.find((item) => item.id === id);
  const flowAt = (id) => now.flows.find((row) => row.id === id);
  const freedOf = (prior) => (prior?.group && free.has(prior.group) ? prior.group : null);
  return itemsOf(solved).flatMap(({ list: pairs, block, every }) => {
    const list = pairs.map((pair) => ({ ...pair, owner: block ? block.tickets.find((item) => item.id === pair.ticket && item.identity === pair.identity) || block.total : solved.tickets.find((item) => item.id === pair.ticket) }));
    const wanted = [];
    let hasReason = false;
    for (const { order: id, side, rows } of list) {
      const [own, theirs] = [orderAt(id).prior[side], rows.map((row) => flowAt(row).prior)];
      const mine = freedOf(own);
      wanted.push(mine, ...theirs.map(freedOf));
      if (mine && theirs.every((prior) => freedOf(prior) === mine)) continue; // 原来就是同一组，不算理由
      // 有新来的、变过的，或不在同一个批次的；原来那一组里有别的行变过的也算。
      if (!own?.same || theirs.some((prior) => !prior?.same || prior.relinked || prior.batch !== own.batch) || [own, ...theirs].some(({ group }) => group && isMoved(group))) hasReason = true;
    }
    if (!hasReason) return [];
    const homes = list.map(({ order: id, side }) => freedOf(orderAt(id).prior[side]));
    const taken = list.flatMap(({ rows }) => rows);
    for (const id of every) if (!taken.includes(id)) { const group = freedOf(flowAt(id).prior); if (!homes.includes(group)) wanted.push(group); }
    for (const { order: id, owner, identity } of list) for (const side of SIDES) {
      if (list.some((pair) => pair.order === id && pair.side === side)) continue;
      const group = freedOf(orderAt(id).prior[side]);
      if (group && !isWelcome({ ...owner, identity }, holdersOf(group, orderAt(id)), Boolean(block) && owner === block.total)) wanted.push(group);
    }
    return [{ ch, list, wanted: wanted.filter(Boolean) }];
  });
}
// 这几项用得着放开哪几组。先是直接用得着的；再按只放开它们来看，又会配不成的，占着的那几组也加上：一遍里都按开始时定下的看，看完一起加，加了再看，直到不用再加。
function neededGroups(now, items, free, paid) {
  const needed = new Set(items.flatMap(({ wanted }) => wanted));
  for (;;) {
    const { marks, grounds, usedBy, uses } = findRepeats(now, paid, needed);
    const more = new Set();
    const restOf = (users) => users.map(({ group }) => group).filter((group) => free.has(group) && !needed.has(group)); // 还没有定下、能放开的
    for (const { ch, list } of items) for (const { order: id, side, rows, owner } of list) {
      // 配上的流水判成又来一行、或这张票的网关单被去掉的：先只加用掉这张票的网关单的；一组都没有而仍判重复的，加据以这样判的。
      const keys = owner.orders.map(({ key }) => key);
      for (const row of now.flows.filter((item) => rows.includes(item.id))) {
        const users = restOf(keys.flatMap((key) => usersOfGate(paid, uses, key, row)));
        if (marks.has(row) || usedBy.get(row)?.some((key) => keys.includes(key))) for (const group of users.length || !marks.has(row) ? users : restOf(grounds.get(row))) more.add(group);
      }
      // 这张调拨单的另一边只能配给别的平盘单、或分不出是哪张的：占着另一边的，里面就有这张平盘单的除外。
      const at = { ch, key: owner.identity, side };
      const bound = owner.transfer ? boundTo(now, paid, needed, at) : null;
      if (bound !== null && bound !== id) for (const group of restOf(usersAcross(paid, needed, at))) if (!group.orders.some(({ row }) => row.id === id)) more.add(group);
    }
    if (!more.size) return needed;
    for (const group of more) needed.add(group);
  }
}
// 连成的一群一群，各只留里面能放开的组：从平盘单、流水两头都写着的原主对账ID 出发，写着它的各行，由网关单、单号连着的流水，它们所在的能放开的组的全部成员。
// 由单号连着：已合并的、没有网关单的几行，单号等相同，不看金额；同一个换汇渠道里算同一笔的几行，其中有一笔没有网关单的。
function clustersOf(now, freeable) {
  const valueOf = ({ ch, main }) => JSON.stringify([ch, main]);
  const canMove = (group) => !isKept(group) || freeable.has(group); // 不在一直占着不动的组里
  const said = new Set(now.flows.filter((row) => row.isMatching && row.main !== '' && isAuto(row) && canMove(row.prior?.group)).map(valueOf));
  const starts = new Set(now.orders.filter((item) => item.main !== '' && item.bad === '' && said.has(valueOf(item)) && !isShared(now, item.ch, item.main)).map(valueOf));
  const startOf = (row) => (starts.has(valueOf(row)) ? [`值 ${valueOf(row)}`] : []);
  const alike = new Map([...Map.groupBy(billsOf(now.flows.filter(({ isMatching }) => isMatching)), ({ ch, key }) => `同一笔 ${ch} ${key}`)].filter(([, bills]) => bills.some(({ isLinked }) => !isLinked)).flatMap(([key, bills]) => bills.flatMap(({ list }) => list.map((row) => [row, key]))));
  const items = [
    ...now.orders.map((item) => ({ keys: [`平盘单 ${item.id}`, ...startOf(item)] })),
    ...now.flows.filter(({ isMatching }) => isMatching).map((row) => ({ keys: [`流水 ${row.id}`, ...startOf(row), ...row.gates.map(({ key }) => `网关单 ${key}`), ...(row.recon !== '' && (row.merged || !row.gates.length) ? [`合并 ${billOf(row)}`] : []), ...(alike.has(row) ? [alike.get(row)] : [])] })),
    ...[...freeable].map((group) => ({ group, keys: [...group.orders.map(({ row }) => `平盘单 ${row.id}`), ...group.flows.map(({ row }) => `流水 ${row.id}`)] }))];
  return connected(items, ({ keys }) => keys).filter(({ keys }) => [...keys].some((key) => key.startsWith('值 '))).map(({ items: list }) => new Set(list.flatMap(({ group }) => group || []))).filter(({ size }) => size);
}
// 一群一群地试，互不相看：先都放开，没有用着的收回来，再试，直到不用再收。
function releasedGroups(now, channels, freeable, context) {
  return new Set(clustersOf(now, freeable).flatMap((cluster) => {
    let free = cluster;
    for (let times = 0; free.size && times < MOST_TRIES; times += 1) {
      const trial = { ...context, free, repeats: findRepeats(now, context.paid, free), isTrial: true };
      const needed = neededGroups(now, channels.flatMap((ch) => reasonedItems(now, ch, solve(now, ch, trial), free)), free, context.paid);
      if (needed.size === free.size) return [...free];
      free = needed;
    }
    return [];
  }));
}

// BizId 可能重复，平盘单连同渠道、单号、金额、日期、原主对账ID 一起写。
const nameOf = ({ ch, biz, no, sell, buy, day, main }) => [ch, biz, no, sell.amt, buy.amt, numberOf(day), main].join('/');
// 这一次应有的结果。batches 是以前的批次，新的在前。
function expectedNext(input, batches) {
  const olds = batches.map(readBatch);
  const now = readRound(input);
  findConclusions(now, olds);
  const all = findGroups(now, olds);
  const groups = all.filter(isInUse);
  renewIdentities(groups);
  const freeable = new Set(groups.filter((group) => group.state === 'carry' && !group.manual && !isAgreed(group, now)));
  const context = { profile: input.profile, paid: findPaid(now, olds, all), vetoes: olds[0]?.vetoes || [] };
  const channels = input.channels.map(({ channel }) => channel);
  const free = releasedGroups(now, channels, freeable, context);
  const repeats = findRepeats(now, context.paid, free); // 按真正放开的再算一次

  let pairs = []; const gaps = []; const used = [];
  const gapsOf = createGaps(input.profile);
  const held = groups.filter((group) => isHeld(group, free));
  for (const group of held.filter(({ state }) => state === 'carry')) {
    for (const list of Map.groupBy(group.pairs, ({ oseq }) => oseq).values()) {
      const { row: target } = group.orders.find(({ old }) => old.seq === list[0].oseq);
      const rows = list.map((pair) => group.flows.find(({ old }) => old.seq === pair.flow).row);
      const day = numberOf(target.day);
      const { gap } = combineGaps(rows.map((row) => gapsOf.freeGap(group.side, { bill: numberOf(row.bill), value: numberOf(row.bill) }, { settle: day, bill: day, trade: day, create: day, sellValue: day, buyValue: day })));
      const source = group.manual ? 'prior-manual' : target.main === group.id && rows.every(({ main }) => main === group.id) ? 'origin' : 'prior';
      list.forEach((pair, at) => pairs.push({ target, side: group.side, flow: rows[at].biz, hit: group.manual ? 'manual' : pair.hit, source, four: pair.four, gap, many: pair.many, identity: pair.identity }));
    }
  }
  for (const ch of channels) {
    const solved = solve(now, ch, { ...context, free, repeats, isTrial: false });
    const { pairs: found, blocked } = solved;
    for (const { order: id, side, rows, exact, gap, step, stage, many, identity } of found) for (const biz of rows) pairs.push({ target: now.orders.find((item) => item.id === id), side, flow: biz, hit: exact ? 'exact' : 'fuzzy', source: step, four: stage === 'four' ? 1 : 0, gap, many: many ? 1 : 0, identity });
    for (const { rows, reason } of blocked) for (const { id } of rows) gaps.push([id, reason]);
    used.push(...reasonedItems(now, ch, { ...solved, pairs: found.filter(({ step }) => step === 'origin') }, free));
  }
  const closed = held.filter(({ state }) => state === 'closed');
  const heldRows = closed.flatMap((group) => group.flows.map(({ row }) => row).filter(Boolean));
  for (const row of now.flows.filter(({ isMatching }) => isMatching)) {
    const reason = reasonOf(row, repeats.marks);
    if (heldRows.includes(row)) gaps.push([row.biz, row.bad || 'prior-batch']); else if (!IN_PLAY.includes(reason) && !pairs.some((pair) => pair.flow === row.biz)) gaps.push([row.biz, reason]);
  }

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
      ...(item.main !== '' && pairs.some((pair) => pair.target === item && pair.source === 'origin') ? [{ level: 2, batch: 0, at, value: item.main }] : []), ...(item.no !== '' ? [{ level: 4, batch: 0, at, value: item.no }] : [])]);
    return claims.sort((a, b) => a.level - b.level || a.batch - b.batch || a.at - b.at)[0]?.value || '';
  };
  // 业务订单号也为空，没有值可写的，不算命中。
  pairs = pairs.map((pair) => ({ ...pair, id: idOf(pair.target), team: find(pair.target) }));
  for (const biz of new Set(pairs.filter(({ id }) => id === '').map((pair) => pair.flow))) gaps.push([biz, NO_ID]);
  pairs = pairs.filter(({ id }) => id !== '');

  const isOpen = (item, side) => !pairs.some((pair) => pair.target === item && pair.side === side);
  const isClosed = ({ isUnsure, group } = {}) => isUnsure || closed.includes(group); // 平盘单这一边关掉的，写它自己的原因，没有的写以前的批次已配
  const stillNeeded = neededGroups(now, used, free, context.paid); // 几群一起放开以后，真正配出来的也还用得着
  const wasted = [...free].filter((group) => !stillNeeded.has(group));
  // 以前配过、这次在表里却不参与匹配的各行，比出来变了没有：{ type: order | flow, side, why, changed }。
  const idle = all.flatMap((group) => ['orders', 'flows'].flatMap((key) => group[key].filter((member) => member.idle).map((member) => ({ type: key.slice(0, -1), side: group.side, why: member.idle.why, changed: member.idle.changed }))));
  return { released: [...free], groups, freeable: [...freeable], wasted, marks: repeats.marks, idle, vetoes: context.vetoes.map((item) => `${item.order} ${item.flow}`),
    pairs: pairs.map(({ target, team, ...pair }) => ({ order: target.biz, name: nameOf(target), ...pair })), flowGaps: gaps,
    teams: [...Map.groupBy(pairs, ({ team }) => team).values()].map((list) => [...new Set(list.map(({ target }) => nameOf(target)))].sort()), // 这次算一组的平盘单，以后的批次照它分组
    openOrders: now.orders.flatMap((item) => item.sides.filter((side) => isOpen(item, side)).map((side) => `${nameOf(item)} ${side}`)),
    closedOrders: now.orders.flatMap((item) => item.sides.filter((side) => isClosed(item.prior[side])).map((side) => `${nameOf(item)} ${side} ${item.bad || 'prior-batch'}`)) };
}

// 把一次的数据改成“专挤手续费”的：一部分流水改成只有发生额、或只有含手续费的金额与网关单相等，再添上金额正好等于它发生额的另一张网关单。同一行流水在各个批次里改法相同（按 BizId 定），不多抽随机数。
function squeezeFees(world, seed) {
  const hash = (text) => { let value = seed + 7; for (const char of String(text)) value = (Math.imul(value, 31) + char.charCodeAt(0)) >>> 0; return value ^ (value >>> 13); };
  const cents = (value) => Math.round(value * 100) / 100;
  for (const item of world.flows) {
    if (item.fee === 'bad') continue;
    const [value, total] = [hash(item.biz), cents(item.amount + (item.fee || 0))];
    const [fee, at] = [[1, 5, -1][value % 3], (value >>> 3) % 100];
    if (at < 30) Object.assign(item, { amount: total, fee });
    else if (at < 50 && total - fee > 0) Object.assign(item, { amount: cents(total - fee), fee });
    if (!item.link.length || item.link.length > 2 || (value >>> 9) % 100 >= 40) continue;
    const mine = [item.amount, cents(item.amount + (item.fee || 0)), 7][(value >>> 16) % 3];
    const no = `E-${item.side}-${item.cur}-${mine}`;
    const [own, other] = [[item.cur, mine], [item.side === 'sell' ? 'HKD' : 'USD', 10 + hash(no) % 3]];
    item.link = [...item.link, gateway(no, ...(item.side === 'sell' ? [own, other] : [other, own]), ['transfer', item.side === 'sell' ? 'outbound' : 'inbound'][(hash(no) >>> 4) % 2])];
  }
  return world;
}

const PAIR_KEYS = ['name', 'side', 'flow', 'hit', 'source', 'four', 'gap', 'many', 'identity', 'id'];
const NAME = "c.name || '/' || o.biz_id || '/' || o.order_no || '/' || o.sell_amt || '/' || o.buy_amt || '/' || o.settle || '/' || o.main_id"; // 与 nameOf 同一个写法
function differences(name, wanted, found) {
  const [less, more] = [wanted.filter((item) => !found.includes(item)), found.filter((item) => !wanted.includes(item))];
  return less.length || more.length || wanted.length !== found.length ? `${name}不同\n  少 ${less.sort().join('\n     ')}\n  多 ${more.sort().join('\n     ')}` : '';
}
// 与期望逐条比，不同的写成文字；相同为空文本。
function compareNext(expected, { query }) {
  const lineOf = (row) => JSON.stringify(PAIR_KEYS.map((key) => row[key]));
  const pairs = query(`SELECT ${NAME} AS name, p.side, f.biz_id AS flow, p.hit, p.source, p.four, p.gap, p.many, p.identity, o.final_id AS id FROM pairs p JOIN orders o ON o.seq = p.oseq JOIN channels c ON c.id = o.ch JOIN flows f ON f.id = p.flow WHERE p.active = 1`);
  const sides = query(`SELECT ${NAME} AS name, g.side, g.reason FROM order_gaps g JOIN orders o ON o.seq = g.oseq JOIN channels c ON c.id = o.ch WHERE g.active = 1 AND g.reason <> 'manual-diff'`);
  const flows = new Map(query('SELECT f.biz_id AS biz, g.reason FROM flow_gaps g JOIN flows f ON f.id = g.flow WHERE g.active = 1').map(({ biz, reason }) => [biz, reason]));
  const teams = Map.groupBy(query(`SELECT ${NAME} AS name, o.ch, o.grp FROM orders o JOIN channels c ON c.id = o.ch WHERE o.seq IN (SELECT oseq FROM pairs WHERE active = 1)`), ({ ch, grp }) => `${ch} ${grp}`);
  return differences('配对', expected.pairs.map(lineOf), pairs.map(lineOf))
    || differences('算一组的平盘单', expected.teams.map(String), [...teams.values()].map((list) => String([...new Set(list.map(({ name }) => name))].sort())))
    || differences('流水不配的原因', expected.flowGaps.map(([biz, reason]) => `${biz} ${reason}`), expected.flowGaps.map(([biz]) => `${biz} ${flows.get(biz)}`))
    || differences('平盘单不平的一边', expected.openOrders, sides.map((gap) => `${gap.name} ${gap.side}`))
    || differences('平盘单关掉的一边', expected.closedOrders, sides.map((gap) => `${gap.name} ${gap.side} ${gap.reason}`).filter((text) => expected.closedOrders.includes(text) || text.endsWith(' prior-batch')))
    || differences('带过来的取消记录', expected.vetoes, query('SELECT order_biz AS "order", flow_biz AS flow FROM vetoes WHERE active = 1').map((item) => `${item.order} ${item.flow}`))
    || (expected.wasted.length ? `白白放开的组：${expected.wasted.map(({ id, side }) => `${id} ${side}`)}` : '');
}

module.exports = { createChain, squeezeFees, chainInput, expectedNext, compareNext };
