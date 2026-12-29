'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createAccountMappingLookup } = require('../../../src/backend/file-service/account-mapping-lookup');
const {
  CONTENT_CONFLICT_LABELS,
  findAccountIdHits,
  buildBigAccountNameSources: buildNameSources,
  recognizeBigAccountFromText,
  findNameRecognitionContentConflict,
  recognizeBigAccountFromNameSources
} = require('../../../src/main-process/big-account-name-recognition');

// 本文件的名称来源默认按读取层已确认是 OOXML 工作簿（.xlsx 的真实格式）构建；个别用例另行指定
const buildBigAccountNameSources = (options) => buildNameSources({ ooxmlWorkbook: true, ...options });

const SINGLE = { merchantId: '1234567', currencies: ['USD'], isMultiCurrency: false };
const MULTI = { merchantId: '7654321', currencies: ['USD', 'EUR'], isMultiCurrency: true };
const CODES = ['USD', 'EUR', 'JPY', 'HKD'];

function recognize(text, maintainedBigAccounts, extra = {}) {
  return recognizeBigAccountFromText({ text, maintainedBigAccounts, currencyCodes: CODES, ...extra });
}

test('v3.2.25 名称识别：账号须是完整的一段，数字两侧不能再是数字', () => {
  assert.deepEqual(findAccountIdHits('1234567_USD', ['1234567']).map((hit) => [hit.start, hit.end]), [[0, 7]]);
  assert.deepEqual(findAccountIdHits('91234567_USD', ['1234567']), []);
  assert.deepEqual(findAccountIdHits('12345678_USD', ['1234567']), []);
  // 紧挨英文字母或中文不影响数字账号
  assert.equal(findAccountIdHits('招行1234567美元', ['1234567']).length, 1);
  assert.equal(findAccountIdHits('ACC1234567USD', ['1234567']).length, 1);
  // 以字母开头的账号，前面不能再是字母
  assert.deepEqual(findAccountIdHits('XNET001_USD', ['NET001']), []);
  assert.equal(findAccountIdHits('2026_NET001_USD', ['NET001']).length, 1);
  // 原文精确一致：区分大小写，不去分隔符
  assert.deepEqual(findAccountIdHits('net001_USD', ['NET001']), []);
  assert.deepEqual(findAccountIdHits('1234-567_USD', ['1234567']), []);
});

test('v3.2.25 名称识别：账号与币种都在名称里时唯一确定', () => {
  assert.deepEqual(recognize('1234567_USD', [SINGLE, MULTI]), { status: 'ok', merchantId: '1234567', currency: 'USD' });
  assert.deepEqual(recognize('7654321-eur-202611', [SINGLE, MULTI]), { status: 'ok', merchantId: '7654321', currency: 'EUR' });
  assert.deepEqual(recognize('7654321EUR', [SINGLE, MULTI]), { status: 'ok', merchantId: '7654321', currency: 'EUR' });
});

test('v3.2.25 名称识别：只带账号时单币种账号直接用，多币种账号识别不出（D3）', () => {
  assert.deepEqual(recognize('statement 1234567', [SINGLE, MULTI]), { status: 'ok', merchantId: '1234567', currency: 'USD' });
  assert.deepEqual(recognize('statement 7654321', [SINGLE, MULTI]), { status: 'ambiguous', reason: 'currency-missing' });
});

test('v3.2.25 名称识别：名称里的币种不在该账号维护的币种里、或带了多个币种时识别不出', () => {
  assert.deepEqual(recognize('1234567_JPY', [SINGLE]), { status: 'ambiguous', reason: 'currency-mismatch' });
  assert.deepEqual(recognize('7654321_HKD', [MULTI]), { status: 'ambiguous', reason: 'currency-mismatch' });
  assert.deepEqual(recognize('7654321_USD_EUR', [MULTI]), { status: 'ambiguous', reason: 'multiple-currencies' });
  // 不是已知币种代码的英文词不算币种
  assert.deepEqual(recognize('Statement_1234567_Nov', [SINGLE]), { status: 'ok', merchantId: '1234567', currency: 'USD' });
  // 维护的币种本身也算已知代码（币种表里没有时）
  assert.deepEqual(recognizeBigAccountFromText({
    text: '555000_CNH',
    maintainedBigAccounts: [{ merchantId: '555000', currencies: ['CNH', 'USD'], isMultiCurrency: true }],
    currencyCodes: []
  }), { status: 'ok', merchantId: '555000', currency: 'CNH' });
});

test('v3.2.25 名称识别：命中多个不同账号时识别不出，被更长账号覆盖的较短命中不算', () => {
  assert.deepEqual(recognize('1234567_7654321_USD', [SINGLE, MULTI]), { status: 'ambiguous', reason: 'multiple-accounts' });
  const sub = { merchantId: '1234567-01', currencies: ['EUR'], isMultiCurrency: false };
  assert.deepEqual(recognize('1234567-01_EUR', [SINGLE, sub]), { status: 'ok', merchantId: '1234567-01', currency: 'EUR' });
  assert.deepEqual(recognize('nothing here', [SINGLE, MULTI]), { status: 'none' });
});

test('v3.2.25 名称识别：账号里的字母不当成币种', () => {
  const lettered = { merchantId: 'USD001', currencies: ['EUR'], isMultiCurrency: false };
  assert.deepEqual(recognize('2026_USD001', [lettered]), { status: 'ok', merchantId: 'USD001', currency: 'EUR' });
  assert.deepEqual(recognize('2026_USD001_EUR', [lettered]), { status: 'ok', merchantId: 'USD001', currency: 'EUR' });
});

test('v3.2.25 名称识别：经账户映射的网银账单账户号换成清结算账号，换出的账号没有维护时识别不出', () => {
  const accountMappingByBankId = {
    '6222000011112222': { clearingAccountId: '1234567' },
    '6222000033334444': { clearingAccountId: 'NOT-MAINTAINED' }
  };
  const sources = buildBigAccountNameSources({
    filePath: '/tmp/in/6222000011112222_USD.xlsx',
    sheetNames: ['Sheet1'],
    accountMappingByBankId
  });
  // 默认表名 Sheet1 不作为名称来源
  assert.deepEqual(sources.sources.map((source) => [source.kind, source.text, source.bridgeHits.length]), [
    ['file-name', '6222000011112222_USD', 1]
  ]);
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: sources, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ok', merchantId: '1234567', currency: 'USD', source: 'file-name' });

  const unmaintained = buildBigAccountNameSources({
    filePath: '/tmp/in/6222000033334444_USD.xlsx', sheetNames: ['Sheet1'], accountMappingByBankId
  });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: unmaintained, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ambiguous', reason: 'unmaintained-account', source: 'file-name' });

  // 映射表说明 1234567-01 是另一个（未维护的）账户：不能退回到它里面较短的已维护账号 1234567
  const longerMapped = buildBigAccountNameSources({
    filePath: '/tmp/in/1234567-01_USD.xlsx', sheetNames: null,
    accountMappingByBankId: { '1234567-01': { clearingAccountId: '9999999' } }
  });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: longerMapped, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ambiguous', reason: 'unmaintained-account', source: 'file-name' });
  // 没有这条映射时 1234567-01 里的 -01 只是分隔后的后缀，按 1234567 识别（原有口径）
  assert.deepEqual(recognize('1234567-01_USD', [SINGLE, MULTI]), { status: 'ok', merchantId: '1234567', currency: 'USD' });

  // 名称里直接写的账号与账户映射换出的账号不是同一个时识别不出
  const conflict = buildBigAccountNameSources({
    filePath: '/tmp/in/6222000011112222_7654321_USD.xlsx', sheetNames: null, accountMappingByBankId
  });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: conflict, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ambiguous', reason: 'multiple-accounts', source: 'file-name' });
});

test('v3.2.29 名称识别：带空格的网银账单账户号命中文件名（忽略空格），其中的币种代码不当成币种', () => {
  const recognizeFile = (fileName, account) => recognizeBigAccountFromNameSources({
    nameSources: buildBigAccountNameSources({
      filePath: `/tmp/in/${fileName}`, sheetNames: null, accountMappingByBankId: { 'EUR wallet': { clearingAccountId: account.merchantId } }
    }),
    maintainedBigAccounts: [account],
    currencyCodes: CODES
  });
  assert.deepEqual(recognizeFile('EUR wallet_20261210.xlsx', SINGLE), { status: 'ok', merchantId: '1234567', currency: 'USD', source: 'file-name' });
  assert.deepEqual(recognizeFile('EUR wallet_20261210.xlsx', MULTI), { status: 'ambiguous', reason: 'currency-missing', source: 'file-name' });
  assert.deepEqual(recognizeFile('EURwallet_20261210.xlsx', SINGLE), { status: 'ok', merchantId: '1234567', currency: 'USD', source: 'file-name' });
  assert.deepEqual(recognizeFile('EUR wallets.xlsx', SINGLE), { status: 'none' }, '两侧仍须是完整的一段');

  // 另有一条较短、不带空格的映射：名称写的是较长的账号时取较长的，与映射先后无关
  const OTHER = { ...SINGLE, merchantId: '7777777' };
  const entries = [['EURwallet', { clearingAccountId: OTHER.merchantId }], ['EUR wallet 2', { clearingAccountId: SINGLE.merchantId }]];
  for (const mapping of [entries, [...entries].reverse()].map((items) => Object.fromEntries(items))) {
    const merchantOf = (fileName) => recognizeBigAccountFromNameSources({
      nameSources: buildBigAccountNameSources({ filePath: `/tmp/in/${fileName}`, sheetNames: null, accountMappingByBankId: mapping }),
      maintainedBigAccounts: [SINGLE, OTHER], currencyCodes: CODES
    }).merchantId;
    for (const name of ['EURwallet2_20261210.xlsx', 'EUR wallet 2.xlsx', 'EUR wallet2 12月.xlsx']) assert.equal(merchantOf(name), SINGLE.merchantId, name);
    for (const name of ['EURwallet_2.xlsx', 'EURwallet 20261210.xlsx']) assert.equal(merchantOf(name), OTHER.merchantId, name);
  }

  // 空格写在别的位置、或较长的账号在映射里不带空格：与明细按账号查映射的结果一致
  for (const longer of ['EUR wallet2', 'EURwallet2', 'EURw allet 2']) {
    const pairs = [['EUR wallet', { clearingAccountId: OTHER.merchantId }], [longer, { clearingAccountId: SINGLE.merchantId }]];
    for (const items of [pairs, [...pairs].reverse()]) {
      const mapping = Object.fromEntries(items);
      const lookup = createAccountMappingLookup(mapping);
      for (const name of ['EUR wallet2', 'EUR wallet 2', 'EURwallet 2', 'EURwallet2', 'EUR wallet', 'EURwallet']) {
        for (const sources of [{ filePath: `/tmp/in/${name}.xlsx`, sheetNames: null }, { filePath: '/tmp/in/a.xlsx', sheetNames: [name], ooxmlWorkbook: true }]) {
          const result = recognizeBigAccountFromNameSources({
            nameSources: buildBigAccountNameSources({ ...sources, accountMappingByBankId: mapping }), maintainedBigAccounts: [SINGLE, OTHER], currencyCodes: CODES
          });
          assert.equal(result.merchantId, lookup(name.replace(/\s+/g, '')).clearingAccountId, `${longer} ${name}`);
        }
      }
    }
  }
  // 账号末尾的数字也可能是月份、日期：不替用户选，按多个账号转确认页
  const dated = [['EURwallet', { clearingAccountId: OTHER.merchantId }], ['EUR wallet 2', { clearingAccountId: SINGLE.merchantId }]];
  for (const items of [dated, [...dated].reverse()]) {
    const recognize = (name) => recognizeBigAccountFromNameSources({
      nameSources: buildBigAccountNameSources({ filePath: `/tmp/in/${name}.xlsx`, sheetNames: null, accountMappingByBankId: Object.fromEntries(items) }),
      maintainedBigAccounts: [SINGLE, OTHER], currencyCodes: CODES
    });
    for (const name of ['EURwallet 2月', 'EURwallet 2月28日', 'EURwallet 2.1-2.28', 'EURwallet 2-01']) {
      assert.deepEqual(recognize(name), { status: 'ambiguous', reason: 'multiple-accounts', source: 'file-name' }, name);
    }
    for (const name of ['EUR wallet 2 12月', 'EUR wallet 2', 'EUR wallet 2 结单']) assert.equal(recognize(name).merchantId, SINGLE.merchantId, name);
    assert.equal(recognize('EURwallet 12月').merchantId, OTHER.merchantId);
    // 较短的账号在映射里不带空格、名称里写了空格：同样分不清，不能只剩较长的
    for (const name of ['EUR wallet 2月', 'EUR wallet 2月28日', 'EUR wallet 2.1-2.28', 'EUR wallet 2 月结单', 'EUR wallet 2号账户']) {
      assert.deepEqual(recognize(name), { status: 'ambiguous', reason: 'multiple-accounts', source: 'file-name' }, name);
    }
  }
  // 月份、日期范围和期数的其他写法一样分不清：符号两侧有没有空格、全角半角、用什么符号都不影响；Sheet 名同样处理
  const tails = [' 2 - 01 至 2 - 28', ' 2- 01', ' 2 -01', ' 2 . 1', ' 2－01', ' 2．1－2．28', ' 2／1', ' 2–28', ' 2—28', ' 2~3月', ' 2～3月', ' 2 ～ 3月',
    ' 2至3月', ' 2到3月', ' 2、3月', ' 2_28', ' 2_1-2_28', ' 2季度', ' 2周流水', ' 2期', '2 - 01',
    // 数字是全角、符号是箭头或输入法打出的其他横线，中间夹着看不见的字符
    ' 2－２８', ' 2２日', ' 2➡3月', ' 2➡️3月', ' 2→28', ' 2 ＋ 3月', ' 2ー28', ' 2一28', ' 2 - - 28', ' 2\u200e-\u200e28', ' 2 to 28',
    ' 2 28', ' 2 28日', ' 2 28 日', ' 2 28 2026', ' 2’26', ' 2‘28', ' 2”28', ' 2 ’ 28', ' 2 - 12 月',
    // 兼容转换后不再是符号的连接符：№ 转成 No，℅ 转成 c/o；修饰字母撇号 ʼ（U+02BC）
    ' 2№28', ' 2℅28', ' 2ʼ26', ' 2 № 28',
    // 英文月份与序数，季度、半年
    ' 2 Feb', ' 2 FEB 2026', ' 2-Feb-2026', ' 2Feb2026', ' 2 February', ' 2nd Feb', ' 2Q2026', ' 2H26',
    // 月份在前、年份在后；计数；金额
    ' 2.2026', ' 2-2026', ' 2.2026-3.2026', ' 2.2026至3.2026', ' 2个月', ' 2笔', ' 2,000', ' 2，000，000.00'];
  // 后面是完整日期、带年份的月份、文字说明或重复下载的序号时，末尾的数字属于账号
  const settled = [' 2 - 20261210', ' 2_20261210', ' 2 - 2026-12', ' 2 12月', ' 2 结单', ' 2-USD', ' 2(1)', ' 2 (1)', ' 2 - 副本',
    ' 2_20261210153000', ' 2_1765432100000', ' 2-202612', ' 2-2026年12月', ' 2_2026.1-2026.3', ' 2 - 2026-12~2027-01', ' 2 - 2026-12-01至2026-12-31',
    ' 2_2026Q1', ' 2 - 2026 Dec', ' 2 - ２０２６１２１０', ' 2 Q3', ' 2 USD 12月', ' 2 Market', ' 2 回单', '2-一般户', ' 2【2月】', ' 2_001',
    ' 2 _ 2026年', ' 2-2026年一季度', ' 2-2026年上半年', ' 2 个人户', ' 2 天津分行', ' 2USD', ' 2 Toto 28', ' 2和平支行', ' 2 1-3月', ' 2 1月-12月', ' 2 2026', ' 2 2026-12',
    // 数字与「月」「年」之间有没有空格都一样
    ' 2 12 月', ' 2 1 - 3 月', ' 2 1 月 - 12 月', ' 2 - 2026 年 12 月', ' 2 - 2026 年', ' 2_2026 年 1 月至 2026 年 3 月'];
  for (const items of [dated, [...dated].reverse()]) {
    for (const spelled of ['EURwallet', 'EUR wallet']) {
      for (const tail of [...tails, ...settled]) {
        const name = `${spelled}${tail}`;
        for (const source of [{ filePath: `/tmp/in/${name}.xlsx`, sheetNames: null }, { filePath: '/tmp/in/a.xlsx', sheetNames: [name] }]) {
          const recognizeWith = (pairs, accounts) => recognizeBigAccountFromNameSources({
            nameSources: buildBigAccountNameSources({ ...source, accountMappingByBankId: Object.fromEntries(pairs) }), maintainedBigAccounts: accounts, currencyCodes: CODES
          });
          const result = recognizeWith(items, [SINGLE, OTHER]);
          assert.equal(result.reason ?? result.merchantId, tails.includes(tail) ? 'multiple-accounts' : SINGLE.merchantId, name);
          assert.equal(recognizeWith([dated[1]], [SINGLE]).merchantId, SINGLE.merchantId, `${name}：没有较短的账号时不必确认`);
        }
      }
    }
  }
  // 清结算账号本身就写作「EURwallet 2」（大账号库里直接命中同一段文字），或较短的账号只在大账号库里：一样转确认页
  const LONG = { ...SINGLE, merchantId: 'EURwallet 2' };
  const SHORT = { ...SINGLE, merchantId: 'EURwallet' };
  for (const [mapping, accounts] of [
    [{ 'EUR wallet': { clearingAccountId: OTHER.merchantId }, 'EUR wallet 2': { clearingAccountId: LONG.merchantId } }, [LONG, OTHER]],
    [{ 'EUR wallet 2': { clearingAccountId: SINGLE.merchantId } }, [SINGLE, SHORT]]
  ]) {
    const recognize = (name) => recognizeBigAccountFromNameSources({
      nameSources: buildBigAccountNameSources({ filePath: `/tmp/in/${name}.xlsx`, sheetNames: null, accountMappingByBankId: mapping }),
      maintainedBigAccounts: accounts, currencyCodes: CODES
    });
    for (const name of ['EURwallet 2月', 'EUR wallet 2月28日'].slice(accounts.includes(SHORT) ? 1 : 0)) {
      assert.equal(recognize(name).reason, 'multiple-accounts', name);
    }
    assert.equal(recognize('EUR wallet 2').merchantId, accounts[0].merchantId);
  }
  // 映射都不带空格时仍按原文精确匹配
  const plain = buildBigAccountNameSources({ filePath: '/tmp/in/EUR wallet 2.xlsx', sheetNames: null,
    accountMappingByBankId: { EURwallet: { clearingAccountId: OTHER.merchantId }, EURwallet2: { clearingAccountId: SINGLE.merchantId } } });
  assert.equal(recognizeBigAccountFromNameSources({ nameSources: plain, maintainedBigAccounts: [SINGLE, OTHER], currencyCodes: CODES }).status, 'none');
});

test('v3.2.25 名称识别：先文件名后 Sheet 名，只有一个 Sheet 时才用 Sheet 名，csv 没有 Sheet 名', () => {
  const bySheet = buildBigAccountNameSources({ filePath: '/tmp/in/11月流水.xlsx', sheetNames: ['7654321 EUR'] });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: bySheet, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ok', merchantId: '7654321', currency: 'EUR', source: 'sheet-name' });

  const multiSheet = buildBigAccountNameSources({ filePath: '/tmp/in/11月流水.xlsx', sheetNames: ['7654321 EUR', 'Sheet2'] });
  assert.deepEqual(multiSheet.sources.map((source) => source.kind), ['file-name']);
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: multiSheet, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'none' });

  const csv = buildBigAccountNameSources({ filePath: '/tmp/in/11月流水.csv', sheetNames: [null] });
  assert.deepEqual(csv.sources.map((source) => source.kind), ['file-name']);

  // Sheet 名只在能确定是用户看到的表名时使用：读取层确认是 OOXML 工作簿的 .xlsx、不是默认名、不含 &（其他容器的表名键
  //   可能带 XML 转义，纯文本 / 网页表格被读成工作簿时表名是合成的 Sheet1）
  const kindsOf = (filePath, sheetNames, ooxmlWorkbook = true) => buildNameSources({ filePath, sheetNames, ooxmlWorkbook })
    .sources.map((source) => source.kind);
  assert.deepEqual(kindsOf('/tmp/in/11月流水.XLSX', ['7654321 EUR']), ['file-name', 'sheet-name']);
  // 扩展名是 .xlsx、内容不是 OOXML（ODS、二进制 xls 改了扩展名），或没有确认格式：不看 Sheet 名
  assert.deepEqual(kindsOf('/tmp/in/11月流水.xlsx', ['7654321 EUR'], false), ['file-name']);
  assert.deepEqual(buildNameSources({ filePath: '/tmp/in/11月流水.xlsx', sheetNames: ['7654321 EUR'] }).sources.map((source) => source.kind), ['file-name']);
  for (const [filePath, sheetNames] of [
    ['/tmp/in/11月流水.xls', ['7654321 EUR']],
    ['/tmp/in/11月流水.xlsm', ['7654321 EUR']],
    ['/tmp/in/11月流水.ods', ['7654321 EUR']],
    ['/tmp/in/11月流水.xlsx', ['1234567&amp;01_USD']],
    ['/tmp/in/11月流水.xlsx', ['1234567&01_USD']],
    ['/tmp/in/11月流水.xlsx', ['Sheet1']],
    ['/tmp/in/11月流水.xlsx', ['sheet 12']],
    ['/tmp/in/11月流水.xlsx', ['工作表1']]
  ]) {
    assert.deepEqual(kindsOf(filePath, sheetNames), ['file-name'], `${filePath} ${sheetNames[0]}`);
  }

  // 文件名里有账号但不能唯一确定时不再看 Sheet 名
  const fileAmbiguous = buildBigAccountNameSources({ filePath: '/tmp/in/7654321.xlsx', sheetNames: ['1234567_USD'] });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: fileAmbiguous, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ambiguous', reason: 'currency-missing', source: 'file-name' });

  // 文件名优先于 Sheet 名
  const both = buildBigAccountNameSources({ filePath: '/tmp/in/1234567_USD.xlsx', sheetNames: ['7654321 EUR'] });
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources: both, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES
  }), { status: 'ok', merchantId: '1234567', currency: 'USD', source: 'file-name' });
});

test('v3.2.25 名称识别：没有维护币种的账号不自动识别', () => {
  assert.deepEqual(recognize('888000_USD', [{ merchantId: '888000', currencies: [], isMultiCurrency: false }]),
    { status: 'ambiguous', reason: 'currency-missing' });
});

test('v3.2.25 名称识别：与账单内容不一致或无法核对时按冲突处理（spec D5）', () => {
  const recognized = { merchantId: '1234567', currency: 'USD' };
  const known = ['1234567', '7654321', '1234567-01'];
  assert.equal(findNameRecognitionContentConflict(recognized, null), '');
  assert.equal(findNameRecognitionContentConflict(recognized, {
    merchantIds: ['1234567', ''], currencies: ['usd', ''], cells: ['账号：1234567', '2026-11-01', '1'], knownMerchantIds: known
  }), '');
  assert.equal(findNameRecognitionContentConflict(recognized, { unverifiable: true }), 'content-unverifiable');
  // 内容经账户映射换出的账号不是同一个（含未维护的，按原文比较）
  assert.equal(findNameRecognitionContentConflict(recognized, { merchantIds: ['1234567', '1234567-02'] }), 'content-account');
  // 行里已经读出了账号：不论是否与名称相同都不按名称识别
  for (const rowMerchantIds of [['7654321'], ['', '1234567']]) {
    assert.equal(findNameRecognitionContentConflict(recognized, { rowMerchantIds }), 'content-row-account');
  }
  assert.equal(findNameRecognitionContentConflict(recognized, { rowMerchantIds: ['', ''] }), '');
  // 行里已映射出的币种不是同一个
  assert.equal(findNameRecognitionContentConflict(recognized, { currencies: ['USD', 'EUR'] }), 'content-currency');
  // 表头上方出现了另一个已维护的账号：与它和名称里的账号谁先谁后无关，带分隔符的写法也算
  for (const headerCells of [['1234567', '7654321'], ['7654321', '1234567'], ['户名 A', '账号 7654-321']]) {
    assert.equal(findNameRecognitionContentConflict(recognized, { cells: headerCells, knownMerchantIds: known }), 'content-other-account');
  }
  // 更长的已维护账号出现在内容里：算另一个账号；反过来，名称识别出的是更长的账号时，它里面较短的账号不算
  assert.equal(findNameRecognitionContentConflict(recognized, { cells: ['1234567-01'], knownMerchantIds: known }), 'content-other-account');
  assert.equal(findNameRecognitionContentConflict({ merchantId: '1234567-01', currency: 'EUR' },
    { cells: ['账号 1234567-01'], knownMerchantIds: known }), '');
});

test('v3.2.25 名称识别：表头上方的其他账号按出现位置判断，不取决于维护顺序', () => {
  // 去分隔符后同值的两个维护账号仍是两个账号：内容写的是带横线的那个
  for (const knownMerchantIds of [['123-456', '123456'], ['123456', '123-456']]) {
    assert.equal(findNameRecognitionContentConflict({ merchantId: '123456', currency: 'USD' },
      { cells: ['账号：123-456'], knownMerchantIds }), 'content-other-account');
  }
  // 名称里的账号去空格后横跨「分行代码」与真实账号：只部分重叠，不能把另一个账号当成被它包住
  for (const knownMerchantIds of [['234567', '0123'], ['0123', '234567']]) {
    assert.equal(findNameRecognitionContentConflict({ merchantId: '0123', currency: 'USD' },
      { cells: ['分行代码01 234567'], knownMerchantIds }), 'content-other-account');
  }
  // 内容与名称写的是同一个较长的账号：其中较短的维护账号不另算，按内容模糊识别出的较短账号也不单独作数
  for (const knownMerchantIds of [['1234567-01', '1234567'], ['1234567', '1234567-01']]) {
    assert.equal(findNameRecognitionContentConflict({ merchantId: '1234567-01', currency: 'EUR' },
      { cells: ['查询账号：1234567-01'], knownMerchantIds, extractedMerchantIds: ['1234567'] }), '');
  }
  // 内容里单独写着较短的账号、名称是较长的：是另一个账号
  assert.equal(findNameRecognitionContentConflict({ merchantId: '1234567-01', currency: 'EUR' },
    { cells: ['查询账号：1234567'], knownMerchantIds: ['1234567', '1234567-01'], extractedMerchantIds: ['1234567'] }), 'content-other-account');
  // 按内容直接识别出的是与名称无关的另一个账号（如只写了账号的一部分的模糊命中）：冲突
  assert.equal(findNameRecognitionContentConflict({ merchantId: '1234567', currency: 'USD' },
    { cells: ['尾号 4321'], knownMerchantIds: ['1234567', '7654321'], extractedMerchantIds: ['7654321'] }), 'content-account');
});

test('v3.2.25 名称识别：给了账单内容时，名称唯一确定的结果还须与内容一致', () => {
  const args = { maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES };
  const clean = buildBigAccountNameSources({ filePath: '/tmp/in/1234567_USD.xlsx', sheetNames: null });
  // 不给内容：只按名称
  assert.equal(recognizeBigAccountFromNameSources({ ...args, nameSources: clean }).status, 'ok');
  assert.deepEqual(recognizeBigAccountFromNameSources({ ...args, nameSources: clean, content: { currencies: ['EUR'] } }),
    { status: 'conflict', reason: 'content-currency', source: 'file-name' });
  assert.deepEqual(recognizeBigAccountFromNameSources({ ...args, nameSources: clean, content: { currencies: ['USD'] } }),
    { status: 'ok', merchantId: '1234567', currency: 'USD', source: 'file-name' });
});

test('v3.2.25 名称识别：首个表头之前的全部内容参与核对（不只是紧邻表头的几行），账户映射按出现位置归属', () => {
  const args = { maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES };
  const accountMappingByBankId = { RAW001: { clearingAccountId: '7654321' }, RAW002: { clearingAccountId: '1234567' } };
  const header = ['交易日期', '收入'];
  const sourcesOf = (preHeaderRows, { headerRowNumbers = [preHeaderRows.length + 1], sourceText = null, firstRowNumber } = {}) => {
    const workbookRows = [...preHeaderRows, header, ['2026-11-01', '100']];
    if (sourceText) workbookRows.sourceText = sourceText;
    if (firstRowNumber) workbookRows.firstRowNumber = firstRowNumber;
    return buildBigAccountNameSources({
      filePath: '/tmp/in/1234567_USD.xlsx', sheetNames: ['Sheet1'], accountMappingByBankId, workbookRows, headerRowNumbers
    });
  };
  const statusOf = (nameSources) => {
    const result = recognizeBigAccountFromNameSources({ ...args, nameSources, content: { knownMerchantIds: ['1234567', '7654321'] } });
    return result.status === 'conflict' ? result.reason : result.status;
  };
  const filler = Array.from({ length: 11 }, (_unused, index) => [`说明 ${index}`]);
  // 第 1 行写着另一个已维护账号，表头在第 13 行：不在紧邻表头的几行里，仍算冲突
  const farAbove = sourcesOf([['账号', '7654321'], ...filler]);
  assert.deepEqual([farAbove.content.cells.includes('7654321'), farAbove.content.unverifiable, statusOf(farAbove)], [true, false, 'content-other-account']);
  // 内容里是名称里的账号、或映射到它的网银账单账户号：一致
  assert.equal(statusOf(sourcesOf([['账号', '1234567'], ['账号', 'RAW002']])), 'ok');
  assert.equal(statusOf(sourcesOf([])), 'ok');
  // 内容里是映射到另一个账号的网银账单账户号：冲突
  assert.equal(statusOf(sourcesOf([['账号', 'RAW002', '对方账号', 'RAW001']])), 'content-other-account');
  // 表头之前有没有原文的 16 位及以上整数：无法核对；有原文、或 15 位以内的不算
  assert.equal(statusOf(sourcesOf([['批次', 4888888888888880]])), 'content-unverifiable');
  assert.equal(statusOf(sourcesOf([['批次', 488888888888888]])), 'ok');
  assert.equal(statusOf(sourcesOf([['批次', 4888888888888880]], { sourceText: new Map([[0, new Map([[1, '4888888888888888']])]]) })), 'ok');
  // 定位不到表头：按无法核对处理；有效范围不从第 1 行开始时按物理行号换算
  assert.equal(statusOf(sourcesOf([['账号', '7654321']], { headerRowNumbers: [] })), 'content-unverifiable');
  assert.equal(statusOf(sourcesOf([['账号', '7654321']], { headerRowNumbers: [4], firstRowNumber: 3 })), 'content-other-account');
  // 表头之后的行（交易数据）不在检查范围内
  assert.deepEqual(sourcesOf([['账号', '1234567']]).content.cells, ['账号', '1234567']);
  // 上限按扫描过的非空单元格计数（重复的文本也算），超过即按无法核对处理
  const repeated = (count) => sourcesOf(Array.from({ length: count }, () => ['说明']));
  assert.deepEqual([repeated(5000).content.unverifiable, repeated(5001).content.unverifiable, repeated(5001).content.cells], [false, true, []]);
  // 不给工作簿内容时不记录（只按调用方给的内容核对）
  assert.equal(Object.hasOwn(buildBigAccountNameSources({ filePath: '/tmp/in/1234567_USD.xlsx' }), 'content'), false);
});

test('v3.2.25 名称识别：读成数字的单元格可能丢了前导零，同一写法指向两个账户时保留两种归属', () => {
  const header = ['交易日期', '收入'];
  const build = (preHeaderRows, accountMappingByBankId = {}) => buildBigAccountNameSources({
    filePath: '/tmp/in/12345_USD.xlsx', sheetNames: ['Sheet1'], accountMappingByBankId,
    workbookRows: [...preHeaderRows, header], headerRowNumbers: [preHeaderRows.length + 1]
  });
  const statusOf = (nameSources, maintained, knownMerchantIds, extra = {}) => {
    const result = recognizeBigAccountFromNameSources({
      nameSources, maintainedBigAccounts: maintained, currencyCodes: CODES, content: { knownMerchantIds, ...extra }
    });
    return result.status === 'conflict' ? result.reason : result.status;
  };
  // 库里有 0012345 与 12345；内容里的 0012345 被读成数字 12345，文件名是 12345：不能当成一致
  const zeroPadded = [
    { merchantId: '0012345', currencies: ['USD'], isMultiCurrency: false },
    { merchantId: '12345', currencies: ['USD'], isMultiCurrency: false }
  ];
  const known = ['0012345', '12345'];
  assert.deepEqual(build([['账号', 12345]]).content.numericCells, ['12345']);
  assert.equal(statusOf(build([['账号', 12345]]), zeroPadded, known), 'content-other-account');
  // 文本单元格的 12345 是原样的写法：一致；没有带前导零的其他账号时数字单元格也一致
  assert.equal(statusOf(build([['账号', '12345']]), zeroPadded, known), 'ok');
  assert.equal(statusOf(build([['账号', 12345]]), [zeroPadded[1]], ['12345']), 'ok');
  // 16 位以上的长整数取回了文件原文，xlsx 存的数值照样不带前导零
  const longRows = Object.defineProperty([['账号', 9900123456789000], header], 'sourceText', { value: new Map([[0, new Map([[1, '9900123456789000']])]]) });
  const longSource = (fileName) => buildBigAccountNameSources({ filePath: `/tmp/in/${fileName}`, sheetNames: ['Sheet1'], workbookRows: longRows, headerRowNumbers: [2] });
  const longIds = ['9900123456789000', '09900123456789000'];
  const longPadded = longIds.map((merchantId) => ({ merchantId, currencies: ['USD'], isMultiCurrency: false }));
  assert.deepEqual(longSource('9900123456789000_USD.xlsx').content.numericCells, ['9900123456789000']);
  assert.equal(statusOf(longSource('9900123456789000_USD.xlsx'), longPadded, longIds), 'content-other-account');
  assert.equal(statusOf(longSource('9900123456789000_USD.xlsx'), [longPadded[0]], [longIds[0]]), 'ok');

  // 8888888 既是另一个已维护的大账号，又是映射到 7654321 的网银账单账户号：内容里出现它时两种归属都在
  const dual = buildBigAccountNameSources({
    filePath: '/tmp/in/7654321_EUR.xlsx', sheetNames: ['Sheet1'], accountMappingByBankId: { 8888888: { clearingAccountId: '7654321' } },
    workbookRows: [['账号', '8888888'], header], headerRowNumbers: [2]
  });
  const dualMaintained = [MULTI, { merchantId: '8888888', currencies: ['USD'], isMultiCurrency: false }];
  assert.equal(statusOf(dual, dualMaintained, ['7654321', '8888888']), 'content-other-account');
  // 它只是网银账单账户号（没有作为大账号维护）时指向名称里的账号：一致
  assert.equal(statusOf(dual, [MULTI], ['7654321']), 'ok');

  // 内容与名称写的都是同一个网银账单账户号（映射到 CLEAR001），库里另有较短的 765432 被它完整包住：
  //   按内容模糊识别出的 765432 不单独算冲突；内容里单独写着 765432 时仍算
  const alias = { 987654321: { clearingAccountId: 'CLEAR001' } };
  const aliasMaintained = [
    { merchantId: 'CLEAR001', currencies: ['USD'], isMultiCurrency: false },
    { merchantId: '765432', currencies: ['USD'], isMultiCurrency: false }
  ];
  const aliasSources = (cell) => buildBigAccountNameSources({
    filePath: '/tmp/in/987654321_USD.xlsx', sheetNames: ['Sheet1'], accountMappingByBankId: alias,
    workbookRows: [['账号', cell], header], headerRowNumbers: [2]
  });
  assert.equal(statusOf(aliasSources('987654321'), aliasMaintained, ['CLEAR001', '765432'], { extractedMerchantIds: ['765432'] }), 'ok');
  assert.equal(statusOf(aliasSources('765432'), aliasMaintained, ['CLEAR001', '765432'], { extractedMerchantIds: ['765432'] }), 'content-other-account');
});

// 「币种取自账单内容」（spec changes/v3.2.31/feat/statement-filename-account-row-currency/spec.md §3.3）：名称只确定账号，
//   币种按账单每行取值；名称写了币种时内容各行须都是这个币种（D3）
test('币种取自账单内容：名称只确定账号，不带币种也算识别出；名称里的币种只用来核对内容', () => {
  const accountOnly = (text, accounts) => recognize(text, accounts, { accountOnly: true });
  assert.deepEqual(accountOnly('statement 7654321', [SINGLE, MULTI]),
    { status: 'ok', merchantId: '7654321', currency: '', accountCurrencies: ['USD', 'EUR'] });
  assert.deepEqual(accountOnly('7654321_EUR', [SINGLE, MULTI]),
    { status: 'ok', merchantId: '7654321', currency: '', nameCurrency: 'EUR', accountCurrencies: ['USD', 'EUR'] });
  // 其余判断与原口径相同：名称币种不在维护币种里、多个币种、没有维护币种、多个账号都识别不出
  assert.deepEqual(accountOnly('7654321_HKD', [MULTI]), { status: 'ambiguous', reason: 'currency-mismatch' });
  assert.deepEqual(accountOnly('7654321_USD_EUR', [MULTI]), { status: 'ambiguous', reason: 'multiple-currencies' });
  assert.deepEqual(accountOnly('statement 555', [{ merchantId: '555', currencies: [], isMultiCurrency: false }]),
    { status: 'ambiguous', reason: 'currency-missing' });
  assert.deepEqual(accountOnly('1234567_7654321', [SINGLE, MULTI]), { status: 'ambiguous', reason: 'multiple-accounts' });
});

test('币种取自账单内容：内容各行币种须在该账号维护的币种里，名称写了币种时各行须都是它', () => {
  const content = (currencies) => ({ cells: [], numericCells: [], merchantIds: [], rowMerchantIds: [], extractedMerchantIds: [], currencies });
  const result = { merchantId: '7654321', currency: '', accountCurrencies: ['USD', 'EUR'] };
  assert.equal(findNameRecognitionContentConflict(result, content(['USD', 'eur', 'USD'])), '');
  assert.equal(findNameRecognitionContentConflict(result, content(['USD', 'JPY'])), 'content-currency');
  assert.equal(findNameRecognitionContentConflict({ ...result, nameCurrency: 'EUR' }, content(['EUR', 'EUR'])), '');
  assert.equal(findNameRecognitionContentConflict({ ...result, nameCurrency: 'EUR' }, content(['EUR', 'USD'])), 'content-currency');
  // 其余口径不变：多段表头无法核对、行里另有账号
  assert.equal(findNameRecognitionContentConflict(result, { ...content(['USD']), unverifiable: true }), 'content-unverifiable');
  assert.equal(findNameRecognitionContentConflict(result, { ...content(['USD']), rowMerchantIds: ['7654321'] }), 'content-row-account');
});

test('币种取自账单内容：账户映射把文件名里的网银账号换成大账号，多币种内容照常识别出账号', () => {
  const nameSources = buildBigAccountNameSources({
    filePath: '/tmp/in/A123.xlsx', sheetNames: ['Sheet1'], accountMappingByBankId: { A123: { clearingAccountId: '7654321' } }
  });
  const content = { cells: [], numericCells: [], merchantIds: [], rowMerchantIds: [], extractedMerchantIds: [], currencies: ['USD', 'EUR'] };
  const recognized = recognizeBigAccountFromNameSources({
    nameSources, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES, content, accountOnly: true
  });
  assert.deepEqual([recognized.status, recognized.merchantId, recognized.currency, recognized.source], ['ok', '7654321', '', 'file-name']);
  // 未勾选时同一份多币种内容按原口径：名称没有币种、账号多币种 → 识别不出
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES, content
  }), { status: 'ambiguous', reason: 'currency-missing', source: 'file-name' });
  // 内容里有该账号没维护的币种 → 冲突
  assert.deepEqual(recognizeBigAccountFromNameSources({
    nameSources, maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES, content: { ...content, currencies: ['USD', 'JPY'] }, accountOnly: true
  }), { status: 'conflict', reason: 'content-currency', source: 'file-name' });
});

// Codex 审查第 2 轮 P1 ⚠️ 资金口径：文件名没有账号、只写了币种（statement_USD），账号由 Sheet 名确定时文件名的币种照样核对
test('币种取自账单内容：账号由后面的名称来源确定时，前面来源里写的币种同样作数', () => {
  const sources = (fileName, sheetName) => ({ sources: [
    { kind: 'file-name', text: fileName, bridgeHits: [] },
    { kind: 'sheet-name', text: sheetName, bridgeHits: [] }
  ] });
  const content = (currencies) => ({ cells: [], numericCells: [], merchantIds: [], rowMerchantIds: [], extractedMerchantIds: [], currencies });
  const recognize = (fileName, sheetName, currencies, options = { accountOnly: true }) => recognizeBigAccountFromNameSources({
    nameSources: sources(fileName, sheetName), maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES, content: content(currencies), ...options
  });
  // 内容还有其他币种：冲突，不自动采用
  assert.deepEqual(recognize('statement_USD', '7654321', ['USD', 'EUR']), { status: 'conflict', reason: 'content-currency', source: 'sheet-name' });
  const agreeing = recognize('statement_USD', '7654321', ['USD', 'usd']);
  assert.deepEqual([agreeing.status, agreeing.merchantId, agreeing.currency, agreeing.nameCurrency, agreeing.source], ['ok', '7654321', '', 'USD', 'sheet-name']);
  // 两个来源写了不同币种、或写了多个币种：识别不出；写的币种该账号没有维护：识别不出
  assert.deepEqual(recognize('statement_USD', '7654321_EUR', ['EUR']), { status: 'ambiguous', reason: 'multiple-currencies', source: 'sheet-name' });
  assert.deepEqual(recognize('statement_USD_EUR', '7654321', ['USD']), { status: 'ambiguous', reason: 'multiple-currencies', source: 'sheet-name' });
  assert.deepEqual(recognize('statement_JPY', '7654321', ['JPY']), { status: 'ambiguous', reason: 'currency-mismatch', source: 'sheet-name' });
  // 文件名没有币种：照常只定账号
  assert.equal(recognize('statement', '7654321', ['USD', 'EUR']).status, 'ok');
  // 未勾选：原口径不变（多币种账号名称没有币种 → 识别不出）
  assert.deepEqual(recognize('statement_USD', '7654321', ['USD'], {}), { status: 'ambiguous', reason: 'currency-missing', source: 'sheet-name' });
});

// v3.2.31 ⚠️ 资金口径：不分币种的映射 OLD9 → B777，另有按币种维护的网银账单账户号也叫 B777：按识别结果分配会再按币种换一次
test('映射换出的清结算账号与另一个按币种维护的账户号同名：不自动采用，转确认页', () => {
  const accountMappingByBankId = {
    OLD9: { clearingAccountId: 'B777' },
    B777: { clearingAccountId: '', byCurrency: { USD: 'C-USD' } }
  };
  const maintainedBigAccounts = [{ merchantId: 'B777', currencies: ['USD'], accountMapping: accountMappingByBankId.B777 }];
  const recognize = (text) => recognizeBigAccountFromText({
    text, bridgeHits: buildBigAccountNameSources({ filePath: `${text}.xlsx`, accountMappingByBankId }).sources[0].bridgeHits, maintainedBigAccounts, currencyCodes: ['USD'], accountOnly: true
  });
  assert.deepEqual(recognize('Statement-OLD9'), { status: 'ambiguous', reason: 'account-id-collision' });
  assert.equal(recognize('Statement-B777').status, 'ok');
});

// v3.2.37「只识读文件名」（spec changes/v3.2.37/feat/statement-variable-header-filename-only/spec.md §4，⚠️ 资金口径）
test('只识读文件名：只取文件名、不看 Sheet 名；内容不一致不拦截，只注明原因', () => {
  const args = { maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES };
  const sourcesOf = (fileName, extra = {}) => buildBigAccountNameSources({ filePath: `/tmp/in/${fileName}`, sheetNames: ['7654321_EUR'], fileNameOnly: true, ...extra });
  const nameSources = sourcesOf('1234567_USD.xlsx', { workbookRows: [['7654321'], ['日期', '收入']], headerRowNumbers: [2] });
  assert.deepEqual([nameSources.fileNameOnly, nameSources.sources.map((source) => source.kind)], [true, ['file-name']]);
  // 没有勾选时不带标记，Sheet 名照常作为第二来源
  const regular = sourcesOf('1234567_USD.xlsx', { fileNameOnly: false });
  assert.deepEqual([Object.hasOwn(regular, 'fileNameOnly'), regular.sources.map((source) => source.kind)], [false, ['file-name', 'sheet-name']]);

  const recognize = (content, sources = nameSources) => recognizeBigAccountFromNameSources({ ...args, nameSources: sources, content });
  const agreed = { status: 'ok', merchantId: '1234567', currency: 'USD', source: 'file-name' };
  const clean = sourcesOf('1234567_USD.xlsx');
  assert.deepEqual(recognize({ currencies: ['USD'] }, clean), agreed);
  [
    [{ currencies: ['EUR'] }, 'content-currency'],
    [{ unverifiable: true }, 'content-unverifiable'],
    [{ rowMerchantIds: ['7654321'] }, 'content-row-account'],
    [{ extractedMerchantIds: ['7654321'] }, 'content-account']
  ].forEach(([content, contentConflict]) => {
    assert.deepEqual(recognize(content, clean), { ...agreed, contentConflict });
    assert.ok(CONTENT_CONFLICT_LABELS[contentConflict], contentConflict);
    // 「优先识读文件名/sheet名」仍按冲突处理
    assert.deepEqual(recognize(content, regular), { status: 'conflict', reason: contentConflict, source: 'file-name' });
  });
  // 表头上方出现另一个已维护账号
  assert.deepEqual(recognize({ currencies: [], knownMerchantIds: ['1234567', '7654321'] }), { ...agreed, contentConflict: 'content-other-account' });
  assert.ok(CONTENT_CONFLICT_LABELS['content-other-account']);
});

test('只识读文件名：文件名识别不出、或文件不止一个表头时不采用', () => {
  const recognize = (fileName, content = null) => recognizeBigAccountFromNameSources({
    nameSources: buildBigAccountNameSources({ filePath: `/tmp/in/${fileName}`, sheetNames: ['1234567'], fileNameOnly: true }),
    maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES, content
  });
  assert.equal(recognize('statement.xlsx').status, 'none');
  assert.deepEqual(recognize('7654321.xlsx'), { status: 'ambiguous', reason: 'currency-missing', source: 'file-name' });
  assert.deepEqual(recognize('1234567_7654321_USD.xlsx'), { status: 'ambiguous', reason: 'multiple-accounts', source: 'file-name' });
  assert.deepEqual(recognize('1234567.xlsx', { unverifiable: true, multipleHeaders: true }), { status: 'conflict', reason: 'content-unverifiable', source: 'file-name' });
});

test('只识读文件名 + 币种取自账单内容：文件名只定账号，各行币种仍须在该账号维护的范围内，并与文件名写的币种一致', () => {
  const recognize = (fileName, content) => recognizeBigAccountFromNameSources({
    nameSources: buildBigAccountNameSources({ filePath: `/tmp/in/${fileName}`, fileNameOnly: true }),
    maintainedBigAccounts: [SINGLE, MULTI], currencyCodes: CODES, content, accountOnly: true
  });
  const blocked = { status: 'conflict', reason: 'content-currency', source: 'file-name' };
  assert.deepEqual(recognize('7654321.xlsx', { currencies: ['USD', 'JPY'] }), blocked);
  assert.deepEqual(recognize('7654321_USD.xlsx', { currencies: ['USD', 'EUR'] }), blocked);
  const accepted = recognize('7654321.xlsx', { currencies: ['USD', 'EUR'], extractedMerchantIds: ['1234567'] });
  assert.deepEqual([accepted.status, accepted.merchantId, accepted.currency, accepted.contentConflict], ['ok', '7654321', '', 'content-account']);
  // 账号不一致与币种不符同时出现：账号不拦截，币种仍拦
  assert.deepEqual(recognize('7654321.xlsx', { currencies: ['JPY'], extractedMerchantIds: ['1234567'] }), blocked);
});
