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

  return Object.freeze({
    sampleMemory,
    // 累计一个阶段的耗时；阶段名由调用方以字面量给出。
    async measure(stage, work) {
      const from = now();
      try {
        return await work();
      } finally {
        stages.set(stage, (stages.get(stage) || 0) + (now() - from));
        sampleMemory();
      }
    },
    add(name, value) {
      if (!Object.hasOwn(counters, name)) throw new TypeError(`未知的导入统计项：${name}`);
      counters[name] += count(value);
    },
    addSharedStrings(provider) {
      if (!provider) return;
      sharedStrings.workbooks += 1;
      if (provider.mode === 'disk') sharedStrings.spilledWorkbooks += 1;
      sharedStrings.strings += count(provider.count);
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

module.exports = { PERFORMANCE_OPERATION, createImportMetrics, measureStage };
