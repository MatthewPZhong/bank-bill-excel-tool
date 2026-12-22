'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const { ensurePositionReconSupport } = require('../../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../../src/backend/database/position-recon-repository');
const { createPositionReconService, STAGES } = require('../../../src/main-process/position-recon/service');
const {
  WRITEOFF_HEADERS, STATEMENT_HEADERS, REPAIR_HEADERS, MATCHING_EXTRA_HEADERS, PENDING_SHEETS, PENDING_AUX_HEADERS, INPUT_KINDS
} = require('../../../src/backend/position-recon/definitions');

// 合成数据：渠道、单号、金额均为虚构。JPM-US 归 Alex，CITI-SG 归 Blake。
async function writeBook(filePath, sheets) {
  const workbook = new ExcelJS.Workbook();
  for (const [name, headers, rows] of sheets) {
    const sheet = workbook.addWorksheet(name);
    sheet.addRow(headers);
    for (const row of rows) sheet.addRow(row);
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
  assert.deepEqual(pending[PENDING_SHEETS.ADJUST], [[...WRITEOFF_HEADERS]]);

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
    .map((row) => row.name), ['position_recon_batches', 'position_recon_inputs', 'position_recon_runs', 'position_recon_versions']);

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
  assert.deepEqual(column(matching, '结果确认状态'), ['已确认', '已确认', '已确认', '已确认', '未确认']);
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
