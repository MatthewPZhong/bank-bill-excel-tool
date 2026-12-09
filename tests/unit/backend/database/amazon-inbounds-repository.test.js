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

test('制单落库：写入关联表与运行记录，文件转为已制单', (t) => {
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
  assert.deepEqual(
    repo.listLinkRows(db).rows.map((row) => [row.batchNo, row.ref, row.sellerId, row.usd]),
    [['000001', '20260910', 'SELLER', '12.5'], ['000002', '20260910', 'SELLER', '12.5'], ['000003', '20260910', 'SELLER', '12.5']]
  );
  assert.deepEqual([repo.countLinkRowsByRun(db, 1), repo.countLinkRowsByRun(db, 99)], [3, 0]);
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

test('关联表分页取数：总数、偏移与每页行数', (t) => {
  const db = openDb(t);
  repo.applyRun(db, {
    kind: 'run', fxRate: '80', ref: '20260910', createdAt: 'x', historyOperation: 'remake',
    inserts: [linkRow('000001'), linkRow('000002'), linkRow('000003')]
  });
  const page = repo.listLinkRows(db, { offset: 1, limit: 1 });
  assert.deepEqual([page.total, page.offset, page.rows.map((row) => row.batchNo)], [3, 1, ['000002']]);
  assert.deepEqual(repo.listLinkRows(db, { offset: 5 }).rows, []);
  // 按 id 取：结果按 Batch # 排，不存在的 id 不返回。
  const ids = repo.listAllLinkRows(db).map((row) => row.id);
  assert.deepEqual(repo.listLinkRowsByIds(db, [ids[2], 9999, ids[0]]).map((row) => row.batchNo), ['000001', '000003']);
  assert.deepEqual(repo.listLinkRowsByIds(db, []), []);
  assert.deepEqual(repo.pageOf({ offset: -3, limit: 0 }), repo.pageOf());
});

test('已脱离关联表的原始行：只列已制单文件里没有关联表行的，带上它离开关联表时的最后一份快照', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db);
  // 再入库一个还没制单的文件：它的行不算"脱离"。
  repo.insertRawFiles(db, { files: [rawFile('c.csv', ['c1'])], importedAt: '2026-09-11 09:00:00', expectedRevision: applied.revision });
  assert.deepEqual(repo.listDetachedRawRows(db), []);

  const links = repo.listAllLinkRows(db);
  // 000001 先改金额、再删除；000003 直接删除。
  repo.replaceLinkRows(db, {
    modified: [{ id: links[0].id, row: { ...links[0], payableInr: '900' } }],
    recordedAt: '2026-09-11 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  repo.replaceLinkRows(db, {
    removedIds: [links[0].id, links[2].id],
    recordedAt: '2026-09-11 11:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  const detached = repo.listDetachedRawRows(db);
  assert.deepEqual(
    detached.map((row) => [row.rawRowId, row.rawFileId, row.statementNumber, row.payableInr, row.lastSnapshot.batchNo, row.lastSnapshot.payableInr]),
    [[links[0].rawRowId, links[0].rawFileId, 'ST-a1', '1000', '000001', '900'], [links[2].rawRowId, links[2].rawFileId, 'ST-b1', '1000', '000003', '1000']]
  );
  assert.deepEqual(
    db.prepare('SELECT batch_no AS batchNo, raw_row_id AS rawRowId FROM amazon_inbounds_link_history ORDER BY id').all().map((row) => [row.batchNo, row.rawRowId]),
    [['000001', links[0].rawRowId], ['000001', links[0].rawRowId], ['000003', links[2].rawRowId]]
  );
});

test('原始行在关联表里留过痕的写法：每个原始行不重复地列出，与它现在挂着的那一行相同的不列，原始表删掉后不再列', (t) => {
  const db = openDb(t);
  importAndRun(db);
  assert.deepEqual(repo.listFormerLinkWritings(db), []);
  const links = repo.listAllLinkRows(db);
  const replace = (payload) => repo.replaceLinkRows(db, { updateOperation: 'link-import-update', deleteOperation: 'link-import-delete', ...payload });
  const amounts = () => repo.listFormerLinkWritings(db).map((row) => [row.rawRowId, row.payableInr]);

  // 000001 的金额更正两次（1000 → 900 → 800）：更正前的两份写法留了痕，现在的 800 不列。
  replace({ modified: [{ id: links[0].id, row: { ...links[0], payableInr: '900' } }], recordedAt: '2026-09-11 10:00:00' });
  replace({ modified: [{ id: links[0].id, row: { ...links[0], payableInr: '800' } }], recordedAt: '2026-09-11 10:05:00' });
  assert.deepEqual(amounts(), [[links[0].rawRowId, '1000'], [links[0].rawRowId, '900']]);
  // 只改了汇率、USD、Ref（重新制单就是这样）：业务列没变，不算另一份写法。
  replace({ modified: [{ id: links[1].id, row: { ...links[1], fxRate: '81', usd: '12.35' } }], recordedAt: '2026-09-11 10:10:00' });
  assert.deepEqual(amounts(), [[links[0].rawRowId, '1000'], [links[0].rawRowId, '900']]);
  // 改回 900：900 成了现在的写法，800 成了留痕。
  replace({ modified: [{ id: links[0].id, row: { ...links[0], payableInr: '900' } }], recordedAt: '2026-09-11 10:15:00' });
  assert.deepEqual(amounts(), [[links[0].rawRowId, '1000'], [links[0].rawRowId, '800']]);

  // 从关联表删掉之后，它留过痕的写法全都列出来（已经没有“现在的写法”可比）。
  replace({ removedIds: [links[0].id, links[2].id], recordedAt: '2026-09-11 11:00:00' });
  assert.deepEqual(amounts(), [[links[0].rawRowId, '1000'], [links[0].rawRowId, '900'], [links[0].rawRowId, '800'], [links[2].rawRowId, '1000']]);
  const [first] = repo.listFormerLinkWritings(db);
  assert.deepEqual(plain(first), {
    rawRowId: links[0].rawRowId, storeName: links[0].storeName, amazonSellerId: links[0].amazonSellerId, statementNumber: 'ST-a1',
    shipmentNumber: links[0].shipmentNumber, payableInr: '1000', approvedBy: links[0].approvedBy, approvedOn: links[0].approvedOn
  });

  // 删掉原始表：它的行不在库里了，留痕不再用来认行。
  repo.deleteRawFile(db, { fileId: links[0].rawFileId, expectedRevision: repo.getOverview(db).revision, recordedAt: '2026-09-11 12:00:00', historyOperation: 'raw-file-delete' });
  assert.deepEqual(amounts(), [[links[2].rawRowId, '1000']]);
});

test('留痕表的 raw_row_id 列：旧结构的库启动时补列并按快照回填，重复执行不出错', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE amazon_inbounds_link_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      batch_no TEXT NOT NULL,
      snapshot_json TEXT NOT NULL
    );
    INSERT INTO amazon_inbounds_link_history (operation, recorded_at, batch_no, snapshot_json)
    VALUES ('link-import-delete', 'x', '000001', '{"batchNo":"000001","rawRowId":7}'),
           ('link-import-delete', 'x', '000002', '{"batchNo":"000002","rawRowId":null}');
  `);
  ensureAmazonInboundsSupport(db);
  ensureAmazonInboundsSupport(db);
  assert.deepEqual(
    db.prepare('SELECT batch_no AS batchNo, raw_row_id AS rawRowId FROM amazon_inbounds_link_history ORDER BY id').all().map((row) => [row.batchNo, row.rawRowId]),
    [['000001', 7], ['000002', null]]
  );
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

  // 只看量不读明细；【查看】只取前几行，行数仍是整份的。
  assert.deepEqual(repo.summarizeRawFilesByImportedDate(db, { startDate: '2026-09-10', endDate: '2026-09-11' }), { fileCount: 2, rowCount: 3 });
  assert.deepEqual(repo.summarizeRawFilesByImportedDate(db, { startDate: '2026-09-12', endDate: '2026-09-30' }), { fileCount: 0, rowCount: 0 });
  const fileId = repo.listRawFiles(db, { query: 'PS-002' })[0].id;
  const preview = repo.getRawFile(db, fileId, { limit: 1 });
  assert.deepEqual([preview.file.rowCount, preview.rows.map((row) => row.statementNumber)], [2, ['ST-b1']]);
  assert.deepEqual(repo.getRawFile(db, fileId, { limit: 0 }).rows, []);
  assert.equal(repo.getRawFile(db, fileId).rows.length, 2);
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
