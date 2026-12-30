const path = require('node:path');
const {
  FEATURE_FILTER_FIELD_TOKEN_PREFIX,
  FileValidationError,
  FIXED_FIELD_VALUE_PREFIX,
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
  SUPPORTED_EXTENSIONS,
  buildExpectedHeaderCandidates,
  isUnverifiedLongNumber,
  isWorksheetWritableText,
  normalizeCell
} = require('./file-service/common');
const {
  LEGACY_FEATURE_FILTER_ID,
  buildFeatureFilterToken,
  collectFeatureFilterIds,
  extractFeatureValue,
  getFeatureFilterRef,
  normalizeFeatureFilterList,
  normalizeFeatureFilterRule,
  parseFeatureFilterToken,
  resolveUsedFeatureFilters,
  upgradeLegacyFeatureFilter
} = require('./file-service/feature-filter');
const {
  LOGIC_VALUE_MIN_FIELDS,
  buildLogicValueFeatureCandidate,
  buildLogicValueToken,
  collectLogicValueFeatureFilterIds,
  collectLogicValueFields,
  normalizeLogicValueFields,
  parseLogicValueFeatureFilterRef,
  parseLogicValueToken,
  resolveLogicValue
} = require('./file-service/logic-value');
const { createAccountMappingLookup, resolveClearingAccountByCurrency } = require('./file-service/account-mapping-lookup');
const {
  buildSourceRowKey,
  describeDuplicateKeeperReplacementConflicts,
  dropDuplicateSourceRows,
  findDuplicateKeeperReplacementConflicts,
  scanDuplicateSourceRows
} = require('./file-service/duplicate-source-rows');
const {
  dropSingleDateRows,
  hasSingleDateFilter,
  scanSingleDateRows
} = require('./file-service/single-date-filter');
const {
  classifyBalanceStatementSource,
  ensureSupportedFile,
  extractEnumValuesFromImportedFile,
  extractHeaders,
  isHtmlWorkbookFile,
  listSheetNames,
  looksLikeSpreadsheetFormula,
  odsSheetNameEntries,
  loadEnumValues,
  readRows,
  readRowsWithMetadata,
  readCsvByteRows,
  readTextWorkbookRows
} = require('./file-service/readers');
const {
  PENDING_BILL_LABEL,
  PENDING_BILL_RULE_GROUPS,
  collectPendingBillFeatureIds,
  collectPendingBillSourceFields,
  collectPendingBillTargets,
  compilePendingBillConfig,
  normalizePendingBillConfig,
  validatePendingBillConfig
} = require('./file-service/pending-bill');
const { hasPendingBill } = require('./file-service/pending-bill-plan');
const { digestMappedSourceRows } = require('./file-service/source-row-digests');
const {
  VARIABLE_HEADER_LABEL,
  alignVariableHeadersToTemplate,
  buildExpectedSourceHeaders,
  isDateText,
  matchesExpectedHeadersAt,
  normalizeVariableHeaderConfig,
  pickMostPreciseTemplates,
  reconcileVariableHeaderConfig,
  validateVariableHeaderConfig
} = require('./file-service/variable-headers');
const { assertNoMisreadSegments } = require('./file-service/statement-segments');
const {
  CROSS_SHEET_BACKFILL_LABEL,
  applyCrossSheetBackfill,
  collectCrossSheetBackfillMainFields,
  createUnwritableCellLookup,
  hasCrossSheetBackfillSettings,
  normalizeCrossSheetBackfillRule,
  validateCrossSheetBackfillRule
} = require('./file-service/cross-sheet-backfill');
const {
  allocateCrossSheetBackfillOutputPaths,
  computeBufferFingerprint,
  computeFileFingerprint,
  readFingerprintedFile,
  writeCrossSheetBackfillWorkbook
} = require('./file-service/cross-sheet-backfill-writer');
const {
  calculateEndingBalanceFromAmounts,
  compileRegexLiteral,
  convertNegativeAmountPair,
  hasEffectiveAmount,
  isDetailExportAmountRow,
  isZeroAmountText,
  isZeroOrBlankAmount,
  inferDateCellFormat,
  verifyStatementEndingBalance,
  isRegexLiteral,
  loadCurrencyMappings: loadCurrencyMappingsFromMappings,
  matchAmountSplitConditionValue,
  normalizeDateExportValue,
  parseDateValue,
  parseNumericValue,
  resolveCurrencyValue,
  toKnownCurrencyCode,
  roundAmount,
  roundAmountHighPrecision,
  sanitizeAmountValue,
  sanitizeSignedAmountValue,
  splitSignedAmountValue,
  sumAmounts,
  toExcelSerial
} = require('./file-service/normalizers');
const {
  FEE_FORMULA_OPERATOR_LABELS,
  evaluateFeeAmountFormula,
  normalizeFeeAmountFormula,
  validateFeeAmountFormula
} = require('./file-service/bill-split-fee-formula');
const {
  isFeeFieldMappingTemplateFieldExcluded,
  normalizeFeeFieldMappings,
  resolveFeeFieldMappingValue,
  assertFeeFieldOutputWritable,
  validateFeeFieldMappings
} = require('./file-service/bill-split-fee-field-mappings');
const {
  ROW_FILTER_OPERATORS,
  collectBillSplitRowFilterFields,
  compileBillSplitRowFilter,
  matchesBillSplitRowFilter,
  normalizeBillSplitRowFilterRules,
  validateBillSplitRowFilterRules
} = require('./file-service/bill-split-row-filter');
const {
  PREPROCESS_ROW_FILTER_MISSING_MESSAGE,
  compileRowFilterRules,
  matchesRowFilterRules,
  normalizeRowFilterRules,
  validateRowFilterRules
} = require('./file-service/row-filter-rules');
const {
  appendCurrencyBigAccountIssues,
  applyCurrencyBigAccountMapping,
  buildCurrencyBigAccountUnmappedError,
  CURRENCY_VALUE_ISSUE_KIND,
  createConfigMissingError: createCurrencyBigAccountConfigMissingError,
  createCurrencyRowGroups,
  isCurrencyBigAccountUnmappedError,
  isRowKeptInOutput,
  mapEachCollectingCurrencyBigAccountIssues
} = require('./file-service/currency-big-account');
const {
  CURRENCY_VALUE_MAPPING_LABEL,
  buildCurrencyValueLookup,
  normalizeCurrencyValueMappingConfig,
  resolveMappedCurrencyValue,
  validateCurrencyValueMappingConfig
} = require('./file-service/currency-value-mapping');
const {
  assertMergeCurrencyWithBigAccount,
  createMergeCurrencyMismatchError,
  hasMergeCurrencyMismatch
} = require('./file-service/merge-currency');
const {
  assertBalanceRecordsWritable,
  prepareWorkbookTextForWrite,
  worksheetCellTextLength,
  writeBalanceWorkbook: writeBalanceWorkbookInternal,
  writeWorkbookRows: writeWorkbookRowsInternal
} = require('./file-service/writers');
const { isLosslessDecimalText } = require('./file-service/decimal-text');

function loadCurrencyMappings(filePath) {
  return loadCurrencyMappingsFromMappings(filePath, { readRows });
}

const INVALID_BILL_DATE_DETAIL_LIMIT = 20;
// v3.2.27：rawSourceTextField 的单元格原文无法核对时写入的值（以 NUL 开头，不会与单元格内容相同；不是数字写法）
const RAW_SOURCE_TEXT_UNVERIFIED = '\u0000原文无法确认';

// 账单自带合计行的识别标签：账单日期列整格等于其中之一时按合计行跳过（如 KBANK-VN 第 73 行「Tổng / Total」，
// 借贷两列是全表总额）。只做整格精确比较（忽略大小写、多余空格和「/」两侧空格），不做包含匹配，
// 交易行的日期列不会是这些文字，因此只影响原本会被判为无效账单日期的行。
const STATEMENT_SUMMARY_DATE_LABELS = new Set([
  'Tổng / Total',
  'Tổng cộng / Total',
  'Tổng',
  'Tổng cộng',
  'Total',
  'Grand Total',
  '合计',
  '总计'
].map(normalizeSummaryDateLabel));

function normalizeSummaryDateLabel(value) {
  return normalizeCell(value)
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s*\/\s*/g, ' / ')
    .replace(/\s+/g, ' ');
}

function isStatementSummaryDateLabel(value) {
  const normalized = normalizeSummaryDateLabel(value);
  return normalized !== '' && STATEMENT_SUMMARY_DATE_LABELS.has(normalized);
}

// 有金额的行 BillDate 有值却不是有效日期时整份拒绝：否则该笔留在明细（日期为空），余额计算却静默跳过。
// 收付金额均为空或 0 的行不进明细（buildDetailExportRows 跳过），不拦。
// 带金额且账单日期列是合计标签的行已在映射时按合计行跳过并记入 issues（summary-row-skipped），不会走到这里。
function assertNoInvalidBillDateRows({ mappedRows, rowMetas, orderedTargetFields, invalidBillDateBySourceRow }) {
  if (!invalidBillDateBySourceRow.size) {
    return;
  }

  const billDateIndex = orderedTargetFields.indexOf('BillDate');
  const creditAmountIndex = orderedTargetFields.indexOf('Credit Amount');
  const debitAmountIndex = orderedTargetFields.indexOf('Debit Amount');
  const amountColumnsMapped = creditAmountIndex >= 0 && debitAmountIndex >= 0;
  const invalidRows = [];
  const reportedRowNumbers = new Set();

  mappedRows.slice(1).forEach((mappedRow, index) => {
    const sourceRowNumber = rowMetas[index] ? rowMetas[index].sourceRowNumber : undefined;

    if (reportedRowNumbers.has(sourceRowNumber) || !invalidBillDateBySourceRow.has(sourceRowNumber)) {
      return;
    }

    if (normalizeCell(mappedRow[billDateIndex]) !== '') {
      return;
    }

    if (
      amountColumnsMapped &&
      !hasEffectiveAmount(mappedRow[creditAmountIndex]) &&
      !hasEffectiveAmount(mappedRow[debitAmountIndex])
    ) {
      return;
    }

    reportedRowNumbers.add(sourceRowNumber);
    invalidRows.push({ sourceRowNumber, rawValue: invalidBillDateBySourceRow.get(sourceRowNumber) });
  });

  if (!invalidRows.length) {
    return;
  }

  const detailLines = invalidRows
    .slice(0, INVALID_BILL_DATE_DETAIL_LIMIT)
    .map((item) => `第 ${item.sourceRowNumber} 行：${item.rawValue}`);

  if (invalidRows.length > INVALID_BILL_DATE_DETAIL_LIMIT) {
    detailLines.push(`另有 ${invalidRows.length - INVALID_BILL_DATE_DETAIL_LIMIT} 行，共 ${invalidRows.length} 行`);
  }

  const [firstRow] = invalidRows;
  throw new FileValidationError(
    'FILE_READ',
    `账单日期存在无效值：第 ${firstRow.sourceRowNumber} 行「${firstRow.rawValue}」${invalidRows.length > 1 ? `等 ${invalidRows.length} 行` : ''}，请修正后重新导入`,
    { detailLines }
  );
}

// 数值账号的显示能否确认：返回无法确认的原因，能确认时返回空串。余额校验模式（collectBalanceStatementUnreadableFields）与
//   明细+余额账单银行文件的核对（rawSourceTextUnreadableRowNumbers，release/v3.2.27 集成审查第 3 轮 P1）同一口径。
//   mark 是这一格的逐格标记（读取时 includeTextSourceMarks，见 readers.js markNumberDisplayTextCells、markXlsxNumericCellFacts），
//   value 是读到的值
function numericAccountUnverifiedReason(mark, value) {
  const hasMark = Boolean(mark) && typeof mark === 'object';
  // 账号是数值且在带数字格式的条件格式区域内：显示的账号可能与数值不同（1234 显示成 001234），读取库拿不到条件格式的显示文本
  // 账号是数值、自身没有样式，所在行、列或默认样式的数字格式可能改变显示（整列 000000 把 1234 显示为 001234，Codex 审查第 9 轮）
  //   标记只记在数值单元格上：按文件原文还原成文本的长数字账号同样核对（Codex 审查第 10 轮）
  if (hasMark && mark.inheritedNumberFormat === true) {
    return '账号单元格是数值，所在行或列设置的数字格式可能改变账号的显示，无法确认账号原文（请把该列设为文本格式后重新导入）';
  }
  if (hasMark && mark.conditionalNumberFormat === true) {
    return '账号单元格是数值，且设置了会改变显示格式的条件格式，无法确认账号原文（请把该列设为文本格式、去掉条件格式后重新导入）';
  }
  // 按单元格的数值核对（不看读出后的类型：公式的缓存结果、按文件原文还原成文本的长整数同样核对）
  // 只忽略标准的千分位分组（1,234）：自定义格式 00","00 显示的 12,34 与数值 1234 不同（Codex 审查第 7 轮）
  const displayedAccount = hasMark && typeof mark.numberFormatText === 'string' ? mark.numberFormatText.trim() : '';
  const groupedAccount = /^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(displayedAccount) ? displayedAccount.replaceAll(',', '') : displayedAccount;
  if (hasMark && typeof mark.numberFormatText === 'string' && typeof mark.numberValueText === 'string'
    && groupedAccount !== mark.numberValueText) {
    return `账号单元格是数值 ${mark.numberValueText}，按数字格式显示为「${normalizeCell(mark.numberFormatText)}」，无法确认账号原文（请把该列设为文本格式后重新导入）`;
  }
  // 数值账号同样核对文件里的十进制原文（Codex 审查第 9 轮：123456789012345.01 读成 …5.02，按舍入后的账号查映射、建余额键）
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (hasMark && mark.numberLiteralUnverified === true) {
      return '无法核对账号单元格的数值原文（工作表的写法无法解析），无法确认账号原文（请把该列设为文本格式后重新导入）';
    }
    if (hasMark && typeof mark.numberLiteral === 'string' && !isLosslessDecimalText(mark.numberLiteral, value)) {
      const literal = mark.numberLiteral.length > 40 ? `${mark.numberLiteral.slice(0, 40)}…` : mark.numberLiteral;
      return `账号单元格的数值原文 ${literal} 超出可精确保存的位数（读出为 ${value}），无法确认账号原文（请把该列设为文本格式后重新导入）`;
    }
    // 带小数的数值账号：整数格式 0 会把 1234.56 显示为 1235，读取库按常规格式比较认不出来（Codex 审查第 10 轮）
    if (!Number.isInteger(value)) {
      return `账号单元格是带小数的数值 ${value}，按数字格式显示时可能被舍入，无法确认账号原文（请把该列设为文本格式后重新导入）`;
    }
  }
  return '';
}

// 主映射 Balance 选「通过发生额计算」时生成配置保留的映射值（与 main.js BALANCE_CALCULATED_OPTION 相同；「无」不进入生成配置）
const BALANCE_CALCULATED_MAPPING_VALUE = '通过发生额计算';

function buildMappedRows({
  inputFilePath,
  orderedTargetFields,
  mappingByField,
  accountMappingByBankId = {},
  currencyMappings = [],
  amountMappingRules = {},
  amountSplitByField = null,
  billSplitMerge = null,
  // v3.2.18：实际生效映射用到的特征值 { [id]: { id, name, ...rule } }（main.js resolveStatementFeatureFilters）
  featureFilters = null,
  expectedSourceHeaders = [],
  selectedBigAccount = null,
  dateParseOrder = 'auto',
  readOptions = {},
  // v3.2.16：MerchantId「原始账单仅有币种无账户号」时为 { templateName, pairs: [{ currency, merchantId }] }
  currencyBigAccountMapping = null,
  // v3.2.38「需要币种映射」：{ templateName, pairs: [{ source, currency }] }（main.js 只在勾选时下发，否则为 null）。账单里的写法
  //   先按它换成币种代码，再按币种找账号；没有配置、也不是币种代码的写法整份不生成
  currencyValueMapping = null,
  // v3.2.30「币种取自账单内容」：币种只取账单内容，不用账户映射「无币种时的币种」兜底（含拆分行的底稿），
  //   空币种由生成前核对拦下（spec D5、D6；Codex 审查第 1 轮 P1 ⚠️ 资金口径）
  rowCurrencyFromContent = false,
  // v3.2.31：勾选「不同地区共用该模板」——账户归哪个地区按账号 + 币种核对，同样不用兜底币种补空币种，由生成前核对拦下
  sharesLocations = false,
  // v3.2.19：原始账单预处理「过滤账单」的过滤规则（main.js 只在勾选且规则有效时下发，否则为 null）
  preprocessRowFilterRules = null,
  // v3.2.19：原始账单预处理「重复账单过滤」——为 true 时每个源行的内容指纹写入 rowMetas[i].sourceRowKey，
  //   供导入时跨文件查重（duplicate-source-rows.js）；不开启时不计算。
  duplicateRowKeys = false,
  // v3.2.21：原始账单预处理「跨 Sheet 回填」规则（main.js 只在勾选且规则有效时下发，否则为 null）
  crossSheetBackfillRule = null,
  // v3.2.21：按金额识别时认作币种的代码（main.js 按币种映射表下发）；未给出时取 currencyMappings 的代码
  crossSheetBackfillCurrencyCodes = null,
  // v3.2.26：「单一日期文件过滤原始账单」——文本型工作簿里账户、币种读出来与单元格原文不同（00123 读成 123）、或拿不到原文的行，
  //   在 rowMetas[i].accountTextChanged 记下是哪些字段，这样的行不去掉，也不能证明某天已做过。不改映射结果。
  //   返回是否核对的函数，只在读到文本型工作簿时调用（核对要再读一次文件）
  singleDateFilter = null,
  // v3.2.35：「存在Pending账单」的设置（main.js 只在勾选且设置有效时下发，否则为 null）——每个源行的状态、识别值与源行引用
  //   写入 rowMetas[i].pendingBill（同一源行拆出的多行共用一个对象），由 pending-bill-plan.js 处理后去掉。不改映射结果。
  pendingBillConfig = null,
  // v3.2.38：余额记录写明来自哪些文件——为 true 时结果带 sourceFiles（[{ name, sha256, rowDigests }]，rowDigests 为各源行的
  //   内容指纹，见 source-row-digests.js）。不改映射结果
  trackSourceFile = false,
  // v3.2.24 余额校验读取余额账单（没有收入 / 支出列，每行是一条余额）：
  //   - 余额的源值（清洗前）记在 rowMetas[i].sourceBalance，由余额校验按明确支持的金额写法解析；
  //   - 账单日期不回退到 JavaScript Date（不把 02/30/2026 这类不存在的日期滚入下月），无法识别的日期不整份拒绝，
  //     原文记在 rowMetas[i].invalidBillDateText，由余额校验把该行记为无法校验；
  //   - 无法核对原文的长数字按行提示（long-number-unverified），不限于有发生额的行；
  //   - 遇汇总标签停止读取的位置记在 mappedRows.summaryBreak；
  //   - 四个字段的源单元格是 Excel 错误值、没有结果的公式、编码有损，或文本型工作簿里拿不到原文的推断数值时，
  //     记在 rowMetas[i].unreadableFields（[{ field, reason }]）；文本型工作簿拿得到原文的按原文取值；
  //   - MerchantId 按币种取大账号时，币种没有维护大账号的行逐行提示（currency-big-account-unmapped），不整批阻断。
  balanceStatement = false,
  // v3.2.27 明细+余额账单模板的自动核对：按币种取大账号时，币种没有维护大账号的行不整批阻断，
  //   账号留空并记 currency-big-account-unmapped 提示（与余额账单同一处理），由核对按币种汇总为“未核对”。
  //   v3.2.38：「需要币种映射」没有配置的写法同样不阻断，记 currency-value-unmapped 提示与 rowMetas[i].currencyValueUnmapped。
  collectCurrencyBigAccountUnmapped = false,
  // v3.2.27 明细+余额账单模板的自动核对：有金额的行账单日期无效时不整份拒绝，日期留空（由核对按“未核对”计数）。
  //   制作网银账单照常整份拒绝（缺省）。
  keepInvalidBillDateRows = false,
  // v3.2.27 明细+余额账单核对：该目标字段（映射到单独一列）取单元格的原值，用来和余额管理比——
  //   · 文本型工作簿（网页表格、分隔符文本）里读取库从文本推断的数值（1e3 → 1000、15% → 0.15）换回单元格原文，
  //     原文无法核对的写成 RAW_SOURCE_TEXT_UNVERIFIED（调用方按无法确认处理）；
  //   · 实际文件各分段表头的整行里该列名出现多次时记在 rawSourceTextDuplicateColumns（按列名只能取到最左边一列）。
  //   不影响其他目标字段的取值（它们仍与制作网银账单读这份文件相同）
  rawSourceTextField = ''
}) {
  // 拿不到 币种 → 大账号 配置时直接拒绝，避免 MerchantId 整列留空静默输出。
  const merchantIdUsesCurrencyMapping = normalizeMappingTokens(mappingByField && mappingByField.MerchantId)[0]
    === MERCHANT_ID_CURRENCY_ONLY_MARKER;
  if (merchantIdUsesCurrencyMapping && !currencyBigAccountMapping) {
    throw createCurrencyBigAccountConfigMissingError('');
  }
  const {
    rows: sourceRows,
    rowNumbers: sourceRowNumbers,
    rowsBelowHeader,
    headerBreaks = [],
    summaryBreak: sourceSummaryBreak = null,
    beyondRangeRowNumbers: sourceBeyondRangeRowNumbers = [],
    // v3.2.37（B161）：工作表声明的范围小于实际数据、已按内容扩展时为 { declared, actual }
    rangeExpansion: sourceRangeExpansion = null,
    // v3.2.38：有内容的全部行与命中的位置（includeSheetRows），见下方 assertNoMisreadSegments
    sheet: sourceSheet = null,
    // v3.2.24 余额校验：命中的表头之前疑似表头、但有读不出原值的格的行（见 readers.js suspectHeaderRowNumbers）
    suspectHeaderRowNumbers: sourceSuspectHeaderRowNumbers = [],
    // v3.2.24 余额校验：与模板表头不完全相同、却含多个模板列名的行（见 readers.js headerLayoutRowNumbers）
    headerLayoutRowNumbers: sourceHeaderLayoutRowNumbers = [],
    fullRows: sourceFullRows = null,
    fullHeaders: sourceFullHeaders = null,
    // v3.2.37「模板表头字段不固定」：各段表头里变动列的实际文字（未按变动列匹配时没有），供调用方写日志
    variableHeaderSegments: sourceVariableHeaderSegments = null,
    fullColumnOffset: sourceFullColumnOffset = 0,
    outsideCells: sourceOutsideCells = null,
    longIntegerReadValues: sourceLongIntegerReadValues = null,
    columnOffset: sourceColumnOffset = 0,
    // v3.2.21：工作簿日期系统（1904 工作簿的日期序号加 1462 天换算）；CSV 等没有日期系统的按 1900（原行为）
    excelDateSystem = '1900',
    cellMarks: sourceCellMarks = null,
    mergedRanges: sourceMergedRanges = null,
    arrayResultRanges: sourceArrayResultRanges = null,
    cellPresenceUnverified: sourceCellPresenceUnverified = false,
    unwritableRanges: sourceUnwritableRanges = null,
    // v3.2.21：读成无效数值的原生日期单元格原文（行号 → 物理列 → 原文），账单日期报错时显示原文
    invalidDateTexts: sourceInvalidDateTexts = null,
    // v3.2.21：工作簿的全部 sheet 名（主表读取时一并取得），跨 Sheet 回填核对来源 sheet 时复用，不再重开工作簿
    sheetNames: workbookSheetNames = null,
    // v3.2.21：各分段表头的整行（含模板表头范围以外的列），跨 Sheet 回填核对规则引用的列是否重名
    headerRows: sourceHeaderRows = null,
    headerColumnOffset: sourceHeaderColumnOffset = 0,
    // v3.2.21：ODS 的工作表名与读取键（主表读取时按已载入的内容取得；不是 ODS 时为 null），跨 Sheet 回填核对来源 sheet
    odsSheetEntries: workbookOdsSheetEntries,
    // 网页表格、分隔符文本中的数值由读取库从显示文本推断（2026-09-25 按本机时区推断成带小数的序号，西半球时区读成前一天的
    //   18 点等）：这类值不是原生日期序号，不按「取日期部分」处理（照旧按原值，无法识别时拒绝），不把交易记到前一天。
    //   按读取时已知的格式判断（见 readers.js textContainerValuesInferred），不为此再读文件
    textInferredValues = false,
    // v3.2.38：csv 里有读不出的文字的行号（readOptions 带 textEncoding 时才有，见 readers.js）
    undecodableTextRows: sourceUndecodableTextRows = [],
    // v3.2.38「需要币种映射」：这类文件里单元格的原文，见 currencyRowOf
    inferredTextOf = null
  } = readRowsWithMetadata(
    inputFilePath,
    expectedSourceHeaders,
    // v3.2.21：跨 Sheet 回填只读逐格标记（includeCellMarks），区分真正的空单元格与读成空值的 Excel 错误值 / 公式，
    //   不构造查重整行（按原文核对整张表开销大，只在启用重复账单过滤时做）
    // 按工作簿日期系统换算日期（D12），1904 工作簿中的 ISO 日期单元格同口径读取
    // v3.2.21 B112：长数字按文件原文读取、CSV 数据行取 Excel 显示值（readers.js exactSourceText）
    {
      ...readOptions,
      dateParseOrder,
      exactIsoDates: true,
      exactSourceText: true,
      // v3.2.38：余额账单与生成后的自动核对（keepInvalidBillDateRows）各有自己的表头核对，照旧
      ...(balanceStatement || keepInvalidBillDateRows ? {} : { includeSheetRows: true }),
      ...(currencyValueMapping ? { inferredCellText: true } : {}),
      ...(duplicateRowKeys ? { includeFullRows: true } : {}),
      ...(trackSourceFile ? { includeOutsideCells: true } : {}),
      ...(rawSourceTextField ? { includeHeaderRows: true } : {}),
      ...(crossSheetBackfillRule ? { includeCellMarks: true, onlyTargetSheet: true, includeHeaderRows: true } : {}),
      // v3.2.35「存在Pending账单」：原生工作簿的公式、错误值标记，用来核对识别字段的原值（见 classifyPendingBillRow）
      ...(pendingBillConfig ? { includeCellMarks: true } : {}),
      // v3.2.24 余额账单：逐格标记（Excel 错误值、没有结果的公式、编码有损）、文本型工作簿的单元格原文与数值的显示文本，
      //   见下方 collectBalanceStatementUnreadableFields；只有这类单元格的行不按空行略过（keepCellMarkedRows）。
      //   余额账单只读第一个工作表，其余工作表不解析（onlyTargetSheet）
      //   各分段表头的整行（includeHeaderRows）：取值列在模板表头范围以外还有同名列时同样无法确定取哪一列（Codex 审查第 6 轮）
      ...(balanceStatement ? {
        includeCellMarks: true, includeTextSourceMarks: true, keepCellMarkedRows: true, onlyTargetSheet: true, includeHeaderRows: true
      } : {})
    }
  );
  const sourceHeaders = sourceRows[0] || [];
  // 只取逐格原文标记，行与值仍用上面读到的
  const accountSourceMarks = textInferredValues && typeof singleDateFilter === 'function' && singleDateFilter()
    ? readRowsWithMetadata(inputFilePath, expectedSourceHeaders, {
      ...readOptions, dateParseOrder, onWorkbookRows: undefined, exactIsoDates: true, exactSourceText: true,
      includeCellMarks: true, includeTextSourceMarks: true, onlyTargetSheet: true
    }).cellMarks || new Map()
    : null;
  // v3.2.27：rawSourceTextField 的逐格标记，同样另读一次、只取标记与表头证据（行与值仍用上面读到的）：
  //   Excel 错误值、没有计算结果的公式（读出来都是空白）；文本型工作簿另带单元格原文；
  //   keepCellMarkedRows 时读取器另给出与模板表头不完全相同、却含多个模板列名的行（后一段表头增删、调换了列，见 readers.js）。
  //   与余额校验模式同一读取口径（includeTextSourceMarks）：其他容器的数值单元格另带按数字格式显示的文本、继承或条件格式、
  //   数值原文等事实，数值账号的显示据此核对（release/v3.2.27 集成审查第 3 轮 P1）
  const rawSourceTextEvidence = rawSourceTextField
    ? readRowsWithMetadata(inputFilePath, expectedSourceHeaders, {
      ...readOptions, dateParseOrder, onWorkbookRows: undefined, exactIsoDates: true, exactSourceText: true,
      includeCellMarks: true, includeTextSourceMarks: true, keepCellMarkedRows: true, onlyTargetSheet: true
    })
    : null;
  const rawSourceTextMarks = rawSourceTextEvidence ? rawSourceTextEvidence.cellMarks || new Map() : null;
  // v3.2.19 重复账单过滤：指纹按整行计算——源行与其所属分段的表头都含模板表头范围以外的列（模板没取的列如流水号
  //   不同、或分段表头不同都不算重复），Excel 错误值与空白不同。
  const fullSourceRowByNumber = new Map();
  if (sourceFullRows) {
    sourceRowNumbers.forEach((rowNumber, index) => {
      if (index > 0) {
        fullSourceRowByNumber.set(rowNumber, {
          headers: (sourceFullHeaders && sourceFullHeaders[index]) || sourceFullRows[0] || sourceHeaders,
          cells: sourceFullRows[index]
        });
      }
    });
  }
  const sourceIndexByField = new Map();
  const findAccountMapping = createAccountMappingLookup(accountMappingByBankId);
  const issues = [];
  // v3.2.38：没勾选「原始账单为CP932 编码」、文件又不是 UTF-8。整份文件记一条，不带 rowNumber：改选大账号、按地区拆分时
  //   按行筛选提示，不会把它去掉
  if (sourceUndecodableTextRows.length) {
    issues.push({
      type: 'source-text-undecodable',
      fileName: path.basename(String(inputFilePath || '')),
      rowCount: sourceUndecodableTextRows.length,
      rowNumbers: sourceUndecodableTextRows.slice(0, 10)
    });
  }
  const rowMetas = [];
  // 源行号 → 有值但无法识别为日期的 BillDate 原值（如 2026-11-31），映射完成后按行金额判定是否整份拒绝。
  const invalidBillDateBySourceRow = new Map();
  const nameSourceField = normalizeCell(amountMappingRules.nameSourceField);
  const accountSourceField = normalizeCell(amountMappingRules.accountSourceField);
  const signedAmountSourceField = normalizeCell(amountMappingRules.signedAmountSourceField);
  // v3.2.31：按账单币种维护的网银账户号要等该行币种确定后才知道清结算账号。映射时 MerchantId 先写占位值（拆分、费用账单行
  //   照常沿用），全部行生成后按各行币种换成清结算账号（见 applyAccountMappingByCurrency 处）。所选大账号是网银账户号时同样处理
  const accountMappingByPlaceholder = new Map();
  const mapsAccountByCurrency = sharesLocations || Object.values(accountMappingByBankId || {}).some((mapping) => mapping && mapping.byCurrency);
  const usesFallbackCurrency = !rowCurrencyFromContent && !sharesLocations;
  // 由账户映射「缺币种时填」补上币种的明细行：账号取币种留空的那一行，不按补上的币种去找别的行
  const rowsWithFilledCurrency = new WeakSet();
  let currentRowCurrencyFilled = false;
  // 币种写死在映射或拆分行里、取自所选大账号的明细行。与上面补上的一样，不是账单里的写法
  const rowsWithPresetCurrency = new WeakSet();
  let currentRowCurrencyPreset = false;
  const hasStatementCurrency = (row) => !rowsWithFilledCurrency.has(row) && !rowsWithPresetCurrency.has(row);
  const markRowCurrencyOrigin = (row) => {
    if (currentRowCurrencyFilled) rowsWithFilledCurrency.add(row);
    if (currentRowCurrencyPreset) rowsWithPresetCurrency.add(row);
  };
  const inheritRowCurrencyOrigin = (row, source) => {
    [rowsWithFilledCurrency, rowsWithPresetCurrency].filter((rows) => rows.has(source)).forEach((rows) => rows.add(row));
  };
  // 币种留空的行只承接认得出的币种（或空币种）：「人民币（离岸）」这类认不出的写法不能落到它名下（⚠️ 资金口径）。
  //   所选大账号的币种、映射里写死的币种不是从账单读的，算认得出
  const currencyMappingTokens = normalizeMappingTokens(mappingByField.Currency);
  const knownCurrencyCodes = new Set(currencyMappings.map((mapping) => mapping && mapping.englishCode)
    .concat(selectedBigAccount && selectedBigAccount.currency, currencyMappingTokens
      .filter((token) => token.startsWith(FIXED_FIELD_VALUE_PREFIX)).map((token) => token.slice(FIXED_FIELD_VALUE_PREFIX.length)))
    .map((code) => normalizeCell(code).toUpperCase()).filter(Boolean));
  // v3.2.38「需要币种映射」：勾选时先按【映射设置】换，没有配置的只认币种代码与完全一致的名称；没有勾选时按各处原来的口径（options）
  const currencyValueLookup = currencyValueMapping ? buildCurrencyValueLookup(currencyValueMapping.pairs, currencyMappings) : null;
  const readCurrencyValue = (rawValue, options) => (currencyValueLookup
    ? { value: resolveMappedCurrencyValue(rawValue, currencyValueLookup), issue: null }
    : resolveCurrencyValue(rawValue, currencyMappings, options));
  // 映射、拆分行里写死的币种不是账单里的写法，不换，只把 usd 写成 USD：账单里的 usd 换算后就是 USD，同一份明细不能有两种写法
  const unifiesCurrencyCodeCase = rowCurrencyFromContent || Boolean(currencyValueLookup);
  // 取币种用的源行：网页表格、分隔符文本里的 1E3、01 会被读取库认成数值 1000、1，正好可能是【映射设置】里的另一种写法，
  //   换回单元格原文（⚠️ 资金口径）。只用来取币种，其他列仍按读取值
  const currencyRowOf = (row, sourceRowNumber) => (inferredTextOf
    ? row.map((value, index) => (typeof value === 'string' ? value : inferredTextOf(sourceRowNumber - 1, sourceColumnOffset + index) ?? value))
    : row);
  // 币种取自账单、没有配置、也不是币种代码的行。按行看来源，不按写法豁免：映射里写死的币种与账单里的写法可能同名
  const tableCurrencyCodes = new Set(currencyMappings.map((mapping) => normalizeCell(mapping && mapping.englishCode).toUpperCase()).filter(Boolean));
  const hasUnconfiguredCurrency = (row, currency) => currency !== '' && hasStatementCurrency(row) && !tableCurrencyCodes.has(currency.toUpperCase());
  // 拆分 / 合并账单里因币种写法没有配置而不能合并的子行：[{ currency, rowNumber }]，整份读完后与其他行一起报
  const unconfiguredMergeCurrencies = [];
  // 要等选定大账号以后才能核对币种的合并组：第几段表头 → 写法 → 合并组
  const deferredMergeCurrencyChecks = new Map();
  // 明细行的 MerchantId 是占位值时，它按币种换出的清结算账号（换不出为空串）；不是占位值时返回 null
  const resolvePlaceholderAccount = (row, currency) => {
    const pending = accountMappingByPlaceholder.get(row[orderedTargetFields.indexOf('MerchantId')]);
    if (!pending) return null;
    if (rowsWithFilledCurrency.has(row) && pending.mapping.clearingAccountId) return String(pending.mapping.clearingAccountId);
    return resolveClearingAccountByCurrency(pending.mapping, currency, { knownCurrencyCodes });
  };
  const accountPlaceholder = (bankId, mapping) => {
    const placeholder = `\u0000account-by-currency:${bankId}`;
    accountMappingByPlaceholder.set(placeholder, { bankId, mapping });
    return placeholder;
  };
  const selectedMerchantId = selectedBigAccount?.accountMapping?.byCurrency
    ? accountPlaceholder(normalizeCell(selectedBigAccount.merchantId), selectedBigAccount.accountMapping)
    : normalizeCell(selectedBigAccount?.merchantId);
  const selectedCurrency = normalizeCell(selectedBigAccount?.currency);
  // 大账号由用户选定的模板还没有选定账号时（先读取、再选账号）：各行的币种随后换成所选大账号的币种，账单里怎么写都不影响结果。
  //   拆分 / 合并明细里要合并的几行例外，见 deferMergeCurrencyCheck
  const currencyDecidedByBigAccount = !selectedMerchantId && !rowCurrencyFromContent
    && normalizeMappingTokens(mappingByField.MerchantId)[0] === `${FIXED_FIELD_VALUE_PREFIX}__MULTI_BIG_ACCOUNT__`;
  const amountSplitEnabled = Boolean(amountSplitByField && amountSplitByField.enabled);
  const amountSplitRules = amountSplitEnabled && Array.isArray(amountSplitByField.rules)
    ? amountSplitByField.rules
    : [];
  // v3.2.28「发生额存在负数」（spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md §4.2）：
  //   取自 Credit / Debit 映射字段的负数发生额转到对侧并去掉负号（直接映射、按字段区分发生额、拆分行的行级映射与按字段区分；
  //   按正负号拆分、费用账单行不转换）。导出目标缺 Credit 或 Debit 列时无处可转，不转换。
  const negativeAmountConversionEnabled = amountMappingRules.negativeAmountConversion === true
    && Array.isArray(orderedTargetFields)
    && orderedTargetFields.includes('Credit Amount')
    && orderedTargetFields.includes('Debit Amount');
  const billSplitEnabled = Boolean(billSplitMerge && billSplitMerge.enabled);
  // 余额只在取账单余额列时用到 Balance 映射：主映射 Balance 为「无」时生成配置已去掉该映射，为「通过发生额计算」时余额按发生额
  //   推导，两种情况下 Balance 映射的源列（含拆分映射的）都不参与计算、作标识时按原文；Balance 列也不写进明细，
  //   这一列读到的长数字不提示（release 审查）
  const mainBalanceTokens = normalizeMappingTokens((mappingByField || {}).Balance);
  const balanceFromStatementColumn = mainBalanceTokens.length > 0
    && !(mainBalanceTokens.length === 1 && mainBalanceTokens[0] === BALANCE_CALCULATED_MAPPING_VALUE);
  const unusedBalanceTargetIndex = balanceFromStatementColumn ? -1 : orderedTargetFields.indexOf('Balance');
  // P1 Fix B (PR #16 review): 双保险，只接受 rowStatus === 'completed' 的拆分行；
  // main.js buildBillSplitMergeConfig 已 filter 过一次，这里再过滤防止未来某个路径绕过。
  const billSplitRows = billSplitEnabled && Array.isArray(billSplitMerge.billSplitRows)
    ? billSplitMerge.billSplitRows.filter((r) => r && r.rowStatus === 'completed')
    : [];
  // 拆分设置的第一行；与它合并的行算同一条（合并组的编号是组内最小的序号）
  const billSplitSlotOf = (row) => Number(row.mergedGroupSeq ?? row.seqNo);
  const billSplitLeadRow = billSplitRows.reduce((lead, row) => (!lead || billSplitSlotOf(row) < billSplitSlotOf(lead) ? row : lead), null);
  const isBillSplitLead = (row) => Object.is(billSplitSlotOf(row), billSplitSlotOf(billSplitLeadRow));
  const billSplitAmountRules = billSplitEnabled && Array.isArray(billSplitMerge.billSplitAmountRules)
    ? billSplitMerge.billSplitAmountRules
    : [];
  const billSplitSignedField = billSplitEnabled
    ? normalizeCell(billSplitMerge.signedAmountSourceField)
    : '';
  const billSplitSignedTargetSeqNos = billSplitEnabled && Array.isArray(billSplitMerge.signedAmountTargetSeqNos)
    ? billSplitMerge.signedAmountTargetSeqNos
    : [];
  const billSplitByFieldTargetSeqNos = billSplitEnabled && Array.isArray(billSplitMerge.byFieldAmountTargetSeqNos)
    ? billSplitMerge.byFieldAmountTargetSeqNos
    : [];
  // v3.2.19：费用账单发生额公式。main.js 只在启用特殊取值且有已完成的费用账单行时下发（已校验）。
  const billSplitFeeFormula = billSplitEnabled
      && Array.isArray(billSplitMerge.feeAmountFormula)
      && billSplitMerge.feeAmountFormula.length > 0
    ? billSplitMerge.feeAmountFormula
    : null;
  // v3.2.21：费用账单「字段映射特殊处理」。main.js 只在勾选且有已完成的费用账单行时下发（已校验）；
  //   这里再挡一次不允许覆盖的字段（账户号、币种、发生额、余额），不在本次导出字段中的项忽略。
  const billSplitFeeFieldMappings = billSplitEnabled
      && Array.isArray(billSplitMerge.feeFieldMappings)
      && billSplitMerge.feeFieldMappings.length > 0
    ? normalizeFeeFieldMappings(billSplitMerge.feeFieldMappings)
      .filter((item) => item.templateField && !isFeeFieldMappingTemplateFieldExcluded(item.templateField))
      .map((item) => ({ ...item, targetIndex: orderedTargetFields.indexOf(item.templateField) }))
      .filter((item) => item.targetIndex >= 0)
    : [];
  // 费用账单行被覆盖的目标列下标：底稿中这些列读到的长数字不随费用账单行提示
  const billSplitFeeFieldTargetIndexes = new Set(billSplitFeeFieldMappings.map((item) => item.targetIndex));
  // 费用行覆盖的 ValueDate 列（写出前按主映射同口径规范化，可能为空）
  const feeValueDateTargetIndexes = billSplitFeeFieldMappings.filter((item) => item.templateField === 'ValueDate').map((item) => item.targetIndex);
  // 费用账单行不取自映射的字段：被覆盖的字段，以及由拆分规则取值的 Credit / Debit Amount（特征值未命中提示用）
  const billSplitFeeRowUnmappedTargets = new Set(['Credit Amount', 'Debit Amount']
    .concat(billSplitFeeFieldMappings.map((item) => item.templateField)));
  // 非 0 ÷ 0 的源行号：整份读完后一次报错列出（合计行不计入）。
  const feeFormulaDivisionByZeroRowNumbers = [];
  let currentRowFeeFormulaDivisionByZero = false;
  // v3.2.28「发生额存在负数」：当前源行的子行有负数发生额（含未转换的）、有子行无法确认、有两侧都有值的子行被当成 0 丢弃
  //   （都在按收支为空或 0 丢弃子行之前记下，见 expandBillSplitForRow）
  let currentRowNegativeAmountFound = false;
  let currentRowNegativeAmountUnreadable = false;
  let currentRowNegativeAmountDroppedBoth = false;
  // v3.2.28「发生额存在负数」：整份读完后一次报错列出的源行号（合计行不计入，代码审查第 1 轮 P1）——
  //   负数另一侧的值无法确认（#N/A 等），以及合并账单里负数子行两侧都有值（合并求净额后生成时看不到这一子行）
  const negativeAmountUnreadableRowNumbers = [];
  const negativeAmountMergeConflictRowNumbers = [];
  // 「币种取自账单内容」：合并组内有发生额的子行币种为空或不一致的源行号，整份读完后一次报错（Codex 审查第 3 轮 P1）
  const rowCurrencyMergeUnresolvedRowNumbers = [];
  // v3.2.31：账户映射按币种维护或共用地区时，同一合并组的子行币种、账号不同的源行号
  const accountMergeUnresolvedRowNumbers = [];
  // P1 Fix A (PR #16 review): reuseModuleMapping === false 时非金额字段走弹框 1 的独立 lookup
  const billSplitReuseModuleMapping = billSplitEnabled
    ? billSplitMerge.reuseModuleMapping !== false
    : true;
  const billSplitMappingByField = billSplitEnabled
      && billSplitMerge.billSplitMappingByTargetField
      && typeof billSplitMerge.billSplitMappingByTargetField === 'object'
    ? billSplitMerge.billSplitMappingByTargetField
    : {};
  const isFixedBillSplitCurrency = (splitRow) => normalizeCell(splitRow.currencySourceField).startsWith(FIXED_FIELD_VALUE_PREFIX);
  // P2 Fix D (PR #16 review): expandBillSplitForRow 的 Name/CardNo per-row 分配需要
  // 知道"当前应该用哪套 mapping 判定"——reuseModuleMapping=true 时用主模板 mappingByField，
  // false 时用 billSplitMappingByField。每个 source row 在进入拆分前 (见外层 forEach) 更新。
  let billSplitEffectiveMappingByField = null;
  // v3.2.19：根据字段值过滤账单——只有命中过滤规则的源行走拆分/合并，其余行走主映射；不开启时全部源行走拆分。
  //   main.js 只在拆分与过滤都开启、规则有效时下发 rowFilterRules。
  const billSplitRowFilterRules = billSplitEnabled
      && Array.isArray(billSplitMerge.rowFilterRules)
      && billSplitMerge.rowFilterRules.length > 0
    ? billSplitMerge.rowFilterRules
    : null;
  let matchedCreditCount = 0;
  let matchedDebitCount = 0;
  let matchedBillSplitCount = 0;
  let billSplitPathRowCount = 0;

  sourceHeaders.forEach((header, index) => {
    const normalizedHeader = normalizeCell(header);

    if (normalizedHeader && !sourceIndexByField.has(normalizedHeader)) {
      sourceIndexByField.set(normalizedHeader, index);
    }
  });

  // v3.2.21 B112：长整数按原文还原的单元格（读取层只替换数据行）。发生额、余额取值的列仍用读取库的数值：
  //   余额按数值计算，明细与余额须是同一个值（与修改前一致），这类值照常按无法核对原值提示。
  //   其余列记下还原出的原文，诊断内容据此不写完整号码。
  const restoredLongIntegerTexts = new Set();
  let restoredLongIntegerMaxLength = 0;
  // 诊断内容（报错文件、活动日志）中把按原文还原的长数字换成位数，明细中的值不变。
  //   诊断值可能是多列拼接（如两列拼成币种），在每段连续数字里逐位置找最长的还原原文
  const maskRestoredLongIntegers = (text) => {
    if (!restoredLongIntegerTexts.size || typeof text !== 'string' || !text) return text;
    return text.replace(/\d{16,}/g, (digits) => {
      let masked = '';
      let index = 0;
      while (index < digits.length) {
        let matchedLength = 0;
        for (let length = Math.min(restoredLongIntegerMaxLength, digits.length - index); length >= 16; length -= 1) {
          if (restoredLongIntegerTexts.has(digits.slice(index, index + length))) {
            matchedLength = length;
            break;
          }
        }
        if (matchedLength) {
          masked += `（${matchedLength}位数值）`;
          index += matchedLength;
        } else {
          masked += digits[index];
          index += 1;
        }
      }
      return masked;
    });
  };
  // 发生额取值的映射与字段、决定计入哪一方的条件字段（明细+余额账单核对逐行判断实际查看的源单元格用，见 collectAmountSourceFields）
  const amountValueSources = [];
  const amountSourceFields = collectAmountSourceFields(amountValueSources);
  if (Array.isArray(sourceLongIntegerReadValues)) {
    const amountColumns = new Set();
    sourceHeaders.forEach((header, index) => {
      if (amountSourceFields.has(normalizeCell(header))) amountColumns.add(index);
    });
    sourceRows.forEach((row, index) => {
      const readValues = index > 0 ? sourceLongIntegerReadValues[index] : null;
      if (!(readValues instanceof Map) || !Array.isArray(row)) return;
      readValues.forEach((value, columnIndex) => {
        if (amountColumns.has(columnIndex)) {
          row[columnIndex] = value;
          return;
        }
        const restored = normalizeCell(row[columnIndex]);
        restoredLongIntegerTexts.add(restored);
        restoredLongIntegerMaxLength = Math.max(restoredLongIntegerMaxLength, restored.length);
      });
    });
  }

  // 实际参与发生额、余额计算的源字段（与生成时的取值分支一致；只保存供恢复、不参与计算的映射不算，该列按原文）：
  //   - 主映射 Balance；拆分不复用模块映射时拆分映射的 Balance；
  //   - 有行走主映射时（未开拆分，或开了「根据字段值过滤账单」）：按字段区分发生额的规则字段，或按正负号拆分的字段，
  //     或 Credit / Debit 映射（含逻辑取值的候补字段、特征值的源字段），三者按优先级只取生效的一种；
  //   - 拆分：逐行按实际的发生额分支——费用账单公式字段、按正负号拆分的字段、按字段区分发生额的规则字段，
  //     或该行的收入（费用账单行除外）/ 支出字段
  // valueSources 另记发生额（不含余额）取值的来源，供明细+余额账单核对逐行按取值顺序判断实际查看的源单元格（release/v3.2.27
  //   集成审查第 5 轮）：{ mapping } 为映射值（含逻辑取值、特征值），{ field } 为直接读取的源字段，另含决定这一行是否计入、
  //   计入哪一方的条件字段（按字段区分发生额的条件、拆分的「根据字段值过滤账单」字段）；条件字段不进返回的字段集合。
  //   条件字段另记匹配方式（{ field, matches } 为按字段区分发生额的一条规则，{ field, rowFilter } 为拆分的过滤字段），
  //   供核对按银行显示的文字再判断一次（release/v3.2.27 集成审查第 6 轮）
  function collectAmountSourceFields(valueSources = []) {
    const fields = new Set();
    const noteValueField = (field) => valueSources.push({ field });
    const noteCondition = (rule) => valueSources.push({
      field: rule && rule.conditionField,
      matches: (value) => matchAmountSplitConditionValue(value, String((rule && rule.conditionValue) ?? ''))
    });
    // 映射 token、按 readSourceCell 读取的拆分设置字段：以固定值前缀开头的是固定值，不是源列
    const addField = (field) => {
      const normalized = normalizeCell(field);
      if (normalized && !normalized.startsWith(FIXED_FIELD_VALUE_PREFIX)) fields.add(normalized);
    };
    // 逻辑取值的候补字段、特征值的源字段、主映射按字段区分发生额的规则字段：读取时按真实表头取，不解释任何前缀
    const addSourceField = (field) => {
      const normalized = normalizeCell(field);
      if (normalized) fields.add(normalized);
    };
    // 特征值（直接映射或逻辑取值的候补）按其规则读取的源列
    const addFeatureFilterSourceField = (featureFilterId) => {
      const featureFilter = featureFilters && featureFilters[featureFilterId];
      if (featureFilter) addSourceField(featureFilter.sourceField);
    };
    const addMapping = (mappingValue) => normalizeMappingTokens(mappingValue).forEach((token) => {
      const logicValueFields = parseLogicValueToken(token);
      if (logicValueFields !== null) {
        logicValueFields.forEach((field) => {
          const featureFilterRef = parseLogicValueFeatureFilterRef(field);
          if (featureFilterRef !== null) addFeatureFilterSourceField(featureFilterRef);
          else addSourceField(field);
        });
        return;
      }
      const featureFilterId = parseFeatureFilterToken(token);
      if (featureFilterId !== null) {
        addFeatureFilterSourceField(featureFilterId);
        return;
      }
      addField(token);
    });
    // 主映射的 Balance 只在有行用它出余额时计入：未开拆分、开了「根据字段值过滤账单」（未命中的行走主映射），或拆分行复用
    //   模块映射；拆分且不复用、不过滤时所有行的余额都取拆分映射，主映射 Balance 的源列作标识时按原文（release 审查）
    if (balanceFromStatementColumn && (!billSplitEnabled || billSplitRowFilterRules || billSplitReuseModuleMapping)) {
      addMapping((mappingByField || {}).Balance);
    }
    if (balanceFromStatementColumn && billSplitEnabled && !billSplitReuseModuleMapping) addMapping(billSplitMappingByField.Balance);
    const addAmountMapping = (mappingValue) => {
      valueSources.push({ mapping: mappingValue });
      addMapping(mappingValue);
    };
    const addAmountField = (field) => {
      noteValueField(field);
      addField(field);
    };
    if (!billSplitEnabled || billSplitRowFilterRules) {
      if (amountSplitEnabled) {
        amountSplitRules.forEach((rule) => {
          addSourceField(rule && rule.mappedField);
          noteValueField(rule && rule.mappedField);
          noteCondition(rule);
        });
      } else if (signedAmountSourceField) {
        addAmountMapping(signedAmountSourceField);
      } else {
        addAmountMapping((mappingByField || {})['Credit Amount']);
        addAmountMapping((mappingByField || {})['Debit Amount']);
      }
    }
    // 拆分的「根据字段值过滤账单」决定这一行走拆分还是主映射，发生额随之不同
    if (billSplitRowFilterRules) {
      collectBillSplitRowFilterFields(billSplitRowFilterRules).forEach((field) => valueSources.push({ field, rowFilter: true }));
    }
    // 拆分行逐行按 expandBillSplitForRow 的发生额分支取字段（两处须同步）；拆分设置的字段都按 readSourceCell 读取
    const hasSignedTargets = billSplitSignedTargetSeqNos.length > 0;
    const hasByFieldTargets = billSplitByFieldTargetSeqNos.length > 0;
    // 与 evaluateBillSplitAmountRulesForRow 同一口径：没有 mappedField 的规则取第一条有 mappedField 的规则的字段；
    //   费用账单行只有支出，只读支出规则（debitOnly）
    const fallbackRule = billSplitAmountRules.find((rule) => rule && rule.mappedField);
    const addBillSplitRuleFields = (debitOnly) => billSplitAmountRules.forEach((rule) => {
      const targetField = normalizeCell(rule && rule.targetField);
      if (targetField !== 'Debit Amount' && (debitOnly || targetField !== 'Credit Amount')) return;
      addAmountField(rule.mappedField || (fallbackRule ? fallbackRule.mappedField : ''));
      noteCondition(rule);
    });
    billSplitRows.forEach((row) => {
      if (row.isFeeBill && billSplitFeeFormula) {
        billSplitFeeFormula.forEach((item) => addAmountField(item && item.field));
      } else if (hasSignedTargets && billSplitSignedTargetSeqNos.includes(row.seqNo) && billSplitSignedField) {
        addAmountField(billSplitSignedField);
      } else if (hasByFieldTargets && billSplitByFieldTargetSeqNos.includes(row.seqNo) && billSplitAmountRules.length) {
        addBillSplitRuleFields(row.isFeeBill);
      } else if ((billSplitSignedField || billSplitAmountRules.length) && !hasSignedTargets && !hasByFieldTargets) {
        if (billSplitSignedField) addAmountField(billSplitSignedField);
        else addBillSplitRuleFields(row.isFeeBill);
      } else {
        if (!row.isFeeBill) addAmountField(row.creditSourceField);
        addAmountField(row.debitSourceField);
      }
    });
    return fields;
  }

  const compiledBillSplitRowFilter = billSplitRowFilterRules
    ? compileBillSplitRowFilter(billSplitRowFilterRules, sourceIndexByField)
    : null;
  // 「发生额存在负数」：「根据字段值过滤账单」决定一行走拆分还是主映射，两套映射取到的收支可以不同。换边前与取值一并核对
  //   过滤规则用到的条件格（见 conditionUnverified），条件格是没有缓存结果的公式等时无法确认这一行该用哪套映射
  //   （release/v3.2.28 审查第 3 轮 P1）
  const billSplitRowFilterConditionPlan = billSplitRowFilterRules
    ? Array.from(new Set(collectBillSplitRowFilterFields(billSplitRowFilterRules)
      .map((field) => sourceIndexByField.get(normalizeCell(field)))
      .filter((index) => Number.isInteger(index))))
      .map((index) => ({ index, condition: true }))
    : [];
  // 主映射的币种与发生额只给未命中的行用：命中行按未开过滤时的口径计算底稿（主映射不取币种），
  // 拆分行币种单元格为空时不回落到主映射币种，也不为命中行记主映射的币种提示。
  const mainMappingForBillSplitRows = compiledBillSplitRowFilter
    ? Object.fromEntries(Object.entries(mappingByField || {}).filter(([targetField]) => targetField !== 'Currency'))
    : mappingByField;
  // v3.2.21：拆分输出行实际沿用映射的字段所用的特征值，按最终输出提示未命中：拆分行的 Credit / Debit 由拆分配置取值，
  //   费用账单行另去掉被字段映射特殊处理覆盖的字段。每条源行按其输出行的种类取并集。
  const billSplitBaseMapping = billSplitEnabled && !billSplitReuseModuleMapping ? billSplitMappingByField : mainMappingForBillSplitRows;
  //   只看本次导出的字段（库中残留、已不导出的映射所用的特征值不参与输出）。
  const exportedTargetFieldSet = new Set(orderedTargetFields);
  const collectFeatureFilterIdSetExcept = (mapping, excludedTargets) => new Set(collectFeatureFilterIds(
    Object.fromEntries(Object.entries(mapping || {}).filter(([targetField]) => (
      exportedTargetFieldSet.has(targetField) && !excludedTargets.has(targetField)
    )))
  ));
  const billSplitRowFeatureFilterIdSet = collectFeatureFilterIdSetExcept(billSplitBaseMapping, new Set(['Credit Amount', 'Debit Amount']));
  const billSplitFeeRowFeatureFilterIdSet = collectFeatureFilterIdSetExcept(billSplitBaseMapping, billSplitFeeRowUnmappedTargets);

  // v3.2.16：字段筛选特征值——实际生效的映射（拆分且不复用时为拆分映射，否则为主映射）用到 token 时启用；
  // v3.2.18：每个用到的特征值每行只计算一次，选同一特征值的目标字段共用同一个结果，再各自走后续规范化（日期、金额等）。
  // 不复用时主映射里残留的该值不输出，不启用、也不记未命中提示。
  // v3.2.19：根据字段值过滤账单时未命中的行走主映射，主映射与拆分映射用到的特征值都启用；未命中提示只记该行所走映射用到的。
  // v3.2.21：逻辑取值候补引用的特征值同样按所在映射启用，但不计入未命中提示（未筛出视为空、取下一个候补）。
  const mainPathFeatureFilterIds = collectFeatureFilterIds(mappingByField);
  const billSplitPathFeatureFilterIds = billSplitEnabled && !billSplitReuseModuleMapping
    ? collectFeatureFilterIds(billSplitMappingByField)
    : mainPathFeatureFilterIds;
  const mainPathLogicValueFeatureFilterIds = collectLogicValueFeatureFilterIds(mappingByField);
  const billSplitPathLogicValueFeatureFilterIds = billSplitEnabled && !billSplitReuseModuleMapping
    ? collectLogicValueFeatureFilterIds(billSplitMappingByField)
    : mainPathLogicValueFeatureFilterIds;
  const mainPathEffective = !billSplitEnabled || billSplitReuseModuleMapping || Boolean(compiledBillSplitRowFilter);
  const activeFeatureFilterIds = [];
  const activateFeatureFilterIds = (ids) => {
    ids.forEach((id) => {
      if (!activeFeatureFilterIds.includes(id)) {
        activeFeatureFilterIds.push(id);
      }
    });
  };
  if (billSplitEnabled) {
    activateFeatureFilterIds(billSplitPathFeatureFilterIds);
    activateFeatureFilterIds(billSplitPathLogicValueFeatureFilterIds);
  }
  if (mainPathEffective) {
    activateFeatureFilterIds(mainPathFeatureFilterIds);
    activateFeatureFilterIds(mainPathLogicValueFeatureFilterIds);
  }
  const mainPathFeatureFilterIdSet = new Set(mainPathFeatureFilterIds);
  const billSplitPathFeatureFilterIdSet = new Set(billSplitPathFeatureFilterIds);
  const activeFeatureFilters = activeFeatureFilterIds.map((id) => {
    const rawRule = featureFilters && Object.prototype.hasOwnProperty.call(featureFilters, id) ? featureFilters[id] : null;
    if (!rawRule) {
      throw new FileValidationError('FILE_READ', '特征值：映射选择的特征值不存在，请在映射关系管理中重新选择');
    }
    const name = normalizeCell(rawRule.name);
    const rule = normalizeFeatureFilterRule(rawRule, { name });
    const sourceIndex = sourceIndexByField.get(rule.sourceField);
    if (sourceIndex === undefined) {
      throw new FileValidationError('FILE_READ', `映射字段不存在：${rule.sourceField}`);
    }
    return { id, name, rule, sourceIndex };
  });
  const activeFeatureFilterById = new Map(activeFeatureFilters.map((item) => [item.id, item]));
  // v3.2.21 B112：读取层按原文还原后仍是超出安全整数范围的数字（文件里只有近似值）时，按源字段记下当前行读到的位数，
  //   该行导出为明细时提示（long-number-unverified）。只在主循环处理一行期间记录（currentRowUnverifiedCells 非空），
  //   只记最终写进明细的取值（拆分行不记主映射的试算，特征值在被映射取用时记）。
  //   不记读到的值：这类列多是卡号、账号，提示会写进报错文件与活动日志
  let currentRowUnverifiedCells = null;
  const inputFileName = path.basename(String(inputFilePath || ''));
  const creditExportIndex = orderedTargetFields.findIndex((field) => normalizeCell(field) === 'Credit Amount');
  const debitExportIndex = orderedTargetFields.findIndex((field) => normalizeCell(field) === 'Debit Amount');
  const isExportedDetailRow = (rowArray) => isDetailExportAmountRow(
    creditExportIndex < 0 ? '' : rowArray[creditExportIndex],
    debitExportIndex < 0 ? '' : rowArray[debitExportIndex],
    { hasCredit: creditExportIndex >= 0, hasDebit: debitExportIndex >= 0 }
  );
  const noteSourceCell = (sourceField, value) => {
    if (currentRowUnverifiedCells && isUnverifiedLongNumber(value) && !currentRowUnverifiedCells.has(sourceField)) {
      currentRowUnverifiedCells.set(sourceField, BigInt(value).toString().replace('-', '').length);
    }
    return value;
  };
  // 一行源数据的特征值 { id → 值 }；主循环逐行更新 currentRowFeatureValues。
  const extractRowFeatureValues = (row) => new Map(activeFeatureFilters.map((item) => (
    [item.id, extractFeatureValue(row[item.sourceIndex], item.rule)]
  )));
  let currentRowFeatureValues = new Map();
  // v3.2.35「存在Pending账单」：targets 为反向明细里要取终态值的列，按输出行的种类各算一份（主映射 / 拆分行 / 费用账单行）
  const pendingBillClassifier = pendingBillConfig
    ? compilePendingBillConfig(pendingBillConfig, { sourceIndexByField, featureFilters })
    : null;
  const pendingBillTargetsOf = (lookup, extraSources = []) => (pendingBillConfig
    ? collectPendingBillTargets({ config: pendingBillConfig, lookups: [lookup], extraSources, featureFilters })
    : []);
  const pendingBillTargets = {
    main: pendingBillTargetsOf(mappingByField),
    split: pendingBillTargetsOf(billSplitBaseMapping),
    fee: pendingBillTargetsOf(
      Object.fromEntries(Object.entries(billSplitBaseMapping || {}).filter(([field]) => (
        !billSplitFeeFieldMappings.some((item) => item.templateField === field)
      ))),
      billSplitFeeFieldMappings.filter((item) => item.valueType === 'field')
        .map((item) => ({ targetField: item.templateField, sourceField: item.value }))
    )
  };
  // 识别值与存下的原始明细取单元格原文；原文无法核对的列不存进明细（之后改识别字段时据此拒绝重算）
  function classifyPendingBillRow(row, sourceRowNumber) {
    const marks = ((accountSourceMarks || sourceCellMarks) && (accountSourceMarks || sourceCellMarks).get(sourceRowNumber)) || null;
    const rowMark = marks && marks.get(-1);
    const markAt = (index) => (marks ? marks.get(sourceColumnOffset + index) : null);
    // ="…" 这种写死的文本：以公式里写的为准（存的结果可能是改公式之前的）；不是这种写法时为 null
    const constantTextOf = (mark) => {
      const matched = mark && /^"((?:[^"]|"")*)"$/.exec(mark.unknownFormula);
      return matched ? matched[1].replace(/""/g, '"') : null;
    };
    const isUnreadable = (index) => {
      if (!accountSourceMarks) {
        // 原生工作簿：公式存的结果可能没有随引用的单元格更新，不当成原值
        const mark = markAt(index);
        if (!mark) return false;
        return mark.excelError !== undefined || mark.unknownValue !== undefined || (mark.unknownFormula !== undefined && constantTextOf(mark) === null);
      }
      if (rowMark && rowMark.unknownValue !== undefined) return true;
      const mark = markAt(index);
      if (mark && typeof mark.sourceText === 'string') return mark.sourceText.includes('\uFFFD');
      if (mark && (mark.excelError !== undefined || mark.unknownFormula !== undefined)) return true;
      if (mark && mark.unknownValue !== undefined) return !mark.excelTextConstant;
      return normalizeCell(row[index]) !== '' && typeof row[index] !== 'string';
    };
    const originals = accountSourceMarks
      ? row.map((value, index) => {
        const mark = markAt(index);
        return mark && typeof mark.sourceText === 'string' ? mark.sourceText : value;
      })
      : (marks ? row.map((value, index) => constantTextOf(markAt(index)) ?? value) : row);
    return {
      ...pendingBillClassifier.classify(row, extractRowFeatureValues(row), { originals, isUnreadable }),
      source: originals,
      unreadable: marks || accountSourceMarks ? sourceHeaders.map((_header, index) => index).filter(isUnreadable) : []
    };
  }

  // v3.2.38（B386、B388 ⚠️ 资金口径）：有一段表头与模板不同、或汇总行以后还有交易时整份拒绝，不再漏读或按别的段的列取数
  if (sourceSheet) {
    const columnsOf = (mappingValues) => mappingValues
      .flatMap((mappingValue) => balanceStatementSourcePlan(mappingValue, { tagFeatureFilters: true }))
      .flatMap((entry) => entry.logic || [entry])
      .map(({ index, featureFilterId }) => ({ index, isText: featureFilterId !== undefined }));
    const rowFilter = Array.isArray(preprocessRowFilterRules) && preprocessRowFilterRules.length
      ? compileRowFilterRules(preprocessRowFilterRules, sourceIndexByField, { missingMessage: PREPROCESS_ROW_FILTER_MISSING_MESSAGE })
      : null;
    assertNoMisreadSegments({
      fileName: path.basename(String(inputFilePath || '')),
      sheet: sourceSheet,
      headers: sourceHeaders,
      headerRowNumbers: [sourceRowNumbers[0], ...headerBreaks],
      summaryBreak: sourceSummaryBreak,
      dateColumns: columnsOf([(mappingByField || {}).BillDate].concat(billSplitReuseModuleMapping ? [] : [billSplitMappingByField.BillDate])),
      amountColumns: columnsOf(amountValueSources.filter((source) => !source.matches && !source.rowFilter)
        .map((source) => (source.mapping !== undefined ? source.mapping : source.field))),
      // 收、支分两列直接取值时，一行只会有一侧有数（两侧都有的，生成时整份拒绝）
      amountSides: billSplitEnabled || amountSplitEnabled || signedAmountSourceField ? null
        : ['Credit Amount', 'Debit Amount'].map((field) => columnsOf([(mappingByField || {})[field]]).map(({ index }) => index)),
      // 被「过滤账单」排除的行不生成明细，不算
      hasReadAmount: (row) => (!rowFilter || matchesRowFilterRules(row, rowFilter)) && rowHasMappedAmount(row),
      hasReadDate: hasBillDateText,
      excelDateSystem,
      dateParseOrder
    });
    // 核对完就放掉，不在映射期间占着内存
    sourceSheet.rows = null;
  }

  // v3.2.21：原始账单预处理「跨 Sheet 回填」——在「过滤账单」之前，按配对值从同一工作簿的来源 sheet 回填待回填行的
  //   空单元格；配不上的行移除（不进入之后的过滤、映射与统计）并记入 issues。查重指纹仍取读到的原始单元格
  //   （fullSourceRowByNumber）。依赖特征值（账单日期区间提示按映射取日期），故放在特征值初始化之后。
  const crossSheetBackfillContext = crossSheetBackfillRule ? resolveCrossSheetBackfillMappingContext() : null;
  // 不能单独填写的区域（合并单元格、数组公式）：按列、按区间查询（见 createUnwritableCellLookup），不随账单追加而平方级
  //   增长（逐行合并的大账单），也不按区域跨越的行数分配内存
  const isUnwritableCell = createUnwritableCellLookup(sourceUnwritableRanges);
  const crossSheetBackfill = applyCrossSheetBackfill({
    rows: sourceRows,
    rowNumbers: sourceRowNumbers,
    sourceIndexByField,
    rule: crossSheetBackfillRule,
    readSourceSheet(sheetName) {
      // 网页（HTML）格式的表格：读取库按显示文本推断类型，单元格原文（编号的前导零、日期写法）在配对前已丢失（00123 与 123
      //   读成同一个数、09/10/2026 按月在前读成 9 月 10 日），无法按原值配对与回填，明确拒绝（只在确有待回填行时）
      if (isHtmlWorkbookFile(inputFilePath)) {
        throw new FileValidationError(
          'FILE_READ',
          `${CROSS_SHEET_BACKFILL_LABEL}：原始账单是网页（HTML）格式的表格，读取时会丢失单元格原文（如编号的前导零、日期写法），无法按原值配对和回填，请用 Excel 另存为 xlsx 后重新导入`
        );
      }
      const sheetNames = Array.isArray(workbookSheetNames) ? workbookSheetNames : listSheetNames(inputFilePath);
      // 内容为 ODS 时读取库的工作表键是表名属性原文（不解码字符引用，Cash & Bank 的键是 Cash &amp; Bank）：规则中的表名是
      //   工作簿中看到的实际名称，按实际名称找到工作表，再用它的读取键读表（不按键直接比，避免字面名为 Cash &amp; Bank 的另一张表
      //   被当成来源）。工作表与读取库的键对不上时无法确认，拒绝（第二十九轮）。其他格式的表名读取库已解码，按原名比对
      const odsSheets = workbookOdsSheetEntries !== undefined ? workbookOdsSheetEntries : odsSheetNameEntries(inputFilePath);
      let sheetKey = sheetName;
      if (odsSheets) {
        const keys = odsSheets.map((entry) => entry.key);
        if (odsSheets.some((entry) => entry.ambiguous) || keys.length !== sheetNames.length
          || keys.some((key, index) => key !== sheetNames[index])) {
          throw new FileValidationError(
            'FILE_READ',
            `${CROSS_SHEET_BACKFILL_LABEL}：原始账单（ODS）的工作表名称无法核对，无法确认来源 Sheet，请用 Excel 另存为 xlsx 后重新导入`
          );
        }
        const matched = odsSheets.filter((entry) => entry.name === sheetName);
        sheetKey = matched.length === 1 ? matched[0].key : null;
      } else if (!sheetNames.includes(sheetName)) {
        sheetKey = null;
      }
      if (sheetKey === null) {
        throw new FileValidationError('FILE_READ', `${CROSS_SHEET_BACKFILL_LABEL}：原始账单中没有名为「${sheetName}」的 Sheet`);
      }
      // 来源表就是模板读取的主表（如银行调整了 Sheet 顺序）：同表内另一笔同额交易会被当成来源，失去跨表依据，明确报错
      const mainSheetName = readOptions && readOptions.sheetName ? readOptions.sheetName : sheetNames[0];
      if (sheetKey === mainSheetName) {
        throw new FileValidationError(
          'FILE_READ',
          `${CROSS_SHEET_BACKFILL_LABEL}：来源 Sheet「${sheetName}」就是模板读取的主表（第一个 Sheet），不能从主表自身回填，请核对 Sheet 顺序或规则设置`
        );
      }
      // 来源 sheet 整张为空时不按「文件为空」报错，交给来源表头校验报出表名与所需字段
      // 只解析来源 sheet（工作簿其余 sheet 不解析）
      return readRowsWithMetadata(inputFilePath, [], {
        sheetName: sheetKey, readGuard: readOptions && readOptions.readGuard, allowEmpty: true, exactIsoDates: true, onlyTargetSheet: true,
        // 没有缓存结果的公式（含读取库读成 false 的布尔公式）按空值读取，不提供配对键或回填值
        blankUncachedFormulas: true
      });
    },
    excelDateSystem,
    sourceFileName: path.basename(String(inputFilePath || '')),
    // 会话内区分同名文件（不同目录下的 Statement.xlsx），告警展示时只取路径末尾足以区分的几级（见 main.js buildImportWarningDetailLines）
    sourceFilePath: String(inputFilePath || ''),
    // 规则引用的列按各分段表头的整行核对重名（模板只取连续的表头段，段外的同名列同样使规则无法确定指哪一列）；
    //   不按表头定位时整行即全部列
    mainHeaderRows: Array.isArray(sourceHeaderRows) ? sourceHeaderRows : [sourceHeaders],
    mainHeaderColumnOffset: Array.isArray(sourceHeaderRows) ? sourceHeaderColumnOffset : sourceColumnOffset,
    currencyCodes: Array.isArray(crossSheetBackfillCurrencyCodes)
      ? crossSheetBackfillCurrencyCodes
      : currencyMappings.map((mapping) => normalizeCell(mapping && mapping.englishCode).toUpperCase()),
    // 读到的空值不是真正可填的空单元格（按物理单元格坐标判断）：返回 'unreadable'（Excel 错误值或公式，见 readers.js
    //   collectSpecialCells 的逐格标记）、'unwritable'（合并单元格或数组公式中左上角以外的位置）或 ''
    isUnreadableCell(rowNumber, columnIndex) {
      const physicalColumn = sourceColumnOffset + columnIndex;
      const rowMarks = sourceCellMarks instanceof Map ? sourceCellMarks.get(rowNumber) : null;
      const mark = rowMarks ? rowMarks.get(physicalColumn) : null;
      if (mark && typeof mark === 'object'
        && (mark.excelError !== undefined || mark.unknownFormula !== undefined || mark.unknownValue !== undefined)) {
        return 'unreadable';
      }
      return isUnwritableCell(rowNumber - 1, physicalColumn) ? 'unwritable' : '';
    },
    ...(crossSheetBackfillContext || {})
  });
  crossSheetBackfill.issues.forEach((issue) => issues.push(issue));

  // v3.2.19：原始账单预处理「过滤账单」——只保留命中过滤规则的源行（原始账单加工表），未命中的行不参与之后的
  //   主映射、拆分/合并、合计行识别与各项统计；保留行的行号仍是源文件物理行号。规则字段不在源文件表头中时拒绝生成。
  const preprocessed = applyPreprocessRowFilter(
    crossSheetBackfill.rows,
    crossSheetBackfill.rowNumbers,
    preprocessRowFilterRules,
    sourceIndexByField
  );
  const { rows, rowNumbers } = preprocessed;

  // 该行是否按拆分映射取值（与主循环 rowUsesBillSplit 同一判定）
  function rowUsesBillSplitPath(row) {
    return billSplitEnabled && (!compiledBillSplitRowFilter || matchesBillSplitRowFilter(row, compiledBillSplitRowFilter));
  }

  // 该行按实际走的映射取到的账单日期原值
  function rawBillDateOf(row) {
    const mappingValue = rowUsesBillSplitPath(row) && !billSplitReuseModuleMapping ? billSplitMappingByField.BillDate : (mappingByField || {}).BillDate;
    return resolveDateRawValueByMapping(mappingValue, row, extractRowFeatureValues(row));
  }

  // 上面的原值换成 yyyy-mm-dd，认不出时为空串
  function resolveRowBillDate(row) {
    const result = normalizeDateExportValue(rawBillDateOf(row), { dateParseOrder, excelDateSystem });
    return result.date ? formatIsoDate(result.date) : '';
  }

  // 该行有没有账单日期。时、月超出范围的 14 位数字也算（见 isDateText）：读到时会按无效日期拒绝，读不到时也不能不提示
  function hasBillDateText(row) {
    return resolveRowBillDate(row) !== '' || isDateText(normalizeCell(rawBillDateOf(row)), dateParseOrder);
  }

  // 跨 Sheet 回填用到的映射口径：日期目标列（BillDate / ValueDate 所用源列，含拆分映射）、每行实际走的映射（主映射或
  //   拆分映射，与主循环 rowUsesBillSplit 同一判定）对应的 BillDate 源列与币种列，以及不能回填的源列——发生额、余额、
  //   币种、账户（MerchantId）所用的源列，含按正负号 / 按字段区分发生额、拆分行的收支 / 币种 / 金额列、拆分的正负号与
  //   按字段区分发生额、费用账单公式用到的字段（金额与币种由银行原值决定，D10）。
  // 按该行实际走的映射求发生额（含按字段区分发生额的条件、特征值取值、费用公式），与生成明细同一口径（v3.2.21）
  function rowHasMappedAmount(row) {
    if (rowUsesBillSplitPath(row)) {
      return billSplitRows.some((splitRow) => {
        const amounts = resolveBillSplitRowAmounts(row, splitRow);
        return amounts.feeDivisionByZero
          || hasEffectiveAmount(amounts.creditValue) || hasEffectiveAmount(amounts.debitValue);
      });
    }
    // 主映射按映射后的收支值、用明细导出的同一零值 / 空值判定（如收入文本 `100.` 无法按数值解析，但明细照常导出这笔）
    const amounts = resolveMainRowAmounts(row, extractRowFeatureValues(row));
    return !isZeroOrBlankAmount(amounts.creditAmountValue) || !isZeroOrBlankAmount(amounts.debitAmountValue);
  }

  function resolveCrossSheetBackfillMappingContext() {
    const billSplitMappingActive = billSplitEnabled && !billSplitReuseModuleMapping;
    const collectSourceFields = (mappings, targetFields) => {
      const fields = new Set();
      mappings.forEach((mapping) => {
        targetFields.forEach((targetField) => {
          normalizeMappingTokens(mapping[targetField]).forEach((token) => {
            if (token.startsWith(FIXED_FIELD_VALUE_PREFIX) || token === MERCHANT_ID_CURRENCY_ONLY_MARKER) return;
            const featureFilterId = parseFeatureFilterToken(token);
            if (featureFilterId !== null) {
              const rawRule = featureFilters && featureFilters[featureFilterId];
              const sourceField = rawRule ? normalizeFeatureFilterRule(rawRule, { name: normalizeCell(rawRule.name) }).sourceField : '';
              if (sourceField) fields.add(sourceField);
              return;
            }
            const logicValueFields = parseLogicValueToken(token);
            if (logicValueFields !== null) {
              logicValueFields.forEach((field) => fields.add(normalizeCell(field)));
              return;
            }
            fields.add(token);
          });
        });
      });
      return fields;
    };
    const mainMapping = mappingByField || {};
    const effectiveMappings = [mainMapping].concat(billSplitMappingActive ? [billSplitMappingByField] : []);
    const excludedTargetFields = collectSourceFields(
      effectiveMappings,
      ['Credit Amount', 'Debit Amount', 'Balance', 'Currency', 'MerchantId']
    );
    const addExcluded = (field) => {
      const normalized = normalizeCell(field);
      if (normalized) excludedTargetFields.add(normalized);
    };
    addExcluded(signedAmountSourceField);
    amountSplitRules.forEach((rule) => {
      addExcluded(rule && rule.conditionField);
      addExcluded(rule && rule.mappedField);
    });
    // 拆分行实际读取的列（与 expandBillSplitForRow、保存时 collectTemplateFieldReferences 同口径）：费用账单行不读 Credit，
    //   费用公式生效时也不读 Debit（取公式字段）；Amount 列与保存时一样按生效处理。
    const billSplitRowAmountFields = (splitRow) => {
      const isFeeBill = Boolean(splitRow.isFeeBill);
      if (isFeeBill && billSplitFeeFormula) return billSplitFeeFormula.map((item) => item && item.field);
      return [isFeeBill ? '' : splitRow.creditSourceField, splitRow.debitSourceField];
    };
    billSplitRows.forEach((splitRow) => {
      billSplitRowAmountFields(splitRow).forEach(addExcluded);
      addExcluded(splitRow.currencySourceField);
      addExcluded(splitRow.amountSourceField);
    });
    addExcluded(billSplitSignedField);
    billSplitAmountRules.forEach((rule) => {
      addExcluded(rule && rule.conditionField);
      addExcluded(rule && rule.mappedField);
    });

    const currencyTokens = normalizeMappingTokens(mainMapping.Currency);
    const mainCurrencyField = !selectedCurrency
        && currencyTokens.length === 1
        && !currencyTokens[0].startsWith(FIXED_FIELD_VALUE_PREFIX)
        && parseFeatureFilterToken(currencyTokens[0]) === null
        && parseLogicValueToken(currencyTokens[0]) === null
        && sourceIndexByField.has(currencyTokens[0])
      ? currencyTokens[0]
      : '';
    const mainBillDateFields = collectSourceFields([mainMapping], ['BillDate']);
    const billSplitBillDateFields = billSplitMappingActive
      ? collectSourceFields([billSplitMappingByField], ['BillDate'])
      : mainBillDateFields;
    return {
      dateTargetFields: collectSourceFields(effectiveMappings, ['BillDate', 'ValueDate']),
      excludedTargetFields: Array.from(excludedTargetFields),
      rowHasAmount: rowHasMappedAmount,
      // 该行按实际映射求出的各笔收、支与余额（补币种前后比较：币种列同时决定收支方向、金额或余额时——如余额与币种取自
      //   同一列「余额及币种」——补币种会改变银行原始交易或余额，按冲突跳过）
      resolveRowAmounts: (row) => {
        const usesBillSplit = rowUsesBillSplitPath(row);
        const balanceMapping = usesBillSplit && billSplitMappingActive ? billSplitMappingByField.Balance : mainMapping.Balance;
        const balance = sanitizeSignedAmountValue(resolveRawValueByMapping(balanceMapping, row));
        if (usesBillSplit) {
          return JSON.stringify([balance, billSplitRows.map((splitRow) => {
            const amounts = resolveBillSplitRowAmounts(row, splitRow);
            return [amounts.creditValue, amounts.debitValue, Boolean(amounts.feeDivisionByZero)];
          })]);
        }
        const amounts = resolveMainRowAmounts(row, extractRowFeatureValues(row));
        return JSON.stringify([balance, amounts.creditAmountValue, amounts.debitAmountValue, amounts.hasCreditAmount, amounts.hasDebitAmount]);
      },
      // 该行按主映射解析的账户号（回填 / 补币种前后比较）。按币种取大账号的模板由币种决定账号（补币种的目的），
      //   用户选定账号或固定值时账号不随行变化，都不比较
      resolveRowAccountKey: (row) => {
        if (merchantIdUsesCurrencyMapping || selectedMerchantId) return '';
        return normalizeCell(resolveRawValueByMapping(mainMapping.MerchantId, row, extractRowFeatureValues(row))).replace(/\s+/g, '');
      },
      // 账单自带的合计行（与映射循环同口径：按该行实际走的账单日期映射取值，或其特征值的筛选源单元格原文）
      isSummaryRow: (row) => {
        const billDateMapping = rowUsesBillSplitPath(row) && billSplitMappingActive
          ? billSplitMappingByField.BillDate
          : mainMapping.BillDate;
        if (isStatementSummaryDateLabel(resolveDateRawValueByMapping(billDateMapping, row, extractRowFeatureValues(row)))) return true;
        const billDateFeatureFilter = normalizeMappingTokens(billDateMapping)
          .map((token) => activeFeatureFilterById.get(parseFeatureFilterToken(token)))
          .find(Boolean);
        return Boolean(billDateFeatureFilter && isStatementSummaryDateLabel(normalizeCell(row[billDateFeatureFilter.sourceIndex])));
      },
      // 该行账户号在账户管理中维护了「无币种时的币种」（computeMappedRow 的 Currency 兜底）时：与本表推断的币种不一致返回
      //   'conflict'（补上本表币种会让兜底不再执行、静默改变该行的币种与余额分组，按冲突跳过）；一致且兜底会生效时返回
      //   'account'（不补本表写法，如 usd，由兜底给出与同账户其他空币种行完全相同的值，余额分组不拆开）
      resolveAccountCurrencyStatus: (row, sheetCurrency) => {
        // 「币种取自账单内容」没有账户映射的兜底币种：按普通行补本表币种
        if (rowCurrencyFromContent) return '';
        const merchantIdText = normalizeCell(resolveRawValueByMapping(mainMapping.MerchantId, row, extractRowFeatureValues(row)));
        const accountOf = (key) => {
          const mapping = key ? findAccountMapping(key) : null;
          return mapping && typeof mapping === 'object' && mapping.noCurrency && mapping.currency ? mapping : null;
        };
        // 兜底按只去首尾空白的账户号查找；MerchantId 解析去掉全部空白（如 `12 34` → `1234`），两种键都核对冲突
        const fallbackAccount = accountOf(merchantIdText);
        const merchantAccount = fallbackAccount || accountOf(merchantIdText.replace(/\s+/g, ''));
        if (!merchantAccount) return '';
        const inferred = readCurrencyValue(sheetCurrency, { allowFuzzy: !merchantIdUsesCurrencyMapping }).value;
        if (normalizeCell(inferred).toUpperCase() !== normalizeCell(merchantAccount.currency).toUpperCase()) return 'conflict';
        return fallbackAccount ? 'account' : '';
      },
      // 走拆分时币种取自各拆分行，不补主映射币种列；route 标明该行走的映射（补币种后改走另一种映射时按冲突跳过）
      resolveRowContext: (row) => (rowUsesBillSplitPath(row)
        ? { route: 'bill-split', currencyField: '', billDateFields: billSplitBillDateFields }
        : { route: 'main', currencyField: mainCurrencyField, billDateFields: mainBillDateFields }),
      resolveRowBillDate
    };
  }

  if (amountSplitEnabled) {
    amountSplitRules.forEach((rule) => {
      const conditionField = normalizeCell(rule.conditionField);
      const mappedField = normalizeCell(rule.mappedField);

      if (conditionField && !sourceIndexByField.has(conditionField)) {
        throw new FileValidationError('FILE_READ', `映射字段不存在：${conditionField}`);
      }

      if (mappedField && !sourceIndexByField.has(mappedField)) {
        throw new FileValidationError('FILE_READ', `映射字段不存在：${mappedField}`);
      }
    });
  }

  // v3.2.19：逻辑取值的候补字段须都在源文件表头中（主映射；拆分不复用模块映射时含拆分映射）
  collectLogicValueFields(mappingByField)
    .concat(billSplitEnabled && !billSplitReuseModuleMapping ? collectLogicValueFields(billSplitMappingByField) : [])
    .forEach((field) => {
      if (!sourceIndexByField.has(field)) {
        throw new FileValidationError('FILE_READ', `映射字段不存在：${field}`);
      }
    });
  // v3.2.21：特征值候补以 NUL 开头，正常表头不会与之相同；构造的表头（如 XLSX 以 `_x0000_` 转义写出的 NUL）
  //   与之相同时无法区分源列与特征值，拒绝生成而不是任选其一（不能静默改从另一列取值）。
  [mappingByField, billSplitEnabled && !billSplitReuseModuleMapping ? billSplitMappingByField : {}].forEach((lookup) => {
    Object.values(lookup || {}).forEach((value) => {
      [].concat(value).forEach((item) => {
        (parseLogicValueToken(item) || []).forEach((field) => {
          const featureFilterRef = parseLogicValueFeatureFilterRef(field);
          if (featureFilterRef !== null && sourceIndexByField.has(field)) {
            throw new FileValidationError(
              'FILE_READ',
              '源文件有列名与逻辑取值的特征值候补内部写法相同，无法区分源列与特征值，请修改该列名后重试'
            );
          }
        });
      });
    });
  });

  if (billSplitEnabled) {
    function ensureBillSplitFieldExists(fieldName) {
      const normalized = normalizeCell(fieldName);
      if (!normalized) {
        return;
      }
      if (normalized.startsWith(FIXED_FIELD_VALUE_PREFIX)) {
        return;
      }
      if (!sourceIndexByField.has(normalized)) {
        throw new FileValidationError('FILE_READ', `映射字段不存在：${normalized}`);
      }
    }

    billSplitRows.forEach((row) => {
      ensureBillSplitFieldExists(row.currencySourceField);
      // v3.2.19：费用账单行不读 Credit；有公式时也不读 Debit（映射保留供取消后恢复，不要求列仍存在）
      if (!row.isFeeBill) {
        ensureBillSplitFieldExists(row.creditSourceField);
      }
      if (!(row.isFeeBill && billSplitFeeFormula)) {
        ensureBillSplitFieldExists(row.debitSourceField);
      }
      ensureBillSplitFieldExists(row.amountSourceField);
    });

    billSplitAmountRules.forEach((rule) => {
      ensureBillSplitFieldExists(rule.conditionField);
      ensureBillSplitFieldExists(rule.mappedField);
    });

    if (billSplitSignedField) {
      ensureBillSplitFieldExists(billSplitSignedField);
    }

    (billSplitFeeFormula || []).forEach((item) => {
      ensureBillSplitFieldExists(item.field);
    });

    // 模板文件字段按字面列名查找（列名即使以 __FIXED__: 开头也是真实表头，不当作固定值）
    billSplitFeeFieldMappings.forEach((item) => {
      if (item.valueType === 'field' && !sourceIndexByField.has(item.value)) {
        throw new FileValidationError('FILE_READ', `映射字段不存在：${item.value}`);
      }
    });
  }

  const mappedRows = [orderedTargetFields.slice()];

  function normalizeMappingTokens(mappingValue) {
    if (Array.isArray(mappingValue)) {
      return mappingValue.map((value) => normalizeCell(value)).filter((value) => value !== '');
    }

    const normalizedValue = normalizeCell(mappingValue);
    return normalizedValue ? [normalizedValue] : [];
  }

  // featureValues：该行的特征值；默认取主循环当前行（currentRowFeatureValues），其他行须显式传入。
  // readCell：按列下标取源单元格的值，默认取 row 中的值（「发生额存在负数」判定时按单元格原文取，见 negativeAmountJudgedCell）
  function resolveMappedPartsByTokens(mappingTokens, row, featureValues = currentRowFeatureValues, readCell = (index) => row[index]) {
    return mappingTokens.map((token) => {
      if (token.startsWith(FIXED_FIELD_VALUE_PREFIX)) {
        return token.slice(FIXED_FIELD_VALUE_PREFIX.length);
      }

      const featureFilterId = parseFeatureFilterToken(token);
      if (featureFilterId !== null) {
        const featureValue = featureValues.get(featureFilterId) ?? '';
        // 未筛出时字段留空（另有未筛出特征值提示），不记源单元格
        const featureFilter = activeFeatureFilterById.get(featureFilterId);
        if (featureFilter && featureValue !== '') noteSourceCell(featureFilter.rule.sourceField, row[featureFilter.sourceIndex]);
        return featureValue;
      }

      // v3.2.19：逻辑取值——按顺序取第一个去首尾空白后非空的候补字段原值（token 以 NUL 开头，不会与真实列名相同）
      // v3.2.21：候补是特征值时取该行筛出的特征值，未筛出为 ''（取下一个候补）
      const logicValueFields = parseLogicValueToken(token);
      if (logicValueFields !== null) {
        return resolveLogicValue(logicValueFields, (field) => {
          const featureFilterRef = parseLogicValueFeatureFilterRef(field);
          if (featureFilterRef !== null) {
            const featureValue = featureValues.get(featureFilterRef) ?? '';
            // 取到值即被采用（resolveLogicValue 取第一个非空候补）：与直接映射特征值一样记其源单元格
            const featureFilter = activeFeatureFilterById.get(featureFilterRef);
            if (featureFilter && normalizeCell(featureValue) !== '') {
              noteSourceCell(featureFilter.rule.sourceField, row[featureFilter.sourceIndex]);
            }
            return featureValue;
          }
          const index = sourceIndexByField.get(field);
          return index === undefined ? '' : noteSourceCell(field, readCell(index));
        });
      }

      const sourceIndex = sourceIndexByField.get(token);
      return sourceIndex === undefined ? '' : noteSourceCell(token, readCell(sourceIndex));
    });
  }

  function resolveRawValueByMapping(mappingValue, row, featureValues = currentRowFeatureValues) {
    const mappingTokens = normalizeMappingTokens(mappingValue);

    if (!mappingTokens.length) {
      return '';
    }

    return resolveMappedPartsByTokens(mappingTokens, row, featureValues)
      .filter((value) => normalizeCell(value) !== '')
      .join('');
  }

  // v3.2.27：rawSourceTextField 的取值（见参数说明）。只按列名取这一列，不解释固定值 / 特征值 / 逻辑取值写法
  function resolveRawSourceText(mappingValue, row, sourceRowNumber) {
    const index = sourceIndexByField.get(normalizeCell(mappingValue));
    if (index === undefined) return '';
    const value = row[index];
    const rowMarks = rawSourceTextMarks instanceof Map ? rawSourceTextMarks.get(sourceRowNumber) : null;
    const mark = rowMarks ? rowMarks.get(sourceColumnOffset + index) : undefined;
    const hasMark = Boolean(mark && typeof mark === 'object');
    // 取到的值里有替换字符（解码有损，含 ="…" 解包后的文本常量）：读到的不一定是银行写的余额（release/v3.2.27 集成审查第 5 轮）
    if (typeof value === 'string' && value.includes('\uFFFD')) return RAW_SOURCE_TEXT_UNVERIFIED;
    if (!textInferredValues) {
      // Excel 错误值、没有计算结果的公式读出来是空白：单元格有内容但值无法确认，不当成没有余额
      if (hasMark && mark.excelError !== undefined) return RAW_SOURCE_TEXT_UNVERIFIED;
      if (hasMark && mark.unknownFormula !== undefined && normalizeCell(value) === '') return RAW_SOURCE_TEXT_UNVERIFIED;
      // 原文无法确认的标记（读取时解码有误、_xHHHH_ 转义写法等）：读到的文本像数字也不当成银行写的余额，与文本型工作簿同一口径
      //   （release/v3.2.27 集成审查第 4 轮 P3）；已可靠解包的 ="…" 文本常量照常取值
      if (hasMark && mark.unknownValue !== undefined && !(mark.unknownValue === '公式' && mark.excelTextConstant)) {
        return RAW_SOURCE_TEXT_UNVERIFIED;
      }
      // 数值照原样给出（不转成文本）：由调用方按有效位数判断数值是否存得下原值
      if (typeof value === 'number') return value;
      return normalizeCell(value) === '' ? '' : String(value);
    }
    const rowUnknown = rowMarks ? rowMarks.get(-1) : null;
    if (rowUnknown && typeof rowUnknown === 'object' && rowUnknown.unknownValue !== undefined) return RAW_SOURCE_TEXT_UNVERIFIED;
    if (hasMark) {
      if (typeof mark.sourceText === 'string') return mark.sourceText.includes('\uFFFD') ? RAW_SOURCE_TEXT_UNVERIFIED : mark.sourceText;
      // 分隔符文本里的 ="100" 已按 Excel 显示值解包成文本常量（见 readers.js parseCsvText）：取解包后的值
      if (mark.unknownValue === '公式' && mark.excelTextConstant) return normalizeCell(value) === '' ? '' : String(value);
      return RAW_SOURCE_TEXT_UNVERIFIED;
    }
    // 没有原文标记的数值是读取库从文本推断的；文本照原样
    if (typeof value === 'number' || typeof value === 'boolean' || value instanceof Date) return RAW_SOURCE_TEXT_UNVERIFIED;
    return normalizeCell(value) === '' ? '' : String(value);
  }

  function resolveDateRawValueByMapping(mappingValue, row, featureValues = currentRowFeatureValues) {
    const mappingTokens = normalizeMappingTokens(mappingValue);

    if (!mappingTokens.length) {
      return '';
    }

    const parts = resolveMappedPartsByTokens(mappingTokens, row, featureValues);
    // v3.2.21：单列映射到带时分的 Excel 日期序号（如 46290.5，含按原文换算的 ISO 日期单元格）时取日期部分（拼成字符串后
    //   原先只接受整数序号，带时分的日期被当成无效）。只限 normalizeDateExportValue 认作序号的范围（大于 365、小于 200000），
    //   范围外的小数（如 260925.5、20260925.5）照旧按原值处理，不截成六位 / 八位日期写法
    if (!textInferredValues && parts.length === 1 && typeof parts[0] === 'number' && Number.isFinite(parts[0])
      && !Number.isInteger(parts[0]) && parts[0] > 365 && parts[0] < 200000) {
      return String(Math.floor(parts[0]));
    }
    return parts
      .map((value) => normalizeCell(value))
      .filter((value) => value !== '')
      .join(' ');
  }

  // BillDate 映射中特征值筛选源单元格的合计标签（合计行识别用），没有时为 ''。
  // - 直接选「字段筛选特征值」：沿用 v3.2.18 口径，只看第一个启用的特征值。
  // - v3.2.21 逻辑取值：按候补顺序查看，特征值候补的源单元格是合计标签即返回；遇到取到值的候补即停止
  //   （其后的候补没有被取用，不据此把真实交易判为合计行）。
  function findBillDateFeatureSummaryLabel(mappingValue, row, featureValues = currentRowFeatureValues) {
    const tokens = normalizeMappingTokens(mappingValue);
    const sourceLabel = (item) => {
      const value = normalizeCell(row[item.sourceIndex]);
      return isStatementSummaryDateLabel(value) ? value : '';
    };
    const directFeatureFilter = tokens
      .map((token) => activeFeatureFilterById.get(parseFeatureFilterToken(token)))
      .find(Boolean);
    if (directFeatureFilter && sourceLabel(directFeatureFilter)) {
      return sourceLabel(directFeatureFilter);
    }
    for (const token of tokens) {
      for (const field of parseLogicValueToken(token) || []) {
        const featureFilterRef = parseLogicValueFeatureFilterRef(field);
        if (featureFilterRef !== null) {
          const item = activeFeatureFilterById.get(featureFilterRef);
          if (item && sourceLabel(item)) {
            return sourceLabel(item);
          }
          if (normalizeCell(featureValues.get(featureFilterRef) ?? '') !== '') break;
          continue;
        }
        const index = sourceIndexByField.get(field);
        if (index !== undefined && normalizeCell(row[index]) !== '') break;
      }
    }
    return '';
  }

  // 账单日期无效时报错显示的值：读成无效数值的原生日期单元格换回原文（只用于显示，不参与日期识别）
  function displayInvalidDateValue(mappingValue, row, sourceRowNumber, rawDateValue) {
    const texts = sourceInvalidDateTexts && sourceInvalidDateTexts.get(sourceRowNumber);
    if (!texts || !Array.isArray(row)) return rawDateValue;
    const displayRow = row.map((value, index) => (
      typeof value === 'number' && Number.isNaN(value) && texts.has(sourceColumnOffset + index)
        ? texts.get(sourceColumnOffset + index)
        : value
    ));
    return resolveDateRawValueByMapping(mappingValue, displayRow) || rawDateValue;
  }

  function readSourceCell(row, fieldName) {
    const normalized = normalizeCell(fieldName);
    if (!normalized) {
      return '';
    }
    if (normalized.startsWith(FIXED_FIELD_VALUE_PREFIX)) {
      return normalized.slice(FIXED_FIELD_VALUE_PREFIX.length);
    }
    const sourceIndex = sourceIndexByField.get(normalized);
    return sourceIndex === undefined ? '' : noteSourceCell(normalized, row[sourceIndex]);
  }

  // fallbackField：没有 mappedField 的规则命中时取的字段（第一条有 mappedField 的规则的字段）；命中后才读取，
  //   未命中的规则字段不记长数字提示（v3.2.21 B112）。debitOnly：费用账单行只有支出（收入随后清空），不读收入规则
  //   v3.2.28：同时返回取到的原值（creditRaw / debitRaw，没命中为空），供「发生额存在负数」转换
  function evaluateBillSplitAmountRulesForRow(row, fallbackField, { debitOnly = false } = {}) {
    let credit = '';
    let debit = '';
    let creditRaw = '';
    let debitRaw = '';
    // 取金额的源字段（「发生额存在负数」判定用）
    let creditField = '';
    let debitField = '';
    let matchedCredit = false;
    let matchedDebit = false;
    let creditOrder;
    let debitOrder;
    billSplitAmountRules.forEach((rule, order) => {
      const conditionField = normalizeCell(rule.conditionField);
      const targetField = normalizeCell(rule.targetField);
      const conditionValue = String(rule.conditionValue ?? '');
      if (!conditionField || !targetField || (debitOnly && targetField === 'Credit Amount')) {
        return;
      }
      const conditionIndex = sourceIndexByField.get(conditionField);
      if (conditionIndex === undefined) {
        return;
      }
      const sourceCell = row[conditionIndex];
      if (!matchAmountSplitConditionValue(sourceCell, conditionValue)) {
        return;
      }
      // 每条规则用自己的 mappedField 读取金额；无 mappedField 时回退到 fallbackField
      // 同一方向只取第一条命中规则的金额，取用时才读（只记实际取用的列）
      const amountField = rule.mappedField || fallbackField;
      if (targetField === 'Credit Amount' && !matchedCredit) {
        creditRaw = readSourceCell(row, amountField);
        credit = sanitizeAmountValue(creditRaw);
        creditField = amountField;
        creditOrder = order;
        matchedCredit = true;
      } else if (targetField === 'Debit Amount' && !matchedDebit) {
        debitRaw = readSourceCell(row, amountField);
        debit = sanitizeAmountValue(debitRaw);
        debitField = amountField;
        debitOrder = order;
        matchedDebit = true;
      }
    });
    return { credit, debit, creditRaw, debitRaw, creditField, debitField, matchedCredit, matchedDebit, creditOrder, debitOrder };
  }

  // 「根据发生额做映射」的户名 / 账号：映射值为对应源字段时只在收入或支出单边取值（Drawee 取收入、Payee 取支出）。
  //   返回 true / false 表示该方向是否取值；不按方向取值的字段返回 null
  function takesDirectionalValue(targetField, mappingValue, hasCredit, hasDebit) {
    const creditOnly = hasCredit && !hasDebit;
    const debitOnly = hasDebit && !hasCredit;
    if (nameSourceField && mappingValue === nameSourceField) {
      if (targetField === 'Drawee Name') return creditOnly;
      if (targetField === 'Payee Name') return debitOnly;
    }
    if (accountSourceField && mappingValue === accountSourceField) {
      if (targetField === 'Drawee CardNo') return creditOnly;
      if (targetField === 'Payee Cardno' || targetField === 'Payee CardNo') return debitOnly;
    }
    return null;
  }

  // 拆分子行按自己的收支方向重填的户名 / 账号列下标（与 expandBillSplitForRow 的 Fix D 条件一致，两处须同步）
  function billSplitDirectionalTargetIndexes(effectiveMapping) {
    const indexes = new Set();
    const add = (index, mappingValue, sourceField) => {
      if (index >= 0 && sourceField && mappingValue === sourceField) indexes.add(index);
    };
    add(orderedTargetFields.indexOf('Drawee Name'), effectiveMapping['Drawee Name'], nameSourceField);
    add(orderedTargetFields.indexOf('Payee Name'), effectiveMapping['Payee Name'], nameSourceField);
    add(orderedTargetFields.indexOf('Drawee CardNo'), effectiveMapping['Drawee CardNo'], accountSourceField);
    const payeeCardNoIndex = orderedTargetFields.indexOf('Payee CardNo') >= 0
      ? orderedTargetFields.indexOf('Payee CardNo')
      : orderedTargetFields.indexOf('Payee Cardno');
    add(payeeCardNoIndex, effectiveMapping['Payee CardNo'] || effectiveMapping['Payee Cardno'], accountSourceField);
    return indexes;
  }

  // v3.2.28「发生额存在负数」判定用的读取证据：只在需要时另读一次（同一文件只读一次），行与值仍用上面读到的。与余额校验同一
  //   读取口径（includeTextSourceMarks）：逐格标记（Excel 错误值、公式、原文无法确认）、网页表格等文本型文件的单元格原文、
  //   合并区域与数组公式的结果区域（物理坐标）。另记这次读到的值：带逐格标记读取时，没有缓存结果的公式读成空白（SpreadsheetML
  //   2003 的数值公式在上面的读取里读成 0），与真正缓存了 0 的公式可以区分
  let negativeAmountEvidence = null;
  function readNegativeAmountEvidence() {
    if (!negativeAmountEvidence) {
      const evidence = readRowsWithMetadata(inputFilePath, expectedSourceHeaders, {
        ...readOptions, dateParseOrder, onWorkbookRows: undefined, exactIsoDates: true, exactSourceText: true,
        includeCellMarks: true, includeTextSourceMarks: true, onlyTargetSheet: true
      });
      const evidenceRows = Array.isArray(evidence.rows) ? evidence.rows : [];
      const evidenceRowNumbers = Array.isArray(evidence.rowNumbers) ? evidence.rowNumbers : [];
      const rowsByNumber = new Map();
      evidenceRows.forEach((evidenceRow, index) => {
        if (index > 0 && Number.isInteger(evidenceRowNumbers[index])) rowsByNumber.set(evidenceRowNumbers[index], evidenceRow);
      });
      negativeAmountEvidence = {
        cellMarks: evidence.cellMarks || new Map(),
        rowsByNumber,
        mergedAnchorOf: createRangeAnchorLookup(Array.isArray(evidence.mergedRanges) ? evidence.mergedRanges : [], true),
        arrayAnchorOf: createRangeAnchorLookup(Array.isArray(evidence.arrayResultRanges) ? evidence.arrayResultRanges : [], true)
      };
    }
    return negativeAmountEvidence;
  }

  // 判定负数所用的单元格值（D4，代码审查第 1 轮 P1）：网页表格、扩展名为 .xls 的分隔符文本等由读取库从文本推断数值的文件
  //   （$-123 读成 −123、-1e3 读成 −1000），推断出的数值按单元格原文判定，与 CSV 同一口径；原文核对不了的按读到的值。
  //   其余文件按读到的值（数值单元格保留数值）。sourceRowNumber 缺省（跨 Sheet 回填前后比较收支）时按读到的值
  //   被读取库标为疑似公式的格（-$12,34 推断成 −1234）同样按原文（formulaText，代码审查第 4 轮 P1）；原文核对不了的推断值
  //   不能据此换边，见 negativeAmountCellChecker 的 inferredWithoutText
  function negativeAmountJudgedCell(row, index, sourceRowNumber) {
    const value = row[index];
    if (!textInferredValues || typeof value !== 'number' || !Number.isInteger(sourceRowNumber)) return value;
    const rowMarks = readNegativeAmountEvidence().cellMarks.get(sourceRowNumber);
    const text = negativeAmountMarkText(rowMarks ? rowMarks.get(sourceColumnOffset + index) : null);
    return text === null ? value : text;
  }

  // 逐格标记里的单元格原文：原文标记（sourceText），或疑似公式标记附带的原文（formulaText）；没有时为 null
  function negativeAmountMarkText(mark) {
    if (!mark || typeof mark !== 'object') return null;
    if (typeof mark.sourceText === 'string') return mark.sourceText;
    return typeof mark.formulaText === 'string' ? mark.formulaText : null;
  }

  // 一行的逐格核对（「发生额存在负数」另读一次的证据，见 readNegativeAmountEvidence）：
  //   unverified(index)：读到的值无法确认（见 isNegativeAmountCounterpartUnverified）；
  //   inferredWithoutText(index)：网页表格等读取库从文本推断出的数值，却核对不了原文（整份或整行无法核对等），不能据此判断正负与是否为 0
  function negativeAmountCellChecker(row, sourceRowNumber) {
    const evidence = readNegativeAmountEvidence();
    const rowMarks = evidence.cellMarks.get(sourceRowNumber);
    const evidenceRow = evidence.rowsByNumber.get(sourceRowNumber);
    const markOf = (index) => {
      const mark = rowMarks ? rowMarks.get(sourceColumnOffset + index) : null;
      return mark && typeof mark === 'object' ? mark : null;
    };
    const inferredWithoutText = (index) => textInferredValues && typeof row[index] === 'number'
      && negativeAmountMarkText(markOf(index)) === null;
    const unverified = (index) => {
      const physicalColumn = sourceColumnOffset + index;
      if (evidence.mergedAnchorOf(sourceRowNumber, physicalColumn)) return true;
      if (normalizeCell(row[index]) === '' && evidence.arrayAnchorOf(sourceRowNumber, physicalColumn)) return true;
      if (inferredWithoutText(index)) return true;
      const mark = markOf(index);
      if (!mark) return false;
      if (mark.excelError !== undefined) return true;
      if (mark.unknownFormula !== undefined) return normalizeCell(evidenceRow ? evidenceRow[index] : row[index]) === '';
      // 分隔符文本、网页表格与文本单元格里以 + / - 开头的值，读取库一律按疑似公式标记；整格原文是金额为 0 的写法（-$0.00、+0）
      //   时不会是公式，可以确认（代码审查第 3、4 轮 P2）
      if (mark.unknownValue === '公式') {
        return !mark.excelTextConstant && !isZeroAmountText(typeof mark.formulaText === 'string' ? mark.formulaText : row[index]);
      }
      return mark.unknownValue !== undefined;
    };
    // 没有缓存结果的公式（另读一次时读成空白）：第一遍可能读成 0 等值（SpreadsheetML 2003 的 .xls），不能按读到的值使用
    //   （release/v3.2.28 审查第 1 轮 P1）
    const formulaUncached = (index) => {
      const mark = markOf(index);
      return Boolean(mark) && mark.unknownFormula !== undefined
        && normalizeCell(evidenceRow ? evidenceRow[index] : row[index]) === '';
    };
    // Excel 会按公式计算的文本（分隔符文本、网页表格里的 =1+1、=50/-100 等；="…" 文本常量除外）：读到的是公式原文，不是计算结果。
    //   整行原文无法核对时（网页表格引用外部样式表等，读取库只记整行标记、没有逐格标记）按读到的文本判断（release/v3.2.28 审查第 3 轮 P1）
    const rowUnknown = Boolean(rowMarks && rowMarks.get(-1));
    const formulaText = (index) => {
      const mark = markOf(index);
      if (mark) return mark.unknownValue === '公式' && !mark.excelTextConstant;
      return rowUnknown && typeof row[index] === 'string' && looksLikeSpreadsheetFormula(row[index]);
    };
    // 「按字段区分发生额」判断规则是否命中的条件格：只看计算后可能改变判断的格（Excel 错误值、没有缓存结果的公式、Excel 会按
    //   公式计算的文本、合并区域里不是首格的格、数组公式结果区域里读成空白的格）。只有 + / - 的文本标志（借贷标志写成 +、-）
    //   读取库不按公式标记，原文可信（release/v3.2.28 审查第 1、2 轮 P1）
    const conditionUnverified = (index) => {
      const physicalColumn = sourceColumnOffset + index;
      if (evidence.mergedAnchorOf(sourceRowNumber, physicalColumn)) return true;
      if (normalizeCell(row[index]) === '' && evidence.arrayAnchorOf(sourceRowNumber, physicalColumn)) return true;
      const mark = markOf(index);
      return (Boolean(mark) && mark.excelError !== undefined) || formulaUncached(index) || formulaText(index);
    };
    // 特征值取自 Excel 会按公式计算的文本、又不是整格原文时（=50/-100 按 / 拆分取到 -100，公式结果是 -0.5）：取到的片段不是
    //   单元格的值。特征值就是整格原文时与直接选用该列相同，按直接取值核对（release/v3.2.28 审查第 2 轮 P1）
    const featureFromFormulaText = (index, featureValue) => {
      if (!formulaText(index)) return false;
      const text = negativeAmountMarkText(markOf(index));
      return normalizeCell(featureValue) !== normalizeCell(text === null ? row[index] : text);
    };
    // 合并区域里不是首格的格
    const mergedNonAnchor = (index) => Boolean(evidence.mergedAnchorOf(sourceRowNumber, sourceColumnOffset + index));
    return { unverified, inferredWithoutText, formulaUncached, conditionUnverified, featureFromFormulaText, mergedNonAnchor };
  }

  // 负数另一侧读成空白或 0 时，取值实际查看过的源单元格是否无法确认（不能当成空或 0，代码审查第 1、2 轮）。只在确有负数、
  //   另一侧读成空白或 0 时调用，此时才另读一次证据。plan 见 balanceStatementSourcePlan（取值用到的源单元格；逻辑取值按候补
  //   顺序看到第一个取到值的候补为止，其后没用到的候补不看）。与余额账单 reasonOf 同一口径：
  //   - Excel 错误值；没有缓存结果的公式（带逐格标记读取时读成空白；缓存了 0 的公式可以确认）；
  //   - 原文无法确认的格（分隔符文本里已解包的 ="…" 文本常量可以确认）；
  //   - 合并区域里不是首格的格；数组公式结果区域里读成空白的格（没有缓存结果，读取库不建单元格）。
  //   工作表写法不规范时读取库可能漏格（cellPresenceUnverified）不在此列：漏读对所有取值都一样，不是本功能引入
  function isNegativeAmountCounterpartUnverified(row, plan, sourceRowNumber, featureValues) {
    if (!Number.isInteger(sourceRowNumber) || !Array.isArray(plan) || !plan.length) return false;
    const { unverified, conditionUnverified } = negativeAmountCellChecker(row, sourceRowNumber);
    return plan.some((entry) => {
      if (entry.condition) return conditionUnverified(entry.index);
      if (!entry.logic) return unverified(entry.index);
      for (const candidate of entry.logic) {
        if (unverified(candidate.index)) return true;
        const candidateValue = candidate.featureFilterId !== undefined
          ? (featureValues ? featureValues.get(candidate.featureFilterId) ?? '' : '')
          : row[candidate.index];
        // 取到值的候补即被采用，其后的候补不再查看
        if (normalizeCell(candidateValue) !== '') return false;
      }
      return false;
    });
  }

  // 负数那一侧的取值能否确认（代码审查第 4 轮 P1）。负数本身读到了值，不再核对；核对取值时跳过、读成空白的格——逻辑取值在
  //   取到负数之前看过的候补、拼接取值里读成空白的格：它们若是没有缓存结果的公式等，计算后会取到别的金额（第一个候补 =90+10
  //   算出 100 时应按支出 100）。网页表格等推断出的数值核对不了原文时同样无法确认。只在即将换边时调用
  function isNegativeAmountSourceUnverified(row, plan, sourceRowNumber, featureValues) {
    if (!Number.isInteger(sourceRowNumber) || !Array.isArray(plan) || !plan.length) return false;
    const {
      unverified, inferredWithoutText, formulaUncached, conditionUnverified, featureFromFormulaText, mergedNonAnchor
    } = negativeAmountCellChecker(row, sourceRowNumber);
    // 读到了值的格：推断值核对不了原文，或是没有缓存结果、第一遍读成 0 等值的公式（拼接取值里 =20+5 读成 0，-12. 拼成 -12.0）
    //   特征值（直接选用与逻辑取值的特征值候补同一口径）另核对是否取自公式原文的片段（release/v3.2.28 审查第 2 轮 P1）
    //   合并区域里不是首格的格读到了值（Excel 只显示首格，非首格的值是隐藏的残留）同样无法确认（release/v3.2.28 审查第 3 轮 P2）
    const valueUnverified = (index) => inferredWithoutText(index) || formulaUncached(index) || mergedNonAnchor(index);
    const featureValueOf = (featureFilterId) => (featureValues ? featureValues.get(featureFilterId) ?? '' : '');
    const takenUnverified = (item, value) => valueUnverified(item.index)
      || (item.featureFilterId !== undefined && featureFromFormulaText(item.index, value));
    return plan.some((entry) => {
      if (entry.condition) return conditionUnverified(entry.index);
      if (!entry.logic) {
        if (normalizeCell(row[entry.index]) === '') return unverified(entry.index);
        return takenUnverified(entry, entry.featureFilterId !== undefined ? featureValueOf(entry.featureFilterId) : row[entry.index]);
      }
      for (const candidate of entry.logic) {
        const candidateValue = candidate.featureFilterId !== undefined ? featureValueOf(candidate.featureFilterId) : row[candidate.index];
        // 取到值的候补即被采用，其后的候补不看
        if (normalizeCell(candidateValue) !== '') return takenUnverified(candidate, candidateValue);
        if (unverified(candidate.index)) return true;
      }
      return false;
    });
  }

  // 一个发生额映射在「发生额存在负数」判定时的取值与取值计划（见 isNegativeAmountCounterpartUnverified）：只取到一个值时保留
  //   其类型（数值单元格不先拼成文本——-0.0000001 拼成 '-1e-7' 再清洗会变成 17，代码审查第 1 轮 P1），取到多个值时与
  //   resolveRawValueByMapping 同样拼接
  function resolveNegativeAmountMappingProbe(mappingValue, row, featureValues, sourceRowNumber) {
    const tokens = normalizeMappingTokens(mappingValue);
    const judgedFeatureValues = negativeAmountJudgedFeatureValues(row, featureValues, sourceRowNumber);
    const parts = tokens.length
      ? resolveMappedPartsByTokens(tokens, row, judgedFeatureValues, (index) => negativeAmountJudgedCell(row, index, sourceRowNumber))
        .filter((value) => normalizeCell(value) !== '')
      : [];
    return {
      judged: parts.length === 1 ? parts[0] : parts.join(''),
      plan: balanceStatementSourcePlan(mappingValue, { tagFeatureFilters: true }),
      featureValues: judgedFeatureValues
    };
  }

  // 判定用的特征值：网页表格等读取库从文本推断数值的文件，特征值按源格原文重新提取（-$12,34 推断成 −1234 后满足「长度 5」，
  //   原文并不满足），与 CSV 同一口径；直接选用特征值与逻辑取值的特征值候补都用它（release/v3.2.28 审查第 1 轮 P1）
  function negativeAmountJudgedFeatureValues(row, featureValues, sourceRowNumber) {
    if (!textInferredValues || !Number.isInteger(sourceRowNumber) || !(featureValues instanceof Map)) return featureValues;
    let judged = null;
    activeFeatureFilters.forEach((item) => {
      const cell = negativeAmountJudgedCell(row, item.sourceIndex, sourceRowNumber);
      if (cell === row[item.sourceIndex]) return;
      if (!judged) judged = new Map(featureValues);
      judged.set(item.id, extractFeatureValue(cell, item.rule));
    });
    return judged || featureValues;
  }

  // 「按字段区分发生额」一侧的规则判断用到的条件格（见 conditionUnverified）：没有命中规则时为这一侧全部规则的条件格；命中时
  //   为排在首条命中规则之前（含该条）的条件格（throughOrder：首条命中规则在规则表里的位置）。条件格是没有缓存结果的公式等时，
  //   计算后可能改为命中另一条规则或不命中，取到的金额随之改变，不能据此换边（release/v3.2.28 审查第 1、2 轮 P1）。
  //   requireMappedField：主映射的规则在金额列不存在时整条跳过，条件格不影响结果
  function amountSplitConditionProbe(rules, targetField, { requireMappedField = false, throughOrder = Infinity } = {}) {
    const plan = [];
    rules.forEach((rule, order) => {
      if (order > throughOrder || normalizeCell(rule.targetField) !== targetField) return;
      const conditionIndex = sourceIndexByField.get(normalizeCell(rule.conditionField));
      if (conditionIndex === undefined) return;
      if (requireMappedField && sourceIndexByField.get(normalizeCell(rule.mappedField)) === undefined) return;
      plan.push({ index: conditionIndex, condition: true });
    });
    return { judged: '', plan };
  }

  // 按源字段名读取的单值（按字段区分发生额的规则、拆分行的 Credit / Debit 字段）在判定时的取值与取值计划；固定值没有源列
  function resolveNegativeAmountFieldProbe(fieldName, row, sourceRowNumber) {
    const normalized = normalizeCell(fieldName);
    const index = normalized && !normalized.startsWith(FIXED_FIELD_VALUE_PREFIX) ? sourceIndexByField.get(normalized) : undefined;
    if (index === undefined) return { judged: readSourceCell(row, fieldName), plan: [] };
    return { judged: negativeAmountJudgedCell(row, index, sourceRowNumber), plan: [{ index }] };
  }

  // 按两侧的判定取值转换（见 normalizers.js convertNegativeAmountPair）；未命中规则等没有取值的一侧传 null
  function convertNegativeAmountProbes(creditRaw, debitRaw, creditProbe, debitProbe, row, sourceRowNumber) {
    const blankProbe = { judged: '', plan: [] };
    const credit = creditProbe || blankProbe;
    const debit = debitProbe || blankProbe;
    return convertNegativeAmountPair(creditRaw, debitRaw, {
      creditJudged: credit.judged,
      debitJudged: debit.judged,
      creditUnverified: () => isNegativeAmountCounterpartUnverified(row, credit.plan, sourceRowNumber, credit.featureValues),
      debitUnverified: () => isNegativeAmountCounterpartUnverified(row, debit.plan, sourceRowNumber, debit.featureValues),
      creditSourceUnverified: () => isNegativeAmountSourceUnverified(
        row, [...billSplitRowFilterConditionPlan, ...credit.plan], sourceRowNumber, credit.featureValues
      ),
      debitSourceUnverified: () => isNegativeAmountSourceUnverified(
        row, [...billSplitRowFilterConditionPlan, ...debit.plan], sourceRowNumber, debit.featureValues
      )
    });
  }

  // 主映射路径的收支（无副作用；主循环处理一行期间按 B112 记下读到的长数字，见 noteSourceCell）：按字段区分发生额 / 按正负号 / Credit、Debit 映射（含特征值等条件取值）。
  //   主循环与跨 Sheet 回填判断跳过行是否带发生额共用（v3.2.21）。
  //   sourceRowNumber：该行的源文件行号（「发生额存在负数」按逐格标记判定时用；跨 Sheet 回填前后比较收支时缺省）
  function resolveMainRowAmounts(row, featureValues, sourceRowNumber) {
    // 只读实际生效的发生额取值（按字段区分发生额 > 按正负号拆分 > Credit / Debit 映射；v3.2.21 B112：不记未生效映射的长数字）
    const signedAmountValue = !amountSplitEnabled && signedAmountSourceField
      ? splitSignedAmountValue(resolveRawValueByMapping(signedAmountSourceField, row, featureValues))
      : null;
    const usesDirectAmountMapping = !amountSplitEnabled && !signedAmountValue;
    const directCreditAmountRaw = usesDirectAmountMapping
      ? resolveRawValueByMapping(mappingByField['Credit Amount'], row, featureValues)
      : '';
    const directDebitAmountRaw = usesDirectAmountMapping
      ? resolveRawValueByMapping(mappingByField['Debit Amount'], row, featureValues)
      : '';

    let creditAmountValue;
    let debitAmountValue;
    let hasCreditAmount;
    let hasDebitAmount;
    // v3.2.28「发生额存在负数」：本行的负数发生额是否已转到对侧；没有转换的原因（见 convertNegativeAmountPair 的 conflict）
    let negativeAmountConverted = false;
    let negativeAmountConflict = null;

    if (amountSplitEnabled) {
      let creditRawFromRule = '';
      let debitRawFromRule = '';
      let matchedCreditRule = false;
      let matchedDebitRule = false;
      let creditRuleIndex;
      let debitRuleIndex;
      let creditRuleOrder;
      let debitRuleOrder;

      amountSplitRules.forEach((rule, ruleOrder) => {
        const conditionField = normalizeCell(rule.conditionField);
        const mappedField = normalizeCell(rule.mappedField);
        const targetField = normalizeCell(rule.targetField);
        const conditionValue = String(rule.conditionValue ?? '');
        const conditionIndex = sourceIndexByField.get(conditionField);
        const mappedIndex = sourceIndexByField.get(mappedField);

        if (conditionIndex === undefined || mappedIndex === undefined) {
          return;
        }

        const sourceCell = row[conditionIndex];

        if (!matchAmountSplitConditionValue(sourceCell, conditionValue)) {
          return;
        }

        // 同一方向只取第一条命中规则的金额（v3.2.21 B112：只记实际取用的列）
        if (targetField === 'Credit Amount' && !matchedCreditRule) {
          creditRawFromRule = noteSourceCell(mappedField, row[mappedIndex]);
          creditRuleIndex = mappedIndex;
          creditRuleOrder = ruleOrder;
          matchedCreditRule = true;
        } else if (targetField === 'Debit Amount' && !matchedDebitRule) {
          debitRawFromRule = noteSourceCell(mappedField, row[mappedIndex]);
          debitRuleIndex = mappedIndex;
          debitRuleOrder = ruleOrder;
          matchedDebitRule = true;
        }
      });

      // 「发生额存在负数」：没命中规则的一侧原值为空，转换后按原值取值，与只取命中规则一侧的结果相同
      const ruleProbe = (matched, index, targetField, order) => {
        const conditions = amountSplitConditionProbe(amountSplitRules, targetField, { requireMappedField: true, throughOrder: matched ? order : Infinity });
        return matched
          ? { judged: negativeAmountJudgedCell(row, index, sourceRowNumber), plan: [...conditions.plan, { index }] }
          : conditions;
      };
      const converted = negativeAmountConversionEnabled
        ? convertNegativeAmountProbes(
          creditRawFromRule,
          debitRawFromRule,
          ruleProbe(matchedCreditRule, creditRuleIndex, 'Credit Amount', creditRuleOrder),
          ruleProbe(matchedDebitRule, debitRuleIndex, 'Debit Amount', debitRuleOrder),
          row,
          sourceRowNumber
        )
        : null;
      if (converted) negativeAmountConflict = converted.conflict;
      if (converted && converted.converted) {
        negativeAmountConverted = true;
        creditAmountValue = sanitizeAmountValue(converted.creditRaw);
        debitAmountValue = sanitizeAmountValue(converted.debitRaw);
        hasCreditAmount = hasEffectiveAmount(converted.creditRaw);
        hasDebitAmount = hasEffectiveAmount(converted.debitRaw);
      } else {
        creditAmountValue = matchedCreditRule ? sanitizeAmountValue(creditRawFromRule) : '';
        debitAmountValue = matchedDebitRule ? sanitizeAmountValue(debitRawFromRule) : '';
        hasCreditAmount = matchedCreditRule && hasEffectiveAmount(creditRawFromRule);
        hasDebitAmount = matchedDebitRule && hasEffectiveAmount(debitRawFromRule);
      }
    } else {
      // 「发生额存在负数」只转 Credit / Debit 直接映射；按正负号拆分的发生额不转换
      let creditAmountRaw = directCreditAmountRaw;
      let debitAmountRaw = directDebitAmountRaw;
      if (usesDirectAmountMapping && negativeAmountConversionEnabled) {
        const converted = convertNegativeAmountProbes(
          directCreditAmountRaw,
          directDebitAmountRaw,
          resolveNegativeAmountMappingProbe(mappingByField['Credit Amount'], row, featureValues, sourceRowNumber),
          resolveNegativeAmountMappingProbe(mappingByField['Debit Amount'], row, featureValues, sourceRowNumber),
          row,
          sourceRowNumber
        );
        creditAmountRaw = converted.creditRaw;
        debitAmountRaw = converted.debitRaw;
        negativeAmountConverted = converted.converted;
        negativeAmountConflict = converted.conflict;
      }
      creditAmountValue = signedAmountValue
        ? signedAmountValue.creditAmount
        : sanitizeAmountValue(creditAmountRaw);
      debitAmountValue = signedAmountValue
        ? signedAmountValue.debitAmount
        : sanitizeAmountValue(debitAmountRaw);
      hasCreditAmount = signedAmountValue
        ? signedAmountValue.hasCreditAmount
        : hasEffectiveAmount(creditAmountRaw);
      hasDebitAmount = signedAmountValue
        ? signedAmountValue.hasDebitAmount
        : hasEffectiveAmount(debitAmountRaw);
    }

    return {
      creditAmountValue, debitAmountValue, hasCreditAmount, hasDebitAmount, negativeAmountConverted, negativeAmountConflict
    };
  }

  // 拆分行的收支（无副作用，不记提示）：费用公式 / 按正负号 / 按字段区分发生额 / 行级 Credit、Debit 映射，费用账单行只有支出。
  //   expandBillSplitForRow 与跨 Sheet 回填判断跳过行是否带发生额共用（v3.2.21）。
  //   sourceRowNumber：见 resolveMainRowAmounts
  function resolveBillSplitRowAmounts(originalRow, splitRow, sourceRowNumber) {
    const hasSignedAmount = Boolean(billSplitSignedField);
    const hasAmountRules = billSplitAmountRules.length > 0;
    const useAmountSourceField = hasSignedAmount || hasAmountRules;
    let creditValue = '';
    let debitValue = '';
    let feeDivisionByZero = false;
    // 指定账单实现功能：判断是否有指定、当前行是否被指定
    const hasSignedTargets = billSplitSignedTargetSeqNos.length > 0;
    const hasByFieldTargets = billSplitByFieldTargetSeqNos.length > 0;
    const isTargetedBySigned = hasSignedTargets && billSplitSignedTargetSeqNos.includes(splitRow.seqNo);
    const isTargetedByField = hasByFieldTargets && billSplitByFieldTargetSeqNos.includes(splitRow.seqNo);

    // v3.2.19：费用账单行只有支出；启用特殊取值时 Debit 取公式结果，优先于副区域规则与行级映射。
    const isFeeBillRow = Boolean(splitRow.isFeeBill);
    // v3.2.28「发生额存在负数」：按字段区分发生额与行级 Credit / Debit 映射取到的原值转换后再清洗；费用账单行不转换。
    //   creditField / debitField：该侧取金额的源字段（判定取值与源列见 resolveNegativeAmountFieldProbe），没有取值的一侧为 null；
    //   只在启用时才按源字段判定（不为未勾选的模板另读标记）
    let negativeAmountConverted = false;
    let negativeAmountConflict = null;
    // field：源字段名；没有取值的一侧为 null，或「按字段区分发生额」没命中规则一侧的条件格（amountSplitConditionProbe）
    const fieldProbe = (field) => {
      if (field === null) return null;
      return typeof field === 'object' ? field : resolveNegativeAmountFieldProbe(field, originalRow, sourceRowNumber);
    };
    const convertRawAmounts = (creditRaw, debitRaw, creditField, debitField) => {
      if (!negativeAmountConversionEnabled || isFeeBillRow) return null;
      const converted = convertNegativeAmountProbes(
        creditRaw, debitRaw, fieldProbe(creditField), fieldProbe(debitField), originalRow, sourceRowNumber
      );
      negativeAmountConflict = converted.conflict;
      if (!converted.converted) return null;
      negativeAmountConverted = true;
      return { credit: sanitizeAmountValue(converted.creditRaw), debit: sanitizeAmountValue(converted.debitRaw) };
    };
    // 按字段区分发生额的一侧：首条命中规则之前（含该条）的条件格 + 取金额的源字段；没命中时为这一侧全部规则的条件格
    const ruleSide = (matched, field, targetField, order) => {
      const conditions = amountSplitConditionProbe(billSplitAmountRules, targetField, { throughOrder: matched ? order : Infinity });
      if (!matched) return conditions;
      const probe = resolveNegativeAmountFieldProbe(field, originalRow, sourceRowNumber);
      return { ...probe, plan: [...conditions.plan, ...probe.plan] };
    };
    //   未勾选或费用账单行不转换：不构造核对数据（构造时会另读一次证据，release/v3.2.28 审查第 3 轮 P2）
    const ruleAmounts = (result) => ((negativeAmountConversionEnabled && !isFeeBillRow)
      ? convertRawAmounts(
        result.creditRaw,
        result.debitRaw,
        ruleSide(result.matchedCredit, result.creditField, 'Credit Amount', result.creditOrder),
        ruleSide(result.matchedDebit, result.debitField, 'Debit Amount', result.debitOrder)
      )
      : null) || { credit: result.credit, debit: result.debit };

    if (isFeeBillRow && billSplitFeeFormula) {
      const fee = evaluateFeeAmountFormula(billSplitFeeFormula, (field) => readSourceCell(originalRow, field));
      feeDivisionByZero = Boolean(fee.divisionByZero);
      debitValue = fee.amount;
    } else if (isTargetedBySigned && hasSignedAmount) {
      // 该行被"按正负号拆分的发生额"指定
      const split = splitSignedAmountValue(readSourceCell(originalRow, billSplitSignedField));
      creditValue = split.creditAmount;
      debitValue = split.debitAmount;
    } else if (isTargetedByField && hasAmountRules) {
      // 该行被"按字段区分发生额"指定，从规则的 mappedField 读取金额
      const firstRule = billSplitAmountRules.find((r) => r.mappedField);
      const result = ruleAmounts(evaluateBillSplitAmountRulesForRow(originalRow, firstRule ? firstRule.mappedField : '', { debitOnly: isFeeBillRow }));
      creditValue = result.credit;
      debitValue = result.debit;
    } else if (useAmountSourceField && !hasSignedTargets && !hasByFieldTargets) {
      // 副区域有值但没有勾选"指定账单"→ 所有行使用副区域逻辑（旧行为）
      if (hasSignedAmount) {
        const split = splitSignedAmountValue(readSourceCell(originalRow, billSplitSignedField));
        creditValue = split.creditAmount;
        debitValue = split.debitAmount;
      } else {
        const firstRule = billSplitAmountRules.find((r) => r.mappedField);
        const result = ruleAmounts(evaluateBillSplitAmountRulesForRow(originalRow, firstRule ? firstRule.mappedField : '', { debitOnly: isFeeBillRow }));
        creditValue = result.credit;
        debitValue = result.debit;
      }
    } else {
      // 未被指定的行（有指定但该行不在列表），使用行级 Credit/Debit 直接映射
      // 费用账单行只有支出（下方清空收入），不读收入字段
      const creditRaw = isFeeBillRow ? '' : readSourceCell(originalRow, splitRow.creditSourceField);
      const debitRaw = readSourceCell(originalRow, splitRow.debitSourceField);
      const converted = convertRawAmounts(creditRaw, debitRaw, splitRow.creditSourceField, splitRow.debitSourceField);
      creditValue = converted ? converted.credit : sanitizeAmountValue(creditRaw);
      debitValue = converted ? converted.debit : sanitizeAmountValue(debitRaw);
    }
    if (isFeeBillRow) {
      creditValue = '';
    }
    return { creditValue, debitValue, feeDivisionByZero, negativeAmountConverted, negativeAmountConflict };
  }

  // 拆分行的币种：{ value, issue }，issue 为按币种映射表认不出时的提示。sourceField：拆分行的币种列（写死的币种以固定值前缀开头）
  function normalizeSplitRowCurrency(rawCurrency, sourceField) {
    // v3.2.38「需要币种映射」：与主映射同一口径
    if (currencyValueLookup && !normalizeCell(sourceField).startsWith(FIXED_FIELD_VALUE_PREFIX)) {
      return { value: normalizeCell(readCurrencyValue(rawCurrency).value) };
    }
    // 未开字段值过滤时拆分行的币种不查表、原样输出（原口径）；「币种取自账单内容」只把 usd 这类写法转成大写代码（用户决定，2026-12-15）
    //   账户映射按币种维护、或勾选了共用地区时币种决定账号，「美元」也要认成 USD，按下面的口径查表（v3.2.31）
    if (!compiledBillSplitRowFilter && !mapsAccountByCurrency) {
      return { value: unifiesCurrencyCodeCase ? toKnownCurrencyCode(rawCurrency, currencyMappings) : rawCurrency };
    }
    // 「币种取自账单内容」同样只认代码与精确名称（用户决定，2026-12-15，见下方主映射处）
    // 账户映射按币种维护时币种也决定账号，同一口径（v3.2.31）
    const { value, issue } = resolveCurrencyValue(rawCurrency, currencyMappings, {
      allowFuzzy: !merchantIdUsesCurrencyMapping && !rowCurrencyFromContent && !mapsAccountByCurrency,
      knownCodeCase: unifiesCurrencyCodeCase || mapsAccountByCurrency
    });
    return { value: normalizeCell(value), issue };
  }

  // 「存在Pending账单」：拆分设置的第一行（或它所在的合并组）没有金额、不输出时的占位行，账户与币种同它有金额时一样取值
  function buildPendingBillLeadRow(currencyRow, baseRow, expanded, amount) {
    const member = expanded.find(isBillSplitLead);
    const source = member ? member.rowArray : baseRow;
    const leadRow = source.slice();
    // 占位行不输出：读到的长数字不记，币种认不出也不提示
    const rawCurrency = member || !billSplitLeadRow
      ? ''
      : normalizeCell(captureCells(new Map(), () => readSourceCell(currencyRow, billSplitLeadRow.currencySourceField)));
    const currency = rawCurrency ? normalizeSplitRowCurrency(rawCurrency, billSplitLeadRow.currencySourceField).value : '';
    const currencyIndex = orderedTargetFields.indexOf('Currency');
    if (currencyIndex >= 0 && currency) {
      leadRow[currencyIndex] = currency;
      if (isFixedBillSplitCurrency(billSplitLeadRow)) rowsWithPresetCurrency.add(leadRow);
    } else inheritRowCurrencyOrigin(leadRow, source);
    [['Credit Amount', amount], ['Debit Amount', '']].forEach(([field, value]) => {
      const index = orderedTargetFields.indexOf(field);
      if (index >= 0) leadRow[index] = value;
    });
    return leadRow;
  }

  function expandBillSplitForRow(originalRow, baseMappedRow, sourceRowNumber, currencyRow) {
    // Compute the N expanded rows for one source row.
    // baseMappedRow already contains all non-amount fields from main mappings (reuseModule = true default).
    // We override Currency / Credit Amount / Debit Amount per split row.
    const currencyTargetIndex = orderedTargetFields.indexOf('Currency');
    const creditTargetIndex = orderedTargetFields.indexOf('Credit Amount');
    const debitTargetIndex = orderedTargetFields.indexOf('Debit Amount');

    // v1.4.9 PR #16 review P2 Fix D: 预先定位 Name / CardNo 四个 target field 的 index，
    // 在每个拆分行输出前按该行自己的 credit/debit 方向单独分配 Name / CardNo。
    // effectiveMappingByField 由外层 closure (billSplitEffectiveMappingByField) 提供，
    // reuseModuleMapping = true 时指向主模板 mappingByField，false 时指向 billSplitMappingByField。
    const draweeNameIndex = orderedTargetFields.indexOf('Drawee Name');
    const payeeNameIndex = orderedTargetFields.indexOf('Payee Name');
    const draweeCardNoIndex = orderedTargetFields.indexOf('Drawee CardNo');
    const payeeCardNoIndex = orderedTargetFields.indexOf('Payee CardNo') >= 0
      ? orderedTargetFields.indexOf('Payee CardNo')
      : orderedTargetFields.indexOf('Payee Cardno');
    const effectiveMapping = billSplitEffectiveMappingByField || mappingByField;
    const draweeNameMappingValue = effectiveMapping['Drawee Name'];
    const payeeNameMappingValue = effectiveMapping['Payee Name'];
    const draweeCardNoMappingValue = effectiveMapping['Drawee CardNo'];
    const payeeCardNoMappingValue = effectiveMapping['Payee CardNo'] || effectiveMapping['Payee Cardno'];

    // v3.2.19：根据字段值过滤账单时同一份账单里拆分行与主映射行并存，拆分行的币种也按币种映射表规范化
    //   （与主映射同一口径），避免同一币种输出成「人民币」与 CNY 两种写法、余额按币种分组时拆成两组。
    //   未开启过滤的拆分模板保持取原值。同一源行内同一字段同一原值只规范化、只记提示一次。
    const resolvedCurrencyByKey = new Map();
    const resolveSplitRowCurrency = (rawCurrency, sourceField) => {
      if (!rawCurrency) return rawCurrency;
      const key = `${sourceField}\u0000${rawCurrency}`;
      if (!resolvedCurrencyByKey.has(key)) {
        const { value, issue } = normalizeSplitRowCurrency(rawCurrency, sourceField);
        if (issue) {
          issues.push({
            ...issue,
            rawValue: maskRestoredLongIntegers(issue.rawValue),
            rowNumber: sourceRowNumber,
            sourceField
          });
        }
        resolvedCurrencyByKey.set(key, value);
      }
      return resolvedCurrencyByKey.get(key);
    };

    return billSplitRows
      .map((splitRow) => trackSplitRowCells(() => {
        const expandedRow = baseMappedRow.slice();
        // v3.2.21 B112：子行按目标列分别记读到的长数字（cellsByTarget），同时记进子行（trackSplitRowCells）；
        //   改选 / 分配大账号后据此剔除只写进被覆盖列（币种、大账号）的来源（release 审查）
        const cellsByTarget = currentRowUnverifiedCells ? new Map() : null;
        const readForTarget = (targetIndex, compute) => {
          if (!cellsByTarget || targetIndex < 0) return compute();
          const value = captureTargetCells(cellsByTarget, targetIndex, compute);
          mergeCellMap(cellsByTarget.get(targetIndex), currentRowUnverifiedCells);
          return value;
        };
        const rawCurrencyValue = normalizeCell(readForTarget(currencyTargetIndex, () => readSourceCell(currencyRow, splitRow.currencySourceField)));
        // v3.2.19：费用账单行只有支出（收支由 resolveBillSplitRowAmounts 计算）；费用账单行的字段映射特殊处理见下方
        const isFeeBillRow = Boolean(splitRow.isFeeBill);

        // v3.2.21 B112：发生额读到的长数字另记（amountCells），合并行汇总组内各子行的发生额来源
        const amountCells = new Map();
        const splitAmounts = captureCells(amountCells, () => resolveBillSplitRowAmounts(originalRow, splitRow, sourceRowNumber));
        if (currentRowUnverifiedCells) mergeCellMap(amountCells, currentRowUnverifiedCells);
        if (cellsByTarget && amountCells.size) {
          [creditTargetIndex, debitTargetIndex].filter((index) => index >= 0).forEach((index) => {
            cellsByTarget.set(index, mergeCellMap(amountCells, mergeCellMap(cellsByTarget.get(index), new Map())));
          });
        }
        if (splitAmounts.feeDivisionByZero) {
          currentRowFeeFormulaDivisionByZero = true;
        }
        const creditValue = splitAmounts.creditValue;
        const debitValue = splitAmounts.debitValue;
        // v3.2.28「发生额存在负数」：另一侧无法确认的子行在下面丢弃收支为空或 0 的子行之前记下（100. 等解析不出数值的写法
        //   会被当成 0 丢弃，冲突随之丢失），主循环排除合计行后报错
        if (splitAmounts.negativeAmountConflict === 'unreadable') currentRowNegativeAmountUnreadable = true;
        if (splitAmounts.negativeAmountConverted || splitAmounts.negativeAmountConflict) currentRowNegativeAmountFound = true;

        // 静默过滤：credit 和 debit 都为 0（或空）的拆分行直接丢弃，不输出也不报错
        const creditNum = parseNumericValue(creditValue);
        const debitNum = parseNumericValue(debitValue);
        if ((creditNum === 0 || creditNum === null || creditNum === undefined || Number.isNaN(creditNum))
            && (debitNum === 0 || debitNum === null || debitNum === undefined || Number.isNaN(debitNum))) {
          // 「发生额存在负数」：两侧都有值的负数子行（50. 与 -100. 都解析不出数值）不能当成 0 丢弃，由主循环报错（代码审查第 4 轮 P1）
          if (splitAmounts.negativeAmountConflict === 'both') currentRowNegativeAmountDroppedBoth = true;
          return null;
        }

        // 只为实际输出的拆分行规范化币种并记提示（收付均为 0 的拆分行已丢弃）
        const currencyValue = resolveSplitRowCurrency(rawCurrencyValue, normalizeCell(splitRow.currencySourceField));
        if (currencyTargetIndex >= 0 && currencyValue) {
          expandedRow[currencyTargetIndex] = currencyValue;
          if (isFixedBillSplitCurrency(splitRow)) rowsWithPresetCurrency.add(expandedRow);
        } else if (currencyTargetIndex >= 0) {
          inheritRowCurrencyOrigin(expandedRow, baseMappedRow);
        }
        if (creditTargetIndex >= 0) {
          expandedRow[creditTargetIndex] = creditValue;
        }
        if (debitTargetIndex >= 0) {
          expandedRow[debitTargetIndex] = debitValue;
        }

        // v1.4.9 PR #16 review P2 Fix D: 按当前拆分行的 credit/debit 方向单独分配
        // Drawee Name / Payee Name / Drawee CardNo / Payee CardNo 四个字段。
        // 判定 per-row 方向（基于本拆分行的 creditValue / debitValue，不依赖 source row 级别的
        // hasCreditAmount/hasDebitAmount closure 变量）。
        const hasCreditInRow = hasEffectiveAmount(creditValue);
        const hasDebitInRow = hasEffectiveAmount(debitValue);
        // v3.2.21：费用账单行中由「字段映射特殊处理」覆盖的列（见下方）不按收支方向取值：读到的值不写出，其中的长数字也不提示
        const overriddenByFeeField = (targetIndex) => isFeeBillRow && billSplitFeeFieldTargetIndexes.has(targetIndex);

        // Drawee Name: 只有 credit-only 拆分行填值，其它情况置空（与 v1.4.8 的 source-row 级语义对齐，
        // 只是判定维度从 source row 变成拆分行）
        if (draweeNameIndex >= 0 && !overriddenByFeeField(draweeNameIndex) && nameSourceField && draweeNameMappingValue === nameSourceField) {
          const rawName = hasCreditInRow && !hasDebitInRow ? readForTarget(draweeNameIndex, () => readSourceCell(originalRow, nameSourceField)) : '';
          expandedRow[draweeNameIndex] = rawName != null ? rawName : '';
        }
        // Payee Name: 只有 debit-only 拆分行填值
        if (payeeNameIndex >= 0 && !overriddenByFeeField(payeeNameIndex) && nameSourceField && payeeNameMappingValue === nameSourceField) {
          const rawName = hasDebitInRow && !hasCreditInRow ? readForTarget(payeeNameIndex, () => readSourceCell(originalRow, nameSourceField)) : '';
          expandedRow[payeeNameIndex] = rawName != null ? rawName : '';
        }
        // Drawee CardNo: 只有 credit-only 拆分行填值
        if (draweeCardNoIndex >= 0 && !overriddenByFeeField(draweeCardNoIndex) && accountSourceField && draweeCardNoMappingValue === accountSourceField) {
          const rawAcct = hasCreditInRow && !hasDebitInRow ? readForTarget(draweeCardNoIndex, () => readSourceCell(originalRow, accountSourceField)) : '';
          expandedRow[draweeCardNoIndex] = rawAcct != null ? rawAcct : '';
        }
        // Payee CardNo: 只有 debit-only 拆分行填值
        if (payeeCardNoIndex >= 0 && !overriddenByFeeField(payeeCardNoIndex) && accountSourceField && payeeCardNoMappingValue === accountSourceField) {
          const rawAcct = hasDebitInRow && !hasCreditInRow ? readForTarget(payeeCardNoIndex, () => readSourceCell(originalRow, accountSourceField)) : '';
          expandedRow[payeeCardNoIndex] = rawAcct != null ? rawAcct : '';
        }

        // v3.2.21：费用账单行按「字段映射特殊处理」覆盖（在户名 / 卡号按收支方向分配之后，设置了的字段以设置为准）。
        //   BillDate 不允许覆盖（已在 billSplitFeeFieldMappings 中排除）。覆盖原值（feeFieldRawValues，与 billSplitFeeFieldMappings
        //   同序）随行保留：合计行过滤、合并选定代表行后，只对实际写出的行先校验原值、再把 ValueDate 按主映射同口径规范化
        //   （见下方写出循环；不为不输出的行解析日期，超长或含非法字符的源值在解析前拒绝）。
        const feeFieldRawValues = [];
        if (isFeeBillRow) {
          billSplitFeeFieldMappings.forEach((item) => {
            // 取自源列的覆盖值同样记无法核对原值的长数字（随该子行汇总，只在实际导出时提示）
            const rawValue = readForTarget(item.targetIndex, () => resolveFeeFieldMappingValue(item, (field) => {
              const sourceIndex = sourceIndexByField.get(field);
              return sourceIndex === undefined ? '' : noteSourceCell(field, originalRow[sourceIndex]);
            }));
            feeFieldRawValues.push(rawValue);
            expandedRow[item.targetIndex] = rawValue;
          });
        }

        return {
          seqNo: splitRow.seqNo,
          mergedGroupSeq: splitRow.mergedGroupSeq,
          // v3.2.21：费用账单行（带字段映射特殊处理的覆盖）；合并结果取代表行的值
          isFeeBill: isFeeBillRow,
          feeFieldRawValues,
          currency: currencyValue,
          creditAmount: creditValue,
          debitAmount: debitValue,
          // v3.2.28「发生额存在负数」：本子行的负数发生额已转到对侧（只用于活动日志计数）；没有转换的原因（合并前报错用）
          negativeAmountConverted: Boolean(splitAmounts.negativeAmountConverted),
          negativeAmountConflict: splitAmounts.negativeAmountConflict || null,
          rowArray: expandedRow,
          sourceRowNumber,
          amountCells,
          cellsByTarget,
          // v3.2.21 B112：币种取自拆分行（覆盖了底稿的币种）
          currencyFromSplitRow: currencyTargetIndex >= 0 && Boolean(currencyValue),
          // v3.2.26：覆盖底稿币种的源列，没有覆盖时为空
          splitCurrencySourceField: currencyTargetIndex >= 0 && currencyValue ? normalizeCell(splitRow.currencySourceField) : ''
        };
      }))
      .filter((r) => r !== null);
  }

  // v3.2.21 B112：把记下的长数字（源字段 → 位数）并入 into，先记的优先
  function mergeCellMap(from, into) {
    if (!(from instanceof Map)) return into;
    from.forEach((digitCount, sourceField) => {
      if (!into.has(sourceField)) into.set(sourceField, digitCount);
    });
    return into;
  }

  // v3.2.21 B112：compute 期间读到的长数字记进 cells（不记进当前行）；不在记录期间时直接计算
  function captureCells(cells, compute) {
    if (!currentRowUnverifiedCells) return compute();
    const rowCells = currentRowUnverifiedCells;
    currentRowUnverifiedCells = cells;
    try {
      return compute();
    } finally {
      currentRowUnverifiedCells = rowCells;
    }
  }

  // v3.2.21 B112：按目标列分别记长数字（见 computeMappedRow 的 cellsByTarget）。该列最终写出为空时（如长数字映射到
  //   日期列，规范化后为空）没有近似值写进明细，不记（release 审查）
  function captureTargetCells(cellsByTarget, targetIndex, computeTarget) {
    if (!cellsByTarget || !currentRowUnverifiedCells) return computeTarget();
    const targetCells = new Map();
    const value = captureCells(targetCells, computeTarget);
    if (targetCells.size && normalizeCell(value) !== '') cellsByTarget.set(targetIndex, targetCells);
    return value;
  }

  // v3.2.21 B112：每个拆分子行单独记取值中的长数字（挂在子行的 unverifiedCells 上），合并、过滤后只汇总实际导出的子行
  function trackSplitRowCells(expandOne) {
    const rowCells = currentRowUnverifiedCells;
    const entryCells = rowCells ? new Map() : null;
    currentRowUnverifiedCells = entryCells;
    try {
      const entry = expandOne();
      if (entry && entryCells) entry.unverifiedCells = entryCells;
      return entry;
    } finally {
      currentRowUnverifiedCells = rowCells;
    }
  }

  // 合并组里有发生额的子行与各自实际输出的币种：拆分行没有读到币种时是底稿的，或所选大账号、账户映射「缺币种时填」补上的
  function mergeMembersOf(groupRows) {
    const currencyIndex = orderedTargetFields.indexOf('Currency');
    return groupRows
      .filter((member) => !isZeroOrBlankAmount(member.creditAmount) || !isZeroOrBlankAmount(member.debitAmount))
      .map(({ seqNo, rowArray, currency }) => ({
        seqNo, rowArray, isRead: normalizeCell(currency) !== '', currency: normalizeCell(currencyIndex < 0 ? currency : rowArray[currencyIndex])
      }));
  }

  // 合并组的内容，格式见 file-service/merge-currency.js
  function describeMergeGroup(groupRows) {
    return {
      inputFilePath,
      rowNumber: groupRows[0].sourceRowNumber,
      mapsCurrencyValues: Boolean(currencyValueLookup),
      members: mergeMembersOf(groupRows).map(({ rowArray, ...member }) => ({
        ...member,
        text: maskRestoredLongIntegers(member.currency),
        isUnconfigured: Boolean(currencyValueLookup) && hasUnconfiguredCurrency(rowArray, member.currency)
      }))
    };
  }

  function assertSameMergeCurrency(groupRows) {
    if (hasMergeCurrencyMismatch(mergeMembersOf(groupRows))) throw createMergeCurrencyMismatchError(describeMergeGroup(groupRows));
  }

  // 还没有选定大账号：有的子行读到了币种、有的没有读到时，要等选定以后才能核对，先记下来（见 assertMergeCurrencyWithBigAccount）。
  //   净额为 0、不输出的组也记。所选币种最多与一种写法相同，每段表头记下两种写法各自的第一组就足以判断（币种列选错时每行都可能不同）
  function deferMergeCurrencyCheck(groupRows) {
    const members = mergeMembersOf(groupRows);
    const read = members.find((member) => member.isRead);
    if (!read || members.every((member) => member.isRead) || !orderedTargetFields.includes('Currency')) return;
    const nextBreakIndex = headerBreaks.findIndex((breakRowNumber) => breakRowNumber > groupRows[0].sourceRowNumber);
    const segment = nextBreakIndex < 0 ? headerBreaks.length : nextBreakIndex;
    const noted = deferredMergeCurrencyChecks.get(segment) || new Map();
    const writing = read.currency.toUpperCase();
    if (noted.size > 1 || noted.has(writing)) return;
    noted.set(writing, { ...describeMergeGroup(groupRows), segment });
    deferredMergeCurrencyChecks.set(segment, noted);
  }

  function applyBillSplitMergeForRow(expandedRows) {
    // Group merged rows by mergedGroupSeq, collapse each group into 1 net-value row.
    // PRD §Q-A3 invariant: mergedGroupSeq = group min seq_no.
    const grouped = new Map();
    const standalone = [];
    expandedRows.forEach((row) => {
      if (row.mergedGroupSeq === null || row.mergedGroupSeq === undefined) {
        standalone.push(row);
        return;
      }
      const key = Number(row.mergedGroupSeq);
      if (!grouped.has(key)) {
        grouped.set(key, []);
      }
      grouped.get(key).push(row);
    });

    // 双保险：独立行里再过滤一次 credit/debit 都为 0 的行（expandBillSplitForRow 已处理，
    // 这里兜底以防其它上游路径没过滤）
    const filteredStandalone = standalone.filter((row) => {
      const creditNum = parseNumericValue(row.creditAmount);
      const debitNum = parseNumericValue(row.debitAmount);
      const creditIsZero = creditNum === 0 || creditNum === null || creditNum === undefined || Number.isNaN(creditNum);
      const debitIsZero = debitNum === 0 || debitNum === null || debitNum === undefined || Number.isNaN(debitNum);
      return !(creditIsZero && debitIsZero);
    });

    const result = [...filteredStandalone];

    grouped.forEach((groupRows) => {
      if (groupRows.length < 2) {
        // Single-member "group" — treat as standalone (双保险：过滤 0 值)
        groupRows.forEach((row) => {
          const creditNum = parseNumericValue(row.creditAmount);
          const debitNum = parseNumericValue(row.debitAmount);
          const creditIsZero = creditNum === 0 || creditNum === null || creditNum === undefined || Number.isNaN(creditNum);
          const debitIsZero = debitNum === 0 || debitNum === null || debitNum === undefined || Number.isNaN(debitNum);
          if (!(creditIsZero && debitIsZero)) {
            result.push(row);
          }
        });
        return;
      }

      // v3.2.28「发生额存在负数」：子行有负数、另一侧也有金额（两侧都有值，不转换）时，求净额后生成时的「同时有值」检查看不到
      //   这一子行（它会与其他子行抵成净额，甚至整组抵成 0 被丢弃）：记下源行号，整份读完后报错（代码审查第 1 轮 P1）
      if (groupRows.some((member) => member.negativeAmountConflict === 'both')) {
        negativeAmountMergeConflictRowNumbers.push(groupRows[0].sourceRowNumber);
        return;
      }

      // v3.2.38「需要币种映射」⚠️ 资金口径：按各子行实际输出的币种核对（下面原有的检查只看拆分行读到的）。US 换成 USD 以后不会再因为
      //   不是币种代码被后面的检查拦下，这里漏过就记错金额。
      //   组内有没有配置的写法时先记下来，整份读完后按行列出写法，不只说币种不一致；不是账单里的写法记为 null，与同名写法也不算相同
      if (currencyValueLookup && !currencyDecidedByBigAccount) {
        const members = mergeMembersOf(groupRows);
        const unconfigured = new Set(members.filter((member) => hasUnconfiguredCurrency(member.rowArray, member.currency)).map((member) => member.currency));
        const writings = new Set(members.map((member) => (hasStatementCurrency(member.rowArray) ? member.currency : null)));
        if (unconfigured.size && writings.size > 1) {
          unconfigured.forEach((currency) => unconfiguredMergeCurrencies.push({ currency, rowNumber: groupRows[0].sourceRowNumber }));
          return;
        }
        assertSameMergeCurrency(groupRows);
      }

      // 「币种取自账单内容」（Codex 审查第 2、3 轮 P1 ⚠️ 资金口径）：在求净额、丢弃 0 净额组之前，按各子行实际输出的币种
      //   （拆分行读到的币种；拆分行没有时为主映射的底稿）核对有发生额的子行：有一行为空或彼此不同，就不能确定这些金额能否相抵、
      //   净额记到哪个币种（下面的一致性检查只看拆分行读到的币种，底稿不同或为空时看不出）。记下源行号，整份读完后报错
      if (rowCurrencyFromContent) {
        const currencyIndex = orderedTargetFields.indexOf('Currency');
        const effectiveCurrencies = groupRows
          .filter((member) => !isZeroOrBlankAmount(member.creditAmount) || !isZeroOrBlankAmount(member.debitAmount))
          .map((member) => normalizeCell(member.currency)
            || normalizeCell(currencyIndex >= 0 && Array.isArray(member.rowArray) ? member.rowArray[currencyIndex] : ''));
        if (currencyIndex < 0 || effectiveCurrencies.some((currency) => currency === '') || new Set(effectiveCurrencies).size > 1) {
          rowCurrencyMergeUnresolvedRowNumbers.push(groupRows[0].sourceRowNumber);
          return;
        }
      }

      // v3.2.31 ⚠️ 资金口径：账户映射按币种维护、或勾选了共用地区时，各子行按自己的币种定账号。币种或账号不同的子行不能相抵
      //   （求净额后只剩一个账号，净额为 0 时整组丢弃），同样记下源行号，整份读完后报错
      if (mapsAccountByCurrency && !rowCurrencyMergeUnresolvedRowNumbers.includes(groupRows[0].sourceRowNumber)) {
        const currencyIndex = orderedTargetFields.indexOf('Currency');
        const accounts = new Set(groupRows
          .filter((member) => !isZeroOrBlankAmount(member.creditAmount) || !isZeroOrBlankAmount(member.debitAmount))
          .map((member) => {
            const currency = currencyIndex < 0 ? '' : normalizeCell(member.rowArray[currencyIndex]);
            return JSON.stringify([currency, resolvePlaceholderAccount(member.rowArray, currency)]);
          }));
        if (accounts.size > 1) {
          accountMergeUnresolvedRowNumbers.push(groupRows[0].sourceRowNumber);
          return;
        }
      }

      // AC1-60 / ACI-6: Currency consistency check (保留)
      const distinctCurrencies = new Set(
        groupRows.map((r) => normalizeCell(r.currency)).filter((c) => c !== '')
      );
      if (distinctCurrencies.size > 1) throw createMergeCurrencyMismatchError(describeMergeGroup(groupRows));

      // v3.2.38（B403、B413）⚠️ 资金口径：没有勾选「需要币种映射」时，上面只比拆分行读到的币种，有一行没读到就看不出来，会把 100 USD
      //   与补成 MXN 的 5 抵成 95 USD。实际输出的币种写法不同就不合并，一边不是币种代码的也一样（用户决定，2026-12-29）：US 是不是
      //   USD，没有【映射设置】就无从知道，抵错以后明细里只剩另一边的币种。还没有选定大账号时，勾选与否都留到选定以后核对
      if (currencyDecidedByBigAccount) deferMergeCurrencyCheck(groupRows);
      else if (!currencyValueLookup) assertSameMergeCurrency(groupRows);

      // Sum
      const sumCredit = groupRows.reduce((acc, r) => acc + (parseNumericValue(r.creditAmount) || 0), 0);
      const sumDebit = groupRows.reduce((acc, r) => acc + (parseNumericValue(r.debitAmount) || 0), 0);
      // v1.5.3 R4（2026-04-22 更正）：浮点求和尾部噪声（如 2377.49 + 178.31 = 2555.7999999999997、
      // 65572.01 + 4917.90 = 70489.90999999999），toFixed(12) 在第二例无法收敛。
      // 资金本就 2 位小数，统一 roundAmount（toFixed(2)）强制 2 位：
      // 使 net===0 判定与 netString 输出均精确。
      const net = roundAmount(sumCredit - sumDebit);

      // 净值为 0 时静默跳过整个合并组，不输出也不报错
      if (net === 0) {
        return;
      }

      // Representative row = the one whose seqNo equals mergedGroupSeq (i.e. min seqNo)
      const representative = groupRows.find((r) => Number(r.seqNo) === Number(r.mergedGroupSeq))
        || groupRows[0];
      const mergedRowArray = representative.rowArray.slice();
      inheritRowCurrencyOrigin(mergedRowArray, representative.rowArray);
      const creditTargetIndex = orderedTargetFields.indexOf('Credit Amount');
      const debitTargetIndex = orderedTargetFields.indexOf('Debit Amount');
      // 各子行币种列读到的长数字（release/v3.2.26 集成审查第 3 轮）：合并要求组内币种一致，任一子行的币种读不准，
      //   净额行的币种同样读不准，记到净额行的 Currency 上（此前只跟随代表行，手续费子行的币种读不准时不提示，单一日期过滤照常去掉）
      const currencyTargetIndex = orderedTargetFields.indexOf('Currency');
      const memberCurrencyCells = (member) => (currencyTargetIndex >= 0 && member.cellsByTarget instanceof Map
        ? member.cellsByTarget.get(currencyTargetIndex)
        : null);
      const netString = sanitizeAmountValue(String(Math.abs(net)));
      if (creditTargetIndex >= 0) {
        mergedRowArray[creditTargetIndex] = net > 0 ? netString : '';
      }
      if (debitTargetIndex >= 0) {
        mergedRowArray[debitTargetIndex] = net < 0 ? netString : '';
      }

      result.push({
        seqNo: representative.seqNo,
        mergedGroupSeq: representative.mergedGroupSeq,
        isFeeBill: Boolean(representative.isFeeBill),
        feeFieldRawValues: representative.feeFieldRawValues,
        currency: representative.currency,
        creditAmount: net > 0 ? netString : '',
        debitAmount: net < 0 ? netString : '',
        // v3.2.28：组内任一子行做过「发生额存在负数」转换（各子行先转换再求净额）
        negativeAmountConverted: groupRows.some((member) => member.negativeAmountConverted === true),
        rowArray: mergedRowArray,
        sourceRowNumber: representative.sourceRowNumber,
        // v3.2.21 B112：合并行的发生额是组内各子行的净额，汇总各子行发生额读到的来源；其余字段沿用代表行
        unverifiedCells: groupRows.reduce(
          (cells, member) => mergeCellMap(memberCurrencyCells(member), mergeCellMap(member.amountCells, cells)),
          mergeCellMap(representative.unverifiedCells, new Map())
        ),
        // 按目标列：代表行各列的来源，发生额两列另加组内各子行发生额的来源，币种列另加组内各子行币种的来源
        cellsByTarget: representative.cellsByTarget instanceof Map
          ? (() => {
            const byTarget = [creditTargetIndex, debitTargetIndex].filter((index) => index >= 0).reduce((targets, index) => {
              targets.set(index, groupRows.reduce(
                (cells, member) => mergeCellMap(member.amountCells, cells),
                mergeCellMap(targets.get(index), new Map())
              ));
              return targets;
            }, new Map(representative.cellsByTarget));
            if (currencyTargetIndex >= 0) {
              const currencyCells = groupRows.reduce(
                (cells, member) => mergeCellMap(memberCurrencyCells(member), cells),
                mergeCellMap(byTarget.get(currencyTargetIndex), new Map())
              );
              if (currencyCells.size) byTarget.set(currencyTargetIndex, currencyCells);
            }
            return byTarget;
          })()
          : null,
        currencyFromSplitRow: representative.currencyFromSplitRow,
        splitCurrencySourceField: representative.splitCurrencySourceField,
        // v3.2.26：参与净额的各子行各自的币种列（单一日期过滤逐个核对，任一读变样整行就不可靠）
        splitCurrencySourceFields: Array.from(new Set(groupRows.map((member) => member.splitCurrencySourceField || '')))
      });
    });

    return result.sort((a, b) => (a.seqNo || 0) - (b.seqNo || 0));
  }

  // v3.2.24 余额账单：四个字段的取值来源，按映射顺序。直接映射的列、特征值的筛选源列每个都会被读取（{ index }）；
  //   逻辑取值按候补顺序取第一个非空的（{ logic: [{ index } | { index, featureFilterId }] }），只有取值时实际查看过的候补
  //   参与核对（第一个候补取到值时，后面候补里的错误值不影响这一行）。
  // tagFeatureFilters：直接选用的特征值也记下特征值编号（「发生额存在负数」核对取值时用，见 isNegativeAmountSourceUnverified）
  function balanceStatementSourcePlan(mappingValue, { tagFeatureFilters = false } = {}) {
    const plan = [];
    const fieldIndex = (field) => sourceIndexByField.get(field);
    normalizeMappingTokens(mappingValue).forEach((token) => {
      if (token.startsWith(FIXED_FIELD_VALUE_PREFIX)) return;
      const featureFilterId = parseFeatureFilterToken(token);
      if (featureFilterId !== null) {
        const featureFilter = activeFeatureFilterById.get(featureFilterId);
        if (featureFilter && Number.isInteger(featureFilter.sourceIndex)) {
          plan.push(tagFeatureFilters ? { index: featureFilter.sourceIndex, featureFilterId } : { index: featureFilter.sourceIndex });
        }
        return;
      }
      const logicValueFields = parseLogicValueToken(token);
      if (logicValueFields !== null) {
        const candidates = [];
        logicValueFields.forEach((field) => {
          const featureFilterRef = parseLogicValueFeatureFilterRef(field);
          if (featureFilterRef !== null) {
            const featureFilter = activeFeatureFilterById.get(featureFilterRef);
            if (featureFilter && Number.isInteger(featureFilter.sourceIndex)) {
              candidates.push({ index: featureFilter.sourceIndex, featureFilterId: featureFilterRef });
            }
          } else if (fieldIndex(field) !== undefined) {
            candidates.push({ index: fieldIndex(field) });
          }
        });
        if (candidates.length) plan.push({ logic: candidates });
        return;
      }
      if (fieldIndex(token) !== undefined) plan.push({ index: fieldIndex(token) });
    });
    return plan;
  }
  const balanceStatementSourcePlans = balanceStatement
    ? orderedTargetFields.map((field) => ({ field, plan: balanceStatementSourcePlan(mappingByField[field]) }))
    : [];
  const balanceStatementPlanIndexes = (plan) => plan.flatMap((entry) => (entry.logic ? entry.logic.map((item) => item.index) : [entry.index]));

  // v3.2.26：一行输出的账户、币种里读出来与原文不同、或原文无法核对的字段，见 singleDateFilter。mapping 为这一行实际用的映射；
  //   currencySourceField：拆分行自己的币种列（覆盖映射的币种）
  function unreliableAccountFields(row, sourceRowNumber, mapping, currencySourceField = '') {
    const marks = accountSourceMarks.get(sourceRowNumber) || new Map();
    const rowMark = marks.get(-1);
    const unreliable = (index) => {
      // 整行原文核对不了（如网页表格的公式，读到的只是缓存结果）：两次读取相同也不能证明
      if (rowMark && rowMark.unknownValue !== undefined) return true;
      const value = row[index];
      const mark = marks.get(sourceColumnOffset + index);
      if (mark && typeof mark.sourceText === 'string') return normalizeCell(mark.sourceText) !== normalizeCell(value);
      if (mark && (mark.excelError !== undefined || mark.unknownFormula !== undefined)) return true;
      if (mark && mark.unknownValue !== undefined) return !mark.excelTextConstant;
      return normalizeCell(value) !== '' && typeof value !== 'string';
    };
    const planUnreliable = (plan, isUnreliable = unreliable) => plan.some((entry) => {
      if (!entry.logic) return isUnreliable(entry.index);
      for (const candidate of entry.logic) {
        if (isUnreliable(candidate.index)) return true;
        const candidateValue = candidate.featureFilterId !== undefined
          ? currentRowFeatureValues.get(candidate.featureFilterId)
          : row[candidate.index];
        // 取到值的候补即被采用，其后的候补不再查看
        if (normalizeCell(candidateValue) !== '') return false;
      }
      return false;
    });
    const fields = [];
    if (!selectedMerchantId && planUnreliable(balanceStatementSourcePlan(mapping.MerchantId))) fields.push('MerchantId');
    const currencyMapping = currencySourceField || (selectedCurrency ? '' : mapping.Currency);
    if (planUnreliable(balanceStatementSourcePlan(currencyMapping))) fields.push('Currency');
    // 日期读成序号本来就与原文不同，不比较文本；只认公式（读到的是缓存结果）和整行原文核对不了（看不出是不是公式）。
    //   账户由配置决定也证明不了日期
    const unverifiedDate = (index) => {
      if (rowMark && rowMark.unknownValue !== undefined) return true;
      const mark = marks.get(sourceColumnOffset + index);
      return Boolean(mark && mark.unknownValue === '公式' && !mark.excelTextConstant);
    };
    if (planUnreliable(balanceStatementSourcePlan(mapping.BillDate), unverifiedDate)) fields.push('BillDate');
    return fields;
  }

  function accountTextMeta(row, sourceRowNumber, mapping, currencySourceField) {
    const fields = accountSourceMarks ? unreliableAccountFields(row, sourceRowNumber, mapping, currencySourceField) : [];
    return fields.length ? { accountTextChanged: fields } : {};
  }

  // 拆分行：合并的拆分行逐个核对参与净额的子行各自的币种列（release/v3.2.26 集成审查第 2 轮：只核对代表行时，手续费子行的
  //   币种列读变样也会被当成可靠，净额照常被去掉）
  function splitEntryAccountTextMeta(row, sourceRowNumber, mapping, entry) {
    const currencySourceFields = Array.isArray(entry.splitCurrencySourceFields)
      ? entry.splitCurrencySourceFields
      : [entry.splitCurrencySourceField];
    const changed = new Set(currencySourceFields.flatMap((field) => (
      accountTextMeta(row, sourceRowNumber, mapping, field).accountTextChanged || []
    )));
    const fields = ['MerchantId', 'Currency', 'BillDate'].filter((field) => changed.has(field));
    return fields.length ? { accountTextChanged: fields } : {};
  }

  // v3.2.24 余额账单：文本型工作簿（网页表格、扩展名为 .xls 的分隔符文本）里读取库从文本推断出的值（001234 → 1234、
  //   1e3 → 1000）换回单元格原文（映射前调用，会改写 row）。
  function restoreBalanceStatementSourceText(row, sourceRowNumber) {
    if (!textInferredValues) return;
    const rowMarks = sourceCellMarks instanceof Map ? sourceCellMarks.get(sourceRowNumber) : null;
    if (!rowMarks) return;
    balanceStatementSourcePlans.forEach(({ plan }) => {
      balanceStatementPlanIndexes(plan).forEach((index) => {
        const mark = rowMarks.get(sourceColumnOffset + index);
        if (mark && typeof mark === 'object' && typeof mark.sourceText === 'string') row[index] = mark.sourceText;
      });
    });
  }

  // v3.2.24 余额账单：被区域覆盖、不是首格的源单元格对应的首格地址（如 C2），否则 ''。合并区域与数组公式的结果区域共用。
  //   按列缓存与该列相交的区域，按起始行排序后二分查找（Codex 审查第 8 轮：逐行线性查找在大量合并区域时是平方级）；
  //   同一列的区域互相重叠（写法异常）时退回逐个查找。只对实际取值的源单元格查询（不为整片区域逐格建标记）
  function createRangeAnchorLookup(ranges, enabled = balanceStatement) {
    const byColumn = new Map();
    const columnEntry = (column) => {
      if (byColumn.has(column)) return byColumn.get(column);
      const spans = ranges.filter((range) => range.s.c <= column && column <= range.e.c).sort((left, right) => left.s.r - right.s.r);
      const overlapping = spans.some((range, index) => index > 0 && range.s.r <= spans[index - 1].e.r);
      const entry = { spans, overlapping };
      byColumn.set(column, entry);
      return entry;
    };
    return (sourceRowNumber, physicalColumn) => {
      if (!enabled || !Array.isArray(ranges) || !ranges.length) return '';
      const { spans, overlapping } = columnEntry(physicalColumn);
      if (!spans.length) return '';
      const r = sourceRowNumber - 1;
      const covers = (range) => range.s.r <= r && r <= range.e.r && !(range.s.r === r && range.s.c === physicalColumn);
      let hit = null;
      if (overlapping) {
        hit = spans.find(covers) || null;
      } else {
        let low = 0;
        let high = spans.length - 1;
        while (low <= high) {
          const middle = (low + high) >> 1;
          if (spans[middle].s.r <= r) {
            hit = spans[middle];
            low = middle + 1;
          } else {
            high = middle - 1;
          }
        }
        if (hit && !covers(hit)) hit = null;
      }
      if (!hit) return '';
      let columnName = '';
      for (let n = hit.s.c + 1; n > 0; n = Math.floor((n - 1) / 26)) columnName = String.fromCharCode(65 + ((n - 1) % 26)) + columnName;
      return `${columnName}${hit.s.r + 1}`;
    };
  }
  const mergedAnchorOf = createRangeAnchorLookup(Array.isArray(sourceMergedRanges) ? sourceMergedRanges : []);
  // 数组公式的结果区域（只有首格写公式）：区域内没有缓存结果的格读取库不建单元格，读出来是空白，不能当成「没填」
  //   （币种会取账户映射的兜底币种，Codex 审查第 8 轮）
  const arrayAnchorOf = createRangeAnchorLookup(Array.isArray(sourceArrayResultRanges) ? sourceArrayResultRanges : []);

  // v3.2.24 余额账单：按逐格标记核对四个字段的源单元格，返回 [{ field, reason }]，由余额校验逐行记为无法校验。
  //   - Excel 错误值、没有计算结果的公式、编码有损或原文读不出的单元格：读出来是空值或替换字符，不能当成「没填」
  //     （币种会落到账户映射的无币种兜底币种）；分隔符文本里 ="…" 还原后的文本同样核对替换字符。
  //   - 文本型工作簿里拿不到原文的推断数值。
  //   - 账号单元格是数值、按数字格式显示的文本与数值不同（如 1234 按 000000 显示为 001234）：账户映射按哪一个查都可能
  //     落到另一个账号，无法确认。
  //   - 余额单元格是数值、超过 15 位有效数字：Excel 只保存 15 位，更多位数是原文转换后的结果，无法确认原值。
  function collectBalanceStatementUnreadableFields(row, sourceRowNumber, featureValues) {
    const rowMarks = sourceCellMarks instanceof Map ? sourceCellMarks.get(sourceRowNumber) : null;
    const reasonOf = (field, index) => {
      const mark = rowMarks ? rowMarks.get(sourceColumnOffset + index) : null;
      const hasMark = Boolean(mark) && typeof mark === 'object';
      const value = row[index];
      const mergedFrom = mergedAnchorOf(sourceRowNumber, sourceColumnOffset + index);
      if (mergedFrom) {
        return `单元格在合并单元格里（值只存在合并区域的首格 ${mergedFrom}），无法确认这一行的值（请取消合并、在每一行填上值后重新导入）`;
      }
      const arrayFrom = normalizeCell(value) === '' ? arrayAnchorOf(sourceRowNumber, sourceColumnOffset + index) : '';
      if (arrayFrom) return `单元格在 ${arrayFrom} 数组公式的结果区域里、没有缓存的计算结果，无法确认其值`;
      // 工作表写法不规范、读取库可能漏掉单元格（Codex 审查第 9 轮）：读出来的空白无法确认是真的空白（币种会取兜底币种）
      if (balanceStatement && sourceCellPresenceUnverified === true && !hasMark && normalizeCell(value) === '') {
        return '工作表的写法无法核对，读出来是空白的单元格无法确认是否真的为空（请用 Excel 打开该文件另存后重新导入）';
      }
      // 文本型工作簿整行的原文无法核对（读取层 markRowUnknown，如首行是标题、分隔格式无法识别时整表都这样记）：逐格标记缺失，
      //   不能当成已核对（Codex 审查第 9 轮：无 BOM 的中文账号读成乱码、="…" 写的日期余额照常通过）
      const rowUnknown = textInferredValues && rowMarks ? rowMarks.get(-1) : null;
      if (rowUnknown && typeof rowUnknown === 'object' && rowUnknown.unknownValue !== undefined) {
        return `这一行的单元格原文无法核对（${normalizeCell(rowUnknown.unknownValue)}），无法确认其值（请用 Excel 打开该文件另存为 xlsx 后重新导入）`;
      }
      if (textInferredValues && hasMark && typeof mark.sourceText === 'string') {
        return String(value).includes('\uFFFD') ? '单元格含无法识别的字符（编码有损）' : '';
      }
      if (hasMark && mark.excelError !== undefined) return `单元格是 Excel 错误值（${normalizeCell(mark.excelError) || '#ERROR'}）`;
      if (hasMark && mark.unknownFormula !== undefined && normalizeCell(value) === '') return '单元格是没有计算结果的公式';
      if (hasMark && mark.unknownValue === '公式') {
        // 分隔符文本里的 ="001234"、="-12.50" 已按 Excel 显示值解包成文本常量（excelTextConstant，见 readers.js parseCsvText、
        //   markTextSourceCells）；其余按原文标记为公式的都无法确认——不再看读出来的值是否以 = 开头：扩展名为 .xls 的分隔符文本里
        //   ="AC"&"01" 被读取库读成 AC"&"01，不以等号开头（Codex 审查第 8 轮）
        if (!mark.excelTextConstant) return '单元格是公式写法，无法确认其值';
      } else if (hasMark && mark.unknownValue !== undefined) {
        return mark.unknownValue === '编码无法识别' ? '单元格含无法识别的字符（编码有损）' : `单元格原文无法确认（${normalizeCell(mark.unknownValue)}）`;
      } else if (textInferredValues && typeof value === 'number') {
        return '单元格的数值由读取时从文本推断，无法确认原文（请用 Excel 另存为 xlsx 后重新导入）';
      }
      if (typeof value === 'string' && value.includes('\uFFFD')) return '单元格含无法识别的字符（编码有损）';
      // 账号、币种、日期是逻辑值（TRUE / FALSE）：读出后转成小写文本 true，与文本「true」的另一个账号无法区分（release/v3.2.24 Codex
      //   审查第 3 轮 P1 ⚠️ 资金口径）
      if (typeof value === 'boolean' && ['MerchantId', 'Currency', 'BillDate'].includes(field)) {
        return '单元格是逻辑值（TRUE / FALSE），无法确认原文（请把该列设为文本格式后重新导入）';
      }
      if (field === 'MerchantId') {
        const accountReason = numericAccountUnverifiedReason(mark, value);
        if (accountReason) return accountReason;
      }
      if (field === 'Balance' && typeof value === 'number' && Number.isFinite(value)) {
        // 拿不到数值原文（工作表写法无法解析等）：读出的数值可能已被舍入，不当成原值
        if (hasMark && mark.numberLiteralUnverified === true) {
          return '无法核对单元格的数值原文（工作表的写法无法解析），无法确认原值（请用 Excel 打开该文件另存后重新导入）';
        }
        // 文件里的十进制原文按数值保存时被舍入（100000000000000.001 读成 100000000000000）
        if (hasMark && typeof mark.numberLiteral === 'string' && !isLosslessDecimalText(mark.numberLiteral, value)) {
          const literal = mark.numberLiteral.length > 40 ? `${mark.numberLiteral.slice(0, 40)}…` : mark.numberLiteral;
          return `单元格的数值原文 ${literal} 超出可精确保存的位数（读出为 ${value}），无法确认原值`;
        }
        if (Math.abs(value).toExponential().split('e')[0].replace('.', '').length > 15) {
          return '单元格的数值超过 Excel 可精确保存的 15 位有效数字，无法确认原值';
        }
      }
      return '';
    };
    const unreadable = [];
    balanceStatementSourcePlans.forEach(({ field, plan }) => {
      let reason = '';
      for (const entry of plan) {
        if (!entry.logic) {
          reason = reasonOf(field, entry.index);
        } else {
          for (const candidate of entry.logic) {
            reason = reasonOf(field, candidate.index);
            if (reason) break;
            const candidateValue = candidate.featureFilterId !== undefined
              ? (featureValues ? featureValues.get(candidate.featureFilterId) ?? '' : '')
              : row[candidate.index];
            // 取到值的候补即被采用，其后的候补不再查看
            if (normalizeCell(candidateValue) !== '') break;
          }
        }
        if (reason) break;
      }
      if (reason) unreadable.push({ field, reason });
    });
    return unreadable;
  }

  rows.slice(1).forEach((row, rowIndex) => {
    currentRowFeeFormulaDivisionByZero = false;
    currentRowNegativeAmountFound = false;
    currentRowNegativeAmountUnreadable = false;
    currentRowNegativeAmountDroppedBoth = false;
    if (balanceStatement) restoreBalanceStatementSourceText(row, rowNumbers[rowIndex + 1] || rowIndex + 2);
    // v3.2.21 B112：映射只从本行取值，行内没有无法核对原文的长数字时不跟踪来源（不为各目标列建记录，release 审查）
    const rowHasUnverifiedLongNumber = row.some(isUnverifiedLongNumber);
    currentRowUnverifiedCells = rowHasUnverifiedLongNumber ? new Map() : null;
    // v3.2.19：重复账单过滤的源行指纹（经「过滤账单」保留的行才会进入本循环）
    const fullSourceRow = duplicateRowKeys ? fullSourceRowByNumber.get(rowNumbers[rowIndex + 1]) : null;
    const sourceRowKey = duplicateRowKeys
      ? (fullSourceRow
        ? buildSourceRowKey(fullSourceRow.headers, fullSourceRow.cells, { columnOffset: sourceFullColumnOffset })
        : buildSourceRowKey(sourceHeaders, row))
      : '';
    // 开启查重但该行无法核对原文（含公式、编码有损等）时记下，生成提示据此说明有多少行未参与查重
    const sourceRowKeyMeta = sourceRowKey ? { sourceRowKey } : (duplicateRowKeys ? { sourceRowKeyUnavailable: true } : {});
    const pendingBillMark = pendingBillClassifier ? classifyPendingBillRow(row, rowNumbers[rowIndex + 1] || rowIndex + 2) : null;
    const rowUsesBillSplit = billSplitEnabled
      && (!compiledBillSplitRowFilter || matchesBillSplitRowFilter(row, compiledBillSplitRowFilter));
    if (rowUsesBillSplit) {
      billSplitPathRowCount += 1;
    }
    currentRowFeatureValues = extractRowFeatureValues(row);
    const balanceStatementUnreadableFields = balanceStatement
      ? collectBalanceStatementUnreadableFields(row, rowNumbers[rowIndex + 1] || rowIndex + 2, currentRowFeatureValues)
      : null;
    const sourceRowNumber = rowNumbers[rowIndex + 1] || rowIndex + 2;
    const currencyRow = currencyRowOf(row, sourceRowNumber);
    const {
      creditAmountValue,
      debitAmountValue,
      hasCreditAmount,
      hasDebitAmount,
      negativeAmountConverted,
      negativeAmountConflict
    } = resolveMainRowAmounts(row, currentRowFeatureValues, sourceRowNumber);

    // 账单自带的合计行：实际生效的账单日期列是合计标签且带金额（金额是全表总额，原本会被判为无效账单日期而整份拒绝）。
    // 不进明细、不计入拆分统计，记入 issues 供导出报错文件核查。无金额的合计标签行仍按收支为空的行过滤，行为不变。
    // 账单拆分时最终日期取自实际生效的映射（不复用主映射时为拆分映射），金额取自拆分配置，
    // 因此在展开后按拆分结果判定（见下方拆分分支），避免误删真实交易或漏判只在拆分里配金额的合计行。
    const effectiveBillDateMapping = rowUsesBillSplit && !billSplitReuseModuleMapping
      ? billSplitMappingByField.BillDate
      : mappingByField.BillDate;
    const rawEffectiveBillDate = resolveDateRawValueByMapping(effectiveBillDateMapping, row);
    // v3.2.16：BillDate 取「字段筛选特征值」时，合计标签会被筛成空串；改按筛选源单元格原文识别合计行，
    // 否则合计金额会作为普通交易再导出一次。
    // v3.2.18：取 BillDate 所选特征值的筛选源单元格。
    // v3.2.21：BillDate 取「逻辑取值」且候补含特征值时，合计标签同样会被筛成空串、落到下一个候补；
    //   按候补顺序检查实际查看过的特征值候补（到第一个取到值的候补为止）的筛选源单元格。直接选用的口径不变。
    const featureFilterBillDateSource = findBillDateFeatureSummaryLabel(effectiveBillDateMapping, row);
    const summaryDateLabel = isStatementSummaryDateLabel(rawEffectiveBillDate)
      ? normalizeCell(rawEffectiveBillDate)
      : featureFilterBillDateSource;
    const recordSummaryRow = () => {
      issues.push({ type: 'summary-row-skipped', rowNumber: sourceRowNumber, rawValue: summaryDateLabel });
    };
    const countAmountSplitHits = () => {
      if (!amountSplitEnabled) {
        return;
      }
      if (hasCreditAmount) {
        matchedCreditCount += 1;
      }
      if (hasDebitAmount) {
        matchedDebitCount += 1;
      }
    };

    // 「发生额存在负数」：认出负数却没有转换的行（另一侧无法确认、两侧都有值）同样算带金额，合计行先排除——负数写成 -50. 时
    //   清洗后解析不出数值（代码审查第 4 轮 P2）
    if (!rowUsesBillSplit && summaryDateLabel && (hasCreditAmount || hasDebitAmount || negativeAmountConflict !== null)) {
      recordSummaryRow();
      return;
    }
    // v3.2.28「发生额存在负数」：负数另一侧的值无法确认，整份读完后报错（拆分行按各子行，见下方拆分分支）
    if (!rowUsesBillSplit && negativeAmountConflict === 'unreadable') {
      negativeAmountUnreadableRowNumbers.push(sourceRowNumber);
    }

    const mainRowMeta = {
      sourceRowNumber, ...sourceRowKeyMeta,
      ...(pendingBillMark ? { pendingBill: { ...pendingBillMark, targets: pendingBillTargets.main } } : {}),
      ...(rowUsesBillSplit ? {} : accountTextMeta(row, sourceRowNumber, mappingByField))
    };
    if (balanceStatementUnreadableFields && balanceStatementUnreadableFields.length) {
      mainRowMeta.unreadableFields = balanceStatementUnreadableFields;
    }
    // v3.2.28「发生额存在负数」：主映射行的负数发生额已转到对侧（只用于活动日志计数；拆分行记在各子行上）
    if (!rowUsesBillSplit && negativeAmountConverted) {
      mainRowMeta.negativeAmountConverted = true;
    }
    if (!rowUsesBillSplit) {
      rowMetas.push(mainRowMeta);
    }

    // P1 Fix A (PR #16 review): 提取单行映射计算为可复用 helper，以便 billSplit 的
    // reuseModuleMapping === false 场景可以用弹框 1 的独立 mapping lookup 重算非金额字段。
    // 行为对 reuseModuleMapping === true（默认）路径保持完全等价——helper 依赖的 closure
    // 变量 (row, rowIndex, hasCreditAmount, hasDebitAmount, creditAmountValue, debitAmountValue,
    // selectedCurrency, selectedMerchantId, nameSourceField, accountSourceField, currencyMappings,
    // accountMappingByBankId, dateParseOrder, rowNumbers, issues) 都已在外层 forEach 作用域内。
    // skipTargetIndexes：拆分底稿中由各子行按自己的收支方向重填的列（billSplitDirectionalTargetIndexes），底稿不读
    // cellsByTarget：拆分底稿按目标列分别记长数字（Map<列下标, Map<源字段, 位数>>），汇总时跳过被子行覆盖的列
    function computeMappedRow(mappingByFieldParam, { skipTargetIndexes = null, cellsByTarget = null } = {}) {
      return orderedTargetFields.map((targetField, targetIndex) => captureTargetCells(cellsByTarget, targetIndex, () => {
        const mappingValue = mappingByFieldParam[targetField];
        if (rawSourceTextField && targetField === rawSourceTextField) {
          return resolveRawSourceText(mappingValue, row, sourceRowNumber);
        }
        // 收入 / 支出已按发生额规则算好（拆分行另取拆分设置），不再读映射的源字段（v3.2.21 B112：不记其中的长数字）
        if (targetField === 'Credit Amount') {
          return creditAmountValue;
        }

        if (targetField === 'Debit Amount') {
          return debitAmountValue;
        }

        // 按收支方向取的户名 / 账号：该方向不取值时留空，不读源字段（输出同下方分支）；拆分底稿中会被子行重填的列不读
        if (skipTargetIndexes && skipTargetIndexes.has(targetIndex)) {
          return '';
        }
        if (takesDirectionalValue(targetField, mappingValue, hasCreditAmount, hasDebitAmount) === false) {
          return '';
        }

        const mappingTokens = normalizeMappingTokens(mappingValue);
        const primaryMappingValue = mappingTokens[0] || '';
        const sourceField = primaryMappingValue;
        // 由所选大账号决定的币种 / 大账号不读源字段（输出同下方分支；v3.2.21 B112：不记其中的长数字）
        if (targetField === 'Currency' && selectedCurrency) {
          currentRowCurrencyPreset = true;
          return selectedCurrency;
        }
        if (targetField === 'MerchantId' && selectedMerchantId && primaryMappingValue !== MERCHANT_ID_CURRENCY_ONLY_MARKER) {
          return selectedMerchantId;
        }
        const rawValue = targetField === 'Currency' && currencyRow !== row
          ? resolveRawValueByMapping(mappingValue, currencyRow, extractRowFeatureValues(currencyRow))
          : resolveRawValueByMapping(mappingValue, row);

        if (targetField === 'Balance') {
          // 余额可为负：保留符号（映射值已拼成字符串，不能依赖数值分支保号）。
          // 余额账单：单列映射到数值单元格时保留原生数值（拼成字符串后 0.0000001 会变成科学计数法写法 1e-7，被当成文本拒绝）
          if (balanceStatement) {
            const balanceParts = textInferredValues
              ? []
              : resolveMappedPartsByTokens(mappingTokens, row, currentRowFeatureValues).filter((value) => normalizeCell(value) !== '');
            mainRowMeta.sourceBalance = balanceParts.length === 1 && typeof balanceParts[0] === 'number' ? balanceParts[0] : rawValue;
          }
          return sanitizeSignedAmountValue(rawValue);
        }

        if (targetField === 'BillDate' || targetField === 'ValueDate') {
          const rawDateValue = resolveDateRawValueByMapping(mappingValue, row);
          const normalizedDateValue = normalizeDateExportValue(rawDateValue, {
            dateParseOrder, excelDateSystem, looseFallback: !balanceStatement
          }).value;
          if (targetField === 'BillDate' && !normalizedDateValue && rawDateValue) {
            const invalidDateText = maskRestoredLongIntegers(displayInvalidDateValue(mappingValue, row, sourceRowNumber, rawDateValue));
            if (balanceStatement) mainRowMeta.invalidBillDateText = invalidDateText;
            else invalidBillDateBySourceRow.set(sourceRowNumber, invalidDateText);
          }
          return normalizedDateValue;
        }

        if (nameSourceField && mappingValue === nameSourceField) {
          if (targetField === 'Drawee Name') {
            return hasCreditAmount && !hasDebitAmount ? rawValue ?? '' : '';
          }

          if (targetField === 'Payee Name') {
            return hasDebitAmount && !hasCreditAmount ? rawValue ?? '' : '';
          }
        }

        if (accountSourceField && mappingValue === accountSourceField) {
          if (targetField === 'Drawee CardNo') {
            return hasCreditAmount && !hasDebitAmount ? rawValue ?? '' : '';
          }

          if (targetField === 'Payee Cardno' || targetField === 'Payee CardNo') {
            return hasDebitAmount && !hasCreditAmount ? rawValue ?? '' : '';
          }
        }

        if (targetField === 'Currency') {
          if (selectedCurrency) {
            return selectedCurrency;
          }

          if (primaryMappingValue.startsWith(FIXED_FIELD_VALUE_PREFIX)) {
            currentRowCurrencyPreset = true;
            const fixedCurrency = primaryMappingValue.slice(FIXED_FIELD_VALUE_PREFIX.length);
            return currencyValueLookup ? toKnownCurrencyCode(fixedCurrency, currencyMappings) : fixedCurrency;
          }

          // v3.2.16：按币种取大账号时币种直接决定账号，只认代码与精确名称，模糊命中按未维护阻断
          // v3.2.24 余额账单同样只认代码与精确名称（release/v3.2.24 Codex 审查第 7 轮 P1 ⚠️ 资金口径）：模糊匹配把
          //   「人民币（离岸）」认成 CNY，离岸余额会与 CNY 记录比对、补到 CNY 名下
          // 「币种取自账单内容」同样只认代码与精确名称（用户决定，2026-12-15 ⚠️ 资金口径）：每行币种决定记到大账号的哪个币种，
          //   模糊命中按原文输出，由生成前逐行核对按未维护拦下
          //   小写 usd 这类写法转成大写代码 USD 后照常生成（用户决定，2026-12-15，不拦）
          // v3.2.31 账户映射按币种维护的账户号同样如此（⚠️ 资金口径）：模糊匹配把「人民币（离岸）」认成 CNY 会记到在岸的清结算账号
          const rowBankId = mapsAccountByCurrency ? normalizeCell(resolveRawValueByMapping(mappingByFieldParam['MerchantId'], row)).replace(/\s+/g, '') : '';
          //   勾选共用地区的模板按账号 + 币种定地区，也只认代码与精确名称
          const accountByCurrency = sharesLocations || Boolean(selectedBigAccount?.accountMapping?.byCurrency)
            || Boolean(rowBankId && findAccountMapping(rowBankId)?.byCurrency);
          const currencyResult = readCurrencyValue(rawValue, {
            allowFuzzy: !merchantIdUsesCurrencyMapping && !balanceStatement && !rowCurrencyFromContent && !accountByCurrency,
            knownCodeCase: rowCurrencyFromContent || accountByCurrency
          });

          if ((!currencyResult.value || currencyResult.value === '') && (usesFallbackCurrency || balanceStatement)) {
            const merchantIdValue = resolveRawValueByMapping(mappingByFieldParam['MerchantId'], row);
            // v3.2.24 余额账单：与 MerchantId 查账户映射同一个键（去掉账号中间的空白），兜底币种取自同一条账户映射
            const merchantIdNormalized = balanceStatement
              ? normalizeCell(merchantIdValue).replace(/\s+/g, '')
              : normalizeCell(merchantIdValue);
            const accountMapping = merchantIdNormalized ? findAccountMapping(merchantIdNormalized) : undefined;
            if (typeof accountMapping === 'object' && accountMapping.noCurrency && accountMapping.currency) {
              currentRowCurrencyFilled = true;
              return accountMapping.currency;
            }
          }

          if (currencyResult.issue) {
            issues.push({
              ...currencyResult.issue,
              rawValue: maskRestoredLongIntegers(currencyResult.issue.rawValue),
              rowNumber: rowNumbers[rowIndex + 1] || rowIndex + 2,
              sourceField
            });
          }

          return currencyResult.value;
        }

        if (targetField === 'MerchantId') {
          // v3.2.16：按币种取大账号的模板在全部行生成后统一回填（applyCurrencyBigAccountMapping）
          if (primaryMappingValue === MERCHANT_ID_CURRENCY_ONLY_MARKER) {
            return '';
          }

          if (selectedMerchantId) {
            return selectedMerchantId;
          }

          if (primaryMappingValue.startsWith(FIXED_FIELD_VALUE_PREFIX)) {
            const fixedValue = primaryMappingValue.slice(FIXED_FIELD_VALUE_PREFIX.length);
            return fixedValue === '__MULTI_BIG_ACCOUNT__' ? '' : fixedValue;
          }

          const originalValue = normalizeCell(rawValue).replace(/\s+/g, '');

          if (!originalValue) {
            return '';
          }
          // v3.2.24 余额账单：记下映射前的源账号（经账户映射换成别的账号后，日志脱敏仍要遮盖它）：查映射用的规整键与
          //   单元格的原始写法（AB 12 CD 规整成 AB12CD，文件名里出现的可能是原始写法）
          if (balanceStatement) {
            mainRowMeta.sourceMerchantId = originalValue;
            mainRowMeta.sourceMerchantIdText = normalizeCell(rawValue);
          }

          const accountMapping = findAccountMapping(originalValue);
          if (accountMapping !== undefined) {
            if (accountMapping && accountMapping.byCurrency) {
              // 全部行生成后按各行最终的币种换（见 resolvePlaceholderAccount）
              return accountPlaceholder(originalValue, accountMapping);
            }
            return typeof accountMapping === 'object' ? accountMapping.clearingAccountId : String(accountMapping);
          }

          return originalValue;
        }

        if (primaryMappingValue.startsWith(FIXED_FIELD_VALUE_PREFIX)) {
          return primaryMappingValue.slice(FIXED_FIELD_VALUE_PREFIX.length);
        }

        return rawValue ?? '';
      }));
    }

    const issueCountBeforeRow = issues.length;
    // v3.2.16：只为会进入明细的行（有收入或支出）记录未筛出特征值；收支均为空的行另有过滤提示。
    // v3.2.18：每行一条，misses 列出该行未筛出的各特征值。
    const rowFeatureFilterIdSet = rowUsesBillSplit ? billSplitPathFeatureFilterIdSet : mainPathFeatureFilterIdSet;
    // featureIdSet：该行实际用到的特征值；拆分行全部被字段映射特殊处理覆盖时只含未被覆盖的字段所用的特征值（v3.2.21）
    const recordFeatureValueMiss = (hasAmount, featureIdSet = rowFeatureFilterIdSet) => {
      if (!hasAmount) {
        return;
      }
      const misses = activeFeatureFilters
        .filter((item) => featureIdSet.has(item.id) && currentRowFeatureValues.get(item.id) === '')
        .map((item) => ({
          featureName: item.name,
          sourceField: item.rule.sourceField,
          // v3.2.21 B112：按原文还原的长数字多是卡号、账号，提示写进报错文件与活动日志，只写位数
          rawValue: maskRestoredLongIntegers(normalizeCell(row[item.sourceIndex]))
        }));
      if (misses.length) {
        issues.push({ type: 'feature-value-unmatched', rowNumber: sourceRowNumber, misses });
      }
    };
    // v3.2.21 B112：只为会导出为明细的行（与 buildDetailExportRows 同一口径）提示无法核对原值的长数字
    //   targetFieldsBySource：只由映射目标列读取的源字段 → 这些目标列（主映射行与拆分导出的子行），供改选 / 分配大账号后剔除被覆盖的列
    const recordUnverifiedLongNumbers = (exported, targetFieldsBySource = null) => {
      if (!exported || !currentRowUnverifiedCells || !currentRowUnverifiedCells.size) {
        return;
      }
      issues.push({
        type: 'long-number-unverified',
        fileName: inputFileName,
        rowNumber: sourceRowNumber,
        cells: Array.from(currentRowUnverifiedCells, ([sourceField, digitCount]) => {
          const targetFields = targetFieldsBySource && targetFieldsBySource.get(sourceField);
          return targetFields ? { sourceField, digitCount, targetFields: Array.from(targetFields) } : { sourceField, digitCount };
        })
      });
    };
    // 拆分行的发生额取拆分设置：此前按主映射读的发生额（含按字段区分发生额、按正负号拆分）不写进明细，不记
    if (rowUsesBillSplit && rowHasUnverifiedLongNumber) currentRowUnverifiedCells = new Map();
    // 按目标列分别记长数字：拆分底稿汇总时跳过被子行覆盖的列；主映射行记下各源字段写进了哪些目标列
    const preMappedFields = new Set(currentRowUnverifiedCells ? currentRowUnverifiedCells.keys() : []);
    const baseCellsByTarget = new Map();
    currentRowCurrencyFilled = false;
    currentRowCurrencyPreset = false;
    const mappedRow = rowUsesBillSplit
      ? computeMappedRow(mainMappingForBillSplitRows, {
        skipTargetIndexes: billSplitDirectionalTargetIndexes(billSplitReuseModuleMapping ? mappingByField : billSplitMappingByField),
        cellsByTarget: billSplitReuseModuleMapping ? baseCellsByTarget : null
      })
      : computeMappedRow(mappingByField, { cellsByTarget: baseCellsByTarget });
    markRowCurrencyOrigin(mappedRow);

    if (rowUsesBillSplit) {
      // P1 Fix A (PR #16 review): 当 reuseModuleMapping === false 时用弹框 1 的独立 lookup
      // 重算非金额字段；否则沿用主模板 mappedRow（原行为）。
      //
      // P2 Fix D (PR #16 review): 移除原"临时清零 hasCreditAmount/hasDebitAmount 再 restore"的
      // hack——该 hack 原本是为了避免 source-row 级别的方向标志污染 reuseModuleMapping=false 路径
      // 的 base row Name/CardNo 值。现在改为在 expandBillSplitForRow 里按每个拆分行自己的
      // credit/debit 方向独立分配 Name/CardNo（详见 expandBillSplitForRow 的 post-process 块），
      // 所以 base row 阶段无需再关心 Name/CardNo 的方向，直接让 computeMappedRow 用原始的
      // closure 变量计算即可。billSplitEffectiveMappingByField 则是透传给 expandBillSplitForRow
      // 的 closure 变量，让它知道应该用哪套 mapping 来判断 Drawee Name 是否等于 nameSourceField。
      let billSplitBaseRow = mappedRow;
      if (!billSplitReuseModuleMapping) {
        // 不复用模块映射时主映射算出的底稿不输出（v3.2.21 B112：其中读到的长数字不提示）
        if (rowHasUnverifiedLongNumber) currentRowUnverifiedCells = new Map();
        currentRowCurrencyFilled = false;
        currentRowCurrencyPreset = false;
        billSplitBaseRow = computeMappedRow(billSplitMappingByField, {
          skipTargetIndexes: billSplitDirectionalTargetIndexes(billSplitMappingByField),
          cellsByTarget: baseCellsByTarget
        });
        markRowCurrencyOrigin(billSplitBaseRow);
        billSplitEffectiveMappingByField = billSplitMappingByField;
      } else {
        billSplitEffectiveMappingByField = mappingByField;
      }
      const expanded = expandBillSplitForRow(row, billSplitBaseRow, sourceRowNumber, currencyRow);
      // 合计行在合并前按展开后的金额判定：合并会校验组内币种、净额为 0 时整组丢弃，放在合并后会误拒或漏记。
      // v3.2.19：费用账单公式非 0 ÷ 0 时被除数有金额、结果留空，同样视为带金额，合计行不计入除零报错。
      if (summaryDateLabel && (currentRowFeeFormulaDivisionByZero || currentRowNegativeAmountFound || expanded.some((entry) => (
        hasEffectiveAmount(entry.creditAmount) || hasEffectiveAmount(entry.debitAmount)
      )))) {
        // 合计行不产出明细：撤回本行映射时记下的其他提示（如币种未匹配），只留合计行记录。
        issues.length = issueCountBeforeRow;
        recordSummaryRow();
        return;
      }
      if (currentRowFeeFormulaDivisionByZero) {
        feeFormulaDivisionByZeroRowNumbers.push(sourceRowNumber);
      }
      if (currentRowNegativeAmountUnreadable) {
        negativeAmountUnreadableRowNumbers.push(sourceRowNumber);
      }
      if (currentRowNegativeAmountDroppedBoth) {
        negativeAmountMergeConflictRowNumbers.push(sourceRowNumber);
      }
      const merged = applyBillSplitMergeForRow(expanded);
      // v3.2.21：实际写出的费用账单行（合并时为代表行）先校验取自源列的覆盖原值能否原样写入工作表，再规范化 ValueDate；
      //   在归集长数字来源之前完成，按最终写出的值判断（release 审查）
      merged.forEach((entry) => {
        if (!entry.isFeeBill) return;
        billSplitFeeFieldMappings.forEach((item, index) => {
          const rawValue = (entry.feeFieldRawValues || [])[index];
          assertFeeFieldOutputWritable(item, rawValue, { sourceRowNumber: entry.sourceRowNumber });
          // 含无法写入 Excel 的字符的原值不按日期规范化（否则读成空值、不再被拒绝）：原样留在明细行，由生成前的检查列出位置
          if (item.templateField === 'ValueDate' && !(typeof rawValue === 'string' && !isWorksheetWritableText(rawValue))) {
            entry.rowArray[item.targetIndex] = normalizeDateExportValue(normalizeCell(rawValue), { dateParseOrder }).value;
          }
        });
      });
      // v3.2.21：按输出行实际沿用映射的字段统计特征值未命中（被覆盖的字段、拆分配置取值的发生额列不算）；
      //   未启用特征值时不会有未命中提示，跳过逐行金额判断
      if (activeFeatureFilters.length > 0) {
        const outputEntries = merged.filter((entry) => (
          hasEffectiveAmount(entry.creditAmount) || hasEffectiveAmount(entry.debitAmount)
        ));
        const usedFeatureFilterIds = new Set();
        if (outputEntries.some((entry) => !entry.isFeeBill)) {
          billSplitRowFeatureFilterIdSet.forEach((id) => usedFeatureFilterIds.add(id));
        }
        if (outputEntries.some((entry) => entry.isFeeBill)) {
          billSplitFeeRowFeatureFilterIdSet.forEach((id) => usedFeatureFilterIds.add(id));
        }
        recordFeatureValueMiss(outputEntries.length > 0, usedFeatureFilterIds);
      }
      // 实际导出的子行：底稿中沿用的列（子行覆盖了币种时不含底稿币种；费用账单行不含被「字段映射特殊处理」覆盖的列）
      //   加上子行各自的取值
      const exportedEntries = merged.filter((entry) => isExportedDetailRow(entry.rowArray));
      const outputCurrencyIndex = orderedTargetFields.indexOf('Currency');
      // 各源字段写进的目标列（底稿沿用的列与子行各自的列）；有不归到具体目标列的读取时不记目标列（不会因改选大账号被剔除）
      const targetFieldsBySource = new Map();
      if (currentRowUnverifiedCells) {
        const untargeted = new Set(currentRowUnverifiedCells.keys());
        const addTargets = (cells, targetIndex) => cells.forEach((_digitCount, sourceField) => {
          if (!targetFieldsBySource.has(sourceField)) targetFieldsBySource.set(sourceField, new Set());
          targetFieldsBySource.get(sourceField).add(orderedTargetFields[targetIndex]);
        });
        exportedEntries.forEach((entry) => {
          baseCellsByTarget.forEach((cells, targetIndex) => {
            if (targetIndex === unusedBalanceTargetIndex) return;
            if (targetIndex === outputCurrencyIndex && entry.currencyFromSplitRow) return;
            if (entry.isFeeBill && billSplitFeeFieldTargetIndexes.has(targetIndex)) return;
            mergeCellMap(cells, currentRowUnverifiedCells);
            addTargets(cells, targetIndex);
          });
          // 费用行覆盖的 ValueDate 规范化后为空：没有近似值写进明细，只读给这类列的来源不记（同一源列还写进其他列、
          //   或参与发生额时照常记——发生额的来源已按收入 / 支出列记在 cellsByTarget，release 审查）
          const blankFeeTargets = entry.isFeeBill
            ? new Set(feeValueDateTargetIndexes.filter((targetIndex) => normalizeCell(entry.rowArray[targetIndex]) === ''))
            : null;
          const droppedFields = new Set();
          if (blankFeeTargets && blankFeeTargets.size && entry.cellsByTarget instanceof Map) {
            const keptFields = new Set();
            entry.cellsByTarget.forEach((cells, targetIndex) => {
              if (!blankFeeTargets.has(targetIndex)) cells.forEach((_digitCount, sourceField) => keptFields.add(sourceField));
            });
            blankFeeTargets.forEach((targetIndex) => {
              const cells = entry.cellsByTarget.get(targetIndex);
              if (cells) cells.forEach((_digitCount, sourceField) => { if (!keptFields.has(sourceField)) droppedFields.add(sourceField); });
            });
          }
          if (entry.unverifiedCells instanceof Map) {
            entry.unverifiedCells.forEach((digitCount, sourceField) => {
              if (!droppedFields.has(sourceField) && !currentRowUnverifiedCells.has(sourceField)) currentRowUnverifiedCells.set(sourceField, digitCount);
            });
          }
          const attributed = new Set();
          if (entry.cellsByTarget instanceof Map) {
            entry.cellsByTarget.forEach((cells, targetIndex) => {
              if (blankFeeTargets && blankFeeTargets.has(targetIndex)) return;
              addTargets(cells, targetIndex);
              cells.forEach((_digitCount, sourceField) => attributed.add(sourceField));
            });
          }
          if (entry.unverifiedCells instanceof Map) {
            entry.unverifiedCells.forEach((_digitCount, sourceField) => {
              if (!attributed.has(sourceField) && !droppedFields.has(sourceField)) untargeted.add(sourceField);
            });
          }
        });
        untargeted.forEach((sourceField) => targetFieldsBySource.delete(sourceField));
      }
      recordUnverifiedLongNumbers(exportedEntries.length > 0, targetFieldsBySource);
      // 根据字段值过滤账单时主映射的按字段区分发生额只统计走主映射的行
      if (!compiledBillSplitRowFilter) {
        countAmountSplitHits();
      }
      // 「存在Pending账单」按拆分设置第一行的账户与币种认定同一笔（lead）。第一行没有金额、不输出时留一条占位行，免得归到剩下那一行的
      //   币种上；全部归零的，状态在判定规则里才留，用来与已有记录、同批另一份文件比对。占位行不进明细，处理计划用完即去掉。
      //   还有其他行输出时写 0：按表头分段认账号会裁掉段首、段尾收支都是空白的行
      if (pendingBillMark && (merged.length > 0 || pendingBillMark.matched.length > 0) && !merged.some(isBillSplitLead)) {
        rowMetas.push({ sourceRowNumber, pendingBill: { ...pendingBillMark, targets: pendingBillTargets.split, lead: true, placeholder: true } });
        mappedRows.push(buildPendingBillLeadRow(currencyRow, billSplitBaseRow, expanded, merged.length ? '0' : ''));
      }
      merged.forEach((entry) => {
        rowMetas.push({
          sourceRowNumber: entry.sourceRowNumber,
          ...sourceRowKeyMeta,
          ...(pendingBillMark ? { pendingBill: {
            ...pendingBillMark, targets: entry.isFeeBill ? pendingBillTargets.fee : pendingBillTargets.split, ...(isBillSplitLead(entry) ? { lead: true } : {})
          } } : {}),
          ...splitEntryAccountTextMeta(row, sourceRowNumber, billSplitBaseMapping, entry),
          ...(entry.negativeAmountConverted ? { negativeAmountConverted: true } : {})
        });
        mappedRows.push(entry.rowArray);
      });
      if (merged.length > 0) {
        matchedBillSplitCount += merged.length;
      }
    } else {
      recordFeatureValueMiss(hasCreditAmount || hasDebitAmount);
      // 映射前已读的（发生额、合计行判定读的账单日期）不归到具体目标列
      const targetFieldsBySource = new Map();
      if (currentRowUnverifiedCells) {
        baseCellsByTarget.forEach((cells, targetIndex) => {
          if (targetIndex === unusedBalanceTargetIndex) return;
          mergeCellMap(cells, currentRowUnverifiedCells);
          cells.forEach((_digitCount, sourceField) => {
            if (preMappedFields.has(sourceField)) return;
            if (!targetFieldsBySource.has(sourceField)) targetFieldsBySource.set(sourceField, new Set());
            targetFieldsBySource.get(sourceField).add(orderedTargetFields[targetIndex]);
          });
        });
      }
      recordUnverifiedLongNumbers(balanceStatement || isExportedDetailRow(mappedRow), targetFieldsBySource);
      countAmountSplitHits();
      mappedRows.push(mappedRow);
    }
  });
  currentRowUnverifiedCells = null;

  if (feeFormulaDivisionByZeroRowNumbers.length) {
    const shown = feeFormulaDivisionByZeroRowNumbers.slice(0, 20).join('、');
    const more = feeFormulaDivisionByZeroRowNumbers.length > 20
      ? ` 等 ${feeFormulaDivisionByZeroRowNumbers.length} 行`
      : ' 行';
    throw new FileValidationError(
      'BILL_SPLIT_FEE_FORMULA_DIVIDE_BY_ZERO',
      `费用账单发生额公式的除数为 0，请检查原始账单或公式：第 ${shown}${more}`
    );
  }

  // v3.2.28「发生额存在负数」（代码审查第 1 轮 P1）：无法确定收支方向的行整份读完后一次报错，列出源行号
  const throwNegativeAmountRowsError = (rowNumbers, code, message) => {
    const uniqueRowNumbers = Array.from(new Set(rowNumbers));
    if (!uniqueRowNumbers.length) return;
    const shown = uniqueRowNumbers.slice(0, 20).join('、');
    const more = uniqueRowNumbers.length > 20 ? ` 等 ${uniqueRowNumbers.length} 行` : ' 行';
    throw new FileValidationError(code, `${message}：第 ${shown}${more}`);
  };
  throwNegativeAmountRowsError(
    negativeAmountUnreadableRowNumbers,
    'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE',
    '「发生额存在负数」：负数发生额所在行的取值无法确认（如另一侧、逻辑取值先看的候补，或决定收支的条件列是 #N/A 等错误值、'
      + '没有计算结果的公式），'
      + '无法确定收支方向。请对照银行原始账单核对这些格，公式请重新计算并保存；确认确实没有金额的格，再改成空白或 0 后重新导入'
  );
  throwNegativeAmountRowsError(
    rowCurrencyMergeUnresolvedRowNumbers,
    'ROW_CURRENCY_MERGE_UNRESOLVED',
    `模板勾选了「币种取自账单内容」，拆分 / 合并账单同一合并组里有发生额的子行币种为空或不一致，无法确定净额的币种，未生成账单；`
      + '请核对原始账单的币种列或拆分合并设置'
  );
  throwNegativeAmountRowsError(
    accountMergeUnresolvedRowNumbers,
    'ROW_ACCOUNT_MERGE_UNRESOLVED',
    '拆分 / 合并账单同一合并组里有发生额的子行币种不一致，或对应不同的清结算账号，不能合并成一笔净额，未生成账单；'
      + '请核对原始账单的币种列、账户映射或拆分合并设置'
  );
  throwNegativeAmountRowsError(
    negativeAmountMergeConflictRowNumbers,
    'NEGATIVE_AMOUNT_MERGE_CONFLICT',
    '「发生额存在负数」：拆分 / 合并账单的子行有负数发生额，且 Credit Amount 与 Debit Amount 同时有值，无法确定收支方向，'
      + '请核对原始账单或拆分合并设置'
  );

  if (!keepInvalidBillDateRows) {
    assertNoInvalidBillDateRows({
      mappedRows,
      rowMetas,
      orderedTargetFields,
      invalidBillDateBySourceRow
    });
  }

  // v3.2.38「需要币种映射」⚠️ 资金口径：有发生额的行里没有配置、也不是币种代码的写法不照原样输出，整份不生成。须在按币种找账号
  //   之前核对：否则先报「没有维护大账号」，让人去【映射管理】补。余额账单与明细+余额账单的自动核对逐行提示，该行记为无法校验
  const collectsUnmappedRows = balanceStatement || collectCurrencyBigAccountUnmapped;
  const unconfiguredCurrencyRows = new Set();
  let unmappedCurrencyIssues = [];
  if (currencyValueLookup && !currencyDecidedByBigAccount) {
    const currencyIndex = orderedTargetFields.indexOf('Currency');
    const creditIndex = orderedTargetFields.indexOf('Credit Amount');
    const debitIndex = orderedTargetFields.indexOf('Debit Amount');
    const groups = createCurrencyRowGroups();
    unconfiguredMergeCurrencies.forEach(({ currency, rowNumber }) => groups.add(currency, rowNumber));
    mappedRows.slice(1).forEach((row, index) => {
      const currency = Array.isArray(row) && currencyIndex >= 0 ? normalizeCell(row[currencyIndex]) : '';
      if (!hasUnconfiguredCurrency(row, currency)) return;
      const keptInOutput = isRowKeptInOutput(row, creditIndex, debitIndex);
      // 「存在Pending账单」按币种认定是哪一笔，没有发生额的行也要认得出：命中判定规则的（取消后金额改成 0，不核对就与同批的另一个
      //   终态对不上），以及拆分第一行没有金额、还有其他行输出时的占位行（写 0）
      const pendingBill = rowMetas[index]?.pendingBill;
      const identifiesPendingBill = Boolean(pendingBill && (pendingBill.matched.length > 0 || (pendingBill.placeholder && row[creditIndex] === '0')));
      // 自动核对时只有余额的行也要标出：余额归不到币种
      if (!keptInOutput && !identifiesPendingBill && !collectsUnmappedRows) return;
      const rowNumber = (rowMetas[index] && rowMetas[index].sourceRowNumber) || index + 2;
      unconfiguredCurrencyRows.add(row);
      if (!collectsUnmappedRows) {
        groups.add(currency, rowNumber);
        return;
      }
      rowMetas[index] = { ...rowMetas[index], currencyValueUnmapped: true };
      if (keptInOutput) issues.push({ type: 'currency-value-unmapped', rowNumber, rawValue: maskRestoredLongIntegers(currency) });
    });
    unmappedCurrencyIssues = groups.toIssues({
      templateName: currencyValueMapping.templateName,
      inputFilePath,
      maskDiagnosticValue: maskRestoredLongIntegers,
      kind: CURRENCY_VALUE_ISSUE_KIND
    });
  }

  if (merchantIdUsesCurrencyMapping) {
    try {
      applyCurrencyBigAccountMapping({
        mappedRows,
        rowMetas,
        orderedTargetFields,
        mapping: currencyBigAccountMapping,
        inputFilePath,
        maskDiagnosticValue: maskRestoredLongIntegers,
        unconfiguredCurrencyRows,
        // v3.2.24 余额账单：币种没有维护大账号的行逐行提示（由余额校验记为无法校验），其余行照常；明细账单仍整批阻断
        ...(collectsUnmappedRows ? {
          onUnmappedRow: ({ rowNumber, currency }) => {
            issues.push({ type: 'currency-big-account-unmapped', rowNumber, rawValue: maskRestoredLongIntegers(currency) });
          }
        } : {})
      });
    } catch (error) {
      // 同一份文件里还有没有配置的写法时一次列全
      if (!unmappedCurrencyIssues.length || !isCurrencyBigAccountUnmappedError(error)) throw error;
      appendCurrencyBigAccountIssues(unmappedCurrencyIssues, error);
    }
  }
  if (unmappedCurrencyIssues.length) {
    throw buildCurrencyBigAccountUnmappedError(unmappedCurrencyIssues);
  }

  // v3.2.31 applyAccountMappingByCurrency：按各行币种换成清结算账号。该账户号没有维护这个币种、也没有币种留空的行时账号留空，
  //   明细记 rowMetas[].unmappedAccount 由生成前核对整批拦下（不按原账户号输出）；余额账单逐行提示、记为无法校验
  if (accountMappingByPlaceholder.size) {
    const merchantIdIndex = orderedTargetFields.indexOf('MerchantId');
    const currencyIndex = orderedTargetFields.indexOf('Currency');
    mappedRows.slice(1).forEach((mappedRow, index) => {
      const pending = Array.isArray(mappedRow) ? accountMappingByPlaceholder.get(mappedRow[merchantIdIndex]) : null;
      if (!pending) return;
      const currency = currencyIndex < 0 ? '' : normalizeCell(mappedRow[currencyIndex]);
      const clearingAccountId = resolvePlaceholderAccount(mappedRow, currency);
      mappedRow[merchantIdIndex] = clearingAccountId;
      if (clearingAccountId) return;
      rowMetas[index] = { ...rowMetas[index], unmappedAccount: { bankId: pending.bankId, currency } };
      if (collectsUnmappedRows && !unconfiguredCurrencyRows.has(mappedRow)) {
        issues.push({
          type: 'account-mapping-currency-unmapped',
          rowNumber: (rowMetas[index] && rowMetas[index].sourceRowNumber) || index + 2,
          rawValue: maskRestoredLongIntegers(currency)
        });
      }
    });
  }

  mappedRows.issues = issues;
  mappedRows.rowMetas = rowMetas;
  mappedRows.headerBreaks = headerBreaks;
  if (deferredMergeCurrencyChecks.size) {
    mappedRows.mergeCurrencyChecks = Array.from(deferredMergeCurrencyChecks.values()).flatMap((noted) => Array.from(noted.values()));
  }
  // release/v3.2.24（Codex 审查第 2 轮 P1 ⚠️ 资金口径）：余额账单的表头行（含分段重复的表头）在模板列范围内有逐格标记（读取时解码
  //   有误等）：表头按读错的文本匹配到了模板，可能是另一个渠道的模板（「REF_x4E2D_」读成「REF-」），由调用方整份拒绝。不可枚举
  if (balanceStatement) {
    const headerWidth = Array.isArray(sourceHeaders) ? sourceHeaders.length : 0;
    const headerUnverifiedRowNumbers = [sourceRowNumbers && sourceRowNumbers[0], ...headerBreaks]
      .filter((rowNumber) => Number.isInteger(rowNumber))
      .filter((rowNumber) => {
        const rowMarks = sourceCellMarks instanceof Map ? sourceCellMarks.get(rowNumber) : null;
        if (!(rowMarks instanceof Map)) return false;
        // 整行原文无法核对（文本型工作簿的 markRowUnknown），与数据行同一口径（release/v3.2.24 Codex 审查第 3 轮）
        const rowUnknown = rowMarks.get(-1);
        if (rowUnknown && typeof rowUnknown === 'object' && rowUnknown.unknownValue !== undefined) return true;
        for (let index = 0; index < headerWidth; index += 1) {
          const mark = rowMarks.get(sourceColumnOffset + index);
          if (!mark || typeof mark !== 'object') continue;
          // 读取错误类标记，或按原文取到的文本与模板列名不同；只有与列名一致的原文证据（如 csv 里的数字列名 2026）不算
          //   （Codex 审查第 3 轮 P2）。公式与数据格同一口径：读到了计算结果（与列名一致，模板才匹配上）的不算，
          //   没有计算结果（读成空白）的算（Codex 审查第 4 轮 P2）
          if (mark.unknownValue !== undefined || mark.excelError !== undefined) return true;
          if (mark.unknownFormula !== undefined && normalizeCell(sourceHeaders[index]) === '') return true;
          if (typeof mark.sourceText === 'string' && normalizeCell(mark.sourceText) !== normalizeCell(sourceHeaders[index])) return true;
        }
        return false;
      });
    // 命中的表头之前疑似表头、但有错误值或没有结果的公式的行：读取从后一段表头开始，前面的余额会被漏掉（Codex 审查第 5 轮 P1）
    const suspectHeaderRows = Array.isArray(sourceSuspectHeaderRowNumbers)
      ? sourceSuspectHeaderRowNumbers.filter((rowNumber) => Number.isInteger(rowNumber))
      : [];
    if (suspectHeaderRows.length) {
      headerUnverifiedRowNumbers.unshift(...suspectHeaderRows.filter((rowNumber) => !headerUnverifiedRowNumbers.includes(rowNumber)));
      headerUnverifiedRowNumbers.sort((left, right) => left - right);
    }
    Object.defineProperty(mappedRows, 'headerUnverifiedRowNumbers', { value: headerUnverifiedRowNumbers, enumerable: false });
    // 取值引用的列名在表头里不止一列（两列都叫「余额」）：按列名只取最左边一列，模板里选的可能是另一列（期初、期末余额），
    //   由调用方整份拒绝（release/v3.2.24 Codex 审查第 5 轮 P1 ⚠️ 资金口径）。按各分段表头的整行核对：模板表头范围以外的同名列
    //   （银行在原余额列前插入同名的期初余额列）同样算（第 6 轮）。列号为物理列（从 1 起）。不可枚举
    const fullHeaderRows = Array.isArray(sourceHeaderRows) && sourceHeaderRows.length ? sourceHeaderRows : [sourceHeaders];
    const fullHeaderOffset = Array.isArray(sourceHeaderRows) && sourceHeaderRows.length ? sourceHeaderColumnOffset : sourceColumnOffset;
    const duplicateHeaderColumns = [];
    const reportedDuplicates = new Set();
    const checkedNames = new Set();
    balanceStatementSourcePlans.forEach(({ plan }) => {
      balanceStatementPlanIndexes(plan).forEach((index) => {
        const name = normalizeCell(sourceHeaders[index]);
        if (!name || checkedNames.has(name)) return;
        checkedNames.add(name);
        fullHeaderRows.forEach((headerRow) => {
          const columns = [];
          (Array.isArray(headerRow) ? headerRow : []).forEach((header, headerIndex) => {
            if (normalizeCell(header) === name) columns.push(fullHeaderOffset + headerIndex + 1);
          });
          const reportKey = JSON.stringify([name, columns]);
          if (columns.length > 1 && !reportedDuplicates.has(reportKey)) {
            reportedDuplicates.add(reportKey);
            duplicateHeaderColumns.push({ name, columns });
          }
        });
      });
    });
    Object.defineProperty(mappedRows, 'duplicateHeaderColumns', { value: duplicateHeaderColumns, enumerable: false });
    // 与模板表头不完全相同、却含多个模板列名的行：另一段表头改了列名、调换了列序或换了起始列，按命中表头的列位置会取错列或
    //   漏读一段（Codex 审查第 6、7 轮 P1 ⚠️ 资金口径，判定见 readers.js headerLayoutRowNumbers）。不可枚举
    Object.defineProperty(mappedRows, 'headerLayoutRowNumbers', {
      value: Array.isArray(sourceHeaderLayoutRowNumbers) ? sourceHeaderLayoutRowNumbers.filter((rowNumber) => Number.isInteger(rowNumber)) : [],
      enumerable: false
    });
  }
  // v3.2.22：原表表头以下的非空行数（读取器在截取模板列宽、遇汇总行截断之前统计，见 readers.js rowsBelowHeader；
  //   之后的预处理过滤、拆分 / 合并、合计行处理也都不影响它）。映射后没有行时据此区分「原表只有表头」与
  //   「原表有内容、处理后没有输出」（后者沿用原有的过滤规则 / 拆分零输出等提示）。不可枚举，只读不导出
  Object.defineProperty(mappedRows, 'sourceDataRowCount', {
    value: Number.isInteger(rowsBelowHeader) ? rowsBelowHeader : (sourceRows.length > 0 ? sourceRows.length - 1 : 0),
    enumerable: false,
    writable: true,
    configurable: true
  });

  // v3.2.27：rawSourceTextField 所取的列名在实际文件某一段表头的整行里出现多次（列号为物理列，从 1 起）。不可枚举
  if (rawSourceTextField) {
    const rawIndex = sourceIndexByField.get(normalizeCell(mappingByField[rawSourceTextField]));
    const rawName = rawIndex === undefined ? '' : normalizeCell(sourceHeaders[rawIndex]);
    const rawHeaderRows = Array.isArray(sourceHeaderRows) && sourceHeaderRows.length ? sourceHeaderRows : [sourceHeaders];
    const rawHeaderOffset = Array.isArray(sourceHeaderRows) && sourceHeaderRows.length ? sourceHeaderColumnOffset : sourceColumnOffset;
    const duplicates = [];
    const seen = new Set();
    rawHeaderRows.forEach((headerRow) => {
      const columns = [];
      (Array.isArray(headerRow) ? headerRow : []).forEach((header, headerIndex) => {
        if (rawName && normalizeCell(header) === rawName) columns.push(rawHeaderOffset + headerIndex + 1);
      });
      const key = columns.join(',');
      if (columns.length > 1 && !seen.has(key)) {
        seen.add(key);
        duplicates.push({ name: rawName, columns });
      }
    });
    Object.defineProperty(mappedRows, 'rawSourceTextDuplicateColumns', { value: duplicates, enumerable: false });
    Object.defineProperty(mappedRows, 'rawSourceTextColumnMissing', { value: rawIndex === undefined, enumerable: false });
    // 另读一次（保留只有标记的行）得到的汇总行截断：汇总行之后只有错误值的行在上面的读取里按空行略过，这里才看得到
    Object.defineProperty(mappedRows, 'rawSourceTextSummaryBreak', {
      value: (rawSourceTextEvidence && rawSourceTextEvidence.summaryBreak) || null, enumerable: false
    });
    // 读不出、无法确认的数据行，按类别（不含单元格的值，供提示与报错文件分别说明）：
    //   cell：模板列范围内（rawSourceTextField 那一列除外，它逐格处理）有 Excel 错误值、没有计算结果的公式（读出来是空白，
    //     收入是 #N/A 的行被当成没有发生额），或文本型工作簿里按原文是公式的格；
    //   merged / encoding / accountDisplay / row：账号、币种与发生额、日期、决定计入的条件格实际查看的源单元格无法确认（见
    //     sourceCellReason），row 另含文本型工作簿整行的原文无法逐格核对（网页表格里的公式等）；conditionDisplay：决定收支的
    //     条件格按银行显示的文字与读到的值判断的结果不同。由调用方所在的 账号 + 币种 + 日期 整天按无法确认处理
    const unreadableReasonByRow = new Map();
    const flagUnreadable = (rowNumber, reason) => {
      if (!unreadableReasonByRow.has(rowNumber)) unreadableReasonByRow.set(rowNumber, reason);
    };
    const headerRowNumber = Number.isInteger(rowNumbers[0]) ? rowNumbers[0] : 0;
    const rowByNumber = new Map(rows.slice(1).map((row, index) => [rowNumbers[index + 1], row]));
    // 逐行实际查看的源单元格：plan 的每一项是单列 { index }，或逻辑取值的候补 { logic }。逻辑取值只看本行实际查看的候补
    //   （取到值即采用，其后的不再查看；release/v3.2.27 集成审查第 2 轮 P2）；特征值候补按本行筛出的特征值判断是否取到，与生成时
    //   同一口径（第 5 轮 P2）。不是读到的数据行（只有标记）时每个候补都看
    const someUsedCell = (plan, row, featureValuesOf, visit) => plan.some((entry) => {
      if (!entry.logic) return visit(entry.index);
      for (const candidate of entry.logic) {
        if (visit(candidate.index)) return true;
        if (!row) continue;
        const value = candidate.featureFilterId === undefined ? row[candidate.index] : featureValuesOf().get(candidate.featureFilterId);
        if (normalizeCell(value) !== '') return false;
      }
      return false;
    });
    // 账号、币种实际取用的源单元格（主映射、拆分不复用模块映射时的拆分映射、拆分行各自的币种列）无法确认时，两边相同也不能
    //   证明是同一账户，整行按读不出处理，与余额校验模式同一口径（release/v3.2.27 集成审查第 1–4 轮，P1 ⚠️ 资金口径）：
    //   - merged：在合并单元格里（值只在首格），或在没有缓存结果的数组公式区域里、工作表写法无法核对时读出来是空白——
    //     币种会落到账户映射的无币种兜底币种（第 4 轮 P1）；
    //   - encoding：有原文无法确认的标记（编码无法识别或无法确认、读取时解码有误等，按标记语义而不是某一条文案；第 4 轮 P1），
    //     或取到的值里有替换字符（含 ="…" 写法的文本常量，第 2 轮 P1）；已可靠解包的文本常量照常；
    //   - accountDisplay：账号是数值、数字格式改变显示（123 按 00000 显示为 00123）、带小数等无法确认账号原文（第 3 轮 P1）。
    //   核对不用的列（如附言）不连累整行
    const splitMapping = billSplitEnabled && !billSplitReuseModuleMapping ? (billSplitMappingByField || {}) : null;
    const identityPlans = [
      { plan: balanceStatementSourcePlan(mappingByField && mappingByField.MerchantId), account: true },
      { plan: balanceStatementSourcePlan(splitMapping && splitMapping.MerchantId), account: true },
      { plan: balanceStatementSourcePlan(mappingByField && mappingByField.Currency), account: false },
      { plan: balanceStatementSourcePlan(splitMapping && splitMapping.Currency), account: false },
      ...billSplitRows.map((splitRow) => {
        const index = sourceIndexByField.get(normalizeCell(splitRow.currencySourceField));
        return { plan: Number.isInteger(index) ? [{ index }] : [], account: false };
      })
    ];
    const unverifiedSourceMark = (mark) => Boolean(mark) && typeof mark === 'object' && mark.unknownValue !== undefined
      && !(mark.unknownValue === '公式' && mark.excelTextConstant);
    const evidenceMergedAnchorOf = createRangeAnchorLookup(
      rawSourceTextEvidence && Array.isArray(rawSourceTextEvidence.mergedRanges) ? rawSourceTextEvidence.mergedRanges : [], true
    );
    const evidenceArrayAnchorOf = createRangeAnchorLookup(
      rawSourceTextEvidence && Array.isArray(rawSourceTextEvidence.arrayResultRanges) ? rawSourceTextEvidence.arrayResultRanges : [], true
    );
    const evidencePresenceUnverified = Boolean(rawSourceTextEvidence && rawSourceTextEvidence.cellPresenceUnverified === true);
    // 原文无法确认的标记按原因归类：编码、解码、字符引用、_xHHHH_ 转义记 encoding；单元格内换行被改写、原文读不到等不是
    //   文字编码问题，记 row（单元格的原文无法逐格核对，release/v3.2.27 集成审查第 6 轮 P2）；按原文是公式的记 cell
    const unverifiedReasonCategory = (reason) => (/编码|解码|字符引用|转义/.test(String(reason)) ? 'encoding' : 'row');
    // 实际查看的一格能否确认（kind：account、currency 为账号、币种，value 为发生额、日期与决定计入的条件格）：
    //   - merged：在合并单元格里（非首格，值只在首格），或在没有缓存结果的数组公式区域里读成空白；账号、币种另把工作表写法
    //     无法核对时读成空白的算进来（发生额为空是常态，不按这条判断；第 4 轮 P1，发生额、条件格第 6 轮 P1）；
    //   - cell：Excel 错误值、没有计算结果的公式读成空白（余额校验那一列也用作发生额、条件时同样判断，第 6 轮 P1）；
    //   - encoding / row：有原文无法确认的标记（已可靠解包的文本常量除外），或取到的值里有替换字符；
    //   - accountDisplay：账号是数值、按数字格式显示的账号与数值不同等（第 3 轮 P1）
    const sourceCellReason = (rowNumber, row, rowMarks, index, kind) => {
      const column = sourceColumnOffset + index;
      const mark = rowMarks instanceof Map ? rowMarks.get(column) : null;
      const hasMark = Boolean(mark) && typeof mark === 'object';
      const value = row ? row[index] : undefined;
      const blank = normalizeCell(value) === '';
      // 合并、数组公式、工作表写法只对读到的数据行判断（只有标记、按空行略过的行不是交易）
      if (row && (evidenceMergedAnchorOf(rowNumber, column) || (blank && evidenceArrayAnchorOf(rowNumber, column))
        || (kind !== 'value' && blank && evidencePresenceUnverified && !hasMark))) {
        return 'merged';
      }
      if (hasMark && (mark.excelError !== undefined || (blank && mark.unknownFormula !== undefined))) return 'cell';
      if (unverifiedSourceMark(mark)) return mark.unknownValue === '公式' ? 'cell' : unverifiedReasonCategory(mark.unknownValue);
      if (typeof value === 'string' && value.includes('\uFFFD')) return 'encoding';
      if (kind === 'account' && numericAccountUnverifiedReason(mark, value)) return 'accountDisplay';
      return '';
    };
    // 发生额、日期实际查看的源单元格（发生额按生成时实际参与计算的映射与字段，日期按主映射与拆分映射，逻辑取值按取值顺序），
    //   以及决定这一行是否计入、计入哪一方的条件格（按字段区分发生额的条件、拆分的「根据字段值过滤账单」字段）：有原文无法确认的
    //   标记（_x0031_0 读成 10；没有 BOM 的 Débit 解码有损，规则不命中，这笔支出被当成没有），或取到的值里有替换字符（="10,50 £"
    //   解包后的文本常量清洗成 1050），读到的数可能不是银行写的数，整行按读不出处理（第 4 轮 P3，第 5 轮 P1 ⚠️ 资金口径）；
    //   余额列逐格处理，不在其中
    const planOfField = (field) => {
      const index = sourceIndexByField.get(normalizeCell(field));
      return Number.isInteger(index) ? [{ index }] : [];
    };
    const valuePlans = amountValueSources
      .map((source) => (source.mapping !== undefined ? balanceStatementSourcePlan(source.mapping) : planOfField(source.field)))
      .concat([mappingByField && mappingByField.BillDate, splitMapping && splitMapping.BillDate]
        .map((mappingValue) => balanceStatementSourcePlan(mappingValue)))
      .filter((plan) => plan.length > 0);
    // 决定收支的条件格按银行显示的文字再判断一次（release/v3.2.27 集成审查第 6 轮 P1 ⚠️ 资金口径）：交易类型 01 在 xlsx 里是
    //   按 00 显示的数值 1、网页表格里的文本 01 推断成数值 1，读到的值与显示的文字判断规则是否命中（或拆分的过滤是否命中）的
    //   结果不同时，无法确认这一行计入收入还是支出；数值所在行列或条件格式的数字格式可能改变显示时同样无法确认。
    //   显示的文字：xlsx 取按数字格式显示的文本（常规格式不记），文本型工作簿取推断前的单元格原文（xlsx 的 sourceText 是查重
    //   用的格式摘要，不是显示文字）。普通制单仍按读到的值取值，不改
    const conditionChecks = amountValueSources
      .filter((source) => typeof source.matches === 'function')
      .map((source) => ({ index: planOfField(source.field).map((entry) => entry.index)[0], matches: source.matches }))
      .filter((check) => Number.isInteger(check.index));
    const rowFilterIndexes = Array.from(new Set(amountValueSources
      .filter((source) => source.rowFilter)
      .map((source) => planOfField(source.field).map((entry) => entry.index)[0])
      .filter((index) => Number.isInteger(index))));
    const displayTextsOf = (mark, value) => {
      if (!mark || typeof mark !== 'object') return [];
      if (textInferredValues) return typeof mark.sourceText === 'string' ? [mark.sourceText] : [];
      if (mark.inheritedNumberFormat === true || mark.conditionalNumberFormat === true) return null;
      return typeof mark.numberFormatText === 'string' && mark.numberFormatText !== String(value) ? [mark.numberFormatText] : [];
    };
    const conditionDisplayDiffers = (row, rowMarks) => {
      const markAt = (index) => (rowMarks instanceof Map ? rowMarks.get(sourceColumnOffset + index) : null);
      const ruleDiffers = conditionChecks.some(({ index, matches }) => {
        const texts = displayTextsOf(markAt(index), row[index]);
        return texts === null || texts.some((text) => matches(text) !== matches(row[index]));
      });
      if (ruleDiffers || !rowFilterIndexes.length || !compiledBillSplitRowFilter) return ruleDiffers;
      const displayRow = row.slice();
      for (const index of rowFilterIndexes) {
        const texts = displayTextsOf(markAt(index), row[index]);
        if (texts === null) return true;
        if (texts.length) displayRow[index] = texts[0];
      }
      return matchesBillSplitRowFilter(displayRow, compiledBillSplitRowFilter) !== matchesBillSplitRowFilter(row, compiledBillSplitRowFilter);
    };
    const marksByRow = rawSourceTextMarks instanceof Map ? rawSourceTextMarks : new Map();
    new Set([...marksByRow.keys(), ...rowByNumber.keys()]).forEach((rowNumber) => {
      if (!Number.isInteger(rowNumber) || rowNumber <= headerRowNumber) return;
      const rowMarks = marksByRow.get(rowNumber);
      const row = rowByNumber.get(rowNumber);
      let featureValues = null;
      const featureValuesOf = () => featureValues || (featureValues = extractRowFeatureValues(row));
      // 文本型工作簿整行的原文无法核对（读取层 markRowUnknown）：逐格标记缺失，账号、发生额都无法确认，与余额校验模式同一口径。
      //   按读取层给出的原因归类：网页表格里的公式、行原文无法逐格核对等不是文字编码问题，另列一类（第 5 轮 P2）
      const rowUnknown = row && textInferredValues && rowMarks instanceof Map ? rowMarks.get(-1) : null;
      if (rowUnknown && typeof rowUnknown === 'object' && rowUnknown.unknownValue !== undefined) {
        flagUnreadable(rowNumber, unverifiedReasonCategory(rowUnknown.unknownValue));
        return;
      }
      let identityReason = '';
      identityPlans.some(({ plan, account }) => someUsedCell(plan, row, featureValuesOf, (index) => {
        identityReason = sourceCellReason(rowNumber, row, rowMarks, index, account ? 'account' : 'currency');
        return identityReason !== '';
      }));
      if (identityReason) {
        flagUnreadable(rowNumber, identityReason);
        return;
      }
      if (rowMarks instanceof Map) {
        for (const [column, mark] of rowMarks) {
          const index = column - sourceColumnOffset;
          // rawSourceTextField 那一列在读到的行里逐格处理；整行因只有标记被当成空行略过时没有处理过，这里一并算
          if (!mark || typeof mark !== 'object' || index < 0 || index >= sourceHeaders.length || (index === rawIndex && row)) continue;
          const blank = !row || normalizeCell(row[index]) === '';
          // 文本型工作簿里按原文标记为公式、又不是已解包的文本常量（=1+2）：值无法确认
          const textFormula = Boolean(textInferredValues) && mark.unknownValue === '公式' && !mark.excelTextConstant;
          if (mark.excelError !== undefined || (blank && mark.unknownFormula !== undefined) || textFormula) {
            flagUnreadable(rowNumber, 'cell');
            return;
          }
        }
      }
      // 余额校验那一列也用作发生额、日期或条件时同样判断（只作余额时不在 valuePlans 里，逐格处理；第 6 轮 P1）
      let valueReason = '';
      valuePlans.some((plan) => someUsedCell(plan, row, featureValuesOf, (index) => {
        valueReason = sourceCellReason(rowNumber, row, rowMarks, index, 'value');
        return valueReason !== '';
      }));
      if (valueReason) {
        flagUnreadable(rowNumber, valueReason);
        return;
      }
      if (row && conditionDisplayDiffers(row, rowMarks)) flagUnreadable(rowNumber, 'conditionDisplay');
    });
    const unreadableRowNumbers = [...unreadableReasonByRow.keys()].sort((left, right) => left - right);
    Object.defineProperty(mappedRows, 'rawSourceTextUnreadableRowNumbers', { value: unreadableRowNumbers, enumerable: false });
    // 同一批行号按类别分组（{ cell, encoding, accountDisplay, merged, row, conditionDisplay }，各自升序），调用方据此分别说明
    //   原因与处置；不含单元格的值
    const unreadableRowReasons = { cell: [], encoding: [], accountDisplay: [], merged: [], row: [], conditionDisplay: [] };
    unreadableRowNumbers.forEach((rowNumber) => unreadableRowReasons[unreadableReasonByRow.get(rowNumber)].push(rowNumber));
    Object.defineProperty(mappedRows, 'rawSourceTextUnreadableRowReasons', { value: unreadableRowReasons, enumerable: false });
    // 跨 Sheet 回填未能回填而跳过的全部行号（带不带发生额都算；原因见本次导入的回填提示）
    Object.defineProperty(mappedRows, 'rawSourceTextBackfillSkippedRowNumbers', {
      value: crossSheetBackfill.enabled
        ? crossSheetBackfill.skippedRows.map(({ rowNumber }) => rowNumber).filter((rowNumber) => Number.isInteger(rowNumber))
        : [],
      enumerable: false
    });
    // 表头以外像表头的行（后一段表头增删、调换了列或换了起始列；首段表头读不出）：按命中表头的列位置会取错列或漏读一段
    const layoutRowNumbers = (value) => (Array.isArray(value) ? value.filter((rowNumber) => Number.isInteger(rowNumber)) : []);
    Object.defineProperty(mappedRows, 'rawSourceTextHeaderLayoutRowNumbers', {
      value: Array.from(new Set([
        ...layoutRowNumbers(rawSourceTextEvidence && rawSourceTextEvidence.headerLayoutRowNumbers),
        ...layoutRowNumbers(rawSourceTextEvidence && rawSourceTextEvidence.suspectHeaderRowNumbers)
      ])).sort((left, right) => left - right),
      enumerable: false
    });
  }

  if (pendingBillClassifier) {
    mappedRows.pendingBill = {
      headers: sourceHeaders.map((header) => normalizeCell(header)),
      templateId: Number(pendingBillConfig.templateId || 0)
    };
  }

  Object.defineProperty(mappedRows, 'summaryBreak', {
    value: sourceSummaryBreak || null, enumerable: false, writable: true, configurable: true
  });
  if (sourceRangeExpansion) Object.defineProperty(mappedRows, 'rangeExpansion', { value: sourceRangeExpansion, enumerable: false });
  // v3.2.24 余额校验：工作表有效范围之后只有无缓存公式的行号（读不到），主进程据此整份拒绝
  Object.defineProperty(mappedRows, 'beyondRangeRowNumbers', {
    value: Array.isArray(sourceBeyondRangeRowNumbers) ? sourceBeyondRangeRowNumbers.slice() : [], enumerable: false, writable: true, configurable: true
  });
  // v3.2.24 余额校验：xlsx 工作表写法无法核对（读取库可能漏读整格、整行，或把扩展元素读成值），主进程据此整份拒绝
  Object.defineProperty(mappedRows, 'cellPresenceUnverified', {
    value: balanceStatement && sourceCellPresenceUnverified === true, enumerable: false, writable: true, configurable: true
  });

  const sourceRowCount = rows.length > 0 ? rows.length - 1 : 0;

  if (amountSplitEnabled) {
    // v3.2.19：根据字段值过滤账单时只统计走主映射的行
    mappedRows.amountSplitMatchStats = {
      enabled: true,
      totalRows: sourceRowCount - billSplitPathRowCount,
      hitCredit: matchedCreditCount,
      hitDebit: matchedDebitCount
    };
  }

  if (billSplitEnabled) {
    // v3.2.19：根据字段值过滤账单时只统计命中过滤规则（走拆分）的行；没有命中行时不提示拆分无输出
    mappedRows.billSplitMatchStats = {
      enabled: true,
      totalRows: billSplitPathRowCount,
      outputRows: matchedBillSplitCount
    };
  }

  if (preprocessed.enabled) {
    // 被过滤的行未进入主循环，日期取特征值时按该行单独计算，不能沿用主循环最后一行的特征值。
    // v3.2.19：原始账单预处理——读到的数据行数与保留（命中过滤规则）的行数，过滤后没有账单行时提示检查规则。
    //   droppedTransactionRowNumbers：被过滤掉、但账单日期可识别（即本会作为交易行）的源行号。多账户分段文件识别
    //   下一段表头前的账号时，以上一段最后一笔交易为界（main.js finalizeBigAccountRecognitionBasis），被过滤的交易行
    //   仍算作上一段的交易，避免其中的账号被当成下一段的账号。
    const billDateMappings = [mappingByField && mappingByField.BillDate]
      .concat(billSplitEnabled && !billSplitReuseModuleMapping ? [billSplitMappingByField.BillDate] : []);
    mappedRows.preprocessRowFilterStats = {
      enabled: true,
      totalRows: preprocessed.totalRows,
      keptRows: preprocessed.keptRows,
      droppedTransactionRowNumbers: preprocessed.droppedRows
        // v3.2.21：BillDate 逻辑取值的特征值候补把合计标签筛成空、回落到有效日期的行，这里仍算作上一段的交易行（不套用
        //   保留行的合计判定，保持 v3.2.19 口径）：它充当桥接候选的界线。直接识别不受该界线裁剪，合计行上的账号仍可能
        //   被认作下一段的账号——与既有合计行同一问题，见 knowledge/backlog.md B122。
        .filter(({ row }) => {
          const featureValues = extractRowFeatureValues(row);
          return billDateMappings.some((mappingValue) => Boolean(
            normalizeDateExportValue(
              resolveDateRawValueByMapping(mappingValue, row, featureValues),
              { dateParseOrder, excelDateSystem }
            ).value
          ));
        })
        .map(({ rowNumber }) => rowNumber)
    };
    // v3.2.21：被过滤掉、带发生额的行（按该行实际走的映射求发生额，不看账单日期）。多账户分段的直接匹配窗口以这些行为界：
    //   被过滤的说明行（如带账期日期和下一段账号、收支为空的行）不截断窗口，仍可作为下一段账号的候选；日期为空但带发生额的
    //   被过滤行仍属于上一段，其中的账号不当成下一段账号（桥接识别沿用上面按账单日期的界线）
    mappedRows.preprocessRowFilterStats.droppedAmountRowNumbers = preprocessed.droppedRows
      .filter(({ row }) => rowHasMappedAmount(row))
      .map(({ rowNumber }) => rowNumber);
  }

  if (sourceVariableHeaderSegments) {
    Object.defineProperty(mappedRows, 'variableHeaderSegments', { value: sourceVariableHeaderSegments, enumerable: false });
  }

  // 源文件的内容指纹，在同一读取守卫内计算：导入确认后文件有变化时与读取一样拒绝
  const readSourceFingerprint = () => {
    const readGuard = readOptions && readOptions.readGuard;
    const token = readGuard && typeof readGuard.beforeRead === 'function' ? readGuard.beforeRead(inputFilePath) : undefined;
    const fingerprint = computeFileFingerprint(inputFilePath);
    if (readGuard && typeof readGuard.afterRead === 'function') readGuard.afterRead(token, inputFilePath);
    return fingerprint;
  };

  if (crossSheetBackfill.enabled) {
    // v3.2.21：跨 Sheet 回填统计（导入提示）与补丁（导出明细时写出回填后的原始账单，见 cross-sheet-backfill-writer.js）
    // skippedTransactionRowNumbers：因未能回填而跳过、但带发生额（即本会作为交易行）的源行号。多账户分段文件识别下一段
    //   表头前的账号时，与「过滤账单」过滤掉的交易行一样仍算作上一段的交易（main.js finalizeBigAccountRecognitionBasis），
    //   避免其中的账号被当成下一段的账号；不带发生额的行（如分段之间的账号说明行）不计入。
    const rowHasAmount = crossSheetBackfillContext && typeof crossSheetBackfillContext.rowHasAmount === 'function'
      ? crossSheetBackfillContext.rowHasAmount
      : () => false;
    mappedRows.crossSheetBackfillStats = {
      ...crossSheetBackfill.stats,
      sourceSheetName: crossSheetBackfill.sourceSheetName || '',
      skippedTransactionRowNumbers: crossSheetBackfill.skippedRows
        .filter(({ row }) => rowHasAmount(row))
        .map(({ rowNumber }) => rowNumber)
    };
    mappedRows.crossSheetBackfillPatches = crossSheetBackfill.patches;
    if (crossSheetBackfill.patches.length) {
      // 写出回填后的原始账单所需：主表名、物理列偏移、模板日期顺序，以及源文件指纹（导出前重算，不一致时不写出）。
      const fingerprint = readSourceFingerprint();
      mappedRows.crossSheetBackfillSource = {
        mainSheetName: (Array.isArray(workbookSheetNames) ? workbookSheetNames : listSheetNames(inputFilePath))[0] || '',
        columnOffset: sourceColumnOffset,
        dateParseOrder,
        size: fingerprint.size,
        sha256: fingerprint.sha256
      };
    }
  }

  if (trackSourceFile) {
    const { identityColumns, stateColumns } = pendingBillClassifier || { identityColumns: [], stateColumns: [] };
    // 按来源表填上了流水号等单元格的行；回填时跳过的行仍是原内容
    const backfilledRows = new Map(crossSheetBackfill.enabled
      ? crossSheetBackfill.rowNumbers.map((rowNumber, index) => [rowNumber, crossSheetBackfill.rows[index]])
      : []);
    mappedRows.sourceFiles = [{
      name: path.basename(String(inputFilePath || '')),
      sha256: readSourceFingerprint().sha256,
      rowDigests: digestMappedSourceRows({
        mappedRows,
        rows,
        rowNumbers,
        sourceRows: sourceRows.map((cells, index) => backfilledRows.get(sourceRowNumbers[index]) || cells),
        sourceRowNumbers,
        headerBreaks,
        outsideCells: sourceOutsideCells,
        // .csv 读到的已是原文
        textRows: textInferredValues && path.extname(inputFilePath).toLowerCase() !== '.csv'
          ? readTextWorkbookRows(inputFilePath, { ...readOptions })
          : null,
        byteRows: sourceUndecodableTextRows.length ? readCsvByteRows(inputFilePath, { ...readOptions }) : null,
        columnOffset: sourceColumnOffset,
        keepColumns: new Set(sourceHeaders.map((header, index) => (amountSourceFields.has(normalizeCell(header)) ? index : -1)).concat(identityColumns)),
        stateColumns
      })
    }];
  }

  return mappedRows;
}

// v3.2.19：原始账单预处理「过滤账单」。rows[0] 为表头；rowNumbers 与 rows 平行（缺失时按 下标 + 1 回落，同主循环口径）。
// 没有规则时原样返回。
function formatIsoDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function applyPreprocessRowFilter(sourceRows, sourceRowNumbers, rules, sourceIndexByField) {
  const totalRows = sourceRows.length > 0 ? sourceRows.length - 1 : 0;
  if (!Array.isArray(rules) || rules.length === 0) {
    return { enabled: false, rows: sourceRows, rowNumbers: sourceRowNumbers, totalRows, keptRows: totalRows, droppedRows: [] };
  }
  const compiled = compileRowFilterRules(rules, sourceIndexByField, {
    missingMessage: PREPROCESS_ROW_FILTER_MISSING_MESSAGE
  });
  if (!sourceRows.length) {
    return { enabled: true, rows: sourceRows, rowNumbers: sourceRowNumbers, totalRows: 0, keptRows: 0, droppedRows: [] };
  }
  const rows = [sourceRows[0]];
  const rowNumbers = [sourceRowNumbers[0]];
  const droppedRows = [];
  for (let index = 1; index < sourceRows.length; index += 1) {
    const rowNumber = sourceRowNumbers[index] || index + 1;
    if (matchesRowFilterRules(sourceRows[index], compiled)) {
      rows.push(sourceRows[index]);
      rowNumbers.push(rowNumber);
    } else {
      droppedRows.push({ row: sourceRows[index], rowNumber });
    }
  }
  return { enabled: true, rows, rowNumbers, totalRows, keptRows: rows.length - 1, droppedRows };
}

function buildDetailExportRows(rows) {
  const sourceHeaderRow = Array.isArray(rows[0]) ? rows[0].slice() : [];
  const fieldIndexMap = new Map();
  const rowMetas = Array.isArray(rows.rowMetas) ? rows.rowMetas : [];
  const balanceIndex = sourceHeaderRow.findIndex((fieldName) => normalizeCell(fieldName) === 'Balance');
  const headerRow = balanceIndex < 0
    ? sourceHeaderRow.slice()
    : sourceHeaderRow.filter((_fieldName, index) => index !== balanceIndex);
  const exportRows = [headerRow];
  const sourceRows = [sourceHeaderRow.slice()];
  const skippedRows = [];
  const simultaneousRows = [];
  const sourceRowMetas = [];

  sourceHeaderRow.forEach((fieldName, index) => {
    const normalizedField = normalizeCell(fieldName);

    if (normalizedField && !fieldIndexMap.has(normalizedField)) {
      fieldIndexMap.set(normalizedField, index);
    }
  });

  const creditAmountIndex = fieldIndexMap.get('Credit Amount');
  const debitAmountIndex = fieldIndexMap.get('Debit Amount');

  rows.slice(1).forEach((row, index) => {
    const sourceRow = Array.isArray(row) ? row.slice() : [];
    const exportRow = sourceRow.slice();
    const creditAmountValue = creditAmountIndex === undefined ? '' : sourceRow[creditAmountIndex];
    const debitAmountValue = debitAmountIndex === undefined ? '' : sourceRow[debitAmountIndex];
    const isCreditAmountZeroOrBlank = isZeroOrBlankAmount(creditAmountValue);
    const isDebitAmountZeroOrBlank = isZeroOrBlankAmount(debitAmountValue);

    if (
      creditAmountIndex !== undefined &&
      debitAmountIndex !== undefined &&
      !isCreditAmountZeroOrBlank &&
      !isDebitAmountZeroOrBlank
    ) {
      simultaneousRows.push({
        sourceRowNumber: rowMetas[index]?.sourceRowNumber || index + 2,
        creditAmount: normalizeCell(creditAmountValue),
        debitAmount: normalizeCell(debitAmountValue)
      });
      return;
    }

    if (
      creditAmountIndex !== undefined &&
      debitAmountIndex !== undefined &&
      isCreditAmountZeroOrBlank &&
      isDebitAmountZeroOrBlank
    ) {
      skippedRows.push({
        sourceRowNumber: rowMetas[index]?.sourceRowNumber || index + 2,
        creditAmount: normalizeCell(creditAmountValue),
        debitAmount: normalizeCell(debitAmountValue)
      });
      return;
    }

    sourceRows.push(sourceRow);
    sourceRowMetas.push(rowMetas[index] || null);

    if (balanceIndex >= 0) {
      exportRow.splice(balanceIndex, 1);
    }

    exportRows.push(exportRow);
  });

  sourceRows.rowMetas = sourceRowMetas;
  exportRows.skippedRows = skippedRows;
  exportRows.simultaneousRows = simultaneousRows;
  exportRows.sourceRows = sourceRows;
  return exportRows;
}

// 是否至少有一行会写入明细：与 buildDetailExportRows 同一判定（收、支两列都在时恰有一个不为空或 0），找到第一行即返回，
//   不复制行（v3.2.21 跨 Sheet 回填按此决定是否导出回填后的原始账单）。
//   includeBothAmounts：收、支同时有值的行（生成明细时按「同时有值」报错）也算——判定交易是否全部被回填跳过时用，这类行
//   留给生成阶段报出原有的校验错误与行号，不当成「没有交易」
function hasDetailExportRow(rows, { includeBothAmounts = false } = {}) {
  if (!Array.isArray(rows) || rows.length < 2) return false;
  const header = Array.isArray(rows[0]) ? rows[0].map((fieldName) => normalizeCell(fieldName)) : [];
  const creditIndex = header.indexOf('Credit Amount');
  const debitIndex = header.indexOf('Debit Amount');
  const columns = { hasCredit: creditIndex >= 0, hasDebit: debitIndex >= 0 };
  for (let index = 1; index < rows.length; index += 1) {
    const row = Array.isArray(rows[index]) ? rows[index] : [];
    if (isDetailExportAmountRow(row[creditIndex], row[debitIndex], columns)) return true;
    if (includeBothAmounts && !isZeroOrBlankAmount(row[creditIndex]) && !isZeroOrBlankAmount(row[debitIndex])) return true;
  }
  return false;
}

function writeWorkbookRows({ rows, outputFilePath, sheetName = 'COMMON' }) {
  return writeWorkbookRowsInternal(
    { rows, outputFilePath, sheetName },
    { inferDateCellFormat, parseDateValue, parseNumericValue, toExcelSerial }
  );
}

function writeBalanceWorkbook({
  templateFilePath,
  records,
  templateFields = [],
  outputFilePath,
  reportTemplateReadFailure = false
}) {
  return writeBalanceWorkbookInternal(
    { templateFilePath, records, templateFields, outputFilePath, reportTemplateReadFailure },
    { inferDateCellFormat, parseDateValue, parseNumericValue, toExcelSerial }
  );
}

function transformFileToWorkbook({
  inputFilePath,
  mappingByField,
  merchantSourceFields = [],
  accountMappingByBankId = {},
  outputFilePath
}) {
  const orderedTargetFields = [];

  Object.entries(mappingByField).forEach(([sourceField, targetField]) => {
    if (!targetField) {
      return;
    }

    orderedTargetFields.push(targetField);
  });

  const normalizedMappingByField = Object.entries(mappingByField).reduce((accumulator, [sourceField, targetField]) => {
    if (!targetField) {
      return accumulator;
    }

    accumulator[targetField] = sourceField;
    return accumulator;
  }, {});

  if (!orderedTargetFields.includes('MerchantId') && merchantSourceFields.length) {
    orderedTargetFields.push('MerchantId');
  }

  const rows = buildMappedRows({
    inputFilePath,
    orderedTargetFields,
    mappingByField: normalizedMappingByField,
    accountMappingByBankId
  });

  return writeWorkbookRows({
    rows,
    outputFilePath
  });
}

module.exports = {
  appendCurrencyBigAccountIssues,
  assertMergeCurrencyWithBigAccount,
  CURRENCY_VALUE_MAPPING_LABEL,
  normalizeCurrencyValueMappingConfig,
  validateCurrencyValueMappingConfig,
  isWorksheetWritableText,
  calculateEndingBalanceFromAmounts,
  buildCurrencyBigAccountUnmappedError,
  buildExpectedHeaderCandidates,
  buildMappedRows,
  buildDetailExportRows,
  hasDetailExportRow,
  compileRegexLiteral,
  FEATURE_FILTER_FIELD_TOKEN_PREFIX,
  FileValidationError,
  FIXED_FIELD_VALUE_PREFIX,
  MERCHANT_ID_CURRENCY_ONLY_MARKER,
  verifyStatementEndingBalance,
  isCurrencyBigAccountUnmappedError,
  isRegexLiteral,
  mapEachCollectingCurrencyBigAccountIssues,
  matchAmountSplitConditionValue,
  SUPPORTED_EXTENSIONS,
  ensureSupportedFile,
  extractEnumValuesFromImportedFile,
  extractHeaders,
  FEE_FORMULA_OPERATOR_LABELS,
  loadCurrencyMappings,
  loadEnumValues,
  RAW_SOURCE_TEXT_UNVERIFIED,
  normalizeCell,
  normalizeFeeAmountFormula,
  validateFeeAmountFormula,
  normalizeFeeFieldMappings,
  validateFeeFieldMappings,
  isFeeFieldMappingTemplateFieldExcluded,
  ROW_FILTER_OPERATORS,
  collectBillSplitRowFilterFields,
  normalizeBillSplitRowFilterRules,
  validateBillSplitRowFilterRules,
  PREPROCESS_ROW_FILTER_MISSING_MESSAGE,
  normalizeRowFilterRules,
  validateRowFilterRules,
  // v3.2.21：原始账单预处理「跨 Sheet 回填」
  collectCrossSheetBackfillMainFields,
  hasCrossSheetBackfillSettings,
  normalizeCrossSheetBackfillRule,
  validateCrossSheetBackfillRule,
  allocateCrossSheetBackfillOutputPaths,
  computeBufferFingerprint,
  computeFileFingerprint,
  readFingerprintedFile,
  writeCrossSheetBackfillWorkbook,
  normalizeDateExportValue,
  describeDuplicateKeeperReplacementConflicts,
  dropDuplicateSourceRows,
  findDuplicateKeeperReplacementConflicts,
  scanDuplicateSourceRows,
  dropSingleDateRows,
  hasPendingBill,
  PENDING_BILL_LABEL,
  PENDING_BILL_RULE_GROUPS,
  collectPendingBillFeatureIds,
  collectPendingBillSourceFields,
  normalizePendingBillConfig,
  validatePendingBillConfig,
  VARIABLE_HEADER_LABEL,
  alignVariableHeadersToTemplate,
  buildExpectedSourceHeaders,
  matchesExpectedHeadersAt,
  normalizeVariableHeaderConfig,
  pickMostPreciseTemplates,
  reconcileVariableHeaderConfig,
  validateVariableHeaderConfig,
  hasSingleDateFilter,
  scanSingleDateRows,
  buildFeatureFilterToken,
  buildLogicValueToken,
  getFeatureFilterRef,
  normalizeFeatureFilterList,
  normalizeFeatureFilterRule,
  normalizeLogicValueFields,
  LOGIC_VALUE_MIN_FIELDS,
  LEGACY_FEATURE_FILTER_ID,
  buildLogicValueFeatureCandidate,
  parseFeatureFilterToken,
  parseLogicValueFeatureFilterRef,
  parseLogicValueToken,
  resolveUsedFeatureFilters,
  upgradeLegacyFeatureFilter,
  parseDateValue,
  parseNumericValue,
  readRows,
  readRowsWithMetadata,
  classifyBalanceStatementSource,
  roundAmountHighPrecision,
  sumAmounts,
  transformFileToWorkbook,
  assertBalanceRecordsWritable,
  prepareWorkbookTextForWrite,
  worksheetCellTextLength,
  writeBalanceWorkbook,
  writeWorkbookRows
};
