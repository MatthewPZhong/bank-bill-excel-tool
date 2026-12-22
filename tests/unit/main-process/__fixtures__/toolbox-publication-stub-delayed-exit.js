'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { parentPort } = require('node:worker_threads');
let root = null;
// 收到 close 后不退出，等测试在 userDataDir 写入 allow-exit 才退出：退出时机由测试决定，不靠固定延时。
// 目录已被测试清掉时也退出：被测代码没等线程就收尾时，用例应当报错，不能卡住进程。
function exitWhenAllowed() {
  if (!fs.existsSync(root) || fs.existsSync(path.join(root, 'allow-exit'))) process.exit(0);
  setTimeout(exitWhenAllowed, 5);
}
parentPort.on('message', (message) => {
  if (message.type === 'close') { exitWhenAllowed(); return; }
  if (message.type !== 'run') return;
  root = message.payload.userDataDir;
  parentPort.postMessage({ type: 'progress', jobId: message.jobId, payload: { checkpoint: 'done-before-exit', context: { op: message.op } } });
  parentPort.postMessage({ type: 'done', jobId: message.jobId, result: message.op === 'discover-recovery'
    ? { root, indexDigest: 'empty', records: [], skippedActive: [] }
    : { recovered: [], deferred: [], skippedActive: [], indexDigest: 'empty', resultingIndexDigest: 'empty' } });
});
