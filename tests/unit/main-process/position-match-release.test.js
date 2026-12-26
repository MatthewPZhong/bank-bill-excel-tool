'use strict';

// 平盘对账数据匹配·因原主对账ID 放开以前的配对、网关单更正以后以前配过的怎么算（🔴 资金口径，spec §4.7、techdoc §5.6）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { P, F, BOTH, order, gateway, flow, writeoff, runMatching, adjustMatching, confirmMatching, matchedRows, orderGaps, flowGaps, gapsOf } = require('../../helpers/position-match-files');
const { createChain, chainInput, expectedNext, compareNext } = require('../../helpers/position-match-chains');
const { randomAdjustments } = require('../../helpers/position-match-runs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-match-release-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const run = (input) => runMatching(dir, input);
const SELL_ONLY = [{ channel: 'FX-A', method: '换汇下发类-逐笔核对' }];
const [SELL, BUY, main] = [['USD', 100], ['HKD', 780], 'M'];
const FAR = { settle: '12-02' }; // 离 12-10 的流水 8 天
const gate = (no, sell = SELL, buy = BUY, kind) => gateway(no, sell, buy, kind);
const O = (biz, more = {}) => order({ biz, no: biz.replace('P', 'N'), ...more });
const pay = (biz, more = {}) => flow({ biz, sell: SELL, ...more });
const get = (biz, more = {}) => flow({ biz, buy: BUY, ...more });
let made = 0;
const confirm = (result) => { made += 1; return confirmMatching(result, `2026-12v${made}`); };
const sourcesOf = (result) => matchedRows(result).map((row) => `${row.order} ${row.side} ${row.flow} ${row.source}`);
const flowsOf = (result) => gapsOf(result).filter((text) => /^[FG]/.test(text));
const noteOf = (list, key, side) => list.find((item) => (item.order || item.flow) === key && (!side || item.side === side)).note;
// 先跑一次、确认，再带着它跑：before、after 都是 [平盘单, 流水]。
const twice = (before, after, more = {}) => run({ ...more, orders: after[0], flows: after[1], batches: [confirm(run({ ...more, orders: before[0], flows: before[1] }))] });

test('原主对账ID 指到组外的，真的配得成才放开：配不成的整组都照旧，不会白白让给别的单', () => {
  const T1 = gate('T1');
  const nearer = O('P0'); // 与流水同一天，又没有写原主对账ID：白白放开的话，会被它抢走
  const f2 = get('F2', { bill: '12-02' });
  const cases = {
    '渠道里另有一张单与两边流水都相同，照四个值找就轮不到写着它的那张': () => {
      const deal = (more) => [pay('F1', { link: T1, ...more }), get('F2', { fee: 1, link: T1 })];
      const P1 = O('P1', { buy: ['HKD', 781] });
      return [twice([[P1], deal()], [[O('P0', { buy: ['HKD', 781] }), P1, O('P2', { main })], deal({ main })]), ['P1 sell F1 prior', 'P1 buy F2 prior'], []];
    },
    '那张调拨单的付款以前配给了别的单，那张单这次不在': () => [twice([[O('P1'), O('P2', FAR)], [pay('F1', { link: T1 }), f2]], [[O('P0', FAR), O('P2', { ...FAR, main })], [f2, get('G1', { link: T1, main })]]),
      ['P2 buy F2 prior'], ['G1 prior-batch']],
    '那张调拨单的付款按几张单的合计配给了别的单': () => {
      const [whole, P1] = [flow({ biz: 'F1', sell: ['USD', 150], link: [T1, gate('T2', ['USD', 50], ['HKD', 390])] }), O('P1', { sell: ['USD', 150], buy: ['HKD', 1170] })];
      return [twice([[P1, O('P2', FAR)], [whole, f2]], [[O('P0', FAR), P1, O('P2', { ...FAR, main })], [whole, f2, get('G1', { link: T1, main })]]), ['P1 sell F1 prior', 'P2 buy F2 prior'], ['G1 amount']]; // 只能跟着配给 P1，P1 的买入是 1170
    },
    '同一笔合并账单里多了一行第①步处理过的': () => {
      const sub = (biz, amount, more) => flow({ biz, sell: ['USD', amount], recon: 'R', merged: true, ...more });
      return [twice([[O('P1')], [sub('F1', 40), sub('F2', 60)]], [[O('P1'), O('P2', { main })], [sub('F1', 40, { main }), sub('F2', 60, { main }), sub('F3', 5)]],
        { channels: SELL_ONLY, writeoffs: [writeoff({ no: 'B1', key: 'F3', done: true, 订单类型: '渠道账单' })] }), ['P1 sell F1 prior', 'P1 sell F2 prior'], []];
    },
    '指着它的那一行是以前配过的又来一行': () => {
      const olds = [pay('F1', { link: T1 }), pay('F2', { bill: '12-02' })];
      return [twice([[O('P1'), O('P2', FAR)], olds], [[O('P0', FAR), O('P1'), O('P2', { ...FAR, main })], [...olds, pay('F7', { link: T1, main })]], { channels: SELL_ONLY }), ['P1 sell F1 prior', 'P2 sell F2 prior'], ['F7 repeat']];
    },
    '又来一行重复的付款，顶不掉以前一行付两张的那一笔': () => {
      const [small, T2] = [{ sell: ['USD', 50], buy: ['HKD', 390] }, gate('T2', ['USD', 50], ['HKD', 390])];
      const rows = (id) => [flow({ biz: 'F0', sell: ['USD', 150], link: [T1, T2] }), flow({ biz: 'G2', buy: small.buy, link: T2, main: id })];
      const orders = (id) => [O('P1'), O('P2', small), O('P3', { ...small, ...FAR, main: id })];
      return [twice([orders(null), rows(null)], [orders(main), [...rows(main), pay('F9', { link: T1 })]]), ['P1 sell F0 prior', 'P2 sell F0 prior', 'P2 buy G2 prior'], ['F9 repeat']];
    }
  };
  for (const [name, make] of Object.entries(cases)) {
    const [result, pairs, gaps] = make();
    assert.deepEqual([sourcesOf(result), flowsOf(result)], [pairs, gaps], name);
  }
  // 出账单占着卖出那一边，调拨单不能来同占一张：整张都换才行，换不成就都照旧。
  const olds = [pay('F3', { link: gate('O8', SELL, BUY, 'outbound'), type: 'Outbound&FX' }), get('F4')];
  const late = [flow({ biz: 'G1', sell: ['USD', 99], link: gate('T9'), main }), get('G2', { link: gate('T9'), main })];
  const mixed = twice([[O('P2')], olds], [[nearer, O('P2', { main })], [...olds, ...late]]);
  assert.deepEqual(sourcesOf(mixed), ['P0 sell F3 date', 'P0 buy F4 date', 'P2 buy G2 origin'], 'T9 的收款换进来，卖出那边的出账单也得让出来');
});

test('放开的不只是写着原主对账ID 的那一组：平盘单另一边、调拨单另一边以前配着的，用得着的都一起让出来', () => {
  const T1 = gate('T1');
  // 付款更正成 M，收款本来就是 M：P2 买入那边以前配着的 F9 也要让出来。
  const deal = (id) => [pay('F1', { link: T1, main: id }), get('F2', { link: T1, main }), get('F9', { bill: '12-02' })];
  const orders = [O('P1'), O('P2', { ...FAR, main })];
  const first = run({ orders, flows: deal('K') });
  assert.deepEqual(sourcesOf(first), ['P1 sell F1 date', 'P1 buy F2 date', 'P2 buy F9 date']);
  const moved = run({ orders: [O('P0'), ...orders], flows: deal(main), batches: [confirm(first)] });
  assert.deepEqual([sourcesOf(moved), flowsOf(moved)], [['P0 buy F9 date', 'P2 sell F1 origin', 'P2 buy F2 origin'], []]);

  // 只有收款写着 M、付款空着：P2 两边以前配着的都换掉；以前只配了卖出的也一样。
  const olds = [pay('F3'), get('F4')];
  const only = [pay('F1', { link: T1 }), get('F2', { link: T1, main })];
  for (const before of [olds, olds.slice(0, 1)]) {
    const result = twice([[O('P2')], before], [[O('P2', { main })], [...before, ...only]]);
    assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P2 sell F1 origin', 'P2 buy F2 origin'], before.map(({ biz }) => `${biz} taken`)]);
    assert.match(noteOf(flowGaps(result), 'F3'), /批次 \S+ 里配过（主对账ID N2），这次那一组里有按原主对账ID 配给别的，整组按新的处理/);
  }
});

test('平盘单另一边以前配着没有网关单的流水：这一边按原主对账ID 换过来，那一边照旧沿用，不跟着重配', () => {
  const small = { sell: ['USD', 50], buy: ['HKD', 390] }; // 不相干的一对，占着它的是 T0
  const orders = (id) => [O('P0', small), O('P1'), O('P2', { ...FAR, main: id })];
  const flows = (id) => [flow({ biz: 'F0', sell: small.sell, link: gate('T0', small.sell, small.buy) }), pay('F1', { link: gate('T1'), main: id }), get('F4', { bill: '12-02' })];
  const result = twice([orders(null), flows(null)], [orders(main), flows(main)]);
  assert.deepEqual(sourcesOf(result), ['P0 sell F0 prior', 'P2 sell F1 origin', 'P2 buy F4 prior']);
});

test('付款放开以后改走另一张调拨单：原来那张的收款不再跟着以前那张平盘单', () => {
  const [T0, T1] = ['T0', 'T1'].map((no) => gate(no));
  const far = O('P1', FAR);
  // F1 原来只对着 T1；第②步后来又认出 T0，两张的金额都相同，归笔时取单号小的。
  const result = twice([[far], [pay('F1', { link: T1 })]], [[O('P0'), far, O('P2', { main })], [pay('F1', { link: [T0, T1], main }), get('G1', { link: T1 })]]);
  assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P0 buy G1 date', 'P2 sell F1 origin'], []]);
});

test('写着原主对账ID 的那一行、那张单都没有变过，另一边的流水这次才到：四个值对上了，也放开', () => {
  // 网关单上的收款是 781，付款自己对不上 P1；收款实际到账 780，两边流水才正好是 P1 的四个值。
  const T1 = gate('T1', SELL, ['HKD', 781]);
  const before = [[O('P1', { main })], [pay('F1', { link: T1, main }), pay('F2')]];
  const first = run({ orders: before[0], flows: before[1] });
  assert.deepEqual([sourcesOf(first), flowsOf(first)], [['P1 sell F2 date'], ['F1 amount']]);
  const batch = confirm(first);
  assert.deepEqual(sourcesOf(run({ orders: before[0], flows: before[1], batches: [batch] })), ['P1 sell F2 prior'], '同样的数据再跑一遍不变');
  const result = run({ orders: before[0], flows: [...before[1], get('G1', { link: T1 })], batches: [batch] });
  assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P1 sell F1 origin', 'P1 buy G1 origin'], ['F2 taken']]);
});

test('合并账单里一行没有变过、另一行原来写着别的，这次才改成同一个原主对账ID：也放开', () => {
  const subs = (id) => [flow({ biz: 'F1', sell: ['USD', 40], recon: 'R', merged: true, main }), flow({ biz: 'F2', sell: ['USD', 60], recon: 'R', merged: true, main: id })];
  const orders = [O('P1'), O('P2', { ...FAR, main })];
  const first = run({ orders, flows: subs('X') });
  assert.deepEqual(sourcesOf(first), ['P1 sell F1 date', 'P1 sell F2 date'], '两行写着不同的，说不清是哪张');
  assert.deepEqual(sourcesOf(run({ orders, flows: subs(main), batches: [confirm(first)] })), ['P2 sell F1 origin', 'P2 sell F2 origin']);
});

test('试配时也知道哪张网关单已经用掉、哪一行是重复的：该放开的照样放开', () => {
  const T1 = gate('T1');
  const channels = SELL_ONLY;
  // 又来一行 T1 的付款 F9，也写着 M、日期还更近：它算重复，换过去的是原来的 F1。
  const f1 = (more) => pay('F1', { link: T1, bill: '12-09', ...more });
  const again = twice([[O('P1')], [f1()]], [[O('P1'), O('P2', { main })], [f1({ main }), pay('F9', { link: T1, main })]], { channels });
  assert.deepEqual([sourcesOf(again), flowsOf(again)], [['P2 sell F1 origin'], ['F9 repeat']]);
  // F7 对着两张付款相同的调拨单，T1 已经由 F1 用掉，只剩 T2：按原主对账ID 配给 P2，P2 以前配着的 F2 让出来。
  const later = { buy: ['HKD', 790], settle: '12-12' };
  const olds = [pay('F1', { link: T1 }), pay('F2', { bill: '12-12' })];
  const second = twice([[O('P1'), O('P2', later)], olds], [[O('P1'), O('P2', { ...later, main })], [...olds, pay('F7', { link: [T1, gate('T2', SELL, later.buy)], main })]], { channels });
  assert.deepEqual([sourcesOf(second), flowsOf(second)], [['P1 sell F1 prior', 'P2 sell F7 origin'], ['F2 taken']]);
});

test('一张网关单要等以前用掉它的那一组也放开，才轮到别的流水用：两组一起试，一起放开', () => {
  const [A, B, T8] = [gate('O1', SELL, BUY, 'outbound'), gate('O1', SELL, ['HKD', 790], 'outbound'), gate('T8', ['USD', 8], ['HKD', 62])];
  const out = (biz, more) => pay(biz, { type: 'Outbound&FX', ...more });
  const [f2, f8] = [out('F2', { bill: '12-12' }), flow({ biz: 'F8', sell: ['USD', 8], link: T8 })];
  const [p2, P8] = [(more) => O('P2', { settle: '12-12', ...more }), O('P8', { sell: ['USD', 8], buy: ['HKD', 62] })];
  // F1 以前经 A 配给 P1；这次认出它也对着 B，写着 P3 的 M3。F7 写着 P2 的 M，要用 A。P8 那一组不相干，照旧。
  const result = twice([[O('P1'), p2(), P8], [out('F1', { link: A }), f2, f8]],
    [[O('P1'), p2({ main }), O('P3', { buy: ['HKD', 790], main: 'M3' }), P8], [out('F1', { link: [A, B], main: 'M3' }), f2, out('F7', { link: [A, B], main }), f8, flow({ biz: 'G8', buy: ['HKD', 62], link: T8 })]]);
  assert.deepEqual(sourcesOf(result), ['P1 sell F2 date', 'P2 sell F7 origin', 'P3 sell F1 origin', 'P8 sell F8 prior', 'P8 buy G8 date']);
});

test('试配时不看不参加配对的平盘单：同金额的已经销账、另有金额认不出的，该放开的照样放开', () => {
  const olds = [O('P1'), O('P0'), O('P7', { sell: ['USD', 'N/A'] })];
  const result = run({ channels: SELL_ONLY, orders: [...olds, O('P2', { main })], flows: [pay('F1', { link: gate('T1'), main })], writeoffs: [writeoff({ no: 'N0', key: 'K0', hit: true })],
    batches: [confirm(run({ channels: SELL_ONLY, orders: [olds[0]], flows: [pay('F1', { link: gate('T1') })] }))] });
  assert.deepEqual(sourcesOf(result), ['P2 sell F1 origin']);
});

test('没有网关单、单号等都相同的两行只认一行，各写着一张单的原主对账ID：只为认了的那一行放开，另一张单照旧', () => {
  const twin = (biz, id) => pay(biz, { recon: 'R', main: id });
  const later = { settle: '12-12' };
  const olds = [pay('F5'), pay('F6', { bill: '12-12' })];
  const result = twice([[O('P2'), O('P3', later)], olds], [[O('P2', { main }), O('P3', { ...later, main: 'M3' })], [...olds, twin('F1', main), twin('F1b', 'M3')]], { channels: SELL_ONLY });
  assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P2 sell F1 origin', 'P3 sell F6 prior'], ['F1b repeat', 'F5 taken']]);
});

test('调拨单的付款按原主对账ID 改配，收款金额不同、以前配给别的单：两边只能配同一张，那一组也让出来', () => {
  // G1 那次没有网关单，只比收款一边配给了 P1；这次认出是 T1 的。
  const T1 = gate('T1');
  const [odd, g1] = [O('P1', { sell: ['USD', 101], buy: ['HKD', 779] }), (link) => flow({ biz: 'G1', buy: ['HKD', 779], link })];
  const result = twice([[odd], [g1([])]], [[odd, O('P2', { main })], [g1(T1), pay('F1', { link: T1, main })]]);
  assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P2 sell F1 origin'], ['G1 amount']]);
  assert.match(noteOf(flowGaps(result), 'G1'), /^另一边配给了平盘单 N2。/);
});

test('放出来的、更正以后按新的处理的，不会被当成那次另一行的重复', () => {
  const channels = SELL_ONLY;
  const [T1, T9] = [gate('T1'), gate('T9')];
  // 那次各配各的两行，ReconciliationId、金额都相同，网关单不同。
  const [f1, f9] = [(more) => pay('F1', { link: T1, recon: 'R', ...more }), pay('F9', { link: T9, recon: 'R' })];
  assert.deepEqual(sourcesOf(twice([[O('P1'), O('P9')], [f1(), f9]], [[O('P1'), O('P2', { main }), O('P9')], [f1({ main }), f9]], { channels })), ['P2 sell F1 origin', 'P9 sell F9 prior']);
  assert.deepEqual(sourcesOf(twice([[O('P1', { sell: ['USD', 90] }), O('P9')], [f1({ sell: ['USD', 90] }), f9]], [[O('P1'), O('P9')], [f1(), f9]], { channels })), ['P1 sell F1 date', 'P9 sell F9 prior'], '两头都从 90 更正成 100');
  // 合并账单与金额等于它合计的一行，那次也是各配各的：改写哪一笔都一样。
  const subs = (id) => [flow({ biz: 'F1', sell: ['USD', 40], recon: 'R', merged: true, main: id }), flow({ biz: 'F2', sell: ['USD', 60], recon: 'R', merged: true, main: id })];
  const one = (id) => pay('F3', { recon: 'R', link: T9, main: id });
  const [olds, news] = [[O('P1'), O('P9')], [O('P1'), O('P9'), O('P2', { main })]];
  assert.deepEqual(sourcesOf(twice([olds, [...subs(null), one(null)]], [news, [...subs(null), one(main)]], { channels })), ['P2 sell F3 origin', 'P9 sell F1 prior', 'P9 sell F2 prior']);
  assert.deepEqual(sourcesOf(twice([olds, [...subs(null), one(null)]], [news, [...subs(main), one(null)]], { channels })), ['P1 sell F3 prior', 'P2 sell F1 origin', 'P2 sell F2 origin']);

  // 一组里有行变了、同时有行不在：按新的处理，在场的那行不算不在的那行的重复。
  const half = (biz, amount, more) => flow({ biz, sell: ['USD', amount], ...more });
  for (const [name, more] of [['同一张调拨单的两行付款', { link: T1 }], ['合并账单', { recon: 'R', merged: true }]]) {
    assert.deepEqual(sourcesOf(twice([[O('P1')], [half('F1', 40, more), half('F2', 60, more)]], [[O('P1')], [half('F1', 100, more)]], { channels })), ['P1 sell F1 date'], name);
  }
  // 同一出账单号有两张内容不同的单：以前经其中一张配上的，是一行还是合并账单都一样，另一张的那一笔照常配。
  const link = [gate('O1', SELL, BUY, 'outbound'), gate('O1', SELL, ['HKD', 790], 'outbound')];
  const out = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], recon: 'R', type: 'Outbound&FX', link, ...more });
  const [Q1, Q2] = [O('P1', { main }), O('P2', { buy: ['HKD', 790] })];
  for (const before of [[out('F1', 100, { main })], [out('F1', 40, { merged: true, main }), out('F2', 60, { merged: true, main })]]) {
    assert.deepEqual(sourcesOf(twice([[Q1], before], [[Q1, Q2], [...before, out('G1', 100)]], { channels })), [...before.map(({ biz }) => `P1 sell ${biz} origin`), 'P2 sell G1 date']);
  }
});

test('判重复时只看那一行最近一次：更早批次里的旧金额、旧 ReconciliationId 不算', () => {
  const channels = SELL_ONLY;
  const make = (orders, flows, batches) => confirm(run({ channels, orders, flows, batches }));
  const row = (biz, amount, recon, more) => flow({ biz, sell: ['USD', amount], recon, ...more });
  {
    const orders = [O('P1'), O('P9', { sell: ['USD', 90] })];
    const first = make([O('P1')], [row('F0', 100, 'R')]);
    const second = make(orders, [row('F0', 90, 'R')], [first]);
    assert.deepEqual(sourcesOf(run({ channels, orders, flows: [row('F0', 90, 'R'), row('F7', 100, 'R')], batches: [second, first] })), ['P1 sell F7 date', 'P9 sell F0 prior'], '金额更正过');
  }
  const subs = (recon) => [row('F1', 40, recon, { merged: true }), row('F2', 60, recon, { merged: true })];
  const first = make([O('P1')], subs('R'));
  const second = make([O('P1')], subs('R2'), [first]);
  assert.deepEqual(sourcesOf(run({ channels, orders: [O('P1'), O('P2')], flows: [...subs('R2'), row('F3', 100, 'R')], batches: [second, first] })), ['P1 sell F1 prior', 'P1 sell F2 prior', 'P2 sell F3 date'], 'ReconciliationId 更正过');
});

test('第②步后来才认出、或更正了网关单：以前配好的照旧，它算哪张调拨单的照这次的', () => {
  const [T1, T2] = [gate('T1'), gate('T2')];
  const [P0, P1, P2] = ['P0', 'P1', 'P2'].map((biz) => O(biz));
  const f1 = (link) => pay('F1', { link });
  // 收款后到：跟着付款配给 P1，不给单号更小的 P0。
  assert.deepEqual(sourcesOf(twice([[P1], [f1([])]], [[P0, P1], [f1(T1), get('G1', { link: T1 })]])), ['P1 sell F1 prior', 'P1 buy G1 date'], '那次没找到网关单');
  assert.deepEqual(sourcesOf(twice([[P1], [f1(T1)]], [[P0, P1], [f1(T2), get('G1', { link: T2 })]])), ['P1 sell F1 prior', 'P1 buy G1 date'], '那次算在 T1 上');
  // 又来一行同一张单的付款：重复。
  const again = twice([[P1], [f1([])]], [[P1, P2], [f1(T1), pay('F2', { link: T1 })]], { channels: SELL_ONLY });
  assert.deepEqual([sourcesOf(again), flowsOf(again)], [['P1 sell F1 prior'], ['F2 repeat']]);
  // F1 由 T1 更正成 T2：T1 真正的付款、收款都是 P2 的。
  const four = [f1(T2), pay('F3', { link: T1 }), get('G1', { link: T1 }), get('G2', { link: T2 })];
  assert.deepEqual(sourcesOf(twice([[P1], [f1(T1)]], [[P1, P2], four])), ['P1 sell F1 prior', 'P1 buy G2 date', 'P2 sell F3 date', 'P2 buy G1 date']);
  // 中间隔着一个批次，或那次两行都算在 T1 上、只认了一行：T1 真正的付款照常配。
  const channels = SELL_ONLY;
  const pairs = ['P1 sell F1 prior', 'P2 sell F3 date'];
  const input = { channels, orders: [P1, P2], flows: [f1(T2), pay('F3', { link: T1 })] };
  const first = confirm(run({ channels, orders: [P1], flows: [f1(T1)] }));
  const second = confirm(run({ channels, orders: [P1], flows: [f1(T2)], batches: [first] }));
  for (const batches of [[second, first], [second]]) assert.deepEqual(sourcesOf(run({ ...input, batches })), pairs, batches.length > 1 ? '两个批次都在' : '更早的那个批次已经删掉');
  assert.deepEqual(sourcesOf(twice([[P1, P2], [f1(T1), pay('F3', { link: T1 })]], [input.orders, input.flows], { channels })), pairs);
});

test('以前配好的付款更正成对着两张调拨单、说不准是哪张，之后又不在了：那两张的收款仍只配给它那张平盘单', () => {
  const [T1, T2, T3] = ['T1', 'T2', 'T3'].map((no) => gate(no));
  const [orders, other] = [[O('P1', FAR), O('P9', { sell: ['USD', 9], buy: ['HKD', 70] })], flow({ biz: 'F9', sell: ['USD', 9], link: gate('T9', ['USD', 9], ['HKD', 70]) })];
  const first = confirm(run({ orders, flows: [pay('F1', { link: T1 }), other] }));
  const second = confirm(run({ orders, flows: [pay('F1', { link: [T2, T3] }), other], batches: [first] }));
  assert.deepEqual(sourcesOf(run({ orders: [...orders, O('P2')], flows: [get('G2', { link: T2 })], batches: [second, first] })), ['P1 buy G2 date']);
});

test('更正以后两组都算到同一张调拨单上：没有改过的为准，都是改的听最近的批次，同一批次的分不出', () => {
  const [T1, T2] = [gate('T1'), gate('T2')];
  const orders = [O('P1'), O('P2')];
  const [now, late] = [[pay('F1', { link: T2 }), pay('F2', { link: T2 })], get('G2', { link: T2 })];
  const kept = ['P1 sell F1 prior', 'P2 sell F2 prior'];
  const identitiesOf = (result) => matchedRows(result).filter(({ side }) => side === 'sell').map(({ order: biz, identity }) => `${biz} ${identity}`);
  const buyOf = (result) => sourcesOf(result).filter((text) => / buy /.test(text));
  // F2 本来就是 T2 的，F1 由 T1 更正过来。
  const sure = twice([orders, [pay('F1', { link: T1 }), pay('F2', { link: T2 })]], [orders, [...now, late]]);
  assert.deepEqual([sourcesOf(sure).filter((text) => / sell /.test(text)), identitiesOf(sure), buyOf(sure)], [kept, ['P1 ', 'P2 transfer:T2'], ['P2 buy G2 date']]);
  // 两行都是后来才认出的：F2 在后一个批次里才配上。
  const first = confirm(run({ orders: orders.slice(0, 1), flows: [pay('F1')] }));
  const second = confirm(run({ orders: orders.slice(1), flows: [pay('F2')], batches: [first] }));
  const recent = run({ orders, flows: [...now, late], batches: [second, first] });
  assert.deepEqual([identitiesOf(recent), buyOf(recent)], [['P1 ', 'P2 transfer:T2'], ['P2 buy G2 date']]);
  // 没有改过的那一组在更早的批次里，也听它的。
  const older = confirm(run({ orders: orders.slice(0, 1), flows: [pay('F1', { link: T2 })] }));
  const newer = confirm(run({ orders: orders.slice(1), flows: [pay('F2', { link: T1 })], batches: [older] }));
  const earlier = run({ orders, flows: [...now, late], batches: [newer, older] });
  assert.deepEqual([identitiesOf(earlier), buyOf(earlier)], [['P1 transfer:T2', 'P2 '], ['P1 buy G2 date']]);
  // 同一个批次里配上的：说不准是哪张的，收款不配。
  const same = twice([orders, [pay('F1'), pay('F2')]], [orders, [...now, late]]);
  assert.deepEqual([identitiesOf(same), buyOf(same), flowsOf(same)], [['P1 ', 'P2 '], [], ['G2 prior-batch']]);
  assert.match(noteOf(flowGaps(same), 'G2'), /调拨单 T2 的卖出在批次 \S+ 里已经配给平盘单 N1、N2，不止一张，分不出该配给哪张/);
});

test('按合计配的一组更正了网关单：各行还都对着里面的、每张都有流水对着的不变；否则改成共同对着的那张，没有共同的写空', () => {
  const [A, B, C] = [gate('A', ['USD', 60], ['HKD', 468]), gate('B', ['USD', 40], ['HKD', 312]), gate('C', ['USD', 7], ['HKD', 8])];
  const two = (left, right) => [flow({ biz: 'F1', sell: ['USD', 50], link: left }), flow({ biz: 'F2', sell: ['USD', 50], link: right })];
  const identities = (flows) => matchedRows(twice([[O('P1')], two([A, B], [A, B])], [[O('P1')], flows])).map(({ flow: biz, source, identity }) => `${biz} ${source} ${identity}`);
  const cases = [[[A, B], [A, B], 'transfer:A+B'], [[A, B], [A, B, C], 'transfer:A+B'], [[A], [B], 'transfer:A+B'], [[A], [A], 'transfer:A'], [[A, C], [A], 'transfer:A'], [[A, B], [C], ''], [[A, C], [B, C], 'transfer:A+B'], [[A, C], [A, C], '']];
  for (const [left, right, wanted] of cases) assert.deepEqual(identities(two(left, right)), [`F1 prior ${wanted}`, `F2 prior ${wanted}`], JSON.stringify([left, right].map((list) => list.map(({ no }) => no))));
});

test('同一单号有内容不同的几张单，其中一张以前用掉了：又来的是哪一张的，已合并的按整笔的合计认，用掉那张的也看网关单上的金额', () => {
  const [big, small] = [gate('O1', SELL, BUY, 'outbound'), gate('O1', ['USD', 45], ['HKD', 390], 'outbound')];
  const out = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], type: 'Outbound&FX', link: [big, small], ...more });
  const sub = (biz, amount, recon = 'R1', more = {}) => out(biz, amount, { recon, merged: true, ...more });
  const orders = [O('P1'), O('P2'), O('P4', { sell: ['USD', 40], buy: ['HKD', 390] })];
  const next = (before, flows) => { const result = twice([[orders[0]], before], [orders, [...before, ...flows]], { channels: SELL_ONLY }); return [sourcesOf(result), flowsOf(result)]; };
  // 40 + 60 是 100 那张的；另有一笔不相干的合并账单。
  const apart = [sub('F8', 10, 'R2', { link: [] }), sub('F9', 20, 'R2', { link: [] })];
  assert.deepEqual(next([out('F0', 100)], [sub('F1', 40), sub('F2', 60), ...apart]), [['P1 sell F0 prior'], ['F1 repeat', 'F2 repeat', 'F8 none', 'F9 none']]);
  // 带手续费才等于 100 的、写着 ReconciliationId 的，也是那张的；40 的一行哪张都不等，算没用掉的那张。
  for (const more of [out('F1', 99, { fee: 1 }), out('F1', 100, { recon: 'R5' })]) assert.deepEqual(next([out('F0', 100)], [more]), [['P1 sell F0 prior'], ['F1 repeat']]);
  assert.deepEqual(next([out('F0', 100)], [out('F3', 40)]), [['P1 sell F0 prior', 'P4 sell F3 date'], []]);
  // 100 那张由 40 + 60 的合并账单用掉的：单独来的一行 40 不是它的重复，是 45 那张的。
  assert.deepEqual(next([sub('F1', 40), sub('F2', 60)], [out('F3', 40)]), [['P1 sell F1 prior', 'P1 sell F2 prior', 'P4 sell F3 date'], []]);
  // 100 那张以前由 101 的一行用掉（一张单对一行流水，不要求相等）：来的一行 100 与单上的金额相同，还是它的。
  const odd = O('P5', { sell: ['USD', 101] });
  const again = twice([[odd], [out('F0', 101, { link: big })]], [[odd, ...orders], [out('F0', 101, { link: big }), out('F1', 100)]], { channels: SELL_ONLY });
  assert.deepEqual([sourcesOf(again), flowsOf(again)], [['P5 sell F0 prior'], ['F1 repeat']]);
});

test('人工归组里只有一行更正了网关单：另一行的标识不变', async () => {
  const [T1, T2, T3] = ['T1', 'T2', 'T3'].map((no) => gate(no, ['USD', 50], ['HKD', 390]));
  const half = (biz, link) => flow({ biz, sell: ['USD', 50], link });
  const batch = confirm(await adjustMatching(run({ orders: [O('P1')], flows: [half('F1', T1), half('F2', T2)] }), [P('P1', 'X'), F('F1', 'X'), F('F2', 'X')]));
  const identities = matchedRows(run({ orders: [O('P1')], flows: [half('F1', T3), half('F2', T2)], batches: [batch] })).map(({ flow: biz, identity }) => `${biz} ${identity}`);
  assert.deepEqual(identities, ['F1 transfer:T3', 'F2 transfer:T2']);
});

test('两个批次里人工归组填了同一个值：各算各的，收款只配给自己那一组的平盘单', async () => {
  const [T1, T5] = [gate('T1'), gate('T5')];
  const [one, two] = [[[O('P1')], [pay('F1', { link: T1 })]], [[O('P5')], [pay('F5', { link: T5 })]]];
  const grouped = async ([orders, flows], batches, names) => confirm(await adjustMatching(run({ orders, flows, batches }), [P(names[0], 'X'), F(names[1], 'X')]));
  const first = await grouped(one, [], ['P1', 'F1']);
  const second = await grouped(two, [first], ['P5', 'F5']);
  const late = [get('G1', { link: T1 }), get('G5', { link: T5 })];
  const buys = ['P1 buy G1 date', 'P5 buy G5 date'];
  for (const flows of [[...one[1], ...two[1]], []]) assert.deepEqual(sourcesOf(run({ orders: [O('P1'), O('P5')], flows: [...flows, ...late], batches: [second, first] })).filter((text) => / buy /.test(text)), buys, flows.length ? '付款还在' : '付款这次不在');
});

test('人工把两张调拨单的付款归给同一张平盘单：其中一张的收款后到照样配得上，与另一张叫什么、行序无关', async () => {
  for (const other of ['T1', 'T9']) for (const isReversed of [false, true]) {
    const T5 = gate('T5', ['USD', 95]);
    const olds = [flow({ biz: 'F1', sell: ['USD', 95], link: T5 }), flow({ biz: 'F2', sell: ['USD', 5], link: gate(other, ['USD', 5], ['HKD', 39]) })];
    const batch = confirm(await adjustMatching(run({ orders: [O('P1')], flows: olds }), [P('P1', 'X'), F('F1', 'X'), F('F2', 'X')]));
    const flows = [...olds, get('G1', { link: T5 })];
    assert.deepEqual(sourcesOf(run({ orders: [O('P1')], flows: isReversed ? flows.toReversed() : flows, batches: [batch] })), ['P1 sell F1 prior-manual', 'P1 sell F2 prior-manual', 'P1 buy G1 date'], `${other} ${isReversed}`);
  }
});

test('人工归进来的流水没有网关单：另一边后来到的是哪张网关单的都配得上，不受别的组占着谁影响', async () => {
  const small = { sell: ['USD', 50], buy: ['HKD', 390] };
  const [orders, olds] = [[O('P1'), O('P2', small)], [get('F1'), flow({ biz: 'F2', sell: small.sell, link: gate('T2', small.sell, small.buy) })]];
  const batch = confirm(await adjustMatching(run({ orders, flows: olds }), [P('P1', 'X'), F('F1', 'X')]));
  assert.deepEqual(sourcesOf(run({ orders, flows: [...olds, pay('F3', { link: gate('T3') })], batches: [batch] })), ['P1 sell F3 date', 'P1 buy F1 prior-manual', 'P2 sell F2 prior']);
});

test('人工归给平盘单的收款对着两张调拨单，两张的付款金额都不同：说明点名哪一行与行序无关', async () => {
  const [T1, T2] = [gate('T1', ['USD', 60], ['HKD', 400]), gate('T2', ['USD', 50], ['HKD', 380])];
  const G9 = get('G9', { link: [T1, T2] });
  const batch = confirm(await adjustMatching(run({ orders: [O('P1')], flows: [G9] }), [P('P1', 'X'), F('G9', 'X')]));
  const late = [flow({ biz: 'F1', sell: ['USD', 60], link: T1 }), flow({ biz: 'F2', sell: ['USD', 50], link: T2 })];
  for (const flows of [late, late.toReversed()]) assert.equal(noteOf(orderGaps(run({ orders: [O('P1')], flows: [G9, ...flows], batches: [batch] })), 'P1', 'sell'), '流水 F1 是 USD 60，与平盘单的卖出 USD 100 不同，差 40');
});

test('调拨单的付款以前配给的那张平盘单换了换汇渠道：这次才换的整组按新的处理；换了以后又确认过一次的，收款不配给别的，写明换到了别的渠道', () => {
  const T1 = gate('T1');
  const channels = ['FX-A', 'FX-B'].map((channel) => ({ channel, method: BOTH }));
  const moved = O('P1', { channel: 'FX-B' });
  const next = { channels, orders: [moved, O('P2')], flows: [get('G1', { link: T1 })] };
  const first = confirm(run({ channels, orders: [O('P1')], flows: [pay('F1', { link: T1 })] }));
  assert.deepEqual(sourcesOf(run({ ...next, batches: [first] })), ['P2 buy G1 date']);
  const result = run({ ...next, batches: [confirm(run({ channels, orders: [moved], flows: [], batches: [first] })), first] });
  assert.deepEqual([sourcesOf(result), flowsOf(result)], [[], ['G1 prior-batch']]);
  assert.match(noteOf(flowGaps(result), 'G1'), /调拨单 T1 的卖出在批次 \S+ 里已经配给平盘单 N1，这次换到了别的换汇渠道/);
  assert.match(noteOf(orderGaps(result), 'P2', 'buy'), /流水 G1 的币种金额相同，但调拨单 T1 的卖出在批次 \S+ 里已经配给平盘单 N1，这次换到了别的换汇渠道/);
  // 那张平盘单这次已经销账、有内容不同的重复 BizId、不在。
  for (const [orders, text, writeoffs = []] of [[[O('P1'), O('P2')], '这次不参与匹配', [writeoff({ no: 'N1', key: 'K1', hit: true })]], [[O('P1'), O('P1', { sell: ['USD', 7] }), O('P2')], '它的 BizId 重复，认不准是哪一行'], [[O('P2')], '这次不在']]) {
    assert.match(noteOf(flowGaps(run({ channels, orders, writeoffs, flows: next.flows, batches: [first] })), 'G1'), new RegExp(`已经配给平盘单 N1，${text}$`));
  }
});

test('随机的几次连着运行：沿用、放开、判重复、主对账ID 与照 techdoc §5.6 另写的对照逐条相同；同样的数据再跑一遍不变', async () => {
  const seen = { 放开: 0, 放不开: 0, 判重复: 0, 人工沿用: 0, 关掉: 0 };
  for (let seed = 1; seed <= 60; seed += 1) {
    const chain = createChain(seed);
    const { chance, int, shuffle } = chain.r;
    let batches = [];
    for (let round = 1; round <= chain.rounds; round += 1) {
      const [where, world] = [`种子 ${seed} 第 ${round} 次`, chain.next()];
      let result = run({ ...chainInput(world, chance(0.5) ? shuffle : undefined), batches, limits: chance(0.5) ? { batchRows: 1 } : undefined });
      const expected = expectedNext(world, batches);
      assert.equal(compareNext(expected, result), '', where);
      seen.放开 += expected.released.length; seen.放不开 += expected.freeable.length - expected.released.length; seen.判重复 += expected.marks.size;
      seen.人工沿用 += expected.groups.filter(({ state, manual }) => state === 'carry' && manual).length; seen.关掉 += expected.groups.filter(({ state }) => state === 'closed').length;
      if (chance(0.35)) { const rows = randomAdjustments(seed + round, result); if (rows.length) { const next = await adjustMatching(result, rows); if (next.outcome.status === 'success') result = next; } }
      const batch = confirm(result);
      if (chance(0.2)) {
        const keysOf = (item) => matchedRows(item).map(({ order: biz, side, flow: row, identity, id }) => [biz, side, row, identity, id].join(' '));
        const again = new Set(keysOf(run({ ...chainInput(world), batches: [batch, ...batches] })));
        assert.deepEqual(keysOf(result).filter((key) => !again.has(key)), [], `${where}，再跑一遍`);
      }
      batches = [batch, ...batches];
      if (batches.length > 1 && chance(0.15)) batches.splice(int(batches.length), 1);
    }
  }
  assert.ok(Object.values(seen).every((count) => count >= 10), JSON.stringify(seen));
});
