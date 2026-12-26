'use strict';

// 平盘对账数据匹配·换着归（纯函数，🔴 资金口径，spec §4.4、techdoc §5.1 第 7 条）：金额都相同的几笔流水对着几张网关单，归法不止一种时（bundles.js 的 pools），
// 配对以前看着平盘单定谁归谁，直接改票上的 units：原主对账ID 指到的先定，再是字段规则指到的，其余按日期先后。每张票都还有一笔，多出来的与其中一笔一起，只认一笔。
const { SIDES, otherSide } = require('./definitions');
const { matchMost, comparePieces } = require('./bundles');
const { mainIdOf } = require('./match');

const isSame = (left, right) => left.cur === right.cur && left.amt === right.amt;
const addTo = (map, key, item) => { if (map.has(key)) map.get(key).push(item); else map.set(key, [item]); };
// 一笔指到哪几张平盘单（只在 wanted 里找）：填了的原主对账ID 只有一个值、与它相同，或各行都有字段规则指到它。hasAny：有没有指到什么。
const POINTERS = [
  { hasAny: ({ rows }) => rows.some(({ mainId }) => mainId !== ''), targetsOf: ({ rows }, { byMain }) => byMain.get(mainIdOf(rows)) || [] },
  { hasAny: ({ rows }) => rows.some(({ rule }) => rule), targetsOf: ({ rows }, { byRef }) => (rows.every(({ rule }) => rule) ? [...new Set(rows[0].rule.refs.flatMap((ref) => byRef.get(ref) || []))] : [])
    .filter(({ refs }) => rows.every(({ rule }) => rule.refs.some((ref) => refs.includes(ref)))) }
];

// 票要已经定好 bound，还没有编号；orders 同 match.js 的 Order。
function dealPools(pools, orders) {
  if (!pools.length) return;
  const wantedBy = createFinder(orders);
  for (const { side, tickets, facing } of pools) deal(side, tickets, facing, new Map(tickets.map((ticket) => [ticket, wantedBy(side, ticket)])));
}

// 一张票的这一边要找的平盘单，写法相同的票只找一次：due 是其中还能配的最早的交割日期，没有的为 Infinity；byMain、byRef 按原主对账ID、规则的取值找。
function createFinder(orders) {
  const nameOf = (side, { cur, amt }) => `${side} ${cur} ${amt}`;
  const bySide = new Map();
  for (const order of orders) for (const side of SIDES) addTo(bySide, nameOf(side, order[side]), order);
  const known = new Map();
  return (side, { keys, bound, otherCur }) => {
    const other = otherSide(side);
    const own = keys.filter(({ counts }) => counts.includes(side));
    const name = JSON.stringify([side, bound, otherCur, own]);
    if (known.has(name)) return known.get(name);
    const found = { due: Infinity, byMain: new Map(), byRef: new Map() };
    for (const order of bySide.get(nameOf(side, own[0][side])) || []) {
      const isWanted = bound !== null ? bound === order.id : own.some((key) => (key[other] ? isSame(key[other], order[other]) : otherCur === '' || otherCur === order[other].cur));
      if (!isWanted) continue;
      if (order.need[side]) found.due = Math.min(found.due, order.days.settle ?? Infinity);
      if (order.mainId !== '') addTo(found.byMain, order.mainId, order);
      for (const ref of order.refs) addTo(found.byRef, ref, order);
    }
    known.set(name, found);
    return found;
  };
}

function deal(side, tickets, facing, wanted) {
  const other = otherSide(side);
  const pieces = [...facing.keys()].sort(comparePieces);
  const dueOf = (ticket) => wanted.get(ticket).due;
  // 票按要找的平盘单里最早的交割日期排，再按单号。
  const rankOf = new Map([...tickets].sort((left, right) => (dueOf(left) === dueOf(right) ? 0 : dueOf(left) - dueOf(right))).map((ticket, index) => [ticket, index]));
  const faced = new Map(pieces.map((piece) => [piece, [...facing.get(piece)].sort((left, right) => rankOf.get(left) - rankOf.get(right))]));
  // 一笔指到的几张票：同一张票另一边的流水也指到这张平盘单的在前，指到别的在后。
  const aimsOf = ({ targetsOf, hasAny }, piece) => {
    const partnerOf = (ticket) => { const alts = ticket.units[other] ? ticket.units[other].alts : []; return (order) => (alts.some((item) => targetsOf(item, wanted.get(ticket)).includes(order)) ? 0 : alts.some(hasAny) ? 2 : 1); };
    return faced.get(piece).map((ticket) => ({ ticket, partner: Math.min(...targetsOf(piece, wanted.get(ticket)).map(partnerOf(ticket))) })).filter(({ partner }) => partner < Infinity)
      .sort((left, right) => left.partner - right.partner).map(({ ticket }) => ticket);
  };

  const given = new Map(); // 票 → 归给它的一笔
  const settled = new Set(); // 归好的几笔
  const give = (piece, ticket) => { given.set(ticket, piece); settled.add(piece); };
  // 还没有归好的几笔，一笔对一张还空着的票，对上的最多。
  const matchRest = (isAny) => { const rest = pieces.filter((piece) => !settled.has(piece)); return matchMost(rest, new Map(rest.map((piece) => [piece, faced.get(piece).filter((ticket) => !given.has(ticket))])), isAny); };
  for (const pointer of POINTERS) {
    for (const piece of pieces.filter((item) => !settled.has(item))) {
      for (const ticket of aimsOf(pointer, piece).filter((item) => !given.has(item))) {
        give(piece, ticket);
        if (matchRest(true).size === tickets.length - given.size) break; // 其余的票仍都有一笔
        given.delete(ticket);
        settled.delete(piece);
      }
    }
  }
  for (const [piece, ticket] of matchRest(false)) give(piece, ticket);
  // 多出来的：指到哪张就与那张的一起，都没有指到的，归给最早的交割日期离它最近的那张。
  const altsOf = new Map(tickets.map((ticket) => [ticket, new Set([given.get(ticket)])]));
  const farFrom = ({ bill }) => (ticket) => (bill < Infinity && dueOf(ticket) < Infinity ? Math.abs(bill - dueOf(ticket)) : Infinity);
  for (const piece of pieces.filter((item) => !settled.has(item))) {
    const far = farFrom(piece);
    const ticket = POINTERS.flatMap((pointer) => aimsOf(pointer, piece))[0] || faced.get(piece).reduce((nearest, item) => (far(item) < far(nearest) ? item : nearest));
    altsOf.get(ticket).add(piece);
  }
  for (const ticket of tickets) ticket.units = { ...ticket.units, [side]: { ...ticket.units[side], alts: pieces.filter((piece) => altsOf.get(ticket).has(piece)) } };
}

module.exports = { dealPools };
