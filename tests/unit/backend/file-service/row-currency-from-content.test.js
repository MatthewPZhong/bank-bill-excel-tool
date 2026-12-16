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

// Codex 审查第 2 轮 P1 ⚠️ 资金口径：合并组里有子行读不到币种时，不按其他子行的币种求净额
test('币种取自账单内容：拆分合并组内有子行币种为空时净额行的币种留空，组内币种齐全时照常', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-currency-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'merge.xlsx');
  const headers = ['日期', '币种', '交易金额', '手续费币种', '手续费'];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    headers,
    ['2026-12-01', 'USD', 100, '', 5],
    ['2026-12-02', 'USD', 200, 'USD', 10]
  ]), 'Sheet1');
  XLSX.writeFile(workbook, filePath);
  const splitRow = (seqNo, overrides) => ({
    seqNo, rowStatus: 'completed', currencySourceField: '', creditSourceField: '', debitSourceField: '', amountSourceField: '',
    mergedGroupSeq: 1, isFeeBill: false, ...overrides
  });
  const map = (rowCurrencyFromContent) => buildMappedRows({
    inputFilePath: filePath,
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期' },
    expectedSourceHeaders: headers,
    currencyMappings: [{ englishCode: 'USD', aliases: [] }],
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
  assert.deepEqual(map(false), [['USD', '95', ''], ['USD', '190', '']]);
  assert.deepEqual(map(true), [['', '95', ''], ['USD', '190', '']]);
});
