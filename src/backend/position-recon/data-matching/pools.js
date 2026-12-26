'use strict';

// 平盘对账数据匹配·换着归（纯函数，🔴 资金口径，spec §4.4、I21，techdoc §5.1 第 7 条）：金额都相同的几笔流水对着几张网关单，归法不止一种时（bundles.js 的 pools），
// 配对以前看着平盘单定谁归谁；单比流水多的，也看着平盘单定空着哪几张。归出去的张数始终是最多能对上的那么多，多出来的流水与其中一笔一起，只认一笔。
const { SIDES, otherSide } = require('./definitions');
const { createMatching, matchAny, matchMost, shapeOf, unitWith, bindTicket, comparePieces } = require('./bundles');
const { mainIdOf } = require('./match');

const isSame = (left, right) => left.cur === right.cur && left.amt === right.amt;
const addTo = (map, key, item) => { if (map.has(key)) map.get(key).push(item); else map.set(key, [item]); };
// 一笔指到哪几张平盘单（只在一张票要找的里面找，按平盘单先后）：填了的原主对账ID 只有一个值、与它相同；或各行都有字段规则指到它。
const byOrigin = ({ rows }, { byMain }) => byMain.get(mainIdOf(rows)) || [];
function byRule({ rows }, { byRef }) {
  if (!rows.every(({ rule }) => rule)) return [];
  const { refs } = rows[0].rule;
  const found = refs.length === 1 ? byRef.get(refs[0]) || [] : [...new Set(refs.flatMap((ref) => byRef.get(ref) || []))].sort((left, right) => left.id - right.id);
  return found.filter(({ refs: own }) => rows.every(({ rule }) => rule.refs.some((ref) => own.includes(ref))));
}
// 有没有写着指向，不论指没指到。
const isAiming = ({ rows }) => rows.some(({ mainId, rule }) => mainId !== '' || rule);

// tickets、pools 是 bundle 归出来的，每张票（空票也算）都要先填好 bounds、bound；还没有编号。orders 同 match.js 的 Order。返回换好以后的全部票，直接改票上的 units、keys、otherCur、bound。
function dealPools({ tickets, pools }, orders) {
  if (!pools.length) return tickets;
  const wantedBy = createFinder(orders);
  // 换两遍：头一遍换卖出时，另一边还是归笔时只按先后定的，第二遍才看得到换好以后的。
  for (const { side, tickets: seats, facing } of [...pools, ...pools]) {
    const other = otherSide(side);
    const unit = unitWith(side, facing.keys());
    // 假定这一边归到了流水，这张票要找哪几张平盘单。
    const wantedOf = (ticket) => wantedBy(side, { ...shapeOf(ticket.orders[0], { ...ticket.units, [side]: unit }), bound: ticket.units[other] ? null : ticket.bounds[side] });
    // 另一边的几笔各自单独看（这一边当作没有流水），按原主对账ID 指得到平盘单的，是哪几个值。
    const findsOwn = ({ orders: [gateway], bounds }, piece) => byOrigin(piece, wantedBy(other, { ...shapeOf(gateway, { [side]: null, [other]: unitWith(other, [piece]) }), bound: bounds[other] })).length > 0;
    const mainsOf = (ticket) => new Set(ticket.units[other] ? ticket.units[other].alts.filter((piece) => findsOwn(ticket, piece)).map(({ rows }) => mainIdOf(rows)) : []);
    deal(side, seats, facing, new Map(seats.map((ticket) => [ticket, wantedOf(ticket)])), new Map(seats.map((ticket) => [ticket, mainsOf(ticket)])));
  }
  const list = new Set(tickets);
  for (const ticket of new Set(pools.flatMap((pool) => pool.tickets))) {
    if (!SIDES.some((side) => ticket.units[side])) { list.delete(ticket); continue; }
    Object.assign(ticket, shapeOf(ticket.orders[0], ticket.units));
    bindTicket(ticket);
    list.add(ticket);
  }
  return [...list];
}

// 一张票的这一边要找的平盘单，写法相同的票只找一次：isNeeded 其中有没有还缺这一边的；due 是缺的里面最早的交割日期，没有的为 Infinity；byMain、byRef 按原主对账ID、规则的取值找；bound 以前就配给了的那一张。
function createFinder(orders) {
  const nameOf = (side, { cur, amt }) => `${side} ${cur} ${amt}`;
  const bySide = new Map();
  for (const order of [...orders].sort((left, right) => left.id - right.id)) for (const side of SIDES) addTo(bySide, nameOf(side, order[side]), order);
  const known = new Map();
  return (side, { keys, bound, otherCur }) => {
    const other = otherSide(side);
    const own = keys.filter(({ counts }) => counts.includes(side));
    const name = JSON.stringify([side, bound, otherCur, own]);
    if (known.has(name)) return known.get(name);
    const found = { isNeeded: false, due: Infinity, byMain: new Map(), byRef: new Map(), bound: [] };
    for (const order of bySide.get(nameOf(side, own[0][side])) || []) {
      const isWanted = bound !== null ? bound === order.id : own.some((key) => (key[other] ? isSame(key[other], order[other]) : otherCur === '' || otherCur === order[other].cur));
      if (!isWanted) continue;
      if (order.need[side]) { found.isNeeded = true; found.due = Math.min(found.due, order.days.settle ?? Infinity); }
      if (order.mainId !== '') addTo(found.byMain, order.mainId, order);
      for (const ref of order.refs) addTo(found.byRef, ref, order);
      if (bound !== null) found.bound.push(order);
    }
    known.set(name, found);
    return found;
  };
}

function deal(side, tickets, facing, wanted, mains) {
  const other = otherSide(side);
  const pieces = [...facing.keys()].sort(comparePieces);
  const dueOf = (ticket) => wanted.get(ticket).due;
  const isBound = (ticket) => !ticket.units[other] && ticket.bounds[side] !== null;
  // 票的先后：甲按要找的平盘单里最早的交割日期，再按另一边最早到账的流水，再按单号（tickets 已经按单号排好）；乙先看要找的平盘单还缺不缺这一边，再看另一边有没有着落，再按甲。
  const came = new Map(tickets.map((ticket) => [ticket, (ticket.units[other] ? ticket.units[other].alts : []).reduce((first, { bill }) => Math.min(first, bill), Infinity)]));
  const inOrder = (left, right) => (left === right ? 0 : left - right);
  const byDue = [...tickets].sort((left, right) => inOrder(dueOf(left), dueOf(right)) || inOrder(came.get(left), came.get(right)));
  const isEmpty = (ticket) => Number(!ticket.units[other] && !isBound(ticket));
  const byNeed = [...byDue].sort((left, right) => Number(wanted.get(right).isNeeded) - Number(wanted.get(left).isNeeded) || isEmpty(left) - isEmpty(right));
  const facedIn = (list) => { const rankOf = new Map(list.map((ticket, index) => [ticket, index])); return new Map(pieces.map((piece) => [piece, facing.get(piece).filter((ticket) => rankOf.has(ticket)).sort((left, right) => rankOf.get(left) - rankOf.get(right))])); };
  const faced = facedIn(byNeed);

  // 原主对账ID 指得到的只看它，指不到的才看字段规则：配对时也是原主对账ID 在前，按规则归走了，还是会被它拉去配给别的。
  const pointerOf = new Map(pieces.map((piece) => [piece, facing.get(piece).some((ticket) => byOrigin(piece, wanted.get(ticket)).length) ? byOrigin : byRule]));
  // 另一边指到哪几张平盘单，没有指向的为 null：以前就配给了的那一张，或另一边各笔流水指到的。sures 是其中以前就配给了的、按原主对账ID 指到的。
  const [aims, sures] = [new Map(), new Map()];
  for (const ticket of tickets) {
    const found = wanted.get(ticket);
    const pointed = !isBound(ticket) && ticket.units[other] ? ticket.units[other].alts.filter(isAiming) : [];
    const own = pointed.map((piece) => byOrigin(piece, found));
    const sure = isBound(ticket) ? found.bound : own.flat();
    sures.set(ticket, new Set(sure));
    aims.set(ticket, isBound(ticket) || pointed.length ? new Set([...sure, ...pointed.flatMap((piece, index) => (own[index].length ? [] : byRule(piece, found)))]) : null);
  }
  // 一笔指到这张票要找的哪几张平盘单：另一边有指向的（level 为 0）只算两边共同的，另一边没有指向的 level 为 1。
  const levelOf = (ticket) => (aims.get(ticket) ? 0 : 1);
  const hitsOf = (piece, ticket) => { const [aim, found] = [aims.get(ticket), pointerOf.get(piece)(piece, wanted.get(ticket))]; return aim ? found.filter((order) => aim.has(order)) : found; };
  const isHit = (piece) => faced.get(piece).some((ticket) => hitsOf(piece, ticket).length);
  // 自己与另一边各有指向，又没有共同的一张：归到一起，两边都认不出来，要避开。
  const isClash = (piece, ticket) => isAiming(piece) && aims.get(ticket) !== null && !hitsOf(piece, ticket).length;

  const given = new Map(); // 票 → 归给它的一笔
  const settled = new Set(); // 归好的几笔
  const give = (piece, ticket) => { given.set(ticket, piece); settled.add(piece); };
  // 1 有指到的，另一边按原主对账ID 指着的（或以前就配给了的）先试：配对时原主对账ID 先配，按规则指着好几张的未必配给这一张。一张平盘单的这一边只用得上一笔，已经有一笔指着它归好了的，别的笔就不再算指到它。
  const all = matchAny(pieces, faced);
  const size = all.rightOf.size;
  const owners = new Map(); // 平盘单 → 因为指着它而归好的那张票
  // 把已经归给 ticket 的一笔改归别的空票：在那里也指到记下的那张平盘单，般配、准不准都不变；改了以后 isFine 才算数，不然照旧。
  const move = (ticket, isFine) => {
    const holder = given.get(ticket);
    const [order] = [...owners].find(([, item]) => item === ticket);
    const isSame = (next) => levelOf(next) === levelOf(ticket) && hitsOf(holder, next).includes(order) && sures.get(next).has(order) === sures.get(ticket).has(order);
    for (const next of faced.get(holder).filter((item) => !given.has(item) && isSame(item))) {
      all.unfix(ticket);
      if (all.fix(holder, next, pieces)) {
        if (isFine()) { given.set(next, holder); owners.set(order, next); return true; }
        all.unfix(next);
      }
      all.fix(holder, ticket, pieces);
    }
    return false;
  };
  for (const level of [0, 1]) {
    for (const pointer of [byOrigin, byRule]) {
      for (const piece of pieces.filter((item) => !settled.has(item) && isAiming(item) && pointerOf.get(item) === pointer)) {
        const sureOf = (ticket) => (sures.get(ticket).size ? hitsOf(piece, ticket).find((order) => !owners.has(order) && sures.get(ticket).has(order)) : undefined);
        const targetOf = (ticket) => hitsOf(piece, ticket).find((order) => !owners.has(order));
        const isFixed = (item) => all.fix(piece, item, pieces);
        const at = (pick) => faced.get(piece).filter((item) => levelOf(item) === level && pick(item));
        // 先试空着的，再试前面那一笔能同样好地改归别处的：一笔先占了只有后一笔能归的票，两笔各指着一张的就只剩一笔归得成。
        const find = (pick) => at(pick).find((item) => !given.has(item) && isFixed(item)) || at(pick).find((item) => given.has(item) && move(item, () => isFixed(item)));
        const ticket = find(sureOf) || find(targetOf);
        if (!ticket) continue;
        owners.set(sureOf(ticket) || targetOf(ticket), ticket);
        give(piece, ticket);
      }
    }
  }
  // 2 其余的填哪几张：按先后逐张看，连同已经选中的仍能各有一笔的就选中。
  const rest = pieces.filter((piece) => !settled.has(piece));
  const facedBy = new Map(byNeed.filter((ticket) => !given.has(ticket)).map((ticket) => [ticket, []]));
  for (const piece of rest) for (const ticket of faced.get(piece)) if (facedBy.has(ticket)) facedBy.get(ticket).push(piece);
  // 另一边按原主对账ID 指得到平盘单，对着这张票的几笔却都写着别的值：放在一起，整张票就不能按原主对账ID 配了，多半也不是同一笔，最后才填。
  const isOdd = (own, others) => own !== '' && !others.has(own);
  const odd = new Set([...facedBy].filter(([ticket, list]) => mains.get(ticket).size && list.every(({ rows }) => isOdd(mainIdOf(rows), mains.get(ticket)))).map(([ticket]) => ticket));
  const free = [...facedBy.keys()].sort((left, right) => Number(odd.has(left)) - Number(odd.has(right)));
  const filling = createMatching(facedBy);
  const chosen = new Set();
  for (const ticket of free) if (chosen.size < size - given.size && filling.extend([ticket])) chosen.add(ticket);
  // 3 用哪几笔去填：没有指到过的在前，指到过、没有轮上的在后，同样逐笔看；指到过而没有选中的留到最后一步。
  const open = facedIn(byDue.filter((ticket) => chosen.has(ticket)));
  const late = new Set(rest.filter(isHit));
  const last = createMatching(open);
  for (const piece of [...rest.filter((item) => !late.has(item)), ...late]) last.extend([piece]);
  for (const piece of late) if (!last.rightOf.has(piece)) open.set(piece, []);
  // 4 自己写着别的指向的，避开另一边另有指向的，而且从最不急着填的一张试起；5 其余的一笔对一张。
  for (const piece of rest.filter((item) => isAiming(item) && open.get(item).length)) {
    const ticket = [...faced.get(piece)].reverse().find((item) => chosen.has(item) && !given.has(item) && !isClash(piece, item) && last.fix(piece, item, rest));
    if (ticket) give(piece, ticket);
  }
  const others = rest.filter((piece) => !settled.has(piece));
  for (const [piece, ticket] of matchMost(others, new Map(others.map((piece) => [piece, open.get(piece).filter((ticket) => !given.has(ticket))])))) give(piece, ticket);
  // 6 多出来的：指到哪张就与那张的一起，先看已经有一笔指着同一张平盘单归好的；都没有指到的，归给不用避开、最早的交割日期离它最近的那张。它们对着的票都已经填上了。
  const altsOf = new Map([...given].map(([ticket, piece]) => [ticket, [piece]]));
  const byDueOf = facedIn(byDue);
  for (const piece of pieces.filter((item) => !settled.has(item))) {
    const hits = faced.get(piece).map((ticket) => ({ ticket, orders: hitsOf(piece, ticket) })).filter(({ orders }) => orders.length);
    const isOwned = ({ ticket, orders }) => Number(orders.some((order) => owners.get(order) === ticket));
    const isSure = ({ ticket, orders }) => Number(orders.some((order) => sures.get(ticket).has(order)));
    const far = (ticket) => (piece.bill < Infinity && dueOf(ticket) < Infinity ? Math.abs(piece.bill - dueOf(ticket)) : Infinity);
    const isNearer = (left, right) => Number(isClash(piece, left)) - Number(isClash(piece, right)) || inOrder(far(left), far(right));
    const ticket = hits.length ? hits.reduce((first, item) => ((isOwned(first) - isOwned(item) || levelOf(item.ticket) - levelOf(first.ticket) || isSure(first) - isSure(item)) < 0 ? item : first)).ticket
      : byDueOf.get(piece).reduce((nearest, item) => (isNearer(item, nearest) < 0 ? item : nearest));
    altsOf.get(ticket).push(piece);
  }
  for (const ticket of tickets) {
    const alts = (altsOf.get(ticket) || []).sort(comparePieces);
    ticket.units = { ...ticket.units, [side]: alts.length ? { side, cur: alts[0].cur, amt: alts[0].fee, alts } : null };
  }
}

module.exports = { dealPools };
