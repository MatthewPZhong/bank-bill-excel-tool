'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPivotAccumulator, createPivotBudget } = require('../../../../src/backend/table-file-processing/pivot');
const { createCsvWriter, escapeCsvField } = require('../../../../src/backend/table-file-processing/csv-writer');

// 合成数据：币种、地区、金额；金额以文本给出，按原文精确求和。
const FIELDS = ['Currency', 'Region', 'Amount'];
const columnOf = (field) => FIELDS.indexOf(field);
const rowOf = (values) => ({
  text: (column) => String(values[column] == null ? '' : values[column]).trim(),
  cell: () => ({ cellType: 'text' })
});
const pivotOf = (overrides = {}) => ({
  sheetName: '汇总', rowFields: ['Currency'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true, ...overrides
});
function accumulate(pivot, rows, budget, limits) {
  const accumulator = createPivotAccumulator(pivot, columnOf, budget, limits);
  for (const row of rows) accumulator.accumulate(rowOf(row));
  return accumulator.result();
}

test('数透表：按行字段求和用精确十进制，带总计行；空的行字段归「（空白）」；转不成数字的值不计入并计数', () => {
  const result = accumulate(pivotOf(), [
    ['USD', 'HK', '0.1'], ['USD', 'US', '0.2'], ['HKD', 'HK', '1,000.50'], ['', 'HK', '(5)'], ['USD', 'HK', 'abc'], ['USD', 'HK', '']
  ]);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.rows, [
    ['Currency', '求和：Amount'],
    ['（空白）', -5],
    ['HKD', 1000.5],
    ['USD', 0.3],
    ['总计', 995.8]
  ]);
  assert.equal(result.matchedRowCount, 6);
  assert.deepEqual(result.nonNumeric, [{ field: 'Amount', count: 1 }]);
});

test('数透表：行 + 列 + 多个值字段，列值按自然顺序排，缺的格子留空，计数只数非空', () => {
  const result = accumulate(pivotOf({ columnField: 'Region', valueFields: [{ field: 'Amount', agg: 'sum' }, { field: 'Amount', agg: 'count' }] }), [
    ['USD', 'HK', '10'], ['USD', 'US', '2.5'], ['USD', 'HK', ''], ['HKD', 'HK', '7']
  ]);
  assert.deepEqual(result.rows, [
    ['Currency', 'HK 求和：Amount', 'HK 计数：Amount', 'US 求和：Amount', 'US 计数：Amount', '合计 求和：Amount', '合计 计数：Amount'],
    ['HKD', 7, 1, null, null, 7, 1],
    ['USD', 10, 1, 2.5, 1, 12.5, 2],
    ['总计', 17, 2, 2.5, 1, 19.5, 3]
  ]);
});

test('数透表筛选：多个条件同时满足；等于 / 不等于 / 属于清单 / 为空 / 非空；可不带总计行', () => {
  const rows = [['USD', 'HK', '1'], ['USD', '', '2'], ['HKD', 'HK', '4'], ['EUR', 'DE', '8'], ['JPY', 'JP', '16']];
  const sum = (filters) => accumulate(pivotOf({ rowFields: ['Region'], filters, totalRow: false }), rows).rows.slice(1);
  assert.deepEqual(sum([{ field: 'Currency', op: 'eq', values: ['USD'] }]), [['（空白）', 2], ['HK', 1]]);
  assert.deepEqual(sum([{ field: 'Currency', op: 'ne', values: ['USD'] }]), [['DE', 8], ['HK', 4], ['JP', 16]]);
  assert.deepEqual(sum([{ field: 'Currency', op: 'in', values: ['USD', 'HKD'] }, { field: 'Region', op: 'notEmpty', values: [] }]), [['HK', 5]]);
  assert.deepEqual(sum([{ field: 'Region', op: 'empty', values: [] }]), [['（空白）', 2]]);
});

test('数透表：合计超过 15 位有效数字时写成文本并计数', () => {
  const result = accumulate(pivotOf(), [['USD', 'HK', '123456789012345.67'], ['USD', 'HK', '0.01']]);
  assert.deepEqual(result.rows[1], ['USD', '123456789012345.68']);
  assert.equal(result.longSums, 2, '分组行与总计行各一处');
});

test('数透表超出上限：该表不输出并说明原因，占用的额度退还给同一次运行里的其他数透表', () => {
  const limits = { rowKeys: 2, columnKeys: 2, cellsPerPivot: 100, cellsPerRun: 100 };
  const budget = createPivotBudget(10);
  const overflowed = accumulate(pivotOf(), [['USD', 'HK', '1'], ['HKD', 'HK', '1'], ['EUR', 'DE', '1']], budget, limits);
  assert.equal(overflowed.status, 'overflow');
  assert.match(overflowed.reason, /行字段的不同取值超过 2 个/);
  assert.deepEqual(overflowed.rows, []);
  assert.equal(budget.remaining, 10);

  const columns = accumulate(pivotOf({ columnField: 'Region' }), [['USD', 'HK', '1'], ['USD', 'US', '1'], ['USD', 'DE', '1']], createPivotBudget(10), limits);
  assert.match(columns.reason, /列字段的不同取值超过 2 个/);
  const shared = accumulate(pivotOf(), [['USD', 'HK', '1'], ['HKD', 'HK', '1']], createPivotBudget(1), { ...limits, rowKeys: 10 });
  assert.match(shared.reason, /本次运行的数透表合计占用超过上限/);
});

test('csv 写出：带 BOM 的 UTF-8、CRLF 换行；含逗号、引号、换行或首尾空格的值加引号；不覆盖已有文件', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-csv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(escapeCsvField('a,b'), '"a,b"');
  assert.equal(escapeCsvField('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsvField(' x'), '" x"');
  assert.equal(escapeCsvField(null), '');

  const savePath = path.join(dir, 'out.csv');
  const writer = createCsvWriter({ savePath, headers: ['名称', 'Amount'] });
  writer.emitRow(['甲,乙', '1,234.50']);
  writer.emitRow(['多行\n文本', '']);
  writer.emitRow(['00123', '-5']);
  await writer.waitOutputBelow(0);
  const committed = await writer.commit();
  const bytes = fs.readFileSync(savePath);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(bytes.subarray(3).toString('utf8'), '名称,Amount\r\n"甲,乙","1,234.50"\r\n"多行\n文本",\r\n00123,-5\r\n');
  assert.deepEqual(committed, { filePath: savePath, dataRowCount: 3, sheetCount: 1, byteSize: bytes.length });
  assert.throws(() => writer.emitRow(['x', 'y']), /csv 输出已结束/);

  const second = createCsvWriter({ savePath, headers: ['a'] });
  await assert.rejects(second.commit(), /EEXIST/);
  assert.equal(fs.readFileSync(savePath).length, bytes.length, '已有文件不被覆盖');

  const abortedPath = path.join(dir, 'aborted.csv');
  const aborted = createCsvWriter({ savePath: abortedPath, headers: ['a'] });
  aborted.emitRow(['1']);
  await aborted.abort();
  assert.equal(fs.existsSync(abortedPath), false);
});
