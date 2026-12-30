'use strict';

// v3.2.38「需要币种映射」、日期顺序「年月日时分秒」在 main.js 里的接线：生成配置、活动日志的写法、模板包版本、错误明细带回界面
//   （spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §3、§5）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const { FileValidationError, normalizeCell } = require('../../../src/backend/file-service');
const { allAccountsDeps, currencyValueMappingDeps, variableHeaderDeps } = require('../../helpers/statement-main-defaults');

const SOURCE = fs.readFileSync(path.join(__dirname, '../../../src/main.js'), 'utf8');
const AST = acorn.parse(SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
function load(name, deps = {}) {
  const node = AST.body.find((item) => item.type === 'FunctionDeclaration' && item.id.name === name);
  assert.ok(node, name);
  const all = { FileValidationError, normalizeCell, ...variableHeaderDeps(), ...allAccountsDeps(), ...currencyValueMappingDeps(), ...deps };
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
    isFileNameOnlyRecognitionEnabled: load('isFileNameOnlyRecognitionEnabled'), isAllAccountsEnabled: load('isAllAccountsEnabled'),
    isPendingBillEnabled: () => false, normalizePendingBillConfig: () => null
  });
  const allAccounts = { mappings: [{ templateField: '需要生成自有及其他账户账单', mappedField: '是' }] };
  assert.equal(version([allAccounts]), 19);
  assert.equal(version([allAccounts, { mappings: [], currencyValueMappingConfig: CONFIG }]), 20);
  assert.equal(version([{ mappings: [], currencyValueMappingConfig: { ...CONFIG, enabled: false } }]), 20);
  assert.equal(version([allAccounts, { mappings: [], dateFormat: 'YMDHMS' }]), 20);
  assert.equal(version([allAccounts, { mappings: [], dateFormat: 'DMY', currencyValueMappingConfig: null }]), 19);
});

test('币种写法没有配置的错误：明细带回界面弹窗列出', () => {
  const isDetailed = load('isDetailedImportErrorCode');
  assert.deepEqual(['CURRENCY_VALUE_UNMAPPED', 'CURRENCY_BIG_ACCOUNT_UNMAPPED', 'CURRENCY_VALUE_MAPPING_INVALID'].map(isDetailed), [true, true, false]);
});
