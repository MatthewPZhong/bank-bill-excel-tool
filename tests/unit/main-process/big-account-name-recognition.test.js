'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  findAccountIdHits,
  buildBigAccountNameSources,
  recognizeBigAccountFromText,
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

test('v3.2.25 名称识别：经账户映射的网银账单账户号换成清结算账号，未维护的清结算账号不算命中', () => {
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
  }), { status: 'none' });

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
