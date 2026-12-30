'use strict';

// v3.2.31 网银账单打通账户管理：账户映射币种迁移、账户表来源、共用地区（spec §3.1–§3.3，TechDoc T1、T2）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppDatabase } = require('../../../../src/backend/database');
const { ensureAccountMappingBillCurrencySupport } = require('../../../../src/backend/database/migrations');
const { upsertBalanceSeedRecord } = require('../../../../src/backend/balance-seed-store');
const { ALL_BANKS_TEMPLATE_SCOPE, assembleMonthlyBalance } = require('../../../../src/main-process/monthly-balance');
const { replaceStatementBankAccounts } = require('../../../helpers/statement-bank-accounts');

const SELF_INPUT = [{ templateField: 'MerchantId', mappedField: '__FIXED__:__MULTI_BIG_ACCOUNT__', mappedFields: [] }];
let appDb;
let tmpDir;
let dbPath;

test.beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-account-table-'));
  dbPath = path.join(tmpDir, 'tool-data.sqlite');
  appDb = new AppDatabase(dbPath);
  appDb.init();
});

test.afterEach(() => {
  try { appDb.close(); } catch (_error) { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const template = (name) => appDb.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers: [name] });
const save = (id, options = {}, mappings = SELF_INPUT, bigAccounts = []) => (
  appDb.saveMappings(id, mappings, bigAccounts, [], undefined, null, options)
);
const rowsOf = (scope) => appDb.listAccountMappings(scope).map((row) => [row.bankAccountId, row.billCurrency, row.clearingAccountId]);

// 把映射表退回 v3.2.30 的结构
function downgradeMappingTables(db) {
  db.exec(`
    DROP TABLE account_mappings;
    CREATE TABLE account_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, template_id INTEGER NOT NULL, bank_account_id TEXT NOT NULL,
      clearing_account_id TEXT NOT NULL, no_currency INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT '',
      row_index INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY (template_id) REFERENCES templates(id) ON DELETE CASCADE, UNIQUE(template_id, bank_account_id)
    );
  `);
}

test('账户映射币种迁移：存量行不变、可按币种多行、先备份、重复执行为空操作', () => {
  const t = template('ZXC-US');
  downgradeMappingTables(appDb.db);
  appDb.db.prepare(`
    INSERT INTO account_mappings (id, template_id, bank_account_id, clearing_account_id, no_currency, currency, row_index, created_at, updated_at)
    VALUES (7, ?, 'A1', 'C1', 1, 'USD', 0, 'x', 'y')
  `).run(t.id);
  assert.deepEqual(rowsOf({ templateId: t.id }), [['A1', '', 'C1']]);
  assert.throws(
    () => appDb.saveAccountMappings({ templateId: t.id }, [{ bankAccountId: 'A1', billCurrency: 'USD', clearingAccountId: 'C1' }]),
    { code: 'ACCOUNT_MAPPING_BILL_CURRENCY_UNAVAILABLE' }
  );

  const labels = [];
  const result = ensureAccountMappingBillCurrencySupport(appDb.db, (label) => { labels.push(label); return '/backup'; });
  assert.deepEqual([result.status, result.rowCount, labels], ['migrated', 1, ['pre-account-mapping-currency']]);
  const row = appDb.listAccountMappings({ templateId: t.id })[0];
  assert.deepEqual([row.id, row.bankAccountId, row.clearingAccountId, row.noCurrency, row.currency, row.billCurrency], [7, 'A1', 'C1', 1, 'USD', '']);
  assert.equal(ensureAccountMappingBillCurrencySupport(appDb.db, () => assert.fail('不应备份')).status, 'skipped');

  appDb.saveAccountMappings({ templateId: t.id }, [
    { bankAccountId: 'A1', billCurrency: 'USD', clearingAccountId: 'C1' },
    { bankAccountId: 'A1', billCurrency: 'eur', clearingAccountId: 'C2' },
    { bankAccountId: 'A1', clearingAccountId: 'C3' }
  ]);
  appDb.close();
  appDb = new AppDatabase(dbPath);
  appDb.init();
  assert.deepEqual(rowsOf({ templateId: t.id }), [['A1', 'USD', 'C1'], ['A1', 'EUR', 'C2'], ['A1', '', 'C3']]);
});

test('账户映射币种迁移：备份失败不改表，重试成功', () => {
  const t = template('ZXC-US');
  downgradeMappingTables(appDb.db);
  appDb.saveAccountMappings({ templateId: t.id }, [{ bankAccountId: 'A1', clearingAccountId: 'C1' }]);
  assert.equal(ensureAccountMappingBillCurrencySupport(appDb.db, () => { throw new Error('盘满'); }).status, 'backup-failed');
  assert.deepEqual(rowsOf({ templateId: t.id }), [['A1', '', 'C1']]);
  assert.equal(ensureAccountMappingBillCurrencySupport(appDb.db, () => '').status, 'migrated');
});

test('渠道归属变更：按币种的整组设置随渠道移动，整组不同才算冲突', () => {
  const byCurrency = [
    { bankAccountId: 'A1', billCurrency: 'USD', clearingAccountId: 'C1' },
    { bankAccountId: 'A1', billCurrency: 'EUR', clearingAccountId: 'C2' }
  ];
  const first = template('ZXC-US');
  appDb.saveAccountMappings({ templateId: first.id }, byCurrency);
  const { channelId } = save(first.id, { channelAssignment: { mode: 'create' } }).channelAssignment;
  const same = template('同设置');
  appDb.saveAccountMappings({ templateId: same.id }, byCurrency.slice().reverse());
  save(same.id, { channelAssignment: { mode: 'join', channelId } });
  assert.deepEqual(rowsOf({ channelId }), [['A1', 'USD', 'C1'], ['A1', 'EUR', 'C2']]);

  const other = template('不同设置');
  appDb.saveAccountMappings({ templateId: other.id }, [{ bankAccountId: 'A1', clearingAccountId: 'C1' }]);
  assert.throws(() => save(other.id, { channelAssignment: { mode: 'join', channelId } }), (error) => {
    assert.equal(error.code, 'CHANNEL_ACCOUNT_MAPPING_CONFLICT');
    assert.match(error.detailLines[0], /币种 USD → 清结算账号 C1.*币种 EUR → 清结算账号 C2.*模板为清结算账号 C1/);
    return true;
  });
});

test('待处理冲突的候选可以是按币种的整组设置，选定后整组写入', () => {
  const t = template('ZXC-US');
  const { channelId } = save(t.id, { channelAssignment: { mode: 'create' } }).channelAssignment;
  appDb.restoreTemplateBundleStatementChannels({
    legacyChannelSources: [{
      name: 'ZXC-US',
      sources: [
        { sourceName: '甲', mappings: [{ bankAccountId: 'A1', clearingAccountId: 'C9' }] },
        { sourceName: '乙', mappings: [
          { bankAccountId: 'A1', billCurrency: 'USD', clearingAccountId: 'C1' },
          { bankAccountId: 'A1', billCurrency: 'EUR', clearingAccountId: 'C2' }
        ] }
      ]
    }]
  });
  const [{ conflicts }] = appDb.listStatementChannelAccountMappingConflicts(channelId);
  assert.deepEqual(conflicts[0].candidates.map((item) => (item.rows || []).map((row) => row.billCurrency)), [[], ['USD', 'EUR']]);
  appDb.resolveStatementChannelAccountMappingConflicts(channelId, [{ bankAccountId: 'A1', candidateIndex: 1 }]);
  assert.deepEqual(rowsOf({ channelId }), [['A1', 'USD', 'C1'], ['A1', 'EUR', 'C2']]);
});

test('大账号取账户表：按银行、地区、状态、参与对账筛选，自有只在 includeOwn 时返回，已存大账号不再使用', () => {
  const t = template('ZXC-US');
  save(t.id, {}, SELF_INPUT, [{ merchantId: '旧账号', currency: 'USD' }]);
  assert.equal(appDb.describeStatementAccountAvailability(appDb.getTemplate(t.id)), 'not-imported');
  assert.deepEqual(appDb.getTemplateMappings(t.id).bigAccounts, []);

  replaceStatementBankAccounts(appDb, [
    { bankName: 'ZXC', location: 'US', merchantId: 'U1', currencies: ['USD', 'CAD'] },
    { bankName: 'zxc', location: 'us', merchantId: 'U1', currency: 'USD' },
    { bankName: 'ZXC', location: 'US', merchantId: 'U2', currency: 'USD', status: '已关闭' },
    { bankName: 'ZXC', location: 'US', merchantId: 'U3', currency: 'USD', recon: '否' },
    { bankName: 'ZXC', location: 'US', merchantId: 'U4', currency: 'USD', nature: '自有' },
    { bankName: 'ZXC', location: 'EU', merchantId: 'E1', currency: 'EUR' }
  ]);
  const ids = (options) => appDb.getTemplateBigAccounts(t.id, options).map((row) => `${row.merchantId}/${row.currency}/${row.location}`);
  assert.deepEqual(ids(), ['U1/USD/US', 'U1/CAD/US']);
  assert.deepEqual(ids({ includeOwn: true }), ['U1/USD/US', 'U1/CAD/US', 'U4/USD/US']);
  assert.deepEqual(appDb.getTemplateMappings(t.id).bigAccounts.map((item) => [item.merchantId, item.currencies]), [['U1', ['USD', 'CAD']]]);

  save(t.id, { sharedLocations: ['EU'] });
  assert.deepEqual(ids(), ['U1/USD/US', 'U1/CAD/US', 'E1/EUR/EU']);
  const current = appDb.getTemplate(t.id);
  assert.deepEqual(appDb.resolveStatementAccountLocation(current, 'E1', 'eur'), { status: 'ok', location: 'EU' });
  assert.equal(appDb.resolveStatementAccountLocation(current, 'E1', 'USD').status, 'currency-not-found');
  assert.equal(appDb.resolveStatementAccountLocation(current, 'U2', 'USD').status, 'account-unusable');
  assert.equal(appDb.resolveStatementAccountLocation(current, 'X', 'USD').status, 'account-not-found');
  save(t.id, { sharedLocations: [] });
  assert.deepEqual(appDb.resolveStatementAccountLocation(appDb.getTemplate(t.id), 'E1', 'EUR'), { status: 'out-of-scope', channels: ['ZXC-EU'] });
  assert.equal(appDb.describeStatementAccountAvailability(appDb.getTemplate(template('旧名称').id)), 'invalid-name');
  assert.equal(appDb.describeStatementAccountAvailability(appDb.getTemplate(template('ZXC-AU').id)), 'channel-not-found');
  assert.deepEqual(appDb.listStatementAccountBankOptions(), [{ bankName: 'ZXC', locations: ['EU', 'US'] }]);
});

// v3.2.37「需要生成自有及其他账户账单」（spec changes/v3.2.37/feat/statement-range-all-accounts/spec.md §3）
const ALL_ACCOUNTS = { templateField: '需要生成自有及其他账户账单', mappedField: '是', mappedFields: [] };

test('勾选「需要生成自有及其他账户账单」：正常状态的客资、自有账户全部可用，原来可用的客资排在前面，同账号合成一个候选', () => {
  const t = template('ZXC-US');
  replaceStatementBankAccounts(appDb, [
    { bankName: 'ZXC', location: 'US', merchantId: 'O1', currency: 'USD', nature: '自有' },
    { bankName: 'ZXC', location: 'US', merchantId: 'N1', currency: 'USD', recon: '否' },
    { bankName: 'ZXC', location: 'US', merchantId: 'U1', currency: 'USD' },
    { bankName: 'ZXC', location: 'US', merchantId: 'U1', currencies: ['USD', 'EUR'], nature: '自有', recon: '否' },
    { bankName: 'ZXC', location: 'US', merchantId: 'CLOSED', currency: 'USD', status: '销户' },
    { bankName: 'ZXC', location: 'US', merchantId: 'OTHER', currency: 'USD', nature: '其他' },
    { bankName: 'ZXC', location: 'EU', merchantId: 'E1', currency: 'EUR' }
  ]);
  const candidates = (rows) => rows.map((item) => [item.merchantId, item.currencies]);
  save(t.id);
  const before = appDb.getTemplateMappings(t.id);
  assert.deepEqual([candidates(before.bigAccounts), before.standardBigAccounts], [[['U1', ['USD']]], undefined]);
  assert.deepEqual([before.template.allAccountsEnabled, before.template.scopeAllAccountsEnabled], [false, false]);

  save(t.id, {}, [...SELF_INPUT, ALL_ACCOUNTS]);
  const after = appDb.getTemplateMappings(t.id);
  assert.deepEqual(candidates(after.bigAccounts), [['U1', ['USD', 'EUR']], ['O1', ['USD']], ['N1', ['USD']]]);
  assert.deepEqual(candidates(after.standardBigAccounts), [['U1', ['USD']]]);
  assert.deepEqual([after.template.allAccountsEnabled, after.template.scopeAllAccountsEnabled], [true, true]);
  assert.deepEqual(appDb.listTemplates().map((item) => [item.allAccountsEnabled, item.scopeAllAccountsEnabled]), [[true, true]]);
  assert.deepEqual(appDb.listStatementScopeAccounts({ templateId: t.id }).sort(), ['N1', 'O1', 'U1']);
  // 月度余额取全部账户（含停用），不参与对账的仍标 inactive，没有余额时不算缺失
  const monthly = appDb.getTemplateBigAccounts(t.id, { includeOwn: true, includeInactive: true });
  assert.deepEqual(monthly.filter((row) => row.inactive).map((row) => row.merchantId), ['N1', 'U1', 'U1', 'CLOSED']);
});

// v3.2.38（spec changes/v3.2.38/feat/statement-date-account-currency/spec.md）⚠️ 资金口径
test('银行内部户：正常且参与对账的默认就是大账号候选，排在客资之后；另带只含客资账户的候选，没有内部户时不带', () => {
  const t = template('ZXC-US');
  const account = (merchantId, nature, extra = {}) => ({ bankName: 'ZXC', location: 'US', merchantId, currency: 'USD', nature, ...extra });
  const candidates = (rows) => rows && rows.map((item) => [item.merchantId, item.currencies]);
  const load = () => {
    const { bigAccounts, standardBigAccounts, clientBigAccounts } = appDb.getTemplateMappings(t.id);
    return [candidates(bigAccounts), candidates(standardBigAccounts), candidates(clientBigAccounts)];
  };
  save(t.id);
  replaceStatementBankAccounts(appDb, [
    account('N1', '银行内部户', { currencies: ['USD', 'EUR'] }), account('U1', '客资'), account('N2', '银行内部户', { recon: '否' }),
    account('N3', '银行内部户', { status: '销户' }), account('O1', '自有'), account('X1', '银行户')
  ]);
  assert.deepEqual(load(), [[['U1', ['USD']], ['N1', ['USD', 'EUR']]], undefined, [['U1', ['USD']]]]);
  save(t.id, {}, [...SELF_INPUT, ALL_ACCOUNTS]);
  assert.deepEqual(load(), [
    [['U1', ['USD']], ['N1', ['USD', 'EUR']], ['N2', ['USD']], ['O1', ['USD']]], [['U1', ['USD']], ['N1', ['USD', 'EUR']]], [['U1', ['USD']]]
  ]);
  // 清结算账号补全、余额附加值、月度余额同样列出；不参与对账与销户的在月度余额里仍标停用
  assert.deepEqual(appDb.listStatementScopeAccounts({ templateId: t.id }), ['U1', 'N1', 'N2', 'O1']);
  save(t.id);
  assert.deepEqual(appDb.listTemplateBalanceAccounts(t.id).map((row) => row.merchantId), ['U1', 'O1', 'N1', 'N1']);
  assert.deepEqual(appDb.getTemplateBigAccounts(t.id, { includeOwn: true, includeInactive: true }).map((row) => [row.merchantId, Boolean(row.inactive)]),
    [['U1', false], ['O1', false], ['N1', false], ['N1', false], ['N2', true], ['N3', true]]);

  // 月度余额按账号 + 币种取记录、不分地区：同一银行别的地区有账号、币种都相同的账户时不列内部户，免得同一笔余额列两次；
  //   币种不同、别的银行的不算。制作账单的候选不受影响
  const monthly = (id) => appDb.getTemplateBigAccounts(id, { includeOwn: true, includeInactive: true }).map((row) => [row.merchantId, row.currency]);
  const other = template('ZXC-MX');
  save(other.id);
  replaceStatementBankAccounts(appDb, [
    account('U1', '客资'), account('N1', '银行内部户'), account('U1', '银行内部户', { location: 'MX' }), account('N1', '客资', { location: 'MX', currency: 'EUR' }),
    account('N2', '银行内部户'), account('N2', '客资', { bankName: 'ABC' }), account('N3', '银行内部户'), account('N3', '自有', { location: 'MX', status: '销户' }),
    // 两个地区都是内部户：只在账户表里靠前的地区列一次；另一个地区的性质不参与月度余额时照列
    account('N4', '银行内部户', { location: 'MX' }), account('N4', '银行内部户'), account('N5', '银行内部户'), account('N5', '其他', { location: 'MX' })
  ]);
  assert.deepEqual([monthly(t.id), monthly(other.id)],
    [[['U1', 'USD'], ['N1', 'USD'], ['N2', 'USD'], ['N5', 'USD']], [['N1', 'EUR'], ['N4', 'USD'], ['N3', 'USD']]]);
  assert.deepEqual([load()[0], candidates(appDb.getTemplateMappings(other.id).bigAccounts)],
    [[['U1', ['USD']], ['N1', ['USD']], ['N2', ['USD']], ['N3', ['USD']], ['N4', ['USD']], ['N5', ['USD']]], [['N1', ['EUR']], ['U1', ['USD']], ['N4', ['USD']]]]);

  // 只有内部户的渠道：只含客资账户的候选为空；没有内部户的渠道：不带这一项，结果与此前相同
  replaceStatementBankAccounts(appDb, [account('N1', '银行内部户')]);
  assert.deepEqual(load(), [[['N1', ['USD']]], undefined, []]);
  assert.equal(appDb.describeStatementAccountAvailability(appDb.getTemplate(t.id)), '');
  replaceStatementBankAccounts(appDb, [account('U1', '客资'), account('O1', '自有')]);
  assert.deepEqual(load(), [[['U1', ['USD']]], undefined, undefined]);
  // 同一账号币种在表里既是客资又是内部户：只算一个候选
  replaceStatementBankAccounts(appDb, [account('U1', '银行内部户'), account('U1', '客资')]);
  assert.deepEqual(load(), [[['U1', ['USD']]], undefined, undefined]);
});

test('勾选「需要生成自有及其他账户账单」后账户属于哪个地区：先看原来可用的，再看其余；渠道内任一子模板勾选即按此判断', () => {
  const t = template('ZXC-US');
  save(t.id, { channelAssignment: { mode: 'create' } });
  const { channelId } = appDb.getTemplate(t.id);
  const { templateId } = appDb.createChildTemplate(channelId, { sourceFileName: 'b.xlsx', headers: ['b'] });
  save(templateId, { sharedLocations: ['EU'] });
  replaceStatementBankAccounts(appDb, [
    { bankName: 'ZXC', location: 'US', merchantId: 'BOTH', currency: 'USD' },
    { bankName: 'ZXC', location: 'EU', merchantId: 'BOTH', currency: 'USD', recon: '否' },
    { bankName: 'ZXC', location: 'EU', merchantId: 'OWN', currency: 'USD', nature: '自有' },
    { bankName: 'ZXC', location: 'US', merchantId: 'OWN', currency: 'USD', recon: '否' },
    { bankName: 'ZXC', location: 'US', merchantId: 'TWO', currency: 'USD', recon: '否' },
    { bankName: 'ZXC', location: 'EU', merchantId: 'TWO', currency: 'USD', nature: '自有', recon: '否' },
    { bankName: 'ZXC', location: 'EU', merchantId: 'NEW', currency: 'USD', recon: '否' },
    { bankName: 'ZXC', location: 'US', merchantId: 'MIXED', currency: 'USD', nature: '其他' },
    { bankName: 'ZXC', location: 'EU', merchantId: 'MIXED', currency: 'USD', nature: '自有', recon: '否' },
    { bankName: 'ZXC', location: 'EU', merchantId: 'OTHER', currency: 'USD', nature: '其他' }
  ]);
  const locate = (id, merchantId, options) => {
    const { status, location } = appDb.resolveStatementAccountLocation(appDb.getTemplate(id), merchantId, 'USD', options);
    return location || status;
  };
  assert.deepEqual(['BOTH', 'NEW', 'MIXED', 'OTHER'].map((id) => locate(t.id, id)), ['US', 'account-unusable', 'US', 'EU']);

  save(templateId, {}, [...SELF_INPUT, ALL_ACCOUNTS]);
  const [first, second] = [appDb.getTemplate(t.id), appDb.getTemplate(templateId)];
  assert.deepEqual([first.allAccountsEnabled, first.scopeAllAccountsEnabled, second.allAccountsEnabled], [false, true, true]);
  // OWN：参与对账的自有账户在 EU，先于不参与对账的 US；TWO：两个地区都不参与对账，不猜
  assert.deepEqual(['BOTH', 'OWN', 'TWO', 'NEW'].map((id) => locate(t.id, id, { clientOnly: true, allAccounts: true })), ['US', 'EU', 'ambiguous', 'EU']);
  // MIXED：US 的账户性质是「其他」，放开后不能用，不归 US；OTHER：只有性质不明的账户
  [true, false].forEach((clientOnly) => {
    assert.deepEqual(['MIXED', 'OTHER'].map((id) => locate(templateId, id, { clientOnly, allAccounts: true })), ['EU', 'nature-unsupported']);
  });
  assert.deepEqual(['MIXED', 'OTHER'].map((id) => locate(t.id, id)), ['EU', 'EU'], '只问属于哪个地区：放开后定不出的按原来的口径');
  assert.equal(locate(t.id, 'NEW'), 'EU', '没有勾选的子模板判断地区时同样认得');
  assert.equal(locate(t.id, 'NEW', { clientOnly: true, allAccounts: false }), 'account-unusable', '能不能用按模板自己的勾选');
  assert.deepEqual(appDb.listStatementScopeAccounts({ channelId }).sort(), ['BOTH', 'MIXED', 'NEW', 'OWN', 'TWO']);
  assert.deepEqual(appDb.getTemplateMappings(t.id).bigAccounts.map((item) => item.merchantId), ['BOTH']);
});

test('月度余额：同一「银行-地区」的多个模板只列一次；已停用的账户有余额记录时照常列出，没有时不算缺失', () => {
  // 两个模板都取 ZXC-US 的账户，ZXC-US 另与 EU 共用
  save(template('ZXC-US').id, { sharedLocations: ['EU'] });
  save(template('ZXC-US-2').id);
  replaceStatementBankAccounts(appDb, [
    { bankName: 'ZXC', location: 'US', merchantId: 'U1', currency: 'USD' },
    { bankName: 'ZXC', location: 'US', merchantId: 'u1', currency: 'USD' },
    { bankName: 'ZXC', location: 'US', merchantId: 'CLOSED', currency: 'USD', status: '销户' },
    { bankName: 'ZXC', location: 'US', merchantId: 'CLOSED-EMPTY', currency: 'USD', recon: '否' },
    { bankName: 'ZXC', location: 'US', merchantId: 'MISSING', currency: 'USD' },
    { bankName: 'ZXC', location: 'EU', merchantId: 'E1', currency: 'EUR' }
  ]);
  [['U1', 'USD', 1], ['u1', 'USD', 2], ['CLOSED', 'USD', 3], ['E1', 'EUR', 4]].forEach(([merchantId, currency, endBalance]) => (
    upsertBalanceSeedRecord(tmpDir, {
      templateName: merchantId === 'E1' ? 'ZXC-EU' : 'ZXC-US', merchantId, currency, billDate: '2026-11-30', endBalance,
      generationMethod: '人工录入', overwrite: true
    })
  ));
  const { records, stats } = assembleMonthlyBalance({
    templateScope: ALL_BANKS_TEMPLATE_SCOPE, year: 2026, month: 11, db: appDb, storageRoot: tmpDir
  });
  assert.deepEqual(records.map((row) => [row.location, row.merchantId, row.endBalance]).sort((a, b) => a[2] - b[2]),
    [['US', 'U1', 1], ['US', 'u1', 2], ['US', 'CLOSED', 3], ['EU', 'E1', 4]]);
  assert.deepEqual(stats.missingAccounts.map((item) => item.merchantId), ['MISSING']);
  assert.equal(stats.accountsIncluded, 4);
});

// ⚠️ 资金口径：别的地区在月度余额里列不到这个账户时，这里也不列，整笔余额就漏掉，而且不进「缺失」
test('月度余额：同一账号在别的地区另有账户时，那边有模板列得到才不列银行内部户，每种情况都正好一次；没有余额记录的进缺失', () => {
  const account = (merchantId, nature, location) => ({ bankName: 'ZXC', location, merchantId, currency: 'USD', nature });
  const us = template('ZXC-US');
  save(us.id);
  [['N1', 88], ['N2', 5]].forEach(([merchantId, endBalance]) => (
    upsertBalanceSeedRecord(tmpDir, { templateName: 'ZXC-US', merchantId, currency: 'USD', billDate: '2026-11-30', endBalance })
  ));
  const monthly = () => {
    const { records, stats } = assembleMonthlyBalance({ templateScope: ALL_BANKS_TEMPLATE_SCOPE, year: 2026, month: 11, db: appDb, storageRoot: tmpDir });
    return [records.map((row) => `${row.location}/${row.merchantId}/${row.endBalance}`).sort(), stats.missingAccounts.map((item) => `${item.templateName}/${item.merchantId}`).sort()];
  };
  const use = (...rows) => replaceStatementBankAccounts(appDb, rows);
  const twins = [
    account('N1', '银行内部户', 'US'), account('N1', '客资', 'MX'), account('N2', '银行内部户', 'MX'), account('N2', '银行内部户', 'US'),
    account('N3', '银行内部户', 'US'), account('N3', '自有', 'MX')
  ];
  const listedInUs = [['US/N1/88', 'US/N2/5'], ['ZXC-US/N3']];
  use(...twins);
  assert.deepEqual(monthly(), listedInUs, 'MX 没有模板');
  const mx = template('ZXC-MX');
  save(mx.id, {}, [{ templateField: 'MerchantId', mappedField: 'ZXC-MX', mappedFields: [] }]);
  assert.deepEqual(monthly(), listedInUs, 'MX 的模板账号取自账单列');
  save(mx.id);
  assert.deepEqual(monthly(), [['MX/N1/88', 'MX/N2/5'], ['ZXC-MX/N3']], 'MX 有取账户表的模板');
  use(...twins.map((row) => (row.location === 'MX' ? { ...row, location: '' } : row)));
  assert.deepEqual(monthly(), listedInUs, '另一行没有填开户地');
  use(...twins);
  save(mx.id, { channelAssignment: { mode: 'create' } });
  assert.deepEqual(monthly(), listedInUs, 'MX 的模板属于渠道，月度余额不逐个列它的账户');
});

test('保存取账户表的模板时不改动已存的大账号', () => {
  const t = template('ZXC-US');
  save(t.id, {}, SELF_INPUT, [{ merchantId: '旧账号', currency: 'USD' }]);
  save(t.id, { keepStoredBigAccounts: true }, SELF_INPUT, []);
  assert.equal(appDb.db.prepare('SELECT COUNT(1) AS cnt FROM template_big_accounts WHERE template_id = ?').get(t.id).cnt, 1);
});

test('共用地区：跟随输出归属，与独立模板、渠道或别处共用的地区冲突时拒绝（双向）', () => {
  const us = template('ZXC-US');
  const eu = template('ZXC-EU');
  assert.throws(() => save(us.id, { sharedLocations: ['EU'] }), { code: 'STATEMENT_SHARED_LOCATION_CONFLICT' });
  assert.throws(() => save(us.id, { sharedLocations: ['US'] }), { code: 'STATEMENT_SHARED_LOCATION_CONFLICT' });
  appDb.deleteTemplate(eu.id);
  save(us.id, { sharedLocations: ['EU', 'AU'] });
  assert.throws(() => template('ZXC-EU'), { code: 'STATEMENT_SHARED_LOCATION_CONFLICT' });
  const other = template('ZXC-JP');
  assert.throws(() => appDb.renameTemplate(other.id, 'ZXC-AU'), { code: 'STATEMENT_SHARED_LOCATION_CONFLICT' });
  assert.throws(() => save(other.id, { sharedLocations: ['AU'] }), { code: 'STATEMENT_SHARED_LOCATION_CONFLICT' });

  const { channelId } = save(us.id, { channelAssignment: { mode: 'create' } }).channelAssignment;
  assert.deepEqual(appDb.getStatementChannel(channelId).sharedLocations, ['EU', 'AU']);
  assert.deepEqual(appDb.getTemplate(us.id).sharedLocations, ['EU', 'AU']);
  save(us.id, { sharedLocations: ['EU'] });
  assert.deepEqual(appDb.getStatementChannel(channelId).sharedLocations, ['EU']);
  const released = appDb.deleteStatementChannel(channelId);
  assert.deepEqual([released.droppedSharedLocations, appDb.getTemplate(us.id).sharedLocations], [[], ['EU']]);
});

test('共用地区：渠道有多个子模板时删除渠道不保留；名称不是「银行-地区」时不能勾选', () => {
  const us = template('ZXC-US');
  const { channelId } = save(us.id, { sharedLocations: ['EU'], channelAssignment: { mode: 'create' } }).channelAssignment;
  appDb.createChildTemplate(channelId, { sourceFileName: 'b.xlsx', headers: ['b'] });
  assert.deepEqual(appDb.deleteStatementChannel(channelId).droppedSharedLocations, ['EU']);
  assert.deepEqual(appDb.getTemplate(us.id).sharedLocations, []);
  // 只有一个子模板、但名称不能共用地区（没有地区，或是另一家银行）：同样不保留，不会留下之后打不开设置的模板
  for (const name of ['YUI子表', 'OTHER-US']) {
    const child = template(name);
    const created = save(child.id, { channelAssignment: { mode: 'create' } }).channelAssignment;
    appDb.db.prepare('UPDATE statement_channels SET name = ?, shared_locations_json = ? WHERE id = ?').run(`YUI-US-${child.id}`, '["EU"]', created.channelId);
    assert.deepEqual(appDb.deleteStatementChannel(created.channelId).droppedSharedLocations, ['EU']);
    assert.deepEqual(appDb.getTemplate(child.id).sharedLocations, []);
  }
  const odd = template('只有银行');
  assert.throws(() => save(odd.id, { sharedLocations: ['EU'] }), { code: 'STATEMENT_SHARED_LOCATION_CONFLICT' });
});
