'use strict';

// 「币种取自账单内容」（spec changes/v3.2.31/feat/statement-filename-account-row-currency/spec.md D5、D6）：币种只取账单内容，
//   账户映射「无币种时的币种」不兜底——主映射与拆分行底稿共用 computeMappedRow，这里按主映射验证（Codex 审查第 1 轮 P1）。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { buildMappedRows } = require('../../../../src/backend/file-service');

// rows：每个元素一行，[账户号, 币种]
function mapRows(t, rows, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-currency-from-content-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'source.xlsx');
  const headers = ['Date', 'Acct', 'Ccy', 'In'];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    headers, ...rows.map(([account, currency], index) => [`2026-12-0${index + 1}`, account, currency, index + 1])
  ]), 'Sheet1');
  XLSX.writeFile(workbook, filePath);
  const mapped = buildMappedRows({
    inputFilePath: filePath,
    orderedTargetFields: ['BillDate', 'MerchantId', 'Currency', 'Credit Amount'],
    mappingByField: { BillDate: 'Date', MerchantId: 'Acct', Currency: 'Ccy', 'Credit Amount': 'In' },
    expectedSourceHeaders: headers,
    currencyMappings: [{ englishCode: 'USD', aliases: [] }, { englishCode: 'EUR', aliases: [] }],
    accountMappingByBankId: { A123: { clearingAccountId: 'A456', noCurrency: true, currency: 'USD' } },
    ...options
  });
  return mapped.slice(1).map((row) => [row[1], row[2]]);
}

test('币种取自账单内容：账单币种为空时不用账户映射的兜底币种，账号照常换成清结算账号', (t) => {
  const rows = [['A123', ''], ['A123', 'EUR']];
  // 未勾选：沿用兜底
  assert.deepEqual(mapRows(t, rows), [['A456', 'USD'], ['A456', 'EUR']]);
  // 勾选：空币种留空，由生成前核对拦下
  assert.deepEqual(mapRows(t, rows, { rowCurrencyFromContent: true }), [['A456', ''], ['A456', 'EUR']]);
});

// 用户决定（2026-12-15）⚠️ 资金口径：本模式只认币种代码与币种映射表里的精确名称，模糊命中（「人民币（离岸）」含「人民币」）
//   按原文输出，交给生成前逐行核对按未维护拦下；未勾选时仍按原口径模糊匹配。
//   小写 usd 这类写法（与映射表英文代码只差大小写）转成大写代码生成，不拦（用户决定，2026-12-15）；US Dollar 等其他纯字母写法仍原样
test('币种取自账单内容：币种名称只认精确匹配，模糊命中按原文输出，小写代码转成大写', (t) => {
  const currencyMappings = [
    { englishCode: 'USD', aliases: ['美元'] },
    { englishCode: 'CNY', aliases: ['人民币'] },
    { englishCode: 'CNH', aliases: ['离岸人民币'] }
  ];
  const accountMappingByBankId = {};
  const rows = [['A456', '人民币（离岸）'], ['A456', '美元'], ['A456', '离岸人民币'], ['A456', 'usd'], ['A456', ' Cnh '], ['A456', 'US Dollar'], ['A456', 'abc']];
  assert.deepEqual(mapRows(t, rows, { currencyMappings, accountMappingByBankId }).map((row) => row[1]),
    ['CNY', 'USD', 'CNH', 'usd', 'Cnh', 'US Dollar', 'abc']);
  assert.deepEqual(mapRows(t, rows, { currencyMappings, accountMappingByBankId, rowCurrencyFromContent: true }).map((row) => row[1]),
    ['人民币（离岸）', 'USD', 'CNH', 'USD', 'CNH', 'US Dollar', 'abc']);
});

// Codex 审查第 2、3 轮 P1 ⚠️ 资金口径：合并组里有发生额的子行，实际输出的币种（拆分行读到的，没有时为主映射底稿）
//   为空或彼此不同时，不求净额、也不按 0 净额静默丢弃，整份读完后列出源行号报错；组内币种一致时照常合并
function mapMergeGroup(t, rows, { mainCurrency = '', rowCurrencyFromContent = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-currency-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'merge.xlsx');
  const headers = ['日期', '币种', '交易金额', '手续费币种', '手续费', '账户币种'];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headers, ...rows]), 'Sheet1');
  XLSX.writeFile(workbook, filePath);
  const splitRow = (seqNo, overrides) => ({
    seqNo, rowStatus: 'completed', currencySourceField: '', creditSourceField: '', debitSourceField: '', amountSourceField: '',
    mergedGroupSeq: 1, isFeeBill: false, ...overrides
  });
  return () => buildMappedRows({
    inputFilePath: filePath,
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', ...(mainCurrency ? { Currency: mainCurrency } : {}) },
    expectedSourceHeaders: headers,
    currencyMappings: [{ englishCode: 'USD', aliases: [] }, { englishCode: 'EUR', aliases: [] }],
    rowCurrencyFromContent,
    billSplitMerge: {
      enabled: true,
      reuseModuleMapping: true,
      billSplitMappingByTargetField: {},
      billSplitRows: [
        splitRow(1, { currencySourceField: '币种', creditSourceField: '交易金额' }),
        splitRow(2, { currencySourceField: '手续费币种', debitSourceField: '手续费' })
      ],
      billSplitAmountRules: [],
      signedAmountSourceField: '',
      signedAmountTargetSeqNos: [],
      byFieldAmountTargetSeqNos: [],
      feeAmountFormula: null
    }
  }).slice(1).map((row) => [row[1], row[2], row[3]]);
}

test('币种取自账单内容：合并组内有发生额的子行币种为空时报错列出源行号，不求净额', (t) => {
  const rows = [['2026-12-01', 'USD', 100, '', 5], ['2026-12-02', 'USD', 200, 'USD', 10]];
  // 未勾选：原口径不变（按组内首行的币种求净额）
  assert.deepEqual(mapMergeGroup(t, rows, { rowCurrencyFromContent: false })(), [['USD', '95', ''], ['USD', '190', '']]);
  assert.throws(mapMergeGroup(t, rows), (error) => {
    assert.equal(error.code, 'ROW_CURRENCY_MERGE_UNRESOLVED');
    assert.match(error.message, /第 2 行/);
    assert.doesNotMatch(error.message, /第 2、3/);
    return true;
  });
  // 组内币种齐全时照常合并
  assert.deepEqual(mapMergeGroup(t, [['2026-12-02', 'USD', 200, 'USD', 10]])(), [['USD', '190', '']]);
});

test('币种取自账单内容：净额为 0 的合并组子行币种为空时同样报错，不静默丢弃', (t) => {
  const rows = [['2026-12-01', 'EUR', 100, '', 100], ['2026-12-02', 'USD', 50, 'USD', 10]];
  assert.deepEqual(mapMergeGroup(t, rows, { rowCurrencyFromContent: false })(), [['USD', '40', '']]);
  assert.throws(mapMergeGroup(t, rows), (error) => error.code === 'ROW_CURRENCY_MERGE_UNRESOLVED' && /第 2 行/.test(error.message));
  // 币种一致、净额为 0：照常不输出
  assert.deepEqual(mapMergeGroup(t, [['2026-12-01', 'EUR', 100, 'EUR', 100]])(), []);
});

test('币种取自账单内容：子行没读到币种时按主映射底稿核对，底稿与其他子行不同则报错', (t) => {
  // 主映射取「手续费币种」列作底稿：收入子行 USD（拆分行读到），手续费子行拆分行的币种单元格为空、底稿也为空 → 报错
  assert.throws(mapMergeGroup(t, [['2026-12-01', 'USD', 100, '', 5]], { mainCurrency: '手续费币种' }),
    (error) => error.code === 'ROW_CURRENCY_MERGE_UNRESOLVED');
  // 主映射取「账户币种」列：手续费子行没读到币种时用底稿 EUR，收入子行 USD → 不一致，报错（此前只看拆分行读到的币种，生成 95 USD）
  const mismatched = [['2026-12-01', 'USD', 100, '', 5, 'EUR']];
  assert.deepEqual(mapMergeGroup(t, mismatched, { mainCurrency: '账户币种', rowCurrencyFromContent: false })(), [['USD', '95', '']]);
  assert.throws(mapMergeGroup(t, mismatched, { mainCurrency: '账户币种' }), (error) => error.code === 'ROW_CURRENCY_MERGE_UNRESOLVED');
  // 底稿与拆分行读到的币种一致：照常合并
  assert.deepEqual(mapMergeGroup(t, [['2026-12-01', 'USD', 100, '', 5, 'USD']], { mainCurrency: '账户币种' })(), [['USD', '95', '']]);
});

test('币种取自账单内容：拆分行读到的小写币种代码转成大写，与同组其他子行一致即照常合并（用户决定，2026-12-15）', (t) => {
  const rows = [['2026-12-01', 'usd', 100, 'USD', 5]];
  // 未勾选：拆分行的币种原样输出，usd 与 USD 不一致，按原口径拒绝合并
  assert.throws(mapMergeGroup(t, rows, { rowCurrencyFromContent: false }), (error) => error.code === 'BILL_MERGE_CURRENCY_MISMATCH');
  assert.deepEqual(mapMergeGroup(t, rows)(), [['USD', '95', '']]);
});

// v3.2.31 ⚠️ 资金口径：账户映射按币种维护时币种决定记到哪个清结算账号，同样只认代码与精确名称，认不出的账号留空、由生成前核对拦下
test('账户映射按币种维护：币种名称不做模糊匹配；账单没有币种时按币种留空那一行取账号与币种', (t) => {
  const currencyMappings = [{ englishCode: 'USD', aliases: ['美元'] }, { englishCode: 'CNY', aliases: ['人民币'] }];
  const byCurrency = { USD: 'C-USD', CNY: 'C-CNY' };
  const strict = { A123: { clearingAccountId: '', noCurrency: false, currency: '', byCurrency } };
  assert.deepEqual(mapRows(t, [['A123', '人民币'], ['A123', '人民币（离岸）'], ['A123', 'usd'], ['A123', '']], { currencyMappings, accountMappingByBankId: strict }),
    [['C-CNY', 'CNY'], ['', '人民币（离岸）'], ['C-USD', 'USD'], ['', '']]);
  // 其他没有按币种维护的账户号保持原口径
  assert.deepEqual(mapRows(t, [['B9', '人民币（离岸）']], { currencyMappings, accountMappingByBankId: { ...strict, B9: { clearingAccountId: 'C-B9' } } }),
    [['C-B9', 'CNY']]);
  const withBlankRow = { A123: { clearingAccountId: 'C-OTHER', noCurrency: true, currency: 'USD', byCurrency } };
  assert.deepEqual(mapRows(t, [['A123', ''], ['A123', 'USD'], ['A123', 'EUR']], { currencyMappings, accountMappingByBankId: withBlankRow }),
    [['C-OTHER', 'USD'], ['C-USD', 'USD'], ['C-OTHER', 'EUR']]);
});

test('勾选不同地区共用：币种为空的行不用「缺币种时填」补，币种名称不做模糊匹配', (t) => {
  const currencyMappings = [{ englishCode: 'USD', aliases: ['美元'] }, { englishCode: 'CNY', aliases: ['人民币'] }];
  assert.deepEqual(mapRows(t, [['A123', ''], ['A123', '美元'], ['A123', '人民币（离岸）']], { currencyMappings, sharesLocations: true }),
    [['A456', ''], ['A456', 'USD'], ['A456', '人民币（离岸）']]);
});
