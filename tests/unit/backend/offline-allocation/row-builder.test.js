'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
    headers: HEADERS, featureFilters: [], rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto', accountMappings: [], ...extra, mappings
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

test('账户映射只作用于两个账户列，忽略账号里的空格；查不到保留原值并提示', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', '0012 34', '0012 34', '77', '5', '', 'USD', '']]);
  const built = build(filePath, template(BASE, { accountMappings: [{ billAccount: '001234', officeAccount: 'MO-01' }] }));
  assert.deepEqual(pick(built.rows[0].values, 'channel_serial_no', 'payer_account', 'payee_account'), ['0012 34', 'MO-01', '77']);
  assert.deepEqual(built.notices.map(({ kind, label, samples }) => [kind, label, samples]), [['account-unmapped', '收款账户（卡号）', ['77']]]);
});

test('过滤账单只留命中的行', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', 'A', '1', '2', '5', '', 'USD', 'IN'], ['2026-12-18', 'B', '1', '2', '6', '', 'USD', 'OUT']]);
  const rowFilter = { enabled: true, rules: [{ seq: 1, conditions: [{ field: 'Details', op: '等于', value: 'OUT' }] }] };
  const built = build(filePath, template(BASE, { rowFilter }));
  assert.deepEqual(built.rows.map((row) => row.sourceRowNumber), [3]);
  assert.equal(built.sourceRowCount, 2);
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

test('按 000000 格式显示的数值账号保留前导零', (t) => {
  const filePath = workFile(t, [HEADERS, ['2026-12-18', '1', 1234, '2', 5, '', 'USD', '']], 'bill.xlsx', (sheet) => { sheet.C2.z = '000000'; });
  assert.deepEqual(pick(build(filePath, template(BASE)).rows[0].values, 'payer_account'), ['001234']);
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
