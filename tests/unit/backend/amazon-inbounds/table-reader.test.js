'use strict';

// Amazon Inbounds单管理：原始表（csv / xlsx）与回导关联表的读取、表头校验、数据行校验。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { LINK_HEADERS, RAW_HEADERS } = require('../../../../src/backend/amazon-inbounds/definitions');
const { parseLinkFile, parseRawFile } = require('../../../../src/backend/amazon-inbounds/table-reader');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amazon-inbounds-reader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeCsv(dir, name, lines, { bom = false } = {}) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, (bom ? '﻿' : '') + lines.join('\r\n') + '\r\n', 'utf8');
  return filePath;
}

function writeXlsx(dir, name, rows, { sheetName = 'Sheet1', extraSheets = [] } = {}) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), sheetName);
  for (const [extraName, extraRows] of extraSheets) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(extraRows), extraName);
  const filePath = path.join(dir, name);
  XLSX.writeFile(workbook, filePath);
  return filePath;
}

const RAW_HEADER_LINE = RAW_HEADERS.join(',');
const linkRow = (overrides = {}) => {
  const row = {
    fileName: 'a.csv', storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: 'ST001', shipmentNumber: 'SH001',
    payableInr: 1000, approvedBy: 'Tester', approvedOn: 46270.2305555556, batchNo: '000001', fxRate: 80, usd: 12.5,
    sellerId: 'SELLER001', ref: 20260910, ...overrides
  };
  return [row.fileName, row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber, row.payableInr,
    row.approvedBy, row.approvedOn, row.batchNo, row.fxRate, row.usd, row.sellerId, row.ref];
};

test('csv 与 xlsx 写的同一批数据读出相同的规整值和指纹', (t) => {
  const dir = tempDir(t);
  const csv = parseRawFile(writeCsv(dir, 'a.csv', [
    RAW_HEADER_LINE,
    '1,测试店铺,SELLER001,ST001,SH001,17089.10,Tester,Sep  5 2026  5:32AM',
    '2,"Shop, Two",SELLER002,ST002,SH002,668.3,Tester,Sep  3 2026  6:33PM'
  ], { bom: true }));
  const xlsx = parseRawFile(writeXlsx(dir, 'b.xlsx', [
    [0, ...RAW_HEADERS.slice(1)],
    [1, '测试店铺', 'SELLER001', 'ST001', 'SH001', 17089.1, 'Tester', 'Sep  5 2026  5:32AM'],
    [2, 'Shop, Two', 'SELLER002', 'ST002', 'SH002', 668.3, 'Tester', 'Sep  3 2026  6:33PM']
  ]));

  assert.equal(csv.ok, true, JSON.stringify(csv));
  assert.equal(xlsx.ok, true, JSON.stringify(xlsx));
  assert.deepEqual(csv.rows.map((row) => row.fingerprint), xlsx.rows.map((row) => row.fingerprint));
  assert.deepEqual(csv.rows[0], {
    rowNumber: 2, ordinal: 1, seqText: '1', storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: 'ST001',
    shipmentNumber: 'SH001', payableInr: '17089.1', approvedBy: 'Tester', approvedOnText: 'Sep  5 2026  5:32AM',
    approvedOn: '2026-09-05T05:32:00', fingerprint: csv.rows[0].fingerprint
  });
  assert.equal(csv.rows[1].storeName, 'Shop, Two');
  assert.equal(csv.rows[1].approvedOn, '2026-09-03T18:33:00');
});

test('xlsx 里 Approved_On 是日期单元格时按序号解析，显示文本按关联表格式保存', (t) => {
  const dir = tempDir(t);
  const result = parseRawFile(writeXlsx(dir, 'a.xlsx', [
    [0, ...RAW_HEADERS.slice(1)],
    [1, '测试店铺', 'SELLER001', 'ST001', 'SH001', 100, 'Tester', 46270.2305555556]
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.rows[0].approvedOn, '2026-09-05T05:32:00');
  assert.equal(result.rows[0].approvedOnText, '2026/9/5 5:32 AM');
});

test('整行为空的行跳过，行号仍对应文件里的物理行', (t) => {
  const dir = tempDir(t);
  const result = parseRawFile(writeCsv(dir, 'a.csv', [
    RAW_HEADER_LINE,
    ',,,,,,,',
    '1,测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM',
    '',
    '2,测试店铺,SELLER001,ST002,SH001,200,Tester,Sep  5 2026  5:32AM'
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows.map((row) => [row.rowNumber, row.ordinal]), [[3, 1], [5, 2]]);
});

test('表头缺列、改名、多列或不在第 1 行时拒绝，并指出差异', (t) => {
  const dir = tempDir(t);
  const missingIndex = parseRawFile(writeCsv(dir, 'a.csv', [RAW_HEADERS.slice(1).join(','), '测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM']));
  assert.equal(missingIndex.ok, false);
  assert.match(missingIndex.message, /表头与「Amazon Inbounds单原始表」模板不一致：a\.csv/);
  assert.ok(missingIndex.detailLines.some((line) => line.includes('第 1 列（A）：应为「0」，实际为「StoreName」')), missingIndex.detailLines.join('\n'));
  assert.ok(!missingIndex.detailLines.some((line) => line.includes('模板文件')));

  const renamed = parseRawFile(writeXlsx(dir, 'b.xlsx', [[0, 'Store Name', ...RAW_HEADERS.slice(2)], [1, 'x', 'x', 'x', 'x', 1, 'x', 'Sep  5 2026  5:32AM']]));
  assert.equal(renamed.ok, false);
  assert.ok(renamed.detailLines.some((line) => line.includes('缺少列：StoreName')));

  const extra = parseRawFile(writeCsv(dir, 'c.csv', [`${RAW_HEADER_LINE},Remark`, '1,a,b,c,d,1,e,Sep  5 2026  5:32AM,x']));
  assert.equal(extra.ok, false);
  assert.ok(extra.detailLines.some((line) => line.includes('多出列：Remark')));

  const shifted = parseRawFile(writeCsv(dir, 'd.csv', ['报表标题', RAW_HEADER_LINE, '1,a,b,c,d,1,e,Sep  5 2026  5:32AM']));
  assert.equal(shifted.ok, false);
});

test('只读第一个工作表，其余工作表不参与', (t) => {
  const dir = tempDir(t);
  const result = parseRawFile(writeXlsx(dir, 'a.xlsx', [
    [0, ...RAW_HEADERS.slice(1)],
    [1, '测试店铺', 'SELLER001', 'ST001', 'SH001', 100, 'Tester', 'Sep  5 2026  5:32AM']
  ], { extraSheets: [['备注', [['随便写点什么']]]] }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.rows.length, 1);
});

test('数据行有空值、金额不是数字或时间无法识别时整份拒绝，逐行列出原因', (t) => {
  const dir = tempDir(t);
  const result = parseRawFile(writeCsv(dir, 'a.csv', [
    RAW_HEADER_LINE,
    '1,,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM',
    '2,测试店铺,SELLER001,ST002,SH001,"1,234.50",Tester,Sep  5 2026  5:32AM',
    '3,测试店铺,SELLER001,ST003,SH001,100,Tester,2026年9月5日',
    ',测试店铺,SELLER001,ST004,SH001,-5,Tester,Sep  5 2026  5:32AM'
  ]));
  assert.equal(result.ok, false);
  assert.match(result.message, /数据行校验未通过：a\.csv/);
  assert.deepEqual(result.detailLines, [
    '第 2 行：StoreName 为空',
    '第 3 行：[PayableToMerchant (INR)] 不是数字',
    '第 4 行：Approved_On 无法识别为时间'
  ]);
});

test('序号列为空、金额为 0 或负数的行照常读入', (t) => {
  const dir = tempDir(t);
  const result = parseRawFile(writeCsv(dir, 'a.csv', [
    RAW_HEADER_LINE,
    ',测试店铺,SELLER001,ST001,SH001,-5.50,Tester,Sep  5 2026  5:32AM',
    '2,测试店铺,SELLER001,ST002,SH001,0,Tester,Sep  5 2026  5:32AM'
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows.map((row) => row.payableInr), ['-5.5', '0']);
});

test('csv 不是 UTF-8 编码（如 GBK 的中文店铺名）时拒绝并指出行与列，不把替换符存进去', (t) => {
  const dir = tempDir(t);
  const filePath = path.join(dir, 'gbk.csv');
  fs.writeFileSync(filePath, Buffer.concat([
    Buffer.from(`${RAW_HEADER_LINE}\r\n1,`, 'latin1'),
    Buffer.from([0xb5, 0xea, 0xc6, 0xcc]), // GBK 的「店铺」
    Buffer.from(',SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM\r\n', 'latin1')
  ]));
  const result = parseRawFile(filePath);
  assert.equal(result.ok, false);
  assert.match(result.message, /数据行校验未通过：gbk\.csv/);
  assert.deepEqual(result.detailLines, ['第 2 行：StoreName 含无法识别的字符，请把文件另存为 UTF-8 编码的 csv 或 xlsx']);

  // 带或不带 BOM 的 UTF-8 都照常读入。
  for (const bom of [false, true]) {
    const ok = parseRawFile(writeCsv(dir, `utf8-${bom}.csv`, [RAW_HEADER_LINE, '1,测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM'], { bom }));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.rows[0].storeName, '测试店铺');
  }
});

test('只有表头、空文件、扩展名不支持、内容不是 xlsx 时拒绝', (t) => {
  const dir = tempDir(t);
  assert.match(parseRawFile(writeCsv(dir, 'a.csv', [RAW_HEADER_LINE])).message, /文件没有数据行/);
  const empty = path.join(dir, 'empty.csv');
  fs.writeFileSync(empty, '');
  assert.match(parseRawFile(empty).message, /文件为空/);
  const xls = path.join(dir, 'a.xls');
  fs.writeFileSync(xls, 'x');
  assert.match(parseRawFile(xls).message, /只支持 csv、xlsx 文件/);
  const fake = path.join(dir, 'fake.xlsx');
  fs.writeFileSync(fake, 'not-an-xlsx-file');
  assert.match(parseRawFile(fake).message, /不是有效的 xlsx 文件/);
});

test('回导的关联表：数值写的 Batch #、Ref 规整成文本，日期按序号解析', (t) => {
  const dir = tempDir(t);
  const result = parseLinkFile(writeXlsx(dir, 'link.xlsx', [
    LINK_HEADERS,
    linkRow(),
    linkRow({ statementNumber: 'ST002', batchNo: 41800, payableInr: '2000.50', approvedOn: '2026/9/3 6:33 PM', usd: 25.01 })
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows[0], {
    rowNumber: 2, fileName: 'a.csv', storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: 'ST001',
    shipmentNumber: 'SH001', payableInr: '1000', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00',
    batchNo: '000001', fxRate: '80', usd: '12.5', sellerId: 'SELLER001', ref: '20260910'
  });
  assert.equal(result.rows[1].batchNo, '041800');
  assert.equal(result.rows[1].payableInr, '2000.5');
  assert.equal(result.rows[1].approvedOn, '2026-09-03T18:33:00');
});

test('回导的关联表：任一字段为空、格式不对或 Batch # 重复时整份拒绝', (t) => {
  const dir = tempDir(t);
  const result = parseLinkFile(writeXlsx(dir, 'link.xlsx', [
    LINK_HEADERS,
    linkRow({ sellerId: '' }),
    linkRow({ batchNo: '000002', fxRate: 0 }),
    linkRow({ batchNo: 'B00003', ref: '2026-09-10', usd: 'n/a', approvedOn: 'someday' }),
    linkRow({ batchNo: '000004' }),
    linkRow({ batchNo: 4 }),
    linkRow({ batchNo: '000007', usd: 12.5099 }),
    linkRow({ batchNo: '000008', usd: '12.50' })
  ]));
  assert.equal(result.ok, false);
  assert.match(result.message, /关联表校验未通过：link\.xlsx/);
  assert.deepEqual(result.detailLines, [
    '第 2 行：Seller ID 为空',
    '第 3 行：FX Rate 须为大于 0 的数字',
    '第 4 行：Approved_On 不是有效的日期时间；Batch # 须为 6 位数字；USD 不是数字；Ref 须为 8 位数字',
    '第 6 行：Batch # 000004 与第 5 行重复',
    '第 7 行：USD 最多 2 位小数'
  ]);
});

test('回导的关联表只接受 xlsx，表头须与关联表模板一致，不能没有数据行', (t) => {
  const dir = tempDir(t);
  assert.match(parseLinkFile(writeCsv(dir, 'link.csv', [LINK_HEADERS.join(',')])).message, /只支持 xlsx 文件/);
  const wrong = parseLinkFile(writeXlsx(dir, 'raw.xlsx', [[0, ...RAW_HEADERS.slice(1)], [1, 'a', 'b', 'c', 'd', 1, 'e', 'Sep  5 2026  5:32AM']]));
  assert.match(wrong.message, /表头与「Amazon Inbounds单关联表」模板不一致/);
  assert.match(parseLinkFile(writeXlsx(dir, 'empty.xlsx', [LINK_HEADERS])).message, /文件没有数据行/);
});
