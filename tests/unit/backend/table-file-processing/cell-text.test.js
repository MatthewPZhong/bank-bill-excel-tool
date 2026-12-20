'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cellText,
  convertTextToNumber,
  decimalForSum,
  normalizeNumberText,
  serialToDateText,
  significantDigits
} = require('../../../../src/backend/table-file-processing/cell-text');
const { compareNatural, sortFilePathsNaturally } = require('../../../../src/backend/table-file-processing/natural-sort');

const numberCell = (raw, sourceFormat = 'General', extra = {}) => ({ cellType: 'number', rawLexicalValue: String(raw), sourceFormat, ...extra });

test('日期序列号转日期文字：带时间时附时分秒，沿用 Excel 的 1900-02-29，超范围不转', () => {
  assert.equal(serialToDateText(46027), '2026-01-05');
  assert.equal(serialToDateText('46027.5'), '2026-01-05 12:00:00');
  assert.equal(serialToDateText(0.25), '06:00:00');
  assert.equal(serialToDateText(1), '1900-01-01');
  assert.equal(serialToDateText(59), '1900-02-28');
  assert.equal(serialToDateText(60), '1900-02-29');
  assert.equal(serialToDateText(61), '1900-03-01');
  assert.equal(serialToDateText(2958465), '9999-12-31');
  assert.equal(serialToDateText(46027.999999), '2026-01-06', '时间四舍五入到整秒后进位到下一天');
  assert.equal(serialToDateText(-1), null);
  assert.equal(serialToDateText(2958466), null);
  assert.equal(serialToDateText('abc'), null);
});

test('单元格文本值：日期格式的数字给日期文字，普通数字给原文，文本原样（不去空格）', () => {
  assert.equal(cellText(numberCell(46027, 'yyyy-mm-dd')), '2026-01-05');
  assert.equal(cellText(numberCell(46027, 'yyyy-mm-dd hh:mm')), '2026-01-05');
  assert.equal(cellText(numberCell(44565, 'yyyy-mm-dd', { sourceDateSystem: 1904 })), '2026-01-05', '1904 日期系统先换算');
  assert.equal(cellText(numberCell(46027)), '46027');
  assert.equal(cellText(numberCell('0.30000000000000004', '0.00')), '0.30000000000000004');
  assert.equal(cellText({ cellType: 'text', decodedSemanticValue: ' USD ' }), ' USD ');
  assert.equal(cellText({ cellType: 'boolean', decodedSemanticValue: true }), 'TRUE');
  assert.equal(cellText({ cellType: 'blank' }), '');
  assert.equal(cellText(undefined), '');
  assert.equal(cellText({ cellType: 'date', rawLexicalValue: '2026-01-05T00:00:00.000Z' }), '2026-01-05');
  assert.equal(cellText({ cellType: 'date', rawLexicalValue: '2026-01-05T08:30:00' }), '2026-01-05 08:30:00');
});

test('转数字只规整英式千分位与括号负数；其余写法、超过 15 位的值保留文本；空白不算', () => {
  assert.equal(normalizeNumberText('1,234.50'), '1234.50');
  assert.equal(normalizeNumberText('(5)'), '-5');
  assert.equal(normalizeNumberText('( 1,000 )'), '-1000');
  assert.equal(normalizeNumberText(' 12 '), '12');
  assert.equal(normalizeNumberText('(-5)'), '(-5)');
  assert.equal(normalizeNumberText('1,23'), '1,23');

  assert.deepEqual(convertTextToNumber(''), { kind: 'blank' });
  assert.deepEqual(convertTextToNumber('   '), { kind: 'blank' });
  assert.deepEqual(convertTextToNumber('1,234.50'), { kind: 'number', value: 1234.5 });
  assert.deepEqual(convertTextToNumber('(5)'), { kind: 'number', value: -5 });
  assert.deepEqual(convertTextToNumber('-0.10'), { kind: 'number', value: -0.1 });
  assert.deepEqual(convertTextToNumber('123456789012345'), { kind: 'number', value: 123456789012345 });
  for (const text of ['abc', '1.234,50', '1 234.50', '$1,000', 'USD 100', '100-', '12,34.5', '1,234,56', '(-5)', '1234567890123456', '0.1234567890123456']) {
    assert.deepEqual(convertTextToNumber(text), { kind: 'text' }, `「${text}」应保留文本`);
  }
});

test('求和取值：xlsx 数字按 15 位有效数字，文本按原文精确解析，转不成返回 null', () => {
  assert.equal(decimalForSum(numberCell('0.30000000000000004'), '0.30000000000000004'), '0.3');
  assert.equal(decimalForSum(numberCell('100.5'), '100.5'), '100.5');
  // 日期格式的单元格不是金额：正常日期与转不成日期文字的越界序列号都按「转不成数字」计，不参与求和。
  assert.equal(decimalForSum(numberCell('46027', 'yyyy-mm-dd'), '2026-01-05'), null);
  assert.equal(decimalForSum(numberCell('2958466', 'yyyy-mm-dd'), '2958466'), null);
  assert.equal(decimalForSum(numberCell('-5', 'yyyy-mm-dd'), '-5'), null);
  assert.equal(decimalForSum({ cellType: 'text' }, '1,234.50'), '1234.5');
  assert.equal(decimalForSum({ cellType: 'text' }, '(5)'), '-5');
  assert.equal(decimalForSum({ cellType: 'text' }, '0.1234567890123456789'), '0.1234567890123456789', '文本不丢精度');
  assert.equal(decimalForSum({ cellType: 'text' }, 'abc'), null);
  assert.equal(decimalForSum({ cellType: 'blank' }, ''), '');
  assert.equal(decimalForSum(numberCell(46027, 'yyyy-mm-dd'), '2026-01-05'), null, '日期不当金额加');
  assert.equal(significantDigits('-0.00123'), 3);
  assert.equal(significantDigits('1234567890123456'), 16);
});

test('文件名自然排序：数字按数值比，不分大小写；同名文件再按完整路径', () => {
  assert.deepEqual(['b10.xlsx', 'B3.xlsx', 'b2.xlsx', 'a.csv'].sort(compareNatural), ['a.csv', 'b2.xlsx', 'B3.xlsx', 'b10.xlsx']);
  assert.deepEqual(['流水_10', '流水_9', '流水_010', '流水_1'].sort(compareNatural), ['流水_1', '流水_9', '流水_10', '流水_010']);
  assert.deepEqual(sortFilePathsNaturally(['/z/day-2.xlsx', '/a/day-10.xlsx', '/b/day-2.xlsx']), ['/b/day-2.xlsx', '/z/day-2.xlsx', '/a/day-10.xlsx']);
  assert.equal(compareNatural('x', 'x'), 0);
});
