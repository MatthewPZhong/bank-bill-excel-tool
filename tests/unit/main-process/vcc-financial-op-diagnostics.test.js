'use strict';

// v3.2.29：VCC 财务OP 诊断事件写入活动日志的文案。日志只含数量、耗时、内存与标识符，不含文件名、路径和单元格内容。
const test = require('node:test');
const assert = require('node:assert/strict');
const { ADMISSION_OPERATION, describeVccDiagnostic } = require('../../../src/main-process/vcc-financial-op-diagnostics');
const { PERFORMANCE_OPERATION, combineMetrics, createImportMetrics, measureStage, runMeasured } = require('../../../src/backend/vcc-financial-op/import-metrics');

const MIB = 1024 * 1024;

test('性能统计：按阶段累计耗时，失败的阶段也计入，内存取峰值，拒绝未知统计项', async () => {
  let clock = 1000;
  let usage = { heapUsed: 10, external: 5, rss: 100 };
  const metrics = createImportMetrics({ now: () => clock, memoryUsage: () => usage });
  assert.equal(await metrics.measure('scan', async () => { clock += 250; return '结果'; }), '结果');
  await assert.rejects(metrics.measure('scan', async () => { clock += 50; throw new Error('扫描失败'); }), /扫描失败/);
  usage = { heapUsed: 40, external: 20, rss: 900 };
  metrics.sampleMemory();
  usage = { heapUsed: 1, external: 1, rss: 1 };
  metrics.add('rows', 20);
  metrics.add('rows', 5);
  metrics.add('files', Number.NaN);
  assert.throws(() => metrics.add('fileName', 1), TypeError);
  metrics.addSharedStrings(null);
  metrics.addSharedStrings({ mode: 'memory', count: 3 });
  metrics.addSharedStrings({ mode: 'disk', count: 7, diskReads: 4, cacheHits: 2, cacheMisses: 1 });
  clock += 700;
  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot, { totalMs: 1000, stageMs: { scan: 300 }, files: 0, sheets: 0, rows: 25, sourceBytes: 0,
    sharedStrings: { workbooks: 2, spilledWorkbooks: 1, strings: 10, diskReads: 4, cacheHits: 2, cacheMisses: 1 },
    peakIsolateBytes: 60, peakRssBytes: 900 });
  // 未开启统计时直接执行，保持同步返回。
  assert.equal(measureStage(null, 'scan', () => 7), 7);
});

test('性能记录写成可读日志：行速、分阶段耗时、读盘次数与内存峰值', () => {
  const entry = describeVccDiagnostic({ operation: PERFORMANCE_OPERATION, action: 'inspect-plan', completed: true,
    totalMs: 20000, stageMs: { hash: 1000, open: 8000, scan: 9000, corrections: 2000 }, files: 2, sheets: 3, rows: 1000000,
    sourceBytes: 300 * MIB, sharedStrings: { workbooks: 2, spilledWorkbooks: 1, strings: 9000000, diskReads: 231590, cacheHits: 5, cacheMisses: 6 },
    peakIsolateBytes: 520 * MIB, peakRssBytes: 700 * MIB });
  assert.deepEqual(entry, {
    level: 'info',
    message: 'VCC 财务OP预检性能记录',
    details: [
      '数据量：文件 2 个，300 MB；工作表 3 张；1000000 行',
      '耗时：20.0 秒，约 50000 行/秒',
      '分阶段：文件校验 1.0 秒；打开与共享字符串 8.0 秒；识别表头 9.0 秒；补录检查 2.0 秒',
      '共享字符串：9000000 条，写到临时文件的工作簿 1/2 个；读盘 231590 次，缓存命中 5 次，未命中 6 次',
      '内存峰值：单个线程 520 MB，整个进程 700 MB'
    ]
  });
  const partial = describeVccDiagnostic({ operation: PERFORMANCE_OPERATION, action: 'import', completed: false });
  assert.equal(partial.message, 'VCC 财务OP正式导入性能记录（未完成）');
  assert.equal(partial.details.some((line) => line.startsWith('分阶段')), false);
});

test('多个线程的性能记录合并为整批合计：数量相加、内存取最大，写明同时检查的文件数', () => {
  const thread = (rows, peak) => ({ operation: PERFORMANCE_OPERATION, action: 'inspect-file', completed: true, totalMs: 9000, stageMs: { scan: 8000 },
    files: 1, sheets: 2, rows, sourceBytes: 10 * MIB, sharedStrings: { workbooks: 1, spilledWorkbooks: 1, strings: 100, diskReads: 7, cacheHits: 1, cacheMisses: 2 },
    peakIsolateBytes: peak, peakRssBytes: 800 * MIB });
  const combined = combineMetrics([thread(300000, 200 * MIB), thread(100000, 240 * MIB)], { action: 'inspect-plan', completed: true, threads: 2, totalMs: 10000.4 });
  assert.deepEqual(describeVccDiagnostic(combined), {
    level: 'info',
    message: 'VCC 财务OP预检性能记录',
    details: [
      '数据量：文件 2 个，20 MB；工作表 4 张；400000 行',
      '耗时：10.0 秒，约 40000 行/秒，同时检查 2 个文件',
      '共享字符串：200 条，写到临时文件的工作簿 2/2 个；读盘 14 次，缓存命中 2 次，未命中 4 次',
      '内存峰值：单个线程 240 MB，整个进程 800 MB'
    ]
  });
  const empty = combineMetrics([], { action: 'inspect-plan', completed: false, threads: 4, totalMs: 12 });
  assert.equal(describeVccDiagnostic(empty).message, 'VCC 财务OP预检性能记录（未完成）');
});

test('动作结束时一定回传一条性能诊断：成功、失败都有，并写明是否完成', async () => {
  const posted = [];
  const post = (message) => posted.push(message);
  assert.equal(await runMeasured('inspect-file', post, async (metrics) => { metrics.add('rows', 3); return '结果'; }), '结果');
  await assert.rejects(runMeasured('import', post, async () => { throw new Error('读取失败'); }), /读取失败/);
  assert.deepEqual(posted.map(({ type, diagnostic }) => [type, diagnostic.operation, diagnostic.action, diagnostic.completed, diagnostic.rows]),
    [['diagnostic', PERFORMANCE_OPERATION, 'inspect-file', true, 3], ['diagnostic', PERFORMANCE_OPERATION, 'import', false, 0]]);
});

test('每种退回原来方式的原因都有中文说明', () => {
  for (const reason of ['unqualified', 'wait-timeout', 'budget-unavailable', 'sample-unavailable', 'limit-exceeded', 'admission-failed']) {
    const entry = describeVccDiagnostic({ operation: ADMISSION_OPERATION, action: 'import', reason, threads: 1 });
    assert.equal(entry.message, 'VCC 财务OP正式导入内存档位');
    assert.match(entry.details[0], /单线程方式/, reason);
  }
});

test('内存档位记录写明选档原因、线程数与等待时间', () => {
  const entry = describeVccDiagnostic({ operation: ADMISSION_OPERATION, action: 'inspect-plan', reason: 'admitted',
    profileId: 'vcc-inspect-x4-v1', threads: 4, waitedMs: 1500, availableBytes: 9 * 1024 * MIB });
  assert.deepEqual(entry, { level: 'info', message: 'VCC 财务OP预检内存档位',
    details: ['已按可用内存选定档位', '档位：vcc-inspect-x4-v1', '线程数：4；等待 1.5 秒；当时可用内存 9216 MB'] });
});

test('其余诊断只写步骤与代码；非标识符文本一律写作「未知」，不把路径与内容带进日志', () => {
  assert.deepEqual(describeVccDiagnostic({ operation: 'vcc-import-wal-checkpoint', code: 'ERR_SQLITE_ERROR', message: '/Users/someone/机密.sqlite 无法截断' }), {
    level: 'warning', message: 'VCC 财务OP后台收尾步骤未完成（不影响已完成的业务结果）',
    details: ['步骤：vcc-import-wal-checkpoint', '代码：ERR_SQLITE_ERROR']
  });
  const hostile = [
    null,
    { operation: '/Users/someone/机密.xlsx', code: '客户 甲' },
    { operation: PERFORMANCE_OPERATION, action: '机密/文件.xlsx', stageMs: { '机密 阶段': 5 }, rows: '机密', sharedStrings: { strings: '机密' } },
    { operation: ADMISSION_OPERATION, action: '机密 动作', reason: '机密 原因', profileId: '机密 档位', threads: '机密' }
  ];
  for (const diagnostic of hostile) {
    const entry = describeVccDiagnostic(diagnostic);
    assert.doesNotMatch(JSON.stringify(entry), /机密|someone|客户/);
  }
});
