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
const { FileValidationError, readRows } = require('../../../../src/backend/file-service');
const { createStatementOutputJournal } = require('../../../../src/main-process/statement-output-rollback');

const ROOT = path.join(__dirname, '../../../..');
const CHANNEL = '自动行-甲';
const OTHER_CHANNEL = '自动行-乙';
const BANK = '自动行';
const A1 = '6222020000000001';
const A2 = '6222020000000002';
const DETAIL_HEADER = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance'];
const CODES = ['CNY', 'USD', 'HKD'];

function createDatabase() {
  // 自动行-乙：与甲共用余额文件（自动行.json）、没有绑定银行代码的另一个渠道
  const channels = [{ id: 7, name: CHANNEL }, { id: 8, name: OTHER_CHANNEL }];
  const templates = [{ id: 1, name: `${CHANNEL}-明细`, channelId: 7, channelName: CHANNEL }];
  return {
    getStatementChannel: (id) => channels.find((channel) => channel.id === Number(id)) || null,
    listRememberedSharedOutputNames: () => [],
    resolveStatementAccountLocation: () => ({ status: 'account-not-found' }),
    listStatementBankAccountLocations: () => [],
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
function setup(t, { balanceRows = null, noBalance = false, balanceError = null, balanceThrow = null, preview = null, pipelineOptions = {} } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-pipeline-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const storageRoot = path.join(base, 'storage');
  fs.mkdirSync(storageRoot, { recursive: true });
  const state = { transactions: [], warnings: [], generated: 0, seenBeforeGenerate: null, scopeBlocking: '' };
  const runtime = {
    database: createDatabase(),
    getStorageRoot: () => storageRoot,
    getBalanceTemplatePath: () => path.join(ROOT, 'assets', '余额账单模版.xlsx'),
    getBlockingMessage: () => '',
    getScopeBlockingMessage: () => state.scopeBlocking,
    getCurrencyCodes: () => CODES,
    sanitizeFileName: (value) => String(value),
    identifyInputFile: (filePath) => [{
      id: 1,
      name: path.basename(filePath).startsWith('balance') ? `${CHANNEL}-余额账单` : `${CHANNEL}-明细`,
      templateType: path.basename(filePath).startsWith('balance') ? 'balance' : 'detail',
      ownerKey: 'channel:7',
      ownerName: CHANNEL
    }],
    previewDetailImport: async () => preview || { status: 'ready', prepared: {} },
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
      if (balanceThrow) throw balanceThrow;
      if (balanceError) return { error: balanceError };
      const mappedRows = [DETAIL_HEADER, ...(balanceRows || []).map(([billDate, merchantId, currency, balance]) => (
        [billDate, merchantId, currency, '', '', balance]
      ))];
      mappedRows.rowMetas = (balanceRows || []).map((_row, index) => ({ sourceRowNumber: index + 2 }));
      mappedRows.issues = [];
      return { session: { rows: extractBalanceStatementRows({ mappedRows, ownerName: CHANNEL, fileName: 'balance.xlsx' }) } };
    }
  };
  const pipeline = createStatementPipeline({ runtime, ...pipelineOptions });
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
      previousSeedRestoreMarks: previous && previous.seedRestoreMarks ? previous.seedRestoreMarks : [],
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
  // 一致与补入分开写：补入的是新账号的首条余额，没有比对过
  assert.match(
    result.resultMessage,
    /银行余额账单有部分行未参与校验（无法校验 1 行，日期不在任务区间内 1 行）；其余按账号、币种、日期归并后：与余额管理的余额一致（差额小于 0.005）1 条，新账号首次补入 1 条（未比对）/
  );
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

// ===== Codex 审查第 2 轮 =====

test('此前的无交易任务已把区间内的日期结转过、之后同一区间来了交易：交易日之后的旧结转按新余额重算，不把旧余额交付出去', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  seed(context.storageRoot, A2, '2026-11-20', 50);
  await context.run({ billType: 'D', startDate: '2026-11-21', endDate: '2026-11-22' });
  assert.deepEqual(seedsOf(context.storageRoot, A1).slice(1), [[A1, '2026-11-21', 100, '自动结转'], [A1, '2026-11-22', 100, '自动结转']]);
  const untouchedBefore = readBalanceSeedRecordsStrict(context.storageRoot, BANK).filter((record) => record.merchantId === A2);
  const result = await context.run({
    startDate: '2026-11-21', endDate: '2026-11-22', transactions: [['2026-11-21', A1, 'CNY', 10]]
  });
  assert.deepEqual(seedsOf(context.storageRoot, A1), [
    [A1, '2026-11-20', 100, '人工录入'], [A1, '2026-11-21', 110, '通过发生额计算'], [A1, '2026-11-22', 110, '自动结转']
  ]);
  // 余额账单（按账号、日期排序）：A1 的 21、22 日都是 110
  assert.deepEqual(result.delivered.balance.filter((row) => row[3] === A1).map((row) => row[7]), [110, 110]);
  // 没有交易的账号：原有的结转记录原样不动（不重写、不算作本次写入）
  assert.deepEqual(readBalanceSeedRecordsStrict(context.storageRoot, BANK).filter((record) => record.merchantId === A2), untouchedBefore);
  // 被重算的那条旧结转记进恢复记录：同一任务内容不同的重新投递撤回时放回去
  assert.deepEqual(
    result.seedRestores.map((item) => [item.record.merchantId, item.record.billDate, item.record.endBalance]).sort(),
    [[A1, '2026-11-21', 100], [A1, '2026-11-22', 100]]
  );
});

test('本次交易日之后、区间内原本就有的生成记录不重算：照常交付并提示人工核对', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  seed(context.storageRoot, A1, '2026-11-22', 130, '通过发生额计算');
  const result = await context.run({
    startDate: '2026-11-21', endDate: '2026-11-22', transactions: [['2026-11-21', A1, 'CNY', 10]]
  });
  assert.deepEqual(seedsOf(context.storageRoot, A1).slice(1), [
    [A1, '2026-11-21', 110, '通过发生额计算'], [A1, '2026-11-22', 130, '通过发生额计算']
  ]);
  assert.ok(result.notes.includes('任务区间内有 1 个账号在本次交易日期之后已有余额记录，这些记录不会按本次结果重算，请人工核对'));
});

test('不出余额的模板、当天原本就有人工余额：不拿它冒充本次生成的余额，任务失败', async (t) => {
  const context = setup(t, { noBalance: true });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  seed(context.storageRoot, A1, '2026-11-21', 70);
  const before = seedsOf(context.storageRoot);
  await rejects(
    context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]] }),
    'AUTOMATION_BALANCE_NOT_GENERATED'
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);
});

test('任务首日已有生成的记录、前一天缺记录：报断档；首日是人工录入的余额（断档后的起点）时照常处理', async (t) => {
  const generated = setup(t);
  seed(generated.storageRoot, A1, '2026-11-19', 100);
  seed(generated.storageRoot, A1, '2026-11-21', 110, '通过发生额计算');
  const before = seedsOf(generated.storageRoot);
  await rejects(
    generated.run({ billType: 'D', startDate: '2026-11-21' }),
    'AUTOMATION_BALANCE_GAP',
    /余额断档（\*\*\*\*0001（CNY））/
  );
  assert.deepEqual(seedsOf(generated.storageRoot), before);

  const manual = setup(t);
  seed(manual.storageRoot, A1, '2026-11-19', 100);
  seed(manual.storageRoot, A1, '2026-11-21', 110);
  await manual.run({ billType: 'D', startDate: '2026-11-21', endDate: '2026-11-22' });
  assert.deepEqual(seedsOf(manual.storageRoot, A1).slice(1), [[A1, '2026-11-21', 110, '人工录入'], [A1, '2026-11-22', 110, '自动结转']]);
  // 有交易时生成会用同值的生成记录覆盖首日的人工余额：生成之后不再按首日核对，不误报断档
  const overwritten = setup(t);
  seed(overwritten.storageRoot, A1, '2026-11-19', 100);
  seed(overwritten.storageRoot, A1, '2026-11-21', 110);
  await overwritten.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]] });
  assert.deepEqual(seedsOf(overwritten.storageRoot, A1).slice(1), [[A1, '2026-11-21', 110, '通过发生额计算']]);
});

test('重新投递时被覆盖的原记录的备份缺失：不把生成的记录直接删掉，任务失败；在余额管理保存过这条余额后可以继续', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  seed(context.storageRoot, A1, '2026-11-21', 110);
  const first = await context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]] });
  const lost = { seedMarks: first.seedMarks, seedRestores: [], seedRestoreMarks: first.seedRestores.map((item) => item.afterMark) };
  const before = seedsOf(context.storageRoot);
  await assert.rejects(
    context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 20]], previous: lost }),
    (error) => error.code === 'AUTOMATION_RESTORE_MISSING'
      && /覆盖过 1 条原有的余额记录（\*\*\*\*0001（CNY））/.test(error.message) && !error.message.includes(A1)
      // 余额管理里保存的余额按银行原值使用：指引里写明填不含余额附加值的金额（照着显示的数填会把附加值加两遍）
      && /改成核对过的银行原值并保存/.test(error.message) && /配置了余额附加值的请填不含附加值的金额/.test(error.message)
      // 原值保存不算修改：要填的数与当前显示的相同时也要改动一次
      && /与当前显示的相同时也要改动一次（先改成别的值保存，再改回来保存）/.test(error.message)
      && error.detailLines.join('\n').includes(A1)
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);
  // 人在余额管理核对并保存：记录的标记变了，不再属于上一次投递，重新投递按人工余额处理
  seed(context.storageRoot, A1, '2026-11-21', 120);
  await context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 20]], previous: lost });
  assert.deepEqual(seedsOf(context.storageRoot, A1).slice(1), [[A1, '2026-11-21', 120, '通过发生额计算']]);
});

test('范围内的渠道账户映射有待处理的冲突：没有明细的任务同样判失败，不写余额', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  context.state.scopeBlocking = `渠道「${CHANNEL}」的账户映射还有待处理的冲突，请先在「账户映射」中为每个账户号选定一条设置后再投递`;
  const before = seedsOf(context.storageRoot);
  await rejects(context.run({ billType: 'D', startDate: '2026-11-21' }), 'CHANNEL_ACCOUNT_MAPPING_CONFLICT_PENDING', /待处理的冲突/);
  assert.deepEqual(seedsOf(context.storageRoot), before);
});

test('银行余额账单读不出来：报错里的新账号（还不在余额管理里）也脱敏', async (t) => {
  const context = setup(t, {
    balanceError: {
      errorCode: 'BALANCE_CHECK_SHEET_UNVERIFIED',
      // 字母夹数字的账号：分两次脱敏的话，第一遍先把中间的数字改掉，第二遍就认不出整个账号，前后的字母会留下来
      message: '文件「CLIENT20261234BRANCH.xlsx」的工作表写法无法核对',
      accountValues: ['CLIENT20261234BRANCH']
    }
  });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  await assert.rejects(
    context.run({ billType: 'A', startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]], withBalanceFile: true }),
    (error) => error.code === 'BALANCE_CHECK_SHEET_UNVERIFIED'
      && error.message === '银行余额账单无法读取：文件「****ANCH.xlsx」的工作表写法无法核对'
      && error.detailLines.join('\n').includes('CLIENT20261234BRANCH')
  );
});

test('A 类多日任务的新账号：只在首日补入建起点，之后各天按结转核对——余额变了而没有交易时判不一致并整体还原', async (t) => {
  const changed = setup(t, {
    balanceRows: [
      ['2026-11-21', A1, 'CNY', 110], ['2026-11-22', A1, 'CNY', 110],
      // 新账号：两天余额不同，明细里没有它的交易（文件里后一天排在前面，核对顺序按日期不按行序）
      ['2026-11-22', A2, 'CNY', 80], ['2026-11-21', A2, 'CNY', 50]
    ]
  });
  seed(changed.storageRoot, A1, '2026-11-20', 100);
  const before = seedsOf(changed.storageRoot);
  await assert.rejects(
    changed.run({
      billType: 'A', startDate: '2026-11-21', endDate: '2026-11-22',
      transactions: [['2026-11-21', A1, 'CNY', 10]], withBalanceFile: true
    }),
    (error) => error.code === 'AUTOMATION_BALANCE_CHECK_MISMATCH'
      && /共 1 条（\*\*\*\*0002（CNY））/.test(error.message)
      && /其中 1 条是新账号首日补入之后的余额变动，明细账单里没有对应的交易/.test(error.message)
      && !error.message.includes(A2)
      && error.detailLines.some((line) => line.includes(`账号 ${A2}`) && line.includes('2026-11-22')
        && line.includes('银行余额账单 80') && line.includes('余额管理 50') && line.includes('差额 30'))
  );
  assert.deepEqual(seedsOf(changed.storageRoot), before);

  // 两天余额相同：首日补入、次日结转并核对一致；新账号从中间某天才出现时，那一天是它的首日
  const steady = setup(t, {
    balanceRows: [
      ['2026-11-21', A1, 'CNY', 110], ['2026-11-22', A1, 'CNY', 110], ['2026-11-23', A1, 'CNY', 110],
      ['2026-11-22', A2, 'CNY', 50], ['2026-11-23', A2, 'CNY', 50]
    ]
  });
  seed(steady.storageRoot, A1, '2026-11-20', 100);
  const result = await steady.run({
    billType: 'A', startDate: '2026-11-21', endDate: '2026-11-23',
    transactions: [['2026-11-21', A1, 'CNY', 10]], withBalanceFile: true
  });
  assert.deepEqual(seedsOf(steady.storageRoot, A2), [[A2, '2026-11-22', 50, '余额账单'], [A2, '2026-11-23', 50, '自动结转']]);
  assert.ok(result.notes.includes('余额校验：一致 4，缺失已补入 1，无法校验 0'));
  // 全部行都参与了校验、其中有首次补入的：回执里说明（补入的余额没有比对过）
  assert.equal(result.resultMessage, '银行余额账单按账号、币种、日期归并后：与余额管理的余额一致（差额小于 0.005）4 条，新账号首次补入 1 条（未比对）');
});

test('币种为空判失败：交易行没有币种、余额管理里留着币种为空的余额，都不交付', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  const before = seedsOf(context.storageRoot);
  await rejects(
    context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10], ['2026-11-21', A2, '', 5]] }),
    'AUTOMATION_CURRENCY_INVALID',
    /有 1 行的币种不是币种映射表里的英文代码（为空，明细第 3 行）.*币种为空时请为模板配置币种/
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);

  // 余额管理里历史上留下的空币种余额：会被逐日结转进余额账单，同样判失败并还原
  const legacy = setup(t);
  seed(legacy.storageRoot, A1, '2026-11-20', 100);
  seed(legacy.storageRoot, A2, '2026-11-20', 50, '人工录入', '');
  const legacyBefore = seedsOf(legacy.storageRoot);
  await assert.rejects(
    legacy.run({ billType: 'D', startDate: '2026-11-21' }),
    (error) => error.code === 'AUTOMATION_BALANCE_CURRENCY_EMPTY'
      && /余额账单里有 1 条余额的币种为空（\*\*\*\*0002）/.test(error.message) && !error.message.includes(A2)
      && error.detailLines.join('\n').includes(`账号 ${A2}，2026-11-21`)
  );
  assert.deepEqual(seedsOf(legacy.storageRoot), legacyBefore);
});

// ===== Codex 审查第 3 轮 =====

function seedAs(storageRoot, templateName, merchantId, billDate, endBalance) {
  const result = upsertBalanceSeedRecord(storageRoot, {
    templateName, merchantId, currency: 'CNY', billDate, endBalance, generationMethod: '人工录入', overwrite: true
  });
  assert.equal(result.status, 'success');
}

test('为重算删掉的旧结转没有被新的结转接上（账号最新的余额属于共用余额文件的另一个渠道）：与上一日余额相符的原样放回，对不上的不交付', async (t) => {
  const context = setup(t);
  seed(context.storageRoot, A1, '2026-11-20', 100);
  await context.run({ billType: 'D', startDate: '2026-11-21', endDate: '2026-11-22' });
  // 之后这个账号 23 日的余额由另一个渠道写入
  seedAs(context.storageRoot, OTHER_CHANNEL, A1, '2026-11-23', 300);
  const carried22 = readBalanceSeedRecordsStrict(context.storageRoot, BANK).find((record) => record.billDate === '2026-11-22');
  const before = seedsOf(context.storageRoot);
  // 21 日的余额这次变成 110：22 日原来的结转（100）接不上，放回去就是把已知没重算的余额交付出去——任务失败并还原
  await assert.rejects(
    context.run({ startDate: '2026-11-21', endDate: '2026-11-23', transactions: [['2026-11-21', A1, 'CNY', 10]] }),
    (error) => error.code === 'AUTOMATION_CARRY_FORWARD_STALE'
      && /有 1 条此前结转的余额与本次重算后的上一日余额对不上（\*\*\*\*0001（CNY））/.test(error.message)
      && !error.message.includes(A1) && error.detailLines.join('\n').includes(`${A1}（CNY），2026-11-22`)
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);
  // 21 日的余额算出来没变（一收一支相抵）：22 日原来的结转与它相符，原样放回、照常交付
  const result = await context.run({
    startDate: '2026-11-21', endDate: '2026-11-23',
    transactions: [['2026-11-21', A1, 'CNY', 10], ['2026-11-21', A1, 'CNY', -10]]
  });
  const after22 = readBalanceSeedRecordsStrict(context.storageRoot, BANK).find((record) => record.billDate === '2026-11-22');
  assert.deepEqual(after22, carried22, '22 日的结转记录原样还在');
  assert.deepEqual(seedsOf(context.storageRoot, A1).map(([, billDate, endBalance]) => [billDate, endBalance]), [
    ['2026-11-20', 100], ['2026-11-21', 100], ['2026-11-22', 100], ['2026-11-23', 300]
  ]);
  assert.ok(result.notes.some((note) => /有 1 条此前的结转记录没有重新结转.*与本次的上一日余额相符，已原样保留/.test(note)));
  // 放回的记录不算本次写入：不进恢复记录
  assert.deepEqual(result.seedRestores.map((item) => item.record.billDate), ['2026-11-21']);
});

test('A 类核对到的余额在余额管理里属于范围外的渠道（共用余额文件）：产物里不会有这个账号，不回“已核对”，任务失败并还原', async (t) => {
  const context = setup(t, { balanceRows: [['2026-11-21', A1, 'CNY', 110], ['2026-11-21', A2, 'CNY', 50]] });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  // A2 当天的余额记录属于没有绑定银行代码的另一个渠道：核对按整份余额文件能找到它，交付按渠道归属取不到它
  seedAs(context.storageRoot, OTHER_CHANNEL, A2, '2026-11-21', 50);
  const before = seedsOf(context.storageRoot);
  await assert.rejects(
    context.run({ billType: 'A', startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]], withBalanceFile: true }),
    (error) => error.code === 'AUTOMATION_BALANCE_CHECK_NOT_DELIVERED'
      && /有 1 条余额在余额管理里的记录不属于本任务范围内的渠道（\*\*\*\*0002（CNY））/.test(error.message)
      && !error.message.includes(A2)
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);
});

test('A 类新账号首日补入后没能结转（最新的余额属于另一个渠道）：之后的日期不再当成首次补入，任务失败并还原', async (t) => {
  const context = setup(t, {
    balanceRows: [
      ['2026-11-21', A1, 'CNY', 110], ['2026-11-22', A1, 'CNY', 110], ['2026-11-23', A1, 'CNY', 110],
      ['2026-11-21', A2, 'CNY', 50], ['2026-11-22', A2, 'CNY', 80]
    ]
  });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  seedAs(context.storageRoot, OTHER_CHANNEL, A2, '2026-11-23', 300);
  const before = seedsOf(context.storageRoot);
  await assert.rejects(
    context.run({
      billType: 'A', startDate: '2026-11-21', endDate: '2026-11-23',
      transactions: [['2026-11-21', A1, 'CNY', 10]], withBalanceFile: true
    }),
    (error) => error.code === 'AUTOMATION_BALANCE_CHECK_NOT_CARRIED'
      && /新账号首日补入后没能结转到之后的日期（\*\*\*\*0002（CNY））/.test(error.message) && !error.message.includes(A2)
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);
});

test('A 类没有一条实际比对、全是新账号首次补入：照常交付，回执里说明', async (t) => {
  const context = setup(t, { balanceRows: [['2026-11-21', A2, 'CNY', 70]] });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  const result = await context.run({
    billType: 'A', startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]], withBalanceFile: true
  });
  assert.equal(result.resultMessage, '银行余额账单按账号、币种、日期归并后：与余额管理的余额一致（差额小于 0.005）0 条，新账号首次补入 1 条（未比对）');
});

test('备份里的原记录不是被撤回的那条（账号、币种、日期对不上，或余额不是数值）：不放回，按备份缺失处理', async (t) => {
  for (const damage of [
    (record) => ({ ...record, merchantId: A2 }),
    (record) => ({ ...record, billDate: '2026-11-20' }),
    (record) => ({ ...record, endBalance: 'abc' }),
    () => ({})
  ]) {
    const context = setup(t);
    seed(context.storageRoot, A1, '2026-11-20', 100);
    seed(context.storageRoot, A1, '2026-11-21', 110);
    const first = await context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]] });
    const damaged = {
      seedMarks: first.seedMarks,
      // 旧格式的账本条目没有 seedRestoreMarks：备份在而不可用同样不能当成“原来没有记录”
      seedRestores: first.seedRestores.map((item) => ({ ...item, record: damage(item.record) }))
    };
    const before = seedsOf(context.storageRoot);
    await rejects(
      context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 20]], previous: damaged }),
      'AUTOMATION_RESTORE_MISSING'
    );
    assert.deepEqual(seedsOf(context.storageRoot), before);
  }
});

test('读取银行余额账单时抛出的错误：按错误带着的账号脱敏（新账号还不在余额管理里）', async (t) => {
  const error = new FileValidationError('TEMPLATE_CONFIG_INVALID', '模板「CLIENT20261234BRANCH-余额」的配置无效');
  Object.defineProperty(error, 'balanceCheckAccountValues', { value: ['CLIENT20261234BRANCH'], enumerable: false });
  const context = setup(t, { balanceThrow: error });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  const before = seedsOf(context.storageRoot);
  await assert.rejects(
    context.run({ billType: 'A', startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]], withBalanceFile: true }),
    (failure) => failure.code === 'TEMPLATE_CONFIG_INVALID' && failure.message === '模板「****ANCH-余额」的配置无效'
      && failure.detailLines.join('\n').includes('CLIENT20261234BRANCH')
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);
});

test('明细预检失败的消息里带账号（如账户映射里只差空格的两个账号）：结果用脱敏摘要，原文只进报错文件', async (t) => {
  const context = setup(t, {
    preview: {
      status: 'error', errorCode: 'ACCOUNT_MAPPING_SPACE_CONFLICT',
      message: '「NGN wallet」与「NGNwallet」只差空格', logMessage: '「（10位账号）」与「（9位账号）」只差空格'
    }
  });
  await assert.rejects(
    context.run({ startDate: '2026-11-21', transactions: [['2026-11-21', A1, 'CNY', 10]] }),
    (failure) => failure.code === 'ACCOUNT_MAPPING_SPACE_CONFLICT' && failure.message === '「（10位账号）」与「（9位账号）」只差空格'
      && failure.detailLines.join('\n').includes('NGN wallet')
  );
});

test('余额账单超过一张工作表能写出的行数：不交付被截断的文件，任务失败并还原', async (t) => {
  const context = setup(t, { pipelineOptions: { maxBalanceRows: 2 } });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  const before = seedsOf(context.storageRoot);
  await rejects(
    context.run({ billType: 'D', startDate: '2026-11-21', endDate: '2026-11-23' }),
    'AUTOMATION_BALANCE_TOO_MANY_ROWS',
    /余额账单共 3 行，超过一张工作表能写出的 2 行/
  );
  assert.deepEqual(seedsOf(context.storageRoot), before);
  await context.run({ billType: 'D', startDate: '2026-11-21', endDate: '2026-11-22' });
});

test('提交后临时备份清不掉：日志里写出位置', async (t) => {
  const context = setup(t, {
    pipelineOptions: {
      createJournal: () => {
        const journal = createStatementOutputJournal();
        return { ...journal, commit: () => ({ ...journal.commit(), cleanupFailedDirectory: '/tmp/statement-backup-1' }) };
      }
    }
  });
  seed(context.storageRoot, A1, '2026-11-20', 100);
  const result = await context.run({ billType: 'D', startDate: '2026-11-21' });
  assert.ok(result.notes.includes('写出记录的临时备份未能清理，可手动删除：/tmp/statement-backup-1'));
});
