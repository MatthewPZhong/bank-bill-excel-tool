'use strict';

const { normalizeDateExportValue } = require('../file-service/normalizers');
const {
  subtractCanonicalDecimals
} = require('../../main-process/financial-decimal');
const { canonicalizeVccAmount } = require('./amount-rules');
const {
  SOURCE_TYPES,
  SUPPORTED_CURRENCIES,
  PENDING_RAW_CONTRACT_V1,
  PENDING_RAW_CONTRACT_V2,
  getSourceDefinition
} = require('./definitions');

const {
  HASH_VERSION,
  PENDING_HASH_VERSION,
  contentHash,
  pendingCanonicalValues,
  pendingContentHash
} = require('./content-hash-contract');
const INCOMING_CURRENCY_SET = new Set([...SUPPORTED_CURRENCIES, 'CNH']);
const TEXT_CELL_TYPES = new Set(['s', 'inlineStr', 'str']);

function text(value) {
  return String(value == null ? '' : value).trim();
}

// 单元格显示的文字：还原 OOXML 转义（Excel 把文字里的回车存成 _x000D_，读取层按原文给出），去掉零宽空格、变体选择符等
//   看不见的字符（从网页、聊天里粘贴时会带上），再去首尾空白。已入库明细的原始列值与内容哈希不变，只在比较和判断时用。
//   共享字符串（cellType 为 s）在读取共享字符串表时已还原过转义，再还原会把字面的 _x000D_ 当成回车。
function cellText(value, cellType) {
  const raw = text(value);
  const decoded = cellType === 's' || raw.indexOf('_') < 0 ? raw
    : raw.replace(/_x([0-9a-f]{4})_/gi, (_match, hex) => String.fromCharCode(parseInt(hex, 16)));
  return text(decoded.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, ''));
}

// 文字中间有换行等控制字符：看上去可能与没有换行的内容一样，也可能是两段内容，不能替用户合并或当成另一个编号。
function hasInnerControlChar(value) {
  return /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

function rawText(value) {
  return String(value == null ? '' : value);
}

function normalizeYearMonth(value) {
  const match = text(value).match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? `${match[1]}-${match[2]}` : null;
}

function formatDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-');
}

// 写了年、月、日的日期只认「2026年6月12日」这种写法：公共解析把「月」换成横线、去掉「日」，06月12日-2026 会按日/月/年
//   读成 12 月 6 日，13月06日-2026 会把月、日换过来；同表月日核对也认不出这类写法。原有日期列不受影响。
const CHINESE_UNIT = /[年月日号]/;
const CHINESE_FULL_DATE = /^\d{4}年\d{1,2}月\d{1,2}日(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/;
// 只看单元格原文：日期单元格读出的是数值或日期对象，日期对象转成的文字可能带「日本標準時」这类时区名。
function isUnsupportedChineseDate(value) {
  if (typeof value !== 'string') return false;
  const raw = text(value);
  return CHINESE_UNIT.test(raw) && !CHINESE_FULL_DATE.test(raw);
}

// strict：不存在的日期（06/31/2026）不滚入下月，返回 null。不是 2000～2099 年的也返回 null：八位日期存成数值会丢掉前导零，
//   1122026（显示成 01122026）会按日期序号读成 4971 年。写了年、月、日却不是「2026年6月12日」写法的也返回 null。
function normalizeDate(value, { strict = false } = {}) {
  const raw = text(value);
  if (strict && isUnsupportedChineseDate(value)) return null;
  const normalizedValue = typeof value === 'string'
    && /^\d{1,7}(?:\.\d+)?$/.test(raw)
    && !/^\d{6}$/.test(raw)
    ? Number(raw)
    : value;
  // 严格解析只认紧跟在时间后面的时区；“08:05:09 +0800”“08:05:09 UTC”中间的空格不影响日期，去掉时区再解析。
  const dated = strict && typeof normalizedValue === 'string'
    ? raw.replace(/(:\d{2}(?:\.\d+)?)\s+(?:UTC|GMT|Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/i, '$1')
    : normalizedValue;
  const date = formatDate(normalizeDateExportValue(dated, { looseFallback: !strict }).date);
  return strict && date !== null && !date.startsWith('20') ? null : date;
}

function monthOfDate(value) {
  const yearMonth = normalizeYearMonth(value);
  if (yearMonth) return yearMonth;
  const compact = text(value).match(/^(\d{4})(\d{2})$/);
  if (compact) return normalizeYearMonth(`${compact[1]}-${compact[2]}`);
  const iso = normalizeDate(value);
  return iso ? iso.slice(0, 7) : null;
}

// 日期文字按“月/日”“日/月”两种读法各自得到的年月，只用来核对显示文字与单元格实际日期是否对得上，不用来定账期；
//   认不出的读法为 null。
function monthReadingsOfDate(value) {
  return ['MDY', 'DMY'].map((dateParseOrder) => {
    const date = formatDate(normalizeDateExportValue(text(value), { dateParseOrder, looseFallback: false }).date);
    return date ? date.slice(0, 7) : null;
  });
}

function monthEndIso(yearMonth) {
  const normalized = normalizeYearMonth(yearMonth);
  if (!normalized) return null;
  const [year, month] = normalized.split('-').map(Number);
  return formatDate(new Date(year, month, 0));
}

function negateDecimal(value, label) {
  return subtractCanonicalDecimals('0', value, {
    leftLabel: '零',
    rightLabel: label,
    label: `${label}转负`
  });
}

function parseAmount(value, label) {
  return canonicalizeVccAmount(value, label);
}

function signByDirection(amount, direction, label) {
  if (direction === 'in') return amount;
  if (direction === 'out') return negateDecimal(amount, label);
  throw new Error(`${label}方向仅允许 in 或 out，实际为“${direction}”`);
}

function requireText(value, field) {
  const normalized = text(value);
  if (!normalized) throw new Error(`${field}不能为空`);
  return normalized;
}

function normalizeIncomingVccCurrency(value, field) {
  const sourceToken = requireText(value, field);
  if (!INCOMING_CURRENCY_SET.has(sourceToken)) {
    throw new Error(`${field}“${sourceToken}”不在支持币种 ${[...SUPPORTED_CURRENCIES, 'CNH'].join('、')} 中`);
  }
  return {
    sourceToken,
    businessCurrency: sourceToken === 'CNH' ? 'CNY' : sourceToken
  };
}

function rowValue(values, definition, header) {
  return values[definition.indexes[header]];
}

function canonicalCurrencyCellValue(value) {
  const raw = rawText(value);
  return text(raw) === 'CNH' ? raw.replace('CNH', 'CNY') : raw;
}

function applyCanonicalCurrencyHash(row, currencyHeaders, assignedSubject = row.subject) {
  const canonicalHashValues = [...row.values];
  for (const header of currencyHeaders) {
    const index = row.definition.indexes[header];
    canonicalHashValues[index] = canonicalCurrencyCellValue(canonicalHashValues[index]);
  }
  row.contentHash = row.sourceType === SOURCE_TYPES.PENDING
    ? pendingContentHash(canonicalHashValues, PENDING_RAW_CONTRACT_V2)
    : contentHash(row.sourceType, JSON.stringify(canonicalHashValues), assignedSubject);
  return row;
}

function channelCurrencyHeaderForHash(row) {
  const channelName = text(rowValue(row.values, row.definition, '通道名称'));
  if (!channelName) return null;
  if (channelName === 'CITI') return '交易币种';
  const billDate = normalizeDate(rowValue(row.values, row.definition, 'billdate'));
  if (!billDate) return null;
  return billDate > monthEndIso(row.targetMonth) ? '清算币种' : '结算币种';
}

function baseMappedRow({
  sourceType,
  values,
  targetMonth,
  assignedSubject,
  sourceFile,
  sheetName,
  sourceRow,
  keyCellType
}) {
  const definition = getSourceDefinition(sourceType);
  if (!definition) throw new Error(`不支持的 VCC 财务OP原表类型：${sourceType}`);
  const normalizedValues = definition.headers.map((_header, index) => rawText(values[index]));
  const rawJson = JSON.stringify(normalizedValues);
  const keyRaw = rowValue(normalizedValues, definition, definition.keyHeader);
  const key = text(keyRaw);
  return {
    sourceType,
    targetMonth,
    idempotencyKeyRaw: rawText(keyRaw),
    idempotencyKey: key,
    contentHash: sourceType === SOURCE_TYPES.PENDING
      ? pendingContentHash(normalizedValues, PENDING_RAW_CONTRACT_V2)
      : contentHash(sourceType, rawJson, assignedSubject),
    hashVersion: sourceType === SOURCE_TYPES.PENDING ? PENDING_HASH_VERSION : HASH_VERSION,
    rawContractVersion: sourceType === SOURCE_TYPES.PENDING
      ? PENDING_RAW_CONTRACT_V2
      : PENDING_RAW_CONTRACT_V1,
    subject: null,
    statCurrency: null,
    signedAmount: null,
    businessDepartment: null,
    counterpartyDepartment: null,
    businessSubType: null,
    channelName: null,
    mid: null,
    reconType: null,
    pendingCurrency: null,
    pendingAmount: null,
    flowCurrency: null,
    flowAmount: null,
    currencyMismatch: null,
    sourceFile,
    sheetName,
    sourceRow,
    rawJson,
    disposition: null,
    validationField: null,
    validationMessage: null,
    values: normalizedValues,
    definition,
    keyCellType
  };
}

function failRow(row, disposition, field, message) {
  return {
    ...row,
    disposition,
    validationField: field,
    validationMessage: message
  };
}

function validateCommon(row, assignedSubject) {
  if (!row.idempotencyKey) {
    return failRow(row, 'invalid_key', row.definition.keyHeader, `${row.definition.keyHeader}不能为空或仅含空白`);
  }
  if (row.keyCellType !== undefined && !TEXT_CELL_TYPES.has(row.keyCellType)) {
    return failRow(
      row,
      'invalid_key',
      row.definition.keyHeader,
      `${row.definition.keyHeader}必须在 Excel 中存为文本，数值型业务键无法保证无损读取`
    );
  }

  const rowMonth = monthOfDate(rowValue(row.values, row.definition, row.definition.monthHeader));
  if (!rowMonth) {
    return failRow(row, 'format_error', row.definition.monthHeader, `${row.definition.monthHeader}无法解析为有效日期`);
  }
  if (rowMonth !== row.targetMonth) {
    return failRow(
      row,
      'format_error',
      row.definition.monthHeader,
      `${row.definition.monthHeader}账期为 ${rowMonth}，与本次导入账期 ${row.targetMonth} 不一致`
    );
  }

  try {
    row.subject = row.definition.requiresFileSubject
      ? requireText(assignedSubject, '公司主体')
      : requireText(rowValue(row.values, row.definition, row.definition.subjectHeader), row.definition.subjectHeader);
  } catch (error) {
    return failRow(row, 'format_error', '公司主体', error.message);
  }
  return row;
}

function mapNonChannel(row) {
  const d = row.definition;
  try {
    const direction = requireText(rowValue(row.values, d, '出入方向'), '出入方向');
    const amount = parseAmount(rowValue(row.values, d, '我方到账金额'), '我方到账金额');
    row.statCurrency = normalizeIncomingVccCurrency(
      rowValue(row.values, d, '我方币种'),
      '我方币种'
    ).businessCurrency;
    row.signedAmount = signByDirection(amount, direction, '我方到账金额');
    row.businessDepartment = text(rowValue(row.values, d, '业务部门'));
    row.counterpartyDepartment = row.sourceType === SOURCE_TYPES.RECHARGE
      ? text(rowValue(row.values, d, '对手部门'))
      : '';
    row.businessSubType = text(rowValue(row.values, d, '业务子类型'));
    return row;
  } catch (error) {
    const field = /方向/.test(error.message) ? '出入方向'
      : (/币种/.test(error.message) ? '我方币种' : '我方到账金额');
    return failRow(row, 'format_error', field, error.message);
  }
}

function mapChannel(row) {
  const d = row.definition;
  try {
    const directionValue = rowValue(row.values, d, '借贷方向');
    row.channelName = requireText(rowValue(row.values, d, '通道名称'), '通道名称');
    row.mid = text(rowValue(row.values, d, 'MID'));
    row.businessDepartment = text(rowValue(row.values, d, '部门'));

    let currencyHeader;
    let amountHeader;
    if (row.channelName === 'CITI') {
      currencyHeader = '交易币种';
      amountHeader = '交易金额';
    } else {
      const billDate = normalizeDate(rowValue(row.values, d, 'billdate'));
      if (!billDate) throw new Error('billdate无法解析为有效日期');
      if (billDate > monthEndIso(row.targetMonth)) {
        currencyHeader = '清算币种';
        amountHeader = '清算金额';
      } else {
        currencyHeader = '结算币种';
        amountHeader = '实际到账金额';
      }
    }
    row.statCurrency = normalizeIncomingVccCurrency(
      rowValue(row.values, d, currencyHeader),
      currencyHeader
    ).businessCurrency;
    const direction = requireText(directionValue, '借贷方向');
    const amount = parseAmount(rowValue(row.values, d, amountHeader), amountHeader);
    row.signedAmount = signByDirection(amount, direction, '通道发生额');
    return row;
  } catch (error) {
    let field = '通道金额';
    if (/方向/.test(error.message)) field = '借贷方向';
    else if (/币种/.test(error.message)) field = '统计币种';
    else if (/billdate/.test(error.message)) field = 'billdate';
    return failRow(row, 'format_error', field, error.message);
  }
}

function mapPending(row) {
  const d = row.definition;
  try {
    row.reconType = requireText(rowValue(row.values, d, '对账类型'), '对账类型');
    row.channelName = text(rowValue(row.values, d, 'channel'));
    row.pendingCurrency = normalizeIncomingVccCurrency(
      rowValue(row.values, d, '币种'),
      '币种'
    ).businessCurrency;
    row.flowCurrency = normalizeIncomingVccCurrency(
      rowValue(row.values, d, '流水_币种'),
      '流水_币种'
    ).businessCurrency;
    const pending = parseAmount(rowValue(row.values, d, '金额'), '金额');
    const flow = parseAmount(rowValue(row.values, d, '流水_对账金额'), '流水_对账金额');

    if (row.reconType === 'VCC_clearing_credit') {
      row.pendingAmount = negateDecimal(pending, '金额');
      row.flowAmount = flow;
    } else if (row.reconType === 'VCC_clearing_debit') {
      row.pendingAmount = pending;
      row.flowAmount = negateDecimal(flow, '流水_对账金额');
    } else {
      throw new Error(`对账类型仅允许 VCC_clearing_credit 或 VCC_clearing_debit，实际为“${row.reconType}”`);
    }
    row.currencyMismatch = row.pendingCurrency === row.flowCurrency ? 0 : 1;
    return row;
  } catch (error) {
    let field = '金额';
    if (/对账类型/.test(error.message)) field = '对账类型';
    else if (/流水_币种/.test(error.message)) field = '流水_币种';
    else if (/币种/.test(error.message)) field = '币种';
    else if (/流水_对账金额/.test(error.message)) field = '流水_对账金额';
    return failRow(row, 'format_error', field, error.message);
  }
}

// 与 mapChannel 同一规则：CITI 用交易币种/金额；其他通道按 billdate 是否晚于账期月末取清算或结算/实际到账。
function channelAmountGroup(fieldValue, targetMonth) {
  const channelName = text(fieldValue('通道名称'));
  if (!channelName) return null;
  if (channelName === 'CITI') return 'transaction';
  const billDate = normalizeDate(fieldValue('billdate'));
  if (!billDate) return null;
  return billDate > monthEndIso(targetMonth) ? 'clearing' : 'settlement';
}

function mapDetailRow(input) {
  const targetMonth = normalizeYearMonth(input && input.targetMonth);
  if (!targetMonth) throw new Error(`导入账期格式无效：${input && input.targetMonth}`);
  let row = baseMappedRow({ ...input, targetMonth });
  if (row.sourceType === SOURCE_TYPES.RECHARGE || row.sourceType === SOURCE_TYPES.FEE_FX) {
    applyCanonicalCurrencyHash(row, ['我方币种']);
  } else if (row.sourceType === SOURCE_TYPES.PENDING) {
    applyCanonicalCurrencyHash(row, ['币种', '流水_币种']);
  } else if (row.sourceType === SOURCE_TYPES.CHANNEL) {
    const currencyHeader = channelCurrencyHeaderForHash(row);
    if (currencyHeader) applyCanonicalCurrencyHash(row, [currencyHeader], input.assignedSubject);
  }
  row = validateCommon(row, input.assignedSubject);
  if (row.disposition) return row;
  // 通道预处理判定无法自动回填的行：业务键与账单日期有效后，按预处理给出的原因过滤。
  if (input.preprocessProblem) {
    return failRow(row, 'format_error', input.preprocessProblem.field, input.preprocessProblem.message);
  }

  if (row.sourceType === SOURCE_TYPES.RECHARGE || row.sourceType === SOURCE_TYPES.FEE_FX) {
    return mapNonChannel(row);
  }
  if (row.sourceType === SOURCE_TYPES.CHANNEL) return mapChannel(row);
  if (row.sourceType === SOURCE_TYPES.PENDING) return mapPending(row);
  return failRow(row, 'format_error', '', `不支持的原表类型：${row.sourceType}`);
}

// 中转行各列的取值，次序见 repository 的 STAGING_ROW_INSERT_SQL；整行原文（rawJson）另存，不在其中。
function mappedRowToInsertParams(recordId, row) {
  return [
    recordId,
    row.sourceType,
    row.targetMonth,
    row.idempotencyKeyRaw,
    row.idempotencyKey,
    row.contentHash,
    row.hashVersion,
    row.rawContractVersion,
    row.subject,
    row.statCurrency,
    row.signedAmount,
    row.businessDepartment,
    row.counterpartyDepartment,
    row.businessSubType,
    row.channelName,
    row.mid,
    row.reconType,
    row.pendingCurrency,
    row.pendingAmount,
    row.flowCurrency,
    row.flowAmount,
    row.currencyMismatch,
    row.sourceFile,
    row.sheetName,
    row.sourceRow,
    row.disposition,
    row.validationField,
    row.validationMessage
  ];
}

module.exports = {
  HASH_VERSION,
  PENDING_HASH_VERSION,
  TEXT_CELL_TYPES,
  cellText,
  hasInnerControlChar,
  isUnsupportedChineseDate,
  normalizeYearMonth,
  normalizeDate,
  monthOfDate,
  monthReadingsOfDate,
  monthEndIso,
  contentHash,
  pendingCanonicalValues,
  pendingContentHash,
  normalizeIncomingVccCurrency,
  mapDetailRow,
  mappedRowToInsertParams,
  channelAmountGroup
};
