'use strict';

// v3.2.28「发生额存在负数」（spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md §3.2 D3–D5、§4.2）：
//   真实 buildMappedRows，同一份数据写成 xlsx（数值单元格）与 CSV（文本）各跑一遍。
//   勾选（amountMappingRules.negativeAmountConversion）后，取自 Credit / Debit 映射字段的负数发生额在另一侧为空或 0 时
//   转到对侧并去掉负号，户名 / 账号跟随转换后的方向；按正负号拆分、费用账单行不转换；两侧都有值、导出目标缺 Credit 或 Debit
//   时不转换。转换的行在 rowMetas 上带 negativeAmountConverted（活动日志按它计行数）。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { buildDetailExportRows, buildLogicValueToken, buildMappedRows } = require('../../../../src/backend/file-service');
const { buildLogicValueFeatureCandidate } = require('../../../../src/backend/file-service/logic-value');

const ENABLED = Object.freeze({ negativeAmountConversion: true });
const AMOUNT_AND_NAME = ['Credit Amount', 'Debit Amount', 'Payee Name', 'Drawee Name'];
const SPLIT_COLUMNS = ['Currency', 'Credit Amount', 'Debit Amount'];
const SPLIT_HEADER = ['日期', '币种', '交易金额', '手续费', '方向'];

function createTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'negative-amount-conversion-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 同一份数据写成 xlsx（数字保留为数值单元格）与 CSV（全是文本）
function writeSources(dir, rows) {
  const xlsxPath = path.join(dir, 'source.xlsx');
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  XLSX.writeFile(workbook, xlsxPath);
  const csvPath = path.join(dir, 'source.csv');
  const quote = (cell) => {
    const text = String(cell ?? '');
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  fs.writeFileSync(csvPath, rows.map((row) => row.map(quote).join(',')).join('\n'), 'utf8');
  return [['xlsx', xlsxPath], ['csv', csvPath]];
}

// 按列名取输出，flagged 为带转换标记的源行号（拆分出的每一行各占一项）
function summarize(mapped, columns) {
  const header = mapped[0];
  return {
    rows: mapped.slice(1).map((row) => columns.map((column) => row[header.indexOf(column)])),
    flagged: (mapped.rowMetas || []).filter((meta) => meta.negativeAmountConverted === true).map((meta) => meta.sourceRowNumber)
  };
}

function splitRow(seqNo, overrides = {}) {
  return {
    seqNo,
    rowStatus: 'completed',
    currencySourceField: '币种',
    creditSourceField: '',
    debitSourceField: '',
    amountSourceField: '',
    mergedGroupSeq: null,
    isFeeBill: false,
    ...overrides
  };
}

function billSplitMerge(overrides) {
  return {
    enabled: true,
    reuseModuleMapping: true,
    billSplitMappingByTargetField: {},
    billSplitRows: [],
    billSplitAmountRules: [],
    signedAmountSourceField: '',
    signedAmountTargetSeqNos: [],
    byFieldAmountTargetSeqNos: [],
    feeAmountFormula: null,
    ...overrides
  };
}

// 对两种格式、勾选与不勾选各跑一次
function runBoth(t, rows, buildParams, columns) {
  const results = {};
  for (const [format, filePath] of writeSources(createTempDir(t), rows)) {
    results[format] = {
      off: summarize(buildMappedRows({ inputFilePath: filePath, ...buildParams(false) }), columns),
      on: summarize(buildMappedRows({ inputFilePath: filePath, ...buildParams(true) }), columns)
    };
  }
  return results;
}

test('Credit / Debit 直接映射：各种负数写法转到对侧并去掉负号，户名跟随转换后的方向；两侧都有值、-0.00、尾随负号不转换', (t) => {
  const results = runBoth(t, [
    ['日期', '币种', '收入', '支出', '对方户名'],
    ['2026-11-01', 'USD', '', -100, 'A'],
    ['2026-11-01', 'USD', '-50.5', '', 'B'],
    ['2026-11-01', 'USD', '', '(1,234.56)', 'C'],
    ['2026-11-01', 'USD', '', '－20', 'D'],
    ['2026-11-01', 'USD', '', '−30', 'E'],
    ['2026-11-01', 'USD', '10', '', 'F'],
    ['2026-11-01', 'USD', 0, -7, 'G'],
    ['2026-11-01', 'USD', '', '-0.00', 'H'],
    ['2026-11-01', 'USD', '50', '-100', 'I'],
    ['2026-11-01', 'USD', '', '100-', 'J']
  ], (enabled) => ({
    orderedTargetFields: ['BillDate', 'Currency', ...AMOUNT_AND_NAME],
    mappingByField: {
      BillDate: '日期', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出',
      'Payee Name': '对方户名', 'Drawee Name': '对方户名'
    },
    amountMappingRules: { ...(enabled ? ENABLED : {}), nameSourceField: '对方户名' }
  }), AMOUNT_AND_NAME);
  // [Credit, Debit, Payee Name（支出方向）, Drawee Name（收入方向）]
  const converted = {
    rows: [
      ['100', '', '', 'A'],
      ['', '50.5', 'B', ''],
      ['1234.56', '', '', 'C'],
      ['20', '', '', 'D'],
      ['30', '', '', 'E'],
      ['10', '', '', 'F'],
      ['7', '0', '', 'G'],
      ['', '0.00', '', ''],
      ['50', '100', '', ''],
      ['', '100', 'J', '']
    ],
    flagged: [2, 3, 4, 5, 6, 8]
  };
  // 不勾选：与此前相同（直接映射去掉负号，退票被当成支出——这正是需要勾选的场景）
  const unchanged = {
    rows: [
      ['', '100', 'A', ''],
      ['50.5', '', '', 'B'],
      ['', '1234.56', 'C', ''],
      ['', '20', 'D', ''],
      ['', '30', 'E', ''],
      ['10', '', '', 'F'],
      ['0', '7', 'G', ''],
      ['', '0.00', '', ''],
      ['50', '100', '', ''],
      ['', '100', 'J', '']
    ],
    flagged: []
  };
  for (const format of ['xlsx', 'csv']) {
    assert.deepEqual(results[format].on, converted, format);
    assert.deepEqual(results[format].off, unchanged, format);
  }
});

test('按字段区分发生额：命中规则取到的负数转到对侧（数值单元格同样转换）', (t) => {
  const results = runBoth(t, [
    ['日期', '币种', '方向', '金额', '对方户名'],
    ['2026-11-01', 'USD', '支', '-100', 'A'],
    ['2026-11-01', 'USD', '收', '(50)', 'B'],
    ['2026-11-01', 'USD', '收', 30, 'C'],
    ['2026-11-01', 'USD', '支', -8, 'D']
  ], (enabled) => ({
    orderedTargetFields: ['BillDate', 'Currency', ...AMOUNT_AND_NAME],
    mappingByField: { BillDate: '日期', Currency: '币种', 'Payee Name': '对方户名', 'Drawee Name': '对方户名' },
    amountMappingRules: { ...(enabled ? ENABLED : {}), nameSourceField: '对方户名' },
    amountSplitByField: {
      enabled: true,
      rules: [
        { conditionField: '方向', conditionValue: '收', mappedField: '金额', targetField: 'Credit Amount' },
        { conditionField: '方向', conditionValue: '支', mappedField: '金额', targetField: 'Debit Amount' }
      ]
    }
  }), AMOUNT_AND_NAME);
  const converted = {
    rows: [['100', '', '', 'A'], ['', '50', 'B', ''], ['30', '', '', 'C'], ['8', '', '', 'D']],
    flagged: [2, 3, 5]
  };
  for (const format of ['xlsx', 'csv']) {
    assert.deepEqual(results[format].on, converted, format);
    assert.deepEqual(results[format].off.flagged, [], format);
    assert.deepEqual(results[format].off.rows.slice(0, 3), [['', '100', 'A', ''], ['50', '', '', 'B'], ['30', '', '', 'C']], format);
  }
  // 不勾选时数值单元格保留负号、文本去掉负号（现状，spec §7.2 第 2 条，本次不改）
  assert.deepEqual(results.xlsx.off.rows[3], ['', '-8', 'D', '']);
  assert.deepEqual(results.csv.off.rows[3], ['', '8', 'D', '']);
});

test('按正负号拆分的发生额与导出目标缺 Debit 列：勾选后结果不变、不带转换标记', (t) => {
  const signed = runBoth(t, [
    ['日期', '币种', '金额'],
    ['2026-11-01', 'USD', '-100'],
    ['2026-11-01', 'USD', '50'],
    ['2026-11-01', 'USD', -8]
  ], (enabled) => ({
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    amountMappingRules: { ...(enabled ? ENABLED : {}), signedAmountSourceField: '金额' }
  }), ['Credit Amount', 'Debit Amount']);
  const noDebitTarget = runBoth(t, [
    ['日期', '币种', '收入'],
    ['2026-11-01', 'USD', '-100']
  ], (enabled) => ({
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种', 'Credit Amount': '收入' },
    amountMappingRules: enabled ? ENABLED : {}
  }), ['Credit Amount']);
  for (const format of ['xlsx', 'csv']) {
    assert.deepEqual(signed[format].on, { rows: [['', '100'], ['50', ''], ['', '8']], flagged: [] }, format);
    assert.deepEqual(signed[format].on, signed[format].off, format);
    assert.deepEqual(noDebitTarget[format].on, { rows: [['100']], flagged: [] }, format);
    assert.deepEqual(noDebitTarget[format].on, noDebitTarget[format].off, format);
  }
});

test('拆分/合并账单的行级映射：各拆分行分别转换，费用账单行不转换；同一源行拆出的转换行各带标记', (t) => {
  const results = runBoth(t, [
    SPLIT_HEADER,
    ['2026-11-01', 'USD', '-100', '-2', ''],
    ['2026-11-01', 'USD', '100', 1, '']
  ], (enabled) => ({
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: SPLIT_HEADER,
    amountMappingRules: enabled ? ENABLED : {},
    billSplitMerge: billSplitMerge({
      billSplitRows: [
        splitRow(1, { creditSourceField: '交易金额' }),
        splitRow(2, { debitSourceField: '手续费' }),
        splitRow(3, { isFeeBill: true, debitSourceField: '手续费' })
      ]
    })
  }), SPLIT_COLUMNS);
  for (const format of ['xlsx', 'csv']) {
    assert.deepEqual(results[format].on, {
      rows: [['USD', '', '100'], ['USD', '2', ''], ['USD', '', '2'], ['USD', '100', ''], ['USD', '', '1'], ['USD', '', '1']],
      flagged: [2, 2]
    }, format);
    assert.deepEqual(results[format].off, {
      rows: [['USD', '100', ''], ['USD', '', '2'], ['USD', '', '2'], ['USD', '100', ''], ['USD', '', '1'], ['USD', '', '1']],
      flagged: []
    }, format);
  }
});

test('拆分/合并账单的按字段区分发生额与合并组：命中规则的负数转到对侧，合并组按转换后的金额求净额', (t) => {
  const rules = runBoth(t, [
    SPLIT_HEADER,
    ['2026-11-01', 'USD', '-100', '', '支'],
    ['2026-11-01', 'USD', '30', '', '收'],
    ['2026-11-01', 'USD', -6, '', '收']
  ], (enabled) => ({
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: SPLIT_HEADER,
    amountMappingRules: enabled ? ENABLED : {},
    billSplitMerge: billSplitMerge({
      billSplitRows: [splitRow(1)],
      billSplitAmountRules: [
        { targetField: 'Credit Amount', conditionField: '方向', conditionValue: '收', mappedField: '交易金额' },
        { targetField: 'Debit Amount', conditionField: '方向', conditionValue: '支', mappedField: '交易金额' }
      ]
    })
  }), SPLIT_COLUMNS);
  const merged = runBoth(t, [
    SPLIT_HEADER,
    ['2026-11-01', 'USD', '100', '-2', '']
  ], (enabled) => ({
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: SPLIT_HEADER,
    amountMappingRules: enabled ? ENABLED : {},
    billSplitMerge: billSplitMerge({
      billSplitRows: [
        splitRow(1, { creditSourceField: '交易金额', mergedGroupSeq: 1 }),
        splitRow(2, { debitSourceField: '手续费', mergedGroupSeq: 1 })
      ]
    })
  }), SPLIT_COLUMNS);
  for (const format of ['xlsx', 'csv']) {
    assert.deepEqual(rules[format].on, { rows: [['USD', '100', ''], ['USD', '30', ''], ['USD', '', '6']], flagged: [2, 4] }, format);
    assert.deepEqual(rules[format].off.rows.slice(0, 2), [['USD', '', '100'], ['USD', '30', '']], format);
    // 手续费 -2 转为收入 2：净额 100 + 2；不勾选时按支出 2 算，净额 100 − 2
    assert.deepEqual(merged[format].on, { rows: [['USD', '102', '']], flagged: [2] }, format);
    assert.deepEqual(merged[format].off, { rows: [['USD', '98', '']], flagged: [] }, format);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// 代码审查第 1 轮：数值精度、网页表格的单元格原文、另一侧的值无法确认、合并账单子行两侧都有值、带 DR 的写法
// ---------------------------------------------------------------------------------------------------------------------
const DIRECT = Object.freeze({
  orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
  mappingByField: { BillDate: '日期', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出' }
});

function buildBoth(filePath, params = DIRECT, columns = ['Credit Amount', 'Debit Amount']) {
  const build = (enabled) => {
    try {
      return summarize(buildMappedRows({
        inputFilePath: filePath,
        ...params,
        amountMappingRules: { ...(params.amountMappingRules || {}), ...(enabled ? ENABLED : {}) }
      }), columns);
    } catch (error) {
      return { error: error.code, message: error.message };
    }
  };
  return { off: build(false), on: build(true) };
}

function writeXlsx(dir, name, rows, patch = () => {}) {
  const filePath = path.join(dir, name);
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  patch(sheet);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  XLSX.writeFile(workbook, filePath);
  return filePath;
}

// 网页（HTML）格式、扩展名为 .xls 的账单：读取库按显示文本推断数值
function writeHtmlXls(dir, name, rows) {
  const filePath = path.join(dir, name);
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('\n');
  fs.writeFileSync(filePath, `<html><head><meta charset="utf-8"></head><body><table>\n${body}\n</table></body></html>`, 'utf8');
  return filePath;
}

test('数值单元格的负数按原值写成普通小数（-0.0000001 不变成 17）；带 DR 的文本不转换', (t) => {
  const dir = createTempDir(t);
  const filePath = writeXlsx(dir, 'numbers.xlsx', [
    ['日期', '币种', '收入', '支出'],
    ['2026-11-01', 'USD', null, -0.0000001],
    ['2026-11-01', 'USD', null, '-100 DR'],
    ['2026-11-01', 'USD', null, -1234.5]
  ]);
  const result = buildBoth(filePath);
  assert.deepEqual(result.on, { rows: [['0.0000001', ''], ['', '100'], ['1234.5', '']], flagged: [2, 4] });
  // 不勾选：与此前相同（直接映射把数值拼成文本再清洗，-1e-7 成了 17，见 backlog B254）
  assert.deepEqual(result.off, { rows: [['', '17'], ['', '100'], ['', '1234.5']], flagged: [] });
});

test('网页表格 .xls：读取库推断出的数值按单元格原文判定负数，与 CSV 同一口径；转换后的金额取原文', (t) => {
  const dir = createTempDir(t);
  const rows = [
    ['日期', '币种', '收入', '支出'],
    ['20261101', 'USD', '', '$-123'],
    ['20261101', 'USD', '', '-100'],
    ['20261101', 'USD', '', '(50)'],
    ['20261101', 'USD', '', '-1e3'],
    ['20261101', 'USD', '0', '-1,234.50'],
    ['20261101', 'USD', '$0.00', '($5)']
  ];
  const html = buildBoth(writeHtmlXls(dir, 'statement.xls', rows));
  const csvPath = path.join(dir, 'statement.csv');
  fs.writeFileSync(csvPath, rows.map((row) => row.map((cell) => (/[",]/.test(cell) ? `"${cell}"` : cell)).join(',')).join('\n'), 'utf8');
  const csv = buildBoth(csvPath);
  // $-123（币种写在负号前）、-1e3 不认：两种格式都不转换；其余转到对侧
  const decisions = (result) => result.rows.map(([credit]) => (credit && credit !== '0' ? 'credit' : 'debit'));
  assert.deepEqual(decisions(html.on), ['debit', 'credit', 'credit', 'debit', 'credit', 'credit']);
  assert.deepEqual(decisions(csv.on), decisions(html.on));
  assert.deepEqual(html.on.flagged, [3, 4, 6, 7]);
  assert.deepEqual(csv.on.flagged, [3, 4, 6, 7]);
  // 转换后的金额取单元格原文去掉负号的部分（与 CSV 相同的 1234.50）
  assert.deepEqual(html.on.rows[4], ['1234.50', '0']);
  assert.deepEqual(html.on.rows[4], csv.on.rows[4]);
  assert.deepEqual(html.on.rows[0], ['', '123']);
});

test('负数另一侧的值无法确认（CSV 的 #N/A、#DIV/0!，xlsx 的错误值单元格）：勾选时报错列出行号，不勾选时照旧', (t) => {
  const dir = createTempDir(t);
  const csvPath = path.join(dir, 'errors.csv');
  fs.writeFileSync(csvPath, ['日期,币种,收入,支出', '2026-11-01,USD,#N/A,-100', '2026-11-01,USD,10,',
    '2026-11-01,USD,-5,#DIV/0!', '2026-11-01,USD,,-'].join('\n'), 'utf8');
  const csv = buildBoth(csvPath);
  assert.equal(csv.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(csv.on.message, /第 2、4 行$/);
  assert.deepEqual(csv.off.rows, [['', '100'], ['10', ''], ['5', '0'], ['', '']]);

  const xlsxPath = writeXlsx(dir, 'errors.xlsx', [
    ['日期', '币种', '收入', '支出'],
    ['2026-11-01', 'USD', null, -100],
    ['2026-11-01', 'USD', null, -20]
  ], (sheet) => { sheet.C2 = { t: 'e', v: 0x2A, w: '#N/A' }; });
  const xlsx = buildBoth(xlsxPath);
  assert.equal(xlsx.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(xlsx.on.message, /第 2 行$/);
  assert.deepEqual(xlsx.off.rows, [['', '100'], ['', '20']]);
});

test('合并账单：负数子行两侧都有值时在求净额前报错列出行号（不抵成净额、不整组丢弃）', (t) => {
  const header = ['日期', '币种', '收入', '支出', '退款'];
  const dir = createTempDir(t);
  const csvPath = path.join(dir, 'merge.csv');
  fs.writeFileSync(csvPath, [header.join(','), '2026-11-01,USD,50,-100,-50', '2026-11-01,USD,10,,'].join('\n'), 'utf8');
  const params = {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: header,
    billSplitMerge: billSplitMerge({
      billSplitRows: [
        splitRow(1, { creditSourceField: '收入', debitSourceField: '支出', mergedGroupSeq: 1 }),
        splitRow(2, { debitSourceField: '退款', mergedGroupSeq: 1 })
      ]
    })
  };
  const result = buildBoth(csvPath, params, SPLIT_COLUMNS);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_MERGE_CONFLICT');
  assert.match(result.on.message, /第 2 行$/);
  // 不勾选：与此前相同（按去掉负号的金额求净额）
  assert.deepEqual(result.off.rows, [['USD', '', '100'], ['USD', '10', '']]);
});

// ---------------------------------------------------------------------------------------------------------------------
// 代码审查第 2 轮：金额写法（千分位分组、.50、100.），另一侧读成 0 或空白时的核对（公式、数组公式、逻辑取值的候补、="" 常量）
// ---------------------------------------------------------------------------------------------------------------------
test('金额写法：.50 与 100. 认作负数并写成下游能解析的金额（户名跟随方向、拆分行不被去掉）；千分位分组有歧义的不转换', (t) => {
  const dir = createTempDir(t);
  const csvPath = path.join(dir, 'syntax.csv');
  fs.writeFileSync(csvPath, ['日期,币种,收入,支出,对方户名', '2026-11-01,USD,,-.50,A', '2026-11-01,USD,,-100.,B',
    '2026-11-01,USD,,"-12,34",C', '2026-11-01,USD,,"-1,23,456.00",D'].join('\n'), 'utf8');
  const result = buildBoth(csvPath, {
    orderedTargetFields: ['BillDate', 'Currency', ...AMOUNT_AND_NAME],
    mappingByField: {
      BillDate: '日期', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出',
      'Payee Name': '对方户名', 'Drawee Name': '对方户名'
    },
    amountMappingRules: { nameSourceField: '对方户名' }
  }, AMOUNT_AND_NAME);
  // [Credit, Debit, Payee Name（支出方向）, Drawee Name（收入方向）]；-12,34 可能是 12.34，不转换（与不勾选时相同）
  assert.deepEqual(result.on, {
    rows: [['0.50', '', '', 'A'], ['100', '', '', 'B'], ['', '1234', 'C', ''], ['123456.00', '', '', 'D']],
    flagged: [2, 3, 5]
  });
  assert.deepEqual(result.off.rows[2], result.on.rows[2]);

  // 拆分行：-100. 转到对侧后金额是 100，不被当成 0 去掉
  const splitPath = path.join(dir, 'split.csv');
  fs.writeFileSync(splitPath, [SPLIT_HEADER.join(','), '2026-11-01,USD,-100.,,'].join('\n'), 'utf8');
  const split = buildBoth(splitPath, {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: SPLIT_HEADER,
    billSplitMerge: billSplitMerge({ billSplitRows: [splitRow(1, { creditSourceField: '交易金额' })] })
  }, SPLIT_COLUMNS);
  assert.deepEqual(split.on, { rows: [['USD', '', '100']], flagged: [2] });
});

// SpreadsheetML 2003（XML 表格，扩展名 .xls）：收入列各行的写法由 creditCells 给出，支出都是 -100
function writeSpreadsheetMl(dir, name, creditCells) {
  const cell = (type, value) => `<Cell><Data ss:Type="${type}">${value}</Data></Cell>`;
  const rows = creditCells.map((credit) => `<Row>${cell('String', '2026-11-01')}${cell('String', 'USD')}${credit}${cell('Number', '-100')}</Row>`);
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, [
    '<?xml version="1.0"?>',
    '<?mso-application progid="Excel.Sheet"?>',
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
    '<Worksheet ss:Name="Sheet1"><Table>',
    `<Row>${['日期', '币种', '收入', '支出'].map((header) => cell('String', header)).join('')}</Row>`,
    ...rows,
    '</Table></Worksheet></Workbook>'
  ].join('\n'), 'utf8');
  return filePath;
}

test('另一侧读成 0 或空白、其实是没有缓存结果的公式：报错；缓存了 0 的公式、普通 0 照常转换', (t) => {
  const dir = createTempDir(t);
  const uncached = '<Cell ss:Formula="=1-1"><Data ss:Type="Number"></Data></Cell>';
  const cachedZero = '<Cell ss:Formula="=1-1"><Data ss:Type="Number">0</Data></Cell>';
  const plainZero = '<Cell><Data ss:Type="Number">0</Data></Cell>';
  // 没有缓存结果的数值公式在 SpreadsheetML 2003 里读成 0
  const withUncached = buildBoth(writeSpreadsheetMl(dir, 'uncached.xls', [cachedZero, uncached, plainZero]));
  assert.equal(withUncached.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(withUncached.on.message, /第 3 行$/);
  assert.deepEqual(withUncached.off.rows, [['0', '100'], ['0', '100'], ['0', '100']]);
  assert.deepEqual(buildBoth(writeSpreadsheetMl(dir, 'cached.xls', [cachedZero, plainZero])).on,
    { rows: [['100', '0'], ['100', '0']], flagged: [2, 3] });

  // xlsx：没有缓存结果的公式读成空白；缓存了 0 的公式照常转换
  const xlsxPath = writeXlsx(dir, 'formula.xlsx', [
    ['日期', '币种', '收入', '支出'],
    ['2026-11-01', 'USD', null, -100],
    ['2026-11-01', 'USD', null, -100]
  ], (sheet) => {
    sheet.C2 = { t: 'n', f: '1-1', v: 0 };
    sheet.C3 = { t: 'n', f: '1-1' };
  });
  const xlsx = buildBoth(xlsxPath);
  assert.equal(xlsx.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(xlsx.on.message, /第 3 行$/);
});

test('另一侧在数组公式结果区域里、不是首格（没有缓存结果，读成空白）：报错', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '辅助', '收入', '支出'];
  const filePath = writeXlsx(dir, 'array.xlsx', [header, ['2026-11-01', 'USD', null, null, -100], ['2026-11-01', 'USD', null, null, -50]], (sheet) => {
    sheet.C2 = { t: 'n', f: 'ROW(A1:B1)*0', F: 'C2:D2' };
  });
  const result = buildBoth(filePath, {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出' }
  });
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(result.on.message, /第 2 行$/);
});

test('逻辑取值：另一侧看过的候补里有错误值、后面的候补取到 0 时报错；取到值的候补之后没用到的错误值不看', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '收入1', '收入2', '支出'];
  const params = {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种', 'Credit Amount': buildLogicValueToken(['收入1', '收入2']), 'Debit Amount': '支出' }
  };
  // 第 2 行：收入1 是 #N/A（读成空白、跳过）、收入2 是 0；第 3 行：收入1 是 0（取到值）、收入2 是 #N/A（没用到）
  const errorFirst = writeXlsx(dir, 'logic.xlsx', [header, ['2026-11-01', 'USD', null, 0, -100], ['2026-11-01', 'USD', 0, null, -100]], (sheet) => {
    sheet.C2 = { t: 'e', v: 0x2A, w: '#N/A' };
    sheet.D3 = { t: 'e', v: 0x2A, w: '#N/A' };
  });
  const result = buildBoth(errorFirst, params);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(result.on.message, /第 2 行$/);
  const usedFirst = writeXlsx(dir, 'logic-used.xlsx', [header, ['2026-11-01', 'USD', 0, null, -100]], (sheet) => {
    sheet.D2 = { t: 'e', v: 0x2A, w: '#N/A' };
  });
  assert.deepEqual(buildBoth(usedFirst, params).on, { rows: [['100', '0']], flagged: [2] });
});

test('分隔符文本里另一侧是已解包的 ="" 文本常量：可以确认，照常转换', (t) => {
  const dir = createTempDir(t);
  const csvPath = path.join(dir, 'constant.csv');
  fs.writeFileSync(csvPath, ['日期,币种,收入,支出', '2026-11-01,USD,="",-100', '2026-11-01,USD,="0.00",-50'].join('\n'), 'utf8');
  assert.deepEqual(buildBoth(csvPath).on, { rows: [['100', ''], ['50', '0.00']], flagged: [2, 3] });
});

// ---------------------------------------------------------------------------------------------------------------------
// 代码审查第 3 轮：拆分行的冲突在丢弃收支为 0 的子行之前记下；判定与导出取值不一致时报错；换过去的 0；完整的 0 写法；CSV 的 -$0.00
// ---------------------------------------------------------------------------------------------------------------------
test('拆分行：另一侧无法确认、负数写成 100. 的子行（解析不出数值，会被当成 0 丢弃）照样报错；合计行先排除', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '收入', '支出'];
  const csvPath = path.join(dir, 'split-unreadable.csv');
  fs.writeFileSync(csvPath, [header.join(','), '2026-11-01,USD,#N/A,-100.', '2026-11-01,USD,10,', '合计,USD,#N/A,-100'].join('\n'), 'utf8');
  const result = buildBoth(csvPath, {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: header,
    billSplitMerge: billSplitMerge({ billSplitRows: [splitRow(1, { creditSourceField: '收入', debitSourceField: '支出' })] })
  }, SPLIT_COLUMNS);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  // 第 4 行是合计行（带金额），按合计行跳过，不报
  assert.match(result.on.message, /第 2 行$/);
  // 不勾选：与此前相同（100. 解析不出数值，子行被丢弃）
  assert.deepEqual(result.off.rows, [['USD', '10', '']]);
});

test('网页表格 .xls：另一侧原文 0E+2 判为金额、读取库却读成 0——导出时只有一侧有值，报错而不是按原方向导出', (t) => {
  const dir = createTempDir(t);
  const rows = [['日期', '币种', '收入', '支出'], ['20261101', 'USD', '0E+2', '-100'], ['20261101', 'USD', '', '-50']];
  const html = buildBoth(writeHtmlXls(dir, 'scientific.xls', rows));
  assert.equal(html.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(html.on.message, /第 2 行$/);
  // 分隔符文本里两侧取值一致（02 与 100），照旧留给生成时按「同时有值」报错
  const csvPath = path.join(dir, 'scientific.csv');
  fs.writeFileSync(csvPath, rows.map((row) => row.join(',')).join('\n'), 'utf8');
  const csv = buildBoth(csvPath);
  assert.deepEqual(csv.on, { rows: [['02', '100'], ['50', '']], flagged: [3] });
});

test('另一侧是 0.、-$0.00：照常转换，明细导出时另一侧算 0（不报「同时有值」）；0..0 无法确认', (t) => {
  const dir = createTempDir(t);
  const csvPath = path.join(dir, 'zeros.csv');
  fs.writeFileSync(csvPath, ['日期,币种,收入,支出', '2026-11-01,USD,0.,-100', '2026-11-01,USD,-$0.00,-50', '2026-11-01,USD,+0,-20'].join('\n'), 'utf8');
  const mapped = buildMappedRows({ inputFilePath: csvPath, ...DIRECT, amountMappingRules: ENABLED });
  const detail = buildDetailExportRows(mapped);
  const header = detail[0];
  assert.deepEqual(detail.slice(1).map((row) => [row[header.indexOf('Credit Amount')], row[header.indexOf('Debit Amount')]]),
    [['100', '0'], ['50', '0.00'], ['20', '0']]);
  assert.deepEqual([detail.simultaneousRows.length, detail.skippedRows.length], [0, 0]);

  const damagedPath = path.join(dir, 'damaged.csv');
  fs.writeFileSync(damagedPath, ['日期,币种,收入,支出', '2026-11-01,USD,0..0,-100', '2026-11-01,USD,0.0.0,-50'].join('\n'), 'utf8');
  const damaged = buildBoth(damagedPath);
  assert.equal(damaged.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(damaged.on.message, /第 2、3 行/);
  assert.match(damaged.on.message, /对照银行原始账单核对/);
});

// ---------------------------------------------------------------------------------------------------------------------
// 代码审查第 4 轮：负数一侧跳过的候补、网页表格疑似公式格的原文、拆分行两侧都有值、合计行、网页表格的 -$0.00
// ---------------------------------------------------------------------------------------------------------------------
test('负数一侧用逻辑取值：取到负数之前看过的候补是没有缓存结果的公式时报错；真正空白的候补照常转换', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '收入', '支出1', '支出2'];
  const params = {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': buildLogicValueToken(['支出1', '支出2']) }
  };
  // 第 2 行：支出1 是 =90+10（没有缓存结果，读成空白、跳过），支出2 是 -100；第 3 行：支出1 真正空白
  const filePath = writeXlsx(dir, 'logic-negative.xlsx', [header, ['2026-11-01', 'USD', null, null, -100], ['2026-11-01', 'USD', null, null, -50]], (sheet) => {
    sheet.D2 = { t: 'n', f: '90+10' };
  });
  const result = buildBoth(filePath, params);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(result.on.message, /第 2 行$/);
  const blankFirst = writeXlsx(dir, 'logic-blank.xlsx', [header, ['2026-11-01', 'USD', null, null, -50]]);
  assert.deepEqual(buildBoth(blankFirst, params).on, { rows: [['50', '']], flagged: [2] });
  // 缓存了结果的公式取到 100：采用第一个候补，按支出 100，不转换
  const cachedFirst = writeXlsx(dir, 'logic-cached.xlsx', [header, ['2026-11-01', 'USD', null, null, -100]], (sheet) => {
    sheet.D2 = { t: 'n', f: '90+10', v: 100 };
  });
  assert.deepEqual(buildBoth(cachedFirst, params).on, { rows: [['', '100']], flagged: [] });
});

test('网页表格 .xls：被读取库标为疑似公式的格按原文判定（-$12,34、-100$ 不认，与 CSV 相同）；另一侧原文 -$0.00 照常转换', (t) => {
  const dir = createTempDir(t);
  const rows = [
    ['日期', '币种', '收入', '支出'],
    ['20261101', 'USD', '', '-$12,34'],
    ['20261101', 'USD', '', '-100$'],
    ['20261101', 'USD', '-$0.00', '-50'],
    ['20261101', 'USD', '', '-$1,234.50']
  ];
  const html = buildBoth(writeHtmlXls(dir, 'formula-like.xls', rows));
  const csvPath = path.join(dir, 'formula-like.csv');
  fs.writeFileSync(csvPath, rows.map((row) => row.map((cell) => (/[",]/.test(cell) ? `"${cell}"` : cell)).join(',')).join('\n'), 'utf8');
  const csv = buildBoth(csvPath);
  assert.equal(html.on.error, undefined, html.on.message);
  assert.deepEqual(html.on.flagged, [4, 5]);
  assert.deepEqual(csv.on.flagged, [4, 5]);
  // 收入一侧：-$12,34 与 -100$ 不转换（仍在支出一侧），-50 与 -$1,234.50 转成收入
  const credits = (result) => result.rows.map(([credit]) => normalizeAmount(credit));
  assert.deepEqual(credits(html.on), ['', '', '50', '1234.50']);
  assert.deepEqual(credits(csv.on), credits(html.on));
});

function normalizeAmount(value) {
  return value === 0 || value === '0' ? '' : String(value ?? '');
}

test('拆分行两侧都有值、都写成末尾带小数点（50. 与 -100.）：不被当成 0 静默丢弃，报错列出行号', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '收入', '支出'];
  const csvPath = path.join(dir, 'split-both.csv');
  fs.writeFileSync(csvPath, [header.join(','), '2026-11-01,USD,50.,-100.', '2026-11-01,USD,10,'].join('\n'), 'utf8');
  const result = buildBoth(csvPath, {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: header,
    billSplitMerge: billSplitMerge({ billSplitRows: [splitRow(1, { creditSourceField: '收入', debitSourceField: '支出' })] })
  }, SPLIT_COLUMNS);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_MERGE_CONFLICT');
  assert.match(result.on.message, /第 2 行$/);
  // 不勾选：与此前相同（子行被丢弃，见 backlog B255）
  assert.deepEqual(result.off.rows, [['USD', '10', '']]);
});

test('合计行：认出负数但没有转换（另一侧无法确认、负数写成 -50.）时按合计行跳过，不报错；主映射与拆分行相同', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '收入', '支出'];
  const csvPath = path.join(dir, 'summary.csv');
  fs.writeFileSync(csvPath, [header.join(','), '2026-11-01,USD,,-20', '合计,USD,#N/A,-50.'].join('\n'), 'utf8');
  const direct = buildBoth(csvPath, { ...DIRECT, expectedSourceHeaders: header });
  assert.deepEqual(direct.on, { rows: [['20', '']], flagged: [2] });
  const split = buildBoth(csvPath, {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: header,
    billSplitMerge: billSplitMerge({ billSplitRows: [splitRow(1, { creditSourceField: '收入', debitSourceField: '支出' })] })
  }, SPLIT_COLUMNS);
  assert.deepEqual(split.on, { rows: [['USD', '20', '']], flagged: [2] });
});

// ---------------------------------------------------------------------------------------------------------------------
// release/v3.2.28 审查第 1 轮：判断规则是否命中的条件格、拼接取值里读成 0 的公式、网页表格的特征值
// ---------------------------------------------------------------------------------------------------------------------
test('按字段区分发生额：另一侧规则的条件格是没有缓存结果的公式时报错；条件格真正空白照常转换；分隔符文本里 + / - 标志不误报', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '收入', '支出', '收入标志', '支出标志'];
  const params = {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    amountSplitByField: {
      enabled: true,
      rules: [
        { conditionField: '收入标志', conditionValue: '2', mappedField: '收入', targetField: 'Credit Amount' },
        { conditionField: '支出标志', conditionValue: 'Y', mappedField: '支出', targetField: 'Debit Amount' }
      ]
    }
  };
  // 收入标志 =1+1 没有缓存结果（读成空白，收入规则按未命中）：计算后为 2，收入 80 与支出两侧都有金额，不能把支出换过来
  const uncached = writeXlsx(dir, 'condition-uncached.xlsx', [header, ['2026-11-01', 'USD', 80, -100, null, 'Y']], (sheet) => {
    sheet.E2 = { t: 'n', f: '1+1' };
  });
  const result = buildBoth(uncached, params);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(result.on.message, /第 2 行$/);
  assert.deepEqual(result.off.rows, [['', '-100']], '不勾选时数值单元格保留负号（现状）');
  const blank = writeXlsx(dir, 'condition-blank.xlsx', [header, ['2026-11-01', 'USD', 80, -100, null, 'Y']]);
  assert.deepEqual(buildBoth(blank, params).on, { rows: [['100', '']], flagged: [2] });

  const csvPath = path.join(dir, 'signs.csv');
  fs.writeFileSync(csvPath, ['日期,币种,金额,借贷', '2026-11-01,USD,-100,-', '2026-11-01,USD,30,+'].join('\n'), 'utf8');
  const signs = buildBoth(csvPath, {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    amountSplitByField: {
      enabled: true,
      rules: [
        { conditionField: '借贷', conditionValue: '+', mappedField: '金额', targetField: 'Credit Amount' },
        { conditionField: '借贷', conditionValue: '-', mappedField: '金额', targetField: 'Debit Amount' }
      ]
    }
  });
  assert.deepEqual(signs.on, { rows: [['100', ''], ['30', '']], flagged: [2] });
});

test('拆分行的按字段区分发生额：另一侧规则的条件格是没有缓存结果的公式时同样报错', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '交易金额', '收入', '方向', '收入标志'];
  const params = {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: header,
    billSplitMerge: billSplitMerge({
      billSplitRows: [splitRow(1)],
      billSplitAmountRules: [
        { targetField: 'Credit Amount', conditionField: '收入标志', conditionValue: '2', mappedField: '收入' },
        { targetField: 'Debit Amount', conditionField: '方向', conditionValue: '支', mappedField: '交易金额' }
      ]
    })
  };
  const uncached = writeXlsx(dir, 'split-condition-uncached.xlsx', [header, ['2026-11-01', 'USD', -100, 80, '支', null]], (sheet) => {
    sheet.F2 = { t: 'n', f: '1+1' };
  });
  const result = buildBoth(uncached, params, SPLIT_COLUMNS);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(result.on.message, /第 2 行$/);
  const blank = writeXlsx(dir, 'split-condition-blank.xlsx', [header, ['2026-11-01', 'USD', -100, 80, '支', null]]);
  assert.deepEqual(buildBoth(blank, params, SPLIT_COLUMNS).on, { rows: [['USD', '100', '']], flagged: [2] });
});

test('拼接取值：参与拼接的格是没有缓存结果、第一遍读成 0 的公式时报错，不按 -12.0 换边', (t) => {
  const dir = createTempDir(t);
  const cell = (type, value) => `<Cell><Data ss:Type="${type}">${value}</Data></Cell>`;
  const write = (name, tail) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, [
      '<?xml version="1.0"?>',
      '<?mso-application progid="Excel.Sheet"?>',
      '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
      '<Worksheet ss:Name="Sheet1"><Table>',
      `<Row>${['日期', '币种', '收入', '支出整数', '支出小数'].map((header) => cell('String', header)).join('')}</Row>`,
      `<Row>${cell('String', '2026-11-01')}${cell('String', 'USD')}${cell('String', '')}${cell('String', '-12.')}${tail}</Row>`,
      '</Table></Worksheet></Workbook>'
    ].join('\n'), 'utf8');
    return filePath;
  };
  const params = {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': ['支出整数', '支出小数'] }
  };
  const uncached = buildBoth(write('concat-uncached.xls', '<Cell ss:Formula="=20+5"><Data ss:Type="Number"></Data></Cell>'), params);
  assert.equal(uncached.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(uncached.on.message, /第 2 行$/);
  // 缓存了结果 25：按 -12.25 转成收入
  const cached = buildBoth(write('concat-cached.xls', '<Cell ss:Formula="=20+5"><Data ss:Type="Number">25</Data></Cell>'), params);
  assert.deepEqual(cached.on.rows.map(([credit, debit]) => [normalizeAmount(credit), debit]), [['12.25', '']]);
});

test('网页表格 .xls：发生额映射用特征值时按单元格原文取特征值判定负数（-$12,34 不满足「长度 5」），与 CSV 相同', (t) => {
  const dir = createTempDir(t);
  const rows = [['日期', '币种', '收入', '支出'], ['20261101', 'USD', '', '-$12,34'], ['20261101', 'USD', '', '-1234']];
  const params = {
    ...DIRECT,
    mappingByField: { ...DIRECT.mappingByField, 'Debit Amount': '__FEATURE_FILTER__:f1' },
    featureFilters: { f1: { id: 'f1', name: '金额', sourceField: '支出', separator: '', length: 5 } }
  };
  const html = buildBoth(writeHtmlXls(dir, 'feature.xls', rows), params);
  const csvPath = path.join(dir, 'feature.csv');
  fs.writeFileSync(csvPath, rows.map((row) => row.map((cell) => (/[",]/.test(cell) ? `"${cell}"` : cell)).join(',')).join('\n'), 'utf8');
  const csv = buildBoth(csvPath, params);
  assert.equal(html.on.error, undefined, html.on.message);
  // 只有第 3 行（原文 -1234，长度 5）转成收入
  assert.deepEqual(html.on.flagged, [3]);
  assert.deepEqual(csv.on.flagged, [3]);
  assert.deepEqual(html.on.rows[1].map(normalizeAmount), ['1234', '']);
});

// ---------------------------------------------------------------------------------------------------------------------
// release/v3.2.28 审查第 2 轮：命中规则的条件格、公式原文、网页表格特征值换边后的另一侧、逻辑取值的特征值候补
// ---------------------------------------------------------------------------------------------------------------------
function writeSpreadsheetMlRows(dir, name, rows) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, [
    '<?xml version="1.0"?>',
    '<?mso-application progid="Excel.Sheet"?>',
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
    '<Worksheet ss:Name="Sheet1"><Table>',
    ...rows.map((row) => `<Row>${row.join('')}</Row>`),
    '</Table></Worksheet></Workbook>'
  ].join('\n'), 'utf8');
  return filePath;
}

test('按字段区分发生额：命中规则的条件格是没有缓存结果、第一遍读成 0 的公式时报错，不按读到的 0 命中规则后换边', (t) => {
  const dir = createTempDir(t);
  const text = (value) => `<Cell><Data ss:Type="String">${value}</Data></Cell>`;
  const flag = (cached) => `<Cell ss:Formula="=1+1"><Data ss:Type="Number">${cached}</Data></Cell>`;
  const rows = (cached) => [
    ['日期', '币种', '金额', '收入标志', '标志'].map(text),
    [text('2026-11-01'), text('USD'), '<Cell><Data ss:Type="Number">-100</Data></Cell>', text('N'), flag(cached)]
  ];
  const params = {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    amountSplitByField: {
      enabled: true,
      rules: [
        // 收入规则的条件格是普通文本（可以确认没命中），只有支出规则命中时用到的条件格无法确认
        { conditionField: '收入标志', conditionValue: 'C', mappedField: '金额', targetField: 'Credit Amount' },
        { conditionField: '标志', conditionValue: '0', mappedField: '金额', targetField: 'Debit Amount' }
      ]
    }
  };
  const uncached = buildBoth(writeSpreadsheetMlRows(dir, 'hit-uncached.xls', rows('')), params);
  assert.equal(uncached.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(uncached.on.message, /第 2 行$/);
  // 缓存了计算结果 2：两条规则都不命中，收支都为空
  const cached = buildBoth(writeSpreadsheetMlRows(dir, 'hit-cached.xls', rows('2')), params);
  assert.equal(cached.on.error, undefined, cached.on.message);
  assert.deepEqual(cached.on.flagged, []);
});

test('拆分行的按字段区分发生额：同方向排在首条命中规则之前的条件格是没有缓存结果的公式时报错', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '交易金额', '手续费', '方向', '手续费标志'];
  const params = {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    expectedSourceHeaders: header,
    billSplitMerge: billSplitMerge({
      billSplitRows: [splitRow(1)],
      billSplitAmountRules: [
        { targetField: 'Debit Amount', conditionField: '手续费标志', conditionValue: 'Y', mappedField: '手续费' },
        { targetField: 'Debit Amount', conditionField: '方向', conditionValue: '支', mappedField: '交易金额' }
      ]
    })
  };
  // 手续费标志 =IF(…) 没有缓存结果：计算后若为 Y，支出应取手续费 30，不能按交易金额 -100 换成收入
  const uncached = writeXlsx(dir, 'split-earlier-uncached.xlsx', [header, ['2026-11-01', 'USD', -100, 30, '支', null]], (sheet) => {
    sheet.F2 = { t: 's', f: 'IF(1=1,"Y","N")' };
  });
  const result = buildBoth(uncached, params, SPLIT_COLUMNS);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(result.on.message, /第 2 行$/);
  const blank = writeXlsx(dir, 'split-earlier-blank.xlsx', [header, ['2026-11-01', 'USD', -100, 30, '支', null]]);
  assert.deepEqual(buildBoth(blank, params, SPLIT_COLUMNS).on, { rows: [['USD', '100', '']], flagged: [2] });
});

test('分隔符文本：条件格与特征值源格是 Excel 会按公式计算的文本时报错；不是公式写法的文本照常换边', (t) => {
  const dir = createTempDir(t);
  const conditionCsv = path.join(dir, 'condition-formula.csv');
  fs.writeFileSync(conditionCsv, ['日期,币种,收入,支出,收入标志,支出标志', '2026-11-01,USD,80,-100,=1+1,Y'].join('\n'), 'utf8');
  const condition = buildBoth(conditionCsv, {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种' },
    amountSplitByField: {
      enabled: true,
      rules: [
        { conditionField: '收入标志', conditionValue: '2', mappedField: '收入', targetField: 'Credit Amount' },
        { conditionField: '支出标志', conditionValue: 'Y', mappedField: '支出', targetField: 'Debit Amount' }
      ]
    }
  });
  assert.equal(condition.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(condition.on.message, /第 2 行$/);

  const featureParams = {
    ...DIRECT,
    mappingByField: { ...DIRECT.mappingByField, 'Debit Amount': '__FEATURE_FILTER__:f1' },
    featureFilters: { f1: { id: 'f1', name: '金额', sourceField: '支出', separator: 'slash', length: 4 } }
  };
  const formulaCsv = path.join(dir, 'feature-formula.csv');
  fs.writeFileSync(formulaCsv, ['日期,币种,收入,支出', '20261101,USD,,=50/-100'].join('\n'), 'utf8');
  const formula = buildBoth(formulaCsv, featureParams);
  assert.equal(formula.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(formula.on.message, /第 2 行$/);
  const plainCsv = path.join(dir, 'feature-plain.csv');
  fs.writeFileSync(plainCsv, ['日期,币种,收入,支出', '20261101,USD,,REF/-100'].join('\n'), 'utf8');
  assert.deepEqual(buildBoth(plainCsv, featureParams).on, { rows: [['100', '']], flagged: [2] });
});

test('网页表格 .xls：另一侧的特征值按原文取不到、推断值却取得到时，换边后另一侧按原文写空，与 CSV 相同', (t) => {
  const dir = createTempDir(t);
  const rows = [['日期', '币种', '收入', '支出'], ['20261101', 'USD', '$1,234', '-50']];
  const params = {
    ...DIRECT,
    mappingByField: { ...DIRECT.mappingByField, 'Credit Amount': '__FEATURE_FILTER__:f1' },
    featureFilters: { f1: { id: 'f1', name: '收入', sourceField: '收入', separator: '', length: 4 } }
  };
  const html = buildBoth(writeHtmlXls(dir, 'counterpart-feature.xls', rows), params);
  const csvPath = path.join(dir, 'counterpart-feature.csv');
  fs.writeFileSync(csvPath, rows.map((row) => row.map((cell) => (/[",]/.test(cell) ? `"${cell}"` : cell)).join(',')).join('\n'), 'utf8');
  const csv = buildBoth(csvPath, params);
  assert.equal(html.on.error, undefined, html.on.message);
  assert.deepEqual(html.on.flagged, [2]);
  assert.deepEqual(html.on.rows.map((row) => row.map(normalizeAmount)), [['50', '']]);
  assert.deepEqual(csv.on.rows.map((row) => row.map(normalizeAmount)), [['50', '']]);
});

test('网页表格 .xls（引用外部样式表，原文无法核对）：逻辑取值的特征值候补与直接选用特征值同样报无法确认', (t) => {
  const dir = createTempDir(t);
  const filePath = path.join(dir, 'external-style.xls');
  const body = [['日期', '币种', '收入', '支出', '备用'], ['20261101', 'USD', '', '-$12,34', '']]
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('\n');
  fs.writeFileSync(filePath, `<html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head><body><table>\n${body}\n</table></body></html>`, 'utf8');
  const featureFilters = { f1: { id: 'f1', name: '金额', sourceField: '支出', separator: '', length: 5 } };
  const direct = buildBoth(filePath, { ...DIRECT, mappingByField: { ...DIRECT.mappingByField, 'Debit Amount': '__FEATURE_FILTER__:f1' }, featureFilters });
  assert.equal(direct.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  const logic = buildBoth(filePath, {
    ...DIRECT,
    mappingByField: { ...DIRECT.mappingByField, 'Debit Amount': buildLogicValueToken([buildLogicValueFeatureCandidate('f1'), '备用']) },
    featureFilters
  });
  assert.equal(logic.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(logic.on.message, /第 2 行$/);
});

// ---------------------------------------------------------------------------------------------------------------------
// release/v3.2.28 审查第 3 轮：决定走哪套映射的过滤条件格、整行无法核对时的公式原文、合并区域非首格、未勾选时不另读证据
// ---------------------------------------------------------------------------------------------------------------------
test('根据字段值过滤账单：过滤条件格是没有缓存结果的公式时报错（计算后可能改走拆分映射，取到另一列的金额）', (t) => {
  const dir = createTempDir(t);
  const header = ['日期', '币种', '收入', '支出', '拆分金额', 'Flag'];
  const params = {
    orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
    mappingByField: { BillDate: '日期', Currency: '币种', 'Credit Amount': '收入', 'Debit Amount': '支出' },
    expectedSourceHeaders: header,
    billSplitMerge: billSplitMerge({
      billSplitRows: [splitRow(1, { debitSourceField: '拆分金额' })],
      rowFilterRules: [{ seq: 1, conditions: [{ field: 'Flag', op: '等于', value: '2' }] }]
    })
  };
  // Flag =1+1 没有缓存结果：读成空白，这一行走主映射（支出 -100）；计算后为 2，应走拆分映射取支出 100
  const uncached = writeXlsx(dir, 'filter-uncached.xlsx', [header, ['2026-11-01', 'USD', null, -100, 100, null]], (sheet) => {
    sheet.F2 = { t: 'n', f: '1+1' };
  });
  const result = buildBoth(uncached, params, SPLIT_COLUMNS);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(result.on.message, /第 2 行$/);
  // 缓存了 2：走拆分映射，支出 100，不换边
  const cached = writeXlsx(dir, 'filter-cached.xlsx', [header, ['2026-11-01', 'USD', null, -100, 100, null]], (sheet) => {
    sheet.F2 = { t: 'n', f: '1+1', v: 2 };
  });
  assert.deepEqual(buildBoth(cached, params, SPLIT_COLUMNS).on, { rows: [['USD', '', '100']], flagged: [] });
  // Flag 是普通值：走主映射照常换边
  const plain = writeXlsx(dir, 'filter-plain.xlsx', [header, ['2026-11-01', 'USD', null, -100, 100, 'N']]);
  assert.deepEqual(buildBoth(plain, params, SPLIT_COLUMNS).on, { rows: [['USD', '100', '']], flagged: [2] });
});

test('网页表格 .xls（引用外部样式表，没有逐格标记）：特征值取自公式写法文本的片段时同样报错', (t) => {
  const dir = createTempDir(t);
  const write = (name, head) => {
    const filePath = path.join(dir, name);
    const body = [['日期', '币种', '收入', '支出'], ['20261101', 'USD', '', '=50/-100']]
      .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('\n');
    fs.writeFileSync(filePath, `<html><head><meta charset="utf-8">${head}</head><body><table>\n${body}\n</table></body></html>`, 'utf8');
    return filePath;
  };
  const params = {
    ...DIRECT,
    mappingByField: { ...DIRECT.mappingByField, 'Debit Amount': '__FEATURE_FILTER__:f1' },
    featureFilters: { f1: { id: 'f1', name: '金额', sourceField: '支出', separator: 'slash', length: 4 } }
  };
  for (const [name, head] of [['inline.xls', ''], ['external.xls', '<link rel="stylesheet" href="style.css">']]) {
    const result = buildBoth(write(name, head), params);
    assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE', name);
    assert.match(result.on.message, /第 2 行$/, name);
  }
});

test('合并区域里不是首格的格残留的负数（Excel 不显示）不换边，报无法确认', (t) => {
  const dir = createTempDir(t);
  const filePath = writeXlsx(dir, 'merged-hidden.xlsx', [
    ['日期', '币种', '收入', '支出'],
    ['2026-11-01', 'USD', null, 300],
    ['2026-11-02', 'USD', null, -100]
  ], (sheet) => {
    sheet['!merges'] = [XLSX.utils.decode_range('D2:D3')];
  });
  const result = buildBoth(filePath);
  assert.equal(result.on.error, 'NEGATIVE_AMOUNT_COUNTERPART_UNREADABLE');
  assert.match(result.on.message, /第 3 行$/);
});

test('未勾选「发生额存在负数」：拆分行按字段区分发生额取值时不为核对另读文件', (t) => {
  const dir = createTempDir(t);
  const filePath = writeHtmlXls(dir, 'disabled.xls', [['日期', '币种', '交易金额', '方向'], ['20261101', 'USD', '-100', '支']]);
  const reads = { count: 0 };
  const countReads = (name) => {
    const original = XLSX[name];
    t.mock.method(XLSX, name, function counted(...args) {
      reads.count += 1;
      return original.apply(this, args);
    });
  };
  countReads('readFile');
  countReads('read');
  const run = (split) => {
    reads.count = 0;
    buildMappedRows({
      inputFilePath: filePath,
      orderedTargetFields: ['BillDate', 'Currency', 'Credit Amount', 'Debit Amount'],
      mappingByField: { BillDate: '日期', Currency: '币种' },
      expectedSourceHeaders: ['日期', '币种', '交易金额', '方向'],
      amountMappingRules: {},
      billSplitMerge: billSplitMerge(split)
    });
    return reads.count;
  };
  const byRule = run({
    billSplitRows: [splitRow(1)],
    billSplitAmountRules: [{ targetField: 'Debit Amount', conditionField: '方向', conditionValue: '支', mappedField: '交易金额' }]
  });
  const byRowField = run({ billSplitRows: [splitRow(1, { debitSourceField: '交易金额' })] });
  assert.ok(byRowField > 0);
  assert.equal(byRule, byRowField);
});
