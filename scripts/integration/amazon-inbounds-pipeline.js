// Amazon Inbounds单管理 集成验证（真实 AppDatabase 完整启动迁移 + 真实 csv / xlsx 读写）
//   覆盖：首次启动建表且迁移可重复执行；csv 与 xlsx 一次多选导入、表头不符整批拒绝、重启后待制单仍在；
//         置入汇率制单后导出文件回读与关联表逐行一致（行数与金额守恒）；第二批续号、导出只含本批、新旧混合阻断；
//         重新制单沿用 Batch # 只改汇率 / USD / Ref 并留痕；关联表导出 → 修改 → 回导后结果表同步、重启后保持；
//         原始表按导入日期导出与另存为可再次被识别；删除原始表连同关联表行一起删除；重启后【导出文件】不可用；
//         同一行更正过两次、Batch # 被复用之后导回中间那一版关联表，恢复的行挂回自己的原始行。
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

const csvLine = (seq, key, inr, when = 'Sep  5 2026  5:32AM') => `${seq},合成店铺,SELLER-${key},ST-${key},SH-${key},${inr},Tester,${when}`;
const xlsxRow = (seq, key, inr) => [seq, '合成店铺', `SELLER-${key}`, `ST-${key}`, `SH-${key}`, inr, 'Tester', 'Sep  6 2026 11:05PM'];
const cents = (value) => Math.round(Number(value) * 100);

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

  // a.csv：整除、需要舍入、恰好半分（0.4175 ÷ 83.5 = 0.005 → 0.01）、负数。
  const fileA = csv('PS-A.csv', [csvLine(1, 'a1', '8350'), csvLine(2, 'a2', '1000.5'), csvLine(3, 'a3', '0.4175')]);
  const fileB = xlsx('PS-B.xlsx', [xlsxRow(1, 'b1', -167)]);
  const results = [];

  const cases = [
    ['首次启动六张表建好，迁移重复执行不报错；空库的下一个 Batch # 是 000001，【导出文件】不可用', async () => {
      const listTables = () => database.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'amazon_inbounds_%' ORDER BY name").all()
        .map((row) => row.name);
      assert.deepEqual(listTables(), TABLES);
      database.ensureAmazonInboundsSupport();
      restart();
      assert.deepEqual(listTables(), TABLES);
      const state = service.getState();
      assert.deepEqual(
        [state.rawFileCount, state.pendingRowCount, state.linkRowCount, state.nextBatchNo, state.canExport],
        [0, 0, 0, '000001', false]
      );
      assert.equal(service.resolveResultExport().status, 'failed');
    }],
    ['csv 与 xlsx 一次多选导入：有一个文件表头不符时整批不入库；校验通过后入库为待制单，重启后仍在', async () => {
      const wrongHeaders = RAW_HEADERS.map((header) => (header === 'StatementNumber' ? 'Statement No' : header));
      const rejected = await service.prepareImport({ filePaths: [fileA, csv('PS-bad.csv', [csvLine(1, 'x1', '1')], wrongHeaders)] });
      assert.equal(rejected.status, 'failed');
      assert.ok([rejected.message, ...rejected.detailLines].some((line) => line.includes('PS-bad.csv')), rejected.message);
      assert.equal(service.getState().rawFileCount, 0, '表头不符时任何文件都不入库');
      assert.equal((await service.prepareImport({ filePaths: [path.join(files, 'PS-A.txt')] })).status, 'failed', '只支持 csv 与 xlsx');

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
        [['PS-A.csv', 3, '待制单'], ['PS-B.xlsx', 1, '待制单']]);
      // 同样的文件再导一次：已入库但还没制单，只提示，不产生重复数据。
      const again = await service.prepareImport({ filePaths: [fileA, fileB] });
      assert.deepEqual([again.status, again.kind, again.pendingRows], ['success', 'existing-pending', 4]);
      assert.equal(service.getState().pendingRowCount, 4);
    }],
    ['置入汇率制单：逐行编 Batch #、USD 四舍五入到分；导出文件回读与关联表逐行一致，行数与金额守恒', async () => {
      const { preflight, result } = makeOrder('83.5');
      assert.deepEqual([preflight.kind, preflight.rowCount, preflight.batchFrom, preflight.batchTo], ['run', 4, '000001', '000004']);
      assert.deepEqual([result.run.ref, result.run.insertedRows, result.run.updatedRows], ['20260910', 4, 0]);
      assert.deepEqual(
        links().map((row) => [row.batchNo, row.fileName, row.payableInr, row.fxRate, row.usd, row.sellerId, row.ref]),
        [
          ['000001', 'PS-A.csv', '8350', '83.5', '100', 'SELLER-a1', '20260910'],
          ['000002', 'PS-A.csv', '1000.5', '83.5', '11.98', 'SELLER-a2', '20260910'],
          ['000003', 'PS-A.csv', '0.4175', '83.5', '0.01', 'SELLER-a3', '20260910'],
          ['000004', 'PS-B.xlsx', '-167', '83.5', '-2', 'SELLER-b1', '20260910']
        ]
      );
      assert.deepEqual(service.listRawFiles().rows.map((row) => row.statusText), ['已制单', '已制单']);

      const target = service.resolveResultExport();
      assert.equal(target.defaultFileName, 'Amazon Inbounds单结果表_20260910_000001-000004.xlsx');
      const exported = await service.exportResult({ targetPath: output(target.defaultFileName) });
      assert.deepEqual([exported.status, exported.rowCount], ['success', 4]);
      const sheet = await readRows(exported.filePath);
      assert.equal(sheet.name, 'Sheet1');
      assert.deepEqual(sheet.header, [...RESULT_HEADERS]);
      assert.deepEqual(sheet.rows, links().map((row) => [`${row.ref}-${row.batchNo}`, row.sellerId, Number(row.usd), 'USD']));
      assert.equal(sheet.rows.reduce((sum, row) => sum + cents(row[2]), 0), 10999, '导出金额合计 = 关联表 USD 合计');
      assert.equal(fs.readdirSync(outputs).some((name) => name.endsWith('.tmp')), false, '不留下临时文件');
    }],
    ['第二批：新旧数据混在一起的文件被整体阻断；纯新文件续号，【导出文件】只含本批', async () => {
      const mixed = await service.prepareImport({ filePaths: [csv('PS-mixed.csv', [csvLine(1, 'a1', '8350'), csvLine(2, 'c9', '10')])] });
      assert.deepEqual([mixed.status, mixed.code], ['failed', 'mixed']);
      assert.ok(mixed.detailLines.some((line) => line.includes('PS-mixed.csv')), mixed.detailLines.join('\n'));
      const duplicated = await service.prepareImport({ filePaths: [csv('PS-dup.csv', [csvLine(1, 'd1', '5'), csvLine(2, 'd1', '5')])] });
      assert.deepEqual([duplicated.status, duplicated.code], ['failed', 'batch-duplicate']);
      assert.deepEqual([service.getState().rawFileCount, service.getState().linkRowCount], [2, 4]);

      clock = new Date(2026, 8, 11, 10, 30, 0);
      const prepared = await service.prepareImport({ filePaths: [csv('PS-C.csv', [csvLine(1, 'c1', '840')])] });
      const committed = service.commitImport({ importToken: prepared.importToken });
      assert.equal(committed.status, 'success', committed.message);
      assert.equal(committed.state.canExport, false, '导入新文件后【导出文件】置灰，避免把上一批当成新一批导出');
      assert.equal(service.resolveResultExport().status, 'failed');

      const { preflight, result } = makeOrder('84');
      assert.deepEqual([preflight.batchFrom, preflight.batchTo, result.run.ref], ['000005', '000005', '20260911']);
      const exported = await service.exportResult({ targetPath: output('second.xlsx') });
      assert.deepEqual((await readRows(exported.filePath)).rows, [['20260911-000005', 'SELLER-c1', 10, 'USD']]);
      assert.equal(links().length, 5);
      assert.equal(links()[0].fxRate, '83.5', '第二批不改动第一批的行');
    }],
    ['重新制单：全部一致且已制单时沿用原 Batch #，只覆盖 FX Rate、USD、Ref，其余行不动，原值留痕', async () => {
      const before = links();
      clock = new Date(2026, 8, 12, 8, 0, 0);
      const prepared = await service.prepareImport({ filePaths: [fileA] });
      assert.deepEqual([prepared.status, prepared.kind, prepared.rowCount], ['success', 'remake', 3]);
      const { preflight, result } = makeOrder('80', { remakeToken: prepared.remakeToken });
      assert.deepEqual([preflight.kind, preflight.keptRows, preflight.newRows], ['remake', 3, 0]);
      assert.deepEqual([result.run.kind, result.run.insertedRows, result.run.updatedRows], ['remake', 0, 3]);

      const after = links();
      assert.equal(after.length, before.length, '重新制单不增减关联表行');
      assert.deepEqual(
        after.map((row) => [row.batchNo, row.fxRate, row.usd, row.ref]),
        [
          ['000001', '80', '104.38', '20260912'],
          ['000002', '80', '12.51', '20260912'],
          ['000003', '80', '0.01', '20260912'],
          ['000004', '83.5', '-2', '20260910'],
          ['000005', '84', '10', '20260911']
        ]
      );
      const untouched = (row) => [row.id, row.fileName, row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber,
        row.payableInr, row.approvedBy, row.approvedOn, row.batchNo, row.sellerId];
      assert.deepEqual(after.map(untouched), before.map(untouched));
      assert.deepEqual(
        repo.listLinkHistory(database.db).map((item) => [item.operation, item.batchNo, item.snapshot.fxRate, item.snapshot.usd, item.snapshot.ref]).sort(),
        [
          ['remake', '000001', '83.5', '100', '20260910'],
          ['remake', '000002', '83.5', '11.98', '20260910'],
          ['remake', '000003', '83.5', '0.01', '20260910']
        ]
      );
      assert.equal(service.run({ fxRate: '80', remakeToken: prepared.remakeToken }).status, 'failed', '同一次确认不能重复提交');
      const exported = await service.exportResult({ targetPath: output('remake.xlsx') });
      assert.deepEqual((await readRows(exported.filePath)).rows.map((row) => row[0]), ['20260912-000001', '20260912-000002', '20260912-000003']);
    }],
    ['关联表导出后原样回导没有变化；修改、删行、加行后回导，确认页给出行数，确认后结果表同步，重启后保持', async () => {
      const exported = await service.exportData({ section: 'links', targetPath: output('links.xlsx') });
      assert.deepEqual([exported.status, exported.rowCount], ['success', 5]);
      const sheet = await readRows(exported.filePath);
      assert.deepEqual(sheet.header, [...LINK_HEADERS]);
      const same = await service.prepareLinkImport({ filePath: exported.filePath });
      assert.deepEqual([same.status, same.changed, same.summary.unchanged], ['success', false, 5]);

      // 000002 改金额与 USD；删除 000005；新增 000020。
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(exported.filePath);
      const editable = workbook.worksheets[0];
      editable.getRow(3).getCell(6).value = 1600;
      editable.getRow(3).getCell(11).value = 20;
      editable.spliceRows(6, 1);
      editable.addRow(['manual.xlsx', '合成店铺', 'SELLER-m1', 'ST-m1', 'SH-m1', 400, 'Tester',
        new Date(Date.UTC(2026, 8, 7, 14, 0, 0)), '000020', 80, 5, 'SELLER-m1', '20260912']);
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
        ['20260912-000001', 'SELLER-a1', '104.38', 'USD'],
        ['20260912-000002', 'SELLER-a2', '20.00', 'USD'],
        ['20260912-000003', 'SELLER-a3', '0.01', 'USD'],
        ['20260910-000004', 'SELLER-b1', '-2.00', 'USD'],
        ['20260912-000020', 'SELLER-m1', '5.00', 'USD']
      ];
      assert.deepEqual(service.listResults().rows, expected);
      restart();
      assert.deepEqual(service.listResults().rows, expected);
      assert.equal(service.getState().nextBatchNo, '000021');
      assert.deepEqual(
        repo.listLinkHistory(database.db).filter((item) => item.operation.startsWith('link-import')).map((item) => [item.operation, item.batchNo, item.snapshot.usd]).sort(),
        [['link-import-delete', '000005', '10'], ['link-import-update', '000002', '12.51']]
      );
    }],
    ['数据管理：查询只影响显示不影响导出；原始表按导入日期导出与另存为都按模板生成，能再次被识别为原始表', async () => {
      assert.deepEqual(service.listLinks({ query: 'SELLER-b1' }).rows.map((row) => row[8]), ['000004']);
      assert.equal(service.listResults({ query: 'SELLER-b1' }).total, 1);
      const allResults = await service.exportData({ section: 'results', targetPath: output('results-all.xlsx') });
      assert.equal(allResults.rowCount, 5, '导出是全量');
      assert.equal((await readRows(allResults.filePath)).rows.length, 5);

      // PS-A.csv、PS-B.xlsx 在 9 月 10 日导入，PS-C.csv 在 9 月 11 日导入（本机时间）。
      const firstDay = await service.exportData({ section: 'raw', startDate: '2026-09-10', endDate: '2026-09-10', targetPath: output('raw-0910.xlsx') });
      assert.deepEqual([firstDay.status, firstDay.rowCount], ['success', 4]);
      const reparsed = await parseRawFile(firstDay.filePath, { fileName: 'raw-0910.xlsx' });
      assert.equal(reparsed.ok, true, reparsed.message);
      assert.equal(reparsed.rows.length, 4);
      const bothDays = service.resolveDataExport({ section: 'raw', startDate: '2026-09-10', endDate: '2026-09-11' });
      assert.deepEqual([bothDays.rowCount, bothDays.defaultFileName], [5, 'Amazon Inbounds单原始表_20260910_20260911.xlsx']);
      assert.equal(service.resolveDataExport({ section: 'raw', startDate: '2026-09-12', endDate: '2026-09-10' }).status, 'failed');

      const fileRow = service.listRawFiles({ query: 'PS-A' }).rows[0];
      assert.equal(service.resolveRawFileSave({ fileId: fileRow.id }).defaultFileName, 'PS-A.xlsx');
      const saved = await service.saveRawFile({ fileId: fileRow.id, targetPath: output('PS-A.xlsx') });
      assert.deepEqual([saved.status, saved.rowCount], ['success', 3]);
      // 另存出来的 xlsx 与当初导入的 csv 是同一份数据：再导入时被认作"全部一致"。
      const again = await service.prepareImport({ filePaths: [saved.filePath] });
      assert.deepEqual([again.status, again.kind, again.rowCount], ['success', 'remake', 3]);
      service.discardImport(again.remakeToken);
    }],
    ['删除原始表：连同由它制单生成的关联表行一起删除并留痕；列表过期时拒绝；重启后【导出文件】不可用', async () => {
      const listed = service.listRawFiles();
      const target = listed.rows.find((row) => row.fileName === 'PS-A.csv');
      assert.equal(target.linkRowCount, 3);
      const stale = service.deleteRawFile({ fileId: target.id, expectedRevision: listed.revision - 1 });
      assert.deepEqual([stale.status, stale.code], ['failed', 'state-changed']);
      assert.equal(links().length, 5);

      const removed = service.deleteRawFile({ fileId: target.id, expectedRevision: listed.revision });
      assert.deepEqual([removed.status, removed.deletedRawRows, removed.deletedLinkRows], ['success', 3, 3]);
      assert.deepEqual(links().map((row) => row.batchNo), ['000004', '000020']);
      assert.deepEqual(
        repo.listLinkHistory(database.db).filter((item) => item.operation === 'raw-file-delete').map((item) => item.batchNo).sort(),
        ['000001', '000002', '000003']
      );
      // 删掉之后同一份文件算全新数据，可以重新导入。
      assert.equal((await service.prepareImport({ filePaths: [fileA] })).kind, 'new');

      restart();
      const state = service.getState();
      assert.deepEqual([state.rawFileCount, state.linkRowCount, state.nextBatchNo, state.canExport], [2, 2, '000021', false]);
      assert.equal((await service.exportResult({ targetPath: output('after-restart.xlsx') })).status, 'failed');
      assert.equal(fs.existsSync(output('after-restart.xlsx')), false);
    }],
    ['之前从关联表删掉的行在重启后加回去：挂回原来的原始行，再导入同一份原始表是重新制单而不是新数据', async () => {
      // 000005（PS-C.csv 的那一行）在前面的回导里被删掉了，原始表还在。
      const fileC = service.listRawFiles().rows.find((row) => row.fileName === 'PS-C.csv');
      assert.deepEqual([fileC.statusText, fileC.linkRowCount], ['已制单', 0]);

      const original = new ExcelJS.Workbook();
      await original.xlsx.readFile(output('links.xlsx'));
      const lost = original.worksheets[0].getRow(6).values.slice(1)
        .map((value) => (value && typeof value === 'object' && 'result' in value ? value.result : value));
      assert.equal(lost[8], '000005');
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
      const back = links().find((row) => row.batchNo === '000005');
      assert.deepEqual([back.rawFileId, back.rawRowId !== null], [fileC.id, true]);
      assert.equal(service.listRawFiles().rows.find((row) => row.fileName === 'PS-C.csv').linkRowCount, 1);

      restart();
      const again = await service.prepareImport({ filePaths: [path.join(files, 'PS-C.csv')] });
      assert.equal(again.kind, 'remake');
      const preflight = service.preflightRun({ remakeToken: again.remakeToken });
      assert.deepEqual([preflight.keptRows, preflight.newRows], [1, 0]);
    }],
    ['同一行更正过两次、Batch # 被复用之后把中间那一版关联表导回来：恢复的行挂回自己的原始行，重启后重新制单不多出一笔', async () => {
      // PS-D.csv 两行制单，接在现有最大号后面。
      const fileD = csv('PS-D.csv', [csvLine(1, 'd1', '800'), csvLine(2, 'd2', '1000')]);
      const first = await service.prepareImport({ filePaths: [fileD] });
      assert.equal(first.kind, 'new', first.message);
      service.commitImport({ importToken: first.importToken });
      makeOrder('80');
      const reused = links().find((row) => row.statementNumber === 'ST-d2').batchNo;
      assert.equal(reused, links()[links().length - 1].batchNo, 'd2 应在关联表末尾');

      const importLinks = async (filePath) => {
        const prepared = await service.prepareLinkImport({ filePath });
        assert.equal(prepared.status, 'success', [prepared.message, ...(prepared.detailLines || [])].join('\n'));
        assert.equal(service.commitLinkImport({ importToken: prepared.importToken }).status, 'success');
        return prepared.summary;
      };
      const exportLinks = async (name) => (await service.exportData({ section: 'links', targetPath: output(name) })).filePath;
      // 改导出文件里 Batch # 等于 reused 的那一行。
      const edit = async (source, name, change) => {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(source);
        const sheet = workbook.worksheets[0];
        let target = 0;
        sheet.eachRow((row, number) => { if (row.getCell(9).value === reused) target = number; });
        assert.ok(target > 1, `导出文件里没有 Batch # ${reused}`);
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

      // 再制一批：e1 复用了 d2 原来的号。
      const second = await service.prepareImport({ filePaths: [csv('PS-E.csv', [csvLine(1, 'e1', '1600')])] });
      service.commitImport({ importToken: second.importToken });
      makeOrder('80');
      assert.equal(links().find((row) => row.batchNo === reused).statementNumber, 'ST-e1');
      const before = links().length;

      // 重启后把金额还是 900 的那一版原样导回来。
      restart();
      const summary = await importLinks(middle);
      assert.deepEqual([summary.added, summary.modified, summary.removed], [0, 1, 0]);
      const rawD2 = database.db.prepare('SELECT id, file_id AS fileId FROM amazon_inbounds_raw_rows WHERE statement_number = ?').get('ST-d2');
      const back = links().find((row) => row.batchNo === reused);
      assert.deepEqual(
        [back.statementNumber, back.payableInr, back.rawRowId, back.rawFileId],
        ['ST-d2', '900', rawD2.id, rawD2.fileId]
      );

      // PS-D.csv 重新制单：两行都沿用，d2 在关联表里仍然只有一行，关联表总行数不变。
      restart();
      const again = await service.prepareImport({ filePaths: [fileD] });
      assert.equal(again.kind, 'remake');
      const { preflight } = makeOrder('80', { remakeToken: again.remakeToken });
      assert.deepEqual([preflight.keptRows, preflight.newRows], [2, 0]);
      assert.equal(links().filter((row) => row.statementNumber === 'ST-d2').length, 1);
      assert.equal(links().length, before);
    }],
    ['活动日志只记文件数、行数与 Batch # 起止，不出现店铺、卖家 ID 与金额', async () => {
      const text = JSON.stringify(logs);
      assert.ok(logs.length >= 8, `日志条数 ${logs.length}`);
      for (const secret of ['合成店铺', 'SELLER-', 'ST-a1', '8350', '104.38', '83.5']) {
        assert.equal(text.includes(secret), false, `日志不应包含 ${secret}`);
      }
      assert.ok(text.includes('000001') && text.includes('000004'));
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
