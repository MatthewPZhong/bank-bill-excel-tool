'use strict';

// 平盘对账后台线程入口：一个线程只做一件事（导入 / 运行 / 回导调整 / 结果确认 / 导出 / 导出原始文件），做完即退出。
// 取消：主进程把共享内存的标记置 1，各任务每处理一批行检查一次。
const { parentPort, workerData } = require('node:worker_threads');
const { runImport } = require('./import-task');
const { runPairing, runAdjust, runConfirm } = require('./run-task');
const { runExport } = require('./export-task');
const { runExportOriginal } = require('./originals');

const flag = new Int32Array(workerData.cancelBuffer);
function checkCancel() {
  if (Atomics.load(flag, 0) !== 0) throw Object.assign(new Error('已取消'), { code: 'POSITION_RECON_CANCELLED' });
}

const TASKS = Object.freeze({ import: runImport, run: runPairing, adjust: runAdjust, confirm: runConfirm, export: runExport,
  'export-original': runExportOriginal });

(async () => {
  try {
    const task = TASKS[workerData.task];
    if (!task) throw new Error(`未知任务：${workerData.task}`);
    parentPort.postMessage({ type: 'done', result: await task(workerData.payload, { checkCancel }) });
  } catch (error) {
    parentPort.postMessage({ type: 'error', error: { message: error && error.message ? error.message : String(error),
      code: error && error.code ? String(error.code) : null } });
  }
})();
