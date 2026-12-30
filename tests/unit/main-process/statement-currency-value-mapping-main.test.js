'use strict';

// v3.2.38「需要币种映射」、日期顺序「年月日时分秒」在 main.js 里的接线：生成配置、活动日志的写法、模板包版本、错误明细带回界面
//   （spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §3、§5）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const fileService = require('../../../src/backend/file-service');
const { cloneRowsWithMetadata } = require('../../../src/main-process/statement-session');
const { allAccountsDeps, currencyValueMappingDeps, sourceEncodingDeps, variableHeaderDeps } = require('../../helpers/statement-main-defaults');

const { FileValidationError, normalizeCell } = fileService;
const SOURCE = fs.readFileSync(path.join(__dirname, '../../../src/main.js'), 'utf8');
const AST = acorn.parse(SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
function load(name, deps = {}) {
  const node = AST.body.find((item) => item.type === 'FunctionDeclaration' && item.id.name === name);
  assert.ok(node, name);
  const all = { FileValidationError, normalizeCell, ...variableHeaderDeps(), ...allAccountsDeps(), ...currencyValueMappingDeps(), ...sourceEncodingDeps(), ...deps };
  return Function(...Object.keys(all), `return (${SOURCE.slice(node.start, node.end)});`)(...Object.values(all));
}

const PAIRS = [{ source: 'US', currency: 'USD' }, { source: 'MX', currency: 'MXN' }];
const CONFIG = { enabled: true, pairs: PAIRS };
const CURRENCY_MAPPINGS = [{ englishCode: 'USD' }, { englishCode: 'MXN' }];

test('生成配置：带模板名与各行映射；映射币种已不在币种映射表里时拒绝，写明是哪个模板、去哪里改', () => {
  const build = load('buildCurrencyValueMappingConfig');
  assert.deepEqual(build({ name: ' ACME-US ', currencyValueMappingConfig: CONFIG }, CURRENCY_MAPPINGS), { templateName: 'ACME-US', pairs: PAIRS });
  assert.throws(() => build({ name: 'ACME-US', currencyValueMappingConfig: CONFIG }, [{ englishCode: 'USD' }, null]), (error) => (
    error.code === 'CURRENCY_VALUE_MAPPING_INVALID'
      && error.message === '模板「ACME-US」的「需要币种映射」：【映射设置】第 2 行映射币种「MXN」不在币种映射表中，请在映射关系管理中修改并保存后重新导入'
  ));
});

test('活动日志的写法：是否勾选与各行映射；没有设置时只写未勾选', () => {
  const describe = load('describeCurrencyValueMapping');
  assert.equal(describe(CONFIG), '已勾选（US→USD、MX→MXN）');
  assert.equal(describe({ ...CONFIG, enabled: false }), '未勾选（US→USD、MX→MXN）');
  assert.equal(describe(null), '未勾选');
  assert.equal(describe({}), '未勾选');
});

test('模板包：有「需要币种映射」的设置（含未勾选的草稿）或日期顺序为「年月日时分秒」时写 v20，先于其他功能判断', () => {
  const version = load('resolveTemplateBundleVersion', {
    isFileNameOnlyRecognitionEnabled: load('isFileNameOnlyRecognitionEnabled'), isAllAccountsEnabled: load('isAllAccountsEnabled'), isSourceCp932Enabled: load('isSourceCp932Enabled'),
    isPendingBillEnabled: () => false, normalizePendingBillConfig: () => null
  });
  const allAccounts = { mappings: [{ templateField: '需要生成自有及其他账户账单', mappedField: '是' }] };
  assert.equal(version([allAccounts]), 19);
  assert.equal(version([allAccounts, { mappings: [], currencyValueMappingConfig: CONFIG }]), 20);
  assert.equal(version([{ mappings: [], currencyValueMappingConfig: { ...CONFIG, enabled: false } }]), 20);
  assert.equal(version([allAccounts, { mappings: [], dateFormat: 'YMDHMS' }]), 20);
  assert.equal(version([allAccounts, { mappings: [], dateFormat: 'DMY', currencyValueMappingConfig: null }]), 19);
});

// ⚠️ 资金口径：确认页选定、按文件名识别出大账号以后，都只在这一步改写已经合并好的行，不重新读取账单
test('写入所选大账号：合并明细按该段所选账户的币种核对，不一致就不生成；净额为 0、已经不在明细里的一组也算', () => {
  const buildFieldIndexMap = load('buildFieldIndexMap');
  const identifyAccountBlocks = load('identifyAccountBlocks', { isHeaderOnlyDetailRows: load('isHeaderOnlyDetailRows') });
  const assign = load('applyBigAccountAssignmentsToFileEntries', {
    assertMergeCurrencyWithBigAccount: fileService.assertMergeCurrencyWithBigAccount,
    buildFieldIndexMap, cloneRowsWithMetadata, identifyAccountBlocks,
    database: { getTemplate: () => null },
    readCurrencyAccountMapping: () => null,
    withoutOverriddenAccountFlags: load('withoutOverriddenAccountFlags'),
    writeAssignedMerchantId: load('writeAssignedMerchantId', { resolveClearingAccountByCurrency: () => '' })
  });
  const group = (segment, rowNumber, currency) => ({
    inputFilePath: '/synthetic/two.xlsx', rowNumber, segment, mapsCurrencyValues: false,
    members: [{ seqNo: 1, isRead: false, currency: '', text: '' }, { seqNo: 2, isRead: true, currency, text: currency }]
  });
  const row = (amount) => ['2026-12-28', '', '', amount, ''];
  // 两段表头：第 3 行、第 7 行净额为 0，不在明细里
  const entry = {
    filePath: '/synthetic/two.xlsx', matchedTemplateId: 1,
    detailRows: Object.assign([['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'], row('95'), row('90')], {
      rowMetas: [{ sourceRowNumber: 2 }, { sourceRowNumber: 6 }], headerBreaks: [5],
      mergeCurrencyChecks: [group(0, 3, 'USD'), group(1, 7, 'MXN')]
    })
  };
  const other = { filePath: '/synthetic/other.xlsx', matchedTemplateId: 1, detailRows: Object.assign([entry.detailRows[0], row('1')], { rowMetas: [{ sourceRowNumber: 2 }] }) };
  const pick = (...currencies) => currencies.map((currency, rowIndex) => ({ merchantId: `M-${currency}`, currency, rowIndex }));
  // 等待选择期间条目另存了一份（requirePendingBigAccountSelection 取回的就是它），待核对的内容不能丢
  const stored = { ...entry, detailRows: cloneRowsWithMetadata(entry.detailRows) };

  const [assigned] = assign([stored, other], pick('USD', 'MXN', 'EUR'));
  assert.deepEqual(assigned.detailRows.slice(1).map((item) => item.slice(1, 4)), [['M-USD', 'USD', '95'], ['M-MXN', 'MXN', '90']]);
  assert.equal(assigned.detailRows.mergeCurrencyChecks, undefined, '核对过的不再带下去');
  const rejects = (assignments, rowNumber, currencies, options) => assert.throws(() => assign([stored, other], assignments, options), (error) => (
    error instanceof FileValidationError && error.code === 'BILL_MERGE_CURRENCY_MISMATCH' && error.message.includes(`第 ${rowNumber} 行的币种有 ${currencies}。`)
      && error.detailLines[0].startsWith(`文件「two.xlsx」第 ${rowNumber} 行：`)
  ));
  rejects(pick('MXN', 'MXN', 'EUR'), 3, 'MXN、USD');
  rejects(pick('USD', 'USD', 'EUR'), 7, 'USD、MXN');
  // 没有给这一段选账户、或这次不处理这份文件时不核对
  assert.doesNotThrow(() => assign([stored, other], pick('USD')));
  assert.equal(assign([stored, other], pick('MXN', 'MXN', 'EUR'), { onlyEntries: new Set([other]) }).length, 1);
});

test('币种写法没有配置、合并明细币种不同的错误：明细带回界面弹窗列出', () => {
  const isDetailed = load('isDetailedImportErrorCode');
  assert.deepEqual(['CURRENCY_VALUE_UNMAPPED', 'BILL_MERGE_CURRENCY_MISMATCH', 'CURRENCY_BIG_ACCOUNT_UNMAPPED', 'CURRENCY_VALUE_MAPPING_INVALID'].map(isDetailed), [true, true, true, false]);
  // 界面有两处各自登记，须与主进程一致：网银账单页弹窗列出明细，其他窗口不再重复弹出摘要
  [
    ['src/renderer/controllers/statement.js', 'hasAlertableErrorDetails', '\n}'],
    ['src/renderer/dialogs/configuration.js', 'statementErrorDetailsAlerted', '\n    }']
  ].forEach(([file, name, closing]) => {
    const source = fs.readFileSync(path.join(__dirname, '../../..', file), 'utf8');
    const start = source.indexOf(`function ${name}(`);
    const listed = Function(`return (${source.slice(start, source.indexOf(closing, start) + closing.length)});`)();
    assert.deepEqual(['CURRENCY_VALUE_UNMAPPED', 'BILL_MERGE_CURRENCY_MISMATCH', 'FILE_READ'].map((errorCode) => listed({ errorCode, detailLines: ['第 2 行'] })), [true, true, false], name);
    assert.equal(listed({ errorCode: 'BILL_MERGE_CURRENCY_MISMATCH', detailLines: [] }), false, name);
  });
});
