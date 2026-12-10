// 大 CSV 分块读取端到端：约 70 MiB（超过旧的 64 MiB 按行拆分上限）的 CSV。
//   1. 按行拆分：真实 Main / 生产策略 / Supervisor / Worker / Publisher，普通档 460 MB 堆上限内完成并回读核对；
//      分块读取的 CSV 边读边分份写出，任务目录里不出现 rows.sqlite 缓存；
//   2. 按字段值拆分：在堆上限 160 MB 的子进程里执行同一导出函数。该用例的 CSV 行多格短（70 万行 × 10 列），
//      整文件读入时逐格字符串对象远超这个堆上限（开发时关闭分块读取对照过：同一文件在 160 MB 下内存耗尽）。
//   3. 扫描取值：字段只有几十个不同取值、但每个读取块里都有新值出现时，扫描结果不得留住读取块
//      （取值是块字符串的子串视图，原样保留会让整份文件的文本留在内存里）。
// 平台身份、可用内存、对话框与归档回执为夹具；不代表 Windows 实机验收。
// 用法：node scripts/integration/toolbox-csv-streaming.js
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ExcelJS = require('exceljs');
const { withRowsCsv } = require('../../tests/helpers/toolbox-rows-csv');
const { ROWS_BUDGETS } = require('../../src/main-process/toolbox-row-split/contracts');

const ROW_COUNT = 100000;
const RARE_EVERY = 100;
const HEADER = ['序号', '分组', '摘要一', '摘要二', '摘要三', '摘要四'];
const text = (seq, column) => `${'交易摘要说明文字'.repeat(7)}${column}-${seq}`;
const rowValues = (seq) => [String(seq), seq % RARE_EVERY === 0 ? '少数' : '多数', text(seq, 1), text(seq, 2), text(seq, 3), text(seq, 4)];
function writeLargeCsv(filePath) {
  const fd = fs.openSync(filePath, 'wx');
  try {
    fs.writeSync(fd, `﻿${HEADER.join(',')}\r\n`);
    for (let seq = 1; seq <= ROW_COUNT;) {
      const lines = [];
      for (let n = 0; n < 5000 && seq <= ROW_COUNT; n += 1, seq += 1) lines.push(rowValues(seq).join(','));
      fs.writeSync(fd, `${lines.join('\r\n')}\r\n`);
    }
  } finally { fs.closeSync(fd); }
  const size = fs.statSync(filePath).size;
  assert.ok(size > ROWS_BUDGETS.maxMaterializedSourceBytes, `测试 CSV 应超过 64 MiB，实际 ${size}`);
  return size;
}
async function readDataRows(filePath, header = HEADER) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(filePath);
  const rows = [];
  for (const sheet of book.worksheets) {
    assert.deepEqual(sheet.getRow(1).values.slice(1), header);
    for (let n = 2; n <= sheet.rowCount; n += 1) rows.push(sheet.getRow(n).values.slice(1).map(String));
  }
  return rows;
}

// 行多格短的 CSV：整文件读入时的内存主要花在逐格对象上，用来区分分块读取与整文件读取。
const DENSE_ROW_COUNT = 700000;
const DENSE_HEADER = ['序号', '分组', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'];
const denseRowValues = (seq) => [String(seq), seq % RARE_EVERY === 0 ? '少数' : '多数',
  ...Array.from({ length: 8 }, (_, column) => `v${column + 1}-${String(seq).padStart(7, '0')}`)];
function writeDenseCsv(filePath) {
  const fd = fs.openSync(filePath, 'wx');
  try {
    fs.writeSync(fd, `${DENSE_HEADER.join(',')}\r\n`);
    for (let seq = 1; seq <= DENSE_ROW_COUNT;) {
      const lines = [];
      for (let n = 0; n < 20000 && seq <= DENSE_ROW_COUNT; n += 1, seq += 1) lines.push(denseRowValues(seq).join(','));
      fs.writeSync(fd, `${lines.join('\r\n')}\r\n`);
    }
  } finally { fs.closeSync(fd); }
  const size = fs.statSync(filePath).size;
  assert.ok(size > ROWS_BUDGETS.maxMaterializedSourceBytes, `测试 CSV 应超过 64 MiB，实际 ${size}`);
  return size;
}

const cases = [];
const test = (name, run) => cases.push({ name, run });

test('70 MiB CSV 按行拆分：普通档 460 MB 堆上限内完成，两份输出按源顺序逐行回读', () => withRowsCsv({ createSource: writeLargeCsv }, async (h) => {
  const before = h.hash(h.source);
  const metadata = await h.scan();
  assert.equal(metadata.status, 'success', JSON.stringify(metadata));
  assert.deepEqual([metadata.dataRowCount, metadata.executionMode], [ROW_COUNT, 'normal']);
  assert.deepEqual(metadata.headers, HEADER);
  const operation = await h.prepare(metadata, ROW_COUNT / 2);
  assert.equal(operation.prepared.proceed, true, JSON.stringify(operation.prepared.result));
  const result = await operation.execute();
  assert.equal(result.status, 'success', JSON.stringify(result));
  assert.deepEqual([result.outputDataRowCount, result.files.length], [ROW_COUNT, 2]);
  assert.equal(h.starts[0].memoryConfig.profileId, 'rows-generation-normal-v1');
  assert.equal(h.workerLimits[1].maxOldGenerationSizeMb, 460);
  let seq = 0;
  for (const file of result.files) {
    for (const row of await readDataRows(file.filePath)) {
      seq += 1;
      if (seq === 1 || seq === ROW_COUNT / 2 || seq === ROW_COUNT / 2 + 1 || seq === ROW_COUNT) assert.deepEqual(row, rowValues(seq));
      else assert.equal(row[0], String(seq), '行顺序与源文件一致');
    }
  }
  assert.equal(seq, ROW_COUNT);
  assert.equal(h.hash(h.source), before, '源文件未被修改');
  assert.equal(h.state.publisherCalls, 1);
  assert.deepEqual(h.cleanup, [['0001.xlsx', '0002.xlsx', 'outputs.json', 'plan.json']], '任务目录里只有计划、两份产物与清单，没有 rows.sqlite');
}));

test('约 70 MiB、70 万行 CSV 按字段值拆分：堆上限 160 MB 的进程内完成，命中行与输入行数正确', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-streaming-filter-'));
  try {
    const source = path.join(root, 'input.csv');
    const output = path.join(root, 'filtered.xlsx');
    writeDenseCsv(source);
    const operations = path.resolve(__dirname, '../../src/main-process/toolbox-format-operations.js');
    const script = `
      const { exportToolboxFilter } = require(${JSON.stringify(operations)});
      let peak = 0;
      const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().heapUsed); }, 20);
      exportToolboxFilter({ filePath: ${JSON.stringify(source)}, field: '分组', values: ['少数'], savePath: ${JSON.stringify(output)} })
        .then((result) => {
          clearInterval(timer);
          process.stdout.write('RESULT=' + JSON.stringify({ matchedCount: result.matchedCount, inputDataRowCount: result.inputDataRowCount,
            peakHeapMb: Math.round(Math.max(peak, process.memoryUsage().heapUsed) / 1048576) }) + '\\n');
        }, (error) => { clearInterval(timer); process.stdout.write('ERROR=' + (error && error.stack) + '\\n'); process.exitCode = 1; });`;
    const child = spawnSync(process.execPath, ['--max-old-space-size=160', '-e', script], { encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
    const line = String(child.stdout || '').split('\n').find((item) => item.startsWith('RESULT='));
    assert.ok(child.status === 0 && line, `子进程应正常结束：status=${child.status} signal=${child.signal}\n${String(child.stdout).slice(-600)}\n${String(child.stderr).slice(-600)}`);
    const result = JSON.parse(line.slice('RESULT='.length));
    assert.deepEqual([result.matchedCount, result.inputDataRowCount], [DENSE_ROW_COUNT / RARE_EVERY, DENSE_ROW_COUNT]);
    assert.ok(result.peakHeapMb < 160, `堆峰值 ${result.peakHeapMb} MB`);
    console.log(`  （子进程堆峰值约 ${result.peakHeapMb} MB）`);
    const rows = await readDataRows(output, DENSE_HEADER);
    assert.equal(rows.length, DENSE_ROW_COUNT / RARE_EVERY);
    assert.deepEqual(rows[0], denseRowValues(RARE_EVERY));
    assert.deepEqual(rows.at(-1), denseRowValues(DENSE_ROW_COUNT));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const SPARSE_ROW_COUNT = 160000;
const SPARSE_GROUP_ROWS = 2500;
// 取值要足够长：V8 对短于 13 个字符的子串直接复制，只有更长的才是指向读取块的视图。
const sparseGroup = (index) => `结算批次编号-20261204-${index}`;
function writeSparseValueCsv(filePath) {
  const fd = fs.openSync(filePath, 'wx');
  try {
    fs.writeSync(fd, '序号,批次,摘要\r\n');
    for (let seq = 1; seq <= SPARSE_ROW_COUNT;) {
      const lines = [];
      for (let n = 0; n < 5000 && seq <= SPARSE_ROW_COUNT; n += 1, seq += 1) {
        lines.push(`${seq},${sparseGroup(Math.ceil(seq / SPARSE_GROUP_ROWS))},${'交易摘要说明文字'.repeat(7)}${seq}`);
      }
      fs.writeSync(fd, `${lines.join('\r\n')}\r\n`);
    }
  } finally { fs.closeSync(fd); }
  return fs.statSync(filePath).size;
}

test('字段取值稀疏分布在各读取块：扫描结束后留下的内存与文件大小无关', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-streaming-values-'));
  try {
    const source = path.join(root, 'input.csv');
    const size = writeSparseValueCsv(source);
    assert.ok(size > 24 * 1024 * 1024, `测试 CSV 应超过 24 MiB，实际 ${size}`);
    const splitScan = path.resolve(__dirname, '../../src/main-process/toolbox-split-scan.js');
    const script = `
      const { scanSplitMetadata, scanSplitFieldValues } = require(${JSON.stringify(splitScan)});
      const used = () => { global.gc(); global.gc(); const m = process.memoryUsage(); return m.heapUsed + m.external; };
      const budget = { maxValues: 1000, maxValueBytes: 4 * 1024 * 1024 };
      (async () => {
        // 先各跑一次小规模的预热，排除模块加载带来的增量。
        const before = used();
        const metadata = await scanSplitMetadata(${JSON.stringify(source)}, budget);
        const afterMetadata = used();
        const values = await scanSplitFieldValues(${JSON.stringify(source)}, '批次', budget);
        const afterValues = used();
        const prefetched = new Map(metadata.prefetchedValues).get('批次');
        process.stdout.write('RESULT=' + JSON.stringify({ dataRowCount: metadata.dataRowCount,
          prefetchedCount: prefetched ? prefetched.length : -1, valueCount: values.values.length,
          first: values.values[0], last: values.values.at(-1),
          metadataRetainedMb: (afterMetadata - before) / 1048576, valuesRetainedMb: (afterValues - afterMetadata) / 1048576 }) + '\\n');
      })().catch((error) => { process.stdout.write('ERROR=' + (error && error.stack) + '\\n'); process.exitCode = 1; });`;
    const child = spawnSync(process.execPath, ['--expose-gc', '-e', script], { encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
    const line = String(child.stdout || '').split('\n').find((item) => item.startsWith('RESULT='));
    assert.ok(child.status === 0 && line, `子进程应正常结束：status=${child.status} signal=${child.signal}\n${String(child.stdout).slice(-600)}\n${String(child.stderr).slice(-600)}`);
    const result = JSON.parse(line.slice('RESULT='.length));
    const groups = SPARSE_ROW_COUNT / SPARSE_GROUP_ROWS;
    assert.deepEqual([result.dataRowCount, result.prefetchedCount, result.valueCount, result.first, result.last],
      [SPARSE_ROW_COUNT, groups, groups, sparseGroup(1), sparseGroup(groups)]);
    console.log(`  （文件 ${(size / 1048576).toFixed(1)} MiB；扫描后留下：元数据 ${result.metadataRetainedMb.toFixed(1)} MB、单字段取值 ${result.valuesRetainedMb.toFixed(1)} MB）`);
    // 修复前每个读取块都被一个取值留住，两项各自接近或超过文件大小。
    assert.ok(result.metadataRetainedMb < 6, `元数据扫描后留下 ${result.metadataRetainedMb.toFixed(1)} MB`);
    assert.ok(result.valuesRetainedMb < 6, `单字段取值扫描后留下 ${result.valuesRetainedMb.toFixed(1)} MB`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

(async () => {
  console.log('==== 大 CSV 分块读取 集成验证 ====');
  let passed = 0;
  const failures = [];
  for (const { name, run } of cases) {
    try {
      await run();
      passed += 1;
      console.log(`PASS ${name}`);
    } catch (error) {
      failures.push(name);
      console.log(`FAIL ${name}\n  ${error && error.stack ? error.stack : error}`);
    }
  }
  console.log(`\n==== ${passed}/${cases.length} ${failures.length ? 'FAIL' : 'PASS'} ====`);
  if (failures.length) {
    console.error('FAILURES', failures);
    process.exitCode = 1;
  }
})().catch((error) => { console.error('FAILURES', error); process.exitCode = 1; });
