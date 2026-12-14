'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { inspectWorkbook, inspectWorkbookSheets } = require('./workbook-import-plan');
const { runMeasured } = require('./import-metrics');
const { checkExecutionMemory } = require('../../main-process/background-execution/execution-memory-options');
const { deserializeError, serializeError } = require('../../main-process/serialize-error');

// 预检线程池的入口，两种动作：
//   inspect-file：检查一个文件。打开后把文件内容公布给主进程，由主进程决定要不要派其他线程来帮忙。
//   inspect-sheets：帮忙检查另一个线程已打开的文件，逐张领取还没有检查的工作表，交回自己检查的部分。
//   与 worker-entry 分开，是为了不加载正式导入、计算和导出的模块：每个线程少占约 28 MB，启动也更快。
let cancelRequested = false;
let onHelpersDone = null;

function handleControlMessage(message) {
  if (message && message.type === 'cancel') cancelRequested = true;
  else if (message && message.type === 'helpers-done') onHelpersDone(message.parts);
}

parentPort.on('message', handleControlMessage);

function inspectOptions(metrics) {
  const { sourceStructures = null, targetMonth = null, readerBudgets, memoryLimits = null, claimsBuffer } = workerData.payload;
  return {
    sourceStructures,
    targetMonth,
    readerBudgets,
    claimsBuffer,
    metrics,
    shouldCancel: () => cancelRequested,
    onProgress: (progress) => parentPort.postMessage({ type: 'progress', progress }),
    checkMemory: memoryLimits ? () => { checkExecutionMemory(memoryLimits); } : null
  };
}

const ACTIONS = Object.freeze({
  'inspect-file': (metrics) => inspectWorkbook(workerData.payload.filePath, {
    ...inspectOptions(metrics),
    team: {
      claimsBuffer: workerData.payload.claimsBuffer,
      publish: (task) => parentPort.postMessage({ type: 'opened', task }),
      // 帮忙的线程全部退出之后才返回。
      waitForHelpers: async () => {
        const parts = await new Promise((resolve) => {
          onHelpersDone = resolve;
          parentPort.postMessage({ type: 'waiting' });
        });
        return parts.map((part) => mapFailures(part, deserializeError));
      }
    }
  }),
  'inspect-sheets': async (metrics) => mapFailures(await inspectWorkbookSheets(workerData.payload.task, inspectOptions(metrics)), serializeError)
});

function mapFailures(part, convert) {
  return { ...part, failures: part.failures.map((failure) => ({ ...failure, error: convert(failure.error) })) };
}

function run() {
  const { action } = workerData;
  if (!Object.hasOwn(ACTIONS, action)) throw new Error(`未知 VCC 财务OP预检 action：${action}`);
  return runMeasured(action, (message) => parentPort.postMessage(message), ACTIONS[action]);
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
