'use strict';

// 平盘对账数据匹配·配对（纯函数，🔴 资金口径，spec §4.6、techdoc §5.4）：一批互相有关联的平盘单与票（bundles.js），定下平盘单的每一边配哪几行流水。
//   Order  = { id, no, sell: { cur, raw, amt }, buy: { … }, days: { settle, bill, trade, create, sellValue, buyValue }, need, holders, mainId, pointed, refs }，amt 为 null 是金额不能用；holders 每一边由哪几张网关单占着
//   Ticket = 归笔出来的票（该换着归的已经由 pools.js 换好），另有 id、bound（null，或以前的批次里它的另一边配给了哪张平盘单，-1 为那张这次不在）
//   Block  = 共用流水的几张单，另有 id；Row 另有 mainId、rule: null | { refs, single, lateDays, earlyDays }
//   shadows = [{ side, sell, buy }] 第②步待确认的流水，只用来判断只比一边的能不能配；vetoes = [{ order, row }] 人工取消过的
// matchGroup(…) → { pairs, ambiguous, trace }，pairs 是平盘单的一边一项（identity：经哪张网关单配上的）；trace 只在 withTrace 时记，给对照实现逐次核对。originOnly：只做第一步（prior-origin.js 试配用）。
// 次序：原主对账ID 相同（origin）→ 字段规则（rule）→ 日期（date）；后两步先配四个值都相同的（four）再配只比一边的（one），各分几轮由近及远。
// 几行里只认一行、其中有以前配过的（ranked）：那一行在这一步里还有得配的，这张票只看它配得上的平盘单，又来的一行顶不掉它；都没有了才看其余的行。
const { SIDES, otherSide, SOURCE } = require('./definitions');
const { createGaps, combineGaps, better, roundsOf, usedDates } = require('./dates');
const { MAX_DAYS, solve } = require('./solver');
const { sumAmounts } = require('../fund-nature/values');
const { hasTransfer } = require('./identities');

const { ORIGIN, RULE, DATE } = SOURCE;
const TRANSFER = 'transfer';
// 占用者的算法：调拨单只认空的和里面有它自己的；其他网关单（分不出是哪张的、按合计找的也算）只是不能与调拨单同占一张；没有网关单的不看；按合计找、里面有调拨单的只认空的、它自己和这几张单都在里面的，配上后由这几张单共同占着。
const [OWNER_TRANSFER, OWNER_GATEWAY, OWNER_NONE, OWNER_TOTAL] = ['T', 'G', '', 'S'];
const ownerOf = (ticket, isTotal) => (isTotal ? (hasTransfer(ticket.identity) ? OWNER_TOTAL : OWNER_GATEWAY) : ticket.transfer ? OWNER_TRANSFER : ticket.orders.length ? OWNER_GATEWAY : OWNER_NONE);
const canShare = (owner, { identity, orders }, holders) => owner === OWNER_NONE || !holders.length || (owner === OWNER_GATEWAY ? !holders.some(hasTransfer)
  : holders.includes(identity) || (owner === OWNER_TOTAL && orders.every(({ key }) => holders.includes(key))));
// 平盘单的一边由 holders 这几张网关单占着时，这张票配不配得给它。isTotal：按合计找的那张。
const isWelcome = (ticket, holders, isTotal) => canShare(ownerOf(ticket, isTotal), ticket, holders);
const MIXED = null; // 一笔里填了几个不同的原主对账ID
// 一笔的原主对账ID：各行里填了的只有一个值就是它，空着的行不算不同；都没有填的为空。
function mainIdOf(rows) {
  const filled = new Set(rows.map(({ mainId }) => mainId).filter((mainId) => mainId !== ''));
  return filled.size > 1 ? MIXED : [...filled][0] ?? '';
}
// 分不出是哪张时，每张票最多记几张平盘单（写说明用）。
const MAX_CHOICES = 5;

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const byId = (left, right) => left.id - right.id;
// 各行的 BizId 从小到大逐个比，短的在前。
function compareBizIds({ bizIds: left }, { bizIds: right }) {
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) { const order = compareText(left[index], right[index]); if (order) return order; }
  return left.length - right.length;
}
const moneyKeyOf = ({ cur, amt }) => `${cur} ${amt ?? ''}`;
const valueOf = (money) => (money && money.amt !== null ? `${money.cur} ${money.amt}` : null);
const fourOf = ({ sell, buy }) => { const [left, right] = [valueOf(sell), valueOf(buy)]; return left === null || right === null ? null : `${left}|${right}`; };
const addTo = (map, key, item) => { const list = map.get(key); if (list) list.push(item); else map.set(key, [item]); };

const compiled = new WeakMap();
function compile(profile) {
  if (!compiled.has(profile)) {
    const used = Object.fromEntries(SIDES.map((side) => [side, usedDates(profile, side)]));
    compiled.set(profile, { gaps: createGaps(profile), rounds: roundsOf(profile.direction, profile.nearDays), direction: profile.direction,
      flowDates: Object.fromEntries(SIDES.map((side) => [side, used[side].flow])), orderDates: [...new Set(SIDES.flatMap((side) => used[side].order))] });
  }
  return compiled.get(profile);
}

function matchGroup({ profile, orders: orderList, tickets: ticketList, blocks: blockList = [], shadows = [], vetoes = [], withTrace = false, originOnly = false }) {
  const { gaps, rounds, direction, flowDates, orderDates } = compile(profile);
  const vetoed = new Set(vetoes.map(({ order, row }) => `${order} ${row}`));
  const vetoedOrders = new Set(vetoes.map(({ order }) => order));
  const vetoedRows = new Set(vetoes.map(({ row }) => row));

  // —— 平盘单、票的状态 ——
  // kept：配给它的调拨单这一边也有流水、只是超出日期范围，留着不配只比一边的。
  const orders = orderList.map((order) => ({ id: order.id, order, four: fourOf(order), values: { sell: valueOf(order.sell), buy: valueOf(order.buy) }, used: { sell: false, buy: false }, kept: { sell: false, buy: false }, holders: { ...order.holders }, refs: new Set(order.refs),
    dates: orderDates.map((key) => order.days[key]).join() })).sort(byId);
  const orderOf = new Map(orders.map((order) => [order.id, order]));
  const ordersByFour = new Map();
  const ordersBySide = { sell: new Map(), buy: new Map() };
  for (const order of orders) {
    if (order.four !== null) addTo(ordersByFour, order.four, order);
    for (const side of SIDES) if (order.values[side] !== null) addTo(ordersBySide[side], order.values[side], order);
  }
  // 占着某张平盘单的网关单，配上一个加一个。
  const held = new Set(orderList.flatMap(({ holders }) => SIDES.flatMap((side) => holders[side])));

  // isVaried：几行里只认一行、手续费又不同，各行的 amt 是它自己的含费合计。
  function unitState(unit, isVaried = false) {
    const pieces = unit.alts.map(({ rows }) => ({ rows, bizIds: rows.map((row) => row.bizId).sort(compareText), amt: isVaried ? sumAmounts(rows.map((row) => row.fee)) : '', paid: rows.filter((row) => row.paid).length,
      origin: mainIdOf(rows), isSingle: rows.every((row) => row.rule && row.rule.single) })).sort(compareBizIds);
    return { side: unit.side, pieces, isVaried, isRanked: pieces.some(({ paid }) => paid !== pieces[0].paid), isPointed: pieces.some(({ rows }) => rows.some((row) => row.rule)), hasOrigin: pieces.some(({ origin }) => origin !== ''),
      isVetoed: pieces.some(({ rows }) => rows.some((row) => vetoedRows.has(row.id))) };
  }
  // 一张票。units 里共用的那一笔也放进来；all 另含按合计找的票里没到齐那一边已有的几笔，只看指着谁；keys 是开始时定下的四个值（或一边），at 是它的文本，手续费不同的几行各有一项；stage 是在哪一段配。
  function ticketState(ticket, units, block = null) {
    const list = [...SIDES.map((side) => units[side]).filter(Boolean), ...(ticket.rest || []).map((unit) => unitState(unit))];
    const state = { id: ticket.id, ticket, units, all: list, block, identity: ticket.identity, orders: ticket.orders, owner: ownerOf(ticket, false), keys: [], stage: 'four', pass: '', bound: ticket.bound ?? null, isDone: false,
      isPointed: list.some((unit) => unit.isPointed), isVetoed: list.some((unit) => unit.isVetoed), ranked: SIDES.filter((side) => units[side] && units[side].isRanked) };
    if (state.bound !== null) {
      const target = orderOf.get(state.bound);
      const counts = SIDES.filter((side) => units[side]);
      const isSame = target && counts.every((side) => ticket.keys.some((key) => key.counts.includes(side) && valueOf(key[side]) === target.values[side]));
      return Object.assign(state, { keys: isSame ? [{ sell: target.order.sell, buy: target.order.buy, counts, at: target.four }] : [], pass: TRANSFER });
    }
    if (!ticket.keys.length) return Object.assign(state, { pass: list[0].side });
    if (ticket.keys.every(({ sell, buy }) => sell && buy)) {
      // 有平盘单的几项都用；两边都按流水的有平盘单时只用它们，没有才看只有一边相等的，两边一起比。
      const keys = ticket.keys.map((key) => ({ ...key, at: fourOf(key) })).filter(({ at }) => ordersByFour.has(at));
      const both = keys.filter(({ counts }) => counts.length > 1);
      return Object.assign(state, { keys: both.length ? both : keys, pass: ticket.transfer ? TRANSFER : ticket.keys[0].counts[0] });
    }
    const [pass] = ticket.keys[0].counts;
    return Object.assign(state, { keys: ticket.keys.map((key) => ({ ...key, at: valueOf(key[pass]) })), stage: 'one', pass });
  }
  const isVaried = ({ keys }, side) => new Set(keys.filter(({ counts }) => counts.includes(side)).map((key) => key[side].amt)).size > 1;
  const stateOfUnits = (ticket) => Object.fromEntries(SIDES.map((side) => [side, ticket.units[side] ? unitState(ticket.units[side], isVaried(ticket, side)) : null]));
  const tickets = ticketList.map((ticket) => ticketState(ticket, stateOfUnits(ticket))).sort(byId);
  const blocks = blockList.map((block) => {
    const state = { id: block.id, isDone: false, isDead: block.tickets.some(({ bound }) => bound === -1), tickets: [], total: null, isPointed: false, origins: [], orders: [] };
    const shared = block.shared.map(({ side, unit, members }) => ({ side, members, unit: unitState(unit) }));
    state.tickets = block.tickets.map((ticket, index) => {
      const units = stateOfUnits(ticket);
      for (const item of shared) if (item.members.includes(index)) units[item.side] = item.unit;
      return ticketState(ticket, units, state);
    }).sort(byId);
    state.isPointed = state.tickets.some((ticket) => ticket.isPointed);
    state.origins = [...new Set(state.tickets.flatMap(({ units }) => SIDES.flatMap((side) => (units[side] ? units[side].pieces.map(({ origin }) => origin) : []))))].filter((origin) => origin !== '' && origin !== MIXED).sort(compareText);
    // 能拆开配：每张单的四个值都有平盘单、张数也够（以前的批次定了是哪张的，只看那一张）。
    const wanted = new Map();
    for (const { keys: [key], bound } of state.tickets) if (key && bound === null) wanted.set(key.at, (wanted.get(key.at) || 0) + 1);
    state.canSplit = state.tickets.every(({ keys }) => keys.length > 0) && [...wanted].every(([four, count]) => ordersByFour.get(four).length >= count);
    if (block.total && !block.isCrowded) state.total = Object.assign(ticketState({ ...block.total, id: block.id, bound: null }, stateOfUnits(block.total), state), { owner: ownerOf(block.total, true) });
    state.bounds = [...new Set(state.tickets.map(({ bound }) => bound).filter((bound) => bound !== null))];
    return state;
  }).sort(byId);

  // —— 一张票能不能配给一张平盘单 ——
  const isVetoed = (order, piece) => vetoedOrders.has(order.id) && piece.rows.some((row) => vetoed.has(`${order.id} ${row.id}`));
  const pointsTo = (rule, order) => Boolean(rule) && rule.refs.some((ref) => order.refs.has(ref));
  // 这张票的几项里与这张平盘单对得上的那一项，没有的为 undefined。绑定了一张的只有一项，是不是那张由 canTake 看。
  const keyFor = (ticket, order) => ticket.keys.find(({ at }) => ticket.bound !== null || at === (ticket.stage === 'four' ? order.four : order.values[ticket.pass]));
  // 手续费不同的几行里，含费金额就是要找的这一项的。
  const piecesOf = (unit, key) => (unit.isVaried && key.counts.includes(unit.side) ? unit.pieces.filter(({ amt }) => amt === key[unit.side].amt) : unit.pieces);
  // 这一笔里能用的（不看有没有被取消过）。
  function usable(step, unit, order, key) {
    const pieces = piecesOf(unit, key);
    if (step === ORIGIN && unit.hasOrigin) return pieces.filter((piece) => piece.origin === order.order.mainId);
    if (step === RULE && unit.isPointed) return pieces.filter((piece) => piece.rows.every((row) => pointsTo(row.rule, order)));
    return pieces;
  }
  // 与别的票不能互换：有取消过的、绑定了一张平盘单的、同一张网关单（按合计找的，那几张单里的哪一张都算）已经占着某张平盘单的。
  const isUnique = (ticket) => ticket.isVetoed || ticket.bound !== null || held.has(ticket.identity) || (ticket.owner === OWNER_TOTAL && ticket.orders.some(({ key }) => held.has(key)));
  // 不看日期：这几边都空着、占用的允许、有能用的流水。四个值（或一边）相同由调用方保证。
  function canTake(step, ticket, key, order) {
    const { need, pointed, mainId } = order.order;
    if (step === ORIGIN && mainId === '') return false;
    for (const side of key.counts) if (!need[side] || order.used[side] || (step === DATE && pointed[side])) return false;
    if (ticket.bound !== null && ticket.bound !== order.id) return false;
    if (SIDES.some((side) => !canShare(ticket.owner, ticket, order.holders[side]))) return false;
    let isKnown = step !== ORIGIN;
    for (const unit of ticket.all) {
      const pieces = usable(step, unit, order, key);
      if (!pieces.length || (key.counts.includes(unit.side) && pieces.every((piece) => isVetoed(order, piece)))) return false;
      if (unit.hasOrigin) isKnown = true;
    }
    return isKnown;
  }
  function pieceGap(step, unit, piece, order) {
    const { side } = unit;
    const { days } = order.order;
    if (step === RULE && unit.isPointed) {
      const found = combineGaps(piece.rows.map((row) => gaps.ruleGap(side, row, days, row.rule)));
      return found && piece.isSingle ? { ...found, exact: true } : found;
    }
    return combineGaps(piece.rows.map((row) => gaps.rowGap(side, row, days) ?? (step === ORIGIN ? gaps.freeGap(side, row, days) : null)));
  }
  // 这一边用哪一行、相差几天；没有在范围内的为 null。以前配过的在前：又来的一行顶不掉它，只看规则指到一个订单号的（single）那一遍也一样；补的那一遍（rest）当作只有这样的行。
  function bestOf(step, unit, order, key, { single = false, rest = false } = {}) {
    let best = null;
    const isFirst = (piece, found) => (best.piece.paid - piece.paid || (single ? best.piece.isSingle - piece.isSingle : 0) || better(found, best, direction) || compareBizIds(piece, best.piece)) < 0;
    for (const piece of usable(step, unit, order, key)) {
      if ((rest && !piece.isSingle) || isVetoed(order, piece)) continue;
      const found = pieceGap(step, unit, piece, order);
      if (found && (!best || isFirst(piece, found))) best = { exact: found.exact, gap: found.gap, piece };
    }
    return best && single && !best.piece.isSingle ? null : best;
  }
  const costOf = (order, side, { exact, gap, piece }) => ({ exact: exact ? 1 : 0, count: 1, days: gap === null ? MAX_DAYS : Math.min(Math.abs(gap), MAX_DAYS),
    raw: piece.rows.some((row) => row.raw !== order.order[side].raw) ? 1 : 0 });
  const addCosts = (list) => list.reduce((sum, item) => ({ exact: sum.exact + item.exact, count: sum.count + item.count, days: sum.days + item.days, raw: sum.raw + item.raw }));

  // —— 配上 ——
  const pairs = [];
  const trace = [];
  const blockedBy = new Map(); // 票 id → 最后一次分不出是哪张时，与它有边的平盘单：orders 前几张，total 一共几张
  const context = new Map(); // pairs 的一项 → { order, ticket, key, piece }，最后写「同金额多候选」用
  function take(step, ticket, key, order, sides, block = null) {
    for (const { side, exact, gap, piece } of sides) {
      const pair = { order: order.id, ticket: ticket.id, side, rows: piece.rows.map((row) => row.id), exact, gap, step, stage: ticket.stage, many: false, block: block ? block.id : null,
        identity: ticket.identity };
      pairs.push(pair);
      context.set(pair, { order, ticket, key, piece, block });
      order.used[side] = true;
      order.holders[side] = ticket.identity === '' ? [] : [ticket.identity];
    }
    for (const side of key.counts) if (!order.used[side]) order.kept[side] = true;
    if (ticket.identity !== '') held.add(ticket.identity);
    ticket.isDone = true;
    blockedBy.delete(ticket.id);
  }
  const note = (entry, made) => { if (withTrace && made.length) trace.push({ single: false, exactOnly: false, rest: false, ...entry, pairs: made }); };

  // —— 只比一边的两条限制 ——
  const shadowed = new Set(shadows.map((shadow) => `${shadow.side} ${fourOf(shadow)}`));
  // 四个值相同、还没有配上的票，按平盘单的四个值找（绑定了一张的按那一张找）；不能拆开配的一组，按合计找的也算。一样的只留一个看，规则指到的按指到什么找。
  const homeOf = (ticket) => (ticket.isPointed ? RULE : DATE);
  function collectRivals() {
    const rivals = new Map();
    const add = (four, ticket, key, tag = `#${ticket.id}`) => {
      if (!rivals.has(four)) rivals.set(four, { alike: new Map(), byRef: new Map() });
      const { alike, byRef } = rivals.get(four);
      if (!ticket.isPointed || ticket.bound !== null) { alike.set(isUnique(ticket) ? tag : `${key.counts} ${ticket.owner}`, { ticket, key }); return; }
      const refs = new Set(ticket.all.flatMap((unit) => unit.pieces.flatMap(({ rows }) => rows.flatMap(({ rule }) => (rule ? rule.refs : [])))));
      for (const ref of refs) addTo(byRef, ref, { ticket, key });
    };
    for (const ticket of [...tickets, ...blocks.filter((block) => !block.isDone).flatMap((block) => block.tickets)]) {
      if (ticket.isDone || ticket.stage !== 'four') continue;
      for (const key of ticket.keys) add(ticket.bound === null ? key.at : `#${ticket.bound}`, ticket, key);
      if (!ticket.keys.length) for (const choice of ticket.ticket.choices) add(fourOf(choice), ticket, choice);
    }
    for (const { id, isDone, canSplit, total, bounds } of blocks) {
      if (!isDone && !canSplit && total && total.keys.length && bounds.length < 2) add(bounds.length ? `#${bounds[0]}` : total.keys[0].at, total, total.keys[0], `+${id}`);
    }
    return rivals;
  }
  function isReserved(rivals, order, side) {
    if (order.kept[side] || (order.four !== null && shadowed.has(`${side} ${order.four}`))) return true;
    // 按它自己那一步的条件看：没有被规则指到的，本来就不能配给已经被指到的平盘单，不用给它留着。
    const isRival = ({ ticket, key }) => key.counts.includes(side) && canTake(homeOf(ticket), ticket, key, order);
    return [order.four, `#${order.id}`].map((name) => rivals.get(name)).filter(Boolean)
      .some(({ alike, byRef }) => [...alike.values()].some(isRival) || [...order.refs].some((ref) => (byRef.get(ref) || []).some(isRival)));
  }

  // —— 归并成几类 ——
  const boundOrders = new Set([...tickets, ...blocks.flatMap((block) => block.tickets)].map(({ bound }) => bound).filter((bound) => bound !== null));
  const holderText = (holders) => holders.filter(hasTransfer).sort().join('\u0001') || (holders.length ? 'G' : '');
  // 同一类的平盘单，换哪一张都一样。
  function orderSign(step, stage, order) {
    if (vetoedOrders.has(order.id) || boundOrders.has(order.id)) return `#${order.id}`;
    const { sell, buy, need, pointed, mainId } = order.order;
    const flags = SIDES.map((side) => `${need[side] && !order.used[side] ? 1 : 0}${pointed[side] ? 1 : 0}`).join('');
    return [flags, order.dates, sell.raw, buy.raw, holderText(order.holders.sell), holderText(order.holders.buy), stage === 'one' ? `${sell.cur} ${sell.amt} ${buy.cur} ${buy.amt}` : order.four,
      step === ORIGIN ? mainId : '', step === RULE ? [...order.refs].sort().join('\u0001') : ''].join('\u0000');
  }
  function ticketSign(step, ticket) {
    if (isUnique(ticket)) return `#${ticket.id}`;
    const rowSign = (side) => (row) => [...flowDates[side].map((key) => row[key]), row.raw, step === ORIGIN ? row.mainId : '',
      step === RULE && row.rule ? `${row.rule.single ? 1 : 0} ${row.rule.lateDays} ${row.rule.earlyDays} ${[...row.rule.refs].sort().join('\u0001')}` : ''].join('\u0002');
    // 一笔里各行不分先后；只认一行的几行按 BizId 排好，一样好时取前面的。
    const pieceSign = (side) => ({ rows, amt, paid }) => [amt, paid, ...rows.map(rowSign(side)).sort()].join('\u0003');
    return [ticket.keys.map(({ counts, at }) => `${counts} ${at}`).join('\u0002'), ticket.ticket.otherCur, ticket.owner,
      ...SIDES.map((side) => (ticket.units[side] ? ticket.units[side].pieces.map(pieceSign(side)).join('\u0004') : ''))].join('\u0000');
  }
  function classify(list, signOf) {
    if (list.length === 1) return [{ first: list[0], members: list }];
    const classes = new Map();
    for (const item of list) addTo(classes, signOf(item), item);
    return [...classes.values()].map((members) => ({ first: members[0], members }));
  }

  // —— 一次求解 ——
  // 一对配上得到什么；不能配的为 null。key：用票的哪一项；sides：算上的各边用哪一行、相差几天。调拨单有一边在这一轮的范围内就行，另一边在日期范围内的一并算上。
  function edgeOf(entry, ticket, order) {
    const { step, round, pass, exactOnly } = entry;
    if (ticket.stage === 'one' && ticket.ticket.otherCur !== '' && order.order[otherSide(ticket.pass)].cur !== ticket.ticket.otherCur) return null;
    const key = keyFor(ticket, order);
    if (!key || !canTake(step, ticket, key, order)) return null;
    const isInRange = (found) => found !== null && (step === ORIGIN || rounds[round](found));
    const inRange = [];
    const later = [];
    for (const side of pass === TRANSFER ? key.counts : [pass]) {
      const found = bestOf(step, ticket.units[side], order, key, entry);
      if (isInRange(found) && (!exactOnly || found.exact)) inRange.push({ side, ...found }); else if (found) later.push({ side, ...found });
    }
    if (!inRange.length) return null;
    const sides = pass === TRANSFER ? [...inRange, ...later] : inRange;
    return { ...addCosts(sides.map((item) => costOf(order, item.side, item))), key, sides };
  }
  // 只认一行、里面有以前配过的（ranked），先只看哪几张平盘单：不管这一轮的范围，它配得上的里面，各边取定的那一行是以前配过的最多的几张。widest 给出按最宽的一轮配得上时的样子，配不上为 null。
  function leading(ticket, list, widest) {
    const found = list.flatMap((item) => { const edge = widest(item); return edge ? [{ item, paid: edge.sides.reduce((sum, { side, piece }) => sum + (ticket.ranked.includes(side) ? piece.paid : 0), 0) }] : []; });
    const most = found.reduce((high, { paid }) => Math.max(high, paid), 0);
    return found.filter(({ paid }) => paid === most).map(({ item }) => item);
  }
  // 要看哪几类平盘单：字段规则、原主对账ID 按值找，日期的全看。
  function candidateFinder(step, orderClasses) {
    if (step === DATE) { const all = orderClasses.map((_item, index) => index); return () => all; }
    const index = new Map();
    orderClasses.forEach(({ first }, position) => { for (const value of step === ORIGIN ? [first.order.mainId] : first.refs) addTo(index, value, position); });
    return (ticket) => {
      const values = new Set(SIDES.flatMap((side) => (ticket.units[side] ? ticket.units[side].pieces.flatMap(({ rows }) => rows.flatMap((row) => (step === ORIGIN ? [row.mainId] : row.rule ? row.rule.refs : []))) : [])));
      return [...new Set([...values].flatMap((value) => index.get(value) || []))].sort((left, right) => left - right);
    };
  }
  // 由边连成一群一群的。
  function componentsOf(edges, count) {
    const parent = Array.from({ length: count }, (_value, index) => index);
    const find = (item) => { let root = item; while (parent[root] !== root) root = parent[root]; for (let next = item; parent[next] !== root;) [parent[next], next] = [root, parent[next]]; return root; };
    for (const { l, node } of edges) parent[find(node)] = find(l);
    const groups = new Map();
    for (const edge of edges) addTo(groups, find(edge.l), edge);
    return [...groups.values()];
  }
  function solvePart(entry, list, others, limits) {
    const { step, stage } = entry;
    // 留着的逐张看：指到它的规则不同，结论就可能不同，不能按类看。
    const candidates = limits ? others.filter((order) => !isReserved(limits.rivals, order, entry.pass)) : others;
    if (!candidates.length) return [];
    const orderClasses = classify(candidates, (order) => orderSign(step, stage, order));
    const ticketClasses = classify(list, (ticket) => ticketSign(step, ticket));
    const candidatesOf = candidateFinder(step, orderClasses);
    const edges = [];
    const widest = { ...entry, round: rounds.length - 1, single: false, exactOnly: false };
    ticketClasses.forEach(({ first }, r) => {
      const found = candidatesOf(first);
      for (const l of first.ranked.length ? leading(first, found, (item) => edgeOf(widest, first, orderClasses[item].first)) : found) {
        const edge = edgeOf(entry, first, orderClasses[l].first);
        if (edge) edges.push({ l, r, node: orderClasses.length + r, ...edge });
      }
    });
    if (!edges.length) return [];
    const made = [];
    const leftAt = orderClasses.map(() => 0);
    const rightAt = ticketClasses.map(() => 0);
    for (const part of componentsOf(edges, orderClasses.length + ticketClasses.length)) {
      const [lefts, rights] = [[...new Set(part.map(({ l }) => l))], [...new Set(part.map(({ r }) => r))]];
      const local = part.map((edge) => ({ ...edge, l: lefts.indexOf(edge.l), r: rights.indexOf(edge.r) }));
      const sizes = () => ({ left: lefts.map((l) => orderClasses[l].members.length), right: rights.map((r) => ticketClasses[r].members.length) });
      if (limits && isAmbiguous(entry.pass, lefts.map((l) => orderClasses[l]), local, sizes())) {
        for (const r of rights) {
          const found = part.filter((edge) => edge.r === r).flatMap(({ l }) => orderClasses[l].members.slice(0, MAX_CHOICES).map(({ id }) => id)).sort((left, right) => left - right).slice(0, MAX_CHOICES);
          const total = part.filter((edge) => edge.r === r).reduce((sum, { l }) => sum + orderClasses[l].members.length, 0);
          const isMixed = new Set(part.filter((edge) => edge.r === r).map(({ l }) => moneyKeyOf(orderClasses[l].first.order[otherSide(entry.pass)]))).size > 1;
          for (const { id } of ticketClasses[r].members) blockedBy.set(id, { orders: found, total, isMixed });
        }
        continue;
      }
      for (const [index, count] of solve({ ...sizes(), edges: local })) {
        const { l, r } = part[index];
        for (let done = 0; done < count; done += 1) made.push([orderClasses[l].members[leftAt[l]++], ticketClasses[r].members[rightAt[r]++]]);
      }
    }
    return made;
  }
  // 候选平盘单的另一边各不相同、流水又不够每张都配上：分不出是哪张。
  function isAmbiguous(side, classes, edges, sizes) {
    if (new Set(classes.map(({ first }) => moneyKeyOf(first.order[otherSide(side)]))).size < 2) return false;
    const wanted = sizes.left.reduce((sum, count) => sum + count, 0);
    if (sizes.right.reduce((sum, count) => sum + count, 0) < wanted) return true;
    return solve({ ...sizes, edges: edges.map(({ l, r }) => ({ l, r, exact: 0, count: 1, days: 0, raw: 0 })) }).reduce((sum, [, count]) => sum + count, 0) < wanted;
  }

  // 一遍：各个桶（四个值相同的，或这一边相同的）分别求解。ranked 的票先看的那几张平盘单可能都被别的票配走了，所以有新配上的、又有这样的票的桶照样再求，直到没有新配上的。
  function runPass(entry, parts, limits = null) {
    const { step, pass } = entry;
    for (let list = parts; list.length;) {
      const made = [];
      const again = [];
      for (const part of list) {
        const open = part[pass].filter((ticket) => !ticket.isDone);
        part[pass] = open;
        const wanted = entry.single ? open.filter((ticket) => ticket.units[pass].pieces.some((piece) => piece.isSingle)) : open;
        if (!wanted.length) continue;
        const sides = pass === TRANSFER ? SIDES : [pass];
        const candidates = part.orders.filter((order) => sides.some((side) => order.order.need[side] && !order.used[side] && !(step === DATE && order.order.pointed[side])));
        if (!candidates.length) continue;
        const found = solvePart(entry, wanted, candidates, limits);
        for (const pair of found) made.push(pair);
        if (found.length && wanted.some(({ ranked }) => ranked.length)) again.push(part);
      }
      for (const [order, ticket] of made) { const { key, sides } = edgeOf(entry, ticket, order); take(step, ticket, key, order, sides); }
      note(entry, made.map(([order, ticket]) => [order.id, ticket.id]));
      list = again;
    }
  }

  // —— 共用流水的几张单：整组配上，或者整组不配 ——
  // 几张票各找一张平盘单（同一张只用一次），全都找到才算：精准的边最多、相差天数合计最小；找不齐的为 null。origin 不为 null 时只看原主对账ID 是它的平盘单。isLed：ranked 的票只看先看的那几张。
  function assignAll(step, round, list, bounds, origin, isLed) {
    const found = list.map((ticket) => {
      const [key] = ticket.keys;
      const candidates = ticket.bound !== null ? [orderOf.get(ticket.bound)] : (ordersByFour.get(key.at) || []).filter((order) => ticket !== ticket.block.total || bounds.every((bound) => bound === order.id));
      const edgeAt = (at) => (order) => {
        if ((origin !== null && order.order.mainId !== origin) || !canTake(step, ticket, key, order)) return null;
        const sides = key.counts.map((side) => ({ side, ...bestOf(step, ticket.units[side], order, key) }));
        return sides.some((item) => !item.piece || !(step === ORIGIN || rounds[at](item))) ? null : { order, sides, ...addCosts(sides.map((item) => costOf(order, item.side, item))) };
      };
      const edges = (isLed && ticket.ranked.length ? leading(ticket, candidates, edgeAt(rounds.length - 1)) : candidates).map(edgeAt(round)).filter(Boolean);
      // 一共几张票，每张票就只用看最好的几张平盘单：再往后的，前面总有一张没有别的票在用。
      return edges.sort((left, right) => right.exact - left.exact || left.days - right.days || left.raw - right.raw || byId(left.order, right.order)).slice(0, list.length);
    });
    if (found.some((edges) => !edges.length)) return null;
    const targets = [...new Set(found.flatMap((edges) => edges.map(({ order }) => order)))].sort(byId);
    const at = new Map(targets.map((order, index) => [order, index]));
    const edges = found.flatMap((items, r) => items.map((item) => ({ ...item, l: at.get(item.order), r, count: 1 })));
    const chosen = solve({ left: targets.map(() => 1), right: list.map(() => 1), edges, countFirst: true });
    return chosen.length === list.length ? chosen.map(([index]) => ({ ticket: list[edges[index].r], order: edges[index].order, sides: edges[index].sides })) : null;
  }
  // 里面有 ranked 的票：各张都只看先看的那几张、按最宽的一轮凑得齐的，就只这样配（这一轮还凑不齐的等下一轮）；凑不齐的才都看。
  function assign(step, round, list, bounds, origin) {
    const isLed = list.some(({ ranked }) => ranked.length) && assignAll(step, rounds.length - 1, list, bounds, origin, true) !== null;
    return assignAll(step, round, list, bounds, origin, isLed);
  }
  // 能拆开配的只拆开配；按原主对账ID 的，拆开配不齐再按合计找一张，而且整组只认同一个原值，逐个试。按规则的，每张单都要有流水被指到，拆开配、按合计找都一样。
  function planOf(step, round, { canSplit, tickets: members, total, bounds, origins }) {
    if (step === RULE && !members.every(({ isPointed }) => isPointed)) return null;
    for (const origin of step === ORIGIN ? origins : [null]) {
      const plan = (canSplit ? assign(step, round, members, bounds, origin) : null) || (total && total.keys.length && (!canSplit || step === ORIGIN) ? assign(step, round, [total], bounds, origin) : null);
      if (plan) return plan;
    }
    return null;
  }
  function runBlocks(step, round) {
    for (const block of blocks) {
      if (block.isDone || block.isDead || (step !== ORIGIN && block.isPointed !== (step === RULE))) continue;
      const plan = planOf(step, round, block);
      if (!plan) continue;
      for (const { ticket, order, sides } of plan) take(step, ticket, ticket.keys[0], order, sides, block);
      block.isDone = true;
      block.orders = plan.map(({ order }) => order.id);
      note({ step, stage: 'four', round, pass: 'block' }, plan.map(({ ticket, order }) => [order.id, ticket.id]));
    }
  }

  // 四个值（或一边）相同的平盘单与票放在一个桶里；一张票有几种金额的，把那几个桶并成一个。
  function partsOf(stage, members) {
    const parts = new Map(); // 桶名 → 桶
    const partAt = (ticket, at) => {
      const name = stage === 'four' ? at ?? `#${ticket.bound}` : `${ticket.pass} ${at}`;
      if (!parts.has(name)) {
        parts.set(name, { names: [name], [TRANSFER]: [], sell: [], buy: [],
          orders: (stage === 'one' ? ordersBySide[ticket.pass].get(at) : name.startsWith('#') ? [orderOf.get(ticket.bound)] : ordersByFour.get(name)) || [] });
      }
      return parts.get(name);
    };
    for (const ticket of members) {
      if (ticket.stage !== stage || !ticket.keys.length) continue;
      const [part, ...others] = new Set(ticket.keys.map(({ at }) => partAt(ticket, at)));
      for (const other of others) {
        for (const list of ['names', 'orders', TRANSFER, ...SIDES]) part[list] = part[list].concat(other[list]);
        for (const name of other.names) parts.set(name, part);
      }
      part[ticket.pass].push(ticket);
    }
    const list = [...new Set(parts.values())];
    for (const part of list) if (part.names.length > 1) for (const name of ['orders', TRANSFER, ...SIDES]) part[name].sort(byId);
    return list;
  }

  // —— 次序 ——
  function runStep(step) {
    const members = tickets.filter((ticket) => !ticket.isDone && (step === ORIGIN || ticket.isPointed === (step === RULE)));
    const hasBlocks = blocks.some((block) => !block.isDone && !block.isDead && (step === ORIGIN || block.isPointed === (step === RULE)));
    if (!members.length && !hasBlocks) return;
    const restore = step === DATE ? [] : members.filter((ticket) => ticket.ticket.choices.length && chooseFor(step, ticket));
    for (const stage of ['four', 'one']) {
      const parts = partsOf(stage, members);
      if (!parts.length && !(stage === 'four' && hasBlocks)) continue;
      const rivals = stage === 'one' && step !== ORIGIN ? collectRivals() : null;
      for (let round = 0; round < (step === ORIGIN ? 1 : rounds.length); round += 1) {
        const entry = { step, stage, round };
        if (stage === 'four') {
          if (hasBlocks) runBlocks(step, round);
          for (const pass of [TRANSFER, ...SIDES]) runPass({ ...entry, pass }, parts);
          continue;
        }
        for (const pass of SIDES) {
          if (step === ORIGIN) { runPass({ ...entry, pass }, parts); continue; }
          if (step === RULE) runPass({ ...entry, pass, single: true }, parts);
          runPass({ ...entry, pass, exactOnly: true }, parts, { rivals });
          runPass({ ...entry, pass }, parts, { rivals });
        }
      }
      // 以前配过的那一行到这时都没有配上（留着的、分不出是哪张的不给它），不再挡着又来的、规则只指到一个订单号的那一行。
      if (stage === 'one' && step === RULE) for (const pass of SIDES) runPass({ step, stage, round: rounds.length - 1, pass, single: true, rest: true }, parts);
    }
    for (const ticket of restore) if (!ticket.isDone) { ticket.keys = []; ticket.identity = ''; }
  }
  // 分不出是哪张网关单的：这一步指到的平盘单正好落在其中一项上，就用那一项。
  function chooseFor(step, ticket) {
    const { choices, orders: gateways } = ticket.ticket;
    const unit = ticket.units[ticket.pass];
    const other = otherSide(ticket.pass);
    const found = choices.filter((choice) => (ordersByFour.get(fourOf(choice)) || []).some((order) => (step === ORIGIN ? unit.hasOrigin && order.order.mainId !== '' : unit.isPointed) && usable(step, unit, order, choice).length));
    if (found.length !== 1) return false;
    const [gateway] = gateways.filter((item) => valueOf(item[other]) === valueOf(found[0][other])).sort((left, right) => compareText(left.no, right.no) || compareText(left.key, right.key));
    ticket.keys = [{ ...found[0], at: fourOf(found[0]) }];
    ticket.identity = gateway.key;
    return true;
  }

  if (orders.some(({ order }) => order.mainId !== '')) runStep(ORIGIN);
  if (originOnly) return { pairs, ambiguous: [], trace };
  runStep(RULE);
  runStep(DATE);
  markMany();
  pairs.sort((left, right) => left.order - right.order || compareText(left.side, right.side));
  return { pairs, ambiguous: [...blockedBy].map(([ticket, item]) => ({ ticket, ...item })).sort((left, right) => left.ticket - right.ticket), trace };

  // 同金额多候选（只作提示）：日期范围内还有别的同样金额的平盘单，或别的同样金额的流水。不管能不能配、有没有配掉。
  function markMany() {
    const isNear = (side, piece, order) => combineGaps(piece.rows.map((row) => gaps.rowGap(side, row, order.order.days))) !== null;
    const orderGroups = new Map();
    const ticketGroups = new Map();
    // 日期都一样的只看一个。
    const orderGroup = (name, list) => {
      if (!orderGroups.has(name)) { const groups = new Map(); for (const order of list) addTo(groups, `${order.dates} ${order.order.sell.cur} ${order.order.buy.cur}`, order); orderGroups.set(name, [...groups.values()]); }
      return orderGroups.get(name);
    };
    const dateSign = (side) => (piece) => piece.rows.map((row) => flowDates[side].map((key) => row[key]).join()).join(';');
    if (pairs.length) {
      for (const ticket of [...tickets, ...blocks.flatMap((block) => block.tickets)]) {
        for (const key of ticket.ticket.choices.length ? ticket.ticket.choices : ticket.keys) {
          for (const side of key.counts) {
            const name = ticket.bound !== null ? `# ${side} ${ticket.bound}` : `${ticket.stage} ${side} ${ticket.stage === 'four' ? fourOf(key) : valueOf(key[side])}`;
            if (!ticketGroups.has(name)) ticketGroups.set(name, new Map());
            const pieces = piecesOf(ticket.units[side], key);
            addTo(ticketGroups.get(name), `${ticket.ticket.otherCur} ${pieces.map(dateSign(side)).join('|')}`, { ticket, pieces });
          }
        }
      }
    }
    for (const pair of pairs) {
      const { order, ticket, key, piece, block } = context.get(pair);
      const { side, stage } = pair;
      const isFour = stage === 'four';
      const { otherCur } = ticket.ticket;
      const isOwnOrder = (item) => (block ? block.orders.includes(item.id) : item === order);
      const isOwnTicket = (item) => (block ? item.block === block : item === ticket);
      const name = isFour ? fourOf(key) : `${side} ${valueOf(key[side])}`;
      const alike = ticket.bound !== null ? [] : isFour ? ordersByFour.get(name) || [] : ordersBySide[side].get(valueOf(key[side])) || [];
      const rivals = [`${stage} ${side} ${isFour ? order.four : valueOf(order.order[side])}`, ...(isFour ? [`# ${side} ${order.id}`] : [])].flatMap((group) => [...(ticketGroups.get(group) || new Map()).values()]);
      pair.many = (alike.length > 0 && orderGroup(`${stage} ${name}`, alike).some((list) => (otherCur === '' || list[0].order[otherSide(side)].cur === otherCur) && isNear(side, piece, list[0]) && list.some((item) => !isOwnOrder(item))))
        || rivals.some((list) => {
          const [{ ticket: { ticket: first }, pieces }] = list;
          return (first.otherCur === '' || order.order[otherSide(side)].cur === first.otherCur) && pieces.some((item) => isNear(side, item, order)) && list.some((item) => !isOwnTicket(item.ticket));
        });
    }
  }
}

module.exports = { MAX_CHOICES, isWelcome, mainIdOf, matchGroup };
