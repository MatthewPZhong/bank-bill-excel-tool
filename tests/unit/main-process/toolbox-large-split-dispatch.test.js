// v3.0.9 子任务 T4 单测 —— toolbox-large-split-dispatch（主侧 dispatch）+ 最小真 worker 冒烟。
//
// 覆盖（TechDoc §六 T4 测试要求 + §四 4.3 协议 + §七接缝契约）：
//   A. 桩 worker 协议（注入 fixture worker，验 dispatch 协议处理，不跑真 backend）：
//      - done → resolve(result)（result 原样透传；scanFields / exportFilter 两种 op）
//      - error → reject(deserializeError)：还原 name / message / detailLines（跨进程错误契约）
//      - 非零 exit → reject（worker.on('exit') 兜底）
//      - jobId 过滤：错 jobId 的 done 被忽略，只认匹配 jobId 的 done
//      - progress / log 透传（onProgress / onLog 回调）
//   B. 最小真 worker 冒烟（真 new Worker + 真 backend）：造 2 sheet 小 .xlsx（第二 sheet 重复表头模拟续页），
//      真 dispatchLargeSplit 跑 op='scanFields' → 拿到 valuesByField，证明 worker 拓扑（main→worker→T3→T1）通。
//
// 注：A 组用 __test_only_set_worker_script__ 注入桩 worker（照搬 run-check-multiworker 测试注入范式）；
//   每个 case 后还原默认 worker entry，避免污染 B 组真 worker。

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');

const dispatchMod = require('../../../src/main-process/toolbox-large-split-dispatch');
const { dispatchLargeSplit, __test_only_set_worker_script__, DEFAULT_WORKER_ENTRY } = dispatchMod;

const FIXTURES = path.join(__dirname, '__fixtures__');
const STUB_DONE = path.join(FIXTURES, 'toolbox-split-stub-done.js');
const STUB_ERROR = path.join(FIXTURES, 'toolbox-split-stub-error.js');
const STUB_EXIT = path.join(FIXTURES, 'toolbox-split-stub-exit.js');
const STUB_WRONG_JOBID = path.join(FIXTURES, 'toolbox-split-stub-wrong-jobid.js');
const STUB_OOM = path.join(FIXTURES, 'toolbox-split-stub-oom.js');
const BATCH_CONTEXT = Object.freeze({
  batchId: 41,
  batchNumber: '2026-08-11-001',
  taskRunId: 'toolbox-task-1',
  taskKey: 'toolbox:split:export',
  moduleId: 'toolbox',
  parentRunId: 'toolbox-parent-1',
  operationKey: 'toolbox:split:export:toolbox-task-1'
});

// ─────────────────────────────────────────────────────────────────
// A 组：桩 worker 协议
// ─────────────────────────────────────────────────────────────────
test.describe('T4 toolbox-large-split-dispatch（桩 worker 协议）', () => {
  test.afterEach(() => {
    // 每个 case 后还原默认生产 worker entry（避免污染后续真 worker 冒烟）。
    __test_only_set_worker_script__(null);
  });

  test('A1. done → resolve(result)：scanFields result 原样透传', async () => {
    __test_only_set_worker_script__(STUB_DONE);
    const { promise } = dispatchLargeSplit({ op: 'scanFields', filePath: '/fake/x.xlsx' });
    const result = await promise;
    assert.deepEqual(result, { headers: ['A', 'B'], valuesByField: { A: ['a1', 'a2'], B: ['b1'] } },
      'scanFields 的 done result 应原样 resolve');
  });

  test('A2. done → resolve(result)：exportFilter result 原样透传 + onProgress/onLog 被调用', async () => {
    __test_only_set_worker_script__(STUB_DONE);
    const progressEvents = [];
    const logEntries = [];
    const { promise } = dispatchLargeSplit({
      op: 'exportFilter',
      filePath: '/fake/x.xlsx',
      field: 'A',
      values: ['a1'],
      savePath: '/fake/out.xlsx',
      batchContext: BATCH_CONTEXT,
      onProgress: (p) => progressEvents.push(p),
      onLog: (e) => logEntries.push(e)
    });
    const result = await promise;
    assert.deepEqual(result, { matchedCount: 123 }, 'exportFilter 的 done result 应原样 resolve');
    assert.equal(progressEvents.length, 1, 'onProgress 应被调用一次');
    assert.deepEqual(progressEvents[0], { phase: 'scan', pct: 50 }, 'progress payload 透传');
    assert.equal(logEntries.length, 1, 'onLog 应被调用一次');
    assert.equal(logEntries[0].message, 'stub-progress', 'log entry 透传');
  });

  test('A3. error → reject(deserializeError)：还原 name / message / detailLines', async () => {
    __test_only_set_worker_script__(STUB_ERROR);
    const { promise } = dispatchLargeSplit({ op: 'scanFields', filePath: '/fake/x.xlsx' });
    await assert.rejects(promise, (err) => {
      assert.equal(err.name, 'ToolboxSharedStringsTooLargeError', 'error.name 跨进程还原');
      assert.equal(err.message, '文件文本量过大，超出处理能力', 'error.message 跨进程还原');
      assert.ok(Array.isArray(err.detailLines), 'detailLines 应还原为数组');
      assert.equal(err.detailLines.length, 2, 'detailLines 条数还原');
      assert.match(err.detailLines[0], /1\.50 GB/, 'detailLines 内容还原');
      return true;
    });
  });

  test('A4. 非零 exit → reject（worker.on(exit) 兜底，无 done/error 时）', async () => {
    __test_only_set_worker_script__(STUB_EXIT);
    const { promise } = dispatchLargeSplit({ op: 'scanFields', filePath: '/fake/x.xlsx' });
    await assert.rejects(promise, (err) => {
      assert.match(err.message, /异常退出.*code=1/, 'exit 兜底 reject 应反映非零退出码');
      return true;
    });
  });

  test('A4a. 合并作业的异常退出提示写「合并」，拆分作业仍写「大文件拆分」', async () => {
    __test_only_set_worker_script__(STUB_EXIT);
    await assert.rejects(dispatchLargeSplit({ op: 'mergeFiles', filePaths: ['/fake/a.xlsx'], savePath: '/fake/out.xlsx' }).promise,
      { message: '工具箱合并 worker 异常退出（code=1）', workerExitCode: 1 });
    await assert.rejects(dispatchLargeSplit({ op: 'exportFilter', filePath: '/fake/x.xlsx' }).promise,
      { message: '工具箱大文件拆分 worker 异常退出（code=1）' });
  });

  test('A4b. 堆到达 resourceLimits 被 V8 强杀 → 中文可解释错误，保留原 code 与 cause', async () => {
    __test_only_set_worker_script__(STUB_OOM);
    const MiB = 1024 ** 2;
    const { promise, closed } = dispatchLargeSplit({
      op: 'scanMetadata',
      filePath: '/fake/x.xlsx',
      executionMemoryConfig: {
        version: 1, profileId: 'split-oom-test', policyDigest: 'a'.repeat(64), phaseKey: 'split-prepare',
        phaseMemoryBytes: 256 * MiB, systemReserveBytes: 128 * MiB,
        sstMemoryBytes: 4 * MiB, sstCacheBytes: MiB, styleCacheBytes: MiB,
        sqliteAggregateCacheBytes: 8 * MiB, maxOpenConnections: 2,
        maxInFlightBytes: 4 * MiB, maxSingleRecordBytes: MiB,
        workerLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
        validatedEvidenceId: 'test-only'
      }
    });
    await assert.rejects(promise, (err) => {
      assert.equal(err.message, '文件数据量过大，超出处理能力');
      assert.equal(err.code, 'ERR_WORKER_OUT_OF_MEMORY');
      assert.ok(Array.isArray(err.detailLines) && err.detailLines.length === 2);
      assert.match(err.detailLines[0], /约 32 MB 的内存上限/);
      assert.equal(err.detailLines[1], '请拆分文件后分批重试。');
      assert.equal(err.cause && err.cause.code, 'ERR_WORKER_OUT_OF_MEMORY');
      return true;
    });
    assert.equal((await closed).spawned, true);
  });

  test('A5. jobId 过滤：错 jobId 的 done 被忽略，只认匹配 jobId 的 done', async () => {
    __test_only_set_worker_script__(STUB_WRONG_JOBID);
    const { promise } = dispatchLargeSplit({
      op: 'exportFilter',
      filePath: '/fake/x.xlsx',
      field: 'A',
      values: ['a'],
      batchContext: BATCH_CONTEXT
    });
    const result = await promise;
    // 桩 worker 先发 matchedCount:-999（错 jobId，应忽略），再发 matchedCount:7（正确 jobId）。
    assert.deepEqual(result, { matchedCount: 7 }, '应忽略错 jobId 的 done，只 resolve 匹配 jobId 的 result');
  });

  test('A6. 默认 worker entry 指向生产 large-split-worker（注入还原后）', () => {
    __test_only_set_worker_script__(null);
    assert.match(DEFAULT_WORKER_ENTRY, /toolbox-xlsx-stream[\\/]large-split-worker\.js$/,
      'DEFAULT_WORKER_ENTRY 应解析到生产 worker 入口');
    assert.ok(fs.existsSync(DEFAULT_WORKER_ENTRY), 'worker entry 文件应真实存在');
  });

  test('A7. 有输出副作用的 exact7 只在 structured-clone receiver 校验', async () => {
    __test_only_set_worker_script__(null);
    await assert.rejects(
      dispatchLargeSplit({
        op: 'exportFilter',
        filePath: '/fake/x.xlsx',
        field: 'A',
        values: ['a'],
        savePath: '/fake/out.xlsx'
      }).promise,
      /batchContext 缺失/
    );
    await assert.rejects(
      dispatchLargeSplit({
        op: 'exportMultiFilters',
        filePath: '/fake/x.xlsx',
        groups: [],
        batchContext: { batchId: 1 }
      }).promise,
      /exact-7/
    );
  });

  test('A8. 业务结果等待真实退出，closed 独立返回退出事实', async () => {
    __test_only_set_worker_script__(STUB_DONE);
    const job = dispatchLargeSplit({ op: 'scanFields', filePath: '/fake/x.xlsx' });
    let exited = false;
    job.closed.then(() => { exited = true; });
    await job.promise;
    assert.equal(exited, true);
    const fact = await job.closed;
    assert.equal(fact.spawned, true);
    assert.ok(Number.isInteger(fact.exitCode));
  });

  test('A9. 消息复制失败也等待 worker 退出，不泄漏载体', async () => {
    __test_only_set_worker_script__(STUB_DONE);
    const job = dispatchLargeSplit({ op: 'scanFields', filePath: '/fake/x.xlsx', values: () => {} });
    let exited = false;
    job.closed.then(() => { exited = true; });
    await assert.rejects(job.promise, { name: 'DataCloneError' });
    assert.equal(exited, true);
    assert.equal((await job.closed).spawned, true);
  });

  test('A10. 创建失败和异常 exit 均有可等待的关闭事实', async () => {
    __test_only_set_worker_script__('invalid-relative-worker-entry');
    const failed = dispatchLargeSplit({ op: 'scanFields', filePath: '/fake/x.xlsx' });
    await assert.rejects(failed.promise, { code: 'ERR_WORKER_PATH' });
    assert.deepEqual(await failed.closed, { spawned: false, exitCode: null });
    __test_only_set_worker_script__(STUB_EXIT);
    const crashed = dispatchLargeSplit({ op: 'scanFields', filePath: '/fake/x.xlsx' });
    await assert.rejects(crashed.promise, /异常退出/);
    assert.deepEqual(await crashed.closed, { spawned: true, exitCode: 1 });
  });
});

// ─────────────────────────────────────────────────────────────────
// B 组：最小真 worker 冒烟（真 new Worker + 真 backend T3/T1）
//   造 2 sheet 小 .xlsx（sheet2 重复 sheet1 表头 → 续页语义），真 dispatch 跑 scanFields。
// ─────────────────────────────────────────────────────────────────
test.describe('T4 toolbox-large-split-dispatch（最小真 worker 冒烟）', () => {
  let tmpdir = null;

  test.before(() => {
    __test_only_set_worker_script__(null); // 确保用生产 worker entry
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbx-split-t4-'));
  });
  test.after(() => {
    if (tmpdir) { try { fs.rmSync(tmpdir, { recursive: true, force: true }); } catch (_e) {} }
  });

  // 造一个 2 sheet xlsx：表头 [渠道, 币种, 金额]；sheet1 + sheet2（sheet2 首行重复表头 = 续页）。
  async function makeTwoSheetXlsx(filePath) {
    const wb = new ExcelJS.Workbook();
    const headers = ['渠道', '币种', '金额'];
    const ws1 = wb.addWorksheet('S1');
    ws1.getColumn(2).width = 23;
    const header1 = ws1.addRow(headers);
    header1.getCell(1).font = { bold: true, color: { argb: 'FFFF0000' } };
    ws1.addRow(['ALIPAY', 'CNY', '100']);
    const workerStyledRow1 = ws1.addRow(['WECHAT', 'USD', '200']);
    workerStyledRow1.getCell(2).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFFFFF00' }
    };
    ws1.addRow(['ALIPAY', 'CNY', '300']); // 渠道/币种重复，验证去重
    const ws2 = wb.addWorksheet('S2');
    ws2.addRow(headers); // 重复表头（续页）→ 应被跳过，不计入数据/去重
    ws2.addRow(['UNIONPAY', 'HKD', '400']);
    const workerStyledRow2 = ws2.addRow(['WECHAT', 'USD', '500']); // WECHAT/USD 跨 sheet 重复
    workerStyledRow2.getCell(2).font = { italic: true, color: { argb: 'FF0000FF' } };
    await wb.xlsx.writeFile(filePath);
  }

  test('B1. 真 worker 拓扑跑通 scanFields：拿到正确 headers + valuesByField（多 sheet 续页 + 去重）', async () => {
    const filePath = path.join(tmpdir, 'two-sheet.xlsx');
    await makeTwoSheetXlsx(filePath);

    const { promise } = dispatchLargeSplit({ op: 'scanFields', filePath });
    const result = await promise;

    assert.ok(result && typeof result === 'object', 'scanFields 应返回对象');
    assert.deepEqual(result.headers, ['渠道', '币种', '金额'], 'headers 应为逻辑表头');
    assert.equal(result.dataRowCount, 5, '跨 Sheet 重复表头不计入数据行数');
    assert.ok(result.valuesByField && typeof result.valuesByField === 'object', 'valuesByField 应为对象');

    // 渠道：ALIPAY / WECHAT / UNIONPAY（首现序、去重；sheet2 重复表头不计入）。
    assert.deepEqual(result.valuesByField['渠道'], ['ALIPAY', 'WECHAT', 'UNIONPAY'],
      '渠道列去重值（跨 sheet 合并 + 首现序）');
    // 币种：CNY / USD / HKD。
    assert.deepEqual(result.valuesByField['币种'], ['CNY', 'USD', 'HKD'], '币种列去重值');

    // 🚩 前端零改动契约：valuesByField 仅 {field:string[]}，不含 truncated / distinctSeen 元数据。
    for (const key of Object.keys(result.valuesByField)) {
      assert.ok(Array.isArray(result.valuesByField[key]), `valuesByField[${key}] 必须是 string[]`);
    }
    assert.deepEqual(Object.keys(result).sort(), ['dataRowCount', 'headers', 'valuesByField'],
      'scanFields result 增量返回可信 dataRowCount，保留 headers / valuesByField');
  });

  test('B2. 真 worker 拓扑跑通 exportFilter：按字段值过滤写出 + matchedCount 正确', async () => {
    const srcPath = path.join(tmpdir, 'two-sheet-src.xlsx');
    await makeTwoSheetXlsx(srcPath);
    const outPath = path.join(tmpdir, 'two-sheet-out.xlsx');

    // 按「渠道 ∈ {WECHAT}」过滤：sheet1 一行（WECHAT/USD/200）+ sheet2 一行（WECHAT/USD/500）= 2 行。
    const { promise } = dispatchLargeSplit({
      op: 'exportFilter',
      filePath: srcPath,
      field: '渠道',
      values: ['WECHAT'],
      savePath: outPath,
      batchContext: BATCH_CONTEXT
    });
    const result = await promise;

    assert.equal(result.matchedCount, 2, 'WECHAT 命中 2 行（跨 sheet）');
    assert.equal(result.inputDataRowCount, 5, '结果携带全部输入有效数据行数');
    assert.equal(result.outputId, 'split-1', '结果携带稳定 outputId');
    assert.ok(result.warningSummary && typeof result.warningSummary.warningCount === 'number',
      '结果携带有界 warning summary');
    assert.ok(result.styleStats && result.styleStats.actualCounts,
      '结果携带样式预算与实际计数');
    assert.ok(fs.existsSync(outPath), '应写出过滤后的 xlsx');

    // readback 校验产物（小文件直接 ExcelJS 读）。
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(outPath);
    const ws = wb.worksheets[0];
    // 表头 1 行 + 命中 2 行 = 3 行。
    assert.equal(ws.rowCount, 3, '产物应有表头 + 2 命中行');
    assert.equal(ws.getColumn(2).width, 23, 'Worker 输出重放首个逻辑表的列宽');
    assert.equal(ws.getCell('A1').font.bold, true, 'Worker 输出保留表头样式');
    assert.equal(ws.getCell('B2').fill.fgColor.argb, 'FFFFFF00', 'Worker 输出保留 S1 数据样式');
    assert.equal(ws.getCell('B3').font.italic, true, 'Worker 输出保留 S2 数据样式');
    assert.equal(ws.getCell('B3').font.color.argb, 'FF0000FF');
  });

  test('B2a. 作业成功时 onStats 收到 worker 的内存峰值、堆上限与耗时；回调抛错不影响结果', async () => {
    const srcPath = path.join(tmpdir, 'stats-src.xlsx');
    await makeTwoSheetXlsx(srcPath);
    const received = [];
    const run = (name, onStats) => dispatchLargeSplit({
      op: 'exportFilter',
      filePath: srcPath,
      field: '渠道',
      values: ['WECHAT'],
      savePath: path.join(tmpdir, name),
      batchContext: BATCH_CONTEXT,
      onStats
    }).promise;
    const result = await run('stats-out.xlsx', (stats) => { received.push(stats); });
    assert.equal(result.matchedCount, 2);
    assert.equal(received.length, 1);
    assert.deepEqual(Object.keys(received[0]).sort(), ['elapsedMs', 'heapSizeLimitBytes', 'peakHeapUsedBytes', 'peakRssBytes']);
    for (const key of Object.keys(received[0])) assert.ok(Number.isFinite(received[0][key]) && received[0][key] >= 0, key);
    assert.ok(received[0].peakHeapUsedBytes > 0 && received[0].peakHeapUsedBytes < received[0].heapSizeLimitBytes);
    assert.ok(received[0].peakRssBytes >= received[0].peakHeapUsedBytes);
    assert.equal('stats' in result, false, '统计不进入作业结果');

    const again = await run('stats-out-2.xlsx', () => { throw new Error('日志盘已满'); });
    assert.equal(again.matchedCount, 2, 'onStats 抛错不影响作业结果');
  });

  test('B3. 真 worker 拓扑跑通 exportMultiFilters：多个结果共用一次作业', async () => {
    const srcPath = path.join(tmpdir, 'two-sheet-multi-src.xlsx');
    await makeTwoSheetXlsx(srcPath);
    const channelPath = path.join(tmpdir, 'multi-alipay.xlsx');
    const currencyPath = path.join(tmpdir, 'multi-usd.xlsx');
    const emptyPath = path.join(tmpdir, 'multi-empty.xlsx');

    const { promise } = dispatchLargeSplit({
      op: 'exportMultiFilters',
      filePath: srcPath,
      groups: [
        { fileName: 'ALIPAY.xlsx', field: '渠道', values: ['ALIPAY'], savePath: channelPath },
        { fileName: 'USD.xlsx', field: '币种', values: ['USD'], savePath: currencyPath },
        { fileName: 'EMPTY.xlsx', field: '渠道', values: ['NONE'], savePath: emptyPath }
      ],
      batchContext: BATCH_CONTEXT
    });
    const result = await promise;

    assert.deepEqual(result.files.map((file) => file.matchedCount), [2, 2, 0]);
    assert.equal(result.inputDataRowCount, 5, '多输出作业只统计一次全部输入有效数据行数');
    for (const filePath of [channelPath, currencyPath, emptyPath]) {
      assert.equal(fs.existsSync(filePath), true, `${filePath} 应生成`);
    }
  });
});
