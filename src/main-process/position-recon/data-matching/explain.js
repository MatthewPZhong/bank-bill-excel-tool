'use strict';

// 平盘对账数据匹配·没有配上的逐个查原因（在后台线程运行，spec §4.10）：没有配上的流水（open_units，一笔一条）与平盘单的一边，到对方里找最接近的写进说明。
// 只写原因与说明，不改配对。查表在 gap-tables.js，字段规则指到谁在 rule-targets.js，文字在 backend 的 reasons.js。
const { SIDES, SIDE_LABELS, otherSide, KIND, REASON, REASON_LABELS } = require('../../../backend/position-recon/data-matching/definitions');
const { listNames, named, moneyText, pickReason, blockingReason, unsettled, differenceOf, amountReason } = require('../../../backend/position-recon/data-matching/reasons');
const { sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { subtractCanonicalDecimals, compareCanonicalDecimals } = require('../../financial-decimal');
const { IDLE, LIMIT, TRANSFER, SCRATCH_DDL, isSame, cached, fillTables, createReader, createLookups } = require('./gap-tables');
const { createRuleTargets } = require('./rule-targets');
const { fourKey } = require('./pairing');

const CHECK_EVERY = 1000;
// 共用流水的几张单里，四个值相同的超过这么多张，就不逐张对着平盘单看了。
const MAX_ALIKE = 20;
const isTransfer = (identity) => identity.startsWith(TRANSFER);
// 按合计配的，标识里是几张单号连在一起。
const partsOf = (identity) => identity.slice(TRANSFER.length).split('+').map((no) => `${TRANSFER}${no}`);
const transferNames = (transfers) => named(listNames(transfers.map((identity) => identity.slice(TRANSFER.length))));
const lidsOf = (flows) => [...new Set(flows.map(({ lid }) => lid).filter((lid) => lid !== null))];
// 字段规则不让这一笔配给这张平盘单的，写原因；没有规则、或指到的就是它的为空。
function ruledText({ reader, rules }, flows, order, side) {
  const lids = lidsOf(flows);
  if (!lids.length) return '';
  if (flows.some(({ lid }) => lid === null)) return '一笔里只有几行有字段规则指到平盘单，不能一起配';
  if (lids.every((lid) => rules.isPointing(lid, order.n))) return '';
  const { list, total } = rules.ordersOf(lids, { ch: order.ch, side, ...order[side], others: [] });
  return list.length ? `字段规则指到的是${listNames(list.map((n) => reader.orderAt(n).name), total)}，不改配别的` : '一笔里的几行没有找到都指到的平盘单，不能一起配';
}
const ruleText = (rules, lids) => `字段规则第 ${[...new Set(lids.map((lid) => rules.ruleOf(lid).index + 1))].sort((left, right) => left - right).join('、')} 组`;
const othersText = (unit) => [...unit.others, ...unit.choices].map(moneyText).join(' 或 ') || unit.otherCur;
// 几张单共用流水的，四个值是 money 的是哪一张，或是按合计找的；没有的为 undefined。money：{ [边]: 币种金额 }。
function partOf({ reader }, unit, money, side) {
  const { parts, total } = reader.blockAt(unit.block);
  const isOf = (item) => item.rows[side].includes(unit.rows[0]) && SIDES.every((key) => isSame(item[key], money[key]));
  return parts.find(isOf) || (total && isOf(total) ? { no: `${named(listNames(parts.map(({ no }) => no)))}的合计`, identity: total.identity, isTotal: true } : undefined);
}
// 几张单共用流水时，比的是网关单上的金额，不是流水自己的，名字写成网关单的。
function nameAs(context, unit, money, side) {
  if (unit.block === null || isSame(unit, money[side])) return unit.name;
  const part = partOf(context, unit, money, side);
  return part ? `网关单 ${part.no}${part.isTotal ? '' : `（${named(unit.name)}由几张单共用）`}` : unit.name;
}
// 差额正好是手续费的在前，其次差得少的；比不出差额的最后。
const byDifference = (left, right) => Number(right.reason === REASON.FEE) - Number(left.reason === REASON.FEE) || Number(left.size === null) - Number(right.size === null) || (left.size === null ? 0 : compareCanonicalDecimals(left.size, right.size));

// —— 金额相同的：卡在哪里 ——
// 平盘单的另一边由 holders 这几张网关单占着，这张网关单就配不了它（与 match.js 的 canShare 一致）。
const isShutOut = (holders, identity) => holders.length > 0 && identity !== '' && (isTransfer(identity) ? !holders.includes(identity) && !partsOf(identity).every((key) => holders.includes(key)) : holders.some(isTransfer));
// 只比得了一边的，平盘单要先留给谁：四个值都相同、还没有配上的流水，或第②步还没确认的；待确认的在另一边、这一边没有可点名的，只说留着（isWaited）。
function rivalsOf(context, piece, order, side) {
  const { reader, lookups } = context;
  const [own, that] = [order[side], order[otherSide(side)]];
  const ids = new Set(piece.flows.map(({ id }) => id));
  const lists = [lookups.targets(order.n, side), lookups.unitsOfFour(order.ch, side, own, that)];
  const units = [...new Set(lists.flat())].map((id) => reader.unitAt(id)).filter(({ flows }) => !flows.some(({ id }) => ids.has(id)));
  const { items, isCut } = lookups.idle(IDLE.PENDING, order.ch, side, own, that, true);
  const waiting = items.map((item) => { const text = `第②步待确认的流水 ${reader.idleAt(item).name}`; return item.via === '' ? text : `网关单 ${item.via}（${text}）`; });
  const isWaited = that.amt !== null && lookups.isShadowed(fourKey(order.ch, order.sell, order.buy), side);
  // 本来就配不了这张平盘单的不点名：另一边由别的网关单占着、字段规则不让配、人工取消过。一个都不剩的，是留了以后才被占用的，照样写。
  const holders = reader.holdersOf(order.seq, otherSide(side));
  const isAble = (unit) => !isShutOut(holders, unit.block === null ? unit.identity : partOf(context, unit, order, side)?.identity ?? '') && !reader.isVetoed(order.n, unit.flows)
    && (lidsOf(unit.flows).length ? ruledText(context, unit.flows, order, side) === '' : !reader.isPointed(order.seq, side));
  const able = units.filter(isAble);
  const names = [...(able.length || waiting.length || isWaited ? able : units).map((unit) => nameAs(context, unit, order, side)), ...waiting];
  return { rivals: listNames(names, isCut || lists.some((list) => list.length === LIMIT) ? null : 0), isWaited: !names.length && isWaited };
}
// 同一张网关单另一边的那一笔；没有流水、已经配上的为 null。
function partnerOf({ reader }, { partner }) { const id = partner === null ? null : reader.unitOf(partner); return id === null ? null : reader.unitAt(id); }
// 一笔流水与平盘单的一边金额相同，卡在哪里。name：说的是对方谁（流水那头写平盘单，平盘单那头写流水）。返回 { found, gap }，查不出的 found 为 null。
//   piece：flows；identity 网关单；others、choices 另一边的币种金额，otherCur 另一边只知道币种；order、bound（boundNote）另一边已经配给了哪张平盘单；partner 同一张网关单另一边的一行流水。anyDate：不看日期范围。
function judge(context, piece, order, side, name, anyDate = false) {
  const { reader, rules } = context;
  const other = otherSide(side);
  const lids = lidsOf(piece.flows);
  const ruled = ruledText(context, piece.flows, order, side);
  const isAimed = lids.length > 0 && ruled === '';
  const isOneSided = !piece.others.length && !piece.choices.length;
  const holders = reader.holdersOf(order.seq, other);
  const transfers = holders.filter(isTransfer);
  const isHeld = isShutOut(holders, piece.identity);
  const { gap, inRange, out } = reader.datesOf(piece.flows, order, side, isAimed ? ({ lid }) => rules.ruleOf(lid) : null);
  const state = {
    bad: order.bad, otherCur: isOneSided && piece.otherCur !== '' && piece.otherCur !== order[other].cur ? { order: order[other].cur, gateway: piece.otherCur } : null,
    elsewhere: piece.order !== null && piece.order !== order.n ? `它那张网关单的另一边已经配给${reader.orderAt(piece.order).name}` : piece.bound !== null && piece.bound !== order.n ? piece.boundNote : '',
    ruled,
    taken: reader.flowsOn(order.seq, side), closed: reader.isClosed(order.seq, side), vetoed: reader.isVetoed(order.n, piece.flows),
    holder: isHeld ? (transfers.length ? `调拨单 ${transferNames(transfers)}` : '别的网关单') : '', pointed: !lids.length && reader.isPointed(order.seq, side), ...(isOneSided ? rivalsOf(context, piece, order, side) : { rivals: '', isWaited: false }),
    // 前面都没有卡住的，就是候选里的一张；候选太多、没有逐张记下的也是。
    unclear: Boolean(piece.unclear && (piece.unclear.includes(order.n) || piece.unclearTotal > piece.unclear.length))
  };
  const isOrder = name === order.name;
  const found = blockingReason({ name, isOrder, side, gap, inRange: inRange || anyDate, out, isRule: isAimed, state });
  if (found) return { found, gap };
  // 调拨单两边都有流水、都没有配上的，要两边都配得了同一张平盘单；另一边只是超出日期范围的不碍事，金额不同的只看它的字段规则指到谁。
  const partner = partnerOf(context, piece);
  const away = partner && !isSame(partner, order[other]) ? ruledText(context, partner.flows, order, other) : '';
  const theirs = partner && isSame(partner, order[other]) ? judge(context, { ...partner, partner: null }, order, other, isOrder ? name : partner.name, true).found : away && { reason: REASON.TAKEN, note: away };
  return { found: theirs ? { ...theirs, note: `${named(name)}的币种金额相同，但同一张网关单的${named(partner.name)}要一起配：${theirs.note}` } : null, gap };
}
function judgeSame(context, piece, order, side, name) {
  const { found, gap } = judge(context, piece, order, side, name);
  return found || unsettled({ name, gap });
}
// —— 金额不同的：差在哪里 ——
// 流水那头：这张平盘单与它哪里不同。
function mismatchOf({ reader }, unit, order, side) {
  const [theirs, label] = [order[side], SIDE_LABELS[side]];
  if (isSame(theirs, unit)) return { reason: REASON.AMOUNT, size: '0', note: `${order.name} 的${label}相同，但${SIDE_LABELS[otherSide(side)]}是 ${moneyText(order[otherSide(side)])}，这笔流水对着的是 ${othersText(unit)}` };
  const note = `${order.name} 的${label}是 ${moneyText(theirs)}，与流水 ${moneyText(unit)} 不同`;
  if (theirs.cur !== unit.cur || theirs.amt === null) return { reason: REASON.AMOUNT, size: null, note };
  const { reason, size, text } = differenceOf(unit, theirs, reader.feesOf(unit));
  return { reason, size, note: `${note}，${text}` };
}
// 平盘单那头：这笔流水与它哪里不同。
function mismatchWith({ reader }, unit, order, side) {
  const own = order[side];
  const note = `${named(unit.name)}是 ${moneyText(unit)}，与平盘单的${SIDE_LABELS[side]} ${moneyText(own)} 不同`;
  if (isSame(own, unit)) return { reason: REASON.AMOUNT, size: '0', note: `${named(unit.name)}的${SIDE_LABELS[side]}相同，但它对着的${SIDE_LABELS[otherSide(side)]}是 ${othersText(unit)}` };
  if (own.cur !== unit.cur || own.amt === null) return { reason: REASON.AMOUNT, size: null, note };
  const { reason, size, text } = differenceOf(own, unit, reader.feesOf(unit));
  return { reason, size, note: `${note}，${text}` };
}

// —— 共用流水的几张单 ——
// 几张单各要一张不同的平盘单：最多配得上几张就配几张，还剩哪一张（下标），都配得上的为 -1。canUse[i]：第 i 张配得上哪几张平盘单。
function leftOver(canUse) {
  const usedBy = new Map();
  const place = (index, tried) => canUse[index].some((n) => { if (tried.has(n)) return false; tried.add(n); if (usedBy.has(n) && !place(usedBy.get(n), tried)) return false; usedBy.set(n, index); return true; });
  return canUse.findIndex((_list, index) => !place(index, new Set()));
}
// 这一组为什么没有整组配上。names 各张单；text 说明；order 说的是哪张平盘单（rank），不是说某一张的为 null；flowReason 写给流水的原因，字段规则指到了平盘单的，一律算指到的没配成。
function explainBlock(context, id) {
  const found = findBlock(context, id);
  const { reader } = context;
  const { parts, order } = reader.blockAt(id);
  const isRuled = found.reason !== REASON.PRIOR && order === null && parts.some(({ rows }) => SIDES.some((side) => rows[side].some((flow) => reader.flowAt(flow).lid !== null)));
  return { ...found, flowReason: isRuled ? REASON.RULE : found.reason };
}
function findBlock(context, id) {
  const { reader, lookups } = context;
  const { ch, parts, uneven, total, order } = reader.blockAt(id);
  const names = listNames(parts.map(({ no }) => no));
  const dead = parts.find(({ bound }) => bound === -1);
  if (dead) return { names, reason: REASON.PRIOR, order: null, text: dead.boundNote };
  if (order !== null) {
    const side = SIDES.find((item) => !total.rows[item].length);
    return { names, reason: REASON.NONE, order, text: `已经按合计配给${reader.orderAt(order).name}，${SIDE_LABELS[side]}那边 ${named(listNames(parts.filter(({ rows }) => !rows[side].length).map(({ no }) => no)))}还没有流水` };
  }
  const sideOf = ({ rows }) => SIDES.find((side) => rows[side].length);
  const ordersOf = (part, more = 0) => (part.bound !== null ? [part.bound] : lookups.four(ch, sideOf(part), part[sideOf(part)], part[otherSide(sideOf(part))], more));
  const pieceOf = (part, side) => ({ flows: part.rows[side].map((flow) => reader.flowAt(flow)), identity: part.identity, others: [part[otherSide(side)]], choices: [], otherCur: '', order: null, bound: part.bound ?? null, boundNote: part.boundNote, partner: null });
  // 一张单与一张平盘单：各边都没有卡住的为 null。
  const judgePart = (part, n) => { const target = reader.orderAt(n); const found = pickReason(SIDES.filter((side) => part.rows[side].length).map((side) => judge(context, pieceOf(part, side), target, side, target.name).found)); return found && { ...found, order: n }; };
  const four = ({ sell, buy }) => `${SIDE_LABELS.sell} ${moneyText(sell)}、${SIDE_LABELS.buy} ${moneyText(buy)}`;
  const alike = [...parts.reduce((map, part) => { const key = part.bound !== null ? `#${part.bound}` : four(part); return map.set(key, [...(map.get(key) || []), part]); }, new Map()).values()];
  const absent = alike.find(([part]) => !ordersOf(part).length)?.[0];
  const short = alike.find((list) => list[0].bound === null && list.length > 1 && lookups.count(ch, 'sell', list[0].sell, list[0].buy) < list.length);
  let why = null;
  if (absent) why = { reason: REASON.NONE, text: `${absent.no} 没有${four(absent)} 的平盘单` };
  else if (short) why = { reason: REASON.NONE, text: `${named(listNames(short.map(({ no }) => no)))}都是${four(short[0])}，这样的平盘单不够 ${short.length} 张` };
  else if (uneven) {
    const { side, nos, cur, amt, gross, sum } = uneven;
    const { reason, text } = sum === null ? { reason: REASON.AMOUNT, text: '币种不同，合计不了' } : differenceOf({ cur, amt }, { cur, amt: sum }, [subtractCanonicalDecimals(amt, gross)]);
    why = { reason, text: `${named(listNames(nos))}的${SIDE_LABELS[side]}合计 ${sum === null ? '' : moneyText({ cur, amt: sum })}，与流水 ${moneyText({ cur, amt })} ${text}` };
  }
  if (!why) {
    // 有的单有流水被字段规则指到，就要每张单都有。
    const isRuled = ({ rows }) => SIDES.some((side) => rows[side].some((flow) => reader.flowAt(flow).lid !== null));
    const rest = parts.filter((part) => !isRuled(part));
    if (rest.length && rest.length < parts.length) return { names, reason: REASON.RULE, order: null, text: `${named(listNames(rest.map(({ no }) => no)))}没有流水被字段规则指到，每张单都要有才能一起配` };
    const found = pickReason(alike.filter(({ length }) => length <= MAX_ALIKE).map((list) => {
      const judged = list.map((part) => ordersOf(part, list.length).map((n) => ({ n, found: judgePart(part, n) })));
      const index = leftOver(judged.map((items) => items.filter((item) => !item.found).map(({ n }) => n)));
      const why = index < 0 ? null : pickReason(judged[index].map((item) => item.found));
      return why && { ...why, note: `${list[index].no} ${why.note.startsWith('平盘单') ? '对着的' : ''}${why.note}` };
    }));
    return found ? { names, reason: found.reason, order: found.order, text: found.note } : { names, reason: REASON.TAKEN, order: null, text: '各张单都有平盘单，这次没有全部配上' };
  }
  // 拆不开的按合计找一张。
  const targets = total ? ordersOf({ ...total, bound: null }) : [];
  // 没到齐那一边已有的流水，字段规则指到了别的平盘单。
  const awayFrom = (n) => total.rest.map(({ side, rows }) => { const flows = rows.map((flow) => reader.flowAt(flow)); const away = ruledText(context, flows, reader.orderAt(n), side); return away && { reason: REASON.RULE, order: n, note: `${reader.orderAt(n).name} 的币种金额相同，但同一组的流水 ${flows[0].bizId}，${away}` }; }).find(Boolean);
  const found = pickReason(targets.map((n) => judgePart({ ...total, bound: null }, n) || awayFrom(n) || { ...unsettled({ name: reader.orderAt(n).name, gap: judge(context, pieceOf(total, sideOf(total)), reader.orderAt(n), sideOf(total), '').gap }), order: n }));
  if (found) return { names, reason: found.reason, order: found.order, text: `${why.text}；按合计找的${found.note}` };
  return { names, reason: why.reason, order: null, text: `${why.text}${total ? `；也没有合计${four(total)} 的平盘单` : ''}` };
}

// —— 流水 ——
function explainRuled(context, unit) {
  const { reader, rules } = context;
  const { ch, side, others, flows } = unit;
  const lids = lidsOf(flows);
  const at = ruleText(rules, lids);
  if (flows.some(({ lid }) => lid === null)) return { reason: REASON.RULE, note: `${at}只指到了一笔里的几行，另外几行没有指到平盘单，不能一起配` };
  const { list, total } = rules.ordersOf(lids, { ch, side, cur: unit.cur, amt: unit.amt, others });
  if (!list.length) return { reason: REASON.RULE, note: `${at}：一笔里的几行${total === 0 ? '没有共同指到的平盘单' : '各指到很多张平盘单，没有找到共同的那张'}` };
  const targets = list.map((n) => reader.orderAt(n));
  const isAlike = (order) => isSame(order[side], unit) && (!others.length || others.some((item) => isSame(item, order[otherSide(side)])));
  const found = pickReason(targets.filter(isAlike).map((order) => judgeSame(context, unit, order, side, order.name))) || targets.map((order) => mismatchOf(context, unit, order, side)).sort(byDifference)[0];
  return { reason: REASON.RULE, note: `${at}指到${listNames(targets.map(({ name }) => name), total)}：${found.note}` };
}

// 另一边相同、这一边差一点的平盘单。只比得了一边的，只看等于发生额的（差的是手续费）。
function nearestOrder({ reader, lookups }, unit) {
  const { ch, side, others } = unit;
  const fees = reader.feesOf(unit).filter((fee) => fee !== '0');
  const shifted = (fee) => [sumAmounts([unit.amt, fee]), subtractCanonicalDecimals(unit.amt, fee)].map((amt) => ({ cur: unit.cur, amt }));
  const found = others.length ? others.flatMap((other) => [...fees.flatMap(shifted).flatMap((money) => lookups.four(ch, side, money, other)), ...lookups.nearOrders(ch, side, unit, other)])
    : unit.gross === unit.amt ? [] : lookups.one(ch, side, { cur: unit.cur, amt: unit.gross }, unit.otherCur);
  const orders = [...new Set(found)].map((n) => reader.orderAt(n)).filter((order) => order[side].amt !== unit.amt && (others.length || unit.otherCur === '' || order[otherSide(side)].cur === unit.otherCur));
  const [nearest] = orders.map((order) => ({ order, taken: reader.flowsOn(order.seq, side), ...amountReason({ name: order.name, side, own: unit, theirs: order[side], fees }) }))
    .sort((left, right) => byDifference({ ...left, size: '0' }, { ...right, size: '0' }) || Number(left.taken !== '' || left.order.bad !== '') - Number(right.taken !== '' || right.order.bad !== '') || byDifference(left, right));
  if (!nearest) return null;
  const { order, taken, reason, note } = nearest;
  return { reason, note: `${note}${order.bad ? `，它不能自动配：${REASON_LABELS[order.bad]}` : taken ? `，它已经配给${taken}` : ''}` };
}

function explainUnit(context, unit) {
  const { reader, lookups } = context;
  const { ch, side, others, choices } = unit;
  const [label, otherLabel] = [SIDE_LABELS[side], SIDE_LABELS[otherSide(side)]];
  if (unit.block !== null) { const { names, flowReason, text } = context.blockAt(unit.block); return { reason: flowReason, note: `网关单 ${named(names)}共用流水，要整组都配上：${text}` }; }
  if (unit.bound === -1) return { reason: REASON.PRIOR, note: unit.boundNote };
  if (lidsOf(unit.flows).length) return explainRuled(context, unit);
  const partner = partnerOf(context, unit);
  if (partner && lidsOf(partner.flows).length) return { reason: REASON.RULE, note: `同一张网关单的${named(partner.name)}要一起配。${explainRuled(context, partner).note}` };
  const judged = (order) => judgeSame(context, unit, order, side, order.name);
  // 同一张网关单的另一边已经配给了一张平盘单（这次配的，或以前的批次配的）：只看那一张。
  const only = unit.order ?? unit.bound;
  if (only !== null) {
    const order = reader.orderAt(only);
    const { reason, note } = isSame(order[side], unit) ? judged(order) : mismatchOf(context, unit, order, side);
    return { reason, note: `${unit.order === null ? unit.boundNote : `另一边配给了${order.name}`}。${note}` };
  }
  if (choices.length) {
    const targets = choices.flatMap((other) => lookups.four(ch, side, unit, other));
    return { reason: REASON.AMBIGUOUS, note: `有 ${choices.length} 种另一边的金额，分不出是哪张网关单${targets.length ? `，币种金额相同的有${listNames(targets.map((n) => reader.orderAt(n).name), choices.reduce((sum, other) => sum + lookups.count(ch, side, unit, other), 0))}` : ''}` };
  }
  if (unit.unclear.length) return { reason: REASON.ONE_SIDE, note: `没有网关单能给出另一边的金额，只比得了${label}；${named(listNames(unit.unclear.map((n) => reader.orderAt(n).name), unit.unclearTotal))}的另一边各不相同，流水又不够每张都配上` };
  const same = pickReason((others.length ? others.flatMap((other) => lookups.four(ch, side, unit, other)) : lookups.one(ch, side, unit, unit.otherCur)).map((n) => judged(reader.orderAt(n))));
  if (same && ![REASON.NONE, REASON.AMOUNT].includes(same.reason)) return same;
  const gone = same ? [] : [...Map.groupBy((others.length ? others : [{ cur: unit.otherCur, amt: '' }]).flatMap((other) => lookups.doneOrders(ch, side, unit, other)), ({ kind }) => kind)];
  const alike = same || (gone.length ? { reason: REASON.NONE, note: `币种金额相同的有${gone.map(([kind, rows]) => `平盘单 ${listNames(rows.map(({ name }) => name), rows[0].total)}，${DONE_TEXTS[kind]}`).join('；')}` } : null);
  // 金额不同：先看另一边相同、这一边差一点的，再看这一边相同、另一边不同的。另有金额相同、只是不能自动配或已经处理掉的，写在后面。
  const [half] = others.length ? lookups.one(ch, side, unit, '').map((n) => reader.orderAt(n)).filter((order) => !others.some((other) => isSame(other, order[otherSide(side)]))) : [];
  const nearest = nearestOrder(context, unit) || (half ? mismatchOf(context, unit, half, side) : null);
  if (nearest) return { reason: nearest.reason, note: [nearest, alike].filter(Boolean).map(({ note }) => note).join('；') };
  if (alike) return alike;
  const other = othersText(unit);
  return { reason: REASON.NONE, note: `没有${label} ${moneyText(unit)}${other ? `、${otherLabel} ${other}` : ''} 的平盘单` };
}

// —— 平盘单的一边 ——
// 第①步已经处理掉、不参加匹配的。
const DONE_TEXTS = Object.freeze({ [KIND.WRITTEN_OFF]: '第①步已经销账', [KIND.PROCESSED]: '第①步的全量表里以前已经处理过' });
// 不参加配对的流水，按原因分开写：F1、F2，不能自动配：手续费认不出；F3，第①步已经销账；……。items：[{ name, reason, via, flow }]；isCut：没有取全。
function stuckText(items, isCut = false) {
  const groups = new Map();
  const total = isCut ? null : 0;
  for (const { name, reason, via = '', flow } of items) {
    const why = DONE_TEXTS[flow.kind] || `不能自动配：${REASON_LABELS[reason]}`;
    const key = `${via === '' ? '' : 1} ${why}`;
    if (!groups.has(key)) groups.set(key, { why, names: [], nos: [] });
    groups.get(key).names.push(name);
    if (via !== '') groups.get(key).nos.push(via);
  }
  return [...groups.values()].map(({ why, names, nos }) => `${nos.length ? `网关单 ${listNames(nos, total)}，它的` : ''}流水 ${listNames(names, total)}，${why}`).join('；');
}
const pendingText = ({ bizId }) => `流水 ${bizId}，第②步还没有确认资金性质`;
// 第②步待确认的流水：自己的金额就相同的，与只是对着的网关单相同的（写明流水自己的金额），分开写。
function waitingText(items, isCut) {
  const total = isCut ? null : 0;
  const [own, linked] = [items.filter(({ via }) => via === ''), items.filter(({ via }) => via !== '')];
  const texts = [own.length ? `${named(listNames(own.map(({ name }) => name), total))}与它相同` : '',
    linked.length ? `${listNames(linked.map(({ name, flow }) => `${name}（${moneyText({ cur: flow.cur, amt: flow.fee || flow.amt })}）`), total)}，对着的网关单 ${named(listNames(linked.map(({ via }) => via), total))}与它相同` : ''];
  return texts.filter(Boolean).map((text) => `第②步还没确认资金性质的流水 ${text}`).join('；');
}
// 另一边由调拨单配着：它们在这一边的流水呢。
function missingText({ reader, lookups }, order, side, transfers) {
  const flows = [...new Set(transfers.flatMap((identity) => [identity, ...partsOf(identity)]))].flatMap((key) => lookups.linked(key, side, order.ch));
  const items = [...new Set(flows)].map((id) => reader.idleAt({ id })).map((item) => ({ ...item, taken: reader.ordersOn(item.flow.id), isOpen: reader.unitOf(item.flow.id) !== null }));
  const texts = [stuckText(items.filter(({ reason, isOpen, flow }) => DONE_TEXTS[flow.kind] || (reason && !isOpen))), ...items.filter(({ isOpen }) => isOpen).map(({ flow, note }) => `流水 ${flow.bizId}，没有配上：${note}`),
    ...items.filter(({ taken }) => taken).map(({ flow, taken }) => `流水 ${flow.bizId}，已经配给${taken}`), ...items.filter(({ flow }) => flow.kind === KIND.PENDING).map(({ flow }) => pendingText(flow))].filter(Boolean);
  return `调拨单 ${transferNames(transfers)}的${SIDE_LABELS[side]}那边${texts.length ? `是${texts.join('；')}` : '没有流水'}`;
}
function explainPointed(context, order, side) {
  const { reader, rules } = context;
  const { list, total } = rules.flowsOf(order.seq, { ch: order.ch, side, cur: order[side].cur, amt: order[side].amt ?? '' });
  const items = list.map((id) => {
    const flow = reader.flowAt(id);
    const unitId = reader.unitOf(id);
    if (unitId !== null) {
      const unit = reader.unitAt(unitId);
      if (unit.block !== null) { const { names, text } = context.blockAt(unit.block); return { flow, reason: REASON.NONE, isAlike: true, note: `${unit.name}（网关单 ${named(names)}共用流水，要整组都配上：${text}）` }; }
      const isAlike = isSame(unit, order[side]) && (!unit.others.length || unit.others.some((item) => isSame(item, order[otherSide(side)])));
      return { flow, isAlike, ...(isAlike ? judgeSame(context, unit, order, side, unit.name) : mismatchWith(context, unit, order, side)) };
    }
    const isAlike = flow.cur === order[side].cur && (flow.fee || flow.amt) === order[side].amt;
    const [taken, idle] = [reader.ordersOn(id), reader.idleAt({ id })];
    return { flow, isAlike, reason: REASON.NONE, size: null, note: `流水 ${flow.bizId} ${taken ? `已经配给${taken}` : idle.reason === REASON.PRIOR ? `在${idle.note}` : `不能自动配：${REASON_LABELS[idle.reason]}`}` };
  });
  const found = pickReason(items.filter(({ isAlike }) => isAlike)) || [...items].sort(byDifference)[0];
  return { reason: REASON.RULE, note: `${ruleText(rules, lidsOf(items.map(({ flow }) => flow)))}有流水 ${named(listNames(items.map(({ flow }) => flow.bizId), total))}指到它：${found.note}` };
}
function explainOrder(context, n, side) {
  const { reader, rules, lookups } = context;
  const order = reader.orderAt(n);
  const { ch } = order;
  const [own, other] = [order[side], order[otherSide(side)]];
  const [label, otherLabel] = [SIDE_LABELS[side], SIDE_LABELS[otherSide(side)]];
  if (rules !== null && reader.isPointed(order.seq, side)) return explainPointed(context, order, side);
  function judged(unit) {
    if (unit.block !== null) {
      const found = context.blockAt(unit.block);
      if (found.order === n && found.reason === REASON.NONE) return { reason: REASON.NONE, note: `网关单 ${named(found.names)}共用流水，${found.text}` };
      const part = partOf(context, unit, order, side);
      return { reason: found.order === n ? found.reason : REASON.NONE, note: `对得上的有${unit.name}（网关单 ${part ? part.no : found.names}），但 ${named(found.names)}共用流水，要整组都配上：${found.text}` };
    }
    if (unit.choices.length) return { reason: REASON.AMBIGUOUS, note: `${named(unit.name)}的币种金额相同，但它对着几张网关单，分不出是哪张` };
    return judgeSame(context, unit, order, side, unit.name);
  }
  // 另一边已经配上：同一张网关单在这一边没有配上的流水。
  const targeted = lookups.targets(n, side).map((id) => reader.unitAt(id));
  if (targeted.length) { const { reason, note } = pickReason(targeted.map((unit) => (unit.block !== null || isSame(unit, own) ? judged(unit) : mismatchWith(context, unit, order, side)))); return { reason, note }; }
  // 币种金额相同的：没有配上的；这次配给了别的平盘单的；以前的批次配走、日期也合适的。
  const units = lookups.units(ch, side, own, other).map((id) => reader.unitAt(id));
  const takenBy = lookups.takenAlike(ch, side, own, other).map((item) => reader.orderAt(item)).filter(({ seq }) => reader.couldBe(seq, side, other.cur))
    .map((matched) => ({ reason: REASON.TAKEN, note: `币种金额相同的${named(reader.flowsOn(matched.seq, side))}配给了${matched.name}` }));
  const idle = (kind) => { const { items, isCut } = lookups.idle(kind, ch, side, own, other); return { isCut, items: items.map((item) => ({ ...item, ...reader.idleAt(item) })) }; };
  // 相同的是流水自己的金额，还是它对着的网关单的。
  const sameAs = ({ via, name }, rest) => ({ reason: REASON.TAKEN, note: via === '' ? `${named(`流水 ${name}`)}的币种金额相同，但它${rest}` : `网关单 ${via} 的币种金额相同，但它的${named(`流水 ${name}`)}${rest}` });
  const [prior, blockedBy, pending, odd, done] = [IDLE.PRIOR, IDLE.BLOCKED, IDLE.PENDING, IDLE.TAKEN, IDLE.DONE].map(idle);
  const [used, late] = [[], []];
  for (const item of prior.items) (reader.datesOf(item.flows, order, side).inRange ? used : late).push(item);
  const same = pickReason([...units.map(judged), ...takenBy, ...odd.items.map((item) => sameAs(item, `配给了${reader.ordersOn(item.id, item.isBill)}`)), ...used.map((item) => sameAs(item, `在${item.note}`))]);
  if (same && same.reason !== REASON.NONE) return same;
  const transfers = reader.holdersOf(order.seq, otherSide(side)).filter(isTransfer);
  const missing = transfers.length ? missingText(context, order, side, transfers) : '';
  const waiting = pending.items.filter(({ flow }) => !missing.includes(pendingText(flow)));
  const blocked = [...blockedBy.items, ...late, ...done.items];
  const alike = same ? same.note : blocked.length ? `币种金额相同的有${stuckText(blocked, [blockedBy, prior, done].some(({ isCut }) => isCut))}` : '';
  const withWaiting = (...notes) => [...notes, waitingText(waiting, pending.isCut)].filter(Boolean).join('；');
  if (!missing) {
    // 金额不同：先看另一边相同、这一边差一点的（只比得了一边的，看发生额相同的），再看这一边相同、另一边不同的。另有金额相同、只是不能自动配或已经处理掉的，写在后面。
    const [nearest] = [...lookups.nearUnits(ch, side, own, other), ...lookups.grossUnits(ch, side, own, other)].filter(({ amt }) => amt !== own.amt).map(({ id, cur, amt }) => { const unit = reader.unitAt(id); return amountReason({ name: nameAs(context, unit, { [side]: { cur, amt }, [otherSide(side)]: other }, side), side, own, theirs: { cur, amt }, fees: reader.feesOf(unit) }); }).sort(byDifference);
    if (nearest) return { reason: nearest.reason, note: withWaiting(nearest.note, alike) };
    const half = waiting.length ? null : lookups.unitsByOwn(ch, side, own).map((id) => reader.unitAt(id)).find((unit) => unit.block === null && isSame(unit, own) && othersText(unit) !== '');
    if (half) { const { reason, note } = mismatchWith(context, half, order, side); return { reason, note: withWaiting(note, alike) }; }
  }
  return { reason: REASON.NONE, note: withWaiting(missing || alike || `没有${label} ${moneyText(own)}（${otherLabel} ${moneyText(other)}）的流水`) };
}

function explainGaps(db, { channels, checkCancel }) {
  const isOpen = `NOT EXISTS (SELECT 1 FROM pairs p WHERE p.oseq = o.seq AND p.side = s.side AND p.active = 1) AND NOT EXISTS (SELECT 1 FROM order_gaps g WHERE g.oseq = o.seq AND g.side = s.side)`;
  db.exec(`INSERT INTO order_gaps (oseq, side, auto, active, reason, note) SELECT o.seq, s.side, 1, 1, o.bad, o.bad_note FROM orders o CROSS JOIN scratch.sides s ON s.ch = o.ch WHERE o.kind = '${KIND.MATCHING}' AND o.bad <> '' AND ${isOpen};
    INSERT INTO scratch.open_orders (n, side) SELECT r.n, s.side FROM scratch.order_ranks r CROSS JOIN orders o ON o.seq = r.seq CROSS JOIN scratch.sides s ON s.ch = o.ch WHERE ${isOpen}`);
  fillTables(db);
  const context = { reader: createReader(db, channels), rules: createRuleTargets(db, channels), lookups: createLookups(db), blockAt: cached((id) => explainBlock(context, id)) };
  const flowGap = db.prepare('INSERT INTO flow_gaps (flow, auto, active, reason, note) VALUES (?, 1, 1, ?, ?)');
  const orderGap = db.prepare('INSERT INTO order_gaps (oseq, side, auto, active, reason, note) VALUES (?, ?, 1, 1, ?, ?)');
  let count = 0;
  const step = () => { count += 1; if (count % CHECK_EVERY === 0) checkCancel(); };
  for (const { id } of db.prepare('SELECT id FROM scratch.open_units ORDER BY id').iterate()) {
    step();
    const unit = context.reader.unitAt(id);
    if (unit.isTwin) continue;
    const { reason, note } = explainUnit(context, unit);
    for (const flow of unit.rows) flowGap.run(flow, reason, note);
  }
  const seqOf = db.prepare('SELECT seq FROM scratch.order_ranks WHERE n = ?');
  for (const { n, side } of db.prepare('SELECT n, side FROM scratch.open_orders ORDER BY n, side').iterate()) {
    step();
    const { reason, note } = explainOrder(context, n, side);
    orderGap.run(seqOf.get(n).seq, side, reason, note);
  }
}

module.exports = { SCRATCH_DDL, explainGaps };
