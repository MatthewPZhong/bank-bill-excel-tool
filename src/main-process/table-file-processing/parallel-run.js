'use strict';

// 用几个线程执行一次流程，主进程这一侧：建好输出文件夹，建线程、接上端口、转达取消与进度；全部线程退出之后删掉临时文件夹，
//   收到完整结果时把输出文件夹改成正式名称，否则删掉它。
//   协调线程（worker.js 的 run-parallel）与每个处理线程（chunks）之间各有一对端口，数据不经过主进程。

const path = require('node:path');
const { MessageChannel } = require('node:worker_threads');
const { createWorkerTempDirectory } = require('../vcc-financial-op-worker-temp');
const { inputVersionsOf } = require('./input-version');
const { createRunDirectory, publishRun, removeRunDirectory } = require('./run-directory');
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
 * createWorker(文件, 选项)：建线程，由调用方登记占用；onLeftover(路径)：含原表文字的临时文件夹没能删掉。
 * 返回 { promise, closed, cancel }：全部线程退出、收拾干净之后 promise 才有结果，closed 同时完成。
 * 有线程出了意外、协调线程没给出结果就退出（内存到上限、崩溃）时，以 PARALLEL_FALLBACK 失败，由调用方改用一个线程从头做；
 * 这时输出文件夹一定还是「处理中」的名称，并且已经删掉（没能删掉的写在 runContext 里），重做不会多出一份输出。
 * 错误上带有 inputVersions（开始时各输入文件的版本），重做时据此核对文件有没有被换掉。
 */
function startParallelRun({ payload, budget, createWorker, onProgress = () => {}, onLeftover = () => {}, stopGraceMs = STOP_GRACE_MS }) {
  const { outputDir, runStamp, ...task } = payload;
  const cancelBuffer = new SharedArrayBuffer(4);
  const temporaryFiles = createWorkerTempDirectory('table-file-processing-');
  const running = new Set();
  let directory = null; // 输出文件夹，见 run-directory.js
  let inputVersions = null;
  let inputsSoFar = []; // 协调线程最近一次报来的、各输入文件读到的行数；它没有另外说明时用来写执行记录
  let outcome = null; // 协调线程给出的结果：{ result } 或 { error }
  let problem = ''; // 没有结果时的原因
  let cancelRequested = false;
  let graceTimer = null;
  let resolvePromise;
  let rejectPromise;
  let resolveClosed;
  const promise = new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  // 让各线程自己停下，到时还没退出的直接结束。
  function stop() {
    if (graceTimer) return;
    Atomics.store(new Int32Array(cancelBuffer), 0, 1);
    graceTimer = setTimeout(() => { for (const worker of running) worker.terminate(); }, stopGraceMs);
    graceTimer.unref();
  }

  function describeFailure() {
    // 已经全部做完、但还没改成正式名称时，取消也算数。
    if (!outcome || outcome.result) return cancelRequested ? cancelledError() : fallbackError(problem || '协调线程没有给出结果');
    const { error } = outcome;
    // 处理线程为什么退出只有这里知道，协调线程只看到它退出了。
    return error.code === PARALLEL_FALLBACK && problem ? Object.assign(fallbackError(problem), { runContext: error.runContext }) : error;
  }

  async function finish() {
    clearTimeout(graceTimer);
    if (!temporaryFiles.remove()) onLeftover(temporaryFiles.directory);
    if (outcome && outcome.result && !cancelRequested) resolvePromise(await publishRun(outcome.result, directory));
    else {
      const error = describeFailure();
      const leftover = directory ? await removeRunDirectory(directory.pendingDir) : '';
      error.inputVersions = inputVersions;
      error.runContext = {
        inputs: inputsSoFar, ...error.runContext, cleanupErrors: leftover ? [leftover] : [], pendingDir: leftover ? directory.pendingDir : ''
      };
      rejectPromise(error);
    }
    resolveClosed();
  }

  function launch(name, taskPayload, transferList, resourceLimits, onMessage) {
    const worker = createWorker(WORKER_PATH, {
      workerData: { task: name, payload: taskPayload, cancelBuffer }, transferList, resourceLimits, env: temporaryFiles.env
    });
    running.add(worker);
    worker.on('message', onMessage);
    worker.on('error', (error) => {
      problem ||= error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? '分给线程的内存不够' : `线程出错（${error.message}）`;
    });
    worker.on('exit', () => {
      running.delete(worker);
      if (running.size === 0) finish();
      // 协调线程没给出结果就退出了：处理线程可能还在整份核对一个大文件，也让它们停下。
      else if (name === 'run-parallel' && !outcome) stop();
    });
  }

  const onCoordinatorMessage = ({ type, value, result, error }) => {
    if (type === 'progress') {
      const { inputs, ...progress } = value;
      inputsSoFar = inputs;
      onProgress(progress);
    } else if (type === 'done') outcome ||= { result };
    else if (type === 'error') outcome ||= { error: restoreWorkerError(error) };
  };

  async function begin() {
    try {
      if (!temporaryFiles.directory) throw fallbackError('线程没能建起来（建不了临时文件夹）');
      inputVersions = await inputVersionsOf(task.filePaths);
      directory = await createRunDirectory(outputDir, task.flow.name, runStamp);
      if (cancelRequested) throw cancelledError();
    } catch (error) {
      outcome = { error };
      await finish();
      return;
    }
    const ports = [];
    try {
      for (let index = 0; index < budget.threads; index += 1) {
        const { port1, port2 } = new MessageChannel();
        ports.push(port1);
        launch('chunks', { port: port2 }, [port2], budget.chunkLimits, () => {});
      }
      launch('run-parallel', { ...task, directory, ports, tempRoot: temporaryFiles.directory }, ports, budget.coordinatorLimits, onCoordinatorMessage);
    } catch (error) {
      problem = `线程没能建起来（${error.message}）`;
      if (running.size === 0) await finish();
      else {
        // 端口一关，已经建起来的处理线程就会自己结束。
        stop();
        for (const port of ports) port.close();
      }
    }
  }

  begin();
  return Object.freeze({
    promise,
    closed,
    cancel() {
      cancelRequested = true;
      stop();
    }
  });
}

module.exports = { startParallelRun, restoreWorkerError };
