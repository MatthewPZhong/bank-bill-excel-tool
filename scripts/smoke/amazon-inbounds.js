// v3.2.26：Amazon Inbounds单管理 smoke
//   资金口径（USD 舍入、汇率校验、当天序号续号、Batch # 列、payment_id）与一条最短主链路（导入 → 制单 → 结果表），数据全部合成。
//   v3.2.32：当天序号按制单日期每天从 0001 起编，Ref = 日期 + 当天序号 + "-" + 文件名后 6 位，payment_id = 日期-当天序号。
//   v3.2.33：关联表的 Batch # 列改为文件后 6 位，Ref 与 payment_id 不变。
//   细分用例见 tests/unit/backend/amazon-inbounds/ 与 tests/unit/main-process/amazon-inbounds-service.test.js。

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { LINK_HEADERS, RAW_HEADERS, RESULT_HEADERS } = require('../../src/backend/amazon-inbounds/definitions');
const {
  allocateBatchNumbers,
  batchDateFromDate,
  buildPaymentId,
  buildRef,
  displayBatchNumber,
  usdFromInr,
  validateFxRate
} = require('../../src/backend/amazon-inbounds/values');
const { ensureAmazonInboundsSupport } = require('../../src/backend/database/migrations');
const repo = require('../../src/backend/database/amazon-inbounds-repository');
const { createAmazonInboundsService } = require('../../src/main-process/amazon-inbounds/service');

function createStore(db) {
  return {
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
    amazonInboundsCountLinkRowsByRun: (payload) => repo.countLinkRowsByRun(db, payload),
    amazonInboundsLinkRowRangeByRun: (payload) => repo.linkRowRangeByRun(db, payload),
    amazonInboundsListDetachedRawRows: () => repo.listDetachedRawRows(db),
    amazonInboundsListFormerLinkWritings: () => repo.listFormerLinkWritings(db),
    amazonInboundsCountLinkRows: (payload) => repo.countLinkRows(db, payload),
    amazonInboundsListAllLinkRows: (payload) => repo.listAllLinkRows(db, payload),
    amazonInboundsListLinkRowsByRun: (payload) => repo.listLinkRowsByRun(db, payload),
    amazonInboundsGetRawFile: (payload, options) => repo.getRawFile(db, payload, options),
    amazonInboundsSummarizeRawFilesByImportedDate: (payload) => repo.summarizeRawFilesByImportedDate(db, payload)
  };
}

async function runAmazonInboundsSmokeTests() {
  let count = 0;
  const check = (label, actual, expected) => {
    count += 1;
    assert.deepStrictEqual(actual, expected, `[amazon-inbounds] ${label}`);
  };

  // A1：三张表的列与模板一致。
  check('A1.1 原始表表头', [...RAW_HEADERS],
    ['0', 'StoreName', 'Amazon SellerID', 'StatementNumber', 'ShipmentNumber', '[PayableToMerchant (INR)]', 'ApprovedBy', 'Approved_On']);
  check('A1.2 关联表 13 列', [LINK_HEADERS.length, ...LINK_HEADERS.slice(8)], [13, 'Batch #', 'FX Rate', 'USD', 'Seller ID', 'Ref']);
  check('A1.3 结果表表头', [...RESULT_HEADERS], ['payment_id', 'shop/merchant/seller_id', 'amount', 'currency']);

  // A2：USD = ROUND(INR ÷ 汇率, 2)，四舍五入、远离 0，不经浮点。
  check('A2.1 整除', usdFromInr('8350', '83.5'), '100');
  check('A2.2 舍入', usdFromInr('1000.5', '83.5'), '11.98');
  check('A2.3 恰好半分进位', usdFromInr('0.4175', '83.5'), '0.01');
  check('A2.4 负数远离 0', usdFromInr('-0.4175', '83.5'), '-0.01');
  check('A2.5 浮点会算错的半分（1.005 → 1.01）', usdFromInr('1.005', '1'), '1.01');
  check('A2.6 汇率为 0 时不出结果', usdFromInr('100', '0'), '');

  // A3：汇率须是正数、最多 8 位小数。
  check('A3.1 规整', validateFxRate(' 94.59832900 '), { ok: true, fxRate: '94.598329' });
  check('A3.2 拒绝 0、负数、非数字、9 位小数',
    ['0', '-1', '9o', '1.123456789'].map((value) => validateFxRate(value).ok), [false, false, false, false]);

  // A4：当天序号按制单日期四位编号，从当天最大值往后续；制单日期取本机日期；payment_id = 日期-当天序号；
  //   Ref = 日期 + 当天序号 + "-" + 文件名后 6 位数字；Batch # 列取 Ref 的后 6 位，8 位 Ref 的旧行仍是 6 位流水。
  check('A4.1 当天第一笔从 0001 起', allocateBatchNumbers(0, 2), ['0001', '0002']);
  check('A4.2 续号', allocateBatchNumbers(41, 1), ['0042']);
  check('A4.3 超过 9999 时不分配', allocateBatchNumbers(9999, 1), null);
  check('A4.4 payment_id', buildPaymentId(batchDateFromDate(new Date(2026, 8, 10, 23, 59, 59)), '0001'), '20260910-0001');
  check('A4.5 Ref', buildRef('20260910', '0001', 'PS-123456.csv'), '202609100001-123456');
  check('A4.6 文件名不以 6 位数字结尾时不出 Ref', buildRef('20260910', '0001', 'PS-123456 (1).csv'), '');
  check('A4.7 Batch # 列', [{ batchNo: '0001', ref: '202609100001-123456' }, { batchNo: '041800', ref: '20260910' }].map(displayBatchNumber), ['123456', '041800']);

  // A5：最短主链路，迁移可重复执行；第二天制单从 0001 重新编号。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amazon-inbounds-smoke-'));
  const db = new DatabaseSync(':memory:');
  try {
    ensureAmazonInboundsSupport(db);
    ensureAmazonInboundsSupport(db);
    let clock = new Date(2026, 8, 10, 9, 0, 0);
    const service = createAmazonInboundsService({ store: createStore(db), log: () => {}, now: () => clock });
    const filePath = path.join(dir, 'PS-100001.csv');
    fs.writeFileSync(filePath, [
      RAW_HEADERS.join(','),
      '1,合成店铺,SELLER-s1,ST-s1,SH-s1,8350,Tester,Sep  5 2026  5:32AM',
      '2,合成店铺,SELLER-s2,ST-s2,SH-s2,0.4175,Tester,Sep  5 2026  6:00AM'
    ].join('\r\n'), 'utf8');

    const prepared = await service.prepareImport({ filePaths: [filePath] });
    check('A5.1 预检为全新数据', [prepared.status, prepared.kind, prepared.rowCount], ['success', 'new', 2]);
    check('A5.2 入库', service.commitImport({ importToken: prepared.importToken }).rowCount, 2);
    check('A5.3 重复导入不入库', (await service.prepareImport({ filePaths: [filePath] })).kind, 'existing-pending');
    const preflight = service.preflightRun();
    const result = service.run({ fxRate: '83.5', expectedRevision: preflight.revision });
    check('A5.4 制单', [result.status, result.run.batchFrom, result.run.batchTo, result.run.batchDate],
      ['success', '20260910-0001', '20260910-0002', '20260910']);
    check('A5.5 结果表由关联表派生', service.listResults({ date: '2026-09-10' }).rows,
      [['20260910-0001', 'SELLER-s1', '100.00', 'USD'], ['20260910-0002', 'SELLER-s2', '0.01', 'USD']]);
    check('A5.6 Ref', repo.listAllLinkRows(db).map((row) => row.ref), ['202609100001-100001', '202609100002-100001']);
    check('A5.6.1 Batch # 列为文件后 6 位', service.listLinks({ date: '2026-09-10' }).rows.map((row) => row[8]), ['100001', '100001']);
    check('A5.7 没有待制单时不再制单', service.preflightRun().status, 'failed');

    clock = new Date(2026, 8, 11, 9, 0, 0);
    const nextPath = path.join(dir, 'PS-100002.csv');
    fs.writeFileSync(nextPath, [RAW_HEADERS.join(','), '1,合成店铺,SELLER-s3,ST-s3,SH-s3,167,Tester,Sep  6 2026  5:32AM'].join('\r\n'), 'utf8');
    const nextPrepared = await service.prepareImport({ filePaths: [nextPath] });
    service.commitImport({ importToken: nextPrepared.importToken });
    const nextRun = service.run({ fxRate: '83.5', expectedRevision: service.preflightRun().revision });
    check('A5.8 第二天从 0001 起', [nextRun.run.batchFrom, nextRun.run.batchTo], ['20260911-0001', '20260911-0001']);
    check('A5.9 按日期筛选', [service.listResults({ date: '2026-09-11' }).total, service.listResults({ date: '' }).total], [1, 3]);
    check('A5.10 行数守恒', [repo.getOverview(db).linkRowCount, repo.listAllLinkRows(db).length], [3, 3]);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`[amazon-inbounds] ${count}/${count} smoke tests passed`);
}

module.exports = { runAmazonInboundsSmokeTests };
