// 网银账单：【提取大账号顺序】默认只认完全相同 + 个性化映射设置「采用双向子串识别账户号」（v3.2.30）集成验证
//   覆盖：真实主库（仓储）+ main.js 中真实的映射校验、生成配置、识别依据、顺序证据、提取与模板包读写函数 + 真实 csv 读取
//   ① 保存：开关存为映射行（勾选 是、未勾 ''），生成配置只在勾选时带标记；非「是」的值规范为未勾选；不作为导出字段
//   ② 钱包账单（表头上方只有笔数、合计、钱包名）：未勾选、勾选都按账户映射提取出账号与币种，不被笔数 1、0 带偏；
//      没有账户映射时未勾选提取不到，勾选后沿用原来的模糊识别
//   ③ 账号与文字写在同一格：未勾选提取不到，勾选后按模糊结果提取；单元格与大账号完全相同时两种设置都按精确提取
//   ④ 模板包：勾选时写 v16，读包保留开关，只支持到 v15 的旧版整包拒绝；未勾选时版本不变
//   ⑤ 模板【更新】不把开关值当作源字段引用
//   ⑥ 两段账单：第一段交易里写着的另一个大账号不被直接识别当成第二段的账号；第二段表头上方的期初余额、笔数等说明行
//      （收支为 0，或数值落在收入列但没有日期）不当成第一段的交易，不截掉它上面的第二段账号；带发生额的行（含没写日期的交易、
//      数值落在收入列的钱包名行）不作第二段的账号候选；这类没写日期的行里有另一个大账号（如落在收入列的第二段账号）、
//      与第二段取到的账号不同或没取到时转人工，相同时照常认出（v3.2.30 release 审查）
//   取值顺序的各档组合由 tests/unit/main-process/statement-big-account-preview.test.js 覆盖。
//
// 用法：node scripts/integration/statement-big-account-exact-match.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const acorn = require('acorn');
const { completeStatementMain } = require('../../tests/helpers/statement-main-defaults');

const { AppDatabase } = require('../../src/backend/database');
const {
  buildFeatureFilterToken,
  buildLogicValueToken,
  buildMappedRows,
  extractHeaders,
  FileValidationError,
  FIXED_FIELD_VALUE_PREFIX,
  getFeatureFilterRef,
  LEGACY_FEATURE_FILTER_ID,
  loadCurrencyMappings,
  LOGIC_VALUE_MIN_FIELDS,
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
  normalizeBillSplitRowFilterRules,
  normalizeCell,
  normalizeFeatureFilterList,
  normalizeFeeAmountFormula,
  normalizeFeeFieldMappings,
  validateFeeFieldMappings,
  isFeeFieldMappingTemplateFieldExcluded,
  normalizeLogicValueFields,
  normalizeRowFilterRules,
  parseFeatureFilterToken,
  parseLogicValueToken,
  parseLogicValueFeatureFilterRef,
  buildLogicValueFeatureCandidate,
  PREPROCESS_ROW_FILTER_MISSING_MESSAGE,
  hasCrossSheetBackfillSettings,
  normalizeCrossSheetBackfillRule,
  validateCrossSheetBackfillRule,
  resolveUsedFeatureFilters,
  upgradeLegacyFeatureFilter,
  validateBillSplitRowFilterRules,
  validateFeeAmountFormula,
  validateRowFilterRules
} = require('../../src/backend/file-service');
const {
  createTemplateHeaderUpdateTools,
  diffTemplateHeaders
} = require('../../src/main-process/template-header-update');
const { splitTemplateName } = require('../../src/backend/balance-seed-store');
const channelIdentity = require('../../src/main-process/statement-channel-identity');

const ROOT = path.join(__dirname, '..', '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
const ORDERED_FIELDS = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'];
const ENUM_VALUES = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Remark', 'Balance'];

let passed = 0;
let failed = 0;
const failures = [];

function assertEq(actual, expected, label) {
  const aJson = JSON.stringify(actual);
  const eJson = JSON.stringify(expected);
  if (aJson === eJson) { passed++; return; }
  failed++; failures.push({ label, actual, expected });
}
function captureError(fn) {
  try { fn(); } catch (error) { return error; }
  return null;
}

function loadMainConstants(names) {
  const wanted = new Set(names);
  const sources = MAIN_AST.body
    .filter((node) => node.type === 'VariableDeclaration'
      && node.declarations.some((declarator) => declarator.id && wanted.has(declarator.id.name)))
    .map((node) => MAIN_SOURCE.slice(node.start, node.end));
  return Function(`${sources.join('\n')}\nreturn { ${names.join(', ')} };`)();
}

function loadMainFunctions(names, deps = {}) {
  const sources = names.map((name) => {
    const node = MAIN_AST.body.find((item) => item.type === 'FunctionDeclaration' && item.id && item.id.name === name);
    if (!node) throw new Error(`未找到 main.js 函数：${name}`);
    return MAIN_SOURCE.slice(node.start, node.end);
  });
  deps = completeStatementMain({ ast: MAIN_AST, source: MAIN_SOURCE, sources, deps });
  const depNames = Object.keys(deps);
  return Function(...depNames, `${sources.join('\n')}\nreturn { ${names.join(', ')} };`)(...depNames.map((key) => deps[key]));
}

// v3.2.24：模板类型（明细账单 / 余额账单）——模板包读写与保存校验用到的主库工具
const TEMPLATE_TYPE_DEPS = (() => {
  const { BALANCE_TEMPLATE_FIELDS, TEMPLATE_TYPES, normalizeTemplateType } = require('../../src/backend/database/utils');
  return { BALANCE_TEMPLATE_FIELDS, TEMPLATE_TYPES, normalizeTemplateType };
})();

const CONSTANTS = loadMainConstants([
  'BALANCE_DISABLED_OPTION', 'BALANCE_CALCULATED_OPTION', 'MERCHANT_ID_SELF_INPUT_OPTION', 'MERCHANT_ID_MULTI_ACCOUNT_MARKER',
  'MERCHANT_ID_CURRENCY_ONLY_OPTION',
  'CONCAT_FIELDS_MAPPING_FIELD', 'FEATURE_FILTER_MAPPING_FIELD', 'LOGIC_VALUE_MAPPING_FIELD', 'CUSTOM_INPUT_TARGET_FIELDS',
  'SIGNED_AMOUNT_MAPPING_FIELD', 'AMOUNT_BASED_NAME_MAPPING_FIELD', 'AMOUNT_BASED_ACCOUNT_MAPPING_FIELD',
  'AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD', 'AMOUNT_SPLIT_BY_FIELD_ENABLED_OPTION',
  'BILL_SPLIT_MERGE_MAPPING_FIELD', 'BILL_SPLIT_MERGE_ENABLED_OPTION', 'REUSE_MODULE_MAPPING_FIELD', 'REUSE_MODULE_DEFAULT_OPTION',
  'BILL_SPLIT_ROW_FILTER_MAPPING_FIELD', 'BILL_SPLIT_ROW_FILTER_ENABLED_OPTION',
  'PREPROCESS_ROW_FILTER_MAPPING_FIELD', 'PREPROCESS_ROW_FILTER_ENABLED_OPTION', 'DUPLICATE_ROW_FILTER_MAPPING_FIELD',
  'DUPLICATE_ROW_FILTER_ENABLED_OPTION', 'FILE_NAME_ACCOUNT_RECOGNITION_MAPPING_FIELD', 'FILE_NAME_ACCOUNT_RECOGNITION_ENABLED_OPTION', 'FILE_NAME_ONLY_RECOGNITION_MAPPING_FIELD', 'NEGATIVE_AMOUNT_CONVERSION_MAPPING_FIELD', 'NEGATIVE_AMOUNT_CONVERSION_ENABLED_OPTION', 'ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD', 'ROW_CURRENCY_FROM_CONTENT_ENABLED_OPTION', 'PENDING_BILL_MAPPING_FIELD', 'PENDING_BILL_ENABLED_OPTION', 'ALL_ACCOUNTS_MAPPING_FIELD', 'ALL_ACCOUNTS_ENABLED_OPTION', 'SOURCE_CP932_MAPPING_FIELD', 'SOURCE_CP932_ENABLED_OPTION', 'BIDIRECTIONAL_ACCOUNT_MATCH_MAPPING_FIELD', 'BIDIRECTIONAL_ACCOUNT_MATCH_ENABLED_OPTION', 'CROSS_SHEET_BACKFILL_MAPPING_FIELD', 'CROSS_SHEET_BACKFILL_ENABLED_OPTION', 'PREPROCESS_FIELDS',
  'ADVANCED_MAPPING_FIELDS', 'BILL_SPLIT_GROUP_FIELDS', 'FILENAME_MAPPING_TEMPLATE_ID', 'MISSING_ENUM_MESSAGE',
  'LEGACY_ORIENTED_MAPPINGS_MESSAGE',
  'SUPPORTED_BUNDLE_VERSION', 'NEGATIVE_AMOUNT_CONVERSION_BUNDLE_VERSION', 'ROW_CURRENCY_FROM_CONTENT_BUNDLE_VERSION', 'BIDIRECTIONAL_ACCOUNT_MATCH_BUNDLE_VERSION', 'SINGLE_DATE_FILTER_BUNDLE_VERSION', 'FILE_NAME_ACCOUNT_RECOGNITION_BUNDLE_VERSION', 'TEMPLATE_TYPE_BUNDLE_VERSION', 'LOGIC_VALUE_FEATURE_BUNDLE_VERSION', 'FEE_FIELD_MAPPING_BUNDLE_VERSION', 'CROSS_SHEET_BACKFILL_BUNDLE_VERSION', 'LOGIC_VALUE_BUNDLE_VERSION', 'FEATURE_FILTER_BUNDLE_VERSION', 'CURRENCY_ONLY_BUNDLE_VERSION', 'BASE_BUNDLE_VERSION'
]);
const TOGGLE = CONSTANTS.BIDIRECTIONAL_ACCOUNT_MATCH_MAPPING_FIELD;

function createMain(database, overrides = {}) {
  return loadMainFunctions([
    'validateTemplateConfiguration', 'validateRowCurrencyFromContentConfiguration', 'validateFeatureFiltersPayload', 'collectFeatureFilterRefs', 'buildExportTargetFields',
    'buildMappingTargetFields', 'buildManagedMappingFields', 'isPreprocessRowFilterEnabled', 'isSingleDateFilterActive', 'isDuplicateRowFilterEnabled', 'isFileNameAccountRecognitionEnabled', 'isNegativeAmountConversionEnabled', 'isRowCurrencyFromContentEnabled', 'isBidirectionalAccountMatchEnabled', 'isCrossSheetBackfillEnabled',
    'usesLogicValueMapping', 'isLegacyLogicValueDirectReference', 'getPrimaryMappedField',
    'getMappingFieldValues', 'normalizeMappedFields', 'resolveCurrentMappings', 'decodeCustomInputMappingValue',
    'normalizeMappingRows', 'normalizeExportMappingRows', 'buildCompatibleBigAccounts', 'isFilenameMappingMode',
    'getTemplateMappingConfig', 'buildMappedFieldLookup', 'normalizeLookupMappingValue', 'buildStatementGenerationConfig', 'assertRowCurrencyFromContentSources',
    'buildPreprocessRowFilterRules', 'buildCrossSheetBackfillRule', 'resolveStatementFeatureFilters', 'buildBillSplitMergeConfig', 'buildAmountSplitByFieldConfig',
    'isSingleDateFilterUsedInGroup', 'buildMappedRowsForFile', 'validateBillSplitMappingsPayload', 'validateCurrencyBigAccountConfiguration',
    'buildCurrencyBigAccountMappingConfig', 'isCurrencyOnlyMerchantMapping', 'normalizeBundleTemplateHeaders',
    'normalizeBundleBillSplitMeta', 'isLegacyOrientedTemplateMappings', 'buildTemplateFieldReferenceInput',
    'readTemplateBundleFile', 'resolveBundleEntryTemplateType', 'resolveTemplateBundleVersion', 'upgradeLegacyBundleFeatureFilterRefs',
    'buildDuplicateReviewConfigStamp'
  ], {
    ...CONSTANTS,
    ...TEMPLATE_TYPE_DEPS,
    createHash: require('node:crypto').createHash,
    templateHeaderUpdateTools: createTemplateHeaderUpdateTools(CONSTANTS),
    diffTemplateHeaders,
    extractHeaders,
    database,
    resolveGenerationGroupKey: require('../../src/main-process/statement-channel-identity').resolveGenerationGroupKey,
    fs,
    path,
    normalizeCell,
    normalizeFeeAmountFormula,
    normalizeFeeFieldMappings,
    validateFeeFieldMappings,
    isFeeFieldMappingTemplateFieldExcluded,
    normalizeBillSplitRowFilterRules,
    normalizeRowFilterRules,
    validateFeeAmountFormula,
    validateBillSplitRowFilterRules,
    validateRowFilterRules,
    PREPROCESS_ROW_FILTER_MISSING_MESSAGE,
    hasCrossSheetBackfillSettings,
    normalizeCrossSheetBackfillRule,
    validateCrossSheetBackfillRule,
    FileValidationError,
    FIXED_FIELD_VALUE_PREFIX,
    MERCHANT_ID_CURRENCY_ONLY_MARKER,
    buildFeatureFilterToken,
    buildLogicValueToken,
    normalizeLogicValueFields,
    LOGIC_VALUE_MIN_FIELDS,
    getFeatureFilterRef,
    LEGACY_FEATURE_FILTER_ID,
    normalizeFeatureFilterList,
    parseFeatureFilterToken,
    parseLogicValueToken,
    parseLogicValueFeatureFilterRef,
    buildLogicValueFeatureCandidate,
    resolveUsedFeatureFilters,
    upgradeLegacyFeatureFilter,
    buildMappedRows,
    loadCurrencyMappings,
    splitTemplateName,
    resolveStatementOutputName: channelIdentity.resolveStatementOutputName,
    getCurrencyMappingTablePath: () => path.join(ROOT, 'assets', '币种映射表.xlsx'),
    getEnumConfig: () => ({ filePath: 'COMMON枚举.xlsx' }),
    loadEnumValues: () => ENUM_VALUES.slice(),
    expandBigAccountConfigurations: (items) => (Array.isArray(items) ? items : []),
    createStatementWorkbookReadGuard: () => undefined,
    buildBigAccountRecognitionBasis: () => null,
    finalizeBigAccountRecognitionBasis: () => null,
    // v3.2.27：登记按明细+余额账单模板读取的文件（本脚本没有这类模板）
    rememberDualTemplateSourceFile: () => {},
    normalizeBundleAccountMappings: () => [],
    ensureStorageRoot: () => BIG_ACCOUNT_STORAGE_ROOT,
    ...overrides
  });
}

const BIG_ACCOUNT_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-big-account-exact-match-storage-'));
process.on('exit', () => fs.rmSync(BIG_ACCOUNT_STORAGE_ROOT, { recursive: true, force: true }));

const openedDatabases = [];

function openDatabase(filePath) {
  const database = new AppDatabase(filePath);
  openedDatabases.push(database);
  database.init();
  return database;
}

function closeDatabase(database) {
  database.close();
  const index = openedDatabases.indexOf(database);
  if (index >= 0) openedDatabases.splice(index, 1);
}
const recognitionModule = require('../../src/main-process/big-account-recognition');

const TEMPLATE_NAME = 'DBS-SG 钱包';
const WALLET_HEADERS = ['Time', 'Date', 'Transaction Id', 'Credit', 'Debit', 'Balance', 'Comment'];
const WALLET_BIG_ACCOUNTS = [
  { merchantId: '1002003001', currencies: ['NGN'] },
  { merchantId: '0702003002', currencies: ['NGN'] },
  { merchantId: '913468', currencies: ['USD'] }
];
const WALLET_ACCOUNT_MAPPINGS = [
  { bankAccountId: 'Default NGN Wallet', clearingAccountId: '1002003001' },
  { bankAccountId: 'NGN Wallet 1', clearingAccountId: '0702003002' }
];
const WALLET_DATA_ROW = ['06:19:17', '24/09/2026', 'TX-0001', '', '5000.50', '3000.25', 'P_TEST_0001'];
// 与出问题的账单同结构：首行为空，统计信息从第 3 列开始，表头在第 9 行
const WALLET_SUMMARY_ROWS = [
  [],
  ['', '', 'Currency', 'NGN', 'Transaction Type', 'All'],
  ['', '', 'Number of Credit Transaction(s)', '0', 'Number of Debit Transaction(s)', '1'],
  ['', '', 'Total Credit Amount', '0', 'Total Debit Amount', '5000.5'],
  ['', '', 'Period Opening Balance (24/09/2026)', '8000.75', 'Period Closing Balance (24/09/2026)', '3000.25'],
  ['', '', 'Wallet Name', 'NGN Wallet 1', 'Total Number of Transactions', '1'],
  [],
  []
];

function draftMappings(toggle) {
  return [
    { templateField: 'BillDate', mappedField: 'Date', mappedFields: [] },
    // MerchantId 由大账号决定（界面上的「取清结算系统银行账户信息表」）
    { templateField: 'MerchantId', mappedField: '取清结算系统银行账户信息表', mappedFields: [] },
    { templateField: 'Credit Amount', mappedField: 'Credit', mappedFields: [] },
    { templateField: 'Debit Amount', mappedField: 'Debit', mappedFields: [] },
    { templateField: TOGGLE, mappedField: toggle, mappedFields: [] }
  ];
}

// 按界面【保存】口径：先经 validateTemplateConfiguration 校验，再写库
function saveTemplate(database, main, toggle) {
  const existing = database.listTemplates().find((item) => item.name === TEMPLATE_NAME);
  const template = existing || database.upsertTemplate({ name: TEMPLATE_NAME, sourceFileName: 'wallet.csv', headers: WALLET_HEADERS });
  const validated = main.validateTemplateConfiguration({
    template: database.getTemplate(template.id),
    mappings: draftMappings(toggle),
    bigAccounts: WALLET_BIG_ACCOUNTS,
    enumValues: ENUM_VALUES
  });
  const bigAccountRows = WALLET_BIG_ACCOUNTS.flatMap((item) => item.currencies.map((currency) => ({ merchantId: item.merchantId, currency })));
  database.saveMappings(template.id, validated.mappings, bigAccountRows, [], 'auto', null, {});
  return { template: database.getTemplate(template.id), validated };
}

function generationConfigOf(main, templateId) {
  const config = main.getTemplateMappingConfig(templateId);
  return main.buildStatementGenerationConfig({
    template: config.template,
    mappings: config.exportMappings,
    orderedTargetFields: ORDERED_FIELDS,
    allowManagedMerchantWithoutSelection: true
  });
}

function writeCsv(filePath, rowsAboveHeader) {
  const lines = [...rowsAboveHeader, WALLET_HEADERS, WALLET_DATA_ROW].map((row) => row.join(','));
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

// 真实的识别链路：映射读取时构建识别依据 → 顺序证据 → 提取（IPC file:extract-big-account-order 的主进程实现）
function createExtractor(database) {
  const recognitionFns = loadMainFunctions([
    'findHeaderRowNumbersInRawRows', 'buildBigAccountRecognitionBasis', 'finalizeBigAccountRecognitionBasis', 'identifyAccountBlocks',
    'isHeaderOnlyDetailRows', 'findBigAccountMatchInRows', 'identifyAccountsFromRecognitionBasis', 'findSelfInputBigAccountBridge',
    'buildBigAccountSelectionRows', 'selectPendingBigAccountRows', 'buildBigAccountOrderEvidence', 'extractBigAccountOrderFromEvidence',
    'buildManagedMerchantLookupFlags', 'isRowCurrencyFromContentEnabled'
  ], {
    path,
    normalizeCell,
    FIXED_FIELD_VALUE_PREFIX,
    MERCHANT_ID_SELF_INPUT_OPTION: CONSTANTS.MERCHANT_ID_SELF_INPUT_OPTION,
    MERCHANT_ID_MULTI_ACCOUNT_MARKER: CONSTANTS.MERCHANT_ID_MULTI_ACCOUNT_MARKER,
    ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD: CONSTANTS.ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD,
    ROW_CURRENCY_FROM_CONTENT_ENABLED_OPTION: CONSTANTS.ROW_CURRENCY_FROM_CONTENT_ENABLED_OPTION,
    buildExpectedHeaderCandidates: require('../../src/backend/file-service/common').buildExpectedHeaderCandidates,
    matchMerchantIds: recognitionModule.matchMerchantIds,
    expandBigAccountConfigurations: recognitionModule.normalizeMaintainedBigAccounts,
    isZeroOrBlankAmount: require('../../src/backend/file-service/normalizers').isZeroOrBlankAmount
  });
  const main = createMain(database, {
    buildBigAccountRecognitionBasis: recognitionFns.buildBigAccountRecognitionBasis,
    finalizeBigAccountRecognitionBasis: recognitionFns.finalizeBigAccountRecognitionBasis
  });
  const extract = (templateId, filePath) => {
    const templateConfig = main.getTemplateMappingConfig(templateId);
    const detailRows = main.buildMappedRowsForFile({ config: generationConfigOf(main, templateId), inputFilePath: filePath });
    const fileEntries = [{ filePath, detailRows, ...recognitionFns.buildManagedMerchantLookupFlags(templateConfig.exportMappings) }];
    const pendingContext = {
      statementSelectionSessionId: 'exact-match-session',
      template: templateConfig.template,
      bigAccounts: WALLET_BIG_ACCOUNTS,
      fileEntries,
      rows: recognitionFns.buildBigAccountSelectionRows(fileEntries),
      rowsWithEmptyBlocks: recognitionFns.buildBigAccountSelectionRows(fileEntries, { includeEmptyBlocks: true })
    };
    pendingContext.bigAccountOrderEvidence = recognitionFns.buildBigAccountOrderEvidence(pendingContext);
    const result = recognitionFns.extractBigAccountOrderFromEvidence(pendingContext, pendingContext.rows.map((row) => row.index));
    return result.status === 'ok'
      ? result.accounts.map((account) => [account.merchantId, account.currency, account.matchType])
      : [result.status, (result.failedRows || []).length];
  };
  return { main, extract, flagsOf: (templateId) => recognitionFns.buildManagedMerchantLookupFlags(main.getTemplateMappingConfig(templateId).exportMappings) };
}

function verifySave(database, main) {
  const { template, validated } = saveTemplate(database, main, '是');
  const stored = () => database.getTemplateMappings(template.id).mappings.find((mapping) => mapping.templateField === TOGGLE);
  const config = generationConfigOf(main, template.id);
  assertEq([stored() && stored().mappedField, config.bidirectionalAccountMatchEnabled], ['是', true],
    '① 勾选：开关存为映射行，生成配置带标记');
  assertEq([validated.mappings.filter((mapping) => mapping.templateField === TOGGLE).length, config.exportTargetFields.includes(TOGGLE)],
    [1, false], '① 开关不作为导出字段');
  const { validated: unknownValue } = saveTemplate(database, main, '随便');
  const uncheckedConfig = generationConfigOf(main, template.id);
  assertEq([unknownValue.mappings.find((mapping) => mapping.templateField === TOGGLE).mappedField, (stored() || {}).mappedField || '',
    Object.hasOwn(uncheckedConfig, 'bidirectionalAccountMatchEnabled')],
  ['', '', false], '① 非「是」的值规范为未勾选，生成配置不带标记（与此前的配置相同）');
  return template;
}

function verifyWalletStatement(dir, database, extractor, template) {
  const wallet = path.join(dir, 'NGN Wallet 1 Statement.csv');
  writeCsv(wallet, WALLET_SUMMARY_ROWS);
  const setToggle = (toggle) => saveTemplate(database, extractor.main, toggle);
  const setAccountMappings = (mappings) => database.saveAccountMappings({ templateId: template.id }, mappings);

  setAccountMappings(WALLET_ACCOUNT_MAPPINGS);
  setToggle('');
  assertEq(extractor.flagsOf(template.id), { selfInputMerchant: true, skipDirectMerchantLookup: false },
    '② 前提：模板 MerchantId 由大账号决定，先直接识别、再用账户映射');
  const uncheckedRows = extractor.main.buildMappedRowsForFile({ config: generationConfigOf(extractor.main, template.id), inputFilePath: wallet });
  assertEq([uncheckedRows.bigAccountRecognitionBasis.bridgeClearingIdsByBlock, uncheckedRows.bigAccountRecognitionBasis.bridgeMatchTypesByBlock,
    Object.hasOwn(uncheckedRows.bigAccountRecognitionBasis, 'bidirectionalSubstring')],
  [['0702003002'], ['exact'], false], '② 未勾选：识别依据里钱包名按账户映射精确换出账号，不带双向子串标记');
  assertEq(extractor.extract(template.id, wallet), [['0702003002', 'NGN', 'exact']],
    '② 未勾选：提取出账户映射的账号与币种，不被笔数 1、0 带偏');
  setToggle('是');
  const checkedRows = extractor.main.buildMappedRowsForFile({ config: generationConfigOf(extractor.main, template.id), inputFilePath: wallet });
  assertEq(checkedRows.bigAccountRecognitionBasis.bidirectionalSubstring, true, '② 勾选：识别依据带双向子串标记');
  assertEq(extractor.extract(template.id, wallet), [['0702003002', 'NGN', 'exact']],
    '② 勾选：账户映射的精确结果排在大账号的模糊结果之前');

  setAccountMappings([]);
  assertEq(extractor.extract(template.id, wallet), [['913468', 'USD', 'fuzzy']],
    '② 勾选且没有账户映射：沿用原来的模糊识别（笔数 1 是 913468 的一段）');
  setToggle('');
  assertEq(extractor.extract(template.id, wallet), ['error', 1], '② 未勾选且没有账户映射：提取不到，由用户手动选择');
}

function verifyAccountInText(dir, database, extractor, template) {
  const labelled = path.join(dir, 'labelled.csv');
  const exact = path.join(dir, 'exact.csv');
  writeCsv(labelled, [['Account No: 0702003002', 'Statement Period', '24/09/2026'], []]);
  writeCsv(exact, [['Account No', '0702003002', 'Statement Period', '24/09/2026'], []]);
  const setToggle = (toggle) => saveTemplate(database, extractor.main, toggle);
  setToggle('');
  assertEq([extractor.extract(template.id, labelled), extractor.extract(template.id, exact)],
    [['error', 1], [['0702003002', 'NGN', 'exact']]],
    '③ 未勾选：账号与文字写在同一格提取不到；单元格与大账号完全相同按精确提取');
  setToggle('是');
  assertEq([extractor.extract(template.id, labelled), extractor.extract(template.id, exact)],
    [[['0702003002', 'NGN', 'fuzzy']], [['0702003002', 'NGN', 'exact']]],
    '③ 勾选：账号与文字写在同一格按模糊结果提取；完全相同的仍按精确提取');
}

function verifyBundleAndReferences(dir, database, main, template) {
  saveTemplate(database, main, '是');
  const entry = database.listTemplateBundleEntries().find((item) => item.name === template.name);
  assertEq([
    main.resolveTemplateBundleVersion([{ mappings: [] }]),
    main.resolveTemplateBundleVersion([{ mappings: [{ templateField: TOGGLE, mappedField: '' }] }]),
    main.resolveTemplateBundleVersion([{ mappings: [{ templateField: TOGGLE, mappedField: '是' }] }]),
    main.resolveTemplateBundleVersion([entry]),
    CONSTANTS.BIDIRECTIONAL_ACCOUNT_MATCH_BUNDLE_VERSION,
    CONSTANTS.SUPPORTED_BUNDLE_VERSION
  ], [CONSTANTS.BASE_BUNDLE_VERSION, CONSTANTS.BASE_BUNDLE_VERSION, 16, 16, 16, 20], '④ 勾选时写 v16（可读最高版本为 20），未勾选时版本不变');
  const bundlePath = path.join(dir, 'bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify({ bundleVersion: main.resolveTemplateBundleVersion([entry]), channels: [], templates: [entry] }), 'utf8');
  const readEntry = main.readTemplateBundleFile(bundlePath).templates[0];
  assertEq(readEntry.mappings.find((mapping) => mapping.templateField === TOGGLE).mappedField, '是', '④ 读包保留开关');
  const legacyReader = createMain(database, { SUPPORTED_BUNDLE_VERSION: 15 });
  const rejected = captureError(() => legacyReader.readTemplateBundleFile(bundlePath));
  assertEq([Boolean(rejected), /请升级应用后再导入/.test(String(rejected && rejected.message))], [true, true],
    '④ 只支持到 v15 的旧版整包拒绝并提示升级');

  const tools = createTemplateHeaderUpdateTools(CONSTANTS);
  const input = main.buildTemplateFieldReferenceInput(main.getTemplateMappingConfig(template.id));
  assertEq(tools.collectTemplateFieldReferences(input).some((reference) => reference.field === '是' || reference.target === TOGGLE), false,
    '⑤ 模板【更新】不把开关值当作源字段引用');
  assertEq(captureError(() => tools.assertTemplateFieldReferencesAvailable({ name: template.name, headers: WALLET_HEADERS }, input)), null,
    '⑤ 勾选开关不会被生成前的失效引用拦截');
}

// v3.2.30 release 审查：两段账单的第一段末笔交易备注里写着另一个已维护大账号（913468），离第二段表头不到 10 行。
//   直接识别不能把它当成第二段的账号：第二段账号写在带文字的单元格里时认不出、转人工；与账户映射完全相同时取映射结果
function verifySegmentBoundary(dir, database, extractor, template) {
  const writeSegments = (filePath, secondAccountRow) => {
    const rows = [
      ['Account No', '1002003001'],
      WALLET_HEADERS,
      ['06:19:17', '24/09/2026', 'TX-0001', '100', '', '3100.25', '913468'],
      secondAccountRow,
      WALLET_HEADERS,
      ['07:00:00', '25/09/2026', 'TX-0002', '', '50', '2950.25', 'P_TEST_0002']
    ];
    fs.writeFileSync(filePath, `${rows.map((row) => row.join(',')).join('\n')}\n`, 'utf8');
  };
  const labelled = path.join(dir, 'segments-labelled.csv');
  const exact = path.join(dir, 'segments-exact.csv');
  writeSegments(labelled, ['Wallet Name: NGN Wallet 1']);
  writeSegments(exact, ['Wallet Name', 'NGN Wallet 1']);
  database.saveAccountMappings({ templateId: template.id }, WALLET_ACCOUNT_MAPPINGS);
  saveTemplate(database, extractor.main, '');
  assertEq(extractor.extract(template.id, labelled), ['error', 1],
    '⑥ 未勾选：第二段账号写在带文字的单元格里时认不出（转人工），不把第一段交易备注里的 913468 认作第二段账号');
  assertEq(extractor.extract(template.id, exact), [['1002003001', 'NGN', 'exact'], ['0702003002', 'NGN', 'exact']],
    '⑥ 未勾选：第二段钱包名与账户映射完全相同时取映射结果，不被第一段交易备注里的 913468 抢先');

  // Codex 第 2 轮 F1：第二段表头上方的「期初余额 0.00 0.00」行被归在第一段末尾，收支都是 0，不能当作第一段的交易截掉
  //   它上面的第二段账号（否则未勾选认不出，勾选后被笔数 1 带到 913468）
  const zeroBalance = path.join(dir, 'segments-zero-balance.csv');
  fs.writeFileSync(zeroBalance, `${[
    ['Account No', '1002003001'],
    WALLET_HEADERS,
    ['06:19:17', '24/09/2026', 'TX-0001', '100', '', '3100.25', 'P_TEST_0001'],
    ['Account No', '0702003002'],
    ['', '', 'Opening Balance', '0.00', '0.00', '3000.25', ''],
    ['Total Number of Transactions', '1'],
    WALLET_HEADERS,
    ['07:00:00', '25/09/2026', 'TX-0002', '', '50', '2950.25', 'P_TEST_0002']
  ].map((row) => row.join(',')).join('\n')}\n`, 'utf8');
  assertEq(extractor.extract(template.id, zeroBalance), [['1002003001', 'NGN', 'exact'], ['0702003002', 'NGN', 'exact']],
    '⑥ 未勾选：第二段表头上方有收支都为 0 的期初余额行时，仍认出它上面的第二段账号');
  saveTemplate(database, extractor.main, '是');
  assertEq(extractor.extract(template.id, zeroBalance), [['1002003001', 'NGN', 'exact'], ['0702003002', 'NGN', 'exact']],
    '⑥ 勾选：同上，不被笔数 1 模糊带到 913468');

  // Codex 第 3 轮：期初余额、笔数等说明行的数值正好落在收入列（映射后带发生额）、日期列为空，不是上一段的交易
  for (const [label, summaryRow] of [
    ['期初余额落在收入列', ['', '', 'Period Opening Balance', '3000.25']],
    ['笔数落在收入列', ['', '', 'Number of Credit Transaction(s)', '1', 'Number of Debit Transaction(s)', '0']]
  ]) {
    const filePath = path.join(dir, `segments-${label}.csv`);
    fs.writeFileSync(filePath, `${[
      ['Account No', '1002003001'],
      WALLET_HEADERS,
      ['06:19:17', '24/09/2026', 'TX-0001', '100', '', '3100.25', 'P_TEST_0001'],
      ['Account No', '0702003002'],
      summaryRow,
      ['Total Number of Transactions', '1'],
      WALLET_HEADERS,
      ['07:00:00', '25/09/2026', 'TX-0002', '', '50', '2950.25', 'P_TEST_0002']
    ].map((row) => row.join(',')).join('\n')}\n`, 'utf8');
    for (const [toggle, toggleLabel] of [['', '未勾选'], ['是', '勾选']]) {
      saveTemplate(database, extractor.main, toggle);
      assertEq(extractor.extract(template.id, filePath), [['1002003001', 'NGN', 'exact'], ['0702003002', 'NGN', 'exact']],
        `⑥ ${toggleLabel}：第二段表头上方的说明行${label}、日期列为空时，仍认出它上面的第二段账号`);
    }
  }

  // Codex 第 4 轮：带发生额的行不论有没有日期，都不作第二段的账号候选；带账期日期但不带发生额的行仍可作候选（v3.2.21 口径）
  const writeBetween = (name, betweenRows) => {
    const filePath = path.join(dir, `segments-${name}.csv`);
    fs.writeFileSync(filePath, `${[
      ['Account No', '1002003001'],
      WALLET_HEADERS,
      ['06:19:17', '24/09/2026', 'TX-0001', '100', '', '3100.25', 'P_TEST_0001'],
      ...betweenRows,
      WALLET_HEADERS,
      ['07:00:00', '25/09/2026', 'TX-0002', '', '50', '2950.25', 'P_TEST_0002']
    ].map((row) => row.join(',')).join('\n')}\n`, 'utf8');
    return filePath;
  };
  const sameDay = writeBetween('same-day-no-date', [
    ['06:30:00', '', 'TX-0003', '75', '', '3175.25', '913468'],
    ['Wallet Name', 'NGN Wallet 1']
  ]);
  const walletAndCount = writeBetween('wallet-and-count', [['', '', 'Wallet Name', 'NGN Wallet 1', 'Total Number of Transactions', '1']]);
  const periodAndAccount = writeBetween('period-and-account', [
    ['', '24/09/2026', 'Statement Period', '', '', '', ''],
    ['Account No', '0702003002']
  ]);
  // Codex 第 5 轮 F1：第二段的账号正好落在上一段模板的收入列（清洗后带发生额）、日期列为空时，与上面「没写日期的交易」分不清；
  //   去掉后不能改取窗口里剩下的笔数、主账号，其中有与大账号完全相同的账号、与取到的账号不同（或没取到）时转人工，相同时照常采用
  const accountInCredit = writeBetween('account-in-credit', [['', '', 'Account No', '0702003002'], ['Total Number of Transactions', '1']]);
  const masterAndSub = writeBetween('master-and-sub', [['Master Account', '913468'], ['', '', 'Sub Account', '0702003002']]);
  const accountAndWallet = writeBetween('account-and-wallet', [['', '', 'Account No', '0702003002'], ['Wallet Name', 'NGN Wallet 1']]);
  for (const [toggle, toggleLabel] of [['', '未勾选'], ['是', '勾选']]) {
    saveTemplate(database, extractor.main, toggle);
    assertEq(extractor.extract(template.id, sameDay), ['error', 1],
      `⑥ ${toggleLabel}：第一段同一天的第二笔交易没写日期、备注是 913468 时转人工（分不清是交易还是第二段账号行），不认作 913468`);
    assertEq(extractor.extract(template.id, accountInCredit), ['error', 1],
      `⑥ ${toggleLabel}：第二段账号落在收入列、日期为空时转人工，不被下面笔数行的 1 带到 913468`);
    assertEq(extractor.extract(template.id, masterAndSub), ['error', 1],
      `⑥ ${toggleLabel}：子账号落在收入列、上面是主账号 913468 时转人工，不改认主账号`);
    assertEq(extractor.extract(template.id, accountAndWallet), [['1002003001', 'NGN', 'exact'], ['0702003002', 'NGN', 'exact']],
      `⑥ ${toggleLabel}：落在收入列的账号与钱包名映射的账号相同时照常认出`);
    assertEq(extractor.extract(template.id, walletAndCount), ['error', 1],
      `⑥ ${toggleLabel}：钱包名落在收入列（清洗后带发生额）、与笔数同一行时转人工，不被笔数 1 带到别的大账号`);
    assertEq(extractor.extract(template.id, periodAndAccount), [['1002003001', 'NGN', 'exact'], ['0702003002', 'NGN', 'exact']],
      `⑥ ${toggleLabel}：带账期日期、不带发生额的行不是界线，其下的第二段账号照常认出`);
  }
  saveTemplate(database, extractor.main, '');
}

async function run() {
  console.log('==== 网银账单 · 提取大账号只认完全相同 / 采用双向子串识别账户号 集成验证 ====');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-big-account-exact-match-'));
  try {
    const database = openDatabase(path.join(dir, 'main.sqlite'));
    const extractor = createExtractor(database);
    const template = verifySave(database, extractor.main);
    verifyWalletStatement(dir, database, extractor, template);
    verifyAccountInText(dir, database, extractor, template);
    verifyBundleAndReferences(dir, database, extractor.main, template);
    verifySegmentBoundary(dir, database, extractor, template);
    closeDatabase(database);
  } finally {
    openedDatabases.splice(0).forEach((database) => {
      try { database.close(); } catch (_error) { /* 已关闭 */ }
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const total = passed + failed;
  console.log(`\n==== ${passed}/${total} PASS ====`);
  if (failed > 0) {
    console.error('FAILURES:');
    failures.forEach((failure) => {
      console.error(`  - ${failure.label}\n      actual:   ${JSON.stringify(failure.actual)}\n      expected: ${JSON.stringify(failure.expected)}`);
    });
    process.exit(1);
  }
}

run().catch((error) => {
  console.error('FATAL', error);
  process.exit(1);
});
