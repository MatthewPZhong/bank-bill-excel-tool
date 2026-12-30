// 网银账单：个性化映射设置「发生额存在负数」（v3.2.28）e2e 集成验证
//   spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md（D2–D5、A2–A4、§4.2）
//   覆盖：真实主库（仓储）+ main.js 中真实的映射校验、生成配置、模板包读写、明细+余额账单的银行侧读取与 Billflow 日志函数
//         + 真实 xlsx / csv 读取 + 真实生成（按账单余额列逐日核对、写出余额账单）+ 真实日志落盘
//   ① 保存：开关存为映射行（勾选 是、未勾 ''），非「是」的值规范为未勾选，不作为导出字段；生成配置只在勾选时带
//      amountMappingRules.negativeAmountConversion，未勾选时与此前同形；余额账单模板不保存这一行
//   ② 生成：退票（支出列 -30）勾选后转为收入 30、冲正（收入列 (20)）转为支出 20，按账单余额列逐日核对一致并写出余额账单；
//      未勾选时核对不一致、不生成余额账单（即本功能要解决的报错）。xlsx 与 csv 结果相同
//   ③ 明细+余额账单模板的银行侧按同一生成配置读取，核对用的是转换后的行
//   ④ 模板包：勾选时写 v15、读包保留开关，只支持到 v14 的旧版整包拒绝；未勾选时版本不变
//   ⑤ 模板【更新】不把开关值当作源字段引用，生成前的失效引用拦截不误报
//   ⑥ Billflow 日志：按明细文件记转换行数，写入 logs/<年-月>/<月-日>/info.log，不写文件名、金额与账号
//   ⑦ 负数另一侧的值无法确认（#N/A 等）：勾选时按生成配置报错列出行号、不生成；未勾选时照旧（代码审查第 1 轮 P1）
//   转换口径的各条路径（按字段区分发生额、拆分/合并、费用账单行、按正负号拆分）由
//   tests/unit/backend/file-service/negative-amount-conversion.test.js 覆盖；界面由 renderer lifecycle 覆盖。
//
// 用法：node scripts/integration/statement-negative-amount-conversion.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const acorn = require('acorn');
const { completeStatementMain } = require('../../tests/helpers/statement-main-defaults');

const { AppDatabase } = require('../../src/backend/database');
const {
  buildDetailExportRows,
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
  validateRowFilterRules,
  writeBalanceWorkbook,
  writeWorkbookRows
} = require('../../src/backend/file-service');
const {
  createTemplateHeaderUpdateTools,
  diffTemplateHeaders
} = require('../../src/main-process/template-header-update');
const {
  findPreviousBalanceSeed,
  readBalanceSeedRecords,
  splitTemplateName,
  upsertBalanceSeedRecord
} = require('../../src/backend/balance-seed-store');
const { readBalanceAdjustments } = require('../../src/backend/balance-adjustment-store');
const statementGenerationModule = require('../../src/main-process/statement-generation');
const {
  buildDateRangeLabel,
  buildFieldIndexMap,
  deriveBalanceRecords,
  parseRequiredBillDates,
  scanBalanceSeedStatus
} = require('../../src/main-process/statement-generation-business');
const {
  buildStatementFileEntry,
  cloneRowsWithMetadata,
  getStatementSessionEntries,
  mergeMappedDetailRows,
  normalizeInputFilePaths,
  resolveSinglePreparedFieldValue
} = require('../../src/main-process/statement-session');
const { DUAL_TEMPLATE_BANK_BALANCE_FIELD } = require('../../src/main-process/balance-check/dual-template-check');
const channelIdentity = require('../../src/main-process/statement-channel-identity');
const { appendActivityRecord } = require('../../src/backend/logger');

const ROOT = path.join(__dirname, '..', '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
const TEMPLATE_NAME = 'CITI-GB';
const HEADERS = ['交易日期', '账号', '币种', '收入', '支出', '余额', '摘要'];
const ORDERED_FIELDS = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance'];
const ENUM_VALUES = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Remark', 'Balance'];
// 账号 8800001 的 USD 账单：11-01 期末余额 1000（种子）
//   11-02：收入 100 → 1100；退票（支出列 -30，实为收入 30）→ 1130；支出 50 → 1080
//   11-03：冲正（收入列 (20)，实为支出 20）→ 1060
const ACCOUNT = '8800001';
const SOURCE_ROWS = [
  ['2026-11-02', ACCOUNT, 'USD', '100', '', '1100', '货款'],
  ['2026-11-02', ACCOUNT, 'USD', '', '-30', '1130', '退票'],
  ['2026-11-02', ACCOUNT, 'USD', '', '50', '1080', '付款'],
  ['2026-11-03', ACCOUNT, 'USD', '(20)', '', '1060', '冲正']
];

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
  'SUPPORTED_BUNDLE_VERSION', 'NEGATIVE_AMOUNT_CONVERSION_BUNDLE_VERSION', 'ROW_CURRENCY_FROM_CONTENT_BUNDLE_VERSION', 'BIDIRECTIONAL_ACCOUNT_MATCH_BUNDLE_VERSION', 'SINGLE_DATE_FILTER_BUNDLE_VERSION', 'FILE_NAME_ACCOUNT_RECOGNITION_BUNDLE_VERSION', 'TEMPLATE_TYPE_BUNDLE_VERSION', 'LOGIC_VALUE_FEATURE_BUNDLE_VERSION', 'FEE_FIELD_MAPPING_BUNDLE_VERSION', 'CROSS_SHEET_BACKFILL_BUNDLE_VERSION', 'LOGIC_VALUE_BUNDLE_VERSION', 'FEATURE_FILTER_BUNDLE_VERSION', 'CURRENCY_ONLY_BUNDLE_VERSION', 'BASE_BUNDLE_VERSION'
]);
const TOGGLE = CONSTANTS.NEGATIVE_AMOUNT_CONVERSION_MAPPING_FIELD;

function createMain(database, overrides = {}) {
  return loadMainFunctions([
    'validateTemplateConfiguration', 'validateRowCurrencyFromContentConfiguration', 'validateFeatureFiltersPayload', 'collectFeatureFilterRefs', 'buildExportTargetFields',
    'buildMappingTargetFields', 'buildManagedMappingFields', 'isPreprocessRowFilterEnabled', 'isSingleDateFilterActive', 'isDuplicateRowFilterEnabled', 'isFileNameAccountRecognitionEnabled', 'isNegativeAmountConversionEnabled', 'isRowCurrencyFromContentEnabled', 'isBidirectionalAccountMatchEnabled', 'isCrossSheetBackfillEnabled',
    'usesLogicValueMapping', 'isLegacyLogicValueDirectReference', 'getPrimaryMappedField',
    'getMappingFieldValues', 'normalizeMappedFields', 'resolveCurrentMappings', 'decodeCustomInputMappingValue',
    'normalizeMappingRows', 'normalizeExportMappingRows', 'buildCompatibleBigAccounts', 'isFilenameMappingMode',
    'getTemplateMappingConfig', 'buildMappedFieldLookup', 'normalizeLookupMappingValue', 'buildStatementGenerationConfig',
    'buildPreprocessRowFilterRules', 'buildCrossSheetBackfillRule', 'resolveStatementFeatureFilters', 'buildBillSplitMergeConfig', 'buildAmountSplitByFieldConfig',
    'isSingleDateFilterUsedInGroup', 'buildMappedRowsForFile', 'validateBillSplitMappingsPayload', 'validateCurrencyBigAccountConfiguration',
    'buildCurrencyBigAccountMappingConfig', 'isCurrencyOnlyMerchantMapping', 'normalizeBundleTemplateHeaders',
    'normalizeBundleBillSplitMeta', 'isLegacyOrientedTemplateMappings', 'buildTemplateFieldReferenceInput',
    'readTemplateBundleFile', 'resolveBundleEntryTemplateType', 'resolveTemplateBundleVersion', 'upgradeLegacyBundleFeatureFilterRefs',
    'buildDuplicateReviewConfigStamp', 'pickBalanceTemplateMappings', 'readDualTemplateBankRows'
  ], {
    ...CONSTANTS,
    ...TEMPLATE_TYPE_DEPS,
    createHash: require('node:crypto').createHash,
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
    DUAL_TEMPLATE_BANK_BALANCE_FIELD,
    resolveStatementOutputName: channelIdentity.resolveStatementOutputName,
    getCurrencyMappingTablePath: () => path.join(ROOT, 'assets', '币种映射表.xlsx'),
    getEnumConfig: () => ({ filePath: 'COMMON枚举.xlsx' }),
    loadEnumValues: () => ENUM_VALUES.slice(),
    expandBigAccountConfigurations: (items) => (Array.isArray(items) ? items : []),
    createStatementWorkbookReadGuard: () => undefined,
    buildBigAccountRecognitionBasis: () => null,
    finalizeBigAccountRecognitionBasis: () => null,
    buildBigAccountNameSources: () => null,
    rememberDualTemplateSourceFile: () => {},
    normalizeBundleAccountMappings: () => [],
    ensureStorageRoot: () => STORAGE_ROOT,
    ...overrides
  });
}

const STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-negative-amount-storage-'));
process.on('exit', () => fs.rmSync(STORAGE_ROOT, { recursive: true, force: true }));

const openedDatabases = [];
function openDatabase(filePath) {
  const database = new AppDatabase(filePath);
  openedDatabases.push(database);
  database.init();
  return database;
}

function draftMappings(toggleValue) {
  return [
    { templateField: 'BillDate', mappedField: '交易日期', mappedFields: [] },
    { templateField: 'MerchantId', mappedField: '账号', mappedFields: [] },
    { templateField: 'Currency', mappedField: '币种', mappedFields: [] },
    { templateField: 'Credit Amount', mappedField: '收入', mappedFields: [] },
    { templateField: 'Debit Amount', mappedField: '支出', mappedFields: [] },
    { templateField: 'Balance', mappedField: '余额', mappedFields: [] },
    { templateField: 'Remark', mappedField: '摘要', mappedFields: [] },
    { templateField: TOGGLE, mappedField: toggleValue, mappedFields: [] }
  ];
}

// 按界面【保存】口径：先经 validateTemplateConfiguration 校验，再写库
function saveTemplate(database, main, toggleValue) {
  const existing = database.listTemplates().find((item) => item.name === TEMPLATE_NAME);
  const template = existing || database.upsertTemplate({ name: TEMPLATE_NAME, sourceFileName: `${TEMPLATE_NAME}.xlsx`, headers: HEADERS });
  const validated = main.validateTemplateConfiguration({
    template: database.getTemplate(template.id),
    mappings: draftMappings(toggleValue),
    bigAccounts: [],
    enumValues: ENUM_VALUES
  });
  database.saveMappings(template.id, validated.mappings, [], [], 'auto', null, {});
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

function verifySave(database, main) {
  const { template, validated } = saveTemplate(database, main, '是');
  const stored = () => (database.getTemplateMappings(template.id).mappings.find((mapping) => mapping.templateField === TOGGLE) || {}).mappedField;
  const checkedConfig = generationConfigOf(main, template.id);
  assertEq([stored(), checkedConfig.amountMappingRules.negativeAmountConversion], ['是', true], '① 勾选：开关存为映射行，生成配置开启转换');
  assertEq([validated.mappings.filter((mapping) => mapping.templateField === TOGGLE).length, checkedConfig.exportTargetFields.includes(TOGGLE)],
    [1, false], '① 开关不作为导出字段');
  const checkedStamp = main.buildDuplicateReviewConfigStamp([template.id]);
  for (const value of ['', '随便', '否']) {
    const { validated: normalized } = saveTemplate(database, main, value);
    const config = generationConfigOf(main, template.id);
    assertEq([normalized.mappings.find((mapping) => mapping.templateField === TOGGLE).mappedField, stored() || '',
      Object.keys(config.amountMappingRules)], ['', '', ['signedAmountSourceField', 'nameSourceField', 'accountSourceField']],
    `① 「${value}」规范为未勾选：生成配置不带转换开关（与此前同形）`);
    assertTrue(main.buildDuplicateReviewConfigStamp([template.id]) !== checkedStamp, `① 「${value}」：勾选与否的配置戳不同（预览后改了勾选，重复账单复核作废重来）`);
  }
  // 余额账单模板只保存 Balance / BillDate / MerchantId / Currency 四个字段，这一行不保存
  assertEq(main.pickBalanceTemplateMappings(draftMappings('是')).map((mapping) => mapping.templateField).sort(),
    ['Balance', 'BillDate', 'Currency', 'MerchantId'], '① 余额账单模板不保存「发生额存在负数」');
  saveTemplate(database, main, '是');
  return template;
}

function writeSources(dir) {
  const xlsxPath = path.join(dir, `${ACCOUNT}-USD.xlsx`);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([HEADERS, ...SOURCE_ROWS]), 'Sheet1');
  XLSX.writeFile(workbook, xlsxPath);
  const csvPath = path.join(dir, `${ACCOUNT}-USD.csv`);
  fs.writeFileSync(csvPath, `﻿${[HEADERS, ...SOURCE_ROWS].map((row) => row.join(',')).join('\n')}\n`, 'utf8');
  return [['xlsx', xlsxPath], ['csv', csvPath]];
}

function createGeneration(storageRoot, outputDir) {
  let sequence = 0;
  return statementGenerationModule.createStatementGenerationHelpers({
    appendLog: (_root, error) => { throw error; },
    buildDateRangeLabel,
    buildDetailExportRows,
    buildFieldIndexMap,
    buildStatementOutputFilePath: ({ kind }) => {
      sequence += 1;
      const outputFileName = `${kind}-${sequence}.xlsx`;
      return { outputFilePath: path.join(outputDir, outputFileName), outputFileName };
    },
    cloneRowsWithMetadata,
    deriveBalanceRecords,
    ensureStorageRoot: () => storageRoot,
    extractHeaders,
    FileValidationError,
    findPreviousBalanceSeed,
    getAcknowledgedBalanceGapKeys: () => new Set(),
    getBalanceTemplatePath: () => path.join(ROOT, 'assets', '余额账单模版.xlsx'),
    getStatementSessionEntries,
    mergeMappedDetailRows,
    normalizeCell,
    normalizeInputFilePaths,
    parseRequiredBillDates,
    readBalanceAdjustments,
    readBalanceSeedRecords,
    resolveSinglePreparedFieldValue,
    scanBalanceSeedStatus: (input) => scanBalanceSeedStatus(input, storageRoot),
    splitTemplateName,
    storeGeneratedBalanceSeeds: ({ templateName, seedRecords }) => {
      seedRecords.forEach((record) => upsertBalanceSeedRecord(storageRoot, { templateName, ...record, overwrite: true }));
    },
    writeBalanceWorkbook,
    writeWorkbookRows
  });
}

function readSheet(filePath) {
  const workbook = XLSX.readFile(filePath, { raw: true });
  return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: '' });
}

// 每次生成用新的余额种子目录（只有 11-01 的人工补录），互不影响
function generate(dir, label, config, filePath, templateId) {
  const runDir = path.join(dir, label);
  const storageRoot = path.join(runDir, 'storage');
  const outputDir = path.join(runDir, 'out');
  fs.mkdirSync(storageRoot, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  upsertBalanceSeedRecord(storageRoot, {
    templateName: TEMPLATE_NAME, merchantId: ACCOUNT, currency: 'USD', billDate: '2026-11-01', endBalance: 1000, generationMethod: '人工录入'
  });
  const mapped = createMain(null).buildMappedRowsForFile({ config, inputFilePath: filePath });
  const generation = createGeneration(storageRoot, outputDir);
  const fileEntry = { ...buildStatementFileEntry({ buildEntryId: () => `entry-${label}`, detailRows: mapped, filePath }), matchedTemplateId: templateId };
  const preparedBatch = generation.buildPreparedStatementBatchFromEntries({ config, fileEntries: [fileEntry] });
  const generated = generation.generateStatementFiles({ config, preparedBatch });
  return { mapped, generated, fileEntry };
}

function verifyGeneration(dir, database, main, template) {
  const results = {};
  for (const [format, filePath] of writeSources(dir)) {
    saveTemplate(database, main, '是');
    const on = generate(dir, `${format}-on`, generationConfigOf(main, template.id), filePath, template.id);
    saveTemplate(database, main, '');
    const off = generate(dir, `${format}-off`, generationConfigOf(main, template.id), filePath, template.id);
    results[format] = { on, off };

    const detail = readSheet(on.generated.detail.filePath);
    const column = (name) => detail[0].indexOf(name);
    assertEq(detail.slice(1).map((row) => [row[column('Credit Amount')], row[column('Debit Amount')]]),
      [[100, ''], [30, ''], ['', 50], ['', 20]], `② ${format} 勾选：退票转为收入 30、冲正转为支出 20，明细账单按转换后的方向输出`);
    assertEq((on.mapped.rowMetas || []).filter((meta) => meta.negativeAmountConverted).map((meta) => meta.sourceRowNumber), [3, 5],
      `② ${format} 勾选：转换的源行带标记（日志按它计数）`);
    assertEq(on.generated.warnings.filter((warning) => warning.level !== 'notice').map((warning) => warning.type), [],
      `② ${format} 勾选：按账单余额列逐日核对一致，没有提示`);
    const balanceRows = on.generated.balance ? readSheet(on.generated.balance.filePath) : [];
    const balanceColumn = (name) => (balanceRows[0] || []).indexOf(name);
    assertEq(balanceRows.slice(1).map((row) => row[balanceColumn('期末余额')]), [1080, 1060], `② ${format} 勾选：余额账单期末余额与账单余额列一致`);

    // 未勾选：退票按支出计，11-02 算出 1020，与账单余额列的 1100 / 1130 / 1080 都对不上，按“上一日余额可能有误”要求补录、
    //   不生成余额账单——即本功能要解决的报错
    assertEq([off.generated.balance, off.generated.warnings.map((warning) => warning.type)], [null, ['balance-seed-required']],
      `② ${format} 未勾选：退票按支出计，首日余额都对不上，要求补录上一日余额、不生成余额账单`);
  }
  saveTemplate(database, main, '是');
  return results;
}

// ⑦ 退票行的收入列是 #N/A：勾选时无法确定收支方向，报错列出行号；未勾选时与此前一样按支出读取
function verifyUnreadableCounterpart(dir, database, main, template) {
  const filePath = path.join(dir, `${ACCOUNT}-USD-na.csv`);
  const rows = [HEADERS, SOURCE_ROWS[0], ['2026-11-02', ACCOUNT, 'USD', '#N/A', '-30', '1130', '退票'], SOURCE_ROWS[2], SOURCE_ROWS[3]];
  fs.writeFileSync(filePath, `\ufeff${rows.map((row) => row.join(',')).join('\n')}\n`, 'utf8');
  const mapFile = () => createMain(null).buildMappedRowsForFile({ config: generationConfigOf(main, template.id), inputFilePath: filePath });
  saveTemplate(database, main, '是');
  const error = captureError(mapFile);
  assertEq([error && error.code, Boolean(error && /无法确定收支方向.*第 3 行$/.test(error.message))],
    ['NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE', true], '⑦ 勾选：负数另一侧是 #N/A，报错列出行号，不生成');
  saveTemplate(database, main, '');
  let unchecked = null;
  const uncheckedError = captureError(() => { unchecked = mapFile(); });
  const column = (name) => (unchecked ? unchecked[0].indexOf(name) : -1);
  assertEq([uncheckedError, unchecked && [unchecked[2][column('Credit Amount')], unchecked[2][column('Debit Amount')]]],
    [null, ['', '30']], '⑦ 未勾选：与此前一样按支出 30 读取，不报错');
  saveTemplate(database, main, '是');
}

function verifyDualTemplateBankSide(dir, main, template) {
  const dualDir = path.join(dir, 'dual');
  fs.mkdirSync(dualDir, { recursive: true });
  const [[, filePath]] = writeSources(dualDir);
  const templateConfig = main.getTemplateMappingConfig(template.id);
  const read = (enabled) => {
    const config = { ...templateConfig, template: { ...templateConfig.template, balanceCheckField: '余额' } };
    if (!enabled) config.exportMappings = config.exportMappings.filter((mapping) => mapping.templateField !== TOGGLE);
    const { rows } = main.readDualTemplateBankRows(config, filePath);
    const header = rows[0];
    return {
      amounts: rows.slice(1).map((row) => [row[header.indexOf('Credit Amount')], row[header.indexOf('Debit Amount')], row[header.indexOf(DUAL_TEMPLATE_BANK_BALANCE_FIELD)]]),
      flagged: (rows.rowMetas || []).filter((meta) => meta.negativeAmountConverted).map((meta) => meta.sourceRowNumber)
    };
  };
  assertEq(read(true), {
    amounts: [['100', '', '1100'], ['30', '', '1130'], ['', '50', '1080'], ['', '20', '1060']],
    flagged: [3, 5]
  }, '③ 明细+余额账单模板：银行侧按同一生成配置读取，退票与冲正按转换后的方向参与核对');
  assertEq(read(false).amounts.slice(1, 2), [['', '30', '1130']], '③ 前提：未勾选时银行侧把退票读成支出');
}

function verifyBundleAndReferences(dir, database, main, template) {
  const entry = database.listTemplateBundleEntries().find((item) => item.name === template.name);
  assertEq([
    main.resolveTemplateBundleVersion([{ mappings: [] }]),
    main.resolveTemplateBundleVersion([{ mappings: [{ templateField: TOGGLE, mappedField: '' }] }]),
    main.resolveTemplateBundleVersion([{ mappings: [{ templateField: TOGGLE, mappedField: '是' }] }]),
    main.resolveTemplateBundleVersion([entry]),
    CONSTANTS.NEGATIVE_AMOUNT_CONVERSION_BUNDLE_VERSION,
    CONSTANTS.SUPPORTED_BUNDLE_VERSION
  ], [CONSTANTS.BASE_BUNDLE_VERSION, CONSTANTS.BASE_BUNDLE_VERSION, 15, 15, 15, 20], '④ 勾选时写 v15（v3.2.38 起可读最高版本为 20），未勾选时版本不变');
  // 与其他新功能同时勾选时取最高版本：v15 判断在最前
  assertEq(main.resolveTemplateBundleVersion([{ mappings: [
    { templateField: CONSTANTS.FILE_NAME_ACCOUNT_RECOGNITION_MAPPING_FIELD, mappedField: '是' },
    { templateField: TOGGLE, mappedField: '是' }
  ] }]), 15, '④ 同时勾选「优先识读文件名/sheet名」（v12）时写 v15');
  const bundlePath = path.join(dir, 'bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify({ bundleVersion: main.resolveTemplateBundleVersion([entry]), channels: [], templates: [entry] }), 'utf8');
  const readEntry = main.readTemplateBundleFile(bundlePath).templates[0];
  assertEq(readEntry.mappings.find((mapping) => mapping.templateField === TOGGLE).mappedField, '是', '④ 读包保留开关');
  const legacyReader = createMain(database, { SUPPORTED_BUNDLE_VERSION: 14 });
  const rejected = captureError(() => legacyReader.readTemplateBundleFile(bundlePath));
  assertEq([Boolean(rejected), /请升级应用后再导入/.test(String(rejected && rejected.message))], [true, true],
    '④ 只支持到 v14 的旧版（v3.2.27）整包拒绝并提示升级');

  const tools = createTemplateHeaderUpdateTools(CONSTANTS);
  const input = main.buildTemplateFieldReferenceInput(main.getTemplateMappingConfig(template.id));
  assertEq(tools.collectTemplateFieldReferences(input).some((reference) => reference.field === '是' || reference.target === TOGGLE), false,
    '⑤ 模板【更新】不把开关值当作源字段引用');
  assertEq(captureError(() => tools.assertTemplateFieldReferencesAvailable({ name: template.name, headers: HEADERS }, input)), null,
    '⑤ 勾选开关不会被生成前的失效引用拦截');
  const { NEGATIVE_AMOUNT_CONVERSION_MAPPING_FIELD: _omitted, ...legacyConstants } = CONSTANTS;
  const legacyTools = createTemplateHeaderUpdateTools(legacyConstants);
  assertEq(Boolean(captureError(() => legacyTools.assertTemplateFieldReferencesAvailable({ name: template.name, headers: HEADERS }, input))), true,
    '⑤ 前提：工具不登记该开关时「是」会被当成失效的源字段（须登记进 switchTargetFields）');
}

function listFiles(root) {
  const files = [];
  (function walk(current) {
    for (const item of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) walk(full);
      else files.push(full);
    }
  })(root);
  return files;
}

function verifyBillflowLog(dir, generationResults, template) {
  const storageRoot = path.join(dir, 'log-storage');
  fs.mkdirSync(storageRoot, { recursive: true });
  const { logAutomationNegativeAmountConversions } = loadMainFunctions(['logAutomationNegativeAmountConversions'], {
    statementGenerationHelpers: statementGenerationModule,
    // 与 main.js appendActivityLogEntry 相同：经 logger 的 appendActivityRecord 落盘（路径只用于推导数据目录）
    appendActivityLogEntry: (entry) => appendActivityRecord(path.join(storageRoot, 'app_activity_log.txt'), entry)
  });
  const { on, off } = generationResults.xlsx;
  logAutomationNegativeAmountConversions([off.fileEntry]);
  assertEq(fs.existsSync(path.join(storageRoot, 'logs')), false, '⑥ 没有转换时不记');
  logAutomationNegativeAmountConversions([off.fileEntry, on.fileEntry]);
  const logFiles = listFiles(storageRoot);
  assertEq(logFiles.map((filePath) => path.relative(storageRoot, filePath).split(path.sep).map((part, index) => (
    index === 1 || index === 2 ? part.replace(/\d/g, '#') : part)).join('/')), ['logs/####-##/##-##/info.log'],
  '⑥ Billflow 转换记录写入 logs/<年-月>/<月-日>/info.log');
  const records = fs.readFileSync(logFiles[0], 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assertEq(records.map((record) => [record.level, record.message, record.details]), [[
    'info',
    'Billflow 任务：发生额存在负数，负数发生额已转到对侧并去掉负号',
    ['转换行数：2', `第 2 个明细文件（模板编号 ${template.id}）：2 行`]
  ]], '⑥ 按明细文件记转换行数与模板编号');
  assertTrue(!JSON.stringify(records).includes(ACCOUNT) && !JSON.stringify(records).includes('.xlsx'), '⑥ 日志不写文件名与账号');
}

async function run() {
  console.log('==== 网银账单 · 发生额存在负数 集成验证 ====');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-negative-amount-conversion-'));
  try {
    const database = openDatabase(path.join(dir, 'main.sqlite'));
    const main = createMain(database);
    const template = verifySave(database, main);
    const generationResults = verifyGeneration(dir, database, main, template);
    verifyUnreadableCounterpart(dir, database, main, template);
    verifyDualTemplateBankSide(dir, main, template);
    verifyBundleAndReferences(dir, database, main, template);
    verifyBillflowLog(dir, generationResults, template);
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
