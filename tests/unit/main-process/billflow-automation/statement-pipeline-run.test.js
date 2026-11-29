'use strict';

// v3.2.25 Billflow 自动化：生成管线 runTask 的端到端单测（Codex 审查第 1 轮的修复）。
//   余额文件、余额附加值、写出记录、结转、余额校验都是真实实现；映射与生成（main.js 的接缝）用替身：
//   generateDetail 按用例给的交易行写出明细账单，并经写出记录写入各账号当天的余额，模拟生成流程的结果。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');

const { createStatementPipeline } = require('../../../../src/main-process/billflow-automation/statement-pipeline');
const { AutomationTaskError } = require('../../../../src/main-process/billflow-automation/exchange-protocol');
const {
  getBalanceSeedFilePath,
  readBalanceSeedRecordsStrict,
  upsertBalanceSeedRecord
} = require('../../../../src/backend/balance-seed-store');
const {
  consolidateBalanceStatementRows,
  extractBalanceStatementRows
} = require('../../../../src/main-process/balance-check');
const { readRows } = require('../../../../src/backend/file-service');

const ROOT = path.join(__dirname, '../../../..');
const CHANNEL = '自动行-甲';
const BANK = '自动行';
const A1 = '6222020000000001';
const A2 = '6222020000000002';
const DETAIL_HEADER = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance'];
const CODES = ['CNY', 'USD', 'HKD'];

function createDatabase() {
  const channels = [{ id: 7, name: CHANNEL }];
  const templates = [{ id: 1, name: `${CHANNEL}-明细`, channelId: 7, channelName: CHANNEL }];
  return {
    getStatementChannel: (id) => channels.find((channel) => channel.id === Number(id)) || null,
    listStatementChannels: () => channels.map((channel) => ({ ...channel })),
    listTemplates: () => templates.map((template) => ({ ...template })),
    getTemplate: (id) => templates.find((template) => template.id === Number(id)) || null,
    listAutomationInstitutionBindings: () => [
      { institutionCode: 'AUTO', ownerKind: 'channel', ownerId: 7, ownerName: CHANNEL, valid: true }
    ]
  };
}

function seed(storageRoot, merchantId, billDate, endBalance, generationMethod = '人工录入', currency = 'CNY') {
  const result = upsertBalanceSeedRecord(storageRoot, {
    templateName: CHANNEL, merchantId, currency, billDate, endBalance, generationMethod, overwrite: true
  });
  assert.equal(result.status, 'success');
}

function seedsOf(storageRoot, merchantId = null) {
  return readBalanceSeedRecordsStrict(storageRoot, BANK)
    .filter((record) => !merchantId || record.merchantId === merchantId)
    .sort((left, right) => `${left.merchantId}|${left.billDate}`.localeCompare(`${right.merchantId}|${right.billDate}`))
    .map((record) => [
      record.merchantId, record.billDate, record.endBalance,
      record.carryForward === true ? '自动结转' : record.generationMethod
    ]);
}

// transactions：[[billDate, merchantId, currency, credit]]；balances：[[merchantId, billDate, endBalance]]（生成流程写入的余额）；
//   不给 balances 时按“上一日余额 + 当天收入”逐账号逐日计算（模拟「通过发生额计算」）。
function setup(t, { balanceRows = null, noBalance = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-pipeline-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(storageRoot, { recursive: true });
  const state = { transactions: [], warnings: [], generated: 0, seenBeforeGenerate: null };
  const runtime = {
    database: createDatabase(),
    getStorageRoot: () => storageRoot,
    getBalanceTemplatePath: () => path.join(ROOT, 'assets', '余额账单模版.xlsx'),
    getBlockingMessage: () => '',
    getCurrencyCodes: () => CODES,
    sanitizeFileName: (value) => String(value),
    identifyInputFile: (filePath) => [{
      id: 1,
      name: path.basename(filePath).startsWith('balance') ? `${CHANNEL}-余额账单` : `${CHANNEL}-明细`,
      templateType: path.basename(filePath).startsWith('balance') ? 'balance' : 'detail',
      ownerKey: 'channel:7',
      ownerName: CHANNEL
    }],
    previewDetailImport: async () => ({ status: 'ready', prepared: {} }),
    generateDetail: ({ outputJournal, outputRoot }) => {
      state.generated += 1;
      state.seenBeforeGenerate = seedsOf(storageRoot);
      if (state.warnings.length) return { detail: null, warnings: state.warnings, detailBillDates: [] };
      const filePath = path.join(outputRoot, 'detail.xlsx');
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
        DETAIL_HEADER,
        ...state.transactions.map(([billDate, merchantId, currency, credit]) => [billDate, merchantId, currency, credit, 0, ''])
      ]), 'Sheet1');
      outputJournal.write(filePath, () => XLSX.writeFile(book, filePath));
      if (!noBalance) {
        // 逐账号逐日：上一日余额（余额文件里早于当天的最近一条）+ 当天收入
        const byKey = new Map();
        state.transactions.filter(([billDate]) => billDate).forEach(([billDate, merchantId, currency, credit]) => {
          const key = JSON.stringify([merchantId, currency, billDate]);
          byKey.set(key, (byKey.get(key) || 0) + Number(credit));
        });
        [...byKey.entries()].sort(([left], [right]) => left.localeCompare(right)).forEach(([key, credit]) => {
          const [merchantId, currency, billDate] = JSON.parse(key);
          const previous = readBalanceSeedRecordsStrict(storageRoot, BANK)
            .filter((record) => record.merchantId === merchantId && record.currency === currency && record.billDate < billDate)
            .sort((left, right) => left.billDate.localeCompare(right.billDate)).pop();
          outputJournal.write(getBalanceSeedFilePath(storageRoot, BANK), () => upsertBalanceSeedRecord(storageRoot, {
            templateName: CHANNEL, merchantId, currency, billDate,
            endBalance: (previous ? previous.endBalance : 0) + credit,
            generationMethod: '通过发生额计算', overwrite: true
          }));
        });
      }
      return {
        detail: { filePath, fileName: 'detail.xlsx' },
        warnings: [],
        detailBillDates: state.transactions.map(([billDate]) => billDate).filter(Boolean)
      };
    },
    readBalanceStatementFiles: () => {
      const mappedRows = [DETAIL_HEADER, ...(balanceRows || []).map(([billDate, merchantId, currency, balance]) => (
        [billDate, merchantId, currency, '', '', balance]
      ))];
      mappedRows.rowMetas = (balanceRows || []).map((_row, index) => ({ sourceRowNumber: index + 2 }));
      mappedRows.issues = [];
      return { session: { rows: extractBalanceStatementRows({ mappedRows, ownerName: CHANNEL, fileName: 'balance.xlsx' }) } };
    }
  };
  const pipeline = createStatementPipeline({ runtime });
  const run = async ({ billType = 'B', startDate, endDate = startDate, transactions = [], previous = null, withBalanceFile = false } = {}) => {
    state.transactions = transactions;
    const stagingDirectory = fs.mkdtempSync(path.join(base, 'staging-'));
    const stagedFiles = billType === 'D' ? [] : [
      { name: 'detail.xlsx', filePath: path.join(stagingDirectory, 'detail.xlsx'), rows: transactions.length },
      ...(withBalanceFile ? [{ name: 'balance.xlsx', filePath: path.join(stagingDirectory, 'balance.xlsx') }] : [])
    ];
    const delivered = { outputs: null, state: null, balance: null };
    const result = await pipeline.runTask({
      request: { institutionCode: 'AUTO', billType, startDate, endDate },
      stagedFiles,
      stagingDirectory,
      previousSeedMarks: previous ? previous.seedMarks : [],
      previousSeedRestores: previous ? previous.seedRestores : [],
      deliver: (outputs, deliverState) => {
        delivered.outputs = outputs;
        delivered.state = deliverState;
        const balanceOutput = outputs.find((output) => output.billType === 'BALANCE');
        delivered.balance = readRows(balanceOutput.sourcePath).slice(1);
        return outputs;
      }
    });
    return { ...result, delivered };
  };
  return { storageRoot, state, run };
}

const rejects = (promise, code, pattern = null) => assert.rejects(promise, (error) => (
  error instanceof AutomationTaskError && error.code === code && (!pattern || pattern.test(error.message))
));

test('有交易但没有按交易生成余额（模板的 Balance 为「无」）：不把上一日余额结转成当天的余额，任务失败且余额管理还原', async (t) => {
  const context = setup(t, { noBalance: true });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  seed(context.storageRoot, A2, '2026-11-20', 50);
  const before = seedsOf(context.storageRoot);
  await rejects(
    context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]] }),
    'AUTOMATION_BALANCE_NOT_GENERATED',
    /有交易的账号没有生成当天的余额（\*\*\*\*0001（CNY））/
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);
});

test('任务开始日之前就缺日期（漏跑了某天）：生成之前报断档，不靠本次生成的记录证明余额链连续', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  const before = seedsOf(context.storageRoot);
  await rejects(
    context.run({ startDate: '2026-11-23', transactions: [['2026-11-23', A1, 'CNY', 10]] }),
    'AUTOMATION_BALANCE_GAP',
    /余额断档/
  );
  assert.equal(context.state.generated, 0);
  assert.deepEqual(seedsOf(context.storageRoot), before);
});

test('多日任务、前几天没有交易：先补上无交易日，有交易的那天接着上一日余额算，之后的日期再接着结转', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  seed(context.storageRoot, A2, '2026-11-20', 50);
  const result = await context.run({
    startDate: '2026-11-21', endDate: '2026-11-24', transactions: [['2026-11-23', A1, 'CNY', 10]]
  });
  // 生成时已能看到 21、22 日的余额（生成前结转），所以 23 日按 22 日接着算
  assert.ok(context.state.seenBeforeGenerate.some(([merchantId, billDate]) => merchantId === A1 && billDate === '2026-11-22'));
  assert.deepEqual(seedsOf(context.storageRoot, A1), [
    [A1, '2026-11-20', 100, '人工录入'],
    [A1, '2026-11-21', 100, '自动结转'],
    [A1, '2026-11-22', 100, '自动结转'],
    [A1, '2026-11-23', 110, '通过发生额计算'],
    // 24 日接着生成后的 110，不是生成前按 100 补的那条
    [A1, '2026-11-24', 110, '自动结转']
  ]);
  assert.deepEqual(seedsOf(context.storageRoot, A2).map(([, billDate, endBalance, method]) => [billDate, endBalance, method]), [
    ['2026-11-20', 50, '人工录入'], ['2026-11-21', 50, '自动结转'], ['2026-11-22', 50, '自动结转'],
    ['2026-11-23', 50, '自动结转'], ['2026-11-24', 50, '自动结转']
  ]);
  assert.equal(result.delivered.balance.length, 8);
  assert.ok(result.notes.includes('无交易结转：补入 7 条余额'));
});

test('同一个任务里隔天才有交易、生成流程报断档：说明是任务内隔天交易，不说成漏跑', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  context.state.warnings = [{
    type: 'balance-gap-confirm',
    gaps: [{ merchantId: A1, currency: 'CNY', anchorDate: '2026-11-21', anchorSource: 'file', targetBillDate: '2026-11-23', missingFrom: '2026-11-22', missingTo: '2026-11-22' }]
  }];
  const before = seedsOf(context.storageRoot);
  await rejects(
    context.run({ startDate: '2026-11-21', endDate: '2026-11-23', transactions: [['2026-11-21', A1, 'CNY', 1], ['2026-11-23', A1, 'CNY', 1]] }),
    'AUTOMATION_BALANCE_GAP_IN_TASK',
    /按天分别投递/
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);
});

test('明细逐行自检：账单日期为空的交易、不在任务区间内的日期、不是币种表代码的币种（ZZZ、小写 usd）都判失败', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  const before = seedsOf(context.storageRoot);
  const day = '2026-11-21';
  await rejects(
    context.run({ startDate: day, transactions: [[day, A1, 'CNY', 10], ['', A1, 'CNY', 5]] }),
    'AUTOMATION_DETAIL_DATE_MISSING',
    /有 1 行交易没有可识别的账单日期（明细第 3 行）/
  );
  await rejects(
    context.run({ startDate: day, transactions: [[day, A1, 'CNY', 10], ['2026-11-22', A1, 'CNY', 5]] }),
    'AUTOMATION_DATE_OUT_OF_RANGE'
  );
  for (const currency of ['ZZZ', 'usd']) {
    await rejects(
      context.run({ startDate: day, transactions: [[day, A1, 'CNY', 10], [day, A2, currency, 5]] }),
      'AUTOMATION_CURRENCY_INVALID',
      new RegExp(`币种不是币种映射表里的英文代码（「${currency}」，明细第 3 行）`)
    );
  }
  assert.deepEqual(seedsOf(context.storageRoot), before);
});

test('重新投递（内容不同）：上一次覆盖过的原余额放回去，不是删掉；上一次新增的记录照常撤回', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  // 任务日已有一条人工录入的余额，与生成结果同值：第一次投递用生成的记录覆盖了它
  seed(context.storageRoot, A1, '2026-11-21', 110);
  seed(context.storageRoot, A2, '2026-11-20', 50);
  const first = await context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]] });
  assert.deepEqual(seedsOf(context.storageRoot), [
    [A1, '2026-11-20', 100, '人工录入'], [A1, '2026-11-21', 110, '通过发生额计算'],
    [A2, '2026-11-20', 50, '人工录入'], [A2, '2026-11-21', 50, '自动结转']
  ]);
  assert.equal(first.seedRestores.length, 1);
  assert.deepEqual(
    [first.seedRestores[0].record.merchantId, first.seedRestores[0].record.endBalance, first.seedRestores[0].record.generationMethod],
    [A1, 110, '人工录入']
  );
  assert.deepEqual(first.delivered.state.seedRestores, first.seedRestores);
  // 重新投递：这次 A1 没有交易、A2 有交易
  const second = await context.run({
    startDate: '2026-11-21', transactions: [['2026-11-21', A2, 'CNY', 5]], previous: first
  });
  // 生成时看到的是恢复后的人工余额，不是上一次生成的记录
  assert.ok(context.state.seenBeforeGenerate.some((row) => row.join('|') === [A1, '2026-11-21', 110, '人工录入'].join('|')));
  assert.deepEqual(seedsOf(context.storageRoot), [
    [A1, '2026-11-20', 100, '人工录入'], [A1, '2026-11-21', 110, '人工录入'],
    [A2, '2026-11-20', 50, '人工录入'], [A2, '2026-11-21', 55, '通过发生额计算']
  ]);
  assert.ok(second.notes.some((note) => /已撤回上一次投递写入的 2 条余额记录（其中 1 条恢复为被覆盖前的原记录）/.test(note)));
  assert.deepEqual(second.seedRestores, []);
});

test('A 类：银行余额账单补入新账号首日的余额后，把区间内余下的日期结转上；有行未参与校验时回执里说明', async (t) => {
  const context = setup(t, {
    balanceRows: [
      ['2026-11-21', A1, 'CNY', 110],
      // 新账号：余额管理里还没有记录
      ['2026-11-21', A2, 'CNY', 70],
      // 读不出余额的行：无法校验
      ['2026-11-22', A1, 'CNY', 'abc'],
      // 不在任务区间内
      ['2026-11-30', A1, 'CNY', 1]
    ]
  });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  const result = await context.run({
    billType: 'A', startDate: '2026-11-21', endDate: '2026-11-23',
    transactions: [['2026-11-21', A1, 'CNY', 10]], withBalanceFile: true
  });
  assert.deepEqual(seedsOf(context.storageRoot, A2), [
    [A2, '2026-11-21', 70, '余额账单'], [A2, '2026-11-22', 70, '自动结转'], [A2, '2026-11-23', 70, '自动结转']
  ]);
  assert.equal(result.delivered.balance.length, 6);
  assert.match(result.resultMessage, /银行余额账单有部分行未参与校验（无法校验 1 行，日期不在任务区间内 1 行），其余 2 行已核对/);
  assert.equal(result.delivered.state.resultMessage, result.resultMessage);
  assert.doesNotMatch(result.resultMessage, /6222/);
});

test('D 类（没有文件）：只结转，余额账单逐日给出；回执说明为空', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  const result = await context.run({ billType: 'D', startDate: '2026-11-21', endDate: '2026-11-22' });
  assert.equal(context.state.generated, 0);
  assert.deepEqual(seedsOf(context.storageRoot, A1).slice(1), [[A1, '2026-11-21', 100, '自动结转'], [A1, '2026-11-22', 100, '自动结转']]);
  assert.equal(result.resultMessage, '');
  assert.equal(result.seedMarks.length, 2);
});
