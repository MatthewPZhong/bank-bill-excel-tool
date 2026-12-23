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
  DELIVERY_MODES,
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
  // 交付方式（「单批次多渠道分开导出明细/余额账单」是否勾选）；每个任务开始时读取一次
  getDeliveryMode = () => DELIVERY_MODES.merged,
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
        seedMarks: entry && Array.isArray(entry.seedMarks) ? entry.seedMarks : [],
        seedRestoreMarks: entry && Array.isArray(entry.seedRestoreMarks) ? entry.seedRestoreMarks : [],
        // 失败回执没写进 outbox（文件被占用等）：outbox 里可能还留着上一次的 DONE 与成功回执，不能就此结束——
        //   保持待补写，之后每一轮再清一次 outbox、写一次失败回执，写成为止
        ...(resultWritten ? {} : { resultPending: true })
      });
    } catch (_error) {
      ledgerWritten = false;
    }
    if (!resultWritten) message = `${message}（result.json 未能写入 outbox，稍后重试）`;
    log.append({
      ...context,
      level: 'error',
      event: '任务失败',
      details: [message, ...(taskError ? taskError.logLines : []), reportLine]
    });
    (error && Array.isArray(error.attemptNotes) ? error.attemptNotes : [])
      .forEach((note) => log.append({ ...context, level: 'info', event: '处理说明', details: [note] }));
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

  // 补写成功回执：余额与产物都是上一次的，只写 result.json 与 DONE。回执写不成（文件被占用等）时保持待补写，下一轮再试，
  //   不删除产物、不把已经成功的任务改记成失败。
  function reissueResult({ root, folderName, key, entry, readyMtimeMs, context }) {
    let reissued = true;
    try {
      exchangeIo.writeResult(root, folderName, buildOkResult({
        ruleVersion: getRuleVersion(),
        files: entry.outputs,
        message: entry.resultMessage || '',
        status: entry.resultStatus
      }), { done: true });
    } catch (_error) {
      reissued = false;
    }
    try {
      // 写成了：记下这次投递已有结论。没写成：同样记下这次投递（内容与产物都已核对过，可以复用）并置 resultPending，
      //   下一轮直接按账本补写，不再重新读取输入——否则那一轮输入恰好读不到，会把已经成功的任务清掉、改记成失败
      ledger.set(key, { ...entry, readyMtimeMs, resultPending: !reissued });
    } catch (_error) {
      // 账本没记上：下一轮按原账本再补写一次回执，结果相同
    }
    const sameDelivery = Number(entry.readyMtimeMs) === Number(readyMtimeMs);
    // 同一次投递的回执一直写不进去时每一轮都会到这里：只在写成时记日志，不逐轮重复
    if (reissued || !sameDelivery) {
      log.append({
        ...context,
        level: reissued ? 'info' : 'warning',
        event: reissued ? (sameDelivery ? '回执已补写' : '重复投递') : '回执待补写',
        details: [reissued
          ? (sameDelivery
            ? '上一轮没写成的 result.json 与 DONE 已补写，未重新生成'
            : '内容与上次相同且产物仍在，已重写 result.json 与 DONE，未重新生成')
          : '内容与上次相同且产物仍在，但 result.json 未能写入 outbox，下一轮再试；产物与余额没有改动']
      });
    }
    return { status: reissued ? 'reissued' : 'pending' };
  }

  // 补写失败回执（见 recordFailure）：清掉 outbox 里的旧内容、写入失败回执；写成后才算这次投递结束。
  function retryFailureResult({ root, folderName, key, entry }) {
    if (!writeFailure(root, folderName, entry.message || '处理失败')) return { status: 'pending' };
    try {
      ledger.set(key, { ...entry, resultPending: false });
    } catch (_error) {
      // 账本没记上：下一轮再写一次相同的失败回执
    }
    log.append({ folder: folderName, level: 'info', event: '失败回执已补写', details: ['上一轮没写成的 result.json 已写入 outbox'] });
    return { status: 'error' };
  }

  // 上一次的回执暂时删不掉、request.json 暂时读不出来的投递（同一次投递只记一次日志）：文件夹名 → 正在等待的那次 READY。
  //   每个文件夹只留一条，等到了（或换了新的投递）就清掉，长期运行不积累。
  const invalidateWaiting = new Map();
  const requestWaiting = new Map();

  // 处理一个任务文件夹；返回 { status: 'skipped' | 'ok' | 'reissued' | 'pending' | 'error', fatal? }。
  async function processFolder(folderName, root) {
    const readyMtimeMs = exchangeIo.readReadyMtimeMs(root, folderName);
    if (readyMtimeMs === null) return { status: 'skipped' };

    let requestText = '';
    let request = null;
    let requestError = null;
    // request.json 在却读不出来（被占用、暂时没有权限等系统错误），区别于内容无效：前者等下一轮，后者才是任务失败
    let requestUnreadable = false;
    try {
      requestText = exchangeIo.readRequestText(root, folderName);
    } catch (error) {
      requestError = error;
      requestUnreadable = !(error instanceof AutomationTaskError);
    }
    if (!requestUnreadable) requestWaiting.delete(folderName);
    if (!requestError) {
      try {
        request = parseRequest(requestText, { folderName });
      } catch (error) {
        requestError = error;
      }
    }
    let key = buildTaskKey(request ? request.taskId : '', folderName);
    let entry;
    try {
      if (request) {
        entry = ledger.get(key);
      } else {
        // 取不到任务标识：先按「文件夹名 + 这次的 READY」找这次投递已有的账本条目（可能记在带任务标识的键下），
        //   找不到才用只有文件夹名的键——那个键下可能还留着更早一次无效投递的条目，不能让它遮住这次已有的结论
        const known = ledger.entries().find(([name, item]) => (
          name.endsWith(`|${folderName}`) && Number(item.readyMtimeMs) === Number(readyMtimeMs)
        ));
        if (known) [key, entry] = known;
        else entry = ledger.get(key);
      }
    } catch (error) {
      if (error && error.code === LEDGER_UNREADABLE_CODE) return ledgerUnreadable(folderName, error);
      throw error;
    }
    // 同一次投递已有结论：不重复处理，也不重复写日志
    if (decideDelivery({ entry, readyMtimeMs }) === 'skip') return { status: 'skipped' };
    const sameDelivery = Boolean(entry) && Number(entry.readyMtimeMs) === Number(readyMtimeMs);
    if (sameDelivery && entry.resultPending) {
      // 同一次投递、回执待补写：不需要重新读取输入
      if (entry.status === 'error') return retryFailureResult({ root, folderName, key, entry });
      if (entry.status === 'ok' && exchangeIo.outputsIntact(root, folderName, entry.outputs)) {
        return reissueResult({ root, folderName, key, entry, readyMtimeMs, context: taskLogContext(folderName, request) });
      }
      // 产物不在了：要重新处理；request.json 读不出来时等下一轮
      if (requestError) return { status: 'pending' };
    }
    // 新的投递（READY 变了）：先让上一次的回执失效，再做耗时的复制与核对。删不掉（对方正在读、文件被占用）时这一轮
    //   不处理也不记结论，下一轮重试——记成已结束的话，旧的 DONE 与成功回执会一直留在 outbox 里被当成这次的结果。
    //   放在“request.json 暂时读不出来”的等待之前：等待可能持续很久，这期间不能让上一次的成功回执一直留着
    if (!sameDelivery) {
      try {
        exchangeIo.invalidateResult(root, folderName);
        invalidateWaiting.delete(folderName);
      } catch (error) {
        // 路径本身不对（outbox 里与任务同名的不是文件夹、里面有文件夹等）不是等一等就能好的：按任务失败记下并写明原因
        if (error instanceof AutomationTaskError) {
          return recordFailure({ root, folderName, key, readyMtimeMs, fingerprint: '', request, error, entry });
        }
        if (invalidateWaiting.get(folderName) !== readyMtimeMs) {
          invalidateWaiting.set(folderName, readyMtimeMs);
          log.append({
            ...taskLogContext(folderName, request),
            level: 'warning',
            event: '上一次的回执暂时删不掉',
            details: ['outbox 里上一次的 DONE / result.json 无法删除（可能被占用），本次投递暂不处理，之后每一轮重试']
          });
        }
        return { status: 'pending' };
      }
    }
    if (requestUnreadable) {
      // 这次投递还没有结论而 request.json 暂时读不出来：不处理、不记结论，下一轮再读（同一次投递只记一次日志）
      if (requestWaiting.get(folderName) !== readyMtimeMs) {
        requestWaiting.set(folderName, readyMtimeMs);
        log.append({
          folder: folderName,
          level: 'warning',
          event: 'request.json 暂时读不出来',
          details: ['文件可能被占用，本次投递暂不处理，之后每一轮重试']
        });
      }
      return { status: 'pending' };
    }

    if (requestError) {
      log.append({ folder: folderName, level: 'info', event: '发现任务' });
      return recordFailure({ root, folderName, key, readyMtimeMs, fingerprint: '', request: null, error: requestError });
    }

    const context = taskLogContext(folderName, request);
    const deliveryMode = getDeliveryMode();
    const splitByChannel = deliveryMode === DELIVERY_MODES.byChannel;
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
        deliveryMode,
        outputsIntact: Boolean(entry) && exchangeIo.outputsIntact(root, folderName, entry.outputs)
      });
      if (decision === 'reissue') return reissueResult({ root, folderName, key, entry, readyMtimeMs, context });

      // 重新处理前清掉 outbox 里上一次的 result.json、DONE 与产物
      exchangeIo.clearOutbox(root, folderName);
      let delivered = null;
      // 恢复文件读不出来按没有处理：哪些记录需要原记录由账本里的 seedRestoreMarks 说明，缺了由管线报出
      let previousSeedRestores = [];
      try {
        previousSeedRestores = restoreStore ? restoreStore.read(key) : [];
      } catch (_error) {
        previousSeedRestores = [];
      }
      // status 是账本自己的结论（成功 / 失败）；resultStatus 是写给对方的回执状态，补写与重复投递时照原样写回
      const okEntry = ({ seedMarks, seedRestores, resultMessage, resultStatus, resultPending }) => ({
        status: 'ok',
        readyMtimeMs,
        fingerprint,
        outputs: delivered,
        seedMarks: Array.isArray(seedMarks) ? seedMarks : [],
        // 覆盖过原记录的那些记录的标记（只有哈希）：撤回时据此确认原记录的备份齐全
        seedRestoreMarks: (Array.isArray(seedRestores) ? seedRestores : []).map((item) => item.afterMark),
        resultMessage: resultMessage || '',
        ...(resultStatus === 'warning' ? { resultStatus } : {}),
        ...(splitByChannel ? { deliveryMode } : {}),
        resultPending
      });
      const { notes, seedMarks, seedRestores, resultMessage, resultStatus } = await pipeline.runTask({
        request,
        stagedFiles,
        stagingDirectory,
        splitByChannel,
        // 同一任务上一次成功投递写入的余额记录的标记与被覆盖的原记录：内容不同的重新投递据此先撤回再重新生成
        previousSeedMarks: entry && Array.isArray(entry.seedMarks) ? entry.seedMarks : [],
        previousSeedRestores,
        previousSeedRestoreMarks: entry && Array.isArray(entry.seedRestoreMarks) ? entry.seedRestoreMarks : [],
        // 在余额提交之前执行：产物写进 outbox，再把「已生成、回执待写」记进账本。任何一步失败都由管线整体还原余额
        //   （之后的 recordFailure 清掉 outbox 里写了一半的产物）。记完账本再提交，进程此时退出也能按账本补写回执。
        deliver: (outputs, state = {}) => {
          (Array.isArray(state.auditNotes) ? state.auditNotes : [])
            .forEach((note) => {
              // 没有人确认就去掉的交易必须留有记录，写不进就不交付（由管线整体还原余额）
              if (log.append({ ...context, level: 'info', event: '处理说明', details: [note] }) === false) {
                throw new AutomationTaskError('SINGLE_DATE_LOG_FAILED', `${note.startsWith('存在Pending账单') ? '「存在Pending账单」的处理记录' : '去除旧日期明细的记录'}写不进自动化日志，没有交付；请检查日志能否写入后重新投递`);
              }
            });
          delivered = exchangeIo.writeOutputs(root, folderName, outputs);
          if (restoreStore) restoreStore.write(key, state.seedRestores);
          try {
            ledger.set(key, okEntry({
              seedMarks: state.seedMarks, seedRestores: state.seedRestores,
              resultMessage: state.resultMessage, resultStatus: state.resultStatus, resultPending: true
            }));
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
        exchangeIo.writeResult(root, folderName, buildOkResult({
          ruleVersion: getRuleVersion(), files: delivered, message: resultMessage, status: resultStatus
        }), { done: true });
      } catch (_error) {
        resultPending = true;
      }
      if (!resultPending) {
        try {
          ledger.set(key, okEntry({ seedMarks, seedRestores, resultMessage, resultStatus, resultPending: false }));
        } catch (_error) {
          // 回执已写出、账本仍是「待写回执」：下一轮会再写一次相同的回执，不影响结论
        }
      }
      notes.forEach((note) => log.append({ ...context, level: 'info', event: '处理说明', details: [note] }));
      log.append({
        ...context,
        level: resultPending || resultStatus === 'warning' ? 'warning' : 'info',
        event: resultPending ? '已生成，回执待补写' : '交付',
        details: (resultStatus === 'warning' ? ['回执状态 warning'] : []).concat(delivered.map((file) => `${file.channel ? `${file.channel} ` : ''}${file.billType} ${file.rows} 行`))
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
