'use strict';

// v3.2.26「单一日期文件过滤原始账单」规则（spec：changes/v3.2.26/feat/single-date-statement-filter/spec.md §3）

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { buildLogicValueToken } = require('../../../../src/backend/file-service/logic-value');
const { buildMappedRows } = require('../../../../src/backend/file-service');
const {
  collectSingleDateDroppedDays,
  collectSingleDateKeptDays,
  dropSingleDateRows,
  findSingleDateDaysWithoutEvidence,
  hasSingleDateFilter,
  scanSingleDateRows
} = require('../../../../src/backend/file-service/single-date-filter');
const { cloneRowsWithMetadata, mergeMappedDetailRows } = require('../../../../src/main-process/statement-session');
const {
  describeDuplicateKeeperReplacementConflicts,
  dropDuplicateSourceRows,
  findDuplicateKeeperReplacementConflicts,
  scanDuplicateSourceRows
} = require('../../../../src/backend/file-service/duplicate-source-rows');

const HEADER = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'];

// rows：[源行号, 日期, 账户号, 币种, 收入, 支出, 指纹?]
function file(filePath, rows, { enabled = true, bankName = '测试银行', scope = 'template:1', usesBalance = true, issues = [] } = {}) {
  const detailRows = [HEADER.slice(), ...rows.map((row) => row.slice(1, 6))];
  detailRows.rowMetas = rows.map((row) => ({ sourceRowNumber: row[0], ...(row[6] ? { sourceRowKey: row[6] } : {}) }));
  if (issues.length) detailRows.issues = issues;
  if (enabled) detailRows.singleDateFilter = { bankName, usesBalance, droppedRows: [] };
  return { filePath, scope, detailRows };
}

// 余额管理里已有的 账户|币种|日期
function balances(...keys) {
  const set = new Set(keys);
  return ({ merchantId, currency, billDate }) => set.has(`${merchantId}|${currency}|${billDate}`);
}

function plan(entries, hasBalance = balances()) {
  return scanSingleDateRows(entries, { hasBalance }).dropPlan;
}

const MIXED = [
  [2, '2026-12-01', 'A', 'USD', '10', ''],
  [3, '2026-12-01', 'A', 'USD', '', '5'],
  [4, '2026-12-02', 'A', 'USD', '70', '']
];

test('旧日期且余额管理已有当天余额：去掉旧日期明细，保留最晚一天', () => {
  assert.deepEqual(plan([file('/a.xlsx', MIXED)], balances('A|USD|2026-12-01')), [[2, 3]]);
});

test('旧日期没做过：全部保留；最晚一天即使已有余额也保留', () => {
  assert.deepEqual(plan([file('/a.xlsx', MIXED)]), [[]]);
  assert.deepEqual(plan([file('/a.xlsx', MIXED)], balances('A|USD|2026-12-02')), [[]]);
});

test('未勾选：不去掉任何明细，也不查余额', () => {
  const entries = [file('/a.xlsx', MIXED, { enabled: false })];
  assert.equal(hasSingleDateFilter(entries), false);
  assert.deepEqual(plan(entries, () => { throw new Error('不应查余额'); }), [[]]);
});

test('账户按账户号与币种分开判断：别的账户或币种有余额不算，只有旧明细的账户不处理', () => {
  const rows = [
    [2, '2026-12-01', 'A', 'USD', '10', ''],
    [3, '2026-12-02', 'A', 'USD', '10', ''],
    [4, '2026-12-01', 'A', 'EUR', '10', ''],
    [5, '2026-12-02', 'A', 'EUR', '10', ''],
    [6, '2026-12-01', 'B', 'USD', '10', '']
  ];
  assert.deepEqual(plan([file('/a.xlsx', rows)], balances('A|USD|2026-12-01', 'B|USD|2026-12-01')), [[2]]);
});

test('同批另一个文件的最晚一天就是当天：去掉；那一天只是另一个文件的旧日期时不算', () => {
  const day1 = file('/1201.xlsx', [[2, '2026-12-01', 'A', 'USD', '10', '']]);
  const day2 = file('/1202.xlsx', MIXED);
  assert.deepEqual(plan([day1, day2]), [[], [2, 3]]);
  assert.deepEqual(plan([day2, day1]), [[2, 3], []], '与文件先后无关');
  assert.deepEqual(plan([file('/x.xlsx', MIXED), file('/y.xlsx', MIXED)]), [[], []], '两个文件最晚一天都是 1202');
});

test('同批判断只看同一模板或渠道的文件', () => {
  const day1 = file('/1201.xlsx', [[2, '2026-12-01', 'A', 'USD', '10', '']], { scope: 'template:2' });
  assert.deepEqual(plan([day1, file('/1202.xlsx', MIXED)]), [[], []]);
});

test('没有日期、没有账户号、收支同时有值、收支都为 0 的行不动', () => {
  const rows = [
    [2, '', 'A', 'USD', '10', ''],
    [3, '2026-12-01', '', 'USD', '10', ''],
    [4, '2026-12-01', 'A', 'USD', '10', '5'],
    [5, '2026-12-01', 'A', 'USD', '0', '0'],
    [6, '2026-12-02', 'A', 'USD', '10', '']
  ];
  assert.deepEqual(plan([file('/a.xlsx', rows)], balances('A|USD|2026-12-01')), [[]]);
});

test('收支都为 0 的行不参与判断最晚一天', () => {
  const rows = [[2, '2026-12-01', 'A', 'USD', '10', ''], [3, '2026-12-02', 'A', 'USD', '0', '']];
  assert.deepEqual(plan([file('/a.xlsx', rows)], balances('A|USD|2026-12-01')), [[]]);
});

test('一行拆成多行：拆出的明细行全都该去掉才去掉', () => {
  const rows = [
    [2, '2026-12-01', 'A', 'USD', '10', ''],
    [2, '2026-12-01', 'B', 'USD', '', '1'],
    [3, '2026-12-02', 'A', 'USD', '10', ''],
    [4, '2026-12-02', 'B', 'USD', '10', '']
  ];
  assert.deepEqual(plan([file('/a.xlsx', rows)], balances('A|USD|2026-12-01')), [[]]);
  const scan = scanSingleDateRows([file('/a.xlsx', rows)], { hasBalance: balances('A|USD|2026-12-01', 'B|USD|2026-12-01') });
  assert.deepEqual([scan.dropPlan, scan.droppedRowCount, scan.droppedRows.length], [[[2]], 1, 2]);
});

test('日期写法不同按同一天判断；余额按银行名查', () => {
  const asked = [];
  const entries = [file('/a.xlsx', [
    [2, '2026/12/1', 'A', 'USD', '10', ''],
    [3, '20261202', 'A', 'USD', '10', '']
  ], { bankName: '招商银行' })];
  const { dropPlan } = scanSingleDateRows(entries, { hasBalance: (query) => { asked.push(query); return true; } });
  assert.deepEqual(dropPlan, [[2]]);
  assert.deepEqual(asked, [{ bankName: '招商银行', merchantId: 'A', currency: 'USD', billDate: '2026-12-01' }]);
});

test('去掉明细：行、行信息、提示同步；记下去掉的明细；不改原数组；再做一次没有变化', () => {
  const entries = [file('/in/a.xlsx', MIXED)];
  entries[0].detailRows.issues = [{ type: 'x', rowNumber: 2 }, { type: 'x', rowNumber: 4 }];
  const hasBalance = balances('A|USD|2026-12-01');
  const [after] = dropSingleDateRows(entries, scanSingleDateRows(entries, { hasBalance }));
  assert.deepEqual(after.detailRows.slice(1), [['2026-12-02', 'A', 'USD', '70', '']]);
  assert.deepEqual(after.detailRows.rowMetas, [{ sourceRowNumber: 4 }]);
  assert.deepEqual(after.detailRows.issues, [{ type: 'x', rowNumber: 4 }]);
  assert.deepEqual(after.detailRows.singleDateFilter.droppedRows, [
    { fileName: 'a.xlsx', sourceRowNumber: 2, merchantId: 'A', currency: 'USD', billDate: '2026-12-01', creditAmount: '10', debitAmount: '' },
    { fileName: 'a.xlsx', sourceRowNumber: 3, merchantId: 'A', currency: 'USD', billDate: '2026-12-01', creditAmount: '', debitAmount: '5' }
  ]);
  assert.equal(entries[0].detailRows.length, 4);
  assert.deepEqual(entries[0].detailRows.singleDateFilter.droppedRows, []);
  assert.equal(scanSingleDateRows([after], { hasBalance }).droppedRowCount, 0);
});

test('1201、1202 两个文件同批并勾重复账单过滤：先按日期过滤再去重，每笔交易只留一次', () => {
  const day2 = file('/1202.xlsx', [
    [2, '2026-12-01', 'A', 'USD', '10', '', 'K1'],
    [3, '2026-12-02', 'A', 'USD', '70', '', 'K2']
  ]);
  const day1 = file('/1201.xlsx', [
    [2, '2026-12-01', 'A', 'USD', '10', '', 'K1'],
    [3, '2026-12-01', 'A', 'USD', '20', '', 'K3']
  ]);
  const entries = [day2, day1];
  const filtered = dropSingleDateRows(entries, scanSingleDateRows(entries, { hasBalance: balances() }));
  const scan = scanDuplicateSourceRows(filtered);
  const kept = dropDuplicateSourceRows(filtered, scan).flatMap((entry) => entry.detailRows.slice(1).map((row) => row[3]));
  assert.deepEqual(kept.sort(), ['10', '20', '70']);
});

test('先去重的反例：同一笔两边都被去掉，所以必须先按日期过滤', () => {
  const day2 = file('/1202.xlsx', [[2, '2026-12-01', 'A', 'USD', '10', '', 'K1'], [3, '2026-12-02', 'A', 'USD', '70', '', 'K2']]);
  const day1 = file('/1201.xlsx', [[2, '2026-12-01', 'A', 'USD', '10', '', 'K1'], [3, '2026-12-01', 'A', 'USD', '20', '', 'K3']]);
  const entries = [day2, day1];
  const deduped = dropDuplicateSourceRows(entries, scanDuplicateSourceRows(entries));
  const wrong = dropSingleDateRows(deduped, scanSingleDateRows(deduped, { hasBalance: balances() }));
  assert.deepEqual(wrong.flatMap((entry) => entry.detailRows.slice(1).map((row) => row[3])).sort(), ['20', '70']);
});

test('模板不出余额：不查余额管理，只看同批文件', () => {
  const off = file('/1202.xlsx', MIXED, { usesBalance: false });
  assert.deepEqual(plan([off], () => { throw new Error('不应查余额'); }), [[]]);
  const day1 = file('/1201.xlsx', [[2, '2026-12-01', 'A', 'USD', '10', '']], { usesBalance: false });
  assert.deepEqual(plan([day1, off], () => { throw new Error('不应查余额'); }), [[], [2, 3]]);
});

test('账户、币种或日期读不准的行：不去掉，也不当作最晚一天的依据；其他列读不准不影响', () => {
  const issue = (rowNumber, cells) => ({ type: 'long-number-unverified', rowNumber, cells });
  const account = [{ sourceField: '账号', digitCount: 18, targetFields: ['MerchantId'] }];
  const done = balances('A|USD|2026-12-01', 'A|USD|2026-12-02');
  assert.deepEqual(plan([file('/a.xlsx', MIXED, { issues: [issue(2, account)] })], done), [[]], '读不准的旧日期行去不掉，这一天就都保留');
  const later = [...MIXED, [5, '2026-12-03', 'A', 'USD', '1', '']];
  assert.deepEqual(plan([file('/a.xlsx', later, { issues: [issue(5, account)] })], done), [[2, 3]], '1203 读不准，最晚一天仍是 1202');
  const day1 = file('/1201.xlsx', [[2, '2026-12-01', 'A', 'USD', '10', '']], { issues: [issue(2, account)] });
  assert.deepEqual(plan([day1, file('/1202.xlsx', MIXED)]), [[], []], '读不准的文件不能证明 1201 已做过');
  for (const cells of [[{ sourceField: '账号', digitCount: 18 }], [], undefined]) {
    assert.deepEqual(plan([file('/a.xlsx', MIXED, { issues: [issue(2, cells)] })], done), [[]], '不知道写进哪一列，按读不准处理');
  }
  const other = [{ sourceField: '流水号', digitCount: 18, targetFields: ['Reference'] }];
  assert.deepEqual(plan([file('/a.xlsx', MIXED, { issues: [issue(2, other)] })], done), [[2, 3]]);
});

test('按同批文件去掉的：只覆盖其中一个文件要拦下，两个一起覆盖放行；按余额去掉的不受影响', () => {
  const entries = [file('/1201.xlsx', [[2, '2026-12-01', 'A', 'USD', '10', '']]), file('/1202.xlsx', MIXED)];
  const filtered = dropSingleDateRows(entries, scanSingleDateRows(entries, { hasBalance: balances() }));
  assert.deepEqual(filtered[1].detailRows.singleDateFilter.keptInFilePaths, ['/1201.xlsx']);
  const group = [{ filePaths: ['/1201.xlsx', '/1202.xlsx'], singleDate: true }];
  assert.deepEqual(findDuplicateKeeperReplacementConflicts(filtered, ['/1202.xlsx']), group);
  assert.deepEqual(findDuplicateKeeperReplacementConflicts(filtered, ['/1201.xlsx']), group);
  assert.deepEqual(findDuplicateKeeperReplacementConflicts(filtered, ['/1201.xlsx', '/1202.xlsx']), []);
  assert.match(describeDuplicateKeeperReplacementConflicts(group).message, /去除过重复账单或旧日期明细.*一起重新导入/);
  const alone = [file('/1202.xlsx', MIXED)];
  const byBalance = dropSingleDateRows(alone, scanSingleDateRows(alone, { hasBalance: balances('A|USD|2026-12-01') }));
  assert.deepEqual(findDuplicateKeeperReplacementConflicts([...byBalance, entries[0]], ['/1202.xlsx']), []);
});

test('同一账户同一天只要有一行去不掉，这一天就都保留；牵连到同一行拆出的其他账户', () => {
  // 第 3 行拆出 USD 与 EUR，EUR 的 1201 没做过：这一行去不掉，USD 的 1201 也就都保留
  const split = [
    [2, '2026-12-01', 'A', 'USD', '10', ''],
    [3, '2026-12-01', 'A', 'USD', '5', ''], [3, '2026-12-01', 'A', 'EUR', '', '1'],
    [4, '2026-12-02', 'A', 'USD', '70', ''], [5, '2026-12-02', 'A', 'EUR', '1', '']
  ];
  const usd = balances('A|USD|2026-12-01');
  assert.deepEqual(plan([file('/a.xlsx', split)], usd), [[]]);
  assert.deepEqual(plan([file('/a.xlsx', split)], balances('A|USD|2026-12-01', 'A|EUR|2026-12-01')), [[2, 3]]);
  // 牵连：第 6 行拆出 USD 与 GBP，USD 这一天去不掉，GBP 这一天也去不掉
  const chained = [...split, [6, '2026-12-01', 'A', 'USD', '2', ''], [6, '2026-12-01', 'A', 'GBP', '3', ''], [7, '2026-12-01', 'A', 'GBP', '4', ''],
    [8, '2026-12-02', 'A', 'GBP', '1', '']];
  assert.deepEqual(plan([file('/a.xlsx', chained)], balances('A|USD|2026-12-01', 'A|GBP|2026-12-01')), [[]]);
  // 同组另一个文件（包括没勾选的模板的文件）里这一天的行去不掉，同样都保留；不同组互不影响
  const other = file('/b.xlsx', [[2, '2026-12-01', 'A', 'USD', '1', ''], [3, '2026-12-02', 'A', 'USD', '1', '']], { enabled: false });
  assert.deepEqual(plan([file('/a.xlsx', MIXED), other], usd), [[], []]);
  assert.deepEqual(plan([file('/a.xlsx', MIXED), { ...other, scope: 'template:2' }], usd), [[2, 3], []]);
  // 同批有文件以这一天为最晚一天（那个文件就是这一天的账单）：去得掉的照常去掉
  const day1 = file('/1201.xlsx', [[2, '2026-12-01', 'A', 'USD', '9', '']]);
  assert.deepEqual(plan([day1, file('/a.xlsx', split)], balances()), [[], [2]]);
});

test('收集去掉了明细的账户与日期：去重；合并结果上记下的同样算', () => {
  const entries = [file('/a.xlsx', MIXED)];
  const filtered = dropSingleDateRows(entries, scanSingleDateRows(entries, { hasBalance: balances('A|USD|2026-12-01') }));
  const day = { merchantId: 'A', currency: 'USD', billDate: '2026-12-01' };
  assert.deepEqual(collectSingleDateDroppedDays(filtered), [day]);
  const merged = [HEADER.slice()];
  merged.singleDateDroppedDays = [day, { ...day, merchantId: 'B' }];
  assert.deepEqual(collectSingleDateDroppedDays([...filtered, { detailRows: merged }, null]), [day, { ...day, merchantId: 'B' }]);
});

test('补录余额后重新生成：依据按合并前的各文件核对，别的文件同一行号读不准不连累', () => {
  // 甲 1201 的第 2 行能证明 A 账户 1201 已做过，丙据此去掉 1201 的旧明细；乙第 2 行是另一个账户、账号读不准。
  //   合并后三个文件的源行号混在一起，乙第 2 行的标记不能让甲第 2 行也不算数（release/v3.2.26 Codex 第 1 轮）。
  const account = [{ sourceField: '账号', digitCount: 18, targetFields: ['MerchantId'] }];
  const entries = [
    file('/1201.xlsx', [[2, '2026-12-01', 'A', 'USD', '10', '']]),
    file('/b.xlsx', [[2, '2026-12-01', 'B', 'USD', '1', '']], {
      issues: [{ type: 'long-number-unverified', rowNumber: 2, cells: account }]
    }),
    file('/1202.xlsx', MIXED)
  ];
  const filtered = dropSingleDateRows(entries, scanSingleDateRows(entries, { hasBalance: balances() }));
  assert.deepEqual(filtered[2].detailRows.singleDateFilter.droppedRows.map((row) => row.sourceRowNumber), [2, 3]);
  assert.deepEqual(findSingleDateDaysWithoutEvidence(filtered, { hasBalance: balances() }), []);
  // 同 statement-generation：合并结果记下去掉的天与按文件算好的依据，补录后重新生成用的是它的副本
  const merged = mergeMappedDetailRows(filtered.map((entry) => entry.detailRows));
  merged.singleDateDroppedDays = collectSingleDateDroppedDays(filtered);
  merged.singleDateKeptDays = collectSingleDateKeptDays(filtered);
  const cached = [{ filePath: '__cached__', detailRows: cloneRowsWithMetadata(merged) }];
  assert.deepEqual(cached[0].detailRows.singleDateKeptDays, merged.singleDateKeptDays);
  assert.deepEqual(findSingleDateDaysWithoutEvidence(cached, { hasBalance: balances() }), []);
  // 依据真的不在了照常拦下：按余额去掉的 1201，这批文件里没有留下那一天，余额事后删除
  const day = { merchantId: 'A', currency: 'USD', billDate: '2026-12-01' };
  const done = balances('A|USD|2026-12-01');
  const alone = [file('/1202.xlsx', MIXED)];
  const byBalance = dropSingleDateRows(alone, scanSingleDateRows(alone, { hasBalance: done }));
  const mergedAlone = mergeMappedDetailRows(byBalance.map((entry) => entry.detailRows));
  mergedAlone.singleDateDroppedDays = collectSingleDateDroppedDays(byBalance);
  mergedAlone.singleDateKeptDays = collectSingleDateKeptDays(byBalance);
  assert.deepEqual(mergedAlone.singleDateKeptDays, [{ merchantId: 'A', currency: 'USD', billDate: '2026-12-02' }]);
  assert.deepEqual(findSingleDateDaysWithoutEvidence([{ detailRows: mergedAlone }], { hasBalance: done }), []);
  assert.deepEqual(findSingleDateDaysWithoutEvidence([{ detailRows: mergedAlone }], { hasBalance: balances() }), [day]);
});

test('去掉明细时保留跨 Sheet 回填的提示，其他提示随明细去掉', () => {
  const issues = [
    { type: 'cross-sheet-backfill-date-out-of-range', rowNumber: 2 },
    { type: 'currency-unmapped', rowNumber: 2 },
    { type: 'currency-unmapped', rowNumber: 4 }
  ];
  const entries = [file('/a.xlsx', MIXED, { issues })];
  const scan = scanSingleDateRows(entries, { hasBalance: balances('A|USD|2026-12-01') });
  assert.deepEqual(scan.dropPlan, [[2, 3]]);
  assert.deepEqual(dropSingleDateRows(entries, scan)[0].detailRows.issues, [issues[0], issues[2]]);
});

test('网页表格、分隔符文本的 .xls：账号读出来和原文不同（00123 读成 123）的行不去掉，原文相同的照常', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'single-date-text-xls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const headers = ['账号', '币种', '日期', '收入', '支出'];
  const html = (rows) => `<html><head><meta charset="utf-8"></head><body><table>${[headers, ...rows]
    .map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table></body></html>`;
  const tab = (rows) => `\uFEFF${[headers, ...rows].map((cells) => cells.join('\t')).join('\r\n')}\r\n`;
  const rowsOf = (account) => [[account, 'USD', '20261201', '10', ''], [account, 'USD', '20261202', '5', '']];
  const planOf = (name, content, singleDateFilter = true) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, content);
    const detailRows = buildMappedRows({
      inputFilePath: filePath,
      orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', 'Debit Amount'],
      mappingByField: { MerchantId: '账号', Currency: '币种', BillDate: '日期', 'Credit Amount': '收入', 'Debit Amount': '支出' },
      expectedSourceHeaders: headers,
      singleDateFilter: () => singleDateFilter
    });
    assert.deepEqual(detailRows.slice(1).map((cells) => cells[0]), ['123', '123'], '映射结果不变');
    detailRows.singleDateFilter = { bankName: '测试银行', usesBalance: true, droppedRows: [] };
    return scanSingleDateRows([{ filePath, detailRows }], { hasBalance: ({ merchantId }) => merchantId === '123' }).dropPlan;
  };
  for (const [name, build] of [['web.xls', html], ['tab.xls', tab]]) {
    assert.deepEqual(planOf(name, build(rowsOf('00123'))), [[]], `${name}：00123`);
    assert.deepEqual(planOf(name, build(rowsOf('123'))), [[2]], `${name}：123`);
  }
  assert.deepEqual(planOf('web.csv', [headers, ...rowsOf('123')].map((cells) => cells.join(',')).join('\n')), [[2]], 'CSV 按原文读取，不受影响');
});

test('.xls 文本账号：编码读坏的也不可靠；拆分行按自己的币种列核对；没勾选的同组文件读变样时不能证明那天已做过', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'single-date-text-split-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const headers = ['Account', 'Ccy', 'Date', 'In', 'Out', 'SplitCcy'];
  const write = (name, rows, bom = true) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, `${bom ? '\uFEFF' : ''}${[headers, ...rows].map((cells) => cells.join('\t')).join('\r\n')}\r\n`);
    return filePath;
  };
  const map = (filePath, options = {}) => buildMappedRows({
    inputFilePath: filePath,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', 'Debit Amount'],
    mappingByField: { MerchantId: 'Account', Currency: 'Ccy', BillDate: 'Date', 'Credit Amount': 'In', 'Debit Amount': 'Out' },
    expectedSourceHeaders: headers,
    singleDateFilter: () => true,
    ...options
  });
  const flags = (rows) => rows.rowMetas.map((meta) => meta.accountTextChanged || []);

  // 没有 BOM 的 UTF-8 文本按单字节读，café 读成乱码：值是文本，但原文核对不了
  const noBom = write('nobom.xls', [['café', 'USD', '20261201', '10', '', ''], ['AB1', 'USD', '20261202', '5', '', '']], false);
  assert.deepEqual(flags(map(noBom)), [['MerchantId'], []]);

  // 拆分行用自己的币种列：只看它，不看主映射的币种
  const split = {
    enabled: true,
    reuseModuleMapping: true,
    billSplitMappingByTargetField: {},
    billSplitRows: [{
      seqNo: 1, rowStatus: 'completed', currencySourceField: 'SplitCcy', creditSourceField: 'In', debitSourceField: 'Out',
      amountSourceField: '', mergedGroupSeq: null, isFeeBill: false
    }],
    billSplitAmountRules: [],
    signedAmountSourceField: '',
    signedAmountTargetSeqNos: [],
    byFieldAmountTargetSeqNos: [],
    feeAmountFormula: null,
    rowFilterRules: []
  };
  const splitRows = write('split.xls', [['AB1', 'USD', '20261201', '10', '', '00840'], ['AB1', '00840', '20261202', '5', '', 'USD']]);
  const splitMapped = map(splitRows, { billSplitMerge: split });
  assert.deepEqual(flags(splitMapped), [['Currency'], []], JSON.stringify(splitMapped.slice(1)));

  // 本金与手续费合并成一行（净额）：参与净额的每个子行的币种列都核对，手续费的币种列 036 读成 36 时整行不可靠
  //   （release/v3.2.26 集成审查第 2 轮：此前只核对代表行的币种列，净额照常被去掉）
  const mergedSplit = {
    ...split,
    billSplitRows: [
      { ...split.billSplitRows[0], seqNo: 1, currencySourceField: 'Ccy', creditSourceField: 'In', debitSourceField: '', mergedGroupSeq: 1 },
      { ...split.billSplitRows[0], seqNo: 2, currencySourceField: 'SplitCcy', creditSourceField: '', debitSourceField: 'Out', mergedGroupSeq: 1 }
    ]
  };
  const feeRows = write('merged.xls', [['AB1', '36', '20261201', '100', '10', '036'], ['AB1', '36', '20261202', '5', '1', '36']]);
  const mergedMapped = map(feeRows, { billSplitMerge: mergedSplit });
  assert.deepEqual(mergedMapped.slice(1).map((cells) => [cells[1], cells[3], cells[4]]), [['36', '90', ''], ['36', '4', '']],
    JSON.stringify(mergedMapped.slice(1)));
  assert.deepEqual(flags(mergedMapped), [['Currency'], []]);
  const mergedPlan = (rows) => scanSingleDateRows([{ filePath: 'merged.xls', detailRows: Object.assign(rows, {
    singleDateFilter: { bankName: '测试银行', usesBalance: true, droppedRows: [] }
  }) }], { hasBalance: ({ currency, billDate }) => currency === '36' && billDate === '2026-12-01' }).dropPlan;
  assert.deepEqual(mergedPlan(mergedMapped), [[]], '净额那一行不去掉');
  // 两个子行的币种列都与原文相同：照常去掉
  const plainFee = map(write('merged-plain.xls', [['AB1', '36', '20261201', '100', '10', '36'], ['AB1', '36', '20261202', '5', '1', '36']]),
    { billSplitMerge: mergedSplit });
  assert.deepEqual(flags(plainFee), [[], []]);
  assert.deepEqual(mergedPlan(plainFee), [[2]]);

  // 按字段值过滤账单：拆分底稿不取主映射的币种，拆分币种为空时币种由账户映射补出，主映射的币种列读变样不算
  const fallback = write('fallback.xls', [['AB1', '00840', '20261201', '10', '', '']]);
  const fallbackRows = map(fallback, {
    accountMappingByBankId: { AB1: { clearingAccountId: 'AB1', currency: 'USD', noCurrency: true } },
    billSplitMerge: { ...split, rowFilterRules: [{ seq: 1, conditions: [{ field: 'In', op: '等于', value: '10' }] }] }
  });
  assert.deepEqual(flags(fallbackRows), [[]], JSON.stringify(fallbackRows.slice(1)));

  // 网页表格的公式账号：读到的只是缓存结果，不能当依据，也不去掉
  const htmlPath = path.join(dir, 'formula.xls');
  const cellsOf = (cells) => cells.map((cell) => (cell === '=123' ? '<td x:fmla="=A8">123</td>' : `<td>${cell}</td>`)).join('');
  const htmlRows = [headers, ['=123', 'USD', '20261201', '10', '', ''], ['=123', 'USD', '20261202', '5', '', '']];
  fs.writeFileSync(htmlPath, `<html><head><meta charset="utf-8"></head><body><table>${htmlRows.map((cells) => `<tr>${cellsOf(cells)}</tr>`).join('')}</table></body></html>`);
  assert.deepEqual(flags(map(htmlPath)).map((fields) => fields.includes('MerchantId')), [true, true]);
  // 账户、币种由配置固定，日期仍来自公式：只标日期
  const fixed = { mappingByField: { MerchantId: '__FIXED__:AB1', Currency: '__FIXED__:USD', BillDate: 'Date', 'Credit Amount': 'In', 'Debit Amount': 'Out' } };
  assert.deepEqual(flags(map(htmlPath, fixed)), [['BillDate'], ['BillDate']]);
  // 引用了外部样式表的网页：整行原文核对不了，看不出日期是不是公式
  const styledPath = path.join(dir, 'styled.xls');
  fs.writeFileSync(styledPath, fs.readFileSync(htmlPath, 'utf8').replace('</head>', '<link rel="stylesheet" href="a.css"></head>'));
  assert.deepEqual(flags(map(styledPath, fixed)), [['BillDate'], ['BillDate']]);
  // 逻辑取值：只看实际采用的候补列，没用到的候补是公式也不影响
  const logicFile = write('logic.xls', [['AB1', 'USD', '20261201', '10', '', '+ROW()'], ['AB1', 'USD', '', '5', '', '20261202']]);
  const logicFlags = (fields) => flags(map(logicFile, { mappingByField: { ...fixed.mappingByField, BillDate: buildLogicValueToken(fields) } }));
  assert.deepEqual(logicFlags(['Date', 'SplitCcy']), [[], []]);
  // 没有公式的普通日期不受影响
  assert.deepEqual(flags(map(write('plain.xls', [['AB1', 'USD', '20261201', '10', '', '']]), fixed)), [[]]);

  // 没勾选的同组文件：00123 读成 123，不能证明真正的 123 那天已做过
  const other = write('other.xls', [['00123', 'USD', '20261201', '9', '', '']]);
  const plan = (otherRows) => scanSingleDateRows([
    { filePath: 'other.xls', scope: 'channel:1', detailRows: otherRows },
    file('/a.xlsx', [[2, '2026-12-01', '123', 'USD', '10', ''], [3, '2026-12-02', '123', 'USD', '5', '']], { scope: 'channel:1' })
  ], { hasBalance: () => false }).dropPlan;
  assert.deepEqual(plan(map(other)), [[], []]);
  assert.deepEqual(plan(map(write('same.xls', [['123', 'USD', '20261201', '9', '', '']]))), [[], [2]]);
});

test('本金与手续费合并成净额：手续费子行的币种是读不准的长数字时，净额行同样提示、不去掉（与不合并时一致）', async (t) => {
  // release/v3.2.26 集成审查第 3 轮：合并行的长数字标记此前只跟随代表行，手续费子行币种列的标记丢失，净额照常被去掉
  const JSZip = require('jszip');
  const XLSX = require('xlsx');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'single-date-merged-long-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const headers = ['Account', 'Ccy', 'Date', 'In', 'Out', 'FeeCcy'];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    headers,
    ['AB1', 'USD', '20261201', 100, 10, 1111],
    ['AB1', 'USD', '20261202', 5, 1, 'USD']
  ]), 'Sheet1');
  const zip = await JSZip.loadAsync(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.ok(sheetXml.includes('<v>1111</v>'));
  // 文件里只存了近似值（指数写法），读不出原来的 19 位数字
  zip.file('xl/worksheets/sheet1.xml', sheetXml.replace('<v>1111</v>', '<v>6.2220212345678899E+18</v>'));
  const filePath = path.join(dir, 'merged.xlsx');
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
  const splitRowOf = (overrides) => ({
    seqNo: 1, rowStatus: 'completed', currencySourceField: 'Ccy', creditSourceField: '', debitSourceField: '',
    amountSourceField: '', mergedGroupSeq: null, isFeeBill: false, ...overrides
  });
  const generate = (merged) => {
    const rows = buildMappedRows({
      inputFilePath: filePath,
      orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', 'Debit Amount'],
      mappingByField: { MerchantId: 'Account', Currency: 'Ccy', BillDate: 'Date', 'Credit Amount': 'In', 'Debit Amount': 'Out' },
      expectedSourceHeaders: headers,
      // 按字段值过滤账单时拆分行的币种按币种映射表规范化：手续费的 19 位数值别名映射到 USD，才能与本金合并
      currencyMappings: [{ englishCode: 'USD', aliases: ['6222021234567890000'] }],
      billSplitMerge: {
        enabled: true,
        reuseModuleMapping: true,
        billSplitMappingByTargetField: {},
        billSplitRows: [
          splitRowOf({ seqNo: 1, creditSourceField: 'In', mergedGroupSeq: merged ? 1 : null }),
          splitRowOf({ seqNo: 2, currencySourceField: 'FeeCcy', debitSourceField: 'Out', mergedGroupSeq: merged ? 1 : null })
        ],
        billSplitAmountRules: [],
        signedAmountSourceField: '',
        signedAmountTargetSeqNos: [],
        byFieldAmountTargetSeqNos: [],
        feeAmountFormula: null,
        rowFilterRules: [{ seq: 1, conditions: [{ field: 'Account', op: '等于', value: 'AB1' }] }]
      },
      singleDateFilter: () => true
    });
    rows.singleDateFilter = { bankName: '测试银行', usesBalance: true, droppedRows: [] };
    return rows;
  };
  const longNumberCells = (rows) => rows.issues
    .filter((issue) => issue.type === 'long-number-unverified')
    .map((issue) => [issue.rowNumber, issue.cells.map((cell) => [cell.sourceField, cell.targetFields])]);
  const planOf = (rows) => scanSingleDateRows([{ filePath, detailRows: rows }], {
    hasBalance: ({ billDate }) => billDate === '2026-12-01'
  }).dropPlan;

  const separate = generate(false);
  assert.deepEqual(longNumberCells(separate), [[2, [['FeeCcy', ['Currency']]]]]);
  assert.deepEqual(planOf(separate), [[]]);
  const merged = generate(true);
  assert.deepEqual(merged.slice(1).map((cells) => cells.slice(1)), [['USD', '20261201', '90', ''], ['USD', '20261202', '4', '']]);
  assert.deepEqual(longNumberCells(merged), [[2, [['FeeCcy', ['Currency']]]]], '净额行的币种同样提示读不准');
  assert.deepEqual(planOf(merged), [[]], '净额那一行不去掉');
});
