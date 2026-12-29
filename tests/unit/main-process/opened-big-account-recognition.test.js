'use strict';

// v3.2.37「需要生成自有及其他账户账单」：候选因勾选才变多时，内容能否唯一确定大账号
//   （spec changes/v3.2.37/feat/statement-range-all-accounts/spec.md §4）⚠️ 资金口径

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');
const { buildExpectedHeaderCandidates, normalizeCell } = require('../../../src/backend/file-service/common');
const { isZeroOrBlankAmount } = require('../../../src/backend/file-service/normalizers');
const { matchesExpectedHeadersAt } = require('../../../src/backend/file-service/variable-headers');
const { matchMerchantIds } = require('../../../src/main-process/big-account-recognition');
const { confirmsOpenedBigAccount } = require('../../../src/main-process/opened-big-account-recognition');

const HEADER = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'];
const CLIENT = { merchantId: '7001000001', currencies: ['USD'] };
const OWN = { merchantId: '7001000002', currencies: ['USD'] };

// above：各表头上方紧挨着的一行；moreAbove：每个表头上方另外的行；matched：各表头认出的账号
function confirm({
  above = [['Account No.', CLIENT.merchantId]], moreAbove = [], matched = above.map(() => CLIENT.merchantId), selected = { merchantId: CLIENT.merchantId, currency: 'USD' },
  rows = [['2026-12-01', '', 'USD', '1', '']], bigAccounts = [CLIENT, OWN], windowExtra = {}, basisExtra = {}, recognitionExtra = {}, accountMappings = []
} = {}) {
  const detailRows = [HEADER, ...rows];
  detailRows.bigAccountRecognitionBasis = { headerWindows: above.map((cells) => ({ rowsAboveHeader: [{ sourceRow: 9, cells }, ...moreAbove], ...windowExtra })), ...basisExtra };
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
  assert.equal(confirm({ rows: [['2026-12-01', CLIENT.merchantId, 'USD', '1', ''], ['2026-12-01', '', 'USD', '', '2']] }), true, '拆分行自带的就是这个账号');
  assert.equal(confirm({ rows: [['2026-12-01', CLIENT.merchantId, 'EUR', '1', '']] }), false);
  assert.equal(confirm({ rows: [['2026-12-01', '', 'EUR', '1', '']] }), false);
  assert.equal(confirm({ moreAbove: [{ sourceRow: 8, cells: [], unverifiable: true }] }), false);
  assert.equal(confirm({ recognitionExtra: { hasUnverifiedLongNumber: true } }), false);
  // 候选里另有带前导零的同尾号账号：单元格读成了数字时分不清，写成文本的不算
  const zeroPadded = { bigAccounts: [CLIENT, { merchantId: `00${CLIENT.merchantId}`, currencies: ['USD'] }] };
  assert.equal(confirm({ ...zeroPadded, moreAbove: [{ sourceRow: 8, cells: [CLIENT.merchantId], numericCells: [CLIENT.merchantId] }] }), false);
  assert.equal(confirm(zeroPadded), true);
});

test('识别只看每个表头上方 9 行，核对看全：更上面的行写着别的账号，或没有看全、没有记下这些行时不采用', () => {
  const above = (...rows) => ({ moreAbove: rows.map((cells, index) => ({ sourceRow: index + 1, cells })) });
  assert.equal(confirm(above(['本户', CLIENT.merchantId], ['地址'])), true);
  assert.equal(confirm(above(['地址'], ['本户', OWN.merchantId])), false);
  assert.equal(confirm(above([`本户 ${OWN.merchantId}`])), false);
  assert.equal(confirm({ ...above(['P-88']), accountMappings: [{ bankId: 'P-88', clearingAccountId: OWN.merchantId }] }), false);
  assert.equal(confirm(above([`转自 ${OWN.merchantId}`, '5'])), false);
  assert.equal(confirm({ windowExtra: { rowsAboveHeader: undefined } }), false);
});

// main.js 的识别依据：表头行号、窗口以上的行、上一段交易的界线
const SOURCE = fs.readFileSync(path.join(__dirname, '../../../src/main.js'), 'utf8');
const AST = acorn.parse(SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
const deps = { buildExpectedHeaderCandidates, isZeroOrBlankAmount, matchMerchantIds, matchesExpectedHeadersAt, normalizeCell };
['isHeaderOnlyDetailRows', 'identifyAccountBlocks', 'findHeaderRowNumbersInRawRows', 'buildBigAccountRecognitionBasis', 'finalizeBigAccountRecognitionBasis',
  'findBigAccountMatchInRows', 'identifyAccountsFromRecognitionBasis'].forEach((name) => {
  const node = AST.body.find((item) => item.type === 'FunctionDeclaration' && item.id.name === name);
  deps[name] = Function(...Object.keys(deps), `return (${SOURCE.slice(node.start, node.end)});`)(...Object.values(deps));
});
const BILL_HEADER = ['日期', '币种', '收入', '支出'];
const notes = (count) => Array.from({ length: count }, (_unused, index) => [`说明 ${index + 1}`]);

// rawRows：整张表；返回按内容认出的账号，以及是否可以直接采用
function recognize(rawRows, { firstRowNumber, bigAccounts = [CLIENT, OWN] } = {}) {
  const offset = (firstRowNumber || 1) - 1;
  if (firstRowNumber) Object.defineProperty(rawRows, 'firstRowNumber', { value: firstRowNumber });
  const headerRowNumbers = deps.findHeaderRowNumbersInRawRows(rawRows, BILL_HEADER).map((rowNumber) => rowNumber + offset);
  const detailRows = [HEADER];
  detailRows.rowMetas = [];
  rawRows.forEach((row, index) => {
    const sourceRowNumber = index + 1 + offset;
    if (sourceRowNumber <= headerRowNumbers[0] || headerRowNumbers.includes(sourceRowNumber)) return;
    detailRows.push([/^\d{4}-/.test(row[0]) ? row[0] : '', '', row[1] === 'USD' ? 'USD' : '', row[2] ?? '', row[3] ?? '']);
    detailRows.rowMetas.push({ sourceRowNumber });
  });
  detailRows.headerBreaks = headerRowNumbers.slice(1);
  const basis = deps.finalizeBigAccountRecognitionBasis(deps.buildBigAccountRecognitionBasis({
    rawRows, expectedSourceHeaders: BILL_HEADER, matchedHeaderRowNumbers: headerRowNumbers
  }), detailRows);
  detailRows.bigAccountRecognitionBasis = basis;
  const allMerchantIds = bigAccounts.map((account) => account.merchantId);
  const recognition = deps.identifyAccountsFromRecognitionBasis({ basis, allMerchantIds, allowSubstringMatch: false });
  const merchantId = recognition.matches[0] ? recognition.matches[0].merchantId : '';
  return [merchantId, confirmsOpenedBigAccount({
    selected: { merchantId, currency: 'USD' }, entry: { detailRows }, recognition, bigAccounts, knownMerchantIds: allMerchantIds
  })];
}

test('表头上方说明很长：第 1 行写着本户、紧邻表头写着另一个账号时转人工；全文只有一个账号时照常采用', () => {
  const trade = ['2026-12-28', 'USD', 100, ''];
  const bill = (first, near, count = 8) => [['本户', first], ...notes(count), ['结算户', near], BILL_HEADER, trade];
  assert.deepEqual(recognize(bill(CLIENT.merchantId, OWN.merchantId)), [OWN.merchantId, false]);
  assert.deepEqual(recognize(bill(CLIENT.merchantId, OWN.merchantId, 7)), [OWN.merchantId, false], '表头在第 10 行，两个账号都在窗口内');
  assert.deepEqual(recognize(bill(OWN.merchantId, OWN.merchantId)), [OWN.merchantId, true]);
  assert.deepEqual(recognize(bill('无', OWN.merchantId, 40)), [OWN.merchantId, true]);
  assert.deepEqual(recognize(bill(CLIENT.merchantId, OWN.merchantId, 40), { firstRowNumber: 5 }), [OWN.merchantId, false], '有效范围不从第 1 行开始');
  // 说明多到没有看全
  assert.deepEqual(recognize([...Array.from({ length: 60 }, () => Array(100).fill('x')), ...bill('无', OWN.merchantId)]), [OWN.merchantId, false]);
});

test('16 位以上的数值账号取回了文件原文，仍可能丢了前导零：另有带零的同尾号账号时转人工', () => {
  const ids = ['9900123456789000', '09900123456789000'];
  const bill = (cell) => {
    const rawRows = [[cell], BILL_HEADER, ['2026-12-28', 'USD', 100, '']];
    if (typeof cell === 'number') Object.defineProperty(rawRows, 'sourceText', { value: new Map([[0, new Map([[0, String(cell)]])]]) });
    return rawRows;
  };
  const accounts = (...list) => list.map((merchantId) => ({ merchantId, currencies: ['USD'] }));
  assert.deepEqual(recognize(bill(9900123456789000), { bigAccounts: accounts(...ids) }), [ids[0], false]);
  assert.deepEqual(recognize(bill(9900123456789000), { bigAccounts: accounts(ids[0], OWN.merchantId) }), [ids[0], true]);
  assert.deepEqual(recognize(bill(ids[0]), { bigAccounts: accounts(...ids) }), [ids[0], true], '写成文本的就是原样');
});

test('文件里有几段：窗口以上只看上一段最后一笔交易之后的行，上一段交易里的对方账号不算', () => {
  const trade = (counterparty = '') => ['2026-12-28', 'USD', 100, '', counterparty];
  const bill = (between) => [['本户', CLIENT.merchantId], BILL_HEADER, trade(OWN.merchantId), trade(), ...between, ['本户', CLIENT.merchantId], BILL_HEADER, trade()];
  assert.deepEqual(recognize(bill(notes(12))), [CLIENT.merchantId, true]);
  assert.deepEqual(recognize(bill([['结算户', OWN.merchantId], ...notes(12)])), [CLIENT.merchantId, false]);
  // 上一段很长：没有看全的部分都是上一段的交易
  const long = Array.from({ length: 3000 }, () => trade(OWN.merchantId));
  assert.deepEqual(recognize(bill([...long, ...notes(12)])), [CLIENT.merchantId, true]);
  // 没写日期、带发生额的行分不清属于哪一段
  assert.deepEqual(recognize(bill([['', 'USD', 5, '', OWN.merchantId], ...notes(12)])), [CLIENT.merchantId, false]);
});

test('丢前导零的核对只看读成数字的单元格：文本日期里碰巧含有另一个账号的尾号时照常采用，窗口内、窗口以上一样', () => {
  const padded = { merchantId: '001228', currencies: ['USD'] };
  const bill = (cell, count) => [['报表日期', cell], ...notes(count), ['本户', CLIENT.merchantId], BILL_HEADER, ['2026-12-28', 'USD', 100, '']];
  for (const count of [2, 8, 40]) {
    const run = (cell) => recognize(bill(cell, count), { bigAccounts: [CLIENT, padded] });
    assert.deepEqual([run('20261228'), run('2026-12-28'), run(1228), run('1228')],
      [[CLIENT.merchantId, true], [CLIENT.merchantId, true], [CLIENT.merchantId, false], [CLIENT.merchantId, true]], `日期与账号之间 ${count} 行`);
  }
});

test('上一段最后一笔交易及以前的行里有无法核对原值的长数字时，不影响下一段；下一段自己的行里有时照旧不采用', () => {
  // 16 位流水号存成了数值，仍在安全整数范围内
  const trade = (reference = '') => ['2026-12-28', 'USD', 100, '', reference];
  const long = 2026122812345600;
  const bill = (between, count = 0) => [['本户', CLIENT.merchantId], BILL_HEADER, trade(), trade(long), ...between, ...notes(count), ['本户', CLIENT.merchantId], BILL_HEADER, trade()];
  for (const count of [0, 12]) {
    assert.deepEqual(recognize(bill([], count)), [CLIENT.merchantId, true], `段间 ${count} 行说明`);
    assert.deepEqual(recognize(bill([['参考号', long]], count)), [CLIENT.merchantId, false], `段间 ${count} 行说明`);
    // 没写日期、带发生额的行分不清属于哪一段：其中的长数字照旧算
    assert.deepEqual(recognize(bill([['', 'USD', 5, '', long]], count)), [CLIENT.merchantId, false], `段间 ${count} 行说明`);
  }
});

test('没有识别依据时不采用', () => {
  assert.equal(confirmsOpenedBigAccount({ selected: { merchantId: 'A', currency: 'USD' }, entry: { detailRows: [HEADER] }, bigAccounts: [{ merchantId: 'A', currencies: ['USD'] }] }), false);
  assert.equal(confirmsOpenedBigAccount(), false);
});
