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

const { buildMappedRows, FileValidationError } = require('../../../src/backend/file-service');
const { dropDuplicateSourceRows, dropSourceRows, scanDuplicateSourceRows } = require('../../../src/backend/file-service/duplicate-source-rows');
const { digestSourceRows } = require('../../../src/backend/file-service/source-row-digests');
const {
  findPreviousBalanceSeed, readBalanceSeedRecords, upsertBalanceSeedRecord, writeBalanceSeedRecords
} = require('../../../src/backend/balance-seed-store');
const { createBalanceSourceCheck } = require('../../../src/main-process/statement-balance-sources');
const { deriveBalanceRecords } = require('../../../src/main-process/statement-generation-business');
const { splitEntriesByLocation } = require('../../../src/main-process/statement-location-split');
const { cloneRowsWithMetadata, collectSourceFiles, mergeMappedDetailRows } = require('../../../src/main-process/statement-session');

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

function createBook(t, { mode = 'calculated' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'statement-balance-sources-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storageRoot = path.join(root, 'storage');
  const acknowledged = new Set();
  let fileCount = 0;

  // 写一份账单并按模板映射，返回导入条目；numbers 为序号列（缺省从 1 起）
  function bill(name, lines, { numbers = null, ...options } = {}) {
    fileCount += 1;
    const directory = path.join(root, String(fileCount));
    fs.mkdirSync(directory);
    const filePath = path.join(directory, name);
    const rows = lines.map((cells, index) => [numbers ? numbers[index] : index + 1, ...cells]);
    fs.writeFileSync(filePath, `${[SOURCE_HEADER, ...rows].map((cells) => cells.join(',')).join('\r\n')}\r\n`);
    return {
      filePath,
      detailRows: buildMappedRows({
        inputFilePath: filePath, trackSourceFile: true, orderedTargetFields: TARGET_FIELDS, mappingByField: MAPPING, ...options
      })
    };
  }

  function seed(billDate, endBalance, { generationMethod = '人工录入', account = ACCOUNT, ...extra } = {}) {
    const records = readBalanceSeedRecords(storageRoot, BANK)
      .filter((record) => record.merchantId !== account || record.billDate !== billDate);
    writeBalanceSeedRecords(storageRoot, BANK, [
      ...records, { merchantId: account, currency: 'USD', billDate, endBalance, templateName: TEMPLATE, generationMethod, ...extra }
    ]);
  }

  // 一次导入：不需要确认时把余额写进余额记录，与主进程 storeGeneratedBalanceSeeds 相同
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

  const records = () => readBalanceSeedRecords(storageRoot, BANK);
  const recordOn = (billDate, account = ACCOUNT) => records().find((record) => record.billDate === billDate && record.merchantId === account);
  // 某天的余额与来源文件名（没有来源时为 null）
  const dayOf = (billDate = D1, account = ACCOUNT) => {
    const record = recordOn(billDate, account);
    return record ? [record.endBalance, record.sourceFiles ? record.sourceFiles.map((file) => file.name) : null] : null;
  };
  // 11-29 与 11-30 都是 10,000：账单里夹带 11-30 的零金额行时也算得出来
  seed('2026-11-29', 10000);
  seed(D0, 10000);
  return { acknowledged, bill, confirmAll, dayOf, importBills, recordOn, records, seed, storageRoot };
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

test('确认只对当时的已有余额与这次的账单有效：上一日余额改了不重复询问，已有余额或这次的账单换了要重新确认', (t) => {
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
  const again = book.importBills([second]);
  assert.equal(again.code, '', '已有余额与这次的账单都和确认过的那次相同');
  assert.equal(book.importBills([third]).code, 'BALANCE_SOURCE_CONFIRM_REQUIRED');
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

  // 按分比较；确认过的只对这个金额有效
  const cents = createBook(t);
  cents.seed(D1, 13000.004, { generationMethod: '账单里的余额' });
  assert.equal(cents.importBills([cents.bill('上午.csv', [INCOME])]).code, '');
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

test('这次的账单没有来源信息时（导入时模板还不出余额）按来源不明处理：金额不同才提示，写入的记录不带来源', (t) => {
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
    lists.forEach((lines, index) => lines.forEach((_text, row) => (
      (isDropped() ? dropped : used).push({ key: 'k', sourceFile: importFiles[index], sourceRowNumber: row + 2 })
    )));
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

test('来源跟着明细走：复制、按地区拆开、多次合并之后，逐行仍指向原文件；不改原条目', (t) => {
  const book = createBook(t);
  const first = book.bill('上午.csv', [INCOME, line('B1', 10, '', { account: 'ACC2' })]);
  const second = book.bill('下午.csv', [EXPENSE]);
  const cloned = cloneRowsWithMetadata(first.detailRows);
  assert.deepEqual([cloned.sourceFiles[0] === first.detailRows.sourceFiles[0], cloned.sourceFiles === first.detailRows.sourceFiles], [true, false]);

  const pieces = splitEntriesByLocation({
    entries: [first, second], locations: ['GB', 'HK'], locate: (merchantId) => (merchantId === 'ACC2' ? 'HK' : 'GB')
  });
  assert.deepEqual(pieces.map(({ location, entries }) => {
    const merged = mergeMappedDetailRows(entries.map((entry) => entry.detailRows));
    return [location, merged.rowMetas.map((meta) => [meta.sourceFile.name, meta.sourceRowNumber]), merged.sourceFiles.map((file) => file.name)];
  }), [
    ['GB', [['上午.csv', 2], ['下午.csv', 2]], ['上午.csv', '下午.csv']],
    ['HK', [['上午.csv', 3]], ['上午.csv']]
  ]);

  const once = mergeMappedDetailRows([first.detailRows, dropSourceRows(second.detailRows, new Set([2]))]);
  const twice = mergeMappedDetailRows([once]);
  assert.deepEqual(twice.rowMetas.map((meta) => meta.sourceFile.name), ['上午.csv', '上午.csv']);
  assert.deepEqual(twice.droppedSourceRows.map((item) => [item.sourceFile.name, item.sourceRowNumber]), [['下午.csv', 2]]);
  assert.deepEqual(first.detailRows.rowMetas.map((meta) => meta.sourceFile), [undefined, undefined]);
  assert.deepEqual(collectSourceFiles([first, second, first, { detailRows: null }, null]).map((file) => file.name), ['上午.csv', '下午.csv']);
});
