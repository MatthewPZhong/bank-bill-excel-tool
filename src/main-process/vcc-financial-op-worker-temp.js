'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 读取原表的线程专用的临时目录（VCC 财务OP 导入、表格文件数据处理共用）。共享字符串的临时文件含原表文字，平时由线程自己清理；线程被强制结束、
// 内存到上限或异常退出时来不及清理，所以让线程把临时文件都建在这里，线程全部退出后由主进程整个删除。
//   返回 { directory, env, remove }：env 作为 Worker 的环境变量，使线程内的 os.tmpdir() 指向该目录；SQLite 的临时文件不受影响。
//   建不了专用目录时 directory 为 null。
//   remove 同步删除、可重复调用：在线程的 exit 回调里调用时，等待 worker.terminate() 的一方（如应用退出）继续执行前已经删完。
//     返回 false 表示没能删掉（例如被安全软件占用），查不了是否还在时也算没删掉；不影响业务结果，要不要告诉使用者由调用方定。
function createWorkerTempDirectory(prefix = 'vcc-financial-op-') {
  let directory;
  try {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  } catch (_error) {
    // 建不了专用目录时照常使用系统临时目录：真的需要写临时文件时，由线程报出原因。
    return Object.freeze({ directory: null, env: { ...process.env }, remove: () => true });
  }
  return Object.freeze({
    directory,
    env: { ...process.env, TMPDIR: directory, TEMP: directory, TMP: directory },
    remove() {
      try {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        return true;
      } catch (_error) {
        try { fs.lstatSync(directory); return false; } catch (error) { return error.code === 'ENOENT'; }
      }
    }
  });
}

module.exports = { createWorkerTempDirectory };
