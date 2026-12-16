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
