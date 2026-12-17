'use strict';

// v3.2.29：账户映射按网银账户号查找。账单里的账号查映射前会去掉中间的空白（NRA 7101 2023 → NRA71012023，v1.4.7），
//   带空格的映射键（NGN wallet）按原写法查不到，另按去掉空白的写法建索引。不带空格的键不进索引，仍只按原写法查找。

// v3.2.31：同一网银账户号可按账单币种各映射一个清结算账号（byCurrency），换算见 resolveClearingAccountByCurrency。

const { FileValidationError } = require('./common');

const ACCOUNT_MAPPING_SPACE_CONFLICT = 'ACCOUNT_MAPPING_SPACE_CONFLICT';

function compactAccountId(value) {
  return String(value).replace(/\s+/g, '');
}

// 实际影响输出的设置：清结算账号，以及勾选「无币种」时的兜底币种
function mappingSettingsKey(mapping) {
  if (!mapping || typeof mapping !== 'object') return JSON.stringify([String(mapping), '']);
  return JSON.stringify([
    String(mapping.clearingAccountId ?? ''),
    mapping.noCurrency && mapping.currency ? String(mapping.currency) : '',
    ...Object.entries(mapping.byCurrency || {}).sort(([left], [right]) => (left < right ? -1 : 1))
  ]);
}

// 映射行 → { 网银账户号: { clearingAccountId, noCurrency, currency, byCurrency? } }。按币种维护的账户号带 byCurrency
//   （{ 币种: 清结算账号 }），此时 clearingAccountId 取自币种留空的那一行，没有留空行时为空串
function buildAccountMappingByBankId(mappings = []) {
  const result = {};
  mappings.forEach((mapping) => {
    const bankId = mapping.bankAccountId;
    const billCurrency = String(mapping.billCurrency || '').trim().toUpperCase();
    const hasOwn = Object.prototype.hasOwnProperty.call(result, bankId);
    if (!hasOwn) result[bankId] = { clearingAccountId: '', noCurrency: false, currency: '' };
    if (billCurrency) {
      if (!result[bankId].byCurrency) result[bankId].byCurrency = {};
      result[bankId].byCurrency[billCurrency] = mapping.clearingAccountId;
      return;
    }
    result[bankId].clearingAccountId = mapping.clearingAccountId;
    result[bankId].noCurrency = Boolean(mapping.noCurrency);
    result[bankId].currency = mapping.currency || '';
  });
  return result;
}

// 按账单币种取清结算账号：先找该币种的行，再用币种留空的行；都没有时返回空串，由调用方拦下，不按原账户号输出。
//   knownCurrencyCodes（Set，空集不核对）：币种留空的行只承接其中的币种，认不出的写法同样返回空串
function resolveClearingAccountByCurrency(mapping, currency, { knownCurrencyCodes = null } = {}) {
  const code = String(currency || '').trim().toUpperCase();
  const byCurrency = (mapping && mapping.byCurrency) || {};
  if (code && Object.prototype.hasOwnProperty.call(byCurrency, code)) return String(byCurrency[code]);
  if (code && knownCurrencyCodes && knownCurrencyCodes.size && !knownCurrencyCodes.has(code)) return '';
  return String((mapping && mapping.clearingAccountId) || '');
}

// 账户号只写在界面提示里：落盘明细不写，落盘摘要与上下文按 logMaskValues 遮盖（见 main.js createErrorResult）
function createSpaceConflictError([firstId, secondId]) {
  const error = new FileValidationError(
    ACCOUNT_MAPPING_SPACE_CONFLICT,
    `账户映射里的网银大账号ID「${firstId}」与「${secondId}」只差空格，但清结算系统大账号ID或币种设置不同，无法确定用哪一条；`
      + '请在【账户映射】里只保留一条后重新导入'
  );
  error.persistedDetailLines = ['账户映射里有两个网银大账号ID只差空格，但设置不同'];
  error.logMaskValues = [firstId, secondId];
  return error;
}

// 返回 (账户号) → 映射设置，没有时返回 undefined。原写法一致的映射优先；忽略空格后对应多条不同设置的账户号（模板包导入、
//   渠道合并带入，界面保存会拦下）在账单用到它时抛错，不取其中一条。
function createAccountMappingLookup(accountMappingByBankId) {
  const mappings = accountMappingByBankId || {};
  const hasMapping = (key) => Object.prototype.hasOwnProperty.call(mappings, key);
  const groupsByCompactId = new Map();
  Object.keys(mappings).forEach((bankId) => {
    const compactId = compactAccountId(bankId);
    if (!compactId || compactId === bankId) return;
    if (!groupsByCompactId.has(compactId)) {
      const firstId = hasMapping(compactId) ? compactId : bankId;
      groupsByCompactId.set(compactId, { firstId, mapping: mappings[firstId], conflictIds: null });
    }
    const group = groupsByCompactId.get(compactId);
    if (!group.conflictIds && mappingSettingsKey(mappings[bankId]) !== mappingSettingsKey(group.mapping)) {
      group.conflictIds = [bankId, group.firstId];
    }
  });

  return (accountId) => {
    const group = groupsByCompactId.size ? groupsByCompactId.get(compactAccountId(accountId)) : undefined;
    if (group && group.conflictIds) throw createSpaceConflictError(group.conflictIds);
    if (hasMapping(accountId)) return mappings[accountId];
    return group ? group.mapping : undefined;
  };
}

module.exports = {
  ACCOUNT_MAPPING_SPACE_CONFLICT,
  buildAccountMappingByBankId,
  createAccountMappingLookup,
  resolveClearingAccountByCurrency
};
