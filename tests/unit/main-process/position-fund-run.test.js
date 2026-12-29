'use strict';

// 平盘资金性质校验·运行（真实 xlsx → 数据文件 → 结果文件）。渠道、单号、金额均为虚构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CHANNELS, UBS, fxTransfer, bankRow, transferRow, repairRow, inboundRow, outboundRow, payoutRow } = require('../../helpers/position-fund-nature');
const { runTables } = require('../../helpers/position-fund-files');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (tables) => runTables(dir, { ...CHANNELS, ...tables });
}
// 结果按 BizId 列出：[去向, 原因, 新 FundType, 新换汇渠道, 范围]
const byBiz = (rows) => Object.fromEntries(rows.map((row) => [row.biz_id, [row.outcome, row.reason, row.new_type, row.new_fx, row.scope]]));
const T1 = fxTransfer();

test('全部几类走一遍：调拨两边、入账、出账、测试付款、账户类、FX-buy；只计数的不写进结果', async (t) => {
  const run = setup(t);
  const { outcome, rows, query } = await run({ ...T1,
    bank: [
      bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO' }),
      bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'RI', ...UBS }),
      bankRow({ biz: 'INB-FX', type: 'Inbound', credit: 5, recon: 'I1' }),
      bankRow({ biz: 'INB-PLAIN', type: 'Inbound', credit: 5, recon: 'I2' }),
      bankRow({ biz: 'INB-NONE', type: 'Inbound', credit: 5, recon: 'I9' }),
      bankRow({ biz: 'OB', type: 'outbound', debit: 5, recon: '', ChannelOrderNo: 'O1' }),
      bankRow({ biz: 'TEST', type: 'Test', debit: 5, recon: '', CustomerRef: 'P1' }),
      bankRow({ biz: 'ACC', type: 'Others', credit: 5, 'Payee CardNo': '100200300', 'Drawee CardNo': '555666777' }),
      bankRow({ biz: 'BUY', type: 'FX-buy', credit: 5, channel: 'SCB', region: 'GB' }),
      bankRow({ biz: 'HX', type: 'HX-in', credit: 5 }),
      bankRow({ biz: 'OTHER', type: 'Inbound', credit: 5, recon: 'I1', ...UBS }),
      bankRow({ biz: 'UNMAPPED', type: 'Inbound', credit: 5, recon: 'I1', channel: 'JPM', region: 'US' })
    ],
    inbound: [inboundRow({ recon: 'I1', origin: 'EUR' }), inboundRow({ recon: 'I2' })], outbound: [outboundRow({ recon: 'O1', origin: 'EUR' })], payout: [payoutRow({ recon: 'P1' })],
    accounts: [{ bankNo: '100200300', systemNo: '', status: '正常', nature: '自有', currency: 'USD' }, { bankNo: '555666777', systemNo: '', status: '正常', nature: '客资', currency: 'HKD' }] });
  assert.equal(outcome.status, 'success');
  assert.deepEqual(byBiz(rows), {
    OUT: ['changed', '', 'Fundtransfer-out&FX', 'FX-HSBC', 0], IN: ['changed', '', 'Fundtransfer-in&FX', 'FX-HSBC', 1], 'INB-FX': ['changed', '', 'Inbound&FX', 'FX-HSBC', 0],
    'INB-NONE': ['missed', '', '', '', 0], OB: ['changed', '', 'Outbound&FX', 'FX-HSBC', 0], ACC: ['changed', '', 'Others&FX', 'FX-HSBC', 0], BUY: ['changed', '', 'FX-buy', 'FX-SCB', 0]
  });
  const { stats } = outcome;
  assert.deepEqual(stats.counts, { verified: 2, changed: 5, initiator: 0, pending: 0, missed: 1, none: 1, kept: 0 });
  assert.equal(stats.total, 9);
  assert.deepEqual([stats.outside.changed, stats.missing, stats.transfers, stats.adjusted], [1, { count: 0, groups: [] }, { orders: 1, fx: 1 }, 0]);
  assert.deepEqual([stats.channels.withoutRows, stats.channels.withoutMapping, stats.channels.unmapped], [[], [], 1]);
  assert.deepEqual(query('SELECT biz_id, order_no, dir FROM claims ORDER BY biz_id'), [{ biz_id: 'IN', order_no: 'T1', dir: 1 }, { biz_id: 'OUT', order_no: 'T1', dir: 2 }]);
  assert.deepEqual(query('SELECT out_ref, in_ref, pay_bank, recv_bank, note FROM transfer_rows'), [{ out_ref: 'RO', in_ref: 'RI', pay_bank: 'HSBC-SG', recv_bank: 'UBS-LU', note: '' }]);
});

test('缺买入方流水：没有选择跳过时只返回清单；补导后对上；跳过时继续，清单写进结果', async (t) => {
  const run = setup(t);
  const bank = [bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO' })];
  const stopped = await run({ ...T1, bank });
  assert.deepEqual(stopped.outcome, { status: 'missing-buyers', missing: { count: 1, groups: [{ channel: 'UBS-LU', status: 'channel-absent', currency: 'HKD', count: 1, amount: '7800' }] } });
  const skipped = await run({ ...T1, bank, skipMissingBuyers: true });
  assert.equal(skipped.outcome.stats.missing.count, 1);
  assert.deepEqual(skipped.query('SELECT order_no, status, channel, amount, refs FROM missing_buyers'), [{ order_no: 'T1', status: 'channel-absent', channel: 'UBS-LU', amount: '7800', refs: 'RI' }]);
  const buyer = [bankRow({ biz: 'IN', type: 'Inbound', credit: 7800, currency: 'HKD', recon: 'RI', ...UBS }), bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO' })];
  const filled = await run({ ...T1, bank, buyer: [bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'RI', ...UBS }), buyer[1]] });
  assert.deepEqual(byBiz(filled.rows), { OUT: ['changed', '', 'Fundtransfer-out&FX', 'FX-HSBC', 0], IN: ['changed', '', 'Fundtransfer-in&FX', 'FX-HSBC', 1] });
  assert.deepEqual(filled.rows.map((row) => row.src), [0, 1]);
  // FundType 不是调拨的：对上了也只列入待确认。
  const typed = await run({ ...T1, bank, buyer });
  assert.deepEqual(byBiz(typed.rows).IN, ['pending', 'not-transfer-type', 'Fundtransfer-in&FX', 'FX-HSBC', 1]);
});

test('单号对得上、金额不符的买入方流水：仍算缺，同时列出那几行供发起方处理；FundType 不是调拨的，渠道、方向、币种都相同才算', async (t) => {
  const run = setup(t);
  const near = (biz, type, credit, extra = {}) => bankRow({ biz, type, credit, currency: 'HKD', recon: 'RI', ...UBS, ...extra });
  const { outcome, rows } = await run({ ...T1, skipMissingBuyers: true, bank: [bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO' }), near('NEAR', 'FundTransfer-in', 7000), near('TYPED', 'Inbound', 1),
    near('OTHER-CUR', 'Inbound', 2, { currency: 'EUR' }), near('OTHER-CH', 'Inbound', 2, { region: 'SG' })] });
  assert.deepEqual(outcome.stats.missing.groups.map((group) => group.status), ['mismatch']);
  const owed = ['pending', 'transfer-mismatch', 'Fundtransfer-in&FX', 'FX-HSBC', 1];
  assert.deepEqual(byBiz(rows), { OUT: ['changed', '', 'Fundtransfer-out&FX', 'FX-HSBC', 0], NEAR: owed, TYPED: owed });
  const total = 'Reference RI：调拨单 T1 合计 7800，流水 2 行合计 7001，差 799';
  assert.deepEqual(['NEAR', 'TYPED'].map((biz) => rows.find((row) => row.biz_id === biz).basis.split(total)[1]), ['。调拨单 T1 的收款由你作为发起方回填', '。FundType 是「Inbound」，不是调拨。调拨单 T1 的收款由你作为发起方回填']);
  assert.deepEqual(outcome.stats.reasons, [{ reason: 'transfer-mismatch', count: 2 }]);
});

test('由我回填的收款没对上、落在我自己的另一个渠道里：建议值是付款渠道的换汇渠道；别人发起的不给建议值', async (t) => {
  const run = setup(t);
  const into = { recv: 'SCB-GB', into: ['EUR', 900] };
  const repaired = (no, ref) => repairRow({ no, side: 'in', ref, currency: 'EUR', amount: 900 });
  const credit = (biz, recon, type = 'FundTransfer-in') => bankRow({ biz, type, credit: 890, currency: 'EUR', recon, channel: 'SCB', region: 'GB' });
  const { rows } = await run({ skipMissingBuyers: true, transfer: [transferRow({ no: 'T1', ...into }), transferRow({ no: 'T2', pay: 'UBS-LU', ...into })],
    repair: [repaired('T1', 'RI1'), repaired('T2', 'RI2')],
    bank: [credit('MINE', 'RI1'), credit('SPLIT', 'RI1', 'Fundtransfer-in&FX-split'), credit('THEIRS', 'RI2')] });
  assert.deepEqual(byBiz(rows), { MINE: ['pending', 'transfer-mismatch', 'Fundtransfer-in&FX', 'FX-HSBC', 0], SPLIT: ['pending', 'transfer-mismatch', 'Fundtransfer-in&FX-split', 'FX-HSBC', 0],
    THEIRS: ['pending', 'transfer-mismatch', '', '', 0] });
  assert.match(rows.find((row) => row.biz_id === 'MINE').basis, /调拨单 T1 的收款由你作为发起方回填$/);
});

test('买入方流水没有自动处理的（主对账Id 对上两行、轧差、修复表用不上、调拨单有问题）：不算缺，也要列出来；付款不在本期的也列', async (t) => {
  const run = setup(t);
  const credit = (biz, recon, extra = {}) => bankRow({ biz, type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon, ...UBS, ...extra });
  const out = (no) => repairRow({ no, side: 'out', ref: `RO-${no}` });
  const { outcome, rows, query } = await run({
    transfer: [transferRow({ no: 'TWO', main: 'M1' }), transferRow({ no: 'NET' }), transferRow({ no: 'BAD' }), transferRow({ no: 'DUP' }), transferRow({ no: 'DUP', into: ['HKD', 7801] }), transferRow({ no: 'LATE' })],
    repair: ['TWO', 'NET', 'BAD', 'DUP'].map(out).concat([repairRow({ no: 'NET', side: 'in', ref: 'RI-NET', type: '多对1（轧差合并）' }), repairRow({ no: 'BAD', side: 'in', ref: 'RI-BAD', result: '修复失败' }),
      repairRow({ no: 'DUP', side: 'in', ref: 'RI-DUP' }), repairRow({ no: 'LATE', side: 'in', ref: 'RI-LATE' })]),
    bank: [...['TWO', 'NET'].map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })), credit('NET-IN', 'RI-NET', { credit: 2800 }), credit('LATE-IN', 'RI-LATE', { credit: 7000 })],
    buyer: [credit('TWO-A', 'M1'), credit('TWO-B', 'M1', { type: 'Inbound' }), credit('TWO-C', 'M1', { type: 'Inbound', credit: 5 }), credit('BAD-IN', 'RI-BAD', { type: 'Fundtransfer-in&FX-split' }), credit('DUP-IN', 'RI-DUP')]
  });
  assert.equal(outcome.status, 'success');
  assert.deepEqual(query('SELECT * FROM missing_buyers'), []);
  const pending = (reason, type = 'Fundtransfer-in&FX', fx = 'FX-HSBC') => ['pending', reason, type, fx, 1];
  const done = ['changed', '', 'Fundtransfer-out&FX', 'FX-HSBC', 0];
  assert.deepEqual(byBiz(rows), { 'OUT-TWO': done, 'OUT-NET': done, 'NET-IN': pending('netting', '', ''), 'LATE-IN': pending('transfer-mismatch'), 'TWO-A': pending('main-id-multiple', '', ''), 'TWO-B': pending('main-id-multiple', '', ''), 'TWO-C': pending('transfer-mismatch'),
    'BAD-IN': pending('repair-issue', 'Fundtransfer-in&FX-split'), 'DUP-IN': pending('order-problem') });
  assert.match(rows.find((row) => row.biz_id === 'NET-IN').basis, /轧差合并，未自动处理：调拨单 NET。调拨单 NET 的收款由你作为发起方回填/);
  assert.deepEqual(outcome.stats.outside.pending, 7);
});

test('同一份输入运行两次，结果逐行相同；只有运行标识不同', async (t) => {
  const run = setup(t);
  const tables = { ...T1, skipMissingBuyers: true, bank: [bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO' }), bankRow({ biz: 'I', type: 'Inbound', credit: 5, recon: 'I1' }),
    bankRow({ biz: 'N', type: 'Fundtransfer-in&FX', credit: 9, recon: 'R9' })], inbound: [inboundRow({ recon: 'I1', origin: 'EUR' })] };
  const [first, second] = [await run(tables), await run(tables)];
  for (const table of ['results', 'claims', 'transfer_rows', 'missing_buyers', 'channels']) assert.deepEqual(second.query(`SELECT * FROM ${table}`), first.query(`SELECT * FROM ${table}`), table);
  assert.deepEqual(second.outcome.stats, first.outcome.stats);
  const runId = ({ query }) => query("SELECT value FROM meta WHERE key = 'runId'")[0].value;
  assert.notEqual(runId(second), runId(first));
});

test('单号是占位的值（被许多张单、许多行流水共用）时运行失败，写明是哪张表的哪个单号', async (t) => {
  const run = setup(t);
  const rows = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  const shared = (message) => (error) => { assert.equal(error.code, 'POSITION_RECON_SHARED_NUMBER'); assert.match(error.message, message); return true; };
  const flows = (type) => rows(4, (index) => bankRow({ biz: `F${index}`, type, credit: 5, recon: '-' }));
  await assert.rejects(run({ bank: flows('FundTransfer-in'), transfer: rows(3, (index) => transferRow({ no: `S${index}`, main: '-' })), maxSharedPairs: 11 }),
    shared(/^单号「-」被「网关原始调拨订单」里的 3 张单与 4 行流水共用，多半是占位的值/));
  await assert.rejects(run({ bank: flows('Inbound'), inbound: rows(3, (index) => inboundRow({ recon: '-', no: `N${index}` })), maxSharedPairs: 11 }), shared(/^单号「-」被「网关原始入账订单」里的 3 张单与 4 行流水共用/));
  assert.equal((await run({ bank: flows('Inbound'), inbound: rows(3, (index) => inboundRow({ recon: '-', no: `N${index}` })), maxSharedPairs: 12 })).outcome.status, 'success');
  // 只有一边很多行也不行：整批要放进内存。订单多、流水多都算。
  await assert.rejects(run({ bank: flows('Inbound'), inbound: [inboundRow({ recon: '-' })], maxSharedRows: 3 }), shared(/^单号「-」被「网关原始入账订单」里的 1 张单与 4 行流水共用/));
  await assert.rejects(run({ bank: flows('FundTransfer-in'), transfer: [transferRow({ no: 'S0', main: '-' })], maxSharedRows: 3 }), shared(/^单号「-」被「网关原始调拨订单」里的 1 张单与 4 行流水共用/));
  assert.equal((await run({ bank: flows('Inbound'), inbound: [inboundRow({ recon: '-' })], maxSharedRows: 4 })).outcome.status, 'success');
  // 占位值来自账单修复表的 Reference 时点名账单修复表。
  await assert.rejects(run({ bank: flows('Inbound'), inbound: rows(3, (index) => inboundRow({ recon: '-', no: `N${index}` })), maxSharedRows: 2 }), shared(/「网关原始入账订单」里的 3 张单与 4 行流水/));
  const fromRepair = { transfer: rows(3, (index) => transferRow({ no: `S${index}`, main: index ? '' : '-' })), repair: rows(2, (index) => repairRow({ no: `S${index + 1}`, side: 'in', ref: '-', type: '多对1' })) };
  await assert.rejects(run({ bank: flows('FundTransfer-in'), ...fromRepair, maxSharedRows: 3 }), shared(/^单号「-」被「网关原始调拨订单」「账单修复表」里的 3 张单与 4 行流水共用/));
  await assert.rejects(run({ bank: flows('FundTransfer-in'), transfer: fromRepair.transfer.slice(1), repair: fromRepair.repair, maxSharedRows: 3 }), shared(/^单号「-」被「账单修复表」里的 2 张单与 4 行流水共用/));
  // 1对多 按拆成几笔算，收付两边取多的：每一笔都要拿主对账Id 的流水比一遍，各留一份候选，只数单会撑满内存。
  const split = { transfer: rows(2, (index) => transferRow({ no: `S${index}`, main: '-' })), skipMissingBuyers: true, bank: flows('FundTransfer-in'),
    repair: rows(2, (index) => [['out', [400, 600]], ['in', [800, 3000, 4000]]].flatMap(([side, parts]) => parts.map((amount, part) => repairRow({ no: `S${index}`, side, ref: `${side}-${index}-${part}`, type: '1对多', amount })))).flat() };
  await assert.rejects(run({ ...split, maxSharedPairs: 23 }), shared(/^单号「-」被「网关原始调拨订单」里的 2 张单（1对多 拆开算共 6 笔）与 4 行流水共用，多半是占位的值/));
  assert.equal((await run({ ...split, maxSharedPairs: 24 })).outcome.status, 'success');
  // 几笔都用同一个 Reference 的也一样；各用各的 Reference，每个只算一笔。
  const renamed = (ref) => ({ ...split, transfer: [transferRow({ no: 'S0' })], repair: [800, 3000, 4000].map((amount, part) => repairRow({ no: 'S0', side: 'in', ref: ref(part), type: '1对多', amount })) });
  await assert.rejects(run({ ...renamed(() => '-'), maxSharedPairs: 11 }), shared(/^单号「-」被「账单修复表」里的 1 张单（1对多 拆开算共 3 笔）与 4 行流水共用/));
  assert.equal((await run({ ...renamed((part) => (part ? `R${part}` : '-')), maxSharedPairs: 4 })).outcome.status, 'success');
});

test('几个单号由同一批单连在一起的，对数合起来算：各自没有超过上限、合计超过的也停下，点名占得最多的几个', async (t) => {
  const run = setup(t);
  const rows = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  const shared = (message) => (error) => { assert.equal(error.code, 'POSITION_RECON_SHARED_NUMBER'); assert.match(error.message, message); return true; };
  // 主对账Id「-」与 Reference「+」都被 3 张单、4 行流水共用：各 12 对，合计 24 对。
  const flows = (no, count = 4) => rows(count, (index) => bankRow({ biz: `F${no}${index}`, type: 'FundTransfer-in', credit: 5, recon: no }));
  const transfer = rows(3, (index) => transferRow({ no: `S${index}`, main: '-' }));
  const refs = (...list) => rows(3, (index) => list.map((ref, at) => repairRow({ no: `S${index}`, side: 'in', ref, type: list.length > 1 ? '1对多' : '多对1', amount: list.length > 1 ? (at ? 1 : 7801 - list.length) : 7800 }))).flat();
  const two = { transfer, repair: refs('+'), skipMissingBuyers: true };
  await assert.rejects(run({ ...two, bank: [...flows('-'), ...flows('+')], maxBatchPairs: 23 }), shared(/^单号「\+」被「账单修复表」里的同一批单共用，这一批与流水合计要核对 24 对，多半是占位的值，没法逐一核对。请在这张表里清空它后重新导入$/));
  assert.equal((await run({ ...two, bank: [...flows('-'), ...flows('+')], maxBatchPairs: 24 })).outcome.status, 'success');
  // 多的在前，清空哪几个就够了只点哪几个。
  await assert.rejects(run({ ...two, bank: [...flows('-', 5), ...flows('+')], maxBatchPairs: 15 }), shared(/^单号「-」被「网关原始调拨订单」里的同一批单共用，这一批与流水合计要核对 27 对/));
  const many = { transfer, repair: refs('a', 'b', 'c', 'd', 'e'), skipMissingBuyers: true, bank: ['a', 'b', 'c', 'd', 'e'].flatMap((no) => flows(no)) };
  await assert.rejects(run({ ...many, maxBatchPairs: 12 }), shared(/^单号「a」「b」「c」「d」被「账单修复表」里的同一批单共用，这一批与流水合计要核对 60 对，.*请在这张表里清空它们后重新导入$/));
  // 没有单把它们连在一起的，各算各的。
  const apart = { ...two, transfer: [...transfer, ...rows(3, (index) => transferRow({ no: `X${index}` }))], repair: rows(3, (index) => repairRow({ no: `X${index}`, side: 'in', ref: '+', type: '多对1' })) };
  assert.equal((await run({ ...apart, bank: [...flows('-'), ...flows('+')], maxBatchPairs: 12 })).outcome.status, 'success');
});

test('占位的主对账Id 在对账单里没有流水时不影响运行：各单仍按自己的 Reference 分开核对', async (t) => {
  const run = setup(t);
  const count = 6;
  const numbers = Array.from({ length: count }, (_, index) => index);
  const { outcome, rows, query } = await run({ maxSharedRows: 3, transfer: numbers.map((index) => transferRow({ no: `S${index}`, main: '-' })),
    repair: numbers.flatMap((index) => [repairRow({ no: `S${index}`, side: 'out', ref: `RO${index}` }), repairRow({ no: `S${index}`, side: 'in', ref: `RI${index}` })]),
    bank: numbers.flatMap((index) => [bankRow({ biz: `OUT${index}`, type: 'FundTransfer-out', debit: 1000, recon: `RO${index}` }), bankRow({ biz: `IN${index}`, type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: `RI${index}`, ...UBS })]) });
  assert.equal(outcome.status, 'success');
  assert.deepEqual([rows.length, rows.every((row) => row.outcome === 'changed'), outcome.stats.transfers], [count * 2, true, { orders: count, fx: count }]);
  assert.equal(query('SELECT COUNT(*) AS n FROM claims')[0].n, count * 2);
});

test('用得到的订单表没有交过来时运行失败，不当成“没找到订单”；设为不校验的不要求', async (t) => {
  const run = setup(t);
  const bank = [bankRow({ biz: 'I', type: 'Inbound', credit: 5, recon: 'I1' })];
  await assert.rejects(run({ bank }), /缺少「网关原始入账订单」/);
  assert.equal((await run({ bank, config: { skipCheck: { enabled: true, types: ['Inbound'] }, customRules: [] } })).outcome.stats.counts.none, 1);
});

test('设为不校验的：不改、按 FundType 列出行数；换汇值的只回填，也算在内；别人的渠道不算', async (t) => {
  const run = setup(t);
  const { outcome, rows } = await run({ config: { skipCheck: { enabled: true, types: ['outbound', 'Inbound', 'Inbound&FX'] }, customRules: [] },
    bank: [bankRow({ biz: 'O1', type: 'outbound', debit: 5 }), bankRow({ biz: 'O2', type: 'outbound', debit: 5 }), bankRow({ biz: 'O3', type: 'outbound', debit: 5 }), bankRow({ biz: 'I1', type: 'Inbound', credit: 5 }),
      bankRow({ biz: 'IF', type: 'Inbound&FX', credit: 5 }), bankRow({ biz: 'HX', type: 'HX-in', credit: 5 }), bankRow({ biz: 'THEIRS', type: 'Inbound', credit: 5, ...UBS })] });
  assert.deepEqual(outcome.stats.skipped, [{ name: 'outbound', rows: 3 }, { name: 'Inbound', rows: 1 }, { name: 'Inbound&FX', rows: 1 }]);
  assert.deepEqual([outcome.stats.counts.none, byBiz(rows)], [5, { IF: ['changed', '', 'Inbound&FX', 'FX-HSBC', 0] }]);
  assert.deepEqual((await run({ bank: [bankRow({ biz: 'B', type: 'FX-buy', credit: 5 })] })).outcome.stats.skipped, []);
});

test('归属只登记由我处理的流水：我的渠道里的（不校验的除外）与由我作为发起方回填的；别人的流水没有列出来，也就不登记', async (t) => {
  const run = setup(t);
  // T1 由我付给 UBS-LU；T2 由 UBS-LU 付给我；T3 两边都与我无关。
  const sides = (no, pay, recv) => ({ order: transferRow({ no, pay, recv }), repair: [repairRow({ no, side: 'out', ref: `RO-${no}` }), repairRow({ no, side: 'in', ref: `RI-${no}` })],
    bank: [['out', pay, { debit: 1000, recon: `RO-${no}` }], ['in', recv, { credit: 7800, currency: 'HKD', recon: `RI-${no}` }]].map(([side, label, values]) => {
      const [channel, region] = label.split('-');
      return bankRow({ biz: `${no}-${side}`, type: `FundTransfer-${side}`, channel, region, ...values });
    }) });
  const all = [sides('T1', 'HSBC-SG', 'UBS-LU'), sides('T2', 'UBS-LU', 'HSBC-SG'), sides('T3', 'UBS-LU', 'UBS-LU')];
  const { query } = await run({ transfer: all.map((item) => item.order), repair: all.flatMap((item) => item.repair), bank: all.flatMap((item) => item.bank) });
  assert.deepEqual(query('SELECT biz_id, order_no FROM claims ORDER BY biz_id').map((row) => `${row.biz_id}|${row.order_no}`), ['T1-in|T1', 'T1-out|T1', 'T2-in|T2']);
  // 对上了 T2，但这个 FundType 设为不校验：不看调拨单，也不登记。
  const skipped = await run({ transfer: [all[1].order], repair: all[1].repair, bank: [bankRow({ biz: 'S', type: 'Inbound', credit: 7800, currency: 'HKD', recon: 'RI-T2' })], config: { skipCheck: { enabled: true, types: ['Inbound'] }, customRules: [] } });
  assert.deepEqual([skipped.query('SELECT * FROM claims'), skipped.rows], [[], []]);
});

test('账单修复表里有、调拨单里没有的订单：流水的单号对上它时说出是哪张单', async (t) => {
  const run = setup(t);
  // GONE 不在调拨单里。RO 只有它用：未命中；RO1 与 T1 共用，合计差的正是它那 5 USD：待确认。
  const { rows } = await run({ ...T1, skipMissingBuyers: true, bank: [bankRow({ biz: 'ALONE', type: 'FundTransfer-out', debit: 7, recon: 'RX' }), bankRow({ biz: 'BOTH', type: 'FundTransfer-out', debit: 1005, recon: 'RO' }),
    bankRow({ biz: 'IN-SIDE', type: 'FundTransfer-in', credit: 7, recon: 'RX' })],
  repair: [...T1.repair, repairRow({ no: 'GONE', side: 'out', ref: 'RX', amount: 7 }), repairRow({ no: 'GONE2', side: 'out', ref: 'RO', amount: 5, type: '多对1' })] });
  const found = Object.fromEntries(rows.map((row) => [row.biz_id, row]));
  assert.deepEqual([found.ALONE.outcome, found.ALONE.basis], ['missed', '账单修复表里这一行的单号属于订单 GONE，但网关原始调拨订单里没有，请核对是否导全']);
  assert.equal(found.BOTH.outcome, 'pending');
  assert.match(found.BOTH.basis, /账单修复表里还有 GONE2 用这个 Reference，调拨单里没有/);
  assert.deepEqual([found['IN-SIDE'].outcome, found['IN-SIDE'].basis], ['missed', '调拨平盘对账单和网关原始调拨订单里都没找到这一行的单号'], '方向不同的不算');
  // 修复表里先失败、后来换了 Reference 才成功的：旧的那个不算；一条成功的都没有时才看。
  const single = async (repair) => (await run({ ...T1, skipMissingBuyers: true, repair: [...T1.repair, ...repair], bank: [bankRow({ biz: 'OLD', type: 'FundTransfer-out', debit: 7, recon: 'RX' })] })).rows[0].basis;
  const failed = repairRow({ no: 'GONE', side: 'out', ref: 'RX', amount: 7, result: '修复失败' });
  assert.match(await single([failed, repairRow({ no: 'GONE', side: 'out', ref: 'RY', amount: 7 })]), /都没找到这一行的单号$/);
  assert.match(await single([failed, repairRow({ no: 'GONE', side: 'in', ref: 'RY', amount: 7 })]), /属于订单 GONE/, '另一个方向修复成功的不影响这一边');
});

test('设为不校验的流水放在补导的对账单里也一样：不改、不进合计、不登记归属，只说明；不在我的渠道里的照旧由我回填', async (t) => {
  const run = setup(t);
  const config = { skipCheck: { enabled: true, types: ['Inbound'] }, customRules: [] };
  const buyer = (extra) => [bankRow({ biz: 'S', type: 'Inbound', credit: 7800, currency: 'HKD', recon: 'RI', ...extra })];
  const bank = [bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO' })];
  const mine = await run({ ...T1, transfer: [transferRow({ no: 'T1', recv: 'SCB-GB' })], config, bank, buyer: buyer({ channel: 'SCB', region: 'GB' }), skipMissingBuyers: true });
  assert.deepEqual([Object.keys(byBiz(mine.rows)), mine.query('SELECT biz_id FROM claims'), mine.outcome.stats.missing.groups.map((group) => group.status)], [['OUT'], [{ biz_id: 'OUT' }], ['skipped']]);
  assert.match(mine.query('SELECT note FROM missing_buyers')[0].note, /单号相同的流水：S（7800 HKD，FundType 设为不校验）/);
  const theirs = await run({ ...T1, config, bank, buyer: buyer(UBS) });
  assert.deepEqual([byBiz(theirs.rows).S, theirs.outcome.stats.missing.count], [['pending', 'not-transfer-type', 'Fundtransfer-in&FX', 'FX-HSBC', 1], 0]);
});

test('单号也是别的单还没着落的轧差 Reference：待确认，不登记归属；结论不随调拨单各行的先后变', async (t) => {
  const run = setup(t);
  const transfer = [transferRow({ no: 'T1' }), transferRow({ no: 'T2', into: ['HKD', 2800] })];
  const repair = [repairRow({ no: 'T1', side: 'out', ref: 'RO' }), repairRow({ no: 'T1', side: 'in', ref: 'N', type: '多对1（轧差合并）' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' }), repairRow({ no: 'T2', side: 'in', ref: 'N', amount: 2800 })];
  const bank = [bankRow({ biz: 'A', type: 'FundTransfer-out', debit: 1000, recon: 'RO' }), bankRow({ biz: 'B', type: 'FundTransfer-out', debit: 1000, recon: 'RO2' }), bankRow({ biz: 'NET', type: 'FundTransfer-in', credit: 2800, currency: 'HKD', recon: 'N', ...UBS })];
  for (const rows of [transfer, [...transfer].reverse()]) {
    const { outcome, rows: results, query } = await run({ transfer: rows, repair, bank });
    assert.deepEqual([outcome.status, byBiz(results).NET, query('SELECT biz_id FROM claims ORDER BY biz_id').map((row) => row.biz_id)], ['success', ['pending', 'netting', '', '', 1], ['A', 'B']]);
  }
});

test('轧差净额：金额碰巧与其中一张单相等的、FundType 不是调拨的，都列入待确认，不登记归属，也不报缺', async (t) => {
  const run = setup(t);
  const net = (no, side, extra) => repairRow({ no, side, ref: 'N', type: '多对1（轧差合并）', ...extra });
  const paid = (biz, recon, extra) => bankRow({ biz, type: 'FundTransfer-out', debit: 1000, recon, ...extra });
  const row = (extra) => bankRow({ biz: 'NET', type: 'FundTransfer-in', credit: 2800, currency: 'HKD', recon: 'N', ...UBS, ...extra });
  const shapeOf = ({ outcome, rows, query }) => [byBiz(rows).NET, query('SELECT biz_id FROM claims ORDER BY biz_id').map((item) => item.biz_id), outcome.stats.missing.count];
  // T1 收 2800，主对账Id 就是轧差的单号；同一个单号的 T2 收款、T3 付款还没有着落。
  const chance = await run({ transfer: [transferRow({ no: 'T1', main: 'N', into: ['HKD', 2800] }), transferRow({ no: 'T2', pay: 'SCB-GB' }), transferRow({ no: 'T3', pay: 'UBS-LU', recv: 'SCB-GB', out: ['HKD', 5000], into: ['USD', 640] })],
    repair: [repairRow({ no: 'T1', side: 'out', ref: 'RO1' }), net('T1', 'in', { amount: 2800 }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' }), net('T2', 'in'), net('T3', 'out', { currency: 'HKD', amount: 5000 })],
    bank: [paid('OUT1', 'RO1'), paid('OUT2', 'RO2', { channel: 'SCB', region: 'GB' }), row()] });
  assert.deepEqual(shapeOf(chance), [['pending', 'netting', '', '', 1], ['OUT1', 'OUT2'], 0]);
  // 反方向的净额，FundType 不是调拨，收款渠道不是我的：在哪一份对账单里都列出来。
  const others = row({ type: 'Others', credit: null, debit: 2800 });
  for (const rows of [{ bank: [paid('OUT', 'RO'), others] }, { bank: [paid('OUT', 'RO')], buyer: [others] }]) {
    assert.deepEqual(shapeOf(await run({ transfer: [transferRow({ no: 'T1' })], repair: [repairRow({ no: 'T1', side: 'out', ref: 'RO' }), net('T1', 'in')], ...rows })), [['pending', 'netting', '', '', 1], ['OUT'], 0]);
  }
});
