'use strict';

// v3.2.16：MerchantId「原始账单仅有币种无账户号」的主进程规则（spec §4.1、§4.4、§4.5）。
//   - 保存校验：Currency 必须映射到真实币种列（拆分 / 合并明细账单除外）；至少 1 组；币种必须在币种映射表中、
//     不区分大小写且不能重复，统一存大写；一个大账号可对应多个币种；不写入维护大账号的大账号表；
//   - 选项文字与存储标记往返：存储值不带 __FIXED__: 前缀，读回时不被当成「自己输入」或固定账号；
//   - 生成配置读取模板的 币种 → 大账号，没有配置时拒绝；
//   - 模板包 v6 带 currencyBigAccounts，v5 读为空，高于支持版本（v3.2.18 起为 v7）拒绝；
//   - 按文件名映射导入时识别本模式文件，用于跳过 / 阻断大账号选择。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');

const {
  buildFeatureFilterToken,
  getFeatureFilterRef,
  LEGACY_FEATURE_FILTER_ID,
  parseFeatureFilterToken,
  parseLogicValueToken,
  parseLogicValueFeatureFilterRef,
  buildLogicValueFeatureCandidate,
  resolveUsedFeatureFilters,
  upgradeLegacyFeatureFilter,
  FileValidationError,
  FIXED_FIELD_VALUE_PREFIX,
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
  normalizeCell,
  normalizeFeeAmountFormula,
  normalizeFeeFieldMappings,
  validateFeeFieldMappings,
  isFeeFieldMappingTemplateFieldExcluded,
  normalizeBillSplitRowFilterRules,
  normalizeRowFilterRules,
  normalizeCrossSheetBackfillRule
} = require('../../../src/backend/file-service');
const { TEMPLATE_TYPES, normalizeTemplateType } = require('../../../src/backend/database/utils');
const { currencyValueMappingDeps, pendingBillDeps, variableHeaderDeps } = require('../../helpers/statement-main-defaults');
const { normalizeMaintainedBigAccounts } = require('../../../src/main-process/big-account-recognition');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
const OPTION = '原始账单仅有币种无账户号';
const TARGET_FIELDS = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance', '是否拆分/合并明细账单'];

// main.js 顶层的字符串 / 数字常量（如 MERCHANT_ID_SELF_INPUT_OPTION、BILL_SPLIT_MERGE_MAPPING_FIELD）按源码取值，避免测试里抄一份。
function readTopLevelLiteralConstants() {
  const constants = {};
  MAIN_AST.body.forEach((node) => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    node.declarations.forEach((declaration) => {
      if (declaration.id.type === 'Identifier' && declaration.init && declaration.init.type === 'Literal') {
        constants[declaration.id.name] = declaration.init.value;
      }
    });
  });
  return constants;
}

function loadMainFunctions(names, deps) {
  const sources = names.map((name) => {
    const node = MAIN_AST.body.find((item) => item.type === 'FunctionDeclaration' && item.id && item.id.name === name);
    if (!node) throw new Error(`未找到 main.js 函数：${name}`);
    return MAIN_SOURCE.slice(node.start, node.end);
  });
  const depNames = Object.keys(deps);
  return Function(...depNames, `${sources.join('\n')}\nreturn { ${names.join(', ')} };`)(...depNames.map((key) => deps[key]));
}

const CONSTANTS = readTopLevelLiteralConstants();
const currencyBigAccountsByTemplateId = new Map();
const fns = loadMainFunctions([
  'validateTemplateConfiguration', 'validateRowCurrencyFromContentConfiguration',
  'isLegacyLogicValueDirectReference',
  'validateCurrencyBigAccountConfiguration',
  'collectFeatureFilterRefs',
  'getPrimaryMappedField',
  'getMappingFieldValues',
  'normalizeMappedFields',
  'expandBigAccountConfigurations',
  'decodeCustomInputMappingValue',
  'extractFixedMappingValue',
  'buildCompatibleBigAccounts',
  'normalizeMappingRows',
  'resolveCurrentMappings',
  'buildCurrencyBigAccountMappingConfig',
  'readTemplateBundleFile',
  'upgradeLegacyBundleFeatureFilterRefs',
  'isCurrencyOnlyMerchantMapping',
  'isMultiBigAccountMapping',
  'classifyCurrencyOnlyEntries',
  'isPreprocessRowFilterEnabled', 'isSingleDateFilterActive',
  'isDuplicateRowFilterEnabled', 'isFileNameAccountRecognitionEnabled', 'isNegativeAmountConversionEnabled', 'isRowCurrencyFromContentEnabled', 'isBidirectionalAccountMatchEnabled',
  'isCrossSheetBackfillEnabled'
], {
  ...CONSTANTS,
  ...pendingBillDeps(),
  // v3.2.19：逻辑取值（校验与映射归一化会引用）
  normalizeLogicValueFields: require('../../../src/backend/file-service').normalizeLogicValueFields,
  LOGIC_VALUE_MIN_FIELDS: require('../../../src/backend/file-service').LOGIC_VALUE_MIN_FIELDS,
  FIXED_FIELD_VALUE_PREFIX,
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
  // 「字段筛选特征值」（v3.2.18 多特征值）：校验、映射归一化与模板包读取会引用
  buildFeatureFilterToken,
  getFeatureFilterRef,
  LEGACY_FEATURE_FILTER_ID,
  parseFeatureFilterToken,
  parseLogicValueToken,
  parseLogicValueFeatureFilterRef,
  buildLogicValueFeatureCandidate,
  resolveUsedFeatureFilters,
  upgradeLegacyFeatureFilter,
  ADVANCED_MAPPING_FIELDS: [],
  CUSTOM_INPUT_TARGET_FIELDS: new Set(['MerchantId']),
  FileValidationError,
  normalizeCell,
  normalizeMaintainedBigAccounts,
  buildManagedMappingFields: () => TARGET_FIELDS.slice(),
  normalizeBundleTemplateHeaders: (headers) => headers.map((header) => normalizeCell(header)),
  normalizeBundleAccountMappings: () => [],
  database: { getTemplateCurrencyBigAccounts: (templateId) => currencyBigAccountsByTemplateId.get(templateId) || [] },
  fs,
  path
});

const TEMPLATE = { id: 7, name: 'SCB-GB', headers: ['日期', '币种', '收入', '支出', '摘要'] };
const CODES = ['CNY', 'USD', 'EUR', 'HKD'];

function mappingsWith(overrides = {}) {
  const base = {
    BillDate: '日期',
    MerchantId: OPTION,
    Currency: '币种',
    'Credit Amount': '收入',
    'Debit Amount': '支出',
    Balance: '无'
  };
  return Object.entries({ ...base, ...overrides }).map(([templateField, mappedField]) => ({
    templateField,
    mappedField,
    mappedFields: []
  }));
}

function validate(options = {}) {
  return fns.validateTemplateConfiguration({
    template: TEMPLATE,
    mappings: mappingsWith(options.mappings),
    enumValues: [],
    bigAccounts: options.bigAccounts || [],
    currencyBigAccounts: options.currencyBigAccounts || [],
    availableCurrencyCodes: options.availableCurrencyCodes === undefined ? CODES : options.availableCurrencyCodes
  });
}

function expectInvalid(options, pattern) {
  assert.throws(() => validate(options), (error) => {
    assert.equal(error.code, 'CURRENCY_BIG_ACCOUNT_INVALID');
    assert.match(error.message, pattern);
    return true;
  });
}

test('保存校验通过时：MerchantId 存不带前缀的标记，Currency 保留币种列，币种存大写，大账号表为空', () => {
  const result = validate({
    currencyBigAccounts: [
      { currency: 'usd', merchantId: ' NET1 ' },
      { currency: '', merchantId: '' },
      { currency: 'Hkd', merchantId: 'NET1' },
      { currency: 'EUR', merchantId: 'NET2' }
    ],
    // 切换前「自己输入」留下的大账号不随本模式保存
    bigAccounts: [{ merchantId: 'OLD', currencies: ['USD'] }]
  });

  const byField = new Map(result.mappings.map((mapping) => [mapping.templateField, mapping.mappedField]));
  assert.equal(byField.get('MerchantId'), MERCHANT_ID_CURRENCY_ONLY_MARKER);
  assert.ok(!MERCHANT_ID_CURRENCY_ONLY_MARKER.startsWith(FIXED_FIELD_VALUE_PREFIX));
  assert.equal(byField.get('Currency'), '币种');
  assert.deepEqual(result.currencyBigAccounts, [
    { currency: 'USD', merchantId: 'NET1' },
    { currency: 'HKD', merchantId: 'NET1' },
    { currency: 'EUR', merchantId: 'NET2' }
  ]);
  assert.deepEqual(result.bigAccounts, []);
});

test('保存校验：Currency 必须映射到原始账单中的单个币种列（拆分 / 合并明细账单除外）', () => {
  const pairs = [{ currency: 'USD', merchantId: 'NET1' }];
  expectInvalid({ mappings: { Currency: '' }, currencyBigAccounts: pairs }, /Currency 必须映射到原始账单中的币种列/);
  expectInvalid({ mappings: { Currency: '__FIXED__:USD' }, currencyBigAccounts: pairs }, /Currency 必须映射到原始账单中的币种列/);

  const withBillSplit = validate({
    mappings: { Currency: '', 'Credit Amount': '', 'Debit Amount': '', '是否拆分/合并明细账单': '是' },
    currencyBigAccounts: pairs
  });
  assert.deepEqual(withBillSplit.currencyBigAccounts, pairs);
});

test('保存校验：至少 1 组、币种与大账号都必填、币种在币种映射表中且不重复', () => {
  expectInvalid({ currencyBigAccounts: [] }, /至少维护 1 组币种与大账号/);
  expectInvalid({ currencyBigAccounts: [{ currency: '', merchantId: '' }] }, /至少维护 1 组币种与大账号/);
  expectInvalid({ currencyBigAccounts: [{ currency: 'USD', merchantId: 'N' }, { currency: '', merchantId: 'N2' }] }, /第 2 行币种为空/);
  expectInvalid({ currencyBigAccounts: [{ currency: 'USD', merchantId: '' }] }, /第 1 行大账号为空/);
  expectInvalid({ currencyBigAccounts: [{ currency: 'XYZ', merchantId: 'N' }] }, /第 1 行币种「XYZ」不在币种映射表中/);
  expectInvalid(
    { currencyBigAccounts: [{ currency: 'USD', merchantId: 'N1' }, { currency: 'usd', merchantId: 'N2' }] },
    /币种「USD」重复（第 1、2 行），一个币种只能对应一个大账号/
  );
  expectInvalid({ currencyBigAccounts: [{ currency: 'USD', merchantId: 'N' }], availableCurrencyCodes: [] }, /未读取到币种映射表/);
});

test('其他 MerchantId 模式不带 币种 → 大账号', () => {
  const result = fns.validateTemplateConfiguration({
    template: TEMPLATE,
    mappings: mappingsWith({ MerchantId: '摘要' }),
    enumValues: [],
    currencyBigAccounts: [{ currency: 'USD', merchantId: 'NET1' }],
    availableCurrencyCodes: CODES
  });
  assert.deepEqual(result.currencyBigAccounts, []);
});

test('读回时存储标记显示为选项文字，不当成「自己输入」或固定账号，Currency 保留', () => {
  assert.deepEqual(fns.decodeCustomInputMappingValue(MERCHANT_ID_CURRENCY_ONLY_MARKER), {
    isCustomInput: false,
    mappedField: OPTION,
    customValue: '',
    isMultiBigAccount: false
  });
  const storedMappings = mappingsWith({ MerchantId: MERCHANT_ID_CURRENCY_ONLY_MARKER });
  assert.deepEqual(fns.buildCompatibleBigAccounts({ mappings: storedMappings, bigAccounts: [] }), []);

  const rows = fns.normalizeMappingRows({ template: TEMPLATE, mappings: storedMappings, enumValues: [], bigAccounts: [] });
  const byField = new Map(rows.map((row) => [row.templateField, row]));
  assert.equal(byField.get('MerchantId').mappedField, OPTION);
  assert.equal(byField.get('MerchantId').isMultiBigAccount, false);
  assert.equal(byField.get('Currency').mappedField, '币种');

  // 读回的映射再保存仍是同一存储值（往返稳定）
  const revalidated = fns.validateTemplateConfiguration({
    template: TEMPLATE,
    mappings: rows,
    enumValues: [],
    currencyBigAccounts: [{ currency: 'USD', merchantId: 'NET1' }],
    availableCurrencyCodes: CODES
  });
  assert.equal(revalidated.mappings.find((mapping) => mapping.templateField === 'MerchantId').mappedField, MERCHANT_ID_CURRENCY_ONLY_MARKER);
});

test('生成配置读取模板的 币种 → 大账号，没有配置时拒绝', () => {
  currencyBigAccountsByTemplateId.set(7, [{ currency: 'USD', merchantId: 'NET1' }, { currency: 'EUR', merchantId: '' }]);
  assert.deepEqual(fns.buildCurrencyBigAccountMappingConfig(TEMPLATE, 'SCB-GB'), {
    templateName: 'SCB-GB',
    pairs: [{ currency: 'USD', merchantId: 'NET1' }]
  });

  currencyBigAccountsByTemplateId.set(7, []);
  assert.throws(
    () => fns.buildCurrencyBigAccountMappingConfig(TEMPLATE, 'SCB-GB'),
    (error) => error.code === 'CURRENCY_BIG_ACCOUNT_CONFIG_MISSING' && /SCB-GB/.test(error.message)
  );
});

test('模板包：v6 读取 currencyBigAccounts，v5 读为空，高于支持版本拒绝', (t) => {
  // v3.2.18：特征值包升为 v7；v3.2.19：用到拆分账单费用账单的包写 v8；v3.2.21：逻辑取值候补含特征值、用到费用账单字段映射
  //   特殊处理写 v9；用到跨 Sheet 回填的包写 v10；v3.2.24：含余额账单模板的包写 v11；v3.2.25：勾选「优先识读
  //   文件名/sheet名」的包写 v12；v3.2.26：勾选「单一日期文件过滤原始账单」的包写 v13；只用到本模式的包仍写 v6
  //   v3.2.27：含「明细+余额账单」模板的包写 v14；v3.2.28：勾选「发生额存在负数」的包写 v15
  //   v3.2.30：勾选「采用双向子串识别账户号」或「币种取自账单内容」的包写 v16
  //   v3.2.35：勾选「存在Pending账单」的包写 v18；v3.2.37：用到「模板表头字段不固定」「只识读文件名」或「需要生成自有及其他账户账单」的包写 v19
  //   v3.2.38：用到「原始账单为CP932 编码」「需要币种映射」或日期顺序「年月日时分秒」的包写 v20
  assert.equal(CONSTANTS.SUPPORTED_BUNDLE_VERSION, 20);
  assert.equal(CONSTANTS.SOURCE_CP932_BUNDLE_VERSION, 20);
  assert.equal(CONSTANTS.CURRENCY_VALUE_MAPPING_BUNDLE_VERSION, 20);
  assert.equal(CONSTANTS.COMPACT_DATE_TIME_BUNDLE_VERSION, 20);
  assert.equal(CONSTANTS.ALL_ACCOUNTS_BUNDLE_VERSION, 19);
  assert.equal(CONSTANTS.PENDING_BILL_BUNDLE_VERSION, 18);
  assert.equal(CONSTANTS.BIDIRECTIONAL_ACCOUNT_MATCH_BUNDLE_VERSION, 16);
  assert.equal(CONSTANTS.ROW_CURRENCY_FROM_CONTENT_BUNDLE_VERSION, 16);
  assert.equal(CONSTANTS.NEGATIVE_AMOUNT_CONVERSION_BUNDLE_VERSION, 15);
  assert.equal(CONSTANTS.SINGLE_DATE_FILTER_BUNDLE_VERSION, 13);
  assert.equal(CONSTANTS.FILE_NAME_ACCOUNT_RECOGNITION_BUNDLE_VERSION, 12);
  assert.equal(CONSTANTS.TEMPLATE_TYPE_BUNDLE_VERSION, 11);
  assert.equal(CONSTANTS.CROSS_SHEET_BACKFILL_BUNDLE_VERSION, 10);
  assert.equal(CONSTANTS.LOGIC_VALUE_BUNDLE_VERSION, 8);
  assert.equal(CONSTANTS.FEATURE_FILTER_BUNDLE_VERSION, 7);
  assert.equal(CONSTANTS.CURRENCY_ONLY_BUNDLE_VERSION, 6);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'currency-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (bundleVersion, extra = {}) => {
    const filePath = path.join(dir, `v${bundleVersion}.json`);
    fs.writeFileSync(filePath, JSON.stringify({
      bundleVersion,
      templates: [{ name: 'SCB-GB', headers: ['日期'], mappings: [], ...extra }]
    }));
    return filePath;
  };
  const readBundle = (filePath) => loadMainFunctions(['readTemplateBundleFile', 'upgradeLegacyBundleFeatureFilterRefs', 'normalizeBundleBillSplitMeta',
    'resolveBundleEntryTemplateType'], {
    ...CONSTANTS,
    ...pendingBillDeps(),
    ...variableHeaderDeps(),
    ...currencyValueMappingDeps(),
    FileValidationError,
    normalizeCell,
    normalizeFeeAmountFormula,
    normalizeFeeFieldMappings,
    validateFeeFieldMappings,
    isFeeFieldMappingTemplateFieldExcluded,
    normalizeBillSplitRowFilterRules,
    normalizeRowFilterRules,
    normalizeCrossSheetBackfillRule,
    getFeatureFilterRef,
    upgradeLegacyFeatureFilter,
    LEGACY_FEATURE_FILTER_ID,
    normalizeBundleTemplateHeaders: (headers) => headers,
    normalizeBundleAccountMappings: () => [],
    TEMPLATE_TYPES,
    normalizeTemplateType,
    fs
  }).readTemplateBundleFile(filePath);

  const v6 = readBundle(write(6, { currencyBigAccounts: [{ currency: ' usd ', merchantId: ' NET1 ' }] }));
  assert.deepEqual(v6.templates[0].currencyBigAccounts, [{ currency: 'usd', merchantId: 'NET1' }]);
  assert.deepEqual(readBundle(write(5)).templates[0].currencyBigAccounts, []);
  assert.throws(() => readBundle(write(CONSTANTS.SUPPORTED_BUNDLE_VERSION + 1)), /请升级应用后再导入/);

  // v3.2.24：模板类型只在 v≥11 且属于渠道的条目上认「余额账单」，其余一律按明细账单
  assert.equal(readBundle(write(11, { channelName: 'SCB', templateType: 'balance' })).templates[0].templateType, 'balance');
  assert.equal(readBundle(write(11, { templateType: 'balance' })).templates[0].templateType, 'detail');
  assert.equal(readBundle(write(11, { channelName: 'SCB' })).templates[0].templateType, 'detail');
  assert.equal(readBundle(write(10, { channelName: 'SCB', templateType: 'balance' })).templates[0].templateType, 'detail');
});

test('按文件名映射导入：识别本模式文件，用于跳过或阻断大账号选择', () => {
  const configs = new Map([
    [1, { exportMappings: [{ templateField: 'MerchantId', mappedField: MERCHANT_ID_CURRENCY_ONLY_MARKER }] }],
    [2, { exportMappings: [{ templateField: 'MerchantId', mappedField: '__FIXED__:__MULTI_BIG_ACCOUNT__' }] }]
  ]);
  const currencyOnlyEntry = { filePath: '/x/币种账单.xlsx', matchedTemplateId: 1 };
  const multiEntry = { filePath: '/x/自己输入.xlsx', matchedTemplateId: 2 };

  assert.deepEqual(fns.classifyCurrencyOnlyEntries([currencyOnlyEntry, currencyOnlyEntry], configs), {
    currencyOnlyFileNames: ['币种账单.xlsx', '币种账单.xlsx'],
    allCurrencyOnly: true
  });
  assert.deepEqual(fns.classifyCurrencyOnlyEntries([currencyOnlyEntry, multiEntry], configs), {
    currencyOnlyFileNames: ['币种账单.xlsx'],
    allCurrencyOnly: false
  });
  assert.deepEqual(fns.classifyCurrencyOnlyEntries([multiEntry], configs), { currencyOnlyFileNames: [], allCurrencyOnly: false });
  assert.equal(fns.isMultiBigAccountMapping(configs.get(1).exportMappings), false);
});

// B132：「自己输入」大账号的重复校验按（大账号, 币种）结构化判断，账号或币种本身含 @@ 时不同账户不误判为重复
test('保存校验（自己输入）：账号或币种含 @@ 的不同账户不判重复；同一大账号同一币种仍判重复', () => {
  const selfInput = (bigAccounts) => validate({ mappings: { MerchantId: CONSTANTS.MERCHANT_ID_SELF_INPUT_OPTION }, bigAccounts });
  assert.doesNotThrow(() => selfInput([
    { merchantId: 'A@@B', currencies: ['USD'] },
    { merchantId: 'A', currencies: ['B@@USD'] }
  ]));
  assert.throws(() => selfInput([
    { merchantId: 'A', currencies: ['USD'] },
    { merchantId: 'A', currencies: ['USD'] }
  ]), /大账号 A 的币种 USD 重复/);
});
