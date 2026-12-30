const XLSX = require('xlsx');
const { FileValidationError, normalizeCell } = require('./common');

const ENGLISH_MONTH_INDEX = new Map([
  ['jan', 1],
  ['feb', 2],
  ['mar', 3],
  ['apr', 4],
  ['may', 5],
  ['jun', 6],
  ['jul', 7],
  ['aug', 8],
  ['sep', 9],
  ['oct', 10],
  ['nov', 11],
  ['dec', 12]
]);

function parseNumericValue(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  const normalized = normalizeCell(value).replaceAll(',', '');

  if (!normalized) {
    return null;
  }

  if (!/^[+-]?\d+(\.\d+)?$/.test(normalized)) {
    return null;
  }

  return Number(normalized);
}

function roundAmount(value) {
  return Number(Number(value).toFixed(2));
}

function roundAmountHighPrecision(value) {
  return Number(Number(value).toFixed(12));
}

const AMOUNT_MAX_DECIMALS = 12;

// 数值按最短十进制表示的小数位数（含科学计数法，如 1e-7 为 7 位），上限 12 位。
function countAmountDecimals(value) {
  if (!Number.isFinite(value) || Number.isInteger(value)) return 0;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(Math.abs(value)));
  if (!match) return AMOUNT_MAX_DECIMALS;
  const decimals = (match[2] ? match[2].length : 0) - (match[3] ? Number(match[3]) : 0);
  return Math.min(Math.max(decimals, 0), AMOUNT_MAX_DECIMALS);
}

// 金额加减（v3.2.17 D2）：结果按参与运算各值的最大小数位取整，去掉浮点累加尾差
// （如两位小数逐笔累加得 5126.100000000002）。加减法的精确结果不会多于该位数；
// 输入本身带 12 位以上小数时与 roundAmountHighPrecision 的 12 位口径一致。减数传负值。
function sumAmounts(values) {
  let sum = 0;
  let decimals = 0;
  for (const value of values) {
    const numericValue = Number(value);
    sum += numericValue;
    decimals = Math.max(decimals, countAmountDecimals(numericValue));
  }
  return Number(sum.toFixed(decimals));
}

// 账单里的余额逐日校验（v3.2.16）：预期 = 上一日余额 + 当日收入 − 当日支出，不再接受“+支出”。
// 候选余额按两位小数去重、比较（容差口径）；返回值取选中候选的原值（直接映射余额保留 12 位精度，PRD v1.5.0）。
// 结果：match 有候选相符；mismatch 只有一个候选且不符；unresolved 多个候选都不符。
function verifyStatementEndingBalance({ anchorBalance, entries, dateLabel }) {
  const originalByRounded = new Map();
  entries.forEach((entry) => {
    if (entry.balanceValue === null) {
      return;
    }
    const roundedValue = roundAmount(entry.balanceValue);
    if (!originalByRounded.has(roundedValue)) {
      originalByRounded.set(roundedValue, roundAmountHighPrecision(entry.balanceValue));
    }
  });
  const uniqueBalances = Array.from(originalByRounded.keys());

  if (uniqueBalances.length === 0) {
    throw new FileValidationError('FILE_READ', `${dateLabel} 未找到期末余额`);
  }

  const creditAmountSum = sumAmounts(entries.map((entry) => entry.creditAmount));
  const debitAmountSum = sumAmounts(entries.map((entry) => entry.debitAmount));
  const expectedBalance = sumAmounts([anchorBalance, creditAmountSum, -debitAmountSum]);
  const roundedExpectedBalance = roundAmount(expectedBalance);
  const amounts = { creditAmountSum, debitAmountSum, expectedBalance };
  const matched = uniqueBalances.find((balance) => Math.abs(balance - roundedExpectedBalance) < 0.005);

  if (matched !== undefined) {
    return { status: 'match', endBalance: originalByRounded.get(matched), ...amounts };
  }

  if (uniqueBalances.length === 1) {
    const statementBalance = originalByRounded.get(uniqueBalances[0]);
    return {
      status: 'mismatch',
      endBalance: statementBalance,
      ...amounts,
      difference: sumAmounts([statementBalance, -expectedBalance])
    };
  }

  // 多个候选都不符时带回全部候选原值，供首日补录提示列出账单当日余额。
  return { status: 'unresolved', endBalance: null, ...amounts, candidateBalances: Array.from(originalByRounded.values()) };
}

function calculateEndingBalanceFromAmounts({ previousEndBalance, entries }) {
  const creditAmountSum = sumAmounts(entries.map((entry) => entry.creditAmount));
  const debitAmountSum = sumAmounts(entries.map((entry) => entry.debitAmount));
  return sumAmounts([previousEndBalance, creditAmountSum, -debitAmountSum]);
}

function sanitizeAmountValue(value) {
  if (value === null || value === undefined || value === '') {
    return '';
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  const normalized = String(value).replace(/[^0-9.]/g, '');

  if (!normalized) {
    return '';
  }

  const firstDotIndex = normalized.indexOf('.');
  const sanitized = firstDotIndex < 0
    ? normalized
    : `${normalized.slice(0, firstDotIndex + 1)}${normalized.slice(firstDotIndex + 1).replace(/\./g, '')}`;

  if (!sanitized || sanitized === '.') {
    return '';
  }

  return sanitized.startsWith('.') ? `0${sanitized}` : sanitized;
}

// 明细导出（buildDetailExportRows）判定收 / 支「为空或为 0」的口径：去首尾空白后为空，或能解析且等于 0。
// 不能解析的值（如 `100.`）不算空，照常导出；重复账单过滤与明细导出共用此口径。
function isZeroOrBlankAmount(value) {
  return normalizeCell(value) === '' || parseNumericValue(value) === 0;
}

// 一行映射结果是否会导出为明细行：Credit / Debit 两列都在时恰有一个不为空或 0；缺任一列时都导出（同 buildDetailExportRows）。
function isDetailExportAmountRow(creditValue, debitValue, { hasCredit = true, hasDebit = true } = {}) {
  if (!hasCredit || !hasDebit) return true;
  return isZeroOrBlankAmount(creditValue) !== isZeroOrBlankAmount(debitValue);
}

function hasEffectiveAmount(rawValue) {
  const sanitized = sanitizeAmountValue(rawValue);

  if (!sanitized) {
    return false;
  }

  const numericValue = parseNumericValue(sanitized);
  return numericValue !== null && numericValue !== 0;
}

// v3.2.28「发生额存在负数」（spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md §3.2 D4、D5）。
//   认的负数写法：数值单元格的负数；文本开头的负号（半角 -、全角 －、数学负号 −，如 -1,234.56）；整格用半角或全角括号
//   括起的金额（(100)、（1,234.56））。负号后、括号里只能是金额本身，前面可带货币符号 $ ¥ ￥ € £（-$1,000、(¥100)）：
//   - 整数部分不带千分位，或按千分位分组：每组 3 位（1,234,567），也认印度式分组（1,23,456：最后一组 3 位、前面各组 2 位）；
//     分组有歧义的（12,34 可能是 12.34）不认；
//   - 可带小数，也认省略整数部分的小数（.50）与末尾的小数点（100.）。
//   带其他文字或符号的（-100 DR、-100元、(-100)、-1E+3）不认（代码审查第 1、2 轮）。
//   去掉负号 / 括号后金额为 0 或没有数字的（-、-0.00、(0)）不算。尾随负号（100-）、其他横线开头的写法同样不认。
//   不认的写法照旧按 sanitizeAmountValue 处理。
const NEGATIVE_AMOUNT_LEADING_SIGN_PATTERN = /^[-－−]\s*/;
const NEGATIVE_AMOUNT_PARENTHESES_PATTERN = /^[(（]\s*([^()（）]*?)\s*[)）]$/;
const NEGATIVE_AMOUNT_BODY_PATTERN = new RegExp(
  '^[$¥￥€£]?\\s*(?:(?:\\d+|\\d{1,3}(?:[,，]\\d{3})+|\\d{1,2}(?:[,，]\\d{2})+[,，]\\d{3})(?:\\.\\d*)?|\\.\\d+)$'
);
// 负数另一侧可以算作「空」的写法（其余清洗后为空或 0 的写法无法确认，见 classifyNegativeAmountCounterpart）：
//   只有横线（-、--、—）；完整的金额为 0 的写法（0、0.00、0.、.0、$0.00、-0.00、(0)、0,00、0,000.00）。
//   只按字符组成判断会把 0..0、0.0.0 这类损坏的值也当成 0（代码审查第 3 轮 P2），这里要求整数部分是 0（至多一组逗号分隔的 0），
//   至多一个小数点
const NEGATIVE_AMOUNT_COUNTERPART_DASH_PATTERN = /^[-－−–—]+$/;
const NEGATIVE_AMOUNT_ZERO_BODY = '[$¥￥€£]?\\s*(?:0+(?:[,，]0+)?(?:\\.0*)?|\\.0+)';
const NEGATIVE_AMOUNT_COUNTERPART_ZERO_PATTERN = new RegExp(
  `^(?:[+\\-－−]?\\s*${NEGATIVE_AMOUNT_ZERO_BODY}|[(（]\\s*${NEGATIVE_AMOUNT_ZERO_BODY}\\s*[)）])$`
);

// 金额文本按 sanitizeAmountValue 清洗后再去掉末尾的小数点（100. → 100），得到 parseNumericValue 能解析的写法
function canonicalAmountText(value) {
  const sanitized = sanitizeAmountValue(value);
  return sanitized.endsWith('.') ? sanitized.slice(0, -1) : sanitized;
}

// 整格是完整的金额为 0 的写法（见 NEGATIVE_AMOUNT_COUNTERPART_ZERO_PATTERN；只有横线的不算）
function isZeroAmountText(value) {
  return typeof value === 'string' && NEGATIVE_AMOUNT_COUNTERPART_ZERO_PATTERN.test(normalizeCell(value));
}

// 数值的十进制写法：String() 对极大、极小的数值用科学计数法（-0.0000001 写成 -1e-7，再按金额清洗会变成 17），这里按同一组
//   有效数字移动小数点写成普通小数（0.0000001），不引入新的舍入（代码审查第 1 轮 P1）
function formatPlainNumber(value) {
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(text);
  if (!match) return text;
  const [, sign, integerDigits, fractionDigits = '', exponentText] = match;
  const digits = `${integerDigits}${fractionDigits}`;
  const pointIndex = integerDigits.length + Number(exponentText);
  let plain;
  if (pointIndex <= 0) plain = `0.${'0'.repeat(-pointIndex)}${digits}`;
  else if (pointIndex >= digits.length) plain = `${digits}${'0'.repeat(pointIndex - digits.length)}`;
  else plain = `${digits.slice(0, pointIndex)}.${digits.slice(pointIndex)}`;
  return `${sign}${plain}`;
}

// 是负数时返回去掉负号 / 括号、货币符号与千分位后的金额（1234.50；.50 写成 0.50、100. 写成 100；数值单元格写成不带
//   科学计数法的小数），否则返回 null。返回值是下游 parseNumericValue 能解析的写法（代码审查第 2 轮 P1：原样返回 100. 时
//   下游解析不出数值，户名不跟随转换后的方向、拆分行被当成 0 去掉）
function readNegativeAmount(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value < 0 ? formatPlainNumber(-value) : null;
  }
  const text = normalizeCell(value);
  let unsigned = null;
  if (NEGATIVE_AMOUNT_LEADING_SIGN_PATTERN.test(text)) {
    unsigned = text.replace(NEGATIVE_AMOUNT_LEADING_SIGN_PATTERN, '');
  } else {
    const match = text.match(NEGATIVE_AMOUNT_PARENTHESES_PATTERN);
    if (match) unsigned = match[1];
  }
  if (unsigned === null || !NEGATIVE_AMOUNT_BODY_PATTERN.test(unsigned)) return null;
  const amount = canonicalAmountText(unsigned);
  return amount && !isZeroOrBlankAmount(amount) ? amount : null;
}

// 负数另一侧的值：'blank'（空白、只有横线、金额为 0）、'amount'（不为 0 的金额，两侧都有值）、'unreadable'（值无法确认，
//   不能据此决定收支方向，代码审查第 1、2 轮）：
//   - 清洗后为空或 0、却不是空白、横线或金额为 0 的写法（#N/A、#DIV/0!、N/A、/、$、+、..、0.00 DR）；
//   - 读成空白或 0、按调用方的核对其实无法确认的（isUnverified：Excel 错误值、没有缓存结果的公式等，见 file-service.js
//     isNegativeAmountCounterpartUnverified；只在读成空白或 0 时调用）
function classifyNegativeAmountCounterpart(value, isUnverified) {
  const verifiedBlank = () => (typeof isUnverified === 'function' && isUnverified() ? 'unreadable' : 'blank');
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'unreadable';
    return value === 0 ? verifiedBlank() : 'amount';
  }
  const text = normalizeCell(value);
  if (text === '') return verifiedBlank();
  if (!isZeroOrBlankAmount(canonicalAmountText(text))) return 'amount';
  return NEGATIVE_AMOUNT_COUNTERPART_DASH_PATTERN.test(text) || NEGATIVE_AMOUNT_COUNTERPART_ZERO_PATTERN.test(text)
    ? verifiedBlank()
    : 'unreadable';
}

// 一行的 Credit / Debit 原值：只有一侧是负数、另一侧为空或 0 时，两侧互换并去掉负号（Debit=-100、Credit 空 →
//   Credit=100、Debit 空）。不转换时 conflict 说明原因：'both'——两侧都有值（含两侧都是负数），由生成时按「同时有值」处理
//   （合并账单的子行由调用方在求净额前报出）；'unreadable'——另一侧的值无法确认，由调用方报错。
//   judged：判定用的取值（默认同原值）。网页表格等由读取库从文本推断数值的文件按单元格原文判定（见 file-service.js
//   negativeAmountJudgedCell）；转换后的金额取判定值去掉负号的部分，不转换时原值不变。
//   creditUnverified / debitUnverified：见 classifyNegativeAmountCounterpart，只在该侧是负数的另一侧且读成空白或 0 时调用。
//   creditSourceUnverified / debitSourceUnverified：负数那一侧的取值能否确认（取值时跳过的格是没有缓存结果的公式等，计算后
//   可能取到别的金额），只在即将换边时对负数一侧调用，返回 true 时按无法确认处理（代码审查第 4 轮 P1）
function convertNegativeAmountPair(creditRaw, debitRaw, {
  creditJudged = creditRaw,
  debitJudged = debitRaw,
  creditUnverified,
  debitUnverified,
  creditSourceUnverified,
  debitSourceUnverified
} = {}) {
  const creditAmount = readNegativeAmount(creditJudged);
  const debitAmount = readNegativeAmount(debitJudged);
  if (creditAmount === null && debitAmount === null) return { creditRaw, debitRaw, converted: false, conflict: null };
  // 两侧都有值时由生成时按「同时有值」报错；导出取值有一侧为空或 0 时（网页表格按原文把 0E+2 判为金额、读取库读成 0）
  //   报不出，会静默保留原方向，按无法确认报错
  const bothConflict = () => (
    isZeroOrBlankAmount(sanitizeAmountValue(creditRaw)) || isZeroOrBlankAmount(sanitizeAmountValue(debitRaw)) ? 'unreadable' : 'both'
  );
  if (creditAmount !== null && debitAmount !== null) return { creditRaw, debitRaw, converted: false, conflict: bothConflict() };
  const counterpart = creditAmount !== null
    ? classifyNegativeAmountCounterpart(debitJudged, debitUnverified)
    : classifyNegativeAmountCounterpart(creditJudged, creditUnverified);
  if (counterpart === 'amount') return { creditRaw, debitRaw, converted: false, conflict: bothConflict() };
  if (counterpart === 'unreadable') return { creditRaw, debitRaw, converted: false, conflict: 'unreadable' };
  const sourceUnverified = creditAmount !== null ? creditSourceUnverified : debitSourceUnverified;
  if (typeof sourceUnverified === 'function' && sourceUnverified()) {
    return { creditRaw, debitRaw, converted: false, conflict: 'unreadable' };
  }
  // 换到负数原来那一侧的空或 0 同样写成下游能解析的写法（0. → 0），否则生成时按「同时有值」报错（代码审查第 3 轮 P2）。
  //   另一侧按判定值是空或 0、导出取值却是不为 0 的金额时（网页表格的特征值按原文取不到、推断值取到 1234），按判定值写出，
  //   不把取不到的值换到负数原来那一侧（release/v3.2.28 审查第 2 轮 P1）
  const settled = (value, judged) => {
    const taken = isZeroOrBlankAmount(sanitizeAmountValue(value)) ? value : judged;
    return typeof taken === 'number' ? taken : canonicalAmountText(taken);
  };
  return creditAmount !== null
    ? { creditRaw: settled(debitRaw, debitJudged), debitRaw: creditAmount, converted: true, conflict: null }
    : { creditRaw: debitAmount, debitRaw: settled(creditRaw, creditJudged), converted: true, conflict: null };
}

function normalizeCurrencyAlias(value) {
  return normalizeCell(value)
    .toLowerCase()
    .replace(/[（）()【】\[\]]/g, '')
    .replace(/[、，,;；]/g, '/')
    .replace(/\s+/g, '')
    .replace(/／/g, '/');
}

function extractCurrencyAliases(value) {
  const normalizedValue = normalizeCell(value);

  if (!normalizedValue) {
    return [];
  }

  const compactValue = normalizeCurrencyAlias(normalizedValue);
  const splitValues = normalizedValue
    .replace(/[、，,;；]/g, '/')
    .replace(/／/g, '/')
    .split('/')
    .map((item) => normalizeCurrencyAlias(item))
    .filter((item) => item !== '');

  return Array.from(new Set([compactValue, ...splitValues].filter((item) => item !== '')));
}

function loadCurrencyMappings(filePath, { readRows }) {
  const rows = readRows(filePath);
  const mappings = [];

  rows.slice(1).forEach((row, index) => {
    const simpleChinese = normalizeCell(row[0]);
    const traditionalChinese = normalizeCell(row[1]);
    const englishCode = normalizeCell(row[2]);

    if (!simpleChinese && !traditionalChinese && !englishCode) {
      return;
    }

    if (!englishCode) {
      throw new FileValidationError('FILE_READ', `币种映射表第${index + 2}行缺少英文简称`);
    }

    const aliases = Array.from(
      new Set([
        ...extractCurrencyAliases(simpleChinese),
        ...extractCurrencyAliases(traditionalChinese)
      ])
    );

    if (!aliases.length) {
      throw new FileValidationError('FILE_READ', `币种映射表第${index + 2}行缺少可匹配的币种名称`);
    }

    mappings.push({
      aliases,
      englishCode,
      simpleChinese,
      traditionalChinese,
      displayName: simpleChinese || traditionalChinese || ''
    });
  });

  if (!mappings.length) {
    throw new FileValidationError('FILE_READ', '币种映射表为空或不可读，请重新确认');
  }

  return mappings;
}

// 纯字母写法只是大小写与币种映射表的英文代码不同（如 usd、Usd）时返回该代码，否则原样返回（不去首尾空白以外的字符）。
//   「币种取自账单内容」用（用户决定，2026-12-15）：不拦、转成大写代码生成，避免 usd 与 USD 在明细与余额里各成一个账户
function toKnownCurrencyCode(rawValue, currencyMappings = []) {
  const normalizedValue = normalizeCell(rawValue);
  if (!/^[A-Za-z]+$/.test(normalizedValue)) return rawValue ?? '';
  const upperValue = normalizedValue.toUpperCase();
  const matched = (Array.isArray(currencyMappings) ? currencyMappings : [])
    .find((mapping) => mapping && normalizeCell(mapping.englishCode) === upperValue);
  return matched ? upperValue : (rawValue ?? '');
}

// allowFuzzy=false（v3.2.16「原始账单仅有币种无账户号」）：只认币种代码与币种映射表中的精确名称，
// 不做“包含”式模糊匹配（如「人民币离岸」会被模糊认成 CNY）；未精确命中时原样返回并记 currency-unmapped。
// knownCodeCase=true（「币种取自账单内容」）：纯字母写法与映射表英文代码只差大小写时转成该代码（见 toKnownCurrencyCode）
function resolveCurrencyValue(rawValue, currencyMappings = [], { allowFuzzy = true, knownCodeCase = false } = {}) {
  const normalizedValue = normalizeCell(rawValue);

  if (!normalizedValue) {
    return {
      value: '',
      issue: null
    };
  }

  if (/^[A-Za-z][A-Za-z\s-]*$/.test(normalizedValue)) {
    return {
      value: knownCodeCase ? toKnownCurrencyCode(normalizedValue, currencyMappings) : normalizedValue,
      issue: null
    };
  }

  const normalizedAlias = normalizeCurrencyAlias(normalizedValue);
  const exactMatches = currencyMappings.filter((mapping) => mapping.aliases.includes(normalizedAlias));
  const fuzzyMatches = exactMatches.length || !allowFuzzy
    ? exactMatches
    : currencyMappings.filter((mapping) => {
        return mapping.aliases.some((alias) => alias.includes(normalizedAlias) || normalizedAlias.includes(alias));
      });
  const matchedCodes = Array.from(new Set(fuzzyMatches.map((mapping) => mapping.englishCode)));

  if (matchedCodes.length === 1) {
    return {
      value: matchedCodes[0],
      issue: null
    };
  }

  return {
    value: rawValue ?? '',
    issue: {
      type: 'currency-unmapped',
      rawValue: normalizedValue,
      matchedCodes
    }
  };
}

function sanitizeSignedAmountValue(value) {
  if (value === null || value === undefined || value === '') {
    return '';
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  const normalized = String(value).replace(/[^0-9.+-]/g, '');

  if (!normalized) {
    return '';
  }

  const signMatch = normalized.match(/^[+-]/);
  const sign = signMatch ? signMatch[0] : '';
  const unsignedValue = normalized.replace(/^[+-]/, '').replace(/[+-]/g, '');
  const firstDotIndex = unsignedValue.indexOf('.');
  const sanitizedNumber = firstDotIndex < 0
    ? unsignedValue
    : `${unsignedValue.slice(0, firstDotIndex + 1)}${unsignedValue.slice(firstDotIndex + 1).replace(/\./g, '')}`;

  if (!sanitizedNumber || sanitizedNumber === '.') {
    return '';
  }

  const normalizedNumber = sanitizedNumber.startsWith('.') ? `0${sanitizedNumber}` : sanitizedNumber;
  return `${sign}${normalizedNumber}`;
}

function splitSignedAmountValue(rawValue) {
  const sanitizedValue = sanitizeSignedAmountValue(rawValue);

  if (!sanitizedValue) {
    return {
      creditAmount: '',
      debitAmount: '',
      hasCreditAmount: false,
      hasDebitAmount: false
    };
  }

  const numericValue = parseNumericValue(sanitizedValue);

  if (numericValue === null || numericValue === 0) {
    return {
      creditAmount: '',
      debitAmount: '',
      hasCreditAmount: false,
      hasDebitAmount: false
    };
  }

  if (numericValue < 0) {
    const normalizedValue = String(Math.abs(numericValue));
    return {
      creditAmount: '',
      debitAmount: normalizedValue,
      hasCreditAmount: false,
      hasDebitAmount: true
    };
  }

  return {
    creditAmount: String(numericValue),
    debitAmount: '',
    hasCreditAmount: true,
    hasDebitAmount: false
  };
}

function buildDateObject(year, month, day) {
  const normalizedYear = Number(year);
  const normalizedMonth = Number(month);
  const normalizedDay = Number(day);

  if (!Number.isInteger(normalizedYear) || !Number.isInteger(normalizedMonth) || !Number.isInteger(normalizedDay)) {
    return null;
  }

  const date = new Date(normalizedYear, normalizedMonth - 1, normalizedDay);

  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== normalizedYear ||
    date.getMonth() !== normalizedMonth - 1 ||
    date.getDate() !== normalizedDay
  ) {
    return null;
  }

  return date;
}

function formatIsoDateValue(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// v3.2.21：严格识别（跨 Sheet 回填的来源日期）只认完整月份名与约定缩写（三个字母，九月另认 Sept），不按前三个字母放行
//   （Septober 这类写法识别不出）；默认仍按前三个字母，旧映射行为不变
const ENGLISH_MONTH_FULL_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december'];
const STRICT_ENGLISH_MONTH_INDEX = new Map([
  ...ENGLISH_MONTH_FULL_NAMES.map((name, index) => [name, index + 1]),
  ...ENGLISH_MONTH_INDEX,
  ['sept', 9]
]);

function resolveEnglishMonthIndex(value, { strict = false } = {}) {
  const normalizedValue = normalizeCell(value)
    .toLowerCase()
    .replace(/\./g, '');

  if (!normalizedValue) {
    return null;
  }

  if (strict) return STRICT_ENGLISH_MONTH_INDEX.get(normalizedValue) || null;
  return ENGLISH_MONTH_INDEX.get(normalizedValue.slice(0, 3)) || null;
}

function parseEnglishMonthDateCandidate(value, { strictMonth = false } = {}) {
  const normalizedValue = normalizeCell(value)
    .replace(/[，,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!/[A-Za-z]{3,}/.test(normalizedValue)) {
    return null;
  }

  const patterns = [
    {
      regex: /^(\d{4})[\s-]+(\d{1,2})-([A-Za-z]{3,})$/,
      resolve: (parts) => ({ year: parts[1], day: parts[2], monthName: parts[3] })
    },
    {
      regex: /^(\d{1,2})-([A-Za-z]{3,})[\s-]+(\d{4})$/,
      resolve: (parts) => ({ year: parts[3], day: parts[1], monthName: parts[2] })
    },
    {
      regex: /^(\d{4})[\s-]+([A-Za-z]{3,})-(\d{1,2})$/,
      resolve: (parts) => ({ year: parts[1], day: parts[3], monthName: parts[2] })
    },
    {
      regex: /^([A-Za-z]{3,})-(\d{1,2})[\s-]+(\d{4})$/,
      resolve: (parts) => ({ year: parts[3], day: parts[2], monthName: parts[1] })
    },
    {
      regex: /^(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})$/,
      resolve: (parts) => ({ year: parts[3], day: parts[1], monthName: parts[2] })
    },
    {
      regex: /^([A-Za-z]{3,})\s+(\d{1,2})\s+(\d{4})$/,
      resolve: (parts) => ({ year: parts[3], day: parts[2], monthName: parts[1] })
    }
  ];

  for (const pattern of patterns) {
    const matchedParts = normalizedValue.match(pattern.regex);

    if (!matchedParts) {
      continue;
    }

    const { year, day, monthName } = pattern.resolve(matchedParts);
    const monthIndex = resolveEnglishMonthIndex(monthName, { strict: strictMonth });

    if (!monthIndex) {
      continue;
    }

    const date = buildDateObject(year, monthIndex, day);

    if (date) {
      return buildNormalizedDateResult(date, 'yyyy-mm-dd', formatIsoDateValue(date));
    }
  }

  return null;
}

function stripDateTimeSuffix(rawValue) {
  const normalizedValue = normalizeCell(rawValue);

  if (!normalizedValue) {
    return '';
  }

  const withoutIsoTime = normalizedValue.replace(/[Tt]\d{1,2}:\d{1,2}(:\d{1,2})?.*$/, '');
  const withoutDashHourMinute = withoutIsoTime.replace(
    /^(\d{4}-\d{1,2}-\d{1,2})-\d{1,2}:\d{1,2}$/,
    '$1'
  );
  const withoutTrailingTime = withoutDashHourMinute
    .replace(/[,，]\s*\d{1,2}[:.]\d{1,2}([:.]\d{1,2})?\s*(AM|PM|am|pm)?.*$/i, '')
    .replace(/\s+\d{1,2}[:.]\d{1,2}([:.]\d{1,2})?\s*(AM|PM|am|pm)?.*$/i, '');
  return withoutTrailingTime || withoutDashHourMinute;
}

// v3.2.21：严格路径（跨 Sheet 回填的来源日期，looseFallback 为 false）只去掉完整、有效的时间后缀：时 0–23（带 AM/PM 时 1–12）、
//   分 0–59、秒 0–59，可带小数秒、AM/PM 与时区（Z、±hh、±hh:mm、±hhmm，时 00–23、分 00–59）；时间前的日期部分不限以数字结尾
//   （2026年09月25日 12:34:56、2026 25-Sep 12:34:56），由日期解析器校验。时间之后另有其他内容
//   （9/25/2026 12:00:00 or 09/26/2026）或时间无效（2026-09-25 99:99）时不截取，按原文识别（日期写法整串匹配，识别不出即
//   无法识别），不把任意尾部内容当成时间去掉。普通映射照旧用 stripDateTimeSuffix
function stripStrictDateTimeSuffix(rawValue) {
  const text = normalizeCell(rawValue);
  const match = /^(.*?\S)(?:[Tt]|\s*[,，]\s*|\s+)(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:\s*([AaPp][Mm]))?(?:Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?$/
    .exec(text);
  if (!match) return text;
  const hour = Number(match[2]);
  const hourValid = match[5] ? hour >= 1 && hour <= 12 : hour <= 23;
  if (!hourValid || Number(match[3]) > 59 || Number(match[4] || 0) > 59) return text;
  return match[1];
}

function buildNormalizedDateResult(date, displayFormat = 'yyyy-mm-dd', value = '') {
  return {
    value,
    date,
    displayFormat
  };
}

// v3.2.17：Excel 序列号的日期系统（只影响下方两个序列号分支）：
//   '1900'（默认，原行为）；'1904'（序列号加 1462 天，Mac 旧版工作簿）；'unknown'（如 CSV，序列号不解析，返回空）。
const EXCEL_1904_SERIAL_OFFSET = 1462;

function resolveExcelSerial(serial, excelDateSystem) {
  if (excelDateSystem === 'unknown') return null;
  return excelDateSystem === '1904' ? serial + EXCEL_1904_SERIAL_OFFSET : serial;
}

// v3.2.38：日期顺序「年月日时分秒」（模板 date_format = YMDHMS）认的 14 位数字 yyyymmddhhmmss，只取日期。日期须真实存在，
//   时 0–23、分与秒 0–59，否则返回 null，由后面的分支按无法识别处理
const COMPACT_DATE_TIME_ORDER = 'YMDHMS';

function parseCompactDateTime(value) {
  const parts = /^(\d{4})(\d{2})(\d{2})(?:[01]\d|2[0-3])(?:[0-5]\d){2}$/.exec(normalizeCell(value));
  return parts ? buildDateObject(parts[1], parts[2], parts[3]) : null;
}

// v3.2.21：looseFallback 为 false 时不回退到 JavaScript Date 解析（其会把 02/30/2026 这类不存在的日期滚入下月），
//   只采用上方明确的写法；默认 true 即原行为。跨 Sheet 回填解析来源日期时关闭。
// dateParseOrder：MDY 月在前；YMDHMS 另认 14 位的年月日时分秒，其余写法同 auto；auto / DMY 日在前。
function normalizeDateExportValue(value, { dateParseOrder = 'auto', excelDateSystem = '1900', looseFallback = true } = {}) {
  if (value === null || value === undefined || value === '') {
    return buildNormalizedDateResult(null, 'yyyy-mm-dd', '');
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const date = new Date(value.getFullYear(), value.getMonth(), value.getDate());
    return buildNormalizedDateResult(
      date,
      'yyyy-mm-dd',
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    );
  }

  const compactDate = dateParseOrder === COMPACT_DATE_TIME_ORDER ? parseCompactDateTime(value) : null;

  if (compactDate) {
    return buildNormalizedDateResult(compactDate, 'yyyy-mm-dd', formatIsoDateValue(compactDate));
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    const serial = resolveExcelSerial(value, excelDateSystem);
    const parsed = serial === null ? null : XLSX.SSF.parse_date_code(serial);

    if (!parsed) {
      return buildNormalizedDateResult(null, 'yyyy-mm-dd', '');
    }

    const date = buildDateObject(parsed.y, parsed.m, parsed.d);
    return buildNormalizedDateResult(
      date,
      'yyyy-mm-dd',
      date ? formatIsoDateValue(date) : ''
    );
  }

  const candidateValue = looseFallback ? stripDateTimeSuffix(value) : stripStrictDateTimeSuffix(value);

  if (!candidateValue) {
    return buildNormalizedDateResult(null, 'yyyy-mm-dd', '');
  }

  // 不回退到 JavaScript Date 时（跨 Sheet 回填的来源日期）英文月份同样严格识别
  const englishMonthDateResult = parseEnglishMonthDateCandidate(candidateValue, { strictMonth: !looseFallback });

  if (englishMonthDateResult) {
    return englishMonthDateResult;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(candidateValue)) {
    const date = buildDateObject(
      candidateValue.slice(0, 4),
      candidateValue.slice(5, 7),
      candidateValue.slice(8, 10)
    );
    return buildNormalizedDateResult(date, 'yyyy-mm-dd', date ? candidateValue : '');
  }

  if (/^\d{4}\/\d{2}\/\d{2}$/.test(candidateValue)) {
    const date = buildDateObject(
      candidateValue.slice(0, 4),
      candidateValue.slice(5, 7),
      candidateValue.slice(8, 10)
    );
    return buildNormalizedDateResult(date, 'yyyy/mm/dd', date ? candidateValue : '');
  }

  if (/^\d{8}$/.test(candidateValue)) {
    const yearFirstDate = buildDateObject(
      candidateValue.slice(0, 4),
      candidateValue.slice(4, 6),
      candidateValue.slice(6, 8)
    );

    if (yearFirstDate) {
      return buildNormalizedDateResult(yearFirstDate, 'yyyymmdd', candidateValue);
    }

    const dayFirstDate = buildDateObject(
      candidateValue.slice(4, 8),
      candidateValue.slice(2, 4),
      candidateValue.slice(0, 2)
    );

    return buildNormalizedDateResult(
      dayFirstDate,
      'yyyy-mm-dd',
      dayFirstDate ? formatIsoDateValue(dayFirstDate) : ''
    );
  }

  const normalizedValue = candidateValue
    .replaceAll('年', '-')
    .replaceAll('月', '-')
    .replaceAll('日', '')
    .replaceAll('/', '-')
    .replaceAll('.', '-');
  let matchedParts = normalizedValue.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);

  if (matchedParts) {
    const date = buildDateObject(matchedParts[1], matchedParts[2], matchedParts[3]);
    return buildNormalizedDateResult(
      date,
      'yyyy-mm-dd',
      date ? formatIsoDateValue(date) : ''
    );
  }

  matchedParts = normalizedValue.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);

  if (matchedParts) {
    const firstDate = dateParseOrder === 'MDY'
      ? buildDateObject(matchedParts[3], matchedParts[1], matchedParts[2])
      : buildDateObject(matchedParts[3], matchedParts[2], matchedParts[1]);
    if (firstDate) {
      return buildNormalizedDateResult(firstDate, 'yyyy-mm-dd', formatIsoDateValue(firstDate));
    }
    const secondDate = dateParseOrder === 'MDY'
      ? buildDateObject(matchedParts[3], matchedParts[2], matchedParts[1])
      : buildDateObject(matchedParts[3], matchedParts[1], matchedParts[2]);
    if (secondDate) {
      return buildNormalizedDateResult(secondDate, 'yyyy-mm-dd', formatIsoDateValue(secondDate));
    }
  }

  matchedParts = normalizedValue.match(/^(\d{1,2})-(\d{1,2})-(\d{2})$/);

  if (matchedParts) {
    const fullYear = `20${matchedParts[3]}`;
    const firstDate = dateParseOrder === 'MDY'
      ? buildDateObject(fullYear, matchedParts[1], matchedParts[2])
      : buildDateObject(fullYear, matchedParts[2], matchedParts[1]);
    if (firstDate) {
      return buildNormalizedDateResult(firstDate, 'yyyy-mm-dd', formatIsoDateValue(firstDate));
    }
    const secondDate = dateParseOrder === 'MDY'
      ? buildDateObject(fullYear, matchedParts[2], matchedParts[1])
      : buildDateObject(fullYear, matchedParts[1], matchedParts[2]);
    if (secondDate) {
      return buildNormalizedDateResult(secondDate, 'yyyy-mm-dd', formatIsoDateValue(secondDate));
    }
  }

  if (/^\d{6}$/.test(normalizedValue)) {
    const fullYear = `20${normalizedValue.slice(0, 2)}`;
    const date = buildDateObject(fullYear, normalizedValue.slice(2, 4), normalizedValue.slice(4, 6));
    return buildNormalizedDateResult(
      date,
      'yyyy-mm-dd',
      date ? formatIsoDateValue(date) : ''
    );
  }

  if (/^\d+$/.test(candidateValue)) {
    const numericCandidate = Number(candidateValue);
    if (Number.isFinite(numericCandidate) && numericCandidate > 365 && numericCandidate < 200000) {
      const serial = resolveExcelSerial(numericCandidate, excelDateSystem);
      if (serial === null) {
        return buildNormalizedDateResult(null, 'yyyy-mm-dd', '');
      }
      const parsed = XLSX.SSF.parse_date_code(serial);
      if (parsed) {
        const date = buildDateObject(parsed.y, parsed.m, parsed.d);
        if (date) {
          return buildNormalizedDateResult(date, 'yyyy-mm-dd', formatIsoDateValue(date));
        }
      }
    }
  }

  const isFallbackCandidate =
    /[年月日]/.test(candidateValue) ||
    /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/.test(candidateValue);

  const fallback = isFallbackCandidate && looseFallback ? new Date(candidateValue) : new Date('invalid');

  if (!Number.isNaN(fallback.getTime())) {
    const date = new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate());
    return buildNormalizedDateResult(
      date,
      'yyyy-mm-dd',
      formatIsoDateValue(date)
    );
  }

  return buildNormalizedDateResult(null, 'yyyy-mm-dd', '');
}

function parseDateValue(value, options = {}) {
  return normalizeDateExportValue(value, options).date;
}

function toExcelSerial(date) {
  const utcValue = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const excelEpoch = Date.UTC(1899, 11, 30);
  return (utcValue - excelEpoch) / 86400000;
}

function inferDateCellFormat(value) {
  const normalizedValue = normalizeCell(value);

  if (/^\d{8}$/.test(normalizedValue)) {
    return 'yyyymmdd';
  }

  if (/^\d{4}\/\d{2}\/\d{2}$/.test(normalizedValue)) {
    return 'yyyy/mm/dd';
  }

  return 'yyyy-mm-dd';
}

// 同步修改：renderer 侧另一份实现位于 src/renderer-dialogs.js 内 createRendererDialogs 的
// looksLikeRegexLiteral / parseRegexLiteral / matchRegexLiteral。两份必须保持行为一致。
// 按团队约定不引入 src/shared/ 公共模块。
const REGEX_LITERAL_PATTERN = /^\/(.+)\/([gimsu]*)$/;

function isRegexLiteral(input) {
  if (typeof input !== 'string') {
    return false;
  }
  return REGEX_LITERAL_PATTERN.test(input);
}

function compileRegexLiteral(input) {
  const match = REGEX_LITERAL_PATTERN.exec(String(input || ''));
  if (!match) {
    throw new Error(`非法的正则表达式字面量：${input}`);
  }
  return new RegExp(match[1], match[2]);
}

function matchAmountSplitConditionValue(rawSourceCell, conditionValue) {
  const trimmedSource = String(rawSourceCell ?? '').trim();
  const trimmedTarget = String(conditionValue ?? '').trim();

  if (isRegexLiteral(trimmedTarget)) {
    let regex;
    try {
      regex = compileRegexLiteral(trimmedTarget);
    } catch (_error) {
      return false;
    }
    return regex.test(trimmedSource);
  }

  return trimmedSource === trimmedTarget;
}

module.exports = {
  buildNormalizedDateResult,
  calculateEndingBalanceFromAmounts,
  classifyNegativeAmountCounterpart,
  compileRegexLiteral,
  convertNegativeAmountPair,
  extractCurrencyAliases,
  formatPlainNumber,
  hasEffectiveAmount,
  inferDateCellFormat,
  isDetailExportAmountRow,
  isZeroAmountText,
  isZeroOrBlankAmount,
  verifyStatementEndingBalance,
  isRegexLiteral,
  loadCurrencyMappings,
  matchAmountSplitConditionValue,
  normalizeCurrencyAlias,
  normalizeDateExportValue,
  parseDateValue,
  parseNumericValue,
  readNegativeAmount,
  resolveCurrencyValue,
  toKnownCurrencyCode,
  roundAmount,
  roundAmountHighPrecision,
  sanitizeAmountValue,
  sanitizeSignedAmountValue,
  splitSignedAmountValue,
  stripDateTimeSuffix,
  sumAmounts,
  toExcelSerial
};
