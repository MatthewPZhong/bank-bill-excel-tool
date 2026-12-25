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

test('同一单号有两张内容不同的出账单：第二行流水后到，照常配自己那张；重复来的仍拦住', () => {
  const both = [gateway('OUT-1', SELL, BUY, 'outbound'), gateway('OUT-1', ...HALF, 'outbound')];
  const out = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], link: both, type: 'Outbound&FX', ...more });
  const P2 = order({ biz: 'P2', no: 'N2', sell: HALF[0], buy: HALF[1] });
  const orders = [P1, P2, order({ biz: 'P3', no: 'N3' }), order({ biz: 'P4', no: 'N4', sell: HALF[0], buy: HALF[1] })];
  const batchOf = (flows) => confirm(run({ channels: SELL_ONLY, orders: [P1, P2], flows }));
  const next = (batch, flows) => run({ channels: SELL_ONLY, orders, flows, batches: [batch] });
  const later = next(batchOf([out('F1', 100)]), [out('F1', 100), out('F2', 50)]);
  assert.deepEqual([sourcesOf(later), flowGaps(later)], [['P1 sell F1 prior', 'P2 sell F2 date'], []]);
  // 带手续费的也一样：单号上的金额与发生额比。
  const [Q1, Q2] = [order({ biz: 'Q1', no: 'M1', sell: ['USD', 101] }), order({ biz: 'Q2', no: 'M2', sell: ['USD', 51], buy: HALF[1] })];
  const withFee = run({ channels: SELL_ONLY, orders: [Q1, Q2], flows: [out('F1', 100, { fee: 1 }), out('F2', 50, { fee: 1 })], batches: [confirm(run({ channels: SELL_ONLY, orders: [Q1, Q2], flows: [out('F1', 100, { fee: 1 })] }))] });
  assert.deepEqual(sourcesOf(withFee), ['Q1 sell F1 prior', 'Q2 sell F2 date']);

  // 真的重复：又来一行 100；以前一行 150 付了两张，又来一行 50；两张都配过了，又来一行 50。另有同金额的 P3、P4 也不配。
  for (const [name, before, extra, known] of [['同金额再来一行', [out('F1', 100)], out('F1b', 100), 'F1'], ['一行付过两张', [out('F0', 150)], out('F2', 50), 'F0'], ['两张都配过', [out('F1', 100), out('F2', 50)], out('F3', 50), 'F1']]) {
    const result = next(batchOf(before), [...before, extra]);
    assert.deepEqual(gapsOf(result).filter((text) => text.startsWith('F')), [`${extra.biz} repeat`], name);
    assert.match(noteOf(flowGaps(result), extra.biz), new RegExp(`里已经配过银行流水 ${known}，两行是同一张网关单的同一边，可能重复`), name);
  }
  // 流水与网关单的金额本来就不同（一张单对一行流水，不要求相等）：与以前那一行的金额相同，也是重复。
  const odd = (biz, link) => flow({ biz, sell: ['USD', 101], link, type: 'Outbound&FX' });
  const P5 = order({ biz: 'P5', no: 'N5', sell: ['USD', 101] });
  const again = run({ channels: SELL_ONLY, orders: [P5, order({ biz: 'P6', no: 'N6', sell: ['USD', 101], buy: HALF[1] })], flows: [odd('F1', both.slice(0, 1)), odd('F1b', both)], batches: [confirm(run({ channels: SELL_ONLY, orders: [P5], flows: [odd('F1', both.slice(0, 1))] }))] });
  assert.deepEqual([sourcesOf(again), gapsOf(again).filter((text) => text.startsWith('F'))], [['P5 sell F1 prior'], ['F1b repeat']]);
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
  assert.match(noteOf(orderGaps(without), 'P9', 'sell'), /流水 F-out 的币种金额相同，但它在批次 \S+ 里已经配给平盘单 N1、N2/);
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
