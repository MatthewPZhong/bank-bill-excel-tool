'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { inspectWorkbook } = require('./workbook-import-plan');
const { runMeasured } = require('./import-metrics');
const { checkExecutionMemory } = require('../../main-process/background-execution/execution-memory-options');
const { serializeError } = require('../../main-process/serialize-error');

// 预检线程池的入口：一个 Worker 只检查一个文件，结果交给主进程按文件顺序合并。
//   与 worker-entry 分开，是为了不加载正式导入、计算和导出的模块：每个线程少占约 28 MB，启动也更快。
const ACTION = 'inspect-file';

let cancelRequested = false;

function handleControlMessage(message) {
  if (message && message.type === 'cancel') cancelRequested = true;
}

parentPort.on('message', handleControlMessage);

function run() {
  if (workerData.action !== ACTION) throw new Error(`未知 VCC 财务OP预检 action：${workerData.action}`);
  const { filePath, sourceStructures = null, targetMonth = null, readerBudgets, memoryLimits = null } = workerData.payload;
  return runMeasured(ACTION, (message) => parentPort.postMessage(message), (metrics) => inspectWorkbook(filePath, {
    sourceStructures,
    targetMonth,
    readerBudgets,
    metrics,
    shouldCancel: () => cancelRequested,
    onProgress: (progress) => parentPort.postMessage({ type: 'progress', progress }),
    checkMemory: memoryLimits ? () => { checkExecutionMemory(memoryLimits); } : null
  }));
}

function finish(message) {
  parentPort.off('message', handleControlMessage);
  parentPort.postMessage(message);
  parentPort.close();
}

Promise.resolve().then(run).then(
  (result) => finish({ type: 'result', result }),
  (error) => finish({ type: 'error', error: serializeError(error) })
);
