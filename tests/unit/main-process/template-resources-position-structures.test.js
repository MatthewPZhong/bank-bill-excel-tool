'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const XLSX = require('xlsx');

const structures = require('../../../src/main-process/template-resources/position-structures');
const {
  openPositionWorkbook,
  readPhysicalHeader
} = require('../../../src/main-process/template-resources/xlsx-header-reader');

const {
  BANK_SHEET_NAME,
  POSITION_BANK_HEADERS,
  SOURCE_DEFINITIONS,
  SOURCE_REQUIRED_FIELDS,
  SOURCE_TYPES,
  validateResultTemplateWorkbook
} = structures;

function temporary(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('平盘模板结构：与 v3.2.25 平盘后端的定义逐项一致', () => {
  // 摘要取自迁出前 position-reconciliation/constants.js 的同名导出（迁移时已做深比较）。
  // 这些列名是模板文件与账户管理原表的识别依据，改动须有新的结构决策。
  const snapshot = {};
  for (const key of [
    'AUDIT_HEADERS', 'POSITION_BANK_INTERACTION_FIELDS', 'POSITION_BANK_ROW_FIELDS', 'POSITION_BANK_HEADERS',
    'RAW_VERSION_HEADER', 'RAW_ROW_NUMBER_HEADER', 'BANK_SHEET_NAME', 'SOURCE_TYPES', 'SOURCE_DEFINITIONS',
    'SOURCE_REQUIRED_FIELDS'
  ]) snapshot[key] = structures[key];
  assert.equal(
    crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
    '22607e6202238999eebc8908ec106edfbe53e37b91908efae61f5801a8cd5089'
  );
  assert.equal(BANK_SHEET_NAME, '渠道对账单');
  assert.equal(POSITION_BANK_HEADERS.length, 20);
  assert.deepEqual(POSITION_BANK_HEADERS.slice(0, 3), ['命中明细', '命中类型', '匹配命中详情']);
  assert.deepEqual(
    Object.values(SOURCE_TYPES).map((type) => SOURCE_DEFINITIONS[type].headers.length),
    [40, 26, 32, 41, 36]
  );
  for (const type of Object.values(SOURCE_TYPES)) {
    const headers = new Set(SOURCE_DEFINITIONS[type].headers);
    for (const field of SOURCE_REQUIRED_FIELDS[type]) assert.ok(headers.has(field), `${type} 必用列 ${field} 在内置结构中`);
  }
});

test('平盘结果模板校验：缺 sheet、表头不符与通过', () => {
  const missing = new ExcelJS.Workbook();
  missing.addWorksheet('其他');
  assert.throws(() => validateResultTemplateWorkbook(missing), (error) => {
    assert.equal(error.code, 'position-template-sheet-missing');
    assert.match(error.message, /渠道对账单/);
    return true;
  });

  const wrong = new ExcelJS.Workbook();
  wrong.addWorksheet(BANK_SHEET_NAME).addRow(['命中明细', '命中类型']);
  assert.throws(() => validateResultTemplateWorkbook(wrong), (error) => {
    assert.equal(error.code, 'position-template-header-invalid');
    assert.equal(error.detailLines.length, 2);
    assert.match(error.detailLines[0], /^期望：命中明细 \/ 命中类型 \/ 匹配命中详情/);
    return true;
  });

  const valid = new ExcelJS.Workbook();
  // 表头单元格带首尾空白时按 trim 后比较。
  valid.addWorksheet(BANK_SHEET_NAME).addRow(POSITION_BANK_HEADERS.map((header, index) => (index === 0 ? ` ${header} ` : header)));
  assert.equal(validateResultTemplateWorkbook(valid).name, BANK_SHEET_NAME);
});

test('流式表头读取：共享字符串与内联字符串、尾部空列裁剪、关闭后清理临时目录', async (t) => {
  const dir = temporary(t, 'position-header-reader-');
  const headers = [...SOURCE_DEFINITIONS[SOURCE_TYPES.FUND_TRANSFER].headers];
  for (const bookSST of [true, false]) {
    const filePath = path.join(dir, `source-${bookSST ? 'sst' : 'inline'}.xlsx`);
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[...headers, '', ''], headers.map(() => 'x')]), '数据');
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[' 甲 ', '乙']]), '第二张');
    XLSX.writeFile(book, filePath, { bookSST });
    const sstRoot = path.join(dir, `sst-${bookSST}`);
    const workbook = await openPositionWorkbook(filePath, { sstTempRoot: sstRoot });
    try {
      assert.deepEqual(workbook.sheets.map((sheet) => sheet.name), ['数据', '第二张']);
      assert.deepEqual(await readPhysicalHeader(workbook, workbook.sheets[0]), headers);
      assert.deepEqual(await readPhysicalHeader(workbook, workbook.sheets[1]), ['甲', '乙']);
    } finally {
      await workbook.close();
    }
    assert.equal(fs.existsSync(sstRoot), false);
  }
});

test('流式表头读取：缺少 workbook.xml 的压缩包报 position-workbook-invalid', async (t) => {
  const dir = temporary(t, 'position-header-reader-invalid-');
  const filePath = path.join(dir, 'broken.xlsx');
  const zip = new JSZip();
  zip.file('readme.txt', 'not a workbook');
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(openPositionWorkbook(filePath, { sstTempRoot: path.join(dir, 'sst') }), (error) => {
    assert.equal(error.code, 'position-workbook-invalid');
    assert.equal(error.message, '无法读取 Excel：broken.xlsx');
    assert.match(error.detailLines[0], /workbook\.xml/);
    return true;
  });
});
