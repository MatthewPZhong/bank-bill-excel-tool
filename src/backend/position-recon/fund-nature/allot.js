'use strict';

// 平盘资金性质校验·一行流水算到哪一笔上（🔴 资金口径，spec I31、I36）。几张单共用主对账Id、1对多拆成几笔时，单号对得上同一行流水的不止一笔；
// 一行只能算一笔，不然缺的那几笔看不出来。

// 一行配一笔，配上的尽量多，排在前面的优先：后面的可以让前面已经配上的换一行，但不会让它落空。返回 Map(need → 流水)。
function pairUp(needs, rowsOf) {
  const rowOf = new Map();
  const needOf = new Map();
  const dead = new Set(); // 从这些行出发怎么换都腾不出空行，以后不用再看
  for (const need of needs) {
    const from = new Map(); // 流水 → 由哪一笔找到它
    const queue = [need];
    let free = null;
    for (const current of queue) {
      for (const row of rowsOf(current)) {
        if (dead.has(row) || from.has(row)) continue;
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

// 金额正好相等的，一行算一笔；没配上的里，还有几笔合成一行的，一行算这几笔。
// needs：要配的各笔，排在前面的优先；rowsOf(need)：单号对得上它的流水，同一行在各笔里须是同一个对象；bundlesOf(还没配上的各笔)：哪几笔可能合成一行
// [{ needs, fits(row) }]。返回 Map(need → 流水)，配不上的不在里面。
function allotExact(needs, { rowsOf, isExact, bundlesOf = () => [] }) {
  const found = pairUp(needs, (need) => rowsOf(need).filter((row) => isExact(row, need)));
  const used = new Set(found.values());
  const bundles = pairUp(bundlesOf(needs.filter((need) => !found.has(need))), ({ needs: [first], fits }) => rowsOf(first).filter((row) => !used.has(row) && fits(row)));
  for (const [bundle, row] of bundles) for (const need of bundle.needs) found.set(need, row);
  return found;
}

// 分四遍，后一遍不用前面用过的行：1 金额正好相等的（allotExact）；2 单号就是这一笔的 Reference 的，几笔可以合用一行（多对1 是几张单合成一行）；3 只差金额的（渠道、
// 币种相同），一行算一笔；4 其余单号对得上的（isOther），一行算一笔。参数与返回同 allotExact。
function allotRows(needs, { rowsOf, isExact, isShared, isAlike, isOther = () => true, bundlesOf }) {
  const found = allotExact(needs, { rowsOf, isExact, bundlesOf });
  const used = new Set(found.values());
  const take = (pairs) => { for (const [need, row] of pairs) { found.set(need, row); used.add(row); } };
  const left = () => needs.filter((need) => !found.has(need));
  const freeRows = (fits) => (need) => rowsOf(need).filter((row) => !used.has(row) && fits(row, need));
  take(left().map((need) => [need, freeRows(isShared)(need)[0]]).filter(([, row]) => row));
  take(pairUp(left(), freeRows(isAlike)));
  take(pairUp(left(), freeRows(isOther)));
  return found;
}

module.exports = { allotExact, allotRows };
