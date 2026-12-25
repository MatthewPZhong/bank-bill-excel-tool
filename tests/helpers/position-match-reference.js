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

const firstBizId = (rows) => rows.map((row) => row.bizId).sort(byText)[0];
// 一个 Piece 与它的合计。有一行含费金额为空，整个就为空。
function pieceOf(rows) {
  const bills = rows.map((row) => row.bill).filter((day) => day !== null);
  return { rows, cur: rows[0].cur, amt: addAmounts(rows.map((row) => row.amt)), fee: rows.some((row) => row.fee === '') ? '' : addAmounts(rows.map((row) => row.fee)),
    bill: bills.length ? Math.min(...bills) : Number.MAX_SAFE_INTEGER, bizId: firstBizId(rows), keys: [...new Set(rows.flatMap((row) => row.orders))] };
}
const pieceOrder = (a, b) => a.bill - b.bill || byText(a.bizId, b.bizId); // “先后”

// 第 2 条：一组互相对着的网关单与 Piece，按含费金额（use 为 fee）或发生额（amt）比。
// made 是归成的几笔 { kind: own 归给一张单 | whole 整组 | choices, side, orders, alts }，refused 是不能用的 [Piece, 原因]，seen 是走到的情形。
function settle(side, orders, pieces, use) {
  const result = { made: [], refused: [], seen: [] };
  const give = (seen, kind, to, alts) => { result.made.push({ kind, side, orders: to, alts }); result.seen.push(seen); };
  const refuse = (seen, list, reason) => { for (const piece of list) result.refused.push([piece, reason]); result.seen.push(seen); };
  const equals = (order, piece) => sameMoney(order[side], { cur: piece.cur, amt: piece[use] });
  const totalEquals = (some, list) => some.every((order) => has(order[side])) && new Set([...some.map((order) => order[side].cur), ...list.map((piece) => piece.cur)]).size === 1
    && addAmounts(some.map((order) => order[side].amt)) === addAmounts(list.map((piece) => piece[use]));
  // 另一边都相同：币种、金额分别比，没有的当作空。
  const sameOther = (some) => new Set(some.map((order) => JSON.stringify([order[otherSide(side)]?.cur || '', order[otherSide(side)]?.amt ?? '']))).size === 1;
  const smallest = (some) => [...some].sort(byNumber)[0];
  const asOne = (list) => pieceOf(list.flatMap((piece) => piece.rows));

  if (orders.length === 1 && pieces.length === 1) give('一单一笔', 'own', orders, pieces);
  else if (orders.length === 1) {
    const alts = pieces.filter((piece) => equals(orders[0], piece));
    if (totalEquals(orders, pieces)) give('一单几笔：合成一笔', 'own', orders, [asOne(pieces)]);
    else if (!alts.length) refuse('一单几笔：都不等', pieces, 'gateway-mismatch');
    else {
      give('一单几笔：只认一行', 'own', orders, alts);
      if (alts.length < pieces.length) refuse('一单几笔：其余重复', pieces.filter((piece) => !alts.includes(piece)), 'repeat');
    }
  } else if (pieces.length === 1) {
    const equal = orders.filter((order) => equals(order, pieces[0]));
    if (totalEquals(orders, pieces)) give('几单一笔：整组', 'whole', orders, pieces);
    else if (!equal.length) refuse('几单一笔：都不等', pieces, 'gateway-mismatch');
    else if (equal.length === 1) give('几单一笔：恰好一张', 'own', equal, pieces);
    else if (sameOther(equal)) give('几单一笔：另一边相同取最小', 'own', [smallest(equal)], pieces);
    else if (equal.some((order) => order.transfer)) refuse('几单一笔：含调拨单分不出', pieces, 'gateway-ambiguous');
    else give('几单一笔：choices', 'choices', equal, pieces);
  } else {
    const leftOrders = new Set(orders);
    const leftPieces = new Set(pieces);
    const take = (seen, order, alts) => { give(seen, 'own', [order], alts); leftOrders.delete(order); for (const piece of alts) leftPieces.delete(piece); };
    const ordersIn = Map.groupBy(orders.filter((order) => has(order[side])), (order) => JSON.stringify([order[side].cur, order[side].amt]));
    for (const [money, list] of Map.groupBy(pieces, (piece) => JSON.stringify([piece.cur, piece[use]]))) {
      const bucket = ordersIn.get(money) || [];
      const [p, n] = [list.length, bucket.length];
      const facing = (piece) => bucket.filter((order) => piece.keys.includes(order.key));
      if (p > n && n === 1) {
        const alts = list.filter((piece) => facing(piece).length);
        if (alts.length) take('几单几笔：p>n、n=1 只认一行', bucket[0], alts);
        if (alts.length < p) result.seen.push('几单几笔：p>n、n=1 没有对着的留下');
      } else if (n && (p >= n || sameOther(bucket))) {
        for (const piece of [...list].sort((a, b) => facing(a).length - facing(b).length || pieceOrder(a, b))) {
          const free = facing(piece).filter((order) => leftOrders.has(order));
          if (free.length) take(`几单几笔：${p > n ? 'p>n、n>1' : p === n ? 'p=n' : 'p<n 另一边相同'} 依次取`, smallest(free), [piece]);
          else if (p > n) { refuse('几单几笔：p>n、n>1 取不到的重复', [piece], 'repeat'); leftPieces.delete(piece); } else result.seen.push('几单几笔：p≤n 取不到留下');
        }
      } else if (n) result.seen.push('几单几笔：p<n 另一边不同都留下');
    }
    if (leftPieces.size && leftOrders.size && totalEquals([...leftOrders], [...leftPieces])) {
      if (leftOrders.size > 1) give('几单几笔：留下的整组', 'whole', [...leftOrders], [asOne([...leftPieces])]);
      else give('几单几笔：留下的合成一笔归给只剩的一张', 'own', [...leftOrders], [asOne([...leftPieces])]);
    } else if (leftPieces.size) refuse('几单几笔：留下的对不上', [...leftPieces], 'gateway-mismatch');
  }
  return result;
}

function referenceBundle({ rows, orders }, on = nothing) {
  const gateways = new Map(orders.map((order) => [order.key, order]));
  const blocked = [];
  const refuse = (list, reason) => { if (list.length) { blocked.push({ rows: list, reason, note: '' }); on(`不能配：${reason}`); } };
  const made = [];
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
    // 3. 含费合计不同的，以 BizId 最小的为准。
    const { fee } = [...item.alts].sort((a, b) => byText(a.bizId, b.bizId))[0];
    const alts = item.alts.filter((piece) => piece.fee === fee).sort(pieceOrder);
    if (alts.length < item.alts.length) on('alts 含费合计不同');
    refuse(item.alts.filter((piece) => piece.fee !== fee).flatMap((piece) => piece.rows), 'repeat');
    // 6. 有一行 bad 的，整个 Unit 不用。
    const all = alts.flatMap((piece) => piece.rows);
    if (all.some((row) => row.bad)) { for (const row of all) refuse([row], row.bad || 'gateway-mismatch'); on(`bad：${item.kind}`); return []; }
    return [{ ...item, alts, unit: { side: item.side, cur: alts[0].cur, amt: fee, alts: alts.map((piece) => ({ rows: piece.rows })) } }];
  });

  // 5. 凑成票；keys 的写法见 §5.1 的表。
  const tickets = [];
  const blocks = [];
  const keyOf = (side, mine, theirs, counts) => ({ sell: side === 'sell' ? mine : theirs, buy: side === 'buy' ? mine : theirs, counts });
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
    const unit = (side) => (counts.includes(side) ? { side, ...sum(side), alts: [{ rows: flows(side).flatMap((item) => item.unit.alts[0].rows) }] } : null);
    const total = counts.length && sum('sell') && sum('buy') ? { identity: togetherOf(members), transfer: false, orders: members, units: { sell: unit('sell'), buy: unit('buy') },
      keys: [{ sell: sum('sell'), buy: sum('buy'), counts }], choices: [], otherCur: '' } : null;
    blocks.push({ tickets: inside, shared: group.items.map(({ side, unit: whole, orders: some }) => ({ side, unit: whole, members: some.map((order) => members.indexOf(order)) })), split, total });
    on(`整组：${split ? '能' : '不能'}拆开配`); on(`整组：${total ? '有' : '没有'} total`);
    if (new Set(group.items.map((item) => item.side)).size > 1) on('整组：两边都有共用');
    if (members.some((order) => ownOf(order).length)) on('整组：有独有的一边');
  }
  const inBlocks = new Set(shared.flatMap((item) => item.orders));
  for (const order of orders) {
    const own = inBlocks.has(order) ? [] : ownOf(order);
    if (own.length === 2) {
      const [sell, buy] = [moneyOf(own.find((item) => item.side === 'sell').unit), moneyOf(own.find((item) => item.side === 'buy').unit)];
      const keys = [{ sell, buy, counts: ['sell', 'buy'] }];
      if (has(order.buy)) keys.push({ sell, buy: moneyOf(order.buy), counts: ['sell'] });
      if (has(order.sell)) keys.push({ sell: moneyOf(order.sell), buy, counts: ['buy'] });
      tickets.push(ticketOf(order, own, { keys }));
      on(`票：两边都有流水，${keys.length} 项 keys`);
    } else if (own.length) {
      const [{ side, unit, alts }] = own;
      const theirs = order[otherSide(side)];
      if (has(theirs)) {
        tickets.push(ticketOf(order, own, { keys: [keyOf(side, moneyOf(unit), moneyOf(theirs), [side])] }));
        on('票：另一边取网关单');
      } else if ([alts[0].fee, alts[0].amt].some((amt) => sameMoney(order[side], { cur: unit.cur, amt }))) {
        tickets.push(ticketOf(order, own, { keys: [keyOf(side, moneyOf(unit), null, [side])], otherCur: theirs?.cur || '' }));
        on(`票：网关单另一边没有金额，${theirs?.cur ? '有' : '没有'}币种`);
      } else {
        refuse(alts.flatMap((piece) => piece.rows), 'gateway-mismatch');
        on('票：网关单另一边没有金额，自己这边又不等');
      }
    }
  }
  for (const { kind, side, unit, orders: some } of items) {
    if (kind === 'free') tickets.push(ticketOf(null, [{ side, unit }], { keys: [keyOf(side, moneyOf(unit), null, [side])] }));
    if (kind !== 'choices') continue;
    const others = some.map((order) => order[otherSide(side)]).filter(has).map(moneyOf);
    const each = new Map(others.map((money) => [JSON.stringify(money), keyOf(side, moneyOf(unit), money, [side])]));
    if (!each.size) { refuse(unit.alts.flatMap((piece) => piece.rows), 'gateway-ambiguous'); on('票：choices 一项都没有'); continue; }
    tickets.push(ticketOf(null, [{ side, unit }], { orders: some, choices: [...each.values()] }));
    if (each.size < some.length) on('票：choices 去掉重复或没有金额的');
  }
  return { tickets, blocks, blocked };
}

// 与各数组先后无关的写法：行只留 id，Block 的 members 换成网关单标识，blocked 逐行写原因。total 的 transfer 没有规定，不比。
function canonicalBundle({ tickets, blocks, blocked }) {
  const sorted = (list) => list.map((item) => [JSON.stringify(item), item]).sort((a, b) => byText(a[0], b[0])).map(([, item]) => item);
  const money = (value) => (value ? moneyOf(value) : null);
  const key = ({ sell, buy, counts }) => ({ sell: money(sell), buy: money(buy), counts: [...counts].sort(byText) });
  const unit = (value) => (value ? { side: value.side, ...moneyOf(value), alts: sorted(value.alts.map((piece) => piece.rows.map((row) => row.id).sort(byText))) } : null);
  const ticket = (value) => ({ identity: value.identity, transfer: value.transfer, orders: value.orders.map((order) => order.key).sort(byText),
    units: { sell: unit(value.units.sell), buy: unit(value.units.buy) }, keys: value.keys.map(key), choices: sorted(value.choices.map(key)), otherCur: value.otherCur });
  return {
    tickets: sorted(tickets.map(ticket)),
    blocks: sorted(blocks.map((block) => ({ tickets: sorted(block.tickets.map(ticket)), split: block.split, total: block.total ? { ...ticket(block.total), transfer: null } : null,
      shared: sorted(block.shared.map(({ side, unit: whole, members }) => ({ side, unit: unit(whole), members: members.map((at) => block.tickets[at].orders[0].key).sort(byText) }))) }))),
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
  const better = (a, b) => compareLists([a.exact ? 0 : 1, ...rank(a.gap)], [b.exact ? 0 : 1, ...rank(b.gap)]) || byText(firstBizId(a.piece.rows), firstBizId(b.piece.rows));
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
  const orders = givenOrders.map((order) => ({ ...order, taken: { sell: false, buy: false }, kept: { sell: false, buy: false }, who: { ...order.holder } })).sort((a, b) => a.id - b.id);
  const pairs = [];
  const lastRefused = new Map(); // 被“一群”挡住的票 → 最后一次与它有边的平盘单

  const isPointed = (unit) => unit.alts.some((piece) => piece.rows.some((row) => row.rule));
  const pointsTo = (piece, order) => piece.rows.every((row) => row.rule && row.rule.refs.some((ref) => order.refs.includes(ref)));
  const originOf = (piece) => (new Set(piece.rows.map((row) => row.mainId)).size === 1 ? piece.rows[0].mainId : null); // null：混着
  const vetoed = (piece, order) => vetoes.some((veto) => veto.order === order.id && piece.rows.some((row) => row.id === veto.row));

  // 所用的 key 与平盘单对不对得上（条件 1）。bound 的只有那一张，只比有流水的各边；只比一边的另看 otherCur。
  function fits({ ticket, stage, bound }, order, key) {
    if (!key) return false;
    if (bound !== null) return order.id === bound && key.counts.every((side) => sameMoney(key[side], order[side]));
    if (stage === 'four') return fourSame(key, order);
    const [side] = key.counts;
    return sameMoney(key[side], order[side]) && (!ticket.otherCur || order[otherSide(side)].cur === ticket.otherCur);
  }
  // 每张票连同两边的流水（共用的也算）、所用的 key、算四个值还是只比一边。owner：它自己，或它所在的 Block；done、home（属于哪一步）记在 owner 上。
  function entryOf(ticket, units, owner) {
    const { id, identity, keys, bound = null } = ticket;
    const entry = { id, ticket, units, identity, bound, sides: SIDES.filter((side) => units[side]), whole: false, key: null };
    entry.owner = owner || Object.assign(entry, { done: false, home: entry.sides.some((side) => isPointed(units[side])) ? 'rule' : 'date' });
    entry.stage = bound !== null || !keys.length || (keys[0].sell && keys[0].buy) ? 'four' : 'one';
    if (entry.stage === 'one') [entry.key] = keys;
    else entry.key = (bound === null ? keys : keys.slice(0, 1)).find((key) => orders.some((order) => fits(entry, order, key))) || null; // -1 的没有这张平盘单，自然没有
    return entry;
  }
  const alone = tickets.map((ticket) => entryOf(ticket, ticket.units, null));
  const groups = [...blocks].sort((a, b) => a.id - b.id).map((block) => {
    const units = [...block.tickets.flatMap((ticket) => [ticket.units.sell, ticket.units.buy]), ...block.shared.map((item) => item.unit)].filter(Boolean);
    const group = { id: block.id, done: false, home: units.some(isPointed) ? 'rule' : 'date', dead: block.tickets.some((ticket) => ticket.bound === -1) };
    group.members = block.tickets.map((ticket, at) => {
      const unitOf = (side) => ticket.units[side] || block.shared.find((item) => item.side === side && item.members.includes(at))?.unit || null;
      return entryOf(ticket, { sell: unitOf('sell'), buy: unitOf('buy') }, group);
    }).sort((a, b) => a.id - b.id);
    // 能拆开配：每张票的四个值都有平盘单，同样四个值的票有几张，平盘单就至少有几张（bound 的只看那一张）。
    group.splits = block.split && group.members.every(({ key, bound }) => key && (bound !== null
      || group.members.filter((other) => other.bound === null && other.key && fourSame(other.key, key)).length <= orders.filter((order) => fourSame(key, order)).length));
    group.total = block.total && { ...entryOf({ ...block.total, id: block.id, bound: null }, block.total.units, group), whole: true };
    return group;
  });
  const entries = [...alone, ...groups.flatMap((group) => group.members)];

  // 这一步里一边可用的 Piece（“一边的日期”那张表的第二列）。
  function usable(unit, order, step) {
    if (step === 'origin') return unit.alts.every((piece) => originOf(piece) === '') ? unit.alts : unit.alts.filter((piece) => originOf(piece) === order.mainId);
    return step === 'rule' && isPointed(unit) ? unit.alts.filter((piece) => pointsTo(piece, order)) : unit.alts;
  }
  // 条件 3：平盘单的一边现在由 who 占着，这张票还能不能用（两边都看）。调拨单的、按合计而里面有调拨单的，要空着或就是它自己（按合计的，那一边以前也是按合计配的）；其他网关单的不能是调拨单；没有网关单的不看。
  function welcome({ whole, ticket, identity }, who) {
    if (whole ? identity.startsWith('transfer:') : ticket.transfer) return who === '' || who === identity;
    return !ticket.orders.length || !who.startsWith('transfer:');
  }
  // 条件 1–4 与“可用的 Piece”：能配给它的为空文本，不能的为原因。
  function refusal(entry, order, step, key = entry.key) {
    if (!fits(entry, order, key)) return 'key';
    if (key.counts.some((side) => !order.need[side] || order.taken[side])) return 'need';
    if (step === 'date' && key.counts.some((side) => order.pointed[side])) return 'pointed';
    if (!SIDES.every((side) => welcome(entry, order.who[side]))) return 'holder';
    if (step === 'origin' && !(order.mainId && entry.sides.some((side) => entry.units[side].alts.some((piece) => originOf(piece) === order.mainId)))) return 'origin';
    if (entry.sides.some((side) => !usable(entry.units[side], order, step).length)) return 'piece';
    return key.counts.some((side) => usable(entry.units[side], order, step).every((piece) => vetoed(piece, order))) ? 'veto' : '';
  }
  // 一边的日期：可用、又没有被取消过的 Piece 里最好的一个，连同用的是哪个 Piece；都没有的为 null。
  function dateOf(entry, order, side, step, onlySingle = false) {
    const unit = entry.units[side];
    const byRule = step === 'rule' && isPointed(unit);
    const wanted = (piece) => !onlySingle || (byRule && piece.rows.every((row) => row.rule.single));
    const dayOf = (row) => (byRule ? dates.ruleGap(side, row, order, row.rule) : dates.rowGap(side, row, order) || (step === 'origin' ? dates.freeGap(side, row, order) : null));
    return dates.best(usable(unit, order, step).filter((piece) => !vetoed(piece, order) && wanted(piece)).flatMap((piece) => {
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
    const reason = refusal(entry, order, step);
    if (reason) { if (reason !== 'key') on(`挡住：${reason}`); return []; }
    const dated = entry.key.counts.map((side) => ({ side, date: dateOf(entry, order, side, step, onlySingle) })).filter(({ date }) => date);
    const sides = dated.filter(({ date }) => within(range, date));
    return sides.length ? [{ order, entry, sides, value: valueOf(order, dated) }] : [];
  }));

  // 只比一边的第一条限制：平盘单的这一边是留着的。各张票按它自己那一步的条件看。
  function reservedBy(order, side) {
    if (order.kept[side]) return 'half';
    if (shadows.some((shadow) => shadow.side === side && fourSame(shadow, order))) return 'shadow';
    // 不能拆开配的一组，按合计找的那一张也算；里面有 bound 的，只看那一张。
    const totals = groups.filter(({ splits, total, members }) => !splits && total && members.every(({ bound }) => bound === null || bound === order.id)).map(({ total }) => total);
    const found = [...entries, ...totals].find((entry) => entry.stage === 'four' && !entry.owner.done && (entry.ticket.choices.length ? entry.ticket.choices : [entry.key])
      .some((key) => key && key.counts.includes(side) && !refusal(entry, order, entry.owner.home, key)));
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
  const manyOf = (entry, order, side, piece, used) => orders.some((other) => !used.includes(other) && fits(entry, other, entry.key) && dated(side, piece, other))
    || entries.some((other) => other !== entry && (entry.owner === entry || other.owner !== entry.owner) && other.stage === entry.stage
      && (other.ticket.choices.length ? other.ticket.choices : [other.key]).some((key) => fits(other, order, key) && key.counts.includes(side))
      && other.units[side].alts.some((alt) => dated(side, alt, order)));
  function record({ step, stage }, { order, entry }, side, date, block, used) {
    const many = manyOf(entry, order, side, date.piece, used);
    order.taken[side] = true;
    order.who[side] = entry.identity;
    pairs.push({ order: order.id, ticket: entry.id, side, rows: date.piece.rows.map((row) => row.id), exact: date.exact, gap: date.gap, step, stage, many, block, identity: entry.identity });
    on(`多候选：${block === null ? stage : 'block'} ${many ? '有' : '没有'}`);
    if (date.gap === null) on('gap 为 null');
    if (date.piece.rows.length > 1) on('配上的一笔有几行');
    if (date.piece.rows.some((row) => row.raw !== order[side].raw)) on('配上的原币种写法不同');
    if (entry.units[side].alts.some((piece) => vetoed(piece, order))) on('取消过一个，改认别的 Piece');
  }
  function commit(header, edge) {
    const { order, entry } = edge;
    for (const side of entry.key.counts) {
      const date = dateOf(entry, order, side, header.step, header.single);
      const inside = edge.sides.some((item) => item.side === side);
      if (!inside) on(date ? '调拨：范围外的一边一并算上' : '调拨：没有日期的一边不算');
      if (date) record(header, edge, side, date, null, [order]); else order.kept[side] = true;
    }
    entry.done = true;
    if (entry.ticket.choices.length) on(`用上 choices：${header.step}`);
    if (entry.bound !== null) on('用上 bound');
    if (entry.ticket.keys.length > 1 && entry.bound === null) on(`用第 ${entry.ticket.keys.indexOf(entry.key) + 1} 项 keys`);
    if (header.stage === 'one') on(`只比一边：${entry.ticket.transfer ? '调拨单' : entry.ticket.orders.length ? '其他网关单' : '没有网关单'}${entry.ticket.otherCur ? '，另看币种' : ''}`);
  }
  // 多对1：按 id 逐个来，能拆开的一次给每张票各找一张，不能的按合计找一张；各边的日期都要在这一轮的范围内。
  function matchBlocks(header, range) {
    const { step } = header;
    for (const group of groups.filter((item) => !item.done && !item.dead && (step === 'origin' || item.home === step))) {
      const bounds = group.members.map(({ bound }) => bound).filter((bound) => bound !== null);
      const planOf = (members) => {
        const edges = members.flatMap((entry) => orders.filter((order) => (!entry.whole || bounds.every((bound) => bound === order.id)) && !refusal(entry, order, step)).flatMap((order) => {
          const sides = entry.key.counts.map((side) => ({ side, date: dateOf(entry, order, side, step) }));
          return sides.every(({ date }) => within(range, date)) ? [{ order, entry, sides, value: valueOf(order, sides) }] : [];
        }));
        return { members, edges, best: bestForAll(members, edges) };
      };
      let plan = group.splits ? planOf(group.members) : null;
      if (!plan?.best && group.total && group.total.key && (!group.splits || step === 'origin')) plan = planOf([group.total]);
      if (!plan?.best) continue;
      const found = decide(header, plan.edges, plan.best);
      for (const item of found) for (const { side, date } of item.sides) record(header, item, side, date, group.id, found.map(({ order }) => order));
      group.done = true;
      on(nameOf(header));
      on(plan.members.length > 1 ? '整组：拆开配上' : '整组：按 total 配上');
      if (bounds.length) on('整组：里面有 bound 的配上');
    }
  }

  // choices：origin、rule 两步开始时，这一步指到的平盘单恰好落在其中一项，这一步就用它。
  function chooseItems(step) {
    for (const entry of alone.filter((item) => item.ticket.choices.length && !item.done)) {
      const { ticket, sides: [side], units } = entry;
      const aimed = (piece, order) => (step === 'origin' ? order.mainId && originOf(piece) === order.mainId : step === 'rule' && pointsTo(piece, order));
      const target = orders.filter((order) => units[side].alts.some((piece) => aimed(piece, order)));
      const items = ticket.choices.filter((key) => target.some((order) => fits(entry, order, key)));
      entry.key = items.length === 1 ? items[0] : null;
      entry.identity = entry.key ? identityOf(ticket.orders.filter((order) => sameMoney(order[otherSide(side)], entry.key[otherSide(side)])).sort(byNumber)[0]) : '';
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
          const edges = narrow(edgesOf(alone.filter((entry) => !entry.done && entry.key && entry.stage === stage && (step === 'origin' || entry.home === step) && choose(entry)), step, range, header.single));
          for (const edge of decide(header, edges, bestMatching(edges))) { on(nameOf(header)); if (step !== 'origin') on(`第 ${round} 轮：${stage}`); commit(header, edge); }
        };
        const asTransfer = ({ ticket, bound }) => stage === 'four' && (ticket.transfer || bound !== null);
        if (stage === 'four') {
          matchBlocks({ step, stage, round, pass: 'block', single: false, exactOnly: false }, range);
          solve('transfer', asTransfer);
        }
        for (const side of SIDES) {
          const mine = (entry) => !asTransfer(entry) && entry.key.counts.includes(side);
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
  const pairOf = ({ order, ticket, side, rows, exact, gap, step, stage, many, block, identity }) => ({ order, ticket, side, rows: [...rows].sort(byText), exact, gap, step, stage, many, block: block ?? null, identity });
  const listed = (list) => list.map(pairOf).sort((a, b) => a.order - b.order || byText(b.side, a.side));
  const [wantedPairs, actualPairs] = [listed(expected.pairs), listed(result.pairs)];
  for (let at = 0; at < Math.max(wantedPairs.length, actualPairs.length); at += 1) {
    if (!same(wantedPairs[at], actualPairs[at])) fail(`pairs 按平盘单、边排好的第 ${at + 1} 项不对`, wantedPairs[at] ?? null, actualPairs[at] ?? null);
  }
  const refused = (list) => list.map(({ ticket, orders }) => ({ ticket, orders: [...orders].sort((a, b) => a - b) })).sort((a, b) => a.ticket - b.ticket);
  if (!same(refused(expected.ambiguous), refused(result.ambiguous))) fail('ambiguous 不对', refused(expected.ambiguous), refused(result.ambiguous));
}

module.exports = { referenceBundle, canonicalBundle, verifyMatch, referenceMatch };
