'use strict';

// 【账户映射】保存前的归一与校验（account-mapping:save，模板与渠道共用）。

// v3.2.29：首尾空白去掉，中间的连续空白（含全角空格、NBSP、制表、换行）统一为一个半角空格。零宽空格不属于空白，由字符集校验拦下
function normalizeBankAccountId(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function validateAccountMappings(mappings) {
  const cleanedMappings = [];
  // 忽略空格的写法 → 已出现的账户号：生成账单时带空格的账户号按忽略空格匹配，只差空格的两条无法区分
  const bankAccountSeen = new Map();
  // v3.2.31：同一账户号可按币种（账单里的交易币种）各维护一条，账户号 + 币种不可重复
  const accountCurrencySeen = new Set();

  for (const mapping of mappings) {
    const bankAccountId = normalizeBankAccountId(mapping.bankAccountId);
    // 清结算账号按原写法写入明细，并与余额管理、大账号库逐字比对，只去首尾空白，不改中间的空格
    const clearingAccountId = String(mapping.clearingAccountId || '').trim();

    if (!bankAccountId && !clearingAccountId) {
      continue;
    }

    if (!bankAccountId || !clearingAccountId) {
      return {
        status: 'error',
        message: '账户映射存在未填写完整的行，请补全后再保存'
      };
    }

    if (bankAccountId.length > 64 || !/^[A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+)*$/.test(bankAccountId)) {
      return {
        status: 'error',
        message: '网银大账号ID仅支持1-64位字母、数字、下划线、中划线，中间允许有空格'
      };
    }

    const bankAccountKey = bankAccountId.replace(/ /g, '');
    const billCurrency = String(mapping.billCurrency || '').trim().toUpperCase();
    if (billCurrency && !/^[A-Z]{3,5}$/.test(billCurrency)) {
      return {
        status: 'error',
        message: `网银账单账户号「${bankAccountId}」的币种代码无效`,
        logMaskValues: [bankAccountId]
      };
    }
    const seenBankAccountId = bankAccountSeen.get(bankAccountKey);
    if (seenBankAccountId !== undefined && seenBankAccountId !== bankAccountId) {
      return {
        status: 'error',
        message: `网银大账号ID不可重复：「${seenBankAccountId}」与「${bankAccountId}」只差空格，视为同一个账号，请只保留一条`,
        // 界面照常显示账号，写日志与报错文件的摘要时只写位数
        logMaskValues: [seenBankAccountId, bankAccountId]
      };
    }
    if (accountCurrencySeen.has(`${bankAccountKey}\u0000${billCurrency}`)) {
      return {
        status: 'error',
        message: billCurrency
          ? `网银账单账户号「${bankAccountId}」的币种「${billCurrency}」不可重复，请重新确认`
          : '网银大账号ID不可重复，请重新确认',
        ...(billCurrency ? { logMaskValues: [bankAccountId] } : {})
      };
    }

    if (clearingAccountId.length > 128) {
      return {
        status: 'error',
        message: '清结算系统大账户ID长度不能超过128位'
      };
    }

    const noCurrency = Boolean(mapping.noCurrency);
    const currency = String(mapping.currency || '').trim();

    if (noCurrency && billCurrency) {
      return {
        status: 'error',
        message: `网银账单账户号「${bankAccountId}」的「币种」与「缺币种时填」不能在同一行同时填写`,
        logMaskValues: [bankAccountId]
      };
    }

    if (noCurrency && !currency) {
      return {
        status: 'error',
        message: '请填写币种'
      };
    }

    if (noCurrency && !/^[A-Z]{3,5}$/i.test(currency)) {
      return {
        status: 'error',
        message: '币种代码无效'
      };
    }

    bankAccountSeen.set(bankAccountKey, bankAccountId);
    accountCurrencySeen.add(`${bankAccountKey}\u0000${billCurrency}`);
    cleanedMappings.push({
      bankAccountId,
      ...(billCurrency ? { billCurrency } : {}),
      clearingAccountId,
      noCurrency,
      currency: noCurrency ? currency.toUpperCase() : currency
    });
  }

  return {
    status: 'success',
    mappings: cleanedMappings
  };
}

module.exports = {
  validateAccountMappings
};
