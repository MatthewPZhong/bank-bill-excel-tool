'use strict';

// 个性化映射设置「币种取自账单内容」在主进程的接线（spec changes/v3.2.31/feat/statement-filename-account-row-currency/spec.md）：
//   保存校验、条目标记、确认页只选账号。生成前逐行核对见 statement-account-check.test.js；名称识别与顺序证据见 big-account-name-recognition.test.js、
//   statement-big-account-name-evidence.test.js；分配只写 MerchantId 见 statement-big-account-maintenance.test.js。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');
const { normalizeMaintainedBigAccounts } = require('../../../src/main-process/big-account-recognition');

const MAIN_PATH = path.join(__dirname, '..', '..', '..', 'src', 'main.js');
const mainSource = fs.readFileSync(MAIN_PATH, 'utf8');
const mainAst = acorn.parse(mainSource, { ecmaVersion: 'latest', sourceType: 'script' });

function functionSource(name) {
  const node = mainAst.body.find((item) => item.type === 'FunctionDeclaration' && item.id && item.id.name === name);
  if (!node) throw new Error(`未找到函数：${name}`);
  return mainSource.slice(node.start, node.end);
}

function loadFunction(name, deps = {}) {
  return Function(...Object.keys(deps), `return (${functionSource(name)});`)(...Object.values(deps));
}

const normalizeCell = (value) => (value === null || value === undefined ? '' : String(value).trim());
const FIELD = '币种取自账单内容';
const FIXED = '__FIXED__:';
const MULTI_MARKER = '__MULTI_BIG_ACCOUNT__';

class FileValidationError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.code = code;
    this.detailLines = Array.isArray(options.detailLines) ? options.detailLines.slice() : [];
  }
}

const isEnabled = loadFunction('isRowCurrencyFromContentEnabled', {
  normalizeCell,
  ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD: FIELD,
  ROW_CURRENCY_FROM_CONTENT_ENABLED_OPTION: '是'
});

test('币种取自账单内容：保存校验只允许「自己输入」且 Currency 映射到原始账单的币种', () => {
  const validate = loadFunction('validateRowCurrencyFromContentConfiguration', {
    FileValidationError,
    normalizeCell,
    FIXED_FIELD_VALUE_PREFIX: FIXED,
    ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD: FIELD,
    MERCHANT_ID_SELF_INPUT_OPTION: '自己输入'
  });
  const mappings = (currency) => [{ templateField: 'Currency', mappedField: currency }];
  assert.doesNotThrow(() => validate({ cleanedMappings: mappings('币种'), merchantIdManagedByBigAccounts: true }));
  for (const [label, options] of [
    ['MerchantId 不是自己输入', { cleanedMappings: mappings('币种'), merchantIdManagedByBigAccounts: false }],
    ['Currency 未映射', { cleanedMappings: mappings(''), merchantIdManagedByBigAccounts: true }],
    ['Currency 为固定值', { cleanedMappings: mappings(`${FIXED}USD`), merchantIdManagedByBigAccounts: true }]
  ]) {
    assert.throws(() => validate(options), (error) => error.code === 'ROW_CURRENCY_FROM_CONTENT_INVALID', label);
  }
  // 启用拆分 / 合并明细账单时币种取自拆分行，不要求主映射的 Currency
  assert.doesNotThrow(() => validate({ cleanedMappings: mappings(''), merchantIdManagedByBigAccounts: true, usesBillSplitMerge: true }));
});

test('币种取自账单内容：生成配置里 Currency 映射或生效的拆分行用固定值时拒绝生成（Codex 审查第 3 轮 P1）', () => {
  const assertSources = loadFunction('assertRowCurrencyFromContentSources', {
    FileValidationError, normalizeCell, FIXED_FIELD_VALUE_PREFIX: FIXED, ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD: FIELD
  });
  const template = { name: 'Bank-AU' };
  const split = (rows) => ({ enabled: true, billSplitRows: rows.map(([seqNo, currencySourceField]) => ({ seqNo, currencySourceField })) });
  assert.doesNotThrow(() => assertSources({ template, currencyMappingValue: '币种', billSplitMergeConfig: { enabled: false } }));
  assert.doesNotThrow(() => assertSources({ template, currencyMappingValue: '', billSplitMergeConfig: split([[1, '币种'], [2, '']]) }));
  // 未启用拆分 / 合并时拆分行不生效
  assert.doesNotThrow(() => assertSources({ template, currencyMappingValue: '币种', billSplitMergeConfig: { enabled: false, billSplitRows: [{ seqNo: 1, currencySourceField: `${FIXED}USD` }] } }));
  assert.throws(() => assertSources({ template, currencyMappingValue: `${FIXED}USD`, billSplitMergeConfig: { enabled: false } }),
    (error) => error.code === 'ROW_CURRENCY_FROM_CONTENT_INVALID' && /Currency 映射使用了固定值/.test(error.message));
  assert.throws(() => assertSources({ template, currencyMappingValue: '', billSplitMergeConfig: split([[1, '币种'], [2, `${FIXED}USD`], [3, `${FIXED}EUR`]]) }),
    (error) => error.code === 'ROW_CURRENCY_FROM_CONTENT_INVALID' && /拆分\/合并账单第 2、3 行的币种使用了固定值/.test(error.message));

  // release/v3.2.30 Codex 审查第 5 轮 F2：不复用模块字段的映射关系时，弹框 1 的 Currency（只能经模板包带进来）是拆分行的底稿，
  //   用固定值同样拒绝；复用时弹框 1 不参与生成，不拦
  const withLookup = (reuseModuleMapping, currency) => ({
    ...split([[1, 'Ccy'], [2, 'FeeCcy']]),
    reuseModuleMapping,
    billSplitMappingByTargetField: { 'Drawee Name': '户名', Currency: currency }
  });
  assert.throws(() => assertSources({ template, currencyMappingValue: '币种', billSplitMergeConfig: withLookup(false, `${FIXED}EUR`) }),
    (error) => error.code === 'ROW_CURRENCY_FROM_CONTENT_INVALID'
      && /拆分\/合并账单的字段映射（不复用模块字段的映射关系）里的币种使用了固定值/.test(error.message));
  assert.throws(() => assertSources({ template, currencyMappingValue: '币种', billSplitMergeConfig: withLookup(false, ['币种', `${FIXED}EUR`]) }),
    (error) => error.code === 'ROW_CURRENCY_FROM_CONTENT_INVALID');
  assert.doesNotThrow(() => assertSources({ template, currencyMappingValue: '币种', billSplitMergeConfig: withLookup(false, '币种') }));
  assert.doesNotThrow(() => assertSources({ template, currencyMappingValue: '币种', billSplitMergeConfig: withLookup(true, `${FIXED}EUR`) }));
});

test('币种取自账单内容：只有「自己输入」（多大账号）模板的条目带标记', () => {
  const flags = loadFunction('buildManagedMerchantLookupFlags', {
    normalizeCell,
    MERCHANT_ID_SELF_INPUT_OPTION: '自己输入',
    FIXED_FIELD_VALUE_PREFIX: FIXED,
    MERCHANT_ID_MULTI_ACCOUNT_MARKER: MULTI_MARKER,
    isRowCurrencyFromContentEnabled: isEnabled
  });
  const mappings = (merchantId, enabled) => [
    { templateField: 'MerchantId', mappedField: merchantId },
    { templateField: FIELD, mappedField: enabled ? '是' : '' }
  ];
  assert.deepEqual(flags(mappings(`${FIXED}${MULTI_MARKER}`, true)),
    { selfInputMerchant: true, skipDirectMerchantLookup: false, rowCurrencyFromContent: true });
  assert.deepEqual(flags(mappings(`${FIXED}${MULTI_MARKER}`, false)), { selfInputMerchant: true, skipDirectMerchantLookup: false });
  // 固定账号的模板即便存了勾选也不生效
  assert.deepEqual(flags(mappings(`${FIXED}1234567`, true)), { selfInputMerchant: true, skipDirectMerchantLookup: false });
});

test('币种取自账单内容：确认页结果每个账号一项、币种为空，并带只选账号标记', () => {
  const listAccountOnlyBigAccountOptions = loadFunction('listAccountOnlyBigAccountOptions', {
    expandBigAccountConfigurations: normalizeMaintainedBigAccounts,
    normalizeCell
  });
  const build = loadFunction('buildBigAccountSelectionRequiredResult', {
    normalizeCell,
    expandBigAccountConfigurations: normalizeMaintainedBigAccounts,
    listAccountOnlyBigAccountOptions
  });
  const bigAccounts = [
    { merchantId: 'A456', currencies: ['USD', 'EUR'], isMultiCurrency: true },
    { merchantId: 'B456', currencies: ['USD'], isMultiCurrency: false }
  ];
  const rows = [{ index: 0, sourceRowNumber: 2, fileName: 'A123.xlsx' }];
  const accountOnly = build({ rows, bigAccounts, templateId: 7, rowCurrencyFromContent: true });
  assert.equal(accountOnly.rowCurrencyFromContent, true);
  assert.deepEqual(accountOnly.expandedBigAccountOptions.map((option) => [option.merchantId, option.currency]), [['A456', ''], ['B456', '']]);
  const legacy = build({ rows, bigAccounts, templateId: 7 });
  assert.equal(Object.hasOwn(legacy, 'rowCurrencyFromContent'), false);
  assert.deepEqual(legacy.expandedBigAccountOptions.map((option) => [option.merchantId, option.currency]),
    [['A456', 'USD'], ['A456', 'EUR'], ['B456', 'USD']]);
});

test('补录写种子前按记下的明细逐行核对账号，没有记下明细时不核对', () => {
  const calls = [];
  const assertRemembered = loadFunction('assertRememberedContextRowCurrencies', {
    assertRowCurrenciesFromContent: (options) => calls.push(options)
  });
  const detailRows = [['MerchantId', 'Currency']];
  assertRemembered({ template: { id: 7 }, mappings: [] });
  assert.equal(calls.length, 0);
  assertRemembered({ template: { id: 7 }, mappings: [], preparedDetailRows: detailRows });
  assert.deepEqual(calls.map((call) => [call.config.template.id, call.fileEntries[0].filePath, call.fileEntries[0].detailRows]),
    [[7, '__cached__', detailRows]]);
});

test('币种取自账单内容：批次构建前调用注入的核对，未注入时不核对', () => {
  const { createStatementGenerationHelpers } = require('../../../src/main-process/statement-generation');
  const calls = [];
  const failure = new FileValidationError('ROW_CURRENCY_NOT_MAINTAINED', '币种未维护');
  const helpers = createStatementGenerationHelpers({
    normalizeCell,
    FileValidationError,
    assertEntryRowCurrencies: (options) => { calls.push(options); throw failure; }
  });
  const fileEntries = [{ filePath: '/in/A123.xlsx', detailRows: [['BillDate', 'MerchantId', 'Currency'], ['2026-12-01', 'A456', 'EUR']] }];
  const config = { template: { id: 7 } };
  assert.throws(() => helpers.buildPreparedStatementBatchFromEntries({ config, fileEntries }), (error) => error === failure);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].config, config);
  assert.equal(calls[0].fileEntries, fileEntries);
});
