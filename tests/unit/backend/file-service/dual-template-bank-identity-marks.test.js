'use strict';

// v3.2.27 明细+余额账单：银行文件按 rawSourceTextField 读取（main.js readDualTemplateBankRows）时，账号、币种的源单元格编码有损
//   （Windows 西欧编码的 ACC-é、ACC-è 都读成 ACC-�）不能用来证明两边是同一账户——整行列入 rawSourceTextUnreadableRowNumbers，
//   所在 账号 + 币种 + 日期 整天记无法核对，与余额校验模式同一口径（release/v3.2.27 集成审查第 1 轮 P1 ⚠️ 资金口径）。
//   核对不用的列（附言）有损不连累整行。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { buildMappedRows } = require('../../../../src/backend/file-service');
const { buildLogicValueToken } = require('../../../../src/backend/file-service/logic-value');
const { DUAL_TEMPLATE_BANK_BALANCE_FIELD } = require('../../../../src/main-process/balance-check/dual-template-check');

const HEADERS = ['Account', 'Currency', 'Date', 'Credit', 'Balance', 'Memo'];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dual-bank-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 写成 Windows 西欧编码（latin1 字节）；带重音的字符都紧跟逗号或行尾，按 UTF-8、GB18030 解码都会落成替换字符
function writeLatin1Csv(dir, name, lines) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.from(`${lines.join('\r\n')}\r\n`, 'latin1'));
  return file;
}

function mapBank(file, extra = {}) {
  return buildMappedRows({
    inputFilePath: file,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Credit', DUAL_TEMPLATE_BANK_BALANCE_FIELD],
    mappingByField: {
      MerchantId: 'Account',
      Currency: 'Currency',
      BillDate: 'Date',
      Credit: 'Credit',
      [DUAL_TEMPLATE_BANK_BALANCE_FIELD]: 'Balance'
    },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders: HEADERS,
    keepInvalidBillDateRows: true,
    rawSourceTextField: DUAL_TEMPLATE_BANK_BALANCE_FIELD,
    ...extra
  });
}

test('账号或币种的源单元格编码有损：整行列入无法确认的行；只有附言有损的行照常核对', (t) => {
  const file = writeLatin1Csv(tempDir(t), 'bank.csv', [
    HEADERS.join(','),
    'ACC-é,USD,2026-12-01,10,110,ok', // 第 2 行：账号有损
    'ACC-1,USD,2026-12-01,10,110,Virement recu é', // 第 3 行：只有附言有损
    'ACC-2,EURé,2026-12-01,5,5,ok', // 第 4 行：币种有损
    'ACC-3,USD,2026-12-01,1,1,ok' // 第 5 行：没有问题
  ]);
  const rows = mapBank(file);
  // 前提：读取层确实把这几格读成了替换字符（否则用例测不到有损的情形）。第 1 行是输出表头
  assert.deepEqual(rows[0].slice(0, 2), ['MerchantId', 'Currency']);
  assert.equal(rows[1][0], 'ACC-�');
  assert.equal(rows[3][1], 'EUR�');
  assert.deepEqual(rows.rawSourceTextUnreadableRowNumbers, [2, 4]);
});

test('账号取逻辑取值时，候补列编码有损同样整行无法确认', (t) => {
  const headers = ['Account', 'Alt', 'Currency', 'Date', 'Credit', 'Balance', 'Memo'];
  const file = writeLatin1Csv(tempDir(t), 'bank-logic.csv', [
    headers.join(','),
    ',ALT-é,USD,2026-12-01,10,110,ok', // 第 2 行：首选列为空，取到有损的候补
    'ACC-1,,USD,2026-12-01,10,110,ok' // 第 3 行：首选列有值
  ]);
  const rows = mapBank(file, {
    expectedSourceHeaders: headers,
    mappingByField: {
      MerchantId: buildLogicValueToken(['Account', 'Alt']),
      Currency: 'Currency',
      BillDate: 'Date',
      Credit: 'Credit',
      [DUAL_TEMPLATE_BANK_BALANCE_FIELD]: 'Balance'
    }
  });
  assert.deepEqual(rows.rawSourceTextUnreadableRowNumbers, [2]);
});
