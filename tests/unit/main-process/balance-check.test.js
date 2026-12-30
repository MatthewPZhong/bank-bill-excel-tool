'use strict';

// v3.2.24「余额校验」模式（spec：changes/v3.2.24/feat/balance-check/spec.md §3.4）：
// 余额账单行的提取与合并、与余额管理记录的比对口径、只补缺失不覆盖。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  BALANCE_CHECK_RESULT_HEADERS,
  BALANCE_CHECK_RESULT_ROW_LIMIT,
  BALANCE_CHECK_STATUS,
  buildBalanceCheckSheetRows,
  consolidateBalanceStatementRows,
  extractBalanceStatementRows,
  fingerprintBalanceCheckSession,
  formatBalanceCheckSummary,
  isStandaloneSummaryLabel,
  parseStatementBalance,
  runBalanceCheck,
  summarizeBalanceCheckResults
} = require('../../../src/main-process/balance-check');
const {
  appendMissingBalanceSeedRecords,
  getBalanceSeedFilePath,
  readBalanceSeedRecords,
  findPreviousBalanceSeed,
  readBalanceSeedRecordsStrict,
  upsertBalanceSeedRecord
} = require('../../../src/backend/balance-seed-store');
const {
  getBalanceAdjustmentFilePath,
  writeBalanceAdjustments
} = require('../../../src/backend/balance-adjustment-store');

const HEADER = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance'];

function mapped(rows, rowNumbers, { metas = [], issues = [] } = {}) {
  const result = [HEADER, ...rows];
  result.rowMetas = rows.map((_row, index) => ({
    sourceRowNumber: rowNumbers ? rowNumbers[index] : index + 2,
    ...(metas[index] || {})
  }));
  result.issues = issues;
  return result;
}

function statementRow(billDate, merchantId, currency, balance) {
  return [billDate, merchantId, currency, '', '', balance];
}

function itemsOf(rows, ownerName = 'CITI-GB', fileName = '余额.xlsx') {
  return consolidateBalanceStatementRows(extractBalanceStatementRows({
    mappedRows: mapped(rows), ownerName, fileName
  }));
}

function createStorage(t) {
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-check-'));
  t.after(() => fs.rmSync(storageRoot, { recursive: true, force: true }));
  return storageRoot;
}

function seed(storageRoot, merchantId, currency, billDate, endBalance, generationMethod, templateName = 'CITI-GB') {
  upsertBalanceSeedRecord(storageRoot, {
    templateName, merchantId, currency, billDate, endBalance, generationMethod, overwrite: true
  });
}

test('提取：按映射后的四个字段取值，行号取源行号，日期规整为 YYYY-MM-DD', () => {
  const rows = extractBalanceStatementRows({
    mappedRows: mapped([
      statementRow('2026/11/27', ' 6222 ', 'USD', '1,234.50'),
      statementRow(new Date(2026, 10, 28), '6222', 'USD', 99)
    ], [5, 9]),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx'
  });
  assert.deepEqual(rows.map((row) => [row.rowNumber, row.merchantId, row.currency, row.billDate, row.balance, row.invalidReason]), [
    [5, '6222', 'USD', '2026-11-27', 1234.5, ''],
    [9, '6222', 'USD', '2026-11-28', 99, '']
  ]);
});

test('提取：四个字段全空的行不计入；缺字段的行保留并注明原因', () => {
  const rows = extractBalanceStatementRows({
    mappedRows: mapped([
      statementRow('', '', '', ''),
      statementRow('2026-11-27', '', 'USD', 5),
      statementRow('2026-11-27', '6222', '', 5),
      statementRow('', '6222', 'USD', 5),
      statementRow('2026-11-27', '6222', 'USD', ''),
      statementRow('2026-11-27', '6222', 'USD', '待定'),
      statementRow('2026-11-27', '', '', '')
    ]),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx'
  });
  assert.deepEqual(rows.map((row) => [row.rowNumber, row.invalidReason]), [
    [3, '缺账号'],
    [4, '缺币种'],
    [5, '缺日期'],
    [6, '缺余额'],
    [7, '余额写法无法确认（原文「待定」）'],
    [8, '缺账号、缺币种、缺余额']
  ]);
});

test('余额只认明确的金额写法：括号为负数；科学计数法、带文字、多个小数点等不猜', () => {
  assert.deepEqual(
    ['1,234.50', '-5', '+3.10', '(1,200.50)', '（12）', 0, 1200.5].map(parseStatementBalance),
    [1234.5, -5, 3.1, -1200.5, -12, 0, 1200.5]
  );
  ['1e3', 'USD 5', '5 CR', '1.2.3', '12,34', '(-5)', '', '  ', Number.NaN, Infinity].forEach((value) => {
    assert.equal(parseStatementBalance(value), null, String(value));
  });
});

test('提取：余额按源值解析，不用明细映射清洗后的值（(1,200.50) 不读成正数，1e3 不读成 13）', () => {
  const rows = extractBalanceStatementRows({
    mappedRows: mapped([
      statementRow('2026-11-27', '6222', 'USD', '1200.50'),
      statementRow('2026-11-27', '6223', 'USD', '13'),
      statementRow('2026-11-27', '6224', 'USD', '88')
    ], null, { metas: [{ sourceBalance: '(1,200.50)' }, { sourceBalance: '1e3' }, { sourceBalance: '88' }] }),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx'
  });
  assert.deepEqual(rows.map((row) => [row.merchantId, row.balance, row.invalidReason]), [
    ['6222', -1200.5, ''],
    ['6223', null, '余额写法无法确认（原文「1e3」）'],
    ['6224', 88, '']
  ]);
});

test('提取：日期无效、币种未匹配到唯一币种、长数字无法核对原值的行记为无法校验', () => {
  const rows = extractBalanceStatementRows({
    mappedRows: mapped([
      statementRow('', '6222', 'USD', 1),
      statementRow('2026-11-27', '6223', '未知币种', 2),
      statementRow('2026-11-27', '622200000000000000', 'USD', 3),
      statementRow('2026-11-27', '6225', 'USD', 4)
    ], [4, 5, 6, 7], {
      metas: [{ invalidBillDateText: '02/30/2026' }],
      issues: [
        { type: 'currency-unmapped', rowNumber: 5, rawValue: '未知币种' },
        { type: 'long-number-unverified', rowNumber: 6, cells: [{ sourceField: '账号', digitCount: 18 }] },
        { type: 'summary-row-skipped', rowNumber: 7 }
      ]
    }),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx'
  });
  assert.deepEqual(rows.map((row) => [row.rowNumber, row.billDate, row.invalidReason]), [
    [4, '02/30/2026', '日期无效（原文「02/30/2026」）'],
    [5, '2026-11-27', '币种「未知币种」未在币种映射表中匹配到唯一币种'],
    [6, '2026-11-27', '账号等长数字超出可精确读取的位数，无法确认原值（请把该列设为文本格式后重新导入）'],
    [7, '2026-11-27', '']
  ]);
});

test('合并：同账号、币种、日期余额相同的行合并为一条；不同则各行记为无法校验', () => {
  const items = itemsOf([
    statementRow('2026-11-27', '6222', 'USD', 100),
    statementRow('2026-11-27', '6222', 'USD', '100.00'),
    statementRow('2026-11-27', '6222', 'SGD', 100),
    statementRow('2026-11-28', '6222', 'USD', 1),
    statementRow('2026-11-28', '6222', 'USD', 2)
  ]);
  assert.deepEqual(items.map((item) => [item.currency, item.billDate, item.statementBalance, item.rowNumber, Boolean(item.invalidReason)]), [
    ['USD', '2026-11-27', 100, '2-3', false],
    ['SGD', '2026-11-27', 100, '4', false],
    ['USD', '2026-11-28', 1, '5', true],
    ['USD', '2026-11-28', 2, '6', true]
  ]);
  assert.match(items[2].invalidReason, /余额账单内不一致.*第 5-6 行/);
});

test('合并：只有数值完全相同才合并，差额在校验容差内也算不同（否则补入哪个取决于行的先后）', (t) => {
  const storageRoot = createStorage(t);
  const forward = itemsOf([statementRow('2026-11-27', '6222', 'USD', 100), statementRow('2026-11-27', '6222', 'USD', 100.004)]);
  const backward = itemsOf([statementRow('2026-11-27', '6222', 'USD', 100.004), statementRow('2026-11-27', '6222', 'USD', 100)]);
  [forward, backward].forEach((items) => {
    assert.deepEqual(items.map((item) => Boolean(item.invalidReason)), [true, true]);
    const { results, written } = runBalanceCheck({ items, storageRoot });
    assert.deepEqual(results.map((result) => result.status), [BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.invalid]);
    assert.equal(written.length, 0);
  });
  assert.deepEqual(readBalanceSeedRecords(storageRoot, 'CITI'), []);
});

test('合并：写进同一个余额文件的不同渠道（文件名规整后相同）按同一条记录判断冲突', (t) => {
  const storageRoot = createStorage(t);
  assert.equal(getBalanceSeedFilePath(storageRoot, 'A/B'), getBalanceSeedFilePath(storageRoot, 'A:B'));
  const rows = [
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: 'A/B-AU', fileName: 'a.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 200)]), ownerName: 'A:B-London', fileName: 'b.xlsx' })
  ];
  const { results, written } = runBalanceCheck({ items: consolidateBalanceStatementRows(rows), storageRoot });
  assert.deepEqual(results.map((result) => result.status), [BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.invalid]);
  assert.equal(written.length, 0);
  assert.equal(fs.existsSync(getBalanceSeedFilePath(storageRoot, 'A/B')), false);
});

test('行号：连续行号压成区间；过长时截断并注明总行数，结果表总能写出', () => {
  const many = Array.from({ length: 7100 }, () => statementRow('2026-11-27', '6222', 'USD', 5));
  assert.equal(itemsOf(many)[0].rowNumber, '2-7101');
  const scattered = extractBalanceStatementRows({
    mappedRows: mapped(many, many.map((_row, index) => 2 + index * 2)), ownerName: 'CITI-GB', fileName: '余额.xlsx'
  });
  const [item] = consolidateBalanceStatementRows(scattered);
  assert.ok(item.rowNumber.length < 1100, String(item.rowNumber.length));
  assert.match(item.rowNumber, /…（共 7100 行）$/);
});

test('合并：不同渠道（银行段不同）的同账号同日余额各自成条；多文件时行号带文件名', () => {
  const rows = [
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: 'CITI-GB', fileName: 'a.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 200)]), ownerName: 'DB-LU', fileName: 'b.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: 'CITI-GB', fileName: 'c.xlsx' })
  ];
  const items = consolidateBalanceStatementRows(rows);
  assert.deepEqual(items.map((item) => [item.bankName, item.statementBalance, item.fileName, item.rowNumber]), [
    ['CITI', 100, 'a.xlsx、c.xlsx', 'a.xlsx:2；c.xlsx:2'],
    ['DB', 200, 'b.xlsx', '2']
  ]);
});

test('比对：人工录入、余额账单的记录按原值比对；差额绝对值小于 0.005 为一致，差额原样写出', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-26', 100, '人工录入');
  seed(storageRoot, '6222', 'USD', '2026-11-27', 200, '余额账单');
  seed(storageRoot, '6222', 'USD', '2026-11-28', 300, '人工录入');
  seed(storageRoot, '6222', 'USD', '2026-11-29', 400, '人工录入');
  // 人工录入不扣回附加值：即使有附加值也按原值
  writeBalanceAdjustments(storageRoot, 'CITI', [
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 50, remark: '', templateName: 'CITI-GB' }
  ]);
  const { results, written } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-26', '6222', 'USD', 100.004),
      statementRow('2026-11-27', '6222', 'USD', 200),
      statementRow('2026-11-28', '6222', 'USD', 300.01),
      statementRow('2026-11-29', '6222', 'USD', 400.005)
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, result.seedBalance, result.seedGenerationMethod, result.adjustment, result.difference]), [
    [BALANCE_CHECK_STATUS.matched, 100, '人工录入', null, 0.004],
    [BALANCE_CHECK_STATUS.matched, 200, '余额账单', null, 0],
    [BALANCE_CHECK_STATUS.mismatched, 300, '人工录入', null, 0.01],
    [BALANCE_CHECK_STATUS.mismatched, 400, '人工录入', null, 0.005]
  ]);
  assert.equal(written.length, 0);
});

test('比对：生成的记录（账单里的余额 / 通过发生额计算）先扣回截至该日的余额附加值', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-24', 1500, '账单里的余额');
  seed(storageRoot, '6222', 'USD', '2026-11-26', 1800, '通过发生额计算');
  seed(storageRoot, '6222', 'SGD', '2026-11-26', 70, '账单里的余额');
  writeBalanceAdjustments(storageRoot, 'CITI', [
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 500, remark: '', templateName: 'CITI-GB' },
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-25', adjustmentValue: 300, remark: '', templateName: 'CITI-GB' },
    // 之后才生效的附加值不计入
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-27', adjustmentValue: 9999, remark: '', templateName: 'CITI-GB' }
  ]);
  const { results } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-24', '6222', 'USD', 1000),
      statementRow('2026-11-26', '6222', 'USD', 1000),
      statementRow('2026-11-26', '6222', 'SGD', 70),
      statementRow('2026-11-24', '6222', 'USD', 1000)
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, result.seedBalance, result.seedGenerationMethod, result.adjustment, result.difference]), [
    [BALANCE_CHECK_STATUS.matched, 1500, '明细账单里的余额', 500, 0],
    [BALANCE_CHECK_STATUS.matched, 1800, '通过发生额计算', 800, 0],
    [BALANCE_CHECK_STATUS.matched, 70, '明细账单里的余额', 0, 0]
  ]);
  assert.match(results[0].note, /已含余额附加值 500.*扣回后的 1000/);
  assert.equal(results[2].note, '');
});

// Codex 审查第 8 轮：「通过发生额计算」生成时附加值按分取整逐日叠加，有超过两位小数的附加值时扣回的金额无法还原，不比对；
//   「账单里的余额」按累计额原样叠加，照常扣回
test('比对：附加值有超过两位小数时「通过发生额计算」的记录无法校验，「账单里的余额」照常扣回', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-26', 100.01, '通过发生额计算');
  seed(storageRoot, '6222', 'USD', '2026-11-25', 100.005, '账单里的余额');
  seed(storageRoot, '6222', 'USD', '2026-11-20', 50, '通过发生额计算');
  writeBalanceAdjustments(storageRoot, 'CITI', [
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-21', adjustmentValue: 0.005, remark: '', templateName: 'CITI-GB' }
  ]);
  const { results, written } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-26', '6222', 'USD', 100),
      statementRow('2026-11-25', '6222', 'USD', 100),
      statementRow('2026-11-20', '6222', 'USD', 50)
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, result.seedBalance, result.difference]), [
    [BALANCE_CHECK_STATUS.invalid, 100.01, null],
    [BALANCE_CHECK_STATUS.matched, 100.005, 0],
    // 生效日期之前的记录不受影响
    [BALANCE_CHECK_STATUS.matched, 50, 0]
  ]);
  assert.match(results[0].note, /按分取整逐日叠加.*无法还原实际叠加的金额，不比对/);
  assert.deepEqual(written, []);
});

// release/v3.2.24（Codex 审查第 2 轮 P1 ⚠️ 资金口径）：制作网银账单保留源币种写法（usd），余额账单的币种是映射后的代码（USD）：
//   按大写比较，已有 usd 记录时比对差额、不再补一条 USD；usd、USD 两条并存时按重复记录无法校验
test('币种大小写：已有 usd 记录时按同一键比对、不补入；usd 与 USD 并存时无法校验', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'usd', '2026-11-26', 100, '账单里的余额');
  const first = runBalanceCheck({ items: itemsOf([statementRow('2026-11-26', '6222', 'USD', 110)]), storageRoot });
  assert.deepEqual(first.results.map((result) => [result.status, result.difference]), [[BALANCE_CHECK_STATUS.mismatched, 10]]);
  assert.deepEqual(first.written, []);
  assert.equal(readBalanceSeedRecords(storageRoot, 'CITI').length, 1);

  seed(storageRoot, '6222', 'USD', '2026-11-26', 100, '账单里的余额');
  const second = runBalanceCheck({ items: itemsOf([statementRow('2026-11-26', '6222', 'USD', 100)]), storageRoot });
  assert.deepEqual(second.results.map((result) => result.status), [BALANCE_CHECK_STATUS.invalid]);
  assert.deepEqual(second.written, []);
});

// release/v3.2.24（Codex 审查第 4 轮 ⚠️ 资金口径）：制作网银账单按明细里的币种原文分账户（usd 与 USD 是两个账户）。补入沿用该账号
//   已有记录的写法，生成才能取到补入的余额；已有记录有多种大小写写法时不补入；没有已有记录时写币种代码
test('补入沿用账号已有的币种写法：已有 usd 时补入 usd，生成按 usd 取得到；写法不一时不补入；新账号写币种代码', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'usd', '2026-11-25', 100, '账单里的余额');
  seed(storageRoot, '6223', 'usd', '2026-11-25', 100, '账单里的余额');
  seed(storageRoot, '6223', 'USD', '2026-11-24', 90, '人工录入');
  const { results, written } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-26', '6222', 'USD', 110),
      statementRow('2026-11-26', '6223', 'USD', 110),
      statementRow('2026-11-26', '6224', 'USD', 120)
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => result.status), [BALANCE_CHECK_STATUS.added, BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.added]);
  assert.match(results[1].note || results[1].invalidReason, /多种大小写写法（(?:usd \/ USD|USD \/ usd)）/);
  assert.deepEqual(written.map((record) => [record.merchantId, record.currency]), [['6222', 'usd'], ['6224', 'USD']]);
  const previous = findPreviousBalanceSeed(storageRoot, { bankName: 'CITI', merchantId: '6222', currency: 'usd', beforeBillDate: '2026-11-27' });
  assert.deepEqual([previous.billDate, previous.endBalance, previous.generationMethod], ['2026-11-26', 110, '余额账单']);
});

// release/v3.2.24（Codex 审查第 5 轮 P1 ⚠️ 资金口径）：同账号同日 usd、USD 两条是制作网银账单的两个账户，不提示删除其中一条；
//   真正的重复（写法相同）仍提示删掉多余的一条
test('同账号同日币种写法不同的两条记录：记为无法校验，不提示删除；写法相同的重复记录照旧提示', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'usd', '2026-11-26', 100, '账单里的余额');
  seed(storageRoot, '6222', 'USD', '2026-11-26', 120, '人工录入');
  const { results, written } = runBalanceCheck({ items: itemsOf([statementRow('2026-11-26', '6222', 'USD', 100)]), storageRoot });
  assert.equal(results[0].status, BALANCE_CHECK_STATUS.invalid);
  assert.match(results[0].invalidReason, /币种写法不同的记录（(?:usd \/ USD|USD \/ usd)）/);
  assert.doesNotMatch(results[0].invalidReason, /删掉/);
  assert.deepEqual(written, []);
  const sameSpelling = runBalanceCheck({
    items: itemsOf([statementRow('2026-11-26', '6223', 'USD', 1)]),
    storageRoot,
    readSeeds: () => [
      { merchantId: '6223', currency: 'USD', billDate: '2026-11-26', endBalance: 1, generationMethod: '人工录入' },
      { merchantId: '6223', currency: 'USD', billDate: '2026-11-26', endBalance: 2, generationMethod: '人工录入' }
    ]
  });
  assert.match(sameSpelling.results[0].invalidReason, /删掉多余的一条/);
});

// release/v3.2.24（Codex 审查第 5 轮 P2/P3）：比对之后、写入之前别处写入了该账号的 usd 记录：写入按重读到的写法；结果说明写明实际写法；
//   重读时该账号已有多种写法则不补入
test('补入按写入前重读到的币种写法：比对后出现 usd 时写 usd 并在说明里写明；出现多种写法时不补入', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'usd', '2026-11-25', 100, '账单里的余额');
  seed(storageRoot, '6223', 'usd', '2026-11-25', 100, '账单里的余额');
  seed(storageRoot, '6223', 'USD', '2026-11-24', 90, '人工录入');
  const { results, written } = runBalanceCheck({
    items: itemsOf([statementRow('2026-11-26', '6222', 'USD', 110), statementRow('2026-11-26', '6223', 'USD', 110)]),
    storageRoot,
    readSeeds: () => []
  });
  assert.deepEqual(results.map((result) => result.status), [BALANCE_CHECK_STATUS.added, BALANCE_CHECK_STATUS.invalid]);
  assert.match(results[0].note, /币种按余额管理中该账号已有的写法「usd」写入/);
  assert.match(results[1].invalidReason, /多种大小写写法/);
  assert.deepEqual(written.map((record) => [record.merchantId, record.currency]), [['6222', 'usd']]);
  const previous = findPreviousBalanceSeed(storageRoot, { bankName: 'CITI', merchantId: '6222', currency: 'usd', beforeBillDate: '2026-11-27' });
  assert.deepEqual([previous.billDate, previous.endBalance], ['2026-11-26', 110]);
});

// release/v3.2.24（Codex 审查第 6 轮 P2 ⚠️ 资金口径）：初读时该账号只有 usd，写入前重读时这条已被删掉：写余额账单的代码 USD，
//   不沿用初读时的写法
test('补入写法只按写入前重读：初读有 usd、写入前已删掉时写 USD', (t) => {
  const storageRoot = createStorage(t);
  const { results, written } = runBalanceCheck({
    items: itemsOf([statementRow('2026-11-26', '6222', 'USD', 110)]),
    storageRoot,
    readSeeds: () => [{ merchantId: '6222', currency: 'usd', billDate: '2026-11-25', endBalance: 100, generationMethod: '账单里的余额' }]
  });
  assert.equal(results[0].status, BALANCE_CHECK_STATUS.added);
  assert.deepEqual(written.map((record) => record.currency), ['USD']);
  assert.doesNotMatch(results[0].note, /已有的写法/);
});

// release/v3.2.24（Codex 审查第 7 轮 P2 ⚠️ 资金口径）：初读时该账号有 usd、USD 两种写法，写入前已被整理成一种：按写入前重读的文件补入，
//   不因初读的冲突漏补
test('币种写法冲突按写入前重读判定：初读有 usd、USD，写入前只剩 usd 时补入 usd', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6223', 'usd', '2026-11-25', 100, '账单里的余额');
  const { results, written } = runBalanceCheck({
    items: itemsOf([statementRow('2026-11-26', '6223', 'USD', 110)]),
    storageRoot,
    readSeeds: () => [
      { merchantId: '6223', currency: 'usd', billDate: '2026-11-25', endBalance: 100, generationMethod: '账单里的余额' },
      { merchantId: '6223', currency: 'USD', billDate: '2026-11-24', endBalance: 90, generationMethod: '人工录入' }
    ]
  });
  assert.deepEqual(results.map((result) => result.status), [BALANCE_CHECK_STATUS.added]);
  assert.deepEqual(written.map((record) => [record.merchantId, record.currency, record.billDate]), [['6223', 'usd', '2026-11-26']]);
});

// release/v3.2.24（Codex 审查第 7 轮 P2 ⚠️ 资金口径）：余额文件里日期写成 2026/11/28 的记录按原文查不到同一天：不按缺失再补一条，
//   也不按它比对（制作网银账单取不到这条记录），提示改正日期；其他日期、能确定不是同一天的照常
test('余额文件日期写法不规范：同一天的不再补入也不比对，提示改正；无法识别的不补入；其他日期照常', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026/11/28', 120, '人工录入');
  seed(storageRoot, '6223', 'USD', '28/11/2026', 120, '人工录入');
  seed(storageRoot, '6224', 'USD', '2026/11/28', 120, '人工录入');
  seed(storageRoot, '6224', 'USD', '2026-11-28', 120, '人工录入');
  const { results, written } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-28', '6222', 'USD', 125),
      statementRow('2026-11-29', '6222', 'USD', 130),
      statementRow('2026-11-28', '6223', 'USD', 125),
      statementRow('2026-11-28', '6224', 'USD', 120)
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => result.status), [
    BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.added, BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.invalid
  ]);
  assert.match(results[0].invalidReason, /日期写成了「2026\/11\/28」.*把日期改成「2026-11-28」/);
  assert.match(results[2].invalidReason, /日期无法识别的记录（「28\/11\/2026」）/);
  assert.match(results[3].invalidReason, /另有日期写成「2026\/11\/28」的记录，与日期按标准写法的记录重复/);
  assert.deepEqual(written.map((record) => [record.merchantId, record.billDate]), [['6222', '2026-11-29']]);
});

test('只补缺失：余额管理没有的记录补入为「余额账单」，已有记录不改；重复运行不重复写入', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-26', 100, '账单里的余额');
  const before = readBalanceSeedRecords(storageRoot, 'CITI').find((record) => record.billDate === '2026-11-26');
  const rows = [
    statementRow('2026-11-26', '6222', 'USD', 999),
    statementRow('2026-11-27', '6222', 'USD', 250.5),
    statementRow('2026-11-27', '6222', '', 1)
  ];

  const first = runBalanceCheck({ items: itemsOf(rows), storageRoot });
  assert.deepEqual(first.results.map((result) => result.status), [
    BALANCE_CHECK_STATUS.mismatched, BALANCE_CHECK_STATUS.added, BALANCE_CHECK_STATUS.invalid
  ]);
  assert.equal(first.results[0].difference, 899);
  assert.deepEqual(first.written.map((record) => [record.merchantId, record.currency, record.billDate, record.endBalance, record.generationMethod, record.templateName, record.ownerName]), [
    ['6222', 'USD', '2026-11-27', 250.5, '余额账单', 'CITI-GB', 'CITI-GB']
  ]);
  const stored = readBalanceSeedRecords(storageRoot, 'CITI');
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.find((record) => record.billDate === '2026-11-26'), before);
  const added = stored.find((record) => record.billDate === '2026-11-27');
  assert.deepEqual([added.endBalance, added.generationMethod, added.templateName], [250.5, '余额账单', 'CITI-GB']);

  const second = runBalanceCheck({ items: itemsOf(rows), storageRoot });
  assert.deepEqual(second.results.map((result) => result.status), [
    BALANCE_CHECK_STATUS.mismatched, BALANCE_CHECK_STATUS.matched, BALANCE_CHECK_STATUS.invalid
  ]);
  assert.equal(second.written.length, 0);
  assert.deepEqual(readBalanceSeedRecords(storageRoot, 'CITI'), stored);
});

test('写入时发现记录已存在（读取之后被别处写入）：不覆盖，按现有记录比对', (t) => {
  const storageRoot = createStorage(t);
  let raced = false;
  const { results, written } = runBalanceCheck({
    items: itemsOf([statementRow('2026-11-27', '6222', 'USD', 250.5)]),
    storageRoot,
    readSeeds: (root, bankName) => {
      const records = readBalanceSeedRecordsStrict(root, bankName);
      if (!raced) {
        raced = true;
        seed(storageRoot, '6222', 'USD', '2026-11-27', 300, '人工录入');
      }
      return records;
    }
  });
  assert.deepEqual([results[0].status, results[0].seedBalance, results[0].seedGenerationMethod, results[0].difference], [
    BALANCE_CHECK_STATUS.mismatched, 300, '人工录入', -49.5
  ]);
  assert.equal(written.length, 0);
  const stored = readBalanceSeedRecords(storageRoot, 'CITI');
  assert.deepEqual(stored.map((record) => [record.endBalance, record.generationMethod]), [[300, '人工录入']]);
});

test('读取阶段失败（余额文件、附加值文件读不了）：此时还没有任何写入', (t) => {
  const storageRoot = createStorage(t);
  const rows = [
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: 'CITI-GB', fileName: 'a.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 200)]), ownerName: 'DB-LU', fileName: 'b.xlsx' })
  ];
  const readSeeds = (root, bankName) => {
    if (bankName === 'DB') throw new Error('余额文件损坏');
    return readBalanceSeedRecordsStrict(root, bankName);
  };
  assert.throws(() => runBalanceCheck({ items: consolidateBalanceStatementRows(rows), storageRoot, readSeeds }), (error) => {
    assert.equal(error.message, '余额文件损坏');
    return true;
  });
  assert.deepEqual(readBalanceSeedRecords(storageRoot, 'CITI'), []);

  // 附加值文件损坏：不能按“没有附加值”给出一致 / 不一致
  seed(storageRoot, '6222', 'USD', '2026-11-27', 110, '账单里的余额');
  fs.mkdirSync(path.dirname(getBalanceAdjustmentFilePath(storageRoot, 'CITI')), { recursive: true });
  fs.writeFileSync(getBalanceAdjustmentFilePath(storageRoot, 'CITI'), '{ 损坏', 'utf8');
  assert.throws(
    () => runBalanceCheck({ items: consolidateBalanceStatementRows(rows.slice(0, 1)), storageRoot }),
    (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE'
  );
  fs.writeFileSync(getBalanceAdjustmentFilePath(storageRoot, 'CITI'), JSON.stringify([{ merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01' }]), 'utf8');
  assert.throws(
    () => runBalanceCheck({ items: consolidateBalanceStatementRows(rows.slice(0, 1)), storageRoot }),
    (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE'
  );
});

test('余额文件里有读不出来的记录：不补入、不重写，原文件一字不动', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-26', 100, '人工录入');
  const filePath = getBalanceSeedFilePath(storageRoot, 'CITI');
  const damaged = JSON.stringify([
    ...JSON.parse(fs.readFileSync(filePath, 'utf8')),
    { merchantId: '6999', currency: 'USD', billDate: '2026-11-20', endBalance: '待核实', templateName: 'CITI-GB' }
  ]);
  fs.writeFileSync(filePath, damaged, 'utf8');
  assert.throws(
    () => runBalanceCheck({ items: itemsOf([statementRow('2026-11-27', '6333', 'USD', 5)]), storageRoot }),
    (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /无法识别的记录：1 条/.test(error.detailLines.join('\n'))
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), damaged);

  fs.writeFileSync(filePath, '{"不是":"数组"}', 'utf8');
  assert.throws(
    () => runBalanceCheck({ items: itemsOf([statementRow('2026-11-27', '6333', 'USD', 5)]), storageRoot }),
    (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE'
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), '{"不是":"数组"}');
});

test('补入按余额文件一次读、一次写；某个文件写入失败时已写完的文件不回滚，随错误带出供留痕', (t) => {
  const storageRoot = createStorage(t);
  const rows = [
    ...extractBalanceStatementRows({
      mappedRows: mapped(Array.from({ length: 50 }, (_value, index) => statementRow('2026-11-27', `6${index}`, 'USD', index))),
      ownerName: 'CITI-GB',
      fileName: 'a.xlsx'
    }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 200)]), ownerName: 'DB-LU', fileName: 'b.xlsx' })
  ];
  const calls = [];
  let failing = true;
  const appendMissingSeeds = (root, bankName, records, options) => {
    calls.push([bankName, records.length]);
    if (failing && bankName === 'DB') throw new Error('磁盘已满');
    return appendMissingBalanceSeedRecords(root, bankName, records, options);
  };
  assert.throws(() => runBalanceCheck({ items: consolidateBalanceStatementRows(rows), storageRoot, appendMissingSeeds }), (error) => {
    assert.equal(error.message, '磁盘已满');
    assert.equal(error.balanceCheckWritten.length, 50);
    assert.deepEqual(error.balanceCheckWritten[0].ownerName, 'CITI-GB');
    return true;
  });
  assert.deepEqual(calls, [['CITI', 50], ['DB', 1]]);
  assert.equal(readBalanceSeedRecords(storageRoot, 'CITI').length, 50);
  failing = false;
  calls.length = 0;
  const retry = runBalanceCheck({ items: consolidateBalanceStatementRows(rows), storageRoot, appendMissingSeeds });
  assert.deepEqual(calls, [['DB', 1]]);
  assert.equal(retry.results.filter((result) => result.status === BALANCE_CHECK_STATUS.matched).length, 50);
  assert.deepEqual(retry.written.map((record) => record.ownerName), ['DB-LU']);
});

test('无法校验的行不比对、不写入；余额账单内不一致的账号日期不补入', (t) => {
  const storageRoot = createStorage(t);
  const { results, written } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-28', '6222', 'USD', 1),
      statementRow('2026-11-28', '6222', 'USD', 2),
      statementRow('不是日期', '6222', 'USD', 3)
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => result.status), [
    BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.invalid
  ]);
  assert.equal(written.length, 0);
  assert.deepEqual(readBalanceSeedRecords(storageRoot, 'CITI'), []);
});

test('各渠道读写各自的余额文件', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-27', 100, '人工录入', 'DB-LU');
  const rows = [
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: 'CITI-GB', fileName: 'a.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: 'DB-LU', fileName: 'b.xlsx' })
  ];
  const { results } = runBalanceCheck({ items: consolidateBalanceStatementRows(rows), storageRoot });
  assert.deepEqual(results.map((result) => [result.ownerName, result.status]), [
    ['CITI-GB', BALANCE_CHECK_STATUS.added],
    ['DB-LU', BALANCE_CHECK_STATUS.matched]
  ]);
  assert.equal(readBalanceSeedRecords(storageRoot, 'CITI').length, 1);
  assert.equal(readBalanceSeedRecords(storageRoot, 'DB').length, 1);
});

test('汇总与结果表：列顺序固定，金额为数值，缺省值为空', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-26', 100, '人工录入');
  const { results } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-26', '6222', 'USD', 100.5),
      statementRow('2026-11-27', '6222', 'USD', 7),
      statementRow('2026-11-27', '', 'USD', 7)
    ]),
    storageRoot
  });
  const summary = summarizeBalanceCheckResults(results);
  assert.deepEqual(summary, { total: 3, matched: 0, mismatched: 1, added: 1, invalid: 1 });
  assert.equal(formatBalanceCheckSummary(summary), '共 3 条：一致 0，不一致 1，缺失已补入 1，无法校验 1');
  const sheet = buildBalanceCheckSheetRows(results);
  assert.deepEqual(sheet[0], BALANCE_CHECK_RESULT_HEADERS);
  assert.deepEqual(sheet[1], ['CITI-GB', '6222', 'USD', '2026-11-26', 100.5, 100, '人工录入', '', 0.5, '不一致', '', '余额.xlsx', '2']);
  assert.deepEqual(sheet[2].slice(4, 10), [7, '', '', '', '', '余额管理缺失，已补入']);
  assert.deepEqual([sheet[3][1], sheet[3][9], sheet[3][10]], ['', '无法校验', '缺账号']);
});

// ===== Codex 审查第 2 轮 =====

test('币种须是币种映射表里的代码：只由字母组成的写法不放行，小写统一成表里的代码', () => {
  const rows = extractBalanceStatementRows({
    mappedRows: mapped([
      statementRow('2026-11-27', '6222', 'ZZZ', 1),
      statementRow('2026-11-27', '6223', 'US Dollars', 2),
      statementRow('2026-11-27', '6224', 'usd', 3),
      statementRow('2026-11-27', '6225', 'HKD', 4)
    ]),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx',
    currencyCodes: ['USD', 'hkd', '']
  });
  assert.deepEqual(rows.map((row) => [row.currency, row.invalidReason]), [
    ['ZZZ', '币种「ZZZ」不是币种映射表里的币种代码'],
    ['US Dollars', '币种「US Dollars」不是币种映射表里的币种代码'],
    ['USD', ''],
    ['HKD', '']
  ]);
  // 币种映射表为空时一律不放行；不传币种代码（直接传入映射结果的调用）不做这项校验
  assert.match(extractBalanceStatementRows({
    mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 1)]), ownerName: 'CITI-GB', fileName: 'a.xlsx', currencyCodes: []
  })[0].invalidReason, /不是币种映射表里的币种代码/);
  assert.equal(itemsOf([statementRow('2026-11-27', '6222', 'usd', 1)])[0].currency, 'usd');
});

test('余额数值存不下全部位数时不取：不把两个不同的余额当成同一个', (t) => {
  assert.equal(parseStatementBalance('100000000000000.01'), null);
  assert.equal(parseStatementBalance('100000000000000.02'), 100000000000000.02);
  assert.equal(parseStatementBalance('9007199254740993'), null);
  assert.equal(parseStatementBalance('9'.repeat(400)), null);
  assert.equal(parseStatementBalance('001,234.50'), 1234.5);
  assert.equal(parseStatementBalance('-0.10'), -0.1);
  assert.equal(parseStatementBalance('0.00'), 0);
  const storageRoot = createStorage(t);
  const items = itemsOf([
    statementRow('2026-11-27', '6222', 'USD', '100000000000000.01'),
    statementRow('2026-11-27', '6222', 'USD', '100000000000000.02')
  ]);
  assert.deepEqual(items.map((item) => item.invalidReason), [
    '余额超出可精确保存的位数（原文「100000000000000.01」）',
    '余额账单内同一账号、币种、日期另有无法确认的行（第 2 行），无法确定以哪个余额为准'
  ]);
  const { written } = runBalanceCheck({ items, storageRoot });
  assert.equal(written.length, 0);
});

test('源单元格无法确认的字段记为无法校验：不当成没填，也不取兜底值', () => {
  const rows = extractBalanceStatementRows({
    // 币种列读成空、账户映射给了兜底币种 HKD；但读取层标明该单元格是 Excel 错误值
    mappedRows: mapped([
      statementRow('2026-11-27', '6222', 'HKD', 1),
      statementRow('2026-11-27', '', 'USD', 2),
      statementRow('', '', '', '')
    ], null, {
      metas: [
        { unreadableFields: [{ field: 'Currency', reason: '单元格是 Excel 错误值（#N/A）' }] },
        { unreadableFields: [{ field: 'MerchantId', reason: '单元格含无法识别的字符（编码有损）' }, { field: 'Other', reason: '忽略' }] },
        { unreadableFields: [{ field: 'Balance', reason: '单元格是没有计算结果的公式' }] }
      ]
    }),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx',
    currencyCodes: ['USD', 'HKD']
  });
  assert.deepEqual(rows.map((row) => row.invalidReason), [
    '币种无法确认：单元格是 Excel 错误值（#N/A）',
    '账号无法确认：单元格含无法识别的字符（编码有损）',
    // 四个字段读出来都为空、但有单元格无法确认的行不当成空行略过
    '余额无法确认：单元格是没有计算结果的公式、缺账号、缺币种、缺日期'
  ]);
});

test('按币种取大账号：币种没有维护大账号的行记为无法校验并说明原因', () => {
  const rows = extractBalanceStatementRows({
    mappedRows: mapped([statementRow('2026-11-27', 'M050', 'USD', 1), statementRow('2026-11-27', '', 'EUR', 2)], null, {
      issues: [{ type: 'currency-big-account-unmapped', rowNumber: 3, rawValue: 'EUR' }]
    }),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx',
    currencyCodes: ['USD', 'EUR']
  });
  assert.deepEqual(rows.map((row) => row.invalidReason), ['', '币种「EUR」未在模板【映射管理】中维护对应的大账号']);
});

// v3.2.38「需要币种映射」
test('币种写法没有配置：记为无法校验，原因指向【映射设置】；账号由币种决定时不另写缺账号，也不去找所属地区', () => {
  const owners = [];
  const rows = extractBalanceStatementRows({
    mappedRows: mapped([
      statementRow('2026-11-27', 'M050', 'USD', 1), statementRow('2026-11-27', 'M050', 'CA', 2), statementRow('2026-11-27', '', 'CA', 3)
    ], null, {
      issues: [3, 4].map((rowNumber) => ({ type: 'currency-value-unmapped', rowNumber, rawValue: 'CA' }))
    }),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx',
    currencyCodes: ['USD', 'EUR'],
    resolveOwner: (merchantId, currency) => { owners.push([merchantId, currency]); return { ownerName: 'CITI-GB' }; }
  });
  const reason = '币种「CA」没有在模板「需要币种映射」的【映射设置】中配置，也不是币种代码';
  assert.deepEqual(rows.map((row) => row.invalidReason), ['', reason, reason]);
  assert.deepEqual(owners, [['M050', 'USD']]);
});

test('余额文件名只有大小写不同的两个渠道在同一批里：都记为无法校验，不写进任何一个文件', (t) => {
  const storageRoot = createStorage(t);
  const rows = [
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 1)]), ownerName: 'Bank-AU', fileName: 'a.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6223', 'USD', 2)]), ownerName: 'BANK-London', fileName: 'b.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6224', 'USD', 3)]), ownerName: 'CITI-GB', fileName: 'c.xlsx' })
  ];
  const calls = [];
  const { results, written } = runBalanceCheck({
    items: consolidateBalanceStatementRows(rows),
    storageRoot,
    appendMissingSeeds: (root, bankName, incoming, options) => {
      calls.push(bankName);
      return appendMissingBalanceSeedRecords(root, bankName, incoming, options);
    }
  });
  assert.deepEqual(results.map((result) => result.status), [
    BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.added
  ]);
  assert.match(results[0].note, /渠道「Bank-AU」「BANK-London」的余额文件名只有大小写或字符写法不同（Bank\.json、BANK\.json）.*请按渠道分开导入校验/);
  assert.deepEqual([calls, written.length], [['CITI'], 1]);
  // 分开导入：各按自己的文件名读写
  const separate = runBalanceCheck({ items: consolidateBalanceStatementRows(rows.slice(1, 2)), storageRoot, appendMissingSeeds: (root, bankName, incoming, options) => {
    calls.push(bankName);
    return appendMissingBalanceSeedRecords(root, bankName, incoming, options);
  } });
  assert.deepEqual([separate.results[0].status, calls], [BALANCE_CHECK_STATUS.added, ['CITI', 'BANK']]);
  // 直接传入未经合并的条目时同样不串写
  const direct = runBalanceCheck({
    items: [
      { ownerName: 'Bank-AU', bankName: 'Bank', merchantId: '1', currency: 'USD', billDate: '2026-11-28', statementBalance: 1 },
      { ownerName: 'BANK-London', bankName: 'BANK', merchantId: '2', currency: 'USD', billDate: '2026-11-28', statementBalance: 2 }
    ],
    storageRoot,
    readSeeds: () => [],
    readAdjustments: () => [],
    appendMissingSeeds: (_root, bankName, incoming) => {
      calls.push(`direct:${bankName}:${incoming.length}`);
      return { written: incoming.map((item) => ({ incoming: item, record: { ...item } })), existing: [] };
    }
  });
  assert.deepEqual(direct.results.map((result) => result.status), [BALANCE_CHECK_STATUS.added, BALANCE_CHECK_STATUS.invalid]);
  assert.equal(calls.at(-1), 'direct:Bank:1');
});

test('余额文件里同一账号、币种、日期有多条记录：记为无法校验，结果不随文件里的先后顺序改变', (t) => {
  for (const balances of [[100, 200], [200, 100]]) {
    const storageRoot = createStorage(t);
    const filePath = getBalanceSeedFilePath(storageRoot, 'CITI');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(balances.map((endBalance) => ({
      merchantId: '6222', currency: 'USD', billDate: '2026-11-27', endBalance, templateName: 'CITI-GB', 生成方式: '人工录入'
    }))), 'utf8');
    const before = fs.readFileSync(filePath, 'utf8');
    const { results, written } = runBalanceCheck({
      items: itemsOf([statementRow('2026-11-27', '6222', 'USD', 100), statementRow('2026-11-28', '6222', 'USD', 5)]),
      storageRoot
    });
    assert.deepEqual(results.map((result) => result.status), [BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.added]);
    assert.match(results[0].note, /余额管理中该账号、币种、日期有 2 条记录/);
    assert.equal(written.length, 1);
    assert.notEqual(fs.readFileSync(filePath, 'utf8'), before);
    assert.equal(readBalanceSeedRecords(storageRoot, 'CITI').filter((record) => record.billDate === '2026-11-27').length, 2);
  }
});

test('结果表：异常单元格的超长原文截断后写出，一条异常不让整份结果导不出来', () => {
  const longText = `X${'9'.repeat(32766)}`;
  const items = consolidateBalanceStatementRows(extractBalanceStatementRows({
    mappedRows: mapped([
      statementRow('2026-11-27', '6222', 'USD', longText),
      statementRow(longText, '6223', longText, 1),
      statementRow('2026-11-27', '6224', 'USD', 2)
    ]),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx',
    currencyCodes: ['USD']
  }));
  const results = runBalanceCheck({ items, storageRoot: '/不会读写', readSeeds: () => [], readAdjustments: () => [], appendMissingSeeds: (_root, _bank, incoming) => ({
    written: incoming.map((item) => ({ incoming: item, record: { ...item } })), existing: []
  }) }).results;
  assert.match(results[0].note, /^余额写法无法确认（原文「X9{79}…（共 32767 个字符）」）$/);
  const sheet = buildBalanceCheckSheetRows(results);
  sheet.forEach((row) => row.forEach((value) => assert.ok(typeof value !== 'string' || value.length < 2100)));
  assert.match(sheet[1][4], /…（已截断，共 32767 个字符）$/);
  assert.equal(sheet[3][9], BALANCE_CHECK_STATUS.added);
});

// ===== Codex 审查第 3 轮 =====

test('余额精度按十进制写法核对：很小的数不按指数写法误判；单元格数值超过 15 位有效数字不取', () => {
  assert.equal(parseStatementBalance('0.00000011920928955078125'), 0.00000011920928955078125);
  assert.equal(parseStatementBalance('+12.50'), 12.5);
  // 单元格是数字：Excel 只保存 15 位有效数字，更多位数（工作表里写的 100000000000000.01 读出来是 …00.02）无法确认原值
  assert.equal(parseStatementBalance(100000000000000.02), null);
  assert.equal(parseStatementBalance(123456789012345), 123456789012345);
  assert.equal(parseStatementBalance(-1234.56), -1234.56);
});

test('差额按十进制精确计算后再判断容差：不受二进制浮点误差影响', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-26', 1, '人工录入');
  seed(storageRoot, '6222', 'USD', '2026-11-27', 100000000000000.02, '人工录入');
  seed(storageRoot, '6222', 'USD', '2026-11-28', 1000.1, '账单里的余额');
  writeBalanceAdjustments(storageRoot, 'CITI', [
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 0.2, remark: '', templateName: 'CITI-GB' }
  ]);
  const { results } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-26', '6222', 'USD', '1.0049999999999'),
      statementRow('2026-11-27', '6222', 'USD', '100000000000000.03'),
      statementRow('2026-11-28', '6222', 'USD', '999.9')
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, result.difference]), [
    [BALANCE_CHECK_STATUS.matched, 0.0049999999999],
    [BALANCE_CHECK_STATUS.mismatched, 0.01],
    [BALANCE_CHECK_STATUS.matched, 0]
  ]);
  assert.match(results[2].note, /扣回后的 999\.9 比对$/);
});

test('生成的记录按其归属渠道的余额附加值扣回：余额文件相同、附加值文件不同的渠道不混用', (t) => {
  const storageRoot = createStorage(t);
  // 「Bank - UK」「Bank-US」写进同一个余额文件，余额附加值文件却不同（Bank-.json / Bank.json）
  assert.equal(getBalanceSeedFilePath(storageRoot, 'Bank '), getBalanceSeedFilePath(storageRoot, 'Bank'));
  assert.notEqual(getBalanceAdjustmentFilePath(storageRoot, 'Bank '), getBalanceAdjustmentFilePath(storageRoot, 'Bank'));
  seed(storageRoot, '6222', 'USD', '2026-11-26', 120, '账单里的余额', 'Bank - UK');
  seed(storageRoot, '6222', 'USD', '2026-11-27', 130, '账单里的余额', 'Bank-US');
  writeBalanceAdjustments(storageRoot, 'Bank ', [
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 20, remark: '', templateName: 'Bank - UK' }
  ]);
  writeBalanceAdjustments(storageRoot, 'Bank', [
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 30, remark: '', templateName: 'Bank-US' }
  ]);
  const { results } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-26', '6222', 'USD', 100),
      statementRow('2026-11-27', '6222', 'USD', 100)
    ], 'Bank-US'),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, result.adjustment, result.difference]), [
    [BALANCE_CHECK_STATUS.matched, 20, 0],
    [BALANCE_CHECK_STATUS.matched, 30, 0]
  ]);
  assert.match(results[0].note, /按该记录归属「Bank - UK」的余额附加值/);
  assert.doesNotMatch(results[1].note, /归属/);
});

test('截断不拆开占两个 UTF-16 码元的字符（emoji 等），截断后的文本写得进 Excel', () => {
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const [item] = consolidateBalanceStatementRows(extractBalanceStatementRows({
    mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', `${'X'.repeat(79)}😀${'Y'.repeat(10)}`)]),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx'
  }));
  assert.doesNotMatch(item.invalidReason, loneSurrogate);
  assert.match(item.invalidReason, /X{79}…（共 91 个字符）/);
  const sheet = buildBalanceCheckSheetRows([{ note: `${'a'.repeat(1999)}😀${'b'.repeat(100)}`, status: BALANCE_CHECK_STATUS.invalid }]);
  assert.doesNotMatch(sheet[1][10], loneSurrogate);
  assert.ok(sheet[1][10].startsWith(`${'a'.repeat(1999)}…（已截断`));
});

test('余额已写入、补入前备份没能删除：照常报告写入的记录，并带出留下的备份', () => {
  const items = itemsOf([statementRow('2026-11-27', '6222', 'USD', 1)]);
  const { results, written, backupLeftPaths } = runBalanceCheck({
    items,
    storageRoot: '/不会读写',
    readSeeds: () => [],
    readAdjustments: () => [],
    appendMissingSeeds: (_root, _bank, incoming) => ({
      written: incoming.map((item) => ({ incoming: item, record: { ...item } })), existing: [], backupLeftPath: '/余额/CITI.json.补入前备份'
    })
  });
  assert.equal(results[0].status, BALANCE_CHECK_STATUS.added);
  assert.equal(written.length, 1);
  assert.deepEqual(backupLeftPaths, ['/余额/CITI.json.补入前备份']);
});

// 第 4 轮审查：补入前重读到的文件里同键有多条（读取比对之后被换成含重复记录的版本），与初读时一样按重复记录处理
test('补入时重读到同键多条记录：记为无法校验，不按其中一条判为一致', () => {
  const items = itemsOf([statementRow('2026-11-27', '6222', 'USD', 1)]);
  const { results, written } = runBalanceCheck({
    items,
    storageRoot: '/不会读写',
    readSeeds: () => [],
    readAdjustments: () => [],
    appendMissingSeeds: (_root, _bank, incoming) => ({
      written: [],
      existing: incoming.map((item) => ({
        incoming: item, record: { ...item, endBalance: 1, generationMethod: '人工录入' }, recordCount: 2
      })),
      backupLeftPath: ''
    })
  });
  assert.equal(written.length, 0);
  assert.equal(results[0].status, BALANCE_CHECK_STATUS.invalid);
  assert.match(results[0].note, /有 2 条记录，无法确定按哪一条比对/);
});

// 第 4 轮审查：精确差额不能无损写成 Excel 数值时按十进制文本写出，不写舍入后的数
test('差额超出数值可精确保存的位数：结果与结果表里是精确的十进制文本', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-27', 0.01, '人工录入');
  seed(storageRoot, '6222', 'USD', '2026-11-28', 0.01, '人工录入');
  const { results } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-27', '6222', 'USD', '1000000000000000'),
      statementRow('2026-11-28', '6222', 'USD', '1.5')
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, result.difference]), [
    [BALANCE_CHECK_STATUS.mismatched, '999999999999999.99'],
    [BALANCE_CHECK_STATUS.mismatched, 1.49]
  ]);
  assert.equal(buildBalanceCheckSheetRows(results)[1][8], '999999999999999.99');
});

// 第 5 轮审查：结果表与说明里的精度、写不进 Excel 的字符、单表行数上限
test('结果表：超过 15 位有效数字的余额写精确文本；说明写精确的可比余额；写不进 Excel 的字符转成 [U+FFFF]', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-27', 9007199254740990, '人工录入');
  seed(storageRoot, '6222', 'USD', '2026-11-28', 1000000000000000, '账单里的余额');
  writeBalanceAdjustments(storageRoot, 'CITI', [
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 0.01, remark: '', templateName: 'CITI-GB' }
  ]);
  const { results } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-27', '6222', 'USD', '9007199254740991'),
      statementRow('2026-11-28', '6222', 'USD', '1000000000000000')
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, result.difference]), [
    [BALANCE_CHECK_STATUS.mismatched, 1],
    [BALANCE_CHECK_STATUS.mismatched, 0.01]
  ]);
  assert.match(results[1].note, /按扣回后的 999999999999999\.99 比对$/);
  const sheet = buildBalanceCheckSheetRows([...results, { merchantId: 'A\uFFFFB', note: '原文「X\uD800Y」', status: BALANCE_CHECK_STATUS.invalid }]);
  // 9007199254740990 只有 15 位有效数字，Excel 能精确保存，照常写数值
  assert.deepEqual([sheet[1][4], sheet[1][5]], ['9007199254740991', 9007199254740990]);
  assert.deepEqual([sheet[3][1], sheet[3][10]], ['A[U+FFFF]B', '原文「X[U+D800]Y」']);
});

test('合并后的条数超过结果工作表的行数上限：读取与补入之前拒绝', () => {
  const items = { length: BALANCE_CHECK_RESULT_ROW_LIMIT + 1 };
  let touched = false;
  assert.throws(() => runBalanceCheck({
    items: Object.assign(new Array(BALANCE_CHECK_RESULT_ROW_LIMIT + 1), items),
    storageRoot: '/不会读写',
    readSeeds: () => { touched = true; return []; },
    readAdjustments: () => { touched = true; return []; },
    appendMissingSeeds: () => { touched = true; return { written: [], existing: [] }; }
  }), (error) => error.code === 'BALANCE_CHECK_TOO_MANY_ROWS' && /请分批导入/.test(error.message));
  assert.equal(touched, false);
});

// Codex 审查第 6 轮：币种（或账号、日期）本身无法确认的行，显示的可能是兜底币种，不知道属于哪一个键，不挡住同键的有效余额；
//   只有余额读不出来、键已确认的行仍挡住同键的行
test('合并：键无法确认的无法校验行不挡同账号同日的有效余额；余额读不出来的行照常挡住', () => {
  const extract = (metas) => extractBalanceStatementRows({
    mappedRows: mapped([
      statementRow('2026-11-27', '6222', 'USD', 1),
      statementRow('2026-11-27', '6222', 'USD', 2)
    ], null, { metas }),
    ownerName: 'CITI-GB',
    fileName: '余额.xlsx',
    currencyCodes: ['USD']
  });
  const currencyUnknown = consolidateBalanceStatementRows(extract([
    { unreadableFields: [{ field: 'Currency', reason: '单元格是 Excel 错误值（#N/A）' }] }, {}
  ]));
  assert.deepEqual(currencyUnknown.map((item) => [item.statementBalance, item.invalidReason || '']),
    [[1, '币种无法确认：单元格是 Excel 错误值（#N/A）'], [2, '']]);
  const balanceUnknown = consolidateBalanceStatementRows(extract([
    { unreadableFields: [{ field: 'Balance', reason: '单元格是 Excel 错误值（#N/A）' }] }, {}
  ]));
  assert.equal(balanceUnknown.length, 2);
  assert.match(balanceUnknown[1].invalidReason, /无法校验|无法确认/);
});

// Codex 审查第 7 轮：共用一个余额文件的两个渠道同批导入同一键时，归属与扣回的附加值都随渠道不同，结论不能取决于文件顺序
test('合并：共用余额文件的不同渠道里出现同一键且余额相同：都记为无法校验，结论与文件顺序无关', () => {
  const uk = extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: 'Bank - UK', fileName: 'uk.xlsx' });
  const us = extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: 'Bank-US', fileName: 'us.xlsx' });
  const reasonsOf = (rows) => consolidateBalanceStatementRows(rows).map((item) => [item.ownerName, item.invalidReason]);
  const forward = reasonsOf([...uk, ...us]);
  assert.equal(forward.length, 2);
  forward.forEach(([, reason]) => assert.match(reason, /渠道「Bank - UK」「Bank-US」的余额账单里.*无法确定归属渠道/));
  assert.deepEqual(reasonsOf([...us, ...uk]).map(([owner]) => owner), ['Bank-US', 'Bank - UK']);
});

// Codex 审查第 7 轮：无法核对原值的长数字是账号时，键无法确认，不挡同账号同日的有效文本行；是余额时照常挡住
test('合并：长数字账号无法核对原值时不挡同键的有效行；长数字是余额时照常挡住', () => {
  const rowsWith = (targetFields) => extractBalanceStatementRows({
    mappedRows: mapped([statementRow('2026-11-27', '12345678901234568', 'USD', 1), statementRow('2026-11-27', '12345678901234568', 'USD', 2)], [2, 3], {
      issues: [{ type: 'long-number-unverified', rowNumber: 2, cells: [{ sourceField: '账户', digitCount: 17, targetFields }] }]
    }),
    ownerName: 'CITI-GB', fileName: '余额.xls', currencyCodes: ['USD']
  });
  const accountUnknown = consolidateBalanceStatementRows(rowsWith(['MerchantId']));
  assert.deepEqual(accountUnknown.map((item) => Boolean(item.invalidReason)), [true, false]);
  const balanceUnknown = consolidateBalanceStatementRows(rowsWith(['Balance']));
  assert.deepEqual(balanceUnknown.map((item) => Boolean(item.invalidReason)), [true, true]);
});

// Codex 审查第 9 轮：账号含工作表写不进的字符时不补入（补入后含该账号的余额工作簿都导不出来）
test('账号含 U+FFFF 等工作表写不进的字符：记为无法校验、不补入', (t) => {
  const storageRoot = createStorage(t);
  const { results, written } = runBalanceCheck({
    items: itemsOf([statementRow('2026-11-26', 'AC￿12', 'USD', 100), statementRow('2026-11-26', 'AC12', 'USD', 100)]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, /写不进的字符/.test(result.note || '')]), [
    [BALANCE_CHECK_STATUS.invalid, true],
    [BALANCE_CHECK_STATUS.added, false]
  ]);
  assert.deepEqual(written.map((record) => record.merchantId), ['AC12']);
});

// release/v3.2.24（Codex 审查第 1 轮 P2）：账号超过 Excel 单元格上限时补入后余额工作表写不出来，记为无法校验、不补入
test('账号超过 32767 个字符：记为无法校验、不补入；正好 32767 个字符照常补入', (t) => {
  const storageRoot = createStorage(t);
  const { results, written } = runBalanceCheck({
    items: itemsOf([statementRow('2026-11-26', 'A'.repeat(32768), 'USD', 100), statementRow('2026-11-26', 'B'.repeat(32767), 'USD', 100)]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, /单元格上限/.test(result.note || '')]), [
    [BALANCE_CHECK_STATUS.invalid, true],
    [BALANCE_CHECK_STATUS.added, false]
  ]);
  assert.deepEqual(written.map((record) => record.merchantId.length), [32767]);
});

// release/v3.2.24（Codex 审查第 2 轮 P2）：按写出时的文本计算长度——字面 _x0041_ 写出时下划线写成 _x005F_，原文 32767 个字符写出后超限
test('账号含字面 _xHHHH_：按写出时加了保护字符的长度核对单元格上限', (t) => {
  const storageRoot = createStorage(t);
  const { results, written } = runBalanceCheck({
    items: itemsOf([statementRow('2026-11-26', `${'A'.repeat(32760)}_x0041_`, 'USD', 100), statementRow('2026-11-26', `${'B'.repeat(32754)}_x0041_`, 'USD', 100)]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, /单元格上限/.test(result.note || '')]), [
    [BALANCE_CHECK_STATUS.invalid, true],
    [BALANCE_CHECK_STATUS.added, false]
  ]);
  assert.deepEqual(written.map((record) => record.merchantId.length), [32761]);
});

// Codex 审查第 10 轮：Σ 转小写是 σ、ς 不变，不区分大小写的卷上 Σ.json 与 ς.json 是同一个文件，同批出现时同样按文件名冲突处理
test('余额文件名冲突按大写形式归类：Σ 与 ς 同批出现时都无法校验、不写入', (t) => {
  const storageRoot = createStorage(t);
  const rows = [
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 1)]), ownerName: 'Σ-AU', fileName: 'a.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 2)]), ownerName: 'ς-UK', fileName: 'b.xlsx' })
  ];
  const { results, written } = runBalanceCheck({ items: consolidateBalanceStatementRows(rows), storageRoot });
  assert.deepEqual(results.map((result) => result.status), [BALANCE_CHECK_STATUS.invalid, BALANCE_CHECK_STATUS.invalid]);
  assert.match(results[0].note, /余额文件名只有大小写或字符写法不同/);
  assert.deepEqual(written, []);
});

test('导入指纹：行上不可枚举的 keyConfirmed 计入，只有它不同的两次读取指纹不同（重读时据此要求重新导入）', () => {
  const files = [{ filePath: '/a/余额.xlsx', templateName: 'CITI余额', ownerName: 'CITI-GB', rowCount: 2, ignoredRowCount: 0 }];
  const rowsWith = (keyConfirmed) => {
    const row = { ownerName: 'CITI-GB', fileName: '余额.xlsx', rowNumber: 2, merchantId: '6222', currency: 'USD', billDate: '2026-11-27',
      balance: null, balanceText: '', invalidReason: '余额无法确认' };
    Object.defineProperty(row, 'keyConfirmed', { value: keyConfirmed, enumerable: false });
    return [row];
  };
  // JSON 序列化看不到不可枚举属性：修复前两者指纹相同，运行时沿用导入时「键未确认」的旧行，补入了本应被同键拦下的余额
  assert.equal(JSON.stringify(rowsWith(true)), JSON.stringify(rowsWith(false)));
  assert.notEqual(fingerprintBalanceCheckSession({ files, rows: rowsWith(true) }), fingerprintBalanceCheckSession({ files, rows: rowsWith(false) }));
  assert.equal(fingerprintBalanceCheckSession({ files, rows: rowsWith(true) }), fingerprintBalanceCheckSession({ files, rows: rowsWith(true) }));
});

test('汇总行：只认单独的汇总标签（可带冒号与一个数字）；备注里带标签字样的行不当汇总行略过', () => {
  for (const text of ['总收入笔数', '总收入金额：1,200.50', ' 总支出笔数: 3 ', '总支出金额 -15.5']) {
    assert.equal(isStandaloneSummaryLabel(text), true, text);
  }
  for (const text of ['本月总收入金额调整', '总收入金额调整', '总支出笔数 3 笔', '总收入金额 USD 100']) {
    assert.equal(isStandaloneSummaryLabel(text), false, text);
  }
});
