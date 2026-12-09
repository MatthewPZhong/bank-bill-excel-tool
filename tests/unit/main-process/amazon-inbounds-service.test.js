'use strict';

// Amazon Inbounds单管理服务：导入比对与入库、置入汇率制单、重新制单、导出文件、数据管理、回导关联表、删除原始表。
//   数据全部合成；库用内存 SQLite，文件写在临时目录。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { LINK_HEADERS, RAW_HEADERS, RESULT_HEADERS } = require('../../../src/backend/amazon-inbounds/definitions');
const { parseLinkFile, parseRawFile } = require('../../../src/backend/amazon-inbounds/table-reader');
const { ensureAmazonInboundsSupport } = require('../../../src/backend/database/migrations');
const repo = require('../../../src/backend/database/amazon-inbounds-repository');
const { createAmazonInboundsService } = require('../../../src/main-process/amazon-inbounds/service');

const plain = (value) => JSON.parse(JSON.stringify(value));

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amazon-inbounds-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  ensureAmazonInboundsSupport(db);
  const store = {
    amazonInboundsOverview: () => repo.getOverview(db),
    amazonInboundsFindRawRowsByFingerprints: (payload) => repo.findRawRowsByFingerprints(db, payload),
    amazonInboundsInsertRawFiles: (payload) => repo.insertRawFiles(db, payload),
    amazonInboundsListPendingRawRows: () => repo.listPendingRawRows(db),
    amazonInboundsListRemakeItems: (payload) => repo.listRemakeItems(db, payload),
    amazonInboundsApplyRun: (payload) => repo.applyRun(db, payload),
    amazonInboundsGetRun: (payload) => repo.getRun(db, payload),
    amazonInboundsListLinkRows: (payload) => repo.listLinkRows(db, payload),
    amazonInboundsListResultRows: (payload) => repo.listResultRows(db, payload),
    amazonInboundsListAllLinkRows: () => repo.listAllLinkRows(db),
    amazonInboundsListLinkRowsByRun: (payload) => repo.listLinkRowsByRun(db, payload),
    amazonInboundsListRawFiles: (payload) => repo.listRawFiles(db, payload),
    amazonInboundsGetRawFile: (payload) => repo.getRawFile(db, payload),
    amazonInboundsListRawFilesByImportedDate: (payload) => repo.listRawFilesByImportedDate(db, payload),
    amazonInboundsDeleteRawFile: (payload) => repo.deleteRawFile(db, payload),
    amazonInboundsReplaceLinkRows: (payload) => repo.replaceLinkRows(db, payload)
  };
  const logs = [];
  let clock = new Date(2026, 8, 10, 9, 0, 0);
  const service = createAmazonInboundsService({ store, log: (entry) => logs.push(entry), now: () => clock });
  return {
    dir, db, service, logs,
    target: (name) => path.join(dir, name),
    setClock: (value) => { clock = value; },
    csv(name, lines) {
      const filePath = path.join(dir, name);
      fs.writeFileSync(filePath, [RAW_HEADERS.join(','), ...lines].join('\r\n') + '\r\n', 'utf8');
      return filePath;
    },
    xlsx(name, rows) {
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[0, ...RAW_HEADERS.slice(1)], ...rows]), 'Sheet1');
      const filePath = path.join(dir, name);
      XLSX.writeFile(workbook, filePath);
      return filePath;
    }
  };
}

const csvLine = (seq, key, inr = '1000.50') => `${seq},测试店铺,SELLER-${key},ST-${key},SH-${key},${inr},Tester,Sep  5 2026  5:32AM`;
const xlsxRow = (seq, key, inr = 2500) => [seq, '测试店铺', `SELLER-${key}`, `ST-${key}`, `SH-${key}`, inr, 'Tester', 'Sep  6 2026 11:05PM'];

// 导入并入库：a.csv 两行 + b.xlsx 一行。
function importThree(env) {
  const prepared = env.service.prepareImport({
    filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')]), env.xlsx('b.xlsx', [xlsxRow(1, 'b1')])]
  });
  assert.equal(prepared.status, 'success', prepared.message);
  assert.equal(prepared.kind, 'new');
  return env.service.commitImport({ importToken: prepared.importToken });
}

function runPending(env, fxRate = '80') {
  const preflight = env.service.preflightRun();
  assert.equal(preflight.status, 'success', preflight.message);
  const result = env.service.run({ fxRate, expectedRevision: preflight.revision });
  assert.equal(result.status, 'success', result.message);
  return result;
}

async function readSheet(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  return workbook.worksheets[0];
}

test('主流程：导入 csv 与 xlsx → 入库待制单 → 置入汇率制单 → 导出本批结果表', async (t) => {
  const env = setup(t);
  assert.equal(env.service.getState().nextBatchNo, '000001');
  assert.equal(env.service.resolveResultExport().status, 'failed');

  const committed = importThree(env);
  assert.deepEqual([committed.status, committed.fileCount, committed.rowCount], ['success', 2, 3]);
  assert.deepEqual(
    [committed.state.pendingFileCount, committed.state.pendingRowCount, committed.state.linkRowCount, committed.state.canExport],
    [2, 3, 0, false]
  );

  const preflight = env.service.preflightRun();
  assert.deepEqual(
    [preflight.kind, preflight.fileCount, preflight.rowCount, preflight.batchFrom, preflight.batchTo],
    ['run', 2, 3, '000001', '000003']
  );
  const result = env.service.run({ fxRate: ' 80.0 ', expectedRevision: preflight.revision });
  assert.equal(result.status, 'success', result.message);
  assert.deepEqual(
    plain({ ...result.run, id: undefined }),
    { kind: 'run', fxRate: '80', ref: '20260910', rowCount: 3, batchFrom: '000001', batchTo: '000003',
      createdAt: '2026-09-10 09:00:00', insertedRows: 3, updatedRows: 0 }
  );
  assert.deepEqual([result.state.pendingRowCount, result.state.linkRowCount, result.state.nextBatchNo, result.state.canExport], [0, 3, '000004', true]);

  // 关联表：逐行递增的 Batch #，USD = ROUND(INR ÷ 汇率, 2)，Seller ID 取自 Amazon SellerID。
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.fileName, row.payableInr, row.usd, row.sellerId, row.ref]),
    [
      ['000001', 'a.csv', '1000.5', '12.51', 'SELLER-a1', '20260910'],
      ['000002', 'a.csv', '80', '1', 'SELLER-a2', '20260910'],
      ['000003', 'b.xlsx', '2500', '31.25', 'SELLER-b1', '20260910']
    ]
  );

  const target = env.service.resolveResultExport();
  assert.equal(target.defaultFileName, 'Amazon Inbounds单结果表_20260910_000001-000003.xlsx');
  const exported = await env.service.exportResult({ targetPath: env.target('result.xlsx') });
  assert.deepEqual([exported.status, exported.rowCount], ['success', 3]);
  const sheet = await readSheet(exported.filePath);
  assert.equal(sheet.name, 'Sheet1');
  assert.deepEqual(sheet.views.map((view) => [view.state, view.ySplit]), [['frozen', 1]]);
  assert.deepEqual(sheet.getRow(1).values.slice(1), [...RESULT_HEADERS]);
  assert.deepEqual(sheet.getRow(2).values.slice(1), ['20260910-000001', 'SELLER-a1', 12.51, 'USD']);
  assert.deepEqual(sheet.getRow(4).values.slice(1), ['20260910-000003', 'SELLER-b1', 31.25, 'USD']);
  assert.equal(sheet.rowCount, 4);
  assert.deepEqual(fs.readdirSync(env.dir).filter((name) => name.endsWith('.tmp')), []);

  // 活动日志只有文件数、行数与 Batch # 起止。
  const logText = JSON.stringify(env.logs);
  for (const secret of ['SELLER', '测试店铺', '12.51', '1000.5', 'ST-a1']) assert.equal(logText.includes(secret), false, secret);
  assert.match(logText, /Batch #：000001 - 000003/);
});

test('导入比对：混合与批内重复阻断，已导入未制单只提示，全部已制单进入重新制单', (t) => {
  const env = setup(t);
  importThree(env);

  const pendingAgain = env.service.prepareImport({ filePaths: [env.csv('a-copy.csv', [csvLine(9, 'a1'), csvLine(8, 'a2', '80.00')])] });
  assert.deepEqual([pendingAgain.status, pendingAgain.kind, pendingAgain.pendingRows], ['success', 'existing-pending', 2]);

  runPending(env);
  const mixed = env.service.prepareImport({ filePaths: [env.csv('mixed.csv', [csvLine(1, 'a1'), csvLine(2, 'new')])] });
  assert.deepEqual([mixed.status, mixed.code], ['failed', 'mixed']);
  assert.deepEqual(mixed.detailLines, ['mixed.csv：与之前导入的原始表一致 1 行，不一致 1 行']);

  const duplicated = env.service.prepareImport({ filePaths: [env.csv('dup.csv', [csvLine(1, 'x1'), csvLine(2, 'x1')])] });
  assert.deepEqual([duplicated.status, duplicated.code], ['failed', 'batch-duplicate']);

  const badHeader = path.join(env.dir, 'bad.csv');
  fs.writeFileSync(badHeader, 'A,B\r\n1,2\r\n');
  const broken = env.service.prepareImport({ filePaths: [badHeader, env.csv('ok.csv', [csvLine(1, 'y1')])] });
  assert.equal(broken.status, 'failed');
  assert.match(broken.message, /表头与「Amazon Inbounds单原始表」模板不一致：bad\.csv/);

  const remake = env.service.prepareImport({ filePaths: [env.csv('renamed.csv', [csvLine(5, 'a2', '80'), csvLine(6, 'a1')])] });
  assert.deepEqual([remake.status, remake.kind, remake.rowCount, typeof remake.remakeToken], ['success', 'remake', 2, 'string']);
  // 以上比对都是只读的。
  assert.deepEqual(env.service.getState().rawFileCount, 2);
});

test('重新制单：沿用原 Batch #，只覆盖汇率、USD、Ref；关联表里已不存在的行分配新 Batch #；原值留痕', (t) => {
  const env = setup(t);
  importThree(env);
  runPending(env);
  // 关联表里删掉 000002，模拟回导时删除过该行。
  const second = repo.listAllLinkRows(env.db).find((row) => row.batchNo === '000002');
  repo.replaceLinkRows(env.db, {
    removedIds: [second.id], recordedAt: '2026-09-10 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });

  // 两天后重新导入同一份数据：Ref 取确认汇率当天的日期。
  env.setClock(new Date(2026, 8, 12, 15, 30, 0));
  const remake = env.service.prepareImport({ filePaths: [env.csv('again.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(remake.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual(
    [preflight.kind, preflight.rowCount, preflight.keptRows, preflight.newRows, preflight.batchFrom, preflight.batchTo],
    ['remake', 2, 1, 1, '000004', '000004']
  );

  // 汇率不合法时不消耗令牌，可以改了再确认。
  assert.deepEqual(plain(env.service.run({ fxRate: '0', remakeToken: remake.remakeToken })).code, 'invalid-fx-rate');
  const result = env.service.run({ fxRate: '100', remakeToken: remake.remakeToken });
  assert.equal(result.status, 'success', result.message);
  assert.deepEqual(
    [result.run.kind, result.run.ref, result.run.rowCount, result.run.insertedRows, result.run.updatedRows, result.run.batchFrom, result.run.batchTo],
    ['remake', '20260912', 2, 1, 1, '000001', '000004']
  );
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.fxRate, row.usd, row.ref]),
    [['000001', '100', '10.01', '20260912'], ['000003', '80', '31.25', '20260910'], ['000004', '100', '0.8', '20260912']]
  );
  const history = repo.listLinkHistory(env.db, { batchNo: '000001' });
  assert.deepEqual(history.map((item) => [item.operation, item.snapshot.fxRate, item.snapshot.usd, item.snapshot.ref]), [['remake', '80', '12.51', '20260910']]);
  // 令牌只能用一次；本批导出的是这次重新制单涉及的两行。
  assert.equal(env.service.run({ fxRate: '100', remakeToken: remake.remakeToken }).status, 'failed');
  assert.equal(env.service.resolveResultExport().defaultFileName, 'Amazon Inbounds单结果表_20260912_000001-000004.xlsx');
  assert.equal(env.service.resolveResultExport().rowCount, 2);

  // 预检超过 30 分钟未确认即失效。
  const expired = env.service.prepareImport({ filePaths: [env.csv('again.csv', [csvLine(1, 'a1')])] });
  env.setClock(new Date(2026, 8, 12, 16, 1, 0));
  assert.match(env.service.run({ fxRate: '100', remakeToken: expired.remakeToken }).message, /重新制单已失效/);
});

test('预检之后数据变了：入库、制单、重新制单都整体拒绝，不做部分写入', (t) => {
  const env = setup(t);
  const first = env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1')])] });
  const second = env.service.prepareImport({ filePaths: [env.csv('b.csv', [csvLine(1, 'b1')])] });
  assert.equal(env.service.commitImport({ importToken: first.importToken }).status, 'success');
  const stale = env.service.commitImport({ importToken: second.importToken });
  assert.deepEqual([stale.status, stale.code], ['failed', 'state-changed']);
  assert.equal(env.service.commitImport({ importToken: first.importToken }).status, 'failed');
  assert.equal(env.service.getState().rawFileCount, 1);

  const preflight = env.service.preflightRun();
  const again = env.service.prepareImport({ filePaths: [env.csv('b.csv', [csvLine(1, 'b1')])] });
  env.service.commitImport({ importToken: again.importToken });
  const staleRun = env.service.run({ fxRate: '80', expectedRevision: preflight.revision });
  assert.deepEqual([staleRun.status, staleRun.code], ['failed', 'state-changed']);
  assert.equal(env.service.getState().linkRowCount, 0);

  runPending(env);
  const remake = env.service.prepareImport({ filePaths: [env.csv('a2.csv', [csvLine(1, 'a1')])] });
  const fileId = env.service.listRawFiles().rows.find((row) => row.fileName === 'b.csv').id;
  assert.equal(env.service.deleteRawFile({ fileId, expectedRevision: env.service.getState().revision }).status, 'success');
  const staleRemake = env.service.run({ fxRate: '90', remakeToken: remake.remakeToken });
  assert.deepEqual([staleRemake.status, staleRemake.code], ['failed', 'state-changed']);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.fxRate), ['80']);
});

test('制单的拦截：没有待制单、汇率不合法、Batch # 用尽', (t) => {
  const env = setup(t);
  assert.deepEqual(plain(env.service.preflightRun()).code, 'nothing-pending');
  importThree(env);
  const preflight = env.service.preflightRun();
  for (const fxRate of ['', 'abc', '-1', '0', '1.123456789', '1e2']) {
    const rejected = env.service.run({ fxRate, expectedRevision: preflight.revision });
    assert.deepEqual([rejected.status, rejected.code], ['failed', 'invalid-fx-rate'], fxRate);
  }
  assert.equal(env.service.run({ fxRate: '80' }).code, 'state-changed');

  // 关联表里已有 999998：三行待制单放不下。
  repo.replaceLinkRows(env.db, {
    added: [{
      batchNo: '999998', fileName: 'old.csv', storeName: '测试店铺', amazonSellerId: 'S', statementNumber: 'ST', shipmentNumber: 'SH',
      payableInr: '1', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00', fxRate: '80', usd: '0.01', sellerId: 'S', ref: '20260901'
    }],
    recordedAt: '2026-09-10 08:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  assert.match(env.service.preflightRun().message, /Batch # 已超过 999999/);
  const overflow = env.service.run({ fxRate: '80', expectedRevision: env.service.getState().revision });
  assert.match(overflow.message, /Batch # 已超过 999999/);
  assert.equal(env.service.getState().pendingRowCount, 3);
  assert.equal(env.service.getState().nextBatchNo, '999999');
});

test('导入新的原始表后【导出文件】不可用，直到下一次制单', async (t) => {
  const env = setup(t);
  importThree(env);
  runPending(env);
  assert.equal(env.service.getState().canExport, true);
  const next = env.service.prepareImport({ filePaths: [env.csv('c.csv', [csvLine(1, 'c1')])] });
  assert.equal(env.service.getState().canExport, true);
  env.service.commitImport({ importToken: next.importToken });
  assert.equal(env.service.getState().canExport, false);
  assert.equal((await env.service.exportResult({ targetPath: env.target('x.xlsx') })).status, 'failed');
  const result = runPending(env, '50');
  assert.deepEqual([result.run.batchFrom, result.run.batchTo, result.run.rowCount], ['000004', '000004', 1]);
  assert.equal(env.service.resolveResultExport().rowCount, 1);
});

test('数据管理：三栏查询的列与显示格式、原始表查看与另存为、按导入日期导出', async (t) => {
  const env = setup(t);
  importThree(env);
  runPending(env, '94.598329');
  env.setClock(new Date(2026, 8, 11, 8, 0, 0));
  const later = env.service.prepareImport({ filePaths: [env.csv('c.csv', [csvLine(1, 'c1', '-250.5')])] });
  env.service.commitImport({ importToken: later.importToken });

  const results = env.service.listResults({ query: 'SELLER-a' });
  assert.deepEqual(results.headers, [...RESULT_HEADERS]);
  assert.deepEqual([results.total, results.rows], [2, [
    ['20260910-000001', 'SELLER-a1', '10.58', 'USD'],
    ['20260910-000002', 'SELLER-a2', '0.85', 'USD']
  ]]);
  const links = env.service.listLinks({ query: 'b.xlsx' });
  assert.deepEqual(links.headers, [...LINK_HEADERS]);
  assert.deepEqual(links.rows, [[
    'b.xlsx', '测试店铺', 'SELLER-b1', 'ST-b1', 'SH-b1', '2,500.00', 'Tester', '2026/9/6 11:05 PM',
    '000003', '94.59832900', '26.43', 'SELLER-b1', '20260910'
  ]]);
  assert.equal(env.service.listLinks({ limit: 2 }).rows.length, 2);
  assert.equal(env.service.listLinks({ limit: 2, offset: 2 }).rows.length, 1);

  const files = env.service.listRawFiles();
  assert.deepEqual(
    files.rows.map((row) => [row.fileName, row.importedAt, row.rowCount, row.statusText, row.linkRowCount]),
    [['c.csv', '2026-09-11 08:00:00', 1, '待制单', 0], ['b.xlsx', '2026-09-10 09:00:00', 1, '已制单', 1], ['a.csv', '2026-09-10 09:00:00', 2, '已制单', 2]]
  );
  assert.deepEqual(env.service.listRawFiles({ query: 'B.XL' }).rows.map((row) => row.fileName), ['b.xlsx']);

  const csvFile = files.rows.find((row) => row.fileName === 'a.csv');
  const viewed = env.service.getRawFile({ fileId: csvFile.id });
  assert.deepEqual(viewed.headers, [...RAW_HEADERS]);
  assert.deepEqual(viewed.rows[0], ['1', '测试店铺', 'SELLER-a1', 'ST-a1', 'SH-a1', '1000.5', 'Tester', 'Sep  5 2026  5:32AM']);
  assert.equal(env.service.getRawFile({ fileId: 9999 }).status, 'failed');

  // 另存为：按原始表模板重新生成 xlsx，再读回来与导入时是同一份数据。
  assert.equal(env.service.resolveRawFileSave({ fileId: csvFile.id }).defaultFileName, 'a.xlsx');
  const saved = await env.service.saveRawFile({ fileId: csvFile.id, targetPath: env.target('a-saved.xlsx') });
  assert.deepEqual([saved.status, saved.rowCount], ['success', 2]);
  const reparsed = parseRawFile(saved.filePath);
  assert.equal(reparsed.ok, true, reparsed.message);
  assert.deepEqual(reparsed.rows.map((row) => row.fingerprint), repo.getRawFile(env.db, csvFile.id).rows.map((row) => row.fingerprint));
  const savedSheet = await readSheet(saved.filePath);
  assert.deepEqual(savedSheet.getRow(1).values.slice(1), [0, ...RAW_HEADERS.slice(1)]);
  assert.deepEqual(savedSheet.getRow(2).values.slice(1), [1, '测试店铺', 'SELLER-a1', 'ST-a1', 'SH-a1', 1000.5, 'Tester', 'Sep  5 2026  5:32AM']);

  // 按导入时间的本机日期导出，含首尾；多个文件顺序拼接。
  assert.equal(env.service.resolveDataExport({ section: 'raw', startDate: '2026-09-11', endDate: '2026-09-10' }).status, 'failed');
  assert.equal(env.service.resolveDataExport({ section: 'raw', startDate: '2026-02-30', endDate: '2026-09-10' }).status, 'failed');
  assert.equal(env.service.resolveDataExport({ section: 'raw', startDate: '2026-09-12', endDate: '2026-09-13' }).status, 'failed');
  const firstDay = env.service.resolveDataExport({ section: 'raw', startDate: '2026-09-10', endDate: '2026-09-10' });
  assert.deepEqual([firstDay.rowCount, firstDay.defaultFileName], [3, 'Amazon Inbounds单原始表_20260910_20260910.xlsx']);
  const rawExport = await env.service.exportData({ section: 'raw', startDate: '2026-09-10', endDate: '2026-09-11', targetPath: env.target('raw.xlsx') });
  assert.equal(rawExport.rowCount, 4);
  assert.deepEqual(parseRawFile(rawExport.filePath).rows.map((row) => [row.statementNumber, row.payableInr]), [
    ['ST-a1', '1000.5'], ['ST-a2', '80'], ['ST-b1', '2500'], ['ST-c1', '-250.5']
  ]);

  assert.equal(env.service.resolveDataExport({ section: 'results' }).defaultFileName, 'Amazon Inbounds单结果表_全量_20260911.xlsx');
  assert.equal(env.service.resolveDataExport({ section: 'links' }).defaultFileName, 'Amazon Inbounds单关联表_20260911.xlsx');
  assert.equal(env.service.resolveDataExport({ section: 'other' }).status, 'failed');
  const resultExport = await env.service.exportData({ section: 'results', targetPath: env.target('results.xlsx') });
  assert.equal(resultExport.rowCount, 3);
  assert.equal((await env.service.exportData({ section: 'links', targetPath: 'relative.xlsx' })).status, 'failed');
});

test('关联表导出按模板带公式与数字格式，原样回导时没有变化', async (t) => {
  const env = setup(t);
  assert.equal(env.service.resolveDataExport({ section: 'links' }).status, 'failed');
  importThree(env);
  runPending(env, '94.598329');
  // 把 000002 的 USD 与 Seller ID 改成与公式结果不一致的值。
  const second = repo.listAllLinkRows(env.db).find((row) => row.batchNo === '000002');
  repo.replaceLinkRows(env.db, {
    modified: [{ id: second.id, row: { ...second, usd: '0.9', sellerId: 'OTHER-SELLER' } }],
    recordedAt: '2026-09-10 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });

  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  assert.deepEqual([exported.status, exported.rowCount], ['success', 3]);
  const sheet = await readSheet(exported.filePath);
  assert.equal(sheet.name, 'Sheet1');
  assert.deepEqual(sheet.views.map((view) => [view.state, view.ySplit]), [['frozen', 1]]);
  assert.deepEqual(sheet.getRow(1).values.slice(1), [...LINK_HEADERS]);
  assert.deepEqual(sheet.columns.map((column) => column.width), [13.5, 14.5, 18.5, 20.7, 19.8, 26.8, 15.2, 19.7, 14.5, 14.5, 14.5, 20.5, 23.8]);
  const row = sheet.getRow(2);
  assert.deepEqual(row.getCell(11).value, { formula: 'ROUND(F2/J2,2)', result: 10.58 });
  assert.deepEqual(row.getCell(12).value, { formula: 'C2', result: 'SELLER-a1' });
  assert.deepEqual([row.getCell(6).value, row.getCell(9).value, row.getCell(10).value, row.getCell(13).value], [1000.5, '000001', 94.598329, 20260910]);
  assert.deepEqual(
    [6, 8, 9, 10, 11].map((column) => row.getCell(column).numFmt),
    ['#,##0.00', '[$-409]yyyy/m/d h:mm AM/PM;@', '@', '0.00000000', '#,##0.00']
  );
  // 文件里的写法与模板逐字一致（ExcelJS 读回时会去掉反斜杠）。
  assert.match(XLSX.read(fs.readFileSync(exported.filePath), { bookFiles: true }).files['xl/styles.xml'].content.toString('utf8'),
    /formatCode="\[\$-409\]yyyy\/m\/d\\ h:mm\\ AM\/PM;@"/);
  assert.ok(row.getCell(8).value instanceof Date);
  // 与公式结果不一致的格写静态值，打开文件后不会被公式改回。
  assert.deepEqual([sheet.getRow(3).getCell(11).value, sheet.getRow(3).getCell(12).value], [0.9, 'OTHER-SELLER']);

  const reparsed = parseLinkFile(exported.filePath);
  assert.equal(reparsed.ok, true, reparsed.message);
  const unchanged = env.service.prepareLinkImport({ filePath: exported.filePath });
  assert.deepEqual([unchanged.status, unchanged.changed, unchanged.importToken], ['success', false, undefined]);
  assert.deepEqual(unchanged.summary, { currentRows: 3, incomingRows: 3, added: 0, modified: 0, removed: 0, unchanged: 3, usdMismatch: 1 });
});

// 把导出的关联表改一改再存成新文件。
async function editLinkWorkbook(sourcePath, targetPath, edit) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(sourcePath);
  edit(workbook.worksheets[0]);
  await workbook.xlsx.writeFile(targetPath);
  return targetPath;
}

test('回导关联表：整表替换，确认页给出新增 / 修改 / 删除 / 不变，确认后结果表同步变化并留痕', async (t) => {
  const env = setup(t);
  importThree(env);
  runPending(env, '80');
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const edited = await editLinkWorkbook(exported.filePath, env.target('links-edited.xlsx'), (sheet) => {
    // 000001 改汇率与 USD；删除 000002；新增 000010（Batch # 被 Excel 存成了数值）。
    sheet.getRow(2).getCell(10).value = 100;
    sheet.getRow(2).getCell(11).value = 10.01;
    sheet.spliceRows(3, 1);
    sheet.addRow(['manual.csv', '测试店铺', 'SELLER-m1', 'ST-m1', 'SH-m1', 500, 'Tester', new Date(Date.UTC(2026, 8, 7, 14, 0, 0)), 10, 80, 6.2, 'SELLER-m1', 20260911]);
  });

  env.setClock(new Date(2026, 8, 11, 10, 0, 0));
  const prepared = env.service.prepareLinkImport({ filePath: edited });
  assert.equal(prepared.status, 'success', prepared.message);
  assert.deepEqual(prepared.summary, { currentRows: 3, incomingRows: 3, added: 1, modified: 1, removed: 1, unchanged: 1, usdMismatch: 1 });
  assert.deepEqual([prepared.changed, prepared.resultRowsBefore, prepared.resultRowsAfter], [true, 3, 3]);
  assert.equal(repo.listAllLinkRows(env.db).length, 3, '预检只读');

  const committed = env.service.commitLinkImport({ importToken: prepared.importToken });
  assert.deepEqual([committed.status, committed.added, committed.modified, committed.removed], ['success', 1, 1, 1]);
  assert.deepEqual(
    env.service.listResults().rows,
    [['20260910-000001', 'SELLER-a1', '10.01', 'USD'], ['20260910-000003', 'SELLER-b1', '31.25', 'USD'], ['20260911-000010', 'SELLER-m1', '6.20', 'USD']]
  );
  assert.equal(committed.state.nextBatchNo, '000011');
  assert.deepEqual(
    repo.listLinkHistory(env.db).map((item) => [item.operation, item.batchNo, item.snapshot.usd]),
    [['link-import-delete', '000002', '1'], ['link-import-update', '000001', '12.51']]
  );
  assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'failed');

  // 预检之后数据变了：整体拒绝。
  const again = env.service.prepareLinkImport({ filePath: exported.filePath });
  const fileId = env.service.listRawFiles().rows.find((row) => row.fileName === 'b.xlsx').id;
  env.service.deleteRawFile({ fileId, expectedRevision: env.service.getState().revision });
  const stale = env.service.commitLinkImport({ importToken: again.importToken });
  assert.deepEqual([stale.status, stale.code], ['failed', 'state-changed']);
  assert.equal(env.service.discardLinkImport(again.importToken).status, 'success');
});

test('回导时改了 Batch # 的行仍挂在原来的原始行上：重新制单不会多出一行，删除原始表带得走', async (t) => {
  const env = setup(t);
  importThree(env);
  runPending(env, '80');
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  // 000002 改成 000050，其余不动。
  const edited = await editLinkWorkbook(exported.filePath, env.target('links-renumbered.xlsx'), (sheet) => {
    sheet.getRow(3).getCell(9).value = '000050';
  });
  const prepared = env.service.prepareLinkImport({ filePath: edited });
  assert.deepEqual(prepared.summary, { currentRows: 3, incomingRows: 3, added: 1, modified: 0, removed: 1, unchanged: 2, usdMismatch: 0 });
  assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.sellerId]), [['000001', 'SELLER-a1'], ['000003', 'SELLER-b1'], ['000050', 'SELLER-a2']]);
  assert.equal(env.service.listRawFiles().rows.find((row) => row.fileName === 'a.csv').linkRowCount, 2);
  // 【导出文件】仍是本次制单的三行，带上改过的 Batch #。
  const batch = await env.service.exportResult({ targetPath: env.target('batch.xlsx') });
  assert.equal(batch.rowCount, 3);

  // 重新制单：两行都沿用现有的 Batch #，不新增。
  const remake = env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(remake.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([preflight.keptRows, preflight.newRows], [2, 0]);
  const result = env.service.run({ fxRate: '100', remakeToken: remake.remakeToken });
  assert.deepEqual([result.status, result.run.insertedRows, result.run.updatedRows], ['success', 0, 2]);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.fxRate, row.usd]),
    [['000001', '100', '10.01'], ['000003', '80', '31.25'], ['000050', '100', '0.8']]
  );

  // 删除原始表：改过号的行一起删掉，不留下没有来源的结果行。
  const listed = env.service.listRawFiles();
  const removed = env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'a.csv').id, expectedRevision: listed.revision });
  assert.deepEqual([removed.status, removed.deletedLinkRows], ['success', 2]);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.batchNo), ['000003']);
});

test('回导关联表的校验：字段为空、类型不对、Batch # 重复都整份拒绝并指出行号', async (t) => {
  const env = setup(t);
  importThree(env);
  runPending(env);
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const edited = await editLinkWorkbook(exported.filePath, env.target('links-bad.xlsx'), (sheet) => {
    sheet.getRow(2).getCell(2).value = null;
    sheet.getRow(3).getCell(9).value = '000003';
    sheet.getRow(4).getCell(13).value = 'tomorrow';
  });
  const rejected = env.service.prepareLinkImport({ filePath: edited });
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.message, /关联表校验未通过/);
  assert.deepEqual(rejected.detailLines, [
    '第 2 行：StoreName 为空',
    '第 4 行：Ref 须为 8 位数字；Batch # 000003 与第 3 行重复'
  ]);
  assert.equal(env.service.prepareLinkImport({ filePath: env.csv('links.csv', []) }).status, 'failed');
  assert.equal(repo.listAllLinkRows(env.db).length, 3);
});

test('删除原始表：连同由它制单生成的关联表行一起删除并留痕，列表过期时拒绝', (t) => {
  const env = setup(t);
  importThree(env);
  runPending(env);
  const listed = env.service.listRawFiles();
  const csvFile = listed.rows.find((row) => row.fileName === 'a.csv');
  assert.equal(csvFile.linkRowCount, 2);
  assert.equal(env.service.deleteRawFile({ fileId: csvFile.id, expectedRevision: listed.revision - 1 }).code, 'state-changed');
  assert.equal(env.service.deleteRawFile({ fileId: csvFile.id }).status, 'failed');

  const removed = env.service.deleteRawFile({ fileId: csvFile.id, expectedRevision: listed.revision });
  assert.deepEqual([removed.status, removed.fileName, removed.deletedRawRows, removed.deletedLinkRows], ['success', 'a.csv', 2, 2]);
  assert.deepEqual([removed.state.rawFileCount, removed.state.linkRowCount, removed.state.nextBatchNo], [1, 1, '000004']);
  assert.deepEqual(repo.listLinkHistory(env.db).map((item) => [item.operation, item.batchNo]), [['raw-file-delete', '000001'], ['raw-file-delete', '000002']]);
  // 本批三行只剩一行，导出的是关联表里现有的那一行。
  assert.equal(env.service.resolveResultExport().rowCount, 1);

  // 删除之后同一份文件按新数据导入。
  const again = env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(again.kind, 'new');
});
