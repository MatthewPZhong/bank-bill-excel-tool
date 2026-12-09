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
const { openRichWorkbook } = require('../../../src/backend/xlsx/rich-workbook');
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
    amazonInboundsListLinkRowsByIds: (payload) => repo.listLinkRowsByIds(db, payload),
    amazonInboundsCountLinkRowsByRun: (payload) => repo.countLinkRowsByRun(db, payload),
    amazonInboundsListDetachedRawRows: () => repo.listDetachedRawRows(db),
    amazonInboundsListFormerLinkWritings: () => repo.listFormerLinkWritings(db),
    amazonInboundsListAllLinkRows: () => repo.listAllLinkRows(db),
    amazonInboundsListLinkRowsByRun: (payload) => repo.listLinkRowsByRun(db, payload),
    amazonInboundsListRawFiles: (payload) => repo.listRawFiles(db, payload),
    amazonInboundsGetRawFile: (payload, options) => repo.getRawFile(db, payload, options),
    amazonInboundsSummarizeRawFilesByImportedDate: (payload) => repo.summarizeRawFilesByImportedDate(db, payload),
    amazonInboundsListRawFilesByImportedDate: (payload) => repo.listRawFilesByImportedDate(db, payload),
    amazonInboundsDeleteRawFile: (payload) => repo.deleteRawFile(db, payload),
    amazonInboundsReplaceLinkRows: (payload) => repo.replaceLinkRows(db, payload)
  };
  const logs = [];
  let clock = new Date(2026, 8, 10, 9, 0, 0);
  const service = createAmazonInboundsService({ store, log: (entry) => logs.push(entry), now: () => clock });
  return {
    dir, db, service, logs, store,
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
async function importThree(env) {
  const prepared = await env.service.prepareImport({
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

  const committed = await importThree(env);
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

test('导入比对：混合与批内重复阻断，已导入未制单只提示，全部已制单进入重新制单', async (t) => {
  const env = setup(t);
  await importThree(env);

  const pendingAgain = await env.service.prepareImport({ filePaths: [env.csv('a-copy.csv', [csvLine(9, 'a1'), csvLine(8, 'a2', '80.00')])] });
  assert.deepEqual([pendingAgain.status, pendingAgain.kind, pendingAgain.pendingRows], ['success', 'existing-pending', 2]);

  runPending(env);
  const mixed = await env.service.prepareImport({ filePaths: [env.csv('mixed.csv', [csvLine(1, 'a1'), csvLine(2, 'new')])] });
  assert.deepEqual([mixed.status, mixed.code], ['failed', 'mixed']);
  assert.deepEqual(mixed.detailLines, ['mixed.csv：与之前导入的原始表一致 1 行，不一致 1 行']);

  const duplicated = await env.service.prepareImport({ filePaths: [env.csv('dup.csv', [csvLine(1, 'x1'), csvLine(2, 'x1')])] });
  assert.deepEqual([duplicated.status, duplicated.code], ['failed', 'batch-duplicate']);

  const badHeader = path.join(env.dir, 'bad.csv');
  fs.writeFileSync(badHeader, 'A,B\r\n1,2\r\n');
  const broken = await env.service.prepareImport({ filePaths: [badHeader, env.csv('ok.csv', [csvLine(1, 'y1')])] });
  assert.equal(broken.status, 'failed');
  assert.match(broken.message, /表头与「Amazon Inbounds单原始表」模板不一致：bad\.csv/);

  const remake = await env.service.prepareImport({ filePaths: [env.csv('renamed.csv', [csvLine(5, 'a2', '80'), csvLine(6, 'a1')])] });
  assert.deepEqual([remake.status, remake.kind, remake.rowCount, typeof remake.remakeToken], ['success', 'remake', 2, 'string']);
  // 以上比对都是只读的。
  assert.deepEqual(env.service.getState().rawFileCount, 2);
});

test('重新制单：沿用原 Batch #，只覆盖汇率、USD、Ref；关联表里已不存在的行分配新 Batch #；原值留痕', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env);
  // 关联表里删掉 000002，模拟回导时删除过该行。
  const second = repo.listAllLinkRows(env.db).find((row) => row.batchNo === '000002');
  repo.replaceLinkRows(env.db, {
    removedIds: [second.id], recordedAt: '2026-09-10 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });

  // 两天后重新导入同一份数据：Ref 取确认汇率当天的日期。
  env.setClock(new Date(2026, 8, 12, 15, 30, 0));
  const remake = await env.service.prepareImport({ filePaths: [env.csv('again.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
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
  const expired = await env.service.prepareImport({ filePaths: [env.csv('again.csv', [csvLine(1, 'a1')])] });
  env.setClock(new Date(2026, 8, 12, 16, 1, 0));
  assert.match(env.service.run({ fxRate: '100', remakeToken: expired.remakeToken }).message, /重新制单已失效/);
});

test('预检之后数据变了：入库、制单、重新制单都整体拒绝，不做部分写入', async (t) => {
  const env = setup(t);
  const first = await env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1')])] });
  const second = await env.service.prepareImport({ filePaths: [env.csv('b.csv', [csvLine(1, 'b1')])] });
  assert.equal(env.service.commitImport({ importToken: first.importToken }).status, 'success');
  const stale = env.service.commitImport({ importToken: second.importToken });
  assert.deepEqual([stale.status, stale.code], ['failed', 'state-changed']);
  assert.equal(env.service.commitImport({ importToken: first.importToken }).status, 'failed');
  assert.equal(env.service.getState().rawFileCount, 1);

  const preflight = env.service.preflightRun();
  const again = await env.service.prepareImport({ filePaths: [env.csv('b.csv', [csvLine(1, 'b1')])] });
  env.service.commitImport({ importToken: again.importToken });
  const staleRun = env.service.run({ fxRate: '80', expectedRevision: preflight.revision });
  assert.deepEqual([staleRun.status, staleRun.code], ['failed', 'state-changed']);
  assert.equal(env.service.getState().linkRowCount, 0);

  runPending(env);
  const remake = await env.service.prepareImport({ filePaths: [env.csv('a2.csv', [csvLine(1, 'a1')])] });
  const fileId = env.service.listRawFiles().rows.find((row) => row.fileName === 'b.csv').id;
  assert.equal(env.service.deleteRawFile({ fileId, expectedRevision: env.service.getState().revision }).status, 'success');
  const staleRemake = env.service.run({ fxRate: '90', remakeToken: remake.remakeToken });
  assert.deepEqual([staleRemake.status, staleRemake.code], ['failed', 'state-changed']);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.fxRate), ['80']);
});

test('制单的拦截：没有待制单、汇率不合法、Batch # 用尽', async (t) => {
  const env = setup(t);
  assert.deepEqual(plain(env.service.preflightRun()).code, 'nothing-pending');
  await importThree(env);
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
  await importThree(env);
  runPending(env);
  assert.equal(env.service.getState().canExport, true);
  const next = await env.service.prepareImport({ filePaths: [env.csv('c.csv', [csvLine(1, 'c1')])] });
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
  await importThree(env);
  runPending(env, '94.598329');
  env.setClock(new Date(2026, 8, 11, 8, 0, 0));
  const later = await env.service.prepareImport({ filePaths: [env.csv('c.csv', [csvLine(1, 'c1', '-250.5')])] });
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
  const reparsed = await parseRawFile(saved.filePath);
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
  assert.deepEqual((await parseRawFile(rawExport.filePath)).rows.map((row) => [row.statementNumber, row.payableInr]), [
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
  await importThree(env);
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

  const reparsed = await parseLinkFile(exported.filePath);
  assert.equal(reparsed.ok, true, reparsed.message);
  const unchanged = await env.service.prepareLinkImport({ filePath: exported.filePath });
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
  await importThree(env);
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
  const prepared = await env.service.prepareLinkImport({ filePath: edited });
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
  const again = await env.service.prepareLinkImport({ filePath: exported.filePath });
  const fileId = env.service.listRawFiles().rows.find((row) => row.fileName === 'b.xlsx').id;
  env.service.deleteRawFile({ fileId, expectedRevision: env.service.getState().revision });
  const stale = env.service.commitLinkImport({ importToken: again.importToken });
  assert.deepEqual([stale.status, stale.code], ['failed', 'state-changed']);
  assert.equal(env.service.discardLinkImport(again.importToken).status, 'success');
});

test('回导时改了 Batch # 的行仍挂在原来的原始行上：重新制单不会多出一行，删除原始表带得走', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  // 000002 改成 000050，其余不动。
  const edited = await editLinkWorkbook(exported.filePath, env.target('links-renumbered.xlsx'), (sheet) => {
    sheet.getRow(3).getCell(9).value = '000050';
  });
  const prepared = await env.service.prepareLinkImport({ filePath: edited });
  assert.deepEqual(prepared.summary, { currentRows: 3, incomingRows: 3, added: 1, modified: 0, removed: 1, unchanged: 2, usdMismatch: 0 });
  assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.sellerId]), [['000001', 'SELLER-a1'], ['000003', 'SELLER-b1'], ['000050', 'SELLER-a2']]);
  assert.equal(env.service.listRawFiles().rows.find((row) => row.fileName === 'a.csv').linkRowCount, 2);
  // 【导出文件】仍是本次制单的三行，带上改过的 Batch #。
  const batch = await env.service.exportResult({ targetPath: env.target('batch.xlsx') });
  assert.equal(batch.rowCount, 3);

  // 重新制单：两行都沿用现有的 Batch #，不新增。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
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
  await importThree(env);
  runPending(env);
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const edited = await editLinkWorkbook(exported.filePath, env.target('links-bad.xlsx'), (sheet) => {
    sheet.getRow(2).getCell(2).value = null;
    sheet.getRow(3).getCell(9).value = '000003';
    sheet.getRow(4).getCell(13).value = 'tomorrow';
  });
  const rejected = await env.service.prepareLinkImport({ filePath: edited });
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.message, /关联表校验未通过/);
  assert.deepEqual(rejected.detailLines, [
    '第 2 行：StoreName 为空',
    '第 4 行：Ref 须为 8 位数字；Batch # 000003 与第 3 行重复'
  ]);
  assert.equal((await env.service.prepareLinkImport({ filePath: env.csv('links.csv', []) })).status, 'failed');
  assert.equal(repo.listAllLinkRows(env.db).length, 3);
});

test('删除原始表：连同由它制单生成的关联表行一起删除并留痕，列表过期时拒绝', async (t) => {
  const env = setup(t);
  await importThree(env);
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
  const again = await env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(again.kind, 'new');
});

test('查询按界面上显示的文本匹配：补零的金额、币种、带千分位的金额与显示格式的时间都查得到', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  // USD：12.51、1（显示 1.00）、31.25。
  assert.deepEqual(env.service.listResults({ query: '1.00' }).rows, [['20260910-000002', 'SELLER-a2', '1.00', 'USD']]);
  assert.equal(env.service.listResults({ query: 'usd' }).total, 3);
  assert.equal(env.service.listResults({ query: '测试店铺' }).total, 0, '结果表不显示店铺名');
  assert.deepEqual(env.service.listResults({ query: 'USD', limit: 2, offset: 2 }).rows.map((row) => row[0]), ['20260910-000003']);

  const batches = (query) => env.service.listLinks({ query }).rows.map((row) => row[8]);
  assert.deepEqual(batches('2,500.00'), ['000003']);
  assert.deepEqual(batches('2500.00'), ['000003']);
  assert.deepEqual(batches('80.00000000'), ['000001', '000002', '000003']);
  assert.deepEqual(batches('2026/9/6 11:05 pm'), ['000003']);
  assert.deepEqual(batches('20260910-000002'), ['000002']);
  assert.deepEqual(batches('没有这个词'), []);
});

test('本批的关联表行全部删掉后【导出文件】不可用；只删一部分时仍可导出剩下的行', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env);
  const fileId = (name) => env.service.listRawFiles().rows.find((row) => row.fileName === name).id;
  const partial = env.service.deleteRawFile({ fileId: fileId('b.xlsx'), expectedRevision: env.service.getState().revision });
  assert.equal(partial.state.canExport, true);
  const all = env.service.deleteRawFile({ fileId: fileId('a.csv'), expectedRevision: env.service.getState().revision });
  assert.equal(all.state.canExport, false);
  assert.equal(env.service.getState().canExport, false);
  assert.equal(env.service.resolveResultExport().status, 'failed');
});

test('原始表另存为之后再导入仍是同一批数据：带秒的时间不会被抹成整分钟而重复制单', async (t) => {
  const env = setup(t);
  const withSeconds = 46270 + (9 * 3600 + 13 * 60 + 42) / 86400;
  const prepared = await env.service.prepareImport({
    filePaths: [env.xlsx('s.xlsx', [[1, '测试店铺', 'SELLER-s1', 'ST-s1', 'SH-s1', 100, 'Tester', withSeconds]])]
  });
  assert.equal(prepared.kind, 'new', prepared.message);
  env.service.commitImport({ importToken: prepared.importToken });
  runPending(env);
  assert.equal(repo.listAllLinkRows(env.db)[0].approvedOn, '2026-09-05T09:13:42');

  const fileId = env.service.listRawFiles().rows[0].id;
  const saved = await env.service.saveRawFile({ fileId, targetPath: env.target('s-saved.xlsx') });
  assert.equal(saved.status, 'success', saved.message);
  const again = await env.service.prepareImport({ filePaths: [saved.filePath] });
  assert.equal(again.kind, 'remake', '另存出来的文件应与库内数据全部一致');

  // 库里存的是只到分钟的旧写法时，另存为也要写出读得回来的时间。
  env.db.prepare("UPDATE amazon_inbounds_raw_rows SET approved_on_text = '2026/9/5 9:13 AM'").run();
  const resaved = await env.service.saveRawFile({ fileId, targetPath: env.target('s-resaved.xlsx') });
  assert.equal((await env.service.prepareImport({ filePaths: [resaved.filePath] })).kind, 'remake');
});

test('从关联表删掉的行再恢复回来时挂回原来的原始行：重新制单不会给同一笔再编一个 Batch #', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const original = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const lineage = () => repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.rawRowId !== null]);
  const importLinks = async (filePath) => {
    const prepared = await env.service.prepareLinkImport({ filePath });
    assert.equal(prepared.status, 'success', prepared.message);
    assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
    return prepared;
  };

  // 删掉 000001，再把原来的导出文件原样导回去。
  await importLinks(await editLinkWorkbook(original.filePath, env.target('without-1.xlsx'), (sheet) => sheet.spliceRows(2, 1)));
  assert.deepEqual(lineage(), [['000002', true], ['000003', true]]);
  assert.deepEqual((await importLinks(original.filePath)).summary.added, 1);
  assert.deepEqual(lineage(), [['000001', true], ['000002', true], ['000003', true]]);

  // 在关联表里更正过金额的行：删掉再恢复，按它离开关联表时的写法认回同一条原始行。
  const corrected = await editLinkWorkbook(original.filePath, env.target('corrected.xlsx'), (sheet) => {
    sheet.getRow(3).getCell(6).value = 96;
    sheet.getRow(3).getCell(11).value = 1.2;
  });
  await importLinks(corrected);
  await importLinks(await editLinkWorkbook(corrected, env.target('corrected-without-2.xlsx'), (sheet) => sheet.spliceRows(3, 1)));
  assert.deepEqual(lineage(), [['000001', true], ['000003', true]]);
  await importLinks(corrected);
  assert.deepEqual(lineage(), [['000001', true], ['000002', true], ['000003', true]]);
  // 恢复回来的行回到原来那次制单里，【导出文件】仍是三行。
  assert.equal(env.service.resolveResultExport().rowCount, 3);

  const remake = await env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(remake.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([preflight.keptRows, preflight.newRows], [2, 0]);
  assert.equal(env.service.run({ fxRate: '100', remakeToken: remake.remakeToken }).status, 'success');
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.batchNo), ['000001', '000002', '000003']);
});

test('回导时业务列相同的行有多个来源候选：不按行序认领，整份拒绝；能唯一确定的改号照常通过', async (t) => {
  const env = setup(t);
  // 两个文件里各一行，只有金额不同。
  const prepared = await env.service.prepareImport({
    filePaths: [env.csv('a.csv', [csvLine(1, 'same', '100')]), env.csv('b.csv', [csvLine(1, 'same', '200')])]
  });
  env.service.commitImport({ importToken: prepared.importToken });
  runPending(env, '80');
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const importLinks = async (filePath) => {
    const result = await env.service.prepareLinkImport({ filePath });
    if (result.status === 'success') assert.equal(env.service.commitLinkImport({ importToken: result.importToken }).status, 'success');
    return result;
  };

  // 把两行的金额更正成一样：Batch # 没变，各自的来源不变。
  const equalized = await editLinkWorkbook(exported.filePath, env.target('equalized.xlsx'), (sheet) => {
    for (const rowNumber of [2, 3]) {
      sheet.getRow(rowNumber).getCell(6).value = 160;
      sheet.getRow(rowNumber).getCell(11).value = 2;
    }
  });
  assert.equal((await importLinks(equalized)).status, 'success');
  const sourceFileOf = () => new Map(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.rawFileId]));
  const before = sourceFileOf();
  assert.notEqual(before.get('000001'), before.get('000002'));

  // 两行都改号：分不清哪一行对应哪个文件。
  const renumbered = await editLinkWorkbook(equalized, env.target('renumbered.xlsx'), (sheet) => {
    sheet.getRow(2).getCell(9).value = '000008';
    sheet.getRow(3).getCell(9).value = '000007';
  });
  const rejected = await importLinks(renumbered);
  assert.deepEqual([rejected.status, rejected.code], ['failed', 'lineage-ambiguous']);
  assert.match(rejected.detailLines[0], /Batch # 000008、000007 的 7 个业务列与现有关联表的 Batch # 000001、000002 相同/);
  assert.deepEqual([...sourceFileOf()], [...before], '被拒绝的导入不改动关联表');

  // 只改其中一行的号：另一行原地不动，来源唯一。
  const single = await editLinkWorkbook(equalized, env.target('single.xlsx'), (sheet) => {
    sheet.getRow(3).getCell(9).value = '000009';
  });
  assert.equal((await importLinks(single)).status, 'success');
  assert.deepEqual([...sourceFileOf()], [['000001', before.get('000001')], ['000009', before.get('000002')]]);

  // 删掉的行恢复时也一样：两行业务列相同、对着同一条被删掉的原始行，拒绝。
  const withoutNine = await editLinkWorkbook(single, env.target('without-9.xlsx'), (sheet) => sheet.spliceRows(3, 1));
  assert.equal((await importLinks(withoutNine)).status, 'success');
  const doubled = await editLinkWorkbook(single, env.target('doubled.xlsx'), (sheet) => {
    const values = sheet.getRow(3).values.slice(1);
    values[8] = '000010';
    values[10] = 2;
    values[11] = values[2];
    sheet.addRow(values);
  });
  const ambiguous = await importLinks(doubled);
  assert.deepEqual([ambiguous.status, ambiguous.code], ['failed', 'lineage-ambiguous']);
  assert.match(ambiguous.detailLines[0], /与之前从关联表删掉的行相同/);
});

test('金额写不准时不制单、不导出：换算出的 USD 超过 15 位有效数字拒绝；Ref 的前导零导出后读得回来', async (t) => {
  const env = setup(t);
  const prepared = await env.service.prepareImport({ filePaths: [env.csv('big.csv', [csvLine(1, 'big', '1234567890123.45')])] });
  env.service.commitImport({ importToken: prepared.importToken });
  const preflight = env.service.preflightRun();
  const refused = env.service.run({ fxRate: '0.07', expectedRevision: preflight.revision });
  assert.equal(refused.status, 'failed');
  assert.match(refused.message, /有 1 行的 USD 超过 15 位有效数字/);
  assert.equal(repo.listAllLinkRows(env.db).length, 0);

  assert.equal(env.service.run({ fxRate: '80', expectedRevision: preflight.revision }).status, 'success');
  const { buildResultWorkbook } = require('../../../src/main-process/amazon-inbounds/workbook-writer');
  await assert.rejects(
    buildResultWorkbook([{ ref: '20260910', batchNo: '000001', sellerId: 'S', usd: '90071992547409.93' }]),
    /20260910-000001 的 amount 无法精确写成 Excel 数值/
  );

  // Ref 以 0 开头：写成文本，原样回导没有变化。
  const row = repo.listAllLinkRows(env.db)[0];
  repo.replaceLinkRows(env.db, {
    modified: [{ id: row.id, row: { ...row, ref: '02010910' } }],
    recordedAt: '2026-09-10 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  assert.equal((await readSheet(exported.filePath)).getRow(2).getCell(13).value, '02010910');
  const unchanged = await env.service.prepareLinkImport({ filePath: exported.filePath });
  assert.deepEqual([unchanged.status, unchanged.changed], ['success', false]);
});

test('Batch # 被复用之后把旧关联表导回来：恢复的行挂回自己的原始行，不会错挂到复用了它号码的那一笔上', async (t) => {
  const env = setup(t);
  const first = await env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  env.service.commitImport({ importToken: first.importToken });
  runPending(env, '80');
  const old = await env.service.exportData({ section: 'links', targetPath: env.target('old.xlsx') });
  const importLinks = async (filePath) => {
    const prepared = await env.service.prepareLinkImport({ filePath });
    assert.equal(prepared.status, 'success', prepared.message);
    assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  };
  // 删掉末尾的 000002（a2），再制一批：b1 复用 000002。
  await importLinks(await editLinkWorkbook(old.filePath, env.target('without-2.xlsx'), (sheet) => sheet.spliceRows(3, 1)));
  const second = await env.service.prepareImport({ filePaths: [env.csv('b.csv', [csvLine(1, 'b1', '160')])] });
  env.service.commitImport({ importToken: second.importToken });
  runPending(env, '80');
  const rawIdOf = (statementNumber) => env.db.prepare('SELECT id FROM amazon_inbounds_raw_rows WHERE statement_number = ?').get(statementNumber).id;
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber]), [['000001', 'ST-a1'], ['000002', 'ST-b1']]);

  // 把最早导出的旧表（000001 = a1、000002 = a2，没有 b1）导回来。
  await importLinks(old.filePath);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.rawRowId]),
    [['000001', 'ST-a1', rawIdOf('ST-a1')], ['000002', 'ST-a2', rawIdOf('ST-a2')]]
  );
  // a.csv 重新制单：两行都沿用，不新增；删除 b.csv 不会带走 a2 的行。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([remake.kind, preflight.keptRows, preflight.newRows], ['remake', 2, 0]);
  const listed = env.service.listRawFiles();
  const removed = env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'b.csv').id, expectedRevision: listed.revision });
  assert.deepEqual([removed.status, removed.deletedLinkRows], ['success', 0]);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.batchNo), ['000001', '000002']);
});

test('同一行更正过两次、Batch # 又被复用之后，把中间那一版关联表导回来：恢复的行挂回自己的原始行，重新制单不会多出一笔', async (t) => {
  const env = setup(t);
  const first = await env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '100')])] });
  env.service.commitImport({ importToken: first.importToken });
  runPending(env, '80');
  const importLinks = async (filePath) => {
    const prepared = await env.service.prepareLinkImport({ filePath });
    assert.equal(prepared.status, 'success', [prepared.message, ...(prepared.detailLines || [])].join('\n'));
    assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
    return prepared.summary;
  };
  const exportLinks = async (name) => (await env.service.exportData({ section: 'links', targetPath: env.target(name) })).filePath;
  const setSecond = (inr, usd) => (sheet) => {
    sheet.getRow(3).getCell(6).value = inr;
    sheet.getRow(3).getCell(11).value = usd;
  };
  // 000002（a2）的金额先更正为 90，导出这一版；再更正为 80；最后从关联表删掉这一行。
  await importLinks(await editLinkWorkbook(await exportLinks('v100.xlsx'), env.target('to-90.xlsx'), setSecond(90, 1.13)));
  const middle = await exportLinks('middle.xlsx');
  await importLinks(await editLinkWorkbook(middle, env.target('to-80.xlsx'), setSecond(80, 1)));
  await importLinks(await editLinkWorkbook(await exportLinks('v80.xlsx'), env.target('without-2.xlsx'), (sheet) => sheet.spliceRows(3, 1)));
  // 再制一批：b1 复用 000002。
  const second = await env.service.prepareImport({ filePaths: [env.csv('b.csv', [csvLine(1, 'b1', '160')])] });
  env.service.commitImport({ importToken: second.importToken });
  runPending(env, '80');
  const rawOf = (statementNumber) => env.db.prepare('SELECT id, file_id AS fileId FROM amazon_inbounds_raw_rows WHERE statement_number = ?').get(statementNumber);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.rawRowId]),
    [['000001', 'ST-a1', rawOf('ST-a1').id], ['000002', 'ST-b1', rawOf('ST-b1').id]]
  );
  // a2 已经不在关联表里；它在关联表里留过 100、90、80 三份写法。
  assert.deepEqual(repo.listDetachedRawRows(env.db).map((row) => row.statementNumber), ['ST-a2']);
  assert.deepEqual(
    repo.listFormerLinkWritings(env.db).map((row) => [row.rawRowId, row.payableInr]),
    ['100', '90', '80'].map((payableInr) => [rawOf('ST-a2').id, payableInr])
  );

  // 把金额还是 90 的那一版原样导回来：000002 换回 a2，来源是 a2 自己的原始行，不是现在占着这个号的 b1。
  const summary = await importLinks(middle);
  assert.deepEqual([summary.added, summary.modified, summary.removed, summary.unchanged], [0, 1, 0, 1]);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.payableInr, row.rawRowId, row.rawFileId]),
    [['000001', 'ST-a1', '1000.5', rawOf('ST-a1').id, rawOf('ST-a1').fileId], ['000002', 'ST-a2', '90', rawOf('ST-a2').id, rawOf('ST-a2').fileId]]
  );

  // a.csv 重新制单：两行都沿用原来的 Batch #，不新增；a2 在关联表里仍然只有一行。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '100')])] });
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([remake.kind, preflight.keptRows, preflight.newRows], ['remake', 2, 0]);
  const rerun = env.service.run({ fxRate: '80', expectedRevision: preflight.revision, remakeToken: remake.remakeToken });
  assert.equal(rerun.status, 'success', rerun.message);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber]), [['000001', 'ST-a1'], ['000002', 'ST-a2']]);
  // 被旧文件顶掉的 b1 没有丢：它成了已脱离的原始行，再导入 b.csv 是重新制单，给它补一个新号。
  const again = await env.service.prepareImport({ filePaths: [env.csv('b.csv', [csvLine(1, 'b1', '160')])] });
  const afterwards = env.service.preflightRun({ remakeToken: again.remakeToken });
  assert.deepEqual([again.kind, afterwards.keptRows, afterwards.newRows], ['remake', 0, 1]);
});

test('被删的行先重新制单拿到新号、再把它更正前的那一版关联表导回来：来源跟着内容走，同一笔不会既在旧号又在新号上', async (t) => {
  const env = setup(t);
  const first = await env.service.prepareImport({ filePaths: [env.csv('a.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '100')])] });
  env.service.commitImport({ importToken: first.importToken });
  runPending(env, '80');
  const importLinks = async (filePath) => {
    const prepared = await env.service.prepareLinkImport({ filePath });
    assert.equal(prepared.status, 'success', [prepared.message, ...(prepared.detailLines || [])].join('\n'));
    assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
    return prepared.summary;
  };
  const exportLinks = async (name) => (await env.service.exportData({ section: 'links', targetPath: env.target(name) })).filePath;
  const remake = async (name, lines) => {
    const prepared = await env.service.prepareImport({ filePaths: [env.csv(name, lines)] });
    assert.equal(prepared.kind, 'remake', prepared.message);
    const preflight = env.service.preflightRun({ remakeToken: prepared.remakeToken });
    const result = env.service.run({ fxRate: '80', expectedRevision: preflight.revision, remakeToken: prepared.remakeToken });
    assert.equal(result.status, 'success', result.message);
    return [preflight.keptRows, preflight.newRows];
  };
  const linesA = [csvLine(1, 'a1'), csvLine(2, 'a2', '100')];
  // 000002（a2）的金额更正为 90，导出这一版，然后从关联表删掉这一行。
  await importLinks(await editLinkWorkbook(await exportLinks('v100.xlsx'), env.target('to-90.xlsx'), (sheet) => {
    sheet.getRow(3).getCell(6).value = 90;
    sheet.getRow(3).getCell(11).value = 1.13;
  }));
  const middle = await exportLinks('middle.xlsx');
  await importLinks(await editLinkWorkbook(middle, env.target('without-2.xlsx'), (sheet) => sheet.spliceRows(3, 1)));
  // b1 制单复用 000002；随后 a.csv 重新制单，a2 拿到 000003（金额是原始表里的 100）。
  const second = await env.service.prepareImport({ filePaths: [env.csv('b.csv', [csvLine(1, 'b1', '160')])] });
  env.service.commitImport({ importToken: second.importToken });
  runPending(env, '80');
  assert.deepEqual(await remake('a.csv', linesA), [1, 1]);
  const rawOf = (statementNumber) => env.db.prepare('SELECT id FROM amazon_inbounds_raw_rows WHERE statement_number = ?').get(statementNumber).id;
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.payableInr, row.rawRowId]),
    [['000001', 'ST-a1', '1000.5', rawOf('ST-a1')], ['000002', 'ST-b1', '160', rawOf('ST-b1')], ['000003', 'ST-a2', '100', rawOf('ST-a2')]]
  );

  // 导回金额还是 90 的那一版（000001 = a1、000002 = a2，没有 000003）：000002 的来源是 a2，不是现在占着这个号的 b1。
  const summary = await importLinks(middle);
  assert.deepEqual([summary.added, summary.modified, summary.removed, summary.unchanged], [0, 1, 1, 1]);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.payableInr, row.rawRowId]),
    [['000001', 'ST-a1', '1000.5', rawOf('ST-a1')], ['000002', 'ST-a2', '90', rawOf('ST-a2')]]
  );
  // a.csv 再重新制单：两行都沿用，a2 仍然只有一行。b1 成了已脱离的原始行，重新制单时补一个新号。
  assert.deepEqual(await remake('a.csv', linesA), [2, 0]);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber]), [['000001', 'ST-a1'], ['000002', 'ST-a2']]);
  assert.deepEqual(await remake('b.csv', [csvLine(1, 'b1', '160')]), [0, 1]);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.rawRowId]),
    [['000001', 'ST-a1', rawOf('ST-a1')], ['000002', 'ST-a2', rawOf('ST-a2')], ['000003', 'ST-b1', rawOf('ST-b1')]]
  );
});

test('文本里字面的 _xHHHH_、回车和制表符：另存为、导出关联表、导出结果表之后读回来一字不差', async (t) => {
  const env = setup(t);
  const store = '多行\r\n店铺_x000D_\t尾';
  const filePath = path.join(env.dir, 'PS_x0041_.csv');
  fs.writeFileSync(filePath, [
    RAW_HEADERS.join(','),
    `NaN,"${store}",SELL_x0041_ER,ST_x005F_1,SH-1,100,Tester_X0042_,Sep  5 2026  5:32AM`,
    'Infinity,测试店铺,SELLER-2,ST-2,SH-2,200,Tester,Sep  5 2026  5:32AM',
    '007,测试店铺,SELLER-3,ST-3,SH-3,300,Tester,Sep  5 2026  5:32AM'
  ].join('\r\n') + '\r\n', 'utf8');
  const prepared = await env.service.prepareImport({ filePaths: [filePath] });
  assert.equal(prepared.kind, 'new', prepared.message);
  env.service.commitImport({ importToken: prepared.importToken });
  runPending(env, '80');
  const stored = repo.listAllLinkRows(env.db)[0];
  assert.deepEqual([stored.fileName, stored.storeName, stored.amazonSellerId, stored.statementNumber, stored.approvedBy],
    ['PS_x0041_.csv', store, 'SELL_x0041_ER', 'ST_x005F_1', 'Tester_X0042_']);

  // 原始表另存为：再导入还是同一批数据；文字写法的序号原样写回。
  const fileId = env.service.listRawFiles().rows[0].id;
  const saved = await env.service.saveRawFile({ fileId, targetPath: env.target('saved.xlsx') });
  assert.equal(saved.status, 'success', saved.message);
  const reparsed = await parseRawFile(saved.filePath);
  assert.equal(reparsed.ok, true, JSON.stringify(reparsed).slice(0, 300));
  assert.deepEqual(reparsed.rows.map((row) => row.seqText), ['NaN', 'Infinity', '007']);
  assert.deepEqual([reparsed.rows[0].storeName, reparsed.rows[0].amazonSellerId], [store, 'SELL_x0041_ER']);
  assert.equal((await env.service.prepareImport({ filePaths: [saved.filePath] })).kind, 'remake');

  // 关联表导出再回导：没有变化（含 Seller ID 的公式缓存值）。
  const links = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const unchanged = await env.service.prepareLinkImport({ filePath: links.filePath });
  assert.deepEqual([unchanged.status, unchanged.changed, unchanged.summary.unchanged], ['success', false, 3]);

  // 结果表里的 seller_id 用同一套读取器读回来仍是原值。
  const result = await env.service.exportResult({ targetPath: env.target('result.xlsx') });
  const { openRichWorkbook } = require('../../../src/backend/xlsx/rich-workbook');
  const workbook = await openRichWorkbook(result.filePath, {});
  const sellers = [];
  try {
    await workbook.scanSheet(0, (row) => { sellers.push(row.cells.find((cell) => cell.columnIndex === 1).decodedSemanticValue); });
  } finally {
    await workbook.close();
  }
  assert.deepEqual(sellers, [RESULT_HEADERS[1], 'SELL_x0041_ER', 'SELLER-2', 'SELLER-3']);
});

test('查询续页不重扫全表：同一个查询词在数据没变时复用命中结果，数据变了或换词后重新查', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const original = repo.listAllLinkRows;
  let scans = 0;
  repo.listAllLinkRows = (...args) => { scans += 1; return original(...args); };
  t.after(() => { repo.listAllLinkRows = original; });

  const firstPage = env.service.listLinks({ query: 'seller', limit: 2 });
  const secondPage = env.service.listLinks({ query: ' SELLER ', limit: 2, offset: 2 });
  assert.deepEqual([firstPage.total, firstPage.rows.map((row) => row[8]), secondPage.rows.map((row) => row[8])], [3, ['000001', '000002'], ['000003']]);
  assert.equal(scans, 1);
  // 同一个词换到结果表：显示的列不同，重新查。
  assert.equal(env.service.listResults({ query: 'seller' }).total, 3);
  assert.equal(scans, 2);
  // 数据变了：命中结果作废。
  const listed = env.service.listRawFiles();
  env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'b.xlsx').id, expectedRevision: listed.revision });
  assert.deepEqual(env.service.listResults({ query: 'seller' }).rows.map((row) => row[0]), ['20260910-000001', '20260910-000002']);
  assert.equal(scans, 3);
});

test('按导入日期导出原始表：合计行数超过单个原始表的上限时不出文件，提示缩小区间', async (t) => {
  const env = setup(t);
  const { MAX_DATA_ROWS } = require('../../../src/backend/amazon-inbounds/definitions');
  const half = MAX_DATA_ROWS / 2 + 1;
  const rows = (prefix) => Array.from({ length: half }, (_item, index) => ({
    ordinal: index + 1, seqText: String(index + 1), storeName: 'S', amazonSellerId: 'A', statementNumber: `${prefix}${index}`, shipmentNumber: 'H',
    payableInr: '1', approvedBy: 'T', approvedOnText: 'Sep  5 2026  5:32AM', approvedOn: '2026-09-05T05:32:00', fingerprint: `${prefix}${index}`
  }));
  repo.insertRawFiles(env.db, { files: [{ fileName: 'x.csv', rows: rows('x') }, { fileName: 'y.csv', rows: rows('y') }], importedAt: '2026-09-10 09:00:00' });
  // 超限是按文件记录的行数算出来的，不把明细读进内存。
  const original = repo.listRawFilesByImportedDate;
  let detailReads = 0;
  repo.listRawFilesByImportedDate = (...args) => { detailReads += 1; return original(...args); };
  t.after(() => { repo.listRawFilesByImportedDate = original; });
  const refused = env.service.resolveDataExport({ section: 'raw', startDate: '2026-09-10', endDate: '2026-09-10' });
  assert.equal(refused.status, 'failed');
  assert.match(refused.message, new RegExp(`共 ${half * 2} 行，超过单个原始表 ${MAX_DATA_ROWS} 行的上限`));
  const exported = await env.service.exportData({ section: 'raw', startDate: '2026-09-10', endDate: '2026-09-10', targetPath: env.target('raw.xlsx') });
  assert.equal(exported.status, 'failed');
  assert.equal(fs.existsSync(env.target('raw.xlsx')), false);
  assert.equal(detailReads, 0);
});

test('弹另存为之前只查行数；原始表【查看】只取前 2000 行，另存为仍是整份', async (t) => {
  const env = setup(t);
  const { RAW_PREVIEW_MAX_ROWS } = require('../../../src/backend/amazon-inbounds/definitions');
  const total = RAW_PREVIEW_MAX_ROWS + 5;
  const prepared = await env.service.prepareImport({
    filePaths: [env.csv('many.csv', Array.from({ length: total }, (_item, index) => csvLine(index + 1, `m${index}`)))]
  });
  env.service.commitImport({ importToken: prepared.importToken });
  runPending(env, '80');
  const fileId = env.service.listRawFiles().rows[0].id;

  const viewed = env.service.getRawFile({ fileId });
  assert.deepEqual([viewed.status, viewed.file.rowCount, viewed.rows.length, viewed.rows[0][0]], ['success', total, RAW_PREVIEW_MAX_ROWS, '1']);

  const originals = { all: repo.listAllLinkRows, ranged: repo.listRawFilesByImportedDate };
  let reads = 0;
  repo.listAllLinkRows = (...args) => { reads += 1; return originals.all(...args); };
  repo.listRawFilesByImportedDate = (...args) => { reads += 1; return originals.ranged(...args); };
  t.after(() => { repo.listAllLinkRows = originals.all; repo.listRawFilesByImportedDate = originals.ranged; });
  assert.equal(env.service.resolveDataExport({ section: 'links' }).rowCount, total);
  assert.equal(env.service.resolveDataExport({ section: 'results' }).rowCount, total);
  assert.equal(env.service.resolveDataExport({ section: 'raw', startDate: '2026-09-10', endDate: '2026-09-10' }).rowCount, total);
  assert.equal(env.service.resolveRawFileSave({ fileId }).defaultFileName, 'many.xlsx');
  assert.equal(reads, 0);

  const saved = await env.service.saveRawFile({ fileId, targetPath: env.target('many.xlsx') });
  assert.deepEqual([saved.status, saved.rowCount], ['success', total]);
  assert.equal((await readSheet(saved.filePath)).rowCount, total + 1);
  const ranged = await env.service.exportData({ section: 'raw', startDate: '2026-09-10', endDate: '2026-09-10', targetPath: env.target('range.xlsx') });
  assert.deepEqual([ranged.status, ranged.rowCount], ['success', total]);
});

test('导出的原始表、关联表要能再导入：生成的文件超过导入时的体积上限就不保存', async (t) => {
  const env = setup(t);
  // 压不动的文本，让文件大小主要由内容决定。
  const noise = (seed) => {
    let state = seed >>> 0;
    let value = '';
    while (value.length < 3000) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; value += state.toString(36); }
    return value.slice(0, 3000);
  };
  const rows = (prefix, count) => Array.from({ length: count }, (_item, index) => ({
    ordinal: index + 1, seqText: String(index + 1), storeName: noise(index * 7 + prefix), amazonSellerId: noise(index * 7 + prefix + 1),
    statementNumber: noise(index * 7 + prefix + 2), shipmentNumber: noise(index * 7 + prefix + 3), payableInr: '1',
    approvedBy: noise(index * 7 + prefix + 4), approvedOnText: 'Sep  5 2026  5:32AM', approvedOn: '2026-09-05T05:32:00', fingerprint: `${prefix}-${index}`
  }));
  repo.insertRawFiles(env.db, { files: [{ fileName: 'x.csv', rows: rows(1000000, 2) }], importedAt: '2026-09-10 09:00:00' });
  repo.insertRawFiles(env.db, { files: [{ fileName: 'y.csv', rows: rows(2000000, 2) }], importedAt: '2026-09-11 09:00:00' });
  runPending(env, '80');
  const oneDay = { section: 'raw', startDate: '2026-09-10', endDate: '2026-09-10' };
  const twoDays = { section: 'raw', startDate: '2026-09-10', endDate: '2026-09-11' };

  // 默认上限（读取端的 20 MB / 200 MB）下都能导出；量出两种范围的文件大小。
  const one = await env.service.exportData({ ...oneDay, targetPath: env.target('one.xlsx') });
  const two = await env.service.exportData({ ...twoDays, targetPath: env.target('two.xlsx') });
  assert.deepEqual([one.status, two.status], ['success', 'success']);
  const [oneSize, twoSize] = [fs.statSync(one.filePath).size, fs.statSync(two.filePath).size];
  assert.ok(twoSize > oneSize + 2000, `${oneSize} / ${twoSize}`);

  // 上限换成介于两者之间的值：一天的照常导出，两天合并的不保存。
  const limited = createAmazonInboundsService({
    store: env.store, importLimits: { rawFileBytes: Math.floor((oneSize + twoSize) / 2), linkFileBytes: 1000 }
  });
  assert.equal((await limited.exportData({ ...oneDay, targetPath: env.target('one-limited.xlsx') })).status, 'success');
  const both = await limited.exportData({ ...twoDays, targetPath: env.target('both.xlsx') });
  assert.equal(both.status, 'failed');
  assert.match(both.message, /^生成的原始表有 [\d.]+ MB，超过导入时 [\d.]+ MB 的上限，导出的文件将无法再导入，未保存$/);
  assert.deepEqual(both.detailLines, ['请缩小日期区间，或在列表里对单个文件点【另存为】']);
  // 关联表全量同样受再导入的上限约束；结果表不用再导入，不受限。
  const links = await limited.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  assert.equal(links.status, 'failed');
  assert.match(links.message, /^生成的关联表全量有 [\d.]+ MB，超过导入时 [\d.]+ MB 的上限/);
  assert.equal((await limited.exportData({ section: 'results', targetPath: env.target('results.xlsx') })).status, 'success');
  // 单个文件另存为也一样。
  const tight = createAmazonInboundsService({ store: env.store, importLimits: { rawFileBytes: 1000 } });
  const saved = await tight.saveRawFile({ fileId: tight.listRawFiles().rows[0].id, targetPath: env.target('saved.xlsx') });
  assert.equal(saved.status, 'failed');
  assert.deepEqual(fs.readdirSync(env.dir).sort(), ['one-limited.xlsx', 'one.xlsx', 'results.xlsx', 'two.xlsx']);
});

test('导出按读取端的口径累计单元格内容总量：超过再导入的上限就不出文件，数出来的总量与读取端一致', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  // 读取端的算法：数据行每个单元格读出来的字符数（文本的长度、数值的原文长度），表头不计。
  const readerUnits = async (filePath) => {
    const workbook = await openRichWorkbook(filePath, { memoryBudgetBytes: 16 * 1024 * 1024, lruMaxEntries: 1024, maxRowBytes: 1024 * 1024 });
    let units = 0;
    try {
      await workbook.scanSheet(0, (row) => {
        if (row.rowIndex === 1) return;
        for (const cell of row.cells) {
          if (cell.cellType === 'text') units += String(cell.decodedSemanticValue ?? '').length;
          else if (cell.cellType === 'number') units += String(cell.rawLexicalValue).length;
        }
      });
    } finally {
      await workbook.close();
    }
    return units;
  };
  const rawRange = { section: 'raw', startDate: '2026-09-10', endDate: '2026-09-10' };
  const raw = await env.service.exportData({ ...rawRange, targetPath: env.target('raw.xlsx') });
  const links = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  assert.deepEqual([raw.status, links.status], ['success', 'success']);
  const [rawUnits, linkUnits] = [await readerUnits(raw.filePath), await readerUnits(links.filePath)];
  assert.ok(rawUnits > 100 && linkUnits > 100, `${rawUnits} / ${linkUnits}`);
  const withLimits = (importLimits) => createAmazonInboundsService({ store: env.store, importLimits });

  // 上限正好等于读取端数出来的总量：能导出；少 1 就不出文件。
  const exact = withLimits({ rawContentUnits: rawUnits, linkContentUnits: linkUnits });
  assert.equal((await exact.exportData({ ...rawRange, targetPath: env.target('raw-exact.xlsx') })).status, 'success');
  assert.equal((await exact.exportData({ section: 'links', targetPath: env.target('links-exact.xlsx') })).status, 'success');
  const tight = withLimits({ rawContentUnits: rawUnits - 1, linkContentUnits: linkUnits - 1 });
  const rawTooLarge = await tight.exportData({ ...rawRange, targetPath: env.target('raw-tight.xlsx') });
  assert.equal(rawTooLarge.status, 'failed');
  assert.match(rawTooLarge.message, /^生成的原始表内容过多（单元格内容合计超过导入时 [\d.]+ MB 的上限），导出的文件将无法再导入，未保存$/);
  assert.deepEqual(rawTooLarge.detailLines, ['请缩小日期区间，或在列表里对单个文件点【另存为】']);
  const linksTooLarge = await tight.exportData({ section: 'links', targetPath: env.target('links-tight.xlsx') });
  assert.equal(linksTooLarge.status, 'failed');
  assert.match(linksTooLarge.message, /^生成的关联表全量内容过多（单元格内容合计超过导入时 [\d.]+ MB 的上限）/);
  // 结果表不用再导入，不受限；单个文件另存为同样受限。
  assert.equal((await tight.exportData({ section: 'results', targetPath: env.target('results.xlsx') })).status, 'success');
  const one = await withLimits({ rawContentUnits: 10 }).saveRawFile({ fileId: env.service.listRawFiles().rows[0].id, targetPath: env.target('one.xlsx') });
  assert.equal(one.status, 'failed');
  assert.match(one.message, /^生成的原始表内容过多/);
  assert.deepEqual(
    fs.readdirSync(env.dir).filter((name) => !/^[ab]\./.test(name)).sort(),
    ['links-exact.xlsx', 'links.xlsx', 'raw-exact.xlsx', 'raw.xlsx', 'results.xlsx']
  );
});

test('文件名以空格开头的原始表：关联表导出后原样回导没有变化，不会算成改过 File Name', async (t) => {
  const env = setup(t);
  const prepared = await env.service.prepareImport({ filePaths: [env.csv(' PS 01.csv', [csvLine(1, 'a1'), csvLine(2, 'a2')])] });
  assert.equal(prepared.status, 'success', prepared.message);
  assert.equal(env.service.commitImport({ importToken: prepared.importToken }).status, 'success');
  runPending(env, '80');
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.fileName), [' PS 01.csv', ' PS 01.csv']);

  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  assert.equal(exported.status, 'success', exported.message);
  const unchanged = await env.service.prepareLinkImport({ filePath: exported.filePath });
  assert.deepEqual([unchanged.status, unchanged.changed, unchanged.importToken], ['success', false, undefined]);
  assert.deepEqual(unchanged.summary, { currentRows: 2, incomingRows: 2, added: 0, modified: 0, removed: 0, unchanged: 2, usdMismatch: 0 });
});

test('保存到文件名很长的位置：临时文件名不接在目标文件名后面，不会因为超过文件名长度上限而写不出来', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const longName = `${'长'.repeat(5)}${'a'.repeat(220)}.xlsx`;
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target(longName) });
  assert.equal(exported.status, 'success', exported.message);
  assert.deepEqual(fs.readdirSync(env.dir).filter((name) => name.endsWith('.xlsx') && name.length > 200), [longName]);
  assert.deepEqual(fs.readdirSync(env.dir).filter((name) => name.endsWith('.tmp')), []);
});

test('制单算出的 USD 数值过大时不制单：否则这一批入了库却导不出来', async (t) => {
  const env = setup(t);
  const prepared = await env.service.prepareImport({ filePaths: [env.csv('big.csv', [csvLine(1, 'big', '900000000000000')])] });
  assert.equal(prepared.status, 'success', prepared.message);
  env.service.commitImport({ importToken: prepared.importToken });
  const preflight = env.service.preflightRun();
  const refused = env.service.run({ fxRate: '0.001', expectedRevision: preflight.revision });
  assert.equal(refused.status, 'failed');
  assert.match(refused.message, /有 1 行的 USD 超过 15 位有效数字或数值过大，Excel 无法精确保存，未制单/);
  assert.equal(repo.listAllLinkRows(env.db).length, 0);
});

test('覆盖已有文件时沿用它原来的权限，新文件用系统默认权限；导出的工作簿带统一的修改者元数据', { skip: process.platform === 'win32' }, async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const target = env.target('private.xlsx');
  fs.writeFileSync(target, 'old', { mode: 0o600 });
  fs.chmodSync(target, 0o600);
  const overwritten = await env.service.exportData({ section: 'links', targetPath: target });
  assert.equal(overwritten.status, 'success', overwritten.message);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.ok(fs.statSync(target).size > 1000);

  const fresh = await env.service.exportData({ section: 'results', targetPath: env.target('fresh.xlsx') });
  assert.equal(fs.statSync(fresh.filePath).mode & 0o777, 0o666 & ~process.umask());
  assert.deepEqual(fs.readdirSync(env.dir).filter((name) => name.endsWith('.tmp')), []);

  const { WATERMARK_AUTHOR } = require('../../../src/main-process/workbook-watermark');
  const fileId = env.service.listRawFiles().rows[0].id;
  const raw = await env.service.saveRawFile({ fileId, targetPath: env.target('raw.xlsx') });
  for (const filePath of [target, fresh.filePath, raw.filePath]) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(filePath);
    assert.equal(workbook.lastModifiedBy, WATERMARK_AUTHOR, path.basename(filePath));
  }
});

test('弹本批结果表的另存为之前只查行数，不读明细', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const original = repo.listLinkRowsByRun;
  let reads = 0;
  repo.listLinkRowsByRun = (...args) => { reads += 1; return original(...args); };
  t.after(() => { repo.listLinkRowsByRun = original; });
  const resolved = env.service.resolveResultExport();
  assert.deepEqual([resolved.status, resolved.rowCount, resolved.defaultFileName], ['success', 3, 'Amazon Inbounds单结果表_20260910_000001-000003.xlsx']);
  assert.equal(reads, 0);
  const exported = await env.service.exportResult({ targetPath: env.target('result.xlsx') });
  assert.deepEqual([exported.status, exported.rowCount, reads], ['success', 3, 1]);
});

test('写出器不写读回来会变的文本：三种工作簿都拒绝，报错只说位置', async () => {
  const { buildLinkWorkbook, buildRawWorkbook, buildResultWorkbook } = require('../../../src/main-process/amazon-inbounds/workbook-writer');
  const tricky = 'REF_x0041\rX';
  const linkRow = {
    fileName: 'a.csv', storeName: 'S', amazonSellerId: tricky, statementNumber: 'ST', shipmentNumber: 'SH', payableInr: '100',
    approvedBy: 'T', approvedOn: '2026-09-05T05:32:00', batchNo: '000001', fxRate: '80', usd: '1.25', sellerId: tricky, ref: '20260910'
  };
  await assert.rejects(buildLinkWorkbook([linkRow]), /无法原样写成 Excel 文本/);
  await assert.rejects(buildResultWorkbook([linkRow]), /无法原样写成 Excel 文本/);
  await assert.rejects(buildRawWorkbook([{
    seqText: '1', storeName: 'S', amazonSellerId: tricky, statementNumber: 'ST', shipmentNumber: 'SH', payableInr: '100',
    approvedBy: 'T', approvedOnText: 'Sep  5 2026  5:32AM', approvedOn: '2026-09-05T05:32:00'
  }]), (error) => /无法原样写成 Excel 文本/.test(error.message) && !error.message.includes('REF'));
});

test('确认令牌到期即释放（连同待写入的明细）；提交、放弃时撤掉到期定时器', async (t) => {
  // release/v3.2.26 集成审查第 3 轮：此前只在签发下一枚令牌时清理，停在确认页不再操作时整批明细留到退出
  const env = setup(t);
  const timers = [];
  const cleared = [];
  const service = createAmazonInboundsService({
    store: env.store,
    now: () => new Date(2026, 8, 10, 9, 0, 0),
    setTimeoutFn: (fn, ms) => {
      const timer = { fn, ms, unrefed: false, unref() { this.unrefed = true; } };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn: (timer) => cleared.push(timer)
  });
  const prepare = (name, key) => service.prepareImport({ filePaths: [env.csv(name, [csvLine(1, key)])] });

  // 到期：定时器触发即删掉令牌（时钟没走也一样，说明是定时器释放的），之后不能再提交
  const expired = await prepare('a.csv', 'a1');
  assert.ok(expired.importToken);
  assert.deepEqual(timers.map((timer) => [timer.ms, timer.unrefed]), [[30 * 60 * 1000, true]]);
  timers[0].fn();
  assert.equal(service.commitImport({ importToken: expired.importToken }).status, 'failed');

  // 提交、放弃：撤掉各自的定时器
  const committed = await prepare('b.csv', 'b1');
  assert.equal(service.commitImport({ importToken: committed.importToken }).status, 'success');
  const discarded = await prepare('c.csv', 'c1');
  assert.equal(service.discardImport(discarded.importToken).status, 'success');
  assert.deepEqual(cleared, [timers[1], timers[2]]);
});
