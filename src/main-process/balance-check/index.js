'use strict';

// v3.2.24「余额校验」模式（spec：changes/v3.2.24/feat/balance-check/spec.md §3.4）。
// 余额账单逐行与「设置 → 余额管理」的记录（balance-seeds 文件）按 账号 + 币种 + 日期 比对；余额管理没有的记录补入，
// 生成方式为「余额账单」；已有记录一律不改。本模块不读原始账单、不弹窗：行由 main.js 按余额账单模板映射后传入。

const { createHash } = require('node:crypto');
const path = require('node:path');
const {
  BALANCE_SEED_GENERATION_METHODS,
  appendMissingBalanceSeedRecords,
  canonicalDecimalText,
  decimalTextOfNumber,
  formatBalanceSeedGenerationMethod,
  getBalanceSeedFilePath,
  isLosslessDecimalText,
  readBalanceSeedRecordsStrict,
  splitTemplateName
} = require('../../backend/balance-seed-store');
const {
  getBalanceAdjustmentFilePath,
  readBalanceAdjustmentsStrict,
  resolveBalanceAdjustment
} = require('../../backend/balance-adjustment-store');
const {
  FileValidationError, isWorksheetWritableText, normalizeCell, parseDateValue, worksheetCellTextLength
} = require('../../backend/file-service');

const BALANCE_CHECK_STATUS = Object.freeze({
  matched: '一致',
  mismatched: '不一致',
  added: '余额管理缺失，已补入',
  invalid: '无法校验'
});

// 与制作网银账单核对期末余额同一容差（normalizers.js verifyStatementEndingBalance）：差额的绝对值小于 0.005 为一致。
const BALANCE_CHECK_TOLERANCE = 0.005;

const BALANCE_CHECK_SHEET_NAME = '余额校验结果';
const BALANCE_CHECK_RESULT_HEADERS = Object.freeze([
  '渠道', '账号', '币种', '日期', '余额账单余额', '余额管理余额', '余额管理生成方式',
  '余额附加值', '差额', '校验结果', '说明', '来源文件', '行号'
]);

// 结果表「行号」一格与说明里引用的行号最多写这么长（Excel 单元格上限 32767 字符）；超出时截断并注明总行数。
const ROW_NUMBER_TEXT_LIMIT = 1000;
// Excel 单元格文本上限（字符数按 UTF-16 码元计，与写出端 SheetJS 的检查一致）
const EXCEL_CELL_TEXT_LIMIT = 32767;

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatDateLabel(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 余额账单的余额只认明确的金额写法：可带正负号、千分位逗号、小数；整体用括号括起表示负数（会计写法）。
// 其余写法（科学计数法 1e3、带币种符号或文字、多个小数点等）不猜，由调用方记为无法校验：
// 明细映射用的清洗（只留数字、小数点和符号）会把 (1,200.50) 读成正数、把 1e3 读成 13，不能用来确定银行原值。
// 余额按数值保存（余额文件的现有格式）：写法合法但数值存不下全部位数时（100000000000000.01 会存成 …00.02）同样不取，
// 否则两个不同的余额会被当成同一个。返回 { value, reason }：reason 为 ''、'format'（写法无法确认）或 'precision'（位数存不下）。
// 直接给出的数值（单元格是数字）超过 15 位有效数字时同样按位数存不下处理：Excel 只保存 15 位，更多位数的数值是原文
//   转换后的结果（工作表里写的 100000000000000.01 读出来已是 …00.02），无法确认原值。
const EXACT_NUMERIC_SIGNIFICANT_DIGITS = 15;

function significantDigitCount(value) {
  return Math.abs(value).toExponential().split('e')[0].replace('.', '').length;
}

function resolveStatementBalance(sourceValue) {
  if (typeof sourceValue === 'number') {
    if (!Number.isFinite(sourceValue)) return { value: null, reason: 'format' };
    if (significantDigitCount(sourceValue) > EXACT_NUMERIC_SIGNIFICANT_DIGITS) return { value: null, reason: 'precision' };
    return { value: sourceValue, reason: '' };
  }
  let text = normalizeCell(sourceValue);
  if (!text) return { value: null, reason: 'format' };
  let negative = false;
  const bracketed = /^[(（]\s*(.*?)\s*[)）]$/.exec(text);
  if (bracketed) {
    negative = true;
    text = bracketed[1];
    if (/^[+-]/.test(text)) return { value: null, reason: 'format' };
  }
  if (!/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(text)) return { value: null, reason: 'format' };
  const plain = text.replaceAll(',', '').replace(/^\+/, '');
  const value = Number(plain);
  if (!Number.isFinite(value)) return { value: null, reason: 'precision' };
  // 数值的十进制写法须与原文相同（规整前导 0、小数末尾的 0 后比较；数值很小时不按指数写法比较）
  if (!isLosslessDecimalText(plain, value)) return { value: null, reason: 'precision' };
  const signed = negative ? -value : value;
  return { value: Object.is(signed, -0) ? 0 : signed, reason: '' };
}

function parseStatementBalance(sourceValue) {
  return resolveStatementBalance(sourceValue).value;
}

// 写进结果表与说明的原文最多这么长（异常单元格可以有三万多个字符；Excel 单元格上限 32767，超出时整份结果写不出来）。
const QUOTED_TEXT_LIMIT = 80;

// 按字符截断：不把一个字符的两个 UTF-16 码元（emoji 等）拆开，拆开后的半个字符写不进 Excel、整份结果导不出来。
function truncateText(value, limit) {
  let end = Math.min(limit, value.length);
  const code = value.charCodeAt(end - 1);
  if (end < value.length && code >= 0xD800 && code <= 0xDBFF) end -= 1;
  return value.slice(0, end);
}

function quoteOriginal(text) {
  const value = String(text === null || text === undefined ? '' : text);
  return value.length <= QUOTED_TEXT_LIMIT ? value : `${truncateText(value, QUOTED_TEXT_LIMIT)}…（共 ${value.length} 个字符）`;
}

// 币种映射表里的英文代码（规整为大写）→ 表里的写法。余额校验的币种必须是表里的代码：只由字母组成的写法（ZZZ、US Dollars、
// 小写 usd）在行映射里原样通过、不查表（见 file-service resolveCurrencyValue），直接使用会放行不存在的币种，
// 小写 usd 还会绕过已有的 USD 记录另补一条。
function buildCurrencyCodeLookup(currencyCodes) {
  const lookup = new Map();
  (Array.isArray(currencyCodes) ? currencyCodes : []).forEach((code) => {
    const text = normalizeCell(code);
    if (text && !lookup.has(text.toUpperCase())) lookup.set(text.toUpperCase(), text.toUpperCase());
  });
  return lookup;
}

// 余额文件在磁盘上的文件名（不含目录）：渠道「A/B-HK」「A:B-London」都写进 A-B.json，是同一个余额文件。
function balanceSeedFileNameOf(ownerName) {
  const bankName = splitTemplateName(ownerName).bankName;
  if (!bankName) return '';
  return path.basename(getBalanceSeedFilePath('', bankName));
}

// 文件名按 Unicode 规整并转小写：Windows、macOS 默认的文件系统不区分大小写，只有大小写或字符写法不同的两个文件名在那里
// 是同一个文件，在区分大小写的文件系统上却是两个。同一批里出现这种情况时无法确定，见 consolidateBalanceStatementRows。
//   转小写不等于文件系统的大小写比较（Σ 转小写是 σ，ς 不变，不区分大小写的卷上 Σ.json 与 ς.json 是同一个文件，Codex 审查
//   第 10 轮）：先转大写再转小写，把同一大写形式的写法归为一类；多归的（如 ß 与 ss）只会多记冲突、按无法校验处理
function balanceSeedFileKeyOf(ownerName) {
  return balanceSeedFileNameOf(ownerName).normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}

function issuesByRowNumber(mappedRows) {
  const byRow = new Map();
  (Array.isArray(mappedRows && mappedRows.issues) ? mappedRows.issues : []).forEach((issue) => {
    if (!issue || !Number.isInteger(Number(issue.rowNumber))) return;
    const rowNumber = Number(issue.rowNumber);
    if (!byRow.has(rowNumber)) byRow.set(rowNumber, new Set());
    byRow.get(rowNumber).add(issue.type);
  });
  return byRow;
}

// 长数字无法核对原值（long-number-unverified）时，各行无法核对的源列映射到的目标字段（rowNumber → Set）。
//   没有目标字段的源列（映射前就读过的列等）不计入：不知道是哪个字段，不当成键无法确认
function longNumberTargetFieldsByRow(mappedRows) {
  const byRow = new Map();
  (Array.isArray(mappedRows && mappedRows.issues) ? mappedRows.issues : []).forEach((issue) => {
    if (!issue || issue.type !== 'long-number-unverified' || !Number.isInteger(Number(issue.rowNumber))) return;
    const rowNumber = Number(issue.rowNumber);
    if (!byRow.has(rowNumber)) byRow.set(rowNumber, new Set());
    (Array.isArray(issue.cells) ? issue.cells : []).forEach((cell) => {
      (cell && Array.isArray(cell.targetFields) ? cell.targetFields : []).forEach((field) => byRow.get(rowNumber).add(normalizeCell(field)));
    });
  });
  return byRow;
}

const UNREADABLE_FIELD_LABELS = Object.freeze({ MerchantId: '账号', Currency: '币种', BillDate: '日期', Balance: '余额' });

// 映射后的行（mappedRows[0] 为目标字段表头，其后每行与 rowMetas 同序）→ 余额账单行。
// 四个字段全空的行（空白行、表尾说明等映射后无内容的行）不计入；其余有问题的行保留并注明原因，不静默丢弃：
// 缺字段、源单元格无法确认（Excel 错误值、没有结果的公式、编码有损、文本型工作簿里拿不到原文的数值）、日期无效、
// 余额写法无法确认或位数存不下、币种不是币种映射表里的代码、按币种取大账号时币种没有维护大账号、长数字无法核对原值。
// currencyCodes：币种映射表的英文代码；传入时币种须是其中之一（不区分大小写），并统一成大写代码。
// resolveOwner（可选，v3.2.31）：模板与别的地区共用时按账号 + 币种给出所属的输出名称 { ownerName } 或原因 { reason }；
//   给出原因的行无法校验（不比对、不补入），不默认归到模板自己的地区。
function extractBalanceStatementRows({ mappedRows, ownerName, fileName, currencyCodes, resolveOwner = null }) {
  const rows = Array.isArray(mappedRows) ? mappedRows : [];
  const header = (rows[0] || []).map((value) => normalizeCell(value));
  const indexOf = (field) => header.indexOf(field);
  const merchantIndex = indexOf('MerchantId');
  const currencyIndex = indexOf('Currency');
  const dateIndex = indexOf('BillDate');
  const balanceIndex = indexOf('Balance');
  const rowMetas = Array.isArray(rows.rowMetas) ? rows.rowMetas : [];
  const rowIssues = issuesByRowNumber(rows);
  const longNumberTargets = longNumberTargetFieldsByRow(rows);
  const currencyLookup = Array.isArray(currencyCodes) ? buildCurrencyCodeLookup(currencyCodes) : null;
  const cell = (row, index) => (index >= 0 ? row[index] : '');
  const result = [];

  rows.slice(1).forEach((row, index) => {
    const meta = rowMetas[index] || null;
    const rowNumber = meta && Number.isInteger(Number(meta.sourceRowNumber)) ? Number(meta.sourceRowNumber) : index + 2;
    const merchantId = normalizeCell(cell(row, merchantIndex));
    let currency = normalizeCell(cell(row, currencyIndex));
    const rawDate = cell(row, dateIndex);
    const invalidDateText = meta ? normalizeCell(meta.invalidBillDateText) : '';
    const dateText = invalidDateText || (rawDate instanceof Date ? formatDateLabel(rawDate) : normalizeCell(rawDate));
    // 余额取源值（清洗前，见 buildMappedRows 的 balanceStatement）；没有源值时（直接传入映射结果）取映射后的值，同一规则解析。
    const sourceBalance = meta && Object.prototype.hasOwnProperty.call(meta, 'sourceBalance')
      ? meta.sourceBalance
      : cell(row, balanceIndex);
    const balanceText = normalizeCell(sourceBalance);
    const unreadableByField = new Map();
    (meta && Array.isArray(meta.unreadableFields) ? meta.unreadableFields : []).forEach((item) => {
      if (item && UNREADABLE_FIELD_LABELS[item.field] && !unreadableByField.has(item.field)) {
        unreadableByField.set(item.field, normalizeCell(item.reason) || '单元格无法读取');
      }
    });
    if (!merchantId && !currency && !dateText && !balanceText && !unreadableByField.size) return;

    const parsedDate = dateText && !invalidDateText ? parseDateValue(rawDate) : null;
    const resolvedBalance = balanceText ? resolveStatementBalance(sourceBalance) : { value: null, reason: '' };
    const balance = resolvedBalance.value;
    const issueTypes = rowIssues.get(rowNumber) || new Set();
    const reasons = [];
    unreadableByField.forEach((reason, field) => reasons.push(`${UNREADABLE_FIELD_LABELS[field]}无法确认：${reason}`));
    if (!merchantId && !unreadableByField.has('MerchantId')) {
      if (issueTypes.has('currency-big-account-unmapped')) {
        reasons.push(currency
          ? `币种「${quoteOriginal(currency)}」未在模板【映射管理】中维护对应的大账号`
          : '币种为空，无法按币种取大账号');
      } else if (issueTypes.has('account-mapping-currency-unmapped')) {
        reasons.push(currency
          ? `网银账单账户号的币种「${quoteOriginal(currency)}」没有在模板【账户映射】中维护`
          : '币种为空，无法按账户映射的币种确定清结算账号');
      } else {
        reasons.push('缺账号');
      }
    }
    if (issueTypes.has('long-number-unverified')) {
      reasons.push('账号等长数字超出可精确读取的位数，无法确认原值（请把该列设为文本格式后重新导入）');
    }
    // 账号含 Excel 工作表写不进的字符（U+FFFF、未配对的代理项）：补入后这个账号出现在任何余额工作簿里都导不出来（Codex 审查第 9 轮）
    if (merchantId && !isWorksheetWritableText(merchantId)) {
      reasons.push('账号含 Excel 工作表写不进的字符（如 U+FFFF），补入后含该账号的余额账单无法导出，请改正账号后重新导入');
    }
    // 账号超过 Excel 单元格上限（32767 个字符，如 CSV 里误映射的长描述列）：补入后余额工作表写不出来（release/v3.2.24 Codex 审查第 1 轮 P2）。
    //   按写出时的文本计算（字面 _xHHHH_ 写出时加保护字符，第 2 轮 P2）
    if (merchantId && worksheetCellTextLength(merchantId) > EXCEL_CELL_TEXT_LIMIT) {
      reasons.push(`账号超过 Excel 单元格上限（${EXCEL_CELL_TEXT_LIMIT} 个字符），补入后含该账号的余额账单无法导出，请检查账号列的映射后重新导入`);
    }
    // 账号、币种、日期是否都已确认（无法校验的行只有这三项都确认时才挡住同键的其他行，见 consolidateBalanceStatementRows）。
    //   无法核对原值的长数字映射到这三个字段之一时（舍入后的账号），键同样无法确认（Codex 审查第 7 轮）
    const longNumberFields = longNumberTargets.get(rowNumber) || new Set();
    let keyConfirmed = !['MerchantId', 'Currency', 'BillDate'].some((field) => unreadableByField.has(field) || longNumberFields.has(field));
    if (!unreadableByField.has('Currency')) {
      if (!currency) {
        reasons.push('缺币种');
      } else if (issueTypes.has('currency-unmapped')) {
        keyConfirmed = false;
        reasons.push(`币种「${quoteOriginal(currency)}」未在币种映射表中匹配到唯一币种`);
      } else if (currencyLookup) {
        const code = currencyLookup.get(currency.toUpperCase());
        if (code) currency = code;
        else {
          keyConfirmed = false;
          reasons.push(`币种「${quoteOriginal(currency)}」不是币种映射表里的币种代码`);
        }
      }
    }
    if (!parsedDate && !unreadableByField.has('BillDate')) {
      reasons.push(dateText ? `日期无效（原文「${quoteOriginal(dateText)}」）` : '缺日期');
    }
    if (balance === null && !unreadableByField.has('Balance')) {
      if (!balanceText) reasons.push('缺余额');
      else if (resolvedBalance.reason === 'precision') reasons.push(`余额超出可精确保存的位数（原文「${quoteOriginal(balanceText)}」）`);
      else reasons.push(`余额写法无法确认（原文「${quoteOriginal(balanceText)}」）`);
    }

    const owner = resolveOwner && merchantId && currency ? resolveOwner(merchantId, currency) : null;
    if (owner && owner.reason) reasons.push(owner.reason);

    result.push({
      ownerName: normalizeCell((owner && owner.ownerName) || ownerName),
      fileName: normalizeCell(fileName),
      rowNumber,
      merchantId,
      // 映射前的源账号（经账户映射换成别的账号时与 merchantId 不同），只用于日志脱敏
      sourceMerchantId: meta ? normalizeCell(meta.sourceMerchantId) : '',
      sourceMerchantIdText: meta ? normalizeCell(meta.sourceMerchantIdText) : '',
      currency,
      billDate: parsedDate ? formatDateLabel(parsedDate) : dateText,
      balance,
      balanceText,
      invalidReason: reasons.join('、')
    });
    // 不可枚举：只供合并时判断是否挡住同键的行，不进结果
    Object.defineProperty(result[result.length - 1], 'keyConfirmed', { value: keyConfirmed && Boolean(parsedDate), enumerable: false });
  });

  return result;
}

// 行号：连续的压成区间（5-7），多个文件时按文件分列；过长时截断并注明总行数，保证结果表总能写出。
function formatRowNumbers(rows) {
  const byFile = new Map();
  rows.forEach((row) => {
    if (!byFile.has(row.fileName)) byFile.set(row.fileName, []);
    byFile.get(row.fileName).push(Number(row.rowNumber));
  });
  const rangesOf = (numbers) => {
    const sorted = Array.from(new Set(numbers)).sort((left, right) => left - right);
    const parts = [];
    let start = null;
    let previous = null;
    sorted.forEach((value) => {
      if (start !== null && value === previous + 1) {
        previous = value;
        return;
      }
      if (start !== null) parts.push(start === previous ? String(start) : `${start}-${previous}`);
      start = value;
      previous = value;
    });
    if (start !== null) parts.push(start === previous ? String(start) : `${start}-${previous}`);
    return parts.join('、');
  };
  const text = byFile.size > 1
    ? Array.from(byFile, ([fileName, numbers]) => `${fileName}:${rangesOf(numbers)}`).join('；')
    : rangesOf(rows.map((row) => Number(row.rowNumber)));
  if (text.length <= ROW_NUMBER_TEXT_LIMIT) return text;
  return `${truncateText(text, ROW_NUMBER_TEXT_LIMIT)}…（共 ${rows.length} 行）`;
}

function sourceOf(rows) {
  const fileNames = [];
  rows.forEach((row) => {
    if (row.fileName && !fileNames.includes(row.fileName)) fileNames.push(row.fileName);
  });
  return { fileName: fileNames.join('、'), rowNumber: formatRowNumbers(rows) };
}

function baseItem(row, rows) {
  return {
    ownerName: row.ownerName,
    bankName: splitTemplateName(row.ownerName).bankName,
    seedFileKey: balanceSeedFileKeyOf(row.ownerName),
    merchantId: row.merchantId,
    currency: row.currency,
    billDate: row.billDate,
    statementBalance: row.balance,
    ...sourceOf(rows)
  };
}

// 同一余额文件 + 账号 + 币种 + 日期 的多行：余额数值完全相同才合并为一条；有任何不同则各行都记为无法校验，不比对、不写入。
// （这里不用校验容差：100 与 100.004 合并后补入哪一个取决于行的先后顺序。）
// 同一批里两个渠道的余额文件名只有大小写或字符写法不同（Bank.json / BANK.json）时，这些行都记为无法校验：在区分大小写的
// 文件系统上它们是两个文件，按同一个文件读写会把余额写进另一家银行的文件；分开导入时各按自己的文件读写，两种文件系统上都对。
function consolidateBalanceStatementRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ownersByFileNameByKey = new Map();
  list.forEach((row) => {
    const key = balanceSeedFileKeyOf(row.ownerName);
    if (!key) return;
    if (!ownersByFileNameByKey.has(key)) ownersByFileNameByKey.set(key, new Map());
    const ownersByFileName = ownersByFileNameByKey.get(key);
    const seedFileName = balanceSeedFileNameOf(row.ownerName);
    if (!ownersByFileName.has(seedFileName)) ownersByFileName.set(seedFileName, row.ownerName);
  });
  const fileNameConflictOf = (row) => {
    const ownersByFileName = ownersByFileNameByKey.get(balanceSeedFileKeyOf(row.ownerName));
    if (!ownersByFileName || ownersByFileName.size < 2) return '';
    return `渠道${Array.from(ownersByFileName.values(), (name) => `「${quoteOriginal(name)}」`).join('')}的余额文件名只有大小写或字符写法不同`
      + `（${Array.from(ownersByFileName.keys(), quoteOriginal).join('、')}），无法确定是不是同一份余额文件，请按渠道分开导入校验`;
  };

  // 保持首次出现的顺序：无效行原位保留，同键的行归到首行的位置。
  const ordered = [];
  const groups = new Map();
  // 无法校验的行里账号、币种、日期齐全且都已确认的：同键的其他行也不能补入（这一行的余额没读出来，不知道与它们是否相同）。
  //   币种、账号或日期本身无法确认的行（Excel 错误值、不是币种代码等，显示的可能是兜底币种）不挡：与缺币种的行一样，
  //   它不知道属于哪一个键（extractBalanceStatementRows 的 keyConfirmed；直接传入、没有该标记的行按已确认处理）
  const invalidRowsByKey = new Map();
  const keyOf = (row) => JSON.stringify([balanceSeedFileKeyOf(row.ownerName), row.merchantId, row.currency, row.billDate]);

  list.forEach((row) => {
    const invalidReason = [row.invalidReason, fileNameConflictOf(row)].filter(Boolean).join('、');
    if (invalidReason) {
      ordered.push({
        item: {
          ...baseItem(row, [row]),
          statementBalance: row.balance === null ? row.balanceText : row.balance,
          invalidReason
        }
      });
      if (row.merchantId && row.currency && row.billDate && row.keyConfirmed !== false) {
        if (!invalidRowsByKey.has(keyOf(row))) invalidRowsByKey.set(keyOf(row), []);
        invalidRowsByKey.get(keyOf(row)).push(row);
      }
      return;
    }
    const key = keyOf(row);
    let group = groups.get(key);
    if (!group) {
      group = { rows: [] };
      groups.set(key, group);
      ordered.push(group);
    }
    group.rows.push(row);
  });

  const result = [];
  ordered.forEach((entry) => {
    if (entry.item) {
      result.push(entry.item);
      return;
    }
    const [first] = entry.rows;
    const unconfirmedRows = invalidRowsByKey.get(keyOf(first));
    if (unconfirmedRows) {
      const unconfirmed = sourceOf(unconfirmedRows).rowNumber;
      entry.rows.forEach((row) => {
        result.push({
          ...baseItem(row, [row]),
          invalidReason: `余额账单内同一账号、币种、日期另有无法确认的行（第 ${unconfirmed} 行），无法确定以哪个余额为准`
        });
      });
      return;
    }
    // 同一余额文件的同一键出现在多个渠道的余额账单里（「Bank - UK」「Bank-US」写进同一个 Bank.json）：补入记录的归属渠道、
    //   旧记录扣回哪个渠道的余额附加值都随渠道不同，合并成一条时结论会取决于文件顺序（Codex 审查第 7 轮），都记为无法校验
    const ownerNames = Array.from(new Set(entry.rows.map((row) => row.ownerName)));
    if (ownerNames.length > 1) {
      const owners = ownerNames.map((name) => `「${quoteOriginal(name)}」`).join('');
      entry.rows.forEach((row) => {
        result.push({
          ...baseItem(row, [row]),
          invalidReason: `同一账号、币种、日期出现在渠道${owners}的余额账单里，这些渠道共用同一个余额文件，无法确定归属渠道`
            + '（补入记录的归属与扣回的余额附加值都随渠道不同），请按渠道分开导入校验'
        });
      });
      return;
    }
    if (entry.rows.every((row) => row.balance === first.balance)) {
      result.push(baseItem(first, entry.rows));
      return;
    }
    const conflictRows = sourceOf(entry.rows).rowNumber;
    entry.rows.forEach((row) => {
      result.push({
        ...baseItem(row, [row]),
        invalidReason: `余额账单内不一致：同一账号、币种、日期有多个不同余额（第 ${conflictRows} 行）`
      });
    });
  });
  return result;
}

// 余额文件按 账号 + 币种 + 日期 建索引（每个文件只建一次）。同一键有多条记录时（余额管理按 BALANCE_SEED_DUPLICATE 处理的
// 同一种数据）无法确定按哪一条比对：结果不该取决于文件里的先后顺序，记为无法校验。
// 币种按大写比较（release/v3.2.24 Codex 审查第 2 轮 P1 ⚠️ 资金口径）：制作网银账单保留源币种的写法（如 usd），余额账单的币种
//   已换成币种映射表的代码（USD）；按原样比较会把已有的 usd 记录当成缺失再补一条 USD、漏报差额。usd、USD 两条并存时按重复记录处理
function seedKeyOf(record) {
  return JSON.stringify([record.merchantId, String(record.currency ?? '').toUpperCase(), record.billDate]);
}

// 余额文件里日期不是 YYYY-MM-DD 的记录（手改或旧版本留下，如 2026/11/28）：按原文建索引查不到同一天，比对时会当成缺失再补一条、
//   漏报差额（release/v3.2.24 Codex 审查第 7 轮 P2 ⚠️ 资金口径）。能无歧义换算的记下换算后的日期，换算不了的日期记为空（无法确定
//   是哪一天）。按 账号 + 币种（大写）归类
const CANONICAL_SEED_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
function irregularSeedDateOf(billDate) {
  const text = String(billDate ?? '').trim();
  if (CANONICAL_SEED_DATE_PATTERN.test(text)) return null;
  const match = text.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/);
  const [year, month, day] = match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 0];
  const parsed = new Date(Date.UTC(year, month - 1, day));
  const valid = match && parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
  return { text, date: valid ? `${match[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` : '' };
}

function indexIrregularSeedDates(seedRecords) {
  const byAccount = new Map();
  (Array.isArray(seedRecords) ? seedRecords : []).forEach((record) => {
    const irregular = irregularSeedDateOf(record.billDate);
    if (!irregular) return;
    const key = JSON.stringify([record.merchantId, String(record.currency ?? '').toUpperCase()]);
    if (!byAccount.has(key)) byAccount.set(key, []);
    byAccount.get(key).push(irregular);
  });
  return byAccount;
}

function indexSeedRecords(seedRecords) {
  const index = new Map();
  (Array.isArray(seedRecords) ? seedRecords : []).forEach((record) => {
    const key = seedKeyOf(record);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(record);
  });
  return index;
}

// 十进制精确加减（可比余额与差额）：按各数值的十进制写法（decimalTextOfNumber）换成整数运算，不经二进制浮点——
//   余额账单、余额文件里的余额都已确认按原值保存（见 resolveStatementBalance、readBalanceSeedRecordsStrict），差额按这些
//   十进制数计算后再判断是否在容差内（浮点运算会把 1.0049999999999 − 1 算成 0.005）。返回规整的十进制写法。
function scaledDecimalOf(value) {
  const text = decimalTextOfNumber(value);
  if (text === null) throw new TypeError('余额不是有限数值');
  const negative = text.startsWith('-');
  const [integer, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const units = BigInt(`${integer}${fraction}`);
  return { units: negative ? -units : units, scale: fraction.length };
}

function addDecimals(values) {
  const parts = values.map(({ value, sign }) => ({ ...scaledDecimalOf(value), sign }));
  // 逐项取最大值：不把各项展开成 Math.max 的参数（一个账户一天几万笔交易相加时会超出参数个数上限）
  const scale = parts.reduce((max, part) => (part.scale > max ? part.scale : max), 0);
  const units = parts.reduce((total, part) => {
    const aligned = part.units * (10n ** BigInt(scale - part.scale));
    return part.sign < 0 ? total - aligned : total + aligned;
  }, 0n);
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const text = scale ? `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}` : digits;
  return {
    text: canonicalDecimalText(negative ? `-${text}` : text),
    // |差额| < 0.005 ⇔ |units| × 1000 < 5 × 10^scale
    withinTolerance: (negative ? -units : units) * 1000n < 5n * (10n ** BigInt(scale))
  };
}

// 记录写入时所用的余额附加值文件按记录的归属名（templateName，生成时写入的渠道名 / 模板名）确定：余额文件按银行段规整
//   空白后命名（「Bank - UK」「Bank-US」都写进 Bank.json），余额附加值文件不规整（分别是 Bank-.json、Bank.json），同一个余额文件
//   里的记录可能来自附加值文件不同的渠道。没有归属名的旧记录按本次导入的渠道。
function adjustmentBankNameOf(seed, item) {
  const ownerName = normalizeCell(seed && seed.templateName);
  return ownerName ? splitTemplateName(ownerName).bankName : item.bankName;
}

function includesBalanceAdjustment(seed) {
  const method = normalizeCell(seed.generationMethod);
  return method === BALANCE_SEED_GENERATION_METHODS.statement || method === BALANCE_SEED_GENERATION_METHODS.calculated;
}

// 生成的记录（账单里的余额 / 通过发生额计算）存的是输出值，已含截至该日的余额附加值：先扣回，按银行原值比对。
// 人工录入、余额账单存的就是银行原值。与 statement-generation-business.js statementSeedOriginalBalance 同口径。
function comparableSeedBalance(seed, balanceAdjustments) {
  if (!includesBalanceAdjustment(seed)) return { comparable: seed.endBalance, adjustment: null };
  const adjustment = resolveBalanceAdjustment(Array.isArray(balanceAdjustments) ? balanceAdjustments : [], {
    merchantId: seed.merchantId,
    currency: seed.currency,
    dateLabel: seed.billDate
  });
  if (!adjustment) return { comparable: seed.endBalance, adjustment: 0 };
  // comparableText：扣回后的精确十进制写法（说明里原样写出，不转回数值：1000000000000000 − 0.01 写 999999999999999.99）
  const comparableText = addDecimals([{ value: seed.endBalance, sign: 1 }, { value: adjustment, sign: -1 }]).text;
  return {
    comparable: Number(comparableText),
    comparableText,
    comparableParts: [{ value: seed.endBalance, sign: 1 }, { value: adjustment, sign: -1 }],
    adjustment
  };
}

// 差额 = 余额账单余额 − 可比余额，原样写出（判为一致时也不改成 0，结果表里的数字对得上两列余额）。精确差额能无损写成
//   Excel 数值（往返一致、不超过 15 位有效数字）时为数值，否则为精确的十进制文本（如 1000000000000000 − 0.01 写出
//   999999999999999.99，不写成舍入后的 1000000000000000）。
// adjustmentOwnerName：扣回所用的余额附加值来自另一个渠道（记录的归属）时写进说明。
// 「通过发生额计算」的记录：生成时余额附加值按分取整、逐日叠加增量（statement-generation-business.js deriveBalanceRecords），
//   截至该日的附加值里有超过两位小数的，实际叠加的金额与累计额不同、也无法从记录还原（Codex 审查第 7、8 轮）
function hasSubCentAdjustment(seed, balanceAdjustments) {
  return (Array.isArray(balanceAdjustments) ? balanceAdjustments : []).some((record) => {
    if (record.merchantId !== seed.merchantId || record.currency !== seed.currency || record.effectiveDate > seed.billDate) return false;
    const text = decimalTextOfNumber(Number(record.adjustmentValue));
    return text === null || (text.split('.')[1] || '').length > 2;
  });
}

function compareWithSeed(item, seed, balanceAdjustments, { adjustmentOwnerName = '' } = {}) {
  if (normalizeCell(seed.generationMethod) === BALANCE_SEED_GENERATION_METHODS.calculated && hasSubCentAdjustment(seed, balanceAdjustments)) {
    return {
      ...invalidResult({
        ...item,
        invalidReason: '余额管理里这条记录是「通过发生额计算」生成的，生成时余额附加值按分取整逐日叠加；截至该日的余额附加值有超过两位小数的，'
          + '无法还原实际叠加的金额，不比对'
      }),
      seedBalance: seed.endBalance,
      seedGenerationMethod: formatBalanceSeedGenerationMethod(seed.generationMethod)
    };
  }
  const { comparable, comparableText, comparableParts, adjustment } = comparableSeedBalance(seed, balanceAdjustments);
  const difference = addDecimals([
    { value: item.statementBalance, sign: 1 },
    ...(comparableParts || [{ value: comparable, sign: 1 }]).map((part) => ({ ...part, sign: -part.sign }))
  ]);
  const ownerNote = adjustment && adjustmentOwnerName ? `（按该记录归属「${quoteOriginal(adjustmentOwnerName)}」的余额附加值）` : '';
  return {
    ...item,
    status: difference.withinTolerance ? BALANCE_CHECK_STATUS.matched : BALANCE_CHECK_STATUS.mismatched,
    seedBalance: seed.endBalance,
    seedGenerationMethod: formatBalanceSeedGenerationMethod(seed.generationMethod),
    adjustment,
    difference: exactDifferenceValue(difference.text),
    note: adjustment
      ? `余额管理余额已含余额附加值 ${adjustment}${ownerNote}，按扣回后的 ${comparableText || comparable} 比对`
      : ''
  };
}

// 银行原值与余额管理里一条记录是否一致（v3.2.25 余额管理【导入余额】判断“相同 / 替换”用）：与 compareWithSeed 同一算法——
//   生成的记录先扣回截至其日期的余额附加值，差额按十进制精确计算，|差额| < 0.005 为一致。
function bankBalanceMatchesSeed(bankBalance, seed, balanceAdjustments) {
  return createSeedBalanceMatcher(seed, balanceAdjustments)(bankBalance);
}

// 同一条记录要与多个银行原值逐个比较时（明细+余额账单的银行文件按交易列出余额）：扣回的余额附加值只算一次，
//   比较口径与 bankBalanceMatchesSeed 相同（release/v3.2.27 集成审查第 2 轮 P2：逐笔重算截至当日的附加值，几万笔时卡住主进程）
function createSeedBalanceMatcher(seed, balanceAdjustments) {
  const { comparable, comparableParts } = comparableSeedBalance(seed, balanceAdjustments);
  const subtracted = (comparableParts || [{ value: comparable, sign: 1 }]).map((part) => ({ ...part, sign: -part.sign }));
  return (bankBalance) => addDecimals([{ value: bankBalance, sign: 1 }, ...subtracted]).withinTolerance;
}

function exactDifferenceValue(text) {
  const value = Number(text);
  return isLosslessDecimalText(text, value) && significantDigitCount(value) <= 15 ? value : text;
}

function invalidResult(item) {
  return {
    ...item,
    status: BALANCE_CHECK_STATUS.invalid,
    seedBalance: null,
    seedGenerationMethod: '',
    adjustment: null,
    difference: null,
    note: item.invalidReason
  };
}

// items：consolidateBalanceStatementRows 的结果。返回 { results, written, backupLeftPaths }：results 与 items 同序；written 为
// 本次补入的记录；backupLeftPaths 为余额已写完、补入前备份没能删除的路径（下次运行前须由用户处理）。
// 分两步：先读（每个余额文件、每家银行的余额附加值各读一次，均为无损读取——文件损坏或有读不出来的记录即报错，此时还
// 没有任何写入）并比对已有记录；再按余额文件把缺失的记录一次补入（不覆盖，整份文件读一次、写一次）。
// 扣回的余额附加值按记录的归属渠道取（adjustmentBankNameOf）。
function runBalanceCheck({
  items,
  storageRoot,
  readSeeds = readBalanceSeedRecordsStrict,
  readAdjustments = readBalanceAdjustmentsStrict,
  appendMissingSeeds = appendMissingBalanceSeedRecords
}) {
  const list = Array.isArray(items) ? items : [];
  // 结果只写一个工作表：条数超过单表能写出的行数（含表头）时在读取、补入之前拒绝，不出现「已补入、结果表却缺行」
  if (list.length > BALANCE_CHECK_RESULT_ROW_LIMIT) {
    throw new FileValidationError(
      'BALANCE_CHECK_TOO_MANY_ROWS',
      `本次余额账单合并后共 ${list.length} 条，超过结果工作表能写出的 ${BALANCE_CHECK_RESULT_ROW_LIMIT} 条，本次没有比对、也没有写入余额；请分批导入后再点击【开始运行】`
    );
  }
  const seedCache = new Map();
  const adjustmentCache = new Map();
  const fileKeyOf = (item) => item.seedFileKey || balanceSeedFileKeyOf(item.ownerName);
  const seedFileOf = (item) => {
    const key = fileKeyOf(item);
    if (!seedCache.has(key)) {
      const records = readSeeds(storageRoot, item.bankName);
      seedCache.set(key, { index: indexSeedRecords(records), irregularDates: indexIrregularSeedDates(records) });
    }
    return seedCache.get(key);
  };
  const seedIndexOf = (item) => seedFileOf(item).index;
  const irregularDatesOf = (item) => (
    seedFileOf(item).irregularDates.get(JSON.stringify([item.merchantId, String(item.currency ?? '').toUpperCase()])) || []
  );
  // 同一个余额附加值文件只读一次（不同写法的银行段可能是同一个文件）
  const adjustmentsOf = (bankName) => {
    const key = getBalanceAdjustmentFilePath('', bankName);
    if (!adjustmentCache.has(key)) adjustmentCache.set(key, readAdjustments(storageRoot, bankName));
    return adjustmentCache.get(key);
  };
  const compareWithOwnedAdjustments = (item, seed) => {
    if (!includesBalanceAdjustment(seed)) return compareWithSeed(item, seed, []);
    const bankName = adjustmentBankNameOf(seed, item);
    const otherOwner = getBalanceAdjustmentFilePath('', bankName) !== getBalanceAdjustmentFilePath('', item.bankName);
    return compareWithSeed(item, seed, adjustmentsOf(bankName), {
      adjustmentOwnerName: otherOwner ? normalizeCell(seed.templateName) : ''
    });
  };

  const results = new Array(list.length);
  const seedFileNameByKey = new Map();
  const pendingByFile = new Map();
  list.forEach((item, index) => {
    if (item.invalidReason) {
      results[index] = invalidResult(item);
      return;
    }
    if (!item.bankName) {
      results[index] = invalidResult({ ...item, invalidReason: '渠道名称为空，无法确定余额文件' });
      return;
    }
    // 同一文件键下只按一个文件名读写（consolidateBalanceStatementRows 已把文件名只有大小写不同的行记为无法校验；这里兜底）
    const seedFileName = balanceSeedFileNameOf(item.ownerName);
    if (!seedFileNameByKey.has(fileKeyOf(item))) seedFileNameByKey.set(fileKeyOf(item), seedFileName);
    if (seedFileNameByKey.get(fileKeyOf(item)) !== seedFileName) {
      results[index] = invalidResult({
        ...item,
        invalidReason: `余额文件名「${quoteOriginal(seedFileName)}」与本批另一个渠道的只有大小写或字符写法不同，无法确定是不是同一份余额文件，请按渠道分开导入校验`
      });
      return;
    }
    // 余额附加值在写入前读好：补入时若发现记录已存在要改按已有记录比对，不能到那时才发现附加值文件读不了。
    adjustmentsOf(item.bankName);
    const existing = seedIndexOf(item).get(seedKeyOf(item)) || [];
    // 该账号有日期写法不规范的记录：换算后是同一天的，与按原文查到的记录一起算重复；换算不了的，无法确定是不是同一天，不补入
    const irregularDates = irregularDatesOf(item)
      .filter(({ date }) => date === item.billDate || (!date && existing.length === 0));
    if (irregularDates.length) {
      results[index] = invalidResult({ ...item, invalidReason: irregularSeedDateReason(irregularDates, existing.length, item) });
      return;
    }
    if (existing.length > 1) {
      results[index] = invalidResult({ ...item, invalidReason: duplicateSeedReason(existing, item) });
      return;
    }
    if (existing.length === 1) {
      results[index] = compareWithOwnedAdjustments(item, existing[0]);
      return;
    }
    // 补入沿用该账号已有记录的币种写法，有多种大小写写法时不补入：都由写入前重读到的文件确定（appendMissingBalanceSeedRecords
    //   的 spellingConflicts）。初读看到多种写法就移出批次，会在读取比对之后别处已整理成一种写法时漏补（Codex 审查第 7 轮 P2）
    const key = fileKeyOf(item);
    if (!pendingByFile.has(key)) pendingByFile.set(key, { bankName: item.bankName, entries: [] });
    // 传余额账单的币种代码：写法由写入前重读到的文件确定（appendMissingBalanceSeedRecords），初读之后该账号的旧记录被删掉时
    //   写代码本身，不沿用初读时的写法（release/v3.2.24 Codex 审查第 6 轮 P2）
    pendingByFile.get(key).entries.push({ index, item, currency: item.currency });
  });

  // 某个余额文件写入失败时，此前已写完的文件不回滚（各文件独立、重跑幂等）：随错误带出，调用方照常写活动日志。
  const written = [];
  const backupLeftPaths = [];
  try {
    pendingByFile.forEach(({ bankName, entries }) => {
      const outcome = appendMissingSeeds(storageRoot, bankName, entries.map(({ index, item, currency }) => ({
        index,
        templateName: item.ownerName,
        merchantId: item.merchantId,
        currency,
        billDate: item.billDate,
        endBalance: item.statementBalance
      })), { generationMethod: BALANCE_SEED_GENERATION_METHODS.balanceStatement });
      const spellingConflicts = outcome && Array.isArray(outcome.spellingConflicts) ? outcome.spellingConflicts : [];
      if (!outcome || !Array.isArray(outcome.written) || !Array.isArray(outcome.existing)
        || outcome.written.length + outcome.existing.length + spellingConflicts.length !== entries.length) {
        throw new Error('余额写入失败：余额文件返回了无法识别的结果');
      }
      if (outcome.backupLeftPath) backupLeftPaths.push(outcome.backupLeftPath);
      outcome.written.forEach(({ incoming, record }) => {
        const item = list[incoming.index];
        written.push({ ...record, ownerName: item.ownerName });
        results[incoming.index] = {
          ...item,
          status: BALANCE_CHECK_STATUS.added,
          seedBalance: null,
          seedGenerationMethod: '',
          adjustment: null,
          difference: null,
          // 写入的币种沿用了该账号已有的写法（与余额账单的币种代码只差大小写）：写明实际写入的写法，便于在余额管理中按原文查找
          //   （release/v3.2.24 Codex 审查第 5 轮 P3）
          note: `已按余额账单补入余额管理，生成方式为「${BALANCE_SEED_GENERATION_METHODS.balanceStatement}」`
            + (record && record.currency !== item.currency
              ? `；币种按余额管理中该账号已有的写法「${quoteOriginal(record.currency)}」写入` : '')
        };
      });
      // 写入时重读到的文件里该账号已有多种币种写法（读取比对之后被别处写入）：与初读时一样不补入
      spellingConflicts.forEach(({ incoming, spellings }) => {
        results[incoming.index] = invalidResult({ ...list[incoming.index], invalidReason: currencySpellingConflictReason(spellings) });
      });
      // 读取比对之后被别处写入了同一条：不覆盖，按现有记录比对。此时可能已写过别的文件，记录归属的余额附加值读不了时
      //   只把这一条记为无法校验，不中断（已写入的记录照常报告）。
      outcome.existing.forEach(({ incoming, record, recordCount, records }) => {
        const item = list[incoming.index];
        // 补入时重读到的文件里同键有多条（读取比对之后被换成了含重复记录的版本）：与初读时一样按重复记录处理
        if (Number(recordCount) > 1) {
          results[incoming.index] = invalidResult({
            ...item, invalidReason: duplicateSeedReason(Array.isArray(records) ? records : Number(recordCount), item)
          });
          return;
        }
        try {
          results[incoming.index] = compareWithOwnedAdjustments(item, record);
        } catch (error) {
          results[incoming.index] = invalidResult({
            ...item,
            invalidReason: `余额管理中已有该记录（运行期间写入），但其归属渠道的余额附加值无法读取，无法比对：${normalizeCell(error && error.message)}`
          });
        }
      });
    });
  } catch (error) {
    if (error && typeof error === 'object') {
      error.balanceCheckWritten = written;
      error.balanceCheckBackupLeftPaths = backupLeftPaths;
    }
    throw error;
  }

  return { results, written, backupLeftPaths };
}

// Excel 单个工作表最多 1048576 行，结果表首行为表头
const BALANCE_CHECK_RESULT_ROW_LIMIT = 1048575;

// 「设置 → 余额管理」的修改、删除遇到同键多条记录会拒绝（BALANCE_SEED_DUPLICATE），不能在页面上处理：指向余额文件本身（Codex 审查第 7 轮）。
//   recordsOrCount 为同键的记录（或条数）。币种写法只差大小写（usd 与 USD）的不是重复记录：制作网银账单按写法区分账户，两条可能
//   分别是两个账户的有效余额，不提示删除（release/v3.2.24 Codex 审查第 5 轮 P1 ⚠️ 资金口径）
function duplicateSeedReason(recordsOrCount, item) {
  const records = Array.isArray(recordsOrCount) ? recordsOrCount : null;
  const count = records ? records.length : recordsOrCount;
  const spellings = records ? [...new Set(records.map((record) => String(record && record.currency != null ? record.currency : '')))] : [];
  if (spellings.length > 1) {
    return `余额管理中该账号、日期有 ${count} 条币种写法不同的记录（${spellings.map(quoteOriginal).join(' / ')}）。制作网银账单按币种写法区分账户，`
      + '这些记录可能分别是不同账户的余额，余额校验无法确定按哪一条比对，不补入、不比对；请在「设置 → 余额管理」中核对，不要为本次校验删除其中的记录';
  }
  const fileName = item && item.ownerName ? balanceSeedFileNameOf(item.ownerName) : '';
  return `余额管理中该账号、币种、日期有 ${count} 条记录，无法确定按哪一条比对；「设置 → 余额管理」不能修改或删除重复的记录，`
    + `请先备份数据目录 balance-seeds 文件夹里的余额文件${fileName ? `「${quoteOriginal(fileName)}」` : ''}，用文本编辑器删掉多余的一条后重新运行`;
}

// 日期写法不规范的记录：制作网银账单按 YYYY-MM-DD 取余额，用不到这条记录；余额校验不按它比对、也不再补一条（会与它同一天重复），
//   提示把余额文件里的日期改成标准写法
function irregularSeedDateReason(irregularDates, exactCount, item) {
  const texts = Array.from(new Set(irregularDates.map(({ text }) => text)));
  const quoted = `${texts.slice(0, 3).map((text) => `「${quoteOriginal(text)}」`).join('、')}${texts.length > 3 ? ' 等' : ''}`;
  const fileName = item && item.ownerName ? balanceSeedFileNameOf(item.ownerName) : '';
  const fix = `请先备份数据目录 balance-seeds 文件夹里的余额文件${fileName ? `「${quoteOriginal(fileName)}」` : ''}，用文本编辑器`;
  if (!irregularDates.some(({ date }) => date)) {
    return `余额管理中该账号、币种有日期无法识别的记录（${quoted}），无法确认是不是这一天，没有补入；`
      + `${fix}把这些记录的日期改成「2026-11-28」这样的写法后重新运行`;
  }
  return exactCount
    ? `余额管理中该账号、币种这一天另有日期写成${quoted}的记录，与日期按标准写法的记录重复，无法确定按哪一条比对，没有比对也没有补入；`
      + `${fix}删掉多余的一条后重新运行`
    : `余额管理中该账号、币种这一天的记录日期写成了${quoted}，制作网银账单取不到这条记录；余额校验没有比对，也没有再补一条；`
      + `${fix}把日期改成「${quoteOriginal(item && item.billDate)}」后重新运行`;
}

// 余额管理中该账号的币种已有多种大小写写法：制作网银账单按写法区分账户，无法确定补入时用哪一种（release/v3.2.24 Codex 审查第 4 轮）
function currencySpellingConflictReason(spellings) {
  return `余额管理中该账号的币种有多种大小写写法（${spellings.map(quoteOriginal).join(' / ')}），制作网银账单按写法区分账户，`
    + '无法确定补入时用哪一种；请先在「设置 → 余额管理」中核对后重新运行';
}

function summarizeBalanceCheckResults(results) {
  const summary = { total: 0, matched: 0, mismatched: 0, added: 0, invalid: 0 };
  (Array.isArray(results) ? results : []).forEach((result) => {
    summary.total += 1;
    if (result.status === BALANCE_CHECK_STATUS.matched) summary.matched += 1;
    else if (result.status === BALANCE_CHECK_STATUS.mismatched) summary.mismatched += 1;
    else if (result.status === BALANCE_CHECK_STATUS.added) summary.added += 1;
    else summary.invalid += 1;
  });
  return summary;
}

function formatBalanceCheckSummary(summary) {
  return `共 ${summary.total} 条：一致 ${summary.matched}，不一致 ${summary.mismatched}，`
    + `缺失已补入 ${summary.added}，无法校验 ${summary.invalid}`;
}

function blankIfNull(value) {
  return value === null || value === undefined ? '' : value;
}

// 写进结果表的文本最多这么长（Excel 单元格上限 32767 个字符，超出时整份结果都写不出来）；超出时截断并注明。
const RESULT_CELL_TEXT_LIMIT = 2000;

// Excel 工作表写不进的字符（未配对的代理项、U+FFFE / U+FFFF，见 isWorksheetWritableText）：换成可识别的 [U+FFFF] 写法，
//   一行里的异常字符不让整份结果写不出来（这些行本身已记为无法校验，原文的其余部分照常写出）
const UNWRITABLE_RESULT_CHARACTER = /[\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function capCellText(value) {
  if (typeof value !== 'string') return value;
  const capped = value.length <= RESULT_CELL_TEXT_LIMIT
    ? value
    : `${truncateText(value, RESULT_CELL_TEXT_LIMIT)}…（已截断，共 ${value.length} 个字符）`;
  return capped.replace(UNWRITABLE_RESULT_CHARACTER, (character) => `[U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}]`);
}

// 金额列：超过 Excel 可精确保存的 15 位有效数字时写精确的十进制文本（按数值写出时两列余额会显示成同一个数，差额无从复核）
function excelAmountValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || significantDigitCount(value) <= 15) return value;
  return decimalTextOfNumber(value) || String(value);
}

// 结果工作表：首行为表头。账号、币种、日期按文本写出；金额按数值写出。
function buildBalanceCheckSheetRows(results) {
  const rows = [BALANCE_CHECK_RESULT_HEADERS.slice()];
  (Array.isArray(results) ? results : []).forEach((result) => {
    rows.push([
      result.ownerName || '',
      result.merchantId || '',
      result.currency || '',
      result.billDate || '',
      blankIfNull(excelAmountValue(result.statementBalance)),
      blankIfNull(excelAmountValue(result.seedBalance)),
      result.seedGenerationMethod || '',
      blankIfNull(excelAmountValue(result.adjustment)),
      blankIfNull(excelAmountValue(result.difference)),
      result.status || '',
      result.note || '',
      result.fileName || '',
      result.rowNumber || ''
    ].map(capCellText));
  });
  return rows;
}

// 读取在第一列含汇总标签（总收入笔数等，按包含判断）的行处停止。余额校验只认单独的汇总标签：标签后最多跟冒号与一个数字
//   （「总收入笔数：3」「总支出金额 1,200.50」）；「本月总收入金额调整」这类备注里带标签的行可能是一条完整的余额，
//   不按汇总行略过（release/v3.2.24 Codex 审查第 1 轮 P1：表尾的这类行被静默跳过、漏校验漏补）
const STANDALONE_SUMMARY_LABEL_PATTERN = /^(?:总收入笔数|总收入金额|总支出笔数|总支出金额)\s*[:：]?\s*(?:[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)?$/;
function isStandaloneSummaryLabel(text) {
  return STANDALONE_SUMMARY_LABEL_PATTERN.test(normalizeCell(text));
}

// 导入内容的指纹：【开始运行】前按当前的模板、账户映射和文件重新读取一遍，与导入时不同即要求重新导入。
//   行上不可枚举的 keyConfirmed（无法校验的行能否确定所属的键，决定它能否拦下同键其他行的补入）显式计入：只改了这一点的
//   文件（如长数值账号改成同形的文本）指纹也不同（release/v3.2.24 Codex 审查第 1 轮 P1）
function fingerprintBalanceCheckSession({ files, rows }) {
  return createHash('sha256').update(JSON.stringify({
    files: files.map((file) => [file.filePath, file.templateName, file.ownerName, file.rowCount, file.ignoredRowCount]),
    rows: rows.map((row) => [row, row.keyConfirmed !== false])
  })).digest('hex');
}

module.exports = {
  BALANCE_CHECK_RESULT_HEADERS,
  BALANCE_CHECK_SHEET_NAME,
  BALANCE_CHECK_STATUS,
  BALANCE_CHECK_RESULT_ROW_LIMIT,
  BALANCE_CHECK_TOLERANCE,
  // v3.2.27：明细+余额账单模板的自动核对（dual-template-check.js）复用同一套十进制加减与附加值判断
  addDecimals,
  hasSubCentAdjustment,
  balanceSeedFileKeyOf,
  balanceSeedFileNameOf,
  bankBalanceMatchesSeed,
  createSeedBalanceMatcher,
  buildBalanceCheckSheetRows,
  consolidateBalanceStatementRows,
  extractBalanceStatementRows,
  fingerprintBalanceCheckSession,
  formatBalanceCheckSummary,
  isStandaloneSummaryLabel,
  parseStatementBalance,
  runBalanceCheck,
  summarizeBalanceCheckResults
};
