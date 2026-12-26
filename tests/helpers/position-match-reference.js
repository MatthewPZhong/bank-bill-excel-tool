'use strict';

// 平盘对账数据匹配·归笔与配对的对照实现（只给测试用）：照 changes/v3.2.38/feat/position-data-matching/techdoc.md §5.1、§5.2、§5.4 的文字另写一份，求好懂、与文字一一对应，不求快。
// 不引用正式实现（bundles、dates、solver、match）。两边对不上，不是有一边写错，就是文字有歧义；口径变了两边一起改。
// 各函数最后的 on(情形) 只供 position-match-random.js 统计走到过哪些情形。
const assert = require('node:assert/strict');

const SIDES = ['sell', 'buy'];
const NO_DATE_DAYS = 100000; // 日期认不出的，相差天数按这么多算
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
// 几张单合起来的标识：按合计配上一张平盘单后，由它们共同占着。
const togetherOf = (orders) => { const list = [...orders].sort(byNumber); return `${list.some((order) => order.transfer) ? 'transfer' : list[0].kind}:${list.map((order) => order.no).join('+')}`; };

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

// —— 归笔（§5.1）——

const inPiece = (rows) => [...rows].sort((a, b) => byText(a.bizId, b.bizId) || byText(a.id, b.id)); // 一个 Piece 里几行的先后
const feeOf = (rows) => (rows.some((row) => !row.fee) ? '' : addAmounts(rows.map((row) => row.fee))); // 含费合计：有一行为空，整个就为空
const isVaried = (alts) => new Set(alts.map((piece) => feeOf(piece.rows))).size > 1; // 几个可选的有几种含费合计
// 一个 Piece 与它的合计。
function pieceOf(rows) {
  const bills = rows.map((row) => row.bill).filter((day) => day !== null);
  return { rows: inPiece(rows), cur: rows[0].cur, amt: addAmounts(rows.map((row) => row.amt)), fee: feeOf(rows),
    bill: bills.length ? Math.min(...bills) : Number.MAX_SAFE_INTEGER, bizId: inPiece(rows)[0].bizId, keys: [...new Set(rows.flatMap((row) => row.orders))] };
}
const pieceOrder = (a, b) => a.bill - b.bill || byText(a.bizId, b.bizId); // “先后”
// 穷举：一个 Piece 对一张 ordersOf 给出的单，或者不对；free 是还没有给出去的单。最多能对上几个。
function mostPairs([piece, ...rest], ordersOf, free) {
  if (!piece) return 0;
  return Math.max(mostPairs(rest, ordersOf, free), ...ordersOf(piece).filter((order) => free.includes(order)).map((order) => 1 + mostPairs(rest, ordersOf, free.filter((item) => item !== order))));
}

// 一个对一张，对上的最多：按（能对几张，少的在前；先后）逐个定，取“取了它以后总数仍能最多”的里面 ordersOf 给出的最前面一张，没有的不取。返回 Map(Piece → 单)。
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

// 第 2 条：一组互相对着的网关单与 Piece，按含费金额（use 为 fee）或发生额（amt）比。
// made 是归成的几笔 { kind: own 归给一张单 | whole 整组 | choices, side, orders, alts }，refused 是不能用的 [Piece, 原因]，swaps 是一小组里归出去的 [[Piece, 它归得给的几张单]]，seen 是走到的情形。
function settle(side, orders, pieces, use) {
  const result = { made: [], refused: [], swaps: [], seen: [] };
  const give = (seen, kind, to, alts) => { result.made.push({ kind, side, orders: to, alts }); result.seen.push(seen); };
  const refuse = (seen, list, reason) => { for (const piece of list) result.refused.push([piece, reason]); result.seen.push(seen); };
  const equals = (order, piece) => sameMoney(order[side], { cur: piece.cur, amt: piece[use] });
  const totalEquals = (some, list) => some.every((order) => has(order[side])) && new Set([...some.map((order) => order[side].cur), ...list.map((piece) => piece.cur)]).size === 1
    && addAmounts(some.map((order) => order[side].amt)) === addAmounts(list.map((piece) => piece[use]));
  // 另一边都相同：币种、金额分别比，没有的当作空。
  const sameOther = (some) => new Set(some.map((order) => JSON.stringify([order[otherSide(side)]?.cur || '', order[otherSide(side)]?.amt ?? '']))).size === 1;
  const smallest = (some) => [...some].sort(byNumber)[0];
  const asOne = (list) => pieceOf(list.flatMap((piece) => piece.rows));

  // 几张单、1 个 Piece。
  const giveOne = (name, some, piece) => {
    const equal = some.filter((order) => equals(order, piece));
    if (totalEquals(some, [piece])) give(`${name}：整组`, 'whole', some, [piece]);
    else if (!equal.length) refuse(`${name}：都不等`, [piece], 'gateway-mismatch');
    else if (equal.length === 1) give(`${name}：恰好一张`, 'own', equal, [piece]);
    else if (sameOther(equal)) give(`${name}：另一边相同取最小`, 'own', [smallest(equal)], [piece]);
    else if (equal.some((order) => order.transfer)) refuse(`${name}：含调拨单分不出`, [piece], 'gateway-ambiguous');
    else give(`${name}：choices`, 'choices', equal, [piece]);
  };

  if (orders.length === 1 && pieces.length === 1) give('一单一笔', 'own', orders, pieces);
  else if (orders.length === 1) {
    const alts = pieces.filter((piece) => equals(orders[0], piece));
    if (totalEquals(orders, pieces)) give('一单几笔：合成一笔', 'own', orders, [asOne(pieces)]);
    else if (!alts.length) refuse('一单几笔：都不等', pieces, 'gateway-mismatch');
    else {
      give('一单几笔：只认一行', 'own', orders, alts);
      if (alts.length < pieces.length) refuse('一单几笔：其余重复', pieces.filter((piece) => !alts.includes(piece)), 'repeat');
    }
  } else if (pieces.length === 1) giveOne('几单一笔', orders, pieces[0]);
  else {
    // 几张单几个 Piece：Piece 只归给它自己对着的单。equalTo 是它对着的、金额也相等的，单号从小到大。
    const facing = (piece, some) => some.filter((order) => piece.keys.includes(order.key));
    const equalTo = (piece) => facing(piece, orders).filter((order) => equals(order, piece)).sort(byNumber);
    const leftOrders = new Set(orders);
    const leftPieces = new Set(pieces);
    if (pieces.some((piece) => !equalTo(piece).length && orders.some((order) => equals(order, piece)))) result.seen.push('几单几笔：金额相等却没有对着，不归给它');
    for (const { items: list, keys } of connected(pieces.filter((piece) => equalTo(piece).length), (piece) => equalTo(piece).map((order) => order.key))) {
      const some = orders.filter((order) => keys.has(order.key));
      const most = mostPairs(list, equalTo, some);
      // 一个对一张：对着的单少的在前，逐个定：取了它以后总数仍能最多的单里，单号最小的那张。
      const chosen = assignMost(list, equalTo, some, () => result.seen.push('几单几笔：先到先得凑不成最多，换着对'));
      // 说不准的单：没有它，最多仍能对上这么多。与对着它们的 Piece 连成一堆一堆，堆里的单另一边不全相同的，整堆留下。
      const spare = some.filter((order) => mostPairs(list, equalTo, some.filter((item) => item !== order)) === most);
      const spareTo = (piece) => equalTo(piece).filter((order) => spare.includes(order));
      const heaps = connected(list.filter((piece) => spareTo(piece).length), (piece) => spareTo(piece).map((order) => order.key))
        .map((heap) => ({ list: heap.items, some: spare.filter((order) => heap.keys.has(order.key)) }));
      const unsure = heaps.filter((heap) => !sameOther(heap.some));
      if (unsure.length) result.seen.push(`几单几笔：说不准的留下，${unsure.flatMap((heap) => heap.list).length < list.length ? '其余照归' : '全都留下'}`);
      if (unsure.length < heaps.length) result.seen.push('几单几笔：对不满而另一边相同，照归');
      // 其余的归出去；没有对上的，与它对着的单里单号最小的那张的一起。
      const sure = list.filter((piece) => !unsure.some((heap) => heap.list.includes(piece)));
      const altsOf = Map.groupBy(sure, (piece) => chosen.get(piece) || equalTo(piece)[0]);
      for (const [order, alts] of altsOf) {
        give(`几单几笔：${alts.length > 1 ? '一张有几个，只认一行' : '一个对一张'}`, 'own', [order], alts);
        leftOrders.delete(order);
        for (const piece of alts) leftPieces.delete(piece);
      }
      if (sure.length > altsOf.size && altsOf.size > 1) result.seen.push('几单几笔：多出来的与别的一起');
      result.swaps.push(sure.map((piece) => [piece, equalTo(piece).filter((order) => altsOf.has(order))]));
    }
    // 留下的只按它们之间的“对着”重新连成一组一组；对着的单都已经归出去了的，自己一组。
    const parts = connected([...leftPieces], (piece) => { const some = facing(piece, [...leftOrders]); return some.length ? some.map((order) => order.key) : [piece]; })
      .map(({ items: list, keys }) => ({ list, some: orders.filter((order) => keys.has(order.key)) }));
    for (const { list, some } of parts) {
      if (!some.length) refuse('几单几笔：对着的都归出去了', list, 'gateway-mismatch');
      else if (list.length === 1 && some.length > 1) giveOne('几单几笔：只剩一个', some, list[0]);
      else if (!totalEquals(some, list)) refuse('几单几笔：留下的对不上', list, 'gateway-mismatch');
      else if (some.length > 1) give('几单几笔：留下的整组', 'whole', some, [asOne(list)]);
      else give('几单几笔：留下的合成一笔归给只剩的一张', 'own', some, [asOne(list)]);
    }
    const linked = parts.filter(({ some }) => some.length);
    if (linked.length > 1) result.seen.push('几单几笔：留下的重新分成几组');
    if (linked.filter(({ list, some }) => totalEquals(some, list)).length > 1) result.seen.push('几单几笔：留下的不止一组合计相等');
    if (leftOrders.size && totalEquals([...leftOrders], [...leftPieces]) && parts.some(({ list, some }) => !totalEquals(some, list))) result.seen.push('几单几笔：留下的全部合计相等，分开看却不等');
  }
  return result;
}

function referenceBundle({ rows, orders }, on = nothing) {
  const gateways = new Map(orders.map((order) => [order.key, order]));
  const blocked = [];
  const refuse = (list, reason) => { if (list.length) { blocked.push({ rows: list, reason, note: '' }); on(`不能配：${reason}`); } };
  const made = [];
  const swaps = [];
  for (const side of SIDES) {
    // 1. 合成 Piece。
    const pieces = [...Map.groupBy(rows.filter((row) => row.side === side), (row) => (row.merged && row.reconId ? JSON.stringify([row.reconId, row.channelKey, row.cur]) : row)).values()].map(pieceOf);
    if (pieces.some((piece) => piece.rows.length > 1)) on('合并账单合成一个 Piece');
    // 2. 与网关单对：先用含费金额，一笔都没有归成的全部改用发生额。
    for (const group of connected(pieces.filter((piece) => piece.keys.length), (piece) => piece.keys)) {
      const facing = [...group.keys].map((key) => gateways.get(key));
      const byFee = group.items.every((piece) => piece.fee !== '') ? settle(side, facing, group.items, 'fee') : null;
      const result = byFee && (byFee.made.length || byFee.refused.some(([, reason]) => reason !== 'gateway-mismatch')) ? byFee : settle(side, facing, group.items, 'amt');
      if (result !== byFee && result.made.length) on(byFee ? '改用发生额才归成' : '含费金额为空，直接用发生额');
      result.seen.forEach(on);
      made.push(...result.made);
      swaps.push(...result.swaps.map((list) => ({ side, list })));
      for (const [piece, reason] of result.refused) refuse(piece.rows, reason);
    }
    // 4. 没有网关单的。
    const twin = (piece) => (piece.rows[0].reconId ? JSON.stringify([piece.rows[0].reconId, piece.rows[0].channelKey, piece.cur, piece.amt]) : piece);
    for (const alts of Map.groupBy(pieces.filter((piece) => !piece.keys.length), twin).values()) {
      made.push({ kind: 'free', side, orders: [], alts });
      on(alts.length > 1 ? '没有网关单：只认一行' : '没有网关单：一个一笔');
    }
  }
  const items = made.flatMap((item) => {
    const alts = [...item.alts].sort(pieceOrder);
    // 6. 有一行 bad 的（哪一个 Piece 的都算），整个 Unit 不用。
    const all = alts.flatMap((piece) => piece.rows);
    if (all.some((row) => row.bad)) {
      for (const row of all) refuse([row], row.bad || 'gateway-mismatch');
      on(`bad：${item.kind}`);
      if (alts.some((piece) => piece.rows.every((row) => !row.bad))) on(`bad：只有一部分 Piece 有，整个不用，${isVaried(alts) ? '含费合计不同' : '含费合计相同'}`);
      return [];
    }
    // 3. 含费合计不同的都留着：moneys 是各种含费合计，按先后；Unit 的取最前面一个的。
    const moneys = [...new Set(alts.map((piece) => piece.fee))].map((amt) => ({ cur: alts[0].cur, amt }));
    if (moneys.length > 1) on(`含费合计不同：${item.kind === 'free' ? '没有网关单' : '对着网关单'}`);
    return [{ ...item, alts, moneys, unit: { side: item.side, ...moneys[0], alts: alts.map((piece) => ({ rows: piece.rows })) } }];
  });

  // 5. 凑成票；keys 的写法见 §5.1 的表。
  const tickets = [];
  const blocks = [];
  const keysOf = (sells, buys, counts) => sells.flatMap((sell) => buys.map((buy) => ({ sell, buy, counts }))); // 一段：每种组合一项，先按卖出、再按买入的先后
  const oneSide = (side, mine, theirs) => (side === 'sell' ? keysOf(mine, [theirs], ['sell']) : keysOf([theirs], mine, ['buy'])); // 只算自己这一边的一段
  const ticketOf = (order, own, more) => ({ identity: order ? identityOf(order) : '', transfer: order ? order.transfer : false, orders: order ? [order] : [],
    units: { sell: own.find((item) => item.side === 'sell')?.unit || null, buy: own.find((item) => item.side === 'buy')?.unit || null }, keys: [], choices: [], otherCur: '', ...more });
  const ownOf = (order) => items.filter((item) => item.kind === 'own' && item.orders[0] === order);
  const shared = items.filter((item) => item.kind === 'whole');
  for (const group of connected(shared, (item) => item.orders.map((order) => order.key))) {
    const members = [...new Set(group.items.flatMap((item) => item.orders))];
    const flows = (side) => [...group.items, ...members.flatMap(ownOf)].filter((item) => item.side === side);
    if (!members.every((order) => has(order.sell) && has(order.buy))) {
      refuse([...flows('sell'), ...flows('buy')].flatMap((item) => item.alts.flatMap((piece) => piece.rows)), 'gateway-ambiguous');
      on('整组：有单缺金额，不成立');
      continue;
    }
    // 独有的一边有几种含费合计的，分不出是哪一种：这一笔不用，这一边当作没有流水。
    for (const item of members.flatMap(ownOf).filter(({ moneys }) => moneys.length > 1)) {
      refuse(item.alts.flatMap((piece) => piece.rows), 'gateway-ambiguous');
      items.splice(items.indexOf(item), 1);
      on('整组：独有的一边有几种含费合计');
    }
    const inside = members.map((order) => {
      const own = ownOf(order);
      const money = (side) => moneyOf(own.find((item) => item.side === side)?.unit || order[side]);
      return ticketOf(order, own, { keys: [{ sell: money('sell'), buy: money('buy'), counts: SIDES.filter((side) => flows(side).some((item) => item.orders.includes(order))) }] });
    });
    const split = group.items.every(({ side, unit, orders: some }) => some.every((order) => order[side].cur === unit.cur) && addAmounts(some.map((order) => order[side].amt)) === unit.amt);
    // 按合计找一张平盘单用的票：每张票都有流水的一边用流水合计，否则用网关金额合计。
    const counts = SIDES.filter((side) => inside.every((ticket) => ticket.keys[0].counts.includes(side)));
    const sum = (side) => {
      const parts = counts.includes(side) ? flows(side).map((item) => item.unit) : members.map((order) => order[side]);
      return new Set(parts.map((part) => part.cur)).size === 1 ? { cur: parts[0].cur, amt: addAmounts(parts.map((part) => part.amt)) } : null;
    };
    const unit = (side) => (counts.includes(side) ? { side, ...sum(side), alts: [{ rows: inPiece(flows(side).flatMap((item) => item.unit.alts[0].rows)) }] } : null);
    const total = counts.length && sum('sell') && sum('buy') ? { identity: togetherOf(members), transfer: false, orders: members, units: { sell: unit('sell'), buy: unit('buy') },
      keys: [{ sell: sum('sell'), buy: sum('buy'), counts }], choices: [], otherCur: '',
      rest: SIDES.filter((side) => !counts.includes(side)).flatMap((side) => flows(side).map((item) => item.unit)) } : null; // 没到齐的那一边已有的几笔
    blocks.push({ tickets: inside, shared: group.items.map(({ side, unit: whole, orders: some }) => ({ side, unit: whole, members: some.map((order) => members.indexOf(order)) })), split, total });
    on(`整组：${split ? '能' : '不能'}拆开配`); on(`整组：${total ? '有' : '没有'} total`);
    if (total?.rest.length) on('整组：total 有没到齐的一边');
    if (new Set(group.items.map((item) => item.side)).size > 1) on('整组：两边都有共用');
    if (members.some((order) => ownOf(order).length)) on('整组：有独有的一边');
  }
  const inBlocks = new Set(shared.flatMap((item) => item.orders));
  for (const order of orders) {
    const own = inBlocks.has(order) ? [] : ownOf(order);
    if (own.length === 2) {
      const [sells, buys] = SIDES.map((side) => own.find((item) => item.side === side).moneys);
      const parts = [keysOf(sells, buys, ['sell', 'buy']), has(order.buy) ? oneSide('sell', sells, moneyOf(order.buy)) : [], has(order.sell) ? oneSide('buy', buys, moneyOf(order.sell)) : []].filter((keys) => keys.length);
      tickets.push(ticketOf(order, own, { keys: parts.flat() }));
      on(`票：两边都有流水，${parts.length} 段 keys`);
      if (sells.length > 1 || buys.length > 1) on(`票：两边都有流水，${sells.length > 1 && buys.length > 1 ? '两边都有' : '一边有'}几种含费合计`);
    } else if (own.length) {
      const [{ side, unit, alts, moneys }] = own;
      const theirs = order[otherSide(side)];
      if (has(theirs)) {
        tickets.push(ticketOf(order, own, { keys: oneSide(side, moneys, moneyOf(theirs)) }));
        on('票：另一边取网关单');
        if (moneys.length > 1) on('票：另一边取网关单，几种含费合计');
      } else if ([alts[0].fee, alts[0].amt].some((amt) => sameMoney(order[side], { cur: unit.cur, amt }))) {
        tickets.push(ticketOf(order, own, { keys: oneSide(side, moneys, null), otherCur: theirs?.cur || '' }));
        on(`票：网关单另一边没有金额，${theirs?.cur ? '有' : '没有'}币种`);
        if (moneys.length > 1) on('票：网关单另一边没有金额，几种含费合计');
      } else {
        refuse(alts.flatMap((piece) => piece.rows), 'gateway-mismatch');
        on('票：网关单另一边没有金额，自己这边又不等');
      }
    }
  }
  for (const { kind, side, unit, moneys, orders: some } of items) {
    if (kind === 'free') tickets.push(ticketOf(null, [{ side, unit }], { keys: oneSide(side, moneys, null) }));
    if (kind !== 'choices') continue;
    const others = some.map((order) => order[otherSide(side)]).filter(has).map(moneyOf);
    const each = new Map(others.map((money) => [JSON.stringify(money), oneSide(side, moneys, money)[0]])); // choices 的只有一个 Piece，含费合计只有一种
    if (!each.size) { refuse(unit.alts.flatMap((piece) => piece.rows), 'gateway-ambiguous'); on('票：choices 一项都没有'); continue; }
    tickets.push(ticketOf(null, [{ side, unit }], { orders: some, choices: [...each.values()] }));
    if (each.size < some.length) on('票：choices 去掉重复或没有金额的');
  }
  // 7. 归法不止一种的几笔：归出去的几张单里，成了票（不在 Block 里）、这一边的一笔还在的；它们的 Piece 含费合计都相同，而且至少有一个归得给两张以上。
  const pools = swaps.flatMap(({ side, list }) => {
    const ticketFor = (order) => tickets.find((ticket) => ticket.orders.length === 1 && ticket.orders[0] === order && ticket.units[side]);
    const inside = list.filter(([piece, some]) => some.some((order) => ticketFor(order)?.units[side].alts.some((alt) => alt.rows === piece.rows)));
    // 正式实现的 Piece 另带先后用的 bill（都认不出的为 Infinity）、bizId。
    const facing = new Map(inside.map(([piece, some]) => [{ rows: piece.rows, bizId: piece.bizId, bill: piece.bill === Number.MAX_SAFE_INTEGER ? Infinity : piece.bill }, some.map(ticketFor).filter(Boolean)]));
    if (inside.length < list.length) on('换着归：有的整笔不用了，或在 Block 里');
    if (![...facing.values()].some((some) => some.length > 1)) return [];
    if (new Set(inside.map(([piece]) => piece.fee)).size > 1) { on('换着归：含费合计不同，不换'); return []; }
    on('换着归：归法不止一种');
    return [{ side, tickets: [...new Set([...facing.values()].flat())].sort((a, b) => byNumber(a.orders[0], b.orders[0])), facing }];
  });
  return { tickets, blocks, pools, blocked };
}

// 第 7 条的后半：看着平盘单定这几笔谁归谁，直接改票上的 units。票要已经定好 bound。
function referenceDeal(pools, orders, on = nothing) {
  const said = { origin: (piece) => piece.rows.some((row) => row.mainId !== ''), rule: (piece) => piece.rows.some((row) => row.rule) };
  const points = { origin: (piece, order) => order.mainId !== '' && piece.rows.some((row) => row.mainId === order.mainId) && !piece.rows.some((row) => row.mainId !== '' && row.mainId !== order.mainId),
    rule: (piece, order) => piece.rows.every((row) => row.rule && row.rule.refs.some((ref) => order.refs.includes(ref))) };
  for (const { side, tickets, facing } of pools) {
    const other = otherSide(side);
    const pieces = [...facing].map(([{ rows }, some]) => ({ ...pieceOf(rows), rows, some })).sort(pieceOrder);
    const money = { cur: pieces[0].cur, amt: pieces[0].fee };
    // 一张票要找的平盘单：这一边与这几笔相同，另一边与它 counts 含这一边的某一项相同；bound 的只有那一张。
    const wanted = (ticket) => orders.filter((order) => sameMoney(order[side], money) && (ticket.bound !== null ? order.id === ticket.bound
      : ticket.keys.some((key) => key.counts.includes(side) && (key[other] ? sameMoney(key[other], order[other]) : !ticket.otherCur || order[other].cur === ticket.otherCur))));
    const due = (ticket) => Math.min(Infinity, ...wanted(ticket).filter((order) => order.need[side] && order.days.settle !== null).map((order) => order.days.settle));
    const line = [...tickets].sort((a, b) => (due(a) === due(b) ? byNumber(a.orders[0], b.orders[0]) : due(a) - due(b)));
    if (line.some((ticket, at) => ticket !== tickets[at])) on('换着归：交割日期早的在前，不按单号');
    const facedBy = (piece) => line.filter((ticket) => piece.some.includes(ticket));
    const given = new Map(); // Piece → 票
    const free = () => line.filter((ticket) => ![...given.values()].includes(ticket));
    const left = () => pieces.filter((piece) => !given.has(piece));
    // 一笔在这一步指到的票：同一张票另一边的流水也指到这张平盘单的在前，指到别的在后。
    const aimed = (step, piece) => facedBy(piece).flatMap((ticket) => {
      const targets = wanted(ticket).filter((order) => points[step](piece, order));
      const alts = ticket.units[other]?.alts || [];
      const rank = targets.some((order) => alts.some((alt) => points[step](alt, order))) ? 0 : alts.some(said[step]) ? 2 : 1;
      return targets.length ? [{ ticket, rank }] : [];
    }).sort((a, b) => a.rank - b.rank);
    for (const step of ['origin', 'rule']) {
      for (const piece of pieces.filter((item) => !given.has(item))) {
        const open = aimed(step, piece).filter(({ ticket }) => free().includes(ticket));
        const found = open.find(({ ticket }) => {
          given.set(piece, ticket);
          if (mostPairs(left(), facedBy, free()) === free().length) return true;
          given.delete(piece);
          on('换着归：归给它别的票就没有了，不归');
          return false;
        });
        if (found) on(`换着归：${step} 指到的先定`);
        if (found?.rank === 0) on('换着归：另一边的流水也指到这张平盘单');
        if (found && open.some(({ rank }) => rank > found.rank)) on('换着归：指到几张票，另一边定下是哪张');
      }
    }
    for (const [piece, ticket] of assignMost(left(), (piece) => facedBy(piece).filter((ticket) => free().includes(ticket)), free())) given.set(piece, ticket);
    const extra = left();
    for (const piece of extra) {
      const [aim] = ['origin', 'rule'].flatMap((step) => aimed(step, piece));
      const far = (ticket) => (piece.bill === Number.MAX_SAFE_INTEGER || due(ticket) === Infinity ? Infinity : Math.abs(piece.bill - due(ticket)));
      const least = Math.min(...facedBy(piece).map(far));
      given.set(piece, aim ? aim.ticket : facedBy(piece).find((ticket) => far(ticket) === least));
      on(`换着归：多出来的${aim ? '指到哪张归哪张' : '归日期最近的'}`);
    }
    for (const ticket of tickets) ticket.units = { ...ticket.units, [side]: { ...ticket.units[side], alts: pieces.filter((piece) => given.get(piece) === ticket).map(({ rows }) => ({ rows })) } };
  }
}

// 与各数组先后无关的写法：行只留 id，Block 的 members、Pool 的票换成网关单标识，blocked 逐行写原因。一个 Piece 里几行的先后、alts 的先后、total 的 transfer（一律为假）不比。
function canonicalBundle({ tickets, blocks, pools, blocked }) {
  const sorted = (list) => list.map((item) => [JSON.stringify(item), item]).sort((a, b) => byText(a[0], b[0])).map(([, item]) => item);
  const money = (value) => (value ? moneyOf(value) : null);
  const key = ({ sell, buy, counts }) => ({ sell: money(sell), buy: money(buy), counts: [...counts].sort(byText) });
  const piece = ({ rows }) => rows.map((row) => row.id).sort(byText);
  const unit = (value) => (value ? { side: value.side, ...moneyOf(value), alts: sorted(value.alts.map(piece)) } : null);
  const ticket = (value) => ({ identity: value.identity, transfer: value.transfer, orders: value.orders.map((order) => order.key).sort(byText),
    units: { sell: unit(value.units.sell), buy: unit(value.units.buy) }, keys: value.keys.map(key), choices: sorted(value.choices.map(key)), otherCur: value.otherCur });
  return {
    tickets: sorted(tickets.map(ticket)),
    blocks: sorted(blocks.map((block) => ({ tickets: sorted(block.tickets.map(ticket)), split: block.split, total: block.total ? { ...ticket(block.total), transfer: null, rest: sorted(block.total.rest.map(unit)) } : null,
      shared: sorted(block.shared.map(({ side, unit: whole, members }) => ({ side, unit: unit(whole), members: members.map((at) => block.tickets[at].orders[0].key).sort(byText) }))) }))),
    pools: sorted(pools.map(({ side, tickets: some, facing }) => ({ side, tickets: some.map(({ identity }) => identity).sort(byText), facing: sorted([...facing].map(([alt, to]) => [piece(alt), to.map(({ identity }) => identity).sort(byText)])) }))),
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
  // 不看天数与先后关系时的几个相差天数：启用的模糊行；都停用、或日期都认不出的用精准行。
  const known = (side, row, order) => ['fuzzy', 'exact'].map((level) => linesOf(level, side, row, order).map((line) => line.gap).filter((gap) => gap !== null)).find((gaps) => gaps.length) || [];
  const rowGap = (side, row, order) => {
    const [exact, fuzzy] = [met('exact', side, row, order), met('fuzzy', side, row, order)];
    return exact.length ? { exact: true, gap: closest(exact) } : fuzzy.length ? { exact: false, gap: closest(fuzzy) } : null;
  };
  const ruleGap = (side, row, order, { lateDays, earlyDays }) => {
    const gaps = known(side, row, order).filter((gap) => gap <= lateDays && -gap <= earlyDays);
    return gaps.length ? { exact: met('exact', side, row, order).length > 0, gap: closest(gaps) } : null;
  };
  const freeGap = (side, row, order) => { const gaps = known(side, row, order); return { exact: met('exact', side, row, order).length > 0, gap: gaps.length ? closest(gaps) : null }; };
  // 一笔几行的：每一行都有才算；全都精准才精准；取最晚到账的。
  const combine = (list) => (list.some((date) => date === null) ? null
    : { exact: list.every((date) => date.exact), gap: list.some((date) => date.gap === null) ? null : Math.max(...list.map((date) => date.gap)) });
  // 几个可选的取最好的：先精准，再同上，都相同取 BizId 最小的。
  const better = (a, b) => compareLists([a.exact ? 0 : 1, ...rank(a.gap)], [b.exact ? 0 : 1, ...rank(b.gap)]) || byText(inPiece(a.piece.rows)[0].bizId, inPiece(b.piece.rows)[0].bizId);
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
    // 四个值的：第一项有平盘单的，连同它那一段（counts 相同的）里也有的；bound 的看第一段（有流水的各边都算）；只比一边的都用。
    const exists = (key) => orders.some((order) => fits(entry, order, key)); // bound 为 -1 的没有这张平盘单，自然没有
    const first = bound === null ? keys.find(exists) : keys[0];
    entry.keys = entry.stage === 'one' ? keys : keys.filter((key) => key.counts.join() === first?.counts.join() && exists(key));
    return entry;
  }
  // 配给这张平盘单用哪一项：同一段里至多一项。itemsOf 是看“四个值有没有相同的”时算的各项。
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
  // 条件 3：平盘单的一边现在由 who 里的几张占着，这张票还能不能用（两边都看）。调拨单的、按合计而里面有调拨单的，要空着，或里面有它自己（按合计的，这几张单都在里面的也行）；其他网关单的不能是调拨单；没有网关单的不看。
  function welcome({ whole, ticket, identity }, who) {
    const inside = new Set(who);
    if (whole ? identity.startsWith('transfer:') : ticket.transfer) return !inside.size || inside.has(identity) || (whole && ticket.orders.every((gate) => inside.has(gate.key)));
    return !ticket.orders.length || !who.some((name) => name.startsWith('transfer:'));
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
    return step === 'rule' && entry.owner !== entry && entry.own !== 'rule' ? 'part' : ''; // 条件 5
  }
  // 一边的日期：可用、又没有被取消过的 Piece 里最好的一个，连同用的是哪个 Piece；都没有的为 null。
  function dateOf(entry, order, key, side, step, onlySingle = false) {
    const byRule = step === 'rule' && isPointed(entry.units[side]);
    const wanted = (piece) => !onlySingle || (byRule && piece.rows.every((row) => row.rule.single));
    const dayOf = (row) => (byRule ? dates.ruleGap(side, row, order, row.rule) : dates.rowGap(side, row, order) || (step === 'origin' ? dates.freeGap(side, row, order) : null));
    return dates.best(usable(entry, side, order, step, key).filter((piece) => !vetoed(piece, order) && wanted(piece)).flatMap((piece) => {
      const date = dates.combine(piece.rows.map(dayOf));
      const single = byRule && piece.rows.every((row) => row.rule.single);
      return date ? [{ gap: date.gap, exact: date.exact || single, piece }] : [];
    }));
  }
  const within = (range, date) => Boolean(date) && (!range || date.exact || (date.gap >= range[0] && date.gap <= range[1]));
  const valueOf = (order, sides) => sides.reduce((sum, { side, date }) => [sum[0] + (date.exact ? 1 : 0), sum[1] + 1, sum[2] + (date.gap === null ? NO_DATE_DAYS : Math.abs(date.gap)),
    sum[3] + (date.piece.rows.some((row) => row.raw !== order[side].raw) ? 1 : 0)], [0, 0, 0, 0]);
  // 允许的边：能配，而且 counts 里至少一边在这一轮的范围内；值是有日期的各边之和（不在这一轮范围内的一边也会一并算上）。
  const edgesOf = (members, step, range, onlySingle) => members.flatMap((entry) => orders.flatMap((order) => {
    const key = keyFor(entry, order);
    const reason = refusal(entry, order, step, key);
    if (reason) { if (reason !== 'key') on(`挡住：${reason}`); return []; }
    const dated = key.counts.map((side) => ({ side, date: dateOf(entry, order, key, side, step, onlySingle) })).filter(({ date }) => date);
    const sides = dated.filter(({ date }) => within(range, date));
    return sides.length ? [{ order, entry, key, sides, value: valueOf(order, dated) }] : [];
  }));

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
  // 两条限制：留着的不给；一群里平盘单的另一边不止一种、又不够每张都配上的，整群不配。
  function limited(edges, side) {
    const open = edges.filter(({ order }) => { const by = reservedBy(order, side); if (by) on(`留着的一边：${by}`); return !by; });
    return connected(open, ({ order, entry }) => [`order ${order.id}`, `ticket ${entry.id}`]).flatMap(({ items }) => {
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
  function record({ step, stage }, edge, side, date, block, used) {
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
        const edges = members.flatMap((entry) => candidates.filter((order) => (!entry.whole || bounds.every((bound) => bound === order.id)) && allowed.includes(refusal(entry, order, step))).flatMap((order) => {
          const key = keyFor(entry, order);
          const sides = key.counts.map((side) => ({ side, date: dateOf(entry, order, key, side, step) }));
          return sides.every(({ date }) => within(range, date)) ? [{ order, entry, key, sides, value: valueOf(order, sides) }] : [];
        }));
        return { members, edges, best: bestForAll(members, edges) };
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
        if (open?.best) on(`整组：${open.members.length > 1 ? '只有一部分票' : '按合计的那张票没有'}被指到，不按规则配`);
        continue;
      }
      const found = decide(header, plan.edges, plan.best);
      for (const item of found) for (const { side, date } of item.sides) record(header, item, side, date, group.id, found.map(({ order }) => order));
      group.done = true;
      on(nameOf(header));
      on(plan.members.length > 1 ? '整组：拆开配上' : '整组：按 total 配上');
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
        const solve = (pass, choose, narrow = (edges) => edges, flags = {}) => {
          const header = { step, stage, round, pass, single: false, exactOnly: false, ...flags };
          const edges = narrow(edgesOf(alone.filter((entry) => !entry.done && entry.keys.length && entry.stage === stage && (step === 'origin' || entry.home === step) && choose(entry)), step, range, header.single));
          for (const edge of decide(header, edges, bestMatching(edges))) { on(nameOf(header)); if (step !== 'origin') on(`第 ${round} 轮：${stage}`); commit(header, edge); }
        };
        const asTransfer = ({ ticket, bound }) => stage === 'four' && (ticket.transfer || bound !== null);
        if (stage === 'four') {
          matchBlocks({ step, stage, round, pass: 'block', single: false, exactOnly: false }, range);
          solve('transfer', asTransfer);
        }
        for (const side of SIDES) {
          const mine = (entry) => !asTransfer(entry) && entry.keys[0].counts.includes(side);
          if (stage === 'four' || step === 'origin') { solve(side, mine); continue; }
          if (step === 'rule') solve(side, mine, (edges) => edges, { single: true });
          solve(side, mine, (edges) => limited(edges.filter((edge) => edge.sides[0].date.exact), side), { exactOnly: true });
          solve(side, mine, (edges) => limited(edges, side));
        }
      });
    }
  }
  const ambiguous = alone.filter((entry) => !entry.done && lastRefused.has(entry)).map((entry) => ({ ticket: entry.id, orders: [...lastRefused.get(entry)].sort((a, b) => a - b).slice(0, 5) }));
  if (ambiguous.length) on('ambiguous');
  return { pairs, ambiguous };
}
const nameOf = ({ step, stage, pass, single, exactOnly }) => `${step}/${stage}/${pass}${single ? '/single' : ''}${exactOnly ? '/exactOnly' : ''}`;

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
  const headerOf = ({ step, stage, round, pass, single, exactOnly }) => ({ step, stage, round, pass, single: Boolean(single), exactOnly: Boolean(exactOnly) });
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

module.exports = { referenceBundle, referenceDeal, canonicalBundle, verifyMatch, referenceMatch };
