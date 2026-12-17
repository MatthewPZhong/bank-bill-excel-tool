'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const JSZip = require('jszip');
const XLSX = require('xlsx');

const structures = require('../../../src/main-process/template-resources/position-structures');
const {
  openPositionWorkbook,
  readPhysicalHeader
} = require('../../../src/main-process/template-resources/xlsx-header-reader');

const {
  SOURCE_DEFINITIONS,
  SOURCE_REQUIRED_FIELDS,
  SOURCE_TYPES
} = structures;

function temporary(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('清结算银行账户表结构：与 v3.2.25 平盘后端的定义逐项一致，只保留账户表', () => {
  // v3.2.32 平盘专用模板换成重做用的新一批后，结果模板与另外 4 张来源表的定义随旧模板删除；
  //   账户表的定义与 v3.2.31 逐项一致（迁移时已做深比较），是账户管理与模板文件的识别依据，改动须有新的结构决策。
  assert.deepEqual(Object.keys(structures).sort(), [
    'PositionReconciliationError', 'SOURCE_DEFINITIONS', 'SOURCE_REQUIRED_FIELDS', 'SOURCE_TYPES'
  ]);
  const snapshot = {};
  for (const key of ['SOURCE_TYPES', 'SOURCE_DEFINITIONS', 'SOURCE_REQUIRED_FIELDS']) snapshot[key] = structures[key];
  assert.equal(
    crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
    'ad873d6143333332da10cbc5dac2ea98b369935bd74f992589f18147fb9342f1'
  );
  assert.deepEqual(SOURCE_TYPES, { BANK_ACCOUNT: 'bank-account' });
  assert.equal(SOURCE_DEFINITIONS[SOURCE_TYPES.BANK_ACCOUNT].headers.length, 40);
  const headers = new Set(SOURCE_DEFINITIONS[SOURCE_TYPES.BANK_ACCOUNT].headers);
  for (const field of SOURCE_REQUIRED_FIELDS[SOURCE_TYPES.BANK_ACCOUNT]) assert.ok(headers.has(field), `必用列 ${field} 在内置结构中`);
});

test('流式表头读取：共享字符串与内联字符串、尾部空列裁剪、关闭后清理临时目录', async (t) => {
  const dir = temporary(t, 'position-header-reader-');
  const headers = [...SOURCE_DEFINITIONS[SOURCE_TYPES.BANK_ACCOUNT].headers];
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
