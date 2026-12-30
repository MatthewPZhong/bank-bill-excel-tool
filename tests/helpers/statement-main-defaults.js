'use strict';

// 测试从 src/main.js 抽取函数时的默认依赖（v3.2.31）：账户表核对、共用地区拆分、按币种换账号。用例没有自己给出时，
//   按「没有账户问题、没有共用地区」注入，函数体没有用到的不注入

const { buildAccountMappingByBankId, resolveClearingAccountByCurrency } = require('../../src/backend/file-service/account-mapping-lookup');
const { PENDING_BILL_LABEL } = require('../../src/backend/file-service/pending-bill');
const { UNCOUNTED_ROWS_REMEDIES } = require('../../src/main-process/statement-balance-sources');
const { formatLoggedCurrency, maskAccountNumber } = require('../../src/main-process/statement-duplicate-review');
const { collectSourceFiles } = require('../../src/main-process/statement-session');

const normalizeCell = (value) => String(value == null ? '' : value).trim();
const pick = (source, names) => Object.fromEntries(names.map((name) => [name, source[name]]));

// provided：用例自己给出的依赖（名称 → 值）
function statementMainDefaults(functionSource, provided = {}) {
  return {
    database: {
      getTemplate: () => null,
      listEffectiveAccountMappings: () => [],
      listStatementOutputOwnersWithSharedLocations: () => []
    },
    entriesShareLocations: () => false,
    assertRowCurrenciesFromContent: () => {},
    assertSourceRowAccounts: () => {},
    statementAccountCheck: () => ({ describeUnavailableAccounts: () => null }),
    splitGenerationGroupByLocation: (group) => [group],
    withGenerationGroupOutputName: (templateConfig) => templateConfig,
    restoreSplitEntries: (entries) => entries,
    collectSourceFiles,
    UNCOUNTED_ROWS_REMEDIES,
    formatLoggedCurrency,
    maskAccountNumber,
    readCurrencyAccountMapping: () => null,
    // v3.2.37：账单声明范围偏小时的日志；没有勾选「需要生成自有及其他账户账单」，全部候选都是未勾选时的候选
    logStatementRangeExpansion: () => {},
    standardBigAccountsOf: (config) => (config && config.bigAccounts) || [],
    // v3.2.38：渠道没有银行内部户
    clientBigAccountsOf: (config) => (config && config.bigAccounts) || [],
    recognizeOpenedBigAccount: () => null,
    // v3.2.35：没有勾选「存在Pending账单」
    buildPendingBillConfig: () => null,
    isPendingBillEnabled: () => false,
    hasPendingBill: () => false,
    collectPendingBillFeatureIds: () => [],
    normalizePendingBillConfig: () => null,
    planPendingBillIdentityUpdates: () => [],
    PENDING_BILL_LABEL,
    PENDING_BILL_MAPPING_FIELD: PENDING_BILL_LABEL,
    PENDING_BILL_ENABLED_OPTION: '是',
    // v3.2.37：没有勾选「模板表头字段不固定」「只识读文件名」
    ...variableHeaderDeps(),
    isFileNameOnlyRecognitionEnabled: () => false,
    // v3.2.38：没有勾选「原始账单为CP932 编码」；文件变更检查用用例给出的
    ...sourceEncodingStubs(provided.createStatementWorkbookReadGuard),
    // v3.2.38：没有勾选「需要币种映射」
    ...currencyValueMappingDeps(),
    buildCurrencyValueMappingConfig: () => null,
    writeAssignedMerchantId: Function('normalizeCell', 'resolveClearingAccountByCurrency', `return (${functionSource('writeAssignedMerchantId')});`)(
      normalizeCell, resolveClearingAccountByCurrency
    )
  };
}

// 返回 [names, values]，追加函数体用到而用例没有给出的默认依赖
function withStatementMainDefaults(name, names, values, functionSource) {
  const source = functionSource(name);
  const provided = Object.fromEntries(names.map((key, index) => [key, values[index]]));
  const missing = Object.entries(statementMainDefaults(functionSource, provided))
    .filter(([key]) => key !== name && !names.includes(key) && new RegExp(`\\b${key}\\b`).test(source));
  return [[...names, ...missing.map(([key]) => key)], [...values, ...missing.map(([, value]) => value)]];
}

// 集成脚本一次抽取多个 main.js 函数时使用：补上被引用而没有列出的 v3.2.31 函数（按真实源码，追加到 sources）与模块依赖，
//   返回补全后的 deps；已有的函数与依赖不覆盖
const MAIN_FUNCTIONS = [
  'entriesShareLocations', 'addCurrencyMappedBigAccounts', 'readCurrencyAccountMapping', 'writeAssignedMerchantId', 'withoutOverriddenAccountFlags',
  'withGenerationGroupOutputName', 'splitGenerationGroupByLocation', 'createLocationOutputNameResolver', 'createStatementAccountUnavailableResult',
  'statementAccountCheck', 'assertRowCurrenciesFromContent', 'assertSourceRowAccounts', 'createRowCurrencyNotMaintainedError',
  'maskAccountsIgnoringSpacesForLog', 'maskAccountLikeTextForLog', 'readTemplateAccountValuesForLog',
  'isDetailedImportErrorCode', 'assertPendingBillSavable',
  'isFileNameOnlyRecognitionEnabled', 'logVariableHeaderNames', 'describeVariableHeaderReconcile', 'isAllAccountsEnabled',
  'standardBigAccountsOf', 'clientBigAccountsOf', 'recognizeOpenedBigAccount', 'buildCurrencyValueMappingConfig', 'describeCurrencyValueMapping',
  'statementSourceReadOptions', 'withStatementEncodingHint', 'findStatementEncodingError', 'isSourceCp932Enabled', 'findTemplateImportConflict',
  'resolveTemplateHeaderEncodingFix', 'describeHeaderEncodingFixNotes', 'describeHeaderEncodingFixMissing', 'readStatementTextRows', 'assertRuleValuesReadable', 'findBundleOverwriteTarget'
];

// v3.2.35「存在Pending账单」：设置的规范化与校验用真实模块；没有记录，改识别字段时没有要重算的
function pendingBillDeps() {
  const { buildPendingBillConfig, isPendingBillEnabled } = require('../../src/main-process/statement-pending-bill');
  const {
    PENDING_BILL_LABEL: label, collectPendingBillFeatureIds, hasPendingBill, normalizePendingBillConfig, validatePendingBillConfig
  } = require('../../src/backend/file-service');
  return {
    buildPendingBillConfig, isPendingBillEnabled, collectPendingBillFeatureIds, hasPendingBill, normalizePendingBillConfig, validatePendingBillConfig,
    planPendingBillIdentityUpdates: () => [],
    PENDING_BILL_LABEL: label, PENDING_BILL_MAPPING_FIELD: label, PENDING_BILL_ENABLED_OPTION: '是', PENDING_BILL_BUNDLE_VERSION: 18
  };
}

// v3.2.37「模板表头字段不固定」「只识读文件名」：期望表头的生成、匹配与校验用真实模块，没有勾选时与直接用模板表头相同
function variableHeaderDeps() {
  const {
    VARIABLE_HEADER_LABEL, alignVariableHeadersToTemplate, buildExpectedSourceHeaders, matchesExpectedHeadersAt,
    normalizeVariableHeaderConfig, pickMostPreciseTemplates, reconcileVariableHeaderConfig, validateVariableHeaderConfig
  } = require('../../src/backend/file-service');
  return {
    VARIABLE_HEADER_LABEL, alignVariableHeadersToTemplate, buildExpectedSourceHeaders, matchesExpectedHeadersAt,
    normalizeVariableHeaderConfig, pickMostPreciseTemplates, reconcileVariableHeaderConfig, validateVariableHeaderConfig,
    loggedVariableHeaderNames: new Set(), VARIABLE_HEADER_BUNDLE_VERSION: 19,
    FILE_NAME_ONLY_RECOGNITION_MAPPING_FIELD: '只识读文件名', FILE_NAME_ONLY_RECOGNITION_ENABLED_OPTION: '是',
    FILE_NAME_ONLY_RECOGNITION_BUNDLE_VERSION: 19
  };
}

// v3.2.37「需要生成自有及其他账户账单」：开关存为映射行，常量与数据层 database/utils.js 一致
function allAccountsDeps() {
  const { ALL_ACCOUNTS_ENABLED_OPTION, ALL_ACCOUNTS_MAPPING_FIELD } = require('../../src/backend/database/utils');
  return { ALL_ACCOUNTS_ENABLED_OPTION, ALL_ACCOUNTS_MAPPING_FIELD, ALL_ACCOUNTS_BUNDLE_VERSION: 19 };
}

// v3.2.38「原始账单为CP932 编码」：开关存为映射行；编码的判断、列名的对照用真实模块，没有勾选时按 UTF-8 读，内容不变
function sourceEncodingDeps() {
  const { SOURCE_CP932_ENABLED_OPTION, SOURCE_CP932_MAPPING_FIELD } = require('../../src/backend/database/utils');
  return {
    ...require('../../src/main-process/statement-source-encoding'),
    mayBeMisread: require('../../src/backend/file-service/csv-encoding').mayBeMisread,
    createGarbledRuleValueError: require('../../src/main-process/template-header-update').createGarbledRuleValueError,
    renameColumnNames: require('../../src/backend/database/template-header-rename').renameColumnNames,
    SOURCE_CP932_ENABLED_OPTION, SOURCE_CP932_MAPPING_FIELD, SOURCE_CP932_BUNDLE_VERSION: 20
  };
}

// 只抽取单个 main.js 函数的用例：没有勾选本项，读取参数与报错都与 v3.2.37 相同
function sourceEncodingStubs(createReadGuard = () => undefined) {
  const deps = sourceEncodingDeps();
  return {
    ...deps,
    isSourceCp932Enabled: () => false,
    statementSourceReadOptions: (template, filePath) => ({ readGuard: createReadGuard(filePath), textEncoding: deps.sourceTextEncodingOf(template) }),
    withStatementEncodingHint: (_template, _filePath, read) => read(),
    assertRuleValuesReadable: () => {},
    findStatementEncodingError: () => null
  };
}

// v3.2.38「需要币种映射」与日期顺序「年月日时分秒」：设置的规范化与校验用真实模块
function currencyValueMappingDeps() {
  const {
    CURRENCY_VALUE_MAPPING_LABEL, normalizeCurrencyValueMappingConfig, validateCurrencyValueMappingConfig
  } = require('../../src/backend/file-service');
  return {
    CURRENCY_VALUE_MAPPING_LABEL, normalizeCurrencyValueMappingConfig, validateCurrencyValueMappingConfig,
    CURRENCY_VALUE_MAPPING_BUNDLE_VERSION: 20, COMPACT_DATE_TIME_BUNDLE_VERSION: 20, COMPACT_DATE_TIME_FORMAT: 'YMDHMS'
  };
}

function completeStatementMain({ ast, source, sources, deps = {} }) {
  const moduleDeps = {
    collectSourceFiles,
    logStatementRangeExpansion: () => {},
    ...require('../../src/main-process/opened-big-account-recognition'),
    buildAccountMappingByBankId,
    resolveClearingAccountByCurrency,
    ...require('../../src/backend/database/statement-shared-location-repository'),
    ...require('../../src/main-process/statement-account-check'),
    ...require('../../src/main-process/statement-location-split'),
    ...require('../../src/main-process/template-bundle-shared-locations'),
    normalizeSharedLocations: require('../../src/backend/database/statement-shared-location-repository').normalizeLocations,
    SHARED_LOCATION_BUNDLE_VERSION: 17,
    splitTemplateName: require('../../src/backend/balance-seed-store').splitTemplateName,
    ...pendingBillDeps(),
    ...variableHeaderDeps(),
    ...allAccountsDeps(),
    ...sourceEncodingDeps(),
    // 表头对不上时查编码原因（findStatementEncodingError）用到的通用依赖
    path: require('node:path'),
    ...pick(require('../../src/backend/file-service'), ['FileValidationError', 'readRows']),
    ...pick(require('../../src/backend/database/utils'), ['TEMPLATE_TYPES', 'normalizeTemplateType']),
    ...currencyValueMappingDeps(),
    resolveStatementOutputName: require('../../src/main-process/statement-channel-identity').resolveStatementOutputName
  };
  const result = { ...deps };
  const referenced = (key) => sources.some((text) => new RegExp(`\\b${key}\\b`).test(text));
  const declared = (key) => sources.some((text) => new RegExp(`function ${key}\\(`).test(text));
  for (let added = true; added;) {
    added = false;
    MAIN_FUNCTIONS.forEach((key) => {
      if (Object.hasOwn(result, key) || declared(key) || !referenced(key)) return;
      const node = ast.body.find((item) => item.type === 'FunctionDeclaration' && item.id && item.id.name === key);
      sources.push(source.slice(node.start, node.end));
      added = true;
    });
  }
  Object.entries(moduleDeps).forEach(([key, value]) => {
    if (!Object.hasOwn(result, key) && !declared(key) && referenced(key)) result[key] = value;
  });
  return result;
}

module.exports = {
  allAccountsDeps, completeStatementMain, currencyValueMappingDeps, pendingBillDeps, sourceEncodingDeps, sourceEncodingStubs, statementMainDefaults,
  variableHeaderDeps, withStatementMainDefaults
};
