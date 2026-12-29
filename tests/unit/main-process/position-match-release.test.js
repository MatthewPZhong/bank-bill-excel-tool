'use strict';

// 平盘对账数据匹配·因原主对账ID 放开以前的配对、网关单更正以后以前配过的怎么算（🔴 资金口径，spec §4.7、techdoc §5.6）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { P, F, BOTH, order, gateway, flow, writeoff, runMatching, adjustMatching, confirmMatching, matchedRows, orderGaps, flowGaps, gapsOf } = require('../../helpers/position-match-files');
const { createChain, squeezeFees, chainInput, expectedNext, compareNext } = require('../../helpers/position-match-chains');
const { randomAdjustments, expectedAfter, compareAdjusted } = require('../../helpers/position-match-runs');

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
    '写着它的那张单买入不同；又来的一行重复的付款，顶不掉以前一行付两张的那一笔': () => {
      const [small, T2] = [{ sell: ['USD', 50], buy: ['HKD', 390] }, gate('T2', ['USD', 50], ['HKD', 390])];
      const rows = (id) => [flow({ biz: 'F0', sell: ['USD', 150], link: [T1, T2] }), flow({ biz: 'G2', buy: small.buy, link: T2, main: id })];
      const orders = (id) => [O('P1'), O('P2', small), O('P3', { ...small, buy: ['HKD', 391], ...FAR, main: id })];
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

test('隔着一笔才认得出是同一笔钱的，写着原主对账ID 也一样：判成可能重复的不为它放开；要占着网关单的那一组也让出来才配得成的，一起放开', () => {
  const T1 = gate('T1', SELL, BUY, 'outbound');
  const [F5, P5, P5M] = [pay('F5', { link: gate('T5', SELL, BUY, 'outbound'), recon: 'R5', bill: '12-12' }), ...[null, main].map((id) => O('P5', { settle: '12-12', main: id }))];
  const deal = (first, own, rest) => twice([[O('P1', { main: own }), P5], [first, F5]], [[O('P1', { main: own }), P5M], [first, F5, ...rest]], { channels: SELL_ONLY });
  const [linked, F2] = [(id) => pay('F1', { recon: 'R1', link: T1, main: id }), pay('F2', { recon: 'R2', link: T1 })];
  const late = pay('F3', { recon: 'R2', main });
  // F1 本来就按原主对账ID 配着，不让出来：F2 的网关单由它用掉了，F3 与 F2 是同一笔，P5 照旧。
  const kept = deal(linked('A1'), 'A1', [F2, late]);
  assert.deepEqual([sourcesOf(kept), flowsOf(kept)], [['P1 sell F1 origin', 'P5 sell F5 prior'], ['F2 repeat', 'F3 repeat']]);
  // F2 是已合并的两行，有一行不能自动配：F1 那一组让出来，F2 就不算重复、只是凑不齐，F3 自成一笔，配给 P5；F1 重新配给 P1。
  const sub = (biz, amount, more) => flow({ biz, sell: ['USD', amount], recon: 'R2', merged: true, ...more });
  const freed = deal(linked(null), null, [sub('F2a', 40, { link: T1 }), sub('F2b', 60, { type: 'FX-buy' }), late]);
  assert.deepEqual([sourcesOf(freed), flowsOf(freed)], [['P1 sell F1 date', 'P5 sell F3 origin'], ['F2a merged-incomplete', 'F2b type-direction', 'F5 taken']]);
  // F1 没有网关单，与 F2 同单号：T1 算它用掉了。写着原主对账ID 的 F3 也对着 T1，F1 那一组让出来才配得成；三行是同一笔，P1 另由 F5 来配。
  const bare = deal(pay('F1', { recon: 'R1' }), null, [pay('F2', { recon: 'R1', link: T1 }), pay('F3', { recon: 'R3', link: T1, main })]);
  assert.deepEqual([sourcesOf(bare), flowsOf(bare)], [['P1 sell F5 date', 'P5 sell F3 origin'], ['F1 repeat', 'F2 repeat']]);
});

test('又来一行写着原主对账ID 的，指到别的平盘单：只认一行时先认它，以前配过的那一行写明可能重复；以前那一行本来就按原主对账ID 配着的不让', () => {
  const T1 = gate('T1');
  // first、own：以前配过的 F1、它那张平盘单 P1 写着的原主对账ID。
  const again = (first, own) => {
    const [P1, olds] = [O('P1', { main: own }), [pay('F1', { link: T1, main: first }), pay('F2', { bill: '12-02' })]];
    const next = [...olds, pay('F7', { link: T1, main })];
    return [next, next.toReversed()].map((flows) => twice([[P1, O('P2', FAR)], olds], [[O('P0', FAR), P1, O('P2', { ...FAR, main })], flows], { channels: SELL_ONLY }));
  };
  for (const [first, own] of [[null, null], ['M8', 'M9']]) for (const result of again(first, own)) {
    assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P0 sell F2 date', 'P2 sell F7 origin'], ['F1 repeat']], String(first));
    assert.match(noteOf(flowGaps(result), 'F1'), /^与流水 F7 是同一笔，只认一行；批次 \S+ 里配过（主对账ID N1），这次那一组里有按原主对账ID 配给别的，整组按新的处理$/);
  }
  for (const result of again('M1', 'M1')) assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P1 sell F1 origin', 'P2 sell F2 prior'], ['F7 repeat']]);
});

test('合并账单里各行写着不同的原主对账ID：整笔没有认定的值，不当成本来就按原主对账ID 配着，另有一行写着它的照样换过去', () => {
  const sub = (biz, amount, id) => flow({ biz, sell: ['USD', amount], recon: 'R', merged: true, main: id });
  for (const [first, second] of [['M', 'M2'], ['MX', 'M2']]) {
    const [orders, flows] = [[O('P1', { main })], [sub('F1', 40, first), sub('F2', 60, second)]];
    const result = twice([orders, flows], [orders, [...flows, pay('F3', { main })]], { channels: SELL_ONLY });
    assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P1 sell F3 origin'], ['F1 taken', 'F2 taken']], first);
  }
  // 填了的都是它、空着的不算不同：本来就按它配着，又来一行也不换。
  const [orders, flows] = [[O('P1', { main })], [sub('F1', 40, main), sub('F2', 60, null)]];
  assert.deepEqual(sourcesOf(twice([orders, flows], [orders, [...flows, pay('F3', { main })]], { channels: SELL_ONLY })), ['P1 sell F1 prior', 'P1 sell F2 prior']);
});

test('放开以后，因为它判成重复的也重新算：空出来的网关单当次就轮到别的流水用，再跑一次不变', () => {
  // F1 以前经出账单 A 配给 P1；这次它还对着 B、写着 P2 的原主对账ID，改配 P2。F2 也对着 A，A 空出来以后就该配给 P1。
  const [A, B] = [gate('A', SELL, BUY, 'outbound'), gate('B', SELL, ['HKD', 790], 'outbound')];
  const first = confirm(run({ orders: [O('P1')], flows: [pay('F1', { link: A })] }));
  const next = { orders: [O('P1'), O('P2', { buy: ['HKD', 790], main })], flows: [pay('F1', { link: [A, B], main }), pay('F2', { link: A })] };
  const second = run({ ...next, batches: [first] });
  assert.deepEqual([sourcesOf(second), flowsOf(second)], [['P1 sell F2 date', 'P2 sell F1 origin'], []]);
  const third = run({ ...next, batches: [confirm(second), first] });
  assert.deepEqual(matchedRows(third).map((row) => `${row.order} ${row.flow} ${row.id}`), ['P1 F2 N1', 'P2 F1 M']);
  // 没有写着原主对账ID 的：不放开，F2 仍是可能重复。
  const same = run({ ...next, flows: [pay('F1', { link: [A, B] }), next.flows[1]], batches: [first] });
  assert.deepEqual([sourcesOf(same), flowsOf(same)], [['P1 sell F1 prior'], ['F2 repeat']]);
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
  // F1 原来只对着 T1；第②步后来又认出 T0，两张的金额都相同。T0 的收款也写着 P2 的原值，F1 就归给 T0。
  const rows = [pay('F1', { link: [T0, T1], main }), get('G1', { link: T1 })];
  const orders = [O('P0'), far, O('P2', { main })];
  const result = twice([[far], [pay('F1', { link: T1 })]], [orders, [...rows, get('G0', { link: T0, main })]]);
  assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P0 buy G1 date', 'P2 sell F1 origin', 'P2 buy G0 origin'], []]);
  // T0 没有收款：F1 与 T1 的收款一起走，两边都是 P2 的。
  assert.deepEqual(sourcesOf(twice([[far], [pay('F1', { link: T1 })]], [orders, rows])), ['P2 sell F1 origin', 'P2 buy G1 origin']);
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
  // 收款按原主对账ID 改配，那张调拨单的付款以前由一行付两张的占着：也让出来。又来的 F9 正好是 T1 的，F0 就对不上剩下的 T2，与没有以前批次时一样，照样列出来。
  const [half, T2] = [{ sell: ['USD', 50], buy: ['HKD', 390] }, gate('T2', ['USD', 50], ['HKD', 390])];
  const rows = (id) => [flow({ biz: 'F0', sell: ['USD', 150], link: [T1, T2] }), flow({ biz: 'G2', buy: half.buy, link: T2, main: id })];
  const orders = (id) => [O('P1'), O('P2', half), O('P3', { ...half, ...FAR, main: id })];
  const input = [orders(main), [...rows(main), pay('F9', { link: T1 })]];
  const [later, fresh] = [twice([orders(null), rows(null)], input), run({ orders: input[0], flows: input[1] })];
  for (const item of [later, fresh]) assert.deepEqual([sourcesOf(item), flowsOf(item)], [['P1 sell F9 date', 'P3 buy G2 origin'], ['F0 gateway-mismatch']]);
});

test('本来就按原主对账ID 配着的不动：这个值由几个订单号共用、或组里有一张平盘单没有填，都算', () => {
  // 一行付两张，结果写回系统以后 P1、P2、F1、G1 都写着 N1。同一张入账单又来一行，写着 P9 的原值。
  const slip = (no, kind, sell, buy) => gate(no, ['USD', sell], ['HKD', buy], kind);
  const [O1, O2, I1] = [slip('O1', 'outbound', 100, 780), slip('O2', 'outbound', 60, 468), slip('I1', 'inbound', 100, 780)];
  const orders = (id) => [O('P1', { main: id }), O('P2', { sell: ['USD', 60], buy: ['HKD', 468], main: id })];
  const flows = (id) => [flow({ biz: 'F1', sell: ['USD', 160], link: [O1, O2], main: id }), get('G1', { link: I1, main: id })];
  const shared = twice([orders(null), flows(null)], [[...orders('N1'), O('P9', { main: 'M9' })], [...flows('N1'), get('G9', { link: I1, main: 'M9' })]]);
  assert.deepEqual([sourcesOf(shared), flowsOf(shared)], [['P1 sell F1 origin', 'P1 buy G1 origin', 'P2 sell F1 origin'], ['G9 repeat']]);
  // 一行付两张，只有 P1 与 F1 写上了同一个值。又来一行写着它、日期更近的。
  const pairOf = (id) => [[O('P1', { main: id }), orders(null)[1]], [flow({ biz: 'F1', sell: ['USD', 160], link: [O1, O2], main: id, bill: '12-12' })]];
  const [olds, [now, rows]] = [pairOf(null), pairOf(main)];
  const blank = twice(olds, [now, [...rows, pay('F9', { link: gate('O9', SELL, BUY, 'outbound'), main })]], { channels: SELL_ONLY });
  assert.deepEqual([sourcesOf(blank), flowsOf(blank)], [['P1 sell F1 prior', 'P2 sell F1 prior'], ['F9 taken']]);
});

test('配得上的那一对自己没有变过，它们原来那一组里有别的行变了：也改配，和没有以前批次时一样', () => {
  // F1、F2 是同一张 T1 的两行付款，那次认了 F1。这次 F1 改写成 P3 的原主对账ID，P1、F2 一直写着 M。
  const [T1, channels] = [gate('T1'), SELL_ONLY];
  const rows = (id) => [pay('F1', { link: T1, main: id }), pay('F2', { link: T1, bill: '12-11', main })];
  const P3 = (more) => O('P3', { settle: '12-12', main: 'M3', ...more });
  const before = [[O('P1', { main })], rows(main)];
  assert.deepEqual(sourcesOf(twice(before, before, { channels })), ['P1 sell F1 origin'], '同样的数据再跑一遍不变');
  const both = (order) => [twice(before, [[O('P1', { main }), order], rows('M3')], { channels }), run({ channels, orders: [O('P1', { main }), order], flows: rows('M3') })].map((result) => [sourcesOf(result), flowsOf(result)]);
  const [turned, again] = [[['P1 sell F2 origin'], ['F1 repeat']], [['P3 sell F1 origin'], ['F2 repeat']]];
  assert.deepEqual(both(P3({ buy: ['HKD', 790] })), [turned, turned], 'P3 的买入不同，F1 配不上它，T1 就归 F2');
  assert.deepEqual(both(P3()), [again, turned], 'F1 配得上 P3：那次认的就是它，T1 仍归它，F2 照样是可能重复（spec §4.3）；没有以前批次的，两对里取日期近的');
});

test('配得上的那一对原来就是一对，只是要换到另一张调拨单上：也一起放开，两张单都配得成', () => {
  const [T2, T3, late] = [gate('T2'), gate('T3'), { settle: '12-20' }];
  const both = [pay('F2', { link: [T2, T3], bill: '12-20' }), get('G2', { link: T3, bill: '12-20' })];
  const first = confirm(run({ orders: [O('P1')], flows: [pay('F1', { link: T2 })] }));
  const second = confirm(run({ orders: [O('P2', late)], flows: both, batches: [first] }));
  // F1 这次对着两张；新来的收款与 P1 写着同一个原主对账ID，走 T3，P1 的付款就要从 T2 换到 T3。
  const flows = [pay('F1', { link: [T2, T3] }), ...both, get('G3', { link: T3, main })];
  const result = run({ orders: [O('P1', { main }), O('P2', late)], flows, batches: [second, first] });
  assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P1 sell F1 origin', 'P1 buy G3 origin', 'P2 sell F2 date'], ['G2 repeat']]);
  assert.deepEqual(matchedRows(result).map(({ identity }) => identity), ['transfer:T3', 'transfer:T3', 'transfer:T2']);
});

test('配得上的那一对都没有变过，其中一行原来那一组却整组按新的处理了：也改配；两组都没有变过的照旧', () => {
  // 原主对账ID M 原来由 P1、P5 两个订单号共用，不算数；这次只有 P1 与 F2 写着。
  const small = { sell: ['USD', 5], buy: ['HKD', 39] };
  const [P1, P2, flows] = [O('P1', { main }), { settle: '12-12' }, [pay('F1', { link: gate('T0') }), pay('F2', { link: gate('T1'), bill: '12-12', main })]];
  const next = (more, rows = flows) => sourcesOf(twice([[P1, O('P2', P2), O('P5', { ...small, main })], flows], [[P1, O('P2', { ...P2, ...more }), O('P5', small)], rows]));
  assert.deepEqual(next({ buy: ['HKD', 790] }), ['P1 sell F2 origin'], 'F2 原来那一组里的 P2 改了金额');
  assert.deepEqual(next({}, [pay('F1', { sell: ['USD', 90], link: gate('T0') }), flows[1]]), ['P1 sell F2 origin'], 'P1 原来那一组里的 F1 改了金额');
  assert.deepEqual(next({}), ['P1 sell F1 prior', 'P2 sell F2 prior']);
});

test('试配时由网关单连着的不限换汇渠道：一张出账单已经由别的渠道的流水用掉，同额的两行照样归得开', () => {
  const [A, B] = [gate('G1', ['USD', 1099], ['HKD', 7780], 'outbound'), gate('G2', ['USD', 1099], ['HKD', 7790], 'outbound')];
  const channels = [{ channel: 'FX-A', method: BOTH }, { channel: 'FX-B', method: BOTH }];
  const cut = (biz, more) => flow({ biz, sell: ['USD', 1100], fee: -1, link: [A, B], type: 'Outbound&FX', ...more });
  const need = (biz, buy, more) => O(biz, { sell: ['USD', 1099], buy: ['HKD', buy], settle: '12-11', ...more });
  const [P7, F7] = [O('P7', { sell: ['USD', 500], buy: ['HKD', 3900], channel: 'FX-B' }), (more) => flow({ biz: 'F7', sell: ['USD', 500], fx: 'FX-B', ...more })];
  const rows = [cut('F3'), cut('F4', { bill: '12-11', main })];
  // F7 原来没有网关单，这次认到了 G1；P4 是新来的，与 F4 写着同一个原主对账ID。
  const result = twice([[need('P3', 7780), P7], [...rows, F7()]], [[need('P3', 7780), need('P4', 7790, { main }), P7], [...rows, F7({ link: A, type: 'Outbound&FX' })]], { channels });
  assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P3 sell F3 prior', 'P4 sell F4 origin', 'P7 sell F7 prior'], []]);
  // 两个渠道的平盘单写着同一个值、四个值也都相同：试配时各渠道只配自己的。P4 原来配着 F1，要让给写着同一个值的 F4。
  const F1 = cut('F1', { link: gate('G0', ['USD', 1100], ['HKD', 7790], 'outbound') });
  const both = twice([[need('P4', 7790)], [F1]], [[need('P4', 7790, { main }), need('P0', 7790, { main, channel: 'FX-B' })], [F1, cut('F4', { main }), cut('F8', { link: B, main, fx: 'FX-B' })]], { channels });
  assert.deepEqual(sourcesOf(both), ['P0 sell F8 origin', 'P4 sell F4 origin']);
});

test('占着同一张网关单、使它判成可能重复的那一组也让出来；只让占着它这张单的，不相干的照旧', () => {
  const channels = SELL_ONLY;
  const [T1, T2] = [gate('T1'), gate('T2')];
  // F3 没有网关单，那次只比一边配给了 P2；又来 F1，ReconciliationId、金额都相同，写着 P1 的原值。
  const F3 = (id) => pay('F3', { recon: 'R1', bill: '12-09', main: id });
  const [P1, P2, F1] = [O('P1', { settle: '12-12', main }), O('P2', { settle: '12-11' }), pay('F1', { recon: 'R1', link: T1, main })];
  const bill = twice([[P2], [F3(null)]], [[P1, P2], [F3(main), F1]], { channels });
  assert.deepEqual([sourcesOf(bill), flowsOf(bill)], [['P1 sell F1 origin'], ['F3 repeat']]);
  // F2 对着两张同样的调拨单，经 T1 配给了 P2；又来只对着 T1 的 F9：F2 让到 T2。
  const F2 = pay('F2', { link: [T1, T2] });
  const moved = twice([[O('P2')], [F2]], [[O('P2'), O('P4', { settle: '12-09', main })], [F2, pay('F9', { link: T1, main })]], { channels });
  assert.deepEqual(matchedRows(moved).map((row) => `${row.order} ${row.flow} ${row.source} ${row.identity}`), ['P2 F2 date transfer:T2', 'P4 F9 origin transfer:T1']);
  // F1 经 T1 配给 P1、F2 经 T2 配给 P2；又来的 F9 两张都对着，归给 T1：只有 F1 那一组让出来，P2 照旧。
  const both = [pay('F1', { link: [T1, T2], bill: '12-09' }), pay('F2', { link: T2, bill: '12-11' })];
  const orders = [O('P1', { settle: '12-09' }), O('P2', { settle: '12-11' })];
  const only = twice([orders, both], [[...orders, O('P3', { main })], [...both, pay('F9', { link: [T1, T2], main })]], { channels });
  assert.deepEqual([sourcesOf(only), flowsOf(only)], [['P2 sell F2 prior', 'P3 sell F9 origin'], ['F1 repeat']]);
});

test('业务订单号相同的两张平盘单，那次各配各的：只放开原主对账ID 指到的那一张', () => {
  const [T1, T2] = [gate('T1'), gate('T2')];
  const make = (id) => [[order({ biz: 'P1', no: 'N1', main: id }), order({ biz: 'P2', no: 'N1', settle: '12-12' })],
    [pay('F1', { link: T1 }), pay('F3', { link: T2, bill: '12-12', main: id }), get('F2', { link: T2, bill: '12-12', main: id })]];
  assert.deepEqual(sourcesOf(twice(make(null), make(main))), ['P1 sell F3 origin', 'P1 buy F2 origin', 'P2 sell F1 date']);
});

test('放出来的、更正以后按新的处理的，不会被当成那次另一行的重复', () => {
  const channels = SELL_ONLY;
  const [T1, T9] = [gate('T1'), gate('T9')];
  // 那次各配各的两行，ReconciliationId、金额都相同，网关单不同。
  const [f1, f9] = [(more) => pay('F1', { link: T1, recon: 'R', ...more }), pay('F9', { link: T9, recon: 'R' })];
  assert.deepEqual(sourcesOf(twice([[O('P1'), O('P9')], [f1(), f9]], [[O('P1'), O('P2', { main }), O('P9')], [f1({ main }), f9]], { channels })), ['P2 sell F1 origin', 'P9 sell F9 prior']);
  assert.deepEqual(sourcesOf(twice([[O('P1', { sell: ['USD', 90] }), O('P9')], [f1({ sell: ['USD', 90] }), f9]], [[O('P1'), O('P9')], [f1(), f9]], { channels })), ['P1 sell F1 date', 'P9 sell F9 prior'], '两头都从 90 更正成 100');
  // 合并账单与金额等于它合计的一行，那次单号不同、各配各的，这次单号更正成一样：改写有网关单的哪一笔都不算另一笔的重复。
  const subs = (recon, id, more) => [['F1', 40], ['F2', 60]].map(([biz, amount]) => flow({ biz, sell: ['USD', amount], recon, merged: true, main: id, ...more }));
  const one = (recon, id, more) => pay('F3', { recon, main: id, ...more });
  const [olds, news, on] = [[O('P1'), O('P9')], [O('P1'), O('P9'), O('P2', { main })], { link: T9 }];
  assert.deepEqual(sourcesOf(twice([olds, [...subs('R0', null), one('R', null, on)]], [news, [...subs('R', null), one('R', main, on)]], { channels })), ['P2 sell F3 origin', 'P9 sell F1 prior', 'P9 sell F2 prior']);
  assert.deepEqual(sourcesOf(twice([olds, [...subs('R', null, on), one('R0', null)]], [news, [...subs('R', main, on), one('R', null)]], { channels })), ['P2 sell F1 origin', 'P2 sell F2 origin', 'P9 sell F3 prior']);
  // 改写的是没有网关单的那一笔：同一笔只认有网关单的，配不成，都照旧。
  assert.deepEqual(sourcesOf(twice([olds, [...subs('R0', null), one('R', null, on)]], [news, [...subs('R', main), one('R', null, on)]], { channels })), ['P1 sell F3 prior', 'P9 sell F1 prior', 'P9 sell F2 prior']);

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

test('算到同一张调拨单上的两组里，有一组因对方这次不在而不再配：也一起看，收款只配给听下来的那张平盘单', () => {
  const [T1, T2] = [gate('T1'), gate('T2')];
  const orders = [O('P1'), O('P2')];
  const [f1, f2, g1] = [pay('F1', { link: T1 }), (link) => pay('F2', { link }), get('G1', { link: T1 })];
  const shown = (result) => matchedRows(result).map(({ order: biz, side, flow: row, identity }) => `${biz} ${side} ${row} ${identity}`);
  // F2 由 T2 更正到 T1；T1 的付款以前由 F1 配给 P1，F1 这次不在：听没有改过的 P1。
  assert.deepEqual(shown(twice([orders, [f1, f2(T2)]], [orders, [f2(T1), g1]])), ['P1 buy G1 transfer:T1', 'P2 sell F2 ']);
  // 两个批次各记着一张、都没有改过：听最近的 P2。F1 不在，它那次也不再算就经 T1 配上的，不然收款会分不出该给谁。
  const first = confirm(run({ orders: orders.slice(0, 1), flows: [f1] }));
  const second = confirm(run({ orders: orders.slice(1), flows: [f2(T2)], batches: [first] }));
  const third = confirm(run({ orders: orders.slice(1), flows: [f2(T1)], batches: [second, first] }));
  assert.deepEqual(shown(run({ orders, flows: [f2(T1), g1], batches: [third, second, first] })), ['P2 sell F2 transfer:T1', 'P2 buy G1 transfer:T1']);
});

test('两个以前的批次各记着一张平盘单对着同一张调拨单，中间那次彼此不在场：都回来以后听最近的批次，另一张不再占着它，结果照常出', () => {
  const [T2, T6] = [gate('T2'), gate('T6')];
  const shown = (result) => matchedRows(result).map(({ order: biz, side, flow: row, identity }) => `${biz} ${side} ${row} ${identity}`);
  const [orders, f1, f2] = [[O('P1'), O('P2')], pay('F1', { link: T2 }), (link) => pay('F2', { link })];
  const first = confirm(run({ orders, flows: [f1, f2(T6)] }));
  const second = confirm(run({ orders: orders.slice(1), flows: [f2(T2)], batches: [first] }));
  const back = { orders, flows: [f1, f2(T2), get('G2', { link: T2 })] };
  assert.deepEqual(shown(run({ ...back, batches: [second, first] })), ['P1 sell F1 ', 'P2 sell F2 transfer:T2', 'P2 buy G2 transfer:T2']);
  // 中间那次的批次删掉了：F2 这次才更正过来，听没有改过的 F1。
  assert.deepEqual(shown(run({ ...back, batches: [first] })), ['P1 sell F1 transfer:T2', 'P1 buy G2 transfer:T2', 'P2 sell F2 ']);

  // F1 对着 T3、T4 两张，按合计配给 P1；其中 T3 后来归到了 F2 上：整个不再算，不是只去掉 T3。
  const [part, rest] = [{ sell: ['USD', 60], buy: ['HKD', 468] }, { sell: ['USD', 40], buy: ['HKD', 312] }];
  const [T3, T4, T7] = [gate('T3', part.sell, part.buy), gate('T4', rest.sell, rest.buy), gate('T7', part.sell, part.buy)];
  const [both, small, half] = [pay('F1', { link: [T3, T4] }), O('P2', part), (link) => flow({ biz: 'F2', sell: part.sell, link })];
  const older = confirm(run({ orders: [O('P1'), small], flows: [both, half(T7)] }));
  assert.deepEqual(older.query('SELECT identity FROM pairs ORDER BY identity').map(({ identity }) => identity), ['sum:["transfer:T3","transfer:T4"]', 'transfer:T7']);
  const newer = confirm(run({ orders: [small], flows: [half(T3)], batches: [older] }));
  assert.deepEqual(shown(run({ orders: [O('P1'), small], flows: [both, half(T3)], batches: [newer, older] })), ['P1 sell F1 ', 'P2 sell F2 transfer:T3']);
});

test('以前配过、这次按新的处理的，改认到别的流水已经用着的调拨单：不自动配，写明由谁用掉，不退成只比一边', async () => {
  const channels = SELL_ONLY;
  const [T0, T1, T8, T9] = [...['T0', 'T1', 'T8'].map((no) => gate(no)), gate('T9', SELL, ['HKD', 790])];
  const [P2, P3, F2] = [O('P2'), O('P3'), pay('F2', { link: T0 })];
  const P1 = (buy) => O('P1', { buy: ['HKD', buy] });
  const shown = (result) => matchedRows(result).map((row) => `${row.order} ${row.flow} ${row.source} ${row.identity || '没有网关单'}`);
  // 平盘单 P1 改了金额，F1 更正到 T0：T0 早就由 F2 用着。只比一边的话 F1 会配给 P1，买入那边的差额就看不出来了。
  const [before, after] = [[[P1(790), P2], [pay('F1', { link: T9 }), F2]], (...more) => [[P1(791), P2, ...more], [pay('F1', { link: T0 }), F2]]];
  for (const more of [[], [P3]]) {
    const result = twice(before, after(...more), { channels });
    assert.deepEqual([shown(result), flowsOf(result)], [['P2 F2 prior transfer:T0'], ['F1 repeat']]);
    assert.match(noteOf(flowGaps(result), 'F1'), /^流水对着的调拨单 T0 以前已经由别的流水用掉（批次 \S+ 的银行流水 F2），可能重复；.*按新的处理$/);
  }
  // 两张里还有一张没有用掉的，照常用那一张，写明去掉了哪张。
  const rest = twice(before, [[P1(780), P2], [pay('F1', { link: [T0, T1] }), F2]], { channels });
  assert.deepEqual(shown(rest), ['P1 F1 date transfer:T1', 'P2 F2 prior transfer:T0']);
  // F2 这次才认出是 T1 的，P1 的买入更正成 800、与 T1 对不上：F1 不能退成只比卖出配给 P1。
  const wide = O('P2', { buy: ['HKD', 785], settle: '12-12' });
  const hidden = twice([[P1(780), wide], [pay('F1', { link: T1 }), pay('F2', { bill: '12-12' })]], [[P1(800), wide], [pay('F1', { link: T1 }), pay('F2', { link: T1, bill: '12-12' })]], { channels });
  assert.deepEqual([shown(hidden), gapsOf(hidden)], [['P2 F2 prior transfer:T1'], ['P1 sell taken', 'F1 repeat']]);
  // F1 本来就是 T0 的，F2 这次才更正过来、照旧沿用：也不能再给 F1。
  const moved = twice([[P1(780), P2], [pay('F1', { link: T0 }), pay('F2', { link: T8 })]], [[P1(790), P2, P3], [pay('F1', { link: T0 }), F2]], { channels });
  assert.deepEqual([shown(moved), flowsOf(moved)], [['P2 F2 prior transfer:T0'], ['F1 repeat']]);
  // 用着它的那一行这次不在：同样算用掉了。F1 写着 P3 的原主对账ID 也不配。
  const gone = twice([[P1(790), P2], [pay('F1'), F2]], [[P1(790), P2, O('P3', { main })], [pay('F1', { link: T0, main })]], { channels });
  assert.deepEqual([shown(gone), gapsOf(gone)], [['P1 F1 prior 没有网关单'], ['P2 sell prior-batch', 'P3 sell taken']]);

  // 别的流水分不出用的是哪张、自己以前也对着的，照常可以用。
  const [f1, f2] = ['F1', 'F2'].map((biz) => pay(biz, { link: [T0, T1] }));
  const first = await adjustMatching(run({ channels, orders: [P1(790), P2], flows: [f1, f2] }), [P('P1', 'X'), F('F1', 'X'), P('P2', 'Y'), F('F2', 'Y')]);
  assert.deepEqual(shown(run({ channels, orders: [P1(780), P2], flows: [f1, f2], batches: [confirm(first)] })), ['P1 F1 date transfer:T0', 'P2 F2 prior-manual 没有网关单']);
});

test('按合计配的一组更正了网关单：各行还都对着里面的、每张都有流水对着的不变；否则改成共同对着的那张，没有共同的写空', () => {
  const [A, B, C] = [gate('A', ['USD', 60], ['HKD', 468]), gate('B', ['USD', 40], ['HKD', 312]), gate('C', ['USD', 7], ['HKD', 8])];
  const two = (left, right) => [flow({ biz: 'F1', sell: ['USD', 50], link: left }), flow({ biz: 'F2', sell: ['USD', 50], link: right })];
  const identities = (flows) => matchedRows(twice([[O('P1')], two([A, B], [A, B])], [[O('P1')], flows])).map(({ flow: biz, source, identity }) => `${biz} ${source} ${identity}`);
  const both = 'sum:["transfer:A","transfer:B"]';
  const cases = [[[A, B], [A, B], both], [[A, B], [A, B, C], both], [[A], [B], both], [[A], [A], 'transfer:A'], [[A, C], [A], 'transfer:A'], [[A, B], [C], ''], [[A, C], [B, C], both], [[A, C], [A, C], '']];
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
  // 两组的差额各写各的。沿用以后确认、再跑一次，在同一个批次里也还是两组：差额都在，晚到的收款照样只配给自己那一组。
  const orders = [O('P1', { sell: ['USD', 98] }), O('P5', { sell: ['USD', 103] })];
  const rows = [...one[1], ...two[1]];
  const apart = [await grouped([[orders[0]], one[1]], [], ['P1', 'F1'])];
  apart.unshift(await grouped([[orders[1]], two[1]], apart, ['P5', 'F5']));
  const third = run({ orders, flows: rows, batches: apart });
  const again = run({ orders, flows: [...rows, ...late], batches: [confirm(third), ...apart] });
  const differences = (result) => orderGaps(result).filter(({ reason }) => reason === 'manual-diff').map(({ order: biz, note }) => `${biz} ${note.split('差 ')[1]}`);
  for (const result of [third, again]) assert.deepEqual(differences(result), ['P1 -2', 'P5 3']);
  assert.deepEqual([sourcesOf(again), again.stats.differences], [['P1 sell F1 prior-manual', 'P1 buy G1 date', 'P5 sell F5 prior-manual', 'P5 buy G5 date'], 2]);
});

test('业务订单号相同的几行平盘单各配各的，其中一行这次不在：只有那一行配过的不再配，别的照旧沿用', () => {
  const same = (biz, more) => order({ biz, no: 'N1', ...more });
  const orders = [same('P1'), same('P2', { settle: '12-12' })];
  const flows = [pay('F1', { link: gate('T1') }), pay('F2', { link: gate('T2'), bill: '12-12' })];
  const batch = confirm(run({ channels: SELL_ONLY, orders, flows }));
  assert.deepEqual(matchedRows(run({ channels: SELL_ONLY, orders, flows, batches: [batch] })).map((row) => `${row.order} ${row.flow} ${row.source} ${row.id}`), ['P1 F1 prior N1', 'P2 F2 prior N1']);
  const next = run({ channels: SELL_ONLY, orders: orders.slice(0, 1), flows, batches: [batch] });
  assert.deepEqual([sourcesOf(next), gapsOf(next)], [['P1 sell F1 prior'], ['F2 prior-batch']]);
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

test('调拨单的付款以前配给的那张平盘单换了换汇渠道：整组按新的处理，中间又确认过一次、没有配上的也一样；在新渠道里又配上别的，收款不配给别的，写明换到了别的渠道', () => {
  const T1 = gate('T1');
  const channels = ['FX-A', 'FX-B'].map((channel) => ({ channel, method: BOTH }));
  const moved = O('P1', { channel: 'FX-B' });
  const next = { channels, orders: [moved, O('P2')], flows: [get('G1', { link: T1 })] };
  const first = confirm(run({ channels, orders: [O('P1')], flows: [pay('F1', { link: T1 })] }));
  assert.deepEqual(sourcesOf(run({ ...next, batches: [first] })), ['P2 buy G1 date']);
  assert.deepEqual(sourcesOf(run({ ...next, batches: [confirm(run({ channels, orders: [moved], flows: [], batches: [first] })), first] })), ['P2 buy G1 date']);
  const result = run({ ...next, batches: [confirm(run({ channels, orders: [moved], flows: [pay('F5', { fx: 'FX-B' })], batches: [first] })), first] });
  assert.deepEqual([sourcesOf(result), flowsOf(result)], [[], ['G1 prior-batch']]);
  assert.match(noteOf(flowGaps(result), 'G1'), /调拨单 T1 的卖出在批次 \S+ 里已经配给平盘单 N1，它这次在别的换汇渠道（FX-B）/);
  assert.match(noteOf(orderGaps(result), 'P2', 'buy'), /流水 G1 的币种金额相同，但调拨单 T1 的卖出在批次 \S+ 里已经配给平盘单 N1，它这次在别的换汇渠道（FX-B）/);
  // 那张平盘单这次已经销账、有内容不同的重复 BizId、不在。
  for (const [orders, text, writeoffs = []] of [[[O('P1'), O('P2')], '这次不参与匹配', [writeoff({ no: 'N1', key: 'K1', hit: true })]], [[O('P1'), O('P1', { sell: ['USD', 7] }), O('P2')], '它的 BizId 重复，认不准是哪一行'], [[O('P2')], '这次不在']]) {
    assert.match(noteOf(flowGaps(run({ channels, orders, writeoffs, flows: next.flows, batches: [first] })), 'G1'), new RegExp(`已经配给平盘单 N1，${text}$`));
  }
});

// 确认以后同样的数据再跑一遍：配上的一条不少，主对账ID 也不变。两种除外：BizId 重复的平盘单只能由人工归组，再跑又认不准是哪一行；
// 调拨单的一边再跑才按原主对账ID 配上的，那一组的主对账ID 一起换成原来的值（spec §8 的已知限制）。
function checkAgain(result, again, where) {
  const keyOf = ({ order: biz, side, flow: row, identity }) => [biz, side, row, identity].join(' ');
  const repeated = new Set(result.query("SELECT final_id AS id FROM orders WHERE bad = 'biz-id' AND final_id <> ''").map(({ id }) => id));
  const before = matchedRows(result).filter(({ id }) => !repeated.has(id));
  const [idOf, late] = [new Map(matchedRows(again).map((row) => [keyOf(row), row.id])), new Set(matchedRows(again).filter(({ source }) => source === 'origin').map(({ order: biz }) => biz))];
  const renamed = new Set(before.filter(({ order: biz }) => late.has(biz)).map(({ id }) => id));
  assert.deepEqual(before.filter((row) => idOf.get(keyOf(row)) !== row.id && !(renamed.has(row.id) && idOf.has(keyOf(row)))).map(keyOf), [], where);
}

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
      if (chance(0.35)) { const rows = randomAdjustments(seed + round, result); if (rows.length) { const next = await adjustMatching(result, rows); if (next.outcome.status === 'success') { assert.equal(compareAdjusted(expectedAfter(result, rows), next), '', `${where}，回导`); result = next; } } }
      const batch = confirm(result);
      if (chance(0.2)) checkAgain(result, run({ ...chainInput(world), batches: [batch, ...batches] }), `${where}，再跑一遍`);
      batches = [batch, ...batches];
      if (batches.length > 1 && chance(0.15)) batches.splice(int(batches.length), 1);
    }
  }
  assert.ok(Object.values(seen).every((count) => count >= 10), JSON.stringify(seen));
});

test('随机的几次连着运行，专挤手续费：只有发生额、只有含手续费的金额与网关单相等的都很多，配对、判重复、付的是哪张网关单仍与对照逐条相同', () => {
  const seen = { 配上: 0, 对不上网关单: 0, 判重复: 0, 放开: 0 };
  for (let seed = 1; seed <= 24; seed += 1) {
    const chain = createChain(seed);
    const { chance, shuffle } = chain.r;
    let batches = [];
    for (let round = 1; round <= chain.rounds; round += 1) {
      const [where, world] = [`种子 ${seed} 第 ${round} 次`, squeezeFees(chain.next(), seed)];
      const result = run({ ...chainInput(world, chance(0.5) ? shuffle : undefined), batches, limits: chance(0.5) ? { batchRows: 1 } : undefined });
      const expected = expectedNext(world, batches);
      assert.equal(compareNext(expected, result), '', where);
      const reasons = flowGaps(result).map(({ reason }) => reason);
      seen.配上 += expected.pairs.length; seen.对不上网关单 += reasons.filter((reason) => reason === 'gateway-mismatch').length; seen.判重复 += reasons.filter((reason) => reason === 'repeat').length; seen.放开 += expected.released.length;
      batches = [confirm(result), ...batches];
    }
  }
  assert.ok(Object.values(seen).every((count) => count >= 10), JSON.stringify(seen));
});
