'use strict';

// 平盘资金性质校验·账户类（Others、Revenue Clear、From TREASURY FUND；🔴 资金口径，spec §4.5，沿用旧平盘模块）。
// 状态正常的账户，银行账号、系统账号有相同值的并成一组；在 Payee CardNo、Drawee CardNo、MerchantId 里按“包含账号”找，几个账号互相包含时只算最长的。
const { ACCOUNT_NORMAL, ACCOUNT_OWN } = require('./definitions');
const { currencyKey } = require('./values');

const REASON = Object.freeze({ ACCOUNT: 'account-ambiguous' });
const FIELD_LABELS = Object.freeze(['Payee CardNo', 'Drawee CardNo', 'MerchantId']);

// 账户管理里的一个账户（bank-accounts/service.js listAccounts 的一项，record 以表头为键）要用的几列。这几列是识别结构的必用列，不会没有。
const accountOf = ({ record }) => Object.fromEntries([['bankNo', '银行账号'], ['systemNo', '系统账号'], ['status', '账户状态'], ['nature', '账户性质'], ['currency', '币种']]
  .map(([key, header]) => [key, String(record[header] ?? '').trim()]));

// rows：[{ bankNo, systemNo, status, nature, currency }]（accountOf 的结果）。
function buildAccountIndex(rows) {
  const usable = rows.map((row) => ({ ...row, aliases: [...new Set([row.bankNo, row.systemNo].filter(Boolean))] }))
    .filter((row) => row.status === ACCOUNT_NORMAL && row.aliases.length);
  const parent = usable.map((_row, index) => index);
  const rootOf = (index) => { let current = index; while (parent[current] !== current) { parent[current] = parent[parent[current]]; current = parent[current]; } return current; };
  const first = new Map();
  usable.forEach((row, index) => {
    for (const alias of row.aliases) { if (first.has(alias)) parent[rootOf(index)] = rootOf(first.get(alias)); else first.set(alias, index); }
  });
  const groups = new Map();
  usable.forEach((row, index) => {
    const root = rootOf(index);
    if (!groups.has(root)) groups.set(root, { aliases: new Set(), currencies: new Map(), natures: new Set() });
    const group = groups.get(root);
    for (const alias of row.aliases) group.aliases.add(alias);
    if (row.currency) group.currencies.set(currencyKey(row.currency), row.currency);
    if (row.nature) group.natures.add(row.nature);
  });
  const byAlias = new Map();
  for (const group of groups.values()) {
    const problems = [group.currencies.size === 1 ? '' : group.currencies.size ? '币种不唯一' : '币种为空', group.natures.size === 1 ? '' : group.natures.size ? '账户性质不唯一' : '账户性质为空'];
    const entry = Object.freeze({ own: group.natures.has(ACCOUNT_OWN), other: [...group.natures].some((nature) => nature !== ACCOUNT_OWN), problem: problems.filter(Boolean).join('、'),
      currency: [...group.currencies.keys()][0] || '', currencyText: [...group.currencies.values()][0] || '', nature: [...group.natures][0] || '' });
    for (const alias of group.aliases) byAlias.set(alias, entry);
  }
  // 状态不正常的账户不用来判定，但它的账号仍要认得：写的是它，就不能算成账号更短的另一个账户。
  for (const row of rows) for (const alias of [row.bankNo, row.systemNo]) if (alias && !byAlias.has(alias)) byAlias.set(alias, null);
  return Object.freeze({ byAlias, lengths: [...new Set([...byAlias.keys()].map((alias) => alias.length))], size: groups.size });
}

// 一个字段里出现了哪些账户：Map(账户组 → 命中的账号)。整段落在更长账号里的不算：写着虚拟账号 7950001001 时，不是主账号 7950001。
function accountsIn(index, value) {
  const hits = [];
  for (const length of index.lengths) {
    for (let start = 0; start + length <= value.length; start += 1) {
      const alias = value.slice(start, start + length);
      if (index.byAlias.has(alias)) hits.push({ entry: index.byAlias.get(alias), alias, start, end: start + length });
    }
  }
  const found = new Map();
  for (const { entry, alias, start, end } of hits) {
    if (!entry || found.has(entry) || hits.some((other) => other.start <= start && other.end >= end && other.alias.length > alias.length)) continue;
    found.set(entry, alias);
  }
  return found;
}

// fields：[Payee CardNo, Drawee CardNo, MerchantId] 的文本。返回 { kind: 'fx' | 'plain' | 'pending' | 'none', reason, text }。
function judgeAccounts(index, fields) {
  const hits = fields.map((value) => (value ? accountsIn(index, value) : new Map()));
  const pending = (text) => ({ kind: 'pending', reason: REASON.ACCOUNT, text: `账户管理：${text}` });
  const none = (text) => ({ kind: 'none', reason: '', text: `账户管理：${text}` });
  // 一组账户在几个字段里都出现的只算一个。
  const collect = (maps, wanted) => { const all = new Map(); for (const map of maps) for (const [entry, alias] of map) if (wanted(entry) && !all.has(entry)) all.set(entry, alias); return [...all]; };
  const describe = ([entry, alias]) => `${alias}（${entry.nature || '性质为空'}，${entry.currencyText || '币种为空'}）`;
  const own = collect(hits, (entry) => entry.own);
  const broken = own.find(([entry]) => entry.problem);
  if (broken) return pending(`自有账户 ${broken[1]} ${broken[0].problem}`);
  if (!own.length) return none(`${FIELD_LABELS.join('、')} 里没有自有账户`);
  if (own.length > 1) return pending(`找到 ${own.length} 个自有账户：${own.slice(0, 3).map(describe).join('、')}`);
  // 非自有账户只在没有命中自有账户的字段里找。
  const others = collect(hits.filter((map) => !map.has(own[0][0])), (entry) => entry.other);
  const conflicted = others.find(([entry]) => entry.problem);
  if (conflicted) return pending(`非自有账户 ${conflicted[1]} ${conflicted[0].problem}`);
  if (!others.length) return none(`自有账户 ${describe(own[0])}，没有找到非自有账户`);
  if (others.length > 1) return pending(`找到 ${others.length} 个非自有账户：${others.slice(0, 3).map(describe).join('、')}`);
  const isPlain = own[0][0].currency === others[0][0].currency;
  return { kind: isPlain ? 'plain' : 'fx', reason: '', text: `账户管理：自有账户 ${describe(own[0])}、非自有账户 ${describe(others[0])}，币种${isPlain ? '相同，不换汇' : '不同，换汇'}` };
}

module.exports = { REASON, accountOf, buildAccountIndex, judgeAccounts };
