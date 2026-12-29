'use strict';

// v3.2.25：个性化映射设置「优先识读文件名/sheet名」在主进程的接线——大账号顺序证据优先采用名称识别结果、
//   整批全有或全无的自动分配、完成选择时只用主进程保存的分配、识别日志（spec changes/v3.2.25/feat/
//   statement-filename-account-recognition/spec.md）。纯函数见 big-account-name-recognition.test.js。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');
const { matchMerchantIds, normalizeMaintainedBigAccounts } = require('../../../src/main-process/big-account-recognition');
const {
  NAME_SOURCE_LABELS,
  buildBigAccountNameSources,
  recognizeBigAccountFromNameSources
} = require('../../../src/main-process/big-account-name-recognition');

const MAIN_PATH = path.join(__dirname, '..', '..', '..', 'src', 'main.js');
const mainSource = fs.readFileSync(MAIN_PATH, 'utf8');
const mainAst = acorn.parse(mainSource, { ecmaVersion: 'latest', sourceType: 'script' });

function functionSource(name) {
  const node = mainAst.body.find((item) => item.type === 'FunctionDeclaration' && item.id && item.id.name === name);
  if (!node) throw new Error(`未找到函数：${name}`);
  return mainSource.slice(node.start, node.end);
}

function loadFunction(name, names = [], values = []) {
  return Function(...names, `return (${functionSource(name)});`)(...values);
}

const normalize = (value) => (value === null || value === undefined ? '' : String(value).trim());
const BIG_ACCOUNTS = [
  { merchantId: '1234567', currencies: ['USD'], isMultiCurrency: false },
  { merchantId: '7654321', currencies: ['USD', 'EUR'], isMultiCurrency: true }
];

// 条目的识别依据：contentWindows 为表头上方各段的内容行；带 sheetNames（数组或 null）即模板勾选了按名称识别
//   bridgeClearingIds：各段经账户映射换出的清结算账号；skipDirect：MerchantId 显示为「自己输入」的条目不按内容直接识别
//   unverifiedWindows：表头上方有无法核对原值的长数字的段；matchedTemplateId：按文件名映射模板导入时命中的模板
//   longNumberWindows：表头上方有没有原文的 16 位及以上数字的段；mappedAccount：[MerchantId, Currency]，行里已映射出的值
//   preHeaderRows / accountMappingByBankId：首个表头之前的原表内容与账户映射（读取时记入名称来源）
//   bidirectionalSubstring：模板勾选了「采用双向子串识别账户号」（v3.2.30；识别依据带同名标记）
//   fileNameOnly：模板勾选了「只识读文件名」（v3.2.37）
function createEntry(filePath, {
  contentWindows = [[]], named = true, sheetNames = ['Sheet1'], bridgeClearingIds = null, skipDirect = false,
  unverifiedWindows = [], matchedTemplateId = null, longNumberWindows = [], mappedAccount = ['', ''], preHeaderRows = [],
  accountMappingByBankId = {}, issues = null, bidirectionalSubstring = false, fileNameOnly = false
} = {}) {
  const detailRows = [['MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'], ['', '', '', '100'], [...mappedAccount, '10', '']];
  detailRows.rowMetas = [{ sourceRowNumber: 2 }, { sourceRowNumber: 3 }];
  if (issues) detailRows.issues = issues;
  Object.defineProperty(detailRows, 'bigAccountRecognitionBasis', {
    enumerable: false,
    value: Object.freeze({
      version: 1,
      headerWindows: Object.freeze(contentWindows.map((cells, index) => Object.freeze({
        headerRowNumber: 1 + index * 10,
        candidateRows: Object.freeze([Object.freeze(cells.slice())]),
        ...(unverifiedWindows.includes(index) ? { unverifiedLongNumber: true } : {}),
        ...(longNumberWindows.includes(index) ? { longNumberWithoutSourceText: true } : {})
      }))),
      bridgeClearingIdsByBlock: Object.freeze(bridgeClearingIds ? bridgeClearingIds.slice() : contentWindows.map(() => '')),
      ...(bidirectionalSubstring ? { bidirectionalSubstring: true } : {}),
      ...(named ? {
        nameSources: buildBigAccountNameSources({
          filePath, sheetNames, accountMappingByBankId, ooxmlWorkbook: true, fileNameOnly,
          workbookRows: [...preHeaderRows, ['交易日期', '收入', '支出'], ['2026-11-01', '', '100']],
          headerRowNumbers: [preHeaderRows.length + 1]
        })
      } : {})
    })
  });
  return { filePath: path.resolve(filePath), detailRows, selfInputMerchant: true, skipDirectMerchantLookup: skipDirect, matchedTemplateId };
}

function selectionRow(entry, index, fileBlockOrdinal = 0) {
  return {
    index,
    fileBlockOrdinal,
    sourceRowNumber: 2,
    fileName: path.basename(entry.filePath),
    filePath: entry.filePath
  };
}

// channelScopedBigAccounts：指定模板导入时所选模板所属渠道的候选（缺省即所选模板自身的大账号）
function loadEvidenceBuilder({ currencyCodes = ['USD', 'EUR', 'JPY'], channelScopedBigAccounts = null } = {}) {
  const findMatch = loadFunction('findBigAccountMatchInRows', ['normalizeCell', 'matchMerchantIds'], [normalize, matchMerchantIds]);
  const identifyFromBasis = loadFunction('identifyAccountsFromRecognitionBasis', ['findBigAccountMatchInRows'], [findMatch]);
  const findBridge = loadFunction('findSelfInputBigAccountBridge', ['normalizeCell', 'matchMerchantIds'], [normalize, matchMerchantIds]);
  return loadFunction(
    'buildBigAccountOrderEvidence',
    [
      'path', 'normalizeCell', 'expandBigAccountConfigurations', 'identifyAccountsFromRecognitionBasis',
      'findSelfInputBigAccountBridge', 'matchMerchantIds', 'recognizeBigAccountFromNameSources', 'getAvailableCurrencyCodes',
      'resolveChannelScopedBigAccounts'
    ],
    [
      path, normalize, normalizeMaintainedBigAccounts, identifyFromBasis,
      findBridge, matchMerchantIds, recognizeBigAccountFromNameSources,
      () => currencyCodes.map((code) => ({ code })),
      (_template, ownBigAccounts) => channelScopedBigAccounts || ownBigAccounts
    ]
  );
}

function buildContext(entries, rows = entries.map((entry, index) => selectionRow(entry, index))) {
  return {
    statementSelectionSessionId: 'name-evidence-session',
    template: { name: 'Bank-AU' },
    bigAccounts: BIG_ACCOUNTS,
    fileEntries: entries,
    rows,
    rowsWithEmptyBlocks: rows
  };
}

const buildAssignments = loadFunction('buildRecognizedBigAccountAssignments', ['path', 'normalizeCell'], [path, normalize]);
const extractOrder = loadFunction('extractBigAccountOrderFromEvidence', ['selectPendingBigAccountRows', 'path', 'normalizeCell'],
  [loadFunction('selectPendingBigAccountRows'), path, normalize]);

test('v3.2.25 顺序证据：勾选的文件采用名称识别结果，未勾选的文件只按内容识别', () => {
  const buildEvidence = loadEvidenceBuilder();
  // 内容里没有账号（需求场景）、内容里是同一个账号：勾选时按文件名；未勾选时只按内容
  const named = createEntry('/private/in/1234567_USD.xlsx');
  const sameInContent = createEntry('/private/in3/1234567_USD.xlsx', { contentWindows: [['1234567']] });
  const unnamed = createEntry('/private/in2/1234567_USD.xlsx', { contentWindows: [['7654321']], named: false });
  const evidence = buildEvidence(buildContext([named, sameInContent, unnamed]));
  assert.equal(Object.isFrozen(evidence), true);
  assert.deepEqual(evidence.files.map((file) => [file.nameRecognized === true, file.rows[0].accountKey, file.rows[0].nameSource || '']), [
    [true, '1234567\u0000USD', 'file-name'],
    [true, '1234567\u0000USD', 'file-name'],
    [false, '7654321\u0000USD', '']
  ]);
  // 未勾选的文件证据形状不变（不带名称识别字段）
  assert.deepEqual(Object.keys(evidence.files[2]).sort(), ['fileName', 'fileOrdinal', 'maintenanceChecks', 'orderedAccountKeys', 'resolvedPath', 'rows']);
  assert.equal(Object.hasOwn(evidence.files[2].rows[0], 'nameSource'), false);
});

test('v3.2.25 顺序证据（D5）：内容里识别出的账号与名称不一致时不采用名称结果，整批不自动分配', () => {
  const buildEvidence = loadEvidenceBuilder();
  const clean = createEntry('/private/in/7654321_EUR.xlsx');
  // ① 内容直接写着另一个已维护的账号
  const direct = createEntry('/private/in/1234567_USD.xlsx', { contentWindows: [['7654321']] });
  // ② 「自己输入」：内容里的网银账户号经账户映射换成另一个已维护的账号
  const bridged = createEntry('/private/in2/1234567_USD.xlsx', { bridgeClearingIds: ['7654321'], skipDirect: true });
  // ③ 「自己输入」：经账户映射换出的清结算账号没有维护
  const unmaintained = createEntry('/private/in3/1234567_USD.xlsx', { bridgeClearingIds: ['NOT-MAINTAINED'], skipDirect: true });
  // ④ 换出的未维护账号包含名称里的账号（手动提取的模糊匹配会把它对到已维护的 1234567）：按原文比较，仍算冲突
  const fuzzyBridge = createEntry('/private/in5/1234567_USD.xlsx', { bridgeClearingIds: ['1234567-02'], skipDirect: true });
  for (const [label, conflicting, expectedKey] of [
    ['直接识别', direct, '7654321\u0000USD'],
    ['账户映射', bridged, '7654321\u0000USD'],
    ['账户映射换出未维护的账号', unmaintained, ''],
    ['账户映射换出的未维护账号包含名称里的账号', fuzzyBridge, '1234567\u0000USD']
  ]) {
    const context = buildContext([clean, conflicting]);
    const evidence = buildEvidence(context);
    assert.deepEqual(evidence.files.map((file) => file.nameRecognized === true), [true, false], label);
    // 冲突的文件沿用按内容识别的结果（确认页【提取大账号顺序】与原来一致），不带名称来源
    assert.deepEqual([evidence.files[1].rows[0].accountKey, Object.hasOwn(evidence.files[1].rows[0], 'nameSource')], [expectedKey, false], label);
    assert.equal(buildAssignments(context, evidence), null, label);
  }
  // 「自己输入」：经账户映射换出的正是名称里的账号 → 不算冲突
  const agreeing = createEntry('/private/in4/1234567_USD.xlsx', { bridgeClearingIds: ['1234567'], skipDirect: true });
  const agreed = buildContext([clean, agreeing]);
  assert.deepEqual(buildAssignments(agreed, buildEvidence(agreed)).map((item) => [item.merchantId, item.currency]),
    [['7654321', 'EUR'], ['1234567', 'USD']]);
});

// v3.2.30（spec changes/v3.2.30/fix/big-account-exact-match/spec.md §7.3）：按内容直接识别默认只认完全相同，名称识别
//   与内容是否一致的判断随之变化——内容里只有另一个账号的一段（尾号、笔数这类短数字）不再算冲突；完整写出另一个账号
//   （单独一格或与文字同格）照旧算。模板勾选「采用双向子串识别账户号」后片段也算冲突（与 v3.2.29 相同）
test('v3.2.30 顺序证据：内容里只有另一个账号的一段时，未勾选双向子串按名称识别，勾选后算冲突；完整写出另一个账号两种设置都算冲突', () => {
  const buildEvidence = loadEvidenceBuilder();
  const check = (options) => {
    const entry = createEntry('/private/in/1234567_USD.xlsx', options);
    const context = buildContext([entry]);
    const evidence = buildEvidence(context);
    const assignments = buildAssignments(context, evidence);
    return [evidence.files[0].nameRecognized === true, evidence.files[0].rows[0].accountKey, evidence.files[0].rows[0].matchKind,
      assignments ? assignments.map((item) => item.merchantId) : null];
  };
  // 4321 是 7654321 的尾号，不是 1234567 的一段
  assert.deepEqual(check({ contentWindows: [['4321']] }), [true, '1234567\u0000USD', 'exact', ['1234567']]);
  assert.deepEqual(check({ contentWindows: [['4321']], bidirectionalSubstring: true }), [false, '7654321\u0000USD', 'fuzzy', null]);
  for (const bidirectionalSubstring of [false, true]) {
    // 账号与文字写在同一格：按内容提取只在勾选后给出结果，名称识别两种设置都不采用
    assert.deepEqual(check({ contentWindows: [['Account No: 7654321']], bidirectionalSubstring }),
      [false, bidirectionalSubstring ? '7654321\u0000USD' : '', bidirectionalSubstring ? 'fuzzy' : '', null], String(bidirectionalSubstring));
    assert.deepEqual(check({ contentWindows: [['7654321']], bidirectionalSubstring }), [false, '7654321\u0000USD', 'exact', null],
      String(bidirectionalSubstring));
  }
});

test('v3.2.25 顺序证据：名称识别不出时沿用内容识别；Sheet 名可识别；一个文件多段账户时不按名称识别', () => {
  const buildEvidence = loadEvidenceBuilder();
  const byContent = createEntry('/private/in/11月流水.xlsx', { contentWindows: [['1234567']] });
  const bySheet = createEntry('/private/in/12月流水.xlsx', { sheetNames: ['7654321 EUR'] });
  const multiBlock = createEntry('/private/in/7654321_EUR.xlsx', { contentWindows: [['1234567'], ['7654321']] });
  const rows = [
    selectionRow(byContent, 0),
    selectionRow(bySheet, 1),
    selectionRow(multiBlock, 2, 0),
    selectionRow(multiBlock, 3, 1)
  ];
  const evidence = buildEvidence(buildContext([byContent, bySheet, multiBlock], rows));
  assert.deepEqual(evidence.files.map((file) => file.rows.map((row) => [row.accountKey, row.nameSource || ''])), [
    [['1234567\u0000USD', '']],
    [['7654321\u0000EUR', 'sheet-name']],
    // 多段：仍按各段内容识别（多币种账号按原口径取首个币种并标记待核对）
    [['1234567\u0000USD', ''], ['7654321\u0000USD', '']]
  ]);
  assert.deepEqual(evidence.files.map((file) => file.nameRecognized === true), [false, true, false]);
});

test('v3.2.25 自动分配：整批每个账号块都由名称唯一识别才给出分配，否则为 null', () => {
  const buildEvidence = loadEvidenceBuilder();
  const first = createEntry('/private/in/1234567_USD.xlsx');
  const second = createEntry('/private/in/7654321-EUR.xlsx');
  const allNamed = buildContext([first, second]);
  assert.deepEqual(buildAssignments(allNamed, buildEvidence(allNamed)), [
    { rowIndex: 0, merchantId: '1234567', currency: 'USD', source: 'file-name', fileName: '1234567_USD.xlsx' },
    { rowIndex: 1, merchantId: '7654321', currency: 'EUR', source: 'file-name', fileName: '7654321-EUR.xlsx' }
  ]);

  // 一个文件只能按内容识别（名称里没有账号）：整批不自动分配
  const contentOnly = createEntry('/private/in/11月流水.xlsx', { contentWindows: [['7654321']] });
  const mixed = buildContext([first, contentOnly]);
  assert.equal(buildAssignments(mixed, buildEvidence(mixed)), null);

  // 多币种账号的名称里没有币种（D3）：整批不自动分配
  const noCurrency = createEntry('/private/in/7654321.xlsx');
  const ambiguous = buildContext([first, noCurrency]);
  assert.equal(buildAssignments(ambiguous, buildEvidence(ambiguous)), null);

  // 同批有未勾选模板的文件：整批不自动分配
  const unnamed = createEntry('/private/in/7654321_EUR.xlsx', { named: false });
  const partlyEnabled = buildContext([first, unnamed]);
  assert.equal(buildAssignments(partlyEnabled, buildEvidence(partlyEnabled)), null);

  assert.equal(buildAssignments({ rows: [] }, { files: [] }), null);

  // 多个文件识别为同一个账号（同一账号的多份账单）：各自分配该账号，经原有校验放行
  const sameA = createEntry('/private/in/1234567_USD_1101.xlsx');
  const sameB = createEntry('/private/in/1234567_USD_1102.xlsx');
  const sameAccount = buildContext([sameA, sameB]);
  assert.deepEqual(buildAssignments(sameAccount, buildEvidence(sameAccount)).map((item) => [item.rowIndex, item.merchantId, item.currency]),
    [[0, '1234567', 'USD'], [1, '1234567', 'USD']]);
});

test('v3.2.37「只识读文件名」：提取大账号顺序同样只看文件名，认不出的留给用户选；账单内容里没有维护的账号不终止整批', () => {
  const buildEvidence = loadEvidenceBuilder();
  // 两份账单的内容由旧的账户映射换出 9999999，它不在可用账户里；第一份能按文件名认出，第二份内容里写着另一个账号
  const contextOf = (options, second = '/private/in/daily.xlsx', written = '7654321') => {
    const entries = [
      createEntry('/private/in/1234567_USD.xlsx', { bridgeClearingIds: ['9999999'], ...options }),
      createEntry(second, { contentWindows: [[written]], ...options }),
      createEntry('/private/in/other.xlsx', { bridgeClearingIds: ['9999999'], ...options })
    ];
    const context = buildContext(entries);
    return { ...context, bigAccountOrderEvidence: buildEvidence(context) };
  };
  const only = contextOf({ fileNameOnly: true });
  assert.deepEqual(extractOrder(only, [0]).accounts.map(({ merchantId, currency }) => [merchantId, currency]), [['1234567', 'USD']]);
  assert.deepEqual([extractOrder(only, [0, 1, 2]).status, extractOrder(only, [0, 1, 2]).failedRows], ['error', [{ index: 1, fileName: 'daily.xlsx' }, { index: 2, fileName: 'other.xlsx' }]]);
  // 文件名写了账号、只缺币种：不改取内容里写的另一个账号
  const noCurrency = contextOf({ fileNameOnly: true }, '/private/in/7654321.xlsx', '1234567');
  assert.deepEqual([extractOrder(noCurrency, [1]).status, extractOrder(noCurrency, [1]).failedRows], ['error', [{ index: 1, fileName: '7654321.xlsx' }]]);
  // 账户映射换出的账号同样不看
  const bridged = buildContext([createEntry('/private/in/11月流水.xlsx', { bridgeClearingIds: ['1234567'], fileNameOnly: true })]);
  assert.equal(extractOrder({ ...bridged, bigAccountOrderEvidence: buildEvidence(bridged) }, [0]).status, 'error');
  [{}, { named: false }].forEach((options) => {
    const result = extractOrder(contextOf(options), [0, 1]);
    assert.deepEqual([result.errorCode, result.unmaintainedAccounts.map((item) => [item.merchantId, item.fileName])],
      ['BIG_ACCOUNT_NOT_MAINTAINED', [['9999999', '1234567_USD.xlsx'], ['9999999', 'other.xlsx']]]);
  });
});

test('v3.2.25 顺序证据：表头上方有无法核对原值的长数字时不按名称识别（那个数字可能正是另一个账号）', () => {
  const buildEvidence = loadEvidenceBuilder();
  const clean = createEntry('/private/in/7654321_EUR.xlsx');
  const unverified = createEntry('/private/in/1234567_USD.xlsx', { unverifiedWindows: [0] });
  const context = buildContext([clean, unverified]);
  const evidence = buildEvidence(context);
  assert.deepEqual(evidence.files.map((file) => [file.nameRecognized === true, file.rows[0].accountKey]),
    [[true, '7654321\u0000EUR'], [false, '']]);
  assert.equal(buildAssignments(context, evidence), null);
});

test('v3.2.25 顺序证据：内容里另有账号、行里已映射出账号或币种、长数字无法核对时不采用名称结果', () => {
  const buildEvidence = loadEvidenceBuilder();
  const clean = createEntry('/private/in/7654321_EUR.xlsx');
  const cases = [
    // 表头上方同一行写着两个已维护的账号：与先后顺序无关
    ['表头上方两个账号（名称里的在前）', createEntry('/private/c1/1234567_USD.xlsx', { contentWindows: [['1234567', '7654321']] })],
    ['表头上方两个账号（名称里的在后）', createEntry('/private/c2/1234567_USD.xlsx', { contentWindows: [['7654321', '1234567']] })],
    // 「拆分/合并明细账单」的拆分行从自己的源列取出了另一个账号 / 币种
    ['行里已映射出另一个账号', createEntry('/private/c3/1234567_USD.xlsx', { mappedAccount: ['7654321', ''] })],
    ['行里已映射出另一个币种', createEntry('/private/c4/1234567_USD.xlsx', { mappedAccount: ['', 'EUR'] })],
    // 行里已经读出了账号：即使与名称相同也不按名称识别（本功能只用于账单里没有账户信息的文件）
    ['行里已映射出与名称相同的账号', createEntry('/private/c9/1234567_USD.xlsx', { mappedAccount: ['1234567', ''] })],
    // 表头之前的内容里有映射到另一个账号的网银账单账户号
    ['内容里有映射到另一个账号的网银账单账户号', createEntry('/private/c5/1234567_USD.xlsx', {
      preHeaderRows: [['账号', 'RAW002', '对方账号', 'RAW001']],
      accountMappingByBankId: { RAW001: { clearingAccountId: '7654321' }, RAW002: { clearingAccountId: '1234567' } }
    })],
    // 另一个已维护账号写在第 1 行，表头在第 13 行（不在按内容识别用的紧邻表头的几行里）
    ['表头前较远处写着另一个账号', createEntry('/private/c10/1234567_USD.xlsx', {
      preHeaderRows: [['账号', '7654321'], ...Array.from({ length: 11 }, (_unused, index) => [`说明 ${index}`])]
    })],
    // 文件里不止一个表头（其中一段没有交易）：名称分不出各段，各表头之间的内容也不在检查范围内
    ['文件里有两个表头', createEntry('/private/c11/1234567_USD.xlsx', { contentWindows: [[], []] })],
    // 没有原文的 16 位数字：仍是安全整数，但 Excel 可能已按 15 位精度存储
    ['没有原文的 16 位数字', createEntry('/private/c6/1234567_USD.xlsx', { longNumberWindows: [0] })],
    // 行里的账号取自存成数字的长账号列：读出的值碰巧与名称相同也不能算一致
    ['行里有无法核对原值的长数字', createEntry('/private/c8/1234567_USD.xlsx', {
      mappedAccount: ['1234567', ''], issues: [{ type: 'long-number-unverified', rowNumber: 3, fieldName: '账号' }]
    })]
  ];
  for (const [label, conflicting] of cases) {
    const context = buildContext([clean, conflicting]);
    const evidence = buildEvidence(context);
    assert.deepEqual(evidence.files.map((file) => file.nameRecognized === true), [true, false], label);
    assert.equal(Object.hasOwn(evidence.files[1].rows[0], 'nameSource'), false, label);
    assert.equal(buildAssignments(context, evidence), null, label);
  }
  // 行里读出的币种正是名称里的币种（大小写不同）：不算冲突
  const agreeing = buildContext([createEntry('/private/c7/1234567_USD.xlsx', { mappedAccount: ['', 'usd'] })]);
  assert.deepEqual(buildAssignments(agreeing, buildEvidence(agreeing)).map((item) => [item.merchantId, item.currency]), [['1234567', 'USD']]);
});

test('v3.2.25 顺序证据：内容与名称写的是同一个较长的账号时照常识别，与维护顺序无关', () => {
  const buildEvidence = loadEvidenceBuilder();
  for (const bigAccounts of [
    [{ merchantId: '1234567-01', currencies: ['EUR'], isMultiCurrency: false }, BIG_ACCOUNTS[0]],
    [BIG_ACCOUNTS[0], { merchantId: '1234567-01', currencies: ['EUR'], isMultiCurrency: false }]
  ]) {
    const context = { ...buildContext([createEntry('/private/in/1234567-01_EUR.xlsx', { contentWindows: [['查询账号：1234567-01']] })]), bigAccounts };
    assert.deepEqual(buildAssignments(context, buildEvidence(context)).map((item) => [item.merchantId, item.currency]), [['1234567-01', 'EUR']]);
  }
});

test('v3.2.25 顺序证据：指定模板导入时，名称里不写币种要按所属渠道判断该账号是否只有一个币种', () => {
  // 所选模板只维护 1234567 / USD；同渠道的其他子模板还维护了 1234567 / EUR
  const context = buildContext([createEntry('/private/in/1234567.xlsx')]);
  const ownOnly = loadEvidenceBuilder();
  assert.deepEqual(buildAssignments(context, ownOnly(context)).map((item) => [item.merchantId, item.currency]), [['1234567', 'USD']]);
  const withSibling = loadEvidenceBuilder({
    channelScopedBigAccounts: [{ merchantId: '1234567', currencies: ['USD', 'EUR'], isMultiCurrency: true }, BIG_ACCOUNTS[1]]
  });
  assert.equal(buildAssignments(context, withSibling(context)), null);
  // 名称里写了币种时照常识别
  const explicit = buildContext([createEntry('/private/in/1234567_USD.xlsx')]);
  assert.deepEqual(buildAssignments(explicit, withSibling(explicit)).map((item) => [item.merchantId, item.currency]), [['1234567', 'USD']]);
  // 名称写的是渠道其他子模板才维护的币种：按渠道能识别，但不在确认页的候选里，不自动分配
  //   （完成选择时单币种账号会改用它唯一的币种，生成用的币种会与识别、日志记录的不同）
  const siblingCurrency = buildContext([createEntry('/private/in/1234567_EUR.xlsx')]);
  const siblingEvidence = withSibling(siblingCurrency);
  assert.deepEqual([siblingEvidence.files[0].nameRecognized === true, siblingEvidence.files[0].rows[0].accountKey], [false, '']);
  assert.equal(buildAssignments(siblingCurrency, siblingEvidence), null);
  // 表头上方写着只在渠道其他子模板维护的账号：同样算内容里的另一个账号
  const siblingOnly = loadEvidenceBuilder({
    channelScopedBigAccounts: [...BIG_ACCOUNTS, { merchantId: '5550001', currencies: ['USD'], isMultiCurrency: false }]
  });
  const siblingInContent = buildContext([createEntry('/private/in2/1234567_USD.xlsx', { preHeaderRows: [['账号', '5550001']] })]);
  assert.equal(buildAssignments(siblingInContent, siblingOnly(siblingInContent)), null);
  assert.deepEqual(buildAssignments(siblingInContent, ownOnly(siblingInContent)).map((item) => item.merchantId), ['1234567']);

  // 渠道范围：所选模板自身的大账号，加上渠道其他子模板的；独立模板只有自身的
  const merge = loadFunction('mergeBigAccountConfigurationsInto', ['normalizeCell'], [normalize]);
  const siblingConfigs = new Map([
    [2, { bigAccounts: [{ merchantId: '1234567', currencies: ['EUR'], isMultiCurrency: false }, { merchantId: '9999999', currencies: ['HKD'], isMultiCurrency: false }] }]
  ]);
  const resolveScope = loadFunction(
    'resolveChannelScopedBigAccounts',
    ['mergeBigAccountConfigurationsInto', 'database', 'getTemplateMappingConfig', 'standardBigAccountsOf'],
    [merge, { listStatementChannelTemplates: () => [{ id: 1 }, { id: 2 }] }, (id) => siblingConfigs.get(id) || null, loadFunction('standardBigAccountsOf')]
  );
  const own = [{ merchantId: '1234567', currencies: ['USD'], isMultiCurrency: false }];
  assert.deepEqual(resolveScope({ id: 1, channelId: 7 }, own), [
    { merchantId: '1234567', currencies: ['USD', 'EUR'], isMultiCurrency: true },
    { merchantId: '9999999', currencies: ['HKD'], isMultiCurrency: false }
  ]);
  assert.deepEqual(resolveScope({ id: 1, channelId: null }, own), own);
  assert.deepEqual(own, [{ merchantId: '1234567', currencies: ['USD'], isMultiCurrency: false }]);
  // v3.2.37：其他子模板勾选「需要生成自有及其他账户账单」放开的账户不进本模板的范围
  siblingConfigs.set(2, { bigAccounts: [{ merchantId: '5555555', currencies: ['USD'] }], standardBigAccounts: [] });
  assert.deepEqual(resolveScope({ id: 1, channelId: 7 }, own), own);
});

test('v3.2.25 识别依据：表头上方没有原文的 16 位及以上整数给该段打标记，15 位及以下、带原文的不打', () => {
  const buildBasis = loadFunction(
    'buildBigAccountRecognitionBasis',
    ['normalizeCell', 'findHeaderRowNumbersInRawRows', 'matchMerchantIds'],
    [normalize, () => [], matchMerchantIds]
  );
  const windowOf = (cell, sourceText = null) => {
    const rawRows = [['账号', cell], ['交易日期', '收入']];
    if (sourceText) rawRows.sourceText = new Map([[0, new Map([[1, sourceText]])]]);
    return buildBasis({ rawRows, expectedSourceHeaders: ['交易日期', '收入'], matchedHeaderRowNumbers: [2] }).headerWindows[0];
  };
  // 4888888888888880 仍是安全整数（不触发 v3.2.22 的 unverifiedLongNumber），但可能是 Excel 按 15 位精度存下的账号
  assert.deepEqual([windowOf(4888888888888880).longNumberWithoutSourceText, windowOf(4888888888888880).unverifiedLongNumber], [true, undefined]);
  assert.equal(Object.hasOwn(windowOf(488888888888888), 'longNumberWithoutSourceText'), false);
  assert.equal(Object.hasOwn(windowOf(4888888888888880, '4888888888888888'), 'longNumberWithoutSourceText'), false);
  assert.equal(Object.hasOwn(windowOf('4888888888888888'), 'longNumberWithoutSourceText'), false);
});

test('v3.2.25 Billflow 自动制作：余额方式冲突的回执里，冲突涉及的账号只写位数', () => {
  const maskAccountLikeTextForLog = loadFunction('maskAccountLikeTextForLog');
  const resolveRecognized = loadFunction(
    'resolveAutomationRecognizedBigAccounts',
    [
      'normalizePendingBigAccountSelection', 'buildRecognizedBigAccountSelectionPayload', 'applyBigAccountAssignmentsToFileEntries',
      'findResolvedEntriesBalanceModeConflicts', 'listBalanceModeMixedEntryIndexes', 'groupStatementEntriesForGeneration',
      'pickResolvedEntries', 'buildChannelBalanceModeMismatchError', 'maskAccountLikeTextForLog', 'hasDuplicateRowKeys', 'previewDuplicateRows',
      'noteBigAccountAssignedSourceFiles'
    ],
    [
      () => ({ normalizedAssignments: [] }), () => ({ assignments: [] }), () => [],
      () => [{ channelName: 'NETABC123-GB', lines: [] }], () => [], () => [],
      () => [], () => Object.assign(new Error('渠道「NETABC123-GB」下同一账户命中了余额方式不同的子模板'), {
        code: 'CHANNEL_BALANCE_MODE_MISMATCH', detailLines: ['账户 NETABC123 / USD：子模板 A、子模板 B'], logMaskValues: ['NETABC123']
      }),
      maskAccountLikeTextForLog, () => false, () => {}, () => {}
    ]
  );
  const result = resolveRecognized({
    pendingBigAccountSelection: { recognizedAssignments: [{ rowIndex: 0, merchantId: 'NETABC123', currency: 'USD' }], fileEntries: [], balanceModeMixedEntryIndexes: [] }
  });
  assert.deepEqual(result, {
    status: 'error',
    message: '渠道「（9位账号）-GB」下同一账户命中了余额方式不同的子模板',
    errorCode: 'CHANNEL_BALANCE_MODE_MISMATCH',
    detailLines: ['账户 （9位账号） / USD：子模板 A、子模板 B']
  });
});

test('v3.2.25 顺序证据：按文件名映射模板导入时，名称只认该文件所属渠道 / 模板维护的大账号与币种', () => {
  const buildEvidence = loadEvidenceBuilder();
  // 整批候选（确认页用）是两个渠道的并集；7654321 在渠道 B 只维护 EUR
  const bigAccountsByTemplateId = new Map([
    ['template-a', [{ merchantId: '1234567', currencies: ['USD'], isMultiCurrency: false }]],
    ['template-b', [{ merchantId: '7654321', currencies: ['EUR'], isMultiCurrency: false }]]
  ]);
  const ownA = createEntry('/private/a/1234567_USD.xlsx', { matchedTemplateId: 'template-a' });
  const foreignA = createEntry('/private/a/7654321_EUR.xlsx', { matchedTemplateId: 'template-a' });
  const ownB = createEntry('/private/b/7654321.xlsx', { matchedTemplateId: 'template-b' });
  const unknownTemplate = createEntry('/private/c/1234567_USD.xlsx', { matchedTemplateId: 'template-c' });
  const context = { ...buildContext([ownA, foreignA, ownB, unknownTemplate]), bigAccountsByTemplateId };
  const evidence = buildEvidence(context);
  assert.deepEqual(evidence.files.map((file) => [file.nameRecognized === true, file.rows[0].accountKey]), [
    [true, '1234567\u0000USD'],
    // 渠道 A 的文件名写着渠道 B 的账号：不识别
    [false, ''],
    // 渠道 B 里该账号只有一个币种：名称不带币种也能确定（并集里它是多币种）
    [true, '7654321\u0000EUR'],
    // 没有记下候选范围的模板：不识别
    [false, '']
  ]);
  assert.equal(buildAssignments(context, evidence), null);
  // 没有按模板记下候选范围时（单模板导入）：沿用整批候选
  const single = buildContext([createEntry('/private/a/7654321_EUR.xlsx', { matchedTemplateId: 'template-a' })]);
  assert.deepEqual(buildAssignments(single, buildEvidence(single)).map((item) => [item.merchantId, item.currency]), [['7654321', 'EUR']]);
});

test('v3.2.25 顺序证据：币种映射表读不到时不按名称识别（核对不出名称里的其他币种）', () => {
  const buildEvidence = loadEvidenceBuilder({ currencyCodes: [] });
  // 文件名写的是 JPY，账号只维护了 USD：币种表可用时识别不出；币种表读不到时不能当成没写币种而直接采用
  const context = buildContext([createEntry('/private/in/1234567_JPY.xlsx')]);
  const evidence = buildEvidence(context);
  assert.deepEqual([evidence.files[0].nameRecognized === true, evidence.files[0].rows[0].accountKey], [false, '']);
  assert.equal(buildAssignments(context, evidence), null);
});

test('v3.2.25 待选择上下文：只有名称识别出结果时才带分配，保存后仍在且不可改', () => {
  const buildEvidence = loadEvidenceBuilder();
  const createContext = loadFunction(
    'createPendingBigAccountSelectionContext',
    ['normalizeCell', 'buildBigAccountOrderEvidence', 'buildRecognizedBigAccountAssignments'],
    [normalize, buildEvidence, buildAssignments]
  );
  const named = buildContext([createEntry('/private/in/1234567_USD.xlsx')]);
  const staged = createContext({ previewOnly: true, statementSelectionSessionId: 'name-evidence-session' }, named);
  assert.deepEqual(staged.recognizedAssignments.map((item) => [item.rowIndex, item.merchantId, item.currency]), [[0, '1234567', 'USD']]);

  const unnamed = buildContext([createEntry('/private/in/1234567_USD.xlsx', { named: false })]);
  assert.equal(createContext({ previewOnly: true, statementSelectionSessionId: 'name-evidence-session' }, unnamed).recognizedAssignments, null);

  const rememberAndRequire = Function(
    'randomUUID', 'normalizeCell', 'normalizeInputFilePaths', 'cloneRowsWithMetadata', 'path',
    `let lastPendingBigAccountSelection = null;
     const remember = (${functionSource('rememberPendingBigAccountSelection')});
     const requirePending = (${functionSource('requirePendingBigAccountSelection')});
     return (context) => requirePending(remember(context));`
  )(() => 'name-evidence-context', normalize, (values) => (Array.isArray(values) ? values.slice() : []), (rows) => rows, path);
  const stored = rememberAndRequire(staged);
  assert.deepEqual(stored.recognizedAssignments, staged.recognizedAssignments);
  assert.equal(Object.isFrozen(stored.recognizedAssignments) && Object.isFrozen(stored.recognizedAssignments[0]), true);
  assert.equal(rememberAndRequire(buildContext([createEntry('/private/in/x.xlsx', { named: false })])).recognizedAssignments, null);
});

test('v3.2.25 完成选择：useRecognizedAssignments 只用主进程保存的分配，没有时按选择无效拒绝', () => {
  class FileValidationError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  const buildPayload = loadFunction('buildRecognizedBigAccountSelectionPayload', ['FileValidationError'], [FileValidationError]);
  assert.deepEqual(buildPayload({
    recognizedAssignments: [{ rowIndex: 0, merchantId: '1234567', currency: 'USD', source: 'file-name', fileName: 'a.xlsx' }]
  }), { assignments: [{ rowIndex: 0, merchantId: '1234567', currency: 'USD' }] });
  for (const context of [{ recognizedAssignments: null }, { recognizedAssignments: [] }, {}]) {
    assert.throws(() => buildPayload(context), (error) => error.code === 'BIG_ACCOUNT_SELECTION_INVALID');
  }

  // 保存的分配经原有校验（normalizePendingBigAccountSelection）：行数、行号、账号与币种都须有效
  const normalizeSelection = loadFunction('normalizePendingBigAccountSelection', ['normalizeCell', 'FileValidationError'], [normalize, FileValidationError]);
  const pendingContext = { bigAccounts: BIG_ACCOUNTS, rows: [{ index: 0 }, { index: 1 }] };
  assert.deepEqual(normalizeSelection(pendingContext, buildPayload({
    recognizedAssignments: [
      { rowIndex: 1, merchantId: '7654321', currency: 'EUR' },
      { rowIndex: 0, merchantId: '1234567', currency: 'USD' }
    ]
  })).normalizedAssignments, [
    { merchantId: '1234567', currency: 'USD', rowIndex: 0 },
    { merchantId: '7654321', currency: 'EUR', rowIndex: 1 }
  ]);
});

test('v3.2.25 识别日志（D4）：info 级逐文件记录文件名、完整账户号、币种与来源', () => {
  const entries = [];
  const logAssignments = loadFunction(
    'logRecognizedBigAccountAssignments',
    ['appendActivityLogEntry', 'normalizeCell', 'BIG_ACCOUNT_NAME_SOURCE_LABELS', 'isFilenameMappingMode'],
    [(entry) => entries.push(entry), normalize, NAME_SOURCE_LABELS, (templateId) => templateId === '__FILENAME_MAPPING__']
  );
  logAssignments({
    template: { name: 'Bank-AU' },
    recognizedAssignments: [
      { rowIndex: 0, merchantId: '1234567', currency: 'USD', source: 'file-name', fileName: '1234567_USD.xlsx' },
      { rowIndex: 1, merchantId: '7654321', currency: 'EUR', source: 'sheet-name', fileName: '12月流水.xlsx' }
    ]
  });
  assert.deepEqual(entries, [{
    level: 'info',
    source: 'main',
    domain: 'statement',
    message: '按文件名 / Sheet 名识别大账号，未弹出确认页',
    details: [
      '模板名：Bank-AU',
      '文件名：1234567_USD.xlsx；账户号：1234567；币种：USD；来源：文件名',
      '文件名：12月流水.xlsx；账户号：7654321；币种：EUR；来源：Sheet 名'
    ]
  }]);
  logAssignments({ template: { name: 'Bank-AU' }, recognizedAssignments: null });
  assert.equal(entries.length, 1);
  // 返回记录是否写入：没有要记的、日志函数未报告失败都算写入；日志函数报告失败（返回 false）时为 false
  assert.equal(logAssignments({ template: { name: 'Bank-AU' }, recognizedAssignments: null }), true);
  const failing = loadFunction(
    'logRecognizedBigAccountAssignments',
    ['appendActivityLogEntry', 'normalizeCell', 'BIG_ACCOUNT_NAME_SOURCE_LABELS', 'isFilenameMappingMode'],
    [() => false, normalize, NAME_SOURCE_LABELS, () => false]
  );
  assert.equal(failing({ template: { name: 'Bank-AU' }, recognizedAssignments: [{ rowIndex: 0, merchantId: '1234567', currency: 'USD', source: 'file-name', fileName: 'a.xlsx' }] }), false);
  // 活动日志写入失败时向调用方报告（一般调用方不看返回值）
  const appendEntry = (appendActivityRecord) => Function(
    'activityLogFilePath', 'initializeActivityLog', 'appendActivityRecord',
    `return (${functionSource('appendActivityLogEntry')});`
  )('/tmp/logs/info.log', () => '/tmp/logs/info.log', appendActivityRecord);
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.equal(appendEntry(() => {})({ message: 'ok' }), true);
    assert.equal(appendEntry(() => { throw new Error('EACCES'); })({ message: 'fail' }), false);
  } finally {
    process.stderr.write = originalWrite;
  }
  // 按文件名映射模板导入：各文件可能命中不同模板，日志用该入口的固定名称
  logAssignments({
    templateId: '__FILENAME_MAPPING__',
    template: { name: 'Bank-AU' },
    recognizedAssignments: [{ rowIndex: 0, merchantId: '1234567', currency: 'USD', source: 'file-name', fileName: '1234567_USD.xlsx' }]
  });
  assert.equal(entries[1].details[0], '模板名：按文件名映射模板');
});

// 「币种取自账单内容」（spec changes/v3.2.31/feat/statement-filename-account-row-currency/spec.md §3.3、§3.4）：整批条目都勾选时
//   证据只有账号（币种为空），名称不带币种也能识别多币种账号，内容各行币种须在该账号维护的币种里
function createRowCurrencyEntry(filePath, rowCurrencies, options = {}) {
  const entry = createEntry(filePath, options);
  rowCurrencies.forEach((currency, index) => { entry.detailRows[index + 1][1] = currency; });
  entry.rowCurrencyFromContent = true;
  return entry;
}

test('币种取自账单内容：证据只有账号，名称识别出多币种账号，自动分配的币种为空', () => {
  const buildEvidence = loadEvidenceBuilder();
  const named = createRowCurrencyEntry('/private/in/7654321.xlsx', ['USD', 'EUR']);
  const contentOnly = createRowCurrencyEntry('/private/in2/流水.xlsx', ['USD', 'EUR'], { contentWindows: [['7654321']] });
  const context = { ...buildContext([named, contentOnly]), rowCurrencyFromContent: true };
  const evidence = buildEvidence(context);
  assert.deepEqual(evidence.files.map((file) => [file.nameRecognized === true, file.rows[0].accountKey, file.rows[0].currency, file.rows[0].ambiguityCode]), [
    [true, '7654321\u0000', '', null],
    // 按内容识别出的多币种账号同样只有账号，不提示多币种待核对
    [false, '7654321\u0000', '', null]
  ]);
  const allNamed = { ...buildContext([named]), rowCurrencyFromContent: true };
  assert.deepEqual(buildAssignments(allNamed, buildEvidence(allNamed)), [
    { rowIndex: 0, merchantId: '7654321', currency: '', source: 'file-name', fileName: '7654321.xlsx' }
  ]);
  // 未勾选时同一份文件按原口径：名称没有币种、账号多币种 → 不按名称识别
  const legacy = createEntry('/private/in/7654321.xlsx');
  assert.equal(buildEvidence(buildContext([legacy])).files[0].nameRecognized, undefined);
});

test('币种取自账单内容：内容里有未维护的币种、或与名称里的币种不一致时不按名称识别，整批不自动分配', () => {
  const buildEvidence = loadEvidenceBuilder();
  for (const [label, entry] of [
    ['未维护的币种', createRowCurrencyEntry('/private/in/7654321.xlsx', ['USD', 'JPY'])],
    ['与名称币种不一致', createRowCurrencyEntry('/private/in/7654321_EUR.xlsx', ['EUR', 'USD'])]
  ]) {
    const context = { ...buildContext([entry]), rowCurrencyFromContent: true };
    const evidence = buildEvidence(context);
    assert.equal(evidence.files[0].nameRecognized, undefined, label);
    assert.equal(buildAssignments(context, evidence), null, label);
  }
  const agreeing = createRowCurrencyEntry('/private/in/7654321_EUR.xlsx', ['EUR', 'eur']);
  const context = { ...buildContext([agreeing]), rowCurrencyFromContent: true };
  assert.deepEqual(buildAssignments(context, buildEvidence(context)).map((item) => [item.merchantId, item.currency]), [['7654321', '']]);
});

test('币种取自账单内容：待选择上下文整批勾选才进只选账号模式，与要选币种的文件同批时拒绝', () => {
  class FileValidationError extends Error {
    constructor(code, message, options = {}) { super(message); this.code = code; this.detailLines = options.detailLines || []; }
  }
  const createContext = loadFunction(
    'createPendingBigAccountSelectionContext',
    ['normalizeCell', 'buildBigAccountOrderEvidence', 'buildRecognizedBigAccountAssignments', 'createRowCurrencyFromContentMixedSelectionError'],
    [normalize, loadEvidenceBuilder(), buildAssignments, loadFunction(
      'createRowCurrencyFromContentMixedSelectionError',
      ['path', 'FileValidationError', 'ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD', 'isFilenameMappingMode', 'readTemplateAccountValuesForLog',
        'database', 'maskAccountsIgnoringSpacesForLog'],
      [path, FileValidationError, '币种取自账单内容', () => false, (template) => (template ? ['7654321'] : []),
        { getTemplate: (templateId) => ({ id: templateId }) },
        loadFunction('maskAccountsIgnoringSpacesForLog', ['maskAccountLikeTextForLog'], [loadFunction('maskAccountLikeTextForLog', [], [])])]
    )]
  );
  const prepared = { previewOnly: true, statementSelectionSessionId: 'name-evidence-session' };
  const staged = createContext(prepared, buildContext([createRowCurrencyEntry('/private/in/7654321.xlsx', ['USD', 'EUR'])]));
  assert.equal(staged.rowCurrencyFromContent, true);
  assert.deepEqual(staged.recognizedAssignments.map((item) => [item.merchantId, item.currency]), [['7654321', '']]);
  assert.equal(Object.hasOwn(createContext(prepared, buildContext([createEntry('/private/in/1234567_USD.xlsx')])), 'rowCurrencyFromContent'), false);
  assert.throws(
    () => createContext(prepared, buildContext([
      createRowCurrencyEntry('/private/in/7654321.xlsx', ['USD', 'EUR']),
      createEntry('/private/in/1234567_USD.xlsx')
    ])),
    (error) => error.code === 'ROW_CURRENCY_FROM_CONTENT_MIXED_SELECTION'
      && /分开导入/.test(error.message)
      && error.detailLines.join('\n') === '文件「7654321.xlsx」'
      // 文件名里的账号只在界面显示，落盘的明细按模板的已知账号脱敏（Codex 审查第 1 轮 P2）
      && !error.persistedDetailLines.join('\n').includes('7654321')
  );
  // 只有表头、确认页里没有账号块的文件不参与选择，不算混批；生成仍用完整的文件清单（Codex 审查第 3 轮 P2）
  const rowCurrencyEntry = createRowCurrencyEntry('/private/in/7654321.xlsx', ['USD', 'EUR']);
  const headerOnlyEntry = createEntry('/private/in/1234567_USD.xlsx');
  const withFileIndex = (entry, index) => ({ ...selectionRow(entry, index), fileIndex: index });
  const withHeaderOnly = createContext(prepared, buildContext([rowCurrencyEntry, headerOnlyEntry], [withFileIndex(rowCurrencyEntry, 0)]));
  assert.equal(withHeaderOnly.rowCurrencyFromContent, true);
  assert.deepEqual(withHeaderOnly.fileEntries, [rowCurrencyEntry, headerOnlyEntry]);
  // 两份文件都有账号块时仍拒绝
  assert.throws(() => createContext(prepared, buildContext([rowCurrencyEntry, headerOnlyEntry], [
    withFileIndex(rowCurrencyEntry, 0), withFileIndex(headerOnlyEntry, 1)
  ])), (error) => error.code === 'ROW_CURRENCY_FROM_CONTENT_MIXED_SELECTION');
});

test('币种取自账单内容：完成选择只校验账号，币种为空；确认页每个账号只列一次', () => {
  class FileValidationError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  const normalizeSelection = loadFunction('normalizePendingBigAccountSelection', ['normalizeCell', 'FileValidationError'], [normalize, FileValidationError]);
  const pendingContext = { bigAccounts: BIG_ACCOUNTS, rows: [{ index: 0 }, { index: 1 }], rowCurrencyFromContent: true };
  assert.deepEqual(normalizeSelection(pendingContext, { assignments: [
    { rowIndex: 0, merchantId: '7654321', currency: '' },
    { rowIndex: 1, merchantId: '1234567', currency: 'EUR' }
  ] }).normalizedAssignments, [
    { merchantId: '7654321', currency: '', rowIndex: 0 },
    // 只选账号：请求里带的币种不采用
    { merchantId: '1234567', currency: '', rowIndex: 1 }
  ]);
  assert.throws(() => normalizeSelection(pendingContext, { assignments: [
    { rowIndex: 0, merchantId: 'NOT-MAINTAINED', currency: '' },
    { rowIndex: 1, merchantId: '1234567', currency: '' }
  ] }), (error) => error.code === 'BIG_ACCOUNT_SELECTION_INVALID');

  const listOptions = loadFunction('listAccountOnlyBigAccountOptions', ['expandBigAccountConfigurations', 'normalizeCell'], [normalizeMaintainedBigAccounts, normalize]);
  assert.deepEqual(listOptions([
    ...BIG_ACCOUNTS,
    { merchantId: '555', currencies: [], isMultiCurrency: false }
  ]).map((option) => [option.merchantId, option.currency]), [['1234567', ''], ['7654321', '']]);
});
