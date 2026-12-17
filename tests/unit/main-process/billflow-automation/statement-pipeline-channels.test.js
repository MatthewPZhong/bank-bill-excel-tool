'use strict';

// v3.2.31 Billflow 自动化：模板与别的地区共用时的余额账单所在地、结转归属，以及「单批次多渠道分开导出明细/余额账单」的分渠道交付。
//   余额文件、结转、写出记录与余额账单都是真实实现；明细生成（main.js 的接缝）用替身。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const { createStatementPipeline } = require('../../../../src/main-process/billflow-automation/statement-pipeline');
const { decideDelivery } = require('../../../../src/main-process/billflow-automation/exchange-protocol');
const { getBalanceSeedFilePath, readBalanceSeedRecordsStrict, upsertBalanceSeedRecord } = require('../../../../src/backend/balance-seed-store');
const { readRows } = require('../../../../src/backend/file-service');
const { AppDatabase } = require('../../../../src/backend/database');
const { replaceStatementBankAccounts } = require('../../../helpers/statement-bank-accounts');

const ROOT = path.join(__dirname, '../../../..');
const HEADER = ['Channel', 'BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance'];
const LOCATIONS = { 'U1|USD': 'US', 'E1|EUR': 'EU', 'A1|AUD': 'AU' };
const DAY = '2026-12-02';

function setup(t, { otherBank = false, sharedLocations = ['EU', 'AU'], database = null } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-channels-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(storageRoot, { recursive: true });
  const template = { id: 1, name: 'ZXC-US', channelId: null, channelName: null, sharedLocations };
  const other = { id: 2, name: 'QRS-US', channelId: null, channelName: null, sharedLocations: [] };
  const templates = otherBank ? [template, other] : [template];
  const state = { details: [], withoutBalance: [] };
  const seed = (merchantId, currency, templateName, endBalance = 10, billDate = '2026-12-01') => upsertBalanceSeedRecord(storageRoot, {
    templateName, merchantId, currency, billDate, endBalance, generationMethod: '人工录入', overwrite: true
  });
  // transactions：[账号, 币种, 收入, 银行渠道名]
  const writeDetail = (filePath, transactions) => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
      // 与实际写出一致：收支为 0 的行不写入明细
      HEADER, ...transactions.filter(([, , credit]) => credit !== 0).map(([merchantId, currency, credit, bankName]) => [bankName, DAY, merchantId, currency, credit, 0, ''])
    ]), 'Sheet1');
    XLSX.writeFile(book, filePath);
  };
  const runtime = {
    database: database || {
      getStatementChannel: () => null,
      listRememberedSharedOutputNames: () => [],
      listStatementBankAccountLocations: (_outputName, merchantId, currency) => (
        LOCATIONS[`${merchantId}|${currency}`] ? [{ location: LOCATIONS[`${merchantId}|${currency}`], usable: true }] : []
      ),
      listStatementChannels: () => [],
      listTemplates: () => templates.map((item) => ({ ...item })),
      getTemplate: (id) => ({ ...templates.find((item) => item.id === Number(id)) }),
      listAutomationInstitutionBindings: () => templates.map((item) => ({
        institutionCode: 'ZXC', ownerKind: 'template', ownerId: item.id, ownerName: item.name, valid: true
      })),
      resolveStatementAccountLocation: (scope, merchantId, currency) => {
        const location = LOCATIONS[`${merchantId}|${currency}`];
        if (!location) return { status: 'account-not-found' };
        return ['US', ...scope.sharedLocations].includes(location) ? { status: 'ok', location } : { status: 'out-of-scope', channels: [`ZXC-${location}`] };
      }
    },
    getStorageRoot: () => storageRoot,
    getBalanceTemplatePath: () => path.join(ROOT, 'assets', '余额账单模版.xlsx'),
    getBlockingMessage: () => '',
    getCurrencyCodes: () => ['USD', 'EUR', 'AUD'],
    sanitizeFileName: (value) => String(value),
    identifyInputFile: () => [{ id: 1, name: 'ZXC-US', templateType: 'detail', ownerKey: 'template:1', ownerName: 'ZXC-US' }],
    previewDetailImport: async () => ({ status: 'ready', prepared: {} }),
    // state.details：[[渠道, [[账号, 币种, 收入]]]]
    generateDetail: ({ outputJournal, outputRoot, splitByChannel }) => {
      const details = state.details.map(([channel, transactions]) => [channel, transactions.map((row) => [...row, channel.split('-')[0]])]);
      details.forEach(([channel, transactions]) => transactions.forEach(([merchantId, currency, credit, bankName]) => {
        if (state.withoutBalance.includes(channel)) return;
        outputJournal.write(getBalanceSeedFilePath(storageRoot, bankName), () => upsertBalanceSeedRecord(storageRoot, {
          templateName: channel, merchantId, currency, billDate: DAY, endBalance: 10 + credit, generationMethod: '通过发生额计算', overwrite: true
        }));
      }));
      if (!splitByChannel) {
        const filePath = path.join(outputRoot, 'merged.xlsx');
        writeDetail(filePath, details.flatMap(([, transactions]) => transactions));
        return { detail: { filePath, fileName: `${state.details.length}-COMMON-${DAY}.xlsx` }, warnings: [] };
      }
      return {
        details: details.map(([channel, transactions]) => {
          const filePath = path.join(outputRoot, `${channel}.xlsx`);
          writeDetail(filePath, transactions);
          return { filePath, fileName: `${channel}-COMMON-${DAY}.xlsx`, channel };
        }),
        warnings: []
      };
    }
  };
  const run = async ({ billType, splitByChannel = false }) => {
    const stagingDirectory = fs.mkdtempSync(path.join(base, 'staging-'));
    const { outputs } = await createStatementPipeline({ runtime }).runTask({
      request: { institutionCode: 'ZXC', billType, startDate: DAY, endDate: DAY, files: [] },
      stagedFiles: billType === 'D' ? [] : [{ name: 'U9.csv', filePath: path.join(base, 'U9.csv'), rows: null }],
      stagingDirectory, splitByChannel, deliver: (items) => items
    });
    return outputs.map((item) => ({
      name: item.name, billType: item.billType, rows: item.rows, ...(item.channel ? { channel: item.channel } : {}),
      content: readRows(item.sourcePath)
    }));
  };
  const seedWriters = () => Object.fromEntries(readBalanceSeedRecordsStrict(storageRoot, 'ZXC')
    .filter((record) => record.billDate === DAY).map((record) => [record.merchantId, record.templateName]));
  return { state, seed, run, seedWriters };
}

// 余额账单各行：[银行名称, 所在地, 银行账号]
function balanceLocations(rows) {
  const header = rows[0].map((cell) => String(cell).trim());
  const index = (name) => header.indexOf(name);
  return rows.slice(1).map((row) => [row[index('银行名称')], row[index('所在地')], row[index('银行账号')]]);
}

test('合并交付：一份余额账单按账户自己的地区写所在地，文件名用实际有余额的地区数；结转记录记在账户的地区名下', async (t) => {
  const { seed, run, seedWriters } = setup(t);
  seed('U1', 'USD', 'ZXC-US');
  seed('E1', 'EUR', 'ZXC-EU');
  // 升级前按 ZXC-US 写入、账户表里属于 AU 的余额：按账户表
  seed('A1', 'AUD', 'ZXC-US');
  // 账户表里已经没有的账户：按写入时记下的地区
  seed('OLD', 'EUR', 'ZXC-EU');
  const outputs = await run({ billType: 'D' });
  assert.deepEqual(outputs.map((item) => [item.name, item.rows, item.channel]), [['3-BALANCE-2026-12-02.xlsx', 4, undefined]]);
  assert.deepEqual(balanceLocations(outputs[0].content), [
    ['ZXC', 'AU', 'A1'], ['ZXC', 'EU', 'E1'], ['ZXC', 'EU', 'OLD'], ['ZXC', 'US', 'U1']
  ]);
  assert.deepEqual(seedWriters(), { A1: 'ZXC-AU', E1: 'ZXC-EU', OLD: 'ZXC-EU', U1: 'ZXC-US' });
});

test('账户属于没有勾选的地区：历史余额不改记到模板自己的地区，任务失败、不写余额；账户表里查不到的不拦', async (t) => {
  for (const [sharedLocations, blocked] of [[['EU'], true], [[], true], [['EU', 'AU'], false]]) {
    const { seed, run, seedWriters } = setup(t, { sharedLocations });
    seed('U1', 'USD', 'ZXC-US');
    seed('A1', 'AUD', 'ZXC-AU');
    seed('OLD', 'EUR', 'ZXC-CA');
    if (!blocked) {
      await run({ billType: 'D' });
      continue;
    }
    await assert.rejects(run({ billType: 'D' }), (error) => error.code === 'AUTOMATION_BALANCE_LOCATION_NOT_SHARED'
      && /有 1 个账号/.test(error.message) && /A1.*ZXC-AU/.test(error.detailLines[0]) && !/A1/.test(error.logLines[0]));
    assert.deepEqual(seedWriters(), {});
  }
  // 没有共用地区的模板按名称输出：一直记在自己名下的账户，即使账户表写的是别的地区也照旧
  const { seed, run, seedWriters } = setup(t, { sharedLocations: [] });
  seed('A1', 'AUD', 'ZXC-US');
  await run({ billType: 'D' });
  assert.deepEqual(seedWriters(), { A1: 'ZXC-US' });
});

// 真实的模板、共用地区与账户表（Codex 审查第 4 轮）
function setupDatabase(t, { asChannel = false, childName = '' } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-shared-'));
  const database = new AppDatabase(path.join(directory, 'tool-data.sqlite'));
  database.init();
  t.after(() => { database.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const create = (name, options) => {
    const { id } = database.upsertTemplate({ name, sourceFileName: `${name}.xlsx`, headers: [name] });
    database.saveMappings(id, [], [], [], undefined, null, options || {});
    return id;
  };
  const templateId = create('ZXC-US', asChannel ? { channelAssignment: { mode: 'create' } } : {});
  const { channelId } = database.getTemplate(templateId);
  if (childName) create(childName, { channelAssignment: { mode: 'join', channelId } });
  database.replaceAutomationInstitutionBindings([channelId
    ? { institutionCode: 'ZXC', ownerKind: 'channel', ownerId: channelId } : { institutionCode: 'ZXC', ownerKind: 'template', ownerId: templateId }]);
  const share = (sharedLocations) => database.saveMappings(templateId, [], [], [], undefined, null, { sharedLocations });
  // rows：[银行, 地区, 账号, 币种, 状态]；A1 默认是正常的 AU 账户
  const accounts = (...rows) => replaceStatementBankAccounts(database, [['ZXC', 'US', 'U1', 'USD'], ['ZXC', 'EU', 'E1', 'EUR'], ...rows]
    .map(([bankName, location, merchantId, currency, status]) => ({ bankName, location, merchantId, currency, status })));
  return { database, templateId, share, accounts };
}
const notShared = (error) => error.code === 'AUTOMATION_BALANCE_LOCATION_NOT_SHARED';

test('取消勾选地区后账户又停用、移出账户表，或账户表整份没有该银行：写入时的地区曾经共用过，余额不改记到模板自己的地区', async (t) => {
  for (const remaining of [['EU'], []]) {
    for (const rows of [[['ZXC', 'AU', 'A1', 'AUD', '冻结']], [], [['QWE', 'AU', 'A1', 'AUD']]]) {
      const { database, share, accounts } = setupDatabase(t);
      const { seed, run, seedWriters } = setup(t, { database });
      accounts(...rows);
      share(['EU', 'AU']);
      seed('U1', 'USD', 'ZXC-US');
      seed('A1', 'AUD', 'ZXC-AU');
      share(remaining);
      await assert.rejects(run({ billType: 'D' }), notShared, JSON.stringify([remaining, rows]));
      assert.deepEqual(seedWriters(), {});
      // 重新勾选后照常按原来的地区结转
      share(['EU', 'AU']);
      await run({ billType: 'D' });
      assert.deepEqual(seedWriters(), { A1: 'ZXC-AU', U1: 'ZXC-US' });
    }
  }
});

test('渠道里有与共用地区同名的子模板：取消勾选后该地区的余额同样不改记；从未共用过时仍按渠道名称输出', async (t) => {
  for (const shared of [true, false]) {
    const { database, share, accounts } = setupDatabase(t, { asChannel: true, childName: 'ZXC-AU' });
    const { seed, run, seedWriters } = setup(t, { database });
    accounts(['ZXC', 'AU', 'A1', 'AUD']);
    if (shared) share(['AU']);
    seed('A1', 'AUD', 'ZXC-AU');
    share([]);
    if (shared) await assert.rejects(run({ billType: 'D' }), notShared);
    else await run({ billType: 'D' });
    assert.deepEqual(seedWriters(), shared ? {} : { A1: 'ZXC-US' });
  }
});

test('地区仍勾选、账户已停用：按写入时的地区结转，别的银行有同号同币种的账户不影响；模板改过名的旧余额照旧', async (t) => {
  for (const rows of [[['ZXC', 'AU', 'A1', 'AUD', '冻结'], ['QWE', 'AU', 'A1', 'AUD']], [['QWE', 'AU', 'A1', 'AUD']]]) {
    const { database, share, accounts } = setupDatabase(t);
    const { seed, run, seedWriters } = setup(t, { database });
    accounts(...rows);
    share(['AU']);
    seed('A1', 'AUD', 'ZXC-au');
    seed('OLD', 'USD', 'ZXC-美国');
    await run({ billType: 'D' });
    assert.deepEqual(seedWriters(), { A1: 'ZXC-AU', OLD: 'ZXC-US' });
  }
});

test('共用过的名称随模板、渠道改名记下，删除模板后仍在', (t) => {
  const { database, templateId, share } = setupDatabase(t);
  share(['EU']);
  database.renameTemplate(templateId, 'QWE-US');
  database.deleteTemplate(templateId);
  assert.deepEqual(database.listRememberedSharedOutputNames(), ['ZXC-EU', 'QWE-EU']);
  const other = setupDatabase(t, { asChannel: true });
  other.share(['EU']);
  other.database.renameStatementChannel(other.database.getTemplate(other.templateId).channelId, 'QWE-US');
  assert.deepEqual(other.database.listRememberedSharedOutputNames(), ['ZXC-EU', 'QWE-EU']);
});

test('合并交付：只有一个地区有余额时用该地区的名称', async (t) => {
  const { seed, run } = setup(t);
  seed('A1', 'AUD', 'ZXC-AU');
  assert.deepEqual((await run({ billType: 'D' })).map((item) => item.name), ['ZXC-AU-BALANCE-2026-12-02.xlsx']);
});

test('分渠道交付：有交易的渠道各一份明细，有余额的渠道各一份余额，产物带 channel；D 类只有余额', async (t) => {
  const { state, seed, run } = setup(t);
  seed('U1', 'USD', 'ZXC-US');
  seed('E1', 'EUR', 'ZXC-EU');
  seed('A1', 'AUD', 'ZXC-AU');
  state.details = [['ZXC-US', [['U1', 'USD', 1], ['U1', 'USD', 2]]], ['ZXC-AU', [['A1', 'AUD', 5]]]];
  const outputs = await run({ billType: 'B', splitByChannel: true });
  assert.deepEqual(outputs.map(({ name, billType, rows, channel }) => [name, billType, rows, channel]), [
    ['ZXC-US-COMMON-2026-12-02.xlsx', 'TRANSACTION', 2, 'ZXC-US'],
    ['ZXC-AU-COMMON-2026-12-02.xlsx', 'TRANSACTION', 1, 'ZXC-AU'],
    ['ZXC-AU-BALANCE-2026-12-02.xlsx', 'BALANCE', 1, 'ZXC-AU'],
    // 没有交易的渠道只有余额
    ['ZXC-EU-BALANCE-2026-12-02.xlsx', 'BALANCE', 1, 'ZXC-EU'],
    ['ZXC-US-BALANCE-2026-12-02.xlsx', 'BALANCE', 1, 'ZXC-US']
  ]);
  outputs.filter((item) => item.billType === 'BALANCE').forEach((item) => {
    assert.deepEqual(balanceLocations(item.content).map(([bank, location]) => `${bank}-${location}`), [item.channel]);
  });

  const other = setup(t);
  other.seed('U1', 'USD', 'ZXC-US');
  other.seed('E1', 'EUR', 'ZXC-EU');
  assert.deepEqual((await other.run({ billType: 'D', splitByChannel: true })).map((item) => item.name),
    ['ZXC-EU-BALANCE-2026-12-02.xlsx', 'ZXC-US-BALANCE-2026-12-02.xlsx']);
});

test('分渠道交付：个别渠道只有收支为 0 的行时不交付它的明细，余额照出；全部渠道都没有交易时失败', async (t) => {
  const { state, seed, run } = setup(t);
  seed('U1', 'USD', 'ZXC-US');
  seed('A1', 'AUD', 'ZXC-AU');
  state.details = [['ZXC-US', [['U1', 'USD', 1]]], ['ZXC-AU', [['A1', 'AUD', 0]]]];
  assert.deepEqual((await run({ billType: 'B', splitByChannel: true })).map((item) => item.name),
    ['ZXC-US-COMMON-2026-12-02.xlsx', 'ZXC-AU-BALANCE-2026-12-02.xlsx', 'ZXC-US-BALANCE-2026-12-02.xlsx']);

  const empty = setup(t);
  empty.seed('U1', 'USD', 'ZXC-US');
  empty.seed('A1', 'AUD', 'ZXC-AU');
  empty.state.details = [['ZXC-US', [['U1', 'USD', 0]]], ['ZXC-AU', [['A1', 'AUD', 0]]]];
  await assert.rejects(empty.run({ billType: 'B', splitByChannel: true }), (error) => error.code === 'AUTOMATION_DETAIL_EMPTY');
});

test('分渠道自检按渠道比较：不同银行同号同币种的账户互不影响', () => {
  // Windows 检出的源码是 CRLF，统一换行后再按行尾截取
  const source = fs.readFileSync(path.join(ROOT, 'src/main-process/billflow-automation/statement-pipeline.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('  function assertChannelOutputs(');
  const body = source.slice(start, source.indexOf('\n  }\n', start) + 5);
  const assertChannelOutputs = Function('AutomationTaskError', 'summarizeAccounts', 'formatRowNumbers', `${body}; return assertChannelOutputs;`)(
    class extends Error { constructor(code, message) { super(message); this.code = code; } }, () => '', () => ''
  );
  const row = (channel) => ({ channel, merchantId: '1001', currency: 'USD', billDate: DAY });
  const input = (detailChannel) => ({
    details: [{ channel: detailChannel, transactions: [row('')] }], transactions: [row('')],
    balance: { rows: [row('AAA-US'), row('BBB-US')] }, balanceOutputs: [{ rows: 1 }, { rows: 1 }]
  });
  ['AAA-US', 'BBB-US'].forEach((channel) => assertChannelOutputs(input(channel)));
  assert.throws(() => assertChannelOutputs(input('CCC-US')), { code: 'AUTOMATION_CHANNEL_ACCOUNT_MISMATCH' });
});

test('分渠道交付：明细里的账号余额在另一渠道时整个任务失败，余额还原', async (t) => {
  const { state, seed, run, seedWriters } = setup(t);
  seed('U1', 'USD', 'ZXC-US');
  seed('A1', 'AUD', 'ZXC-AU');
  state.details = [['ZXC-US', [['U1', 'USD', 1], ['A1', 'AUD', 5]]]];
  await assert.rejects(run({ billType: 'B', splitByChannel: true }), { code: 'AUTOMATION_CHANNEL_ACCOUNT_MISMATCH' });
  assert.deepEqual(seedWriters(), {});
});

test('重新投递相同内容：交付方式变了要重新生成；只是补写同一次投递的回执时仍按原产物', () => {
  const entry = { status: 'ok', readyMtimeMs: 1, fingerprint: 'f' };
  const decide = (extra, override = {}) => decideDelivery({ entry: { ...entry, ...override }, readyMtimeMs: 2, fingerprint: 'f', outputsIntact: true, ...extra });
  assert.equal(decide({}), 'reissue');
  assert.equal(decide({ deliveryMode: 'by-channel' }), 'process');
  assert.equal(decide({ deliveryMode: 'by-channel' }, { deliveryMode: 'by-channel' }), 'reissue');
  assert.equal(decide({}, { deliveryMode: 'by-channel' }), 'process');
  assert.equal(decide({ readyMtimeMs: 1, deliveryMode: 'by-channel' }, { resultPending: true }), 'reissue');
});

test('两家银行有同号同币种的账户：一家没有生成当天余额时判失败，不能用另一家银行新生成的余额证明', async (t) => {
  for (const splitByChannel of [false, true]) {
    const { state, seed, run } = setup(t, { otherBank: true });
    seed('U1', 'USD', 'ZXC-US');
    seed('U1', 'USD', 'QRS-US');
    state.details = [['ZXC-US', [['U1', 'USD', 1]]], ['QRS-US', [['U1', 'USD', 2]]]];
    assert.equal((await run({ billType: 'B', splitByChannel })).length, splitByChannel ? 4 : 2);
    // 当天原有的余额不是按这些交易生成的
    const failing = setup(t, { otherBank: true });
    failing.seed('U1', 'USD', 'ZXC-US');
    failing.seed('U1', 'USD', 'QRS-US');
    failing.seed('U1', 'USD', 'QRS-US', 9, DAY);
    failing.state.details = state.details;
    failing.state.withoutBalance = ['QRS-US'];
    await assert.rejects(failing.run({ billType: 'B', splitByChannel }), (error) => error.code === 'AUTOMATION_BALANCE_NOT_GENERATED');
  }
});
