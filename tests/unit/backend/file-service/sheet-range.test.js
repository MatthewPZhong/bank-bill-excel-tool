'use strict';

// v3.2.37（B161）⚠️ 资金口径：xlsx 工作表声明的范围（<dimension>）小于实际数据时按实际内容读取，不漏交易。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { buildMappedRows } = require('../../../../src/backend/file-service');
const { extractHeaders, readRows, readRowsWithMetadata } = require('../../../../src/backend/file-service/readers');
const { expandSheetRangeToContent } = require('../../../../src/backend/file-service/sheet-range');
const { readSourcePreview } = require('../../../../src/backend/offline-allocation/source-preview');
const { rewriteDeclaredRange } = require('../../../helpers/xlsx-declared-range');

const HEADERS = ['交易日期', '币种', '收入', '支出', '摘要', '流水号', '对方账号', '备注'];

// 写出 xlsx 后把工作表声明的范围改成 dimension，其余内容不动
function writeWithDimension(t, sheet, dimension, name = 'statement.xlsx') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-range-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, Array.isArray(sheet) ? XLSX.utils.aoa_to_sheet(sheet) : sheet, 'Sheet1');
  const filePath = path.join(dir, name);
  XLSX.writeFile(workbook, filePath);
  return rewriteDeclaredRange(filePath, () => dimension);
}

// 第 1 行标题、第 2 行表头、第 3–125 行共 123 笔：收入 64 笔、支出 59 笔
function statementRows() {
  const rows = [['账户交易明细', '', '', '', '', '', '', ''], HEADERS];
  for (let index = 0; index < 123; index += 1) {
    const income = index < 64;
    rows.push(['2026-12-01', 'USD', income ? 100 + index : '', income ? '' : 10 + index, '货款', `TX${index + 1}`, 'C001', index % 2 ? '备注' : '']);
  }
  return rows;
}

const MAPPING = { BillDate: '交易日期', MerchantId: '__FIXED__:ACC1', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出' };
const FIELDS = Object.keys(MAPPING);
const mapStatement = (filePath, options = {}) => buildMappedRows({
  inputFilePath: filePath, orderedTargetFields: FIELDS, mappingByField: MAPPING, expectedSourceHeaders: HEADERS, ...options
});

test('声明 A1:I3、实际到 H125 的账单：123 笔全部读出，收入 64 笔、支出 59 笔，与声明正确的同一份账单完全一致', (t) => {
  const stale = mapStatement(writeWithDimension(t, statementRows(), 'A1:I3'));
  const normal = mapStatement(writeWithDimension(t, statementRows(), 'A1:H125'));
  const count = (field) => stale.slice(1).filter((row) => String(row[FIELDS.indexOf(field)]) !== '').length;
  assert.deepEqual([stale.length - 1, count('Credit Amount'), count('Debit Amount')], [123, 64, 59]);
  assert.deepEqual(stale, normal);
  assert.deepEqual(stale.rowMetas.map((meta) => meta.sourceRowNumber), Array.from({ length: 123 }, (_unused, index) => index + 3));
  assert.deepEqual(stale.rangeExpansion, { declared: 'A1:I3', actual: 'A1:I125' });
  assert.equal(normal.rangeExpansion, undefined, '声明的范围正确时不标记');
  assert.deepEqual(stale.beyondRangeRowNumbers, []);
});

test('声明的范围起点偏后：首列、首行按实际内容补上，行号仍是 Excel 的物理行号', (t) => {
  const rows = [['日期', '收入', '支出'], ['2026-12-01', 1, ''], ['2026-12-02', '', 2]];
  const result = readRowsWithMetadata(writeWithDimension(t, rows, 'B2:C2'), rows[0]);
  assert.deepEqual([result.rows, result.rowNumbers], [rows, [1, 2, 3]]);
  // 不从 A1 开始的表：只扩到有内容的位置，不补出前面的空行
  const offset = XLSX.utils.aoa_to_sheet(rows, { origin: 'C5' });
  const shifted = readRowsWithMetadata(writeWithDimension(t, offset, 'C5:C5'), rows[0], { includeFullRows: true });
  assert.deepEqual([shifted.rows, shifted.rowNumbers, shifted.fullColumnOffset], [rows, [5, 6, 7], 2]);
});

test('声明只有 A1：表头、数据与预览都按实际内容读取', (t) => {
  const rows = [['日期', '收入'], ['2026-12-01', 1], ['2026-12-02', 2]];
  const filePath = writeWithDimension(t, rows, 'A1');
  assert.deepEqual(extractHeaders(filePath), rows[0]);
  assert.deepEqual(readRows(filePath), rows);
  assert.deepEqual(readSourcePreview(filePath).rows, rows.map((row) => row.map(String)));
});

test('声明范围以外的长数字保留原文，错误值行计入原表行数', (t) => {
  const sheet = XLSX.utils.aoa_to_sheet([['日期', '收入', '流水号'], ['2026-12-01', 1, 'TX1'], ['2026-12-02', 2, 'TX2'], ['', '', '']]);
  sheet.C3 = { t: 'n', v: 123456789012345680 };
  sheet.B4 = { t: 'e', v: 42, w: '#N/A' };
  const filePath = writeWithDimension(t, sheet, 'A1:C2');
  const rows = readRows(filePath, { blankrows: true, exactSourceText: true });
  assert.ok(rows.sourceText instanceof Map && rows.sourceText.get(2) instanceof Map && rows.sourceText.get(2).has(2), '第 3 行 C 列有原文');
  assert.equal(readRowsWithMetadata(filePath, ['日期', '收入', '流水号']).rowsBelowHeader, 3);
});

test('expandSheetRangeToContent：空白文本与占位单元格不扩大范围；dense 与普通结构一致；没有声明范围时不处理', () => {
  const cells = { A1: { t: 's', v: '日期' }, B9: { t: 's', v: '  ' }, C9: { t: 'z' }, D3: { t: 'n', v: 0 }, A4: { t: 'b', v: false } };
  const sparse = { '!ref': 'A1:A1', ...cells };
  assert.deepEqual(expandSheetRangeToContent(sparse), { declared: 'A1:A1', actual: 'A1:D4' });
  assert.equal(sparse['!ref'], 'A1:D4');
  const dense = [];
  Object.entries(cells).forEach(([address, cell]) => {
    const { r, c } = XLSX.utils.decode_cell(address);
    dense[r] = dense[r] || [];
    dense[r][c] = cell;
  });
  dense['!ref'] = 'A1:A1';
  assert.equal(expandSheetRangeToContent(dense).actual, 'A1:D4');
  assert.equal(expandSheetRangeToContent(dense), null, '已经包含全部内容');
  assert.equal(expandSheetRangeToContent({ A1: { t: 's', v: 'x' } }), null);
});
