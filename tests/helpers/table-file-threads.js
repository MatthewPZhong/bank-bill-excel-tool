'use strict';

// 多线程引擎的测试夹具：处理线程可以在同一个线程里跑（消息照样经 MessagePort 拷贝与转交），也可以开真的线程。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MessageChannel, Worker } = require('node:worker_threads');
const { serveChunkProcessor } = require('../../src/main-process/table-file-processing/chunk-worker');
const { runParallelFlow } = require('../../src/main-process/table-file-processing/parallel-engine');
const { createRunDirectory, publishRun, removeRunDirectory } = require('../../src/main-process/table-file-processing/run-directory');
const { createPortPool } = require('../../src/main-process/table-file-processing/thread-pool');

const WORKER_PATH = require.resolve('../../src/main-process/table-file-processing/worker');

// 在当前线程里应答。wrap(port, 线程号) 可以换掉应答的端口，用来改动或丢弃消息；cancelToken：处理线程看的取消标记，正式运行时与协调线程是同一个。
function openLocalThreads(size, { wrap = (port) => port, cancelToken } = {}) {
  const ports = [];
  for (let index = 0; index < size; index += 1) {
    const { port1, port2 } = new MessageChannel();
    serveChunkProcessor(wrap(port2, index), { cancelToken });
    ports.push(port1);
  }
  return { pool: createPortPool(ports), closed: Promise.resolve() };
}

// 真的线程，入口与正式运行相同。
function openWorkerThreads(size, workerOptions = {}) {
  const workers = [];
  const ports = [];
  const cancelBuffer = new SharedArrayBuffer(4);
  for (let index = 0; index < size; index += 1) {
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(WORKER_PATH, { workerData: { task: 'chunks', payload: { port: port2 }, cancelBuffer }, transferList: [port2], ...workerOptions });
    worker.on('error', () => {});
    workers.push(worker);
    ports.push(port1);
  }
  return { pool: createPortPool(ports), workers, closed: Promise.all(workers.map((worker) => new Promise((resolve) => { worker.once('exit', resolve); }))) };
}

/** 在 threads（上面两个函数之一的返回值）上运行一次，结束后关闭线程。输出文件夹由这里建好、改名，同主进程的做法（parallel-run.js）。 */
async function runOnThreads(threads, { outputDir, runStamp, ...options }) {
  fs.mkdirSync(outputDir, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(outputDir, '..', 'threads-temp-'));
  const directory = await createRunDirectory(outputDir, options.flow.name, runStamp);
  try {
    return await publishRun(await runParallelFlow({ ...options, directory, pool: threads.pool, tempRoot }), directory);
  } catch (error) {
    assert.ok(fs.existsSync(directory.pendingDir), '输出文件夹由调用方删除，引擎自己不能删');
    await removeRunDirectory(directory.pendingDir);
    throw error;
  } finally {
    threads.pool.close();
    await threads.closed;
    // 临时文件都已由引擎自己删掉；有剩下的，这里会因为不是空文件夹而报错。
    fs.rmdirSync(tempRoot);
  }
}

module.exports = { openLocalThreads, openWorkerThreads, runOnThreads };
