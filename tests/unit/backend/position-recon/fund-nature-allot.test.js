'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { allotExact, allotRows, allotLoose, shortIfAdded } = require('../../../../src/backend/position-recon/fund-nature/allot');
const { allotments } = require('../../../helpers/position-fund-reference');
const { randomizer } = require('../../../helpers/position-fund-random');

// needs：[名称, { 流水: 'exact' | 'close' | 'shared' | 'alike' | 'near' }]。exact 金额正好，close 只有发生额相等，shared 单号就是这一笔的 Reference（几笔可以合用），alike 只差金额，near 只有单号对得上。
const relationOf = (table) => { const is = (name) => (row, need) => table.get(need)[row] === name; return { rowsOf: (need) => Object.keys(table.get(need)), isExact: is('exact'), isClose: is('close'), isShared: is('shared'), isAlike: is('alike') }; };
const allot = (...needs) => { const table = new Map(needs); return Object.fromEntries(allotRows([...table.keys()], relationOf(table))); };

test('一行只算一笔：先给金额正好的，再给只有发生额相等的、单号就是自己 Reference 的、只差金额的，其余按先后', () => {
  assert.deepEqual(allot(['A', { x: 'near' }], ['B', { x: 'exact' }]), { B: 'x' });
  assert.deepEqual(allot(['A', { x: 'near' }], ['B', { x: 'near' }]), { A: 'x' });
  assert.deepEqual(allot(['A', { x: 'shared' }], ['B', { x: 'shared' }]), { A: 'x', B: 'x' }, '几张单合成一行到账');
  assert.deepEqual(allot(['A', { x: 'near' }], ['B', { x: 'shared' }]), { B: 'x' });
  assert.deepEqual(allot(['A', { x: 'near' }], ['B', { x: 'alike' }]), { B: 'x' });
  assert.deepEqual(allot(['A', { x: 'alike' }], ['B', { x: 'alike', y: 'near' }], ['C', { x: 'shared' }]), { C: 'x', B: 'y' });
  assert.deepEqual(allot(['A', { x: 'close' }], ['B', { x: 'exact' }]), { B: 'x' });
  assert.deepEqual(allot(['A', { x: 'shared' }], ['B', { x: 'close' }]), { B: 'x' });
  assert.deepEqual(allot(['A', { x: 'alike', y: 'alike' }], ['B', { x: 'close' }]), { B: 'x', A: 'y' }, '金额不同的不占走只差手续费的那一行');
  // 差多少只管只差金额的那一遍：看的是还没用掉的行；只有单号对得上的那一遍照原来的先后。
  const seen = [];
  const table = new Map([['A', { x: 'alike', z: 'near', w: 'alike' }], ['B', { x: 'alike', z: 'near' }], ['C', { w: 'exact', z: 'near' }], ['D', { z: 'near' }]]);
  const gapsOf = (list) => { seen.push([...list].map(({ need, rows }) => `${need} ${rows.join('')}`)); return (_row, need) => ({ A: 2, B: 1 }[need]); };
  assert.deepEqual([Object.fromEntries(allotRows([...table.keys()], { ...relationOf(table), gapsOf })), seen], [{ C: 'w', B: 'x', A: 'z' }, [['A x', 'B x', 'D ']]]);
});

test('只差金额的，每次先给与剩下的哪一行差得最少的那一笔：最近的那一行给了别人，就看它与下一行差多少', () => {
  // needs：[名称, { 流水: 差多少 }]，为 null 的比不了。
  const nearest = (...needs) => { const table = new Map(needs); return Object.fromEntries(allotRows([...table.keys()], { rowsOf: (need) => Object.keys(table.get(need)), isExact: () => false, isShared: () => false, isAlike: () => true, gapsOf: () => (row, need) => table.get(need)[row] })); };
  // C 离 x 比 B 离 y 近，但 x 给了 A；剩下的 y 离 B 近得多。
  const [A, B, C] = [['A', { x: 1, y: 7790 }], ['B', { x: 7801, y: 10 }], ['C', { x: 9, y: 7782 }]];
  for (const list of [[A, B, C], [C, B, A], [B, C, A], [C, A, B]]) assert.deepEqual(nearest(...list), { A: 'x', B: 'y' });
  assert.deepEqual(nearest(['A', { x: 5, y: 5 }], ['B', { x: 5 }]), { A: 'y', B: 'x' }, '差得一样的照先后，后面的可以让前面的换一行');
  assert.deepEqual(nearest(['A', { x: null }], ['B', { x: 100 }]), { B: 'x' }, '比不了的在后');
  assert.deepEqual(nearest(['A', { x: null, y: null }], ['B', { x: 100, y: 3 }], ['C', { y: 4 }]), { B: 'x', C: 'y' }, '都给人挑走了的，在比不了的前面等别人让出来');
  // 每一笔都只差一点、抢同几行的：一行一行往后看，都看完了的就没有。
  const crowd = Array.from({ length: 6 }, (_value, at) => [`N${at}`, Object.fromEntries(Array.from({ length: 4 }, (_row, index) => [`r${index}`, 10 * index + at]))]);
  assert.deepEqual(nearest(...crowd.toReversed()), { N0: 'r0', N1: 'r1', N2: 'r2', N3: 'r3' });
});

test('后面的可以让前面已经配上的换一行，但不会让它落空', () => {
  assert.deepEqual(allot(['A', { x: 'exact', y: 'exact' }], ['B', { x: 'exact' }]), { A: 'y', B: 'x' });
  assert.deepEqual(allot(['A', { x: 'near', y: 'near' }], ['B', { y: 'near', z: 'near' }], ['C', { x: 'near' }]), { A: 'y', B: 'z', C: 'x' });
  assert.deepEqual(allot(['A', { x: 'exact' }], ['B', { x: 'exact' }]), { A: 'x' });
  // 金额正好的先占了 x，只有单号对得上的那一笔不能再把它换走。
  assert.deepEqual(allot(['A', { x: 'near' }], ['B', { x: 'exact', y: 'near' }]), { B: 'x' });
});

test('几笔合成一行的，一行算这几笔；用掉的行不再给别的', () => {
  // bundles：[[哪几笔, 正好是它们合计的几行]]。
  const share = (bundles, needs, extra = {}) => {
    const table = new Map(needs);
    return Object.fromEntries(allotRows([...table.keys()], { ...relationOf(table), ...extra,
      bundlesOf: (left) => bundles.filter(([list]) => list.every((need) => left.includes(need))).map(([list, rows]) => ({ needs: list, fits: (row) => rows.includes(row) })) }));
  };
  const pair = (name) => [[`${name}1`, { x: 'near' }], [`${name}2`, { x: 'near' }]];
  const whole = (name) => [[`${name}1`, `${name}2`], ['x']];
  assert.deepEqual(share([whole('A')], pair('A')), { A1: 'x', A2: 'x' });
  assert.deepEqual(share([whole('A')], [...pair('A'), ['B', { x: 'exact' }]]), { B: 'x' }, '先给正好是一笔的');
  assert.deepEqual(share([whole('A')], [['B', { x: 'near' }], ...pair('A')]), { A1: 'x', A2: 'x' }, '比只有单号对得上的先');
  assert.deepEqual(share([whole('A'), whole('B')], [...pair('A'), ...pair('B')]), { A1: 'x', A2: 'x' }, '一行只够一组');
  assert.deepEqual(share([whole('A')], [['A1', { x: 'near', y: 'exact' }], ['A2', {}]]), { A1: 'y' }, '已经配上的不再算进去');
  assert.deepEqual(share([], [['A', { x: 'near' }], ['B', { y: 'near' }]], { isOther: (row) => row !== 'x' }), { B: 'y' }, '单号对得上也不能给的');
  // 只有发生额等于几笔合计的，排在正好相等的一行、几笔之后，只差金额的一行之前。
  const closeBundlesOf = (left) => (['A1', 'A2'].every((need) => left.includes(need)) ? [{ needs: ['A1', 'A2'], fits: (row) => row === 'x' }] : []);
  assert.deepEqual(share([], [['B', { x: 'alike' }], ...pair('A')], { closeBundlesOf }), { A1: 'x', A2: 'x' });
  assert.deepEqual([share([], [...pair('A'), ['B', { x: 'close' }]], { closeBundlesOf }), share([whole('B')], [...pair('A'), ...pair('B')], { closeBundlesOf })], [{ B: 'x' }, { B1: 'x', B2: 'x' }]);
});

test('说不准是谁的几行一笔算一行：先给 isFirst 的，再给其余的；每一批里拿得到 isAlike 的行的先拿，已经拿到的只会换成自己的另一行', () => {
  // needs：[名称, { 流水: 'alike' | 'near' }, 是不是 isFirst]。
  const loose = (...needs) => { const table = new Map(needs.map(([name, rows, first = false]) => [name, { rows, first }]));
    return Object.fromEntries(allotLoose([...table.keys()], { rowsOf: (need) => Object.keys(table.get(need).rows), isAlike: (row, need) => table.get(need).rows[row] === 'alike', isFirst: (need) => table.get(need).first })); };
  assert.deepEqual(loose(['A', { x: 'near' }], ['B', { x: 'alike' }]), { B: 'x' }, '同一批里 isAlike 的先拿');
  assert.deepEqual(loose(['A', { x: 'near' }, true], ['B', { x: 'alike' }]), { A: 'x' }, 'isFirst 的在先，哪怕不是 isAlike');
  assert.deepEqual(loose(['A', { x: 'near' }], ['B', { x: 'near' }]), { A: 'x' }, '其余按先后');
  // B 先拿走 x；A 只能用 x，B 换到自己的 y，两笔都有。B 没有别的行的，不让。
  assert.deepEqual(loose(['A', { x: 'near' }], ['B', { x: 'alike', y: 'near' }]), { A: 'x', B: 'y' });
  assert.deepEqual(loose(['A', { x: 'near' }], ['B', { x: 'alike', y: 'near' }, true], ['C', { y: 'near' }, true]), { B: 'x', C: 'y' }, 'isFirst 的都拿到了，不为别的腾出来');
  assert.deepEqual(loose(['A', { x: 'alike' }], ['B', { x: 'alike', y: 'alike' }], ['C', { y: 'near', z: 'near' }], ['D', { y: 'alike' }]), { A: 'x', B: 'y', C: 'z' }, '占满了的不再给');
});

test('说不准是谁的几行：换行腾出来的那一行，给原来离它最近的一笔，不因为这一行已经给了别人就忘了差多少', () => {
  // C 先拿走 x；x 只有 A、B 用得上，C 换到 y 就腾出来。A 与 x 比不了（币种不同），B 差 2。
  const gaps = { A: { x: null }, B: { x: 2 }, C: { x: 1, y: 2 } };
  const rows = { A: ['x'], B: ['x'], C: ['x', 'y'] };
  for (const needs of [['A', 'B', 'C'], ['B', 'A', 'C'], ['C', 'A', 'B']]) {
    const found = allotLoose(needs, { rowsOf: (need) => rows[need], isFirst: () => false, isAlike: (row, need) => row === 'x' && need !== 'A', gapsOf: () => (row, need) => gaps[need][row] });
    assert.deepEqual(Object.fromEntries([...found].sort()), { B: 'x', C: 'y' }, needs.join());
  }
});

test('再加进来一组会不会不够分：一组的几笔一起加，各组各看各的；占着的几笔换一换能腾出来的，不算不够', () => {
  // 名字的第一个字母以后相同的是一组：B、B' 一组。
  const groupsOf = (extras) => [...Map.groupBy(extras.map(([name]) => name), (name) => name.replaceAll("'", '')).values()];
  const short = (base, extras, bundlesOf) => { const table = new Map([...base, ...extras]); return shortIfAdded(base.map(([name]) => name), groupsOf(extras), { rowsOf: (need) => table.get(need), isExact: () => true, bundlesOf }).map(([name]) => name).sort(); };
  assert.deepEqual(short([['A', ['x']]], [['B', ['x']], ['C', ['y']], ['D', []]]), ['B', 'D'], '一行已经是 A 的；另有自己一行的够；一行都没有的不够');
  assert.deepEqual(short([], [['B', ['x']], ['C', ['x']]]), [], '各看各的，不是一起加进来');
  assert.deepEqual(short([['A', ['x', 'y']]], [['B', ['x']]]), [], 'A 换到 y');
  assert.deepEqual(short([['A', ['x', 'y']], ['C', ['y', 'z']]], [['B', ['x']]]), [], 'A 换到 y、C 换到 z');
  assert.deepEqual(short([['A', ['x', 'y']], ['C', ['y']]], [['B', ['x']]]), ['B'], 'A、C 占着两行，换不出来');
  // 1对多 的两笔金额相同、只来了一行：各自都有得配，合起来缺一笔。来了两行、或另一行换得出来的不缺。
  assert.deepEqual(short([], [['B', ['x']], ["B'", ['x']], ['C', ['x']]]), ['B']);
  assert.deepEqual(short([['A', ['y', 'z']]], [['B', ['x', 'y']], ["B'", ['x', 'y']], ['C', ['y']], ["C'", ['z']]]), ['C'], 'A 换到 z，B 的两笔就够；C 的两笔要 y、z 都空出来');
  // 与逐组加进来重新配一遍的结果相同：几笔都配上了、原来配上的也没有少，就是够。
  const seen = { 够: 0, 不够: 0, 换出来的: 0, 合起来才不够: 0 };
  for (let seed = 1; seed <= 2000; seed += 1) {
    const { chance, int } = randomizer(seed);
    const rows = Array.from({ length: 1 + int(6) }, (_value, index) => `r${index}`);
    const make = (name, count) => Array.from({ length: count }, (_value, index) => [`${name}${index}`, rows.filter(() => chance(0.4))]);
    const [base, extras] = [make('b', int(6)), make('e', 1 + int(3)).flatMap(([name, own]) => [[name, own], ...["'", "''"].slice(0, int(3)).map((mark) => [`${name}${mark}`, chance(0.5) ? own : rows.filter(() => chance(0.4))])])];
    const table = new Map([...base, ...extras]);
    const relation = { rowsOf: (need) => table.get(need), isExact: () => true };
    const names = base.map(([name]) => name);
    const found = allotExact(names, relation);
    const groups = groupsOf(extras);
    const expected = groups.filter((group) => allotExact([...names, ...group], relation).size < found.size + group.length);
    assert.deepEqual(short(base, extras), expected.map(([name]) => name).sort(), `种子 ${seed}`);
    const isTaken = (name) => table.get(name).every((row) => [...found.values()].includes(row));
    const isEnough = (name) => allotExact([...names, name], relation).size > found.size;
    for (const group of groups) {
      if (!expected.includes(group)) { seen.够 += 1; if (group.some(isTaken)) seen.换出来的 += 1; } else { seen.不够 += 1; if (group.every(isEnough)) seen.合起来才不够 += 1; }
    }
  }
  assert.ok(Object.values(seen).every((count) => count > 50), JSON.stringify(seen));
});

test('小规模随机数据：分法总在穷举出来的合规分法里', () => {
  const seen = { 空: 0, 不止一种: 0, 换行: 0, 正好合成一行: 0, 只有发生额合成一行: 0 };
  for (let seed = 1; seed <= 3000; seed += 1) {
    const { chance, pick, int } = randomizer(seed);
    const rows = Array.from({ length: 1 + int(5) }, (_value, index) => `r${index}`);
    const needs = Array.from({ length: 1 + int(5) }, (_value, index) => ({ id: `n${index}`, order: `o${int(4)}`, own: Object.fromEntries(rows.filter(() => chance(0.45)).map((row) => [row, pick(['exact', 'close', 'near', 'alike', 'shared'])])), gaps: Object.fromEntries(rows.map((row) => [row, chance(0.15) ? null : int(6)])) }));
    // 同一张单还没着落的哪几笔，合计正好是（或只有发生额是）哪一行：随机定下来，两边看的是同一份。
    const totals = new Map();
    const totalBy = (name) => (row, list) => { const key = [name, row, ...list.map((need) => need.id)].join(); if (!totals.has(key)) totals.set(key, chance(0.25)); return totals.get(key); };
    const [isTotal, isCloseTotal] = ['正好', '发生额'].map(totalBy);
    const bundlesBy = (fits) => (left) => [...Map.groupBy(left, (need) => need.order).values()].filter((list) => list.length > 1).map((list) => ({ needs: list, fits: (row) => fits(row, list) }));
    const { rowsOf, ...relation } = relationOf(new Map(needs.map((need) => [need, need.own])));
    const show = (map) => JSON.stringify(needs.map((need) => map.get(need) || ''));
    const ways = allotments(needs, { rowsOf, ...relation, isTotal, isCloseTotal, gapOf: (row, need) => need.gaps[row] ?? Infinity }).map(show);
    const found = allotRows(needs, { rowsOf, ...relation, bundlesOf: bundlesBy(isTotal), closeBundlesOf: bundlesBy(isCloseTotal), gapsOf: () => (row, need) => need.gaps[row] });
    const got = show(found);
    assert.ok(ways.includes(got), `种子 ${seed}：${JSON.stringify(needs)} 分成了 ${got}，合规的是 ${ways.slice(0, 5).join(' ')}`);
    if (!found.size) seen.空 += 1;
    if (new Set(ways).size > 1) seen.不止一种 += 1;
    if (needs.some((need) => found.has(need) && found.get(need) !== Object.keys(need.own)[0])) seen.换行 += 1;
    for (const [name, fits] of [['正好合成一行', isTotal], ['只有发生额合成一行', isCloseTotal]]) {
      const joined = [...Map.groupBy(needs.filter((need) => found.has(need) && need.own[found.get(need)] !== 'shared'), (need) => `${need.order} ${found.get(need)}`).values()].filter((list) => list.length > 1);
      if (joined.some((list) => fits(found.get(list[0]), list))) seen[name] += 1;
    }
  }
  assert.ok(Object.values(seen).every((count) => count > 20), JSON.stringify(seen));
});
