const fs = require('node:fs');
const path = require('node:path');
const { FileValidationError, normalizeCell } = require('./file-service/common');
const { sumAmounts } = require('./file-service/normalizers');
const { isLosslessDecimalText } = require('./file-service/decimal-text');

function sanitizeBankName(value) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .trim() || 'unknown-bank';
}

function getBalanceAdjustmentFilePath(storageRoot, bankName) {
  return path.join(storageRoot, 'balance-adjustments', `${sanitizeBankName(bankName)}.json`);
}

function normalizeEffectiveDate(dateString) {
  const trimmed = normalizeCell(dateString);
  const match = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (!match) return trimmed;
  return `${match[1]}-${String(match[2]).padStart(2, '0')}-${String(match[3]).padStart(2, '0')}`;
}

function parseNumericValue(value) {
  const normalized = String(value ?? '').replace(/,/g, '').trim();
  if (normalized === '') return null;
  const num = Number(normalized);
  return isNaN(num) ? null : num;
}

function readBalanceAdjustments(storageRoot, bankName) {
  const filePath = getBalanceAdjustmentFilePath(storageRoot, bankName);

  if (!fs.existsSync(filePath)) {
    return [];
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) return [];

    return parsed.map(toBalanceAdjustmentRecord).filter(isReadableBalanceAdjustmentRecord);
  } catch (_error) {
    return [];
  }
}

function toBalanceAdjustmentRecord(record) {
  return {
    merchantId: normalizeCell(record.merchantId),
    currency: normalizeCell(record.currency),
    effectiveDate: normalizeCell(record.effectiveDate),
    adjustmentValue: parseNumericValue(record.adjustmentValue),
    remark: normalizeCell(record.remark),
    templateName: normalizeCell(record.templateName),
    updatedAt: normalizeCell(record.updatedAt)
  };
}

function isReadableBalanceAdjustmentRecord(record) {
  return record.merchantId !== '' && record.effectiveDate !== '' && record.adjustmentValue !== null;
}

// 严格解码 UTF-8：遇到非法字节即失败（按 utf8 读取会把它换成 U+FFFD，页面保存时永久改掉原文）
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

// 生效日期须是 YYYY-MM-DD 且是真实存在的日期：扣回附加值按字符串比较生效日期与账单日期（resolveBalanceAdjustment）。
function isValidEffectiveDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// 无损读取（v3.2.24 余额校验）：readBalanceAdjustments 在文件损坏、内容不是记录数组时返回空数组，并跳过读不出来的记录，
//   与「确实没有附加值」无法区分；比对余额时按零附加值算会给出错误的一致 / 不一致。这里遇到这些情况报错。
//   【余额附加值】页面的读取与保存也用它（valueChecks: false）：页面只显示读得出来的记录，保存会把其余内容覆盖掉。
// valueChecks（余额校验用，默认开）：附加值不是有限数值、生效日期不是有效的 YYYY-MM-DD 的记录同样报错——前者算出非有限的
//   差额，后者按字符串比较时会错误地参与或跳过扣回。这类记录页面读得出来，可以在页面上改正。
// 只有明确的「文件不存在」（ENOENT）按没有附加值；目录不可访问、路径上有同名的普通文件（ENOTDIR）、权限不足等读不了的
//   情况报错，不当成没有附加值。
// keepSourceValues（【余额附加值】页面的读取与保存）：附加值原文不能被数值精确保存时（100.004999999999999999 读成 100.005）
//   返回原文（文本原样，JSON 数字取文件里的写法），其余照常返回数值。保存时其他渠道的这类附加值原样写回（release/v3.2.24 Codex
//   审查第 1 轮 P1）；页面显示原文，用户改正前保存会被拒绝，不会把舍入后的值写回（第 2 轮 P1）
// Windows 上路径中某一级是普通文件时，读取报 ENOENT 而不是 ENOTDIR：向上找到第一个存在的上级，它不是文件夹时返回 true
function pathBlockedByFile(filePath) {
  let dir = path.dirname(filePath);
  for (;;) {
    try {
      return !fs.statSync(dir).isDirectory();
    } catch (error) {
      const parent = path.dirname(dir);
      if (!error || error.code !== 'ENOENT' || parent === dir) return false;
      dir = parent;
    }
  }
}

function readBalanceAdjustmentsStrict(storageRoot, bankName, { valueChecks = true, keepSourceValues = false } = {}) {
  const filePath = getBalanceAdjustmentFilePath(storageRoot, bankName);
  let content;
  try {
    content = fs.readFileSync(filePath);
  } catch (readError) {
    let error = readError;
    if (error && error.code === 'ENOENT') {
      if (!pathBlockedByFile(filePath)) return [];
      error = { code: 'ENOTDIR' };
    }
    throw new FileValidationError(
      'BALANCE_ADJUSTMENT_FILE_UNSAFE',
      '本地余额附加值文件无法读取，无法确定应扣回的附加值；请检查文件和所在文件夹是否可以访问后重试',
      {
        context: { balanceAdjustmentFilePath: filePath },
        detailLines: [`余额附加值文件：${filePath}`, `读取失败：${normalizeCell(error && (error.code || error.message)) || '未知错误'}`]
      }
    );
  }
  // 只读一次、按同一份内容校验与解析（不再按路径重读：两次之间文件被改动时，条数对得上不代表是同一份内容）
  let parsed;
  // 附加值原文：JSON 数字取文件里的写法（JSON.parse 的 context.source），与余额文件的无损读取相同
  const numberSources = new Map();
  // 账号、币种、生效日期写成 JSON 数字、按原样转成文本会变（123456789012345678 读成 …680）的记录（Codex 审查第 9 轮）：
  //   附加值会归到舍入后的账号，页面保存时还会把错误账号写回。页面与余额校验都报错
  const unstableKeyRecords = new Set();
  try {
    parsed = JSON.parse(STRICT_UTF8_DECODER.decode(content), function collectAdjustmentSource(key, value, context) {
      if (key === 'adjustmentValue' && typeof value === 'number' && this && typeof this === 'object') {
        numberSources.set(this, context && typeof context.source === 'string' ? context.source : null);
      }
      if (['merchantId', 'currency', 'effectiveDate'].includes(key) && typeof value === 'number' && this && typeof this === 'object'
        && !(context && typeof context.source === 'string' && context.source === String(value))) {
        unstableKeyRecords.add(this);
      }
      return value;
    });
  } catch (_error) {
    parsed = null;
  }
  const allRecords = Array.isArray(parsed) && parsed.every((record) => record && typeof record === 'object' && !Array.isArray(record))
    ? parsed.map(toBalanceAdjustmentRecord)
    : null;
  const records = allRecords ? allRecords.filter(isReadableBalanceAdjustmentRecord) : null;
  const unsafe = (message, problem) => new FileValidationError('BALANCE_ADJUSTMENT_FILE_UNSAFE', message, {
    context: { balanceAdjustmentFilePath: filePath },
    detailLines: [`余额附加值文件：${filePath}`, problem]
  });
  const unreadableMessage = '本地余额附加值文件中有无法识别的内容，无法确定应扣回的附加值；请先修复该文件或用备份恢复后重试'
    + '（修复前【余额附加值】页面不能打开和保存，以免覆盖掉无法识别的内容）';
  if (!records) throw unsafe(unreadableMessage, '文件内容不是余额附加值记录列表（或不是有效的 UTF-8 编码）');
  if (records.length !== parsed.length) {
    throw unsafe(unreadableMessage, `无法识别的记录：${parsed.length - records.length} 条（缺账号、生效日期，或附加值不是数字）`);
  }
  const unstableKeys = parsed.filter((record) => unstableKeyRecords.has(record)).length;
  if (unstableKeys) {
    throw unsafe(unreadableMessage, `账号、币种或生效日期写成数字、按原样读出会改变写法的记录：${unstableKeys} 条（请把这些值改成带引号的文本）`);
  }
  if (valueChecks) {
    // 文件开头有 UTF-8 BOM：制作网银账单读取附加值（readBalanceAdjustments）时解析失败、按没有附加值处理，这里却能读出记录，
    //   两边对同一份文件的附加值理解不同，扣回会把生成时没计入的附加值扣掉（Codex 审查第 9 轮）。余额校验不比对；页面照常
    //   打开与保存（保存时不再写 BOM）
    if (content.length >= 3 && content[0] === 0xEF && content[1] === 0xBB && content[2] === 0xBF) {
      throw unsafe(
        '本地余额附加值文件开头有 UTF-8 BOM，制作网银账单时这份文件按没有附加值读取，无法确定已生成的余额是否计入了附加值；'
          + '请核对已生成的余额后在【余额附加值】中保存一次（保存后不再带 BOM），再重试',
        '文件开头有 UTF-8 BOM'
      );
    }
    const invalid = records.filter((record) => (
      !Number.isFinite(record.adjustmentValue) || !isValidEffectiveDate(record.effectiveDate)
    )).length;
    if (invalid) {
      throw unsafe(
        '本地余额附加值中有附加值不是有限数值或生效日期无效的记录，无法确定应扣回的附加值；请在「设置 → 余额管理」的【余额附加值】中改正后重试',
        `附加值不是有限数值或生效日期不是有效日期（YYYY-MM-DD）的记录：${invalid} 条`
      );
    }
    // 附加值原文的位数超出数值能精确保存的范围（100.004999999999999999 读成 100.005）：按读出的数值扣回会改变比对结论
    //   （Codex 审查第 7 轮），不比对
    const imprecise = records.filter((record, index) => {
      const raw = parsed[index].adjustmentValue;
      const sourceText = typeof raw === 'number'
        ? (numberSources.has(parsed[index]) ? numberSources.get(parsed[index]) : null)
        : normalizeCell(raw).replaceAll(',', '');
      return !isLosslessDecimalText(sourceText, record.adjustmentValue);
    }).length;
    if (imprecise) {
      throw unsafe(
        '本地余额附加值中有附加值的位数超出可精确计算的范围，无法确定应扣回的附加值；请在「设置 → 余额管理」的【余额附加值】中改正后重试',
        `附加值位数超出可精确保存范围的记录：${imprecise} 条`
      );
    }
  }
  if (keepSourceValues) {
    return records.map((record, index) => {
      const raw = parsed[index].adjustmentValue;
      const sourceText = typeof raw === 'number'
        ? (numberSources.has(parsed[index]) ? numberSources.get(parsed[index]) : null)
        : normalizeCell(raw).replaceAll(',', '');
      if (typeof sourceText === 'string' && isLosslessDecimalText(sourceText, record.adjustmentValue)) return record;
      return { ...record, adjustmentValue: typeof raw === 'number' && typeof sourceText === 'string' ? sourceText : raw };
    });
  }
  return records;
}

// 【余额附加值】保存的附加值：须是有限数值，且原文能被数值精确保存（与余额校验读取时的核对同一口径），否则返回 false
function isStorableAdjustmentValue(value) {
  const sourceText = normalizeCell(value).replaceAll(',', '');
  const number = parseNumericValue(sourceText);
  return Number.isFinite(number) && isLosslessDecimalText(sourceText, number);
}

function writeBalanceAdjustments(storageRoot, bankName, records) {
  const filePath = getBalanceAdjustmentFilePath(storageRoot, bankName);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const normalizedRecords = records.map((record) => ({
    merchantId: normalizeCell(record.merchantId),
    currency: normalizeCell(record.currency),
    effectiveDate: normalizeEffectiveDate(record.effectiveDate),
    adjustmentValue: record.adjustmentValue,
    remark: normalizeCell(record.remark),
    templateName: normalizeCell(record.templateName),
    updatedAt: new Date().toISOString()
  }));

  fs.writeFileSync(filePath, `${JSON.stringify(normalizedRecords, null, 2)}\n`, 'utf8');
}

// 截至当日的附加值累计额；按各值小数位求和，避免多条附加值累加出浮点尾差（v3.2.17 D2）。
function resolveBalanceAdjustment(adjustments, { merchantId, currency, dateLabel }) {
  return sumAmounts(adjustments
    .filter((record) =>
      record.merchantId === merchantId &&
      record.currency === currency &&
      record.effectiveDate <= dateLabel
    )
    .map((record) => record.adjustmentValue || 0));
}

module.exports = {
  getBalanceAdjustmentFilePath,
  readBalanceAdjustments,
  readBalanceAdjustmentsStrict,
  isStorableAdjustmentValue,
  writeBalanceAdjustments,
  resolveBalanceAdjustment
};
