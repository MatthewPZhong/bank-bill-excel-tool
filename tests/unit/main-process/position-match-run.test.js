'use strict';

// 平盘对账数据匹配·运行：取数归类、不自动配的情形、配对落库、主对账ID、没有配上的原因（spec §4.2–§4.11）。配对规则本身见 backend/position-recon/data-matching-*.test.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { runDataMatching } = require('../../../src/main-process/position-recon/data-matching/run-task');
const { summarize } = require('../../../src/main-process/position-recon/data-matching/summary');
const { BOTH, order, writeoff, gateway, flow, runMatching, confirmMatching, matchedRows, pairsOf, orderGaps, flowGaps, gapsOf } = require('../../helpers/position-match-files');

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

test('合并账单只有一行写着原主对账ID：整笔按它认，调拨单的另一边超出日期范围也配上，空着的行一起写上', () => {
  const link = gateway('T1', SELL, BUY);
  const input = (main) => ({ orders: [order({ biz: 'P1', no: 'N1', main: 'M1' })],
    flows: [flow({ biz: 'F1', sell: SELL, link, bill: '12-31', value: '12-31', main: 'M1' }), flow({ biz: 'G1', buy: ['HKD', 300], link, recon: 'R1', merged: true, main: 'M1' }), flow({ biz: 'G2', buy: ['HKD', 480], link, recon: 'R1', merged: true, main })] });
  const result = run(input(''));
  assert.deepEqual(matchedRows(result).map((row) => [row.side, row.flow, row.source, row.gap, row.id]), [['sell', 'F1', 'origin', 21, 'M1'], ['buy', 'G1', 'origin', 0, 'M1'], ['buy', 'G2', 'origin', 0, 'M1']]);
  assert.deepEqual(result.query("SELECT final_id AS id FROM flows WHERE biz_id = 'G2'"), [{ id: 'M1' }]);
  // 写着另一个值的说不清是哪张，收款按日期配，付款超出日期范围。
  assert.deepEqual(matchedRows(run(input('M2'))).map((row) => [row.side, row.flow, row.source]), [['buy', 'G1', 'date'], ['buy', 'G2', 'date']]);
});

test('内容相同的几行平盘单只算一张，算数的是哪一行与行序无关：币种一行写 CNY、一行写 CNH 的也一样', () => {
  const rows = ['CNY', 'CNH'].map((cur) => order({ biz: 'P', no: 'N', sell: [cur, 100] }));
  const flows = [flow({ biz: 'F1', sell: ['CNY', 100] }), flow({ biz: 'F2', sell: ['CNH', 100] })];
  // 原写法相同的在前：算数的那一行写着 CNH，配的是写着 CNH 的流水。
  for (const orders of [rows, rows.toReversed()]) {
    const result = run({ orders, flows });
    assert.deepEqual([pairsOf(result), flowGaps(result).map(({ flow: biz }) => biz)], [['P sell F2'], ['F1']]);
    assert.deepEqual(result.query('SELECT kind, sell_raw AS cur FROM orders ORDER BY kind').map(Object.values), [['matching', 'CNH'], ['repeat', 'CNY']]);
  }
});

test('BizId 相同的两行平盘单，规则用到的列只是写法不同（CNY 与 CNH、日期单元格与文字、数值与文字）：仍算同一张', () => {
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  const by = (field, orderField) => ({ general: { rules: [{ side: 'sell', enabled: true, conditions: [{ field: 'CustomerRef', operator: '等于', orderField: '业务订单号' }, { field, operator: '等于', orderField }] }] } });
  const flows = [flow({ biz: 'F1', sell: ['CNY', 100], link: gateway('T1', ['CNY', 100], BUY), CustomerRef: 'N1' })];
  const one = (more) => order({ biz: 'P1', no: 'N1', sell: ['CNY', 100], ...more });
  const [asCell, asText, otherTime] = [{ v: 46366, f: 'yyyy-mm-dd', t: '2026-12-10' }, '2026-12-10 00:00:00', '2026-12-10 15:30:00'];
  const cases = {
    'Currency 等于 卖出币种': [by('Currency', '卖出币种'), [one(), one({ sell: ['CNH', 100] })]],
    'BillDate 等于 交易时间': [by('BillDate', '交易时间'), [one({ 交易时间: asCell }), one({ 交易时间: asText }), one({ 交易时间: otherTime })]],
    'Debit Amount 等于 卖出金额': [by('Debit Amount', '卖出金额'), [one({ 卖出金额: '100' }), one({ 卖出金额: '100.00' })]]
  };
  for (const [name, [config, orders]] of Object.entries(cases)) {
    for (const list of [orders, orders.toReversed()]) {
      const result = run({ channels, config, orders: list, flows });
      assert.deepEqual([pairsOf(result), result.stats.orders.kinds.repeat], [['P1 sell F1'], orders.length - 1], name);
      assert.deepEqual(matchedRows(result).map(({ source, hit }) => [source, hit]), [['rule', 'exact']], name);
    }
  }
  // 规则看得出不同的，是两张单：不是同一天，或文字不同。
  for (const [config, more] of [[by('BillDate', '交易时间'), [{ 交易时间: '2026-12-10' }, { 交易时间: '2026-12-11' }]], [by('Remark-description', '备注'), [{ 备注: 'A' }, { 备注: 'B' }]]]) {
    const result = run({ channels, config, orders: more.map(one), flows });
    assert.deepEqual([pairsOf(result), result.stats.orders.kinds.matching, orderGaps(result).map(({ reason }) => reason)], [[], 2, ['biz-id', 'biz-id']]);
  }
});

test('BizId 重复而内容不同、为空的，币种金额无效的，都不自动配', () => {
  const link = gateway('T1', SELL, BUY);
  const result = run({ orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P1', no: 'N2' }), order({ biz: '', no: 'N3' }), order({ biz: 'P4', no: 'N4', sell: ['USD', -100] }), order({ biz: 'P5', no: 'N5', buy: ['', 780] })],
    flows: [flow({ biz: 'F1', sell: SELL, link })] });
  assert.deepEqual(pairsOf(result), []);
  const reasons = result.query('SELECT o.order_no AS no, g.side, g.reason FROM order_gaps g JOIN orders o ON o.seq = g.oseq WHERE g.active = 1 ORDER BY o.seq, g.side DESC').map((row) => `${row.no} ${row.side} ${row.reason}`);
  assert.deepEqual(reasons, ['N1 sell biz-id', 'N1 buy biz-id', 'N2 sell biz-id', 'N2 buy biz-id', 'N3 sell biz-id', 'N3 buy biz-id', 'N4 sell invalid', 'N4 buy invalid', 'N5 sell invalid', 'N5 buy invalid']);
});

test('BizId 相同的三行平盘单，两行内容相同、一行不同：相同的只算一行，剩下两张分不出是哪一张，都不自动配', () => {
  const orders = [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P1', no: 'N1' }), order({ biz: 'P1', no: 'N2' })];
  for (const list of [orders, orders.toReversed()]) {
    const result = run({ orders: list, flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY) })] });
    assert.deepEqual(result.query('SELECT order_no AS no, kind, bad FROM orders ORDER BY order_no, kind').map(Object.values), [['N1', 'matching', 'biz-id'], ['N1', 'repeat', ''], ['N2', 'matching', 'biz-id']]);
    assert.deepEqual([result.stats.orders.kinds.matching, result.stats.orders.kinds.repeat, pairsOf(result)], [2, 1, []]);
    assert.match(orderGaps(result)[0].note, /^有 3 行平盘单的 BizId 都是 P1，内容不同/);
  }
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
  // 两行同额、对着的两张单也同额，另一边不同：归到哪张都有可能，两张平盘单都留着，不只按单号归的那张。
  const T7 = gateway('T7', SELL, ['HKD', 790]);
  const both = [order({ biz: 'P1', no: 'N1', sell: ['USD', 99] }), order({ biz: 'P2', no: 'N2', sell: ['USD', 99], buy: ['HKD', 790] })];
  assert.deepEqual(left([wait('F1', 100, { fee: -1, link: [T1, T7] }), wait('F2', 100, { fee: -1, link: [T1, T7], pending: false })], { orders: both, amount: 99 }), [[], 'one-side']);
  // 四个值不同的、没有网关单的，不用留。
  assert.deepEqual(left([wait('F1', 100, { link: T7 })]), taken);
  assert.deepEqual(left([wait('F1', 100, { link: [] })]), taken);
});

test('一行收款归给几张调拨单都行，其中一张的付款还没确认：收款那边也留着平盘单，不给只比一边的', () => {
  // P1 的卖出先按原主对账ID 配给了出账单，两张调拨单的收款 G1 这次配不了它；G9 没有网关单，只比得了买入。
  const [T1, T2] = [gateway('T1', SELL, BUY), gateway('T2', SELL, BUY)];
  const buyOf = (...waiting) => pairsOf(run({ orders: [order({ biz: 'P1', no: 'N1', main: 'A1' })],
    flows: [flow({ biz: 'F0', sell: SELL, link: gateway('O1', SELL, BUY, 'outbound'), type: 'Outbound&FX', main: 'A1' }), flow({ biz: 'G1', buy: BUY, link: [T1, T2] }), flow({ biz: 'G9', buy: BUY }), ...waiting] })).filter((text) => text.startsWith('P1 buy'));
  assert.deepEqual(buyOf(), ['P1 buy G9']);
  for (const link of [T1, T2]) assert.deepEqual(buyOf(flow({ biz: 'F1', sell: SELL, link, pending: true })), [], '收款归到哪张都要留得住');
  assert.deepEqual(buyOf(flow({ biz: 'F1', sell: SELL, link: gateway('T3', SELL, BUY), pending: true })), ['P1 buy G9'], '与这行收款不相干的调拨单，只留付款那边');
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

test('几行同额的流水对着几张网关单：原主对账ID、字段规则、日期指到谁就归给谁，不按先后；多出来的一行可能重复', () => {
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  const [one, two] = [gateway('O1', SELL, BUY, 'outbound'), gateway('O2', SELL, ['HKD', 781], 'outbound')];
  const orders = (left, right) => [order({ biz: 'P1', no: 'N1', ...left }), order({ biz: 'P2', no: 'N2', buy: ['HKD', 781], ...right })];
  const paid = (biz, more) => flow({ biz, sell: SELL, link: [one, two], ...more });
  const rowsOf = (result) => matchedRows(result).map(({ order: biz, flow: item, source, gap, id }) => [biz, item, source, gap, id].join(' '));
  assert.deepEqual(rowsOf(run({ channels, orders: orders({ main: 'M1' }, { main: 'M2' }), flows: [paid('F1', { main: 'M2' }), paid('F2', { main: 'M1' })] })), ['P1 F2 origin 0 M1', 'P2 F1 origin 0 M2'], '保留原值');
  const config = { general: { rules: [{ side: 'sell', enabled: true, conditions: [{ field: 'CustomerRef', operator: '等于', orderField: '业务订单号' }] }] } };
  assert.deepEqual(rowsOf(run({ channels, config, orders: orders(), flows: [paid('F1', { CustomerRef: 'N2' }), paid('F2', { CustomerRef: 'N1' })] })), ['P1 F2 rule 0 N1', 'P2 F1 rule 0 N2']);
  assert.deepEqual(rowsOf(run({ channels, orders: orders({ settle: '12-20' }, { settle: '12-01' }), flows: [paid('F1', { bill: '12-01' }), paid('F2', { bill: '12-20' })] })), ['P1 F2 date 0 N1', 'P2 F1 date 0 N2'], '各差 0 天，交叉都超过 14 天');
  const extra = run({ channels, orders: orders({ main: 'M1' }, { main: 'M2' }), flows: [paid('F1', { main: 'M2' }), paid('F2', { main: 'M1' }), paid('F3', { bill: '12-11' })] });
  assert.deepEqual([rowsOf(extra), flowGaps(extra).map(({ flow: biz, reason, note }) => `${biz} ${reason} ${note}`)], [['P1 F2 origin 0 M1', 'P2 F1 origin 0 M2'], ['F3 repeat 与流水 F2 是同一笔，只认一行']]);
});

test('两张四个值相同的调拨单，两行付款都对着它们：付款与各自的收款配给同一张平盘单', () => {
  const [one, two] = [gateway('T1', SELL, BUY), gateway('T2', SELL, BUY)];
  const flows = (key, first, second) => [flow({ biz: 'F1', sell: SELL, link: [one, two], [key]: second }), flow({ biz: 'F2', sell: SELL, link: [one, two], [key]: first }),
    flow({ biz: 'G1', buy: BUY, link: one, [key]: first }), flow({ biz: 'G2', buy: BUY, link: two, [key]: second })];
  const wanted = ['P1 sell F2', 'P1 buy G1', 'P2 sell F1', 'P2 buy G2'];
  const origin = run({ orders: [order({ biz: 'P1', main: 'M1' }), order({ biz: 'P2', main: 'M2' })], flows: flows('main', 'M1', 'M2') });
  assert.deepEqual([pairsOf(origin), [...new Set(matchedRows(origin).map(({ order: biz, source, id }) => `${biz} ${source} ${id}`))]], [wanted, ['P1 origin M1', 'P2 origin M2']]);
  const date = run({ orders: [order({ biz: 'P1', settle: '12-01' }), order({ biz: 'P2', settle: '12-20' })], flows: flows('bill', '12-01', '12-20') });
  assert.deepEqual([pairsOf(date), [...new Set(matchedRows(date).map(({ hit, gap }) => `${hit} ${gap}`))]], [wanted, ['exact 0']]);
});

test('几行同额的流水换着归以后，一行不丢、一行不重：合并的几行对着的单不同，或同组里另有几张单共用流水，都照样有结果', () => {
  const T4 = gateway('T4', ['USD', 100], ['HKD', 780]);
  const [T1, T2, T3] = ['T1', 'T2', 'T3'].map((no) => gateway(no, ['USD', 100], ['HKD', 780]));
  const orders = ['P1', 'P2', 'P3', 'P4'].map((biz) => order({ biz, no: `N${biz.slice(1)}` }));
  const part = (biz, amount, link) => flow({ biz, sell: ['USD', amount], recon: 'R9', merged: true, link });
  const all = [T1, T2, T3, T4];
  const collect = (biz, amount) => flow({ biz, buy: ['HKD', amount], link: all });
  const worlds = [
    [part('Fa', 60, [T1]), part('Fb', 40, [T1, T2]), flow({ biz: 'F3', sell: ['USD', 100], link: [T1, T3], bill: '12-09' })],
    [part('Fa', 60, [T1]), part('Fb', 40, [T2]), flow({ biz: 'F3', sell: ['USD', 100], link: [T1, T2] })],
    [...['F1', 'F2', 'F3', 'F4'].map((biz) => flow({ biz, sell: ['USD', 100], link: all })), collect('G1', 780), collect('G2', 780), collect('G3', 40), collect('G4', 740), collect('G5', 40), collect('G6', 740)]
  ];
  for (const flows of worlds) {
    const result = run({ orders, flows });
    assert.deepEqual(new Set(pairsOf(result).map((text) => text.split(' ')[2])).size, flows.length, JSON.stringify(gapsOf(result)));
  }
});

test('分不出是哪张网关单的，不因为旁边多来一行就算给单号小的那张', () => {
  // F1、F2 都只对着 O1；F3 对着三张，另一边各不相同。
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  const gates = [780, 781, 782].map((amount, at) => gateway(`O${at + 1}`, SELL, ['HKD', amount], 'outbound'));
  const orders = [780, 781, 782].map((amount, at) => order({ biz: `P${at + 1}`, buy: ['HKD', amount] }));
  const own = (biz) => flow({ biz, sell: SELL, link: gates[0] });
  const wide = flow({ biz: 'F3', sell: SELL, link: gates });
  const few = run({ channels, orders, flows: [own('F1'), wide] });
  assert.deepEqual([pairsOf(few), gapsOf(few)], [['P1 sell F1'], ['P2 sell gateway-ambiguous', 'P3 sell gateway-ambiguous', 'F3 gateway-ambiguous']]);
  const more = run({ channels, orders, flows: [own('F1'), own('F2'), wide] });
  assert.deepEqual([pairsOf(more), gapsOf(more)], [['P1 sell F1'], ['P2 sell gateway-ambiguous', 'P3 sell gateway-ambiguous', 'F2 repeat', 'F3 gateway-ambiguous']]);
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

test('字段规则的天数按启用的模糊日期算：那个日期缺了就不配，写明认不出，不改用精准那一行的日期', () => {
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  // 模糊只启用 ValueDate；精准仍是 BillDate 等于交割日期。
  const config = { general: { dates: { sell: { fuzzy: { bill: { enabled: false } } } }, rules: [{ side: 'sell', enabled: true, conditions: [{ field: 'CustomerRef', operator: '等于', orderField: '业务订单号' }] }] } };
  const paid = (value) => run({ channels, config, orders: [order({ biz: 'P1', no: 'N1' })], flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY), value, CustomerRef: 'N1' })] });
  const missing = paid(null);
  assert.deepEqual([pairsOf(missing), gapsOf(missing)], [[], ['P1 sell rule-failed', 'F1 rule-failed']]);
  assert.match(orderGaps(missing)[0].note, /^字段规则第 1 组有流水 F1 指到它：流水 F1 的币种金额相同，按规则算天数的日期认不出$/);
  assert.match(flowGaps(missing)[0].note, /^字段规则第 1 组指到平盘单 N1：平盘单 N1 的币种金额相同，按规则算天数的日期认不出$/);
  assert.deepEqual(matchedRows(paid('12-13')).map(({ hit, source, gap }) => [hit, source, gap]), [['exact', 'rule', 3]]);
});

test('字段规则指到的平盘单，业务订单号空着的与单号正好是「#行号」的是两张单：不当成只指到一张', () => {
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  const config = { general: { mainId: { source: 'order', field: 'BizId' }, rules: [{ side: 'sell', enabled: true, conditions: [{ field: 'Currency', operator: '等于', orderField: '卖出币种' }] }] } };
  const flows = [flow({ biz: 'F1', sell: SELL, bill: '12-15' })];
  const [blank, others] = [order({ biz: 'A', no: '' }), [0, 1, 2].map((at) => order({ biz: `Z${at}`, no: `Z${at}`, sell: ['EUR', 5], buy: ['HKD', 40] }))];
  for (let at = 0; at < 4; at += 1) {
    const seen = [...others.slice(0, at), blank];
    const { seq } = run({ channels, config, orders: seen, flows }).query("SELECT seq FROM orders WHERE biz_id = 'A'")[0];
    const named = order({ biz: 'B', no: `#${seq}`, buy: ['HKD', 790] });
    const result = run({ channels, config, orders: [...seen, named], flows });
    // 两张单另一边各不相同、流水又只比得了一边：分不出是哪张。当成同一张的话会精准配给其中一张。
    assert.deepEqual([pairsOf(result), flowGaps(result).map(({ reason }) => reason)], [[], ['rule-failed']], `#${seq}`);
    assert.match(flowGaps(result)[0].note, /候选的几张平盘单另一边各不相同，分不出是哪张$/);
  }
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

test('几张单按合计配：没到齐的那一边已有的流水，原主对账ID 写着别的，就不按原主对账ID 配', () => {
  // F1 付两张调拨单，收款只到了 T1 的 G1；平盘单是合计的一张，早 20 天，只有原主对账ID 相同才配得上。
  const [one, two] = [gateway('T1', SELL, BUY), gateway('T2', ['USD', 50], ['HKD', 390])];
  const found = (main) => {
    const result = run({ orders: [order({ biz: 'P3', no: 'N3', sell: ['USD', 150], buy: ['HKD', 1170], settle: '11-20', main: 'M1' })],
      flows: [flow({ biz: 'F1', sell: ['USD', 150], link: [one, two], main: 'M1' }), flow({ biz: 'G1', buy: BUY, link: one, main })] });
    return [...matchedRows(result).map(({ order: biz, flow: item, source, gap, id }) => [biz, item, source, gap, id].join(' ')), ...gapsOf(result)];
  };
  for (const main of ['M1', null]) assert.deepEqual(found(main), ['P3 F1 origin 20 M1', 'P3 buy none', 'G1 none'], String(main));
  assert.deepEqual(found('M2'), ['P3 sell date-range', 'P3 buy none', 'F1 date-range', 'G1 date-range']);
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

test('只有个别渠道整列缺日期的不停：那几行照「日期认不出」列进不平表，写明是哪个渠道、几行；用到这一列的渠道都缺才停', () => {
  const channels = ['FX-A', 'FX-B'].map((channel) => ({ channel, method: PAYOUT }));
  const world = (first, second, { more = {}, all = {}, ...input } = {}) => run({ channels, orders: [order({ biz: 'P1', no: 'N1', ...all }), order({ biz: 'P2', no: 'N2', channel: 'FX-B', ...all, ...more })], flows: [flow({ biz: 'F1', sell: SELL, ...first }), flow({ biz: 'F2', sell: SELL, fx: 'FX-B', ...second })], ...input });
  const none = { bill: null, value: null };
  const missing = (...labels) => labels.map((label) => ({ label, rows: 1, channels: [{ name: 'FX-B', rows: 1 }] }));
  for (const [result, labels] of [[world({}, none), ['银行流水的 BillDate', '银行流水的 ValueDate']], [world({}, {}, { more: { settle: null, bill: null } }), ['平盘单的交割日期', '平盘单的账单日期']],
    // 一头缺这一列、一头缺另一列，凑不成能比的一对日期，也一样。
    [world({}, { value: null }, { more: { settle: null, bill: '12-10' } }), ['银行流水的 ValueDate', '平盘单的交割日期']]]) {
    assert.deepEqual([pairsOf(result), gapsOf(result), result.stats.unreadable], [['P1 sell F1'], ['P2 sell date-range', 'F2 date-range'], missing(...labels)], `${labels}`);
  }
  assert.throws(() => world(none, none), /换汇渠道「FX-A」的卖出：银行流水的 BillDate、银行流水的 ValueDate整列都认不出日期（用到它的渠道都是这样）/);
  assert.throws(() => world({}, {}, { all: { settle: null, bill: null } }), /换汇渠道「FX-A」的卖出：平盘单的交割日期、平盘单的账单日期整列都认不出日期/);
  // 一列整份都缺，另一列还能比的不停。
  assert.deepEqual(pairsOf(world(...Array(2).fill({ bill: null, value: '12-10' }))), ['P1 sell F1', 'P2 sell F2']);
  // FX-B 专门设成只看 ValueDate、FX-A 只看 BillDate：用到 ValueDate 的只有 FX-B，它整列都缺就停。
  const only = (line) => ({ dates: { sell: { exact: { [line]: { enabled: false } }, fuzzy: { [line]: { enabled: false } } } } });
  assert.throws(() => world({}, { value: null }, { config: { general: only('value'), channels: { 'FX-B': only('bill') } } }), /换汇渠道「FX-B」的卖出：银行流水的 ValueDate整列都认不出日期/);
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

test('同一笔资金的流水分在两个换汇渠道：两行都不自动配，写明另一行在哪个渠道；以前配好的照旧，后到的那一行不配', () => {
  const [T1, T2, O1, O2] = [gateway('T1', SELL, BUY), gateway('T2', SELL, BUY), gateway('O1', SELL, BUY, 'outbound'), gateway('O2', SELL, BUY, 'outbound')];
  const channels = ['FX-A', 'FX-B'].map((channel) => ({ channel, method: BOTH }));
  // 两个渠道各有一张四个值都相同的平盘单，F1 在 FX-A、F2 在 FX-B。
  const orders = [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', channel: 'FX-B' })];
  const world = (first, second, more = {}) => run({ channels, orders, flows: [flow({ biz: 'F1', sell: SELL, ...first }), flow({ biz: 'F2', fx: 'FX-B', ...second })], ...more });
  const notesOf = (result) => flowGaps(result).map(({ flow: biz, reason, note }) => `${biz} ${reason} ${note.split('。')[0]}`);
  const alike = 'ReconciliationId、银行渠道、方向、币种、发生额都相同的几行，';
  for (const [first, second, title, side = '卖出'] of [
    [{ link: T1 }, { buy: BUY, link: T1 }, '调拨单 T1 的流水', '买入'],
    [{ link: [T1, T2] }, { sell: SELL, link: T1 }, '调拨单 T1 的流水'],
    [{ link: O1 }, { sell: SELL, link: O1 }, '出账订单 O1 的流水'],
    [{ recon: 'R' }, { sell: SELL, recon: 'R' }, alike]
  ]) {
    const result = world(first, second);
    assert.deepEqual([matchedRows(result), notesOf(result)], [[], [`F1 channel-split ${title}不都在同一个换汇渠道：${side}流水 F2 在换汇渠道「FX-B」`, `F2 channel-split ${title}不都在同一个换汇渠道：卖出流水 F1 在换汇渠道「FX-A」`]], title);
    assert.match(orderGaps(result).find(({ order: biz, side: at }) => biz === 'P1' && at === 'sell').note, /币种金额相同的有流水 F1，不能自动配：同一笔分在几个换汇渠道/);
  }
  // 没有网关单的同一笔，一头是已合并的几行、一头是单独一行：按整笔的合计认，只有一行的合并账单也一样。
  const single = (more) => flow({ biz: 'F2', sell: SELL, fx: 'FX-B', recon: 'R', ...more });
  const bill = (amounts, more) => amounts.map((amount, index) => flow({ biz: `M${index + 1}`, sell: ['USD', amount], recon: 'R', merged: true, ...more }));
  const total = `${alike.replace('都相同', '（已合并的按整笔合计）都相同')}不都在同一个换汇渠道：卖出流水`;
  for (const amounts of [[60, 40], [100]]) {
    const result = run({ channels, orders, flows: [...bill(amounts), single()] });
    const there = amounts.map((_amount, index) => `M${index + 1} channel-split ${total} F2 在换汇渠道「FX-B」`);
    assert.deepEqual([matchedRows(result), notesOf(result)], [[], [`F2 channel-split ${total} M1 在换汇渠道「FX-A」`, ...there]], `${amounts}`);
    // 合计不同、单号不同的不是同一笔。
    for (const other of [{ sell: ['USD', 99] }, { recon: 'R2' }]) assert.deepEqual(pairsOf(run({ channels, orders, flows: [...bill(amounts), single(other)] })).filter((text) => text.startsWith('P1')), amounts.map((_amount, index) => `P1 sell M${index + 1}`), JSON.stringify(other));
  }
  // 分得清是两笔的不拦：出账单有一行还对着别的单、银行渠道不同、没有单号；另一行还没确认、在不核对的渠道里，也只有一行会配。
  for (const [first, second, more] of [[{ link: [O1, O2] }, { sell: SELL, link: O1 }], [{ recon: 'R' }, { sell: SELL, recon: 'R', bank: 'SCB-SG' }], [{}, { sell: SELL }]]) assert.deepEqual(pairsOf(world(first, second, more)), ['P1 sell F1', 'P2 sell F2']);
  for (const [first, second, more] of [[{ link: T1 }, { buy: BUY, link: T1, pending: true }], [{ link: T1 }, { buy: BUY, link: T1 }, { channels: [channels[0], { channel: 'FX-B', method: '' }] }]]) assert.deepEqual(pairsOf(world(first, second, more)), ['P1 sell F1']);
  // 以前在一个渠道配过单独一行，合并账单后到、分在另一个渠道；反过来也一样：可能重复。
  for (const [before, later, pairs, twins] of [[[single()], bill([60, 40]), ['P2 sell F2'], ['M1', 'M2']], [bill([60, 40]), [single()], ['P1 sell M1', 'P1 sell M2'], ['F2']]]) {
    const result = run({ channels, orders, flows: [...before, ...later], batches: [confirmMatching(run({ channels, orders, flows: before }), '2026-12v3')] });
    assert.deepEqual([pairsOf(result), flowGaps(result).map(({ flow: biz, reason }) => `${biz} ${reason}`)], [pairs, twins.map((biz) => `${biz} repeat`)], `${twins}`);
  }
  // 以前配好的照旧；后到的收款不配，又来的一行付款写可能重复。
  const batches = [confirmMatching(run({ channels, orders, flows: [flow({ biz: 'F1', sell: SELL, link: T1 })] }), '2026-12v1')];
  for (const [second, reason] of [[{ buy: BUY, link: T1 }, 'channel-split'], [{ sell: SELL, link: T1 }, 'repeat']]) {
    const next = world({ link: T1 }, second, { batches });
    assert.deepEqual([pairsOf(next), flowGaps(next).map(({ flow: biz, reason: why }) => `${biz} ${why}`)], [['P1 sell F1'], [`F2 ${reason}`]]);
  }
});

test('按合计配、另一边每张单有好几行可选的：各种搭配都试，不是只看每张单排在最前的那一行', () => {
  // 一行付款抵 T1、T2；T1 的收款有两行，G1b 写着平盘单 P2 的原主对账ID。
  const [T1, T2] = [gateway('T1', ['USD', 40], ['HKD', 310]), gateway('T2', ['USD', 60], ['HKD', 470])];
  const world = (more) => run({ orders: [order({ biz: 'P1' }), order({ biz: 'P2', main: 'M2' })], flows: [flow({ biz: 'S', sell: SELL, link: [T1, T2] }), ...more, flow({ biz: 'G1b', buy: ['HKD', 310], link: T1, main: 'M2' }), flow({ biz: 'G2', buy: ['HKD', 470], link: T2 })] });
  const wanted = ['P2 sell S', 'P2 buy G1b', 'P2 buy G2'];
  assert.deepEqual(pairsOf(world([])), wanted);
  for (const bill of ['12-09', '12-10', '11-20']) {
    const result = world([flow({ biz: 'G1', buy: ['HKD', 310], link: T1, bill })]);
    assert.deepEqual([pairsOf(result), flowGaps(result).map(({ flow: biz, reason }) => `${biz} ${reason}`)], [wanted, ['G1 repeat']], bill);
  }
});

test('网关单的单号里有加号：几张单按合计配上的，不会当成单号正好是那样的另一张', () => {
  const [T1, T2, T3] = [gateway('T1', ['USD', 40], ['HKD', 310]), gateway('T2', ['USD', 60], ['HKD', 470]), gateway('T1+T2', ['USD', 200], ['HKD', 1560])];
  const result = run({ orders: [order({ biz: 'P1' }), order({ biz: 'P2', sell: ['USD', 200], buy: ['HKD', 1560] })], flows: [flow({ biz: 'S', sell: SELL, link: [T1, T2] }), flow({ biz: 'S2', sell: ['USD', 200], link: T3 })] });
  assert.deepEqual(matchedRows(result).map((row) => `${row.order} ${row.side} ${row.flow} ${row.identity}`), ['P1 sell S sum:["transfer:T1","transfer:T2"]', 'P2 sell S2 transfer:T1+T2']);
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
  ]) assert.throws(() => check(sql), (error) => { assert.match(error.message, message, name); assert.match(error.code, /^POSITION_MATCH_CHECK_FAILED:[^0-9:]+$/, `${name}：code 里只写是哪一项，不带单号与金额`); return true; });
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
  // 单号相同的流水太多时，归笔以前就停下。
  const alike = Array.from({ length: 4 }, (_item, index) => flow({ biz: `F${index}`, sell: ['USD', index + 1], recon: 'R1', merged: true }));
  assert.throws(() => run({ orders: [order({ biz: 'P1' })], flows: alike, limits: { maxLinkedRows: 3 } }), /「FX-A」里由相同的网关单或 ReconciliationId 连在一起的流水有 4 行（例如 BizId F0），超过一次能处理的 3 行/);
});

test('渠道账单认流水不看行序：先都按业务主键认，没认到的再按单号从剩下的里面认；合并账单的合计等于它的，整笔算', () => {
  const bill = (key, amount = '100', more = {}) => writeoff({ no: `B-${key}`, key, done: true, 订单类型: '渠道账单', 主对账单号: 'R1', 卖出币种: 'USD', 卖出金额: amount, ...more });
  const paid = (biz, amount = 100, more = {}) => flow({ biz, sell: ['USD', amount], recon: 'R1', ...more });
  // 结果与渠道账单、流水的先后都无关。
  const kindOf = (writeoffs, flows) => {
    const [found, ...others] = [[writeoffs, flows], [[...writeoffs].reverse(), flows], [writeoffs, [...flows].reverse()]].map(([bills, rows]) => { const result = run({ orders: [order({ biz: 'P1' })], writeoffs: bills, flows: rows }); return [Object.values(kindsOf(result, 'flows')).join(), result.stats.missingBills]; });
    for (const other of others) assert.deepEqual(other, found);
    return found;
  };
  assert.deepEqual(kindOf([bill('F1'), bill('X')], [paid('F1'), paid('F2')]), ['processed,processed', 0]);
  assert.deepEqual(kindOf([bill('F1'), bill('X')], [paid('F1'), paid('F2'), paid('F3')]), ['processed,matching,matching', 1], '剩下两行，分不出是哪行');
  // 另一行只是归在别的类里，也是一个候选。
  assert.deepEqual(kindOf([bill('X')], [paid('F1'), paid('F2', 100, { pending: true })]), ['matching,pending', 1]);
  assert.deepEqual(kindOf([bill('X')], [paid('F1', 100, { pending: true }), paid('F2', 100, { pending: true })]), ['pending,pending', 0], '两行都归在别的类里，不算找不到');
  // 几张渠道账单认到同一行：有一张是这次销掉的，就写已销账。
  assert.deepEqual(kindOf([bill('X'), { ...bill('Y'), done: false, hit: true }], [paid('F1')]), ['written-off', 0]);
  assert.deepEqual(kindOf([bill('F1'), { ...bill('F1'), done: false, hit: true }], [paid('F1')]), ['written-off', 0]);
  const sub = (biz, amount, more = {}) => paid(biz, amount, { merged: true, ...more });
  assert.deepEqual(kindOf([bill('X')], [sub('F1', 40), sub('F2', 60)]), ['processed,processed', 0]);
  assert.deepEqual(kindOf([bill('X', '103')], [sub('F1', 40, { fee: 1 }), sub('F2', 60, { fee: 2 })]), ['processed,processed', 0], '加上手续费才相等');
  assert.deepEqual(kindOf([bill('X')], [sub('F1', 40, { fee: 1 }), sub('F2', 60, { fee: 'bad' })]), ['processed,processed', 0], '有一行手续费认不出，只按发生额合计');
  assert.deepEqual(kindOf([bill('X')], [sub('F1', 40), sub('F2', 60), paid('F3')]), ['matching,matching,matching', 1], '另有一行也等于它');
  assert.deepEqual(kindOf([bill('X')], [sub('F1', 40), sub('F2', 50)]), ['matching,matching', 1]);
  assert.deepEqual(kindOf([bill('F1', '40'), bill('X')], [sub('F1', 40), sub('F2', 60)]), ['processed,matching', 1], '有一行已经按业务主键认走了，剩下的凑不成这一笔');
  // 合并账单里的一行不单独算一笔：只有渠道账单与各行一张一张都对得上，才认这一笔。
  assert.deepEqual(kindOf([bill('X')], [sub('F1', 40), sub('F2', 100)]), ['matching,matching', 1], '只等于其中一行，整笔是 140');
  assert.deepEqual(kindOf([bill('X')], [sub('F1', 40), sub('F2', 100), paid('F3')]), ['matching,matching,processed', 0], '另有单独的一行正好是它');
  assert.deepEqual(kindOf([bill('X', '40'), bill('Y', '60')], [sub('F1', 40), sub('F2', 60)]), ['processed,processed', 0]);
  assert.deepEqual(kindOf([bill('X', '41'), { ...bill('Y', '61'), done: false, hit: true }], [sub('F1', 40, { fee: 1 }), sub('F2', 60, { fee: 1 })]), ['processed,written-off', 0], '都加上手续费才相等');
  // 各行可以分别是加了手续费的、没加的：F1 是 40 或 41，F2 是 60 或 62。
  const fees = [sub('F1', 40, { fee: 1 }), sub('F2', 60, { fee: 2 })];
  for (const [first, second] of [['40', '60'], ['40', '62'], ['41', '60'], ['41', '62']]) assert.deepEqual(kindOf([bill('X', first), bill('Y', second)], fees), ['processed,processed', 0], `${first}、${second}`);
  assert.deepEqual(kindOf([bill('X', '40'), bill('Y', '41')], fees), ['matching,matching', 2], '两张都只对得上 F1');
  assert.deepEqual(kindOf([bill('X', '50'), bill('Y', '50')], [sub('F1', 50), sub('F2', 50)]), ['processed,processed', 0]);
  assert.deepEqual(kindOf([bill('X', '50')], [sub('F1', 50), sub('F2', 50)]), ['matching,matching', 1], '两行只有一张');
  // F3 的 40、50 都给先占了：只换 F2（50 改成 51）就够，不去动 F1，F1 仍是这次销掉的 40 那张。
  assert.deepEqual(kindOf([bill('X', '50'), bill('Y', '51'), { ...bill('Z', '40'), done: false, hit: true }], [sub('F1', 40, { fee: 10 }), sub('F2', 50, { fee: 1 }), sub('F3', 40, { fee: 10 })]), ['written-off,processed,processed', 0], '换的行越少越好');
  assert.deepEqual(kindOf([bill('X', '40'), bill('Y', '60')], [sub('F1', 40), sub('F2', 60), paid('F3', 40)]), ['matching,matching,processed', 1], '40 那张认给了单独的一行，剩下的不全');
  assert.deepEqual(kindOf([bill('X', '40'), bill('Y', '60')], [sub('F1', 40), sub('F2', 60), sub('F3', 40, { bank: 'SCB-SG' }), sub('F4', 60, { bank: 'SCB-SG' })]), ['matching,matching,matching,matching', 2], '两笔都对得上，分不出是哪笔');
  // 同一笔里有行第②步没有带来的，合计算不出来：只能一行一行对。都带来了、只是还没确认的照样合计。
  assert.deepEqual(kindOf([bill('X')], [sub('F1', 40, { partial: 2 }), sub('F2', 60, { partial: 2 })]), ['matching,matching', 1]);
  assert.deepEqual(kindOf([bill('X', '40'), bill('Y', '60')], [sub('F1', 40, { partial: 2 }), sub('F2', 60, { partial: 2 })]), ['processed,processed', 0]);
  assert.deepEqual(kindOf([bill('X')], [sub('F1', 40, { partial: 1 }), sub('F2', 60, { partial: 1, pending: true })]), ['processed,pending', 0]);
  assert.deepEqual(kindOf([bill('X', '40')], [sub('F1', 40, { partial: 2 })]), ['processed', 0], '看得见的只有一行');
  // 一边认到了，另一边对着两行：认到的剔除，照样提醒。
  const both = (biz, more = {}) => bill(biz, '100', { 买入币种: 'HKD', 买入金额: '780', ...more });
  const got = (biz, more = {}) => flow({ biz, buy: BUY, recon: 'R1', ...more });
  assert.deepEqual(kindOf([both('X')], [paid('F1'), got('G1'), got('G2')]), ['processed,matching,matching', 1]);
  assert.deepEqual(kindOf([both('X')], [paid('F1'), got('G1', { pending: true }), got('G2', { pending: true })]), ['processed,pending,pending', 0]);
  assert.deepEqual(kindOf([both('X')], [paid('F1')]), ['processed', 0], '另一边的流水不在');
});

test('合并账单里有一行已经由第①步处理过：剩下的不再单独配', () => {
  const sub = (biz, amount) => flow({ biz, sell: ['USD', amount], recon: 'R1', merged: true });
  for (const [state, kind] of [[{ done: true }, 'processed'], [{ hit: true }, 'written-off']]) {
    const result = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1' })], flows: [sub('F1', 40), sub('F2', 100)], writeoffs: [writeoff({ no: 'B1', key: 'F1', 订单类型: '渠道账单', ...state })] });
    assert.deepEqual([kindsOf(result, 'flows'), pairsOf(result), gapsOf(result)], [{ F1: kind, F2: 'matching' }, [], ['P1 sell none', 'F2 merged-incomplete']]);
    assert.match(flowGaps(result)[0].note, /同一笔的其他子账单这次不能一起配（.*第①步处理过/);
  }
});

test('字段规则、主对账ID 用到流水的 FundType、fxChannel 时，取第②步确认后的值', () => {
  const config = (field) => ({ general: { mainId: { source: 'flow', field }, rules: [{ side: 'buy', enabled: true, conditions: [{ field, operator: '等于', orderField: '备注' }] }] } });
  const orders = (before, after) => [order({ biz: 'P1', no: 'N1', channel: 'FX-HSBC', 备注: before }), order({ biz: 'P2', no: 'N2', channel: 'FX-HSBC', 备注: after })];
  const got = (input) => matchedRows(run({ channels: [{ channel: 'FX-HSBC', method: '银行账单类-逐笔核对' }], ...input })).map(({ order: biz, flow: item, source, id }) => [biz, item, source, id]);
  // 原表里写的是 FX-SCB、Inbound，第②步改成了 FX-HSBC、FX-buy。
  const changed = (more) => [flow({ biz: 'F1', buy: BUY, fx: 'FX-HSBC', type: 'FX-buy', ...more })];
  assert.deepEqual(got({ config: config('fxChannel'), orders: orders('FX-SCB', 'FX-HSBC'), flows: changed({ fxChannel: 'FX-SCB' }) }), [['P2', 'F1', 'rule', 'FX-HSBC']]);
  assert.deepEqual(got({ config: config('FundType'), orders: orders('Inbound', 'FX-buy'), flows: changed({ FundType: 'Inbound' }) }), [['P2', 'F1', 'rule', 'FX-buy']]);
});

test('同一笔的几行手续费不同：原主对账ID 指到其中一行的就认那一行，其余写明可能重复', () => {
  const orders = [order({ biz: 'P1', no: 'N1', sell: ['USD', 101] }), order({ biz: 'P2', no: 'N2', sell: ['USD', 102], main: 'M' })];
  const paid = (biz, fee, more = {}) => flow({ biz, sell: SELL, recon: 'R1', fee, ...more });
  const result = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders, flows: [paid('F1', 1), paid('F2', 2, { main: 'M' })] });
  assert.deepEqual([matchedRows(result).map(({ order: biz, flow: item, source, id }) => [biz, item, source, id]), gapsOf(result)], [[['P2', 'F2', 'origin', 'M']], ['P1 sell none', 'F1 repeat']]);
  assert.equal(flowGaps(result)[0].note, '与流水 F2 是同一笔，只认一行');
  assert.match(orderGaps(result)[0].note, /流水 F1，不能自动配：可能重复/);
  // 都没有配上的，只留 BizId 最小的一行写原因，金额用它自己的。
  const open = run({ channels: [{ channel: 'FX-A', method: PAYOUT }], orders: [order({ biz: 'P1', no: 'N1', sell: ['USD', 103] })], flows: [paid('F2', 2), paid('F1', 1, { bill: '12-12' })] });
  assert.deepEqual(flowGaps(open).map(({ flow: biz, reason, note }) => [biz, reason, note]), [['F1', 'none', '没有卖出 USD 101 的平盘单'], ['F2', 'repeat', '与流水 F1 是同一笔，只认一行']]);
});

test('合并账单里各行的先后不影响配给哪一张', () => {
  const channels = [{ channel: 'FX-A', method: PAYOUT }];
  const orders = ['P1', 'P2'].map((biz) => order({ biz, no: `N-${biz}` }));
  // 每组两行，第一行 12-10、第二行 12-11；B1 的 ValueDate 认不出。
  const bill = (name, more = {}) => { const link = gateway(`T-${name}`, SELL, BUY); return [flow({ biz: `${name}1`, sell: ['USD', 40], link, recon: name, merged: true, ...more }), flow({ biz: `${name}2`, sell: ['USD', 60], link, recon: name, merged: true, bill: '12-11' })]; };
  const [a, b, c] = [bill('A'), bill('B', { value: null }), bill('C')];
  const found = pairsOf(run({ channels, orders, flows: [...a, ...b, ...c] }));
  for (const flows of [[...a, ...b, c[1], c[0]], [a[1], a[0], ...b, ...c], [...c, ...b, ...a], [b[1], c[1], a[1], b[0], c[0], a[0]]]) assert.deepEqual(pairsOf(run({ channels, orders, flows })), found);
});

test('第①、②步批次里的行数，与那两步确认时记下的不同就停下', () => {
  const input = traded('P1');
  const result = run({ ...input, flows: [...input.flows, flow({ biz: 'F-wait', sell: ['USD', 5], pending: true })] });
  const again = (step, sql) => {
    const copy = path.join(result.dir, `${step}-broken.sqlite`);
    fs.copyFileSync(result[step].path, copy);
    const db = new DatabaseSync(copy);
    try { db.exec(sql); } finally { db.close(); }
    const resultPath = path.join(result.dir, 'again.sqlite');
    fs.rmSync(resultPath, { force: true });
    return runDataMatching({ orderBatch: result.orderBatch, flowBatch: result.flowBatch, [step]: { ...result[step], path: copy }, channels: [{ channel: 'FX-A', method: '银行账单类-逐笔核对' }], batches: [], resultPath }, { checkCancel() {} });
  };
  assert.equal(again('flowBatch', 'SELECT 1').stats.flows.total, 3);
  assert.throws(() => again('flowBatch', "DELETE FROM match_flows WHERE biz_id = 'F-wait'"), /第②步确认时记下的银行流水是 3 行（其中待确认 1 行），批次里是 2 行（其中待确认 0 行）/);
  assert.throws(() => again('flowBatch', "UPDATE match_flows SET pending = 0 WHERE biz_id = 'F-wait'"), /第②步确认时记下的银行流水是 3 行（其中待确认 1 行），批次里是 3 行（其中待确认 0 行）/);
  assert.throws(() => again('orderBatch', 'DELETE FROM statement_rows'), /第①步批次里的平盘交易对账单有 0 行，匹配表有 1 行/);
});

test('从头核对：币种之间不能互相抵消；自动配的一张调拨单只能对着一张平盘单', () => {
  const pick = { general: { mainId: { source: 'order', field: '备注' } } };
  const check = (result, sql) => {
    const file = path.join(result.dir, 'broken.sqlite');
    fs.copyFileSync(result.resultPath, file);
    const db = new DatabaseSync(file);
    try { db.exec(sql); return summarize(db, { checkCancel() {} }); } finally { db.close(); }
  };
  const same = run({ ...merge(traded('P1', { 备注: 'Z' }), traded('P2', { 备注: 'Z', sell: ['EUR', 200], buy: ['JPY', 9] })), config: pick });
  assert.equal(check(same, 'SELECT 1').matched.full, 2);
  assert.throws(() => check(same, "UPDATE flows SET fee = '101' WHERE biz_id = 'P1-out'; UPDATE flows SET fee = '199' WHERE biz_id = 'P2-out'"), /主对账ID Z 自动命中的平盘单合计 EUR 200、USD 100，银行流水含手续费合计 EUR 199、USD 101，不相等/);
  const two = run(merge(traded('P1'), traded('P2')));
  assert.throws(() => check(two, "UPDATE pairs SET identity = 'transfer:T-P1' WHERE oseq = (SELECT seq FROM orders WHERE biz_id = 'P2') AND side = 'buy'"), /调拨单 T-P1 自动配给了 2 张平盘单/);
  // 每一对的金额单看都相等，却有一行流水、或一张平盘单用了两次：合起来才看得出。
  const twins = run({ ...merge(traded('P1', { 备注: 'Z' }), traded('P2', { 备注: 'Z' })), config: pick });
  const [flowId, seqOf] = [(biz) => `(SELECT id FROM flows WHERE biz_id = '${biz}')`, (biz) => `(SELECT seq FROM orders WHERE biz_id = '${biz}')`];
  const ofP2 = `WHERE oseq = ${seqOf('P2')} AND side = 'sell'`;
  assert.throws(() => check(twins, `UPDATE pairs SET flow = ${flowId('P1-out')} ${ofP2}; UPDATE flows SET final_id = '' WHERE biz_id = 'P2-out'; INSERT INTO flow_gaps (flow, auto, active, reason, note) VALUES (${flowId('P2-out')}, 1, 1, 'none', '')`),
    /主对账ID Z 自动命中的平盘单合计 USD 200，银行流水含手续费合计 USD 100，不相等/);
  assert.throws(() => check(twins, `UPDATE pairs SET oseq = ${seqOf('P1')}, identity = '' ${ofP2}; INSERT INTO order_gaps (oseq, side, auto, active, reason, note) VALUES (${seqOf('P2')}, 'sell', 1, 1, 'none', '')`),
    /主对账ID Z 自动命中的平盘单合计 USD 100，银行流水含手续费合计 USD 200，不相等/);
});

test('同一个单号、同一张网关单、同一个金额的有几千行：耗时随行数增长，不按平方增长', () => {
  const N = 6000;
  const each = (make) => Array.from({ length: N }, (_value, index) => make(String(index).padStart(5, '0'), index)).flat();
  const channels = ['FX-A', 'FX-B'].map((channel) => ({ channel, method: BOTH }));
  const [T, gates] = [gateway('T', ['USD', N], BUY), each((n) => gateway(`T${n}`, ['USD', 1], ['HKD', 8])).slice(0, 2000)];
  const worlds = {
    '一个单号的流水分在两个渠道，金额各不相同': { channels, orders: [order({ biz: 'P1', sell: ['USD', 0.5] })], flows: each((n, index) => ['FX-A', 'FX-B'].map((fx) => flow({ biz: `F${n}${fx}`, sell: ['USD', index + 1], recon: 'R', fx }))) },
    '同金额的平盘单都处理过了': { orders: [order({ biz: 'P1', sell: ['USD', 7] }), ...each((n) => order({ biz: `D${n}`, no: `D${n}` }))], writeoffs: each((n) => writeoff({ no: `D${n}`, done: true })), flows: each((n) => flow({ biz: `F${n}`, sell: SELL })) },
    '一张网关单有几千行流水，几张平盘单都差一点': { orders: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => order({ biz: `P${n}`, no: `N${n}`, sell: ['USD', N + n] })), flows: each((n) => flow({ biz: `F${n}`, sell: ['USD', 1], link: T })) },
    '几千张调拨单共用一行付款': { orders: [order({ biz: 'P1', sell: ['USD', 2000], buy: ['HKD', 16000] })], flows: [flow({ biz: 'S', sell: ['USD', 2000], link: gates }), ...gates.map((gate, index) => flow({ biz: `G${index}`, buy: ['HKD', 8], link: gate }))] }
  };
  for (const [name, world] of Object.entries(worlds)) {
    const started = performance.now();
    const result = run(world);
    assert.equal(result.stats.flows.total, world.flows.length);
    // 现在都在 1 秒左右；按平方增长的写法要十几秒以上。
    assert.ok(performance.now() - started < 6000, `${name}：用了 ${Math.round(performance.now() - started)} 毫秒`);
  }
});
