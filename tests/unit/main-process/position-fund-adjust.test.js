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
const { FORMAT } = require('../../../src/backend/position-recon/fund-nature/files');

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
  assert.deepEqual([meta.kind, meta.format, meta.batchNo, meta.period, meta.version], ['batch', FORMAT, '2026-12v1', '2026-12', '1']);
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
  await assert.rejects(confirmRun(run), /改动、未处理与留给下一步的流水共 3 行，只取到 2 行原值，结果没有确认/);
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
  // 换汇渠道有值、FundType 却是普通调拨的，保持原值不算填好。
  const plain = await setup(t, { skipMissingBuyers: true, bank: [BANK[0], bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7795, currency: 'HKD', recon: 'RI', fx: 'FX-HSBC', ...UBS })], inbound: null });
  assert.equal((await plain.adjust([{ action: '保持原值', biz: 'IN' }])).outcome.stats.missing.count, 1);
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

test('可能是它的单全都由我发起的，没有建议值也不能标「由发起方回填」；有一张不是我发起的可以', async (t) => {
  // 收款都在我的 SCB-GB。PRIOR：以前的批次里归了 T9；WRONG：调拨单写的收款银行是 UBS-LU；TWICE：同样的来了两行；NET：轧差的净额；BOTH：单号还对得上别人发起的 OTHER。
  const credit = (biz, extra = {}) => bankRow({ biz, type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: `RI-${biz}`, channel: 'SCB', region: 'GB', ...extra });
  const received = (no, extra) => repairRow({ no, side: 'in', ref: `RI-${no}`, ...extra });
  const before = await setup(t, { inbound: null, transfer: [transferRow({ no: 'T9', recv: 'SCB-GB' })], repair: [repairRow({ no: 'T9', side: 'in', ref: 'RI-PRIOR' })], bank: [credit('PRIOR')] });
  const batches = [{ batchPath: (await confirmRun(before.run)).resultPath, batchNo: '2026-12v1' }];
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, batches,
    transfer: [...['PRIOR', 'TWICE', 'NET', 'BOTH'].map((no) => transferRow({ no, recv: 'SCB-GB' })), transferRow({ no: 'WRONG' }), transferRow({ no: 'OTHER', pay: 'UBS-LU', recv: 'SCB-GB' })],
    repair: [received('PRIOR'), received('WRONG'), received('TWICE'), received('NET', { type: '多对1（轧差合并）' }), received('BOTH'), received('OTHER', { ref: 'RI-BOTH' })],
    bank: [credit('PRIOR'), credit('WRONG'), credit('TWICE'), credit('TWICE2', { recon: 'RI-TWICE' }), credit('NET', { credit: 2800 }), credit('BOTH', { credit: 7790 })] });
  assert.deepEqual(run.rows.map((row) => [row.biz_id, row.outcome, row.reason, row.new_fx]), [['PRIOR', 'pending', 'prior-batch', ''], ['WRONG', 'pending', 'bank-mismatch', ''], ['TWICE', 'pending', 'transfer-mismatch', ''],
    ['TWICE2', 'pending', 'transfer-mismatch', ''], ['NET', 'pending', 'netting', ''], ['BOTH', 'pending', 'transfer-mismatch', '']]);
  const refused = await adjust(run.rows.map((row) => ({ action: '由发起方回填', biz: row.biz_id })));
  assert.deepEqual([refused.outcome.status, refused.outcome.errors.map((item) => item.message)], ['rejected', ['PRIOR', 'WRONG', 'TWICE', 'TWICE2', 'NET'].map((biz) => `BizId「${biz}」由你作为发起方回填，不能标「由发起方回填」`)]);
  assert.equal((await adjust([{ action: '由发起方回填', biz: 'BOTH' }])).outcome.summary.initiator, 1);
});

const claimsOf = async (adjusted, biz) => (await confirmRun(adjusted)).query('SELECT order_no, dir FROM claims WHERE biz_id = ? ORDER BY order_no, dir', biz).map((row) => `${row.order_no}|${row.dir}`);

test('补导的对账单里、我的渠道设为不校验的流水：也能按 BizId 填，抵掉缺的那一笔并登记归属；单号对不上调拨单的不行', async (t) => {
  const mine = { channel: 'SCB', region: 'GB', type: 'Inbound', currency: 'HKD' };
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: [transferRow({ no: 'T1', recv: 'SCB-GB' })], bank: [BANK[0]], config: { skipCheck: { enabled: true, types: ['Inbound'] }, customRules: [] },
    buyer: [bankRow({ biz: 'S', credit: 7800, recon: 'RI', ...mine }), bankRow({ biz: 'NONE', credit: 5, recon: 'ZZ', ...mine })] });
  assert.deepEqual([run.outcome.stats.missing.groups.map((group) => group.status), Object.keys(finalOf(run))], [['skipped'], ['OUT']]);
  const filled = await adjust([{ biz: 'S', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }]);
  assert.deepEqual([filled.outcome.stats.missing.count, filled.outcome.stats.counts, filled.outcome.stats.outside.changed], [0, run.outcome.stats.counts, 1], '补导进来的不在我的行数里');
  assert.equal(filled.query('SELECT basis FROM adjustments')[0].basis, '人工调整。原判定：不判定');
  const batch = await confirmRun(filled);
  assert.deepEqual([batch.query('SELECT biz_id, order_no, dir FROM claims ORDER BY biz_id'), batch.query('SELECT src FROM final_cells ORDER BY src').map((row) => row.src)],
    [[{ biz_id: 'OUT', order_no: 'T1', dir: 2 }, { biz_id: 'S', order_no: 'T1', dir: 1 }], [0, 1]]);
  assert.match((await adjust([{ biz: 'NONE', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }])).outcome.errors[0].message, /「NONE」不在本次运行的范围内/);
});

test('人工改成调拨的按方向登记归属：Reference 是另一个方向的不算；原来对上付款、改成收款的换成收款，也能抵缺的那一笔', async (t) => {
  const at = { channel: 'SCB', region: 'GB' };
  // NEAR：收款差 10。WRONG：用主对账Id 对上了付款，渠道却是收款的（待确认）。
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: [transferRow({ no: 'T1', recv: 'SCB-GB' }), transferRow({ no: 'T2', main: 'M2', recv: 'SCB-GB' })],
    bank: [BANK[0], bankRow({ biz: 'NEAR', type: 'FundTransfer-in', credit: 7790, currency: 'HKD', recon: 'RI', ...at }), bankRow({ biz: 'WRONG', type: 'FundTransfer-out', debit: 1000, recon: 'M2', ...at })] });
  assert.deepEqual([finalOf(run).NEAR[0], finalOf(run).WRONG[0], run.query('SELECT biz_id, order_no, dir FROM claims ORDER BY biz_id').map((row) => `${row.biz_id}|${row.order_no}|${row.dir}`)], ['pending', 'pending', ['OUT|T1|2', 'WRONG|T2|2']]);
  assert.deepEqual(run.query('SELECT order_no, filled FROM missing_buyers ORDER BY id').map((row) => row.order_no), ['T1', 'T2']);
  const as = (biz, side) => ({ biz, type: `Fundtransfer-${side}&FX`, fx: 'FX-HSBC' });
  const left = (result) => result.query('SELECT order_no FROM missing_buyers WHERE filled = 0 ORDER BY id').map((row) => row.order_no);
  const near = await adjust([as('NEAR', 'in')]);
  assert.deepEqual([await claimsOf(near, 'NEAR'), left(near)], [['T1|1'], ['T2']]);
  const outward = await adjust([as('NEAR', 'out')]);
  assert.deepEqual([await claimsOf(outward, 'NEAR'), left(outward)], [[], ['T1', 'T2']], 'RI 是 T1 收款的 Reference，改成付款就不是它的，也不算填好');
  assert.deepEqual(await claimsOf(await adjust([as('WRONG', 'out')]), 'WRONG'), ['T2|2']);
  const turned = await adjust([as('WRONG', 'in')]);
  assert.deepEqual([await claimsOf(turned, 'WRONG'), left(turned)], [['T2|1'], ['T1']]);
  assert.deepEqual(await claimsOf(await adjust([{ biz: 'WRONG', type: 'Inbound&FX', fx: 'FX-SCB' }]), 'WRONG'), []);
});

test('轧差净额分不清的：人工填成调拨后，单号对得上的几张单都登记，方向按填的', async (t) => {
  const { run, adjust } = await setup(t, { inbound: null, transfer: [transferRow({ no: 'T1' }), transferRow({ no: 'T2', into: ['HKD', 2800] })],
    repair: [T1.repair[0], repairRow({ no: 'T1', side: 'in', ref: 'N', type: '多对1（轧差合并）' }), repairRow({ no: 'T2', side: 'out', ref: 'RO2' }), repairRow({ no: 'T2', side: 'in', ref: 'N', amount: 2800 })],
    bank: [BANK[0], bankRow({ biz: 'OUT2', type: 'FundTransfer-out', debit: 1000, recon: 'RO2' }), bankRow({ biz: 'NET', type: 'FundTransfer-in', credit: 2800, currency: 'HKD', recon: 'N', ...UBS })] });
  assert.deepEqual([finalOf(run).NET, run.query("SELECT * FROM claims WHERE biz_id = 'NET'")], [['pending', '', '', 0], []]);
  assert.deepEqual(await claimsOf(await adjust([{ biz: 'NET', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }]), 'NET'), ['T1|1', 'T2|1']);
  assert.deepEqual(await claimsOf(await adjust([{ biz: 'NET', type: 'Fundtransfer-out&FX', fx: 'FX-HSBC' }]), 'NET'), ['T1|2'], '净额可能是反方向的；T2 的收款不会是付款');
});

test('共用主对账Id 的单里有 1对多：回导一行只抵其中一笔拆分', async (t) => {
  const nos = ['T1', 'T2'];
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: nos.map((no) => transferRow({ no, main: 'M1' })),
    repair: [...nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })), ...[['R1', 3000], ['R2', 4800]].map(([ref, amount]) => repairRow({ no: 'T2', side: 'in', ref, type: '1对多', amount }))],
    bank: nos.map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })),
    buyer: [['X', 'M1', 7800], ['Y', 'R1', 2990]].map(([biz, recon, credit]) => bankRow({ biz, type: 'FundTransfer-in', credit, currency: 'HKD', recon, ...UBS })) });
  const left = (result) => result.query('SELECT order_no, status, amount FROM missing_buyers WHERE filled = 0 ORDER BY id').map((row) => `${row.order_no}|${row.status}|${row.amount}`);
  assert.deepEqual(left(run), ['T2|mismatch|3000', 'T2|row-absent|4800']);
  assert.deepEqual(left(await adjust([{ biz: 'Y', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }])), ['T2|row-absent|4800']);
});

test('多对1 的几张单合用一行：人工填好那一行，几张单的缺口一起抵掉；币种不同的只抵一张', async (t) => {
  const nos = ['T1', 'T2'];
  const { adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: nos.map((no) => transferRow({ no })),
    repair: nos.flatMap((no) => [repairRow({ no, side: 'out', ref: `RO-${no}` }), repairRow({ no, side: 'in', ref: 'RI', type: '多对1' })]), bank: nos.map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })),
    buyer: [['X', 'HKD'], ['Y', 'EUR']].map(([biz, currency]) => bankRow({ biz, type: 'FundTransfer-in', credit: 15590, currency, recon: 'RI', ...UBS })) });
  const left = async (biz) => (await adjust([{ biz, type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }])).query('SELECT order_no FROM missing_buyers WHERE filled = 0 ORDER BY id').map((row) => row.order_no);
  assert.deepEqual([await left('X'), await left('Y')], [[], ['T2']]);
});

// 缺买入方流水的各笔：订单号|情况|金额，已经填好的后面加“|已抵”。
const lackingOf = (result) => result.query('SELECT order_no, status, amount, filled FROM missing_buyers ORDER BY id').map((row) => `${row.order_no}|${row.status}|${row.amount}${row.filled ? '|已抵' : ''}`);
const fillWith = (fx) => (biz) => ({ biz, type: 'Fundtransfer-in&FX', fx });
const keep = (biz) => ({ action: '保持原值', biz });

test('算到流水上的收款，人工认定不是的，重新算缺；填好或改回来就不缺；上一次调整留下的不累计', async (t) => {
  // 收款都在我的 SCB-GB。AUTO：对上了，自动已改；PEND：样样相同，只是 FundType 不是调拨，列入待确认，不算缺。
  const at = { channel: 'SCB', region: 'GB', currency: 'HKD', credit: 7800 };
  const nos = ['AUTO', 'PEND'];
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, transfer: nos.map((no) => transferRow({ no, recv: 'SCB-GB' })), repair: nos.flatMap((no) => [repairRow({ no, side: 'out', ref: `RO-${no}` }), repairRow({ no, side: 'in', ref: `RI-${no}` })]),
    bank: [...nos.map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })), bankRow({ biz: 'AUTO', type: 'FundTransfer-in', recon: 'RI-AUTO', ...at }), bankRow({ biz: 'PEND', type: 'Inbound', recon: 'RI-PEND', ...at })] });
  assert.deepEqual([finalOf(run).AUTO[0], finalOf(run).PEND[0], lackingOf(run)], ['changed', 'pending', []]);
  const fill = fillWith('FX-HSBC');
  const again = 'PEND|rejected|7800';
  // 待确认的：保持原值（原值没有填好）、改成别的资金性质，都是认定不是它的收款。
  for (const row of [keep('PEND'), { biz: 'PEND', type: 'HX-in', fx: '' }, { biz: 'PEND', type: 'Inbound&FX', fx: 'FX-SCB' }]) {
    const denied = await adjust([row]);
    assert.deepEqual([lackingOf(denied), denied.outcome.stats.missing.count], [[again], 1], JSON.stringify(row));
  }
  // 自动已改的：保持原值仍算它的（不改值，归属不变）；改成别的资金性质的才重新算缺。
  assert.deepEqual(lackingOf(await adjust([keep('AUTO')])), []);
  const both = await adjust([{ biz: 'AUTO', type: 'HX-in', fx: '' }, keep('PEND')]);
  assert.deepEqual(lackingOf(both), ['AUTO|rejected|7800', again]);
  assert.deepEqual(both.query('SELECT note FROM missing_buyers ORDER BY id').map((row) => row.note), nos.map((biz) => `原来算作这一笔的流水 ${biz}，人工认定不是`));
  // 再次回导整份替换，上一次重新算缺的不留着。
  const settled = await adjust([fill('PEND')], {}, both);
  assert.deepEqual([lackingOf(settled), lackingOf(await adjust([keep('PEND')], {}, both)), lackingOf(await adjust([], {}, both))], [[], [again], []]);
  // 待确认表、批次的未处理清单里都列着。
  const names = async (result, mode) => (await exportRun(result, mode)).sheets[0].缺买入方流水.slice(1).map((row) => [row[1].value, row[2].value]);
  const label = '原来算作它的流水，人工认定不是';
  assert.deepEqual(await names(both, 'pending'), nos.map((no) => [label, no]));
  const batch = await confirmRun(both);
  assert.deepEqual([batch.outcome.stats.missing.count, await names(batch, 'unresolved')], [2, nos.map((no) => [label, no])]);
});

test('一笔收款有几行流水可以算：否掉一行、填好另一行的，不缺；几行都否掉才重新算缺', async (t) => {
  // T1 的收款用主对账Id 对上两行，分不出是哪一行。
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: [transferRow({ no: 'T1', main: 'M1' })], repair: [T1.repair[0]],
    bank: [BANK[0], ...['X', 'Y'].map((biz) => bankRow({ biz, type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'M1', ...UBS }))] });
  assert.deepEqual([finalOf(run).X[0], finalOf(run).Y[0], lackingOf(run)], ['pending', 'pending', []]);
  const fill = fillWith('FX-HSBC');
  // 另一行没动过、还在待确认里的，这一笔也还在。
  for (const [here, there] of [['X', 'Y'], ['Y', 'X']]) assert.deepEqual([lackingOf(await adjust([fill(here), keep(there)])), lackingOf(await adjust([keep(there)]))], [[], []], here);
  assert.deepEqual(lackingOf(await adjust([keep('X'), keep('Y')])), ['T1|rejected|7800']);
  // 改成普通调拨入（不判换汇）的，也还是一笔到账的收款。
  const other = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: [transferRow({ no: 'T1', main: 'M1' })], repair: [T1.repair[0]],
    bank: [BANK[0], ...['X', 'Y'].map((biz) => bankRow({ biz, type: 'Inbound', credit: 7800, currency: 'HKD', recon: 'M1', ...UBS }))] });
  for (const [here, there] of [['X', 'Y'], ['Y', 'X']]) assert.deepEqual(lackingOf(await other.adjust([{ biz: here, type: 'FundTransfer-in', fx: '' }, keep(there)])), [], here);
});

// 收款都在 UBS-LU 的几张单：orders 是 [订单号, 付款渠道, 付款 USD, 收款 HKD, 收款的修复行 [[Reference, 金额], …]（几笔就是 1对多）]，主对账Id 都是 M1；absent 里的付款不在本次对账单。
const place = (label) => { const [channel, region] = label.split('-'); return { channel, region }; };
const sharing = (orders, rows, { absent = [], ...tables } = {}) => ({ skipMissingBuyers: true, inbound: null, transfer: orders.map(([no, pay, paid, received]) => transferRow({ no, main: 'M1', pay, out: ['USD', paid], into: ['HKD', received] })),
  repair: orders.flatMap(([no, , paid, , parts = []]) => [repairRow({ no, side: 'out', ref: `RO-${no}`, amount: paid }), ...parts.map(([ref, amount]) => repairRow({ no, side: 'in', ref, type: parts.length > 1 ? '1对多' : '1对1', amount }))]),
  bank: orders.filter(([no]) => !absent.includes(no)).map(([no, pay, paid]) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: paid, recon: `RO-${no}`, ...place(pay) })),
  buyer: rows.map(([biz, recon, credit, extra]) => bankRow({ biz, type: 'FundTransfer-in', credit, currency: 'HKD', recon, ...UBS, ...extra })), ...tables });
const both = (table) => Object.entries(table).map(([biz, fx]) => (fx ? fillWith(fx)(biz) : keep(biz)));

test('几张单付款渠道不同、收款样样相同：到的几行填给谁、否掉哪一行，结论只看填的是什么，与哪一行在前无关', async (t) => {
  const one = ['T1', 'HSBC-SG', 1000, 7800];
  const two = ['T2', 'SCB-GB', 1000, 7800];
  const rows = [['P', 'M1', 7800], ['Q', 'M1', 7800]];
  const two2 = await setup(t, sharing([one, two], rows));
  assert.deepEqual([finalOf(two2.run).P[0], finalOf(two2.run).Q[0], lackingOf(two2.run)], ['pending', 'pending', []]);
  // 付款都在：否掉一行，另一行填哪张的换汇渠道就是哪张的，缺的是另一张。
  for (const [here, there] of [['P', 'Q'], ['Q', 'P']]) {
    assert.deepEqual(lackingOf(await two2.adjust(both({ [there]: '', [here]: 'FX-HSBC' }))), ['T2|rejected|7800'], here);
    assert.deepEqual(lackingOf(await two2.adjust(both({ [there]: '', [here]: 'FX-SCB' }))), ['T1|rejected|7800'], here);
    assert.deepEqual(lackingOf(await two2.adjust(both({ [there]: 'FX-SCB', [here]: 'FX-HSBC' }))), [], here);
  }
  // T1 的付款不在本次对账单里：它的收款不问缺不缺。
  const absent = await setup(t, sharing([one, two], rows, { absent: ['T1'] }));
  for (const [here, there] of [['P', 'Q'], ['Q', 'P']]) {
    assert.deepEqual(lackingOf(await absent.adjust(both({ [there]: '', [here]: 'FX-SCB' }))), [], here);
    assert.deepEqual(lackingOf(await absent.adjust(both({ [there]: '', [here]: 'FX-HSBC' }))), ['T2|rejected|7800'], here);
  }
  // 三张单只到两行，T2 金额不同、一直没到：两行怎么填给 T1、T3 都一样。
  const three = await setup(t, sharing([one, ['T2', 'HSBC-SG', 700, 5460], ['T3', 'SCB-GB', 1000, 7800]], rows));
  assert.deepEqual(lackingOf(three.run), ['T2|row-absent|5460']);
  for (const [first, second] of [['FX-HSBC', 'FX-SCB'], ['FX-SCB', 'FX-HSBC']]) assert.deepEqual(lackingOf(await three.adjust(both({ P: first, Q: second }))), ['T2|row-absent|5460'], first);
  // 两行都填 T3 的换汇渠道：T3 已经有一行了，不缺，另一行不算换过去；也不去抵金额不同的 T2。
  assert.deepEqual(lackingOf(await three.adjust(both({ P: 'FX-SCB', Q: 'FX-SCB' }))), ['T2|row-absent|5460']);
});

test('付款不在本次对账单里的单：到了的收款照建议值填好仍是它的，不拿去抵别的单缺的收款', async (t) => {
  // T1 的付款不在，收款 X 到了；T2 的付款在，收款没到；付款渠道相同。
  const orders = [['T1', 'HSBC-SG', 1000, 7800], ['T2', 'HSBC-SG', 500, 3900]];
  const lack = ['T2|row-absent|3900'];
  for (const [name, row, refs] of [['FundType 不是调拨的', ['X', 'M1', 7800, { type: 'Inbound' }]], ['自动已改的', ['X', 'M1', 7800]], ['用 Reference 对上的', ['X', 'M1', 7800], [['M1', 7800]]]]) {
    const [first, second] = orders;
    const { run, adjust } = await setup(t, sharing([refs ? [...first, refs] : first, second], [row], { absent: ['T1'] }));
    assert.deepEqual([finalOf(run).X.slice(1, 3), lackingOf(run)], [['Fundtransfer-in&FX', 'FX-HSBC'], lack], name);
    assert.deepEqual(lackingOf(await adjust(both({ X: 'FX-HSBC' }))), lack, name);
    // 否掉的也不列 T1：付款不在，不问它缺不缺。
    assert.deepEqual(lackingOf(await adjust([{ biz: 'X', type: 'Inbound&FX', fx: 'FX-HSBC' }])), lack, name);
  }
  // T2 由另一个渠道付、金额相同，只到一行：先算给付款在的 T2，不缺；人工填的是 T1 的换汇渠道，这一行就是 T1 的，T2 缺，归属也换过去。
  const other = await setup(t, sharing([orders[0], ['T2', 'SCB-GB', 1000, 7800]], [['X', 'M1', 7800]], { absent: ['T1'] }));
  assert.deepEqual([finalOf(other.run).X[0], lackingOf(other.run)], ['pending', []]);
  for (const [fx, lacking, owners] of [['FX-SCB', [], ['T1|1', 'T2|1']], ['FX-HSBC', ['T2|rejected|7800'], ['T1|1']], ['FX-UBS', [], ['T1|1', 'T2|1']]]) {
    const adjusted = await other.adjust(both({ X: fx }));
    assert.deepEqual([lackingOf(adjusted), await claimsOf(adjusted, 'X')], [lacking, owners], fx);
  }
});

test('1对多 几笔用同一个 Reference、几张单合用一个 Reference 的：否掉一行只重新算缺那一笔，没动过的照样算到了', async (t) => {
  const { run, adjust } = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800, [['R9', 3000], ['R9', 4800]]]], [['X', 'R9', 3000], ['Y', 'R9', 4800], ['D', 'M1', 3000]]));
  assert.deepEqual([['X', 'Y', 'D'].map((biz) => finalOf(run)[biz][0]), lackingOf(run)], [['changed', 'changed', 'pending'], []]);
  const off = (biz) => ({ biz, type: 'HX-in', fx: '' });
  const fill = fillWith('FX-HSBC');
  const by = async (...rows) => lackingOf(await adjust(rows));
  // 另一行没动、再填一遍，结果相同。D 没动过、正好也是 3000，还在待确认里，3000 那一笔就不缺。
  assert.deepEqual([await by(off('Y')), await by(off('Y'), fill('X')), await by(off('X')), await by(off('X'), fill('Y'))], [['T1|rejected|4800'], ['T1|rejected|4800'], [], []]);
  assert.deepEqual([await by(off('X'), off('D')), await by(off('X'), off('Y')), await by(off('X'), off('Y'), off('D')), await by(off('X'), off('Y'), fill('D'))],
    [['T1|rejected|3000'], ['T1|rejected|4800'], ['T1|rejected|3000', 'T1|rejected|4800'], ['T1|rejected|4800']]);
  // 两张单合用一个 Reference：B1 正好是 T1 的，B2 正好是 T2 的；金额对不上哪一笔的，否掉一行两笔都说不准。
  const group = async (amounts) => {
    const made = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800, [['G', 7800]]], ['T2', 'HSBC-SG', 700, 5460, [['G', 5460]]]], amounts.map((amount, index) => [`B${index + 1}`, 'G', amount])));
    assert.deepEqual([finalOf(made.run).B1[0], lackingOf(made.run)], ['changed', []]);
    return [lackingOf(await made.adjust([off('B2')])), lackingOf(await made.adjust([off('B2'), fill('B1')]))];
  };
  assert.deepEqual(await group([7800, 5460]), Array(2).fill(['T2|rejected|5460']));
  assert.deepEqual((await group([10000, 3260]))[0], ['T1|rejected|7800', 'T2|rejected|5460']);
});

test('样样相同的两行，否掉哪一行都不缺：先对上的那一行被否掉，另一行还在待确认里', async (t) => {
  const single = (parts, rows) => sharing([['T1', 'HSBC-SG', 1000, 7800, parts]], rows);
  // B 用 Reference 对上，X 列为重复；两行用同一个 Reference、合计多出一倍；1对多 对上一部分，另一笔来了两行。
  for (const [name, tables, sorts] of [['重复到账', single([['RI', 7800]], [['B', 'RI', 7800], ['X', 'M1', 7800]]), ['changed', 'pending']], ['合计不等', single([['RI', 7800]], [['B', 'RI', 7800], ['X', 'RI', 7800]]), ['pending', 'pending']],
    ['1对多', single([['R8', 3000], ['R9', 4800]], [['A', 'R8', 3000], ['B', 'M1', 4800], ['X', 'M1', 4800]]), ['pending', 'pending']]]) {
    const { run, adjust } = await setup(t, tables);
    assert.deepEqual([finalOf(run).B[0], finalOf(run).X[0], lackingOf(run)], [...sorts, []], name);
    const off = (biz) => ({ biz, type: 'HX-in', fx: '' });
    const amount = name === '1对多' ? 4800 : 7800;
    assert.deepEqual([lackingOf(await adjust([off('B')])), lackingOf(await adjust([off('X')])), lackingOf(await adjust([off('B'), off('X')]))], [[], [], [`T1|rejected|${amount}`]], name);
  }
});

test('1对多 几笔合成一行到账：人工认定是哪一行，几笔都抵掉；换到别的 1对多 上也一样', async (t) => {
  const parts = [['R8', 3000], ['R9', 4800]];
  const pair = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800, parts]], [['Y', 'M1', 7800], ['Z', 'M1', 7800]]));
  assert.deepEqual([finalOf(pair.run).Y[0], lackingOf(pair.run)], ['pending', []]);
  const twoLines = ['T1|rejected|3000', 'T1|rejected|4800'];
  for (const [here, there] of [['Y', 'Z'], ['Z', 'Y']]) assert.deepEqual(lackingOf(await pair.adjust(both({ [here]: 'FX-HSBC', [there]: '' }))), [], here);
  assert.deepEqual(lackingOf(await pair.adjust(both({ Y: '', Z: '' }))), twoLines);
  // 对上一部分，其余两笔合成一行。
  const rest = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800, [['R8', 3000], ['R9', 2000], ['R7', 2800]]]], [['B', 'R8', 3000], ['Y', 'M1', 4800], ['Z', 'M1', 4800]]));
  assert.deepEqual([finalOf(rest.run).Y[0], lackingOf(rest.run)], ['pending', []]);
  assert.deepEqual([lackingOf(await rest.adjust(both({ Y: '', Z: 'FX-HSBC' }))), lackingOf(await rest.adjust(both({ Y: '', Z: '' })))], [[], ['T1|rejected|2000', 'T1|rejected|2800']]);
  // T1、T2 都是 1对多，只到了一行整笔，先算给 T1；填的是 T2 的换汇渠道：T2 的两笔都抵掉，T1 的两笔重新算缺。
  const shared = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800, parts], ['T2', 'SCB-GB', 1000, 7800, [['R5', 2000], ['R6', 5800]]]], [['Y', 'M1', 7800]]));
  const lack = ['T2|row-absent|2000', 'T2|row-absent|5800'];
  assert.deepEqual(lackingOf(shared.run), lack);
  assert.deepEqual([lackingOf(await shared.adjust(both({ Y: 'FX-HSBC' }))), lackingOf(await shared.adjust(both({ Y: 'FX-SCB' })))], [lack, [...lack.map((line) => `${line}|已抵`), ...twoLines]]);
});

test('填好的一行正好等于已经到了的那一笔，是重复到账，不拿去抵金额不同的缺口；差一点的那一行才抵', async (t) => {
  // T1 是 1对多，R9 的 4800 到了，R8 的 3000 没到；D 与到了的那一笔相同，E 差 10。
  const parts = [['R8', 3000], ['R9', 4800]];
  const some = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800, parts]], [['A', 'R9', 4800], ['D', 'M1', 4800], ['E', 'M1', 2990]]));
  const lack = 'T1|mismatch|3000';
  assert.deepEqual([finalOf(some.run).D[0], lackingOf(some.run)], ['pending', [lack]]);
  const by = async (made, table) => lackingOf(await made.adjust(both(table)));
  assert.deepEqual([await by(some, { D: 'FX-HSBC' }), await by(some, { E: 'FX-HSBC' }), await by(some, { D: 'FX-HSBC', E: 'FX-HSBC' })], [[lack], [`${lack}|已抵`], [`${lack}|已抵`]]);
  // 到了的那一行照原样再填一遍，与没动过一样；它被否掉，D 就是那一笔。
  assert.deepEqual([await by(some, { A: 'FX-HSBC', D: 'FX-HSBC' }), lackingOf(await some.adjust([{ biz: 'A', type: 'HX-in', fx: '' }, fillWith('FX-HSBC')('D')]))], [[lack], [lack]]);
  // 整张单都到了的，合成一行的合计也是重复的；先对上的那一行被否掉、由样样相同的另一行顶上的，照样算到了。
  const full = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800, parts], ['T2', 'HSBC-SG', 700, 5460]], [['A', 'R8', 3000], ['B', 'M1', 4800], ['C', 'M1', 4800], ['S', 'M1', 7800]]));
  const other = ['T2|mismatch|5460'];
  assert.deepEqual(lackingOf(full.run), other);
  assert.deepEqual([await by(full, { S: 'FX-HSBC' }), await by(full, { B: '', S: 'FX-HSBC' }), await by(full, { C: '', S: 'FX-HSBC' })], [other, other, other]);
  // 样样相同的两行，只等一笔：填哪一行、两行都填，都不去抵 T2 的。
  const twin = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800], ['T2', 'HSBC-SG', 500, 3900]], [['P', 'M1', 7800], ['Q', 'M1', 7800]]));
  const still = lackingOf(twin.run);
  assert.deepEqual(still.map((line) => line.replace(/\|.+\|/, '|')), ['T2|3900']);
  for (const table of [{ P: 'FX-HSBC' }, { Q: 'FX-HSBC' }, { P: 'FX-HSBC', Q: 'FX-HSBC' }]) assert.deepEqual(await by(twin, table), still, Object.keys(table).join());
});

test('几张单共用多对1 的 Reference、金额对不上：填的是哪张单的换汇渠道，金额相等的那一行就先算它的；付款不在的单排在后面', async (t) => {
  // T1（FX-SCB）、T2（FX-HSBC，付款不在）的收款都是 G、各 7800，G 上来了 7800 两行和多出来的 1800 一行，合计不等。
  const made = await setup(t, { ...sharing([['T1', 'SCB-GB', 1000, 7800], ['T2', 'HSBC-SG', 1000, 7800]], [['P', 'G', 7800], ['Q', 'G', 7800], ['W', 'G', 1800]], { absent: ['T2'] }),
    repair: [...['T1', 'T2'].map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })), ...['T1', 'T2'].map((no) => repairRow({ no, side: 'in', ref: 'G', type: '多对1' }))] });
  assert.deepEqual([finalOf(made.run).P[0], lackingOf(made.run)], ['pending', []]);
  for (const [here, there] of [['P', 'Q'], ['Q', 'P']]) {
    const off = { biz: there, type: 'HX-in', fx: '' };
    assert.deepEqual(lackingOf(await made.adjust([off, fillWith('FX-SCB')(here)])), [], here);
  }
});

test('用 Reference 对上的与没有 Reference 的两笔都被否掉：主对账Id 的那一行先抵没有 Reference 的', async (t) => {
  // T1 只有主对账Id，来了样样相同的 P、Q；T2 用自己的 G9 对上 B。否掉 B 和 P、Q 里的一行，填好另一行。
  const made = await setup(t, sharing([['T2', 'HSBC-SG', 1001, 7800, [['G9', 7800]]], ['T1', 'HSBC-SG', 1000, 7800]], [['B', 'G9', 7800], ['P', 'M1', 7800], ['Q', 'M1', 7800]]));
  assert.deepEqual([finalOf(made.run).B[0], finalOf(made.run).P[0], lackingOf(made.run)], ['changed', 'pending', []]);
  for (const [here, there] of [['P', 'Q'], ['Q', 'P']]) {
    const off = (biz) => ({ biz, type: 'HX-in', fx: '' });
    assert.deepEqual(lackingOf(await made.adjust([off('B'), off(there), fillWith('FX-HSBC')(here)])), ['T2|rejected|7800'], here);
  }
});

test('收款在别的渠道里找到、来了样样相同的两行：否掉一行、填好另一行的不缺；都否掉才重新算缺', async (t) => {
  // T1 该在 UBS-LU 收，两行 7800 都在 SCB-GB（我的渠道），分不清是哪一行。
  const made = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800]], [], { buyer: null, bank: [bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO-T1' }),
    ...['P', 'Q'].map((biz) => bankRow({ biz, type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'M1', ...place('SCB-GB') }))] }));
  assert.deepEqual([finalOf(made.run).P[0], finalOf(made.run).Q[0], lackingOf(made.run)], ['pending', 'pending', []]);
  const off = (biz) => ({ biz, type: 'HX-in', fx: '' });
  for (const [here, there] of [['P', 'Q'], ['Q', 'P']]) assert.deepEqual(lackingOf(await made.adjust([off(there), fillWith('FX-HSBC')(here)])), [], here);
  assert.deepEqual(lackingOf(await made.adjust([off('P'), off('Q')])), ['T1|rejected|7800']);
});

test('几张单共用主对账Id 只到一行：人工填的是另一张单的换汇渠道，就算到那一张，原来算的这一张重新算缺', async (t) => {
  // T1 由 HSBC-SG 付（FX-HSBC）、T2 由 SCB-GB 付（FX-SCB），收款都是 UBS-LU 7800 HKD，只到了 IN 一行，运行时先算给 T1。
  const nos = ['T1', 'T2'];
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1', pay: 'SCB-GB' })], repair: nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })),
    bank: [bankRow({ biz: 'OUT-T1', type: 'FundTransfer-out', debit: 1000, recon: 'RO-T1' }), bankRow({ biz: 'OUT-T2', type: 'FundTransfer-out', debit: 1000, recon: 'RO-T2', channel: 'SCB', region: 'GB' }),
      bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'M1', ...UBS })] });
  assert.deepEqual([finalOf(run).IN[0], lackingOf(run)], ['pending', ['T2|row-absent|7800']]);
  const by = async (fx) => lackingOf(await adjust([fillWith(fx)('IN')]));
  assert.deepEqual([await by('FX-HSBC'), await by('FX-SCB'), await by('FX-UBS')], [['T2|row-absent|7800'], ['T2|row-absent|7800|已抵', 'T1|rejected|7800'], ['T2|row-absent|7800']]);
  // 批次里登记的归属跟着换到 T2；没有换的，自动结果里算在哪几张上就还是哪几张。
  const owner = async (fx) => claimsOf(await adjust([fillWith(fx)('IN')]), 'IN');
  assert.deepEqual([await owner('FX-SCB'), await owner('FX-HSBC')], [['T2|1'], ['T1|1', 'T2|1']]);
  // 再回导一次、填回 T1 的：不留上一次换过去的归属。
  const moved = await adjust([fillWith('FX-SCB')('IN')]);
  assert.deepEqual(await claimsOf(await adjust([fillWith('FX-HSBC')('IN')], {}, moved), 'IN'), ['T1|1', 'T2|1']);
  // 两张单的付款渠道相同：填的就是 T1 的，仍算 T1 的，缺的还是 T2。
  const same = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: nos.map((no) => transferRow({ no, main: 'M1' })), repair: nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })),
    bank: [...nos.map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })), bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'M1', ...UBS })] });
  const kept = await same.adjust([fillWith('FX-HSBC')('IN')]);
  assert.deepEqual([lackingOf(kept), await claimsOf(kept, 'IN')], [['T2|row-absent|7800'], ['T1|1', 'T2|1']]);
  // 原来就填着别的换汇渠道、人工定为保持原值的：仍算 T1 的，不会算到 T2 去。
  const had = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: nos.map((no) => transferRow({ no, main: 'M1' })), repair: nos.map((no) => repairRow({ no, side: 'out', ref: `RO-${no}` })),
    bank: [...nos.map((no) => bankRow({ biz: `OUT-${no}`, type: 'FundTransfer-out', debit: 1000, recon: `RO-${no}` })), bankRow({ biz: 'IN', type: 'Fundtransfer-in&FX', credit: 7800, currency: 'HKD', recon: 'M1', fx: 'FX-UBS', ...UBS })] });
  assert.deepEqual([finalOf(had.run).IN[0], lackingOf(await had.adjust([keep('IN')]))], ['pending', ['T2|row-absent|7800']]);
  // 待确认而保持原值、原值没有填好的：T1、T2 都缺。
  assert.deepEqual(lackingOf(await adjust([keep('IN')])), ['T2|row-absent|7800', 'T1|rejected|7800']);
});

test('一行换到别的单上：抵掉哪几张就登记到哪几张；那张另有流水抵了的，登记到换汇渠道对得上的那张', async (t) => {
  // A 是主对账Id 上的 7800，自动算给 T1（FX-HSBC）；人工填 FX-SCB。T2 收 7800、T3 收 7900，付款渠道都是 SCB-GB：只抵 T2。
  const some = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800], ['T2', 'SCB-GB', 1001, 7800], ['T3', 'SCB-GB', 1002, 7900]], [['A', 'M1', 7800]]));
  const moved = await some.adjust(both({ A: 'FX-SCB' }));
  assert.deepEqual([lackingOf(moved).map((line) => line.replace(/\|[a-z-]+\|/, '|')), await claimsOf(moved, 'A')], [['T2|7800|已抵', 'T3|7900', 'T1|7800'], ['T2|1']]);
  // T2 的付款不在，修复记录没有修复成功；R2 上另有一行正好是它的，也填好了：A 仍登记到 T2。
  const other = await setup(t, { ...sharing([['T1', 'HSBC-SG', 1000, 7800], ['T2', 'SCB-GB', 1001, 7800]], [['A', 'M1', 7800], ['C', 'R2', 7800]], { absent: ['T2'] }),
    repair: [repairRow({ no: 'T1', side: 'out', ref: 'RO-T1' }), repairRow({ no: 'T2', side: 'in', ref: 'R2', result: '修复失败' })] });
  const both2 = await other.adjust(both({ A: 'FX-SCB', C: 'FX-SCB' }));
  assert.deepEqual([lackingOf(other.run), lackingOf(both2), await claimsOf(both2, 'A')], [[], ['T1|rejected|7800'], ['T2|1']]);
});

test('付款不在、收款到了的单不再占别的行；没否掉的一行只顶一笔，顶上的照样算到了；付款改成普通调拨入的不算收款', async (t) => {
  // T1 的付款不在，收款 A 到了；B 差一点，填了 T1 的换汇渠道：T1 不缺，抵 T2。
  const here = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800], ['T2', 'SCB-GB', 1001, 7900]], [['A', 'M1', 7800], ['B', 'M1', 7850]], { absent: ['T1'] }));
  assert.deepEqual(lackingOf(await here.adjust(both({ B: 'FX-HSBC' }))), ['T2|mismatch|7900|已抵']);
  // T1、T2 用同一个 Reference，到了 A、B 两行。否掉 B、照原样又填了一遍 A：A 只够一张；X 与 A 相同，是重复到账，不抵 T2 的 4800。
  const off = (biz) => ({ biz, type: 'HX-in', fx: '' });
  for (const [first, second, extra] of [[3900, 3900, []], [3000, 4800, [['X', 'M1', 3000]]]]) {
    const group = await setup(t, sharing([['T1', 'HSBC-SG', 1000, first, [['G', first]]], ['T2', 'HSBC-SG', 1001, second, [['G', second]]]], [['A', 'G', first], ['B', 'G', second], ...extra]));
    assert.deepEqual([finalOf(group.run).A[0], lackingOf(group.run)], ['changed', []]);
    assert.deepEqual(lackingOf(await group.adjust([off('B'), ...both(Object.fromEntries(['A', ...extra.map(([biz]) => biz)].map((biz) => [biz, 'FX-HSBC'])))])), [`T2|rejected|${second}`], String(first));
  }
  // D 是记在 Debit 的付款，单号、渠道、币种、金额都与收款相同：否掉收款 A、把 D 改成普通调拨入，这一笔仍缺。
  const debit = await setup(t, sharing([['T1', 'HSBC-SG', 1000, 7800]], [], { buyer: null, transfer: [transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB' })], bank: [bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO-T1' }),
    bankRow({ biz: 'A', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'M1', ...place('SCB-GB') }), bankRow({ biz: 'D', type: 'FundTransfer-out', debit: 7800, currency: 'HKD', recon: 'M1', ...place('SCB-GB') })] }));
  assert.deepEqual([finalOf(debit.run).A[0], finalOf(debit.run).D[0]], ['changed', 'pending']);
  assert.deepEqual(lackingOf(await debit.adjust([off('A'), { biz: 'D', type: 'FundTransfer-in', fx: '' }])), ['T1|rejected|7800']);
});

test('几张单合成一行收款、发起方不都是我：标为由发起方回填，由我发起的那张重新算缺', async (t) => {
  // T1 由我付、T2 由 UBS-LU 付，收款合成 SCB-GB 的一行。
  const nos = ['T1', 'T2'];
  const { run, adjust } = await setup(t, { inbound: null, transfer: [transferRow({ no: 'T1', recv: 'SCB-GB' }), transferRow({ no: 'T2', pay: 'UBS-LU', recv: 'SCB-GB', into: ['HKD', 900] })],
    repair: [T1.repair[0], ...nos.map((no) => repairRow({ no, side: 'in', ref: 'RI', type: '多对1' }))],
    bank: [BANK[0], bankRow({ biz: 'X', type: 'FundTransfer-in', credit: 8700, currency: 'HKD', recon: 'RI', channel: 'SCB', region: 'GB' })] });
  assert.deepEqual([finalOf(run).X[0], lackingOf(run)], ['pending', []]);
  assert.deepEqual(lackingOf(await adjust([{ action: '由发起方回填', biz: 'X' }])), ['T1|rejected|7800']);
  assert.deepEqual(lackingOf(await adjust([fillWith('FX-HSBC')('X')])), []);
});

test('对上别人发起的单的收款：照它的发起方填，不能抵我的缺口；填的是我那张单的换汇渠道才算到我的单上', async (t) => {
  // T9 由 UBS-LU 付，收款 X 的单号 K 是它的 Reference 或主对账Id；K 又是我的 T1（SCB-GB 付）的主对账Id，T1 的收款还没到。
  for (const [main, refs] of [['', ['K']], ['K', []]]) {
    const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null,
      transfer: [transferRow({ no: 'T9', main, pay: 'UBS-LU', recv: 'HSBC-SG', out: ['HKD', 7800], into: ['USD', 1000] }), transferRow({ no: 'T1', main: 'K', pay: 'SCB-GB', recv: 'HSBC-SG', out: ['EUR', 900], into: ['USD', 950] })],
      repair: [...refs.map((ref) => repairRow({ no: 'T9', side: 'in', ref, currency: 'USD', amount: 1000 })), repairRow({ no: 'T1', side: 'out', ref: 'RO', currency: 'EUR', amount: 900 })],
      bank: [bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 900, currency: 'EUR', recon: 'RO', channel: 'SCB', region: 'GB' }), bankRow({ biz: 'X', type: 'FundTransfer-in', credit: 1000, recon: 'K' })] });
    assert.deepEqual([finalOf(run).X, lackingOf(run)], [['initiator', 'Fundtransfer-in&FX', 'FX-UBS', 0], ['T1|row-absent|950']], main);
    const by = async (fx) => lackingOf(await adjust([fillWith(fx)('X')]));
    assert.deepEqual([await by('FX-UBS'), await by('FX-SCB')], [['T1|row-absent|950'], ['T1|row-absent|950|已抵']], main);
    const owner = async (fx) => claimsOf(await adjust([fillWith(fx)('X')]), 'X');
    assert.deepEqual([await owner('FX-UBS'), await owner('FX-SCB')], [['T9|1'], ['T1|1']], main);
  }
});

test('整笔到账的 1对多 被人工否掉：各笔重新算缺；填好的另一行先抵没有自己流水的那一笔', async (t) => {
  // 收款在我的 SCB-GB。整笔 X 用主对账Id 对上；R8 那一笔自己有一行差 10 的 Z；W 的单号是主对账Id、金额都不像。
  const place = { type: 'FundTransfer-in', currency: 'HKD', channel: 'SCB', region: 'GB' };
  const { run, adjust } = await setup(t, { inbound: null, transfer: [transferRow({ no: 'T1', main: 'M1', recv: 'SCB-GB' })],
    repair: [T1.repair[0], ...[['R8', 3000], ['R9', 4800]].map(([ref, amount]) => repairRow({ no: 'T1', side: 'in', ref, type: '1对多', amount }))],
    bank: [BANK[0], ...[['X', 'M1', 7800], ['Z', 'R8', 2990], ['W', 'M1', 100]].map(([biz, recon, credit]) => bankRow({ biz, recon, credit, ...place }))] });
  assert.deepEqual([['X', 'Z', 'W'].map((biz) => finalOf(run)[biz][0]), lackingOf(run)], [['changed', 'pending', 'pending'], []]);
  const denied = { biz: 'X', type: 'Inbound&FX', fx: 'FX-SCB' };
  const fill = fillWith('FX-HSBC');
  assert.deepEqual(lackingOf(await adjust([denied])), ['T1|rejected|3000', 'T1|rejected|4800']);
  assert.deepEqual(lackingOf(await adjust([denied, fill('W')])), ['T1|rejected|3000']);
  assert.deepEqual(lackingOf(await adjust([denied, fill('W'), fill('Z')])), []);
});

test('同一订单号几份内容的收款币种不同：人工填好后，归属只登记一次', async (t) => {
  const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer: ['HKD', 'EUR'].map((currency) => transferRow({ no: 'T1', into: [currency, 7800] })), bank: BANK.slice(0, 2) });
  assert.deepEqual([finalOf(run).IN[0], run.query("SELECT dir, order_no, cur FROM open_numbers WHERE no = 'RI' ORDER BY cur").map((row) => row.cur)], ['pending', ['EUR', 'HKD']]);
  assert.deepEqual(await claimsOf(await adjust([fillWith('FX-HSBC')('IN')]), 'IN'), ['T1|1']);
});

test('确认时批次这边写不下去：不生成批次，说明是没能复制进批次', async (t) => {
  const { run, file } = await setup(t);
  const sourcePath = await writeTable(file('repair-original.xlsx'), 'repair', []);
  const sha256 = createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
  const stagingDir = file('blocked');
  fs.mkdirSync(stagingDir);
  fs.writeFileSync(path.join(stagingDir, 'originals'), ''); // 要建的文件夹被同名文件占着
  await assert.rejects(confirmRun(run, { stagingDir, batchPath: path.join(stagingDir, 'batch.sqlite'), sharedOriginals: [{ sourcePath, sha256 }] }), { code: 'POSITION_RECON_ORIGINAL_SAVE_FAILED', message: /没能复制进批次（.+），结果没有确认/ });
  assert.equal(fs.existsSync(path.join(stagingDir, 'batch.sqlite')), false);
});

test('1对多 只对上一部分、另一笔写主对账Id 到账：金额相等的不缺，人工认定不是的重新算缺；差一点的算缺，填好就抵掉', async (t) => {
  const parts = [['R8', 3000], ['R9', 4800]].map(([ref, amount]) => repairRow({ no: 'T1', side: 'in', ref, type: '1对多', amount }));
  const credit = (biz, recon, amount) => bankRow({ biz, type: 'FundTransfer-in', credit: amount, currency: 'HKD', recon, ...UBS });
  const go = async (amount) => setup(t, { skipMissingBuyers: true, inbound: null, transfer: [transferRow({ no: 'T1', main: 'M1' })], repair: [T1.repair[0], ...parts], bank: [BANK[0]], buyer: [credit('B', 'R8', 3000), credit('C', 'M1', amount)] });
  const fill = fillWith('FX-HSBC');
  const whole = await go(4800);
  assert.deepEqual([finalOf(whole.run).C, lackingOf(whole.run), lackingOf(await whole.adjust([fill('C')])), lackingOf(await whole.adjust([keep('C')]))], [['pending', 'Fundtransfer-in&FX', 'FX-HSBC', 0], [], [], ['T1|rejected|4800']]);
  const near = await go(4790);
  assert.deepEqual([lackingOf(near.run), lackingOf(await near.adjust([fill('C')]))], [['T1|mismatch|4800'], ['T1|mismatch|4800|已抵']]);
});

test('币种不同的收款，人工认定是它的就抵掉；这个单号另有同币种的收款时不抵', async (t) => {
  // T1 收 7800 HKD、T2 收 900 EUR，共用主对账Id。T2 的 EUR 已经到了（Y），又来一行 EUR（X）；只有 T1 时，X 只可能是它的。
  const eur = (biz, credit) => bankRow({ biz, type: 'FundTransfer-in', credit, currency: 'EUR', recon: 'M1', ...UBS });
  const orders = [transferRow({ no: 'T1', main: 'M1' }), transferRow({ no: 'T2', main: 'M1', into: ['EUR', 900] })];
  const go = async (transfer, buyer) => {
    const { run, adjust } = await setup(t, { skipMissingBuyers: true, inbound: null, transfer, repair: transfer.map((_row, index) => repairRow({ no: `T${index + 1}`, side: 'out', ref: `RO${index + 1}` })),
      bank: transfer.map((_row, index) => bankRow({ biz: `OUT${index + 1}`, type: 'FundTransfer-out', debit: 1000, recon: `RO${index + 1}` })), buyer });
    return [lackingOf(run), lackingOf(await adjust([fillWith('FX-HSBC')('X')]))];
  };
  assert.deepEqual(await go(orders, [eur('Y', 900), eur('X', 890)]), [['T1|mismatch|7800'], ['T1|mismatch|7800']]);
  assert.deepEqual(await go(orders.slice(0, 1), [eur('X', 890)]), [['T1|mismatch|7800'], ['T1|mismatch|7800|已抵']]);
});
