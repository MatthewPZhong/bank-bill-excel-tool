'use strict';

// 平盘对账数据匹配·归笔（纯函数，🔴 资金口径，spec §4.4、techdoc §5.1）：同一换汇渠道的流水与第②步核对它们用的网关单，凑成一张张要去找平盘单的票。
// 只看网关单与流水的对应，不拿平盘单去试；卖出、买入分开归，调拨单两边的流水放在同一张票上。
//   Row     = { id, bizId, side, cur, raw, amt, fee, reconId, channelKey, merged, bad, orders: [key], bill, value, … }
//             cur 归一币种，raw 原写法；amt 发生额；fee 含手续费（没有手续费的等于 amt，不能用的为 ''，这时 bad 不为空）；bad 这一行不能自动配的原因
//   Gateway = { key, kind, no, transfer, sell: Money|null, buy: Money|null }，Money = { cur, amt }，amt 为 null 是空、0 或认不出
//   Piece   = { rows }                          一行流水，或合起来算一笔的几行
//   Unit    = { side, cur, amt, alts: [Piece] } 一笔流水，amt 含手续费；alts 不止一个时只认其中一个，按先后排
//   Ticket  = { identity, transfer, orders: [Gateway], units: { sell, buy }, keys, choices, otherCur }，keys、choices 的一项 = { sell, buy, counts: [side] }
//   Block   = { tickets, shared: [{ side, unit, members: [下标] }], split, total }  共用流水的几张单
// bundle({ rows, orders }) → { tickets, blocks, blocked: [{ rows, reason, note }] }；blocked 是没有归成的流水。
const { SIDES, SIDE_LABELS, otherSide, REASON } = require('./definitions');
const { named } = require('./reasons');
const { groupBills } = require('../merged-bills');
const { sumAmounts } = require('../fund-nature/values');
const { subtractCanonicalDecimals } = require('../../../main-process/financial-decimal');

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
// 先后：最早的 BillDate（都认不出的排最后），再按最小的 BizId。
const comparePieces = (left, right) => compareText(left.bill, right.bill) || compareText(left.bizId, right.bizId);
const compareGateways = (left, right) => compareText(left.no, right.no) || compareText(left.key, right.key);

function pieceOf(rows) {
  const sum = (field) => (rows.length === 1 ? rows[0][field] : sumAmounts(rows.map((row) => row[field])));
  return { rows, cur: rows[0].cur, amt: sum('amt'), fee: rows.some((row) => row.fee === '') ? '' : sum('fee'), keys: [...new Set(rows.flatMap((row) => row.orders))],
    bill: Math.min(...rows.map((row) => row.bill ?? Infinity)), bizId: rows.map((row) => row.bizId).sort(compareText)[0] };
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
function mismatchNote(gateways, pieces, side) {
  const total = totalOf(gateways, side);
  const merged = pieces.every((piece) => piece.cur === pieces[0].cur) ? mergePieces(pieces) : null;
  const flows = `${pieces.flatMap((piece) => piece.rows).length} 行流水${merged ? `合计 ${merged.cur} ${merged.fee === '' ? merged.amt : merged.fee}` : ''}`;
  if (!total) return `网关单 ${named(nameOf(gateways))}有的没有${SIDE_LABELS[side]}金额或币种不同，与${flows}核对不了`;
  const gap = merged && merged.cur === total.cur ? `，差 ${subtractCanonicalDecimals(total.amt, merged.fee === '' ? merged.amt : merged.fee)}` : '';
  return `网关单 ${nameOf(gateways)}${gateways.length > 3 ? '，合计' : gateways.length > 1 ? ` 共 ${gateways.length} 张，合计` : ''} ${moneyText(total)}，${flows}${gap}`;
}

// —— 这一边互相连着的几张网关单与几个 Piece ——
// 返回 { singles: [{ gateway, alts }], shared: { gateways, piece } | null, choice: { gateways, piece } | null, blocked: [{ pieces, reason, note }] }。
function settle(gateways, pieces, side, measure) {
  const result = { singles: [], shared: null, choice: null, blocked: [] };
  const block = (list, reason, note) => { if (list.length) result.blocked.push({ pieces: list, reason, note }); };
  const isOf = (gateway, piece) => isEqual(gateway[side], piece, measure);
  if (gateways.length === 1) {
    const [gateway] = gateways;
    if (pieces.length === 1) { result.singles.push({ gateway, alts: pieces }); return result; }
    if (isTotal(gateways, pieces, side, measure)) { result.singles.push({ gateway, alts: [mergePieces(pieces)] }); return result; }
    const alts = pieces.filter((piece) => isOf(gateway, piece));
    if (!alts.length) { block(pieces, REASON.GATEWAY, mismatchNote(gateways, pieces, side)); return result; }
    result.singles.push({ gateway, alts });
    block(pieces.filter((piece) => !alts.includes(piece)), REASON.REPEAT, `网关单 ${gateway.no} 已有金额相等的流水 ${alts[0].bizId}，这一行多出来`);
    return result;
  }
  if (pieces.length === 1) {
    const [piece] = pieces;
    if (isTotal(gateways, pieces, side, measure)) { result.shared = { gateways, piece }; return result; }
    const same = gateways.filter((gateway) => isOf(gateway, piece));
    if (!same.length) block(pieces, REASON.GATEWAY, mismatchNote(gateways, pieces, side));
    else if (same.length === 1 || isSameOther(same, side)) result.singles.push({ gateway: same[0], alts: pieces });
    else if (same.some((gateway) => gateway.transfer)) block(pieces, REASON.AMBIGUOUS, `网关单 ${named(nameOf(same))}的金额都等于这一行，${SIDE_LABELS[otherSide(side)]}那一边不同，分不出是哪张`);
    else result.choice = { gateways: same, piece };
    return result;
  }
  // 几张单对几笔流水：金额相同的先一一对上。
  const buckets = new Map();
  for (const piece of pieces) {
    const key = `${piece.cur} ${piece[measure]}`;
    if (!buckets.has(key)) buckets.set(key, { pieces: [], gateways: gateways.filter((gateway) => isOf(gateway, piece)) });
    buckets.get(key).pieces.push(piece);
  }
  const taken = new Set();
  for (const { pieces: own, gateways: same } of buckets.values()) {
    if (!same.length || (own.length < same.length && !isSameOther(same, side))) continue;
    const linked = new Map(own.map((piece) => [piece, same.filter((gateway) => piece.keys.includes(gateway.key))]));
    if (own.length > same.length && same.length === 1) {
      const alts = own.filter((piece) => linked.get(piece).length);
      if (!alts.length) continue;
      result.singles.push({ gateway: same[0], alts });
      for (const item of [same[0], ...alts]) taken.add(item);
      continue;
    }
    const extra = [];
    for (const piece of [...own].sort((left, right) => linked.get(left).length - linked.get(right).length || comparePieces(left, right))) {
      const gateway = linked.get(piece).find((item) => !taken.has(item));
      if (gateway) { result.singles.push({ gateway, alts: [piece] }); taken.add(gateway); taken.add(piece); } else if (own.length > same.length) { extra.push(piece); taken.add(piece); }
    }
    block(extra, REASON.REPEAT, `网关单 ${named(nameOf(same))}都已有金额相等的流水，这一行多出来`);
  }
  const [restGateways, restPieces] = [gateways, pieces].map((list) => list.filter((item) => !taken.has(item)));
  if (restGateways.length && restPieces.length && isTotal(restGateways, restPieces, side, measure)) {
    // 只剩一张单的，就是这张单由几行合成一笔。
    if (restGateways.length === 1) result.singles.push({ gateway: restGateways[0], alts: [mergePieces(restPieces)] });
    else result.shared = { gateways: restGateways, piece: mergePieces(restPieces) };
  } else if (restPieces.length) block(restPieces, REASON.GATEWAY, restGateways.length ? mismatchNote(restGateways, restPieces, side) : `对着的网关单 ${named(nameOf(gateways))}都已有金额相等的流水`);
  return result;
}
const isNothing = ({ singles, shared, choice, blocked }) => !singles.length && !shared && !choice && blocked.every(({ reason }) => reason === REASON.GATEWAY);

// 由共同的网关单连起来的各组。
function linkedGroups(pieces, gatewayOf) {
  const byKey = new Map();
  for (const piece of pieces) for (const key of piece.keys) { if (!byKey.has(key)) byKey.set(key, []); byKey.get(key).push(piece); }
  const seen = new Set();
  const groups = [];
  for (const piece of pieces) {
    if (seen.has(piece)) continue;
    const [own, keys, queue] = [[], new Set(), [piece]];
    seen.add(piece);
    while (queue.length) {
      const next = queue.pop();
      own.push(next);
      for (const key of next.keys) {
        if (keys.has(key)) continue;
        keys.add(key);
        for (const other of byKey.get(key)) if (!seen.has(other)) { seen.add(other); queue.push(other); }
      }
    }
    groups.push({ pieces: own.sort(comparePieces), gateways: [...keys].map((key) => gatewayOf.get(key)).sort(compareGateways) });
  }
  return groups;
}

function bundle({ rows, orders }) {
  const gatewayOf = new Map(orders.map((gateway) => [gateway.key, gateway]));
  const blocked = [];
  const block = (pieces, reason, note) => blocked.push({ rows: pieces.flatMap((piece) => piece.rows), reason, note });
  const own = new Map(); // 网关单 → { sell: Unit, buy: Unit }，只归给它一张的
  const shared = []; // { side, unit, gateways }
  const loose = []; // 没有网关单的、分不出是哪张的：{ side, unit, gateways }

  // 一笔流水。alts 含费合计不同的（只会出现在用发生额比的时候），以 BizId 最小的为准，其余算多出来的；有一行不能自动配的，整笔不用。
  function unitOf(side, alts, name) {
    const [first] = [...alts].sort((left, right) => compareText(left.bizId, right.bizId));
    const kept = alts.filter((piece) => piece.fee === first.fee).sort(comparePieces);
    const extra = alts.filter((piece) => piece.fee !== first.fee);
    if (extra.length) block(extra, REASON.REPEAT, `${name}已有流水 ${first.bizId}，这一行发生额相同、手续费不同，多出来`);
    const members = kept.flatMap((piece) => piece.rows);
    const bad = members.filter((row) => row.bad);
    if (!bad.length) return { side, cur: first.cur, amt: first.fee, alts: kept };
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
    for (const group of linkedGroups(pieces.filter((piece) => piece.keys.length), gatewayOf)) {
      // 先都用含手续费的比，一笔都对不上的再都用发生额；有一笔的手续费不能用时直接用发生额（同第②步）。
      let result = group.pieces.some((piece) => piece.fee === '') ? null : settle(group.gateways, group.pieces, side, 'fee');
      if (!result || isNothing(result)) result = settle(group.gateways, group.pieces, side, 'amt');
      for (const { pieces: list, reason, note } of result.blocked) block(list, reason, note);
      for (const { gateway, alts } of result.singles) {
        const unit = unitOf(side, alts, `网关单 ${gateway.no} `);
        if (unit) { if (!own.has(gateway.key)) own.set(gateway.key, { sell: null, buy: null }); own.get(gateway.key)[side] = unit; }
      }
      for (const [item, target] of [[result.shared, shared], [result.choice, loose]]) {
        const unit = item && unitOf(side, [item.piece], '');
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
      const unit = unitOf(side, alts, '');
      if (unit) loose.push({ side, unit, gateways: [] });
    }
  }

  // —— 凑成票 ——
  const tickets = [];
  const moneyOf = ({ cur, amt }) => ({ cur, amt });
  const unitsOf = (side, unit) => ({ sell: null, buy: null, [side]: unit });
  const makeTicket = (orderList, units, more) => ({ identity: orderList.length === 1 ? orderList[0].key : '', transfer: orderList.length === 1 && orderList[0].transfer,
    orders: orderList, units, keys: [], choices: [], otherCur: '', ...more });
  for (const { side, unit, gateways } of loose) {
    const other = otherSide(side);
    if (!gateways.length) { tickets.push(makeTicket([], unitsOf(side, unit), { keys: [{ [side]: moneyOf(unit), [other]: null, counts: [side] }] })); continue; }
    const others = new Map(gateways.filter((gateway) => gateway[other] && gateway[other].amt !== null).map((gateway) => [moneyKey(gateway[other]), gateway[other]]));
    if (!others.size) { block(unit.alts, REASON.AMBIGUOUS, `网关单 ${named(nameOf(gateways))}的金额都等于这一行，${SIDE_LABELS[other]}那一边都没有金额，分不出是哪张`); continue; }
    tickets.push({ ...makeTicket(gateways, unitsOf(side, unit), { choices: [...others.values()].map((money) => ({ [side]: moneyOf(unit), [other]: moneyOf(money), counts: [side] })) }), identity: '', transfer: false });
  }
  const inBlock = new Map(); // 网关单 → 它所在的一组 { gateways: Set, shared: [] }
  for (const item of shared) {
    const joined = { gateways: new Set(item.gateways), shared: [item] };
    for (const group of new Set(item.gateways.map(({ key }) => inBlock.get(key)).filter(Boolean))) {
      for (const gateway of group.gateways) joined.gateways.add(gateway);
      joined.shared.push(...group.shared);
    }
    for (const { key } of joined.gateways) inBlock.set(key, joined);
  }
  for (const [key, units] of own) {
    if (inBlock.has(key)) continue;
    const gateway = gatewayOf.get(key);
    const has = SIDES.filter((side) => units[side]);
    const known = (side) => gateway[side] && gateway[side].amt !== null;
    if (has.length === 2) {
      const [sell, buy] = SIDES.map((side) => moneyOf(units[side]));
      tickets.push(makeTicket([gateway], units, { keys: [{ sell, buy, counts: [...SIDES] }, ...(known('buy') ? [{ sell, buy: moneyOf(gateway.buy), counts: ['sell'] }] : []),
        ...(known('sell') ? [{ sell: moneyOf(gateway.sell), buy, counts: ['buy'] }] : [])] }));
      continue;
    }
    const [side] = has;
    const other = otherSide(side);
    const unit = units[side];
    if (known(other)) { tickets.push(makeTicket([gateway], units, { keys: [{ [side]: moneyOf(unit), [other]: moneyOf(gateway[other]), counts: [side] }] })); continue; }
    // 另一边只知道币种：自己这边至少要与网关单相等，否则没有东西能证明是它。
    const [first] = unit.alts;
    if (isEqual(gateway[side], first, 'fee') || isEqual(gateway[side], first, 'amt')) {
      tickets.push(makeTicket([gateway], units, { keys: [{ [side]: moneyOf(unit), [other]: null, counts: [side] }], otherCur: gateway[other] ? gateway[other].cur : '' }));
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
    const parts = group.shared.map(({ side, unit, gateways: members }) => ({ side, unit, members: members.map((gateway) => gateways.indexOf(gateway)).sort((left, right) => left - right) }));
    const hasFlow = (index, side) => Boolean(units[index][side]) || parts.some((part) => part.side === side && part.members.includes(index));
    const own4 = (index, side) => moneyOf(units[index][side] || gateways[index][side]);
    const blockTickets = gateways.map((gateway, index) => makeTicket([gateway], units[index], { keys: [{ sell: own4(index, 'sell'), buy: own4(index, 'buy'), counts: SIDES.filter((side) => hasFlow(index, side)) }] }));
    blocks.push({ tickets: blockTickets, shared: parts, split: parts.every(({ side, unit, members }) => isEqual(totalOf(members.map((index) => gateways[index]), side), { cur: unit.cur, fee: unit.amt }, 'fee')),
      total: totalTicket(gateways, units, parts, hasFlow) });
  }
  return { tickets, blocks, blocked };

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
    return makeTicket(gateways, totals, { identity: `${kind}:${gateways.map(({ no }) => no).join('+')}`, transfer: false, keys: [key] });
  }
}

const rowsOfTicket = ({ units }) => SIDES.flatMap((side) => (units[side] ? units[side].alts.flatMap((piece) => piece.rows) : []));
// 编号：票按（最早的 BillDate、最小的 BizId、单号）排，块取里面最小的。共用流水的票也看共用的那一笔。
function numberTickets({ tickets, blocks }, start = 0) {
  const rank = (ticket, extra = []) => { const rows = [...rowsOfTicket(ticket), ...extra]; return { ticket, bill: Math.min(...rows.map((row) => row.bill ?? Infinity)), bizId: rows.map((row) => row.bizId).sort(compareText)[0] }; };
  const list = [...tickets.map((ticket) => rank(ticket)), ...blocks.flatMap((item) => item.tickets.map((ticket, index) => rank(ticket,
    item.shared.filter(({ members }) => members.includes(index)).flatMap(({ unit }) => unit.alts.flatMap((piece) => piece.rows)))))];
  list.sort((left, right) => comparePieces(left, right) || compareText(left.ticket.identity, right.ticket.identity) || compareText(left.ticket.orders[0]?.key ?? '', right.ticket.orders[0]?.key ?? ''));
  list.forEach(({ ticket }, index) => { ticket.id = start + index; });
  for (const item of blocks) item.id = Math.min(...item.tickets.map(({ id }) => id));
  return start + list.length;
}

module.exports = { bundle, numberTickets, comparePieces };
