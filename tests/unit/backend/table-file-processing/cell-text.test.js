'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cellText,
  convertTextToNumber,
  decimalForSum,
  isCalendarDateNumber,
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
  // 没有日期部分的当天时刻：进位后回到 00:00:00，不变成 1900-01-01（release/v3.2.33 审查第 2 轮 P1）。
  assert.equal(serialToDateText(0.999999), '00:00:00');
  assert.equal(serialToDateText(0.99999), '23:59:59');
  assert.equal(serialToDateText(1.999999), '1900-01-02');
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

// release/v3.2.33 审查第 1 轮：1904 日期系统的工作簿里，当天时刻被加上 1904-01-01，按时间拆分、分组都对不上。
test('当天时刻、累计时长与日期系统无关：1900 与 1904 的工作簿给出同样的文字；带日期的照常换算', () => {
  const both = (raw, format) => [1900, 1904].map((sourceDateSystem) => cellText(numberCell(raw, format, { sourceDateSystem })));
  assert.deepEqual(both(0.5, 'h:mm'), ['12:00:00', '12:00:00']);
  assert.deepEqual(both('0', 'h:mm:ss'), ['00:00:00', '00:00:00']);
  assert.deepEqual(both(0.999988425925926, 'h:mm:ss AM/PM'), ['23:59:59', '23:59:59']);
  assert.deepEqual(both(0.25, '[$-409]h:mm AM/PM;@'), ['06:00:00', '06:00:00']);
  assert.deepEqual(both(1.0625, '[h]:mm:ss'), ['25:30:00', '25:30:00'], '累计时长按总时数，不变成 1900-01-01');
  assert.deepEqual(both(0.25, '[h]:mm'), ['06:00:00', '06:00:00']);
  // 23:59:59.9 四舍五入到整秒：时刻回到 00:00:00，累计时长是 24 小时。
  assert.deepEqual(both(0.999999, 'h:mm:ss'), ['00:00:00', '00:00:00']);
  assert.deepEqual(both(0.9999943, 'h:mm AM/PM'), ['00:00:00', '00:00:00']);
  assert.deepEqual(both(0.999999, '[h]:mm:ss'), ['24:00:00', '24:00:00']);
  // 负数只可能是时长（1904 日期系统的工作簿能显示负时长），不变成 1903 年的某一天。
  assert.deepEqual(both(-0.5, '[h]:mm:ss'), ['-12:00:00', '-12:00:00']);
  assert.deepEqual(both(-1.25, 'h:mm'), ['-30:00:00', '-30:00:00']);
  assert.deepEqual(both(-0.000001, '[h]:mm:ss'), ['00:00:00', '00:00:00'], '不足半秒，不写成 -00:00:00');
  // 有日期的：同一时刻在两种系统里差 1462 天，换算后一致；只显示时间、但值带日期的同样换算。
  assert.equal(cellText(numberCell(46027.5, 'yyyy-mm-dd hh:mm', { sourceDateSystem: 1900 })), '2026-01-05 12:00:00');
  assert.equal(cellText(numberCell(44565.5, 'yyyy-mm-dd hh:mm', { sourceDateSystem: 1904 })), '2026-01-05 12:00:00');
  assert.equal(cellText(numberCell(44565.5, 'h:mm', { sourceDateSystem: 1904 })), '2026-01-05 12:00:00');
  // 1904 系统的 0 是 1904-01-01：列格式显示日期时照常给日期。
  assert.equal(cellText(numberCell(0, 'yyyy-mm-dd', { sourceDateSystem: 1904 })), '1904-01-01');
});

// release/v3.2.33 审查第 3 轮（资金红线）：只有零值一段是时间的金额格式，正数被写成 2026-12-01，也不计入求和。
test('分段格式只看这个数用到的那一段：按金额显示的给原来的数并计入求和，按日期、时间显示的照旧；看不出用哪一段的不计入', () => {
  const both = (raw, format) => [1900, 1904].map((sourceDateSystem) => {
    const cell = numberCell(raw, format, { sourceDateSystem });
    return [cellText(cell), decimalForSum(cell, cellText(cell)), isCalendarDateNumber(cell)];
  });
  const alike = (...expected) => [expected, expected];
  const zeroAsTime = '#,##0.00;[Red](#,##0.00);hh:mm';
  assert.deepEqual(both(46357, zeroAsTime), alike('46357', '46357', false));
  assert.deepEqual(both(-46357.5, zeroAsTime), alike('-46357.5', '-46357.5', false));
  assert.deepEqual(both(0, zeroAsTime), alike('00:00:00', null, false));
  assert.deepEqual(both(46357, '[>=1000]0.00;h:mm'), alike('46357', '46357', false));
  assert.deepEqual(both(0.5, '[>=1000]0.00;h:mm'), alike('12:00:00', null, false));
  assert.deepEqual(both(0.5, '[<1]h:mm;yyyy-mm-dd'), alike('12:00:00', null, false));
  assert.deepEqual(both(46357, '[<1]h:mm;yyyy-mm-dd'), [['2026-12-01', null, true], ['2030-12-02', null, true]]);
  // 最常见的日期格式带一段文字（;@），照旧是日期；引号里的分号不分段。
  assert.deepEqual(both(46357, 'yyyy/m/d;@')[0], ['2026-12-01', null, true]);
  assert.deepEqual(both(46357, '"a;h"0.00')[0], ['46357', '46357', false]);
  assert.deepEqual(both(5, '[>100]0.00;h:mm;0'), alike('5', null, false));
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
  // 比最小正规数还小的非零值，转成浮点会丢位甚至变成 0：按文件里的原文算。
  assert.equal(decimalForSum(numberCell('1e-400'), '1e-400'), `0.${'0'.repeat(399)}1`);
  assert.equal(decimalForSum(numberCell('-3e-324'), '-3e-324'), `-0.${'0'.repeat(323)}3`);
  for (const zero of ['0', '0.00', '-0', '0e5']) assert.equal(decimalForSum(numberCell(zero), zero), '0');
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
