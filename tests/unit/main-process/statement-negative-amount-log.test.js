'use strict';

// v3.2.28「发生额存在负数」的活动日志（spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md §4.2）：
//   导入时按文件记下转换的源行数（同一源行拆出的多行计一次），成功、提示与等待余额处理的结果都记；
//   补录余额后重新生成（generatedFiles 不带 fileEntries）不重复记；没有转换时不记。
//   日志只写文件序号、模板编号与行数，不写文件名、金额与账号。

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  buildNegativeAmountConversionLogLines,
  countNegativeAmountConvertedRows,
  createStatementGenerationHelpers
} = require('../../../src/main-process/statement-generation');

const CONVERSION_MESSAGE = '发生额存在负数：负数发生额已转到对侧并去掉负号';
// 文件名里带账号：日志不能出现
const SOURCE_PATH = '/账单/6222020200001234-CITI.xlsx';

function fileEntry(rowMetas, extra = {}) {
  const detailRows = [['BillDate', 'Credit Amount', 'Debit Amount']];
  detailRows.rowMetas = rowMetas;
  return { filePath: SOURCE_PATH, detailRows, ...extra };
}

const ENTRIES = [
  // 第 1 个文件：源行 2 拆成两行都转换、源行 4 转换、源行 3 未转换 → 2 行
  fileEntry([
    { sourceRowNumber: 2, negativeAmountConverted: true },
    { sourceRowNumber: 2, negativeAmountConverted: true },
    { sourceRowNumber: 3 },
    { sourceRowNumber: 4, negativeAmountConverted: true }
  ], { matchedTemplateId: 3 }),
  // 第 2 个文件没有转换：不列
  fileEntry([{ sourceRowNumber: 2 }], { matchedTemplateId: 5 }),
  // 第 3 个文件：没有 matchedTemplateId，用导入时的模板编号
  fileEntry([{ sourceRowNumber: 9, negativeAmountConverted: true }])
];

function createHelpers(logs, deps = {}) {
  return createStatementGenerationHelpers({
    appendActivityLogEntry: (entry) => logs.push(entry),
    normalizeInputFilePaths: (value) => (Array.isArray(value) ? value : [value]).filter(Boolean),
    buildImportWarningMessage: () => '已生成明细账单，有提示',
    buildImportWarningDetailLines: () => [],
    createWarningResult: (payload) => ({ status: 'warning', message: payload.message }),
    buildManualBalanceRequiredResult: () => ({ status: 'manual-balance-required' }),
    ...deps
  });
}

function importResult(helpers, generatedFiles) {
  return helpers.buildImportResultFromGeneratedFiles({
    generatedFiles: { message: '已生成明细账单', detail: { filePath: '/导出/明细.xlsx' }, balance: null, warnings: [], ...generatedFiles },
    templateId: 7,
    templateName: 'CITI-GB',
    inputFilePaths: [SOURCE_PATH]
  });
}

test('按文件计转换的源行数：同一源行拆出的多行计一次，没有转换的文件不列；模板编号缺省时用导入时的编号，非数字编号不写', () => {
  assert.equal(countNegativeAmountConvertedRows(ENTRIES), 3);
  assert.deepEqual(buildNegativeAmountConversionLogLines(ENTRIES, { templateId: 7 }), [
    '第 1 个文件（模板编号 3）：2 行',
    '第 3 个文件（模板编号 7）：1 行'
  ]);
  // Billflow 任务只数明细文件；文件名识别模板的虚拟编号不是数字，不写编号
  assert.deepEqual(buildNegativeAmountConversionLogLines(ENTRIES, { fileLabel: '明细文件', templateId: '__FILENAME_MAPPING__' }), [
    '第 1 个明细文件（模板编号 3）：2 行',
    '第 3 个明细文件：1 行'
  ]);
  for (const empty of [undefined, [], [{}], [{ detailRows: [] }], [fileEntry([{ sourceRowNumber: 2 }])]]) {
    assert.equal(countNegativeAmountConvertedRows(empty), 0);
    assert.deepEqual(buildNegativeAmountConversionLogLines(empty), []);
  }
});

test('导入成功：先记转换行数，再记导入成功；转换日志不含文件名与账号', () => {
  const logs = [];
  const result = importResult(createHelpers(logs), { fileEntries: ENTRIES });
  assert.equal(result.status, 'success');
  assert.deepEqual(logs.map((entry) => entry.message), [CONVERSION_MESSAGE, '导入网银明细文件成功']);
  assert.deepEqual(logs[0], {
    level: 'info',
    message: CONVERSION_MESSAGE,
    details: ['转换行数：3', '第 1 个文件（模板编号 3）：2 行', '第 3 个文件（模板编号 7）：1 行']
  });
  assert.doesNotMatch(JSON.stringify(logs[0]), /6222020200001234|CITI|xlsx/);
});

test('有提示与等待补录余额的结果同样记转换行数', () => {
  const warningLogs = [];
  assert.equal(importResult(createHelpers(warningLogs), {
    fileEntries: ENTRIES,
    warnings: [{ type: 'balance-missing', level: 'warning' }]
  }).status, 'warning');
  assert.deepEqual(warningLogs.map((entry) => entry.message), [CONVERSION_MESSAGE]);

  const manualLogs = [];
  assert.equal(importResult(createHelpers(manualLogs), {
    fileEntries: ENTRIES,
    warnings: [{ type: 'balance-seed-required', prompt: {} }]
  }).status, 'manual-balance-required');
  assert.deepEqual(manualLogs.map((entry) => entry.message), [CONVERSION_MESSAGE]);
});

test('补录余额后重新生成（不带 fileEntries）不重复记；没有转换的导入不记', () => {
  const logs = [];
  const helpers = createHelpers(logs);
  importResult(helpers, { duplicateDroppedRowCount: 0, duplicateUncheckedRowCount: 0, singleDateDroppedRowCount: 0 });
  importResult(helpers, { fileEntries: [fileEntry([{ sourceRowNumber: 2 }])] });
  assert.deepEqual(logs.map((entry) => entry.message), ['导入网银明细文件成功', '导入网银明细文件成功']);
});

test('文件序号按所选文件的顺序：按文件名映射多个模板时条目按模板分组排列，序号仍对应所选顺序（代码审查第 1 轮 P2）', () => {
  const entryAt = (filePath, rowMetas, matchedTemplateId) => ({ ...fileEntry(rowMetas, { matchedTemplateId }), filePath });
  // 所选顺序 A1、B1、A2；分组后的条目顺序 A1、A2、B1，只有 B1、A1 有转换
  const selected = ['/账单/A1.xlsx', '/账单/B1.xlsx', '/账单/A2.xlsx'];
  const grouped = [
    entryAt('/账单/A1.xlsx', [{ sourceRowNumber: 5, negativeAmountConverted: true }], 3),
    entryAt('/账单/A2.xlsx', [{ sourceRowNumber: 2 }], 3),
    entryAt('/账单/B1.xlsx', [{ sourceRowNumber: 2, negativeAmountConverted: true }], 4)
  ];
  assert.deepEqual(buildNegativeAmountConversionLogLines(grouped, { inputFilePaths: selected }), [
    '第 1 个文件（模板编号 3）：1 行',
    '第 2 个文件（模板编号 4）：1 行'
  ]);
  // 同一文件选了两次：按出现顺序依次对应
  const twice = [
    entryAt('/账单/A1.xlsx', [{ sourceRowNumber: 2 }], 3),
    entryAt('/账单/A1.xlsx', [{ sourceRowNumber: 2, negativeAmountConverted: true }], 3)
  ];
  assert.deepEqual(buildNegativeAmountConversionLogLines(twice, { inputFilePaths: ['/账单/A1.xlsx', '/账单/B1.xlsx', '/账单/A1.xlsx'] }), [
    '第 3 个文件（模板编号 3）：1 行'
  ]);

  const logs = [];
  createHelpers(logs).buildImportResultFromGeneratedFiles({
    generatedFiles: { message: '已生成明细账单', detail: { filePath: '/导出/明细.xlsx' }, balance: null, warnings: [], fileEntries: grouped },
    templateId: '__FILENAME_MAPPING__',
    templateName: '按文件名映射模板',
    inputFilePaths: selected
  });
  assert.deepEqual(logs[0].details, ['转换行数：2', '第 1 个文件（模板编号 3）：1 行', '第 2 个文件（模板编号 4）：1 行']);
});
