'use strict';

// 平盘对账数据匹配·归笔（纯函数，🔴 资金口径，spec §4.4、techdoc §5.1）：同一换汇渠道的流水与第②步核对它们用的网关单，凑成一张张要去找平盘单的票。
// 只看网关单与流水的对应，不拿平盘单去试；卖出、买入分开归，调拨单两边的流水放在同一张票上。
//   Row     = { id, bizId, side, cur, raw, amt, fee, reconId, channelKey, merged, bad, orders: [key], bill, value, … }
//             cur 归一币种，raw 原写法；amt 发生额；fee 含手续费（没有手续费的等于 amt，不能用的为 ''，这时 bad 不为空）；bad 这一行不能自动配的原因
//   Gateway = { key, kind, no, transfer, sell: Money|null, buy: Money|null }，Money = { cur, amt }，amt 为 null 是空、0 或认不出
//   Piece   = { rows }                          一行流水，或合起来算一笔的几行（按 BizId、id 排）
//   Unit    = { side, cur, amt, alts: [Piece] } 一笔流水，amt 含手续费（几个的手续费不同时取第一个的）；alts 不止一个时只认其中一个，按先后排
//   Ticket  = { identity, transfer, orders: [Gateway], units: { sell, buy }, keys, choices, otherCur }，keys、choices 的一项 = { sell, buy, counts: [side] }
//   Block   = { tickets, shared: [{ side, unit, members: [下标] }], split, total }  共用流水的几张单；total 的一个 Piece 是这一边各笔流水各取一个合起来的一种搭配，另有 rest：没到齐那一边已有的几笔，不算金额，只看指着谁
//   Pool    = { side, tickets, facing: Map(Piece → [Ticket]) }  金额都相同的几笔对着几张单，归法不止一种的：这里先按先后归好，配对以前由 pools.js 看着平盘单换。tickets 里有这一边空着的单；两边都空着的（units 都为 null）只在这里，不在 tickets 里
// bundle({ rows, orders }) → { tickets, blocks, pools, blocked: [{ rows, reason, note }] }；blocked 是没有归成的流水。票上的 bounds、bound（以前的批次里另一边配给了哪张平盘单）由调用方填，见 bindTicket。
const { SIDES, SIDE_LABELS, otherSide, REASON, REASON_LABELS } = require('./definitions');
const { named } = require('./reasons');
const { sumIdentity } = require('./identities');
const { groupBills } = require('../merged-bills');
const { sumAmounts } = require('../fund-nature/values');
const { subtractCanonicalDecimals } = require('../../../main-process/financial-decimal');

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
// 先后：最早的 BillDate（都认不出的排最后），再把各行的 BizId 从小到大逐个比，短的在前。
function comparePieces(left, right) {
  if (left.bill !== right.bill) return left.bill - right.bill;
  for (let index = 0; index < Math.min(left.rows.length, right.rows.length); index += 1) { const order = compareText(left.rows[index].bizId, right.rows[index].bizId); if (order) return order; }
  return left.rows.length - right.rows.length;
}
const compareGateways = (left, right) => compareText(left.no, right.no) || compareText(left.key, right.key);
const compareRows = (left, right) => compareText(left.bizId, right.bizId) || compareText(left.id, right.id);
// 金额相等、互相对着的一小组里，对着的超过这么多处时，只保证对上的最多，不再逐一定下取哪一张，配对以前也不换。
const MAX_LINKS = 5000;
// 按合计找时，一边各笔流水各取一行的搭配超过这么多种的，只用各笔排在最前的那一行。
const MAX_COMBINATIONS = 200;
// 按合计配上的每一行都记着整组的单号（pairs.identity），单数 × 流水行数超过这么多的不按合计配（isCrowded），免得撑满内存与磁盘；只认一行的那几笔，配对时才定用哪一个，按行数最多的算。合计照样给出，写原因时用。
const MAX_TOTAL_SIZE = 1000000;

function pieceOf(list) {
  const rows = list.length === 1 ? list : [...list].sort(compareRows);
  const sum = (field) => (rows.length === 1 ? rows[0][field] : sumAmounts(rows.map((row) => row[field])));
  return { rows, cur: rows[0].cur, amt: sum('amt'), fee: rows.some((row) => row.fee === '') ? '' : sum('fee'), keys: [...new Set(rows.flatMap((row) => row.orders))],
    bill: rows.reduce((day, row) => Math.min(day, row.bill ?? Infinity), Infinity), bizId: rows[0].bizId };
}
const joinPieces = (pieces) => (pieces.length === 1 ? pieces[0] : pieceOf(pieces.flatMap((piece) => piece.rows)));

const moneyKey = (money) => (money ? `${money.cur} ${money.amt ?? ''}` : '');
// 各单这一边的合计；有缺金额的、币种不同的为 null。
function totalOf(gateways, side) {
  const list = gateways.map((gateway) => gateway[side]);
  return list.every((money) => money && money.amt !== null && money.cur === list[0].cur) ? { cur: list[0].cur, amt: sumAmounts(list.map((money) => money.amt)) } : null;
}
const isEqual = (money, piece, measure) => Boolean(money) && money.amt !== null && money.cur === piece.cur && money.amt === piece[measure];
const isTotal = (gateways, pieces, side, measure) => pieces.every((piece) => piece.cur === pieces[0].cur && piece[measure] !== '') && isEqual(totalOf(gateways, side), { cur: pieces[0].cur, [measure]: sumAmounts(pieces.map((piece) => piece[measure])) }, measure);
const isSameOther = (gateways, side) => gateways.every((gateway) => moneyKey(gateway[otherSide(side)]) === moneyKey(gateways[0][otherSide(side)]));

// —— 说明 ——
const nameOf = (gateways) => `${gateways.slice(0, 3).map(({ no }) => no || '（单号为空）').join('、')}${gateways.length > 3 ? ` 等 ${gateways.length} 张` : ''}`;
const moneyText = (money) => (money ? `${money.cur} ${money.amt ?? '（没有金额）'}` : '（没有这一边）');
function mismatchNote(gateways, pieces, side, measure) {
  const total = totalOf(gateways, side);
  const merged = pieces.every((piece) => piece.cur === pieces[0].cur) ? joinPieces(pieces) : null;
  const used = merged && merged[measure] === '' ? 'amt' : measure; // 有一行手续费认不出的，写发生额
  const flows = `${pieces.flatMap((piece) => piece.rows).length} 行流水${merged ? `${used === 'amt' && merged.fee !== merged.amt ? '的发生额' : ''}合计 ${merged.cur} ${merged[used]}` : ''}`;
  if (!total) return `网关单 ${named(nameOf(gateways))}${gateways.length > 1 ? `有的没有${SIDE_LABELS[side]}金额，或币种不同` : `没有${SIDE_LABELS[side]}金额`}，${flows}，核对不了`;
  const gap = merged && merged.cur === total.cur ? `，差 ${subtractCanonicalDecimals(total.amt, merged[used])}` : '';
  return `网关单 ${nameOf(gateways)}${gateways.length > 3 ? '，合计' : gateways.length > 1 ? ` 共 ${gateways.length} 张，合计` : ''} ${moneyText(total)}，${flows}${gap}`;
}

// —— 这一边互相连着的几张网关单与几个 Piece ——
// 返回 { singles: [{ gateway, alts, measure }], shared: [{ gateways, piece }], choices: [{ gateways, piece }], blocked: [{ pieces, reason, note, open }] }；
// measure：归的时候用的哪种金额，amt 发生额、fee 含手续费；open：对不上的这几个 Piece 还对着哪几张没有归出去的单。
const FOUND = ['singles', 'shared', 'choices'];
const isNothing = (result) => FOUND.every((name) => !result[name].length) && result.blocked.every(({ reason }) => reason === REASON.GATEWAY);
// 先看整组的合计与哪种金额相等，就用哪种；都不等、或那样归还剩下几行的，先用含手续费的归，对不上的每一堆再用发生额归一遍（isRest：这时一张单对一行也要相等）。
function settleGroup(gateways, pieces, side, measures = ['fee', 'amt'], isRest = false) {
  if (gateways.length === 1 && pieces.length === 1 && !isRest) return { singles: [{ gateway: gateways[0], alts: pieces, measure: 'fee' }], shared: [], choices: [], blocked: [] };
  const equal = measures.find((measure) => isTotal(gateways, pieces, side, measure));
  if (equal) { const whole = settle(gateways, pieces, side, equal, true); if (!whole.blocked.length) return whole; }
  const [measure, ...others] = measures;
  const result = settle(gateways, pieces, side, measure, false);
  if (!others.length) return result;
  const blocked = [];
  for (const item of result.blocked) {
    const again = item.open ? settleGroup(item.open, item.pieces, side, others, true) : null;
    if (!again || isNothing(again)) { blocked.push(item); continue; }
    for (const name of FOUND) result[name] = result[name].concat(again[name]);
    for (const one of again.blocked) blocked.push(one);
  }
  return { ...result, blocked };
}
// 用一种金额归一遍。isWhole：整组的合计相等，流水都到齐了，多出来的不是重复，留到下一步合成一笔。
function settle(gateways, pieces, side, measure, isWhole) {
  const result = { singles: [], shared: [], choices: [], blocked: [] };
  const block = (list, reason, note, open = null) => { if (list.length) result.blocked.push({ pieces: list, reason, note, open }); };
  const give = (gateway, alts) => result.singles.push({ gateway, alts, measure });
  const isOf = (gateway, piece) => isEqual(gateway[side], piece, measure);
  const mismatch = (list, own) => block(own, REASON.GATEWAY, mismatchNote(list, own, side, measure), list);
  if (gateways.length === 1) {
    const [gateway] = gateways;
    if (isTotal(gateways, pieces, side, measure)) { give(gateway, [joinPieces(pieces)]); return result; }
    const alts = pieces.filter((piece) => isOf(gateway, piece));
    if (!alts.length) { mismatch(gateways, pieces); return result; }
    give(gateway, alts);
    block(pieces.filter((piece) => !alts.includes(piece)), REASON.REPEAT, `网关单 ${gateway.no} 已有金额相等的流水 ${alts[0].bizId}，这一行多出来`);
    return result;
  }
  // 一笔对几张单。几张都相等、另一边又相同的，先归给单号最小的，配对以前再换（pools）。
  function settleOne(piece, list) {
    if (isTotal(list, [piece], side, measure)) { result.shared.push({ gateways: list, piece }); return; }
    const same = list.filter((gateway) => isOf(gateway, piece));
    if (!same.length) mismatch(list, [piece]);
    else if (same.length === 1 || isSameOther(same, side)) give(same[0], [piece]);
    else if (same.some((gateway) => gateway.transfer)) block([piece], REASON.AMBIGUOUS, `网关单 ${named(nameOf(same))}的金额都等于这一行，${SIDE_LABELS[otherSide(side)]}那一边不同，分不出是哪张`);
    else result.choices.push({ gateways: same, piece });
  }
  if (pieces.length === 1) { settleOne(pieces[0], gateways); return result; }
  // 几张单对几笔流水，只归给自己对着的单。金额相等的先一笔对一张。
  const byKey = new Map(gateways.map((gateway) => [gateway.key, gateway]));
  const facing = new Map(pieces.map((piece) => [piece, piece.keys.map((key) => byKey.get(key)).filter(Boolean).sort(compareGateways)]));
  const same = new Map(pieces.map((piece) => [piece, facing.get(piece).filter((gateway) => isOf(gateway, piece))]));
  const taken = new Set();
  for (const { pieces: own, gateways: equal } of linkedGroups(pieces.filter((piece) => same.get(piece).length), same)) {
    const found = matchMost(own, same);
    const unsure = undecided(own, equal, same, found, side);
    const altsOf = new Map(equal.filter((gateway) => !unsure.has(gateway)).map((gateway) => [gateway, []]));
    for (const [piece, gateway] of found) if (altsOf.has(gateway)) altsOf.get(gateway).push(piece);
    // 多出来的：对着的单都已经对上了，与其中第一张单的那一笔一起，只认一笔。
    if (!isWhole) for (const piece of own) if (!found.has(piece)) altsOf.get(same.get(piece)[0]).push(piece);
    for (const [gateway, alts] of altsOf) if (alts.length) { give(gateway, alts); for (const item of [gateway, ...alts]) taken.add(item); }
  }
  // 剩下的按还对着的单重新分开，各组比各自的合计。
  const rest = pieces.filter((piece) => !taken.has(piece));
  for (const { pieces: own, gateways: open } of linkedGroups(rest, new Map(rest.map((piece) => [piece, facing.get(piece).filter((gateway) => !taken.has(gateway))])))) {
    if (!open.length) block(own, REASON.GATEWAY, `对着的网关单 ${named(nameOf(facing.get(own[0])))}都已有金额相等的流水`);
    else if (own.length === 1 && open.length > 1) settleOne(own[0], open);
    else if (!isTotal(open, own, side, measure)) mismatch(open, own);
    else if (open.length === 1) give(open[0], [joinPieces(own)]); // 只剩一张单的，就是这张单由几行合成一笔
    else result.shared.push({ gateways: open, piece: joinPieces(own) });
  }
  return result;
}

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

// 一头对一头，能改的一种对法；rightsOf：左 → 它对着的几个右。
//   extend(lefts)：给其中还没有对上的一个找到右，占着的依次改去它对着的别的右，已经定下的不动；找不到为 false。对上的左不会因此落空。
//   fix(left, right, lefts)：定下这一对；lefts 里对上的总数因此变少的不定，返回 false（原来已是对上的最多时才能这样判断）。unfix(right)：不再定着，仍对着原来的左。
function createMatching(rightsOf) {
  const [rightOf, leftOf, fixed] = [new Map(), new Map(), new Set()];
  const put = (left, right) => { rightOf.set(left, right); leftOf.set(right, left); };
  function extend(lefts) {
    const [queue, reachedBy] = [lefts.filter((left) => !rightOf.has(left)), new Map()];
    for (const left of queue) {
      for (const right of rightsOf.get(left)) {
        if (reachedBy.has(right) || fixed.has(right)) continue;
        reachedBy.set(right, left);
        if (leftOf.has(right)) { queue.push(leftOf.get(right)); continue; }
        for (let next = right; next;) { const mover = reachedBy.get(next); const before = rightOf.get(mover); put(mover, next); next = before; }
        return true;
      }
    }
    return false;
  }
  function fix(left, right, lefts) {
    const [before, holder] = [rightOf.get(left), leftOf.get(right)];
    if (holder !== left) { if (before) leftOf.delete(before); if (holder) rightOf.delete(holder); put(left, right); }
    fixed.add(right);
    // 它原来有右、那个右原来有别的左时，换过去就少了一对，要能补回来才行。
    if (holder === left || !before || !holder || extend(lefts)) return true;
    fixed.delete(right);
    put(left, before);
    put(holder, right);
    return false;
  }
  return { rightOf, leftOf, put, extend, fix, unfix: (right) => fixed.delete(right) };
}
// 对上的最多：先到先得，再给没有对上的逐个腾。
function matchAny(pieces, gatewaysOf) {
  const matching = createMatching(gatewaysOf);
  for (const piece of pieces) { const gateway = gatewaysOf.get(piece).find((item) => !matching.leftOf.has(item)); if (gateway) matching.put(piece, gateway); }
  const isMoved = pieces.filter((piece) => !matching.rightOf.has(piece) && matching.extend([piece])).length > 0;
  return { ...matching, isMoved };
}
// 一笔对一张，对上的最多：对着的少的先定，再按先后；每一笔取「取了它以后，对上的仍能最多」的第一张（按 gatewaysOf 里的先后）。返回 Map(笔 → 单)。
function matchMost(pieces, gatewaysOf) {
  const list = [...pieces].sort((left, right) => gatewaysOf.get(left).length - gatewaysOf.get(right).length || comparePieces(left, right));
  const matching = matchAny(list, gatewaysOf);
  // 先到先得已经最多的，就是要的结果。
  if (!matching.isMoved || linksOf(list, gatewaysOf) > MAX_LINKS) return matching.rightOf;
  const done = new Set();
  for (const piece of list) {
    const gateway = gatewaysOf.get(piece).find((item) => !done.has(item) && matching.fix(piece, item, list));
    if (gateway) done.add(gateway);
  }
  return matching.rightOf;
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
  const own = new Map(); // 网关单 → { sell: Unit, buy: Unit }，只归给它一张的
  const shared = []; // { side, unit, gateways }
  const loose = []; // 分不出是哪张的：{ side, unit, gateways }
  const settled = []; // 归完的每一组：{ side, gateways, claimed: Map(归给一张单的 Piece → { gateway 归给哪张, measure 用的哪种金额 }) }
  const piecesOf = {}; // 边 → 这一边的全部 Piece

  // 不能配的几行；自己本来就不能自动配的，写它自己的原因。
  function block(pieces, reason, note) {
    const list = pieces.flatMap((piece) => piece.rows);
    for (const row of list) if (row.bad) blocked.push({ rows: [row], reason: row.bad, note: '' });
    const rest = list.filter((row) => !row.bad);
    if (rest.length) blocked.push({ rows: rest, reason, note });
  }
  // 一笔流水。几行合起来的，有一行不能自动配就凑不齐；几行里只认一行的，去掉凑不齐的，其余照用。一行都不剩的为 null。
  function unitOf(side, list) {
    const alts = [];
    for (const piece of [...list].sort(comparePieces)) {
      const bad = piece.rows.find((row) => row.bad);
      if (bad) block([piece], REASON.MERGED, `同一笔里的 ${bad.bizId} ${REASON_LABELS[bad.bad]}，整笔都没有配`); else alts.push(piece);
    }
    return alts.length ? { side, cur: alts[0].cur, amt: alts[0].fee, alts } : null;
  }

  for (const side of SIDES) {
    const mine = rows.filter((row) => row.side === side);
    const bills = groupBills(mine, (row) => (row.merged && row.reconId ? JSON.stringify([row.reconId, row.channelKey, row.cur]) : null));
    const inBill = new Set(bills.flat());
    const pieces = [...bills, ...mine.filter((row) => !inBill.has(row)).map((row) => [row])].map(pieceOf);
    piecesOf[side] = pieces;
    const linked = pieces.filter((piece) => piece.keys.length);
    for (const group of linkedGroups(linked, new Map(linked.map((piece) => [piece, piece.keys.map((key) => gatewayOf.get(key))])))) {
      const result = settleGroup(group.gateways, group.pieces, side);
      const claimed = new Map();
      for (const { pieces: list, reason, note } of result.blocked) block(list, reason, note);
      for (const { gateway, alts, measure } of result.singles) {
        const unit = unitOf(side, alts);
        if (!unit) continue;
        if (!own.has(gateway.key)) own.set(gateway.key, { sell: null, buy: null });
        own.get(gateway.key)[side] = unit;
        for (const piece of unit.alts) claimed.set(piece, { gateway, measure });
      }
      if (group.gateways.length > 1) settled.push({ side, gateways: group.gateways, claimed });
      for (const [target, item] of [...result.shared.map((found) => [shared, found]), ...result.choices.map((found) => [loose, found])]) {
        const unit = unitOf(side, [item.piece]);
        if (unit) target.push({ side, unit, gateways: item.gateways });
      }
    }
  }

  // —— 凑成票 ——
  const tickets = [];
  const unitsOf = (side, unit) => ({ sell: null, buy: null, [side]: unit });
  const makeTicket = (orderList, units, more) => ({ identity: orderList.length === 1 ? orderList[0].key : '', transfer: orderList.length === 1 && orderList[0].transfer,
    orders: orderList, units, keys: [], choices: [], otherCur: '', bounds: { sell: null, buy: null }, bound: null, ...more });
  for (const { side, unit, gateways } of loose) {
    const other = otherSide(side);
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
    const shape = shapeOf(gateway, units);
    if (shape) { tickets.push(makeTicket([gateway], units, shape)); continue; }
    const [side] = SIDES.filter((item) => units[item]);
    block(units[side].alts, REASON.GATEWAY, `网关单 ${gateway.no} 没有${SIDE_LABELS[otherSide(side)]}金额，${SIDE_LABELS[side]}金额 ${moneyText(gateway[side])} 又与流水 ${units[side].cur} ${units[side].amt} 不等`);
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
    const rowCount = [...units.flatMap((unit) => SIDES.map((side) => unit[side]).filter(Boolean)), ...parts.map(({ unit }) => unit)].reduce((count, { alts }) => count + alts.reduce((most, piece) => Math.max(most, piece.rows.length), 0), 0);
    blocks.push({ tickets: blockTickets, shared: parts, isCrowded: gateways.length * rowCount > MAX_TOTAL_SIZE, split: parts.every(({ side, unit, members }) => isEqual(totalOf(members.map((index) => gateways[index]), side), { cur: unit.cur, fee: unit.amt }, 'fee')),
      total: totalTicket(gateways, units, parts, hasFlow) });
  }
  // 没有网关单的：单号、渠道、币种、发生额都相同的几笔只认一笔；其中有对着网关单、又归成了票的，只认那一笔。
  const nameOfPiece = ({ rows: [{ reconId, channelKey }], cur, amt }) => (reconId ? JSON.stringify([reconId, channelKey, cur, amt]) : null);
  const inUse = new Set([...tickets, ...blocks.flatMap((item) => [...item.tickets, ...item.shared.map(({ side, unit }) => ({ units: { [side]: unit } }))])]
    .flatMap(({ units }) => SIDES.flatMap((side) => (units[side] ? units[side].alts : []))).flatMap((piece) => piece.rows));
  for (const side of SIDES) {
    const linkedAs = new Map();
    for (const piece of piecesOf[side].filter((item) => item.keys.length && item.rows.every((row) => inUse.has(row))).sort(comparePieces)) { const name = nameOfPiece(piece); if (name && !linkedAs.has(name)) linkedAs.set(name, piece); }
    const alike = new Map();
    for (const piece of piecesOf[side].filter((item) => !item.keys.length)) { const name = nameOfPiece(piece) || piece; if (alike.has(name)) alike.get(name).push(piece); else alike.set(name, [piece]); }
    for (const [name, alts] of alike) {
      if (linkedAs.has(name)) { block(alts, REASON.REPEAT, `与流水 ${linkedAs.get(name).bizId} 是同一笔，只认有网关单的那一行`); continue; }
      const unit = unitOf(side, alts);
      if (unit) tickets.push(makeTicket([], unitsOf(side, unit), { keys: amountsOf(unit).map((money) => ({ [side]: money, [otherSide(side)]: null, counts: [side] })) }));
    }
  }

  const ticketOf = new Map(tickets.filter((ticket) => ticket.orders.length === 1).map((ticket) => [ticket.orders[0].key, ticket]));
  return { tickets, blocks, pools: settled.flatMap(poolsOf), blocked };

  // 归完的一组里归法不止一种的：Piece 的每一行都对着这张单、金额（归的时候用的那种）又相等，就归得给它；原来归给的那张总是归得给（合并的几行对着的单不同时，会有一行没有对着它）。按归得给连成一组一组，空着的单也在里面。
  // 换的时候整张票的这一边重写，所以归给一张单的几笔要么都在里面、要么都不在：归给共用流水的整组里的单的，连同那几张单都不换。
  function poolsOf({ side, gateways, claimed }) {
    const open = new Set(gateways.filter((gateway) => !inBlock.has(gateway.key)));
    const pieces = [...claimed.keys()].filter((piece) => open.has(claimed.get(piece).gateway));
    const canTake = (piece, gateway) => isEqual(gateway[side], piece, claimed.get(piece).measure) && piece.rows.every((row) => row.orders.includes(gateway.key));
    const fits = new Map(pieces.map((piece) => [piece, piece.keys.map((key) => gatewayOf.get(key)).filter((gateway) => open.has(gateway) && (gateway === claimed.get(piece).gateway || canTake(piece, gateway))).sort(compareGateways)]));
    // 含手续费的金额也都相同才换。
    return linkedGroups(pieces, fits)
      .filter(({ pieces: list }) => list.some((piece) => fits.get(piece).length > 1) && list.every(({ fee }) => fee === list[0].fee) && linksOf(list, fits) <= MAX_LINKS)
      .map(({ pieces: list, gateways: seats }) => ({ side, tickets: seats.map(seatOf), facing: new Map(list.map((piece) => [piece, fits.get(piece).map(seatOf)])) }));
  }
  // 一张网关单的票；两边都没有流水的另给一张空票，两边的 pool 用同一张。
  function seatOf(gateway) {
    if (!ticketOf.has(gateway.key)) ticketOf.set(gateway.key, makeTicket([gateway], { sell: null, buy: null }));
    return ticketOf.get(gateway.key);
  }

  // 按合计找一张平盘单时用的票。标识是几张单合起来的：配上以后由它们共同占着那张平盘单，别的调拨单不能来顶另一边。
  // 里面有只认一行的，先不定是哪一行：各种搭配都给出来，配对时才选。
  function totalTicket(gateways, units, parts, hasFlow) {
    const counts = SIDES.filter((side) => gateways.every((_gateway, index) => hasFlow(index, side)));
    if (!counts.length) return null;
    const key = { counts };
    const totals = { sell: null, buy: null };
    const unitsAt = (side) => [...units.map((unit) => unit[side]).filter(Boolean), ...parts.filter((part) => part.side === side).map(({ unit }) => unit)];
    for (const side of SIDES) {
      if (!counts.includes(side)) { key[side] = totalOf(gateways, side); if (!key[side]) return null; continue; }
      const list = unitsAt(side);
      if (list.some((unit) => unit.cur !== list[0].cur)) return null;
      key[side] = { cur: list[0].cur, amt: sumAmounts(list.map((unit) => unit.amt)) };
      const isMany = list.reduce((count, { alts }) => count * alts.length, 1) > MAX_COMBINATIONS;
      const combinations = list.reduce((made, { alts }) => made.flatMap((chosen) => (isMany ? alts.slice(0, 1) : alts).map((piece) => [...chosen, piece])), [[]]);
      totals[side] = { side, ...key[side], alts: combinations.map(joinPieces).sort(comparePieces) };
    }
    return makeTicket(gateways, totals, { identity: sumIdentity(gateways.map((gateway) => gateway.key)), transfer: false, keys: [key], rest: SIDES.filter((side) => !counts.includes(side)).flatMap(unitsAt) });
  }
}

// 一笔流水的含费金额；几行里只认一行、手续费又不同的有几种。
const moneyOf = ({ cur, amt }) => ({ cur, amt });
const amountsOf = (unit) => [...new Set(unit.alts.map((piece) => piece.fee))].map((amt) => ({ cur: unit.cur, amt }));
// 一张网关单的票要找的平盘单四个值，由单与两边的流水定：{ keys, otherCur }。另一边只知道币种的，自己这边至少要与网关单相等，否则没有东西能证明是它，为 null。
function shapeOf(gateway, units) {
  const has = SIDES.filter((side) => units[side]);
  const known = (side) => Boolean(gateway[side]) && gateway[side].amt !== null;
  if (!has.length) return { keys: [], otherCur: '' };
  if (has.length === 2) {
    const [sells, buys] = SIDES.map((side) => amountsOf(units[side]));
    return { otherCur: '', keys: [...sells.flatMap((sell) => buys.map((buy) => ({ sell, buy, counts: [...SIDES] }))),
      ...(known('buy') ? sells.map((sell) => ({ sell, buy: moneyOf(gateway.buy), counts: ['sell'] })) : []),
      ...(known('sell') ? buys.map((buy) => ({ sell: moneyOf(gateway.sell), buy, counts: ['buy'] })) : [])] };
  }
  const [side] = has;
  const other = otherSide(side);
  const keysWith = (money) => amountsOf(units[side]).map((own) => ({ [side]: own, [other]: money, counts: [side] }));
  if (known(other)) return { otherCur: '', keys: keysWith(moneyOf(gateway[other])) };
  const [first] = units[side].alts;
  return isEqual(gateway[side], first, 'fee') || isEqual(gateway[side], first, 'amt') ? { otherCur: gateway[other] ? gateway[other].cur : '', keys: keysWith(null) } : null;
}
// 换着归（pools.js）以后，这几张票可能要找的四个值：能归到流水的各边都归到了的样子，已经包住只归到一边的。分批、找平盘单时要一起看。返回 [{ ticket, keys }]。
function seatsOf(pools) {
  const unitsAt = new Map();
  for (const { side, tickets, facing } of pools) { const unit = unitWith(side, facing.keys()); for (const ticket of tickets) unitsAt.set(ticket, { ...(unitsAt.get(ticket) || ticket.units), [side]: unit }); }
  return [...unitsAt].map(([ticket, units]) => ({ ticket, keys: shapeOf(ticket.orders[0], units).keys }));
}
// 一个 pool 里各笔的含费金额都相同，拿哪一笔当这一边的都一样。
function unitWith(side, pieces) { const [piece] = pieces; return { side, cur: piece.cur, amt: piece.fee, alts: [piece] }; }
// 只有一边有流水的调拨单，另一边以前的批次里配过的，只能配给那一张（bound：平盘单 id，-1 为那张这次不在，null 没有限制）。sides：这张票有流水的边。
function bindTicket(ticket, sides = SIDES.filter((side) => ticket.units[side])) {
  ticket.bound = sides.length === 1 ? ticket.bounds[sides[0]] : null;
  ticket.boundNote = ticket.bound === null || !ticket.boundNotes ? undefined : ticket.boundNotes[sides[0]];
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
  list.sort((left, right) => compareText(left.bill, right.bill) || compareText(left.bizId, right.bizId) || compareText(left.ticket.identity, right.ticket.identity) || compareText(left.ticket.orders[0]?.key ?? '', right.ticket.orders[0]?.key ?? ''));
  list.forEach(({ ticket }, index) => { ticket.id = start + index; });
  for (const item of blocks) item.id = item.tickets.reduce((first, { id }) => Math.min(first, id), Infinity);
  return start + list.length;
}

module.exports = { bundle, createMatching, matchAny, matchMost, shapeOf, seatsOf, unitWith, bindTicket, numberTickets, comparePieces };
