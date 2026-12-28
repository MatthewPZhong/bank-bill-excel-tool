// Amazon Inbounds单管理 集成验证（真实 AppDatabase 完整启动迁移 + 真实 csv / xlsx 读写）
//   覆盖：首次启动建表且迁移可重复执行；csv 与 xlsx 一次多选导入、表头不符或文件名不以 6 位数字结尾时整批拒绝、重启后待制单仍在；
//         置入汇率制单后导出文件回读与关联表逐行一致（行数与金额守恒），Ref = 制单日期 + 当天序号 + "-" + 文件名后 6 位；
//         当天序号每天从 0001 起，关联表的 Batch # 列为文件后 6 位（v3.2.33），导出只含本批、新旧混合阻断；
//         跨天重新制单沿用原制单日期、当天序号与 Ref（payment_id 不变），只改汇率 / USD 并留痕；
//         关联表导出 → 修改 → 回导后结果表同步、重启后保持；按日期回导只替换这一天，文件里有别的日期、或抄进别的日期现有的行时整份拒绝；
//         数据管理按日期查看与导出三栏、日期清空为全量；原始表按导入日期导出与另存为可再次被识别；
//         删除原始表连同关联表行一起删除；重启后【导出文件】不可用；数据管理【删除】按日期与查询条件整批删除并留痕；
//         同一行更正过两次、当天序号被复用之后导回中间那一版关联表，恢复的行挂回自己的原始行；
//         v3.2.31 及之前的关联表（6 位 Batch #、8 位 Ref）升级时先备份，原行原样保留、按 Ref 的日期归日。
//
// 原始表、关联表、制单记录存主库 amazon_inbounds_* 表，结果表由关联表派生不单独存；全部数据为临时合成数据。
// 用法：node scripts/integration/amazon-inbounds-pipeline.js

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { AppDatabase } = require('../../src/backend/database');
const repo = require('../../src/backend/database/amazon-inbounds-repository');
const { LINK_HEADERS, RAW_HEADERS, RESULT_HEADERS } = require('../../src/backend/amazon-inbounds/definitions');
const { parseRawFile } = require('../../src/backend/amazon-inbounds/table-reader');
const { createAmazonInboundsService } = require('../../src/main-process/amazon-inbounds/service');

const TABLES = [
  'amazon_inbounds_link_history',
  'amazon_inbounds_link_rows',
  'amazon_inbounds_raw_files',
  'amazon_inbounds_raw_rows',
  'amazon_inbounds_runs',
  'amazon_inbounds_state'
];

// v3.2.31 的关联表结构（Batch # 全局唯一的 6 位数字，Ref 为 8 位制单日期），用来造升级前的库。
const LEGACY_LINK_TABLE_SQL = `
  CREATE TABLE amazon_inbounds_link_rows_v3231 (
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
`;
const LEGACY_COPY_COLUMNS = 'id, file_name, store_name, amazon_seller_id, statement_number, shipment_number, payable_inr, '
  + 'approved_by, approved_on, fx_rate, usd, seller_id, raw_row_id, raw_file_id, run_id, updated_at';
const LEGACY_INDEX_SQL = `
  CREATE UNIQUE INDEX idx_amazon_inbounds_link_rows_raw_row
    ON amazon_inbounds_link_rows(raw_row_id) WHERE raw_row_id IS NOT NULL;
  CREATE INDEX idx_amazon_inbounds_link_rows_raw_file ON amazon_inbounds_link_rows(raw_file_id);
  CREATE INDEX idx_amazon_inbounds_link_rows_run ON amazon_inbounds_link_rows(run_id);
`;

const csvLine = (seq, key, inr, when = 'Sep  5 2026  5:32AM') => `${seq},合成店铺,SELLER-${key},ST-${key},SH-${key},${inr},Tester,${when}`;
const xlsxRow = (seq, key, inr) => [seq, '合成店铺', `SELLER-${key}`, `ST-${key}`, `SH-${key}`, inr, 'Tester', 'Sep  6 2026 11:05PM'];
const cents = (value) => Math.round(Number(value) * 100);
// 关联表行的 payment_id（制单日期-当天序号）。
const paymentId = (row) => `${row.batchDate}-${row.batchNo}`;
const firstColumn = (result) => result.rows.map((row) => row[0]);

async function readRows(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.worksheets[0];
  const rows = [];
  sheet.eachRow({ includeEmpty: false }, (row) => rows.push(row.values.slice(1)));
  return { name: sheet.name, header: rows[0], rows: rows.slice(1) };
}

async function run() {
  console.log('==== Amazon Inbounds单管理 导入、制单、导出与数据管理 集成验证 ====');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'amazon-inbounds-pipeline-'));
  const userData = path.join(temporary, 'userData');
  const files = path.join(temporary, 'files');
  const outputs = path.join(temporary, 'outputs');
  for (const directory of [userData, files, outputs]) fs.mkdirSync(directory, { recursive: true });
  const dbPath = path.join(userData, 'tool-data.sqlite');

  let clock = new Date(2026, 8, 10, 9, 0, 0);
  const logs = [];
  let database = new AppDatabase(dbPath);
  database.init();
  const createService = () => createAmazonInboundsService({ store: database, log: (entry) => logs.push(entry), now: () => clock });
  let service = createService();
  // 关闭软件再打开：数据库重新走启动迁移，服务内存（预检令牌、最近一次制单）清空。
  const restart = () => {
    database.close();
    database = new AppDatabase(dbPath);
    database.init();
    service = createService();
  };
  const csv = (name, lines, headers = RAW_HEADERS) => {
    const filePath = path.join(files, name);
    fs.writeFileSync(filePath, `﻿${[headers.join(','), ...lines].join('\r\n')}\r\n`, 'utf8');
    return filePath;
  };
  const xlsx = (name, rows) => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[0, ...RAW_HEADERS.slice(1)], ...rows]), 'Sheet1');
    const filePath = path.join(files, name);
    XLSX.writeFile(workbook, filePath);
    return filePath;
  };
  const output = (name) => path.join(outputs, name);
  const links = () => repo.listAllLinkRows(database.db);
  const makeOrder = (fxRate, payload = {}) => {
    const preflight = service.preflightRun(payload);
    assert.equal(preflight.status, 'success', preflight.message);
    const result = service.run({ fxRate, expectedRevision: preflight.revision, ...payload });
    assert.equal(result.status, 'success', result.message);
    return { preflight, result };
  };

  // PS-100001.csv：整除、需要舍入、恰好半分（0.4175 ÷ 83.5 = 0.005 → 0.01）。PS-100002.xlsx：负数。
  //   文件名去掉扩展名后的最后 6 位是 Ref 的后缀。
  const fileA = csv('PS-100001.csv', [csvLine(1, 'a1', '8350'), csvLine(2, 'a2', '1000.5'), csvLine(3, 'a3', '0.4175')]);
  const fileB = xlsx('PS-100002.xlsx', [xlsxRow(1, 'b1', -167)]);
  const results = [];

  const cases = [
    ['首次启动六张表建好、关联表带制单日期，迁移重复执行不报错；空库今天的下一个序号是 0001，【导出文件】不可用', async () => {
      const listTables = () => database.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'amazon_inbounds_%' ORDER BY name").all()
        .map((row) => row.name);
      assert.deepEqual(listTables(), TABLES);
      assert.ok(database.db.prepare("SELECT 1 FROM pragma_table_info('amazon_inbounds_link_rows') WHERE name = 'batch_date'").get());
      assert.equal(database.ensureAmazonInboundsSupport().status, 'skipped', '新库已是新结构，不重建关联表');
      restart();
      assert.deepEqual(listTables(), TABLES);
      const state = service.getState();
      assert.deepEqual(
        [state.rawFileCount, state.pendingRowCount, state.linkRowCount, state.nextBatchNo, state.canExport],
        [0, 0, 0, '0001', false]
      );
      assert.equal(service.resolveResultExport().status, 'failed');
    }],
    ['csv 与 xlsx 一次多选导入：有一个文件表头不符、或文件名不以 6 位数字结尾时整批不入库；校验通过后入库为待制单，重启后仍在', async () => {
      const wrongHeaders = RAW_HEADERS.map((header) => (header === 'StatementNumber' ? 'Statement No' : header));
      const rejected = await service.prepareImport({ filePaths: [fileA, csv('PS-100009.csv', [csvLine(1, 'x1', '1')], wrongHeaders)] });
      assert.equal(rejected.status, 'failed');
      assert.ok([rejected.message, ...rejected.detailLines].some((line) => line.includes('PS-100009.csv')), rejected.message);
      const badName = await service.prepareImport({ filePaths: [fileA, csv('PS-A.csv', [csvLine(1, 'x2', '1')])] });
      assert.equal(badName.status, 'failed');
      const badNameText = [badName.message, ...badName.detailLines].join('\n');
      assert.ok(badNameText.includes('PS-A.csv') && badNameText.includes('6 位数字'), badNameText);
      assert.equal(service.getState().rawFileCount, 0, '任何文件不合格时都不入库');
      assert.equal((await service.prepareImport({ filePaths: [path.join(files, 'PS-100001.txt')] })).status, 'failed', '只支持 csv 与 xlsx');

      const prepared = await service.prepareImport({ filePaths: [fileA, fileB] });
      assert.equal(prepared.status, 'success', prepared.message);
      assert.deepEqual([prepared.kind, prepared.fileCount, prepared.rowCount], ['new', 2, 4]);
      assert.equal(service.getState().rawFileCount, 0, '预检只读');
      const committed = service.commitImport({ importToken: prepared.importToken });
      assert.deepEqual([committed.status, committed.fileCount, committed.rowCount], ['success', 2, 4]);

      restart();
      const state = service.getState();
      assert.deepEqual([state.pendingFileCount, state.pendingRowCount, state.linkRowCount], [2, 4, 0]);
      assert.deepEqual(service.listRawFiles().rows.map((row) => [row.fileName, row.rowCount, row.statusText]).sort(),
        [['PS-100001.csv', 3, '待制单'], ['PS-100002.xlsx', 1, '待制单']]);
      // 同样的文件再导一次：已入库但还没制单，只提示，不产生重复数据。
      const again = await service.prepareImport({ filePaths: [fileA, fileB] });
      assert.deepEqual([again.status, again.kind, again.pendingRows], ['success', 'existing-pending', 4]);
      assert.equal(service.getState().pendingRowCount, 4);
    }],
    ['置入汇率制单：逐行编当天序号，Ref 带上文件名后 6 位，Batch # 列就是这 6 位，USD 四舍五入到分；导出文件回读与关联表逐行一致，行数与金额守恒', async () => {
      const { preflight, result } = makeOrder('83.5');
      assert.deepEqual(
        [preflight.kind, preflight.rowCount, preflight.batchDate, preflight.batchFrom, preflight.batchTo],
        ['run', 4, '20260910', '0001', '0004']
      );
      assert.deepEqual(
        [result.run.ref, result.run.batchFrom, result.run.batchTo, result.run.insertedRows, result.run.updatedRows],
        ['20260910', '20260910-0001', '20260910-0004', 4, 0]
      );
      assert.deepEqual(
        links().map((row) => [row.batchDate, row.batchNo, row.fileName, row.payableInr, row.fxRate, row.usd, row.sellerId, row.ref]),
        [
          ['20260910', '0001', 'PS-100001.csv', '8350', '83.5', '100', 'SELLER-a1', '202609100001-100001'],
          ['20260910', '0002', 'PS-100001.csv', '1000.5', '83.5', '11.98', 'SELLER-a2', '202609100002-100001'],
          ['20260910', '0003', 'PS-100001.csv', '0.4175', '83.5', '0.01', 'SELLER-a3', '202609100003-100001'],
          ['20260910', '0004', 'PS-100002.xlsx', '-167', '83.5', '-2', 'SELLER-b1', '202609100004-100002']
        ]
      );
      assert.deepEqual(
        service.listLinks({ date: '' }).rows.map((row) => [row[0], row[8], row[12]]),
        links().map((row) => [row.fileName, row.ref.slice(-6), row.ref]),
        'Batch # 列 = 文件后 6 位，同一个文件的行相同'
      );
      assert.deepEqual(service.listRawFiles().rows.map((row) => row.statusText), ['已制单', '已制单']);
      assert.equal(service.getState().nextBatchNo, '0005');

      const target = service.resolveResultExport();
      assert.equal(target.defaultFileName, 'Amazon Inbounds单结果表_20260910_0001-0004.xlsx');
      const exported = await service.exportResult({ targetPath: output(target.defaultFileName) });
      assert.deepEqual([exported.status, exported.rowCount], ['success', 4]);
      const sheet = await readRows(exported.filePath);
      assert.equal(sheet.name, 'Sheet1');
      assert.deepEqual(sheet.header, [...RESULT_HEADERS]);
      assert.deepEqual(sheet.rows, links().map((row) => [paymentId(row), row.sellerId, Number(row.usd), 'USD']));
      assert.equal(sheet.rows.reduce((sum, row) => sum + cents(row[2]), 0), 10999, '导出金额合计 = 关联表 USD 合计');
      assert.equal(fs.readdirSync(outputs).some((name) => name.endsWith('.tmp')), false, '不留下临时文件');
    }],
    ['第二天：新旧数据混在一起的文件被整体阻断；纯新文件的序号从 0001 重新编，【导出文件】只含本批', async () => {
      const mixed = await service.prepareImport({ filePaths: [csv('PS-100010.csv', [csvLine(1, 'a1', '8350'), csvLine(2, 'c9', '10')])] });
      assert.deepEqual([mixed.status, mixed.code], ['failed', 'mixed']);
      assert.ok(mixed.detailLines.some((line) => line.includes('PS-100010.csv')), mixed.detailLines.join('\n'));
      const duplicated = await service.prepareImport({ filePaths: [csv('PS-100011.csv', [csvLine(1, 'd1', '5'), csvLine(2, 'd1', '5')])] });
      assert.deepEqual([duplicated.status, duplicated.code], ['failed', 'batch-duplicate']);
      assert.deepEqual([service.getState().rawFileCount, service.getState().linkRowCount], [2, 4]);

      clock = new Date(2026, 8, 11, 10, 30, 0);
      assert.equal(service.getState().nextBatchNo, '0001', '换了一天，序号重新开始');
      const prepared = await service.prepareImport({ filePaths: [csv('PS-100003.csv', [csvLine(1, 'c1', '840')])] });
      const committed = service.commitImport({ importToken: prepared.importToken });
      assert.equal(committed.status, 'success', committed.message);
      assert.equal(committed.state.canExport, false, '导入新文件后【导出文件】置灰，避免把上一批当成新一批导出');
      assert.equal(service.resolveResultExport().status, 'failed');

      const { preflight, result } = makeOrder('84');
      assert.deepEqual(
        [preflight.batchDate, preflight.batchFrom, preflight.batchTo, result.run.ref, result.run.batchFrom],
        ['20260911', '0001', '0001', '20260911', '20260911-0001']
      );
      const exported = await service.exportResult({ targetPath: output('second.xlsx') });
      assert.deepEqual((await readRows(exported.filePath)).rows, [['20260911-0001', 'SELLER-c1', 10, 'USD']]);
      assert.equal(links().length, 5);
      assert.deepEqual([links()[4].batchNo, links()[4].ref], ['0001', '202609110001-100003']);
      assert.equal(links()[0].fxRate, '83.5', '第二批不改动第一批的行');
    }],
    ['隔天重新制单：沿用原来的制单日期、当天序号与 Ref（payment_id 不变），只覆盖 FX Rate、USD，其余行不动，原值留痕', async () => {
      const before = links();
      clock = new Date(2026, 8, 12, 8, 0, 0);
      const prepared = await service.prepareImport({ filePaths: [fileA] });
      assert.deepEqual([prepared.status, prepared.kind, prepared.rowCount], ['success', 'remake', 3]);
      const { preflight, result } = makeOrder('80', { remakeToken: prepared.remakeToken });
      assert.deepEqual([preflight.kind, preflight.keptRows, preflight.newRows], ['remake', 3, 0]);
      assert.deepEqual(
        [result.run.kind, result.run.ref, result.run.batchFrom, result.run.batchTo, result.run.insertedRows, result.run.updatedRows],
        ['remake', '20260912', '20260910-0001', '20260910-0003', 0, 3]
      );

      const after = links();
      assert.equal(after.length, before.length, '重新制单不增减关联表行');
      assert.deepEqual(
        after.map((row) => [row.batchDate, row.batchNo, row.fxRate, row.usd, row.ref]),
        [
          ['20260910', '0001', '80', '104.38', '202609100001-100001'],
          ['20260910', '0002', '80', '12.51', '202609100002-100001'],
          ['20260910', '0003', '80', '0.01', '202609100003-100001'],
          ['20260910', '0004', '83.5', '-2', '202609100004-100002'],
          ['20260911', '0001', '84', '10', '202609110001-100003']
        ]
      );
      const untouched = (row) => [row.id, row.fileName, row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber,
        row.payableInr, row.approvedBy, row.approvedOn, row.batchDate, row.batchNo, row.sellerId, row.ref];
      assert.deepEqual(after.map(untouched), before.map(untouched));
      assert.deepEqual(
        repo.listLinkHistory(database.db).map((item) => [item.operation, item.batchNo, item.snapshot.fxRate, item.snapshot.usd, item.snapshot.ref]).sort(),
        [
          ['remake', '0001', '83.5', '100', '202609100001-100001'],
          ['remake', '0002', '83.5', '11.98', '202609100002-100001'],
          ['remake', '0003', '83.5', '0.01', '202609100003-100001']
        ]
      );
      assert.equal(service.run({ fxRate: '80', remakeToken: prepared.remakeToken }).status, 'failed', '同一次确认不能重复提交');
      assert.equal(service.getState().nextBatchNo, '0001', '重新制单不占用今天的序号');
      assert.equal(service.resolveResultExport().defaultFileName, 'Amazon Inbounds单结果表_20260910_0001-0003.xlsx');
      const exported = await service.exportResult({ targetPath: output('remake.xlsx') });
      assert.deepEqual((await readRows(exported.filePath)).rows.map((row) => row[0]), ['20260910-0001', '20260910-0002', '20260910-0003']);
    }],
    ['日期清空时回导整张关联表：导出后原样回导没有变化；修改、删行、加行后回导，确认页给出行数，确认后结果表同步，重启后保持', async () => {
      const exported = await service.exportData({ section: 'links', targetPath: output('links.xlsx') });
      assert.deepEqual([exported.status, exported.rowCount], ['success', 5]);
      const sheet = await readRows(exported.filePath);
      assert.deepEqual(sheet.header, [...LINK_HEADERS]);
      assert.deepEqual(sheet.rows.map((row) => [row[8], row[12]]).slice(0, 1), [['100001', '202609100001-100001']], 'Batch # 与 Ref 都写成文本');
      const same = await service.prepareLinkImport({ filePath: exported.filePath });
      assert.deepEqual([same.status, same.changed, same.scopeDate, same.summary.unchanged], ['success', false, '', 5]);

      // 20260910-0002 改金额与 USD；删除 20260911-0001；新增 20260912-0020（Batch # 照 v3.2.32 的写法填 Ref 里的 4 位号，也认）。
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(exported.filePath);
      const editable = workbook.worksheets[0];
      editable.getRow(3).getCell(6).value = 1600;
      editable.getRow(3).getCell(11).value = 20;
      editable.spliceRows(6, 1);
      editable.addRow(['manual.xlsx', '合成店铺', 'SELLER-m1', 'ST-m1', 'SH-m1', 400, 'Tester',
        new Date(Date.UTC(2026, 8, 7, 14, 0, 0)), '0020', 80, 5, 'SELLER-m1', '202609120020-123456']);
      const edited = output('links-edited.xlsx');
      await workbook.xlsx.writeFile(edited);

      const prepared = await service.prepareLinkImport({ filePath: edited });
      assert.equal(prepared.status, 'success', prepared.message);
      assert.deepEqual(prepared.summary, { currentRows: 5, incomingRows: 5, added: 1, modified: 1, removed: 1, unchanged: 3, usdMismatch: 0 });
      assert.equal(links().length, 5, '预检只读');
      assert.equal(links()[1].usd, '12.51');
      const committed = service.commitLinkImport({ importToken: prepared.importToken });
      assert.deepEqual([committed.status, committed.added, committed.modified, committed.removed], ['success', 1, 1, 1]);

      const expected = [
        ['20260910-0001', 'SELLER-a1', '104.38', 'USD'],
        ['20260910-0002', 'SELLER-a2', '20.00', 'USD'],
        ['20260910-0003', 'SELLER-a3', '0.01', 'USD'],
        ['20260910-0004', 'SELLER-b1', '-2.00', 'USD'],
        ['20260912-0020', 'SELLER-m1', '5.00', 'USD']
      ];
      assert.deepEqual(service.listResults().rows, expected);
      restart();
      assert.deepEqual(service.listResults().rows, expected);
      assert.equal(service.getState().nextBatchNo, '0021', '今天的下一个号接着回导进来的 0020');
      assert.deepEqual(
        repo.listLinkHistory(database.db).filter((item) => item.operation.startsWith('link-import'))
          .map((item) => [item.operation, item.snapshot.batchDate, item.batchNo, item.snapshot.usd]).sort(),
        [['link-import-delete', '20260911', '0001', '10'], ['link-import-update', '20260910', '0002', '12.51']]
      );
    }],
    ['选了日期时回导只比对、替换这一天的行，其他日期不动；文件里有别的日期的行、或抄进别的日期现有的行时整份拒绝', async () => {
      const plan = service.resolveDataExport({ section: 'links', date: '2026-09-10' });
      assert.deepEqual([plan.status, plan.rowCount, plan.defaultFileName], ['success', 4, 'Amazon Inbounds单关联表_20260910.xlsx']);
      const exported = await service.exportData({ section: 'links', date: '2026-09-10', targetPath: output('links-0910.xlsx') });
      assert.deepEqual([exported.status, exported.rowCount], ['success', 4]);
      const same = await service.prepareLinkImport({ filePath: exported.filePath, date: '2026-09-10' });
      assert.deepEqual(
        [same.status, same.changed, same.scopeDate, same.summary.currentRows, same.summary.unchanged],
        ['success', false, '2026-09-10', 4, 4]
      );

      // 整张关联表（含 9 月 12 日那一行）按 9 月 10 日导入：整份拒绝，列出那一行。
      const outside = await service.prepareLinkImport({ filePath: output('links-edited.xlsx'), date: '2026-09-10' });
      assert.deepEqual([outside.status, outside.code], ['failed', 'outside-date']);
      assert.ok(outside.detailLines.some((line) => line.includes('202609120020-123456')), outside.detailLines.join('\n'));
      assert.equal((await service.prepareLinkImport({ filePath: exported.filePath, date: '2026-02-30' })).code, 'invalid-date');

      // 这一天的文件里改一行，文件里没有 9 月 12 日的行，但它不会被删。
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(exported.filePath);
      workbook.worksheets[0].getRow(4).getCell(6).value = 1.6;
      workbook.worksheets[0].getRow(4).getCell(11).value = 0.02;
      const edited = output('links-0910-edited.xlsx');
      await workbook.xlsx.writeFile(edited);
      const prepared = await service.prepareLinkImport({ filePath: edited, date: '2026-09-10' });
      assert.equal(prepared.status, 'success', prepared.message);
      assert.deepEqual(prepared.summary, { currentRows: 4, incomingRows: 4, added: 0, modified: 1, removed: 0, unchanged: 3, usdMismatch: 0 });
      assert.deepEqual(
        [service.commitLinkImport({ importToken: prepared.importToken }).status, links().length],
        ['success', 5]
      );
      assert.deepEqual(
        links().map((row) => [paymentId(row), row.payableInr, row.usd]),
        [
          ['20260910-0001', '8350', '104.38'],
          ['20260910-0002', '1600', '20'],
          ['20260910-0003', '1.6', '0.02'],
          ['20260910-0004', '-167', '-2'],
          ['20260912-0020', '400', '5']
        ]
      );
      // 同一份文件不选日期导入就是整表替换：9 月 12 日那一行会被删。只预检，不提交。
      const whole = await service.prepareLinkImport({ filePath: edited });
      assert.deepEqual([whole.status, whole.scopeDate, whole.summary.currentRows, whole.summary.removed], ['success', '', 5, 1]);
      service.discardImport(whole.importToken);
      assert.equal(links().length, 5);

      // 按 9 月 12 日导入时把 9 月 10 日的一行抄过来（挪行）：9 月 10 日那一行不会被删，同一笔会出现两次，整份拒绝。
      const day12 = await service.exportData({ section: 'links', date: '2026-09-12', targetPath: output('links-0912.xlsx') });
      const copy = new ExcelJS.Workbook();
      await copy.xlsx.readFile(day12.filePath);
      const b1 = (await readRows(edited)).rows[3].map((value) => (value && typeof value === 'object' && 'result' in value ? value.result : value));
      assert.equal(b1[11], 'SELLER-b1');
      copy.worksheets[0].addRow([...b1.slice(0, 8), '0021', ...b1.slice(9, 12), '202609120021-100002']);
      const copied = output('links-0912-copied.xlsx');
      await copy.xlsx.writeFile(copied);
      const crossDate = await service.prepareLinkImport({ filePath: copied, date: '2026-09-12' });
      assert.deepEqual([crossDate.status, crossDate.code], ['failed', 'cross-date-duplicate']);
      assert.ok(crossDate.detailLines[0].includes('20260910-0004'), crossDate.detailLines.join('\n'));
      assert.equal(links().length, 5);
    }],
    ['数据管理：日期与查询同时生效、日期清空为全量；导出按所选日期，原始表按导入日期；导出与另存为的原始表能再次被识别', async () => {
      assert.deepEqual(service.listLinks({ query: 'SELLER-b1' }).rows.map((row) => [row[8], row[12]]), [['100002', '202609100004-100002']]);
      assert.equal(service.listResults({ query: 'SELLER-b1' }).total, 1);
      assert.deepEqual(firstColumn(service.listResults({ date: '2026-09-10' })),
        ['20260910-0001', '20260910-0002', '20260910-0003', '20260910-0004']);
      assert.deepEqual(firstColumn(service.listResults({ date: '2026-09-12' })), ['20260912-0020']);
      assert.equal(service.listResults({ date: '2026-09-11' }).total, 0, '9 月 11 日那一行已在回导时删掉');
      assert.equal(service.listLinks({ date: '2026-09-12' }).total, 1);
      assert.equal(service.listResults({ date: '2026-09-10', query: 'SELLER-b1' }).total, 1);
      assert.equal(service.listResults({ date: '2026-09-12', query: 'SELLER-b1' }).total, 0, '日期与查询词取交集');
      assert.equal(service.listResults({ date: '2026/09/10' }).code, 'invalid-date');

      const allResults = await service.exportData({ section: 'results', targetPath: output('results-all.xlsx') });
      assert.equal(allResults.rowCount, 5, '日期清空时导出全量，查询词不影响导出');
      assert.equal((await readRows(allResults.filePath)).rows.length, 5);
      assert.equal(service.resolveDataExport({ section: 'results' }).defaultFileName, 'Amazon Inbounds单结果表_全量_20260912.xlsx');
      const oneDay = await service.exportData({ section: 'results', date: '2026-09-12', targetPath: output('results-0912.xlsx') });
      assert.deepEqual((await readRows(oneDay.filePath)).rows, [['20260912-0020', 'SELLER-m1', 5, 'USD']]);
      assert.equal(service.resolveDataExport({ section: 'results', date: '2026-09-12' }).defaultFileName, 'Amazon Inbounds单结果表_20260912.xlsx');
      assert.equal(service.resolveDataExport({ section: 'results', date: '2026-09-11' }).status, 'failed', '那一天没有数据');

      // PS-100001.csv、PS-100002.xlsx 在 9 月 10 日导入，PS-100003.csv 在 9 月 11 日导入（本机时间）。
      assert.deepEqual(service.listRawFiles({ date: '2026-09-11' }).rows.map((row) => row.fileName), ['PS-100003.csv']);
      assert.deepEqual(service.listRawFiles({ date: '2026-09-10' }).rows.map((row) => row.fileName).sort(), ['PS-100001.csv', 'PS-100002.xlsx']);
      const firstDayPlan = service.resolveDataExport({ section: 'raw', date: '2026-09-10' });
      assert.deepEqual([firstDayPlan.rowCount, firstDayPlan.defaultFileName], [4, 'Amazon Inbounds单原始表_20260910.xlsx']);
      const firstDay = await service.exportData({ section: 'raw', date: '2026-09-10', targetPath: output(firstDayPlan.defaultFileName) });
      assert.deepEqual([firstDay.status, firstDay.rowCount], ['success', 4]);
      const reparsed = await parseRawFile(firstDay.filePath, { fileName: firstDayPlan.defaultFileName });
      assert.equal(reparsed.ok, true, reparsed.message);
      assert.equal(reparsed.rows.length, 4);
      const allRaw = service.resolveDataExport({ section: 'raw', date: '' });
      assert.deepEqual([allRaw.rowCount, allRaw.defaultFileName], [5, 'Amazon Inbounds单原始表_全量_20260912.xlsx']);
      assert.equal(service.resolveDataExport({ section: 'raw', date: '2026-09-12' }).status, 'failed', '9 月 12 日没有导入原始表');
      assert.equal(service.resolveDataExport({ section: 'raw', date: '2026-13-01' }).code, 'invalid-date');

      const fileRow = service.listRawFiles({ query: 'PS-100001' }).rows[0];
      assert.equal(service.resolveRawFileSave({ fileId: fileRow.id }).defaultFileName, 'PS-100001.xlsx');
      const saved = await service.saveRawFile({ fileId: fileRow.id, targetPath: output('PS-100001.xlsx') });
      assert.deepEqual([saved.status, saved.rowCount], ['success', 3]);
      // 另存出来的 xlsx 与当初导入的 csv 是同一份数据：再导入时被认作"全部一致"。
      const again = await service.prepareImport({ filePaths: [saved.filePath] });
      assert.deepEqual([again.status, again.kind, again.rowCount], ['success', 'remake', 3]);
      service.discardImport(again.remakeToken);
    }],
    ['删除原始表：连同由它制单生成的关联表行一起删除并留痕；列表过期时拒绝；重启后【导出文件】不可用', async () => {
      const listed = service.listRawFiles();
      const target = listed.rows.find((row) => row.fileName === 'PS-100001.csv');
      assert.equal(target.linkRowCount, 3);
      const stale = service.deleteRawFile({ fileId: target.id, expectedRevision: listed.revision - 1 });
      assert.deepEqual([stale.status, stale.code], ['failed', 'state-changed']);
      assert.equal(links().length, 5);

      const removed = service.deleteRawFile({ fileId: target.id, expectedRevision: listed.revision });
      assert.deepEqual([removed.status, removed.deletedRawRows, removed.deletedLinkRows], ['success', 3, 3]);
      assert.deepEqual(links().map(paymentId), ['20260910-0004', '20260912-0020']);
      assert.deepEqual(
        repo.listLinkHistory(database.db).filter((item) => item.operation === 'raw-file-delete').map((item) => item.batchNo).sort(),
        ['0001', '0002', '0003']
      );
      // 删掉之后同一份文件算全新数据，可以重新导入。
      assert.equal((await service.prepareImport({ filePaths: [fileA] })).kind, 'new');

      restart();
      const state = service.getState();
      assert.deepEqual([state.rawFileCount, state.linkRowCount, state.nextBatchNo, state.canExport], [2, 2, '0021', false]);
      assert.equal((await service.exportResult({ targetPath: output('after-restart.xlsx') })).status, 'failed');
      assert.equal(fs.existsSync(output('after-restart.xlsx')), false);
    }],
    ['之前从关联表删掉的行在重启后加回去：挂回原来的原始行，再导入同一份原始表是重新制单而不是新数据', async () => {
      // 20260911-0001（PS-100003.csv 的那一行）在前面的回导里被删掉了，原始表还在。
      const fileC = service.listRawFiles().rows.find((row) => row.fileName === 'PS-100003.csv');
      assert.deepEqual([fileC.statusText, fileC.linkRowCount], ['已制单', 0]);

      const original = new ExcelJS.Workbook();
      await original.xlsx.readFile(output('links.xlsx'));
      const lost = original.worksheets[0].getRow(6).values.slice(1)
        .map((value) => (value && typeof value === 'object' && 'result' in value ? value.result : value));
      assert.deepEqual([lost[8], lost[12]], ['100003', '202609110001-100003']);
      const current = await service.exportData({ section: 'links', targetPath: output('links-current.xlsx') });
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(current.filePath);
      workbook.worksheets[0].addRow(lost);
      const restored = output('links-restored.xlsx');
      await workbook.xlsx.writeFile(restored);

      const prepared = await service.prepareLinkImport({ filePath: restored });
      assert.equal(prepared.status, 'success', prepared.message);
      assert.deepEqual([prepared.summary.added, prepared.summary.removed, prepared.summary.modified], [1, 0, 0]);
      assert.equal(service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
      const back = links().find((row) => paymentId(row) === '20260911-0001');
      assert.deepEqual([back.rawFileId, back.rawRowId !== null, back.ref], [fileC.id, true, '202609110001-100003']);
      assert.equal(service.listRawFiles().rows.find((row) => row.fileName === 'PS-100003.csv').linkRowCount, 1);

      restart();
      const again = await service.prepareImport({ filePaths: [path.join(files, 'PS-100003.csv')] });
      assert.equal(again.kind, 'remake');
      const preflight = service.preflightRun({ remakeToken: again.remakeToken });
      assert.deepEqual([preflight.keptRows, preflight.newRows], [1, 0]);
    }],
    ['同一行更正过两次、同一天的序号被复用之后把中间那一版关联表导回来：恢复的行挂回自己的原始行，重启后重新制单不多出一笔', async () => {
      // PS-100004.csv 两行制单，接在今天（9 月 12 日）现有最大号 0020 后面。
      const fileD = csv('PS-100004.csv', [csvLine(1, 'd1', '800'), csvLine(2, 'd2', '1000')]);
      const first = await service.prepareImport({ filePaths: [fileD] });
      assert.equal(first.kind, 'new', first.message);
      service.commitImport({ importToken: first.importToken });
      makeOrder('80');
      const d2 = links().find((row) => row.statementNumber === 'ST-d2');
      assert.deepEqual([paymentId(d2), d2.ref], ['20260912-0022', '202609120022-100004']);
      const reused = paymentId(d2);
      assert.equal(paymentId(links()[links().length - 1]), reused, 'd2 应在关联表末尾');

      const importLinks = async (filePath) => {
        const prepared = await service.prepareLinkImport({ filePath });
        assert.equal(prepared.status, 'success', [prepared.message, ...(prepared.detailLines || [])].join('\n'));
        assert.equal(service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
        return prepared.summary;
      };
      const exportLinks = async (name) => (await service.exportData({ section: 'links', targetPath: output(name) })).filePath;
      // 改导出文件里 payment_id 等于 reused 的那一行（按 Ref 里的日期和当天序号认）。
      const edit = async (source, name, change) => {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(source);
        const sheet = workbook.worksheets[0];
        let target = 0;
        sheet.eachRow((row, number) => {
          const ref = String(row.getCell(13).value);
          if (`${ref.slice(0, 8)}-${ref.slice(8, 12)}` === reused) target = number;
        });
        assert.ok(target > 1, `导出文件里没有 payment_id ${reused}`);
        change(sheet, target);
        const filePath = output(name);
        await workbook.xlsx.writeFile(filePath);
        return filePath;
      };
      const setAmount = (inr, usd) => (sheet, target) => {
        sheet.getRow(target).getCell(6).value = inr;
        sheet.getRow(target).getCell(11).value = usd;
      };
      // d2 的金额先更正为 900，导出这一版；再更正为 800；最后从关联表删掉这一行。
      await importLinks(await edit(await exportLinks('reuse-1000.xlsx'), 'reuse-to-900.xlsx', setAmount(900, 11.25)));
      const middle = await exportLinks('reuse-middle.xlsx');
      await importLinks(await edit(middle, 'reuse-to-800.xlsx', setAmount(800, 10)));
      const removed = await importLinks(await edit(await exportLinks('reuse-800.xlsx'), 'reuse-removed.xlsx', (sheet, target) => sheet.spliceRows(target, 1)));
      assert.equal(removed.removed, 1);

      // 同一天再制一批：e1 复用了 d2 原来的号（同一天删掉末尾行后再制单会复用号码，见 backlog B223）。
      const second = await service.prepareImport({ filePaths: [csv('PS-100005.csv', [csvLine(1, 'e1', '1600')])] });
      service.commitImport({ importToken: second.importToken });
      makeOrder('80');
      const e1 = links().find((row) => paymentId(row) === reused);
      assert.deepEqual([e1.statementNumber, e1.ref], ['ST-e1', '202609120022-100005']);
      const before = links().length;

      // 重启后把金额还是 900 的那一版原样导回来。
      restart();
      const summary = await importLinks(middle);
      assert.deepEqual([summary.added, summary.modified, summary.removed], [0, 1, 0]);
      const rawD2 = database.db.prepare('SELECT id, file_id AS fileId FROM amazon_inbounds_raw_rows WHERE statement_number = ?').get('ST-d2');
      const back = links().find((row) => paymentId(row) === reused);
      assert.deepEqual(
        [back.statementNumber, back.payableInr, back.rawRowId, back.rawFileId, back.ref],
        ['ST-d2', '900', rawD2.id, rawD2.fileId, '202609120022-100004']
      );

      // PS-100004.csv 重新制单：两行都沿用，d2 在关联表里仍然只有一行，关联表总行数不变。
      restart();
      const again = await service.prepareImport({ filePaths: [fileD] });
      assert.equal(again.kind, 'remake');
      const { preflight } = makeOrder('80', { remakeToken: again.remakeToken });
      assert.deepEqual([preflight.keptRows, preflight.newRows], [2, 0]);
      assert.equal(links().filter((row) => row.statementNumber === 'ST-d2').length, 1);
      assert.equal(links().length, before);

      // release 审查：整表回导时把 d2 的 Ref 改到 9 月 13 日、同时更正审批人。按内容、按号码都认不回 d2，
      //   照收会让 d2 的原始行脱离关联表、之后重新制单再编一个号；整份拒绝，关联表不变。
      const redated = await service.prepareLinkImport({ filePath: await edit(await exportLinks('redate-before.xlsx'), 'redate-and-fix.xlsx', (sheet, target) => {
        sheet.getRow(target).getCell(13).value = '202609130022-100004';
        sheet.getRow(target).getCell(7).value = 'Fixer';
      }) });
      assert.deepEqual([redated.status, redated.code], ['failed', 'lineage-redated'], redated.message);
      assert.ok(redated.detailLines[0].includes('payment_id 20260913-0022 与删掉的 payment_id 20260912-0022'), redated.detailLines.join('\n'));
      assert.deepEqual([links().length, links().filter((row) => row.statementNumber === 'ST-d2').length], [before, 1]);

      // v3.2.33：只改 Ref 里的当天序号（Batch # 列是文件后 6 位，核对不出来）、同时更正审批人，后果相同，也整份拒绝。
      const renumbered = await service.prepareLinkImport({ filePath: await edit(await exportLinks('renumber-before.xlsx'), 'renumber-and-fix.xlsx', (sheet, target) => {
        sheet.getRow(target).getCell(13).value = '202609120220-100004';
        sheet.getRow(target).getCell(7).value = 'Fixer';
      }) });
      assert.deepEqual([renumbered.status, renumbered.code], ['failed', 'lineage-renumbered'], renumbered.message);
      assert.ok(renumbered.detailLines[0].includes('payment_id 20260912-0220') && renumbered.detailLines[0].includes('payment_id 20260912-0022'), renumbered.detailLines.join('\n'));

      // 提交后 Codex 审查 P1：d2 与前一行互换序号、两行都改审批人。每行的号码上都还有原来的行，按号码兜底会把来源错挂给对方；
      //   日期与序号一起改、又改审批人的同样认得出是 d2。都整份拒绝，关联表不变。
      const snapshot = JSON.stringify(links());
      for (const [name, change] of [
        ['swap-and-fix.xlsx', (sheet, target) => {
          const refs = [target - 1, target].map((rowNumber) => sheet.getRow(rowNumber).getCell(13).value);
          [target - 1, target].forEach((rowNumber, index) => {
            const own = String(refs[index]);
            sheet.getRow(rowNumber).getCell(13).value = `${String(refs[1 - index]).slice(0, 12)}${own.slice(12)}`;
            sheet.getRow(rowNumber).getCell(7).value = 'Fixer';
          });
        }],
        ['move-day-and-fix.xlsx', (sheet, target) => {
          sheet.getRow(target).getCell(13).value = '202609130220-100004';
          sheet.getRow(target).getCell(7).value = 'Fixer';
        }]
      ]) {
        const refused = await service.prepareLinkImport({ filePath: await edit(await exportLinks(`before-${name}`), name, change) });
        assert.deepEqual([refused.status, refused.code], ['failed', 'lineage-renumbered'], `${name} ${refused.message}`);
        assert.ok(refused.detailLines.some((line) => line.includes('现有关联表的 payment_id 20260912-0022 相同')), refused.detailLines.join('\n'));
        assert.equal(JSON.stringify(links()), snapshot);
      }
      assert.deepEqual([links().length, links().filter((row) => row.statementNumber === 'ST-d2').length], [before, 1]);
    }],
    ['数据管理【删除】：按日期与查询条件整批删除关联表行并留痕，原始表保留、重新导入可重新制单；条数或修订号对不上、缺条件时一行都不删；原始表整批删除后重启仍是空的', async () => {
      const remove = (section, options) => service.deleteData({ section, date: '', query: '', ...options });
      const before = links().length;
      const listed = service.listLinks({ date: '2026-09-12', query: 'ST-d2', offset: 0, limit: 10 });
      assert.equal(listed.total, 1);
      const scope = { date: '2026-09-12', query: 'ST-d2', expectedCount: 1, expectedRevision: listed.revision };
      for (const wrong of [{ expectedCount: 2 }, { expectedRevision: listed.revision - 1 }, { date: undefined }, { query: undefined }]) {
        assert.equal(remove('links', { ...scope, ...wrong }).status, 'failed');
      }
      assert.equal(links().length, before);
      const removed = remove('links', scope);
      assert.deepEqual([removed.status, removed.deletedLinkRows, removed.deletedFiles], ['success', 1, 0]);
      assert.deepEqual([links().length, links().some((row) => row.statementNumber === 'ST-d2')], [before - 1, false]);
      assert.equal(repo.listLinkHistory(database.db).filter((item) => item.operation === 'link-delete').length, 1);
      const rawD = () => service.listRawFiles({ query: 'PS-100004' }).rows[0];
      assert.deepEqual([rawD().statusText, rawD().linkRowCount], ['已制单', 1]);

      // 重新制单只补回删掉的那一行。
      const again = await service.prepareImport({ filePaths: [path.join(files, 'PS-100004.csv')] });
      assert.equal(again.kind, 'remake', again.message);
      const { preflight } = makeOrder('80', { remakeToken: again.remakeToken });
      assert.deepEqual([preflight.keptRows, preflight.newRows, links().length], [1, 1, before]);

      // 结果表按日期整批删除，别的日期不动。
      const dated = service.listResults({ date: '2026-09-10', query: '', offset: 0, limit: 10 });
      const others = links().filter((row) => row.batchDate !== '20260910').map(paymentId);
      assert.ok(dated.total > 0 && others.length > 0);
      assert.equal(remove('results', { date: '2026-09-10', expectedCount: dated.total, expectedRevision: dated.revision }).deletedLinkRows, dated.total);
      assert.deepEqual(links().map(paymentId), others);

      const raw = service.listRawFiles({ query: '', date: '' });
      const all = remove('raw', { expectedCount: raw.rows.length, expectedRevision: raw.revision });
      assert.deepEqual([all.status, all.deletedFiles, all.deletedRawRows], ['success', raw.rows.length, raw.rows.reduce((sum, file) => sum + file.rowCount, 0)]);
      restart();
      assert.deepEqual([service.listRawFiles().rows.length, links().filter((row) => row.rawFileId !== null).length], [0, 0]);
      assert.equal(database.db.prepare('SELECT COUNT(*) AS total FROM amazon_inbounds_raw_rows').get().total, 0);
    }],
    ['活动日志只记文件数、行数、payment_id 起止与回导范围，不出现店铺、卖家 ID 与金额', async () => {
      const text = JSON.stringify(logs);
      assert.ok(logs.length >= 8, `日志条数 ${logs.length}`);
      for (const secret of ['合成店铺', 'SELLER-', 'ST-a1', 'ST-d2', '8350', '104.38', '83.5']) {
        assert.equal(text.includes(secret), false, `日志不应包含 ${secret}`);
      }
      assert.ok(text.includes('20260910-0001') && text.includes('20260910-0004'));
      // 回导关联表记下替换的范围：按日期替换的是哪一天，还是整张表。
      assert.ok(text.includes('范围：2026-09-10') && text.includes('范围：全部日期'));
    }],
    ['v3.2.31 及之前的关联表（6 位 Batch #、8 位 Ref）：升级时先备份再加制单日期，原行原样保留、按 Ref 的日期归日；按日期导出、原样导回不变，当天新制单从 0001 起，重新制单沿用原号', async () => {
      const legacyRoot = path.join(temporary, 'legacy');
      fs.mkdirSync(legacyRoot, { recursive: true });
      const legacyDbPath = path.join(legacyRoot, 'tool-data.sqlite');
      const backupDir = path.join(legacyRoot, 'backups');
      const backups = () => (fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [])
        .filter((name) => name.startsWith('tool-data-bak-pre-amazon-inbounds-daily-batch-'));
      let legacyClock = new Date(2026, 8, 1, 9, 0, 0);
      let legacyDb = new AppDatabase(legacyDbPath);
      legacyDb.init();
      let legacy = createAmazonInboundsService({ store: legacyDb, log: () => {}, now: () => legacyClock });
      const reopen = () => {
        legacyDb.close();
        legacyDb = new AppDatabase(legacyDbPath);
        legacyDb.init();
        legacy = createAmazonInboundsService({ store: legacyDb, log: () => {}, now: () => legacyClock });
      };
      const legacyRows = () => repo.listAllLinkRows(legacyDb.db).map((row) => [row.id, row.batchDate, row.batchNo, row.ref, row.fxRate]);
      const order = async (filePath, fxRate) => {
        const imported = await legacy.prepareImport({ filePaths: [filePath] });
        assert.equal(legacy.commitImport({ importToken: imported.importToken }).status, 'success', imported.message);
        const preflight = legacy.preflightRun();
        assert.equal(legacy.run({ fxRate, expectedRevision: preflight.revision }).status, 'success');
      };
      try {
        const fileL = csv('PS-200001.csv', [csvLine(1, 'l1', '800'), csvLine(2, 'l2', '1600')]);
        await order(fileL, '80');
        // 把关联表改回 v3.2.31 的结构与写法；自增序号停在 40（之前删过行）。
        legacyDb.db.exec(`
          BEGIN;
          ${LEGACY_LINK_TABLE_SQL}
          INSERT INTO amazon_inbounds_link_rows_v3231 (batch_no, ref, ${LEGACY_COPY_COLUMNS})
            SELECT '00' || batch_no, batch_date, ${LEGACY_COPY_COLUMNS} FROM amazon_inbounds_link_rows;
          DROP TABLE amazon_inbounds_link_rows;
          ALTER TABLE amazon_inbounds_link_rows_v3231 RENAME TO amazon_inbounds_link_rows;
          ${LEGACY_INDEX_SQL}
          UPDATE sqlite_sequence SET seq = 40 WHERE name = 'amazon_inbounds_link_rows';
          COMMIT;
        `);
        assert.equal(legacyDb.db.prepare("SELECT 1 FROM pragma_table_info('amazon_inbounds_link_rows') WHERE name = 'batch_date'").get(), undefined);

        reopen();
        assert.equal(backups().length, 1, '关联表有数据时迁移前先备份');
        assert.deepEqual(legacyRows(), [[1, '20260901', '000001', '20260901', '80'], [2, '20260901', '000002', '20260901', '80']]);
        assert.equal(legacyDb.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'amazon_inbounds_link_rows'").get().seq, 40);
        assert.deepEqual(firstColumn(legacy.listResults({ date: '2026-09-01' })), ['20260901-000001', '20260901-000002']);

        // 旧行导出时 Batch # 仍是 6 位文本、Ref 仍是数值；按日期原样导回没有变化。
        const exported = await legacy.exportData({ section: 'links', date: '2026-09-01', targetPath: output('legacy-0901.xlsx') });
        assert.deepEqual((await readRows(exported.filePath)).rows.map((row) => [row[8], row[12]]), [['000001', 20260901], ['000002', 20260901]]);
        const same = await legacy.prepareLinkImport({ filePath: exported.filePath, date: '2026-09-01' });
        assert.deepEqual([same.status, same.changed, same.summary.unchanged], ['success', false, 2]);

        // 同一天再制一批：新号从 0001 起（不接旧的 6 位号），id 接着 40 往后编。
        assert.equal(legacy.getState().nextBatchNo, '0001');
        await order(csv('PS-200002.csv', [csvLine(1, 'n1', '400')]), '80');
        assert.deepEqual(legacyRows()[2], [41, '20260901', '0001', '202609010001-200002', '80']);
        assert.deepEqual(firstColumn(legacy.listResults({ date: '2026-09-01' })), ['20260901-000001', '20260901-000002', '20260901-0001']);

        // 第二天重新制单旧文件：两行沿用原来的制单日期、6 位流水与 8 位 Ref，只改汇率与 USD。
        legacyClock = new Date(2026, 8, 2, 9, 0, 0);
        const remake = await legacy.prepareImport({ filePaths: [fileL] });
        assert.equal(remake.kind, 'remake', remake.message);
        const preflight = legacy.preflightRun({ remakeToken: remake.remakeToken });
        assert.deepEqual([preflight.keptRows, preflight.newRows], [2, 0]);
        assert.equal(legacy.run({ fxRate: '82', remakeToken: remake.remakeToken }).status, 'success');
        assert.deepEqual(legacyRows().slice(0, 2), [[1, '20260901', '000001', '20260901', '82'], [2, '20260901', '000002', '20260901', '82']]);

        // 再启动：迁移已做过，不再备份、不改数据。
        const settled = legacyRows();
        reopen();
        assert.equal(backups().length, 1);
        assert.deepEqual(legacyRows(), settled);
      } finally {
        try { legacyDb.close(); } catch (_error) { /* 已关闭 */ }
      }
    }]
  ];

  try {
    for (const [label, body] of cases) {
      try {
        await body();
        results.push({ label, ok: true });
        console.log(`PASS ${label}`);
      } catch (error) {
        results.push({ label, ok: false, error });
        console.log(`FAIL ${label}\n  ${error && error.stack ? error.stack : error}`);
      }
    }
  } finally {
    try { database.close(); } catch (_error) { /* 已关闭 */ }
    fs.rmSync(temporary, { recursive: true, force: true });
  }

  const passed = results.filter((item) => item.ok).length;
  console.log(`\n==== ${passed}/${results.length} PASS ====`);
  if (passed !== results.length) {
    console.error('FAILURES:');
    results.filter((item) => !item.ok).forEach((item) => console.error(`  - ${item.label}: ${item.error && item.error.message}`));
    process.exit(1);
  }
}

run().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
