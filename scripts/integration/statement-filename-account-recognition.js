// 网银账单：个性化映射设置「优先识读文件名/sheet名」（v3.2.25）持久化与文件读取集成验证
//   覆盖：真实主库（仓储）+ main.js 中真实的映射校验、生成配置、模板包读写与失效引用函数 + 真实 xlsx / csv 读取 + 真实日志落盘
//   ① 保存：开关存为映射行（勾选 是、未勾 ''），生成配置随之开启；非「是」的值规范为未勾选；不作为导出字段
//   ② 读取：勾选时映射结果的识别依据带文件名与单一 Sheet 的 Sheet 名（多个 Sheet 只记文件名，csv 没有 Sheet 名）；未勾选时不带
//   ③ 模板包：勾选时写 v12，读包保留开关，只支持到 v11 的旧版整包拒绝；未勾选时版本不变
//   ④ 模板【更新】不把开关值当作源字段引用，生成前的失效引用拦截不误报
//   ⑤ 识别日志：真实写入 logs/<年-月>/<月-日>/info.log，含文件名、完整账户号、币种与来源（spec D4）
//   ⑥ 「币种取自账单内容」（v3.2.30）：保存校验（只用于「取清结算系统银行账户信息表」、Currency 须映射到源列）、生成配置不用所选大账号的币种、
//      真实读取时每行币种保留、模板包写 v16 且旧版整包拒绝、模板【更新】不把开关值当作源字段；拆分行或不复用模块映射时
//      弹框 1 的币种用固定值时拒绝生成
//   导入预检 → 自动分配 → 完成选择 → 生成的整条链路由 scripts/integration/statement-channel.js Step2k 覆盖；
//   识别规则由 tests/unit/main-process/big-account-name-recognition.test.js 覆盖。
//
// 用法：node scripts/integration/statement-filename-account-recognition.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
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
const HEADERS = ['交易日期', '账号', '交易类型', '币种', '收入', '支出', '摘要'];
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
const TOGGLE = CONSTANTS.FILE_NAME_ACCOUNT_RECOGNITION_MAPPING_FIELD;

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

const BIG_ACCOUNT_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-filename-account-recognition-storage-'));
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


const { buildBigAccountNameSources, recognizeBigAccountFromNameSources, NAME_SOURCE_LABELS } = require('../../src/main-process/big-account-name-recognition');
const { appendActivityRecord } = require('../../src/backend/logger');

// merchantId：默认「取清结算系统银行账户信息表」（MerchantId 由大账号决定，按名称识别只对这种模板生效）；传源列名即 MerchantId 取自源列
function draftMappings({ recognition = '是', merchantId = '取清结算系统银行账户信息表' } = {}) {
  return [
    { templateField: 'BillDate', mappedField: '交易日期', mappedFields: [] },
    { templateField: 'MerchantId', mappedField: merchantId, mappedFields: [] },
    { templateField: 'Currency', mappedField: '币种', mappedFields: [] },
    { templateField: 'Credit Amount', mappedField: '收入', mappedFields: [] },
    { templateField: 'Debit Amount', mappedField: '支出', mappedFields: [] },
    { templateField: TOGGLE, mappedField: recognition, mappedFields: [] }
  ];
}

const TEMPLATE_BIG_ACCOUNTS = [
  { merchantId: '1234567', currencies: ['USD'] },
  { merchantId: '7654321', currencies: ['USD', 'EUR'] }
];

// 按界面【保存】口径：先经 validateTemplateConfiguration 校验，再写库
function saveTemplate(database, main, name, options = {}) {
  const existing = database.listTemplates().find((item) => item.name === name);
  const template = existing || database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers: HEADERS });
  const validated = main.validateTemplateConfiguration({
    template: database.getTemplate(template.id),
    mappings: draftMappings(options),
    bigAccounts: TEMPLATE_BIG_ACCOUNTS,
    enumValues: ENUM_VALUES
  });
  // 装置里的 expandBigAccountConfigurations 是原样返回，入库用的逐币种行在这里展开
  const bigAccountRows = TEMPLATE_BIG_ACCOUNTS.flatMap((item) => item.currencies.map((currency) => ({ merchantId: item.merchantId, currency })));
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

const DATA_ROWS = [['2026-11-01', '', '交易', '', '100', '', '货款']];

function writeWorkbook(filePath, sheetNames) {
  const workbook = XLSX.utils.book_new();
  sheetNames.forEach((sheetName, index) => {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(index === 0 ? [HEADERS, ...DATA_ROWS] : [['备注']]), sheetName);
  });
  XLSX.writeFile(workbook, filePath);
}

function verifySave(database, main, sourceColumnProbe) {
  const { template, validated } = saveTemplate(database, main, '名称识别模板');
  const stored = () => database.getTemplateMappings(template.id).mappings.find((mapping) => mapping.templateField === TOGGLE);
  const config = generationConfigOf(main, template.id);
  assertEq([stored() && stored().mappedField, config.fileNameAccountRecognitionEnabled], ['是', true],
    '① 勾选：开关存为映射行，生成配置开启');
  assertEq([validated.mappings.filter((mapping) => mapping.templateField === TOGGLE).length, config.exportTargetFields.includes(TOGGLE)],
    [1, false], '① 开关不作为导出字段');
  const { validated: unknownValue } = saveTemplate(database, main, '名称识别模板', { recognition: '随便' });
  assertEq([unknownValue.mappings.find((mapping) => mapping.templateField === TOGGLE).mappedField,
    (stored() || {}).mappedField || '', generationConfigOf(main, template.id).fileNameAccountRecognitionEnabled],
  ['', '', false], '① 非「是」的值规范为未勾选，生成配置关闭');
  // MerchantId 取自源列的模板：勾选可以保存，但不按名称识别（同批进入大账号确认时照常由用户确认，不覆盖已映射的账号）
  saveTemplate(database, main, '名称识别模板', { merchantId: '账号' });
  const sourceColumnConfig = generationConfigOf(main, template.id);
  const sourceColumnRows = main.buildMappedRowsForFile({ config: sourceColumnConfig, inputFilePath: sourceColumnProbe });
  assertEq([(stored() || {}).mappedField, sourceColumnConfig.fileNameAccountRecognitionEnabled,
    Boolean(sourceColumnRows.bigAccountRecognitionBasis && sourceColumnRows.bigAccountRecognitionBasis.nameSources)],
  ['是', false, false], '① MerchantId 取自源列的模板：勾选已保存，但生成配置不开启、识别依据不带名称来源');
  saveTemplate(database, main, '名称识别模板');
  return template;
}

function verifyNameSources(dir, database, main, template) {
  const sourceDir = path.join(dir, 'in');
  fs.mkdirSync(sourceDir, { recursive: true });
  const single = path.join(sourceDir, '1234567_USD.xlsx');
  const sheetNamed = path.join(sourceDir, '11月流水.xlsx');
  const multi = path.join(sourceDir, '12月流水.xlsx');
  const csv = path.join(sourceDir, '7654321-EUR.csv');
  writeWorkbook(single, ['Sheet1']);
  writeWorkbook(sheetNamed, ['7654321 EUR']);
  writeWorkbook(multi, ['7654321 EUR', '说明']);
  fs.writeFileSync(csv, `﻿${[HEADERS, ...DATA_ROWS].map((row) => row.join(',')).join('\n')}\n`, 'utf8');
  const sourcesOf = (filePath) => {
    const rows = main.buildMappedRowsForFile({ config: generationConfigOf(main, template.id), inputFilePath: filePath });
    const basis = rows.bigAccountRecognitionBasis;
    return basis && basis.nameSources ? basis.nameSources.sources.map((source) => [source.kind, source.text]) : null;
  };
  assertEq([sourcesOf(single), sourcesOf(sheetNamed), sourcesOf(multi), sourcesOf(csv)], [
    [['file-name', '1234567_USD']],
    [['file-name', '11月流水'], ['sheet-name', '7654321 EUR']],
    [['file-name', '12月流水']],
    [['file-name', '7654321-EUR']]
  ], '② 勾选：识别依据带文件名；恰好一个 Sheet 且不是默认表名时带 Sheet 名，默认表名、多个 Sheet 与 csv 只带文件名');
  assertEq(Object.isFrozen(main.buildMappedRowsForFile({ config: generationConfigOf(main, template.id), inputFilePath: single })
    .bigAccountRecognitionBasis.nameSources), true, '② 名称来源随识别依据冻结');

  saveTemplate(database, main, '名称识别模板', { recognition: '' });
  assertEq([sourcesOf(single), sourcesOf(sheetNamed)], [null, null], '② 未勾选：识别依据不带文件名 / Sheet 名');
  saveTemplate(database, main, '名称识别模板');
}

// 真实的内容识别依据（表头上方的识别窗口）：名称来源带上内容经账户映射换出的全部账号；二进制 xls 里没有原文的 16 位
//   数字给识别窗口打标记（按名称识别时据此回到人工确认）
function verifyContentBasis(dir, database, template) {
  const { matchMerchantIds } = require('../../src/main-process/big-account-recognition');
  const basisFns = loadMainFunctions(
    ['buildBigAccountRecognitionBasis', 'finalizeBigAccountRecognitionBasis', 'identifyAccountBlocks', 'isHeaderOnlyDetailRows'],
    // 表头行号由正式映射提供（matchedHeaderRowNumbers），不走按原值另找表头
    { normalizeCell, matchMerchantIds, findHeaderRowNumbersInRawRows: () => [],
      isZeroOrBlankAmount: require('../../src/backend/file-service/normalizers').isZeroOrBlankAmount }
  );
  const main = createMain(database, {
    buildBigAccountRecognitionBasis: basisFns.buildBigAccountRecognitionBasis,
    finalizeBigAccountRecognitionBasis: basisFns.finalizeBigAccountRecognitionBasis,
    buildBigAccountNameSources
  });
  database.saveAccountMappings({ templateId: template.id }, [
    { bankAccountId: 'RAW001', clearingAccountId: '7654321' },
    { bankAccountId: 'RAW002', clearingAccountId: '1234567' }
  ]);
  const contentDir = path.join(dir, 'content');
  fs.mkdirSync(contentDir, { recursive: true });
  const write = (filePath, aboveHeader, bookType) => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([...aboveHeader, HEADERS, ...DATA_ROWS]), 'Sheet1');
    XLSX.writeFile(workbook, filePath, { bookType });
  };
  const basisOf = (filePath) => main.buildMappedRowsForFile({ config: generationConfigOf(main, template.id), inputFilePath: filePath })
    .bigAccountRecognitionBasis;
  const bridged = path.join(contentDir, '1234567_USD.xlsx');
  write(bridged, [['账号', 'RAW002', '对方账号', 'RAW001']], 'xlsx');
  const bridgedBasis = basisOf(bridged);
  assertEq([bridgedBasis.headerWindows.length, bridgedBasis.nameSources.content.cells, bridgedBasis.nameSources.content.unverifiable,
    bridgedBasis.nameSources.accountMappings.map((mapping) => [mapping.bankId, mapping.clearingAccountId]).sort()],
  [1, ['账号', 'RAW002', '对方账号', 'RAW001'], false, [['RAW001', '7654321'], ['RAW002', '1234567']]],
  '⑤ 首个表头之前的内容与账户映射记入名称来源（核对内容与名称是否一致用）');
  const recognize = (basis) => recognizeBigAccountFromNameSources({
    nameSources: basis.nameSources,
    maintainedBigAccounts: [{ merchantId: '1234567', currencies: ['USD'] }, { merchantId: '7654321', currencies: ['USD', 'EUR'] }],
    currencyCodes: ['USD', 'EUR'],
    content: { knownMerchantIds: ['1234567', '7654321'] }
  });
  assertEq(recognize(bridgedBasis), { status: 'conflict', reason: 'content-other-account', source: 'file-name' },
    '⑤ 内容里有映射到另一个账号的网银账单账户号：与名称冲突');
  const longNumber = path.join(contentDir, '1234567_USD.xls');
  write(longNumber, [['账号', 4888888888888880]], 'biff8');
  const safeNumber = path.join(contentDir, '7654321_EUR.xls');
  write(safeNumber, [['批次', 488888888888888]], 'biff8');
  assertEq([basisOf(longNumber).headerWindows.map((window) => window.longNumberWithoutSourceText === true),
    basisOf(safeNumber).headerWindows.map((window) => window.longNumberWithoutSourceText === true)], [[true], [false]],
  '⑤ 二进制 xls 表头上方没有原文的 16 位数字给识别窗口打标记，15 位的不打');
  assertEq([basisOf(longNumber).nameSources.content.unverifiable, recognize(basisOf(longNumber)).status,
    basisOf(safeNumber).nameSources.content.unverifiable, recognize(basisOf(safeNumber))],
  [true, 'conflict', false, { status: 'ok', merchantId: '7654321', currency: 'EUR', source: 'file-name' }],
  '⑤ 表头之前有没有原文的 16 位数字时按无法核对处理，不按名称识别；15 位的照常识别');
  // Sheet 名按文件的真实格式采用：真实 xlsx 的表名可用；内容是二进制 xls / ODS 而扩展名写成 .xlsx 的不看 Sheet 名
  const sheetSourceOf = (filePath) => basisOf(filePath).nameSources.sources.filter((source) => source.kind === 'sheet-name').map((source) => source.text);
  const writeSheetNamed = (filePath, bookType) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([HEADERS, ...DATA_ROWS]), '7654321 EUR');
    XLSX.writeFile(workbook, filePath, { bookType });
  };
  const realXlsx = path.join(contentDir, 'real', '流水.xlsx');
  const biffAsXlsx = path.join(contentDir, 'biff', '流水.xlsx');
  const odsAsXlsx = path.join(contentDir, 'ods', '流水.xlsx');
  writeSheetNamed(realXlsx, 'xlsx');
  writeSheetNamed(biffAsXlsx, 'biff8');
  writeSheetNamed(odsAsXlsx, 'ods');
  assertEq([sheetSourceOf(realXlsx), sheetSourceOf(biffAsXlsx), sheetSourceOf(odsAsXlsx)], [['7654321 EUR'], [], []],
    '⑤ Sheet 名只在文件内容确实是 OOXML 工作簿时采用，扩展名写成 .xlsx 的二进制 xls / ODS 不采用');
  // 远离表头的内容（表头在第 13 行，另一个账号写在第 1 行）
  const farAbove = path.join(contentDir, 'far', '1234567_USD.xlsx');
  fs.mkdirSync(path.dirname(farAbove), { recursive: true });
  write(farAbove, [['账号', '7654321'], ...Array.from({ length: 11 }, (_unused, index) => [`说明 ${index}`])], 'xlsx');
  assertEq(recognize(basisOf(farAbove)), { status: 'conflict', reason: 'content-other-account', source: 'file-name' },
    '⑤ 另一个已维护账号写在远离表头的第 1 行：仍与名称冲突');
  database.saveAccountMappings({ templateId: template.id }, []);
}

function verifyBundleAndReferences(dir, database, main, template) {
  const entry = database.listTemplateBundleEntries().find((item) => item.name === template.name);
  assertEq([
    main.resolveTemplateBundleVersion([{ mappings: [] }]),
    main.resolveTemplateBundleVersion([{ mappings: [{ templateField: TOGGLE, mappedField: '' }] }]),
    main.resolveTemplateBundleVersion([{ mappings: [{ templateField: TOGGLE, mappedField: '是' }] }]),
    main.resolveTemplateBundleVersion([entry]),
    CONSTANTS.SUPPORTED_BUNDLE_VERSION
  ], [CONSTANTS.BASE_BUNDLE_VERSION, CONSTANTS.BASE_BUNDLE_VERSION, 12, 12, 20], '③ 勾选时写 v12，未勾选时版本不变（v3.2.38 起可读到 v20）');
  const bundlePath = path.join(dir, 'bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify({ bundleVersion: main.resolveTemplateBundleVersion([entry]), channels: [], templates: [entry] }), 'utf8');
  const readEntry = main.readTemplateBundleFile(bundlePath).templates[0];
  assertEq(readEntry.mappings.find((mapping) => mapping.templateField === TOGGLE).mappedField, '是', '③ 读包保留开关');
  // 只支持到 v11 的旧版（v3.2.24）：整包按版本拒绝，不会把开关行当成导出字段读入
  const legacyReader = createMain(database, { SUPPORTED_BUNDLE_VERSION: 11 });
  const rejected = captureError(() => legacyReader.readTemplateBundleFile(bundlePath));
  assertEq([Boolean(rejected), /请升级应用后再导入/.test(String(rejected && rejected.message))], [true, true],
    '③ 只支持到 v11 的旧版整包拒绝并提示升级');

  const tools = createTemplateHeaderUpdateTools(CONSTANTS);
  const input = main.buildTemplateFieldReferenceInput(main.getTemplateMappingConfig(template.id));
  assertEq(tools.collectTemplateFieldReferences(input).some((reference) => reference.field === '是' || reference.target === TOGGLE), false,
    '④ 模板【更新】不把开关值当作源字段引用');
  assertEq(captureError(() => tools.assertTemplateFieldReferencesAvailable({ name: template.name, headers: HEADERS }, input)), null,
    '④ 勾选开关不会被生成前的失效引用拦截');
  // 不认识该开关的工具（如旧版常量表）会把「是」当成失效引用：正是模板包升到 v12 的原因
  const { FILE_NAME_ACCOUNT_RECOGNITION_MAPPING_FIELD: _omitted, ...legacyConstants } = CONSTANTS;
  const legacyTools = createTemplateHeaderUpdateTools(legacyConstants);
  assertEq(Boolean(captureError(() => legacyTools.assertTemplateFieldReferencesAvailable({ name: template.name, headers: HEADERS }, input))), true,
    '④ 前提：不登记该开关时「是」会被当成失效的源字段');
}

function verifyRecognitionLog(dir) {
  const storageRoot = path.join(dir, 'log-storage');
  fs.mkdirSync(storageRoot, { recursive: true });
  const { logRecognizedBigAccountAssignments } = loadMainFunctions(['logRecognizedBigAccountAssignments', 'isFilenameMappingMode'], {
    FILENAME_MAPPING_TEMPLATE_ID: CONSTANTS.FILENAME_MAPPING_TEMPLATE_ID,
    BIG_ACCOUNT_NAME_SOURCE_LABELS: NAME_SOURCE_LABELS,
    normalizeCell,
    // 与 main.js appendActivityLogEntry 相同：经 logger 的 appendActivityRecord 落盘（路径只用于推导数据目录）
    appendActivityLogEntry: (entry) => appendActivityRecord(path.join(storageRoot, 'app_activity_log.txt'), entry)
  });
  const sources = buildBigAccountNameSources({ filePath: path.join(dir, 'in', '1234567_USD.xlsx'), sheetNames: ['Sheet1'] });
  logRecognizedBigAccountAssignments({
    templateId: 7,
    template: { name: '名称识别模板' },
    recognizedAssignments: [
      { rowIndex: 0, merchantId: '1234567', currency: 'USD', source: sources.sources[0].kind, fileName: '1234567_USD.xlsx' },
      { rowIndex: 1, merchantId: '7654321', currency: 'EUR', source: 'sheet-name', fileName: '11月流水.xlsx' }
    ]
  });
  const logFiles = [];
  (function walk(current) {
    for (const item of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) walk(full);
      else logFiles.push(full);
    }
  })(storageRoot);
  assertEq(logFiles.map((filePath) => path.relative(storageRoot, filePath).split(path.sep).map((part, index) => (
    index === 1 || index === 2 ? part.replace(/\d/g, '#') : part)).join('/')), ['logs/####-##/##-##/info.log'],
  '⑤ 识别记录写入 logs/<年-月>/<月-日>/info.log，不写旧的 app_activity_log.txt');
  const records = fs.readFileSync(logFiles[0], 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assertEq(records.map((record) => [record.level, record.message, record.details]), [[
    'info',
    '按文件名 / Sheet 名识别大账号，未弹出确认页',
    [
      '模板名：名称识别模板',
      '文件名：1234567_USD.xlsx；账户号：1234567；币种：USD；来源：文件名',
      '文件名：11月流水.xlsx；账户号：7654321；币种：EUR；来源：Sheet 名'
    ]
  ]], '⑤ 日志逐文件记录文件名、完整账户号、币种与来源');
}

const ROW_CURRENCY_TOGGLE = CONSTANTS.ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD;

function verifyRowCurrencyFromContent(dir, database, main) {
  const name = '币种取自账单模板';
  const existing = () => database.listTemplates().find((item) => item.name === name);
  const template = existing() || database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers: HEADERS });
  const save = (overrides = {}) => {
    const mappings = draftMappings().map((mapping) => (Object.hasOwn(overrides, mapping.templateField)
      ? { ...mapping, mappedField: overrides[mapping.templateField] } : mapping))
      .concat([{ templateField: ROW_CURRENCY_TOGGLE, mappedField: overrides[ROW_CURRENCY_TOGGLE] ?? '是', mappedFields: [] }]);
    const validated = main.validateTemplateConfiguration({
      template: database.getTemplate(template.id), mappings, bigAccounts: TEMPLATE_BIG_ACCOUNTS, enumValues: ENUM_VALUES
    });
    const bigAccountRows = TEMPLATE_BIG_ACCOUNTS.flatMap((item) => item.currencies.map((currency) => ({ merchantId: item.merchantId, currency })));
    database.saveMappings(template.id, validated.mappings, bigAccountRows, [], 'auto', null, {});
    return validated;
  };
  const stored = (field = ROW_CURRENCY_TOGGLE) => (database.getTemplateMappings(template.id).mappings.find((mapping) => mapping.templateField === field) || {}).mappedField;
  for (const [label, overrides] of [
    ['MerchantId 取自源列', { MerchantId: '账号' }],
    ['Currency 为固定值', { Currency: `${FIXED_FIELD_VALUE_PREFIX}USD` }]
  ]) {
    const rejected = captureError(() => save(overrides));
    assertEq([rejected && rejected.code, stored()], ['ROW_CURRENCY_FROM_CONTENT_INVALID', undefined], `⑥ 保存校验：${label}时不能勾选，未写库`);
  }
  save();
  const config = main.getTemplateMappingConfig(template.id);
  const selectedConfig = main.buildStatementGenerationConfig({
    template: config.template,
    mappings: config.exportMappings,
    orderedTargetFields: ORDERED_FIELDS,
    selectedBigAccount: { merchantId: '7654321', currency: 'USD' },
    allowManagedMerchantWithoutSelection: true
  });
  assertEq([stored(), selectedConfig.rowCurrencyFromContent, selectedConfig.selectedCurrency, selectedConfig.exportTargetFields.includes(ROW_CURRENCY_TOGGLE)],
    ['是', true, '', false], '⑥ 勾选：开关存为映射行；生成配置不用所选大账号的币种；开关不作为导出字段');
  const sourceFile = path.join(dir, 'row-currency', 'A123.xlsx');
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    HEADERS,
    ['2026-11-01', '', '交易', 'USD', '100', '', '货款'],
    ['2026-11-02', '', '交易', '欧元', '', '5', '手续费']
  ]), 'Sheet1');
  XLSX.writeFile(workbook, sourceFile);
  const rows = main.buildMappedRowsForFile({ config: selectedConfig, inputFilePath: sourceFile });
  const at = (field) => rows[0].indexOf(field);
  assertEq(rows.slice(1).map((row) => [row[at('MerchantId')], row[at('Currency')]]), [['7654321', 'USD'], ['7654321', 'EUR']],
    '⑥ 真实读取：MerchantId 为所选大账号，Currency 保留每行的币种（经币种映射表规范）');
  // 用户决定（2026-12-15）⚠️ 资金口径：只认币种代码与币种映射表里的精确名称，「人民币（离岸）」不再模糊认成 CNY，按原文输出；
  //   小写 usd 这类写法转成映射表的大写代码，不拦
  const fuzzyFile = path.join(dir, 'row-currency', 'fuzzy', 'A123.xlsx');
  fs.mkdirSync(path.dirname(fuzzyFile), { recursive: true });
  const fuzzyWorkbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(fuzzyWorkbook, XLSX.utils.aoa_to_sheet([
    HEADERS,
    ['2026-11-01', '', '交易', '人民币（离岸）', '100', '', '货款'],
    ['2026-11-02', '', '交易', '离岸人民币', '', '5', '手续费'],
    ['2026-11-03', '', '交易', 'usd', '7', '', '货款']
  ]), 'Sheet1');
  XLSX.writeFile(fuzzyWorkbook, fuzzyFile);
  const fuzzyRows = main.buildMappedRowsForFile({ config: selectedConfig, inputFilePath: fuzzyFile });
  assertEq(fuzzyRows.slice(1).map((row) => row[at('Currency')]), ['人民币（离岸）', 'CNH', 'USD'],
    '⑥ 真实读取：币种名称只认精确匹配，模糊命中按原文输出（交给生成前核对拦下）；小写 usd 转成 USD');
  assertEq(stored('Currency'), '币种', '⑥ 勾选：「取清结算系统银行账户信息表」模板的 Currency 映射照常保存');
  // Codex 审查第 3 轮 P1：拆分行（不经过映射关系管理的保存校验，模板包也可带入）的币种用固定值时，生成配置构建即拒绝
  database.saveBillSplitRowCount(template.id, 1);
  database.saveBillSplitRow(template.id, {
    seqNo: 1, currencySourceField: `${FIXED_FIELD_VALUE_PREFIX}USD`, creditSourceField: '收入', debitSourceField: '支出', amountSourceField: '',
    rowStatus: 'completed', mergedGroupSeq: null, isFeeBill: false
  });
  const splitMappings = config.exportMappings.concat([
    { templateField: CONSTANTS.BILL_SPLIT_MERGE_MAPPING_FIELD, mappedField: CONSTANTS.BILL_SPLIT_MERGE_ENABLED_OPTION, mappedFields: [] }
  ]);
  const fixedSplitError = captureError(() => main.buildStatementGenerationConfig({
    template: config.template, mappings: splitMappings, orderedTargetFields: ORDERED_FIELDS, allowManagedMerchantWithoutSelection: true
  }));
  assertEq([fixedSplitError && fixedSplitError.code, /拆分\/合并账单第 1 行的币种使用了固定值/.test(fixedSplitError && fixedSplitError.message)],
    ['ROW_CURRENCY_FROM_CONTENT_INVALID', true], '⑥ 拆分行的币种为固定值：生成配置构建时拒绝');
  database.saveBillSplitRow(template.id, {
    seqNo: 1, currencySourceField: '币种', creditSourceField: '收入', debitSourceField: '支出', amountSourceField: '',
    rowStatus: 'completed', mergedGroupSeq: null, isFeeBill: false
  });
  const splitFromContentError = captureError(() => main.buildStatementGenerationConfig({
    template: config.template, mappings: splitMappings, orderedTargetFields: ORDERED_FIELDS, allowManagedMerchantWithoutSelection: true
  }));
  assertEq(splitFromContentError, null, '⑥ 拆分行的币种取自源列：照常构建');
  // release/v3.2.30 Codex 审查第 5 轮 F2：不复用模块字段的映射关系时，弹框 1 的 Currency 是拆分行读不到币种时的底稿；
  //   界面不允许配置，模板包导入可带入（与导入同样直接写库），用固定值时生成配置构建即拒绝
  database.saveBillSplitMappings(template.id, [{ templateField: 'Currency', mappedField: `${FIXED_FIELD_VALUE_PREFIX}EUR`, mappedFields: [], rowIndex: 0 }]);
  const noReuseMappings = splitMappings.concat([{ templateField: CONSTANTS.REUSE_MODULE_MAPPING_FIELD, mappedField: '否', mappedFields: [] }]);
  const fixedLookupError = captureError(() => main.buildStatementGenerationConfig({
    template: config.template, mappings: noReuseMappings, orderedTargetFields: ORDERED_FIELDS, allowManagedMerchantWithoutSelection: true
  }));
  assertEq([fixedLookupError && fixedLookupError.code, /字段映射（不复用模块字段的映射关系）里的币种使用了固定值/.test(fixedLookupError && fixedLookupError.message)],
    ['ROW_CURRENCY_FROM_CONTENT_INVALID', true], '⑥ 不复用模块映射、弹框 1 的 Currency 为固定值（模板包带入）：生成配置构建时拒绝');
  const reuseLookupError = captureError(() => main.buildStatementGenerationConfig({
    template: config.template, mappings: splitMappings, orderedTargetFields: ORDERED_FIELDS, allowManagedMerchantWithoutSelection: true
  }));
  assertEq(reuseLookupError, null, '⑥ 复用模块映射时弹框 1 不参与生成：同一份拆分映射照常构建');
  database.saveBillSplitMappings(template.id, []);
  database.saveBillSplitRowCount(template.id, 0);
  // Codex 审查第 1 轮 P1：映射关系管理打开时读回的配置同样保留 Currency，原样再保存通过
  const currencyOf = (mappings) => (mappings.find((mapping) => mapping.templateField === 'Currency') || {}).mappedField;
  let resaved = null;
  const resaveError = captureError(() => {
    resaved = main.validateTemplateConfiguration({
      template: database.getTemplate(template.id), mappings: config.mappings, bigAccounts: TEMPLATE_BIG_ACCOUNTS, enumValues: ENUM_VALUES
    });
  });
  assertEq([currencyOf(config.mappings), resaveError && resaveError.code, resaved && currencyOf(resaved.mappings)], ['币种', undefined, '币种'],
    '⑥ 读回：勾选时 Currency 映射照常显示，原样再保存通过并保留');
  saveTemplate(database, main, name, { recognition: '是' });
  assertEq(stored('Currency'), '', '⑥ 未勾选：「取清结算系统银行账户信息表」模板的 Currency 仍由大账号决定，不保存映射（原口径）');
  const legacyConfig = main.getTemplateMappingConfig(template.id);
  const legacySelected = main.buildStatementGenerationConfig({
    template: legacyConfig.template, mappings: legacyConfig.exportMappings, orderedTargetFields: ORDERED_FIELDS,
    selectedBigAccount: { merchantId: '7654321', currency: 'USD' }, allowManagedMerchantWithoutSelection: true
  });
  assertEq([legacySelected.rowCurrencyFromContent, legacySelected.selectedCurrency], [undefined, 'USD'], '⑥ 未勾选：仍按所选大账号的币种');
  save();

  const entry = database.listTemplateBundleEntries().find((item) => item.name === name);
  assertEq([
    main.resolveTemplateBundleVersion([{ mappings: [{ templateField: ROW_CURRENCY_TOGGLE, mappedField: '' }] }]),
    main.resolveTemplateBundleVersion([entry]),
    CONSTANTS.ROW_CURRENCY_FROM_CONTENT_BUNDLE_VERSION,
    CONSTANTS.SUPPORTED_BUNDLE_VERSION
  ], [CONSTANTS.BASE_BUNDLE_VERSION, 16, 16, 20], '⑥ 模板包：勾选时写 v16，未勾选时版本不变');
  const bundlePath = path.join(dir, 'row-currency-bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify({ bundleVersion: main.resolveTemplateBundleVersion([entry]), channels: [], templates: [entry] }), 'utf8');
  assertEq(main.readTemplateBundleFile(bundlePath).templates[0].mappings.find((mapping) => mapping.templateField === ROW_CURRENCY_TOGGLE).mappedField,
    '是', '⑥ 读包保留开关');
  // 导入模板包与 importTemplateBundle 同一步骤：包内映射先归一化（normalizeMappingRows）再按保存规则校验
  const bundleEntry = main.readTemplateBundleFile(bundlePath).templates[0];
  let imported = null;
  const importError = captureError(() => {
    const draftTemplate = database.getTemplate(template.id);
    imported = main.validateTemplateConfiguration({
      template: draftTemplate,
      mappings: main.normalizeMappingRows({ template: draftTemplate, mappings: bundleEntry.mappings, enumValues: ENUM_VALUES }),
      enumValues: ENUM_VALUES,
      bigAccounts: bundleEntry.bigAccounts
    });
  });
  assertEq([importError && importError.code, imported && currencyOf(imported.mappings),
    imported && (imported.mappings.find((mapping) => mapping.templateField === ROW_CURRENCY_TOGGLE) || {}).mappedField],
  [undefined, '币种', '是'], '⑥ 导入 v16 模板包：归一化后校验通过，Currency 映射与开关保留（Codex 审查第 1 轮 P1）');
  const rejected = captureError(() => createMain(database, { SUPPORTED_BUNDLE_VERSION: 15 }).readTemplateBundleFile(bundlePath));
  assertEq(/请升级应用后再导入/.test(String(rejected && rejected.message)), true, '⑥ 只支持到 v15 的旧版整包拒绝并提示升级');
  const tools = createTemplateHeaderUpdateTools(CONSTANTS);
  const input = main.buildTemplateFieldReferenceInput(main.getTemplateMappingConfig(template.id));
  assertEq(captureError(() => tools.assertTemplateFieldReferencesAvailable({ name, headers: HEADERS }, input)), null,
    '⑥ 模板【更新】与生成前的失效引用拦截不把开关值当作源字段');
}

async function run() {
  console.log('==== 网银账单 · 优先识读文件名/sheet名 集成验证 ====');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-filename-account-recognition-'));
  try {
    const database = openDatabase(path.join(dir, 'main.sqlite'));
    const main = createMain(database, {
      // 真实读取：识别依据由本功能的名称来源构成（内容识别依据另由 statement-channel.js Step2k 走真实实现）
      finalizeBigAccountRecognitionBasis: () => Object.freeze({ version: 1, headerWindows: Object.freeze([]), bridgeClearingIdsByBlock: Object.freeze([]) }),
      buildBigAccountNameSources
    });
    const sourceColumnProbe = path.join(dir, '1234567_USD.xlsx');
    writeWorkbook(sourceColumnProbe, ['Sheet1']);
    const template = verifySave(database, main, sourceColumnProbe);
    verifyNameSources(dir, database, main, template);
    verifyContentBasis(dir, database, template);
    verifyBundleAndReferences(dir, database, main, template);
    verifyRecognitionLog(dir);
    verifyRowCurrencyFromContent(dir, database, main);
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
