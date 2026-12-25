'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');
const { ensurePositionReconSupport } = require('../../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../../src/backend/database/position-recon-repository');
const { createPositionReconService, STAGES } = require('../../../src/main-process/position-recon/service');
const {
  WRITEOFF_HEADERS, STATEMENT_HEADERS, REPAIR_HEADERS, MATCHING_EXTRA_HEADERS, PENDING_SHEETS, PENDING_AUX_HEADERS, RUN_MARK_PREFIX, INPUT_KINDS
} = require('../../../src/backend/position-recon/definitions');

// 合成数据：渠道、单号、金额均为虚构。JPM-US 归 Alex，CITI-SG 归 Blake。
async function writeBook(filePath, sheets) {
  const workbook = new ExcelJS.Workbook();
  // 第四项（可选）：要合并的区域，如 ['C2:C3']。
  for (const [name, headers, rows, merges = []] of sheets) {
    const sheet = workbook.addWorksheet(name);
    sheet.addRow(headers);
    for (const row of rows) sheet.addRow(row);
    for (const range of merges) sheet.mergeCells(range);
  }
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}
const byHeader = (headers, values) => headers.map((header) => values[header] ?? null);
let keySeq = 0;
// 默认：JPM-US 的未处理平盘交易单，卖 USD 100 买 EUR 92。金额故意写成数值，核对导出时不改写。
function writeoffRow(values = {}) {
  keySeq += 1;
  return byHeader(WRITEOFF_HEADERS, { 业务主键: `K${keySeq}`, 账单日期: '2026-12-01', 订单类型: '平盘交易单', 处理结果: '未处理',
    订单号: `O${keySeq}`, 换汇渠道: 'JPM-US', 卖出币种: 'USD', 卖出金额: 100, 买入币种: 'EUR', 买入金额: 92, ...values });
}
const reverseRow = (values = {}) => writeoffRow({ 卖出币种: 'EUR', 卖出金额: 92, 买入币种: 'USD', 买入金额: 100, ...values });
const statementRow = (values = {}) => byHeader(STATEMENT_HEADERS, { 账单日期: '2026-12-01', 换汇渠道: 'JPM-US', ...values });

async function readBook(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  return Object.fromEntries(workbook.worksheets.map((sheet) => {
    const rows = [];
    sheet.eachRow((row) => rows.push(Array.from({ length: sheet.columnCount }, (_, index) => row.getCell(index + 1).value ?? null)));
    return [sheet.name, rows];
  }));
}
const column = (rows, header) => { const index = rows[0].indexOf(header); return rows.slice(1).map((row) => row[index]); };

async function setup(t) {
  keySeq = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'position-recon-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  ensurePositionReconSupport(db);
  const store = new Map();
  const logs = [];
  let tick = 0;
  const make = (overrides = {}) => createPositionReconService({ catalog: createPositionReconRepository(db),
    settings: { get: (key) => store.get(key) ?? null, set: (key, value) => { store.set(key, value); } },
    userDataDir: path.join(dir, 'user'), log: (entry) => logs.push(entry),
    now: () => new Date(Date.UTC(2026, 11, 21, 18, 0, tick++)), ...overrides });
  const files = path.join(dir, 'files');
  fs.mkdirSync(files);
  const file = (name) => path.join(files, name);
  return { dir, db, make, file, logs, store, root: path.join(dir, 'user', 'run-data', 'position-recon') };
}

// 基础输入：一对精准（A1 ↔ B1，关联原单号）、一对模糊（F1 ↔ F2）、一行未命中（M1）、一行已处理（不参与）、另一渠道一对。
async function writeInputs(file) {
  const source = [
    writeoffRow({ 业务主键: 'KA', 订单号: 'A1' }),
    reverseRow({ 业务主键: 'KB', 订单号: 'B1', 关联原单号: 'A1' }),
    writeoffRow({ 业务主键: 'KF1', 订单号: 'F1', 卖出金额: 250.5, 买入金额: 230 }),
    reverseRow({ 业务主键: 'KF2', 订单号: 'F2', 卖出金额: 230, 买入金额: 250.5 }),
    writeoffRow({ 业务主键: 'KM', 订单号: 'M1', 卖出金额: 7 }),
    reverseRow({ 业务主键: 'KM2', 订单号: 'M2', 卖出金额: 8, 买入金额: 9 }),
    writeoffRow({ 业务主键: 'KD', 订单号: 'D1', 处理结果: '已处理', 卖出金额: 7 }),
    writeoffRow({ 业务主键: 'KX', 订单号: 'X1', 换汇渠道: 'CITI-SG' }),
    reverseRow({ 业务主键: 'KY', 订单号: 'X2', 换汇渠道: 'CITI-SG' })
  ];
  const statement = [
    statementRow({ 业务订单号: 'A1', 备注: '备注A', 扩展信息: '扩展A' }),
    statementRow({ 业务订单号: 'A1', 备注: '第二行不取' }),
    statementRow({ 业务订单号: 'F1' }),
    statementRow({ 业务订单号: 'M1', 备注: '备注M' }),
    statementRow({ 业务订单号: 'NONE' }),
    statementRow({ 业务订单号: 'X1', 换汇渠道: 'CITI-SG' })
  ];
  return {
    [INPUT_KINDS.ASSIGNMENT]: await writeBook(file('assignment.xlsx'), [['Sheet1', ['序号', '换汇渠道', '现有分工', '202609分工'],
      [[1, 'JPM-US', 'Alex', 'Blake'], [2, 'CITI-SG', 'Blake', 'Blake']]]]),
    [INPUT_KINDS.REPAIR]: await writeBook(file('repair.xlsx'), [['Sheet1', REPAIR_HEADERS, [byHeader(REPAIR_HEADERS, { [REPAIR_HEADERS[0]]: 'R1' })]]]),
    [INPUT_KINDS.STATEMENT]: await writeBook(file('statement.xlsx'), [['Sheet1', STATEMENT_HEADERS, statement]]),
    [INPUT_KINDS.SOURCE]: await writeBook(file('source.xlsx'), [['Sheet1', WRITEOFF_HEADERS, source]])
  };
}
async function prepared(t) {
  const context = await setup(t);
  const service = context.make();
  const inputs = await writeInputs(context.file);
  for (const [kind, filePath] of Object.entries(inputs)) {
    const result = await service.importFile({ kind, filePath });
    assert.equal(result.status, 'success', result.message);
  }
  return { ...context, service, inputs };
}

test('首次使用按 缺表 → 选分工 → 设账期 → 可运行 推进，分工列只列名称带“分工”的列', async (t) => {
  const { make, file } = await setup(t);
  const service = make();
  assert.equal(service.getState().stage, STAGES.MISSING);
  assert.equal((await service.run()).status, 'missing-inputs');
  const inputs = await writeInputs(file);
  for (const [kind, filePath] of Object.entries(inputs)) assert.equal((await service.importFile({ kind, filePath })).status, 'success');
  assert.equal(service.getState().stage, STAGES.ASSIGNMENT);
  assert.equal((await service.run()).status, 'need-assignment');
  const assignment = service.getAssignment();
  assert.deepEqual(assignment.options, [
    { column: '现有分工', values: [{ value: 'Alex', channels: ['JPM-US'] }, { value: 'Blake', channels: ['CITI-SG'] }] },
    { column: '202609分工', values: [{ value: 'Blake', channels: ['JPM-US', 'CITI-SG'] }] }
  ]);
  assert.equal((await service.saveAssignment({ column: '现有分工', value: 'Nobody' })).status, 'error');
  assert.deepEqual((await service.saveAssignment({ column: '现有分工', value: 'Alex' })).channels, ['JPM-US']);
  assert.equal(service.getState().stage, STAGES.PERIOD);
  assert.equal((await service.run()).status, 'need-period');
  assert.equal((await service.savePeriod({ period: '2026-13' })).status, 'error');
  assert.equal((await service.savePeriod({ period: '2026-12' })).status, 'success');
  const state = service.getState();
  assert.deepEqual([state.stage, state.period, state.channels], [STAGES.READY, '2026-12', ['JPM-US']]);
});

test('运行 → 待确认表四个 sheet → 回导调整 → 确认 → 销账表与匹配表', async (t) => {
  const { service, file, db, root } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  const ran = await service.run();
  assert.equal(ran.status, 'success', ran.message);
  assert.deepEqual([ran.run.stats.rows, ran.run.stats.participated, ran.run.stats.precise, ran.run.stats.fuzzy, ran.run.stats.missed], [7, 6, 2, 2, 2]);
  assert.equal(service.getState().stage, STAGES.PENDING);

  // 待确认表：只含本渠道参与行；命中行已回填销账类型与关联ID，其余列保持原值（金额仍是数值）。
  const target = service.resolveExport();
  assert.equal(target.mode, 'pending');
  const pendingPath = file('pending.xlsx');
  const exported = await service.exportFile({ targetPath: pendingPath, mode: 'pending' });
  assert.equal(exported.status, 'success', exported.message);
  const pending = await readBook(pendingPath);
  assert.deepEqual(Object.keys(pending), [PENDING_SHEETS.PRECISE, PENDING_SHEETS.FUZZY, PENDING_SHEETS.MISSED, PENDING_SHEETS.ADJUST]);
  assert.deepEqual(pending[PENDING_SHEETS.PRECISE][0], [...WRITEOFF_HEADERS, ...PENDING_AUX_HEADERS]);
  assert.deepEqual(column(pending[PENDING_SHEETS.PRECISE], '业务主键'), ['KA', 'KB']);
  assert.deepEqual(column(pending[PENDING_SHEETS.PRECISE], '销账类型'), ['交易对冲', '交易对冲']);
  assert.deepEqual(column(pending[PENDING_SHEETS.PRECISE], '关联ID'), ['KA', 'KA']);
  assert.deepEqual(column(pending[PENDING_SHEETS.PRECISE], '卖出金额'), [100, 92]);
  assert.deepEqual(column(pending[PENDING_SHEETS.PRECISE], '备注'), ['备注A', null]);
  assert.deepEqual(column(pending[PENDING_SHEETS.PRECISE], '扩展信息'), ['扩展A', null]);
  assert.deepEqual(column(pending[PENDING_SHEETS.PRECISE], '对账单匹配行数'), [2, 0]);
  assert.deepEqual(column(pending[PENDING_SHEETS.FUZZY], '业务主键'), ['KF1', 'KF2']);
  assert.deepEqual(column(pending[PENDING_SHEETS.FUZZY], '关联ID'), ['KF1', 'KF1']);
  assert.deepEqual(column(pending[PENDING_SHEETS.FUZZY], '卖出金额'), [250.5, 230]);
  assert.deepEqual(column(pending[PENDING_SHEETS.MISSED], '业务主键'), ['KM', 'KM2']);
  assert.deepEqual(column(pending[PENDING_SHEETS.MISSED], '销账类型'), [null, null]);
  // 调整页只有表头；辅助列之后的那一格是运行标识。
  assert.equal(pending[PENDING_SHEETS.ADJUST].length, 1);
  assert.deepEqual(pending[PENDING_SHEETS.ADJUST][0].slice(0, 30), [...WRITEOFF_HEADERS, ...Array(6).fill(null)]);
  assert.ok(pending[PENDING_SHEETS.ADJUST][0][30].startsWith(RUN_MARK_PREFIX));
  assert.equal(pending[PENDING_SHEETS.ADJUST][0].length, 31);

  // 调整不合格（不在参与行、只填一项）：整份不接受。
  const adjustHeader = [PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS];
  const bad = await writeBook(file('bad.xlsx'), [[...adjustHeader, [
    writeoffRow({ 业务主键: 'KD', 销账类型: '其他', 关联ID: 'Z' }), writeoffRow({ 业务主键: 'KM', 销账类型: '其他' })]]]);
  const rejected = await service.importAdjustments({ filePath: bad });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.errorCount, 2);
  assert.equal(service.getState().run.adjustments, null);
  assert.equal((await service.importAdjustments({ filePath: await writeBook(file('none.xlsx'), [['Sheet1', WRITEOFF_HEADERS, []]]) })).status, 'rejected');

  // 调整：未命中的 KM 新增销账；模糊命中的 KF2 取消；精准命中的 KB 改关联ID。
  const good = await writeBook(file('good.xlsx'), [[...adjustHeader, [
    writeoffRow({ 业务主键: 'KM', 销账类型: '其他', 关联ID: 'MANUAL-1' }), writeoffRow({ 业务主键: 'KF2' }),
    writeoffRow({ 业务主键: 'KB', 销账类型: '交易对冲', 关联ID: 'KB-NEW' })]]]);
  const adjusted = await service.importAdjustments({ filePath: good });
  assert.equal(adjusted.status, 'success', adjusted.message);
  assert.deepEqual([adjusted.summary.added, adjusted.summary.changed, adjusted.summary.cancelled], [1, 1, 1]);
  assert.deepEqual([adjusted.run.stats.writtenOff, adjusted.run.stats.manual], [4, 1]);

  const confirmed = await service.confirm();
  assert.equal(confirmed.status, 'success', confirmed.message);
  assert.deepEqual([confirmed.batch.batchNo, confirmed.batch.stats.writtenOff, confirmed.batch.stats.manual], ['2026-12v1', 4, 1]);
  const state = service.getState();
  assert.deepEqual([state.stage, state.run, state.latestBatch.batchNo], [STAGES.CONFIRMED, null, '2026-12v1']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'runs')), []);
  assert.equal(fs.readdirSync(path.join(root, 'batches')).length, 1);
  // 主库只有目录行，没有批量数据表。
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'position_recon_%' ORDER BY name").all()
    .map((row) => row.name), ['position_recon_batches', 'position_recon_inputs', 'position_recon_original_refs', 'position_recon_runs', 'position_recon_versions']);

  // 销账表：只含最终销账的行，24 列；只有销账类型、关联ID 被回填。
  const writeoffTarget = service.resolveExport();
  assert.deepEqual([writeoffTarget.mode, writeoffTarget.defaultFileName], ['writeoff', '平盘订单销账表_2026-12v1.xlsx']);
  const writeoffPath = file('writeoff.xlsx');
  assert.equal((await service.exportFile({ targetPath: writeoffPath, mode: 'writeoff', source: 'batch', batchId: writeoffTarget.batchId })).status, 'success');
  const writeoff = Object.values(await readBook(writeoffPath))[0];
  assert.deepEqual(writeoff[0], [...WRITEOFF_HEADERS]);
  assert.deepEqual(column(writeoff, '业务主键'), ['KA', 'KB', 'KF1', 'KM']);
  assert.deepEqual(column(writeoff, '销账类型'), ['交易对冲', '交易对冲', '交易对冲', '其他']);
  assert.deepEqual(column(writeoff, '关联ID'), ['KA', 'KB-NEW', 'KF1', 'MANUAL-1']);
  assert.deepEqual(column(writeoff, '处理结果'), ['未处理', '未处理', '未处理', '未处理']);
  assert.deepEqual(column(writeoff, '卖出金额'), [100, 92, 250.5, 7]);

  // 匹配表：本渠道的对账单行；A1 精准、F1 模糊、M1 仅人工调整（命中类型留空），NONE 未处理。
  const matchingPath = file('matching.xlsx');
  assert.equal((await service.exportFile({ targetPath: matchingPath, mode: 'matching', source: 'batch', batchId: confirmed.batch.id })).status, 'success');
  const matching = Object.values(await readBook(matchingPath))[0];
  assert.deepEqual(matching[0], [...STATEMENT_HEADERS, ...MATCHING_EXTRA_HEADERS]);
  assert.deepEqual(column(matching, '业务订单号'), ['A1', 'A1', 'F1', 'M1', 'NONE']);
  assert.deepEqual(column(matching, '对账批次'), Array(5).fill('2026-12v1'));
  assert.deepEqual(column(matching, '销账处理状态'), ['已销账', '已销账', '已销账', '已销账', '未处理']);
  assert.deepEqual(column(matching, '销账命中类型'), ['精准命中', '精准命中', '模糊命中', null, null]);
  // 整批都已确认：没有销账的 NONE 也是已确认，它的销账处理状态仍是未处理。
  assert.deepEqual(column(matching, '结果确认状态'), Array(5).fill('已确认'));
  assert.deepEqual(column(matching, '修复状态'), Array(5).fill('未修复'));
  assert.deepEqual(column(matching, '修复后主对账ID'), Array(5).fill('/'));
  assert.deepEqual(column(matching, '匹配命中类型'), Array(5).fill('未命中'));

  // 数据管理：列出批次，分页读取销账数据。
  const data = service.listData();
  assert.deepEqual([data.pending, data.batches.map((batch) => batch.batchNo)], [null, ['2026-12v1']]);
  const page = service.listRows({ source: 'batch', batchId: confirmed.batch.id, section: 'writeoff', channel: 'JPM-US', limit: 2 });
  assert.deepEqual([page.total, page.rows.length, page.rows[0][0], page.rows[0].at(-1)], [4, 2, 'KA', '精准命中']);
  assert.equal(service.listRows({ source: 'batch', batchId: confirmed.batch.id, section: 'writeoff', channel: 'CITI-SG' }).total, 0);
});

test('匹配表「以前已处理」：该看的行都是以前处理过的才算，BizId 对得上的只看那几行；只处理了一部分的照旧写，命中数不含它', async (t) => {
  const { make, file } = await setup(t);
  const service = make();
  const inputs = await writeInputs(file);
  const done = { 处理结果: '已处理' };
  // D1、D2 的行以前都处理过；E1 一行以前处理过、一行这次与 E9 配成一对；G1、H1 一行以前处理过、一行这次没有配上。
  inputs[INPUT_KINDS.SOURCE] = await writeBook(file('prior.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [
    writeoffRow({ 业务主键: 'KD1', 订单号: 'D1', ...done }),
    writeoffRow({ 业务主键: 'KD2', 订单号: 'D2', ...done }), writeoffRow({ 业务主键: 'KD3', 订单号: 'D2', 处理结果: '人工处理' }),
    writeoffRow({ 业务主键: 'KE1', 订单号: 'E1', ...done }), writeoffRow({ 业务主键: 'KE2', 订单号: 'E1' }),
    reverseRow({ 业务主键: 'KE3', 订单号: 'E9', 关联原单号: 'E1' }),
    writeoffRow({ 业务主键: 'KG1', 订单号: 'G1', ...done }), writeoffRow({ 业务主键: 'KG2', 订单号: 'G1', 卖出金额: 7 }),
    writeoffRow({ 业务主键: 90001, 订单号: 'H1', ...done }), writeoffRow({ 业务主键: 90002, 订单号: 'H1', 卖出金额: 8 })]]]);
  const [prior, hit, precise, missed] = [['以前已处理', ''], ['已处理', ''], ['已处理', '精准命中'], ['未处理', '']];
  // [业务订单号, BizId, 运行后, 取消 E1 与 E9 那一对、人工销掉 KG2 之后]
  const cases = [
    ['D1', null, prior, prior],
    ['D2', 'KD3', prior, prior],
    ['D2', 'NO-SUCH-KEY', prior, prior],
    ['E1', null, precise, missed],
    ['E1', 'KE1', prior, prior],
    ['E1', 'KE2', precise, missed],
    ['E1', 'KG1', precise, missed], // 别的订单号的业务主键：当作没有对上
    ['E9', 'KE3', precise, missed],
    ['G1', null, missed, hit],
    ['G1', '\u00a0KG1 ', prior, prior],
    ['G1', 'KG2', missed, hit],
    ['H1', 90001, prior, prior], // 存成数值的
    ['H1', '90001', prior, prior],
    ['H1', '90002', missed, missed],
    ['NONE', 'KD1', missed, missed], // 全量表里查不到这个订单号
    [null, 'KD1', missed, missed]
  ];
  inputs[INPUT_KINDS.STATEMENT] = await writeBook(file('prior-statement.xlsx'), [['Sheet1', STATEMENT_HEADERS,
    cases.map(([orderNo, bizId]) => statementRow({ 业务订单号: orderNo, BizId: bizId }))]]);
  for (const [kind, filePath] of Object.entries(inputs)) {
    const imported = await service.importFile({ kind, filePath });
    assert.equal(imported.status, 'success', imported.message);
  }
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  const statuses = (source) => {
    const { headers, rows } = service.listRows({ section: 'matching', ...source });
    return rows.map((row) => ['销账处理状态', '销账命中类型'].map((header) => row[headers.indexOf(header)]));
  };
  const counts = ({ matchingRows, matchingHit, matchingProcessed }) => [matchingRows, matchingHit, matchingProcessed];
  const total = (expected, status) => expected.filter((item) => item[0] === status).length;

  const ran = await service.run();
  assert.equal(ran.status, 'success', ran.message);
  const first = cases.map((item) => item[2]);
  assert.deepEqual(statuses({ source: 'run' }), first);
  assert.deepEqual(counts(ran.run.stats), [cases.length, total(first, '已处理'), total(first, '以前已处理')]);

  const adjusted = await service.importAdjustments({ filePath: await writeBook(file('adjust.xlsx'), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [
    writeoffRow({ 业务主键: 'KE2' }), reverseRow({ 业务主键: 'KE3' }), writeoffRow({ 业务主键: 'KG2', 销账类型: '其他', 关联ID: 'M-1' })]]]) });
  assert.equal(adjusted.status, 'success', adjusted.message);
  const second = cases.map((item) => item[3]);
  assert.deepEqual(statuses({ source: 'run' }), second);
  assert.deepEqual(counts(adjusted.run.stats), [cases.length, total(second, '已处理'), total(second, '以前已处理')]);

  // 确认后：这次销掉的写已销账，其余两种不变；导出的文件与查看的一致，每一行都是已确认。
  const { batch } = await service.confirm();
  const confirmed = second.map(([status, label]) => [status === '已处理' ? '已销账' : status, label]);
  assert.deepEqual(statuses({ source: 'batch', batchId: batch.id }), confirmed);
  assert.deepEqual(counts(batch.stats), counts(adjusted.run.stats));
  const exported = await service.exportFile({ targetPath: file('matching.xlsx'), mode: 'matching', source: 'batch', batchId: batch.id });
  assert.equal(exported.status, 'success', exported.message);
  const matching = Object.values(await readBook(file('matching.xlsx')))[0];
  assert.deepEqual(column(matching, '销账处理状态'), confirmed.map((item) => item[0]));
  assert.deepEqual(column(matching, '销账命中类型'), confirmed.map((item) => item[1] || null));
  assert.deepEqual(new Set(column(matching, '结果确认状态')), new Set(['已确认']));
});

test('未确认的结果重跑即覆盖；每次确认各留一个批次，批次号按账期递增', async (t) => {
  const { service, root } = await prepared(t);
  await service.saveAssignment({ column: '202609分工', value: 'Blake' });
  await service.savePeriod({ period: '2026-12' });
  assert.equal((await service.run()).run.stats.rows, 9);
  const first = fs.readdirSync(path.join(root, 'runs'));
  assert.equal((await service.run()).status, 'success');
  const second = fs.readdirSync(path.join(root, 'runs'));
  assert.equal(second.length, 1);
  assert.notDeepEqual(second, first);
  assert.equal((await service.confirm()).batch.batchNo, '2026-12v1');
  assert.equal((await service.confirm()).status, 'error');
  await service.run();
  assert.equal((await service.confirm()).batch.batchNo, '2026-12v2');
  await service.savePeriod({ period: '2027-01' });
  await service.run();
  assert.equal((await service.confirm()).batch.batchNo, '2027-01v1');
  assert.deepEqual(service.listData().batches.map((batch) => batch.batchNo), ['2027-01v1', '2026-12v2', '2026-12v1']);
  assert.equal(fs.readdirSync(path.join(root, 'batches')).length, 3);
});

test('换输入表、改分工、改账期、改配置都会作废未确认的结果，已确认批次不受影响', async (t) => {
  const { service, inputs, root } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.run();
  await service.confirm();
  const changes = [
    () => service.importFile({ kind: INPUT_KINDS.STATEMENT, filePath: inputs[INPUT_KINDS.STATEMENT] }),
    () => service.saveAssignment({ column: '现有分工', value: 'Blake' }),
    () => service.savePeriod({ period: '2027-01' }),
    async () => service.saveConfig({ config: { ...(service.getConfig().config), general: { ...service.getConfig().config.general, fuzzy: { dateTolerance: 3 } } } })
  ];
  for (const change of changes) {
    assert.equal((await service.run()).status, 'success');
    assert.equal(service.getState().stage, STAGES.PENDING);
    const changed = await change();
    assert.equal(changed.status, 'success', changed.message);
    assert.equal(changed.runDiscarded, true);
    const state = service.getState();
    assert.deepEqual([state.stage, state.run], [STAGES.READY, null]);
    assert.deepEqual(fs.readdirSync(path.join(root, 'runs')), []);
  }
  assert.equal(service.listData().batches.length, 1);
  assert.equal((await service.saveConfig({ config: { general: { fuzzy: { dateTolerance: -1 } } } })).status, 'error');
});

test('导入校验：表头不符、业务主键为空或重复、含公式时整表不导入，原数据保留', async (t) => {
  const { service, file, root } = await prepared(t);
  const before = fs.readdirSync(path.join(root, 'inputs')).sort();
  const wrongHeader = await writeBook(file('wrong.xlsx'), [['Sheet1', [...WRITEOFF_HEADERS.slice(0, 23), '多余列'], [writeoffRow()]]]);
  const headerResult = await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: wrongHeader });
  assert.equal(headerResult.status, 'rejected');
  assert.match(headerResult.errors[0].message, /第 24 列应为「ValueDate」/);
  const duplicated = await writeBook(file('dup.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [writeoffRow({ 业务主键: 'D' }), writeoffRow({ 业务主键: 'D' }), writeoffRow({ 业务主键: '' })]]]);
  const dupResult = await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: duplicated });
  assert.deepEqual([dupResult.status, dupResult.errorCount], ['rejected', 2]);
  assert.match(dupResult.errors[0].message, /业务主键「D」与第 2 行重复/);
  assert.match(dupResult.errors[1].message, /业务主键不能为空/);
  const formula = writeoffRow();
  formula[14] = { formula: '1+1', result: 2 };
  const formulaResult = await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: await writeBook(file('formula.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [formula]]]) });
  assert.equal(formulaResult.status, 'rejected');
  assert.match(formulaResult.errors[0].message, /卖出金额含公式/);
  const noDivision = await service.importFile({ kind: INPUT_KINDS.ASSIGNMENT, filePath: await writeBook(file('a.xlsx'), [['Sheet1', ['序号', '换汇渠道', '备注'], [[1, 'JPM-US', 'x']]]]) });
  assert.equal(noDivision.status, 'rejected');
  assert.match(noDivision.errors[0].message, /没有名称带“分工”的列/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'inputs')).sort(), before);
  assert.deepEqual(fs.readdirSync(path.join(root, 'staging')), []);
  assert.ok(service.getState().inputs.every((input) => input.imported));
});

test('启动清理：删除未登记的数据文件与 staging，文件丢失的目录行移除；不是本模块的文件保留', async (t) => {
  const { service, make, root, logs } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.run();
  const orphan = path.join(root, 'runs', '11111111-1111-4111-8111-111111111111.sqlite');
  fs.writeFileSync(orphan, 'x');
  fs.writeFileSync(path.join(root, 'batches', 'note.txt'), 'keep');
  fs.mkdirSync(path.join(root, 'staging', 'left'), { recursive: true });
  const [sourceFile] = fs.readdirSync(path.join(root, 'inputs'));
  fs.rmSync(path.join(root, 'inputs', sourceFile));
  const restarted = make();
  const state = restarted.getState();
  assert.equal(fs.existsSync(orphan), false);
  assert.deepEqual(fs.readdirSync(path.join(root, 'staging')), []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'batches')), ['note.txt']);
  assert.equal(state.inputs.filter((input) => !input.imported).length, 1);
  assert.deepEqual([state.stage, state.run], [STAGES.MISSING, null]);
  assert.deepEqual(fs.readdirSync(path.join(root, 'runs')), []);
  assert.ok(logs.some((entry) => /数据文件已丢失/.test(entry.message)));
});

test('批次的数据文件丢了仍留在列表里，主面板不退回上一个批次：查看、导出都说明丢了要怎么办，由用户自己删除；给数据匹配的批次清单照样列出它', async (t) => {
  const { service, make, root, file, logs } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  // 账期往回设；最后两批的输入与设置完全相同。
  for (const period of ['2026-12', '2026-11', '2026-11']) {
    await service.savePeriod({ period });
    assert.equal((await service.run()).status, 'success');
    assert.equal((await service.confirm()).status, 'success');
  }
  // 新的在前：按确认的先后，不按账期（数据管理里的列表按账期排）。
  const batches = service.shared.confirmedBatches();
  const [lost, kept, first] = batches;
  assert.deepEqual(batches.map((batch) => batch.batchNo), ['2026-11v2', '2026-11v1', '2026-12v1']);
  assert.deepEqual([lost.period, lost.version, lost.channels, lost.stats.writtenOff], ['2026-11', 2, ['JPM-US'], 4]);
  assert.ok(lost.id > kept.id && lost.confirmedAt > kept.confirmedAt);
  assert.deepEqual([lost.inputFingerprint === kept.inputFingerprint, kept.inputFingerprint === first.inputFingerprint], [true, false]);
  const batchPath = service.shared.batchPath(lost);
  assert.equal(path.dirname(batchPath), path.join(root, 'batches'));
  fs.rmSync(batchPath);

  const restarted = make();
  assert.deepEqual(restarted.listData().batches.map((batch) => batch.batchNo), ['2026-12v1', '2026-11v2', '2026-11v1']);
  assert.deepEqual(restarted.shared.confirmedBatches().map((batch) => batch.id), batches.map((batch) => batch.id));
  assert.ok(logs.some((entry) => /1 个批次的数据文件已丢失，仍留在列表里/.test(entry.message)));
  // 主面板仍指着丢失的那一批，【导出文件】说明它丢了，不会不声不响地导出上一批的销账表。
  assert.deepEqual([restarted.getState().latestBatch.batchNo, restarted.resolveExport().batchId], ['2026-11v2', lost.id]);
  const target = { source: 'batch', batchId: lost.id };
  const message = '批次 2026-11v2 的数据文件已丢失，不能再查看、导出，请到【配置/数据管理】里删除这个批次';
  for (const section of ['writeoff', 'matching']) {
    const listed = restarted.listRows({ ...target, section });
    assert.deepEqual([listed.status, listed.message], ['error', message], section);
    const exported = await restarted.exportFile({ ...target, mode: section, targetPath: file(`${section}-lost.xlsx`) });
    assert.deepEqual([exported.status, exported.message, fs.existsSync(file(`${section}-lost.xlsx`))], ['error', message, false], section);
  }
  assert.equal(restarted.listRows({ source: 'batch', batchId: kept.id, section: 'writeoff' }).total, 4);
  const deleted = await restarted.deleteData({ target: 'batch', batchId: lost.id });
  assert.deepEqual([deleted.status, deleted.message], ['success', '已删除批次 2026-11v2']);
  assert.deepEqual(restarted.shared.confirmedBatches().map((batch) => batch.id), [kept.id, first.id]);
  assert.equal(restarted.getState().latestBatch.batchNo, '2026-11v1', '用户自己删掉之后才轮到上一批');
});

test('导出可替换已有文件且不留临时文件，不能写进数据目录', async (t) => {
  const { service, file, root } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.run();
  const inside = await service.exportFile({ targetPath: path.join(root, 'runs', 'out.xlsx'), mode: 'pending' });
  assert.deepEqual([inside.status, /数据目录/.test(inside.message)], ['error', true]);
  const targetPath = file('exists.xlsx');
  fs.writeFileSync(targetPath, 'old');
  assert.equal((await service.exportFile({ targetPath, mode: 'pending' })).status, 'success');
  assert.notEqual(fs.readFileSync(targetPath).length, 3);
  assert.deepEqual(fs.readdirSync(path.dirname(targetPath)).filter((name) => name.endsWith('.tmp')), []);
});

test('关联ID 取订单号而订单号重复时两对共用同一个值：照常销账并提示；再次回导调整时说明替换了上一次', async (t) => {
  const { service, file } = await setup(t).then(async (context) => ({ ...context, service: context.make() }));
  const inputs = await writeInputs(file);
  // 两行订单号都是 DUP，各自与一行反向单轧平。
  inputs[INPUT_KINDS.SOURCE] = await writeBook(file('dup.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [
    writeoffRow({ 业务主键: 'K1', 订单号: 'DUP' }), writeoffRow({ 业务主键: 'K2', 订单号: 'DUP' }),
    reverseRow({ 业务主键: 'K3', 订单号: 'R1' }), reverseRow({ 业务主键: 'K4', 订单号: 'R2' }),
    writeoffRow({ 业务主键: 'K5', 订单号: 'S1', 卖出金额: 7 }), writeoffRow({ 业务主键: 'K6', 订单号: 'S2', 处理结果: '已处理' })]]]);
  for (const [kind, filePath] of Object.entries(inputs)) assert.equal((await service.importFile({ kind, filePath })).status, 'success');
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });

  const byKey = await service.run();
  assert.equal(byKey.run.stats.sharedLinkIds, 0, '取业务主键时每对的关联ID 各不相同');
  assert.match(byKey.message, /所选渠道共 6 行，待销账 5 行/);
  assert.doesNotMatch(byKey.message, /共用/);

  await service.saveConfig({ config: { general: { backfill: { 平盘交易单: { linkIdField: '订单号' } } } } });
  const byOrderNo = await service.run();
  assert.deepEqual([byOrderNo.run.stats.fuzzy, byOrderNo.run.stats.sharedLinkIds], [4, 1]);
  assert.match(byOrderNo.message, /有 1 个关联ID 被两行以上共用，请核对/);
  assert.deepEqual(service.listRows({ source: 'run', section: 'writeoff' }).rows.map((row) => row[WRITEOFF_HEADERS.indexOf('关联ID')]), ['DUP', 'DUP', 'DUP', 'DUP']);

  // 人工把一对改成别的关联ID 后不再共用；第二次回导说明替换了上一次的调整。
  const adjust = (name, rows) => writeBook(file(name), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, rows]]);
  const first = await service.importAdjustments({ filePath: await adjust('adj1.xlsx', [
    writeoffRow({ 业务主键: 'K2', 销账类型: '交易对冲', 关联ID: 'DUP-2' }), reverseRow({ 业务主键: 'K4', 销账类型: '交易对冲', 关联ID: 'DUP-2' })]) });
  assert.equal(first.run.stats.sharedLinkIds, 0);
  assert.doesNotMatch(first.message, /替换了此前|共用/);
  const second = await service.importAdjustments({ filePath: await adjust('adj2.xlsx', [writeoffRow({ 业务主键: 'K5', 销账类型: '其他', 关联ID: 'DUP' })]) });
  assert.match(second.message, /已读取 1 行调整（替换了此前读入的 2 行调整）/);
  assert.equal(second.run.stats.sharedLinkIds, 1);
  assert.match((await service.confirm()).message, /销账 5 行.*有 1 个关联ID 被两行以上共用/);
});

test('导入校验（文件形态）：大写 _XHHHH_ 写法、其他工作表有内容、表头或数据行是公式时整表不导入', async (t) => {
  const { service, file, root } = await prepared(t);
  const before = fs.readdirSync(path.join(root, 'inputs')).sort();
  const importSource = async (name, sheets) => service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: await writeBook(file(name), sheets) });

  // AC_X0041_01 会被读取库解成 ACA01，与真正的 ACA01 变成同一个单号。
  const escaped = await importSource('escape.xlsx', [['Sheet1', WRITEOFF_HEADERS, [writeoffRow({ 订单号: 'AC_X0041_01' }), writeoffRow({ 订单号: 'ACA01' })]]]);
  assert.equal(escaped.status, 'rejected');
  assert.match(escaped.errors[0].message, /「_X0041_」这样的写法.*不导入/);

  // 第二个工作表也有数据：只读第一个会漏掉它。
  const twoSheets = await importSource('two.xlsx', [['Sheet1', WRITEOFF_HEADERS, [writeoffRow()]], ['第二页', WRITEOFF_HEADERS, [reverseRow()]]]);
  assert.equal(twoSheets.status, 'rejected');
  assert.match(twoSheets.errors[0].message, /只读取第一个工作表「Sheet1」，但工作表「第二页」里也有内容/);

  const headerFormula = [...WRITEOFF_HEADERS];
  headerFormula[0] = { formula: '"业务主键"', result: '业务主键' };
  const header = await importSource('header.xlsx', [['Sheet1', headerFormula, [writeoffRow()]]]);
  assert.equal(header.status, 'rejected');
  assert.match(header.errors[0].message, /表头第 1 列含公式/);

  // 整行只有一个没有保存计算结果的公式：读出来是空的，但不能当成空行略过。
  const blankFormula = WRITEOFF_HEADERS.map(() => null);
  blankFormula[0] = { formula: 'Z99' };
  const uncached = await importSource('uncached.xlsx', [['Sheet1', WRITEOFF_HEADERS, [writeoffRow(), blankFormula]]]);
  assert.equal(uncached.status, 'rejected');
  assert.match(uncached.errors[0].message, /业务主键含公式/);
  assert.equal(uncached.errors[0].row, 3);

  assert.deepEqual(fs.readdirSync(path.join(root, 'inputs')).sort(), before);
  // 其他工作表是空的不算。
  const emptySecond = await importSource('empty-second.xlsx', [['Sheet1', WRITEOFF_HEADERS, [writeoffRow()]], ['空表', [], []]]);
  assert.equal(emptySecond.status, 'success', emptySecond.message);
});

test('分工表：同一渠道出现两次、两个「换汇渠道」列、分工取值是公式或错误值时不导入', async (t) => {
  const { service, file } = await prepared(t);
  const importAssignment = async (name, headers, rows) => service.importFile({ kind: INPUT_KINDS.ASSIGNMENT,
    filePath: await writeBook(file(name), [['Sheet1', headers, rows]]) });
  const headers = ['序号', '换汇渠道', '现有分工'];

  const duplicated = await importAssignment('dup.xlsx', headers, [[1, 'JPM-US', 'Alex'], [2, 'CITI-SG', 'Alex'], [3, 'JPM-US', 'Blake']]);
  assert.equal(duplicated.status, 'rejected');
  assert.match(duplicated.errors[0].message, /换汇渠道「JPM-US」与第 2 行重复/);
  assert.equal(duplicated.errors[0].row, 4);

  const twoColumns = await importAssignment('two-columns.xlsx', ['换汇渠道', '换汇渠道', '现有分工'], [['JPM-US', 'CITI-SG', 'Alex']]);
  assert.equal(twoColumns.status, 'rejected');
  assert.match(twoColumns.errors[0].message, /不止一个「换汇渠道」列/);

  // 公式的缓存值可能是旧的；错误值会变成一个可以选的“分工”。
  const formula = await importAssignment('formula.xlsx', headers, [[1, 'JPM-US', { formula: 'D2', result: 'Alex' }]]);
  assert.equal(formula.status, 'rejected');
  assert.match(formula.errors[0].message, /「现有分工」含公式/);
  const errorValue = await importAssignment('error.xlsx', headers, [[1, 'JPM-US', 'Alex'], [2, 'CITI-SG', { error: '#N/A' }]]);
  assert.equal(errorValue.status, 'rejected');
  assert.match(errorValue.errors[0].message, /「现有分工」含 Excel 错误值/);

  // 原分工表仍在。
  assert.deepEqual(service.getAssignment().options.find((item) => item.column === '现有分工').values.map((item) => item.value).sort(), ['Alex', 'Blake']);
});

test('分工表的「平盘对账方式」可有可无：有就按行另存，没有的只记没有；两列时不导入；以前存的没有这一项照常使用', async (t) => {
  const { service, file, db } = await prepared(t);
  const stored = () => service.shared.read().assignment;
  const importAssignment = async (name, headers, rows) => service.importFile({ kind: INPUT_KINDS.ASSIGNMENT,
    filePath: await writeBook(file(name), [['Sheet1', headers, rows]]) });
  assert.deepEqual([stored().hasMethod, stored().rows.some((row) => Object.hasOwn(row, 'method'))], [false, false]);

  const headers = ['换汇渠道', '平盘对账方式', '现有分工'];
  const imported = await importAssignment('method.xlsx', headers, [['JPM-US', ' 逐笔核对\u00a0', 'Alex'], ['CITI-SG', null, 'Blake'], ['BOA-US', { error: '#N/A' }, 'Alex']]);
  assert.equal(imported.status, 'success', imported.message);
  // 只多存这一列：分工列不变；填的是 Excel 错误值时原样记下，不挡住导入（只有要用它的功能去判断认不认得）。
  assert.deepEqual(stored(), { columns: ['现有分工'], hasMethod: true, rows: [{ channel: 'JPM-US', values: ['Alex'], method: '逐笔核对' },
    { channel: 'CITI-SG', values: ['Blake'], method: '' }, { channel: 'BOA-US', values: ['Alex'], method: '#N/A' }] });

  const twice = await importAssignment('method-twice.xlsx', [...headers, '平盘对账方式'], [['JPM-US', '逐笔核对', 'Alex', '汇总轧差']]);
  assert.equal(twice.status, 'rejected');
  assert.match(twice.errors[0].message, /不止一个「平盘对账方式」列/);
  assert.equal(stored().rows.length, 3, '原分工表仍在');

  // v3.2.38 之前导入、留在主库里的分工表没有这一项。
  db.prepare("UPDATE position_recon_inputs SET data_json = ? WHERE kind = 'assignment'")
    .run(JSON.stringify({ columns: ['现有分工'], rows: [{ channel: 'JPM-US', values: ['Alex'] }] }));
  assert.deepEqual(service.getAssignment().options, [{ column: '现有分工', values: [{ value: 'Alex', channels: ['JPM-US'] }] }]);
  assert.deepEqual((await service.saveAssignment({ column: '现有分工', value: 'Alex' })).channels, ['JPM-US']);
  assert.deepEqual([service.shared.read().channels, stored().hasMethod], [['JPM-US'], undefined]);
  await service.savePeriod({ period: '2026-12' });
  assert.equal((await service.run()).status, 'success');
});

test('回导调整另起一份结果文件再切换：切换失败时原结果与原调整不变；调整页重名、公式行不采用', async (t) => {
  const { service, make, db, file, root } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.run();
  const runs = () => fs.readdirSync(path.join(root, 'runs'));
  const [original] = runs();
  const adjust = (name, rows, sheets = []) => writeBook(file(name), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, rows], ...sheets]);
  const written = () => service.listRows({ source: 'run', section: 'writeoff' }).total;
  assert.equal(written(), 4);

  // 主库切换失败（模拟写入失败）：新文件删掉，登记的仍是原文件，确认框看到的与实际一致。
  const real = createPositionReconRepository(db);
  const failing = make({ catalog: { ...real, replaceRunFile() { throw new Error('模拟主库写入失败'); } } });
  const failed = await failing.importAdjustments({ filePath: await adjust('a0.xlsx', [writeoffRow({ 业务主键: 'KA' })]) });
  assert.equal(failed.status, 'error');
  assert.deepEqual(runs(), [original]);
  assert.deepEqual([service.getState().run.adjustments, service.getState().run.stats.writtenOff, written()], [null, 4, 4]);

  // 整对粘回、只取消 KA：KB 原样，仍提醒只动了一对中的一行。
  const first = await service.importAdjustments({ filePath: await adjust('a1.xlsx', [
    writeoffRow({ 业务主键: 'KA' }), reverseRow({ 业务主键: 'KB', 销账类型: '交易对冲', 关联ID: 'KA' })]) });
  assert.equal(first.status, 'success', first.message);
  assert.deepEqual([first.summary.cancelled, first.summary.unchanged, first.summary.halfPairs], [1, 1, 1]);
  assert.match(first.message, /只调整了一对中的一行/);
  assert.equal(runs().length, 1);
  assert.notEqual(runs()[0], original, '换成了新文件，旧文件已删');
  assert.equal(written(), 3);

  // 两个名称只差空格的调整页：不知道读哪个，不采用；只有一个没算出结果的公式的行也不能当空行。
  const twoSheets = await service.importAdjustments({ filePath: await writeBook(file('a2.xlsx'), [
    [`${PENDING_SHEETS.ADJUST} `, WRITEOFF_HEADERS, [writeoffRow({ 业务主键: 'KF1' })]], [PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, []]]) });
  assert.equal(twoSheets.status, 'rejected');
  assert.match(twoSheets.errors[0].message, /有 2 个名为「调整销账订单」的工作表/);
  const formulaRow = WRITEOFF_HEADERS.map(() => null);
  formulaRow[0] = { formula: 'Z99' };
  const withFormula = await service.importAdjustments({ filePath: await adjust('a3.xlsx', [formulaRow]) });
  assert.equal(withFormula.status, 'rejected');
  assert.match(withFormula.errors[0].message, /业务主键含公式/);
  assert.deepEqual([service.getState().run.adjustments.rows, written()], [2, 3], '被拒绝的回导不影响已读入的调整');

  // 空的调整页：清空并说明清掉了几行。
  const cleared = await service.importAdjustments({ filePath: await adjust('a4.xlsx', []) });
  assert.match(cleared.message, /已清空此前读入的 2 行调整.*将销账 4 行/);
  assert.equal(written(), 4);
});

test('已保存的配置读不出来时不改用默认值运行；查询不删除与当前设置不符的运行结果', async (t) => {
  const { service, store, db, root } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.saveConfig({ config: { general: { fuzzy: { dateTolerance: 0 } } } });
  const saved = store.get('position_recon_writeoff_config_v1');

  store.set('position_recon_writeoff_config_v1', '{"general":');
  assert.match(service.getState().configError, /无法读取/);
  const blocked = await service.run();
  assert.equal(blocked.status, 'error');
  assert.match(blocked.message, /配置无效/);
  store.set('position_recon_writeoff_config_v1', saved);
  assert.equal((await service.run()).status, 'success');

  // 设置被改而运行结果没来得及作废（如两步之间异常退出）：查询只是不再使用它，不删文件、不删登记。
  store.set('position_recon_period_v1', '2027-01');
  const state = service.getState();
  assert.deepEqual([state.stage, state.run], [STAGES.READY, null]);
  assert.equal(service.listData().pending, null);
  assert.equal(fs.readdirSync(path.join(root, 'runs')).length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM position_recon_runs').get().total, 1);
  assert.equal((await service.confirm()).status, 'error');
  // 下一次运行把它换掉。
  assert.equal((await service.run()).status, 'success');
  assert.equal(fs.readdirSync(path.join(root, 'runs')).length, 1);
  assert.equal(service.getState().run.period, '2027-01');
});

test('单号、业务主键存成数值时：与文本写法的同一个号相认，从待确认表原样粘回调整认到同一行', async (t) => {
  const { service, file } = await setup(t).then((context) => ({ ...context, service: context.make() }));
  const inputs = await writeInputs(file);
  inputs[INPUT_KINDS.SOURCE] = await writeBook(file('numeric.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [
    writeoffRow({ 业务主键: 1001, 订单号: 'OTHER' }),                       // 行序靠前、同样能轧平，但不是被关联的那一单
    writeoffRow({ 业务主键: 1002, 订单号: 555 }),                           // 订单号是数值 555
    reverseRow({ 业务主键: 1003, 订单号: 'R1', 关联原单号: '555' })]]]);     // 关联原单号是文本 "555"
  for (const [kind, filePath] of Object.entries(inputs)) assert.equal((await service.importFile({ kind, filePath })).status, 'success');
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  const ran = await service.run();
  assert.deepEqual([ran.run.stats.precise, ran.run.stats.fuzzy, ran.run.stats.missed], [2, 0, 1]);

  await service.exportFile({ targetPath: file('pending.xlsx'), mode: 'pending' });
  const pending = await readBook(file('pending.xlsx'));
  const precise = pending[PENDING_SHEETS.PRECISE];
  assert.deepEqual(column(precise, '业务主键'), [1002, 1003], '数值业务主键仍写成数值');
  assert.deepEqual(column(precise, '关联ID'), ['1002', '1002']);
  // 把 1002 那一行原样粘到调整页并清空两项（取消销账）：认到的必须是 1002，不是别的行。
  const pasted = precise[1].slice(0, WRITEOFF_HEADERS.length);
  pasted[WRITEOFF_HEADERS.indexOf('销账类型')] = null;
  pasted[WRITEOFF_HEADERS.indexOf('关联ID')] = null;
  const adjusted = await service.importAdjustments({ filePath: await writeBook(file('adjust.xlsx'), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [pasted]]]) });
  assert.equal(adjusted.status, 'success', adjusted.message);
  assert.deepEqual([adjusted.summary.cancelled, adjusted.summary.halfPairs], [1, 1]);
  assert.deepEqual(service.listRows({ source: 'run', section: 'writeoff' }).rows.map((row) => String(row[0])), ['1003']);
});

test('分工表的换汇渠道与全量表同一口径：数值渠道认得上，写法不同的同一个数算重复；数组公式、超出列数上限的内容不导入', async (t) => {
  const { make, file } = await setup(t);
  const service = make();
  const inputs = await writeInputs(file);
  const headers = ['序号', '换汇渠道', '现有分工'];
  const assignment = (name, rows, head = headers) => writeBook(file(name), [['Sheet1', head, rows]]);
  // 全量表里的渠道是文本 "123"，分工表里是数值 123：同一个渠道。
  inputs[INPUT_KINDS.SOURCE] = await writeBook(file('numeric-channel.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [
    writeoffRow({ 换汇渠道: '123' }), reverseRow({ 换汇渠道: 123 })]]]);
  inputs[INPUT_KINDS.ASSIGNMENT] = await assignment('numeric.xlsx', [[1, 123, 'Alex'], [2, 'CITI-SG', 'Blake']]);
  for (const [kind, filePath] of Object.entries(inputs)) assert.equal((await service.importFile({ kind, filePath })).status, 'success');
  assert.deepEqual((await service.saveAssignment({ column: '现有分工', value: 'Alex' })).channels, ['123']);
  await service.savePeriod({ period: '2026-12' });
  assert.equal((await service.run()).run.stats.participated, 2);

  const importAssignment = async (...args) => service.importFile({ kind: INPUT_KINDS.ASSIGNMENT, filePath: await assignment(...args) });
  // 数值 123 与文本 "123" 分给两个人：归属有歧义，不导入。
  const duplicated = await importAssignment('dup-numeric.xlsx', [[1, 123, 'Alex'], [2, '123', 'Blake']]);
  assert.equal(duplicated.status, 'rejected');
  assert.match(duplicated.errors[0].message, /换汇渠道「123」与第 2 行重复/);

  // 数组公式起始格在「序号」列，结果铺到换汇渠道、分工列：那两格没有公式标记，只能靠起始格发现。
  const arrayFormula = await importAssignment('array.xlsx', [[{ formula: 'E2:G2', result: 1, shareType: 'array', ref: 'A2:C2' }, 'JPM-US', 'Alex']]);
  assert.equal(arrayFormula.status, 'rejected');
  assert.match(arrayFormula.errors[0].message, /第 1 列含公式，请把整张分工表粘贴为数值后再导入/);

  // 第 201 列还有一个「换汇渠道」：不能略过不看。
  const wideHeader = [...headers];
  wideHeader[200] = '换汇渠道';
  const wideRow = [1, 'JPM-US', 'Alex'];
  wideRow[200] = 'CITI-SG';
  const wide = await importAssignment('wide.xlsx', [wideRow], wideHeader);
  assert.equal(wide.status, 'rejected');
  assert.match(wide.errors[0].message, /分工表最多 200 列，第 201 列还有内容/);

  const reserved = await importAssignment('reserved.xlsx', [[1, '__proto__', 'Alex']]);
  assert.match(reserved.errors[0].message, /换汇渠道名称不能是「__proto__」/);
  // 原分工表与运行结果都还在。
  assert.equal(service.getState().stage, STAGES.PENDING);
});

test('保存设置与作废运行结果一起生效或一起不生效；配置结构不完整时原结果不能调整或确认', async (t) => {
  const { service, make, db, store, file } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.saveConfig({ config: { general: { fuzzy: { dateTolerance: 0 } } } });
  assert.equal((await service.run()).status, 'success');
  const savedConfig = store.get('position_recon_writeoff_config_v1');

  // 作废运行结果失败：设置不写入，返回失败，原结果照旧可用。
  const real = createPositionReconRepository(db);
  const failing = make({ catalog: { ...real, discardRunWith() { throw new Error('模拟主库写入失败'); } } });
  const failed = await failing.saveConfig({ config: { general: { fuzzy: { dateTolerance: null } } } });
  assert.equal(failed.status, 'error');
  assert.equal((await failing.savePeriod({ period: '2027-01' })).status, 'error');
  assert.deepEqual([store.get('position_recon_writeoff_config_v1'), store.get('position_recon_period_v1')], [savedConfig, '2026-12']);
  assert.equal(service.getState().stage, STAGES.PENDING);

  // 存下来的配置缺了一层（不是语法错误）：同样算无效，不补默认值；原结果不再算当前的。
  for (const broken of ['null', '', '{"general":{"fuzzy":0},"channels":{}}']) {
    store.set('position_recon_writeoff_config_v1', broken);
    const state = service.getState();
    assert.match(state.configError, /无法读取|不完整/, broken);
    assert.deepEqual([state.stage, state.run], [STAGES.READY, null], broken);
    assert.equal((await service.run()).status, 'error');
    assert.equal((await service.confirm()).status, 'error');
    assert.equal((await service.importAdjustments({ filePath: file('none.xlsx') })).status, 'error');
  }
  store.set('position_recon_writeoff_config_v1', savedConfig);
  assert.equal(service.getState().stage, STAGES.PENDING);
});

test('确认须是界面上显示的那一份结果：重跑或调整后，拿旧标识确认不通过', async (t) => {
  const { service, file } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  const first = (await service.run()).run.revision;
  assert.match(first, /^[0-9a-f-]{36}$/);
  const adjusted = await service.importAdjustments({ filePath: await writeBook(file('adjust.xlsx'), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [writeoffRow({ 业务主键: 'KA' })]]]) });
  assert.notEqual(adjusted.run.revision, first, '调整换了一份结果文件，标识随之变化');
  const second = (await service.run()).run.revision;
  assert.notEqual(second, adjusted.run.revision);
  for (const stale of [first, adjusted.run.revision, '']) {
    const refused = await service.confirm({ revision: stale });
    assert.equal(refused.status, 'error');
    assert.match(refused.message, /运行结果在打开确认框之后已变化/);
  }
  assert.equal(service.getState().stage, STAGES.PENDING);
  const confirmed = await service.confirm({ revision: second });
  assert.equal(confirmed.status, 'success', confirmed.message);
  assert.equal(confirmed.batch.stats.writtenOff, 4, '确认的是重跑后的结果（调整已随重跑作废）');
});

test('合并单元格一律不采用：分工表会漏掉渠道，调整页会把被盖住的两项当成取消销账', async (t) => {
  const { service, file } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.run();

  // 分工表：Alex 负责两个渠道，把「现有分工」纵向合并了。照读的话第二个渠道的分工是空的，会被排除在运行之外。
  const merged = await service.importFile({ kind: INPUT_KINDS.ASSIGNMENT, filePath: await writeBook(file('merged-assignment.xlsx'),
    [['Sheet1', ['序号', '换汇渠道', '现有分工'], [[1, 'JPM-US', 'Alex'], [2, 'CITI-SG', null]], ['C2:C3']]]) });
  assert.equal(merged.status, 'rejected');
  assert.match(merged.errors[0].message, /有 1 处合并单元格（如 C2:C3）.*请取消合并、逐行填写后再导入/);
  const mergedSource = await service.importFile({ kind: INPUT_KINDS.SOURCE, filePath: await writeBook(file('merged-source.xlsx'),
    [['Sheet1', WRITEOFF_HEADERS, [writeoffRow(), reverseRow({ 换汇渠道: null })], ['D2:D3']]]) });
  assert.equal(mergedSource.status, 'rejected');
  assert.match(mergedSource.errors.at(-1).message, /合并单元格/);

  // 调整页：KA、KB 都要改成「其他 / REF」，把销账类型、关联ID 各自纵向合并。照读的话 KB 两项为空 = 取消销账。
  const typeColumn = String.fromCharCode(65 + WRITEOFF_HEADERS.indexOf('销账类型'));
  const linkColumn = String.fromCharCode(65 + WRITEOFF_HEADERS.indexOf('关联ID'));
  const adjusted = await service.importAdjustments({ filePath: await writeBook(file('merged-adjust.xlsx'), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [
    writeoffRow({ 业务主键: 'KA', 销账类型: '其他', 关联ID: 'REF' }), reverseRow({ 业务主键: 'KB' })],
  [`${typeColumn}2:${typeColumn}3`, `${linkColumn}2:${linkColumn}3`]]]) });
  assert.equal(adjusted.status, 'rejected');
  assert.match(adjusted.errors[0].message, /「调整销账订单」工作表里有 2 处合并单元格/);
  const state = service.getState();
  assert.deepEqual([state.stage, state.run.adjustments, state.run.stats.writtenOff], [STAGES.PENDING, null, 4], '原分工表、原结果都还在');
});

test('分工表数据行在 200 列之外有内容、各分工列都没填时不导入；调整页含空字符不采用', async (t) => {
  const { service, file } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.run();
  const headers = ['序号', '换汇渠道', '现有分工'];
  const wideRow = [1, 'JPM-US', 'Alex'];
  wideRow[200] = '备注';
  const wide = await service.importFile({ kind: INPUT_KINDS.ASSIGNMENT, filePath: await writeBook(file('wide-row.xlsx'), [['Sheet1', headers, [wideRow]]]) });
  assert.equal(wide.status, 'rejected');
  assert.deepEqual([wide.errors[0].row, wide.errors[0].message], [2, '分工表最多 200 列，第 201 列还有内容']);
  const unassigned = await service.importFile({ kind: INPUT_KINDS.ASSIGNMENT, filePath: await writeBook(file('unassigned.xlsx'),
    [['Sheet1', headers, [[1, 'JPM-US', null], [2, 'CITI-SG', null]]]]) });
  assert.equal(unassigned.status, 'rejected');
  assert.match(unassigned.errors[0].message, /各分工列都没有填写内容/);

  // 关联ID 里有空字符（另一套写表程序写出，存成 _x0000_）：SQLite 文本在那里被截断，REF␀1 与 REF␀2 会变成同一个 REF。
  const rows = [writeoffRow({ 业务主键: 'KM', 销账类型: '其他', 关联ID: 'REF\u00001' }), writeoffRow({ 业务主键: 'KM2', 销账类型: '其他', 关联ID: 'REF\u00002' })];
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[...WRITEOFF_HEADERS], ...rows]), PENDING_SHEETS.ADJUST);
  XLSX.writeFile(book, file('nul.xlsx'));
  const withNul = await service.importAdjustments({ filePath: file('nul.xlsx') });
  assert.equal(withNul.status, 'rejected');
  assert.match(withNul.errors[0].message, /关联ID含空字符（U\+0000）/);
});

test('账单日期认不出来的待销账行要说出来；文本时间戳（带时区后缀）按所写的年月日就近取候选', async (t) => {
  const { make, file } = await setup(t);
  const service = make();
  const inputs = await writeInputs(file);
  inputs[INPUT_KINDS.SOURCE] = await writeBook(file('dates.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [
    writeoffRow({ 业务主键: 'K2', 账单日期: '2026-12-01T00:00:00Z' }),
    reverseRow({ 业务主键: 'K3', 账单日期: '2026-12-21T00:00:00Z' }),
    reverseRow({ 业务主键: 'K4', 账单日期: '2026-12-01T08:00:00+08:00' }),
    writeoffRow({ 业务主键: 'K5', 账单日期: '十二月一日', 卖出金额: 7 }),
    writeoffRow({ 业务主键: 'K6', 账单日期: '2026-12-01', 处理结果: '已处理', 卖出金额: 8 })]]]);
  for (const [kind, filePath] of Object.entries(inputs)) assert.equal((await service.importFile({ kind, filePath })).status, 'success');
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  const ran = await service.run();
  assert.deepEqual([ran.run.stats.fuzzy, ran.run.stats.missed, ran.run.stats.undated], [2, 2, 1]);
  assert.match(ran.message, /有 1 行的账单日期无法识别/);
  // K2 配的是同一天的 K4，不是行序靠前、相差 20 天的 K3。
  assert.deepEqual(service.listRows({ source: 'run', section: 'writeoff' }).rows.map((row) => row[0]), ['K2', 'K4']);
});

test('账单修复表可以只有表头（当期没有要修复的账单）；对账单、全量表没有数据行仍不导入', async (t) => {
  const { make, file } = await setup(t);
  const service = make();
  const inputs = await writeInputs(file);
  // 随包模板本身就是只有 27 列表头的修复表。
  inputs[INPUT_KINDS.REPAIR] = path.join(__dirname, '../../../assets/平盘对账数据处理/账单修复表.xlsx');
  for (const [kind, filePath] of Object.entries(inputs)) {
    const result = await service.importFile({ kind, filePath });
    assert.equal(result.status, 'success', `${kind}: ${result.message}`);
    if (kind === INPUT_KINDS.REPAIR) assert.equal(result.rowCount, 0);
  }
  for (const [kind, headers] of [[INPUT_KINDS.STATEMENT, STATEMENT_HEADERS], [INPUT_KINDS.SOURCE, WRITEOFF_HEADERS]]) {
    const empty = await service.importFile({ kind, filePath: await writeBook(file(`empty-${kind}.xlsx`), [['Sheet1', headers, []]]) });
    assert.deepEqual([empty.status, empty.errors[0].message], ['rejected', '文件没有数据行'], kind);
  }
  // 表头不对的修复表照旧不导入。
  assert.equal((await service.importFile({ kind: INPUT_KINDS.REPAIR,
    filePath: await writeBook(file('bad-repair.xlsx'), [['Sheet1', REPAIR_HEADERS.slice(1), []]]) })).status, 'rejected');
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  const ran = await service.run();
  assert.deepEqual([ran.status, ran.run.stats.participated], ['success', 6], ran.message);
});

test('调整的销账类型按原表的订单类型核对；调整后同一个关联ID 下不互抵的要提醒，原样粘回的不标已调整', async (t) => {
  const { service, file } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.run();
  const adjust = async (name, rows) => service.importAdjustments({ filePath: await writeBook(file(name), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, rows]]) });

  // 错字、平盘交易单填了渠道账单才有的类型：整份不接受。调整页里把订单类型改成渠道账单也没用，按原表的算。
  const wrongType = await adjust('wrong-type.xlsx', [writeoffRow({ 业务主键: 'KA', 销账类型: '交易冲对', 关联ID: 'REF' }),
    writeoffRow({ 业务主键: 'KB', 订单类型: '渠道账单', 销账类型: '资金关联销账', 关联ID: 'REF' })]);
  assert.deepEqual([wrongType.status, wrongType.errorCount, wrongType.errors.map((error) => error.row)], ['rejected', 2, [2, 3]]);
  assert.match(wrongType.errors[1].message, /业务主键「KB」：销账类型「资金关联销账」不是「平盘交易单」可用的销账类型（可用：交易对冲、其他）/);
  assert.equal(service.getState().run.adjustments, null);

  // KA、KF1 都是卖 USD 买 EUR（同方向、金额也不等），填成同一组，同时取消各自原来的另一半：
  // 两对各有两行变了（不触发“只动了一对中的一行”），关联ID 也只有两行共用——须另有提醒。
  const sameSide = await adjust('same-side.xlsx', [writeoffRow({ 业务主键: 'KA', 销账类型: '交易对冲', 关联ID: 'REF' }), reverseRow({ 业务主键: 'KB' }),
    writeoffRow({ 业务主键: 'KF1', 销账类型: '交易对冲', 关联ID: 'REF' }), reverseRow({ 业务主键: 'KF2' })]);
  assert.equal(sameSide.status, 'success', sameSide.message);
  assert.deepEqual([sameSide.summary.changed, sameSide.summary.cancelled, sameSide.summary.halfPairs], [2, 2, 0]);
  assert.deepEqual([sameSide.run.stats.sharedLinkIds, sameSide.run.stats.unbalancedLinkIds], [0, 1]);
  assert.match(sameSide.message, /调整后有 1 个关联ID 下只有一行，或两行不是同一渠道、同一订单类型里买卖相反互抵的一对，请核对/);

  // 只留一行的（取消了一对里的一行）同样算；整对原样粘回、另一对没动的都不算，也不标“已调整”。
  const half = await adjust('half.xlsx', [writeoffRow({ 业务主键: 'KA', 销账类型: '交易对冲', 关联ID: 'KA' }),
    reverseRow({ 业务主键: 'KB', 销账类型: '交易对冲', 关联ID: 'KA' }), reverseRow({ 业务主键: 'KF2' })]);
  assert.deepEqual([half.summary.unchanged, half.summary.cancelled, half.summary.halfPairs, half.run.stats.unbalancedLinkIds], [2, 1, 1, 1]);
  const hitColumn = (rows) => rows.map((row) => [row[0], row.at(-1)]);
  assert.deepEqual(hitColumn(service.listRows({ source: 'run', section: 'writeoff' }).rows), [['KA', '精准命中'], ['KB', '精准命中'], ['KF1', '模糊命中']]);

  // 人工把两行真正互抵的（KM 卖 USD 7 买 EUR 92 不与任何行互抵；KA ↔ KB 互抵）重新编组：互抵的不提醒，不互抵的提醒。
  const regroup = await adjust('regroup.xlsx', [writeoffRow({ 业务主键: 'KA', 销账类型: '其他', 关联ID: 'NEW' }),
    reverseRow({ 业务主键: 'KB', 销账类型: '其他', 关联ID: 'NEW' })]);
  assert.deepEqual([regroup.summary.changed, regroup.run.stats.unbalancedLinkIds], [2, 0]);
  assert.deepEqual(hitColumn(service.listRows({ source: 'run', section: 'writeoff' }).rows).slice(0, 2), [['KA', '精准命中（已调整）'], ['KB', '精准命中（已调整）']]);
  const confirmed = await service.confirm({ revision: service.getState().run.revision });
  assert.equal(confirmed.status, 'success', confirmed.message);
  assert.equal(confirmed.batch.stats.unbalancedLinkIds, 0);
});

test('调整内容粘贴到 24 列之外时不当成空调整（否则会清空此前读入的调整）；调整页的业务主键、销账类型、关联ID 列预设为文本', async (t) => {
  const { service, file } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  await service.run();
  const first = await service.importAdjustments({ filePath: await writeBook(file('first.xlsx'), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [
    writeoffRow({ 业务主键: 'KM', 销账类型: '其他', 关联ID: 'M-1' }), reverseRow({ 业务主键: 'KM2', 销账类型: '其他', 关联ID: 'M-1' })]]]) });
  assert.deepEqual([first.status, first.run.stats.writtenOff], ['success', 6]);

  // 起始列选错：整行内容落在第 25 列起。
  const shifted = [...new Array(WRITEOFF_HEADERS.length).fill(null), ...writeoffRow({ 业务主键: 'KM' })];
  const offset = await service.importAdjustments({ filePath: await writeBook(file('offset.xlsx'), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [shifted]]]) });
  assert.equal(offset.status, 'rejected');
  assert.deepEqual([offset.errors[0].row, offset.errors[0].message], [2, '这一行的内容都在第 24 列之后、前 24 列是空的，请从 A 列开始粘贴整行']);
  const state = service.getState();
  assert.deepEqual([state.run.adjustments.rows, state.run.stats.writtenOff], [2, 6], '此前读入的调整还在');
  // 从精准 / 模糊页整行复制会带上后面 6 列辅助信息：照常接受。
  const withAux = await service.importAdjustments({ filePath: await writeBook(file('aux.xlsx'), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [
    [...writeoffRow({ 业务主键: 'KM', 销账类型: '其他', 关联ID: 'M-2' }), '模糊命中', '', 1, '', '', 0]]]]) });
  assert.equal(withAux.status, 'success', withAux.message);

  // 空白格手工填单号时不让 Excel 当成数字（00123 → 123 会认到另一行）：这三列整列是文本格式，其余列不动。
  const pendingPath = file('pending.xlsx');
  assert.equal((await service.exportFile({ targetPath: pendingPath, mode: 'pending' })).status, 'success');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(pendingPath);
  const sheet = workbook.getWorksheet(PENDING_SHEETS.ADJUST);
  const textColumns = WRITEOFF_HEADERS.map((header, index) => (sheet.getColumn(index + 1).numFmt === '@' ? header : null)).filter(Boolean);
  assert.deepEqual(textColumns, ['业务主键', '销账类型', '关联ID']);
  assert.equal(sheet.getCell('A2').numFmt, '@', '还没填的格子也带着文本格式');
  assert.equal(sheet.getRow(1).getCell(1).value, '业务主键');
});

test('订单类型都是空的两行填成一组要提醒；数据行错贴到表头行右边不当成空调整，一起复制过来的辅助表头照常接受', async (t) => {
  const { make, file } = await setup(t);
  const service = make();
  const inputs = await writeInputs(file);
  inputs[INPUT_KINDS.SOURCE] = await writeBook(file('untyped.xlsx'), [['Sheet1', WRITEOFF_HEADERS, [
    writeoffRow({ 业务主键: 'K1', 订单类型: null }), reverseRow({ 业务主键: 'K2', 订单类型: ' ' }),
    writeoffRow({ 业务主键: 'K3', 订单类型: '手工单' }), reverseRow({ 业务主键: 'K4', 订单类型: '手工单' })]]]);
  for (const [kind, filePath] of Object.entries(inputs)) assert.equal((await service.importFile({ kind, filePath })).status, 'success');
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  assert.equal((await service.run()).run.stats.writtenOff, 0);
  const adjust = async (name, rows, headers = WRITEOFF_HEADERS) => service.importAdjustments({ filePath: await writeBook(file(name), [[PENDING_SHEETS.ADJUST, headers, rows]]) });
  const set = (key, linkId) => writeoffRow({ 业务主键: key, 销账类型: '其他', 关联ID: linkId });
  // 两行金额互抵，但订单类型是空的：不能证明是同一订单类型。相同且非空的其他订单类型不提醒。
  const untyped = await adjust('untyped-adjust.xlsx', [set('K1', 'FIX'), set('K2', 'FIX'), set('K3', 'OTHER'), set('K4', 'OTHER')]);
  assert.deepEqual([untyped.status, untyped.summary.added, untyped.run.stats.unbalancedLinkIds], ['success', 4, 1]);

  // 唯一一条调整从 Y1 起粘贴（落在表头行右边）：不能读成“没有调整”把上面的四行清掉。
  const strayHeader = [...WRITEOFF_HEADERS, ...set('K1', 'NEW')];
  const stray = await adjust('stray-header.xlsx', [], strayHeader);
  assert.equal(stray.status, 'rejected');
  assert.deepEqual([stray.errors[0].row, stray.errors[0].message], [1, '表头行第 25 列有内容，请确认数据是从 A 列、第 2 行起粘贴的']);
  assert.equal(service.getState().run.adjustments.rows, 4);
  // 连同 6 个辅助表头一起复制过来的表头行照常接受；辅助表头换了位置的不接受。
  const withAux = await adjust('aux-header.xlsx', [set('K1', 'FIX'), set('K2', 'FIX')], [...WRITEOFF_HEADERS, ...PENDING_AUX_HEADERS]);
  assert.deepEqual([withAux.status, withAux.summary.rows], ['success', 2]);
  assert.equal((await adjust('aux-shifted.xlsx', [], [...WRITEOFF_HEADERS, null, ...PENDING_AUX_HEADERS])).status, 'rejected');
});

test('回导的待确认表要说清是不是当前这次运行导出的：换配置重跑后误选上一次的文件、文件里没有标识都提示；同一次运行里多次回导不受影响', async (t) => {
  const { service, file } = await prepared(t);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.savePeriod({ period: '2026-12' });
  const exportPending = async (name) => {
    assert.equal((await service.exportFile({ targetPath: file(name), mode: 'pending' })).status, 'success');
    return file(name);
  };
  // 在导出的待确认表里填一行调整（整行从精准页复制，含辅助列），其余工作表不动。
  const fill = async (source, name) => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(source);
    const adjust = workbook.getWorksheet(PENDING_SHEETS.ADJUST);
    workbook.getWorksheet(PENDING_SHEETS.PRECISE).getRow(2).eachCell((cell, index) => { adjust.getRow(2).getCell(index).value = cell.value; });
    await workbook.xlsx.writeFile(file(name));
    return file(name);
  };
  await service.run();
  const first = await fill(await exportPending('first.xlsx'), 'first-filled.xlsx');
  for (let turn = 0; turn < 2; turn += 1) {
    const same = await service.importAdjustments({ filePath: first });
    assert.equal(same.status, 'success', same.message);
    assert.deepEqual([same.run.adjustments.source, /另一次运行|没有运行标识/.test(same.message)], ['same', false]);
  }
  // 回导之后再导出的待确认表仍是同一次运行的。
  assert.equal((await service.importAdjustments({ filePath: await fill(await exportPending('again.xlsx'), 'again-filled.xlsx') })).summary.source, 'same');

  await service.run();
  const other = await service.importAdjustments({ filePath: first });
  assert.equal(other.status, 'success', other.message);
  assert.deepEqual(service.getState().run.adjustFile, { fileName: 'first-filled.xlsx', source: 'other', rows: 1, replacedRows: 0 });
  assert.match(other.message, /这份文件是另一次运行导出的，不是当前这份结果的，请核对是否选错了文件/);
  const handmade = await service.importAdjustments({ filePath: await writeBook(file('handmade.xlsx'), [[PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS,
    [writeoffRow({ 业务主键: 'KM', 销账类型: '其他', 关联ID: 'M' })]]]) });
  assert.equal(handmade.run.adjustments.source, 'unknown');
  assert.match(handmade.message, /文件里没有运行标识/);

  // 另一次运行导出的、里面没有调整的待确认表：同样清空此前的调整，来源也要说明并留下记录。
  const empty = await service.importAdjustments({ filePath: file('first.xlsx') });
  assert.equal(empty.status, 'success', empty.message);
  assert.match(empty.message, /已清空此前读入的 1 行调整，恢复为自动配对的结果.*这份文件是另一次运行导出的/);
  assert.equal(empty.run.adjustments, null);
  assert.deepEqual(service.getState().run.adjustFile, { fileName: 'first.xlsx', source: 'other', rows: 0, replacedRows: 1 });
  // 重新运行后不再带着上一份结果的回导记录。
  await service.run();
  assert.equal(service.getState().run.adjustFile, null);
});

test('先后确认两套分工的批次，再切回第一套：主面板找回与当前输入、设置相同的那一批', async (t) => {
  const { service } = await prepared(t);
  await service.savePeriod({ period: '2026-12' });
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  await service.run();
  assert.equal((await service.confirm()).batch.batchNo, '2026-12v1');
  await service.saveAssignment({ column: '现有分工', value: 'Blake' });
  assert.equal(service.getState().stage, STAGES.READY);
  await service.run();
  assert.equal((await service.confirm()).batch.batchNo, '2026-12v2');
  assert.deepEqual([service.getState().stage, service.getState().latestBatch.batchNo], [STAGES.CONFIRMED, '2026-12v2']);
  await service.saveAssignment({ column: '现有分工', value: 'Alex' });
  const state = service.getState();
  assert.deepEqual([state.stage, state.latestBatch.batchNo, state.latestBatch.channels], [STAGES.CONFIRMED, '2026-12v1', ['JPM-US']]);
  assert.equal(service.resolveExport().defaultFileName, '平盘订单销账表_2026-12v1.xlsx');
  // 没有相同的批次时回到可运行，不指向任何批次导出。
  await service.savePeriod({ period: '2027-01' });
  assert.equal(service.getState().stage, STAGES.READY);
  assert.equal(service.resolveExport().status, 'error');
});
