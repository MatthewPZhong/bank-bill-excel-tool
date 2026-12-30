'use strict';

// v3.2.24 余额账单模板（spec：changes/v3.2.24/feat/balance-check/spec.md §3.1、§3.4）：保存时的类型判定与字段校验、
// 导入匹配按模板类型分开。取 main.js 中的真实函数（按源码抽取），不抄实现。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');

const { FileValidationError, normalizeCell } = require('../../../src/backend/file-service');
const { FIXED_FIELD_VALUE_PREFIX, MERCHANT_ID_CURRENCY_ONLY_MARKER } = require('../../../src/backend/file-service/common');
const {
  BALANCE_TEMPLATE_FIELDS, TEMPLATE_TYPES, TEMPLATE_TYPE_LABELS, isDetailTemplateType, normalizeTemplateType
} = require('../../../src/backend/database/utils');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });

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
const fns = loadMainFunctions(
  ['resolveSavedTemplateType', 'pickBalanceTemplateMappings', 'validateBalanceTemplateMappings', 'pickTemplateMatchesByType'],
  {
    ...CONSTANTS, FIXED_FIELD_VALUE_PREFIX, BALANCE_TEMPLATE_FIELDS, TEMPLATE_TYPES, TEMPLATE_TYPE_LABELS, isDetailTemplateType,
    normalizeTemplateType, normalizeCell, FileValidationError
  }
);

const mapping = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: mappedField ? [mappedField] : [] });
const VALID = [mapping('Balance', '日终余额'), mapping('BillDate', '日期'), mapping('MerchantId', '账户'), mapping('Currency', '币别')];

function rejectedCode(mappings) {
  try {
    fns.validateBalanceTemplateMappings(mappings);
  } catch (error) {
    assert.ok(error instanceof FileValidationError);
    return error.code;
  }
  return null;
}

test('保存后的模板类型：余额账单须在保存后属于渠道；移出渠道回落；未指定时沿用原类型', () => {
  const resolve = (template, requestedType, channelAssignment) => fns.resolveSavedTemplateType({ template, requestedType, channelAssignment });
  const child = { channelId: 7, templateType: 'balance' };
  const standalone = { channelId: null, templateType: 'detail' };
  assert.equal(resolve(standalone, 'balance', { mode: 'join', channelId: 7 }), 'balance');
  assert.equal(resolve(standalone, 'balance', { mode: 'create' }), 'balance');
  assert.equal(resolve(child, 'balance', null), 'balance');
  assert.equal(resolve(child, undefined, null), 'balance', '未指定类型时沿用原类型');
  assert.equal(resolve(child, 'detail', null), 'detail');
  assert.equal(resolve(child, undefined, { mode: 'none' }), 'detail', '移出渠道时回落为明细账单');
  assert.equal(resolve(standalone, undefined, null), 'detail');
  assert.throws(() => resolve(standalone, 'balance', null), (error) => error.code === 'TEMPLATE_TYPE_REQUIRES_CHANNEL');
  assert.throws(() => resolve(child, 'balance', { mode: 'none' }), (error) => error.code === 'TEMPLATE_TYPE_REQUIRES_CHANNEL');
});

test('余额账单模板只保存四个字段的映射', () => {
  const picked = fns.pickBalanceTemplateMappings([...VALID, mapping('Remark', '备注'), mapping('Credit Amount', '收入'),
    mapping('是否拆分/合并明细账单', '是'), mapping(' Currency ', '币别2')]);
  assert.deepEqual(picked.map((item) => normalizeCell(item.templateField)), ['Balance', 'BillDate', 'MerchantId', 'Currency', 'Currency']);
  assert.deepEqual(fns.pickBalanceTemplateMappings(null), []);
});

test('余额账单模板字段校验：Balance、BillDate、MerchantId 必填，Currency 可不映射；Balance 须取余额列，MerchantId 不支持自己输入', () => {
  const replace = (field, value) => VALID.map((item) => (item.templateField === field ? mapping(field, value) : item));
  assert.equal(rejectedCode(VALID), null);
  assert.equal(rejectedCode(replace('MerchantId', MERCHANT_ID_CURRENCY_ONLY_MARKER)), null, '按币种取大账号可用');
  // 余额账单没有币种列时 Currency 不映射，币种取账户映射里该账户号的无币种兜底币种
  assert.equal(rejectedCode(replace('Currency', '')), null, 'Currency 可留空');
  assert.equal(rejectedCode(VALID.filter((item) => item.templateField !== 'Currency')), null, 'Currency 可缺失');
  for (const field of ['Balance', 'BillDate', 'MerchantId']) {
    assert.equal(rejectedCode(replace(field, '')), 'BALANCE_TEMPLATE_FIELD_REQUIRED', `${field} 留空`);
    assert.equal(rejectedCode(VALID.filter((item) => item.templateField !== field)), 'BALANCE_TEMPLATE_FIELD_REQUIRED', `${field} 缺失`);
  }
  assert.equal(rejectedCode(replace('Balance', CONSTANTS.BALANCE_DISABLED_OPTION)), 'BALANCE_TEMPLATE_FIELD_REQUIRED');
  assert.equal(rejectedCode(replace('Balance', CONSTANTS.BALANCE_CALCULATED_OPTION)), 'BALANCE_TEMPLATE_FIELD_REQUIRED');
  assert.equal(rejectedCode(replace('MerchantId', `${FIXED_FIELD_VALUE_PREFIX}MerchantId=NET001`)), 'BALANCE_TEMPLATE_MERCHANT_ID_UNSUPPORTED');
  assert.equal(rejectedCode(replace('MerchantId', `${FIXED_FIELD_VALUE_PREFIX}${CONSTANTS.MERCHANT_ID_MULTI_ACCOUNT_MARKER}`)),
    'BALANCE_TEMPLATE_MERCHANT_ID_UNSUPPORTED');
  // Codex 审查第 6 轮：不提供固定币种（会盖过账户映射的无币种兜底币种）
  assert.equal(rejectedCode(replace('Currency', `${FIXED_FIELD_VALUE_PREFIX}Currency=USD`)), 'BALANCE_TEMPLATE_CURRENCY_UNSUPPORTED');
});

test('导入匹配：两类模板一起识别后按模式取用；最精确的命中属于另一类时不读入，提示切换模式', () => {
  const detail = { id: 1, name: '明细', templateType: 'detail' };
  const legacy = { id: 2, name: '存量' };
  const balance = { id: 3, name: '余额', templateType: 'balance' };
  const pick = (best, wantedType) => {
    const { wanted, other } = fns.pickTemplateMatchesByType(best, wantedType);
    return [wanted.map((item) => item.id), other.map((item) => item.id)];
  };
  // 最精确的命中就是所需类型
  assert.deepEqual(pick([balance], 'balance'), [[3], []]);
  assert.deepEqual(pick([detail, legacy], 'detail'), [[1, 2], []]);
  // 余额账单模板的表头是明细账单开头的几列：最精确的命中是明细模板，余额校验不读入
  assert.deepEqual(pick([detail], 'balance'), [[], [1]]);
  // 反过来：制作网银账单时最精确的命中是余额账单模板
  assert.deepEqual(pick([balance], 'detail'), [[], [3]]);
  // 两类并列最精确：按所选模式读取
  assert.deepEqual(pick([detail, balance], 'balance'), [[3], []]);
  assert.deepEqual(pick([detail, balance], 'detail'), [[1], []]);
  assert.deepEqual(pick([], 'balance'), [[], []]);
  assert.deepEqual(pick(null, 'detail'), [[], []]);
});

test('main.js：两个导入入口都在全部模板中识别后按类型取用，余额校验三个 IPC 按登记方式注册', () => {
  assert.match(MAIN_SOURCE, /matchFileToTemplatesByType\(\s*filePath, allTemplates, TEMPLATE_TYPES\.detail\s*\)/);
  assert.match(MAIN_SOURCE, /matchFileToTemplatesByType\(\s*filePath, allTemplates, TEMPLATE_TYPES\.balance\s*\)/);
  assert.match(MAIN_SOURCE, /ipcMain\.handle\('balance-check:import'/);
  assert.match(MAIN_SOURCE, /supportIpcHandle\('balance-check:run', '余额校验'/);
  assert.match(MAIN_SOURCE, /supportIpcHandle\('balance-check:export', '导出余额校验结果'/);
  // 补入只走「只追加缺失记录」的写入：余额校验模块不调用会覆盖的 upsert
  const moduleSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'main-process', 'balance-check', 'index.js'), 'utf8');
  assert.match(moduleSource, /appendMissingBalanceSeedRecords/);
  assert.doesNotMatch(moduleSource, /upsertBalanceSeedRecord|writeBalanceSeedRecords|overwrite/);
});

// release/v3.2.24（Codex 审查第 3 轮，B173）：余额校验只收 xlsx 与带 UTF-8 BOM 的 csv，识别模板之前就拒绝（重读同样经过这里）
test('余额校验导入：不是 xlsx 或带 BOM 的 csv 时在识别模板前整份拒绝，提示另存为 xlsx', (t) => {
  const os = require('node:os');
  const XLSX = require('xlsx');
  const { classifyBalanceStatementSource } = require('../../../src/backend/file-service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-format-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const html = path.join(dir, '余额.xls');
  fs.writeFileSync(html, '<html><body><table><tr><td>账号</td></tr></table></body></html>', 'utf8');
  const plainCsv = path.join(dir, '余额.csv');
  fs.writeFileSync(plainCsv, '账号,余额\nAC1,12\n', 'utf8');
  const xlsx = path.join(dir, '余额.xlsx');
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['账号', '余额']]), 'S');
  XLSX.writeFile(workbook, xlsx);
  const matched = [];
  const { matchBalanceCheckFiles } = loadMainFunctions(['matchBalanceCheckFiles'], {
    ...CONSTANTS, TEMPLATE_TYPES, normalizeTemplateType, path, classifyBalanceStatementSource,
    database: { listTemplates: () => [] },
    matchFileToTemplatesByType: (filePath) => { matched.push(path.basename(filePath)); return { wanted: [{ id: 1, name: '余额模板' }], other: [] }; }
  });
  const rejected = matchBalanceCheckFiles([html]);
  assert.equal(rejected.error.errorCode, 'BALANCE_CHECK_FORMAT_UNSUPPORTED');
  assert.match(rejected.error.message, /不是 xlsx 或带 UTF-8 BOM 的 csv.*另存为「Excel 工作簿 \(\*\.xlsx\)」/);
  const noBom = matchBalanceCheckFiles([xlsx, plainCsv]);
  assert.equal(noBom.error.context.reason, 'csv-no-bom');
  assert.match(noBom.error.message, /没有 UTF-8 BOM/);
  assert.deepEqual(matched, ['余额.xlsx'], '只有支持的格式进入模板识别');
  assert.deepEqual(matchBalanceCheckFiles([xlsx]).matches.map((item) => path.basename(item.filePath)), ['余额.xlsx']);

  // release/v3.2.24（Codex 审查第 7 轮 P2）：匹配到多个余额模板、或匹配到明细模板时，带上候选模板已维护的账号供报错脱敏
  //   （模板名里的字母数字账号连续数字规则遮盖不到）
  const accountsByTemplate = { 1: [{ bankAccountId: 'HKAB12CD', clearingAccountId: 'M1' }], 2: [{ bankAccountId: 'HKAB34EF' }] };
  const withCandidates = (result) => loadMainFunctions(['matchBalanceCheckFiles', 'balanceCheckTemplateAccountValues'], {
    ...CONSTANTS, TEMPLATE_TYPES, normalizeTemplateType, path, classifyBalanceStatementSource,
    database: {
      listTemplates: () => [],
      listEffectiveAccountMappings: (template) => accountsByTemplate[template.id] || []
    },
    matchFileToTemplatesByType: () => result
  }).matchBalanceCheckFiles;
  const ambiguous = withCandidates({ wanted: [{ id: 1, name: 'HKAB12CD' }, { id: 2, name: 'HKAB34EF' }], other: [] })([xlsx]);
  assert.equal(ambiguous.error.errorCode, 'BALANCE_CHECK_TEMPLATE_AMBIGUOUS');
  assert.deepEqual(ambiguous.error.accountValues, ['HKAB12CD', 'M1', 'HKAB34EF']);
  const detail = withCandidates({ wanted: [], other: [{ id: 2, name: 'HKAB34EF' }] })([xlsx]);
  assert.equal(detail.error.errorCode, 'BALANCE_CHECK_DETAIL_TEMPLATE');
  assert.deepEqual(detail.error.accountValues, ['HKAB34EF']);
  // v3.2.27（D14）：匹配到明细+余额账单模板时不读入，提示它在制作网银账单时自动核对
  const dual = withCandidates({ wanted: [], other: [{ id: 2, name: 'HKAB34EF', templateType: 'detail-balance' }, { id: 1, name: '明细' }] })([xlsx]);
  assert.equal(dual.error.errorCode, 'BALANCE_CHECK_DETAIL_BALANCE_TEMPLATE');
  assert.match(dual.error.message, /明细\+余额账单模板「HKAB34EF」，该模板在制作网银账单时自动核对.*切换为「制作网银账单」/);
  assert.deepEqual([dual.error.context.candidateNames, dual.error.accountValues], [['HKAB34EF'], ['HKAB34EF']]);
});

// Codex 审查第 6 轮：导入整批时，后一份文件读取抛异常也带上已读到的账号供报错脱敏；有内容的行之后还有读不到的行时整份拒绝
test('余额校验导入：读取中途抛异常时带出已读到的账号；有内容的行之后还有只含无结果公式的行时整份拒绝', () => {
  const pathModule = require('node:path');
  const makeRows = (beyondRangeRowNumbers = []) => Object.assign([['MerchantId']], { beyondRangeRowNumbers, sourceDataRowCount: 1 });
  let reads = [];
  const session = loadMainFunctions(['buildBalanceCheckSession', 'balanceCheckSessionAccounts', 'balanceCheckSourceNames'], {
    createSharedLocationOwnerResolver: () => null, formatSharedOutputName: (name) => name,
    ...CONSTANTS, FileValidationError, path: pathModule, fs: { existsSync: () => true },
    database: { listStatementChannelAccountMappingConflicts: () => [] },
    assertGenerationOutputNameUnique: () => {},
    matchBalanceCheckFiles: (paths) => ({ matches: paths.map((filePath) => ({ filePath, template: { id: 1, name: '余额模板' } })) }),
    getTemplateMappingConfig: () => ({ template: { id: 1, name: '余额模板', channelId: 0 }, exportMappings: [], exportTargetFields: [] }),
    buildStatementGenerationConfig: () => ({ outputName: 'CITI-GB', accountMappingByBankId: { 'AB12CD': { clearingAccountId: 'M001' } } }),
    buildBalanceCheckMappedRows: ({ inputFilePath }) => reads.shift()(inputFilePath),
    extractBalanceStatementRows: () => [{ merchantId: 'M001', sourceMerchantId: 'AB12CD', sourceMerchantIdText: 'AB12CD' }],
    getCurrencyMappingTablePath: () => 'x', loadCurrencyMappings: () => [{ englishCode: 'USD' }],
    fingerprintBalanceCheckSession: () => 'fp'
  });
  reads = [() => makeRows(), () => { throw new FileValidationError('TEMPLATE_COLUMN_MISSING', '模板映射引用了已删除的列'); }];
  let thrown = null;
  try {
    session.buildBalanceCheckSession(['/a/AB12CD.xlsx', '/a/second.xlsx']);
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown && thrown.code, 'TEMPLATE_COLUMN_MISSING');
  assert.deepEqual([...thrown.balanceCheckAccountValues].sort(), ['AB12CD', 'M001']);
  assert.equal(Object.keys(thrown).includes('balanceCheckAccountValues'), false, '不改变异常的可枚举内容');

  reads = [() => makeRows([5, 6])];
  const outside = session.buildBalanceCheckSession(['/a/outside.xlsx']);
  assert.equal(outside.error.errorCode, 'BALANCE_CHECK_ROWS_OUTSIDE_RANGE');
  assert.match(outside.error.message, /第 5、6 行（共 2 行）只有没有计算结果的公式，读取不到/);
  assert.deepEqual(outside.error.accountValues.sort(), ['AB12CD', 'M001']);
});

// Codex 审查第 10 轮：xlsx 工作表写法无法核对时整份拒绝（读取库可能漏掉整行）；生成配置在检查映射时抛错，账户映射里的账号
//   同样带出供脱敏
test('余额校验导入：工作表写法无法核对时整份拒绝；生成配置抛错前已收集账户映射里的账号', () => {
  const pathModule = require('node:path');
  const deps = (overrides) => ({
    createSharedLocationOwnerResolver: () => null, formatSharedOutputName: (name) => name,
    ...CONSTANTS, FileValidationError, path: pathModule, fs: { existsSync: () => true },
    database: {
      listStatementChannelAccountMappingConflicts: () => [],
      listEffectiveAccountMappings: () => [{ bankAccountId: 'AC-AU', clearingAccountId: 'M9' }]
    },
    assertGenerationOutputNameUnique: () => {},
    matchBalanceCheckFiles: (paths) => ({ matches: paths.map((filePath) => ({ filePath, template: { id: 1, name: '余额模板' } })) }),
    getTemplateMappingConfig: () => ({ template: { id: 1, name: '余额模板', channelId: 0 }, exportMappings: [], exportTargetFields: [] }),
    buildStatementGenerationConfig: () => ({ outputName: 'CITI-GB', accountMappingByBankId: {} }),
    buildBalanceCheckMappedRows: () => Object.assign([['MerchantId']], { beyondRangeRowNumbers: [], cellPresenceUnverified: true, sourceDataRowCount: 1 }),
    extractBalanceStatementRows: () => [],
    getCurrencyMappingTablePath: () => 'x', loadCurrencyMappings: () => [{ englishCode: 'USD' }],
    fingerprintBalanceCheckSession: () => 'fp',
    ...overrides
  });
  const names = ['buildBalanceCheckSession', 'balanceCheckSessionAccounts', 'balanceCheckSourceNames'];
  const unverified = loadMainFunctions(names, deps({})).buildBalanceCheckSession(['/a/sheet.xlsx']);
  assert.equal(unverified.error.errorCode, 'BALANCE_CHECK_SHEET_UNVERIFIED');
  // release/v3.2.24（Codex 审查第 2 轮 P1）：表头行有无法确认原值的格时整份拒绝（可能匹配到另一个渠道的余额模板）
  const headerUnverified = loadMainFunctions(names, deps({
    buildBalanceCheckMappedRows: () => Object.defineProperty(
      Object.assign([['MerchantId']], { beyondRangeRowNumbers: [], sourceDataRowCount: 1 }),
      'headerUnverifiedRowNumbers', { value: [1, 7], enumerable: false }
    )
  })).buildBalanceCheckSession(['/a/sheet.xlsx']);
  assert.equal(headerUnverified.error.errorCode, 'BALANCE_CHECK_HEADER_UNVERIFIED');
  assert.match(headerUnverified.error.message, /第 1、7 行的表头含无法确认原值的单元格/);
  // release/v3.2.24（Codex 审查第 5 轮 P1）：取值列在表头里同名（两列都叫「余额」）时整份拒绝，列出物理列号
  const duplicateHeader = loadMainFunctions(names, deps({
    buildBalanceCheckMappedRows: () => Object.defineProperty(
      Object.assign([['MerchantId']], { beyondRangeRowNumbers: [], sourceDataRowCount: 1 }),
      'duplicateHeaderColumns', { value: [{ name: '余额', columns: [4, 5] }], enumerable: false }
    )
  })).buildBalanceCheckSession(['/a/sheet.xlsx']);
  assert.equal(duplicateHeader.error.errorCode, 'BALANCE_CHECK_HEADER_DUPLICATE');
  assert.match(duplicateHeader.error.message, /「余额」在第 4、5 列/);
  // 第 7 轮 P2：上下文只留列号，列名（可能含账号）不进日志与报错文件
  assert.deepEqual(duplicateHeader.error.context.duplicateHeaderColumns, [[4, 5]]);
  assert.ok(!JSON.stringify(duplicateHeader.error.context).includes('余额'));
  // release/v3.2.24（Codex 审查第 6 轮 P1）：另一段表头调换了列序或换了起始列时整份拒绝
  const layoutChanged = loadMainFunctions(names, deps({
    buildBalanceCheckMappedRows: () => Object.defineProperty(
      Object.assign([['MerchantId']], { beyondRangeRowNumbers: [], sourceDataRowCount: 1 }),
      'headerLayoutRowNumbers', { value: [3], enumerable: false }
    )
  })).buildBalanceCheckSession(['/a/sheet.xlsx']);
  assert.equal(layoutChanged.error.errorCode, 'BALANCE_CHECK_HEADER_LAYOUT_CHANGED');
  assert.match(layoutChanged.error.message, /第 3 行含余额账单模板的列名，看起来是另一段表头，但列名、列的顺序或位置与模板的表头不同/);
  // release/v3.2.24（Codex 审查第 2 轮 P1）：首个汇总行之后，第一列只是带汇总标签字样的行算汇总行之后的内容，整份拒绝；
  //   单独的汇总标签行照常略过
  const { isStandaloneSummaryLabel } = require('../../../src/main-process/balance-check');
  const withSummary = (trailingLabelRows) => loadMainFunctions(names, deps({
    isStandaloneSummaryLabel,
    buildBalanceCheckMappedRows: () => Object.defineProperty(
      Object.assign([['MerchantId']], { beyondRangeRowNumbers: [], sourceDataRowCount: 1 }),
      'summaryBreak', { value: { rowNumber: 3, trailingRowNumbers: [], trailingLabelRows, labelText: '总收入金额：12' }, enumerable: false }
    )
  })).buildBalanceCheckSession(['/a/sheet.xlsx']);
  const remarkAfter = withSummary([{ rowNumber: 4, labelText: '本月总收入金额调整' }]);
  assert.equal(remarkAfter.error.errorCode, 'BALANCE_CHECK_ROWS_AFTER_SUMMARY');
  assert.match(remarkAfter.error.message, /其后还有 1 行有内容（第 4 行）/);
  const labelsOnly = withSummary([{ rowNumber: 4, labelText: '总支出金额' }]);
  assert.notEqual(labelsOnly.error && labelsOnly.error.errorCode, 'BALANCE_CHECK_ROWS_AFTER_SUMMARY');
  assert.match(unverified.error.message, /工作表写法无法核对，读取时可能漏掉单元格或整行/);
  let thrown = null;
  try {
    loadMainFunctions(names, deps({
      buildStatementGenerationConfig: () => { throw new FileValidationError('TEMPLATE_MAPPING_FIELD_MISSING', '模板「余额-AC-AU」的映射引用了已删除的列'); }
    })).buildBalanceCheckSession(['/a/sheet.xlsx']);
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown && thrown.code, 'TEMPLATE_MAPPING_FIELD_MISSING');
  assert.deepEqual([...thrown.balanceCheckAccountValues].sort(), ['AC-AU', 'M9']);
});

// release/v3.2.24（Codex 审查第 1 轮 P1 ⚠️ 资金口径）：输出名称与其他模板或渠道相同时，余额按输出名称读写同一份余额种子文件，
//   导入（与运行前重读，同一函数）按制作网银账单的同一检查阻断，不读文件
test('余额校验导入：输出名称与其他模板或渠道相同时阻断，按本批全部余额模板核对', () => {
  const pathModule = require('node:path');
  const checked = [];
  let reads = 0;
  const session = loadMainFunctions(['buildBalanceCheckSession', 'balanceCheckSessionAccounts', 'balanceCheckSourceNames'], {
    createSharedLocationOwnerResolver: () => null, formatSharedOutputName: (name) => name,
    ...CONSTANTS, FileValidationError, path: pathModule, fs: { existsSync: () => true },
    database: { listStatementChannelAccountMappingConflicts: () => [] },
    assertGenerationOutputNameUnique: (templates) => {
      checked.push(templates.map((template) => template.id));
      throw new FileValidationError('STATEMENT_OUTPUT_NAME_CONFLICT', '有模板或渠道的输出名称相同', { detailLines: ['输出名称「Bank-AU」：渠道「Bank-AU」、模板「Bank-AU」'] });
    },
    matchBalanceCheckFiles: (paths) => ({ matches: paths.map((filePath, index) => ({ filePath, template: { id: index + 1, name: `余额模板${index}` } })) }),
    getTemplateMappingConfig: (id) => ({ template: { id, name: `余额模板${id}`, channelId: 0 }, exportMappings: [], exportTargetFields: [] }),
    buildStatementGenerationConfig: () => ({ outputName: 'Bank-AU', accountMappingByBankId: {} }),
    buildBalanceCheckMappedRows: () => { reads += 1; return Object.assign([['MerchantId']], { beyondRangeRowNumbers: [], sourceDataRowCount: 1 }); },
    extractBalanceStatementRows: () => [],
    getCurrencyMappingTablePath: () => 'x', loadCurrencyMappings: () => [{ englishCode: 'USD' }],
    fingerprintBalanceCheckSession: () => 'fp'
  });
  const result = session.buildBalanceCheckSession(['/a/one.xlsx', '/a/two.xlsx']);
  assert.equal(result.error.errorCode, 'STATEMENT_OUTPUT_NAME_CONFLICT');
  assert.deepEqual(result.error.detailLines, ['输出名称「Bank-AU」：渠道「Bank-AU」、模板「Bank-AU」']);
  assert.deepEqual(checked, [[1, 2]]);
  assert.equal(reads, 0, '冲突时不读余额账单');
});

// Codex 审查第 8 轮：同批不同目录下的同名余额账单在结果里的来源可区分；只有文件名不同时照旧只写文件名
test('余额校验来源名：同名文件从末尾往上带目录直到能区分，其余只写文件名', () => {
  const { balanceCheckSourceNames } = loadMainFunctions(['balanceCheckSourceNames'], { path: require('node:path') });
  const names = balanceCheckSourceNames(['/x/A/余额.xlsx', '/x/B/余额.xlsx', '/x/其他.xlsx']);
  assert.deepEqual(['/x/A/余额.xlsx', '/x/B/余额.xlsx', '/x/其他.xlsx'].map((filePath) => names.get(filePath)),
    ['A/余额.xlsx', 'B/余额.xlsx', '其他.xlsx']);
  const deep = balanceCheckSourceNames(['/p/月/余额.xlsx', '/q/月/余额.xlsx']);
  assert.deepEqual([deep.get('/p/月/余额.xlsx'), deep.get('/q/月/余额.xlsx')], ['p/月/余额.xlsx', 'q/月/余额.xlsx']);
});

// Codex 审查第 8 轮：模板包归一化会清掉 Currency 的固定值，余额模板的固定币种须在归一化之前按原样拒绝
test('余额模板包：归一化前按原样拒绝 MerchantId、Currency 的固定值', () => {
  const { validateBalanceTemplateFixedFields } = loadMainFunctions(['validateBalanceTemplateFixedFields'], {
    ...CONSTANTS, FIXED_FIELD_VALUE_PREFIX, normalizeCell, FileValidationError,
    getPrimaryMappedField: (item) => (Array.isArray(item && item.mappedFields) && item.mappedFields[0]) || (item && item.mappedField) || ''
  });
  const codeOf = (mappings) => {
    try {
      validateBalanceTemplateFixedFields(mappings);
    } catch (error) {
      return error.code;
    }
    return null;
  };
  assert.equal(codeOf(VALID), null);
  assert.equal(codeOf([...VALID.slice(0, 3), mapping('Currency', `${FIXED_FIELD_VALUE_PREFIX}Currency=USD`)]), 'BALANCE_TEMPLATE_CURRENCY_UNSUPPORTED');
  assert.equal(codeOf([...VALID.slice(0, 2), mapping('MerchantId', `${FIXED_FIELD_VALUE_PREFIX}MerchantId=M1`), mapping('Currency', `${FIXED_FIELD_VALUE_PREFIX}Currency=USD`)]),
    'BALANCE_TEMPLATE_MERCHANT_ID_UNSUPPORTED');
  assert.equal(codeOf([...VALID.slice(0, 3), { templateField: 'Currency', mappedField: `${FIXED_FIELD_VALUE_PREFIX}Currency=USD` }]), 'BALANCE_TEMPLATE_CURRENCY_UNSUPPORTED');
});

// ---- v3.2.27 明细+余额账单（spec：changes/v3.2.27/feat/statement-dual-template-check/spec.md §3.1、§3.2、§3.5）----

test('明细+余额账单：保存后的类型与余额账单同一规则——须在保存后属于渠道，移出渠道回落', () => {
  const resolve = (template, requestedType, channelAssignment) => fns.resolveSavedTemplateType({ template, requestedType, channelAssignment });
  const child = { channelId: 7, templateType: 'detail-balance' };
  const standalone = { channelId: null, templateType: 'detail' };
  assert.equal(resolve(standalone, 'detail-balance', { mode: 'join', channelId: 7 }), 'detail-balance');
  assert.equal(resolve(child, undefined, null), 'detail-balance', '未指定类型时沿用原类型');
  assert.equal(resolve(child, 'balance', null), 'balance');
  assert.equal(resolve(child, undefined, { mode: 'none' }), 'detail', '移出渠道时回落为明细账单');
  assert.throws(() => resolve(standalone, 'detail-balance', null),
    (error) => error.code === 'TEMPLATE_TYPE_REQUIRES_CHANNEL' && /明细\+余额账单模板必须是渠道的子模板/.test(error.message));
});

test('明细+余额账单：制作网银账单按它读取，余额校验模式不读取', () => {
  const detail = { id: 1, name: '明细', templateType: 'detail' };
  const balance = { id: 3, name: '余额', templateType: 'balance' };
  const dual = { id: 4, name: '全量', templateType: 'detail-balance' };
  const pick = (best, wantedType) => {
    const { wanted, other } = fns.pickTemplateMatchesByType(best, wantedType);
    return [wanted.map((item) => item.id), other.map((item) => item.id)];
  };
  assert.deepEqual(pick([dual], 'detail'), [[4], []]);
  assert.deepEqual(pick([detail, dual], 'detail'), [[1, 4], []]);
  assert.deepEqual(pick([dual, balance], 'detail'), [[4], []]);
  assert.deepEqual(pick([dual], 'balance'), [[], [4]]);
  assert.deepEqual(pick([dual, balance], 'balance'), [[3], []]);
});

test('明细+余额账单：保存校验——校验余额列必填且在表头中，制作账单的 Balance 不能是「无」，不支持拆分/合并与自己输入', () => {
  const { validateDetailBalanceTemplateMappings } = loadMainFunctions(['validateDetailBalanceTemplateMappings'], {
    ...CONSTANTS, FIXED_FIELD_VALUE_PREFIX, TEMPLATE_TYPES, TEMPLATE_TYPE_LABELS, normalizeCell, FileValidationError
  });
  const headers = ['日期', '账户', '币别', '收入', '支出', '账面余额'];
  const base = [mapping('Balance', CONSTANTS.BALANCE_CALCULATED_OPTION), mapping('BillDate', '日期'),
    mapping('MerchantId', MERCHANT_ID_CURRENCY_ONLY_MARKER), mapping('Currency', '币别')];
  const codeOf = (mappings, balanceCheckField = '账面余额') => {
    try {
      return validateDetailBalanceTemplateMappings({ mappings, balanceCheckField, headers });
    } catch (error) {
      assert.ok(error instanceof FileValidationError);
      return error.code;
    }
  };
  const replace = (field, value) => base.map((item) => (item.templateField === field ? mapping(field, value) : item));
  assert.equal(codeOf(base, ' 账面余额 '), '账面余额', '通过时返回规整后的列名');
  assert.equal(codeOf(replace('MerchantId', '账户')), '账面余额', 'MerchantId 可以映射账号列');
  assert.equal(codeOf(replace('Balance', '账面余额')), '账面余额', '制作账单的 Balance 也可以取余额列');
  assert.equal(codeOf(replace('Currency', `${FIXED_FIELD_VALUE_PREFIX}USD`)), '账面余额', 'Currency 不加限制');
  assert.equal(codeOf(replace('Balance', CONSTANTS.BALANCE_DISABLED_OPTION)), 'DETAIL_BALANCE_TEMPLATE_BALANCE_REQUIRED');
  assert.equal(codeOf(base.filter((item) => item.templateField !== 'Balance')), 'DETAIL_BALANCE_TEMPLATE_BALANCE_REQUIRED');
  assert.equal(codeOf(base.concat(mapping(CONSTANTS.BILL_SPLIT_MERGE_MAPPING_FIELD, CONSTANTS.BILL_SPLIT_MERGE_ENABLED_OPTION))),
    'DETAIL_BALANCE_TEMPLATE_BILL_SPLIT_UNSUPPORTED');
  assert.equal(codeOf(replace('MerchantId', `${FIXED_FIELD_VALUE_PREFIX}NET001`)), 'DETAIL_BALANCE_TEMPLATE_MERCHANT_ID_UNSUPPORTED');
  assert.equal(codeOf(replace('MerchantId', `${FIXED_FIELD_VALUE_PREFIX}__MULTI_BIG_ACCOUNT__`)), 'DETAIL_BALANCE_TEMPLATE_MERCHANT_ID_UNSUPPORTED');
  assert.equal(codeOf(base, ''), 'DETAIL_BALANCE_TEMPLATE_CHECK_FIELD_REQUIRED');
  assert.equal(codeOf(base, null), 'DETAIL_BALANCE_TEMPLATE_CHECK_FIELD_REQUIRED');
  assert.equal(codeOf(base, '已删除的列'), 'DETAIL_BALANCE_TEMPLATE_CHECK_FIELD_INVALID');
  assert.equal(codeOf(base, CONSTANTS.BALANCE_CALCULATED_OPTION), 'DETAIL_BALANCE_TEMPLATE_CHECK_FIELD_INVALID', '只能是账单里的列');
  // MerchantId 留空时生成余额会报错，保存时就拦下
  assert.equal(codeOf(replace('MerchantId', '')), 'DETAIL_BALANCE_TEMPLATE_MERCHANT_ID_REQUIRED');
  assert.equal(codeOf(base.filter((item) => item.templateField !== 'MerchantId')), 'DETAIL_BALANCE_TEMPLATE_MERCHANT_ID_REQUIRED');
  // 表头里有同名的余额列：按列名只能读到最左边一列，无法确认核对的是所选的那一列
  const duplicated = () => {
    try {
      return validateDetailBalanceTemplateMappings({ mappings: base, balanceCheckField: '余额', headers: ['日期', '币别', '余额', '收入', '支出', ' 余额 '] });
    } catch (error) {
      return error.code;
    }
  };
  assert.equal(duplicated(), 'DETAIL_BALANCE_TEMPLATE_CHECK_FIELD_DUPLICATED');
  // 列名带固定值前缀时通用映射不读单元格：不能选
  const fixedName = `${FIXED_FIELD_VALUE_PREFIX}100`;
  let fixedCode = '';
  try {
    validateDetailBalanceTemplateMappings({ mappings: base, balanceCheckField: fixedName, headers: headers.concat(fixedName) });
  } catch (error) {
    fixedCode = error.code;
  }
  assert.equal(fixedCode, 'DETAIL_BALANCE_TEMPLATE_CHECK_FIELD_INVALID');
  // 模板包导入：校验余额列已不在表头里（更新表头后尚未重选）时照常导入，其余规则不放宽
  const imported = (balanceCheckField, mappings = base) => {
    try {
      return validateDetailBalanceTemplateMappings({ mappings, balanceCheckField, headers, allowStaleCheckField: true });
    } catch (error) {
      return error.code;
    }
  };
  assert.equal(imported('已改名的列'), '已改名的列');
  assert.equal(imported(''), 'DETAIL_BALANCE_TEMPLATE_CHECK_FIELD_REQUIRED');
  assert.equal(imported('已改名的列', replace('MerchantId', '')), 'DETAIL_BALANCE_TEMPLATE_MERCHANT_ID_REQUIRED');
});

test('明细+余额账单：银行文件登记超过上限时，被挤掉的路径另行记下（核对据此判定无法确认银行文件是否齐全）', () => {
  const dualTemplateSourceFiles = new Map();
  const dualTemplateEvictedSourceFiles = new Set();
  const { rememberDualTemplateSourceFile } = loadMainFunctions(['rememberDualTemplateSourceFile'], {
    TEMPLATE_TYPES, normalizeTemplateType, normalizeCell, path: require('node:path'),
    dualTemplateSourceFiles, dualTemplateEvictedSourceFiles, dualTemplateAssignedSourceFiles: new Set(),
    DUAL_TEMPLATE_SOURCE_FILE_LIMIT: 3, DUAL_TEMPLATE_EVICTED_SOURCE_FILE_LIMIT: 2
  });
  const dual = { id: 1, templateType: TEMPLATE_TYPES.detailBalance };
  const file = (name) => require('node:path').resolve('/tmp/dual', name);
  ['a', 'b', 'c', 'd'].forEach((name) => rememberDualTemplateSourceFile(file(name), dual));
  assert.deepEqual([...dualTemplateSourceFiles.keys()], [file('b'), file('c'), file('d')]);
  assert.deepEqual([...dualTemplateEvictedSourceFiles], [file('a')], '最早登记的被挤掉后记入');
  // 再次读取：重新登记，不再算被挤掉；按别的模板读取：两处都清掉
  rememberDualTemplateSourceFile(file('a'), dual);
  assert.deepEqual([...dualTemplateEvictedSourceFiles], [file('b')]);
  rememberDualTemplateSourceFile(file('b'), { id: 2, templateType: TEMPLATE_TYPES.detail });
  assert.deepEqual([[...dualTemplateSourceFiles.keys()], [...dualTemplateEvictedSourceFiles]], [[file('c'), file('d'), file('a')], []]);
  // 被挤掉的记录本身也有上限
  ['e', 'f', 'g'].forEach((name) => rememberDualTemplateSourceFile(file(name), dual));
  assert.deepEqual([...dualTemplateEvictedSourceFiles], [file('d'), file('a')]);
});

test('明细+余额账单：导入时经大账号确认改写了账号的文件另行记下（银行文件重读到的仍是原账号，不核对）；重新读取时清掉', () => {
  const dualTemplateAssignedSourceFiles = new Set();
  const dualTemplateSourceFiles = new Map();
  const shared = {
    TEMPLATE_TYPES, normalizeTemplateType, normalizeCell, path: require('node:path'),
    dualTemplateSourceFiles, dualTemplateEvictedSourceFiles: new Set(), dualTemplateAssignedSourceFiles,
    DUAL_TEMPLATE_SOURCE_FILE_LIMIT: 1000, DUAL_TEMPLATE_EVICTED_SOURCE_FILE_LIMIT: 20000
  };
  const { noteBigAccountAssignedSourceFiles, rememberDualTemplateSourceFile } = loadMainFunctions(
    ['noteBigAccountAssignedSourceFiles', 'rememberDualTemplateSourceFile'], shared
  );
  const file = (name) => require('node:path').resolve('/tmp/dual', name);
  const entry = (name, ...pairs) => ({ filePath: file(name), detailRows: [['BillDate', 'MerchantId', 'Currency'], ...pairs.map((pair) => ['2026-12-01', ...pair])] });
  // 只有按明细+余额账单模板读取的银行文件会被核对用到（release/v3.2.27 集成审查第 1 轮 P2）：其他明细不比较、不记下
  const dual = { id: 1, templateType: TEMPLATE_TYPES.detailBalance };
  ['bank', 'plain', 'same', 'swap'].forEach((name) => rememberDualTemplateSourceFile(file(name), dual));
  noteBigAccountAssignedSourceFiles([entry('other', ['BANK-A', 'USD'])], [entry('other', ['CLR-A', 'USD'])]);
  assert.deepEqual([...dualTemplateAssignedSourceFiles], [], '不是银行文件：改写了账号也不记下');
  noteBigAccountAssignedSourceFiles(
    [entry('bank', ['BANK-A', 'USD']), entry('plain', ['', 'USD']), entry('same', ['ACC', 'USD'], ['ACC', 'EUR'])],
    // 分配后只保留被选中的块：行可以变少，账号 + 币种没有新的即未改写
    [entry('bank', ['CLR-A', 'USD']), entry('plain', ['CLR-A', 'USD']), entry('same', ['ACC', 'USD'])]
  );
  assert.deepEqual([...dualTemplateAssignedSourceFiles], [file('bank'), file('plain')]);
  // 两段互换归属：账号 + 币种的组合没有新的，但同一源行的账号变了，同样算改写
  const numbered = (name, ...items) => {
    const result = entry(name, ...items.map((item) => item.pair));
    result.detailRows.rowMetas = items.map((item) => ({ sourceRowNumber: item.rowNumber }));
    return result;
  };
  noteBigAccountAssignedSourceFiles(
    [numbered('swap', { rowNumber: 2, pair: ['A', 'USD'] }, { rowNumber: 5, pair: ['B', 'USD'] })],
    [numbered('swap', { rowNumber: 2, pair: ['B', 'USD'] }, { rowNumber: 5, pair: ['A', 'USD'] })]
  );
  assert.equal(dualTemplateAssignedSourceFiles.has(file('swap')), true);
  noteBigAccountAssignedSourceFiles(
    [numbered('swap', { rowNumber: 2, pair: ['A', 'USD'] }, { rowNumber: 5, pair: ['B', 'USD'] })],
    [numbered('swap', { rowNumber: 5, pair: ['B', 'USD'] })]
  );
  assert.equal(dualTemplateAssignedSourceFiles.has(file('swap')), false, '只是少了一段、保留的行没变：不算改写');
  // 同一文件再次确认、这次没有改写：清掉
  noteBigAccountAssignedSourceFiles([entry('bank', ['BANK-A', 'USD'])], [entry('bank', ['BANK-A', 'USD'])]);
  assert.deepEqual([...dualTemplateAssignedSourceFiles], [file('plain')]);
  rememberDualTemplateSourceFile(file('plain'), { id: 2, templateType: TEMPLATE_TYPES.detail });
  assert.deepEqual([...dualTemplateAssignedSourceFiles], []);
});

test('明细+余额账单：模板包 v14 起才有该类型；含该类型的包写 v14，旧包里的同名取值按明细账单', () => {
  const { resolveBundleEntryTemplateType } = loadMainFunctions(['resolveBundleEntryTemplateType'], {
    ...CONSTANTS, TEMPLATE_TYPES, normalizeTemplateType, normalizeCell
  });
  assert.equal(CONSTANTS.DETAIL_BALANCE_TEMPLATE_BUNDLE_VERSION, 14);
  // v3.2.28：勾选「发生额存在负数」的包写 v15；v3.2.30：勾选「采用双向子串识别账户号」或「币种取自账单内容」的包写 v16；v3.2.35：勾选「存在Pending账单」的包写 v18；v3.2.37：用到「模板表头字段不固定」「只识读文件名」或「需要生成自有及其他账户账单」的包写 v19；v3.2.38：用到「原始账单为CP932 编码」「需要币种映射」或日期顺序「年月日时分秒」的包写 v20，可读最高版本随之为 20
  assert.equal(CONSTANTS.SUPPORTED_BUNDLE_VERSION, 20);
  const entry = (templateType, channelName = '渠道') => ({ templateType, channelName });
  assert.equal(resolveBundleEntryTemplateType(entry('detail-balance'), 14), 'detail-balance');
  assert.equal(resolveBundleEntryTemplateType(entry('detail-balance'), 13), 'detail');
  assert.equal(resolveBundleEntryTemplateType(entry('balance'), 13), 'balance');
  assert.equal(resolveBundleEntryTemplateType(entry('balance'), 10), 'detail');
  assert.equal(resolveBundleEntryTemplateType(entry('detail-balance', ''), 14), 'detail', '不属于渠道的条目按明细账单');
  // 版本判定：含明细+余额账单的包为 v14，排在 v3.2.27 及之前的功能之前（v3.2.28 的 v15 判定在它前面）
  assert.match(MAIN_SOURCE, /TEMPLATE_TYPES\.detailBalance\)\) \{\s*return DETAIL_BALANCE_TEMPLATE_BUNDLE_VERSION;/);
});
