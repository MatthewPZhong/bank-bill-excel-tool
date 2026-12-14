'use strict';

// 把「系统空闲内存」换成可控值，默认充足。
//   执行期的资源检查（execution-memory-options.js、toolbox-row-split/cache.js）读真实的 os.freemem()，
//   低于安全余量就按生产的内存保护停止；全量单测并发、本机内存紧张时，与内存无关的用例会随机失败。
//   只替换测试进程与它起的 Worker，产品代码不增加注入参数。
// 须在加载被测模块之前 require：它们加载时就取走了 Worker 类。
const os = require('node:os');
const threads = require('node:worker_threads');

const ENV_KEY = 'TEST_CONTROLLED_FREE_MEMORY_BYTES';
const DEFAULT_FREE_MEMORY_BYTES = 8 * 1024 ** 3;

os.freemem = () => Number(process.env[ENV_KEY] || DEFAULT_FREE_MEMORY_BYTES);

// Worker 有自己的 node:os：让它预加载本文件。环境变量在创建 Worker 时复制，取创建那一刻的值。
const RealWorker = threads.Worker;
threads.Worker = class ControlledFreeMemoryWorker extends RealWorker {
  constructor(entry, options = {}) {
    super(entry, { ...options, execArgv: [...(options.execArgv || []), '--require', __filename] });
  }
};

async function withFreeMemory(bytes, work) {
  const previous = process.env[ENV_KEY];
  process.env[ENV_KEY] = String(bytes);
  try {
    return await work();
  } finally {
    if (previous === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = previous;
  }
}

module.exports = { withFreeMemory };
