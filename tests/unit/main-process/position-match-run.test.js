'use strict';

// 平盘对账数据匹配·运行：取数归类、不自动配的情形、配对落库、主对账ID、没有配上的原因（spec §4.2–§4.11）。配对规则本身见 backend/position-recon/data-matching-*.test.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { summarize } = require('../../../src/main-process/position-recon/data-matching/summary');
const { order, writeoff, gateway, flow, runMatching, matchedRows, pairsOf, orderGaps, flowGaps, gapsOf } = require('../../helpers/position-match-files');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-match-run-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const run = (input) => runMatching(dir, input);
const [SELL, BUY] = [['USD', 100], ['HKD', 780]];
const PAYOUT = '换汇下发类-逐笔核对';
const kindsOf = ({ query }, table) => Object.fromEntries(query(`SELECT biz_id AS biz, kind FROM ${table} ORDER BY biz_id`).map(({ biz, kind }) => [biz, kind]));
// 一张单两边各一行流水，对着同一张调拨单。
function traded(no, { sell = SELL, buy = BUY, day = '12-10', ...more } = {}) {
  const gate = gateway(`T-${no}`, sell, buy);
  return { orders: [order({ biz: no, no: `N-${no}`, sell, buy, settle: day, ...more })], flows: [flow({ biz: `${no}-out`, sell, link: gate, bill: day }), flow({ biz: `${no}-in`, buy, link: gate, bill: day })] };
}
const merge = (...parts) => ({ orders: parts.flatMap((part) => part.orders || []), flows: parts.flatMap((part) => part.flows || []) });

test('两边都有流水、日期相同的精准命中，主对账ID 写业务订单号', () => {
  const result = run(traded('P1'));
  assert.deepEqual(matchedRows(result), [
    { order: 'P1', side: 'sell', flow: 'P1-out', hit: 'exact', source: 'date', four: 1, gap: 0, many: 0, identity: 'transfer:T-P1', rule: null, note: '', id: 'N-P1' },
    { order: 'P1', side: 'buy', flow: 'P1-in', hit: 'exact', source: 'date', four: 1, gap: 0, many: 0, identity: 'transfer:T-P1', rule: null, note: '', id: 'N-P1' }
  ]);
  assert.deepEqual(gapsOf(result), []);
  assert.deepEqual(result.stats.matched, { full: 1, half: 0, none: 0 });
});

test('平盘单归类：已销账、以前已处理、买卖同币种、重复的行、渠道不核对，都不参与，合计等于总行数', () => {
  const result = run({
    channels: [{ channel: 'FX-A', method: '银行账单类-逐笔核对' }, { channel: 'FX-Z', method: '平盘账单类-汇总轧差核对' }],
    writeoffs: [writeoff({ no: 'N-off', hit: true }), writeoff({ no: 'N-old', done: true })],
    orders: [order({ biz: 'P-off', no: 'N-off' }), order({ biz: 'P-old', no: 'N-old' }), order({ biz: 'P-same', sell: ['CNY', 5], buy: ['CNH', 5] }), order({ biz: 'P-net', channel: 'FX-Z' }),
      order({ biz: 'P1', no: 'N1' }), order({ biz: 'P1', no: 'N1' })],
    flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY) })]
  });
  assert.deepEqual(result.query('SELECT biz_id AS biz, kind, same_as AS sameAs, final_id AS id FROM orders ORDER BY seq'), [
    { biz: 'P-off', kind: 'written-off', sameAs: null, id: '' }, { biz: 'P-old', kind: 'processed', sameAs: null, id: '' }, { biz: 'P-same', kind: 'same-currency', sameAs: null, id: '' },
    { biz: 'P-net', kind: 'channel', sameAs: null, id: '' }, { biz: 'P1', kind: 'matching', sameAs: null, id: 'N1' }, { biz: 'P1', kind: 'repeat', sameAs: 4, id: 'N1' }
  ]);
  assert.deepEqual(result.stats.orders, { total: 6, kinds: { matching: 1, repeat: 1, 'same-currency': 1, 'written-off': 1, processed: 1, channel: 1 } });
  assert.deepEqual(result.stats.unchecked, ['FX-Z']);
  assert.match(result.query("SELECT note FROM channels WHERE name = 'FX-Z'")[0].note, /汇总轧差/);
});

test('BizId 重复而内容不同、为空的，币种金额无效的，都不自动配', () => {
  const link = gateway('T1', SELL, BUY);
  const result = run({ orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P1', no: 'N2' }), order({ biz: '', no: 'N3' }), order({ biz: 'P4', no: 'N4', sell: ['USD', -100] }), order({ biz: 'P5', no: 'N5', buy: ['', 780] })],
    flows: [flow({ biz: 'F1', sell: SELL, link })] });
  assert.deepEqual(pairsOf(result), []);
  const reasons = result.query('SELECT o.order_no AS no, g.side, g.reason FROM order_gaps g JOIN orders o ON o.seq = g.oseq WHERE g.active = 1 ORDER BY o.seq, g.side DESC').map((row) => `${row.no} ${row.side} ${row.reason}`);
  assert.deepEqual(reasons, ['N1 sell biz-id', 'N1 buy biz-id', 'N2 sell biz-id', 'N2 buy biz-id', 'N3 sell biz-id', 'N3 buy biz-id', 'N4 sell invalid', 'N4 buy invalid', 'N5 sell invalid', 'N5 buy invalid']);
});

test('同一订单号在第①步只销了一部分：分不出是哪几行，不自动配', () => {
  const result = run({ writeoffs: [writeoff({ no: 'N1', hit: true }), writeoff({ no: 'N1' })], orders: [order({ biz: 'P1', no: 'N1' })], flows: traded('P1').flows });
  assert.deepEqual(gapsOf(result).slice(0, 2), ['P1 sell partly-written-off', 'P1 buy partly-written-off']);
});

test('第②步待确认的流水先归成一笔再给它留着平盘单，不给只比一边的：分成几行的、一行对几张单的、金额与网关单不同的、手续费认不出的', () => {
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  const [T1, T2] = [gateway('T1', SELL, BUY), gateway('T2', ['USD', 50], ['HKD', 390])];
  const wait = (biz, amount, more = {}) => flow({ biz, sell: ['USD', amount], link: T1, pending: true, ...more });
  const sub = (biz, amount, more = {}) => wait(biz, amount, { recon: 'R1', merged: true, partial: true, ...more });
  const [P1, P2, P3] = [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 50], buy: ['HKD', 390] }), order({ biz: 'P3', no: 'N3', sell: ['USD', 150], buy: ['HKD', 1170] })];
  // F9 没有网关单，只比得了卖出：另有待确认的流水四个值都对得上时，不给它。
  const left = (flows, { orders = [P1], amount = 100 } = {}) => { const result = run({ channels, orders, flows: [flow({ biz: 'F9', sell: ['USD', amount] }), ...flows] }); return [pairsOf(result), flowGaps(result).find(({ flow: biz }) => biz === 'F9')?.reason]; };
  const taken = [['P1 sell F9'], undefined];
  assert.deepEqual(left([]), taken);
  assert.deepEqual(left([wait('F1', 100)]), [[], 'one-side']);
  assert.deepEqual(left([sub('F1', 40), sub('F2', 60)]), [[], 'one-side'], '两行合起来是一笔');
  assert.deepEqual(left([sub('F1', 40), sub('F2', 60, { pending: false })]), [[], 'one-side'], '有一行已经确认');
  assert.deepEqual(left([sub('F1', 40), sub('F2', 60, { link: [] })]), [[], 'one-side'], '有一行没有带着网关单');
  assert.deepEqual(left([wait('F1', 150, { link: [T1, T2] })], { orders: [P1, P2] }), [[], 'one-side'], '一行抵两张单，平盘单是分开的两张');
  assert.deepEqual(left([wait('F1', 150, { link: [T1, T2] })], { orders: [P3], amount: 150 }), [[], 'one-side'], '一行抵两张单，平盘单是合计的一张');
  assert.deepEqual(left([wait('F1', 40)]), [[], 'one-side'], '金额与网关单不同，按网关单自己的四个值');
  assert.deepEqual(left([wait('F1', 99, { fee: 1 })]), [[], 'one-side'], '含手续费才等于');
  assert.deepEqual(left([wait('F1', 100, { fee: 'bad' })]), [[], 'one-side'], '手续费认不出');
  // 四个值不同的、没有网关单的，不用留。
  assert.deepEqual(left([wait('F1', 100, { link: gateway('T7', SELL, ['HKD', 790]) })]), taken);
  assert.deepEqual(left([wait('F1', 100, { link: [] })]), taken);
});

test('流水归类：待确认的、换汇下发渠道的收款、已销账的渠道账单都不参与', () => {
  const gate = gateway('T1', SELL, BUY);
  const result = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1', no: 'N1' })],
    writeoffs: [writeoff({ no: 'Q1', key: 'F-bill', hit: true, 订单类型: '渠道账单' })],
    flows: [flow({ biz: 'F-out', sell: SELL, link: gate }), flow({ biz: 'F-in', buy: BUY, link: gate }), flow({ biz: 'F-wait', sell: SELL, link: gate, pending: true }), flow({ biz: 'F-bill', sell: ['USD', 3] })] });
  assert.deepEqual(kindsOf(result, 'flows'), { 'F-out': 'matching', 'F-in': 'receipt', 'F-wait': 'pending', 'F-bill': 'written-off' });
  assert.deepEqual(pairsOf(result), ['P1 sell F-out']);
  assert.deepEqual(gapsOf(result), []);
  assert.deepEqual(result.stats.matched, { full: 1, half: 0, none: 0 }); // 只核对卖出边，这一边命中就算齐
});

test('处理过的渠道账单，业务主键对不上流水的看主对账单号：方向、币种、金额也相同、只有一行才剔除，剔除不了的计数', () => {
  const bill = (recon, side, cur, amount, more = {}) => writeoff({ no: `B-${recon}`, done: true, 订单类型: '渠道账单', 主对账单号: recon, [side === 'sell' ? '卖出币种' : '买入币种']: cur, [side === 'sell' ? '卖出金额' : '买入金额']: amount, ...more });
  const kindOf = (writeoffs, flows) => { const result = run({ orders: [order({ biz: 'P1' })], writeoffs: [writeoffs].flat(), flows }); return [Object.values(kindsOf(result, 'flows')).join(), result.stats.missingBills]; };
  const paid = (more = {}) => flow({ biz: 'F1', sell: ['USD', 100], recon: 'R1', ...more });
  assert.deepEqual(kindOf(bill('R1', 'sell', 'USD', '100.00'), [paid()]), ['processed', 0]);
  assert.deepEqual(kindOf({ ...bill('R1', 'sell', 'USD', '100'), done: false, hit: true }, [paid()]), ['written-off', 0]);
  assert.deepEqual(kindOf(bill('R1', 'sell', 'USD', '101'), [paid({ fee: 1 })]), ['processed', 0], '加上手续费才相等');
  assert.deepEqual(kindOf(bill('R1', 'buy', 'CNH', '100'), [paid({ sell: null, buy: ['CNY', 100] })]), ['processed', 0], 'CNY 与 CNH 算同一币种');
  // 买卖两边各一行流水。
  assert.deepEqual(kindOf(bill('R1', 'sell', 'USD', '100', { 买入币种: 'HKD', 买入金额: '780' }), [paid(), flow({ biz: 'F2', buy: BUY, recon: 'R1' })]), ['processed,processed', 0]);
  // 有一样不同的不剔除。
  for (const [name, item] of Object.entries({ 单号: bill('R2', 'sell', 'USD', '100'), 方向: bill('R1', 'buy', 'USD', '100'), 币种: bill('R1', 'sell', 'EUR', '100'), 金额: bill('R1', 'sell', 'USD', '99'), 没处理过: { ...bill('R1', 'sell', 'USD', '100'), done: false } })) {
    assert.deepEqual(kindOf(item, [paid()]), ['matching', name === '没处理过' ? 0 : 1], name);
  }
  assert.deepEqual(kindOf(bill('R1', 'sell', 'USD', '100'), [paid(), paid({ biz: 'F2' })]), ['matching,matching', 1], '有两行，分不出是哪行');
  assert.deepEqual(kindOf(bill('/', 'sell', 'USD', '100'), [paid({ recon: '/' })]), ['matching', 1], '「/」当成没有');
  // 流水找到了、只是归在别的类里：不用剔除，也不算找不到。
  assert.deepEqual(kindOf(bill('R1', 'sell', 'USD', '100'), [paid({ pending: true })]), ['pending', 0]);
  assert.deepEqual(kindOf(writeoff({ no: 'B', key: 'F1', done: true, 订单类型: '渠道账单' }), [paid({ pending: true })]), ['pending', 0]);
  // 剔除了的流水不再参加字段规则：它指着的平盘单照常按日期配给别的流水。
  const ruled = run({ config: { general: { rules: [{ side: 'sell', enabled: true, conditions: [{ field: 'CustomerRef', operator: '等于', orderField: '备注' }] }] } }, orders: [order({ biz: 'P1', 备注: 'SO-1' })],
    writeoffs: [bill('R1', 'sell', 'USD', '100')], flows: [paid({ CustomerRef: 'SO-1' }), paid({ biz: 'F2', recon: 'R2' })] });
  assert.deepEqual([pairsOf(ruled), Object.values(kindsOf(ruled, 'flows'))], [['P1 sell F2'], ['processed', 'matching']]);
});

test('CNY 与 CNH 算同一币种', () => {
  const result = run({ orders: [order({ biz: 'P1', buy: ['CNH', 700] })], flows: [flow({ biz: 'F1', buy: ['CNY', 700], link: gateway('T1', SELL, ['CNY', 700]) })] });
  assert.deepEqual(pairsOf(result), ['P1 buy F1']);
});

test('手续费：含手续费的金额相等才命中，差的正好是手续费的单独归一类', () => {
  const gate = gateway('T1', SELL, BUY);
  const kept = run({ orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: ['USD', 99], fee: 1, link: gate })] });
  assert.deepEqual(pairsOf(kept), ['P1 sell F1']);
  const less = run({ orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: SELL, fee: 1, link: gate })] });
  assert.deepEqual(pairsOf(less), []);
  assert.deepEqual(gapsOf(less).filter((text) => !text.includes('buy')), ['P1 sell fee', 'F1 fee']);
  assert.match(flowGaps(less)[0].note, /差 1，正好是手续费/);
  const bad = run({ orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: SELL, fee: 'bad', link: gate })] });
  assert.equal(flowGaps(bad)[0].reason, 'fee-invalid');
});

test('金额不同的写明最接近的平盘单与差额', () => {
  const result = run({ orders: [order({ biz: 'P1', no: 'N1' })], flows: [flow({ biz: 'F1', sell: ['USD', 90], link: gateway('T1', ['USD', 90], BUY) })] });
  assert.equal(flowGaps(result)[0].reason, 'amount');
  assert.match(flowGaps(result)[0].note, /平盘单 N1.*差 10$/);
  assert.match(orderGaps(result).find(({ side }) => side === 'sell').note, /流水 F1.*差 10$/);
});

test('迟付 20 天的不会盖住另一张单：晚 1 天的先配，迟付的那张留在不平表里', () => {
  const link = (no) => gateway(no, SELL, BUY);
  const result = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1', no: 'SO-1', settle: '12-01' }), order({ biz: 'P2', no: 'SO-2', settle: '12-10' })],
    flows: [flow({ biz: 'F-late', sell: SELL, link: link('T1'), bill: '12-21' }), flow({ biz: 'F-next', sell: SELL, link: link('T2'), bill: '12-11' })] });
  assert.deepEqual(pairsOf(result), ['P2 sell F-next']);
  assert.deepEqual(gapsOf(result), ['P1 sell date-range', 'F-late date-range']);
  assert.match(orderGaps(result)[0].note, /晚 20 天，超出日期范围/);
});

test('一笔由几行已合并的子账单组成：合计相等才配，每行写同一个主对账ID；不齐的整笔不配', () => {
  const gate = gateway('T1', SELL, BUY);
  const part = (biz, amount, more) => flow({ biz, sell: ['USD', amount], link: gate, recon: 'R1', merged: true, ...more });
  const result = run({ orders: [order({ biz: 'P1', no: 'N1' })], flows: [part('F1', 40), part('F2', 60, { bill: '12-12' })] });
  assert.deepEqual(matchedRows(result).map(({ order: biz, flow: item, hit, gap, id }) => [biz, item, hit, gap, id]), [['P1', 'F1', 'fuzzy', 2, 'N1'], ['P1', 'F2', 'fuzzy', 2, 'N1']]);
  const broken = run({ orders: [order({ biz: 'P1' })], flows: [part('F1', 40, { partial: true }), part('F2', 60, { partial: true })] });
  assert.deepEqual(flowGaps(broken).map(({ flow: biz, reason }) => [biz, reason]), [['F1', 'merged-incomplete'], ['F2', 'merged-incomplete']]);
  // 同一笔里有一行方向与种类相反，剩下的也凑不齐。
  const wrong = run({ orders: [order({ biz: 'P1' })], flows: [part('F1', 40), part('F2', 60, { type: 'FX-buy' })] });
  assert.deepEqual(flowGaps(wrong).map(({ flow: biz, reason }) => [biz, reason]), [['F1', 'merged-incomplete'], ['F2', 'type-direction']]);
});

test('重复付款只认一行，另一行写明可能重复', () => {
  const gate = gateway('T1', SELL, BUY);
  const result = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: SELL, link: gate, bill: '12-12' }), flow({ biz: 'F2', sell: SELL, link: gate })] });
  assert.deepEqual(pairsOf(result), ['P1 sell F2']);
  assert.deepEqual(flowGaps(result).map(({ flow: biz, reason, note }) => [biz, reason, note]), [['F1', 'repeat', '与流水 F2 是同一笔，只认一行']]);
});

test('一行流水对几张单：拆开都找得到就整组命中，写同一个主对账ID（最小的业务订单号）', () => {
  const [one, two] = [gateway('T1', SELL, BUY), gateway('T2', ['USD', 50], ['HKD', 390])];
  const input = { channels: [{ channel: 'FX-A', method: PAYOUT }], flows: [flow({ biz: 'F1', sell: ['USD', 150], link: [one, two] })] };
  const result = run({ ...input, orders: [order({ biz: 'P1', no: 'N9' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 50], buy: ['HKD', 390] })] });
  assert.deepEqual(matchedRows(result).map(({ order: biz, flow: item, id }) => [biz, item, id]), [['P1', 'F1', 'N2'], ['P2', 'F1', 'N2']]);
  assert.equal(result.stats.shared, 0); // 共用一行流水的，不算“互不相干的单写成同一个值”
  // 有一张找不到的，整组不配，写明缺哪一张。
  const absent = run({ ...input, orders: [order({ biz: 'P1', no: 'N9' })] });
  assert.deepEqual(gapsOf(absent), ['P1 sell none', 'F1 none']);
  assert.match(flowGaps(absent)[0].note, /T1、T2 共用流水.*T2 没有卖出 USD 50、买入 HKD 390 的平盘单/);
  // 按合计找到一张的，也算命中。
  const total = run({ ...input, orders: [order({ biz: 'P3', no: 'N3', sell: ['USD', 150], buy: ['HKD', 1170] })] });
  assert.deepEqual(pairsOf(total), ['P3 sell F1']);
});

test('流水到了、只是不能自动配：平盘单这头也点名那一行，不写成没有流水', () => {
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  const [one, two] = [gateway('T1', SELL, BUY), gateway('T2', ['USD', 50], ['HKD', 390])];
  const noteWith = (flows, more = {}) => { const result = run({ channels, orders: [order({ biz: 'P1' })], flows, ...more }); return orderGaps(result).map(({ side, reason, note }) => `${side} ${reason} ${note}`); };
  assert.deepEqual(noteWith([flow({ biz: 'F1', sell: SELL, fee: 'bad', link: one })]), ['sell none 币种金额相同的有流水 F1，不能自动配：手续费认不出']);
  assert.deepEqual(noteWith([flow({ biz: 'F1', sell: ['USD', 60], link: one }), flow({ biz: 'F2', sell: ['USD', 30], link: one })]), ['sell none 币种金额相同的有网关单 T1，它的流水 F1、F2，不能自动配：与网关单对不上']);
  assert.deepEqual(noteWith([flow({ biz: 'F1', sell: ['USD', 150], link: [one, two] })]), ['sell none 对得上的有流水 F1（网关单 T1），但 T1、T2 共用流水，要整组都配上：T2 没有卖出 USD 50、买入 HKD 390 的平盘单；也没有合计卖出 USD 150、买入 HKD 1170 的平盘单']);
  // 调拨单的收款配上了，付款那一行的手续费认不出：不能说那边没有流水。
  assert.deepEqual(noteWith([flow({ biz: 'F1', sell: SELL, fee: 'bad', link: one }), flow({ biz: 'F2', buy: BUY, link: one })], { channels: undefined }), ['sell none 调拨单 T1 的卖出那边是流水 F1，不能自动配：手续费认不出']);
  assert.deepEqual(noteWith([flow({ biz: 'F2', buy: BUY, link: one })], { channels: undefined }), ['sell none 调拨单 T1 的卖出那边没有流水']);
});

test('没有网关单的流水只比自己这一边，写明只比了一边；另一边各不相同时不猜', () => {
  const only = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: SELL, note: 'account' })] });
  assert.deepEqual(matchedRows(only).map(({ four, identity }) => [four, identity]), [[0, '']]);
  assert.equal(only.stats.oneSide, 1);
  assert.equal(only.query('SELECT note FROM flows')[0].note, 'account');
  const unclear = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', buy: ['HKD', 781] })], flows: [flow({ biz: 'F1', sell: SELL })] });
  assert.deepEqual(gapsOf(unclear), ['P1 sell one-side', 'P2 sell one-side', 'F1 one-side']);
  assert.match(flowGaps(unclear)[0].note, /平盘单 N1、平盘单 N2 的另一边各不相同/);
});

test('第②步还没确认、四个值都相同的流水：只比一边的不抢它的单', () => {
  const result = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1', no: 'N1' })],
    flows: [flow({ biz: 'F-wait', sell: SELL, link: gateway('T1', SELL, BUY), pending: true }), flow({ biz: 'F1', sell: SELL })] });
  assert.deepEqual(gapsOf(result), ['P1 sell one-side', 'F1 one-side']);
});

test('字段规则：只指到一张的算精准，指到的没配成时写明原因，规则没对上的按日期配并注明', () => {
  const config = { general: { rules: [{ side: 'sell', enabled: true, conditions: [{ field: 'CustomerRef', operator: '等于', orderField: 'BankRef(SELL)' }] }] } };
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  const orders = [order({ biz: 'P1', no: 'N1', 'BankRef(SELL)': 'R1' }), order({ biz: 'P2', no: 'N2' })];
  const link = (no) => gateway(no, SELL, BUY);
  const result = run({ channels, config, orders, flows: [flow({ biz: 'F1', sell: SELL, link: link('T1'), bill: '12-20', CustomerRef: 'R1' }), flow({ biz: 'F2', sell: SELL, link: link('T2') })] });
  assert.deepEqual(matchedRows(result).map(({ order: biz, flow: item, hit, source, rule, gap, note }) => [biz, item, hit, source, rule, gap, note]),
    [['P1', 'F1', 'exact', 'rule', 1, 10, ''], ['P2', 'F2', 'exact', 'date', null, 0, '字段规则没对上']]);
  // 指到的那张金额不同：不改配给别的单，两头都写明。
  const failed = run({ channels, config, orders, flows: [flow({ biz: 'F1', sell: ['USD', 90], link: gateway('T1', ['USD', 90], BUY), CustomerRef: 'R1' }), flow({ biz: 'F2', sell: SELL, link: link('T2') })] });
  assert.deepEqual(pairsOf(failed), ['P2 sell F2']);
  assert.deepEqual(gapsOf(failed), ['P1 sell rule-failed', 'F1 rule-failed']);
  assert.match(flowGaps(failed)[0].note, /第 1 组指到平盘单 N1：平盘单 N1 的卖出是 USD 100，与流水 USD 90 不同，差 10$/);
  assert.equal(orderGaps(failed)[0].note, '字段规则第 1 组有流水 F1 指到它：流水 F1 是 USD 90，与平盘单的卖出 USD 100 不同，差 10');
});

test('字段规则指到的平盘单订单号不同，只当筛选条件，精准还是模糊看日期；同一订单号的几行仍算只指到一张', () => {
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  // F1 晚两天：只指到一张的算精准，否则是模糊。
  const hitOf = (operator, refs, nos, value) => matchedRows(run({ channels, config: { general: { mainId: { source: 'flow', field: 'BizId' }, rules: [{ side: 'sell', enabled: true, conditions: [{ field: 'CustomerRef', operator, orderField: 'BankRef(SELL)' }] }] } },
    orders: refs.map((ref, index) => order({ biz: `P${index + 1}`, no: nos[index], 'BankRef(SELL)': ref })), flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY), bill: '12-12', CustomerRef: value })] })).map(({ order: biz, hit, source }) => `${biz} ${hit} ${source}`);
  assert.deepEqual(hitOf('等于', ['R1', 'R2'], ['N1', 'N2'], 'R1'), ['P1 exact rule']);
  assert.deepEqual(hitOf('等于', ['R1', 'R1'], ['N1', 'N2'], 'R1'), ['P1 fuzzy rule'], '两张单取值相同');
  assert.deepEqual(hitOf('等于', ['R1', 'R1'], ['N1', 'N1'], 'R1'), ['P1 exact rule']);
  assert.deepEqual(hitOf('等于', ['R1', 'R1'], ['', ''], 'R1'), ['P1 fuzzy rule'], '单号为空的按行算');
  // 一行流水指到两个取值。
  assert.deepEqual(hitOf('包含', ['R1', 'S2'], ['N1', 'N2'], 'R1 S2'), ['P1 fuzzy rule']);
  assert.deepEqual(hitOf('包含', ['R1', 'S2'], ['N1', 'N1'], 'R1 S2'), ['P1 exact rule']);
});

test('用「包含」的规则取值太多、指到的太多时停下，点名是第几组', () => {
  const rule = (operator, orderField) => ({ side: 'sell', enabled: true, conditions: [{ field: 'CustomerRef', operator, orderField }] });
  const config = { general: { rules: [rule('等于', 'BankRef(SELL)'), rule('包含', '备注')] } };
  const world = (left, right) => ({ config, orders: Array.from({ length: right }, (_item, index) => order({ biz: `P${index}`, 备注: `R${index}` })), flows: Array.from({ length: left }, (_item, index) => flow({ biz: `F${index}`, sell: SELL, CustomerRef: `R${index}` })) });
  const tooMany = /换汇渠道「FX-A」的字段规则第 2 组用「包含」比较的不同取值超过 2 个/;
  assert.throws(() => run({ ...world(3, 1), limits: { maxValues: 2 } }), tooMany);
  assert.throws(() => run({ ...world(1, 3), limits: { maxValues: 2 } }), tooMany);
  assert.throws(() => run({ ...world(3, 3), limits: { maxLinks: 2 } }), /换汇渠道「FX-A」的字段规则第 2 组指到的平盘单太多（超过 2 组）/);
  assert.equal(matchedRows(run({ ...world(3, 3), limits: { maxValues: 3, maxLinks: 3 } })).length, 3, '恰好到上限的照常比');
});

test('流水写着的单号认最长的那个：那张单不参加匹配时，也不改指到单号更短的', () => {
  // CustomerRef 包含业务订单号，MerchantId 也要相同。
  const conditions = [{ field: 'CustomerRef', operator: '包含', orderField: '业务订单号' }, { field: 'MerchantId', operator: '等于', orderField: 'MerchantId(SELL)' }];
  const input = { channels: [{ channel: 'FX-A', method: PAYOUT }], config: { general: { rules: [{ side: 'sell', enabled: true, conditions }] } }, flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY), bill: '12-12', CustomerRef: 'pay SO-12', MerchantId: 'M1' })] };
  const one = order({ biz: 'P1', no: 'SO-1', 'MerchantId(SELL)': 'M1' });
  const twelve = (more = {}) => order({ biz: 'P12', no: 'SO-12', 'MerchantId(SELL)': 'M1', ...more });
  const matchOf = (more) => { const { hit, source, rule, note } = matchedRows(run({ ...input, ...more }))[0]; return [hit, source, rule, note]; };
  const byDate = ['fuzzy', 'date', null, '字段规则没对上'];
  assert.deepEqual(matchOf({ orders: [one] }), ['exact', 'rule', 1, '']);
  assert.deepEqual(matchOf({ orders: [one, twelve()], writeoffs: [writeoff({ no: 'SO-12', hit: true })] }), byDate, '已销账');
  assert.deepEqual(matchOf({ orders: [one, twelve()], writeoffs: [writeoff({ no: 'SO-12', done: true })] }), byDate, '以前已处理');
  assert.deepEqual(matchOf({ orders: [one, twelve({ sell: ['CNY', 1], buy: ['CNH', 1] })] }), byDate, '买卖同币种');
  assert.deepEqual(matchOf({ orders: [one, twelve({ 'MerchantId(SELL)': null, sell: ['USD', 7] })] }), byDate, 'MerchantId 为空');
});

test('原主对账ID 相同的先配，不受日期限制，保留原值；指着组外的不混进来', () => {
  const result = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1', no: 'N1', main: 'OLD-1' }), order({ biz: 'P2', no: 'N2' })],
    flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY), bill: '12-28', main: 'OLD-1' }), flow({ biz: 'F2', sell: SELL, link: gateway('T2', SELL, BUY), main: '/' })] });
  assert.deepEqual(matchedRows(result).map(({ order: biz, flow: item, hit, source, gap, id }) => [biz, item, hit, source, gap, id]), [['P1', 'F1', 'fuzzy', 'origin', 18, 'OLD-1'], ['P2', 'F2', 'exact', 'date', 0, 'N2']]);
  assert.deepEqual(result.stats.overwritten, { orders: 0, flows: 0 });
});

test('主对账ID 取别的字段：取到空值退回业务订单号；都没有值的不算命中', () => {
  const pick = (source, field) => ({ general: { mainId: { source, field } } });
  const channels = [{ channel: 'FX-A', method: '银行账单类-逐笔核对' }];
  const input = traded('P1', { 备注: 'MEMO-1' });
  const idsOf = (result) => result.query('SELECT final_id AS id FROM orders UNION ALL SELECT final_id FROM flows').map(({ id }) => id);
  assert.deepEqual(idsOf(run({ ...input, channels, config: pick('order', '备注') })), ['MEMO-1', 'MEMO-1', 'MEMO-1']);
  assert.deepEqual(idsOf(run({ ...traded('P1'), channels, config: pick('order', '备注') })), ['N-P1', 'N-P1', 'N-P1']);
  // 取流水的，两边都有时用卖出那笔。
  assert.deepEqual(idsOf(run({ ...input, channels, config: pick('flow', 'BizId') })), ['P1-out', 'P1-out', 'P1-out']);
  const blank = run({ ...traded('P1', { no: '' }), channels });
  assert.deepEqual(pairsOf(blank), []);
  assert.deepEqual(gapsOf(blank), ['P1 sell no-main-id', 'P1 buy no-main-id', 'P1-in no-main-id', 'P1-out no-main-id']);
});

test('互不相干的几张单写成同一个主对账ID 的要点名；同一订单号有几行的只计数', () => {
  const input = merge(traded('P1', { 备注: 'SAME' }), traded('P2', { 备注: 'SAME', sell: ['USD', 200], buy: ['HKD', 1560] }), traded('P3', { sell: ['USD', 300], buy: ['HKD', 2340], no: 'N-P1' }));
  const result = run({ ...input, config: { general: { mainId: { source: 'order', field: '备注' } } } });
  assert.deepEqual([result.stats.shared, result.stats.sharedNames, result.stats.sameNo], [1, ['SAME'], 1]);
});

test('借贷方向认不出、FundType 与方向相反的不自动配', () => {
  const result = run({ orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: SELL, dir: 0 }), flow({ biz: 'F2', sell: SELL, type: 'FX-buy' }), flow({ biz: 'F3', sell: ['', 100] }), flow({ biz: 'F4', sell: ['USD', null], dir: 0 })] });
  assert.deepEqual(flowGaps(result).map(Object.values), [['F1', 'direction', '借贷方向或发生额判不出'], ['F2', 'type-direction', 'FundType「FX-buy」应当是 Credit，这一行是 Debit'], ['F3', 'direction', 'Currency 为空'],
    ['F4', 'direction', '借贷方向或发生额判不出']]);
  assert.deepEqual(pairsOf(result), []);
});

test('启用的日期整列都认不出、又没有别的能用的，停下并点名；还有别的能用的继续', () => {
  const config = { general: { dates: { sell: { exact: { value: { enabled: false } }, fuzzy: { value: { enabled: false } } }, buy: { exact: { value: { enabled: false } }, fuzzy: { value: { enabled: false } } } } } };
  assert.throws(() => run({ ...traded('P1'), config, flows: [flow({ biz: 'F1', sell: SELL, bill: null, value: '12-10' })] }), /卖出：银行流水的 BillDate整列都认不出日期/);
  const partly = run({ orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY), bill: null, value: '12-11' })] });
  assert.deepEqual(pairsOf(partly), ['P1 sell F1']);
  assert.deepEqual(partly.stats.unreadable, [{ label: '银行流水的 BillDate', rows: 1, channels: [{ name: 'FX-A', rows: 1 }] }]);
  // 流水的两边相加；平盘单的两边是同一张单，只算一次。
  const blanks = run({ orders: [order({ biz: 'P1', settle: null }), order({ biz: 'P2' })], flows: [flow({ biz: 'F1', sell: SELL, bill: null, value: '12-10' }), flow({ biz: 'F2', buy: BUY, bill: null, value: '12-10' })] });
  assert.deepEqual(blanks.stats.unreadable.map(({ label, rows }) => [label, rows]), [['银行流水的 BillDate', 2], ['平盘单的交割日期', 1], ['平盘单的账单日期', 1]]);
});

test('一张单有一边模糊，整张算模糊；一行流水付几张单、有一张差几天，这一行也算模糊', () => {
  const hitsOf = ({ query }) => Object.fromEntries(query('SELECT biz_id AS biz, hit FROM orders UNION ALL SELECT biz_id, hit FROM flows ORDER BY 1').map(({ biz, hit }) => [biz, hit]));
  const gate = gateway('T1', SELL, BUY);
  const sides = run({ orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F-out', sell: SELL, link: gate }), flow({ biz: 'F-in', buy: BUY, link: gate, bill: '12-12' })] });
  assert.deepEqual(hitsOf(sides), { P1: 'fuzzy', 'F-out': 'exact', 'F-in': 'fuzzy' });
  assert.deepEqual(sides.stats.hit, { exact: 1, fuzzy: 1, manual: 0 });
  const [one, two] = [['USD', 60], ['USD', 40]];
  const shared = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1', no: 'N1', sell: one, buy: ['HKD', 468] }), order({ biz: 'P2', no: 'N2', sell: two, buy: ['HKD', 312], settle: '12-08' })],
    flows: [flow({ biz: 'F1', sell: SELL, link: [gateway('T1', one, ['HKD', 468]), gateway('T2', two, ['HKD', 312])] })] });
  assert.deepEqual(hitsOf(shared), { P1: 'exact', P2: 'fuzzy', F1: 'fuzzy' });
});

test('统计：退回类只数命中的；同一订单号有几行，都命中了才计数', () => {
  const back = (biz, type, amount) => flow({ biz, buy: ['HKD', amount], type });
  const bought = (biz, amount) => order({ biz, sell: ['USD', 1], buy: ['HKD', amount] });
  const { stats } = run({ orders: [bought('P1', 1), bought('P2', 2), bought('P3', 3), bought('P4', 4)], flows: [back('F1', 'WireReturn&FX', 1), back('F2', 'Reversal&FX', 2), back('F3', 'Inbound&FX', 3), back('F4', 'FX-buy', 4), back('F5', 'WireReturn&FX', 5)] });
  assert.deepEqual([stats.returned, stats.flowRows], [2, { hits: 4, gaps: 1 }]);
  const sameNo = (day) => run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N1', settle: day }), order({ biz: 'P3', no: 'N3', sell: ['USD', 9] })],
    flows: ['T1', 'T2'].map((no) => flow({ biz: `F-${no}`, sell: SELL, link: gateway(no, SELL, BUY) })) }).stats.sameNo;
  assert.deepEqual([sameNo('12-11'), sameNo('10-01')], [1, 0]);
});

test('从头核对：结果文件里有一处对不上就停下，不出结果', () => {
  const input = merge(traded('P1'), { orders: [order({ biz: 'P2', no: 'N2', sell: ['USD', 7], buy: ['EUR', 6] })], flows: [flow({ biz: 'F9', sell: ['USD', 3] })] });
  const result = run(input);
  const check = (sql, expected = null) => {
    const file = path.join(result.dir, 'broken.sqlite');
    fs.copyFileSync(result.resultPath, file);
    const db = new DatabaseSync(file);
    try { db.exec(sql); return summarize(db, { checkCancel() {}, expected }); } finally { db.close(); }
  };
  const counts = { orders: 2, flows: 3, pending: 0 };
  assert.deepEqual(check('SELECT 1', counts).matched, { full: 1, half: 0, none: 1 });
  const seq = "(SELECT seq FROM orders WHERE biz_id = 'P2')";
  const id = (biz) => `(SELECT id FROM flows WHERE biz_id = '${biz}')`;
  for (const [name, sql, message] of [
    ['平盘单的一边没有结论', `DELETE FROM order_gaps WHERE oseq = ${seq} AND side = 'buy'`, /平盘单 N2 的一边既不算命中也不算不平/],
    ['平盘单的一边有两条原因', `INSERT INTO order_gaps (oseq, side, auto, active, reason, note) VALUES (${seq}, 'buy', 0, 1, 'none', '')`, /平盘单 N2 的一边既不算命中也不算不平/],
    ['命中的一边又算不平', "INSERT INTO order_gaps (oseq, side, auto, active, reason, note) SELECT seq, 'buy', 1, 1, 'none', '' FROM orders WHERE biz_id = 'P1'", /平盘单 N-P1 的一边既不算命中也不算不平/],
    ['不核对的一边有不平', "UPDATE channels SET sides = '[\"sell\"]'", /平盘单 N-P1 有不核对的一边/],
    ['不核对的一边有配对', "UPDATE channels SET sides = '[\"sell\"]'; DELETE FROM order_gaps WHERE side = 'buy'", /平盘单 N-P1 有不核对的一边/],
    ['平盘单没写主对账ID', "UPDATE orders SET final_id = '' WHERE biz_id = 'P1'", /平盘单 N-P1 的主对账ID 与命中不一致/],
    ['流水没有结论', `DELETE FROM flow_gaps WHERE flow = ${id('F9')}`, /银行流水 F9 既不算命中也不算不平/],
    ['流水有两条原因', `INSERT INTO flow_gaps (flow, auto, active, reason, note) VALUES (${id('F9')}, 0, 1, 'none', '')`, /银行流水 F9 既不算命中也不算不平/],
    ['命中的流水又算不平', `INSERT INTO flow_gaps (flow, auto, active, reason, note) VALUES (${id('P1-in')}, 1, 1, 'none', '')`, /银行流水 P1-in 既不算命中也不算不平/],
    ['流水没写主对账ID', "UPDATE flows SET final_id = '' WHERE biz_id = 'P1-in'", /银行流水 P1-in 的主对账ID 与命中不一致/],
    ['两头主对账ID 不同', "UPDATE flows SET final_id = 'X' WHERE biz_id = 'P1-in'", /平盘单 N-P1 与银行流水 P1-in 配在一起，渠道、方向或主对账ID 却不同/],
    ['金额不等', "UPDATE orders SET buy_amt = '781' WHERE biz_id = 'P1'", /主对账ID N-P1 自动命中的平盘单合计 HKD 781，银行流水含手续费合计 HKD 780，不相等/],
    ['币种不同', "UPDATE orders SET buy_cur = 'EUR' WHERE biz_id = 'P1'", /平盘单合计 EUR 780，银行流水含手续费合计 HKD 780，不相等/]
  ]) assert.throws(() => check(sql), message, name);
  for (const [key, message] of [['orders', /第①步批次里有 9 张平盘单，归类后是 2 张/], ['flows', /第②步批次里有 9 行银行流水，归类后是 3 行/], ['pending', /第②步批次里有 9 行待确认的银行流水，这里是 0 行/]]) assert.throws(() => check('SELECT 1', { ...counts, [key]: 9 }), message);
});

test('渠道汇总：每个渠道、边、币种命中加不平等于参与', () => {
  const result = run(merge(traded('P1'), { orders: [order({ biz: 'P2', sell: ['USD', 7], buy: ['EUR', 6] })], flows: [flow({ biz: 'F9', sell: ['USD', 3] })] }));
  assert.deepEqual(result.query('SELECT side, cur, order_hits, order_hit_amt, order_gaps, order_gap_amt, flow_hits, flow_hit_amt, flow_gaps, flow_gap_amt FROM totals ORDER BY side DESC, cur').map(Object.values), [
    ['sell', 'USD', 1, '100', 1, '7', 1, '100', 1, '3'], ['buy', 'EUR', 0, '0', 1, '6', 0, '0', 0, '0'], ['buy', 'HKD', 1, '780', 0, '0', 1, '780', 0, '0']
  ]);
});

test('所选渠道都不是逐笔核对时不运行；同金额、互相分不开的超过上限时停下', () => {
  assert.throws(() => run({ channels: [{ channel: 'FX-A', method: '' }], orders: [order({ biz: 'P1' })] }), /没有可以匹配的/);
  assert.throws(() => run({ ...merge(traded('P1'), traded('P2')), limits: { maxLinkedRows: 3 } }), /「FX-A」里币种金额相同、互相分不开的平盘单与流水有 6 条，超过一次能处理的 3 条/);
});
