'use strict';

// 平盘资金性质校验·一行流水算到哪一笔上（🔴 资金口径，spec I31、I36）。几张单共用主对账Id、1对多拆成几笔时，单号对得上同一行流水的不止一笔；
// 一行只能算一笔，不然缺的那几笔看不出来。

// 一行配一笔，配上的尽量多，排在前面的优先：后面的可以让前面已经配上的换一行，但不会让它落空。given：已经配好的（写法同返回），同样可以换；
// fits(row, need)：这一次只给能拿到这样一行的，被换的不论，换成 rowsOf 里自己的哪一行都行。返回 Map(need → 流水)。
function pairUp(needs, rowsOf, { given = new Map(), fits = () => true } = {}) {
  const rowOf = new Map(given);
  const needOf = new Map([...given].map(([need, row]) => [row, need]));
  const dead = new Set(); // 从这些行出发怎么换都腾不出空行，以后不用再看
  for (const need of needs) {
    if (rowOf.has(need)) continue;
    const from = new Map(); // 流水 → 由哪一笔找到它
    const queue = [need];
    let free = null;
    for (const current of queue) {
      for (const row of rowsOf(current)) {
        if (dead.has(row) || from.has(row) || (current === need && !fits(row, need))) continue;
        from.set(row, current);
        if (!needOf.has(row)) { free = row; break; }
        queue.push(needOf.get(row));
      }
      if (free) break;
    }
    if (!free) { for (const row of from.keys()) dead.add(row); continue; }
    for (let row = free; row;) {
      const owner = from.get(row);
      const before = rowOf.get(owner);
      rowOf.set(owner, row);
      needOf.set(row, owner);
      row = before;
    }
  }
  return rowOf;
}

// 同 pairUp，有 isFirst(row, need) 时分两遍：满足它的先配，没配上的再从剩下的行里配。
function pairInTurn(needs, rowsOf, isFirst) {
  if (!isFirst) return pairUp(needs, rowsOf);
  const found = pairUp(needs, (need) => rowsOf(need).filter((row) => isFirst(row, need)));
  const used = new Set(found.values());
  for (const [need, row] of pairUp(needs.filter((item) => !found.has(item)), (item) => rowsOf(item).filter((candidate) => !used.has(candidate)))) found.set(need, row);
  return found;
}

// 一笔能用的行按差多少排：差得少的在前，比不了的（gapOf 为 null）在后，一样的次序不变。
function byGap(rows, need, gapOf) {
  const gaps = new Map(rows.map((row) => [row, gapOf(row, need)]));
  const [near, others] = [true, false].map((isNear) => rows.filter((row) => (gaps.get(row) !== null) === isNear));
  return near.sort((left, right) => (gaps.get(left) === gaps.get(right) ? 0 : gaps.get(left) < gaps.get(right) ? -1 : 1)).concat(others);
}
// 给 gapsOf 看的各笔 { need, rows }：一笔一笔地取，看过就不留，几十万笔各留一份候选会撑满内存。
function* rowsInTurn(needs, rowsOf) { for (const need of needs) yield { need, rows: rowsOf(need) }; }
// 排先后：每次从还没有挑到的各笔、还没有挑走的行里挑差得最少的一对，挑到的依次在前。差得一样的先给 list 里排在前面的笔，同一笔取 rows 里排在前面的行。没有挑到的在后面，照自己最近的那一行差多少排：
// 能比的行都给别人挑走了，只能等别人让出来；没有能比的排在最后。list：[{ need, rows, nearest }]，rows 照 byGap 排好的；nearest：自己最近的那一行，不给就是 rows 的第一行，前一遍已经给了别人的不在 rows 里，
// 要另外给。返回 [{ need, rows }]，挑到的那一行挪到最前面。rows 是就地改的，不另留一份：一个单号被很多笔、很多行共用时，每多留一份都要占很多内存。
function nearestFirst(list, gapOf) {
  const items = list.map(({ need, rows, nearest = rows[0] }, turn) => ({ need, rows, turn, at: 0, gap: rows.length ? gapOf(rows[0], need) : null, first: nearest === undefined ? null : gapOf(nearest, need), isPicked: false }));
  const isBefore = (left, right) => (left.gap === right.gap ? left.turn < right.turn : left.gap < right.gap);
  const heap = items.filter(({ gap }) => gap !== null); // 最小堆：差得最少的一笔在最上面
  const sink = (at) => {
    for (let from = at; ;) {
      let next = 2 * from + 1;
      if (next + 1 < heap.length && isBefore(heap[next + 1], heap[next])) next += 1;
      if (next >= heap.length || !isBefore(heap[next], heap[from])) return;
      [heap[from], heap[next]] = [heap[next], heap[from]];
      from = next;
    }
  };
  for (let at = heap.length >> 1; at >= 0; at -= 1) sink(at);
  const used = new Set();
  const picked = [];
  while (heap.length) {
    const [item] = heap;
    const { need, rows } = item;
    while (item.at < rows.length && used.has(rows[item.at])) item.at += 1; // 最近的给别人挑走了，看下一行
    const gap = item.at < rows.length ? gapOf(rows[item.at], need) : null;
    if (gap !== null && gap !== item.gap) { item.gap = gap; sink(0); continue; }
    if (gap !== null) {
      used.add(rows[item.at]);
      if (item.at) rows.unshift(...rows.splice(item.at, 1));
      picked.push({ need, rows });
      item.isPicked = true;
    }
    const last = heap.pop();
    if (heap.length) { heap[0] = last; sink(0); }
  }
  const left = items.filter(({ isPicked }) => !isPicked);
  return [...picked, ...[...left.filter(({ first }) => first !== null).sort((one, other) => (one.first === other.first ? 0 : one.first < other.first ? -1 : 1)), ...left.filter(({ first }) => first === null)].map(({ need, rows }) => ({ need, rows }))];
}

// 几笔合成一行的，一行算这几笔。bundles：哪几笔可能合成一行 [{ needs, fits(row) }]。返回 [[need, 流水]]。
const bundleUp = (bundles, rowsOf) => [...pairUp(bundles, ({ needs: [first], fits }) => rowsOf(first).filter(fits))].flatMap(([{ needs }, row]) => needs.map((need) => [need, row]));

// 金额正好相等的，一行算一笔；没配上的里，还有几笔合成一行的，一行算这几笔。
// needs：要配的各笔，排在前面的优先；rowsOf(need)：单号对得上它的流水，同一行在各笔里须是同一个对象；bundlesOf(还没配上的各笔)：哪几笔可能合成一行，写法见 bundleUp；
// isFirst：同样相等的，先配满足它的（见 pairInTurn）。返回 Map(need → 流水)，配不上的不在里面。
function allotExact(needs, { rowsOf, isExact, isFirst, bundlesOf = () => [] }) {
  const found = pairInTurn(needs, (need) => rowsOf(need).filter((row) => isExact(row, need)), isFirst);
  const used = new Set(found.values());
  for (const [need, row] of bundleUp(bundlesOf(needs.filter((item) => !found.has(item))), (item) => rowsOf(item).filter((candidate) => !used.has(candidate)))) found.set(need, row);
  return found;
}

const noGaps = () => () => null;
// 分五遍，后一遍不用前面用过的行：1 金额正好相等的（allotExact）；2 只有发生额相等、差的是手续费的（isClose、closeBundlesOf），办法同第 1 遍，各笔配完以后，剩下的几笔再看一次有没有
// 正好合成一行的；3 单号就是这一笔的 Reference 的，几笔可以合用一行（多对1 是几张单合成一行）；4 只差金额的（渠道、币种相同），一行算一笔，与剩下的哪一行差得最少的先配（nearestFirst）；
// 5 其余单号对得上的（isOther），一行算一笔。gapsOf(各笔的 { need, rows })（一笔一笔地给，只能从头到尾看一遍，见 rowsInTurn）：返回 gapOf(row, need)，这一笔与这一行差多少，比不了的为 null；不给就照 needs、rowsOf 的先后。
// bannedAfter(到这时为止配上的, 第几遍)：从这一遍起不能再用的行，第 2、3 遍开始前各问一次；正好合成一行的不受限制。其余参数与返回同 allotExact。
function allotRows(needs, { rowsOf, isExact, isClose = () => false, isFirst, isShared, isAlike, isOther = () => true, gapsOf = noGaps, bundlesOf = () => [], closeBundlesOf = () => [], bannedAfter = () => new Set() }) {
  const found = allotExact(needs, { rowsOf, isExact, isFirst, bundlesOf });
  const used = new Set(found.values());
  const take = (pairs) => { for (const [need, row] of pairs) { found.set(need, row); used.add(row); } };
  const left = () => needs.filter((need) => !found.has(need));
  const unused = (need) => rowsOf(need).filter((row) => !used.has(row));
  const allowing = (banned) => (fits) => (need) => unused(need).filter((row) => !banned.has(row) && fits(row, need));
  let rowsFor = allowing(bannedAfter(found, 2));
  take(pairInTurn(left(), rowsFor(isClose), isFirst));
  take(bundleUp(bundlesOf(left()), unused));
  take(bundleUp(closeBundlesOf(left()), rowsFor(() => true)));
  rowsFor = allowing(bannedAfter(found, 3));
  take(left().map((need) => [need, rowsFor(isShared)(need)[0]]).filter(([, row]) => row));
  const alike = left();
  const gapOf = gapsOf(rowsInTurn(alike, rowsFor(isAlike)));
  const inTurn = new Map(nearestFirst(alike.map((need) => ({ need, rows: byGap(rowsFor(isAlike)(need), need, gapOf) })), gapOf).map(({ need, rows }) => [need, rows]));
  take(pairUp([...inTurn.keys()], (need) => inTurn.get(need)));
  take(pairUp(left(), rowsFor(isOther)));
  return found;
}

// base 各笔照 allotExact 配好以后，groups 里哪几组只要再加进来就不够分：能用的行都占着，占着的几笔换来换去也腾不出来。一组的几笔（同一张单的）一起加，各组之间各看各的。返回不够分的几组。
function shortIfAdded(base, groups, { rowsOf, isExact, bundlesOf }) {
  const found = allotExact(base, { rowsOf, isExact, bundlesOf });
  const exactRows = (need) => rowsOf(need).filter((row) => isExact(row, need));
  const taken = new Set(found.values());
  const usersOf = new Map(); // 流水 → 配上了、也能改用这一行的各笔
  for (const need of found.keys()) for (const row of exactRows(need)) { if (!usersOf.has(row)) usersOf.set(row, []); usersOf.get(row).push(need); }
  const open = new Set([...usersOf.keys()].filter((row) => !taken.has(row))); // 空着的行，和换得出来的行（边走边加）
  for (const row of open) for (const need of usersOf.get(row)) open.add(found.get(need));
  const usable = (need) => exactRows(need).filter((row) => !taken.has(row) || open.has(row));
  // 一笔的，有一行能用就够；几笔的要一起配一遍，各自都够、合起来可能不够。能用的行都相同的几组结果相同，只配一次。
  const movable = new Map([...found].filter(([, row]) => open.has(row)));
  const idOf = new Map();
  const known = new Map();
  const isShort = (group) => {
    const rows = group.map(usable);
    if (rows.some((list) => !list.length)) return true;
    if (group.length === 1) return false;
    const key = rows.map((list) => list.map((row) => { if (!idOf.has(row)) idOf.set(row, idOf.size); return idOf.get(row); }).join(',')).join('|');
    if (!known.has(key)) known.set(key, pairUp(group, usable, { given: movable }).size < movable.size + group.length);
    return known.get(key);
  };
  return groups.filter(isShort);
}

// 互相牵连（linksOf 有相同的一项）的几笔放在一起。返回 [各笔]，每一份里的先后不变。
function linked(needs, linksOf) {
  const headOf = new Map(needs.map((need) => [need, need]));
  const find = (need) => { let head = need; while (headOf.get(head) !== head) { headOf.set(head, headOf.get(headOf.get(head))); head = headOf.get(head); } return head; };
  const ownerOf = new Map();
  for (const need of needs) for (const row of linksOf(need)) { if (ownerOf.has(row)) headOf.set(find(need), find(ownerOf.get(row))); else ownerOf.set(row, need); }
  return [...Map.groupBy(needs, find).values()];
}

// 说不准是谁的几行，一笔算一行：isFirst 的各笔配完，再配其余的；每一批先给拿得到 isAlike 的行的，再放开到 rowsOf 的每一行；每一遍里，与这时还空着的哪一行差得最少的先配（gapsOf 见 allotRows）。
// 先配上的不会落空，只可能换成自己的另一行，让出来给还没有的。返回 Map(need → 流水)。
function allotLoose(needs, { rowsOf, isAlike, isFirst, gapsOf = noGaps }) {
  const gapOf = gapsOf(rowsInTurn(needs, rowsOf));
  const rowsBy = new Map(needs.map((need) => [need, byGap(rowsOf(need), need, gapOf)]));
  let found = new Map();
  for (const list of [needs.filter(isFirst), needs.filter((need) => !isFirst(need))]) {
    const held = found;
    // 先给 isAlike 的那一遍，被换的只能换成自己的另一行 isAlike 的、原来那一行，或离它最近的那一行，不然为了多配一笔，会把它挤到别人的那一行上。
    const isKept = (row, need) => row === rowsBy.get(need)[0] || row === held.get(need) || isAlike(row, need);
    for (const [fits, canMove] of [[isAlike, isKept], [() => true, () => true]]) {
      const used = new Set(found.values());
      const firstOf = new Map(nearestFirst(list.filter((need) => !found.has(need)).map((need) => { const rows = rowsBy.get(need).filter((row) => fits(row, need)); return { need, rows: rows.filter((row) => !used.has(row)), nearest: rows[0] }; }), gapOf)
        .map(({ need, rows }) => [need, rows[0]]));
      found = pairUp([...firstOf.keys()], (need) => { const rows = rowsBy.get(need).filter((row) => canMove(row, need)); const first = firstOf.get(need); return first === undefined ? rows : [first, ...rows.filter((row) => row !== first)]; }, { given: found, fits });
    }
  }
  return found;
}

module.exports = { pairUp, allotExact, allotRows, allotLoose, shortIfAdded, linked };
