'use strict';

// 生成前逐行核对账号、账户表可用性提示、按地区拆分（spec changes/v3.2.31/feat/statement-account-table/spec.md §3.2–§3.4）

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildStatementAccountIndex, describeScopeAvailability, resolveAccountLocation } = require('../../../src/backend/database/statement-account-source');
const { createStatementAccountCheck } = require('../../../src/main-process/statement-account-check');
const { restoreSplitEntries, splitEntriesByLocation } = require('../../../src/main-process/statement-location-split');

const HEADERS = ['银行/通道简称', '开户地', '账户性质', '银行账号', '币种', '账户状态', '是否参与对账'];
// [银行, 地区, 账号, 币种, 账户状态, 账户性质]
function accountIndex(accounts) {
  return buildStatementAccountIndex({ headers: HEADERS }, accounts.map(([bank, location, account, currency, status = '正常', nature = '客资'], i) => ({
    excelRowNumber: i + 2, values: [bank, location, nature, account, currency, status, '是']
  })));
}

function scopeOf(template) {
  const name = template.channelName || template.name;
  const at = name.indexOf('-');
  return { bankName: name.slice(0, at), location: name.slice(at + 1), sharedLocations: template.sharedLocations || [] };
}

function load({ templates, accounts, values = {} }) {
  const index = accountIndex(accounts);
  const database = {
    getTemplate: (id) => templates.find((item) => item.id === id) || null,
    getStatementAccountIndex: () => index,
    resolveStatementAccountLocation: (template, merchantId, currency, options) => resolveAccountLocation(index, scopeOf(template), merchantId, currency, options),
    describeStatementAccountAvailability: (template) => describeScopeAvailability(index, scopeOf(template))
  };
  return {
    database,
    ...createStatementAccountCheck({
      database,
      maskAccounts: (text, known) => known.reduce((result, value) => result.split(value).join('***'), text),
      readTemplateAccountValues: (template) => values[template.id] || []
    })
  };
}

function entry(filePath, rows, extra = {}) {
  const detailRows = [['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'], ...rows.map((row) => ['2026-12-01', ...row])];
  detailRows.rowMetas = rows.map((_row, i) => ({ sourceRowNumber: i + 5 }));
  return { filePath, detailRows, matchedTemplateId: 7, ...extra };
}

const ACCOUNTS = [
  ['ZXC', 'US', 'C1', 'USD'], ['ZXC', 'EU', 'C2', 'EUR'], ['ZXC', 'AU', 'C3', 'AUD'], ['ZXC', 'HK', 'C4', 'HKD'],
  ['ZXC', 'US', 'C5', 'USD', '冻结'], ['ZXC', 'US', 'C6', 'USD', '正常', '自有']
];
const TABLE_TEMPLATE = { id: 7, name: 'ZXC-US', bigAccountMode: 'account-table', sharedLocations: [] };

function linesOf(fn) {
  let caught = null;
  try { fn(); } catch (error) { caught = error; }
  assert.equal(caught && caught.code, 'ROW_CURRENCY_NOT_MAINTAINED');
  return caught;
}

test('生成前核对：一次列全各种原因与行号，收支都为 0 的行不核对，落盘明细遮盖账号', () => {
  const check = load({ templates: [TABLE_TEMPLATE], accounts: ACCOUNTS, values: { 7: ['A123'] } });
  const source = entry('/in/A123.xlsx', [
    ['C1', 'usd', '1', ''], ['C2', 'EUR', '1', ''], ['C1', 'GBP', '', '2'], ['C9', 'USD', '1', ''],
    ['C5', 'USD', '1', ''], ['C6', 'USD', '1', ''], ['C1', '', '1', ''], ['', 'USD', '1', ''], ['C9', 'XXX', '0', '']
  ]);
  const error = linesOf(() => check.assertRowAccounts({ config: { template: TABLE_TEMPLATE }, fileEntries: [source] }));
  assert.deepEqual(error.detailLines, [
    '文件「A123.xlsx」账号「C2」币种「EUR」属于 ZXC-EU，不属于本模板或已勾选的共用地区：第 6 行',
    '文件「A123.xlsx」账号「C1」在银行账户信息表里没有币种「GBP」：第 7 行',
    '文件「A123.xlsx」账号「C9」不在清结算系统银行账户信息表里：第 8 行',
    '文件「A123.xlsx」账号「C5」币种「USD」的账户状态不是“正常”，或不参与对账：第 9 行',
    '文件「A123.xlsx」账号「C6」币种「USD」在银行账户信息表里不是客资账户：第 10 行',
    '文件「A123.xlsx」账号「C1」的交易币种为空：第 11 行',
    '文件「A123.xlsx」没有分配大账号：第 12 行'
  ]);
  assert.match(error.message, /有 7 行交易/);
  assert.equal(error.persistedDetailLines.some((line) => /A123|C\d/.test(line)), false);
  // 多组汇总
  const merged = check.createRowAccountError([...error.rowCurrencyGroups, ...error.rowCurrencyGroups], error.logMaskValues);
  assert.match(merged.message, /有 14 行交易/);
});

test('生成前核对：ID + 币种未维护在所有模板上都拦下；不取账户表也没勾选共用地区的模板其余不核对', () => {
  const plain = { id: 7, name: 'ABC-US', sharedLocations: [] };
  const check = load({ templates: [plain], accounts: ACCOUNTS });
  const ok = entry('/in/a.xlsx', [['X1', 'USD', '1', '']]);
  assert.doesNotThrow(() => check.assertRowAccounts({ config: { template: plain }, fileEntries: [ok] }));
  const bad = entry('__cached__', [['', 'GBP', '1', ''], ['', '', '1', ''], ['', 'GBP', '', '']]);
  bad.detailRows.rowMetas = [['GBP', 5], ['', 6], ['GBP', 7]].map(([currency, sourceRowNumber]) => ({ sourceRowNumber, unmappedAccount: { bankId: 'A123', currency } }));
  assert.deepEqual(linesOf(() => check.assertRowAccounts({ config: { template: plain }, fileEntries: [bad] })).detailLines, [
    '网银账单账户号「A123」的币种「GBP」没有在账户映射里维护：第 5 行',
    '网银账单账户号「A123」的交易币种为空，账户映射里没有币种留空的行：第 6 行'
  ]);
});

test('生成前核对：共用地区的账号须在拆到该地区的组里，未勾选的地区拦下；超过 10 行只列前 10 行', () => {
  const shared = { ...TABLE_TEMPLATE, sharedLocations: ['EU', 'AU'] };
  const check = load({ templates: [shared], accounts: ACCOUNTS });
  const euRows = entry('/in/a.xlsx', [['C2', 'EUR', '1', '']]);
  assert.doesNotThrow(() => check.assertRowAccounts({ config: { template: shared, outputName: 'ZXC-EU' }, fileEntries: [euRows] }));
  assert.match(linesOf(() => check.assertRowAccounts({ config: { template: shared, outputName: 'ZXC-US' }, fileEntries: [euRows] })).detailLines[0], /共用地区 ZXC-EU|共用地区 EU/);
  const hk = entry('/in/a.xlsx', Array.from({ length: 12 }, () => ['C4', 'HKD', '1', '']));
  assert.match(linesOf(() => check.assertRowAccounts({ config: { template: shared, outputName: 'ZXC-US' }, fileEntries: [hk] })).detailLines[0],
    /属于 ZXC-HK，不属于本模板或已勾选的共用地区：第 5、6、7、8、9、10、11、12、13、14 等 12 行$/);
});

test('没有可用账户时按原因提示去哪里处理，同一渠道只提示一次', () => {
  const describe = (accounts, template) => load({ templates: [], accounts }).describeUnavailableAccounts([template, { ...template, id: 8 }]);
  assert.equal(describe(ACCOUNTS, TABLE_TEMPLATE), null);
  assert.equal(describe([], { ...TABLE_TEMPLATE, bigAccountMode: '' }), null);
  const missing = describe(ACCOUNTS, { ...TABLE_TEMPLATE, name: 'ABC-US' });
  assert.equal(missing.length, 1);
  assert.match(missing[0], /没有「ABC-US」的账户.*【导入银行账户信息】.*【重命名】/);
  assert.match(describe([['ZXC', 'US', 'C5', 'USD', '冻结']], TABLE_TEMPLATE)[0], /没有可用账户，请核对账户状态/);
});

test('按地区拆分：一个文件三种币种拆成三组，行号与提示随行走，文件级信息只留一份，可还原', () => {
  const index = accountIndex(ACCOUNTS);
  const scope = scopeOf({ name: 'ZXC-US', sharedLocations: ['EU', 'AU'] });
  const locate = (merchantId, currency) => {
    const resolved = resolveAccountLocation(index, scope, merchantId, currency);
    return resolved.status === 'ok' ? resolved.location : '';
  };
  const mixed = entry('/in/A123.xlsx', [
    ['', '', '', ''], ['C3', 'AUD', '1', ''], ['C1', 'USD', '2', ''], ['C1', 'USD', '0', ''], ['C2', 'EUR', '', '3'], ['C9', 'USD', '4', '']
  ]);
  mixed.detailRows.issues = [{ rowNumber: 6, type: 'x' }, { rowNumber: 7, type: 'y' }, { type: 'file' }];
  mixed.detailRows.amountSplitStats = { rows: 6 };
  mixed.detailRows.bankName = 'ZXC';
  const empty = entry('/in/empty.xlsx', []);
  const groups = splitEntriesByLocation({ entries: [mixed, empty], locations: ['US', 'EU', 'AU'], locate });
  assert.deepEqual(groups.map((group) => [group.location, group.entries.map((item) => item.detailRows.slice(1).map((row) => row[1]))]), [
    // 查不到地区的 C9 留在原地区，由生成前核对拦下
    ['US', [['C1', 'C1', 'C9']]], ['EU', [['C2']]], ['AU', [['', 'C3'], []]]
  ]);
  const [us, eu, au] = groups.map((group) => group.entries[0].detailRows);
  assert.deepEqual(us.rowMetas.map((meta) => meta.sourceRowNumber), [7, 8, 10]);
  assert.deepEqual(eu.rowMetas.map((meta) => meta.sourceRowNumber), [9]);
  assert.deepEqual(us.issues.map((issue) => issue.type), ['y', 'file']);
  assert.deepEqual(eu.issues, []);
  assert.deepEqual(au.issues.map((issue) => issue.type), ['x']);
  assert.deepEqual([us, eu, au].map((rows) => Boolean(rows.amountSplitStats)), [true, false, false]);
  assert.deepEqual([us, eu, au].map((rows) => rows.bankName), ['ZXC', 'ZXC', 'ZXC']);
  assert.deepEqual(restoreSplitEntries(groups.flatMap((group) => group.entries)), [mixed, empty]);
});

test('按地区拆分：去掉的旧日期明细按账号归地区；整批没有交易时归原地区', () => {
  const locate = (merchantId) => ({ C1: 'US', C2: 'EU' }[merchantId] || '');
  const source = entry('/in/a.xlsx', [['C1', 'USD', '1', ''], ['C2', 'EUR', '1', '']]);
  source.detailRows.singleDateFilter = { keptInFilePaths: ['/in/a.xlsx'], droppedRows: [{ merchantId: 'C1', currency: 'USD' }, { merchantId: 'C2', currency: 'EUR' }] };
  const groups = splitEntriesByLocation({ entries: [source], locations: ['US', 'EU'], locate });
  assert.deepEqual(groups.map((group) => group.entries[0].detailRows.singleDateFilter), [
    { keptInFilePaths: [], droppedRows: [{ merchantId: 'C1', currency: 'USD' }] },
    { keptInFilePaths: [], droppedRows: [{ merchantId: 'C2', currency: 'EUR' }] }
  ]);
  const blank = splitEntriesByLocation({ entries: [entry('/in/b.xlsx', [])], locations: ['US', 'EU'], locate });
  assert.deepEqual(blank.map((group) => group.location), ['US']);
});

test('余额校验：共用地区的模板按账户自己的地区归属；定不出地区的行无法校验，不默认归模板自己的地区', () => {
  const { extractBalanceStatementRows } = require('../../../src/main-process/balance-check');
  const rows = extractBalanceStatementRows({
    mappedRows: [['MerchantId', 'Currency', 'BillDate', 'Balance'], ['A1', 'AUD', '2026-12-01', 5], ['X9', 'AUD', '2026-12-01', 6]],
    ownerName: 'ZXC-US', fileName: '余额.xlsx', currencyCodes: ['AUD'],
    resolveOwner: (merchantId) => (merchantId === 'A1' ? { ownerName: 'ZXC-AU' } : { reason: '不在账户表里' })
  });
  assert.deepEqual(rows.map((row) => [row.ownerName, row.invalidReason]), [['ZXC-AU', ''], ['ZXC-US', '不在账户表里']]);
});

test('明细+余额账单模板核对：按地区分组时跳过同批由别的地区核对的账户', () => {
  const { runDualTemplateCheck } = require('../../../src/main-process/balance-check/dual-template-check');
  const header = ['MerchantId', 'Currency', 'BillDate', 'Credit Amount', 'Debit Amount'];
  const us = ['U1', 'USD', '2026-12-01', 5, ''];
  const bankRows = [header, us, ['A1', 'AUD', '2026-12-01', 7, '']];
  const run = (excludeBankAccount) => runDualTemplateCheck({ bankRows, detailRows: [header, us], excludeBankAccount }).items
    .map((item) => [item.merchantId, item.status]);
  assert.equal(run(null).length, 2);
  assert.deepEqual(run((merchantId) => merchantId === 'A1').map(([merchantId]) => merchantId), ['U1']);
});
