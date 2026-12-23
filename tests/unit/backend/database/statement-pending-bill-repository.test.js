'use strict';

// v3.2.35「存在Pending账单」：建表与迁移幂等、记录的写入 / 撤回 / 查询、改识别字段后的识别值更新
//   （spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3、§6）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppDatabase } = require('../../../../src/backend/database');

const CONFIG = {
  identityFields: ['流水号'],
  rules: {
    pending: [{ seq: 1, conditions: [{ field: '状态', op: '等于', value: 'pending' }] }],
    clear: [],
    reverse: [{ seq: 1, conditions: [{ field: '状态', op: '等于', value: 'cancel' }] }]
  }
};

function open(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-bill-db-'));
  const appDb = new AppDatabase(path.join(directory, 'tool-data.sqlite'));
  appDb.init();
  t.after(() => {
    appDb.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return appDb;
}

const record = (id, overrides = {}) => ({
  id: null, templateId: 1, templateName: 'DEMO-US', identityKey: JSON.stringify([id]), identityLabel: id, merchantId: 'ACC1', currency: 'USD',
  billDate: '2026-12-18', creditAmount: '100', debitAmount: '', status: 'open', resolution: '', reviewReason: '', billed: true,
  pendingStateText: 'pending', finalStateText: '', pendingSource: { 流水号: id, 状态: 'pending' }, finalSource: null, finalBatchDate: '',
  outputRows: [{ BillDate: '2026-12-18', 'Credit Amount': '100' }], reversalDate: '', reversalRows: [], ...overrides
});

test('迁移幂等：重复执行不报错、不丢数据；模板设置缺省为空', (t) => {
  const appDb = open(t);
  const template = appDb.upsertTemplate({ name: 'DEMO-US', sourceFileName: 'a.xlsx', headers: ['日期', '流水号', '状态'] });
  appDb.statementPendingBills().saveBatch([record('X')]);
  appDb.ensureTemplatePendingBillSupport();
  appDb.ensureStatementPendingBillSupport();
  assert.equal(appDb.statementPendingBills().listAll().length, 1);
  assert.equal(appDb.getTemplate(template.id).pendingBillConfig, null);
});

test('开发期间先建过表的库：补上后加的列，已有记录照常读写', (t) => {
  const appDb = open(t);
  const repository = appDb.statementPendingBills();
  repository.saveBatch([record('X')]);
  ['reversal_alone_json', 'record_uid'].forEach((column) => appDb.db.exec(`ALTER TABLE statement_pending_bills DROP COLUMN ${column}`));
  assert.throws(() => repository.listAll(), /no such column/);
  appDb.ensureStatementPendingBillSupport();
  appDb.ensureStatementPendingBillSupport();
  const [saved] = repository.listByTemplates([1]);
  assert.deepEqual([saved.uid, saved.reversalAlone], ['', []]);
  repository.saveBatch([{ ...saved, uid: 'u1', reversalAlone: ['["ACC1","USD"]'] }]);
  assert.deepEqual(repository.listByTemplates([1]).map((item) => [item.uid, item.reversalAlone]), [['u1', ['["ACC1","USD"]']]]);
});

test('写入与读回：快照、布尔值与空值都还原；同一笔（模板 + 识别值 + 账户 + 币种）只能有一条', (t) => {
  const repository = open(t).statementPendingBills();
  const [{ id }] = repository.saveBatch([record('X')], { batchId: 'b1', now: '2026-12-18T01:00:00.000Z' });
  const saved = repository.get(id);
  assert.deepEqual([saved.billed, saved.pendingSource, saved.finalSource, saved.outputRows, saved.reversalRows, saved.recordedAt, saved.resolvedAt],
    [true, { 流水号: 'X', 状态: 'pending' }, null, [{ BillDate: '2026-12-18', 'Credit Amount': '100' }], [], '2026-12-18T01:00:00.000Z', '']);
  assert.throws(() => repository.saveBatch([record('Y'), record('X')]), /UNIQUE/);
  assert.equal(repository.listAll().length, 1, '同一批里有一条写不进时整批不写');
  repository.saveBatch([record('X', { currency: 'EUR' }), record('X', { merchantId: 'ACC2' }), record('X', { templateId: 2 })]);
  assert.equal(repository.listAll().length, 4);
});

test('更新：保留首次记录时间；重复写入同一结论时变更时间不变', (t) => {
  const repository = open(t).statementPendingBills();
  const [{ id }] = repository.saveBatch([record('X')], { batchId: 'b1', now: '2026-12-18T01:00:00.000Z' });
  const reversed = () => ({ ...repository.get(id), status: 'resolved', resolution: 'reversed', reversalDate: '2026-12-20', reversalRows: [{ BillDate: '2026-12-20' }] });
  repository.saveBatch([reversed()], { batchId: 'b2', now: '2026-12-20T01:00:00.000Z' });
  repository.saveBatch([reversed()], { batchId: 'b3', now: '2026-12-21T01:00:00.000Z' });
  const saved = repository.get(id);
  assert.deepEqual([saved.recordedAt, saved.resolvedAt, saved.reversalRows], ['2026-12-18T01:00:00.000Z', '2026-12-20T01:00:00.000Z', [{ BillDate: '2026-12-20' }]]);
});

test('撤回：新增的删掉、更新的还原；期间被人工标记过的保留', (t) => {
  const repository = open(t).statementPendingBills();
  const [first, second] = repository.saveBatch([record('X'), record('Y')], { batchId: 'b1', now: '2026-12-18T01:00:00.000Z' });
  const original = repository.get(first.id);
  const before = repository.saveBatch([
    { ...repository.get(first.id), status: 'resolved', resolution: 'cleared' },
    { ...repository.get(second.id), reviewReason: 'amount-mismatch' },
    record('Z')
  ], { batchId: 'b2', now: '2026-12-19T01:00:00.000Z' });
  assert.equal(repository.markHandled(second.id, '2026-12-19T02:00:00.000Z'), true);
  repository.restore(before);
  assert.deepEqual(repository.get(first.id), original);
  assert.equal(repository.get(second.id).resolution, 'handled');
  assert.equal(repository.listAll({ query: 'Z' }).length, 0);
  // 再撤回一次没有变化
  repository.restore(before);
  assert.deepEqual(repository.get(first.id), original);
});

test('标记已处理：只改未消除的记录，明细快照留底', (t) => {
  const repository = open(t).statementPendingBills();
  const [{ id }] = repository.saveBatch([record('X')]);
  assert.equal(repository.markHandled(id), true);
  assert.equal(repository.markHandled(id), false);
  assert.deepEqual([repository.get(id).status, repository.get(id).pendingSource.流水号], ['resolved', 'X']);
  assert.equal(repository.listOpen([1]).length, 0);
});

test('查询：按状态、日期、账户号或识别值过滤，通配符按字面查；分页给出总数', (t) => {
  const repository = open(t).statementPendingBills();
  repository.saveBatch([
    record('TX_1'), record('TX21', { billDate: '2026-12-19' }), record('TX3', { merchantId: 'ACC9' }), record('OTHER', { templateId: 2 }),
    record('DONE', { status: 'resolved', resolution: 'cleared' })
  ]);
  const labels = (query) => repository.listPage({ templateId: 1, status: 'open', ...query }).rows.map((row) => row.identityLabel).sort();
  assert.deepEqual(labels({}), ['TX21', 'TX3', 'TX_1']);
  assert.deepEqual(labels({ date: '2026-12-19' }), ['TX21']);
  assert.deepEqual([labels({ query: 'ACC9' }), labels({ query: 'TX_1' }), labels({ query: '%' })], [['TX3'], ['TX_1'], []]);
  const page = repository.listPage({ templateId: 1, status: 'open', offset: 2, limit: 2 });
  assert.deepEqual([page.total, page.rows.length], [3, 1]);
  assert.ok(!Object.hasOwn(page.rows[0], 'pendingSource'), '列表不带明细快照');
  assert.deepEqual(repository.countByStatus(1), { open: 3, resolved: 1 });
});

test('保存映射：设置随映射写入，不传时保持原值；识别值同一事务更新，两条互换也不撞唯一索引', (t) => {
  const appDb = open(t);
  const { id: templateId } = appDb.upsertTemplate({ name: 'DEMO-US', sourceFileName: 'a.xlsx', headers: ['日期', '流水号', '参考号', '状态'] });
  const repository = appDb.statementPendingBills();
  const [x, y] = repository.saveBatch([record('X', { templateId }), record('Y', { templateId })]);
  const mappings = [{ templateField: 'BillDate', mappedField: '日期', mappedFields: ['日期'] }];
  const save = (options) => appDb.saveMappings(templateId, mappings, [], [], undefined, null, options);
  save({ pendingBillConfig: CONFIG });
  assert.deepEqual(appDb.getTemplate(templateId).pendingBillConfig.identityFields, ['流水号']);
  save({});
  assert.deepEqual(appDb.getTemplate(templateId).pendingBillConfig.identityFields, ['流水号']);
  save({
    pendingBillConfig: { ...CONFIG, identityFields: ['参考号'] },
    pendingBillIdentityUpdates: [{ id: x.id, identityKey: '["Y"]', identityLabel: 'Y' }, { id: y.id, identityKey: '["X"]', identityLabel: 'X' }]
  });
  assert.deepEqual([repository.get(x.id).identityLabel, repository.get(y.id).identityLabel], ['Y', 'X']);
  // 覆盖导入的包里没有设置：清掉
  save({ pendingBillConfig: {} });
  assert.equal(appDb.getTemplate(templateId).pendingBillConfig, null);
});

test('删除模板不删记录', (t) => {
  const appDb = open(t);
  const { id: templateId } = appDb.upsertTemplate({ name: 'DEMO-US', sourceFileName: 'a.xlsx', headers: ['日期', '流水号'] });
  appDb.statementPendingBills().saveBatch([record('X', { templateId })]);
  appDb.deleteTemplate(templateId);
  assert.equal(appDb.statementPendingBills().listAll({ templateId }).length, 1);
});
