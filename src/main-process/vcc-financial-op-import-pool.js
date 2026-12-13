'use strict';

const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { deserializeError } = require('./serialize-error');
const { combineMetrics } = require('../backend/vcc-financial-op/import-metrics');

const INSPECT_WORKER_PATH = path.join(__dirname, '../backend/vcc-financial-op/inspect-worker-entry.js');
const CANCELLED_CODE = 'vcc-import-cancelled';
// 预检只读文件、没有要回滚的内容：发出取消后这么久仍不退出，就直接结束该线程。
const CANCEL_GRACE_MS = 10000;

// 各文件的行数 → 整批合计。多个文件同时在读，逐个文件的行数会来回跳，所以只报合计。
//   同一阶段内换了工作表，行数从头计起；补录检查重读同一批行，单独计数，不并入“已读取”。
function createProgressTotals(fileCount, onProgress) {
  const files = new Map();
  let completedFiles = 0;

  function emit() {
    if (typeof onProgress !== 'function') return;
    const totals = { scan: 0, corrections: 0 };
    for (const counters of files.values()) {
      for (const stage of Object.keys(totals)) totals[stage] += counters[stage].finished + counters[stage].current;
    }
    onProgress({ phase: 'preflight', fileCount, completedFiles, rows: totals.scan, correctionRows: totals.corrections });
  }

  return Object.freeze({
    emit,
    update(index, event) {
      if (!event || typeof event !== 'object') return;
      if (!files.has(index)) {
        files.set(index, { scan: { sheetName: null, finished: 0, current: 0 }, corrections: { sheetName: null, finished: 0, current: 0 } });
      }
      const counter = files.get(index)[event.stage === 'corrections' ? 'corrections' : 'scan'];
      if (counter.sheetName !== event.sheetName) {
        counter.finished += counter.current;
        counter.sheetName = event.sheetName;
      }
      counter.current = Number(event.rows) || 0;
      emit();
    },
    complete() {
      completedFiles += 1;
      emit();
    }
  });
}

// 多个文件同时预检：每个文件一个 Worker，最多同时 threads 个，按选择顺序派发；results 与 filePaths 同序。
//   出错时与逐个处理一致：报告序号最小的那个文件的错误。序号更大的文件已没有意义，立即取消；
//   序号更小的仍可能出错，等它们结束。
// 返回 { promise, closed, cancel, terminate }：promise 在所有 Worker 退出后才有结果，closed 同时完成，
//   调用方据此归还内存额度。
function startInspectionPool({
  filePaths, threads, createWorker, resourceLimits, payload = {}, onProgress = null, onDiagnostic = null,
  cancelGraceMs = CANCEL_GRACE_MS, now = () => performance.now()
}) {
  const results = new Array(filePaths.length);
  const running = new Map();
  const diagnostics = [];
  const totals = createProgressTotals(filePaths.length, onProgress);
  const startedAt = now();
  let nextIndex = 0;
  let failure = null;
  let cancelRequested = false;
  let finished = false;
  let resolvePromise;
  let rejectPromise;
  let resolveClosed;
  const promise = new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  function reportDiagnostic(diagnostic) {
    if (typeof onDiagnostic !== 'function') return;
    try { onDiagnostic(diagnostic); } catch (_error) { /* 诊断不可阻断业务 */ }
  }

  function requestCancel(entry) {
    if (entry.graceTimer) return;
    try { entry.worker.postMessage({ type: 'cancel' }); } catch (_error) { /* exit 事件收口 */ }
    entry.graceTimer = setTimeout(() => { entry.worker.terminate(); }, cancelGraceMs);
    if (typeof entry.graceTimer.unref === 'function') entry.graceTimer.unref();
  }

  function recordFailure(index, error) {
    if (failure && failure.index <= index) return;
    failure = { index, error };
    for (const [other, entry] of running) if (other > index) requestCancel(entry);
  }

  function launch(index) {
    let worker;
    try {
      worker = createWorker(INSPECT_WORKER_PATH, {
        workerData: { action: 'inspect-file', payload: { ...payload, filePath: filePaths[index] } },
        ...(resourceLimits ? { resourceLimits } : {})
      });
    } catch (error) {
      recordFailure(index, error);
      return;
    }
    const entry = { worker, settled: false, graceTimer: null };
    running.set(index, entry);
    const fail = (error) => {
      if (entry.settled) return;
      entry.settled = true;
      recordFailure(index, error);
    };
    worker.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'progress') totals.update(index, message.progress);
      else if (message.type === 'diagnostic') {
        diagnostics.push(message.diagnostic);
        reportDiagnostic(message.diagnostic);
      } else if (message.type === 'result' && !entry.settled) {
        entry.settled = true;
        results[index] = message.result;
        totals.complete();
      } else if (message.type === 'error') fail(deserializeError(message.error));
    });
    worker.on('error', fail);
    worker.on('exit', (code) => {
      fail(new Error(`VCC 财务OP预检线程退出但未返回结果（code ${code}）`));
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
      running.delete(index);
      advance();
    });
  }

  function advance() {
    while (!failure && !cancelRequested && running.size < threads && nextIndex < filePaths.length) {
      launch(nextIndex);
      nextIndex += 1;
    }
    if (finished || running.size > 0) return;
    finished = true;
    reportDiagnostic(combineMetrics(diagnostics, {
      action: 'inspect-plan', completed: !failure && !cancelRequested, threads, totalMs: now() - startedAt
    }));
    if (cancelRequested) rejectPromise(Object.assign(new Error('已取消预检'), { code: CANCELLED_CODE, detailLines: [] }));
    else if (failure) rejectPromise(failure.error);
    else resolvePromise(results);
    resolveClosed();
  }

  totals.emit();
  advance();
  return Object.freeze({
    promise,
    closed,
    cancel() {
      if (finished || cancelRequested) return;
      cancelRequested = true;
      for (const entry of running.values()) requestCancel(entry);
      advance();
    },
    async terminate() {
      await Promise.all([...running.values()].map((entry) => entry.worker.terminate()));
    }
  });
}

module.exports = { INSPECT_WORKER_PATH, startInspectionPool };
