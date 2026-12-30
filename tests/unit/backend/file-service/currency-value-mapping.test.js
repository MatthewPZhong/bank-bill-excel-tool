'use strict';

// v3.2.38「需要币种映射」（spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §5）⚠️ 资金口径：
//   - 账单里的写法（US、MX）先按【映射设置】换成币种代码，再按币种找账号；拆分行、跨 Sheet 回填同一口径；
//   - 没有配置、也不是币种代码的写法整份不生成，列出写法和行号；没有发生额的行、合计行不算；
//   - 币种由所选大账号决定、或写死在映射里时不受影响；没有勾选时与此前相同。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const {
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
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
  rejects(PAIRS, /未读取到币种映射表/, []);
  assert.deepEqual(validateCurrencyValueMappingConfig({ enabled: true, pairs: [{ source: ' US ', currency: 'usd' }, PAIRS[1]] }, CODES),
    { enabled: true, pairs: PAIRS });
});

test('取值：先按【映射设置】，再认币种代码与完全一致的名称；近似的写法、空值原样返回', () => {
  const lookup = buildCurrencyValueLookup([...PAIRS, { source: 'CNY', currency: 'CNH' }]);
  const resolve = (value) => resolveMappedCurrencyValue(value, lookup, CURRENCY_MAPPINGS);
  assert.deepEqual(['US', ' us ', 'Mx', 'usd', 'USD', '美元'].map(resolve), ['USD', 'USD', 'MXN', 'USD', 'USD', 'USD']);
  // 本身是币种代码、又另行配置的，按配置
  assert.equal(resolve('cny'), 'CNH');
  assert.deepEqual(['CA', '人民币离岸', 'US Dollar', ''].map(resolve), ['CA', '人民币离岸', 'US Dollar', '']);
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
    assert.match(error.message, /按下面的明细分别补充后重新导入$/);
    assert.deepEqual(error.detailLines, [
      '模板「T」文件「both.xlsx」币种「CA」：第 3 行，请在「需要币种映射」的【映射设置】里补充',
      '模板「T」文件「both.xlsx」币种「EUR」：第 4 行，请在 MerchantId 的【映射管理】里补充',
      '模板「T」文件「both.xlsx」币种「（空）」：第 5 行，请在 MerchantId 的【映射管理】里补充'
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
});

test('映射里写死的币种不换、也不算没有配置', (t) => {
  const filePath = statement(t, [['A1', 'CA', 1, '']]);
  const pairs = [...PAIRS, { source: 'HKD', currency: 'USD' }];
  for (const fixed of ['HKD', 'POINTS']) {
    assert.deepEqual(accountAndCurrency(mapFile(filePath, {
      mappingByField: { Currency: `__FIXED__:${fixed}` }, currencyValueMapping: { templateName: 'T', pairs }
    })), [['A1', fixed]]);
  }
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
function mapSplit(t, rows, { merged = false, feeCurrency = '手续费币种', billSplit = {}, ...options } = {}) {
  const filePath = writeXlsx(t, 'split.xlsx', [SPLIT_HEADER, ...rows.map((row) => ['2026-12-28', 'A1', ...row])]);
  const splitRow = (seqNo, overrides) => ({
    seqNo, rowStatus: 'completed', currencySourceField: '', creditSourceField: '', debitSourceField: '', amountSourceField: '',
    mergedGroupSeq: merged ? 1 : null, isFeeBill: false, ...overrides
  });
  const mapped = mapFile(filePath, {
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
  return mapped.slice(1).map((row) => row.slice(2));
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
  // 账户映射「缺币种时填」可以填币种映射表以外的写法：它不是账单里的写法，不报没有配置，与没有勾选时一样合并；
  //   同组另一行的写法没有配置时照样拦下，即使与补上的相同
  const filledWith = (currency) => ({ merged: true, accountMappingByBankId: { A1: { clearingAccountId: 'C-A1', noCurrency: true, currency } } });
  assert.deepEqual(mapSplit(t, [['', 100, 'US', 5]], filledWith('RMB')), [['RMB', '95', '']]);
  assert.deepEqual(mapSplit(t, [['', 100, 'USD', 5]], { ...filledWith('RMB'), currencyValueMapping: null }), [['RMB', '95', '']]);
  for (const filled of ['RMB', 'USD', 'CA']) assert.throws(() => mapSplit(t, [['', 100, 'CA', 5]], filledWith(filled)), unmapped('第 2 行', ['CA']));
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
