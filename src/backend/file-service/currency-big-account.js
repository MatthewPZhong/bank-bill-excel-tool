'use strict';

// v3.2.16：MerchantId「原始账单仅有币种无账户号」— 按每条输出行的最终币种回填大账号。
// 配置来自模板的【映射管理】（template_currency_big_accounts），一个币种只对应一个大账号。
// 会输出的明细行币种为空或未维护时整批阻断（spec D1），不按块识别、不弹选择大账号。
// v3.2.38：「需要币种映射」没有配置的写法（currency-value-mapping.js）走同一套归组、跨文件汇总与报错，明细各写明去哪里补。

const path = require('node:path');

const { FileValidationError, normalizeCell } = require('./common');
const { parseNumericValue } = require('./normalizers');

const CURRENCY_BIG_ACCOUNT_UNMAPPED = 'CURRENCY_BIG_ACCOUNT_UNMAPPED';
const CURRENCY_BIG_ACCOUNT_CONFIG_MISSING = 'CURRENCY_BIG_ACCOUNT_CONFIG_MISSING';
const CURRENCY_VALUE_UNMAPPED = 'CURRENCY_VALUE_UNMAPPED';
// 问题明细的 kind：「需要币种映射」没有配置的写法；没有 kind 的是币种没有维护大账号
const CURRENCY_VALUE_ISSUE_KIND = 'currency-value';
const CURRENCY_BIG_ACCOUNT_DETAIL_GROUP_LIMIT = 20;
const CURRENCY_BIG_ACCOUNT_DETAIL_ROW_LIMIT = 10;

function normalizeCurrencyKey(value) {
  return normalizeCell(value).toUpperCase();
}

function buildCurrencyBigAccountLookup(pairs = []) {
  const lookup = new Map();
  (Array.isArray(pairs) ? pairs : []).forEach((pair) => {
    const currency = normalizeCurrencyKey(pair && pair.currency);
    const merchantId = normalizeCell(pair && pair.merchantId);
    if (currency && merchantId && !lookup.has(currency)) {
      lookup.set(currency, merchantId);
    }
  });
  return lookup;
}

function createConfigMissingError(templateName) {
  const name = normalizeCell(templateName);
  return new FileValidationError(
    CURRENCY_BIG_ACCOUNT_CONFIG_MISSING,
    `模板${name ? `「${name}」` : ''}的 MerchantId 为「原始账单仅有币种无账户号」，但未在【映射管理】中维护币种与大账号，请先维护后重新导入`,
    { context: { templateName: name } }
  );
}

// 与 buildDetailExportRows 的口径一致：收入、支出两列都存在且都为空或 0 的行不进明细。
function isRowKeptInOutput(mappedRow, creditAmountIndex, debitAmountIndex) {
  if (creditAmountIndex < 0 || debitAmountIndex < 0) {
    return true;
  }
  const isZeroOrBlank = (value) => normalizeCell(value) === '' || parseNumericValue(value) === 0;
  return !(isZeroOrBlank(mappedRow[creditAmountIndex]) && isZeroOrBlank(mappedRow[debitAmountIndex]));
}

// 按币种归组记下行号（不分大小写）
function createCurrencyRowGroups() {
  const groups = new Map();
  return {
    add(currency, rowNumber) {
      const key = normalizeCurrencyKey(currency);
      if (!groups.has(key)) groups.set(key, { currency, rowNumbers: [], seenRowNumbers: new Set() });
      const group = groups.get(key);
      // 拆分 / 合并明细账单时同一源行可能产出多条明细，行号只记一次（Set 去重，避免大文件整列未维护时退化成平方级）
      if (group.seenRowNumbers.has(rowNumber)) return;
      group.seenRowNumbers.add(rowNumber);
      group.rowNumbers.push(rowNumber);
    },
    toIssues({ templateName = '', inputFilePath = '', maskDiagnosticValue = (value) => value, kind = '' }) {
      const fileName = inputFilePath ? path.basename(inputFilePath) : '';
      return Array.from(groups.values(), (group) => ({
        templateName: normalizeCell(templateName),
        fileName,
        currency: maskDiagnosticValue(group.currency),
        rowNumbers: group.rowNumbers,
        ...(kind ? { kind } : {})
      }));
    }
  };
}

// 在 buildMappedRows 生成全部行之后执行：此时 Currency 已是最终值（含币种映射表换算、拆分行的币种），
// 与 MerchantId、Currency 在目标字段中的先后顺序无关。命中行回填大账号，并把 Currency 写成大写代码，
// 保证余额分组键 MerchantId@@Currency 与配置一致。未命中的行 MerchantId 留空；只要有会输出的行未命中就抛错。
function applyCurrencyBigAccountMapping({
  mappedRows,
  rowMetas = [],
  orderedTargetFields = [],
  mapping,
  inputFilePath = '',
  // v3.2.21 B112：报错明细与上下文中的币种原值脱敏（按原文还原的长数字只写位数），匹配仍用原值
  maskDiagnosticValue = (value) => value,
  // v3.2.24 余额账单：传入时未命中的行逐行交给调用方（{ rowNumber, currency }），不整批阻断
  onUnmappedRow = null,
  // v3.2.38：「需要币种映射」没有配置的行另行列出，不再报没有维护大账号
  unconfiguredCurrencyRows = null
}) {
  if (!mapping) {
    throw createConfigMissingError('');
  }

  const lookup = buildCurrencyBigAccountLookup(mapping.pairs);
  if (!lookup.size) {
    throw createConfigMissingError(mapping.templateName);
  }

  const merchantIdIndex = orderedTargetFields.indexOf('MerchantId');
  if (merchantIdIndex < 0) {
    return;
  }

  const currencyIndex = orderedTargetFields.indexOf('Currency');
  if (currencyIndex < 0) {
    throw new FileValidationError(
      CURRENCY_BIG_ACCOUNT_CONFIG_MISSING,
      'MerchantId 为「原始账单仅有币种无账户号」时，模板必须包含 Currency 字段',
      { context: { templateName: normalizeCell(mapping.templateName) } }
    );
  }

  const creditAmountIndex = orderedTargetFields.indexOf('Credit Amount');
  const debitAmountIndex = orderedTargetFields.indexOf('Debit Amount');
  const groups = createCurrencyRowGroups();

  mappedRows.slice(1).forEach((mappedRow, index) => {
    if (!Array.isArray(mappedRow)) {
      return;
    }
    if (unconfiguredCurrencyRows && unconfiguredCurrencyRows.has(mappedRow)) {
      mappedRow[merchantIdIndex] = '';
      return;
    }

    const rawCurrency = normalizeCell(mappedRow[currencyIndex]);
    const currencyKey = rawCurrency.toUpperCase();
    const merchantId = currencyKey ? lookup.get(currencyKey) : undefined;

    if (merchantId) {
      mappedRow[merchantIdIndex] = merchantId;
      mappedRow[currencyIndex] = currencyKey;
      return;
    }

    mappedRow[merchantIdIndex] = '';

    if (!isRowKeptInOutput(mappedRow, creditAmountIndex, debitAmountIndex)) {
      return;
    }

    const sourceRowNumber = rowMetas[index] && rowMetas[index].sourceRowNumber
      ? rowMetas[index].sourceRowNumber
      : index + 2;
    if (typeof onUnmappedRow === 'function') {
      onUnmappedRow({ rowNumber: sourceRowNumber, currency: rawCurrency });
      return;
    }
    groups.add(rawCurrency, sourceRowNumber);
  });

  const unmappedIssues = groups.toIssues({ templateName: mapping.templateName, inputFilePath, maskDiagnosticValue });
  if (unmappedIssues.length) {
    throw buildCurrencyBigAccountUnmappedError(unmappedIssues);
  }
}

function formatRowNumbers(rowNumbers) {
  const shown = rowNumbers.slice(0, CURRENCY_BIG_ACCOUNT_DETAIL_ROW_LIMIT).join('、');
  return rowNumbers.length > CURRENCY_BIG_ACCOUNT_DETAIL_ROW_LIMIT
    ? `第 ${shown} 行…等 ${rowNumbers.length} 行`
    : `第 ${shown} 行`;
}

// v3.2.38：含「需要币种映射」没有配置的写法时错误码为 CURRENCY_VALUE_UNMAPPED，明细逐条写明去【映射设置】、【映射管理】补，还是核对账单
function buildCurrencyBigAccountUnmappedError(issues = []) {
  const normalizedIssues = (Array.isArray(issues) ? issues : []).map((issue) => ({
    templateName: normalizeCell(issue && issue.templateName),
    fileName: normalizeCell(issue && issue.fileName),
    currency: normalizeCell(issue && issue.currency),
    rowNumbers: Array.isArray(issue && issue.rowNumbers) ? issue.rowNumbers.slice() : [],
    ...(issue && issue.kind === CURRENCY_VALUE_ISSUE_KIND ? { kind: CURRENCY_VALUE_ISSUE_KIND } : {})
  }));
  const isValueIssue = (issue) => issue.kind === CURRENCY_VALUE_ISSUE_KIND;
  const countRows = (list) => list.reduce((sum, issue) => sum + issue.rowNumbers.length, 0);
  const valueIssues = normalizedIssues.filter(isValueIssue);
  const fileCount = new Set(normalizedIssues.map((issue) => `${issue.templateName}\u0000${issue.fileName}`)).size;
  const buildDetailLines = (currencyText) => {
    const lines = normalizedIssues.slice(0, CURRENCY_BIG_ACCOUNT_DETAIL_GROUP_LIMIT).map((issue) => {
      const templatePart = issue.templateName ? `模板「${issue.templateName}」` : '';
      const filePart = issue.fileName ? `文件「${issue.fileName}」` : '';
      const place = issue.currency === ''
        ? '，请核对原始账单的币种列'
        : `，请在${isValueIssue(issue) ? '「需要币种映射」的【映射设置】' : ' MerchantId 的【映射管理】'}里补充`;
      return `${templatePart}${filePart}币种「${currencyText(issue)}」：${formatRowNumbers(issue.rowNumbers)}${valueIssues.length ? place : ''}`;
    });
    if (normalizedIssues.length > CURRENCY_BIG_ACCOUNT_DETAIL_GROUP_LIMIT) {
      lines.push(`另有 ${normalizedIssues.length - CURRENCY_BIG_ACCOUNT_DETAIL_GROUP_LIMIT} 组未列出`);
    }
    return lines;
  };
  const detailLines = buildDetailLines((issue) => issue.currency || '（空）');
  const context = { currencyBigAccountIssues: normalizedIssues };
  const fileText = fileCount > 1 ? `（涉及 ${fileCount} 个文件）` : '';

  if (!valueIssues.length) {
    return new FileValidationError(
      CURRENCY_BIG_ACCOUNT_UNMAPPED,
      `有 ${countRows(normalizedIssues)} 行明细的币种为空或未在【映射管理】中维护大账号${fileText}，已取消本次导入，未生成任何文件。请在映射关系管理中 MerchantId 的【映射管理】里补充后重新导入`,
      { detailLines, context }
    );
  }
  const bigAccountRowCount = countRows(normalizedIssues) - countRows(valueIssues);
  return new FileValidationError(
    CURRENCY_VALUE_UNMAPPED,
    `有 ${countRows(valueIssues)} 行明细的币种写法没有在「需要币种映射」的【映射设置】中配置，也不是币种代码`
      + `${bigAccountRowCount ? `；另有 ${bigAccountRowCount} 行的币种为空或未在【映射管理】中维护大账号` : ''}${fileText}，`
      + `已取消本次导入，未生成任何文件。${bigAccountRowCount ? '请按下面的明细分别处理后重新导入' : '请在映射关系管理里补充后重新导入'}`,
    {
      detailLines,
      // 币种列映射错了时，写法可能是账号、户名：活动日志只写几个字母的写法，其余只写字数
      logDetailLines: buildDetailLines((issue) => (
        issue.currency === '' ? '（空）' : (/^[A-Za-z]{1,4}$/.test(issue.currency) ? issue.currency : `（${issue.currency.length} 个字）`)
      )),
      context
    }
  );
}

// 币种没有维护大账号，或「需要币种映射」没有配置：先收集、处理完后面的文件再一次报出
function isCurrencyBigAccountUnmappedError(error) {
  return Boolean(error && (error.code === CURRENCY_BIG_ACCOUNT_UNMAPPED || error.code === CURRENCY_VALUE_UNMAPPED));
}

// 把一次未维护错误里的分组逐项并入 target。分组数不受展示上限约束（如 Currency 误映射到流水号列时每个值一组），
// 不用 push(...array)：展开过大的数组会超过函数参数上限，抛出的 RangeError 会盖掉本来的业务错误。
function appendCurrencyBigAccountIssues(target, error) {
  const collected = error && error.context && Array.isArray(error.context.currencyBigAccountIssues)
    ? error.context.currencyBigAccountIssues
    : [];
  for (const issue of collected) {
    target.push(issue);
  }
  return target;
}

// 逐项执行 fn；币种未维护的错误先收集、继续处理后面的文件，最后汇总成一次报错（spec D1 跨文件列出）。
// 其他错误照常立即抛出。
function mapEachCollectingCurrencyBigAccountIssues(items, fn) {
  const results = [];
  const issues = [];
  (Array.isArray(items) ? items : []).forEach((item, index) => {
    try {
      results.push(fn(item, index));
    } catch (error) {
      if (!isCurrencyBigAccountUnmappedError(error)) {
        throw error;
      }
      appendCurrencyBigAccountIssues(issues, error);
      results.push(undefined);
    }
  });
  if (issues.length) {
    throw buildCurrencyBigAccountUnmappedError(issues);
  }
  return results;
}

module.exports = {
  CURRENCY_BIG_ACCOUNT_CONFIG_MISSING,
  CURRENCY_BIG_ACCOUNT_UNMAPPED,
  CURRENCY_VALUE_ISSUE_KIND,
  CURRENCY_VALUE_UNMAPPED,
  appendCurrencyBigAccountIssues,
  applyCurrencyBigAccountMapping,
  buildCurrencyBigAccountLookup,
  buildCurrencyBigAccountUnmappedError,
  createConfigMissingError,
  createCurrencyRowGroups,
  isCurrencyBigAccountUnmappedError,
  isRowKeptInOutput,
  mapEachCollectingCurrencyBigAccountIssues
};
