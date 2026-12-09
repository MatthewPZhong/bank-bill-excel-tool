'use strict';

// Amazon Inbounds单管理仓储：入库、制单 / 重新制单落库、修订号过期回滚、级联删除、关联表整表替换、留痕、查询。
const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const { ensureAmazonInboundsSupport } = require('../../../../src/backend/database/migrations');
const repo = require('../../../../src/backend/database/amazon-inbounds-repository');

// node:sqlite 返回的行对象没有原型，深比较前先转成普通对象。
const plain = (value) => JSON.parse(JSON.stringify(value));

function openDb(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  ensureAmazonInboundsSupport(db);
  return db;
}

const rawRow = (ordinal, key) => ({
  ordinal, seqText: String(ordinal), storeName: '测试店铺', amazonSellerId: `SELLER-${key}`, statementNumber: `ST-${key}`,
  shipmentNumber: 'SH001', payableInr: '1000', approvedBy: 'Tester', approvedOnText: 'Sep  5 2026  5:32AM',
  approvedOn: '2026-09-05T05:32:00', fingerprint: `fp-${key}`
});
const rawFile = (fileName, keys) => ({ fileName, rows: keys.map((key, index) => rawRow(index + 1, key)) });
const linkRow = (batchNo, overrides = {}) => ({
  batchNo, fileName: 'a.csv', storeName: '测试店铺', amazonSellerId: 'SELLER', statementNumber: `ST-${batchNo}`,
  shipmentNumber: 'SH001', payableInr: '1000', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00',
  fxRate: '80', usd: '12.5', sellerId: 'SELLER', ref: '20260910', ...overrides
});

// 入库两个文件并对全部待制单行制单，返回落库结果。
function importAndRun(db, files = [rawFile('a.csv', ['a1', 'a2']), rawFile('b.csv', ['b1'])]) {
  const imported = repo.insertRawFiles(db, { files, importedAt: '2026-09-10 09:00:00' });
  const pending = repo.listPendingRawRows(db);
  const applied = repo.applyRun(db, {
    expectedRevision: imported.revision,
    kind: 'run', fxRate: '80', ref: '20260910', createdAt: '2026-09-10 09:05:00', historyOperation: 'remake',
    inserts: pending.map((row, index) => linkRow(String(index + 1).padStart(6, '0'), {
      fileName: row.fileName, statementNumber: row.statementNumber, rawRowId: row.id, rawFileId: row.fileId
    })),
    linkedFileIds: pending.map((row) => row.fileId)
  });
  return { imported, pending, applied };
}

test('建表可重复执行，空库修订号为 0、没有 Batch #', (t) => {
  const db = openDb(t);
  ensureAmazonInboundsSupport(db);
  assert.deepEqual(repo.getOverview(db), {
    revision: 0, pendingFileCount: 0, pendingRowCount: 0, rawFileCount: 0, linkRowCount: 0, maxBatchNumber: 0
  });
});

test('原始表入库后为待制单，按文件导入顺序和行序取出，修订号加 1', (t) => {
  const db = openDb(t);
  const result = repo.insertRawFiles(db, { files: [rawFile('b.csv', ['b1']), rawFile('a.csv', ['a1', 'a2'])], importedAt: '2026-09-10 09:00:00' });
  assert.equal(result.rowCount, 3);
  assert.equal(result.revision, 1);
  assert.deepEqual(repo.listPendingRawRows(db).map((row) => [row.fileName, row.ordinal, row.statementNumber]), [
    ['b.csv', 1, 'ST-b1'], ['a.csv', 1, 'ST-a1'], ['a.csv', 2, 'ST-a2']
  ]);
  const found = repo.findRawRowsByFingerprints(db, ['fp-a2', 'fp-none', 'fp-a2']);
  assert.deepEqual([...found.keys()], ['fp-a2']);
  assert.equal(found.get('fp-a2').fileStatus, 'pending');
  assert.equal(found.get('fp-a2').fileName, 'a.csv');
});

test('入库的行有一行已在库内时整批回滚，不留下半个文件', (t) => {
  const db = openDb(t);
  repo.insertRawFiles(db, { files: [rawFile('a.csv', ['a1'])], importedAt: '2026-09-10 09:00:00' });
  assert.throws(() => repo.insertRawFiles(db, { files: [rawFile('new.csv', ['n1']), rawFile('dup.csv', ['n2', 'a1'])], importedAt: '2026-09-10 10:00:00' }), /UNIQUE/);
  const overview = repo.getOverview(db);
  assert.deepEqual([overview.rawFileCount, overview.pendingRowCount, overview.revision], [1, 1, 1]);
});

test('制单落库：写入关联表与运行记录，文件转为已制单，结果表由关联表派生', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db);
  assert.deepEqual(applied.run, {
    id: 1, kind: 'run', fxRate: '80', ref: '20260910', createdAt: '2026-09-10 09:05:00', rowCount: 3,
    batchFrom: '000001', batchTo: '000003', insertedRows: 3, updatedRows: 0
  });
  assert.equal(applied.revision, 2);
  const overview = repo.getOverview(db);
  assert.deepEqual([overview.pendingFileCount, overview.pendingRowCount, overview.linkRowCount, overview.maxBatchNumber], [0, 0, 3, 3]);
  assert.deepEqual(repo.listRawFiles(db).map((file) => [file.fileName, file.status, file.linkRowCount]), [['b.csv', 'linked', 1], ['a.csv', 'linked', 2]]);
  assert.deepEqual(plain(repo.listResultRows(db).rows), [
    { batchNo: '000001', ref: '20260910', sellerId: 'SELLER', usd: '12.5' },
    { batchNo: '000002', ref: '20260910', sellerId: 'SELLER', usd: '12.5' },
    { batchNo: '000003', ref: '20260910', sellerId: 'SELLER', usd: '12.5' }
  ]);
  assert.deepEqual(repo.listLinkRowsByRun(db, 1).map((row) => row.batchNo), ['000001', '000002', '000003']);
  assert.deepEqual(repo.getRun(db, 1).batchTo, '000003');
  assert.equal(repo.getRun(db, 99), null);
});

test('修订号过期时制单整体回滚，不写关联表、不改文件状态', (t) => {
  const db = openDb(t);
  const imported = repo.insertRawFiles(db, { files: [rawFile('a.csv', ['a1'])], importedAt: '2026-09-10 09:00:00' });
  repo.insertRawFiles(db, { files: [rawFile('b.csv', ['b1'])], importedAt: '2026-09-10 09:01:00' });
  const pending = repo.listPendingRawRows(db);
  assert.throws(() => repo.applyRun(db, {
    expectedRevision: imported.revision, kind: 'run', fxRate: '80', ref: '20260910', createdAt: 'x', historyOperation: 'remake',
    inserts: [linkRow('000001', { rawRowId: pending[0].id, rawFileId: pending[0].fileId })], linkedFileIds: [pending[0].fileId]
  }), (error) => error instanceof repo.AmazonInboundsStateChangedError && error.code === 'state-changed');
  const overview = repo.getOverview(db);
  assert.deepEqual([overview.linkRowCount, overview.pendingFileCount, overview.revision], [0, 2, 2]);
  assert.equal(repo.getRun(db, 1), null);
});

test('重新制单落库：只覆盖汇率、USD、Ref，Batch # 与其余列不变，原值留痕', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db, [rawFile('a.csv', ['a1', 'a2'])]);
  const [first, second] = repo.listAllLinkRows(db);
  const remade = repo.applyRun(db, {
    expectedRevision: applied.revision, kind: 'remake', fxRate: '100', ref: '20260915', createdAt: '2026-09-15 08:00:00',
    historyOperation: 'remake',
    updates: [{ id: second.id, fxRate: '100', usd: '10', ref: '20260915' }],
    inserts: [linkRow('000003', { statementNumber: 'ST-new' })]
  });
  assert.deepEqual([remade.run.rowCount, remade.run.batchFrom, remade.run.batchTo, remade.run.updatedRows, remade.run.insertedRows], [2, '000002', '000003', 1, 1]);
  const rows = repo.listAllLinkRows(db);
  assert.deepEqual(plain(rows[0]), plain(first));
  assert.deepEqual(plain(rows[1]), { ...second, fxRate: '100', usd: '10', ref: '20260915', runId: remade.run.id, updatedAt: '2026-09-15 08:00:00' });
  assert.deepEqual(repo.listLinkRowsByRun(db, remade.run.id).map((row) => row.batchNo), ['000002', '000003']);
  const history = repo.listLinkHistory(db);
  assert.equal(history.length, 1);
  assert.deepEqual([history[0].operation, history[0].batchNo, history[0].snapshot.usd, history[0].snapshot.ref], ['remake', '000002', '12.5', '20260910']);
});

test('重新制单要覆盖的行已不存在时整体回滚', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db, [rawFile('a.csv', ['a1'])]);
  assert.throws(() => repo.applyRun(db, {
    expectedRevision: applied.revision, kind: 'remake', fxRate: '100', ref: '20260915', createdAt: 'x', historyOperation: 'remake',
    updates: [{ id: 999, fxRate: '100', usd: '10', ref: '20260915' }]
  }), repo.AmazonInboundsStateChangedError);
  assert.equal(repo.getRun(db, 2), null);
  assert.equal(repo.countLinkHistory(db), 0);
});

test('Batch # 重复或不是 6 位数字、Ref 不是 8 位数字时数据库拒绝', (t) => {
  const db = openDb(t);
  const apply = (rows) => repo.applyRun(db, { kind: 'run', fxRate: '80', ref: '20260910', createdAt: 'x', historyOperation: 'remake', inserts: rows });
  apply([linkRow('000001')]);
  assert.throws(() => apply([linkRow('000001', { statementNumber: 'other' })]), /UNIQUE/);
  assert.throws(() => apply([linkRow('00002')]), /CHECK/);
  assert.throws(() => apply([linkRow('00002A')]), /CHECK/);
  assert.throws(() => apply([linkRow('000003', { ref: '2026910' })]), /CHECK/);
  assert.equal(repo.getOverview(db).linkRowCount, 1);
});

test('删除原始表文件：连同原始行和由它生成的关联表行一起删，其他行不动，被删的关联表行留痕', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db);
  // 回导时手工加的一行，文件名与 a.csv 相同但不是它制单生成的
  const added = repo.replaceLinkRows(db, {
    expectedRevision: applied.revision, added: [linkRow('000009', { fileName: 'a.csv' })], recordedAt: '2026-09-11 10:00:00',
    updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  const fileA = repo.listRawFiles(db).find((file) => file.fileName === 'a.csv');
  assert.equal(repo.getRawFile(db, fileA.id).file.linkRowCount, 2);
  const deleted = repo.deleteRawFile(db, { fileId: fileA.id, expectedRevision: added.revision, recordedAt: '2026-09-12 10:00:00', historyOperation: 'raw-file-delete' });
  assert.deepEqual([deleted.fileName, deleted.deletedRawRows, deleted.deletedLinkRows], ['a.csv', 2, 2]);
  assert.deepEqual(repo.listAllLinkRows(db).map((row) => [row.batchNo, row.fileName]), [['000003', 'b.csv'], ['000009', 'a.csv']]);
  assert.equal(repo.getRawFile(db, fileA.id), null);
  assert.deepEqual(repo.listLinkHistory(db).map((item) => [item.operation, item.batchNo]), [['raw-file-delete', '000001'], ['raw-file-delete', '000002']]);
  // 删除后同样的行可以重新入库
  assert.equal(repo.findRawRowsByFingerprints(db, ['fp-a1']).size, 0);
  repo.insertRawFiles(db, { files: [rawFile('a.csv', ['a1', 'a2'])], importedAt: '2026-09-12 11:00:00' });
  assert.equal(repo.getOverview(db).pendingRowCount, 2);
});

test('删除不存在的文件或修订号过期时不删除任何数据', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db, [rawFile('a.csv', ['a1'])]);
  const fileId = repo.listRawFiles(db)[0].id;
  assert.throws(() => repo.deleteRawFile(db, { fileId: 999, expectedRevision: applied.revision, recordedAt: 'x', historyOperation: 'raw-file-delete' }), repo.AmazonInboundsStateChangedError);
  assert.throws(() => repo.deleteRawFile(db, { fileId, expectedRevision: applied.revision - 1, recordedAt: 'x', historyOperation: 'raw-file-delete' }), repo.AmazonInboundsStateChangedError);
  assert.equal(repo.getOverview(db).linkRowCount, 1);
});

test('关联表整表替换：删除、修改、新增一次完成；修改的行保留来源与运行 id，原值留痕', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db);
  const [first, second, third] = repo.listAllLinkRows(db);
  const result = repo.replaceLinkRows(db, {
    expectedRevision: applied.revision,
    removedIds: [first.id],
    modified: [{ id: second.id, row: { ...second, payableInr: '2000', usd: '25', storeName: '改名店铺' } }],
    added: [linkRow('000010')],
    recordedAt: '2026-09-11 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  assert.deepEqual([result.removed, result.modified, result.added], [1, 1, 1]);
  const rows = repo.listAllLinkRows(db);
  assert.deepEqual(rows.map((row) => row.batchNo), ['000002', '000003', '000010']);
  assert.deepEqual(plain(rows[0]), { ...second, payableInr: '2000', usd: '25', storeName: '改名店铺', updatedAt: '2026-09-11 10:00:00' });
  assert.deepEqual(plain(rows[1]), plain(third));
  assert.deepEqual([rows[2].rawRowId, rows[2].rawFileId, rows[2].runId], [null, null, null]);
  assert.deepEqual(repo.listLinkHistory(db).map((item) => [item.operation, item.batchNo, item.snapshot.usd]), [
    ['link-import-delete', '000001', '12.5'], ['link-import-update', '000002', '12.5']
  ]);
});

test('整表替换时来源按行上带的值写：两行互换、新增行接手被删行的来源都不撞唯一索引', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db);
  const [first, second, third] = repo.listAllLinkRows(db);
  const lineageOf = (row) => ({ rawRowId: row.rawRowId, rawFileId: row.rawFileId, runId: row.runId });
  repo.replaceLinkRows(db, {
    expectedRevision: applied.revision,
    removedIds: [third.id],
    modified: [
      { id: first.id, row: { ...first, statementNumber: second.statementNumber, ...lineageOf(second) } },
      { id: second.id, row: { ...second, statementNumber: first.statementNumber, ...lineageOf(first) } }
    ],
    added: [linkRow('000050', { fileName: third.fileName, statementNumber: third.statementNumber, ...lineageOf(third) })],
    recordedAt: '2026-09-11 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  assert.deepEqual(
    repo.listAllLinkRows(db).map((row) => [row.batchNo, row.statementNumber, row.rawRowId, row.rawFileId, row.runId]),
    [
      ['000001', second.statementNumber, second.rawRowId, second.rawFileId, second.runId],
      ['000002', first.statementNumber, first.rawRowId, first.rawFileId, first.runId],
      ['000050', third.statementNumber, third.rawRowId, third.rawFileId, third.runId]
    ]
  );
  // 改号后的行仍算在原文件名下，删除原始表时一起带走。
  const fileB = repo.listRawFiles(db).find((file) => file.fileName === 'b.csv');
  assert.equal(fileB.linkRowCount, 1);
  // 修改的行明确带上“没有来源”时清空来源。
  const detached = repo.replaceLinkRows(db, {
    modified: [{ id: first.id, row: { ...first, storeName: '手工改写', rawRowId: null, rawFileId: null, runId: null } }],
    recordedAt: '2026-09-11 11:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  assert.equal(detached.modified, 1);
  assert.deepEqual(repo.listAllLinkRows(db).filter((row) => row.id === first.id).map((row) => [row.rawRowId, row.rawFileId, row.runId]), [[null, null, null]]);
});

test('整表替换时要删除或修改的行已不存在，或修订号过期，整体回滚', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db, [rawFile('a.csv', ['a1'])]);
  const base = { recordedAt: 'x', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete' };
  assert.throws(() => repo.replaceLinkRows(db, { ...base, expectedRevision: applied.revision, removedIds: [999], added: [linkRow('000005')] }), repo.AmazonInboundsStateChangedError);
  assert.throws(() => repo.replaceLinkRows(db, { ...base, expectedRevision: applied.revision + 5, added: [linkRow('000005')] }), repo.AmazonInboundsStateChangedError);
  assert.deepEqual(repo.listAllLinkRows(db).map((row) => row.batchNo), ['000001']);
  assert.equal(repo.getOverview(db).revision, applied.revision);
});

test('关联表与结果表的搜索按列模糊匹配，% 和 _ 按字面处理，分页取数', (t) => {
  const db = openDb(t);
  repo.applyRun(db, {
    kind: 'run', fxRate: '80', ref: '20260910', createdAt: 'x', historyOperation: 'remake',
    inserts: [
      linkRow('000001', { storeName: 'Alpha_Store', sellerId: 'AAA' }),
      linkRow('000002', { storeName: 'AlphaXStore', sellerId: 'BBB' }),
      linkRow('000003', { storeName: '100% Cotton', sellerId: 'CCC', usd: '99.9' })
    ]
  });
  assert.deepEqual(repo.listLinkRows(db, { query: 'alpha' }).rows.map((row) => row.batchNo), ['000001', '000002']);
  assert.deepEqual(repo.listLinkRows(db, { query: 'Alpha_' }).rows.map((row) => row.batchNo), ['000001']);
  assert.deepEqual(repo.listLinkRows(db, { query: '100%' }).rows.map((row) => row.batchNo), ['000003']);
  assert.deepEqual(repo.listLinkRows(db, { query: '20260910-000002' }).rows.map((row) => row.batchNo), ['000002']);
  assert.equal(repo.listLinkRows(db, { query: '  ' }).total, 3);
  // 结果表不看店铺名
  assert.equal(repo.listResultRows(db, { query: 'Cotton' }).total, 0);
  assert.deepEqual(repo.listResultRows(db, { query: 'ccc' }).rows.map((row) => row.batchNo), ['000003']);
  const page = repo.listLinkRows(db, { offset: 1, limit: 1 });
  assert.deepEqual([page.total, page.offset, page.rows.map((row) => row.batchNo)], [3, 1, ['000002']]);
});

test('原始表按文件名搜索，按导入日期区间取文件与行（含首尾）', (t) => {
  const db = openDb(t);
  repo.insertRawFiles(db, { files: [rawFile('PS-001.csv', ['a1'])], importedAt: '2026-09-09 23:59:59' });
  repo.insertRawFiles(db, { files: [rawFile('PS-002.xlsx', ['b1', 'b2'])], importedAt: '2026-09-10 00:00:00' });
  repo.insertRawFiles(db, { files: [rawFile('other.csv', ['c1'])], importedAt: '2026-09-11 12:00:00' });
  assert.deepEqual(repo.listRawFiles(db, { query: 'ps-' }).map((file) => file.fileName), ['PS-002.xlsx', 'PS-001.csv']);
  const ranged = repo.listRawFilesByImportedDate(db, { startDate: '2026-09-10', endDate: '2026-09-11' });
  assert.deepEqual(ranged.map((item) => [item.file.fileName, item.rows.map((row) => row.statementNumber)]), [
    ['PS-002.xlsx', ['ST-b1', 'ST-b2']], ['other.csv', ['ST-c1']]
  ]);
  assert.deepEqual(repo.listRawFilesByImportedDate(db, { startDate: '2026-09-12', endDate: '2026-09-30' }), []);
});

test('重新制单的输入按文件和行序排列，带上各行现有的关联表行', (t) => {
  const db = openDb(t);
  const { applied, pending } = importAndRun(db, [rawFile('a.csv', ['a1', 'a2'])]);
  const [first] = repo.listAllLinkRows(db);
  repo.replaceLinkRows(db, { expectedRevision: applied.revision, removedIds: [first.id], recordedAt: 'x', updateOperation: 'u', deleteOperation: 'd' });
  const items = repo.listRemakeItems(db, [pending[1].id, pending[0].id, pending[1].id]);
  assert.deepEqual(items.map((item) => [item.rawRow.statementNumber, item.rawRow.fileStatus, item.linkRow && item.linkRow.batchNo]), [
    ['ST-a1', 'linked', null], ['ST-a2', 'linked', '000002']
  ]);
});
