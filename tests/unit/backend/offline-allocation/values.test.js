'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');

const { FIELDS, KIND, OUTPUT_HEADERS } = require('../../../../src/backend/offline-allocation/definitions');
const { parseAmount, parseDateText } = require('../../../../src/backend/offline-allocation/values');

const currencyCodes = new Set(['USD', 'EUR', 'USDT', 'HKD']);

test('20 列表头与模板文件逐字一致', () => {
  const workbook = XLSX.readFile(path.join(__dirname, '../../../../assets/线下调拨单.xlsx'));
  const [header] = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1 });
  assert.deepEqual([...OUTPUT_HEADERS], header);
  assert.equal(FIELDS.filter((field) => field.kind === KIND.AMOUNT).length, 2);
});

test('金额：普通、千分位、带币种、括号与前后负号', () => {
  const cases = {
    '1234.50': '1234.5', '1,234,567.89': '1234567.89', '12,34,567.80': '1234567.8', 'USD 1,234.56': '1234.56', 'S$1,234.56': '1234.56',
    '1,234.56 EUR': '1234.56', '100 USDT': '100', 'rmb 8': '8', 'USD $5': '5', '5€': '5', '100 HK$': '100', '100US$': '100', 'USD (100.00)': '-100', '(100.00) USD': '-100', '(USD 100.00)': '-100', '-$100.00': '-100', '-100.00 USD': '-100', '(100.00)': '-100', '-100': '-100', '100-': '-100', 'USD -100': '-100', '−7': '-7', '0.00': '0', '.5': '0.5', '': ''
  };
  Object.entries(cases).forEach(([raw, value]) => assert.deepEqual(parseAmount(raw, { currencyCodes }), { ok: true, value }, raw));
});

test('金额：首尾的字母只认币种代码，费用标签与业务编号不当成金额', () => {
  ['100 X$', '-USD (5)', '(-5)', '(5)-', 'FEE 100', '100 TAX', 'ABC123', 'NET 123', '1.23DUE', 'FEE$100', '100DR', 'SGD 100'].forEach((raw) => {
    assert.deepEqual(parseAmount(raw, { currencyCodes }), { ok: false, problem: 'invalid' }, raw);
  });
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
  assert.deepEqual(parseAmount(4.35 * 100), { ok: true, value: '435' });
  assert.deepEqual(parseAmount(1e-13), { ok: true, value: '0.0000000000001' });
  // 去掉的尾数小到小数第 8 位以后才算尾差；第 7 位上的数字是真实金额。
  assert.deepEqual(parseAmount(1000.1 + 2000.2), { ok: true, value: '3000.3' });
  assert.deepEqual(parseAmount(12345678.9 + 0.000000002), { ok: true, value: '12345678.9' });
  [123456789.0000001, 900000000.0000001, 99999999999999.98, 123456789.1234567, 12345678.12345678, 1234567890123456, 1e20].forEach((raw) => assert.equal(parseAmount(raw).problem, 'precision', String(raw)));
  assert.equal(parseAmount(Number.NaN).problem, 'invalid');
  // 两位小数相减：不误拦，也不把尾差写出去。
  assert.deepEqual([1000 - 999.9, 100.1 - 100, 200.01 - 200, 100000.1 - 99999.2, -(100.1 - 100)].map((raw) => parseAmount(raw).value), ['0.1', '0.1', '0.01', '0.9', '-0.1']);
  for (let index = 1; index <= 3000; index += 1) {
    const [left, right] = [(index * 7919) % 100000000, (index * 104729) % 100000000];
    const cents = Math.abs(left - right);
    const expected = `${left < right ? '-' : ''}${Number((cents / 100).toFixed(2))}`;
    assert.equal(parseAmount(left / 100 - right / 100).value, expected, `${left} - ${right}`);
  }
  // 离 6 位小数不到 0.00000005 的是尾差；恰好等于 0.00000005、0.000000001 的不是，不受浮点比较误差影响。
  assert.deepEqual([90000000.01 - 80000000.02, 1234567.00000001].map((raw) => parseAmount(raw).value), ['9999999.99', '1234567']);
  [98765432.12345605, 1234567.123456781].forEach((raw) => assert.equal(parseAmount(raw).problem, 'precision', String(raw)));
  // 有效数字不多的小数是真实数值，不取整。
  [[0.00000001, '0.00000001'], [1234567.12345678, '1234567.12345678'], [0.012345678901, '0.012345678901']].forEach(([raw, value]) => assert.equal(parseAmount(raw).value, value));
});

test('日期：默认与日在前一致，月在前按所选；不存在的日期不滚到下个月', () => {
  assert.equal(parseDateText('09/10/2026'), '2026-10-09');
  assert.equal(parseDateText('09/10/2026', { dateFormat: 'DMY' }), '2026-10-09');
  assert.equal(parseDateText('09/10/2026', { dateFormat: 'MDY' }), '2026-09-10');
  assert.equal(parseDateText('2026-12-18 10:20:30'), '2026-12-18');
  assert.equal(parseDateText('46374'), '2026-12-18');
  assert.equal(parseDateText('46374', { excelDateSystem: '1904' }), '2030-12-19');
  ['2026-12-18T10:20:30.000+08:00', '18/12/2026 10.20.30', '2026-12-18-10:20', '2026-12-18 10:20:30 SGT', '18 Dec 2026, 10:20 PM'].forEach((raw) => (
    assert.equal(parseDateText(raw), '2026-12-18', raw)
  ));
  ['2026-12-18 12:30:00 +08:00', '2026-12-18 12:30:00 +0800', '2026-12-18 12:30:00 GMT+8', '2026-12-18 12:30 PM HKT', '2026-12-18T12:30:00Z',
    '2026-12-18 12:30+14:00', '2026-12-18 12:30-12:00', '2026-12-18 12:30 (UTC+05:30)', '2026-12-18 9:30'].forEach((raw) => (
    assert.equal(parseDateText(raw), '2026-12-18', raw)
  ));
  ['2026-12-18 11:30 19.12.26', '2026-12-18 11:30 12:30', '2026-12-18 11:30 UTC+99:50', '2026-12-18 12:30 OUT', '2026-12-18 12:30 PAYMT',
    '2026-12-18 12:30+15:00', '2026-12-18 12:30+23:59', '2026-12-18 12:30+14:01', '2026-12-18 12:30 GMT+14:59', '2026-12-18 12:30+08:00+09:00', '2026-12-18 24:30', '2026-12-18 13:30 PM'].forEach((raw) => (
    assert.equal(parseDateText(raw), '', raw)
  ));
  ['2026-12-18 12:30 or 2026-12-19', '2026-12-18 10:00 2026-12-19', '2026-12-18 99:99'].forEach((raw) => assert.equal(parseDateText(raw), '', raw));
  ['02/30/2026', 'abc', 'NaN'].forEach((raw) => assert.equal(parseDateText(raw, { dateFormat: 'MDY' }), '', raw));
});
