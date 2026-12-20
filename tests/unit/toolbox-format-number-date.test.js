'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const {
  TOOLBOX_MAX_CANONICAL_DECIMAL_CHARS,
  TOOLBOX_MAX_GENERATED_NUMFMT_CHARS,
  addIntegerToDecimal,
  classifyExcelNumberFormat,
  classifyNumericOutput,
  decimalComparable,
  classifyNumberFormatFor,
  getBuiltinNumberFormat,
  gregorianTupleToExcelSerial,
  numberFormatSectionsFor,
  parseDecimalLexical,
  parseOoxmlWallClock,
  serial1904To1900
} = require('../../src/backend/xlsx/number-date');

test.describe('toolbox-format number-date', () => {
  test('locale-dependent built-in 日期/时间格式展开为明确中文格式，未知 id 不降级 General', () => {
    const format56 = getBuiltinNumberFormat(56);
    assert.match(format56, /h/);
    assert.equal(classifyExcelNumberFormat(format56).isDateLike, true);
    assert.equal(getBuiltinNumberFormat(23), null);
  });

  test('科学词法转 canonical plain decimal，保留符号和有效小数位', () => {
    assert.equal(parseDecimalLexical('+001.2300e2').canonical, '123.00');
    assert.equal(parseDecimalLexical('-1e-3').canonical, '-0.001');
    assert.equal(parseDecimalLexical('-0.00').canonical, '-0.00');
    assert.equal(parseDecimalLexical('.5').canonical, '0.5');
    assert.equal(parseDecimalLexical('1e20').canonical, '100000000000000000000');
    assert.equal(decimalComparable('001.2300'), '1.23');
    assert.equal(decimalComparable('-0.00'), '0');
    assert.equal(parseDecimalLexical('abc'), null);
  });

  test('仅 Excel 15 位安全数写 number，其余写 canonical text + @', () => {
    const safe = classifyNumericOutput('123456789012345', 'General');
    assert.equal(safe.outputType, 'number');
    assert.equal(safe.outputValue, 123456789012345);
    assert.equal(safe.numFmt, '0');

    const precision = classifyNumericOutput('1234567890123456', 'General');
    assert.equal(precision.outputType, 'text');
    assert.equal(precision.outputValue, '1234567890123456');
    assert.equal(precision.numFmt, '@');
    assert.equal(precision.reason, 'precision');

    const tiny = classifyNumericOutput('1e-300', 'General');
    assert.equal(tiny.outputType, 'text');
    assert.equal(tiny.reason, 'format-length');
    assert.ok(tiny.canonical.length > TOOLBOX_MAX_GENERATED_NUMFMT_CHARS);

    const scientificFormat = classifyNumericOutput('12.5', '0.00E+00');
    assert.equal(scientificFormat.outputType, 'number');
    assert.equal(scientificFormat.numFmt, '0.#');

    const semanticFormat = classifyNumericOutput('12', '000000');
    assert.equal(semanticFormat.outputType, 'number');
    assert.equal(semanticFormat.numFmt, null);
  });

  test('General/科学格式按有效小数位生成非科学格式，不把词法尾零变成末尾小数点', () => {
    for (const lexical of [
      '1200000.0',
      '1200000.00',
      '-1200000.0',
      '0.000',
      '-0.00'
    ]) {
      const classified = classifyNumericOutput(lexical, 'General');
      assert.equal(classified.outputType, 'number');
      assert.equal(classified.numFmt, '0', lexical);
    }

    assert.equal(classifyNumericOutput('12.50', 'General').numFmt, '0.#');
    assert.equal(classifyNumericOutput('12.05', 'General').numFmt, '0.##');
    assert.equal(classifyNumericOutput('0.0100', 'General').numFmt, '0.##');
    assert.equal(classifyNumericOutput('-0.0100', 'General').numFmt, '0.##');
    assert.equal(classifyNumericOutput('1.0e-3', 'General').numFmt, '0.###');
    assert.equal(classifyNumericOutput('1.2300e-2', 'General').numFmt, '0.####');
    assert.equal(classifyNumericOutput('1.2300e2', 'General').numFmt, '0');
    assert.equal(classifyNumericOutput('1200000.0', '0.00E+00').numFmt, '0');
    const formatBoundary = classifyNumericOutput('1.0e-237', 'General');
    assert.equal(formatBoundary.outputType, 'number');
    assert.equal(formatBoundary.numFmt.length, TOOLBOX_MAX_GENERATED_NUMFMT_CHARS - 1);
    for (const lexical of [
      '1.0e-238',
      `0.${'0'.repeat(239)}`
    ]) {
      const classified = classifyNumericOutput(lexical, 'General');
      assert.equal(classified.outputType, 'text', lexical);
      assert.equal(classified.numFmt, '@', lexical);
      assert.equal(classified.reason, 'format-length', lexical);
    }
    for (const sourceFormat of ['0.00', '#,##0.00', '000000']) {
      assert.equal(classifyNumericOutput('1200000.0', sourceFormat).numFmt, null, sourceFormat);
    }
  });

  test('canonical plain decimal 受 Excel 单元格文本上限约束，极端指数快速 fail-closed', () => {
    assert.equal(TOOLBOX_MAX_CANONICAL_DECIMAL_CHARS, 32767);

    const boundary = parseDecimalLexical('1e-32765');
    assert.equal(boundary.canonical.length, TOOLBOX_MAX_CANONICAL_DECIMAL_CHARS);
    assert.equal(parseDecimalLexical('1e-32766'), null);
    assert.equal(
      parseDecimalLexical('1e32766').canonical.length,
      TOOLBOX_MAX_CANONICAL_DECIMAL_CHARS
    );
    assert.equal(parseDecimalLexical('1e32767'), null);

    const startedAt = performance.now();
    for (const lexical of ['1e-1000000', '1e1000000']) {
      assert.throws(
        () => classifyNumericOutput(lexical, 'General'),
        (error) => {
          assert.equal(error.code, 'TOOLBOX_DECIMAL_CANONICAL_TOO_LONG');
          assert.equal(error.maxCanonicalChars, TOOLBOX_MAX_CANONICAL_DECIMAL_CHARS);
          return true;
        }
      );
    }
    assert.ok(
      performance.now() - startedAt < 1000,
      '短词法的极端指数应在 1 秒内快速拒绝，不能先展开百万字符'
    );

    for (const lexical of ['1e-300', '1e308']) {
      const classified = classifyNumericOutput(lexical, 'General');
      assert.equal(classified.outputType, 'text');
      assert.ok(classified.canonical.length < TOOLBOX_MAX_CANONICAL_DECIMAL_CHARS);
    }
  });

  test('日期格式分类跳过引号、转义、颜色和条件，识别 elapsed time', () => {
    assert.equal(classifyExcelNumberFormat('mm-dd-yy').kind, 'date');
    for (const monthOnly of ['m', 'mm', 'mmm', 'mmmm']) {
      assert.equal(classifyExcelNumberFormat(monthOnly).kind, 'date', `${monthOnly} 是月份`);
    }
    assert.equal(classifyExcelNumberFormat('m/d/yy h:mm').kind, 'datetime');
    assert.equal(classifyExcelNumberFormat('h:mm').kind, 'time');
    assert.equal(classifyExcelNumberFormat('mm:ss').kind, 'time');
    assert.equal(classifyExcelNumberFormat('[h]:mm').kind, 'time');
    assert.equal(classifyExcelNumberFormat('[Red][>=100]0.00').kind, 'number');
    assert.equal(classifyExcelNumberFormat('"yyyy" 0').kind, 'number');
    assert.equal(classifyExcelNumberFormat('0.00E+00').isScientific, true);
  });

  test('1904 serial 用十进制定点加 1462，不经过浮点', () => {
    assert.equal(serial1904To1900('0'), '1462');
    assert.equal(serial1904To1900('45292.5000000000'), '46754.5000000000');
    assert.equal(addIntegerToDecimal('-0.5', 1462), '1461.5');
  });

  test('OOXML t=d 按 wall-clock 转 1900 serial，忽略 Z/offset 且不使用本地时区', () => {
    assert.equal(gregorianTupleToExcelSerial('1900-01-01T00:00:00Z'), '1');
    assert.equal(gregorianTupleToExcelSerial('1900-02-28T00:00:00-05:00'), '59');
    assert.equal(gregorianTupleToExcelSerial('1900-03-01T12:00:00-08:00'), '61.5');
    assert.equal(gregorianTupleToExcelSerial('1900-03-01T12:00:00+01:00'), '61.5');
    assert.equal(
      gregorianTupleToExcelSerial('2026-07-29T08:30:00Z'),
      gregorianTupleToExcelSerial('2026-07-29T08:30:00-04:00')
    );
    assert.equal(parseOoxmlWallClock('1900-02-29T00:00:00'), null);
    assert.equal(parseOoxmlWallClock('1899-12-31'), null);
    assert.equal(parseOoxmlWallClock('10000-01-01'), null);
  });

  // release/v3.2.33 审查第 3 轮（资金红线）：分段格式里只有零值一段写成时间，整条格式算成「含日期」，金额被当成时间。
  test('分段格式按数值实际用到的那一段归类：正数、负数、零各自一段，条件与没写条件的段两种取法不一致时拿不准', () => {
    const accounting = '#,##0.00;[Red](#,##0.00);hh:mm';
    assert.deepEqual([46357, -46357.5, 0].map((value) => numberFormatSectionsFor(accounting, value)), [['#,##0.00'], ['[Red](#,##0.00)'], ['hh:mm']]);
    assert.deepEqual([46357, 0].map((value) => classifyNumberFormatFor(accounting, value).kind), ['number', 'time']);
    // 只有两段时零值用第一段；文字段（@ 或第四段）不算。
    assert.deepEqual([0, -5].map((value) => numberFormatSectionsFor('0.00;h:mm', value)), [['0.00'], ['h:mm']]);
    assert.deepEqual(numberFormatSectionsFor('yyyy/m/d;@', 46357), ['yyyy/m/d']);
    assert.deepEqual(numberFormatSectionsFor('0.00;-0.00;h:mm;@', 0), ['h:mm']);
    // 引号里的分号不分段；条件段与没写条件的段。
    assert.deepEqual(numberFormatSectionsFor('"a;h"0.00', 5), ['"a;h"0.00']);
    assert.deepEqual(numberFormatSectionsFor('[>=1000]0.00;h:mm', 100), ['h:mm']);
    assert.deepEqual(numberFormatSectionsFor('[>1000]0.00', 5), ['[>1000]0.00', 'General']);
    assert.deepEqual(numberFormatSectionsFor('[>100]0.00;h:mm;0', 5), ['0', 'h:mm']);
    assert.equal(classifyNumberFormatFor('[>100]0.00;h:mm;0', 5), null);
    // 读不出数值时各段都可能用到。
    assert.deepEqual(numberFormatSectionsFor('0.00;h:mm', 'abc'), ['0.00', 'h:mm']);
    assert.equal(classifyNumberFormatFor('0.00;h:mm', 'abc'), null);
    // 整条里没有日期、时间写法的，与按整条归类相同。
    assert.deepEqual(classifyNumberFormatFor('[Red][>=100]0.00', 5), classifyExcelNumberFormat('[Red][>=100]0.00'));
  });
});
