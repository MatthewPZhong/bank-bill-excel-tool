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

// 分五遍，后一遍不用前面用过的行：1 金额正好相等的（allotExact）；2 只有发生额相等、差的是手续费的（isClose、closeBundlesOf），办法同第 1 遍，各笔配完以后，剩下的几笔再看一次有没有
// 正好合成一行的；3 单号就是这一笔的 Reference 的，几笔可以合用一行（多对1 是几张单合成一行）；4 只差金额的（渠道、币种相同），一行算一笔；5 其余单号对得上的（isOther），一行算一笔。
// byNearest([{ need, rows }])：第 4 遍按差多少重排各笔与它能用的行，差得少的在前；不给就照 needs、rowsOf 的先后。
// bannedAfter(到这时为止配上的, 第几遍)：从这一遍起不能再用的行，第 2、3 遍开始前各问一次；正好合成一行的不受限制。其余参数与返回同 allotExact。
function allotRows(needs, { rowsOf, isExact, isClose = () => false, isFirst, isShared, isAlike, isOther = () => true, byNearest = (list) => list, bundlesOf = () => [], closeBundlesOf = () => [], bannedAfter = () => new Set() }) {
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
  const alike = new Map(byNearest(left().map((need) => ({ need, rows: rowsFor(isAlike)(need) }))).map(({ need, rows }) => [need, rows]));
  take(pairUp([...alike.keys()], (need) => alike.get(need)));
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

// 说不准是谁的几行，一笔算一行：isFirst 的各笔配完，再配其余的；每一批先给拿得到 isAlike 的行的，再放开到 rowsOf 的每一行。先配上的不会落空，只可能换成自己的另一行，让出来给还没有的。返回 Map(need → 流水)。
function allotLoose(needs, { rowsOf, isAlike, isFirst }) {
  let found = new Map();
  // 先给 isAlike 的那一遍，被换的只能换成自己的另一行 isAlike 的、原来那一行，或离它最近的那一行（rowsOf 的第一行），不然为了多配一笔，会把它挤到别人的那一行上。
  for (const list of [needs.filter(isFirst), needs.filter((need) => !isFirst(need))]) {
    const held = found;
    found = pairUp(list, (need) => rowsOf(need).filter((row, at) => at === 0 || row === held.get(need) || isAlike(row, need)), { given: found, fits: isAlike });
    found = pairUp(list, rowsOf, { given: found });
  }
  return found;
}

module.exports = { pairUp, allotExact, allotRows, allotLoose, shortIfAdded, linked };
