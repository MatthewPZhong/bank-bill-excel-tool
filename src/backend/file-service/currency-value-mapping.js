'use strict';

// v3.2.38：个性化映射设置「需要币种映射」（spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §5）。
//   有的账单币种列写的不是币种代码（US、MX），按模板的【映射设置】换成币种代码。纯函数，不读写文件与数据库。
//
// 设置：{ enabled, pairs: [{ source, currency }] }。source 为账单里的写法，整格比对、不分大小写、忽略首尾空白；
//   currency 为币种映射表（assets/币种映射表.xlsx）里的代码。界面 configuration.js 的【映射设置】同一口径。
const { FileValidationError, normalizeCell } = require('./common');
const { resolveCurrencyValue } = require('./normalizers');

const CURRENCY_VALUE_MAPPING_LABEL = '需要币种映射';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function keyOf(value) {
  return normalizeCell(value).toUpperCase();
}

function fail(message) {
  throw new FileValidationError('CURRENCY_VALUE_MAPPING_INVALID', `「${CURRENCY_VALUE_MAPPING_LABEL}」：${message}`);
}

// 接受对象或 JSON 字符串；没有勾选、也没有填写任何一行时返回 null。只整理形状（去掉两列都为空的行），不做校验
function normalizeCurrencyValueMappingConfig(raw) {
  let source = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      source = JSON.parse(raw);
    } catch (_error) {
      return null;
    }
  }
  if (!isPlainObject(source)) return null;
  const pairs = (Array.isArray(source.pairs) ? source.pairs : [])
    .filter(isPlainObject)
    .map((pair) => ({ source: normalizeCell(pair.source), currency: keyOf(pair.currency) }))
    .filter((pair) => pair.source !== '' || pair.currency !== '');
  const enabled = source.enabled === true;
  return enabled || pairs.length ? { enabled, pairs } : null;
}

// 勾选时的校验，返回规范化后的设置；不合规抛 CURRENCY_VALUE_MAPPING_INVALID。availableCurrencyCodes 为币种映射表里的代码
function validateCurrencyValueMappingConfig(raw, availableCurrencyCodes) {
  const config = normalizeCurrencyValueMappingConfig(raw);
  if (!config || !config.pairs.length) fail('请点击【映射设置】，至少填写 1 行账单币种与映射币种');
  const knownCodes = new Set((Array.isArray(availableCurrencyCodes) ? availableCurrencyCodes : []).map(keyOf).filter(Boolean));
  if (!knownCodes.size) fail('未读取到币种映射表，无法核对映射币种');
  const rowBySource = new Map();
  config.pairs.forEach(({ source, currency }, index) => {
    const rowNumber = index + 1;
    if (!source) fail(`【映射设置】第 ${rowNumber} 行账单币种为空`);
    if (!currency) fail(`【映射设置】第 ${rowNumber} 行映射币种为空`);
    if (!knownCodes.has(currency)) fail(`【映射设置】第 ${rowNumber} 行映射币种「${currency}」不在币种映射表中`);
    const key = keyOf(source);
    if (rowBySource.has(key)) {
      fail(`【映射设置】账单币种「${source}」重复（第 ${rowBySource.get(key)}、${rowNumber} 行），一种写法只能对应一个币种`);
    }
    rowBySource.set(key, rowNumber);
  });
  return { enabled: true, pairs: config.pairs };
}

function buildCurrencyValueLookup(pairs) {
  return new Map((Array.isArray(pairs) ? pairs : [])
    .map((pair) => [keyOf(pair && pair.source), keyOf(pair && pair.currency)])
    .filter(([source, currency]) => source !== '' && currency !== ''));
}

// 先按【映射设置】换；没有配置的只认币种代码（不分大小写）与币种映射表里完全一致的名称，不做“包含”式近似匹配（⚠️ 资金口径：
//   「人民币（离岸）」不能认成 CNY）。都认不出时原样返回，由调用方在整份读完后按行拦下，这里不另记提示
function resolveMappedCurrencyValue(rawValue, lookup, currencyMappings) {
  const mapped = lookup.get(keyOf(rawValue));
  return mapped || resolveCurrencyValue(rawValue, currencyMappings, { allowFuzzy: false, knownCodeCase: true }).value;
}

module.exports = {
  CURRENCY_VALUE_MAPPING_LABEL,
  buildCurrencyValueLookup,
  normalizeCurrencyValueMappingConfig,
  resolveMappedCurrencyValue,
  validateCurrencyValueMappingConfig
};
