const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseNumericValue,
  roundAmount,
  roundAmountHighPrecision,
  sumAmounts,
  verifyStatementEndingBalance,
  calculateEndingBalanceFromAmounts,
  sanitizeAmountValue,
  sanitizeSignedAmountValue,
  hasEffectiveAmount,
  splitSignedAmountValue,
  normalizeCurrencyAlias,
  extractCurrencyAliases,
  resolveCurrencyValue,
  normalizeDateExportValue,
  parseDateValue,
  stripDateTimeSuffix,
  inferDateCellFormat,
  toExcelSerial,
  isRegexLiteral,
  compileRegexLiteral,
  matchAmountSplitConditionValue,
  readNegativeAmount,
  convertNegativeAmountPair,
  classifyNegativeAmountCounterpart,
  isZeroAmountText,
  formatPlainNumber
} = require('../../../../src/backend/file-service/normalizers');

// ========================================================================
// 1. 金额归一（parseNumericValue / roundAmount / sanitize* / splitSigned*）
// ========================================================================

test.describe('parseNumericValue — 数值解析', () => {
  test('null / undefined / 空字符串 → null', () => {
    assert.equal(parseNumericValue(null), null);
    assert.equal(parseNumericValue(undefined), null);
    assert.equal(parseNumericValue(''), null);
  });

  test('数字直接透传', () => {
    assert.equal(parseNumericValue(1234.56), 1234.56);
    assert.equal(parseNumericValue(0), 0);
    assert.equal(parseNumericValue(-99.9), -99.9);
  });

  test('千分位字符串 → 去逗号转数', () => {
    assert.equal(parseNumericValue('1,234.56'), 1234.56);
    assert.equal(parseNumericValue('1,000,000'), 1000000);
  });

  test('带正负号字符串', () => {
    assert.equal(parseNumericValue('+10'), 10);
    assert.equal(parseNumericValue('-99.9'), -99.9);
  });

  test('非法字符串 → null', () => {
    assert.equal(parseNumericValue('abc'), null);
    assert.equal(parseNumericValue('1.2.3'), null);
    assert.equal(parseNumericValue('--10'), null);
  });
});

test.describe('roundAmount / roundAmountHighPrecision', () => {
  test('roundAmount 保留 2 位小数', () => {
    assert.equal(roundAmount(1.234), 1.23);
    assert.equal(roundAmount(1.235), 1.24);
    assert.equal(roundAmount(100), 100);
  });

  test('roundAmountHighPrecision 保留 12 位', () => {
    assert.equal(roundAmountHighPrecision(1.123456789012345), 1.123456789012);
  });
});

// v3.2.17 D2（用户反馈 SCB-SG）：两位小数逐笔累加到万级以上时，12 位取整去不掉浮点尾差，
// 提示里的收支合计带长尾数，发生额计算的期末余额带尾差后超过 15 位有效数字被写成文本。
// 合成数据：150 笔两位小数收入，朴素累加为 5126.100000000002、加种子为 2005126.2100000002。
const NOISY_CREDITS = Array.from({ length: 150 }, (_, index) => (
  [12.34, 56.78, 9.99, 0.37, 101.01, 48.6, 3.33, 77.77, 25.5, 6.05][index % 10]
));

test.describe('sumAmounts — 金额加减按输入小数位取整（v3.2.17 D2）', () => {
  test('合成数据确实能在旧口径下产生尾差', () => {
    const naive = roundAmountHighPrecision(NOISY_CREDITS.reduce((sum, value) => sum + value, 0));
    assert.equal(naive, 5126.100000000002);
    assert.equal(roundAmountHighPrecision(2000000.11 + naive), 2005126.2100000002);
  });

  test('两位小数累加与加减还原精确值', () => {
    assert.equal(sumAmounts(NOISY_CREDITS), 5126.1);
    assert.equal(sumAmounts([2000000.11, sumAmounts(NOISY_CREDITS), -0]), 2005126.21);
    assert.equal(sumAmounts([0.1, 0.2]), 0.3);
    assert.equal(sumAmounts([2008582.88, -2005126.21]), 3456.67);
  });

  test('保留输入的高精度小数（PRD v1.5.0 最多 12 位），超过 12 位与 roundAmountHighPrecision 同口径', () => {
    assert.equal(sumAmounts([1.123456789012, 2]), 3.123456789012);
    assert.equal(sumAmounts([1e-7, 1]), 1.0000001);
    assert.equal(sumAmounts([1.123456789012345, 0]), roundAmountHighPrecision(1.123456789012345));
  });

  test('空数组为 0；整数、负数与字符串数值', () => {
    assert.equal(sumAmounts([]), 0);
    assert.equal(sumAmounts([100, -30]), 70);
    assert.equal(sumAmounts(['10.5', '-0.25']), 10.25);
    assert.ok(Number.isNaN(sumAmounts([1, Number.NaN])));
  });

  test('逐日校验的收支合计、预期与差额无尾差；判定不变', () => {
    const entries = NOISY_CREDITS.map((creditAmount) => ({ creditAmount, debitAmount: 0, balanceValue: null }));
    entries[0].balanceValue = 2003469.12;
    entries[1].balanceValue = 2003525.9;
    const unresolved = verifyStatementEndingBalance({ anchorBalance: 2000000.11, entries, dateLabel: '2026-11-02' });
    assert.deepEqual([unresolved.status, unresolved.creditAmountSum, unresolved.debitAmountSum, unresolved.expectedBalance],
      ['unresolved', 5126.1, 0, 2005126.21]);

    const single = entries.map((entry, index) => ({ ...entry, balanceValue: index === 0 ? 2005126.22 : null }));
    const mismatch = verifyStatementEndingBalance({ anchorBalance: 2000000.11, entries: single, dateLabel: '2026-11-02' });
    assert.deepEqual([mismatch.status, mismatch.expectedBalance, mismatch.difference], ['mismatch', 2005126.21, 0.01]);

    const matched = entries.map((entry, index) => ({ ...entry, balanceValue: index === 0 ? 2005126.21 : null }));
    assert.equal(verifyStatementEndingBalance({ anchorBalance: 2000000.11, entries: matched, dateLabel: '2026-11-02' }).status, 'match');
  });

  test('发生额计算的期末余额无尾差', () => {
    const entries = NOISY_CREDITS.map((creditAmount) => ({ creditAmount, debitAmount: 0 }));
    assert.equal(calculateEndingBalanceFromAmounts({ previousEndBalance: 2000000.11, entries }), 2005126.21);
    entries.push({ creditAmount: 0, debitAmount: 500.25 });
    assert.equal(calculateEndingBalanceFromAmounts({ previousEndBalance: 2000000.11, entries }), 2004625.96);
  });
});

test.describe('sanitizeAmountValue — 金额清洗', () => {
  test('空值 → 空字符串', () => {
    assert.equal(sanitizeAmountValue(null), '');
    assert.equal(sanitizeAmountValue(undefined), '');
    assert.equal(sanitizeAmountValue(''), '');
  });

  test('数字 → 字符串', () => {
    assert.equal(sanitizeAmountValue(1.23), '1.23');
    assert.equal(sanitizeAmountValue(0), '0');
  });

  test('剥离非数字字符', () => {
    assert.equal(sanitizeAmountValue('abc1.23xyz'), '1.23');
    assert.equal(sanitizeAmountValue('¥1,234.56'), '1234.56');
  });

  test('多点合并为单点（保留首点）', () => {
    assert.equal(sanitizeAmountValue('1.2.3'), '1.23');
  });

  test('补 0：".5" → "0.5"', () => {
    assert.equal(sanitizeAmountValue('.5'), '0.5');
  });
});

test.describe('sanitizeSignedAmountValue — 带符号金额清洗', () => {
  test('正号保留', () => {
    assert.equal(sanitizeSignedAmountValue('+1.23'), '+1.23');
  });

  test('负号保留', () => {
    assert.equal(sanitizeSignedAmountValue('-1.23'), '-1.23');
  });

  test('混合字符 → 仅保留首符号和数字', () => {
    assert.equal(sanitizeSignedAmountValue('abc-1.23xyz'), '-1.23');
  });

  test('数字直接 → 无符号', () => {
    assert.equal(sanitizeSignedAmountValue(100), '100');
  });
});

test.describe('hasEffectiveAmount — 有效金额判断', () => {
  test('空值 / 0 → false', () => {
    assert.equal(hasEffectiveAmount(''), false);
    assert.equal(hasEffectiveAmount('0'), false);
    assert.equal(hasEffectiveAmount('0.00'), false);
    assert.equal(hasEffectiveAmount(null), false);
  });

  test('非零数值 → true', () => {
    assert.equal(hasEffectiveAmount('1.23'), true);
    assert.equal(hasEffectiveAmount(100), true);
  });

  test('字符串带千分位 → true', () => {
    // 注：hasEffectiveAmount 先经 sanitizeAmountValue（剥逗号），再 parseNumericValue
    assert.equal(hasEffectiveAmount('1,234.56'), true);
  });
});

test.describe('splitSignedAmountValue — 带符号金额拆 Credit/Debit', () => {
  test('正数 → Credit', () => {
    const r = splitSignedAmountValue('+100');
    assert.equal(r.creditAmount, '100');
    assert.equal(r.debitAmount, '');
    assert.equal(r.hasCreditAmount, true);
    assert.equal(r.hasDebitAmount, false);
  });

  test('负数 → Debit（绝对值）', () => {
    const r = splitSignedAmountValue('-100.50');
    assert.equal(r.creditAmount, '');
    assert.equal(r.debitAmount, '100.5');
    assert.equal(r.hasCreditAmount, false);
    assert.equal(r.hasDebitAmount, true);
  });

  test('0 → 双空', () => {
    const r = splitSignedAmountValue('0');
    assert.equal(r.creditAmount, '');
    assert.equal(r.debitAmount, '');
    assert.equal(r.hasCreditAmount, false);
    assert.equal(r.hasDebitAmount, false);
  });

  test('空 → 双空', () => {
    const r = splitSignedAmountValue('');
    assert.equal(r.creditAmount, '');
    assert.equal(r.debitAmount, '');
  });

  test('无符号正数（默认正）→ Credit', () => {
    const r = splitSignedAmountValue('100');
    assert.equal(r.creditAmount, '100');
    assert.equal(r.debitAmount, '');
  });
});

// ========================================================================
// 2. 币种归一（normalizeCurrencyAlias / extractCurrencyAliases / resolveCurrencyValue）
// ========================================================================

test.describe('normalizeCurrencyAlias — 别名规范化', () => {
  test('英文大小写归一 + 小写', () => {
    assert.equal(normalizeCurrencyAlias('USD'), 'usd');
    assert.equal(normalizeCurrencyAlias('Usd'), 'usd');
  });

  test('括号剥离（半角 / 全角 / 方括号）', () => {
    assert.equal(normalizeCurrencyAlias('美元(USD)'), '美元usd');
    assert.equal(normalizeCurrencyAlias('美元（USD）'), '美元usd');
    assert.equal(normalizeCurrencyAlias('美元[USD]'), '美元usd');
  });

  test('分隔符统一为 /（中英文逗号 / 顿号 / 分号 / 全角斜杠）', () => {
    assert.equal(normalizeCurrencyAlias('RMB,CNY'), 'rmb/cny');
    assert.equal(normalizeCurrencyAlias('RMB、CNY'), 'rmb/cny');
    assert.equal(normalizeCurrencyAlias('RMB；CNY'), 'rmb/cny');
    assert.equal(normalizeCurrencyAlias('RMB／CNY'), 'rmb/cny');
  });

  test('空白全剥', () => {
    assert.equal(normalizeCurrencyAlias('US D'), 'usd');
    assert.equal(normalizeCurrencyAlias('RMB / CNY'), 'rmb/cny');
  });
});

test.describe('extractCurrencyAliases — 提取别名列表', () => {
  test('空 → 空数组', () => {
    assert.deepEqual(extractCurrencyAliases(''), []);
    assert.deepEqual(extractCurrencyAliases(null), []);
  });

  test('单值 → 单元素', () => {
    assert.deepEqual(extractCurrencyAliases('USD'), ['usd']);
  });

  test('多值（斜杠分隔）→ 完整 + 分组', () => {
    const r = extractCurrencyAliases('RMB/CNY');
    assert.ok(r.includes('rmb/cny'));
    assert.ok(r.includes('rmb'));
    assert.ok(r.includes('cny'));
  });

  test('去重', () => {
    const r = extractCurrencyAliases('USD/USD');
    // 完整 'usd/usd' + 拆出的 'usd' 两次（去重）= 'usd/usd' + 'usd'
    assert.equal(new Set(r).size, r.length);
  });
});

test.describe('resolveCurrencyValue — 币种解析（含模糊匹配）', () => {
  const mappings = [
    { aliases: ['美元', 'usd'], englishCode: 'USD' },
    { aliases: ['人民币', 'rmb', 'cny'], englishCode: 'CNY' },
    { aliases: ['港币', 'hkd'], englishCode: 'HKD' }
  ];

  test('空值 → 空 + 无 issue', () => {
    const r = resolveCurrencyValue('', mappings);
    assert.equal(r.value, '');
    assert.equal(r.issue, null);
  });

  test('纯英文（A-Z + 空格 + 横线）→ 直通', () => {
    const r = resolveCurrencyValue('SGD', mappings);
    assert.equal(r.value, 'SGD');
    assert.equal(r.issue, null);
  });

  test('中文匹配 → 返回英文 code', () => {
    const r = resolveCurrencyValue('美元', mappings);
    assert.equal(r.value, 'USD');
    assert.equal(r.issue, null);
  });

  test('多映射别名命中', () => {
    const r = resolveCurrencyValue('人民币', mappings);
    assert.equal(r.value, 'CNY');
  });

  test('allowFuzzy=false（v3.2.16 按币种取大账号）：精确名称照常换算，包含式模糊命中改为原值 + issue', () => {
    assert.equal(resolveCurrencyValue('美元', mappings, { allowFuzzy: false }).value, 'USD');
    const strict = resolveCurrencyValue('美元结算', mappings, { allowFuzzy: false });
    assert.equal(strict.value, '美元结算');
    assert.equal(strict.issue.type, 'currency-unmapped');
    // 默认（其他 MerchantId 模式）保持模糊匹配不变
    assert.equal(resolveCurrencyValue('美元结算', mappings).value, 'USD');
  });

  test('未匹配 → 原值 + issue', () => {
    const r = resolveCurrencyValue('比特币', mappings);
    assert.equal(r.value, '比特币');
    assert.equal(r.issue.type, 'currency-unmapped');
    assert.equal(r.issue.rawValue, '比特币');
  });
});

// ========================================================================
// 3. 日期归一（normalizeDateExportValue / stripDateTimeSuffix / inferDateCellFormat / toExcelSerial）
// ========================================================================

test.describe('normalizeDateExportValue — 日期解析主入口', () => {
  test('null / undefined / 空 → 空结果', () => {
    const r = normalizeDateExportValue(null);
    assert.equal(r.value, '');
    assert.equal(r.date, null);
  });

  test('Date 实例 → 截到日级别', () => {
    const input = new Date(2026, 4, 22, 14, 30, 45); // 月份 0-based: 4 = May
    const r = normalizeDateExportValue(input);
    assert.equal(r.value, '2026-05-22');
    assert.equal(r.date instanceof Date, true);
  });

  test('Excel 序列号（数值）→ 日期', () => {
    // Excel 序列号 46168 ≈ 2026-05-22（基于 1899-12-30 epoch）
    const r = normalizeDateExportValue(toExcelSerial(new Date(2026, 4, 22)));
    assert.equal(r.value, '2026-05-22');
  });

  test('字符串 yyyy-mm-dd', () => {
    const r = normalizeDateExportValue('2026-05-22');
    assert.equal(r.value, '2026-05-22');
    assert.equal(r.displayFormat, 'yyyy-mm-dd');
  });

  test('字符串 yyyy/mm/dd → 保留 displayFormat', () => {
    const r = normalizeDateExportValue('2026/05/22');
    assert.equal(r.value, '2026/05/22');
    assert.equal(r.displayFormat, 'yyyy/mm/dd');
  });

  test('字符串 yyyymmdd', () => {
    const r = normalizeDateExportValue('20260522');
    assert.ok(r.date instanceof Date);
    assert.equal(r.displayFormat, 'yyyymmdd');
  });

  test('字符串 中文 年月日', () => {
    const r = normalizeDateExportValue('2026年5月22日');
    assert.equal(r.value, '2026-05-22');
  });

  test('字符串 英文月份（22 May 2026）', () => {
    const r = normalizeDateExportValue('22 May 2026');
    assert.equal(r.value, '2026-05-22');
  });

  test('字符串 英文月份（May 22 2026）', () => {
    const r = normalizeDateExportValue('May 22 2026');
    assert.equal(r.value, '2026-05-22');
  });

  test('非法日期（month=13）→ 空 / fallback 解析', () => {
    const r = normalizeDateExportValue('2026-13-01');
    // 不在 yyyy-mm-dd 严格分支 → 走 fallback；fallback 用 new Date() 可能解析为下一年
    // 仅断言不抛错（不绑死语义）
    assert.ok(r.date === null || r.date instanceof Date);
  });
});

// v3.2.21：模板「日期格式」（templates.date_format → dateParseOrder）只决定文本日期中日、月的先后
test.describe('normalizeDateExportValue — 日期顺序 dateParseOrder（v3.2.21 模板日期格式）', () => {
  const parse = (value, dateParseOrder) => normalizeDateExportValue(value, { dateParseOrder }).value;
  const isoOf = (value, dateParseOrder) => {
    const { date } = normalizeDateExportValue(value, { dateParseOrder });
    return date ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}` : '';
  };

  test('MDY：日 ≤ 12 的 mm/dd/yyyy 读成月在前（各分隔符、两位年、时间后缀）', () => {
    for (const value of ['09/10/2026', '09-10-26', '09.10.2026', '09/10/2026 14:30:05', '09/10/2026, 2:30 PM']) {
      assert.equal(parse(value, 'MDY'), '2026-09-10', value);
    }
    assert.equal(parse('9/1/2026', 'MDY'), '2026-09-01');
  });

  test('MDY：月在前不是有效日期时改按日在前', () => {
    assert.equal(parse('13/09/2026', 'MDY'), '2026-09-13');
  });

  test('auto 与 DMY 相同：日在前，日在前无效时改按月在前', () => {
    for (const order of ['auto', 'DMY', undefined]) {
      assert.equal(parse('09/10/2026', order), '2026-10-09', String(order));
      assert.equal(parse('09-10-26', order), '2026-10-09', String(order));
      assert.equal(parse('09/13/2026', order), '2026-09-13', String(order));
    }
  });

  test('年在前、8 位数字、英文月份、Excel 序列号与 Date 不受日期顺序影响', () => {
    for (const order of ['auto', 'DMY', 'MDY']) {
      for (const value of ['2026-09-10', '2026/09/10', '20260910', '2026年09月10日', '10 Sep 2026',
        toExcelSerial(new Date(2026, 8, 10)), new Date(2026, 8, 10)]) {
        assert.equal(isoOf(value, order), '2026-09-10', `${order} ${value}`);
      }
    }
  });

  // v3.2.38：年月日时分秒连写的 14 位数字，只在模板选了 YMDHMS 时识别，只取日期
  test('YMDHMS：14 位数字读出年月日，文本与数值单元格相同；其余三档照旧读不出', () => {
    for (const value of ['20261228181230', ' 20261228181230 ', 20261228181230, '20261228000000', '20261228235959']) {
      assert.equal(parse(value, 'YMDHMS'), '2026-12-28', String(value));
      for (const order of ['auto', 'DMY', 'MDY', undefined]) assert.equal(parse(value, order), '', `${order} ${value}`);
    }
    assert.equal(isoOf('20280229120000', 'YMDHMS'), '2028-02-29');
    // 跨 Sheet 回填、余额校验关闭宽松解析时同样识别
    assert.equal(normalizeDateExportValue('20261228181230', { dateParseOrder: 'YMDHMS', looseFallback: false }).value, '2026-12-28');
  });

  test('YMDHMS：月、日、时、分、秒不合理，或不是 14 位数字时读不出，不猜', () => {
    for (const value of ['20261328181230', '20260028181230', '20260230181230', '20270229120000', '20261228241230', '20261228186030', '20261228181260',
      '2026122818123', '202612281812', '202612281812301', '20261228 181230', '20261228T181230', '2026122818123X']) {
      assert.equal(parse(value, 'YMDHMS'), '', value);
    }
  });

  test('YMDHMS：其他写法与 auto 读法相同', () => {
    for (const value of ['09/10/2026', '09-10-26', '09/13/2026', '13/13/2026', '2026-12-28 18:12:30', '2026/12/28', '20261228', '28122026', '261228',
      '28 Dec 2026', '2026年12月28日', '合计', '', toExcelSerial(new Date(2026, 11, 28)), new Date(2026, 11, 28)]) {
      assert.equal(parse(value, 'YMDHMS'), parse(value, 'auto'), String(value));
    }
  });

  // 只验证日、月都超过 12 的情形；不代表所有非法日期都为空：如 02/30/2026 两种顺序都无效，
  //   最后按 new Date 兜底会进位成 2026-03-02（既有语义，本次不改）
  test('日、月都超过 12 时为空（如 13/13/2026）', () => {
    for (const order of ['auto', 'DMY', 'MDY']) {
      assert.equal(parse('13/13/2026', order), '', order);
    }
  });
});

test.describe('parseDateValue — 仅返回 date 实例', () => {
  test('返回 normalizeDateExportValue 的 date 字段', () => {
    const r = parseDateValue('2026-05-22');
    assert.ok(r instanceof Date);
    assert.equal(r.getFullYear(), 2026);
    assert.equal(r.getMonth(), 4); // 0-based
    assert.equal(r.getDate(), 22);
  });

  test('空 → null', () => {
    assert.equal(parseDateValue(''), null);
    assert.equal(parseDateValue(null), null);
  });
});

test.describe('stripDateTimeSuffix — 剥时间后缀', () => {
  test('ISO 8601 时间剥离', () => {
    assert.equal(stripDateTimeSuffix('2026-05-22T14:30:00Z'), '2026-05-22');
    assert.equal(stripDateTimeSuffix('2026-05-22t14:30'), '2026-05-22');
  });

  test('空格 + 时间剥离', () => {
    assert.equal(stripDateTimeSuffix('2026-05-22 14:30'), '2026-05-22');
    assert.equal(stripDateTimeSuffix('2026-05-22 14:30:45'), '2026-05-22');
  });

  test('AM/PM 后缀剥离', () => {
    assert.equal(stripDateTimeSuffix('2026-05-22 02:30 PM'), '2026-05-22');
  });

  test('无时间后缀 → 原样', () => {
    assert.equal(stripDateTimeSuffix('2026-05-22'), '2026-05-22');
  });
});

test.describe('inferDateCellFormat — 格式推断', () => {
  test('8 位数字 → yyyymmdd', () => {
    assert.equal(inferDateCellFormat('20260522'), 'yyyymmdd');
  });

  test('yyyy/mm/dd 格式', () => {
    assert.equal(inferDateCellFormat('2026/05/22'), 'yyyy/mm/dd');
  });

  test('其他 → yyyy-mm-dd', () => {
    assert.equal(inferDateCellFormat('2026-05-22'), 'yyyy-mm-dd');
    assert.equal(inferDateCellFormat('随意输入'), 'yyyy-mm-dd');
  });
});

test.describe('toExcelSerial — JS Date → Excel 序列号', () => {
  test('1900-01-01（Excel epoch 之后）', () => {
    // Excel 1900-01-01 序列号通常 = 2（受 1900 闰年 bug 影响）
    const r = toExcelSerial(new Date(1900, 0, 1));
    assert.equal(typeof r, 'number');
    assert.ok(r >= 1 && r <= 3);
  });

  test('2026-05-22 → 合理范围', () => {
    const r = toExcelSerial(new Date(2026, 4, 22));
    assert.ok(r > 46000 && r < 47000);
  });
});

// ========================================================================
// 4. 正则字面量（isRegexLiteral / compileRegexLiteral / matchAmountSplitConditionValue）
// ========================================================================

test.describe('isRegexLiteral — 识别 /pattern/flags 字面量', () => {
  test('合法字面量 → true', () => {
    assert.equal(isRegexLiteral('/abc/'), true);
    assert.equal(isRegexLiteral('/abc/i'), true);
    assert.equal(isRegexLiteral('/^\\d+$/g'), true);
  });

  test('非字面量 → false', () => {
    assert.equal(isRegexLiteral('abc'), false);
    assert.equal(isRegexLiteral('/abc'), false);
    assert.equal(isRegexLiteral('abc/'), false);
    assert.equal(isRegexLiteral(''), false);
  });

  test('非字符串 → false', () => {
    assert.equal(isRegexLiteral(123), false);
    assert.equal(isRegexLiteral(null), false);
    assert.equal(isRegexLiteral(undefined), false);
  });
});

test.describe('compileRegexLiteral — 字面量 → RegExp 实例', () => {
  test('合法字面量 → RegExp', () => {
    const r = compileRegexLiteral('/^abc$/i');
    assert.ok(r instanceof RegExp);
    assert.equal(r.flags, 'i');
    assert.equal(r.source, '^abc$');
  });

  test('非法字面量 → 抛错', () => {
    assert.throws(() => compileRegexLiteral('abc'), /非法的正则表达式字面量/);
  });
});

test.describe('matchAmountSplitConditionValue — 金额拆分条件匹配', () => {
  test('字面量精确匹配', () => {
    assert.equal(matchAmountSplitConditionValue('收入', '收入'), true);
    assert.equal(matchAmountSplitConditionValue('收入', '支出'), false);
  });

  test('正则字面量匹配', () => {
    assert.equal(matchAmountSplitConditionValue('收入A', '/^收入/'), true);
    assert.equal(matchAmountSplitConditionValue('A收入', '/^收入/'), false);
    assert.equal(matchAmountSplitConditionValue('SOMETHING', '/^abc$/i'), false);
  });

  test('trim 前后空白', () => {
    assert.equal(matchAmountSplitConditionValue('  收入  ', '收入'), true);
  });

  test('非法正则字面量 → false（不抛错）', () => {
    // 故意构造一个非法 regex（如 /+/）
    assert.equal(matchAmountSplitConditionValue('test', '/+/'), false);
  });

  test('空值兼容', () => {
    assert.equal(matchAmountSplitConditionValue(null, ''), true);
    assert.equal(matchAmountSplitConditionValue(undefined, undefined), true);
  });
});

// ========================================================================
// v3.2.17：Excel 序列号日期系统（excelDateSystem）
// ========================================================================

test.describe('normalizeDateExportValue / parseDateValue — excelDateSystem', () => {
  const iso = (date) => (date
    ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    : null);

  test('不传时与原行为一致（1900 系统）', () => {
    for (const value of [46297, '46297', '46297 12:30:00']) {
      assert.equal(iso(parseDateValue(value)), '2026-10-02');
      assert.equal(iso(parseDateValue(value, { excelDateSystem: '1900' })), '2026-10-02');
    }
  });

  test('1904：数字单元格与去掉时间后缀后的纯数字文本都加 1462 天', () => {
    for (const value of [44835, 44835.5, '44835', ' 44835 ', '44835 12:30:00', '44835T12:30:00', '44835,12.30 PM']) {
      assert.equal(iso(parseDateValue(value, { excelDateSystem: '1904' })), '2026-10-02', String(value));
    }
  });

  test('unknown：序列号形式的日期不解析；日历写法、文本序列号范围外的值与原行为一致', () => {
    for (const value of [44835, '44835', '44835 12:30:00', '44835T12:30:00']) {
      assert.equal(parseDateValue(value, { excelDateSystem: 'unknown' }), null, String(value));
    }
    for (const [value, expected] of [['2026-09-30', '2026-09-30'], ['20260930', '2026-09-30'], ['260930', '2026-09-30'], ['2026/09/30 08:00', '2026-09-30']]) {
      assert.equal(iso(parseDateValue(value, { excelDateSystem: 'unknown' })), expected, value);
    }
    for (const system of ['1900', '1904', 'unknown']) {
      assert.equal(parseDateValue('365', { excelDateSystem: system }), null, `365 / ${system}`);
      assert.equal(parseDateValue('200000', { excelDateSystem: system }), null, `200000 / ${system}`);
    }
  });
});

// ========================================================================
// v3.2.28「发生额存在负数」：负数写法判定与转换（spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md §3.2 D4、D5）
// ========================================================================
test.describe('readNegativeAmount — 认的负数写法（D4）', () => {
  const label = (value) => (typeof value === 'string' ? `文本 ${JSON.stringify(value)}` : `${typeof value} ${Object.is(value, -0) ? '-0' : String(value)}`);
  const cases = [
    // 数值单元格：负数返回去掉负号后的金额文本；极大、极小的数值写成普通小数，不用科学计数法（代码审查第 1 轮 P1：
    //   -0.0000001 写成 -1e-7 再清洗会变成 17）
    [-100, '100'], [-0.5, '0.5'], [-1234.5, '1234.5'], [-0.0000001, '0.0000001'], [-1.5e-7, '0.00000015'],
    [-1.5e21, '1500000000000000000000'],
    [100, null], [0, null], [-0, null], [Number.NaN, null], [Number.NEGATIVE_INFINITY, null],
    // 文本开头的负号：半角 -、全角 －、数学负号 −，可带空格与千分位；返回下游能解析的金额（去掉千分位与币种符号，
    //   100. 写成 100、.50 写成 0.50，代码审查第 2 轮 P1）
    ['-100', '100'], ['-1,234.56', '1234.56'], ['- 100', '100'], ['  -100  ', '100'], ['－100', '100'], ['−100', '100'],
    ['-100.', '100'], ['-.50', '0.50'], ['-1,234,567.8', '1234567.8'], ['-1，234', '1234'],
    // 印度式分组（最后一组 3 位、前面各组 2 位）
    ['-1,23,456.00', '123456.00'], ['-12,34,567', '1234567'],
    // 负号在最前面、后面跟币种符号的照常认（清洗时去掉币种符号）
    ['-¥100', '100'], ['-$1,000', '1000'], ['-$ 1,000', '1000'],
    // 整格用半角或全角括号括起（括号里可带币种符号）
    ['(100)', '100'], ['（1,234.56）', '1234.56'], ['( 100 )', '100'], ['($100)', '100'], ['(.5)', '0.5'],
    // 金额为 0 或没有数字的不算
    ['-', null], ['-0.00', null], ['-0.', null], ['-.', null], ['(0)', null], ['()', null], ['(abc)', null], ['-abc', null],
    // 千分位分组有歧义的不认（12,34 可能是 12.34，代码审查第 2 轮 P1）
    ['-12,34', null], ['-1,2345', null], ['-1234,567', null], ['-1,234,56', null], ['(12,34)', null], ['-,100', null],
    // 负号后、括号里带其他文字或符号的不认（代码审查第 1 轮 P2：-100 DR 原先会被当成负数转到对侧）
    ['-100 DR', null], ['-100 CR', null], ['(100) DR', null], ['-100元', null], ['-100 CNY', null],
    ['(-100)', null], ['-(100)', null], ['--100', null], ['-1E+3', null], ['-1e-7', null], ['-12%', null], ['-100$', null],
    // 不认的写法（照旧由 sanitizeAmountValue 去掉符号，登记 backlog B252）与非负数：负号不在开头（含币种写在负号前）、
    //   其他横线开头
    ['100-', null], ['¥-100', null], ['$-123', null], ['CNY -100', null], ['–100', null], ['—100', null],
    ['100', null], ['+100', null], ['CR 100', null], ['', null], [null, null], [undefined, null]
  ];
  for (const [input, expected] of cases) {
    test(`${label(input)} → ${JSON.stringify(expected)}`, () => {
      assert.deepEqual(readNegativeAmount(input), expected);
    });
  }
});

test.describe('convertNegativeAmountPair — 只有一侧为负数、另一侧为空或 0 时转到对侧（D5）', () => {
  const converted = (creditRaw, debitRaw) => ({ creditRaw, debitRaw, converted: true, conflict: null });
  const unchanged = (creditRaw, debitRaw, conflict = null) => ({ creditRaw, debitRaw, converted: false, conflict });
  const cases = [
    ['Debit 为负、Credit 空：Credit 为正、Debit 空', '', '-100', converted('100', '')],
    ['Credit 为负（括号）、Debit 空：Debit 为正、Credit 空', '(1,234.56)', '', converted('', '1234.56')],
    ['末尾带小数点：写成下游能解析的金额', '', '-100.', converted('100', '')],
    ['数值单元格：Debit -7、Credit 0：Credit 7、Debit 0', 0, -7, converted('7', 0)],
    ['数值单元格 -0.0000001：写成普通小数（不变成 17）', '', -0.0000001, converted('0.0000001', '')],
    ['另一侧为 null 也算空（换过去后写成空白）', null, '－20', converted('20', '')],
    ['另一侧为文本 0.00 也算 0', '0.00', '−30', converted('30', '0.00')],
    ['另一侧只有横线也算空（换过去后写成空白）', '-', '-100', converted('100', '')],
    ['两侧都有值：不转换（生成时按同时有值报错）', '50', '-100', unchanged('50', '-100', 'both')],
    ['另一侧是带 CR 的金额：两侧都有值', '100 CR', '-100', unchanged('100 CR', '-100', 'both')],
    ['两侧都是负数：不转换', '-5', '-7', unchanged('-5', '-7', 'both')],
    // 代码审查第 1 轮 P1：另一侧的值无法确认时不能据此决定方向
    ['另一侧是 #N/A：无法确认', '#N/A', '-100', unchanged('#N/A', '-100', 'unreadable')],
    ['另一侧是 #DIV/0!（清洗后是 0）：无法确认', '-100', '#DIV/0!', unchanged('-100', '#DIV/0!', 'unreadable')],
    ['另一侧是 N/A 文字：无法确认', 'N/A', '-100', unchanged('N/A', '-100', 'unreadable')],
    // 代码审查第 2 轮 P2：只有空白、横线与金额为 0 的写法算空，其余清洗后为空的写法无法确认
    ['另一侧只有 $：无法确认', '$', '-100', unchanged('$', '-100', 'unreadable')],
    ['另一侧只有 +：无法确认', '+', '-100', unchanged('+', '-100', 'unreadable')],
    ['另一侧是 ..：无法确认', '..', '-100', unchanged('..', '-100', 'unreadable')],
    // 代码审查第 3 轮 P2：换过去的 0 写成下游能解析的写法（0. 原样写出时生成按「同时有值」报错）；损坏的 0 无法确认
    ['另一侧是 0.（末尾带小数点的 0）：算 0，换过去后写成 0', '0.', '-100', converted('100', '0')],
    ['另一侧是 $0.00：换过去后写成 0.00', '$0.00', '-100', converted('100', '0.00')],
    ['另一侧是 0..0：无法确认', '0..0', '-100', unchanged('0..0', '-100', 'unreadable')],
    ['另一侧是 0.0.0：无法确认', '-100', '0.0.0', unchanged('-100', '0.0.0', 'unreadable')],
    ['分组有歧义的负数不认：不变', '', '-12,34', unchanged('', '-12,34')],
    ['没有负数：不变', '100', '', unchanged('100', '')],
    ['-0.00 不算负数：不变', '', '-0.00', unchanged('', '-0.00')],
    ['尾随负号不认：不变', '', '100-', unchanged('', '100-')],
    ['带 DR 不认：不变', '', '-100 DR', unchanged('', '-100 DR')],
    ['两侧都空：不变', '', '', unchanged('', '')]
  ];
  for (const [name, creditRaw, debitRaw, expected] of cases) {
    test(name, () => {
      assert.deepEqual(convertNegativeAmountPair(creditRaw, debitRaw), expected);
    });
  }

  test('另一侧读成空白或 0、按逐格标记核对其实无法确认：无法确认（只在确有负数时核对）', () => {
    let creditChecks = 0;
    let debitChecks = 0;
    const options = {
      creditUnverified: () => { creditChecks += 1; return true; },
      debitUnverified: () => { debitChecks += 1; return true; }
    };
    assert.deepEqual(convertNegativeAmountPair('', '-100', options), unchanged('', '-100', 'unreadable'));
    // 读成 0 的同样核对（SpreadsheetML 2003 没有缓存结果的公式读成 0，代码审查第 2 轮 P1）
    assert.deepEqual(convertNegativeAmountPair(0, '-100', options), unchanged(0, '-100', 'unreadable'));
    assert.deepEqual(convertNegativeAmountPair('0.00', '-100', options), unchanged('0.00', '-100', 'unreadable'));
    assert.equal(creditChecks, 3);
    assert.equal(debitChecks, 0);
    // 没有负数、两侧都有值、另一侧的文字本身无法确认时不核对
    assert.deepEqual(convertNegativeAmountPair('', '100', options), unchanged('', '100'));
    assert.deepEqual(convertNegativeAmountPair('50', '-100', options), unchanged('50', '-100', 'both'));
    assert.deepEqual(convertNegativeAmountPair('#N/A', '-100', options), unchanged('#N/A', '-100', 'unreadable'));
    assert.equal(creditChecks, 3);
    assert.equal(debitChecks, 0);
    // 核对结果可以确认时照常转换
    assert.deepEqual(convertNegativeAmountPair(0, '-100', { creditUnverified: () => false }), converted('100', 0));
  });

  test('负数一侧的取值无法确认（跳过的候补是没有缓存结果的公式）：不换边，按无法确认；只在即将换边时对负数一侧核对（代码审查第 4 轮 P1）', () => {
    const calls = [];
    const options = (sourceResult) => ({
      creditSourceUnverified: () => { calls.push('credit'); return sourceResult; },
      debitSourceUnverified: () => { calls.push('debit'); return sourceResult; }
    });
    assert.deepEqual(convertNegativeAmountPair('', '-100', options(true)), unchanged('', '-100', 'unreadable'));
    assert.deepEqual(convertNegativeAmountPair('-100', '', options(false)), converted('', '100'));
    assert.deepEqual(calls, ['debit', 'credit']);
    // 没有负数、两侧都有值、另一侧无法确认时不核对负数一侧
    calls.length = 0;
    convertNegativeAmountPair('', '100', options(true));
    convertNegativeAmountPair('50', '-100', options(true));
    convertNegativeAmountPair('#N/A', '-100', options(true));
    assert.deepEqual(calls, []);
  });

  test('两侧都有值、导出取值却有一侧为空或 0（原文 0E+2 被读取库读成 0）：无法确认，不保留原方向（代码审查第 3 轮 P1）', () => {
    assert.deepEqual(convertNegativeAmountPair(0, -100, { creditJudged: '0E+2' }), unchanged(0, -100, 'unreadable'));
    assert.deepEqual(convertNegativeAmountPair('', -100, { creditJudged: '-5' }), unchanged('', -100, 'unreadable'));
    // 导出取值两侧都有值时照旧留给生成时按「同时有值」报错
    assert.deepEqual(convertNegativeAmountPair(50, -100), unchanged(50, -100, 'both'));
    assert.deepEqual(convertNegativeAmountPair('0E+2', '-100'), unchanged('0E+2', '-100', 'both'));
  });

  test('按判定值（单元格原文）认负数：网页表格推断出的 -123 原文是 $-123 时不转换、原值不变', () => {
    assert.deepEqual(convertNegativeAmountPair('', -123, { debitJudged: '$-123' }), unchanged('', -123));
    assert.deepEqual(convertNegativeAmountPair('', -1000, { debitJudged: '-1e3' }), unchanged('', -1000));
  });

  test('按判定值转换时，金额取单元格原文去掉负号的部分', () => {
    assert.deepEqual(convertNegativeAmountPair('', -1234.5, { debitJudged: '-1,234.50' }), converted('1234.50', ''));
    // 另一侧按判定值看是否为空（推断成 0 的原文 $0.00）
    assert.deepEqual(
      convertNegativeAmountPair(0, -5, { creditJudged: '$0.00', debitJudged: '(5)' }),
      converted('5', 0)
    );
  });
});

test.describe('classifyNegativeAmountCounterpart — 负数另一侧：空、金额或无法确认', () => {
  const cases = [
    ['', 'blank'], [null, 'blank'], [undefined, 'blank'], [0, 'blank'], ['0', 'blank'], ['0.00', 'blank'], ['-0.00', 'blank'],
    ['(0)', 'blank'], ['$0.00', 'blank'], ['-', 'blank'], ['--', 'blank'], ['—', 'blank'], ['  ', 'blank'],
    ['0.', 'blank'], ['.0', 'blank'], ['0,00', 'blank'], ['+0', 'blank'], ['-$0.00', 'blank'], ['（0.00）', 'blank'],
    [5, 'amount'], ['100', 'amount'], ['1,234.56', 'amount'], ['100 CR', 'amount'], ['100.', 'amount'],
    ['#N/A', 'unreadable'], ['#DIV/0!', 'unreadable'], ['#VALUE!', 'unreadable'], ['N/A', 'unreadable'], ['abc', 'unreadable'],
    ['0.00 DR', 'unreadable'], [Number.POSITIVE_INFINITY, 'unreadable'],
    ['$', 'unreadable'], ['+', 'unreadable'], ['..', 'unreadable'], ['.', 'unreadable'], ['/', 'unreadable'], ['(0', 'unreadable'],
    // 代码审查第 3 轮 P2：只认完整的 0 写法
    ['0,000.00', 'blank'], ['00', 'blank'],
    ['0..0', 'unreadable'], ['0.0.0', 'unreadable'], ['0,0,0', 'unreadable'], ['0.,0', 'unreadable'], [',0', 'unreadable'], ['0,', 'unreadable']
  ];
  for (const [input, expected] of cases) {
    test(`${typeof input === 'string' ? JSON.stringify(input) : String(input)} → ${expected}`, () => {
      assert.equal(classifyNegativeAmountCounterpart(input), expected);
    });
  }

  test('读成空白或 0 时按调用方核对的结果：其实是错误值、没有缓存结果的公式时无法确认', () => {
    assert.equal(classifyNegativeAmountCounterpart('', () => true), 'unreadable');
    assert.equal(classifyNegativeAmountCounterpart('', () => false), 'blank');
    assert.equal(classifyNegativeAmountCounterpart(0, () => true), 'unreadable');
    assert.equal(classifyNegativeAmountCounterpart('0.00', () => true), 'unreadable');
    assert.equal(classifyNegativeAmountCounterpart('-', () => true), 'unreadable');
    // 不为 0 的金额、文字本身无法确认的不核对
    const mustNotCheck = () => { throw new Error('不应核对'); };
    assert.equal(classifyNegativeAmountCounterpart('100', mustNotCheck), 'amount');
    assert.equal(classifyNegativeAmountCounterpart(5, mustNotCheck), 'amount');
    assert.equal(classifyNegativeAmountCounterpart('#N/A', mustNotCheck), 'unreadable');
  });
});

test('isZeroAmountText：整格是完整的 0 写法（文本）；数值、横线、损坏的写法不算', () => {
  for (const value of ['0', '-$0.00', '+0', '(0.00)', '0,00', '.0']) assert.equal(isZeroAmountText(value), true, value);
  for (const value of [0, '-', '', '0..0', '-0.5', '=0', '-A1']) assert.equal(isZeroAmountText(value), false, String(value));
});

test.describe('formatPlainNumber — 数值写成不带科学计数法的小数', () => {
  const cases = [
    [100, '100'], [-1234.5, '-1234.5'], [0.1, '0.1'], [1e-7, '0.0000001'], [-1.5e-7, '-0.00000015'], [1.2345e-10, '0.00000000012345'],
    [1e21, '1000000000000000000000'], [-1.2345e21, '-1234500000000000000000'], [0, '0']
  ];
  for (const [input, expected] of cases) {
    test(`${String(input)} → ${expected}`, () => {
      assert.equal(formatPlainNumber(input), expected);
      // 与原数值相等（不引入新的舍入）
      assert.equal(Number(expected), input);
    });
  }
});
