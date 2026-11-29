'use strict';

// v3.2.25 Billflow 自动化：单个任务文件夹的处理（spec §4.3、§4.8）。
//   读 request.json → 幂等判断 → 复制并核对输入 → 生成管线 → 写 outbox（产物 → result.json → DONE）→ 记账本、写日志。
//   失败时 outbox 只有 result.json（status: error），余额管理由管线整体还原。

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {
  AutomationTaskError,
  buildDeliveryFingerprint,
  buildErrorResult,
  buildOkResult,
  buildTaskKey,
  decideDelivery,
  parseRequest
} = require('./exchange-protocol');

const STAGING_DIR_NAME = 'staging';

function createJobRunner({
  exchangeIo,
  ledger,
  pipeline,
  log,
  getStagingRoot,
  getRuleVersion,
  writeErrorReport = null,
  reportSystemError = null,
  fsImpl = fs
}) {
  function removeDirectory(directory) {
    try {
      fsImpl.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (_error) {
      // 暂存目录清理失败不影响任务结论；下次启用时再清
    }
  }

  // 启用时清掉上次异常退出留下的暂存目录（含账单副本）。
  function cleanStaleStaging() {
    removeDirectory(getStagingRoot());
  }

  function taskLogContext(folderName, request) {
    return {
      folder: folderName,
      institutionCode: request ? request.institutionCode : '',
      billType: request ? request.billType : ''
    };
  }

  // 失败回执：先清掉 outbox 旧内容（含本次可能写了一半的产物），再只写 result.json。
  function writeFailure(root, folderName, message) {
    try {
      exchangeIo.clearOutbox(root, folderName);
      exchangeIo.writeResult(root, folderName, buildErrorResult(message), { done: false });
      return true;
    } catch (_error) {
      return false;
    }
  }

  function recordFailure({ root, folderName, key, readyMtimeMs, fingerprint, request, error, entry = null }) {
    const context = taskLogContext(folderName, request);
    const taskError = error instanceof AutomationTaskError ? error : null;
    let message = taskError ? taskError.message : '处理失败：系统异常，详情见本机日志';
    let reportLine = '';
    if (!taskError && typeof reportSystemError === 'function') {
      try {
        const logPath = reportSystemError(error);
        if (logPath) reportLine = `系统异常已写入日志文件：${logPath}`;
      } catch (_error) {
        // 尽力而为
      }
    }
    if (taskError && taskError.detailLines.length && typeof writeErrorReport === 'function') {
      try {
        const report = writeErrorReport({
          step: 'Billflow 自动化任务',
          message: taskError.message,
          errorCode: taskError.code,
          detailLines: taskError.detailLines,
          context: { taskFolder: folderName, institutionCode: context.institutionCode, billType: context.billType }
        });
        if (report && report.fileName) reportLine = `完整明细见报错文件：${report.fileName}`;
      } catch (_error) {
        // 报错文件写不出不影响回执
      }
    }
    const resultWritten = writeFailure(root, folderName, message);
    if (!resultWritten) message = `${message}（result.json 未能写入 outbox）`;
    ledger.set(key, {
      status: 'error',
      readyMtimeMs,
      fingerprint: fingerprint || '',
      message,
      code: taskError ? taskError.code : 'AUTOMATION_SYSTEM_ERROR',
      outputs: [],
      // 失败的任务没有留下写入；此前成功投递写入的余额记录仍在，保留其标记供之后的重新投递撤回
      seedMarks: entry && Array.isArray(entry.seedMarks) ? entry.seedMarks : []
    });
    log.append({
      ...context,
      level: 'error',
      event: '任务失败',
      details: [message, ...(taskError ? taskError.logLines : []), reportLine]
    });
    return { status: 'error', fatal: Boolean(taskError && taskError.fatal), message };
  }

  // 处理一个任务文件夹；返回 { status: 'skipped' | 'ok' | 'reissued' | 'error', fatal? }。
  async function processFolder(folderName, root) {
    const readyMtimeMs = exchangeIo.readReadyMtimeMs(root, folderName);
    if (readyMtimeMs === null) return { status: 'skipped' };

    let requestText = '';
    let request = null;
    let requestError = null;
    try {
      requestText = exchangeIo.readRequestText(root, folderName);
      request = parseRequest(requestText, { folderName });
    } catch (error) {
      requestError = error;
    }
    const key = buildTaskKey(request ? request.taskId : '', folderName);
    const entry = ledger.get(key);
    // 同一次投递已有结论：不重复处理，也不重复写日志
    if (decideDelivery({ entry, readyMtimeMs }) === 'skip') return { status: 'skipped' };

    if (requestError) {
      log.append({ folder: folderName, level: 'info', event: '发现任务' });
      return recordFailure({ root, folderName, key, readyMtimeMs, fingerprint: '', request: null, error: requestError });
    }

    const context = taskLogContext(folderName, request);
    const stagingDirectory = path.join(getStagingRoot(), `${Date.now()}-${randomUUID()}`);
    let fingerprint = '';
    try {
      log.append({
        ...context,
        level: 'info',
        event: '发现任务',
        details: [`日期 ${request.startDate}~${request.endDate}`, `文件 ${request.files.length} 个`]
      });
      const stagedFiles = await exchangeIo.stageInputFiles({
        root,
        folderName,
        files: request.files,
        targetDirectory: path.join(stagingDirectory, 'input')
      });
      fingerprint = buildDeliveryFingerprint({ requestText, files: stagedFiles });
      const unlisted = exchangeIo.listUnlistedInputNames(root, folderName, request.files);
      if (unlisted.length) {
        log.append({ ...context, level: 'warning', event: '忽略未列出的文件', details: [`request.json 没有列出的文件 ${unlisted.length} 个，未处理`] });
      }

      const decision = decideDelivery({
        entry,
        readyMtimeMs,
        fingerprint,
        outputsIntact: Boolean(entry) && exchangeIo.outputsIntact(root, folderName, entry.outputs)
      });
      if (decision === 'reissue') {
        exchangeIo.writeResult(root, folderName, buildOkResult({
          ruleVersion: getRuleVersion(),
          files: entry.outputs,
          message: entry.resultMessage || ''
        }), { done: true });
        ledger.set(key, { ...entry, readyMtimeMs, resultPending: false });
        log.append({ ...context, level: 'info', event: '重复投递', details: ['内容与上次相同且产物仍在，已重写 result.json 与 DONE，未重新生成'] });
        return { status: 'reissued' };
      }

      // 重新处理前清掉 outbox 里上一次的 result.json、DONE 与产物
      exchangeIo.clearOutbox(root, folderName);
      let delivered = null;
      const { notes, seedMarks } = await pipeline.runTask({
        request,
        stagedFiles,
        stagingDirectory,
        // 同一任务上一次成功投递写入的余额记录的标记：内容不同的重新投递据此先撤回再重新生成
        previousSeedMarks: entry && Array.isArray(entry.seedMarks) ? entry.seedMarks : [],
        deliver: (outputs) => {
          delivered = exchangeIo.writeOutputs(root, folderName, outputs);
          return delivered;
        }
      });

      // 余额已提交、产物已在 outbox：写回执。回执写不成时记为待补写，下一轮按相同产物补写，不重新生成。
      const resultMessage = '';
      const okResult = buildOkResult({ ruleVersion: getRuleVersion(), files: delivered, message: resultMessage });
      let resultPending = false;
      try {
        exchangeIo.writeResult(root, folderName, okResult, { done: true });
      } catch (_error) {
        resultPending = true;
      }
      ledger.set(key, {
        status: 'ok',
        readyMtimeMs,
        fingerprint,
        outputs: delivered,
        seedMarks: Array.isArray(seedMarks) ? seedMarks : [],
        resultMessage,
        resultPending
      });
      notes.forEach((note) => log.append({ ...context, level: 'info', event: '处理说明', details: [note] }));
      log.append({
        ...context,
        level: resultPending ? 'warning' : 'info',
        event: resultPending ? '已生成，回执待补写' : '交付',
        details: delivered.map((file) => `${file.billType} ${file.rows} 行`)
      });
      return { status: 'ok' };
    } catch (error) {
      return recordFailure({ root, folderName, key, readyMtimeMs, fingerprint, request, error, entry });
    } finally {
      removeDirectory(stagingDirectory);
    }
  }

  return Object.freeze({ cleanStaleStaging, processFolder });
}

module.exports = { STAGING_DIR_NAME, createJobRunner };
