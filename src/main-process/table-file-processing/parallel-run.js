'use strict';

// 用几个线程执行一次流程，主进程这一侧：建线程、接上端口、转达取消与进度，全部线程退出之后收拾临时文件夹。
//   协调线程（worker.js 的 run-parallel）与每个处理线程（chunks）之间各有一对端口，数据不经过主进程。

const fs = require('node:fs');
const path = require('node:path');
const { MessageChannel } = require('node:worker_threads');
const { createWorkerTempDirectory } = require('../vcc-financial-op-worker-temp');
const { PARALLEL_FALLBACK } = require('./thread-pool');

const WORKER_PATH = path.join(__dirname, 'worker.js');
// 要求停下后这么久还有线程没退出，就直接结束它们。不能一上来就结束：线程还在加载代码时被强行结束，Node 可能让整个程序跟着中止。
const STOP_GRACE_MS = 10000;

const withCode = (message, code, fields = {}) => Object.assign(new Error(message), { code, detailLines: [], ...fields });
const cancelledError = () => withCode('已取消运行', 'TABLE_FILE_CANCELLED');
const fallbackError = (reason) => withCode(`改用一个线程处理：${reason}`, PARALLEL_FALLBACK, { reason });

// worker.js 报来的错误还原成 Error。
function restoreWorkerError({ message, code, detailLines, runContext, reason }) {
  return withCode(message, code, { detailLines, runContext, ...(reason ? { reason } : {}) });
}

/**
 * payload：同单线程的 run（flow、filePaths、outputDir、runStamp）；budget：{ threads, chunkLimits, coordinatorLimits }；
 * createWorker(文件, 选项)：建线程，由调用方登记占用。
 * 返回 { promise, closed, cancel }：全部线程退出、收拾干净之后 promise 才有结果，closed 同时完成。
 * 处理线程出了意外由协调线程报来；协调线程自己没给出结果就退出（内存到上限、崩溃）时，这里删掉它没写完的文件夹。
 * 两种情形都以 PARALLEL_FALLBACK 失败，由调用方改用一个线程从头做。
 */
function startParallelRun({ payload, budget, createWorker, onProgress = () => {}, stopGraceMs = STOP_GRACE_MS }) {
  const cancelBuffer = new SharedArrayBuffer(4);
  const temporaryFiles = createWorkerTempDirectory('table-file-processing-');
  const running = new Set();
  let outcome = null; // 协调线程给出的结果：{ result } 或 { error }
  let problem = ''; // 没有结果时的原因
  let pendingDirectory = '';
  let committing = false; // 已经开始把文件夹改成正式名称：不再强行结束
  let cancelRequested = false;
  let graceTimer = null;
  let resolvePromise;
  let rejectPromise;
  let resolveClosed;
  const promise = new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  function stop() {
    Atomics.store(new Int32Array(cancelBuffer), 0, 1);
    graceTimer = setTimeout(() => {
      if (!committing) for (const worker of running) worker.terminate();
    }, stopGraceMs);
    graceTimer.unref();
  }

  async function finish() {
    clearTimeout(graceTimer);
    temporaryFiles.remove();
    if (outcome && outcome.error) {
      // 处理线程为什么退出只有这里知道，协调线程只看到它退出了。
      const { code, runContext } = outcome.error;
      rejectPromise(code === PARALLEL_FALLBACK && problem ? Object.assign(fallbackError(problem), { runContext }) : outcome.error);
    } else if (outcome) resolvePromise(outcome.result);
    else {
      const error = cancelRequested ? cancelledError() : fallbackError(problem || '协调线程没有给出结果');
      const cleanupErrors = [];
      if (pendingDirectory) {
        try {
          await fs.promises.rm(pendingDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
        } catch (cleanupError) {
          cleanupErrors.push(`未能删除「${path.basename(pendingDirectory)}」：${cleanupError.message || cleanupError}`);
        }
      }
      error.runContext = { inputs: [], cleanupErrors, pendingDir: cleanupErrors.length > 0 ? pendingDirectory : '' };
      rejectPromise(error);
    }
    resolveClosed();
  }

  function launch(task, taskPayload, transferList, resourceLimits, onMessage) {
    const worker = createWorker(WORKER_PATH, { workerData: { task, payload: taskPayload, cancelBuffer }, transferList, resourceLimits, env: temporaryFiles.env });
    running.add(worker);
    worker.on('message', onMessage);
    worker.on('error', (error) => {
      problem ||= error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? '分给线程的内存不够' : `线程出错（${error.message}）`;
    });
    worker.on('exit', () => {
      running.delete(worker);
      if (running.size === 0) finish();
    });
  }

  const onCoordinatorMessage = ({ type, value, result, error }) => {
    if (type === 'progress') onProgress(value);
    else if (type === 'done') outcome ||= { result };
    else if (type === 'error') outcome ||= { error: restoreWorkerError(error) };
    else if (type === 'pending-directory') {
      pendingDirectory = value;
      committing = value === '';
    }
  };

  const ports = [];
  try {
    if (!temporaryFiles.directory) throw new Error('建不了临时文件夹');
    for (let index = 0; index < budget.threads; index += 1) {
      const { port1, port2 } = new MessageChannel();
      ports.push(port1);
      launch('chunks', { port: port2 }, [port2], budget.chunkLimits, () => {});
    }
    launch('run-parallel', { ...payload, ports, tempRoot: temporaryFiles.directory }, ports, budget.coordinatorLimits, onCoordinatorMessage);
  } catch (error) {
    problem = `线程没能建起来（${error.message}）`;
    if (running.size === 0) finish();
    else {
      // 端口一关，已经建起来的处理线程就会自己结束。
      stop();
      for (const port of ports) port.close();
    }
  }

  return Object.freeze({
    promise,
    closed,
    cancel() {
      if (cancelRequested) return;
      cancelRequested = true;
      stop();
    }
  });
}

module.exports = { startParallelRun, restoreWorkerError };
