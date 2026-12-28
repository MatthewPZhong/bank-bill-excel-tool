'use strict';

// 平盘对账数据匹配·没有配上的逐个查原因（在后台线程运行，spec §4.10）：没有配上的流水（open_units，一笔一条）与平盘单的一边，到对方里找最接近的写进说明。
// 只写原因与说明，不改配对。查表在 gap-tables.js，字段规则指到谁在 rule-targets.js，文字在 backend 的 reasons.js。
const { SIDES, SIDE_LABELS, otherSide, KIND, REASON, REASON_LABELS } = require('../../../backend/position-recon/data-matching/definitions');
const { NAMES, ALSO, listNames, named, moneyText, pickReason, blockingReason, unsettled, differenceOf, amountReason } = require('../../../backend/position-recon/data-matching/reasons');
const { sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { TRANSFER, keysOf, hasTransfer } = require('../../../backend/position-recon/data-matching/identities');
const { subtractCanonicalDecimals, compareCanonicalDecimals } = require('../../financial-decimal');
const { IDLE, LIMIT, SCRATCH_DDL, isSame, facesOf, cached, fillTables, createReader, createLookups } = require('./gap-tables');
const { MIXED } = require('./idle-money');
const { createRuleTargets } = require('./rule-targets');
const { fourKey } = require('./pairing');

const CHECK_EVERY = 1000;
// 共用流水的几张单里，四个值相同的超过这么多张，就不逐张对着平盘单看了。
const MAX_ALIKE = 20;
// 几个标识里的调拨单（按合计配的，一个标识里有几张）。
const transfersOf = (identities) => [...new Set(identities.flatMap(keysOf))].filter((key) => key.startsWith(TRANSFER));
const transferNames = (transfers) => named(listNames(transfers.map((key) => key.slice(TRANSFER.length))));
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
// 另一边知道是哪几个值：others 是它那张网关单的，choices 是分不出哪张网关单的几种。
const othersOf = ({ others, choices }) => [...others, ...choices];
const othersText = (unit) => othersOf(unit).map(moneyText).join(' 或 ') || unit.otherCur;
// 与平盘单的币种金额对得上：这一边相同，另一边知道的，要有一个相同。
const isAlike = (unit, order, side) => isSame(unit, order[side]) && (!othersOf(unit).length || othersOf(unit).some((item) => isSame(item, order[otherSide(side)])));
// 几张单共用流水的，四个值是 money 的是哪一张、哪几张的合计（facesOf）；没有的为 undefined。money：{ [边]: 币种金额 }。
const partOf = ({ reader }, unit, money, side) => facesOf(reader.blockAt(unit.block), side, unit.rows[0]).find((face) => SIDES.every((key) => isSame(face[key], money[key])));
// 整组合计的这一边，各行的手续费合起来是多少。
const totalFee = ({ reader }, id, side) => sumAmounts(reader.blockAt(id).total.rows[side].map((flow) => { const { amt, fee } = reader.flowAt(flow); return subtractCanonicalDecimals(fee || amt, amt); }));
// 差额是不是手续费：这一笔自己的、同一张网关单里别的流水的；按合计比的，还有整组合起来的。
const feesOf = (context, unit, money, side) => [...(unit.block !== null && partOf(context, unit, money, side)?.isTotal ? [context.totalFeeOf(`${unit.block} ${side}`, unit.block, side)] : []), ...context.reader.feesOf(unit)];
// 一笔流水的这一边与平盘单相同（own）、另一边不同（other 是平盘单的）的：几张单共用的，先看它对着的各张单，再看合计。这一边不同、另一边也相同或不知道的为 null。
function halfOf(context, unit, { own, other }, side) {
  if (unit.block === null) return isSame(unit, own) && othersText(unit) !== '' && !(unit.others.length + unit.choices.length ? [...unit.others, ...unit.choices].some((item) => isSame(item, other)) : unit.otherCur === other.cur) ? unit : null;
  const face = facesOf(context.reader.blockAt(unit.block), side, unit.rows[0]).find((item) => isSame(item[side], own) && !isSame(item[otherSide(side)], other));
  return face ? { ...unit, ...own, name: isMany(face) ? `网关单 ${face.no}` : nameAs(context, unit, face, side), others: [face[otherSide(side)]], choices: [] } : null;
}
const isMany = ({ isTotal, isSome }) => Boolean(isTotal || isSome);
// 几张单共用流水时，比的是网关单上的金额，不是流水自己的，名字写成网关单的。
function nameAs(context, unit, money, side) {
  if (unit.block === null || isSame(unit, money[side])) return unit.name;
  const part = partOf(context, unit, money, side);
  return part ? `网关单 ${part.no}${isMany(part) ? '' : `（${named(unit.name)}由几张单共用）`}` : unit.name;
}
// 差额正好是手续费的在前，其次差得少的；比不出差额的最后。
const byDifference = (left, right) => Number(right.reason === REASON.FEE) - Number(left.reason === REASON.FEE) || Number(left.size === null) - Number(right.size === null) || (left.size === null ? 0 : compareCanonicalDecimals(left.size, right.size));

// —— 金额相同的：卡在哪里 ——
// 平盘单的另一边由 holders 这几张网关单占着，这张网关单就配不了它（与 match.js 的 canShare 一致）。
const isShutOut = (holders, identity) => holders.length > 0 && identity !== '' && (hasTransfer(identity) ? !holders.includes(identity) && !keysOf(identity).every((key) => holders.includes(key)) : holders.some(hasTransfer));
// 只比得了一边的，平盘单要先留给谁：四个值都相同、还没有配上的流水，或第②步还没确认的；待确认的在另一边、这一边没有可点名的，只说留着（isWaited）。
function rivalsOf(context, piece, order, side) {
  const { reader, lookups } = context;
  const [own, that] = [order[side], order[otherSide(side)]];
  const ids = new Set(piece.flows.map(({ id }) => id));
  const lists = [lookups.targets(order.n, side), lookups.unitsOfFour(order.ch, side, own, that)];
  // 另一边配给了这张平盘单的，这一边的金额不一定相同；共用流水的只对着其中几张的，配对不会按这几张的合计来配：平盘单都没有留给它。
  const isRival = (unit) => { if (unit.block === null) return isSame(unit, own); const part = partOf(context, unit, order, side); return Boolean(part) && !part.isSome; };
  const units = [...new Set(lists.flat())].map((id) => reader.unitAt(id)).filter((unit) => !unit.flows.some(({ id }) => ids.has(id)) && isRival(unit));
  // 待确认的，配对时真留了的才点名（prepareShadows）：四个值相同、与网关单却对不上的没有留。
  const isWaited = that.amt !== null && lookups.isShadowed(fourKey(order.ch, order.sell, order.buy), side);
  const { items, isCut } = isWaited ? lookups.idle(IDLE.PENDING, order.ch, side, own, that, { isFour: true }) : { items: [], isCut: false };
  const waiting = items.map((item) => { const text = `第②步待确认的流水 ${reader.idleAt(item).name}`; return item.via === '' ? text : `网关单 ${item.via}（${text}）`; });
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
  const transfers = transfersOf(holders);
  const isHeld = isShutOut(holders, piece.identity);
  const { gap, inRange, out } = reader.datesOf(piece.flows, order, side, isAimed ? ({ lid }) => rules.ruleOf(lid) : null);
  const state = {
    bad: order.bad, otherCur: isOneSided && piece.otherCur !== '' && piece.otherCur !== order[other].cur ? { order: order[other].cur, gateway: piece.otherCur } : null,
    elsewhere: piece.order !== null && piece.order !== order.n ? `它那张网关单的另一边已经配给${reader.orderAt(piece.order).name}` : piece.bound !== null && piece.bound !== order.n ? piece.boundNote : '',
    ruled,
    taken: reader.flowsOn(order.seq, side), closed: reader.isClosed(order.seq, side), vetoed: reader.isVetoed(order.n, piece.flows),
    holder: isHeld ? (transfers.length ? `调拨单 ${transferNames(transfers)}` : '别的网关单') : '', pointed: !lids.length && reader.isPointed(order.seq, side), ...(isOneSided ? rivalsOf(context, piece, order, side) : { rivals: '', isWaited: false }),
    // 前面都没有卡住的，就是候选里的一张；候选太多、没有逐张记下的也是。
    unclear: Boolean(piece.unclear && (piece.unclear.includes(order.n) || piece.unclearTotal > piece.unclear.length)), isMixed: Boolean(piece.isMixed)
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
  if (isSame(theirs, unit) && unit.isPartial) return { reason: REASON.AMBIGUOUS, size: '0', note: `${order.name} 的${label}相同，但这笔流水对着几张网关单，有的没有${SIDE_LABELS[otherSide(side)]}的金额，分不出是哪张` };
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
  const label = SIDE_LABELS[otherSide(side)];
  // 有的网关单没有写另一边的：那一张也许就是它的。
  if (isSame(own, unit) && unit.isPartial) return { reason: REASON.AMBIGUOUS, size: '0', note: `${named(unit.name)}的${SIDE_LABELS[side]}相同，但它对着几张网关单，有的没有${label}的金额，分不出是哪张` };
  if (isSame(own, unit)) return { reason: REASON.AMOUNT, size: '0', note: `${named(unit.name)}的${SIDE_LABELS[side]}相同，但${unit.others[0]?.cur === MIXED ? `几张网关单的${label}币种不同` : `它对着的${label}是 ${othersText(unit)}`}` };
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
  const { ch, parts, isCrowded, total, order } = reader.blockAt(id);
  const names = listNames(parts.map(({ no }) => no));
  const isRuled = ({ rows }) => SIDES.some((side) => rows[side].some((flow) => reader.flowAt(flow).lid !== null));
  const dead = parts.find(({ bound }) => bound === -1);
  if (dead) return { names, reason: REASON.PRIOR, order: null, text: dead.boundNote };
  if (order !== null) {
    const side = SIDES.find((item) => !total.rows[item].length);
    const lacking = parts.filter(({ rows }) => !rows[side].length).map(({ no, identity }) => ({ no, text: linkedText(context, ch, side, [identity]) }));
    const [none, some] = [lacking.filter(({ text }) => !text), lacking.filter(({ text }) => text)];
    const texts = [none.length ? `${named(listNames(none.map(({ no }) => no)))}还没有流水` : '', ...some.slice(0, NAMES).map(({ no, text }) => `${no} 有${text}`), some.length > NAMES ? `另有 ${some.length - NAMES} 张单的流水也没有配上` : ''].filter(Boolean);
    return { names, reason: REASON.NONE, order, text: `已经按合计配给${reader.orderAt(order).name}，${SIDE_LABELS[side]}那边 ${texts.join('；')}` };
  }
  // 有的单有流水被字段规则指到，就要每张单都有；拆开配、按合计找都一样。
  const aimless = parts.filter((part) => !isRuled(part));
  if (aimless.length && aimless.length < parts.length) return { names, reason: REASON.RULE, order: null, text: `${named(listNames(aimless.map(({ no }) => no)))}没有流水被字段规则指到，每张单都要有才能一起配` };
  const sideOf = ({ rows }) => SIDES.find((side) => rows[side].length);
  const ordersOf = (part, more = 0) => (part.bound !== null ? [part.bound] : lookups.four(ch, sideOf(part), part[sideOf(part)], part[otherSide(sideOf(part))], more));
  const pieceOf = (part, side) => ({ flows: part.rows[side].map((flow) => reader.flowAt(flow)), identity: part.identity, others: [part[otherSide(side)]], choices: [], otherCur: '', order: null, bound: part.bound ?? null, boundNote: part.boundNote, partner: null });
  // 以前的批次定下了是哪张平盘单，网关单在这一边的金额却与它不同的：写差多少。没有不同的为 undefined。
  function boundGap(part, target) {
    const side = part.bound === target.n ? SIDES.find((item) => part.rows[item].length && !isSame(part[item], target[item])) : undefined;
    if (!side) return undefined;
    const [mine, theirs] = [part[side], target[side]];
    const { reason, text } = mine.cur === theirs.cur && theirs.amt !== null ? differenceOf(mine, theirs, []) : { reason: REASON.AMOUNT, text: '' };
    return { reason, note: `${part.boundNote}。${target.name} 的${SIDE_LABELS[side]}是 ${moneyText(theirs)}，与网关单 ${moneyText(mine)} 不同${text && `，${text}`}` };
  }
  // 一张单与一张平盘单：各边都没有卡住的为 null。
  function judgePart(part, n) {
    const target = reader.orderAt(n);
    const found = boundGap(part, target) || pickReason(SIDES.filter((side) => part.rows[side].length).map((side) => judge(context, pieceOf(part, side), target, side, target.name).found));
    return found && { ...found, order: n };
  }
  const four = ({ sell, buy }) => `${SIDE_LABELS.sell} ${moneyText(sell)}、${SIDE_LABELS.buy} ${moneyText(buy)}`;
  const doneOf = (part) => { const side = sideOf(part); return doneText(context, ch, side, part[side], [part[otherSide(side)]]); };
  const alike = [...parts.reduce((map, part) => { const key = part.bound !== null ? `#${part.bound}` : four(part); return map.set(key, [...(map.get(key) || []), part]); }, new Map()).values()];
  const absent = alike.find(([part]) => !ordersOf(part).length)?.[0];
  const short = alike.find((list) => list[0].bound === null && list.length > 1 && lookups.count(ch, 'sell', list[0].sell, list[0].buy) < list.length);
  let why = null;
  if (absent || short) {
    const gone = doneOf(absent || short[0]);
    const text = absent ? (gone ? '' : `${absent.no} 没有${four(absent)} 的平盘单`) : `${named(listNames(short.map(({ no }) => no)))}都是${four(short[0])}，这样的平盘单不够 ${short.length} 张`;
    why = { reason: REASON.NONE, text: !gone ? text : absent ? `${named(absent.no)}币种金额相同的有${gone}` : `${text}，另有${gone}` };
  }
  if (!why) {
    const found = pickReason(alike.filter(({ length }) => length <= MAX_ALIKE).map((list) => {
      const judged = list.map((part) => ordersOf(part, list.length).map((n) => ({ n, found: judgePart(part, n) })));
      const index = leftOver(judged.map((items) => items.filter((item) => !item.found).map(({ n }) => n)));
      const why = index < 0 ? null : pickReason(judged[index].map((item) => item.found));
      return why && { ...why, note: `${why.note.startsWith('调拨单') ? '' : `${list[index].no} ${why.note.startsWith('平盘单') ? '对着的' : ''}`}${why.note}` };
    }));
    return found ? { names, reason: found.reason, order: found.order, text: found.note } : { names, reason: REASON.TAKEN, order: null, text: '各张单都有平盘单，这次没有全部配上' };
  }
  // 拆不开的按合计找一张。
  if (isCrowded) return { names, reason: why.reason, order: null, text: `${why.text}；这一组的单与流水太多，没有按合计配，要人工归组` };
  const targets = total ? ordersOf({ ...total, bound: null }) : [];
  // 没到齐那一边已有的流水，字段规则指到了别的平盘单。
  const awayFrom = (n) => total.rest.map(({ side, rows }) => { const flows = rows.map((flow) => reader.flowAt(flow)); const away = ruledText(context, flows, reader.orderAt(n), side); return away && { reason: REASON.RULE, order: n, note: `${reader.orderAt(n).name} 的币种金额相同，但同一组的流水 ${flows[0].bizId}，${away}` }; }).find(Boolean);
  const found = pickReason(targets.map((n) => judgePart({ ...total, bound: null }, n) || awayFrom(n) || { ...unsettled({ name: reader.orderAt(n).name, gap: judge(context, pieceOf(total, sideOf(total)), reader.orderAt(n), sideOf(total), '').gap }), order: n }));
  if (found) return { names, reason: found.reason, order: found.order, text: `${why.text}；按合计找的${found.note}` };
  const gone = total ? doneOf(total) : '';
  return { names, reason: why.reason, order: null, text: `${why.text}${gone ? `；与合计相同的有${gone}` : total ? `；也没有合计${four(total)} 的平盘单` : ''}` };
}

// —— 流水 ——
// 分不出是哪张网关单的一笔，字段规则指到的平盘单要恰好落在其中一种另一边的金额上才配。落在几种上的写原因，没有的为空文本。
function tornText({ reader, rules }, unit) {
  const { side, flows } = unit;
  if (!unit.choices.length || flows.some(({ lid }) => lid === null)) return '';
  const { list } = rules.ordersOf(lidsOf(flows), { ch: unit.ch, side, cur: unit.cur, amt: unit.amt, others: unit.choices });
  const kinds = new Set(list.map((n) => reader.orderAt(n)).filter((order) => isAlike(unit, order, side)).map((order) => moneyText(order[otherSide(side)])));
  return kinds.size > 1 ? `指到的平盘单${SIDE_LABELS[otherSide(side)]}有 ${listNames(kinds)}，它对着的几张网关单里都有，分不出是哪张` : '';
}
function explainRuled(context, unit) {
  const { reader, rules } = context;
  const { ch, side, flows } = unit;
  const lids = lidsOf(flows);
  const at = ruleText(rules, lids);
  if (flows.some(({ lid }) => lid === null)) return { reason: REASON.RULE, note: `${at}只指到了一笔里的几行，另外几行没有指到平盘单，不能一起配` };
  const { list, total } = rules.ordersOf(lids, { ch, side, cur: unit.cur, amt: unit.amt, others: othersOf(unit) });
  if (!list.length) return { reason: REASON.RULE, note: `${at}：一笔里的几行${total === 0 ? '没有共同指到的平盘单' : '各指到很多张平盘单，没有找到共同的那张'}` };
  const targets = list.map((n) => reader.orderAt(n));
  const torn = tornText(context, unit);
  if (torn) return { reason: REASON.RULE, note: `${at}指到${listNames(targets.map(({ name }) => name), total)}：${torn}` };
  const found = pickReason(targets.filter((order) => isAlike(unit, order, side)).map((order) => judgeSame(context, unit, order, side, order.name))) || targets.map((order) => mismatchOf(context, unit, order, side)).sort(byDifference)[0];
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
    return { reason: REASON.AMBIGUOUS, note: `${choices.length > 1 ? `有 ${choices.length} 种另一边的金额${unit.isPartial ? '，还有的没有金额' : ''}` : '几张网关单的金额都等于它，有的没有另一边的金额'}，分不出是哪张网关单${targets.length ? `，币种金额相同的有${listNames(targets.map((n) => reader.orderAt(n).name), choices.reduce((sum, other) => sum + lookups.count(ch, side, unit, other), 0))}` : ''}` };
  }
  if (unit.unclear.length) {
    const names = named(listNames(unit.unclear.map((n) => reader.orderAt(n).name), unit.unclearTotal));
    return { reason: REASON.ONE_SIDE, note: `没有网关单能给出另一边的金额，只比得了${label}；${names}${unit.isMixed ? '的另一边各不相同，流水又不够每张都配上' : ALSO}` };
  }
  const same = pickReason((others.length ? others.flatMap((other) => lookups.four(ch, side, unit, other)) : lookups.one(ch, side, unit, unit.otherCur)).map((n) => judged(reader.orderAt(n))));
  if (same && ![REASON.NONE, REASON.AMOUNT].includes(same.reason)) return same;
  const gone = doneText(context, ch, side, unit, others.length ? others : [{ cur: unit.otherCur, amt: '' }]);
  const alike = same || gone ? { reason: same ? same.reason : REASON.NONE, note: [same ? same.note : '', gone && `币种金额相同的有${gone}`].filter(Boolean).join('；') } : null;
  // 金额不同：先看另一边相同、这一边差一点的，再看这一边相同、另一边不同的。另有金额相同、只是不能自动配或已经处理掉的，写在后面。
  const [half] = others.length ? lookups.one(ch, side, unit, '').map((n) => reader.orderAt(n)).filter((order) => !others.some((other) => isSame(other, order[otherSide(side)]))) : [];
  const nearest = nearestOrder(context, unit) || (half ? mismatchOf(context, unit, half, side) : null);
  if (nearest) return { reason: nearest.reason, note: [nearest, alike].filter(Boolean).map(({ note }) => note).join('；') };
  if (alike) return alike;
  const other = othersText(unit);
  return { reason: REASON.NONE, note: `没有${label} ${moneyText(unit)}${other ? `、${otherLabel} ${other}` : ''} 的平盘单` };
}

// —— 平盘单的一边 ——
// 不参加匹配的平盘单、流水，按归类写为什么。
const IDLE_TEXTS = Object.freeze({ [KIND.WRITTEN_OFF]: '第①步已经销账', [KIND.PROCESSED]: '第①步的全量表里以前已经处理过', [KIND.SAME_CURRENCY]: '买卖同币种，另外列示，不参加匹配',
  [KIND.CHANNEL]: '这个渠道不核对', [KIND.RECEIPT]: '这个渠道不核对收款' });
// 不参加匹配的平盘单里，与一笔流水的这一边（own）相同、另一边是 others 里哪一种的，按归类写；没有的为空文本。
function doneText({ lookups }, ch, side, own, others) {
  const kinds = Map.groupBy(others.flatMap((other) => lookups.doneOrders(ch, side, own, other)), ({ kind }) => kind);
  return [...kinds].map(([kind, items]) => `平盘单 ${listNames(items.flatMap(({ names }) => names), items.some(({ isCut }) => isCut) ? null : 0)}，${IDLE_TEXTS[kind]}`).join('；');
}
// 没有取全的（cut 笔），最后写一句还有别的；它们都在同一组、名字又写不下的，那一组的「等」已经说到了，不用再写。groups 见 stuckGroups。
const REST = '还有别的没有列出';
const moreText = (cut, groups) => (cut > 0 && !groups.some((group) => group.isMany && group.cut === cut) ? REST : '');
// 不参加配对的流水，按原因分开写：F1、F2，不能自动配：手续费认不出；F3，第①步已经销账；……。items：[{ name, reason, via, flow, isCut }]，isCut：这一种没有取全。
// 名字写得下的都写全；写不下的才写「等」，没有取全的不写个数。返回 [{ text, isMany 名字写不下, cut 几笔是没有取全的 }]。
function stuckGroups(items) {
  const groups = new Map();
  for (const { name, reason, via = '', flow, isCut = false } of items) {
    const why = IDLE_TEXTS[flow.kind] || `不能自动配：${REASON_LABELS[reason]}`;
    const key = `${via === '' ? '' : via.endsWith('的合计') ? via : 1} ${why}`; // 几张的合计各写各的，不与别的单号连着写
    if (!groups.has(key)) groups.set(key, { why, names: [], nos: [], cut: 0 });
    const group = groups.get(key);
    group.names.push(name);
    if (via !== '') group.nos.push(via);
    if (isCut) group.cut += 1;
  }
  return [...groups.values()].map(({ why, names, nos, cut }) => {
    const isMany = new Set(names).size > NAMES;
    const total = isMany && cut ? null : 0;
    return { isMany, cut, text: `${nos.length ? `网关单 ${listNames(nos, total)}，它的` : ''}流水 ${listNames(names, total)}，${why}` };
  });
}
function stuckText(items) {
  const groups = stuckGroups(items);
  return [...groups.map(({ text }) => text), moreText(items.filter(({ isCut }) => isCut).length, groups)].filter(Boolean).join('；');
}
const pendingText = (name) => `流水 ${name}，第②步还没有确认资金性质`;
// 只有这一边相同的，它的另一边：一张网关单上的，或几张合起来的。
function gatewayText({ otherCur, otherAmt, isSum }, label) {
  if (otherCur === MIXED) return `几张网关单的${label}币种不同`;
  if (otherAmt === '') return isSum ? `几张网关单的${label}是 ${otherCur}，有的没有金额` : `网关单上的${label}是 ${otherCur}，没有金额`;
  return `${isSum ? `几张网关单的${label}合计` : `网关单上的${label}`}是 ${moneyText({ cur: otherCur, amt: otherAmt })}`;
}
// 第②步待确认的流水：自己的金额就相同的，与只是对着的网关单相同的（写明流水自己的金额），分开写。没有取全的只会在后一种里（自己相同的排在前面），名字写不下的写「等」，写得下的最后说一句还有别的。
function waitingText(items) {
  const isCut = items.some((item) => item.isCut);
  const [own, linked] = [items.filter(({ via }) => via === ''), items.filter(({ via }) => via !== '')];
  const isMany = (list) => new Set(list.map(({ name }) => name)).size > NAMES;
  const [ownTotal, total] = [own, linked].map((list) => (isCut && isMany(list) ? null : 0));
  const texts = [own.length ? `${named(listNames(own.map(({ name }) => name), ownTotal))}与它相同` : '',
    linked.length ? `${listNames(linked.map(({ name, flow }) => `${name}（${moneyText({ cur: flow.cur, amt: flow.fee || flow.amt })}）`), total)}，对着的网关单 ${named(listNames(linked.map(({ via }) => via), total))}与它相同` : ''];
  return [...texts.filter(Boolean).map((text) => `第②步还没确认资金性质的流水 ${text}`), isCut && !isMany(linked.length ? linked : own) ? REST : ''].filter(Boolean).join('；');
}
// 几张网关单在这一边的流水各是什么情况，一行都没有的为空文本；判不出借贷方向的也写，也许就是这一边的。不限换汇渠道，不在 ch 里的写出是哪个渠道。withNotes：没有配上的连同它的说明一起写（流水的说明都写好以后才能用）。
function linkedText({ reader, lookups }, ch, side, keys, withNotes = false) {
  const lists = keys.map((key) => lookups.linked(key, side, ch));
  const isCut = lists.some((list) => list.isCut);
  const items = [...new Set(lists.flatMap(({ ids }) => ids))].map((id) => reader.idleAt({ id })).map((item) => ({ ...item, isCut, name: `${item.flow.bizId}${item.flow.ch === ch || !item.flow.channel ? '' : `（换汇渠道「${item.flow.channel}」）`}`,
    taken: reader.ordersOn(item.flow.id), isOpen: reader.unitOf(item.flow.id) !== null }));
  const stuck = stuckGroups(items.filter(({ reason, isOpen, flow }) => IDLE_TEXTS[flow.kind] || (reason && !isOpen)));
  return [...stuck.map(({ text }) => text), ...items.filter(({ isOpen }) => isOpen).map(({ name, note }) => `流水 ${name}，没有配上${withNotes ? `：${note}` : ''}`),
    ...items.filter(({ taken }) => taken).map(({ name, taken }) => `流水 ${name}，已经配给${taken}`), ...items.filter(({ flow }) => flow.kind === KIND.PENDING).map(({ name }) => pendingText(name)),
    moreText(isCut ? items.length : 0, stuck)].filter(Boolean).join('；');
}
// 另一边由调拨单配着：它们在这一边的流水呢。
function missingText(context, order, side, transfers) {
  const text = linkedText(context, order.ch, side, transfers, true);
  return `调拨单 ${transferNames(transfers)}的${SIDE_LABELS[side]}那边${text ? `是${text}` : '没有流水'}`;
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
      if (!isAlike(unit, order, side)) return { flow, isAlike: false, ...mismatchWith(context, unit, order, side) };
      const torn = tornText(context, unit);
      return { flow, isAlike: true, ...(torn ? { reason: REASON.NONE, size: null, note: `${named(unit.name)}的币种金额相同，但${torn}` } : judgeSame(context, unit, order, side, unit.name)) };
    }
    const [taken, idle] = [reader.ordersOn(id), reader.idleAt({ id })];
    return { flow, isAlike: flow.cur === order[side].cur && (flow.fee || flow.amt) === order[side].amt, reason: REASON.NONE, size: null, note: `流水 ${flow.bizId} ${taken ? `已经配给${taken}` : idle.reason === REASON.PRIOR ? `在${idle.note}` : `不能自动配：${REASON_LABELS[idle.reason]}`}` };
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
      // 金额对不上的，是以前的批次定下来只能配给它的那一张单的流水。
      const held = part || reader.blockAt(unit.block).parts.find(({ bound, rows }) => bound === n && rows[side].includes(unit.rows[0]));
      return { reason: found.order === n ? found.reason : REASON.NONE, note: `${part ? `对得上的有${unit.name}（网关单 ${part.no}）` : `${unit.name} 是网关单 ${held ? held.no : found.names} 的`}，但 ${named(found.names)}共用流水，要整组都配上：${found.text}` };
    }
    if (unit.choices.length) return { reason: REASON.AMBIGUOUS, note: `${named(unit.name)}的币种金额相同，但它对着几张网关单，分不出是哪张` };
    return judgeSame(context, unit, order, side, unit.name);
  }
  const transfers = transfersOf(reader.holdersOf(order.seq, otherSide(side)));
  // 币种金额相同、不参加配对的一种流水。
  const isMine = ({ link }) => link === '' || lookups.isLinked(link, transfers);
  const idle = (kind) => { const { items, isCut } = lookups.idle(kind, ch, side, own, other, { accept: transfers.length ? ({ id }) => isMine(reader.flowAt(id)) : null }); return items.map((item) => ({ ...item, ...reader.idleAt(item), isCut })); };
  // 另一边已经配上：同一张网关单在这一边没有配上的流水。金额不同的，另有金额相同的写在后面：没有网关单、只是没有配上的，不能自动配或已经处理过、还没确认的；别的网关单的配不了它，不写。
  const targeted = lookups.targets(n, side).map((id) => reader.unitAt(id));
  if (targeted.length) {
    const { reason, note } = pickReason(targeted.map((unit) => (unit.block !== null || isSame(unit, own) ? judged(unit) : mismatchWith(context, unit, order, side))));
    if (![REASON.AMOUNT, REASON.FEE].includes(reason)) return { reason, note };
    const stuck = [IDLE.BLOCKED, IDLE.PRIOR, IDLE.DONE].flatMap(idle);
    const loose = pickReason(lookups.units(ch, side, own, other).map((id) => reader.unitAt(id)).filter((unit) => unit.flows.every(({ link }) => link === '')).map(judged));
    return { reason, note: [note, loose?.note, stuck.length ? `币种金额相同的有${stuckText(stuck)}` : '', waitingText(idle(IDLE.PENDING))].filter(Boolean).join('；') };
  }
  // 币种金额相同的：没有配上的；这次配给了别的平盘单的；以前的批次配走、日期也合适的。
  // 另一边由调拨单配着的，只写没有网关单的（别的网关单的配不了它），这几张调拨单自己的写在 missing 里；原因照调拨单自己的。
  const isLoose = ({ flow }) => !transfers.length || flow.link === '';
  const alikeUnits = lookups.units(ch, side, own, other).map((id) => reader.unitAt(id));
  const units = alikeUnits.filter(({ flows }) => flows.every((flow) => isLoose({ flow })));
  const mine = transfers.length ? pickReason(alikeUnits.filter((unit) => !units.includes(unit) && unit.flows.some(isMine)).map(judged)) : null;
  const takenBy = lookups.takenAlike(ch, side, own, other).map((item) => reader.orderAt(item)).filter(({ seq }) => reader.couldBe(seq, side, other.cur) && (!transfers.length || !reader.holdersOf(seq, side).length))
    .map((matched) => ({ reason: REASON.TAKEN, note: `币种金额相同的${named(reader.flowsOn(matched.seq, side))}配给了${matched.name}` }));
  // 相同的是流水自己的金额，还是它对着的网关单的。
  const sameAs = ({ via, name }, rest) => ({ reason: REASON.TAKEN, note: via === '' ? `${named(`流水 ${name}`)}的币种金额相同，但它${rest}` : `网关单 ${named(via)}的币种金额相同，但它的${named(`流水 ${name}`)}${rest}` });
  const [prior, blockedBy, pending, odd, done] = [IDLE.PRIOR, IDLE.BLOCKED, IDLE.PENDING, IDLE.TAKEN, IDLE.DONE].map(idle);
  const [used, late] = [[], []];
  for (const item of prior) (reader.datesOf(item.days, order, side).inRange ? used : late).push(item);
  const same = pickReason([...units.map(judged), ...takenBy, ...odd.filter(isLoose).map((item) => sameAs(item, `配给了${reader.ordersOn(item.id, item.isBill)}`)), ...used.filter(isLoose).map((item) => sameAs(item, `在${item.note}`))]);
  if (same && same.reason !== REASON.NONE && !transfers.length) return same;
  const missing = mine ? mine.note : transfers.length ? missingText(context, order, side, transfers) : '';
  // 另一边由调拨单配着的，别的网关单的流水配不了它：待确认的只写没有网关单的、这几张调拨单自己的（missing 里已经写了的除外），其余的只写没有网关单的。
  const waiting = pending.filter(({ flow }) => !missing || flow.link === '' || (lookups.isLinked(flow.link, transfers) && !missing.includes(pendingText(flow.bizId))));
  const blocked = [...blockedBy, ...late, ...done].filter(({ flow }) => !missing || mine || flow.link === ''); // 这几张调拨单自己的，missing 里都写了；另有没有配上的那一笔时（mine）没写
  const stuckNote = blocked.length ? `币种金额相同的有${stuckText(blocked)}` : '';
  const alike = same ? same.note : stuckNote;
  const withWaiting = (...notes) => [...notes, waitingText(waiting)].filter(Boolean).join('；');
  if (!missing) {
    // 金额不同：先看另一边相同、这一边差一点的（只比得了一边的，看发生额相同的），再看这一边相同、另一边不同的。另有金额相同、只是不能自动配或已经处理掉的，写在后面。
    const [nearest] = [...lookups.nearUnits(ch, side, own, other), ...lookups.grossUnits(ch, side, own, other)].filter(({ amt }) => amt !== own.amt)
      .map(({ id, cur, amt }) => { const [unit, money] = [reader.unitAt(id), { [side]: { cur, amt }, [otherSide(side)]: other }]; return amountReason({ name: nameAs(context, unit, money, side), side, own, theirs: money[side], fees: feesOf(context, unit, money, side) }); }).sort(byDifference);
    const halves = lookups.unitsByOwn(ch, side, own).map((id) => halfOf(context, reader.unitAt(id), { own, other }, side)).filter(Boolean);
    // 有的网关单没有写另一边的：那一张也许就是它的，先于金额不同的（spec §4.10 的先后）。
    const torn = waiting.length ? undefined : halves.find(({ isPartial }) => isPartial);
    if (torn) { const { reason, note } = mismatchWith(context, torn, order, side); return { reason, note: withWaiting(...[note, nearest?.note, alike].filter(Boolean)) }; }
    if (nearest) return { reason: nearest.reason, note: withWaiting(nearest.note, alike) };
    const [half] = halves;
    if (half && waiting.length) return { reason: REASON.NONE, note: withWaiting(alike) }; // 有四个值都相同、等着确认的，就不写差在哪里
    if (half) { const { reason, note } = mismatchWith(context, half, order, side); return { reason, note: withWaiting(note, alike) }; }
    // 不参加配对的流水也只有这一边相同的：不能说没有这样的流水，它的另一边实际收付的也许就与平盘单相同。
    const stuck = alike ? undefined : lookups.idleByOwn(ch, side, own, new Set(waiting.map(({ id }) => id)));
    if (stuck) {
      const item = { ...stuck, ...reader.idleAt(stuck) };
      return { reason: REASON.NONE, note: withWaiting(`${label}相同的有${stuck.kind === IDLE.PENDING ? `${item.via === '' ? '' : `网关单 ${item.via}，它的`}${pendingText(item.name)}` : stuckText([item])}，${gatewayText(stuck, otherLabel)}`) };
    }
  }
  return { reason: mine ? mine.reason : REASON.NONE, note: missing ? withWaiting(...[missing, same?.note, stuckNote].filter(Boolean)) : withWaiting(alike || `没有${label} ${moneyText(own)}（${otherLabel} ${moneyText(other)}）的流水`) };
}

function explainGaps(db, { channels, checkCancel }) {
  const isOpen = `NOT EXISTS (SELECT 1 FROM pairs p WHERE p.oseq = o.seq AND p.side = s.side AND p.active = 1) AND NOT EXISTS (SELECT 1 FROM order_gaps g WHERE g.oseq = o.seq AND g.side = s.side)`;
  db.exec(`INSERT INTO order_gaps (oseq, side, auto, active, reason, note) SELECT o.seq, s.side, 1, 1, o.bad, o.bad_note FROM orders o CROSS JOIN scratch.sides s ON s.ch = o.ch WHERE o.kind = '${KIND.MATCHING}' AND o.bad <> '' AND ${isOpen};
    INSERT INTO scratch.open_orders (n, side) SELECT r.n, s.side FROM scratch.order_ranks r CROSS JOIN orders o ON o.seq = r.seq CROSS JOIN scratch.sides s ON s.ch = o.ch WHERE ${isOpen}`);
  fillTables(db);
  const context = { reader: createReader(db, channels), rules: createRuleTargets(db, channels), lookups: createLookups(db), blockAt: cached((id) => explainBlock(context, id)), totalFeeOf: cached((_key, id, side) => totalFee(context, id, side)) };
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
