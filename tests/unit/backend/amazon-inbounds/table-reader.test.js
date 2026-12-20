'use strict';

// Amazon Inbounds单管理：原始表（csv / xlsx）与回导关联表的读取、表头校验、数据行校验。
// 时区固定为非 UTC：日期的读取不能随本机时区变化。
process.env.TZ = 'America/Los_Angeles';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Readable } = require('node:stream');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const JSZip = require('jszip');
const XLSX = require('xlsx');

const { LINK_HEADERS, MAX_DATA_ROWS, RAW_HEADERS } = require('../../../../src/backend/amazon-inbounds/definitions');
const { parseLinkFile, parseRawFile } = require('../../../../src/backend/amazon-inbounds/table-reader');
const { parseApprovedOnText } = require('../../../../src/backend/amazon-inbounds/values');
const { findConditionalNumberFormatCells } = require('../../../../src/backend/amazon-inbounds/conditional-number-format');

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

// cells：按单元格地址覆盖（如 { C2: { t: 'n', v: 123, z: '000000' } }）。
function writeXlsx(dir, name, rows, { sheetName = 'Sheet1', extraSheets = [], cells = {} } = {}) {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  Object.assign(sheet, cells);
  XLSX.utils.book_append_sheet(workbook, sheet, sheetName);
  for (const [extraName, extraRows] of extraSheets) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(extraRows), extraName);
  const filePath = path.join(dir, name);
  XLSX.writeFile(workbook, filePath);
  return filePath;
}

// 直接改第一个工作表的 XML：用来造出读取库自己写不出来、但别的程序会生成的文件。
async function rewriteSheetXml(filePath, transform) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const entry = 'xl/worksheets/sheet1.xml';
  const before = await zip.file(entry).async('string');
  const after = transform(before);
  assert.notEqual(after, before, '工作表 XML 没有被改动，用例的替换没有命中');
  zip.file(entry, after);
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
  return filePath;
}

const RAW_HEADER_LINE = RAW_HEADERS.join(',');
const RAW_HEADER_ROW = [0, ...RAW_HEADERS.slice(1)];
const rawRow = (overrides = {}) => {
  const row = {
    seq: 1, storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: 'ST001', shipmentNumber: 'SH001',
    payableInr: 100, approvedBy: 'Tester', approvedOn: 'Sep  5 2026  5:32AM', ...overrides
  };
  return [row.seq, row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber, row.payableInr, row.approvedBy, row.approvedOn];
};
// 关联表一行：默认是 v3.2.33 起的写法，Ref（文本）= 制单日期 LINK_DATE + 4 位当天序号 seq + "-" + 文件名后 6 位，
//   Batch # = 文件名后 6 位。给了 batchNo 就是 Batch # 列原样写的内容；给了 ref 就不再按 seq 拼。
const LINK_DATE = '20261210';
const linkRow = ({ seq = '0001', ...overrides } = {}) => {
  const row = {
    fileName: 'PS-100001.csv', storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: 'ST001', shipmentNumber: 'SH001',
    payableInr: 1000, approvedBy: 'Tester', approvedOn: 46270.2305555556, batchNo: '100001', fxRate: 80, usd: 12.5,
    sellerId: 'SELLER001', ref: `${LINK_DATE}${seq}-100001`, ...overrides
  };
  return [row.fileName, row.storeName, row.amazonSellerId, row.statementNumber, row.shipmentNumber, row.payableInr,
    row.approvedBy, row.approvedOn, row.batchNo, row.fxRate, row.usd, row.sellerId, row.ref];
};

test('csv 与 xlsx 写的同一批数据读出相同的规整值和指纹', async (t) => {
  const dir = tempDir(t);
  const csv = await parseRawFile(writeCsv(dir, 'a-100001.csv', [
    RAW_HEADER_LINE,
    '1,测试店铺,SELLER001,ST001,SH001,17089.10,Tester,Sep  5 2026  5:32AM',
    '2,"Shop, Two",SELLER002,ST002,SH002,668.3,Tester,Sep  3 2026  6:33PM'
  ], { bom: true }));
  const xlsx = await parseRawFile(writeXlsx(dir, 'b-100001.xlsx', [
    RAW_HEADER_ROW,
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

test('xlsx 里 Approved_On 是日期序号时按序号解析；带秒的时间存下来的文本能原样读回', async (t) => {
  const dir = tempDir(t);
  const result = await parseRawFile(writeXlsx(dir, 'a-100001.xlsx', [
    RAW_HEADER_ROW,
    rawRow({ approvedOn: 46270.2305555556 }),
    rawRow({ seq: 2, statementNumber: 'ST002', approvedOn: 46270 + (9 * 3600 + 13 * 60 + 42) / 86400 })
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.rows[0].approvedOn, '2026-09-05T05:32:00');
  assert.equal(result.rows[0].approvedOnText, '2026/9/5 5:32 AM');
  assert.equal(result.rows[1].approvedOn, '2026-09-05T09:13:42');
  assert.equal(result.rows[1].approvedOnText, '2026/9/5 9:13:42 AM');
  for (const row of result.rows) assert.equal(parseApprovedOnText(row.approvedOnText), row.approvedOn);
});

test('ISO 日期单元格按文件里写的年月日时分秒读，不随本机时区偏移，与同一时间的 csv 指纹相同', async (t) => {
  const dir = tempDir(t);
  const filePath = await rewriteSheetXml(
    writeXlsx(dir, 'iso-100001.xlsx', [RAW_HEADER_ROW, rawRow({ approvedOn: 46270.5 })]),
    (xml) => xml.replace(/<c r="H2"[^>]*>.*?<\/c>/, '<c r="H2" t="d"><v>2026-12-08T09:13:42</v></c>')
  );
  const xlsx = await parseRawFile(filePath);
  assert.equal(xlsx.ok, true, JSON.stringify(xlsx));
  assert.equal(xlsx.rows[0].approvedOn, '2026-12-08T09:13:42');

  const csv = await parseRawFile(writeCsv(dir, 'iso-100001.csv', [RAW_HEADER_LINE, '1,测试店铺,SELLER001,ST001,SH001,100,Tester,2026-12-08 09:13:42']));
  assert.equal(csv.ok, true, JSON.stringify(csv));
  assert.equal(csv.rows[0].fingerprint, xlsx.rows[0].fingerprint);
});

test('文件声明的使用范围比实际数据小时，范围之外的行照样读入', async (t) => {
  const dir = tempDir(t);
  const filePath = await rewriteSheetXml(
    writeXlsx(dir, 'dimension-100001.xlsx', [RAW_HEADER_ROW, rawRow(), rawRow({ seq: 2, statementNumber: 'ST002' })]),
    (xml) => xml.replace(/<dimension ref="[^"]*"\/>/, '<dimension ref="A1:H2"/>')
  );
  const result = await parseRawFile(filePath);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows.map((row) => row.statementNumber), ['ST001', 'ST002']);

  const link = await parseLinkFile(await rewriteSheetXml(
    writeXlsx(dir, 'link.xlsx', [LINK_HEADERS, linkRow(), linkRow({ seq: '0002' })]),
    (xml) => xml.replace(/<dimension ref="[^"]*"\/>/, '<dimension ref="A1:M2"/>')
  ));
  assert.equal(link.ok, true, JSON.stringify(link));
  assert.deepEqual(link.rows.map((row) => row.batchNo), ['0001', '0002']);
});

test('标识列是数值：常规格式按数值写法读；带数字格式、显示值与数值不同的拒绝，不猜哪个才是标识', async (t) => {
  const dir = tempDir(t);
  const plain = await parseRawFile(writeXlsx(dir, 'plain-100001.xlsx', [RAW_HEADER_ROW, rawRow({ amazonSellerId: 123456789012, shipmentNumber: 42 })]));
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.equal(plain.rows[0].amazonSellerId, '123456789012');
  assert.equal(plain.rows[0].shipmentNumber, '42');

  const padded = await parseRawFile(writeXlsx(dir, 'padded-100001.xlsx', [RAW_HEADER_ROW, rawRow()], { cells: { C2: { t: 'n', v: 123, z: '000000' } } }));
  assert.equal(padded.ok, false);
  assert.deepEqual(padded.detailLines, [
    '第 2 行：Amazon SellerID 是带数字格式的数值（显示为 000123，实际值是 123），请把该单元格改成文本后再导入'
  ]);

  // 格式不改变显示的（0）照常读入。
  const same = await parseRawFile(writeXlsx(dir, 'same-100001.xlsx', [RAW_HEADER_ROW, rawRow()], { cells: { C2: { t: 'n', v: 123, z: '0' } } }));
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(same.rows[0].amazonSellerId, '123');

  const link = await parseLinkFile(writeXlsx(dir, 'link.xlsx', [LINK_HEADERS, linkRow()], { cells: { L2: { t: 'n', v: 7, z: '000' } } }));
  assert.equal(link.ok, false);
  assert.match(link.detailLines[0], /^第 2 行：Seller ID 是带数字格式的数值（显示为 007，实际值是 7）/);
});

// 给第一个工作表加一条条件格式（sqref 区域、差异格式的内容），差异格式写进样式表。
async function addConditionalFormat(filePath, { sqref, dxf }) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const styles = await zip.file('xl/styles.xml').async('string');
  assert.ok(styles.includes('<dxfs count="0"/>'), '样式表里应有空的差异格式表');
  zip.file('xl/styles.xml', styles.replace('<dxfs count="0"/>', `<dxfs count="1"><dxf>${dxf}</dxf></dxfs>`));
  const sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.ok(sheet.includes('</sheetData>'));
  zip.file('xl/worksheets/sheet1.xml', sheet.replace('</sheetData>', `</sheetData><conditionalFormatting sqref="${sqref}">`
    + '<cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>0</formula></cfRule></conditionalFormatting>'));
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
  return filePath;
}

test('标识列的数值落在会改数字显示的条件格式里：显示的可能不是实际值，拒绝；条件格式不改数字格式、或不覆盖标识的照常读', async (t) => {
  // release/v3.2.26 集成审查第 3 轮：条件格式把 123 显示成 000123 时，此前读入 123 并写进结果表的收款标识
  const dir = tempDir(t);
  const PADDED = '<numFmt numFmtId="164" formatCode="000000"/>';
  const FILL_ONLY = '<fill><patternFill patternType="solid"><bgColor rgb="FFFFC7CE"/></patternFill></fill>';
  const rawRows = () => [RAW_HEADER_ROW, rawRow({ amazonSellerId: 123 }), rawRow({ seq: 2, statementNumber: 'ST002', amazonSellerId: 'SELLER002' })];

  const padded = await parseRawFile(await addConditionalFormat(writeXlsx(dir, 'padded-100001.xlsx', rawRows()), { sqref: 'C2:C3', dxf: PADDED }));
  assert.equal(padded.ok, false);
  assert.deepEqual(padded.detailLines, [
    '第 2 行：Amazon SellerID 是数值，所在单元格设了会改变数字显示的条件格式，Excel 里看到的可能不是实际值，请把该单元格改成文本后再导入'
  ]);

  // 只改底色的条件格式、改数字格式但只覆盖金额列的条件格式：照常读入
  const fill = await parseRawFile(await addConditionalFormat(writeXlsx(dir, 'fill-100001.xlsx', rawRows()), { sqref: 'C2:C3', dxf: FILL_ONLY }));
  assert.equal(fill.ok, true, JSON.stringify(fill));
  assert.deepEqual(fill.rows.map((row) => row.amazonSellerId), ['123', 'SELLER002']);
  const amount = await parseRawFile(await addConditionalFormat(writeXlsx(dir, 'amount-100001.xlsx', rawRows()), { sqref: 'F2:F3', dxf: PADDED }));
  assert.equal(amount.ok, true, JSON.stringify(amount));

  // 标识是文本时不受条件格式影响
  const text = await parseRawFile(await addConditionalFormat(writeXlsx(dir, 'text-100001.xlsx', [RAW_HEADER_ROW, rawRow({ amazonSellerId: '123' })]), {
    sqref: 'C2', dxf: PADDED
  }));
  assert.equal(text.ok, true, JSON.stringify(text));
  assert.equal(text.rows[0].amazonSellerId, '123');

  // 回导的关联表同样核对（Seller ID 列）
  const link = await parseLinkFile(await addConditionalFormat(writeXlsx(dir, 'link.xlsx', [LINK_HEADERS, linkRow({ sellerId: 7 })]), {
    sqref: 'L2', dxf: PADDED
  }));
  assert.equal(link.ok, false);
  assert.match(link.detailLines[0], /^第 2 行：Seller ID 是数值，所在单元格设了会改变数字显示的条件格式/);
});

test('条件格式核对：工作表很大、分多段读入时照样找到 sheetData 之后的条件格式；读不到工作表时全部按无法确认返回', async (t) => {
  const dir = tempDir(t);
  const rows = [RAW_HEADER_ROW];
  for (let index = 1; index <= 4000; index += 1) rows.push(rawRow({ seq: index, statementNumber: `ST${String(index).padStart(6, '0')}`, amazonSellerId: index }));
  const filePath = await addConditionalFormat(writeXlsx(dir, 'large.xlsx', rows), {
    sqref: 'C2:C4001', dxf: '<numFmt numFmtId="164" formatCode="000000"/>'
  });
  const sheetSize = (await (await JSZip.loadAsync(fs.readFileSync(filePath))).file('xl/worksheets/sheet1.xml').async('string')).length;
  assert.ok(sheetSize > 512 * 1024, `工作表 XML 应超过一个读取分片：${sheetSize}`);
  const cells = [{ rowNumber: 2, column: 2 }, { rowNumber: 4001, column: 2 }, { rowNumber: 4001, column: 5 }, { rowNumber: 4002, column: 2 }];
  assert.deepEqual(await findConditionalNumberFormatCells(filePath, 'xl/worksheets/sheet1.xml', cells), {
    cells: cells.slice(0, 2),
    uncertain: false
  });
  assert.deepEqual(await findConditionalNumberFormatCells(filePath, 'xl/worksheets/missing.xml', cells.slice(0, 1)), {
    cells: cells.slice(0, 1),
    uncertain: true
  });
});

test('金额：数值单元格里同一个数的 17 位写法照常读，带计算尾差的拒绝；文本超过 15 位有效数字的拒绝', async (t) => {
  const dir = tempDir(t);
  // Excel 存文件时把 1.1、668.3 写成 17 位的样子，还是同一个数。
  const excelStyle = await parseRawFile(await rewriteSheetXml(
    writeXlsx(dir, 'excel-style-100001.xlsx', [RAW_HEADER_ROW, rawRow({ payableInr: 1.1 }), rawRow({ seq: 2, statementNumber: 'ST002', payableInr: 668.3 })]),
    (xml) => {
      assert.ok(xml.includes('<v>1.1</v>') && xml.includes('<v>668.3</v>'));
      return xml.replace('<v>1.1</v>', '<v>1.1000000000000001</v>').replace('<v>668.3</v>', '<v>668.29999999999995</v>');
    }
  ));
  assert.equal(excelStyle.ok, true, JSON.stringify(excelStyle));
  assert.deepEqual(excelStyle.rows.map((row) => row.payableInr), ['1.1', '668.3']);

  // 公式带出来的尾差（0.1+0.2 存的不是 0.3）：分不清是尾差还是真的更长，不收，告诉用户怎么处理。
  const noisy = await parseRawFile(writeXlsx(dir, 'noisy-100001.xlsx', [RAW_HEADER_ROW, rawRow({ payableInr: 0.1 + 0.2 })]));
  assert.equal(noisy.ok, false);
  assert.deepEqual(noisy.detailLines, ['第 2 行：[PayableToMerchant (INR)] 超过 15 位有效数字（单元格里的数比显示出来的长，可能带着公式的计算尾差），请用 ROUND 取整或重新输入后再导入']);

  const huge = await parseRawFile(writeCsv(dir, 'huge-100001.csv', [
    RAW_HEADER_LINE,
    '1,测试店铺,SELLER001,ST001,SH001,90071992547409.93,Tester,Sep  5 2026  5:32AM',
    '2,测试店铺,SELLER001,ST002,SH001,900719925474099.25,Tester,Sep  5 2026  5:32AM',
    '3,测试店铺,SELLER001,ST003,SH001,9007199254740.93,Tester,Sep  5 2026  5:32AM'
  ]));
  assert.equal(huge.ok, false);
  assert.deepEqual(huge.detailLines, [
    '第 2 行：[PayableToMerchant (INR)] 超过 15 位有效数字，Excel 无法精确保存',
    '第 3 行：[PayableToMerchant (INR)] 超过 15 位有效数字，Excel 无法精确保存'
  ]);
});

test('金额、汇率、USD 要能写成 Excel 数值再读回来：数值过大或小数位过多的在导入时就拒绝', async (t) => {
  const dir = tempDir(t);
  const tail = 'Tester,Sep  5 2026  5:32AM';
  const wide = await parseRawFile(writeCsv(dir, 'wide-100001.csv', [
    RAW_HEADER_LINE,
    `1,测试店铺,SELLER001,ST001,SH001,1${'0'.repeat(64)},${tail}`,
    `2,测试店铺,SELLER001,ST002,SH001,1${'0'.repeat(309)},${tail}`,
    `3,测试店铺,SELLER001,ST003,SH001,1000000000000000,${tail}`,
    `4,测试店铺,SELLER001,ST004,SH001,0.0000000000000001,${tail}`,
    `5,测试店铺,SELLER001,ST005,SH001,999999999999999,${tail}`,
    `6,测试店铺,SELLER001,ST006,SH001,0.000000000000001,${tail}`
  ]));
  assert.equal(wide.ok, false);
  const outOfRange = (row, header) => `第 ${row} 行：${header} 超出可保存的数值范围（整数、小数部分各最多 15 位）`;
  assert.deepEqual(wide.detailLines, [2, 3, 4, 5].map((row) => outOfRange(row, '[PayableToMerchant (INR)]')));

  const numeric = await parseRawFile(writeXlsx(dir, 'numeric-100001.xlsx', [
    RAW_HEADER_ROW, rawRow({ payableInr: 1e20 }), rawRow({ statementNumber: 'ST002', payableInr: 1e300 }),
    rawRow({ statementNumber: 'ST003', payableInr: 1e-16 }), rawRow({ statementNumber: 'ST004', payableInr: 999999999999999 })
  ]));
  assert.deepEqual(numeric.detailLines, [2, 3, 4].map((row) => outOfRange(row, '[PayableToMerchant (INR)]')));

  const link = await parseLinkFile(writeXlsx(dir, 'link.xlsx', [LINK_HEADERS, linkRow({ usd: 1e20 }), linkRow({ seq: '0002', payableInr: '1' + '0'.repeat(70) })]));
  assert.deepEqual(link.detailLines, [outOfRange(2, 'USD'), outOfRange(3, '[PayableToMerchant (INR)]')]);
});

test('xlsx 数值单元格里比 15 位有效数字还长的金额拒绝，不取整后入账：大金额上只差一个浮点间隔也会改掉整分', async (t) => {
  const dir = tempDir(t);
  const result = await parseRawFile(writeXlsx(dir, 'precise-100001.xlsx', [
    RAW_HEADER_ROW,
    rawRow({ payableInr: 12345678901234.56 }),
    // 这个量级相邻两个浮点数差 0.015625：取 15 位会读成 100000000000000。
    rawRow({ statementNumber: 'ST002', payableInr: 99999999999999.99 }),
    rawRow({ statementNumber: 'ST003', payableInr: 1234567890123.45 })
  ]));
  assert.equal(result.ok, false);
  assert.deepEqual(result.detailLines, [
    '第 2 行：[PayableToMerchant (INR)] 超过 15 位有效数字（单元格里的数比显示出来的长，可能带着公式的计算尾差），请用 ROUND 取整或重新输入后再导入',
    '第 3 行：[PayableToMerchant (INR)] 超过 15 位有效数字（单元格里的数比显示出来的长，可能带着公式的计算尾差），请用 ROUND 取整或重新输入后再导入'
  ]);

  const link = await parseLinkFile(writeXlsx(dir, 'link.xlsx', [
    LINK_HEADERS,
    linkRow({ usd: 99999999999999.99 }),
    linkRow({ seq: '0002', fxRate: 1.234567890123456 }),
    linkRow({ seq: '0003', payableInr: 99999999999999.99 })
  ]));
  assert.deepEqual(link.detailLines, [
    '第 2 行：USD 超过 15 位有效数字（单元格里的数比显示出来的长，可能带着公式的计算尾差），请用 ROUND 取整或重新输入后再导入',
    '第 3 行：FX Rate 超过 15 位有效数字（单元格里的数比显示出来的长，可能带着公式的计算尾差），请用 ROUND 取整或重新输入后再导入',
    '第 4 行：[PayableToMerchant (INR)] 超过 15 位有效数字（单元格里的数比显示出来的长，可能带着公式的计算尾差），请用 ROUND 取整或重新输入后再导入'
  ]);
});

test('Approved_On 同一时刻写成日期序号和 ISO 日期单元格读出来是同一秒，指纹相同', async (t) => {
  const dir = tempDir(t);
  // 2026-09-05 的 00:00:13.5、00:00:00.5、23:59:59.5（进到第二天）。
  const moments = [['46270.00015625', '2026-09-05T00:00:13.500'], [String(46270 + 0.5 / 86400), '2026-09-05T00:00:00.500'], [String(46270 + 86399.5 / 86400), '2026-09-05T23:59:59.500']];
  const rows = [RAW_HEADER_ROW, ...moments.map((_item, index) => rawRow({ seq: index + 1, statementNumber: `ST00${index + 1}`, approvedOn: 1 }))];
  const cell = (index, inner) => (xml) => xml.replace(new RegExp(`<c r="H${index + 2}"[^>]*>.*?</c>`), inner);
  const rewrite = (name, build) => rewriteSheetXml(writeXlsx(dir, name, rows), (xml) => moments.reduce((out, moment, index) => cell(index, build(moment, index))(out), xml));
  const serial = await parseRawFile(await rewrite('serial-100001.xlsx', ([number], index) => `<c r="H${index + 2}"><v>${number}</v></c>`));
  const iso = await parseRawFile(await rewrite('iso-100001.xlsx', ([, text], index) => `<c r="H${index + 2}" t="d"><v>${text}</v></c>`));
  assert.equal(serial.ok, true, JSON.stringify(serial));
  assert.equal(iso.ok, true, JSON.stringify(iso));
  assert.deepEqual(serial.rows.map((row) => row.approvedOn), ['2026-09-05T00:00:14', '2026-09-05T00:00:01', '2026-09-06T00:00:00']);
  assert.deepEqual(iso.rows.map((row) => row.approvedOn), serial.rows.map((row) => row.approvedOn));
  assert.deepEqual(iso.rows.map((row) => row.fingerprint), serial.rows.map((row) => row.fingerprint));
});

test('关联表的 File Name 按原样读，不去首尾空格（库里存的是原始文件的实际文件名）；其余列照常去空格', async (t) => {
  const dir = tempDir(t);
  const result = await parseLinkFile(writeXlsx(dir, 'spaces.xlsx', [
    LINK_HEADERS,
    linkRow({ fileName: ' PS 01.csv ', storeName: '  测试店铺  ', sellerId: ' SELLER001 ' }),
    linkRow({ seq: '0002', fileName: 'PS.csv' })
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows.map((row) => row.fileName), [' PS 01.csv ', 'PS.csv']);
  assert.deepEqual([result.rows[0].storeName, result.rows[0].sellerId], ['测试店铺', 'SELLER001']);
  // 只有空格的仍然算空。
  const blank = await parseLinkFile(writeXlsx(dir, 'blank.xlsx', [LINK_HEADERS, linkRow({ fileName: '   ' })]));
  assert.deepEqual(blank.detailLines, ['第 2 行：File Name 为空']);
});

test('数值写的标识：15 位有效数字以内的按那个数读，Excel 的 17 位写法与 csv 里写的是同一个标识；更长的拒绝并提示改成文本', async (t) => {
  const dir = tempDir(t);
  const result = await parseRawFile(writeXlsx(dir, 'ids-100001.xlsx', [
    RAW_HEADER_ROW,
    rawRow({ amazonSellerId: 123456789012346 }),
    rawRow({ amazonSellerId: 12.5, statementNumber: 'ST003' })
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows.map((row) => row.amazonSellerId), ['123456789012346', '12.5']);

  // 店铺名写成 1.1：Excel 存成 1.1000000000000001，csv 里是 1.1。两份文件是同一批数据，指纹要相同，否则会被当成新数据再制一次单。
  const fromCsv = await parseRawFile(writeCsv(dir, 'decimal-100001.csv', [RAW_HEADER_LINE, '1,1.1,SELLER001,ST001,668.3,100,Tester,Sep  5 2026  5:32AM']));
  const fromXlsx = await parseRawFile(await rewriteSheetXml(
    writeXlsx(dir, 'decimal-100001.xlsx', [RAW_HEADER_ROW, rawRow({ storeName: 1.1, shipmentNumber: 668.3 })]),
    (xml) => xml.replace('<v>1.1</v>', '<v>1.1000000000000001</v>').replace('<v>668.3</v>', '<v>668.29999999999995</v>')
  ));
  assert.equal(fromXlsx.ok, true, JSON.stringify(fromXlsx));
  assert.deepEqual([fromXlsx.rows[0].storeName, fromXlsx.rows[0].shipmentNumber], ['1.1', '668.3']);
  assert.equal(fromXlsx.rows[0].fingerprint, fromCsv.rows[0].fingerprint);

  // 超过 15 位有效数字的数值标识说不清原来写的是什么：不取近似（只在第 16 位以后不同的两个标识不能读成同一个），
  //   也不照抄文件里的长写法（同一个数换个程序保存，写法就变了）。
  const long = await parseRawFile(writeXlsx(dir, 'long-100001.xlsx', [
    RAW_HEADER_ROW,
    rawRow({ amazonSellerId: 1234567890123456 }),
    rawRow({ amazonSellerId: 123456789012345.5, statementNumber: 'ST002' }),
    rawRow({ shipmentNumber: 0.1 + 0.2, statementNumber: 'ST003' })
  ]));
  assert.equal(long.ok, false);
  assert.deepEqual(long.detailLines, [
    '第 2 行：Amazon SellerID 是超过 15 位有效数字的数值，无法确定原来的写法，请把该单元格改成文本后再导入',
    '第 3 行：Amazon SellerID 是超过 15 位有效数字的数值，无法确定原来的写法，请把该单元格改成文本后再导入',
    '第 4 行：ShipmentNumber 是超过 15 位有效数字的数值，无法确定原来的写法，请把该单元格改成文本后再导入'
  ]);
  // 16 位编号粘进常规格式的单元格：Excel 只留 15 位有效数字，存成 1234567890123450。存下来的数在 15 位有效数字以内，
  //   但整数部分 16 位，同样说不清原来写的是什么（release/v3.2.26 Codex 第 1 轮）。
  const truncated = await parseRawFile(writeXlsx(dir, 'truncated-100001.xlsx', [
    RAW_HEADER_ROW,
    rawRow({ amazonSellerId: 1234567890123450 }),
    rawRow({ statementNumber: 1e15 })
  ]));
  assert.equal(truncated.ok, false);
  assert.deepEqual(truncated.detailLines, [
    '第 2 行：Amazon SellerID 是超过 15 位有效数字的数值，无法确定原来的写法，请把该单元格改成文本后再导入',
    '第 3 行：StatementNumber 是超过 15 位有效数字的数值，无法确定原来的写法，请把该单元格改成文本后再导入'
  ]);
  // 整数部分 15 位的数值标识照常读；只看整数部分，小数位多但有效数字在 15 位以内的（1E-16）同样照常读（集成审查第 2 轮）。
  const fifteen = await parseRawFile(writeXlsx(dir, 'fifteen-100001.xlsx', [
    RAW_HEADER_ROW,
    rawRow({ amazonSellerId: 123456789012340 }),
    rawRow({ storeName: 1e-16, statementNumber: 'ST002' })
  ]));
  assert.equal(fifteen.ok, true, JSON.stringify(fifteen));
  assert.deepEqual(fifteen.rows.map((row) => [row.amazonSellerId, row.storeName]), [
    ['123456789012340', '测试店铺'],
    ['SELLER001', '0.0000000000000001']
  ]);
  // 写成文本的长标识照常读。
  const asText = await parseRawFile(writeXlsx(dir, 'text-100001.xlsx', [RAW_HEADER_ROW, rawRow({ amazonSellerId: '1234567890123456' })]));
  assert.equal(asText.rows[0].amazonSellerId, '1234567890123456');

  // 回导的关联表同一个口径。
  const link = await parseLinkFile(await rewriteSheetXml(
    writeXlsx(dir, 'link.xlsx', [LINK_HEADERS, linkRow({ sellerId: 1.1 }), linkRow({ seq: '0002', sellerId: 1234567890123456 })]),
    (xml) => xml.replace('<v>1.1</v>', '<v>1.1000000000000001</v>')
  ));
  assert.deepEqual(link.detailLines, ['第 3 行：Seller ID 是超过 15 位有效数字的数值，无法确定原来的写法，请把该单元格改成文本后再导入']);
  const linkTruncated = await parseLinkFile(writeXlsx(dir, 'link-truncated.xlsx', [LINK_HEADERS, linkRow({ sellerId: 1234567890123450 })]));
  assert.deepEqual(linkTruncated.detailLines, ['第 2 行：Seller ID 是超过 15 位有效数字的数值，无法确定原来的写法，请把该单元格改成文本后再导入']);
  const linkOk = await parseLinkFile(await rewriteSheetXml(
    writeXlsx(dir, 'link-ok.xlsx', [LINK_HEADERS, linkRow({ sellerId: 1.1 })]),
    (xml) => xml.replace('<v>1.1</v>', '<v>1.1000000000000001</v>')
  ));
  assert.equal(linkOk.rows[0].sellerId, '1.1');
});

test('数值单元格的原文比浮点数能表示的还长时拒绝：转成数值时后面的数字已经丢了，不能当成整齐的数读入', async (t) => {
  const dir = tempDir(t);
  const withLexical = (name, lexical) => rewriteSheetXml(
    writeXlsx(dir, name, [RAW_HEADER_ROW, rawRow({ payableInr: 7 })]),
    (xml) => xml.replace('<v>7</v>', `<v>${lexical}</v>`)
  );
  for (const lexical of ['500000000000000.01', '1.100000000000000044', '100.00000000000000001']) {
    const result = await parseRawFile(await withLexical('long-100001.xlsx', lexical));
    assert.equal(result.ok, false, lexical);
    assert.deepEqual(result.detailLines, ['第 2 行：[PayableToMerchant (INR)] 超过 15 位有效数字（单元格里的数比显示出来的长，可能带着公式的计算尾差），请用 ROUND 取整或重新输入后再导入'], lexical);
  }
  // 同一个数的 15、16、17 位写法和指数写法照常读。
  for (const [lexical, expected] of [['500000000000000', '500000000000000'], ['5E+14', '500000000000000'], ['1.100000000000000', '1.1'], ['1.1000000000000001', '1.1'], ['1.10000000000000', '1.1']]) {
    const result = await parseRawFile(await withLexical('fine-100001.xlsx', lexical));
    assert.equal(result.ok, true, `${lexical} ${JSON.stringify(result.detailLines)}`);
    assert.equal(result.rows[0].payableInr, expected, lexical);
  }
});

test('写成 Excel 再读回来会变的文本拒绝入库：字面的 _xHHHH 后面紧跟控制字符', async (t) => {
  const dir = tempDir(t);
  const result = await parseRawFile(writeCsv(dir, 'escape-100001.csv', [
    RAW_HEADER_LINE,
    '1,测试店铺,"REF_x0041\rX",ST001,SH001,100,Tester,Sep  5 2026  5:32AM',
    '2,测试店铺,"REF_x0041_\rX",ST002,SH001,100,Tester,Sep  5 2026  5:32AM',
    '3,测试店铺,"REF_x004\rX",ST003,SH001,100,Tester,Sep  5 2026  5:32AM'
  ]));
  assert.equal(result.ok, false);
  assert.deepEqual(result.detailLines, ['第 2 行：Amazon SellerID 含 Excel 无法原样保存的字符组合（_x 加 4 位十六进制的写法后面紧跟控制字符）']);
});

test('文本公式读出来是空的（结果为空或没有计算结果）不当成空白：首列序号、模板之外的列都报出来', async (t) => {
  const dir = tempDir(t);
  const filePath = await rewriteSheetXml(
    writeXlsx(dir, 'strformula-100001.xlsx', [RAW_HEADER_ROW, rawRow(), [...rawRow({ seq: 2, statementNumber: 'ST002' }), 'x'], rawRow({ seq: 3, statementNumber: 'ST003' })]),
    (xml) => xml.replace(/<c r="A2"[^>]*>.*?<\/c>/, '<c r="A2" t="str"><f>B2&amp;""</f></c>')
      .replace(/<c r="I3"[^>]*>.*?<\/c>/, '<c r="I3" t="str"><f>B3</f><v></v></c>')
  );
  const result = await parseRawFile(filePath);
  assert.equal(result.ok, false);
  assert.deepEqual(result.detailLines, [
    '第 2 行：第 1 列（序号） 的公式结果为空或没有计算结果，请改成具体的值或清空该单元格后再导入',
    '第 3 行：模板之外的 I 列有内容'
  ]);
});

test('表头不符时当场停止，不把后面的行读完；留在内存里的单元格内容有总量上限', async (t) => {
  const dir = tempDir(t);
  // 表头不对、后面又超过行数上限：报的是表头。
  const lines = ['seq,Store,Seller'];
  for (let index = 1; index <= MAX_DATA_ROWS + 1; index += 1) lines.push(`${index},S,SELLER`);
  assert.match((await parseRawFile(writeCsv(dir, 'wrong-100001.csv', lines))).message, /^表头与「.+」模板不一致：wrong-100001\.csv$/);

  // 压缩后很小、解开后很大的工作簿：同一段长文本重复几千次。
  const long = 'a'.repeat(32000);
  const rows = Array.from({ length: 560 }, (_item, index) => [index + 1, long, long, `ST${index}`, long, 1, long, 'Sep  5 2026  5:32AM']);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([RAW_HEADER_ROW, ...rows]), 'Sheet1');
  const bulky = path.join(dir, 'bulky-100001.xlsx');
  fs.writeFileSync(bulky, XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true, bookSST: true }));
  assert.ok(fs.statSync(bulky).size < 1024 * 1024, '文件本身很小');
  const result = await parseRawFile(bulky);
  assert.equal(result.ok, false);
  assert.equal(result.message, '文件里的内容过多（单元格内容合计超过 64 MB）：bulky-100001.xlsx');
});

test('空字符（U+0000）的文本拒绝入库：Excel 存得下，数据库读回来会在这个字符处截断', async (t) => {
  const dir = tempDir(t);
  // xlsx 里写成 _x0000_ 的就是空字符。
  const raw = await parseRawFile(writeXlsx(dir, 'nul-100001.xlsx', [RAW_HEADER_ROW, rawRow({ amazonSellerId: 'A_x0000_B' }), rawRow({ seq: 'N_x0000_', statementNumber: 'ST002' })]));
  assert.equal(raw.ok, false, JSON.stringify(raw));
  assert.deepEqual(raw.detailLines, [
    '第 2 行：Amazon SellerID 含空字符（U+0000），数据库无法原样保存，请到来源系统核对原值后再导入',
    '第 3 行：第 1 列（序号） 含空字符（U+0000），数据库无法原样保存，请到来源系统核对原值后再导入'
  ]);
  const link = await parseLinkFile(writeXlsx(dir, 'link.xlsx', [LINK_HEADERS, linkRow({ sellerId: 'A_x0000_B' })]));
  assert.equal(link.ok, false);
  assert.match(link.detailLines[0], /^第 2 行：Seller ID 含空字符（U\+0000）/);
});

test('首列序号有内容但读不出来的（错误值、没有结果的公式、日期）不当成空白存下来；表头多出来的错误值列算多列', async (t) => {
  const dir = tempDir(t);
  const filePath = await rewriteSheetXml(
    writeXlsx(dir, 'seq-100001.xlsx', [RAW_HEADER_ROW, rawRow(), rawRow({ seq: 2, statementNumber: 'ST002' }), rawRow({ seq: 3, statementNumber: 'ST003' })],
      { cells: { A2: { t: 'e', v: 0x17 }, A4: { t: 'n', v: 46275, z: 'yyyy-mm-dd' } } }),
    (xml) => xml.replace(/<c r="A3"[^>]*>.*?<\/c>/, '<c r="A3"><f>B3</f></c>')
  );
  const result = await parseRawFile(filePath);
  assert.equal(result.ok, false);
  assert.deepEqual(result.detailLines, [
    '第 2 行：第 1 列（序号） 是错误值 #REF!',
    '第 3 行：第 1 列（序号） 的公式没有计算结果，请在 Excel 中打开并保存后再导入',
    '第 4 行：第 1 列（序号） 是日期 / 时间格式的单元格，不是数字'
  ]);

  const header = await parseRawFile(writeXlsx(dir, 'header-100001.xlsx', [RAW_HEADER_ROW, rawRow()], { cells: { I1: { t: 'e', v: 0x17 }, '!ref': 'A1:I2' } }));
  assert.equal(header.ok, false);
  assert.match(header.message, /^表头与「.+」模板不一致：header-100001\.xlsx$/);
  assert.ok(header.detailLines.some((line) => line.includes('#REF!')), JSON.stringify(header.detailLines));
});

test('csv 逐条记录处理：行数超限时当场停下，不先把整个文件解析完；大量空行不占行数', async (t) => {
  const dir = tempDir(t);
  const lines = [RAW_HEADER_LINE];
  for (let index = 1; index <= MAX_DATA_ROWS + 1; index += 1) lines.push(`${index},S,SELLER,ST${index},SH,1,T,Sep  5 2026  5:32AM`);
  // 超限之后还有一处引号不成对：先解析完整个文件的话报的是引号。
  lines.push('"没有闭合的引号');
  assert.match((await parseRawFile(writeCsv(dir, 'over-100001.csv', lines))).message, new RegExp(`^数据行超过 ${MAX_DATA_ROWS} 行：over-100001\\.csv$`));

  const blanks = await parseRawFile(writeCsv(dir, 'blanks-100001.csv', [
    RAW_HEADER_LINE, '', '1,测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM', ...new Array(300000).fill('')
  ]));
  assert.equal(blanks.ok, true, JSON.stringify(blanks));
  assert.deepEqual(blanks.rows.map((row) => row.rowNumber), [3]);
});

test('错误值和没有计算结果的公式不当成空或文本读入', async (t) => {
  const dir = tempDir(t);
  const filePath = await rewriteSheetXml(
    writeXlsx(dir, 'error-100001.xlsx', [RAW_HEADER_ROW, rawRow(), rawRow({ seq: 2, statementNumber: 'ST002' })], { cells: { C2: { t: 'e', v: 0x2a } } }),
    (xml) => xml.replace(/<c r="F3"[^>]*>.*?<\/c>/, '<c r="F3"><f>A3*2</f></c>')
  );
  const result = await parseRawFile(filePath);
  assert.equal(result.ok, false);
  assert.deepEqual(result.detailLines, [
    '第 2 行：Amazon SellerID 是错误值 #N/A',
    '第 3 行：[PayableToMerchant (INR)] 的公式没有计算结果，请在 Excel 中打开并保存后再导入'
  ]);
});

test('整行为空的行跳过，行号仍对应文件里的物理行', async (t) => {
  const dir = tempDir(t);
  const result = await parseRawFile(writeCsv(dir, 'a-100001.csv', [
    RAW_HEADER_LINE,
    ',,,,,,,',
    '1,测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM',
    '',
    '2,测试店铺,SELLER001,ST002,SH001,200,Tester,Sep  5 2026  5:32AM'
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows.map((row) => [row.rowNumber, row.ordinal]), [[3, 1], [5, 2]]);
});

test('模板列之外有内容的行不当成空行跳过：整行贴偏、或数据旁边多出内容都报出行号', async (t) => {
  const dir = tempDir(t);
  const csv = await parseRawFile(writeCsv(dir, 'a-100001.csv', [
    RAW_HEADER_LINE,
    '1,测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM',
    ',,,,,,,,2,测试店铺,SELLER001,ST002,SH001,200,Tester,Sep  5 2026  5:32AM',
    '3,测试店铺,SELLER001,ST003,SH001,300,Tester,Sep  5 2026  5:32AM,备注'
  ]));
  assert.equal(csv.ok, false);
  assert.equal(csv.detailLines.length, 2);
  assert.match(csv.detailLines[0], /^第 3 行：模板之外的 I 列有内容；StoreName 为空/);
  assert.equal(csv.detailLines[1], '第 4 行：模板之外的 I 列有内容');

  const link = await parseLinkFile(writeXlsx(dir, 'link.xlsx', [
    LINK_HEADERS,
    linkRow(),
    [...new Array(LINK_HEADERS.length).fill(null), ...linkRow({ seq: '0002' })]
  ]));
  assert.equal(link.ok, false);
  assert.match(link.detailLines[0], /^第 3 行：模板之外的 N 列有内容；File Name 为空/);
});

test('表头缺列、改名、多列或不在第 1 行时拒绝，并指出差异', async (t) => {
  const dir = tempDir(t);
  const missingIndex = await parseRawFile(writeCsv(dir, 'a-100001.csv', [RAW_HEADERS.slice(1).join(','), '测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM']));
  assert.equal(missingIndex.ok, false);
  assert.match(missingIndex.message, /表头与「Amazon Inbounds单原始表」模板不一致：a-100001\.csv/);
  assert.ok(missingIndex.detailLines.some((line) => line.includes('第 1 列（A）：应为「0」，实际为「StoreName」')), missingIndex.detailLines.join('\n'));
  assert.ok(!missingIndex.detailLines.some((line) => line.includes('模板文件')));

  const renamed = await parseRawFile(writeXlsx(dir, 'b-100001.xlsx', [[0, 'Store Name', ...RAW_HEADERS.slice(2)], [1, 'x', 'x', 'x', 'x', 1, 'x', 'Sep  5 2026  5:32AM']]));
  assert.equal(renamed.ok, false);
  assert.ok(renamed.detailLines.some((line) => line.includes('缺少列：StoreName')));

  const extra = await parseRawFile(writeCsv(dir, 'c-100001.csv', [`${RAW_HEADER_LINE},Remark`, '1,a,b,c,d,1,e,Sep  5 2026  5:32AM,x']));
  assert.equal(extra.ok, false);
  assert.ok(extra.detailLines.some((line) => line.includes('多出列：Remark')));

  const shifted = await parseRawFile(writeCsv(dir, 'd-100001.csv', ['报表标题', RAW_HEADER_LINE, '1,a,b,c,d,1,e,Sep  5 2026  5:32AM']));
  assert.equal(shifted.ok, false);
});

test('只读第一个工作表，其余工作表不参与', async (t) => {
  const dir = tempDir(t);
  const result = await parseRawFile(writeXlsx(dir, 'a-100001.xlsx', [RAW_HEADER_ROW, rawRow()], { extraSheets: [['备注', [['随便写点什么']]]] }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.rows.length, 1);
});

test('数据行有空值、金额不是数字或时间无法识别时整份拒绝，逐行列出原因', async (t) => {
  const dir = tempDir(t);
  const result = await parseRawFile(writeCsv(dir, 'a-100001.csv', [
    RAW_HEADER_LINE,
    '1,,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM',
    '2,测试店铺,SELLER001,ST002,SH001,"1,234.50",Tester,Sep  5 2026  5:32AM',
    '3,测试店铺,SELLER001,ST003,SH001,100,Tester,2026年9月5日',
    ',测试店铺,SELLER001,ST004,SH001,-5,Tester,Sep  5 2026  5:32AM'
  ]));
  assert.equal(result.ok, false);
  assert.match(result.message, /数据行校验未通过：a-100001\.csv/);
  assert.deepEqual(result.detailLines, [
    '第 2 行：StoreName 为空',
    '第 3 行：[PayableToMerchant (INR)] 不是数字',
    '第 4 行：Approved_On 无法识别为时间'
  ]);
});

test('序号列为空、金额为 0 或负数的行照常读入', async (t) => {
  const dir = tempDir(t);
  const result = await parseRawFile(writeCsv(dir, 'a-100001.csv', [
    RAW_HEADER_LINE,
    ',测试店铺,SELLER001,ST001,SH001,-5.50,Tester,Sep  5 2026  5:32AM',
    '2,测试店铺,SELLER001,ST002,SH001,0,Tester,Sep  5 2026  5:32AM'
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows.map((row) => row.payableInr), ['-5.5', '0']);
});

test('csv 的引号：成对的按 RFC 4180 解开，字段中间的引号原样保留，不成对的拒绝', async (t) => {
  const dir = tempDir(t);
  const ok = await parseRawFile(writeCsv(dir, 'ok-100001.csv', [
    RAW_HEADER_LINE,
    '1,"Shop ""A"", Ltd",SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM',
    '2,Shop 2" X,SELLER001,ST002,SH001,100,Tester,Sep  5 2026  5:32AM',
    '3,"多行\r\n店铺",SELLER001,ST003,SH001,100,Tester,Sep  5 2026  5:32AM'
  ]));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.rows.map((row) => row.storeName), ['Shop "A", Ltd', 'Shop 2" X', '多行\r\n店铺']);

  const open = await parseRawFile(writeCsv(dir, 'open-100001.csv', [RAW_HEADER_LINE, '1,"没有闭合,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM']));
  assert.equal(open.ok, false);
  assert.match(open.message, /csv 的引号不成对，无法确定单元格内容：open-100001\.csv/);
  assert.deepEqual(open.detailLines, ['第 2 行']);

  const trailing = await parseRawFile(writeCsv(dir, 'trailing-100001.csv', [RAW_HEADER_LINE, '1,"店铺"多余,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM']));
  assert.equal(trailing.ok, false);
  assert.match(trailing.message, /csv 的引号不成对/);
});

test('csv 不是 UTF-8 编码（如 GBK 的中文店铺名）时整份拒绝，不把读不出来的字存进去', async (t) => {
  const dir = tempDir(t);
  const filePath = path.join(dir, 'gbk-100001.csv');
  fs.writeFileSync(filePath, Buffer.concat([
    Buffer.from(`${RAW_HEADER_LINE}\r\n1,`, 'latin1'),
    Buffer.from([0xb5, 0xea, 0xc6, 0xcc]), // GBK 的「店铺」
    Buffer.from(',SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM\r\n', 'latin1')
  ]));
  const result = await parseRawFile(filePath);
  assert.equal(result.ok, false);
  assert.match(result.message, /文件不是 UTF-8 编码：gbk-100001\.csv/);
  assert.deepEqual(result.detailLines, ['请把文件另存为 UTF-8 编码的 csv 或 xlsx 后再导入']);

  // 文件里本来就写着替换符（上游转码时丢了字）：同样不能入库。
  const replaced = await parseRawFile(writeCsv(dir, 'replaced-100001.csv', [RAW_HEADER_LINE, '1,��,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM']));
  assert.equal(replaced.ok, false);
  assert.deepEqual(replaced.detailLines, ['第 2 行：StoreName 含无法识别的字符，请把文件另存为 UTF-8 编码的 csv 或 xlsx']);

  // 带或不带 BOM 的 UTF-8 都照常读入。
  for (const bom of [false, true]) {
    const ok = await parseRawFile(writeCsv(dir, `utf8-${bom}-100001.csv`, [RAW_HEADER_LINE, '1,测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM'], { bom }));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.rows[0].storeName, '测试店铺');
  }
});

test('扩展名是 csv、内容却是 Excel 工作簿的文件拒绝，不按工作簿去读', async (t) => {
  const dir = tempDir(t);
  const xlsxPath = writeXlsx(dir, 'book.xlsx', [RAW_HEADER_ROW, rawRow()]);
  const disguised = path.join(dir, 'book-100001.csv');
  fs.copyFileSync(xlsxPath, disguised);
  const result = await parseRawFile(disguised);
  assert.equal(result.ok, false);
  assert.match(result.message, /文件内容是 Excel 工作簿，不是 csv 文本：book-100001\.csv/);

  const ole = path.join(dir, 'old-100001.csv');
  fs.writeFileSync(ole, Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]));
  assert.match((await parseRawFile(ole)).message, /文件内容是 Excel 工作簿，不是 csv 文本：old-100001\.csv/);
});

test('只有表头、空文件、扩展名不支持、内容不是 xlsx、行数超限时拒绝', async (t) => {
  const dir = tempDir(t);
  assert.match((await parseRawFile(writeCsv(dir, 'a-100001.csv', [RAW_HEADER_LINE]))).message, /文件没有数据行/);
  const empty = path.join(dir, 'empty-100001.csv');
  fs.writeFileSync(empty, '');
  assert.match((await parseRawFile(empty)).message, /文件为空/);
  const xls = path.join(dir, 'a-100001.xls');
  fs.writeFileSync(xls, 'x');
  assert.match((await parseRawFile(xls)).message, /只支持 csv、xlsx 文件/);
  const fake = path.join(dir, 'fake-100001.xlsx');
  fs.writeFileSync(fake, 'not-an-xlsx-file');
  assert.match((await parseRawFile(fake)).message, /不是有效的 xlsx 文件/);

  const lines = [RAW_HEADER_LINE];
  for (let index = 1; index <= MAX_DATA_ROWS + 1; index += 1) lines.push(`${index},S,SELLER,ST${index},SH,1,T,Sep  5 2026  5:32AM`);
  assert.match((await parseRawFile(writeCsv(dir, 'many-100001.csv', lines))).message, new RegExp(`数据行超过 ${MAX_DATA_ROWS} 行：many-100001\\.csv`));
});

const REF_FORMAT_PROBLEM = 'Ref 须为“制单日期 YYYYMMDD + 4 位当天序号（从 0001 起） + - + 文件后 6 位数字”（如 202612170001-123456），v3.2.32 之前制单的为 8 位日期';

test('回导的关联表：新写法的制单日期与当天序号都从 Ref 读出，Batch # 写文件后 6 位或 v3.2.32 的 4 位号都认；v3.2.32 之前的 8 位 Ref 与 6 位 Batch # 照旧读', async (t) => {
  const dir = tempDir(t);
  const result = await parseLinkFile(writeXlsx(dir, 'link.xlsx', [
    LINK_HEADERS,
    linkRow({ batchNo: 100001 }),
    linkRow({ statementNumber: 'ST002', seq: '0002', payableInr: '2000.50', approvedOn: '2026/9/3 6:33 PM', usd: 25.01 }),
    // v3.2.32 导出的文件：Batch # 列是 Ref 里的 4 位号（文本，或被 Excel 存成了数值）。
    linkRow({ statementNumber: 'ST005', seq: '0003', batchNo: '0003' }),
    linkRow({ statementNumber: 'ST006', seq: '0004', batchNo: 4 }),
    // 文件后 6 位带前导零、全 0，被 Excel 存成了数值。
    linkRow({ statementNumber: 'ST007', batchNo: 12, ref: '202612100005-000012' }),
    linkRow({ statementNumber: 'ST008', batchNo: 0, ref: '202612100006-000000' }),
    // 旧数据：Ref 是 8 位日期（数值或文本），Batch # 是 6 位全局流水。只校验 8 位数字，文本的前导零照留。
    linkRow({ statementNumber: 'ST003', batchNo: 41800, ref: 20261210 }),
    linkRow({ statementNumber: 'ST004', batchNo: '041801', ref: '02010910' })
  ]));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows[0], {
    rowNumber: 2, fileName: 'PS-100001.csv', storeName: '测试店铺', amazonSellerId: 'SELLER001', statementNumber: 'ST001',
    shipmentNumber: 'SH001', payableInr: '1000', approvedBy: 'Tester', approvedOn: '2026-09-05T05:32:00',
    batchDate: '20261210', batchNo: '0001', fxRate: '80', usd: '12.5', sellerId: 'SELLER001', ref: '202612100001-100001'
  });
  assert.deepEqual([result.rows[1].batchNo, result.rows[1].payableInr, result.rows[1].approvedOn], ['0002', '2000.5', '2026-09-03T18:33:00']);
  assert.deepEqual(result.rows.slice(2).map((row) => [row.batchDate, row.batchNo, row.ref]), [
    ['20261210', '0003', '202612100003-100001'],
    ['20261210', '0004', '202612100004-100001'],
    ['20261210', '0005', '202612100005-000012'],
    ['20261210', '0006', '202612100006-000000'],
    ['20261210', '041800', '20261210'],
    ['02010910', '041801', '02010910']
  ]);
});

test('回导的关联表：任一字段为空、格式不对或 payment_id 重复时整份拒绝', async (t) => {
  const dir = tempDir(t);
  const result = await parseLinkFile(writeXlsx(dir, 'link.xlsx', [
    LINK_HEADERS,
    linkRow({ sellerId: '' }),
    linkRow({ seq: '0002', fxRate: 0 }),
    linkRow({ batchNo: 'B003', ref: '2026-12-10', usd: 'n/a', approvedOn: 'someday' }),
    linkRow({ seq: '0004' }),
    linkRow({ seq: '0004', batchNo: 4 }),
    linkRow({ seq: '0007', usd: 12.5099 }),
    linkRow({ seq: '0008', usd: '12.50' }),
    linkRow({ seq: '0009', fxRate: '94.5983291234567891' })
  ]));
  assert.equal(result.ok, false);
  assert.match(result.message, /关联表校验未通过：link\.xlsx/);
  assert.deepEqual(result.detailLines, [
    '第 2 行：Seller ID 为空',
    '第 3 行：FX Rate 须为大于 0 的数字',
    `第 4 行：Approved_On 不是有效的日期时间；USD 不是数字；${REF_FORMAT_PROBLEM}；Batch # 须为 6 位数字`,
    '第 6 行：这一行的 payment_id 20261210-0004 与第 5 行重复',
    '第 7 行：USD 最多 2 位小数',
    '第 9 行：FX Rate 超过 15 位有效数字，Excel 无法精确保存'
  ]);
});

test('回导的关联表：Batch # 须与 Ref 的后 6 位（或 v3.2.32 的 4 位号）对得上，旧写法须为 6 位；Ref 的日期须真实', async (t) => {
  const dir = tempDir(t);
  const result = await parseLinkFile(writeXlsx(dir, 'link.xlsx', [
    LINK_HEADERS,
    linkRow({ batchNo: '0005', ref: '202612100006-100001' }),
    linkRow({ batchNo: '100002', ref: '202612100007-100001' }),
    linkRow({ batchNo: '1234567', ref: 20260910 }),
    linkRow({ ref: '202602300001-100001' }),
    linkRow({ ref: '202612100001-12345' }),
    // 当天序号从 0001 起：0000 不管 Batch # 怎么写都不认。
    linkRow({ ref: '202612100000-100001' }),
    linkRow({ batchNo: '0000', ref: '202612100000-100001' })
  ]));
  assert.equal(result.ok, false);
  assert.deepEqual(result.detailLines, [
    '第 2 行：Batch # 0005 与 Ref 202612100006-100001 的后 6 位 100001 不一致（v3.2.32 导出的文件里 Batch # 是当天序号，改序号时 Batch # 与 Ref 要一起改）',
    '第 3 行：Batch # 100002 与 Ref 202612100007-100001 的后 6 位 100001 不一致',
    '第 4 行：Batch # 须为 6 位数字（Ref 是 8 位日期的旧数据）',
    `第 5 行：${REF_FORMAT_PROBLEM}`,
    `第 6 行：${REF_FORMAT_PROBLEM}`,
    `第 7 行：${REF_FORMAT_PROBLEM}`,
    `第 8 行：${REF_FORMAT_PROBLEM}`
  ]);
});

test('回导的关联表按 payment_id（制单日期 + 当天序号）查重：同一个文件的行 Batch # 相同、不同日期的序号相同都照常读入，同一天的同一个序号拒绝', async (t) => {
  const dir = tempDir(t);
  const days = await parseLinkFile(writeXlsx(dir, 'days.xlsx', [
    LINK_HEADERS,
    linkRow(),
    linkRow({ statementNumber: 'ST004', seq: '0002' }),
    linkRow({ statementNumber: 'ST002', batchNo: '100002', ref: '202612110001-100002' }),
    // 同一天的旧号 000001 与新号 0001 是不同的 payment_id。
    linkRow({ statementNumber: 'ST003', batchNo: '000001', ref: '20261210' })
  ]));
  assert.equal(days.ok, true, JSON.stringify(days));
  assert.deepEqual(days.rows.map((row) => [row.batchDate, row.batchNo]), [['20261210', '0001'], ['20261210', '0002'], ['20261211', '0001'], ['20261210', '000001']]);

  const dup = await parseLinkFile(writeXlsx(dir, 'dup.xlsx', [
    LINK_HEADERS,
    linkRow(),
    linkRow({ statementNumber: 'ST002', batchNo: '100002', ref: '202612110001-100002' }),
    // 文件后 6 位（Batch #）不同，制单日期与当天序号相同：仍是同一个 payment_id。
    linkRow({ statementNumber: 'ST003', batchNo: '100003', ref: '202612100001-100003' }),
    linkRow({ statementNumber: 'ST004', batchNo: 41800, ref: 20260910 }),
    linkRow({ statementNumber: 'ST005', batchNo: '041800', ref: '20260910' })
  ]));
  assert.equal(dup.ok, false);
  assert.deepEqual(dup.detailLines, [
    '第 4 行：这一行的 payment_id 20261210-0001 与第 2 行重复',
    '第 6 行：这一行的 payment_id 20260910-041800 与第 5 行重复'
  ]);
});

test('回导的关联表只接受 xlsx，表头须与关联表模板一致，不能没有数据行', async (t) => {
  const dir = tempDir(t);
  assert.match((await parseLinkFile(writeCsv(dir, 'link.csv', [LINK_HEADERS.join(',')]))).message, /只支持 xlsx 文件/);
  const wrong = await parseLinkFile(writeXlsx(dir, 'raw.xlsx', [RAW_HEADER_ROW, [1, 'a', 'b', 'c', 'd', 1, 'e', 'Sep  5 2026  5:32AM']]));
  assert.match(wrong.message, /表头与「Amazon Inbounds单关联表」模板不一致/);
  assert.match((await parseLinkFile(writeXlsx(dir, 'empty.xlsx', [LINK_HEADERS]))).message, /文件没有数据行/);
});

test('回导的关联表不受单个原始表的行数上限约束：超过原始表上限的整张台账照常读入', async (t) => {
  const dir = tempDir(t);
  // 直接拼工作表 XML：十万行经表格库的对象模型要占大半个 GB，全量单测并行跑时会挤占别的用例。
  const text = (value) => `<c t="inlineStr"><is><t>${value}</t></is></c>`;
  const number = (value) => `<c><v>${value}</v></c>`;
  // 台账跨很多天：从 12 月 1 日起，每天编满 9999 个序号再换下一天，同一个号在不同天反复出现。
  const ledgerKey = (index) => ({
    batchDate: `202612${String(1 + Math.floor((index - 1) / 9999)).padStart(2, '0')}`,
    batchNo: String(((index - 1) % 9999) + 1).padStart(4, '0')
  });
  function* sheetXml() {
    yield '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
      + `<row>${LINK_HEADERS.map(text).join('')}</row>`;
    for (let index = 1; index <= MAX_DATA_ROWS + 1; index += 1) {
      const { batchDate, batchNo } = ledgerKey(index);
      const row = linkRow({ statementNumber: `ST${index}`, ref: `${batchDate}${batchNo}-100001` });
      yield `<row>${row.map((value) => (typeof value === 'number' ? number(value) : text(value))).join('')}</row>`;
    }
    yield '</sheetData></worksheet>';
  }
  const filePath = writeXlsx(dir, 'ledger.xlsx', [LINK_HEADERS, linkRow()]);
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  zip.file('xl/worksheets/sheet1.xml', Readable.from(sheetXml(), { objectMode: false }));
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', streamFiles: true }));
  const result = await parseLinkFile(filePath);
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result).slice(0, 400));
  assert.equal(result.rows.length, MAX_DATA_ROWS + 1);
  const last = result.rows[MAX_DATA_ROWS];
  assert.deepEqual({ batchDate: last.batchDate, batchNo: last.batchNo }, ledgerKey(MAX_DATA_ROWS + 1));
});

test('数值单元格设成了日期、时间格式时不当成金额、汇率、编号或标识读入', async (t) => {
  const dir = tempDir(t);
  const raw = await parseRawFile(writeXlsx(dir, 'date-amount-100001.xlsx', [RAW_HEADER_ROW, rawRow(), rawRow({ seq: 2, statementNumber: 'ST002' })], {
    cells: { F2: { t: 'n', v: 46275, z: 'yyyy-mm-dd' }, C3: { t: 'n', v: 0.5, z: 'h:mm' } }
  }));
  assert.equal(raw.ok, false);
  assert.deepEqual(raw.detailLines, [
    '第 2 行：[PayableToMerchant (INR)] 是日期 / 时间格式的单元格，不是数字',
    '第 3 行：Amazon SellerID 是日期 / 时间格式的单元格，不是文本'
  ]);

  const link = await parseLinkFile(writeXlsx(dir, 'date-link.xlsx', [LINK_HEADERS, linkRow()], {
    cells: {
      I2: { t: 'n', v: 1, z: 'm/d/yy' }, J2: { t: 'n', v: 80, z: 'yyyy/m/d' },
      K2: { t: 'n', v: 12.5, z: '[h]:mm:ss' }, M2: { t: 'n', v: 20260910, z: 'd-mmm-yy' }
    }
  }));
  assert.equal(link.ok, false);
  assert.deepEqual(link.detailLines, [
    '第 2 行：FX Rate 是日期 / 时间格式的单元格，不是数字；USD 是日期 / 时间格式的单元格，不是数字；'
      + 'Batch # 是日期 / 时间格式的单元格，不是数字；Ref 是日期 / 时间格式的单元格，不是数字'
  ]);

  // 金额带千分位、两位小数之类的数字格式照常读入；Approved_On 本来就是日期格式的单元格。
  const ok = await parseRawFile(writeXlsx(dir, 'formatted-100001.xlsx', [RAW_HEADER_ROW, rawRow()], {
    cells: { F2: { t: 'n', v: 1234.5, z: '#,##0.00' }, H2: { t: 'n', v: 46270.2305555556, z: 'yyyy/m/d h:mm AM/PM' } }
  }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual([ok.rows[0].payableInr, ok.rows[0].approvedOn], ['1234.5', '2026-09-05T05:32:00']);
});

test('文本要能原样存进 Excel：超过单元格字符上限、含 Excel 存不了的字符的行拒绝', async (t) => {
  const dir = tempDir(t);
  const long = 'S'.repeat(32768);
  const result = await parseRawFile(writeCsv(dir, 'text-100001.csv', [
    RAW_HEADER_LINE,
    `1,${long},SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM`,
    '2,测试店铺,SELLER\uFFFE001,ST002,SH001,100,Tester,Sep  5 2026  5:32AM',
    `${long},测试店铺,SELLER001,ST003,SH001,100,Tester,Sep  5 2026  5:32AM`,
    `4,${'S'.repeat(32767)},SELL_x0041_ER,ST004,SH001,100,Tester,Sep  5 2026  5:32AM`
  ]));
  assert.equal(result.ok, false);
  assert.deepEqual(result.detailLines, [
    '第 2 行：StoreName 超过 Excel 单元格 32767 个字符的上限',
    '第 3 行：Amazon SellerID 含 Excel 无法保存的字符',
    '第 4 行：第 1 列（序号） 超过 Excel 单元格 32767 个字符的上限'
  ]);

  // 文件名会写进关联表的 File Name 列：存不进 Excel 的文件名在导入时就拒绝。
  const good = writeCsv(dir, 'good-100001.csv', [RAW_HEADER_LINE, '1,测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM']);
  const badName = await parseRawFile(good, { fileName: 'PS\uFFFF-123456.csv' });
  assert.equal(badName.ok, false);
  assert.match(badName.message, /^文件名 含 Excel 无法保存的字符，请改名后再导入$/);
  assert.equal((await parseRawFile(good, { fileName: 'PS_x0041_123456.csv' })).ok, true);
});

test('原始表的文件名去掉扩展名后须以 6 位数字结尾（Ref 取这 6 位），不合规的在读内容之前就拒绝', async (t) => {
  const dir = tempDir(t);
  const lines = [RAW_HEADER_LINE, '1,测试店铺,SELLER001,ST001,SH001,100,Tester,Sep  5 2026  5:32AM'];
  const hint = ['Ref 取文件名的后 6 位数字，请改名（如 PS-123456.csv）后再导入'];
  // 改过名的副本（PS-123456 (1).csv）不猜原来的号。
  for (const name of ['PS.csv', 'PS-12345.csv', 'PS-123456 (1).csv', 'PS-12345a.csv']) {
    const result = await parseRawFile(writeCsv(dir, name, lines));
    assert.deepEqual(result, { ok: false, message: `文件名不以 6 位数字结尾（不含扩展名）：${name}`, detailLines: hint }, name);
  }
  const xlsx = await parseRawFile(writeXlsx(dir, 'Inbound.xlsx', [RAW_HEADER_ROW, rawRow()]));
  assert.equal(xlsx.message, '文件名不以 6 位数字结尾（不含扩展名）：Inbound.xlsx');
  // 名字不合规时不往下读：空文件也报文件名，不报“文件为空”。
  const empty = path.join(dir, 'empty.csv');
  fs.writeFileSync(empty, '');
  assert.equal((await parseRawFile(empty)).message, '文件名不以 6 位数字结尾（不含扩展名）：empty.csv');
});
