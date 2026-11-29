'use strict';

// v3.2.25 Billflow 自动化：单个任务文件夹的处理（spec §4.3、§4.8）。
//   读 request.json → 幂等判断 → 让上一次的回执失效 → 复制并核对输入 → 生成管线（提交前写产物、记账本）→
//   写回执（result.json → DONE）→ 写日志。失败时 outbox 只有 result.json（status: error），余额管理由管线整体还原。
//   顺序上的要点：账本在余额提交之前记下「已生成、回执待写」，写不进账本时余额一并还原；回执写不成只记为待补写，
//   不删除产物、不改结论。

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { LEDGER_UNREADABLE_CODE } = require('./task-ledger');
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
  // 被任务覆盖的原余额记录（见 task-ledger 的 createSeedRestoreStore）；不给时不做恢复
  restoreStore = null,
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
    let ledgerWritten = true;
    try {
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
    } catch (_error) {
      ledgerWritten = false;
    }
    log.append({
      ...context,
      level: 'error',
      event: '任务失败',
      details: [message, ...(taskError ? taskError.logLines : []), reportLine]
    });
    if (!ledgerWritten) {
      // 结论记不进账本：下一轮会把这个任务当成没处理过再来一遍，停下来等人工处理
      return {
        status: 'error',
        fatal: true,
        message,
        fatalDetail: `任务账本写不进去（${ledger.filePath || 'automation/ledger.json'}），请检查该文件与磁盘后重新勾选启用`
      };
    }
    return {
      status: 'error',
      fatal: Boolean(taskError && taskError.fatal),
      message,
      ...(taskError && taskError.fatal ? { fatalDetail: '余额文件未能自动还原，请按上一条日志处理后重新勾选启用' } : {})
    };
  }

  // 账本读不出来：不处理任何任务、不动 outbox（按空账本继续会覆盖原账本，重新投递时就撤不回上一次的余额）。
  function ledgerUnreadable(folderName, error) {
    log.append({
      folder: folderName,
      level: 'error',
      event: '任务账本读不出来',
      details: [`文件：${(error && error.filePath) || ledger.filePath || 'automation/ledger.json'}`, '本任务没有处理，outbox 没有改动']
    });
    return {
      status: 'error',
      fatal: true,
      message: '自动化任务账本读不出来',
      fatalDetail: '任务账本读不出来：请修复该文件，或确认不需要后把它移走，再重新勾选启用'
    };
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
    let entry;
    try {
      entry = ledger.get(key);
    } catch (error) {
      if (error && error.code === LEDGER_UNREADABLE_CODE) return ledgerUnreadable(folderName, error);
      throw error;
    }
    // 同一次投递已有结论：不重复处理，也不重复写日志
    if (decideDelivery({ entry, readyMtimeMs }) === 'skip') return { status: 'skipped' };
    // 新的投递（READY 变了）：先让上一次的回执失效，再做耗时的复制与核对；补写回执的那一轮没有旧回执，不受影响
    const newDelivery = !entry || Number(entry.readyMtimeMs) !== Number(readyMtimeMs);
    if (newDelivery) {
      try {
        exchangeIo.invalidateResult(root, folderName);
      } catch (error) {
        return recordFailure({ root, folderName, key, readyMtimeMs, fingerprint: '', request, error, entry });
      }
    }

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
        // 余额与产物都是上一次的：只补写回执。回执写不成（文件被占用等）时保持待补写，下一轮再试，
        //   不删除产物、不把已经成功的任务改记成失败。
        let reissued = true;
        try {
          exchangeIo.writeResult(root, folderName, buildOkResult({
            ruleVersion: getRuleVersion(),
            files: entry.outputs,
            message: entry.resultMessage || ''
          }), { done: true });
        } catch (_error) {
          reissued = false;
        }
        try {
          // 写成了：记下这次投递已有结论；没写成：readyMtimeMs 不动、resultPending 置位，下一轮还会进到这里
          ledger.set(key, reissued
            ? { ...entry, readyMtimeMs, resultPending: false }
            : { ...entry, resultPending: true });
        } catch (_error) {
          // 账本没记上：下一轮按原账本再补写一次回执，结果相同
        }
        log.append({
          ...context,
          level: reissued ? 'info' : 'warning',
          event: reissued ? '重复投递' : '回执待补写',
          details: [reissued
            ? '内容与上次相同且产物仍在，已重写 result.json 与 DONE，未重新生成'
            : '内容与上次相同且产物仍在，但 result.json 未能写入 outbox，下一轮再试；产物与余额没有改动']
        });
        return { status: reissued ? 'reissued' : 'pending' };
      }

      // 重新处理前清掉 outbox 里上一次的 result.json、DONE 与产物
      exchangeIo.clearOutbox(root, folderName);
      let delivered = null;
      const previousSeedRestores = restoreStore ? restoreStore.read(key) : [];
      const okEntry = ({ seedMarks, resultMessage, resultPending }) => ({
        status: 'ok',
        readyMtimeMs,
        fingerprint,
        outputs: delivered,
        seedMarks: Array.isArray(seedMarks) ? seedMarks : [],
        resultMessage: resultMessage || '',
        resultPending
      });
      const { notes, seedMarks, resultMessage } = await pipeline.runTask({
        request,
        stagedFiles,
        stagingDirectory,
        // 同一任务上一次成功投递写入的余额记录的标记与被覆盖的原记录：内容不同的重新投递据此先撤回再重新生成
        previousSeedMarks: entry && Array.isArray(entry.seedMarks) ? entry.seedMarks : [],
        previousSeedRestores,
        // 在余额提交之前执行：产物写进 outbox，再把「已生成、回执待写」记进账本。任何一步失败都由管线整体还原余额
        //   （之后的 recordFailure 清掉 outbox 里写了一半的产物）。记完账本再提交，进程此时退出也能按账本补写回执。
        deliver: (outputs, state = {}) => {
          delivered = exchangeIo.writeOutputs(root, folderName, outputs);
          if (restoreStore) restoreStore.write(key, state.seedRestores);
          try {
            ledger.set(key, okEntry({ seedMarks: state.seedMarks, resultMessage: state.resultMessage, resultPending: true }));
          } catch (error) {
            // 账本没记上：恢复记录退回上一次的内容，与账本里上一次的标记保持一致
            if (restoreStore) {
              try {
                restoreStore.write(key, previousSeedRestores);
              } catch (_restoreError) {
                // 尽力而为
              }
            }
            throw error;
          }
          return delivered;
        }
      });

      // 余额已提交、产物已在 outbox、账本已记为待写回执：写回执。写不成时保持待补写，下一轮按相同产物补写，不重新生成。
      let resultPending = false;
      try {
        exchangeIo.writeResult(root, folderName, buildOkResult({ ruleVersion: getRuleVersion(), files: delivered, message: resultMessage }), { done: true });
      } catch (_error) {
        resultPending = true;
      }
      if (!resultPending) {
        try {
          ledger.set(key, okEntry({ seedMarks, resultMessage, resultPending: false }));
        } catch (_error) {
          // 回执已写出、账本仍是「待写回执」：下一轮会再写一次相同的回执，不影响结论
        }
      }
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
