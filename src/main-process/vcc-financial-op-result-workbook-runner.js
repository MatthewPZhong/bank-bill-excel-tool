'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { deserializeError } = require('./serialize-error');
const { memoryCarrierAdmission } = require('./memory-activity');

const WORKER_PATH = path.join(__dirname, 'vcc-financial-op-result-workbook-worker.js');
// 只占线程与读写名额，不申报内存：未登记内存档的任务按应用启动时的空闲内存算上限且不再更新，
// 启动时空闲内存不到 2.5 GiB，申报 512 MiB 的导出在重启前会一直失败（v3.2.30 修复）。
// 实际占用由 Worker 384 MiB 堆上限、单主体行数与字节预算，以及和低内存任务的互斥控制。
const RESULT_EXPORT_RESOURCES = Object.freeze({
  cpuSlots: 1, workerThreadSlots: 1, utilityProcessSlots: 0,
  ioHeavySlots: 1, memoryBytes: 0
});
const GOVERNOR_STOPPED_CODES = new Set(['RESOURCE_GOVERNOR_CLOSED', 'ADMISSION_QUEUE_CLOSED', 'ADMISSION_CANCELLED']);

function exportError(code, message, cause) { return Object.assign(new Error(message, cause ? { cause } : undefined), { code }); }

// 资源管理器与 Node 的英文错误不直接给用户；其余错误原样返回。
function admissionError(error) {
  if (error?.code === 'ADMISSION_TIMEOUT') {
    return exportError('vcc-result-resource-timeout', '结果导出等待后台资源超过 5 秒，请等待其他任务结束后重试', error);
  }
  if (GOVERNOR_STOPPED_CODES.has(error?.code)) {
    return exportError('vcc-result-resource-unavailable', '应用正在退出或后台任务已停止，请重新打开应用后再导出', error);
  }
  if (/^(?:RESOURCE|ADMISSION)_/.test(error?.code || '')) {
    return exportError('vcc-result-resource-unavailable', '后台资源暂时不可用，结果表未导出；请稍后重试，仍失败时重新打开应用', error);
  }
  return error;
}
function workerError(error) {
  if (error?.code !== 'ERR_WORKER_OUT_OF_MEMORY') return error;
  return exportError('vcc-result-worker-memory', '导出时内存不足，结果表未生成；请关闭其他占用内存较多的程序后重试，仍失败时请反馈账期与主体数量', error);
}

async function acquireResultExportLease(governor, operationKey) {
  if (!governor || typeof governor.acquirePhaseLease !== 'function') {
    throw exportError('vcc-result-resource-unavailable', '结果导出的资源管理服务尚未就绪，请稍后重试');
  }
  try {
    return await governor.acquirePhaseLease({
      ownerKey: `vcc-result-export:${randomUUID()}`,
      actionKey: 'vccFinancialOp:export:result', operationKey,
      resources: RESULT_EXPORT_RESOURCES, lowMemoryBehavior: 'queue', timeoutMs: 5000
    });
  } catch (error) {
    throw admissionError(error);
  }
}

async function runResultWorkbookWorker({ dbPath, runId, outputPaths, assetsDir, pendingTemplate = null,
  publicationStagingDirectory, expectedSnapshot, resourceLimits,
  workerFactory = (_filename, options) => memoryCarrierAdmission(null).observe(new Worker(WORKER_PATH, options)),
  acquireLease, operationKey }) {
  // 准入失败时不启动 Worker。业务互斥由 service 持有，不在此建立第二个任务。
  const lease = acquireLease ? await acquireLease(operationKey) : null;
  let ownedGenerationDirectory;
  try {
    if (publicationStagingDirectory) {
      ownedGenerationDirectory = fs.mkdtempSync(path.join(publicationStagingDirectory, 'worker-'));
    }
    const result = await new Promise((resolve, reject) => {
      const worker = workerFactory(WORKER_PATH, {
        workerData: { dbPath, runId, outputPaths, assetsDir,
          ...(pendingTemplate ? { pendingTemplate } : {}),
          publicationStagingDirectory: ownedGenerationDirectory,
          expectedSnapshot, resourceLimits },
        resourceLimits: { maxOldGenerationSizeMb: 384 }
      });
      let result, resultCount = 0, failure;
      worker.on('message', (message) => {
        if (message?.type === 'error') failure ||= deserializeError(message.error);
        else if (message?.type === 'result') {
          resultCount += 1;
          result = message.result;
          if (resultCount !== 1 || !result || typeof result !== 'object') {
            failure ||= exportError('vcc-result-worker-protocol', '结果导出 Worker 返回了无效或重复结果');
          }
        } else failure ||= exportError('vcc-result-worker-protocol', '结果导出 Worker 返回了未知消息');
      });
      worker.once('error', (error) => { failure ||= workerError(error); });
      // 收到结果并不代表 SQLite、ZIP 和输出句柄已退出，必须等待真实 exit。
      worker.once('exit', (code) => {
        if (failure) reject(failure);
        else if (code !== 0 || resultCount !== 1) {
          reject(exportError('vcc-result-worker-failed', `结果导出 Worker 异常退出：${code}`));
        } else resolve(result);
      });
    });
    return { ...result, ...(ownedGenerationDirectory ? { ownedGenerationDirectory } : {}) };
  } catch (error) {
    // 从未调用 publisher，且已经等待 Worker exit；仅清理本 runner 创建的目录。
    if (ownedGenerationDirectory && !error.preserveTemporaryFiles) {
      try { fs.rmSync(ownedGenerationDirectory, { recursive: true, force: true }); } catch (_cleanupError) {
        error.detailLines = [...(error.detailLines || []), `导出临时目录待清理：${ownedGenerationDirectory}`];
      }
    }
    throw error;
  } finally {
    lease?.release('vcc-result-worker-exited');
  }
}

module.exports = { runResultWorkbookWorker, acquireResultExportLease, RESULT_EXPORT_RESOURCES };
