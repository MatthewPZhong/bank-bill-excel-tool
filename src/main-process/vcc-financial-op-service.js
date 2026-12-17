'use strict';
const { memoryCarrierAdmission, releaseCurrentMemoryActivity, runMemoryActivity } = require('./memory-activity');

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { deserializeError } = require('./serialize-error');
const {
  SOURCE_TYPES,
  SOURCE_LABELS,
} = require('../backend/vcc-financial-op/definitions');
const {
  isValidInputFingerprint,
  preflightRequiredResult
} = require('../backend/vcc-financial-op/calculator');
const {
  listAdjustmentOptions: listAdjustmentOptionsFromDb
} = require('../backend/vcc-financial-op/result-adjustments');
const { normalizeYearMonth } = require('../backend/vcc-financial-op/row-mapper');
const repository = require('../backend/vcc-financial-op-db/repository');
const {
  disputeGapMessage, getDisputeImportState, getDisputeStatus, parseImportRecordPreprocess
} = require('../backend/vcc-financial-op-db/dispute-repository');
const {
  IMPORT_CANCELLED_CODE
} = require('../backend/vcc-financial-op/detail-importer');
const {
  freezeImportArchiveHandoffFiles,
  normalizeImportBatchId,
  storedRecordResult
} = require('../backend/vcc-financial-op/import-service');
const {
  operationError,
  STATE_CHANGED_CODE,
  STATE_CHANGED_MESSAGE,
  validateOperationConfirmation
} = require('../backend/vcc-financial-op/operation-state');
const { runResultWorkbookWorker } = require('./vcc-financial-op-result-workbook-runner');
const { archivedResultSnapshot, assertSameArchivedResult } = require('./vcc-financial-op-result-export-contract');
const { writeImportAuditWorkbook } = require('./vcc-financial-op-audit-writer');
const {
  CHECK_EXPORT_DEFINITIONS
} = require('./vcc-financial-op-dataset-writer');
const {
  VCC_MUTATION_OPERATIONS
} = require('../backend/vcc-financial-op/mutation-policy');
const {
  reconcileVccImportArchiveLineage
} = require('./vcc-financial-op-archive-lineage');
const { resolveInspectionPaths, assembleImportPlan } = require('../backend/vcc-financial-op/workbook-import-plan');
const { inspectionThreadLimit, startInspectionPool } = require('./vcc-financial-op-import-pool');
const { VCC_IMPORT_ACTION, vccInspectAction } = require('./execution-descriptors/vcc-memory-profiles');
const { ADMISSION_OPERATION } = require('./vcc-financial-op-diagnostics');
const { createWorkerTempDirectory } = require('./vcc-financial-op-worker-temp');

const WORKER_PATH = path.join(__dirname, '../backend/vcc-financial-op/worker-entry.js');
const READ_WORKER_PATH = path.join(__dirname, 'vcc-financial-op-read-worker.js');
const RESULT_WRITE_WORKER_PATH = path.join(__dirname, 'vcc-financial-op-write-worker.js');
const REVIEW_WORKER_PATH = path.join(__dirname, 'vcc-financial-op-review-worker.js');
const { validateReviewRequest, assertReviewCurrent, reviewError } = require('../backend/vcc-financial-op/review-export-contract');
const { assertTargetAllowed, captureTarget, publishReviewFile } = require('./vcc-financial-op-review-target');
const READ_ONLY_TASKS = new Set([
  'inspect-plan', 'revalidate-plan', 'export-review',
  'export-dataset', 'export-result', 'export-import-audit', 'export-read-only'
]);
// 会打开原表的任务：给线程单独的临时目录，线程退出后统一清理。
const SOURCE_READING_ACTIONS = new Set(['inspect-plan', 'import']);
// 只有会改变 VCC 业务数据的任务结束后才推进任务计数，使已打开的预览失效（spec D4）；
// 选文件预检与各类导出不改数据，结束后预览仍有效。
const WRITE_TASK_ACTIONS = new Set([
  'import',
  'calculate',
  'initialize-opening',
  VCC_MUTATION_OPERATIONS.ADD_ADJUSTMENT,
  VCC_MUTATION_OPERATIONS.ARCHIVE_RESULT,
  VCC_MUTATION_OPERATIONS.UNARCHIVE_MONTH,
  VCC_MUTATION_OPERATIONS.DELETE_DATA_TARGET
]);

const IMPORT_STATUS_TEXT = Object.freeze({
  deleted: '已删除',
  success: '导入成功',
  success_with_skips: '成功（含跳过/异常过滤）',
  all_skipped: '全部幂等跳过',
  failed_conflict: '失败（幂等冲突）',
  failed_validation: '失败（校验异常）',
  importing: '导入中'
});

const RESULT_STATUS_TEXT = Object.freeze({ calculated: '待确认', archived: '已归档' });

// 超出内存档位额度：读取途中自行检查出超额；或档位设了堆上限，到上限时由 Node 结束线程（没有设上限时属于原来就有的内存不足，换回原来的方式也不会好转）。
function exceedsMemoryBudget(error, budget) {
  if (!error || !budget) return false;
  return error.code === 'EXECUTION_MEMORY_LIMIT_EXCEEDED' || (error.code === 'ERR_WORKER_OUT_OF_MEMORY' && Boolean(budget.resourceLimits));
}

function explainMemoryLimit(error) {
  error.message = '读取原表所需内存超过后台线程的额度，导入已停止，未完成的原表没有进入有效数据集';
  error.detailLines = ['请重新导入：本次启动内会改用原来不限内存的方式。'];
  return error;
}

const DATA_STATUS_TEXT = Object.freeze({
  unprocessed: '未处理',
  archived: '已归档'
});

const SUCCESSFUL_IMPORT_STATUSES = new Set([
  'success',
  'success_with_skips',
  'all_skipped'
]);

function recoverImportPartialResult(database, batchId, expectedTargetMonth) {
  const batch = repository.getImportBatch(database.db, batchId);
  if (!batch || (expectedTargetMonth && batch.target_month !== expectedTargetMonth)) return null;
  const records = repository.listImportRecordsByBatch(database.db, batchId)
    .map((record) => storedRecordResult(record, database.db));
  if (records.length === 0) return null;
  return Object.freeze({
    batchId,
    targetMonth: batch.target_month,
    status: 'error',
    partialCommitted: records.some((record) => SUCCESSFUL_IMPORT_STATUSES.has(record.status)),
    records: Object.freeze(records)
  });
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (_error) {
    return fallback;
  }
}

function detailRecordShape(record, db) {
  const sourceFiles = parseJson(record.source_files_json, []);
  const originalStatus = record.status;
  const deleted = Boolean(record.dataset_deleted_at);
  return {
    id: record.id,
    batchId: record.batch_id,
    targetMonth: record.target_month,
    sourceType: record.source_type,
    sourceLabel: SOURCE_LABELS[record.source_type] || record.source_type,
    sourceFiles,
    sourceFileDisplay: sourceFiles.length <= 1 ? (sourceFiles[0] || '') : `${sourceFiles.length} 个文件`,
    startedAt: record.started_at,
    finishedAt: record.finished_at,
    status: deleted ? 'deleted' : originalStatus,
    statusText: deleted ? IMPORT_STATUS_TEXT.deleted : (IMPORT_STATUS_TEXT[originalStatus] || originalStatus),
    originalStatus,
    originalStatusText: IMPORT_STATUS_TEXT[originalStatus] || originalStatus,
    datasetDeletedAt: record.dataset_deleted_at || null,
    datasetDeletionId: record.dataset_deletion_id || null,
    rawCount: Number(record.raw_count) || 0,
    insertedCount: Number(record.inserted_count) || 0,
    skippedCount: Number(record.skipped_count) || 0,
    invalidKeyCount: Number(record.invalid_key_count) || 0,
    conflictCount: Number(record.conflict_count) || 0,
    formatErrorCount: Number(record.format_error_count) || 0,
    rolledBackCount: Number(record.rolled_back_count) || 0,
    anomalyCount: record.exportable_anomaly_count != null
      ? Number(record.exportable_anomaly_count) || 0
      : (db
        ? repository.countExportableImportAnomalies(db, record.id)
        : (Number(record.anomaly_count) || 0)),
    archiveState: record.archive_state || 'pending',
    errorMessage: record.error_message || '',
    preprocess: record.source_type === SOURCE_TYPES.CHANNEL ? parseImportRecordPreprocess(record) : null
  };
}

function effectiveRunShape(effective) {
  if (!effective) return null;
  const balances = effective.balances.map((row) => ({
    ...row,
    periodAmount: row.effectivePeriodAmount,
    calculatedBalance: row.effectiveCalculatedBalance,
    difference: row.effectiveDifference
  }));
  return {
    runId: effective.run.runId,
    targetMonth: effective.run.targetMonth,
    status: effective.run.status,
    resultRevision: effective.run.resultRevision,
    inputFingerprint: effective.run.inputFingerprint,
    createdAt: effective.run.createdAt,
    updatedAt: effective.run.updatedAt,
    archivedAt: effective.run.archivedAt,
    baseRows: effective.baseRows,
    adjustments: effective.adjustments,
    effectiveRows: effective.effectiveRows,
    balances,
    review: effective.review
  };
}

function createVccFinancialOpService({
  database,
  assetsDir,
  pendingTemplateSource = null,
  appVersion = null,
  buildSha = null,
  workerFactory = (filename, options) => memoryCarrierAdmission(null).observe(new Worker(filename, options)),
  readWorkerFactory = (filename, options) => memoryCarrierAdmission(null).observe(new Worker(filename, options)),
  writeWorkerFactory = (filename, options) => memoryCarrierAdmission(null).observe(new Worker(filename, options)),
  reviewWorkerFactory = (filename, options) => memoryCarrierAdmission(null).observe(new Worker(filename, options)),
  writeResultWorkbookFn = runResultWorkbookWorker,
  acquireResultExportLeaseFn = null,
  writeImportAuditWorkbookFn = writeImportAuditWorkbook,
  publishOutputFilesFn = null,
  archiveConsistencyLogger = null,
  operationDiagnosticLogger = null,
  archiveRepositoryProvider = null,
  archiveServiceProvider = null,
  // () => 按可用内存选档的准入对象（见 vcc-financial-op-import-admission）；不提供时一律按原来的单线程方式运行。
  importAdmissionProvider = null,
  availableParallelism = os.availableParallelism(),
  cancelTimeoutMs = 120000
}) {
  let activeTask = null;
  let taskGeneration = 0;
  let closing = false;
  let activeMonthsCache = null;
  let archivedMonthsCache = null;
  const activeReadWorkers = new Set();
  // 按档位限额运行时内存不够用的任务类型：本次启动内改用原来不限额的方式，避免同一批文件反复失败。
  const limitExceededTasks = new Set();
  repository.recoverInterruptedImports(database.db);

  function syncImportArchiveLineage() {
    if (activeTask?.action === 'export-review') return { available: true, skipped: true, reason: 'review-export-active' };
    try {
      const archiveRepository = typeof archiveRepositoryProvider === 'function'
        ? archiveRepositoryProvider()
        : null;
      return reconcileVccImportArchiveLineage({
        db: database.db,
        archiveRepository
      });
    } catch (error) {
      if (operationDiagnosticLogger) {
        try {
          operationDiagnosticLogger({
            operation: 'sync-import-archive-lineage',
            code: error && error.code ? error.code : 'archive-lineage-sync-failed',
            message: error && error.message ? error.message : String(error)
          });
        } catch (_loggerError) { /* diagnostic logger must not change business result */ }
      }
      return Object.freeze({
        available: false,
        bound: 0,
        failed: 0,
        pending: 0,
        released: 0,
        error: error && error.message ? error.message : String(error)
      });
    }
  }

  function acquireTask(action, {
    kind = 'worker',
    destructive = false,
    expectedTaskGeneration = null
  } = {}) {
    if (closing) {
      throw operationError('service-closing', 'VCC 财务OP服务正在关闭，不能开始新任务。');
    }
    if (activeTask) {
      throw operationError('active-vcc-task', '已有 VCC 财务OP任务正在运行，请等待完成。');
    }
    if (expectedTaskGeneration !== null && expectedTaskGeneration !== undefined) {
      const expected = Number(expectedTaskGeneration);
      if (!Number.isSafeInteger(expected) || expected < 0 || expected !== taskGeneration) {
        throw operationError(STATE_CHANGED_CODE, STATE_CHANGED_MESSAGE, {
          context: { expectedTaskGeneration, actualTaskGeneration: taskGeneration }
        });
      }
    }
    let complete;
    const completion = new Promise((resolve) => { complete = resolve; });
    const task = {
      action,
      kind,
      destructive,
      baseGeneration: taskGeneration,
      claim: Object.freeze({
        action,
        generation: taskGeneration,
        identity: Object.freeze({})
      }),
      protected: false,
      phase: kind === 'worker' ? 'pretransaction' : 'direct',
      cancelRequested: false,
      worker: null,
      // 先等内存额度再启动线程的任务：{ cancel, terminate }，等待中和多线程运行时都能取消。
      control: null,
      completion,
      complete,
      released: false
    };
    activeTask = task;
    return task;
  }

  function releaseTask(task, outcome) {
    if (!task || task.released) return;
    task.released = true;
    if (activeTask === task) {
      activeTask = null;
      if (WRITE_TASK_ACTIONS.has(task.action)) {
        taskGeneration += 1;
        activeMonthsCache = null;
        archivedMonthsCache = null;
      }
    }
    task.complete(outcome);
  }

  async function runDirectTask(action, callback, options = {}) {
    const task = acquireTask(action, { ...options, kind: 'direct' });
    try {
      const result = await callback(task);
      releaseTask(task, { type: 'result', result });
      return result;
    } catch (error) {
      releaseTask(task, { type: 'error', error });
      throw error;
    }
  }

  function runWorker(action, payload, onProgress, options = {}) {
    return startWorker(action, payload, onProgress, options).promise;
  }

  // 启动一个 Worker 并返回 { promise, closed, cancel, terminate }；closed 在线程真正退出后完成。
  //   options.task 沿用已经占住的任务位；resourceLimits 为获批内存档位的堆上限。
  function startWorker(action, payload, onProgress, options = {}) {
    const {
      workerPath = WORKER_PATH,
      createWorker = workerFactory,
      recoverImportBatchId = null,
      recoverImportTargetMonth = null,
      task: heldTask = null,
      resourceLimits = null,
      ...taskOptions
    } = options;
    const task = heldTask || acquireTask(action, taskOptions);
    const temporaryFiles = SOURCE_READING_ACTIONS.has(action) ? createWorkerTempDirectory() : null;
    let worker = null;
    let resolveClosed;
    const closed = new Promise((resolve) => { resolveClosed = resolve; });
    const promise = new Promise((resolve, reject) => {
      try {
        worker = createWorker(workerPath, {
          workerData: {
            action,
            payload: {
              ...(payload || {}),
              taskGeneration: task.baseGeneration,
              appVersion,
              buildSha
            },
            dbPath: database.dbPath
          },
          ...(temporaryFiles ? { env: temporaryFiles.env } : {}),
          ...(resourceLimits ? { resourceLimits } : {})
        });
        task.worker = worker;
      } catch (error) {
        temporaryFiles?.remove();
        resolveClosed();
        releaseTask(task, { type: 'error', error });
        reject(error);
        return;
      }
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        // 线程交回结果时已经关闭全部原表；没有交回结果的，在退出时删除。
        temporaryFiles?.remove();
        if (error) {
          if (action === 'import' && recoverImportBatchId) {
            try {
              repository.failImportBatch(database.db, recoverImportBatchId, {
                errorCode: error.code || 'worker-interrupted-import',
                message: error.message || 'VCC 财务OP导入 worker 异常退出'
              });
            } catch (_recoveryError) { /* 下次启动继续恢复 */ }
            if (!error.partialResult) {
              try {
                const partialResult = recoverImportPartialResult(
                  database,
                  recoverImportBatchId,
                  recoverImportTargetMonth
                );
                if (partialResult) error.partialResult = partialResult;
              } catch (_readError) { /* 保留 worker 主错误；下次启动继续恢复 */ }
            }
          } else if (!['inspect-plan', 'revalidate-plan', 'export-review'].includes(action)) {
            try { repository.recoverInterruptedImports(database.db); } catch (_recoveryError) { /* 下次启动继续恢复 */ }
          }
          releaseTask(task, { type: 'error', error });
          reject(error);
        } else {
          releaseTask(task, { type: 'result', result });
          resolve(result);
        }
      };
      worker.on('message', (message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'progress') {
          if (typeof onProgress === 'function') onProgress(message.progress);
        } else if (message.type === 'diagnostic') {
          if (operationDiagnosticLogger) {
            try { operationDiagnosticLogger(message.diagnostic); } catch (_error) { /* 诊断不可阻断业务 */ }
          }
        } else if (message.type === 'critical-ready') {
          if (!task.destructive) {
            finish(operationError(
              'worker-protocol-error',
              `非破坏性任务 ${action} 意外请求进入破坏性事务。`
            ));
            return;
          }
          task.phase = 'critical-ready';
          if (task.cancelRequested) {
            try { worker.postMessage({ type: 'cancel' }); } catch (_error) { /* exit 事件收口 */ }
            return;
          }
          // 父进程先标记为不可终止，再确认 worker 可以进入事务。
          task.protected = true;
          task.phase = 'protected';
          try {
            worker.postMessage({ type: 'critical-ack' });
          } catch (error) {
            finish(error);
          }
        } else if (message.type === 'result') {
          finish(null, message.result);
        } else if (message.type === 'error') {
          finish(deserializeError(message.error));
        }
      });
      worker.on('error', (error) => finish(error));
      worker.on('exit', (code) => {
        temporaryFiles?.remove();
        resolveClosed();
        if (!settled) finish(new Error(`VCC 财务OP后台任务退出但未返回结果（code ${code}）`));
      });
    });
    return {
      promise,
      closed,
      cancel() {
        try { if (worker) worker.postMessage({ type: 'cancel' }); } catch (_error) { /* exit 事件收口 */ }
      },
      async terminate() { if (worker) await worker.terminate(); }
    };
  }

  function normalizeResultWritePayload(action, payload = {}) {
    if (action === VCC_MUTATION_OPERATIONS.UNARCHIVE_MONTH) {
      return {
        targetMonth: payload.targetMonth,
        expectedPreviewToken: payload.expectedPreviewToken,
        confirmCascade: payload.confirmCascade === true
      };
    }
    if (action === VCC_MUTATION_OPERATIONS.DELETE_DATA_TARGET) {
      return {
        targetMonth: payload.targetMonth,
        targetType: payload.targetType || payload.sourceType,
        expectedPreviewToken: payload.expectedPreviewToken,
        reason: payload.reason
      };
    }
    const common = {
      runId: payload.runId,
      expectedResultRevision: payload.expectedResultRevision,
      expectedPreviewToken: payload.expectedPreviewToken
    };
    if (action === VCC_MUTATION_OPERATIONS.ARCHIVE_RESULT) return common;
    if (action === VCC_MUTATION_OPERATIONS.ADD_ADJUSTMENT) {
      return {
        ...common,
        rowKey: payload.rowKey,
        currency: payload.currency,
        adjustmentAmount: payload.adjustmentAmount,
        reason: payload.reason
      };
    }
    throw operationError('invalid-vcc-write-action', `未知 VCC 结果写入 action：${action || ''}`);
  }

  function runResultWriteWorker(action, payload = {}, onProgress, operationContext = null) {
    const normalizedPayload = normalizeResultWritePayload(action, payload);
    const confirmedGeneration = validateOperationConfirmation(
      normalizedPayload.expectedPreviewToken,
      payload.taskGeneration
    );
    return runWorker(action, {
      ...normalizedPayload,
      operationContext
    }, onProgress, {
      destructive: true,
      expectedTaskGeneration: confirmedGeneration,
      workerPath: RESULT_WRITE_WORKER_PATH,
      createWorker: writeWorkerFactory
    });
  }

  function runReadWorker(action, payload = {}, completingTask = null) {
    if (closing && (!completingTask || completingTask !== activeTask)) {
      return Promise.reject(operationError(
        'service-closing',
        'VCC 财务OP服务正在关闭，不能开始新读取。'
      ));
    }
    const capturedGeneration = taskGeneration;
    const capturedTask = activeTask;
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = readWorkerFactory(READ_WORKER_PATH, {
          workerData: {
            action,
            payload: {
              ...payload,
              taskGeneration: capturedGeneration,
              taskActive: Boolean(capturedTask)
            },
            dbPath: database.dbPath
          }
        });
        activeReadWorkers.add(worker);
      } catch (error) {
        reject(error);
        return;
      }
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        activeReadWorkers.delete(worker);
        if (error) {
          reject(error);
          return;
        }
        if (taskGeneration !== capturedGeneration || activeTask !== capturedTask) {
          reject(operationError(STATE_CHANGED_CODE, STATE_CHANGED_MESSAGE, {
            context: {
              expectedTaskGeneration: capturedGeneration,
              actualTaskGeneration: taskGeneration,
              activeTaskChanged: activeTask !== capturedTask
            }
          }));
          return;
        }
        resolve(result);
      };
      worker.on('message', (message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'result') finish(null, message.result);
        else if (message.type === 'error') finish(deserializeError(message.error));
      });
      worker.on('error', (error) => finish(error));
      worker.on('exit', (code) => {
        if (!settled) finish(new Error(`VCC 财务OP只读任务退出但未返回结果（code ${code}）`));
      });
    });
  }

  function reportDiagnostic(diagnostic) {
    if (!operationDiagnosticLogger) return;
    try { operationDiagnosticLogger(diagnostic); } catch (_error) { /* 诊断不可阻断业务 */ }
  }

  function reportAdmission(action, reason, { profileId = null, threads = 1, waitedMs = 0 } = {}) {
    reportDiagnostic({ operation: ADMISSION_OPERATION, action, reason, profileId, threads, waitedMs, availableBytes: os.freemem() });
  }

  // 返回可以申请该动作的准入对象；没有合格档位或本次启动内已证明额度不够用时返回 null，按原来的方式运行。
  function importAdmissionFor(action, actionKey) {
    if (typeof importAdmissionProvider !== 'function') return null;
    if (limitExceededTasks.has(action)) {
      reportAdmission(action, 'limit-exceeded');
      return null;
    }
    let admission;
    try {
      admission = importAdmissionProvider();
    } catch (_error) {
      // 后台 runtime 正在关闭或无法创建：不影响导入本身。
      reportAdmission(action, 'admission-failed');
      return null;
    }
    if (admission && admission.isAvailable(actionKey)) return admission;
    reportAdmission(action, 'unqualified');
    return null;
  }

  // 先占住任务位，再按可用内存选档；等待和运行期间都能取消。
  //   chooseActionKey(signal)：占住任务位之后决定申请哪个动作，可以是异步的；signal 中止后必须尽快返回。
  //   start(budget, task)：取得额度后同步启动，返回 { promise, closed, cancel, terminate }。
  //   startOriginal(task)：按原来的单线程方式启动，用于排不上或额度不适用时；retryOriginal 表示运行中超出额度也可以这样重来
  //   （只限没有写入任何数据的任务）。
  async function runAdmittedTask(action, { admission, chooseActionKey, onProgress, cancelMessage, start, startOriginal, retryOriginal = false }) {
    const task = acquireTask(action);
    const controller = new AbortController();
    const { signal } = controller;
    let carrier = null;
    let grantedBudget = null;
    task.control = {
      cancel: () => controller.abort(),
      terminate: () => (carrier ? carrier.terminate() : undefined)
    };
    const cancelled = () => operationError(IMPORT_CANCELLED_CODE, cancelMessage);
    const reportWaiting = (waitedMs, maxWaitMs) => {
      if (typeof onProgress === 'function') onProgress({ phase: 'waiting', waitedMs, maxWaitMs });
    };

    // 低内存档的拆分是独占的，正在运行时先等它结束。已经占住任务位，可以随时取消，所以一直等，不报忙。
    const runOriginal = async () => {
      for (;;) {
        if (signal.aborted) throw cancelled();
        let launched = false;
        try {
          return await runMemoryActivity(() => {
            launched = true;
            if (signal.aborted) throw cancelled();
            carrier = startOriginal(task);
            signal.addEventListener('abort', () => carrier.cancel(), { once: true });
            return carrier.promise;
          }, { timeoutMs: 1000 });
        } catch (error) {
          if (launched || error.code !== 'RESOURCE_MEMORY_ACTIVITY_BUSY') throw error;
          reportWaiting(null, null);
        }
      }
    };

    const runWithinBudget = async () => {
      const actionKey = await chooseActionKey(signal);
      if (signal.aborted) throw cancelled();
      // 本次 IPC 已登记为“增长未知”的活动，不先撤下会挡住自己的申请。
      releaseCurrentMemoryActivity();
      try {
        return await admission.run({
          actionKey,
          signal,
          onWaiting: ({ waitedMs, maxWaitMs }) => reportWaiting(waitedMs, maxWaitMs),
          start: ({ budget, waitedMs }) => {
            reportAdmission(action, 'admitted', { profileId: budget.profileId, threads: budget.threads, waitedMs });
            grantedBudget = budget;
            carrier = start(budget, task);
            return carrier;
          }
        });
      } catch (error) {
        if (!exceedsMemoryBudget(error, grantedBudget)) throw error;
        limitExceededTasks.add(action);
        if (!retryOriginal) throw explainMemoryLimit(error);
        return { status: 'fallback', reason: 'limit-exceeded', waitedMs: 0 };
      }
    };

    try {
      const outcome = await runWithinBudget();
      if (outcome.status === 'cancelled') throw cancelled();
      if (outcome.status === 'fallback') reportAdmission(action, outcome.reason, { waitedMs: outcome.waitedMs });
      const result = outcome.status === 'completed' ? outcome.value : await runOriginal();
      releaseTask(task, { type: 'result', result });
      return result;
    } catch (error) {
      releaseTask(task, { type: 'error', error });
      throw error;
    }
  }

  // sourceStructures：设置 → 模板文件当前启用的用户结构 { [sourceType]: { headers, versionLabel } }，冻结进导入计划。
  // targetMonth：导入账期；计划附带该账期的拒付明细状态，供预检弹窗提示与「本月无拒付明细」勾选。
  async function inspectSelectedFiles(filePaths, onProgress, sourceStructures = null, targetMonth = null) {
    const plan = await inspectImportPlan(filePaths, onProgress, sourceStructures, targetMonth);
    const month = normalizeYearMonth(targetMonth);
    return month ? { ...plan, disputeStatus: getDisputeStatus(database.db, month) } : plan;
  }

  // 有合格的内存档位时，按可用内存用多个线程同时检查；否则一个线程逐个检查。两种方式得到同一份计划。
  async function inspectImportPlan(filePaths, onProgress, sourceStructures, targetMonth) {
    const paths = resolveInspectionPaths(filePaths);
    // 最高一档的候选包含全部预检档位：都不合格时，不必去数工作表。
    const admission = importAdmissionFor('inspect-plan', vccInspectAction(Infinity));
    if (!admission) {
      return runWorker('inspect-plan', { filePaths, sourceStructures, targetMonth }, onProgress);
    }
    let threadLimit = 1;
    return runAdmittedTask('inspect-plan', {
      admission,
      chooseActionKey: async (signal) => {
        threadLimit = await inspectionThreadLimit(paths, availableParallelism, { signal });
        return vccInspectAction(threadLimit);
      },
      onProgress,
      cancelMessage: '已取消预检',
      retryOriginal: true,
      start: (budget) => {
        const pool = startInspectionPool({
          filePaths: paths,
          threads: Math.min(budget.threads, threadLimit),
          createWorker: workerFactory,
          resourceLimits: budget.resourceLimits,
          payload: { sourceStructures, readerBudgets: budget.readerBudgets, memoryLimits: budget.memoryLimits },
          onProgress,
          onDiagnostic: reportDiagnostic
        });
        return { ...pool, promise: pool.promise.then((files) => assembleImportPlan(files, { sourceStructures, targetMonth })) };
      },
      startOriginal: (task) => startWorker('inspect-plan', { filePaths, sourceStructures, targetMonth }, onProgress, { task })
    });
  }

  // 提交前拦下缺少拒付明细、声明矛盾的导入，不生成批次与存档；导入 worker 内另有同一规则兜底。
  function assertImportDisputeRequirement({ targetMonth, inspectedFiles, noDisputeDeclared }) {
    const month = normalizeYearMonth(targetMonth);
    if (!month) throw new Error(`导入账期格式无效：${targetMonth || ''}`);
    const sourceTypes = new Set(inspectedFiles.flatMap((file) => file.sheets.map((sheet) => sheet.sourceType)));
    const disputeState = getDisputeImportState(database.db, month);
    if (noDisputeDeclared && (disputeState.state !== 'none' || sourceTypes.has(SOURCE_TYPES.DISPUTE))) {
      throw operationError('vcc-no-dispute-declaration-conflict', `${month} 已有 VCC拒付明细，不能同时勾选「本月无拒付明细」，请重新预检`);
    }
    const gap = disputeGapMessage({ targetMonth: month, ...disputeState });
    if (sourceTypes.has(SOURCE_TYPES.CHANNEL) && !sourceTypes.has(SOURCE_TYPES.DISPUTE) && gap && !noDisputeDeclared) {
      throw operationError('vcc-dispute-required', gap);
    }
  }

  async function validateImportPlan(plan, onProgress) {
    return runWorker('revalidate-plan', { plan }, onProgress);
  }

  async function importSelectedFiles(payload, onProgress, batchContext, archiveHandoffFiles) {
    const importBatchId = normalizeImportBatchId(batchContext.taskRunId);
    if (repository.getImportBatch(database.db, importBatchId)) {
      throw operationError(
        'vcc-import-batch-id-conflict',
        `VCC 导入批次号已存在，拒绝把新任务写入既有批次：${importBatchId}`
      );
    }
    const frozenArchiveHandoffFiles = freezeImportArchiveHandoffFiles(
      archiveHandoffFiles,
      importBatchId
    );
    const targetMonth = normalizeYearMonth(payload && payload.targetMonth);
    const importPayload = {
      ...payload,
      provenance: { appVersion, buildSha },
      batchId: importBatchId,
      batchContext,
      archiveHandoffFiles: frozenArchiveHandoffFiles
    };
    const recovery = { recoverImportBatchId: importBatchId, recoverImportTargetMonth: targetMonth };
    const admission = importAdmissionFor('import', VCC_IMPORT_ACTION);
    if (!admission) return runWorker('import', importPayload, onProgress, recovery);
    // 仍是一个线程，写库逻辑不变；取得档位只是先确认有足够的可用内存，并在读取阶段检查用量，开始写正式表后不因内存中止。
    //   等待期间批次还没有建立，取消不会留下导入记录；读取途中超额时不自动重来（批次已建、可能已有原表写入）。
    return runAdmittedTask('import', {
      admission,
      chooseActionKey: () => VCC_IMPORT_ACTION,
      onProgress,
      cancelMessage: 'VCC 财务OP导入已取消，数据未进入有效数据集',
      start: (budget, task) => startWorker('import',
        { ...importPayload, readerBudgets: budget.readerBudgets, memoryLimits: budget.memoryLimits },
        onProgress, { ...recovery, task }),
      startOriginal: (task) => startWorker('import', importPayload, onProgress, { ...recovery, task })
    });
  }

  async function calculate(payload = {}, operationContext) {
    const targetMonth = normalizeYearMonth(payload.targetMonth);
    if (!targetMonth) throw new Error(`计算账期格式无效：${payload.targetMonth || ''}`);
    if (!isValidInputFingerprint(payload.expectedInputFingerprint)) {
      return preflightRequiredResult(targetMonth);
    }
    return runWorker('calculate', {
      targetMonth,
      expectedInputFingerprint: payload.expectedInputFingerprint,
      operationContext
    });
  }

  async function preflightRun(payload = {}) {
    const targetMonth = normalizeYearMonth(payload.targetMonth);
    if (!targetMonth) throw new Error(`计算账期格式无效：${payload.targetMonth || ''}`);
    if (activeTask) {
      return {
        ok: false,
        code: 'active-vcc-task',
        targetMonth,
        message: '已有 VCC 财务OP任务正在运行，请完成后重试。'
      };
    }
    // 预检要对当月全部有效行计数，放到只读 worker，避免卡住主进程。
    const result = await runReadWorker('preflight-calculation', { targetMonth });
    return { targetMonth, ...result.preflight };
  }

  async function cancelActiveTask(onCancellationAccepted = null) {
    const task = activeTask;
    if (!task) return { status: 'idle' };
    if (task.action === 'export-review') return task.cancelReview();
    const worker = task.worker;
    const control = task.control;
    const completion = task.completion;
    if (task.kind === 'direct' || task.protected || (!worker && !control)) {
      const outcome = await completion;
      if (outcome.type === 'result') {
        return { status: 'completed', protected: task.protected || task.kind === 'direct' };
      }
      return {
        status: 'error',
        protected: task.protected || task.kind === 'direct',
        code: outcome.error && outcome.error.code,
        message: outcome.error && outcome.error.message ? outcome.error.message : '任务执行失败'
      };
    }

    task.cancelRequested = true;
    if (typeof onCancellationAccepted === 'function') {
      await onCancellationAccepted();
    }
    try {
      if (control) control.cancel();
      else worker.postMessage({ type: 'cancel' });
    } catch (_error) {
      const outcome = await completion;
      if (task.action !== 'import' && !READ_ONLY_TASKS.has(task.action)) repository.recoverInterruptedImports(database.db);
      if (outcome.type === 'result') return { status: 'completed' };
      if (outcome.error && [IMPORT_CANCELLED_CODE, 'operation-cancelled'].includes(outcome.error.code)) {
        return { status: 'cancelled', forced: false };
      }
      return {
        status: 'error',
        message: outcome.error && outcome.error.message
          ? outcome.error.message
          : '取消导入失败'
      };
    }
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ type: 'timeout' }), cancelTimeoutMs);
    });
    const outcome = await Promise.race([completion, timeout]);
    if (timer) clearTimeout(timer);
    if (outcome.type === 'timeout') {
      if (task.protected === true) {
        const protectedOutcome = await completion;
        if (protectedOutcome.type === 'result') return { status: 'completed', protected: true };
        return {
          status: 'error',
          protected: true,
          code: protectedOutcome.error && protectedOutcome.error.code,
          message: protectedOutcome.error && protectedOutcome.error.message
            ? protectedOutcome.error.message
            : '任务执行失败'
        };
      }
      if (activeTask === task) await (control || worker).terminate();
      if (task.action !== 'import' && !READ_ONLY_TASKS.has(task.action)) repository.recoverInterruptedImports(database.db);
      return { status: 'cancelled', forced: true };
    }
    if (task.action !== 'import' && !READ_ONLY_TASKS.has(task.action)) repository.recoverInterruptedImports(database.db);
    if (outcome.type === 'result') return { status: 'completed' };
    if (outcome.error && [IMPORT_CANCELLED_CODE, 'operation-cancelled'].includes(outcome.error.code)) {
      return { status: 'cancelled', forced: false };
    }
    return {
      status: 'error',
      message: outcome.error && outcome.error.message
        ? outcome.error.message
        : '取消导入失败'
    };
  }

  function archive(payload = {}, onProgress, operationContext) {
    return runResultWriteWorker(
      VCC_MUTATION_OPERATIONS.ARCHIVE_RESULT,
      payload,
      onProgress,
      operationContext
    );
  }

  function listAdjustmentOptions(payload = {}) {
    return listAdjustmentOptionsFromDb(database.db, Number(payload.runId));
  }

  function addRunAdjustment(payload = {}, onProgress, operationContext) {
    return runResultWriteWorker(
      VCC_MUTATION_OPERATIONS.ADD_ADJUSTMENT,
      payload,
      onProgress,
      operationContext
    );
  }

  async function getRunReview(runId) {
    const snapshot = await runReadWorker('get-run-result', { runId: Number(runId) });
    return {
      ...effectiveRunShape(snapshot.effective),
      previewTokens: snapshot.previewTokens,
      taskGeneration: snapshot.taskGeneration
    };
  }

  // 录入前要重新核对全月原表（千万行），在 worker 里执行，不占用主进程。
  function initializeOpening(payload, operationContext) {
    return runWorker('initialize-opening', {
      targetMonth: payload && payload.targetMonth,
      entries: payload && payload.entries,
      note: payload && payload.note,
      operationContext
    });
  }

  async function listImportMonths() {
    if (activeMonthsCache && activeMonthsCache.taskGeneration === taskGeneration) {
      return [...activeMonthsCache.months];
    }
    const result = await runReadWorker('list-active-months');
    activeMonthsCache = Object.freeze({
      taskGeneration: result.taskGeneration,
      months: Object.freeze([...result.months])
    });
    return [...activeMonthsCache.months];
  }

  // 存档状态自 v3.1.11 起不在列表展示，列表不再触发存档关联同步；
  // 同步只在导入、删除、存档重试与导出预览时进行。
  async function listImportRecords(yearMonth) {
    const result = await runReadWorker('list-import-records', { yearMonth });
    return result.records.map((record) => detailRecordShape(record, null));
  }

  function previewDatasetDeletion(payload = {}) {
    return previewDataTargetDeletion({
      targetMonth: payload.targetMonth,
      targetType: payload.sourceType
    });
  }

  function deleteDatasetData(payload = {}, onProgress, operationContext) {
    return deleteDataTargetData({
      targetMonth: payload.targetMonth,
      targetType: payload.sourceType,
      expectedPreviewToken: payload.expectedPreviewToken,
      taskGeneration: payload.taskGeneration,
      reason: payload.reason
    }, onProgress, operationContext);
  }

  // 全量归档月份枚举要加载每个归档月的结果证据；按任务计数缓存，写任务结束后失效。
  async function listArchivedResultMonths(options = {}) {
    const cacheable = !options || Object.keys(options).length === 0;
    if (cacheable && archivedMonthsCache && archivedMonthsCache.taskGeneration === taskGeneration) {
      return [...archivedMonthsCache.months];
    }
    const generationAtStart = taskGeneration;
    const result = await runReadWorker('list-archive-months', options);
    for (const diagnostic of result.diagnostics || []) {
      if (archiveConsistencyLogger) {
        try { archiveConsistencyLogger(diagnostic); } catch (_error) { /* 诊断日志不可阻断归档枚举 */ }
      }
    }
    if (cacheable && generationAtStart === taskGeneration) {
      archivedMonthsCache = Object.freeze({
        taskGeneration: generationAtStart,
        months: Object.freeze(result.months.map((month) => Object.freeze(month)))
      });
      return [...archivedMonthsCache.months];
    }
    return result.months;
  }

  async function getArchivedRunByMonth(targetMonth, completingTask = null) {
    const result = await runReadWorker('list-archive-months', { targetMonth }, completingTask);
    const target = result.months[0] || null;
    if (target) return target;
    const diagnostic = result.diagnostics[0] || null;
    if (diagnostic && diagnostic.hasArchivedEvidence) {
      throw operationError(
        'archive-state-inconsistent',
        `${targetMonth} 的归档结果、主体余额或数据集状态不一致，禁止导出。`,
        {
          targetMonth,
          consistencyReasons: diagnostic.consistencyReasons,
          context: { targetMonth, consistencyReasons: diagnostic.consistencyReasons }
        }
      );
    }
    throw operationError(
      'no-archived-results',
      `${targetMonth} 暂无已归档财务OP校验结果。`,
      { targetMonth, context: { targetMonth } }
    );
  }

  function previewUnarchive(payload = {}) {
    return runReadWorker('preview-unarchive', { targetMonth: payload.targetMonth });
  }

  function unarchiveMonth(payload = {}, onProgress, operationContext) {
    const expectedPreviewToken = Object.prototype.hasOwnProperty.call(payload, 'expectedPreviewToken')
      ? payload.expectedPreviewToken
      : payload.previewToken;
    return runResultWriteWorker(VCC_MUTATION_OPERATIONS.UNARCHIVE_MONTH, {
      targetMonth: payload.targetMonth,
      expectedPreviewToken,
      taskGeneration: payload.taskGeneration,
      confirmCascade: payload.confirmCascade === true
    }, onProgress, operationContext);
  }

  async function listDeleteTargets(payload = {}) {
    const result = await runReadWorker('list-delete-targets', {
      targetMonth: payload.targetMonth
    });
    return result.targets;
  }

  function previewDataTargetDeletion(payload = {}) {
    return runReadWorker('preview-delete-target', payload);
  }

  function deleteDataTargetData(payload = {}, onProgress, operationContext) {
    const expectedPreviewToken = Object.prototype.hasOwnProperty.call(payload, 'expectedPreviewToken')
      ? payload.expectedPreviewToken
      : payload.previewToken;
    return runResultWriteWorker(VCC_MUTATION_OPERATIONS.DELETE_DATA_TARGET, {
      targetMonth: payload.targetMonth,
      targetType: payload.targetType || payload.sourceType,
      expectedPreviewToken,
      taskGeneration: payload.taskGeneration,
      reason: payload.reason
    }, onProgress, operationContext);
  }

  async function previewDatasetExport(payload = {}) {
    syncImportArchiveLineage();
    const result = await runReadWorker('inspect-dataset-export', {
      targetMonth: payload.targetMonth,
      sourceType: payload.sourceType,
      targetKind: payload.targetKind
    });
    return { ...result.inspection, taskGeneration: result.taskGeneration };
  }

  async function resolveDatasetArchiveSources(payload = {}) {
    const monthTable = {
      [SOURCE_TYPES.SYSTEM_OP]: 'vcc_fin_op_system_snapshots',
      [SOURCE_TYPES.DISPUTE]: 'vcc_fin_op_dispute_rows'
    }[payload.sourceType];
    const tableName = monthTable || 'vcc_fin_op_effective_rows';
    const columns = database.db.prepare(`PRAGMA table_info(${tableName})`).all();
    if (!columns.some((column) => column.name === 'import_source_id')) return [];
    const archiveService = typeof archiveServiceProvider === 'function'
      ? archiveServiceProvider()
      : null;
    const rows = monthTable
      ? database.db.prepare(`
          SELECT DISTINCT snapshot.import_source_id AS referenced_source_id,
                 s.id, s.archive_artifact_id, s.archive_state, s.bound_at,
                 s.source_file_name, s.source_sha256, s.source_size_bytes
          FROM ${monthTable} AS snapshot
          LEFT JOIN vcc_fin_op_import_sources AS s ON s.id = snapshot.import_source_id
          WHERE snapshot.target_month = ? AND snapshot.import_source_id IS NOT NULL
          ORDER BY snapshot.import_source_id
        `).all(payload.targetMonth)
      : database.db.prepare(`
          SELECT DISTINCT e.import_source_id AS referenced_source_id,
                 s.id, s.archive_artifact_id, s.archive_state, s.bound_at,
                 s.source_file_name, s.source_sha256, s.source_size_bytes
          FROM vcc_fin_op_effective_rows AS e
          LEFT JOIN vcc_fin_op_import_sources AS s ON s.id = e.import_source_id
          WHERE e.target_month = ? AND e.source_type = ?
            AND e.import_source_id IS NOT NULL
          ORDER BY e.import_source_id
        `).all(payload.targetMonth, payload.sourceType);
    if (rows.length === 0) return [];
    const resolved = [];
    for (const source of rows) {
      const sourceId = Number(source.id);
      if (!Number.isSafeInteger(sourceId) || sourceId < 1) {
        const error = new Error(`当前有效数据引用的导入来源 ${source.referenced_source_id} 不存在`);
        error.code = 'archive-lineage-invalid';
        throw error;
      }
      const artifactId = Number(source.archive_artifact_id);
      const hasArtifact = Number.isSafeInteger(artifactId) && artifactId > 0;
      const wasBound = hasArtifact || Boolean(source.bound_at) || source.archive_state === 'ready';
      if (!hasArtifact) {
        if (wasBound) {
          const error = new Error(`导入来源 ${sourceId} 的 artifact 绑定已损坏或丢失`);
          error.code = 'archive-integrity-failure';
          throw error;
        }
        continue;
      }
      if (source.archive_state !== 'ready') {
        const error = new Error(`导入来源 ${sourceId} 的 bound artifact 状态异常`);
        error.code = 'archive-integrity-failure';
        throw error;
      }
      if (!archiveService || typeof archiveService.resolveVerifiedArtifact !== 'function') {
        const error = new Error('存档中心暂不可用，无法核验并重建校验原表');
        error.code = 'archive-storage-unavailable';
        throw error;
      }
      const archiveRepository = archiveRepositoryProvider?.() || archiveService.repository;
      if (archiveRepository) {
        const stored = archiveRepository.getArtifact(artifactId);
        if (stored?.metadata?.vccImportHandoffVersion === 2) {
          const binding = database.db.prepare(`SELECT s.*,r.batch_id,r.source_type FROM vcc_fin_op_import_sources s
            JOIN vcc_fin_op_import_records r ON r.id=s.import_record_id WHERE s.id=?`).get(sourceId);
          require('../backend/vcc-financial-op/import-handoff').assertArtifactMember(stored, binding, archiveRepository.getBatch(stored.batchId));
        } else if (stored?.metadata?.vccImportHandoffVersion != null && stored.metadata.vccImportHandoffVersion !== 1) {
          throw reviewError('archive-lineage-invalid', '原表交接成员版本不受支持');
        }
      }
      const artifact = await archiveService.resolveVerifiedArtifact(artifactId);
      if (!artifact || artifact.ok !== true
          || String(artifact.sha256 || '').toLowerCase() !== String(source.source_sha256).toLowerCase()
          || Number(artifact.sizeBytes) !== Number(source.source_size_bytes)) {
        const error = new Error(
          artifact && artifact.message
            ? artifact.message
            : `导入来源 ${source.id} 的存档文件完整性校验失败`
        );
        error.code = artifact && artifact.code || 'archive-integrity-failure';
        throw error;
      }
      resolved.push({
        sourceId,
        filePath: artifact.filePath,
        fileName: source.source_file_name,
        sha256: source.source_sha256,
        sizeBytes: Number(source.source_size_bytes)
      });
    }
    return resolved;
  }

  async function exportDatasetData(payload = {}, onProgress, batchContext) {
    const archiveSources = await resolveDatasetArchiveSources(payload);
    return runWorker('export-dataset', {
      targetMonth: payload.targetMonth,
      sourceType: payload.sourceType,
      targetKind: payload.targetKind,
      outputPath: payload.generationOutputPath || payload.outputPath,
      archiveSources,
      expectedInspection: payload.expectedInspection,
      batchContext
    }, onProgress, {
      expectedTaskGeneration: payload.taskGeneration
    }).then(async (result) => {
      if (!payload.generationOutputPath || typeof publishOutputFilesFn !== 'function') return result;
      await publishOutputFilesFn({
        batchContext,
        generationFilePaths: [result.filePath],
        targetFilePaths: [payload.outputPath],
        targetSnapshots: payload.targetSnapshots,
        settleManifestArtifacts: (publication, artifactEvidence) => (
          typeof payload.onDurableHandoff === 'function'
            ? payload.onDurableHandoff(publication, result, artifactEvidence)
            : undefined
        )
      });
      return { ...result, filePath: path.resolve(payload.outputPath) };
    });
  }

  function dataManagerOverview(yearMonth) {
    const datasets = database.db.prepare(`
      SELECT * FROM vcc_fin_op_datasets WHERE target_month = ? ORDER BY dataset_type
    `).all(yearMonth);
    // 拒付明细没有 datasets 登记（归档合同固定五类）：有行即列出，状态随该月归档结果。
    const dispute = database.db.prepare(`
      SELECT COUNT(*) AS row_count, MAX(first_imported_at) AS generated_at
      FROM vcc_fin_op_dispute_rows WHERE target_month = ?
    `).get(yearMonth);
    if (Number(dispute.row_count) > 0) {
      const archived = database.db.prepare(`
        SELECT 1 FROM vcc_fin_op_runs WHERE target_month = ? AND status = 'archived' LIMIT 1
      `).get(yearMonth);
      datasets.push({
        dataset_type: SOURCE_TYPES.DISPUTE,
        data_status: archived ? 'archived' : 'unprocessed',
        generated_at: dispute.generated_at
      });
    }
    const raw = datasets.map((row) => ({
      tableName: SOURCE_LABELS[row.dataset_type] || row.dataset_type,
      sourceType: row.dataset_type,
      dataStatus: row.data_status,
      dataStatusText: DATA_STATUS_TEXT[row.data_status] || row.data_status,
      generatedAt: row.generated_at
    }));
    const checks = datasets
      .filter((row) => row.dataset_type !== SOURCE_TYPES.SYSTEM_OP)
      .map((row) => ({
        tableName: CHECK_EXPORT_DEFINITIONS[row.dataset_type]?.label
          || `${SOURCE_LABELS[row.dataset_type]}_校验表`,
        sourceType: row.dataset_type,
        dataStatus: row.data_status,
        dataStatusText: DATA_STATUS_TEXT[row.data_status] || row.data_status,
        generatedAt: row.generated_at
      }));
    if (datasets.some((row) => row.dataset_type === SOURCE_TYPES.SYSTEM_OP)) {
      const system = datasets.find((row) => row.dataset_type === SOURCE_TYPES.SYSTEM_OP);
      checks.push({
        tableName: SOURCE_LABELS[SOURCE_TYPES.SYSTEM_OP],
        sourceType: SOURCE_TYPES.SYSTEM_OP,
        dataStatus: system.data_status,
        dataStatusText: DATA_STATUS_TEXT[system.data_status] || system.data_status,
        generatedAt: system.generated_at
      });
    }
    const runs = database.db.prepare(`
      SELECT id, target_month, status, result_revision, input_fingerprint,
             created_at, updated_at, archived_at
      FROM vcc_fin_op_runs WHERE target_month = ? ORDER BY id DESC
    `).all(yearMonth).map((row) => ({
      runId: row.id,
      tableName: '财务OP校验结果表',
      dataStatus: row.status === 'archived' ? 'archived' : 'unprocessed',
      dataStatusText: RESULT_STATUS_TEXT[row.status] || row.status,
      resultRevision: Number(row.result_revision) || 0,
      inputFingerprint: row.input_fingerprint || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at
    }));
    return { targetMonth: yearMonth, results: runs, checks, raw };
  }

  async function latestArchivedRun() {
    const latest = (await listArchivedResultMonths())[0] || null;
    return latest ? getRunReview(latest.runId) : null;
  }

  function cleanupResultGeneration(result) {
    if (result.ownedGenerationDirectory) {
      fs.rmSync(result.ownedGenerationDirectory, { recursive: true, force: true });
    } else {
      for (const filePath of result.generationFilePaths || []) fs.rmSync(filePath, { force: true });
    }
  }

  async function exportRun(payload, batchContext) {
    const {
      targetMonth,
      expectedRunId,
      expectedSubjects,
      expectedResultRevision,
      expectedArchivedAt,
      outputPaths,
      publicationStagingDirectory,
      targetSnapshots
    } = payload || {};
    return runDirectTask('export-result', async (task) => {
      // 对话框确认与真正写文件之间可能发生解归档，因此必须在拿到全局租约后重查。
      const target = await getArchivedRunByMonth(targetMonth, task);
      if (Number(target.runId) !== Number(expectedRunId)
          || JSON.stringify(target.subjects) !== JSON.stringify(expectedSubjects)
          || (expectedResultRevision !== undefined && target.resultRevision !== expectedResultRevision)
          || (expectedArchivedAt !== undefined && target.archivedAt !== expectedArchivedAt)) {
        throw operationError('state-changed', '归档结果在导出确认后已变化，请重新选择');
      }
      if (!Array.isArray(outputPaths) || outputPaths.length !== 1) {
        throw operationError('invalid-result-output', '结果表必须输出为一个整月工作簿');
      }
      if (publicationStagingDirectory && typeof publishOutputFilesFn !== 'function') {
        throw operationError('result-publication-unavailable', '结果文件发布服务尚未就绪');
      }
      const expectedSnapshot = archivedResultSnapshot(database.db, target);
      // 设置 → 模板文件：Pending 计算表在 Main 按当前版本读出字节并核对 SHA-256，交给 Worker 使用；
      // Worker 不再自行读取，切换或删除版本不影响进行中的导出。结果模板仍受哈希锁定，走 assetsDir。
      const pendingTemplate = pendingTemplateSource
        ? await pendingTemplateSource.acquire({ label: 'VCC 结果导出', withBytes: true })
        : null;
      let result;
      try {
        result = await writeResultWorkbookFn({
          dbPath: database.dbPath,
          expectedSnapshot,
          acquireLease: acquireResultExportLeaseFn,
          operationKey: batchContext?.operationKey,
          runId: target.runId,
          outputPaths,
          assetsDir,
          ...(pendingTemplate
            ? { pendingTemplate: { versionId: pendingTemplate.versionId, sha256: pendingTemplate.sha256, bytes: pendingTemplate.bytes } }
            : {}),
          publicationStagingDirectory
        });
      } finally {
        if (pendingTemplate) pendingTemplate.release();
      }
      if (!result.generationFilePaths || typeof publishOutputFilesFn !== 'function') return result;
      try {
        const latest = await getArchivedRunByMonth(targetMonth, task);
        assertSameArchivedResult(archivedResultSnapshot(database.db, latest), expectedSnapshot);
      } catch (error) {
        // 仍未调用 publisher，生成文件只属于本次 Writer，可安全清理。
        try { cleanupResultGeneration(result); } catch (_cleanupError) { /* 不覆盖资格检查错误 */ }
        throw error;
      }
      let publication;
      try {
        publication = await publishOutputFilesFn({
          batchContext,
          generationFilePaths: result.generationFilePaths,
          targetFilePaths: result.filePaths,
          targetSnapshots,
          ...(result.validation ? { expectedArtifacts: [{ byteSize: result.validation.byteSize, sha256: result.validation.sha256 }] } : {}),
          settleManifestArtifacts: (publication, artifactEvidence) => (
            typeof payload.onDurableHandoff === 'function'
              ? payload.onDurableHandoff(publication, result, artifactEvidence)
              : undefined
          )
        });
      } catch (error) {
        if (!error.preserveTemporaryFiles || (error.publicationNotStarted === true
            && error.publicationOutcomeUncertain !== true)) {
          // preflight 仅保护旧凭据；本次随机 generation 尚未交给 publisher。
          try { cleanupResultGeneration(result); } catch (_cleanupError) {
            error.detailLines = [...(error.detailLines || []), '本次导出临时资源清理未完成'];
          }
        }
        throw error;
      }
      const warnings = [...(result.warnings || []), ...(Array.isArray(publication?.warnings) ? publication.warnings : [])];
      try { cleanupResultGeneration(result); } catch (_cleanupError) {
        warnings.push('结果文件已保存；本次导出临时资源清理未完成，可稍后重试。');
      }
      const { generationFilePaths: _generationFilePaths, ownedGenerationDirectory: _ownedDirectory, ...publishedResult } = result;
      return { ...publishedResult,
        ...(publication?.pendingArchiveHandoff === true ? { pendingArchiveHandoff: true } : {}),
        ...(warnings.length ? { warnings } : {}) };
    });
  }

  async function exportImportAudit(payload, batchContext) {
    return runDirectTask('export-import-audit', async () => {
      const generationOutputPath = payload.generationOutputPath || payload.outputPath;
      const result = await writeImportAuditWorkbookFn({
        db: database.db,
        recordId: Number(payload.recordId),
        tab: payload.tab,
        outputPath: generationOutputPath,
        key: payload.key,
        fileName: payload.fileName
      });
      if (!payload.generationOutputPath || typeof publishOutputFilesFn !== 'function') return result;
      await publishOutputFilesFn({
        batchContext,
        generationFilePaths: [result.filePath],
        targetFilePaths: [payload.outputPath],
        targetSnapshots: payload.targetSnapshots,
        settleManifestArtifacts: (publication, artifactEvidence) => (
          typeof payload.onDurableHandoff === 'function'
            ? payload.onDurableHandoff(publication, result, artifactEvidence)
            : undefined
        )
      });
      return { ...result, filePath: path.resolve(payload.outputPath) };
    });
  }

  function runManagedReadOnlyExport(action, callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('VCC managed read-only export callback 缺失');
    }
    return runDirectTask(action, callback);
  }

  async function exportReviewTable(request, { chooseTarget, tempRoot, protectedRoots = [], onProgress } = {}) {
    request = validateReviewRequest(request);
    if (closing) throw reviewError('service-closing', '服务正在关闭');
    if (activeTask) throw reviewError('active-vcc-task', '已有 VCC 任务正在运行，请稍后重试');
    const generation = taskGeneration;
    const run = assertReviewCurrent(database.db, request);
    if (typeof chooseTarget !== 'function') throw new TypeError('待确认表缺少原生另存为入口');
    // No task lease or DB transaction is retained across the native dialog.
    const choice = await chooseTarget({ targetMonth: run.target_month });
    if (!choice || choice.canceled || !choice.filePath) return { status: 'cancelled' };
    const task = acquireTask('export-review', { kind: 'review', expectedTaskGeneration: generation });
    let directory, stagedPath, result, failure, forced = false;
    const check = () => {
      if (task.cancelRequested) throw reviewError('vcc-review-cancelled', '待确认表导出已取消');
      if (activeTask !== task || taskGeneration !== task.baseGeneration) throw reviewError('state-changed', '导出任务已失效');
    };
    const progress = (data) => {
      task.phase = data.phase;
      // A detached window must not interrupt cleanup or change publication outcome.
      try { onProgress?.({ ...data, action: 'export-review', cancellable: !task.protected }); } catch (_error) { /* UI detached */ }
    };
    task.cancelReview = async () => {
      let timer;
      if (!task.protected) {
        task.cancelRequested = true;
        try { task.worker?.postMessage({ type: 'cancel' }); } catch (_error) { /* worker exit settles */ }
        timer = setTimeout(() => {
          if (!task.protected && task.worker) { forced = true; task.worker.terminate().catch(() => {}); }
        }, cancelTimeoutMs);
      }
      try {
        const outcome = await task.completion;
        return outcome.type === 'result' && outcome.result?.status !== 'cancelled'
          ? { status: 'completed', protected: task.protected }
          : outcome.error && outcome.error.code !== 'vcc-review-cancelled'
            ? { status: 'error', code: outcome.error.code, message: outcome.error.message }
            : { status: 'cancelled', forced };
      } finally { if (timer) clearTimeout(timer); }
    };
    const runReviewWorker = (action, payload) => new Promise((resolve, reject) => {
      check();
      const worker = reviewWorkerFactory(REVIEW_WORKER_PATH, { workerData: { action, payload } });
      task.worker = worker;
      let reply, workerError;
      worker.on('message', (message) => {
        if (message?.type === 'progress') progress(message.progress);
        else if (message?.type === 'error') workerError ||= deserializeError(message.error);
        else if (message?.type === 'result') {
          if (reply) workerError ||= reviewError('vcc-review-worker-protocol', 'Worker 重复返回结果');
          reply = message.result;
        }
      });
      worker.once('error', (error) => { workerError ||= error; });
      // Wait for exit, not just the result message: file handles must be closed
      // before Main publishes or deletes task-owned temporary files.
      worker.once('exit', (code) => {
        if (task.worker === worker) task.worker = null;
        if (task.cancelRequested) reject(reviewError('vcc-review-cancelled', '待确认表导出已取消'));
        else if (workerError) reject(workerError);
        else if (code !== 0 || !reply) reject(reviewError('vcc-review-worker-failed', `导出 Worker 异常退出：${code}`));
        else resolve(reply);
      });
    });
    try {
      check(); assertReviewCurrent(database.db, request);
      const archiveRoot = archiveServiceProvider?.()?.rootDir;
      const guards = { protectedRoots: [...protectedRoots, archiveRoot, assetsDir, tempRoot].filter(Boolean) };
      const snapshot = await captureTarget(choice.filePath, guards, check);
      check();
      if (!tempRoot || !path.isAbsolute(tempRoot)) throw reviewError('vcc-review-temp-invalid', '导出临时目录未配置');
      fs.mkdirSync(tempRoot, { recursive: true });
      directory = fs.mkdtempSync(path.join(tempRoot, 'review-'));
      const manifestPath = path.join(directory, 'manifest.json');
      const base = { dbPath: database.dbPath, manifestPath, request, assetsDir, appVersion };
      progress({ phase: 'preparing-result' });
      const plan = await runReviewWorker('prepare', base);
      check();
      assertTargetAllowed(snapshot.target, { ...guards, knownInputPaths: plan.knownInputPaths });
      if (snapshot.sha256 && plan.knownInputHashes.includes(snapshot.sha256)) {
        throw reviewError('vcc-review-target-protected', '不能覆盖当前结果使用的原始输入文件');
      }
      stagedPath = path.join(snapshot.parentPath, `.vcc-review-${randomUUID()}.xlsx`);
      progress({ phase: 'writing' });
      const written = await runReviewWorker('write', { ...base, filePath: stagedPath });
      check();
      task.protected = true; progress({ phase: 'publishing' });
      const published = publishReviewFile({ stagedPath, evidence: written.evidence, snapshot,
        assertFresh: () => { check(); assertReviewCurrent(database.db, request); } });
      result = { status: 'success', ...published, resultRevision: written.resultRevision,
        subjectCount: written.subjectCount, sheetCount: written.sheetCount,
        differenceDetailsIncluded: written.differenceDetailsIncluded === true,
        detailSheetCount: written.detailSheetCount || 0, detailRowCount: written.detailRowCount || 0 };
    } catch (error) {
      failure = error;
      if (error.code === 'vcc-review-cancelled') result = { status: 'cancelled' };
    } finally {
      const cleanupFailures = [];
      if (!failure?.preserveTemporaryFiles && stagedPath) {
        try { fs.unlinkSync(stagedPath); } catch (error) {
          if (error.code !== 'ENOENT') cleanupFailures.push({ error, filePath: stagedPath });
        }
      }
      if (directory) {
        try { fs.rmSync(directory, { recursive: true, force: true }); } catch (error) {
          cleanupFailures.push({ error, filePath: directory });
        }
      }
      if (cleanupFailures.length) {
        const details = cleanupFailures.map(({ error, filePath }) => `清理失败：${filePath}（${error.code || 'I/O'}：${error.message}）`);
        if (!failure || failure.code === 'vcc-review-cancelled') {
          const cause = failure || cleanupFailures[0].error;
          failure = reviewError('vcc-review-cleanup-failed', result?.status === 'success'
            ? '文件已保存，但导出临时资源清理失败' : '导出临时资源清理失败', details);
          failure.cause = cause;
          if (result?.filePath) failure.detailLines.push(`已保存文件：${result.filePath}`);
        } else failure.detailLines = [...(failure.detailLines || []), ...details];
        failure.recoveryPaths = [...new Set([...(failure.recoveryPaths || []), ...cleanupFailures.map(({ filePath }) => filePath)])];
      }
      releaseTask(task, failure ? { type: 'error', error: failure } : { type: 'result', result });
    }
    if (failure && failure.code !== 'vcc-review-cancelled') throw failure;
    return result;
  }

  return {
    inspectSelectedFiles,
    assertImportDisputeRequirement,
    validateImportPlan,
    importSelectedFiles,
    calculate,
    preflightRun,
    cancelActiveTask,
    archive,
    listAdjustmentOptions,
    addRunAdjustment,
    initializeOpening,
    listImportMonths,
    listImportRecords,
    listArchivedResultMonths,
    getArchivedRunByMonth,
    previewUnarchive,
    unarchiveMonth,
    previewDatasetDeletion,
    deleteDatasetData,
    listDeleteTargets,
    previewDataTargetDeletion,
    deleteDataTarget: deleteDataTargetData,
    previewDatasetExport,
    exportDatasetData,
    resolveDatasetArchiveSources,
    dataManagerOverview,
    latestArchivedRun,
    exportRun,
    exportReviewTable,
    exportImportAudit,
    runManagedReadOnlyExport,
    syncImportArchiveLineage,
    getRunResult: getRunReview,
    async terminate() {
      closing = true;
      await Promise.all([...activeReadWorkers].map((worker) => worker.terminate()));
      await cancelActiveTask();
    },
    _taskStateForTests: () => ({
      taskGeneration,
      closing,
      active: Boolean(activeTask),
      action: activeTask ? activeTask.action : null,
      phase: activeTask ? activeTask.phase : null,
      protected: activeTask ? activeTask.protected : false
    }),
    _claimForTests: () => activeTask ? activeTask.claim : null,
    _runResultWriteWorkerForTests: runResultWriteWorker
  };
}

module.exports = {
  IMPORT_STATUS_TEXT,
  DATA_STATUS_TEXT,
  RESULT_STATUS_TEXT,
  createVccFinancialOpService
};
