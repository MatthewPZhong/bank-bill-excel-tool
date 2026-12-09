'use strict';

// Amazon Inbounds单管理：导入比对（全新 / 混合 / 批内重复 / 已导入未制单 / 重新制单）与回导关联表的差异。
const assert = require('node:assert/strict');
const test = require('node:test');

const { IMPORT_KIND, classifyImport } = require('../../../../src/backend/amazon-inbounds/import-plan');
const { diffLinkRows } = require('../../../../src/backend/amazon-inbounds/link-import');

const file = (fileName, fingerprints) => ({
  fileName,
  rows: fingerprints.map((fingerprint, index) => ({ rowNumber: index + 2, fingerprint }))
});
const stored = (entries) => new Map(entries.map(([fingerprint, rawRowId, fileStatus]) => [
  fingerprint, { rawRowId, fileId: 1, fileName: 'old.csv', fileStatus }
]));

test('全部是新数据时可以入库，并给出各文件行数', () => {
  const plan = classifyImport([file('a.csv', ['f1', 'f2']), file('b.xlsx', ['f3'])], stored([['x', 9, 'linked']]));
  assert.equal(plan.kind, IMPORT_KIND.NEW);
  assert.equal(plan.totalRows, 3);
  assert.deepEqual(plan.files, [
    { fileName: 'a.csv', rowCount: 2, existingRows: 0, newRows: 2 },
    { fileName: 'b.xlsx', rowCount: 1, existingRows: 0, newRows: 1 }
  ]);
});

test('新旧混合时阻断，明细按文件列出一致与不一致的行数', () => {
  const plan = classifyImport([file('a.csv', ['f1', 'f2']), file('b.csv', ['f3'])], stored([['f1', 1, 'linked']]));
  assert.equal(plan.kind, IMPORT_KIND.MIXED);
  assert.deepEqual(plan.detailLines, [
    'a.csv：与之前导入的原始表一致 1 行，不一致 1 行',
    'b.csv：与之前导入的原始表一致 0 行，不一致 1 行'
  ]);
});

test('同一次导入里有完全相同的行时阻断，优先于其他结论', () => {
  const plan = classifyImport([file('a.csv', ['f1', 'f2']), file('b.csv', ['f2'])], stored([['f1', 1, 'linked'], ['f2', 2, 'linked']]));
  assert.equal(plan.kind, IMPORT_KIND.BATCH_DUPLICATE);
  assert.deepEqual(plan.detailLines, ['b.csv 第 2 行 与 a.csv 第 3 行 完全相同']);
});

test('全部一致且都已制单时进入重新制单，带上对应的库内行', () => {
  const plan = classifyImport([file('renamed.xlsx', ['f2', 'f1'])], stored([['f1', 11, 'linked'], ['f2', 12, 'linked'], ['f3', 13, 'linked']]));
  assert.equal(plan.kind, IMPORT_KIND.REMAKE);
  assert.deepEqual(plan.rawRowIds, [12, 11]);
});

test('全部一致但有行还没制单时不进入重新制单', () => {
  const allPending = classifyImport([file('a.csv', ['f1', 'f2'])], stored([['f1', 1, 'pending'], ['f2', 2, 'pending']]));
  assert.equal(allPending.kind, IMPORT_KIND.EXISTING_PENDING);
  assert.equal(allPending.pendingRows, 2);
  const partly = classifyImport([file('a.csv', ['f1', 'f2'])], stored([['f1', 1, 'linked'], ['f2', 2, 'pending']]));
  assert.equal(partly.kind, IMPORT_KIND.EXISTING_PENDING);
  assert.equal(partly.pendingRows, 1);
});

const link = (batchNo, overrides = {}) => ({
  fileName: 'a.csv', storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: `ST${batchNo}`, shipmentNumber: 'SH001',
  payableInr: '1000', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00', batchNo, fxRate: '80', usd: '12.5',
  sellerId: 'SELLER001', ref: '20260910', ...overrides
});

test('回导关联表按 Batch # 分出新增、修改、删除、不变', () => {
  const current = [{ id: 1, ...link('000001') }, { id: 2, ...link('000002') }, { id: 3, ...link('000003') }];
  const diff = diffLinkRows(current, [link('000001'), link('000002', { fxRate: '100', usd: '10' }), link('000009')]);
  assert.deepEqual(diff.summary, { currentRows: 3, incomingRows: 3, added: 1, modified: 1, removed: 1, unchanged: 1, usdMismatch: 0 });
  assert.deepEqual(diff.added.map((row) => row.batchNo), ['000009']);
  assert.deepEqual(diff.modified.map((item) => [item.id, item.before.usd, item.after.usd]), [[2, '12.5', '10']]);
  assert.deepEqual(diff.removed.map((row) => row.id), [3]);
});

test('回导关联表里 USD 与 INR÷汇率 的结果不一致的行只计数', () => {
  const diff = diffLinkRows([], [link('000001'), link('000002', { usd: '12.49' }), link('000003', { payableInr: '1000.4', usd: '12.51' })]);
  assert.equal(diff.summary.usdMismatch, 1);
  assert.equal(diff.summary.added, 3);
});

test('只有内部字段不同、13 个字段都相同的行算不变', () => {
  const diff = diffLinkRows([{ id: 5, rawRowId: 8, runId: 2, ...link('000001') }], [{ rowNumber: 2, ...link('000001') }]);
  assert.deepEqual([diff.summary.unchanged, diff.summary.modified], [1, 0]);
});

// 库内一行：Batch # 为 batchNo，由原始行 rawRowId 制单生成。业务列里只有 StatementNumber 随 key 变化。
const owned = (id, batchNo, key, rawRowId) => ({ id, rawRowId, rawFileId: 5, runId: 2, ...link(batchNo, { statementNumber: `ST-${key}` }) });
const lineage = (row) => [row.batchNo, row.rawRowId, row.rawFileId, row.runId];

test('只改了 Batch # 的行沿用原来源：算一删一增，但新增的行仍挂在原来的原始行上', () => {
  const diff = diffLinkRows([owned(1, '000001', 'a', 11), owned(2, '000002', 'b', 12)], [
    link('000001', { statementNumber: 'ST-a' }),
    link('000050', { statementNumber: 'ST-b', fxRate: '100', usd: '10' })
  ]);
  assert.deepEqual([diff.summary.added, diff.summary.removed, diff.summary.modified, diff.summary.unchanged], [1, 1, 0, 1]);
  assert.deepEqual(diff.added.map(lineage), [['000050', 12, 5, 2]]);
  assert.deepEqual(diff.removed.map((row) => row.id), [2]);
});

test('删掉中间一行后把后面的行重新排号：来源跟着内容走，被删行的来源不留给别的行', () => {
  const current = [owned(1, '000001', 'a', 11), owned(2, '000002', 'b', 12), owned(3, '000003', 'c', 13)];
  const diff = diffLinkRows(current, [link('000001', { statementNumber: 'ST-a' }), link('000002', { statementNumber: 'ST-c' })]);
  assert.deepEqual([diff.summary.modified, diff.summary.removed, diff.summary.unchanged], [1, 1, 1]);
  assert.deepEqual(diff.modified.map((item) => [item.id, ...lineage(item.after)]), [[2, '000002', 13, 5, 2]]);
  assert.deepEqual(diff.removed.map((row) => row.id), [3]);
});

test('同一个 Batch # 下更正了金额等业务列时来源保留；两行内容互换时来源跟着互换', () => {
  const current = [owned(1, '000001', 'a', 11), owned(2, '000002', 'b', 12)];
  const edited = diffLinkRows(current, [link('000001', { statementNumber: 'ST-a', payableInr: '999', usd: '12.49' }), link('000002', { statementNumber: 'ST-b' })]);
  assert.deepEqual(edited.modified.map((item) => [item.id, ...lineage(item.after)]), [[1, '000001', 11, 5, 2]]);

  const swapped = diffLinkRows(current, [link('000001', { statementNumber: 'ST-b' }), link('000002', { statementNumber: 'ST-a' })]);
  assert.deepEqual(swapped.modified.map((item) => [item.id, ...lineage(item.after)]), [[1, '000001', 12, 5, 2], [2, '000002', 11, 5, 2]]);
});

test('手工新增的行没有来源；原行的来源被改号后的行带走时，占用原 Batch # 的新内容也没有来源', () => {
  const diff = diffLinkRows([owned(1, '000001', 'a', 11)], [
    link('000001', { statementNumber: 'ST-manual' }),
    link('000009', { statementNumber: 'ST-a' }),
    link('000010', { statementNumber: 'ST-other' })
  ]);
  assert.deepEqual(diff.modified.map((item) => [item.id, ...lineage(item.after)]), [[1, '000001', null, null, null]]);
  assert.deepEqual(diff.added.map(lineage), [['000009', 11, 5, 2], ['000010', null, null, null]]);
});

// 已不在关联表里的原始行：原始表里的业务列，加上它离开关联表时的快照。
const detached = (rawRowId, key, snapshot = null) => ({
  rawRowId, rawFileId: 5, storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: `ST-${key}`, shipmentNumber: 'SH001',
  payableInr: '1000', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00', lastSnapshot: snapshot
});

test('恢复回来的旧行占着另一笔现在用的 Batch #：先按内容认回自己的原始行，不接手那一笔的来源', () => {
  // A（原始行 11）原来是 000002，被删掉；之后 B（原始行 12）制单时复用了 000002。现在把含 A、不含 B 的旧表导回来。
  const current = [owned(1, '000001', 'x', 10), { ...owned(2, '000002', 'b', 12), runId: 3 }];
  const sources = [detached(11, 'a', { ...link('000002', { statementNumber: 'ST-a' }), runId: 2 })];
  const diff = diffLinkRows(current, [link('000001', { statementNumber: 'ST-x' }), link('000002', { statementNumber: 'ST-a' })], sources);
  assert.deepEqual(diff.conflicts, []);
  assert.deepEqual(diff.modified.map((item) => [item.id, ...lineage(item.after)]), [[2, '000002', 11, 5, 2]]);

  // 没有可认回的原始行时，同一个 Batch # 下改了业务列仍按更正处理，保留来源。
  const corrected = diffLinkRows(current, [link('000001', { statementNumber: 'ST-x' }), link('000002', { statementNumber: 'ST-b', payableInr: '900', usd: '11.25' })], sources);
  assert.deepEqual(corrected.modified.map((item) => [item.id, ...lineage(item.after)]), [[2, '000002', 12, 5, 3]]);
});

test('已脱离的原始行按原始表的写法或离开时的写法认回；多个候选时记冲突', () => {
  const snapshot = { ...link('000004', { statementNumber: 'ST-a', payableInr: '900' }), runId: 2 };
  const sources = [detached(11, 'a', snapshot)];
  const byRaw = diffLinkRows([], [link('000009', { statementNumber: 'ST-a' })], sources);
  assert.deepEqual(byRaw.added.map(lineage), [['000009', 11, 5, 2]]);
  const bySnapshot = diffLinkRows([], [link('000009', { statementNumber: 'ST-a', payableInr: '900', usd: '11.25' })], sources);
  assert.deepEqual(bySnapshot.added.map(lineage), [['000009', 11, 5, 2]]);

  const both = diffLinkRows([], [link('000008', { statementNumber: 'ST-a' }), link('000009', { statementNumber: 'ST-a', payableInr: '900', usd: '11.25' })], sources);
  assert.deepEqual(both.conflicts.map((item) => [item.kind, item.batchNos]), [['detached', ['000008', '000009']]]);
  assert.equal(both.conflictLines.length, 1);

  const renumbered = diffLinkRows(
    [owned(1, '000001', 'a', 11), owned(2, '000002', 'a', 12)],
    [link('000007', { statementNumber: 'ST-a' }), link('000008', { statementNumber: 'ST-a' })]
  );
  assert.deepEqual(renumbered.conflicts.map((item) => [item.kind, item.batchNos, item.sourceBatchNos]), [['renumbered', ['000007', '000008'], ['000001', '000002']]]);
});
