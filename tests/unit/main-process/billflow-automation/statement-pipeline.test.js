'use strict';

// v3.2.25 Billflow 自动化：生成管线里不依赖主进程的判定（范围、文件识别、任务类型、需人工确认的余额环节）。
//   从识别到交付的完整流程由 scripts/integration/billflow-automation.js 在真实应用里验证。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  assertBillTypeMatchesFiles,
  classifyInputFiles,
  findBlockingBalanceWarning,
  findBlockingImportWarning,
  resolveTaskScope,
  seedMarkOf
} = require('../../../../src/main-process/billflow-automation/statement-pipeline');
const { AutomationTaskError } = require('../../../../src/main-process/billflow-automation/exchange-protocol');

const ACCOUNT = '6222020012345678';

function binding(institutionCode, ownerKind, ownerId, ownerName, valid = true) {
  return { institutionCode, ownerKind, ownerId, ownerName, valid };
}

function rejects(run, code, pattern) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof AutomationTaskError, String(error));
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('范围：银行代码对照到的全部渠道 / 普通模板，比对去首尾空格、不区分大小写', () => {
  const bindings = [
    binding('CITI', 'channel', 1, '花旗-AU'),
    binding(' citi ', 'template', 9, '花旗-纽约'),
    binding('BOC', 'channel', 2, 'SCB-GB'),
    binding('CITI', 'channel', 1, '花旗-AU')
  ];
  assert.deepEqual(resolveTaskScope(bindings, 'Citi'), {
    owners: [
      { kind: 'channel', id: 1, key: 'channel:1', name: '花旗-AU' },
      { kind: 'template', id: 9, key: 'template:9', name: '花旗-纽约' }
    ],
    invalidCount: 0
  });
});

test('范围：未配置的银行、对照的渠道已全部删除，都判失败；部分失效的行忽略并计数', () => {
  rejects(() => resolveTaskScope([], 'CITI'), 'AUTOMATION_INSTITUTION_NOT_BOUND', /还没有在「设置 → AI设置 → 自动化 → 银行对照」中配置/);
  rejects(
    () => resolveTaskScope([binding('CITI', 'channel', 1, '', false)], 'CITI'),
    'AUTOMATION_INSTITUTION_BINDING_STALE'
  );
  const scope = resolveTaskScope([binding('CITI', 'channel', 1, '', false), binding('CITI', 'channel', 2, '花旗-AU')], 'CITI');
  assert.equal(scope.invalidCount, 1);
  assert.deepEqual(scope.owners.map((owner) => owner.key), ['channel:2']);
});

function classify(files, matchesByName, scopeKeys = ['channel:1']) {
  return classifyInputFiles({
    files: files.map((name) => ({ name, filePath: `/staging/${name}` })),
    scope: { owners: scopeKeys.map((key) => ({ key })) },
    identifyInputFile: (filePath) => matchesByName[filePath.split('/').pop()] || [],
    institutionCode: 'CITI',
    mask: (text) => String(text).replaceAll(ACCOUNT, '****5678')
  });
}

const detailTemplate = { id: 11, name: '花旗-AU-子模板-1', templateType: 'detail', ownerKey: 'channel:1', ownerName: '花旗-AU' };
const balanceTemplate = { id: 12, name: '花旗-AU-子模板-2', templateType: 'balance', ownerKey: 'channel:1', ownerName: '花旗-AU' };

test('识别：命中明细账单模板的是明细账单，命中余额账单模板的是银行余额账单', () => {
  const result = classify(['txn.xls', 'bal.xls'], { 'txn.xls': [detailTemplate], 'bal.xls': [balanceTemplate] });
  assert.deepEqual(result.detailFiles.map((file) => file.name), ['txn.xls']);
  assert.deepEqual(result.balanceFiles.map((file) => file.name), ['bal.xls']);
  assert.equal(result.detailFiles[0].template.id, 11);
});

test('识别：无命中、命中多个模板、命中的渠道不在范围内，都判失败；文件名里的账号脱敏', () => {
  rejects(() => classify([`${ACCOUNT}.xls`], {}), 'AUTOMATION_FILE_NO_TEMPLATE', /文件「\*\*\*\*5678\.xls」无法通过表头匹配任何模板/);
  rejects(
    () => classify(['txn.xls'], { 'txn.xls': [detailTemplate, { ...detailTemplate, id: 13, name: '另一个模板' }] }),
    'AUTOMATION_FILE_TEMPLATE_AMBIGUOUS'
  );
  // 明细、余额两类模板并列最精确：界面由所选模式决定，自动化没有模式，判失败
  rejects(
    () => classify(['txn.xls'], { 'txn.xls': [detailTemplate, balanceTemplate] }),
    'AUTOMATION_FILE_TEMPLATE_AMBIGUOUS'
  );
  rejects(
    () => classify(['txn.xls'], { 'txn.xls': [{ ...detailTemplate, ownerKey: 'channel:7', ownerName: 'SCB-GB' }] }),
    'AUTOMATION_FILE_OUT_OF_SCOPE',
    /命中的是「SCB-GB」，不在银行代码「CITI」的对照范围内/
  );
});

test('识别：「模板表头字段不固定」只差列数时回执写明原因并脱敏；其他读取错误照旧往上抛', () => {
  const classifyError = (error) => classifyInputFiles({
    files: [{ name: 'txn.xls', filePath: '/staging/txn.xls' }], scope: { owners: [{ key: 'channel:1' }] },
    identifyInputFile: () => { throw error; }, institutionCode: 'CITI', mask: (text) => String(text).replaceAll(ACCOUNT, '****5678')
  });
  const mismatch = Object.assign(new Error(`文件「${ACCOUNT}.xls」有 6 列表头，模板是 5 列`), { code: 'VARIABLE_HEADER_LAYOUT_MISMATCH', detailLines: ['第 1 行'] });
  rejects(() => classifyError(mismatch), 'VARIABLE_HEADER_LAYOUT_MISMATCH', /^文件「\*\*\*\*5678\.xls」有 6 列表头/);
  // v3.2.38「原始账单为CP932 编码」：列名还是乱码、有读不出的文字、没有勾选，同样写明原因
  ['TEMPLATE_HEADERS_ENCODING_STALE', 'SOURCE_TEXT_UNDECODABLE', 'SOURCE_TEXT_ENCODING_HINT'].forEach((code) => {
    rejects(() => classifyError(Object.assign(new Error(`文件「${ACCOUNT}.csv」读不出`), { code })), code, /^文件「\*\*\*\*5678\.csv」读不出/);
  });
  const unreadable = Object.assign(new Error('文件不可读'), { code: 'FILE_READ' });
  assert.throws(() => classifyError(unreadable), (error) => error === unreadable);
});

test('任务类型与文件核对：A 要明细 + 余额，B 只要明细，D 不带文件，C 不支持', () => {
  const detail = [{ name: 'txn.xls' }];
  const balance = [{ name: 'bal.xls' }];
  assert.doesNotThrow(() => assertBillTypeMatchesFiles('A', { detailFiles: detail, balanceFiles: balance }));
  assert.doesNotThrow(() => assertBillTypeMatchesFiles('B', { detailFiles: detail, balanceFiles: [] }));
  assert.doesNotThrow(() => assertBillTypeMatchesFiles('D', { detailFiles: [], balanceFiles: [] }));
  rejects(() => assertBillTypeMatchesFiles('C', { detailFiles: [], balanceFiles: balance }), 'AUTOMATION_BILL_TYPE_UNSUPPORTED');
  rejects(() => assertBillTypeMatchesFiles('A', { detailFiles: detail, balanceFiles: [] }), 'AUTOMATION_BILL_TYPE_MISMATCH', /缺少银行余额账单/);
  rejects(() => assertBillTypeMatchesFiles('A', { detailFiles: [], balanceFiles: balance }), 'AUTOMATION_BILL_TYPE_MISMATCH', /缺少明细账单/);
  rejects(() => assertBillTypeMatchesFiles('B', { detailFiles: detail, balanceFiles: balance }), 'AUTOMATION_BILL_TYPE_MISMATCH', /不应带银行余额账单/);
  rejects(() => assertBillTypeMatchesFiles('B', { detailFiles: [], balanceFiles: [] }), 'AUTOMATION_BILL_TYPE_MISMATCH');
  rejects(() => assertBillTypeMatchesFiles('D', { detailFiles: detail, balanceFiles: [] }), 'AUTOMATION_BILL_TYPE_MISMATCH', /不应带账单文件/);
});

function assertNoSensitive(error) {
  assert.equal(error.message.includes(ACCOUNT), false, '回执消息不含完整账号');
  assert.equal(error.logLines.join('\n').includes(ACCOUNT), false, '日志不含完整账号');
  assert.equal(error.detailLines.join('\n').includes(ACCOUNT), true, '报错文件保留完整账号');
}

test('需人工确认的余额环节一律判失败：缺上一日余额', () => {
  const error = findBlockingBalanceWarning([
    { type: 'detail-row-skipped', rowNumber: 3 },
    { type: 'balance-seed-required', prompt: {
      merchantId: ACCOUNT, currency: 'USD', targetBillDate: '2026-11-25',
      pendingAccounts: [
        { merchantId: ACCOUNT, currency: 'USD', targetBillDate: '2026-11-25' },
        { merchantId: '6222020099990000', currency: 'HKD', targetBillDate: '2026-11-25' }
      ]
    } }
  ]);
  assert.equal(error.code, 'AUTOMATION_BALANCE_SEED_REQUIRED');
  assert.match(error.message, /缺上一日余额.*\*\*\*\*5678（USD）、\*\*\*\*0000（HKD）/);
  assert.equal(error.detailLines.length, 2);
  assertNoSensitive(error);
});

test('需人工确认的余额环节一律判失败：已有余额但与账单对不上', () => {
  const error = findBlockingBalanceWarning([{ type: 'balance-seed-required', prompt: {
    merchantId: ACCOUNT, currency: 'USD', targetBillDate: '2026-11-25', seedMismatch: { seedDate: '2026-11-24' }
  } }]);
  assert.equal(error.code, 'AUTOMATION_BALANCE_SEED_REQUIRED');
  assert.match(error.message, /上一账单日余额与账单对不上/);
});

test('需人工确认的余额环节一律判失败：断档、余额不一致、人工补录替换、余额生成失败', () => {
  const gap = findBlockingBalanceWarning([{ type: 'balance-gap-confirm', gaps: [{
    merchantId: ACCOUNT, currency: 'USD', anchorDate: '2026-11-21', missingFrom: '2026-11-22', missingTo: '2026-11-24', targetBillDate: '2026-11-25'
  }] }]);
  assert.equal(gap.code, 'AUTOMATION_BALANCE_GAP');
  assert.match(gap.logLines[0], /上一条余额 2026-11-21，缺 2026-11-22~2026-11-24/);
  assertNoSensitive(gap);

  const mismatch = findBlockingBalanceWarning([{ type: 'balance-mismatch-confirm', mismatches: [{
    merchantId: ACCOUNT, currency: 'USD', billDate: '2026-11-25', anchorDate: '2026-11-24', anchorBalance: 987654.32,
    creditAmount: 10, debitAmount: 0, expectedBalance: 987664.32, statementBalance: 987000, difference: -664.32
  }] }]);
  assert.equal(mismatch.code, 'AUTOMATION_BALANCE_MISMATCH');
  // 日志只写差额，不写余额
  assert.equal(mismatch.logLines[0], '不一致：****5678（USD），2026-11-25，差额 -664.32');
  assert.equal(mismatch.message.includes('987'), false);
  assertNoSensitive(mismatch);

  const replace = findBlockingBalanceWarning([{ type: 'balance-seed-replace-confirm', replacements: [{
    merchantId: ACCOUNT, currency: 'USD', billDate: '2026-11-25', manualBalance: 100, balance: 120, difference: 20
  }] }]);
  assert.equal(replace.code, 'AUTOMATION_BALANCE_SEED_REPLACE');
  assertNoSensitive(replace);

  const failed = findBlockingBalanceWarning([{ type: 'balance-generate-failed', message: `账号 ${ACCOUNT} 2026-11-25 未找到期末余额` }]);
  assert.equal(failed.code, 'AUTOMATION_BALANCE_GENERATE_FAILED');
  assert.equal(failed.message, '余额生成失败：账号 （16位数字） 2026-11-25 未找到期末余额');
});

// v3.2.38
test('当天的余额已由别的账单算出：判失败，回执写明放进同一个任务，不写文件名与金额；先于断档等，后于缺上一日余额', () => {
  const conflict = {
    merchantId: ACCOUNT, currency: 'USD', billDate: '2026-12-01', existingBalance: 13000, existingFileNames: ['收入.csv'],
    missingFileNames: ['收入.csv'], sourceUnknown: false, fileNames: ['支出.csv'], uncountedFiles: [], balance: 9500, difference: -3500
  };
  const source = { type: 'balance-source-confirm', sourceConflicts: [
    conflict,
    // 升级前生成的余额没有来源；上一日余额与账单对不上时算不出本次余额
    { ...conflict, currency: '', existingFileNames: [], missingFileNames: [], sourceUnknown: true, balance: null, difference: null }
  ] };
  const gap = { type: 'balance-gap-confirm', gaps: [{
    merchantId: ACCOUNT, currency: 'USD', anchorDate: '2026-11-21', missingFrom: '2026-11-22', missingTo: '2026-11-24', targetBillDate: '2026-11-25'
  }] };
  const error = findBlockingBalanceWarning([gap, source]);
  assert.equal(error.code, 'AUTOMATION_BALANCE_SOURCE_CONFLICT');
  assert.equal(
    error.message,
    '当天已有余额，这次的账单可能没有包含当天的全部交易（****5678（USD）、****5678）：请把同一天的账单放进同一个任务重新投递；'
      + '这次的账单已是当天的全部交易时，先在「设置 → 余额管理」删除这些账号当天的余额再投递'
  );
  assert.deepEqual(error.detailLines, [
    `当天已有余额：账号 ${ACCOUNT}（USD），2026-12-01，已有 13000（来自 收入.csv），本次 9500（来自 支出.csv）`,
    `当天已有余额：账号 ${ACCOUNT}，2026-12-01，已有 13000（来自 未记录的文件），本次 无法算出（来自 支出.csv）`
  ]);
  assert.deepEqual(error.logLines, ['当天已有余额：****5678（USD），2026-12-01', '当天已有余额：****5678，2026-12-01']);
  assertNoSensitive(error);

  // 已放进同一个任务、但当天有明细被某个设置去掉的：写明怎样才能计入，几处同一设置只写一次
  const uncountedFiles = [{ setting: '单一日期文件过滤原始账单', fileNames: ['收入.csv'] }];
  const uncounted = findBlockingBalanceWarning([{ type: 'balance-source-confirm', sourceConflicts: [
    { ...conflict, uncountedFiles }, { ...conflict, billDate: '2026-12-02', uncountedFiles: [...uncountedFiles, { setting: '存在Pending账单', fileNames: ['早.csv', '晚.csv'] }] }
  ] }]);
  assert.equal(
    uncounted.message,
    '当天已有余额，这次的账单可能没有包含当天的全部交易（****5678（USD））：请把同一天的账单放进同一个任务重新投递；'
      + '当天的明细被「单一日期文件过滤原始账单」去掉的，先在模板里取消勾选；'
      + '当天的明细被「存在Pending账单」去掉的，先在「设置 → 余额管理」删除当天的余额；'
      + '这次的账单已是当天的全部交易时，先在「设置 → 余额管理」删除这些账号当天的余额再投递'
  );
  assert.match(uncounted.detailLines[0], /（来自 支出\.csv）；收入\.csv 当天有明细被「单一日期文件过滤原始账单」去掉，没有计入$/);
  assert.match(uncounted.detailLines[1], /去掉，没有计入；早\.csv、晚\.csv 当天有明细被「存在Pending账单」去掉，没有计入$/);
  assertNoSensitive(uncounted);

  const seedRequired = { type: 'balance-seed-required', prompt: { merchantId: ACCOUNT, currency: 'USD', targetBillDate: '2026-12-01' } };
  assert.equal(findBlockingBalanceWarning([source, seedRequired]).code, 'AUTOMATION_BALANCE_SEED_REQUIRED');
});

test('不阻断的导入提示（零金额行跳过、已确认类提示）不判失败', () => {
  assert.equal(findBlockingBalanceWarning([
    { type: 'detail-row-skipped', rowNumber: 3 },
    { type: 'currency-unmapped', rowNumber: 4 },
    { type: 'balance-gap-skipped', gaps: [] },
    { type: 'balance-source-confirmed', sourceConflicts: [] }
  ]), null);
  assert.equal(findBlockingBalanceWarning([]), null);
  assert.equal(findBlockingBalanceWarning(null), null);
});

test('币种未匹配、账号长数字无法核对原值：界面只提示，自动化判失败（无人过目时可能记到错误的币种或账号）', () => {
  const currency = findBlockingImportWarning([
    { type: 'detail-row-skipped', rowNumber: 2 },
    { type: 'currency-unmapped', rowNumber: 7 },
    { type: 'currency-unmapped', rowNumber: 3 }
  ]);
  assert.equal(currency.code, 'AUTOMATION_CURRENCY_UNMAPPED');
  assert.match(currency.message, /有 2 行的币种没有在币种映射表里匹配到唯一币种（第 3、7 行）/);

  const account = findBlockingImportWarning([{ type: 'long-number-unverified', rowNumber: 5,
    cells: [{ sourceField: '账号', digitCount: 19, targetFields: ['MerchantId'] }] }]);
  assert.equal(account.code, 'AUTOMATION_ACCOUNT_UNVERIFIED');
  assert.match(account.message, /第 5 行/);

  // 长数字不在账号列（如流水号）：不阻断
  assert.equal(findBlockingImportWarning([{ type: 'long-number-unverified', rowNumber: 5,
    cells: [{ sourceField: '流水号', digitCount: 22, targetFields: ['Remark'] }, { sourceField: '备注', digitCount: 18 }] }]), null);
  assert.equal(findBlockingImportWarning([{ type: 'detail-row-skipped', rowNumber: 2 }, { type: 'summary-row-skipped', rowNumber: 9 }]), null);
  // v3.2.38：没有勾选「原始账单为CP932 编码」、csv 有读不出的文字：照常生成，不阻断（用户确认的口径）
  assert.equal(findBlockingImportWarning([{ type: 'source-text-undecodable', fileName: 'a.csv', rowCount: 3, rowNumbers: [1, 2, 3] }]), null);
  assert.equal(findBlockingImportWarning(null), null);
});

test('余额记录标记：同一条记录稳定；任一字段（含修改时间、结转标记、所在文件）变化即不同，且不含账号与余额原文', () => {
  const record = {
    merchantId: ACCOUNT, currency: 'USD', billDate: '2026-11-25', endBalance: 987654.32,
    generationMethod: '通过发生额计算', updatedAt: '2026-11-25T07:15:00.000Z', carryForward: true
  };
  const mark = seedMarkOf('自动行.json', record);
  assert.match(mark, /^[0-9a-f]{64}$/);
  assert.equal(seedMarkOf('自动行.json', { ...record }), mark);
  for (const changed of [
    { ...record, endBalance: 987654.33 },
    { ...record, updatedAt: '2026-11-25T07:15:00.001Z' },
    { ...record, generationMethod: '人工录入' },
    { ...record, carryForward: false },
    { ...record, billDate: '2026-11-26' }
  ]) assert.notEqual(seedMarkOf('自动行.json', changed), mark);
  assert.notEqual(seedMarkOf('其他行.json', record), mark);
  assert.equal(mark.includes(ACCOUNT) || mark.includes('987654'), false);
  // v3.2.38 记录新增来源文件：不计入标记，升级前后账本里的标记通用
  assert.equal(seedMarkOf('自动行.json', { ...record, sourceFiles: [{ name: 'a.csv', sha256: 'a'.repeat(32), rowCount: 1, rowsDigest: 'b'.repeat(16) }] }), mark);
});
