'use strict';

// 平盘对账数据匹配·连着几个批次（🔴 资金口径，spec §4.7）：配好以后中间有一次临时不能配、数据分几次到、以前的那一行后来另有结论，都不能把已经配过的配给别的。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { P, F, order, gateway, flow, writeoff, runMatching, adjustMatching, confirmMatching, matchedRows, orderGaps, flowGaps, gapsOf } = require('../../helpers/position-match-files');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-match-batches-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const run = (input) => runMatching(dir, input);
const SELL_ONLY = [{ channel: 'FX-A', method: '换汇下发类-逐笔核对' }];
const [SELL, BUY, HALF] = [['USD', 100], ['HKD', 780], [['USD', 50], ['HKD', 390]]];
const T1 = gateway('T1', SELL, BUY);
const P1 = order({ biz: 'P1', no: 'N1' });
// 和 P1 四个值都相同、单号更小：没有沿用的话，会把流水抢过去。
const P0 = order({ biz: 'P0', no: 'N0' });
let made = 0;
// 确认成一个新批次。
const confirm = (result) => { made += 1; return confirmMatching(result, `2026-12v${made}`); };
// 'P1 sell F1 prior' 这样的一行一条。
const sourcesOf = (result) => matchedRows(result).map((row) => `${row.order} ${row.side} ${row.flow} ${row.source}`);
const flowsOf = (result) => gapsOf(result).filter((text) => /^[FGH]/.test(text));
const noteOf = (list, key, side) => list.find((item) => (item.order || item.flow) === key && (!side || item.side === side)).note;

test('配好以后，中间有一次自己临时不能配：那一次不配给别的，恢复以后仍是原来的一对', () => {
  const F1 = (more = {}) => flow({ biz: 'F1', sell: SELL, link: T1, ...more });
  const sub = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], link: T1, recon: 'R1', merged: true, ...more });
  const partly = [writeoff({ no: 'N1', key: 'K1' }), writeoff({ no: 'N1', key: 'K2', done: true })];
  const other = flow({ biz: 'F0', sell: SELL, link: gateway('T0', SELL, BUY) });
  const cases = {
    'FundType 与方向相反': { good: { flows: [F1()] }, middle: { flows: [F1({ type: 'FX-buy' })] }, gaps: ['P1 sell prior-batch', 'F1 type-direction'], pairs: ['P1 sell F1 prior'], rival: { orders: [P0, P1] } },
    '平盘单只处理了一部分': { good: { flows: [F1()] }, middle: { flows: [F1()], writeoffs: partly }, gaps: ['P1 sell partly-written-off', 'F1 prior-batch'], pairs: ['P1 sell F1 prior'], rival: { orders: [P1], more: [other] } },
    '合并的子账单有一行待确认': { good: { flows: [sub('F1', 40), sub('F2', 60)] }, middle: { flows: [sub('F1', 40, { partial: true }), sub('F2', 60, { pending: true })] }, gaps: ['P1 sell prior-batch', 'F1 merged-incomplete'],
      pairs: ['P1 sell F1 prior', 'P1 sell F2 prior'], rival: { orders: [P0, P1] } },
    '流水这次不在': { good: { flows: [F1()] }, middle: { flows: [] }, gaps: ['P1 sell prior-batch'], pairs: ['P1 sell F1 prior'], rival: { orders: [P0, P1] } }
  };
  for (const [name, { good, middle, gaps, pairs, rival }] of Object.entries(cases)) {
    const first = confirm(run({ channels: SELL_ONLY, orders: [P1], ...good }));
    const second = run({ channels: SELL_ONLY, orders: [P1], ...middle, batches: [first] });
    assert.deepEqual([gapsOf(second), matchedRows(second)], [gaps, []], name);
    const batches = [confirm(second), first];
    // 数据与第一次完全相同；另有抢得走的平盘单、流水时也一样。
    assert.deepEqual(sourcesOf(run({ channels: SELL_ONLY, orders: [P1], ...good, batches })), pairs, name);
    const third = run({ channels: SELL_ONLY, orders: rival.orders, flows: [...good.flows, ...(rival.more || [])], batches });
    assert.deepEqual(sourcesOf(third), pairs, `${name}，另有抢得走的`);
    // 再往后一次，看的是最近的那个批次。
    assert.deepEqual(sourcesOf(run({ channels: SELL_ONLY, orders: rival.orders, flows: [...good.flows, ...(rival.more || [])], batches: [confirm(third), ...batches] })), pairs, `${name}，第四次`);
  }
});

test('以前那张平盘单一直不在：流水中间有一次自己不能配，之后照样不配给别的单', () => {
  const F1 = (more = {}) => flow({ biz: 'F1', sell: SELL, link: T1, ...more });
  const first = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [F1()] }));
  const second = confirm(run({ channels: SELL_ONLY, orders: [order({ biz: 'P5', no: 'N5', sell: ['USD', 7] })], flows: [F1({ type: 'FX-buy' })], batches: [first] }));
  const third = run({ channels: SELL_ONLY, orders: [P0], flows: [F1()], batches: [second, first] });
  assert.deepEqual(gapsOf(third), ['P0 sell taken', 'F1 prior-batch']);
  assert.match(noteOf(flowGaps(third), 'F1'), /已经配给平盘单 N1（主对账ID N1）。平盘单 N1 这次不在/);
});

test('调拨单的付款中间有一次不能配、收款后到：两边都只配给以前那张', () => {
  const out = (more = {}) => flow({ biz: 'F-out', sell: SELL, link: T1, ...more });
  const first = confirm(run({ orders: [P1], flows: [out()] }));
  const second = confirm(run({ orders: [P1], flows: [out({ type: 'FX-buy' })], batches: [first] }));
  const third = run({ orders: [P0, P1], flows: [out(), flow({ biz: 'F-in', buy: BUY, link: T1 })], batches: [second, first] });
  assert.deepEqual(sourcesOf(third), ['P1 sell F-out prior', 'P1 buy F-in date']);
});

test('后来的批次里另有结论的：先前那一组不再沿用，写明是谁另有结论', async () => {
  const sub = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], link: T1, recon: 'R1', merged: true, ...more });
  const F9 = flow({ biz: 'F9', sell: SELL, link: gateway('T9', SELL, BUY) });
  const first = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [sub('F1', 40), sub('F2', 60)] }));
  // 第二次 F2 不在，人工把 P1 归给了 F9。
  const second = await adjustMatching(run({ channels: SELL_ONLY, orders: [P1], flows: [sub('F1', 40, { partial: true }), F9], batches: [first] }), [P('P1', 'M9'), F('F9', 'M9')]);
  const third = run({ channels: SELL_ONLY, orders: [P1], flows: [sub('F1', 40), sub('F2', 60), F9], batches: [confirm(second), first] });
  assert.deepEqual([sourcesOf(third), gapsOf(third)], [['P1 sell F9 prior-manual'], ['F1 prior-batch', 'F2 prior-batch']]);
  assert.match(noteOf(flowGaps(third), 'F2'), /已经配给平盘单 N1（主对账ID N1）。平盘单 N1 在后来的批次里另有结论$/);
});

test('配好以后一方更正过、另一方恰好不在，又确认过一次：更早那次整组不再算，对得上的照常配', () => {
  const O1 = (sell, buy) => order({ biz: 'P1', no: 'N1', sell: ['USD', sell], buy: ['HKD', buy] });
  const paid = (biz, sell, buy, more) => flow({ biz, sell: ['USD', sell], link: gateway('T1', ['USD', sell], ['HKD', buy]), ...more });
  const next = (orders, flows, batches) => run({ channels: SELL_ONLY, orders: [...orders, order({ biz: 'PX', no: 'NX', sell: ['USD', 5] })], flows, batches });
  const first = confirm(next([O1(100, 780)], [paid('F1', 100, 780)], []));
  const cases = {
    '平盘单先更正，流水后来跟着更正': [[[O1(100, 800)], []], [[O1(100, 800)], [paid('F1', 100, 800)]], ['P1 sell F1 date']],
    '流水先更正，平盘单后来跟着更正': [[[], [paid('F1', 101, 780)]], [[O1(101, 780)], [paid('F1', 101, 780)]], ['P1 sell F1 date']],
    '平盘单误改过，又改了回来': [[[O1(100, 800)], []], [[O1(100, 780)], [paid('F1', 100, 780)]], ['P1 sell F1 date']],
    '流水误改过，又改了回来': [[[], [paid('F1', 101, 780)]], [[O1(100, 780)], [paid('F1', 100, 780)]], ['P1 sell F1 date']],
    '原来那一行一直不在，来的是同一张网关单的另一行：不算重复': [[[O1(100, 800)], []], [[O1(100, 800)], [paid('F2', 100, 800, { bill: '12-11' })]], ['P1 sell F2 date']]
  };
  for (const [name, [middle, last, pairs]] of Object.entries(cases)) {
    const second = confirm(next(...middle, [first]));
    const result = next(...last, [second, first]);
    assert.deepEqual(sourcesOf(result), pairs, name);
    assert.deepEqual(sourcesOf(next(...last, [confirm(result), second, first])), pairs.map((text) => text.replace('date', 'prior')), `${name}，再跑一次`);
  }
  // 流水回来了、网关单没有跟着更正：对不上，写明那一组为什么不再算。
  const back = next([O1(100, 800)], [paid('F1', 100, 780)], [confirm(next([O1(100, 800)], [], [first])), first]);
  assert.deepEqual([sourcesOf(back), flowsOf(back)], [[], ['F1 amount']]);
  assert.match(noteOf(flowGaps(back), 'F1'), /；批次 \S+ 里配过（主对账ID N1），那一组里有行在后来的批次里没有配上，按新的处理$/);
});

test('同一笔资金的另一张平盘单那次在这一边没有配上过：后来的批次里它也没有配上，不影响这一组照旧', () => {
  // 一行收款付 P1、P2 两张单，付款只来了 T1 的，配给了 P2；中间一次只有 P1 和那行收款在。
  const [P2, T2] = [order({ biz: 'P2', no: 'N2' }), gateway('T2', SELL, BUY)];
  const [paid, got] = [flow({ biz: 'F1', sell: SELL, link: T1 }), flow({ biz: 'G1', buy: ['HKD', 1560], link: [T1, T2] })];
  const first = confirm(run({ orders: [P1, P2], flows: [paid, got] }));
  const second = confirm(run({ orders: [P1], flows: [got], batches: [first] }));
  assert.deepEqual(sourcesOf(run({ orders: [P0, P1, P2], flows: [paid, got], batches: [second, first] })), ['P1 buy G1 prior', 'P2 sell F1 prior', 'P2 buy G1 prior']);
});

test('以前配过的一对，两行这次都不参与匹配：其中一行变过的，那次用掉的网关单不再算用掉；没有变的照旧算', () => {
  const channels = [{ channel: 'FX-A', method: '银行账单类-逐笔核对' }, { channel: 'FX-D', method: '汇总轧差核对' }];
  const first = confirm(run({ channels, orders: [P1], flows: [flow({ biz: 'F1', sell: SELL, link: T1 })] }));
  // 付款 F1 这次不在，同一张调拨单的收款到了。
  const next = (P, more) => run({ channels, orders: [P, order({ biz: 'P2', no: 'N2' })], flows: [flow({ biz: 'G1', buy: BUY, link: T1 })], batches: [first], ...more });
  assert.deepEqual(sourcesOf(next(order({ biz: 'P1', no: 'N1', channel: 'FX-D' }))), ['P2 buy G1 date'], 'P1 改到了不核对的渠道');
  const settled = next(P1, { writeoffs: [writeoff({ no: 'N1', key: 'K1', hit: true })] });
  assert.deepEqual([sourcesOf(settled), flowsOf(settled)], [[], ['G1 prior-batch']], 'P1 没有变，只是第①步已经销账');
});

test('以前配过的一组里，这次不参与匹配的那一行在后来的批次里另有结论：配上了别的，整组不再配；更正过、没有配上的，整组按新的处理', async () => {
  const channels = [{ channel: 'FX-A', method: '银行账单类-逐笔核对' }, { channel: 'FX-D', method: '汇总轧差核对' }];
  const pay = (biz, more) => flow({ biz, sell: SELL, link: gateway(biz.replace('F', 'T'), SELL, BUY), ...more });
  const O = (biz, more) => order({ biz, no: biz.replace('P', 'N'), ...more });
  // P1、P2 由人工与 F1、F2 归在一起；后来 P2 又由人工与 F3 归在一起，这次改到不核对的渠道。
  const [one, two] = [{ main: 'W1' }, { main: 'W2' }];
  const group = await adjustMatching(run({ channels, orders: [O('P1', one), O('P2', one)], flows: [pay('F1'), pay('F2')] }), [P('P1', 'W1'), P('P2', 'W1'), F('F1', 'W1'), F('F2', 'W1')]);
  const first = confirm(group);
  const second = confirm(await adjustMatching(run({ channels, orders: [O('P2', two)], flows: [pay('F1'), pay('F2'), pay('F3')], batches: [first] }), [P('P2', 'W2'), F('F3', 'W2')]));
  const third = run({ channels, orders: [O('P1', one), O('P2', { ...two, channel: 'FX-D' })], flows: [pay('F1'), pay('F2'), pay('F3')], batches: [second, first] });
  assert.deepEqual([sourcesOf(third), gapsOf(third).filter((text) => text.endsWith('prior-batch'))], [[], ['P1 sell prior-batch', 'F1 prior-batch', 'F2 prior-batch']]);
  // 平盘单、流水各更正过一次，那次对方不在、没有配上；这次改了回来，却已经在第①步处理掉。
  const start = confirm(run({ channels, orders: [O('P1')], flows: [pay('F1')] }));
  const cases = {
    平盘单: [[[O('P1', { buy: ['HKD', 790] })], []], { orders: [O('P1'), O('P2')], flows: [pay('F1')], writeoffs: [writeoff({ no: 'N1', key: 'K1', hit: true })] }, ['P2 sell F1 date']],
    流水: [[[], [pay('F1', { sell: ['USD', 90] })]], { orders: [O('P1')], flows: [pay('F1'), pay('F9', { link: T1 })], writeoffs: [writeoff({ no: 'W1', key: 'F1', done: true, 订单类型: '渠道账单' })] }, ['P1 sell F9 date']]
  };
  for (const [name, [[orders, flows], input, pairs]] of Object.entries(cases)) {
    const middle = confirm(run({ channels, orders, flows, batches: [start] }));
    assert.deepEqual(sourcesOf(run({ channels, ...input, batches: [middle, start] })), pairs, name);
  }
});

test('以前配过的一行改到不核对的渠道、或只核对付款的渠道：都算渠道变了，按新的处理，对方照常配给别的', () => {
  const channels = [{ channel: 'FX-A', method: '银行账单类-逐笔核对' }, { channel: 'FX-C', method: '换汇下发类-逐笔核对' }, { channel: 'FX-D', method: '汇总轧差核对' }];
  const [paid, got] = [flow({ biz: 'F1', sell: SELL }), (biz, fx = 'FX-A') => flow({ biz, buy: BUY, fx })];
  const first = confirm(run({ channels, orders: [P1], flows: [paid, got('G1')] }));
  const P2 = order({ biz: 'P2', no: 'N2' });
  for (const channel of ['FX-C', 'FX-D']) {
    const moved = run({ channels, orders: [order({ biz: 'P1', no: 'N1', channel }), P2], flows: [paid, got('G1')], batches: [first] });
    assert.deepEqual(sourcesOf(moved), ['P2 sell F1 date', 'P2 buy G1 date'], `平盘单改到 ${channel}`);
    assert.deepEqual(gapsOf(moved), channel === 'FX-C' ? ['P1 sell none'] : [], channel);
    if (channel === 'FX-C') assert.match(noteOf(orderGaps(moved), 'P1'), /；批次 \S+ 里配过（主对账ID N1），这次渠道、方向、币种或金额变了，按新的处理$/);
    const left = run({ channels, orders: [P1], flows: [paid, got('G1', channel), got('G2')], batches: [first] });
    assert.deepEqual([sourcesOf(left), gapsOf(left)], [['P1 sell F1 prior', 'P1 buy G2 date'], []], `收款改到 ${channel}`);
  }
});

test('同一单号有两张内容不同的出账单：第二行流水后到，照常配自己那张；重复来的仍拦住', () => {
  const both = [gateway('OUT-1', SELL, BUY, 'outbound'), gateway('OUT-1', ...HALF, 'outbound')];
  const out = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], link: both, type: 'Outbound&FX', ...more });
  const P2 = order({ biz: 'P2', no: 'N2', sell: HALF[0], buy: HALF[1] });
  const orders = [P1, P2, order({ biz: 'P3', no: 'N3' }), order({ biz: 'P4', no: 'N4', sell: HALF[0], buy: HALF[1] })];
  const batchOf = (flows) => confirm(run({ channels: SELL_ONLY, orders: [P1, P2], flows }));
  const next = (batch, flows) => run({ channels: SELL_ONLY, orders, flows, batches: [batch] });
  const later = next(batchOf([out('F1', 100)]), [out('F1', 100), out('F2', 50)]);
  assert.deepEqual([sourcesOf(later), flowGaps(later)], [['P1 sell F1 prior', 'P2 sell F2 date'], []]);
  // 带手续费的也一样：单号上的金额与含手续费的金额比。只有发生额相等的，头一行就对不上。
  const [Q1, Q2] = [order({ biz: 'Q1', no: 'M1', sell: ['USD', 101] }), order({ biz: 'Q2', no: 'M2', sell: ['USD', 51], buy: HALF[1] })];
  const withFee = (link) => {
    const [F1, F2] = [out('F1', 100, { fee: 1, link }), out('F2', 50, { fee: 1, link })];
    const result = run({ channels: SELL_ONLY, orders: [Q1, Q2], flows: [F1, F2], batches: [confirm(run({ channels: SELL_ONLY, orders: [Q1, Q2], flows: [F1] }))] });
    return [sourcesOf(result), gapsOf(result).filter((text) => text.startsWith('F'))];
  };
  assert.deepEqual(withFee([gateway('OUT-1', ['USD', 101], BUY, 'outbound'), gateway('OUT-1', ['USD', 51], HALF[1], 'outbound')]), [['Q1 sell F1 prior', 'Q2 sell F2 date'], []]);
  assert.deepEqual(withFee(both), [[], ['F1 gateway-mismatch', 'F2 gateway-mismatch']]);

  // 真的重复：又来一行 100；以前一行 150 付了两张，又来一行 50；两张都配过了，又来一行 50。另有同金额的 P3、P4 也不配。
  for (const [name, before, extra, known] of [['同金额再来一行', [out('F1', 100)], out('F1b', 100), 'F1'], ['一行付过两张', [out('F0', 150)], out('F2', 50), 'F0'], ['两张都配过', [out('F1', 100), out('F2', 50)], out('F3', 50), 'F1']]) {
    const result = next(batchOf(before), [...before, extra]);
    assert.deepEqual(gapsOf(result).filter((text) => text.startsWith('F')), [`${extra.biz} repeat`], name);
    assert.match(noteOf(flowGaps(result), extra.biz), new RegExp(`里已经配过银行流水 ${known}，两行是同一张网关单的同一边，可能重复`), name);
  }
  // 流水与网关单的金额本来就不同（一张单对一行流水，不要求相等）：与以前那一行的金额相同，也是重复。
  const odd = (biz, link) => flow({ biz, sell: ['USD', 101], link, recon: `R-${biz}`, type: 'Outbound&FX' });
  const P5 = order({ biz: 'P5', no: 'N5', sell: ['USD', 101] });
  const again = run({ channels: SELL_ONLY, orders: [P5, order({ biz: 'P6', no: 'N6', sell: ['USD', 101], buy: HALF[1] })], flows: [odd('F1', both.slice(0, 1)), odd('F1b', both)], batches: [confirm(run({ channels: SELL_ONLY, orders: [P5], flows: [odd('F1', both.slice(0, 1))] }))] });
  assert.deepEqual([sourcesOf(again), gapsOf(again).filter((text) => text.startsWith('F'))], [['P5 sell F1 prior'], ['F1b repeat']]);
});

test('又来的一行对着几张出账单、有的以前用掉了：先看含手续费的等于哪张，用掉的就是重复，没用掉的照常配；一张都不等才看发生额；与用掉它的那一笔流水，两种金额都看', () => {
  const [G300, G101, G100, G90] = [300, 101, 100, 90].map((amount) => gateway(`T${amount}`, ['USD', amount], BUY, 'outbound'));
  const out = (biz, amount, fee, link) => flow({ biz, sell: ['USD', amount], fee, link, recon: `R-${biz}`, type: 'Outbound&FX' });
  const [Q1, Q2, Q3] = ['Q1', 'Q2', 'Q3'].map((biz) => (amount) => order({ biz, no: `N-${biz}`, sell: ['USD', amount] }));
  const cases = {
    '含手续费的等于用掉的那张，发生额等于没用掉的那张': [Q1(101), out('F1', 101, null, G101), out('F2', 100, 1, [G101, G100]), [Q2(101), Q3(100)], ['F2 repeat']],
    '含手续费的等于没用掉的那张，发生额等于用掉的那张': [Q1(100), out('F1', 100, null, G100), out('F2', 100, 1, [G101, G100]), [Q2(101), Q3(100)], []],
    '含手续费的都不等，发生额等于用掉的那张': [Q1(97), out('F1', 97, null, G100), out('F2', 100, 5, [G100, G90]), [Q2(105), Q3(100)], ['F2 repeat']],
    '与哪张网关单都不等，发生额与用掉它的那一笔相同': [Q1(100), out('F1', 99, 1, G100), out('F2', 99, 2, [G100, G300]), [Q2(101)], ['F2 repeat']],
    '与哪张网关单都不等，加上手续费与用掉它的那一笔相同': [Q1(95), out('F1', 95, null, G100), out('F2', 93, 2, [G100, G300]), [Q2(95)], ['F2 repeat']]
  };
  for (const [name, [mine, first, extra, others, gaps]] of Object.entries(cases)) {
    const batch = confirm(run({ channels: SELL_ONLY, orders: [mine], flows: [first] }));
    const result = run({ channels: SELL_ONLY, orders: [mine, ...others], flows: [first, extra], batches: [batch] });
    assert.deepEqual([sourcesOf(result), flowsOf(result)], [['Q1 sell F1 prior', ...(gaps.length ? [] : ['Q2 sell F2 date'])], gaps], name);
  }
});

test('一行付款对着两张调拨单、收款后到：配给以前那两张；其中一张不在，整组都不配', () => {
  const T2 = gateway('T2', ...HALF);
  const P2 = order({ biz: 'P2', no: 'N2', sell: HALF[0], buy: HALF[1] });
  const P9 = order({ biz: 'P9', no: 'N9', sell: HALF[0], buy: HALF[1], settle: '12-12' }); // 交割日离收款更近
  const out = flow({ biz: 'F-out', sell: ['USD', 150], link: [T1, T2] });
  const into = flow({ biz: 'F-in', buy: ['HKD', 1170], link: [T1, T2], bill: '12-12' });
  const batch = confirm(run({ orders: [P1, P2], flows: [out] }));
  const both = run({ orders: [P1, P2, P9], flows: [out, into], batches: [batch] });
  assert.deepEqual(sourcesOf(both), ['P1 sell F-out prior', 'P1 buy F-in date', 'P2 sell F-out prior', 'P2 buy F-in date']);
  const without = run({ orders: [P1, P9], flows: [out, into], batches: [batch] });
  assert.deepEqual([matchedRows(without), gapsOf(without).filter((text) => text.startsWith('F'))], [[], ['F-in prior-batch', 'F-out prior-batch']]);
  assert.match(noteOf(flowGaps(without), 'F-in'), /T1、T2 共用流水，要整组都配上：调拨单 T2 的卖出在批次 \S+ 里已经配给平盘单 N2，这次不在/);
  assert.match(noteOf(orderGaps(without), 'P9', 'sell'), /^网关单 T\d 的币种金额相同，但它的流水 F-out 在批次 \S+ 里已经配给平盘单 N1、N2/);
});

test('调拨单的付款以前由人工归给了两张平盘单：收款到了，分不出配给哪张，写明不止一张', async () => {
  const orders = [order({ biz: 'P1', no: 'N1', sell: ['USD', 60], buy: ['HKD', 468] }), order({ biz: 'P2', no: 'N2', sell: ['USD', 40], buy: ['HKD', 312] })];
  const out = flow({ biz: 'F-out', sell: SELL, link: T1 });
  const batch = confirm(await adjustMatching(run({ orders, flows: [out] }), [P('P1', 'M1'), P('P2', 'M1'), F('F-out', 'M1')]));
  const result = run({ orders, flows: [out, flow({ biz: 'F-in', buy: BUY, link: T1 })], batches: [batch] });
  assert.deepEqual([sourcesOf(result), gapsOf(result)], [['P1 sell F-out prior-manual', 'P2 sell F-out prior-manual'], ['P1 buy none', 'P2 buy none', 'F-in prior-batch']]);
  assert.match(noteOf(flowGaps(result), 'F-in'), /调拨单 T1 的卖出在批次 \S+ 里已经配给平盘单 N1、N2，不止一张，分不出该配给哪张/);

  // 有一行说得准是 T1 的，就按那一行；对着两张调拨单、由人工归给 P2 的那一行，说不准是哪张的，不算。
  const [Q1, Q2] = [order({ biz: 'Q1', no: 'M1' }), order({ biz: 'Q2', no: 'M2', sell: HALF[0], buy: HALF[1] })];
  const sure = [flow({ biz: 'S1', sell: SELL, link: T1 }), flow({ biz: 'S2', sell: ['USD', 51], link: [T1, gateway('T2', ...HALF)] })];
  const grouped = await adjustMatching(run({ orders: [Q1, Q2], flows: sure }), [P('Q2', 'Z'), F('S2', 'Z')]);
  assert.deepEqual(sourcesOf(grouped), ['Q1 sell S1 date', 'Q2 sell S2 manual']);
  const next = run({ orders: [Q1, Q2], flows: [...sure, flow({ biz: 'F-in', buy: BUY, link: T1 })], batches: [confirm(grouped)] });
  assert.deepEqual(sourcesOf(next), ['Q1 sell S1 prior', 'Q1 buy F-in date', 'Q2 sell S2 prior-manual']);
});

test('两个以前的批次里都有同一笔，这次换了 BizId 再来：只提示一次可能重复，不配给别的', () => {
  const F1 = flow({ biz: 'F1', sell: SELL, link: T1 });
  const first = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [F1] }));
  const second = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [F1], batches: [first] }));
  const result = run({ channels: SELL_ONLY, orders: [P0], flows: [flow({ biz: 'F1-again', sell: SELL, link: T1 })], batches: [second, first] });
  assert.deepEqual(gapsOf(result), ['P0 sell none', 'F1-again repeat']);
  assert.match(noteOf(flowGaps(result), 'F1-again'), new RegExp(`批次 ${second.batchNo} 里已经配过银行流水 F1`));
  // 没有网关单的，看 ReconciliationId、银行渠道、币种与发生额。
  const plain = (biz, more = {}) => flow({ biz, sell: SELL, recon: 'R9', ...more });
  const old = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [plain('F5')] }));
  const again = run({ channels: SELL_ONLY, orders: [P0], flows: [plain('F6'), plain('F7', { bank: 'CITI-AU' })], batches: [old] });
  assert.deepEqual([sourcesOf(again), gapsOf(again)], [['P0 sell F7 date'], ['F6 repeat']], '银行渠道不同的不算');
  assert.match(noteOf(flowGaps(again), 'F6'), /已经配过银行流水 F5，两行的 ReconciliationId、方向、币种、发生额都相同，可能重复/);
});

test('原主对账ID 指着自己就不能自动配的流水、平盘单：以前配好的不放开', () => {
  const main = 'M';
  const flows = [flow({ biz: 'F1', sell: SELL, link: T1 }), flow({ biz: 'F2', sell: SELL, link: gateway('T2', SELL, BUY), main, type: 'FX-buy' })];
  const batch = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: flows.slice(0, 1) }));
  // P1 这次写上了 M，写着 M 的 F2 却不能自动配。
  const result = run({ channels: SELL_ONLY, orders: [order({ biz: 'P1', no: 'N1', main })], flows, batches: [batch] });
  assert.deepEqual([sourcesOf(result), gapsOf(result)], [['P1 sell F1 prior'], ['F2 type-direction']]);
  // 反过来：F1 这次写上了 M，写着 M 的平盘单却只处理了一部分。
  const other = order({ biz: 'P2', no: 'N2', main });
  const back = run({ channels: SELL_ONLY, orders: [P1, other], flows: [flow({ biz: 'F1', sell: SELL, link: T1, main })], writeoffs: [writeoff({ no: 'N2', key: 'K1' }), writeoff({ no: 'N2', key: 'K2', done: true })], batches: [batch] });
  assert.deepEqual([sourcesOf(back), gapsOf(back)], [['P1 sell F1 prior'], ['P2 sell partly-written-off']]);
  // 两头都能配的才放开。
  assert.deepEqual(sourcesOf(run({ channels: SELL_ONLY, orders: [P1, other], flows: [flow({ biz: 'F1', sell: SELL, link: T1, main })], batches: [batch] })), ['P2 sell F1 origin']);
});

test('以前取消过的配对：主对账ID 只是碰巧相同、没有由人工归在一起的，仍算取消过', async () => {
  // 主对账ID 取业务部门：两张单写的都是 D。
  const config = { general: { mainId: { source: 'order', field: '业务部门' } } };
  const orders = ['P1', 'P2'].map((biz) => order({ biz, no: biz.replace('P', 'N'), 业务部门: 'D' }));
  const flows = ['F1', 'F2'].map((biz) => flow({ biz, sell: SELL, link: gateway(biz.replace('F', 'T'), SELL, BUY) }));
  const vetoesOf = ({ query }) => query('SELECT order_biz AS "order", flow_biz AS flow FROM vetoes WHERE active = 1 ORDER BY 1, 2').map((row) => `${row.order} ${row.flow}`);
  const batch = confirm(await adjustMatching(run({ channels: SELL_ONLY, config, orders: orders.slice(0, 1), flows: flows.slice(0, 1) }), [P('P1'), F('F1')]));
  // 取消过的不再配成一对：P1、F1 各配别的，四行写的都是 D。
  const next = run({ channels: SELL_ONLY, config, orders, flows, batches: [batch] });
  assert.deepEqual([sourcesOf(next), matchedRows(next).map(({ id }) => id)], [['P1 sell F2 date', 'P2 sell F1 date'], ['D', 'D']]);
  assert.deepEqual(vetoesOf(await adjustMatching(next, [])), ['P1 F1']);
  // P1 由人工归给了 F2，与 F1 不相干。
  assert.deepEqual(vetoesOf(await adjustMatching(next, [P('P1', 'X'), F('F2', 'X')])), ['P1 F1']);
  assert.deepEqual(vetoesOf(await adjustMatching(next, [P('P1', 'X'), F('F1', 'X'), P('P2', 'Y'), F('F2', 'Y')])).filter((text) => text.startsWith('P1')), ['P1 F2'], '由人工归在一起的，不再算取消');
});

test('以前取消过的配对：只有这次重算过的那一组真把它们归在一起，才不再算取消；两个批次里的人工组碰巧同一个主对账ID 的不算', async () => {
  const pay = (biz, amount = 100) => flow({ biz, sell: ['USD', amount] });
  const N = (n, amount = 100) => order({ biz: `P${n}`, no: `N${n}`, sell: ['USD', amount] });
  const deal = (orders, flows, batches = []) => run({ channels: SELL_ONLY, orders, flows, batches });
  const vetoesOf = ({ query }) => query('SELECT order_biz AS "order", flow_biz AS flow FROM vetoes WHERE active = 1 ORDER BY 1, 2').map((row) => `${row.order} ${row.flow}`);
  // P1–F1 先取消；以后 P1 归给 F2、P2 归给 F1，两组都由人工填成 X。
  const batches = [confirm(await adjustMatching(deal([N(1)], [pay('F1')]), [P('P1'), F('F1')]))];
  batches.unshift(confirm(await adjustMatching(deal([N(1)], [pay('F2')], batches), [P('P1', 'X'), F('F2', 'X')])));
  batches.unshift(confirm(await adjustMatching(deal([N(2)], [pay('F1')], batches), [P('P2', 'X'), F('F1', 'X')])));
  const both = deal([N(1), N(2), N(3)], [pay('F1'), pay('F2'), pay('F3')], batches);
  assert.deepEqual(matchedRows(both).map((row) => `${row.order} ${row.flow} ${row.source} ${row.id}`), ['P1 F2 prior-manual X', 'P2 F1 prior-manual X', 'P3 F3 date N3']);
  // 回导只动 P3 那一组：P1–F1 仍算取消过，金额一起更正以后也不自动配成一对。
  const elsewhere = await adjustMatching(both, [P('P3', 'Z'), F('F3', 'Z')]);
  assert.deepEqual([elsewhere.outcome.status, vetoesOf(elsewhere)], ['success', ['P1 F1']]);
  const later = deal([N(1, 101)], [pay('F1', 101)], [confirm(elsewhere), ...batches]);
  assert.deepEqual([sourcesOf(later), gapsOf(later)], [[], ['P1 sell manual-cancel', 'F1 manual-cancel']]);
  // 这次由人工把四行归成一组的，才算不再取消。
  assert.deepEqual(vetoesOf(await adjustMatching(both, [P('P1', 'Y'), P('P2', 'Y'), F('F1', 'Y'), F('F2', 'Y')])), []);
});

test('以前取消过的配对：本来就写着同一个主对账ID、只是别的行改动跟着重算的，仍算取消过；这一对里有一行这次才改成这个值的，才不再算', async () => {
  const vetoesOf = ({ query }) => query('SELECT order_biz AS "order", flow_biz AS flow FROM vetoes WHERE active = 1 ORDER BY 1, 2').map((row) => `${row.order} ${row.flow}`);
  const [N, pay] = [(biz, no, amount = 100) => order({ biz, no, sell: ['USD', amount] }), (biz, amount = 100, more = {}) => flow({ biz, sell: ['USD', amount], ...more })];
  const deal = (orders, flows, batches = []) => run({ channels: SELL_ONLY, orders, flows, batches });
  const first = confirm(await adjustMatching(deal([N('P1', 'N1')], [pay('F1')]), [P('P1'), F('F1')]));
  // P1、P2、P3 的业务订单号相同，自动配出来的三对写着同一个主对账ID。只取消 P3–F3，其余四行跟着重算。
  const flows = [pay('F1'), pay('F2', 100, { bill: '12-13' }), pay('F3', 50)];
  const next = deal([N('P1', 'N1'), N('P2', 'N1'), N('P3', 'N1', 50)], flows, [first]);
  assert.deepEqual([sourcesOf(next), vetoesOf(next)], [['P1 sell F2 date', 'P2 sell F1 date', 'P3 sell F3 date'], ['P1 F1']]);
  const cancelled = await adjustMatching(next, [P('P3'), F('F3')]);
  assert.deepEqual([cancelled.outcome.status, new Set(matchedRows(cancelled).map(({ id }) => id)), vetoesOf(cancelled)], ['success', new Set(['N1']), ['P1 F1', 'P3 F3']]);
  // P2 的金额更正以后，P1 又要重新配：不会配回取消过的 F1，尽管它的日期更近。
  const later = deal([N('P1', 'N1'), N('P2', 'N1', 200), N('P3', 'N1', 50)], flows, [confirm(cancelled), first]);
  assert.deepEqual([sourcesOf(later), flowsOf(later)], [['P1 sell F2 date'], ['F1 taken', 'F3 manual-cancel']]);
  // P1–F2、P2–F1 是以前两次人工归的，都填了 X；P3 的业务订单号碰巧也是 X。
  const olds = [first];
  olds.unshift(confirm(await adjustMatching(deal([N('P1', 'N1')], [pay('F2')], olds), [P('P1', 'X'), F('F2', 'X')])));
  olds.unshift(confirm(await adjustMatching(deal([N('P2', 'N2')], [pay('F1')], olds), [P('P2', 'X'), F('F1', 'X')])));
  const both = deal([N('P1', 'N1'), N('P2', 'N2'), N('P3', 'X', 50)], flows, olds);
  assert.deepEqual(matchedRows(both).map((row) => `${row.order} ${row.flow} ${row.source} ${row.id}`), ['P1 F2 prior-manual X', 'P2 F1 prior-manual X', 'P3 F3 date X']);
  const dropped = await adjustMatching(both, [P('P3'), F('F3')]);
  assert.deepEqual([dropped.outcome.status, vetoesOf(dropped)], ['success', ['P1 F1', 'P3 F3']]);
  const fixed = deal([N('P1', 'N1', 101)], [pay('F1', 101)], [confirm(dropped), ...olds]);
  assert.deepEqual([sourcesOf(fixed), gapsOf(fixed)], [[], ['P1 sell manual-cancel', 'F1 manual-cancel']]);
  // 只把其中一行改成对方的主对账ID，也是归到了一起。
  const apart = deal([N('P1', 'N1'), N('P2', 'N2')], flows.slice(0, 2), [first]);
  assert.deepEqual([sourcesOf(apart), vetoesOf(apart)], [['P1 sell F2 date', 'P2 sell F1 date'], ['P1 F1']]);
  for (const [row, still] of [[F('F1', 'N1'), 'P2 F1'], [P('P1', 'N2'), 'P1 F2']]) assert.deepEqual(vetoesOf(await adjustMatching(apart, [row])), [still]);
});

test('调拨单的收款在两个批次里各配过一张平盘单：后到的付款不配，写明各在哪个批次', async () => {
  const P2 = order({ biz: 'P2', no: 'N2' });
  const into = (biz) => flow({ biz, buy: BUY, link: T1 });
  const first = confirm(run({ orders: [P1], flows: [into('G1')] }));
  const second = confirm(await adjustMatching(run({ orders: [P2], flows: [into('G2')], batches: [first] }), [P('P2', 'MAN'), F('G2', 'MAN')]));
  const result = run({ orders: [P1, P2], flows: [into('G1'), into('G2'), flow({ biz: 'F1', sell: SELL, link: T1 })], batches: [second, first] });
  const text = `调拨单 T1 的买入在批次 ${first.batchNo} 里已经配给平盘单 N1，在批次 ${second.batchNo} 里已经配给平盘单 N2，不止一张，分不出该配给哪张`;
  assert.deepEqual([noteOf(flowGaps(result), 'F1'), ...['P1', 'P2'].map((biz) => noteOf(orderGaps(result), biz, 'sell'))], [text, ...Array(2).fill(`流水 F1 的币种金额相同，但${text}`)]);
  // 同一张调拨单另有一行手续费认不出的，接在后面；别的调拨单的不写。
  const bad = (biz, no) => flow({ biz, sell: SELL, link: gateway(no, SELL, BUY), fee: 'bad' });
  const more = run({ orders: [P1, P2], flows: [into('G1'), into('G2'), flow({ biz: 'F1', sell: SELL, link: T1 }), bad('F2', 'T1'), bad('F3', 'T9')], batches: [second, first] });
  assert.equal(noteOf(orderGaps(more), 'P1', 'sell'), `流水 F1 的币种金额相同，但${text}；币种金额相同的有流水 F2，不能自动配：手续费认不出`);
});

test('字段规则用「包含于」：以前批次已经配好的流水，它写的单号仍算数，更短的单号不会跟着指到那张单', () => {
  const config = { general: { rules: [{ side: 'sell', enabled: true, conditions: [{ field: 'CustomerRef', operator: '包含于', orderField: '备注' }] }] } };
  const [twelve, paidTwelve] = [order({ biz: 'P12', no: 'N12', 备注: '付 SO-12' }), flow({ biz: 'F12', sell: SELL, link: gateway('T12', SELL, BUY), CustomerRef: 'SO-12' })];
  const first = run({ channels: SELL_ONLY, config, orders: [twelve], flows: [paidTwelve] });
  assert.deepEqual(sourcesOf(first), ['P12 sell F12 rule']);
  // F1 晚两天：只指到 P1 一张的才算精准。
  const again = run({ channels: SELL_ONLY, config, orders: [order({ biz: 'P1', no: 'N1', 备注: '付 SO-1' }), twelve], flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY), bill: '12-12', CustomerRef: 'SO-1' }), paidTwelve],
    batches: [confirm(first)] });
  assert.deepEqual(matchedRows(again).map((row) => [row.order, row.flow, row.hit, row.source]), [['P1', 'F1', 'exact', 'rule'], ['P12', 'F12', 'exact', 'prior']]);
});

test('字段规则指到几张单的：以前批次已经配好的流水照样算指着，缺的那一笔不会在重跑时按日期配给没写单号的流水', () => {
  const config = { general: { rules: [{ side: 'sell', enabled: true, conditions: [{ field: 'CustomerRef', operator: '等于', orderField: '备注' }] }] } };
  const orders = [order({ biz: 'P1', no: 'N1', 备注: 'R1' }), order({ biz: 'P2', no: 'N2', 备注: 'R1' })];
  // F1 写着 R1，两张单都是它指到的；F9 没有写，是别的单多付的一笔。
  const [F1, F9] = [flow({ biz: 'F1', sell: SELL, link: T1, CustomerRef: 'R1' }), flow({ biz: 'F9', sell: SELL, link: gateway('T9', SELL, BUY) })];
  const input = { channels: SELL_ONLY, config, orders, flows: [F1, F9] };
  const first = run(input);
  assert.deepEqual([sourcesOf(first), gapsOf(first)], [['P1 sell F1 rule'], ['P2 sell rule-failed', 'F9 taken']]);
  const taken = '字段规则第 1 组有流水 F1 指到它：流水 F1 已经配给平盘单 N1';
  assert.equal(noteOf(orderGaps(first), 'P2', 'sell'), taken);
  const batches = [confirm(first)];
  const next = (more) => run({ ...input, ...more, batches });
  // 原样再跑：结论、说明都与第一次相同。
  const again = next({});
  assert.deepEqual([sourcesOf(again), gapsOf(again), noteOf(orderGaps(again), 'P2', 'sell')], [['P1 sell F1 prior'], gapsOf(first), taken]);
  // 那张单这次不在：流水不再配，照样算指着另一张。
  const absent = next({ orders: [orders[1]] });
  assert.deepEqual([matchedRows(absent), gapsOf(absent)], [[], ['P2 sell rule-failed', 'F1 prior-batch', 'F9 taken']]);
  assert.match(noteOf(orderGaps(absent), 'P2', 'sell'), /^字段规则第 1 组有流水 F1 指到它：流水 F1 在批次 2026-12v\d+ 里已经配给平盘单 N1（主对账ID N1）。平盘单 N1 这次不在$/);
  // 写着单号的流水这次不在，就没有规则指着，按日期配。
  assert.deepEqual(sourcesOf(next({ flows: [F9] })), ['P2 sell F9 date']);
});

test('重跑时调拨单只有一边变了：另一边照旧，变了的这一边不配给别的单；原主对账ID 指到新单的，两边一起换过去', () => {
  const out = (more = {}) => flow({ biz: 'F1', sell: SELL, link: T1, ...more });
  const into = (more = {}) => flow({ biz: 'F2', buy: BUY, link: T1, ...more });
  const first = confirm(run({ orders: [P1], flows: [out(), into()] }));
  // 收款多了 1 元手续费，正好是新来的 P2 的四个值。
  const second = run({ orders: [P1, order({ biz: 'P2', no: 'N2', buy: ['HKD', 781] })], flows: [out(), into({ fee: 1 })], batches: [first] });
  assert.deepEqual([sourcesOf(second), gapsOf(second).filter((text) => /^P1|^F/.test(text))], [['P1 sell F1 prior'], ['P1 buy fee', 'F2 fee']]);
  assert.match(noteOf(flowGaps(second), 'F2'), /调拨单 T1 的卖出在批次 \S+ 里已经配给平盘单 N1。平盘单 N1 的买入是 HKD 780，与流水 HKD 781 不同/);
  assert.match(noteOf(orderGaps(second), 'P2', 'buy'), /流水 F2 的币种金额相同，但调拨单 T1 的卖出在批次 \S+ 里已经配给平盘单 N1$/);

  // 收款的原主对账ID 写成了新单的：付款跟着放开，两边都配给新单。
  const main = 'M';
  const moved = order({ biz: 'P3', no: 'N3', main });
  assert.deepEqual(sourcesOf(run({ orders: [P1, moved], flows: [out(), into({ main })], batches: [first] })), ['P3 sell F1 origin', 'P3 buy F2 origin']);
  // 付款写着的是 P1 的主对账ID：两边指着两张单，不算指到新单，照旧沿用。
  const kept = run({ orders: [order({ biz: 'P1', no: 'N1', main: 'N1' }), moved], flows: [out({ main: 'N1' }), into({ main })], batches: [first] });
  assert.deepEqual(sourcesOf(kept), ['P1 sell F1 origin', 'P1 buy F2 prior']);
  // 付款、收款分两个批次才配齐的，一样一起放开。
  const later = confirm(run({ orders: [P1], flows: [into()], batches: [confirm(run({ orders: [P1], flows: [out()] }))] }));
  assert.deepEqual(sourcesOf(run({ orders: [P1, moved], flows: [out(), into({ main })], batches: [later, first] })), ['P3 sell F1 origin', 'P3 buy F2 origin']);
});

test('调拨单的付款与平盘单写着同一个原主对账ID，又来一行也写着它的收款：原来的收款没写的照旧，写着别的才换', () => {
  const main = 'M';
  const orders = [order({ biz: 'P1', no: 'N1', main })];
  const extra = flow({ biz: 'X', buy: BUY, main });
  const next = (more) => {
    const flows = [flow({ biz: 'F1', sell: SELL, link: T1, main }), flow({ biz: 'F2', buy: BUY, link: T1, ...more })];
    const result = run({ orders, flows: [...flows, extra], batches: [confirm(run({ orders, flows }))] });
    return [sourcesOf(result), gapsOf(result)];
  };
  assert.deepEqual(next({}), [['P1 sell F1 origin', 'P1 buy F2 prior'], ['X taken']]);
  assert.deepEqual(sourcesOf(run({ orders, flows: [flow({ biz: 'F1', sell: SELL, link: T1, main }), flow({ biz: 'F2', buy: BUY, link: T1 }), extra] })), ['P1 sell F1 origin', 'P1 buy F2 origin'], '不带以前的批次也是这样配');
  assert.deepEqual(next({ main: 'Q' }), [['P1 sell F1 prior', 'P1 buy X origin'], ['F2 taken']]);
});

test('两张调拨单共用一行收款，只有一张的付款改写了原主对账ID：整组按它配不上，两张都照旧', () => {
  const [A, B] = ['A', 'B'].map((no) => gateway(no, SELL, BUY));
  const orders = [order({ biz: 'P1', no: 'N1', settle: '12-01' }), order({ biz: 'P2', no: 'N2', settle: '12-02' })];
  const paid = (more = {}) => [flow({ biz: 'FA', sell: SELL, link: A, bill: '12-02', ...more }), flow({ biz: 'FB', sell: SELL, link: B, bill: '12-01' })];
  const into = flow({ biz: 'F', buy: ['HKD', 1560], link: [A, B] });
  // 付款先配好；共用的收款来的那次，两笔付款都不在。
  const first = confirm(run({ orders, flows: paid() }));
  const second = confirm(run({ orders, flows: [into], batches: [first] }));
  // A 的付款写成了新单的原主对账ID，新来的两张日期都更近。
  const result = run({ orders: [...orders, order({ biz: 'P3', no: 'N3', main: 'M' }), order({ biz: 'P4', no: 'N4' })], flows: [...paid({ main: 'M' }), into], batches: [second, first] });
  assert.deepEqual(sourcesOf(result), ['P1 sell FB prior', 'P1 buy F prior', 'P2 sell FA prior', 'P2 buy F prior']);
  // 反过来：以前配过的平盘单写着 M，新来的付款也写着 M，可那张调拨单与别的共用一行收款。
  const paid1 = flow({ biz: 'F1', sell: SELL });
  const batch = confirm(run({ orders: [P1], flows: [paid1] }));
  const marked = [order({ biz: 'P1', no: 'N1', main: 'M' }), order({ biz: 'P2', no: 'N2', settle: '12-02' }), order({ biz: 'P3', no: 'N3', settle: '12-01' })];
  assert.deepEqual(sourcesOf(run({ orders: marked, flows: [paid1, ...paid({ main: 'M' }), into], batches: [batch] })),
    ['P1 sell F1 prior', 'P2 sell FA date', 'P2 buy F date', 'P3 sell FB date', 'P3 buy F date']);
});

test('合并账单按整笔认重复：以前几行合起来配过，又来一行等于合计的；以前是一行，这次拆成几行的；同一笔又多出几行的', () => {
  const sub = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], recon: 'R', merged: true, ...more });
  const whole = (biz, more = {}) => flow({ biz, sell: SELL, recon: 'R', ...more });
  const P2 = order({ biz: 'P2', no: 'N2' });
  const subs = [sub('F1', 40), sub('F2', 60)];
  const next = (before, flows) => { const result = run({ channels: SELL_ONLY, orders: [P1, P2], flows, batches: [confirm(run({ channels: SELL_ONLY, orders: [P1], flows: before }))] }); return [sourcesOf(result), gapsOf(result), flowGaps(result)]; };
  const [pairs, gaps, notes] = next(subs, [...subs, whole('F3')]);
  assert.deepEqual([pairs, gaps], [['P1 sell F1 prior', 'P1 sell F2 prior'], ['P2 sell taken', 'F3 repeat']]);
  assert.match(noteOf(notes, 'F3'), /批次 \S+ 里已经配过银行流水 F1、F2（合并账单），它的 ReconciliationId、方向、币种、发生额合计都相同，可能重复/);
  // 那几行这次不在，一样算。
  assert.deepEqual(next(subs, [whole('F3')])[1].filter((text) => text.startsWith('F')), ['F3 repeat']);
  // 反过来：以前配的是一行，这次来的几行合起来与它相同。
  const [back, backGaps] = next([whole('F3')], [whole('F3'), ...subs]);
  assert.deepEqual([back, backGaps], [['P1 sell F3 prior'], ['P2 sell taken', 'F1 repeat', 'F2 repeat']]);
  // 换了一批 BizId 再来一遍，合计相同。
  assert.deepEqual(next(subs, [...subs, sub('G1', 30), sub('G2', 70)])[1].filter((text) => text.startsWith('G')), ['G1 repeat', 'G2 repeat']);
  assert.deepEqual(next(subs, [sub('G1', 30), sub('G2', 70)])[1].filter((text) => text.startsWith('G')), ['G1 repeat', 'G2 repeat']);
  // 又多出一行，正好等于 P2：这一笔以前已经配过，不能单独配。
  const extra = next(subs, [sub('F5', 100)]);
  assert.deepEqual(extra[1].filter((text) => text.startsWith('F')), ['F5 repeat']);
  const more = next(subs, [sub('F5', 100), sub('F6', 5)]);
  assert.deepEqual([more[0], more[1].filter((text) => text.startsWith('F'))], [[], ['F5 merged-incomplete', 'F6 merged-incomplete']]);
  assert.match(noteOf(more[2], 'F5'), /同一笔合并账单的 F1、F2 在批次 \S+ 里已经配过，这次来的几行合计 105，与那次的 100 不同/);
  // 合计不同的一行是另一笔，照常配；银行渠道不同的也一样。
  assert.deepEqual(next(subs, [...subs, whole('F7', { bank: 'CITI-AU' })])[0], ['P1 sell F1 prior', 'P1 sell F2 prior', 'P2 sell F7 date']);
  const half = order({ biz: 'P4', no: 'N4', sell: ['USD', 40] });
  assert.deepEqual(sourcesOf(run({ channels: SELL_ONLY, orders: [P1, half], flows: [...subs, flow({ biz: 'F8', sell: ['USD', 40], recon: 'R' })], batches: [confirm(run({ channels: SELL_ONLY, orders: [P1], flows: subs }))] })),
    ['P1 sell F1 prior', 'P1 sell F2 prior', 'P4 sell F8 date'], '与其中一行子账单的金额相同，不算同一笔');
});

test('同一笔钱来了三次，隔着一笔才连得起来的：分几次到，与一次全到一样只配一张单', () => {
  const [G1, G2] = ['T1', 'T2'].map((no) => gateway(no, SELL, BUY, 'outbound'));
  const P2 = order({ biz: 'P2', no: 'N2' });
  const pay = (biz, recon, link, more = {}) => flow({ biz, sell: SELL, recon, link, ...more });
  const sub = (biz, amount, link, recon = 'R2', more = {}) => flow({ biz, sell: ['USD', amount], recon, merged: true, link, ...more });
  // 金额不是 100 的：对着几张时，照它自己的金额认付的是哪张。
  const [G80, G90, G40, G60] = [80, 90, 40, 60].map((amount) => gateway(`T${amount}`, ['USD', amount], BUY, 'outbound'));
  // 头一笔先到、配给 P1，其余几笔后到，另有一张一样的 P2 空着。
  const next = (first, rest, orders = [P1, P2]) => run({ channels: SELL_ONLY, orders, flows: [first, rest].flat(), batches: [confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [first].flat() }))] });
  const [linked, bare, bill] = [pay('F1', 'R1', G1), pay('F1', 'R1'), [sub('F1a', 40, undefined, 'R1'), sub('F1b', 60, undefined, 'R1')]];
  const cases = {
    'F2 与 F1 同一张网关单，F3 没有网关单、与 F2 同单号': [linked, [pay('F2', 'R2', G1), pay('F3', 'R2')], ['F2 repeat', 'F3 repeat']],
    'F2 是已合并的两行，只有一行对着网关单': [linked, [sub('F2a', 40, G1), sub('F2b', 60), pay('F3', 'R2')], ['F2a repeat', 'F2b merged-incomplete', 'F3 repeat']],
    '没有网关单的是已合并的两行': [linked, [pay('F2', 'R2', G1), sub('F3a', 30), sub('F3b', 70)], ['F2 repeat', 'F3a repeat', 'F3b repeat']],
    '倒过来，F1 没有网关单、与 F2 同单号，F3 与 F2 同一张网关单': [bare, [pay('F2', 'R1', G1), pay('F3', 'R3', G1)], ['F2 repeat', 'F3 repeat']],
    '再隔一行，F4 没有网关单、与 F3 同单号': [bare, [pay('F2', 'R1', G1), pay('F3', 'R3', G1), pay('F4', 'R3')], ['F2 repeat', 'F3 repeat', 'F4 repeat']],
    '倒过来，F1 是已合并的两行': [bill, [pay('F2', 'R1', G1), pay('F3', 'R3', G1)], ['F2 repeat', 'F3 repeat']],
    '倒过来，F2 是已合并的两行，只有一行对着网关单': [bare, [sub('F2a', 40, undefined, 'R1'), sub('F2b', 60, G1, 'R1'), pay('F3', 'R3', G1)], ['F2a repeat', 'F2b repeat', 'F3 repeat']],
    '倒过来，F1、F3 都是已合并的两行': [bill, [pay('F2', 'R1', G1), sub('F3a', 30, G1, 'R3'), sub('F3b', 70, undefined, 'R3')], ['F2 repeat', 'F3a repeat', 'F3b merged-incomplete']],
    '倒过来，中间那一行对着两张，只有一张等于它': [bare, [pay('F2', 'R1', [G1, G90]), pay('F3', 'R3', G1)], ['F2 repeat', 'F3 repeat']],
    '倒过来，F1 是已合并的两行，中间那一行对着两张，只有一张等于它': [bill, [pay('F2', 'R1', [G1, G90]), pay('F3', 'R3', G1)], ['F2 repeat', 'F3 repeat']],
    '倒过来，中间已合并的两行各对着一张，只有一张等于合计': [bare, [sub('F2a', 40, G1, 'R1'), sub('F2b', 60, G90, 'R1'), pay('F3', 'R3', G1)], ['F2a repeat', 'F2b repeat', 'F3 repeat']],
    '倒过来，中间那一行对着两张，都不等于它，F3 是其中一张的': [bare, [pay('F2', 'R1', [G80, G90]), pay('F3', 'R3', G90)], ['F2 repeat', 'F3 repeat']],
    '倒过来，中间那一行对着两张，合起来才等于它': [bare, [pay('F2', 'R1', [G40, G60]), pay('F3', 'R3', G60)], ['F2 repeat', 'F3 repeat']]
  };
  const notes = {};
  for (const [name, [first, rest, gaps]] of Object.entries(cases)) {
    assert.equal(new Set(matchedRows(run({ channels: SELL_ONLY, orders: [P1, P2], flows: [first, rest].flat() })).map((row) => row.order)).size, 1, `${name}：一次全到`);
    const result = next(first, rest);
    assert.deepEqual([sourcesOf(result), gapsOf(result)], [[first].flat().map(({ biz }) => `P1 sell ${biz} prior`), ['P2 sell taken', ...gaps]], name);
    notes[name] = Object.fromEntries(flowGaps(result).map(({ flow: biz, note }) => [biz, note]));
  }
  const noteAt = (name) => notes[Object.keys(notes).find((key) => key.startsWith(name))];
  assert.match(noteAt('F2 与 F1 同一张').F3, /^与流水 F2 是同一笔，F2 对着的网关单以前已经由别的流水用掉（批次 \S+ 的银行流水 F1），可能重复$/);
  assert.match(noteAt('倒过来，F1 没有').F2, /里已经配过银行流水 F1，两行的 ReconciliationId、方向、币种、发生额都相同，可能重复$/);
  assert.match(noteAt('倒过来，F1 没有').F3, /里已经配过银行流水 F1，它与流水 F2 是同一笔，F2 与这一行是同一张网关单的同一边，可能重复$/);
  assert.match(noteAt('再隔一行').F4, /^与流水 F3 是同一笔，F3 对着的网关单以前已经由别的流水用掉（批次 \S+ 的银行流水 F1，它与流水 F2 是同一笔），可能重复$/);
  assert.match(noteAt('倒过来，F1 是已合并').F3, /里已经配过银行流水 F1a、F1b（合并账单），它与流水 F2 是同一笔，F2 与这一行是同一张网关单的同一边，可能重复$/);
  assert.match(noteAt('倒过来，F2 是已合并').F3, /里已经配过银行流水 F1，它与流水 F2b 是同一笔，F2b 与这一行是同一张网关单的同一边，可能重复$/);
  assert.match(noteAt('倒过来，中间已合并的两行各对着').F3, /里已经配过银行流水 F1，它与流水 F2a 是同一笔，F2a 与这一行是同一张网关单的同一边，可能重复$/);

  // 不是同一笔、或说不准的，照常配。
  const wrong = { type: 'FX-buy' }; // 自己就不能自动配
  const others = {
    '中间那一行自己就不能自动配': [linked, [pay('F2', 'R2', G1, wrong), pay('F3', 'R2')], ['F2 type-direction']],
    '银行渠道不同的不是同一笔': [linked, [pay('F2', 'R2', G1), pay('F3', 'R2', undefined, { bank: 'CITI-AU' })], ['F2 repeat']],
    '倒过来，中间那一行自己就不能自动配': [bare, [pay('F2', 'R1', G1, wrong), pay('F3', 'R3', G1)], ['F2 type-direction']],
    '倒过来，中间那一行对着两张，都等于它，说不准 F1 是哪一张': [bare, [pay('F2', 'R1', [G1, G2]), pay('F3', 'R3', G1)], ['F2 repeat']],
    '倒过来，中间已合并的两行各对着一张，都等于合计': [bare, [sub('F2a', 40, G1, 'R1'), sub('F2b', 60, G2, 'R1'), pay('F3', 'R3', G1)], ['F2a repeat', 'F2b repeat']],
    '倒过来，中间那一行对着两张，等于它的是另一张，F3 那张没有用掉': [bare, [pay('F2', 'R1', [G1, G90]), pay('F3', 'R3', G90)], ['F2 repeat']],
    '倒过来，中间已合并的两行有一行不能自动配': [bare, [sub('F2a', 40, G1, 'R1'), sub('F2b', 60, undefined, 'R1', wrong), pay('F3', 'R3', G1)], ['F2a repeat', 'F2b type-direction']],
    '倒过来，中间那一行的金额不同，不是同一笔': [bare, [flow({ biz: 'F2', sell: ['USD', 99], recon: 'R1', link: G1 }), pay('F3', 'R3', G1)], ['F2 repeat']]
  };
  for (const [name, [first, rest, gaps]] of Object.entries(others)) {
    const result = next(first, rest);
    assert.deepEqual([sourcesOf(result), gapsOf(result)], [['P1 sell F1 prior', 'P2 sell F3 date'], gaps], name);
  }
  // 带手续费的，几张合计、恰好一张都只看含手续费的金额；都不等的（发生额等于其中一张也一样）说不准是哪张，几张都算。取不到金额、币种不同的那张当作不等。
  const G95 = gateway('T95', ['USD', 95], BUY, 'outbound');
  const unlike = [gateway('T0', ['USD', null], BUY, 'outbound'), gateway('T9', ['EUR', 100], BUY, 'outbound')];
  const withFee = (fee) => (biz, recon, link) => flow({ biz, sell: ['USD', 100 - fee], fee, recon, link });
  for (const [make, facing, last, used] of [[withFee(5), [G1, G95], G1, true], [withFee(5), [G1, G95], G95, false], [withFee(5), [G90, G95], G95, true], [withFee(5), [G90, G95], G90, true], [withFee(40), [G40, G60], G40, true],
    ...unlike.flatMap((gate) => [[pay, [G1, gate], G1, true], [pay, [G90, gate], gate, true]])]) {
    const result = next(make('F1', 'R1'), [make('F2', 'R1', facing), make('F3', 'R3', last)]);
    assert.deepEqual([sourcesOf(result), flowsOf(result)], used ? [['P1 sell F1 prior'], ['F2 repeat', 'F3 repeat']] : [['P1 sell F1 prior', 'P2 sell F3 date'], ['F2 repeat']], `${facing.map(({ no }) => no)}，F3 是 ${last.no} 的`);
  }
  // 分三批到，中间那一笔还在；确认以后原样再跑，都不变。
  const [middle, last] = [pay('F2', 'R1', [G1, G90]), pay('F3', 'R3', G1)];
  const olds = [confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [bare] }))];
  for (const flows of [[bare, middle], [bare, middle, last], [last, middle, bare]]) {
    const result = run({ channels: SELL_ONLY, orders: [P1, P2], flows, batches: olds });
    assert.deepEqual([sourcesOf(result), flowsOf(result)], [['P1 sell F1 prior'], ['F2 repeat', 'F3 repeat'].slice(0, flows.length - 1)]);
    olds.unshift(confirm(result));
  }
  // 以前那张平盘单变了，F1 不算配过了：几行里仍只认一行。
  const moved = order({ biz: 'P1', no: 'N1', buy: ['HKD', 779] });
  for (const [first, rest] of [cases['F2 与 F1 同一张网关单，F3 没有网关单、与 F2 同单号'], cases['倒过来，F1 没有网关单、与 F2 同单号，F3 与 F2 同一张网关单']]) {
    const result = next(first, rest, [moved, P2]);
    assert.deepEqual([sourcesOf(result).map((text) => text.slice(0, 7)), flowsOf(result).length], [['P2 sell'], 2]);
  }
});

test('隔着一笔才连得起来的：自己以前配过的不算又来的一行；只对着一张调拨单的，不拿它来定收款配给哪张', () => {
  const [G1, P2, P3] = [gateway('T1', SELL, BUY, 'outbound'), order({ biz: 'P2', no: 'N2' }), order({ biz: 'P3', no: 'N3' })];
  const pay = (biz, recon, link, more = {}) => flow({ biz, sell: SELL, recon, link, ...more });
  const deal = (orders, flows, batches = []) => run({ channels: SELL_ONLY, orders, flows, batches });
  const moved = order({ biz: 'P3', no: 'N3', sell: ['USD', 99] });
  // F3 没有网关单，以前自己配给过 P3；P3 的金额变了，它照常再配。
  const [F1, F3] = [pay('F1', 'R1', G1), pay('F3', 'R2')];
  const olds = [confirm(deal([P1], [F1]))];
  olds.unshift(confirm(deal([P1, P3], [F1, F3], olds)));
  const own = deal([P1, moved, P2], [F1, pay('F2', 'R2', G1), F3], olds);
  assert.deepEqual([sourcesOf(own), flowsOf(own)], [['P1 sell F1 prior', 'P2 sell F3 date'], ['F2 repeat']]);
  // F2 以前自己配给过 P3，这次单号才更正成与 F1 相同：T1 是它自己用的，不算 F1 用掉了。它的日期太早，配的是又来的 F4。
  const bare = pay('F1', 'R1');
  const firsts = [confirm(deal([P1], [bare]))];
  firsts.unshift(confirm(deal([P1, P3], [bare, pay('F2', 'R9', G1)], firsts)));
  const mine = deal([P1, moved, P2], [bare, pay('F2', 'R1', G1, { bill: '11-01' }), pay('F4', 'R4', G1)], firsts);
  assert.deepEqual([sourcesOf(mine), flowsOf(mine)], [['P1 sell F1 prior', 'P2 sell F4 date'], ['F2 repeat']]);
  // 合并账单里有一行是第一次来的，就按整笔算：对着 T1 的 F2a 以前自己配给过 P3，与新来的 F2b 合起来同 F1 一样，T1 仍算 F1 用掉了。
  const part = (biz, amount, recon, link) => flow({ biz, sell: ['USD', amount], recon, merged: true, link });
  const small = (amount) => order({ biz: 'P3', no: 'N3', sell: ['USD', amount], buy: ['HKD', 312] });
  const early = [confirm(deal([P1, small(40)], [bare, part('F2a', 40, 'R9')]))];
  const whole = deal([P1, small(41), P2], [bare, part('F2a', 40, 'R1', G1), part('F2b', 60, 'R1'), pay('F4', 'R4', G1)], early);
  assert.deepEqual([sourcesOf(whole), flowsOf(whole)], [['P1 sell F1 prior'], ['F2a repeat', 'F2b repeat', 'F4 repeat']]);
  // F4 以前自己经 T1 配给过 P3，这次 P3 变了；T1 只是靠 F2 才算 F1 用掉的，F4 可以接着用。
  const used = [confirm(deal([P1], [bare]))];
  used.unshift(confirm(deal([P1, P3], [bare, pay('F4', 'R4', G1)], used)));
  const kept = deal([P1, moved, P2], [bare, pay('F2', 'R1', G1), pay('F4', 'R4', G1)], used);
  assert.deepEqual([sourcesOf(kept), flowsOf(kept)], [['P1 sell F1 prior', 'P2 sell F4 date'], ['F2 repeat']]);
  // 以前同单号的两行，F1 有自己的网关单、另一行没有而金额不同：F2 与 F1 各有各的单，是两笔，T1 没有用掉。F2 的日期太早，认的是 F4。
  const [G0, own1] = [gateway('T0', SELL, BUY, 'outbound'), order({ biz: 'P4', no: 'N4', sell: ['USD', 50], buy: ['HKD', 390] })];
  const pair = [pay('F1', 'R1', G0), flow({ biz: 'F5', sell: ['USD', 50], recon: 'R1' })];
  const two = deal([P1, own1, P2], [...pair, pay('F2', 'R1', G1, { bill: '11-01' }), pay('F4', 'R4', G1)], [confirm(deal([P1, own1], pair))]);
  assert.deepEqual([sourcesOf(two), flowsOf(two)], [['P1 sell F1 prior', 'P2 sell F4 date', 'P4 sell F5 prior'], ['F2 repeat']]);
  // T8 取不到金额：F4 另对着一张没用掉的 T9，金额不同，却与用掉 T8 的 F1 相同，仍算可能重复。
  const [G8, G9] = [gateway('T8', ['USD', null], BUY, 'outbound'), gateway('T9', ['USD', 55], BUY, 'outbound')];
  const asPaid = deal([P1, P2], [bare, pay('F2', 'R1', G8), pay('F4', 'R4', [G8, G9])], [confirm(deal([P1], [bare]))]);
  assert.deepEqual([sourcesOf(asPaid), flowsOf(asPaid)], [['P1 sell F1 prior'], ['F2 repeat', 'F4 repeat']]);
  // T1 是调拨单：F2 与 F1 是同一笔，但不拿这个来定 T1 的收款只能配给 P1，照日期配给同一天的 P4。
  const P4 = order({ biz: 'P4', no: 'N4', settle: '12-12' });
  const both = run({ orders: [P1, P4], flows: [bare, pay('F2', 'R1', T1), flow({ biz: 'G1', buy: BUY, link: T1, bill: '12-12' })], batches: [confirm(run({ orders: [P1], flows: [bare] }))] });
  assert.deepEqual([sourcesOf(both), flowsOf(both)], [['P1 sell F1 prior', 'P4 buy G1 date'], ['F2 repeat']]);
});

test('以前配过的是一笔合并账单，又来的隔着一笔才认得出：按整笔的合计比，另一张平盘单的缺口照样留着', () => {
  // T、U 的付款金额都与流水不同，靠用掉 T 的那一笔流水的金额来认：以前是 40 + 60 两行，单看哪一行都不是 100。
  const [T, U] = [gateway('T', ['USD', 95], BUY, 'outbound'), gateway('U', ['USD', 90], BUY, 'outbound')];
  const P2 = order({ biz: 'P2', no: 'N2' });
  const paid = (merged, link) => (merged ? [flow({ biz: 'A1', sell: ['USD', 40], recon: 'R', merged, link }), flow({ biz: 'A2', sell: ['USD', 60], recon: 'R', merged, link })] : [flow({ biz: 'A1', sell: SELL, recon: 'R', link })]);
  const [B, C] = [flow({ biz: 'B', sell: SELL, recon: 'R', link: T }), flow({ biz: 'C', sell: SELL, recon: 'S', link: [T, U] })];
  const next = (first, flows, orders) => run({ channels: SELL_ONLY, orders, flows, batches: [confirm(run({ channels: SELL_ONLY, orders: [P1], flows: first }))] });
  for (const merged of [true, false]) {
    // 以前那一笔没有网关单，是 B 说出它用掉的是 T。
    const bare = paid(merged);
    const away = next(bare, [B, C], [P2]);
    assert.deepEqual([sourcesOf(away), gapsOf(away)], [[], ['P2 sell none', 'B repeat', 'C repeat']]);
    const here = next(bare, [...bare, B, C], [P1, P2]);
    assert.deepEqual([sourcesOf(here), gapsOf(here)], [bare.map(({ biz }) => `P1 sell ${biz} prior`), ['P2 sell taken', 'B repeat', 'C repeat']]);
    assert.match(noteOf(flowGaps(here), 'C'), merged ? /里已经配过银行流水 A1、A2（合并账单），它与流水 B 是同一笔，B 与这一行是同一张网关单的同一边，可能重复$/ : /里已经配过银行流水 A1，它与流水 B 是同一笔/);
    // 以前那一笔自己就对着 T。
    const linked = paid(merged, T);
    for (const [flows, orders, gaps] of [[[C], [P2], ['P2 sell none', 'C repeat']], [[...linked, C], [P1, P2], ['P2 sell taken', 'C repeat']]]) assert.deepEqual(gapsOf(next(linked, flows, orders)), gaps);
  }
  // 合计与又来的一行不同的（以前是 40 + 59），C 还有没用掉的 U 可认：照常配。
  const other = [flow({ biz: 'A1', sell: ['USD', 40], recon: 'R', merged: true, link: T }), flow({ biz: 'A2', sell: ['USD', 59], recon: 'R', merged: true, link: T })];
  const free = run({ channels: SELL_ONLY, orders: [P2], flows: [C], batches: [confirm(run({ channels: SELL_ONLY, orders: [order({ biz: 'P1', no: 'N1', sell: ['USD', 99] })], flows: other }))] });
  assert.deepEqual(sourcesOf(free), ['P2 sell C date']);
});

test('更正过的一行与第一次来的一行合成一笔：按整笔看是不是别的流水用掉的那张网关单，不因为有一行以前配过就放过去', () => {
  const [T, U] = [gateway('T', SELL, BUY, 'outbound'), gateway('U', ['USD', 90], BUY, 'outbound')];
  const [P2, small] = [order({ biz: 'P2', no: 'N2' }), (amount) => order({ biz: 'P3', no: 'N3', sell: ['USD', amount] })];
  const A = flow({ biz: 'A', sell: SELL, recon: 'R', link: T });
  const part = (biz, amount, link) => flow({ biz, sell: ['USD', amount], recon: 'S', merged: true, link });
  const next = (before, rows, first) => run({ channels: SELL_ONLY, orders: [P1, P2], flows: [A, ...rows], batches: [confirm(run({ channels: SELL_ONLY, orders: [P1, small(before)], flows: [A, ...first] }))] });
  // B1 以前配过（50），这次更正成 40、也对着 A 用掉的 T；与第一次来的 B2（60）合计 100，正是 T 的金额。
  for (const rows of [[part('B1', 40, [T, U]), part('B2', 60, U)], [part('B1', 40, U), part('B2', 60, [T, U])], [part('B2', 60, [T, U]), part('B1', 40, [T, U])]]) {
    const result = next(50, rows, [part('B1', 50, U)]);
    assert.deepEqual([sourcesOf(result), gapsOf(result).filter((text) => text.startsWith('P'))], [['P1 sell A prior'], ['P2 sell taken']], rows.map(({ biz }) => biz).join());
    assert.equal(flowsOf(result).length + gapsOf(result).filter((text) => text.startsWith('B')).length, 2);
  }
  // 两行都是以前配过的：是它自己那一笔更正了，去掉 A 用掉的 T，还有 U 可认，照常配。
  const own = next(90, [part('B1', 40, [T, U]), part('B2', 60, [T, U])], [part('B1', 40, U), part('B2', 50, U)]);
  assert.deepEqual(sourcesOf(own), ['P1 sell A prior', 'P2 sell B1 date', 'P2 sell B2 date']);
});

test('以前配过的一行更正过，同一笔又来一行、各有合适的平盘单：认以前那一行，又来的一行写可能重复', () => {
  const late = (sell) => order({ biz: 'P2', no: 'N2', sell, settle: '12-28' });
  const row = (biz, sell, bill, more = {}) => flow({ biz, sell, bill, recon: 'R', ...more });
  const first = confirm(run({ channels: SELL_ONLY, orders: [late(['USD', 99])], flows: [row('F1', ['USD', 99], '12-28')] }));
  const early = order({ biz: 'P1', no: 'N1', settle: '12-01' });
  const next = (orders, more) => run({ channels: SELL_ONLY, orders, flows: [row('F2', SELL, '12-01', more), row('F1', SELL, '12-28', more)], batches: [first] });
  for (const more of [{}, { link: gateway('T', SELL, BUY, 'outbound') }]) {
    const result = next([early, late(SELL)], more);
    assert.deepEqual([sourcesOf(result), gapsOf(result)], [['P2 sell F1 date'], ['P1 sell taken', 'F2 repeat']]);
    // 以前那一行够不着哪张单，才轮到又来的一行。
    const only = next([early], more);
    assert.deepEqual([sourcesOf(only), gapsOf(only)], [['P1 sell F2 date'], ['F1 repeat']]);
  }
});

test('以前配过的一行更正后按规则指到几张、配不上，又来的一行只指到一个订单号：配给那一张；确认后原样再跑，结论不变', () => {
  const ruleOf = (field, orderField) => ({ side: 'sell', enabled: true, conditions: [{ field, operator: '等于', orderField }] });
  const config = { general: { rules: [ruleOf('CustomerRef', '业务订单号'), ruleOf('ChannelOrderNo', '备注')] } };
  const first = confirm(run({ channels: SELL_ONLY, orders: [order({ biz: 'P1', no: 'N1', sell: ['USD', 99] })], flows: [flow({ biz: 'F1', sell: ['USD', 99], recon: 'R' })] }));
  // F1 更正成 100，按第 2 组指到 N1、N9；又来的一行按第 1 组只指到 N1。P1 要留给第②步还没确认的 W。
  const orders = [order({ biz: 'P1', no: 'N1', 备注: 'A' }), order({ biz: 'P9', no: 'N9', sell: ['USD', 55], 备注: 'A' })];
  const waiting = flow({ biz: 'W', sell: SELL, recon: 'W', pending: true, link: T1 });
  for (const biz of ['A2', 'F2']) {
    const input = { channels: SELL_ONLY, config, orders, flows: [flow({ biz: 'F1', sell: SELL, recon: 'R', ChannelOrderNo: 'A' }), flow({ biz, sell: SELL, recon: 'R', CustomerRef: 'N1' }), waiting] };
    const next = run({ ...input, batches: [first] });
    assert.deepEqual([sourcesOf(next), gapsOf(next)], [[`P1 sell ${biz} rule`], ['P9 sell rule-failed', 'F1 repeat']], biz);
    const again = run({ ...input, batches: [confirm(next), first] });
    assert.deepEqual([sourcesOf(again), gapsOf(again)], [[`P1 sell ${biz} prior`], ['P9 sell rule-failed', 'F1 repeat']], biz);
  }
});

test('以前配过的一行这次成了合并账单里的一行、金额也变了：整笔的合计还是与以前那一笔相同的，几行都可能重复', () => {
  // F0（100）、F1（30）单号相同，各配各的；这次 F1 改成 40，与新来的 F2（60）合成一笔 100，正好是 F0 那一笔。
  const first = confirm(run({ channels: SELL_ONLY, orders: [P0, order({ biz: 'P1', no: 'N1', sell: ['USD', 30], buy: ['HKD', 230] })], flows: [flow({ biz: 'F0', sell: SELL, recon: 'R' }), flow({ biz: 'F1', sell: ['USD', 30], recon: 'R' })] }));
  const sub = (biz, amount) => flow({ biz, sell: ['USD', amount], recon: 'R', merged: true });
  const next = (...rows) => run({ channels: SELL_ONLY, orders: [P1], flows: rows, batches: [first] });
  for (const result of [next(sub('F1', 40), sub('F2', 60)), next(sub('F2', 60), sub('F1', 40))]) {
    assert.deepEqual([sourcesOf(result), gapsOf(result)], [[], ['P1 sell none', 'F1 repeat', 'F2 repeat']]);
    assert.match(noteOf(flowGaps(result), 'F2'), /里已经配过银行流水 F0，.*可能重复/);
  }
  // 合计不同的不是那一笔：照常配。
  const other = run({ channels: SELL_ONLY, orders: [order({ biz: 'P1', no: 'N1', sell: ['USD', 101] })], flows: [sub('F1', 40), sub('F2', 61)], batches: [first] });
  assert.deepEqual(sourcesOf(other), ['P1 sell F1 date', 'P1 sell F2 date']);
});

test('以前的批次里有两张 BizId 相同、内容不同的平盘单，由人工各归各的：这次只剩一张，按业务订单号认是哪一张，与那次的行序无关', async () => {
  const orders = [order({ biz: 'D', no: 'N1' }), order({ biz: 'D', no: 'N2' })];
  const flows = [flow({ biz: 'F', sell: SELL }), flow({ biz: 'G', sell: SELL })];
  for (const [before, marks] of [[orders, [0, 1]], [orders.toReversed(), [1, 0]]]) {
    const adjusted = await adjustMatching(run({ channels: SELL_ONLY, orders: before, flows }), [P('D', 'X', `平盘单#${marks[0]}`), P('D', 'Y', `平盘单#${marks[1]}`), F('F', 'X'), F('G', 'Y')]);
    assert.equal(adjusted.outcome.status, 'success');
    const batches = [confirm(adjusted)];
    // 剩 N2：G 沿用；F 配给的是 N1，这次不在。
    const next = run({ channels: SELL_ONLY, orders: [orders[1]], flows, batches });
    assert.deepEqual(matchedRows(next).map((row) => `${row.order} ${row.flow} ${row.source} ${row.id}`), ['D G prior-manual Y'], String(marks));
    assert.deepEqual(flowsOf(next), ['F prior-batch']);
    assert.match(noteOf(flowGaps(next), 'F'), /平盘单 N1 这次不在$/);
    // 确认以后同样的数据再跑：后来的批次里有结论的是 N2，不能写成 N1 另有结论。
    assert.match(noteOf(flowGaps(run({ channels: SELL_ONLY, orders: [orders[1]], flows, batches: [confirm(next), ...batches] })), 'F'), /平盘单 N1 这次不在$/);
    // 剩下的那张业务订单号也改了，认不准是哪一张：都不配，写明为什么。
    const changed = run({ channels: SELL_ONLY, orders: [order({ biz: 'D', no: 'N3' })], flows, batches });
    assert.deepEqual([sourcesOf(changed), gapsOf(changed)], [[], ['D sell prior-batch', 'F prior-batch', 'G prior-batch']]);
    assert.match(noteOf(orderGaps(changed), 'D'), /^批次 \S+ 里有 2 张平盘单的 BizId 与它相同，认不准是哪一张：N1 已经配给银行流水 F（主对账ID X），N2 已经配给银行流水 G（主对账ID Y）$/);
  }
});

test('以前两张 BizId 相同的平盘单由人工归过，这次只剩一张、又改到不核对的渠道：不当成同一张改了渠道，对方仍不再配', async () => {
  const channels = [{ channel: 'FX-A', method: '换汇下发类-逐笔核对' }, { channel: 'FX-D', method: '汇总轧差核对' }];
  const flows = [flow({ biz: 'F', sell: SELL })];
  const adjusted = await adjustMatching(run({ channels, orders: [order({ biz: 'D', no: 'N1' }), order({ biz: 'D', no: 'N2' })], flows }), [P('D', 'X', '平盘单#0'), F('F', 'X')]);
  const next = run({ channels, orders: [order({ biz: 'D', no: 'N1', channel: 'FX-D' }), order({ biz: 'P2', no: 'N9' })], flows, batches: [confirm(adjusted)] });
  assert.deepEqual([sourcesOf(next), flowsOf(next)], [[], ['F prior-batch']]);
});

test('调拨单的付款以前由人工归给两张 BizId 相同的平盘单：收款到了分不出给哪张，这次只剩一张也不配', async () => {
  const [D1, D2] = [order({ biz: 'D', no: 'N1' }), order({ biz: 'D', no: 'N2' })];
  const flows = [flow({ biz: 'F', sell: SELL, link: T1 }), flow({ biz: 'G', sell: SELL, link: gateway('T2', SELL, BUY) })];
  const adjusted = await adjustMatching(run({ orders: [D1, D2], flows }), [P('D', 'X', '平盘单#0'), P('D', 'X', '平盘单#1'), F('F', 'X'), F('G', 'X')]);
  assert.equal(adjusted.outcome.status, 'success');
  const next = run({ orders: [D2], flows: [...flows, flow({ biz: 'H', buy: BUY, link: T1 })], batches: [confirm(adjusted)] });
  assert.deepEqual([sourcesOf(next), flowsOf(next)], [[], ['F prior-batch', 'G prior-batch', 'H prior-batch']]);
  assert.match(noteOf(flowGaps(next), 'H'), /调拨单 T1 的卖出在批次 \S+ 里已经配给平盘单 N1、N2，不止一张，分不出该配给哪张/);
});

test('沿用以前的配对：「同金额多候选」照抄那次的', () => {
  const world = { channels: SELL_ONLY, orders: [P0, P1], flows: [flow({ biz: 'F1', sell: SELL, link: T1 })] };
  const manyOf = (result) => matchedRows(result).map((row) => `${row.order} ${row.flow} ${row.source} ${row.many}`);
  const first = run(world);
  assert.deepEqual([manyOf(first), manyOf(run({ ...world, batches: [confirm(first)] }))], [['P0 F1 date 1'], ['P0 F1 prior 1']]);
  const alone = run({ ...world, orders: [P0] });
  assert.deepEqual([manyOf(alone), manyOf(run({ ...world, batches: [confirm(alone)] }))], [['P0 F1 date 0'], ['P0 F1 prior 0']]);
});

test('两头都是已合并的：单号等相同、合计相同就是同一笔，有没有网关单、对着的是不是同一张都一样', () => {
  const sub = (biz, amount, link) => flow({ biz, sell: ['USD', amount], recon: 'R1', merged: true, link });
  const orders = [P1, order({ biz: 'P2', no: 'N2' })];
  const batch = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [sub('F1', 40, T1), sub('F2', 60, T1)] }));
  for (const link of [[], gateway('T2', SELL, BUY)]) {
    const result = run({ channels: SELL_ONLY, orders, flows: [sub('F3', 40, link), sub('F4', 60, link)], batches: [batch] });
    assert.deepEqual([sourcesOf(result), gapsOf(result).filter((text) => text.startsWith('F'))], [[], ['F3 repeat', 'F4 repeat']]);
  }
});

test('以前的那一笔合并账单，只算同一个批次里配上的几行：多来的一行、更早批次里没有配上的都不算进合计', async () => {
  const bill = (biz, amount, merged = true) => flow({ biz, sell: ['USD', amount], merged, recon: 'R1' });
  const next = (flows, batches, orders = [order({ biz: 'P2', no: 'N2' })]) => { const result = run({ channels: SELL_ONLY, orders, flows, batches }); return [result, [...sourcesOf(result), ...flowGaps(result).map(({ flow: biz, reason }) => `${biz} ${reason}`)]]; };
  const paid = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [bill('F1', 40), bill('F2', 60)] }));
  // 第二个批次里多来一行 5 元的，没有配上；第三次单行 100 元、合并的 30 + 70，都是以前那一笔。
  const more = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [bill('F1', 40), bill('F2', 60), bill('F3', 5)], batches: [paid] }));
  for (const flows of [[bill('F7', 100, false)], [bill('F7', 30), bill('F8', 70)]]) {
    const [result, found] = next(flows, [more, paid]);
    assert.deepEqual(found, flows.map(({ biz }) => `${biz} repeat`));
    assert.match(noteOf(flowGaps(result), 'F7'), /批次 2026-12v\d+ 里已经配过银行流水 F1、F2（合并账单）/);
  }
  assert.deepEqual(next([bill('F7', 105, false)], [more, paid], [order({ biz: 'P2', no: 'N2', sell: ['USD', 105] })])[1], ['P2 sell F7 date'], '105 元的没有配过');
  // 更早的批次里有一行没有配上，后来的批次才整笔配上。
  const early = confirm(run({ channels: SELL_ONLY, orders: [], flows: [bill('F0', 40)] }));
  const late = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [bill('F1', 40), bill('F2', 60)], batches: [early] }));
  assert.deepEqual(next([bill('F7', 100, false)], [late, early])[1], ['F7 repeat']);
  // 那次又来的两行判了重复，照原样再跑一遍，还是重复。
  const twice = [bill('F1', 40), bill('F2', 60), bill('F3', 40), bill('F4', 60)];
  assert.deepEqual(next(twice, [confirm(next(twice, [paid], [P1])[0]), paid], [P1])[1], ['P1 sell F1 prior', 'P1 sell F2 prior', 'F3 repeat', 'F4 repeat']);
  // 由人工分给两张单的，合起来、各自都算一笔。
  const halves = [order({ biz: 'P3', no: 'N3', sell: ['USD', 40] }), order({ biz: 'P4', no: 'N4', sell: ['USD', 60] })];
  const parted = confirm(await adjustMatching(run({ channels: SELL_ONLY, orders: halves, flows: [bill('F1', 40), bill('F2', 60)] }), [P('P3', 'A'), F('F1', 'A'), P('P4', 'B'), F('F2', 'B')]));
  for (const amount of [100, 40]) assert.deepEqual(next([bill('F7', amount, false)], [parted], [order({ biz: 'P2', no: 'N2', sell: ['USD', amount] })])[1], ['F7 repeat'], String(amount));
});

test('记下结果靠了哪些以前的批次：去掉记下的，结果就不同；只是那次有过、没有配上的不记，除非它盖住了更早的一次配对', async () => {
  const P2 = order({ biz: 'P2', no: 'N2' });
  const pay = (biz, more) => flow({ biz, sell: SELL, link: T1, ...more });
  const bill = (biz, amount, merged = true) => flow({ biz, sell: ['USD', amount], merged, recon: 'R1' });
  const make = (orders, flows, batches = []) => confirm(run({ channels: SELL_ONLY, orders, flows, batches }));
  const textOf = (result) => JSON.stringify([matchedRows(result), orderGaps(result), flowGaps(result)]);
  // 逐个去掉再跑一遍，结果真的不同的那几个，正好是记下的。
  const check = (name, input, batches, wanted) => {
    const whole = run({ channels: SELL_ONLY, ...input, batches });
    const needed = batches.filter((batch) => textOf(run({ channels: SELL_ONLY, ...input, batches: batches.filter((item) => item !== batch) })) !== textOf(whole));
    assert.deepEqual([needed, whole.stats.priorBatches], [wanted, wanted.map(({ batchNo }) => batchNo)], name);
  };
  const first = make([P1], [pay('F1')]);
  check('那次没有配上，这次才配上', { orders: [P1], flows: [pay('F1')] }, [make([P1], [pay('F9', { sell: ['EUR', 3], link: [] })])], []);
  // 连着两次都没有配上，那两次里各有别的配对，这次不在。
  const [P5, F5] = [order({ biz: 'P5', no: 'N5', sell: ['USD', 5] }), flow({ biz: 'F5', sell: ['USD', 5] })];
  const odd = (amount, batches) => make([P1, P5], [pay('F1', { sell: ['EUR', amount], link: [] }), F5], batches);
  const once = odd(3);
  check('两次都没有配上，这次才配上', { orders: [P1], flows: [pay('F1')] }, [odd(4, [once]), once], []);
  const bills = make([P1], [bill('F1', 40), bill('F2', 60)]);
  check('合并账单整笔配过', { orders: [P2], flows: [bill('F3', 100, false)] }, [bills], [bills]);
  // 中间一次金额变了、没有配上，这次又变回来：按新的处理，不看更早的那次。
  const changed = make([P1], [pay('F1', { sell: ['USD', 90] })], [first]);
  check('盖住了自己以前的配对', { orders: [P1], flows: [pay('F1')] }, [changed, first], [changed]);
  check('盖住了同一张网关单以前的配对', { orders: [P2], flows: [pay('F2')] }, [changed, first], [changed]);
  const rebilled = make([P1], [bill('F1', 45), bill('F2', 60)], [bills]);
  check('盖住了合并账单以前的配对', { orders: [P2], flows: [bill('F3', 100, false)] }, [rebilled, bills], [rebilled]);
  // 取消记录由后来的批次一直带着；更早的那个已经删掉。
  const cancelled = confirm(await adjustMatching(run({ channels: SELL_ONLY, orders: [P1], flows: [pay('F1')] }), [P('P1'), F('F1')]));
  const carrying = make([order({ biz: 'P9', no: 'N9', sell: ['USD', 9] })], [flow({ biz: 'F9', sell: ['USD', 9] })], [cancelled]);
  check('取消记录', { orders: [P1], flows: [pay('F1')] }, [carrying], [carrying]);
  check('取消记录里的平盘单这次不在', { orders: [P2], flows: [pay('F1')] }, [carrying], []);
  check('取消记录里的流水这次不在', { orders: [P1], flows: [pay('F2')] }, [carrying], []);
  check('取消记录里的流水这次还没确认', { orders: [P1], flows: [pay('F1', { pending: true }), pay('F2')] }, [carrying], []);
  // 看金额判的重复，靠的是金额相同的那一笔，不一定是用掉那张网关单的最近一笔：点名的是它，它的批次也记下。T9 先由 A 用掉（自己对着，或 B 与 A 是同一笔才知道），后来又由金额不同的 X 用掉。
  const [T9, U9] = [95, 90].map((amount) => gateway(`T${amount}`, ['USD', amount], BUY, 'outbound'));
  const A = (link) => flow({ biz: 'A', sell: SELL, recon: 'R9', link });
  const small = order({ biz: 'P3', no: 'N3', sell: ['USD', 70] });
  const newer = make([small], [flow({ biz: 'X', sell: ['USD', 70], link: T9 })]);
  const [again, last] = [flow({ biz: 'B', sell: SELL, recon: 'R9', link: T9 }), flow({ biz: 'C', sell: SELL, link: [T9, U9] })];
  const implied = make([P1], [A([])]);
  check('隔着一笔才认得出的', { orders: [P2], flows: [again, last] }, [newer, implied], [newer, implied]);
  // 没有判成重复、只是少了一张可认的网关单，也要记：B 对着 T9、U9，点名的是用掉 T9 的 X；U9 只有 A 用掉，C 去掉它才认得出是 V9 的。
  const V9 = gateway('T80', ['USD', 80], BUY, 'outbound');
  const [middle, other] = [flow({ biz: 'B', sell: SELL, recon: 'R9', link: [T9, U9] }), make([order({ biz: 'P4', no: 'N4' })], [flow({ biz: 'X', sell: SELL, link: T9 })])];
  check('只去掉用掉的那张网关单', { orders: [order({ biz: 'P2', no: 'N2', sell: ['USD', 97] })], flows: [middle, flow({ biz: 'C', sell: ['USD', 97], link: [U9, V9] })] }, [other, implied], [other, implied]);
  for (const [older, flows, text] of [[implied, [again, last], '银行流水 A，它与流水 B 是同一笔，B 与这一行是同一张网关单的同一边'], [make([P1], [A(T9)]), [last], '银行流水 A，两行是同一张网关单的同一边']]) {
    const result = run({ channels: SELL_ONLY, orders: [P2], flows, batches: [newer, older] });
    assert.deepEqual([sourcesOf(result), noteOf(flowGaps(result), 'C'), result.stats.priorBatches.includes(older.batchNo)], [[], `批次 ${older.batchNo} 里已经配过${text}，可能重复`, true]);
  }
});

test('同一张网关单由以前好几笔隔着认出来的用掉：又来的一行按金额认，那一笔排在第几都认得出，自己所在的那一笔不算', () => {
  // 以前五笔都没有网关单，这次各又来一行，都对着 T5，B3 另对着 U5。后来的 C 对着 T5 和没人用掉的 V5。三张网关单的金额与谁都不同，只能看以前那几笔的金额。每种金额另有一张空着的平盘单。
  const [T5, U5, V5] = [1000, 2000, 3000].map((amount) => gateway(`T${amount}`, ['USD', amount], BUY, 'outbound'));
  const amounts = [50, 60, 70, 100, 100];
  const orders = amounts.flatMap((amount, at) => [1, 2].map((turn) => order({ biz: `P${at}${turn}`, no: `N${at}${turn}`, sell: ['USD', amount] })));
  const pay = (name, linkOf) => amounts.map((amount, at) => flow({ biz: `${name}${at}`, sell: ['USD', amount], recon: `R${at}`, link: linkOf(at) }));
  const first = confirm(run({ channels: SELL_ONLY, orders, flows: pay('A', () => []) }));
  assert.equal(matchedRows(first).length, 5);
  const again = pay('B', (at) => (at === 3 ? [T5, U5] : T5));
  const noteBy = (at) => `批次 ${first.batchNo} 里已经配过银行流水 A${at}，它与流水 B${at} 是同一笔，B${at} 与这一行是同一张网关单的同一边，可能重复`;
  for (const [at, amount] of [50, 60, 70, 100].entries()) {
    const result = run({ channels: SELL_ONLY, orders, flows: [...again, flow({ biz: 'C', sell: ['USD', amount], link: [T5, V5] })], batches: [first] });
    assert.deepEqual([sourcesOf(result), noteOf(flowGaps(result), 'C')], [[], noteBy(at)], String(amount));
    // B0 只对着 T5，点名最近的一笔，自己所在的 A0 不算；B3 还有 U5，看金额，自己所在的 A3 不算，认 A4。
    assert.deepEqual([noteOf(flowGaps(result), 'B0'), noteOf(flowGaps(result), 'B3')], [noteBy(1), noteBy(4)], String(amount));
  }
  // C 带手续费的：加不加手续费，有一种与第三笔相同就认得出。
  for (const [amount, fee] of [[70, 7], [63, 7]]) {
    const result = run({ channels: SELL_ONLY, orders, flows: [...again, flow({ biz: 'C', sell: ['USD', amount], fee, link: [T5, V5] })], batches: [first] });
    assert.deepEqual([sourcesOf(result), noteOf(flowGaps(result), 'C')], [[], noteBy(2)], `发生额 ${amount}`);
  }
  // 与哪一笔的金额都不同的，去掉 T5，照常配剩下的 V5。
  const other = run({ channels: SELL_ONLY, orders: [...orders, order({ biz: 'P9', no: 'N9', sell: ['USD', 80] })], flows: [...again, flow({ biz: 'C', sell: ['USD', 80], link: [T5, V5] })], batches: [first] });
  assert.deepEqual(sourcesOf(other), ['P9 sell C date']);
});

test('合并账单的原主对账ID 指到新单：按整笔的合计比，有一行写着别的就不放开，空着的不算', () => {
  const main = 'M';
  const sub = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], recon: 'R', merged: true, ...more });
  const moved = order({ biz: 'P2', no: 'N2', main });
  const first = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [sub('F1', 40), sub('F2', 60)] }));
  const next = (flows, orders = [P1, moved]) => { const result = run({ channels: SELL_ONLY, orders, flows, batches: [first] }); return [sourcesOf(result), matchedRows(result).map(({ id }) => id)]; };
  const gone = [['P2 sell F1 origin', 'P2 sell F2 origin'], ['M', 'M']];
  assert.deepEqual(next([sub('F1', 40, { main }), sub('F2', 60, { main })]), gone);
  assert.deepEqual(next([sub('F1', 40, { main }), sub('F2', 60)]), gone, '另一行空着，整笔写着的只有它');
  const kept = [['P1 sell F1 prior', 'P1 sell F2 prior'], ['N1', 'N1']];
  assert.deepEqual(next([sub('F1', 40, { main }), sub('F2', 60, { main: 'X' })]), kept, '另一行写着别的，说不清是哪张');
  assert.deepEqual(next([sub('F1', 40, { main }), sub('F2', 60)], [P1, order({ biz: 'P2', no: 'N2', main, sell: ['USD', 40] })]), kept, '指着它的那一行自己的金额相同，也不是单独的一笔');
  assert.deepEqual(next([sub('F1', 40, { main }), sub('F2', 60, { main })], [P1, order({ biz: 'P2', no: 'N2', main, sell: ['USD', 40] })]), kept, '只与其中一行的金额相同');
  // 反过来：平盘单的原主对账ID 指着组外的一笔合并账单。
  const other = [sub('G1', 30, { recon: 'R2', main }), sub('G2', 70, { recon: 'R2', main })];
  assert.deepEqual(next([sub('F1', 40), sub('F2', 60), ...other], [order({ biz: 'P1', no: 'N1', main })])[0], ['P1 sell G1 origin', 'P1 sell G2 origin']);
  assert.deepEqual(next([sub('F1', 40), sub('F2', 60), other[0]], [order({ biz: 'P1', no: 'N1', main })])[0], kept[0], '那一笔的合计不同');
});

test('原主对账ID 指着组外的，那次就都在、都没有变过，或指着它的不是组里这一行：照旧沿用，不因为新来了更合适的单而改配', () => {
  const main = 'M';
  const paid = (biz, more = {}) => flow({ biz, sell: SELL, ...more });
  const moved = order({ biz: 'P1', no: 'N1', main });
  const old = order({ biz: 'P2', no: 'N2', settle: '12-05' });
  // F1、F2 都写着 M，P1 只有一张：F1 按原主对账ID 配给它，F2 按日期配给 P2。
  const flows = [paid('F1', { main }), paid('F2', { main, bill: '12-11' })];
  const first = run({ channels: SELL_ONLY, orders: [moved, old], flows });
  assert.deepEqual(sourcesOf(first), ['P1 sell F1 origin', 'P2 sell F2 date']);
  const nearer = order({ biz: 'P3', no: 'N3', settle: '12-11' });
  assert.deepEqual(sourcesOf(run({ channels: SELL_ONLY, orders: [moved, old, nearer], flows, batches: [confirm(first)] })), ['P1 sell F1 origin', 'P2 sell F2 prior']);

  // 那次 M 由两张单共用，不拿来配；这次另一张不在了，M 只剩 P1 一张。写着它的两行都没有变过，不换。
  const later = order({ biz: 'P1', no: 'N1', main, settle: '12-20' });
  const twoMains = confirm(run({ channels: SELL_ONLY, orders: [later, order({ biz: 'P2', no: 'N2' }), order({ biz: 'P9', no: 'N9', main, sell: ['USD', 7] })], flows: [paid('F1', { main })] }));
  assert.deepEqual(sourcesOf(run({ channels: SELL_ONLY, orders: [later, order({ biz: 'P2', no: 'N2' })], flows: [paid('F1', { main })], batches: [twoMains] })), ['P2 sell F1 prior']);

  // F2 只有 50，与写着 M 的 P1 金额不同；与 P1 相同的 F1 是组外的，P2 那一组不受影响。
  const small = (biz, day) => order({ biz, no: `N-${biz}`, sell: ['USD', 50], settle: day });
  const before = confirm(run({ channels: SELL_ONLY, orders: [small('P2', '12-05')], flows: [paid('F2', { sell: ['USD', 50], bill: '12-11' })] }));
  const after = run({ channels: SELL_ONLY, orders: [moved, small('P2', '12-05'), small('P3', '12-11')], flows: [paid('F1', { main }), paid('F2', { sell: ['USD', 50], bill: '12-11', main })], batches: [before] });
  assert.deepEqual(sourcesOf(after), ['P1 sell F1 origin', 'P2 sell F2 prior']);

  // 两张调拨单共用一行收款，只有 A 的付款写着 M：整组不能按它配，那次按日期配给了同一天的两张。再跑一遍，又来一张单号更小的，也不换。
  const [A, B] = ['A', 'B'].map((no) => gateway(no, SELL, BUY));
  const whole = [paid('FA', { link: A, main }), paid('FB', { link: B }), flow({ biz: 'F', buy: ['HKD', 1560], link: [A, B] })];
  const three = [order({ biz: 'Q1', no: 'N1' }), order({ biz: 'Q2', no: 'N2' }), order({ biz: 'Q3', no: 'N3', main, settle: '12-20' })];
  const shared = run({ orders: three, flows: whole });
  assert.deepEqual(sourcesOf(shared), ['Q1 sell FB date', 'Q1 buy F date', 'Q2 sell FA date', 'Q2 buy F date']);
  assert.deepEqual(sourcesOf(run({ orders: [P0, ...three], flows: whole, batches: [confirm(shared)] })), sourcesOf(shared).map((text) => text.replace('date', 'prior')));
});

test('原主对账ID 改指到新单，同额的另一行也对着那两张网关单：试配时也按指到谁归，放开以后两行各配各的', () => {
  const gates = [gateway('O1', SELL, BUY, 'outbound'), gateway('O2', SELL, ['HKD', 781], 'outbound')];
  const paid = (biz, main) => flow({ biz, sell: SELL, link: gates, main });
  const old = order({ biz: 'P1', no: 'N1', main: 'M0' });
  const first = confirm(run({ channels: SELL_ONLY, orders: [old], flows: [paid('F1', 'M0')] }));
  const orders = [old, order({ biz: 'P2', no: 'N2', main: 'M1' }), order({ biz: 'P3', no: 'N3', buy: ['HKD', 781], main: 'M2' })];
  assert.deepEqual(sourcesOf(run({ channels: SELL_ONLY, orders, flows: [paid('F1', 'M2'), paid('F2', 'M1')], batches: [first] })), ['P2 sell F2 origin', 'P3 sell F1 origin']);
});

test('原主对账ID 指着的那张单、那行流水，它以前的配对不会让出来的：不放开，免得白白丢掉原来的一对', async () => {
  const main = 'M';
  const paid = (biz, more = {}) => flow({ biz, sell: SELL, ...more });
  const orders = (more = {}) => [order({ biz: 'P1', no: 'N1', ...more }), order({ biz: 'P2', no: 'N2', settle: '12-13' })];
  const flows = (more = {}) => [paid('F1'), paid('F2', { bill: '12-13', ...more })];
  // F2 按日期配给了 P2；这次 P1、F2 都写上了 M，另有一张日期更近的 P3。
  const next = (batch, nextFlows = flows({ main, bill: '12-15' }), more = { main }) => sourcesOf(run({ channels: SELL_ONLY, orders: [...orders(more), order({ biz: 'P3', no: 'N3', settle: '12-15' })], flows: nextFlows, batches: [batch] }));
  const auto = run({ channels: SELL_ONLY, orders: orders(), flows: flows({ bill: '12-15' }) });
  assert.deepEqual(sourcesOf(auto), ['P1 sell F1 date', 'P2 sell F2 date']);
  const v1 = confirm(auto);
  assert.deepEqual(next(v1), ['P1 sell F2 origin', 'P2 sell F1 date'], '两边都是自动配的：放开，按原主对账ID 配');
  // P1 与 F1 是人工归在一起的；P1、F1 两边已经写着同一个值；P1 那次配的 F1 这次不在。
  assert.deepEqual(next(confirm(await adjustMatching(auto, [P('P1', 'X'), F('F1', 'X')]))), ['P1 sell F1 prior-manual', 'P2 sell F2 prior']);
  assert.deepEqual(next(v1, [paid('F1', { main }), flows({ main, bill: '12-15' })[1]]), ['P1 sell F1 prior', 'P2 sell F2 prior']);
  assert.deepEqual(next(v1, flows({ main, bill: '12-15' }).slice(1)), ['P2 sell F2 prior']);
  // 反过来：F2 与 P2 是人工归在一起的，P1 照旧。
  assert.deepEqual(next(confirm(await adjustMatching(auto, [P('P2', 'X'), F('F2', 'X')]))), ['P1 sell F1 prior', 'P2 sell F2 prior-manual']);
});

test('原主对账ID 指着的配不成的：那张调拨单的另一边归了别的单、人工取消过、几行争一张单没争到的，原来的一对都照旧', async () => {
  const main = 'M';
  // T1 的付款由人工归给了 P2；后到的收款写着 M，与 P1 相同，可调拨单两边只能配同一张。
  const G1 = flow({ biz: 'G1', buy: BUY });
  const two = (more = {}) => [order({ biz: 'P1', no: 'N1', ...more }), order({ biz: 'P2', no: 'N2', settle: '12-20' })];
  const F1 = flow({ biz: 'F1', sell: SELL, link: T1, bill: '12-28' });
  const manual = confirm(await adjustMatching(run({ orders: two(), flows: [G1, F1] }), [P('P2', 'X'), F('F1', 'X')]));
  assert.deepEqual(sourcesOf(run({ orders: two({ main }), flows: [G1, F1, flow({ biz: 'G2', buy: BUY, link: T1, main })], batches: [manual] })), ['P1 buy G1 prior', 'P2 sell F1 prior-manual', 'P2 buy G2 date']);

  // P1 与 F1 人工取消过，P1 后来配了 F2；这次 P1、F1 都写上了 M，还是不配成一对。
  const one = (list, more = {}) => ({ channels: SELL_ONLY, orders: [order({ biz: 'P1', no: 'N1', ...more })], flows: list });
  const paid = (biz, more = {}) => flow({ biz, sell: SELL, ...more });
  const cancelled = confirm(await adjustMatching(run(one([paid('F1')])), [P('P1', ''), F('F1', '')]));
  const later = confirm(run({ ...one([paid('F1'), paid('F2')]), batches: [cancelled] }));
  assert.deepEqual(sourcesOf(run({ ...one([paid('F1', { main }), paid('F2')], { main }), batches: [later, cancelled] })), ['P1 sell F2 prior']);

  // 两行都改写成新单 P3 的 M，P3 只要一行：日期近的 F2 换过去，F1 照旧。
  const pairs = confirm(run({ channels: SELL_ONLY, orders: two(), flows: [paid('F1', { bill: '12-01' }), paid('F2', { bill: '12-21' })] }));
  assert.deepEqual(sourcesOf(run({ channels: SELL_ONLY, orders: [...two(), order({ biz: 'P3', no: 'N3', settle: '12-21', main })], flows: [paid('F1', { bill: '12-01', main }), paid('F2', { bill: '12-21', main })], batches: [pairs] })),
    ['P1 sell F1 prior', 'P3 sell F2 origin']);
});

test('人工把几张平盘单、几行流水归成一组：调拨单后到的收款，不按明细里排在一起的那张配', async () => {
  const orders = [P1, order({ biz: 'P2', no: 'N2' })];
  const paid = [flow({ biz: 'F1', sell: ['USD', 50], link: T1 }), flow({ biz: 'F2', sell: ['USD', 150] })];
  const batch = confirm(await adjustMatching(run({ orders, flows: paid }), [P('P1', 'X'), P('P2', 'X'), F('F1', 'X'), F('F2', 'X')]));
  const result = run({ orders, flows: [...paid, flow({ biz: 'G1', buy: BUY, link: T1 })], batches: [batch] });
  assert.deepEqual(sourcesOf(result).filter((text) => / buy /.test(text)), []);
  assert.deepEqual(gapsOf(result), ['P1 buy taken', 'P2 buy taken', 'G1 prior-batch']);
  assert.match(noteOf(flowGaps(result), 'G1'), /调拨单 T1 的卖出在批次 \S+ 里已经配给平盘单 N1、N2，不止一张，分不出该配给哪张/);
});

test('人工归成一组的几张平盘单，这一边算由组里的调拨单共同占着：另一张调拨单后到的收款不来顶', async () => {
  // F1 是 T1 的付款，F2 没有网关单；明细里 P2 对着的可能只是 F2。
  const orders = [P1, order({ biz: 'P2', no: 'N2', sell: ['USD', 200], buy: ['HKD', 1560] })];
  const paid = [flow({ biz: 'F1', sell: ['USD', 250], link: gateway('T1', ['USD', 250], ['HKD', 2340]) }), flow({ biz: 'F2', sell: ['USD', 50] })];
  const batch = confirm(await adjustMatching(run({ orders, flows: paid }), [P('P1', 'X'), P('P2', 'X'), F('F1', 'X'), F('F2', 'X')]));
  const late = [flow({ biz: 'G1', buy: BUY, link: gateway('T8', SELL, BUY) }), flow({ biz: 'G2', buy: ['HKD', 1560], link: gateway('T9', ['USD', 200], ['HKD', 1560]) })];
  const result = run({ orders, flows: [...paid, ...late], batches: [batch] });
  assert.deepEqual([sourcesOf(result).filter((text) => / buy /.test(text)), gapsOf(result).filter((text) => /^G/.test(text)).length], [[], 2]);
});

test('人工归组的平盘单由哪几张网关单占着：流水还在的看它这次对着的，不在的看那次对着的，别的流水对着的不算', async () => {
  // F1 对着两张调拨单，分不出是哪张，人工归给了 P1；那次另有一行 T9 的付款，没有配上，这次不在。
  const gate = (no, buy = BUY) => gateway(no, SELL, buy);
  const [before, now] = [[gate('T1'), gate('T2', ['HKD', 781])], [gate('T3'), gate('T4', ['HKD', 781])]];
  const paid = (link) => flow({ biz: 'F1', sell: SELL, link });
  const first = run({ orders: [P1], flows: [paid(before), flow({ biz: 'F9', sell: ['USD', 99], link: gate('T9') })] });
  assert.deepEqual(gapsOf(first), ['P1 sell amount', 'P1 buy none', 'F1 gateway-ambiguous', 'F9 amount']);
  const batch = confirm(await adjustMatching(first, [P('P1', 'X'), F('F1', 'X')]));
  const late = (no) => flow({ biz: `G${no}`, buy: BUY, link: gate(`T${no}`) });
  const cases = {
    'F1 还在，它那张单的收款到了': [[paid(before), late(1)], ['P1 sell F1 prior-manual', 'P1 buy G1 date'], []],
    'F1 还在，来的是别的调拨单的收款': [[paid(before), late(9)], ['P1 sell F1 prior-manual'], ['G9 taken']],
    'F1 不在，它那张单的收款到了': [[late(1)], ['P1 buy G1 date'], []],
    'F1 不在，来的是别的调拨单的收款': [[late(9)], [], ['G9 taken']],
    'F1 更正成了另外两张，来的是原来那张的收款': [[paid(now), late(1)], ['P1 sell F1 prior-manual'], ['G1 taken']],
    'F1 更正成了另外两张，来的是新的那张的收款': [[paid(now), late(3)], ['P1 sell F1 prior-manual', 'P1 buy G3 date'], []]
  };
  for (const [name, [flows, pairs, gaps]] of Object.entries(cases)) {
    const result = run({ orders: [P1], flows, batches: [batch] });
    assert.deepEqual([sourcesOf(result), gapsOf(result).filter((text) => /^[FG]/.test(text))], [pairs, gaps], name);
  }
  // T1、T2 的付款再来一行是重复，T9 的不是。
  const again = run({ orders: [P1, P0], flows: ['T1', 'T9'].map((no) => flow({ biz: `H-${no}`, sell: SELL, link: gate(no) })), batches: [batch] });
  assert.deepEqual([sourcesOf(again), gapsOf(again).filter((text) => /^H/.test(text))], [['P0 sell H-T9 date'], ['H-T1 repeat']]);
});

test('以前几张平盘单取了相同的主对账ID、并没有共用流水：其中一张这次改按原主对账ID 写，别的不跟着变', () => {
  const config = { general: { mainId: { source: 'order', field: '备注' } } };
  const orders = [order({ biz: 'P1', no: 'N1', main: 'M1', 备注: 'Z' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 200], buy: ['HKD', 1560], 备注: 'Z' })];
  const flows = [flow({ biz: 'F1', sell: SELL, link: T1 }), flow({ biz: 'F2', sell: ['USD', 200], link: gateway('T2', ['USD', 200], ['HKD', 1560]) })];
  const idsOf = (result) => Object.fromEntries([...result.query('SELECT biz_id, final_id FROM orders'), ...result.query('SELECT biz_id, final_id FROM flows')].map((row) => [row.biz_id, row.final_id]));
  const first = confirm(run({ config, orders, flows }));
  assert.deepEqual(idsOf(first), { P1: 'Z', P2: 'Z', F1: 'Z', F2: 'Z' });
  const second = run({ config, orders, flows: [...flows, flow({ biz: 'F3', buy: BUY, link: T1, main: 'M1' })], batches: [first] });
  assert.deepEqual(sourcesOf(second), ['P1 sell F1 prior', 'P1 buy F3 origin', 'P2 sell F2 prior']);
  assert.deepEqual(idsOf(second), { P1: 'M1', P2: 'Z', F1: 'M1', F2: 'Z', F3: 'M1' });
});

test('以前配过、对方这次不在的：说明里分开写为什么不在', async () => {
  const [duplicate, bill] = [order({ biz: 'P1', no: 'N1', sell: ['USD', 7] }), { no: 'B1', key: 'F1', done: true, 订单类型: '渠道账单' }];
  const paid = (more) => flow({ biz: 'F1', sell: SELL, ...more });
  const batch = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [paid()] }));
  const next = (input) => run({ channels: SELL_ONLY, ...input, batches: [batch] });
  const orders = { '这次不在': { orders: [P0] }, '这次不参与匹配': { orders: [P1], writeoffs: [writeoff({ no: 'N1', key: 'K1', hit: true })] }, '这次 BizId 为空或重复，认不准是哪一行': { orders: [P1, duplicate] },
    '这次不能自动配': { orders: [P1], writeoffs: [writeoff({ no: 'N1', key: 'K1' }), writeoff({ no: 'N1', key: 'K2', done: true })] } };
  for (const [text, input] of Object.entries(orders)) assert.equal(noteOf(flowGaps(next({ ...input, flows: [paid()] })), 'F1').split('。')[1], `平盘单 N1 ${text}`);
  const flows = { '这次不在': { flows: [] }, '这次还没有在第②步确认': { flows: [paid({ pending: true })] }, '这次不参与匹配': { flows: [paid()], writeoffs: [writeoff(bill)] }, '这次不能自动配': { flows: [paid({ type: 'FX-buy' })] } };
  for (const [text, input] of Object.entries(flows)) assert.equal(noteOf(orderGaps(next({ orders: [P1], ...input })), 'P1', 'sell').split('。')[1], `银行流水 F1 ${text}`);
  // 同一个业务订单号这次另有一行在：点名的是以前那一行，写上它的 BizId，不说成 N1 不在。
  const other = order({ biz: 'P9', no: 'N1' });
  assert.equal(noteOf(flowGaps(next({ orders: [other], flows: [paid()] })), 'F1'), `批次 ${batch.batchNo} 里已经配给平盘单 N1（主对账ID N1）。平盘单 N1（BizId P1）这次不在`);
  const both = confirm(run({ orders: [P1], flows: [paid({ link: T1 })] }));
  const late = (orders) => noteOf(flowGaps(run({ orders, flows: [flow({ biz: 'G1', buy: BUY, link: T1 })], batches: [both] })), 'G1');
  assert.match(late([other]), new RegExp(`调拨单 T1 的卖出在批次 ${both.batchNo} 里已经配给平盘单 N1（BizId P1），这次不在`));
  assert.match(late([P0]), new RegExp(`调拨单 T1 的卖出在批次 ${both.batchNo} 里已经配给平盘单 N1，这次不在`));
  // 几行同一个业务订单号的按 BizId 排，不看那次在表里的先后。
  const group = confirm(await adjustMatching(run({ channels: SELL_ONLY, orders: [other, P1], flows: [paid()] }), [P('P9', 'M'), P('P1', 'M'), F('F1', 'M')]));
  assert.match(noteOf(flowGaps(run({ channels: SELL_ONLY, orders: [order({ biz: 'P5', no: 'N1' })], flows: [paid()], batches: [group] })), 'F1'), /。平盘单 N1（BizId P1）、N1（BizId P9）这次不在$/);
});
