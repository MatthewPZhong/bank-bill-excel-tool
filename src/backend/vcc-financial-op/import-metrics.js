'use strict';

const { performance } = require('node:perf_hooks');

// VCC 导入各阶段的耗时、数据量、共享字符串读盘次数与内存峰值，写入诊断日志，用于判断慢在哪一步。
//   只收数量、耗时与内存：不收文件名、路径、工作表名和单元格内容。
const PERFORMANCE_OPERATION = 'vcc-import-performance';
const COUNTER_NAMES = Object.freeze(['files', 'sheets', 'rows', 'sourceBytes']);
const SHARED_STRING_NAMES = Object.freeze(['workbooks', 'spilledWorkbooks', 'strings', 'diskReads', 'cacheHits', 'cacheMisses']);

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function createImportMetrics({ now = () => performance.now(), memoryUsage = () => process.memoryUsage() } = {}) {
  const startedAt = now();
  const stages = new Map();
  const counters = Object.fromEntries(COUNTER_NAMES.map((name) => [name, 0]));
  const sharedStrings = Object.fromEntries(SHARED_STRING_NAMES.map((name) => [name, 0]));
  let peakIsolateBytes = 0;
  let peakRssBytes = 0;

  function sampleMemory() {
    const usage = memoryUsage();
    // 堆与 external 属于本线程；RSS 是整个进程的合计。
    peakIsolateBytes = Math.max(peakIsolateBytes, count(usage.heapUsed) + count(usage.external));
    peakRssBytes = Math.max(peakRssBytes, count(usage.rss));
  }

  function record(stage, from) {
    stages.set(stage, (stages.get(stage) || 0) + (now() - from));
    sampleMemory();
  }

  return Object.freeze({
    sampleMemory,
    // 累计一个阶段的耗时；阶段名由调用方以字面量给出。
    async measure(stage, work) {
      const from = now();
      try { return await work(); } finally { record(stage, from); }
    },
    // 同步的一步，例如数据库事务中途不能让出执行的语句。
    measureSync(stage, work) {
      const from = now();
      try { return work(); } finally { record(stage, from); }
    },
    add(name, value) {
      if (!Object.hasOwn(counters, name)) throw new TypeError(`未知的导入统计项：${name}`);
      counters[name] += count(value);
    },
    // shared：同一个文件由几个线程一起读时，其他线程只计读盘与缓存，文件数和条数只计一次。
    addSharedStrings(provider, { shared = false } = {}) {
      if (!provider) return;
      if (!shared) {
        sharedStrings.workbooks += 1;
        if (provider.mode === 'disk') sharedStrings.spilledWorkbooks += 1;
        sharedStrings.strings += count(provider.count);
      }
      for (const name of ['diskReads', 'cacheHits', 'cacheMisses']) sharedStrings[name] += count(provider[name]);
    },
    snapshot() {
      sampleMemory();
      return Object.freeze({
        totalMs: Math.round(now() - startedAt),
        stageMs: Object.freeze(Object.fromEntries([...stages].map(([stage, value]) => [stage, Math.round(value)]))),
        ...counters,
        sharedStrings: Object.freeze({ ...sharedStrings }),
        peakIsolateBytes,
        peakRssBytes
      });
    }
  });
}

// 未开启统计时直接执行，不产生额外开销。
function measureStage(metrics, stage, work) {
  return metrics ? metrics.measure(stage, work) : work();
}

function measureStageSync(metrics, stage, work) {
  return metrics ? metrics.measureSync(stage, work) : work();
}

// 执行一个动作；无论成功、失败还是取消，结束时都回传一条性能诊断。post 是 Worker 的 postMessage。
async function runMeasured(action, post, work) {
  const metrics = createImportMetrics();
  let completed = false;
  try {
    const result = await work(metrics);
    completed = true;
    return result;
  } finally {
    post({ type: 'diagnostic', diagnostic: { operation: PERFORMANCE_OPERATION, action, completed, ...metrics.snapshot() } });
  }
}

// 多个线程各自的性能诊断 → 整批合计。数量相加，内存取最大；总耗时与线程数由调用方给出。
//   不合计分阶段耗时：各线程同时进行，相加后会超过总耗时，反而看不出快慢。
function combineMetrics(diagnostics, { action, completed, threads, totalMs }) {
  const sum = (read) => diagnostics.reduce((total, item) => total + count(read(item)), 0);
  const highest = (read) => diagnostics.reduce((peak, item) => Math.max(peak, count(read(item))), 0);
  return Object.freeze({
    operation: PERFORMANCE_OPERATION, action, completed, threads, totalMs: Math.round(totalMs), stageMs: Object.freeze({}),
    ...Object.fromEntries(COUNTER_NAMES.map((name) => [name, sum((item) => item[name])])),
    sharedStrings: Object.freeze(Object.fromEntries(SHARED_STRING_NAMES.map((name) => [name, sum((item) => item.sharedStrings?.[name])]))),
    peakIsolateBytes: highest((item) => item.peakIsolateBytes),
    peakRssBytes: highest((item) => item.peakRssBytes)
  });
}

module.exports = { PERFORMANCE_OPERATION, combineMetrics, createImportMetrics, measureStage, measureStageSync, runMeasured };
