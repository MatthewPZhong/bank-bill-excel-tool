'use strict';

// 业务OP校验后台线程入口：一个线程只做一件事（导入 / 运行 / 导出），做完即退出。
// 取消：主进程把共享内存的标记置 1，各任务每处理一批行检查一次。
const { parentPort, workerData } = require('node:worker_threads');
const { runImport } = require('./import-task');
const { runCompute } = require('./compute-task');
const { runExport, writeFailureReport } = require('./export-task');

const flag = new Int32Array(workerData.cancelBuffer);
function checkCancel() {
  if (Atomics.load(flag, 0) !== 0) throw Object.assign(new Error('已取消'), { code: 'BIZOP_CANCELLED' });
}
const progress = (value) => parentPort.postMessage({ type: 'progress', value });

async function importWithReport(payload, context) {
  const result = await runImport(payload, context);
  if (result.status === 'rejected' && payload.reportPath) {
    await writeFailureReport({ targetPath: payload.reportPath, errors: result.errors, errorCount: result.errorCount });
    return { ...result, errors: result.errors.slice(0, 20), reportPath: payload.reportPath };
  }
  return result;
}

const TASKS = Object.freeze({ import: importWithReport, compute: runCompute, export: runExport });

(async () => {
  try {
    const task = TASKS[workerData.task];
    if (!task) throw new Error(`未知任务：${workerData.task}`);
    parentPort.postMessage({ type: 'done', result: await task(workerData.payload, { checkCancel, progress }) });
  } catch (error) {
    parentPort.postMessage({ type: 'error', error: { message: error && error.message ? error.message : String(error),
      code: error && error.code ? String(error.code) : null } });
  }
})();
