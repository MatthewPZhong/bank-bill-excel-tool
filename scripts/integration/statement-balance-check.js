// 网银账单：「余额校验」模式 e2e 集成验证（v3.2.24，spec：changes/v3.2.24/feat/balance-check/spec.md）
//   覆盖：真实主库（渠道、明细账单子模板、余额账单子模板、渠道账户映射、模板类型持久化与模板包条目）
//         → 真实余额账单 xlsx 经与明细账单相同的行映射读取（账号经渠道账户映射换成 MerchantId）
//         → 与真实余额文件（balance-seeds）逐条比对：一致 / 不一致 / 缺失补入 / 无法校验；生成的记录先扣回余额附加值
//         → 只补缺失、不覆盖，重复运行不重复写入 → 结果 Excel 写出与回读
//         → 再用明细账单生成：补入的「余额账单」记录作上一日余额与断档锚点，按银行原值、不扣回余额附加值。
//         → 读入时的校验（真实 xlsx / xls）：余额按源值解析（括号负数、科学计数法）、不存在的日期、未匹配的币种、
//           无法核对原值的长账号、汇总行之后还有内容、没有币种列时取账户映射的兜底币种。
//         → 原值不明的单元格（真实 xlsx / 网页表格 xls / csv）：只由字母组成的币种须是映射表里的代码、数值存不下的余额、
//           Excel 错误值不走兜底币种、网页表格按单元格原文取值、编码有损、按币种取大账号时逐行处置。
//   界面三步由 renderer-lifecycle（statement-controller、balance-management）覆盖；本脚本验证文件、金额与余额记录。
//
// 用法：node scripts/integration/statement-balance-check.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const JSZip = require('jszip');

const { AppDatabase } = require('../../src/backend/database');
const {
  buildDetailExportRows,
  buildLogicValueToken,
  buildMappedRows,
  classifyBalanceStatementSource,
  extractHeaders,
  FileValidationError,
  loadCurrencyMappings,
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
  normalizeCell,
  writeBalanceWorkbook,
  writeWorkbookRows
} = require('../../src/backend/file-service');
const {
  findPreviousBalanceSeed,
  readBalanceSeedRecords,
  splitTemplateName,
  upsertBalanceSeedRecord
} = require('../../src/backend/balance-seed-store');
const { readBalanceAdjustments, writeBalanceAdjustments } = require('../../src/backend/balance-adjustment-store');
const { createStatementGenerationHelpers } = require('../../src/main-process/statement-generation');
const {
  buildDateRangeLabel,
  buildFieldIndexMap,
  deriveBalanceRecords,
  parseRequiredBillDates,
  scanBalanceSeedStatus
} = require('../../src/main-process/statement-generation-business');
const {
  cloneRowsWithMetadata,
  getStatementSessionEntries,
  mergeMappedDetailRows,
  normalizeInputFilePaths,
  resolveSinglePreparedFieldValue
} = require('../../src/main-process/statement-session');
const { resolveStatementOutputName } = require('../../src/main-process/statement-channel-identity');
const {
  BALANCE_CHECK_RESULT_HEADERS,
  BALANCE_CHECK_SHEET_NAME,
  buildBalanceCheckSheetRows,
  consolidateBalanceStatementRows,
  extractBalanceStatementRows,
  runBalanceCheck,
  summarizeBalanceCheckResults
} = require('../../src/main-process/balance-check');

const ROOT = path.join(__dirname, '..', '..');
const CHANNEL_NAME = 'CITI-GB';
const CURRENCY_MAPPING_FILE_NAME = '币种映射表.xlsx';
const TARGET_FIELDS = ['Channel', 'BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance'];
const BALANCE_CHECK_TARGET_FIELDS = ['MerchantId', 'Currency', 'BillDate', 'Balance'];
const BALANCE_HEADERS = ['日期', '账户', '币别', '日终余额'];
const DETAIL_HEADERS = ['交易日期', '账号', '币种', '收入', '支出', '余额'];

let passed = 0;
let failed = 0;
const failures = [];

function assertEq(actual, expected, label) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; return; }
  failed++; failures.push({ label, actual, expected });
}
function assertTrue(cond, label) {
  if (cond) { passed++; return; }
  failed++; failures.push({ label, actual: cond, expected: true });
}

function writeXlsx(filePath, rows) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  XLSX.writeFile(workbook, filePath);
}

function seedRows(storageRoot) {
  return readBalanceSeedRecords(storageRoot, 'CITI')
    .map((record) => [record.merchantId, record.currency, record.billDate, record.endBalance, record.generationMethod, record.templateName])
    .sort((left, right) => `${left[0]}|${left[1]}|${left[2]}`.localeCompare(`${right[0]}|${right[1]}|${right[2]}`));
}

function createGeneration(storageRoot, outputDir) {
  let sequence = 0;
  return createStatementGenerationHelpers({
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

function readBalanceSheet(filePath) {
  const workbook = XLSX.readFile(filePath, { raw: true });
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true });
  const header = rows[0];
  const index = (name) => header.indexOf(name);
  return rows.slice(1).map((row) => {
    const { y, m, d } = XLSX.SSF.parse_date_code(row[index('账单日期')]);
    return [row[index('银行账号')], row[index('币种')], `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, row[index('期末余额')]];
  });
}

// 与主进程 buildBalanceCheckMappedRows / buildBalanceCheckSession 同口径：模板映射 → 按余额账单读法做行映射
//   （渠道账户映射、币种映射表）→ 余额账单行。返回 { rows, mappedRows }。
function readBalanceStatement(database, templateId, filePath, { currencyBigAccountMapping = null } = {}) {
  const payload = database.getTemplateMappings(templateId);
  const template = payload.template;
  const mappingByField = Object.fromEntries(payload.mappings
    .filter((item) => item.mappedField && BALANCE_CHECK_TARGET_FIELDS.includes(item.templateField))
    .map((item) => [item.templateField, item.mappedField]));
  const accountMappingByBankId = database.listEffectiveAccountMappings(template).reduce((accumulator, mapping) => {
    accumulator[mapping.bankAccountId] = {
      clearingAccountId: mapping.clearingAccountId, noCurrency: Boolean(mapping.noCurrency), currency: mapping.currency || ''
    };
    return accumulator;
  }, {});
  const mappedRows = buildMappedRows({
    inputFilePath: filePath,
    orderedTargetFields: BALANCE_CHECK_TARGET_FIELDS.slice(),
    mappingByField,
    accountMappingByBankId,
    currencyMappings: mappingByField.Currency ? loadCurrencyMappings(path.join(ROOT, 'assets', CURRENCY_MAPPING_FILE_NAME)) : [],
    expectedSourceHeaders: template.headers,
    currencyBigAccountMapping,
    balanceStatement: true
  });
  const rows = extractBalanceStatementRows({
    mappedRows,
    ownerName: resolveStatementOutputName(template),
    fileName: path.basename(filePath),
    // 与主进程一致：币种须是币种映射表里的代码（模板没有映射 Currency 时同样读取映射表）
    currencyCodes: loadCurrencyMappings(path.join(ROOT, 'assets', CURRENCY_MAPPING_FILE_NAME)).map((mapping) => mapping.englishCode)
  });
  return { rows, mappedRows };
}

function importBalanceStatement(database, templateId, filePath) {
  return readBalanceStatement(database, templateId, filePath).rows;
}

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-balance-check-'));
  const storageRoot = path.join(dir, 'storage');
  const outputDir = path.join(dir, 'exports');
  fs.mkdirSync(storageRoot, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  let database = null;
  try {
    // ===== Step 1：主库——渠道、明细账单子模板、余额账单子模板、渠道账户映射 =====
    database = new AppDatabase(path.join(dir, 'tool-data.sqlite'));
    database.init();
    const define = (name, headers) => database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers });
    const map = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: [mappedField] });
    const detailTemplate = define(CHANNEL_NAME, DETAIL_HEADERS);
    const channelId = database.saveMappings(detailTemplate.id, [
      map('BillDate', '交易日期'), map('MerchantId', '账号'), map('Currency', '币种'),
      map('Credit Amount', '收入'), map('Debit Amount', '支出'), map('Balance', '余额')
    ], [], [], undefined, null, { channelAssignment: { mode: 'create' } }).channelAssignment.channelId;
    const balanceTemplate = define(`${CHANNEL_NAME}-余额账单`, BALANCE_HEADERS);
    database.saveMappings(balanceTemplate.id, [
      map('Balance', '日终余额'), map('BillDate', '日期'), map('MerchantId', '账户'), map('Currency', '币别')
    ], [], [], undefined, null, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
    database.saveAccountMappings({ channelId }, [{ bankAccountId: '001-AAA', clearingAccountId: 'M001', noCurrency: false, currency: '' }]);

    assertEq(database.listTemplates().map((item) => [item.name, item.templateType, item.channelName]).sort(([left], [right]) => left.localeCompare(right)), [
      [CHANNEL_NAME, 'detail', CHANNEL_NAME], [`${CHANNEL_NAME}-余额账单`, 'balance', CHANNEL_NAME]
    ], 'Step1.模板类型随渠道子模板保存');
    assertEq(database.listTemplateBundleEntries().map((entry) => [entry.name, entry.templateType || null]).sort(([left], [right]) => left.localeCompare(right)), [
      [CHANNEL_NAME, null], [`${CHANNEL_NAME}-余额账单`, 'balance']
    ], 'Step1.模板包条目只有余额账单模板带类型');
    // 重新打开主库：类型保留
    const dbPath = database.dbPath;
    database.close();
    database = new AppDatabase(dbPath);
    database.init();
    assertEq(database.getTemplate(balanceTemplate.id).templateType, 'balance', 'Step1.重启后模板类型保留');
    assertEq(resolveStatementOutputName(database.getTemplate(balanceTemplate.id)), CHANNEL_NAME, 'Step1.余额账单模板的输出身份为渠道名');

    // ===== Step 2：余额管理已有记录与余额附加值 =====
    const seed = (merchantId, currency, billDate, endBalance, generationMethod) => upsertBalanceSeedRecord(storageRoot, {
      templateName: CHANNEL_NAME, merchantId, currency, billDate, endBalance, generationMethod, overwrite: true
    });
    seed('M001', 'USD', '2026-11-24', 120500.25, '账单里的余额');   // 含附加值 500，银行原值 120000.25
    seed('M001', 'USD', '2026-11-25', 119000, '人工录入');
    seed('M002', 'SGD', '2026-11-26', 8800, '通过发生额计算');       // 该账号没有附加值
    writeBalanceAdjustments(storageRoot, 'CITI', [
      { merchantId: 'M001', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 500, remark: '集成验证', templateName: CHANNEL_NAME }
    ]);
    const seedsBefore = seedRows(storageRoot);

    // ===== Step 3：真实余额账单 xlsx → 行映射（账户映射）→ 合并 =====
    const balanceFile = path.join(dir, 'CITI余额账单.xlsx');
    writeXlsx(balanceFile, [
      BALANCE_HEADERS,
      ['2026-11-24', '001-AAA', 'USD', 120000.25],    // 经账户映射 → M001；与生成记录扣回附加值后一致
      ['2026-11-25', 'M001', 'USD', '119,000.50'],    // 与人工录入 119000 不一致，差 0.5
      ['2026-11-26', 'M001', 'USD', 121300.5],        // 余额管理缺失 → 补入
      ['2026-11-26', 'M002', 'SGD', 8800],            // 一致（无附加值）
      ['2026-11-26', 'M002', 'SGD', 8800],            // 同日相同余额 → 合并
      ['2026-11-27', 'M002', 'SGD', 100],             // 同日不同余额 → 都无法校验
      ['2026-11-27', 'M002', 'SGD', 200],
      ['2026-11-27', '', 'USD', 5],                   // 缺账号
      ['2026-11-28', 'M003', 'USD', 0]                // 余额为 0 也是有效余额 → 补入
    ]);
    const statementRows = importBalanceStatement(database, balanceTemplate.id, balanceFile);
    assertEq(statementRows.map((row) => [row.rowNumber, row.merchantId, row.currency, row.billDate, row.balance, row.invalidReason]), [
      [2, 'M001', 'USD', '2026-11-24', 120000.25, ''],
      [3, 'M001', 'USD', '2026-11-25', 119000.5, ''],
      [4, 'M001', 'USD', '2026-11-26', 121300.5, ''],
      [5, 'M002', 'SGD', '2026-11-26', 8800, ''],
      [6, 'M002', 'SGD', '2026-11-26', 8800, ''],
      [7, 'M002', 'SGD', '2026-11-27', 100, ''],
      [8, 'M002', 'SGD', '2026-11-27', 200, ''],
      [9, '', 'USD', '2026-11-27', 5, '缺账号'],
      [10, 'M003', 'USD', '2026-11-28', 0, '']
    ], 'Step3.余额账单按模板映射读取，账号经渠道账户映射换成 MerchantId，行号为源文件行号');
    assertTrue(statementRows.every((row) => row.ownerName === CHANNEL_NAME), 'Step3.归属为渠道名');

    // ===== Step 4：比对并补缺失 =====
    const first = runBalanceCheck({ items: consolidateBalanceStatementRows(statementRows), storageRoot });
    assertEq(first.results.map((result) => [result.merchantId, result.billDate, result.status, result.seedBalance, result.seedGenerationMethod, result.adjustment, result.difference, result.rowNumber]), [
      ['M001', '2026-11-24', '一致', 120500.25, '明细账单里的余额', 500, 0, '2'],
      ['M001', '2026-11-25', '不一致', 119000, '人工录入', null, 0.5, '3'],
      ['M001', '2026-11-26', '余额管理缺失，已补入', null, '', null, null, '4'],
      ['M002', '2026-11-26', '一致', 8800, '通过发生额计算', 0, 0, '5-6'],
      ['M002', '2026-11-27', '无法校验', null, '', null, null, '7'],
      ['M002', '2026-11-27', '无法校验', null, '', null, null, '8'],
      ['', '2026-11-27', '无法校验', null, '', null, null, '9'],
      ['M003', '2026-11-28', '余额管理缺失，已补入', null, '', null, null, '10']
    ], 'Step4.逐条比对结果');
    assertEq(summarizeBalanceCheckResults(first.results), { total: 8, matched: 2, mismatched: 1, added: 2, invalid: 3 }, 'Step4.汇总');
    assertEq(first.written.map((record) => [record.merchantId, record.currency, record.billDate, record.endBalance, record.generationMethod]), [
      ['M001', 'USD', '2026-11-26', 121300.5, '余额账单'], ['M003', 'USD', '2026-11-28', 0, '余额账单']
    ], 'Step4.只补入缺失的两条');
    assertEq(seedRows(storageRoot), [
      ...seedsBefore,
      ['M001', 'USD', '2026-11-26', 121300.5, '余额账单', CHANNEL_NAME],
      ['M003', 'USD', '2026-11-28', 0, '余额账单', CHANNEL_NAME]
    ].sort((left, right) => `${left[0]}|${left[1]}|${left[2]}`.localeCompare(`${right[0]}|${right[1]}|${right[2]}`)),
    'Step4.已有记录原样保留（不一致的也不改），补入的记录生成方式为余额账单、归属渠道名');
    const rawSeedFile = JSON.parse(fs.readFileSync(path.join(storageRoot, 'balance-seeds', 'CITI.json'), 'utf8'));
    assertEq(rawSeedFile.filter((record) => record['生成方式'] === '余额账单').length, 2, 'Step4.余额文件里的生成方式为持久化值「余额账单」');

    // 重复运行：不重复写入、不覆盖，已补入的按一致处理
    const seedsAfterFirst = seedRows(storageRoot);
    const second = runBalanceCheck({ items: consolidateBalanceStatementRows(statementRows), storageRoot });
    assertEq(summarizeBalanceCheckResults(second.results), { total: 8, matched: 4, mismatched: 1, added: 0, invalid: 3 }, 'Step4.重复运行幂等');
    assertEq([second.written.length, seedRows(storageRoot)], [0, seedsAfterFirst], 'Step4.重复运行不写入');

    // ===== Step 5：结果 Excel 写出与回读 =====
    const resultPath = path.join(outputDir, '余额校验结果.xlsx');
    writeWorkbookRows({ rows: buildBalanceCheckSheetRows(first.results), outputFilePath: resultPath, sheetName: BALANCE_CHECK_SHEET_NAME });
    const resultWorkbook = XLSX.readFile(resultPath, { raw: true });
    assertEq(resultWorkbook.SheetNames, [BALANCE_CHECK_SHEET_NAME], 'Step5.单个工作表');
    const resultRows = XLSX.utils.sheet_to_json(resultWorkbook.Sheets[BALANCE_CHECK_SHEET_NAME], { header: 1, raw: true, defval: '' });
    assertEq(resultRows[0], BALANCE_CHECK_RESULT_HEADERS, 'Step5.表头');
    assertEq(resultRows[1], [CHANNEL_NAME, 'M001', 'USD', '2026-11-24', 120000.25, 120500.25, '明细账单里的余额', 500, 0, '一致',
      '余额管理余额已含余额附加值 500，按扣回后的 120000.25 比对', 'CITI余额账单.xlsx', '2'], 'Step5.一致行（含附加值说明）');
    assertEq(resultRows[2].slice(4, 10), [119000.5, 119000, '人工录入', '', 0.5, '不一致'], 'Step5.不一致行的金额为数值');
    assertEq([resultRows[3][9], resultRows[5][9], resultRows[5][10], resultRows[7][10]], [
      '余额管理缺失，已补入', '无法校验', '余额账单内不一致：同一账号、币种、日期有多个不同余额（第 7-8 行）', '缺账号'
    ], 'Step5.补入与无法校验的说明');
    assertEq(resultRows.length, 9, 'Step5.结果行数 = 表头 + 8 条');

    // ===== Step 6：补入的「余额账单」记录作上一日余额与断档锚点，按银行原值、不扣回附加值 =====
    //   M001：种子 11-24（生成）、11-25（人工）、11-26（余额账单 121300.5）。明细从 11-27 起：
    //   起点取 11-26 的余额账单记录原值 121300.5（不扣回 500），11-27 账单余额 121400.5 = 121300.5 + 100 校验通过；
    //   输出叠加附加值 500 → 121900.5。
    const detailFile = path.join(dir, 'CITI明细.xlsx');
    writeXlsx(detailFile, [
      DETAIL_HEADERS,
      ['2026-11-27', 'M001', 'USD', 100, '', 121400.5],
      ['2026-11-28', 'M001', 'USD', '', 50, 121350.5]
    ]);
    const detailPayload = database.getTemplateMappings(detailTemplate.id);
    const detailMappingByField = Object.fromEntries(detailPayload.mappings.filter((item) => item.mappedField).map((item) => [item.templateField, item.mappedField]));
    const detailRows = buildMappedRows({
      inputFilePath: detailFile,
      orderedTargetFields: TARGET_FIELDS,
      mappingByField: detailMappingByField,
      expectedSourceHeaders: detailPayload.template.headers
    });
    const config = {
      template: detailPayload.template,
      outputName: resolveStatementOutputName(detailPayload.template),
      mappingByTargetField: detailMappingByField,
      balanceRequested: true,
      balanceMode: 'statement'
    };
    const generation = createGeneration(storageRoot, outputDir);
    const generated = generation.generateStatementFiles({
      config,
      preparedBatch: generation.buildPreparedStatementBatchFromEntries({ config, fileEntries: [{ filePath: detailFile, detailRows }] })
    });
    assertTrue(Boolean(generated.balance && generated.balance.filePath), `Step6.以余额账单记录为起点生成余额账单（warnings=${JSON.stringify((generated.warnings || []).map((item) => item.type))}）`);
    if (generated.balance && generated.balance.filePath) {
      assertEq(readBalanceSheet(generated.balance.filePath), [
        ['M001', 'USD', '2026-11-27', 121900.5], ['M001', 'USD', '2026-11-28', 121850.5]
      ], 'Step6.输出余额 = 余额账单原值起点 + 发生额 + 余额附加值（附加值只叠加一次）');
    }
    assertEq(seedRows(storageRoot).filter((row) => row[0] === 'M001' && row[2] >= '2026-11-26').map((row) => [row[2], row[3], row[4]]), [
      ['2026-11-26', 121300.5, '余额账单'], ['2026-11-27', 121900.5, '账单里的余额'], ['2026-11-28', 121850.5, '账单里的余额']
    ], 'Step6.生成后回写的种子含附加值，余额账单记录保持原值');

    // 生成之后再做一次余额校验：11-27 的银行原值 121400.5 与生成记录（扣回附加值后）一致
    const recheckFile = path.join(dir, 'CITI余额账单-复核.xlsx');
    writeXlsx(recheckFile, [BALANCE_HEADERS, ['2026-11-27', 'M001', 'USD', 121400.5], ['2026-11-28', '001-AAA', 'USD', 121350.5]]);
    const recheck = runBalanceCheck({
      items: consolidateBalanceStatementRows(importBalanceStatement(database, balanceTemplate.id, recheckFile)), storageRoot
    });
    assertEq(recheck.results.map((result) => [result.billDate, result.status, result.seedBalance, result.adjustment]), [
      ['2026-11-27', '一致', 121900.5, 500], ['2026-11-28', '一致', 121850.5, 500]
    ], 'Step6.生成的余额与银行余额账单按原值口径一致');

    // ===== Step 7：读入时的校验——不能确认的余额、日期、币种、账号不补入 =====
    const strictFile = path.join(dir, 'CITI余额账单-读入校验.xlsx');
    writeXlsx(strictFile, [
      BALANCE_HEADERS,
      ['2026-11-29', 'M010', 'USD', '(1,200.50)'],   // 会计写法的负数：按负数读，不读成正数
      ['2026-11-29', 'M011', 'USD', '1e3'],          // 科学计数法：不猜（明细清洗会读成 13）
      ['02/30/2026', 'M012', 'USD', 5],              // 不存在的日期：不滚入 3 月 2 日
      ['2026-11-29', 'M013', '未知币种', 5],          // 币种映射表里没有
      ['2026-11-29', 'M014', '美元', 7]               // 经币种映射表规范化为 USD
    ]);
    const strict = readBalanceStatement(database, balanceTemplate.id, strictFile);
    assertEq(strict.rows.map((row) => [row.rowNumber, row.merchantId, row.currency, row.billDate, row.balance, row.invalidReason]), [
      [2, 'M010', 'USD', '2026-11-29', -1200.5, ''],
      [3, 'M011', 'USD', '2026-11-29', null, '余额写法无法确认（原文「1e3」）'],
      [4, 'M012', 'USD', '02/30/2026', 5, '日期无效（原文「02/30/2026」）'],
      [5, 'M013', '未知币种', '2026-11-29', 5, '币种「未知币种」未在币种映射表中匹配到唯一币种'],
      [6, 'M014', 'USD', '2026-11-29', 7, '']
    ], 'Step7.余额按源值解析，不存在的日期、未匹配的币种记为无法校验');
    const strictRun = runBalanceCheck({ items: consolidateBalanceStatementRows(strict.rows), storageRoot });
    assertEq(strictRun.results.map((result) => [result.merchantId, result.status]), [
      ['M010', '余额管理缺失，已补入'], ['M011', '无法校验'], ['M012', '无法校验'], ['M013', '无法校验'], ['M014', '余额管理缺失，已补入']
    ], 'Step7.只有能确认的两行补入');
    assertEq(seedRows(storageRoot).filter((row) => /^M01\d$/.test(row[0])).map((row) => [row[0], row[1], row[2], row[3]]), [
      ['M010', 'USD', '2026-11-29', -1200.5], ['M014', 'USD', '2026-11-29', 7]
    ], 'Step7.余额文件里没有 3 月 2 日、未知币种、13 这样的记录');

    // 数值格式的长账号（.xls 里只有近似值）：无法核对原值，不补入
    const longAccountFile = path.join(dir, 'CITI余额账单-长账号.xls');
    const longBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(longBook, XLSX.utils.aoa_to_sheet([
      BALANCE_HEADERS, ['2026-11-29', 6222000000000000123, 'USD', 5], ['2026-11-29', 'M015', 'USD', 6]
    ]), 'Sheet1');
    XLSX.writeFile(longBook, longAccountFile, { bookType: 'biff8' });
    const longRows = importBalanceStatement(database, balanceTemplate.id, longAccountFile);
    assertEq(longRows.map((row) => [row.rowNumber, /长数字超出可精确读取的位数/.test(row.invalidReason), row.invalidReason === '']), [
      [2, true, false], [3, false, true]
    ], 'Step7.数值格式的长账号记为无法校验，其余行照常');

    // 汇总标签之后还有内容：读取在汇总行停止，位置与其后的行号带出（主进程据此整份拒绝）；汇总行在表尾时不受影响
    const summaryFile = path.join(dir, 'CITI余额账单-汇总行.xlsx');
    writeXlsx(summaryFile, [
      BALANCE_HEADERS, ['2026-11-29', 'M016', 'USD', 1], ['总收入笔数', '', '', 3], ['总支出金额', '', '', 4], ['2026-11-29', 'M017', 'USD', 2]
    ]);
    const summaryRead = readBalanceStatement(database, balanceTemplate.id, summaryFile);
    assertEq([summaryRead.rows.map((row) => row.merchantId), summaryRead.mappedRows.summaryBreak], [
      ['M016'], { rowNumber: 3, trailingRowNumbers: [5], trailingLabelRows: [{ rowNumber: 4, labelText: '总支出金额' }], labelText: '总收入笔数' }
    ], 'Step7.汇总行之后还有余额行：带出汇总行位置、第一列原文与未读取的行号');
    const tailSummaryFile = path.join(dir, 'CITI余额账单-表尾汇总.xlsx');
    writeXlsx(tailSummaryFile, [BALANCE_HEADERS, ['2026-11-29', 'M016', 'USD', 1], ['总收入笔数', '', '', 3], ['总支出金额', '', '', 4]]);
    assertEq(readBalanceStatement(database, balanceTemplate.id, tailSummaryFile).mappedRows.summaryBreak,
      { rowNumber: 3, trailingRowNumbers: [], trailingLabelRows: [{ rowNumber: 4, labelText: '总支出金额' }], labelText: '总收入笔数' },
      'Step7.汇总行在表尾：其后只有汇总标签行');
    // 表尾一条完整的余额，第一列（日期列）恰好写成带汇总标签字样的备注：读取同样在此停止，第一列原文带出，主进程据此整份拒绝
    //   （release/v3.2.24 Codex 审查第 1 轮 P1，见 balance-check isStandaloneSummaryLabel）
    const remarkFile = path.join(dir, 'CITI余额账单-备注带标签.xlsx');
    writeXlsx(remarkFile, [BALANCE_HEADERS, ['2026-11-29', 'M016', 'USD', 1], ['本月总收入金额调整', 'M018', 'USD', 120]]);
    assertEq(readBalanceStatement(database, balanceTemplate.id, remarkFile).mappedRows.summaryBreak,
      { rowNumber: 3, trailingRowNumbers: [], trailingLabelRows: [], labelText: '本月总收入金额调整' }, 'Step7.备注带汇总标签字样：带出第一列原文');
    // 首个汇总行之后，第一列是带汇总标签字样的备注、其余列是完整余额的行：单独记出第一列原文，主进程按不是单独汇总标签的
    //   行整份拒绝（release/v3.2.24 Codex 审查第 2 轮 P1）
    const laterRemarkFile = path.join(dir, 'CITI余额账单-汇总后备注带标签.xlsx');
    writeXlsx(laterRemarkFile, [BALANCE_HEADERS, ['2026-11-29', 'M016', 'USD', 1], ['总收入金额：12', '', '', ''], ['本月总收入金额调整', 'M019', 'USD', 99]]);
    assertEq(readBalanceStatement(database, balanceTemplate.id, laterRemarkFile).mappedRows.summaryBreak,
      { rowNumber: 3, trailingRowNumbers: [], trailingLabelRows: [{ rowNumber: 4, labelText: '本月总收入金额调整' }], labelText: '总收入金额：12' },
      'Step7.汇总行之后备注带标签字样的余额行：单独记出第一列原文');
    assertEq(strict.mappedRows.summaryBreak, null, 'Step7.没有汇总行');

    // 余额账单没有币种列：Currency 不映射，币种取账户映射里该账户号的无币种兜底币种；取不到的行缺币种
    const noCurrencyTemplate = define(`${CHANNEL_NAME}-余额账单无币种`, ['记账日', '账号', '余额']);
    database.saveMappings(noCurrencyTemplate.id, [
      map('Balance', '余额'), map('BillDate', '记账日'), map('MerchantId', '账号')
    ], [], [], undefined, null, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
    database.saveAccountMappings({ channelId }, [
      { bankAccountId: '001-AAA', clearingAccountId: 'M001', noCurrency: false, currency: '' },
      { bankAccountId: '002-BBB', clearingAccountId: 'M030', noCurrency: true, currency: 'HKD' }
    ]);
    const noCurrencyFile = path.join(dir, 'CITI余额账单-无币种.xlsx');
    writeXlsx(noCurrencyFile, [['记账日', '账号', '余额'], ['2026-11-29', '002-BBB', 55], ['2026-11-29', 'M031', 66]]);
    assertEq(importBalanceStatement(database, noCurrencyTemplate.id, noCurrencyFile).map((row) => [row.merchantId, row.currency, row.balance, row.invalidReason]), [
      ['M030', 'HKD', 55, ''], ['M031', '', 66, '缺币种']
    ], 'Step7.没有币种列时取账户映射的兜底币种');

    // ===== Step 8：原值不明的单元格、只由字母组成的币种、存不下的位数——不放行、不走兜底 =====
    // 只由字母组成的币种写法在行映射里不查表：ZZZ、US Dollars 不是币种映射表里的代码；小写 usd 统一成 USD（不另补一条）
    const letterFile = path.join(dir, 'CITI余额账单-字母币种.xlsx');
    writeXlsx(letterFile, [
      BALANCE_HEADERS,
      ['2026-11-30', 'M040', 'ZZZ', 1], ['2026-11-30', 'M041', 'US Dollars', 2], ['2026-11-30', 'M042', 'usd', 3],
      ['2026-11-30', 'M043', 'USD', '100000000000000.01'], ['2026-11-30', 'M043', 'USD', '100000000000000.02']
    ]);
    const letterRows = importBalanceStatement(database, balanceTemplate.id, letterFile);
    assertEq(letterRows.map((row) => [row.merchantId, row.currency, row.balance, row.invalidReason]), [
      ['M040', 'ZZZ', 1, '币种「ZZZ」不是币种映射表里的币种代码'],
      ['M041', 'US Dollars', 2, '币种「US Dollars」不是币种映射表里的币种代码'],
      ['M042', 'USD', 3, ''],
      ['M043', 'USD', null, '余额超出可精确保存的位数（原文「100000000000000.01」）'],
      ['M043', 'USD', 100000000000000.02, '']
    ], 'Step8.币种须是映射表里的代码；数值存不下的余额（…00.01 会存成 …00.02）不取');
    upsertBalanceSeedRecord(storageRoot, {
      templateName: CHANNEL_NAME, merchantId: 'M042', currency: 'USD', billDate: '2026-11-30', endBalance: 3, generationMethod: '人工录入'
    });
    const letterRun = runBalanceCheck({ items: consolidateBalanceStatementRows(letterRows), storageRoot });
    assertEq(letterRun.results.map((result) => result.status), ['无法校验', '无法校验', '一致', '无法校验', '无法校验'],
      'Step8.小写 usd 与已有的 USD 记录比对，不另补一条');
    assertEq(letterRun.written.length, 0, 'Step8.字母币种没有补入；与无法确认的行同账号同日的余额也不补入');
    assertEq(letterRun.results[4].note, '余额账单内同一账号、币种、日期另有无法确认的行（第 5 行），无法确定以哪个余额为准', 'Step8.同键另有无法确认的行');

    // 币种单元格是 Excel 错误值，账号又配了无币种兜底币种：不能当成「没填」取兜底币种
    const errorTemplate = define(`${CHANNEL_NAME}-余额账单错误值`, ['记账日期', '账户号', '币种代码', '期末余额']);
    database.saveMappings(errorTemplate.id, [
      map('Balance', '期末余额'), map('BillDate', '记账日期'), map('MerchantId', '账户号'), map('Currency', '币种代码')
    ], [], [], undefined, null, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
    const errorFile = path.join(dir, 'CITI余额账单-错误值.xlsx');
    const errorSheet = XLSX.utils.aoa_to_sheet([
      ['记账日期', '账户号', '币种代码', '期末余额'], ['2026-11-30', '002-BBB', '', 8], ['2026-11-30', '002-BBB', '', 9]
    ]);
    errorSheet.C2 = { t: 'e', v: 0x2A, w: '#N/A' };
    const errorBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(errorBook, errorSheet, 'Sheet1');
    XLSX.writeFile(errorBook, errorFile);
    assertEq(importBalanceStatement(database, errorTemplate.id, errorFile).map((row) => [row.rowNumber, row.merchantId, row.invalidReason]), [
      [2, 'M030', '币种无法确认：单元格是 Excel 错误值（#N/A）'], [3, 'M030', '']
    ], 'Step8.币种是 Excel 错误值的行记为无法校验，真正没填的行才取兜底币种');

    // 网页表格另存的 .xls：读取库把 001234 推断成 1234、把 1e3 推断成 1000——按单元格原文取值
    const htmlFile = path.join(dir, 'CITI余额账单-网页表格.xls');
    fs.writeFileSync(htmlFile, '<html><body><table>'
      + '<tr><td>日期</td><td>账户</td><td>币别</td><td>日终余额</td></tr>'
      + '<tr><td>2026-11-30</td><td>001234</td><td>USD</td><td>1e3</td></tr>'
      + '<tr><td>2026-11-30</td><td>001235</td><td>USD</td><td>1,234.50</td></tr>'
      + '</table></body></html>', 'utf8');
    assertEq(importBalanceStatement(database, balanceTemplate.id, htmlFile).map((row) => [row.merchantId, row.billDate, row.balance, row.invalidReason]), [
      ['001234', '2026-11-30', null, '余额写法无法确认（原文「1e3」）'],
      ['001235', '2026-11-30', 1234.5, '']
    ], 'Step8.网页表格按单元格原文取账号与余额（保留前导 0，科学计数法不猜）');
    // release/v3.2.24（Codex 审查第 3 轮，B173）：余额校验导入只收 xlsx 与带 UTF-8 BOM 的 csv（主进程 matchBalanceCheckFiles 在识别
    //   模板前按内容核对）；网页表格、二进制 xls、无 BOM 的 csv 提示另存为 xlsx。上面按读取层核对的网页表格在导入时整份拒绝
    const formatOf = (filePath) => classifyBalanceStatementSource(filePath);
    const bomCsv = path.join(dir, 'CITI余额账单-带BOM.csv');
    fs.writeFileSync(bomCsv, '\uFEFF日期,账户,币别,日终余额\n2026-11-30,M050,USD,5\n', 'utf8');
    const plainCsv = path.join(dir, 'CITI余额账单-无BOM.csv');
    fs.writeFileSync(plainCsv, '日期,账户,币别,日终余额\n2026-11-30,M050,USD,5\n', 'utf8');
    const biffFile = path.join(dir, 'CITI余额账单-二进制.xls');
    const biffBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(biffBook, XLSX.utils.aoa_to_sheet([['日期', '账户', '币别', '日终余额']]), 'S');
    XLSX.writeFile(biffBook, biffFile, { bookType: 'biff8' });
    assertEq([htmlFile, biffFile, plainCsv, bomCsv].map((filePath) => formatOf(filePath)), [
      { supported: false, reason: 'format' }, { supported: false, reason: 'format' },
      { supported: false, reason: 'csv-no-bom' }, { supported: true, kind: 'csv' }
    ], 'Step8.余额校验导入只收 xlsx 与带 UTF-8 BOM 的 csv：网页表格、二进制 xls、无 BOM 的 csv 不收');

    // 编码有损的 CSV：两个不同的账号都读成替换字符，不能按同一个账号合并
    const lossyFile = path.join(dir, 'CITI余额账单-编码有损.csv');
    fs.writeFileSync(lossyFile, Buffer.concat([
      Buffer.from('日期,账户,币别,日终余额\n2026-11-30,', 'utf8'), Buffer.from([0xD5, 0xCB]), Buffer.from(',USD,5\n2026-11-30,', 'utf8'),
      Buffer.from([0xBB, 0xA7]), Buffer.from(',USD,6\n2026-11-30,M044,USD,7\n', 'utf8')
    ]));
    assertEq(importBalanceStatement(database, balanceTemplate.id, lossyFile).map((row) => [row.rowNumber, /^账号无法确认：单元格含无法识别的字符/.test(row.invalidReason), row.invalidReason === '']), [
      [2, true, false], [3, true, false], [4, false, true]
    ], 'Step8.编码有损的账号记为无法校验');

    // MerchantId 按币种取大账号：币种没有维护大账号的行逐行记为无法校验，其余行照常（明细账单仍整批阻断）
    const currencyOnlyTemplate = define(`${CHANNEL_NAME}-余额账单按币种`, ['余额日期', '币种', '可用余额']);
    const currencyOnlyFile = path.join(dir, 'CITI余额账单-按币种.xlsx');
    writeXlsx(currencyOnlyFile, [['余额日期', '币种', '可用余额'], ['2026-11-30', 'USD', 11], ['2026-11-30', 'EUR', 12]]);
    const currencyOnlyMapped = buildMappedRows({
      inputFilePath: currencyOnlyFile,
      orderedTargetFields: BALANCE_CHECK_TARGET_FIELDS.slice(),
      mappingByField: { Balance: '可用余额', BillDate: '余额日期', MerchantId: MERCHANT_ID_CURRENCY_ONLY_MARKER, Currency: '币种' },
      accountMappingByBankId: {},
      currencyMappings: loadCurrencyMappings(path.join(ROOT, 'assets', CURRENCY_MAPPING_FILE_NAME)),
      expectedSourceHeaders: currencyOnlyTemplate.headers,
      currencyBigAccountMapping: { templateName: currencyOnlyTemplate.name, pairs: [{ currency: 'USD', merchantId: 'M050' }] },
      balanceStatement: true
    });
    assertEq(extractBalanceStatementRows({ mappedRows: currencyOnlyMapped, ownerName: CHANNEL_NAME, fileName: '按币种.xlsx' })
      .map((row) => [row.merchantId, row.currency, row.balance, row.invalidReason]), [
      ['M050', 'USD', 11, ''], ['', 'EUR', 12, '币种「EUR」未在模板【映射管理】中维护对应的大账号']
    ], 'Step8.按币种取大账号：未维护的币种只影响所在行');
    let detailBlocked = '';
    try {
      buildMappedRows({
        inputFilePath: currencyOnlyFile,
        orderedTargetFields: BALANCE_CHECK_TARGET_FIELDS.slice(),
        mappingByField: { Balance: '可用余额', BillDate: '余额日期', MerchantId: MERCHANT_ID_CURRENCY_ONLY_MARKER, Currency: '币种' },
        accountMappingByBankId: {},
        currencyMappings: loadCurrencyMappings(path.join(ROOT, 'assets', CURRENCY_MAPPING_FILE_NAME)),
        expectedSourceHeaders: currencyOnlyTemplate.headers,
        currencyBigAccountMapping: { templateName: currencyOnlyTemplate.name, pairs: [{ currency: 'USD', merchantId: 'M050' }] }
      });
    } catch (error) {
      detailBlocked = error.code;
    }
    assertEq(detailBlocked, 'CURRENCY_BIG_ACCOUNT_UNMAPPED', 'Step8.明细账单的整批阻断不变');

    // ===== Step 9（Codex 审查第 3 轮）：单元格的数值与显示、只有错误值的行、逻辑取值、还原后的文本 =====
    // 数值账号按数字格式显示的文本与数值不同（1234 按 000000 显示为 001234）：无法确认账号；只差千分位的照常。
    // 数值余额超过 15 位有效数字（工作表里的 100000000000000.01 读出来已是 …00.02）：无法确认原值
    const formatFile = path.join(dir, 'CITI余额账单-数字格式.xlsx');
    const formatSheet = XLSX.utils.aoa_to_sheet([
      BALANCE_HEADERS,
      ['2026-12-01', 1234, 'USD', 1], ['2026-12-01', 1234567, 'USD', 2],
      ['2026-12-01', 'M060', 'USD', 100000000000000.02], ['2026-12-01', 'M061', 'USD', 1234.5]
    ]);
    formatSheet.B2.z = '000000';
    formatSheet.B3.z = '#,##0';
    const formatBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(formatBook, formatSheet, 'Sheet1');
    XLSX.writeFile(formatBook, formatFile);
    assertEq(importBalanceStatement(database, balanceTemplate.id, formatFile).map((row) => [row.rowNumber, row.merchantId, row.invalidReason]), [
      [2, '1234', '账号无法确认：账号单元格是数值 1234，按数字格式显示为「001234」，无法确认账号原文（请把该列设为文本格式后重新导入）'],
      [3, '1234567', ''],
      [4, 'M060', '余额无法确认：单元格的数值超过 Excel 可精确保存的 15 位有效数字，无法确认原值'],
      [5, 'M061', '']
    ], 'Step9.数值账号的显示格式、数值余额的有效位数');

    // 只有 Excel 错误值的行：汇总行之前的记为无法校验，汇总行之后的算「还有内容」（整份拒绝），不当成空行略过
    const errorRowFile = path.join(dir, 'CITI余额账单-错误值行.xlsx');
    const errorRowSheet = XLSX.utils.aoa_to_sheet([
      BALANCE_HEADERS, ['2026-12-01', 'M062', 'USD', 5], ['', '', '', ''], ['总收入笔数', '', '', ''], ['', '', '', '']
    ]);
    errorRowSheet.D3 = { t: 'e', v: 0x2A, w: '#N/A' };
    errorRowSheet.D5 = { t: 'e', v: 0x2A, w: '#N/A' };
    const errorRowBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(errorRowBook, errorRowSheet, 'Sheet1');
    XLSX.writeFile(errorRowBook, errorRowFile);
    const errorRowRead = readBalanceStatement(database, balanceTemplate.id, errorRowFile);
    assertEq(errorRowRead.rows.map((row) => [row.rowNumber, /^余额无法确认：单元格是 Excel 错误值（#N\/A）/.test(row.invalidReason)]), [
      [2, false], [3, true]
    ], 'Step9.汇总行之前只有错误值的行记为无法校验');
    assertEq(errorRowRead.mappedRows.summaryBreak && errorRowRead.mappedRows.summaryBreak.trailingRowNumbers, [5],
      'Step9.汇总行之后只有错误值的行算还有内容');

    // 逻辑取值：第一个候补取到值时，后面候补里的错误值不影响；第一个候补是错误值时无法确认
    const logicFile = path.join(dir, 'CITI余额账单-逻辑取值.xlsx');
    const logicSheet = XLSX.utils.aoa_to_sheet([
      [...BALANCE_HEADERS, '备用日期'], ['2026-12-01', 'M063', 'USD', 6, ''], ['', 'M064', 'USD', 7, '2026-12-01']
    ]);
    logicSheet.E2 = { t: 'e', v: 0x2A, w: '#N/A' };
    logicSheet.A3 = { t: 'e', v: 0x2A, w: '#N/A' };
    const logicBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(logicBook, logicSheet, 'Sheet1');
    XLSX.writeFile(logicBook, logicFile);
    const logicMapped = buildMappedRows({
      inputFilePath: logicFile,
      orderedTargetFields: BALANCE_CHECK_TARGET_FIELDS.slice(),
      mappingByField: { Balance: '日终余额', BillDate: buildLogicValueToken(['日期', '备用日期']), MerchantId: '账户', Currency: '币别' },
      accountMappingByBankId: {},
      currencyMappings: loadCurrencyMappings(path.join(ROOT, 'assets', CURRENCY_MAPPING_FILE_NAME)),
      expectedSourceHeaders: [...BALANCE_HEADERS, '备用日期'],
      balanceStatement: true
    });
    assertEq(extractBalanceStatementRows({ mappedRows: logicMapped, ownerName: CHANNEL_NAME, fileName: '逻辑取值.xlsx' })
      .map((row) => [row.merchantId, row.billDate, row.invalidReason]), [
      ['M063', '2026-12-01', ''], ['M064', '2026-12-01', '日期无法确认：单元格是 Excel 错误值（#N/A）']
    ], 'Step9.逻辑取值只核对实际查看过的候补');

    // 分隔符文本里 ="…" 还原后的账号同样核对编码有损；账号中间有空格时兜底币种与 MerchantId 取自同一条账户映射
    const formulaCsv = path.join(dir, 'CITI余额账单-文本公式.csv');
    fs.writeFileSync(formulaCsv, Buffer.concat([
      Buffer.from('日期,账户,币别,日终余额\n2026-12-01,="AB', 'utf8'), Buffer.from([0xD5]), Buffer.from('CD",USD,8\n2026-12-01,="M065",USD,9\n', 'utf8')
    ]));
    assertEq(importBalanceStatement(database, balanceTemplate.id, formulaCsv).map((row) => [row.rowNumber, row.merchantId === 'M065', row.invalidReason]), [
      [2, false, '账号无法确认：单元格含无法识别的字符（编码有损）'], [3, true, '']
    ], 'Step9.文本公式还原后的编码有损');
    const spacedFile = path.join(dir, 'CITI余额账单-账号空格.xlsx');
    writeXlsx(spacedFile, [['记账日', '账号', '余额'], ['2026-12-01', '002 -BBB', 10]]);
    assertEq(importBalanceStatement(database, noCurrencyTemplate.id, spacedFile).map((row) => [row.merchantId, row.currency, row.invalidReason]), [
      ['M030', 'HKD', '']
    ], 'Step9.账号中间有空格时兜底币种取自同一条账户映射');

    // ===== Step 10（Codex 审查第 4 轮）：合并单元格、公式与长整数账号的数字格式、数值原文的位数、原生数值、="-12.50" =====
    // 币种格纵向合并：第二行读成空白，不能按账户映射的无币种兜底币种（002-BBB 的兜底为 HKD）当成有效币种——与币种是
    //   Excel 错误值时相同，该行记为无法校验（结果里的币种列照常显示兜底值，说明列写明原因）
    const mergedFile = path.join(dir, 'CITI余额账单-合并币种.xlsx');
    const mergedSheet = XLSX.utils.aoa_to_sheet([BALANCE_HEADERS, ['2026-12-02', '002-BBB', 'EUR', 1], ['2026-12-03', '002-BBB', '', 2]]);
    mergedSheet['!merges'] = [XLSX.utils.decode_range('C2:C3')];
    const mergedBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(mergedBook, mergedSheet, 'Sheet1');
    XLSX.writeFile(mergedBook, mergedFile);
    assertEq(importBalanceStatement(database, balanceTemplate.id, mergedFile).map((row) => [row.rowNumber, row.currency, row.invalidReason]), [
      [2, 'EUR', ''],
      [3, 'HKD', '币种无法确认：单元格在合并单元格里（值只存在合并区域的首格 C2），无法确认这一行的值（请取消合并、在每一行填上值后重新导入）']
    ], 'Step10.合并区域覆盖的币种格不按兜底币种');

    // 公式的缓存结果、按文件原文还原的长整数同样按数字格式核对账号
    const formulaFormatFile = path.join(dir, 'CITI余额账单-公式账号.xlsx');
    const formulaFormatSheet = XLSX.utils.aoa_to_sheet([BALANCE_HEADERS, ['2026-12-02', 0, 'USD', 3], ['2026-12-02', 0, 'USD', 4]]);
    formulaFormatSheet.B2 = { t: 'n', v: 1234, f: '1233+1', z: '000000' };
    formulaFormatSheet.B3 = { t: 'n', v: 12345678901234568, z: '000000000000000000' };
    const formulaFormatBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(formulaFormatBook, formulaFormatSheet, 'Sheet1');
    XLSX.writeFile(formulaFormatBook, formulaFormatFile);
    assertEq(importBalanceStatement(database, balanceTemplate.id, formulaFormatFile).map((row) => [row.rowNumber, /^账号无法确认：账号单元格是数值 \d+，按数字格式显示为「0\d+」/.test(row.invalidReason)]), [
      [2, true], [3, true]
    ], 'Step10.公式缓存值与长整数账号按数字格式核对');

    // 数值原文的位数超过数值能保存的（原文 100000000000000.001 读成 100000000000000）：按原文判定无法确认；
    //   单列映射到数值单元格 0.0000001 按原生数值读取，不当成科学计数法文本
    const literalFile = path.join(dir, 'CITI余额账单-数值原文.xlsx');
    writeXlsx(literalFile, [BALANCE_HEADERS, ['2026-12-02', 'M070', 'USD', 100000000000000], ['2026-12-02', 'M071', 'USD', 0.0000001]]);
    const literalZip = await JSZip.loadAsync(fs.readFileSync(literalFile));
    const sheetXmlPath = Object.keys(literalZip.files).find((name) => /^xl\/worksheets\/sheet1\.xml$/.test(name));
    const sheetXml = await literalZip.file(sheetXmlPath).async('string');
    assertEq(sheetXml.includes('<v>100000000000000</v>'), true, 'Step10.样例工作表里有待改写的数值原文');
    literalZip.file(sheetXmlPath, sheetXml.replace('<v>100000000000000</v>', '<v>100000000000000.001</v>'));
    fs.writeFileSync(literalFile, await literalZip.generateAsync({ type: 'nodebuffer' }));
    assertEq(importBalanceStatement(database, balanceTemplate.id, literalFile).map((row) => [row.merchantId, row.balance, row.invalidReason]), [
      ['M070', 100000000000000, '余额无法确认：单元格的数值原文 100000000000000.001 超出可精确保存的位数（读出为 100000000000000），无法确认原值'],
      ['M071', 0.0000001, '']
    ], 'Step10.数值原文的位数与原生数值');

    // 分隔符文本里的 ="-12.50" 已解包成文本常量，不再判为公式
    const negativeCsv = path.join(dir, 'CITI余额账单-负数文本.csv');
    fs.writeFileSync(negativeCsv, '日期,账户,币别,日终余额\n2026-12-02,M072,USD,="-12.50"\n', 'utf8');
    assertEq(importBalanceStatement(database, balanceTemplate.id, negativeCsv).map((row) => [row.merchantId, row.balance, row.invalidReason]), [
      ['M072', -12.5, '']
    ], 'Step10.="-12.50" 按文本常量读取');

    // 只有错误值、已保留为无法校验的行不再重复计入表头以下的行数
    const errorOnlyFile = path.join(dir, 'CITI余额账单-错误值行计数.xlsx');
    const errorOnlySheet = XLSX.utils.aoa_to_sheet([BALANCE_HEADERS, ['2026-12-02', 'M073', 'USD', 5], ['', '', '', '']]);
    errorOnlySheet.D3 = { t: 'e', v: 0x2A, w: '#N/A' };
    const errorOnlyBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(errorOnlyBook, errorOnlySheet, 'Sheet1');
    XLSX.writeFile(errorOnlyBook, errorOnlyFile);
    const errorOnlyRead = readBalanceStatement(database, balanceTemplate.id, errorOnlyFile);
    assertEq([errorOnlyRead.rows.length, errorOnlyRead.mappedRows.sourceDataRowCount], [2, 2], 'Step10.错误值行只计一次');

    // ===== Step 11（Codex 审查第 5 轮）：SpreadsheetML 2003 的数值账号同样核对数字格式；日志脱敏带账号的原始写法 =====
    const xmlFile = path.join(dir, 'CITI余额账单-xml2003.xls');
    const xmlCell = (type, value, style = '') => `<Cell${style ? ` ss:StyleID="${style}"` : ''}><Data ss:Type="${type}">${value}</Data></Cell>`;
    fs.writeFileSync(xmlFile, [
      '<?xml version="1.0"?>',
      '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
      '<Styles><Style ss:ID="s1"><NumberFormat ss:Format="000000"/></Style></Styles>',
      '<Worksheet ss:Name="Sheet1"><Table>',
      `<Row>${BALANCE_HEADERS.map((header) => xmlCell('String', header)).join('')}</Row>`,
      `<Row>${xmlCell('String', '2026-12-03')}${xmlCell('Number', '1234', 's1')}${xmlCell('String', 'USD')}${xmlCell('Number', '3')}</Row>`,
      `<Row>${xmlCell('String', '2026-12-03')}${xmlCell('String', 'M080')}${xmlCell('String', 'USD')}${xmlCell('Number', '4')}</Row>`,
      '</Table></Worksheet></Workbook>'
    ].join('\n'), 'utf8');
    assertEq(importBalanceStatement(database, balanceTemplate.id, xmlFile).map((row) => [row.rowNumber, row.invalidReason]), [
      [2, '账号无法确认：账号单元格是数值 1234，按数字格式显示为「001234」，无法确认账号原文（请把该列设为文本格式后重新导入）'],
      [3, '']
    ], 'Step11.SpreadsheetML 的数值账号按数字格式核对');
    assertEq(importBalanceStatement(database, noCurrencyTemplate.id, spacedFile).map((row) => [row.merchantId, row.sourceMerchantId, row.sourceMerchantIdText]), [
      ['M030', '002-BBB', '002 -BBB']
    ], 'Step11.映射前的源账号带原始写法');

    // ===== Step 12（Codex 审查第 6 轮）：声明范围之外的行、SpreadsheetML 数值原文、扩展名为 .xls 的分隔符文本常量、条件格式账号 =====
    const editSheetXml = async (filePath, edit, stylesEdit = null) => {
      const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
      const sheetPath = Object.keys(zip.files).find((name) => /^xl\/worksheets\/sheet1\.xml$/.test(name));
      zip.file(sheetPath, edit(await zip.file(sheetPath).async('string')));
      if (stylesEdit) zip.file('xl/styles.xml', stylesEdit(await zip.file('xl/styles.xml').async('string')));
      fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    };
    // 导出程序追加数据后没有更新声明范围（A1:D3）：第 4 行在汇总行之后、范围之外。v3.2.37（B161）起按实际内容读取，这一行由
    //   「汇总行之后还有内容」整份拒绝
    const outsideFile = path.join(dir, 'CITI余额账单-范围外.xlsx');
    writeXlsx(outsideFile, [BALANCE_HEADERS, ['2026-12-04', 'M090', 'USD', 1], ['总收入笔数', '', '', ''], ['2026-12-04', 'M090', 'USD', 2]]);
    await editSheetXml(outsideFile, (xml) => {
      assertEq(/<dimension ref="A1:D4"\/>/.test(xml), true, 'Step12.样例工作表的声明范围');
      return xml.replace('<dimension ref="A1:D4"/>', '<dimension ref="A1:D3"/>');
    });
    const outsideRead = readBalanceStatement(database, balanceTemplate.id, outsideFile);
    assertEq([
      outsideRead.rows.map((row) => row.balance), outsideRead.mappedRows.beyondRangeRowNumbers,
      outsideRead.mappedRows.summaryBreak && outsideRead.mappedRows.summaryBreak.trailingRowNumbers
    ], [[1], [], [4]], 'Step12.声明范围之后的行归入汇总行之后的内容');
    // SpreadsheetML 2003：数值原文按原文核对，舍入后变短的数值不当成原值
    const xmlLiteralFile = path.join(dir, 'CITI余额账单-xml2003-原文.xls');
    fs.writeFileSync(xmlLiteralFile, [
      '<?xml version="1.0"?>',
      '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
      '<Worksheet ss:Name="Sheet1"><Table>',
      `<Row>${BALANCE_HEADERS.map((header) => xmlCell('String', header)).join('')}</Row>`,
      `<Row>${xmlCell('String', '2026-12-04')}${xmlCell('String', 'M091')}${xmlCell('String', 'USD')}${xmlCell('Number', '100000000000000.001')}</Row>`,
      `<Row>${xmlCell('String', '2026-12-04')}${xmlCell('String', 'M092')}${xmlCell('String', 'USD')}${xmlCell('Number', '12.50')}</Row>`,
      '</Table></Worksheet></Workbook>'
    ].join('\n'), 'utf8');
    assertEq(importBalanceStatement(database, balanceTemplate.id, xmlLiteralFile).map((row) => [row.merchantId, row.balance, row.invalidReason]), [
      ['M091', 100000000000000, '余额无法确认：单元格的数值原文 100000000000000.001 超出可精确保存的位数（读出为 100000000000000），无法确认原值'],
      ['M092', 12.5, '']
    ], 'Step12.SpreadsheetML 的数值原文');
    // 扩展名为 .xls 的分隔符文本：="-12.50" 与 .csv 一样按文本常量读取；真正的公式照常无法确认
    const delimitedXls = path.join(dir, 'CITI余额账单-分隔符.xls');
    // 带 UTF-8 BOM：没有 BOM 时读取库逐字节读，中文表头读不出来
    fs.writeFileSync(delimitedXls, '\uFEFF日期\t账户\t币别\t日终余额\n2026-12-04\tM093\tUSD\t="-12.50"\n2026-12-04\tM094\tUSD\t=1+2\n', 'utf8');
    assertEq(importBalanceStatement(database, balanceTemplate.id, delimitedXls).map((row) => [row.merchantId, row.balance, Boolean(row.invalidReason)]), [
      ['M093', -12.5, false], ['M094', null, true]
    ], 'Step12.分隔符 .xls 的文本常量');
    // 条件格式可以改账号的数字格式（1234 显示成 001234），读取库拿不到条件格式的显示文本：账号无法确认
    const conditionalFile = path.join(dir, 'CITI余额账单-条件格式.xlsx');
    writeXlsx(conditionalFile, [BALANCE_HEADERS, ['2026-12-04', 1234, 'USD', 3], ['2026-12-04', 'M095', 'USD', 4]]);
    await editSheetXml(conditionalFile,
      (xml) => xml.replace('</sheetData>', '</sheetData><conditionalFormatting sqref="B2"><cfRule type="expression" dxfId="0" priority="1"><formula>TRUE</formula></cfRule></conditionalFormatting>'),
      (styles) => (/<dxfs\b[^>]*\/>/.test(styles)
        ? styles.replace(/<dxfs\b[^>]*\/>/, '<dxfs count="1"><dxf><numFmt numFmtId="164" formatCode="000000"/></dxf></dxfs>')
        : styles.replace('</styleSheet>', '<dxfs count="1"><dxf><numFmt numFmtId="164" formatCode="000000"/></dxf></dxfs></styleSheet>')));
    assertEq(importBalanceStatement(database, balanceTemplate.id, conditionalFile).map((row) => [row.rowNumber, row.invalidReason]), [
      [2, '账号无法确认：账号单元格是数值，且设置了会改变显示格式的条件格式，无法确认账号原文（请把该列设为文本格式、去掉条件格式后重新导入）'],
      [3, '']
    ], 'Step12.条件格式覆盖的数值账号');

    // ===== Step 13（Codex 审查第 7 轮）：单元格没有 r 坐标、自定义格式的逗号、无 BOM 的分隔符 .xls、范围外的无缓存公式 =====
    // 单元格省略 r 坐标（OOXML 允许）：按同一行前一格顺推后照常核对数值原文
    const noRefFile = path.join(dir, 'CITI余额账单-无坐标.xlsx');
    writeXlsx(noRefFile, [BALANCE_HEADERS, ['2026-12-05', 'M100', 'USD', 100000000000000], ['2026-12-05', 'M101', 'USD', 7]]);
    await editSheetXml(noRefFile, (xml) => {
      const edited = xml.replace('<c r="A1"', '<c').replace('<v>100000000000000</v>', '<v>100000000000000.001</v>');
      assertEq([edited.includes('<c r="A1"'), edited.includes('100000000000000.001')], [false, true], 'Step13.样例省略了 A1 的坐标');
      return edited;
    });
    assertEq(importBalanceStatement(database, balanceTemplate.id, noRefFile).map((row) => [row.merchantId, row.invalidReason]), [
      ['M100', '余额无法确认：单元格的数值原文 100000000000000.001 超出可精确保存的位数（读出为 100000000000000），无法确认原值'],
      ['M101', '']
    ], 'Step13.省略坐标时数值原文照常核对');
    // 工作表写法无法核对原文（注释里有单元格标签）：数值余额按无法确认处理，不当成原值
    const commentFile = path.join(dir, 'CITI余额账单-注释.xlsx');
    writeXlsx(commentFile, [BALANCE_HEADERS, ['2026-12-05', 'M104', 'USD', 8]]);
    await editSheetXml(commentFile, (xml) => xml.replace('</sheetData>', '<!-- <c r="D2"><v>9</v></c> --></sheetData>'));
    assertEq(importBalanceStatement(database, balanceTemplate.id, commentFile).map((row) => [row.merchantId, /无法核对单元格的数值原文/.test(row.invalidReason)]), [
      ['M104', true]
    ], 'Step13.原文无法核对时余额无法确认');
    // 数值账号用自定义格式 00","00 显示成 12,34：不是千分位分组，账号无法确认；标准千分位 #,##0 显示的 1,234 不受影响
    const commaFile = path.join(dir, 'CITI余额账单-自定义逗号.xlsx');
    const commaSheet = XLSX.utils.aoa_to_sheet([BALANCE_HEADERS, ['2026-12-05', 1234, 'USD', 1], ['2026-12-05', 5678, 'USD', 2]]);
    commaSheet.B2.z = '00","00';
    commaSheet.B3.z = '#,##0';
    const commaBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(commaBook, commaSheet, 'Sheet1');
    XLSX.writeFile(commaBook, commaFile);
    const commaRows = importBalanceStatement(database, balanceTemplate.id, commaFile);
    assertEq(commaRows.map((row) => [row.rowNumber, /按数字格式显示为「12,34」/.test(row.invalidReason), row.invalidReason === '']), [
      [2, true, false], [3, false, true]
    ], 'Step13.只忽略标准的千分位分组');
    // 没有 UTF-8 BOM 的分隔符 .xls：读取库逐字节读，中文账号读成乱码，记为无法确认（英文表头的模板）
    const asciiTemplate = define(`${CHANNEL_NAME}-余额账单英文表头`, ['Date', 'Account', 'Currency', 'Balance']);
    database.saveMappings(asciiTemplate.id, [map('Balance', 'Balance'), map('BillDate', 'Date'), map('MerchantId', 'Account'), map('Currency', 'Currency')],
      [], [], undefined, null, { channelAssignment: { mode: 'join', channelId }, templateType: 'balance' });
    const noBomXls = path.join(dir, 'CITI余额账单-无BOM.xls');
    fs.writeFileSync(noBomXls, 'Date\tAccount\tCurrency\tBalance\n2026-12-05\t账户甲\tUSD\t1\n2026-12-05\tM102\tUSD\t2\n', 'utf8');
    assertEq(importBalanceStatement(database, asciiTemplate.id, noBomXls).map((row) => [row.rowNumber, /编码无法确认/.test(row.invalidReason), row.invalidReason === '']), [
      [2, true, false], [3, false, true]
    ], 'Step13.无 BOM 的分隔符 .xls 里的中文账号');
    // 有内容的行之后只有一个没有缓存结果的公式：读取库没有它的值，不能扩展有效范围，仍记为读不到的行
    const formulaOutsideFile = path.join(dir, 'CITI余额账单-范围外公式.xlsx');
    writeXlsx(formulaOutsideFile, [BALANCE_HEADERS, ['2026-12-05', 'M103', 'USD', 3]]);
    await editSheetXml(formulaOutsideFile, (xml) => xml.replace('</sheetData>', '<row r="3"><c r="A3"><f>1+1</f></c></row></sheetData>'));
    assertEq(readBalanceStatement(database, balanceTemplate.id, formulaOutsideFile).mappedRows.beyondRangeRowNumbers, [3], 'Step13.范围外的无缓存公式');

    // ===== Step 14（Codex 审查第 8 轮）：数组公式结果区域里没有缓存的格、单引号写法的合并区域、.xls 里的账号公式 =====
    // C2 写数组公式、结果范围 C2:C3，C3 没有建单元格：读出空白，但不能按 002-BBB 的兜底币种 HKD 当成有效币种
    const arrayFile = path.join(dir, 'CITI余额账单-数组公式.xlsx');
    writeXlsx(arrayFile, [BALANCE_HEADERS, ['2026-12-06', '002-BBB', 'GBP', 1], ['2026-12-07', '002-BBB', 'X', 2]]);
    await editSheetXml(arrayFile, (xml) => {
      const edited = xml.replace(/<c r="C2"([^>]*)>/, '<c r="C2"$1><f t="array" ref="C2:C3">IF(1,"GBP")</f>').replace(/<c r="C3"[^>]*>[\s\S]*?<\/c>/, '');
      assertEq([/<f t="array" ref="C2:C3">/.test(edited), /<c r="C3"/.test(edited)], [true, false], 'Step14.样例只在首格写数组公式');
      return edited;
    });
    assertEq(importBalanceStatement(database, balanceTemplate.id, arrayFile).map((row) => [row.rowNumber, row.currency, row.invalidReason]), [
      [2, 'GBP', ''],
      [3, 'HKD', '币种无法确认：单元格在 C2 数组公式的结果区域里、没有缓存的计算结果，无法确认其值']
    ], 'Step14.数组公式结果区域里没有缓存的币种不取兜底币种');
    // 合并区域写成 ref='C2:C3'（单引号，读取库不认）：按工作表原文同样记为合并区域
    const quotedMergeFile = path.join(dir, 'CITI余额账单-单引号合并.xlsx');
    const quotedSheet = XLSX.utils.aoa_to_sheet([BALANCE_HEADERS, ['2026-12-06', '002-BBB', 'EUR', 1], ['2026-12-07', '002-BBB', '', 2]]);
    quotedSheet['!merges'] = [XLSX.utils.decode_range('C2:C3')];
    const quotedBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(quotedBook, quotedSheet, 'Sheet1');
    XLSX.writeFile(quotedBook, quotedMergeFile);
    await editSheetXml(quotedMergeFile, (xml) => {
      const edited = xml.replace('<mergeCell ref="C2:C3"/>', "<mergeCell ref='C2:C3'/>");
      assertEq(edited.includes("<mergeCell ref='C2:C3'/>"), true, 'Step14.样例的合并区域用单引号');
      return edited;
    });
    assertEq(importBalanceStatement(database, balanceTemplate.id, quotedMergeFile).map((row) => [row.rowNumber, /合并单元格里（值只存在合并区域的首格 C2）/.test(row.invalidReason)]), [
      [2, false], [3, true]
    ], 'Step14.单引号写法的合并区域同样无法校验');
    // 扩展名为 .xls 的分隔符文本里账号写成 ="M1"&"05"：读取库读出 M1"&"05（不以等号开头），按原文标记仍是公式
    const formulaXls = path.join(dir, 'CITI余额账单-账号公式.xls');
    fs.writeFileSync(formulaXls, `\uFEFF日期\t账户\t币别\t日终余额\n2026-12-06\t="M1"&"05"\tUSD\t1\n2026-12-06\t="M106"\tUSD\t2\n`, 'utf8');
    assertEq(importBalanceStatement(database, balanceTemplate.id, formulaXls).map((row) => [row.rowNumber, /公式写法，无法确认其值/.test(row.invalidReason), row.invalidReason === '']), [
      [2, true, false], [3, false, true]
    ], 'Step14.分隔符 .xls 的账号公式无法确认，="…" 文本常量照常');

    // ===== Step 15（Codex 审查第 9 轮）：<c 后换行时读取库漏读整格、整列数字格式的数值账号、首行是标题的无 BOM .xls、数值账号原文 =====
    // C2 写成 <c\n r="C2">：读取库漏掉整格、读成空白，不能按 002-BBB 的兜底币种 HKD 当成有效币种
    const newlineFile = path.join(dir, 'CITI余额账单-换行.xlsx');
    writeXlsx(newlineFile, [BALANCE_HEADERS, ['2026-12-08', '002-BBB', 'EUR', 1], ['2026-12-08', 'M108', 'USD', 2]]);
    await editSheetXml(newlineFile, (xml) => xml.replace('<c r="C2"', '<c\n r="C2"'));
    const newlineRows = importBalanceStatement(database, balanceTemplate.id, newlineFile);
    assertEq(newlineRows.map((row) => [row.rowNumber, row.currency, /工作表的写法无法核对，读出来是空白的单元格/.test(row.invalidReason)]), [
      [2, 'HKD', true], [3, 'USD', false]
    ], 'Step15.漏读的币种格不取兜底币种');
    // 账号列整列设 000000、账号格自身没有样式：1234 显示为 001234，账号无法确认
    const columnFormatFile = path.join(dir, 'CITI余额账单-整列格式.xlsx');
    const columnSheet = XLSX.utils.aoa_to_sheet([BALANCE_HEADERS, ['2026-12-08', 1234, 'USD', 1], ['2026-12-08', 'M109', 'USD', 2]]);
    columnSheet.B2.z = '000000';
    const columnBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(columnBook, columnSheet, 'Sheet1');
    XLSX.writeFile(columnBook, columnFormatFile);
    await editSheetXml(columnFormatFile, (xml) => {
      const style = /<c r="B2" s="(\d+)"/.exec(xml);
      assertTrue(Boolean(style), 'Step15.样例账号格带数字格式样式');
      return xml.replace(` s="${style[1]}"`, '').replace('<sheetData', `<cols><col min="2" max="2" style="${style[1]}"/></cols><sheetData`);
    });
    assertEq(importBalanceStatement(database, balanceTemplate.id, columnFormatFile).map((row) => [row.rowNumber, /所在行或列设置的数字格式可能改变账号的显示/.test(row.invalidReason), row.invalidReason === '']), [
      [2, true, false], [3, false, true]
    ], 'Step15.整列数字格式下的数值账号无法确认');
    // 无 BOM 的分隔符 .xls 首行是标题：分隔格式按首行无法识别，整份原文无法核对，每一行都无法确认（不按乱码账号补入）
    const titledXls = path.join(dir, 'CITI余额账单-标题行.xls');
    fs.writeFileSync(titledXls, 'Report\nDate\tAccount\tCurrency\tBalance\n="2026-12-08"\t商户甲\tUSD\t="1"\n="2026-12-08"\tM110\tUSD\t="2"\n', 'utf8');
    assertEq(importBalanceStatement(database, asciiTemplate.id, titledXls).map((row) => [row.rowNumber, /这一行的单元格原文无法核对/.test(row.invalidReason)]), [
      [3, true], [4, true]
    ], 'Step15.首行是标题的无 BOM .xls 整份无法确认');
    // 数值账号的十进制原文 123456789012345.01 读成 …5.02：账号无法确认，不按舍入后的账号查映射
    const accountLiteralFile = path.join(dir, 'CITI余额账单-账号原文.xlsx');
    writeXlsx(accountLiteralFile, [BALANCE_HEADERS, ['2026-12-08', 424242, 'USD', 1]]);
    await editSheetXml(accountLiteralFile, (xml) => xml.replace('<v>424242</v>', '<v>123456789012345.01</v>'));
    assertEq(importBalanceStatement(database, balanceTemplate.id, accountLiteralFile).map((row) => [row.rowNumber, /账号单元格的数值原文 123456789012345\.01 超出可精确保存的位数/.test(row.invalidReason)]), [
      [2, true]
    ], 'Step15.数值账号原文被舍入时无法确认');

    // ===== Step 16（Codex 审查第 10 轮）：整行漏读、命名样式的数字格式、带小数的账号、长数字账号的继承格式、文本字符引用、扩展命名空间的值 =====
    // 第 3 行每个单元格都写成 <c\n r=…>：读取库漏掉整行，读出来只有一行；工作表写法无法核对，主进程整份拒绝
    const rowMissFile = path.join(dir, 'CITI余额账单-整行漏读.xlsx');
    writeXlsx(rowMissFile, [BALANCE_HEADERS, ['2026-12-09', 'M111', 'USD', 1], ['2026-12-09', 'M111', 'USD', 2]]);
    await editSheetXml(rowMissFile, (xml) => xml.replace(/<c r="([A-D])3"/g, '<c\n r="$13"'));
    const rowMiss = readBalanceStatement(database, balanceTemplate.id, rowMissFile);
    assertEq([rowMiss.rows.length, rowMiss.mappedRows.cellPresenceUnverified], [1, true], 'Step16.整行漏读时工作表写法无法核对');
    // 值写在扩展命名空间的元素里（<aux:v>）：Excel 忽略，读取库读成值；同样按写法无法核对整份拒绝
    const auxFile = path.join(dir, 'CITI余额账单-扩展值.xlsx');
    writeXlsx(auxFile, [BALANCE_HEADERS, ['2026-12-09', 'M112', 'USD', 456]]);
    await editSheetXml(auxFile, (xml) => xml.replace('<v>456</v>', '<aux:v xmlns:aux="urn:x-aux">456</aux:v>'));
    assertEq(readBalanceStatement(database, balanceTemplate.id, auxFile).mappedRows.cellPresenceUnverified, true, 'Step16.扩展命名空间的值按写法无法核对');
    // 账号格自身格式是常规、所属命名样式是 000000（applyNumberFormat="0"）：Excel 显示 001234，账号无法确认
    const namedStyleFile = path.join(dir, 'CITI余额账单-命名样式.xlsx');
    const namedSheet = XLSX.utils.aoa_to_sheet([BALANCE_HEADERS, ['2026-12-09', 1234, 'USD', 1], ['2026-12-09', 5678, 'USD', 2]]);
    namedSheet.B2.z = '000000';
    const namedBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(namedBook, namedSheet, 'Sheet1');
    XLSX.writeFile(namedBook, namedStyleFile);
    await editSheetXml(namedStyleFile, (xml) => xml, (styles) => {
      const format = /<numFmt numFmtId="(\d+)" formatCode="000000"\/>/.exec(styles);
      assertTrue(Boolean(format), 'Step16.样例有 000000 格式');
      return styles
        .replace(/<cellStyleXfs count="1">(<xf [^>]*\/>)<\/cellStyleXfs>/, `<cellStyleXfs count="2">$1<xf numFmtId="${format[1]}" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`)
        .replace(`<xf numFmtId="${format[1]}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`, '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="1" applyNumberFormat="0"/>');
    });
    assertEq(importBalanceStatement(database, balanceTemplate.id, namedStyleFile).map((row) => [row.rowNumber, /所在行或列设置的数字格式可能改变账号的显示/.test(row.invalidReason), row.invalidReason === '']), [
      [2, true, false], [3, false, true]
    ], 'Step16.命名样式的数字格式同样核对');
    // 带小数的数值账号（整数格式 0 会显示成 1235）：账号无法确认
    const decimalAccountFile = path.join(dir, 'CITI余额账单-小数账号.xlsx');
    writeXlsx(decimalAccountFile, [BALANCE_HEADERS, ['2026-12-09', 1234.56, 'USD', 1]]);
    assertEq(importBalanceStatement(database, balanceTemplate.id, decimalAccountFile).map((row) => /带小数的数值 1234\.56/.test(row.invalidReason)), [true], 'Step16.带小数的数值账号无法确认');
    // 长数字账号（按原文还原成文本）在整列 20 位补零格式下：同样按继承格式无法确认
    const longColumnFile = path.join(dir, 'CITI余额账单-长账号整列格式.xlsx');
    const longColumnSheet = XLSX.utils.aoa_to_sheet([BALANCE_HEADERS, ['2026-12-09', 123456789012345000, 'USD', 1]]);
    longColumnSheet.B2.z = '00000000000000000000';
    const longColumnBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(longColumnBook, longColumnSheet, 'Sheet1');
    XLSX.writeFile(longColumnBook, longColumnFile);
    await editSheetXml(longColumnFile, (xml) => {
      const style = /<c r="B2" s="(\d+)"/.exec(xml);
      return xml.replace(` s="${style[1]}"`, '').replace('<sheetData', `<cols><col min="2" max="2" style="${style[1]}"/></cols><sheetData`);
    });
    assertEq(importBalanceStatement(database, balanceTemplate.id, longColumnFile).map((row) => /所在行或列设置的数字格式可能改变账号的显示/.test(row.invalidReason)), [true], 'Step16.还原成文本的长数字账号同样核对继承格式');
    // t="str" 的文本 &#20013;ABC（「中ABC」）读取库读成别的文本：账号无法确认，不给读错的账号补余额
    const charRefFile = path.join(dir, 'CITI余额账单-字符引用.xlsx');
    writeXlsx(charRefFile, [BALANCE_HEADERS, ['2026-12-09', 'PLACEHOLDER', 'USD', 1], ['2026-12-09', 'M113', 'USD', 2]]);
    await editSheetXml(charRefFile, (xml) => {
      const edited = xml.replace('<v>PLACEHOLDER</v>', '<v>&#20013;ABC</v>');
      assertEq(edited.includes('&#20013;ABC'), true, 'Step16.样例账号写成字符引用');
      return edited;
    });
    const charRows = importBalanceStatement(database, balanceTemplate.id, charRefFile);
    assertEq(charRows.map((row) => [row.rowNumber, /文本与文件原文不一致/.test(row.invalidReason), row.invalidReason === '']), [
      [2, true, false], [3, false, true]
    ], 'Step16.文本字符引用读错时无法确认');
  } finally {
    try { if (database) database.close(); } catch (_error) { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const total = passed + failed;
  console.log(`\n==== ${passed}/${total} PASS ====`);
  if (failed > 0) {
    console.error('FAILURES:');
    failures.forEach((f) => {
      console.error(`  - ${f.label}: actual=${JSON.stringify(f.actual)} expected=${JSON.stringify(f.expected)}`);
    });
    process.exit(1);
  }
}

run().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
