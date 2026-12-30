'use strict';

// 表格文件数据处理的进度：速度与剩余时间的估算、两种引擎上报的总进度、状态框与执行记录的文字。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProgressMeter } = require('../../../src/main-process/table-file-processing/progress-meter');
const { runFlow } = require('../../../src/main-process/table-file-processing/engine');
const { describePerformance, describeRunProgress } = require('../../../src/renderer-table-file-processing');
const { createRandom, parityFlow, writeRandomCsv, writeRandomWorkbook } = require('../../helpers/table-file-parity');
const { openLocalThreads, runOnThreads } = require('../../helpers/table-file-threads');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-progress-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const round = (value) => Math.round(value * 1000) / 1000;

test('估算：从处理到第一批数据算起，满 5 秒才给；读完输入算 1 份工作，xlsx 的回读核对另算半份', () => {
  let at = 0;
  const xlsx = createProgressMeter({ verifiesOutput: true, now: () => at });
  const csv = createProgressMeter({ verifiesOutput: false, now: () => at });
  const measure = (meter, seconds, rowCount, readShare, verifiedShare = 0) => {
    at = seconds * 1000;
    const { share, ...estimate } = meter({ rowCount, readShare, verifiedShare });
    return [round(share), estimate];
  };
  assert.deepEqual(measure(xlsx, 0, 0, 0), [0, {}], '还在打开文件');
  assert.deepEqual(measure(xlsx, 30, 1000, 0.01), [0.007, {}], '第一批');
  assert.deepEqual(measure(xlsx, 34, 5000, 0.05), [0.033, {}], '不满 5 秒');
  assert.deepEqual(measure(xlsx, 40, 11000, 0.11), [0.073, { rowsPerSecond: 1000, remainingMs: 139000 }], '10 秒做了 0.1 份，还剩 1.39 份');
  assert.deepEqual(measure(xlsx, 129, 100000, 1), [0.667, { rowsPerSecond: 1000, remainingMs: 50000 }], '读完时还剩核对');
  assert.deepEqual(measure(xlsx, 154, 100000, 1, 0.5), [0.833, { rowsPerSecond: 798, remainingMs: 25000 }]);
  assert.deepEqual(measure(xlsx, 179, 100000, 1, 1)[1].remainingMs, 0);

  measure(csv, 0, 1000, 0);
  assert.deepEqual(measure(csv, 10, 2000, 0.25), [0.25, { rowsPerSecond: 100, remainingMs: 30000 }]);
  assert.deepEqual(measure(csv, 20, 2500, 0.2), [0.25, { rowsPerSecond: 75, remainingMs: 60000 }], '算出来比上次小时，仍按上次的');
});

test('两种引擎：总进度按各文件、各张表的大小推进，读完后随核对推进到 1', async (t) => {
  const dir = temporary(t);
  const random = createRandom(5);
  const filePaths = [
    // 隐藏的表不读，也不计入。
    await writeRandomWorkbook(path.join(dir, '1.xlsx'), random, [{ name: 'S1', rows: 900 }, { name: 'S2', rows: 300 }, { name: '隐藏', rows: 900, state: 'hidden' }]),
    writeRandomCsv(path.join(dir, '2.csv'), random, 900),
    await writeRandomWorkbook(path.join(dir, '3.xlsx'), random, [{ name: 'S', rows: 900 }])
  ];
  const [first, second, third] = filePaths.map((filePath) => fs.statSync(filePath).size);
  const total = first + second + third;
  const engines = {
    一个线程: (options) => runFlow(options),
    几个线程: (options) => runOnThreads(openLocalThreads(3), { ...options, chunkBytes: { xlsx: 4096, csv: 700 } })
  };
  for (const [name, engine] of Object.entries(engines)) {
    for (const format of ['xlsx', 'csv']) {
      await t.test(`${name}，输出 ${format}`, async (inner) => {
        let at = 0;
        inner.mock.method(Date, 'now', () => { at += 1000; return at; }); // 每次上报都隔得够久，不会被略过
        const seen = [];
        const outputDir = path.join(temporary(inner), 'out');
        fs.mkdirSync(outputDir);
        const flow = parityFlow({}, format === 'csv' ? { output: { format, fieldFormats: [] } } : {});
        const result = await engine({ flow, filePaths, outputDir, runStamp: 'x', maxRowsPerSheet: 100, onProgress: (value) => seen.push(value) });

        const shares = seen.map((value) => value.share);
        assert.deepEqual(shares, shares.toSorted((left, right) => left - right), '只增不减');
        assert.equal(shares[0], 0);
        assert.equal(shares.at(-1), 1);
        const readWork = format === 'csv' ? 1 : 1 / 1.5;
        const readShareOf = (value) => round(value.share / readWork);
        assert.equal(readShareOf(seen.find((value) => value.fileIndex === 2)), round(first / total), '换到第二个文件时，第一个文件整份计入');
        assert.equal(readShareOf(seen.find((value) => value.fileIndex === 3)), round((first + second) / total), '换到第三个文件时，前两个文件整份计入');
        // 第一份文件：两张可见的表各占多少。
        const inFirst = seen.filter((value) => value.fileIndex === 1).map((value) => value.share / readWork * total / first);
        assert.ok(inFirst.some((share) => share > 0.3 && share < 0.45) && inFirst.some((share) => share > 0.8 && share < 0.95), '文件之内也按已读的多少推进');
        // 第二个是小的 csv，一次就读完：一个线程时一步到位，几个线程时按处理完的块推进，不能一开始就算整份读完。
        for (const fileIndex of name === '一个线程' ? [3] : [2, 3]) {
          const steps = new Set(seen.filter((value) => value.fileIndex === fileIndex && value.phase === 'reading').map(readShareOf));
          assert.ok(steps.size > 4, `处理第 ${fileIndex} 个文件时进度一点点推进（${[...steps].join('、')}）`);
        }

        const finishing = seen.filter((value) => value.phase === 'finishing');
        assert.equal(readShareOf(finishing[0]), 1);
        if (format === 'xlsx') {
          const steps = finishing.filter((value, index) => index > 0 && value.outputFileCount === finishing[index - 1].outputFileCount && value.share > finishing[index - 1].share);
          assert.ok(steps.length > 10, `同一个文件之内，每核对完一张工作表进度就推进一次（${steps.length} 次）`);
        }
        const last = seen.at(-1);
        assert.deepEqual([last.rowCount, last.remainingMs], [result.inputRowCount, 0]);
        // csv 的每份明细另有一份汇总文件，写完一起算。
        const step = format === 'csv' ? 2 : 1;
        assert.deepEqual([...new Set(finishing.map((value) => value.outputFileCount))], Array.from({ length: 9 }, (_item, index) => index * step));
        assert.equal(last.outputFileCount, result.outputs.length);
      });
    }
  }
});

test('按行数拆分一边读一边收尾：总进度不倒退，阶段仍是读取；全部未命中、没有要核对的行时，最后也到 1', async (t) => {
  const dir = temporary(t);
  const random = createRandom(6);
  const filePath = await writeRandomWorkbook(path.join(dir, '1.xlsx'), random, [{ name: 'S', rows: 2200 }]);
  t.mock.method(Date, 'now', (() => { let at = 0; return () => { at += 1000; return at; }; })());
  const progressOf = async (engine, flow) => {
    const seen = [];
    const outputDir = path.join(temporary(t), 'out');
    fs.mkdirSync(outputDir);
    const result = await engine({ flow, filePaths: [filePath], outputDir, runStamp: 'x', onProgress: (value) => seen.push(value) });
    const shares = seen.map((value) => value.share);
    assert.deepEqual(shares, shares.toSorted((left, right) => left - right), '只增不减');
    assert.equal(shares.at(-1), 1);
    return { seen, result };
  };

  const byRows = parityFlow({ chain: 'split' }, { split: { mode: 'rows', rowsPerFile: 200 }, alsoOutputMerged: false });
  const { seen, result } = await progressOf(runFlow, byRows);
  const reading = seen.filter((value) => value.phase === 'reading');
  assert.equal(reading.length, seen.findIndex((value) => value.phase === 'finishing'), '读完之前一直是读取阶段');
  assert.ok(reading.at(-1).outputFileCount >= 5 && result.outputs.length > 8);
  const halfway = reading.find((value) => value.outputFileCount === 3);
  assert.ok(halfway.share < 0.5, `读了三成左右，写完的都核对过，总进度是 ${halfway.share}`);

  const unmatched = parityFlow({}, { alsoOutputMerged: false, split: { mode: 'field', groups: [{ fileName: '没有', conditions: [{ field: 'Currency', values: 'XXX' }] }] } });
  for (const engine of [runFlow, (options) => runOnThreads(openLocalThreads(2), options)]) {
    const { result: { unmatchedRowCount, inputRowCount } } = await progressOf(engine, unmatched);
    assert.equal(unmatchedRowCount, inputRowCount);
  }
});

test('状态框一句一行：线程数、行数与速度、总进度与剩余时间，改用一个线程时注明原因', () => {
  const reading = { phase: 'reading', fileIndex: 2, fileCount: 3, fileName: '流水_2.csv', rowCount: 1234567, share: 0.3789, rowsPerSecond: 12345, remainingMs: 17.2 * 60000 };
  assert.deepEqual(describeRunProgress(reading, { threads: 6, threadReason: '' }), [
    '正在用 6 个线程处理第 2/3 个文件：', '流水_2.csv', '已读 1,234,567 行，每秒约 12,000 行', '总进度 37%，预计还需约 18 分钟'
  ]);
  assert.deepEqual(describeRunProgress({ phase: 'reading', fileIndex: 1, fileCount: 1, fileName: '1.xlsx', rowCount: 0, share: 0 }, { threads: 1, threadReason: '数透表的行太多' }), [
    '正在用 1 个线程处理第 1/1 个文件：', '1.xlsx', '已读 0 行', '改用一个线程的原因：数透表的行太多'
  ]);
  // 几个线程没做完、从头重做：进度重新算，要说清楚，不然看着像倒退。
  assert.deepEqual(describeRunProgress(reading, { threads: 1, threadReason: '分给线程的内存不够', restarted: true }), [
    '正在用 1 个线程从头处理第 2/3 个文件：', '流水_2.csv', '已读 1,234,567 行，每秒约 12,000 行', '重做进度 37%，预计还需约 18 分钟', '改用一个线程的原因：分给线程的内存不够'
  ]);
  assert.deepEqual(describeRunProgress({ phase: 'finishing', rowCount: 2000000, outputFileCount: 2, share: 0.859, rowsPerSecond: 9000, remainingMs: 30000 }, { threads: 6 }), [
    '正在收尾并核对：已完成 2 个输出文件', '共读入 2,000,000 行', '总进度 85%，预计还需不到 1 分钟'
  ]);
  assert.match(describeRunProgress({ ...reading, remainingMs: 80 * 60000 }).at(-1), /预计还需约 1 小时 20 分钟$/);
  assert.deepEqual(describeRunProgress({ phase: 'waiting', waitedMs: 12400, maxWaitMs: 60000 }), ['正在等待可用内存，或等其他任务结束', '已等 12 秒，满 60 秒就改用一个线程']);
  assert.deepEqual(describeRunProgress({ phase: 'waiting' }), ['正在等待其他任务结束…']);

  assert.equal(describePerformance({ threads: 6, reason: '', rowsPerSecond: 12345 }), '6 个线程，平均每秒 12,345 行');
  assert.equal(describePerformance({ threads: 1, reason: '', rowsPerSecond: 0.01 }), '1 个线程，平均每秒不足 1 行');
  assert.equal(describePerformance({ threads: 1, reason: '输入合计不到 20 MB', rowsPerSecond: 0 }), '1 个线程（输入合计不到 20 MB）');
  assert.equal(describePerformance({ threads: 0, reason: '', rowsPerSecond: 0 }), '没有开始处理');
});
