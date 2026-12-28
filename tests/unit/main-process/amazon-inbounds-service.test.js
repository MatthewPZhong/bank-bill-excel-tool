'use strict';

// Amazon Inbounds单管理服务：导入比对与入库、置入汇率制单、重新制单、导出文件、数据管理、回导关联表、删除原始表。
//   v3.2.32 起当天序号（batchNo）按制单日期每天从 0001 起编，Ref = 制单日期 + 当天序号 + "-" + 制单文件名后 6 位，
//   payment_id = 制单日期-当天序号；数据管理三栏按日期筛选与导出。v3.2.33 起「Batch #」列为文件后 6 位，Ref 与 payment_id 不变。
//   数据全部合成；库用内存 SQLite，文件写在临时目录。原始表的文件名都以 6 位数字结尾（如 PS-100001.csv）。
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
const { usdFromInr } = require('../../../src/backend/amazon-inbounds/values');
const { ensureAmazonInboundsSupport } = require('../../../src/backend/database/migrations');
const repo = require('../../../src/backend/database/amazon-inbounds-repository');
const { openRichWorkbook } = require('../../../src/backend/xlsx/rich-workbook');
const { createAmazonInboundsService } = require('../../../src/main-process/amazon-inbounds/service');

const plain = (value) => JSON.parse(JSON.stringify(value));

// 与 src/backend/database.js 里 AppDatabase 的 amazonInbounds* 方法一一对应。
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
    amazonInboundsMaxBatchNumber: (batchDate) => repo.getMaxBatchNumber(db, batchDate),
    amazonInboundsListPendingRawFiles: () => repo.listPendingRawFiles(db),
    amazonInboundsListPendingRawRows: () => repo.listPendingRawRows(db),
    amazonInboundsListRemakeItems: (payload) => repo.listRemakeItems(db, payload),
    amazonInboundsApplyRun: (payload) => repo.applyRun(db, payload),
    amazonInboundsGetRun: (payload) => repo.getRun(db, payload),
    amazonInboundsListLinkRows: (payload) => repo.listLinkRows(db, payload),
    amazonInboundsListLinkRowsByIds: (payload) => repo.listLinkRowsByIds(db, payload),
    amazonInboundsCountLinkRows: (payload) => repo.countLinkRows(db, payload),
    amazonInboundsCountLinkRowsByRun: (payload) => repo.countLinkRowsByRun(db, payload),
    amazonInboundsLinkRowRangeByRun: (payload) => repo.linkRowRangeByRun(db, payload),
    amazonInboundsListDetachedRawRows: () => repo.listDetachedRawRows(db),
    amazonInboundsListFormerLinkWritings: () => repo.listFormerLinkWritings(db),
    amazonInboundsListAllLinkRows: (payload) => repo.listAllLinkRows(db, payload),
    amazonInboundsListLinkRowsByRun: (payload) => repo.listLinkRowsByRun(db, payload),
    amazonInboundsListRawFiles: (payload) => repo.listRawFiles(db, payload),
    amazonInboundsGetRawFile: (payload, options) => repo.getRawFile(db, payload, options),
    amazonInboundsSummarizeRawFilesByImportedDate: (payload) => repo.summarizeRawFilesByImportedDate(db, payload),
    amazonInboundsListRawFilesByImportedDate: (payload) => repo.listRawFilesByImportedDate(db, payload),
    amazonInboundsDeleteRawFile: (payload) => repo.deleteRawFile(db, payload),
    amazonInboundsDeleteRawFiles: (payload) => repo.deleteRawFiles(db, payload),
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

// 导入并入库：PS-100001.csv 两行 + PS-100002.xlsx 一行。
async function importThree(env) {
  const prepared = await env.service.prepareImport({
    filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')]), env.xlsx('PS-100002.xlsx', [xlsxRow(1, 'b1')])]
  });
  assert.equal(prepared.status, 'success', prepared.message);
  assert.equal(prepared.kind, 'new');
  return env.service.commitImport({ importToken: prepared.importToken });
}

// 导入一个全新的 csv 并入库。
async function importFile(env, name, lines) {
  const prepared = await env.service.prepareImport({ filePaths: [env.csv(name, lines)] });
  assert.equal(prepared.status, 'success', prepared.message);
  assert.equal(prepared.kind, 'new');
  const committed = env.service.commitImport({ importToken: prepared.importToken });
  assert.equal(committed.status, 'success', committed.message);
  return committed;
}

function runPending(env, fxRate = '80') {
  const preflight = env.service.preflightRun();
  assert.equal(preflight.status, 'success', preflight.message);
  const result = env.service.run({ fxRate, expectedRevision: preflight.revision });
  assert.equal(result.status, 'success', result.message);
  return result;
}

// 两天的数据：9/10 09:00 导入 PS-100001.csv（a1、a2）与 PS-100002.xlsx（b1）并制单（20260910-0001～0003），
//   9/10 23:00 再导入 PS-100003.csv（c1）；9/11 08:00 制单 c1（20260911-0001），再导入 PS-100004.csv（d1，待制单）。
//   c1 是 9/10 导入、9/11 制单的。时钟停在 9/11 08:00。
async function twoDays(env) {
  await importThree(env);
  runPending(env, '80');
  env.setClock(new Date(2026, 8, 10, 23, 0, 0));
  await importFile(env, 'PS-100003.csv', [csvLine(1, 'c1', '160')]);
  env.setClock(new Date(2026, 8, 11, 8, 0, 0));
  runPending(env, '80');
  await importFile(env, 'PS-100004.csv', [csvLine(1, 'd1', '240')]);
}

// 直接写进关联表的行（模拟回导加的行或旧数据）。
function linkRowFixture({ batchDate, batchNo, ref, key, fileName = 'PS-100009.csv', inr = '1', fxRate = '80', usd = '0.01' }) {
  return {
    batchDate, batchNo, fileName, storeName: '测试店铺', amazonSellerId: `SELLER-${key}`, statementNumber: `ST-${key}`,
    shipmentNumber: `SH-${key}`, payableInr: inr, approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00', fxRate, usd,
    sellerId: `SELLER-${key}`, ref
  };
}

function addLinkRows(env, rows) {
  return repo.replaceLinkRows(env.db, {
    added: rows, recordedAt: '2026-09-10 08:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
}

function removeLinkRows(env, ids) {
  return repo.replaceLinkRows(env.db, {
    removedIds: ids, recordedAt: '2026-09-10 10:00:00', updateOperation: 'link-import-update', deleteOperation: 'link-import-delete'
  });
}

async function readSheet(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  return workbook.worksheets[0];
}

// 工作表第 2 行起的数据（不含表头）。
function sheetRows(sheet) {
  const rows = [];
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) rows.push(sheet.getRow(rowNumber).values.slice(1));
  return rows;
}

test('主流程：导入 csv 与 xlsx → 入库待制单 → 置入汇率制单 → 导出本批结果表', async (t) => {
  const env = setup(t);
  assert.equal(env.service.getState().nextBatchNo, '0001');
  assert.equal(env.service.resolveResultExport().status, 'failed');

  const committed = await importThree(env);
  assert.deepEqual([committed.status, committed.fileCount, committed.rowCount], ['success', 2, 3]);
  assert.deepEqual(
    [committed.state.pendingFileCount, committed.state.pendingRowCount, committed.state.linkRowCount, committed.state.canExport],
    [2, 3, 0, false]
  );

  const preflight = env.service.preflightRun();
  assert.deepEqual(
    [preflight.kind, preflight.fileCount, preflight.rowCount, preflight.batchDate, preflight.batchFrom, preflight.batchTo],
    ['run', 2, 3, '20260910', '0001', '0003']
  );
  const result = env.service.run({ fxRate: ' 80.0 ', expectedRevision: preflight.revision });
  assert.equal(result.status, 'success', result.message);
  assert.deepEqual(
    plain({ ...result.run, id: undefined }),
    { kind: 'run', fxRate: '80', ref: '20260910', rowCount: 3, batchFrom: '20260910-0001', batchTo: '20260910-0003',
      batchDate: '20260910', createdAt: '2026-09-10 09:00:00', insertedRows: 3, updatedRows: 0 }
  );
  assert.deepEqual([result.state.pendingRowCount, result.state.linkRowCount, result.state.nextBatchNo, result.state.canExport], [0, 3, '0004', true]);

  // 关联表：逐行递增的当天序号，USD = ROUND(INR ÷ 汇率, 2)，Seller ID 取自 Amazon SellerID，
  //   Ref = 制单日期 + 当天序号 + "-" + 制单文件名后 6 位。
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchDate, row.batchNo, row.fileName, row.payableInr, row.usd, row.sellerId, row.ref]),
    [
      ['20260910', '0001', 'PS-100001.csv', '1000.5', '12.51', 'SELLER-a1', '202609100001-100001'],
      ['20260910', '0002', 'PS-100001.csv', '80', '1', 'SELLER-a2', '202609100002-100001'],
      ['20260910', '0003', 'PS-100002.xlsx', '2500', '31.25', 'SELLER-b1', '202609100003-100002']
    ]
  );

  const target = env.service.resolveResultExport();
  assert.equal(target.defaultFileName, 'Amazon Inbounds单结果表_20260910_0001-0003.xlsx');
  const exported = await env.service.exportResult({ targetPath: env.target('result.xlsx') });
  assert.deepEqual([exported.status, exported.rowCount], ['success', 3]);
  const sheet = await readSheet(exported.filePath);
  assert.equal(sheet.name, 'Sheet1');
  assert.deepEqual(sheet.views.map((view) => [view.state, view.ySplit]), [['frozen', 1]]);
  assert.deepEqual(sheet.getRow(1).values.slice(1), [...RESULT_HEADERS]);
  assert.deepEqual(sheet.getRow(2).values.slice(1), ['20260910-0001', 'SELLER-a1', 12.51, 'USD']);
  assert.deepEqual(sheet.getRow(4).values.slice(1), ['20260910-0003', 'SELLER-b1', 31.25, 'USD']);
  assert.equal(sheet.rowCount, 4);
  assert.deepEqual(fs.readdirSync(env.dir).filter((name) => name.endsWith('.tmp')), []);

  // 活动日志只有文件数、行数与 payment_id 起止。
  const logText = JSON.stringify(env.logs);
  for (const secret of ['SELLER', '测试店铺', '12.51', '1000.5', 'ST-a1']) assert.equal(logText.includes(secret), false, secret);
  assert.match(logText, /payment_id：20260910-0001 - 20260910-0003/);
});

test('导入比对：混合与批内重复阻断，已导入未制单只提示，全部已制单进入重新制单', async (t) => {
  const env = setup(t);
  await importThree(env);

  const pendingAgain = await env.service.prepareImport({ filePaths: [env.csv('PS-200001.csv', [csvLine(9, 'a1'), csvLine(8, 'a2', '80.00')])] });
  assert.deepEqual([pendingAgain.status, pendingAgain.kind, pendingAgain.pendingRows], ['success', 'existing-pending', 2]);

  runPending(env);
  const mixed = await env.service.prepareImport({ filePaths: [env.csv('PS-300001.csv', [csvLine(1, 'a1'), csvLine(2, 'new')])] });
  assert.deepEqual([mixed.status, mixed.code], ['failed', 'mixed']);
  assert.deepEqual(mixed.detailLines, ['PS-300001.csv：与之前导入的原始表一致 1 行，不一致 1 行']);

  const duplicated = await env.service.prepareImport({ filePaths: [env.csv('PS-300002.csv', [csvLine(1, 'x1'), csvLine(2, 'x1')])] });
  assert.deepEqual([duplicated.status, duplicated.code], ['failed', 'batch-duplicate']);

  const badHeader = path.join(env.dir, 'PS-300003.csv');
  fs.writeFileSync(badHeader, 'A,B\r\n1,2\r\n');
  const broken = await env.service.prepareImport({ filePaths: [badHeader, env.csv('PS-300004.csv', [csvLine(1, 'y1')])] });
  assert.equal(broken.status, 'failed');
  assert.match(broken.message, /表头与「Amazon Inbounds单原始表」模板不一致：PS-300003\.csv/);

  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-300005.csv', [csvLine(5, 'a2', '80'), csvLine(6, 'a1')])] });
  assert.deepEqual([remake.status, remake.kind, remake.rowCount, typeof remake.remakeToken], ['success', 'remake', 2, 'string']);
  // 以上比对都是只读的。
  assert.deepEqual(env.service.getState().rawFileCount, 2);
});

test('重新制单：沿用原制单日期、当天序号与 Ref，只覆盖汇率与 USD；关联表里已不存在的行取当天的新号；原值留痕', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env);
  // 关联表里删掉 0002，模拟回导时删除过该行。
  removeLinkRows(env, [repo.listAllLinkRows(env.db).find((row) => row.batchNo === '0002').id]);

  // 两天后重新导入同一份数据（文件名不同）：新号取确认汇率当天的日期，Ref 的后 6 位仍取制单时的原始表文件名。
  env.setClock(new Date(2026, 8, 12, 15, 30, 0));
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-900001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(remake.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual(
    [preflight.kind, preflight.rowCount, preflight.keptRows, preflight.newRows, preflight.batchDate, preflight.batchFrom, preflight.batchTo],
    ['remake', 2, 1, 1, '20260912', '0001', '0001']
  );

  // 汇率不合法时不消耗令牌，可以改了再确认。
  assert.deepEqual(plain(env.service.run({ fxRate: '0', remakeToken: remake.remakeToken })).code, 'invalid-fx-rate');
  const result = env.service.run({ fxRate: '100', remakeToken: remake.remakeToken });
  assert.equal(result.status, 'success', result.message);
  assert.deepEqual(
    [result.run.kind, result.run.ref, result.run.batchDate, result.run.rowCount, result.run.insertedRows, result.run.updatedRows,
      result.run.batchFrom, result.run.batchTo],
    ['remake', '20260912', '20260912', 2, 1, 1, '20260910-0001', '20260912-0001']
  );
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchDate, row.batchNo, row.fxRate, row.usd, row.ref]),
    [
      ['20260910', '0001', '100', '10.01', '202609100001-100001'],
      ['20260910', '0003', '80', '31.25', '202609100003-100002'],
      ['20260912', '0001', '100', '0.8', '202609120001-100001']
    ]
  );
  const history = repo.listLinkHistory(env.db).filter((item) => item.operation === 'remake');
  assert.deepEqual(
    history.map((item) => [item.snapshot.batchDate, item.batchNo, item.snapshot.fxRate, item.snapshot.usd, item.snapshot.ref]),
    [['20260910', '0001', '80', '12.51', '202609100001-100001']]
  );
  // 令牌只能用一次；本批导出的是这次重新制单涉及的两行，跨了两天的默认文件名写 payment_id 起止。
  assert.equal(env.service.run({ fxRate: '100', remakeToken: remake.remakeToken }).status, 'failed');
  assert.equal(env.service.resolveResultExport().defaultFileName, 'Amazon Inbounds单结果表_20260910-0001_20260912-0001.xlsx');
  assert.equal(env.service.resolveResultExport().rowCount, 2);

  // 预检超过 30 分钟未确认即失效。
  const expired = await env.service.prepareImport({ filePaths: [env.csv('PS-900001.csv', [csvLine(1, 'a1')])] });
  env.setClock(new Date(2026, 8, 12, 16, 1, 0));
  assert.match(env.service.run({ fxRate: '100', remakeToken: expired.remakeToken }).message, /重新制单已失效/);
});

test('预检之后数据变了：入库、制单、重新制单都整体拒绝，不做部分写入', async (t) => {
  const env = setup(t);
  const first = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1')])] });
  const second = await env.service.prepareImport({ filePaths: [env.csv('PS-100002.csv', [csvLine(1, 'b1')])] });
  assert.equal(env.service.commitImport({ importToken: first.importToken }).status, 'success');
  const stale = env.service.commitImport({ importToken: second.importToken });
  assert.deepEqual([stale.status, stale.code], ['failed', 'state-changed']);
  assert.equal(env.service.commitImport({ importToken: first.importToken }).status, 'failed');
  assert.equal(env.service.getState().rawFileCount, 1);

  const preflight = env.service.preflightRun();
  const again = await env.service.prepareImport({ filePaths: [env.csv('PS-100002.csv', [csvLine(1, 'b1')])] });
  env.service.commitImport({ importToken: again.importToken });
  const staleRun = env.service.run({ fxRate: '80', expectedRevision: preflight.revision });
  assert.deepEqual([staleRun.status, staleRun.code], ['failed', 'state-changed']);
  assert.equal(env.service.getState().linkRowCount, 0);

  runPending(env);
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100003.csv', [csvLine(1, 'a1')])] });
  const fileId = env.service.listRawFiles().rows.find((row) => row.fileName === 'PS-100002.csv').id;
  assert.equal(env.service.deleteRawFile({ fileId, expectedRevision: env.service.getState().revision }).status, 'success');
  const staleRemake = env.service.run({ fxRate: '90', remakeToken: remake.remakeToken });
  assert.deepEqual([staleRemake.status, staleRemake.code], ['failed', 'state-changed']);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.fxRate), ['80']);
});

test('制单的拦截：没有待制单、汇率不合法、当天的序号用尽（第二天照常从 0001 起编）', async (t) => {
  const env = setup(t);
  assert.deepEqual(plain(env.service.preflightRun()).code, 'nothing-pending');
  await importThree(env);
  const preflight = env.service.preflightRun();
  for (const fxRate of ['', 'abc', '-1', '0', '1.123456789', '1e2']) {
    const rejected = env.service.run({ fxRate, expectedRevision: preflight.revision });
    assert.deepEqual([rejected.status, rejected.code], ['failed', 'invalid-fx-rate'], fxRate);
  }
  assert.equal(env.service.run({ fxRate: '80' }).code, 'state-changed');

  // 今天已编到 9998：三行待制单放不下。旧数据（6 位全局流水）不占当天的号。
  addLinkRows(env, [
    linkRowFixture({ batchDate: '20260910', batchNo: '9998', ref: '202609109998-100009', key: 'x' }),
    linkRowFixture({ batchDate: '20260910', batchNo: '999999', ref: '20260910', key: 'y' })
  ]);
  assert.equal(env.service.getState().nextBatchNo, '9999');
  assert.equal(env.service.preflightRun().message, '制单日期 20260910 的 payment_id 编号将超过 9999，无法继续制单');
  const overflow = env.service.run({ fxRate: '80', expectedRevision: env.service.getState().revision });
  assert.equal(overflow.message, '制单日期 20260910 的 payment_id 编号将超过 9999，无法继续制单');
  assert.equal(env.service.getState().pendingRowCount, 3);

  // 第二天重新从 0001 起编，照常制单。
  env.setClock(new Date(2026, 8, 11, 9, 0, 0));
  assert.equal(env.service.getState().nextBatchNo, '0001');
  const nextDay = runPending(env);
  assert.deepEqual([nextDay.run.batchFrom, nextDay.run.batchTo], ['20260911-0001', '20260911-0003']);
});

test('预检之后过了零点再确认汇率：要编新号时拒绝，提示重新开始运行；重新制单只沿用原号时照常', async (t) => {
  const env = setup(t);
  await importThree(env);
  env.setClock(new Date(2026, 8, 10, 23, 59, 50));
  const preflight = env.service.preflightRun();
  assert.deepEqual([preflight.batchDate, preflight.batchFrom, preflight.batchTo], ['20260910', '0001', '0003']);
  env.setClock(new Date(2026, 8, 11, 0, 0, 5));
  const rejected = env.service.run({ fxRate: '80', expectedRevision: preflight.revision, expectedBatchDate: preflight.batchDate });
  assert.deepEqual(
    [rejected.status, rejected.code, rejected.message, rejected.detailLines],
    ['failed', 'date-changed', '制单日期已从 20260910 变为 20260911，payment_id 要按新的日期重新编号，未制单', ['请重新点击【开始运行】']]
  );
  assert.equal(env.service.getState().pendingRowCount, 3, '拒绝时不写关联表');
  const again = env.service.preflightRun();
  const done = env.service.run({ fxRate: '80', expectedRevision: again.revision, expectedBatchDate: again.batchDate });
  assert.deepEqual([done.status, done.run.batchFrom, done.run.batchTo], ['success', '20260911-0001', '20260911-0003']);

  // 重新制单时全部沿用原号：日期变了也不影响，照常覆盖汇率与 USD。
  env.setClock(new Date(2026, 8, 11, 23, 59, 50));
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  const remakePreflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([remakePreflight.keptRows, remakePreflight.newRows], [2, 0]);
  env.setClock(new Date(2026, 8, 12, 0, 0, 5));
  const remade = env.service.run({ fxRate: '100', remakeToken: remake.remakeToken, expectedBatchDate: remakePreflight.batchDate });
  assert.deepEqual([remade.status, remade.run.updatedRows], ['success', 2]);

  // 重新制单里有要编新号的行（a2 已从关联表删掉）时同样拒绝；令牌已用掉，提示从【导入文件】重来。
  const a2 = repo.listAllLinkRows(env.db).find((row) => row.sellerId === 'SELLER-a2');
  removeLinkRows(env, [a2.id]);
  env.setClock(new Date(2026, 8, 12, 23, 59, 50));
  const partial = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  const partialPreflight = env.service.preflightRun({ remakeToken: partial.remakeToken });
  assert.deepEqual([partialPreflight.keptRows, partialPreflight.newRows], [1, 1]);
  env.setClock(new Date(2026, 8, 13, 0, 0, 5));
  const refused = env.service.run({
    fxRate: '100', remakeToken: partial.remakeToken, expectedRevision: partialPreflight.revision, expectedBatchDate: partialPreflight.batchDate
  });
  assert.deepEqual([refused.code, refused.detailLines], ['date-changed', ['请重新点击【导入文件】选择这些原始表，再重新制单']]);
});

test('导入后待制单的行合计超过一天 9999 行时不入库（哪天都制不了单）；正好 9999 行照常导入', async (t) => {
  const env = setup(t);
  const overview = env.store.amazonInboundsOverview;
  const withPending = (pendingRowCount) => {
    env.store.amazonInboundsOverview = () => ({ ...overview(), pendingRowCount });
  };
  withPending(9998);
  const over = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2')])] });
  assert.deepEqual(
    [over.status, over.code, over.message],
    ['failed', 'pending-over-capacity', '导入后待制单的原始表共 10000 行，超过一天最多制单 9999 行的上限，未导入']
  );
  assert.equal(over.detailLines[0], '已导入、尚未制单的有 9998 行，本次 2 行');
  const fits = await env.service.prepareImport({ filePaths: [env.csv('PS-100002.csv', [csvLine(1, 'b1')])] });
  assert.deepEqual([fits.status, fits.kind], ['success', 'new']);

  // 升级前积压的待制单超过一天的容量：预检单独提示怎么拆，不说成当天的号不够。
  withPending(10000);
  const stuck = env.service.preflightRun();
  assert.deepEqual(
    [stuck.code, stuck.message],
    ['pending-over-capacity', '待制单的原始表共 10000 行，超过一天最多制单 9999 行的上限，【开始运行】一次制不完，未制单']
  );
  assert.match(stuck.detailLines.join('\n'), /另存为[\s\S]*分几天导入、制单/);
  env.store.amazonInboundsOverview = overview;
});

test('日期清空导出全量时，关联表、结果表超过 999,999 行不出文件，提示按天导出', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const count = env.store.amazonInboundsCountLinkRows;
  env.store.amazonInboundsCountLinkRows = (payload) => (payload && payload.batchDate ? count(payload) : 1000000);
  assert.deepEqual(
    [env.service.resolveDataExport({ section: 'links', date: '' }).message, env.service.resolveDataExport({ section: 'links', date: '' }).detailLines],
    ['关联表共 1000000 行，超过 999999 行的上限，导出的文件将无法再导入', ['请选择日期后按天导出']]
  );
  assert.equal(env.service.resolveDataExport({ section: 'results', date: '' }).message, '结果表共 1000000 行，超过 999999 行的上限，无法导出到一张工作表');
  assert.deepEqual(env.service.resolveDataExport({ section: 'links', date: '2026-09-10' }).rowCount, 3);
  env.store.amazonInboundsCountLinkRows = count;
});

test('当天序号按制单日期每天从 0001 起编：同一天再制单接着编，第二天重新从 0001 开始；Ref、payment_id 与导出的文件都带制单日期', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env);
  await importFile(env, 'PS-100003.csv', [csvLine(1, 'c1', '160')]);
  const sameDay = runPending(env);
  assert.deepEqual([sameDay.run.batchDate, sameDay.run.batchFrom, sameDay.run.batchTo], ['20260910', '20260910-0004', '20260910-0004']);
  assert.equal(sameDay.state.nextBatchNo, '0005');

  // 第二天：不接前一天的号。
  env.setClock(new Date(2026, 8, 11, 8, 30, 0));
  assert.equal(env.service.getState().nextBatchNo, '0001');
  await importFile(env, 'PS-654321.csv', [csvLine(1, 'd1', '80'), csvLine(2, 'd2', '400')]);
  const preflight = env.service.preflightRun();
  assert.deepEqual([preflight.batchDate, preflight.batchFrom, preflight.batchTo], ['20260911', '0001', '0002']);
  const nextDay = env.service.run({ fxRate: '80', expectedRevision: preflight.revision });
  assert.deepEqual(
    plain({ ...nextDay.run, id: undefined }),
    { kind: 'run', fxRate: '80', ref: '20260911', rowCount: 2, batchFrom: '20260911-0001', batchTo: '20260911-0002',
      batchDate: '20260911', createdAt: '2026-09-11 08:30:00', insertedRows: 2, updatedRows: 0 }
  );
  assert.equal(nextDay.state.nextBatchNo, '0003');

  // 同一个序号在两天各有一行，payment_id 不重复。
  const linkKeys = repo.listAllLinkRows(env.db).map((row) => [row.batchDate, row.batchNo, row.fileName, row.ref]);
  assert.deepEqual(linkKeys, [
    ['20260910', '0001', 'PS-100001.csv', '202609100001-100001'],
    ['20260910', '0002', 'PS-100001.csv', '202609100002-100001'],
    ['20260910', '0003', 'PS-100002.xlsx', '202609100003-100002'],
    ['20260910', '0004', 'PS-100003.csv', '202609100004-100003'],
    ['20260911', '0001', 'PS-654321.csv', '202609110001-654321'],
    ['20260911', '0002', 'PS-654321.csv', '202609110002-654321']
  ]);
  assert.deepEqual(
    env.service.listResults({ date: '' }).rows.map((row) => row[0]),
    ['20260910-0001', '20260910-0002', '20260910-0003', '20260910-0004', '20260911-0001', '20260911-0002']
  );

  // 本批结果表：只有第二天的两行。
  assert.equal(env.service.resolveResultExport().defaultFileName, 'Amazon Inbounds单结果表_20260911_0001-0002.xlsx');
  const batch = await env.service.exportResult({ targetPath: env.target('batch.xlsx') });
  assert.deepEqual(sheetRows(await readSheet(batch.filePath)), [['20260911-0001', 'SELLER-d1', 1, 'USD'], ['20260911-0002', 'SELLER-d2', 5, 'USD']]);

  // 导出的关联表：Batch # 为文件后 6 位、写成文本，Ref 为文本（Excel 不会把它当数值改写）；读回来的制单日期、当天序号与 Ref 与库里一致。
  const links = await env.service.exportData({ section: 'links', date: '', targetPath: env.target('links.xlsx') });
  const linkSheet = await readSheet(links.filePath);
  assert.deepEqual([linkSheet.getRow(6).getCell(9).value, linkSheet.getRow(6).getCell(13).value], ['654321', '202609110001-654321']);
  const reparsed = await parseLinkFile(links.filePath);
  assert.equal(reparsed.ok, true, reparsed.message);
  assert.deepEqual(reparsed.rows.map((row) => [row.batchDate, row.batchNo, row.fileName, row.ref]), linkKeys);
});

test('隔天重新制单：仍在关联表里的行保留原制单日期、当天序号与 Ref，只改汇率与 USD；不在的行取当天接下来的号，不与当天已有的号冲突', async (t) => {
  const env = setup(t);
  const linesA = [csvLine(1, 'a1', '160'), csvLine(2, 'a2', '240')];
  await importFile(env, 'PS-100001.csv', linesA);
  runPending(env, '80');
  removeLinkRows(env, [repo.listAllLinkRows(env.db).find((row) => row.statementNumber === 'ST-a2').id]);

  // 第二天先制一批 b1，占了当天的 0001。
  env.setClock(new Date(2026, 8, 11, 9, 0, 0));
  await importFile(env, 'PS-100002.csv', [csvLine(1, 'b1', '160')]);
  runPending(env, '80');

  // 再导入 PS-100001.csv 的同一份数据：a1 沿用 20260910-0001，a2 取当天的 0002。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', linesA)] });
  assert.equal(remake.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual(
    [preflight.batchDate, preflight.keptRows, preflight.newRows, preflight.batchFrom, preflight.batchTo],
    ['20260911', 1, 1, '0002', '0002']
  );
  const result = env.service.run({ fxRate: '40', remakeToken: remake.remakeToken });
  assert.equal(result.status, 'success', result.message);
  assert.deepEqual(
    [result.run.batchDate, result.run.batchFrom, result.run.batchTo, result.run.insertedRows, result.run.updatedRows],
    ['20260911', '20260910-0001', '20260911-0002', 1, 1]
  );
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchDate, row.batchNo, row.statementNumber, row.fxRate, row.usd, row.ref]),
    [
      ['20260910', '0001', 'ST-a1', '40', '4', '202609100001-100001'],
      ['20260911', '0001', 'ST-b1', '80', '2', '202609110001-100002'],
      ['20260911', '0002', 'ST-a2', '40', '6', '202609110002-100001']
    ]
  );
  assert.equal(result.state.nextBatchNo, '0003');
  // 留痕记下覆盖前的汇率与 USD；Ref 没变。
  assert.deepEqual(
    repo.listLinkHistory(env.db).filter((item) => item.operation === 'remake')
      .map((item) => [item.snapshot.batchDate, item.batchNo, item.snapshot.fxRate, item.snapshot.usd, item.snapshot.ref]),
    [['20260910', '0001', '80', '2', '202609100001-100001']]
  );

  // 本批结果表：保留下来的行 payment_id 不变。
  assert.equal(env.service.resolveResultExport().defaultFileName, 'Amazon Inbounds单结果表_20260910-0001_20260911-0002.xlsx');
  const exported = await env.service.exportResult({ targetPath: env.target('result.xlsx') });
  assert.deepEqual(sheetRows(await readSheet(exported.filePath)), [['20260910-0001', 'SELLER-a1', 4, 'USD'], ['20260911-0002', 'SELLER-a2', 6, 'USD']]);
});

test('文件名不以 6 位数字结尾的原始表：导入时拒绝；之前导入的待制单文件在预检和制单时拦下，重新制单要编新号的行同样拦下', async (t) => {
  const env = setup(t);
  for (const name of ['PS-12345.csv', 'PS-123456 (1).csv', 'PS-12345A.csv']) {
    const rejected = await env.service.prepareImport({ filePaths: [env.csv(name, [csvLine(1, 'a1')])] });
    assert.equal(rejected.status, 'failed', name);
    assert.equal(rejected.message, `文件名不以 6 位数字结尾（不含扩展名）：${name}`);
    assert.deepEqual(rejected.detailLines, ['Ref 取文件名的后 6 位数字，请改名（如 PS-123456.csv）后再导入']);
  }
  assert.equal(env.service.getState().rawFileCount, 0);

  // v3.2.32 之前导入、还没制单的文件（当时不要求文件名）。
  await importFile(env, 'PS-100001.csv', [csvLine(1, 'a1')]);
  const pendingRows = (await parseRawFile(env.csv('PS-900001.csv', [csvLine(1, 'p1')]))).rows;
  repo.insertRawFiles(env.db, { files: [{ fileName: 'old-pending.csv', rows: pendingRows }], importedAt: '2026-09-01 09:00:00' });
  const preflight = env.service.preflightRun();
  assert.deepEqual([preflight.status, preflight.code], ['failed', 'ref-file-name']);
  assert.equal(preflight.message, '1 个原始表的文件名不以 6 位数字结尾（不含扩展名），无法生成 Ref，未制单');
  assert.deepEqual(preflight.detailLines, ['old-pending.csv', '请在【数据管理】→「原始表」里删除这些文件，改名（如 PS-123456.csv）后重新导入']);
  const refused = env.service.run({ fxRate: '80', expectedRevision: env.service.getState().revision });
  assert.deepEqual([refused.status, refused.code], ['failed', 'ref-file-name']);
  assert.deepEqual([env.service.getState().linkRowCount, env.service.getState().pendingFileCount], [0, 2]);

  // 删掉这个文件后照常制单。
  const listed = env.service.listRawFiles();
  env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'old-pending.csv').id, expectedRevision: listed.revision });
  assert.deepEqual(runPending(env).run.batchFrom, '20260910-0001');

  // 之前制过单、文件名不合规的原始表：它的行从关联表删掉后再导入同一份数据，要编新号的行生成不了 Ref。
  env.db.prepare("UPDATE amazon_inbounds_raw_files SET file_name = 'old-made.csv' WHERE file_name = 'PS-100001.csv'").run();
  removeLinkRows(env, repo.listAllLinkRows(env.db).map((row) => row.id));
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-200001.csv', [csvLine(1, 'a1')])] });
  assert.equal(remake.kind, 'remake', remake.message);
  const remakePreflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([remakePreflight.status, remakePreflight.code, remakePreflight.detailLines[0]], ['failed', 'ref-file-name', 'old-made.csv']);
  // 已制单的文件还有别的行在关联表里，删除原始表会把它们一起删掉：提示里不让删，改为手工补回关联表。
  assert.equal(
    remakePreflight.message,
    '1 个已制单的原始表文件名不以 6 位数字结尾（不含扩展名），其中已不在关联表里的行无法生成新的 Ref，未重新制单'
  );
  assert.match(remakePreflight.detailLines.join('\n'), /请不要删除[\s\S]*「关联表」导出后手工加回/);
  assert.doesNotMatch(remakePreflight.detailLines.join('\n'), /里删除这些文件/);
  const remakeRun = env.service.run({ fxRate: '80', remakeToken: remake.remakeToken });
  assert.deepEqual([remakeRun.status, remakeRun.code], ['failed', 'ref-file-name']);
  assert.equal(env.service.getState().linkRowCount, 0);
});

test('导入新的原始表后【导出文件】不可用，直到下一次制单', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env);
  assert.equal(env.service.getState().canExport, true);
  const next = await env.service.prepareImport({ filePaths: [env.csv('PS-100003.csv', [csvLine(1, 'c1')])] });
  assert.equal(env.service.getState().canExport, true);
  env.service.commitImport({ importToken: next.importToken });
  assert.equal(env.service.getState().canExport, false);
  assert.equal((await env.service.exportResult({ targetPath: env.target('x.xlsx') })).status, 'failed');
  const result = runPending(env, '50');
  assert.deepEqual([result.run.batchFrom, result.run.batchTo, result.run.rowCount], ['20260910-0004', '20260910-0004', 1]);
  assert.equal(env.service.resolveResultExport().rowCount, 1);
});

test('数据管理：三栏查询的列与显示格式、原始表查看与另存为、按导入日期导出', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '94.598329');
  env.setClock(new Date(2026, 8, 11, 8, 0, 0));
  const later = await env.service.prepareImport({ filePaths: [env.csv('PS-100003.csv', [csvLine(1, 'c1', '-250.5')])] });
  env.service.commitImport({ importToken: later.importToken });

  const results = env.service.listResults({ query: 'SELLER-a' });
  assert.deepEqual(results.headers, [...RESULT_HEADERS]);
  assert.deepEqual([results.total, results.rows], [2, [
    ['20260910-0001', 'SELLER-a1', '10.58', 'USD'],
    ['20260910-0002', 'SELLER-a2', '0.85', 'USD']
  ]]);
  const links = env.service.listLinks({ query: 'PS-100002.xlsx' });
  assert.deepEqual(links.headers, [...LINK_HEADERS]);
  assert.deepEqual(links.rows, [[
    'PS-100002.xlsx', '测试店铺', 'SELLER-b1', 'ST-b1', 'SH-b1', '2,500.00', 'Tester', '2026/9/6 11:05 PM',
    '100002', '94.59832900', '26.43', 'SELLER-b1', '202609100003-100002'
  ]]);
  assert.equal(env.service.listLinks({ limit: 2 }).rows.length, 2);
  assert.equal(env.service.listLinks({ limit: 2, offset: 2 }).rows.length, 1);

  const files = env.service.listRawFiles();
  assert.deepEqual(
    files.rows.map((row) => [row.fileName, row.importedAt, row.rowCount, row.statusText, row.linkRowCount]),
    [
      ['PS-100003.csv', '2026-09-11 08:00:00', 1, '待制单', 0],
      ['PS-100002.xlsx', '2026-09-10 09:00:00', 1, '已制单', 1],
      ['PS-100001.csv', '2026-09-10 09:00:00', 2, '已制单', 2]
    ]
  );
  assert.deepEqual(env.service.listRawFiles({ query: 'ps-100002.XL' }).rows.map((row) => row.fileName), ['PS-100002.xlsx']);

  const csvFile = files.rows.find((row) => row.fileName === 'PS-100001.csv');
  const viewed = env.service.getRawFile({ fileId: csvFile.id });
  assert.deepEqual(viewed.headers, [...RAW_HEADERS]);
  assert.deepEqual(viewed.rows[0], ['1', '测试店铺', 'SELLER-a1', 'ST-a1', 'SH-a1', '1000.5', 'Tester', 'Sep  5 2026  5:32AM']);
  assert.equal(env.service.getRawFile({ fileId: 9999 }).status, 'failed');

  // 另存为：按原始表模板重新生成 xlsx，再读回来与导入时是同一份数据。
  assert.equal(env.service.resolveRawFileSave({ fileId: csvFile.id }).defaultFileName, 'PS-100001.xlsx');
  const saved = await env.service.saveRawFile({ fileId: csvFile.id, targetPath: env.target('saved-100001.xlsx') });
  assert.deepEqual([saved.status, saved.rowCount], ['success', 2]);
  const reparsed = await parseRawFile(saved.filePath);
  assert.equal(reparsed.ok, true, reparsed.message);
  assert.deepEqual(reparsed.rows.map((row) => row.fingerprint), repo.getRawFile(env.db, csvFile.id).rows.map((row) => row.fingerprint));
  const savedSheet = await readSheet(saved.filePath);
  assert.deepEqual(savedSheet.getRow(1).values.slice(1), [0, ...RAW_HEADERS.slice(1)]);
  assert.deepEqual(savedSheet.getRow(2).values.slice(1), [1, '测试店铺', 'SELLER-a1', 'ST-a1', 'SH-a1', 1000.5, 'Tester', 'Sep  5 2026  5:32AM']);

  // 原始表按导入时间的本机日期导出；日期为空时导出全部，多个文件按导入顺序拼接。
  assert.equal(env.service.resolveDataExport({ section: 'raw', date: '2026-02-30' }).code, 'invalid-date');
  assert.equal(env.service.resolveDataExport({ section: 'raw', date: '2026-09-12' }).status, 'failed');
  const firstDay = env.service.resolveDataExport({ section: 'raw', date: '2026-09-10' });
  assert.deepEqual([firstDay.rowCount, firstDay.defaultFileName], [3, 'Amazon Inbounds单原始表_20260910.xlsx']);
  const rawExport = await env.service.exportData({ section: 'raw', date: '', targetPath: env.target('raw-000001.xlsx') });
  assert.equal(rawExport.rowCount, 4);
  assert.deepEqual((await parseRawFile(rawExport.filePath)).rows.map((row) => [row.statementNumber, row.payableInr]), [
    ['ST-a1', '1000.5'], ['ST-a2', '80'], ['ST-b1', '2500'], ['ST-c1', '-250.5']
  ]);

  assert.equal(env.service.resolveDataExport({ section: 'results' }).defaultFileName, 'Amazon Inbounds单结果表_全量_20260911.xlsx');
  assert.equal(env.service.resolveDataExport({ section: 'links' }).defaultFileName, 'Amazon Inbounds单关联表_全量_20260911.xlsx');
  assert.equal(env.service.resolveDataExport({ section: 'other' }).status, 'failed');
  const resultExport = await env.service.exportData({ section: 'results', targetPath: env.target('results.xlsx') });
  assert.equal(resultExport.rowCount, 3);
  assert.equal((await env.service.exportData({ section: 'links', targetPath: 'relative.xlsx' })).status, 'failed');
});

test('数据管理按日期筛选：结果表、关联表按制单日期，原始表按导入日期；日期为空时列出全部，日期无效时拒绝；换日期不沿用上一次的查询结果', async (t) => {
  const env = setup(t);
  await twoDays(env);
  const pids = (listed) => listed.rows.map((row) => row[0]);

  // 页面默认带当天（9/11）的日期：只有当天制单的 c1。
  const today = env.service.listResults({ date: '2026-09-11' });
  assert.deepEqual([today.total, today.rows], [1, [['20260911-0001', 'SELLER-c1', '2.00', 'USD']]]);
  assert.deepEqual(pids(env.service.listResults({ date: '2026-09-10' })), ['20260910-0001', '20260910-0002', '20260910-0003']);
  assert.deepEqual(pids(env.service.listResults({ date: '' })), ['20260910-0001', '20260910-0002', '20260910-0003', '20260911-0001']);
  assert.equal(env.service.listResults({ date: '2026-09-12' }).total, 0);

  // 关联表：分页的总数只算这一天。
  const page = env.service.listLinks({ date: '2026-09-10', limit: 2, offset: 2 });
  assert.deepEqual([page.total, page.rows.map((row) => row[12])], [3, ['202609100003-100002']]);
  assert.deepEqual(
    env.service.listLinks({ date: '2026-09-11' }).rows.map((row) => [row[0], row[8], row[12]]),
    [['PS-100003.csv', '100003', '202609110001-100003']]
  );

  // 原始表按导入日期：c1 是 9/10 导入的，虽然 9/11 才制单。
  const files = (options) => env.service.listRawFiles(options).rows.map((row) => row.fileName);
  assert.deepEqual(files({ date: '2026-09-10' }), ['PS-100003.csv', 'PS-100002.xlsx', 'PS-100001.csv']);
  assert.deepEqual(files({ date: '2026-09-11' }), ['PS-100004.csv']);
  assert.deepEqual(files({ date: '' }), ['PS-100004.csv', 'PS-100003.csv', 'PS-100002.xlsx', 'PS-100001.csv']);
  assert.deepEqual(files({ date: '2026-09-10', query: '100002' }), ['PS-100002.xlsx']);
  assert.deepEqual(files({ date: '2026-09-11', query: '100002' }), []);

  // 查询词与日期同时生效。
  assert.deepEqual(pids(env.service.listResults({ query: '0001', date: '2026-09-11' })), ['20260911-0001']);
  assert.deepEqual(pids(env.service.listResults({ query: '0001', date: '' })), ['20260910-0001', '20260911-0001']);
  assert.equal(env.service.listLinks({ query: '-100003', date: '2026-09-10' }).total, 0);
  assert.equal(env.service.listLinks({ query: '-100003', date: '2026-09-11' }).total, 1);

  // 不是字符串的值（数值、Date）不是约定写法，同样拒绝，不当成“全部日期”。
  // 只有空白、前后带空白的日期也拒绝，不当成“全部日期”（release 审查）。
  for (const date of ['2026-02-30', '2026/09/10', '20260910', '0201-09-10', '1899-12-31', 20260910, new Date(2026, 8, 10), '   ', ' 2026-09-10']) {
    for (const listed of [env.service.listResults({ date }), env.service.listLinks({ date, query: 'x' }), env.service.listRawFiles({ date })]) {
      assert.deepEqual([listed.status, listed.code], ['failed', 'invalid-date'], date);
    }
  }

  // 同一个查询词：续页复用命中结果，换了日期重新查。
  const original = repo.listAllLinkRows;
  let scans = 0;
  repo.listAllLinkRows = (...args) => { scans += 1; return original(...args); };
  t.after(() => { repo.listAllLinkRows = original; });
  assert.equal(env.service.listLinks({ query: 'seller', date: '2026-09-10', limit: 2 }).total, 3);
  assert.deepEqual(env.service.listLinks({ query: 'seller', date: '2026-09-10', limit: 2, offset: 2 }).rows.map((row) => row[2]), ['SELLER-b1']);
  assert.equal(scans, 1);
  assert.deepEqual(env.service.listLinks({ query: 'seller', date: '2026-09-11' }).rows.map((row) => row[2]), ['SELLER-c1']);
  assert.equal(scans, 2);
  assert.equal(env.service.listLinks({ query: 'seller', date: '' }).total, 4);
  assert.equal(scans, 3);
});

test('数据管理【导出】按页面所选日期：结果表、关联表按制单日期，原始表按导入日期；日期为空时导出全部；默认文件名带日期或“全量”', async (t) => {
  const env = setup(t);
  await twoDays(env);
  const resolve = (section, date) => {
    const resolved = env.service.resolveDataExport({ section, date });
    return [resolved.status, resolved.rowCount, resolved.defaultFileName];
  };
  assert.deepEqual(resolve('results', '2026-09-10'), ['success', 3, 'Amazon Inbounds单结果表_20260910.xlsx']);
  assert.deepEqual(resolve('results', ''), ['success', 4, 'Amazon Inbounds单结果表_全量_20260911.xlsx']);
  assert.deepEqual(resolve('links', '2026-09-11'), ['success', 1, 'Amazon Inbounds单关联表_20260911.xlsx']);
  assert.deepEqual(resolve('links', ''), ['success', 4, 'Amazon Inbounds单关联表_全量_20260911.xlsx']);
  assert.deepEqual(resolve('raw', '2026-09-10'), ['success', 4, 'Amazon Inbounds单原始表_20260910.xlsx']);
  assert.deepEqual(resolve('raw', '2026-09-11'), ['success', 1, 'Amazon Inbounds单原始表_20260911.xlsx']);
  assert.deepEqual(resolve('raw', ''), ['success', 5, 'Amazon Inbounds单原始表_全量_20260911.xlsx']);

  // 没有数据的日期、无效日期：不弹另存为。
  assert.equal(env.service.resolveDataExport({ section: 'results', date: '2026-09-12' }).message, '2026-09-12 没有结果表数据');
  assert.equal(env.service.resolveDataExport({ section: 'links', date: '2026-09-12' }).message, '2026-09-12 没有关联表数据');
  assert.equal(env.service.resolveDataExport({ section: 'raw', date: '2026-09-12' }).message, '2026-09-12 没有导入的原始表');
  for (const section of ['results', 'links', 'raw']) {
    assert.equal(env.service.resolveDataExport({ section, date: '2026-13-01' }).code, 'invalid-date', section);
    assert.equal(env.service.resolveDataExport({ section, date: '0201-09-10' }).code, 'invalid-date', section);
    assert.equal(env.service.resolveDataExport({ section, date: '   ' }).code, 'invalid-date', section);
    const refused = await env.service.exportData({ section, date: '2026-13-01', targetPath: env.target(`${section}-bad.xlsx`) });
    assert.equal(refused.code, 'invalid-date', section);
  }

  // 导出的内容只有所选日期的数据。
  const exportTo = async (section, date) => {
    const exported = await env.service.exportData({ section, date, targetPath: env.target(resolve(section, date)[2]) });
    assert.equal(exported.status, 'success', exported.message);
    return exported;
  };
  const dayResults = await exportTo('results', '2026-09-10');
  assert.deepEqual(sheetRows(await readSheet(dayResults.filePath)).map((row) => row[0]), ['20260910-0001', '20260910-0002', '20260910-0003']);
  const allResults = await exportTo('results', '');
  assert.deepEqual(
    sheetRows(await readSheet(allResults.filePath)).map((row) => row[0]),
    ['20260910-0001', '20260910-0002', '20260910-0003', '20260911-0001']
  );
  const dayLinks = await exportTo('links', '2026-09-11');
  assert.deepEqual(
    (await parseLinkFile(dayLinks.filePath)).rows.map((row) => [row.batchDate, row.batchNo, row.ref, row.statementNumber]),
    [['20260911', '0001', '202609110001-100003', 'ST-c1']]
  );
  const allLinks = await exportTo('links', '');
  assert.equal((await parseLinkFile(allLinks.filePath)).rows.length, 4);
  // 原始表按默认文件名保存，仍能再导入。
  const dayRaw = await exportTo('raw', '2026-09-10');
  assert.deepEqual((await parseRawFile(dayRaw.filePath)).rows.map((row) => row.statementNumber), ['ST-a1', 'ST-a2', 'ST-b1', 'ST-c1']);
  const allRaw = await exportTo('raw', '');
  assert.deepEqual((await parseRawFile(allRaw.filePath)).rows.map((row) => row.statementNumber), ['ST-a1', 'ST-a2', 'ST-b1', 'ST-c1', 'ST-d1']);
});

test('关联表导出按模板带公式与数字格式，原样回导时没有变化', async (t) => {
  const env = setup(t);
  assert.equal(env.service.resolveDataExport({ section: 'links' }).status, 'failed');
  await importThree(env);
  runPending(env, '94.598329');
  // 把 0002 的 USD 与 Seller ID 改成与公式结果不一致的值。
  const second = repo.listAllLinkRows(env.db).find((row) => row.batchNo === '0002');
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
  assert.deepEqual(
    [row.getCell(6).value, row.getCell(9).value, row.getCell(10).value, row.getCell(13).value],
    [1000.5, '100001', 94.598329, '202609100001-100001']
  );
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

// 回导关联表写的活动日志：每次提交一条，details 依次是范围、新增、修改、删除。
function linkImportLogDetails(env) {
  return env.logs.filter((entry) => entry.message === 'Amazon Inbounds单管理：回导关联表').map((entry) => entry.details);
}

// 改一行的号（payment_id 里的当天序号）：改 Ref 里的 4 位号。Batch # 列是文件后 6 位，与号无关，不动。
function renumber(sheet, rowNumber, batchNo) {
  const row = sheet.getRow(rowNumber);
  const ref = String(row.getCell(13).value);
  row.getCell(13).value = `${ref.slice(0, 8)}${batchNo}${ref.slice(12)}`;
}

test('回导关联表：整表替换，确认页给出新增 / 修改 / 删除 / 不变，确认后结果表同步变化并留痕', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const edited = await editLinkWorkbook(exported.filePath, env.target('links-edited.xlsx'), (sheet) => {
    // 0001 改汇率与 USD；删除 0002；新增 20260911-0010（Batch # 照 v3.2.32 的写法填 4 位号，又被 Excel 存成了数值）。
    sheet.getRow(2).getCell(10).value = 100;
    sheet.getRow(2).getCell(11).value = 10.01;
    sheet.spliceRows(3, 1);
    sheet.addRow(['manual.csv', '测试店铺', 'SELLER-m1', 'ST-m1', 'SH-m1', 500, 'Tester', new Date(Date.UTC(2026, 8, 7, 14, 0, 0)), 10, 80, 6.2, 'SELLER-m1', '202609110010-100009']);
  });

  env.setClock(new Date(2026, 8, 11, 10, 0, 0));
  const prepared = await env.service.prepareLinkImport({ filePath: edited });
  assert.equal(prepared.status, 'success', prepared.message);
  assert.deepEqual(prepared.summary, { currentRows: 3, incomingRows: 3, added: 1, modified: 1, removed: 1, unchanged: 1, usdMismatch: 1 });
  assert.deepEqual([prepared.changed, prepared.scopeDate, prepared.resultRowsBefore, prepared.resultRowsAfter], [true, '', 3, 3]);
  assert.equal(repo.listAllLinkRows(env.db).length, 3, '预检只读');

  const committed = env.service.commitLinkImport({ importToken: prepared.importToken });
  assert.deepEqual([committed.status, committed.added, committed.modified, committed.removed], ['success', 1, 1, 1]);
  // 没选日期：日志写明范围是全部日期。
  assert.deepEqual(linkImportLogDetails(env), [['范围：全部日期', '新增：1', '修改：1', '删除：1']]);
  assert.deepEqual(
    env.service.listResults().rows,
    [['20260910-0001', 'SELLER-a1', '10.01', 'USD'], ['20260910-0003', 'SELLER-b1', '31.25', 'USD'], ['20260911-0010', 'SELLER-m1', '6.20', 'USD']]
  );
  // 手工加的行占了今天的 0010，今天再制单从 0011 起。
  assert.equal(committed.state.nextBatchNo, '0011');
  assert.deepEqual(
    repo.listLinkHistory(env.db).map((item) => [item.operation, item.batchNo, item.snapshot.usd]),
    [['link-import-delete', '0002', '1'], ['link-import-update', '0001', '12.51']]
  );
  assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'failed');

  // 预检之后数据变了：整体拒绝。
  const again = await env.service.prepareLinkImport({ filePath: exported.filePath });
  const fileId = env.service.listRawFiles().rows.find((row) => row.fileName === 'PS-100002.xlsx').id;
  env.service.deleteRawFile({ fileId, expectedRevision: env.service.getState().revision });
  const stale = env.service.commitLinkImport({ importToken: again.importToken });
  assert.deepEqual([stale.status, stale.code], ['failed', 'state-changed']);
  assert.equal(env.service.discardLinkImport(again.importToken).status, 'success');
});

test('回导关联表跟着页面日期：选了日期时只比对、替换这一天的行，其他日期不动；文件里有别的日期的行整份拒绝；日期为空时整表替换', async (t) => {
  const env = setup(t);
  await twoDays(env);
  const otherDay = plain(repo.listAllLinkRows(env.db, { batchDate: '20260911' }));
  const pids = () => env.service.listResults({ date: '' }).rows.map((row) => row[0]);

  // 导出 9/10 的关联表：0001 改汇率与 USD，删掉 0002。
  const day = await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target('links-0910.xlsx') });
  const edited = await editLinkWorkbook(day.filePath, env.target('links-0910-edited.xlsx'), (sheet) => {
    sheet.getRow(2).getCell(10).value = 100;
    sheet.getRow(2).getCell(11).value = 10.01;
    sheet.spliceRows(3, 1);
  });

  // 日期为空时同一份文件是整张关联表：9/11 的行也会被删掉（只预检，不提交）。
  const whole = await env.service.prepareLinkImport({ filePath: edited, date: '' });
  assert.deepEqual([whole.status, whole.scopeDate, whole.summary.currentRows, whole.summary.removed], ['success', '', 4, 2]);
  env.service.discardLinkImport(whole.importToken);

  const scoped = await env.service.prepareLinkImport({ filePath: edited, date: '2026-09-10' });
  assert.equal(scoped.status, 'success', scoped.message);
  assert.deepEqual([scoped.scopeDate, scoped.resultRowsBefore, scoped.resultRowsAfter], ['2026-09-10', 3, 2]);
  assert.deepEqual(scoped.summary, { currentRows: 3, incomingRows: 2, added: 0, modified: 1, removed: 1, unchanged: 1, usdMismatch: 0 });
  const committed = env.service.commitLinkImport({ importToken: scoped.importToken });
  assert.deepEqual([committed.status, committed.added, committed.modified, committed.removed], ['success', 0, 1, 1]);
  // 日志记下这次只替换了哪一天（范围来自预检时的日期，提交时不再传）；放弃的整表预检不写日志。
  assert.deepEqual(linkImportLogDetails(env), [['范围：2026-09-10', '新增：0', '修改：1', '删除：1']]);
  assert.deepEqual(
    env.service.listResults({ date: '2026-09-10' }).rows,
    [['20260910-0001', 'SELLER-a1', '10.01', 'USD'], ['20260910-0003', 'SELLER-b1', '31.25', 'USD']]
  );
  assert.deepEqual(plain(repo.listAllLinkRows(env.db, { batchDate: '20260911' })), otherDay, '其他日期的行原样不动');
  assert.deepEqual(
    repo.listLinkHistory(env.db).map((item) => [item.operation, item.snapshot.batchDate, item.batchNo]),
    [['link-import-delete', '20260910', '0002'], ['link-import-update', '20260910', '0001']]
  );

  // 选了 9/10，文件里却有 9/11 的行：整份拒绝，列出行号与 Ref。
  const all = await env.service.exportData({ section: 'links', date: '', targetPath: env.target('links-all.xlsx') });
  const outside = await env.service.prepareLinkImport({ filePath: all.filePath, date: '2026-09-10' });
  assert.deepEqual([outside.status, outside.code], ['failed', 'outside-date']);
  assert.equal(outside.message, '「links-all.xlsx」里有 1 行的制单日期不是 2026-09-10（按 Ref 里的日期），未导入');
  assert.deepEqual(outside.detailLines, [
    '第 4 行：Ref 202609110001-100003',
    '只导入这一天的数据时，文件里只保留这一天的行；要导入整张关联表，请先清空日期'
  ]);
  assert.equal((await env.service.prepareLinkImport({ filePath: all.filePath, date: '2026-09-31' })).code, 'invalid-date');
  // 1900 年之前的日期不能当成“日期已清空”去整表替换（会删掉其他日期的行）。
  assert.equal((await env.service.prepareLinkImport({ filePath: all.filePath, date: '0201-09-10' })).code, 'invalid-date');
  assert.equal((await env.service.prepareLinkImport({ filePath: all.filePath, date: 20260910 })).code, 'invalid-date');
  // 只有空白的日期不能当成“日期已清空”去整表替换（release 审查）。
  assert.equal((await env.service.prepareLinkImport({ filePath: all.filePath, date: '   ' })).code, 'invalid-date');
  // 同一份文件按 9/11 也拒绝（9/10 的行在范围外）；日期为空时原样导回没有变化。
  assert.equal((await env.service.prepareLinkImport({ filePath: all.filePath, date: '2026-09-11' })).code, 'outside-date');
  assert.deepEqual(
    [(await env.service.prepareLinkImport({ filePath: all.filePath, date: '' })).changed, pids()],
    [false, ['20260910-0001', '20260910-0003', '20260911-0001']]
  );

  // 日期为空：整表替换照旧。把只有 9/10 的文件导回去，9/11 的行被删掉。
  const dayOnly = await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target('links-0910-again.xlsx') });
  const replaced = await env.service.prepareLinkImport({ filePath: dayOnly.filePath, date: '' });
  assert.deepEqual([replaced.status, replaced.summary.removed, replaced.summary.unchanged], ['success', 1, 2]);
  assert.equal(env.service.commitLinkImport({ importToken: replaced.importToken }).removed, 1);
  assert.deepEqual(pids(), ['20260910-0001', '20260910-0003']);
  assert.deepEqual(linkImportLogDetails(env).at(-1), ['范围：全部日期', '新增：0', '修改：0', '删除：1']);
});

test('按日期回导不能把一行挪到另一天：与其他日期现有的行业务内容相同的新行整份拒绝；同样的挪动用整表回导时来源跟着过去，重新制单不多出一笔', async (t) => {
  const env = setup(t);
  await twoDays(env);
  const before = plain(repo.listAllLinkRows(env.db));
  const cellValue = (value) => (value && typeof value === 'object' && 'result' in value ? value.result : value);

  // 把 9/10 的 a2 抄进 9/11 的关联表，号改成 9/11 的 0002（Ref 一起改），按 9/11 导入。
  const day10 = await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target('links-0910.xlsx') });
  const day11 = await env.service.exportData({ section: 'links', date: '2026-09-11', targetPath: env.target('links-0911.xlsx') });
  const source = new ExcelJS.Workbook();
  await source.xlsx.readFile(day10.filePath);
  const a2 = source.worksheets[0].getRow(3).values.slice(1).map(cellValue);
  assert.deepEqual([a2[8], a2[11], a2[12]], ['100001', 'SELLER-a2', '202609100002-100001']);
  const copied = await editLinkWorkbook(day11.filePath, env.target('links-0911-copied.xlsx'), (sheet) => {
    sheet.addRow([...a2.slice(0, 12), '202609110002-100001']);
  });
  const rejected = await env.service.prepareLinkImport({ filePath: copied, date: '2026-09-11' });
  assert.deepEqual([rejected.status, rejected.code], ['failed', 'cross-date-duplicate']);
  assert.equal(rejected.message, '「links-0911-copied.xlsx」里有 1 行与其他日期现有的行业务内容相同（7 个业务列与它现在或更正前的内容一致），未导入');
  assert.equal(rejected.detailLines[0], '第 3 行（payment_id 20260911-0002）与 payment_id 20260910-0002 相同');
  assert.deepEqual(plain(repo.listAllLinkRows(env.db)), before, '拒绝时关联表不变');
  // 只改汇率、USD 等非业务列不算新写进的内容：这一天原样或只改汇率导回照常。
  assert.equal((await env.service.prepareLinkImport({ filePath: day11.filePath, date: '2026-09-11' })).changed, false);

  // 同样的挪动用整表回导一次完成：9/10 的 a2 换成 9/11 的 0002，来源跟着过去。
  const all = await env.service.exportData({ section: 'links', date: '', targetPath: env.target('links-all.xlsx') });
  const moved = await editLinkWorkbook(all.filePath, env.target('links-all-moved.xlsx'), (sheet) => {
    sheet.getRow(3).getCell(13).value = '202609110002-100001';
  });
  const whole = await env.service.prepareLinkImport({ filePath: moved, date: '' });
  assert.equal(whole.status, 'success', whole.message);
  assert.deepEqual([whole.summary.added, whole.summary.removed, whole.summary.modified], [1, 1, 0]);
  assert.equal(env.service.commitLinkImport({ importToken: whole.importToken }).status, 'success');
  const movedRow = repo.listAllLinkRows(env.db).find((row) => row.sellerId === 'SELLER-a2');
  const original = before.find((row) => row.sellerId === 'SELLER-a2');
  assert.deepEqual(
    [`${movedRow.batchDate}-${movedRow.batchNo}`, movedRow.rawRowId, movedRow.rawFileId],
    ['20260911-0002', original.rawRowId, original.rawFileId]
  );

  // 重新制单 PS-100001.csv：两行都沿用现有的号，a2 不会再编一个号。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(remake.kind, 'remake');
  assert.deepEqual(
    [env.service.preflightRun({ remakeToken: remake.remakeToken }).keptRows, env.service.preflightRun({ remakeToken: remake.remakeToken }).newRows],
    [2, 0]
  );
});

test('按日期回导较早导出的文件：行与其他日期那一笔更正前的内容相同也整份拒绝，不按号码挂到这一天别的行的来源上', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const importDay = async (filePath, date) => {
    const prepared = await env.service.prepareLinkImport({ filePath, date });
    assert.equal(prepared.status, 'success', prepared.message);
    assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  };

  // 9/10：b1（0003）的 INR 2500 更正为 2400，导出一份（stale）；之后把 b1 从关联表删掉。
  const first = await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target('links-0910.xlsx') });
  await importDay(await editLinkWorkbook(first.filePath, env.target('links-0910-fixed.xlsx'), (sheet) => {
    sheet.getRow(4).getCell(6).value = 2400;
  }), '2026-09-10');
  const stale = await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target('links-0910-stale.xlsx') });
  await importDay(await editLinkWorkbook(stale.filePath, env.target('links-0910-dropped.xlsx'), (sheet) => {
    sheet.spliceRows(4, 1);
  }), '2026-09-10');
  // 同一天再制单 e1，复用了 b1 删掉后空出来的 0003。
  await importFile(env, 'PS-100005.csv', [csvLine(1, 'e1', '320')]);
  runPending(env, '80');
  // 9/11 重新导入 PS-100002.xlsx：b1 已不在关联表里，按 9/11 的号新编（INR 仍是原始表的 2500）。
  env.setClock(new Date(2026, 8, 11, 8, 0, 0));
  const remake = await env.service.prepareImport({ filePaths: [env.xlsx('PS-100002.xlsx', [xlsxRow(1, 'b1')])] });
  assert.equal(remake.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([preflight.newRows, preflight.batchDate], [1, '20260911']);
  assert.equal(env.service.run({
    fxRate: '80', remakeToken: remake.remakeToken, expectedRevision: preflight.revision, expectedBatchDate: preflight.batchDate
  }).status, 'success');
  const before = plain(repo.listAllLinkRows(env.db));
  assert.deepEqual(
    before.map((row) => `${row.batchDate}-${row.batchNo} ${row.sellerId} ${row.payableInr}`),
    ['20260910-0001 SELLER-a1 1000.5', '20260910-0002 SELLER-a2 80', '20260910-0003 SELLER-e1 320', '20260911-0001 SELLER-b1 2500']
  );

  // 按 9/10 导回 stale：0003 是 b1（2400），与 9/11 的 b1 更正前的内容相同。
  const rejected = await env.service.prepareLinkImport({ filePath: stale.filePath, date: '2026-09-10' });
  assert.deepEqual([rejected.status, rejected.code], ['failed', 'cross-date-duplicate']);
  assert.equal(rejected.detailLines[0], '第 4 行（payment_id 20260910-0003）与 payment_id 20260911-0001 更正前的内容 相同');
  assert.deepEqual(plain(repo.listAllLinkRows(env.db)), before, '拒绝时关联表不变');
});

test('回导时改了号（Ref 里的当天序号）的行仍挂在原来的原始行上：重新制单不会多出一行，删除原始表带得走', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  // 0002 改成 0050（改 Ref 里的号），其余不动。
  const edited = await editLinkWorkbook(exported.filePath, env.target('links-renumbered.xlsx'), (sheet) => renumber(sheet, 3, '0050'));
  const prepared = await env.service.prepareLinkImport({ filePath: edited });
  assert.deepEqual(prepared.summary, { currentRows: 3, incomingRows: 3, added: 1, modified: 0, removed: 1, unchanged: 2, usdMismatch: 0 });
  assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.sellerId, row.ref]),
    [['0001', 'SELLER-a1', '202609100001-100001'], ['0003', 'SELLER-b1', '202609100003-100002'], ['0050', 'SELLER-a2', '202609100050-100001']]
  );
  assert.equal(env.service.listRawFiles().rows.find((row) => row.fileName === 'PS-100001.csv').linkRowCount, 2);
  // 【导出文件】仍是本次制单的三行，带上改过的号。
  const batch = await env.service.exportResult({ targetPath: env.target('batch.xlsx') });
  assert.equal(batch.rowCount, 3);

  // 重新制单：两行都沿用现有的 payment_id 与 Ref，不新增。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(remake.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([preflight.keptRows, preflight.newRows], [2, 0]);
  const result = env.service.run({ fxRate: '100', remakeToken: remake.remakeToken });
  assert.deepEqual([result.status, result.run.insertedRows, result.run.updatedRows], ['success', 0, 2]);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.fxRate, row.usd, row.ref]),
    [['0001', '100', '10.01', '202609100001-100001'], ['0003', '80', '31.25', '202609100003-100002'], ['0050', '100', '0.8', '202609100050-100001']]
  );

  // 删除原始表：改过号的行一起删掉，不留下没有来源的结果行。
  const listed = env.service.listRawFiles();
  const removed = env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'PS-100001.csv').id, expectedRevision: listed.revision });
  assert.deepEqual([removed.status, removed.deletedLinkRows], ['success', 2]);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.batchNo), ['0003']);
});

// 「Batch #」列不再带当天序号，Ref 里的序号改错时没有第二处可核对：业务列也改过就认不出原来那一笔。
//   照收的话，重新制单会给这一笔再编一个号，同一笔在关联表里出现两次。
test('回导时改了 Ref 里的当天序号又改了金额：整份拒绝、关联表不变；分两次导入时来源保留，重新制单不会多出一行', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const rowsOf = () => env.service.listLinks({ date: '' }).rows.map((row) => [row[3], row[5], row[12]]);
  const before = rowsOf();
  const exportLinks = async (name) => (await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target(name) })).filePath;
  const setAmount = (sheet) => {
    sheet.getRow(3).getCell(6).value = 160;
    sheet.getRow(3).getCell(11).value = 2;
  };

  const both = await editLinkWorkbook(await exportLinks('links.xlsx'), env.target('links-both.xlsx'), (sheet) => {
    renumber(sheet, 3, '0020');
    setAmount(sheet);
  });
  for (const date of ['2026-09-10', '']) {
    const refused = await env.service.prepareLinkImport({ filePath: both, date });
    assert.deepEqual([refused.status, refused.code, refused.importToken], ['failed', 'lineage-renumbered', undefined], refused.message);
    assert.match(refused.detailLines[0], /^第 3 行 payment_id 20260910-0020 .*现有关联表的 payment_id 20260910-0002 相同，其他业务列却不同/);
    assert.ok(refused.detailLines.some((line) => line.includes('请分两次导入：先只改序号，再改业务列')));
  }
  assert.deepEqual(rowsOf(), before);

  const importEdited = async (source, name, change) => {
    const prepared = await env.service.prepareLinkImport({ filePath: await editLinkWorkbook(source, env.target(name), change), date: '2026-09-10' });
    assert.equal(prepared.status, 'success', [prepared.message, ...(prepared.detailLines || [])].join('\n'));
    assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  };
  await importEdited(await exportLinks('links-1.xlsx'), 'links-step1.xlsx', (sheet) => renumber(sheet, 3, '0020'));
  // 改完号的行排到了当天末尾：第 4 行。
  await importEdited(await exportLinks('links-2.xlsx'), 'links-step2.xlsx', (sheet) => {
    assert.equal(sheet.getRow(4).getCell(13).value, '202609100020-100001');
    sheet.getRow(4).getCell(6).value = 160;
    sheet.getRow(4).getCell(11).value = 2;
  });
  const again = await env.service.prepareImport({ filePaths: [env.target('PS-100001.csv')] });
  assert.equal(again.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: again.remakeToken });
  assert.deepEqual([preflight.keptRows, preflight.newRows], [2, 0]);
  assert.deepEqual(rowsOf().map((row) => row[2]), ['202609100001-100001', '202609100003-100002', '202609100020-100001']);
});

// 提交后 Codex 审查 P1（资金红线）：几行的序号互相换过、业务列又都改过时，照收会把来源错挂到别的付款上——
//   只重新制单 a 却导出 b 的卖家与金额，删除 a 的原始表删掉的是 b。两个场景都要整份拒绝，分两次导入后来源各归各。
test('回导时几行互换序号、业务列又都改过：整份拒绝；分两次导入后重新制单、导出、删除原始表都落在原来那一笔上', async (t) => {
  const env = setup(t);
  await importFile(env, 'PS-100001.csv', [csvLine(1, 'a', '160'), csvLine(2, 'b', '320'), csvLine(3, 'c', '480')]);
  await importFile(env, 'PS-100002.csv', [csvLine(1, 'd', '640')]);
  runPending(env, '80');
  const rows = () => repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.sellerId, row.rawRowId, row.approvedBy, row.usd]);
  const before = rows();
  let round = 0;
  const importEdited = async (change) => {
    round += 1;
    const exported = await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target(`swap-${round}.xlsx`) });
    const prepared = await env.service.prepareLinkImport({ filePath: await editLinkWorkbook(exported.filePath, env.target(`swap-${round}-edited.xlsx`), change), date: '2026-09-10' });
    if (prepared.status === 'success') assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
    return prepared;
  };
  const approve = (sheet, rowNumbers) => rowNumbers.forEach((rowNumber) => { sheet.getRow(rowNumber).getCell(7).value = 'Fixer'; });
  const swapAB = (sheet) => { renumber(sheet, 2, '0002'); renumber(sheet, 3, '0001'); };

  for (const [name, change] of [
    ['a、b 互换序号，两行都改审批人', (sheet) => { swapAB(sheet); approve(sheet, [2, 3]); }],
    ['删掉 a，其余顺次重新排号，再批量改审批人', (sheet) => {
      sheet.spliceRows(2, 1);
      ['0001', '0002', '0003'].forEach((batchNo, index) => renumber(sheet, index + 2, batchNo));
      approve(sheet, [2, 3, 4]);
    }],
    ['两个文件的 a、d 互换序号，两行都改审批人', (sheet) => { renumber(sheet, 2, '0004'); renumber(sheet, 5, '0001'); approve(sheet, [2, 5]); }]
  ]) {
    const refused = await importEdited(change);
    assert.deepEqual([refused.status, refused.code], ['failed', 'lineage-renumbered'], name);
    assert.ok(refused.detailLines.some((line) => line.includes('请分两次导入：先只改序号，再改业务列')), name);
    assert.deepEqual(rows(), before, name);
  }

  // 先只改序号，再改业务列：来源跟着内容走。
  assert.equal((await importEdited(swapAB)).status, 'success');
  assert.equal((await importEdited((sheet) => approve(sheet, [2, 3]))).status, 'success');
  const rawOf = (key) => before.find((row) => row[1] === `SELLER-${key}`)[2];
  assert.deepEqual(rows().slice(0, 2), [
    ['0001', 'SELLER-b', rawOf('b'), 'Fixer', '4'],
    ['0002', 'SELLER-a', rawOf('a'), 'Fixer', '2']
  ]);

  // 只对 a 重新制单：导出的是 a 的卖家与金额。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-900001.csv', [csvLine(1, 'a', '160')])] });
  assert.equal(remake.kind, 'remake');
  assert.equal(env.service.run({ fxRate: '40', remakeToken: remake.remakeToken }).status, 'success');
  const exported = await env.service.exportResult({ targetPath: env.target('remake-a.xlsx') });
  assert.deepEqual(sheetRows(await readSheet(exported.filePath)), [['20260910-0002', 'SELLER-a', 4, 'USD']]);

  // 删除 PS-100002.csv：带走的是 d。
  const listed = env.service.listRawFiles();
  const removed = env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'PS-100002.csv').id, expectedRevision: listed.revision });
  assert.equal(removed.status, 'success');
  assert.deepEqual(rows().map((row) => row[1]), ['SELLER-b', 'SELLER-a', 'SELLER-c']);
});

// release/v3.2.33 审查第 1 轮 P1（资金红线）：按日期回导只拿当天的行核对来源，看不到另一天那一笔。
//   把 9/10 的 a 改成 9/11、又改了审批人，正好占着 9/11 那一笔 b 的号：照收会把 b 的来源给它，只重新制单 b 却导出 a。
test('按日期回导：标识列指着另一天的付款时不占用这一天别的行的来源，整份拒绝；先整表改日期、再改业务列时来源各归各', async (t) => {
  const env = setup(t);
  await importFile(env, 'PS-100001.csv', [csvLine(1, 'a', '800')]);
  runPending(env, '80');
  env.setClock(new Date(2026, 8, 11, 9, 0, 0));
  await importFile(env, 'PS-100002.csv', [csvLine(1, 'b', '1600')]);
  runPending(env, '80');
  const rows = () => repo.listAllLinkRows(env.db).map((row) => [`${row.batchDate}-${row.batchNo}`, row.sellerId, row.rawRowId, row.approvedBy]);
  const before = rows();
  assert.deepEqual(before.map((row) => row.slice(0, 2)), [['20260910-0001', 'SELLER-a'], ['20260911-0001', 'SELLER-b']]);
  const exportDay = async (date, name) => (await env.service.exportData({ section: 'links', date, targetPath: env.target(name) })).filePath;
  const approve = (sheet, rowNumber) => { sheet.getRow(rowNumber).getCell(7).value = 'Fixer'; };
  const move = (sheet, rowNumber, ref) => { sheet.getRow(rowNumber).getCell(13).value = ref; };

  const day10 = await exportDay('2026-09-10', 'links-0910.xlsx');
  const day11 = await exportDay('2026-09-11', 'links-0911.xlsx');
  const rowOfDay10 = async () => {
    const source = new ExcelJS.Workbook();
    await source.xlsx.readFile(day10);
    return source.worksheets[0].getRow(2).values.slice(1).map((value) => (value && typeof value === 'object' && 'result' in value ? value.result : value));
  };
  const a = await rowOfDay10();
  const cases = [
    ['占着 b 的号', await editLinkWorkbook(day10, env.target('onto-b.xlsx'), (sheet) => { move(sheet, 2, '202609110001-100001'); approve(sheet, 2); })],
    // 号是空着的：没有占用别人的来源，但同一笔（标识列与 INR 都相同）会在两天各有一行。
    ['用一个空号', await editLinkWorkbook(day11, env.target('new-number.xlsx'), (sheet) => {
      sheet.addRow([...a.slice(0, 6), 'Fixer', ...a.slice(7, 12), '202609110002-100001']);
    })]
  ];
  for (const [name, filePath] of cases) {
    const refused = await env.service.prepareLinkImport({ filePath, date: '2026-09-11' });
    assert.deepEqual([refused.status, refused.code, refused.importToken], ['failed', 'cross-date-duplicate', undefined], name);
    assert.match(refused.detailLines[0], /payment_id 2026091[01]-000[12] 的 Amazon SellerID、StatementNumber、ShipmentNumber 与其他日期的 payment_id 20260910-0001 相同，其他业务列却不同/, name);
    assert.ok(refused.detailLines.some((line) => line.includes('请清空日期')), name);
  }
  assert.deepEqual(rows(), before);

  // 同一张 Statement 在另一天补付一笔（金额不同）、号是空着的：不是同一笔，照收为手工行。
  const extra = await editLinkWorkbook(day11, env.target('extra.xlsx'), (sheet) => {
    sheet.addRow([...a.slice(0, 5), 160, 'Fixer', a[7], a[8], a[9], 2, a[11], '202609110002-100001']);
  });
  const accepted = await env.service.prepareLinkImport({ filePath: extra, date: '2026-09-11' });
  assert.deepEqual([accepted.status, accepted.summary.added], ['success', 1], accepted.message);
  env.service.discardLinkImport(accepted.importToken);

  // 按提示做：清空日期，先只改日期（9/11 换一个空号），再改审批人。
  const step = async (name, change) => {
    const all = (await env.service.exportData({ section: 'links', date: '', targetPath: env.target(`${name}.xlsx`) })).filePath;
    const prepared = await env.service.prepareLinkImport({ filePath: await editLinkWorkbook(all, env.target(`${name}-edited.xlsx`), change), date: '' });
    assert.equal(prepared.status, 'success', [prepared.message, ...(prepared.detailLines || [])].join('\n'));
    assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  };
  await step('step1', (sheet) => move(sheet, 2, '202609110002-100001'));
  await step('step2', (sheet) => approve(sheet, 3));
  const rawOf = (key) => before.find((row) => row[1] === `SELLER-${key}`)[2];
  assert.deepEqual(rows(), [['20260911-0001', 'SELLER-b', rawOf('b'), 'Tester'], ['20260911-0002', 'SELLER-a', rawOf('a'), 'Fixer']]);

  // 只对 b 重新制单：导出的是 b 的卖家与金额。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-900001.csv', [csvLine(1, 'b', '1600')])] });
  assert.equal(remake.kind, 'remake');
  assert.equal(env.service.run({ fxRate: '40', remakeToken: remake.remakeToken }).status, 'success');
  const exported = await env.service.exportResult({ targetPath: env.target('remake-b.xlsx') });
  assert.deepEqual(sheetRows(await readSheet(exported.filePath)), [['20260911-0001', 'SELLER-b', 40, 'USD']]);
});

// release/v3.2.33 审查第 1 轮 P1（资金红线）：a 曾被误改成 b 的内容、又改回来，历史里留着那一份写法。
test('历史上误改成另一笔的写法不能证明就是原来那一行：之后改号又改审批人时照样整份拒绝', async (t) => {
  const env = setup(t);
  await importFile(env, 'PS-100001.csv', [csvLine(1, 'a', '800')]);
  runPending(env, '80');
  let round = 0;
  const importEdited = async (change) => {
    round += 1;
    const exported = await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target(`former-${round}.xlsx`) });
    const prepared = await env.service.prepareLinkImport({ filePath: await editLinkWorkbook(exported.filePath, env.target(`former-${round}-edited.xlsx`), change), date: '2026-09-10' });
    if (prepared.status === 'success') assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
    return prepared;
  };
  const fill = (sheet, rowNumber, key, inr) => [[3, `SELLER-${key}`], [4, `ST-${key}`], [5, `SH-${key}`], [6, inr], [11, inr / 80], [12, `SELLER-${key}`]]
    .forEach(([column, value]) => { sheet.getRow(rowNumber).getCell(column).value = value; });
  assert.equal((await importEdited((sheet) => fill(sheet, 2, 'b', 1600))).status, 'success');
  assert.equal((await importEdited((sheet) => fill(sheet, 2, 'a', 800))).status, 'success');
  await importFile(env, 'PS-100002.csv', [csvLine(1, 'b', '1600')]);
  runPending(env, '80');
  const rows = () => repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.sellerId, row.rawRowId, row.payableInr]);
  const before = rows();
  assert.deepEqual(before.map((row) => row.slice(0, 2)), [['0001', 'SELLER-a'], ['0002', 'SELLER-b']]);

  // 删掉 a，把 b 的序号改成 0001，同时改审批人（金额改不改都一样）。
  for (const inr of [1600, 2400]) {
    const refused = await importEdited((sheet) => {
      sheet.spliceRows(2, 1);
      renumber(sheet, 2, '0001');
      sheet.getRow(2).getCell(7).value = 'Fixer';
      sheet.getRow(2).getCell(6).value = inr;
      sheet.getRow(2).getCell(11).value = inr / 80;
    });
    assert.deepEqual([refused.status, refused.code], ['failed', 'lineage-renumbered'], `INR ${inr}`);
    assert.match(refused.detailLines[0], /payment_id 20260910-0001 .*与现有关联表的 payment_id 20260910-0002 相同/, `INR ${inr}`);
    assert.deepEqual(rows(), before, `INR ${inr}`);
  }
  // 原位改回那一份旧写法、b 还在自己的号上：没有歧义，照常。
  const reverted = await importEdited((sheet) => { fill(sheet, 2, 'b', 1600); sheet.getRow(2).getCell(7).value = 'Fixer'; });
  assert.equal(reverted.status, 'success', reverted.message);
  assert.deepEqual(rows().map((row) => row.slice(0, 3)), [['0001', 'SELLER-b', before[0][2]], ['0002', 'SELLER-b', before[1][2]]]);
});

// release/v3.2.33 审查第 2 轮 P1（资金红线，v3.2.32 就有）：下面两项都真的制单、导出、删除原始表。
const linkEditor = (env, prefix, date = '2026-09-10') => {
  let round = 0;
  return async (change) => {
    round += 1;
    const exported = await env.service.exportData({ section: 'links', date, targetPath: env.target(`${prefix}-${round}.xlsx`) });
    const prepared = await env.service.prepareLinkImport({ filePath: await editLinkWorkbook(exported.filePath, env.target(`${prefix}-${round}-edited.xlsx`), change), date });
    if (prepared.status === 'success') assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
    return prepared;
  };
};
const setCells = (sheet, rowNumber, cells) => Object.entries(cells).forEach(([column, value]) => { sheet.getRow(rowNumber).getCell(Number(column)).value = value; });
const setInr = (sheet, rowNumber, inr, approvedBy) => setCells(sheet, rowNumber, { 6: inr, 11: inr / 80, ...(approvedBy ? { 7: approvedBy } : {}) });

test('同一张 Statement 的两笔更正过金额，之后互换序号又改审批人：整份拒绝；分两次导入后单独重新制单导出的是自己的金额', async (t) => {
  const env = setup(t);
  await importFile(env, 'PS-100001.csv', [csvLine(1, 's', '16000'), csvLine(2, 's', '24000')]);
  runPending(env, '80');
  const importEdited = linkEditor(env, 'same');
  const rows = () => repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.payableInr, row.approvedBy, row.rawRowId]);
  const [rawA, rawB] = rows().map((row) => row[3]);
  // 第一笔 16000 → 8000，第二笔 24000 → 16000：第二笔现在的金额就是第一笔以前的。
  assert.equal((await importEdited((sheet) => setInr(sheet, 2, 8000, 'Fixer'))).status, 'success');
  assert.equal((await importEdited((sheet) => setInr(sheet, 3, 16000, 'Fixer'))).status, 'success');
  const before = rows();
  assert.deepEqual(before, [['0001', '8000', 'Fixer', rawA], ['0002', '16000', 'Fixer', rawB]]);

  const swap = (sheet) => { renumber(sheet, 2, '0002'); renumber(sheet, 3, '0001'); };
  const approve = (sheet) => [2, 3].forEach((rowNumber) => setCells(sheet, rowNumber, { 7: 'Tester' }));
  const refused = await importEdited((sheet) => { swap(sheet); approve(sheet); });
  assert.deepEqual([refused.status, refused.code], ['failed', 'lineage-renumbered']);
  assert.deepEqual(rows(), before);

  assert.equal((await importEdited(swap)).status, 'success');
  assert.equal((await importEdited(approve)).status, 'success');
  assert.deepEqual(rows(), [['0001', '16000', 'Tester', rawB], ['0002', '8000', 'Tester', rawA]]);
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-900001.csv', [csvLine(1, 's', '16000')])] });
  assert.equal(remake.kind, 'remake');
  assert.equal(env.service.run({ fxRate: '40', remakeToken: remake.remakeToken }).status, 'success');
  const exported = await env.service.exportResult({ targetPath: env.target('remake-same.xlsx') });
  assert.deepEqual(sheetRows(await readSheet(exported.filePath)), [['20260910-0002', 'SELLER-s', 200, 'USD']]);
});

// 第 3 轮 P1（资金红线，v3.2.32 就有）：整表与按日期、行正序与倒序都试。
test('删掉一笔、把另一笔拆到它的号上，留在原位的金额恰好是以前的：整份拒绝；分两次导入后单独重新制单导出的是自己的金额', async (t) => {
  for (const date of ['', '2026-09-10']) {
    const env = setup(t);
    await importFile(env, 'PS-100001.csv', [csvLine(1, 'a', '2400')]);
    await importFile(env, 'PS-100002.csv', [csvLine(1, 'b', '5600')]);
    runPending(env, '80');
    const importEdited = linkEditor(env, `reverted${date}`, date);
    const rows = () => repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.sellerId, row.payableInr, row.rawRowId]);
    const [rawA, rawB] = rows().map((row) => row[3]);
    assert.equal((await importEdited((sheet) => setInr(sheet, 3, 8000))).status, 'success');
    const before = rows();
    assert.deepEqual(before, [['0001', 'SELLER-a', '2400', rawA], ['0002', 'SELLER-b', '8000', rawB]]);

    const identityOfB = { 3: 'SELLER-b', 4: 'ST-b', 5: 'SH-b', 12: 'SELLER-b' };
    const split = (sheet) => { setCells(sheet, 2, identityOfB); setInr(sheet, 3, 5600); };
    const reversed = (sheet) => {
      split(sheet);
      const [first, second] = [2, 3].map((rowNumber) => sheet.getRow(rowNumber).values.slice(1));
      [[2, second], [3, first]].forEach(([rowNumber, values]) => setCells(sheet, rowNumber, Object.fromEntries(values.map((value, index) => [index + 1, value]))));
    };
    for (const change of [split, reversed]) {
      const refused = await importEdited(change);
      assert.deepEqual([refused.status, refused.code], ['failed', 'lineage-renumbered']);
      assert.match(refused.detailLines[0], /payment_id 20260910-0001 .*与现有关联表的 payment_id 20260910-0002 相同/);
      assert.deepEqual(rows(), before);
    }

    // 先删掉 a，再拆 b：新加的一行没有来源。
    assert.equal((await importEdited((sheet) => sheet.spliceRows(2, 1))).status, 'success');
    assert.equal((await importEdited((sheet) => {
      const values = sheet.getRow(2).values.slice(1);
      setInr(sheet, 2, 5600);
      setCells(sheet, 3, Object.fromEntries(values.map((value, index) => [index + 1, value])));
      setInr(sheet, 3, 2400);
      renumber(sheet, 3, '0001');
    })).status, 'success');
    assert.deepEqual(rows(), [['0001', 'SELLER-b', '2400', null], ['0002', 'SELLER-b', '5600', rawB]]);
    const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a', '2400')])] });
    assert.equal(remake.kind, 'remake');
    assert.equal(env.service.run({ fxRate: '40', remakeToken: remake.remakeToken }).status, 'success');
    const exported = await env.service.exportResult({ targetPath: env.target(`remake-reverted${date}.xlsx`) });
    assert.deepEqual(sheetRows(await readSheet(exported.filePath)), [['20260910-0003', 'SELLER-a', 60, 'USD']]);
  }
});

test('删掉的一笔以前误改成过另一笔的内容：之后拆分另一笔时，新加的一行没有来源，删除那一笔的原始表不带走它', async (t) => {
  const env = setup(t);
  await importFile(env, 'PS-100001.csv', [csvLine(1, 'a', '8000')]);
  await importFile(env, 'PS-100002.csv', [csvLine(1, 'b', '16000')]);
  runPending(env, '80');
  const importEdited = linkEditor(env, 'split');
  const rows = () => repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.sellerId, row.payableInr, row.rawRowId]);
  const before = rows();
  const identity = (key) => ({ 3: `SELLER-${key}`, 4: `ST-${key}`, 5: `SH-${key}`, 12: `SELLER-${key}` });
  // b 分两次误改成 a 的卖家与 2400，再改回来；然后从关联表删掉。
  for (const change of [
    (sheet) => setCells(sheet, 3, identity('a')),
    (sheet) => setInr(sheet, 3, 2400),
    (sheet) => { setCells(sheet, 3, identity('b')); setInr(sheet, 3, 16000); }
  ]) assert.equal((await importEdited(change)).status, 'success');
  assert.deepEqual(rows(), before);
  assert.equal((await importEdited((sheet) => sheet.spliceRows(3, 1))).status, 'success');

  // a 拆成 5600 与 2400。
  const split = await importEdited((sheet) => {
    const values = sheet.getRow(2).values.slice(1);
    setInr(sheet, 2, 5600);
    setCells(sheet, 3, Object.fromEntries(values.map((value, index) => [index + 1, value])));
    setInr(sheet, 3, 2400);
    renumber(sheet, 3, '0003');
  });
  assert.equal(split.status, 'success', split.message);
  const after = [['0001', 'SELLER-a', '5600', before[0][3]], ['0003', 'SELLER-a', '2400', null]];
  assert.deepEqual(rows(), after);

  const listed = env.service.listRawFiles();
  const removed = env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'PS-100002.csv').id, expectedRevision: listed.revision });
  assert.equal(removed.status, 'success');
  assert.deepEqual(rows(), after);
});

// release/v3.2.33 审查第 4 轮 P1（资金红线，v3.2.32 就有）：整表与按日期、行正序与倒序都试。
test('一笔误改成另一笔的内容又改回来，之后删掉它、把另一笔拆到它的号上：整份拒绝；单独重新制单导出的是自己的内容', async (t) => {
  for (const date of ['', '2026-09-10']) {
    const env = setup(t);
    await importFile(env, 'PS-100001.csv', [csvLine(1, 'a', '2400')]);
    await importFile(env, 'PS-100002.csv', [csvLine(1, 'b', '5600')]);
    runPending(env, '80');
    const importEdited = linkEditor(env, `traced${date}`, date);
    const rows = () => repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.sellerId, row.payableInr, row.rawRowId]);
    const [rawA, rawB] = rows().map((row) => row[3]);
    const identity = (key) => ({ 3: `SELLER-${key}`, 4: `ST-${key}`, 5: `SH-${key}`, 12: `SELLER-${key}` });
    // a 误改成 b 的卖家等（2400 不变）；改回来时 b 由 5600 更正为 8000。
    assert.equal((await importEdited((sheet) => setCells(sheet, 2, identity('b')))).status, 'success');
    assert.equal((await importEdited((sheet) => { setCells(sheet, 2, identity('a')); setInr(sheet, 3, 8000); })).status, 'success');
    const before = rows();
    assert.deepEqual(before, [['0001', 'SELLER-a', '2400', rawA], ['0002', 'SELLER-b', '8000', rawB]]);

    // 删掉 a，把 b 拆成 2400 与 5600：2400 放在 0001 上，与 a 误改过的内容相同；5600 留在原位，是 b 以前的金额。
    const split = (sheet) => { setCells(sheet, 2, identity('b')); setInr(sheet, 3, 5600); };
    const reversed = (sheet) => {
      split(sheet);
      const [first, second] = [2, 3].map((rowNumber) => sheet.getRow(rowNumber).values.slice(1));
      [[2, second], [3, first]].forEach(([rowNumber, values]) => setCells(sheet, rowNumber, Object.fromEntries(values.map((value, index) => [index + 1, value]))));
    };
    for (const change of [split, reversed]) {
      const refused = await importEdited(change);
      assert.deepEqual([refused.status, refused.code], ['failed', 'lineage-renumbered'], refused.message);
      assert.deepEqual(rows(), before);
    }
    const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a', '2400')])] });
    assert.equal(remake.kind, 'remake');
    assert.equal(env.service.run({ fxRate: '40', remakeToken: remake.remakeToken }).status, 'success');
    const exported = await env.service.exportResult({ targetPath: env.target(`remake-traced${date}.xlsx`) });
    assert.deepEqual(sheetRows(await readSheet(exported.filePath)), [['20260910-0001', 'SELLER-a', 60, 'USD']]);
  }
});

test('删掉的一笔删之前更正过金额：把另一笔拆到它的号上、金额恰好是它原始表里的，整份拒绝；删除它的原始表不带走另一笔的金额', async (t) => {
  for (const date of ['', '2026-09-10']) {
    const env = setup(t);
    await importFile(env, 'PS-100001.csv', [csvLine(1, 's', '8000')]);
    await importFile(env, 'PS-100002.csv', [csvLine(1, 's', '2400')]);
    runPending(env, '80');
    const importEdited = linkEditor(env, `putback${date}`, date);
    const rows = () => repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.payableInr, row.rawRowId]);
    const [rawFirst] = rows().map((row) => row[2]);
    // 第二笔 2400 → 4000，再从关联表删掉。
    assert.equal((await importEdited((sheet) => setInr(sheet, 3, 4000))).status, 'success');
    assert.equal((await importEdited((sheet) => sheet.spliceRows(3, 1))).status, 'success');
    const before = rows();
    assert.deepEqual(before, [['0001', '8000', rawFirst]]);

    // 第一笔 8000 拆成 5600 与 2400，2400 放在 0002 上：与第二笔原始表里的内容相同，却不是它删掉时的 4000。
    const split = await importEdited((sheet) => {
      const values = sheet.getRow(2).values.slice(1);
      setInr(sheet, 2, 5600);
      setCells(sheet, 3, Object.fromEntries(values.map((value, index) => [index + 1, value])));
      setInr(sheet, 3, 2400);
      renumber(sheet, 3, '0002');
    });
    assert.deepEqual([split.status, split.code], ['failed', 'lineage-renumbered'], split.message);
    assert.deepEqual(rows(), before);

    const listed = env.service.listRawFiles();
    const removed = env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'PS-100002.csv').id, expectedRevision: listed.revision });
    assert.equal(removed.status, 'success');
    assert.deepEqual(rows(), before);
  }
});

// backlog B334 第 1 条（release/v3.2.33 审查第 5 轮 P1，资金红线，v3.2.26 就有）：整表与按日期各一条，行正序与倒序都试。
for (const [scope, date] of [['整表回导', ''], ['按日期回导', '2026-09-10']]) {
  test(`${scope}：两笔都更正过金额，删掉第二笔后把第一笔拆到它的号上、原位写回以前的金额，整份拒绝；删除第二份原始表不带走第一笔的金额`, async (t) => {
    const env = setup(t);
    await importFile(env, 'PS-100001.csv', [csvLine(1, 's', '5600')]);
    await importFile(env, 'PS-100002.csv', [csvLine(1, 's', '2400')]);
    runPending(env, '80');
    const importEdited = linkEditor(env, `former-split${date}`, date);
    const rows = () => repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.payableInr, row.rawRowId]);
    const [rawFirst, rawSecond] = rows().map((row) => row[2]);
    // 5600 → 8000、2400 → 4000，再从关联表删掉第二笔。
    assert.equal((await importEdited((sheet) => { setInr(sheet, 2, 8000); setInr(sheet, 3, 4000); })).status, 'success');
    assert.equal((await importEdited((sheet) => sheet.spliceRows(3, 1))).status, 'success');
    const before = rows();
    assert.deepEqual(before, [['0001', '8000', rawFirst]]);

    // 第一笔 8000 拆成 5600 与 2400：5600 留在原位，是它以前的金额；2400 放在 0002 上，与第二笔原始表里的内容相同。
    const addSecond = (sheet, inr) => {
      const values = sheet.getRow(2).values.slice(1);
      setCells(sheet, 3, Object.fromEntries(values.map((value, index) => [index + 1, value])));
      setInr(sheet, 3, inr);
      renumber(sheet, 3, '0002');
    };
    const split = (sheet) => { addSecond(sheet, 2400); setInr(sheet, 2, 5600); };
    const reversed = (sheet) => {
      split(sheet);
      const [first, second] = [2, 3].map((rowNumber) => sheet.getRow(rowNumber).values.slice(1));
      [[2, second], [3, first]].forEach(([rowNumber, values]) => setCells(sheet, rowNumber, Object.fromEntries(values.map((value, index) => [index + 1, value]))));
    };
    for (const change of [split, reversed]) {
      const refused = await importEdited(change);
      assert.deepEqual([refused.status, refused.code], ['failed', 'lineage-renumbered'], refused.message);
      assert.match(refused.detailLines[0], /payment_id 20260910-0002 的 7 个业务列与之前从关联表删掉的行 payment_id 20260910-0002 相同，.*又与 payment_id 20260910-0001 现在的相同，无法确定是哪一笔$/);
      assert.ok(refused.detailLines.some((line) => line.includes('也请分两次导入：先按删掉前的内容加回来，再改业务列')));
      assert.deepEqual(rows(), before);
    }

    // 其实是要把两笔都恢复成原来的金额：按提示先按删掉前的 4000 加回来，再在原位改金额，来源各归各。
    assert.equal((await importEdited((sheet) => addSecond(sheet, 4000))).status, 'success');
    assert.equal((await importEdited((sheet) => { setInr(sheet, 2, 5600); setInr(sheet, 3, 2400); })).status, 'success');
    assert.deepEqual(rows(), [['0001', '5600', rawFirst], ['0002', '2400', rawSecond]]);

    const listed = env.service.listRawFiles();
    const removed = env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'PS-100002.csv').id, expectedRevision: listed.revision });
    assert.equal(removed.status, 'success');
    assert.deepEqual(rows(), [['0001', '5600', rawFirst]]);
  });
}

test('导回较早导出的文件、又改了审批人：序号已经给了后来制单的另一笔时整份拒绝，提示先按原内容加回来', async (t) => {
  const env = setup(t);
  await importFile(env, 'PS-100001.csv', [csvLine(1, 'a', '160'), csvLine(2, 'b', '320')]);
  runPending(env, '80');
  const old = await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target('old.xlsx') });
  // 从关联表删掉 b（0002），再制单 c，它复用了 0002。
  removeLinkRows(env, [repo.listAllLinkRows(env.db).find((row) => row.batchNo === '0002').id]);
  await importFile(env, 'PS-100002.csv', [csvLine(1, 'c', '480')]);
  runPending(env, '80');
  const before = plain(repo.listAllLinkRows(env.db));
  assert.deepEqual(before.map((row) => [row.batchNo, row.sellerId]), [['0001', 'SELLER-a'], ['0002', 'SELLER-c']]);

  const refused = await env.service.prepareLinkImport({
    filePath: await editLinkWorkbook(old.filePath, env.target('old-fixed.xlsx'), (sheet) => { sheet.getRow(3).getCell(7).value = 'Fixer'; }), date: '2026-09-10'
  });
  assert.deepEqual([refused.status, refused.code], ['failed', 'lineage-renumbered']);
  assert.match(refused.detailLines[0], /^第 3 行 payment_id 20260910-0002 .*之前从关联表删掉的 payment_id 20260910-0002 相同/);
  assert.ok(refused.detailLines.some((line) => line.includes('先按删掉前的内容加回来，再改业务列')));
  assert.deepEqual(plain(repo.listAllLinkRows(env.db)), before);
});

test('删掉一笔、另加一笔同一文件的：按提示先加、后删能做完，当天只有一行时也一样；反过来先删会被空表挡住', async (t) => {
  const env = setup(t);
  await importFile(env, 'PS-100001.csv', [csvLine(1, 'a', '160')]);
  runPending(env, '80');
  const exported = await env.service.exportData({ section: 'links', date: '2026-09-10', targetPath: env.target('one.xlsx') });
  const setRow = (sheet, rowNumber) => {
    const values = sheet.getRow(2).values.slice(1);
    values[3] = 'ST-new';
    values[5] = 240;
    values[10] = 3;
    values[11] = 'SELLER-a';
    values[12] = '202609100002-100001';
    values.forEach((value, index) => { sheet.getRow(rowNumber).getCell(index + 1).value = value; });
  };
  const prepare = (name, change) => editLinkWorkbook(exported.filePath, env.target(name), change)
    .then((filePath) => env.service.prepareLinkImport({ filePath, date: '2026-09-10' }));

  const replaced = await prepare('replaced.xlsx', (sheet) => setRow(sheet, 2));
  assert.deepEqual([replaced.status, replaced.code], ['failed', 'lineage-renumbered']);
  assert.ok(replaced.detailLines.some((line) => line.includes('先保留原来的行、加上新的一行') && line.includes('再删掉原来那一行')), replaced.detailLines.join('\n'));
  assert.equal((await prepare('emptied.xlsx', (sheet) => sheet.spliceRows(2, 1))).status, 'failed');

  for (const [name, change] of [['added.xlsx', (sheet) => setRow(sheet, 3)], ['removed.xlsx', (sheet) => setRow(sheet, 2)]]) {
    const prepared = await prepare(name, change);
    assert.equal(prepared.status, 'success', [prepared.message, ...(prepared.detailLines || [])].join('\n'));
    assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  }
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.rawRowId]), [['0002', 'ST-new', null]]);
});

test('回导关联表的校验：字段为空、Ref 写法不对、payment_id 重复、Batch # 与 Ref 不一致都整份拒绝并指出行号', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env);
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const edited = await editLinkWorkbook(exported.filePath, env.target('links-bad.xlsx'), (sheet) => {
    sheet.getRow(2).getCell(2).value = null;
    sheet.getRow(2).getCell(13).value = 'tomorrow';
    // 第 3 行改成与第 4 行同一个 payment_id（20260910-0003）。
    renumber(sheet, 3, '0003');
    // 第 5 行：Batch # 与 Ref 的后 6 位、Ref 里的号都不一致。
    const values = sheet.getRow(4).values.slice(1);
    values[8] = '0009';
    values[10] = 31.25;
    values[11] = 'SELLER-b1';
    values[12] = '202609100008-100002';
    sheet.addRow(values);
  });
  const rejected = await env.service.prepareLinkImport({ filePath: edited });
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.message, /关联表校验未通过/);
  assert.deepEqual(rejected.detailLines, [
    '第 2 行：StoreName 为空；Ref 须为“制单日期 YYYYMMDD + 4 位当天序号（从 0001 起） + - + 文件后 6 位数字”（如 202612170001-123456），v3.2.32 之前制单的为 8 位日期',
    '第 4 行：这一行的 payment_id 20260910-0003 与第 3 行重复',
    '第 5 行：Batch # 0009 与 Ref 202609100008-100002 的后 6 位 100002 不一致（v3.2.32 导出的文件里 Batch # 是当天序号，改序号时 Batch # 与 Ref 要一起改）'
  ]);
  assert.equal((await env.service.prepareLinkImport({ filePath: env.csv('links.csv', []) })).status, 'failed');
  assert.equal(repo.listAllLinkRows(env.db).length, 3);
});

test('删除原始表：连同由它制单生成的关联表行一起删除并留痕，列表过期时拒绝', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env);
  const listed = env.service.listRawFiles();
  const csvFile = listed.rows.find((row) => row.fileName === 'PS-100001.csv');
  assert.equal(csvFile.linkRowCount, 2);
  assert.equal(env.service.deleteRawFile({ fileId: csvFile.id, expectedRevision: listed.revision - 1 }).code, 'state-changed');
  assert.equal(env.service.deleteRawFile({ fileId: csvFile.id }).status, 'failed');

  const removed = env.service.deleteRawFile({ fileId: csvFile.id, expectedRevision: listed.revision });
  assert.deepEqual([removed.status, removed.fileName, removed.deletedRawRows, removed.deletedLinkRows], ['success', 'PS-100001.csv', 2, 2]);
  assert.deepEqual([removed.state.rawFileCount, removed.state.linkRowCount, removed.state.nextBatchNo], [1, 1, '0004']);
  assert.deepEqual(repo.listLinkHistory(env.db).map((item) => [item.operation, item.batchNo]), [['raw-file-delete', '0001'], ['raw-file-delete', '0002']]);
  // 本批三行只剩一行，导出的是关联表里现有的那一行。
  assert.equal(env.service.resolveResultExport().rowCount, 1);

  // 删除之后同一份文件按新数据导入。
  const again = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(again.kind, 'new');
});

// v3.2.37 数据管理【删除】：删的是列表里列出的全部行（含没滚动加载出来的），确认框里的行数与修订号一起带回来核对。
const paymentIds = (env) => repo.listAllLinkRows(env.db).map((row) => `${row.batchDate}-${row.batchNo}`);
function deleteListed(env, section, { date = '', query = '', ...patch } = {}) {
  const listed = { results: env.service.listResults, links: env.service.listLinks, raw: env.service.listRawFiles }[section]({ date, query, limit: 1 });
  assert.equal(listed.status, 'success', listed.message);
  return env.service.deleteData({
    section, date, query, expectedCount: section === 'raw' ? listed.rows.length : listed.total, expectedRevision: listed.revision, ...patch
  });
}

test('数据管理【删除】结果表、关联表：按日期、查询条件或两者同时，删的就是列出的行；原始表保留、仍为已制单，被删的行留痕', async (t) => {
  const deletedBy = async (section, filter) => {
    const env = setup(t);
    await twoDays(env);
    const rawFiles = env.service.listRawFiles().rows.map((row) => [row.fileName, row.statusText]);
    const before = paymentIds(env);
    const removed = deleteListed(env, section, filter);
    assert.equal(removed.status, 'success', removed.message);
    const after = paymentIds(env);
    const gone = before.filter((id) => !after.includes(id));
    assert.deepEqual([removed.deletedLinkRows, removed.deletedRawRows, removed.deletedFiles, removed.state.linkRowCount], [gone.length, 0, 0, after.length]);
    assert.deepEqual(env.service.listRawFiles().rows.map((row) => [row.fileName, row.statusText]), rawFiles);
    assert.deepEqual(repo.listLinkHistory(env.db).map((item) => [item.operation, `${item.snapshot.batchDate}-${item.batchNo}`]), gone.map((id) => ['link-delete', id]));
    return gone;
  };
  assert.deepEqual(await deletedBy('results', { date: '2026-09-10' }), ['20260910-0001', '20260910-0002', '20260910-0003']);
  assert.deepEqual(await deletedBy('links', { query: '100001' }), ['20260910-0001', '20260910-0002']);
  assert.deepEqual(await deletedBy('links', { date: '2026-09-10', query: 'st-B1' }), ['20260910-0003']);
  assert.deepEqual(await deletedBy('results', { query: ' 1.00 ' }), ['20260910-0002']);
  assert.deepEqual(await deletedBy('links', {}), ['20260910-0001', '20260910-0002', '20260910-0003', '20260911-0001']);
});

test('数据管理【删除】原始表：按导入日期、文件名，连同由它们制单生成的关联表行一起删除并留痕', async (t) => {
  const env = setup(t);
  await twoDays(env);
  // 9/10 导入的 PS-100003.csv 是 9/11 制单的：按导入日期删，它的关联表行一起删。
  const removed = deleteListed(env, 'raw', { date: '2026-09-10', query: 'PS-10000' });
  assert.deepEqual([removed.status, removed.deletedFiles, removed.deletedRawRows, removed.deletedLinkRows], ['success', 3, 4, 4]);
  assert.deepEqual([paymentIds(env), env.service.listRawFiles().rows.map((row) => row.fileName)], [[], ['PS-100004.csv']]);
  assert.deepEqual(repo.listLinkHistory(env.db).map((item) => item.operation), Array(4).fill('raw-file-delete'));
  assert.equal(removed.state.canExport, false);
  assert.equal(deleteListed(env, 'raw', { query: '100004' }).deletedFiles, 1);
  assert.equal(env.service.getState().rawFileCount, 0);
});

test('数据管理【删除】：列表过期、行数对不上、请求缺内容时都不删；中途出错整体回滚；日志不写查询内容', async (t) => {
  const env = setup(t);
  await twoDays(env);
  const snapshot = () => JSON.stringify([paymentIds(env), env.service.listRawFiles(), repo.listLinkHistory(env.db)]);
  const before = snapshot();
  const { revision } = env.service.listResults();
  assert.equal(deleteListed(env, 'links', { expectedRevision: revision - 1 }).code, 'state-changed');
  assert.equal(deleteListed(env, 'links', { expectedCount: 3 }).code, 'state-changed');
  assert.equal(deleteListed(env, 'raw', { expectedCount: 3 }).code, 'state-changed');
  // 缺日期、缺查询词不能当成“全部”。
  const request = { section: 'links', date: '', query: '', expectedCount: 4, expectedRevision: revision };
  for (const key of Object.keys(request)) {
    const { [key]: _omitted, ...rest } = request;
    assert.equal(env.service.deleteData(rest).status, 'failed', key);
  }
  assert.equal(env.service.deleteData({ ...request, date: '2026-02-31' }).code, 'invalid-date');
  assert.equal(env.service.deleteData({ ...request, date: '   ' }).code, 'invalid-date');
  assert.equal(env.service.deleteData().status, 'failed');
  // 删到第二个文件时出错：第一个文件也不删。
  env.db.exec("CREATE TRIGGER stop_delete BEFORE DELETE ON amazon_inbounds_raw_files WHEN OLD.file_name = 'PS-100003.csv' BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  const blocked = deleteListed(env, 'raw', { date: '2026-09-10' });
  assert.match(blocked.message, /删除失败，数据未改变：blocked/);
  env.db.exec('DROP TRIGGER stop_delete');
  assert.equal(snapshot(), before);

  env.logs.length = 0;
  assert.equal(deleteListed(env, 'links', { query: 'SELLER-a1' }).status, 'success');
  assert.deepEqual(env.logs.map((entry) => entry.details), [['范围：全部日期，按查询条件', '关联表行数：1']]);
});

test('数据管理【删除】关联表之后：重新导入原始表可以重新制单，缺的行另编新号；导回删除前的关联表能恢复原来的号', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('before-delete.xlsx') });
  const removed = deleteListed(env, 'results', { date: '2026-09-10', query: '12.51' });
  // 删的是 0001：剩余最大的号仍是 0003，接着编 0004。
  assert.deepEqual([removed.deletedLinkRows, removed.state.nextBatchNo, paymentIds(env)], [1, '0004', ['20260910-0002', '20260910-0003']]);

  const restored = await env.service.prepareLinkImport({ filePath: exported.filePath, date: '2026-09-10' });
  assert.equal(env.service.commitLinkImport({ importToken: restored.importToken }).status, 'success');
  assert.ok(repo.listAllLinkRows(env.db).every((row) => row.rawRowId !== null));
  deleteListed(env, 'links', { query: '20260910-0001' });

  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(remake.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([preflight.keptRows, preflight.newRows], [1, 1]);
  assert.equal(env.service.run({ fxRate: '80', remakeToken: remake.remakeToken }).status, 'success');
  assert.deepEqual(paymentIds(env), ['20260910-0002', '20260910-0003', '20260910-0004']);
});

test('查询按界面上显示的文本匹配：补零的金额、币种、带千分位的金额与显示格式的时间都查得到', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  // USD：12.51、1（显示 1.00）、31.25。
  assert.deepEqual(env.service.listResults({ query: '1.00' }).rows, [['20260910-0002', 'SELLER-a2', '1.00', 'USD']]);
  assert.equal(env.service.listResults({ query: 'usd' }).total, 3);
  assert.equal(env.service.listResults({ query: '测试店铺' }).total, 0, '结果表不显示店铺名');
  assert.deepEqual(env.service.listResults({ query: 'USD', limit: 2, offset: 2 }).rows.map((row) => row[0]), ['20260910-0003']);

  const refs = (query) => env.service.listLinks({ query }).rows.map((row) => row[12]);
  const [a1, a2, b1] = ['202609100001-100001', '202609100002-100001', '202609100003-100002'];
  assert.deepEqual(refs('2,500.00'), [b1]);
  assert.deepEqual(refs('2500.00'), [b1]);
  assert.deepEqual(refs('80.00000000'), [a1, a2, b1]);
  assert.deepEqual(refs('2026/9/6 11:05 pm'), [b1]);
  // 按 payment_id、按 Ref、按 Batch #（文件后 6 位，同一个文件的行都查出来）。
  assert.deepEqual(refs('20260910-0002'), [a2]);
  assert.deepEqual(refs('0003-100002'), [b1]);
  assert.deepEqual(refs('100001'), [a1, a2]);
  assert.deepEqual(refs('没有这个词'), []);
});

test('本批的关联表行全部删掉后【导出文件】不可用；只删一部分时仍可导出剩下的行', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env);
  const fileId = (name) => env.service.listRawFiles().rows.find((row) => row.fileName === name).id;
  const partial = env.service.deleteRawFile({ fileId: fileId('PS-100002.xlsx'), expectedRevision: env.service.getState().revision });
  assert.equal(partial.state.canExport, true);
  const all = env.service.deleteRawFile({ fileId: fileId('PS-100001.csv'), expectedRevision: env.service.getState().revision });
  assert.equal(all.state.canExport, false);
  assert.equal(env.service.getState().canExport, false);
  assert.equal(env.service.resolveResultExport().status, 'failed');
});

test('原始表另存为之后再导入仍是同一批数据：带秒的时间不会被抹成整分钟而重复制单', async (t) => {
  const env = setup(t);
  const withSeconds = 46270 + (9 * 3600 + 13 * 60 + 42) / 86400;
  const prepared = await env.service.prepareImport({
    filePaths: [env.xlsx('PS-100005.xlsx', [[1, '测试店铺', 'SELLER-s1', 'ST-s1', 'SH-s1', 100, 'Tester', withSeconds]])]
  });
  assert.equal(prepared.kind, 'new', prepared.message);
  env.service.commitImport({ importToken: prepared.importToken });
  runPending(env);
  assert.equal(repo.listAllLinkRows(env.db)[0].approvedOn, '2026-09-05T09:13:42');

  const fileId = env.service.listRawFiles().rows[0].id;
  const saved = await env.service.saveRawFile({ fileId, targetPath: env.target('saved-100005.xlsx') });
  assert.equal(saved.status, 'success', saved.message);
  const again = await env.service.prepareImport({ filePaths: [saved.filePath] });
  assert.equal(again.kind, 'remake', '另存出来的文件应与库内数据全部一致');

  // 库里存的是只到分钟的旧写法时，另存为也要写出读得回来的时间。
  env.db.prepare("UPDATE amazon_inbounds_raw_rows SET approved_on_text = '2026/9/5 9:13 AM'").run();
  const resaved = await env.service.saveRawFile({ fileId, targetPath: env.target('resaved-100005.xlsx') });
  assert.equal((await env.service.prepareImport({ filePaths: [resaved.filePath] })).kind, 'remake');
});

test('从关联表删掉的行再恢复回来时挂回原来的原始行：重新制单不会给同一笔再编一个号', async (t) => {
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

  // 删掉 0001，再把原来的导出文件原样导回去。
  await importLinks(await editLinkWorkbook(original.filePath, env.target('without-1.xlsx'), (sheet) => sheet.spliceRows(2, 1)));
  assert.deepEqual(lineage(), [['0002', true], ['0003', true]]);
  assert.deepEqual((await importLinks(original.filePath)).summary.added, 1);
  assert.deepEqual(lineage(), [['0001', true], ['0002', true], ['0003', true]]);

  // 在关联表里更正过金额的行：删掉再恢复，按它离开关联表时的写法认回同一条原始行。
  const corrected = await editLinkWorkbook(original.filePath, env.target('corrected.xlsx'), (sheet) => {
    sheet.getRow(3).getCell(6).value = 96;
    sheet.getRow(3).getCell(11).value = 1.2;
  });
  await importLinks(corrected);
  await importLinks(await editLinkWorkbook(corrected, env.target('corrected-without-2.xlsx'), (sheet) => sheet.spliceRows(3, 1)));
  assert.deepEqual(lineage(), [['0001', true], ['0003', true]]);
  await importLinks(corrected);
  assert.deepEqual(lineage(), [['0001', true], ['0002', true], ['0003', true]]);
  // 恢复回来的行回到原来那次制单里，【导出文件】仍是三行。
  assert.equal(env.service.resolveResultExport().rowCount, 3);

  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  assert.equal(remake.kind, 'remake');
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([preflight.keptRows, preflight.newRows], [2, 0]);
  assert.equal(env.service.run({ fxRate: '100', remakeToken: remake.remakeToken }).status, 'success');
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.batchNo), ['0001', '0002', '0003']);
});

test('回导时业务列相同的行有多个来源候选：不按行序认领，整份拒绝；能唯一确定的改号照常通过', async (t) => {
  const env = setup(t);
  // 两个文件里各一行，只有金额不同。
  const prepared = await env.service.prepareImport({
    filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'same', '100')]), env.csv('PS-100002.csv', [csvLine(1, 'same', '200')])]
  });
  env.service.commitImport({ importToken: prepared.importToken });
  runPending(env, '80');
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const importLinks = async (filePath) => {
    const result = await env.service.prepareLinkImport({ filePath });
    if (result.status === 'success') assert.equal(env.service.commitLinkImport({ importToken: result.importToken }).status, 'success');
    return result;
  };

  // 把两行的金额更正成一样：号没变，各自的来源不变。
  const equalized = await editLinkWorkbook(exported.filePath, env.target('equalized.xlsx'), (sheet) => {
    for (const rowNumber of [2, 3]) {
      sheet.getRow(rowNumber).getCell(6).value = 160;
      sheet.getRow(rowNumber).getCell(11).value = 2;
    }
  });
  assert.equal((await importLinks(equalized)).status, 'success');
  const sourceFileOf = () => new Map(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.rawFileId]));
  const before = sourceFileOf();
  assert.notEqual(before.get('0001'), before.get('0002'));

  // 两行都改号：分不清哪一行对应哪个文件。
  const renumbered = await editLinkWorkbook(equalized, env.target('renumbered.xlsx'), (sheet) => {
    renumber(sheet, 2, '0008');
    renumber(sheet, 3, '0007');
  });
  const rejected = await importLinks(renumbered);
  assert.deepEqual([rejected.status, rejected.code], ['failed', 'lineage-ambiguous']);
  assert.match(rejected.detailLines[0], /payment_id 20260910-0008、20260910-0007 的 7 个业务列与现有关联表的 payment_id 20260910-0001、20260910-0002 相同/);
  assert.deepEqual([...sourceFileOf()], [...before], '被拒绝的导入不改动关联表');

  // 只改其中一行的号：另一行原地不动，来源唯一。
  const single = await editLinkWorkbook(equalized, env.target('single.xlsx'), (sheet) => renumber(sheet, 3, '0009'));
  assert.equal((await importLinks(single)).status, 'success');
  assert.deepEqual([...sourceFileOf()], [['0001', before.get('0001')], ['0009', before.get('0002')]]);

  // 删掉的行恢复时也一样：两行业务列相同、对着同一条被删掉的原始行，拒绝。
  const withoutNine = await editLinkWorkbook(single, env.target('without-9.xlsx'), (sheet) => sheet.spliceRows(3, 1));
  assert.equal((await importLinks(withoutNine)).status, 'success');
  const doubled = await editLinkWorkbook(single, env.target('doubled.xlsx'), (sheet) => {
    const values = sheet.getRow(3).values.slice(1);
    values[10] = 2;
    values[11] = values[2];
    values[12] = '202609100010-100002';
    sheet.addRow(values);
  });
  const ambiguous = await importLinks(doubled);
  assert.deepEqual([ambiguous.status, ambiguous.code], ['failed', 'lineage-ambiguous']);
  assert.match(ambiguous.detailLines[0], /与之前从关联表删掉的行相同/);
});

test('金额写不准时不制单、不导出：换算出的 USD 超过 15 位有效数字拒绝；旧数据 Ref 的前导零导出后读得回来', async (t) => {
  const env = setup(t);
  const prepared = await env.service.prepareImport({ filePaths: [env.csv('PS-100007.csv', [csvLine(1, 'big', '1234567890123.45')])] });
  env.service.commitImport({ importToken: prepared.importToken });
  const preflight = env.service.preflightRun();
  const refused = env.service.run({ fxRate: '0.07', expectedRevision: preflight.revision });
  assert.equal(refused.status, 'failed');
  assert.match(refused.message, /有 1 行的 USD 超过 15 位有效数字/);
  assert.equal(repo.listAllLinkRows(env.db).length, 0);

  assert.equal(env.service.run({ fxRate: '80', expectedRevision: preflight.revision }).status, 'success');
  const { buildResultWorkbook } = require('../../../src/main-process/amazon-inbounds/workbook-writer');
  await assert.rejects(
    buildResultWorkbook([{ batchDate: '20260910', batchNo: '0001', ref: '202609100001-100007', sellerId: 'S', usd: '90071992547409.93' }]),
    /20260910-0001 的 amount 无法精确写成 Excel 数值/
  );

  // 旧数据（8 位 Ref）以 0 开头：写成文本，原样回导没有变化。新写法的 Ref 本来就是文本。
  addLinkRows(env, [linkRowFixture({ batchDate: '02010910', batchNo: '000001', ref: '02010910', key: 'old' })]);
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const sheet = await readSheet(exported.filePath);
  assert.deepEqual([sheet.getRow(2).getCell(13).value, sheet.getRow(3).getCell(13).value], ['02010910', '202609100001-100007']);
  const unchanged = await env.service.prepareLinkImport({ filePath: exported.filePath });
  assert.deepEqual([unchanged.status, unchanged.changed], ['success', false]);
});

test('Batch # 为文件后 6 位：列表与导出都取自 Ref，Ref、payment_id 仍按当天序号；v3.2.32 导出的关联表（4 位 Batch #）照收，只改其中一处的整份拒绝', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  const refs = ['202609100001-100001', '202609100002-100001', '202609100003-100002'];
  // 同一个文件的两行 Batch # 相同；Ref 与 payment_id 逐行不同，与 v3.2.32 的取值一致。
  assert.deepEqual(env.service.listLinks({ date: '' }).rows.map((row) => [row[0], row[8], row[12]]), [
    ['PS-100001.csv', '100001', refs[0]], ['PS-100001.csv', '100001', refs[1]], ['PS-100002.xlsx', '100002', refs[2]]
  ]);
  assert.deepEqual(env.service.listResults({ date: '' }).rows.map((row) => row[0]), ['20260910-0001', '20260910-0002', '20260910-0003']);
  const exported = await env.service.exportData({ section: 'links', date: '', targetPath: env.target('links.xlsx') });
  const sheet = await readSheet(exported.filePath);
  assert.deepEqual(sheetRows(sheet).map((row) => [row[8], row[12]]), [['100001', refs[0]], ['100001', refs[1]], ['100002', refs[2]]]);
  const before = plain(repo.listAllLinkRows(env.db));

  // v3.2.32 导出的文件：Batch # 列是 4 位号（文本，或丢了前导零的数值）。原样导回没有变化，库里的值一个都不动。
  for (const [name, cells] of [['text', ['0001', '0002', '0003']], ['number', [1, 2, 3]]]) {
    const old = await editLinkWorkbook(exported.filePath, env.target(`links-v3232-${name}.xlsx`), (edited) => {
      cells.forEach((value, index) => { edited.getRow(index + 2).getCell(9).value = value; });
    });
    for (const date of ['', '2026-09-10']) {
      const same = await env.service.prepareLinkImport({ filePath: old, date });
      assert.deepEqual([same.status, same.changed, same.summary.unchanged], ['success', false, 3], `${name} ${date}`);
    }
  }
  assert.deepEqual(plain(repo.listAllLinkRows(env.db)), before);

  // 只改 Batch #、只改 Ref 的后 6 位：两处对不上，整份拒绝。
  const onlyBatch = await editLinkWorkbook(exported.filePath, env.target('only-batch.xlsx'), (edited) => { edited.getRow(2).getCell(9).value = '100009'; });
  const onlyRef = await editLinkWorkbook(exported.filePath, env.target('only-ref.xlsx'), (edited) => { edited.getRow(2).getCell(13).value = '202609100001-100009'; });
  assert.deepEqual((await env.service.prepareLinkImport({ filePath: onlyBatch })).detailLines, [`第 2 行：Batch # 100009 与 Ref ${refs[0]} 的后 6 位 100001 不一致`]);
  assert.deepEqual((await env.service.prepareLinkImport({ filePath: onlyRef })).detailLines, ['第 2 行：Batch # 100001 与 Ref 202609100001-100009 的后 6 位 100009 不一致']);

  // 两处一起改：算修改一行，payment_id 与来源不变，列表里的 Batch # 跟着 Ref 走。
  const both = await editLinkWorkbook(exported.filePath, env.target('both.xlsx'), (edited) => {
    edited.getRow(2).getCell(9).value = '100009';
    edited.getRow(2).getCell(13).value = '202609100001-100009';
  });
  const prepared = await env.service.prepareLinkImport({ filePath: both });
  assert.deepEqual([prepared.status, prepared.summary.added, prepared.summary.modified, prepared.summary.removed], ['success', 0, 1, 0]);
  assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  const [first] = env.service.listLinks({ date: '' }).rows;
  assert.deepEqual([first[0], first[8], first[12]], ['PS-100001.csv', '100009', '202609100001-100009']);
  assert.deepEqual(plain(repo.listAllLinkRows(env.db)), before.map((row, index) => (index === 0 ? { ...row, ref: '202609100001-100009' } : row)));
  assert.equal(env.service.listResults({ date: '' }).rows[0][0], '20260910-0001');
});

test('v3.2.32 之前制单的旧数据保留原样：6 位 Batch #、8 位 Ref 照常列出与导出，原样回导没有变化，重新制单不改号；当天新制单仍从 0001 起编', async (t) => {
  const env = setup(t);
  // 旧版导入的原始表（当时不要求文件名带 6 位数字），已制单。
  const legacyLines = [csvLine(1, 'L1', '160'), csvLine(2, 'L2', '240')];
  const parsed = await parseRawFile(env.csv('PS-900001.csv', legacyLines));
  const { fileIds: [legacyFileId] } = repo.insertRawFiles(env.db, {
    files: [{ fileName: 'legacy.csv', rows: parsed.rows }], importedAt: '2026-09-05 10:00:00'
  });
  env.db.prepare("UPDATE amazon_inbounds_raw_files SET status = 'linked' WHERE id = ?").run(legacyFileId);
  // 旧版制单生成的关联表行：序号是全局 6 位流水，「Batch #」列照旧显示它，Ref 是 8 位制单日期（升级时制单日期取 Ref）。
  const legacyRows = repo.getRawFile(env.db, legacyFileId).rows.map((raw, index) => ({
    batchDate: '20260905', batchNo: `00012${3 + index}`, fileName: 'legacy.csv', storeName: raw.storeName,
    amazonSellerId: raw.amazonSellerId, statementNumber: raw.statementNumber, shipmentNumber: raw.shipmentNumber,
    payableInr: raw.payableInr, approvedBy: raw.approvedBy, approvedOn: raw.approvedOn, fxRate: '80',
    usd: usdFromInr(raw.payableInr, '80'), sellerId: raw.amazonSellerId, ref: '20260905', rawRowId: raw.id, rawFileId: raw.fileId
  }));
  // 旧版回导时手工加的一行，没有来源；制单日期正好是今天。
  addLinkRows(env, [...legacyRows, linkRowFixture({ batchDate: '20260910', batchNo: '000200', ref: '20260910', key: 'M1', fileName: 'manual.csv' })]);

  // 列出：payment_id 仍是 Ref-Batch #（6 位流水）；旧数据不占今天的号。
  assert.equal(env.service.getState().nextBatchNo, '0001');
  assert.deepEqual(env.service.listResults({ date: '' }).rows, [
    ['20260905-000123', 'SELLER-L1', '2.00', 'USD'], ['20260905-000124', 'SELLER-L2', '3.00', 'USD'], ['20260910-000200', 'SELLER-M1', '0.01', 'USD']
  ]);
  assert.deepEqual(env.service.listLinks({ date: '2026-09-05' }).rows.map((row) => [row[0], row[8], row[12]]), [
    ['legacy.csv', '000123', '20260905'], ['legacy.csv', '000124', '20260905']
  ]);
  assert.deepEqual(env.service.listResults({ query: '20260905-000124' }).rows.map((row) => row[0]), ['20260905-000124']);

  // 导出：结果表的 payment_id 原样；关联表的 Batch # 是 6 位文本，Ref 照旧写成数值。
  const results = await env.service.exportData({ section: 'results', date: '2026-09-05', targetPath: env.target('results.xlsx') });
  assert.deepEqual(sheetRows(await readSheet(results.filePath)), [['20260905-000123', 'SELLER-L1', 2, 'USD'], ['20260905-000124', 'SELLER-L2', 3, 'USD']]);
  const links = await env.service.exportData({ section: 'links', date: '', targetPath: env.target('links.xlsx') });
  const linkSheet = await readSheet(links.filePath);
  assert.deepEqual([linkSheet.getRow(2).getCell(9).value, linkSheet.getRow(2).getCell(13).value], ['000123', 20260905]);

  // 原样回导没有变化：整表、只回导旧数据那一天、Batch # 被 Excel 存成数值（丢了前导零）都一样。
  const unchanged = await env.service.prepareLinkImport({ filePath: links.filePath, date: '' });
  assert.deepEqual([unchanged.status, unchanged.changed, unchanged.summary.unchanged], ['success', false, 3]);
  const dayLinks = await env.service.exportData({ section: 'links', date: '2026-09-05', targetPath: env.target('links-0905.xlsx') });
  const dayUnchanged = await env.service.prepareLinkImport({ filePath: dayLinks.filePath, date: '2026-09-05' });
  assert.deepEqual([dayUnchanged.status, dayUnchanged.changed, dayUnchanged.summary.unchanged], ['success', false, 2]);
  const numeric = await editLinkWorkbook(links.filePath, env.target('links-numeric.xlsx'), (sheet) => { sheet.getRow(2).getCell(9).value = 123; });
  const numericUnchanged = await env.service.prepareLinkImport({ filePath: numeric, date: '' });
  assert.deepEqual([numericUnchanged.status, numericUnchanged.changed], ['success', false]);

  // 今天新制单从 0001 起编，与旧数据今天的 000200 互不影响。
  await importFile(env, 'PS-100001.csv', [csvLine(1, 'a1', '160')]);
  const fresh = runPending(env, '80');
  assert.deepEqual([fresh.run.batchFrom, fresh.run.batchTo], ['20260910-0001', '20260910-0001']);
  assert.deepEqual(env.service.listResults({ date: '2026-09-10' }).rows.map((row) => row[0]).sort(), ['20260910-0001', '20260910-000200']);

  // 旧数据重新制单：沿用原来的制单日期、流水号与 Ref，只改汇率与 USD；原始表文件名不合规也不影响沿用的行。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-900001.csv', legacyLines)] });
  assert.equal(remake.kind, 'remake', remake.message);
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([preflight.status, preflight.keptRows, preflight.newRows], ['success', 2, 0]);
  const rerun = env.service.run({ fxRate: '40', remakeToken: remake.remakeToken });
  assert.equal(rerun.status, 'success', rerun.message);
  assert.deepEqual([rerun.run.batchFrom, rerun.run.batchTo], ['20260905-000123', '20260905-000124']);
  assert.deepEqual(
    repo.listAllLinkRows(env.db, { batchDate: '20260905' }).map((row) => [row.batchNo, row.fxRate, row.usd, row.ref]),
    [['000123', '40', '4', '20260905'], ['000124', '40', '6', '20260905']]
  );
  assert.equal(env.service.resolveResultExport().defaultFileName, 'Amazon Inbounds单结果表_20260905_000123-000124.xlsx');
});

test('序号被复用之后把旧关联表导回来：恢复的行挂回自己的原始行，不会错挂到复用了它号码的那一笔上', async (t) => {
  const env = setup(t);
  const first = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  env.service.commitImport({ importToken: first.importToken });
  runPending(env, '80');
  const old = await env.service.exportData({ section: 'links', targetPath: env.target('old.xlsx') });
  const importLinks = async (filePath) => {
    const prepared = await env.service.prepareLinkImport({ filePath });
    assert.equal(prepared.status, 'success', prepared.message);
    assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
  };
  // 删掉末尾的 0002（a2），同一天再制一批：b1 复用 0002。
  await importLinks(await editLinkWorkbook(old.filePath, env.target('without-2.xlsx'), (sheet) => sheet.spliceRows(3, 1)));
  const second = await env.service.prepareImport({ filePaths: [env.csv('PS-100002.csv', [csvLine(1, 'b1', '160')])] });
  env.service.commitImport({ importToken: second.importToken });
  runPending(env, '80');
  const rawIdOf = (statementNumber) => env.db.prepare('SELECT id FROM amazon_inbounds_raw_rows WHERE statement_number = ?').get(statementNumber).id;
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber]), [['0001', 'ST-a1'], ['0002', 'ST-b1']]);

  // 把最早导出的旧表（0001 = a1、0002 = a2，没有 b1）导回来。
  await importLinks(old.filePath);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.rawRowId]),
    [['0001', 'ST-a1', rawIdOf('ST-a1')], ['0002', 'ST-a2', rawIdOf('ST-a2')]]
  );
  // PS-100001.csv 重新制单：两行都沿用，不新增；删除 PS-100002.csv 不会带走 a2 的行。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '80')])] });
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([remake.kind, preflight.keptRows, preflight.newRows], ['remake', 2, 0]);
  const listed = env.service.listRawFiles();
  const removed = env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'PS-100002.csv').id, expectedRevision: listed.revision });
  assert.deepEqual([removed.status, removed.deletedLinkRows], ['success', 0]);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => row.batchNo), ['0001', '0002']);
});

test('同一行更正过两次、序号又被复用之后，把中间那一版关联表导回来：恢复的行挂回自己的原始行，重新制单不会多出一笔', async (t) => {
  const env = setup(t);
  const first = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '100')])] });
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
  // 0002（a2）的金额先更正为 90，导出这一版；再更正为 80；最后从关联表删掉这一行。
  await importLinks(await editLinkWorkbook(await exportLinks('v100.xlsx'), env.target('to-90.xlsx'), setSecond(90, 1.13)));
  const middle = await exportLinks('middle.xlsx');
  await importLinks(await editLinkWorkbook(middle, env.target('to-80.xlsx'), setSecond(80, 1)));
  await importLinks(await editLinkWorkbook(await exportLinks('v80.xlsx'), env.target('without-2.xlsx'), (sheet) => sheet.spliceRows(3, 1)));
  // 再制一批：b1 复用 0002。
  const second = await env.service.prepareImport({ filePaths: [env.csv('PS-100002.csv', [csvLine(1, 'b1', '160')])] });
  env.service.commitImport({ importToken: second.importToken });
  runPending(env, '80');
  const rawOf = (statementNumber) => env.db.prepare('SELECT id, file_id AS fileId FROM amazon_inbounds_raw_rows WHERE statement_number = ?').get(statementNumber);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.rawRowId]),
    [['0001', 'ST-a1', rawOf('ST-a1').id], ['0002', 'ST-b1', rawOf('ST-b1').id]]
  );
  // a2 已经不在关联表里；它在关联表里留过 100、90、80 三份写法。
  assert.deepEqual(repo.listDetachedRawRows(env.db).map((row) => row.statementNumber), ['ST-a2']);
  assert.deepEqual(
    repo.listFormerLinkWritings(env.db).map((row) => [row.rawRowId, row.payableInr]),
    ['100', '90', '80'].map((payableInr) => [rawOf('ST-a2').id, payableInr])
  );

  // 把金额还是 90 的那一版原样导回来：0002 换回 a2，来源是 a2 自己的原始行，不是现在占着这个号的 b1。
  const summary = await importLinks(middle);
  assert.deepEqual([summary.added, summary.modified, summary.removed, summary.unchanged], [0, 1, 0, 1]);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.payableInr, row.rawRowId, row.rawFileId]),
    [['0001', 'ST-a1', '1000.5', rawOf('ST-a1').id, rawOf('ST-a1').fileId], ['0002', 'ST-a2', '90', rawOf('ST-a2').id, rawOf('ST-a2').fileId]]
  );

  // PS-100001.csv 重新制单：两行都沿用原来的 Batch #，不新增；a2 在关联表里仍然只有一行。
  const remake = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '100')])] });
  const preflight = env.service.preflightRun({ remakeToken: remake.remakeToken });
  assert.deepEqual([remake.kind, preflight.keptRows, preflight.newRows], ['remake', 2, 0]);
  const rerun = env.service.run({ fxRate: '80', expectedRevision: preflight.revision, remakeToken: remake.remakeToken });
  assert.equal(rerun.status, 'success', rerun.message);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber]), [['0001', 'ST-a1'], ['0002', 'ST-a2']]);
  // 被旧文件顶掉的 b1 没有丢：它成了已脱离的原始行，再导入 PS-100002.csv 是重新制单，给它补一个新号。
  const again = await env.service.prepareImport({ filePaths: [env.csv('PS-100002.csv', [csvLine(1, 'b1', '160')])] });
  const afterwards = env.service.preflightRun({ remakeToken: again.remakeToken });
  assert.deepEqual([again.kind, afterwards.keptRows, afterwards.newRows], ['remake', 0, 1]);
});

test('被删的行先重新制单拿到新号、再把它更正前的那一版关联表导回来：来源跟着内容走，同一笔不会既在旧号又在新号上', async (t) => {
  const env = setup(t);
  const first = await env.service.prepareImport({ filePaths: [env.csv('PS-100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2', '100')])] });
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
  // 0002（a2）的金额更正为 90，导出这一版，然后从关联表删掉这一行。
  await importLinks(await editLinkWorkbook(await exportLinks('v100.xlsx'), env.target('to-90.xlsx'), (sheet) => {
    sheet.getRow(3).getCell(6).value = 90;
    sheet.getRow(3).getCell(11).value = 1.13;
  }));
  const middle = await exportLinks('middle.xlsx');
  await importLinks(await editLinkWorkbook(middle, env.target('without-2.xlsx'), (sheet) => sheet.spliceRows(3, 1)));
  // b1 制单复用 0002；随后 PS-100001.csv 重新制单，a2 拿到 0003（金额是原始表里的 100）。
  const second = await env.service.prepareImport({ filePaths: [env.csv('PS-100002.csv', [csvLine(1, 'b1', '160')])] });
  env.service.commitImport({ importToken: second.importToken });
  runPending(env, '80');
  assert.deepEqual(await remake('PS-100001.csv', linesA), [1, 1]);
  const rawOf = (statementNumber) => env.db.prepare('SELECT id FROM amazon_inbounds_raw_rows WHERE statement_number = ?').get(statementNumber).id;
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.payableInr, row.rawRowId]),
    [['0001', 'ST-a1', '1000.5', rawOf('ST-a1')], ['0002', 'ST-b1', '160', rawOf('ST-b1')], ['0003', 'ST-a2', '100', rawOf('ST-a2')]]
  );

  // 导回金额还是 90 的那一版（0001 = a1、0002 = a2，没有 0003）：0002 的来源是 a2，不是现在占着这个号的 b1。
  const summary = await importLinks(middle);
  assert.deepEqual([summary.added, summary.modified, summary.removed, summary.unchanged], [0, 1, 1, 1]);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.payableInr, row.rawRowId]),
    [['0001', 'ST-a1', '1000.5', rawOf('ST-a1')], ['0002', 'ST-a2', '90', rawOf('ST-a2')]]
  );
  // PS-100001.csv 再重新制单：两行都沿用，a2 仍然只有一行。b1 成了已脱离的原始行，重新制单时补一个新号。
  assert.deepEqual(await remake('PS-100001.csv', linesA), [2, 0]);
  assert.deepEqual(repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber]), [['0001', 'ST-a1'], ['0002', 'ST-a2']]);
  assert.deepEqual(await remake('PS-100002.csv', [csvLine(1, 'b1', '160')]), [0, 1]);
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.batchNo, row.statementNumber, row.rawRowId]),
    [['0001', 'ST-a1', rawOf('ST-a1')], ['0002', 'ST-a2', rawOf('ST-a2')], ['0003', 'ST-b1', rawOf('ST-b1')]]
  );
});

test('文本里字面的 _xHHHH_、回车和制表符：另存为、导出关联表、导出结果表之后读回来一字不差', async (t) => {
  const env = setup(t);
  const store = '多行\r\n店铺_x000D_\t尾';
  const filePath = path.join(env.dir, 'PS_x0041_100001.csv');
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
  assert.deepEqual([stored.fileName, stored.storeName, stored.amazonSellerId, stored.statementNumber, stored.approvedBy, stored.ref],
    ['PS_x0041_100001.csv', store, 'SELL_x0041_ER', 'ST_x005F_1', 'Tester_X0042_', '202609100001-100001']);

  // 原始表另存为：再导入还是同一批数据；文字写法的序号原样写回。
  const fileId = env.service.listRawFiles().rows[0].id;
  const saved = await env.service.saveRawFile({ fileId, targetPath: env.target('saved-100001.xlsx') });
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
  assert.deepEqual([firstPage.total, firstPage.rows.map((row) => row[12].slice(8, 12)), secondPage.rows.map((row) => row[12].slice(8, 12))], [3, ['0001', '0002'], ['0003']]);
  assert.equal(scans, 1);
  // 同一个词换到结果表：显示的列不同，重新查。
  assert.equal(env.service.listResults({ query: 'seller' }).total, 3);
  assert.equal(scans, 2);
  // 数据变了：命中结果作废。
  const listed = env.service.listRawFiles();
  env.service.deleteRawFile({ fileId: listed.rows.find((row) => row.fileName === 'PS-100002.xlsx').id, expectedRevision: listed.revision });
  assert.deepEqual(env.service.listResults({ query: 'seller' }).rows.map((row) => row[0]), ['20260910-0001', '20260910-0002']);
  assert.equal(scans, 3);
});

test('按导入日期导出原始表：合计行数超过单个原始表的上限时不出文件，提示选日期或单个另存为', async (t) => {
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
  const refused = env.service.resolveDataExport({ section: 'raw', date: '2026-09-10' });
  assert.equal(refused.status, 'failed');
  assert.equal(refused.message, `2026-09-10 导入的原始表共 ${half * 2} 行，超过单个原始表 ${MAX_DATA_ROWS} 行的上限，导出的文件将无法再导入`);
  assert.deepEqual(refused.detailLines, ['请在列表里对单个文件点【另存为】']);
  const all = env.service.resolveDataExport({ section: 'raw', date: '' });
  assert.match(all.message, new RegExp(`^全部原始表共 ${half * 2} 行，超过单个原始表 ${MAX_DATA_ROWS} 行的上限`));
  assert.deepEqual(all.detailLines, ['请选择导入日期后再导出，或在列表里对单个文件点【另存为】']);
  const exported = await env.service.exportData({ section: 'raw', date: '2026-09-10', targetPath: env.target('raw.xlsx') });
  assert.equal(exported.status, 'failed');
  assert.equal(fs.existsSync(env.target('raw.xlsx')), false);
  assert.equal(detailReads, 0);
});

test('弹另存为之前只查行数；原始表【查看】只取前 2000 行，另存为仍是整份', async (t) => {
  const env = setup(t);
  const { RAW_PREVIEW_MAX_ROWS } = require('../../../src/backend/amazon-inbounds/definitions');
  const total = RAW_PREVIEW_MAX_ROWS + 5;
  const prepared = await env.service.prepareImport({
    filePaths: [env.csv('PS-100008.csv', Array.from({ length: total }, (_item, index) => csvLine(index + 1, `m${index}`)))]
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
  assert.equal(env.service.resolveDataExport({ section: 'links', date: '2026-09-10' }).rowCount, total);
  assert.equal(env.service.resolveDataExport({ section: 'results' }).rowCount, total);
  assert.equal(env.service.resolveDataExport({ section: 'results', date: '2026-09-10' }).rowCount, total);
  assert.equal(env.service.resolveDataExport({ section: 'raw', date: '2026-09-10' }).rowCount, total);
  assert.equal(env.service.resolveRawFileSave({ fileId }).defaultFileName, 'PS-100008.xlsx');
  assert.equal(reads, 0);

  const saved = await env.service.saveRawFile({ fileId, targetPath: env.target('many.xlsx') });
  assert.deepEqual([saved.status, saved.rowCount], ['success', total]);
  assert.equal((await readSheet(saved.filePath)).rowCount, total + 1);
  const ranged = await env.service.exportData({ section: 'raw', date: '2026-09-10', targetPath: env.target('range.xlsx') });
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
  repo.insertRawFiles(env.db, { files: [{ fileName: 'PS-100011.csv', rows: rows(1000000, 2) }], importedAt: '2026-09-10 09:00:00' });
  repo.insertRawFiles(env.db, { files: [{ fileName: 'PS-100012.csv', rows: rows(2000000, 2) }], importedAt: '2026-09-11 09:00:00' });
  runPending(env, '80');
  const oneDay = { section: 'raw', date: '2026-09-10' };
  const allDays = { section: 'raw', date: '' };

  // 默认上限（读取端的 20 MB / 200 MB）下都能导出；量出两种范围的文件大小。
  const one = await env.service.exportData({ ...oneDay, targetPath: env.target('one.xlsx') });
  const two = await env.service.exportData({ ...allDays, targetPath: env.target('two.xlsx') });
  assert.deepEqual([one.status, two.status], ['success', 'success']);
  const [oneSize, twoSize] = [fs.statSync(one.filePath).size, fs.statSync(two.filePath).size];
  assert.ok(twoSize > oneSize + 2000, `${oneSize} / ${twoSize}`);

  // 上限换成介于两者之间的值：一天的照常导出，全部合并的不保存。
  const limited = createAmazonInboundsService({
    store: env.store, importLimits: { rawFileBytes: Math.floor((oneSize + twoSize) / 2), linkFileBytes: 1000 }
  });
  assert.equal((await limited.exportData({ ...oneDay, targetPath: env.target('one-limited.xlsx') })).status, 'success');
  const both = await limited.exportData({ ...allDays, targetPath: env.target('both.xlsx') });
  assert.equal(both.status, 'failed');
  assert.match(both.message, /^生成的原始表全量有 [\d.]+ MB，超过导入时 [\d.]+ MB 的上限，导出的文件将无法再导入，未保存$/);
  assert.deepEqual(both.detailLines, ['请选择导入日期后再导出，或在列表里对单个文件点【另存为】']);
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
  const rawDay = { section: 'raw', date: '2026-09-10' };
  const raw = await env.service.exportData({ ...rawDay, targetPath: env.target('raw.xlsx') });
  const links = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  assert.deepEqual([raw.status, links.status], ['success', 'success']);
  const [rawUnits, linkUnits] = [await readerUnits(raw.filePath), await readerUnits(links.filePath)];
  assert.ok(rawUnits > 100 && linkUnits > 100, `${rawUnits} / ${linkUnits}`);
  const withLimits = (importLimits) => createAmazonInboundsService({ store: env.store, importLimits });

  // 上限正好等于读取端数出来的总量：能导出；少 1 就不出文件。
  const exact = withLimits({ rawContentUnits: rawUnits, linkContentUnits: linkUnits });
  assert.equal((await exact.exportData({ ...rawDay, targetPath: env.target('raw-exact.xlsx') })).status, 'success');
  assert.equal((await exact.exportData({ section: 'links', targetPath: env.target('links-exact.xlsx') })).status, 'success');
  const tight = withLimits({ rawContentUnits: rawUnits - 1, linkContentUnits: linkUnits - 1 });
  const rawTooLarge = await tight.exportData({ ...rawDay, targetPath: env.target('raw-tight.xlsx') });
  assert.equal(rawTooLarge.status, 'failed');
  assert.match(rawTooLarge.message, /^生成的原始表（2026-09-10）内容过多（单元格内容合计超过导入时 [\d.]+ MB 的上限），导出的文件将无法再导入，未保存$/);
  assert.deepEqual(rawTooLarge.detailLines, ['请在列表里对单个文件点【另存为】']);
  const linksTooLarge = await tight.exportData({ section: 'links', targetPath: env.target('links-tight.xlsx') });
  assert.equal(linksTooLarge.status, 'failed');
  assert.match(linksTooLarge.message, /^生成的关联表全量内容过多（单元格内容合计超过导入时 [\d.]+ MB 的上限）/);
  // 结果表不用再导入，不受限；单个文件另存为同样受限。
  assert.equal((await tight.exportData({ section: 'results', targetPath: env.target('results.xlsx') })).status, 'success');
  const one = await withLimits({ rawContentUnits: 10 }).saveRawFile({ fileId: env.service.listRawFiles().rows[0].id, targetPath: env.target('one.xlsx') });
  assert.equal(one.status, 'failed');
  assert.match(one.message, /^生成的原始表内容过多/);
  assert.deepEqual(
    fs.readdirSync(env.dir).filter((name) => !name.startsWith('PS-')).sort(),
    ['links-exact.xlsx', 'links.xlsx', 'raw-exact.xlsx', 'raw.xlsx', 'results.xlsx']
  );
});

test('文件名以空格开头的原始表：关联表导出后原样回导没有变化，不会算成改过 File Name', async (t) => {
  const env = setup(t);
  const prepared = await env.service.prepareImport({ filePaths: [env.csv(' PS 100001.csv', [csvLine(1, 'a1'), csvLine(2, 'a2')])] });
  assert.equal(prepared.status, 'success', prepared.message);
  assert.equal(env.service.commitImport({ importToken: prepared.importToken }).status, 'success');
  runPending(env, '80');
  assert.deepEqual(
    repo.listAllLinkRows(env.db).map((row) => [row.fileName, row.ref]),
    [[' PS 100001.csv', '202609100001-100001'], [' PS 100001.csv', '202609100002-100001']]
  );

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
  const prepared = await env.service.prepareImport({ filePaths: [env.csv('PS-100007.csv', [csvLine(1, 'big', '900000000000000')])] });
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
  assert.deepEqual([resolved.status, resolved.rowCount, resolved.defaultFileName], ['success', 3, 'Amazon Inbounds单结果表_20260910_0001-0003.xlsx']);
  assert.equal(reads, 0);
  const exported = await env.service.exportResult({ targetPath: env.target('result.xlsx') });
  assert.deepEqual([exported.status, exported.rowCount, reads], ['success', 3, 1]);
});

test('写出器不写读回来会变的文本：三种工作簿都拒绝，报错只说位置', async () => {
  const { buildLinkWorkbook, buildRawWorkbook, buildResultWorkbook } = require('../../../src/main-process/amazon-inbounds/workbook-writer');
  const tricky = 'REF_x0041\rX';
  const linkRow = {
    fileName: 'PS-100001.csv', storeName: 'S', amazonSellerId: tricky, statementNumber: 'ST', shipmentNumber: 'SH', payableInr: '100',
    approvedBy: 'T', approvedOn: '2026-09-05T05:32:00', batchDate: '20260910', batchNo: '0001', fxRate: '80', usd: '1.25',
    sellerId: tricky, ref: '202609100001-100001'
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
  const expired = await prepare('PS-100001.csv', 'a1');
  assert.ok(expired.importToken);
  assert.deepEqual(timers.map((timer) => [timer.ms, timer.unrefed]), [[30 * 60 * 1000, true]]);
  timers[0].fn();
  assert.equal(service.commitImport({ importToken: expired.importToken }).status, 'failed');

  // 提交、放弃：撤掉各自的定时器
  const committed = await prepare('PS-100002.csv', 'b1');
  assert.equal(service.commitImport({ importToken: committed.importToken }).status, 'success');
  const discarded = await prepare('PS-100003.csv', 'c1');
  assert.equal(service.discardImport(discarded.importToken).status, 'success');
  assert.deepEqual(cleared, [timers[1], timers[2]]);
});

// v3.2.32 release 审查：回导把本次运行的行改到另一天、或删掉边界行后，主面板导出的默认文件名按行现在的 payment_id 起止算，
//   与写进文件的 payment_id 一致，不沿用运行记录里存的旧起止。
test('回导改了本次运行的行的日期或删掉边界行后，导出默认文件名与文件里的 payment_id 一致', async (t) => {
  const env = setup(t);
  await importThree(env);
  runPending(env, '80');
  assert.equal(env.service.resolveResultExport().defaultFileName, 'Amazon Inbounds单结果表_20260910_0001-0003.xlsx');

  // 整表回导：0001 的 Ref 改到 9 月 11 日（业务列不变，来源与运行批次跟着内容走），删掉 0003。
  const exported = await env.service.exportData({ section: 'links', targetPath: env.target('links.xlsx') });
  const edited = await editLinkWorkbook(exported.filePath, env.target('links-redated.xlsx'), (sheet) => {
    const ref = String(sheet.getRow(2).getCell(13).value);
    sheet.getRow(2).getCell(13).value = `20260911${ref.slice(8)}`;
    sheet.spliceRows(4, 1);
  });
  const prepared = await env.service.prepareLinkImport({ filePath: edited });
  assert.equal(prepared.status, 'success', prepared.message);
  assert.equal(env.service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');

  const target = env.service.resolveResultExport();
  assert.deepEqual([target.rowCount, target.defaultFileName], [2, 'Amazon Inbounds单结果表_20260910-0002_20260911-0001.xlsx']);
  const result = await env.service.exportResult({ targetPath: env.target('result-after.xlsx') });
  assert.deepEqual(sheetRows(await readSheet(result.filePath)).map((row) => row[0]).sort(), ['20260910-0002', '20260911-0001']);
});
