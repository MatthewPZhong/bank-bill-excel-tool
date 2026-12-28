'use strict';

// v3.2.37「需要生成自有及其他账户账单」（spec changes/v3.2.37/feat/statement-range-all-accounts/spec.md §4）⚠️ 资金口径
//   勾选前候选账户只有 0 或 1 个、勾选后变成多个时，账单表头上方写着账号的仍直接生成，不弹大账号确认页（Billflow 不能手动选择）。
//   这里核对按内容识别出的账号是否确实只能是它，有任何疑点都返回 false，由用户在确认页选择；不按“只有一个客资账户”之类推断。
//   纯函数，不读写文件与数据库。

const { findNameRecognitionContentConflict } = require('./big-account-name-recognition');

const normalizeText = (value) => (value === null || value === undefined ? '' : String(value).trim());
const accountIdOf = (account) => normalizeText(account && account.merchantId);

// selected         —— 按内容识别出的 { merchantId, currency }
// entry            —— 导入条目（detailRows 带识别依据 bigAccountRecognitionBasis）
// recognition      —— 该条目逐个表头的识别结果（identifyAccountsFromRecognitionBasis）
// bigAccounts      —— 该条目的模板可用的候选（未勾选的模板不含放开的账户）
// knownMerchantIds —— 整批的全部候选账号
// accountMappings  —— 账户映射 [{ bankId, clearingAccountId }]
function confirmsOpenedBigAccount({
  selected, entry, recognition, bigAccounts = [], knownMerchantIds = [], accountMappings = []
} = {}) {
  const merchantId = accountIdOf(selected);
  const currency = normalizeText(selected && selected.currency);
  const detailRows = entry && Array.isArray(entry.detailRows) ? entry.detailRows : null;
  const basis = detailRows && detailRows.bigAccountRecognitionBasis;
  if (!merchantId || !currency || !basis || !Array.isArray(basis.headerWindows) || !basis.headerWindows.length) return false;

  // 该条目的模板能用这个账号，且账号只有这一个币种
  const account = bigAccounts.find((item) => accountIdOf(item) === merchantId);
  const currencies = (account && Array.isArray(account.currencies) ? account.currencies : []).map(normalizeText).filter(Boolean);
  if (currencies.length !== 1 || currencies[0] !== currency) return false;

  // 文件里有几个表头时，每个表头上方都要认出同一个账号
  const windows = basis.headerWindows;
  const matches = recognition && Array.isArray(recognition.matches) ? recognition.matches : [];
  if (matches.length !== windows.length || matches.some((match) => accountIdOf(match) !== merchantId)) return false;

  const [header = [], ...rows] = detailRows;
  const columnValues = (fieldName) => {
    const index = (Array.isArray(header) ? header : []).findIndex((name) => normalizeText(name) === fieldName);
    return index < 0 ? [] : rows.map((row) => (Array.isArray(row) ? normalizeText(row[index]) : ''));
  };
  // 识别只看每个表头上方的 9 行，核对要看全：更上面的行（rowsAboveWindow），以及分不清属于哪一段的带发生额的行（undatedAmountRows）
  const listOf = (window, key) => (window && Array.isArray(window[key]) ? window[key] : []);
  const rowsAboveWindow = windows.flatMap((window) => listOf(window, 'rowsAboveWindow'));
  const cells = windows.flatMap((window) => [...listOf(window, 'candidateRows'), ...listOf(window, 'undatedAmountRows')])
    .concat(rowsAboveWindow.map((row) => row.cells))
    .flatMap((row) => (Array.isArray(row) ? row : []))
    .map(normalizeText);
  const conflict = findNameRecognitionContentConflict({ merchantId, currency }, {
    // 表头上方有无法核对原值的长数字（可能正是另一个账号），或内容太多没有看全
    unverifiable: recognition.hasUnverifiedLongNumber === true
      || windows.some((window) => window && window.longNumberWithoutSourceText === true)
      || rowsAboveWindow.some((row) => row.unverifiable === true),
    // 「拆分/合并明细账单」的拆分行自带账号：与认出的相同时不算疑点，只看别的账号
    rowMerchantIds: columnValues('MerchantId').filter((id) => id !== merchantId),
    merchantIds: Array.isArray(basis.bridgeClearingIdsByBlock) ? basis.bridgeClearingIdsByBlock : [],
    extractedMerchantIds: matches.map(accountIdOf),
    currencies: columnValues('Currency'),
    cells,
    // 纯数字的单元格可能丢了前导零：候选里另有带前导零的同尾号账号时分不清
    numericCells: cells.filter((cell) => /^[0-9]+$/.test(cell)),
    knownMerchantIds,
    accountMappings
  });
  return conflict === '';
}

module.exports = { confirmsOpenedBigAccount };
