'use strict';

// 平盘对账数据匹配·归笔与配对的对照实现（只给测试用）：照 changes/v3.2.36/feat/position-data-matching/techdoc.md §5.1、§5.2、§5.4 的文字另写一份，求好懂、与文字一一对应，不求快。
// 不引用正式实现（bundles、dates、solver、match）。两边对不上，不是有一边写错，就是文字有歧义；口径变了两边一起改。
// 各函数最后的 on(情形) 只供 position-match-random.js 统计走到过哪些情形。
const assert = require('node:assert/strict');

const SIDES = ['sell', 'buy'];
const NO_DATE_DAYS = 100000; // 日期认不出的，相差天数按这么多算
const MOST_MIXES = 200; // 按合计配的，一边超过这么多种搭配的只给一种
const MOST_FACING = 5000; // 换着归：归得给的超过这么多处的不换
const nothing = () => {};
const otherSide = (side) => (side === 'sell' ? 'buy' : 'sell');
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byNumber = (a, b) => byText(a.no, b.no) || byText(a.key, b.key); // 单号从小到大；单号相同的再比网关单标识
const compareLists = (a, b) => { const at = a.findIndex((value, index) => value !== b[index]); return at < 0 ? 0 : a[at] - b[at]; };
const has = (money) => Boolean(money) && money.amt !== null;
const sameMoney = (a, b) => has(a) && has(b) && a.cur === b.cur && a.amt === b.amt;
const fourSame = (a, b) => SIDES.every((side) => sameMoney(a[side], b[side]));
const moneyOf = ({ cur, amt }) => ({ cur, amt });
const identityOf = (order) => order.key; // 单号相同、内容不同的是两张单，标识不同
// 几张单按合计配的标识：各单标识的 JSON 数组，单号里有 + 或引号也分得清；配上一张平盘单后由它们共同占着。
const TOGETHER = 'sum:';
const togetherOf = (orders) => TOGETHER + JSON.stringify([...orders].sort(byNumber).map(identityOf));
// 一个标识说的是哪几张单；其中有没有调拨单。
const gatesIn = (identity) => (identity.startsWith(TOGETHER) ? JSON.parse(identity.slice(TOGETHER.length)) : [identity].filter(Boolean));
const hasTransfer = (identity) => gatesIn(identity).some((key) => key.startsWith('transfer:'));

// 十进制文本相加（不经过浮点），出来仍是规范文本：没有多余的 0，也没有 -0。
function addAmounts(texts) {
  const places = Math.max(...texts.map((text) => (text.split('.')[1] || '').length));
  const sum = texts.reduce((total, text) => {
    const [whole, part = ''] = text.replace('-', '').split('.');
    const value = BigInt(whole + part.padEnd(places, '0'));
    return text.startsWith('-') ? total - value : total + value;
  }, 0n);
  const digits = String(sum < 0n ? -sum : sum).padStart(places + 1, '0');
  const part = digits.slice(digits.length - places).replace(/0+$/, '');
  return `${sum < 0n ? '-' : ''}${digits.slice(0, digits.length - places)}${places && part ? `.${part}` : ''}`;
}

// 有共同的键就连在一起：把 items 分成互不相干的几组。
function connected(items, keysOf) {
  const groups = [];
  for (const item of items) {
    const joined = { keys: new Set(keysOf(item)), items: [] };
    for (const group of groups.filter((candidate) => [...joined.keys].some((key) => candidate.keys.has(key)))) {
      for (const key of group.keys) joined.keys.add(key);
      joined.items.push(...group.items);
      groups.splice(groups.indexOf(group), 1);
    }
    joined.items.push(item);
    groups.push(joined);
  }
  return groups;
}

// 算不算同一笔要看的（§5.1 第 4 条、§5.7 ③）：单号（为空的不看）、银行渠道、边、币种、发生额都相同，写在 key 里；至少一笔没有网关单的才算。
// 已合并的先按换汇渠道合成一笔，用合计比，有一行对着网关单就算有；凑不齐的、发生额认不出的不看。返回 [{ list: 这一笔的行, ch, isLinked, key }]。
function billsOf(rows) {
  const sameOf = ({ recon, bank, side, cur }) => [recon, bank.toLowerCase(), side, cur];
  return [...Map.groupBy(rows.filter(({ recon }) => recon !== ''), (row) => (row.merged ? JSON.stringify([row.ch, ...sameOf(row)]) : row)).values()]
    .filter((list) => list.every(({ amt, merged, partial }) => amt !== null && !(merged && partial)))
    .map((list) => ({ list, ch: list[0].ch, isLinked: list.some(({ gates }) => gates.length > 0), key: JSON.stringify([...sameOf(list[0]), addAmounts(list.map(({ amt }) => amt))]) }));
}
// 同一笔资金分在几个换汇渠道的（§5.7）：对着同一张调拨单的，不论哪一边、另外还对着谁；同一边、只对着同一张别的网关单的；算同一笔的两笔。
// rows 是各渠道参与匹配的流水 { ch, side, cur, amt, recon, bank, merged, partial, gates: [{ key, kind }] }，cur 已归一，amt 认不出的为 null，partial 是已合并的这一笔凑不齐；返回里面这几种的行。
function splitAcross(rows) {
  const found = new Set();
  const look = (keysOf) => {
    const lists = Map.groupBy(rows.flatMap((row) => keysOf(row).map((key) => ({ key, row }))), ({ key }) => key);
    for (const list of lists.values()) if (new Set(list.map(({ row }) => row.ch)).size > 1) for (const { row } of list) found.add(row);
  };
  look(({ gates }) => gates.filter(({ key }) => hasTransfer(key)).map(({ key }) => key));
  look(({ gates, side }) => (gates.length === 1 && !hasTransfer(gates[0].key) ? [`${side} ${gates[0].key}`] : []));
  const bills = billsOf(rows);
  for (const bill of bills) if (bills.some((other) => other.key === bill.key && other.ch !== bill.ch && !(bill.isLinked && other.isLinked))) for (const row of bill.list) found.add(row);
  return found;
}

// —— 归笔（§5.1）——

const inPiece = (rows) => [...rows].sort((a, b) => byText(a.bizId, b.bizId) || byText(a.id, b.id)); // 一个 Piece 里几行的先后
const namesOf = (rows) => inPiece(rows).map((row) => row.bizId);
// 各行 BizId 从小到大排好逐个比，前面都相同的，短的在前。
const byNames = (a, b) => { const at = a.findIndex((name, index) => name !== b[index]); return at < 0 ? a.length - b.length : at < b.length ? byText(a[at], b[at]) : 1; };
const feeOf = (rows) => (rows.some((row) => !row.fee) ? '' : addAmounts(rows.map((row) => row.fee))); // 含费合计：有一行为空，整个就为空
const isVaried = (alts) => new Set(alts.map((piece) => feeOf(piece.rows))).size > 1; // 几个可选的有几种含费合计
// 一个 Piece 与它的合计；keys 是它对着的网关单，各行的并集。
function pieceOf(rows) {
  const bills = rows.map((row) => row.bill).filter((day) => day !== null);
  return { rows: inPiece(rows), cur: rows[0].cur, amt: addAmounts(rows.map((row) => row.amt)), fee: feeOf(rows),
    bill: bills.length ? Math.min(...bills) : Number.MAX_SAFE_INTEGER, names: namesOf(rows), keys: [...new Set(rows.flatMap((row) => row.orders))] };
}
const pieceOrder = (a, b) => a.bill - b.bill || byNames(a.names, b.names); // “先后”
// 交出去的 Piece：正式实现除了 rows 还带着这几项（bill 都认不出的为 Infinity），换着归时直接用；对照用到时都从 rows 重算。
const given = ({ rows, cur, amt, fee, keys, bill, names }) => ({ rows, cur, amt, fee, keys, bill: bill === Number.MAX_SAFE_INTEGER ? Infinity : bill, bizId: names[0] });
// 一笔流水；alts 要已经按先后排好。
const asUnit = (side, alts) => ({ side, cur: alts[0].cur, amt: alts[0].fee, alts: alts.map(given) });

// 一个 Piece 对一张 ordersOf 给出的、又在 free 里的单，或者不对：最多能对上几个。逐个找地方，要的那张有人占着的，占着的能换一张就让出来。
function mostPairs(pieces, ordersOf, free) {
  const holders = new Map();
  const place = (piece, seen) => ordersOf(piece).some((order) => {
    if (seen.has(order) || !free.includes(order)) return false;
    seen.add(order);
    if (holders.has(order) && !place(holders.get(order), seen)) return false;
    holders.set(order, piece);
    return true;
  });
  return pieces.filter((piece) => place(piece, new Set())).length;
}
// 哪个对哪张，对上的最多：按（能对几张，少的在前；先后）逐个定，取“取了它以后总数仍能最多”的里面 ordersOf 给出的最前面一张，没有的不取。返回 Map(Piece → 单)。
function assignMost(list, ordersOf, some, onSwitch = nothing) {
  const chosen = new Map();
  let free = some;
  const rest = [...list].sort((a, b) => ordersOf(a).length - ordersOf(b).length || pieceOrder(a, b));
  while (rest.length) {
    const most = mostPairs(rest, ordersOf, free);
    const piece = rest.shift();
    const without = (order) => free.filter((item) => item !== order);
    const open = ordersOf(piece).filter((order) => free.includes(order));
    const order = open.find((item) => 1 + mostPairs(rest, ordersOf, without(item)) === most);
    if (!order) continue;
    if (order !== open[0]) onSwitch();
    chosen.set(piece, order);
    free = without(order);
  }
  return chosen;
}

// 几张单的合计等于几个 Piece 的合计：币种全都相同，谁的金额都不缺。use 是比哪种金额：fee 含费，amt 发生额。
const totalEquals = (side, some, list, use) => some.every((order) => has(order[side])) && list.every((piece) => piece[use]) && new Set([...some.map((order) => order[side].cur), ...list.map((piece) => piece.cur)]).size === 1
  && addAmounts(some.map((order) => order[side].amt)) === addAmounts(list.map((piece) => piece[use]));

// 第 2 条“归的办法”：一组互相对着的网关单与 Piece，按 use 那种金额归一遍。isWhole 是正在按整组合计归。
// made 是归成的几笔 { kind: own 归给一张单 | whole 整组 | choices, side, orders, alts, use }，left 是没有归成的一堆一堆 { list, some: 它们还对着的、没有归出去的单, reason }，seen 是走到的情形。
function giveOut(side, orders, pieces, use, isWhole) {
  const result = { made: [], left: [], seen: [] };
  const see = (seen) => { if (seen) result.seen.push(seen); };
  const give = (seen, kind, to, alts) => { result.made.push({ kind, side, orders: to, alts, use }); see(seen); };
  const leave = (seen, list, some, reason) => { result.left.push({ list, some, reason }); see(seen); };
  const equals = (order, piece) => sameMoney(order[side], { cur: piece.cur, amt: piece[use] || null });
  // 另一边都相同：币种、金额分别比，没有的当作空。
  const sameOther = (some) => new Set(some.map((order) => JSON.stringify([order[otherSide(side)]?.cur || '', order[otherSide(side)]?.amt ?? '']))).size === 1;
  const asOne = (list) => (list.length > 1 ? pieceOf(list.flatMap((piece) => piece.rows)) : list[0]);

  // 几张单、1 个 Piece。
  const giveOne = (name, some, piece) => {
    const equal = some.filter((order) => equals(order, piece)).sort(byNumber);
    if (totalEquals(side, some, [piece], use)) give(`${name}：整组`, 'whole', some, [piece]);
    else if (!equal.length) leave(`${name}：都不等`, [piece], some, 'gateway-mismatch');
    else if (equal.length === 1) give(`${name}：恰好一张`, 'own', equal, [piece]);
    else if (sameOther(equal)) give(`${name}：另一边相同取最小`, 'own', [equal[0]], [piece]);
    else if (equal.some((order) => order.transfer)) leave(`${name}：含调拨单分不出`, [piece], some, 'gateway-ambiguous');
    else give(`${name}：choices`, 'choices', equal, [piece]);
  };

  if (orders.length === 1) { // 第二遍里也会有 1 张单、1 个 Piece，同样要金额相等
    const alts = pieces.filter((piece) => equals(orders[0], piece));
    if (totalEquals(side, orders, pieces, use)) give(pieces.length > 1 && '一单几笔：合成一笔', 'own', orders, [asOne(pieces)]);
    else if (!alts.length) leave(pieces.length > 1 && '一单几笔：都不等', pieces, orders, 'gateway-mismatch');
    else {
      give('一单几笔：只认一行', 'own', orders, alts);
      if (alts.length < pieces.length) leave('一单几笔：其余重复', pieces.filter((piece) => !alts.includes(piece)), [], 'repeat');
    }
    return result;
  }
  if (pieces.length === 1) { giveOne('几单一笔', orders, pieces[0]); return result; }

  // 几张单几个 Piece：Piece 只归给它自己对着的单。equalTo 是它对着的、金额也相等的，单号从小到大。
  const facing = (piece, some) => some.filter((order) => piece.keys.includes(order.key));
  const equalTo = (piece) => facing(piece, orders).filter((order) => equals(order, piece)).sort(byNumber);
  const leftOrders = new Set(orders);
  const leftPieces = new Set(pieces);
  if (pieces.some((piece) => !equalTo(piece).length && orders.some((order) => equals(order, piece)))) result.seen.push('几单几笔：金额相等却没有对着，不归给它');
  for (const { items: list, keys } of connected(pieces.filter((piece) => equalTo(piece).length), (piece) => equalTo(piece).map((order) => order.key))) {
    const some = orders.filter((order) => keys.has(order.key));
    const most = mostPairs(list, equalTo, some);
    const chosen = assignMost(list, equalTo, some, () => result.seen.push('几单几笔：先到先得凑不成最多，换着对'));
    // 说不准的单：没有它，最多仍能对上这么多。与对着它们的 Piece 连成一堆一堆，堆里的单另一边不全相同的，整堆留下；全相同的照对好的归，没有对上的那几张空着。
    const spare = some.filter((order) => mostPairs(list, equalTo, some.filter((item) => item !== order)) === most);
    const spareTo = (piece) => equalTo(piece).filter((order) => spare.includes(order));
    const heaps = connected(list.filter((piece) => spareTo(piece).length), (piece) => spareTo(piece).map((order) => order.key))
      .map((heap) => ({ list: heap.items, some: spare.filter((order) => heap.keys.has(order.key)) }));
    const unsure = heaps.filter((heap) => !sameOther(heap.some));
    if (unsure.length) result.seen.push(`几单几笔：说不准的留下，${unsure.flatMap((heap) => heap.list).length < list.length ? '其余照归' : '全都留下'}`);
    if (unsure.length < heaps.length) result.seen.push('几单几笔：对不满而另一边相同，照归');
    // 其余的归出去。没有对上的：正在按整组合计归的留下，否则与它对着的单里单号最小的那张的一起。
    const sure = list.filter((piece) => !unsure.some((heap) => heap.list.includes(piece)) && (chosen.has(piece) || !isWhole));
    if (isWhole && list.some((piece) => !chosen.has(piece))) result.seen.push('几单几笔：按整组合计归，多出来的留到下一步');
    const altsOf = Map.groupBy(sure, (piece) => chosen.get(piece) || equalTo(piece)[0]);
    for (const [order, alts] of altsOf) {
      give(`几单几笔：${alts.length > 1 ? '一张有几个，只认一行' : '一个对一张'}`, 'own', [order], alts);
      leftOrders.delete(order);
      for (const piece of alts) leftPieces.delete(piece);
    }
    if (sure.length > altsOf.size && altsOf.size > 1) result.seen.push('几单几笔：多出来的与别的一起');
  }
  // 留下的只按它们之间的“对着”重新连成一组一组；对着的单都已经归出去了的，自己一组。
  const parts = connected([...leftPieces], (piece) => { const some = facing(piece, [...leftOrders]); return some.length ? some.map((order) => order.key) : [piece]; })
    .map(({ items: list, keys }) => ({ list, some: orders.filter((order) => keys.has(order.key)) }));
  for (const { list, some } of parts) {
    if (!some.length) leave('几单几笔：对着的都归出去了', list, some, 'gateway-mismatch');
    else if (list.length === 1 && some.length > 1) giveOne('几单几笔：只剩一个', some, list[0]);
    else if (!totalEquals(side, some, list, use)) leave('几单几笔：留下的对不上', list, some, 'gateway-mismatch');
    else if (some.length > 1) give('几单几笔：留下的整组', 'whole', some, [asOne(list)]);
    else give('几单几笔：留下的合成一笔归给只剩的一张', 'own', some, [asOne(list)]);
  }
  const linked = parts.filter(({ some }) => some.length);
  if (linked.length > 1) result.seen.push('几单几笔：留下的重新分成几组');
  if (linked.filter(({ list, some }) => totalEquals(side, some, list, use)).length > 1) result.seen.push('几单几笔：留下的不止一组合计相等');
  if (leftOrders.size && totalEquals(side, [...leftOrders], [...leftPieces], use) && parts.some(({ list, some }) => !totalEquals(side, some, list, use))) result.seen.push('几单几笔：留下的全部合计相等，分开看却不等');
  return result;
}
// 先看整组：uses 里第一种合计相等的金额，照它归；每个 Piece 都归出去了才算数，否则 result 为 null。
function giveWhole(side, orders, pieces, uses) {
  const use = uses.find((kind) => totalEquals(side, orders, pieces, kind)) || null;
  const result = use && giveOut(side, orders, pieces, use, true);
  return { use, result: result && !result.left.length ? result : null };
}
// 第 2 条：一组怎么归。1 张单、1 个 Piece 直接归；整组合计相等又归得完的就是结果；否则先按含费金额归，对不上的每一堆再按发生额归一遍。
function settle(side, orders, pieces) {
  if (orders.length === 1 && pieces.length === 1) return { made: [{ kind: 'own', side, orders, alts: pieces, use: null }], left: [], seen: ['一单一笔'] };
  const { use, result: whole } = giveWhole(side, orders, pieces, ['fee', 'amt']);
  if (whole) return { ...whole, seen: [`先看整组：按${use === 'fee' ? '含费金额' : '发生额'}归完${use === 'amt' && new Set(pieces.map(({ fee, amt }) => fee === amt)).size > 1 ? '，有的有手续费、有的没有' : ''}`, ...whole.seen] };
  const first = giveOut(side, orders, pieces, 'fee', false);
  const result = { made: [...first.made], left: [], seen: [`先看整组：${use ? '合计相等却归不完' : '两种合计都不等'}，改走两遍`, ...first.seen] };
  for (const heap of first.left) {
    if (heap.reason === 'gateway-ambiguous' && giveOut(side, heap.some, heap.list, 'amt', false).made.length) result.seen.push('第二遍：按含费分不出的不再归，按发生额倒归得成');
    if (heap.reason !== 'gateway-mismatch' || !heap.some.length) { result.left.push(heap); continue; }
    const { use: total, result: all } = giveWhole(side, heap.some, heap.list, ['amt']);
    const second = all || giveOut(side, heap.some, heap.list, 'amt', false);
    const isOne = heap.some.length === 1 && heap.list.length === 1;
    if (total && !all) result.seen.push('第二遍：发生额合计相等却归不完，再归一次');
    if (all && all.seen.includes('几单几笔：按整组合计归，多出来的留到下一步')) result.seen.push('第二遍：发生额合计相等，多出来的留到下一步');
    // 全都仍对不上的照第一遍的，原因相同。
    if (!second.made.length && second.left.every(({ reason }) => reason === 'gateway-mismatch')) { result.left.push(heap); result.seen.push(`第二遍：${isOne ? '一对一，金额不等' : '全都对不上'}`); continue; }
    result.made.push(...second.made);
    result.left.push(...second.left);
    result.seen.push(`第二遍：${isOne ? '一对一，金额相等' : !second.left.length ? '归完了' : second.made.length ? '归成了一部分' : '等于几张，分不出是哪张'}`, ...second.seen);
  }
  return result;
}

// 一张网关单、两边的 Unit 要找的四个值：§5.1 的表。没有网关单的 order 给 null。另一边没有金额、自己这边与网关单又不同的不成票，返回 null。
function termsOf(order, units) {
  const gate = (side) => (has(order?.[side]) ? moneyOf(order[side]) : null);
  const moneys = (side) => [...new Set(units[side].alts.map(({ rows }) => feeOf(rows)))].map((amt) => ({ cur: units[side].cur, amt })); // 各种含费合计，按先后
  // 一段：counts 的各边用流水，其余用网关单；每种组合一项，先按卖出、再按买入的先后。
  const part = (counts) => { const [sells, buys] = SIDES.map((side) => (counts.includes(side) ? moneys(side) : [gate(side)])); return sells.flatMap((sell) => buys.map((buy) => ({ sell, buy, counts }))); };
  const sides = SIDES.filter((side) => units[side]);
  if (sides.length > 1) return { keys: [sides, ...sides.filter((side) => gate(otherSide(side))).map((side) => [side])].flatMap(part), otherCur: '' };
  const [side] = sides;
  if (!order || gate(otherSide(side))) return { keys: part(sides), otherCur: '' };
  const [{ rows }] = units[side].alts;
  return [feeOf(rows), addAmounts(rows.map((row) => row.amt))].some((amt) => sameMoney(order[side], { cur: units[side].cur, amt })) ? { keys: part(sides), otherCur: order[otherSide(side)]?.cur || '' } : null;
}

function referenceBundle({ rows, orders }, on = nothing) {
  const gateways = new Map(orders.map((order) => [order.key, order]));
  const [tickets, blocks, blocked] = [[], [], []];
  // 没有归成的：有 bad 的行不论从哪条路来的，都写它自己的原因。
  const refuse = (list, reason) => {
    for (const row of list) { blocked.push({ rows: [row], reason: row.bad || reason, note: '' }); on(`不能配：${row.bad || reason}`); }
    if (list.some((row) => row.bad) && reason !== 'merged-incomplete') on(`bad：没有归成（${reason}），写自己的原因`);
  };
  const rowsIn = (some) => some.flatMap((item) => item.alts.flatMap((piece) => piece.rows));
  // 6. 有一行 bad 的 Piece 整个去掉，还有剩下的照用；一个不剩的，这一笔不用。3. 剩下的含费合计不同的，都留着。
  const usable = (item) => {
    const alts = [...item.alts].sort(pieceOrder);
    const kept = alts.filter((piece) => piece.rows.every((row) => !row.bad));
    for (const piece of alts) if (!kept.includes(piece)) refuse(piece.rows, 'merged-incomplete');
    if (kept.length < alts.length) on(`bad：${item.kind}，${kept.length ? '去掉以后其余照用' : '一个不剩'}`);
    if (!kept.length) return [];
    if (isVaried(alts) && !isVaried(kept)) on('bad：去掉以后只剩一种含费合计');
    if (isVaried(kept)) on(`含费合计不同：${item.kind === 'free' ? '没有网关单' : '对着网关单'}`);
    return [{ ...item, alts: kept, unit: asUnit(item.side, kept) }];
  };
  const unitsBy = (some) => ({ sell: some.find((item) => item.side === 'sell')?.unit || null, buy: some.find((item) => item.side === 'buy')?.unit || null });
  const ticketOf = (order, units, more) => ({ identity: order ? identityOf(order) : '', transfer: order ? order.transfer : false, orders: order ? [order] : [], units, keys: [], choices: [], otherCur: '', ...more });

  // 1. 合成 Piece。
  const pieces = [...Map.groupBy(rows, (row) => (row.merged && row.reconId ? JSON.stringify([row.side, row.reconId, row.channelKey, row.cur]) : row)).values()].map(pieceOf);
  const linked = pieces.filter((piece) => piece.keys.length);
  if (pieces.some((piece) => piece.rows.length > 1)) on('合并账单合成一个 Piece');
  if (linked.some((piece) => piece.rows.some((row) => row.orders.length < piece.keys.length))) on('合并账单的几行对着的不同');
  // 2. 与网关单对：卖出、买入分开，一组一组归。
  const groups = SIDES.flatMap((side) => connected(linked.filter((piece) => piece.rows[0].side === side), (piece) => piece.keys).map(({ items: list, keys }) => {
    const some = [...keys].map((key) => gateways.get(key));
    const { made, left, seen } = settle(side, some, list);
    seen.forEach(on);
    for (const heap of left) refuse(heap.list.flatMap((piece) => piece.rows), heap.reason);
    return { side, some, made: made.flatMap(usable) };
  }));

  // 5. 凑成票：共用流水的几张单先成 Block。
  const items = groups.flatMap(({ made }) => made);
  const ownOf = (order) => items.filter((item) => item.kind === 'own' && item.orders[0] === order);
  const shared = items.filter((item) => item.kind === 'whole');
  for (const group of connected(shared, (item) => item.orders.map((order) => order.key))) {
    const members = [...new Set(group.items.flatMap((item) => item.orders))];
    const flows = (side) => [...group.items, ...members.flatMap(ownOf)].filter((item) => item.side === side);
    if (!members.every((order) => has(order.sell) && has(order.buy))) {
      refuse(rowsIn(SIDES.flatMap(flows)), 'gateway-ambiguous');
      on('整组：有单缺金额，不成立');
      continue;
    }
    // 独有的一边有几种含费合计的，分不出是哪一种：这一笔不用，这一边当作没有流水。
    for (const item of members.flatMap(ownOf).filter(({ alts }) => isVaried(alts))) {
      refuse(rowsIn([item]), 'gateway-ambiguous');
      items.splice(items.indexOf(item), 1);
      on('整组：独有的一边有几种含费合计');
    }
    const inside = members.map((order) => {
      const units = unitsBy(ownOf(order));
      const money = (side) => moneyOf(units[side] || order[side]);
      return ticketOf(order, units, { keys: [{ sell: money('sell'), buy: money('buy'), counts: SIDES.filter((side) => flows(side).some((item) => item.orders.includes(order))) }] });
    });
    const split = group.items.every(({ side, unit, orders: some }) => some.every((order) => order[side].cur === unit.cur) && addAmounts(some.map((order) => order[side].amt)) === unit.amt);
    // 按合计找一张平盘单用的票：每张票都有流水的一边用流水合计，否则用网关金额合计。
    const counts = SIDES.filter((side) => inside.every((ticket) => ticket.keys[0].counts.includes(side)));
    const sum = (side) => {
      const parts = counts.includes(side) ? flows(side).map((item) => item.unit) : members.map((order) => order[side]);
      return new Set(parts.map((part) => part.cur)).size === 1 ? { cur: parts[0].cur, amt: addAmounts(parts.map((part) => part.amt)) } : null;
    };
    // 这一边的每一笔各取一个 Piece，全部搭配各合成一个：认哪一行到配对时才定。搭配太多的只给一种，各笔都取最前的。
    const mixed = (side) => {
      const lists = flows(side).map((item) => item.alts);
      const isTooMany = lists.reduce((count, alts) => count * alts.length, 1) > MOST_MIXES;
      if (isTooMany) on('整组：搭配太多，只给一种');
      const mixes = (isTooMany ? lists.map(([first]) => [first]) : lists).reduce((some, alts) => some.flatMap((inside) => alts.map((piece) => [...inside, ...piece.rows])), [[]]);
      return { side, ...sum(side), alts: mixes.map(pieceOf).sort(pieceOrder).map(given) };
    };
    const total = counts.length && sum('sell') && sum('buy') ? { identity: togetherOf(members), transfer: false, orders: members, units: Object.fromEntries(SIDES.map((side) => [side, counts.includes(side) ? mixed(side) : null])),
      keys: [{ sell: sum('sell'), buy: sum('buy'), counts }], choices: [], otherCur: '',
      rest: SIDES.filter((side) => !counts.includes(side)).flatMap((side) => flows(side).map((item) => item.unit)) } : null; // 没到齐的那一边已有的几笔
    blocks.push({ tickets: inside, shared: group.items.map(({ side, unit, orders: some }) => ({ side, unit, members: some.map((order) => members.indexOf(order)) })), split, total });
    on(`整组：${split ? '能' : '不能'}拆开配`); on(`整组：${total ? '有' : '没有'} total`);
    if (total?.rest.length) on('整组：total 有没到齐的一边');
    if (total && counts.some((side) => total.units[side].alts.length > 1)) on('整组：total 有几种搭配');
    if (new Set(group.items.map((item) => item.side)).size > 1) on('整组：两边都有共用');
    if (members.some((order) => ownOf(order).length)) on('整组：有独有的一边');
  }
  const inBlocks = new Set(shared.flatMap((item) => item.orders)); // 不成立的整组也算
  for (const order of orders.filter((item) => !inBlocks.has(item) && ownOf(item).length)) {
    const [own, units] = [ownOf(order), unitsBy(ownOf(order))];
    const terms = termsOf(order, units);
    if (!terms) { refuse(rowsIn(own), 'gateway-mismatch'); on('票：网关单另一边没有金额，自己这边又不等'); continue; }
    tickets.push(ticketOf(order, units, terms));
    const [theirs, varied] = [order[otherSide(own[0].side)], own.filter(({ alts }) => isVaried(alts)).length];
    const name = own.length > 1 ? '两边都有流水' : has(theirs) ? '另一边取网关单' : '网关单另一边没有金额';
    on(`票：${name}${own.length > 1 ? `，${new Set(terms.keys.map(({ counts }) => counts.join())).size} 段 keys` : has(theirs) ? '' : `，${theirs?.cur ? '有' : '没有'}币种`}`);
    if (varied) on(`票：${name}，${own.length > 1 ? (varied > 1 ? '两边都有' : '一边有') : ''}几种含费合计`);
  }
  for (const { side, unit, orders: some } of items.filter((item) => item.kind === 'choices')) {
    const others = some.map((order) => order[otherSide(side)]).filter(has).map(moneyOf);
    const each = new Map(others.map((money) => [JSON.stringify(money), { [side]: moneyOf(unit), [otherSide(side)]: money, counts: [side] }])); // choices 的只有一个 Piece，含费合计只有一种
    if (!each.size) { refuse(rowsIn([unit]), 'gateway-ambiguous'); on('票：choices 一项都没有'); continue; }
    tickets.push(ticketOf(null, unitsBy([{ side, unit }]), { orders: some, choices: [...each.values()] }));
    if (each.size < some.length) on('票：choices 去掉重复或没有金额的');
  }

  // 4. 没有网关单的：单号等几项都相同的几个是一笔。与归成了的、有网关单的一个 Piece 又都相同的，是同一笔，只认有网关单的。
  const used = new Set(rowsIn([...tickets, ...blocks.flatMap((block) => block.tickets)].flatMap(({ units }) => [units.sell, units.buy]).concat(blocks.flatMap((block) => block.shared.map(({ unit }) => unit))).filter(Boolean)));
  const twin = (piece) => { const [{ side, reconId, channelKey }] = piece.rows; return reconId ? JSON.stringify([side, reconId, channelKey, piece.cur, piece.amt]) : piece; };
  for (const [key, alts] of Map.groupBy(pieces.filter((piece) => !linked.includes(piece)), twin)) {
    const same = linked.filter((piece) => twin(piece) === key);
    if (same.some((piece) => piece.rows.every((row) => used.has(row)))) { refuse(rowsIn([{ alts }]), 'repeat'); on('没有网关单：有网关单的是同一笔，重复'); continue; }
    if (same.length) on('没有网关单：同一笔有网关单的没有归成，照常');
    on(alts.length > 1 ? '没有网关单：只认一行' : '没有网关单：一个一笔');
    for (const { side, unit } of usable({ kind: 'free', side: alts[0].rows[0].side, orders: [], alts })) { const units = unitsBy([{ side, unit }]); tickets.push(ticketOf(null, units, termsOf(null, units))); }
  }

  // 7. 归法不止一种的几笔：归给一张单（不在 Block 里）的 Piece 与这一组的单，按归得给连成一组一组；这一边空着的也在里面，两边都空着的另建一张空票。
  const spares = new Map();
  const ticketFor = (order) => {
    const found = tickets.find((ticket) => ticket.orders.length === 1 && ticket.orders[0] === order);
    if (!found && !spares.has(order)) spares.set(order, ticketOf(order, { sell: null, buy: null }));
    return found || spares.get(order);
  };
  const pools = groups.flatMap(({ side, some, made }) => {
    const canTake = (order, { piece, use }) => piece.rows.every((row) => row.orders.includes(order.key)) && sameMoney(order[side], { cur: piece.cur, amt: piece[use] });
    const placed = made.filter((item) => item.kind === 'own' && item.use).flatMap(({ orders: [home], alts, use }) => alts.map((piece) => ({ piece, use, home })));
    // 归给 Block 里的单的不参与。原来归给的那张总是归得给：合并的几行对着的不同时，会有一行没有对着它。
    const open = some.filter((order) => !inBlocks.has(order));
    const list = placed.filter(({ home }) => open.includes(home)).map((item) => ({ ...item, to: open.filter((order) => order === item.home || canTake(order, item)).sort(byNumber) }));
    if (list.some((item) => item.to.length > 1 && !canTake(item.home, item))) on('换着归：有一行没有对着原来那张，仍在里面');
    if (list.length && some.some((order) => inBlocks.has(order))) on('换着归：在 Block 里的不参与');
    return connected(list, ({ to }) => to.map((order) => order.key)).flatMap(({ items: together }) => {
      if (!together.some(({ to }) => to.length > 1) || together.reduce((sum, { to }) => sum + to.length, 0) > MOST_FACING) return [];
      if (isVaried(together.map(({ piece }) => piece))) { on('换着归：含费合计不同，不换'); return []; }
      const members = [...new Set(together.flatMap(({ to }) => to))].sort(byNumber).map(ticketFor);
      on('换着归：归法不止一种');
      if (members.some(({ units }) => !units.sell && !units.buy)) on('换着归：有空票');
      if (members.some(({ units }) => !units[side] && units[otherSide(side)])) on('换着归：有这一边空着、另一边有流水的票');
      if (together.some(({ piece }) => !linked.includes(piece))) on('换着归：有几行合成的 Piece');
      return [{ side, tickets: members, facing: new Map(together.map(({ piece, to }) => [given(piece), to.map(ticketFor)])) }];
    });
  });
  if ([...spares.values()].some((ticket) => SIDES.every((side) => pools.some((pool) => pool.side === side && pool.tickets.includes(ticket))))) on('换着归：两边用同一张空票');
  return { tickets, blocks, pools, blocked };
}

// 第 7 条的后半：看着这一批的平盘单，把归法不止一种的几笔重归一次。每张票（空票也算）都要已经有 bounds 与 bound；直接改这些票，返回换好以后的全部票。
function referenceDeal({ tickets, pools }, orders, on = nothing) {
  const KINDS = [['origin', '原值'], ['rule', '规则']];
  // 一个 Piece 指到 some 里的哪几张平盘单，两种指向分开看。
  const aimed = {
    origin: ({ rows }, some) => { const ids = new Set(rows.map((row) => row.mainId).filter(Boolean)); return ids.size === 1 ? some.filter((order) => ids.has(order.mainId)) : []; },
    rule: ({ rows }, some) => some.filter((order) => rows.every((row) => row.rule && row.rule.refs.some((ref) => order.refs.includes(ref))))
  };
  const hasAim = ({ rows }) => rows.some((row) => row.mainId !== '' || row.rule); // 有指向，不论有没有指到
  const isEmpty = ({ units }) => !units.sell && !units.buy;
  const listed = [...new Set([...tickets, ...pools.flatMap((pool) => pool.tickets)])];
  const wereEmpty = new Set(listed.filter(isEmpty));
  const namesOf = (unit) => (unit ? unit.alts.map(({ rows }) => rows.map(({ id }) => id).sort().join()).sort().join(' ') : '');
  // 一张票归到 units 这样的流水时，side 那一边要找的平盘单；bound 不为空的只有那一张。
  const wantedBy = (ticket, units, side, bound) => {
    const other = otherSide(side);
    const { keys, otherCur } = termsOf(ticket.orders[0], units);
    const isSame = (key, order) => sameMoney(key[side], order[side]) && (bound !== null ? order.id === bound : key[other] ? sameMoney(key[other], order[other]) : !otherCur || order[other].cur === otherCur);
    return orders.filter((order) => keys.some((key) => key.counts.includes(side) && isSame(key, order)));
  };

  // 卖出、买入各换一遍，再照样来一遍。
  for (const time of [1, 2]) for (const pool of SIDES.flatMap((side) => pools.filter((item) => item.side === side))) {
    const [side, other] = [pool.side, otherSide(pool.side)];
    const pieces = [...pool.facing].map(([{ rows }, some]) => ({ ...pieceOf(rows), some })).sort(pieceOrder);
    if (pool.tickets.some(isEmpty)) on('换：有空票');
    if (pieces.some(({ rows }) => rows.length > 1 && !rows.every((row) => row.merged))) on('换：有几行合成的 Piece');
    // 各张票这一边要找的平盘单，与另一边指到其中的谁；换这一边的时候都不会变。
    const line = pool.tickets.map((ticket) => {
      const bound = ticket.units[other] ? null : ticket.bounds[side];
      const wanted = wantedBy(ticket, { ...ticket.units, [side]: asUnit(side, [pieces[0]]) }, side, bound); // 几笔的含费合计都相同，拿哪一笔来看都一样
      const theirs = ticket.units[other]?.alts || [];
      // 另一边的几笔里，单独就能按原值认到平盘单的，写的是哪几个值。
      const mains = theirs.flatMap((piece) => aimed.origin(piece, wantedBy(ticket, { [side]: null, [other]: asUnit(other, [pieceOf(piece.rows)]) }, other, ticket.bounds[other]))).map((order) => order.mainId);
      const needed = wanted.filter((order) => order.need[side]);
      const earliest = (days) => Math.min(...days.map((day) => day ?? Infinity), Infinity); // 没有的、认不出的排最后
      const sure = bound !== null ? wanted : theirs.flatMap((piece) => aimed.origin(piece, wanted)); // 另一边按原值指到的，或以前就配给了的那一张
      return { ticket, wanted, mains, gate: ticket.orders[0], hasNeed: needed.length > 0, isHalf: theirs.length > 0 || bound !== null, due: earliest(needed.map((order) => order.days.settle)), arrived: earliest(theirs.flatMap(({ rows }) => rows.map((row) => row.bill))),
        isAimed: bound !== null || theirs.some(hasAim), sure, aims: [...sure, ...theirs.filter((piece) => bound === null && !aimed.origin(piece, wanted).length).flatMap((piece) => aimed.rule(piece, wanted))] };
    });
    // 原值在它归得给的哪张票上指得到，就只看原值；都指不到的看规则。
    const kindOf = new Map(pieces.map((piece) => [piece, line.some(({ ticket, wanted }) => piece.some.includes(ticket) && aimed.origin(piece, wanted).length) ? 'origin' : 'rule']));
    // 票的先后。甲：交割日期早的在前，再按另一边的流水哪张先到，再按单号；乙：平盘单还缺这一边的、另一边已有流水或已配给了谁的在前，再按甲。
    const byDay = (a, b) => (a === b ? 0 : a - b);
    const first = (a, b) => byDay(a.due, b.due) || byDay(a.arrived, b.arrived) || byNumber(a.gate, b.gate);
    const second = (a, b) => b.hasNeed - a.hasNeed || b.isHalf - a.isHalf || first(a, b);
    const facedBy = (piece) => line.filter(({ ticket }) => piece.some.includes(ticket));
    // 一笔指到这张票要找的哪几张平盘单，不算 used 里的；般配不般配：与另一边指到的有共同的一张 0，另一边没有指向 1，其余 2。
    const pointsTo = (piece, { wanted }, used = []) => aimed[kindOf.get(piece)](piece, wanted).filter((order) => !used.includes(order));
    const fitOf = (piece, at, used) => (pointsTo(piece, at, used).some((order) => at.aims.includes(order)) ? 0 : at.isAimed ? 2 : 1);
    const isFirm = (piece, at, used) => pointsTo(piece, at, used).some((order) => at.sure.includes(order)); // 般配 0 里准的
    const isAimedAt = (piece, at) => pointsTo(piece, at).length > 0 && fitOf(piece, at) < 2;
    const isAvoided = (piece, at) => hasAim(piece) && at.isAimed && fitOf(piece, at) > 0;

    const given = new Map(); // Piece → line 里的一项
    const kept = new Set(); // 留到最后一步的 Piece
    const left = () => pieces.filter((piece) => !given.has(piece) && !kept.has(piece));
    const open = (some) => some.filter((at) => ![...given.values()].includes(at)); // 还空着的
    // 归给它以后，some 里其余空着的仍各有一笔（没有给 some 的：全部仍凑得满 M 张）才归。
    const most = mostPairs(pieces, facedBy, line);
    const tryGive = (piece, at, some = null) => {
      given.set(piece, at);
      const isFine = some ? mostPairs(left(), facedBy, open(some)) === open(some).length : given.size + mostPairs(left(), facedBy, open(line)) === most;
      if (!isFine) { given.delete(piece); on('换：归给它别的票就凑不满，不归'); }
      return isFine;
    };

    // 1. 有指到的先归：般配 0 的先做完，再做 1 的。一张平盘单只让一笔这样归，记下是哪张，后面的不再算指到它。
    const because = new Map(); // line 里的一项 → 归好时记下的平盘单
    // at 上已经有前面的一笔：那一笔照记下的平盘单看，能同样好地改归别的空票，两笔都归得成，就让它改过去。
    const tryMove = (piece, at) => {
      const [[holder], order] = [[...given].find(([, item]) => item === at), because.get(at)];
      const gradeAt = (item) => [item.aims.includes(order) ? 0 : item.isAimed ? 2 : 1, item.sure.includes(order)].join();
      for (const next of open(facedBy(holder)).filter((item) => pointsTo(holder, item).includes(order) && gradeAt(item) === gradeAt(at)).sort(second)) {
        given.set(holder, next);
        if (tryGive(piece, at)) { because.delete(at); because.set(next, order); return true; }
        given.set(holder, at);
      }
      return false;
    };
    for (const fit of [0, 1]) for (const [kind, name] of KINDS) for (const piece of left().filter((item) => kindOf.get(item) === kind)) {
      const used = [...because.values()];
      const hits = facedBy(piece).filter((at) => pointsTo(piece, at, used).length && fitOf(piece, at, used) === fit).sort(second);
      const some = open(hits);
      if (!some.length && open(facedBy(piece)).some((at) => pointsTo(piece, at).length && fitOf(piece, at) === fit)) on('换：①指到的平盘单已经归好一笔，不再算');
      // 准的先试完，再试其余的；都是空着的在前，挪得开的在后。
      const tries = [true, false].flatMap((firm) => { const part = hits.filter((at) => isFirm(piece, at, used) === firm); return [...open(part).map((at) => [at, tryGive]), ...part.filter((at) => !some.includes(at)).map((at) => [at, tryMove])]; });
      const taken = tries.find(([item, way]) => way(piece, item));
      if (!taken) continue;
      const at = taken[0];
      if (taken[1] === tryMove) on('换：①前面的一笔挪开');
      const points = pointsTo(piece, at, used).filter((order) => fit === 1 || (isFirm(piece, at, used) ? at.sure : at.aims).includes(order)).sort((a, b) => byText(a.no, b.no) || a.id - b.id);
      because.set(at, points[0]);
      on(`换：①${name}指到的，般配 ${fit}`);
      if (points.length > 1) on('换：①指到几张平盘单，记先后在前的');
      if (fit === 0 && !at.ticket.units[other]) on('换：①另一边以前就配给了它指到的那张');
      if (some.includes(at) && [...some].sort(first)[0] !== at) on('换：①指到几张票，按乙不按甲');
      if (some.includes(at) && some[0] !== at && isFirm(piece, at, used)) on('换：①指到几张票，准的在前，不按乙');
    }
    for (const piece of left()) if (open(facedBy(piece)).some((at) => pointsTo(piece, at).length && fitOf(piece, at) === 2)) on('换：①指到了却般配 2，不归');
    // 2. 其余的填哪几张：按乙逐张看，合不来的最后看，选得上的就选。
    const choose = (order) => open(line).sort(order).reduce((some, at) => (mostPairs(left(), facedBy, [...some, at]) > some.length ? [...some, at] : some), []);
    const mainsIn = ({ rows }) => new Set(rows.map((row) => row.mainId).filter(Boolean));
    const others = left();
    // 合不来的：另一边认得到平盘单，对着它的各笔写的却都是别的值。
    const clashes = new Set(open(line).filter((at) => at.mains.length && others.filter((piece) => piece.some.includes(at.ticket)).every((piece) => { const own = mainsIn(piece); return own.size > 1 || (own.size === 1 && !at.mains.some((main) => own.has(main))); })));
    const byClash = (a, b) => clashes.has(a) - clashes.has(b);
    const third = (a, b) => byClash(a, b) || second(a, b);
    const chosen = choose(third);
    const isOther = (some) => some.some((at) => !chosen.includes(at));
    if (isOther(choose((a, b) => byClash(a, b) || b.isHalf - a.isHalf || first(a, b)))) on('换：②平盘单不缺这一边的，后填');
    if (isOther(choose(second))) on('换：②合不来的，后填');
    if (isOther(choose((a, b) => byClash(a, b) || b.hasNeed - a.hasNeed || first(a, b)))) on('换：②另一边已有流水或已配给了谁的，先填');
    if (isOther(choose((a, b) => byClash(a, b) || b.hasNeed - a.hasNeed || b.isHalf - a.isHalf || byDay(a.arrived, b.arrived) || byNumber(a.gate, b.gate)))) on('换：②交割日期早的，先填');
    if (isOther(choose((a, b) => byClash(a, b) || b.hasNeed - a.hasNeed || b.isHalf - a.isHalf || byDay(a.due, b.due) || byNumber(a.gate, b.gate)))) on('换：②另一边的流水先到的，先填');
    if (open(line).sort(third).slice(0, chosen.length).some((at) => !chosen.includes(at))) on('换：②没有流水归得给的，跳过');
    // 3. 用哪几笔去填：没有指到过的在前，指到过的在后，逐个看能不能一笔对一张归进选中的票。指到过而没有选中的，留到最后一步。
    const hadAim = (piece) => facedBy(piece).some((at) => isAimedAt(piece, at));
    const [aimless, repeats] = [left().filter((piece) => !hadAim(piece)), left().filter(hadAim)];
    const fillers = [...aimless, ...repeats].reduce((some, piece) => (mostPairs([...some, piece], facedBy, chosen) > some.length ? [...some, piece] : some), []);
    for (const piece of repeats) if (!fillers.includes(piece)) kept.add(piece);
    if (kept.size) on('换：③指到过的，留到最后');
    if (repeats.length > kept.size) on(`换：③指到过的，${aimless.length ? '别的不够，' : ''}拿去填别的票`);
    if (kept.size && aimless.some((piece) => repeats.some((item) => kept.has(item) && pieceOrder(item, piece) < 0))) on('换：③没有指到过的先填，不论先后');
    // 4. 有指向的，避开另一边另有指向的票；按乙从后往前，把前面的让给别的。
    for (const piece of left().filter(hasAim)) {
      const some = open(chosen).filter((at) => facedBy(piece).includes(at)).sort(second).reverse();
      const free = some.filter((at) => !isAvoided(piece, at));
      const at = free.find((item) => tryGive(piece, item, chosen));
      if (at && free.length < some.length) on('换：④避开，归给别的');
      if (at && at !== free.at(-1)) on('换：④从后往前，把前面的让给别的');
      if (!at && free.length < some.length) on('换：④要避开的都避不开，先放着');
    }
    // 5. 其余的一笔对一张，把选中的都填上。
    const rest = open(chosen);
    if (rest.length) on('换：⑤其余的一笔对一张');
    for (const [piece, at] of assignMost(left(), (item) => rest.filter((at) => facedBy(item).includes(at)).sort(first), rest)) given.set(piece, at);
    // 6. 多出来的与已经填上的一张一起，只认一行：有指到的，先看第 1 步里就是因为这张平盘单归好的那张票。
    const filled = new Set(given.values());
    for (const piece of pieces.filter((item) => !given.has(item))) {
      const some = facedBy(piece).filter((at) => filled.has(at));
      const points = some.filter((at) => isAimedAt(piece, at)).map((at) => ({ at, isSame: pointsTo(piece, at).includes(because.get(at)), fit: fitOf(piece, at), isFirm: isFirm(piece, at) }));
      const rank = (withSame, withFirm = true) => [...points].sort((a, b) => (withSame && b.isSame - a.isSame) || a.fit - b.fit || (withFirm && b.isFirm - a.isFirm) || second(a.at, b.at))[0];
      const far = ({ due }) => (piece.bill === Number.MAX_SAFE_INTEGER || due === Infinity ? Infinity : Math.abs(piece.bill - due));
      const nearest = (list) => [...list].sort((a, b) => byDay(far(a), far(b)) || first(a, b))[0];
      const free = some.filter((at) => !isAvoided(piece, at));
      const at = points.length ? rank(true).at : nearest(free.length ? free : some);
      given.set(piece, at);
      if (points.length) {
        on(`换：⑥多出来的，有指到的，般配 ${rank(true).fit}`);
        if (rank(true).isSame) on('换：⑥多出来的，与因为同一张平盘单归好的一起');
        if (rank(false).at !== at) on('换：⑥多出来的，与因为同一张平盘单归好的一起，不按般配');
        if (rank(true, false).at !== at) on('换：⑥多出来的，准的在前，不按乙');
      } else {
        on('换：⑥多出来的，日期最近的');
        if (some.some((item) => pointsTo(piece, item).length)) on('换：⑥多出来的，指到的都般配 2，当作没有指到');
        if (at !== nearest(some)) on('换：⑥多出来的，避开另有指向的票');
        if (at !== [...(free.length ? free : some)].sort(first)[0]) on('换：⑥多出来的，日期最近的不是甲里最前的');
      }
    }

    for (const at of line) {
      const alts = pieces.filter((piece) => given.get(piece) === at);
      if (alts.length && !at.ticket.units[side]) on('换：空着的一边归到了流水');
      const unit = alts.length ? asUnit(side, alts) : null;
      if (time === 2 && namesOf(unit) !== namesOf(at.ticket.units[side])) on('换：第二遍与头一遍归得不同');
      at.ticket.units = { ...at.ticket.units, [side]: unit };
    }
  }

  const dealt = listed.filter((ticket) => !isEmpty(ticket));
  if (listed.some((ticket) => isEmpty(ticket) && !wereEmpty.has(ticket))) on('换：两边都空了的票，去掉');
  if (dealt.some((ticket) => wereEmpty.has(ticket))) on('换：空票归到了流水，加进来');
  for (const ticket of dealt.filter((item) => pools.some((pool) => pool.tickets.includes(item)))) {
    const sides = SIDES.filter((side) => ticket.units[side]);
    const bound = sides.length > 1 ? null : ticket.bounds[sides[0]];
    if (bound !== ticket.bound) on(`换：bound 重定，${bound === null ? '不再绑定' : '绑定了'}`);
    Object.assign(ticket, termsOf(ticket.orders[0], ticket.units), { bound });
  }
  return dealt;
}
// 给待确认的流水留着的（§5.4 的 shadows）：它们与已确认的一起归笔（第一个参数是归出来的，还没有换着归），含它们的票、整组各张票与 total 要找的四个值；
// 含它们的 pool（在哪张票的哪一边都算），里面各张票（空票也算）再按在 pool 里的各边都归到了流水看一次，换着归以后归到哪张都留得住。isWaiting(行) 说是不是待确认的。返回 [Key]。
function waitingKeys({ tickets, blocks, pools }, isWaiting) {
  const isIn = (unit) => Boolean(unit) && unit.alts.some(({ rows }) => rows.some(isWaiting));
  const holds = ({ units }) => SIDES.some((side) => isIn(units[side]));
  const kept = [...tickets.filter(holds),
    ...blocks.filter((block) => [...block.shared.map(({ unit }) => unit), ...block.tickets.flatMap(({ units }) => [units.sell, units.buy])].some(isIn)).flatMap((block) => [...block.tickets, block.total])].filter(Boolean);
  const moved = pools.filter((pool) => pool.tickets.some(holds)).flatMap((pool) => pool.tickets);
  const swapped = [...new Set(moved)].flatMap((ticket) => {
    const units = { ...ticket.units };
    for (const { side, tickets: some, facing } of pools) if (some.includes(ticket)) units[side] = asUnit(side, [pieceOf([...facing.keys()][0].rows)]); // 几笔的含费合计都相同，拿哪一笔来看都一样
    return termsOf(ticket.orders[0], units).keys;
  });
  return [...kept.flatMap((ticket) => [...ticket.keys, ...ticket.choices]), ...swapped];
}

// 与各数组先后无关的写法：行只留 id，Block 的 members 换成网关单标识，blocked 逐行写原因。一个 Piece 里几行的先后、alts 的先后、total 的 transfer（一律为假）不比。
// pools 里的票写标识与它是不是 tickets 里的那一张；空票另列，同一张单只有一张。
function canonicalBundle({ tickets, blocks, pools, blocked }) {
  const sorted = (list) => list.map((item) => [JSON.stringify(item), item]).sort((a, b) => byText(a[0], b[0])).map(([, item]) => item);
  const money = (value) => (value ? moneyOf(value) : null);
  const key = ({ sell, buy, counts }) => ({ sell: money(sell), buy: money(buy), counts: [...counts].sort(byText) });
  const piece = ({ rows }) => rows.map((row) => row.id).sort(byText);
  const unit = (value) => (value ? { side: value.side, ...moneyOf(value), alts: sorted(value.alts.map(piece)) } : null);
  const gate = (value) => ({ identity: value.identity, transfer: value.transfer, orders: value.orders.map((order) => order.key).sort(byText), units: { sell: unit(value.units.sell), buy: unit(value.units.buy) } });
  const ticket = (value) => ({ ...gate(value), keys: value.keys.map(key), choices: sorted(value.choices.map(key)), otherCur: value.otherCur });
  const known = (value) => [value.identity, tickets.includes(value)];
  return {
    tickets: sorted(tickets.map(ticket)),
    blocks: sorted(blocks.map((block) => ({ tickets: sorted(block.tickets.map(ticket)), split: block.split, total: block.total ? { ...ticket(block.total), transfer: null, rest: sorted(block.total.rest.map(unit)) } : null,
      shared: sorted(block.shared.map(({ side, unit: whole, members }) => ({ side, unit: unit(whole), members: members.map((at) => block.tickets[at].orders[0].key).sort(byText) }))) }))),
    pools: sorted(pools.map(({ side, tickets: some, facing }) => ({ side, tickets: sorted(some.map(known)), facing: sorted([...facing].map(([alt, to]) => [piece(alt), sorted(to.map(known))])) }))),
    empties: sorted([...new Set(pools.flatMap((pool) => pool.tickets))].filter((value) => !tickets.includes(value)).map(gate)),
    blocked: sorted(blocked.flatMap(({ rows, reason }) => rows.map((row) => ({ row: row.id, reason }))))
  };
}

// —— 日期（§5.2）：相差天数 = 流水日期 − 平盘单日期 ——

function createDates({ dates, direction }) {
  const preferred = (gap) => (direction === 'late' ? gap >= 0 : direction === 'early' ? gap <= 0 : true);
  // 先优先方向的，再绝对值小的，再晚的；没有天数的排最后。
  const rank = (gap) => (gap === null ? [1, 0, 0, 0] : [0, preferred(gap) ? 0 : 1, Math.abs(gap), -gap]);
  const closest = (gaps) => [...gaps].sort((a, b) => compareLists(rank(a), rank(b)))[0];
  const linesOf = (level, side, row, order) => ['bill', 'value'].filter((name) => dates[side][level][name].enabled).map((name) => {
    const line = dates[side][level][name];
    const day = order.days[line.orderDate === 'value' ? `${side}Value` : line.orderDate];
    return { ...line, gap: row[name] === null || day === null ? null : row[name] - day };
  });
  const met = (level, side, row, order) => linesOf(level, side, row, order).filter(({ gap, relation, lateDays, earlyDays }) => gap === 0
    || (gap > 0 && ['late', 'either'].includes(relation) && gap <= lateDays) || (gap !== null && gap < 0 && ['early', 'either'].includes(relation) && -gap <= earlyDays)).map((line) => line.gap);
  // 不看天数与先后关系时的几个相差天数，认不出的去掉。用哪几行：启用的模糊行，模糊都停用的用精准行。
  const gapsOf = (level, side, row, order) => linesOf(level, side, row, order).map((line) => line.gap).filter((gap) => gap !== null);
  const measured = (side, row, order) => gapsOf(['bill', 'value'].some((name) => dates[side].fuzzy[name].enabled) ? 'fuzzy' : 'exact', side, row, order);
  const rowGap = (side, row, order) => {
    const [exact, fuzzy] = [met('exact', side, row, order), met('fuzzy', side, row, order)];
    return exact.length ? { exact: true, gap: closest(exact) } : fuzzy.length ? { exact: false, gap: closest(fuzzy) } : null;
  };
  const ruleGap = (side, row, order, { lateDays, earlyDays }) => {
    const gaps = measured(side, row, order).filter((gap) => gap <= lateDays && -gap <= earlyDays);
    return gaps.length ? { exact: met('exact', side, row, order).length > 0, gap: closest(gaps) } : null;
  };
  const freeGap = (side, row, order) => { const own = measured(side, row, order); const gaps = own.length ? own : gapsOf('exact', side, row, order); return { exact: met('exact', side, row, order).length > 0, gap: gaps.length ? closest(gaps) : null }; };
  // 一笔几行的：每一行都有才算；全都精准才精准；取最晚到账的。
  const combine = (list) => (list.some((date) => date === null) ? null
    : { exact: list.every((date) => date.exact), gap: list.some((date) => date.gap === null) ? null : Math.max(...list.map((date) => date.gap)) });
  // 几个可选的取最好的：先精准，再同上，都相同的比整串 BizId。
  const better = (a, b) => compareLists([a.exact ? 0 : 1, ...rank(a.gap)], [b.exact ? 0 : 1, ...rank(b.gap)]) || byNames(namesOf(a.piece.rows), namesOf(b.piece.rows));
  return { rowGap, ruleGap, freeGap, combine, best: (list) => [...list].sort(better)[0] || null };
}
// 每一轮的范围 [最早, 最晚]，一轮比一轮宽；精准的总在第一轮。
const roundsOf = (direction, near) => ({ late: [[0, near], [0, Infinity], [-near, Infinity], [-Infinity, Infinity]], early: [[-near, 0], [-Infinity, 0], [-Infinity, near], [-Infinity, Infinity]],
  either: [[-near, near], [-Infinity, Infinity]] })[direction];

// —— 配对（§5.4）——

// 穷举：平盘单 id 从小到大，逐张给一张还没有用的票（票 id 从小到大）或空着，取（精准的边多、边多、天数少、写法不同的少）；一样好的取排在前面的。
function bestMatching(edges) {
  const orders = [...new Set(edges.map((edge) => edge.order.id))].sort((a, b) => a - b);
  const tickets = [...new Set(edges.map((edge) => edge.entry.id))].sort((a, b) => a - b);
  assert.ok(tickets.length <= 20, '对照实现只能穷举 20 张票以内的');
  const better = (a, b) => compareLists([b[0], b[1], a[2], a[3]], [a[0], a[1], b[2], b[3]]) < 0;
  const known = new Map();
  const search = (at, used) => {
    if (at === orders.length) return { value: [0, 0, 0, 0], edges: [] };
    const state = `${at} ${used}`;
    if (known.has(state)) return known.get(state);
    let best = null;
    for (const edge of edges.filter((item) => item.order.id === orders[at]).sort((a, b) => a.entry.id - b.entry.id)) {
      const bit = 1 << tickets.indexOf(edge.entry.id);
      if (used & bit) continue;
      const rest = search(at + 1, used | bit);
      const value = rest.value.map((part, index) => part + edge.value[index]);
      if (!best || better(value, best.value)) best = { value, edges: [edge, ...rest.edges] };
    }
    const skipped = search(at + 1, used);
    if (!best || better(skipped.value, best.value)) best = skipped;
    known.set(state, best);
    return best;
  };
  return search(0, 0);
}

// 几张票都要配上（同一张平盘单只用一次）的穷举：精准的边多、天数少、写法不同的少；配不齐为 null。
function bestForAll(members, edges) {
  let best = null;
  const rank = ([exact, , days, raw]) => [-exact, days, raw];
  const search = (at, picked, value) => {
    if (at === members.length) { if (!best || compareLists(rank(value), rank(best.value)) < 0) best = { value, edges: picked }; return; }
    for (const edge of edges.filter(({ entry, order }) => entry === members[at] && !picked.some((item) => item.order === order))) search(at + 1, [...picked, edge], value.map((part, index) => part + edge.value[index]));
  };
  search(0, [], [0, 0, 0, 0]);
  return best;
}

// 从头推演一遍。decide(求解的名目, 允许的边, 穷举的最优) 决定这一次用哪几条边：对照实现自己跑时用最优的那个，核对时用对方 trace 里的。
function runMatch({ profile, orders: givenOrders, tickets, blocks, shadows, vetoes }, decide, on) {
  const dates = createDates(profile);
  const orders = givenOrders.map((order) => ({ ...order, taken: { sell: false, buy: false }, kept: { sell: false, buy: false }, who: { ...order.holders } })).sort((a, b) => a.id - b.id);
  const pairs = [];
  const lastRefused = new Map(); // 被“一群”挡住的票 → 最后一次与它有边的平盘单

  const isPointed = (unit) => unit.alts.some((piece) => piece.rows.some((row) => row.rule));
  const pointsTo = (piece, order) => piece.rows.every((row) => row.rule && row.rule.refs.some((ref) => order.refs.includes(ref)));
  // 一笔里写着的原值：没有写的行不看；写着两个不同的为 null。
  const originOf = ({ rows }) => { const said = rows.filter((row) => row.mainId); return said.every((row) => row.mainId === said[0].mainId) ? (said.length ? said[0].mainId : '') : null; };
  const vetoed = (piece, order) => vetoes.some((veto) => veto.order === order.id && piece.rows.some((row) => row.id === veto.row));
  // 有几种含费合计的 Unit，只有与这一项 key 相同的 Piece 才是；只有一种的不看（Block 里共用的那一笔，合计本来就不是一张单的金额）。
  const paidAs = (unit, side, key) => (isVaried(unit.alts) ? unit.alts.filter((piece) => feeOf(piece.rows) === key[side].amt) : unit.alts);

  // 一项 key 与平盘单对不对得上（条件 1）。bound 的只有那一张，只比有流水的各边；只比一边的另看 otherCur。
  function fits({ ticket, stage, bound }, order, key) {
    if (bound !== null) return order.id === bound && key.counts.every((side) => sameMoney(key[side], order[side]));
    if (stage === 'four') return fourSame(key, order);
    const [side] = key.counts;
    return sameMoney(key[side], order[side]) && (!ticket.otherCur || order[otherSide(side)].cur === ticket.otherCur);
  }
  // 每张票连同两边的流水（共用的也算）、所用的几项 keys、算四个值还是只比一边。own：只看它自己的流水，算规则还是日期那一步。
  // owner：它自己，或它所在的 Block；done、home（属于哪一步）记在 owner 上。
  function entryOf(ticket, units, owner) {
    const { id, identity, keys, bound = null } = ticket;
    const entry = { id, ticket, units, identity, bound, sides: SIDES.filter((side) => units[side]), whole: false };
    entry.flows = [...entry.sides.map((side) => units[side]), ...(ticket.rest || [])]; // 按合计的，没到齐那一边已有的几笔也看它们指着谁
    entry.own = entry.flows.some(isPointed) ? 'rule' : 'date';
    entry.owner = owner || Object.assign(entry, { done: false, home: entry.own });
    entry.stage = bound !== null || !keys.length || (keys[0].sell && keys[0].buy) ? 'four' : 'one';
    // 只比一边的都用。四个值的只留有平盘单的几项，里面有两边都算的就只用两边都算的，没有才只算卖、只算买的一起用；bound 的有流水的各边都算，只有一段。
    const real = keys.filter((key) => entry.stage === 'one' || orders.some((order) => fits(entry, order, key))); // bound 为 -1 的没有这张平盘单，自然没有
    entry.keys = real.some(({ counts }) => counts.length === 2) ? real.filter(({ counts }) => counts.length === 2) : real;
    return entry;
  }
  // 配给这张平盘单用哪一项：所用的几项四个值各不相同，至多一项。itemsOf 是看“四个值有没有相同的”时算的各项。
  const keyFor = (entry, order) => entry.keys.find((key) => fits(entry, order, key));
  const itemsOf = (entry) => (entry.ticket.choices.length ? entry.ticket.choices : entry.keys);
  const alone = tickets.map((ticket) => entryOf(ticket, ticket.units, null));
  const groups = [...blocks].sort((a, b) => a.id - b.id).map((block) => {
    const units = [...block.tickets.flatMap((ticket) => [ticket.units.sell, ticket.units.buy]), ...block.shared.map((item) => item.unit)].filter(Boolean);
    const group = { id: block.id, units, done: false, home: units.some(isPointed) ? 'rule' : 'date', dead: block.tickets.some((ticket) => ticket.bound === -1) };
    group.members = block.tickets.map((ticket, at) => {
      const unitOf = (side) => ticket.units[side] || block.shared.find((item) => item.side === side && item.members.includes(at))?.unit || null;
      return entryOf(ticket, { sell: unitOf('sell'), buy: unitOf('buy') }, group);
    }).sort((a, b) => a.id - b.id);
    group.isRuled = group.members.every(({ own }) => own === 'rule'); // 每张票都有被指到的，才按规则配
    // 能拆开配：每张票的四个值都有平盘单，同样四个值的票有几张，平盘单就至少有几张（bound 的只看那一张）。
    group.splits = block.split && group.members.every(({ keys: [key], bound }) => key && (bound !== null
      || group.members.filter((other) => other.bound === null && other.keys.length && fourSame(other.keys[0], key)).length <= orders.filter((order) => fourSame(key, order)).length));
    group.total = block.total && { ...entryOf({ ...block.total, id: block.id, bound: null }, block.total.units, group), whole: true };
    return group;
  });
  const entries = [...alone, ...groups.flatMap((group) => group.members)];

  // “一边的日期”那张表的第二列：这一步里这个 Unit 对这张平盘单可用的 Piece（有没有原值、是不是被指到的，看全部的 Piece）。
  function listed(unit, order, step) {
    if (step === 'origin') return unit.alts.every((piece) => originOf(piece) === '') ? unit.alts : unit.alts.filter((piece) => originOf(piece) === order.mainId);
    return step === 'rule' && isPointed(unit) ? unit.alts.filter((piece) => pointsTo(piece, order)) : unit.alts;
  }
  // 一边可用的 Piece：这一边算进 counts 的，含费合计还要与所用的 key 相同。
  const usable = ({ units }, side, order, step, key) => listed(units[side], order, step).filter((piece) => !key.counts.includes(side) || paidAs(units[side], side, key).includes(piece));
  // 条件 3：平盘单的一边现在由 who 里的几张占着，这张票还能不能用（两边都看）。调拨单的、按合计而里面有调拨单的，要空着，或里面有它自己（按合计的，这几张单都在里面的也行）；其他网关单的，里面不能有调拨单；没有网关单的不看。
  function welcome({ whole, ticket, identity }, who) {
    if (ticket.transfer || (whole && ticket.orders.some((gate) => gate.transfer))) return !who.length || who.includes(identity) || (whole && ticket.orders.every((gate) => who.includes(gate.key)));
    return !ticket.orders.length || !who.some(hasTransfer);
  }
  // 条件 1–5 与“可用的 Piece”：能配给它的为空文本，不能的为原因。
  function refusal(entry, order, step, key = keyFor(entry, order)) {
    if (!key || !fits(entry, order, key)) return 'key';
    if (key.counts.some((side) => !order.need[side] || order.taken[side])) return 'need';
    if (step === 'date' && key.counts.some((side) => order.pointed[side])) return 'pointed';
    if (!SIDES.every((side) => welcome(entry, order.who[side]))) return 'holder';
    if (step === 'origin' && !(order.mainId && entry.flows.some((unit) => unit.alts.some((piece) => originOf(piece) === order.mainId)))) return 'origin';
    if (entry.flows.some((unit) => !listed(unit, order, step).length)) return 'piece';
    if (key.counts.some((side) => !usable(entry, side, order, step, key).length)) return 'paid';
    if (key.counts.some((side) => usable(entry, side, order, step, key).every((piece) => vetoed(piece, order)))) return 'veto';
    return step === 'rule' && entry.owner !== entry && !entry.owner.isRuled ? 'part' : ''; // 条件 5
  }
  // 一边的日期：可用、没有被取消过、有日期的 Piece 里，先取以前配过的行最多的，再取最好的一个，连同用的是哪个 Piece；都没有的为 null。取定以后才看它在不在这一轮的范围内。
  // onlySingle：以前配过的行最多的那几个里，只要各行都有规则、都只指到一个订单号的；没有的为 null。
  const priorIn = ({ rows }) => rows.filter((row) => row.paid).length;
  // 最后补的一遍（rest）：当作票里只有各行都有规则、都只指到一个订单号的 Piece。
  let isSureOnly = false;
  const isSure = ({ rows }) => rows.every((row) => row.rule && row.rule.single);
  function dateOf(entry, order, key, side, step, onlySingle = false, isPriorFirst = true) {
    const byRule = step === 'rule' && isPointed(entry.units[side]);
    const dayOf = (row) => (byRule ? dates.ruleGap(side, row, order, row.rule) : dates.rowGap(side, row, order) || (step === 'origin' ? dates.freeGap(side, row, order) : null));
    const dated = usable(entry, side, order, step, key).filter((piece) => !vetoed(piece, order) && (!isSureOnly || isSure(piece))).flatMap((piece) => {
      const date = dates.combine(piece.rows.map(dayOf));
      const single = byRule && piece.rows.every((row) => row.rule.single);
      return date ? [{ gap: date.gap, exact: date.exact || single, piece, single }] : [];
    });
    const most = Math.max(0, ...dated.map(({ piece }) => priorIn(piece)));
    const front = isPriorFirst ? dated.filter(({ piece }) => priorIn(piece) === most) : dated;
    return dates.best(onlySingle ? front.filter(({ single }) => single) : front);
  }
  const datedOf = (entry, order, key, step, onlySingle = false) => key.counts.map((side) => ({ side, date: dateOf(entry, order, key, side, step, onlySingle) })).filter(({ date }) => date);
  // 以前配过的在前。有先后的：一笔的各个 Piece 里，以前配过的行数不全相同。
  const rankedIn = (entry) => entry.sides.filter((side) => new Set(entry.units[side].alts.map(priorIn)).size > 1);
  // 这样的票一次只看哪几张平盘单：able 是不看日期能配的 { order, key }；按最宽的一轮有边的里面，各边取定的 Piece 一共有几行以前配过（只数有先后的），最多的那几张。没有这样的票都看。
  function leading(entry, able, step, isWhole = false) {
    const ranked = rankedIn(entry);
    if (!ranked.length) return able.map(({ order }) => order);
    const counted = able.map(({ order, key }) => ({ order, key, dated: datedOf(entry, order, key, step) })).filter(({ key, dated }) => (isWhole ? dated.length === key.counts.length : dated.length))
      .map(({ order, dated }) => ({ order, count: dated.filter(({ side }) => ranked.includes(side)).reduce((sum, { date }) => sum + priorIn(date.piece), 0) }));
    const most = Math.max(0, ...counted.map(({ count }) => count));
    return counted.filter(({ count }) => count === most).map(({ order }) => order);
  }
  const within = (range, date) => Boolean(date) && (!range || date.exact || (date.gap >= range[0] && date.gap <= range[1]));
  const valueOf = (order, sides) => sides.reduce((sum, { side, date }) => [sum[0] + (date.exact ? 1 : 0), sum[1] + 1, sum[2] + (date.gap === null ? NO_DATE_DAYS : Math.abs(date.gap)),
    sum[3] + (date.piece.rows.some((row) => row.raw !== order[side].raw) ? 1 : 0)], [0, 0, 0, 0]);
  // 允许的边：能配（isFree 另去掉留着的），有先后的票只看它先看的那几张，而且 counts 里至少一边在这一轮的范围内；值是有日期的各边之和（不在这一轮范围内的一边也会一并算上）。
  const edgesOf = (members, step, range, onlySingle, isFree = () => true) => members.flatMap((entry) => {
    const able = orders.flatMap((order) => {
      const key = keyFor(entry, order);
      const reason = refusal(entry, order, step, key);
      if (reason) { if (reason !== 'key') on(`挡住：${reason}`); return []; }
      return isFree(order) ? [{ order, key }] : [];
    });
    const shown = leading(entry, able, step);
    return able.flatMap(({ order, key }) => {
      const dated = datedOf(entry, order, key, step, onlySingle);
      const sides = dated.filter(({ date }) => within(range, date));
      if (!sides.length && key.counts.some((side) => within(range, dateOf(entry, order, key, side, step, onlySingle, false)))) on('以前配过的那一行不在这一轮，别的行在也不配');
      if (sides.length && !shown.includes(order)) on(`以前配过的还有别的平盘单可配，又来的一行先不配：${step}`);
      return sides.length && shown.includes(order) ? [{ order, entry, key, sides, value: valueOf(order, dated) }] : [];
    });
  });

  // 只比一边的第一条限制：平盘单的这一边是留着的。各张票（Block 里的也是）按它自己那一步的条件看，所用的几项 keys、choices 的每一项都算。
  function reservedBy(order, side) {
    if (order.kept[side]) return 'half';
    if (shadows.some((shadow) => shadow.side === side && fourSame(shadow, order))) return 'shadow';
    // 不能拆开配的一组，按合计找的那一张也算；里面有 bound 的，只看那一张。
    const totals = groups.filter(({ splits, total, members }) => !splits && total && members.every(({ bound }) => bound === null || bound === order.id)).map(({ total }) => total);
    const wants = (entry, step) => entry.stage === 'four' && !entry.owner.done && itemsOf(entry).some((key) => key.counts.includes(side) && ['', 'part'].includes(refusal(entry, order, step, key))); // 不看条件 5
    const found = [...entries, ...totals].find((entry) => wants(entry, entry.own));
    if (!found && entries.some((entry) => wants(entry, entry.owner.home))) on('不留着：Block 按规则配，没有被指到的票不留被指到的平盘单');
    if (found && found.own !== found.owner.home) on('留着的一边：Block 按规则配，这张票自己按日期看');
    if (found && found.keys.length > 1) on('留着的一边：几种含费合计里的一种');
    return !found ? '' : found.whole ? 'total' : found.owner !== found ? 'block' : found.ticket.choices.length ? 'choices' : 'ticket';
  }
  // 两条限制：留着的不给（freeOf）；一群里平盘单的另一边不止一种、又不够每张都配上的，整群不配（limited）。
  const freeOf = (side) => (order) => { const by = reservedBy(order, side); if (by) on(`留着的一边：${by}`); return !by; };
  function limited(edges, side) {
    return connected(edges, ({ order, entry }) => [`order ${order.id}`, `ticket ${entry.id}`]).flatMap(({ items }) => {
      const candidates = new Set(items.map(({ order }) => order));
      const kinds = new Set([...candidates].map((order) => JSON.stringify(moneyOf(order[otherSide(side)]))));
      if (kinds.size === 1) return items;
      if (bestMatching(items.map((edge) => ({ ...edge, value: [0, 1, 0, 0] }))).value[1] === candidates.size) { on('一群：另一边不止一种，够每张都配上'); return items; }
      for (const { entry } of items) lastRefused.set(entry, items.filter((edge) => edge.entry === entry).map(({ order }) => order.id));
      on('一群：不够，整群不配');
      return [];
    });
  }

  // 同金额多候选：按 rowGap 看，不管能不能配、有没有配掉；同一个 Block 用掉的平盘单（used）与票不算。
  const dated = (side, piece, order) => dates.combine(piece.rows.map((row) => dates.rowGap(side, row, order))) !== null;
  const manyOf = ({ order, entry, key }, side, piece, used) => orders.some((other) => !used.includes(other) && fits(entry, other, key) && dated(side, piece, other))
    || entries.some((other) => other !== entry && (entry.owner === entry || other.owner !== entry.owner) && other.stage === entry.stage
      && itemsOf(other).some((item) => fits(other, order, item) && item.counts.includes(side) && paidAs(other.units[side], side, item).some((alt) => dated(side, alt, order))));
  function record({ step, stage, single }, edge, side, date, block, used) {
    const { order, entry } = edge;
    const many = manyOf(edge, side, date.piece, used);
    order.taken[side] = true;
    order.who[side] = entry.identity ? [entry.identity] : [];
    pairs.push({ order: order.id, ticket: entry.id, side, rows: inPiece(date.piece.rows).map((row) => row.id), exact: date.exact, gap: date.gap, step, stage, many, block, identity: entry.identity });
    on(`多候选：${block === null ? stage : 'block'} ${many ? '有' : '没有'}`);
    if (date.gap === null) on('gap 为 null');
    if (date.piece.rows.length > 1) on('配上的一笔有几行');
    if (date.piece.rows.length > 1 && date.piece.rows.some((row) => row.bill === null && row.value === null)) on('配上的一笔有几行，有的日期认不出');
    if (date.piece.rows.some((row) => row.raw !== order[side].raw)) on('配上的原币种写法不同');
    if (entry.units[side].alts.some((piece) => vetoed(piece, order))) on('取消过一个，改认别的 Piece');
    if (dateOf(entry, order, edge.key, side, step, single, false).piece !== date.piece) on(`认以前配过的那一行，不认日期更好的：${block === null ? step : entry.whole ? '按合计' : '拆开配'}`);
  }
  function commit(header, edge) {
    const { order, entry, key } = edge;
    for (const side of key.counts) {
      const date = dateOf(entry, order, key, side, header.step, header.single);
      const inside = edge.sides.some((item) => item.side === side);
      if (!inside) on(date ? '调拨：范围外的一边一并算上' : '调拨：没有日期的一边不算');
      if (date) record(header, edge, side, date, null, [order]); else order.kept[side] = true;
    }
    entry.done = true;
    if (entry.ticket.choices.length) on(`用上 choices：${header.step}`);
    if (entry.bound !== null) on('用上 bound');
    const parts = [...new Set(entry.ticket.keys.map(({ counts }) => counts.join()))];
    if (parts.length > 1 && entry.bound === null) on(`用第 ${parts.indexOf(key.counts.join()) + 1} 段 keys`);
    // 有几种含费合计的一边，走到了哪几种情形。
    const varied = key.counts.map((side) => entry.units[side]).filter((unit) => isVaried(unit.alts));
    if (varied.length && entry.keys.filter((item) => orders.some((other) => fits(entry, other, item))).length > 1) on(`几种含费合计都有平盘单：${header.stage}`);
    if (varied.some(({ side, alts }) => feeOf(alts[0].rows) !== key[side].amt)) on('几种含费合计：配上的不是最前面的一种');
    if (varied.some((unit) => listed(unit, order, header.step).length < unit.alts.length)) on(`几种含费合计：${header.step} 只认其中一部分`);
    if (varied.some((unit) => paidAs(unit, unit.side, key).length > 1)) on('几种含费合计：同一种的不止一个');
    if (varied.length > 1) on('几种含费合计：两边都有');
    if (varied.length && entry.bound !== null) on('几种含费合计：bound');
    if (header.stage === 'one') on(`只比一边：${entry.ticket.transfer ? '调拨单' : entry.ticket.orders.length ? '其他网关单' : '没有网关单'}${entry.ticket.otherCur ? '，另看币种' : ''}`);
  }
  // 多对1：按 id 逐个来，能拆开的一次给每张票各找一张，不能的按合计找一张；各边的日期都要在这一轮的范围内。
  function matchBlocks(header, range) {
    const { step } = header;
    for (const group of groups.filter((item) => !item.done && !item.dead && (step === 'origin' || item.home === step))) {
      const bounds = group.members.map(({ bound }) => bound).filter((bound) => bound !== null);
      const planOf = (members, candidates, allowed) => {
        // 各张票的边：span 是哪一轮的范围；isLed 有先后的票只看先看的那几张。
        const edgesIn = (span, isLed) => members.flatMap((entry) => {
          const able = candidates.filter((order) => (!entry.whole || bounds.every((bound) => bound === order.id)) && allowed.includes(refusal(entry, order, step))).map((order) => ({ order, key: keyFor(entry, order) }));
          const shown = isLed ? leading(entry, able, step, true) : able.map(({ order }) => order);
          return able.filter(({ order }) => shown.includes(order)).flatMap(({ order, key }) => {
            const sides = key.counts.map((side) => ({ side, date: dateOf(entry, order, key, side, step) }));
            return sides.every(({ date }) => within(span, date)) ? [{ order, entry, key, sides, value: valueOf(order, sides) }] : [];
          });
        });
        // 有先后的票都只看先看的那几张、按最宽的一轮配得齐的，就只这样配。
        const isLed = members.some((entry) => rankedIn(entry).length) && bestForAll(members, edgesIn(range && [-Infinity, Infinity], true)) !== null;
        const edges = edgesIn(range, isLed);
        const best = bestForAll(members, edges);
        if (isLed && !best && bestForAll(members, edgesIn(range, false))) on('整组：以前配过的还有得配，这一轮先不配');
        if (!isLed && best && members.some((entry) => rankedIn(entry).length)) on('整组：以前配过的配不齐，都看');
        return { members, edges, best };
      };
      // 先拆开配；拆不开的，和原主对账ID 那一步里拆开配不齐的，按合计找一张。
      const planFor = (candidates, allowed = ['']) => {
        const plan = group.splits ? planOf(group.members, candidates, allowed) : null;
        return !plan?.best && group.total && (!group.splits || step === 'origin') ? planOf([group.total], candidates, allowed) : plan;
      };
      // 原主对账ID：整组只认一个原值，从小到大逐个试，只看原值就是它的平盘单，配成了就不再试。
      const origins = step === 'origin' ? [...new Set(group.units.flatMap((unit) => unit.alts.map(originOf)))].filter(Boolean).sort(byText) : [];
      const complete = (step === 'origin' ? origins.map((origin) => planFor(orders.filter((order) => order.mainId === origin))) : [planFor(orders)]).filter((item) => item?.best);
      const plan = complete[0];
      if (!plan) { // 差在哪里：各认各的原值、不看条件 5 时本来配得上的
        if (step === 'origin' && planFor(orders)?.best) on('整组：几张平盘单各对上一个原值，不配');
        const open = step === 'rule' ? planFor(orders, ['', 'part']) : null;
        if (open?.best) on(`整组：只有一部分票被指到，${open.members.length > 1 ? '拆开配' : '按合计找'}也不行`);
        continue;
      }
      const found = decide(header, plan.edges, plan.best);
      for (const item of found) for (const { side, date } of item.sides) record(header, item, side, date, group.id, found.map(({ order }) => order));
      group.done = true;
      on(nameOf(header));
      on(plan.members.length > 1 ? '整组：拆开配上' : '整组：按 total 配上');
      if (plan.members.length === 1 && found[0].sides.some(({ side, date }) => date.piece !== group.total.units[side].alts[0])) on(`整组：按合计配，${step} 认的不是最前面的一种搭配`);
      if (bounds.length) on('整组：里面有 bound 的配上');
      if (step !== 'origin') continue;
      if (origins.length > 1) on(`整组：原值有几个，配成的${found[0].order.mainId === origins[0] ? '是最小的' : '不是最小的'}`);
      if (origins.length > 1 && found.length > 1) on('整组：原值有几个，几张平盘单都对上同一个');
      if (complete.length > 1) on('整组：原值有几个，不止一个配得成');
      if (plan.members.length === 1 && complete.some(({ members }) => members.length > 1)) on('整组：原值有几个，按小的合计配上，大的还能拆开配');
      const own = group.members.flatMap(({ ticket }) => [ticket.units.sell, ticket.units.buy]).filter(Boolean);
      if (own.length && own.every((unit) => unit.alts.every((piece) => originOf(piece) === ''))) on('整组：原值只有共用那一笔有');
    }
  }

  // choices：origin、rule 两步开始时，这一步指到的平盘单恰好落在其中一项，这一步就用它。
  function chooseItems(step) {
    for (const entry of alone.filter((item) => item.ticket.choices.length && !item.done)) {
      const { ticket, sides: [side], units } = entry;
      const aimed = (piece, order) => (step === 'origin' ? order.mainId && originOf(piece) === order.mainId : step === 'rule' && pointsTo(piece, order));
      const target = orders.filter((order) => units[side].alts.some((piece) => aimed(piece, order)));
      const items = ticket.choices.filter((key) => target.some((order) => fits(entry, order, key)));
      entry.keys = items.length === 1 ? items : [];
      entry.identity = items.length === 1 ? identityOf(ticket.orders.filter((order) => sameMoney(order[otherSide(side)], items[0][otherSide(side)])).sort(byNumber)[0]) : '';
      if (items.length > 1) on('choices 落在几项，不用');
    }
  }

  for (const step of ['origin', 'rule', 'date']) {
    chooseItems(step);
    const ranges = step === 'origin' ? [null] : roundsOf(profile.direction, profile.nearDays);
    for (const stage of ['four', 'one']) {
      ranges.forEach((range, round) => {
        // side 不为空的是只比一边、有两条限制的。有新配上的、又还有有先后的票没有配上，照样再求一次。
        const solve = (pass, choose, side = '', flags = {}) => {
          const header = { step, stage, round, pass, single: false, exactOnly: false, rest: false, ...flags };
          const members = () => alone.filter((entry) => !entry.done && entry.keys.length && entry.stage === stage && (step === 'origin' || entry.home === step) && choose(entry));
          for (let isAgain = false; ; isAgain = true) {
            const allowed = edgesOf(members(), step, range, header.single, side ? freeOf(side) : undefined).filter((edge) => !header.exactOnly || edge.sides[0].date.exact);
            const edges = side ? limited(allowed, side) : allowed;
            const found = decide(header, edges, bestMatching(edges));
            for (const edge of found) { on(nameOf(header)); if (step !== 'origin') on(`第 ${round} 轮：${stage}`); if (isAgain) on(`以前配过的在前：再求一次才配上，${stage}`); commit(header, edge); }
            if (!found.length || !members().some((entry) => rankedIn(entry).length)) return;
          }
        };
        const asTransfer = ({ ticket, bound }) => stage === 'four' && (ticket.transfer || bound !== null);
        const mineOf = (side) => (entry) => !asTransfer(entry) && entry.keys[0].counts.includes(side);
        if (stage === 'four') {
          matchBlocks({ step, stage, round, pass: 'block', single: false, exactOnly: false, rest: false }, range);
          solve('transfer', asTransfer);
        }
        for (const side of SIDES) {
          const mine = mineOf(side);
          if (stage === 'four' || step === 'origin') { solve(side, mine); continue; }
          if (step === 'rule') solve(side, mine, '', { single: true });
          solve(side, mine, side, { exactOnly: true });
          solve(side, mine, side);
        }
        if (step !== 'rule' || stage !== 'one' || round < ranges.length - 1) return;
        isSureOnly = true;
        for (const side of SIDES) solve(side, mineOf(side), '', { single: true, rest: true });
        isSureOnly = false;
      });
    }
  }
  const ambiguous = alone.filter((entry) => !entry.done && lastRefused.has(entry)).map((entry) => ({ ticket: entry.id, orders: [...lastRefused.get(entry)].sort((a, b) => a - b).slice(0, 5) }));
  if (ambiguous.length) on('ambiguous');
  return { pairs, ambiguous };
}
const nameOf = ({ step, stage, pass, single, exactOnly, rest }) => `${step}/${stage}/${pass}${single ? '/single' : ''}${exactOnly ? '/exactOnly' : ''}${rest ? '/rest' : ''}`;

function referenceMatch(input, on = nothing) {
  const trace = [];
  const { pairs, ambiguous } = runMatch(input, (header, _edges, best) => {
    if (best.edges.length) trace.push({ ...header, pairs: best.edges.map(({ order, entry }) => [order.id, entry.id]) });
    return best.edges;
  }, on);
  return { pairs, ambiguous, trace };
}

// 核对一份 matchGroup 的结果：逐次比对 trace，再比 pairs 与 ambiguous。不对就抛 AssertionError。
function verifyMatch(input, result, on = nothing) {
  const fail = (where, expected, actual) => {
    throw new assert.AssertionError({ message: `${where}\n  期望 ${JSON.stringify(expected)}\n  实际 ${JSON.stringify(actual)}`, expected, actual, operator: 'verifyMatch' });
  };
  const headerOf = ({ step, stage, round, pass, single, exactOnly, rest }) => ({ step, stage, round, pass, single: Boolean(single), exactOnly: Boolean(exactOnly), rest: Boolean(rest) });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // 一对都没有配上的不看；多对1 一个 Block 记一次。
  const trace = result.trace.filter((item) => item.pairs.length).map((entry) => ({ ...entry, pairs: [...entry.pairs] }));
  let count = 0;
  const expected = runMatch(input, (header, edges, best) => {
    const matched = trace.length && same(headerOf(trace[0]), header) ? trace.shift().pairs : [];
    const wanted = best.edges.map(({ order, entry }) => [order.id, entry.id]);
    if (matched.length || wanted.length) count += 1;
    const where = `第 ${count} 次求解 ${nameOf(header)} 第 ${header.round} 轮：`;
    if (wanted.length && !matched.length) fail(`${where}trace 里没有记，或次序不对（接下来记的是 ${trace.length ? `${nameOf(trace[0])} 第 ${trace[0].round} 轮` : '没有了'}）`, wanted, matched);
    const used = matched.map(([order, ticket]) => edges.find((edge) => edge.order.id === order && edge.entry.id === ticket)
      || fail(`${where}平盘单 ${order} 与票 ${ticket} 不是允许的边`, edges.map((edge) => [edge.order.id, edge.entry.id]), [order, ticket]));
    for (const [at, name] of [[0, '平盘单'], [1, '票']]) if (new Set(matched.map((pair) => pair[at])).size < matched.length) fail(`${where}同一张${name}用了两次`, wanted, matched);
    const value = used.reduce((sum, edge) => sum.map((part, index) => part + edge.value[index]), [0, 0, 0, 0]);
    if (!same(value, best.value)) fail(`${where}不是最优（精准的边、边、相差天数合计、原币种写法不同的边）`, { value: best.value, pairs: wanted }, { value, pairs: matched });
    return used;
  }, on);
  if (trace.length) fail('trace 里有多出来的、或次序不对的求解', '没有了', trace[0]);
  const pairOf = ({ order, ticket, side, rows, exact, gap, step, stage, many, block, identity }) => ({ order, ticket, side, rows: [...rows], exact, gap, step, stage, many, block: block ?? null, identity });
  const listed = (list) => list.map(pairOf).sort((a, b) => a.order - b.order || byText(b.side, a.side));
  const [wantedPairs, actualPairs] = [listed(expected.pairs), listed(result.pairs)];
  for (let at = 0; at < Math.max(wantedPairs.length, actualPairs.length); at += 1) {
    if (!same(wantedPairs[at], actualPairs[at])) fail(`pairs 按平盘单、边排好的第 ${at + 1} 项不对`, wantedPairs[at] ?? null, actualPairs[at] ?? null);
  }
  const refused = (list) => list.map(({ ticket, orders }) => ({ ticket, orders: [...orders].sort((a, b) => a - b) })).sort((a, b) => a.ticket - b.ticket);
  if (!same(refused(expected.ambiguous), refused(result.ambiguous))) fail('ambiguous 不对', refused(expected.ambiguous), refused(result.ambiguous));
}

module.exports = { connected, gatesIn, hasTransfer, billsOf, splitAcross, referenceBundle, referenceDeal, waitingKeys, canonicalBundle, verifyMatch, referenceMatch };
