'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');

const { ensureOfflineAllocationSupport } = require('../../../../src/backend/database/migrations');
const { createOfflineAllocationStore } = require('../../../../src/backend/database/offline-allocation-repository');
const { FileValidationError } = require('../../../../src/backend/file-service/common');
const { loadCurrencyMappings } = require('../../../../src/backend/file-service');
const { extractHeaders, readRowsWithMetadata } = require('../../../../src/backend/file-service/readers');
const { OUTPUT_HEADERS } = require('../../../../src/backend/offline-allocation/definitions');
const { createOfflineAllocationService } = require('../../../../src/main-process/offline-allocation/service');

const CURRENCY_TABLE = path.join(__dirname, '../../../../assets/币种映射表.xlsx');
const SCB_HEADERS = ['Value Date', 'Reference', 'From Account', 'To Account', 'Amount', 'CCY', 'Narrative'];
const DB_HEADERS = ['Booking Date', 'Payer', 'Payee', 'Debit', 'Credit', 'Currency'];
const SCB_ROWS = [
  SCB_HEADERS,
  ['18/12/2026', '000101', '0012345678', '0098765432', '1,000.50', 'USD', 'OUT'],
  ['18/12/2026', '000102', '0012345678', '0011112222', '250.00', 'USD', 'OUT']
];
const DB_ROWS = [DB_HEADERS, ['2026-12-17', '700100', '700200', '', '300.25', 'EUR']];

// 与 main.js matchFileToTemplate 同一口径：逐个模板试读，表头对不上的跳过。
function matchTemplates(filePath, templates) {
  return templates.filter((template) => {
    try {
      readRowsWithMetadata(filePath, template.headers, { onlyTargetSheet: true, exactIsoDates: true });
      return true;
    } catch (error) {
      if (error instanceof FileValidationError && error.message.includes('表头')) return false;
      throw error;
    }
  });
}

function setup(t, { clock = { value: new Date(2026, 11, 18, 9, 30, 0) }, ...options } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-allocation-service-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  ensureOfflineAllocationSupport(db);
  ensureOfflineAllocationSupport(db);
  const logs = [];
  const store = createOfflineAllocationStore(() => db);
  const service = createOfflineAllocationService({
    userDataRoot: path.join(directory, 'userData'),
    store,
    matchTemplates,
    extractTemplateHeaders: (filePath) => extractHeaders(filePath, { exactIsoDates: true }),
    loadCurrencyMappings: () => loadCurrencyMappings(CURRENCY_TABLE),
    log: (entry) => logs.push(entry),
    now: () => clock.value,
    ...options
  });
  const file = (name, rows) => {
    const filePath = path.join(directory, name);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    XLSX.writeFile(workbook, filePath);
    return filePath;
  };
  const list = (name) => {
    try { return fs.readdirSync(path.join(directory, 'userData', 'offline-allocation', name)); } catch (_error) { return []; }
  };
  return { clock, db, directory, file, list, logs, service, store };
}

const column = (field, ...sources) => ({ field, mode: sources.length > 1 ? 'logic' : 'column', sources, value: '' });
const PAYMENT = { field: 'payment_method', mode: 'option', sources: [], value: '线下' };
const SCB_MAPPINGS = [
  PAYMENT, column('channel_serial_no', 'Reference'), column('trade_time', 'Value Date'), column('payer_account', 'From Account'),
  column('payee_account', 'To Account'), column('payment_amount', 'Amount'), column('payment_currency', 'CCY'),
  column('receipt_amount', 'Amount'), column('receipt_currency', 'CCY'), column('business_date', 'Value Date')
];
const DB_MAPPINGS = [
  { ...PAYMENT, value: '线上' }, column('trade_time', 'Booking Date'), column('payer_account', 'Payer'), column('payee_account', 'Payee'),
  column('payment_amount', 'Credit', 'Debit'), column('payment_currency', 'Currency'), column('receipt_amount', 'Credit', 'Debit'),
  column('receipt_currency', 'Currency')
];

function createTemplate(context, name, rows, mappings, extra = {}) {
  const prepared = context.service.prepareTemplateImport({ filePath: context.file(`${name} template.xlsx`, [rows[0]]) });
  assert.equal(prepared.status, 'success', prepared.message);
  const created = context.service.commitTemplateImport({ importToken: prepared.importToken, name });
  assert.equal(created.status, 'success', created.message);
  const saved = context.service.saveMappings({
    templateId: created.templateId, mappings, rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto', ...extra
  });
  assert.equal(saved.status, 'success', saved.message);
  return created.templateId;
}

async function importFiles(context, filePaths) {
  const prepared = await context.service.prepareImport({ filePaths });
  assert.equal(prepared.status, 'success', [prepared.message, ...(prepared.detailLines || [])].join('\n'));
  const committed = await context.service.commitImport({ importToken: prepared.importToken });
  assert.equal(committed.status, 'success', committed.message);
  return { prepared, committed };
}

const sheetRows = (filePath) => {
  const workbook = XLSX.readFile(filePath);
  return XLSX.utils.sheet_to_json(workbook.Sheets.Sheet1, { header: 1, defval: '' });
};

test('两种表头的账单合成一份：行数与金额合计一致，导出 20 列，金额为数值、账号为文本', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  createTemplate(context, 'DB DE', DB_ROWS, DB_MAPPINGS);
  const { prepared, committed } = await importFiles(context, [context.file('scb.xlsx', SCB_ROWS), context.file('db.xlsx', DB_ROWS)]);
  assert.deepEqual(prepared.files.map(({ fileName, templateName, rowCount }) => [fileName, templateName, rowCount]), [['scb.xlsx', 'SCB SG', 2], ['db.xlsx', 'DB DE', 1]]);
  assert.equal(committed.state.lastBatch.rowCount, 3);

  assert.equal(context.service.resolveResultExport().defaultFileName, '线下调拨单_20261218.xlsx');
  const targetPath = path.join(context.directory, 'out.xlsx');
  assert.equal((await context.service.exportResult({ targetPath })).status, 'success');
  const [header, ...rows] = sheetRows(targetPath);
  assert.deepEqual(header, [...OUTPUT_HEADERS]);
  assert.deepEqual(rows[0].slice(0, 9), ['线下', '000101', '2026-12-18', '0012345678', '0098765432', 1000.5, 'USD', 1000.5, 'USD']);
  assert.deepEqual(rows.map((row) => row[0]), ['线下', '线下', '线上']);
  assert.equal(rows.reduce((total, row) => total + row[5], 0), 1550.75);
  assert.deepEqual(context.list('staging'), []);
  assert.equal(context.list('source-files').length, 2);
});

test('有阻断问题时整批不落库、不留文件，提示带文件名与行号', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const good = context.file('good.xlsx', SCB_ROWS);
  const bad = context.file('bad.xlsx', [SCB_HEADERS, ['31/02/2026', '1', '1', '2', 'n/a', 'USD', '']]);
  const unknown = context.file('unknown.xlsx', [['A', 'B'], ['1', '2']]);
  const result = await context.service.prepareImport({ filePaths: [good, bad, unknown] });
  assert.equal(result.status, 'failed');
  assert.ok(result.detailLines.some((line) => /^bad\.xlsx：第 2 行「交易时间」认不出日期/.test(line)));
  assert.ok(result.detailLines.some((line) => /^bad\.xlsx：第 2 行「付款金额」不是有效金额/.test(line)));
  assert.ok(result.detailLines.some((line) => /^unknown\.xlsx：没有匹配的模板/.test(line)));
  assert.equal(context.store.getOverview().rowCount, 0);
  assert.deepEqual([context.list('staging'), context.list('source-files')], [[], []]);
  assert.ok(!JSON.stringify(context.logs).includes('n/a'));
});

test('同内容再次导入：先告知要替换哪份，确认后只留最新一份；改名也算同一份', async (t) => {
  const context = setup(t);
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const first = context.file('scb.xlsx', SCB_ROWS);
  await importFiles(context, [first]);
  const copy = path.join(context.directory, 'renamed.xlsx');
  fs.copyFileSync(first, copy);
  context.service.saveMappings({
    templateId, mappings: [...SCB_MAPPINGS, column('remark', 'Narrative')], rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto'
  });
  context.clock.value = new Date(2026, 11, 19, 8, 0, 0);
  const prepared = await context.service.prepareImport({ filePaths: [copy] });
  assert.deepEqual(prepared.replacing, [{ fileName: 'scb.xlsx', importedAt: '2026-12-18 09:30:00', rowCount: 2, newRowCount: 2 }]);
  const committed = await context.service.commitImport({ importToken: prepared.importToken });
  assert.equal(committed.replacedRowCount, 2);
  const { total, rows } = context.service.listRows({});
  assert.equal(total, 2);
  assert.deepEqual(rows.map((row) => [row.fileName, row.values[13]]), [['renamed.xlsx', 'OUT'], ['renamed.xlsx', 'OUT']]);
  assert.equal(context.list('source-files').length, 1);
});

test('不同文件生成完全相同的行：照常生成并提示行数；同批选了两份相同内容则拒绝', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  await importFiles(context, [context.file('a.xlsx', SCB_ROWS)]);
  const overlap = context.file('b.xlsx', [SCB_HEADERS, SCB_ROWS[1], ['18/12/2026', '000999', '1', '2', '5', 'USD', '']]);
  const { prepared } = await importFiles(context, [overlap]);
  assert.deepEqual(prepared.files[0].notices, ['有 1 行与「a.xlsx」（2026-12-18 09:30:00 导入）生成的调拨单完全相同，请核对是否重复']);
  assert.equal(context.service.listRows({}).total, 4);

  const twin = path.join(context.directory, 'twin.xlsx');
  fs.copyFileSync(overlap, twin);
  const refused = await context.service.prepareImport({ filePaths: [overlap, twin] });
  assert.deepEqual(refused.detailLines, ['twin.xlsx：与「b.xlsx」内容完全相同，请只选一份']);
});

test('预检之后模板有改动、已取消或已提交过：提交被拒绝，不写入', async (t) => {
  const context = setup(t);
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const filePath = context.file('scb.xlsx', SCB_ROWS);
  const stale = await context.service.prepareImport({ filePaths: [filePath] });
  context.service.renameTemplate({ templateId, name: 'SCB' });
  assert.equal((await context.service.commitImport({ importToken: stale.importToken })).code, 'state-changed');
  const cancelled = await context.service.prepareImport({ filePaths: [filePath] });
  context.service.discardImport(cancelled.importToken);
  assert.equal((await context.service.commitImport({ importToken: cancelled.importToken })).code, 'expired');
  assert.equal(context.store.getOverview().rowCount, 0);
  const { prepared } = await importFiles(context, [filePath]);
  assert.equal((await context.service.commitImport({ importToken: prepared.importToken })).code, 'expired');
  assert.deepEqual(context.list('staging'), []);
});

test('数据管理：按日期与文字查询；查看、另存为给回原文件；删除连同调拨单行，导出随之不可用', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const original = context.file('scb.xlsx', SCB_ROWS);
  await importFiles(context, [original]);
  assert.equal(context.service.listRows({ date: '2026-12-18', query: '000102' }).total, 1);
  assert.equal(context.service.listRows({ date: '2026-12-17' }).total, 0);
  assert.equal(context.service.listRows({ query: '%' }).total, 0);
  assert.equal(context.service.listRows({ date: '2026-02-31' }).code, 'invalid-date');

  const { files: [file], revision } = context.service.listSourceFiles({ query: 'scb' });
  assert.deepEqual([file.fileName, file.templateName, file.rowCount, file.importedAt], ['scb.xlsx', 'SCB SG', 2, '2026-12-18 09:30:00']);
  const preview = await context.service.previewSourceFile({ fileId: file.id });
  assert.deepEqual([preview.columns[0], preview.rows.length, preview.rows[1][0]], ['A', 3, '18/12/2026']);
  const copyPath = path.join(context.directory, 'copy.xlsx');
  assert.equal((await context.service.saveSourceFile({ fileId: file.id, targetPath: copyPath })).status, 'success');
  assert.deepEqual(fs.readFileSync(copyPath), fs.readFileSync(original));

  assert.equal((await context.service.exportData({ section: 'files', targetPath: copyPath })).status, 'failed');
  assert.equal(context.service.resolveDataExport({ section: 'rows', date: '' }).defaultFileName, '线下调拨单_全部_20261218.xlsx');
  const deleted = await context.service.deleteSourceFile({ fileId: file.id, revision });
  assert.deepEqual([deleted.rowCount, deleted.state.rowCount, deleted.state.lastBatch], [2, 0, null]);
  assert.deepEqual(context.list('source-files'), []);
  assert.equal(context.service.resolveResultExport().status, 'failed');
});

// v3.2.37 数据管理【删除】：12 月 17 日导入 db.xlsx（1 行），12 月 18 日导入 scb.xlsx（2 行）与 scb-2.xlsx（1 行）。
async function threeBills(t) {
  const context = setup(t, { clock: { value: new Date(2026, 11, 17, 9, 0, 0) } });
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  createTemplate(context, 'DB', DB_ROWS, DB_MAPPINGS);
  await importFiles(context, [context.file('db.xlsx', DB_ROWS)]);
  context.clock.value = new Date(2026, 11, 18, 9, 30, 0);
  await importFiles(context, [
    context.file('scb.xlsx', SCB_ROWS), context.file('scb-2.xlsx', [SCB_HEADERS, ['18/12/2026', '000201', '0012345678', '0011112222', '9.00', 'USD', 'OUT']])
  ]);
  return context;
}
const billCounts = ({ service }) => Object.fromEntries(service.listSourceFiles({}).files.map((file) => [file.fileName, file.rowCount]));
function deleteListed({ service }, section, { date = '', query = '', ...patch } = {}) {
  const listed = (section === 'rows' ? service.listRows : service.listSourceFiles)({ date, query, limit: 1 });
  return service.deleteData({ section, date, query, expectedCount: listed.total, revision: listed.revision, ...patch });
}

test('数据管理【删除】调拨单：按日期、查询条件或两者同时；原始账单保留，记的行数改成剩下的', async (t) => {
  const cases = [
    [{ date: '2026-12-18' }, 3, { 'db.xlsx': 1, 'scb.xlsx': 0, 'scb-2.xlsx': 0 }],
    [{ query: '000102' }, 1, { 'db.xlsx': 1, 'scb.xlsx': 1, 'scb-2.xlsx': 1 }],
    [{ date: '2026-12-18', query: 'scb.xlsx' }, 2, { 'db.xlsx': 1, 'scb.xlsx': 0, 'scb-2.xlsx': 1 }],
    [{}, 4, { 'db.xlsx': 0, 'scb.xlsx': 0, 'scb-2.xlsx': 0 }]
  ];
  for (const [filter, rowCount, counts] of cases) {
    const context = await threeBills(t);
    const deleted = await deleteListed(context, 'rows', filter);
    assert.deepEqual([deleted.status, deleted.rowCount, deleted.fileCount, deleted.state.rowCount], ['success', rowCount, 0, 4 - rowCount], JSON.stringify(filter));
    assert.deepEqual(billCounts(context), counts);
    assert.equal(context.list('source-files').length, 3);
  }
  // 删掉之后重新导入同一份账单，按替换处理，行数照实写。
  const context = await threeBills(t);
  await deleteListed(context, 'rows', { query: '000102' });
  const { prepared } = await importFiles(context, [context.file('scb.xlsx', SCB_ROWS)]);
  assert.deepEqual(prepared.replacing.map(({ rowCount, newRowCount }) => [rowCount, newRowCount]), [[1, 2]]);
  assert.equal(billCounts(context)['scb.xlsx'], 2);
});

test('数据管理【删除】原始账单：连同生成的调拨单行，存档一起清掉；列表给出连带行数；清不掉的说明还剩几个', async (t) => {
  const context = await threeBills(t);
  const listed = context.service.listSourceFiles({ date: '2026-12-18', limit: 1 });
  assert.deepEqual([listed.total, listed.files.length, listed.rowTotal], [2, 1, 3]);
  const deleted = await deleteListed(context, 'files', { date: '2026-12-18', query: 'SCB SG' });
  assert.deepEqual([deleted.fileCount, deleted.rowCount, deleted.remainingFiles, deleted.state.lastBatch], [2, 3, 0, null]);
  assert.deepEqual([billCounts(context), context.list('source-files').length, context.service.listRows({}).total], [{ 'db.xlsx': 1 }, 1, 1]);

  const { rm } = fs.promises;
  t.mock.method(fs.promises, 'rm', (target, options) => (
    String(target).includes('source-files') ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : rm(target, options)
  ));
  const busy = await deleteListed(context, 'files');
  assert.deepEqual([busy.status, busy.remainingFiles, busy.state.fileCount], ['success', 1, 0]);
});

test('数据管理【删除】：列表过期、条数对不上、请求缺内容时都不删；中途出错整体回滚；日志不写查询内容', async (t) => {
  const context = await threeBills(t);
  const snapshot = () => JSON.stringify([context.service.listRows({}), context.service.listSourceFiles({}), context.list('source-files')]);
  const before = snapshot();
  const { revision } = context.service.listRows({});
  for (const section of ['rows', 'files']) {
    assert.equal((await deleteListed(context, section, { revision: revision - 1 })).code, 'state-changed');
    assert.equal((await deleteListed(context, section, { expectedCount: 2 })).code, 'state-changed');
    // 缺日期、缺查询词不能当成“全部”。
    const request = { section, date: '', query: '', expectedCount: section === 'rows' ? 4 : 3, revision };
    for (const key of Object.keys(request)) {
      const { [key]: _omitted, ...rest } = request;
      assert.equal((await context.service.deleteData(rest)).status, 'failed', key);
    }
    assert.equal((await context.service.deleteData({ ...request, date: '2026-02-31' })).code, 'invalid-date');
  }
  context.db.exec("CREATE TRIGGER stop_delete BEFORE DELETE ON offline_allocation_source_files WHEN OLD.file_name = 'scb-2.xlsx' BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  assert.match((await deleteListed(context, 'files')).message, /删除原始账单失败：blocked/);
  context.db.exec('DROP TRIGGER stop_delete');
  assert.equal(snapshot(), before);

  context.logs.length = 0;
  await deleteListed(context, 'rows', { date: '2026-12-18', query: '0011112222' });
  assert.deepEqual(context.logs.map((entry) => entry.details), [['范围：2026-12-18，按查询条件', '调拨单行数：2']]);
});

test('同一行与多份旧账单重复时列出全部来源；开始读新文件后，上一次没确认的那份不能再提交', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const bill = (name, amount) => context.file(name, [SCB_HEADERS, ['18/12/2026', '1', '1', '2', amount, 'USD', '']]);
  await importFiles(context, [bill('a.xlsx', 5)]);
  await importFiles(context, [bill('b.xlsx', '5.00')]);
  const third = await context.service.prepareImport({ filePaths: [bill('c.xlsx', '5.0')] });
  assert.deepEqual(third.files[0].notices, ['a.xlsx', 'b.xlsx'].map((name) => `有 1 行与「${name}」（2026-12-18 09:30:00 导入）生成的调拨单完全相同，请核对是否重复`));
  assert.equal((await context.service.prepareImport({ filePaths: [bill('bad.xlsx', 'x')] })).status, 'failed');
  assert.equal((await context.service.commitImport({ importToken: third.importToken })).code, 'expired');
  assert.deepEqual(context.list('staging'), []);
});

test('同名但内容不同的旧账单各列一条；同批两份互相重复也提示', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const bill = (name, amount) => context.file(name, [SCB_HEADERS, ['18/12/2026', '1', '1', '2', amount, 'USD', '']]);
  await importFiles(context, [bill('report.xlsx', 5)]);
  context.clock.value = new Date(2026, 11, 18, 10, 0, 0);
  await importFiles(context, [bill('report.xlsx', '5.00')]);
  const { files } = await context.service.prepareImport({ filePaths: [bill('report.xlsx', '5.0'), bill('c.xlsx', '5.000')] });
  const line = (name) => `有 1 行与「report.xlsx」${name}生成的调拨单完全相同，请核对是否重复`;
  const saved = [line('（2026-12-18 09:30:00 导入）'), line('（2026-12-18 10:00:00 导入）')];
  assert.deepEqual(files.map((file) => file.notices), [saved, [...saved, line('')]]);
});

test('先开始、后读完的预检不能顶替新的选择；选的文件数超限时，上一次没确认的那份也作废', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const good = context.file('good.xlsx', SCB_ROWS);
  const bad = context.file('bad.xlsx', [SCB_HEADERS, ['18/12/2026', '1', '1', '2', 'x', 'USD', '']]);
  const [early, late] = await Promise.all([context.service.prepareImport({ filePaths: [good] }), context.service.prepareImport({ filePaths: [bad] })]);
  assert.deepEqual([early.code, late.status], ['expired', 'failed']);
  const prepared = await context.service.prepareImport({ filePaths: [good] });
  assert.match((await context.service.prepareImport({ filePaths: Array(101).fill(good) })).message, /最多导入 100 个文件/);
  assert.equal((await context.service.commitImport({ importToken: prepared.importToken })).code, 'expired');
  assert.deepEqual(context.list('source-files'), []);
});

test('改了过滤条件后重新导入：确认前就告知这次的行数，包括变成 0 行', async (t) => {
  const context = setup(t);
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const original = context.file('a.xlsx', SCB_ROWS);
  await importFiles(context, [original]);
  const rowFilter = { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Narrative', op: '等于', value: 'IN' }] }] };
  context.service.saveMappings({ templateId, mappings: SCB_MAPPINGS, rowFilter, dateFormat: 'auto' });
  const other = context.file('b.xlsx', [SCB_HEADERS, ['18/12/2026', '9', '1', '2', '5', 'USD', 'IN']]);
  const { replacing } = await context.service.prepareImport({ filePaths: [original, other] });
  assert.deepEqual(replacing.map(({ fileName, rowCount, newRowCount }) => [fileName, rowCount, newRowCount]), [['a.xlsx', 2, 0]]);
});

test('固定金额可以带币种代码，写出的是数字；认不出的照旧不能保存', async (t) => {
  const context = setup(t);
  const amount = (value) => SCB_MAPPINGS.map((mapping) => (mapping.field === 'payment_amount' ? { ...mapping, mode: 'fixed', sources: [], value } : mapping));
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, amount('USD 100'));
  await importFiles(context, [context.file('scb.xlsx', SCB_ROWS)]);
  const index = OUTPUT_HEADERS.indexOf('付款金额');
  assert.deepEqual(context.store.listRowsForExport({}).map((row) => (row.values || row)[index]), ['100', '100']);
  const rejected = context.service.saveMappings({ templateId, mappings: amount('FEE 100'), rowFilter: {}, dateFormat: 'auto' });
  assert.match(rejected.message, /「付款金额」的固定值不是有效金额：FEE 100/);
});

test('问题很多时明细有上限，总数照实写', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS.filter((mapping) => mapping.field !== 'receipt_amount'));
  const rows = Array.from({ length: 120 }, (_unused, index) => ['18/12/2026', String(index), '1', '2', 'invalid', 'USD', '']);
  const result = await context.service.prepareImport({ filePaths: [context.file('bad.xlsx', [SCB_HEADERS, ...rows])] });
  assert.equal(result.detailLines.filter((line) => line.includes('不是有效金额')).length, 50);
  assert.ok(result.detailLines.includes('……共 120 处，这里列出前 50 处'));
  assert.ok(context.logs.some((entry) => (entry.details || []).includes('问题数：120')));
});

test('其余字段都用固定值的模板可以生成', async (t) => {
  const context = setup(t);
  const fixed = (field, value) => ({ field, mode: 'fixed', sources: [], value });
  createTemplate(context, 'SCB SG', SCB_ROWS, [
    PAYMENT, fixed('trade_time', '2026-12-18'), fixed('payer_account', '001'), fixed('payee_account', '002'), fixed('payment_amount', '5'),
    fixed('payment_currency', 'USD'), fixed('receipt_amount', '5'), fixed('receipt_currency', 'USD')
  ]);
  const { committed } = await importFiles(context, [context.file('scb.xlsx', SCB_ROWS)]);
  assert.equal(committed.rowCount, 2);
});

test('预检之后暂存的账单被改过：拒绝保存，之前导入的原件与调拨单不变', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const original = context.file('scb.xlsx', SCB_ROWS);
  await importFiles(context, [original]);
  const prepared = await context.service.prepareImport({ filePaths: [original] });
  const root = path.join(context.directory, 'userData', 'offline-allocation');
  fs.appendFileSync(path.join(root, 'staging', context.list('staging')[0]), 'x');
  assert.equal((await context.service.commitImport({ importToken: prepared.importToken })).status, 'failed');
  assert.deepEqual(fs.readFileSync(path.join(root, 'source-files', context.list('source-files')[0])), fs.readFileSync(original));
  assert.equal(context.service.listRows({}).total, 2);
});

test('核对之后暂存的账单才被改：存进去的仍是核对过的内容，之前的原件不被换掉', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const original = context.file('a.xlsx', SCB_ROWS);
  const other = context.file('b.xlsx', [SCB_HEADERS, ['18/12/2026', '9', '1', '2', '7', 'USD', '']]);
  await importFiles(context, [original]);
  const prepared = await context.service.prepareImport({ filePaths: [original, other] });
  const staging = path.join(context.directory, 'userData', 'offline-allocation', 'staging');
  const firstStaged = context.list('staging').find((name) => fs.readFileSync(path.join(staging, name)).equals(fs.readFileSync(original)));
  const { open } = fs.promises;
  t.mock.method(fs.promises, 'open', (target, ...rest) => {
    // 开始核对第二份时，第一份的暂存文件被换掉。
    if (path.dirname(String(target)) === staging && path.basename(String(target)) !== firstStaged) fs.writeFileSync(path.join(staging, firstStaged), 'changed');
    return open(target, ...rest);
  });
  context.db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON offline_allocation_rows BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const failedCommit = await context.service.commitImport({ importToken: prepared.importToken });
  t.mock.restoreAll();
  assert.equal(failedCommit.status, 'failed');
  const { files: [file] } = context.service.listSourceFiles({});
  const target = path.join(context.directory, 'saved.xlsx');
  assert.equal((await context.service.saveSourceFile({ fileId: file.id, targetPath: target })).status, 'success');
  assert.deepEqual(fs.readFileSync(target), fs.readFileSync(original));
  assert.equal(context.list('source-files').length, 1);
});

test('删除原始账单：别的遗留文件清不掉，不说成这一份还在', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  await importFiles(context, [context.file('scb.xlsx', SCB_ROWS)]);
  const leftover = path.join(context.directory, 'userData', 'offline-allocation', 'source-files', `${'0'.repeat(64)}.xlsx`);
  fs.writeFileSync(leftover, 'x');
  const { rm } = fs.promises;
  t.mock.method(fs.promises, 'rm', (target, options) => (
    target === leftover ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : rm(target, options)
  ));
  const { files: [file], revision } = context.service.listSourceFiles({});
  const deleted = await context.service.deleteSourceFile({ fileId: file.id, revision });
  assert.deepEqual([deleted.status, deleted.fileRemains, context.list('source-files').length], ['success', false, 1]);
});

test('删除原始账单时文件被占用：记录照删，说明文件还在', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  await importFiles(context, [context.file('scb.xlsx', SCB_ROWS)]);
  const { files: [file], revision } = context.service.listSourceFiles({});
  const { rm } = fs.promises;
  t.mock.method(fs.promises, 'rm', (target, options) => (
    String(target).includes('source-files') ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : rm(target, options)
  ));
  const deleted = await context.service.deleteSourceFile({ fileId: file.id, revision });
  assert.deepEqual([deleted.status, deleted.fileRemains, deleted.state.rowCount], ['success', true, 0]);
  assert.equal(context.list('source-files').length, 1);
});

test('请求缺少列表、编号或修订号时拒绝，不当成清空或删除', async (t) => {
  const context = setup(t);
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  context.service.saveAccountMappings({ templateId, accountMappings: [{ billAccount: '1', officeAccount: 'A' }] });
  await importFiles(context, [context.file('scb.xlsx', SCB_ROWS)]);
  const before = context.service.listTemplates().templates[0];
  assert.equal(context.service.saveAccountMappings({ templateId }).status, 'failed');
  assert.equal(context.service.saveMappings({ templateId }).status, 'failed');
  assert.equal(context.service.saveFeatureFilters({ templateId }).status, 'failed');
  assert.equal(context.service.deleteTemplate({ templateId: true }).status, 'failed');
  const { revision, files: [file] } = context.service.listSourceFiles({});
  for (const payload of [{ fileId: true, revision }, { fileId: file.id }]) {
    assert.equal((await context.service.deleteSourceFile(payload)).status, 'failed');
  }
  assert.deepEqual(context.service.listTemplates().templates[0], before);
  assert.equal(context.service.listRows({}).total, 2);
});

test('更新表头：预览之后映射变过，提交被拒绝', (t) => {
  const context = setup(t);
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const changed = [...SCB_HEADERS.slice(0, 4), 'Net Amount', ...SCB_HEADERS.slice(5)];
  const preview = context.service.prepareTemplateUpdate({ templateId, filePath: context.file('new.xlsx', [changed]) });
  context.service.saveMappings({ templateId, mappings: SCB_MAPPINGS.slice(0, 6), rowFilter: {}, dateFormat: 'auto' });
  assert.equal(context.service.commitTemplateUpdate({ importToken: preview.importToken }).code, 'state-changed');
  assert.deepEqual(context.service.listTemplates().templates[0].headers, SCB_HEADERS);
});

test('软件里存的账单被改过：不当成原件给出', async (t) => {
  const context = setup(t);
  createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  await importFiles(context, [context.file('scb.xlsx', SCB_ROWS)]);
  const [name] = context.list('source-files');
  const stored = path.join(context.directory, 'userData', 'offline-allocation', 'source-files', name);
  fs.appendFileSync(stored, 'x');
  const [file] = context.service.listSourceFiles({}).files;
  assert.match((await context.service.previewSourceFile({ fileId: file.id })).message, /与导入时不一致/);
  fs.rmSync(stored);
  assert.match((await context.service.saveSourceFile({ fileId: file.id, targetPath: path.join(context.directory, 'x.xlsx') })).message, /文件已缺失/);
});

test('模板：重名、同表头拒绝；更新后保留映射并列出失效的引用，生成时拦下', async (t) => {
  const context = setup(t);
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  assert.match(context.service.prepareTemplateImport({ filePath: context.file('same.xlsx', SCB_ROWS) }).message, /表头与已有模板「SCB SG」完全相同/);
  const other = context.service.prepareTemplateImport({ filePath: context.file('DB 2026.xlsx', DB_ROWS) });
  assert.equal(other.suggestedName, 'DB 2026');
  assert.match(context.service.commitTemplateImport({ importToken: other.importToken, name: 'scb sg' }).message, /已存在/);
  assert.equal(context.service.commitTemplateImport({ importToken: other.importToken, name: 'DB DE' }).status, 'success');

  const changed = [...SCB_HEADERS.slice(0, 4), 'Net Amount', ...SCB_HEADERS.slice(5)];
  const preview = context.service.prepareTemplateUpdate({ templateId, filePath: context.file('new.xlsx', [changed]) });
  assert.deepEqual([preview.added, preview.removed], [['Net Amount'], ['Amount']]);
  assert.deepEqual(preview.staleReferences.map((item) => item.label), ['付款金额', '收款金额']);
  const updated = context.service.commitTemplateUpdate({ importToken: preview.importToken });
  assert.equal(updated.templates.find((item) => item.id === templateId).staleReferences.length, 2);
  const result = await context.service.prepareImport({ filePaths: [context.file('bill.xlsx', [changed, ...SCB_ROWS.slice(1)])] });
  assert.match(result.detailLines[0], /「付款金额」映射的列「Amount」不在模板表头里/);
});

test('特征值：正被已保存映射使用的不能删', (t) => {
  const context = setup(t);
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const rule = { name: '流水', sourceField: 'Narrative', separator: 'space', length: 8, letterPrefixCount: 0, digitsOnly: true };
  const { featureFilters } = context.service.saveFeatureFilters({ templateId, featureFilters: [rule] });
  const mappings = [...SCB_MAPPINGS, { field: 'remark', mode: 'feature', sources: [featureFilters[0].id], value: '' }];
  assert.equal(context.service.saveMappings({ templateId, mappings, rowFilter: {}, dateFormat: 'auto' }).status, 'success');
  assert.match(context.service.saveFeatureFilters({ templateId, featureFilters: [] }).message, /正被已保存的映射使用/);
});

test('模板配置：导出再导入还原全部设置；网银模板配置与其他文件明确拒绝；同名先确认再覆盖', async (t) => {
  const source = setup(t);
  const templateId = createTemplate(source, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  source.service.saveAccountMappings({ templateId, accountMappings: [{ billAccount: '0012 345678', officeAccount: 'MO-1' }, { billAccount: '', officeAccount: '' }] });
  source.service.saveAllocationStrategies({ templateId, allocationStrategies: [{ payerAccount: '0012 3', payeeAccount: '0099' }, { payerAccount: '', payeeAccount: '' }] });
  assert.equal(source.service.resolveTemplateFileExport().defaultFileName, '2026-12-18_线下调拨单制作-template.json');
  const bundlePath = path.join(source.directory, 'templates.json');
  assert.equal((await source.service.exportTemplateFile({ targetPath: bundlePath })).templateCount, 1);
  // 网银账单的【导入模板配置】认 templates 键：这里不能有，免得选错文件被它导进去。
  assert.equal(JSON.parse(fs.readFileSync(bundlePath, 'utf8')).templates, undefined);

  const target = setup(t);
  const first = await target.service.prepareTemplateFileImport({ filePath: bundlePath });
  assert.deepEqual([first.templateCount, first.addedNames, first.replacedNames], [1, ['SCB SG'], []]);
  const [imported] = target.service.commitTemplateFileImport({ importToken: first.importToken }).templates;
  const [exported] = source.service.listTemplates().templates;
  assert.deepEqual({ ...imported, id: 0, updatedAt: '' }, { ...exported, id: 0, updatedAt: '' });
  assert.deepEqual(imported.allocationStrategies, [{ payerAccount: '0012 3', payeeAccount: '0099' }]);
  assert.deepEqual((await target.service.prepareTemplateFileImport({ filePath: bundlePath })).replacedNames, ['SCB SG']);

  // 缺了整项设置的文件不能拿来覆盖：补成空的会清掉现有的过滤、账户映射。
  for (const key of ['mappings', 'featureFilters', 'rowFilter', 'dateFormat', 'accountMappings', 'allocationStrategies']) {
    const partial = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    delete partial.allocationTemplates[0][key];
    const partialPath = path.join(target.directory, 'partial.json');
    fs.writeFileSync(partialPath, JSON.stringify(partial));
    assert.match((await target.service.prepareTemplateFileImport({ filePath: partialPath })).message, /缺少「.+」设置或内容不完整/, key);
  }

  // 名称不分大小写：只算一次覆盖，不同时列成新增。
  const renamed = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  renamed.allocationTemplates[0].name = 'scb sg';
  const renamedPath = path.join(target.directory, 'renamed.json');
  fs.writeFileSync(renamedPath, JSON.stringify(renamed));
  const overwrite = await target.service.prepareTemplateFileImport({ filePath: renamedPath });
  assert.deepEqual([overwrite.addedNames, overwrite.replacedNames], [[], ['SCB SG']]);

  const write = (content) => { const filePath = path.join(target.directory, 'x.json'); fs.writeFileSync(filePath, content); return filePath; };
  const message = async (content) => (await target.service.prepareTemplateFileImport({ filePath: write(content) })).message;
  assert.match(await message(JSON.stringify({ bundleVersion: 9, templates: [] })), /「网银账单生成」的模板配置/);
  assert.match(await message('not json'), /这不是模板配置/);
  assert.match(await message(JSON.stringify({ ...JSON.parse(fs.readFileSync(bundlePath, 'utf8')), version: 3 })), /来自更新版本的软件/);
  const bad = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  bad.allocationTemplates[0].mappings[0].value = '支票';
  assert.match(await message(JSON.stringify(bad)), /「付款方式」只能选择/);
});

// v3.2.35 部分值特征值：保存 → 导出 → 导入新环境一致；v3.2.33 / v3.2.34 导出的拆分特征值（没有 partialStart 键）照常导入。
test('模板配置：部分值特征值导出再导入一致，起始位被改坏时整份不导入；不带起始位的旧文件照常导入', async (t) => {
  const source = setup(t);
  const templateId = createTemplate(source, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const { featureFilters } = source.service.saveFeatureFilters({ templateId, featureFilters: [
    { name: '尾号', sourceField: 'Reference', separator: 'partial', partialStart: '3', sample: '000101' },
    { name: '流水', sourceField: 'Narrative', separator: 'space', length: 8, letterPrefixCount: 0, digitsOnly: true, sample: '', partialStart: '' }
  ] });
  assert.deepEqual(featureFilters, [
    { id: '1', name: '尾号', sourceField: 'Reference', separator: 'partial', length: null, letterPrefixCount: null, digitsOnly: false, sample: '000101', partialStart: 3 },
    { id: '2', name: '流水', sourceField: 'Narrative', separator: 'space', length: 8, letterPrefixCount: null, digitsOnly: true, sample: '' }
  ]);
  const mappings = [...SCB_MAPPINGS, { field: 'remark', mode: 'feature', sources: ['1'], value: '' }];
  assert.equal(source.service.saveMappings({ templateId, mappings, rowFilter: {}, dateFormat: 'auto' }).status, 'success');
  const bundlePath = path.join(source.directory, 'templates.json');
  assert.equal((await source.service.exportTemplateFile({ targetPath: bundlePath })).templateCount, 1);

  const target = setup(t);
  const prepared = await target.service.prepareTemplateFileImport({ filePath: bundlePath });
  assert.equal(prepared.status, 'success', prepared.message);
  const [imported] = target.service.commitTemplateFileImport({ importToken: prepared.importToken }).templates;
  assert.deepEqual(imported.featureFilters, featureFilters);

  const text = fs.readFileSync(bundlePath, 'utf8');
  const prepare = async (mutate) => {
    const content = JSON.parse(text);
    mutate(content.allocationTemplates[0]);
    const filePath = path.join(target.directory, 'changed.json');
    fs.writeFileSync(filePath, JSON.stringify(content));
    return target.service.prepareTemplateFileImport({ filePath });
  };
  assert.match((await prepare((item) => { item.featureFilters[0].partialStart = '3'; })).message, /「特征值」的内容不完整或被改过/);
  assert.match((await prepare((item) => { delete item.featureFilters[0].partialStart; })).message, /请填写选取的起始位/);
  assert.match((await prepare((item) => { item.featureFilters[0].partialStart = 0; })).message, /起始位须为 1–200 的整数/);
  // 旧版本导出的文件里只有拆分特征值，没有 partialStart 键
  const legacy = await prepare((item) => { item.featureFilters.shift(); item.mappings.find(({ field }) => field === 'remark').sources = ['2']; });
  assert.equal(legacy.status, 'success', legacy.message);
});

// release/v3.2.33 审查第 2 轮 P1（资金红线）：账号写成 JSON 数字时 6543210987654324456 读成 …4000，编码损坏的账号变成 �，都能覆盖原来的模板并生成调拨单。
test('模板配置被改坏（账号等写成数字、编码损坏、内容缺失）：整份不导入，不替换已有模板', async (t) => {
  const context = setup(t);
  const templateId = createTemplate(context, '渣打 SG', SCB_ROWS, SCB_MAPPINGS);
  const { service, store } = context;
  const ok = (result) => { assert.equal(result.status, 'success', result.message); return result; };
  const { featureFilters } = ok(service.saveFeatureFilters({ templateId, featureFilters: [
    { name: '流水', sourceField: 'Reference', separator: 'space', length: 8, letterPrefixCount: 0, digitsOnly: true, sample: '20261218' }
  ] }));
  ok(service.saveMappings({ templateId, dateFormat: 'auto',
    mappings: [...SCB_MAPPINGS.filter(({ field }) => field !== 'payee_account'), { field: 'payee_account', mode: 'fixed', sources: [], value: '6543210987654324456' },
      { field: 'remark', mode: 'feature', sources: [featureFilters[0].id], value: '' }],
    rowFilter: { enabled: true, rules: [{ conditions: [{ field: 'Reference', op: '不等于', value: '0010' }] }] } }));
  ok(service.saveAccountMappings({ templateId, accountMappings: [{ billAccount: '0012 345678', officeAccount: '3543210987654324456' }, { billAccount: '新加坡户', officeAccount: 'MO-2' }] }));
  ok(service.saveAllocationStrategies({ templateId, allocationStrategies: [{ payerAccount: '7543210987654324456', payeeAccount: '0099887766' }] }));
  const filePath = path.join(context.directory, 'template.json');
  ok(await service.exportTemplateFile({ targetPath: filePath }));
  const text = fs.readFileSync(filePath, 'utf8');
  const before = JSON.stringify(store.listTemplates());

  const prepare = async (content) => { fs.writeFileSync(filePath, content); return service.prepareTemplateFileImport({ filePath }); };
  const refused = async (content, pattern) => {
    const result = await prepare(content);
    assert.deepEqual([result.status, result.importToken], ['failed', undefined], `${pattern}`);
    assert.match(result.message, pattern);
    assert.match(result.message, /重新【导出模板配置】/);
  };
  const replaced = (from, to) => { assert.ok(text.includes(from), from); return text.replace(from, to); };
  await refused(replaced('"3543210987654324456"', '3543210987654324456'), /「账户映射」里有写成数字的内容/);
  await refused(replaced('"0012 345678"', '12345678'), /「账户映射」里有写成数字的内容/);
  await refused(replaced('"7543210987654324456"', '7543210987654324456'), /「调拨策略表」里有写成数字的内容/);
  await refused(replaced('"0099887766"', '99887766'), /「调拨策略表」里有写成数字的内容/);
  await refused(replaced('0099887766', '00998877\uFFFD6'), /「调拨策略表」里有无法识别的字符/);
  // 空字符（NUL）：存库后 Electron 自带的 SQLite 读回来会截断，0099887766 会变成 00998877。
  await refused(replaced('0099887766', '00998877\\u000066'), /「调拨策略表」里有无法识别的字符/);
  await refused(replaced('3543210987654324456', '35432109876\\u000054324456'), /「账户映射」里有无法识别的字符/);
  await refused(replaced('6543210987654324456"', '6543210987654324456\\u00001"'), /「映射关系」里有无法识别的字符/);
  await refused(replaced('"6543210987654324456"', '6543210987654324456'), /「映射关系」里有写成数字的内容/);
  await refused(replaced('"0010"', '10'), /「过滤账单」里有写成数字的内容/);
  await refused(replaced('"20261218"', '20261218'), /「特征值」里有写成数字的内容/);
  // 没有写成数字，但结构不对：补成空的、丢掉一条都会改变结果。
  const changed = (mutate) => { const content = JSON.parse(text); mutate(content.allocationTemplates[0]); return JSON.stringify(content); };
  await refused(changed((item) => { item.headers[1] = 2026; }), /「表头」里有写成数字的内容/);
  await refused(changed((item) => { item.name = 20261218; }), /「模板名称」里有写成数字的内容/);
  await refused(changed((item) => { item.accountMappings[0].officeAccount = { text: 'MO-1' }; }), /「账户映射」的内容不完整/);
  await refused(changed((item) => { item.accountMappings.push(null); }), /「账户映射」的内容不完整/);
  await refused(changed((item) => { delete item.rowFilter.rules[0].conditions; }), /「过滤账单」的内容不完整/);
  await refused(changed((item) => { delete item.mappings[1].sources; }), /「映射关系」的内容不完整/);
  await refused(changed((item) => { item.featureFilters[0].digitsOnly = 'true'; }), /「特征值」/);
  // 规整时会悄悄补空、丢掉一条的（审查第 3 轮 P1，资金红线）：少了特征长度，「12 001234」里要取的账号 001234 变成 12。
  for (const key of ['length', 'letterPrefixCount', 'digitsOnly', 'separator', 'sample', 'id']) {
    await refused(changed((item) => { delete item.featureFilters[0][key]; }), /「特征值」/);
  }
  for (const length of ['', '8', '  ']) await refused(changed((item) => { item.featureFilters[0].length = length; }), /「特征值」/);
  for (const length of [0, 2.5, true]) assert.match((await prepare(changed((item) => { item.featureFilters[0].length = length; }))).message, /特征长度须/);
  await refused(changed((item) => { item.rowFilter.rules[0].conditions.push({ field: '', op: '空值', value: '' }); }), /「过滤账单」/);
  await refused(changed((item) => { item.rowFilter.rules.push({ seq: 2, conditions: [] }); }), /「过滤账单」/);
  await refused(changed((item) => { item.accountMappings.push({ billAccount: '', officeAccount: '' }); }), /「账户映射」/);
  await refused(changed((item) => { item.allocationStrategies.push({ payerAccount: '', payeeAccount: '' }); }), /「调拨策略表」/);
  await refused(changed((item) => { delete item.allocationStrategies[0].payeeAccount; }), /「调拨策略表」的内容不完整/);
  await refused(JSON.stringify({ ...JSON.parse(text), version: 1 }), /「调拨策略表」与文件的版本对不上/);
  for (const headers of [[], ['', ' '], null]) await refused(changed((item) => { item.headers = headers; }), /第 1 个模板「渣打 SG」：缺少「表头」设置或内容不完整/);
  await refused(changed((item) => { item.mappings.find(({ field }) => field === 'payee_account').sources = ['Reference']; }), /「映射关系」/);

  // 编码：损坏的字节、已经变成 � 的文字、另存成 UTF-16、GBK。
  const bytes = Buffer.from(text, 'utf8');
  const broken = Buffer.from(bytes);
  broken[broken.indexOf(Buffer.from('新加坡户')) + 1] = 0xFF;
  await refused(broken, /编码/);
  await refused(Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]), /编码/);
  await refused(replaced('新加坡户', '新加\uFFFD户'), /「账户映射」里有无法识别的字符/);
  await refused(replaced('新加坡户', '新加\\ud83d户'), /「账户映射」里有无法识别的字符/);
  assert.equal(JSON.stringify(store.listTemplates()), before, '没有动原来的模板');

  // 没改过的、只多了文件头标记的照常。固定写一份文件的内容：规整规则以后改了，已经导出的文件也要能导入。
  ok(await prepare(JSON.stringify({ type: JSON.parse(text).type, version: 1, allocationTemplates: [{
    name: '星展 HK', headers: ['Date', '', 'Account', 'Amount', 'Memo'], dateFormat: 'DMY',
    mappings: JSON.parse(text).allocationTemplates[0].mappings.map((item) => ({
      payment_method: { field: 'payment_method', mode: 'option', sources: [], value: '线上' },
      trade_time: { field: 'trade_time', mode: 'column', sources: ['Date'], value: '' },
      payer_account: { field: 'payer_account', mode: 'feature', sources: ['2'], value: '' },
      payee_account: { field: 'payee_account', mode: 'logic', sources: ['Account', '\u0000__FEATURE_FILTER__:2'], value: '' },
      payment_amount: { field: 'payment_amount', mode: 'concat', sources: ['Amount'], value: '' }
    }[item.field] || { field: item.field, mode: '', sources: [], value: '' })),
    featureFilters: [{ id: '2', name: '账号', sourceField: 'Memo', separator: 'hyphen', length: 6, letterPrefixCount: null, digitsOnly: true, sample: '' }],
    rowFilter: { enabled: false, rules: [{ seq: 1, conditions: [{ field: 'Memo', op: '非空值', value: '' }, { field: 'Amount', op: '不等于（字段）', value: 'Account' }] }] },
    accountMappings: [{ billAccount: '001234', officeAccount: 'MO-1' }]
  }] })));
  assert.deepEqual((await prepare(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), bytes]))).replacedNames, ['渣打 SG']);
});

test('模板配置的大小上限：导出和导入用同一个，超过的不导出，导出来的一定能导回', async (t) => {
  const build = (maxTemplateFileBytes) => {
    const context = setup(t, { maxTemplateFileBytes });
    context.templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
    context.filePath = path.join(context.directory, 'template.json');
    return context;
  };
  const measured = build(undefined);
  await measured.service.exportTemplateFile({ targetPath: measured.filePath });
  const { size } = fs.statSync(measured.filePath);

  const exact = build(size);
  assert.equal((await exact.service.exportTemplateFile({ targetPath: exact.filePath })).status, 'success');
  assert.equal((await exact.service.prepareTemplateFileImport({ filePath: exact.filePath })).status, 'success');

  const over = build(size - 1);
  fs.writeFileSync(over.filePath, '原来的文件');
  const result = await over.service.exportTemplateFile({ targetPath: over.filePath });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /模板配置会超过 .+，导入时读不进来/);
  assert.equal(fs.readFileSync(over.filePath, 'utf8'), '原来的文件');
  assert.match((await over.service.prepareTemplateFileImport({ filePath: measured.filePath })).message, /模板配置过大/);
});

test('表头、固定值、账户映射里有无法识别的字符（�）：不建模板、不保存', (t) => {
  const context = setup(t);
  const garbled = path.join(context.directory, 'gbk.csv');
  // 「日期,付款账号,收款账号,金额」按 GBK 保存。
  fs.writeFileSync(garbled, Buffer.from('c8d5c6da2cb8b6bfeed5cbbac52ccad5bfeed5cbbac52cbdf0b6ee0a', 'hex'));
  assert.match(context.service.prepareTemplateImport({ filePath: garbled }).message, /表头里有无法识别的字符/);
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  assert.match(context.service.saveAccountMappings({ templateId, accountMappings: [{ billAccount: '001', officeAccount: 'MO\uFFFD1' }] }).message, /第 1 行.*无法识别的字符/);
  const saveFixed = (value) => context.service.saveMappings({
    templateId, mappings: [...SCB_MAPPINGS, { field: 'remark', mode: 'fixed', sources: [], value }], rowFilter: {}, dateFormat: 'auto'
  });
  assert.match(saveFixed('货\uFFFD').message, /固定值里有无法识别的字符/);
  // 空字符（NUL）：Electron 自带的 SQLite 读回来会截断，存进去的账号会变成另一个（资金红线）。
  const before = JSON.stringify(context.store.listTemplates());
  assert.match(saveFixed('9002\u00009').message, /固定值里有无法识别的字符/);
  for (const [billAccount, officeAccount] of [['1001\u00002', 'MO-1'], ['1001', 'MO-1\u00002']]) {
    assert.match(context.service.saveAccountMappings({ templateId, accountMappings: [{ billAccount, officeAccount }] }).message, /第 1 行.*无法识别的字符/);
  }
  for (const [payerAccount, payeeAccount] of [['1001\u00002', '9001'], ['1001', '9001\u00002']]) {
    assert.match(context.service.saveAllocationStrategies({ templateId, allocationStrategies: [{ payerAccount, payeeAccount }] }).message, /第 1 行.*无法识别的字符/);
  }
  assert.equal(JSON.stringify(context.store.listTemplates()), before);
});

test('账户映射：两列都必填，账单账户号忽略空格后不能重复', (t) => {
  const context = setup(t);
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const save = (accountMappings) => context.service.saveAccountMappings({ templateId, accountMappings });
  assert.match(save([{ billAccount: '1', officeAccount: '' }]).message, /第 1 行：请填写中台账户号/);
  assert.match(save([{ billAccount: '12 34', officeAccount: 'A' }, { billAccount: '1234', officeAccount: 'B' }]).message, /重复/);
});

test('调拨策略表：保存时按映射当前的查法核对，不合格的不写入；删除模板一并删除；预检后改过策略表不能提交，生成后改的要重新导入才生效', async (t) => {
  const context = setup(t);
  const { service, store } = context;
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const save = (...rows) => service.saveAllocationStrategies({
    templateId, allocationStrategies: rows.map(([payerAccount, payeeAccount]) => ({ payerAccount, payeeAccount }))
  });
  const mappingsWith = (field) => SCB_MAPPINGS.map((item) => (item.field === field ? { field, mode: 'strategy', sources: [], value: '' } : item));
  const saveMappings = (mappings) => service.saveMappings({ templateId, mappings, rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto' });
  assert.match(service.saveAllocationStrategies({ templateId }).message, /请求内容不完整/);
  assert.match(save(['1', '']).message, /第 1 行：请填写收款账户/);
  assert.match(save(['', ''], ['1', '2'], ['1 ', ' 2']).message, /第 3 行与第 2 行完全相同/);
  assert.match(save(['1', '9\uFFFD']).message, /第 1 行的收款账户里有无法识别的字符/);
  // 映射还没用到策略表：两个方向的重复都先放行，等保存映射时再按方向核对。
  assert.equal(save(['0012345678', 'MO-A'], ['0012 345678', 'MO-B']).status, 'success');
  assert.match(saveMappings(mappingsWith('payee_account')).message, /【调拨策略表】第 2 行与第 1 行的付款账户相同/);
  assert.equal(saveMappings(mappingsWith('payer_account')).status, 'success');
  // 映射已在用：保存策略表时就按它的方向核对，行号按界面上的行算（含空行）。
  assert.match(save(['', ''], ['P1', '0098765432'], ['P2', '0098765432']).message, /第 3 行与第 2 行的收款账户相同/);
  assert.deepEqual(store.getTemplate(templateId).allocationStrategies.map((row) => row.payeeAccount), ['MO-A', 'MO-B'], '没有写入一半');
  assert.equal(save(['P1', '0098765432']).status, 'success');
  assert.deepEqual(service.listTemplates().templates[0].allocationStrategies, [{ payerAccount: 'P1', payeeAccount: '0098765432' }]);

  const filePath = context.file('bill.xlsx', SCB_ROWS);
  const prepared = await service.prepareImport({ filePaths: [filePath] });
  assert.deepEqual(prepared.files[0].notices, ['「付款账户（卡号）」在调拨策略表里查不到对应的账户，留空（补齐策略表后请重新导入账单），1 行，涉及 1 个账户：0011112222（第 3 行）']);
  save(['P9', '0098765432']);
  assert.equal((await service.commitImport({ importToken: prepared.importToken })).code, 'state-changed');
  await importFiles(context, [filePath]);
  const accounts = () => store.listRowsForExport({}).map((row) => row.values.slice(3, 5));
  assert.deepEqual(accounts(), [['P9', '0098765432'], ['', '0011112222']]);
  // 已生成的调拨单不跟着策略表变；重新导入同一份账单后整份换成新的账户。
  save(['P8', '0098765432'], ['P7', '0011112222']);
  assert.deepEqual(accounts(), [['P9', '0098765432'], ['', '0011112222']]);
  await importFiles(context, [filePath]);
  assert.deepEqual(accounts(), [['P8', '0098765432'], ['P7', '0011112222']]);
  assert.equal(JSON.stringify(context.logs).includes('0011112222'), false, '日志不写账号');

  save();
  const rejected = await service.prepareImport({ filePaths: [filePath] });
  assert.match(rejected.detailLines.join('\n'), /bill\.xlsx：模板的「付款账户（卡号）」选择了「取调拨策略表」，但调拨策略表还没有内容/);
  save(['P1', '1']);
  service.deleteTemplate({ templateId });
  assert.equal(context.db.prepare('SELECT COUNT(*) AS total FROM offline_allocation_strategies').get().total, 0);
});

test('v3.2.33 导出的模板配置（没有调拨策略表）：照常导入；覆盖同名模板时保留现有的策略表并告知', async (t) => {
  const context = setup(t);
  const { service } = context;
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  createTemplate(context, 'DB HK', DB_ROWS, DB_MAPPINGS);
  const strategies = [{ payerAccount: 'P1', payeeAccount: 'P2' }];
  service.saveAllocationStrategies({ templateId, allocationStrategies: strategies });
  const filePath = path.join(context.directory, 'v1.json');
  await service.exportTemplateFile({ targetPath: filePath });
  const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  content.version = 1;
  content.allocationTemplates.forEach((template) => { delete template.allocationStrategies; });
  fs.writeFileSync(filePath, JSON.stringify(content));

  const prepared = await service.prepareTemplateFileImport({ filePath });
  assert.deepEqual([prepared.status, prepared.replacedNames, prepared.hasStrategies, prepared.strategyKeptNames], ['success', ['DB HK', 'SCB SG'], false, ['SCB SG']]);
  const { templates } = service.commitTemplateFileImport({ importToken: prepared.importToken });
  assert.deepEqual(templates.map((template) => [template.name, template.allocationStrategies]), [['DB HK', []], ['SCB SG', strategies]]);

  const fresh = setup(t);
  const added = await fresh.service.prepareTemplateFileImport({ filePath });
  assert.deepEqual([added.addedNames, added.strategyKeptNames], [['DB HK', 'SCB SG'], []]);
  assert.deepEqual(fresh.service.commitTemplateFileImport({ importToken: added.importToken }).templates.map((template) => template.allocationStrategies), [[], []]);

  // 新版设好「取调拨策略表」后退回 v3.2.33 导出：文件里没有那份策略表，导进来会按这台电脑的策略表取账户，拒绝。
  content.allocationTemplates.find((template) => template.name === 'SCB SG').mappings.find((mapping) => mapping.field === 'payee_account').mode = 'strategy';
  content.allocationTemplates.find((template) => template.name === 'SCB SG').mappings.find((mapping) => mapping.field === 'payee_account').sources = [];
  fs.writeFileSync(filePath, JSON.stringify(content));
  const before = JSON.stringify(context.store.listTemplates());
  const refused = await service.prepareTemplateFileImport({ filePath });
  assert.deepEqual([refused.status, refused.importToken], ['failed', undefined]);
  assert.match(refused.message, /模板「SCB SG」：「收款账户（卡号）」选了「取调拨策略表」，但文件由旧版本导出.*重新【导出模板配置】/);
  assert.equal(JSON.stringify(context.store.listTemplates()), before);
});

test('版本 2 的模板配置覆盖同名模板：策略表整份换成文件里的，文件里是空的就清空；已生成的行不变，重新导入账单后才换成新账户', async (t) => {
  const context = setup(t);
  const { service } = context;
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const save = (rows) => service.saveAllocationStrategies({ templateId, allocationStrategies: rows.map(([payerAccount, payeeAccount]) => ({ payerAccount, payeeAccount })) });
  save([['OLD-1', '0098765432'], ['OLD-2', '0011112222'], ['OLD-3', '3']]);
  const saved = service.saveMappings({ templateId, rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto',
    mappings: SCB_MAPPINGS.map((item) => (item.field === 'payer_account' ? { field: 'payer_account', mode: 'strategy', sources: [], value: '' } : item)) });
  assert.equal(saved.status, 'success', saved.message);
  const billPath = context.file('bill.xlsx', SCB_ROWS);
  await importFiles(context, [billPath]);
  const payers = () => context.store.listRowsForExport({}).map((row) => row.values[3]);
  assert.deepEqual(payers(), ['OLD-1', 'OLD-2']);

  const filePath = path.join(context.directory, 'v2.json');
  await service.exportTemplateFile({ targetPath: filePath });
  const overwrite = async (allocationStrategies) => {
    const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    content.allocationTemplates[0].allocationStrategies = allocationStrategies;
    fs.writeFileSync(filePath, JSON.stringify(content));
    const prepared = await service.prepareTemplateFileImport({ filePath });
    assert.deepEqual([prepared.status, prepared.replacedNames, prepared.hasStrategies, prepared.strategyKeptNames], ['success', ['SCB SG'], true, []]);
    const committed = service.commitTemplateFileImport({ importToken: prepared.importToken });
    assert.equal(committed.status, 'success', committed.message);
    assert.deepEqual(committed.templates.map((template) => template.allocationStrategies), [allocationStrategies]);
    assert.equal(context.db.prepare('SELECT COUNT(*) AS total FROM offline_allocation_strategies').get().total, allocationStrategies.length, '旧的一行不留');
  };
  await overwrite([{ payerAccount: 'NEW-1', payeeAccount: '0098765432' }, { payerAccount: 'NEW-2', payeeAccount: '0011112222' }]);
  assert.deepEqual(payers(), ['OLD-1', 'OLD-2']);
  await importFiles(context, [billPath]);
  assert.deepEqual(payers(), ['NEW-1', 'NEW-2']);

  await overwrite([]);
  assert.match((await service.prepareImport({ filePaths: [billPath] })).detailLines.join('\n'), /调拨策略表还没有内容/);
});

test('策略表写到一半失败：单独保存、用模板配置覆盖都整体回滚，原来的模板、策略表与修订号不变', async (t) => {
  const context = setup(t);
  const { service, store } = context;
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const rows = (...names) => names.map((name) => ({ payerAccount: name, payeeAccount: `${name}-TO` }));
  service.saveAllocationStrategies({ templateId, allocationStrategies: rows('A', 'B') });
  const filePath = path.join(context.directory, 'v2.json');
  await service.exportTemplateFile({ targetPath: filePath });
  service.saveAllocationStrategies({ templateId, allocationStrategies: rows('C', 'D', 'E') });
  const snapshot = () => JSON.stringify([store.getRevision(), store.listTemplates()]);
  const before = snapshot();

  context.db.exec(`CREATE TEMP TRIGGER fail_second_row BEFORE INSERT ON offline_allocation_strategies WHEN NEW.ordinal = 2
    BEGIN SELECT RAISE(ABORT, '磁盘已满'); END`);
  const prepared = await service.prepareTemplateFileImport({ filePath });
  assert.equal(prepared.status, 'success', prepared.message);
  assert.equal(service.saveAllocationStrategies({ templateId, allocationStrategies: rows('X', 'Y') }).status, 'failed');
  assert.equal(snapshot(), before);
  assert.equal(service.commitTemplateFileImport({ importToken: prepared.importToken }).status, 'failed');
  assert.equal(snapshot(), before);
  assert.equal(context.db.isTransaction, false);
  context.db.exec('DROP TRIGGER fail_second_row');
  assert.equal(service.saveAllocationStrategies({ templateId, allocationStrategies: rows('X', 'Y') }).status, 'success');
});

// 旧版本允许存下夹着空字符的账号；Electron 自带的 SQLite 读出来在空字符处截断，00A<NUL>B 会变成另一个账户 00A（资金红线）。
test('旧版本存下的账户映射、固定值里有空字符：用到该模板的账单不生成、不能导出模板配置，写明是哪一行；重新保存后恢复', async (t) => {
  const context = setup(t);
  const { service, db } = context;
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const accountMappings = [{ billAccount: '0012345678', officeAccount: '00A' }, { billAccount: '0098765432', officeAccount: '00B' }];
  assert.equal(service.saveAccountMappings({ templateId, accountMappings }).status, 'success');
  db.exec("UPDATE offline_allocation_account_mappings SET office_account = CAST(X'3030410042' AS TEXT) WHERE ordinal = 2");
  const bill = context.file('bill.xlsx', SCB_ROWS);
  const target = path.join(context.directory, 'config.json');
  const blocked = await service.prepareImport({ filePaths: [bill] });
  assert.equal(blocked.status, 'failed');
  assert.ok(blocked.detailLines.some((line) => line.includes('模板「SCB SG」的账户映射第 2 行里有空字符，账号可能不对')), blocked.detailLines.join('\n'));
  const exported = await service.exportTemplateFile({ targetPath: target });
  assert.deepEqual([exported.status, exported.detailLines.length, fs.existsSync(target)], ['failed', 1, false]);
  // 只改别的行就保存：有空字符的那一行原样带回来，同样拦下，不能把截断的账号写回去。
  const [template] = service.listTemplates().templates;
  assert.equal(template.accountMappings[1].officeAccount, '00A\u0000B');
  const partly = service.saveAccountMappings({ templateId, accountMappings: [{ ...template.accountMappings[0], officeAccount: '00C' }, template.accountMappings[1]] });
  assert.equal(partly.status, 'failed');
  assert.match(partly.message, /第 2 行.*无法识别的字符/);
  assert.equal(service.listTemplates().templates[0].accountMappings[1].officeAccount, '00A\u0000B');

  assert.equal(service.saveAccountMappings({ templateId, accountMappings }).status, 'success');
  db.exec("UPDATE offline_allocation_mappings SET mode = 'fixed', sources_json = '[]', value = CAST(X'3939003838' AS TEXT) WHERE field = 'payer_account'");
  const fixed = await service.prepareImport({ filePaths: [bill] });
  assert.ok(fixed.detailLines.some((line) => line.includes('「付款账户（卡号）」固定值里有空字符')), fixed.detailLines.join('\n'));
  // 只改收款账户的取值方式：付款账户的固定值原样带回来，不保存。
  const { mappings, rowFilter, dateFormat } = service.listTemplates().templates[0];
  assert.equal(mappings.find((mapping) => mapping.field === 'payer_account').value, '99\u000088');
  const other = service.saveMappings({ templateId, rowFilter, dateFormat,
    mappings: mappings.map((mapping) => (mapping.field === 'payee_account' ? { field: 'payee_account', mode: 'strategy', sources: [], value: '' } : mapping)) });
  assert.equal(other.status, 'failed');
  assert.match(other.message, /付款账户（卡号）.*无法识别的字符/);

  assert.equal(service.saveMappings({ templateId, mappings: SCB_MAPPINGS, rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto' }).status, 'success');
  await importFiles(context, [bill]);
  assert.equal((await service.exportTemplateFile({ targetPath: target })).status, 'success');
});

test('策略表已经写进去、重新读取模板列表时出错：仍是保存成功（不带列表），不说成保存失败', (t) => {
  const base = setup(t);
  let broken = false;
  const store = { ...base.store, listTemplates: () => { if (broken) throw new Error('disk I/O error'); return base.store.listTemplates(); } };
  const context = { ...base, service: createOfflineAllocationService({
    userDataRoot: path.join(base.directory, 'userData'), store, matchTemplates, log: (entry) => base.logs.push(entry),
    extractTemplateHeaders: (filePath) => extractHeaders(filePath, { exactIsoDates: true }), loadCurrencyMappings: () => loadCurrencyMappings(CURRENCY_TABLE)
  }) };
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  const strategies = [{ payerAccount: '00A', payeeAccount: 'AFTER' }];
  broken = true;
  const saved = context.service.saveAllocationStrategies({ templateId, allocationStrategies: strategies });
  assert.deepEqual(saved, { status: 'success', templateId });
  assert.deepEqual(base.store.getTemplate(templateId).allocationStrategies, strategies);
  assert.ok(base.logs.some((entry) => entry.level === 'warning' && entry.message.includes('重新读取模板失败')));
  assert.equal(context.service.saveFeatureFilters({ templateId, featureFilters: [] }).status, 'success');
  // 没写进去的照旧是失败。
  assert.equal(context.service.saveAllocationStrategies({ templateId, allocationStrategies: [{ payerAccount: '00A', payeeAccount: '' }] }).status, 'failed');
});

test('策略表里查不到的账户：提示逐个写明行号；行数、账户太多时写明总数与没列出的个数', async (t) => {
  const context = setup(t);
  const { service } = context;
  const templateId = createTemplate(context, 'SCB SG', SCB_ROWS, SCB_MAPPINGS);
  service.saveAllocationStrategies({ templateId, allocationStrategies: [{ payerAccount: 'P', payeeAccount: '0000' }] });
  service.saveMappings({ templateId, rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto',
    mappings: SCB_MAPPINGS.map((item) => (item.field === 'payer_account' ? { field: 'payer_account', mode: 'strategy', sources: [], value: '' } : item)) });
  const payeeIndex = SCB_ROWS[0].indexOf('To Account');
  const noticeOf = async (name, accounts) => {
    const bill = accounts.map((account, index) => SCB_ROWS[1].map((cell, column) => (column === payeeIndex ? account : column === SCB_ROWS[0].indexOf('Reference') ? `R${index}` : cell)));
    const prepared = await service.prepareImport({ filePaths: [context.file(name, [SCB_ROWS[0], ...bill])] });
    return prepared.files[0].notices.find((line) => line.includes('查不到'));
  };
  assert.match(await noticeOf('few.xlsx', ['1001', '1001', '1002', '1003', '1004', '1005', '1006']),
    /，7 行，涉及 6 个账户：1001（第 2、3 行）；1002（第 4 行）；1003（第 5 行）；1004（第 6 行）；1005（第 7 行）；1006（第 8 行）$/);
  assert.match(await noticeOf('rows.xlsx', Array.from({ length: 25 }, () => '1001')), /，25 行，涉及 1 个账户：1001（第 2、.+、21 … 行，共 25 行）$/);
  assert.match(await noticeOf('many.xlsx', Array.from({ length: 203 }, (_item, index) => `A${index}`)), /，203 行，涉及 203 个账户：A0（第 2 行）；.+；A199（第 201 行）；……另有 3 个没有列出$/);
});

test('上次退出时没走完的导入：首次使用时清掉暂存与无主文件，不动有记录的', async (t) => {
  const context = setup(t);
  const root = path.join(context.directory, 'userData', 'offline-allocation');
  fs.mkdirSync(path.join(root, 'staging'), { recursive: true });
  fs.mkdirSync(path.join(root, 'source-files'), { recursive: true });
  fs.writeFileSync(path.join(root, 'staging', '123e4567-e89b-12d3-a456-426614174000.xlsx'), 'x');
  fs.writeFileSync(path.join(root, 'source-files', `${'a'.repeat(64)}.csv`), 'x');
  fs.writeFileSync(path.join(root, 'source-files', 'user.txt'), 'x');
  await context.service.getState();
  assert.deepEqual([context.list('staging'), context.list('source-files')], [[], ['user.txt']]);
});
