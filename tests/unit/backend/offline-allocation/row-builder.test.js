'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const XLSX = require('xlsx');

const { loadCurrencyMappings } = require('../../../../src/backend/file-service');
const { FIELDS, defaultMappings } = require('../../../../src/backend/offline-allocation/definitions');
const { validateTemplateSettings } = require('../../../../src/backend/offline-allocation/mappings');
const { buildAllocationRows } = require('../../../../src/backend/offline-allocation/row-builder');

const HEADERS = ['Date', 'Ref', 'Debit Account', 'Credit Account', 'Debit', 'Credit', 'Currency', 'Details'];
const CURRENCIES = loadCurrencyMappings(path.join(__dirname, '../../../../assets/币种映射表.xlsx'));
const FEATURE_REF = '\u0000__FEATURE_FILTER__:1';

function workFile(t, rows, name = 'bill.xlsx', patch = () => {}, otherSheets = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-allocation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, name);
  if (name.endsWith('.csv')) fs.writeFileSync(filePath, rows.map((row) => row.join(',')).join('\n'));
  else {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    patch(sheet);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
    Object.entries(otherSheets).forEach(([sheetName, data]) => XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(data), sheetName));
    XLSX.writeFile(workbook, filePath);
  }
  return filePath;
}

function template(mapped = {}, extra = {}) {
  const mappings = defaultMappings().map((mapping) => {
    const value = mapped[mapping.field];
    if (value === undefined) return mapping;
    return typeof value === 'string' ? { ...mapping, mode: 'column', sources: [value] } : { ...mapping, ...value };
  });
  return {
    headers: HEADERS, featureFilters: [], rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto', accountMappings: [], allocationStrategies: [], ...extra, mappings
  };
}

const BASE = {
  trade_time: 'Date', channel_serial_no: 'Ref', payer_account: 'Debit Account', payee_account: 'Credit Account',
  payment_amount: { mode: 'concat', sources: ['Debit', 'Credit'] }, payment_currency: 'Currency',
  receipt_amount: { mode: 'logic', sources: ['Credit', 'Debit'] }, receipt_currency: 'Currency', business_date: 'Date', remark: 'Details'
};
const build = (filePath, tpl) => buildAllocationRows({ filePath, template: tpl, currencyMappings: CURRENCIES });
const pick = (values, ...keys) => keys.map((key) => values[FIELDS.findIndex((field) => field.key === key)]);

test('一行账单出一行调拨单：前导零与长账号不变，日期只到日，付款方式默认线下', (t) => {
  const filePath = workFile(t, [
    HEADERS,
    ['18/12/2026 10:20', '000123', '0012345678901234567890', '998877', '1,250.00', '', 'usd', 'A'],
    [46374.5, 'R2', '0099', '1234567890123456', '', 88.1, '新加坡元', 'B']
  ]);
  const built = build(filePath, template(BASE));
  assert.equal(built.problemCount, 0);
  assert.equal(built.rows.length, 2);
  assert.deepEqual(
    pick(built.rows[0].values, 'payment_method', 'channel_serial_no', 'trade_time', 'payer_account', 'payment_amount', 'receipt_amount', 'payment_currency', 'business_date'),
    ['线下', '000123', '2026-12-18', '0012345678901234567890', '1250', '1250', 'USD', '2026-12-18']
  );
  assert.deepEqual(pick(built.rows[1].values, 'trade_time', 'payee_account', 'payment_amount', 'payment_currency'), ['2026-12-18', '1234567890123456', '88.1', 'SGD']);
  assert.deepEqual(built.rows.map((row) => row.sourceRowNumber), [2, 3]);
  assert.deepEqual(built.notices, []);
});

test('付款方式可改线上，固定值逐行写入，特征值与逻辑取值里的特征值按筛选条件取', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', '', '1', '2', '5', '', 'USD', 'TT AB123456 X'], ['2026-12-18', 'R9', '1', '2', '6', '', 'USD', 'none']]);
  const featureFilters = [{ id: '1', name: '流水', sourceField: 'Details', separator: 'space', length: 8, letterPrefixCount: 2, digitsOnly: true }];
  const built = build(filePath, template({
    ...BASE,
    payment_method: { value: '线上' },
    clearing_mode: { mode: 'fixed', value: 'SHA' },
    channel_serial_no: { mode: 'logic', sources: [FEATURE_REF, 'Ref'] },
    remark: { mode: 'feature', sources: ['1'] }
  }, { featureFilters }));
  assert.deepEqual(built.rows.map((row) => pick(row.values, 'payment_method', 'clearing_mode', 'channel_serial_no', 'remark')), [
    ['线上', 'SHA', 'AB123456', 'AB123456'], ['线上', 'SHA', 'R9', '']
  ]);
  assert.deepEqual(built.notices.map(({ kind, count }) => [kind, count]), [['feature-missing', 1]]);
});

// v3.2.35 部分值特征值：第 N 位取到末尾；不足 N 位留空并提示，作为逻辑取值候补时取下一个候补。
test('部分值特征值：按起始位截取单元格原文（前导零不丢），不足位数留空并提示、逻辑取值取下一个候补', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', 'R1', '1', '2', '5', '', 'USD', 'TT-00123 / X'], ['2026-12-18', 'R9', '1', '2', '6', '', 'USD', 'TT']]);
  const featureFilters = [{ id: '1', name: '尾号', sourceField: 'Details', separator: 'partial', length: null, letterPrefixCount: null, digitsOnly: false, sample: '', partialStart: 4 }];
  const built = build(filePath, template({
    ...BASE, channel_serial_no: { mode: 'logic', sources: [FEATURE_REF, 'Ref'] }, remark: { mode: 'feature', sources: ['1'] }
  }, { featureFilters }));
  assert.deepEqual(built.rows.map((row) => pick(row.values, 'channel_serial_no', 'remark')), [['00123 / X', '00123 / X'], ['R9', '']]);
  assert.deepEqual(built.notices.map(({ kind, count }) => [kind, count]), [['feature-missing', 1]]);
});

test('账户映射只作用于两个账户列，忽略账号里的空格；查不到保留原值并提示', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', '0012 34', '0012 34', '77', '5', '', 'USD', '']]);
  const built = build(filePath, template(BASE, { accountMappings: [{ billAccount: '001234', officeAccount: 'MO-01' }] }));
  assert.deepEqual(pick(built.rows[0].values, 'channel_serial_no', 'payer_account', 'payee_account'), ['0012 34', 'MO-01', '77']);
  assert.deepEqual(built.notices.map(({ kind, label, samples }) => [kind, label, samples]), [['account-unmapped', '收款账户（卡号）', ['77']]]);
});

// v3.2.34 调拨策略表（资金红线：直接决定付款、收款账户）。
const STRATEGY = { mode: 'strategy' };
const pairs = (...rows) => rows.map(([payerAccount, payeeAccount]) => ({ payerAccount, payeeAccount }));

test('取调拨策略表：用付款账户查收款账户、用收款账户反查付款账户；忽略空格，写出的是表里填的号', (t) => {
  const filePath = workFile(t, [HEADERS,
    ['2026-12-18', 'A', '0012 34', '77', '5', '', 'USD', ''], ['2026-12-18', 'B', '9900', '88', '6', '', 'USD', '']]);
  const allocationStrategies = pairs(['001234', 'MO 01'], ['99 00', '0088']);
  const byPayer = build(filePath, template({ ...BASE, payee_account: STRATEGY }, { allocationStrategies }));
  assert.deepEqual(byPayer.rows.map((row) => pick(row.values, 'payer_account', 'payee_account')), [['0012 34', 'MO 01'], ['9900', '0088']]);
  assert.deepEqual(byPayer.notices, []);
  assert.deepEqual(byPayer.unmappedRequiredFields, []);
  const byPayee = build(filePath, template({ ...BASE, payer_account: STRATEGY }, { allocationStrategies: pairs(['P-1', '77'], ['P-2', '8 8']) }));
  assert.deepEqual(byPayee.rows.map((row) => pick(row.values, 'payer_account', 'payee_account')), [['P-1', '77'], ['P-2', '88']]);
  // 其余列与不用策略表时完全一样。
  const plain = build(filePath, template(BASE));
  const others = (built) => built.rows.map((row) => row.values.filter((_value, index) => !['payer_account', 'payee_account'].includes(FIELDS[index].key)));
  assert.deepEqual(others(byPayer), others(plain));
});

test('取调拨策略表：先经账户映射换算再查，查到的不再换算；对方账户填固定值、逻辑取值时同样用取出来的值查', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', '', '001234', '77', '5', '', 'USD', 'x']]);
  const accountMappings = [{ billAccount: '001234', officeAccount: 'MO-1' }, { billAccount: 'MO-9', officeAccount: 'WRONG' }];
  // 按账单原号 001234 填的行查不到；MO-9 恰好也在账户映射里，不能再换一次。
  const allocationStrategies = pairs(['001234', 'BY-BILL'], ['MO-1', 'MO-9'], ['FIX', 'MO-3']);
  const payees = (payer) => build(filePath, template({ ...BASE, payer_account: payer, payee_account: STRATEGY }, { accountMappings, allocationStrategies }))
    .rows.map((row) => pick(row.values, 'payer_account', 'payee_account'))[0];
  assert.deepEqual(payees('Debit Account'), ['MO-1', 'MO-9']);
  assert.deepEqual(payees({ mode: 'fixed', value: 'FIX' }), ['FIX', 'MO-3']);
  assert.deepEqual(payees({ mode: 'logic', sources: ['Ref', 'Debit Account'] }), ['MO-1', 'MO-9']);
});

test('取调拨策略表：查不到的留空并列出账户号；对方账户为空的只提示为空；按整个账号匹配，不去前导零', (t) => {
  const filePath = workFile(t, [HEADERS,
    ['2026-12-18', 'A', '001234', '', '5', '', 'USD', ''], ['2026-12-18', 'B', '1234', '', '6', '', 'USD', ''],
    ['2026-12-18', 'C', '', '', '7', '', 'USD', ''], ['2026-12-18', 'D', '12345', '', '8', '', 'USD', '']]);
  const built = build(filePath, template({ ...BASE, payee_account: STRATEGY }, { allocationStrategies: pairs(['001234', 'X']) }));
  assert.equal(built.problemCount, 0);
  assert.deepEqual(built.rows.map((row) => pick(row.values, 'payer_account', 'payee_account')), [['001234', 'X'], ['1234', ''], ['', ''], ['12345', '']]);
  assert.deepEqual(built.notices.map(({ kind, label, rowNumbers, samples }) => [kind, label, rowNumbers, samples]), [
    ['strategy-missing', '收款账户（卡号）', [3, 5], []],
    ['blank', '付款账户（卡号）', [4], []],
    ['blank', '收款账户（卡号）', [4], []]
  ]);
  assert.deepEqual(built.missingAccounts, [{ account: '1234', count: 1, rowNumbers: [3] }, { account: '12345', count: 1, rowNumbers: [5] }]);
});

test('取调拨策略表：查不到的账户逐个列出并各带自己的行号，忽略空格后相同的算一个；账户再多也不丢，行号有上限、行数照实', (t) => {
  const bill = (accounts) => workFile(t, [HEADERS, ...accounts.map((account, index) => ['2026-12-18', `R${index}`, account, '', '5', '', 'USD', ''])]);
  const missing = (accounts) => build(bill(accounts), template({ ...BASE, payee_account: STRATEGY }, { allocationStrategies: pairs(['0000', '9000']) })).missingAccounts;
  assert.deepEqual(missing(['1001', '10 01', '1002', '0000', '1003', '1004', '1005', '1006', '1001']).map(({ account, rowNumbers }) => [account, rowNumbers]), [
    ['1001', [2, 3, 10]], ['1002', [4]], ['1003', [6]], ['1004', [7]], ['1005', [8]], ['1006', [9]]
  ]);
  const [only] = missing(Array.from({ length: 30 }, () => '7777'));
  assert.deepEqual([only.count, only.rowNumbers.length, only.rowNumbers.at(-1)], [30, 20, 21]);
  assert.deepEqual(missing(['0000']), []);
});

test('取调拨策略表：数值账号按显示的补零写法查；账户读不出时整批不生成，只报账单列的问题', (t) => {
  const rows = [HEADERS, ['2026-12-18', 'A', 1234, '', '5', '', 'USD', '']];
  const mapped = { ...BASE, payee_account: STRATEGY };
  const padded = workFile(t, rows, 'bill.xlsx', (sheet) => { sheet.C2.z = '00000000'; });
  assert.deepEqual(pick(build(padded, template(mapped, { allocationStrategies: pairs(['1234', 'WRONG'], ['00001234', 'X']) })).rows[0].values, 'payee_account'), ['X']);
  const unreadable = workFile(t, rows, 'bill.xlsx', (sheet) => { sheet.C2.v = 1234.5; });
  const blocked = build(unreadable, template(mapped, { allocationStrategies: pairs(['1234', 'X']) }));
  assert.deepEqual([blocked.rows, blocked.problems.map((problem) => problem.label)], [[], ['付款账户（卡号）']]);
});

test('取调拨策略表：表是空的、用来查的一列有重复时整份不读；没用来查的一列可以重复', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', 'A', '1001', '9001', '5', '', 'USD', '']]);
  const mapped = { ...BASE, payee_account: STRATEGY };
  assert.throws(() => build(filePath, template(mapped)), /「收款账户（卡号）」选择了「取调拨策略表」，但调拨策略表还没有内容/);
  const shared = pairs(['1001', '9001'], ['1002', '9001']);
  assert.deepEqual(pick(build(filePath, template(mapped, { allocationStrategies: shared })).rows[0].values, 'payee_account'), ['9001']);
  assert.throws(() => build(filePath, template({ ...BASE, payer_account: STRATEGY }, { allocationStrategies: shared })),
    /第 2 行与第 1 行的收款账户相同（忽略空格）：9001。这个模板按收款账户查付款账户/);
  assert.throws(() => build(filePath, template(mapped, { allocationStrategies: pairs(['1001', '9001'], ['10 01', '9002']) })), /第 2 行与第 1 行的付款账户相同/);
});

test('过滤账单只留命中的行', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', 'A', '1', '2', '5', '', 'USD', 'IN'], ['2026-12-18', 'B', '1', '2', '6', '', 'USD', 'OUT']]);
  const rowFilter = { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Details', op: '等于', value: 'OUT' }] }] };
  const built = build(filePath, template(BASE, { rowFilter }));
  assert.deepEqual(built.rows.map((row) => row.sourceRowNumber), [3]);
  assert.equal(built.sourceRowCount, 2);
});

// 银行网页导出的账单：表头前有查询说明，末尾有两行打印说明，都从第一列（日期列）写起。
const PRINT_NOTES = [
  ['You may have to adjust the number of columns selected in order to print the report on a single page.'],
  ['Page  1 of 1', '', '', 'Printed on 29/12/2026 at 08:33:11 (GMT+08:00)']
];

test('只有文字的行：末尾的打印说明不生成调拨单，列出行号与文字样例，照常生成其余的行', (t) => {
  const row = ['18/12/2026', 'R1', '001', '002', '5', '', 'USD', 'A'];
  const above = [['Manage Payments'], ['Customer', 'ACME LTD'], []];
  ['bill.xlsx', 'bill.xls', 'bill.csv'].forEach((name) => {
    const built = build(workFile(t, [...above, HEADERS, row, row, ...PRINT_NOTES], name), template(BASE));
    assert.deepEqual([built.problemCount, built.rows.map((item) => item.sourceRowNumber), built.sourceRowCount], [0, [5, 6], 4], name);
    assert.deepEqual(built.notices, [{
      kind: 'text-only', label: '', count: 2, rowNumbers: [7, 8], samples: ['You may have to adjust the number of col…', 'Page  1 of 1 Printed on 29/12/2026 at 08…']
    }], name);
  });
  // 日期取自别的列时，以前会多出空白的调拨单。
  const other = template({ ...BASE, trade_time: 'Details', business_date: 'Details', remark: undefined });
  const built = build(workFile(t, [HEADERS, ['', 'R1', '001', '002', '5', '', 'USD', '18/12/2026'], ...PRINT_NOTES]), other);
  assert.deepEqual([built.problemCount, built.rows.length, built.notices.map(({ kind }) => kind)], [0, 1, ['text-only']]);
  // 整份只有说明、没有交易。
  const empty = build(workFile(t, [HEADERS, ...PRINT_NOTES]), template(BASE));
  assert.deepEqual([empty.problemCount, empty.rows.length, empty.sourceRowCount], [0, 0, 2]);
});

test('只有文字的行：夹在交易中间、写在模板范围外的列、csv 里比表头多一列的同样过滤', (t) => {
  const row = ['2026-12-18', 'R1', '001', '002', '5', '', 'USD', 'A'];
  const built = build(workFile(t, [HEADERS, row, ['', '', '', '', '', '', '', 'continued: invoice settlement'], row]), template(BASE));
  assert.deepEqual([built.problemCount, built.rows.map((item) => item.sourceRowNumber)], [0, [2, 4]]);
  const wide = build(workFile(t, [HEADERS, row, row, ['Note', '', '', '', '', '', '', 'see', 'back page']], 'bill.csv'), template(BASE));
  assert.deepEqual([wide.problemCount, wide.rows.length, wide.notices.map(({ kind }) => kind)], [0, 2, ['text-only']]);
});

test('只有文字的行：带数字、日期或金额的，以及要取金额的列里写着文字的，都不过滤', (t) => {
  const row = ['2026-12-18', 'R1', '001', '002', '5', '', 'USD', 'A'];
  const kinds = (extra, tpl = template(BASE)) => {
    const built = build(workFile(t, [HEADERS, row, extra]), tpl);
    return [built.rows.length, built.problemCount, built.notices.some(({ kind }) => kind === 'text-only')];
  };
  assert.deepEqual(kinds(['Total', '', '', '', '5', '', '', '']), [0, 2, false], '合计行带金额');
  assert.deepEqual(kinds(['', 'Total', '', '', '', '', '', '12']), [2, 0, false], '带数字');
  assert.deepEqual(kinds(['', 'Balance as of', '', '', '', '', '', '2026-12-18']), [2, 0, false], '带日期');
  // 金额按特征值从说明里取：说明有文字，可能就是一笔金额写法认不出的交易。
  const featureFilters = [{ id: '1', name: '金额', sourceField: 'Details', separator: 'space', length: 4, letterPrefixCount: 0, digitsOnly: true }];
  const feature = template({ ...BASE, remark: undefined, payment_amount: { mode: 'logic', sources: ['Debit', FEATURE_REF] } }, { featureFilters });
  assert.equal(kinds(['', '', '', '', '', '', '', 'AMOUNT pending'], feature)[2], false, '金额取自说明');
  assert.equal(kinds(['', 'see note', '', '', '', '', '', ''], feature)[2], true, '说明空着');
  // 金额不取自账单列：看不出这一行有没有金额。
  const fixed = template({ ...BASE, payment_amount: { mode: 'fixed', value: '5' }, receipt_amount: undefined });
  assert.equal(kinds(['', 'see note', '', '', '', '', '', ''], fixed)[2], false, '金额是固定值');
});

test('只有文字的行：日期、金额列空着，但文字填满半行以上的像另一段表头，整批不生成；「过滤账单」去掉的不算', (t) => {
  const row = (date, ref, payer, payee, amount) => [date, ref, payer, payee, amount, '', 'USD', 'A'];
  // 收款、付款两列对调的第二段表头，没写日期、金额的列名
  const second = ['', '流水号', '收款账户', '付款账户', '', '', '交易币种', '备注'];
  const rows = [HEADERS, row('2026-12-27', 'R1', '001', '002', '5'), second, row('2026-12-28', 'R2', '003', '004', '80')];
  ['bill.xlsx', 'bill.csv'].forEach((name) => {
    const built = build(workFile(t, rows, name), template(BASE));
    assert.deepEqual([built.rows.length, built.problems.map((problem) => [problem.rowNumber, problem.label])], [0, [[3, '表头']]], name);
    assert.match(built.problems[0].reason, /像是另一段表头/);
  });
  // csv 里多一列时照旧按列数拦下
  const wide = build(workFile(t, [HEADERS, rows[1], [...second, '分行'], rows[3]], 'bill.csv'), template(BASE));
  assert.deepEqual([wide.rows.length, wide.problems.map((problem) => [problem.rowNumber, problem.label])], [0, [[3, '列数']]]);
  const rowFilter = { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Currency', op: '等于', value: 'USD' }] }] };
  const filtered = build(workFile(t, rows), template(BASE, { rowFilter }));
  assert.deepEqual([filtered.problemCount, filtered.rows.map((item) => item.sourceRowNumber)], [0, [2, 4]]);
  // 金额另从说明里取：说明列写着文字、取不出金额时同样是表头；取得出的是交易行，照旧生成
  const featureFilters = [{ id: '1', name: '金额', sourceField: 'Details', separator: 'space', length: 4, letterPrefixCount: 0, digitsOnly: true }];
  const feature = template({ ...BASE, remark: undefined, payment_amount: { mode: 'logic', sources: ['Debit', FEATURE_REF] } }, { featureFilters });
  const fromDetails = build(workFile(t, rows), feature);
  assert.deepEqual([fromDetails.rows.length, fromDetails.problems.map((problem) => [problem.rowNumber, problem.label])], [0, [[3, '表头']]]);
  const trade = ['', '转账', '甲公司', '乙公司', '', '', '美元', 'AMOUNT 1234 pending'];
  const kept = build(workFile(t, [HEADERS, rows[1], trade, rows[3]]), feature);
  assert.deepEqual([kept.problemCount, kept.rows.map((item) => item.sourceRowNumber)], [0, [2, 3, 4]]);
  // 差一格不到半行的仍按说明过滤
  const note = build(workFile(t, [HEADERS, rows[1], ['', '说明一', '说明二', '说明三', '', '', '', ''], rows[3]]), template(BASE));
  assert.deepEqual([note.problemCount, note.rows.length, note.notices.map(({ kind }) => kind)], [0, 2, ['text-only']]);
});

test('只有文字的行：像表头的不过滤，有错误值、没有结果的公式的不过滤', (t) => {
  const row = ['2026-12-18', 'R1', '001', '002', '5', '', 'USD', 'A'];
  const swapped = ['Date', 'Ref', 'Credit Account', 'Debit Account', 'Credit', 'Debit', 'Currency', 'Details'];
  assert.throws(() => build(workFile(t, [HEADERS, row, swapped, row, ...PRINT_NOTES]), template(BASE)), /第 3 行像是另一段表头/);
  const amountText = ['', '', 'Payee', 'Payer', 'Amount', '', '', ''];
  assert.throws(() => build(workFile(t, [HEADERS, row, amountText, row]), template(BASE)), /第 3 行像是另一段表头/);
  // 只填了几格的表头：日期、金额列都空着，但写着两个模板列名。
  const partial = build(workFile(t, [HEADERS, row, ['', '', 'Credit Account', 'Debit Account', '', '', '', '']]), template(BASE));
  assert.deepEqual([partial.rows.length, partial.notices.some(({ kind }) => kind === 'text-only')], [2, false]);
  const note = ['Note', '', '', '', '', '', '', ''];
  [{ t: 'e', v: 42, w: '#N/A' }, { t: 'z', f: 'A1' }].forEach((cell) => {
    const built = build(workFile(t, [HEADERS, row, note], 'bill.xlsx', (sheet) => { sheet.C3 = cell; }), template(BASE));
    assert.equal(built.notices.some(({ kind }) => kind === 'text-only'), false, cell.t);
    assert.deepEqual([built.rows.length, built.problems[0].rowNumber], [0, 3], cell.t);
  });
});

test('整批不生成：日期认不出、金额不是数字、一格两个金额、错误值，逐条给出行号与列名', (t) => {
  const filePath = workFile(t, [
    HEADERS,
    ['not a date', '1', '1', '2', '5', '', 'USD', ''],
    ['2026-12-18', '2', '1', '2', 'abc', '', 'USD', ''],
    ['2026-12-18', '3', '1', '2', '5', '6', 'USD', ''],
    ['2026-12-18', '4', '1', '2', '5', '', 'USD', '']
  ], 'bill.xlsx', (sheet) => { sheet.C5 = { t: 'e', v: 42, w: '#N/A' }; });
  const built = build(filePath, template({ ...BASE, business_date: undefined, receipt_amount: undefined }));
  assert.deepEqual(built.rows, []);
  assert.deepEqual(built.problems.map(({ rowNumber, label }) => [rowNumber, label]), [
    [2, '交易时间'], [3, '付款金额'], [4, '付款金额'], [5, '付款账户（卡号）']
  ]);
  assert.match(built.problems[2].reason, /2 个金额：5、6/);
  assert.match(built.problems[3].reason, /#N\/A/);
});

test('照常生成但提示：空白、0、负数、认不出的币种；一列 0 一列有值时取有值的', (t) => {
  const filePath = workFile(t, [
    HEADERS,
    ['', '1', '', '2', '-5', '', 'USD', ''],
    ['2026-12-18', '2', '1', '2', '0', '0.00', 'XBT', ''],
    ['2026-12-18', '3', '1', '2', '0.00', '7', 'USD', '']
  ]);
  const built = build(filePath, template({ ...BASE, receipt_amount: undefined, receipt_currency: undefined }));
  assert.equal(built.problemCount, 0);
  assert.deepEqual(built.rows.map((row) => pick(row.values, 'payment_amount')[0]), ['-5', '0', '7']);
  assert.deepEqual(new Set(built.notices.map(({ kind, label }) => `${kind}:${label}`)), new Set([
    'blank:交易时间', 'blank:付款账户（卡号）', 'negative:付款金额', 'zero:付款金额', 'currency-unknown:付款币种'
  ]));
  assert.deepEqual(built.unmappedRequiredFields, ['收款金额', '收款币种']);
});

test('其余工作表有内容时列出来，空工作表不提示', (t) => {
  const row = ['2026-12-18', '1', '1', '2', '5', '', 'USD', ''];
  const late = [...Array.from({ length: 250 }, () => []), ['EUR total']];
  for (const name of ['bill.xlsx', 'bill.xls']) {
    const filePath = workFile(t, [HEADERS, row], name, () => {}, { EUR: [HEADERS, row], Blank: [], Late: late });
    const built = build(filePath, template(BASE));
    assert.equal(built.rows.length, 1);
    assert.deepEqual(built.unreadSheets, { readSheet: 'Sheet1', names: ['EUR', 'Late'] });
  }
  assert.equal(build(workFile(t, [HEADERS, row], 'single.xlsx', () => {}, { Blank: [] }), template(BASE)).unreadSheets, null);
});

test('同一列的日、月先后对不上时提示可能读反；设置正确或看不出时不提示', (t) => {
  const bill = (...dates) => workFile(t, [HEADERS, ...dates.map((date, index) => [date, String(index), '1', '2', '5', '', 'USD', ''])]);
  const orderNotices = (filePath, extra) => build(filePath, template({ ...BASE, business_date: undefined }, extra)).notices
    .filter((notice) => notice.kind === 'date-order').map(({ label, count, rowNumbers }) => ({ label, count, rowNumbers }));
  const monthFirst = bill('12/11/2026', '12/14/2026', '12/10/2026 08:00', '12/12/2026');
  assert.deepEqual(orderNotices(monthFirst), [{ label: '交易时间', count: 2, rowNumbers: [2, 4] }]);
  assert.deepEqual(orderNotices(monthFirst, { dateFormat: 'MDY' }), []);
  assert.equal(orderNotices(bill('11/12/2026', '14/12/2026'), { dateFormat: 'MDY' }).length, 1);
  assert.deepEqual(orderNotices(bill('11/12/2026', '14/12/2026', '2026-12-09')), []);
  assert.deepEqual(orderNotices(bill('12/14/2026', '12/15/2026')), []);
});

test('CSV 账单的长账号与前导零按原文', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', '00045', '00123456789012345678', '2', '5.10', '', 'USD', 'x']], 'bill.csv');
  const built = build(filePath, template(BASE));
  assert.deepEqual(pick(built.rows[0].values, 'channel_serial_no', 'payer_account', 'payment_amount'), ['00045', '00123456789012345678', '5.1']);
});

// release/v3.2.33 PR #282 审查：日期列存的是日期序号、显示格式补零（000000）时，曾按显示的 040312 认成 2004-03-12；46374 显示成 046374 被当成认不出。
test('日期列是日期序号时按存的那一天认，与补零的显示格式无关', (t) => {
  const bill = (serial) => workFile(t, [HEADERS, [serial, 'R1', '1', '2', 5, '', 'USD', '']], 'bill.xlsx', (sheet) => { sheet.A2.z = '000000'; });
  for (const [serial, date] of [[40312, '2010-05-14'], [46374, '2026-12-18']]) {
    const built = build(bill(serial), template(BASE));
    assert.deepEqual([built.problems, built.rows.map(({ values }) => pick(values, 'trade_time', 'business_date'))], [[], [[date, date]]], String(serial));
  }
});

test('数值账号按单元格显示取值：补零、分段显示的账号查到自己的映射，不落到去零后的另一条；加了前缀等说不准的不生成', (t) => {
  const accountMappings = [{ billAccount: '00001234', officeAccount: 'MO-PADDED' }, { billAccount: '1234', officeAccount: 'MO-SHORT' }];
  const bill = (format, account = 1234) => workFile(t, [HEADERS, ['2026-12-18', '1', account, '2', 5, '', 'USD', '']], 'bill.xlsx', (sheet) => {
    if (format) sheet.C2.z = format;
  });
  const payer = (filePath, extra) => pick(build(filePath, template(BASE, extra)).rows[0].values, 'payer_account')[0];
  assert.equal(payer(bill('000000')), '001234');
  assert.equal(payer(bill('0000 0000')), '0000 1234');
  assert.equal(payer(bill('0000 0000'), { accountMappings }), 'MO-PADDED');
  assert.equal(payer(bill(''), { accountMappings }), 'MO-SHORT');
  assert.equal(payer(bill('#,##0.00'), { accountMappings }), 'MO-SHORT');
  assert.match(build(bill('"AC"0000'), template(BASE)).problems[0].reason, /按单元格格式显示为「AC1234」/);
  assert.match(build(bill('', 1234.5), template(BASE)).problems[0].reason, /带小数的数值/);
});

test('补零显示与原文逐位对不上、或叠加条件格式时，不按其中一种去查账户映射', async (t) => {
  const long = workFile(t, [HEADERS, ['2026-12-18', '1', 1, '2', 5, '', 'USD', '']], 'bill.xlsx', (sheet) => {
    sheet.C2 = { t: 'n', v: '12345678901234567', z: '0000 0000 0000 0000 0000' };
  });
  const accountMappings = [{ billAccount: '00012345678901234568', officeAccount: 'MO-ROUND' }];
  const rounded = build(long, template(BASE, { accountMappings }));
  assert.deepEqual([rounded.rows.length, rounded.problems[0].label], [0, '付款账户（卡号）']);

  const conditional = async (numFmt) => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.addRows([HEADERS, ['2026-12-18', '1', 1234, '2', 5, '', 'USD', '']]);
    if (numFmt) sheet.getCell('C2').numFmt = numFmt;
    sheet.addConditionalFormatting({ ref: 'C2:C2', rules: [{ type: 'expression', priority: 1, formulae: ['TRUE'], style: { numFmt: '"AC"0' } }] });
    const filePath = workFile(t, [HEADERS]);
    await workbook.xlsx.writeFile(filePath);
    return build(filePath, template(BASE));
  };
  assert.match((await conditional('00000000')).problems[0].reason, /显示为「00001234」，但样式或条件格式可能改变/);
  const plain = await conditional('');
  assert.deepEqual([pick(plain.rows[0].values, 'payer_account'), plain.notices.map(({ kind }) => kind)], [['1234'], ['account-format']]);
});

test('显示说不准的账号参与过滤时，先报问题，不静默去掉这一行', async (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', '1', 1234, '2', 5, '', 'USD', 'OUT'], ['2026-12-18', '1', 1234, '2', 5, '', 'USD', 'OUT']]);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.getWorksheet('Sheet1');
  sheet.getCell('C2').numFmt = '00000000';
  sheet.addConditionalFormatting({ ref: 'C2:C2', rules: [{ type: 'expression', formulae: ['TRUE'], priority: 1, style: { numFmt: '0' } }] });
  await workbook.xlsx.writeFile(filePath);
  const rowFilter = { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Debit Account', op: '等于', value: '1234' }] }] };
  const built = build(filePath, template(BASE, { rowFilter }));
  assert.deepEqual([built.rows.length, built.problems.map(({ rowNumber, label }) => [rowNumber, label])], [0, [[2, '过滤账单']]]);
});

test('文件原文无法确认的文字、比数值能表示的还长的金额：用到即不生成', (t) => {
  const escaped = build(workFile(t, [HEADERS, ['2026-12-18', 'ABC_x2026_12', '1', '2', '5', '', 'USD', '']]), template(BASE));
  assert.deepEqual([escaped.rows.length, escaped.problems[0].label], [0, '渠道流水号']);
  assert.match(escaped.problems[0].reason, /账单列「Ref」的单元格文本含 Excel 文本转义写法/);
  const literal = (text) => build(workFile(t, [HEADERS, ['2026-12-18', '1', '1', '2', 5, '', 'USD', '']], 'bill.xlsx', (sheet) => { sheet.E2 = { t: 'n', v: text }; }), template(BASE));
  assert.match(literal('100000000000000.001').problems[0].reason, /15 位有效数字/);
  assert.deepEqual(pick(literal('0.30000000000000004').rows[0].values, 'payment_amount'), ['0.3']);
});

test('日期、时间各一列拼接：Excel 的时间单元格只是时分秒，不影响认日期', (t) => {
  const dateTime = { trade_time: { mode: 'concat', sources: ['Date', 'Details'] }, payment_amount: 'Debit' };
  const day = (date, time) => {
    const built = build(workFile(t, [HEADERS, [date, '1', '1', '2', '5', '', 'USD', time]]), template(dateTime));
    return built.problemCount ? built.problems[0].reason : pick(built.rows[0].values, 'trade_time')[0];
  };
  assert.equal(day(46374, 0.5), '2026-12-18');
  assert.equal(day('2026-12-18', 0), '2026-12-18');
  assert.equal(day('2026-12-18', '12:00'), '2026-12-18');
  assert.match(day('', 0.5), /认不出日期/);
});

test('没有原文可核对的超长数字：只用于过滤、或按补零格式显示时同样不生成', (t) => {
  const long = 12345678901234568;
  const bill = (patch) => workFile(t, [HEADERS, ['2026-12-18', '1', long, '2', 5, '', 'USD', '']], 'bill.xls', patch);
  const rowFilter = { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Debit Account', op: '不等于', value: '12345678901234567' }] }] };
  const filtered = build(bill(), template({ ...BASE, payer_account: { mode: 'fixed', value: 'X' } }, { rowFilter }));
  assert.deepEqual(filtered.problems.map(({ rowNumber, label }) => [rowNumber, label]), [[2, '过滤账单']]);
  assert.match(filtered.problems[0].reason, /超长数字/);
  const padded = build(bill((sheet) => { sheet.C2.z = '00000000000000000000'; }), template(BASE));
  assert.deepEqual([padded.rows.length, padded.problems[0].label], [0, '付款账户（卡号）']);
});

test('账单中间另有一段列序不同的表头：整份拒绝并给出行号；相同的表头照常跳过', (t) => {
  const row = ['2026-12-18', '1', '001', '002', '5', '', 'USD', 'OUT'];
  const swapped = [...HEADERS];
  [swapped[2], swapped[3]] = [swapped[3], swapped[2]];
  const rowFilter = { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Details', op: '等于', value: 'OUT' }] }] };
  assert.throws(() => build(workFile(t, [HEADERS, row, swapped, row]), template(BASE, { rowFilter })), /第 3 行像是另一段表头/);
  assert.deepEqual(build(workFile(t, [HEADERS, row, HEADERS, row]), template(BASE)).rows.map((item) => item.sourceRowNumber), [2, 4]);
});

// 六列账单：第二段换了列名和列序，付款、收款两列对调。
const SIX = ['Type', 'Date', 'From', 'To', 'CCY', 'Amt'];
const SIX_MAPPED = { trade_time: 'Date', payer_account: 'From', payee_account: 'To', payment_amount: 'Amt', payment_currency: 'CCY' };
const equalsRule = (field, value) => ({ enabled: true, rules: [{ seq: 1, conditions: [{ field, op: '等于', value }] }] });

test('另一段表头：列名、列序都换了也认得出，即使会被过滤掉；在第一段位置时同样拒绝', (t) => {
  const first = ['OUT', '2026-12-18', '001', '002', 'USD', 100];
  const second = ['OUT', '2026-12-19', '004', '003', 'USD', 101];
  const tpl = template(SIX_MAPPED, { headers: SIX, rowFilter: equalsRule('Type', 'OUT') });
  ['bill.xlsx', 'bill.xls', 'bill.csv'].forEach((name) => {
    [
      ['Type', 'Value Date', 'Payee', 'Payer', 'Currency', 'Amount'],
      ['Kind', 'Value Date', 'Payee', 'Payer', 'Currency', 'Amount'],
      ['Kind', 'Value Date', 'Payee', 'Payer', 'Amount'],
      ['Kind', 'Value Date', 'Payee', 'Payer', 'Currency', 'ISO 20022 Reference']
    ].forEach((header) => assert.throws(() => build(workFile(t, [SIX, first, header, second], name), tpl), /第 3 行像是另一段表头/, `${name} ${header}`));
    assert.throws(() => build(workFile(t, [['Type', 'Value Date', 'To', 'From', 'CCY', 'Amount'], second, SIX, first], name), tpl), /第 1 行像是另一段表头/, name);
  });
});

test('另一段表头：工作表从中间的列开始时同样认得出', (t) => {
  const tpl = template(SIX_MAPPED, { headers: SIX });
  const rows = [SIX, ['OUT', '2026-12-18', '001', '002', 'USD', 100], ['Kind', 'Value Date', 'Payee', 'Payer', 'Currency', 'Amount'], ['OUT', '2026-12-19', '004', '003', 'USD', 101]];
  const shifted = (list, count) => list.map((row) => [...Array.from({ length: count }), ...row]);
  [1, 2].forEach((count) => ['bill.xlsx', 'bill.xls'].forEach((name) => {
    assert.throws(() => build(workFile(t, shifted(rows, count), name), tpl), /第 3 行像是另一段表头/, `${name} ${count}`);
    const single = build(workFile(t, shifted(rows.slice(0, 2), count), name), tpl);
    assert.deepEqual(pick(single.rows[0].values, 'payer_account', 'payment_amount'), ['001', '100'], `${name} ${count}`);
  }));
});

test('另一段表头：只有金额从账单列取时，金额列写着文字、整行没有日期和数字就算，不论填了几格', (t) => {
  const fixed = (value) => ({ mode: 'fixed', value });
  const mapped = { trade_time: fixed('2026-12-18'), payer_account: fixed('1'), payee_account: fixed('2'), payment_amount: 'Amt' };
  [['Type', 'Amt', 'Balance'], ['Type', 'Amt', 'Balance', 'A', 'B', 'C', 'D', 'E']].forEach((headers) => {
    const tpl = template(mapped, { headers, rowFilter: equalsRule('Type', 'OUT') });
    [['', 'Balance', 'Amount'], ['', 'Balance']].forEach((header) => {
      assert.throws(() => build(workFile(t, [headers, ['OUT', 123, 4000], header, ['OUT', 3900, 100]]), tpl), /第 3 行像是另一段表头/, `${headers.length} ${header}`);
    });
  });
});

test('日期、金额列写的是认不出的数字时逐行报问题，不当成另一段表头', (t) => {
  const built = build(workFile(t, [SIX, ['OUT', '31/02/2026', '001', '002', 'USD', 'n/a']]), template(SIX_MAPPED, { headers: SIX }));
  assert.deepEqual(built.problems.map(({ rowNumber, label }) => [rowNumber, label]), [[2, '交易时间'], [2, '付款金额']]);
});

test('第一段表头之前：列名大多对不上的一段不拦，列出没读取的行号；账户摘要不提示', (t) => {
  const row = ['OUT', '2026-12-18', '001', '002', 'USD', 100];
  const tpl = template(SIX_MAPPED, { headers: SIX });
  const above = build(workFile(t, [['Kind', 'Value Date', 'Payee', 'Payer', 'Currency', 'Amount'], ['OUT', '2026-12-19', '004', '003', 'USD', 101], SIX, row]), tpl);
  assert.deepEqual([above.rows.length, above.unreadRowNumbers], [1, [2]]);
  const sixDigits = build(workFile(t, [['Kind', 'Value Date', 'Payee', 'Payer', 'Currency', 'Amount'], ['OUT', '261217', '004', '003', 'USD', '101'], SIX, row]), tpl);
  assert.deepEqual([sixDigits.rows.length, sixDigits.unreadRowNumbers], [1, [2]]);
  const short = build(workFile(t, [['Value Date', 'Description', 'Amount'], ['261217', 'Internal transfer', 125], SIX, row]), tpl);
  assert.deepEqual([short.rows.length, short.unreadRowNumbers], [1, [2]]);
  assert.throws(() => build(workFile(t, [['Type', 'Date', 'To', 'From', 'CCY', 'Amount'], ['OUT', '261217', '004', '003', 'USD', '101'], SIX, row]), tpl), /第 1 行像是另一段表头/);
  const summary = build(workFile(t, [
    ['SCB', 'Statement'], ['Account', '0012345678', 'CCY', 'USD'], ['Date', '2026-12-18', 'Opening', 50], ['Account', 'CCY', 'Opening', 'Closing'], ['0012345678', 'USD', 50, 150], SIX, row
  ]), tpl);
  assert.deepEqual([summary.rows.length, summary.unreadRowNumbers], [1, []]);
});

test('交易行里正好出现列名（类型 Debit、说明 Fee）不当成表头；换行续写的说明行可以过滤掉', (t) => {
  const headers = ['Date', 'Type', 'Description', 'Debit', 'Credit', 'Fee', 'CCY', 'From', 'To'];
  const tpl = template({ trade_time: 'Date', payer_account: 'From', payee_account: 'To', payment_amount: 'Debit', payment_currency: 'CCY' }, {
    headers, rowFilter: equalsRule('Description', 'Transfer')
  });
  const rows = [
    headers,
    ['2026-12-18', 'Debit', 'Fee', 10, 0, 1, 'USD', '001', '002'],
    ['2026-12-18', 'Debit', 'Transfer', 99, 0, 3, 'USD', '001', '002'],
    ['', 'Debit', 'Fee', 10, '', '', '', '', ''],
    ['', 'SCB', 'INTERNAL TRANSFER', '', '', '', '', 'ACME LTD', 'ACME PTE'],
    ['Note', 'pending items excluded', '', '', '', '', '', '', '']
  ];
  ['bill.xlsx', 'bill.xls', 'bill.csv'].forEach((name) => {
    const built = build(workFile(t, rows, name), tpl);
    assert.deepEqual([built.rows.map((row) => row.sourceRowNumber), built.sourceRowCount, built.problemCount], [[3], 5, 0], name);
  });
});

test('列名重复：不论在模板范围内外都提示取的是哪一列', (t) => {
  const row = ['2026-12-18', '1', '1', '2', '5', '', 'USD', ''];
  const outside = build(workFile(t, [['Debit', ...HEADERS], ['450', ...row]]), template(BASE));
  assert.deepEqual(outside.repeatedColumns, [{ name: 'Debit', column: 'F' }]);
  assert.deepEqual(pick(outside.rows[0].values, 'payment_amount'), ['5']);
  assert.deepEqual(build(workFile(t, [['Other', ...HEADERS, 'Other'], ['', ...row, '']]), template(BASE)).repeatedColumns, []);
});

test('拼接金额：借贷分列里的「-」是占位；整列只有「-」时分不清正负，不生成', (t) => {
  const bill = (...amounts) => workFile(t, [HEADERS, ...amounts.map(([debit, credit]) => ['2026-12-18', '1', '1', '2', debit, credit, 'USD', ''])]);
  const only = { ...BASE, receipt_amount: undefined };
  const amounts = (filePath, mapped = only) => build(filePath, template(mapped)).rows.map((row) => pick(row.values, 'payment_amount')[0]);
  assert.deepEqual(amounts(bill(['-', '250.00'], ['30.00', '-'], ['-', '-'])), ['250', '30', '']);
  [250, 0, ''].forEach((amount) => {
    const signed = build(bill(['-', amount]), template(only));
    assert.deepEqual([signed.rows.length, signed.problems[0].label], [0, '付款金额'], String(amount));
    assert.match(signed.problems[0].reason, /「Debit」只有「-」，分不清是负号还是没有金额/);
  });
  assert.deepEqual(amounts(bill(['-', '250.00']), { ...only, payment_amount: { mode: 'logic', sources: ['Debit', 'Credit'] } }), ['250']);
});

test('CSV：带符号、带币种的金额照常读；公式不读；一行比表头多出列时不生成', (t) => {
  const row = (amount, details = 'x') => ['2026-12-18', '1', '1', '2', amount, '', 'USD', details];
  const signed = build(workFile(t, [HEADERS, row('-$100.00'), row('-100.00 USD'), row('+100 USD', '- TRANSFER')], 'bill.csv'), template(BASE));
  assert.deepEqual(signed.rows.map((item) => pick(item.values, 'payment_amount', 'remark')), [['-100', 'x'], ['-100', 'x'], ['100', '- TRANSFER']]);
  assert.match(build(workFile(t, [HEADERS, row('=1+1')], 'bill.csv'), template(BASE)).problems[0].reason, /读不出单元格原文/);
  const split = build(workFile(t, [HEADERS, row('1,234.56')], 'bill.csv'), template(BASE));
  assert.deepEqual([split.rows.length, split.problems[0].label], [0, '列数']);
  // 读取器对公式写法、+/- 这类单元格另有标记，列数按文件里实际的列数算。
  [['2026-12-18', '"=""0002"""', '1', '2', '1', '234.56', '', 'USD', 'x'], row('-$1,234.56')].forEach((cells) => {
    assert.equal(build(workFile(t, [HEADERS, cells], 'bill.csv'), template(BASE)).problems[0].label, '列数', cells.join());
  });
  const signHeaders = [...HEADERS.slice(0, 7), '+/-'];
  ['-', '+', 'DR'].forEach((sign) => {
    const built = build(workFile(t, [signHeaders, row('100', sign)], 'bill.csv'), template({ ...BASE, remark: undefined }, { headers: signHeaders }));
    assert.deepEqual(pick(built.rows[0].values, 'payment_amount'), ['100'], sign);
  });
  assert.deepEqual(pick(build(workFile(t, [HEADERS, [...row('"1,234.56"'), '', '']], 'bill.csv'), template(BASE)).rows[0].values, 'payment_amount'), ['1234.56']);
});

test('只有错误值的行不当成空行；空白公式参与过滤时提示，同一格被几列用到只算一行', (t) => {
  const row = (ref) => ['2026-12-18', ref, '1', '2', '5', '', 'USD', ''];
  const broken = build(workFile(t, [HEADERS, row('1'), ['', '', '', '', 0]], 'bill.xlsx', (sheet) => { sheet.E3 = { t: 'e', v: 42, w: '#N/A' }; }), template(BASE));
  assert.ok(broken.problems.some(({ rowNumber, label, reason }) => rowNumber === 3 && label === '付款金额' && /#N\/A/.test(reason)));
  const blankFormula = (sheet) => { sheet.C3 = { t: 'n', f: 'A99' }; };
  const rowFilter = { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Debit Account', op: '非空值' }] }] };
  const filtered = build(workFile(t, [HEADERS, row('1'), row('2')], 'bill.xlsx', blankFormula), template(BASE, { rowFilter }));
  assert.deepEqual(filtered.rows.map((item) => item.sourceRowNumber), [2]);
  assert.deepEqual(filtered.notices.map(({ kind, count, rowNumbers }) => [kind, count, rowNumbers]), [['blank-formula', 1, [3]]]);
  const reused = build(workFile(t, [HEADERS, row('1'), row('2')], 'bill.xlsx', blankFormula), template({ ...BASE, payee_account: 'Debit Account' }));
  assert.deepEqual(reused.notices.find(({ kind }) => kind === 'blank-formula').rowNumbers, [3]);
  const empty = build(workFile(t, [HEADERS, row('1'), ['', '', 'x']], 'bill.xlsx', blankFormula), template(BASE));
  assert.deepEqual([empty.rows.length, empty.sourceRowCount, empty.notices.map(({ kind }) => kind)], [1, 1, ['blank-formula-row']]);
});

test('汇总行：之后没读的行、说明里只是带汇总字样的行都列出行号；标准的汇总行不提示', (t) => {
  const headers = ['Ref', 'Account', 'Amount'];
  const bill = (...rows) => build(workFile(t, [headers, ['A', '1', '5'], ...rows]), template({ payer_account: 'Account', payment_amount: 'Amount' }, { headers }));
  assert.deepEqual(bill(['总收入笔数：1', '', ''], ['总支出金额', '5', '']).unreadRowNumbers, []);
  assert.deepEqual(bill(['本月总收入金额调整', '2', '45'], ['总收入笔数', '1', ''], ['B', '3', '4']).unreadRowNumbers, [3, 5]);
  // 整段写在模板列的右边：汇总行前后都要列出来。
  assert.deepEqual(bill(['总收入笔数', '1', ''], ['', '', '', 'Ref', 'Account', 'Amount'], ['', '', '', 'C', '9', '8']).unreadRowNumbers, [4, 5]);
  // 汇总行之后读不出的表头、只有公式或错误值的行，同样只提示。
  const after = (row, patch) => build(workFile(t, [headers, ['A', '1', '5'], ['总收入笔数', '1', ''], row], 'bill.xlsx', patch), template({
    payer_account: 'Account', payment_amount: 'Amount'
  }, { headers }));
  [
    [['', '', '', 'Ref', 'Account', 'Amount'], (sheet) => { sheet.F4 = { t: 'e', v: 42, w: '#N/A' }; }],
    [['', '', '', 0], (sheet) => { sheet.D4 = { t: 'n', f: '1+1' }; }],
    [['', '', '', 0], (sheet) => { sheet.D4 = { t: 'e', v: 42, w: '#N/A', f: 'NA()' }; }]
  ].forEach(([row, patch], index) => {
    const built = after(row, patch);
    assert.deepEqual([built.rows.length, built.unreadRowNumbers], [1, [4]], String(index));
  });
  const beside = bill(['', '', '', 'C', '9', '8']);
  assert.deepEqual([beside.rows.length, beside.unreadRowNumbers], [1, [3]]);
});

test('八位数字日期按日在前读：模板选了月在前时提示', (t) => {
  const filePath = workFile(t, [HEADERS, ['09012026', '1', '1', '2', '5', '', 'USD', ''], ['20261218', '2', '1', '2', '5', '', 'USD', '']]);
  const notices = (dateFormat) => build(filePath, template({ ...BASE, business_date: undefined }, { dateFormat })).notices.map(({ kind, rowNumbers }) => [kind, rowNumbers]);
  assert.deepEqual(notices('MDY'), [['date-eight-digits', [2]]]);
  assert.deepEqual(notices('auto'), []);
});

test('公式的计算结果是错误值：用到即不生成，不当成空白去取下一个候补，也不会被过滤掉', (t) => {
  const failing = (sheet) => { sheet.E2 = { t: 'e', v: 7, w: '#DIV/0!', f: '1/0' }; };
  const rows = [HEADERS, ['2026-12-18', '1', '1', '2', 5, 500, 'USD', '']];
  const logic = { ...BASE, payment_amount: { mode: 'logic', sources: ['Debit', 'Credit'] }, receipt_amount: undefined };
  const rowFilter = { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Debit', op: '非空值' }] }] };
  ['bill.xlsx', 'bill.xls'].forEach((name) => {
    const used = build(workFile(t, rows, name, failing), template(logic));
    assert.deepEqual([used.rows.length, used.problems.map(({ label }) => label)], [0, ['付款金额']], name);
    assert.match(used.problems[0].reason, /Excel 错误值 #DIV\/0!/, name);
    assert.deepEqual(build(workFile(t, rows, name, failing), template(logic, { rowFilter })).problems.map(({ label }) => label), ['过滤账单'], name);
  });
});

test('数值的原文比读到的值多几位：金额、账号都不生成', (t) => {
  const bill = (literal) => workFile(t, [HEADERS, ['2026-12-18', '1', '1', '2', 5, '', 'USD', '']], 'bill.xlsx', (sheet) => { sheet.E2 = { t: 'n', v: literal }; });
  ['.12345678900000001E10', '90000000.000000104', '87654321.123456104', '1234567890.0000001', '99000000000000.001', '999999999999.99999', '123456789.00000005', '123456789.0000001'].forEach((literal) => {
    const amount = build(bill(literal), template(BASE));
    assert.match(amount.problems[0]?.reason || '', /15 位有效数字/, literal);
    const account = build(bill(literal), template({ ...BASE, payment_amount: undefined, receipt_amount: undefined, payer_account: 'Debit' }, {
      accountMappings: [{ billAccount: '1234567890', officeAccount: 'MO-1' }, { billAccount: '99000000000000', officeAccount: 'MO-2' }]
    }));
    assert.deepEqual([account.rows.length, account.problems[0]?.label], [0, '付款账户（卡号）'], literal);
  });
  ['0.10000000000002274', '1234.5600000000001', '1.25E+3', '99999999999.99'].forEach((literal) => {
    assert.equal(build(bill(literal), template(BASE)).problemCount, 0, literal);
  });
});

// release/v3.2.33 审查第 1 轮 P1（资金红线）：读取库按 parseFloat 取数值，工作表写法让原文核对失效时，舍入或截断后的数照样通过写出复核。
test('数值的原文无法核对（工作表写法异常）：用到它的金额、账户、日期、过滤都不生成；没用到的不影响', async (t) => {
  const bill = async (change) => {
    const filePath = workFile(t, [HEADERS, [46374, 1, 1, 2, 12.5, '', 'USD', 7]]);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const name = 'xl/worksheets/sheet1.xml';
    const xml = await zip.file(name).async('string');
    const changed = change(xml);
    assert.notEqual(changed, xml);
    zip.file(name, changed);
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    return filePath;
  };
  const only = (field, column, extra = {}) => template({ [field]: column }, extra);
  const problemsOf = (filePath, tpl) => build(filePath, tpl).problems.map(({ label, reason }) => [label, /无法核对它的原文/.test(reason)]);

  // 注释里带标签：读取库可能取到注释里的单元格，整张表的数值都核对不了。
  const commented = await bill((xml) => xml.replace('<v>12.5</v>', '<v>999999999999999.99</v>').replace('</worksheet>', '<!-- <row/> --></worksheet>'));
  assert.deepEqual(problemsOf(commented, only('payment_amount', 'Debit')), [['付款金额', true]]);
  assert.deepEqual(problemsOf(commented, only('payer_account', 'Debit Account')), [['付款账户（卡号）', true]]);
  assert.deepEqual(problemsOf(commented, only('trade_time', 'Date')), [['交易时间', true]]);
  assert.deepEqual(problemsOf(commented, only('payment_currency', 'Currency', {
    rowFilter: { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Details', op: '等于', value: '7' }] }] }
  })), [['过滤账单', true]]);

  // 只有一格的写法异常（带千分位的数值，读取库读成 1）：用到它才拦。
  const grouped = await bill((xml) => xml.replace('<v>12.5</v>', '<v>1,234.56</v>'));
  assert.deepEqual(problemsOf(grouped, only('payment_amount', 'Debit')), [['付款金额', true]]);
  const unused = build(grouped, only('payment_currency', 'Currency'));
  assert.deepEqual([unused.rows.length, unused.problemCount], [1, 0]);
  // 普通注释、前导零、科学计数法核对得了，照常。
  const normal = await bill((xml) => xml.replace('<v>12.5</v>', '<v>1.25E+1</v>').replace('</worksheet>', '<!-- 导出说明 --></worksheet>'));
  const built = build(normal, only('payment_amount', 'Debit'));
  assert.deepEqual([built.problemCount, pick(built.rows[0].values, 'payment_amount')], [0, ['12.5']]);
});

// Date 列是原生日期格（t="d"）的账单；z 为它的数字格式。
async function nativeDateBill(t, isoText, { origin = 'A1', date1904 = false, amount = '<v>12.5</v>', z = 'yyyy-mm-dd' } = {}) {
  const filePath = workFile(t, [], 'bill.xlsx', (sheet) => {
    delete sheet['!ref'];
    XLSX.utils.sheet_add_aoa(sheet, [HEADERS, [46374, 'R1', 'A1', 'A2', 12.5, '', 'USD', 'x']], { origin });
    const address = XLSX.utils.encode_cell({ r: XLSX.utils.decode_cell(origin).r + 1, c: XLSX.utils.decode_cell(origin).c });
    if (z) sheet[address].z = z;
  });
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const change = async (name, from, to) => {
    const xml = await zip.file(name).async('string');
    assert.match(xml, from);
    zip.file(name, xml.replace(from, to));
  };
  await change('xl/worksheets/sheet1.xml', /<c r="([A-Z]+\d+)"([^>]*?)(?: t="n")?><v>46374<\/v>/, `<c r="$1"$2 t="d"><v>${isoText}</v>`);
  await change('xl/worksheets/sheet1.xml', /<v>12\.5<\/v>/, amount);
  if (date1904) await change('xl/workbook.xml', /<workbookPr[^>]*\/>/, '<workbookPr date1904="1"/>');
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
  return filePath;
}

// release/v3.2.33 审查第 2 轮 P2：原生日期格存的是 2026-12-18 这样的原文，不是数值，被当成「原文无法核对的数值」整批拒绝。
test('原生日期格（t="d"）：按原文换算成日期照常生成，两种日期系统、首列不是 A 列都一样；日期不存在的、普通数值核对不了的仍不生成', async (t) => {
  const bill = (isoText, options) => nativeDateBill(t, isoText, options);
  const tpl = template({ trade_time: 'Date', business_date: 'Date', payment_amount: 'Debit' });
  for (const [isoText, options] of [
    ['2026-12-18'], ['2026-12-18T00:00:00'], ['2026-12-18T10:20:30.500Z'], ['2026-12-18', { origin: 'C4' }], ['2026-12-18T23:59:59', { date1904: true }]
  ]) {
    const built = build(await bill(isoText, options), tpl);
    assert.deepEqual([built.problems, built.rows.map(({ values }) => pick(values, 'trade_time', 'business_date', 'payment_amount'))],
      [[], [['2026-12-18', '2026-12-18', '12.5']]], `${isoText} ${JSON.stringify(options || {})}`);
  }
  // 过滤条件用到这一列也照常（按日期序号比较，与普通日期格一致）。
  const filtered = build(await bill('2026-12-18'), { ...tpl, rowFilter: { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Date', op: '非空值', value: '' }] }] } });
  assert.deepEqual([filtered.rows.length, filtered.problemCount], [1, 0]);
  for (const isoText of ['2026-02-30', '2026-12-18T10:20oops', '']) {
    const built = build(await bill(isoText), tpl);
    assert.equal(built.rows.length, 0, isoText);
    assert.ok(built.problems.some(({ label }) => label === '交易时间'), isoText);
  }
  // 同一行里普通数值的原文核对不了：照旧不生成。
  assert.deepEqual(build(await bill('2026-12-18', { amount: '<v>1,234.56</v>' }), tpl).problems.map(({ label }) => label), ['付款金额']);
});

// release/v3.2.33 审查第 3 轮（资金红线）：来源程序把金额、账号列的类型设成日期时，格式可以是常规或普通数字，换算出来的 46374 曾直接写出去。
test('原生日期格不论数字格式是什么都只能当日期：映射到金额、账户时不生成', async (t) => {
  for (const z of ['', '0.00', '#,##0', '000000', 'yyyy-mm-dd']) {
    const filePath = await nativeDateBill(t, '2026-12-18', { z });
    assert.deepEqual(build(filePath, template({ trade_time: 'Date' })).rows.map(({ values }) => pick(values, 'trade_time')[0]), ['2026-12-18'], z);
    for (const [key, label, reason] of [['payment_amount', '付款金额', /是日期，不是金额/], ['payee_account', '收款账户（卡号）', /是日期，无法确认账号/]]) {
      const built = build(filePath, template({ [key]: 'Date' }));
      assert.deepEqual([built.rows.length, built.problems.map((item) => [item.rowNumber, item.label])], [0, [[2, label]]], `${z} ${key}`);
      assert.match(built.problems[0].reason, reason, `${z} ${key}`);
    }
  }
});

// release/v3.2.33 审查第 2 轮自查（资金红线）：欧洲区域的 Excel 会把 1.12 自动改成 12 月 1 日，存的是 46357，曾直接当成金额写出去。
test('金额列里是日期或时间格：整批不生成；金额的各种数字格式照常', (t) => {
  const bill = (name, value, z) => workFile(t, [HEADERS, ['2026-12-18', 'R1', 'A1', 'A2', value, '', 'USD', 'x']], name, (sheet) => { if (z) sheet.E2.z = z; });
  const tpl = template({ trade_time: 'Date', payment_amount: 'Debit' });
  for (const name of ['bill.xlsx', 'bill.xls']) {
    // dd.mm.yyyy 这类用点分隔的写法，读取库给不出显示文本（欧洲区域的默认日期格式）。
    for (const [value, z] of [[46357, 'd-mmm'], [46357, 'yyyy-mm-dd'], [46357.5, 'm/d/yy h:mm'], [0.5, 'h:mm'], [1.5, '[h]:mm:ss'], [46357, 'm"月"d"日"'],
      [46357, 'dd.mm.yyyy'], [46357, 'd.m.yy'], [46357, '[$-407]d. mmm yyyy'], [0.5, 'h.mm']]) {
      const built = build(bill(name, value, z), tpl);
      assert.deepEqual([built.rows.length, built.problems.map(({ rowNumber, label }) => [rowNumber, label])], [0, [[2, '付款金额']]], `${name} ${z}`);
      assert.match(built.problems[0].reason, /格式是日期或时间，不是金额/, `${name} ${z}`);
    }
    for (const z of ['', '0.00', '#,##0.00', '#,##0.00_);[Red](#,##0.00)', '_-* #,##0.00_-;-* #,##0.00_-;_-* "-"??_-;_-@_-', '[$USD] #,##0.00', '[$€-407] #,##0.00', '#,##0.00" DR"', '0.00E+00']) {
      const built = build(bill(name, 1234.5, z), tpl);
      assert.deepEqual([built.problemCount, built.rows.map(({ values }) => pick(values, 'payment_amount')[0])], [0, ['1234.5']], `${name} ${z}`);
    }
  }
  // 只是没用到的列是日期格：不影响；映射到交易时间时照常认日期。
  assert.equal(build(bill('bill.xlsx', 46357, 'd-mmm'), template({ trade_time: 'Date', payer_account: 'Debit Account' })).problemCount, 0);
  for (const name of ['bill.xlsx', 'bill.xls']) {
    assert.deepEqual(pick(build(bill(name, 46357, 'dd.mm.yyyy'), template({ trade_time: 'Debit' })).rows[0].values, 'trade_time'), ['2026-12-01'], name);
  }
});

// release/v3.2.33 审查第 3 轮（资金红线）：日期格显示的文字恰好就是数值（d 格式下的 18）时没认出来，当成金额写了出去；
//   反过来，分段格式里别的段写成时间时，按金额那一段显示的正常金额被整批拒绝。
test('日期格显示的文字恰好等于数值时同样不当成金额、账号；分段格式只看这个数用到的那一段', (t) => {
  const bill = (name, value, z) => workFile(t, [HEADERS, ['2026-12-18', 'R1', 'A1', 'A2', value, '', 'USD', 'x']], name, (sheet) => { sheet.E2.z = z; });
  const outcome = (name, value, z, key) => {
    const built = build(bill(name, value, z), template({ trade_time: 'Date', [key]: 'Debit' }));
    return built.problemCount ? '拒绝' : pick(built.rows[0].values, key)[0];
  };
  const zeroAsTime = '#,##0.00;[Red](#,##0.00);hh:mm';
  for (const name of ['bill.xlsx', 'bill.xls']) {
    for (const [value, z, amount, account] of [
      [18, 'd', '拒绝', '拒绝'], [1, 'd', '拒绝', '拒绝'], [18, '0', '18', '18'],
      [46357, zeroAsTime, '46357', '46357'], [-46357.5, zeroAsTime, '-46357.5', '拒绝'], [0, zeroAsTime, '拒绝', '拒绝'],
      [46357, '[>=1000]0.00;h:mm', '46357', '46357'], [100, '[>=1000]0.00;h:mm', '拒绝', '拒绝'],
      // 第二段没写条件，5 用第二段还是第三段各程序不一样。
      [5, '[>100]0.00;h:mm;0', '拒绝', '拒绝']
    ]) {
      assert.deepEqual([outcome(name, value, z, 'payment_amount'), outcome(name, value, z, 'payer_account')], [amount, account], `${name} ${value} ${z}`);
    }
  }
});

// 把带标记的自定义格式改成只写编号的内置格式：中文版 Excel 的「12月1日」是 58 号、「2026年12月1日」是 31 号，文件里没有格式代码。
//   按标记文字找格式编号：SheetJS 的格式表是全局的，前面用例读过的格式会混进新写的文件，排在第几个、多少号都不固定。
const FORMAT_MARK = 'BUILTIN';
async function useBuiltinFormatId(filePath, id) {
  if (filePath.endsWith('.xlsx')) {
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const styles = await zip.file('xl/styles.xml').async('string');
    const [, customId] = new RegExp(`<numFmt numFmtId="(\\d+)" formatCode="[^"]*${FORMAT_MARK}`).exec(styles);
    zip.file('xl/styles.xml', styles.replace(/<numFmts[\s\S]*?<\/numFmts>/, '').replaceAll(`numFmtId="${customId}"`, `numFmtId="${id}"`));
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    return filePath;
  }
  const container = XLSX.CFB.read(fs.readFileSync(filePath), { type: 'buffer' });
  const entry = XLSX.CFB.find(container, '/Workbook');
  const records = Buffer.from(entry.content);
  const recordsOf = (type) => {
    const found = [];
    for (let offset = 0; offset + 4 <= records.length; offset += 4 + records.readUInt16LE(offset + 2)) {
      if (records.readUInt16LE(offset) === type) found.push(records.subarray(offset + 4, offset + 4 + records.readUInt16LE(offset + 2)));
    }
    return found;
  };
  // FORMAT 记录开头两个字节、XF 记录第 3、4 字节是格式编号。
  const format = recordsOf(0x041E).find((record) => record.toString('latin1').replaceAll('\0', '').includes(FORMAT_MARK));
  const styles = recordsOf(0x00E0).filter((record) => record.readUInt16LE(2) === format.readUInt16LE(0));
  assert.ok(styles.length > 0);
  styles.forEach((record) => record.writeUInt16LE(id, 2));
  entry.content = records;
  fs.writeFileSync(filePath, XLSX.CFB.write(container, { type: 'buffer' }));
  return filePath;
}

test('只写编号的内置日期格式（中文版 Excel 的「12月1日」等）同样不当成金额、账号；只有一格时也认得出', async (t) => {
  const bill = (name, id, values) => useBuiltinFormatId(workFile(t, [HEADERS, ...values.map((value, index) => ['2026-12-18', `R${index}`, 'A1', 'A2', value, '', 'USD', 'x'])], name,
    (sheet) => values.forEach((_value, index) => { sheet[`E${index + 2}`].z = `"${FORMAT_MARK}"0`; })), id);
  for (const name of ['bill.xlsx', 'bill.xls']) {
    for (const id of [27, 30, 31, 57, 58]) {
      const filePath = await bill(name, id, [46357, 46358]);
      assert.deepEqual(build(filePath, template({ payment_amount: 'Debit' })).problems.map(({ rowNumber, label }) => [rowNumber, label]), [[2, '付款金额'], [3, '付款金额']], `${name} ${id}`);
      assert.deepEqual(build(filePath, template({ payer_account: 'Debit' })).problems.map(({ rowNumber, label }) => [rowNumber, label]), [[2, '付款账户（卡号）'], [3, '付款账户（卡号）']], `${name} ${id}`);
      assert.deepEqual(build(filePath, template({ trade_time: 'Debit' })).rows.map(({ values }) => pick(values, 'trade_time')[0]), ['2026-12-01', '2026-12-02'], `${name} ${id}`);
      assert.equal(build(await bill(name, id, [46357]), template({ payment_amount: 'Debit' })).problemCount, 1, `${name} ${id} 只有一格`);
    }
    // 内置的金额格式照常。
    for (const id of [4, 39, 43]) {
      const built = build(await bill(name, id, [1234.5, 1234.5]), template({ payment_amount: 'Debit' }));
      assert.deepEqual([built.problemCount, built.rows.map(({ values }) => pick(values, 'payment_amount')[0])], [0, ['1234.5', '1234.5']], `${name} ${id}`);
    }
  }
});

test('账户列的数字格式读取库显示不出来时整批不生成：不知道账单里写的是补零、分段还是日期', (t) => {
  const tpl = template({ trade_time: 'Date', payer_account: 'Debit Account' });
  for (const name of ['bill.xlsx', 'bill.xls']) {
    for (const z of ['dd.mm.yyyy', '000,000']) {
      const built = build(workFile(t, [HEADERS, ['2026-12-18', 'R1', 46357, 'A2', 100, '', 'USD', 'x']], name, (sheet) => { sheet.C2.z = z; }), tpl);
      assert.deepEqual([built.rows.length, built.problems.map(({ rowNumber, label }) => [rowNumber, label])], [0, [[2, '付款账户（卡号）']]], `${name} ${z}`);
      assert.match(built.problems[0].reason, /是数值 46357，.*无法确认账号，请把该列设为文本格式/, `${name} ${z}`);
    }
  }
});

// release/v3.2.33 审查第 1 轮 P1（资金红线）：引号没关闭时后面的付款被并进前一格，列数对得上、行数无从核对。
test('CSV 引号：没有关闭、或写在文字中间又夹着逗号与换行时整份拒绝，不吞掉后面的付款', (t) => {
  const tpl = template({ payment_amount: 'Amount' }, { headers: ['Date', 'Details', 'Amount'] });
  const csv = (body) => {
    const filePath = workFile(t, [], 'bill.csv');
    fs.writeFileSync(filePath, `Date,Details,Amount\n${body}`);
    return filePath;
  };
  for (const body of [
    '2026-12-18,"付货款,100\n2026-12-19,付运费,200\n2026-12-20,付仓租,300\n',
    '2026-12-18,"付货款",100\n2026-12-19,"付运费,200\n',
    '2026-12-18,5" pipe,100\n2026-12-19,6" pipe,200\n',
    '2026-12-18,"付货款,100\n2026-12-19,"付运费,200\n2026-12-20,付仓租,300\n'
  ]) {
    assert.throws(() => build(csv(body), tpl), (error) => error.code === 'CSV_QUOTE_AMBIGUOUS' && /第 [23] 行/.test(error.message), body);
  }
  const fine = build(csv('2026-12-18,"付货款，含""运费"", 12 月",100\n2026-12-19,="00123",200\n2026-12-20,SALE 2" X",300\n'), tpl);
  assert.deepEqual(fine.rows.map(({ values }) => pick(values, 'payment_amount')[0]), ['100', '200', '300']);
});

test('CSV 列数：千分位被拆开、只有部分行多列时不生成；每行末尾统一多出空列照常读并给出列数', (t) => {
  const headers = ['Date', 'From', 'To', 'Amt', 'Ref'];
  const tpl = template({ trade_time: 'Date', payer_account: 'From', payee_account: 'To', payment_amount: 'Amt' }, { headers });
  const csv = (...rows) => build(workFile(t, [headers, ...rows], 'bill.csv'), tpl);
  const row = (amount, ...rest) => ['2026-12-18', '001', '002', amount, ...rest];
  [[row('5')], [row('5'), row('6', 'B')]].forEach((rows) => assert.equal(csv(...rows).problemCount, 0));
  [[row('1,234.56', '')], [row('1,234.56', ''), row('2,500.00', '')], [row('5', 'A'), row('1,234.56', '')], [row('5', 'A'), row('6', 'B', '')]].forEach((rows) => {
    const built = csv(...rows);
    assert.deepEqual([built.rows.length, built.problems[0]?.label], [0, '列数'], rows.join('|'));
  });
  const trailing = csv(row('5', 'A', ''), row('"1,234.56"', 'B', ''));
  assert.deepEqual([trailing.rows.map(({ values }) => pick(values, 'payment_amount')[0]), trailing.trailingColumns], [['5', '1234.56'], 1]);
  // 比表头少列的行（行末省略了空的 Ref）不参与列数是否一致的判断（release/v3.2.33 审查第 4 轮）。
  for (const rows of [[row('5'), row('6', 'B', '')], [row('6', 'B', ''), row('5')]]) {
    const mixed = csv(...rows);
    assert.deepEqual([mixed.rows.map(({ values }) => pick(values, 'payment_amount')[0]), mixed.problemCount, mixed.trailingColumns],
      [rows.map((cells) => cells[3]), 0, 1], rows.join('|'));
  }
  const unnamed = build(workFile(t, [[...headers, ''], row('5', 'A', 'extra')], 'bill.csv'), tpl);
  assert.deepEqual([unnamed.rows.length, unnamed.problemCount, unnamed.trailingColumns], [1, 0, 0]);
  const hidden = build(workFile(t, [[...headers, ''], row('1,234.56', 'A')], 'bill.csv'), tpl);
  assert.deepEqual(hidden.notices.map(({ kind, rowNumbers }) => [kind, rowNumbers]), [['amount-split', [2]]]);
  // 相邻的两个账号不是被拆开的金额。
  const accounts = csv(['2026-12-18', '123', '456', '"1,234.56"', 'A', ''], ['2026-12-18', '789', '012', '101', 'B', '']);
  assert.deepEqual([accounts.rows.length, accounts.trailingColumns], [2, 1]);
});

// release/v3.2.33 审查第 1 轮 P1（资金红线）：只看相邻两格认不出印度式的三段（12 | 34 | 567.89），后两段又正好落在账户列上，
//   金额写成 12、付款账户写成 34，整批照样生成。
test('CSV 列数：印度式千分位拆成三段以上、小数逗号没加引号、没映射的余额列被拆开时都不生成；末尾另有空列、行末少写空列也一样', (t) => {
  const headers = ['Date', 'CCY', 'Amount', 'Out', 'In', 'Ref', 'Note'];
  const tpl = template({ trade_time: 'Date', payment_currency: 'CCY', payment_amount: 'Amount', receipt_amount: 'Amount', payer_account: 'Out', payee_account: 'In' }, { headers });
  const csv = (...rows) => build(workFile(t, [headers, ...rows], 'bill.csv'), tpl);
  const row = (amount, ...rest) => ['2026-12-17', 'INR', amount, '00111', '00222', ...rest];
  const refused = (built, name) => assert.deepEqual([built.rows.length, built.problems[0]?.label], [0, '列数'], name);
  for (const amount of ['12,34,567.89', '1,23,45,678.90', '-12,34,567.89', '(12,34,567.89)', 'INR 12,34,567.89', '12,34,567.89 INR', '1,234,567.89', '12,34,567']) {
    refused(csv(row(amount, '', '')), amount);
    refused(csv(row(amount, '', '', '')), `${amount}，末尾另有一个空列`);
    refused(csv(row(amount, '')), `${amount}，行末少写一个空列`);
  }
  for (const amounts of [['1234,56', '99,10'], ['1.234,56', '0,50'], ['-1234,5', '1234,56 INR'], ['(1234,56)', '(7,00)']]) refused(csv(...amounts.map((amount) => row(amount, '', ''))), amounts.join(' / '));

  // 全部不足 1 的也一样：付款金额会读成 0，收款账号读成小数部分（release/v3.2.33 审查第 2 轮 P1，资金红线）。
  for (const amounts of [['0,56'], ['0,01', '0,50'], ['-0,56', '0,00'], ['(0,56)'], ['0,5 EUR']]) {
    refused(csv(...amounts.map((amount) => row(amount, '', ''))), amounts.join(' / '));
    assert.deepEqual(csv(...amounts.map((amount) => row(amount, ''))).notices.map(({ kind, rowNumbers }) => [kind, rowNumbers]).filter(([kind]) => kind === 'amount-split'),
      [['amount-split', amounts.map((_amount, index) => index + 2)]], `${amounts.join(' / ')}，行末少写一个空列`);
  }

  // 没有映射的余额列在前面，被拆开后每一列都错位。
  const withBalance = ['Date', 'Balance', 'CCY', 'Amount', 'Out', 'In', 'Ref', 'Note'];
  const balanceTemplate = template({ trade_time: 'Date', payment_currency: 'CCY', payment_amount: 'Amount', payer_account: 'Out', payee_account: 'In' }, { headers: withBalance });
  refused(build(workFile(t, [withBalance, ['2026-12-17', '1,23,456.78', 'INR', '100', '00111', '00222', '', '']], 'bill.csv'), balanceTemplate), '余额列');

  // 加了引号的照常，列数统一多出的空列只提示；整数金额后面是别的内容、或只有个别行像小数的不算。
  const quoted = csv(row('"12,34,567.89"', 'R1', '', ''), row('"1234.56"', 'R2', '', ''));
  assert.deepEqual([quoted.rows.map(({ values }) => pick(values, 'payment_amount', 'payer_account')), quoted.trailingColumns], [[['1234567.89', '00111'], ['1234.56', '00111']], 1]);
  const codes = ['Date', 'CCY', 'Amount', 'Code', 'Out', 'In'];
  const codeTemplate = template({ trade_time: 'Date', payment_currency: 'CCY', payment_amount: 'Amount', payer_account: 'Out', payee_account: 'In' }, { headers: codes });
  const plain = build(workFile(t, [codes, ['2026-12-17', 'JPY', '100', '12', 'A1', 'A2', ''], ['2026-12-17', 'JPY', '250.5', '13', 'A1', 'A2', '']], 'bill.csv'), codeTemplate);
  assert.deepEqual([plain.rows.length, plain.problemCount, plain.trailingColumns, plain.notices], [2, 0, 1, []]);
  // 金额与后面的代码各自加了引号，本来就是两列（审查第 2 轮 P2）；没加引号时分不清，照旧不生成。
  const coded = (...amounts) => build(workFile(t, [codes, ...amounts.map((amount, index) => ['2026-12-17', 'JPY', ...amount, 'A1', `B${index}`, ''])], 'bill.csv'), codeTemplate);
  const separate = coded(['"100"', '"12"'], ['"250"', '"13"']);
  assert.deepEqual([separate.rows.map(({ values }) => pick(values, 'payment_amount', 'payee_account')), separate.problemCount, separate.trailingColumns, separate.notices],
    [[['100', 'B0'], ['250', 'B1']], 0, 1, []]);
  refused(coded(['100', '12'], ['250', '13']), '没加引号');
});

test('CSV 金额被拆开、列数又对得上：印度式三段、每一行都像小数逗号、拼回去明显更一致的只提示，不影响生成', (t) => {
  const headers = ['Date', 'CCY', 'Amount', 'Out', 'In', 'Ref', 'Note'];
  const tpl = template({ trade_time: 'Date', payment_amount: 'Amount', payer_account: 'Out', payee_account: 'In' }, { headers });
  const noticesOf = (...rows) => build(workFile(t, [headers, ...rows], 'bill.csv'), tpl).notices.map(({ kind, rowNumbers }) => [kind, rowNumbers]);
  const normal = ['2026-12-17', 'INR', '100.5', '00111', '00222', 'R1', ''];
  assert.deepEqual(noticesOf(normal, ['2026-12-17', 'INR', '12,34,567.89', '00111', '00222']), [['amount-split', [3]]]);
  assert.deepEqual(noticesOf(['2026-12-17', 'EUR', '1234,56', '00111', '00222', 'R1'], ['2026-12-17', 'EUR', '99,10', '00111', '00222', 'R2']), [['amount-split', [2, 3]]]);
  // 照原样读，这一行的付款账户是 56、参考号是账号、备注是参考号；拼回去以后与另一行一致。
  assert.deepEqual(noticesOf(normal, ['2026-12-17', 'EUR', '1234,56', '00111', '00222', 'R1']), [['amount-split', [3]]]);
  // 另一行的付款账户同样是短数字：照原样读更一致，不提示。
  assert.deepEqual(noticesOf(['2026-12-17', 'INR', '100.5', '77', '00222', 'R1', ''], ['2026-12-17', 'EUR', '1234', '56', '00222', 'R1', '']), []);
});

test('CSV 金额被拆开、列数又对得上：后面的过滤列错了位，去掉这一行之前先提示', (t) => {
  const headers = ['Date', 'From', 'To', 'Amt', 'Type', 'Ref', 'Note'];
  const tpl = template({ trade_time: 'Date', payer_account: 'From', payee_account: 'To', payment_amount: 'Amt' }, { headers, rowFilter: equalsRule('Type', 'OUT') });
  const onlySmall = build(workFile(t, [headers, ...['0,56', '0,01'].map((amount) => ['2026-12-18', '001', '002', amount, 'OUT', 'R1'])], 'bill.csv'), tpl);
  assert.deepEqual([onlySmall.rows.length, onlySmall.notices.map(({ kind, rowNumbers }) => [kind, rowNumbers])], [0, [['amount-split', [2, 3]]]], '每一行都是不足 1 的小数逗号');
  ['1,234.56', '001,234.56', '-1,234.56'].forEach((amount) => {
    const built = build(workFile(t, [headers, ['2026-12-18', '001', '002', '100', 'OUT', 'R1', ''], ['2026-12-19', '003', '004', amount, 'OUT', 'R2']], 'bill.csv'), tpl);
    assert.deepEqual(built.notices.map(({ kind, rowNumbers }) => [kind, rowNumbers]), [['amount-split', [3]]], amount);
  });
});

// release/v3.2.33 审查第 2 轮自查（资金红线）：被拆开的是前面的余额列，金额列读到余额的后半截（1 | 234.56），行末空列又省略，列数对得上。
test('CSV 前一列被拆开、后半截落在金额或账户列上：提示；前一列本来就是单独的短数字、或原文加了引号的不提示', (t) => {
  const splitRowsOf = (headers, mapped, ...rows) => {
    const built = build(workFile(t, [headers, ...rows], 'bill.csv'), template({ trade_time: 'Date', payer_account: 'From', payee_account: 'To', ...mapped }, { headers }));
    return built.problemCount ? built.problems[0].label : built.notices.filter(({ kind }) => kind === 'amount-split').flatMap(({ rowNumbers }) => rowNumbers);
  };
  const before = ['Date', 'Balance', 'Amount', 'From', 'To', 'Ref', 'Note'];
  const amount = { payment_amount: 'Amount' };
  assert.deepEqual(splitRowsOf(before, amount, ['2026-12-18', '1,234.56', '100', 'A1', 'B1'], ['2026-12-19', '500.00', '200', 'A2', 'B2']), [2]);
  assert.deepEqual(splitRowsOf(before, amount, ['2026-12-18', '12,34,567.89', '100', 'A1', 'B1']), [2], '印度式');
  // 借贷两列：余额后面紧跟着的借方是空的，真正的金额还在更后面；借方有金额时两列都读到数字，本来就不生成。
  const twoColumns = ['Date', 'Balance', 'Debit', 'Credit', 'From', 'To', 'Ref', 'Note'];
  const both = { payment_amount: { mode: 'concat', sources: ['Debit', 'Credit'] } };
  assert.deepEqual(splitRowsOf(twoColumns, both, ['2026-12-18', '1,234.56', '', '100', 'A1', 'B1']), [2]);
  assert.deepEqual(splitRowsOf(twoColumns, both, ['2026-12-19', '1,134.56', '50', '', 'A1', 'B1']), '付款金额');
  // 落在账户列上。
  const after = ['Date', 'Amount', 'Balance', 'From', 'To', 'Ref', 'Note'];
  assert.deepEqual(splitRowsOf(after, amount, ['2026-12-18', '100.00', '1,234.56', 'A1', 'B1'], ['2026-12-19', '100.00', '234.56', 'A1', 'B1']), [2]);
  // 小数逗号：余额与金额都被拆开，每一行都像才算；末尾的空列写全时多出两列，不生成。
  const decimal = [['2026-12-18', '5000,25', '1234,50', 'A1', 'B1'], ['2026-12-19', '6234,75', '2567,10', 'A2', 'B2']];
  assert.deepEqual(splitRowsOf(before, amount, ...decimal), [2, 3]);
  assert.deepEqual(splitRowsOf(before, amount, ...decimal.map((row) => [...row, '', ''])), '列数');
  assert.deepEqual(splitRowsOf(twoColumns, both, ['2026-12-18', '5000,25', '', '1234,50', 'A1', 'B1'], ['2026-12-19', '6234,75', '', '2567,10', 'A2', 'B2']), [2, 3]);

  // 前一列是序号、后面一格是币种或账号；金额与后一格加了引号：本来就是分开的列。
  const sequence = ['Date', 'No', 'Amount', 'CCY', 'From', 'To'];
  assert.deepEqual(splitRowsOf(sequence, amount, ['2026-12-18', '1', '234.56', 'USD', 'A1', 'B1'], ['2026-12-18', '2', '99', 'USD', 'A1', 'B1']), []);
  assert.deepEqual(splitRowsOf(before, amount, ['2026-12-18', '1', '"234.56"', 'A1', 'B1', 'R1', '']), []);
  assert.deepEqual(splitRowsOf(['Date', 'No', 'Amount', 'Balance', 'From', 'To'], amount, ['2026-12-18', '1', '234.56', '"1,000.00"', 'A1', 'B1']), []);
  assert.deepEqual(splitRowsOf(before, amount, ['2026-12-18', '5000', '25', 'A1', 'B1', 'R1', '', ''], ['2026-12-19', '6000', '10', 'A2', 'B2', 'R2', '', '']), [], '两位整数的金额');
});

// release/v3.2.33 审查第 3 轮（P1 资金红线 3、4，P2 8）。
test('CSV 余额与金额都用小数逗号、金额全部不足 1：不生成；行末空列省略、列数对得上时提示', (t) => {
  const headers = ['Date', 'From', 'To', 'Balance', 'Amount', 'Note', 'Note2'];
  const tpl = template({ trade_time: 'Date', payer_account: 'From', payee_account: 'To', payment_amount: 'Amount' }, { headers });
  const csv = (...rows) => build(workFile(t, [headers, ...rows], 'bill.csv'), tpl);
  const full = csv(['2026-12-18', '001', '002', '5000', '00', '0', '56', '', ''], ['2026-12-19', '003', '004', '4000', '00', '0', '73', '', '']);
  assert.deepEqual([full.rows.length, full.problems.map(({ label }) => label)], [0, ['列数', '列数']]);
  const trimmed = csv(['2026-12-18', '001', '002', '5000', '00', '0', '56'], ['2026-12-19', '003', '004', '4000', '00', '0', '73']);
  assert.deepEqual(trimmed.notices.filter(({ kind }) => kind === 'amount-split').map(({ rowNumbers }) => rowNumbers), [[2, 3]]);
});

test('CSV 前一列被千分位拆开、后移的金额自己加了引号：提示，不再按余额的零头静默生成', (t) => {
  const headers = ['Date', 'From', 'To', 'Balance', 'Amount', 'Note'];
  const tpl = template({ trade_time: 'Date', payer_account: 'From', payee_account: 'To', payment_amount: 'Amount' }, { headers });
  const splitRowsOf = (...rows) => build(workFile(t, [headers, ...rows], 'bill.csv'), tpl).notices
    .filter(({ kind }) => kind === 'amount-split').flatMap(({ rowNumbers }) => rowNumbers);
  const other = ['2026-12-19', '003', '004', '500.00', '"150"'];
  assert.deepEqual(splitRowsOf(['2026-12-18', '001', '002', '1', '234.56', '"100"'], other), [2]);
  assert.deepEqual(splitRowsOf(['2026-12-18', '001', '002', '1', '234.56', '"1,000.00"'], other), [2]);
  assert.deepEqual(splitRowsOf(['2026-12-18', '001', '002', '1', '234.56', '"1,000.00"'], ['2026-12-19', '003', '004', '500.00', '"2,000.00"']), [2]);
  assert.deepEqual(splitRowsOf(['2026-12-18', '001', '002', '7', '"234.56"', 'x'], other), [], '余额本来就是单独的短数字');
});

// release/v3.2.33 审查第 4 轮（资金红线）：后面能拼的列多到占满读法上限、金额补了零、小数逗号拆的是前一列而后移的金额是整数，
//   原先都静默生成错位的金额与账户；一行末尾上万个空列时栈溢出。
test('CSV 前面的数字被拆开：后面能拼的列再多、金额补了零、后移的金额是整数，都逐行提示；上万个尾部空列照常读', (t) => {
  const splitRowsOf = (headers, mapped, ...rows) => {
    const built = build(workFile(t, [headers, ...rows], 'bill.csv'), template(mapped, { headers }));
    return [built.problemCount, built.notices.filter(({ kind }) => kind === 'amount-split').flatMap(({ rowNumbers }) => rowNumbers)];
  };
  const accounts = { trade_time: 'Date', payment_amount: 'Amount', payer_account: 'From', payee_account: 'To' };
  // Note 省略，后面八列三位数两两都能拼。
  assert.deepEqual(splitRowsOf(['Date', 'Amount', 'From', 'To', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'Note'], accounts,
    ['2026-12-18', '1', '234.56', '123456', '654321', '101', '102', '103', '104', '105', '106', '107', '108']), [0, [2]]);
  // 金额 100 补零写成 0000100，加没加引号都一样。
  for (const amount of ['"0000100"', '0000100']) {
    assert.deepEqual(splitRowsOf(['Date', 'Balance', 'Amount', 'To', 'Note'], { trade_time: 'Date', payment_amount: 'Amount', payee_account: 'To' },
      ['2026-12-18', '1', '234.56', amount, '123456']), [0, [2]], amount);
  }
  // 小数逗号拆开的是余额，后移的金额是整数，每一行都像（没有参照）。
  assert.deepEqual(splitRowsOf(['Date', 'Balance', 'Amount', 'From', 'To', 'Note'], accounts,
    ['2026-12-18', '5000', '25', '1000', '123456', '654321'], ['2026-12-19', '4000', '75', '2000', '777777', '888888']), [0, [2, 3]]);
  // 一行末尾一万两千个空列：按统一多出的空列处理，序号 1 与金额 234.56 不当成被拆开的数。
  const headers = ['Date', 'Seq', 'Amount', 'Group'];
  const wide = build(workFile(t, [headers, ['2026-12-18', '1', '234.56', 'A', ...new Array(12000).fill('')]], 'bill.csv'),
    template({ trade_time: 'Date', payment_amount: 'Amount' }, { headers }));
  assert.deepEqual([wide.rows.map(({ values }) => pick(values, 'payment_amount')[0]), wide.problemCount, wide.trailingColumns,
    wide.notices.filter(({ kind }) => kind === 'amount-split')], [['234.56'], 0, 12000, []]);
});

test('CSV 纯数字的付款账户后面是一两位的整数金额：照常生成，不拒绝也不提示', (t) => {
  const headers = ['Date', 'To', 'From', 'Amount', 'Note'];
  const tpl = template({ trade_time: 'Date', payer_account: 'From', payee_account: 'To', payment_amount: 'Amount' }, { headers });
  for (const [first, second] of [['0012345678', '0012345679'], ['12345678', '22345679']]) {
    for (const tail of [['', ''], [''], []]) {
      const built = build(workFile(t, [headers, ['2026-12-18', 'B1', first, '25', ...tail], ['2026-12-19', 'B2', second, '35', ...tail]], 'bill.csv'), tpl);
      assert.deepEqual([built.rows.map(({ values }) => pick(values, 'payer_account', 'payment_amount')), built.problemCount, built.trailingColumns,
        built.notices.filter(({ kind }) => kind === 'amount-split')], [[[first, '25'], [second, '35']], 0, tail.length === 2 ? 1 : 0, []], `${first} ${tail.length}`);
    }
  }
});

test('CSV 币种列：照原样读不是币种、拼回去是认得的币种时有把握，多出列的行按列数不对拦下', (t) => {
  const headers = ['Date', 'From', 'To', 'Amount', 'CCY', 'Note'];
  const tpl = template({ trade_time: 'Date', payer_account: 'From', payee_account: 'To', payment_amount: 'Amount', payment_currency: 'CCY' }, { headers });
  const built = build(workFile(t, [headers, ['2026-12-18', '001', '002', '1234', '56', 'USD', ''], ['2026-12-19', '003', '004', '100', 'USD']], 'bill.csv'), tpl);
  assert.deepEqual([built.rows.length, built.problems.map(({ label, rowNumber }) => [label, rowNumber])], [0, [['列数', 2]]]);
  // 另一行同样在末尾多写了逗号：仍按币种认定这一行被拆开。
  const trailing = build(workFile(t, [headers, ['2026-12-18', '001', '002', '1234', '56', 'USD', ''], ['2026-12-19', '003', '004', '100', 'USD', 'x', '']], 'bill.csv'), tpl);
  assert.deepEqual([trailing.rows.length, trailing.problems.map(({ label, rowNumber }) => [label, rowNumber])], [0, [['列数', 2]]]);
});

test('CSV 的 ="…" 写法：日期、金额按 Excel 显示的内容认，不当成另一段表头', (t) => {
  const built = build(workFile(t, [SIX, ['OUT', '"=""18 Dec 2026"""', '001', '002', 'USD', '"=""USD 100"""']], 'bill.csv'), template(SIX_MAPPED, { headers: SIX }));
  assert.deepEqual([built.problems, built.rows.map(({ values }) => pick(values, 'trade_time', 'payment_amount'))], [[], [['2026-12-18', '100']]]);
});

test('扩展名是 .xls 的文本账单：逗号分隔的拒绝并提示改成 .csv，制表符分隔的照常读', (t) => {
  const headers = ['Date', 'From', 'To', 'Amt', 'Ref'];
  const tpl = template({ trade_time: 'Date', payer_account: 'From', payee_account: 'To', payment_amount: 'Amt' }, { headers });
  const save = (text) => {
    const filePath = workFile(t, [headers], 'bill.xls');
    fs.writeFileSync(filePath, text);
    return filePath;
  };
  const lines = (separator) => [headers, ['2026-12-18', '001', '002', '1,234.56', '']].map((cells) => cells.join(separator)).join('\n');
  [lines(','), `\uFEFF${'说'.repeat(360)},,,,\n${lines(',')}`, `\uFEFF${lines(',')}`, `sep=,\n${lines(',')}`].forEach((text) => {
    assert.throws(() => build(save(text), tpl), /请把扩展名改成 \.csv 后重新导入/, text.slice(0, 8));
  });
  [lines('\t'), lines(';')].forEach((text) => {
    const built = build(save(text), tpl);
    assert.deepEqual(built.rows.map(({ values }) => pick(values, 'payer_account', 'payment_amount')), [['001', '1234.56']]);
  });
});

test('CSV 里有无法识别的字符：写成 Excel 文本常量的同样不生成', (t) => {
  const filePath = workFile(t, [HEADERS], 'bill.csv');
  const garbled = Buffer.concat([Buffer.from(`${HEADERS.join(',')}\n2026-12-18,"=""`), Buffer.from([0xBD, 0xBB, 0xD2, 0xD7]), Buffer.from('001""",1,2,5,,USD,\n')]);
  fs.writeFileSync(filePath, garbled);
  const built = build(filePath, template(BASE));
  assert.deepEqual([built.rows.length, built.problems[0].label], [0, '渠道流水号']);
  assert.match(built.problems[0].reason, /无法识别的字符/);
});

test('数值账号用科学计数格式显示时以数值为准', (t) => {
  ['0.00E+00', '0.00E+0', '##0.0E+0', '0E+0'].forEach((format) => {
    const built = build(workFile(t, [HEADERS, ['2026-12-18', '1', 12345678, '2', 5, '', 'USD', '']], 'bill.xlsx', (sheet) => { sheet.C2.z = format; }), template(BASE));
    assert.deepEqual([built.problems, built.rows.map(({ values }) => pick(values, 'payer_account')[0])], [[], ['12345678']], format);
  });
  // 格式里固定加的 E 不是科学计数。
  ['"1E"0000', '0"E01"', '0"E"00'].forEach((format) => {
    const built = build(workFile(t, [HEADERS, ['2026-12-18', '1', 1234, '2', 5, '', 'USD', '']], 'bill.xlsx', (sheet) => { sheet.C2.z = format; }), template(BASE));
    assert.deepEqual([built.rows.length, built.problems[0]?.label], [0, '付款账户（卡号）'], format);
  });
});

test('其他工作表里只有还没算出结果的公式时也提示没读取', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', '1', '1', '2', '5', '', 'USD', '']], 'bill.xlsx', () => {}, { Other: [['x']], Blank: [] });
  const workbook = XLSX.readFile(filePath);
  workbook.Sheets.Other = { '!ref': 'A1', A1: { t: 'n', f: '5+10' } };
  XLSX.writeFile(workbook, filePath);
  assert.deepEqual(build(filePath, template(BASE)).unreadSheets, { readSheet: 'Sheet1', names: ['Other'] });
});

test('固定日期填的是日期序号时，不随账单的日期系统变化：1904 日期系统的账单里也是保存时核对过的那一天', (t) => {
  const build1904 = (date1904) => {
    const filePath = workFile(t, [], 'bill.xlsx');
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([HEADERS, [date1904 ? 44912 : 46374, 'R', '1', '2', 5, '', 'USD', '']]);
    sheet.A2.z = 'yyyy-mm-dd';
    XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
    workbook.Workbook = { WBProps: { date1904 } };
    XLSX.writeFile(workbook, filePath);
    const built = build(filePath, template({ ...BASE, trade_time: { mode: 'fixed', value: '46374' } }));
    assert.equal(built.problemCount, 0);
    return pick(built.rows[0].values, 'trade_time', 'business_date');
  };
  assert.deepEqual(build1904(false), ['2026-12-18', '2026-12-18']);
  assert.deepEqual(build1904(true), ['2026-12-18', '2026-12-18'], '账单里的日期列照常按账单的日期系统换算');
});

test('设置校验：付款方式只收线下、线上；缺列、空固定值、拼接空选都拒绝', () => {
  const check = (mapped, extra) => () => validateTemplateSettings(template(mapped, extra));
  assert.throws(check({ payment_method: { value: '支票' } }), /「付款方式」只能选择「线下」或「线上」/);
  assert.throws(check({ payment_method: { mode: 'column', sources: ['Ref'] } }), /「付款方式」只能选择/);
  assert.throws(check({ remark: 'Missing' }), /「附言」映射的列「Missing」不在模板表头里/);
  assert.throws(check({ remark: { mode: 'fixed', value: ' ' } }), /「附言」的固定值为空/);
  assert.throws(check({ remark: { mode: 'concat', sources: [] } }), /请至少选择 1 个字段/);
  assert.throws(check({ remark: { mode: 'logic', sources: ['Ref'] } }), /至少 2 个候补字段/);
  assert.throws(check({ remark: { mode: 'feature', sources: ['9'] } }), /特征值不存在/);
  assert.throws(check({ trade_time: { mode: 'fixed', value: '31/02/2026' } }), /不是有效日期/);
  assert.throws(check({ payment_amount: { mode: 'fixed', value: 'x' } }), /不是有效金额/);
  assert.throws(check({}, { rowFilter: { enabled: true, rules: [] } }), /至少设置一条过滤规则/);
  assert.doesNotThrow(check({ trade_time: { mode: 'fixed', value: '12/18/2026' } }, { dateFormat: 'MDY' }));
});

test('设置校验：只有两个账户列能取调拨策略表；两侧都选、或另一侧没有映射时拒绝', () => {
  const check = (mapped) => () => validateTemplateSettings(template(mapped));
  assert.throws(check({ remark: STRATEGY }), /「附言」不能选择「取调拨策略表」/);
  assert.throws(check({ payment_method: STRATEGY }), /「付款方式」只能选择/);
  assert.throws(check({ payer_account: STRATEGY, payee_account: STRATEGY }), /不能都选择「取调拨策略表」/);
  assert.throws(check({ payer_account: STRATEGY }), /请先给「收款账户（卡号）」设置映射/);
  assert.throws(check({ payee_account: STRATEGY }), /请先给「付款账户（卡号）」设置映射/);
  // 策略表还没填时映射可以先保存，导入账单时再拦。
  assert.doesNotThrow(check({ payer_account: 'Debit Account', payee_account: STRATEGY }));
});
