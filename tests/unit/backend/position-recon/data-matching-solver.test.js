'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { MAX_DAYS, solve } = require('../../../../src/backend/position-recon/data-matching/solver');
const { randomizer } = require('../../../helpers/position-fund-random');

// 一条边：第 l 类平盘单配第 r 类票，相差 days 天。配一对得到 count 条边（调拨单两边都在的是 2），其中 exact 条精准、raw 条原币种写法不同。
const edge = (l, r, days, { exact = 0, count = 1, raw = 0 } = {}) => ({ l, r, exact, count, days, raw });
// left、right 是每一类有几个。配法写成 { '哪类平盘单-哪类票': 几对 }。
const run = (left, right, edges) => Object.fromEntries(solve({ left: [...left], right: [...right], edges }).map(([index, pairs]) => [`${edges[index].l}-${edges[index].r}`, pairs]));

test('没有边，或有一边一个都没有：一对都不配', () => {
  assert.deepEqual(solve({ left: [1], right: [1], edges: [] }), []);
  assert.deepEqual(solve({ left: [], right: [], edges: [] }), []);
  assert.deepEqual(run([0], [2], [edge(0, 0, 0)]), {});
  assert.deepEqual(run([2], [0], [edge(0, 0, 0)]), {});
  assert.deepEqual(run([0, 1], [1], [edge(0, 0, 0), edge(1, 0, 5)]), { '1-0': 1 }, '已经用完的那一类不算');
});

test('先求精准的边最多：为了多一条精准的，宁可少配几条', () => {
  assert.deepEqual(run([1, 1], [1, 1], [edge(0, 0, 9, { exact: 1 }), edge(0, 1, 0), edge(1, 0, 0)]), { '0-0': 1 });
  assert.deepEqual(run([1, 1], [1, 1], [edge(0, 0, 9, { exact: 1 }), edge(0, 1, 0, { count: 2 }), edge(1, 0, 0, { count: 2 })]), { '0-0': 1 }, '一条精准的比四条不精准的要紧');
  // 两边都精准的一对，与各有一边精准的两对，精准的边一样多：再比配上几条边。
  const half = { exact: 1, count: 2 };
  assert.deepEqual(run([1, 1], [1, 1], [edge(0, 0, 0, { exact: 2, count: 2 }), edge(0, 1, 9, half), edge(1, 0, 9, half)]), { '0-1': 1, '1-0': 1 });
});

test('精准的一样多，求配上的边最多：不管多出多少天，已经配上的也可以改配给别的', () => {
  assert.deepEqual(run([1, 1], [1, 1], [edge(0, 0, 1), edge(0, 1, 90), edge(1, 0, 90)]), { '0-1': 1, '1-0': 1 });
  assert.deepEqual(run([1], [1, 1], [edge(0, 0, 0), edge(0, 1, 90, { count: 2 })]), { '0-1': 1 }, '一对两条边的');
  // 第 2 类单只有票 1 能配、票 2 只有第 0 类单能配：要连着改两次才能三对都配上。
  assert.deepEqual(run([1, 1, 1], [1, 1, 1], [edge(0, 0, 0), edge(1, 0, 1), edge(1, 1, 0), edge(2, 1, 1), edge(0, 2, 9)]), { '0-2': 1, '1-0': 1, '2-1': 1 });
  // 一类有好几个的，一次可以退回几对。
  assert.deepEqual(run([3, 2], [2, 3], [edge(0, 0, 1), edge(0, 1, 4), edge(1, 0, 2)]), { '0-1': 3, '1-0': 2 });
});

test('边一样多，求相差天数的合计最小，不是各自挑最近的', () => {
  // 先挑最近的 0-0 会剩下 1-1，合计 10 天；换过来是 6 天。
  assert.deepEqual(run([1, 1], [1, 1], [edge(0, 0, 1), edge(0, 1, 4), edge(1, 0, 2), edge(1, 1, 9)]), { '0-1': 1, '1-0': 1 });
  assert.deepEqual(run([2], [1, 1, 1], [edge(0, 0, 3), edge(0, 1, 1), edge(0, 2, 2)]), { '0-1': 1, '0-2': 1 });
  // 一对两条边，与两对各一条边：看哪种天数少。
  assert.deepEqual(run([1, 1], [1, 1], [edge(0, 0, 9, { count: 2 }), edge(0, 1, 1), edge(1, 0, 1)]), { '0-1': 1, '1-0': 1 });
  assert.deepEqual(run([1, 1], [1, 1], [edge(0, 0, 1, { count: 2 }), edge(0, 1, 1), edge(1, 0, 1)]), { '0-0': 1 });
});

test('天数也一样，求原币种写法不同的最少；少一天比写法全都不同要紧', () => {
  assert.deepEqual(run([1], [1, 1], [edge(0, 0, 1, { raw: 1 }), edge(0, 1, 1)]), { '0-1': 1 });
  assert.deepEqual(run([1], [1, 1], [edge(0, 0, 1, { raw: 1 }), edge(0, 1, 2)]), { '0-0': 1 });
  // 只有两种能全配上的配法：各配自己的共 4 天、8 条边写法都不同，各配下一个的共 5 天、写法都相同。
  const own = [0, 1, 2, 3].map((at) => edge(at, at, 1, { count: 2, raw: 2 }));
  const next = [0, 1, 2, 3].map((at) => edge(at, (at + 1) % 4, at ? 1 : 2, { count: 2 }));
  assert.deepEqual(run([1, 1, 1, 1], [1, 1, 1, 1], [...next, ...own]), { '0-0': 1, '1-1': 1, '2-2': 1, '3-3': 1 });
});

test('同样好的，下标靠前的先配，配满一类再配下一类', () => {
  assert.deepEqual(run([1, 1], [1], [edge(0, 0, 3), edge(1, 0, 3)]), { '0-0': 1 });
  assert.deepEqual(run([1], [1, 1], [edge(0, 0, 3), edge(0, 1, 3)]), { '0-0': 1 });
  assert.deepEqual(run([2, 2], [3], [edge(0, 0, 3), edge(1, 0, 3)]), { '0-0': 2, '1-0': 1 });
  assert.deepEqual(run([3], [2, 2], [edge(0, 0, 3), edge(0, 1, 3)]), { '0-0': 2, '0-1': 1 });
  const input = { left: [2, 2], right: [3], edges: [edge(0, 0, 3), edge(1, 0, 3)] };
  solve(input);
  assert.deepEqual([input.left, input.right], [[0, 1], [0]], '传进来的个数改写成剩下几个');
});

test('二十万对、日期又都认不出（按 MAX_DAYS 天算）：差一天、差一处写法仍分得出来', () => {
  const half = 100000;
  assert.equal(MAX_DAYS, 100000);
  assert.deepEqual(run([2 * half], [half, half, half], [edge(0, 0, MAX_DAYS, { raw: 1 }), edge(0, 1, MAX_DAYS), edge(0, 2, MAX_DAYS - 1, { raw: 1 })]), { '0-1': half, '0-2': half });
  assert.deepEqual(run([half, half], [half, half], [edge(0, 0, MAX_DAYS, { exact: 1, count: 2 }), edge(0, 1, 0, { count: 2 }), edge(1, 0, MAX_DAYS, { count: 2 }), edge(1, 1, 0)]), { '0-0': half, '1-1': half });
});

// 对照：把每条边配几对全都试一遍，取（精准的边、边、天数、写法不同的）最好的。
const compareValues = (a, b) => b[0] - a[0] || b[1] - a[1] || a[2] - b[2] || a[3] - b[3]; // 负数表示 a 更好
const valueOf = (edges, pairs) => pairs.reduce((sum, [index, times]) => ['exact', 'count', 'days', 'raw'].map((name, at) => sum[at] + times * edges[index][name]), [0, 0, 0, 0]);
function bestValue({ left, right, edges }, at = 0, value = [0, 0, 0, 0]) {
  if (at === edges.length) return value;
  const { l, r } = edges[at];
  let best = null;
  for (let times = 0; times <= Math.min(left[l], right[r]); times += 1) {
    const rest = { left: left.with(l, left[l] - times), right: right.with(r, right[r] - times), edges };
    const found = bestValue(rest, at + 1, valueOf(edges, [[at, times]]).map((part, index) => part + value[index]));
    if (!best || compareValues(found, best) < 0) best = found;
  }
  return best;
}

test('一个让一个、连成一长串才多配得上一对：几万类也走得完', () => {
  // 每一类票都能配前后两类平盘单，配前一类的在前；要全都配上，得从头到尾每一对都改一遍。
  const count = 30000;
  const edges = Array.from({ length: count }, (_, at) => [edge(at, at, 0), ...(at + 1 < count ? [edge(at + 1, at, 0)] : [])]).flat();
  const reversed = [...edges].reverse();
  for (const list of [edges, reversed]) {
    const pairs = solve({ left: Array(count).fill(1), right: Array(count).fill(1), edges: list });
    assert.equal(pairs.length, count);
    assert.equal(new Set(pairs.map(([index]) => list[index].l)).size, count);
  }
  // 头一类平盘单只能配第一类票时，剩下的一律往后让一位。
  const shifted = Array.from({ length: count }, (_, at) => [edge(at, at, 0), edge(at + 1, at, 0)]).flat();
  const pairs = solve({ left: Array(count + 1).fill(1), right: Array(count).fill(1), edges: [...shifted, edge(count, 0, 0)] });
  assert.equal(pairs.length, count);
});

test('小规模随机数据：每一类都没有超过个数，合计与穷举出来的最优相同', () => {
  const seen = { 一对都没有: 0, 少配了精准以外的: 0, 没有挑最近的: 0, 一类配几对: 0, 日期认不出: 0 };
  for (let seed = 1; seed <= 600; seed += 1) {
    const { chance, pick, int } = randomizer(seed);
    const sizes = () => Array.from({ length: 1 + int(3) }, () => pick([1, 1, 1, 2, 3]));
    const [left, right] = [sizes(), sizes()];
    const near = pick([[0, 1, 2, 7], [1, 1, 2], [0, 7, MAX_DAYS]]);
    const edges = left.flatMap((_left, l) => right.flatMap((_right, r) => {
      const count = pick([1, 1, 1, 2]);
      return chance(0.6) ? [edge(l, r, pick(near), { count, exact: chance(0.3) ? 1 + int(count) : 0, raw: int(count + 1) })] : [];
    }));
    const input = { left: [...left], right: [...right], edges };
    const pairs = solve(input);
    const where = `种子 ${seed}：${JSON.stringify({ left, right, edges, pairs })}`;
    assert.equal(new Set(pairs.map(([index]) => index)).size, pairs.length, where);
    assert.ok(pairs.every(([, times]) => Number.isInteger(times) && times > 0), where);
    // left、right 改写成剩下几个：不能是负数，也要与配上的对数相符。
    for (const [rest, size, name] of [[input.left, left, 'l'], [input.right, right, 'r']]) {
      const used = size.map((_count, at) => pairs.reduce((sum, [index, times]) => sum + (edges[index][name] === at ? times : 0), 0));
      assert.deepEqual(rest, size.map((count, at) => count - used[at]), where);
      assert.ok(rest.every((count) => count >= 0), where);
    }
    const value = valueOf(edges, pairs);
    assert.deepEqual(value, bestValue({ left, right, edges }), where);

    if (!pairs.length) seen.一对都没有 += 1;
    const most = bestValue({ left, right, edges: edges.map((item) => ({ ...item, exact: 0 })) })[1];
    if (value[1] < most) seen.少配了精准以外的 += 1;
    if (edges.length && !pairs.some(([index]) => edges[index].days === Math.min(...edges.map((item) => item.days)))) seen.没有挑最近的 += 1;
    if (pairs.some(([, times]) => times > 1)) seen.一类配几对 += 1;
    if (value[2] >= MAX_DAYS) seen.日期认不出 += 1;
  }
  assert.ok(Object.values(seen).every((count) => count >= 10), JSON.stringify(seen));
});

// 对照：把每一类展开成一个一个，左边的逐个挑一个还没用过的右边（或不配），取最好的。countFirst 时先比边数再比精准。
function bestByItems({ left, right, edges, countFirst }) {
  const lefts = left.flatMap((count, l) => Array(count).fill(l));
  const rights = right.flatMap((count, r) => Array(count).fill(r));
  const edgeOf = new Map(edges.map((item) => [`${item.l} ${item.r}`, item]));
  const order = countFirst ? ['count', 'exact', 'days', 'raw'] : ['exact', 'count', 'days', 'raw'];
  const isBetter = (a, b) => { for (const [at, name] of order.entries()) if (a[name] !== b[name]) return at < 2 ? a[name] > b[name] : a[name] < b[name]; return false; };
  const used = rights.map(() => false);
  const visit = (at) => {
    if (at === lefts.length) return { exact: 0, count: 0, days: 0, raw: 0 };
    let best = visit(at + 1);
    rights.forEach((r, index) => {
      const item = edgeOf.get(`${lefts[at]} ${r}`);
      if (!item || used[index]) return;
      used[index] = true;
      const rest = visit(at + 1);
      used[index] = false;
      const found = { exact: rest.exact + item.exact, count: rest.count + item.count, days: rest.days + item.days, raw: rest.raw + item.raw };
      if (isBetter(found, best)) best = found;
    });
    return best;
  };
  return visit(0);
}

test('类多一些的随机数据：先求精准或先求边数，都与逐个枚举的最优相同', () => {
  const seen = { 先求边数: 0, 两种次序结果不同: 0, 没有全配上: 0, 有一类两个: 0 };
  for (let seed = 1; seed <= 400; seed += 1) {
    const { chance, pick, int } = randomizer(seed);
    const sizes = () => { const list = Array(4 + int(2)).fill(1); if (chance(0.3)) list[int(list.length)] = 2; return list; };
    const [left, right] = [sizes(), sizes()];
    const near = pick([[0, 1, 2, 7], [1, 1, 2], [0, 3, 3, 9]]);
    const edges = left.flatMap((_left, l) => right.flatMap((_right, r) => {
      const count = pick([1, 1, 2]);
      return chance(0.45) ? [edge(l, r, pick(near), { count, exact: chance(0.4) ? 1 + int(count) : 0, raw: int(count + 1) })] : [];
    }));
    const countFirst = chance(0.5);
    const pairs = solve({ left: [...left], right: [...right], edges, countFirst });
    const [exact, count, days, raw] = valueOf(edges, pairs);
    const where = `种子 ${seed}：${JSON.stringify({ left, right, edges, countFirst, pairs })}`;
    assert.deepEqual({ exact, count, days, raw }, bestByItems({ left, right, edges, countFirst }), where);
    if (countFirst) seen.先求边数 += 1;
    if (JSON.stringify(bestByItems({ left, right, edges, countFirst: true })) !== JSON.stringify(bestByItems({ left, right, edges, countFirst: false }))) seen.两种次序结果不同 += 1;
    if (pairs.reduce((sum, [, times]) => sum + times, 0) < Math.min(left.reduce((sum, item) => sum + item, 0), right.reduce((sum, item) => sum + item, 0))) seen.没有全配上 += 1;
    if (left.includes(2) || right.includes(2)) seen.有一类两个 += 1;
  }
  assert.ok(Object.values(seen).every((count) => count >= 20), JSON.stringify(seen));
});
