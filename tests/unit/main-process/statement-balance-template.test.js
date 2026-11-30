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
const { BALANCE_TEMPLATE_FIELDS, TEMPLATE_TYPES, normalizeTemplateType } = require('../../../src/backend/database/utils');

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
  { ...CONSTANTS, FIXED_FIELD_VALUE_PREFIX, BALANCE_TEMPLATE_FIELDS, TEMPLATE_TYPES, normalizeTemplateType, normalizeCell, FileValidationError }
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
    ...CONSTANTS, TEMPLATE_TYPES, path, classifyBalanceStatementSource,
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
    ...CONSTANTS, TEMPLATE_TYPES, path, classifyBalanceStatementSource,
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
});

// Codex 审查第 6 轮：导入整批时，后一份文件读取抛异常也带上已读到的账号供报错脱敏；声明范围之后还有内容的文件整份拒绝
test('余额校验导入：读取中途抛异常时带出已读到的账号；工作表声明范围之后还有内容时整份拒绝', () => {
  const pathModule = require('node:path');
  const makeRows = (beyondRangeRowNumbers = []) => Object.assign([['MerchantId']], { beyondRangeRowNumbers, sourceDataRowCount: 1 });
  let reads = [];
  const session = loadMainFunctions(['buildBalanceCheckSession', 'balanceCheckSessionAccounts', 'balanceCheckSourceNames'], {
    ...CONSTANTS, FileValidationError, path: pathModule, fs: { existsSync: () => true },
    database: { listStatementChannelAccountMappingConflicts: () => [] },
    assertGenerationOutputNameUnique: () => {},
    matchBalanceCheckFiles: (paths) => ({ matches: paths.map((filePath) => ({ filePath, template: { id: 1, name: '余额模板' } })) }),
    getTemplateMappingConfig: () => ({ template: { id: 1, name: '余额模板', channelId: 0 }, exportMappings: [], exportTargetFields: [] }),
    buildStatementGenerationConfig: () => ({ outputName: '中行-上海', accountMappingByBankId: { 'AB12CD': { clearingAccountId: 'M001' } } }),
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
  assert.match(outside.error.message, /第 5、6 行（共 2 行）在工作表声明的数据范围以外/);
  assert.deepEqual(outside.error.accountValues.sort(), ['AB12CD', 'M001']);
});

// Codex 审查第 10 轮：xlsx 工作表写法无法核对时整份拒绝（读取库可能漏掉整行）；生成配置在检查映射时抛错，账户映射里的账号
//   同样带出供脱敏
test('余额校验导入：工作表写法无法核对时整份拒绝；生成配置抛错前已收集账户映射里的账号', () => {
  const pathModule = require('node:path');
  const deps = (overrides) => ({
    ...CONSTANTS, FileValidationError, path: pathModule, fs: { existsSync: () => true },
    database: {
      listStatementChannelAccountMappingConflicts: () => [],
      listEffectiveAccountMappings: () => [{ bankAccountId: 'AC-HK', clearingAccountId: 'M9' }]
    },
    assertGenerationOutputNameUnique: () => {},
    matchBalanceCheckFiles: (paths) => ({ matches: paths.map((filePath) => ({ filePath, template: { id: 1, name: '余额模板' } })) }),
    getTemplateMappingConfig: () => ({ template: { id: 1, name: '余额模板', channelId: 0 }, exportMappings: [], exportTargetFields: [] }),
    buildStatementGenerationConfig: () => ({ outputName: '中行-上海', accountMappingByBankId: {} }),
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
      buildStatementGenerationConfig: () => { throw new FileValidationError('TEMPLATE_MAPPING_FIELD_MISSING', '模板「余额-AC-HK」的映射引用了已删除的列'); }
    })).buildBalanceCheckSession(['/a/sheet.xlsx']);
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown && thrown.code, 'TEMPLATE_MAPPING_FIELD_MISSING');
  assert.deepEqual([...thrown.balanceCheckAccountValues].sort(), ['AC-HK', 'M9']);
});

// release/v3.2.24（Codex 审查第 1 轮 P1 ⚠️ 资金口径）：输出名称与其他模板或渠道相同时，余额按输出名称读写同一份余额种子文件，
//   导入（与运行前重读，同一函数）按制作网银账单的同一检查阻断，不读文件
test('余额校验导入：输出名称与其他模板或渠道相同时阻断，按本批全部余额模板核对', () => {
  const pathModule = require('node:path');
  const checked = [];
  let reads = 0;
  const session = loadMainFunctions(['buildBalanceCheckSession', 'balanceCheckSessionAccounts', 'balanceCheckSourceNames'], {
    ...CONSTANTS, FileValidationError, path: pathModule, fs: { existsSync: () => true },
    database: { listStatementChannelAccountMappingConflicts: () => [] },
    assertGenerationOutputNameUnique: (templates) => {
      checked.push(templates.map((template) => template.id));
      throw new FileValidationError('STATEMENT_OUTPUT_NAME_CONFLICT', '有模板或渠道的输出名称相同', { detailLines: ['输出名称「Bank-HK」：渠道「Bank-HK」、模板「Bank-HK」'] });
    },
    matchBalanceCheckFiles: (paths) => ({ matches: paths.map((filePath, index) => ({ filePath, template: { id: index + 1, name: `余额模板${index}` } })) }),
    getTemplateMappingConfig: (id) => ({ template: { id, name: `余额模板${id}`, channelId: 0 }, exportMappings: [], exportTargetFields: [] }),
    buildStatementGenerationConfig: () => ({ outputName: 'Bank-HK', accountMappingByBankId: {} }),
    buildBalanceCheckMappedRows: () => { reads += 1; return Object.assign([['MerchantId']], { beyondRangeRowNumbers: [], sourceDataRowCount: 1 }); },
    extractBalanceStatementRows: () => [],
    getCurrencyMappingTablePath: () => 'x', loadCurrencyMappings: () => [{ englishCode: 'USD' }],
    fingerprintBalanceCheckSession: () => 'fp'
  });
  const result = session.buildBalanceCheckSession(['/a/one.xlsx', '/a/two.xlsx']);
  assert.equal(result.error.errorCode, 'STATEMENT_OUTPUT_NAME_CONFLICT');
  assert.deepEqual(result.error.detailLines, ['输出名称「Bank-HK」：渠道「Bank-HK」、模板「Bank-HK」']);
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
