'use strict';

// Amazon Inbounds单管理仓储：入库、制单 / 重新制单落库、修订号过期回滚、级联删除、关联表整表替换、留痕、查询，
//   v3.2.32 起的按制单日期编号（键为制单日期 + Batch #）、按日期取数，以及旧库关联表的重建迁移。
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

const BATCH_DATE = '20260910';
const rawRow = (ordinal, key) => ({
  ordinal, seqText: String(ordinal), storeName: '测试店铺', amazonSellerId: `SELLER-${key}`, statementNumber: `ST-${key}`,
  shipmentNumber: 'SH001', payableInr: '1000', approvedBy: 'Tester', approvedOnText: 'Sep  5 2026  5:32AM',
  approvedOn: '2026-09-05T05:32:00', fingerprint: `fp-${key}`
});
const rawFile = (fileName, keys) => ({ fileName, rows: keys.map((key, index) => rawRow(index + 1, key)) });
// Ref = 制单日期 + 4 位 Batch # + "-" + 文件名后 6 位（仓储不校验写法，这里固定一个后缀）。
const linkRow = (batchNo, overrides = {}) => {
  const batchDate = overrides.batchDate || BATCH_DATE;
  return {
    batchDate, batchNo, fileName: 'a.csv', storeName: '测试店铺', amazonSellerId: 'SELLER', statementNumber: `ST-${batchDate}-${batchNo}`,
    shipmentNumber: 'SH001', payableInr: '1000', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00',
    fxRate: '80', usd: '12.5', sellerId: 'SELLER', ref: `${batchDate}${batchNo}-000123`, ...overrides
  };
};
const keyOf = (row) => [row.batchDate, row.batchNo];

// 入库两个文件并对全部待制单行制单，返回落库结果。
function importAndRun(db, files = [rawFile('a.csv', ['a1', 'a2']), rawFile('b.csv', ['b1'])]) {
  const imported = repo.insertRawFiles(db, { files, importedAt: '2026-09-10 09:00:00' });
  const pending = repo.listPendingRawRows(db);
  const applied = repo.applyRun(db, {
    expectedRevision: imported.revision,
    kind: 'run', fxRate: '80', ref: BATCH_DATE, createdAt: '2026-09-10 09:05:00', historyOperation: 'remake',
    inserts: pending.map((row, index) => linkRow(String(index + 1).padStart(4, '0'), {
      fileName: row.fileName, statementNumber: row.statementNumber, rawRowId: row.id, rawFileId: row.fileId
    })),
    linkedFileIds: pending.map((row) => row.fileId)
  });
  return { imported, pending, applied };
}

function applyInserts(db, rows, ref = BATCH_DATE) {
  return repo.applyRun(db, { kind: 'run', fxRate: '80', ref, createdAt: 'x', historyOperation: 'remake', inserts: rows });
}

test('建表可重复执行，空库修订号为 0、没有 Batch #', (t) => {
  const db = openDb(t);
  // 新库建出来就是新结构，再次执行不需要重建。
  assert.deepEqual(ensureAmazonInboundsSupport(db), { status: 'skipped' });
  assert.deepEqual(repo.getOverview(db), {
    revision: 0, pendingFileCount: 0, pendingRowCount: 0, rawFileCount: 0, linkRowCount: 0
  });
  assert.equal(repo.getMaxBatchNumber(db, BATCH_DATE), 0);
});

test('原始表入库后为待制单，按文件导入顺序和行序取出，修订号加 1', (t) => {
  const db = openDb(t);
  const result = repo.insertRawFiles(db, { files: [rawFile('b.csv', ['b1']), rawFile('a.csv', ['a1', 'a2'])], importedAt: '2026-09-10 09:00:00' });
  assert.equal(result.rowCount, 3);
  assert.equal(result.revision, 1);
  assert.deepEqual(repo.listPendingRawRows(db).map((row) => [row.fileName, row.ordinal, row.statementNumber]), [
    ['b.csv', 1, 'ST-b1'], ['a.csv', 1, 'ST-a1'], ['a.csv', 2, 'ST-a2']
  ]);
  assert.deepEqual(repo.listPendingRawFiles(db).map((file) => [file.fileName, file.rowCount]), [['b.csv', 1], ['a.csv', 2]]);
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
    id: 1, kind: 'run', fxRate: '80', ref: BATCH_DATE, createdAt: '2026-09-10 09:05:00', rowCount: 3,
    batchFrom: '20260910-0001', batchTo: '20260910-0003', insertedRows: 3, updatedRows: 0
  });
  assert.equal(applied.revision, 2);
  const overview = repo.getOverview(db);
  assert.deepEqual([overview.pendingFileCount, overview.pendingRowCount, overview.linkRowCount], [0, 0, 3]);
  assert.deepEqual([repo.getMaxBatchNumber(db, BATCH_DATE), repo.getMaxBatchNumber(db, '20260911')], [3, 0]);
  assert.deepEqual(repo.listRawFiles(db).map((file) => [file.fileName, file.status, file.linkRowCount]), [['b.csv', 'linked', 1], ['a.csv', 'linked', 2]]);
  assert.deepEqual(repo.listPendingRawFiles(db), []);
  assert.deepEqual(
    repo.listLinkRows(db).rows.map((row) => [row.batchDate, row.batchNo, row.ref, row.sellerId, row.usd]),
    [
      [BATCH_DATE, '0001', '202609100001-000123', 'SELLER', '12.5'],
      [BATCH_DATE, '0002', '202609100002-000123', 'SELLER', '12.5'],
      [BATCH_DATE, '0003', '202609100003-000123', 'SELLER', '12.5']
    ]
  );
  assert.deepEqual([repo.countLinkRowsByRun(db, 1), repo.countLinkRowsByRun(db, 99)], [3, 0]);
  assert.deepEqual(
    [repo.linkRowRangeByRun(db, 1), repo.linkRowRangeByRun(db, 99)],
    [{ total: 3, first: `${BATCH_DATE}-0001`, last: `${BATCH_DATE}-0003` }, { total: 0, first: null, last: null }]
  );
  assert.deepEqual(repo.listLinkRowsByRun(db, 1).map((row) => row.batchNo), ['0001', '0002', '0003']);
  assert.deepEqual([repo.getRun(db, 1).ref, repo.getRun(db, 1).batchFrom, repo.getRun(db, 1).batchTo], [BATCH_DATE, '20260910-0001', '20260910-0003']);
  assert.equal(repo.getRun(db, 99), null);
});

test('修订号过期时制单整体回滚，不写关联表、不改文件状态', (t) => {
  const db = openDb(t);
  const imported = repo.insertRawFiles(db, { files: [rawFile('a.csv', ['a1'])], importedAt: '2026-09-10 09:00:00' });
  repo.insertRawFiles(db, { files: [rawFile('b.csv', ['b1'])], importedAt: '2026-09-10 09:01:00' });
  const pending = repo.listPendingRawRows(db);
  assert.throws(() => repo.applyRun(db, {
    expectedRevision: imported.revision, kind: 'run', fxRate: '80', ref: BATCH_DATE, createdAt: 'x', historyOperation: 'remake',
    inserts: [linkRow('0001', { rawRowId: pending[0].id, rawFileId: pending[0].fileId })], linkedFileIds: [pending[0].fileId]
  }), (error) => error instanceof repo.AmazonInboundsStateChangedError && error.code === 'state-changed');
  const overview = repo.getOverview(db);
  assert.deepEqual([overview.linkRowCount, overview.pendingFileCount, overview.revision], [0, 2, 2]);
  assert.equal(repo.getRun(db, 1), null);
});

test('重新制单落库：已有的行只覆盖汇率、USD，制单日期、Batch #、Ref 与其余列不变，原值留痕；运行记录的起止按 payment_id 跨日期取', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db, [rawFile('a.csv', ['a1', 'a2'])]);
  const [first, second] = repo.listAllLinkRows(db);
  // 隔几天重新制单：已有的行沿用原来的 Ref（payment_id 不变），新行按重新制单那天编号。
  const remade = repo.applyRun(db, {
    expectedRevision: applied.revision, kind: 'remake', fxRate: '100', ref: '20260915', createdAt: '2026-09-15 08:00:00',
    historyOperation: 'remake',
    updates: [{ id: second.id, fxRate: '100', usd: '10', ref: second.ref }],
    inserts: [linkRow('0001', { batchDate: '20260915', statementNumber: 'ST-new' })]
  });
  assert.deepEqual(
    [remade.run.ref, remade.run.rowCount, remade.run.batchFrom, remade.run.batchTo, remade.run.updatedRows, remade.run.insertedRows],
    ['20260915', 2, '20260910-0002', '20260915-0001', 1, 1]
  );
  assert.deepEqual([repo.getRun(db, remade.run.id).batchFrom, repo.getRun(db, remade.run.id).batchTo], ['20260910-0002', '20260915-0001']);
  const rows = repo.listAllLinkRows(db);
  assert.deepEqual(plain(rows[0]), plain(first));
  assert.deepEqual(plain(rows[1]), { ...second, fxRate: '100', usd: '10', runId: remade.run.id, updatedAt: '2026-09-15 08:00:00' });
  assert.deepEqual(keyOf(rows[2]), ['20260915', '0001']);
  assert.deepEqual(repo.listLinkRowsByRun(db, remade.run.id).map(keyOf), [[BATCH_DATE, '0002'], ['20260915', '0001']]);
  const history = repo.listLinkHistory(db);
  assert.equal(history.length, 1);
  assert.deepEqual(
    [history[0].operation, history[0].batchNo, history[0].snapshot.batchDate, history[0].snapshot.usd, history[0].snapshot.ref],
    ['remake', '0002', BATCH_DATE, '12.5', '202609100002-000123']
  );
});

test('重新制单要覆盖的行已不存在时整体回滚', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db, [rawFile('a.csv', ['a1'])]);
  assert.throws(() => repo.applyRun(db, {
    expectedRevision: applied.revision, kind: 'remake', fxRate: '100', ref: '20260915', createdAt: 'x', historyOperation: 'remake',
    updates: [{ id: 999, fxRate: '100', usd: '10', ref: '202609100001-000123' }]
  }), repo.AmazonInboundsStateChangedError);
  assert.equal(repo.getRun(db, 2), null);
  assert.equal(repo.countLinkHistory(db), 0);
});

test('同一制单日期 Batch # 重复、Batch # 不是 4 或 6 位数字、制单日期不是 8 位数字、Ref 为空时数据库拒绝；不同日期可用同一个号', (t) => {
  const db = openDb(t);
  applyInserts(db, [linkRow('0001')]);
  assert.throws(() => applyInserts(db, [linkRow('0001', { statementNumber: 'other' })]), /UNIQUE/);
  // Batch # 每天从 0001 起编：另一天的 0001 不冲突。
  applyInserts(db, [linkRow('0001', { batchDate: '20260911' })]);
  // 之前制单的行保留 6 位全局流水。
  applyInserts(db, [linkRow('000001', { ref: BATCH_DATE })]);
  assert.throws(() => applyInserts(db, [linkRow('00002')]), /CHECK/);
  assert.throws(() => applyInserts(db, [linkRow('002A')]), /CHECK/);
  assert.throws(() => applyInserts(db, [linkRow('0003', { ref: '' })]), /CHECK/);
  assert.throws(() => applyInserts(db, [linkRow('0003', { batchDate: '2026091' })]), /CHECK/);
  assert.throws(() => applyInserts(db, [linkRow('0003', { batchDate: '2026091A' })]), /CHECK/);
  assert.deepEqual(repo.listAllLinkRows(db).map(keyOf), [[BATCH_DATE, '000001'], [BATCH_DATE, '0001'], ['20260911', '0001']]);
});

test('某个制单日期的最大 Batch #：只看这一天的 4 位号，旧行的 6 位全局流水不算', (t) => {
  const db = openDb(t);
  // 升级当天：同一天既有升级前的 6 位号（且字面上比 4 位号大），也有升级后按天编的号。
  applyInserts(db, [linkRow('000999', { ref: BATCH_DATE }), linkRow('0001'), linkRow('0002')]);
  applyInserts(db, [linkRow('0007', { batchDate: '20260911' })]);
  applyInserts(db, [linkRow('000123', { batchDate: '20260912', ref: '20260912' })]);
  assert.deepEqual(
    [BATCH_DATE, '20260911', '20260912', '20260913'].map((date) => repo.getMaxBatchNumber(db, date)),
    [2, 7, 0, 0]
  );
});

test('删除原始表文件：连同原始行和由它生成的关联表行一起删，其他行不动，被删的关联表行留痕', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db);
  // 回导时手工加的一行，文件名与 a.csv 相同但不是它制单生成的
  const added = repo.replaceLinkRows(db, {
    expectedRevision: applied.revision, added: [linkRow('0009', { fileName: 'a.csv' })], recordedAt: '2026-09-11 10:00:00',
    updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  const fileA = repo.listRawFiles(db).find((file) => file.fileName === 'a.csv');
  assert.equal(repo.getRawFile(db, fileA.id).file.linkRowCount, 2);
  const deleted = repo.deleteRawFile(db, { fileId: fileA.id, expectedRevision: added.revision, recordedAt: '2026-09-12 10:00:00', historyOperation: 'raw-file-delete' });
  assert.deepEqual([deleted.fileName, deleted.deletedRawRows, deleted.deletedLinkRows], ['a.csv', 2, 2]);
  assert.deepEqual(repo.listAllLinkRows(db).map((row) => [row.batchNo, row.fileName]), [['0003', 'b.csv'], ['0009', 'a.csv']]);
  assert.equal(repo.getRawFile(db, fileA.id), null);
  assert.deepEqual(repo.listLinkHistory(db).map((item) => [item.operation, item.batchNo]), [['raw-file-delete', '0001'], ['raw-file-delete', '0002']]);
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
    added: [linkRow('0010')],
    recordedAt: '2026-09-11 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  assert.deepEqual([result.removed, result.modified, result.added], [1, 1, 1]);
  const rows = repo.listAllLinkRows(db);
  assert.deepEqual(rows.map((row) => row.batchNo), ['0002', '0003', '0010']);
  assert.deepEqual(plain(rows[0]), { ...second, payableInr: '2000', usd: '25', storeName: '改名店铺', updatedAt: '2026-09-11 10:00:00' });
  assert.deepEqual(plain(rows[1]), plain(third));
  assert.deepEqual([rows[2].rawRowId, rows[2].rawFileId, rows[2].runId], [null, null, null]);
  assert.deepEqual(repo.listLinkHistory(db).map((item) => [item.operation, item.batchNo, item.snapshot.usd]), [
    ['link-import-delete', '0001', '12.5'], ['link-import-update', '0002', '12.5']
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
    added: [linkRow('0050', { fileName: third.fileName, statementNumber: third.statementNumber, ...lineageOf(third) })],
    recordedAt: '2026-09-11 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  assert.deepEqual(
    repo.listAllLinkRows(db).map((row) => [row.batchNo, row.statementNumber, row.rawRowId, row.rawFileId, row.runId]),
    [
      ['0001', second.statementNumber, second.rawRowId, second.rawFileId, second.runId],
      ['0002', first.statementNumber, first.rawRowId, first.rawFileId, first.runId],
      ['0050', third.statementNumber, third.rawRowId, third.rawFileId, third.runId]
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
  assert.throws(() => repo.replaceLinkRows(db, { ...base, expectedRevision: applied.revision, removedIds: [999], added: [linkRow('0005')] }), repo.AmazonInboundsStateChangedError);
  assert.throws(() => repo.replaceLinkRows(db, { ...base, expectedRevision: applied.revision + 5, added: [linkRow('0005')] }), repo.AmazonInboundsStateChangedError);
  assert.deepEqual(repo.listAllLinkRows(db).map((row) => row.batchNo), ['0001']);
  assert.equal(repo.getOverview(db).revision, applied.revision);
});

test('关联表分页取数：总数、偏移与每页行数', (t) => {
  const db = openDb(t);
  applyInserts(db, [linkRow('0001'), linkRow('0002'), linkRow('0003')]);
  const page = repo.listLinkRows(db, { offset: 1, limit: 1 });
  assert.deepEqual([page.total, page.offset, page.rows.map((row) => row.batchNo)], [3, 1, ['0002']]);
  assert.deepEqual(repo.listLinkRows(db, { offset: 5 }).rows, []);
  // 按 id 取：结果按 Batch # 排，不存在的 id 不返回。
  const ids = repo.listAllLinkRows(db).map((row) => row.id);
  assert.deepEqual(repo.listLinkRowsByIds(db, [ids[2], 9999, ids[0]]).map((row) => row.batchNo), ['0001', '0003']);
  assert.deepEqual(repo.listLinkRowsByIds(db, []), []);
  assert.deepEqual(repo.pageOf({ offset: -3, limit: 0 }), repo.pageOf());
});

test('关联表按制单日期取数：先按日期、再按 Batch # 排；给了日期只取那一天（分页、计数、全量），不给日期为全部', (t) => {
  const db = openDb(t);
  // 后一天的行先落库（id 更小），排序仍以日期在前。
  applyInserts(db, [linkRow('0001', { batchDate: '20260911' }), linkRow('0002', { batchDate: '20260911' })], '20260911');
  applyInserts(db, [linkRow('0003'), linkRow('0001'), linkRow('0002')]);
  const all = [[BATCH_DATE, '0001'], [BATCH_DATE, '0002'], [BATCH_DATE, '0003'], ['20260911', '0001'], ['20260911', '0002']];
  assert.deepEqual(repo.listAllLinkRows(db).map(keyOf), all);
  assert.deepEqual(repo.listLinkRows(db).rows.map(keyOf), all);
  const ids = repo.listAllLinkRows(db).map((row) => row.id);
  assert.deepEqual(repo.listLinkRowsByIds(db, [...ids].reverse()).map(keyOf), all);

  assert.deepEqual(repo.listAllLinkRows(db, { batchDate: '20260911' }).map(keyOf), [['20260911', '0001'], ['20260911', '0002']]);
  const page = repo.listLinkRows(db, { batchDate: BATCH_DATE, offset: 1, limit: 1 });
  assert.deepEqual([page.total, page.offset, page.rows.map(keyOf)], [3, 1, [[BATCH_DATE, '0002']]]);
  assert.deepEqual(
    [repo.countLinkRows(db), repo.countLinkRows(db, {}), repo.countLinkRows(db, { batchDate: BATCH_DATE }), repo.countLinkRows(db, { batchDate: '20260912' })],
    [5, 5, 3, 0]
  );
  const empty = repo.listLinkRows(db, { batchDate: '20260912' });
  assert.deepEqual([empty.total, empty.rows], [0, []]);
  assert.deepEqual(repo.listAllLinkRows(db, { batchDate: '20260912' }), []);
});

test('已脱离关联表的原始行：只列已制单文件里没有关联表行的，带上它离开关联表时的最后一份快照', (t) => {
  const db = openDb(t);
  const { applied } = importAndRun(db);
  // 再入库一个还没制单的文件：它的行不算"脱离"。
  repo.insertRawFiles(db, { files: [rawFile('c.csv', ['c1'])], importedAt: '2026-09-11 09:00:00', expectedRevision: applied.revision });
  assert.deepEqual(repo.listDetachedRawRows(db), []);

  const links = repo.listAllLinkRows(db);
  // 0001 先改金额、再删除；0003 直接删除。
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
    [[links[0].rawRowId, links[0].rawFileId, 'ST-a1', '1000', '0001', '900'], [links[2].rawRowId, links[2].rawFileId, 'ST-b1', '1000', '0003', '1000']]
  );
  assert.deepEqual(
    db.prepare('SELECT batch_no AS batchNo, raw_row_id AS rawRowId FROM amazon_inbounds_link_history ORDER BY id').all().map((row) => [row.batchNo, row.rawRowId]),
    [['0001', links[0].rawRowId], ['0001', links[0].rawRowId], ['0003', links[2].rawRowId]]
  );
});

test('原始行在关联表里留过痕的写法：每个原始行不重复地列出，与它现在挂着的那一行相同的不列，原始表删掉后不再列', (t) => {
  const db = openDb(t);
  importAndRun(db);
  assert.deepEqual(repo.listFormerLinkWritings(db), []);
  const links = repo.listAllLinkRows(db);
  const replace = (payload) => repo.replaceLinkRows(db, { updateOperation: 'link-import-update', deleteOperation: 'link-import-delete', ...payload });
  const amounts = () => repo.listFormerLinkWritings(db).map((row) => [row.rawRowId, row.payableInr]);

  // 0001 的金额更正两次（1000 → 900 → 800）：更正前的两份写法留了痕，现在的 800 不列。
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

test('原始表按文件名搜索、按导入日期筛选（同时给时取交集）；按导入日期汇总与取文件和行，不给日期时为全部', (t) => {
  const db = openDb(t);
  repo.insertRawFiles(db, { files: [rawFile('PS-001.csv', ['a1'])], importedAt: '2026-09-09 23:59:59' });
  repo.insertRawFiles(db, { files: [rawFile('PS-002.xlsx', ['b1', 'b2'])], importedAt: '2026-09-10 00:00:00' });
  repo.insertRawFiles(db, { files: [rawFile('other.csv', ['c1'])], importedAt: '2026-09-10 23:59:59' });
  repo.insertRawFiles(db, { files: [rawFile('PS-003.csv', ['d1'])], importedAt: '2026-09-11 00:00:00' });
  const names = (files) => files.map((file) => file.fileName);
  assert.deepEqual(names(repo.listRawFiles(db, { query: 'ps-' })), ['PS-003.csv', 'PS-002.xlsx', 'PS-001.csv']);
  // 按导入时间的日期部分整天匹配：前一天的 23:59:59 与后一天的 00:00:00 都不算。
  assert.deepEqual(names(repo.listRawFiles(db, { importedDate: '2026-09-10' })), ['other.csv', 'PS-002.xlsx']);
  assert.deepEqual(names(repo.listRawFiles(db, { query: 'PS-', importedDate: '2026-09-10' })), ['PS-002.xlsx']);
  assert.deepEqual(repo.listRawFiles(db, { query: 'other', importedDate: '2026-09-11' }), []);
  assert.equal(repo.listRawFiles(db, { query: '  ', importedDate: '' }).length, 4);

  const byDate = (options) => repo.listRawFilesByImportedDate(db, options).map((item) => [item.file.fileName, item.rows.map((row) => row.statementNumber)]);
  assert.deepEqual(byDate({ importedDate: '2026-09-10' }), [['PS-002.xlsx', ['ST-b1', 'ST-b2']], ['other.csv', ['ST-c1']]]);
  assert.deepEqual(byDate({ importedDate: '2026-09-12' }), []);
  const everything = [['PS-001.csv', ['ST-a1']], ['PS-002.xlsx', ['ST-b1', 'ST-b2']], ['other.csv', ['ST-c1']], ['PS-003.csv', ['ST-d1']]];
  assert.deepEqual(byDate(), everything);
  assert.deepEqual(byDate({ importedDate: '' }), everything);

  // 只看量不读明细；【查看】只取前几行，行数仍是整份的。
  assert.deepEqual(repo.summarizeRawFilesByImportedDate(db, { importedDate: '2026-09-10' }), { fileCount: 2, rowCount: 3 });
  assert.deepEqual(repo.summarizeRawFilesByImportedDate(db, { importedDate: '2026-09-12' }), { fileCount: 0, rowCount: 0 });
  assert.deepEqual(repo.summarizeRawFilesByImportedDate(db), { fileCount: 4, rowCount: 5 });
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
    ['ST-a1', 'linked', null], ['ST-a2', 'linked', '0002']
  ]);
});

// ---- v3.2.32 迁移：旧库的关联表（Batch # 全局 6 位唯一、Ref 为 8 位制单日期）重建为按制单日期编号的新结构 ----

// v3.2.26～v3.2.31 的建表语句（取自 v3.2.31 的 ensureAmazonInboundsSupport）。
const LEGACY_SCHEMA_SQL = `
  CREATE TABLE amazon_inbounds_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL CHECK (revision >= 0)
  );
  CREATE TABLE amazon_inbounds_raw_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_name TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    row_count INTEGER NOT NULL CHECK (row_count >= 1),
    status TEXT NOT NULL CHECK (status IN ('pending', 'linked'))
  );
  CREATE TABLE amazon_inbounds_raw_rows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id INTEGER NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
    seq_text TEXT NOT NULL DEFAULT '',
    store_name TEXT NOT NULL,
    amazon_seller_id TEXT NOT NULL,
    statement_number TEXT NOT NULL,
    shipment_number TEXT NOT NULL,
    payable_inr TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    approved_on_text TEXT NOT NULL,
    approved_on TEXT NOT NULL,
    fingerprint TEXT NOT NULL UNIQUE
  );
  CREATE INDEX idx_amazon_inbounds_raw_rows_file
    ON amazon_inbounds_raw_rows(file_id, ordinal);
  CREATE TABLE amazon_inbounds_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('run', 'remake')),
    fx_rate TEXT NOT NULL,
    ref TEXT NOT NULL,
    row_count INTEGER NOT NULL CHECK (row_count >= 1),
    batch_from TEXT NOT NULL,
    batch_to TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE amazon_inbounds_link_rows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_no TEXT NOT NULL UNIQUE CHECK (length(batch_no) = 6 AND batch_no NOT GLOB '*[^0-9]*'),
    file_name TEXT NOT NULL,
    store_name TEXT NOT NULL,
    amazon_seller_id TEXT NOT NULL,
    statement_number TEXT NOT NULL,
    shipment_number TEXT NOT NULL,
    payable_inr TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    approved_on TEXT NOT NULL,
    fx_rate TEXT NOT NULL,
    usd TEXT NOT NULL,
    seller_id TEXT NOT NULL,
    ref TEXT NOT NULL CHECK (length(ref) = 8 AND ref NOT GLOB '*[^0-9]*'),
    raw_row_id INTEGER,
    raw_file_id INTEGER,
    run_id INTEGER,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX idx_amazon_inbounds_link_rows_raw_row
    ON amazon_inbounds_link_rows(raw_row_id) WHERE raw_row_id IS NOT NULL;
  CREATE INDEX idx_amazon_inbounds_link_rows_raw_file
    ON amazon_inbounds_link_rows(raw_file_id);
  CREATE INDEX idx_amazon_inbounds_link_rows_run
    ON amazon_inbounds_link_rows(run_id);
  CREATE TABLE amazon_inbounds_link_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    batch_no TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    raw_row_id INTEGER
  );
  CREATE INDEX idx_amazon_inbounds_link_history_batch
    ON amazon_inbounds_link_history(batch_no, id);
  CREATE INDEX idx_amazon_inbounds_link_history_raw_row
    ON amazon_inbounds_link_history(raw_row_id, id);
`;

const legacyLinkRow = (batchNo, ref, overrides = {}) => ({
  batch_no: batchNo, file_name: 'PS-000123.csv', store_name: '测试店铺', amazon_seller_id: 'SELLER', statement_number: `ST-${batchNo}`,
  shipment_number: 'SH001', payable_inr: '1000', approved_by: 'Tester', approved_on: '2026-09-05T05:32:00',
  fx_rate: '80', usd: '12.5', seller_id: 'SELLER', ref, raw_row_id: null, raw_file_id: null, run_id: null,
  updated_at: `${ref.slice(0, 4)}-${ref.slice(4, 6)}-${ref.slice(6)} 09:05:00`, ...overrides
});

function openLegacyDb(t, { schemaSql = LEGACY_SCHEMA_SQL, rows = [], deleteBatchNos = [] } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schemaSql);
  for (const row of rows) {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO amazon_inbounds_link_rows (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...columns.map((column) => row[column]));
  }
  for (const batchNo of deleteBatchNos) db.prepare('DELETE FROM amazon_inbounds_link_rows WHERE batch_no = ?').run(batchNo);
  return db;
}

function fakeBackup({ fail = false } = {}) {
  const labels = [];
  const fn = (label) => {
    labels.push(label);
    if (fail) throw new Error('磁盘已满');
    return `/backups/${label}.sqlite`;
  };
  return { fn, labels };
}

const selectLinkTable = (db) => plain(db.prepare('SELECT * FROM amazon_inbounds_link_rows ORDER BY id').all());
const linkSequence = (db) => {
  const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'amazon_inbounds_link_rows'").get();
  return row ? row.seq : null;
};
const linkColumnNames = (db) => db.prepare('PRAGMA table_info(amazon_inbounds_link_rows)').all().map((column) => column.name);
// 关联表的列定义与索引（含唯一、部分索引标记与所含列），用来与新库建出来的结构对比。
function linkTableShape(db) {
  const columns = plain(db.prepare('PRAGMA table_info(amazon_inbounds_link_rows)').all());
  const indexes = db.prepare('PRAGMA index_list(amazon_inbounds_link_rows)').all()
    .map((index) => ({
      name: index.name, unique: index.unique, origin: index.origin, partial: index.partial,
      columns: db.prepare(`PRAGMA index_info("${index.name}")`).all().map((column) => column.name)
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return { columns, indexes };
}
const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

test('旧库关联表启动时重建：先备份，制单日期取原 Ref，id 与各列原样保留，自增序号不回退，结构与新库一致；再次启动跳过', (t) => {
  const db = openLegacyDb(t, {
    rows: [
      legacyLinkRow('000001', '20260910', { raw_row_id: 11, raw_file_id: 5, run_id: 1 }),
      legacyLinkRow('000002', '20260911'),
      legacyLinkRow('000003', '20260911', { raw_row_id: 12, raw_file_id: 5, run_id: 2 })
    ],
    // 末尾一行已删：自增序号（3）大于现有最大 id（2）。
    deleteBatchNos: ['000003']
  });
  const before = selectLinkTable(db);
  assert.equal(linkSequence(db), 3);
  const backup = fakeBackup();

  const result = ensureAmazonInboundsSupport(db, backup.fn);
  assert.deepEqual(result, { status: 'migrated', backupPath: '/backups/pre-amazon-inbounds-daily-batch.sqlite', rowCount: 2 });
  assert.deepEqual(backup.labels, ['pre-amazon-inbounds-daily-batch']);
  assert.deepEqual(selectLinkTable(db), before.map((row) => ({ ...row, batch_date: row.ref })));
  assert.equal(linkSequence(db), 3);
  assert.equal(tableExists(db, 'amazon_inbounds_link_rows_daily_batch'), false);

  const fresh = new DatabaseSync(':memory:');
  t.after(() => fresh.close());
  ensureAmazonInboundsSupport(fresh);
  assert.deepEqual(linkTableShape(db), linkTableShape(fresh));

  // 旧行照常读出（6 位 Batch #、8 位 Ref），不参与按天编号；新行接着用新规则写入，id 不复用删掉的 3。
  assert.deepEqual(repo.listAllLinkRows(db).map((row) => [row.id, row.batchDate, row.batchNo, row.ref]), [
    [1, '20260910', '000001', '20260910'], [2, '20260911', '000002', '20260911']
  ]);
  assert.equal(repo.getMaxBatchNumber(db, '20260911'), 0);
  applyInserts(db, [linkRow('0001', { batchDate: '20260911' })], '20260911');
  assert.deepEqual(repo.listAllLinkRows(db, { batchDate: '20260911' }).map((row) => [row.id, row.batchNo]), [[2, '000002'], [4, '0001']]);
  // 原始行唯一索引照旧生效：同一原始行不能再挂第二行。
  assert.throws(() => applyInserts(db, [linkRow('0002', { batchDate: '20260911', rawRowId: 11 })], '20260911'), /UNIQUE/);

  const migrated = selectLinkTable(db);
  assert.deepEqual(ensureAmazonInboundsSupport(db, backup.fn), { status: 'skipped' });
  assert.deepEqual(backup.labels, ['pre-amazon-inbounds-daily-batch']);
  assert.deepEqual(selectLinkTable(db), migrated);
});

test('旧库关联表重建前备份失败：旧表与数据不动，返回 backup-failed；下次启动备份成功后照常重建', (t) => {
  const db = openLegacyDb(t, { rows: [legacyLinkRow('000001', '20260910'), legacyLinkRow('000002', '20260910')] });
  const before = selectLinkTable(db);
  const tableSql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'amazon_inbounds_link_rows'").get().sql;

  const failing = fakeBackup({ fail: true });
  const result = ensureAmazonInboundsSupport(db, failing.fn);
  assert.equal(result.status, 'backup-failed');
  assert.match(result.error.message, /磁盘已满/);
  assert.deepEqual(failing.labels, ['pre-amazon-inbounds-daily-batch']);
  assert.equal(linkColumnNames(db).includes('batch_date'), false);
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'amazon_inbounds_link_rows'").get().sql, tableSql);
  assert.deepEqual(selectLinkTable(db), before);

  // 迁移完成前，概览与写操作都拒绝并提示重启，不先把原始表写进去。
  assert.throws(() => repo.getOverview(db), { code: 'migration-pending' });
  // 数据管理按日期读关联表的入口同样给出重启提示，不露出底层 SQL 报错。
  assert.throws(() => repo.listLinkRows(db, { batchDate: '20260910' }), { code: 'migration-pending' });
  assert.throws(() => repo.countLinkRows(db, {}), { code: 'migration-pending' });
  assert.throws(() => repo.listAllLinkRows(db), { code: 'migration-pending' });
  assert.throws(
    () => repo.insertRawFiles(db, { files: [rawFile('PS-100001.csv', ['a1'])], importedAt: '2026-09-10 09:00:00' }),
    { code: 'migration-pending' }
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM amazon_inbounds_raw_files').get().n, 0);
  assert.equal(db.isTransaction, false);

  const retry = ensureAmazonInboundsSupport(db, fakeBackup().fn);
  assert.deepEqual([retry.status, retry.rowCount], ['migrated', 2]);
  assert.equal(repo.getOverview(db).linkRowCount, 2);
  assert.deepEqual(selectLinkTable(db), before.map((row) => ({ ...row, batch_date: row.ref })));
});

test('旧库关联表没有数据时直接重建、不备份；删光的行的 id 也不复用', (t) => {
  const db = openLegacyDb(t, {
    rows: [legacyLinkRow('000001', '20260910'), legacyLinkRow('000002', '20260910')],
    deleteBatchNos: ['000001', '000002']
  });
  const backup = fakeBackup();
  assert.deepEqual(ensureAmazonInboundsSupport(db, backup.fn), { status: 'migrated', backupPath: null, rowCount: 0 });
  assert.deepEqual(backup.labels, []);
  assert.equal(linkColumnNames(db).includes('batch_date'), true);
  applyInserts(db, [linkRow('0001')]);
  assert.deepEqual(repo.listAllLinkRows(db).map((row) => row.id), [3]);
});

test('旧库关联表重建时建索引失败也整体回滚：旧表、数据与原有索引都在，不向启动抛错', (t) => {
  // 手工构造一张没有原始行唯一索引的旧表，两行挂同一条原始行，让新表的唯一索引建不起来。
  const schemaSql = LEGACY_SCHEMA_SQL.replace(
    'CREATE UNIQUE INDEX idx_amazon_inbounds_link_rows_raw_row\n    ON amazon_inbounds_link_rows(raw_row_id) WHERE raw_row_id IS NOT NULL;',
    ''
  );
  assert.notEqual(schemaSql, LEGACY_SCHEMA_SQL);
  const db = openLegacyDb(t, {
    schemaSql,
    rows: [legacyLinkRow('000001', '20260910', { raw_row_id: 7 }), legacyLinkRow('000002', '20260910', { raw_row_id: 7 })]
  });
  const before = selectLinkTable(db);
  const shape = linkTableShape(db);

  const result = ensureAmazonInboundsSupport(db, fakeBackup().fn);
  assert.equal(result.status, 'migration-failed');
  assert.match(result.error.message, /UNIQUE/);
  assert.deepEqual(selectLinkTable(db), before);
  assert.deepEqual(linkTableShape(db), shape);
  assert.equal(tableExists(db, 'amazon_inbounds_link_rows_daily_batch'), false);
  assert.equal(db.isTransaction, false);
});

test('旧库关联表复制出错时整体回滚：旧表与数据不变、不留中间表、事务已结束，下次启动重试', (t) => {
  // 手工构造一张 Ref 不受约束的旧表，放进一行制单日期不合法的数据，让复制在新表的约束上失败。
  const schemaSql = LEGACY_SCHEMA_SQL.replace("CHECK (length(ref) = 8 AND ref NOT GLOB '*[^0-9]*')", '');
  assert.notEqual(schemaSql, LEGACY_SCHEMA_SQL);
  const db = openLegacyDb(t, { schemaSql, rows: [legacyLinkRow('000001', '20260910'), legacyLinkRow('000002', '2026-09-10')] });
  const before = selectLinkTable(db);

  const result = ensureAmazonInboundsSupport(db, fakeBackup().fn);
  assert.deepEqual([result.status, result.backupPath], ['migration-failed', '/backups/pre-amazon-inbounds-daily-batch.sqlite']);
  assert.match(result.error.message, /CHECK/);
  assert.equal(linkColumnNames(db).includes('batch_date'), false);
  assert.deepEqual(selectLinkTable(db), before);
  assert.equal(tableExists(db, 'amazon_inbounds_link_rows_daily_batch'), false);
  assert.equal(db.isTransaction, false);
  assert.equal(ensureAmazonInboundsSupport(db, fakeBackup().fn).status, 'migration-failed');
});
