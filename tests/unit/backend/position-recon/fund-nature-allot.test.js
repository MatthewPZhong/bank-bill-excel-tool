'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { allotRows } = require('../../../../src/backend/position-recon/fund-nature/allot');
const { allotments } = require('../../../helpers/position-fund-reference');
const { randomizer } = require('../../../helpers/position-fund-random');

// needs：[名称, { 流水: 'exact' | 'shared' | 'alike' | 'near' }]。exact 金额正好，shared 单号就是这一笔的 Reference（几笔可以合用），alike 只差金额，near 只有单号对得上。
const relationOf = (table) => ({ rowsOf: (need) => Object.keys(table.get(need)), isExact: (row, need) => table.get(need)[row] === 'exact', isShared: (row, need) => table.get(need)[row] === 'shared',
  isAlike: (row, need) => table.get(need)[row] === 'alike' });
const allot = (...needs) => { const table = new Map(needs); return Object.fromEntries(allotRows([...table.keys()], relationOf(table))); };

test('一行只算一笔：先给金额正好的，再给单号就是自己 Reference 的、只差金额的，其余按先后', () => {
  assert.deepEqual(allot(['A', { x: 'near' }], ['B', { x: 'exact' }]), { B: 'x' });
  assert.deepEqual(allot(['A', { x: 'near' }], ['B', { x: 'near' }]), { A: 'x' });
  assert.deepEqual(allot(['A', { x: 'shared' }], ['B', { x: 'shared' }]), { A: 'x', B: 'x' }, '几张单合成一行到账');
  assert.deepEqual(allot(['A', { x: 'near' }], ['B', { x: 'shared' }]), { B: 'x' });
  assert.deepEqual(allot(['A', { x: 'near' }], ['B', { x: 'alike' }]), { B: 'x' });
  assert.deepEqual(allot(['A', { x: 'alike' }], ['B', { x: 'alike', y: 'near' }], ['C', { x: 'shared' }]), { C: 'x', B: 'y' });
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
});

test('小规模随机数据：分法总在穷举出来的合规分法里', () => {
  const seen = { 空: 0, 不止一种: 0, 换行: 0 };
  for (let seed = 1; seed <= 1500; seed += 1) {
    const { chance, pick, int } = randomizer(seed);
    const rows = Array.from({ length: 1 + int(5) }, (_value, index) => `r${index}`);
    const needs = new Map(Array.from({ length: 1 + int(5) }, (_value, index) => [`n${index}`, Object.fromEntries(rows.filter(() => chance(0.45)).map((row) => [row, pick(['exact', 'near', 'alike', 'shared'])]))]));
    const show = (map) => JSON.stringify([...needs.keys()].map((need) => map.get(need) || ''));
    const ways = allotments([...needs.keys()], relationOf(needs)).map(show);
    const got = show(allotRows([...needs.keys()], relationOf(needs)));
    assert.ok(ways.includes(got), `种子 ${seed}：${JSON.stringify([...needs])} 分成了 ${got}，合规的是 ${ways.slice(0, 5).join(' ')}`);
    if (got === show(new Map())) seen.空 += 1;
    if (new Set(ways).size > 1) seen.不止一种 += 1;
    if ([...needs].some(([need, own]) => JSON.parse(got)[Number(need.slice(1))] && JSON.parse(got)[Number(need.slice(1))] !== Object.keys(own)[0])) seen.换行 += 1;
  }
  assert.ok(Object.values(seen).every((count) => count > 20), JSON.stringify(seen));
});
