'use strict';

const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { deserializeError } = require('./serialize-error');
const { createWorkerTempDirectory } = require('./vcc-financial-op-worker-temp');
const { vccInspectThreadLimit } = require('./execution-descriptors/vcc-memory-profiles');
const { combineMetrics } = require('../backend/vcc-financial-op/import-metrics');
const { createSheetClaimsBuffer, openSheetClaims } = require('../backend/vcc-financial-op/sheet-claims');
const { countWorksheets } = require('../backend/vcc-financial-op/workbook-reader');

const INSPECT_WORKER_PATH = path.join(__dirname, '../backend/vcc-financial-op/inspect-worker-entry.js');
const CANCELLED_CODE = 'vcc-import-cancelled';
// 预检只读文件、没有要回滚的内容：发出取消后这么久仍不退出，就直接结束该线程。
const CANCEL_GRACE_MS = 10000;
// 数工作表只为决定线程数；文件在网络盘上读不动时不等它，按已经数到的张数继续。
const COUNT_TIMEOUT_MS = 5000;

// 各工作表的行数 → 整批合计。几个线程同时在读，逐张表的行数会来回跳，所以只报合计。
//   补录检查重读同一批行，单独计数，不并入“已读取”。
function createProgressTotals(fileCount, onProgress) {
  const sheets = { scan: new Map(), corrections: new Map() };
  const total = (stage) => [...sheets[stage].values()].reduce((sum, rows) => sum + rows, 0);
  let completedFiles = 0;

  function emit() {
    if (typeof onProgress !== 'function') return;
    onProgress({ phase: 'preflight', fileCount, completedFiles, rows: total('scan'), correctionRows: total('corrections') });
  }

  return Object.freeze({
    emit,
    update(index, event) {
      if (!event || typeof event !== 'object') return;
      sheets[event.stage === 'corrections' ? 'corrections' : 'scan'].set(`${index}/${event.sheetName}`, Number(event.rows) || 0);
      emit();
    },
    complete() {
      completedFiles += 1;
      emit();
    }
  });
}

// 同时最多用几个线程：按工作表总数、CPU 核数计算。工作表数读自 ZIP 目录，读不出来的文件按 1 张算，由预检报出原因。
//   取消或超时后立即返回，不等正在读的文件；它读完后自行关闭。
async function inspectionThreadLimit(filePaths, parallelism, { signal = null, timeoutMs = COUNT_TIMEOUT_MS } = {}) {
  const most = vccInspectThreadLimit(Infinity, parallelism);
  let sheetCount = filePaths.length;
  let stopped = Boolean(signal?.aborted);
  let timer = null;
  let stop = null;
  const stopping = new Promise((resolve) => {
    stop = () => {
      stopped = true;
      resolve(1);
    };
    timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
  });
  try {
    for (const filePath of filePaths) {
      if (stopped || vccInspectThreadLimit(sheetCount, parallelism) === most) break;
      sheetCount += Math.max(1, await Promise.race([countWorksheets(filePath).catch(() => 1), stopping])) - 1;
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
  return vccInspectThreadLimit(sheetCount, parallelism);
}

// 多个线程一起预检，最多同时 threads 个；results 与 filePaths 同序。
//   每个文件由一个主线程打开，按选择顺序派发；文件派完后仍有空闲线程，就去帮剩余工作表最多的文件，一次领一张表。
//   帮忙的线程全部退出后，主线程才清理共享字符串的临时文件、复核文件没有变化并交回整个文件的结果。
//   出错时与逐个处理一致：报告序号最小的那个文件的错误。序号更大的文件已没有意义，立即取消；
//   序号更小的仍可能出错，等它们结束。一个文件内报哪个错误，由它的主线程决定（见 sheet-claims）。
//   全部线程共用一个临时目录，都退出后由这里整个删除（见 vcc-financial-op-worker-temp）。
// 返回 { promise, closed, cancel, terminate }：promise 在所有 Worker 退出后才有结果，closed 同时完成，
//   调用方据此归还内存额度。
function startInspectionPool({
  filePaths, threads, createWorker, resourceLimits, payload = {}, onProgress = null, onDiagnostic = null,
  cancelGraceMs = CANCEL_GRACE_MS, now = () => performance.now()
}) {
  const results = new Array(filePaths.length);
  const running = new Set();
  const temporaryFiles = createWorkerTempDirectory();
  const files = filePaths.map((filePath) => ({ filePath, claimsBuffer: createSheetClaimsBuffer(), task: null, claims: null, parts: [], waiting: null }));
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

  // source 为出错的线程；同一个文件的其他线程也不必再继续。
  function recordFailure(index, error, source = null) {
    if (failure && failure.index <= index) return;
    failure = { index, error };
    for (const entry of running) if (entry !== source && entry.index >= index) requestCancel(entry);
  }

  const helpersOf = (index) => [...running].filter((entry) => entry.helper && entry.index === index);

  // 主线程做完自己的部分后在等帮忙的线程：它们全部退出后，把各自的结果一并交给主线程。
  function releaseWaitingOwner(index) {
    const file = files[index];
    if (!file.waiting || helpersOf(index).length > 0) return;
    const { worker } = file.waiting;
    file.waiting = null;
    try { worker.postMessage({ type: 'helpers-done', parts: file.parts }); } catch (_error) { /* exit 事件收口 */ }
  }

  function launch(index, helper) {
    const file = files[index];
    const entry = { index, helper, worker: null, started: false, settled: false, graceTimer: null };
    try {
      entry.worker = createWorker(INSPECT_WORKER_PATH, {
        workerData: {
          action: helper ? 'inspect-sheets' : 'inspect-file',
          payload: { ...payload, filePath: file.filePath, claimsBuffer: file.claimsBuffer, ...(helper ? { task: file.task } : {}) }
        },
        env: temporaryFiles.env,
        ...(resourceLimits ? { resourceLimits } : {})
      });
    } catch (error) {
      recordFailure(index, error);
      return;
    }
    running.add(entry);
    const fail = (error) => {
      if (entry.settled) return;
      entry.settled = true;
      recordFailure(index, error, entry);
    };
    const handlers = {
      progress: ({ progress }) => {
        totals.update(index, progress);
        if (entry.started) return;
        entry.started = true;
        if (helper) advance();
      },
      opened: ({ task }) => {
        file.task = task;
        file.claims = openSheetClaims(file.claimsBuffer, task.sheetBytes.length);
        advance();
      },
      waiting: () => {
        file.waiting = entry;
        releaseWaitingOwner(index);
      },
      diagnostic: ({ diagnostic }) => {
        diagnostics.push(diagnostic);
        reportDiagnostic(diagnostic);
      },
      result: ({ result }) => {
        if (entry.settled) return;
        entry.settled = true;
        if (helper) file.parts.push(result);
        else {
          results[index] = result;
          totals.complete();
        }
      },
      error: ({ error }) => fail(deserializeError(error))
    };
    entry.worker.on('message', (message) => {
      if (message && typeof message === 'object' && Object.hasOwn(handlers, message.type)) handlers[message.type](message);
    });
    entry.worker.on('error', fail);
    entry.worker.on('exit', (code) => {
      fail(new Error(`VCC 财务OP预检线程退出但未返回结果（code ${code}）`));
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
      running.delete(entry);
      if (helper) releaseWaitingOwner(index);
      advance();
    });
  }

  // 还没有被领取的工作表最多（按解压后的字节数）的文件；已派出但还没领到工作表的线程，先按各占一张扣除。没有时返回 -1。
  function fileToHelp() {
    let best = -1;
    let bestBytes = 0;
    files.forEach((file, index) => {
      if (!file.claims) return;
      const reserved = helpersOf(index).filter((entry) => !entry.started).length;
      const bytes = file.task.sheetBytes.slice(file.claims.position() + reserved).reduce((sum, value) => sum + value, 0);
      if (bytes > bestBytes) [best, bestBytes] = [index, bytes];
    });
    return best;
  }

  function advance() {
    while (!failure && !cancelRequested && running.size < threads) {
      if (nextIndex < filePaths.length) {
        nextIndex += 1;
        launch(nextIndex - 1, false);
        continue;
      }
      const index = fileToHelp();
      if (index < 0) break;
      launch(index, true);
    }
    if (finished || running.size > 0) return;
    finished = true;
    temporaryFiles.remove();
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
      for (const entry of running) requestCancel(entry);
      advance();
    },
    async terminate() {
      await Promise.all([...running].map((entry) => entry.worker.terminate()));
    }
  });
}

module.exports = { INSPECT_WORKER_PATH, inspectionThreadLimit, startInspectionPool };
