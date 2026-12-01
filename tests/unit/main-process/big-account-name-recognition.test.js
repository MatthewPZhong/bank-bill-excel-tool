'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  findAccountIdHits,
  buildBigAccountNameSources,
  recognizeBigAccountFromText,
  findNameRecognitionContentConflict,
  recognizeBigAccountFromNameSources
} = require('../../../src/main-process/big-account-name-recognition');

const SINGLE = { merchantId: '1234567', currencies: ['USD'], isMultiCurrency: false };
const MULTI = { merchantId: '7654321', currencies: ['USD', 'EUR'], isMultiCurrency: true };
const CODES = ['USD', 'EUR', 'JPY', 'HKD'];

function recognize(text, maintainedBigAccounts, extra = {}) {
  return recognizeBigAccountFromText({ text, maintainedBigAccounts, currencyCodes: CODES, ...extra });
}

test('v3.2.25 名称识别：账号须是完整的一段，数字两侧不能再是数字', () => {
  assert.deepEqual(findAccountIdHits('1234567_USD', ['1234567']).map((hit) => [hit.start, hit.end]), [[0, 7]]);
  assert.deepEqual(findAccountIdHits('91234567_USD', ['1234567']), []);
  assert.deepEqual(findAccountIdHits('12345678_USD', ['1234567']), []);
  // 紧挨英文字母或中文不影响数字账号
  assert.equal(findAccountIdHits('招行1234567美元', ['1234567']).length, 1);
  assert.equal(findAccountIdHits('ACC1234567USD', ['1234567']).length, 1);
  // 以字母开头的账号，前面不能再是字母
  assert.deepEqual(findAccountIdHits('XNET001_USD', ['NET001']), []);
  assert.equal(findAccountIdHits('2026_NET001_USD', ['NET001']).length, 1);
  // 原文精确一致：区分大小写，不去分隔符
  assert.deepEqual(findAccountIdHits('net001_USD', ['NET001']), []);
  assert.deepEqual(findAccountIdHits('1234-567_USD', ['1234567']), []);
});

test('v3.2.25 名称识别：账号与币种都在名称里时唯一确定', () => {
  assert.deepEqual(recognize('1234567_USD', [SINGLE, MULTI]), { status: 'ok', merchantId: '1234567', currency: 'USD' });
  assert.deepEqual(recognize('7654321-eur-202611', [SINGLE, MULTI]), { status: 'ok', merchantId: '7654321', currency: 'EUR' });
  assert.deepEqual(recognize('7654321EUR', [SINGLE, MULTI]), { status: 'ok', merchantId: '7654321', currency: 'EUR' });
});

test('v3.2.25 名称识别：只带账号时单币种账号直接用，多币种账号识别不出（D3）', () => {
  assert.deepEqual(recognize('statement 1234567', [SINGLE, MULTI]), { status: 'ok', merchantId: '1234567', currency: 'USD' });
  assert.deepEqual(recognize('statement 7654321', [SINGLE, MULTI]), { status: 'ambiguous', reason: 'currency-missing' });
});

test('v3.2.25 名称识别：名称里的币种不在该账号维护的币种里、或带了多个币种时识别不出', () => {
  assert.deepEqual(recognize('1234567_JPY', [SINGLE]), { status: 'ambiguous', reason: 'currency-mismatch' });
  assert.deepEqual(recognize('7654321_HKD', [MULTI]), { status: 'ambiguous', reason: 'currency-mismatch' });
  assert.deepEqual(recognize('7654321_USD_EUR', [MULTI]), { status: 'ambiguous', reason: 'multiple-currencies' });
  // 不是已知币种代码的英文词不算币种
  assert.deepEqual(recognize('Statement_1234567_Nov', [SINGLE]), { status: 'ok', merchantId: '1234567', currency: 'USD' });
  // 维护的币种本身也算已知代码（币种表里没有时）
  assert.deepEqual(recognizeBigAccountFromText({
    text: '555000_CNH',
    maintainedBigAccounts: [{ merchantId: '555000', currencies: ['CNH', 'USD'], isMultiCurrency: true }],
    currencyCodes: []
  }), { status: 'ok', merchantId: '555000', currency: 'CNH' });
});

test('v3.2.25 名称识别：命中多个不同账号时识别不出，被更长账号覆盖的较短命中不算', () => {
  assert.deepEqual(recognize('1234567_7654321_USD', [SINGLE, MULTI]), { status: 'ambiguous', reason: 'multiple-accounts' });
  const sub = { merchantId: '1234567-01', currencies: ['EUR'], isMultiCurrency: false };
  assert.deepEqual(recognize('1234567-01_EUR', [SINGLE, sub]), { status: 'ok', merchantId: '1234567-01', currency: 'EUR' });
  assert.deepEqual(recognize('nothing here', [SINGLE, MULTI]), { status: 'none' });
});

test('v3.2.25 名称识别：账号里的字母不当成币种', () => {
  const lettered = { merchantId: 'USD001', currencies: ['EUR'], isMultiCurrency: false };
  assert.deepEqual(recognize('2026_USD001', [lettered]), { status: 'ok', merchantId: 'USD001', currency: 'EUR' });
  assert.deepEqual(recognize('2026_USD001_EUR', [lettered]), { status: 'ok', merchantId: 'USD001', currency: 'EUR' });
});

test('v3.2.25 名称识别：经账户映射的网银账单账户号换成清结算账号，换出的账号没有维护时识别不出', () => {
  const accountMappingByBankId = {
    '6222000011112222': { clearingAccountId: '1234567' },
    '6222000033334444': { clearingAccountId: 'NOT-MAINTAINED' }
  };
  const sources = buildBigAccountNameSources({
    filePath: '/tmp/in/6222000011112222_USD.xlsx',
    sheetNames: ['Sheet1'],
    accountMappingByBankId
  });
  assert.deepEqual(sources.sources.map((source) => [source.kind, source.text, source.bridgeHits.length]), [
    ['file-name', '6222000011112222_USD', 1],
    ['sheet-name', 'Sheet1', 0]
  ]);
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: sources, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ok', merchantId: '1234567', currency: 'USD', source: 'file-name' });

  const unmaintained = buildBigAccountNameSources({
    filePath: '/tmp/in/6222000033334444_USD.xlsx', sheetNames: ['Sheet1'], accountMappingByBankId
  });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: unmaintained, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ambiguous', reason: 'unmaintained-account', source: 'file-name' });

  // 映射表说明 1234567-01 是另一个（未维护的）账户：不能退回到它里面较短的已维护账号 1234567
  const longerMapped = buildBigAccountNameSources({
    filePath: '/tmp/in/1234567-01_USD.xlsx', sheetNames: null,
    accountMappingByBankId: { '1234567-01': { clearingAccountId: '9999999' } }
  });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: longerMapped, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ambiguous', reason: 'unmaintained-account', source: 'file-name' });
  // 没有这条映射时 1234567-01 里的 -01 只是分隔后的后缀，按 1234567 识别（原有口径）
  assert.deepEqual(recognize('1234567-01_USD', [SINGLE, MULTI]), { status: 'ok', merchantId: '1234567', currency: 'USD' });

  // 名称里直接写的账号与账户映射换出的账号不是同一个时识别不出
  const conflict = buildBigAccountNameSources({
    filePath: '/tmp/in/6222000011112222_7654321_USD.xlsx', sheetNames: null, accountMappingByBankId
  });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: conflict, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ambiguous', reason: 'multiple-accounts', source: 'file-name' });
});

test('v3.2.25 名称识别：先文件名后 Sheet 名，只有一个 Sheet 时才用 Sheet 名，csv 没有 Sheet 名', () => {
  const bySheet = buildBigAccountNameSources({ filePath: '/tmp/in/11月流水.xlsx', sheetNames: ['7654321 EUR'] });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: bySheet, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ok', merchantId: '7654321', currency: 'EUR', source: 'sheet-name' });

  const multiSheet = buildBigAccountNameSources({ filePath: '/tmp/in/11月流水.xlsx', sheetNames: ['7654321 EUR', 'Sheet2'] });
  assert.deepEqual(multiSheet.sources.map((source) => source.kind), ['file-name']);
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: multiSheet, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'none' });

  const csv = buildBigAccountNameSources({ filePath: '/tmp/in/11月流水.csv', sheetNames: [null] });
  assert.deepEqual(csv.sources.map((source) => source.kind), ['file-name']);

  // 文件名里有账号但不能唯一确定时不再看 Sheet 名
  const fileAmbiguous = buildBigAccountNameSources({ filePath: '/tmp/in/7654321.xlsx', sheetNames: ['1234567_USD'] });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: fileAmbiguous, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ambiguous', reason: 'currency-missing', source: 'file-name' });

  // 文件名优先于 Sheet 名
  const both = buildBigAccountNameSources({ filePath: '/tmp/in/1234567_USD.xlsx', sheetNames: ['7654321 EUR'] });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: both, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ok', merchantId: '1234567', currency: 'USD', source: 'file-name' });
});

test('v3.2.25 名称识别：没有维护币种的账号不自动识别', () => {
  assert.deepEqual(recognize('888000_USD', [{ merchantId: '888000', currencies: [], isMultiCurrency: false }]),
    { status: 'ambiguous', reason: 'currency-missing' });
});

test('v3.2.25 名称识别：与账单内容不一致或无法核对时按冲突处理（spec D5）', () => {
  const recognized = { merchantId: '1234567', currency: 'USD' };
  const known = ['1234567', '7654321', '1234567-01'];
  assert.equal(findNameRecognitionContentConflict(recognized, null), '');
  assert.equal(findNameRecognitionContentConflict(recognized, {
    merchantIds: ['1234567', ''], currencies: ['usd', ''], headerCells: ['账号：1234567', '2026-11-01', '1'], knownMerchantIds: known
  }), '');
  assert.equal(findNameRecognitionContentConflict(recognized, { unverifiable: true }), 'content-unverifiable');
  // 内容里识别 / 换出、或行里已映射出的账号不是同一个（含未维护的，按原文比较）
  assert.equal(findNameRecognitionContentConflict(recognized, { merchantIds: ['1234567', '1234567-02'] }), 'content-account');
  // 行里已映射出的币种不是同一个
  assert.equal(findNameRecognitionContentConflict(recognized, { currencies: ['USD', 'EUR'] }), 'content-currency');
  // 表头上方出现了另一个已维护的账号：与它和名称里的账号谁先谁后无关，带分隔符的写法也算
  for (const headerCells of [['1234567', '7654321'], ['7654321', '1234567'], ['户名 A', '账号 7654-321']]) {
    assert.equal(findNameRecognitionContentConflict(recognized, { headerCells, knownMerchantIds: known }), 'content-other-account');
  }
  // 更长的已维护账号出现在内容里：算另一个账号；反过来，名称识别出的是更长的账号时，它里面较短的账号不算
  assert.equal(findNameRecognitionContentConflict(recognized, { headerCells: ['1234567-01'], knownMerchantIds: known }), 'content-other-account');
  assert.equal(findNameRecognitionContentConflict({ merchantId: '1234567-01', currency: 'EUR' },
    { headerCells: ['账号 1234567-01'], knownMerchantIds: known }), '');
});

test('v3.2.25 名称识别：表头上方的其他账号按出现位置判断，不取决于维护顺序', () => {
  // 去分隔符后同值的两个维护账号仍是两个账号：内容写的是带横线的那个
  for (const knownMerchantIds of [['123-456', '123456'], ['123456', '123-456']]) {
    assert.equal(findNameRecognitionContentConflict({ merchantId: '123456', currency: 'USD' },
      { headerCells: ['账号：123-456'], knownMerchantIds }), 'content-other-account');
  }
  // 名称里的账号去空格后横跨「分行代码」与真实账号：只部分重叠，不能把另一个账号当成被它包住
  for (const knownMerchantIds of [['234567', '0123'], ['0123', '234567']]) {
    assert.equal(findNameRecognitionContentConflict({ merchantId: '0123', currency: 'USD' },
      { headerCells: ['分行代码01 234567'], knownMerchantIds }), 'content-other-account');
  }
  // 内容与名称写的是同一个较长的账号：其中较短的维护账号不另算，按内容模糊识别出的较短账号也不单独作数
  for (const knownMerchantIds of [['1234567-01', '1234567'], ['1234567', '1234567-01']]) {
    assert.equal(findNameRecognitionContentConflict({ merchantId: '1234567-01', currency: 'EUR' },
      { headerCells: ['查询账号：1234567-01'], knownMerchantIds, extractedMerchantIds: ['1234567'] }), '');
  }
  // 内容里单独写着较短的账号、名称是较长的：是另一个账号
  assert.equal(findNameRecognitionContentConflict({ merchantId: '1234567-01', currency: 'EUR' },
    { headerCells: ['查询账号：1234567'], knownMerchantIds: ['1234567', '1234567-01'], extractedMerchantIds: ['1234567'] }), 'content-other-account');
  // 按内容直接识别出的是与名称无关的另一个账号（如只写了账号的一部分的模糊命中）：冲突
  assert.equal(findNameRecognitionContentConflict({ merchantId: '1234567', currency: 'USD' },
    { headerCells: ['尾号 4321'], knownMerchantIds: ['1234567', '7654321'], extractedMerchantIds: ['7654321'] }), 'content-account');
});

test('v3.2.25 名称识别：给了账单内容时，名称唯一确定的结果还须与内容一致', () => {
  const nameSources = buildBigAccountNameSources({
    filePath: '/tmp/in/1234567_USD.xlsx', sheetNames: ['7654321 EUR'], contentBridgeClearingIds: ['', '7654321', '7654321']
  });
  assert.deepEqual(nameSources.contentBridgeClearingIds, ['7654321']);
  const args = { nameSources, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES };
  // 不给内容：只按名称
  assert.equal(recognizeBigAccountFromNameSources(args).status, 'ok');
  // 内容经账户映射换出过另一个账号（名称来源里记下的全部候选）：冲突；文件名冲突后不再看 Sheet 名
  assert.deepEqual(recognizeBigAccountFromNameSources({ ...args, content: {} }),
    { status: 'conflict', reason: 'content-account', source: 'file-name' });
  const clean = buildBigAccountNameSources({ filePath: '/tmp/in/1234567_USD.xlsx', sheetNames: null });
  assert.deepEqual(recognizeBigAccountFromNameSources({ ...args, nameSources: clean, content: { currencies: ['EUR'] } }),
    { status: 'conflict', reason: 'content-currency', source: 'file-name' });
  assert.deepEqual(recognizeBigAccountFromNameSources({ ...args, nameSources: clean, content: { currencies: ['USD'] } }),
    { status: 'ok', merchantId: '1234567', currency: 'USD', source: 'file-name' });
});
