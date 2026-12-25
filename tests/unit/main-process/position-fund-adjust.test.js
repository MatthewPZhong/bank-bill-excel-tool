'use strict';

// 平盘资金性质校验·回导调整与结果确认（真实 xlsx → 数据文件 → 运行结果 → 调整后的结果、批次文件）。渠道、单号、金额均为虚构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const D = require('../../../src/backend/position-recon/fund-nature/definitions');
const { CHANNELS, UBS, fxTransfer, bankRow, transferRow, repairRow, inboundRow } = require('../../helpers/position-fund-nature');
const { writeSheets, writeTable, runTables, writeAdjustments, adjustRun, confirmRun, exportRun, queryFile } = require('../../helpers/position-fund-files');

const T1 = fxTransfer();
// 我的渠道 6 行：已改、已核对、未命中、待确认、不判定、（自定义规则命中的）未命中；范围外由我回填 1 行。
const BANK = [
  bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO' }), bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'RI', ...UBS }),
  bankRow({ biz: 'OK', type: 'Inbound', credit: 5, recon: 'I2' }), bankRow({ biz: 'MISS', type: 'Inbound', credit: 5, recon: 'I9' }),
  bankRow({ biz: 'NOFX', type: 'Fundtransfer-in&FX', credit: 9, recon: 'R9' }), bankRow({ biz: 'HX', type: 'HX-in', credit: 5 }), bankRow({ biz: 'MISS2', type: 'Inbound', credit: 6, recon: 'I8' }),
  bankRow({ biz: 'THEIRS', type: 'Inbound', credit: 5, recon: 'I2', ...UBS })
];
async function setup(t, tables = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-fund-adjust-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = await runTables(dir, { ...CHANNELS, ...T1, bank: BANK, inbound: [inboundRow({ recon: 'I2' })], ...tables });
  assert.equal(run.outcome.status, 'success');
  const file = (name) => path.join(dir, name);
  const runId = run.query("SELECT value FROM meta WHERE key = 'runId'")[0].value;
  let count = 0;
  const adjust = async (rows, payload, on = run) => adjustRun(on, await writeAdjustments(file(`adjust-${++count}.xlsx`), rows, { runId }), payload);
  return { dir, run, file, runId, adjust };
}
const finalOf = (result) => Object.fromEntries(result.query('SELECT biz_id, outcome, new_type, new_fx, adjusted FROM final_rows').map((row) => [row.biz_id, [row.outcome, row.new_type, row.new_fx, row.adjusted]]));

test('回导调整：改值、保持原值、由发起方回填；原本只计数的行也能改，各去向行数仍相加等于总数', async (t) => {
  const { run, adjust } = await setup(t);
  assert.deepEqual(run.outcome.stats.counts, { verified: 1, changed: 1, initiator: 0, pending: 1, missed: 2, none: 1, kept: 0 });
  const first = await adjust([{ biz: 'OK', type: 'Inbound&FX', fx: 'FX-HSBC' }, { biz: 'HX', type: 'Others&FX', fx: 'FX-UBS' }, { action: '保持原值', biz: 'MISS' }, { action: '由发起方回填', biz: 'NOFX' },
    { action: '保持原值', biz: 'IN' }]);
  assert.deepEqual([first.outcome.status, first.outcome.summary], ['success', { rows: 5, changed: 2, kept: 2, initiator: 1, source: 'same' }]);
  assert.deepEqual(first.outcome.stats.counts, { verified: 0, changed: 3, initiator: 1, pending: 0, missed: 1, none: 0, kept: 1 });
  assert.deepEqual([first.outcome.stats.outside.changed, first.outcome.stats.outside.kept, first.outcome.stats.reasons, first.outcome.stats.adjusted], [0, 1, [], 5]);
  assert.deepEqual(finalOf(first), { OUT: ['changed', 'Fundtransfer-out&FX', 'FX-HSBC', 0], IN: ['kept', 'FundTransfer-in', '', 1], OK: ['changed', 'Inbound&FX', 'FX-HSBC', 1], MISS: ['kept', 'Inbound', '', 1],
    NOFX: ['initiator', 'Fundtransfer-in&FX', '', 1], HX: ['changed', 'Others&FX', 'FX-UBS', 1], MISS2: ['missed', '', '', 0] });
  const basis = Object.fromEntries(first.query('SELECT biz_id, basis FROM adjustments').map((row) => [row.biz_id, row.basis]));
  assert.equal(basis.OK, '人工调整。原判定：已核对');
  assert.equal(basis.HX, '人工调整。原判定：不判定');
  assert.match(basis.MISS, /^人工定为保持原值。原判定：未命中。/);
  assert.match(basis.NOFX, /^人工标为由发起方回填。原判定：待确认（没找到调拨单，不知道发起方）。/);
  // 自动结果不动；再次回导整份替换上一次的。
  assert.deepEqual(first.query('SELECT * FROM results'), run.query('SELECT * FROM results'));
  const second = await adjust([{ biz: 'NOFX', type: 'Fundtransfer-in&FX', fx: 'FX-UBS' }], {}, first);
  assert.deepEqual(second.outcome.stats.counts, { verified: 1, changed: 2, initiator: 0, pending: 0, missed: 2, none: 1, kept: 0 });
  assert.equal(second.query('SELECT COUNT(*) AS n FROM adjustments')[0].n, 1);
  // 空的调整页：清掉已读入的调整，回到自动结果。
  const cleared = await adjust([], {}, second);
  assert.deepEqual([cleared.outcome.summary.rows, cleared.outcome.stats.counts], [0, run.outcome.stats.counts]);
});

test('回导不合格时整份不采用，也不生成新的结果文件；别人的渠道、认不出的值逐行说明', async (t) => {
  const { run, file, adjust } = await setup(t);
  const bad = await adjust([{ biz: 'THEIRS', type: 'Inbound&FX', fx: 'FX-HSBC' }, { action: '由发起方回填', biz: 'IN' }, { biz: 'OK', type: 'Unheard', fx: '' }, { biz: 'OK', type: 'Inbound&FX', fx: 'FX-HSBC' },
    { biz: 'MISS', type: 'Inbound&FX', fx: 'FX-NOBODY' }, { action: '保持原值', biz: 'NOFX' }]);
  assert.deepEqual([bad.outcome.status, bad.outcome.errorCount], ['rejected', 6]);
  assert.deepEqual(bad.outcome.errors.map((item) => item.row), [2, 3, 4, 5, 6, 7]);
  assert.match(bad.outcome.errors[0].message, /「THEIRS」不在本次运行的范围内/);
  assert.match(bad.outcome.errors[4].message, /都没有换汇渠道「FX-NOBODY」/);
  assert.equal(fs.existsSync(bad.resultPath), false);
  // 表头与导出时不一致。
  const short = await adjustRun(run, await writeSheets(file('short.xlsx'), [[D.PENDING_SHEETS.ADJUST, D.BANK_HEADERS, []]]));
  assert.match(short.outcome.errors[0].message, /「调整资金性质」的表头须与待确认表 51 列一致（第 1 列应为「处理方式」）/);
});

test('回导：运行标识不同或没有时说明来源；勾选存储时原样留一份，内容按摘要命名', async (t) => {
  const { run, file, runId } = await setup(t);
  const rows = [{ action: '保持原值', biz: 'MISS' }];
  const sources = [];
  for (const [index, mark] of [runId, 'another-run', ''].entries()) sources.push((await adjustRun(run, await writeAdjustments(file(`mark-${index}.xlsx`), rows, { runId: mark }))).outcome.summary.source);
  assert.deepEqual(sources, ['same', 'other', 'unknown']);
  const filePath = file('mark-0.xlsx');
  const kept = await adjustRun(run, filePath, { keepOriginals: true });
  const sha256 = createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  assert.deepEqual(kept.outcome.originals, [{ name: 'mark-0.xlsx', sha256, sizeBytes: fs.statSync(filePath).size, rows: 1 }]);
  assert.deepEqual(fs.readFileSync(path.join(kept.stagingDir, 'originals', `${sha256}.xlsx`)), fs.readFileSync(filePath));
});

test('结果确认：批次自带改动行与未处理行的 46 列；没处理的、保持原值的待确认流水不算归过属', async (t) => {
  const buyer = [bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'RI', 'Payment Detail': '补导的原文', ...UBS })];
  const { run, file, adjust } = await setup(t, { bank: [BANK[0], ...BANK.slice(2),
    // T2 两边都没有问题但渠道不符 → 待确认；T3 同样待确认，人工定为保持原值；T4 待确认、人工改了值。
    ...['2', '3', '4'].map((no) => bankRow({ biz: `P${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO${no}`, channel: 'SCB', region: 'GB' }))],
  buyer, transfer: [...T1.transfer, ...['T2', 'T3', 'T4'].map((no) => transferRow({ no, recv: 'JPM-US' }))],
  repair: [...T1.repair, ...['2', '3', '4'].flatMap((no) => [repairRow({ no: `T${no}`, side: 'out', ref: `RO${no}` }), repairRow({ no: `T${no}`, side: 'in', ref: `RI${no}` })])], skipMissingBuyers: true });
  assert.deepEqual(run.query('SELECT biz_id, order_no FROM claims ORDER BY biz_id').map((row) => row.biz_id), ['IN', 'OUT', 'P2', 'P3', 'P4']);
  const adjusted = await adjust([{ action: '保持原值', biz: 'P3' }, { biz: 'P4', type: 'Fundtransfer-out&FX', fx: 'FX-HSBC' }, { action: '保持原值', biz: 'OUT' }]);
  const shared = [await writeTable(file('repair-original.xlsx'), 'repair', []), file('gone.xlsx')];
  const sha256 = createHash('sha256').update(fs.readFileSync(shared[0])).digest('hex');
  const batch = await confirmRun(adjusted, { sharedOriginals: [{ sourcePath: shared[0], sha256 }, { sourcePath: shared[0], sha256 }, { sourcePath: shared[1], sha256: 'f'.repeat(64) }] });
  assert.deepEqual(batch.outcome, { stats: adjusted.outcome.stats, originals: [{ sha256 }], lost: [{ sha256: 'f'.repeat(64) }] });
  assert.ok(fs.existsSync(path.join(batch.stagingDir, 'originals', `${sha256}.xlsx`)));
  const meta = Object.fromEntries(batch.query('SELECT key, value FROM meta').map((row) => [row.key, row.value]));
  assert.deepEqual([meta.kind, meta.format, meta.batchNo, meta.period, meta.version], ['batch', 'fund-1', '2026-12v1', '2026-12', '1']);
  // 46 列与输入文件里存的一致。
  const saved = batch.query('SELECT f.src, r.biz_id, r.outcome, f.cells FROM final_cells f JOIN final_rows r ON r.src = f.src AND r.seq = f.seq ORDER BY r.biz_id');
  assert.deepEqual(saved.map((row) => [row.src, row.biz_id, row.outcome]), [[1, 'IN', 'changed'], [0, 'NOFX', 'pending'], [0, 'P2', 'pending'], [0, 'P4', 'changed']]);
  assert.equal(saved[0].cells, queryFile(run.context.buyerPath)('SELECT cells FROM bank_cells')[0].cells);
  // OUT 原判定是已改、人工保持原值：它确实是这张单的，仍算归过属；P2 没处理、P3 是待确认而保持原值的，不算。
  assert.deepEqual(batch.query('SELECT biz_id FROM claims ORDER BY biz_id').map((row) => row.biz_id), ['IN', 'OUT', 'P4']);
  assert.equal(JSON.parse(saved[0].cells)[D.BANK_HEADERS.indexOf('Payment Detail')], '补导的原文');
});

test('金额不符的买入方流水人工填好以后，这一笔不再算缺；1对多拆成两笔的要两笔都填好；没有单号对得上的填什么都还缺', async (t) => {
  // NEAR：收款有一行、金额不符。SPLIT：1对多，两笔 Reference，两行都金额不符，逐笔算。GONE：对账单里没有。
  const credit = (biz, recon, amount) => bankRow({ biz, type: 'FundTransfer-in', credit: amount, currency: 'HKD', recon, ...UBS });
  const nos = ['NEAR', 'SPLIT', 'GONE'];
  const { adjust, run } = await setup(t, { skipMissingBuyers: true, transfer: nos.map((no) => transferRow({ no })),
    repair: [...nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })), repairRow({ no: 'NEAR', side: 'in', ref: 'RI-NEAR' }), repairRow({ no: 'GONE', side: 'in', ref: 'RI-GONE' }),
      repairRow({ no: 'SPLIT', side: 'in', ref: 'RI-S1', type: '1对多', amount: 5000 }), repairRow({ no: 'SPLIT', side: 'in', ref: 'RI-S2', type: '1对多', amount: 2800 })],
    bank: [...nos.map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })), credit('N1', 'RI-NEAR', 7000), credit('S1', 'RI-S1', 1), credit('S2', 'RI-S2', 2)] });
  const missingOf = ({ outcome }) => [outcome.stats.missing.count, outcome.stats.missing.groups.map((group) => [group.status, group.count])];
  assert.deepEqual(missingOf(run), [4, [['row-absent', 1], ['mismatch', 3]]]);
  const fill = (biz) => ({ biz, type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' });
  const one = await adjust([fill('N1'), fill('S1')]);
  assert.deepEqual(missingOf(one), [2, [['row-absent', 1], ['mismatch', 1]]]);
  const both = await adjust([fill('N1'), fill('S1'), fill('S2')], {}, one);
  assert.deepEqual(missingOf(both), [1, [['row-absent', 1]]]);
  // 重新回导一份空的：清掉调整，回到运行时的情况。保持原值、改回普通值的不算填好。
  assert.deepEqual(missingOf(await adjust([], {}, both)), missingOf(run));
  assert.deepEqual(missingOf(await adjust([{ action: '保持原值', biz: 'N1' }], {}, both)), missingOf(run));
  // 待确认表照旧列全（运行时的结果），批次的未处理清单只列还缺的。
  const names = async (result, mode, sheet) => (await exportRun(result, mode)).sheets[0][sheet].slice(1).map((row) => row[2].value).sort();
  assert.deepEqual(await names(both, 'pending', '缺买入方流水'), ['GONE', 'NEAR', 'SPLIT', 'SPLIT']);
  const batch = await confirmRun(both);
  assert.deepEqual([batch.outcome.stats.missing.count, await names(batch, 'unresolved', '缺买入方流水')], [1, ['GONE']]);
});

test('结果确认：取不到某一行的原值时不确认', async (t) => {
  const { run } = await setup(t);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(run.context.bankPath);
  db.exec("DELETE FROM bank_cells WHERE seq = (SELECT seq FROM bank WHERE biz_id = 'OUT')");
  db.close();
  await assert.rejects(confirmRun(run), /改动与未处理的流水共 3 行，只取到 2 行原值，结果没有确认/);
});

test('跨批次：上一批次里改过、核对过的流水再归到另一张调拨单时待确认；上一批次没处理的不拦', async (t) => {
  const { dir, run } = await setup(t);
  const batch = await confirmRun(run);
  const again = await runTables(dir, { ...CHANNELS, ...fxTransfer('T9'), bank: BANK, inbound: [inboundRow({ recon: 'I2' })], batches: [{ batchPath: batch.resultPath, batchNo: '2026-12v1' }] });
  assert.deepEqual(again.rows.filter((row) => ['OUT', 'IN'].includes(row.biz_id)).map((row) => [row.biz_id, row.outcome, row.reason]), [['OUT', 'pending', 'prior-batch'], ['IN', 'pending', 'prior-batch']]);
  assert.match(again.rows[0].basis, /2026-12v1/);
  // 这一次没处理就确认：第三次运行只看到第一个批次的归属。
  const unresolved = await confirmRun(again, { batchNo: '2026-12v2', version: 2 });
  assert.deepEqual(unresolved.query('SELECT * FROM claims'), []);
  const third = await runTables(dir, { ...CHANNELS, ...T1, bank: BANK, inbound: [inboundRow({ recon: 'I2' })],
    batches: [{ batchPath: unresolved.resultPath, batchNo: '2026-12v2' }, { batchPath: batch.resultPath, batchNo: '2026-12v1' }] });
  assert.deepEqual(third.rows.filter((row) => ['OUT', 'IN'].includes(row.biz_id)).map((row) => row.outcome), ['changed', 'changed']);
});

test('跨批次、换了分工：中间隔着别人的批次仍认得出改了归属；别人的流水不因为我以前的批次待确认', async (t) => {
  const { dir } = await setup(t);
  const mineOnly = { ...CHANNELS, mine: ['FX-HSBC', 'FX-SCB'] };
  const theirs = { ...CHANNELS, mine: ['FX-UBS'] };
  // JPM-US 付、UBS-LU 收，两边都不在我的分工里；HSBC-SG 的那一行是我的。
  const outside = { transfer: [transferRow({ no: 'X1', pay: 'JPM-US', recv: 'UBS-LU' })], repair: [repairRow({ no: 'X1', side: 'out', ref: 'RO' }), repairRow({ no: 'X1', side: 'in', ref: 'RI' })] };
  const flow = (biz, type, values) => bankRow({ biz, type, ...values });
  const bank = [flow('OUT', 'FundTransfer-out', { debit: 1000, recon: 'RO' }), flow('IN', 'FundTransfer-in', { credit: 7800, currency: 'HKD', recon: 'RI', ...UBS })];
  let version = 0;
  const batches = [];
  const go = async (scope, tables) => {
    const run = await runTables(dir, { ...scope, bank, skipMissingBuyers: true, ...tables, batches: [...batches] });
    const batch = await confirmRun(run, { batchNo: `2026-12v${version += 1}`, version });
    batches.unshift({ batchPath: batch.resultPath, batchNo: `2026-12v${version}` });
    return Object.fromEntries(run.rows.map((row) => [row.biz_id, [row.outcome, row.reason]]));
  };
  assert.deepEqual(await go(mineOnly, T1), { OUT: ['changed', ''], IN: ['changed', ''] });
  // Blake 的分工，同一份对账单换了一张单 T9：OUT 是我的流水，Blake 那次不处理它，也不登记。
  assert.equal((await go(theirs, fxTransfer('T9'))).OUT, undefined);
  // 又轮到我，单还是 T9：OUT 第一次归的是 T1，要列出来。
  const again = await go(mineOnly, fxTransfer('T9'));
  assert.deepEqual(again.OUT, ['pending', 'prior-batch']);
  // 反过来：我的运行里对上了一张与我无关的单，不登记；Blake 之后把它归给别的单，不受影响。
  batches.length = 0;
  assert.deepEqual(await go(mineOnly, { ...outside, bank: [flow('FAR', 'FundTransfer-in', { credit: 7800, currency: 'HKD', recon: 'RI', ...UBS })] }), {});
  const later = await go(theirs, { transfer: [transferRow({ no: 'X2', pay: 'UBS-LU', recv: 'UBS-LU' })], repair: [repairRow({ no: 'X2', side: 'in', ref: 'RI' })],
    bank: [flow('FAR', 'FundTransfer-in', { credit: 7800, currency: 'HKD', recon: 'RI', ...UBS })] });
  assert.deepEqual(later, { FAR: ['changed', ''] });
});

test('原来就填好的买入方流水定为保持原值：这一笔也不再算缺；归属按最后的去向登记', async (t) => {
  // 收款差 5，对账单里已经是换汇值、换汇渠道也填了：自动判定待确认，人工核对后认为没错。
  const near = bankRow({ biz: 'IN', type: 'Fundtransfer-in&FX', credit: 7795, currency: 'HKD', recon: 'RI', fx: 'FX-HSBC', ...UBS });
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, bank: [BANK[0], near], inbound: null });
  assert.deepEqual([run.outcome.stats.missing.count, finalOf(run).IN], [1, ['pending', 'Fundtransfer-in&FX', 'FX-HSBC', 0]]);
  const kept = await adjust([{ action: '保持原值', biz: 'IN' }]);
  assert.deepEqual([kept.outcome.stats.missing.count, kept.outcome.stats.outside.kept], [0, 1]);
  assert.deepEqual((await confirmRun(kept)).query('SELECT biz_id FROM claims').map((row) => row.biz_id), ['OUT'], '待确认而保持原值的不登记归属');
  // 改了别的值（换汇渠道另填一个）也算填好，并登记归属。
  const changed = await adjust([{ biz: 'IN', type: 'Fundtransfer-in&FX', fx: 'FX-UBS' }]);
  assert.equal(changed.outcome.stats.missing.count, 0);
  assert.deepEqual((await confirmRun(changed)).query('SELECT biz_id, order_no, dir FROM claims ORDER BY biz_id'), [{ biz_id: 'IN', order_no: 'T1', dir: 1 }, { biz_id: 'OUT', order_no: 'T1', dir: 2 }]);
});

test('几张单共用主对账Id 只到一行：人工填好那一行只抵一张单的；另一张仍缺', async (t) => {
  const nos = ['T1', 'T2'];
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: nos.map((no) => transferRow({ no, main: 'M1' })), repair: nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })),
    bank: [...nos.map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })), bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7790, currency: 'HKD', recon: 'M1', ...UBS })] });
  const missing = ({ outcome }) => outcome.stats.missing.groups.map((group) => [group.status, group.count]);
  assert.deepEqual(missing(run), [['row-absent', 1], ['mismatch', 1]]);
  const filled = await adjust([{ biz: 'IN', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }]);
  assert.deepEqual([missing(filled), filled.query('SELECT order_no, filled FROM missing_buyers ORDER BY id')], [[['row-absent', 1]], [{ order_no: 'T1', filled: 1 }, { order_no: 'T2', filled: 0 }]]);
  // 分不出是哪一张的，两张都登记：以后的批次不会因为归了其中一张就算成改了归属。
  assert.deepEqual((await confirmRun(filled)).query("SELECT order_no FROM claims WHERE biz_id = 'IN' ORDER BY order_no").map((row) => row.order_no), nos);
});

test('还在待确认、但已经算到某一笔收款上的流水：人工填好了也不能再抵别的缺口', async (t) => {
  // 三张单共用主对账Id，收款只到两行、金额都相同：分不清是哪两张的，都待确认；缺一笔。
  const nos = ['T1', 'T2', 'T3'];
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: nos.map((no) => transferRow({ no, main: 'M1' })), repair: nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })),
    bank: [...nos.map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })), ...['IN1', 'IN2'].map((biz) => bankRow({ biz, type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'M1', ...UBS }))] });
  assert.deepEqual([run.outcome.stats.outside.pending, run.outcome.stats.missing.count], [2, 1]);
  const filled = await adjust(['IN1', 'IN2'].map((biz) => ({ biz, type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' })));
  assert.deepEqual([filled.outcome.stats.outside.pending, filled.outcome.stats.missing.count], [0, 1]);
});

test('设为不校验的流水：不进合计、不登记归属；人工按 BizId 填成调拨换汇的，抵掉缺的那一笔并登记归属；改成别的资金性质的不登记', async (t) => {
  const skipped = (extra) => bankRow({ biz: 'S', type: 'Inbound', credit: 7800, currency: 'HKD', recon: 'RI', channel: 'SCB', region: 'GB', ...extra });
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: [transferRow({ no: 'T1', recv: 'SCB-GB' })], bank: [BANK[0], skipped()], config: { skipCheck: { enabled: true, types: ['Inbound'] }, customRules: [] } });
  assert.deepEqual([run.outcome.stats.missing.groups.map((group) => group.status), Object.keys(finalOf(run)), run.query('SELECT biz_id FROM claims')], [['skipped'], ['OUT'], [{ biz_id: 'OUT' }]]);
  const filled = await adjust([{ biz: 'S', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }]);
  assert.deepEqual([filled.outcome.stats.missing.count, filled.outcome.stats.counts.none], [0, 0]);
  assert.deepEqual((await confirmRun(filled)).query('SELECT biz_id, order_no, dir FROM claims ORDER BY biz_id'), [{ biz_id: 'OUT', order_no: 'T1', dir: 2 }, { biz_id: 'S', order_no: 'T1', dir: 1 }]);
  const typed = await adjust([{ biz: 'S', type: 'Inbound&FX', fx: 'FX-SCB' }, { biz: 'OUT', type: 'HX-in', fx: '' }]);
  assert.deepEqual([typed.outcome.stats.missing.count, (await confirmRun(typed)).query('SELECT biz_id FROM claims')], [1, []], '原来对上了、人工改成别的资金性质的，不再归那张单');
});

test('由我作为发起方回填的收款不能标「由发起方回填」：自动填好的、已核对的、建议值是我的都一样；发起方不明的可以', async (t) => {
  // 收款都落在我的另一个渠道 SCB-GB。DONE：已核对；AUTO：已改；NEAR：金额不符，建议填我的；LOST：没找到调拨单；THEIRS：别人发起的。
  const nos = ['DONE', 'AUTO', 'NEAR', 'THEIRS'];
  const credit = (biz, extra = {}) => bankRow({ biz, type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: `RI-${biz}`, channel: 'SCB', region: 'GB', ...extra });
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: nos.map((no) => transferRow({ no, recv: 'SCB-GB', ...(no === 'THEIRS' ? { pay: 'UBS-LU' } : {}) })), repair: nos.map((no) => repairRow({ no, side: 'in', ref: `RI-${no}` })),
    bank: [credit('DONE', { type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }), credit('AUTO'), credit('NEAR', { credit: 7790 }), credit('THEIRS', { credit: 7790 }), credit('LOST', { type: 'Fundtransfer-in&FX' })] });
  assert.deepEqual([run.outcome.stats.counts.verified, Object.keys(finalOf(run)).sort()], [1, ['AUTO', 'LOST', 'NEAR', 'THEIRS']]);
  for (const biz of ['DONE', 'AUTO', 'NEAR']) {
    const refused = await adjust([{ action: '由发起方回填', biz }]);
    assert.deepEqual([refused.outcome.status, refused.outcome.errors], ['rejected', [{ row: 2, message: `BizId「${biz}」由你作为发起方回填，不能标「由发起方回填」` }]]);
  }
  assert.deepEqual((await adjust([{ action: '由发起方回填', biz: 'THEIRS' }, { action: '由发起方回填', biz: 'LOST' }])).outcome.summary.initiator, 2);
});
