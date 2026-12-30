'use strict';

// 生成前逐行核对账号、账户表可用性提示、按地区拆分（spec changes/v3.2.31/feat/statement-account-table/spec.md §3.2–§3.4）

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');
const { buildStatementAccountIndex, describeScopeAvailability, listAccountLocations, resolveAccountLocation } = require('../../../src/backend/database/statement-account-source');
const { createStatementAccountCheck } = require('../../../src/main-process/statement-account-check');
const { restoreSplitEntries, splitEntriesByLocation } = require('../../../src/main-process/statement-location-split');

const HEADERS = ['银行/通道简称', '开户地', '账户性质', '银行账号', '币种', '账户状态', '是否参与对账'];
// [银行, 地区, 账号, 币种, 账户状态, 账户性质, 是否参与对账]
function accountIndex(accounts) {
  return buildStatementAccountIndex({ headers: HEADERS }, accounts.map(([bank, location, account, currency, status = '正常', nature = '客资', recon = '是'], i) => ({
    excelRowNumber: i + 2, values: [bank, location, nature, account, currency, status, recon]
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
    describeStatementAccountAvailability: (template) => describeScopeAvailability(index, scopeOf(template), {
      includeOwn: template.bigAccountMode !== 'account-table', allAccounts: template.allAccountsEnabled
    })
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
    '文件「A123.xlsx」账号「C6」币种「USD」在银行账户信息表里不是客资账户或银行内部户；要制作这类账户的账单，请在映射关系管理的「个性化映射设置」勾选「需要生成自有及其他账户账单」：第 10 行',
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
  // 账号取自账单列、勾选了共用地区：地区靠账户表确定，范围内没有可用账户时同样拦下；只有自有账户也算可用
  const shared = { ...TABLE_TEMPLATE, bigAccountMode: 'from-source', sharedLocations: ['AU'] };
  assert.match(describe([['ZXC', 'AU', 'C5', 'AUD', '冻结']], shared)[0], /没有可用账户，请核对账户状态/);
  assert.match(describe([['QWE', 'AU', 'C5', 'AUD']], shared)[0], /没有「ZXC-US」的账户/);
  assert.equal(describe([['ZXC', 'AU', 'C5', 'AUD', '正常', '自有']], shared), null);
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
  // 归不到账户的银行行只由一组报告，别的组仍按「余额不完整」处理
  const unattributed = (reportsUnattributed) => {
    const result = runDualTemplateCheck({
      bankRows: [[...header, 'Balance'], [...us, 5], ['U1', '', '2026-12-01', 3, '', ''], ['', 'USD', '2026-12-01', 3, '', ''], ['', 'USD', '2026-12-01', '', '', 9]],
      detailRows: [header, us], reportsUnattributed
    });
    return [result.bankRowsWithoutCurrency, result.bankRowsWithoutAccount.length, result.bankBalanceRowsUnattributed];
  };
  assert.deepEqual([unattributed(true), unattributed(false)], [[1, 1, 1], [0, 0, 0]]);
  // 账号、币种齐全、只缺日期的余额行已经定位到本地区：不是第一个地区也要报告
  const undated = (reportsUnattributed) => runDualTemplateCheck({
    bankRows: [[...header, 'Balance'], [...us, 5], ['U1', 'USD', '', '', '', 25]], detailRows: [header, us], reportsUnattributed
  }).bankBalanceRowsUnattributed;
  assert.deepEqual([undated(true), undated(false)], [1, 1]);
});

test('明细+余额账单模板核对：重读银行文件时币种的认法与制作明细相同（共用地区的模板只认完全一致的名称）', () => {
  const calls = [];
  const { readDualTemplateBankRows } = loadMain(['readDualTemplateBankRows'], {
    normalizeCell: (value) => String(value ?? '').trim(), DUAL_TEMPLATE_BANK_BALANCE_FIELD: 'BankBalance', FIXED_FIELD_VALUE_PREFIX: '__FIXED__:', path: require('node:path'), fs: { existsSync: () => true },
    buildStatementGenerationConfig: () => ({ exportTargetFields: [], mappingByTargetField: {} }), normalizeCrossSheetBackfillRule: () => null,
    buildExpectedSourceHeaders: (template) => template.headers, createStatementWorkbookReadGuard: () => null, buildMappedRows: (options) => { calls.push(options.sharesLocations); return []; }
  });
  [['EU'], undefined].forEach((sharedLocations) => readDualTemplateBankRows({
    template: { name: 'ZXC-US', headers: ['Closing'], balanceCheckField: 'Closing', sharedLocations }, exportMappings: [], exportTargetFields: []
  }, '/in/bank.xlsx'));
  assert.deepEqual(calls, [true, false]);
});

test('选择大账号之前核对：账单自带的账号没有维护该币种时拦下；不进确认页的文件账号为空时只在有多个候选时拦下', () => {
  const check = load({ templates: [TABLE_TEMPLATE], accounts: ACCOUNTS, values: { 7: ['A123'] } });
  // 「拆分/合并明细账单」的拆分行：MerchantId 为空、带 unmappedAccount，文件名里还带着能识别的账号
  const split = entry('/in/A123.xlsx', [['', 'GBP', '1', ''], ['C1', 'USD', '1', ''], ['', 'GBP', '0', '']]);
  [0, 2].forEach((index) => { split.detailRows.rowMetas[index].unmappedAccount = { bankId: 'A123', currency: 'GBP' }; });
  const error = linesOf(() => check.assertSourceRowAccounts([split]));
  assert.deepEqual(error.detailLines, ['文件「A123.xlsx」网银账单账户号「A123」的币种「GBP」没有在账户映射里维护：第 5 行']);
  assert.equal(error.persistedDetailLines.some((line) => line.includes('A123')), false);

  const blank = entry('/in/b.xlsx', [['C1', 'USD', '1', ''], ['', 'USD', '', '2'], ['', 'USD', '', '']], { accountFromSource: true });
  assert.doesNotThrow(() => check.assertSourceRowAccounts([blank]));
  assert.match(linesOf(() => check.assertSourceRowAccounts([blank], { requireSourceAccount: true })).detailLines.join(''), /账单里没有账户号.*：第 6 行$/);
  // 要进确认页的文件此时还没有账号，不算
  assert.doesNotThrow(() => check.assertSourceRowAccounts([entry('/in/c.xlsx', [['', 'USD', '1', '']])], { requireSourceAccount: true }));
});

test('按地区拆分：同一源行拆到几个非首个地区时，该行的提示留一份，不丢也不重复', () => {
  const source = entry('/in/a.xlsx', [['C1', 'USD', '1', ''], ['C2', 'EUR', '1', ''], ['C3', 'AUD', '1', '']]);
  source.detailRows.rowMetas = [{ sourceRowNumber: 5 }, { sourceRowNumber: 6 }, { sourceRowNumber: 6 }];
  source.detailRows.issues = [{ rowNumber: 6, type: 'shared' }, { rowNumber: 5, type: 'own' }];
  const locate = (merchantId) => ({ C1: 'US', C2: 'EU', C3: 'AU' }[merchantId]);
  const groups = splitEntriesByLocation({ entries: [source], locations: ['US', 'EU', 'AU'], locate });
  assert.deepEqual(groups.map((group) => group.entries[0].detailRows.issues.map((issue) => issue.type)), [['own'], ['shared'], []]);
});

test('账户表里账号属于同一银行的哪些地区：先按币种，没有该币种按账号，停用的账户也算；渠道不在账户表里时判断不了', () => {
  const index = accountIndex([...ACCOUNTS, ['ZXC', 'EU', 'C1', 'EUR'], ['QWE', 'EU', 'C4', 'HKD']]);
  const locationsOf = (location, merchantId, currency) => listAccountLocations(index, { bankName: 'zxc', location }, merchantId, currency);
  assert.deepEqual(locationsOf('US', 'C1', 'EUR'), ['EU']);
  assert.deepEqual(locationsOf('US', 'C1', 'GBP'), ['US', 'EU']);
  assert.deepEqual(locationsOf('EU', 'C5', 'USD'), ['US']);
  assert.equal(locationsOf('US', 'C9', 'USD'), null);
  assert.equal(locationsOf('GB', 'C1', 'USD'), null);
});

// main.js 的分组函数按真实源码取出
function loadMain(names, deps) {
  const acorn = require('acorn');
  const source = require('node:fs').readFileSync(require.resolve('../../../src/main.js'), 'utf8');
  const { body } = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  const texts = names.map((name) => {
    const node = body.find((item) => item.type === 'FunctionDeclaration' && item.id.name === name);
    return source.slice(node.start, node.end);
  });
  return Function(...Object.keys(deps), `${texts.join('\n')}\nreturn { ${names.join(', ')} };`)(...Object.values(deps));
}

test('按地区分组：各地区取自己文件命中的子模板的配置；明细+余额账单核对读整组的文件，不属于同批任何地区的账户只报告一次', () => {
  const index = accountIndex(ACCOUNTS);
  const shared = (id) => ({ id, name: `child-${id}`, channelId: 3, channelName: 'ZXC-US', sharedLocations: ['EU', 'AU'] });
  const { splitGenerationGroupByLocation, createDualTemplateAccountFilter } = loadMain([
    'splitGenerationGroupByLocation', 'withGenerationGroupOutputName', 'createLocationOutputNameResolver', 'createSharedLocationOwnerResolver',
    'createDualTemplateAccountFilter'
  ], {
    splitEntriesByLocation,
    database: { resolveStatementAccountLocation: (template, merchantId, currency) => resolveAccountLocation(index, scopeOf(template), merchantId, currency) },
    resolveStatementOutputName: (template) => template.outputNameOverride || template.channelName,
    splitTemplateName: (name) => ({ bankName: name.split('-')[0], location: name.split('-')[1] }),
    normalizeCell: (value) => String(value ?? '').trim(),
    describeAccountLocationProblem: () => '定不出地区',
    getTemplateMappingConfig: (id) => ({ template: shared(id), balance: `方式${id}` })
  });
  const usFile = entry('/in/us.xlsx', [['C1', 'USD', '1', '']], { matchedTemplateId: 1 });
  const euFile = entry('/in/eu.xlsx', [['C2', 'EUR', '1', '']], { matchedTemplateId: 2 });
  const groups = splitGenerationGroupByLocation({
    key: 'channel:3', entries: [usFile, euFile], templateIds: [1, 2], templateConfig: { template: shared(1), balance: '方式1' }
  });
  assert.deepEqual(groups.map((group) => [group.key, group.templateIds, group.templateConfig.balance, group.templateConfig.template.outputNameOverride]),
    [['channel:3', [1], '方式1', undefined], ['channel:3@EU', [2], '方式2', 'ZXC-EU']]);
  groups.forEach((group) => assert.deepEqual(group.templateConfig.template.locationBatch,
    { outputNames: ['ZXC-US', 'ZXC-EU'], sourceFilePaths: ['/in/us.xlsx', '/in/eu.xlsx'] }));
  // C3 属于 AU（本批没有 AU 的明细）、C9 不在账户表里：只由第一个地区报告
  const reported = groups.map((group) => {
    const excluded = createDualTemplateAccountFilter(group.templateConfig.template);
    return [['C1', 'USD'], ['C2', 'EUR'], ['C3', 'AUD'], ['C9', 'USD']].filter(([id, currency]) => !excluded(id, currency)).map(([id]) => id);
  });
  assert.deepEqual(reported, [['C1', 'C3', 'C9'], ['C2']]);
});

// v3.2.37「需要生成自有及其他账户账单」（spec changes/v3.2.37/feat/statement-range-all-accounts/spec.md §3）
test('勾选「需要生成自有及其他账户账单」：自有、不参与对账的账户通过，状态不是正常、性质不明、别的地区的仍拦下', () => {
  const opened = { ...TABLE_TEMPLATE, allAccountsEnabled: true };
  const accounts = [
    ...ACCOUNTS, ['ZXC', 'US', 'C7', 'USD', '正常', '客资', '否'], ['ZXC', 'US', 'C8', 'USD', '正常', '自有', '否'],
    ['ZXC', 'US', 'C9', 'USD', '正常', '其他', '否'], ['ZXC', 'EU', 'C10', 'USD', '正常', '自有', '否']
  ];
  const rows = (ids) => [entry('/in/a.xlsx', ids.map((id) => [id, 'USD', '1', '']))];
  const check = load({ templates: [opened], accounts });
  check.assertRowAccounts({ config: { template: opened }, fileEntries: rows(['C1', 'C6', 'C7', 'C8']) });
  assert.deepEqual(linesOf(() => check.assertRowAccounts({ config: { template: opened }, fileEntries: rows(['C5', 'C9', 'C10']) })).detailLines, [
    '文件「a.xlsx」账号「C5」币种「USD」的账户状态不是“正常”：第 5 行',
    '文件「a.xlsx」账号「C9」币种「USD」在银行账户信息表里的账户性质不是客资、自有或银行内部户：第 6 行',
    '文件「a.xlsx」账号「C10」币种「USD」属于 ZXC-EU，不属于本模板或已勾选的共用地区：第 7 行'
  ]);
  // 渠道里别的子模板勾选了、命中的模板没有勾选：照旧拦下，提示可以勾选；冻结的账户勾选了也不能用，不提示
  const sibling = { ...TABLE_TEMPLATE, scopeAllAccountsEnabled: true };
  const blocked = linesOf(() => load({ templates: [sibling], accounts })
    .assertRowAccounts({ config: { template: sibling }, fileEntries: rows(['C5', 'C7']) })).detailLines;
  assert.deepEqual(blocked.map((line) => [line.includes('不参与对账'), line.includes('勾选「需要生成自有及其他账户账单」')]), [[true, false], [true, true]]);
});

// v3.2.38（spec changes/v3.2.38/feat/statement-date-account-currency/spec.md）
test('银行内部户与客资相同：正常且参与对账的不用勾选就通过；不参与对账的拦下并提示可以勾选，勾选后通过；状态不是正常的都拦下', () => {
  const accounts = [
    ['ZXC', 'US', 'N1', 'USD', '正常', '银行内部户'], ['ZXC', 'US', 'N2', 'USD', '正常', '银行内部户', '否'], ['ZXC', 'US', 'N3', 'USD', '冻结', '银行内部户']
  ];
  const opened = { ...TABLE_TEMPLATE, allAccountsEnabled: true };
  const linesFor = (template, ids) => linesOf(() => load({ templates: [template], accounts }).assertRowAccounts({
    config: { template }, fileEntries: [entry('/in/a.xlsx', ids.map((id) => [id, 'USD', '1', '']))]
  })).detailLines.map((line) => [/账号「(N\d)」/.exec(line)[1], /勾选「需要生成自有及其他账户账单」/.test(line)]);
  assert.deepEqual(linesFor(TABLE_TEMPLATE, ['N1', 'N2', 'N3']), [['N2', true], ['N3', false]]);
  assert.deepEqual(linesFor(opened, ['N1', 'N2', 'N3']), [['N3', false]]);
  // 只有银行内部户的渠道可以制作
  const describe = (template, list) => load({ templates: [template], accounts: list }).describeUnavailableAccounts([template]);
  assert.equal(describe(TABLE_TEMPLATE, accounts.slice(0, 1)), null);
  assert.match(describe(TABLE_TEMPLATE, accounts.slice(1))[0], /没有可用账户/);
  assert.match(describe(opened, accounts.slice(2))[0], /账户性质是否为客资、自有或银行内部户/);
});

test('勾选「需要生成自有及其他账户账单」后只有自有账户的渠道可以制作；没有勾选时提示可以勾选', () => {
  const accounts = [['ZXC', 'US', 'C6', 'USD', '正常', '自有', '否']];
  const describe = (template) => load({ templates: [template], accounts }).describeUnavailableAccounts([template]);
  assert.match(describe(TABLE_TEMPLATE)[0], /没有可用账户.*勾选「需要生成自有及其他账户账单」/);
  assert.equal(describe({ ...TABLE_TEMPLATE, allAccountsEnabled: true }), null);
  const inactive = [['ZXC', 'US', 'C6', 'USD', '冻结', '自有']];
  const opened = { ...TABLE_TEMPLATE, allAccountsEnabled: true };
  const line = load({ templates: [opened], accounts: inactive }).describeUnavailableAccounts([opened])[0];
  assert.match(line, /没有可用账户/);
  assert.doesNotMatch(line, /参与对账/);
});

test('Billflow 任务开始前的账户核对：同渠道有一个子模板有账户可用就不拦；都没有时拦下，同一渠道只提示一次', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../../src/main.js'), 'utf8');
  const node = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' }).body
    .find((item) => item.type === 'FunctionDeclaration' && item.id.name === 'getAutomationAccountTableBlockingMessage');
  const own = [['ZXC', 'US', 'C6', 'USD', '正常', '自有', '否']];
  const plain = { ...TABLE_TEMPLATE, channelId: 3, channelName: 'ZXC-US', name: 'ZXC-US-1' };
  const opened = { ...plain, id: 8, name: 'ZXC-US-2', allAccountsEnabled: true };
  const blocking = (templates, accounts) => {
    const { database, describeUnavailableAccounts } = load({ templates, accounts });
    return Function('database', 'normalizeTemplateType', 'TEMPLATE_TYPES', 'statementAccountCheck', `return (${source.slice(node.start, node.end)});`)(
      { ...database, listStatementChannelTemplates: () => templates }, (type) => type || 'detail', { balance: 'balance' }, () => ({ describeUnavailableAccounts })
    )([{ kind: 'channel', id: 3 }]);
  };
  assert.equal(blocking([plain, opened], own), '');
  assert.equal(blocking([opened, plain], own), '');
  assert.match(blocking([plain], own), /没有可用账户.*勾选「需要生成自有及其他账户账单」/);
  const frozen = blocking([opened, plain], [['ZXC', 'US', 'C6', 'USD', '冻结', '自有']]);
  assert.equal(frozen.match(/没有可用账户/g).length, 1, frozen);
  // 余额账单模板不算；有子模板的账号取自账单列时照旧不在这里拦
  assert.match(blocking([plain, { ...opened, templateType: 'balance' }], own), /没有可用账户/);
  assert.equal(blocking([plain, { ...plain, id: 9, bigAccountMode: 'from-source' }], own), '');
});
