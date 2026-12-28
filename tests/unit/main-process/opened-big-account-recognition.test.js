'use strict';

// v3.2.37「需要生成自有及其他账户账单」：候选因勾选才变多时，内容能否唯一确定大账号
//   （spec changes/v3.2.37/feat/statement-range-all-accounts/spec.md §4）⚠️ 资金口径

const assert = require('node:assert/strict');
const test = require('node:test');
const { confirmsOpenedBigAccount } = require('../../../src/main-process/opened-big-account-recognition');

const HEADER = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'];
const CLIENT = { merchantId: '7001000001', currencies: ['USD'] };
const OWN = { merchantId: '7001000002', currencies: ['USD'] };

// above：各表头上方的单元格；matched：各表头认出的账号
function confirm({
  above = [['Account No.', CLIENT.merchantId]], matched = above.map(() => CLIENT.merchantId), selected = { merchantId: CLIENT.merchantId, currency: 'USD' },
  rows = [['2026-12-01', '', 'USD', '1', '']], bigAccounts = [CLIENT, OWN], windowExtra = {}, basisExtra = {}, recognitionExtra = {}, accountMappings = []
} = {}) {
  const detailRows = [HEADER, ...rows];
  detailRows.bigAccountRecognitionBasis = { headerWindows: above.map((cells) => ({ candidateRows: [cells], ...windowExtra })), ...basisExtra };
  return confirmsOpenedBigAccount({
    selected,
    entry: { detailRows },
    recognition: { matches: matched.map((merchantId) => (merchantId ? { merchantId } : null)), ...recognitionExtra },
    bigAccounts,
    knownMerchantIds: bigAccounts.map((account) => account.merchantId),
    accountMappings
  });
}

test('表头上方写着唯一一个账号、该账号只有一个币种时采用；内容的币种列为空或相同都可以', () => {
  assert.equal(confirm(), true);
  assert.equal(confirm({ rows: [['2026-12-01', '', '', '1', ''], ['2026-12-01', '', 'usd', '', '2']] }), true);
  assert.equal(confirm({ above: [['Account', CLIENT.merchantId], ['Account', CLIENT.merchantId]] }), true, '每个表头都写着同一个账号');
});

test('账号有多个币种、或不在该模板可用的候选里时不采用', () => {
  assert.equal(confirm({ bigAccounts: [{ ...CLIENT, currencies: ['USD', 'EUR'] }, OWN] }), false);
  assert.equal(confirm({ bigAccounts: [OWN] }), false);
  assert.equal(confirm({ selected: null }), false);
  assert.equal(confirm({ selected: { merchantId: CLIENT.merchantId, currency: '' } }), false);
});

test('内容里另有候选账号、另一账号的网银账单账户号，或有的表头认不出账号时不采用', () => {
  assert.equal(confirm({ above: [['Account No.', CLIENT.merchantId, `Settlement ${OWN.merchantId}`]] }), false);
  assert.equal(confirm({ above: [[CLIENT.merchantId, 'P-88']], accountMappings: [{ bankId: 'P-88', clearingAccountId: OWN.merchantId }] }), false);
  assert.equal(confirm({ above: [[CLIENT.merchantId, 'P-88']], accountMappings: [{ bankId: 'P-88', clearingAccountId: CLIENT.merchantId }] }), true);
  assert.equal(confirm({ basisExtra: { bridgeClearingIdsByBlock: [OWN.merchantId] } }), false);
  assert.equal(confirm({ above: [['A', CLIENT.merchantId], ['B', '']], matched: [CLIENT.merchantId, ''] }), false);
  assert.equal(confirm({ above: [[CLIENT.merchantId], [OWN.merchantId]], matched: [CLIENT.merchantId, OWN.merchantId] }), false);
});

test('各行已有账号、币种与账号不同、有无法核对的长数字或丢了前导零时不采用', () => {
  assert.equal(confirm({ rows: [['2026-12-01', OWN.merchantId, 'USD', '1', '']] }), false);
  assert.equal(confirm({ rows: [['2026-12-01', '', 'EUR', '1', '']] }), false);
  assert.equal(confirm({ windowExtra: { longNumberWithoutSourceText: true } }), false);
  assert.equal(confirm({ recognitionExtra: { hasUnverifiedLongNumber: true } }), false);
  assert.equal(confirm({ bigAccounts: [CLIENT, { merchantId: `00${CLIENT.merchantId}`, currencies: ['USD'] }] }), false);
});

test('没有识别依据时不采用', () => {
  assert.equal(confirmsOpenedBigAccount({ selected: { merchantId: 'A', currency: 'USD' }, entry: { detailRows: [HEADER] }, bigAccounts: [{ merchantId: 'A', currencies: ['USD'] }] }), false);
  assert.equal(confirmsOpenedBigAccount(), false);
});
