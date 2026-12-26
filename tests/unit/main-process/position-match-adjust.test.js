'use strict';

// 平盘对账数据匹配·回导调整、结果确认、沿用以前的批次（spec §4.7、§4.12、§4.13）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { P, F, order, gateway, flow, runMatching, adjustMatching, confirmMatching, matchedRows, pairsOf, orderGaps, flowGaps, gapsOf } = require('../../helpers/position-match-files');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-match-adjust-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const run = (input) => runMatching(dir, input);
const [SELL, BUY] = [['USD', 100], ['HKD', 780]];
const channels = [{ channel: 'FX-A', method: '换汇下发类-逐笔核对' }];
const errorsOf = ({ outcome }) => { assert.equal(outcome.status, 'rejected'); return outcome.errors.map(({ row, message }) => `${row} ${message}`); };
const idsOf = ({ query }) => Object.fromEntries(query("SELECT biz_id AS biz, final_id AS id, hit FROM orders UNION ALL SELECT biz_id, final_id, hit FROM flows ORDER BY 1").map(({ biz, id, hit }) => [biz, hit ? `${id} ${hit}` : id]));
const vetoesOf = ({ query }) => query('SELECT order_biz AS "order", flow_biz AS flow FROM vetoes WHERE active = 1 ORDER BY 1, 2').map((row) => `${row.order} ${row.flow}`);
const noteOf = (list, key, side) => list.find((item) => (item.order || item.flow) === key && (!side || item.side === side)).note;
// 两张单各配各的：P1–F1、P2–F2，只核对付款。
const pair = (more = {}) => ({ channels, orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 200], buy: ['HKD', 1560] })],
  flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY), ...more }), flow({ biz: 'F2', sell: ['USD', 200], link: gateway('T2', ['USD', 200], ['HKD', 1560]) })] });

test('取消匹配：两头都回到不平表，写明原来配的是谁，记下取消过；没有动到的不变', async () => {
  const auto = run(pair({ main: 'OLD' }));
  const result = await adjustMatching(auto, [F('F1')]);
  assert.deepEqual(result.outcome.summary, { rows: 1, grouped: 0, cancelled: 1, same: 0, alone: 0, source: 'same' });
  assert.deepEqual(pairsOf(result), ['P2 sell F2']);
  assert.deepEqual(gapsOf(result), ['P1 sell manual-cancel', 'F1 manual-cancel']);
  assert.equal(noteOf(flowGaps(result), 'F1'), '人工取消匹配，原来配的是平盘单 N1。系统里原来写着主对账ID OLD，请人工清掉');
  assert.equal(noteOf(orderGaps(result), 'P1'), '原来配的流水 F1 由人工调整，不再和它一组');
  assert.deepEqual(idsOf(result), { F1: '', F2: 'N2 exact', P1: '', P2: 'N2 exact' });
  assert.deepEqual(vetoesOf(result), ['P1 F1']);
});

test('平盘单原来就写着主对账ID：整张退回不平的提示去清掉，只是有一边缺流水的不提示', async () => {
  const gate = gateway('T1', SELL, BUY);
  const auto = run({ orders: [order({ biz: 'P1', no: 'N1', main: 'OLD' })], flows: [flow({ biz: 'F-out', sell: SELL, link: gate }), flow({ biz: 'F-in', buy: BUY, link: gate })] });
  const whole = await adjustMatching(auto, [P('P1')]);
  assert.equal(noteOf(orderGaps(whole), 'P1', 'sell'), '人工取消匹配，原来配的是流水 F-out。系统里原来写着主对账ID OLD，请人工清掉');
  assert.equal(noteOf(orderGaps(whole), 'P1', 'buy'), '人工取消匹配，原来配的是流水 F-in。系统里原来写着主对账ID OLD，请人工清掉');
  const half = await adjustMatching(auto, [F('F-in')]);
  assert.deepEqual([idsOf(half).P1, noteOf(orderGaps(half), 'P1', 'buy')], ['N1 manual', '原来配的流水 F-in 由人工调整，不再和它一组']);
  const alone = await adjustMatching(auto, [P('P1', 'X')]);
  assert.match(noteOf(orderGaps(alone), 'P1', 'sell'), /^人工填的主对账ID X 只有平盘单，没有银行流水，没有写.*系统里原来写着主对账ID OLD，请人工清掉$/);
});

test('归成一组：合计相等的算命中，不等的也写主对账ID、差额留在不平表', async () => {
  const input = { channels, orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 70] })], flows: [flow({ biz: 'F1', sell: ['USD', 110] }), flow({ biz: 'F2', sell: ['USD', 60] }), flow({ biz: 'F3', sell: ['USD', 65] })] };
  const equal = await adjustMatching(run(input), [P('P1', 'X'), P('P2', 'X'), F('F1', 'X'), F('F2', 'X')]);
  assert.deepEqual(idsOf(equal), { F1: 'X manual', F2: 'X manual', F3: '', P1: 'X manual', P2: 'X manual' });
  assert.deepEqual(gapsOf(equal), ['F3 none']);
  assert.deepEqual(matchedRows(equal).map(({ order: biz, flow: item, hit, source, gap }) => [biz, item, hit, source, gap]), [['P1', 'F1', 'manual', 'manual', 0], ['P2', 'F2', 'manual', 'manual', 0]]);
  assert.equal(equal.stats.differences, 0);
  const unequal = await adjustMatching(run(input), [P('P2', 'X'), F('F3', 'X')]);
  assert.deepEqual(idsOf(unequal), { F1: '', F2: '', F3: 'X manual', P1: '', P2: 'X manual' });
  assert.equal(noteOf(orderGaps(unequal), 'P2'), '主对账ID X 人工归在一起，合计仍不等。卖出：平盘单合计 USD 70，银行流水含手续费合计 65，差 5');
  assert.equal(unequal.stats.differences, 1);
  assert.deepEqual([unequal.stats.matched, unequal.stats.hit.manual], [{ full: 1, half: 0, none: 1 }, 1]);
});

test('归成一组的有几种币种：各自合计；有一种不等的逐个写明，沿用到下一个批次也一样；认不出的比不了', async () => {
  const [P1, P2] = [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', sell: ['EUR', 50] })];
  const groupOf = (flows, orders = [P1, P2]) => ({ input: { channels, orders, flows }, rows: [...orders.map((_row, index) => P(`P${index + 1}`, 'X')), ...flows.map(({ biz }) => F(biz, 'X'))] });
  const group = async ({ input, rows }) => ({ input, result: await adjustMatching(run(input), rows) });
  const [usd, eur] = [flow({ biz: 'F1', sell: ['USD', 100] }), flow({ biz: 'F2', sell: ['EUR', 50] })];
  const equal = await group(groupOf([usd, eur]));
  assert.deepEqual([gapsOf(equal.result), equal.result.stats.differences, equal.result.stats.matched.full], [[], 0, 2]);
  assert.deepEqual(gapsOf(run({ ...equal.input, batches: [confirmMatching(equal.result, '2026-12v1')] })), []);
  // 手续费算在内；差的只写那一种币种。
  const differs = await group(groupOf([usd, flow({ biz: 'F2', sell: ['EUR', 50], fee: 0.5 })]));
  const note = '主对账ID X 人工归在一起，合计仍不等。卖出：平盘单合计 EUR 50，银行流水含手续费合计 50.5，差 -0.5';
  assert.deepEqual([gapsOf(differs.result), noteOf(orderGaps(differs.result), 'P1')], [['P1 sell manual-diff'], note]);
  const again = run({ ...differs.input, batches: [confirmMatching(differs.result, '2026-12v2')] });
  assert.deepEqual([gapsOf(again), noteOf(orderGaps(again), 'P1')], [['P1 sell manual-diff'], note]);
  // 只有一头有的币种，写明另一头没有。
  const missing = await group(groupOf([usd, flow({ biz: 'F2', sell: ['GBP', 40] })]));
  assert.equal(noteOf(orderGaps(missing.result), 'P1'), '主对账ID X 人工归在一起，合计仍不等。卖出：平盘单合计 EUR 50，没有这个币种的银行流水；银行流水含手续费合计 GBP 40，没有这个币种的平盘单');
  const unclear = await group(groupOf([usd, flow({ biz: 'F2', sell: ['EUR', 50], fee: 'bad' })]));
  assert.equal(noteOf(orderGaps(unclear.result), 'P1'), '主对账ID X 人工归在一起，合计仍不等。卖出：银行流水有币种、金额或手续费认不出的，合计比不了');
});

test('只归一边：没有流水的一边照自动结果的原因，另一边算命中', async () => {
  const auto = run({ orders: [order({ biz: 'P1', no: 'N1' })], flows: [flow({ biz: 'F1', sell: ['USD', 99] })] });
  const result = await adjustMatching(auto, [P('P1', 'N1'), F('F1', 'N1')]);
  assert.deepEqual(pairsOf(result), ['P1 sell F1']);
  assert.deepEqual(gapsOf(result), ['P1 sell manual-diff', 'P1 buy none']);
  assert.deepEqual(result.stats.matched, { full: 0, half: 1, none: 0 });
});

test('填的值没有对应的另一种数据：退回不平表，写明原来的原因', async () => {
  const auto = run({ channels, orders: [order({ biz: 'P1', no: 'N1' })], flows: [flow({ biz: 'F1', sell: ['USD', 7] })] });
  const result = await adjustMatching(auto, [P('P1', 'X'), F('F1', 'Y')]);
  assert.equal(result.outcome.summary.alone, 2);
  assert.deepEqual(gapsOf(result), ['P1 sell manual-alone', 'F1 manual-alone']);
  assert.match(noteOf(orderGaps(result), 'P1'), /^人工填的主对账ID X 只有平盘单，没有银行流水，没有写。原来的原因：没有对应的，/);
  assert.match(noteOf(flowGaps(result), 'F1'), /^人工填的主对账ID Y 只有银行流水，没有平盘单，没有写。原来的原因：没有对应的，/);
});

test('换一行：流水改归到另一张单，原来的单空出来；和自动结果相同的不算动过', async () => {
  const auto = run({ channels, orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', settle: '12-20' })], flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY) })] });
  assert.deepEqual(pairsOf(auto), ['P1 sell F1']);
  const result = await adjustMatching(auto, [P('P2', 'N2'), F('F1', 'N2')]);
  assert.deepEqual(pairsOf(result), ['P2 sell F1']);
  assert.deepEqual(gapsOf(result), ['P1 sell manual-cancel']);
  assert.deepEqual(vetoesOf(result), ['P1 F1']);
  const same = await adjustMatching(auto, [P('P1', 'N1'), F('F1', 'N1')]);
  assert.deepEqual([same.outcome.summary.same, idsOf(same), vetoesOf(same)], [2, idsOf(auto), []]);
});

test('每次回导都从自动结果起算：再读一次结果相同，读到没有调整的恢复成自动结果', async () => {
  const auto = run(pair());
  const tables = (item) => ['orders', 'flows', 'pairs', 'order_gaps', 'flow_gaps', 'vetoes', 'adjustments', 'totals'].map((table) => item.query(`SELECT * FROM ${table}`));
  const rows = [P('P1', 'N2'), F('F1')];
  const once = await adjustMatching(auto, rows);
  const twice = await adjustMatching(once, rows);
  assert.deepEqual(tables(twice), tables(once));
  const back = await adjustMatching(twice, []);
  assert.deepEqual(back.outcome.summary, { rows: 0, grouped: 0, cancelled: 0, same: 0, alone: 0, source: 'same' });
  assert.deepEqual(tables(back), tables(auto));
  assert.deepEqual(back.stats, auto.stats);
});

test('共用一行流水的几张单拆掉一张：剩下的合计不等，差额留在不平表', async () => {
  const auto = run({ channels, orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 50], buy: ['HKD', 390] })],
    flows: [flow({ biz: 'F1', sell: ['USD', 150], link: [gateway('T1', SELL, BUY), gateway('T2', ['USD', 50], ['HKD', 390])] })] });
  const result = await adjustMatching(auto, [P('P2')]);
  assert.deepEqual(pairsOf(result), ['P1 sell F1']);
  assert.deepEqual(gapsOf(result), ['P1 sell manual-diff', 'P2 sell manual-cancel']);
  assert.deepEqual(vetoesOf(result), ['P2 F1']);
});

test('不接受的调整：逐行点名，整份不采用', async () => {
  const auto = run({ channels: [...channels, { channel: 'FX-B', method: '换汇下发类-逐笔核对' }, { channel: 'FX-Z', method: '平盘账单类-汇总轧差核对' }],
    orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2' }), order({ biz: 'P2', no: 'N3' }), order({ biz: 'PZ', channel: 'FX-Z' }), order({ biz: 'PB', no: 'NB', channel: 'FX-B' }), order({ biz: 'P-same', buy: ['USD', 100] })],
    flows: [flow({ biz: 'F1', sell: ['USD', 5] }), flow({ biz: 'F2', buy: BUY }), flow({ biz: 'F3', sell: SELL, dir: 0 }), flow({ biz: 'FB', sell: SELL, fx: 'FX-B', link: gateway('TB', SELL, BUY) }), flow({ biz: 'FW', sell: SELL, pending: true })] });
  const result = await adjustMatching(auto, [['别的', 'P1', 'X', ''], P('P9', 'X'), P('PZ', 'X'), P('P-same', 'X'), P('P2', 'X'), P('', 'X'), P('P1', '/'), F('', 'X'), F('F9', 'X'), F('F2', 'X'), F('FW', 'X'), F('F3', 'X'),
    P('P1', 'X'), P('P1', 'Y'), P('P2', 'X', '第 3 行'), P('P1', 'X', '平盘单#4'), P('PB', 'X')]);
  assert.deepEqual(errorsOf(result), [
    '2 数据类型「别的」不认识，请填「平盘单」或「银行流水」',
    '3 平盘单 BizId「P9」不在这次的平盘单里',
    '4 平盘单 BizId「PZ」归在「渠道不核对」，不参与匹配，不能调整',
    '5 平盘单 BizId「P-same」归在「买卖同币种」，不参与匹配，不能调整',
    '6 平盘单 BizId「P2」有 2 行，请填行标识（「平盘单不平」的第一列）',
    '7 BizId 与行标识都没有填，认不出是哪一行',
    '8 匹配主对账ID 不能是「/」；要取消匹配请留空',
    '9 银行流水的 BizId 不能为空',
    '10 银行流水 BizId「F9」不在这次的银行流水里',
    '11 银行流水 BizId「F2」归在「换汇下发渠道的收款」，不参与匹配，不能调整',
    '12 银行流水 BizId「FW」归在「资金性质待确认」，不参与匹配，不能调整',
    '13 银行流水 BizId「F3」的借贷方向认不出，不能归组',
    '15 与第 14 行是同一行数据，只能出现一次',
    '16 行标识「第 3 行」认不出，请照「平盘单不平」的第一列填',
    '17 行标识「平盘单#4」那一行的 BizId 是「PB」，与填的「P1」不同',
    '18 主对账ID「X」在第 14 行填给了换汇渠道「FX-A」，这一行是「FX-B」，不同渠道不能归在一起'
  ]);
  assert.equal(result.outcome.errorCount, 16);
  // 填的值别的渠道在用：没有动到的行也要比。
  assert.deepEqual(errorsOf(await adjustMatching(auto, [P('P1', 'NB'), F('F1', 'NB')])), ['2 主对账ID「NB」已经用在换汇渠道「FX-B」，这一行是「FX-A」，不同渠道不能归在一起', '3 主对账ID「NB」已经用在换汇渠道「FX-B」，这一行是「FX-A」，不同渠道不能归在一起']);
  // 那边的都挪走了，就可以用。
  assert.equal((await adjustMatching(auto, [P('PB', 'M'), F('FB', 'M'), P('P1', 'NB'), F('F1', 'NB')])).outcome.status, 'success');
});

test('填的值别的渠道原来在用：按调整以后的算，那边没有行再写着它就能用；自己渠道自动结果里就用着它的，也能用', async () => {
  const channels = ['FX-A', 'FX-B'].map((channel) => ({ channel, method: '换汇下发类-逐笔核对' }));
  const twice = Array.from({ length: 2 }, () => order({ biz: 'PB', no: 'NB', channel: 'FX-B' }));
  const auto = run({ channels, orders: [order({ biz: 'P1', no: 'N1' }), ...twice], flows: [flow({ biz: 'F1', sell: ['USD', 99] }), flow({ biz: 'FB', sell: SELL, fx: 'FX-B' })] });
  const finals = ({ outcome, query }) => [outcome.status, query('SELECT biz_id AS biz, final_id AS id FROM orders ORDER BY seq').map(({ biz, id }) => `${biz} ${id}`)];
  // PB 导了两行、内容相同：重复的那一行跟着算数的那一行走。
  assert.deepEqual(finals(await adjustMatching(auto, [P('PB', 'M'), F('FB', 'M'), P('P1', 'NB'), F('F1', 'NB')])), ['success', ['P1 NB', 'PB M', 'PB M']]);
  // 只让出平盘单，那边的流水还写着它：仍算在用。
  for (const value of ['M', '']) assert.match(errorsOf(await adjustMatching(auto, [P('PB', value), P('P1', 'NB'), F('F1', 'NB')]))[0], /^3 主对账ID「NB」已经用在换汇渠道「FX-B」/);
  // 两个渠道自动结果就都写 N1（同一个订单号）：不是填错了行，把自己渠道原来的挪走、再往 N1 里归别的也接受。
  const shared = run({ channels, orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 300] }), order({ biz: 'PB', no: 'N1', channel: 'FX-B' })],
    flows: [flow({ biz: 'F1', sell: SELL }), flow({ biz: 'F2', sell: ['USD', 299] }), flow({ biz: 'FB', sell: SELL, fx: 'FX-B' })] });
  assert.deepEqual(finals(await adjustMatching(shared, [P('P1', 'M'), F('F1', 'M'), P('P2', 'N1'), F('F2', 'N1')])), ['success', ['P1 M', 'P2 N1', 'PB N1']]);
});

test('没有动到的行：原因与说明照自动结果，不随回导重写；确认以后重新运行才更新', async () => {
  const input = { channels, orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2' })], flows: [flow({ biz: 'F1', sell: SELL })] };
  const auto = run(input);
  const cancelled = await adjustMatching(auto, [P('P1')]);
  const text = '币种金额相同的流水 F1 配给了平盘单 N1';
  assert.deepEqual([gapsOf(cancelled), noteOf(orderGaps(auto), 'P2'), noteOf(orderGaps(cancelled), 'P2')], [['P1 sell manual-cancel', 'P2 sell taken', 'F1 manual-cancel'], text, text]);
  const again = run({ ...input, batches: [confirmMatching(cancelled, '2026-12v1')] });
  assert.deepEqual([pairsOf(again), noteOf(orderGaps(again), 'P1')], [['P2 sell F1'], '币种金额相同的流水 F1 配给了平盘单 N2']);
});

test('BizId 为空或重复的平盘单靠行标识认行，只认这次运行导出的', async () => {
  const auto = run({ channels, orders: [order({ biz: '', no: 'N1' }), order({ biz: 'P2', no: 'N2' }), order({ biz: 'P2', no: 'N3' })], flows: [flow({ biz: 'F1', sell: SELL }), flow({ biz: 'F2', sell: SELL })] });
  const rows = [P('', 'X', '平盘单#0'), F('F1', 'X'), P('P2', 'Y', '平盘单#2'), F('F2', 'Y')];
  const result = await adjustMatching(auto, rows);
  assert.deepEqual(result.query("SELECT order_no AS no, final_id AS id FROM orders ORDER BY seq"), [{ no: 'N1', id: 'X' }, { no: 'N2', id: '' }, { no: 'N3', id: 'Y' }]);
  for (const runId of ['另一次运行', '']) {
    const other = await adjustMatching(auto, rows, { runId });
    assert.deepEqual(errorsOf(other).map((text) => text.slice(0, 2)), ['2 ', '4 ']);
    assert.match(other.outcome.errors[0].message, /须填在这次运行导出的待确认表里/);
  }
});

test('重复的平盘单行跟着算数的那一行', async () => {
  const auto = run({ channels, orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P1', no: 'N1' })], flows: [flow({ biz: 'F1', sell: SELL, link: gateway('T1', SELL, BUY) })] });
  const result = await adjustMatching(auto, [P('P1', 'X'), F('F1', 'X')]);
  assert.deepEqual(result.query('SELECT kind, final_id AS id, hit FROM orders ORDER BY seq'), [{ kind: 'matching', id: 'X', hit: 'manual' }, { kind: 'repeat', id: 'X', hit: 'manual' }]);
  assert.match(errorsOf(await adjustMatching(auto, [P('', 'X', '平盘单#1')]))[0], /行标识「平盘单#1」与「平盘单#0」的内容相同，请填后一个/);
});

test('互不相干的几张单写成同一个值：人工挪开以后不再提示', async () => {
  const input = pair();
  const auto = run({ ...input, orders: [order({ biz: 'P1', no: 'N1', 备注: 'S' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 200], buy: ['HKD', 1560], 备注: 'S' })], config: { general: { mainId: { source: 'order', field: '备注' } } } });
  assert.equal(auto.stats.shared, 1);
  const moved = await adjustMatching(auto, [P('P2', 'N2'), F('F2', 'N2')]);
  assert.equal(moved.stats.shared, 0);
});

test('确认成批次：抄下每一行的原值', () => {
  const auto = run(pair());
  const batch = confirmMatching(auto, '2026-12v1');
  const meta = Object.fromEntries(batch.query('SELECT key, value FROM meta').map(({ key, value }) => [key, value]));
  assert.deepEqual([meta.kind, meta.batchNo, meta.period, meta.version, meta.orderBatch], ['batch', '2026-12v1', '2026-12', '1', '2026-12v1']);
  assert.deepEqual(batch.query('SELECT cells FROM order_cells ORDER BY seq').map(({ cells }) => JSON.parse(cells)[27]), ['P1', 'P2']);
  assert.equal(batch.query('SELECT COUNT(*) AS n FROM flow_cells')[0].n, 2);
});

// —— 沿用以前的批次 ——

const confirmed = (input, batchNo = '2026-12v1') => confirmMatching(run(input), batchNo);
const sourcesOf = (result) => matchedRows(result).map(({ order: biz, flow: item, hit, source, gap, id }) => [biz, item, hit, source, gap, id]);

test('以前自动配过的沿用：命中类型与主对账ID 照那次的；取消过的不再自动配成同一对', async () => {
  const first = run(pair());
  const again = run({ ...pair(), batches: [confirmMatching(first, '2026-12v1')] });
  assert.deepEqual(sourcesOf(again), [['P1', 'F1', 'exact', 'prior', 0, 'N1'], ['P2', 'F2', 'exact', 'prior', 0, 'N2']]);
  assert.equal(matchedRows(again)[0].note, '沿用批次 2026-12v1');
  const batch = confirmMatching(await adjustMatching(first, [F('F1')]), '2026-12v2');
  const cancelled = run({ ...pair(), batches: [batch] });
  assert.deepEqual(gapsOf(cancelled), ['P1 sell manual-cancel', 'F1 manual-cancel']);
  assert.match(noteOf(flowGaps(cancelled), 'F1'), /以前人工取消过与平盘单 N1 的匹配，不再自动配/);
  // 取消过的又归到一起：不再算取消，以后照常沿用。
  const rejoined = await adjustMatching(cancelled, [P('P1', 'N1'), F('F1', 'N1')]);
  assert.deepEqual(vetoesOf(rejoined), []);
  assert.deepEqual(sourcesOf(run({ ...pair(), batches: [confirmMatching(rejoined, '2026-12v3'), batch] }))[0], ['P1', 'F1', 'manual', 'prior-manual', 0, 'N1']);
});

test('以前人工归在一起的沿用，合计不等的差额照样列出', async () => {
  const input = { channels, orders: [order({ biz: 'P1', no: 'N1' })], flows: [flow({ biz: 'F1', sell: ['USD', 90] })] };
  const batch = confirmMatching(await adjustMatching(run(input), [P('P1', 'X'), F('F1', 'X')]), '2026-12v1');
  const again = run({ ...input, batches: [batch] });
  assert.deepEqual(sourcesOf(again), [['P1', 'F1', 'manual', 'prior-manual', 0, 'X']]);
  assert.deepEqual(gapsOf(again), ['P1 sell manual-diff']);
  assert.equal(again.stats.differences, 1);
  // 沿用着的再取消：照样算取消过。
  assert.deepEqual(vetoesOf(await adjustMatching(again, [P('P1')])), ['P1 F1']);
});

test('整组缺了行的不沿用：在场的不配给别的，写明配给了谁；币种金额变了的按新的处理', () => {
  const batch = confirmed(pair());
  const others = order({ biz: 'P3', no: 'N3' });
  const missing = run({ ...pair(), orders: [others], flows: pair().flows.slice(0, 1), batches: [batch] });
  assert.deepEqual(gapsOf(missing), ['P3 sell taken', 'F1 prior-batch']);
  assert.match(noteOf(orderGaps(missing), 'P3'), /流水 F1 的币种金额相同，但它在批次 2026-12v1 里已经配给平盘单 N1/);
  assert.match(noteOf(flowGaps(missing), 'F1'), /批次 2026-12v1 里已经配给平盘单 N1（主对账ID N1）。平盘单 N1 这次不在/);
  const noFlow = run({ ...pair(), flows: [flow({ biz: 'F9', sell: SELL, link: gateway('T9', SELL, BUY) }), pair().flows[1]], batches: [batch] });
  assert.deepEqual(gapsOf(noFlow), ['P1 sell prior-batch', 'F9 taken']);
  const changed = run({ ...pair(), orders: [order({ biz: 'P1', no: 'N1', sell: ['USD', 101] }), pair().orders[1]], batches: [batch] });
  assert.deepEqual(gapsOf(changed), ['P1 sell amount', 'F1 amount']);
  assert.match(noteOf(orderGaps(changed), 'P1'), /批次 2026-12v1 里配过（主对账ID N1），这次渠道、方向、币种或金额变了，按新的处理/);
});

test('平盘单这次自己就不能自动配的，原因写它自己的，另注明以前配过', () => {
  const batch = confirmed(pair());
  const input = pair();
  const result = run({ ...input, orders: [...input.orders, order({ biz: 'P1', no: 'N8', 备注: '内容不同' })], batches: [batch] });
  // BizId 重复而内容不同：认不准是哪一行，流水不再配给别的。
  assert.deepEqual(result.query("SELECT o.order_no AS no, g.reason FROM order_gaps g JOIN orders o ON o.seq = g.oseq ORDER BY o.seq").map(({ no, reason }) => `${no} ${reason}`), ['N1 biz-id', 'N8 biz-id']);
  assert.equal(flowGaps(result)[0].reason, 'prior-batch');
});

test('以前配过的同一笔流水换了 BizId 再来：可能重复，不配给别的单', () => {
  const input = pair();
  const batch = confirmed(input);
  const again = run({ ...input, orders: [...input.orders, order({ biz: 'P3', no: 'N3' })], flows: [...input.flows, flow({ biz: 'F1-again', sell: SELL, link: gateway('T1', SELL, BUY) })], batches: [batch] });
  assert.deepEqual(gapsOf(again), ['P3 sell taken', 'F1-again repeat']);
  assert.match(noteOf(flowGaps(again), 'F1-again'), /批次 2026-12v1 里已经配过银行流水 F1，两行是同一张网关单的同一边，可能重复/);
});

test('调拨单的付款以前配过，收款这次才到：只配给同一张平盘单', () => {
  const gate = gateway('T1', SELL, BUY);
  const orders = [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', settle: '12-14' })];
  const out = flow({ biz: 'F-out', sell: SELL, link: gate });
  const batch = confirmed({ orders, flows: [out] });
  const later = run({ orders, flows: [out, flow({ biz: 'F-in', buy: BUY, link: gate, bill: '12-14' })], batches: [batch] });
  assert.deepEqual(pairsOf(later), ['P1 sell F-out', 'P1 buy F-in']); // 单看日期会配给同一天的 P2
  const gone = run({ orders: orders.slice(1), flows: [flow({ biz: 'F-in', buy: BUY, link: gate, bill: '12-14' })], batches: [batch] });
  assert.deepEqual(gapsOf(gone).filter((text) => text.startsWith('F')), ['F-in prior-batch']);
  assert.match(noteOf(flowGaps(gone), 'F-in'), /调拨单 T1 的卖出在批次 2026-12v1 里已经配给平盘单 N1，这次不在/);
});

test('每一行只看最近一个对它有结论的批次', async () => {
  const input = pair();
  const old = confirmed(input);
  const latest = confirmMatching(await adjustMatching(run(input), [P('P1', 'N2'), F('F1', 'N2')]), '2026-12v2');
  const result = run({ ...input, batches: [latest, old] });
  assert.deepEqual(idsOf(result), { F1: 'N2 manual', F2: 'N2 manual', P1: 'N2 manual', P2: 'N2 manual' });
  // 最近的批次里没有它的，看再早的。
  const partial = confirmMatching(await adjustMatching(run({ ...input, orders: input.orders.slice(1), flows: input.flows.slice(1) }), [P('P2', 'Z'), F('F2', 'Z')]), '2026-12v3');
  assert.deepEqual(idsOf(run({ ...input, batches: [partial, old] })), { F1: 'N1 exact', F2: 'Z manual', P1: 'N1 exact', P2: 'Z manual' });
});

test('系统里写进了别的原主对账ID：以前自动配的放开，按原主对账ID 配', () => {
  const link = (no) => gateway(no, SELL, BUY);
  const orders = [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2', settle: '12-13' })];
  const flows = (first, second) => [flow({ biz: 'F1', sell: SELL, link: link('T1'), main: first }), flow({ biz: 'F2', sell: SELL, link: link('T2'), bill: '12-13', main: second })];
  const batch = confirmed({ channels, orders, flows: flows(null, null) });
  const swapped = run({ channels, orders: [order({ biz: 'P1', no: 'N1', main: 'M' }), orders[1]], flows: flows(null, 'M'), batches: [batch] });
  assert.deepEqual(sourcesOf(swapped)[0], ['P1', 'F2', 'fuzzy', 'origin', 3, 'M']);
});

test('原主对账ID 那次就指着组外的：那次没有这样配，同样的数据再跑一遍也不换', () => {
  // P1 的买卖两边配给了同一张调拨单 T1；F2 的原主对账ID 也是 M，只比得上卖出，那次配给了 P2。
  const gate = gateway('T1', SELL, BUY);
  const input = (main) => ({ orders: [order({ biz: 'P1', no: 'N1', main: 'M' }), order({ biz: 'P2', no: 'N2', settle: '12-13' })],
    flows: [flow({ biz: 'F-out', sell: SELL, link: gate, bill: '12-26' }), flow({ biz: 'F-in', buy: BUY, link: gate, main: 'M' }), flow({ biz: 'F2', sell: SELL, bill: '12-13', main, link: gateway('O1', SELL, BUY, 'outbound') })] });
  const auto = run(input('M'));
  assert.deepEqual(pairsOf(auto), ['P1 sell F-out', 'P1 buy F-in', 'P2 sell F2']);
  const again = (batch) => matchedRows(run({ ...input('M'), batches: [batch] })).map((row) => `${row.order} ${row.side} ${row.flow} ${row.source}`);
  assert.deepEqual(again(confirmMatching(auto, '2026-12v1')), ['P1 sell F-out prior', 'P1 buy F-in origin', 'P2 sell F2 prior']);
  // 那次 F2 还没有写着 M，这次写上了：P1 与 T1 本来就按原主对账ID 配得上，都照旧（F-out 晚了 16 天，放开了按日期配不回去）。
  assert.deepEqual(again(confirmed(input(null), '2026-12v2')), ['P1 sell F-out prior', 'P1 buy F-in origin', 'P2 sell F2 prior']);
});

test('以前人工归在一起的整组取消：组里的平盘单与流水两两都算取消过，不会交叉着又自动配上；只拆开一部分的，还在一起的不算', async () => {
  const input = { channels, orders: ['1', '2'].map((n) => order({ biz: `P${n}`, no: `N${n}` })), flows: ['1', '2'].map((n) => flow({ biz: `F${n}`, sell: SELL })) };
  const grouped = await adjustMatching(run(input), [P('P1', 'X'), P('P2', 'X'), F('F1', 'X'), F('F2', 'X')]);
  const batches = [confirmMatching(grouped, '2026-12v71')];
  const again = run({ ...input, batches });
  assert.deepEqual(matchedRows(again).map((row) => `${row.order} ${row.flow} ${row.source}`), ['P1 F1 prior-manual', 'P2 F2 prior-manual']);
  const cancelled = await adjustMatching(again, [P('P1'), P('P2'), F('F1'), F('F2')]);
  assert.deepEqual([vetoesOf(cancelled), matchedRows(cancelled)], [['P1 F1', 'P1 F2', 'P2 F1', 'P2 F2'], []]);
  const later = run({ ...input, batches: [confirmMatching(cancelled, '2026-12v72'), ...batches] });
  assert.deepEqual([matchedRows(later), gapsOf(later)], [[], ['P1 sell manual-cancel', 'P2 sell manual-cancel', 'F1 manual-cancel', 'F2 manual-cancel']]);
  // 只把 P2 拿出来：P2 与两行流水都算取消过，P1 与它们还在一起。
  const part = await adjustMatching(run({ ...input, batches }), [P('P2')]);
  assert.deepEqual(vetoesOf(part), ['P2 F1', 'P2 F2']);
  // 组再大也逐对记全；要逐对记的超过 100 万对的，整份调整不接受，点名是哪一组。
  const large = async (n, m) => {
    const [orders, flows] = [[n, (key) => order({ biz: `P${key}`, no: `N${key}` })], [m, (key) => flow({ biz: `F${key}`, sell: SELL })]].map(([count, make]) => Array.from({ length: count }, (_value, index) => make(String(index).padStart(4, '0'))));
    const all = (value) => [...orders.map((_item, index) => P(`P${String(index).padStart(4, '0')}`, value)), ...flows.map((_item, index) => F(`F${String(index).padStart(4, '0')}`, value))];
    const old = confirmMatching(await adjustMatching(run({ channels, orders, flows }), all('G')), '2026-12v1');
    return { orders, flows, old, cancelled: await adjustMatching(run({ channels, orders, flows, batches: [old] }), all('')) };
  };
  const { orders, flows, old, cancelled: whole } = await large(101, 100);
  assert.equal(vetoesOf(whole).length, 10100);
  assert.deepEqual(matchedRows(run({ channels, orders, flows, batches: [confirmMatching(whole, '2026-12v2'), old] })), []);
  assert.match(errorsOf((await large(1001, 1000)).cancelled).join(), /主对账ID「G」是人工归成的一组（沿用批次 2026-12v1），卖出那边有 1001 张平盘单、1000 行银行流水。拆开以后要逐对记下 1001000 对，超过上限 1000000 对/);
  // 整组换一个值还在一起：没有取消过的。
  const moved = await adjustMatching(run({ ...input, batches }), [P('P1', 'Y'), P('P2', 'Y'), F('F1', 'Y'), F('F2', 'Y')]);
  assert.deepEqual(vetoesOf(moved), []);
});

test('几张互不相干的单写成同一个主对账ID：回导与自动结果相同的值，仍要再问；真的归成一组的不再问', async () => {
  const config = { general: { mainId: { source: 'order', field: '备注' } } };
  const world = pair();
  const auto = run({ ...world, config, orders: [order({ biz: 'P1', no: 'N1', 备注: 'Z' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 200], buy: ['HKD', 1560], 备注: 'Z' }), order({ biz: 'P3', no: 'N3', sell: ['USD', 5] })], flows: [...world.flows, flow({ biz: 'F3', sell: ['USD', 6] })] });
  assert.deepEqual([auto.stats.shared, auto.stats.sharedNames], [1, ['Z']]);
  const same = await adjustMatching(auto, [F('F1', 'Z'), P('P2', 'Z')]);
  assert.deepEqual([same.outcome.summary.same, same.stats.shared, same.stats.sharedNames], [2, 1, ['Z']]);
  // 不同订单号的那张挪走，剩下的两张在两个渠道、是同一个订单号：不用再问。
  const channels = ['FX-A', 'FX-B'].map((channel) => ({ channel, method: '换汇下发类-逐笔核对' }));
  const one = (biz, no, amount, channel) => [order({ biz, no, channel, sell: ['USD', amount], 备注: 'Z' }), flow({ biz: `F-${biz}`, sell: ['USD', amount], fx: channel })];
  const rows = [one('Q1', 'N1', 11, 'FX-A'), one('Q2', 'N1', 12, 'FX-B'), one('Q3', 'N3', 13, 'FX-A')];
  const twin = run({ channels, config, orders: rows.map(([item]) => item), flows: rows.map(([, item]) => item) });
  assert.equal(twin.stats.shared, 1);
  assert.equal((await adjustMatching(twin, [P('Q3', 'Y'), F('F-Q3', 'Y')])).stats.shared, 0);
  // 自动结果里不用问的 N1（两个渠道、同一个订单号），由人工把 FX-B 里别的订单号归了进去：与 FX-A 那张互不相干，要问。
  const plain = run({ channels, orders: [order({ biz: 'Q1', no: 'N1', sell: ['USD', 11] }), order({ biz: 'Q2', no: 'N1', channel: 'FX-B', sell: ['USD', 12] }), order({ biz: 'Q3', no: 'N3', channel: 'FX-B', sell: ['USD', 13] })],
    flows: [flow({ biz: 'F-Q1', sell: ['USD', 11] }), flow({ biz: 'F-Q2', sell: ['USD', 12], fx: 'FX-B' }), flow({ biz: 'F-Q3', sell: ['USD', 13], fx: 'FX-B' })] });
  const mixed = await adjustMatching(plain, [P('Q3', 'N1'), F('F-Q3', 'N1')]);
  assert.deepEqual([plain.stats.shared, mixed.stats.shared, mixed.stats.sharedNames], [0, 1, ['N1']]);
  // 只动其中一张、或往 Z 里另归一行，剩下的仍互不相干，还要再问。
  const joined = await adjustMatching(auto, [F('F3', 'Z')]);
  assert.deepEqual([idsOf(joined).P1, joined.stats.shared], ['Z manual', 1]);
  const third = [order({ biz: 'P4', no: 'N4', sell: ['USD', 300], buy: ['HKD', 2340], 备注: 'Z' }), flow({ biz: 'F4', sell: ['USD', 300] })];
  const three = run({ ...world, config, orders: [order({ biz: 'P1', no: 'N1', 备注: 'Z' }), order({ biz: 'P2', no: 'N2', sell: ['USD', 200], buy: ['HKD', 1560], 备注: 'Z' }), third[0], order({ biz: 'P3', no: 'N3', sell: ['USD', 5] })], flows: [...world.flows, third[1], flow({ biz: 'F3', sell: ['USD', 6] })] });
  const cancelled = await adjustMatching(three, [P('P4', ''), F('F4', '')]);
  assert.deepEqual([idsOf(cancelled).P1, idsOf(cancelled).P4, cancelled.stats.shared], ['Z manual', '', 1]);
  // 另外两张都取消，再把 P3 归进 P1 的 Z：是人工定的一组，不用再问。
  const merged = await adjustMatching(three, [P('P4', ''), F('F4', ''), P('P2', ''), F('F2', ''), P('P3', 'Z'), F('F3', 'Z')]);
  assert.deepEqual([idsOf(merged).P1, idsOf(merged).P3, merged.stats.shared], ['Z manual', 'Z manual', 0]);
});
