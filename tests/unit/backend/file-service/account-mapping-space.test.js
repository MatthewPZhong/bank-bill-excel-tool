'use strict';

// v3.2.29 带空格的网银账户号（spec：changes/v3.2.29/feat/vcc-dispute-backfill/spec.md §3.7）：MerchantId 取账户映射与无币种兜底
//   按忽略空格匹配带空格的映射；不带空格的映射行为不变；只差空格而设置不同的两条映射报错。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { buildMappedRows, FileValidationError } = require('../../../../src/backend/file-service');

// accounts：每个元素一行，[账户号, 币种]
function mapAccounts(t, accounts, accountMappingByBankId, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-mapping-space-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'source.xlsx');
  const headers = ['Date', 'Acct', 'Ccy', 'In', 'Bal'];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    headers, ...accounts.map(([account, currency = ''], index) => [`2026-12-0${index + 1}`, account, currency, index + 1, 100 + index])
  ]), 'Sheet1');
  XLSX.writeFile(workbook, filePath);
  const amountField = options.balanceStatement ? { Balance: 'Bal' } : { 'Credit Amount': 'In' };
  const mapped = buildMappedRows({
    inputFilePath: filePath,
    orderedTargetFields: ['BillDate', 'MerchantId', 'Currency', ...Object.keys(amountField)],
    mappingByField: { BillDate: 'Date', MerchantId: 'Acct', Currency: 'Ccy', ...amountField },
    expectedSourceHeaders: headers,
    currencyMappings: [{ englishCode: 'USD', aliases: [] }, { englishCode: 'NGN', aliases: [] }],
    accountMappingByBankId,
    ...options
  });
  return mapped.slice(1).map((row) => [row[1], row[2]]);
}

// 普通空格、双空格、NBSP、全角空格、不带空格
const NGN_WALLET_WRITINGS = [['NGN wallet'], ['NGN  wallet'], ['NGN wallet'], ['NGN　wallet'], ['NGNwallet']];

for (const balanceStatement of [false, true]) {
  const mode = balanceStatement ? '余额账单' : '明细账单';

  test(`${mode}：带空格的映射对各种空格写法都取到清结算账号与无币种兜底的币种`, (t) => {
    const accountMappingByBankId = { 'NGN wallet': { clearingAccountId: 'M001', noCurrency: true, currency: 'NGN' } };
    assert.deepEqual(
      mapAccounts(t, NGN_WALLET_WRITINGS, accountMappingByBankId, { balanceStatement }),
      NGN_WALLET_WRITINGS.map(() => ['M001', 'NGN'])
    );
    // 账单里有币种时照常用账单的币种
    assert.deepEqual(mapAccounts(t, [['NGN wallet', 'USD']], accountMappingByBankId, { balanceStatement }), [['M001', 'USD']]);
    // 映射本身是连续空格、NBSP 的写法（模板包带入）同样匹配
    assert.deepEqual(
      mapAccounts(t, [['NGN wallet'], ['NGNwallet']], { 'NGN  wallet': accountMappingByBankId['NGN wallet'] }, { balanceStatement }),
      [['M001', 'NGN'], ['M001', 'NGN']]
    );
  });

  test(`${mode}：没有映射的账号仍输出去掉空白的写法，大小写不同、只含其中一段的账号不匹配`, (t) => {
    const accountMappingByBankId = { 'NGN wallet': { clearingAccountId: 'M001' }, RAW001: { clearingAccountId: 'M002' } };
    assert.deepEqual(
      mapAccounts(t, [['USD wallet', 'USD'], ['NGN Wallet', 'USD'], ['wallet', 'USD'], ['RAW001', 'USD'], ['raw001', 'USD']],
        accountMappingByBankId, { balanceStatement }),
      [['USDwallet', 'USD'], ['NGNWallet', 'USD'], ['wallet', 'USD'], ['M002', 'USD'], ['raw001', 'USD']]
    );
  });

  test(`${mode}：只差空格、设置不同的两条映射在账单用到该账号时报错；设置相同、或账单没有用到时不报`, (t) => {
    const conflicting = { 'NGN wallet': { clearingAccountId: 'M001' }, NGNwallet: { clearingAccountId: 'M002' } };
    for (const account of ['NGN wallet', 'NGNwallet', 'NGN  wallet']) {
      assert.throws(() => mapAccounts(t, [[account, 'USD']], conflicting, { balanceStatement }), (error) => {
        assert.ok(error instanceof FileValidationError);
        assert.equal(error.code, 'ACCOUNT_MAPPING_SPACE_CONFLICT');
        assert.match(error.message, /「NGN wallet」与「NGNwallet」只差空格/);
        // 落盘的明细不写账号，摘要按这两个账号遮盖
        assert.doesNotMatch(error.persistedDetailLines.join(''), /wallet/);
        assert.deepEqual([...error.logMaskValues].sort(), ['NGN wallet', 'NGNwallet']);
        return true;
      });
    }
    // 两条都带空格、只有兜底币种不同，同样无法确定用哪一条
    assert.throws(() => mapAccounts(t, [['NGNwallet']], {
      'NGN wallet': { clearingAccountId: 'M001', noCurrency: true, currency: 'NGN' },
      'NG N wallet': { clearingAccountId: 'M001', noCurrency: true, currency: 'USD' }
    }, { balanceStatement }), { code: 'ACCOUNT_MAPPING_SPACE_CONFLICT' });

    const same = { clearingAccountId: 'M001', noCurrency: true, currency: 'NGN' };
    assert.deepEqual(
      mapAccounts(t, [['NGN wallet'], ['NGNwallet']], { 'NGN wallet': { ...same }, NGNwallet: { ...same } }, { balanceStatement }),
      [['M001', 'NGN'], ['M001', 'NGN']]
    );
    assert.deepEqual(
      mapAccounts(t, [['RAW001', 'USD']], { ...conflicting, RAW001: { clearingAccountId: 'M003' } }, { balanceStatement }),
      [['M003', 'USD']]
    );
  });
}

test('不带空格的映射行为不变：MerchantId 按去掉空白的账号查找，明细账单的兜底币种仍按账单原写法查找', (t) => {
  const accountMappingByBankId = { NGNwallet: { clearingAccountId: 'M001', noCurrency: true, currency: 'NGN' } };
  assert.deepEqual(mapAccounts(t, [['NGN wallet'], ['NGNwallet']], accountMappingByBankId), [['M001', ''], ['M001', 'NGN']]);
  assert.deepEqual(
    mapAccounts(t, [['NGN wallet'], ['NGNwallet']], accountMappingByBankId, { balanceStatement: true }),
    [['M001', 'NGN'], ['M001', 'NGN']]
  );
});
