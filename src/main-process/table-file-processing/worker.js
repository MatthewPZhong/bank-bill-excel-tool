'use strict';

// v3.2.33：表格文件数据处理的后台线程入口。
//   inspect：只读每个文件第一个可见非空 sheet 的表头；run：执行一个流程。
//   取消标记放在共享内存里，读取器在批边界自行检查。

const path = require('node:path');
const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const { inspectFileHeader, runFlow } = require('./engine');

const flag = new Int32Array(workerData.cancelBuffer);
const cancelToken = { get cancelled() { return Atomics.load(flag, 0) !== 0; } };
const progress = (value) => parentPort.postMessage({ type: 'progress', value });

function describe(error) {
  return {
    message: error && error.message ? error.message : String(error),
    code: error && error.code ? String(error.code) : null,
    detailLines: Array.isArray(error && error.detailLines) ? error.detailLines.map(String).slice(0, 20) : [],
    runContext: error && error.runContext ? error.runContext : null
  };
}

async function inspect({ filePaths }) {
  const files = [];
  for (let index = 0; index < filePaths.length; index += 1) {
    const filePath = filePaths[index];
    progress({ phase: 'inspecting', fileIndex: index + 1, fileCount: filePaths.length, fileName: path.basename(filePath) });
    try {
      // eslint-disable-next-line no-await-in-loop
      files.push({ filePath, ...(await inspectFileHeader(filePath, cancelToken)) });
    } catch (error) {
      if (cancelToken.cancelled) throw error;
      let byteSize = 0;
      try { byteSize = fs.statSync(filePath).size; } catch (_statError) { /* 文件已不可读，大小记 0 */ }
      const described = describe(error);
      files.push({ filePath, fileName: path.basename(filePath), byteSize, headers: [], sheetName: '', error: described.message, errorDetailLines: described.detailLines });
    }
  }
  return { files };
}

const TASKS = Object.freeze({
  inspect,
  run: (payload) => runFlow({ ...payload, cancelToken, onProgress: progress })
});

(async () => {
  try {
    const task = TASKS[workerData.task];
    if (!task) throw new Error(`未知任务：${workerData.task}`);
    parentPort.postMessage({ type: 'done', result: await task(workerData.payload) });
  } catch (error) {
    parentPort.postMessage({ type: 'error', error: describe(error) });
  }
})();
