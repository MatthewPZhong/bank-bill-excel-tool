'use strict';

// v3.2.26「单一日期文件过滤原始账单」的余额查询、提示与会话克隆

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  buildSingleDateLogLines,
  buildSingleDateNoticeLines,
  countSingleDateDroppedRows,
  createBalanceDayLookup
} = require('../../../src/main-process/statement-single-date-filter');
const { deriveBalanceRecords } = require('../../../src/main-process/statement-generation-business');
const {
  findPreviousBalanceSeed, getBalanceSeedFilePath, readBalanceSeedRecords, upsertBalanceSeedRecord, writeBalanceSeedRecords
} = require('../../../src/backend/balance-seed-store');
const { cloneRowsWithMetadata } = require('../../../src/main-process/statement-session');

function entryWith(filePath, droppedRows) {
  const detailRows = [['BillDate']];
  detailRows.singleDateFilter = { bankName: '测试银行', droppedRows };
  return { filePath, detailRows };
}

const ROW = {
  fileName: '账单-6222000012345678.xlsx', sourceRowNumber: 2, merchantId: '6222000012345678',
  currency: 'USD', billDate: '2026-12-01', creditAmount: '10', debitAmount: ''
};

test('余额查询：按银行、账户、币种、日期；自动结转的记录不算', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'single-date-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = { merchantId: 'A', currency: 'USD', endBalance: 1, templateName: '测试银行-上海' };
  writeBalanceSeedRecords(root, '测试银行', [
    { ...base, billDate: '2026-11-30', generationMethod: '人工补录' },
    { ...base, billDate: '2026-12-01', generationMethod: '通过发生额计算', carryForward: true }
  ]);
  const has = createBalanceDayLookup(root);
  const ask = (changes) => has({ bankName: '测试银行', merchantId: 'A', currency: 'USD', billDate: '2026-11-30', ...changes });
  assert.deepEqual([
    ask({}), ask({ billDate: '2026-12-01' }), ask({ currency: 'EUR' }), ask({ merchantId: 'B' }), ask({ bankName: '别的银行' })
  ], [true, false, false, false, false]);
});

test('弹窗写文件名、完整账户号与金额；日志不写文件名与金额，账户号只留末 4 位', () => {
  const entries = [entryWith('/in/账单-6222000012345678.xlsx', [ROW])];
  assert.deepEqual(buildSingleDateNoticeLines(entries), [
    '账单-6222000012345678.xlsx 第 2 行，账户：6222000012345678（USD），日期：2026-12-01，收入 10'
  ]);
  assert.deepEqual(buildSingleDateLogLines(entries), ['第 1 个文件 第 2 行，账户号：****5678（USD），日期：2026-12-01']);
  // 每行写明这个文件用的模板编号；指定模板导入的条目用传入的
  const matched = [{ ...entries[0], matchedTemplateId: 5 }, { ...entries[0], matchedTemplateId: 6 }];
  assert.deepEqual(buildSingleDateLogLines(matched, { fileLabel: '明细文件', templateId: 9 }).map((line) => line.split(' 第 2 行')[0]),
    ['第 1 个明细文件（模板编号 5）', '第 2 个明细文件（模板编号 6）']);
  assert.match(buildSingleDateLogLines(entries, { templateId: 9 })[0], /^第 1 个文件（模板编号 9） 第 2 行/);
});

test('行数按源行计；弹窗超过 30 条、日志超过 200 条时另给完整行号', () => {
  const rows = Array.from({ length: 201 }, (_item, index) => ({ ...ROW, sourceRowNumber: index + 2 }));
  const entries = [entryWith('/in/a.xlsx', rows.concat({ ...ROW, sourceRowNumber: 2, merchantId: 'B' }))];
  assert.equal(countSingleDateDroppedRows(entries), 201);
  const lines = buildSingleDateNoticeLines(entries);
  assert.equal(lines.length, 32);
  assert.match(lines[30], /共 202 条/);
  assert.match(lines[31], /第 2-202 行（共 201 行）/);
  const exact = [entryWith('/in/a.xlsx', rows.slice(0, 30))];
  assert.equal(buildSingleDateNoticeLines(exact).length, 30);
  assert.equal(buildSingleDateLogLines(entries).length, 202);
  assert.match(buildSingleDateLogLines(entries)[201], /^第 1 个文件：/);
  // 很多文件时每个文件一行，都带模板编号，不会因一行太长被截断
  const many = Array.from({ length: 1100 }, (_item, index) => ({ ...entryWith(`/in/${index}.xlsx`, [ROW]), matchedTemplateId: 5 }));
  const manyLines = buildSingleDateLogLines(many, { fileLabel: '明细文件' });
  assert.ok(manyLines.every((line) => line.length < 1000));
  assert.ok(manyLines.includes('第 1100 个明细文件（模板编号 5）：第 2 行（共 1 行）'));
});

test('会话克隆保留标记与去掉的明细，互不影响', () => {
  const { detailRows } = entryWith('/in/a.xlsx', [{ ...ROW }]);
  const cloned = cloneRowsWithMetadata(detailRows);
  assert.deepEqual(cloned.singleDateFilter, detailRows.singleDateFilter);
  cloned.singleDateFilter.droppedRows[0].merchantId = 'X';
  assert.equal(detailRows.singleDateFilter.droppedRows[0].merchantId, ROW.merchantId);
});

test('余额文件里账户号写成 JSON 数字：按原文读，不认到另一个账户；写回也不改原文', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'single-date-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = getBalanceSeedFilePath(root, '测试银行');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '[{"merchantId":9007199254740993,"currency":"USD","billDate":"2026-12-01","endBalance":1},'
    + '{"merchantId":123456,"currency":"USD","billDate":"2026-12-01","endBalance":1}]');
  const has = createBalanceDayLookup(root);
  const ask = (merchantId) => has({ bankName: '测试银行', merchantId, currency: 'USD', billDate: '2026-12-01' });
  assert.deepEqual([ask('9007199254740992'), ask('9007199254740993'), ask('123456')], [false, true, true]);
  const previous = (merchantId) => findPreviousBalanceSeed(root, { bankName: '测试银行', merchantId, currency: 'USD', beforeBillDate: '2026-12-02' });
  assert.deepEqual([previous('9007199254740992'), previous('9007199254740993').endBalance], [null, 1]);
  upsertBalanceSeedRecord(root, { templateName: '测试银行-上海', merchantId: 'B', currency: 'USD', billDate: '2026-12-01', endBalance: 5 });
  assert.deepEqual(readBalanceSeedRecords(root, '测试银行').map((record) => record.merchantId).sort(), ['123456', '9007199254740993', 'B']);
  assert.equal(createBalanceDayLookup(root)({ bankName: '测试银行', merchantId: '9007199254740992', currency: 'USD', billDate: '2026-12-01' }), false);
});

test('行号不连续时完整清单分段：日志每段不超过 1000 字，弹窗最多 10 段；行号不缺不重', () => {
  const rows = Array.from({ length: 1500 }, (_item, index) => ({ ...ROW, sourceRowNumber: index * 2 + 2 }));
  const entries = [entryWith('/in/a.xlsx', rows)];
  const ranges = buildSingleDateLogLines(entries, { fileLabel: '明细文件' }).slice(201);
  assert.ok(ranges.length > 1 && ranges.every((line) => line.length <= 1000 && line.startsWith('第 1 个明细文件：第 ')), String(ranges.length));
  const listed = ranges.flatMap((line) => line.match(/：第 ([\d、-]+) 行/)[1].split('、')).map(Number);
  assert.deepEqual(listed, rows.map((row) => row.sourceRowNumber));
  const notice = buildSingleDateNoticeLines(entries);
  assert.equal(notice.length, 30 + 1 + 10 + 1);
  assert.match(notice.at(-1), /其余见活动日志/);
});

// 文件有 1201、1202、1203，只有 1202 做过：1202 的明细去掉后，1203 从余额管理里 1202 的余额接着算
const MIDDLE_ROWS = [['2026-12-01', 'A', 'USD', '10', '', '1010'], ['2026-12-03', 'A', 'USD', '20', '', '1080']];

function derive(mode, seeds, filteredDays, balanceAdjustments = [], rows = MIDDLE_ROWS) {
  const result = deriveBalanceRecords({
    detailRows: [['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance'], ...rows],
    templateName: '测试银行-上海',
    balanceTemplateFields: ['账单日期', '期末余额'],
    mode,
    filteredDays,
    balanceAdjustments,
    resolvePreviousBalanceSeed: ({ targetBillDate, generationMethod }) => seeds
      .filter((seed) => seed.billDate < targetBillDate && (!generationMethod || [].concat(generationMethod).includes(seed.generationMethod)))
      .sort((left, right) => left.billDate.localeCompare(right.billDate))
      .pop() || null
  });
  return result.seedRecords.map((record) => [record.billDate, record.endBalance]);
}

test('中间一天已做过：后一天从余额管理的余额接着算，不从更早的一天接着算', () => {
  const day = [{ merchantId: 'A', currency: 'USD', billDate: '2026-12-02' }];
  const seed = (billDate, endBalance, generationMethod) => ({ merchantId: 'A', currency: 'USD', billDate, endBalance, generationMethod });
  const expected = [['2026-12-01', 1010], ['2026-12-03', 1080]];
  for (const mode of ['calculated', 'statement']) {
    for (const method of ['通过发生额计算', '账单里的余额', '人工录入']) {
      const seeds = [seed('2026-11-30', 1000, '人工录入'), seed('2026-12-02', 1060, method)];
      assert.deepEqual(derive(mode, seeds, day), expected, `${mode} ${method}`);
    }
  }
  // 余额附加值 +10 从 1202 起：工具生成的 1060 已含它，不再加一次；人工录入的 1050 是原值，要加上
  const adjustments = [{ merchantId: 'A', currency: 'USD', effectiveDate: '2026-12-02', adjustmentValue: 10 }];
  const first = seed('2026-11-30', 1000, '人工录入');
  assert.deepEqual(derive('calculated', [first, seed('2026-12-02', 1060, '通过发生额计算')], day, adjustments), expected);
  assert.deepEqual(derive('calculated', [first, seed('2026-12-02', 1050, '人工录入')], day, adjustments), expected);
  const seeds = [seed('2026-11-30', 1000, '人工录入'), seed('2026-12-02', 1060, '通过发生额计算')];
  assert.throws(() => derive('calculated', seeds, null), { code: 'BALANCE_GAP_CONFIRM_REQUIRED' }, '没有去掉明细时与原来一样：报断档');
  assert.throws(() => derive('calculated', seeds, [{ ...day[0], merchantId: 'B' }]), { code: 'BALANCE_GAP_CONFIRM_REQUIRED' }, '别的账户去掉的不算');
  assert.throws(() => derive('calculated', seeds.slice(0, 1), day), { code: 'BALANCE_GAP_CONFIRM_REQUIRED' }, '那天的余额已被删掉：报断档');
});

test('开头的日期被去掉：工具生成的余额已含附加值，不再加一次；没有去掉明细时口径不变（backlog B32）', () => {
  const seed = (endBalance, generationMethod) => ({ merchantId: 'A', currency: 'USD', billDate: '2026-12-01', endBalance, generationMethod });
  const rows = [['2026-12-02', 'A', 'USD', '20', '', '1070']];
  const adjustments = [{ merchantId: 'A', currency: 'USD', effectiveDate: '2026-12-01', adjustmentValue: 10 }];
  const dropped = [{ merchantId: 'A', currency: 'USD', billDate: '2026-12-01' }];
  const balanceOf = (method, endBalance, days) => derive('calculated', [seed(endBalance, method)], days, adjustments, rows)[0][1];
  assert.equal(balanceOf('通过发生额计算', 1060, dropped), 1080);
  assert.equal(balanceOf('账单里的余额', 1060, dropped), 1080);
  assert.equal(balanceOf('人工录入', 1050, dropped), 1080, '人工录入是原值，要加上附加值');
  assert.equal(balanceOf('通过发生额计算', 1060, []), 1090, '没有去掉明细：不改原口径');
  assert.equal(balanceOf('通过发生额计算', 1060, [{ ...dropped[0], merchantId: 'B' }]), 1090, '去掉的是别的账户：不改原口径');
});

test('余额文件里带小数点、指数的数字账户号：读成数值会丢位数的按原文，不认到另一个账户；丢不了的照旧', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'single-date-literal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = getBalanceSeedFilePath(root, '测试银行');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const line = (literal) => `{"merchantId":${literal},"currency":"USD","billDate":"2026-12-01","endBalance":1,"generationMethod":"人工录入"}`;
  fs.writeFileSync(filePath, `[${['9007199254740993.0', '9.007199254740995e15', '123.0', '5e2'].map(line).join(',')}]`);
  assert.deepEqual(readBalanceSeedRecords(root, '测试银行').map((record) => record.merchantId).sort(),
    ['123', '500', '9.007199254740995e15', '9007199254740993.0'].sort());
  const ask = (merchantId) => createBalanceDayLookup(root)({ bankName: '测试银行', merchantId, currency: 'USD', billDate: '2026-12-01' });
  assert.deepEqual([ask('9007199254740992'), ask('9007199254740996'), ask('123'), ask('500')], [false, false, true, true]);
});

test('中间去掉的那天之后还有缺口：从那天续算并提示断档，不用更晚的另一条计算余额；银行原值仍可用', () => {
  const seed = (billDate, endBalance, generationMethod) => ({ merchantId: 'A', currency: 'USD', billDate, endBalance, generationMethod });
  const rows = [['2026-12-01', 'A', 'USD', '10', '', '1010'], ['2026-12-05', 'A', 'USD', '20', '', '1080']];
  const days = [{ merchantId: 'A', currency: 'USD', billDate: '2026-12-02' }];
  const base = [seed('2026-11-30', 1000, '人工录入'), seed('2026-12-02', 1060, '通过发生额计算')];
  const gapOf = (seeds) => {
    try {
      return derive('calculated', seeds, days, [], rows);
    } catch (error) {
      return error.context.gaps.map((gap) => [gap.anchorDate, gap.missingFrom, gap.missingTo]);
    }
  };
  const expectedGap = [['2026-12-02', '2026-12-03', '2026-12-04']];
  assert.deepEqual(gapOf(base), expectedGap);
  assert.deepEqual(gapOf([...base, seed('2026-12-04', 800, '通过发生额计算')]), expectedGap);
  assert.deepEqual(gapOf([...base, seed('2026-12-04', 1100, '人工录入')]), [['2026-12-01', 1010], ['2026-12-05', 1120]]);
  assert.deepEqual(derive('statement', [...base, seed('2026-12-04', 800, '通过发生额计算')], days, [], rows), [['2026-12-01', 1010], ['2026-12-05', 1080]]);
});

test('账单里的余额：中间去掉的那天之后还有缺口，补录了银行原值就从它接着核对', () => {
  const seed = (billDate, endBalance, generationMethod) => ({ merchantId: 'A', currency: 'USD', billDate, endBalance, generationMethod });
  const rows = [['2026-12-01', 'A', 'USD', '10', '', '1010'], ['2026-12-05', 'A', 'USD', '4', '', '1104'], ['2026-12-05', 'A', 'USD', '6', '', '1110']];
  const days = [{ merchantId: 'A', currency: 'USD', billDate: '2026-12-02' }];
  const base = [seed('2026-11-30', 1000, '人工录入'), seed('2026-12-02', 1060, '账单里的余额')];
  assert.throws(() => derive('statement', base, days, [], rows), { code: 'BALANCE_SEED_REQUIRED' });
  assert.throws(() => derive('statement', [...base, seed('2026-12-04', 1100, '通过发生额计算')], days, [], rows), { code: 'BALANCE_SEED_REQUIRED' });
  assert.deepEqual(derive('statement', [...base, seed('2026-12-04', 1100, '人工录入')], days, [], rows), [['2026-12-01', 1010], ['2026-12-05', 1110]]);
});

test('附加值按现在的设置推算那天的余额含多少（spec D6）：事后改过附加值会差一个附加值，与没有去掉明细时一样', () => {
  const seed = { merchantId: 'A', currency: 'USD', billDate: '2026-12-01', endBalance: 110, generationMethod: '通过发生额计算' };
  const adjustment = (effectiveDate) => [{ merchantId: 'A', currency: 'USD', effectiveDate, adjustmentValue: 10 }];
  const day = [{ merchantId: 'A', currency: 'USD', billDate: '2026-12-01' }];
  const run = (days, adjustments) => derive('calculated', [seed], days, adjustments, [['2026-12-02', 'A', 'USD', '20', '', '']])[0][1];
  assert.equal(run(day, adjustment('2026-12-01')), 130, '附加值没改过：算对');
  assert.equal(run(null, adjustment('2026-12-01')), 140, '没有去掉明细时多加一次（B32，未改）');
  assert.deepEqual([run(day, adjustment('2026-12-02')), run(null, adjustment('2026-12-02'))], [140, 140], '附加值事后改到 1202');
  assert.deepEqual([run(day, []), run(null, [])], [130, 130], '附加值事后删掉（应为 120）');
});
