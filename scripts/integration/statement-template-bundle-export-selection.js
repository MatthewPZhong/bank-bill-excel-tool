// 网银账单：模板管理【导出模板文件】按所选渠道与模板导出（v3.2.28）e2e 集成验证
//   spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md（D6、A7、§4.3）
//   覆盖：真实主库（仓储）+ main.js 中真实的 template:export-bundle / template:import-bundle 处理器（按片段加载，
//         保存 / 打开对话框、模板库文件同步与活动日志替换为桩）、导出范围规范化、模板包写读与渠道还原
//   ① 不传范围：导出全部（模板库文件同步等调用方不变）
//   ② 范围无效或没有选择：弹出保存窗口之前返回，不写文件
//   ③ 只选渠道子模板 / 只选空渠道 / 只选普通模板 / 整组渠道：只带所选模板与其所属渠道（渠道账户映射随渠道），
//      普通模板带模板级账户映射；包版本按所选模板计算
//   ④ 所选模板或渠道在选择之后被删除：报错且不写文件；取消保存窗口：不写文件、不记日志
//   ⑤ 日志只记范围、个数、包版本与路径，不写模板名、渠道名与账号
//   ⑥ 导入到另一台电脑（新库）：子模板归入原渠道并还原渠道账户映射；空渠道照常建立；同名渠道的账户映射按包替换；
//      未导出的渠道与模板不受影响
//   ⑦ 部分导出不能存到工具自动维护的模板库文件（之后会被改写成全部模板，代码审查第 1 轮 P2）：报错、不改该文件、
//      不记日志；全部导出照常。界面默认全选时同样传所选 id：覆盖全部模板与渠道的按整库导出（代码审查第 2 轮 P2）
//   ⑧ 不同地区共用模板与按币种维护的账户映射（v3.2.31，包 v17）：普通模板与渠道都能导出再导入；旧版程序整包拒绝；
//      包里没有共用地区时保留本机已勾选的；与对方已有的地区冲突时跳过并说明原因，其余照常导入
//   界面（三态勾选、全选、忙碌锁定）由 renderer lifecycle 覆盖。
//
// 用法：node scripts/integration/statement-template-bundle-export-selection.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const acorn = require('acorn');
const { completeStatementMain, currencyValueMappingDeps, pendingBillDeps } = require('../../tests/helpers/statement-main-defaults');

const { AppDatabase } = require('../../src/backend/database');
const {
  buildFeatureFilterToken,
  buildLogicValueFeatureCandidate,
  buildLogicValueToken,
  buildMappedRows,
  extractHeaders,
  FileValidationError,
  FIXED_FIELD_VALUE_PREFIX,
  getFeatureFilterRef,
  isFeeFieldMappingTemplateFieldExcluded,
  LEGACY_FEATURE_FILTER_ID,
  loadCurrencyMappings,
  LOGIC_VALUE_MIN_FIELDS,
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
  normalizeBillSplitRowFilterRules,
  normalizeCell,
  normalizeFeatureFilterList,
  normalizeFeeAmountFormula,
  normalizeFeeFieldMappings,
  normalizeLogicValueFields,
  normalizeRowFilterRules,
  parseFeatureFilterToken,
  parseLogicValueFeatureFilterRef,
  parseLogicValueToken,
  PREPROCESS_ROW_FILTER_MISSING_MESSAGE,
  hasCrossSheetBackfillSettings,
  normalizeCrossSheetBackfillRule,
  validateCrossSheetBackfillRule,
  resolveUsedFeatureFilters,
  upgradeLegacyFeatureFilter,
  validateBillSplitRowFilterRules,
  validateFeeAmountFormula,
  validateFeeFieldMappings,
  validateRowFilterRules
} = require('../../src/backend/file-service');
const {
  createTemplateHeaderUpdateTools,
  diffTemplateHeaders
} = require('../../src/main-process/template-header-update');
const { splitTemplateName } = require('../../src/backend/balance-seed-store');
const channelIdentity = require('../../src/main-process/statement-channel-identity');
const { pathsAlias } = require('../../src/main-process/toolbox-target-identity');

const ROOT = path.join(__dirname, '..', '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
const BASE_HEADERS = ['交易日期', '账号', '币种', '收入', '支出', '摘要'];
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
function assertTrue(cond, label) {
  if (cond) { passed++; return; }
  failed++; failures.push({ label, actual: cond, expected: true });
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
  'DUPLICATE_ROW_FILTER_ENABLED_OPTION', 'FILE_NAME_ACCOUNT_RECOGNITION_MAPPING_FIELD', 'FILE_NAME_ACCOUNT_RECOGNITION_ENABLED_OPTION', 'FILE_NAME_ONLY_RECOGNITION_MAPPING_FIELD',
  'NEGATIVE_AMOUNT_CONVERSION_MAPPING_FIELD', 'NEGATIVE_AMOUNT_CONVERSION_ENABLED_OPTION', 'ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD', 'ROW_CURRENCY_FROM_CONTENT_ENABLED_OPTION', 'PENDING_BILL_MAPPING_FIELD', 'PENDING_BILL_ENABLED_OPTION', 'ALL_ACCOUNTS_MAPPING_FIELD', 'ALL_ACCOUNTS_ENABLED_OPTION', 'SOURCE_CP932_MAPPING_FIELD', 'SOURCE_CP932_ENABLED_OPTION', 'BIDIRECTIONAL_ACCOUNT_MATCH_MAPPING_FIELD', 'BIDIRECTIONAL_ACCOUNT_MATCH_ENABLED_OPTION',
  'CROSS_SHEET_BACKFILL_MAPPING_FIELD', 'CROSS_SHEET_BACKFILL_ENABLED_OPTION', 'PREPROCESS_FIELDS',
  'ADVANCED_MAPPING_FIELDS', 'BILL_SPLIT_GROUP_FIELDS', 'FILENAME_MAPPING_TEMPLATE_ID', 'MISSING_ENUM_MESSAGE',
  'LEGACY_ORIENTED_MAPPINGS_MESSAGE',
  'SUPPORTED_BUNDLE_VERSION', 'NEGATIVE_AMOUNT_CONVERSION_BUNDLE_VERSION', 'ROW_CURRENCY_FROM_CONTENT_BUNDLE_VERSION', 'BIDIRECTIONAL_ACCOUNT_MATCH_BUNDLE_VERSION', 'DETAIL_BALANCE_TEMPLATE_BUNDLE_VERSION', 'SINGLE_DATE_FILTER_BUNDLE_VERSION', 'FILE_NAME_ACCOUNT_RECOGNITION_BUNDLE_VERSION', 'TEMPLATE_TYPE_BUNDLE_VERSION', 'LOGIC_VALUE_FEATURE_BUNDLE_VERSION', 'FEE_FIELD_MAPPING_BUNDLE_VERSION', 'CROSS_SHEET_BACKFILL_BUNDLE_VERSION', 'LOGIC_VALUE_BUNDLE_VERSION',
  'FEATURE_FILTER_BUNDLE_VERSION', 'CURRENCY_ONLY_BUNDLE_VERSION', 'BASE_BUNDLE_VERSION',
  'TEMPLATE_DATE_FORMAT_LABELS', 'CROSS_SHEET_BACKFILL_PROTECTED_MAPPING_TARGETS', 'CROSS_SHEET_BACKFILL_PROTECTED_AREAS'
]);
const TOGGLE = CONSTANTS.NEGATIVE_AMOUNT_CONVERSION_MAPPING_FIELD;
// 工具自动维护的模板库文件（真实为 文档/网银账单生成小助手/templates/template-library.json），run() 里指到临时目录
let managedLibraryPath = '';

function createMain(database, overrides = {}) {
  return loadMainFunctions([
    'validateTemplateConfiguration', 'validateRowCurrencyFromContentConfiguration', 'validateFeatureFiltersPayload', 'collectFeatureFilterRefs', 'buildExportTargetFields',
    'buildMappingTargetFields', 'buildManagedMappingFields', 'isPreprocessRowFilterEnabled', 'isSingleDateFilterActive', 'isDuplicateRowFilterEnabled', 'isFileNameAccountRecognitionEnabled', 'isNegativeAmountConversionEnabled', 'isRowCurrencyFromContentEnabled', 'isBidirectionalAccountMatchEnabled',
    'isCrossSheetBackfillEnabled', 'usesLogicValueMapping', 'isLegacyLogicValueDirectReference', 'getPrimaryMappedField',
    'getMappingFieldValues', 'normalizeMappedFields', 'resolveCurrentMappings', 'decodeCustomInputMappingValue',
    'normalizeMappingRows', 'normalizeExportMappingRows', 'buildCompatibleBigAccounts', 'isFilenameMappingMode',
    'getTemplateMappingConfig', 'buildMappedFieldLookup', 'normalizeLookupMappingValue',
    'buildCrossSheetBackfillRule', 'collectCrossSheetBackfillExcludedTargets', 'validateBillSplitMappingsPayload', 'validateCurrencyBigAccountConfiguration',
    'isCurrencyOnlyMerchantMapping', 'normalizeBundleTemplateHeaders',
    'normalizeBundleBillSplitMeta', 'isLegacyOrientedTemplateMappings',
    'readTemplateBundleFile', 'resolveBundleEntryTemplateType', 'resolveTemplateBundleVersion', 'upgradeLegacyBundleFeatureFilterRefs', 'collectReferencedFeatureFilterIds',
    'maskAccountLikeTextForLog', 'collectTemplateAccountValuesForLog', 'readTemplateAccountValuesForLog', 'extractFixedMappingValue',
    'normalizeTemplateDateFormat', 'getAvailableCurrencyCodes',
    'pickBalanceTemplateMappings', 'validateBalanceTemplateMappings',
    'findConflictingTemplateByHeaders', 'buildBundleImportDraftTemplate', 'findBundleOverwriteTarget', 'applyBundleBillSplitConfig',
    // 本功能：导出范围规范化与按范围组包（模板库文件同步与【导出模板配置】共用）
    'normalizeTemplateBundleExportSelection', 'isEmptyTemplateBundleExportSelection', 'isTemplateLibraryFilePath',
    'isWholeTemplateLibrarySelection', 'createTemplateLibraryManagedPathError',
    'writeTemplateBundleFile', 'buildTemplateLibraryPayload', 'toBundleAccountMapping', 'normalizeBundleAccountMappings',
    // 导入的第二、三轮：模板级账户映射、渠道与归属还原（真实实现）
    'restoreBundleFollowUpRounds', 'buildBundleV5ChannelRestore', 'buildLegacyBundleChannelRestore', 'createLegacyBundleChannelNameResolver'
  ], {
    ...CONSTANTS,
    ...TEMPLATE_TYPE_DEPS,
    templateHeaderUpdateTools: createTemplateHeaderUpdateTools(CONSTANTS),
    diffTemplateHeaders,
    extractHeaders,
    database,
    resolveGenerationGroupKey: channelIdentity.resolveGenerationGroupKey,
    fs,
    path,
    normalizeCell,
    normalizeFeeAmountFormula,
    normalizeFeeFieldMappings,
    normalizeBillSplitRowFilterRules,
    normalizeRowFilterRules,
    validateFeeAmountFormula,
    validateFeeFieldMappings,
    isFeeFieldMappingTemplateFieldExcluded,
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
    buildLogicValueFeatureCandidate,
    parseLogicValueToken,
    parseLogicValueFeatureFilterRef,
    normalizeLogicValueFields,
    LOGIC_VALUE_MIN_FIELDS,
    getFeatureFilterRef,
    LEGACY_FEATURE_FILTER_ID,
    normalizeFeatureFilterList,
    parseFeatureFilterToken,
    resolveUsedFeatureFilters,
    upgradeLegacyFeatureFilter,
    buildMappedRows,
    loadCurrencyMappings,
    splitTemplateName,
    resolveStatementOutputName: channelIdentity.resolveStatementOutputName,
    getCurrencyMappingTablePath: () => path.join(ROOT, 'assets', '币种映射表.xlsx'),
    getEnumConfig: () => ({ filePath: 'COMMON枚举.xlsx' }),
    loadEnumValues: () => ENUM_VALUES.slice(),
    expandBigAccountConfigurations: require('../../src/main-process/big-account-recognition').normalizeMaintainedBigAccounts,
    ensureStorageRoot: () => '',
    pathsAlias,
    getTemplateLibraryFilePath: () => managedLibraryPath,
    ...overrides
  });
}

// main.js 中真实的处理器片段（registerTemplateHandlers 内：【导出模板配置】与【导入模板配置】相邻）
function mainSection(startText, endText) {
  const start = MAIN_SOURCE.indexOf(startText);
  const end = MAIN_SOURCE.indexOf(endText, start);
  if (start < 0 || end <= start) throw new Error(`main.js 片段边界缺失：${startText}`);
  return MAIN_SOURCE.slice(start, end);
}
const HANDLER_SOURCE = mainSection("  trackedIpcHandle('template:export-bundle'", "  ipcMain.handle('template:get-amount-split-rules'");

// 加载处理器：库、规范化、组包与渠道还原用真实实现；对话框、模板库文件同步与活动日志用桩
function loadTemplateHandlers(database, main) {
  const handlers = new Map();
  const activity = [];
  const errorResults = [];
  const dialogCalls = [];
  let saveDialogResult = { canceled: false, filePath: '' };
  let importPath = '';
  const toErrorResult = (options) => {
    errorResults.push(options);
    return { status: 'error', message: options.message, errorReportReady: true, errorReportFileName: 'stub-error-report.xlsx' };
  };
  const scope = {
    ...pendingBillDeps(),
    ...currencyValueMappingDeps(),
    ...CONSTANTS,
    ...TEMPLATE_TYPE_DEPS,
    ...main,
    ...require('../../src/main-process/template-config-file-name'),
    createBundleSharedLocationPlan: require('../../src/main-process/template-bundle-shared-locations').createBundleSharedLocationPlan,
    database,
    normalizeCell,
    normalizeFeatureFilterList,
    FileValidationError,
    trackedIpcHandle: (channel, _moduleKey, _functionKey, handler) => handlers.set(channel, handler),
    getEnumConfig: () => ({ filePath: 'COMMON枚举.xlsx' }),
    loadEnumValues: () => ENUM_VALUES.slice(),
    createErrorResult: toErrorResult,
    createPreflightErrorResult: toErrorResult,
    syncTemplateLibraryFile: () => {},
    clearLastErrorReport: () => {},
    appendActivityLogEntry: (entry) => activity.push(entry),
    showImportOpenDialog: async () => ({ canceled: false, filePaths: [importPath] }),
    createPreviewSourceFreshnessGuard: () => () => {},
    dialog: {
      showSaveDialog: async (_window, options) => {
        dialogCalls.push(options.defaultPath);
        return saveDialogResult;
      },
      showMessageBox: async () => ({ response: 1 })
    },
    mainWindow: null
  };
  Function(...Object.keys(scope), `${HANDLER_SOURCE}\nreturn null;`)(...Object.values(scope));
  const taskContextFor = (prepared) => ({
    fileEvidence: { filePlan: prepared.filePlan },
    settleArtifacts: async () => {}
  });
  return {
    activity,
    errorResults,
    dialogCalls,
    lastErrorCode: () => (errorResults.length ? errorResults[errorResults.length - 1].errorCode : ''),
    setSaveDialogResult(result) { saveDialogResult = result; },
    // 与任务运行器相同：prepare 不继续时直接返回其结果；否则执行（可在两步之间插入操作）
    async exportBundle(selection, { betweenPrepareAndExecute = null } = {}) {
      const contract = handlers.get('template:export-bundle');
      const prepared = await contract.prepare(null, selection);
      if (!prepared.proceed) return prepared.result;
      if (betweenPrepareAndExecute) betweenPrepareAndExecute();
      return contract.execute(null, prepared, taskContextFor(prepared));
    },
    async exportBundleWithoutArgument() {
      const contract = handlers.get('template:export-bundle');
      const prepared = await contract.prepare(null);
      if (!prepared.proceed) return prepared.result;
      return contract.execute(null, prepared, taskContextFor(prepared));
    },
    async importBundle(filePath) {
      importPath = filePath;
      const contract = handlers.get('template:import-bundle');
      const prepared = await contract.prepare();
      if (!prepared.proceed) return prepared.result;
      prepared.beforeStart();
      return contract.execute(null, prepared, { fileEvidence: { filePlan: prepared.filePlan } });
    }
  };
}

const openedDatabases = [];
function openDatabase(filePath) {
  const database = new AppDatabase(filePath);
  openedDatabases.push(database);
  database.init();
  return database;
}

function draftMappings(extraHeader, { negative = false } = {}) {
  return [
    { templateField: 'BillDate', mappedField: '交易日期', mappedFields: [] },
    { templateField: 'MerchantId', mappedField: '账号', mappedFields: [] },
    { templateField: 'Currency', mappedField: '币种', mappedFields: [] },
    { templateField: 'Credit Amount', mappedField: '收入', mappedFields: [] },
    { templateField: 'Debit Amount', mappedField: '支出', mappedFields: [] },
    { templateField: 'Remark', mappedField: extraHeader, mappedFields: [] },
    { templateField: TOGGLE, mappedField: negative ? '是' : '', mappedFields: [] }
  ];
}

// 每个模板多一列不同的附言，表头互不相同（导入时按表头查重）
function defineTemplate(database, main, name, extraHeader, { channelAssignment = null, negative = false } = {}) {
  const template = database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers: BASE_HEADERS.concat(extraHeader) });
  const validated = main.validateTemplateConfiguration({
    template: database.getTemplate(template.id),
    mappings: draftMappings(extraHeader, { negative }),
    bigAccounts: [],
    enumValues: ENUM_VALUES
  });
  database.saveMappings(template.id, validated.mappings, [], [], 'auto', null, channelAssignment ? { channelAssignment } : {});
  return database.getTemplate(template.id);
}

function channelMappingsOf(database, channelName) {
  const channel = database.getStatementChannelByName(channelName);
  return channel
    ? database.listAccountMappings({ channelId: channel.id }).map((mapping) => [mapping.bankAccountId, mapping.clearingAccountId])
    : null;
}

function readBundle(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

// 按码点排序（不用 localeCompare：「一」「二」的先后随运行环境的语言变化，中文环境会把正确的包判为失败）
const byName = (left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);

function summarizeBundle(bundle) {
  return {
    bundleVersion: bundle.bundleVersion,
    templates: bundle.templates.map((entry) => [entry.name, entry.channelName || '', (entry.accountMappings || []).map((mapping) => mapping.bankAccountId)])
      .sort(byName),
    channels: bundle.channels.map((channel) => [channel.name, channel.accountMappings.map((mapping) => `${mapping.bankAccountId}→${mapping.clearingAccountId}`)])
      .sort(byName)
  };
}

// 本机库：渠道「SCB-GB」（子模板一、二；二勾选「发生额存在负数」）、空渠道「CITI-空」、普通模板「DB-SG」
function seedSourceLibrary(database, main) {
  database.restoreTemplateBundleStatementChannels({
    channels: [
      { name: 'SCB-GB', accountMappings: [{ bankAccountId: 'RAW001', clearingAccountId: 'M001' }], accountMappingConflicts: [] },
      { name: 'CITI-空', accountMappings: [{ bankAccountId: 'RAW009', clearingAccountId: 'M009' }], accountMappingConflicts: [] }
    ]
  });
  const channelId = database.getStatementChannelByName('SCB-GB').id;
  const childOne = defineTemplate(database, main, 'SCB-GB-一', '附言一', { channelAssignment: { mode: 'join', channelId } });
  const childTwo = defineTemplate(database, main, 'SCB-GB-二', '附言二', { channelAssignment: { mode: 'join', channelId }, negative: true });
  const ordinary = defineTemplate(database, main, 'DB-SG', '附言三');
  database.saveAccountMappings({ templateId: ordinary.id }, [{ bankAccountId: 'RAW003', clearingAccountId: 'M003' }]);
  return {
    childOne,
    childTwo,
    ordinary,
    channelId,
    emptyChannelId: database.getStatementChannelByName('CITI-空').id
  };
}

async function verifyExport(dir, database, main, seed) {
  const handlers = loadTemplateHandlers(database, main);
  let sequence = 0;
  const nextPath = () => {
    sequence += 1;
    const filePath = path.join(dir, 'out', `bundle-${sequence}.json`);
    handlers.setSaveDialogResult({ canceled: false, filePath });
    return filePath;
  };
  const exportOf = async (selection, options) => {
    const filePath = nextPath();
    const result = await handlers.exportBundle(selection, options);
    return { filePath, result };
  };

  // ① 不传范围：导出全部
  const allPath = nextPath();
  const all = await handlers.exportBundleWithoutArgument();
  assertEq(all.status, 'success', '① 不传范围：导出成功');
  assertEq(summarizeBundle(readBundle(allPath)), {
    bundleVersion: 15,
    templates: [['DB-SG', '', ['RAW003']], ['SCB-GB-一', 'SCB-GB', []], ['SCB-GB-二', 'SCB-GB', []]],
    channels: [['CITI-空', ['RAW009→M009']], ['SCB-GB', ['RAW001→M001']]]
  }, '① 不传范围：全部模板与渠道（含空渠道），渠道子模板的账户映射在渠道层');
  assertEq(handlers.activity.pop().details.slice(0, 4), ['导出范围：全部', '模板数：3', '渠道数：2', '模板配置版本：15'], '① 日志记为全部');
  assertTrue(/^\d{4}-\d{2}-\d{2}_网银账单生成-template\.json$/.test(handlers.dialogCalls[0]), '① 保存窗口的默认文件名带日期与模块名（v3.2.37）');
  const viaFunction = main.buildTemplateLibraryPayload();
  assertEq([viaFunction.templates.length, viaFunction.channels.length], [3, 2], '① 模板库文件同步（不带范围）仍为整库');

  // ② 范围无效或没有选择：不弹保存窗口、不写文件
  const dialogsBefore = handlers.dialogCalls.length;
  const filesBefore = fs.readdirSync(path.join(dir, 'out')).length;
  const rejected = [];
  for (const selection of [
    { templateIds: [], channelIds: [] },
    {}
  ]) {
    const result = await handlers.exportBundle(selection);
    rejected.push([result.status, handlers.lastErrorCode()]);
  }
  assertEq(rejected, [['error', 'TEMPLATE_BUNDLE_EXPORT_EMPTY_SELECTION'], ['error', 'TEMPLATE_BUNDLE_EXPORT_EMPTY_SELECTION']],
    '② 没有选择：提示至少选择一个渠道或模板');
  const invalid = [];
  for (const selection of [
    [seed.ordinary.id],
    'all',
    { templateIds: [String(seed.ordinary.id)] },
    { templateIds: [0] },
    { templateIds: [1.5] },
    { templateIds: [Number.MAX_SAFE_INTEGER + 1] },
    { channelIds: null },
    { templateIds: seed.ordinary.id }
  ]) {
    const result = await handlers.exportBundle(selection);
    invalid.push([result.status, handlers.lastErrorCode()]);
  }
  assertEq(invalid, Array.from({ length: 8 }, () => ['error', 'TEMPLATE_BUNDLE_EXPORT_SELECTION_INVALID']),
    '② 范围写法无效（非对象、字符串 id、0、小数、超出安全整数、null、非数组）：整体拒绝，不按部分范围导出');
  assertEq([handlers.dialogCalls.length - dialogsBefore, fs.readdirSync(path.join(dir, 'out')).length - filesBefore, handlers.activity.length],
    [0, 0, 0], '② 都在弹出保存窗口之前返回：不写文件、不记成功日志');

  // ③ 按范围导出
  const childOnly = await exportOf({ templateIds: [seed.childOne.id], channelIds: [] });
  assertEq(childOnly.result.status, 'success', '③ 只选渠道子模板：导出成功');
  assertEq(summarizeBundle(readBundle(childOnly.filePath)), {
    bundleVersion: CONSTANTS.BASE_BUNDLE_VERSION,
    templates: [['SCB-GB-一', 'SCB-GB', []]],
    channels: [['SCB-GB', ['RAW001→M001']]]
  }, '③ 只选渠道子模板：只带该模板与其所属渠道（渠道账户映射随渠道），包版本按所选模板（未勾选「发生额存在负数」写 v5）');

  const emptyChannelOnly = await exportOf({ templateIds: [], channelIds: [seed.emptyChannelId] });
  assertEq(summarizeBundle(readBundle(emptyChannelOnly.filePath)), {
    bundleVersion: CONSTANTS.BASE_BUNDLE_VERSION,
    templates: [],
    channels: [['CITI-空', ['RAW009→M009']]]
  }, '③ 只选空渠道：只带该渠道与其账户映射');

  const ordinaryOnly = await exportOf({ templateIds: [seed.ordinary.id] });
  assertEq(summarizeBundle(readBundle(ordinaryOnly.filePath)), {
    bundleVersion: CONSTANTS.BASE_BUNDLE_VERSION,
    templates: [['DB-SG', '', ['RAW003']]],
    channels: []
  }, '③ 只选普通模板（只传 templateIds）：带模板级账户映射，不带渠道');

  const wholeChannel = await exportOf({ templateIds: [seed.childOne.id, seed.childTwo.id, seed.childTwo.id], channelIds: [seed.channelId] });
  assertEq(summarizeBundle(readBundle(wholeChannel.filePath)), {
    bundleVersion: 15,
    templates: [['SCB-GB-一', 'SCB-GB', []], ['SCB-GB-二', 'SCB-GB', []]],
    channels: [['SCB-GB', ['RAW001→M001']]]
  }, '③ 整组勾选渠道（重复 id 去重）：所选模板中有勾选「发生额存在负数」的写 v15');
  assertEq(handlers.activity.pop().details, [
    '导出范围：所选渠道与模板', '模板数：2', '渠道数：1', '模板配置版本：15', `导出路径：${wholeChannel.filePath}`
  ], '⑤ 日志只记范围、个数、包版本与路径');
  assertTrue(!JSON.stringify(handlers.activity.concat(handlers.errorResults.map((item) => item.message)))
    .match(/SCB-GB|DB-SG|CITI-空|BNP-LU|RAW0|M00/), '⑤ 日志与报错都不写模板名、渠道名与账号');

  // ④ 失效范围：报错且不写文件
  const staleTemplate = await exportOf({ templateIds: [seed.ordinary.id + 1000] });
  assertEq([staleTemplate.result.status, handlers.lastErrorCode(), fs.existsSync(staleTemplate.filePath)],
    ['error', 'TEMPLATE_BUNDLE_EXPORT_SELECTION_STALE', false], '④ 所选模板已不存在：报错且不写文件');
  const staleChannel = await exportOf({ templateIds: [seed.ordinary.id], channelIds: [seed.channelId + 1000] });
  assertEq([staleChannel.result.status, handlers.lastErrorCode(), fs.existsSync(staleChannel.filePath)],
    ['error', 'TEMPLATE_BUNDLE_EXPORT_SELECTION_STALE', false], '④ 所选渠道已不存在：报错且不写文件（不少导出一部分）');
  const scratch = defineTemplate(database, main, '临时模板', '附言九');
  const deletedMeanwhile = await exportOf({ templateIds: [seed.ordinary.id, scratch.id] }, {
    betweenPrepareAndExecute: () => database.deleteTemplate(scratch.id)
  });
  assertEq([deletedMeanwhile.result.status, handlers.lastErrorCode(), fs.existsSync(deletedMeanwhile.filePath)],
    ['error', 'TEMPLATE_BUNDLE_EXPORT_SELECTION_STALE', false], '④ 选好之后模板被删除：报错且不写文件');

  const activityBeforeCancel = handlers.activity.length;
  handlers.setSaveDialogResult({ canceled: true, filePath: '' });
  const cancelled = await handlers.exportBundle({ templateIds: [seed.ordinary.id] });
  assertEq([cancelled.status, handlers.activity.length - activityBeforeCancel], ['cancelled', 0], '④ 取消保存窗口：不写文件、不记日志');

  // ⑦ 部分导出存到模板库文件：报错、不改该文件、不记日志（大小写不同的同一文件同样拒绝）；全部导出照常
  const libraryContent = fs.readFileSync(managedLibraryPath, 'utf8');
  const activityBeforeManaged = handlers.activity.length;
  const managedTargets = [managedLibraryPath];
  if (process.platform === 'darwin' || process.platform === 'win32') {
    managedTargets.push(path.join(path.dirname(managedLibraryPath), 'TEMPLATE-LIBRARY.JSON'));
  }
  for (const target of managedTargets) {
    handlers.setSaveDialogResult({ canceled: false, filePath: target });
    const managed = await handlers.exportBundle({ templateIds: [seed.ordinary.id] });
    assertEq([managed.status, handlers.lastErrorCode(), fs.readFileSync(managedLibraryPath, 'utf8') === libraryContent,
      handlers.activity.length - activityBeforeManaged],
    ['error', 'TEMPLATE_BUNDLE_EXPORT_MANAGED_PATH', true, 0], `⑦ 部分导出存到模板库文件被拒绝：${path.basename(target)}`);
  }
  handlers.setSaveDialogResult({ canceled: false, filePath: managedLibraryPath });
  const managedAll = await handlers.exportBundleWithoutArgument();
  assertEq([managedAll.status, readBundle(managedLibraryPath).templates.length], ['success', readBundle(allPath).templates.length],
    '⑦ 全部导出可以存到模板库文件（内容与同步结果相同）');
  // 界面默认全选：传的是全部模板与渠道的 id，按整库导出——可以存到模板库文件，内容与不传范围时相同，日志记「全部」
  fs.writeFileSync(managedLibraryPath, libraryContent, 'utf8');
  const wholeSelection = {
    templateIds: database.listTemplates().map((template) => Number(template.id)),
    channelIds: database.listStatementChannels().map((channel) => Number(channel.id))
  };
  const activityBeforeWhole = handlers.activity.length;
  handlers.setSaveDialogResult({ canceled: false, filePath: managedLibraryPath });
  const whole = await handlers.exportBundle(wholeSelection);
  const wholeLog = handlers.activity[activityBeforeWhole] || { details: [] };
  assertEq([whole.status, summarizeBundle(readBundle(managedLibraryPath)), wholeLog.details[0]],
    ['success', summarizeBundle(readBundle(allPath)), '导出范围：全部'],
    '⑦ 界面全选（覆盖全部模板与渠道）按整库导出：可以存到模板库文件，内容与不传范围时相同，日志记「全部」');
  // 少选一个模板仍是部分导出：存到模板库文件被拒绝
  handlers.setSaveDialogResult({ canceled: false, filePath: managedLibraryPath });
  const almostWhole = await handlers.exportBundle({ ...wholeSelection, templateIds: wholeSelection.templateIds.slice(1) });
  assertEq([almostWhole.status, handlers.lastErrorCode()], ['error', 'TEMPLATE_BUNDLE_EXPORT_MANAGED_PATH'],
    '⑦ 少选一个模板仍按部分导出：存到模板库文件被拒绝');
  // 全选后、写文件前库有增删：所选 id 照旧核对。新增的模板不带进包，此时已不是全部——存到模板库文件被拒绝，存到别处按所选导出
  fs.writeFileSync(managedLibraryPath, libraryContent, 'utf8');
  let added = null;
  const addTemplate = () => { added = defineTemplate(database, main, '新增模板', '附言十'); };
  const activityBeforeAdded = handlers.activity.length;
  handlers.setSaveDialogResult({ canceled: false, filePath: managedLibraryPath });
  const addedToManaged = await handlers.exportBundle(wholeSelection, { betweenPrepareAndExecute: addTemplate });
  assertEq([addedToManaged.status, handlers.lastErrorCode(), fs.readFileSync(managedLibraryPath, 'utf8') === libraryContent,
    handlers.activity.length - activityBeforeAdded],
  ['error', 'TEMPLATE_BUNDLE_EXPORT_MANAGED_PATH', true, 0], '⑦ 全选后新增模板再存到模板库文件：按部分导出被拒绝，不改该文件');
  const addedElsewhere = await exportOf(wholeSelection);
  assertEq([addedElsewhere.result.status, summarizeBundle(readBundle(addedElsewhere.filePath)),
    handlers.activity[handlers.activity.length - 1].details[0]],
  ['success', summarizeBundle(readBundle(allPath)), '导出范围：所选渠道与模板'],
  '⑦ 全选后新增模板再存到别处：只导出所选（不带新增的模板），日志记「所选」');
  database.deleteTemplate(added.id);
  // 全选后删掉其中一个模板：所选 id 已不存在，报错且不改模板库文件（不当成整库导出）
  const scratchWhole = defineTemplate(database, main, '临时模板二', '附言十一');
  const wholeWithScratch = {
    templateIds: database.listTemplates().map((template) => Number(template.id)),
    channelIds: database.listStatementChannels().map((channel) => Number(channel.id))
  };
  handlers.setSaveDialogResult({ canceled: false, filePath: managedLibraryPath });
  const deletedFromWhole = await handlers.exportBundle(wholeWithScratch, {
    betweenPrepareAndExecute: () => database.deleteTemplate(scratchWhole.id)
  });
  assertEq([deletedFromWhole.status, handlers.lastErrorCode(), fs.readFileSync(managedLibraryPath, 'utf8') === libraryContent],
    ['error', 'TEMPLATE_BUNDLE_EXPORT_SELECTION_STALE', true], '⑦ 全选后删掉其中一个模板：报错，不按整库导出、不改模板库文件');

  return { childOnly: childOnly.filePath, emptyChannelOnly: emptyChannelOnly.filePath, ordinaryOnly: ordinaryOnly.filePath, wholeChannel: wholeChannel.filePath };
}

// ⑥ 导入到另一台电脑：对方库已有渠道「BNP-LU」（含子模板）与同名渠道「SCB-GB」（映射不同）
async function verifyImport(dir, bundles) {
  const database = openDatabase(path.join(dir, 'target.sqlite'));
  const main = createMain(database);
  database.restoreTemplateBundleStatementChannels({
    channels: [
      { name: 'BNP-LU', accountMappings: [{ bankAccountId: 'RAW777', clearingAccountId: 'M777' }], accountMappingConflicts: [] },
      { name: 'SCB-GB', accountMappings: [{ bankAccountId: 'RAW001', clearingAccountId: 'OLD001' }, { bankAccountId: 'RAW002', clearingAccountId: 'M002' }], accountMappingConflicts: [] }
    ]
  });
  const localChild = defineTemplate(database, main, 'BNP-LU-一', '附言七', {
    channelAssignment: { mode: 'join', channelId: database.getStatementChannelByName('BNP-LU').id }
  });
  const handlers = loadTemplateHandlers(database, main);
  const templateNamed = (name) => database.listTemplates().find((item) => item.name === name) || null;

  const childResult = await handlers.importBundle(bundles.childOnly);
  assertEq(childResult.status, 'success', '⑥ 导入只含渠道子模板的包：成功');
  assertEq([templateNamed('SCB-GB-一') && templateNamed('SCB-GB-一').channelName, channelMappingsOf(database, 'SCB-GB')],
    ['SCB-GB', [['RAW001', 'M001']]], '⑥ 子模板归入原渠道；同名渠道的账户映射按包替换（D6，与整库导出相同）');
  assertEq([templateNamed('SCB-GB-二'), templateNamed('DB-SG'), database.getStatementChannelByName('CITI-空')], [null, null, null],
    '⑥ 未导出的模板与渠道不会出现在对方库');
  assertEq([database.getTemplate(localChild.id).channelName, channelMappingsOf(database, 'BNP-LU')], ['BNP-LU', [['RAW777', 'M777']]],
    '⑥ 对方库里未涉及的渠道与其子模板不受影响');

  await handlers.importBundle(bundles.emptyChannelOnly);
  const emptyChannel = database.getStatementChannelByName('CITI-空');
  assertEq([Boolean(emptyChannel), channelMappingsOf(database, 'CITI-空'), emptyChannel ? database.listStatementChannelTemplates(emptyChannel.id).length : -1],
    [true, [['RAW009', 'M009']], 0], '⑥ 只含空渠道的包：建立该渠道并写入账户映射');

  await handlers.importBundle(bundles.ordinaryOnly);
  const ordinary = templateNamed('DB-SG');
  assertEq([ordinary && ordinary.channelName || '', ordinary ? database.listAccountMappings({ templateId: ordinary.id }).map((mapping) => mapping.clearingAccountId) : null],
    ['', ['M003']], '⑥ 普通模板按普通模板导入并还原模板级账户映射');

  await handlers.importBundle(bundles.wholeChannel);
  const childTwo = templateNamed('SCB-GB-二');
  const toggle = childTwo ? database.getTemplateMappings(childTwo.id).mappings.find((mapping) => mapping.templateField === TOGGLE) : null;
  assertEq([childTwo && childTwo.channelName, toggle && toggle.mappedField], ['SCB-GB', '是'],
    '⑥ v15 包导入后子模板归入渠道，「发生额存在负数」保持勾选');
}

// ⑧ 「不同地区共用该模板」与按币种维护的账户映射随包导出、导入（v17）
async function verifySharedLocations(dir) {
  const source = openDatabase(path.join(dir, 'shared-source.sqlite'));
  const sourceMain = createMain(source);
  const byCurrency = [['USD', '7001'], ['EUR', '7002']].map(([billCurrency, clearingAccountId]) => ({ bankAccountId: '88001', billCurrency, clearingAccountId }));
  const zxc = defineTemplate(source, sourceMain, 'ZXC-US', '附言甲');
  const marker = [{ templateField: 'MerchantId', mappedField: `${FIXED_FIELD_VALUE_PREFIX}${CONSTANTS.MERCHANT_ID_MULTI_ACCOUNT_MARKER}`, mappedFields: [] }];
  const zxcMappings = [...source.getTemplateMappings(zxc.id).mappings.filter((mapping) => mapping.templateField !== 'MerchantId'), ...marker];
  source.saveMappings(zxc.id, zxcMappings, [{ merchantId: '7001', currency: 'USD' }], [], 'auto', null, { sharedLocations: ['EU', 'AU'] });
  source.saveAccountMappings({ templateId: zxc.id }, byCurrency);
  const qweOwner = defineTemplate(source, sourceMain, 'QWE-US', '附言乙', { channelAssignment: { mode: 'create' } });
  const qweChannel = source.getStatementChannelByName('QWE-US');
  source.saveMappings(qweOwner.id, source.getTemplateMappings(qweOwner.id).mappings, [], [], 'auto', null, { sharedLocations: ['HK'] });
  const plain = defineTemplate(source, sourceMain, 'RTY-SG', '附言丙');

  const exporter = loadTemplateHandlers(source, sourceMain);
  const exportTo = async (name, selection) => {
    const filePath = path.join(dir, 'out', `${name}.json`);
    exporter.setSaveDialogResult({ canceled: false, filePath });
    assertEq((await exporter.exportBundle(selection)).status, 'success', `⑧ 导出 ${name}`);
    return filePath;
  };
  const ordinary = await exportTo('shared-ordinary', { templateIds: [zxc.id] });
  const channel = await exportTo('shared-channel', { channelIds: [qweChannel.id], templateIds: [qweOwner.id] });
  source.saveAccountMappings({ templateId: plain.id }, byCurrency);
  const currencyOnly = await exportTo('currency-mapping', { templateIds: [plain.id] });
  source.saveAccountMappings({ templateId: plain.id }, [{ bankAccountId: 'RAW1', clearingAccountId: 'M1' }]);
  const unused = await exportTo('unused', { templateIds: [plain.id] });
  const whole = await exportTo('shared-whole', undefined);
  assertEq([ordinary, channel, currencyOnly, unused, whole].map((filePath) => readBundle(filePath).bundleVersion), [17, 17, 17, 5, 17],
    '⑧ 用到共用地区（模板或渠道）或按币种的映射时写 v17，都没有用到时写原来的版本');
  assertEq([readBundle(ordinary).templates[0].name, readBundle(ordinary).templates[0].sharedLocations, readBundle(channel).channels[0].sharedLocations, Object.hasOwn(readBundle(unused).templates[0], 'sharedLocations'),
    Object.hasOwn(readBundle(unused).templates[0].accountMappings[0], 'billCurrency')], ['ZXC-US', ['EU', 'AU'], ['HK'], false, false],
  '⑧ 包里模板名仍是 ZXC-US，另带共用地区；没有用到时包内容与原来一致');
  let rejected = '';
  try { createMain(source, { SUPPORTED_BUNDLE_VERSION: 16 }).readTemplateBundleFile(ordinary); } catch (error) { rejected = error.message; }
  assertTrue(/请升级应用后再导入/.test(rejected), '⑧ v3.2.30 及更早版本整包拒绝');

  const openTarget = (name) => {
    const database = openDatabase(path.join(dir, `${name}.sqlite`));
    const main = createMain(database);
    return { database, main, handlers: loadTemplateHandlers(database, main) };
  };
  const shownNames = (database) => [...database.listTemplates().filter((item) => !item.channelId), ...database.listStatementChannels()].map((item) => item.displayName).sort();
  const mappingsOf = (database, owner) => database.listAccountMappings(owner).map((item) => [item.bankAccountId, item.billCurrency, item.clearingAccountId]);

  // 导入到空库：显示名、映射、已存的大账号都一致
  const fresh = openTarget('shared-fresh');
  const freshResult = await fresh.handlers.importBundle(whole);
  assertEq([freshResult.status, freshResult.message], ['success', '模板配置导入成功：新增3，更新0，跳过0'], '⑧ 导入到空库');
  assertEq(shownNames(fresh.database), ['QWE-US/HK', 'RTY-SG', 'ZXC-US/EU/AU'], '⑧ 导入后显示同样的共用地区（普通模板与渠道）');
  // v3.2.37 前的默认文件名是 template-library.json：导入只看内容，照常导入
  const oldNamePath = path.join(dir, 'old-name', 'template-library.json');
  fs.mkdirSync(path.dirname(oldNamePath), { recursive: true });
  fs.copyFileSync(whole, oldNamePath);
  assertEq((await openTarget('shared-old-name').handlers.importBundle(oldNamePath)).message, freshResult.message, '⑧ 旧文件名的模板配置照常导入');
  const freshZxc = fresh.database.getTemplateByName('ZXC-US');
  assertEq([mappingsOf(fresh.database, { templateId: freshZxc.id }), fresh.database.getStoredTemplateBigAccounts(freshZxc.id).map((item) => item.merchantId)],
    [[['88001', 'USD', '7001'], ['88001', 'EUR', '7002']], ['7001']], '⑧ 按币种的账户映射与原来维护的大账号原样带过去');

  // 本机的映射表还没有升级：含按币种映射的包整包拒绝，不留下新配置配旧映射；不含的照常导入
  const pending = openTarget('shared-pending-upgrade');
  pending.database.supportsAccountMappingBillCurrency = () => false;
  const blockedImport = await pending.handlers.importBundle(whole);
  assertEq([blockedImport.status, pending.handlers.lastErrorCode(), pending.database.listTemplates().length, pending.database.listStatementChannels().length],
    ['error', 'ACCOUNT_MAPPING_BILL_CURRENCY_UNAVAILABLE', 0, 0], '⑧ 映射表未升级：整包拒绝，没有写入任何模板与渠道');
  assertEq((await pending.handlers.importBundle(unused)).status, 'success', '⑧ 映射表未升级：不含按币种映射的包照常导入');

  // 包里没有共用地区（旧版本导出的包）：保留本机已勾选的；包里有时以包为准
  const rewrite = (filePath, name, change) => {
    const bundle = readBundle(filePath);
    change(bundle);
    const target = path.join(dir, 'out', `${name}.json`);
    fs.writeFileSync(target, JSON.stringify(bundle), 'utf8');
    return target;
  };
  const conflictOnly = rewrite(channel, 'shared-conflict-currency', (bundle) => {
    bundle.channels[0].accountMappings = [];
    bundle.channels[0].accountMappingConflicts = [{ bankAccountId: '88001', candidates: [
      { clearingAccountId: '7001', noCurrency: false, currency: '', sourceTemplateNames: ['甲'] },
      { clearingAccountId: '', noCurrency: false, currency: '', sourceTemplateNames: ['乙'], rows: byCurrency }
    ] }];
  });
  const channelsBefore = pending.database.listStatementChannels().length;
  assertEq([(await pending.handlers.importBundle(conflictOnly)).status, pending.handlers.lastErrorCode(), pending.database.listStatementChannels().length],
    ['error', 'ACCOUNT_MAPPING_BILL_CURRENCY_UNAVAILABLE', channelsBefore], '⑧ 映射表未升级：按币种的映射只在冲突候选里时同样整包拒绝');
  // 旧版全局账户映射还没有分配到各模板：分配会按不分币种的旧格式重写，含按币种映射的包先拒绝
  const distributing = openTarget('shared-migration-pending');
  distributing.database.setSetting('account_mapping_migration_pending', 'true');
  assertEq([(await distributing.handlers.importBundle(whole)).status, distributing.handlers.lastErrorCode(), distributing.database.listTemplates().length],
    ['error', 'ACCOUNT_MAPPING_MIGRATION_PENDING', 0], '⑧ 账户映射数据迁移未完成：含按币种映射的包整包拒绝');
  const flatCandidates = rewrite(conflictOnly, 'shared-conflict-flat', (bundle) => {
    bundle.channels[0].accountMappingConflicts[0].candidates = byCurrency.map((row, index) => ({ ...row, sourceTemplateNames: [String(index)] }));
  });
  assertEq([(await distributing.handlers.importBundle(flatCandidates)).status, distributing.handlers.lastErrorCode(), distributing.database.listStatementChannels().length],
    ['error', 'ACCOUNT_MAPPING_MIGRATION_PENDING', 0], '⑧ 冲突候选没有 rows、币种直接写在候选上：同样整包拒绝');
  assertEq((await distributing.handlers.importBundle(unused)).status, 'success', '⑧ 账户映射数据迁移未完成：不含按币种映射的包照常导入');

  // 本机共用 EU 的 ZXC-GB 会因归入渠道 ZXC-US 而丢掉 EU：它被跳过后仍占着 EU，同包里独立的 ZXC-EU 也不导入
  const grouped = openDatabase(path.join(dir, 'shared-grouped-source.sqlite'));
  const groupedMain = createMain(grouped);
  const groupedIds = [['ZXC-US', '附言庚'], ['ZXC-GB', '附言辛'], ['ZXC-EU', '附言壬']].map(([name, header]) => defineTemplate(grouped, groupedMain, name, header).id);
  const groupedExporter = loadTemplateHandlers(grouped, groupedMain);
  const groupedFile = path.join(dir, 'out', 'shared-grouped.json');
  groupedExporter.setSaveDialogResult({ canceled: false, filePath: groupedFile });
  await groupedExporter.exportBundle({ templateIds: groupedIds });
  const sharedOwner = async (name) => {
    const target = openTarget(name);
    await target.handlers.importBundle(rewrite(groupedFile, `${name}-base`, (bundle) => {
      bundle.templates = bundle.templates.filter((item) => item.name !== 'ZXC-EU');
    }));
    const { id } = target.database.getTemplateByName('ZXC-GB');
    target.database.saveMappings(id, target.database.getTemplateMappings(id).mappings, [], [], 'auto', null, { sharedLocations: ['EU'] });
    return target;
  };
  for (const order of [['ZXC-US', 'ZXC-GB', 'ZXC-EU'], ['ZXC-EU', 'ZXC-GB', 'ZXC-US']]) {
    const target = await sharedOwner(`shared-skipped-${order[0]}`);
    const result = await target.handlers.importBundle(rewrite(groupedFile, `shared-skipped-${order[0]}`, (bundle) => {
      bundle.bundleVersion = 16;
      bundle.channels = [{ name: 'ZXC-US', accountMappings: [], accountMappingConflicts: [] }];
      bundle.templates = order.map((name) => ({
        ...bundle.templates.find((item) => item.name === name), ...(name === 'ZXC-EU' ? {} : { channelName: 'ZXC-US' })
      }));
    }));
    assertTrue(result.message.includes('共用了 EU') && result.message.includes('「ZXC-EU」已由模板「ZXC-GB」共用'), `⑧ 被跳过的模板仍占着原来的地区：${result.message}`);
    assertEq(shownNames(target.database), ['ZXC-GB/EU', 'ZXC-US'], `⑧ 同一地区没有两个归属（${order[0]} 在前）`);
  }
  // v4 及更早的包按主 / 子模板归入渠道：同样不丢掉子模板勾选的地区；主模板自己勾选的随同名渠道保留
  const legacyParent = (parentName, childName) => (bundle) => {
    const entry = (name) => bundle.templates.find((item) => item.name === name);
    Object.assign(entry(parentName), { isParent: true });
    Object.assign(entry(childName), { parentTemplateKey: entry(parentName).templateKey });
    bundle.templates = [entry(parentName), entry(childName)];
    bundle.bundleVersion = 4;
    delete bundle.channels;
  };
  const legacyChild = await sharedOwner('shared-legacy-child');
  const childResult = await legacyChild.handlers.importBundle(rewrite(groupedFile, 'shared-legacy-child', legacyParent('ZXC-US', 'ZXC-GB')));
  assertTrue(childResult.message.includes('共用了 EU'), `⑧ v4 包会让子模板丢掉共用地区时跳过：${childResult.message}`);
  assertEq(shownNames(legacyChild.database), ['ZXC-GB/EU', 'ZXC-US'], '⑧ v4 包：子模板保持普通模板与原来的共用地区');
  const legacyRoot = await sharedOwner('shared-legacy-root');
  await legacyRoot.handlers.importBundle(rewrite(groupedFile, 'shared-legacy-root', legacyParent('ZXC-GB', 'ZXC-US')));
  assertEq(shownNames(legacyRoot.database), ['ZXC-GB/EU'], '⑧ v4 包：主模板勾选的地区随同名渠道保留');

  // v4 包里主模板因表头重复被跳过：子模板会变成普通模板、离开共用了 EU 的渠道，同样跳过。子模板在前时结论相同（Codex 审查第 4 轮）
  for (const reversed of [false, true]) {
    const name = `shared-legacy-parent-skipped-${reversed}`;
    const target = openTarget(name);
    const asMembers = (bundle) => {
      legacyParent('ZXC-US', 'ZXC-GB')(bundle);
      if (reversed) bundle.templates.reverse();
    };
    await target.handlers.importBundle(rewrite(groupedFile, `${name}-base`, asMembers));
    const channelId = target.database.getStatementChannelByName('ZXC-US').id;
    const member = target.database.getTemplateByName('ZXC-US');
    target.database.saveMappings(member.id, target.database.getTemplateMappings(member.id).mappings, [], [], 'auto', null, { sharedLocations: ['EU'] });
    defineTemplate(target.database, target.main, 'RTY-SG', '附言癸');
    const result = await target.handlers.importBundle(rewrite(groupedFile, name, (bundle) => {
      asMembers(bundle);
      bundle.templates.find((item) => item.name === 'ZXC-US').headers = target.database.getTemplateByName('RTY-SG').headers;
    }));
    assertTrue(result.message.includes('跳过2') && result.message.includes('渠道「ZXC-US」'), `⑧ 主模板被跳过时子模板不离开共用渠道：${result.message}`);
    assertEq([target.database.getTemplateByName('ZXC-GB').channelId, shownNames(target.database)], [channelId, ['RTY-SG', 'ZXC-US/EU']],
      '⑧ 子模板仍在原渠道，共用地区不变');
  }

  // MerchantId 取银行账户信息表的模板可以没有原来维护的大账号
  const withoutBigAccounts = openTarget('shared-without-big-accounts');
  assertEq((await withoutBigAccounts.handlers.importBundle(rewrite(ordinary, 'shared-no-big-accounts', (bundle) => { bundle.templates[0].bigAccounts = []; }))).message,
    '模板配置导入成功：新增1，更新0，跳过0', '⑧ 取银行账户信息表的模板没有维护过大账号：照常导入');
  // 一个归属让出 EU、同包里另有独立的 ZXC-EU：不论谁在前都导入，不留下一半
  for (const [order, reversed] of [['让出的在前', false], ['独立的在前', true]]) {
    const released = openTarget(`shared-released-${reversed}`);
    await released.handlers.importBundle(ordinary);
    const result = await released.handlers.importBundle(rewrite(ordinary, `shared-release-${reversed}`, (bundle) => {
      const [entry] = bundle.templates;
      entry.sharedLocations = ['AU'];
      const separate = { ...entry, name: 'ZXC-EU', templateKey: 'independent-eu', headers: [...entry.headers, '附言己'], accountMappings: [] };
      delete separate.sharedLocations;
      bundle.templates = reversed ? [separate, entry] : [entry, separate];
    }));
    assertEq([result.message, shownNames(released.database)], ['模板配置导入成功：新增1，更新1，跳过0', ['ZXC-EU', 'ZXC-US/AU']], `⑧ 让出的地区由同包的独立模板接手（${order}）`);
  }
  const legacy = rewrite(whole, 'shared-legacy', (bundle) => {
    bundle.bundleVersion = 15;
    [...bundle.templates, ...bundle.channels].forEach((item) => { delete item.sharedLocations; item.accountMappings = []; });
  });
  assertEq((await fresh.handlers.importBundle(legacy)).message, '模板配置导入成功：新增0，更新3，跳过0', '⑧ 旧版本的包覆盖导入');
  assertEq(shownNames(fresh.database), ['QWE-US/HK', 'RTY-SG', 'ZXC-US/EU/AU'], '⑧ 旧版本的包没有共用地区：保留本机已勾选的');
  const changed = rewrite(whole, 'shared-changed', (bundle) => {
    bundle.templates.find((item) => item.name === 'ZXC-US').sharedLocations = ['AU'];
    bundle.channels.find((item) => item.name === 'QWE-US').sharedLocations = ['HK', 'SG'];
  });
  await fresh.handlers.importBundle(changed);
  assertEq(shownNames(fresh.database), ['QWE-US/HK/SG', 'RTY-SG', 'ZXC-US/AU'], '⑧ 包里带有共用地区：以包为准');

  // 对方已有独立的 ZXC-EU 模板、QWE-HK 渠道：跳过并说明原因，其余照常
  const occupied = openTarget('shared-occupied');
  const localEu = defineTemplate(occupied.database, occupied.main, 'ZXC-EU', '附言丁');
  defineTemplate(occupied.database, occupied.main, 'QWE-HK', '附言戊', { channelAssignment: { mode: 'create' } });
  const conflict = await occupied.handlers.importBundle(whole);
  assertTrue(conflict.status === 'success' && conflict.message.startsWith('模板配置导入成功：新增1，更新0，跳过2')
    && conflict.message.includes('模板「ZXC-US」未导入：「ZXC-EU」已有独立的模板「ZXC-EU」')
    && conflict.message.includes('渠道「QWE-US」未导入：「QWE-HK」已有独立的渠道「QWE-HK」'), `⑧ 冲突的跳过并说明原因：${conflict.message}`);
  assertEq(shownNames(occupied.database), ['QWE-HK', 'RTY-SG', 'ZXC-EU'], '⑧ 跳过的模板与渠道不写入，其余照常导入');
  // 空渠道同样核对
  const emptyChannel = await occupied.handlers.importBundle(rewrite(channel, 'shared-empty-channel', (bundle) => { bundle.templates = []; }));
  assertTrue(emptyChannel.message.includes('渠道「QWE-US」未导入') && !occupied.database.getStatementChannelByName('QWE-US'), '⑧ 没有模板的渠道有冲突时也不导入');

  // 反过来：本机 ZXC-US 已共用 EU，包里是独立的 ZXC-EU
  const reverse = openTarget('shared-reverse');
  await reverse.handlers.importBundle(ordinary);
  const euBundle = path.join(dir, 'out', 'shared-independent-eu.json');
  const euExporter = loadTemplateHandlers(occupied.database, occupied.main);
  euExporter.setSaveDialogResult({ canceled: false, filePath: euBundle });
  await euExporter.exportBundle({ templateIds: [localEu.id] });
  const reversed = await reverse.handlers.importBundle(euBundle);
  assertTrue(reversed.message.includes('模板「ZXC-EU」未导入：「ZXC-EU」已由模板「ZXC-US」共用'), `⑧ 地区已被本机共用时跳过：${reversed.message}`);
  assertEq(shownNames(reverse.database), ['ZXC-US/EU/AU'], '⑧ 本机的共用设置不变');

  // 本机的普通模板在包里已归入渠道：取代本机的归属，不当成与自己冲突
  const regrouped = openTarget('shared-regrouped');
  await regrouped.handlers.importBundle(ordinary);
  const asChannel = rewrite(ordinary, 'shared-as-channel', (bundle) => {
    const [entry] = bundle.templates;
    bundle.channels = [{ name: 'ZXC-US', sharedLocations: entry.sharedLocations, accountMappings: entry.accountMappings, accountMappingConflicts: [] }];
    Object.assign(entry, { channelName: 'ZXC-US', accountMappings: [] });
    delete entry.sharedLocations;
  });
  assertEq((await regrouped.handlers.importBundle(asChannel)).message, '模板配置导入成功：新增0，更新1，跳过0', '⑧ 普通模板改为归入渠道：照常导入');
  const regroupedChannel = regrouped.database.getStatementChannelByName('ZXC-US');
  assertEq([shownNames(regrouped.database), mappingsOf(regrouped.database, { channelId: regroupedChannel.id })],
    [['ZXC-US/EU/AU'], [['88001', 'USD', '7001'], ['88001', 'EUR', '7002']]], '⑧ 共用地区与账户映射随渠道');

  // 同上，但包里没有共用地区（旧版本导出）：本机勾选的地区随模板移到渠道，不丢
  const movedTarget = openTarget('shared-moved');
  await movedTarget.handlers.importBundle(ordinary);
  const legacyChannel = rewrite(asChannel, 'shared-as-channel-legacy', (bundle) => {
    bundle.bundleVersion = 15;
    delete bundle.channels[0].sharedLocations;
    bundle.channels[0].accountMappings = [];
  });
  await movedTarget.handlers.importBundle(legacyChannel);
  assertEq([shownNames(movedTarget.database), movedTarget.database.getStatementChannelByName('ZXC-US').sharedLocations], [['ZXC-US/EU/AU'], ['EU', 'AU']],
    '⑧ 旧包把本机的共用模板归入同名渠道：共用地区移到渠道');
  // 反过来：本机属于共用渠道，旧包里是普通模板且没有共用地区：不导入，避免丢掉地区
  const legacyOrdinary = rewrite(ordinary, 'shared-ordinary-legacy', (bundle) => {
    bundle.bundleVersion = 15;
    delete bundle.templates[0].sharedLocations;
    bundle.templates[0].accountMappings = [];
  });
  const kept = await movedTarget.handlers.importBundle(legacyOrdinary);
  assertTrue(kept.message.includes('模板「ZXC-US」未导入：本机的该模板属于共用了其他地区的渠道「ZXC-US」'), `⑧ 旧包会让模板离开共用渠道时跳过：${kept.message}`);
  assertEq(shownNames(movedTarget.database), ['ZXC-US/EU/AU'], '⑧ 跳过后归属与共用地区不变');
}

async function run() {
  console.log('==== 网银账单 · 导出模板文件按选择导出 集成验证 ====');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-template-bundle-export-selection-'));
  try {
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
    managedLibraryPath = path.join(dir, 'templates', 'template-library.json');
    fs.mkdirSync(path.dirname(managedLibraryPath), { recursive: true });
    fs.writeFileSync(managedLibraryPath, '{"bundleVersion":1,"templates":[],"channels":[]}\n', 'utf8');
    const database = openDatabase(path.join(dir, 'source.sqlite'));
    const main = createMain(database);
    const seed = seedSourceLibrary(database, main);
    const bundles = await verifyExport(dir, database, main, seed);
    await verifyImport(dir, bundles);
    await verifySharedLocations(dir);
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
