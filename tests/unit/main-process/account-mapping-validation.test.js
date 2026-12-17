'use strict';

// 【账户映射】保存前的归一与校验（v3.2.29：账户号中间允许有空格，spec：changes/v3.2.29/feat/vcc-dispute-backfill/spec.md §3.7）

const assert = require('node:assert/strict');
const test = require('node:test');

const { validateAccountMappings } = require('../../../src/main-process/account-mapping-validation');

const CHARSET_MESSAGE = '网银大账号ID仅支持1-64位字母、数字、下划线、中划线，中间允许有空格';

function saved(bankAccountId, clearingAccountId = 'M001') {
  const result = validateAccountMappings([{ bankAccountId, clearingAccountId }]);
  assert.equal(result.status, 'success', `${JSON.stringify(bankAccountId)}：${result.message}`);
  return result.mappings[0];
}

function rejected(mappings) {
  const result = validateAccountMappings(mappings);
  assert.equal(result.status, 'error');
  assert.equal(result.mappings, undefined);
  return result.message;
}

test('账户号中间允许有空格：首尾空白去掉，连续空白、全角空格、NBSP、制表、换行统一为一个半角空格', () => {
  for (const input of [
    'NGN wallet', '  NGN wallet  ', 'NGN   wallet', 'NGN　wallet', 'NGN wallet', 'NGN\twallet', 'NGN\r\nwallet',
    '　NGN  　wallet '
  ]) {
    assert.equal(saved(input).bankAccountId, 'NGN wallet');
  }
  assert.equal(saved('62 22_00-01 A').bankAccountId, '62 22_00-01 A');
});

test('清结算系统大账号ID只去首尾空白，中间的空格原样保留：重新保存不会让余额管理对不上', () => {
  for (const clearingAccountId of ['A  B', 'A　B', 'A B']) {
    assert.equal(saved('RAW001', ` ${clearingAccountId} `).clearingAccountId, clearingAccountId);
  }
});

test('零宽空格、中文与其他符号仍然拒绝；清结算系统大账号ID不限字符', () => {
  for (const input of ['NGN​wallet', 'NGN wallet​', '奈拉 wallet', 'NGN.wallet', 'NGN/wallet', 'ＮＧＮ wallet']) {
    assert.equal(rejected([{ bankAccountId: input, clearingAccountId: 'M001' }]), CHARSET_MESSAGE);
  }
  assert.equal(saved('RAW001', '清算 账户/01').clearingAccountId, '清算 账户/01');
});

test('长度：网银大账号ID 按归一后计算，64 位通过、65 位拒绝；清结算系统大账号ID 128 位通过、129 位拒绝', () => {
  const bankId64 = `${'A'.repeat(31)} ${'B'.repeat(32)}`;
  assert.equal(saved(`  ${bankId64.replace(' ', '   ')}  `).bankAccountId, bankId64);
  assert.equal(rejected([{ bankAccountId: `${bankId64}B`, clearingAccountId: 'M001' }]), CHARSET_MESSAGE);
  const clearingId128 = `${'C'.repeat(63)} ${'D'.repeat(64)}`;
  assert.equal(saved('RAW001', ` ${clearingId128} `).clearingAccountId, clearingId128);
  assert.equal(
    rejected([{ bankAccountId: 'RAW001', clearingAccountId: `${clearingId128}D` }]),
    '清结算系统大账户ID长度不能超过128位'
  );
});

test('查重忽略空格：只差空格的两条视为重复并写明是哪两个账号；归一后相同的按原文案', () => {
  const pair = (left, right) => [
    { bankAccountId: left, clearingAccountId: 'M001' }, { bankAccountId: right, clearingAccountId: 'M002' }
  ];
  assert.equal(
    rejected(pair('NGN wallet', 'NGNwallet')),
    '网银大账号ID不可重复：「NGN wallet」与「NGNwallet」只差空格，视为同一个账号，请只保留一条'
  );
  // 写日志与报错文件时按这两个账号遮盖
  assert.deepEqual(validateAccountMappings(pair('NGNwallet', 'NG N wallet')).logMaskValues, ['NGNwallet', 'NG N wallet']);
  assert.equal(rejected(pair('NGN wallet', 'NGN　 wallet')), '网银大账号ID不可重复，请重新确认');
  // 大小写、下划线、中划线不同仍是两个账号
  for (const [left, right] of [['NGN wallet', 'NGN Wallet'], ['NGN wallet', 'NGN_wallet'], ['NGN wallet', 'NGN-wallet']]) {
    assert.equal(validateAccountMappings(pair(left, right)).status, 'success');
  }
});

test('不带空格的账户号与其余校验不变', () => {
  assert.deepEqual(validateAccountMappings([
    { bankAccountId: ' RAW_001-A ', clearingAccountId: ' M001 ', noCurrency: true, currency: ' usd ' },
    { bankAccountId: '', clearingAccountId: ' ' },
    { bankAccountId: '6222021234567890123', clearingAccountId: 'M002', currency: 'x' }
  ]), {
    status: 'success',
    mappings: [
      { bankAccountId: 'RAW_001-A', clearingAccountId: 'M001', noCurrency: true, currency: 'USD' },
      { bankAccountId: '6222021234567890123', clearingAccountId: 'M002', noCurrency: false, currency: 'x' }
    ]
  });
  assert.equal(
    rejected([{ bankAccountId: 'RAW001', clearingAccountId: 'M001' }, { bankAccountId: 'RAW001', clearingAccountId: 'M002' }]),
    '网银大账号ID不可重复，请重新确认'
  );
  assert.equal(rejected([{ bankAccountId: 'RAW001', clearingAccountId: '　' }]), '账户映射存在未填写完整的行，请补全后再保存');
  assert.equal(rejected([{ bankAccountId: 'RAW001', clearingAccountId: 'M001', noCurrency: true }]), '请填写币种');
  assert.equal(rejected([{ bankAccountId: 'RAW001', clearingAccountId: 'M001', noCurrency: true, currency: 'US' }]), '币种代码无效');
});

test('v3.2.31 同一账户号可按币种各维护一条；账户号 + 币种重复、币种代码无效、与「缺币种时填」同填都拒绝', () => {
  const result = validateAccountMappings([
    { bankAccountId: 'A123', billCurrency: ' usd ', clearingAccountId: 'M001' },
    { bankAccountId: 'A123', billCurrency: 'EUR', clearingAccountId: 'M002' },
    { bankAccountId: 'A123', clearingAccountId: 'M003' }
  ]);
  assert.equal(result.status, 'success');
  assert.deepEqual(result.mappings.map((row) => [row.bankAccountId, row.billCurrency, row.clearingAccountId]),
    [['A123', 'USD', 'M001'], ['A123', 'EUR', 'M002'], ['A123', undefined, 'M003']]);
  assert.match(rejected([
    { bankAccountId: 'A123', billCurrency: 'USD', clearingAccountId: 'M001' },
    { bankAccountId: 'A123', billCurrency: 'usd', clearingAccountId: 'M002' }
  ]), /「A123」的币种「USD」不可重复/);
  assert.match(rejected([
    { bankAccountId: 'NGN wallet', billCurrency: 'USD', clearingAccountId: 'M001' },
    { bankAccountId: 'NGNwallet', billCurrency: 'EUR', clearingAccountId: 'M002' }
  ]), /只差空格/);
  assert.match(rejected([{ bankAccountId: 'A123', billCurrency: '美元', clearingAccountId: 'M001' }]), /币种代码无效/);
  assert.match(rejected([{ bankAccountId: 'A123', billCurrency: 'USD', clearingAccountId: 'M001', noCurrency: true, currency: 'USD' }]), /不能在同一行同时填写/);
});
