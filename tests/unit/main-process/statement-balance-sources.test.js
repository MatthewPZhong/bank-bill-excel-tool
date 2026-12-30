'use strict';

// v3.2.38 当天余额由哪些文件算出（spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md §2、§3、§5）⚠️ 资金口径
//   真实 csv → buildMappedRows → 合并 → deriveBalanceRecords → 真实余额记录文件，全部为虚构数据。
//   固定例子：11-30 余额 10,000；12-01 收入 3,000 与支出 500 分在两份账单里，正确余额 12,500。

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { buildMappedRows, FileValidationError } = require('../../../src/backend/file-service');
const { dropDuplicateSourceRows, dropSourceRows, scanDuplicateSourceRows } = require('../../../src/backend/file-service/duplicate-source-rows');
const { applyPendingBillPlan, planPendingBills } = require('../../../src/backend/file-service/pending-bill-plan');
const { dropSingleDateRows, scanSingleDateRows } = require('../../../src/backend/file-service/single-date-filter');
const { digestSourceRows, readRowDigest } = require('../../../src/backend/file-service/source-row-digests');
const {
  findPreviousBalanceSeed, readBalanceSeedRecords, upsertBalanceSeedRecord, writeBalanceSeedRecords
} = require('../../../src/backend/balance-seed-store');
const { createBalanceSourceCheck } = require('../../../src/main-process/statement-balance-sources');
const { deriveBalanceRecords } = require('../../../src/main-process/statement-generation-business');
const { splitEntriesByLocation } = require('../../../src/main-process/statement-location-split');
const {
  cloneRowsWithMetadata, collectSourceFiles, getStatementSessionEntries, mergeMappedDetailRows, removeStatementSessionEntriesByFilePath
} = require('../../../src/main-process/statement-session');
const { encodeCp932 } = require('../../helpers/cp932-encoder');

const BANK = '甲行';
const TEMPLATE = '甲行-GB';
const ACCOUNT = 'ACC1';
const [D0, D1, D2, D4] = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-04'];
const SOURCE_HEADER = ['序号', '日期', '账号', '币种', '收入', '支出', '余额', '流水号'];
const TARGET_FIELDS = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance'];
const BALANCE_FIELDS = ['银行名称', '所在地', '币种', '银行账号', '账单日期', '期初余额', '期初可用余额', '期末余额', '期末可用余额'];
const MAPPING = {
  BillDate: '日期', MerchantId: '账号', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出', Balance: '余额'
};

// 一笔交易（不含序号）
const line = (id, credit, debit = '', { date = D1, account = ACCOUNT, balance = '' } = {}) => [date, account, 'USD', credit, debit, balance, id];
const INCOME = line('T1', 3000);
const EXPENSE = line('T2', '', 500);

// 按扩展名写成 csv、网页表格（.xls）或工作簿（.xlsx，sheets 为第二张起的表）
function writeBill(filePath, rows, sheets) {
  if (filePath.endsWith('.xlsx')) {
    const workbook = XLSX.utils.book_new();
    Object.entries({ 明细: rows, ...sheets }).forEach(([name, cells]) => XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(cells), name));
    XLSX.writeFile(workbook, filePath);
    return;
  }
  fs.writeFileSync(filePath, filePath.endsWith('.xls')
    ? `<html><body><table>${rows.map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table></body></html>`
    : `${rows.map((cells) => cells.join(',')).join('\r\n')}\r\n`);
}

function createBook(t, { mode = 'calculated' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-balance-sources-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storageRoot = path.join(root, 'storage');
  const acknowledged = new Set();
  let fileCount = 0;

  // 写一份账单并按模板映射，返回导入条目；numbers 为序号列（缺省从 1 起）。给出 header 时 lines 为完整的各行，不另加序号
  function bill(name, lines, { numbers = null, header = null, sheets = {}, ...options } = {}) {
    fileCount += 1;
    const directory = path.join(root, String(fileCount));
    fs.mkdirSync(directory);
    const filePath = path.join(directory, name);
    const rows = header ? lines : lines.map((cells, index) => [numbers ? numbers[index] : index + 1, ...cells]);
    writeBill(filePath, [header || SOURCE_HEADER, ...rows], sheets);
    return {
      filePath,
      detailRows: buildMappedRows({
        inputFilePath: filePath, trackSourceFile: true, orderedTargetFields: TARGET_FIELDS, mappingByField: MAPPING, ...options
      })
    };
  }

  function seed(billDate, endBalance, { generationMethod = '人工录入', account = ACCOUNT, currency = 'USD', ...extra } = {}) {
    const records = readBalanceSeedRecords(storageRoot, BANK)
      .filter((record) => record.merchantId !== account || record.currency !== currency || record.billDate !== billDate);
    writeBalanceSeedRecords(storageRoot, BANK, [
      ...records, { merchantId: account, currency, billDate, endBalance, templateName: TEMPLATE, generationMethod, ...extra }
    ]);
  }

  // 一次生成：不需要确认时把余额写进余额记录，与主进程 storeGeneratedBalanceSeeds 相同。确认过的（confirmAll）在重新生成时带上，
  //   新的一次导入不带（startOver；主进程见 withConfirmedBalanceSources）
  function importBills(entries, options = {}) {
    const detailRows = mergeMappedDetailRows(entries.map((entry) => entry.detailRows));
    try {
      const result = deriveBalanceRecords({
        detailRows,
        templateName: TEMPLATE,
        balanceTemplateFields: BALANCE_FIELDS,
        mode,
        existingBalanceSeeds: readBalanceSeedRecords(storageRoot, BANK),
        resolvePreviousBalanceSeed: ({ bankName, merchantId, currency, targetBillDate, generationMethod }) => findPreviousBalanceSeed(
          storageRoot, { bankName, merchantId, currency, beforeBillDate: targetBillDate, generationMethod }
        ),
        importSourceFiles: collectSourceFiles(entries),
        droppedSourceRows: detailRows.droppedSourceRows || [],
        acknowledgedBalanceSourceKeys: acknowledged,
        ...options
      });
      result.seedRecords.forEach((record) => upsertBalanceSeedRecord(storageRoot, { ...record, templateName: TEMPLATE, overwrite: true }));
      return { code: '', confirmed: result.confirmedBalanceSourceConflicts };
    } catch (error) {
      if (!(error instanceof FileValidationError)) throw error;
      return { code: error.code, message: error.message, context: error.context, conflicts: error.context.sourceConflicts || [] };
    }
  }
  const confirmAll = (result) => result.conflicts.forEach((conflict) => acknowledged.add(conflict.key));
  const startOver = () => acknowledged.clear();

  const records = () => readBalanceSeedRecords(storageRoot, BANK);
  const recordOn = (billDate, account = ACCOUNT, currency = 'USD') => records().find((record) => (
    record.billDate === billDate && record.merchantId === account && record.currency === currency));
  // 某天的余额与来源文件名（没有来源时为 null）
  const dayOf = (billDate = D1, account = ACCOUNT, currency = 'USD') => {
    const record = recordOn(billDate, account, currency);
    return record ? [record.endBalance, record.sourceFiles ? record.sourceFiles.map((file) => file.name) : null] : null;
  };
  // 11-29 与 11-30 都是 10,000：账单里夹带 11-30 的零金额行时也算得出来
  seed('2026-11-29', 10000);
  seed(D0, 10000);
  return { bill, confirmAll, dayOf, importBills, recordOn, records, seed, startOver, storageRoot };
}

const describeConflicts = (result) => (result.conflicts || []).map((item) => [
  item.billDate, item.existingBalance, item.existingFileNames, item.missingFileNames, item.balance, item.fileNames
]);

test('分两次导入：第二份单独导入先提示，写明已有余额、本次余额与各自的来源，确认前不写；两份一起选得到正确余额', (t) => {
  const book = createBook(t);
  const first = book.bill('上午.csv', [INCOME]);
  const second = book.bill('下午.csv', [EXPENSE]);
  assert.equal(book.importBills([first]).code, '');
  assert.deepEqual(book.dayOf(), [13000, ['上午.csv']]);

  const pending = book.importBills([second]);
  assert.equal(pending.code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
  assert.deepEqual(describeConflicts(pending), [[D1, 13000, ['上午.csv'], ['上午.csv'], 9500, ['下午.csv']]]);
  const [conflict] = pending.conflicts;
  assert.deepEqual(
    [conflict.templateName, conflict.bankName, conflict.merchantId, conflict.currency, conflict.difference, conflict.sourceUnknown],
    [TEMPLATE, BANK, ACCOUNT, 'USD', -3500, false]
  );
  assert.deepEqual(book.dayOf(), [13000, ['上午.csv']], '确认前余额保持原样');

  assert.equal(book.importBills([first, second]).code, '');
  assert.deepEqual(book.dayOf(), [12500, ['上午.csv', '下午.csv']]);
  assert.equal(book.importBills([second, first]).code, '', '换个先后再选两份');
});

test('确认覆盖：当天余额只按这次的账单计算，来源改为这次的文件；再单独导入另一份时又会提示', (t) => {
  const book = createBook(t);
  const first = book.bill('上午.csv', [INCOME]);
  const second = book.bill('下午.csv', [EXPENSE]);
  book.importBills([first]);
  book.confirmAll(book.importBills([second]));
  const confirmed = book.importBills([second]);
  assert.deepEqual([confirmed.code, confirmed.confirmed.map((item) => [item.billDate, item.existingBalance, item.balance])], ['', [[D1, 13000, 9500]]]);
  assert.deepEqual(book.dayOf(), [9500, ['下午.csv']]);
  assert.deepEqual(describeConflicts(book.importBills([first])), [[D1, 9500, ['下午.csv'], ['下午.csv'], 13000, ['上午.csv']]]);
});

test('确认只对当时的已有余额与这次的账单有效：上一日余额改了不重复询问，已有余额或这次的账单换了、或另起一次导入，都要重新确认', (t) => {
  const book = createBook(t);
  const first = book.bill('上午.csv', [INCOME]);
  const second = book.bill('下午.csv', [EXPENSE]);
  book.importBills([first]);
  book.confirmAll(book.importBills([second]));
  book.seed(D0, 20000);
  assert.equal(book.importBills([second]).code, '');
  assert.deepEqual(book.dayOf(), [19500, ['下午.csv']]);

  // 换了一份账单；换了已有余额的来源
  const third = book.bill('傍晚.csv', [line('T3', 7)]);
  assert.equal(book.importBills([third]).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
  book.confirmAll(book.importBills([first]));
  book.importBills([first]);
  assert.deepEqual(book.dayOf(), [23000, ['上午.csv']]);
  book.startOver();
  assert.equal(book.importBills([second]).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED', '已有余额与这次的账单都和确认过的那次相同，也要再问');
  assert.deepEqual(book.dayOf(), [23000, ['上午.csv']]);
});

test('重新导入同一份不提示：同一路径、换了文件名或文件夹、上一日余额改过之后', (t) => {
  const book = createBook(t);
  const first = book.bill('上午.csv', [INCOME, EXPENSE]);
  book.importBills([first]);
  assert.equal(book.importBills([first]).code, '');
  assert.equal(book.importBills([book.bill('上午 (1).csv', [INCOME, EXPENSE])]).code, '');
  assert.deepEqual(book.dayOf(), [12500, ['上午 (1).csv']]);
  book.seed(D0, 8000);
  assert.equal(book.importBills([first]).code, '');
  assert.deepEqual(book.dayOf(), [10500, ['上午.csv']], '余额按新的上一日余额更新');
});

test('后一份已包含前一份的全部交易不提示：接在后面、倒序导出、前面多出别的日期、中间插进一段、整份倒序', (t) => {
  const early = [line('T1', 100), line('T2', '', 20), line('T3', 5)];
  const [T1, T2, T3] = early;
  const later = {
    接在后面: [T1, T2, T3, line('T4', 1)],
    倒序导出新的在前: [line('T4', 1), T3, T2, T1],
    前面多出前一天: [line('T0', '', '', { date: D0 }), T1, T2, T3, line('T4', 1)],
    中间插进一段: [T1, line('X1', 7), line('X2', 8), T2, T3],
    只是顺序颠倒: [T3, T2, T1]
  };
  Object.entries(later).forEach(([label, lines]) => {
    const book = createBook(t);
    book.importBills([book.bill('早.csv', early)]);
    assert.equal(book.importBills([book.bill('晚.csv', lines)]).code, '', label);
    assert.deepEqual(book.dayOf()[1], ['晚.csv'], label);
  });
});

test('后一份缺了前一份的一笔、或同一笔改了金额，都提示；文件名相同也一样', (t) => {
  const early = [line('T1', 100), line('T2', '', 20), line('T3', 5)];
  const [T1, , T3] = early;
  for (const lines of [[T1, T3, line('T4', 1)], [T1, line('T2', '', 25), T3]]) {
    const book = createBook(t);
    book.importBills([book.bill('明细.csv', early)]);
    const pending = book.importBills([book.bill('明细.csv', lines)]);
    assert.equal(pending.code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
    assert.deepEqual([pending.conflicts[0].missingFileNames, pending.conflicts[0].fileNames], [['明细.csv'], ['明细.csv']]);
    assert.deepEqual(book.dayOf(), [10085, ['明细.csv']]);
  }
});

test('余额碰巧相同也提示：两份账单当天的收支合计一样，但不是同一笔交易', (t) => {
  const book = createBook(t);
  book.importBills([book.bill('甲.csv', [line('T1', 100)])]);
  const pending = book.importBills([book.bill('乙.csv', [line('T2', 100)])]);
  assert.deepEqual([pending.code, pending.conflicts[0].difference], ['BALANCE_SOURCE_CONFIRM_REQUIRED', 0]);
});

test('已有余额来自几份账单时逐份核对：只缺其中一份就提示，写明缺的是哪一份', (t) => {
  const book = createBook(t);
  const [a, b, c] = ['甲', '乙', '丙'].map((name, index) => book.bill(`${name}.csv`, [line(`T${index}`, 100 + index)]));
  book.importBills([a, b, c]);
  assert.deepEqual(book.dayOf(), [10303, ['甲.csv', '乙.csv', '丙.csv']]);
  assert.deepEqual(describeConflicts(book.importBills([a, c])), [[D1, 10303, ['甲.csv', '乙.csv', '丙.csv'], ['乙.csv'], 10202, ['甲.csv', '丙.csv']]]);
  // 一份在原文件里、两份合并成了新的一份
  assert.equal(book.importBills([b, book.bill('合并.csv', [line('T2', 102), line('T0', 100)])]).code, '');
});

test('内容相同的账单各要有一份：两份各算了一笔之后只给一份，提示；给两份、或给一份里有两笔的，不提示', (t) => {
  const book = createBook(t);
  const fee = line('', '', 5);
  book.importBills([book.bill('甲.csv', [fee]), book.bill('乙.csv', [fee])]);
  assert.deepEqual(book.dayOf(), [9990, ['甲.csv', '乙.csv']]);
  const single = book.importBills([book.bill('甲.csv', [fee])]);
  assert.deepEqual([single.code, single.conflicts[0].missingFileNames], ['BALANCE_SOURCE_CONFIRM_REQUIRED', ['乙.csv']]);
  assert.equal(book.importBills([book.bill('甲.csv', [fee]), book.bill('乙.csv', [fee])]).code, '');
  assert.equal(book.importBills([book.bill('合并.csv', [fee, fee])]).code, '');
  // 原文件还在，另一份要在别的文件里找，不能用原文件里的同一行
  book.importBills([book.bill('甲.csv', [fee]), book.bill('乙.csv', [fee, line('T9', 1)])]);
  assert.equal(book.importBills([book.bill('乙.csv', [fee, line('T9', 1)])]).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
});

test('重新下载后序号变了不提示；序号列之外的内容变了提示', (t) => {
  const book = createBook(t);
  book.importBills([book.bill('早.csv', [line('T1', 100)])]);
  const shifted = book.bill('晚.csv', [line('T0', '', '', { date: D0 }), line('T1', 100), line('T2', '', 20)]);
  // 12-01 那笔的序号由 1 变成 2
  assert.equal(book.importBills([shifted]).code, '');
  assert.deepEqual(book.dayOf(), [10080, ['晚.csv']]);
  // 编号不是从 1 起的，不当成序号
  const numbered = createBook(t);
  numbered.importBills([numbered.bill('早.csv', [line('T1', 100)], { numbers: ['8801'] })]);
  assert.equal(numbered.importBills([numbered.bill('晚.csv', [line('T1', 100)], { numbers: ['8802'] })]).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
});

// 指纹少算一样内容，就会把另一笔交易认成同一笔而不提示、静默少算（Codex 两轮审查的 P0）
test('只在一处不同的两笔不是同一笔：收支方向（1 / 0）、模板没有取的流水号、收支列先后相反、跨 Sheet 回填补上的流水号、网页表格里写法不同的编号，都提示', (t) => {
  const amountHeader = ['日期', '账号', '币种', '发生额', '方向'];
  const direction = (targetField, conditionValue) => ({ targetField, conditionField: '方向', conditionValue, mappedField: '发生额' });
  const byDirection = {
    header: amountHeader,
    mappingByField: { BillDate: '日期', MerchantId: '账号', Currency: '币种' },
    amountSplitByField: { enabled: true, rules: [direction('Credit Amount', '1'), direction('Debit Amount', '0')] }
  };
  const five = ['日期', '账号', '币种', '收入', '支出'];
  const outside = { header: [...five, '流水号'], expectedSourceHeaders: five };
  // 主表的流水号回填之前是 1、空（、2），看起来像序号
  const backfilled = (transactionId) => ({
    header: [...five, '流水号'],
    sheets: { 来源: [['金额', '流水号'], [100, transactionId]] },
    crossSheetBackfillRule: {
      sourceSheetName: '来源', rowRules: [{ conditions: [{ field: '流水号', op: '空值', value: '' }] }], matchMode: 'amount',
      matchField: '收入', sourceMatchField: '金额', sourceDateOrder: 'auto', backfillFields: [{ targetField: '流水号', sourceField: '流水号' }]
    }
  });
  const cases = {
    收支方向: { first: [[[D1, 'ACC2', 'USD', 50, 1], [D1, ACCOUNT, 'USD', 100, 0]], byDirection], second: [[[D1, ACCOUNT, 'USD', 100, 1]], byDirection], balances: [9900, 10100, 10000] },
    模板没有取的流水号: { first: [[[D1, ACCOUNT, 'USD', 100, '', 'T100']], outside], second: [[[D1, ACCOUNT, 'USD', 100, '', 'T200']], outside], balances: [10100, 10100, 10200] },
    收支列先后相反: {
      first: [[[D1, ACCOUNT, 'USD', 100, '']], { header: five }],
      second: [[[D1, ACCOUNT, 'USD', 100, '']], { header: ['日期', '账号', '币种', '支出', '收入'] }],
      balances: [10100, 9900, 10000]
    },
    回填的流水号: {
      type: 'xlsx',
      first: [[[D1, 'ACC2', 'USD', 5, '', 1], [D1, ACCOUNT, 'USD', 100, '', '']], backfilled('T100')],
      second: [[[D1, 'ACC3', 'USD', 5, '', 1], [D1, ACCOUNT, 'USD', 100, '', ''], [D1, ACCOUNT, 'USD', '', 20, 2]], backfilled('T200')],
      balances: [10100, 10080, 10180]
    },
    // 读取库把 1E05 与 100000 读成同一个数
    网页表格的编号: {
      type: 'xls',
      first: [[[20261201, ACCOUNT, 'USD', 100, '', '1E05']], outside],
      second: [[[20261201, ACCOUNT, 'USD', 100, '', '100000'], [20261201, ACCOUNT, 'USD', '', 20, 'X9']], outside],
      balances: [10100, 10080, 10180]
    }
  };
  Object.entries(cases).forEach(([label, { type = 'csv', first, second, balances: [existing, alone, together] }]) => {
    const book = createBook(t);
    ['ACC2', 'ACC3'].forEach((account) => book.seed(D0, 100, { account }));
    const names = [`甲.${type}`, `乙.${type}`];
    const [a, b] = [book.bill(names[0], ...first), book.bill(names[1], ...second)];
    assert.equal(book.importBills([a]).code, '', label);
    assert.deepEqual(describeConflicts(book.importBills([b])), [[D1, existing, [names[0]], [names[0]], alone, [names[1]]]], label);
    assert.deepEqual(book.dayOf(), [existing, [names[0]]], label);
    assert.equal(book.importBills([a, b]).code, '', label);
    assert.equal(book.dayOf()[0], together, label);
  });
});

test('拆分账单：两个子模板的买入、卖出币种列先后相反时，每个币种的收支正好相反，逐个币种提示；两份一起选得到正确余额', (t) => {
  const book = createBook(t);
  book.seed(D0, 10000, { currency: 'EUR' });
  const splitRow = (seqNo, fields) => ({
    seqNo, currencySourceField: '', creditSourceField: '', debitSourceField: '', amountSourceField: '', rowStatus: 'completed', mergedGroupSeq: null, isFeeBill: false, ...fields
  });
  const exchange = (name, header) => book.bill(name, [[D1, ACCOUNT, 'USD', 'EUR', 100, 90]], {
    header,
    mappingByField: { BillDate: '日期', MerchantId: '账号', Currency: '买入币种' },
    billSplitMerge: {
      enabled: true,
      reuseModuleMapping: true,
      billSplitMappingByTargetField: {},
      billSplitRows: [
        splitRow(1, { currencySourceField: '买入币种', creditSourceField: '买入额' }), splitRow(2, { currencySourceField: '卖出币种', debitSourceField: '卖出额' })
      ],
      billSplitAmountRules: [],
      signedAmountSourceField: '',
      signedAmountTargetSeqNos: [],
      byFieldAmountTargetSeqNos: [],
      feeAmountFormula: null
    }
  });
  const first = exchange('甲.csv', ['日期', '账号', '买入币种', '卖出币种', '买入额', '卖出额']);
  const second = exchange('乙.csv', ['日期', '账号', '卖出币种', '买入币种', '买入额', '卖出额']);
  const balances = () => ['USD', 'EUR'].map((currency) => book.dayOf(D1, ACCOUNT, currency)[0]);
  assert.equal(book.importBills([first]).code, '');
  assert.deepEqual(balances(), [10100, 9910]);
  const pending = book.importBills([second]);
  assert.deepEqual(pending.conflicts.map((item) => [item.currency, item.existingBalance, item.balance, item.missingFileNames]).sort(),
    [['EUR', 9910, 10100, ['甲.csv']], ['USD', 10100, 9910, ['甲.csv']]]);
  assert.deepEqual(balances(), [10100, 9910]);
  assert.equal(book.importBills([first, second]).code, '');
  assert.deepEqual(balances(), [10010, 10010]);
  assert.equal(book.importBills([exchange('甲-重新下载.csv', ['日期', '账号', '买入币种', '卖出币种', '买入额', '卖出额']), second]).code, '');
});

test('「重复账单过滤」去掉的行仍算文件里有：前一份的一笔由另一份保留时不提示', (t) => {
  const book = createBook(t);
  const [T0, T1, T2] = [line('T0', 1), line('T1', 100), line('T2', '', 20)];
  const options = { numbers: ['', '', ''], duplicateRowKeys: true };
  const importFiltered = (entries) => book.importBills(dropDuplicateSourceRows(entries, scanDuplicateSourceRows(entries)));
  importFiltered([book.bill('早.csv', [T1, T2], options)]);
  // T1 在两份里都有，保留了前一份的；「晚.csv」里只剩 T2 计入余额，但 T1、T2 都在它里面
  const entries = [book.bill('别的.csv', [T0, T1], options), book.bill('晚.csv', [T1, T2, line('T3', 7)], options)];
  assert.equal(importFiltered(entries).code, '');
  assert.deepEqual(book.dayOf(), [10088, ['别的.csv', '晚.csv']]);
  // 去掉的行属于别的日期时不算当天的
  const other = createBook(t);
  other.importBills([other.bill('早.csv', [T1])]);
  const moved = other.bill('晚.csv', [line('T1', 100, '', { date: D2 }), T2]);
  assert.equal(other.importBills([{ ...moved, detailRows: dropSourceRows(moved.detailRows, new Set([2])) }]).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
});

test('「单一日期文件过滤原始账单」去掉的明细没有计入，选了那个文件也不算包含：提示并写明；当天的账单含有那几笔时不提示', (t) => {
  const book = createBook(t);
  const importFiltered = (entries) => {
    entries.forEach((entry) => { entry.detailRows.singleDateFilter = { bankName: BANK, usesBalance: true, droppedRows: [] }; });
    const hasBalance = ({ merchantId, billDate }) => Boolean(book.recordOn(billDate, merchantId));
    return book.importBills(dropSingleDateRows(entries, scanSingleDateRows(entries, { hasBalance })));
  };
  const twoDays = () => book.bill('两天.csv', [line('T1', 100), line('T2', 200), line('A2', 5, '', { date: D2 })]);
  assert.equal(importFiltered([twoDays()]).code, '');
  assert.deepEqual([book.dayOf(D1), book.dayOf(D2)], [[10300, ['两天.csv']], [10305, ['两天.csv']]]);

  // 另一份的最晚一天就是 12-01，两天.csv 里 12-01 的两笔被当成夹带的旧明细去掉
  const pending = importFiltered([twoDays(), book.bill('另一份.csv', [line('T3', 7)])]);
  assert.deepEqual(describeConflicts(pending), [[D1, 10300, ['两天.csv'], ['两天.csv'], 10007, ['另一份.csv']]]);
  assert.deepEqual(pending.conflicts[0].uncountedFiles, [{ setting: '单一日期文件过滤原始账单', fileNames: ['两天.csv'] }]);
  assert.deepEqual(book.dayOf(D1), [10300, ['两天.csv']]);
  assert.equal(importFiltered([twoDays(), book.bill('当天.csv', [line('T1', 100), line('T2', 200), line('T3', 7)])]).code, '');
  assert.deepEqual([book.dayOf(D1), book.dayOf(D2)], [[10307, ['当天.csv']], [10312, ['两天.csv']]]);
  // 只重新导入夹带旧明细的那一份：12-01 不重算
  assert.equal(importFiltered([twoDays()]).code, '');
  assert.deepEqual(book.dayOf(D1), [10307, ['当天.csv']]);
});

// 启用「存在Pending账单」的导入：按当时的余额与记录去掉、替换明细，返回处理后的条目（main.js applyPreGenerationFilters）；
//   singleDate：同时启用「单一日期文件过滤原始账单」。save() 在余额写入后保存记录，等待确认时不保存（statement-pending-bill.js）
function createPendingDesk(book) {
  const statusRule = (value) => [{ seq: 1, conditions: [{ field: '状态', op: '等于', value }] }];
  const options = {
    header: ['日期', '账号', '币种', '收入', '支出', '流水号', '状态'],
    pendingBillConfig: { templateId: 1, identityFields: ['流水号'], rules: { pending: statusRule('pending'), clear: statusRule('paid'), reverse: statusRule('cancel') } }
  };
  const records = new Map();
  let nextId = 1;
  const bill = (name, lines, { singleDate = false } = {}) => {
    const entry = book.bill(name, lines.map(([id, credit, debit, status, date = D1, account = ACCOUNT]) => [date, account, 'USD', credit, debit, id, status]), options);
    entry.detailRows.singleDateFilter = { bankName: BANK, usesBalance: true, ...(singleDate ? {} : { batchOnly: true }), droppedRows: [] };
    return entry;
  };
  const process = (entries) => {
    const hasBalance = ({ merchantId, currency, billDate }) => Boolean(book.recordOn(billDate, merchantId, currency));
    const scoped = entries.map((entry) => ({ ...entry, scope: 'template:1' }));
    const filtered = dropSingleDateRows(scoped, scanSingleDateRows(scoped, { hasBalance }));
    const plan = planPendingBills({ entries: scoped, keptEntries: filtered, records: Array.from(records.values()), hasBalance });
    return {
      entries: applyPendingBillPlan(filtered, plan),
      kinds: plan.notices.map((notice) => notice.kind),
      save: () => plan.mutations.forEach((mutation) => {
        const id = mutation.id || nextId;
        if (!mutation.id) nextId += 1;
        records.set(id, { ...mutation, id });
      })
    };
  };
  return { bill, process };
}
const UNCOUNTED_BY_PENDING = (...fileNames) => [{ setting: '存在Pending账单', fileNames }];

test('「存在Pending账单」去掉的旧日期没有计入：返回重选后导出所有批次时再提示一次，不按“已包含”放过', (t) => {
  const book = createBook(t);
  const desk = createPendingDesk(book);
  const both = [['A', 3000, '', 'paid'], ['B', 10, '', 'paid', D2]];
  const first = desk.process([desk.bill('第一份.csv', both)]);
  assert.equal(book.importBills(first.entries).code, '');
  first.save();
  assert.deepEqual([book.dayOf(D1), book.dayOf(D2)], [[13000, ['第一份.csv']], [13010, ['第一份.csv']]]);

  // 重新打开软件后再导入同一份：12-01 已经做过，去掉，只重算 12-02
  const again = desk.process([desk.bill('第一份.csv', both)]);
  assert.equal(book.importBills(again.entries).code, '');
  assert.deepEqual(book.dayOf(D1), [13000, ['第一份.csv']]);
  // 单独导入另一份：提示；返回后把会话里的两份一起算，第一份 12-01 的那笔已经去掉
  const other = desk.process([desk.bill('另一份.csv', [['C', '', 500, 'paid']])]);
  assert.equal(book.importBills(other.entries).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
  const pending = book.importBills(getStatementSessionEntries({ fileEntries: [...again.entries, ...other.entries] }));
  assert.deepEqual(describeConflicts(pending), [[D1, 13000, ['第一份.csv'], ['第一份.csv'], 9500, ['另一份.csv']]]);
  assert.deepEqual(pending.conflicts[0].uncountedFiles, UNCOUNTED_BY_PENDING('第一份.csv'));
  assert.deepEqual([book.dayOf(D1), book.dayOf(D2)], [[13000, ['第一份.csv']], [13010, ['第一份.csv']]]);
});

test('「存在Pending账单」：另一份单独导入时没有的那一笔被当成作废，导出所有批次时没有计入，再提示一次；明确取消的不提示', (t) => {
  const book = createBook(t);
  const desk = createPendingDesk(book);
  const early = desk.process([desk.bill('早.csv', [['X', 3000, '', 'pending'], ['Y', 10, '', 'paid']])]);
  assert.equal(book.importBills(early.entries).code, '');
  early.save();
  const late = desk.process([desk.bill('晚.csv', [['W', '', 500, 'paid']])]);
  assert.deepEqual(late.kinds, ['void']);
  assert.equal(book.importBills(late.entries).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
  const exportAll = (...imports) => book.importBills(getStatementSessionEntries({ fileEntries: imports.flatMap((item) => item.entries) }));
  const pending = exportAll(early, late);
  assert.deepEqual(describeConflicts(pending), [[D1, 13010, ['早.csv'], ['早.csv'], 9510, ['早.csv', '晚.csv']]]);
  assert.deepEqual(pending.conflicts[0].uncountedFiles, UNCOUNTED_BY_PENDING('早.csv'));
  assert.deepEqual(book.dayOf(), [13010, ['早.csv']]);
  // 之后覆盖晚.csv，新的一份里只有第二天：X 已随之标在早.csv 那一行上，仍没有计入
  const session = { fileEntries: [...early.entries, ...late.entries], batches: [], currentBatchId: '' };
  const covering = desk.process([desk.bill('晚.csv', [['Z', 1, '', 'paid', D2]])]);
  removeStatementSessionEntriesByFilePath(session, late.entries[0].filePath);
  session.fileEntries.push(...covering.entries);
  const covered = book.importBills(getStatementSessionEntries(session));
  assert.deepEqual(describeConflicts(covered), [[D1, 13010, ['早.csv'], ['早.csv'], 10010, ['早.csv']]]);
  assert.deepEqual(covered.conflicts[0].uncountedFiles, UNCOUNTED_BY_PENDING('早.csv'));
  // 两份一起选：X 仍计入
  assert.equal(book.importBills(desk.process([desk.bill('早.csv', [['X', 3000, '', 'pending'], ['Y', 10, '', 'paid']]), desk.bill('晚.csv', [['W', '', 500, 'paid']])]).entries).code, '');
  assert.deepEqual(book.dayOf(), [12510, ['早.csv', '晚.csv']]);

  // 重新下载的账单里 X 已取消：两次导入都有这一笔，不计入是对的
  const other = createBook(t);
  const otherDesk = createPendingDesk(other);
  const before = otherDesk.process([otherDesk.bill('早.csv', [['X', 3000, '', 'pending'], ['Y', 10, '', 'paid']])]);
  other.importBills(before.entries);
  before.save();
  const cancelled = otherDesk.process([otherDesk.bill('晚.csv', [['X', 3000, '', 'cancel'], ['Y', 10, '', 'paid']])]);
  assert.equal(other.importBills(cancelled.entries).code, '');
  assert.deepEqual(other.dayOf(), [10010, ['晚.csv']]);
});

test('「存在Pending账单」：同批两份里的同一笔，留下的位置在一份、内容取自另一份时，这一天按说不清来源处理', (t) => {
  const book = createBook(t);
  const desk = createPendingDesk(book);
  // 晚.csv 里 12-01 的 X 先被单一日期过滤去掉；它是终态，内容换到早.csv 的那一行上
  const mixed = desk.process([
    desk.bill('早.csv', [['X', 100, '', 'pending']], { singleDate: true }),
    desk.bill('晚.csv', [['X', 100, '', 'paid'], ['Z', 10, '', 'paid', D2]], { singleDate: true })
  ]);
  assert.deepEqual(mixed.entries.map((entry) => entry.detailRows.rowMetas.map((meta) => meta.sourceFile)), [[null], [undefined]]);
  assert.equal(book.importBills(mixed.entries).code, '');
  assert.deepEqual([book.dayOf(D1), book.dayOf(D2)], [[10100, null], [10110, ['晚.csv']]]);
  // 之后导入当天的日终账单：金额相同，不提示，并补上来源
  assert.equal(book.importBills(desk.process([desk.bill('日终.csv', [['X', 100, '', 'paid']])]).entries).code, '');
  assert.deepEqual(book.dayOf(D1), [10100, ['日终.csv']]);
});

test('有一行说不清来自哪个文件（「存在Pending账单」换成更正后内容的行）：按金额比较，写入的记录不带来源', (t) => {
  const book = createBook(t);
  book.importBills([book.bill('上午.csv', [INCOME])]);
  const replaced = (name, lines) => {
    const entry = book.bill(name, lines);
    entry.detailRows.rowMetas[0].sourceFile = null;
    return entry;
  };
  const pending = book.importBills([replaced('更正.csv', [EXPENSE])]);
  assert.deepEqual([pending.code, pending.conflicts[0].sourceUnknown], ['BALANCE_SOURCE_CONFIRM_REQUIRED', true]);
  assert.equal(book.importBills([replaced('更正.csv', [INCOME])]).code, '');
  assert.deepEqual(book.dayOf(), [13000, null]);
});

test('有的条目没有来源信息（升级前后的会话混在一起）：合并几次都不会把它的行挂到别的文件上，按说不清来源处理', (t) => {
  const book = createBook(t);
  const untracked = book.bill('旧条目.csv', [line('', '', '', { date: D0 }), INCOME], { trackSourceFile: false });
  const tracked = book.bill('新条目.csv', [EXPENSE]);
  assert.equal(untracked.detailRows.sourceFiles, undefined);
  const once = mergeMappedDetailRows([untracked.detailRows, tracked.detailRows]);
  const twice = mergeMappedDetailRows([once]);
  for (const merged of [once, twice]) {
    assert.deepEqual(merged.rowMetas.map((meta) => meta.sourceFile && meta.sourceFile.name), [null, null, '新条目.csv']);
  }
  // 旧条目有 3 行、新条目只有 2 行：行号超出新条目的范围时也不出错
  assert.equal(book.importBills([{ detailRows: twice }]).code, '');
  assert.deepEqual(book.dayOf(), [12500, null]);
  // 都没有来源信息时与以前一样，不添加来源
  assert.deepEqual(mergeMappedDetailRows([untracked.detailRows]).rowMetas.map((meta) => 'sourceFile' in meta), [false, false]);
});

test('没有来源信息的旧记录：金额不同提示一次、写明来源未知；金额相同不提示，并补上来源', (t) => {
  const book = createBook(t);
  book.seed(D1, 13000, { generationMethod: '通过发生额计算' });
  const second = book.bill('下午.csv', [EXPENSE]);
  const pending = book.importBills([second]);
  assert.deepEqual(describeConflicts(pending), [[D1, 13000, [], [], 9500, ['下午.csv']]]);
  assert.equal(pending.conflicts[0].sourceUnknown, true);
  assert.equal(book.importBills([book.bill('上午.csv', [INCOME])]).code, '');
  assert.deepEqual(book.dayOf(), [13000, ['上午.csv']]);
  assert.equal(book.importBills([second]).conflicts[0].sourceUnknown, false, '补上来源之后按来源判断');

  // 按分比较：各自保留两位小数后不同才提示，与差额是否超过半分无关
  [
    [13000.004, 3000, ''], [10001.006, 1.014, ''], [-10001.006, -20001.014, ''], [10001.004, 1.006, 'BALANCE_SOURCE_CONFIRM_REQUIRED'],
    [-10001.004, -20001.006, 'BALANCE_SOURCE_CONFIRM_REQUIRED']
  ].forEach(([existing, change, expected]) => {
    const cents = createBook(t);
    cents.seed(D1, existing, { generationMethod: '账单里的余额' });
    const amounts = change > 0 ? [change, ''] : ['', -change];
    assert.equal(cents.importBills([cents.bill('上午.csv', [line('T1', ...amounts)])]).code, expected, `${existing} ${change}`);
  });
  // 确认过的只对这个金额有效
  const changed = createBook(t);
  const income = changed.bill('上午.csv', [INCOME]);
  changed.seed(D1, 1, { generationMethod: '通过发生额计算' });
  changed.confirmAll(changed.importBills([income]));
  changed.seed(D1, 2, { generationMethod: '通过发生额计算' });
  assert.equal(changed.importBills([income]).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
});

test('来源信息写坏的记录按没有来源处理，不当成“来源为空”放过', (t) => {
  const good = { name: '上午.csv', sha256: 'a'.repeat(32), rowCount: 1, rowsDigest: 'b'.repeat(16) };
  const broken = [
    'x', [null], [{ ...good, name: 1 }], [{ ...good, sha256: 'A'.repeat(32) }], [{ ...good, sha256: 'a'.repeat(31) }],
    [{ ...good, rowCount: 0 }], [{ ...good, rowCount: 1.5 }], [{ ...good, rowsDigest: 'xyz' }], [good, { ...good, rowsDigest: undefined }]
  ];
  broken.forEach((sourceFiles) => {
    const book = createBook(t);
    book.seed(D1, 13000, { generationMethod: '通过发生额计算' });
    const seedPath = path.join(book.storageRoot, 'balance-seeds', `${BANK}.json`);
    fs.writeFileSync(seedPath, JSON.stringify(book.records().map((record) => (record.billDate === D1 ? { ...record, sourceFiles } : record))));
    assert.equal(book.recordOn(D1).sourceFiles, undefined, JSON.stringify(sourceFiles));
    assert.equal(book.importBills([book.bill('下午.csv', [EXPENSE])]).conflicts[0].sourceUnknown, true, JSON.stringify(sourceFiles));
  });
});

test('人工录入、余额账单补入与自动结转的余额不看来源：前两种照旧走替换确认，结转的直接更新', (t) => {
  for (const generationMethod of ['人工录入', '余额账单']) {
    const book = createBook(t);
    book.seed(D1, 13000, { generationMethod });
    assert.equal(book.importBills([book.bill('下午.csv', [EXPENSE])]).code, 'BALANCE_SEED_REPLACE_CONFIRM_REQUIRED', generationMethod);
  }
  const book = createBook(t);
  book.seed(D1, 10000, { generationMethod: '通过发生额计算', carryForward: true });
  assert.equal(book.importBills([book.bill('下午.csv', [EXPENSE])]).code, '');
  assert.deepEqual(book.dayOf(), [9500, ['下午.csv']]);
});

test('一次导入多个账户、多天：只列有问题的账户日期，一次列全；同名的其他银行、其他币种不受影响', (t) => {
  const book = createBook(t);
  book.seed(D0, 100, { account: 'ACC2' });
  const day2 = { date: D2 };
  book.importBills([book.bill('早.csv', [INCOME, line('A2', 1, '', day2), line('B1', 10, '', { account: 'ACC2' })])]);
  // ACC1 的 12-01 换了一笔，12-02 还是那一笔；ACC2 的 12-01 也换了
  const pending = book.importBills([book.bill('晚.csv', [EXPENSE, line('A2', 1, '', day2), line('B2', 20, '', { account: 'ACC2' })])]);
  assert.deepEqual(pending.conflicts.map((item) => [item.merchantId, item.billDate]), [[ACCOUNT, D1], ['ACC2', D1]]);
  assert.deepEqual([book.dayOf(D1), book.dayOf(D2), book.dayOf(D1, 'ACC2')], [[13000, ['早.csv']], [13001, ['早.csv']], [110, ['早.csv']]], '一处待确认时整批不写');
  book.confirmAll(pending);
  book.importBills([book.bill('晚.csv', [EXPENSE, line('A2', 1, '', day2), line('B2', 20, '', { account: 'ACC2' })])]);
  assert.deepEqual([book.dayOf(D1), book.dayOf(D2), book.dayOf(D1, 'ACC2')], [[9500, ['晚.csv']], [9501, ['晚.csv']], [120, ['晚.csv']]]);
});

test('来源按每天各自的行记录：一份账单含几天，之后各天分开重做时，只做一天不提示', (t) => {
  const book = createBook(t);
  const second = line('A2', 1, '', { date: D2 });
  book.importBills([book.bill('两天.csv', [INCOME, second])]);
  const [day1, day2] = [D1, D2].map((date) => book.recordOn(date).sourceFiles[0]);
  assert.deepEqual([day1.rowCount, day2.rowCount, day1.sha256 === day2.sha256, day1.rowsDigest === day2.rowsDigest], [1, 1, true, false]);
  assert.equal(book.importBills([book.bill('第二天.csv', [second])]).code, '');
  assert.deepEqual([book.dayOf(D1), book.dayOf(D2)], [[13000, ['两天.csv']], [13001, ['第二天.csv']]]);
});

test('拆分账单：一行拆成几笔仍只算一个源行', (t) => {
  const book = createBook(t);
  const entry = book.bill('上午.csv', [INCOME]);
  const split = entry.detailRows;
  split.push([D1, ACCOUNT, 'USD', '', '9', '']);
  split.rowMetas.push({ ...split.rowMetas[0] });
  book.importBills([entry]);
  assert.deepEqual([book.dayOf(), book.recordOn(D1).sourceFiles[0].rowCount], [[12991, ['上午.csv']], 1]);
});

test('「存在Pending账单」补进来的反向明细不来自文件：不影响是否包含；当天只有这种行时来源为空，之后导入当天的账单不提示', (t) => {
  const book = createBook(t);
  const withReversal = (entry) => {
    entry.detailRows.push([D1, ACCOUNT, 'USD', '', '30', '']);
    entry.detailRows.rowMetas.push({ pendingBillRecord: 'reversal' });
    return entry;
  };
  book.importBills([withReversal(book.bill('上午.csv', [INCOME]))]);
  assert.deepEqual(book.dayOf(), [12970, ['上午.csv']]);
  assert.equal(book.importBills([withReversal(book.bill('上午.csv', [INCOME]))]).code, '');

  const onlyReversal = createBook(t);
  const entry = withReversal(onlyReversal.bill('前一天.csv', [line('T0', '', '', { date: D0 })]));
  onlyReversal.importBills([entry]);
  assert.deepEqual(onlyReversal.dayOf(), [9970, []]);
  assert.equal(onlyReversal.importBills([withReversal(onlyReversal.bill('上午.csv', [INCOME]))]).code, '');
  assert.deepEqual(onlyReversal.dayOf(), [12970, ['上午.csv']]);
});

test('先于断档提示：缺的正是没有选上的账单时，先问来源', (t) => {
  const book = createBook(t);
  book.importBills([book.bill('全部.csv', [INCOME, line('A2', 1, '', { date: D2 }), line('A4', 2, '', { date: D4 })])], {
    acknowledgedBalanceGapKeys: { has: () => true }
  });
  // 12-04 换了一份，12-02 没有选上：12-01 与 12-04 之间断档
  const pending = book.importBills([book.bill('另一份.csv', [INCOME, line('X4', 9, '', { date: D4 })])]);
  assert.equal(pending.code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
  assert.deepEqual(pending.conflicts.map((item) => item.billDate), [D4]);
  book.confirmAll(pending);
  assert.equal(book.importBills([book.bill('另一份.csv', [INCOME, line('X4', 9, '', { date: D4 })])]).code, 'BALANCE_GAP_CONFIRM_REQUIRED');
});

test('账单里的余额：当天账单不全、余额对不上时先问来源，不引导去改上一日余额；确认后才走原有的校验', (t) => {
  const book = createBook(t, { mode: 'statement' });
  const [income, expense, fee] = [line('T1', 3000, '', { balance: 13000 }), line('T2', '', 500, { balance: 12500 }), line('T3', '', 1, { balance: 12499 })];
  book.importBills([book.bill('上午.csv', [income])]);
  assert.deepEqual(book.dayOf(), [13000, ['上午.csv']]);

  // 单一余额不符：来源在前，本次余额为账单余额
  const single = book.importBills([book.bill('下午.csv', [expense])]);
  assert.deepEqual([single.code, single.conflicts[0].balance], ['BALANCE_SOURCE_CONFIRM_REQUIRED', 12500]);
  book.confirmAll(single);
  assert.equal(book.importBills([book.bill('下午.csv', [expense])]).code, 'BALANCE_MISMATCH_CONFIRM_REQUIRED');

  // 几个余额都对不上：算不出本次余额
  const several = book.importBills([book.bill('晚上.csv', [expense, fee])]);
  assert.deepEqual([several.code, several.conflicts[0].balance, several.conflicts[0].difference], ['BALANCE_SOURCE_CONFIRM_REQUIRED', null, null]);
  book.confirmAll(several);
  assert.equal(book.importBills([book.bill('晚上.csv', [expense, fee])]).code, 'BALANCE_SEED_REQUIRED');
  assert.deepEqual(book.dayOf(), [13000, ['上午.csv']]);

  // 旧记录没有来源、本次余额又算不出：无从比较，照旧提示补录
  const old = createBook(t, { mode: 'statement' });
  old.seed(D1, 13000, { generationMethod: '账单里的余额' });
  assert.equal(old.importBills([old.bill('晚上.csv', [expense, fee])]).code, 'BALANCE_SEED_REQUIRED');
});

test('缺上一日余额时照旧先补录', (t) => {
  const book = createBook(t);
  book.seed(D1, 13000, { generationMethod: '通过发生额计算', account: 'ACC2' });
  assert.equal(book.importBills([book.bill('下午.csv', [line('B1', '', 500, { account: 'ACC2' })])]).code, 'BALANCE_SEED_REQUIRED');
});

test('这次的账单没有来源信息时（兼容：导入时没有记下来源文件的条目）按来源不明处理：金额不同才提示，写入的记录不带来源', (t) => {
  const book = createBook(t);
  book.importBills([book.bill('上午.csv', [INCOME])]);
  const pending = book.importBills([book.bill('下午.csv', [EXPENSE], { trackSourceFile: false })]);
  assert.deepEqual([pending.code, pending.conflicts[0].sourceUnknown, pending.conflicts[0].fileNames], ['BALANCE_SOURCE_CONFIRM_REQUIRED', true, []]);
  assert.equal(book.importBills([book.bill('上午.csv', [INCOME], { trackSourceFile: false })]).code, '');
  assert.deepEqual(book.dayOf(), [13000, null]);
});

test('这次导入的全部文件都算，不分模板组：同一次导入里另一组的账单算出的余额，后一组覆盖时不提示（B35 维持现状）', (t) => {
  const book = createBook(t);
  const first = book.bill('甲模板.csv', [INCOME]);
  const second = book.bill('乙模板.csv', [EXPENSE]);
  const importSourceFiles = collectSourceFiles([first, second]);
  book.importBills([first], { importSourceFiles });
  assert.equal(book.importBills([second], { importSourceFiles }).code, '');
  assert.deepEqual(book.dayOf(), [9500, ['乙模板.csv']]);
});

test('不给出这次的文件时（其他调用方）不核对，记录不带来源', (t) => {
  const book = createBook(t);
  const first = book.bill('上午.csv', [INCOME]);
  book.importBills([first]);
  assert.equal(book.importBills([book.bill('下午.csv', [EXPENSE])], { importSourceFiles: null }).code, '');
  assert.deepEqual(book.dayOf(), [9500, null]);
});

// 判断依据只有交易编号、账户、币种、日期与收支，不用被测代码的指纹：每笔交易编号不同，其余内容故意造得相同，
//   同一笔在各份账单里按该份的写法写出（编号在模板表头内、表头外、网页表格里、靠跨 Sheet 回填补上）
test('随机对账：当天已算进余额的交易，这次少了哪怕一笔都会提示；原来的几份都选上、或合成一份时不提示；写入的余额等于计入的收支', (t) => {
  let state = 20261230;
  const int = (size) => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * size);
  };
  const pick = (list) => list[int(list.length)];
  const shuffled = (list) => list.map((item) => [int(1e6), item]).sort((left, right) => left[0] - right[0]).map(([, item]) => item);
  const IDS = ['1E05', '100000', '00012345', '12345', '12345.0', '7', '07', 'T1', 'T2', 'T3'];
  const base = ['日期', '账号', '币种', '收入', '支出'];
  const cellsOf = (item) => [item.date, item.account, item.currency, item.credit || '', item.debit || ''];
  // 各种写法：[扩展名, 各行, 映射选项]
  const layouts = {
    表头内: (items) => ['csv', items.map((item) => [...cellsOf(item), item.id]), { header: [...base, '流水号'] }],
    表头外: (items) => ['csv', items.map((item, index) => [index + 1, ...cellsOf(item), item.id]), { header: ['序号', ...base, '流水号'], expectedSourceHeaders: base }],
    网页: (items) => ['xls', items.map((item) => [item.date.replace(/-/g, ''), ...cellsOf(item).slice(1), item.id]), { header: [...base, '流水号'], expectedSourceHeaders: base }],
    回填: (items) => ['xlsx', items.map((item) => [...cellsOf(item), '']), {
      header: [...base, '流水号'],
      sheets: { 来源: [['日期', '流水号', '金额'], ...items.map((item) => [item.date, item.id, item.credit || item.debit])] },
      crossSheetBackfillRule: {
        sourceSheetName: '来源', rowRules: [{ conditions: [{ field: '流水号', op: '空值', value: '' }] }], matchMode: 'exact',
        matchField: '日期', sourceMatchField: '日期', sourceDateOrder: 'auto', backfillFields: [{ targetField: '流水号', sourceField: '流水号' }]
      }
    }]
  };
  const keyOf = (item) => [item.account, item.currency, item.date].join('|');
  const groupByKey = (items) => items.reduce((groups, item) => groups.set(keyOf(item), [...(groups.get(keyOf(item)) || []), item]), new Map());
  const countOf = (items, id) => items.filter((item) => item.id === id).length;
  const totalOf = (items) => items.reduce((sum, item) => sum + item.credit - item.debit, 0);
  const counts = { lacking: 0, included: 0 };
  for (let round = 0; round < 60; round += 1) {
    const layout = pick(Object.keys(layouts));
    const book = createBook(t);
    [ACCOUNT, 'ACC2'].forEach((account) => ['USD', 'EUR'].forEach((currency) => book.seed(D0, 10000, { account, currency })));
    // 收支只有 5 与 -5 两种，多数落在同一个账户、同一天
    const pool = shuffled(IDS).slice(0, 7).map((id) => ({
      id, date: int(4) ? D1 : D2, account: int(4) ? ACCOUNT : 'ACC2', currency: int(4) ? 'USD' : 'EUR', ...(int(3) ? { credit: 5, debit: 0 } : { credit: 0, debit: 5 })
    }));
    const write = (name, items) => {
      const [type, lines, options] = layouts[layout](items);
      return { items, entry: book.bill(`${name}.${type}`, lines, options) };
    };
    // 余额里现有的各天：算进去的交易与余额
    const booked = new Map();
    let lastFiles = [];
    for (let step = 0; step < 4; step += 1) {
      const some = (name) => write(name, shuffled(pool).slice(0, 1 + int(4)));
      const keepsAll = lastFiles.length > 0 && int(2) === 0;
      let files = [some(`${step}甲`), ...(int(2) ? [some(`${step}乙`)] : [])];
      if (keepsAll) {
        files = int(2) ? shuffled([...lastFiles, some(`${step}丙`)]) : [write(`${step}合并`, [...lastFiles.flatMap((file) => file.items), pick(pool)])];
      }
      const label = JSON.stringify({ round, layout, step, now: files.map((file) => file.items.map((item) => item.id)), booked: Array.from(booked) });
      const now = groupByKey(files.flatMap((file) => file.items));
      const lacking = Array.from(now.keys()).filter((key) => booked.has(key)
        && booked.get(key).items.some((item) => countOf(now.get(key), item.id) < countOf(booked.get(key).items, item.id)));
      const options = { acknowledgedBalanceGapKeys: { has: () => true } };
      book.startOver();
      let result = book.importBills(files.map((file) => file.entry), options);
      const asked = (result.conflicts || []).map((item) => [item.merchantId, item.currency, item.billDate].join('|'));
      lacking.forEach((key) => assert.ok(asked.includes(key), `少了交易却没有提示 ${key}：${label}`));
      if (keepsAll) {
        const kept = groupByKey(lastFiles.flatMap((file) => file.items));
        assert.deepEqual(asked.filter((key) => kept.has(key)), [], `都包含却提示了：${label}`);
      }
      counts.lacking += lacking.length;
      counts.included += Array.from(now.keys()).filter((key) => booked.has(key) && !asked.includes(key)).length;
      if (result.code) {
        // 返回重选：余额保持原样；确认覆盖：只按这次的账单计算
        if (int(2)) continue;
        book.confirmAll(result);
        result = book.importBills(files.map((file) => file.entry), options);
      }
      assert.equal(result.code, '', label);
      Array.from(now.keys()).sort((left, right) => left.split('|')[2].localeCompare(right.split('|')[2])).forEach((key) => {
        const [account, currency, date] = key.split('|');
        const previous = date === D2 ? booked.get([account, currency, D1].join('|')) : null;
        booked.set(key, { items: now.get(key), balance: (previous ? previous.balance : 10000) + totalOf(now.get(key)) });
        assert.equal(book.dayOf(date, account, currency)[0], booked.get(key).balance, `${key}：${label}`);
      });
      lastFiles = files;
    }
  }
  assert.ok(counts.lacking > 60 && counts.included > 60, JSON.stringify(counts));
});

test('随机对照：已有余额用到的交易这次哪怕只少一笔，都不会当成已包含（只有 4 种内容，故意造出许多完全相同的行）', () => {
  let state = 20261229;
  const int = (size) => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * size);
  };
  const randomLines = (max) => Array.from({ length: 1 + int(max) }, () => `交易${int(4)}`);
  // lists：几份账单，每份为当天各行的内容；isDropped 决定哪些行在处理时去掉
  const inspect = (lists, sourceFiles, isDropped = () => false) => {
    const importFiles = lists.map((lines, index) => {
      const rows = [['内容'], ...lines.map((text) => [text])];
      return {
        name: `${index}.csv`, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex'), rowDigests: digestSourceRows({ rows })
      };
    });
    const used = [];
    const dropped = [];
    lists.forEach((lines, index) => lines.forEach((_text, row) => {
      const source = { sourceFile: importFiles[index], sourceRowNumber: row + 2 };
      if (isDropped()) dropped.push({ key: 'k', ...source, creditAmount: 1, debitAmount: 0 });
      else used.push({ creditAmount: 1, debitAmount: 0, meta: source });
    }));
    return createBalanceSourceCheck({
      importFiles,
      existingSeeds: sourceFiles ? [{ generationMethod: '通过发生额计算', sourceFiles }] : [],
      seedKeyOf: () => 'k',
      listDroppedRows: () => dropped
    })('k', used);
  };
  const countOf = (lines, text) => lines.filter((item) => item === text).length;

  let lacking = 0;
  let contained = 0;
  for (let round = 0; round < 3000; round += 1) {
    const before = Array.from({ length: 1 + int(3) }, () => randomLines(4));
    const now = Array.from({ length: 1 + int(3) }, () => (int(2) ? randomLines(6) : [...before[int(before.length)], ...randomLines(2)]));
    const { missing } = inspect(now, inspect(before).sourceFiles, () => int(5) === 0);
    if (before.flat().some((text) => countOf(now.flat(), text) < countOf(before.flat(), text))) {
      lacking += 1;
      assert.ok(missing.length, JSON.stringify({ before, now }));
    } else if (!missing.length) {
      contained += 1;
    }
  }
  assert.ok(lacking > 500 && contained > 500, `两种情形都要有足够多：${lacking}、${contained}`);
});

// 各来源要在这次的文件里各占一段、互不重叠：前一个占了后一个的位置时要退回去换一段
test('来源各占一段：先放的占了后一个的位置时换一段再试，不误报缺少', () => {
  const rowsOf = (texts) => [['内容'], ...texts.map((text) => [text])];
  const fileOf = (name, texts) => ({ name, sha256: createHash('sha256').update(`${name}${texts}`).digest('hex'), rowDigests: digestSourceRows({ rows: rowsOf(texts) }) });
  const entriesOf = (file, count) => Array.from({ length: count }, (_item, index) => ({ creditAmount: 1, debitAmount: 0, meta: { sourceFile: file, sourceRowNumber: index + 2 } }));
  const sourcesOf = (texts, name) => {
    const file = fileOf(name, texts);
    return createBalanceSourceCheck({ importFiles: [file], existingSeeds: [], seedKeyOf: () => 'k', listDroppedRows: () => [] })('k', entriesOf(file, texts.length)).sourceFiles[0];
  };
  const missingOf = (before, now) => {
    const file = fileOf('这次.csv', now);
    return createBalanceSourceCheck({
      importFiles: [file],
      existingSeeds: [{ generationMethod: '通过发生额计算', sourceFiles: before.map((texts, index) => sourcesOf(texts, `${index}.csv`)) }],
      seedKeyOf: () => 'k',
      listDroppedRows: () => []
    })('k', entriesOf(file, now.length)).missing.map((item) => item.name);
  };
  // 「Z K Y」只有一处；「X Y」有 X Y 与 Y…X（首尾相接）两处，先占了第二处时要换
  assert.deepEqual(missingOf([['X', 'Y'], ['Z', 'K', 'Y']], ['X', 'Y', 'Z', 'K', 'Y', 'W']), []);
  assert.deepEqual(missingOf([['Y', 'X'], ['X', 'Y']], ['X', 'Y', 'X', 'Y']), []);
  assert.deepEqual(missingOf([['X', 'Y'], ['Y', 'Z']], ['X', 'Y', 'Z']), ['1.csv'], '同一行不能给两个来源');
  // 有一份确实缺少时，其余的照样换位，不跟着误报
  assert.deepEqual(missingOf([['X', 'Y'], ['Y', 'Z'], ['W']], ['X', 'Y', 'Z', 'X', 'Y']), ['2.csv']);
  // 内容相同的来源很多、落点又交错时也放得下，与来源的先后无关
  const pairs = (count) => Array.from({ length: count }, () => ['X', 'Y']);
  for (const count of [8, 60]) {
    const now = ['X', 'Y', 'Z', ...pairs(count).flat()];
    assert.deepEqual(missingOf([...pairs(count), ['Y', 'Z']], now), [], `${count} 份在前`);
    assert.deepEqual(missingOf([['Y', 'Z'], ...pairs(count)], now), [], `${count} 份在后`);
    assert.deepEqual(missingOf([...pairs(count + 1), ['Y', 'Z']], now).length, 1, `多一份 ${count}`);
  }
  // 相同的来源多出一份时只缺这一份：不为它把各种排法试一遍，用完换位的次数，连累排在后面的
  const rest = Array.from({ length: 20 }, () => 'W');
  assert.deepEqual(missingOf([...pairs(9), ['W']], [...pairs(8).flat(), ...rest]), ['8.csv']);

  // 小规模穷举：能给每个来源各找到一段互不重叠的连续行（首尾相接）时必须认出，找不到时必须报缺
  const digests = new Map();
  const digestOf = (text) => {
    if (!digests.has(text)) digests.set(text, readRowDigest(digestSourceRows({ rows: rowsOf([text]) }), 2, [[1, 0]]));
    return digests.get(text);
  };
  const sumOf = (texts) => texts.reduce((sum, text) => BigInt.asUintN(64, sum + digestOf(text)), 0n);
  const canPlace = (sources, now, taken = new Set()) => {
    if (!sources.length) return true;
    const [source, ...rest] = sources;
    return now.some((_text, start) => {
      const spots = source.map((_item, offset) => (start + offset) % now.length);
      if (source.length > now.length || spots.some((spot) => taken.has(spot)) || sumOf(spots.map((spot) => now[spot])) !== sumOf(source)) return false;
      return canPlace(rest, now, new Set([...taken, ...spots]));
    });
  };
  let state = 7;
  const int = (size) => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * size);
  };
  const counts = { placed: 0, lacking: 0 };
  for (let round = 0; round < 4000; round += 1) {
    const texts = (max) => Array.from({ length: 1 + int(max) }, () => 'XYZ'[int(3)]);
    const before = Array.from({ length: 1 + int(3) }, () => texts(3));
    const now = int(2) ? before.slice().sort(() => int(2) - 0.5).flat().concat(texts(2)) : texts(8);
    const placed = canPlace(before, now);
    counts[placed ? 'placed' : 'lacking'] += 1;
    assert.equal(missingOf(before, now).length === 0, placed, JSON.stringify({ before, now }));
  }
  assert.ok(counts.placed > 500 && counts.lacking > 500, JSON.stringify(counts));
});

test('大量内容相同的行：换位重试有上限，不会卡住；放不下时按缺少处理', () => {
  const rows = [['内容'], ...Array.from({ length: 4000 }, () => ['手续费'])];
  const rowDigests = digestSourceRows({ rows });
  const file = { name: '这次.csv', sha256: 'a'.repeat(64), rowDigests };
  const entries = Array.from({ length: 4000 }, (_item, index) => ({ creditAmount: 0, debitAmount: 5, meta: { sourceFile: file, sourceRowNumber: index + 2 } }));
  const digest = readRowDigest(rowDigests, 2, [[0, 5]]);
  const sourceOf = (name, rowCount) => ({
    name, sha256: 'b'.repeat(32), rowCount, rowsDigest: BigInt.asUintN(64, digest * BigInt(rowCount)).toString(16).padStart(16, '0')
  });
  const missingOf = (rowCounts) => createBalanceSourceCheck({
    importFiles: [file],
    existingSeeds: [{ generationMethod: '通过发生额计算', sourceFiles: rowCounts.map((count, index) => sourceOf(`${index}`, count)) }],
    seedKeyOf: () => 'k',
    listDroppedRows: () => []
  })('k', entries).missing.length;
  const startedAt = process.hrtime.bigint();
  assert.equal(missingOf([1500, 1500, 1000]), 0);
  assert.equal(missingOf([1500, 1500, 1001]), 1);
  assert.equal(missingOf([999, 999, 999, 999, 999]), 1);
  assert.ok(Number(process.hrtime.bigint() - startedAt) / 1e6 < 5000);
});

// 被当成作废的那一笔所在的文件只剩另一个地区的行，随那个地区分走；这个地区核对来源时仍要知道它没有计入
test('「存在Pending账单」：按地区拆开后，被当成作废的那一笔所在的文件不在这个地区，导出所有批次时仍提示', (t) => {
  const book = createBook(t);
  const desk = createPendingDesk(book);
  book.seed(D0, 10000, { account: 'ACC2' });
  const early = desk.process([desk.bill('早.csv', [['X', 3000, '', 'pending'], ['Y', 10, '', 'paid', D1, 'ACC2']])]);
  assert.equal(book.importBills(early.entries).code, '');
  early.save();
  const late = desk.process([desk.bill('晚.csv', [['W', '', 500, 'paid']])]);
  assert.equal(book.importBills(late.entries).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
  const all = getStatementSessionEntries({ fileEntries: [...early.entries, ...late.entries] });
  const pieces = splitEntriesByLocation({ entries: all, locations: ['SG', 'GB'], locate: (merchantId) => (merchantId === 'ACC2' ? 'GB' : 'SG') });
  assert.deepEqual(pieces.map(({ location, entries }) => [location, collectSourceFiles(entries).map((file) => file.name)]), [['SG', ['晚.csv']], ['GB', ['早.csv']]]);
  const importSourceFiles = collectSourceFiles(all);
  const [singapore, britain] = pieces.map(({ entries }) => book.importBills(entries, { importSourceFiles }));
  assert.deepEqual(describeConflicts(singapore), [[D1, 13000, ['早.csv'], ['早.csv'], 9500, ['晚.csv']]]);
  assert.deepEqual(singapore.conflicts[0].uncountedFiles, UNCOUNTED_BY_PENDING('早.csv'));
  assert.equal(britain.code, '');
  assert.deepEqual(book.dayOf(), [13000, ['早.csv']], '没有确认，余额不变');
});

test('按地区拆开时补给别的地区的去掉的明细：同一行在一个地区只有一次，整份都去掉的文件也一样；不改会话里的条目', (t) => {
  const book = createBook(t);
  const other = { account: 'ACC2' };
  const drop = (entry, rowNumbers) => ({ ...entry, detailRows: dropSourceRows(entry.detailRows, new Set(rowNumbers), { uncounted: '存在Pending账单' }) });
  const entries = [
    drop(book.bill('全去掉.csv', [line('A', 1), line('B', 2, '', other)]), [2, 3]),
    drop(book.bill('只剩乙.csv', [line('C', 3), line('D', 4, '', other)]), [2]),
    drop(book.bill('两边都有.csv', [line('E', 5), line('F', 6, '', other), line('G', 7)]), [4]),
    drop(book.bill('只剩甲.csv', [line('H', 8), line('I', 9, '', other)]), [3])
  ];
  const before = entries.map((entry) => [entry.detailRows, entry.detailRows.droppedSourceRows, [...entry.detailRows.droppedSourceRows]]);
  const listed = (locate, locations = ['GB', 'SG']) => splitEntriesByLocation({ entries, locations, locate }).map((group) => [
    group.location, mergeMappedDetailRows(group.entries.map((entry) => entry.detailRows)).droppedSourceRows
      .map((item) => `${item.sourceFile.name}#${item.sourceRowNumber}`).sort()
  ]);
  const all = ['两边都有.csv#4', '全去掉.csv#2', '全去掉.csv#3', '只剩乙.csv#2', '只剩甲.csv#3'].sort();
  assert.deepEqual(listed((merchantId) => (merchantId === 'ACC2' ? 'SG' : 'GB')), [['GB', all], ['SG', all]]);
  assert.deepEqual(listed((merchantId) => (merchantId === 'ACC2' ? 'GB' : 'SG')), [['GB', all], ['SG', all]]);
  assert.deepEqual(entries.map((entry, index) => [entry.detailRows === before[index][0], entry.detailRows.droppedSourceRows === before[index][1],
    entry.detailRows.droppedSourceRows]), before.map(([, , items]) => [true, true, items]));
});

// 没有勾选「原始账单为CP932 编码」：不同的文字都读成同样的替换字符
test('有读不出的文字的 csv：按原始字节比，流水号不同的两笔不当成同一笔；后一份包含前一份的照旧不提示', (t) => {
  const header = ['Date', 'Account', 'Ccy', 'In', 'Out', 'Balance', 'Ref'];
  const mappingByField = { BillDate: 'Date', MerchantId: 'Account', Currency: 'Ccy', 'Credit Amount': 'In', 'Debit Amount': 'Out', Balance: 'Balance' };
  for (const textEncoding of ['utf-8', 'cp932']) {
    const book = createBook(t);
    const bill = (name, lines) => {
      const { filePath } = book.bill(name, lines, { header, mappingByField });
      fs.writeFileSync(filePath, encodeCp932(fs.readFileSync(filePath, 'utf8')));
      return { filePath, detailRows: buildMappedRows({
        inputFilePath: filePath, trackSourceFile: true, orderedTargetFields: TARGET_FIELDS, mappingByField, readOptions: { textEncoding }
      }) };
    };
    assert.equal(book.importBills([bill('早.csv', [line('Rあ', 3000)])]).code, '');
    const late = book.importBills([bill('晚.csv', [line('Rい', 3000), EXPENSE])]);
    assert.deepEqual(describeConflicts(late), [[D1, 13000, ['早.csv'], ['早.csv'], 12500, ['晚.csv']]], textEncoding);
    assert.equal(book.importBills([bill('全天.csv', [line('Rあ', 3000), line('Rい', 3000), EXPENSE])]).code, '', `${textEncoding}：包含前一份`);
    assert.deepEqual(book.dayOf(), [15500, ['全天.csv']]);
  }
});

test('来源跟着明细走：复制、按地区拆开、多次合并之后，逐行仍指向原文件；不改原条目', (t) => {
  const book = createBook(t);
  const first = book.bill('上午.csv', [INCOME, line('B1', 10, '', { account: 'ACC2' })]);
  const second = book.bill('下午.csv', [EXPENSE]);
  const cloned = cloneRowsWithMetadata(first.detailRows);
  assert.deepEqual([cloned.sourceFiles[0] === first.detailRows.sourceFiles[0], cloned.sourceFiles === first.detailRows.sourceFiles], [true, false]);

  const pieces = splitEntriesByLocation({
    entries: [first, second], locations: ['GB', 'SG'], locate: (merchantId) => (merchantId === 'ACC2' ? 'SG' : 'GB')
  });
  assert.deepEqual(pieces.map(({ location, entries }) => {
    const merged = mergeMappedDetailRows(entries.map((entry) => entry.detailRows));
    return [location, merged.rowMetas.map((meta) => [meta.sourceFile.name, meta.sourceRowNumber]), merged.sourceFiles.map((file) => file.name)];
  }), [
    ['GB', [['上午.csv', 2], ['下午.csv', 2]], ['上午.csv', '下午.csv']],
    ['SG', [['上午.csv', 3]], ['上午.csv']]
  ]);

  const once = mergeMappedDetailRows([first.detailRows, dropSourceRows(second.detailRows, new Set([2]))]);
  const twice = mergeMappedDetailRows([once]);
  assert.deepEqual(twice.rowMetas.map((meta) => meta.sourceFile.name), ['上午.csv', '上午.csv']);
  assert.deepEqual(twice.droppedSourceRows.map((item) => [item.sourceFile.name, item.sourceRowNumber]), [['下午.csv', 2]]);
  assert.deepEqual(first.detailRows.rowMetas.map((meta) => meta.sourceFile), [undefined, undefined]);
  assert.deepEqual(collectSourceFiles([first, second, first, { detailRows: null }, null]).map((file) => file.name), ['上午.csv', '下午.csv']);
});
