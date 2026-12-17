'use strict';

// v3.2.16 模板管理【余额管理】：按渠道 / 普通模板的可见范围、只改余额并转为人工录入、乐观并发核对与删除单条。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  BalanceSeedManagementError,
  buildBalanceSeedActivityLog,
  deleteOwnerSeed,
  listOwnerSeeds,
  resolveSeedOwner,
  updateOwnerSeed
} = require('../../../src/main-process/balance-seed-management');
const { getBalanceSeedFilePath } = require('../../../src/backend/balance-seed-store');
const {
  prepareManualBalanceSeedSubmission,
  writeManualBalanceSeedPlan
} = require('../../../src/main-process/manual-balance-seed-preflight');

// 渠道「SCB-GB」含两个子模板；普通模板「SCB-LU」与渠道同银行段；「汇丰-US」另一银行段。
const DEFAULT_CHANNELS = [{ id: 7, name: 'SCB-GB' }];
const DEFAULT_TEMPLATES = [
  { id: 1, name: 'SCB-GB-子模板-1', channelId: 7, channelName: 'SCB-GB' },
  { id: 2, name: 'STANCHART-UK-OLD', channelId: 7, channelName: 'SCB-GB' },
  { id: 3, name: 'SCB-LU', channelId: null, channelName: null },
  { id: 4, name: '汇丰-US', channelId: null, channelName: null }
];

// accountLocations：{ 账号: 账户表里的地区 }，没有列出的账号不在账户表里
function createFakeDatabase({ channels = DEFAULT_CHANNELS, templates = DEFAULT_TEMPLATES, accountLocations = {} } = {}) {
  return {
    listStatementAccountLocations: (_outputName, merchantId) => (accountLocations[merchantId] ? [accountLocations[merchantId]] : null),
    resolveStatementAccountLocation: (_template, merchantId) => (accountLocations[merchantId]
      ? { status: 'ok', location: accountLocations[merchantId] } : { status: 'account-not-found' }),
    listStatementBankAccountLocations: () => [],
    listRememberedSharedOutputNames: () => [],
    getStatementChannel: (id) => channels.find((channel) => channel.id === Number(id)) || null,
    listStatementChannels: () => channels.map((channel) => ({ ...channel })),
    listTemplates: () => templates.map((template) => ({ ...template })),
    getTemplate: (id) => {
      const template = templates.find((item) => item.id === Number(id));
      return template ? { ...template } : null;
    }
  };
}

function seed(merchantId, currency, billDate, endBalance, templateName, generationMethod = '通过发生额计算') {
  return { merchantId, currency, billDate, endBalance, templateName, '生成方式': generationMethod, updatedAt: `${billDate}T00:00:00.000Z` };
}

function setupStorage(t, seeds = {}) {
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-seed-management-'));
  t.after(() => fs.rmSync(storageRoot, { recursive: true, force: true }));
  for (const [bankName, records] of Object.entries(seeds)) {
    const filePath = getBalanceSeedFilePath(storageRoot, bankName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
  }
  return storageRoot;
}

function readSeedFile(storageRoot, bankName) {
  return JSON.parse(fs.readFileSync(getBalanceSeedFilePath(storageRoot, bankName), 'utf8'));
}

const SCB_SEEDS = [
  seed('1001', 'CNY', '2026-10-01', 100, 'SCB-GB'),
  seed('1001', 'CNY', '2026-10-02', 150, 'SCB-GB', '人工录入'),
  seed('1002', 'USD', '2026-09-30', 20.5, 'STANCHART-UK-OLD', '账单里的余额'),
  seed('2001', 'CNY', '2026-10-01', 999, 'SCB-LU'),
  // 早期没有写入者、生成方式与更新时间的旧记录：读取时生成方式按人工录入。
  { merchantId: '3001', currency: 'CNY', billDate: '2026-08-01', endBalance: 1 },
  // 写入者已改名或删除（不是任何现有渠道 / 模板）的遗留记录。
  seed('4001', 'CNY', '2026-07-31', 8, 'SCB-旧名'),
  // 写入者仍存在，但其现在的归属读另一份种子文件（汇丰.json），生成按账号读本文件时它仍会被读到。
  seed('5001', 'CNY', '2026-07-30', 9, '汇丰-US')
];

test('渠道可见渠道名与全部子模板写入的种子、空写入者与遗留写入者记录，同银行段其他模板的不可见；按日期降序', (t) => {
  const storageRoot = setupStorage(t, { SCB: SCB_SEEDS });
  const result = listOwnerSeeds({ database: createFakeDatabase(), storageRoot, owner: { kind: 'channel', id: 7 } });

  assert.deepEqual(result.owner, {
    kind: 'channel', id: 7, name: 'SCB-GB', bankName: 'SCB', seedFileName: 'SCB.json'
  });
  assert.deepEqual(
    result.records.map((record) => [record.merchantId, record.billDate, record.endBalance, record.generationMethod]),
    [
      ['1001', '2026-10-02', 150, '人工录入'],
      ['1001', '2026-10-01', 100, '通过发生额计算'],
      ['1002', '2026-09-30', 20.5, '账单里的余额'],
      ['3001', '2026-08-01', 1, '人工录入'],
      ['4001', '2026-07-31', 8, '通过发生额计算'],
      ['5001', '2026-07-30', 9, '通过发生额计算']
    ]
  );
});

// v3.2.18（D3）：账期由近到远——日期降序优先于账户号；同一天按账户号、币种升序。
test('列表按日期从新到旧排列，跨账号交错的日期不再按账号分组；同日按账户号、币种升序', (t) => {
  const storageRoot = setupStorage(t, {
    SCB: [
      seed('1001', 'USD', '2026-10-01', 1, 'SCB-GB'),
      seed('2002', 'CNY', '2026-10-03', 2, 'SCB-GB'),
      seed('1001', 'CNY', '2026-10-01', 3, 'SCB-GB'),
      seed('1001', 'CNY', '2026-10-02', 4, 'SCB-GB'),
      seed('0999', 'HKD', '2026-10-01', 5, 'SCB-GB'),
      seed('2002', 'CNY', '2026-09-30', 6, 'SCB-GB')
    ]
  });
  const result = listOwnerSeeds({ database: createFakeDatabase(), storageRoot, owner: { kind: 'channel', id: 7 } });
  assert.deepEqual(
    result.records.map((record) => [record.billDate, record.merchantId, record.currency]),
    [
      ['2026-10-03', '2002', 'CNY'],
      ['2026-10-02', '1001', 'CNY'],
      ['2026-10-01', '0999', 'HKD'],
      ['2026-10-01', '1001', 'CNY'],
      ['2026-10-01', '1001', 'USD'],
      ['2026-09-30', '2002', 'CNY']
    ]
  );
});

test('普通模板只看到自己写入的、空写入者与遗留写入者记录；属于渠道的模板、不存在的选项与非法选项被拒', (t) => {
  const storageRoot = setupStorage(t, { SCB: SCB_SEEDS });
  const database = createFakeDatabase();
  const result = listOwnerSeeds({ database, storageRoot, owner: { kind: 'template', id: 3 } });
  assert.deepEqual(result.records.map((record) => record.merchantId), ['2001', '3001', '4001', '5001']);

  assert.deepEqual(listOwnerSeeds({ database, storageRoot, owner: { kind: 'template', id: 4 } }).records, []);

  for (const [owner, code] of [
    [{ kind: 'template', id: 1 }, 'BALANCE_SEED_OWNER_IN_CHANNEL'],
    [{ kind: 'channel', id: 99 }, 'BALANCE_SEED_OWNER_NOT_FOUND'],
    [{ kind: 'template', id: 99 }, 'BALANCE_SEED_OWNER_NOT_FOUND'],
    [{ kind: 'bank', id: 1 }, 'BALANCE_SEED_OWNER_INVALID'],
    [{ kind: 'channel', id: '7x' }, 'BALANCE_SEED_OWNER_INVALID'],
    [null, 'BALANCE_SEED_OWNER_INVALID']
  ]) {
    assert.throws(() => resolveSeedOwner(database, owner), (error) => {
      assert.ok(error instanceof BalanceSeedManagementError);
      assert.equal(error.code, code);
      return true;
    });
  }
});

test('修改只改余额：生成方式转为人工录入、写入者改为渠道名，其他记录不变', (t) => {
  const storageRoot = setupStorage(t, { SCB: SCB_SEEDS });
  const database = createFakeDatabase();
  const owner = { kind: 'channel', id: 7 };
  const [, , target] = listOwnerSeeds({ database, storageRoot, owner }).records;
  const now = new Date('2026-11-08T12:00:00.000Z');

  const result = updateOwnerSeed({
    database,
    storageRoot,
    now,
    payload: {
      owner,
      key: { merchantId: '1002', currency: 'USD', billDate: '2026-09-30' },
      expected: target,
      endBalance: '1,234.56'
    }
  });

  assert.equal(result.status, 'success');
  assert.equal(result.changed, true);
  assert.equal(result.previous.endBalance, 20.5);
  assert.deepEqual(result.record, {
    merchantId: '1002',
    currency: 'USD',
    billDate: '2026-09-30',
    endBalance: 1234.56,
    generationMethod: '人工录入',
    generationMethodLabel: '人工录入',
    templateName: 'SCB-GB',
    updatedAt: now.toISOString(),
    fileIdentity: 'scb.json'
  });

  const stored = readSeedFile(storageRoot, 'SCB');
  const updated = stored.find((record) => record.merchantId === '1002');
  assert.deepEqual(updated, {
    merchantId: '1002', currency: 'USD', billDate: '2026-09-30', endBalance: 1234.56,
    templateName: 'SCB-GB', '生成方式': '人工录入', updatedAt: now.toISOString()
  });
  // 其他记录内容不变；旧记录按种子库既有写入口径补齐空写入者、人工录入与空更新时间（与补录、生成写入一致）。
  const byKey = (a, b) => `${a.merchantId}${a.billDate}`.localeCompare(`${b.merchantId}${b.billDate}`);
  const others = stored.filter((record) => record.merchantId !== '1002').sort(byKey);
  const expectedOthers = SCB_SEEDS.filter((record) => record.merchantId !== '1002' && record.merchantId !== '3001')
    .concat([{ merchantId: '3001', currency: 'CNY', billDate: '2026-08-01', endBalance: 1, templateName: '', '生成方式': '人工录入', updatedAt: '' }])
    .sort(byKey);
  assert.deepEqual(others, expectedOthers);
});

test('余额未变时不写文件；非数字余额被拒且不写文件', (t) => {
  const storageRoot = setupStorage(t, { SCB: SCB_SEEDS });
  const database = createFakeDatabase();
  const owner = { kind: 'channel', id: 7 };
  const filePath = getBalanceSeedFilePath(storageRoot, 'SCB');
  const before = fs.readFileSync(filePath, 'utf8');
  const target = listOwnerSeeds({ database, storageRoot, owner }).records[1];
  const key = { merchantId: target.merchantId, currency: target.currency, billDate: target.billDate };

  const unchanged = updateOwnerSeed({ database, storageRoot, payload: { owner, key, expected: target, endBalance: '100.00' } });
  assert.equal(unchanged.status, 'success');
  assert.equal(unchanged.changed, false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);

  // 309 位数字解析为 Infinity：写回时会被种子库过滤掉，若放行就等于把“修改”变成删除。
  for (const endBalance of ['', 'abc', '1e3', null, '9'.repeat(309), `-${'9'.repeat(309)}`]) {
    assert.throws(
      () => updateOwnerSeed({ database, storageRoot, payload: { owner, key, expected: target, endBalance } }),
      (error) => error.code === 'BALANCE_SEED_BALANCE_INVALID'
    );
  }
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
});

test('期间被改过、已不存在或对当前选项不可见的种子返回 conflict，不写文件', (t) => {
  const storageRoot = setupStorage(t, { SCB: SCB_SEEDS });
  const database = createFakeDatabase();
  const channelOwner = { kind: 'channel', id: 7 };
  const filePath = getBalanceSeedFilePath(storageRoot, 'SCB');
  const before = fs.readFileSync(filePath, 'utf8');
  const target = listOwnerSeeds({ database, storageRoot, owner: channelOwner }).records[1];
  const key = { merchantId: target.merchantId, currency: target.currency, billDate: target.billDate };

  const staleCases = [
    { ...target, fileIdentity: '汇丰.json' },
    { ...target, fileIdentity: undefined },
    { ...target, endBalance: 101 },
    { ...target, updatedAt: '2026-11-01T00:00:00.000Z' },
    { ...target, generationMethod: '人工录入' },
    { ...target, templateName: 'STANCHART-UK-OLD' },
    null
  ];
  for (const expected of staleCases) {
    const updated = updateOwnerSeed({ database, storageRoot, payload: { owner: channelOwner, key, expected, endBalance: '5' } });
    assert.equal(updated.status, 'conflict');
    assert.equal(updated.message, '余额种子已变化，请刷新后重试');
    const deleted = deleteOwnerSeed({ database, storageRoot, payload: { owner: channelOwner, key, expected } });
    assert.equal(deleted.status, 'conflict');
  }

  const missing = updateOwnerSeed({
    database, storageRoot,
    payload: { owner: channelOwner, key: { ...key, billDate: '2026-10-03' }, expected: target, endBalance: '5' }
  });
  assert.equal(missing.status, 'conflict');

  // 「SCB-LU」写入的种子对渠道不可见；带着正确原值也不能经渠道修改或删除。
  const luSeed = listOwnerSeeds({ database, storageRoot, owner: { kind: 'template', id: 3 } }).records[0];
  const luKey = { merchantId: luSeed.merchantId, currency: luSeed.currency, billDate: luSeed.billDate };
  assert.equal(updateOwnerSeed({
    database, storageRoot, payload: { owner: channelOwner, key: luKey, expected: luSeed, endBalance: '5' }
  }).status, 'conflict');
  assert.equal(deleteOwnerSeed({
    database, storageRoot, payload: { owner: channelOwner, key: luKey, expected: luSeed }
  }).status, 'conflict');

  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
});

test('删除只删一条；删到空时文件为空数组；同键重复记录拒绝处理', (t) => {
  const storageRoot = setupStorage(t, {
    汇丰: [seed('9001', 'HKD', '2026-10-01', 10, '汇丰-US')],
    SCB: SCB_SEEDS
  });
  const database = createFakeDatabase();

  const channelOwner = { kind: 'channel', id: 7 };
  const target = listOwnerSeeds({ database, storageRoot, owner: channelOwner }).records[0];
  const result = deleteOwnerSeed({
    database, storageRoot,
    payload: {
      owner: channelOwner,
      key: { merchantId: target.merchantId, currency: target.currency, billDate: target.billDate },
      expected: target
    }
  });
  assert.equal(result.status, 'success');
  assert.equal(result.previous.endBalance, 150);
  const remaining = readSeedFile(storageRoot, 'SCB');
  assert.equal(remaining.length, SCB_SEEDS.length - 1);
  assert.ok(!remaining.some((record) => record.merchantId === '1001' && record.billDate === '2026-10-02'));

  const hsbcOwner = { kind: 'template', id: 4 };
  const [only] = listOwnerSeeds({ database, storageRoot, owner: hsbcOwner }).records;
  deleteOwnerSeed({
    database, storageRoot,
    payload: { owner: hsbcOwner, key: { merchantId: '9001', currency: 'HKD', billDate: '2026-10-01' }, expected: only }
  });
  assert.equal(fs.readFileSync(getBalanceSeedFilePath(storageRoot, '汇丰'), 'utf8'), '[]\n');

  const duplicatedRoot = setupStorage(t, {
    汇丰: [seed('9001', 'HKD', '2026-10-01', 10, '汇丰-US'), seed('9001', 'HKD', '2026-10-01', 11, '汇丰-US')]
  });
  const duplicated = listOwnerSeeds({ database, storageRoot: duplicatedRoot, owner: hsbcOwner }).records[0];
  assert.throws(
    () => deleteOwnerSeed({
      database, storageRoot: duplicatedRoot,
      payload: { owner: hsbcOwner, key: { merchantId: '9001', currency: 'HKD', billDate: '2026-10-01' }, expected: duplicated }
    }),
    (error) => error.code === 'BALANCE_SEED_DUPLICATE'
  );
});

test('种子文件不存在时列表为空；文件损坏时抛出原有的损坏提示', (t) => {
  const storageRoot = setupStorage(t);
  const database = createFakeDatabase();
  assert.deepEqual(listOwnerSeeds({ database, storageRoot, owner: { kind: 'channel', id: 7 } }).records, []);

  const filePath = getBalanceSeedFilePath(storageRoot, 'SCB');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '{ broken', 'utf8');
  assert.throws(
    () => listOwnerSeeds({ database, storageRoot, owner: { kind: 'channel', id: 7 } }),
    (error) => error.name === 'FileValidationError' && /余额种子文件损坏/.test(error.message)
  );
});

test('活动日志记录所属、种子文件、键、原值与新值、原生成方式与原写入者', () => {
  const previous = {
    merchantId: '1002', currency: '', billDate: '2026-09-30', endBalance: 20.5,
    generationMethod: '账单里的余额', templateName: '', updatedAt: ''
  };
  const base = { ownerLabel: '渠道「SCB-GB」', filePath: '/data/balance-seeds/SCB.json', previous };
  assert.deepEqual(buildBalanceSeedActivityLog('update', {
    ...base,
    record: { ...previous, endBalance: 30, generationMethod: '人工录入', templateName: 'SCB-GB' }
  }), {
    message: '修改余额种子成功',
    details: [
      '所属：渠道「SCB-GB」',
      '种子文件：/data/balance-seeds/SCB.json',
      '账户号：1002',
      '币种：（空）',
      '日期：2026-09-30',
      '余额：20.5 → 30',
      '生成方式：明细账单里的余额 → 人工录入',
      '原写入者：（空）'
    ]
  });
  assert.deepEqual(buildBalanceSeedActivityLog('delete', base).details.slice(-3), [
    '余额：20.5',
    '生成方式：明细账单里的余额',
    '原写入者：（空）'
  ]);
  assert.equal(buildBalanceSeedActivityLog('delete', base).message, '删除余额种子成功');
});

test('同一文件按实际文件名判断：银行段带空格、大小写不同的归属共用文件时，不能经当前选项看到或改动对方的种子', (t) => {
  const database = createFakeDatabase({
    channels: [{ id: 9, name: 'SCB -SG' }],
    templates: [
      { id: 3, name: 'SCB-LU', channelId: null, channelName: null },
      { id: 5, name: 'abc-UK', channelId: null, channelName: null },
      { id: 6, name: 'ABC-AU', channelId: null, channelName: null }
    ]
  });
  const storageRoot = setupStorage(t, {
    SCB: [seed('B001', 'CNY', '2026-10-31', 100, 'SCB-LU'), seed('S001', 'CNY', '2026-10-31', 5, 'SCB -SG')],
    abc: [seed('H001', 'HKD', '2026-10-31', 50, 'ABC-AU'), seed('A001', 'CNY', '2026-10-31', 1, 'abc-UK')]
  });
  const sgOwner = { kind: 'channel', id: 9 };
  const sgList = listOwnerSeeds({ database, storageRoot, owner: sgOwner });
  assert.equal(sgList.owner.seedFileName, 'SCB.json');
  assert.deepEqual(sgList.records.map((record) => record.merchantId), ['S001']);
  const luSeed = listOwnerSeeds({ database, storageRoot, owner: { kind: 'template', id: 3 } }).records[0];
  const before = fs.readFileSync(getBalanceSeedFilePath(storageRoot, 'SCB'), 'utf8');
  const payload = {
    owner: sgOwner,
    key: { merchantId: 'B001', currency: 'CNY', billDate: '2026-10-31' },
    expected: luSeed
  };
  assert.equal(updateOwnerSeed({ database, storageRoot, payload: { ...payload, endBalance: '7' } }).status, 'conflict');
  assert.equal(deleteOwnerSeed({ database, storageRoot, payload }).status, 'conflict');
  assert.equal(fs.readFileSync(getBalanceSeedFilePath(storageRoot, 'SCB'), 'utf8'), before);

  assert.deepEqual(
    listOwnerSeeds({ database, storageRoot, owner: { kind: 'template', id: 5 } }).records.map((record) => record.merchantId),
    ['A001']
  );
});

test('渠道名与另一渠道的子模板名相同：该写入者归渠道（当前输出身份），子模板所属渠道看不到也改不了', (t) => {
  const database = createFakeDatabase({
    channels: [{ id: 7, name: 'SCB-GB' }, { id: 10, name: 'SCB-GB-子模板-1' }],
    templates: [{ id: 1, name: 'SCB-GB-子模板-1', channelId: 7, channelName: 'SCB-GB' }]
  });
  const storageRoot = setupStorage(t, {
    SCB: [seed('C001', 'CNY', '2026-10-31', 30, 'SCB-GB-子模板-1'), seed('M001', 'CNY', '2026-10-31', 10, 'SCB-GB')]
  });
  const gbOwner = { kind: 'channel', id: 7 };
  const renamed = { kind: 'channel', id: 10 };
  assert.deepEqual(listOwnerSeeds({ database, storageRoot, owner: gbOwner }).records.map((record) => record.merchantId), ['M001']);
  const target = listOwnerSeeds({ database, storageRoot, owner: renamed }).records[0];
  assert.equal(target.merchantId, 'C001');
  const key = { merchantId: 'C001', currency: 'CNY', billDate: '2026-10-31' };
  assert.equal(updateOwnerSeed({ database, storageRoot, payload: { owner: gbOwner, key, expected: target, endBalance: '1' } }).status, 'conflict');
  assert.equal(updateOwnerSeed({ database, storageRoot, payload: { owner: renamed, key, expected: target, endBalance: '31' } }).status, 'success');
});

test('补录确认后、写入前种子被【余额管理】改过：补录拒绝写入，不用旧计划覆盖', (t) => {
  const database = createFakeDatabase({ channels: [], templates: [{ id: 5, name: 'DEUTSCHE-境内', channelId: null, channelName: null }] });
  const storageRoot = setupStorage(t, { DEUTSCHE: [seed('M002', 'CNY', '2026-08-01', 100, 'DEUTSCHE-境内')] });
  const prepareArgs = () => ({
    payload: { billDate: '2026-08-09', endBalance: '20.50' },
    confirmation: null,
    pendingPrompt: { templateName: 'DEUTSCHE-境内', merchantId: 'M001', currency: 'CNY', targetBillDate: '2026-08-10', queueIndex: 1, queueTotal: 1 },
    importContext: { template: { name: 'DEUTSCHE-境内' } },
    generatedExports: { detail: { filePath: '/detail.xlsx' }, balance: null },
    storageRoot,
    session: null,
    createContextId: () => 'balance-context-1',
    createFreshnessGuard: () => ({ inputFilePaths: [], assertFresh() {} })
  });
  const resolution = prepareManualBalanceSeedSubmission(prepareArgs());
  assert.equal(resolution.prepared.proceed, true);

  const owner = { kind: 'template', id: 5 };
  const [target] = listOwnerSeeds({ database, storageRoot, owner }).records;
  assert.equal(updateOwnerSeed({
    database, storageRoot, payload: { owner, key: { merchantId: 'M002', currency: 'CNY', billDate: '2026-08-01' }, expected: target, endBalance: '200' }
  }).status, 'success');
  const afterEdit = fs.readFileSync(getBalanceSeedFilePath(storageRoot, 'DEUTSCHE'), 'utf8');
  assert.throws(
    () => writeManualBalanceSeedPlan(resolution.prepared.plan),
    (error) => error.name === 'FileValidationError' && error.code === 'BALANCE_SEED_CHANGED_BEFORE_WRITE'
      && error.message === '余额种子在确认期间已变化，请重新补录'
  );
  assert.equal(fs.readFileSync(getBalanceSeedFilePath(storageRoot, 'DEUTSCHE'), 'utf8'), afterEdit);

  // 文件未变时照常写入：重新准备后补录成功，B 账户保留修改后的值。
  const fresh = prepareManualBalanceSeedSubmission(prepareArgs());
  writeManualBalanceSeedPlan(fresh.prepared.plan);
  const stored = JSON.parse(fs.readFileSync(getBalanceSeedFilePath(storageRoot, 'DEUTSCHE'), 'utf8'));
  assert.deepEqual(stored.map((record) => [record.merchantId, record.endBalance]), [['M001', 20.5], ['M002', 200]]);
});

test('列表读取后渠道跨银行段改名：旧列表的修改与删除返回 conflict，新旧两份种子文件都不变', (t) => {
  // 两份文件各有一条字段完全相同的旧格式记录（无写入者、无更新时间），只靠字段核对无法区分。
  const legacy = { merchantId: '1001', currency: 'CNY', billDate: '2026-10-31', endBalance: 0 };
  const storageRoot = setupStorage(t, { OLD: [legacy], NEW: [legacy] });
  const channels = [{ id: 9, name: 'OLD-A' }];
  const database = createFakeDatabase({ channels, templates: [] });
  const owner = { kind: 'channel', id: 9 };
  const [listed] = listOwnerSeeds({ database, storageRoot, owner }).records;
  assert.equal(listed.fileIdentity, 'old.json');

  channels[0] = { id: 9, name: 'NEW-A' };
  const files = ['OLD', 'NEW'].map((bankName) => getBalanceSeedFilePath(storageRoot, bankName));
  const before = files.map((filePath) => fs.readFileSync(filePath, 'utf8'));
  const key = { merchantId: '1001', currency: 'CNY', billDate: '2026-10-31' };
  assert.equal(updateOwnerSeed({ database, storageRoot, payload: { owner, key, expected: listed, endBalance: '77' } }).status, 'conflict');
  assert.equal(deleteOwnerSeed({ database, storageRoot, payload: { owner, key, expected: listed } }).status, 'conflict');
  assert.deepEqual(files.map((filePath) => fs.readFileSync(filePath, 'utf8')), before);

  // 改名后重新读取列表即带新文件身份，可以正常修改。
  const [relisted] = listOwnerSeeds({ database, storageRoot, owner }).records;
  assert.equal(relisted.fileIdentity, 'new.json');
  assert.equal(updateOwnerSeed({ database, storageRoot, payload: { owner, key, expected: relisted, endBalance: '77' } }).status, 'success');
  assert.equal(fs.readFileSync(files[0], 'utf8'), before[0]);
});

// ========================================================================
// v3.2.25【导入余额】：预检分类、整批写入与冲突
// ========================================================================

test.describe('导入余额（v3.2.25）', () => {
  const {
    IMPORT_CONFLICT_MESSAGE,
    applySeedImport,
    buildBalanceSeedImportActivityLog,
    previewSeedImport
  } = require('../../../src/main-process/balance-seed-management');
  const { writeBalanceAdjustments } = require('../../../src/backend/balance-adjustment-store');
  const CODES = ['CNY', 'USD', 'HKD'];
  const owner = { kind: 'channel', id: 7 };
  // parseBalanceSeedImportRows 的记录形状
  const fileRow = (rowNumber, merchantId, currency, billDate, endBalance, extra = {}) => ({
    rowNumber, merchantId, currency, billDate, endBalance, bankName: 'SCB', location: 'GB', balanceSource: '', balanceMethod: '', ...extra
  });
  const preview = (storageRoot, records, extra = {}) => previewSeedImport({
    database: createFakeDatabase(), storageRoot, owner, records, currencyCodes: CODES, ...extra
  });

  test('按银行名 / 开户地对应渠道，逐行分为新增、替换、相同；不能确认的行不导入并说明原因', (t) => {
    const storageRoot = setupStorage(t, { SCB: SCB_SEEDS });
    const { preview: result, plan } = preview(storageRoot, [
      fileRow(2, '1001', 'CNY', '2026-10-03', 200),
      fileRow(3, '1001', 'CNY', '2026-10-02', 150),
      fileRow(4, '1001', 'CNY', '2026-10-01', 120),
      // 没有这样命名的渠道或模板：不导入，按「银行名-开户地」列出
      fileRow(5, '2002', 'CNY', '2026-10-01', 5, { location: 'HK' }),
      fileRow(6, '1009', 'CNY', '2026-10-03', null, { unreadableFields: { endBalance: '为空' } }),
      // 同一天两个不同余额：不替用户选
      fileRow(7, '1010', 'CNY', '2026-10-03', 5),
      fileRow(8, '1010', 'CNY', '2026-10-03', 6),
      // 同一天两行余额相同：按一行
      fileRow(9, '1011', 'USD', '2026-10-03', 7.1),
      fileRow(10, '1011', 'USD', '2026-10-03', 7.1),
      fileRow(11, '1012', 'ZZZ', '2026-10-03', 1),
      // 银行名为空：可能是漏填，不能断定是另一家银行
      fileRow(12, '1013', 'CNY', '2026-10-03', 1, { bankName: '' }),
      // 银行名、开户地去首尾空格、不区分大小写
      fileRow(13, '1014', 'HKD', '2026-10-04', 3, { bankName: ' SCB ', location: 'GB ' }),
      // 这一天的余额属于同银行段的另一个模板
      fileRow(14, '2001', 'CNY', '2026-10-01', 5)
    ], { skippedRowCount: 2 });

    assert.deepEqual(result.rows.map((row) => [row.billDate, row.merchantId, row.currency, row.endBalance, row.status]), [
      ['2026-10-04', '1014', 'HKD', 3, 'add'],
      ['2026-10-03', '1001', 'CNY', 200, 'add'],
      ['2026-10-03', '1011', 'USD', 7.1, 'add'],
      ['2026-10-02', '1001', 'CNY', 150, 'same'],
      ['2026-10-01', '1001', 'CNY', 120, 'replace']
    ]);
    const replaced = result.rows.find((row) => row.status === 'replace');
    assert.deepEqual(replaced.previous, { endBalance: 100, originalBalance: 100, generationMethodLabel: '通过发生额计算' });
    assert.deepEqual([result.addCount, result.replaceCount, result.sameCount, result.skippedRowCount], [3, 1, 1, 2]);
    assert.deepEqual(result.unmatched, [{ channel: 'SCB-HK', rowCount: 1, rowNumbers: [5] }]);
    assert.deepEqual(result.blocked.map((item) => [item.rowNumbers, item.merchantId]), [
      [[6], '1009'], [[7, 8], '1010'], [[11], '1012'], [[12], '1013'], [[14], '2001']
    ]);
    assert.match(result.blocked[0].reason, /期末余额读不出（为空）/);
    assert.match(result.blocked[1].reason, /2 个不同的余额/);
    assert.match(result.blocked[2].reason, /币种「ZZZ」不是币种映射表里的英文代码/);
    assert.match(result.blocked[3].reason, /银行名读不出（为空）/);
    assert.match(result.blocked[4].reason, /属于「SCB-LU」/);
    // 行数守恒：文件里的每一行都有去向（导入 / 相同 / 未导入 / 找不到渠道）
    assert.equal(
      result.rows.reduce((total, row) => total + (row.status === 'add' && row.merchantId === '1011' ? 2 : 1), 0)
        + result.blocked.reduce((total, item) => total + item.rowNumbers.length, 0) + result.unmatched.reduce((total, item) => total + item.rowCount, 0),
      13
    );
    // 写入计划只含新增与替换
    assert.deepEqual([...plan.rows.keys()].sort(), result.rows.filter((row) => row.status !== 'same').map((row) => row.id).sort());
  });

  test('已有记录按银行原值比较：生成的记录先扣回余额附加值', (t) => {
    const storageRoot = setupStorage(t, { SCB: SCB_SEEDS });
    writeBalanceAdjustments(storageRoot, 'SCB', [
      { merchantId: '1001', currency: 'CNY', effectiveDate: '2026-09-01', adjustmentValue: 30, remark: '', templateName: 'SCB-GB' }
    ]);
    // 10-01「通过发生额计算」100，含附加值 30，银行原值 70；10-02「人工录入」150 即银行原值
    const same = preview(storageRoot, [fileRow(2, '1001', 'CNY', '2026-10-01', 70), fileRow(3, '1001', 'CNY', '2026-10-02', 150)]).preview;
    assert.deepEqual(same.rows.map((row) => row.status), ['same', 'same']);
    const differ = preview(storageRoot, [fileRow(2, '1001', 'CNY', '2026-10-01', 100)]).preview;
    assert.equal(differ.rows[0].status, 'replace');
    assert.deepEqual(differ.rows[0].previous, { endBalance: 100, originalBalance: 70, generationMethodLabel: '通过发生额计算' });
  });

  test('「相同 / 替换」与余额校验同一口径（差额小于 0.005 为相同，不先各自取整）；同一天多行按原值比较', (t) => {
    const { runBalanceCheck } = require('../../../src/main-process/balance-check');
    const storageRoot = setupStorage(t, { SCB: [
      seed('1001', 'CNY', '2026-10-01', 100.004, 'SCB-GB', '人工录入'),
      seed('1001', 'CNY', '2026-10-02', 100.004, 'SCB-GB', '人工录入')
    ] });
    const result = preview(storageRoot, [
      // 各自取整都是 100.00，但差额 0.008：不相同
      fileRow(2, '1001', 'CNY', '2026-10-01', 99.996),
      // 取整后 100.01 与 100.00 不同，但差额 0.002：相同
      fileRow(3, '1001', 'CNY', '2026-10-02', 100.006),
      // 同一天两行只差零点几分：不替用户选，也不取决于行的先后
      fileRow(4, '1003', 'CNY', '2026-10-03', 100.001),
      fileRow(5, '1003', 'CNY', '2026-10-03', 100.004)
    ]).preview;
    assert.deepEqual(result.rows.map((row) => [row.billDate, row.status]), [['2026-10-02', 'same'], ['2026-10-01', 'replace']]);
    assert.deepEqual(result.blocked.map((item) => [item.rowNumbers, /2 个不同的余额/.test(item.reason)]), [[[4, 5], true]]);
    // 与余额校验对同一组数字的结论一致
    const checked = runBalanceCheck({
      items: [['2026-10-01', 99.996], ['2026-10-02', 100.006]].map(([billDate, statementBalance], index) => ({
        ownerName: 'SCB-GB', bankName: 'SCB', merchantId: '1001', currency: 'CNY', billDate, statementBalance,
        fileName: '余额.xlsx', rowNumber: index + 2
      })),
      storageRoot,
      appendMissingSeeds: () => { throw new Error('不应补入'); }
    }).results.map((item) => item.status);
    assert.deepEqual(checked, ['不一致', '一致']);
  });

  test('同一天另有余额读不出的行：这一天能读出的行也不导入（不知道两行是否一致）；账号或账期读不出的行不挡别的行', (t) => {
    const storageRoot = setupStorage(t, { SCB: [] });
    const { preview: result, plan } = preview(storageRoot, [
      fileRow(2, '1001', 'CNY', '2026-10-03', 100),
      fileRow(3, '1001', 'CNY', '2026-10-03', null, { unreadableFields: { endBalance: '12,34' } }),
      // 另一天不受影响
      fileRow(4, '1001', 'CNY', '2026-10-04', 100),
      // 这一行连账期也读不出：不知道属于哪一天，不挡 10-05 的行
      fileRow(5, '1002', 'CNY', '', null, { unreadableFields: { endBalance: '为空', billDate: '为空' } }),
      fileRow(6, '1002', 'CNY', '2026-10-05', 9)
    ]);
    assert.deepEqual(result.rows.map((row) => [row.merchantId, row.billDate, row.status]), [
      ['1002', '2026-10-05', 'add'], ['1001', '2026-10-04', 'add']
    ]);
    assert.deepEqual(result.blocked.map((item) => [item.rowNumbers, item.merchantId]), [[[2], '1001'], [[3], '1001'], [[5], '1002']]);
    assert.match(result.blocked[0].reason, /这一天另有余额读不出的行（第 3 行），无法确认与本行是否一致/);
    assert.equal(plan.rows.size, 2);
  });

  test('确认后只写勾选的行：新增与替换都记为人工录入、写入者为渠道名，其他记录不变；再次预检全部相同', (t) => {
    const carried = { ...seed('1001', 'CNY', '2026-10-05', 150, 'SCB-GB'), carryForward: true };
    const storageRoot = setupStorage(t, { SCB: [...SCB_SEEDS, carried] });
    const records = [
      fileRow(2, '1001', 'CNY', '2026-10-03', 200),
      fileRow(3, '1001', 'CNY', '2026-10-01', 120),
      fileRow(4, '1001', 'CNY', '2026-10-05', 160),
      fileRow(5, '1002', 'USD', '2026-10-03', 9)
    ];
    const { preview: result, plan } = preview(storageRoot, records);
    assert.equal(result.rows.find((row) => row.billDate === '2026-10-05').previous.generationMethodLabel, '自动结转');
    const skipped = result.rows.find((row) => row.merchantId === '1002');
    const rowIds = result.rows.filter((row) => row !== skipped).map((row) => row.id);
    const before = readSeedFile(storageRoot, 'SCB');
    const now = new Date('2026-11-29T08:00:00.000Z');
    const applied = applySeedImport({ database: createFakeDatabase(), storageRoot, plan, rowIds, now });

    assert.equal(applied.status, 'success');
    assert.deepEqual([applied.addedCount, applied.replacedCount, applied.dateFrom, applied.dateTo], [1, 2, '2026-10-01', '2026-10-05']);
    const after = readSeedFile(storageRoot, 'SCB');
    const find = (list, merchantId, billDate) => list.find((record) => record.merchantId === merchantId && record.billDate === billDate);
    assert.equal(after.length, before.length + 1);
    for (const [billDate, endBalance] of [['2026-10-03', 200], ['2026-10-01', 120], ['2026-10-05', 160]]) {
      const record = find(after, '1001', billDate);
      assert.deepEqual([record.endBalance, record['生成方式'], record.templateName, record.updatedAt], [endBalance, '人工录入', 'SCB-GB', now.toISOString()]);
      assert.equal(Object.hasOwn(record, 'carryForward'), false);
    }
    // 没勾选的行不写；其余记录原样
    assert.equal(find(after, '1002', '2026-10-03'), undefined);
    assert.deepEqual(find(after, '1001', '2026-10-02'), find(before, '1001', '2026-10-02'));
    assert.deepEqual(find(after, '2001', '2026-10-01'), find(before, '2001', '2026-10-01'));

    const again = preview(storageRoot, records.slice(0, 3)).preview;
    assert.deepEqual(again.rows.map((row) => row.status), ['same', 'same', 'same']);
  });

  test('确认期间要写的记录变了、键被别处写入或渠道改名：整批不写，返回 conflict；选择无效时报错', (t) => {
    const storageRoot = setupStorage(t, { SCB: SCB_SEEDS });
    const database = createFakeDatabase();
    const records = [fileRow(2, '1001', 'CNY', '2026-10-03', 200), fileRow(3, '1001', 'CNY', '2026-10-01', 120)];
    const filePath = getBalanceSeedFilePath(storageRoot, 'SCB');
    const write = (list) => fs.writeFileSync(filePath, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
    const original = readSeedFile(storageRoot, 'SCB');
    const allIds = (result) => result.rows.map((row) => row.id);

    // 替换的记录在预检后被改过
    let { preview: result, plan } = preview(storageRoot, records);
    write(original.map((record) => (record.merchantId === '1001' && record.billDate === '2026-10-01' ? { ...record, endBalance: 101 } : record)));
    let content = fs.readFileSync(filePath, 'utf8');
    let applied = applySeedImport({ database, storageRoot, plan, rowIds: allIds(result) });
    assert.deepEqual([applied.status, applied.message], ['conflict', IMPORT_CONFLICT_MESSAGE]);
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);

    // 新增的键在预检后被别处写入
    write(original);
    ({ preview: result, plan } = preview(storageRoot, records));
    write([...original, seed('1001', 'CNY', '2026-10-03', 1, 'SCB-GB')]);
    content = fs.readFileSync(filePath, 'utf8');
    applied = applySeedImport({ database, storageRoot, plan, rowIds: allIds(result) });
    assert.equal(applied.status, 'conflict');
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);

    // 渠道在预检后改名
    write(original);
    ({ preview: result, plan } = preview(storageRoot, records));
    const renamed = createFakeDatabase({ channels: [{ id: 7, name: 'SCB-SG' }] });
    assert.equal(applySeedImport({ database: renamed, storageRoot, plan, rowIds: allIds(result) }).status, 'conflict');

    // 没有选择、或带了预检里没有的行号
    for (const rowIds of [[], [999], allIds(result).concat(999)]) {
      assert.throws(
        () => applySeedImport({ database, storageRoot, plan, rowIds }),
        (error) => error instanceof BalanceSeedManagementError && error.code === 'BALANCE_SEED_IMPORT_SELECTION_INVALID'
      );
    }
    assert.deepEqual(readSeedFile(storageRoot, 'SCB'), original);
  });

  test('v3.2.31 不限所选渠道：一个文件的多家银行、共用地区各归各的渠道，写入者记各自的「银行-地区」', (t) => {
    const storageRoot = setupStorage(t, { SCB: SCB_SEEDS, 汇丰: [seed('H1', 'USD', '2026-10-01', 1, '汇丰-US')] });
    const database = createFakeDatabase({ channels: [{ id: 7, name: 'SCB-GB', sharedLocations: ['AU'] }] });
    const { preview: result, plan } = previewSeedImport({
      database, storageRoot, records: [
        fileRow(2, '1001', 'CNY', '2026-10-03', 200),
        fileRow(3, 'A1', 'CNY', '2026-10-03', 2, { location: 'AU' }),
        fileRow(4, '2001', 'CNY', '2026-10-03', 3, { location: 'LU' }),
        fileRow(5, 'H1', 'USD', '2026-10-01', 4, { bankName: '汇丰', location: 'US' }),
        fileRow(6, 'D1', 'USD', '2026-10-01', 4, { bankName: '汇丰', location: 'GB' }),
        // 同一银行、同一账号 + 币种 + 日期写在两个开户地下：不替用户选
        fileRow(7, 'B1', 'CNY', '2026-10-03', 5), fileRow(8, 'B1', 'CNY', '2026-10-03', 5, { location: 'AU' })
      ], currencyCodes: CODES
    });
    assert.deepEqual(result.rows.map((row) => [row.channel, row.merchantId, row.status]).sort(),
      [['SCB-AU', 'A1', 'add'], ['SCB-GB', '1001', 'add'], ['SCB-LU', '2001', 'add'], ['汇丰-US', 'H1', 'replace']].sort());
    assert.deepEqual(result.unmatched.map((item) => item.channel), ['汇丰-GB']);
    assert.match(result.blocked[0].reason, /分别写在 「SCB-GB」、「SCB-AU」 下/);
    const applied = applySeedImport({ database, storageRoot, plan, rowIds: result.rows.map((row) => row.id) });
    assert.deepEqual([applied.status, applied.addedCount, applied.replacedCount], ['success', 3, 1]);
    const writers = Object.fromEntries(readSeedFile(storageRoot, 'SCB').filter((record) => record.billDate === '2026-10-03')
      .map((record) => [record.merchantId, record.templateName]));
    assert.deepEqual(writers, { 1001: 'SCB-GB', A1: 'SCB-AU', 2001: 'SCB-LU' });
    assert.equal(readSeedFile(storageRoot, '汇丰')[0].endBalance, 4);

    // 共用地区写入的记录归该渠道，同银行的其他模板看不到；在余额管理里修改后仍记在该地区名下
    const channelOwner = { kind: 'channel', id: 7 };
    const listed = listOwnerSeeds({ database, storageRoot, owner: channelOwner }).records.find((record) => record.merchantId === 'A1');
    assert.equal(listed.templateName, 'SCB-AU');
    assert.equal(listOwnerSeeds({ database, storageRoot, owner: { kind: 'template', id: 3 } }).records.some((record) => record.merchantId === 'A1'), false);
    const updated = updateOwnerSeed({ database, storageRoot, payload: { owner: channelOwner, key: listed, expected: listed, endBalance: 9 } });
    assert.equal(updated.record.templateName, 'SCB-AU');
  });

  test('v3.2.31 共用地区：账户表里的地区或已有余额的归属与文件的开户地不同时不能新增、替换', (t) => {
    const storageRoot = setupStorage(t, { SCB: [seed('OLD', 'CNY', '2026-10-03', 1, 'SCB-GB'), seed('A2', 'CNY', '2026-10-03', 1, 'SCB-GB')] });
    const database = createFakeDatabase({ channels: [{ id: 7, name: 'SCB-GB', sharedLocations: ['AU'] }], accountLocations: { G1: 'GB', A2: 'AU' } });
    const { preview } = previewSeedImport({ database, storageRoot, records: [
      fileRow(2, 'G1', 'CNY', '2026-10-03', 2, { location: 'AU' }),
      fileRow(3, 'OLD', 'CNY', '2026-10-03', 2, { location: 'AU' }),
      // 升级前按 SCB-GB 写入、账户表里属于 AU：以账户表为准，可以替换
      fileRow(4, 'A2', 'CNY', '2026-10-03', 2, { location: 'AU' }),
      fileRow(5, 'NEW', 'CNY', '2026-10-03', 2, { location: 'AU' })
    ], currencyCodes: CODES });
    assert.deepEqual(preview.rows.map((row) => [row.merchantId, row.channel, row.status]), [['A2', 'SCB-AU', 'replace'], ['NEW', 'SCB-AU', 'add']]);
    assert.deepEqual(preview.blocked.map((row) => [row.merchantId, /属于「SCB-GB」/.test(row.reason)]), [['G1', true], ['OLD', true]]);
  });

  test('v3.2.31 各自独立的渠道：账户表里属于别的地区、或其他日期的余额记在别的渠道时不能新增、替换', (t) => {
    const storageRoot = setupStorage(t, { SCB: [
      seed('T1', 'CNY', '2026-10-03', 1, 'SCB-GB'), seed('S1', 'CNY', '2026-10-01', 1, 'SCB-LU'), seed('S1', 'USD', '2026-10-01', 1, 'SCB-GB'),
      seed('S2', 'CNY', '2026-10-01', 1, 'SCB-旧名'), seed('S3', 'CNY', '2026-10-01', 1, 'SCB-GB-子模板-1')
    ] });
    const database = createFakeDatabase({ accountLocations: { T1: 'LU', T2: 'LU', T3: 'GB' } });
    const { preview } = previewSeedImport({ database, storageRoot, records: [
      fileRow(2, 'T1', 'CNY', '2026-10-03', 2), fileRow(3, 'T2', 'CNY', '2026-10-03', 2), fileRow(4, 'T3', 'CNY', '2026-10-03', 2),
      // 账户表里没有：看该账号 + 币种其他日期的余额；写入者已改名的不作数
      fileRow(5, 'S1', 'CNY', '2026-10-03', 2), fileRow(6, 'S1', 'USD', '2026-10-03', 2),
      fileRow(7, 'S2', 'CNY', '2026-10-03', 2), fileRow(8, 'S3', 'CNY', '2026-10-03', 2), fileRow(9, 'NEW', 'CNY', '2026-10-03', 2)
    ], currencyCodes: CODES });
    assert.deepEqual(preview.blocked.map((row) => [row.merchantId, row.currency, /属于「SCB-LU」/.test(row.reason)]),
      [['T1', 'CNY', true], ['T2', 'CNY', true], ['S1', 'CNY', true]]);
    assert.deepEqual(preview.rows.map((row) => `${row.merchantId} ${row.currency} ${row.status}`).sort(),
      ['NEW CNY add', 'S1 USD add', 'S2 CNY add', 'S3 CNY add', 'T3 CNY add']);
  });

  test('v3.2.31 账户表与已有余额都查不到归属的账号：同一文件里各日期写在不同开户地下时不导入，能查到的按查到的', (t) => {
    const storageRoot = setupStorage(t, { SCB: [] });
    const records = (account) => [fileRow(2, account, 'CNY', '2026-10-01', 1), fileRow(3, account, 'CNY', '2026-10-02', 2, { location: 'LU' })];
    const run = (rows, database = createFakeDatabase({ accountLocations: { T1: 'LU' } })) => previewSeedImport({ database, storageRoot, records: rows, currencyCodes: CODES }).preview;
    const undecided = run(records('NEW'));
    assert.deepEqual([undecided.rows.length, undecided.blocked.map((row) => /「SCB-GB」、「SCB-LU」 下/.test(row.reason))], [0, [true, true]]);
    assert.deepEqual(run(records('T1')).rows.map((row) => [row.channel, row.status]), [['SCB-LU', 'add']]);
    assert.equal(run([...records('NEW').slice(0, 1), fileRow(3, 'NEW', 'USD', '2026-10-02', 2, { location: 'LU' })]).rows.length, 2);
    const shared = createFakeDatabase({ channels: [{ id: 7, name: 'SCB-GB', sharedLocations: ['LU'] }], templates: [] });
    assert.equal(run(records('NEW'), shared).blocked.length, 2);
    // 另一天的开户地找不到渠道、对应多个模板、或那一行的余额读不出：同样写明了另一个开户地
    const onlyGb = createFakeDatabase({ channels: [{ id: 7, name: 'SCB-GB' }], templates: [] });
    const unmatched = run(records('NEW'), onlyGb);
    assert.deepEqual([unmatched.rows.length, unmatched.blocked.map((row) => /「SCB-GB」、「SCB-LU」 下/.test(row.reason))], [0, [true]]);
    const severalLu = createFakeDatabase({ channels: [{ id: 7, name: 'SCB-GB' }], templates: [{ id: 3, name: 'SCB-LU-甲', channelId: null }, { id: 4, name: 'SCB-LU-乙', channelId: null }] });
    assert.deepEqual([run(records('NEW'), severalLu).rows.length, run(records('NEW'), severalLu).blocked.length], [0, 2]);
    const unreadable = records('NEW');
    unreadable[1] = { ...unreadable[1], endBalance: null, unreadableFields: { endBalance: '#N/A' } };
    assert.equal(run(unreadable).rows.length, 0);
  });

  test('v3.2.31 同一「银行名-开户地」对应多个模板时按当前选中的归属；没有选中其中之一时拦下', (t) => {
    const storageRoot = setupStorage(t, { SCB: [] });
    const database = createFakeDatabase({ channels: [], templates: [{ id: 3, name: 'SCB-GB-甲', channelId: null }, { id: 4, name: 'SCB-GB-乙', channelId: null }] });
    const run = (selected) => previewSeedImport({ database, storageRoot, owner: selected, records: [fileRow(2, '1001', 'CNY', '2026-10-03', 1)] }).preview;
    assert.deepEqual(run({ kind: 'template', id: 4 }).rows.map((row) => row.channel), ['SCB-GB-乙']);
    const ambiguous = run(null);
    assert.equal(ambiguous.rows.length, 0);
    assert.match(ambiguous.blocked[0].reason, /对应多个渠道或模板（「SCB-GB-甲」、「SCB-GB-乙」）/);
  });

  test('v3.2.31 多家银行的余额文件中途冲突或写入失败：已写的全部还原', (t) => {
    const hsbc = [seed('H1', 'USD', '2026-10-01', 1, '汇丰-US')];
    const storageRoot = setupStorage(t, { SCB: SCB_SEEDS, 汇丰: hsbc });
    const database = createFakeDatabase();
    const records = [fileRow(2, '1001', 'CNY', '2026-10-03', 200), fileRow(3, 'H1', 'USD', '2026-10-01', 4, { bankName: '汇丰', location: 'US' })];
    const { preview: result, plan } = previewSeedImport({ database, storageRoot, records, currencyCodes: CODES });
    const rowIds = result.rows.map((row) => row.id);
    const hsbcPath = getBalanceSeedFilePath(storageRoot, '汇丰');
    const scbBefore = fs.readFileSync(getBalanceSeedFilePath(storageRoot, 'SCB'), 'utf8');

    // 第二家银行的记录在确认期间变了
    fs.writeFileSync(hsbcPath, JSON.stringify([{ ...hsbc[0], endBalance: 2 }]), 'utf8');
    assert.equal(applySeedImport({ database, storageRoot, plan, rowIds }).status, 'conflict');
    assert.equal(fs.readFileSync(getBalanceSeedFilePath(storageRoot, 'SCB'), 'utf8'), scbBefore);
    // 第二家银行的余额文件读不出来
    fs.writeFileSync(hsbcPath, '{坏', 'utf8');
    assert.throws(() => applySeedImport({ database, storageRoot, plan, rowIds }));
    assert.equal(fs.readFileSync(getBalanceSeedFilePath(storageRoot, 'SCB'), 'utf8'), scbBefore);
    assert.equal(fs.readFileSync(hsbcPath, 'utf8'), '{坏');
    // 预检后取消了共用地区 / 删了模板：整批不写
    assert.equal(applySeedImport({ database: createFakeDatabase({ templates: [] }), storageRoot, plan, rowIds }).status, 'conflict');
  });

  test('账期晚于今天（本机日期）的行不导入；当天的可以', (t) => {
    const storageRoot = setupStorage(t, { SCB: SCB_SEEDS });
    const now = new Date(2026, 9, 3, 9, 0, 0);
    const result = preview(storageRoot, [fileRow(2, '1001', 'CNY', '2026-10-03', 200), fileRow(3, '1001', 'CNY', '2026-10-04', 210)], { now }).preview;
    assert.deepEqual(result.rows.map((row) => [row.billDate, row.status]), [['2026-10-03', 'add']]);
    assert.deepEqual(result.blocked.map((item) => [item.rowNumbers, item.reason]), [[[3], '账期 2026-10-04 晚于今天，请核对文件里的账单日期']]);
  });

  test('余额种子文件有读不出来的内容时预检报错，不据残缺的记录比较', (t) => {
    const storageRoot = setupStorage(t, { SCB: [...SCB_SEEDS, { merchantId: '', currency: 'CNY', billDate: '2026-10-01', endBalance: 1 }] });
    assert.throws(() => preview(storageRoot, [fileRow(2, '1001', 'CNY', '2026-10-03', 200)]), /无法识别/);
  });

  test('活动日志不写完整账号与余额：账号只留末 4 位，记新增 / 替换条数、账期与被替换记录的原生成方式', (t) => {
    const storageRoot = setupStorage(t, { SCB: [seed('6222020000001001', 'CNY', '2026-10-01', 100, 'SCB-GB')] });
    const { preview: result, plan } = preview(storageRoot, [
      fileRow(2, '6222020000001001', 'CNY', '2026-10-01', 123456.78),
      fileRow(3, '6222020000001001', 'CNY', '2026-10-02', 223456.78)
    ]);
    const applied = applySeedImport({ database: createFakeDatabase(), storageRoot, plan, rowIds: result.rows.map((row) => row.id) });
    const log = buildBalanceSeedImportActivityLog(applied, { fileName: '余额.xlsx' });
    const text = [log.message, ...log.details].join('\n');
    assert.equal(log.message, '导入余额成功');
    assert.match(text, /新增：1 条/);
    assert.match(text, /替换：1 条/);
    assert.match(text, /被替换记录的原生成方式：通过发生额计算 1 条/);
    assert.match(text, /账期：2026-10-01 ~ 2026-10-02/);
    assert.match(text, /\*\*\*\*1001 CNY/);
    assert.doesNotMatch(text, /6222020000001001|123456|223456/);
  });

  test('活动日志的文件名、所属名称按文件里读到的全部账号脱敏（含未导入、未勾选的行）', (t) => {
    const storageRoot = setupStorage(t, { SCB: [] });
    const { preview: result, plan } = preview(storageRoot, [
      fileRow(2, 'ABC123', 'CNY', '2026-10-01', 1),
      fileRow(3, 'XYZ789', 'CNY', '2026-10-01', 2),
      // 另一开户地、读不出余额的行里的账号同样计入
      fileRow(4, 'OTHER55', 'CNY', '2026-10-01', 3, { location: 'LU' }),
      fileRow(5, 'BAD66', 'CNY', '2026-10-01', null, { unreadableFields: { endBalance: '为空' } })
    ]);
    assert.deepEqual([...plan.fileAccounts].sort(), ['ABC123', 'BAD66', 'OTHER55', 'XYZ789']);
    // 只勾选 XYZ789；文件以未勾选的账号命名
    const applied = applySeedImport({
      database: createFakeDatabase(), storageRoot, plan,
      rowIds: result.rows.filter((row) => row.merchantId === 'XYZ789').map((row) => row.id)
    });
    const maskText = (text) => plan.fileAccounts.reduce((masked, account) => masked.split(account).join('（账号）'), String(text));
    const log = buildBalanceSeedImportActivityLog(applied, { fileName: 'ABC123-OTHER55.xlsx', maskText });
    const text = log.details.join('\n');
    assert.match(text, /文件：（账号）-（账号）\.xlsx/);
    assert.match(text, /渠道：SCB-GB/);
    assert.doesNotMatch(text, /ABC123|OTHER55|BAD66/);
  });
});
