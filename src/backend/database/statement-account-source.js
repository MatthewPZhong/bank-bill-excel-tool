'use strict';

// v3.2.31：网银账单的大账号取自「设置 → 账户管理」的清结算系统银行账户表（取代各模板【维护大账号】维护的列表）。
//   纯函数：输入账户表快照（表头 + 行），给出按银行、地区查询的索引。口径（spec §3.1）：
//   - 渠道 = 「银行/通道简称」-「开户地」，与模板 / 渠道名称的前两段比较（不分大小写）；
//   - 可用 = 账户状态「正常」、是否参与对账「是」，银行账号与币种都不为空；
//   - v3.2.37 模板勾选「需要生成自有及其他账户账单」（allAccounts）时，正常状态的客资、自有账户都可用，不看是否参与对账 ⚠️ 资金口径；
//   - 月度余额另取已停用的账户（includeInactive）：历史月份的余额不因账户后来销户、不参与对账而漏掉；
//   - 账户性质「客资」作大账号候选（client），「自有」只用于月度余额等（own）；
//   - v3.2.38「银行内部户」与客资同样作大账号候选，要求也相同（正常、参与对账） ⚠️ 资金口径。
const { normalizeText } = require('./utils');

const HEADERS = Object.freeze({
  bankName: '银行/通道简称',
  location: '开户地',
  merchantId: '银行账号',
  currency: '币种',
  nature: '账户性质',
  status: '账户状态',
  recon: '是否参与对账'
});
const BANK_INTERNAL_NATURE = '银行内部户';
const NATURES = Object.freeze({ 客资: 'client', [BANK_INTERNAL_NATURE]: 'client', 自有: 'own' });

function identityPart(value) {
  return normalizeText(value).normalize('NFC').toLowerCase();
}

function identityKey(bankName, location) {
  return JSON.stringify([identityPart(bankName), identityPart(location)]);
}

// 名称以 '-' 分段，简称或开户地自身含 '-' 时拼出的名称分不回原来的两段，不能用作模板名
function isNameable(value) {
  return value !== '' && !value.includes('-') && !value.includes('/');
}

function buildStatementAccountIndex(snapshot, rows) {
  if (!snapshot) return { imported: false, missingHeaders: [], accounts: [], accountsById: new Map(), bankOptions: [] };
  const headers = snapshot.headers.map((header) => normalizeText(header));
  const columnIndex = Object.fromEntries(Object.entries(HEADERS).map(([key, header]) => [key, headers.indexOf(header)]));
  const missingHeaders = Object.entries(HEADERS).filter(([key]) => columnIndex[key] < 0).map(([, header]) => header);
  const accounts = rows.map((row) => {
    const cell = (key) => (columnIndex[key] < 0 ? '' : normalizeText(row.values[columnIndex[key]]));
    const account = {
      excelRowNumber: row.excelRowNumber,
      bankName: cell('bankName'),
      location: cell('location'),
      merchantId: cell('merchantId'),
      currency: cell('currency').toUpperCase(),
      accountNature: NATURES[cell('nature')] || '',
      bankInternal: cell('nature') === BANK_INTERNAL_NATURE
    };
    const complete = missingHeaders.length === 0 && account.merchantId !== '' && account.currency !== '';
    const normal = complete && cell('status') === '正常';
    return Object.freeze({ ...account, complete, normal, usable: normal && cell('recon') === '是' });
  });
  const accountsById = new Map();
  const locationsByBank = new Map();
  accounts.forEach((account) => {
    if (account.merchantId) {
      if (!accountsById.has(account.merchantId)) accountsById.set(account.merchantId, []);
      accountsById.get(account.merchantId).push(account);
    }
    if (!isNameable(account.bankName) || !isNameable(account.location)) return;
    const bankKey = identityPart(account.bankName);
    if (!locationsByBank.has(bankKey)) locationsByBank.set(bankKey, { bankName: account.bankName, locations: new Map() });
    const { locations } = locationsByBank.get(bankKey);
    const locationKey = identityPart(account.location);
    if (!locations.has(locationKey)) locations.set(locationKey, account.location);
  });
  const byText = (left, right) => left.localeCompare(right, 'zh-Hans-CN');
  const bankOptions = Array.from(locationsByBank.values())
    .map(({ bankName, locations }) => ({ bankName, locations: Array.from(locations.values()).sort(byText) }))
    .sort((left, right) => byText(left.bankName, right.bankName));
  return { imported: true, missingHeaders, accounts, accountsById, bankOptions };
}

// scope：{ bankName, location, sharedLocations }
function scopeKeys(scope) {
  return new Set([scope.location, ...(scope.sharedLocations || [])].map((location) => identityKey(scope.bankName, location)));
}

// 归属范围内可用的账户行：[{ merchantId, currency, accountNature, bankName, location, rowIndex }]，同账号同币种同地区只留一条。
//   银行内部户排在同样可用的其他账户之后；includeBankInternal 为 false 时不列（只数客资账户时用，v3.2.38）；
//   allAccounts：正常状态的客资、自有账户与银行内部户全部列出，不勾选也可用的排在前面；
//   includeInactive（不看 allAccounts，只有月度余额在用）：另加状态不是「正常」或不参与对账的账户，带 inactive: true，排在可用的之后。
//     月度余额按账号 + 币种取记录、不分地区：同一银行别的地区有账号、币种都相同的账户时，银行内部户再列一行就是同一笔余额列两次
//     （⚠️ 资金口径，见 knowledge/backlog.md B315）。别的地区是客资、自有账户时不列内部户，与 v3.2.37 相同；都是内部户时只列账户表里靠前的。
//     listMonthlyScopes 给出月度余额会列到的各归属范围：别的地区不在其中（没有普通模板、没有填开户地）时，那边不会列，这里照列
function listScopeAccountRows(index, scope, {
  includeOwn = false, includeInactive = false, allAccounts = false, includeBankInternal = true, listMonthlyScopes = () => []
} = {}) {
  const keys = scopeKeys(scope);
  const seen = new Set();
  const result = [];
  const opensAll = allAccounts && !includeInactive;
  const isStandard = (account) => account.usable && (!opensAll || account.accountNature === 'client');
  const isExtra = (account) => !isStandard(account) && ((includeInactive && account.complete) || (opensAll && account.normal));
  const accounts = [
    ...index.accounts.filter((account) => isStandard(account) && !account.bankInternal),
    ...index.accounts.filter((account) => isStandard(account) && account.bankInternal),
    ...index.accounts.filter(isExtra)
  ];
  let monthlyKeys = null;
  const isListedMonthly = (account) => {
    if (!monthlyKeys) monthlyKeys = new Set(listMonthlyScopes().flatMap((item) => [...scopeKeys(item)]));
    return monthlyKeys.has(identityKey(account.bankName, account.location));
  };
  const isListedElsewhere = (account) => index.accountsById.get(account.merchantId).some((other, position, sameNumber) => (
    other.complete && other.accountNature !== '' && other.currency === account.currency
      && identityPart(other.bankName) === identityPart(account.bankName) && identityPart(other.location) !== identityPart(account.location)
      && (!other.bankInternal || position < sameNumber.indexOf(account)) && isListedMonthly(other)
  ));
  accounts.forEach((account) => {
    if (!keys.has(identityKey(account.bankName, account.location))) return;
    if (account.bankInternal && (!includeBankInternal || (includeInactive && isListedElsewhere(account)))) return;
    if (account.accountNature !== 'client' && !((includeOwn || opensAll) && account.accountNature === 'own')) return;
    const key = JSON.stringify([account.merchantId, account.currency, account.accountNature, identityPart(account.location)]);
    if (seen.has(key)) return;
    seen.add(key);
    result.push({
      merchantId: account.merchantId,
      currency: account.currency,
      rowIndex: result.length,
      accountNature: account.accountNature,
      bankName: account.bankName,
      location: account.location,
      ...(account.usable || opensAll ? {} : { inactive: true })
    });
  });
  return result;
}

// 归属自己的地区取名称里的写法，共用地区取勾选时的写法（账户表可能只差大小写）
function canonicalLocation(scope, location) {
  return [scope.location, ...(scope.sharedLocations || [])].find((item) => identityPart(item) === identityPart(location)) || location;
}

// 账号（+ 币种）在账户表里属于哪个地区，生成前核对与按地区拆分同一口径。status：
//   ok（location）/ account-not-found / account-unusable / currency-not-found / out-of-scope（channels 列出所属渠道）/
//   ambiguous（同一账号 + 币种在范围内属于多个地区）
//   / not-client（clientOnly：MerchantId 取账户表的模板只用客资账户与银行内部户）
//   / nature-unsupported（allAccounts：性质不是客资、自有或银行内部户）/ account-inactive（allAccounts：账户状态不是「正常」）。
//   currency 为空时按账号全部币种判断。
//   allAccounts（v3.2.37）：先按原口径，定不出时依次放开到参与对账的客资、自有账户与银行内部户，再到不参与对账的，取第一个能定出
//   地区的结果——原来能确定的账号不会因为多看了几行变成「同时属于多个地区」。性质不是这三种的账户放开后不能用，每一步都不看；
//   keepsOriginal：都定不出时再按没有放开的口径（只问账户属于哪个地区时用，同渠道没有勾选的子模板原来定得出的地区不变）
function resolveAccountLocation(index, scope, merchantId, currency = '', { clientOnly = false, allAccounts = false, keepsOriginal = false } = {}) {
  const rows = index.accountsById.get(normalizeText(merchantId)) || [];
  if (!rows.length) return { status: 'account-not-found' };
  const currencyCode = normalizeText(currency).toUpperCase();
  const keys = scopeKeys(scope);
  const locate = (eligible, filterNature, unusableStatus = 'account-unusable') => {
    if (!eligible.length) return { status: unusableStatus };
    const matched = currencyCode ? eligible.filter((row) => row.currency === currencyCode) : eligible;
    if (!matched.length) {
      return { status: rows.some((row) => row.currency === currencyCode) ? unusableStatus : 'currency-not-found' };
    }
    const inScope = matched.filter((row) => keys.has(identityKey(row.bankName, row.location)));
    if (!inScope.length) {
      return {
        status: 'out-of-scope',
        channels: Array.from(new Set(matched.map((row) => [row.bankName, row.location].filter(Boolean).join('-') || '未填渠道')))
      };
    }
    const { status, accepted } = filterNature(inScope);
    if (!accepted.length) return { status };
    const locations = Array.from(new Set(accepted.map((row) => identityPart(row.location))));
    if (locations.length > 1) return { status: 'ambiguous', channels: accepted.map((row) => `${row.bankName}-${row.location}`) };
    return { status: 'ok', location: canonicalLocation(scope, accepted[0].location) };
  };
  const usable = rows.filter((row) => row.usable);
  const standardOf = (inScope) => (
    clientOnly && !inScope.some((row) => row.accountNature === 'client') ? { status: 'not-client', accepted: [] } : { accepted: inScope }
  );
  if (!allAccounts) return locate(usable, standardOf);
  const settled = ({ status }) => status === 'ok' || status === 'ambiguous';
  const clientOrOwn = (inScope) => ({ status: 'nature-unsupported', accepted: inScope.filter((row) => row.accountNature !== '') });
  const standard = locate(usable.filter((row) => row.accountNature !== ''), standardOf);
  if (settled(standard)) return standard;
  const reconciled = locate(usable, clientOrOwn);
  if (settled(reconciled)) return reconciled;
  const opened = locate(rows.filter((row) => row.normal), clientOrOwn, 'account-inactive');
  if (settled(opened) || !keepsOriginal) return opened;
  const original = locate(usable, standardOf);
  return settled(original) ? original : opened;
}

// 账户表里该账号属于同一银行的哪些地区，余额导入核对文件的开户地用。先按账号 + 币种，没有该币种时按账号；停用的账户一样算
//   （历史余额）。账户表里没有 bankName-location 这个渠道（模板名称与账户表对不上）或没有该账号时返回 null，表示按账户表判断不了
function listAccountLocations(index, { bankName, location }, merchantId, currency) {
  const sameBank = (account) => identityPart(account.bankName) === identityPart(bankName) && identityPart(account.location) !== '';
  if (!index.accounts.some((account) => sameBank(account) && identityPart(account.location) === identityPart(location))) return null;
  const rows = (index.accountsById.get(normalizeText(merchantId)) || []).filter(sameBank);
  const currencyCode = normalizeText(currency).toUpperCase();
  const matched = rows.filter((account) => account.currency === currencyCode);
  const locations = (matched.length ? matched : rows).map((account) => account.location);
  return locations.length ? Array.from(new Map(locations.map((item) => [identityPart(item), item])).values()) : null;
}

// 该账号 + 币种在同一银行的各地区：[{ location, usable }]，停用的账户一样列出。币种为空时按账号；没有时为空数组。
//   别的银行可以有同号同币种的账户，不算在内
function listBankAccountLocations(index, { bankName }, merchantId, currency) {
  const currencyCode = normalizeText(currency).toUpperCase();
  return (index.accountsById.get(normalizeText(merchantId)) || [])
    .filter((account) => identityPart(account.bankName) === identityPart(bankName) && identityPart(account.location) !== ''
      && (!currencyCode || account.currency === currencyCode))
    .map((account) => ({ location: account.location, usable: Boolean(account.usable) }));
}

// 归属范围没有可用账户的原因：not-imported / missing-headers / invalid-name / channel-not-found / no-usable-account；有时返回 ''
function describeScopeAvailability(index, scope, { includeOwn = false, allAccounts = false } = {}) {
  if (!index.imported) return 'not-imported';
  if (index.missingHeaders.length) return 'missing-headers';
  if (!scope.bankName || !scope.location) return 'invalid-name';
  const keys = scopeKeys(scope);
  const channelRows = index.accounts.filter((account) => keys.has(identityKey(account.bankName, account.location)));
  if (!channelRows.length) return 'channel-not-found';
  return listScopeAccountRows(index, scope, { includeOwn, allAccounts }).length ? '' : 'no-usable-account';
}

module.exports = {
  HEADERS,
  buildStatementAccountIndex,
  describeScopeAvailability,
  identityKey,
  listAccountLocations,
  listBankAccountLocations,
  listScopeAccountRows,
  resolveAccountLocation
};
