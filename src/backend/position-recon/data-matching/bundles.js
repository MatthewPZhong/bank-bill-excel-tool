'use strict';

// 平盘对账数据匹配·归笔（纯函数，🔴 资金口径，spec §4.4、techdoc §5.1）：同一换汇渠道的流水与第②步核对它们用的网关单，凑成一张张要去找平盘单的票。
// 只看网关单与流水的对应，不拿平盘单去试；卖出、买入分开归，调拨单两边的流水放在同一张票上。
//   Row     = { id, bizId, side, cur, raw, amt, fee, reconId, channelKey, merged, bad, orders: [key], bill, value, … }
//             cur 归一币种，raw 原写法；amt 发生额；fee 含手续费（没有手续费的等于 amt，不能用的为 ''，这时 bad 不为空）；bad 这一行不能自动配的原因
//   Gateway = { key, kind, no, transfer, sell: Money|null, buy: Money|null }，Money = { cur, amt }，amt 为 null 是空、0 或认不出
//   Piece   = { rows }                          一行流水，或合起来算一笔的几行（按 BizId、id 排）
//   Unit    = { side, cur, amt, alts: [Piece] } 一笔流水，amt 含手续费（几个的手续费不同时取第一个的）；alts 不止一个时只认其中一个，按先后排
//   Ticket  = { identity, transfer, orders: [Gateway], units: { sell, buy }, keys, choices, otherCur }，keys、choices 的一项 = { sell, buy, counts: [side] }
//   Block   = { tickets, shared: [{ side, unit, members: [下标] }], split, total }  共用流水的几张单；total 另有 rest：没到齐那一边已有的几笔，不算金额，只看指着谁
//   Pool    = { side, tickets, facing: Map(Piece → [Ticket]) }  金额都相同的几笔对着几张单，归法不止一种的：这里先按先后归好，配对以前由 pools.js 看着平盘单换
// bundle({ rows, orders }) → { tickets, blocks, pools, blocked: [{ rows, reason, note }] }；blocked 是没有归成的流水。
const { SIDES, SIDE_LABELS, otherSide, REASON } = require('./definitions');
const { named } = require('./reasons');
const { groupBills } = require('../merged-bills');
const { sumAmounts } = require('../fund-nature/values');
const { subtractCanonicalDecimals } = require('../../../main-process/financial-decimal');

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
// 先后：最早的 BillDate（都认不出的排最后），再按最小的 BizId。
const comparePieces = (left, right) => compareText(left.bill, right.bill) || compareText(left.bizId, right.bizId);
const compareGateways = (left, right) => compareText(left.no, right.no) || compareText(left.key, right.key);
const compareRows = (left, right) => compareText(left.bizId, right.bizId) || compareText(left.id, right.id);
// 金额相等、互相对着的一小组里，对着的超过这么多处时，只保证对上的最多，不再逐一定下取哪一张。
const MAX_LINKS = 5000;

function pieceOf(list) {
  const rows = list.length === 1 ? list : [...list].sort(compareRows);
  const sum = (field) => (rows.length === 1 ? rows[0][field] : sumAmounts(rows.map((row) => row[field])));
  return { rows, cur: rows[0].cur, amt: sum('amt'), fee: rows.some((row) => row.fee === '') ? '' : sum('fee'), keys: [...new Set(rows.flatMap((row) => row.orders))],
    bill: rows.reduce((day, row) => Math.min(day, row.bill ?? Infinity), Infinity), bizId: rows[0].bizId };
}
const mergePieces = (pieces) => pieceOf(pieces.flatMap((piece) => piece.rows));

const moneyKey = (money) => (money ? `${money.cur} ${money.amt ?? ''}` : '');
// 各单这一边的合计；有缺金额的、币种不同的为 null。
function totalOf(gateways, side) {
  const list = gateways.map((gateway) => gateway[side]);
  return list.every((money) => money && money.amt !== null && money.cur === list[0].cur) ? { cur: list[0].cur, amt: sumAmounts(list.map((money) => money.amt)) } : null;
}
const isEqual = (money, piece, measure) => Boolean(money) && money.amt !== null && money.cur === piece.cur && money.amt === piece[measure];
const isTotal = (gateways, pieces, side, measure) => pieces.every((piece) => piece.cur === pieces[0].cur) && isEqual(totalOf(gateways, side), mergePieces(pieces), measure);
const isSameOther = (gateways, side) => gateways.every((gateway) => moneyKey(gateway[otherSide(side)]) === moneyKey(gateways[0][otherSide(side)]));

// —— 说明 ——
const nameOf = (gateways) => `${gateways.slice(0, 3).map(({ no }) => no || '（单号为空）').join('、')}${gateways.length > 3 ? ` 等 ${gateways.length} 张` : ''}`;
const moneyText = (money) => (money ? `${money.cur} ${money.amt ?? '（没有金额）'}` : '（没有这一边）');
function mismatchNote(gateways, pieces, side, measure) {
  const total = totalOf(gateways, side);
  const merged = pieces.every((piece) => piece.cur === pieces[0].cur) ? mergePieces(pieces) : null;
  const flows = `${pieces.flatMap((piece) => piece.rows).length} 行流水${merged ? `${measure === 'amt' && merged.fee !== merged.amt ? '的发生额' : ''}合计 ${merged.cur} ${merged[measure]}` : ''}`;
  if (!total) return `网关单 ${named(nameOf(gateways))}有的没有${SIDE_LABELS[side]}金额或币种不同，与${flows}核对不了`;
  const gap = merged && merged.cur === total.cur ? `，差 ${subtractCanonicalDecimals(total.amt, merged[measure])}` : '';
  return `网关单 ${nameOf(gateways)}${gateways.length > 3 ? '，合计' : gateways.length > 1 ? ` 共 ${gateways.length} 张，合计` : ''} ${moneyText(total)}，${flows}${gap}`;
}

// —— 这一边互相连着的几张网关单与几个 Piece ——
// 返回 { singles: [{ gateway, alts }], shared: [{ gateways, piece }], choices: [{ gateways, piece }], swaps: [Map(Piece → 归得给它的几张单)], blocked: [{ pieces, reason, note }] }。
function settle(gateways, pieces, side, measure) {
  const result = { singles: [], shared: [], choices: [], swaps: [], blocked: [] };
  const block = (list, reason, note) => { if (list.length) result.blocked.push({ pieces: list, reason, note }); };
  const isOf = (gateway, piece) => isEqual(gateway[side], piece, measure);
  const mismatch = (list, own) => block(own, REASON.GATEWAY, mismatchNote(list, own, side, measure));
  if (gateways.length === 1) {
    const [gateway] = gateways;
    if (pieces.length === 1) { result.singles.push({ gateway, alts: pieces }); return result; }
    if (isTotal(gateways, pieces, side, measure)) { result.singles.push({ gateway, alts: [mergePieces(pieces)] }); return result; }
    const alts = pieces.filter((piece) => isOf(gateway, piece));
    if (!alts.length) { mismatch(gateways, pieces); return result; }
    result.singles.push({ gateway, alts });
    block(pieces.filter((piece) => !alts.includes(piece)), REASON.REPEAT, `网关单 ${gateway.no} 已有金额相等的流水 ${alts[0].bizId}，这一行多出来`);
    return result;
  }
  // 一笔对几张单。
  function settleOne(piece, list) {
    if (isTotal(list, [piece], side, measure)) { result.shared.push({ gateways: list, piece }); return; }
    const same = list.filter((gateway) => isOf(gateway, piece));
    if (!same.length) mismatch(list, [piece]);
    else if (same.length === 1 || isSameOther(same, side)) result.singles.push({ gateway: same[0], alts: [piece] });
    else if (same.some((gateway) => gateway.transfer)) block([piece], REASON.AMBIGUOUS, `网关单 ${named(nameOf(same))}的金额都等于这一行，${SIDE_LABELS[otherSide(side)]}那一边不同，分不出是哪张`);
    else result.choices.push({ gateways: same, piece });
  }
  if (pieces.length === 1) { settleOne(pieces[0], gateways); return result; }
  // 几张单对几笔流水，只归给自己对着的单。金额相等的先一笔对一张。
  const byKey = new Map(gateways.map((gateway) => [gateway.key, gateway]));
  const facing = new Map(pieces.map((piece) => [piece, piece.keys.map((key) => byKey.get(key)).sort(compareGateways)]));
  const same = new Map(pieces.map((piece) => [piece, facing.get(piece).filter((gateway) => isOf(gateway, piece))]));
  const taken = new Set();
  for (const { pieces: own, gateways: equal } of linkedGroups(pieces.filter((piece) => same.get(piece).length), same)) {
    const found = matchMost(own, same);
    const unsure = undecided(own, equal, same, found, side);
    const altsOf = new Map(equal.filter((gateway) => !unsure.has(gateway)).map((gateway) => [gateway, []]));
    for (const [piece, gateway] of found) if (altsOf.has(gateway)) altsOf.get(gateway).push(piece);
    // 多出来的：对着的单都已经对上了，与其中第一张单的那一笔一起，只认一笔。
    for (const piece of own) if (!found.has(piece)) altsOf.get(same.get(piece)[0]).push(piece);
    const owners = [...altsOf].filter(([, alts]) => alts.length);
    for (const [gateway, alts] of owners) { result.singles.push({ gateway, alts }); for (const item of [gateway, ...alts]) taken.add(item); }
    const facedBy = new Map(owners.flatMap(([, alts]) => alts).map((piece) => [piece, same.get(piece).filter((gateway) => taken.has(gateway))]));
    if (linksOf([...facedBy.keys()], facedBy) <= MAX_LINKS) result.swaps.push(facedBy);
  }
  // 剩下的按还对着的单重新分开，各组比各自的合计。
  const rest = pieces.filter((piece) => !taken.has(piece));
  for (const { pieces: own, gateways: open } of linkedGroups(rest, new Map(rest.map((piece) => [piece, facing.get(piece).filter((gateway) => !taken.has(gateway))])))) {
    if (!open.length) block(own, REASON.GATEWAY, `对着的网关单 ${named(nameOf(facing.get(own[0])))}都已有金额相等的流水`);
    else if (own.length === 1 && open.length > 1) settleOne(own[0], open);
    else if (!isTotal(open, own, side, measure)) mismatch(open, own);
    else if (open.length === 1) result.singles.push({ gateway: open[0], alts: [mergePieces(own)] }); // 只剩一张单的，就是这张单由几行合成一笔
    else result.shared.push({ gateways: open, piece: mergePieces(own) });
  }
  return result;
}
const isNothing = ({ singles, shared, choices, blocked }) => !singles.length && !shared.length && !choices.length && blocked.every(({ reason }) => reason === REASON.GATEWAY);

const linksOf = (pieces, gatewaysOf) => pieces.reduce((sum, piece) => sum + gatewaysOf.get(piece).length, 0);
// 由共同的网关单连起来的各组；gatewaysOf：每一笔 → 它对着的几张。
function linkedGroups(pieces, gatewaysOf) {
  const piecesOf = new Map();
  for (const piece of pieces) for (const gateway of gatewaysOf.get(piece)) { if (!piecesOf.has(gateway)) piecesOf.set(gateway, []); piecesOf.get(gateway).push(piece); }
  const seen = new Set();
  const groups = [];
  for (const piece of pieces) {
    if (seen.has(piece)) continue;
    const [own, gateways, queue] = [[], new Set(), [piece]];
    seen.add(piece);
    while (queue.length) {
      const next = queue.pop();
      own.push(next);
      for (const gateway of gatewaysOf.get(next)) {
        if (gateways.has(gateway)) continue;
        gateways.add(gateway);
        for (const other of piecesOf.get(gateway)) if (!seen.has(other)) { seen.add(other); queue.push(other); }
      }
    }
    groups.push({ pieces: own.sort(comparePieces), gateways: [...gateways].sort(compareGateways) });
  }
  return groups;
}

// 一笔对一张，对上的最多：对着的少的先定，再按先后；每一笔取「取了它以后，对上的仍能最多」的第一张（按 gatewaysOf 里的先后）。返回 Map(笔 → 单)；isAny：只要对上的最多，不管取的是哪一张。
function matchMost(pieces, gatewaysOf, isAny = false) {
  const list = [...pieces].sort((left, right) => gatewaysOf.get(left).length - gatewaysOf.get(right).length || comparePieces(left, right));
  const [gatewayOf, holderOf, fixed] = [new Map(), new Map(), new Set()];
  const put = (piece, gateway) => { gatewayOf.set(piece, gateway); holderOf.set(gateway, piece); };
  // 给 starts 里的一笔找到单：占着的依次改去它对着的别的单，已经定下的不动。找不到为 false。
  const makeRoom = (starts) => {
    const [queue, reachedBy] = [[...starts], new Map()];
    for (const piece of queue) {
      for (const gateway of gatewaysOf.get(piece)) {
        if (reachedBy.has(gateway) || fixed.has(gateway)) continue;
        reachedBy.set(gateway, piece);
        if (holderOf.has(gateway)) { queue.push(holderOf.get(gateway)); continue; }
        for (let next = gateway; next;) { const mover = reachedBy.get(next); const before = gatewayOf.get(mover); put(mover, next); next = before; }
        return true;
      }
    }
    return false;
  };
  for (const piece of list) { const gateway = gatewaysOf.get(piece).find((item) => !holderOf.has(item)); if (gateway) put(piece, gateway); }
  // 先到先得已经最多的，就是要的结果。
  const moved = list.filter((piece) => !gatewayOf.has(piece) && makeRoom([piece]));
  if (isAny || !moved.length || linksOf(list, gatewaysOf) > MAX_LINKS) return gatewayOf;
  for (const piece of list) {
    for (const gateway of gatewaysOf.get(piece).filter((item) => !fixed.has(item))) {
      const [before, holder] = [gatewayOf.get(piece), holderOf.get(gateway)];
      if (holder !== piece) { if (before) holderOf.delete(before); if (holder) gatewayOf.delete(holder); put(piece, gateway); }
      fixed.add(gateway);
      // 它原来有单、那张单原来有别的笔时，换过去就少了一笔，要能补回来才行。
      if (holder === piece || !before || !holder || makeRoom(list.filter((item) => !gatewayOf.has(item)))) break;
      fixed.delete(gateway);
      put(piece, before);
      put(holder, gateway);
    }
  }
  return gatewayOf;
}

// 单比流水多、对不满时，哪几张单说不准：从没有对上的单出发，把对着它的那一笔换过来，空出来的单也一样，能换到的都算；其中另一边都相同的，归给哪张都一样，不算。
function undecided(pieces, gateways, gatewaysOf, found, side) {
  const [holders, unsure] = [new Set(found.values()), new Set()];
  const reached = new Set(gateways.filter((gateway) => !holders.has(gateway)));
  if (!reached.size) return unsure;
  const facedBy = new Map(gateways.map((gateway) => [gateway, []]));
  for (const piece of pieces) for (const gateway of gatewaysOf.get(piece)) facedBy.get(gateway).push(piece);
  const movable = new Set();
  for (const gateway of reached) for (const piece of facedBy.get(gateway)) { movable.add(piece); reached.add(found.get(piece)); }
  const list = [...movable];
  for (const group of linkedGroups(list, new Map(list.map((piece) => [piece, gatewaysOf.get(piece).filter((gateway) => reached.has(gateway))])))) if (!isSameOther(group.gateways, side)) for (const gateway of group.gateways) unsure.add(gateway);
  return unsure;
}

function bundle({ rows, orders }) {
  const gatewayOf = new Map(orders.map((gateway) => [gateway.key, gateway]));
  const blocked = [];
  const block = (pieces, reason, note) => blocked.push({ rows: pieces.flatMap((piece) => piece.rows), reason, note });
  const own = new Map(); // 网关单 → { sell: Unit, buy: Unit }，只归给它一张的
  const shared = []; // { side, unit, gateways }
  const loose = []; // 没有网关单的、分不出是哪张的：{ side, unit, gateways }
  const swaps = []; // { side, facedBy }，见 settle

  // 一笔流水。有一行不能自动配的，整笔不用。
  function unitOf(side, list) {
    const alts = [...list].sort(comparePieces);
    const members = alts.flatMap((piece) => piece.rows);
    const bad = members.filter((row) => row.bad);
    if (!bad.length) return { side, cur: alts[0].cur, amt: alts[0].fee, alts };
    for (const row of bad) blocked.push({ rows: [row], reason: row.bad, note: '' });
    const rest = members.filter((row) => !row.bad);
    if (rest.length) blocked.push({ rows: rest, reason: REASON.GATEWAY, note: `同一笔里的 ${bad[0].bizId} 不能自动配，整笔都没有配` });
    return null;
  }

  for (const side of SIDES) {
    const mine = rows.filter((row) => row.side === side);
    const bills = groupBills(mine, (row) => (row.merged && row.reconId ? JSON.stringify([row.reconId, row.channelKey, row.cur]) : null));
    const inBill = new Set(bills.flat());
    const pieces = [...bills, ...mine.filter((row) => !inBill.has(row)).map((row) => [row])].map(pieceOf);
    const linked = pieces.filter((piece) => piece.keys.length);
    for (const group of linkedGroups(linked, new Map(linked.map((piece) => [piece, piece.keys.map((key) => gatewayOf.get(key))])))) {
      // 先都用含手续费的比，一笔都对不上的再都用发生额；有一笔的手续费不能用时直接用发生额（同第②步）。两种都对不上的，说明里写含手续费的。
      let result = group.pieces.some((piece) => piece.fee === '') ? null : settle(group.gateways, group.pieces, side, 'fee');
      if (!result || isNothing(result)) {
        const plain = settle(group.gateways, group.pieces, side, 'amt');
        if (!result || !isNothing(plain)) result = plain;
      }
      for (const { pieces: list, reason, note } of result.blocked) block(list, reason, note);
      for (const { gateway, alts } of result.singles) {
        const unit = unitOf(side, alts);
        if (unit) { if (!own.has(gateway.key)) own.set(gateway.key, { sell: null, buy: null }); own.get(gateway.key)[side] = unit; }
      }
      for (const facedBy of result.swaps) swaps.push({ side, facedBy });
      for (const [target, item] of [...result.shared.map((found) => [shared, found]), ...result.choices.map((found) => [loose, found])]) {
        const unit = unitOf(side, [item.piece]);
        if (unit) target.push({ side, unit, gateways: item.gateways });
      }
    }
    // 没有网关单的：单号、渠道、币种、发生额都相同的几笔只认一笔。
    const alike = new Map();
    for (const piece of pieces.filter((item) => !item.keys.length)) {
      const [{ reconId, channelKey }] = piece.rows;
      const key = reconId ? JSON.stringify([reconId, channelKey, piece.cur, piece.amt]) : piece;
      if (alike.has(key)) alike.get(key).push(piece); else alike.set(key, [piece]);
    }
    for (const alts of alike.values()) {
      const unit = unitOf(side, alts);
      if (unit) loose.push({ side, unit, gateways: [] });
    }
  }

  // —— 凑成票 ——
  const tickets = [];
  const moneyOf = ({ cur, amt }) => ({ cur, amt });
  // 一笔流水的含费金额；几行里只认一行、手续费又不同的有几种。
  const amountsOf = (unit) => [...new Set(unit.alts.map((piece) => piece.fee))].map((amt) => ({ cur: unit.cur, amt }));
  const unitsOf = (side, unit) => ({ sell: null, buy: null, [side]: unit });
  const makeTicket = (orderList, units, more) => ({ identity: orderList.length === 1 ? orderList[0].key : '', transfer: orderList.length === 1 && orderList[0].transfer,
    orders: orderList, units, keys: [], choices: [], otherCur: '', ...more });
  for (const { side, unit, gateways } of loose) {
    const other = otherSide(side);
    if (!gateways.length) { tickets.push(makeTicket([], unitsOf(side, unit), { keys: amountsOf(unit).map((money) => ({ [side]: money, [other]: null, counts: [side] })) })); continue; }
    const others = new Map(gateways.filter((gateway) => gateway[other] && gateway[other].amt !== null).map((gateway) => [moneyKey(gateway[other]), gateway[other]]));
    if (!others.size) { block(unit.alts, REASON.AMBIGUOUS, `网关单 ${named(nameOf(gateways))}的金额都等于这一行，${SIDE_LABELS[other]}那一边都没有金额，分不出是哪张`); continue; }
    tickets.push({ ...makeTicket(gateways, unitsOf(side, unit), { choices: [...others.values()].map((money) => ({ [side]: moneyOf(unit), [other]: moneyOf(money), counts: [side] })) }), identity: '', transfer: false });
  }
  const inBlock = new Map(); // 网关单 → 它所在的一组 { gateways: Set, shared: [] }
  for (const item of shared) {
    const joined = { gateways: new Set(item.gateways), shared: [item] };
    for (const group of new Set(item.gateways.map(({ key }) => inBlock.get(key)).filter(Boolean))) {
      for (const gateway of group.gateways) joined.gateways.add(gateway);
      joined.shared = joined.shared.concat(group.shared);
    }
    for (const { key } of joined.gateways) inBlock.set(key, joined);
  }
  for (const [key, units] of own) {
    if (inBlock.has(key)) continue;
    const gateway = gatewayOf.get(key);
    const has = SIDES.filter((side) => units[side]);
    const known = (side) => gateway[side] && gateway[side].amt !== null;
    if (has.length === 2) {
      const [sells, buys] = SIDES.map((side) => amountsOf(units[side]));
      tickets.push(makeTicket([gateway], units, { keys: [...sells.flatMap((sell) => buys.map((buy) => ({ sell, buy, counts: [...SIDES] }))),
        ...(known('buy') ? sells.map((sell) => ({ sell, buy: moneyOf(gateway.buy), counts: ['sell'] })) : []),
        ...(known('sell') ? buys.map((buy) => ({ sell: moneyOf(gateway.sell), buy, counts: ['buy'] })) : [])] }));
      continue;
    }
    const [side] = has;
    const other = otherSide(side);
    const unit = units[side];
    if (known(other)) { tickets.push(makeTicket([gateway], units, { keys: amountsOf(unit).map((money) => ({ [side]: money, [other]: moneyOf(gateway[other]), counts: [side] })) })); continue; }
    // 另一边只知道币种：自己这边至少要与网关单相等，否则没有东西能证明是它。
    const [first] = unit.alts;
    if (isEqual(gateway[side], first, 'fee') || isEqual(gateway[side], first, 'amt')) {
      tickets.push(makeTicket([gateway], units, { keys: amountsOf(unit).map((money) => ({ [side]: money, [other]: null, counts: [side] })), otherCur: gateway[other] ? gateway[other].cur : '' }));
    } else block(unit.alts, REASON.GATEWAY, `网关单 ${gateway.no} 没有${SIDE_LABELS[other]}金额，${SIDE_LABELS[side]}金额 ${moneyText(gateway[side])} 又与流水 ${unit.cur} ${unit.amt} 不等`);
  }

  // —— 共用流水的几张单 ——
  const blocks = [];
  for (const group of new Set(inBlock.values())) {
    const gateways = [...group.gateways].sort(compareGateways);
    const units = gateways.map(({ key }) => own.get(key) || { sell: null, buy: null });
    if (gateways.some((gateway) => SIDES.some((side) => !gateway[side] || gateway[side].amt === null))) {
      const pieces = [...group.shared.map(({ unit }) => unit), ...units.flatMap((unit) => SIDES.map((side) => unit[side]).filter(Boolean))].flatMap((unit) => unit.alts);
      block(pieces, REASON.AMBIGUOUS, `网关单 ${named(nameOf(gateways))}共用流水，有的没有另一边的金额，分不出各是哪张平盘单`);
      continue;
    }
    // 自己那一边的几行手续费不同的，分不出是哪一行：这几行不配，这一边当作没有流水。
    units.forEach((unit, index) => {
      for (const side of SIDES.filter((item) => unit[item] && amountsOf(unit[item]).length > 1)) {
        block(unit[side].alts, REASON.AMBIGUOUS, `网关单 ${gateways[index].no} 与别的网关单共用流水，它自己的这几行${SIDE_LABELS[side]}流水发生额相同、手续费不同，分不出是哪一行`);
        units[index] = { ...units[index], [side]: null };
      }
    });
    const at = new Map(gateways.map((gateway, index) => [gateway, index]));
    const parts = group.shared.map(({ side, unit, gateways: members }) => ({ side, unit, members: members.map((gateway) => at.get(gateway)).sort((left, right) => left - right) }));
    const flowing = Object.fromEntries(SIDES.map((side) => [side, new Set(parts.filter((part) => part.side === side).flatMap(({ members }) => members))]));
    const hasFlow = (index, side) => Boolean(units[index][side]) || flowing[side].has(index);
    const own4 = (index, side) => moneyOf(units[index][side] || gateways[index][side]);
    const blockTickets = gateways.map((gateway, index) => makeTicket([gateway], units[index], { keys: [{ sell: own4(index, 'sell'), buy: own4(index, 'buy'), counts: SIDES.filter((side) => hasFlow(index, side)) }] }));
    blocks.push({ tickets: blockTickets, shared: parts, split: parts.every(({ side, unit, members }) => isEqual(totalOf(members.map((index) => gateways[index]), side), { cur: unit.cur, fee: unit.amt }, 'fee')),
      total: totalTicket(gateways, units, parts, hasFlow) });
  }
  // 归法不止一种的几笔：含手续费的金额也都相同才换；整笔不用了的、共用流水的几张单里的不换。
  const ticketOf = new Map(tickets.filter((ticket) => ticket.orders.length === 1).map((ticket) => [ticket.orders[0], ticket]));
  const pools = swaps.map(({ side, facedBy }) => {
    const open = [...new Set([...facedBy.values()].flat())].sort(compareGateways).map((gateway) => ticketOf.get(gateway)).filter((ticket) => ticket && ticket.units[side]);
    const pieces = open.flatMap((ticket) => ticket.units[side].alts);
    return { side, tickets: open, facing: new Map(pieces.map((piece) => [piece, facedBy.get(piece).map((gateway) => ticketOf.get(gateway)).filter((ticket) => open.includes(ticket))])) };
  }).filter(({ facing }) => [...facing.values()].some((list) => list.length > 1) && new Set([...facing.keys()].map(({ fee }) => fee)).size === 1);
  return { tickets, blocks, pools, blocked };

  // 按合计找一张平盘单时用的票。标识是几张单合起来的：配上以后由它们共同占着那张平盘单，别的调拨单不能来顶另一边。
  function totalTicket(gateways, units, parts, hasFlow) {
    const counts = SIDES.filter((side) => gateways.every((_gateway, index) => hasFlow(index, side)));
    if (!counts.length) return null;
    const key = { counts };
    const totals = { sell: null, buy: null };
    for (const side of SIDES) {
      if (!counts.includes(side)) { key[side] = totalOf(gateways, side); if (!key[side]) return null; continue; }
      const list = [...units.map((unit) => unit[side]).filter(Boolean), ...parts.filter((part) => part.side === side).map(({ unit }) => unit)];
      if (list.some((unit) => unit.cur !== list[0].cur)) return null;
      key[side] = { cur: list[0].cur, amt: sumAmounts(list.map((unit) => unit.amt)) };
      totals[side] = { side, ...key[side], alts: [mergePieces(list.map((unit) => unit.alts[0]))] };
    }
    const kind = gateways.some((gateway) => gateway.transfer) ? 'transfer' : gateways[0].kind;
    const rest = SIDES.filter((side) => !counts.includes(side)).flatMap((side) => [...units.map((unit) => unit[side]).filter(Boolean), ...parts.filter((part) => part.side === side).map(({ unit }) => unit)]);
    return makeTicket(gateways, totals, { identity: `${kind}:${gateways.map(({ no }) => no).join('+')}`, transfer: false, keys: [key], rest });
  }
}

// 编号：票按（最早的 BillDate、最小的 BizId、单号）排，块取里面最小的。共用流水的票也看共用的那一笔。
function numberTickets({ tickets, blocks }, start = 0) {
  const rankOf = (ticket, shared = []) => {
    const pieces = [...SIDES.map((side) => ticket.units[side]).filter(Boolean), ...shared].flatMap((unit) => unit.alts);
    return pieces.reduce((rank, { bill, bizId }) => ({ ticket, bill: Math.min(rank.bill, bill), bizId: compareText(bizId, rank.bizId) < 0 ? bizId : rank.bizId }), { ticket, bill: Infinity, bizId: pieces[0].bizId });
  };
  const list = tickets.map((ticket) => rankOf(ticket));
  for (const { tickets: members, shared } of blocks) {
    const sharedOf = members.map(() => []);
    for (const { unit, members: indexes } of shared) for (const index of indexes) sharedOf[index].push(unit);
    members.forEach((ticket, index) => list.push(rankOf(ticket, sharedOf[index])));
  }
  list.sort((left, right) => comparePieces(left, right) || compareText(left.ticket.identity, right.ticket.identity) || compareText(left.ticket.orders[0]?.key ?? '', right.ticket.orders[0]?.key ?? ''));
  list.forEach(({ ticket }, index) => { ticket.id = start + index; });
  for (const item of blocks) item.id = item.tickets.reduce((first, { id }) => Math.min(first, id), Infinity);
  return start + list.length;
}

module.exports = { bundle, matchMost, numberTickets, comparePieces };
