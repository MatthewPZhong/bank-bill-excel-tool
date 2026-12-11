'use strict';

// v3.2.28 中台退款订单回填「根据特征值匹配」：特征值取值、比较与配置校验（纯函数，🔴 资金红线）。
//   场景 config（「退款订单回填设置」及其【管理】【匹配规则】保存）：
//     featureValueMatchEnabled  勾选「根据特征值匹配」
//     featureValues             [{ id, name, sourceField, separator, length, letterPrefixCount, digitsOnly, sample, partialStart }]
//     featureValueMatchRule     { depositField, operator, featureValueId } | null
//   取值：separator='partial'（取筛选字段的部分值作为特征值）→ 去首尾空格后从左往右第 N 位（含）取到末尾；
//     其余分隔符同网银账单「字段筛选特征值」（backend/file-service/feature-filter.js）。
//   比较：入金字段值「等于」/「包含」特征值；任一为空、或值无法确认原文（isUnverifiableValue）→ 不命中（fail-closed）。
//   配置：文本字段只认能写入 Excel 的字符串、起始位只认数值（不强转），选用的特征值编号须恰好对应一项；不可用时调用方告警并跳过本层。
//   经入金表二跳到退款单的匹配器在 r5-refund-order-backfill.js（复用其 lookupDepositByKeys）；本模块不 require r5，免循环依赖。
//   渲染端 src/renderer/dialogs/scenarios.js 有同口径的取值预览与保存校验，改规则时两边一起改。

const { normalizeCellValue, containsOoxmlEscape, precisionLostDigitsOf } = require('./engine-utils');
const { BANK_STATEMENT_FIELDS } = require('../../constants/bank-statement-fields');
const { REFUND_BACKFILL_FIELD_MAP } = require('../../constants/refund-backfill-fields');
const { extractFeatureValue, normalizeFeatureFilterRule } = require('../../backend/file-service/feature-filter');
const { isWorksheetWritableText, EXCEL_ERROR_LITERALS } = require('../../backend/file-service/common');

const FV = REFUND_BACKFILL_FIELD_MAP.featureValue;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// 🔴 值无法确认原文时不参与本层（同 v3.2.22 链接表护栏口径，见 engine-utils）：
//   - 可能已丢失精度的长数字：数值，或数值的 JS 标准写法文本——链接表按数值存放的单元格落库即为这种写法，入金表、
//     退款单、被前序场景按链接表改写过的银行字段都可能是（本层分不清来源，一律按此判断）。16 位及以上且大于
//     9007199254740991（读入时被 JS 舍入）或第 16 位起全为 0（Excel 只存 15 位有效数字）即算（precisionLostDigitsOf）；
//     非有限数同样不算原文。不是标准写法的长数字文本（如 `9007199254740993`）只能来自文本单元格，原文可信。
//   - 含 `_xHHHH_` 写法的文本：v3.2.22 之前经流式导入的链接表记录保留转义原文，无法判断是转义还是字面量。
//   银行账单经 SheetJS 读取时已按 OOXML 解码（与 Excel 显示的值相同），解码后的文本按显示值使用，不在此列。
function isUnverifiableValue(value) {
  if (typeof value === 'number') return !Number.isFinite(value) || precisionLostDigitsOf(value) !== null;
  const text = normalizeCellValue(value);
  return precisionLostDigitsOf(text) !== null || containsOoxmlEscape(text);
}

// 配置里的文本：字符串去首尾空格，缺省（undefined / null）为 ''；其他类型返回 null，按格式不正确处理、不强转
//   （数组 `['等于']` 强转后成了合法值；含非函数 toString 的对象强转会抛错，中止整轮对账）。渲染端 refundFeatureConfigText 同口径。
//   含 Excel 写不进的字符（未配对的代理项、U+FFFE / U+FFFF，见 isWorksheetWritableText；界面输入不会产生，只可能来自手改
//   数据库）同样返回 null：特征值名写进回填文件的命中详情、其余文本会写进错误报告的原因，原样写出整份文件都读不回来；
//   worker 场景快照把未配对代理项改写为 -1（fund-recon-worker/evidence-provider.js），两条路径同样按格式不正确处理。
function configText(value) {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' && isWorksheetWritableText(value) ? value.trim() : null;
}

// 特征长度、前几位英文（拆分模式）：缺省、数值或文本，交网银账单同一校验；数组、对象等按格式不正确处理。
function isCountScalar(value) {
  return value === undefined || value === null || typeof value === 'number' || typeof value === 'string';
}

function isValidPartialStart(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= FV.partialStartMax;
}

// 从左往右第 start 位（含，按码点计）取到末尾；取前、取后各去一次首尾空格。
function slicePartialFeature(text, start) {
  return Array.from(normalizeCellValue(text)).slice(start - 1).join('').trim();
}

// 校验并规范一条特征值设置（与渲染端保存校验同口径）。返回 { featureValue } 或 { reason }（含特征值名的中文原因）。
function normalizeRefundFeatureValue(item) {
  if (!isPlainObject(item)) return { reason: '特征值设置格式不正确' };
  const id = configText(item.id);
  const rawName = configText(item.name);
  const sourceField = configText(item.sourceField);
  const separator = configText(item.separator);
  const sample = configText(item.sample);
  const name = rawName || id || '';
  const prefix = `特征值「${name}」：`;
  if ([id, rawName, sourceField, separator, sample].includes(null)) return { reason: `${prefix}设置格式不正确` };
  if (separator === FV.partialSeparator) {
    if (!sourceField) return { reason: `${prefix}请选择筛选字段` };
    if (!BANK_STATEMENT_FIELDS.includes(sourceField)) return { reason: `${prefix}筛选字段不存在：${sourceField}` };
    if (!isValidPartialStart(item.partialStart)) {
      return { reason: `${prefix}起始位须为 1–${FV.partialStartMax} 的整数` };
    }
    if (sample && Array.from(sample).length < item.partialStart) {
      return { reason: `${prefix}输入特征值「${sample}」不足 ${item.partialStart} 位，取不到特征值` };
    }
    return {
      featureValue: { id, name, sourceField, separator, partialStart: item.partialStart, sample }
    };
  }
  if (!isCountScalar(item.length) || !isCountScalar(item.letterPrefixCount)) return { reason: `${prefix}设置格式不正确` };
  try {
    // 拆分模式：与网银账单后端同一校验（筛选字段须为银行对账单 46 列之一；文案已带「特征值「名」：」前缀）。
    const rule = normalizeFeatureFilterRule(item, { headers: BANK_STATEMENT_FIELDS, name });
    return { featureValue: { id, name, ...rule, partialStart: null } };
  } catch (error) {
    return { reason: (error && error.message) || `${prefix}设置无效` };
  }
}

// 解析场景 config 的三个键：
//   未勾选（enabled !== true）→ { enabled: false }，不校验其余两键；
//   勾选但不可用 → { enabled: true, invalidReason }（调用方告警并跳过本层）；
//   可用 → { enabled: true, depositField, operator, featureValue }。
//   配置来自数据库（可能被手改），任何意外形状都只让本层按无效跳过，不抛错中止整轮对账。
function resolveFeatureValueMatchConfig({ enabled, featureValues, rule } = {}) {
  if (enabled !== true) return { enabled: false };
  try {
    return resolveEnabledFeatureValueMatch(featureValues, rule);
  } catch (_error) {
    return { enabled: true, invalidReason: '特征值匹配设置格式不正确' };
  }
}

function resolveEnabledFeatureValueMatch(featureValues, rule) {
  const invalid = (invalidReason) => ({ enabled: true, invalidReason });
  if (rule === undefined || rule === null) return invalid('尚未设置特征值匹配规则');
  if (!isPlainObject(rule)) return invalid('特征值匹配规则格式不正确');
  const depositField = configText(rule.depositField);
  const operator = configText(rule.operator);
  const featureValueId = configText(rule.featureValueId);
  if (depositField === null || operator === null || featureValueId === null) return invalid('特征值匹配规则格式不正确');
  if (!depositField || !operator || !featureValueId) return invalid('特征值匹配规则不完整');
  if (!FV.depositFields.includes(depositField)) {
    return invalid(`匹配规则的入金字段「${depositField}」不在入金银行对账单字段中`);
  }
  if (!FV.operators.includes(operator)) {
    return invalid(`匹配规则的比较方式「${operator}」不受支持（仅支持${FV.operators.join('、')}）`);
  }
  const list = Array.isArray(featureValues) ? featureValues : [];
  // 编号须恰好对应一项：重复时取哪一项取决于数组顺序，规则会静默改指（新增时分配唯一编号，重复只可能来自手改数据库）。
  const selected = list.filter((entry) => isPlainObject(entry) && configText(entry.id) === featureValueId);
  if (selected.length === 0) return invalid('匹配规则选用的特征值不存在');
  if (selected.length > 1) {
    return invalid(`匹配规则选用的特征值编号「${featureValueId}」对应 ${selected.length} 项特征值，无法确定用哪一项`);
  }
  const normalized = normalizeRefundFeatureValue(selected[0]);
  if (normalized.reason) return invalid(normalized.reason);
  return { enabled: true, depositField, operator, featureValue: normalized.featureValue };
}

// 按已规范的特征值设置从银行单元格取特征值；取不到返回 ''。
//   先对整个单元格判断能否确认原文（截取、拆分之后转义写法或长数字可能已被切掉，看不出来）。
function extractRefundFeatureValue(cellValue, featureValue) {
  if (!featureValue || isUnverifiableValue(cellValue)) return '';
  // 银行单元格本身是 Excel 错误值的写法（#N/A 等）：不是真实取值
  if (EXCEL_ERROR_LITERALS.has(normalizeCellValue(cellValue))) return '';
  if (featureValue.separator === FV.partialSeparator) {
    return slicePartialFeature(cellValue, featureValue.partialStart);
  }
  return normalizeCellValue(extractFeatureValue(cellValue, featureValue));
}

// 入金字段值（原值）与特征值按比较方式比对；只去首尾空格、区分大小写。🔴 fail-closed：任一侧是 Excel 错误值的写法（#N/A
//   等）时不命中——入金表的公式错误格可能落库为这些文本，不是真实取值（release/v3.2.28 审查第 2 轮 P1）。入金表数值单元格
//   落库不保留数字格式（B136），按读入值比较。
function matchesFeatureValueRule(depositRaw, operator, featureValue) {
  if (isUnverifiableValue(depositRaw)) return false;
  const depositValue = normalizeCellValue(depositRaw);
  const value = normalizeCellValue(featureValue);
  if (depositValue === '' || value === '') return false;
  if (containsOoxmlEscape(value)) return false;
  if (EXCEL_ERROR_LITERALS.has(depositValue) || EXCEL_ERROR_LITERALS.has(value)) return false;
  if (operator === '等于') return depositValue === value;
  if (operator === '包含') return depositValue.includes(value);
  return false;
}

module.exports = {
  FEATURE_VALUE_OPERATORS: FV.operators,
  FEATURE_VALUE_PARTIAL_SEPARATOR: FV.partialSeparator,
  isUnverifiableValue,
  normalizeRefundFeatureValue,
  resolveFeatureValueMatchConfig,
  extractRefundFeatureValue,
  matchesFeatureValueRule
};
