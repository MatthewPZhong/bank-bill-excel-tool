'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPivotAccumulator, createPivotBudget, createPivotPart, mergePivotParts } = require('../../../../src/backend/table-file-processing/pivot');
const { createCsvWriter, escapeCsvField, formatCsvLine } = require('../../../../src/backend/table-file-processing/csv-writer');
const { createRandom } = require('../../../helpers/table-file-parity');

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

// release/v3.2.33 审查第 1 轮 P1（资金红线）：行键用控制字符拼接时，值里含同一个字符的两组会合成一组，合计仍对得上。
test('数透表：几个行字段的值拼在一起相同、逐个比并不相同时仍是两行', () => {
  const pivot = pivotOf({ rowFields: ['Currency', 'Region'], totalRow: false });
  for (const [left, right] of [
    [['A\u0000B', 'C'], ['A', 'B\u0000C']],
    [['1:A', 'B'], ['1', 'A:B']],
    [['1:A2', 'B'], ['1', ':A2B']],
    [['', '0:'], ['0:', '']],
    [['3:A|B', 'C'], ['3', 'A|B:C']]
  ]) {
    const result = accumulate(pivot, [[...left, '10'], [...right, '20'], [...left, '1']]);
    assert.equal(result.rows.length, 3, JSON.stringify([left, right]));
    const label = (value) => (value === '' ? '（空白）' : value);
    assert.deepEqual(result.rows.slice(1).map((line) => [line[0], line[1], line[2]]).sort((a, b) => a[2] - b[2]),
      [[...left.map(label), 11], [...right.map(label), 20]]);
  }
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

test('数透表的额度按展开后的矩阵计：每个行键只出现一个列值时，输出仍要给所有列值补格子', () => {
  // 3 个行键 × 3 个列值 × 1 个值字段 = 9 格，实际只出现过 3 个组合。
  const sparse = [['USD', 'HK', '1'], ['HKD', 'US', '2'], ['EUR', 'DE', '3']];
  const pivot = pivotOf({ columnField: 'Region', totalRow: false });
  const budget = createPivotBudget(100);
  const ok = accumulate(pivot, sparse, budget, { rowKeys: 10, columnKeys: 10, cellsPerPivot: 9, cellsPerRun: 100 });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.rows.length, 4);
  assert.equal(ok.rows[1].length, 5, '行标签 + 3 个列值 + 合计');
  assert.equal(budget.remaining, 91, '占用按 9 格计，不是按出现过的 3 个组合计');

  const refunded = createPivotBudget(100);
  const overflowed = accumulate(pivot, sparse, refunded, { rowKeys: 10, columnKeys: 10, cellsPerPivot: 8, cellsPerRun: 100 });
  assert.equal(overflowed.status, 'overflow');
  assert.match(overflowed.reason, /汇总结果超过 8 个单元格/);
  assert.equal(refunded.remaining, 100);

  const shared = accumulate(pivot, sparse, createPivotBudget(8), { rowKeys: 10, columnKeys: 10, cellsPerPivot: 100, cellsPerRun: 8 });
  assert.match(shared.reason, /本次运行的数透表合计占用超过上限/);
});

test('数透表：写成数字会变成 0 的极小合计保留十进制文本', () => {
  const result = accumulate(pivotOf({ totalRow: false }), [['USD', 'HK', '1e-400']]);
  assert.equal(typeof result.rows[1][1], 'string');
  assert.notEqual(Number(result.rows[1][1].replace(/0|\./g, '')), 0);
  assert.equal(result.longSums, 1);
  // 变成另一个非零值的同样保留文本。
  const drifted = accumulate(pivotOf({ totalRow: false }), [['USD', 'HK', '3e-324']]);
  assert.equal(typeof drifted.rows[1][1], 'string');
  assert.equal(Number(drifted.rows[1][1]), 5e-324, '文本里是原值；交给浮点数才会变');
  assert.ok(drifted.rows[1][1].endsWith('3'));
  assert.equal(typeof accumulate(pivotOf({ totalRow: false }), [['USD', 'HK', '1e-310']]).rows[1][1], 'string', '小于 Excel 最小正数的保留文本');
  // 普通金额、小数与负数照常写成数字。
  const normal = accumulate(pivotOf({ totalRow: false }), [['USD', 'HK', '0.1'], ['USD', 'HK', '0.2'], ['HKD', 'HK', '-1234567890.12'], ['EUR', 'DE', '1.5e-7']]);
  assert.deepEqual(normal.rows.slice(1), [['EUR', 1.5e-7], ['HKD', -1234567890.12], ['USD', 0.3]]);
  assert.equal(normal.longSums, 0);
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

test('csv 写出：写入回调已经报错、文件流还没发出 error 时，等待落盘的一方同样收到该错误，不当成已经写好', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-csv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  const { createWriteStream } = fs;
  let emitted = false;
  let closed = false;
  let finishClosing = null;
  t.mock.method(fs, 'createWriteStream', (...args) => {
    const stream = createWriteStream(...args);
    stream._write = (_chunk, _encoding, callback) => setImmediate(() => callback(full));
    stream._writev = (_chunks, callback) => setImmediate(() => callback(full));
    stream.on('error', () => { emitted = true; });
    stream.on('close', () => { closed = true; });
    // 句柄关得慢（网络盘上常见）：关好之后才发出 error。
    const { _destroy: destroy } = stream;
    stream._destroy = function slowDestroy(error, callback) { finishClosing = () => destroy.call(this, error, callback); };
    return stream;
  });
  const savePath = path.join(dir, 'out.csv');
  const failures = [];
  const writer = createCsvWriter({ savePath, headers: ['a'], onWriteFailure: (error) => { failures.push(error); } });
  writer.emitRow(['1']);
  await assert.rejects(writer.waitOutputBelow(0), { code: 'ENOSPC' });
  assert.deepEqual(failures, [full], '不用等就知道已经失败');
  await assert.rejects(writer.waitOutputBelow(1024 ** 3), { code: 'ENOSPC' }, '之后再等也一样');
  assert.throws(() => writer.emitRow(['2']), { code: 'ENOSPC' });
  assert.throws(() => writer.emitBlock(Buffer.from('3\r\n'), 1), { code: 'ENOSPC' });
  assert.equal(emitted, false, '这时还没有发出 error');
  // 句柄还开着就删，Windows 和网络盘上删不掉。
  const { rm } = fs.promises;
  t.mock.method(fs.promises, 'rm', (...args) => { assert.equal(closed, true, '等句柄关上再删'); return rm(...args); });
  const aborted = writer.abort();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  finishClosing();
  await aborted;
  assert.deepEqual([emitted, fs.readdirSync(dir)], [true, []]);
});

// 多线程时每块各自累计再合并：与逐行累加的结果相同，触发上限时停在同一行、停的是同一张表、退还的额度也相同。
test('数透表按块合并：随机数据、随机切块、几张表共用很小的上限，与逐行累加的结果完全相同', () => {
  const pivots = [
    pivotOf(),
    pivotOf({ sheetName: '交叉', rowFields: ['Region', 'Currency'], columnField: 'Region', valueFields: [{ field: 'Amount', agg: 'sum' }, { field: 'Amount', agg: 'count' }] }),
    pivotOf({ sheetName: '筛选', rowFields: ['Region'], columnField: 'Currency', filters: [{ field: 'Amount', op: 'notEmpty', values: [] }], totalRow: false })
  ];
  let overflowed = 0;
  let mergedWhole = 0;
  for (let seed = 1; seed <= 60; seed += 1) {
    const random = createRandom(seed);
    const variety = 3 + random.int(9);
    const rows = Array.from({ length: 300 }, (_item, index) => {
      const spread = 1 + Math.floor((index / 300) * variety);
      return [random.chance(0.1) ? '' : `C${random.int(spread)}`, `R${random.int(spread)}`, random.pick(['0.1', '1,234.56', '(7)', 'abc', '', '99999999999999999.01'])];
    });
    const limits = { rowKeys: 4 + random.int(30), columnKeys: 3 + random.int(6), cellsPerPivot: 20 + random.int(120) };
    const totalCells = 40 + random.int(200);
    // 两个输出文件各有一套数透表，偶数行另外写进第二个文件；同一行先合并文件、后分组文件。
    const outputsOf = () => {
      const budget = createPivotBudget(totalCells);
      return { budget, outputs: [0, 1].map(() => pivots.map((pivot) => createPivotAccumulator(pivot, columnOf, budget, limits))) };
    };
    const single = outputsOf();
    const replay = (target, chunk) => chunk.forEach((row) => target.outputs.forEach((accumulators, output) => {
      if (output === 0 || row.even) for (const accumulator of accumulators) accumulator.accumulate(rowOf(row));
    }));
    rows.forEach((row, index) => { row.even = index % 2 === 0; });
    replay(single, rows);
    const merged = outputsOf();
    for (let at = 0; at < rows.length;) {
      const chunk = rows.slice(at, at + 1 + random.int(60));
      at += chunk.length;
      const targets = merged.outputs.flatMap((accumulators, output) => accumulators.map((accumulator, index) => {
        const part = createPivotPart(pivots[index], columnOf);
        for (const row of chunk) if (output === 0 || row.even) part.accumulate(rowOf(row));
        return { accumulator, part: structuredClone(part.exportPart()) };
      }));
      if (mergePivotParts(targets, merged.budget)) mergedWhole += 1;
      else replay(merged, chunk);
    }
    const resultsOf = (target) => target.outputs.map((accumulators) => accumulators.map((accumulator) => accumulator.result()));
    assert.deepEqual(resultsOf(merged), resultsOf(single), `seed ${seed}`);
    assert.equal(merged.budget.remaining, single.budget.remaining, `seed ${seed}`);
    overflowed += resultsOf(single).flat().filter((result) => result.status === 'overflow').length;
  }
  assert.ok(overflowed > 30 && mergedWhole > 200, `要同时覆盖触发上限与整块并入：${overflowed} / ${mergedWhole}`);
});

test('csv 按块写入：与逐行写入的文件相同，行数与字节数照常核对', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-csv-block-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = Array.from({ length: 50 }, (_item, index) => [`第${index}行`, 'a,"b"\n', index % 3 ? ' x' : null]);
  const byRow = createCsvWriter({ savePath: path.join(dir, 'row.csv'), headers: ['甲', '乙', '丙'] });
  for (const row of rows) byRow.emitRow(row);
  const byBlock = createCsvWriter({ savePath: path.join(dir, 'block.csv'), headers: ['甲', '乙', '丙'] });
  byBlock.emitRow(rows[0]);
  for (let at = 1; at < rows.length; at += 7) {
    const block = rows.slice(at, at + 7);
    byBlock.emitBlock(Buffer.from(block.map(formatCsvLine).join('')), block.length);
  }
  const [expected, actual] = [await byRow.commit(), await byBlock.commit()];
  assert.deepEqual([actual.dataRowCount, actual.byteSize], [expected.dataRowCount, expected.byteSize]);
  assert.ok(fs.readFileSync(path.join(dir, 'block.csv')).equals(fs.readFileSync(path.join(dir, 'row.csv'))));
  assert.throws(() => byBlock.emitBlock(Buffer.from('x'), 1), /已结束/);
});
