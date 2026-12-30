'use strict';

// v3.2.38「需要币种映射」（spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §5）⚠️ 资金口径：
//   - 账单里的写法（US、MX）先按【映射设置】换成币种代码，再按币种找账号；拆分行、跨 Sheet 回填同一口径；
//   - 没有配置、也不是币种代码的写法整份不生成，列出写法和行号；没有发生额的行、合计行不算；
//   - 币种由所选大账号决定、或写死在映射里时不受影响；没有勾选时与此前相同，只有合并明细多核对一项（B403、B413）。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const {
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
  assertMergeCurrencyWithBigAccount,
  buildFeatureFilterToken,
  buildLogicValueToken,
  buildMappedRows,
  loadCurrencyMappings,
  mapEachCollectingCurrencyBigAccountIssues
} = require('../../../../src/backend/file-service');
const {
  buildCurrencyValueLookup,
  normalizeCurrencyValueMappingConfig,
  resolveMappedCurrencyValue,
  validateCurrencyValueMappingConfig
} = require('../../../../src/backend/file-service/currency-value-mapping');

const CURRENCY_MAPPINGS = loadCurrencyMappings(path.join(__dirname, '..', '..', '..', '..', 'assets', '币种映射表.xlsx'));
const CODES = CURRENCY_MAPPINGS.map((item) => item.englishCode);
const PAIRS = [{ source: 'US', currency: 'USD' }, { source: 'MX', currency: 'MXN' }];
const MAPPING = { templateName: 'T', pairs: PAIRS };
const HEADER = ['日期', '账户', '币种', '收入', '支出'];
const TARGETS = ['MerchantId', 'BillDate', 'Currency', 'Credit Amount', 'Debit Amount'];
const SELF_INPUT = '__FIXED__:__MULTI_BIG_ACCOUNT__';

function writeXlsx(t, fileName, rows, extraSheets = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'currency-value-mapping-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  Object.entries(extraSheets).forEach(([name, sheetRows]) => XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(sheetRows), name));
  const filePath = path.join(dir, fileName);
  XLSX.writeFile(workbook, filePath);
  return filePath;
}

function mapFile(filePath, { mappingByField = {}, ...overrides } = {}) {
  return buildMappedRows({
    inputFilePath: filePath,
    orderedTargetFields: TARGETS,
    mappingByField: {
      MerchantId: '账户', BillDate: '日期', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出', ...mappingByField
    },
    expectedSourceHeaders: HEADER,
    currencyMappings: CURRENCY_MAPPINGS,
    currencyValueMapping: MAPPING,
    ...overrides
  });
}

// 每个元素：[账户, 币种, 收入, 支出]，从第 2 行起
function statement(t, rows, fileName = 'a.xlsx') {
  return writeXlsx(t, fileName, [HEADER, ...rows.map((row) => ['2026-12-28', ...row])]);
}
const accountAndCurrency = (mapped) => mapped.slice(1).map((row) => [row[0], row[2]]);

// 同样的行写成网页表格、制表符文本（读取库从显示文本推断数值）和 CSV
function writeTextFiles(t, rows) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'currency-value-text-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = {
    'html.xls': `<html><head><meta charset="utf-8"></head><body><table>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table></body></html>`,
    'tab.xls': `\uFEFF${rows.map((row) => row.join('\t')).join('\n')}`,
    'text.csv': rows.map((row) => row.join(',')).join('\n')
  };
  return Object.entries(files).map(([name, content]) => {
    fs.writeFileSync(path.join(directory, name), content);
    return path.join(directory, name);
  });
}

test('设置的整理：去掉两列都空的行，币种转大写；没有勾选也没有内容时为空，没有勾选时保留已填的行', () => {
  assert.equal(normalizeCurrencyValueMappingConfig(null), null);
  assert.equal(normalizeCurrencyValueMappingConfig(''), null);
  assert.equal(normalizeCurrencyValueMappingConfig('{不是 JSON'), null);
  assert.equal(normalizeCurrencyValueMappingConfig([{ source: 'US', currency: 'USD' }]), null);
  assert.equal(normalizeCurrencyValueMappingConfig({ enabled: false, pairs: [{ source: ' ', currency: '' }] }), null);
  assert.deepEqual(normalizeCurrencyValueMappingConfig({ enabled: false, pairs: [{ source: ' US ', currency: ' usd ' }, { source: '', currency: '' }] }),
    { enabled: false, pairs: [{ source: 'US', currency: 'USD' }] });
  // 只认真值 true；数据库里存的是 JSON 文字
  assert.deepEqual(normalizeCurrencyValueMappingConfig('{"enabled":"yes","pairs":[{"source":"MX","currency":"MXN"},null]}'),
    { enabled: false, pairs: [{ source: 'MX', currency: 'MXN' }] });
  assert.deepEqual(normalizeCurrencyValueMappingConfig({ enabled: true }), { enabled: true, pairs: [] });
});

test('勾选时的校验：至少 1 行、两列不空、同一写法不重复、映射币种在币种映射表里', () => {
  const rejects = (pairs, message, codes = CODES) => assert.throws(
    () => validateCurrencyValueMappingConfig({ enabled: true, pairs }, codes),
    (error) => error.code === 'CURRENCY_VALUE_MAPPING_INVALID' && error.message.startsWith('「需要币种映射」：') && message.test(error.message)
  );
  rejects([], /至少填写 1 行/);
  rejects([{ source: '', currency: 'USD' }], /第 1 行账单币种为空/);
  rejects([PAIRS[0], { source: 'MX', currency: '' }], /第 2 行映射币种为空/);
  rejects([{ source: 'US', currency: 'US' }], /第 1 行映射币种「US」不在币种映射表中/);
  rejects([...PAIRS, { source: ' us ', currency: 'EUR' }], /账单币种「us」重复（第 1、3 行）/);
  // 同一格的 01 有的文件读成 1：两种写法分开配置时，明细与余额校验会认成不同币种
  rejects([{ source: '1', currency: 'USD' }, ...PAIRS, { source: '001', currency: 'EUR' }], /账单币种「001」重复（第 1、4 行）.*数字不看前面的 0/);
  rejects(PAIRS, /未读取到币种映射表/, []);
  assert.deepEqual(validateCurrencyValueMappingConfig({ enabled: true, pairs: [{ source: ' US ', currency: 'usd' }, PAIRS[1]] }, CODES),
    { enabled: true, pairs: PAIRS });
});

test('取值：先按【映射设置】，再认币种代码与完全一致的名称；近似的写法、空值原样返回', () => {
  const resolverOf = (pairs, currencyMappings = CURRENCY_MAPPINGS) => {
    const lookup = buildCurrencyValueLookup(pairs, currencyMappings);
    return (value) => resolveMappedCurrencyValue(value, lookup);
  };
  const resolve = resolverOf([...PAIRS, { source: 'CNY', currency: 'CNH' }]);
  assert.deepEqual(['US', ' us ', 'Mx', 'usd', 'USD', '美元'].map(resolve), ['USD', 'USD', 'MXN', 'USD', 'USD', 'USD']);
  // 本身是币种代码、又另行配置的，按配置
  assert.equal(resolve('cny'), 'CNH');
  // 名称整格一致才算：中间有空格、多了括号的都不认；币种映射表里并列的「日圓 / 日元」每个都算
  const unmatched = ['CA', '人民币离岸', '人民币（离岸）', '人 民 币', '(人民币)', '美元（现汇）', '瑞尔（柬埔寨）', 'US Dollar', '1', ''];
  assert.deepEqual(unmatched.map(resolve), unmatched);
  assert.deepEqual(['人民币', '人民幣', '日元', '日圓', '日圓 / 日元', '马币', '瑞尔 (柬埔寨)'].map(resolve), ['CNY', 'CNY', 'JPY', 'JPY', 'JPY', 'MYR', 'KHR']);
  // 一个名称对应几个代码的不认，写进【映射设置】的照算
  const doubled = [{ simpleChinese: '元', englishCode: 'CNY' }, { simpleChinese: '元', englishCode: 'JPY' }, { simpleChinese: '圆', englishCode: 'JPY' }];
  assert.deepEqual(['元', '圆', 'jpy'].map(resolverOf([], doubled)), ['元', 'JPY', 'JPY']);
  assert.equal(resolverOf([{ source: '元', currency: 'CNY' }], doubled)('元'), 'CNY');
  // 数字不看前面的 0，读成数值的也一样；不是整格数字的不受影响
  const digits = resolverOf([{ source: '01', currency: 'USD' }, { source: '840', currency: 'MXN' }, { source: '0A', currency: 'EUR' }]);
  assert.deepEqual(['01', '1', 1, '001', '0840', 840, '0a', 'A', '0'].map(digits), ['USD', 'USD', 'USD', 'USD', 'MXN', 'MXN', 'EUR', 'A', '0']);
});

// ⚠️ 资金口径：这几种文件里明细读到 1、余额校验按原文读到 01；两种写法各配一个币种时会记到两个账户，所以算同一种写法
test('账单写 01：网页表格、分隔符文本的 .xls 读成数值 1，xlsx 只是显示成 01，明细与余额校验都落到同一个账户', (t) => {
  const options = {
    expectedSourceHeaders: ['日期', '币种', '收入', '支出'],
    mappingByField: { MerchantId: MERCHANT_ID_CURRENCY_ONLY_MARKER },
    currencyValueMapping: { templateName: 'T', pairs: [{ source: '01', currency: 'USD' }, { source: '2', currency: 'MXN' }] },
    currencyBigAccountMapping: { templateName: 'T', pairs: [{ currency: 'USD', merchantId: 'NET-USD' }, { currency: 'MXN', merchantId: 'NET-MXN' }] }
  };
  const rows = [options.expectedSourceHeaders, ['20261228', '01', '20', ''], ['20261228', '02', '', '5'], ['20261228', '001', '7', '']];
  const paths = writeTextFiles(t, rows);
  const sheet = XLSX.utils.aoa_to_sheet(rows.map((row, index) => (index ? [row[0], Number(row[1]), Number(row[2]), Number(row[3])] : row)));
  ['B2', 'B3', 'B4'].forEach((address) => { sheet[address].z = '00'; });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  paths.push(path.join(path.dirname(paths[0]), 'format.xlsx'));
  XLSX.writeFile(workbook, paths.at(-1));
  for (const filePath of paths) {
    for (const balanceStatement of [false, true]) {
      const mapped = mapFile(filePath, { ...options, balanceStatement });
      assert.deepEqual([accountAndCurrency(mapped), mapped.issues], [[['NET-USD', 'USD'], ['NET-MXN', 'MXN'], ['NET-USD', 'USD']], []],
        `${path.basename(filePath)} 余额校验=${balanceStatement}`);
    }
  }
});

// ⚠️ 资金口径：这两种 .xls 里的 1E3 会被读取库认成数值 1000，正好可能是【映射设置】里的另一种写法，整笔记到别的币种和账号
test('账单写 1E3：网页表格、分隔符文本的 .xls 按单元格原文换币种，主映射、拆分行、特征值、逻辑取值都一样；没有配置的照样拦下', (t) => {
  const pairs = [{ source: '1E3', currency: 'MXN' }, { source: '1000', currency: 'USD' }];
  const header = ['日期', '币种', '收入', '支出', '备用'];
  const files = writeTextFiles(t, [header, ['20261228', '1E3', '20', '', ''], ['20261228', '1000', '', '5', '']]);
  const options = {
    expectedSourceHeaders: header,
    currencyValueMapping: { templateName: 'T', pairs },
    currencyBigAccountMapping: { templateName: 'T', pairs: [{ currency: 'USD', merchantId: 'NET-USD' }, { currency: 'MXN', merchantId: 'NET-MXN' }] }
  };
  const run = (filePath, { mappingByField = {}, ...overrides } = {}) => mapFile(filePath, {
    ...options, mappingByField: { MerchantId: MERCHANT_ID_CURRENCY_ONLY_MARKER, ...mappingByField }, ...overrides
  });
  const featureFilters = { f1: { id: 'f1', name: '币种', sourceField: '币种', separator: '', length: 3, letterPrefixCount: null, digitsOnly: false } };
  for (const filePath of files) {
    const name = path.basename(filePath);
    const mapped = run(filePath);
    assert.deepEqual(accountAndCurrency(mapped), [['NET-MXN', 'MXN'], ['NET-USD', 'USD']], name);
    assert.deepEqual(mapped.slice(1).map((row) => [row[1], row[3], row[4]]), [['20261228', '20', ''], ['20261228', '', '5']], `${name} 日期与金额仍按读取值`);
    assert.deepEqual(accountAndCurrency(run(filePath, { mappingByField: { Currency: buildLogicValueToken(['备用', '币种']) } })), [['NET-MXN', 'MXN'], ['NET-USD', 'USD']], `${name} 逻辑取值`);
    // 取 3 个字符的一段：1000 不符合，币种留空
    assert.deepEqual(accountAndCurrency(run(filePath, { mappingByField: { MerchantId: '__FIXED__:M', Currency: buildFeatureFilterToken('f1') }, featureFilters })), [['M', 'MXN'], ['M', '']], `${name} 特征值`);
    assert.throws(() => run(filePath, { currencyValueMapping: { templateName: 'T', pairs: [pairs[1]] } }), (error) => (
      error.code === 'CURRENCY_VALUE_UNMAPPED' && error.detailLines.length === 1 && error.detailLines[0].includes('币种「1E3」：第 2 行')
    ), name);
  }
  for (const filePath of writeTextFiles(t, [SPLIT_HEADER, ['20261228', 'A1', '1000', '100', '1E3', '5']])) {
    assert.deepEqual(mapSplit(filePath, null, { currencyValueMapping: { templateName: 'T', pairs } }), [['USD', '100', ''], ['MXN', '', '5']], path.basename(filePath));
  }
});

test('明细账单：US、MX 换成 USD、MXN；没有勾选时与此前相同', (t) => {
  const filePath = statement(t, [['A1', 'US', 100, ''], ['A1', 'mx', '', 5], ['A1', 'eur', 1, ''], ['A1', '美元', 2, '']]);
  const mapped = mapFile(filePath);
  assert.deepEqual(accountAndCurrency(mapped), [['A1', 'USD'], ['A1', 'MXN'], ['A1', 'EUR'], ['A1', 'USD']]);
  assert.deepEqual(mapped.issues, []);

  const plain = mapFile(filePath, { currencyValueMapping: null });
  assert.deepEqual(accountAndCurrency(plain), [['A1', 'US'], ['A1', 'mx'], ['A1', 'eur'], ['A1', 'USD']]);
});

test('没有配置、也不是币种代码的写法：整份不生成，列出写法和行号；没有发生额的行、合计行不算', (t) => {
  const filePath = writeXlsx(t, 'ca.xlsx', [
    HEADER,
    ['2026-12-28', 'A1', 'US', 100, ''],
    ['2026-12-28', 'A1', 'CA', 5, ''],
    ['2026-12-28', 'A1', 'BR', 0, ''],
    ['2026-12-28', 'A1', '人民币离岸', '', 7],
    ['2026-12-28', 'A1', 'ca', '', 9],
    ['合计', '', 'ZZ', 105, 16]
  ]);
  assert.throws(() => mapFile(filePath), (error) => {
    assert.equal(error.code, 'CURRENCY_VALUE_UNMAPPED');
    assert.equal(error.message, '有 3 行明细的币种写法没有在「需要币种映射」的【映射设置】中配置，也不是币种代码，'
      + '已取消本次导入，未生成任何文件。请在映射关系管理里补充后重新导入');
    assert.deepEqual(error.detailLines, [
      '模板「T」文件「ca.xlsx」币种「CA」：第 3、6 行，请在「需要币种映射」的【映射设置】里补充',
      '模板「T」文件「ca.xlsx」币种「人民币离岸」：第 5 行，请在「需要币种映射」的【映射设置】里补充'
    ]);
    // 活动日志只写几个字母的写法：币种列映射错时，写法可能是账号、户名
    assert.deepEqual(error.logDetailLines, [
      '模板「T」文件「ca.xlsx」币种「CA」：第 3、6 行，请在「需要币种映射」的【映射设置】里补充',
      '模板「T」文件「ca.xlsx」币种「（5 个字）」：第 5 行，请在「需要币种映射」的【映射设置】里补充'
    ]);
    return true;
  });
  // 没有勾选时照原样输出，不拦
  assert.deepEqual(accountAndCurrency(mapFile(filePath, { currencyValueMapping: null })).map((row) => row[1]), ['US', 'CA', 'BR', 'CNY', 'ca']);
});

test('空币种不算没有配置：与没有勾选时一样留空，由后面的核对处理', (t) => {
  const filePath = statement(t, [['A1', 'US', 1, ''], ['A1', '', 2, '']]);
  assert.deepEqual(accountAndCurrency(mapFile(filePath)), [['A1', 'USD'], ['A1', '']]);
});

test('仅有币种无账户号：先换币种再找大账号；两类问题一次列全，各写明去哪里补', (t) => {
  const options = {
    mappingByField: { MerchantId: MERCHANT_ID_CURRENCY_ONLY_MARKER },
    currencyBigAccountMapping: { templateName: 'T', pairs: [{ currency: 'USD', merchantId: 'NET-USD' }, { currency: 'MXN', merchantId: 'NET-MXN' }] }
  };
  assert.deepEqual(accountAndCurrency(mapFile(statement(t, [['', 'us', 1, ''], ['', 'MX', '', 2], ['', 'USD', 3, '']]), options)),
    [['NET-USD', 'USD'], ['NET-MXN', 'MXN'], ['NET-USD', 'USD']]);

  const both = statement(t, [['', 'US', 1, ''], ['', 'CA', 2, ''], ['', 'EUR', 3, ''], ['', '', 4, '']], 'both.xlsx');
  assert.throws(() => mapFile(both, options), (error) => {
    assert.equal(error.code, 'CURRENCY_VALUE_UNMAPPED');
    assert.match(error.message, /^有 1 行明细的币种写法没有在「需要币种映射」的【映射设置】中配置，也不是币种代码；另有 2 行的币种为空或未在【映射管理】中维护大账号，/);
    assert.match(error.message, /请按下面的明细分别处理后重新导入$/);
    assert.deepEqual(error.detailLines, [
      '模板「T」文件「both.xlsx」币种「CA」：第 3 行，请在「需要币种映射」的【映射设置】里补充',
      '模板「T」文件「both.xlsx」币种「EUR」：第 4 行，请在 MerchantId 的【映射管理】里补充',
      // 空币种没有可以填进【映射管理】的写法
      '模板「T」文件「both.xlsx」币种「（空）」：第 5 行，请核对原始账单的币种列'
    ]);
    return true;
  });
  // 只有没有维护大账号的币种：错误码与说明同此前
  assert.throws(() => mapFile(statement(t, [['', 'EUR', 3, '']]), options), (error) => (
    error.code === 'CURRENCY_BIG_ACCOUNT_UNMAPPED' && error.detailLines[0] === '模板「T」文件「a.xlsx」币种「EUR」：第 2 行'
  ));
  // 两份文件各有一类问题：继续读完后一起列出
  const files = [statement(t, [['', 'EUR', 3, '']], 'one.xlsx'), statement(t, [['', 'CA', 2, '']], 'two.xlsx')];
  assert.throws(() => mapEachCollectingCurrencyBigAccountIssues(files, (filePath) => mapFile(filePath, options)), (error) => {
    assert.equal(error.code, 'CURRENCY_VALUE_UNMAPPED');
    assert.match(error.message, /（涉及 2 个文件）/);
    assert.deepEqual(error.detailLines.map((line) => line.slice(line.indexOf('文件'))), [
      '文件「one.xlsx」币种「EUR」：第 2 行，请在 MerchantId 的【映射管理】里补充',
      '文件「two.xlsx」币种「CA」：第 2 行，请在「需要币种映射」的【映射设置】里补充'
    ]);
    return true;
  });
});

test('余额账单、自动核对：没有配置的行逐行提示、不整份拦下，也不再报没有维护大账号', (t) => {
  const filePath = statement(t, [['', 'US', 1, ''], ['', 'CA', 2, ''], ['', 'EUR', 3, '']]);
  for (const mode of [{ collectCurrencyBigAccountUnmapped: true }, { balanceStatement: true }]) {
    const mapped = mapFile(filePath, {
      mappingByField: { MerchantId: MERCHANT_ID_CURRENCY_ONLY_MARKER },
      currencyBigAccountMapping: { templateName: 'T', pairs: [{ currency: 'USD', merchantId: 'NET-USD' }] },
      ...mode
    });
    assert.deepEqual(accountAndCurrency(mapped), [['NET-USD', 'USD'], ['', 'CA'], ['', 'EUR']], JSON.stringify(mode));
    assert.deepEqual(mapped.issues.map((issue) => [issue.type, issue.rowNumber, issue.rawValue]), [
      ['currency-value-unmapped', 3, 'CA'], ['currency-big-account-unmapped', 4, 'EUR']
    ], JSON.stringify(mode));
    assert.deepEqual(mapped.rowMetas.map((meta) => meta.currencyValueUnmapped === true), [false, true, false]);
  }
  // 自动核对时没有发生额的行（可能只有余额）也标出，不记提示
  const balanceOnly = mapFile(statement(t, [['A1', 'US', 1, ''], ['A1', 'CA', '', '']]), { collectCurrencyBigAccountUnmapped: true });
  assert.deepEqual([balanceOnly.rowMetas.map((meta) => meta.currencyValueUnmapped === true), balanceOnly.issues], [[false, true], []]);
});

test('大账号由用户选定（自己输入）：还没有选定时不拦；选定后币种取自大账号；币种取自账单内容时照常拦下', (t) => {
  const filePath = statement(t, [['', 'US', 1, ''], ['', 'CA', 2, '']]);
  const mappingByField = { MerchantId: SELF_INPUT };
  assert.deepEqual(accountAndCurrency(mapFile(filePath, { mappingByField })), [['', 'USD'], ['', 'CA']]);
  assert.deepEqual(accountAndCurrency(mapFile(filePath, { mappingByField, selectedBigAccount: { merchantId: 'BA1', currency: 'USD' } })),
    [['BA1', 'USD'], ['BA1', 'USD']]);
  assert.throws(() => mapFile(filePath, { mappingByField, rowCurrencyFromContent: true }), (error) => error.code === 'CURRENCY_VALUE_UNMAPPED');
  // 所选大账号的币种不在币种映射表里（US）：沿用它的拆分行不是账单里的写法，不拦；拆分行自己读到的写法照样核对
  const selected = { mappingByField, selectedBigAccount: { merchantId: 'X', currency: 'US' }, currencyValueMapping: { templateName: 'T', pairs: [PAIRS[1]] } };
  for (const feeCurrency of ['', '手续费币种']) {
    assert.deepEqual(mapSplit(t, [['', 100, '', 5]], { ...selected, feeCurrency }), [['US', '100', ''], ['US', '', '5']], feeCurrency);
  }
  assert.throws(() => mapSplit(t, [['', 100, 'CA', 5]], selected), (error) => error.code === 'CURRENCY_VALUE_UNMAPPED' && error.detailLines[0].includes('币种「CA」：第 2 行'));
});

test('映射里写死的币种不换、也不算没有配置', (t) => {
  const filePath = statement(t, [['A1', 'CA', 1, '']]);
  const pairs = [...PAIRS, { source: 'HKD', currency: 'USD' }];
  for (const fixed of ['HKD', 'POINTS']) {
    assert.deepEqual(accountAndCurrency(mapFile(filePath, {
      mappingByField: { Currency: `__FIXED__:${fixed}` }, currencyValueMapping: { templateName: 'T', pairs }
    })), [['A1', fixed]]);
  }
  // 拆分行没有选币种列时沿用写死的，同样不算；同一行另一条拆分行从账单读到相同的文字，它是账单里的写法，照样拦下
  const split = (fee) => mapSplit(t, [['POINTS', 100, '', fee]], {
    feeCurrency: '', currencyValueMapping: { templateName: 'T', pairs }, mappingByField: { Currency: '__FIXED__:POINTS' }
  });
  assert.throws(() => split(5), (error) => error.code === 'CURRENCY_VALUE_UNMAPPED' && error.detailLines[0].includes('币种「POINTS」：第 2 行'));
  assert.deepEqual(mapSplit(t, [['US', 100, '', 5]], {
    feeCurrency: '', currencyValueMapping: { templateName: 'T', pairs }, mappingByField: { Currency: '__FIXED__:POINTS' }
  }), [['USD', '100', ''], ['POINTS', '', '5']]);
});

test('写死的币种只把 usd 写成 USD，与账单里换算后的写法一致：合并照常求净额，不合并时同一份明细没有两种写法', (t) => {
  const fee = { feeCurrency: '__FIXED__:usd' };
  assert.deepEqual(mapSplit(t, [['usd', 100, '', 5]], { ...fee, merged: true }), [['USD', '95', '']]);
  assert.deepEqual(mapSplit(t, [['usd', 100, '', 5]], fee), [['USD', '100', ''], ['USD', '', '5']]);
  const filePath = statement(t, [['A1', '', 1, '']]);
  const fixed = (currency, overrides) => accountAndCurrency(mapFile(filePath, { mappingByField: { Currency: `__FIXED__:${currency}` }, ...overrides }));
  assert.deepEqual([fixed('usd'), fixed('points'), fixed('us')], [[['A1', 'USD']], [['A1', 'points']], [['A1', 'us']]], '不是币种代码的原样输出，也不按【映射设置】换');
  // 没有勾选时与此前相同
  assert.deepEqual(fixed('usd', { currencyValueMapping: null }), [['A1', 'usd']]);
  assert.deepEqual(mapSplit(t, [['usd', 100, '', 5]], { ...fee, currencyValueMapping: null }), [['usd', '100', ''], ['usd', '', '5']]);
});

test('账户映射按币种维护：按换后的币种取清结算账号；「缺币种时填」补上的币种不算没有配置', (t) => {
  const accountMappingByBankId = {
    A1: { clearingAccountId: '', noCurrency: false, currency: '', byCurrency: { USD: 'C-USD', MXN: 'C-MXN' } },
    B1: { clearingAccountId: 'C-B1', noCurrency: true, currency: 'POINTS' }
  };
  assert.deepEqual(accountAndCurrency(mapFile(statement(t, [['A1', 'US', 1, ''], ['A1', 'MX', 2, ''], ['B1', '', 3, '']]), { accountMappingByBankId })),
    [['C-USD', 'USD'], ['C-MXN', 'MXN'], ['C-B1', 'POINTS']]);
  assert.throws(() => mapFile(statement(t, [['A1', 'CA', 1, '']]), { accountMappingByBankId }), (error) => error.code === 'CURRENCY_VALUE_UNMAPPED');
  // 逐行提示时同一行只报一次，不另报按币种没有换出账号
  const collected = mapFile(statement(t, [['A1', 'CA', 1, '']]), { accountMappingByBankId, collectCurrencyBigAccountUnmapped: true });
  assert.deepEqual(collected.issues.map((issue) => issue.type), ['currency-value-unmapped']);
});

const SPLIT_HEADER = ['日期', '账户', '币种', '收入', '手续费币种', '手续费'];
// 第一个参数为文件路径时读现成的文件，rows 不用
const MERGE_HINT = '拆分行没有读到币种时，用的是所选大账号或账户映射「缺币种时填」的币种；请核对原始账单的币种列、账户映射和拆分合并设置';
// 没有勾选「需要币种映射」时多一句怎么处理
const MERGE_HINT_OFF = `${MERGE_HINT}。同一种币种的写法不同时（如 US 与 USD），请在映射关系管理勾选「需要币种映射」，把账单里的写法换成币种代码`;
function mapSplitFile(t, rows, { merged = false, feeCurrency = '手续费币种', billSplit = {}, ...options } = {}) {
  const filePath = typeof t === 'string' ? t : writeXlsx(t, 'split.xlsx', [SPLIT_HEADER, ...rows.map((row) => ['2026-12-28', 'A1', ...row])]);
  const splitRow = (seqNo, overrides) => ({
    seqNo, rowStatus: 'completed', currencySourceField: '', creditSourceField: '', debitSourceField: '', amountSourceField: '',
    mergedGroupSeq: merged ? 1 : null, isFeeBill: false, ...overrides
  });
  return mapFile(filePath, {
    expectedSourceHeaders: SPLIT_HEADER,
    billSplitMerge: {
      enabled: true, reuseModuleMapping: true, billSplitMappingByTargetField: {},
      billSplitRows: [
        splitRow(1, { currencySourceField: '币种', creditSourceField: '收入' }),
        splitRow(2, { currencySourceField: feeCurrency, debitSourceField: '手续费' })
      ],
      billSplitAmountRules: [], signedAmountSourceField: '', signedAmountTargetSeqNos: [], byFieldAmountTargetSeqNos: [], feeAmountFormula: null,
      ...billSplit
    },
    ...options
  });
}
function mapSplit(...args) {
  return mapSplitFile(...args).slice(1).map((row) => row.slice(2));
}

test('拆分明细账单：每条拆分行按同一口径换币种；写死的手续费币种不换', (t) => {
  assert.deepEqual(mapSplit(t, [['US', 100, 'MX', 5], ['US', 7, '美元', 1]]),
    [['USD', '100', ''], ['MXN', '', '5'], ['USD', '7', ''], ['USD', '', '1']]);
  assert.deepEqual(mapSplit(t, [['US', 100, '', 5]], { feeCurrency: '__FIXED__:HKD', currencyValueMapping: { templateName: 'T', pairs: [...PAIRS, { source: 'HKD', currency: 'EUR' }] } }),
    [['USD', '100', ''], ['HKD', '', '5']]);
  // 没有勾选：拆分行照原样输出
  assert.deepEqual(mapSplit(t, [['US', 100, '美元', 5]], { currencyValueMapping: null }), [['US', '100', ''], ['美元', '', '5']]);
  // 只看会输出的拆分行：手续费为 0 的子行不输出，它的写法不算
  assert.deepEqual(mapSplit(t, [['US', 100, 'CA', 0]]), [['USD', '100', '']]);
  assert.throws(() => mapSplit(t, [['US', 100, 'CA', 5]]), (error) => (
    error.code === 'CURRENCY_VALUE_UNMAPPED' && error.detailLines[0].startsWith('模板「T」文件「split.xlsx」币种「CA」：第 2 行')
  ));
});

test('合并明细账单：换后的币种一致才求净额；写法没有配置时列出写法和行号，不只说币种不一致', (t) => {
  // US 与 USD 换后相同，照常求净额（没有勾选时两种写法不能合并）
  assert.deepEqual(mapSplit(t, [['US', 100, 'USD', 5]], { merged: true }), [['USD', '95', '']]);
  assert.throws(() => mapSplit(t, [['US', 100, 'USD', 5]], { merged: true, currencyValueMapping: null }),
    (error) => error.code === 'BILL_MERGE_CURRENCY_MISMATCH');
  assert.throws(() => mapSplit(t, [['US', 100, 'MX', 5]], { merged: true }), (error) => error.code === 'BILL_MERGE_CURRENCY_MISMATCH');
  const unmapped = (rowText, values) => (error) => error.code === 'CURRENCY_VALUE_UNMAPPED'
    && values.every((value, index) => error.detailLines[index].includes(`币种「${value}」：${rowText}`)) && error.detailLines.length === values.length;
  assert.throws(() => mapSplit(t, [['US', 100, 'US', 5], ['US', 100, 'CA', 5]], { merged: true }), unmapped('第 3 行', ['CA']));
  // 净额为 0 的一组不输出，但相抵前的币种写法认不出：同样报出，不当作 0 丢弃
  assert.throws(() => mapSplit(t, [['US', 5, 'CA', 5]], { merged: true }), unmapped('第 2 行', ['CA']));
  // 组内写法相同、都没有配置：净额行照原写法拦下
  assert.throws(() => mapSplit(t, [['CA', 100, 'CA', 5]], { merged: true }), unmapped('第 2 行', ['CA']));
});

// ⚠️ 资金口径：拆分行没有读到币种时，实际输出的是底稿的或账户映射补上的币种；只比拆分行读到的会把 100 USD 与 5 MXN 抵成 95 USD，
//   而 US 换成 USD 以后，后面的检查已经看不出问题
test('合并明细账单：按各子行实际输出的币种核对，拆分行没有读到币种的也算；不一致时指出行号与币种', (t) => {
  const mismatch = (row, currencies) => (error) => error.code === 'BILL_MERGE_CURRENCY_MISMATCH'
    && error.message === `合并账单的 Currency 不一致，无法合并：第 ${row} 行的币种有 ${currencies}。${MERGE_HINT}`;
  const filledWith = (currency) => ({ merged: true, accountMappingByBankId: { A1: { clearingAccountId: 'C-A1', noCurrency: true, currency } } });
  // 主映射没有选币种列，空的一侧由账户映射补上：代表行、非代表行，以及净额恰好为 0 的
  const filled = (currency) => ({ ...filledWith(currency), mappingByField: { Currency: '' } });
  assert.deepEqual(mapSplit(t, [['US', 100, '', 5]], filled('USD')), [['USD', '95', '']]);
  assert.throws(() => mapSplit(t, [['US', 100, '', 5]], filled('MXN')), mismatch(2, 'USD、MXN'));
  assert.throws(() => mapSplit(t, [['US', 1, 'US', 5], ['', 100, 'US', 5]], filled('MXN')), mismatch(3, 'MXN、USD'));
  assert.throws(() => mapSplit(t, [['US', 5, '', 5]], filled('MXN')), mismatch(2, 'USD、MXN'));
  assert.throws(() => mapSplit(t, [['', 100, 'US', 5]], filledWith('RMB')), mismatch(2, 'RMB、USD'));
  // 手续费没有写币种时沿用底稿的
  assert.deepEqual(mapSplit(t, [['US', 100, '', 5]], { merged: true }), [['USD', '95', '']]);
  assert.throws(() => mapSplit(t, [['US', 100, '', 5]], { merged: true, mappingByField: { Currency: '__FIXED__:EUR' } }), mismatch(2, 'USD、EUR'));
  assert.deepEqual(mapSplit(t, [['US', 100, '', 5]], { merged: true, mappingByField: { Currency: '__FIXED__:usd' } }), [['USD', '95', '']]);
  // 账户映射补上的、写死的不是账单里的写法；同组另一行的写法没有配置时照样拦下，即使与它们相同
  const unmapped = (error) => error.code === 'CURRENCY_VALUE_UNMAPPED' && error.detailLines.length === 1 && error.detailLines[0].includes('币种「CA」：第 2 行');
  for (const currency of ['RMB', 'USD', 'CA']) assert.throws(() => mapSplit(t, [['', 100, 'CA', 5]], filledWith(currency)), unmapped);
  assert.throws(() => mapSplit(t, [['CA', 100, '', 5]], { merged: true, feeCurrency: '__FIXED__:CA' }), unmapped);
  // 币种为空、又没有补上的，照原来的规则不参与核对
  assert.deepEqual(mapSplit(t, [['US', 100, '', 5]], { merged: true, mappingByField: { Currency: '' } }), [['USD', '95', '']]);
});

// B403、B413 ⚠️ 资金口径（用户决定，2026-12-29）：没有勾选时同样按各子行实际输出的币种核对，写法不同就整份拒绝。
//   一边是代码、另一边写的是 US 也拒绝：软件不知道 US 是不是 USD，抵错以后明细里已经看不到 US
test('合并明细账单：没有勾选时，要合并的子行实际输出的币种写法不同就整份拒绝，一边不是币种代码的也一样', (t) => {
  const mismatch = (row, currencies, detail) => (error) => {
    assert.equal(error.code, 'BILL_MERGE_CURRENCY_MISMATCH');
    assert.equal(error.message, `合并账单的 Currency 不一致，无法合并：第 ${row} 行的币种有 ${currencies}。${MERGE_HINT_OFF}`);
    if (detail) assert.deepEqual([error.detailLines, error.logDetailLines], [[`文件「split.xlsx」第 ${row} 行：${detail}`], [`文件「split.xlsx」第 ${row} 行：${detail}`]]);
    return true;
  };
  const off = (currency, extra = {}) => ({
    merged: true, currencyValueMapping: null, mappingByField: { Currency: '' },
    accountMappingByBankId: { A1: { clearingAccountId: 'C-A1', noCurrency: true, currency } }, ...extra
  });
  // 手续费的币种为空、补成 MXN：此前抵成 95 USD。代表行补上币种的、净额恰好为 0 的（此前整组丢弃）同样拒绝
  assert.throws(() => mapSplit(t, [['USD', 100, 'USD', 5], ['USD', 100, '', 5]], off('MXN')),
    mismatch(3, 'USD、MXN', '账单序号 1 的币种为 USD；账单序号 2 没有读到币种，用的是 MXN'));
  assert.throws(() => mapSplit(t, [['', 100, 'USD', 5]], off('MXN')), mismatch(2, 'MXN、USD', '账单序号 1 没有读到币种，用的是 MXN；账单序号 2 的币种为 USD'));
  assert.throws(() => mapSplit(t, [['USD', 5, '', 5]], off('MXN')), mismatch(2, 'USD、MXN'));
  // 一边写的不是币种代码：收入补成 MXN、手续费写 US 时此前抵成 95 MXN，结果里看不出来；反过来的、其实是同一种的也先拒绝
  assert.throws(() => mapSplit(t, [['', 100, 'US', 5]], off('MXN')), mismatch(2, 'MXN、US', '账单序号 1 没有读到币种，用的是 MXN；账单序号 2 的币种为 US'));
  assert.throws(() => mapSplit(t, [['', 100, 'US', 5]], off('USD')), mismatch(2, 'USD、US'));
  assert.throws(() => mapSplit(t, [['US', 100, '', 5]], off('MXN')), mismatch(2, 'US、MXN'));
  assert.throws(() => mapSplit(t, [['US', 5, '', 5]], off('USD')), mismatch(2, 'US、USD'));
  assert.throws(() => mapSplit(t, [['CNY', 100, '', 5]], off('RMB')), mismatch(2, 'CNY、RMB'));
  // 两边都从账单里读到、写法不同：此前就拒绝，提示同样写明行号与怎么处理
  assert.throws(() => mapSplit(t, [['US', 100, 'USD', 5]], off('')), mismatch(2, 'US、USD', '账单序号 1 的币种为 US；账单序号 2 的币种为 USD'));
  // 两边都读到时按原文比，大小写不同也拒绝（与 v3.2.37 相同）；下面有一边是补上的，不分大小写
  assert.throws(() => mapSplit(t, [['usd', 100, 'USD', 5]], off('')), mismatch(2, 'usd、USD'));
  // 底稿的币种来自主映射、所选大账号的也算
  assert.throws(() => mapSplit(t, [['USD', 100, '', 5]], off('', { mappingByField: { Currency: '__FIXED__:EUR' } })), mismatch(2, 'USD、EUR'));
  const picked = { mappingByField: { MerchantId: SELF_INPUT, Currency: '' }, selectedBigAccount: { merchantId: 'C-A1', currency: 'MXN' } };
  assert.throws(() => mapSplit(t, [['', 100, 'US', 5]], off('', picked)), mismatch(2, 'MXN、US'));
  // 开了拆分的模板平时不加载币种映射表：核对不依赖它
  assert.throws(() => mapSplit(t, [['', 100, 'US', 5]], off('MXN', { currencyMappings: [] })), mismatch(2, 'MXN、US'));

  // 写法相同（不分大小写）、手续费为 0 不输出、不合并的，照旧
  assert.deepEqual(mapSplit(t, [['USD', 100, '', 5]], off('USD')), [['USD', '95', '']]);
  assert.deepEqual(mapSplit(t, [['usd', 100, '', 5]], off('USD')), [['usd', '95', '']]);
  assert.deepEqual(mapSplit(t, [['US', 100, 'US', 5]], off('MXN')), [['US', '95', '']]);
  assert.deepEqual(mapSplit(t, [['', 100, 'US', 0]], off('MXN')), [['MXN', '100', '']]);
  assert.deepEqual(mapSplit(t, [['', 100, 'US', 5]], off('MXN', { merged: false })), [['MXN', '100', ''], ['US', '', '5']]);
  // 有一边没有币种、也没有补上的不比：没有写法可以说它不同
  assert.deepEqual(mapSplit(t, [['US', 100, '', 5]], off('')), [['US', '95', '']]);
  assert.deepEqual(mapSplit(t, [['', 100, '', 5]], off('')), [['', '95', '']]);
  // 大账号还没有选定：币种随后换成所选大账号的，读取时不拒绝，选定以后再核对（见下一条）
  assert.deepEqual(mapSplit(t, [['USD', 100, '', 5]], off('', { mappingByField: { MerchantId: SELF_INPUT, Currency: '__FIXED__:EUR' } })), [['USD', '95', '']]);
});

// ⚠️ 资金口径：要在确认页选大账号的账单先读取、合并，选定以后只改写已经合并的行，不重新读取。为空的币种这时才补上，
//   所以读取时把一边读到、一边没读到币种的合并组记下来，写入账号时核对；漏了这一步，100 与 5 US 会抵成 95 MXN
test('合并明细账单：读取时还没有选定大账号的，选定以后按所选币种核对；勾选与否相同', (t) => {
  const undecided = { merged: true, currencyValueMapping: null, mappingByField: { MerchantId: SELF_INPUT, Currency: '' } };
  const checksOf = (rows, options = {}) => mapSplitFile(t, rows, { ...undecided, ...options }).mergeCurrencyChecks;
  const select = (checks, currency, segment = 0) => () => assertMergeCurrencyWithBigAccount(checks, { segment, currency });
  const mismatch = (row, currencies, hint, detail) => (error) => {
    assert.equal(error.code, 'BILL_MERGE_CURRENCY_MISMATCH');
    assert.equal(error.message, `合并账单的 Currency 不一致，无法合并：第 ${row} 行的${currencies}。${hint}`);
    if (detail) assert.deepEqual(error.detailLines, [`文件「split.xlsx」第 ${row} 行：${detail}`]);
    return true;
  };

  const writing = checksOf([['', 100, 'US', 5]]);
  assert.throws(select(writing, 'MXN'), mismatch(2, '币种有 MXN、US', MERGE_HINT_OFF, '账单序号 1 没有读到币种，用的是 MXN；账单序号 2 的币种为 US'));
  assert.throws(select(writing, 'USD'), mismatch(2, '币种有 USD、US', MERGE_HINT_OFF));
  const code = checksOf([['usd', 100, '', 5]]);
  assert.throws(select(code, 'MXN'), mismatch(2, '币种有 usd、MXN', MERGE_HINT_OFF, '账单序号 1 的币种为 usd；账单序号 2 没有读到币种，用的是 MXN'));
  assert.doesNotThrow(select(code, 'USD'));
  // 指出的是第一处不同；净额为 0、不输出的一组也核对
  assert.throws(select(checksOf([['', 9, 'USD', 5], ['', 9, 'USD', 5], ['', 5, 'US', 5]]), 'USD'), mismatch(4, '币种有 USD、US', MERGE_HINT_OFF));
  // 主映射的币种随后会被所选大账号的换掉，不拿它比
  const based = checksOf([['USD', 100, '', 5]], { mappingByField: { MerchantId: SELF_INPUT, Currency: '__FIXED__:EUR' } });
  assert.doesNotThrow(select(based, 'USD'));
  assert.throws(select(based, 'EUR'), mismatch(2, '币种有 USD、EUR', MERGE_HINT_OFF));
  // 写法不像币种代码的，摘要与日志不写原文
  const name = checksOf([['', 100, '张三', 5]]);
  assert.throws(select(name, 'USD'), mismatch(2, '币种写法不同', MERGE_HINT_OFF, '账单序号 1 没有读到币种，用的是 USD；账单序号 2 的币种为 张三'));
  assert.throws(select(name, 'USD'), (error) => error.logDetailLines[0].endsWith('账单序号 2 的币种为（2 个字）'));

  // 勾选以后按换后的币种核对；没有配置的写法提示去【映射设置】
  const on = { currencyValueMapping: { templateName: 'T', pairs: PAIRS } };
  assert.doesNotThrow(select(checksOf([['', 100, 'US', 5]], on), 'USD'));
  assert.throws(select(checksOf([['', 100, 'US', 5]], on), 'MXN'), mismatch(2, '币种有 MXN、USD', MERGE_HINT));
  assert.throws(select(checksOf([['', 100, 'CA', 5]], on), 'USD'), mismatch(2, '币种有 USD、CA', `${MERGE_HINT}。没有配置的写法，请在「需要币种映射」的【映射设置】里补充`));

  // 两边都读到、都没有读到、手续费为 0、不合并的：选哪个大账号都不影响，不记
  assert.deepEqual([[['US', 100, 'US', 5]], [['', 100, '', 5]], [['', 100, 'US', 0]]].map((rows) => checksOf(rows)), [undefined, undefined, undefined]);
  assert.equal(checksOf([['', 100, 'US', 5]], { merged: false }), undefined);
  // 已经选定大账号、币种取自账单内容的在读取时就核对完了
  assert.equal(checksOf([['', 100, 'MXN', 5]], { selectedBigAccount: { merchantId: 'C-A1', currency: 'MXN' } }), undefined);
  // 币种列选错时每行写法都不同：只记两种，选哪个币种仍然拒绝
  const many = checksOf(['R1', 'R2', 'R3', 'R4'].map((currency) => ['', 100, currency, 5]));
  assert.equal(many.length, 2);
  assert.throws(select(many, 'R1'), mismatch(3, '币种写法不同', MERGE_HINT_OFF));
  assert.throws(select(many, 'R4'), mismatch(2, '币种写法不同', MERGE_HINT_OFF));

  // 一份文件有几段表头时各段分别选大账号：按段核对
  const row = (currency) => ['2026-12-28', 'A1', '', 100, currency, 5];
  const segmented = writeXlsx(t, 'split.xlsx', [SPLIT_HEADER, row('USD'), row('USD'), SPLIT_HEADER, row('MXN')]);
  const segments = mapSplitFile(segmented, null, undecided).mergeCurrencyChecks;
  assert.deepEqual(segments.map(({ segment, rowNumber }) => [segment, rowNumber]), [[0, 2], [1, 5]]);
  [['USD', 0], ['MXN', 1]].forEach(([currency, segment]) => assert.doesNotThrow(select(segments, currency, segment)));
  assert.throws(select(segments, 'MXN', 0), mismatch(2, '币种有 MXN、USD', MERGE_HINT_OFF));
  assert.throws(select(segments, 'USD', 1), mismatch(5, '币种有 USD、MXN', MERGE_HINT_OFF));
});

// 币种列选错时，写法可能是账号、户名：摘要会写进活动日志与 Billflow 回执，只写几个字母的写法；原文只在弹窗与报错文件的明细里
test('合并明细账单：币种写法不同的提示，摘要与活动日志不写出不像币种代码的写法', (t) => {
  const run = (currency, fallback = 'CNY') => {
    try {
      mapSplit(t, [['', 100, currency, 5]], {
        merged: true, currencyValueMapping: null, mappingByField: { Currency: '' },
        accountMappingByBankId: { A1: { clearingAccountId: 'C-A1', noCurrency: true, currency: fallback } }
      });
    } catch (error) {
      return error;
    }
    return assert.fail('没有拒绝');
  };
  for (const [writing, count] of [['人民币', 3], ['张三', 2], ['US DOLLAR', 9], ['6222000011112222', 16]]) {
    const error = run(writing);
    assert.equal(error.message, `合并账单的 Currency 不一致，无法合并：第 2 行的币种写法不同。${MERGE_HINT_OFF}`);
    assert.deepEqual(error.detailLines, [`文件「split.xlsx」第 2 行：账单序号 1 没有读到币种，用的是 CNY；账单序号 2 的币种为 ${writing}`]);
    assert.deepEqual(error.logDetailLines, [`文件「split.xlsx」第 2 行：账单序号 1 没有读到币种，用的是 CNY；账单序号 2 的币种为（${count} 个字）`]);
  }
});

test('跨 Sheet 回填：本表币种换后与账户「缺币种时填」一致时才回填，不一致按冲突跳过', (t) => {
  const header = ['日期', '账户', '币种', '收入', '摘要'];
  const run = (fallback, currencyValueMapping = MAPPING) => {
    const filePath = writeXlsx(t, 'backfill.xlsx', [
      header, ['2026-12-28', 'A1', 'US', 1, 'x'], ['', 'B1', '', 2, 'Trade - $65.45'], ['2026-12-29', 'A1', 'US', 3, 'x']
    ], { SRC: [['Date', 'Credit'], ['2026-12-28', 65.45]] });
    return mapFile(filePath, {
      expectedSourceHeaders: header,
      mappingByField: { 'Debit Amount': '' },
      currencyValueMapping,
      accountMappingByBankId: { B1: { clearingAccountId: 'C-B1', noCurrency: true, currency: fallback } },
      crossSheetBackfillRule: {
        sourceSheetName: 'SRC', rowRules: [{ conditions: [{ field: '日期', op: '空值', value: '' }] }], matchMode: 'amount',
        matchField: '摘要', sourceMatchField: 'Credit', sourceDateOrder: 'auto', backfillFields: [{ targetField: '日期', sourceField: 'Date' }]
      }
    });
  };
  const skipped = (mapped) => mapped.issues.filter((issue) => issue.type === 'cross-sheet-backfill-skipped').map((issue) => [issue.rowNumber, issue.reason]);
  const same = run('USD');
  assert.deepEqual(accountAndCurrency(same), [['A1', 'USD'], ['C-B1', 'USD'], ['A1', 'USD']]);
  assert.deepEqual(skipped(same), []);
  assert.deepEqual(skipped(run('MXN')), [[3, 'currency-conflicts-account']]);
  // 没有勾选时 US 与 USD 视为不同，按冲突跳过（原口径）
  assert.deepEqual(skipped(run('USD', null)), [[3, 'currency-conflicts-account']]);
});
