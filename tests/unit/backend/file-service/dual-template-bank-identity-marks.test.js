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

const ExcelJS = require('exceljs');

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

// release/v3.2.27 集成审查第 2 轮 P1：分隔符文本里用 ="…" 写的账号（读取层标为已解包的文本常量，不是「编码无法识别」）
//   解包后同样有替换字符：按取到的值判断，同样整行无法确认；无损的文本常量照常取值
test('账号是 ="…" 写法的文本常量、解包后编码有损：同样整行无法确认；无损的文本常量照常', (t) => {
  const file = writeLatin1Csv(tempDir(t), 'bank-constant.csv', [
    HEADERS.join(','),
    '="ACC-é",USD,2026-12-01,10,110,ok', // 第 2 行：文本常量里有损
    '="ACC-1",USD,2026-12-01,10,110,ok', // 第 3 行：文本常量无损
    'ACC-2,="EURé",2026-12-01,5,5,ok' // 第 4 行：币种是有损的文本常量
  ]);
  const rows = mapBank(file);
  assert.deepEqual([rows[1][0], rows[2][0], rows[3][1]], ['ACC-\uFFFD', 'ACC-1', 'EUR\uFFFD']);
  assert.deepEqual(rows.rawSourceTextUnreadableRowNumbers, [2, 4]);
});

// release/v3.2.27 集成审查第 2 轮 P2：逻辑取值只看本行实际取用的候补——首选列有值时，后面没用到的候补有损不连累整行
test('账号取逻辑取值时，实际取用的候补编码有损才整行无法确认', (t) => {
  const headers = ['Account', 'Alt', 'Currency', 'Date', 'Credit', 'Balance', 'Memo'];
  const file = writeLatin1Csv(tempDir(t), 'bank-logic.csv', [
    headers.join(','),
    ',ALT-é,USD,2026-12-01,10,110,ok', // 第 2 行：首选列为空，取到有损的候补
    'ACC-1,,USD,2026-12-01,10,110,ok', // 第 3 行：首选列有值
    'ACC-2,ALT-é,USD,2026-12-01,10,110,ok', // 第 4 行：首选列有值，没用到的候补有损
    'ACC-é,ALT-3,USD,2026-12-01,10,110,ok' // 第 5 行：首选列有损（被采用）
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
  assert.deepEqual(rows.rawSourceTextUnreadableRowNumbers, [2, 5]);
});

// release/v3.2.27 集成审查第 3 轮 P1 ⚠️ 资金口径：原生 xlsx 的账号单元格是数值、数字格式改变显示（123 按 00000 显示为 00123）时，
//   读到的 123 与另一个文本账号 123 无法区分——整行无法确认，与余额校验模式同一口径；带小数的数值账号同样。
//   常规格式、千分位格式（显示与数值相同）的数值账号与文本账号照常核对；附言等不核对的列带格式不连累整行
test('原生 xlsx 的数值账号按数字格式显示与数值不同或带小数：整行无法确认；显示与数值相同的照常', async (t) => {
  const file = path.join(tempDir(t), 'bank.xlsx');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('S');
  sheet.addRow(HEADERS);
  sheet.addRow([123, 'USD', '2026-12-01', 10, 110, 'ok']); // 第 2 行：数值 123 按 00000 显示为 00123
  sheet.getCell('A2').numFmt = '00000';
  sheet.addRow([123, 'USD', '2026-12-01', 10, 110, 'ok']); // 第 3 行：常规格式的数值 123
  sheet.addRow(['123', 'USD', '2026-12-01', 10, 110, 'ok']); // 第 4 行：文本 123
  sheet.addRow([1234.5, 'USD', '2026-12-01', 10, 110, 'ok']); // 第 5 行：带小数的数值账号
  sheet.addRow([1234, 'USD', '2026-12-01', 10, 110, 7]); // 第 6 行：千分位格式显示为 1,234；附言是按 00000 显示的数值
  sheet.getCell('A6').numFmt = '#,##0';
  sheet.getCell('F6').numFmt = '00000';
  await workbook.xlsx.writeFile(file);
  const rows = mapBank(file);
  // 前提：第 2、3 行读到的账号相同（都按 123 归户），只能靠数字格式区分
  assert.equal(String(rows[1][0]), String(rows[2][0]));
  assert.deepEqual(rows.rawSourceTextUnreadableRowNumbers, [2, 5]);
});
