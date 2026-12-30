'use strict';

// v3.2.38（B403、B413）⚠️ 资金口径：拆分 / 合并明细里，要合并成一笔的几行实际输出的币种写法不同（不分大小写）时整份不生成
//   （spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §7 第 6 条）。纯函数，不读写文件与数据库。
//
// 合并组：{ inputFilePath, rowNumber, mapsCurrencyValues, members }。mapsCurrencyValues 为勾选了「需要币种映射」。
//   members 是有发生额的子行：{ seqNo, isRead, currency, text, isUnconfigured }。isRead 为拆分行自己读到了币种，否则是补上的；
//   text 为明细里的写法（长数字已脱敏）；isUnconfigured 为勾选以后没有配置、也不是币种代码的写法。
const path = require('node:path');

const { FileValidationError, normalizeCell } = require('./common');

// 没有币种、也没有补上的不比
function hasMergeCurrencyMismatch(members) {
  return new Set(members.map((member) => member.currency.toUpperCase()).filter(Boolean)).size > 1;
}

// 币种列选错时，写法可能是账号、户名。摘要会写进活动日志与 Billflow 回执，只写几个字母的写法；原文只在明细里（弹窗、报错文件）
function createMergeCurrencyMismatchError({ inputFilePath, rowNumber, mapsCurrencyValues, members }) {
  const currencies = Array.from(new Set(members.map((member) => member.currency).filter(Boolean)));
  const isShortCode = (currency) => /^[A-Za-z]{1,4}$/.test(currency);
  const describe = (textOf) => `文件「${path.basename(String(inputFilePath || ''))}」第 ${rowNumber} 行：${members.map((member) => {
    const text = member.currency ? textOf(member) : '';
    if (member.isRead) return `账单序号 ${member.seqNo} 的币种为${text}`;
    return `账单序号 ${member.seqNo} 没有读到币种${text ? `，用的是${text}` : ''}`;
  }).join('；')}`;
  const configHint = mapsCurrencyValues
    ? (members.some((member) => member.isUnconfigured) ? '。没有配置的写法，请在「需要币种映射」的【映射设置】里补充' : '')
    : '。同一种币种的写法不同时（如 US 与 USD），请在映射关系管理勾选「需要币种映射」，把账单里的写法换成币种代码';
  return new FileValidationError(
    'BILL_MERGE_CURRENCY_MISMATCH',
    `合并账单的 Currency 不一致，无法合并：第 ${rowNumber} 行的${currencies.every(isShortCode) ? `币种有 ${currencies.join('、')}` : '币种写法不同'}。`
      + '拆分行没有读到币种时，用的是所选大账号或账户映射「缺币种时填」的币种；请核对原始账单的币种列、账户映射和拆分合并设置'
      + configHint,
    {
      detailLines: [describe((member) => ` ${member.text}`)],
      logDetailLines: [describe(({ currency }) => (isShortCode(currency) ? ` ${currency}` : `（${currency.length} 个字）`))]
    }
  );
}

// 读取时还没有选定大账号的账单：有的子行读到了币种，有的要等选定以后才补上，读取时不能核对，按段记在明细行的 mergeCurrencyChecks
//   （合并组另带 segment，即第几段表头，从 0 起）。大账号由确认页选定、或按文件名识别出来以后只改写已经合并的行，不重新读取，
//   所以写入账号时按该段所选大账号的币种补做核对
function assertMergeCurrencyWithBigAccount(checks, { segment, currency }) {
  const filled = normalizeCell(currency);
  checks.filter((check) => check.segment === segment).forEach((check) => {
    const members = check.members.map((member) => (member.isRead ? member : { ...member, currency: filled, text: filled }));
    if (hasMergeCurrencyMismatch(members)) throw createMergeCurrencyMismatchError({ ...check, members });
  });
}

module.exports = {
  assertMergeCurrencyWithBigAccount,
  createMergeCurrencyMismatchError,
  hasMergeCurrencyMismatch
};
