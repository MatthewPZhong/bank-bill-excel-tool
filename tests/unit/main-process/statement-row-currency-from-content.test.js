'use strict';

// 个性化映射设置「币种取自账单内容」在主进程的接线（spec changes/v3.2.31/feat/statement-filename-account-row-currency/spec.md）：
//   保存校验、条目标记、确认页只选账号、生成前逐行核对币种。名称识别与顺序证据见 big-account-name-recognition.test.js、
//   statement-big-account-name-evidence.test.js；分配只写 MerchantId 见 statement-big-account-maintenance.test.js。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');
const { normalizeMaintainedBigAccounts } = require('../../../src/main-process/big-account-recognition');
const { parseNumericValue } = require('../../../src/backend/file-service/normalizers');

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

// templates：{ [id]: { template: { id, channelId }, mappings, bigAccounts } }，同 channelId 的模板属于同一渠道；
//   accountValuesByTemplate：readTemplateAccountValuesForLog 的替身（相关模板的已知账号，含账户映射的原账号）
const maskAccountsIgnoringSpacesForLog = loadFunction('maskAccountsIgnoringSpacesForLog', {
  maskAccountLikeTextForLog: loadFunction('maskAccountLikeTextForLog')
});
const createRowCurrencyNotMaintainedError = loadFunction('createRowCurrencyNotMaintainedError', {
  FileValidationError, normalizeCell, ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD: FIELD, maskAccountsIgnoringSpacesForLog
});

function loadRowCurrencyCheck({ templates, accountValuesByTemplate = {}, reads = null }) {
  const database = {
    getTemplateMappings: (templateId) => {
      if (reads) reads.push(templateId);
      return templates[templateId] || null;
    },
    listStatementChannelTemplates: (channelId) => Object.values(templates)
      .filter((item) => Number(item.template.channelId || 0) === Number(channelId))
      .map((item) => item.template)
  };
  return loadFunction('assertRowCurrenciesFromContent', {
    path,
    normalizeCell,
    parseNumericValue,
    FileValidationError,
    database,
    ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD: FIELD,
    isFilenameMappingMode: (templateId) => templateId === -1,
    isRowCurrencyFromContentEnabled: isEnabled,
    buildCompatibleBigAccounts: ({ bigAccounts }) => bigAccounts || [],
    mergeBigAccountConfigurationsInto: loadFunction('mergeBigAccountConfigurationsInto', { normalizeCell }),
    readTemplateAccountValuesForLog: (template) => accountValuesByTemplate[template.id] || [],
    createRowCurrencyNotMaintainedError
  });
}

const enabledMappings = [{ templateField: FIELD, mappedField: '是' }];

function detailEntry(filePath, rows, extra = {}) {
  const detailRows = [['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'], ...rows];
  detailRows.rowMetas = rows.map((_row, index) => ({ sourceRowNumber: index + 5 }));
  return { filePath, detailRows, matchedTemplateId: 7, ...extra };
}

test('币种取自账单内容：生成前逐行核对币种在所分配账号维护的币种里（渠道范围、不分大小写），不进明细的行不核对', () => {
  const check = loadRowCurrencyCheck({
    templates: {
      7: {
        template: { id: 7, channelId: 3 },
        mappings: enabledMappings,
        bigAccounts: [{ merchantId: 'A456', currencies: ['USD', 'EUR'] }, { merchantId: 'B456', currencies: ['USD'] }]
      },
      // 同渠道的另一个子模板
      9: { template: { id: 9, channelId: 3 }, mappings: [], bigAccounts: [{ merchantId: 'A456', currencies: ['JPY'] }] },
      // 未勾选开关的模板
      8: { template: { id: 8 }, mappings: [], bigAccounts: [] }
    }
  });
  const config = { template: { id: 99 }, rowCurrencyFromContent: false };
  assert.doesNotThrow(() => check({ config, fileEntries: [detailEntry('/in/A123.xlsx', [
    ['2026-12-01', 'A456', 'USD', '1', ''],
    ['2026-12-01', 'A456', 'eur', '', '2'],
    // 渠道内其他子模板为该账号维护的币种同样算维护
    ['2026-12-01', 'A456', 'JPY', '3', ''],
    // 收入、支出都为空或 0 的行不进明细，不核对
    ['2026-12-01', 'A456', 'GBP', '0', '']
  ], { rowCurrencyFromContent: true })] }));

  assert.throws(() => check({ config, fileEntries: [
    detailEntry('/in/B123.xlsx', [
      ['2026-12-01', 'B456', 'USD', '1', ''],
      ['2026-12-01', 'B456', 'EUR', '', '2'],
      ['2026-12-01', 'B456', '', '', '3']
    ], { rowCurrencyFromContent: true }),
    // 没有标记的条目（另一个模板的文件）不核对
    detailEntry('/in/other.xlsx', [['2026-12-01', 'C456', 'XXX', '1', '']], { matchedTemplateId: 8 })
  ] }), (error) => {
    assert.equal(error.code, 'ROW_CURRENCY_NOT_MAINTAINED');
    assert.match(error.message, /有 2 行没有分配大账号，或币种为空、不在所分配大账号维护的币种里/);
    assert.deepEqual(error.detailLines, [
      '文件「B123.xlsx」大账号「B456」币种「EUR」未维护：第 6 行',
      '文件「B123.xlsx」大账号「B456」币种为空：第 7 行'
    ]);
    // 落盘的明细与摘要按已知账号脱敏
    assert.deepEqual(error.logMaskValues, ['B456']);
    assert.equal(error.persistedDetailLines.some((line) => line.includes('B456')), false);
    return true;
  });
});

test('币种取自账单内容：指定模板导入、只有一个候选大账号直接生成的条目按组配置核对', () => {
  const check = loadRowCurrencyCheck({
    templates: { 7: { template: { id: 7 }, mappings: enabledMappings, bigAccounts: [{ merchantId: 'A456', currencies: ['USD'] }] } }
  });
  const entry = detailEntry('/in/A123.xlsx', [['2026-12-01', 'A456', 'EUR', '1', '']], { matchedTemplateId: null });
  assert.throws(() => check({ config: { template: { id: 7 }, rowCurrencyFromContent: true }, fileEntries: [entry] }),
    (error) => error.code === 'ROW_CURRENCY_NOT_MAINTAINED');
  // 组配置未勾选时不核对
  assert.doesNotThrow(() => check({ config: { template: { id: 7 } }, fileEntries: [entry] }));
});

test('币种取自账单内容：未维护的账号（不在渠道范围）同样拦下，超过 10 行时只列前 10 行并写总行数', () => {
  const check = loadRowCurrencyCheck({
    templates: { 7: { template: { id: 7 }, mappings: enabledMappings, bigAccounts: [{ merchantId: 'A456', currencies: ['USD'] }] } }
  });
  const rows = Array.from({ length: 12 }, () => ['2026-12-01', 'Z999', 'USD', '1', '']);
  assert.throws(() => check({ config: { template: { id: 1 } }, fileEntries: [detailEntry('/in/A123.xlsx', rows, { rowCurrencyFromContent: true })] }),
    (error) => {
      assert.deepEqual(error.detailLines, ['文件「A123.xlsx」大账号「Z999」币种「USD」未维护：第 5、6、7、8、9、10、11、12、13、14 等 12 行']);
      return true;
    });
});

// Codex 审查第 1 轮：没有分配大账号的交易、会话里不带标记的条目、文件名里的原账号、按渠道只读一次
test('币种取自账单内容：有交易却没有分配大账号的行拦下，列出文件与行号', () => {
  const check = loadRowCurrencyCheck({
    templates: { 7: { template: { id: 7 }, mappings: enabledMappings, bigAccounts: [{ merchantId: 'A456', currencies: ['USD'] }] } }
  });
  assert.throws(() => check({ config: { template: { id: 7 }, rowCurrencyFromContent: true }, fileEntries: [
    detailEntry('/in/A123.xlsx', [
      ['2026-12-01', '', 'EUR', '1', ''],
      ['2026-12-01', '', 'USD', '', '2'],
      ['2026-12-01', '', '', '0', '']
    ], { rowCurrencyFromContent: true })
  ] }), (error) => {
    assert.equal(error.code, 'ROW_CURRENCY_NOT_MAINTAINED');
    assert.deepEqual(error.detailLines, ['文件「A123.xlsx」没有分配大账号：第 5、6 行']);
    return true;
  });
});

test('币种取自账单内容：不带标记的条目按自己的模板判断，与条目顺序无关', () => {
  const templates = {
    7: { template: { id: 7, channelId: 3 }, mappings: enabledMappings, bigAccounts: [{ merchantId: 'A456', currencies: ['USD'] }] },
    8: { template: { id: 8, channelId: 3 }, mappings: enabledMappings, bigAccounts: [{ merchantId: 'B456', currencies: ['USD'] }] }
  };
  const check = loadRowCurrencyCheck({ templates });
  const entryA = detailEntry('/in/A123.xlsx', [['2026-12-01', 'A456', 'USD', '1', '']], { matchedTemplateId: 7 });
  const entryB = detailEntry('/in/B123.xlsx', [['2026-12-01', 'B456', 'EUR', '1', '']], { matchedTemplateId: 8 });
  for (const [config, fileEntries] of [
    [{ template: { id: 7 }, rowCurrencyFromContent: true }, [entryA, entryB]],
    [{ template: { id: 8 }, rowCurrencyFromContent: true }, [entryB, entryA]]
  ]) {
    assert.throws(() => check({ config, fileEntries }), (error) => {
      assert.deepEqual(error.detailLines, ['文件「B123.xlsx」大账号「B456」币种「EUR」未维护：第 5 行']);
      return true;
    });
  }
});

test('币种取自账单内容：落盘明细按相关模板的已知账号脱敏（含文件名里的原账号）；同一渠道的配置只读一次', () => {
  const reads = [];
  const templates = { 3: { template: { id: 3, channelId: 5 }, mappings: [], bigAccounts: [] } };
  for (let id = 10; id < 20; id += 1) {
    templates[id] = { template: { id, channelId: 5 }, mappings: enabledMappings, bigAccounts: [{ merchantId: `M${id}`, currencies: ['USD'] }] };
  }
  const check = loadRowCurrencyCheck({ templates, reads, accountValuesByTemplate: { 10: ['A123', 'M10'] } });
  const fileEntries = Object.keys(templates).filter((id) => Number(id) >= 10).map((id) => (
    detailEntry(`/in/A123-${id}.xlsx`, [['2026-12-01', `M${id}`, Number(id) === 10 ? 'EUR' : 'USD', '1', '']], { matchedTemplateId: Number(id) })
  ));
  assert.throws(() => check({ config: { template: { id: 3 } }, fileEntries }), (error) => {
    assert.deepEqual(error.detailLines, ['文件「A123-10.xlsx」大账号「M10」币种「EUR」未维护：第 5 行']);
    assert.equal(error.persistedDetailLines.some((line) => line.includes('A123') || line.includes('M10')), false);
    return true;
  });
  // 每个模板的配置在本次核对内只读一次（不随子模板数平方增长）
  assert.equal(reads.length, new Set(reads).size);
});

// Codex 审查第 2 轮：落盘明细忽略空格遮盖已知账号；按记下的明细重新生成时没有文件名；多组的问题汇总；补录前先核对
test('币种取自账单内容：落盘明细不论空格写在哪里都遮盖已知账号', () => {
  const error = createRowCurrencyNotMaintainedError(
    [{ fileName: 'NGN wallet2.xlsx', merchantId: 'M001', currency: 'EUR', rowNumbers: [3] }],
    ['NGN wallet 2', 'M001']
  );
  assert.deepEqual(error.detailLines, ['文件「NGN wallet2.xlsx」大账号「M001」币种「EUR」未维护：第 3 行']);
  assert.equal(/wallet|M001/.test(error.persistedDetailLines.join('')), false);
});

test('币种取自账单内容：明细按账单原文列出币种，只在比较时不分大小写，落盘脱敏认得出写进币种列的已知账号（Codex 审查第 3 轮 P2）', () => {
  const check = loadRowCurrencyCheck({
    templates: { 7: { template: { id: 7 }, mappings: enabledMappings, bigAccounts: [{ merchantId: 'A456', currencies: ['USD'] }] } },
    accountValuesByTemplate: { 7: ['NGN wallet 2'] }
  });
  // 小写 usd 与维护的 USD 比较时相同，放行
  assert.doesNotThrow(() => check({ config: { template: { id: 7 }, rowCurrencyFromContent: true }, fileEntries: [
    detailEntry('/private/in/A123.xlsx', [['2026-12-01', 'A456', 'usd', '1', '']])
  ] }));
  assert.throws(() => check({ config: { template: { id: 7 }, rowCurrencyFromContent: true }, fileEntries: [
    detailEntry('/private/in/A123.xlsx', [['2026-12-01', 'A456', 'NGN wallet 2', '1', '']])
  ] }), (error) => {
    assert.deepEqual(error.detailLines, ['文件「A123.xlsx」大账号「A456」币种「NGN wallet 2」未维护：第 5 行']);
    assert.equal(/wallet|WALLET/.test(error.persistedDetailLines.join('')), false);
    return true;
  });
});

test('币种取自账单内容：按记下的明细重新生成（没有源文件）时明细不写文件名', () => {
  const check = loadRowCurrencyCheck({
    templates: { 7: { template: { id: 7 }, mappings: enabledMappings, bigAccounts: [{ merchantId: 'A456', currencies: ['USD'] }] } }
  });
  assert.throws(() => check({ config: { template: { id: 7 }, rowCurrencyFromContent: true }, fileEntries: [
    { ...detailEntry('__cached__', [['2026-12-01', 'A456', 'EUR', '1', '']]), matchedTemplateId: undefined }
  ] }), (error) => {
    assert.deepEqual(error.detailLines, ['大账号「A456」币种「EUR」未维护：第 5 行']);
    return true;
  });
});

test('币种取自账单内容：多个生成组的问题汇总成一个错误，行数与脱敏账号合并', () => {
  const first = createRowCurrencyNotMaintainedError([{ fileName: 'A123.xlsx', merchantId: 'A456', currency: 'EUR', rowNumbers: [2, 3] }], ['A123', 'A456']);
  const second = createRowCurrencyNotMaintainedError([{ fileName: 'C123.xlsx', merchantId: '', currency: '', rowNumbers: [4] }], ['C123']);
  const merged = createRowCurrencyNotMaintainedError([...first.rowCurrencyGroups, ...second.rowCurrencyGroups], [...first.logMaskValues, ...second.logMaskValues]);
  assert.match(merged.message, /有 3 行没有分配大账号/);
  assert.deepEqual(merged.detailLines, ['文件「A123.xlsx」大账号「A456」币种「EUR」未维护：第 2、3 行', '文件「C123.xlsx」没有分配大账号：第 4 行']);
  assert.deepEqual(merged.logMaskValues, ['A123', 'A456', 'C123']);
});

test('币种取自账单内容：补录写种子前按记下的明细核对，只在勾选的模板上核对', () => {
  const calls = [];
  const assertRemembered = loadFunction('assertRememberedContextRowCurrencies', {
    isRowCurrencyFromContentEnabled: isEnabled,
    assertRowCurrenciesFromContent: (options) => calls.push(options)
  });
  const detailRows = [['MerchantId', 'Currency']];
  assertRemembered({ template: { id: 7 }, mappings: [], preparedDetailRows: detailRows });
  assertRemembered({ template: { id: 7 }, mappings: enabledMappings });
  assert.equal(calls.length, 0);
  assertRemembered({ template: { id: 7 }, mappings: enabledMappings, preparedDetailRows: detailRows });
  assert.deepEqual(calls.map((call) => [call.config.template.id, call.config.rowCurrencyFromContent, call.fileEntries[0].filePath, call.fileEntries[0].detailRows]),
    [[7, true, '__cached__', detailRows]]);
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
  const fileEntries = [detailEntry('/in/A123.xlsx', [['2026-12-01', 'A456', 'EUR', '1', '']], { rowCurrencyFromContent: true })];
  const config = { template: { id: 7 } };
  assert.throws(() => helpers.buildPreparedStatementBatchFromEntries({ config, fileEntries }), (error) => error === failure);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].config, config);
  assert.equal(calls[0].fileEntries, fileEntries);
});
