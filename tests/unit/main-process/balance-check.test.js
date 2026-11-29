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
  BALANCE_CHECK_STATUS,
  buildBalanceCheckSheetRows,
  consolidateBalanceStatementRows,
  extractBalanceStatementRows,
  formatBalanceCheckSummary,
  runBalanceCheck,
  summarizeBalanceCheckResults
} = require('../../../src/main-process/balance-check');
const {
  readBalanceSeedRecords,
  upsertBalanceSeedRecord
} = require('../../../src/backend/balance-seed-store');
const { writeBalanceAdjustments } = require('../../../src/backend/balance-adjustment-store');

const HEADER = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance'];

function mapped(rows, rowNumbers) {
  const result = [HEADER, ...rows];
  result.rowMetas = rows.map((_row, index) => ({ sourceRowNumber: rowNumbers ? rowNumbers[index] : index + 2 }));
  return result;
}

function statementRow(billDate, merchantId, currency, balance) {
  return [billDate, merchantId, currency, '', '', balance];
}

function itemsOf(rows, ownerName = '中行-上海', fileName = '余额.xlsx') {
  return consolidateBalanceStatementRows(extractBalanceStatementRows({
    mappedRows: mapped(rows), ownerName, fileName
  }));
}

function createStorage(t) {
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-check-'));
  t.after(() => fs.rmSync(storageRoot, { recursive: true, force: true }));
  return storageRoot;
}

function seed(storageRoot, merchantId, currency, billDate, endBalance, generationMethod, templateName = '中行-上海') {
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
    ownerName: '中行-上海',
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
    ownerName: '中行-上海',
    fileName: '余额.xlsx'
  });
  assert.deepEqual(rows.map((row) => [row.rowNumber, row.invalidReason]), [
    [3, '缺账号'],
    [4, '缺币种'],
    [5, '日期缺失或无效'],
    [6, '缺余额'],
    [7, '余额不是有效数字'],
    [8, '缺账号、缺币种、缺余额']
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
    ['USD', '2026-11-27', 100, '2、3', false],
    ['SGD', '2026-11-27', 100, '4', false],
    ['USD', '2026-11-28', 1, '5', true],
    ['USD', '2026-11-28', 2, '6', true]
  ]);
  assert.match(items[2].invalidReason, /余额账单内不一致.*第 5、6 行/);
});

test('合并：不同渠道（银行段不同）的同账号同日余额各自成条；多文件时行号带文件名', () => {
  const rows = [
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: '中行-上海', fileName: 'a.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 200)]), ownerName: '工行-北京', fileName: 'b.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: '中行-上海', fileName: 'c.xlsx' })
  ];
  const items = consolidateBalanceStatementRows(rows);
  assert.deepEqual(items.map((item) => [item.bankName, item.statementBalance, item.fileName, item.rowNumber]), [
    ['中行', 100, 'a.xlsx、c.xlsx', 'a.xlsx:2、c.xlsx:2'],
    ['工行', 200, 'b.xlsx', '2']
  ]);
});

test('比对：人工录入、余额账单的记录按原值比对，容差 0.005', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-26', 100, '人工录入');
  seed(storageRoot, '6222', 'USD', '2026-11-27', 200, '余额账单');
  seed(storageRoot, '6222', 'USD', '2026-11-28', 300, '人工录入');
  // 人工录入不扣回附加值：即使有附加值也按原值
  writeBalanceAdjustments(storageRoot, '中行', [
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 50, remark: '', templateName: '中行-上海' }
  ]);
  const { results, written } = runBalanceCheck({
    items: itemsOf([
      statementRow('2026-11-26', '6222', 'USD', 100.004),
      statementRow('2026-11-27', '6222', 'USD', 200),
      statementRow('2026-11-28', '6222', 'USD', 300.01)
    ]),
    storageRoot
  });
  assert.deepEqual(results.map((result) => [result.status, result.seedBalance, result.seedGenerationMethod, result.adjustment, result.difference]), [
    [BALANCE_CHECK_STATUS.matched, 100, '人工录入', null, 0],
    [BALANCE_CHECK_STATUS.matched, 200, '余额账单', null, 0],
    [BALANCE_CHECK_STATUS.mismatched, 300, '人工录入', null, 0.01]
  ]);
  assert.equal(written.length, 0);
});

test('比对：生成的记录（账单里的余额 / 通过发生额计算）先扣回截至该日的余额附加值', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-24', 1500, '账单里的余额');
  seed(storageRoot, '6222', 'USD', '2026-11-26', 1800, '通过发生额计算');
  seed(storageRoot, '6222', 'SGD', '2026-11-26', 70, '账单里的余额');
  writeBalanceAdjustments(storageRoot, '中行', [
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 500, remark: '', templateName: '中行-上海' },
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-25', adjustmentValue: 300, remark: '', templateName: '中行-上海' },
    // 之后才生效的附加值不计入
    { merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-27', adjustmentValue: 9999, remark: '', templateName: '中行-上海' }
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

test('只补缺失：余额管理没有的记录补入为「余额账单」，已有记录不改；重复运行不重复写入', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-26', 100, '账单里的余额');
  const before = readBalanceSeedRecords(storageRoot, '中行').find((record) => record.billDate === '2026-11-26');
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
    ['6222', 'USD', '2026-11-27', 250.5, '余额账单', '中行-上海', '中行-上海']
  ]);
  const stored = readBalanceSeedRecords(storageRoot, '中行');
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.find((record) => record.billDate === '2026-11-26'), before);
  const added = stored.find((record) => record.billDate === '2026-11-27');
  assert.deepEqual([added.endBalance, added.generationMethod, added.templateName], [250.5, '余额账单', '中行-上海']);

  const second = runBalanceCheck({ items: itemsOf(rows), storageRoot });
  assert.deepEqual(second.results.map((result) => result.status), [
    BALANCE_CHECK_STATUS.mismatched, BALANCE_CHECK_STATUS.matched, BALANCE_CHECK_STATUS.invalid
  ]);
  assert.equal(second.written.length, 0);
  assert.deepEqual(readBalanceSeedRecords(storageRoot, '中行'), stored);
});

test('写入时发现记录已存在（读取之后被别处写入）：不覆盖，按现有记录比对', (t) => {
  const storageRoot = createStorage(t);
  let raced = false;
  const { results, written } = runBalanceCheck({
    items: itemsOf([statementRow('2026-11-27', '6222', 'USD', 250.5)]),
    storageRoot,
    readSeeds: (root, bankName) => {
      const records = readBalanceSeedRecords(root, bankName);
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
  const stored = readBalanceSeedRecords(storageRoot, '中行');
  assert.deepEqual(stored.map((record) => [record.endBalance, record.generationMethod]), [[300, '人工录入']]);
});

test('中途失败：此前已补入的记录不回滚，随错误带出供留痕；重新运行按已有记录比对', (t) => {
  const storageRoot = createStorage(t);
  const rows = [
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: '中行-上海', fileName: 'a.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 200)]), ownerName: '工行-北京', fileName: 'b.xlsx' })
  ];
  let failing = true;
  const readSeeds = (root, bankName) => {
    if (failing && bankName === '工行') throw new Error('余额文件损坏');
    return readBalanceSeedRecords(root, bankName);
  };
  assert.throws(() => runBalanceCheck({ items: consolidateBalanceStatementRows(rows), storageRoot, readSeeds }), (error) => {
    assert.equal(error.message, '余额文件损坏');
    assert.deepEqual(error.balanceCheckWritten.map((record) => [record.ownerName, record.merchantId, record.billDate, record.endBalance]),
      [['中行-上海', '6222', '2026-11-27', 100]]);
    return true;
  });
  assert.equal(readBalanceSeedRecords(storageRoot, '中行').length, 1);
  failing = false;
  const retry = runBalanceCheck({ items: consolidateBalanceStatementRows(rows), storageRoot, readSeeds });
  assert.deepEqual(retry.results.map((result) => result.status), [BALANCE_CHECK_STATUS.matched, BALANCE_CHECK_STATUS.added]);
  assert.deepEqual(retry.written.map((record) => record.ownerName), ['工行-北京']);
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
  assert.deepEqual(readBalanceSeedRecords(storageRoot, '中行'), []);
});

test('各渠道读写各自的余额文件', (t) => {
  const storageRoot = createStorage(t);
  seed(storageRoot, '6222', 'USD', '2026-11-27', 100, '人工录入', '工行-北京');
  const rows = [
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: '中行-上海', fileName: 'a.xlsx' }),
    ...extractBalanceStatementRows({ mappedRows: mapped([statementRow('2026-11-27', '6222', 'USD', 100)]), ownerName: '工行-北京', fileName: 'b.xlsx' })
  ];
  const { results } = runBalanceCheck({ items: consolidateBalanceStatementRows(rows), storageRoot });
  assert.deepEqual(results.map((result) => [result.ownerName, result.status]), [
    ['中行-上海', BALANCE_CHECK_STATUS.added],
    ['工行-北京', BALANCE_CHECK_STATUS.matched]
  ]);
  assert.equal(readBalanceSeedRecords(storageRoot, '中行').length, 1);
  assert.equal(readBalanceSeedRecords(storageRoot, '工行').length, 1);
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
  assert.deepEqual(sheet[1], ['中行-上海', '6222', 'USD', '2026-11-26', 100.5, 100, '人工录入', '', 0.5, '不一致', '', '余额.xlsx', '2']);
  assert.deepEqual(sheet[2].slice(4, 10), [7, '', '', '', '', '余额管理缺失，已补入']);
  assert.deepEqual([sheet[3][1], sheet[3][9], sheet[3][10]], ['', '无法校验', '缺账号']);
});
