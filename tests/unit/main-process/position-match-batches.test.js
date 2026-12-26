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
  const odd = (biz, link) => flow({ biz, sell: ['USD', 101], link, recon: `R-${biz}`, type: 'Outbound&FX' });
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

test('调拨单的收款在两个批次里各配过一张平盘单：后到的付款不配，写明各在哪个批次', async () => {
  const P2 = order({ biz: 'P2', no: 'N2' });
  const into = (biz) => flow({ biz, buy: BUY, link: T1 });
  const first = confirm(run({ orders: [P1], flows: [into('G1')] }));
  const second = confirm(await adjustMatching(run({ orders: [P2], flows: [into('G2')], batches: [first] }), [P('P2', 'MAN'), F('G2', 'MAN')]));
  const result = run({ orders: [P1, P2], flows: [into('G1'), into('G2'), flow({ biz: 'F1', sell: SELL, link: T1 })], batches: [second, first] });
  const text = `调拨单 T1 的买入在批次 ${first.batchNo} 里已经配给平盘单 N1，在批次 ${second.batchNo} 里已经配给平盘单 N2，不止一张，分不出该配给哪张`;
  assert.deepEqual([noteOf(flowGaps(result), 'F1'), ...['P1', 'P2'].map((biz) => noteOf(orderGaps(result), biz, 'sell'))], [text, ...Array(2).fill(`流水 F1 的币种金额相同，但${text}`)]);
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

test('以前配过、对方这次不在的：说明里分开写为什么不在', () => {
  const [duplicate, bill] = [order({ biz: 'P1', no: 'N1', sell: ['USD', 7] }), { no: 'B1', key: 'F1', done: true, 订单类型: '渠道账单' }];
  const paid = (more) => flow({ biz: 'F1', sell: SELL, ...more });
  const batch = confirm(run({ channels: SELL_ONLY, orders: [P1], flows: [paid()] }));
  const next = (input) => run({ channels: SELL_ONLY, ...input, batches: [batch] });
  const orders = { '这次不在': { orders: [P0] }, '这次不参与匹配': { orders: [P1], writeoffs: [writeoff({ no: 'N1', key: 'K1', hit: true })] }, '这次 BizId 为空或重复，认不准是哪一行': { orders: [P1, duplicate] },
    '这次不能自动配': { orders: [P1], writeoffs: [writeoff({ no: 'N1', key: 'K1' }), writeoff({ no: 'N1', key: 'K2', done: true })] } };
  for (const [text, input] of Object.entries(orders)) assert.equal(noteOf(flowGaps(next({ ...input, flows: [paid()] })), 'F1').split('。')[1], `平盘单 N1 ${text}`);
  const flows = { '这次不在': { flows: [] }, '这次还没有在第②步确认': { flows: [paid({ pending: true })] }, '这次不参与匹配': { flows: [paid()], writeoffs: [writeoff(bill)] }, '这次不能自动配': { flows: [paid({ type: 'FX-buy' })] } };
  for (const [text, input] of Object.entries(flows)) assert.equal(noteOf(orderGaps(next({ orders: [P1], ...input })), 'P1', 'sell').split('。')[1], `银行流水 F1 ${text}`);
});
