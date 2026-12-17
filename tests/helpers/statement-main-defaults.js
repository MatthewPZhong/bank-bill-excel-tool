'use strict';

// 测试从 src/main.js 抽取函数时的默认依赖（v3.2.31）：账户表核对、共用地区拆分、按币种换账号。用例没有自己给出时，
//   按「没有账户问题、没有共用地区」注入，函数体没有用到的不注入

const { buildAccountMappingByBankId, resolveClearingAccountByCurrency } = require('../../src/backend/file-service/account-mapping-lookup');

const normalizeCell = (value) => String(value == null ? '' : value).trim();

function statementMainDefaults(functionSource) {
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
    readCurrencyAccountMapping: () => null,
    writeAssignedMerchantId: Function('normalizeCell', 'resolveClearingAccountByCurrency', `return (${functionSource('writeAssignedMerchantId')});`)(
      normalizeCell, resolveClearingAccountByCurrency
    )
  };
}

// 返回 [names, values]，追加函数体用到而用例没有给出的默认依赖
function withStatementMainDefaults(name, names, values, functionSource) {
  const source = functionSource(name);
  const missing = Object.entries(statementMainDefaults(functionSource))
    .filter(([key]) => key !== name && !names.includes(key) && new RegExp(`\\b${key}\\b`).test(source));
  return [[...names, ...missing.map(([key]) => key)], [...values, ...missing.map(([, value]) => value)]];
}

// 集成脚本一次抽取多个 main.js 函数时使用：补上被引用而没有列出的 v3.2.31 函数（按真实源码，追加到 sources）与模块依赖，
//   返回补全后的 deps；已有的函数与依赖不覆盖
const MAIN_FUNCTIONS = [
  'entriesShareLocations', 'addCurrencyMappedBigAccounts', 'readCurrencyAccountMapping', 'writeAssignedMerchantId', 'withoutOverriddenAccountFlags',
  'withGenerationGroupOutputName', 'splitGenerationGroupByLocation', 'createLocationOutputNameResolver', 'createStatementAccountUnavailableResult',
  'statementAccountCheck', 'assertRowCurrenciesFromContent', 'assertSourceRowAccounts', 'createRowCurrencyNotMaintainedError',
  'maskAccountsIgnoringSpacesForLog', 'maskAccountLikeTextForLog', 'readTemplateAccountValuesForLog'
];

function completeStatementMain({ ast, source, sources, deps = {} }) {
  const moduleDeps = {
    buildAccountMappingByBankId,
    resolveClearingAccountByCurrency,
    ...require('../../src/backend/database/statement-shared-location-repository'),
    ...require('../../src/main-process/statement-account-check'),
    ...require('../../src/main-process/statement-location-split'),
    ...require('../../src/main-process/template-bundle-shared-locations'),
    normalizeSharedLocations: require('../../src/backend/database/statement-shared-location-repository').normalizeLocations,
    SHARED_LOCATION_BUNDLE_VERSION: 17,
    splitTemplateName: require('../../src/backend/balance-seed-store').splitTemplateName,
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

module.exports = { completeStatementMain, statementMainDefaults, withStatementMainDefaults };
