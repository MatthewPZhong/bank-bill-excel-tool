'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');

const { FIELDS, KIND, OUTPUT_HEADERS } = require('../../../../src/backend/offline-allocation/definitions');
const { parseAmount, parseDateText } = require('../../../../src/backend/offline-allocation/values');

test('20 列表头与模板文件逐字一致', () => {
  const workbook = XLSX.readFile(path.join(__dirname, '../../../../assets/线下调拨单.xlsx'));
  const [header] = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1 });
  assert.deepEqual([...OUTPUT_HEADERS], header);
  assert.equal(FIELDS.filter((field) => field.kind === KIND.AMOUNT).length, 2);
});

test('金额：普通、千分位、带币种、括号与前后负号', () => {
  const cases = {
    '1234.50': '1234.5', '1,234,567.89': '1234567.89', '12,34,567.80': '1234567.8', 'USD 1,234.56': '1234.56', 'S$1,234.56': '1234.56',
    '1,234.56 EUR': '1234.56', '(100.00)': '-100', '-100': '-100', '100-': '-100', 'USD -100': '-100', '−7': '-7', '0.00': '0', '.5': '0.5', '': ''
  };
  Object.entries(cases).forEach(([raw, value]) => assert.deepEqual(parseAmount(raw), { ok: true, value }, raw));
});

test('金额：认不出或写不准的不猜', () => {
  ['abc', '1.234,56', '1,23', '1e3', '--5', '(-5)', '-100-', '2026-12-18', 'USD', '5-5'].forEach((raw) => {
    assert.deepEqual(parseAmount(raw), { ok: false, problem: 'invalid' }, raw);
  });
  ['99999999999999.99', '1234567890123456'].forEach((raw) => assert.equal(parseAmount(raw).problem, 'precision', raw));
});

test('金额：数值单元格去掉浮点尾差，超过 15 位有效数字的不悄悄取整', () => {
  assert.deepEqual(parseAmount(0.1 + 0.2), { ok: true, value: '0.3' });
  assert.deepEqual(parseAmount(-5.5), { ok: true, value: '-5.5' });
  [99999999999999.98, 1234567890123456, 1e20].forEach((raw) => assert.equal(parseAmount(raw).problem, 'precision', String(raw)));
  assert.equal(parseAmount(Number.NaN).problem, 'invalid');
});

test('日期：默认与日在前一致，月在前按所选；不存在的日期不滚到下个月', () => {
  assert.equal(parseDateText('09/10/2026'), '2026-10-09');
  assert.equal(parseDateText('09/10/2026', { dateFormat: 'DMY' }), '2026-10-09');
  assert.equal(parseDateText('09/10/2026', { dateFormat: 'MDY' }), '2026-09-10');
  assert.equal(parseDateText('2026-12-18 10:20:30'), '2026-12-18');
  assert.equal(parseDateText('46374'), '2026-12-18');
  assert.equal(parseDateText('46374', { excelDateSystem: '1904' }), '2030-12-19');
  ['02/30/2026', 'abc', 'NaN'].forEach((raw) => assert.equal(parseDateText(raw, { dateFormat: 'MDY' }), '', raw));
});
