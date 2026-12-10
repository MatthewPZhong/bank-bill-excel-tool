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

// release/v3.2.27 集成审查第 4 轮 P1 ⚠️ 资金口径：扩展名为 .xls 的分隔符文本没有 UTF-8 BOM 时，café 逐字节读成 cafÃ©（不含替换字符），
//   读取层记「编码无法确认」：按标记语义判断，账号、币种有这类标记的行同样整行无法确认；只有附言有标记的行照常
test('没有 UTF-8 BOM 的 .xls 分隔符文本：账号含非英文字符（编码无法确认、读成乱码）的行整行无法确认', (t) => {
  const file = path.join(tempDir(t), 'bank.xls');
  fs.writeFileSync(file, Buffer.from(`${[
    HEADERS.join('\t'),
    'café\tUSD\t2026-12-01\t10\t110\tok', // 第 2 行：账号读成 cafÃ©
    'ACC-1\tUSD\t2026-12-01\t10\t110\tRémi', // 第 3 行：只有附言含非英文字符
    'ACC-2\tUSD\t2026-12-01\t5\t5\tok' // 第 4 行
  ].join('\r\n')}\r\n`, 'utf8'));
  const rows = mapBank(file);
  // 前提：读成乱码、不含替换字符（只认替换字符时测不到）
  assert.equal(rows[1][0], 'cafÃ©');
  assert.deepEqual(rows.rawSourceTextUnreadableRowNumbers, [2]);
  assert.deepEqual(rows.rawSourceTextUnreadableRowReasons, { cell: [], encoding: [2], accountDisplay: [], merged: [], row: [] });
});

// release/v3.2.27 集成审查第 4 轮 P1 ⚠️ 资金口径：两笔交易共用纵向合并的币种格，第二行读到的是空值，会落到账户映射的兜底币种——
//   账号、币种在合并单元格里（非首格）的行整行无法确认；合并区域的首格、只有附言合并的行照常
test('账号、币种在合并单元格里（非首格）：整行无法确认；首格与只有附言合并的行照常', async (t) => {
  const file = path.join(tempDir(t), 'bank-merged.xlsx');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('S');
  sheet.addRow(HEADERS);
  sheet.addRow(['ACC-1', 'USD', '2026-12-01', 10, 110, 'ok']); // 第 2 行：币种合并区域的首格
  sheet.addRow(['ACC-1', null, '2026-12-01', 10, 120, 'ok']); // 第 3 行：币种在合并区域里，读出来是空白
  sheet.mergeCells('B2:B3');
  sheet.addRow(['ACC-2', 'USD', '2026-12-01', 5, 5, 'memo']); // 第 4 行
  sheet.addRow(['ACC-2', 'USD', '2026-12-01', 5, 10, null]); // 第 5 行：只有附言在合并区域里
  sheet.mergeCells('F4:F5');
  sheet.addRow(['ACC-3', 'USD', '2026-12-01', 1, 1, 'ok']); // 第 6 行：账号合并区域的首格
  sheet.addRow([null, 'USD', '2026-12-01', 1, 2, 'ok']); // 第 7 行：账号在合并区域里
  sheet.mergeCells('A6:A7');
  await workbook.xlsx.writeFile(file);
  const rows = mapBank(file);
  assert.deepEqual(rows.rawSourceTextUnreadableRowNumbers, [3, 7]);
  assert.deepEqual(rows.rawSourceTextUnreadableRowReasons, { cell: [], encoding: [], accountDisplay: [], merged: [3, 7], row: [] });
});

// release/v3.2.27 集成审查第 4 轮 P3：原生 xlsx 的文本 _x0031_0 读成 10、读取层记原文无法确认——收入取用的源格有这类标记时整行
//   无法确认；余额格有这类标记时余额按原文无法确认（不拿读到的 110 比），附言有标记不连累。数值账号的显示问题单独归类
test('发生额、余额的源格原文无法确认（_xHHHH_ 转义）：收入整行无法确认、余额记原文无法确认；附言不连累；按类别分组', async (t) => {
  const { RAW_SOURCE_TEXT_UNVERIFIED } = require('../../../../src/backend/file-service');
  const file = path.join(tempDir(t), 'bank-escape.xlsx');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('S');
  sheet.addRow(HEADERS);
  sheet.addRow(['ACC-1', 'USD', '2026-12-01', '_x0031_0', 110, 'ok']); // 第 2 行：收入的文本读成 10
  sheet.addRow(['ACC-1', 'USD', '2026-12-02', 10, '_x0031_10', 'ok']); // 第 3 行：余额的文本读成 110
  sheet.addRow(['ACC-1', 'USD', '2026-12-03', 10, 120, '_x0031_']); // 第 4 行：只有附言
  sheet.addRow([123, 'USD', '2026-12-04', 10, 130, 'ok']); // 第 5 行：数值账号按 00000 显示
  sheet.getCell('A5').numFmt = '00000';
  await workbook.xlsx.writeFile(file);
  // 发生额按制作网银账单的目标字段（Credit Amount）取用，才算参与计算的源列
  const rows = mapBank(file, {
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', DUAL_TEMPLATE_BANK_BALANCE_FIELD],
    mappingByField: {
      MerchantId: 'Account', Currency: 'Currency', BillDate: 'Date', 'Credit Amount': 'Credit', [DUAL_TEMPLATE_BANK_BALANCE_FIELD]: 'Balance'
    }
  });
  const balanceIndex = rows[0].indexOf(DUAL_TEMPLATE_BANK_BALANCE_FIELD);
  // 前提：读取层按转义读成了数字样的文本
  assert.equal(String(rows[1][3]), '10');
  assert.equal(rows[2][balanceIndex], RAW_SOURCE_TEXT_UNVERIFIED);
  assert.deepEqual(rows.rawSourceTextUnreadableRowNumbers, [2, 5]);
  assert.deepEqual(rows.rawSourceTextUnreadableRowReasons, { cell: [], encoding: [2], accountDisplay: [5], merged: [], row: [] });
});

// release/v3.2.27 集成审查第 5 轮 P1 ⚠️ 资金口径：按字段区分发生额时，决定计入哪一方的条件格（类型 Débit）解码有损、规则不命中，
//   这笔支出读出来没有发生额——条件格原文无法确认的行整行无法确认，不当成没有交易
test('按字段区分发生额：条件格解码有损的行整行无法确认，不当成没有交易', (t) => {
  const headers = ['Account', 'Currency', 'Date', 'Type', 'Amount', 'Balance'];
  const file = writeLatin1Csv(tempDir(t), 'bank-split.csv', [
    headers.join(','),
    'ACC-1,USD,2026-12-01,CR,10,110', // 第 2 行：收入
    'ACC-1,USD,2026-12-01,Débit,5,105' // 第 3 行：类型读成 D�bit，两条规则都不命中
  ]);
  const rows = mapBank(file, {
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', 'Debit Amount', DUAL_TEMPLATE_BANK_BALANCE_FIELD],
    mappingByField: {
      MerchantId: 'Account', Currency: 'Currency', BillDate: 'Date', 'Credit Amount': '', 'Debit Amount': '',
      [DUAL_TEMPLATE_BANK_BALANCE_FIELD]: 'Balance'
    },
    expectedSourceHeaders: headers,
    amountSplitByField: { enabled: true, rules: [
      { conditionField: 'Type', conditionValue: 'CR', mappedField: 'Amount', targetField: 'Credit Amount' },
      { conditionField: 'Type', conditionValue: 'Débit', mappedField: 'Amount', targetField: 'Debit Amount' }
    ] }
  });
  // 前提：第 3 行收支都读成空
  assert.deepEqual(rows[2].slice(3, 5).map(String), ['', '']);
  assert.deepEqual(rows.rawSourceTextUnreadableRowReasons, { cell: [], encoding: [3], accountDisplay: [], merged: [], row: [] });
});

// release/v3.2.27 集成审查第 5 轮 P1 ⚠️ 资金口径：="10,50 £" 解包成文本常量（读取层不再记编码问题），里面的替换字符说明解码有损，
//   清洗后成了 1050——发生额取到的值有替换字符时整行无法确认；余额同样记原文无法确认
test('发生额、余额是解包后有替换字符的文本常量：整行无法确认、余额记原文无法确认', (t) => {
  const { RAW_SOURCE_TEXT_UNVERIFIED } = require('../../../../src/backend/file-service');
  const headers = ['Account', 'Currency', 'Date', 'Credit', 'Balance'];
  const file = writeLatin1Csv(tempDir(t), 'bank-constant-amount.csv', [
    headers.join(','),
    'ACC-1,USD,2026-12-01,"=""10,50 £""",110', // 第 2 行：收入读成 10,50 �
    'ACC-1,USD,2026-12-02,10,="117 £"', // 第 3 行：余额读成 117 �
    'ACC-1,USD,2026-12-03,="7",124' // 第 4 行：无损的文本常量
  ]);
  const rows = mapBank(file, {
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', DUAL_TEMPLATE_BANK_BALANCE_FIELD],
    mappingByField: {
      MerchantId: 'Account', Currency: 'Currency', BillDate: 'Date', 'Credit Amount': 'Credit', [DUAL_TEMPLATE_BANK_BALANCE_FIELD]: 'Balance'
    },
    expectedSourceHeaders: headers
  });
  // 前提：收入按金额清洗成了 1050
  assert.equal(String(rows[1][3]), '1050');
  assert.equal(rows[2][4], RAW_SOURCE_TEXT_UNVERIFIED);
  assert.equal(String(rows[3][3]), '7');
  assert.deepEqual(rows.rawSourceTextUnreadableRowReasons, { cell: [], encoding: [2], accountDisplay: [], merged: [], row: [] });
});

// release/v3.2.27 集成审查第 5 轮 P2：逻辑取值只看本行实际查看的候补——首选日期有效时备用列有损不连累；首选为空、取了有损的
//   备用列时照样拦截
test('逻辑取值的日期：首选有值时备用列有损不连累，取了有损的备用列时整行无法确认', (t) => {
  const headers = ['Account', 'Currency', 'Date', 'Date2', 'Credit', 'Balance'];
  const file = writeLatin1Csv(tempDir(t), 'bank-logic-date.csv', [
    headers.join(','),
    'ACC-1,USD,2026-12-01,déc,10,110', // 第 2 行：首选日期有效，备用列有损
    'ACC-1,USD,,déc,5,115' // 第 3 行：首选为空，取了有损的备用列
  ]);
  const rows = mapBank(file, {
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', DUAL_TEMPLATE_BANK_BALANCE_FIELD],
    mappingByField: {
      MerchantId: 'Account', Currency: 'Currency', BillDate: buildLogicValueToken(['Date', 'Date2']), 'Credit Amount': 'Credit',
      [DUAL_TEMPLATE_BANK_BALANCE_FIELD]: 'Balance'
    },
    expectedSourceHeaders: headers
  });
  assert.equal(String(rows[1][2]), '2026-12-01');
  assert.deepEqual(rows.rawSourceTextUnreadableRowReasons, { cell: [], encoding: [3], accountDisplay: [], merged: [], row: [] });
});

// release/v3.2.27 集成审查第 5 轮 P2：特征值候补按本行筛出的值判断是否取到——账号从首个候补（特征值）取到时，其后没用到的备用
//   账号列在合并单元格里不连累；特征值没筛出、取了合并区域里的备用列时照样拦截
test('逻辑取值的账号：特征值取到时备用列合并不连累，取了合并区域里的备用列时整行无法确认', async (t) => {
  const { buildLogicValueFeatureCandidate } = require('../../../../src/backend/file-service/logic-value');
  const headers = ['Memo', 'AltAccount', 'Currency', 'Date', 'Credit', 'Balance'];
  const file = path.join(tempDir(t), 'bank-feature.xlsx');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('S');
  sheet.addRow(headers);
  sheet.addRow(['FT24123456', 'ALT-1', 'USD', '2026-12-01', 10, 110]); // 第 2 行：特征值取到账号
  sheet.addRow(['FT24123456', null, 'USD', '2026-12-01', 5, 115]); // 第 3 行：特征值取到账号，备用列在合并区域里
  sheet.mergeCells('B2:B3');
  sheet.addRow(['no ref', 'ALT-2', 'USD', '2026-12-02', 1, 116]); // 第 4 行：特征值没筛出，取备用列（合并区域的首格）
  sheet.addRow(['no ref', null, 'USD', '2026-12-02', 1, 117]); // 第 5 行：特征值没筛出，取了合并区域里的备用列
  sheet.mergeCells('B4:B5');
  await workbook.xlsx.writeFile(file);
  const rows = mapBank(file, {
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', DUAL_TEMPLATE_BANK_BALANCE_FIELD],
    mappingByField: {
      MerchantId: buildLogicValueToken([buildLogicValueFeatureCandidate('f1'), 'AltAccount']), Currency: 'Currency', BillDate: 'Date',
      'Credit Amount': 'Credit', [DUAL_TEMPLATE_BANK_BALANCE_FIELD]: 'Balance'
    },
    featureFilters: { f1: { id: 'f1', name: '账号', sourceField: 'Memo', separator: '', length: 10 } },
    expectedSourceHeaders: headers
  });
  assert.deepEqual(rows.slice(1, 3).map((row) => row[0]), ['FT24123456', 'FT24123456']);
  assert.deepEqual(rows.rawSourceTextUnreadableRowReasons, { cell: [], encoding: [], accountDisplay: [], merged: [5], row: [] });
});

// release/v3.2.27 集成审查第 5 轮 P2：文本型工作簿整行原文无法核对时按读取层的原因归类——网页表格里的公式（x:fmla）不是文字编码问题
test('网页表格的行里有公式（x:fmla）：整行无法确认，归到整行原文无法逐格核对一类', (t) => {
  const file = path.join(tempDir(t), 'bank-fmla.xls');
  fs.writeFileSync(file, `<html><head><meta charset="utf-8"></head><body><table>\n<tr>${HEADERS.map((header) => `<td>${header}</td>`).join('')}</tr>\n`
    + '<tr><td>ACC-1</td><td>USD</td><td>2026-12-01</td><td>10</td><td>110</td><td x:fmla="=1+1">2</td></tr>\n</table></body></html>\n');
  const rows = mapBank(file);
  assert.deepEqual(rows.rawSourceTextUnreadableRowReasons, { cell: [], encoding: [], accountDisplay: [], merged: [], row: [2] });
});
