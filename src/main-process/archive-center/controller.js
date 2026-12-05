'use strict';

const crypto = require('node:crypto');
const { assertTerminalRouteRegistry, createTerminalRouteRegistry } = require('./terminal-route-registry');
const EMPTY_TERMINAL_ROUTE_REGISTRY = createTerminalRouteRegistry([]);
const path = require('node:path');
const { stableSerialize } = require('../../backend/database/archive-terminal-completion');
const {
  isRetiredModuleId,
  isBackendResetModuleId,
  isArchiveHiddenModuleId
} = require('../../backend/database/retired-modules');
const { isPublicationOnlyFileTask } = require('../toolbox-archive-recovery');
const {
  outboxBatchId,
  parseOutboxBatchId
} = require('./outbox-store');
const {
  freezePersistedTaskOwner
} = require('./worker-operation-context');
const {
  publicArtifact,
  publicBatch
} = require('./archive-service');

const {
  ALLOWED_RETENTION_DAYS,
  ARCHIVE_RETENTION_SETTING_KEY,
  DEFAULT_RETENTION_DAYS,
  parseRetentionDays,
  readRetentionDaysByModule,
  resolveRetentionDays,
  setModuleRetentionDays
} = require('./retention-policy');
const { listVisibleArchiveScopes } = require('./module-scope-registry');
const { runStartupPhase, startStartupPhase } = require('../../backend/startup-phase');

const STARTUP_DEFERRED_MAINTENANCE = Object.freeze({
  version: 1,
  trigger: 'archive-center-first-entry',
  tasks: Object.freeze([
    'cleanup-journal',
    'blob-metadata',
    'artifact-metadata',
    'retention',
    'owned-orphans',
    'layout-materialization',
    'historical-health-scan',
    'noncritical-ownership-scan'
  ])
});
const ARCHIVE_TEMPLATE_EXCLUSIONS_SETTING_KEY = 'archive_center_excluded_template_ids';
const SHA256_RE = /^[a-f0-9]{64}$/i;
const TERMINAL_TASK_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);

function artifactSupportsReplacementRetry(artifact) {
  const metadata = artifact && artifact.metadata;
  const expectedSizeBytes = Number(metadata && metadata.expectedSizeBytes);
  return Boolean(
    metadata
    && SHA256_RE.test(String(metadata.expectedSha256 || '').trim())
    && Number.isSafeInteger(expectedSizeBytes)
    && expectedSizeBytes >= 0
  );
}

function publicFailure(result, fallbackMessage) {
  return {
    status: 'failed',
    code: result && result.code ? result.code : 'ARCHIVE_CENTER_FAILED',
    message: result && result.message ? result.message : fallbackMessage
  };
}

function publicRetryFailure(result, failure, fallbackMessage) {
  const response = publicFailure(failure || result, fallbackMessage);
  const counts = {};
  for (const key of ['attempted', 'succeeded', 'failed']) {
    const value = Number(result && result[key]);
    if (Number.isSafeInteger(value) && value >= 0) counts[key] = value;
  }
  if (counts.succeeded > 0 && counts.failed > 0) {
    response.message += `；本次已成功 ${counts.succeeded} 个，仍失败 ${counts.failed} 个`;
  }
  return { ...response, ...counts };
}

function operationFailureMessage(failures) {
  const count = Array.isArray(failures) ? failures.length : 0;
  return count > 0
    ? `${count} 个文件存档失败，可在存档中心重试`
    : '存档文件失败，可在存档中心重试';
}

function filesHaveDurableArtifacts(files, created) {
  const specs = Array.isArray(files) ? files : [];
  if (specs.length === 0) return true;
  const results = created && Array.isArray(created.results) ? created.results : [];
  return results.length === specs.length && results.every((result) => {
    const artifactId = Number(result && result.artifact && result.artifact.id);
    return Number.isSafeInteger(artifactId) && artifactId > 0;
  });
}

function outboxFilesHaveDurableArtifacts(record, created) {
  const files = record && record.payload && Array.isArray(record.payload.files)
    ? record.payload.files
    : [];
  if (files.length === 0) return true;
  return filesHaveDurableArtifacts(files, created);
}

function normalizeTerminalOutcome(value, terminalRouteRegistry) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('任务终态意图格式非法');
  }
  const taskStatus = String(value.taskStatus || '').trim().toLowerCase();
  if (!TERMINAL_TASK_STATUSES.has(taskStatus)) {
    throw new TypeError(`任务终态意图不支持状态：${taskStatus || '<empty>'}`);
  }
  const metadata = value.metadata === undefined ? {} : value.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new TypeError('任务终态意图 metadata 必须是对象');
  }
  const afterTerminal = terminalRouteRegistry.normalize(value.afterTerminal);
  return {
    taskStatus,
    code: String(value.code || ''),
    message: String(value.message || ''),
    metadata: { ...metadata },
    ...(afterTerminal ? { afterTerminal } : {})
  };
}

// v3.2.20（spec D6）：已下线模块 publication-only 导出的恢复追加意图——启动恢复为旧版遗留的 committed 发布
//   （无 _fileManifest 的旧格式批次）写入，随即重放并校验接管。它是同一恢复流程的一步，不是旧版现场：
//   与 manifest 批次直接收口、旧版重启时的处理一致，照常重放；跳过会使接管校验失败并阻止启动。
function isRetiredPublicationAppendIntent(payload, persistedOwner) {
  const terminalMetadata = payload && payload.terminalOutcome && payload.terminalOutcome.metadata;
  return !persistedOwner
    && Boolean(payload.targetBatchId)
    && isPublicationOnlyFileTask({ taskKey: payload.sourceOperation, moduleId: payload.moduleId })
    && Boolean(terminalMetadata && terminalMetadata.recoveredToolboxPublication === true);
}

// v3.2.20：outbox 通知所属模块（operation / file-batch owner，或无 owner 的旧格式 payload.moduleId）已下线。
function isRetiredOutboxRecord(payload, persistedOwner) {
  if (persistedOwner && persistedOwner.kind === 'operation') return isRetiredModuleId(persistedOwner.operationContext.moduleId);
  if (persistedOwner && persistedOwner.kind === 'file-batch') return isRetiredModuleId(persistedOwner.batchContext.moduleId);
  return !persistedOwner && isRetiredModuleId(payload && payload.moduleId)
    && !isRetiredPublicationAppendIntent(payload, persistedOwner);
}

// v3.2.26：outbox 通知所属模块的后端已清空（平盘）。判定口径与上面的已下线判断相同，但处理相反：
//   这些通知不留给旧版，按通用路径重放；重放后仍未消费的丢弃（spec D6）。
function isBackendResetOutboxRecord(payload, persistedOwner) {
  if (persistedOwner && persistedOwner.kind === 'operation') return isBackendResetModuleId(persistedOwner.operationContext.moduleId);
  if (persistedOwner && persistedOwner.kind === 'file-batch') return isBackendResetModuleId(persistedOwner.batchContext.moduleId);
  return !persistedOwner && isBackendResetModuleId(payload && payload.moduleId);
}

// owner 无法解析时的独立归属判断：通知顶层与 owner 里声明的 moduleId 至少有一处，且全部是后端已清空的模块。
//   一处都没有声明（归属不明）或声明互相冲突的不算，仍交给通用路径按原有方式处理。
function isBackendResetOutboxRecordWithInvalidOwner(payload) {
  const declared = [];
  const collect = (value) => {
    if (value != null && String(value).trim()) declared.push(String(value).trim());
  };
  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  collect(payload && payload.moduleId);
  const owner = payload && payload.owner;
  if (isObject(owner)) {
    collect(owner.moduleId); // 无 version 的旧格式 owner：批次上下文字段直接在 owner 上
    for (const key of ['operationContext', 'batchContext']) {
      if (isObject(owner[key])) collect(owner[key].moduleId);
    }
  }
  return declared.length > 0 && declared.every((moduleId) => isBackendResetModuleId(moduleId));
}

// 重放平盘遗留通知时的失败是否属于“存储暂不可用”（SQLite 或文件系统本身暂时出问题）。入参可以是抛出的错误，
//   也可以是存档服务返回的失败结果（其 code 是原错误码加 ARCHIVE_ 前缀）。存储暂不可用时保持原有处理：
//   抛出的照旧抛出，返回失败的通知留盘并计入待重试数量，下次启动再试；其余视为通知本身无法处理
//   ——每次重放都会同样失败，丢弃。
//   - SQLite：约束、类型、长度与参数范围错误（主错误码 18 / 19 / 20 / 25）由写入的数据决定，不算；其余都算。
//   - 文件系统：只认占用、权限、句柄 / 空间 / 内存不足、IO 这类与路径内容无关的错误码；ENOENT、ENOTDIR 等
//     由通知登记的路径决定（平盘暂存目录会被启动清理删除），重试不会变，不算。
//   - 存档位置正在变更（ARCHIVE_STORAGE_MAINTENANCE）：算。
const SQLITE_DATA_ERROR_CODES = Object.freeze([18, 19, 20, 25]);
const TRANSIENT_STORAGE_ERROR_CODES = Object.freeze([
  'EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'EIO', 'ENOSPC', 'EDQUOT', 'EAGAIN', 'ETIMEDOUT', 'EROFS', 'ENOMEM',
  'STORAGE_MAINTENANCE'
]);
function isOutboxReplayStorageFault(failure) {
  for (let current = failure, depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    const code = (typeof current.code === 'string' ? current.code : '').replace(/^ARCHIVE_/, '');
    if (typeof current.errcode === 'number') {
      // 扩展错误码的低 8 位是主错误码。
      return !SQLITE_DATA_ERROR_CODES.includes(current.errcode % 256);
    }
    if (code === 'ERR_SQLITE_ERROR' || /^SQLITE_/.test(code)) {
      return !/^SQLITE_(?:CONSTRAINT|MISMATCH|TOOBIG|RANGE)/.test(code);
    }
    if (TRANSIENT_STORAGE_ERROR_CODES.includes(code)) return true;
    current = current.cause;
  }
  return false;
}

// 丢弃日志里的审计标识：只取通道名、Task Run 与批次号这类不含业务数据的标识，并限制字符集与长度；不写文件路径。
function describeBackendResetOutboxRecord(record) {
  const payload = record && record.payload ? record.payload : {};
  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const owner = isObject(payload.owner) ? payload.owner : {};
  const context = [owner.operationContext, owner.batchContext, owner].find(isObject) || {};
  const safe = (value) => String(value == null ? '' : value).replace(/[^A-Za-z0-9:_.-]/g, '').slice(0, 96);
  const parts = [`outbox=${safe(record && record.id)}`];
  const operation = safe(payload.sourceOperation || context.taskKey);
  if (operation) parts.push(`operation=${operation}`);
  const taskRunId = safe(context.taskRunId);
  if (taskRunId) parts.push(`taskRun=${taskRunId}`);
  const batchNumber = safe(context.batchNumber);
  if (batchNumber) parts.push(`batch=${batchNumber}`);
  // 无 owner 的追加通知没有批次号，目标批次记在 targetBatchId；同一通道有多个批次时靠它区分。
  const targetBatchId = Number(payload.targetBatchId);
  if (!batchNumber && Number.isSafeInteger(targetBatchId) && targetBatchId > 0) parts.push(`batchId=${targetBatchId}`);
  return parts.join(' ');
}

class ArchiveCenterController {
  constructor(options = {}) {
    if (!options.database
        || typeof options.database.getSetting !== 'function'
        || typeof options.database.setSetting !== 'function') {
      throw new TypeError('ArchiveCenterController 需要 AppDatabase');
    }
    if (!options.service
        || typeof options.service.createBatch !== 'function'
        || typeof options.service.appendFiles !== 'function') {
      throw new TypeError('ArchiveCenterController 需要 ArchiveService');
    }
    this.database = options.database;
    this.service = options.service;
    this.storageRootManager = options.storageRootManager || null;
    this.showOpenDialog = options.showOpenDialog || null;
    this.showSaveDialog = options.showSaveDialog || null;
    this.logWarning = options.logWarning || null;
    this.onStartupPhase = typeof options.onStartupPhase === 'function'
      ? options.onStartupPhase
      : null;
    this.outboxStore = options.outboxStore || null;
    this.onOutboxFlushed = typeof options.onOutboxFlushed === 'function'
      ? options.onOutboxFlushed
      : null;
    this.resolveOutboxTerminalIntent = typeof options.resolveOutboxTerminalIntent === 'function'
      ? options.resolveOutboxTerminalIntent
      : null;
    this.terminalRouteRegistry = assertTerminalRouteRegistry(
      options.terminalRouteRegistry === undefined
        ? EMPTY_TERMINAL_ROUTE_REGISTRY : options.terminalRouteRegistry
    );
    this.onEntryMaintenanceEvent = typeof options.onEntryMaintenanceEvent === 'function'
      ? options.onEntryMaintenanceEvent
      : null;
    this.getProtectedInterruptedTaskBatchIds =
      typeof options.getProtectedInterruptedTaskBatchIds === 'function'
        ? options.getProtectedInterruptedTaskBatchIds
        : null;
    if (options.recoverInterruptedTaskOwners !== undefined
        && !Array.isArray(options.recoverInterruptedTaskOwners)) {
      throw new TypeError('ArchiveCenter owner 恢复配置必须是数组');
    }
    this.recoverInterruptedTaskOwners = Array.isArray(options.recoverInterruptedTaskOwners)
      ? options.recoverInterruptedTaskOwners.map((entry, index) => {
          if (!entry || typeof entry.recover !== 'function') {
            throw new TypeError(`ArchiveCenter owner 恢复项 ${index + 1} 缺少 recover`);
          }
          return {
            ownerName: String(entry.ownerName || `owner-${index + 1}`),
            recover: entry.recover
          };
        })
      : (typeof options.recoverInterruptedTasks === 'function'
          ? [{ ownerName: 'legacy', recover: options.recoverInterruptedTasks }]
          : []);
    if (options.postOutboxStartupHooks !== undefined
        && !Array.isArray(options.postOutboxStartupHooks)) {
      throw new TypeError('ArchiveCenter startup hook 配置必须是数组');
    }
    this.postOutboxStartupHooks = Array.isArray(options.postOutboxStartupHooks)
      ? options.postOutboxStartupHooks.map((entry, index) => {
          if (!entry || typeof entry.run !== 'function') {
            throw new TypeError(`ArchiveCenter startup hook ${index + 1} 缺少 run`);
          }
          return {
            hookName: String(entry.hookName || `hook-${index + 1}`),
            run: entry.run
          };
        })
      : [];
    this.outboxFlushTail = Promise.resolve();
    this.deleteConfirmations = new Map();
    this.activeDeleteBatchIds = new Set();
    this.service.runDeleteWithOwnerGuard = (batchId, operation) => (
      this.runDeleteWithOwnerGuard(batchId, operation)
    );
    this.startupVccGateSucceeded = false;
    this.entryMaintenance = {
      status: 'idle',
      attemptId: '',
      visitId: '',
      startedAt: null,
      lastErrorCode: ''
    };
    this.entryMaintenancePromise = null;
    this.batchNumberToId = new Map();
    this.database.setSetting(ARCHIVE_TEMPLATE_EXCLUSIONS_SETTING_KEY, '[]');
    this.sink = Object.freeze({
      createBatch: (payload) => this.createTrackedBatch(payload),
      appendFiles: (payload) => this.appendTrackedFiles(payload)
    });
  }

  _warn(message, detail = '') {
    if (typeof this.logWarning !== 'function') return;
    try { this.logWarning(message, detail); } catch (_error) { /* logging must not break archive */ }
  }

  // outbox 重放中各个“失败后留盘”的位置把错误或失败结果报到这里；重放平盘遗留通知时据此判断
  //   这次失败是不是存储暂不可用（见 isOutboxReplayStorageFault）。不在重放平盘通知时是空操作。
  _noteOutboxReplayFailure(...failures) {
    if (!this._outboxReplayFaultProbe) return;
    for (const failure of failures) {
      if (isOutboxReplayStorageFault(failure)) this._outboxReplayFaultProbe.storageFault = true;
      const results = failure && typeof failure === 'object' && Array.isArray(failure.results) ? failure.results : [];
      if (results.some((result) => result && result.ok === false && isOutboxReplayStorageFault(result))) {
        this._outboxReplayFaultProbe.storageFault = true;
      }
    }
  }

  // 不可逆处置（丢弃通知）前的审计记录：返回是否确认写入。日志入口缺失、抛错或明确返回 false 都算未写入。
  _recordDisposition(message, detail) {
    if (typeof this.logWarning !== 'function') return false;
    try { return this.logWarning(message, detail) !== false; } catch (_error) { return false; }
  }

  _storageMaintenanceFailure(action = '执行该操作') {
    if (!this.storageRootManager || !this.storageRootManager.isMaintenanceRequested()) return null;
    return publicFailure({
      code: 'ARCHIVE_STORAGE_MAINTENANCE',
      message: `存档位置正在变更，暂不能${action}`
    }, '存档中心正在维护');
  }

  _rememberBatch(batch) {
    if (batch && batch.batchNumber && batch.id != null) {
      this.batchNumberToId.set(String(batch.batchNumber), Number(batch.id));
    }
    return batch;
  }

  getRetentionDays(moduleId) {
    return resolveRetentionDays(this.database, moduleId);
  }

  async initialize() {
    const initialized = await runStartupPhase('archive-root-recovery', async () => {
      const result = await (this.storageRootManager
        ? this.storageRootManager.initialize()
        : this.service.initialize({ deferStartupRecovery: true }));
      if (!result || result.available === false || result.ok === false) {
        this._warn('存档中心初始化失败', result && result.message);
        const error = new Error(result && result.message || '存档中心初始化失败');
        error.code = result && result.code || 'ARCHIVE_STARTUP_ROOT_RECOVERY_FAILED';
        throw error;
      }
      return result;
    }, { onRecord: this.onStartupPhase });
    const settleOutboxReplay = async (stage, warningMessage) => {
      try {
        const replay = await this.flushOutbox();
        if (!replay || Number(replay.remaining) !== 0) {
          const remaining = Number(replay && replay.remaining) || 0;
          this._warn(
            warningMessage,
            `存档 outbox ${stage} 重放后仍有 ${remaining} 条未完成记录，已保留供存档中心重试`
          );
          const error = new Error(`存档 outbox ${stage} 重放后仍有 ${remaining} 条未完成记录`);
          error.code = 'ARCHIVE_STARTUP_OUTBOX_PENDING';
          error.remaining = remaining;
          throw error;
        }
        return { completed: true, inventorySafe: true, replay };
      } catch (error) {
        this._warn(warningMessage, error);
        if (error && error.code) throw error;
        const wrapped = new Error(`存档 outbox ${stage} 重放失败`);
        wrapped.code = 'ARCHIVE_STARTUP_OUTBOX_FAILED';
        wrapped.cause = error;
        throw wrapped;
      }
    };
    const finishOutboxPhase = startStartupPhase('archive-outbox', this.onStartupPhase);
    try {
    const ownerFailures = [];
    if (this.recoverInterruptedTaskOwners.length > 0) {
      for (const owner of this.recoverInterruptedTaskOwners) {
        try {
          await owner.recover();
        } catch (error) {
          // owner 之间必须独立 settle；一个模块失败不能阻断后续模块接管自己的
          // 原批次。protected batch 列表继续隔离失败 owner 尚未收口的批次。
          this._warn(
            `模块任务恢复未完全成功（${owner.ownerName}），已保留原批次等待重试`,
            error
          );
          ownerFailures.push({ ownerName: owner.ownerName, error });
        }
      }
    }
    // owner recovery 即使在 publication 收尾阶段失败，也可能已先耐久写入
    // 原批次的附件/终态 outbox；必须独立重放，不能被 initial flush 短路。
    const postOwnerOutboxReplay = await settleOutboxReplay(
      'post-owner',
      '模块恢复后的存档 outbox 重放未全部完成，已保留供存档中心重试'
    );
    if (ownerFailures.length > 0) {
      const error = new AggregateError(
        ownerFailures.map((failure) => failure.error),
        '模块恢复尚未完成耐久接管，已阻止业务启动'
      );
      error.code = 'ARCHIVE_STARTUP_OWNER_RECOVERY_FAILED';
      error.owners = ownerFailures.map((failure) => failure.ownerName);
      error.detailLines = ownerFailures.flatMap(({ ownerName, error: failure }) => [
        `${ownerName}：${failure && failure.code ? `[${failure.code}] ` : ''}${failure && failure.message || String(failure)}`,
        ...(Array.isArray(failure && failure.detailLines) ? failure.detailLines : [])
      ]);
      error.recoveryPaths = [...new Set(ownerFailures.flatMap(({ error: failure }) => (
        Array.isArray(failure && failure.recoveryPaths) ? failure.recoveryPaths : []
      )))];
      throw error;
    }
    const batchFlowReplay = await this.service.replayFlowBindIntents();
    const taskFlowReplay = await this.service.replayTaskFlowBindIntents();
    if (!batchFlowReplay || batchFlowReplay.ok === false
        || !taskFlowReplay || taskFlowReplay.ok === false) {
      const error = new Error('业务流程身份 intent 启动重放未完成');
      error.code = 'ARCHIVE_FLOW_BIND_REPLAY_FAILED';
      throw error;
    }
    let protectedRecoveryBatchIds = [];
    let protectedRecoveryTaskRunIds = [];
    let interruptedSweepSafe = true;
    if (this.getProtectedInterruptedTaskBatchIds) {
      try {
        const protection = await this.getProtectedInterruptedTaskBatchIds();
        if (Array.isArray(protection)) {
          protectedRecoveryBatchIds = protection;
        } else if (protection && typeof protection === 'object') {
          if (protection.sweepUnsafe === true) {
            const error = protection.error instanceof Error
              ? protection.error
              : new Error(protection.message || '模块恢复证据当前不可验证');
            error.code = error.code || 'ARCHIVE_RECOVERY_EVIDENCE_UNAVAILABLE';
            throw error;
          }
          protectedRecoveryBatchIds = Array.isArray(protection.batchIds)
            ? protection.batchIds
            : [];
          protectedRecoveryTaskRunIds = Array.isArray(protection.taskRunIds) ? protection.taskRunIds : [];
        } else {
          throw new TypeError('模块恢复批次保护证据格式非法');
        }
      } catch (error) {
        // 无法枚举 owner 持有的恢复批次时，宁可保留全部 active 批次等待下次启动，
        // 也不能让通用 sweep 把其中一个可恢复任务不可逆地标成 failed。
        interruptedSweepSafe = false;
        this._warn('无法核对模块恢复批次，已跳过本次异常任务扫尾', error);
      }
    }
    if (!interruptedSweepSafe) {
      const error = new Error('模块恢复批次证据不可验证，已跳过异常任务扫尾并阻止业务启动');
      error.code = 'ARCHIVE_STARTUP_RECOVERY_EVIDENCE_UNAVAILABLE';
      throw error;
    }
    let pendingTerminalBatchIds = [];
    let pendingTerminalTaskRunIds = [];
    if (this.outboxStore && postOwnerOutboxReplay.inventorySafe) {
      try {
        const inventory = this.outboxStore.list();
        pendingTerminalBatchIds = inventory.flatMap((record) => {
          const payload = record && record.payload;
          const batchId = Number(payload && payload.targetBatchId);
          return payload && payload.terminalOutcome
            && Number.isSafeInteger(batchId) && batchId > 0
            ? [batchId]
            : [];
        });
        pendingTerminalTaskRunIds = inventory.flatMap((record) => {
          const owner = record && record.payload && record.payload.owner;
          const taskRunId = owner && owner.kind === 'operation'
            ? String(owner.operationContext && owner.operationContext.taskRunId || '').trim()
            : owner && owner.kind === 'file-batch'
              ? String(owner.batchContext && owner.batchContext.taskRunId || '').trim()
              : '';
          return taskRunId ? [taskRunId] : [];
        });
      } catch (error) {
        this._warn('存档 outbox 清单不可读，已阻止业务启动', error);
        const failure = new Error('存档 outbox 清单不可验证，已阻止业务启动');
        failure.code = 'ARCHIVE_STARTUP_OUTBOX_INVENTORY_FAILED';
        failure.cause = error;
        throw failure;
      }
    }
    if (interruptedSweepSafe) {
      const ownerRecoveryExclusions = {
        excludeBatchIds: [
          ...new Set([
            ...pendingTerminalBatchIds,
            ...(Array.isArray(protectedRecoveryBatchIds)
              ? protectedRecoveryBatchIds
              : [])
          ].map(Number).filter((batchId) => Number.isSafeInteger(batchId) && batchId > 0))
        ],
        excludeTaskRunIds: [...new Set([...pendingTerminalTaskRunIds, ...protectedRecoveryTaskRunIds])]
      };
      const interrupted = await this.service.markInterruptedTasks(ownerRecoveryExclusions);
      if (interrupted && interrupted.ok === false) {
        this._warn('存档中心异常任务扫尾未完成', interrupted.message || interrupted.code);
        const error = new Error(interrupted.message || '存档中心异常任务扫尾未完成');
        error.code = interrupted.code || 'ARCHIVE_STARTUP_INTERRUPTED_SWEEP_FAILED';
        throw error;
      }
      if (typeof this.service.recoverFileTaskOwnerCompletions === 'function') {
        const recovered = await this.service.recoverFileTaskOwnerCompletions(ownerRecoveryExclusions);
        if (!recovered || recovered.ok === false) {
          const error = new Error(recovered && recovered.message || '普通 File Task 原收口责任恢复失败');
          error.code = recovered && recovered.code || 'ARCHIVE_STARTUP_OWNER_COMPLETION_RECOVERY_FAILED';
          throw error;
        }
      }
    }
    const safetyRecovery = await this.service.recoverStartupSafety();
    if (!safetyRecovery || safetyRecovery.ok === false) {
      const error = new Error('存档中断 artifact 状态收口未完成');
      error.code = 'ARCHIVE_STARTUP_SAFETY_RECOVERY_FAILED';
      error.failures = safetyRecovery && safetyRecovery.failures;
      throw error;
    }
    finishOutboxPhase('success', {
      counts: {
        pendingTerminalBatches: pendingTerminalBatchIds.length,
        pendingTerminalTasks: pendingTerminalTaskRunIds.length
      }
    });
    } catch (error) {
      finishOutboxPhase('failed', { error });
      throw error;
    }
    for (const hook of this.postOutboxStartupHooks) {
      try {
        await runStartupPhase('vcc-lineage-gate', () => hook.run(), {
          onRecord: this.onStartupPhase,
          counts: (result) => ({
            bound: Number(result && result.bound) || 0,
            failed: Number(result && result.failed) || 0,
            pending: Number(result && result.pending) || 0,
            released: Number(result && result.released) || 0
          })
        });
      } catch (cause) {
        this._warn(
          `存档启动校验失败（${hook.hookName}），已阻止到期清理`,
          cause
        );
        const error = new Error(`存档启动校验未完成：${hook.hookName}`);
        error.code = 'ARCHIVE_STARTUP_HOOK_FAILED';
        error.hookName = hook.hookName;
        error.cause = cause;
        // 启动失败报告只读取顶层明细；与 owner 聚合同一格式透传，避免原错误的诊断在这里丢失。
        error.detailLines = [
          `${hook.hookName}：${cause && cause.code ? `[${cause.code}] ` : ''}${cause && cause.message || String(cause)}`,
          ...(Array.isArray(cause && cause.detailLines) ? cause.detailLines : [])
        ];
        error.recoveryPaths = [...new Set(Array.isArray(cause && cause.recoveryPaths) ? cause.recoveryPaths : [])];
        throw error;
      }
    }
    this.startupVccGateSucceeded = this.postOutboxStartupHooks.length > 0;
    return {
      ...initialized,
      deferredMaintenance: STARTUP_DEFERRED_MAINTENANCE
    };
  }

  listUnresolvedSourcePaths() {
    const servicePaths = this.service.listUnresolvedSourcePaths();
    const outboxPaths = this.outboxStore ? this.outboxStore.listSourcePaths() : [];
    return [...new Set([...servicePaths, ...outboxPaths])];
  }

  async _flushOutboxUnlocked() {
    if (!this.outboxStore) return { flushed: 0, discarded: 0, remaining: 0 };
    const records = this.outboxStore.list();
    let flushed = 0;
    let discarded = 0;
    const retainedRetiredIds = new Set();
    // v3.2.26（spec D6，🔴 资金红线）：后端已清空的模块（平盘）没有原任务恢复入口，其遗留通知不能无限期保留。
    //   owner 或终态意图本身无法解析的先丢弃（否则下面的通用重放会抛错、阻断存档中心初始化）；其余照常重放。
    const backendResetIds = new Set();
    const invalidBackendResetIds = new Set();
    // 丢弃一条平盘遗留通知：先逐条写处置日志、确认写入后再从 outbox 移除。通知移除后无处补记，
    //   所以日志没有确认写入（活动日志不可写等）时不移除：通知留盘、不计入待重试数量（不阻断启动），
    //   下次重放再处置。移除失败则下次启动重做并再记一次。
    const unloggedBackendResetIds = new Set();
    // 本轮重放遇到存储暂不可用的平盘通知：不丢弃，留盘并照常计入待重试数量。
    const storageFaultBackendResetIds = new Set();
    const discardBackendResetRecord = (record, reason) => {
      const logged = this._recordDisposition(
        '平盘对账后端已清空，丢弃遗留的存档 outbox 通知',
        `${describeBackendResetOutboxRecord(record)} reason=${reason}`
      );
      if (!logged) {
        unloggedBackendResetIds.add(record.id);
        return;
      }
      this.outboxStore.remove(record.id);
      discarded += 1;
    };
    for (const record of records) {
      const payload = record && record.payload ? record.payload : {};
      let persistedOwner;
      try {
        persistedOwner = payload.owner ? freezePersistedTaskOwner(payload.owner, { required: true }) : null;
      } catch (_error) {
        // owner 损坏：能从通知自身的 moduleId 声明独立确认归属平盘的直接丢弃；
        //   归属不明或声明冲突的交由下面的通用路径按原有方式处理。
        if (isBackendResetOutboxRecordWithInvalidOwner(payload)) {
          invalidBackendResetIds.add(record.id);
          discardBackendResetRecord(record, 'owner-invalid');
        }
        continue;
      }
      if (!isBackendResetOutboxRecord(payload, persistedOwner)) continue;
      backendResetIds.add(record.id);
      if (!persistedOwner && !payload.terminalOutcome) continue;
      try {
        normalizeTerminalOutcome(payload.terminalOutcome, this.terminalRouteRegistry);
      } catch (_error) {
        invalidBackendResetIds.add(record.id);
        discardBackendResetRecord(record, 'terminal-intent-invalid');
      }
    }
    // 单条通知的通用重放。函数内 return 即“本条到此为止”（留盘待重试或已消费）。
    const replayOutboxRecord = async (record) => {
      const payload = record && record.payload ? record.payload : {};
      const persistedOwner = payload.owner
        ? freezePersistedTaskOwner(payload.owner, { required: true })
        : null;
      // v3.2.20：已下线模块的终态通知是旧版现场：不写其 Task Run 终态、不执行业务收尾、不删除通知，
      //   原样留给回退旧版重放；也不计入待重试数量，避免阻断存档中心初始化。
      if (isRetiredOutboxRecord(payload, persistedOwner)) {
        retainedRetiredIds.add(record.id);
        return;
      }
      if (persistedOwner && persistedOwner.kind === 'operation') {
        const terminalOutcome = normalizeTerminalOutcome(payload.terminalOutcome, this.terminalRouteRegistry);
        const terminalResult = await this._replayOperationTerminal(
          persistedOwner.operationContext,
          terminalOutcome
        );
        if (!terminalResult || terminalResult.ok === false) {
          this._noteOutboxReplayFailure(terminalResult);
          this._warn(
            '存档 outbox 的 Task Run 终态收口失败',
            terminalResult && terminalResult.message || 'Task Run 终态写入失败'
          );
          return;
        }
        if (!await this._finalizeOwnerTerminal(record, terminalOutcome, terminalResult)) return;
        this.outboxStore.remove(record.id);
        flushed += 1;
        return;
      }
      if (persistedOwner
          && persistedOwner.version === 1
          && persistedOwner.kind === 'file-batch') {
        const terminalOutcome = normalizeTerminalOutcome(payload.terminalOutcome, this.terminalRouteRegistry);
        const batchContext = persistedOwner.batchContext;
        // 已删除批次必须先验证原 owner 的完整收口凭证，不能再调用 finishFileTask。
        if (!this.service.repository.getBatch(batchContext.batchId)) {
          if (this._isCompletedDeletedOwner(persistedOwner, terminalOutcome)) {
            this.outboxStore.remove(record.id);
            flushed += 1;
          } else {
            this._warn('已删除 File Task 的终态凭证不足，保留原通知等待恢复',
              `batch=${batchContext.batchId}`);
          }
          return;
        }
        const existingTaskRun = this.service.repository.getTaskRun(batchContext.taskRunId);
        const alreadyTerminal = existingTaskRun
          && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(existingTaskRun.status);
        // v3.2.22：失败终态带业务「未产出」声明（produced: false）时同样先重放结算，不让未结算的输出以普通失败收口、
        //   变成可按原路径重试（见 task-lifecycle declaresOutputNotProduced）。
        const replaysSettlement = terminalOutcome.taskStatus === 'succeeded'
          || (Array.isArray(payload.settleFiles)
            && payload.settleFiles.some((file) => file && file.produced === false));
        if (replaysSettlement && !alreadyTerminal) {
          const artifacts = this.service.repository.listArtifacts(batchContext.batchId);
          if (artifacts.some((artifact) => artifact.status === 'pending')) {
            const settlement = await this.service.settleManifestArtifacts({
              batchContext,
              files: payload.settleFiles
            });
            if (!settlement || settlement.durable !== true) {
              this._noteOutboxReplayFailure(settlement);
              this._warn(
                '存档 outbox 的 File Task artifact 尚未全部 durable',
                settlement && settlement.message || `batch=${batchContext.batchId}`
              );
              return;
            }
          }
        }
        const durableOutcome = { ...terminalOutcome, metadata: { ...terminalOutcome.metadata } };
        delete durableOutcome.metadata._archiveAfterTerminalPending;
        const terminalResult = await this.service.finishFileTask(
          batchContext.taskRunId,
          batchContext.batchId,
          durableOutcome
        );
        const benignTerminal = terminalResult
          && terminalResult.ok === false
          && terminalResult.code === 'ARCHIVE_TASK_STATUS_CONFLICT'
          && terminalResult.taskRun
          && terminalResult.taskRun.status === terminalOutcome.taskStatus;
        if ((!terminalResult || terminalResult.ok === false) && !benignTerminal) {
          this._noteOutboxReplayFailure(terminalResult);
          this._warn(
            '存档 outbox 的 File Task 终态收口失败',
            terminalResult && terminalResult.message || 'File Task 终态写入失败'
          );
          return;
        }
        if (!await this._finalizeOwnerTerminal(record, terminalOutcome, terminalResult)) return;
        this.outboxStore.remove(record.id);
        flushed += 1;
        return;
      }
      let replayRecord = record;
      let resolvedBatchId = Number(payload.targetBatchId);
      let issuance;
      let created;
      try {
        issuance = this.service.repository.getOperationIssuance(
          payload.moduleId,
          payload.operationKey
        );
        if (!(issuance && issuance.deletedAt)) {
          const targetBatchId = Number(payload.targetBatchId);
          if (!(Number.isSafeInteger(targetBatchId) && targetBatchId > 0)
              && (!Array.isArray(payload.files) || payload.files.length === 0)) {
            throw new TypeError('legacy outbox 无 owner/target 时必须包含非空 files');
          }
          created = Number.isSafeInteger(targetBatchId) && targetBatchId > 0
            ? await this.service.appendFiles({
                batchId: targetBatchId,
                files: payload.files,
                sourceOperation: payload.sourceOperation,
                metadata: payload.metadata
              })
            : await this.service.createBatch(payload);
          if (!(Number.isSafeInteger(resolvedBatchId) && resolvedBatchId > 0)) {
            resolvedBatchId = Number(created && created.batch && created.batch.id);
            if (!Number.isSafeInteger(resolvedBatchId) || resolvedBatchId < 1) {
              throw new Error('存档 outbox 新建批次后未返回有效 batchId');
            }
            // 旧版 outbox 可能没有 targetBatchId。批次一旦创建，必须先把真实
            // batchId 耐久回写，再做终态 CAS；否则重启会反复建 ghost batch，
            // 或把 terminalOutcome 以 NaN 目标永久留在 outbox。
            replayRecord = this.outboxStore.merge(record.id, {
              targetBatchId: resolvedBatchId
            });
          }
        }
      } catch (error) {
        // 建批次 / 追加返回失败结果时，随后因缺少 batchId 抛出的是通用错误，原因在失败结果里。
        this._noteOutboxReplayFailure(error, created);
        this._warn('存档 outbox 重放失败', error && error.message ? error.message : String(error));
        return;
      }
      const operationDeleted = Boolean(issuance && issuance.deletedAt);
      // v3.2.26：对应批次已永久删除的平盘通知同样走“确认处置日志后再移除”，不复活已删除批次；
      //   日志未确认写入时通知留盘，下次重放再处置。
      if (operationDeleted && backendResetIds.has(record.id)) {
        discardBackendResetRecord(record, 'batch-deleted');
        return;
      }
      if (operationDeleted) {
        discarded += 1;
        this._warn(
          '存档 outbox 对应批次已永久删除，停止重放',
          `outbox=${record.id}，批次=${issuance.batchNumber}`
        );
      } else {
        if (!created || !created.batch) {
          this._noteOutboxReplayFailure(created);
          return;
        }
        if (!outboxFilesHaveDurableArtifacts(record, created)) {
          this._noteOutboxReplayFailure(created);
          this._warn(
            '存档 outbox 已建批次但附件登记不完整',
            `outbox=${record.id}，已保留重放任务和源文件`
          );
          return;
        }
      }
      const replayPayload = replayRecord && replayRecord.payload
        ? replayRecord.payload
        : payload;
      let terminalOutcome = replayPayload.terminalOutcome
        ? normalizeTerminalOutcome(replayPayload.terminalOutcome, this.terminalRouteRegistry)
        : null;
      if (!operationDeleted
          && !terminalOutcome
          && payload.metadata
          && payload.metadata.positionOperationToken
          && this.resolveOutboxTerminalIntent) {
        try {
          const resolved = await this.resolveOutboxTerminalIntent(replayRecord, created);
          if (resolved) {
            terminalOutcome = normalizeTerminalOutcome(resolved, this.terminalRouteRegistry);
            replayRecord = this.outboxStore.merge(record.id, {
              targetBatchId: resolvedBatchId,
              terminalOutcome
            });
          }
        } catch (error) {
          this._noteOutboxReplayFailure(error);
          this._warn(
            '存档 outbox 已追加但任务终态意图持久化失败',
            error && error.message ? error.message : String(error)
          );
          return;
        }
      }
      let terminalResult = null;
      if (!operationDeleted && terminalOutcome) {
        terminalResult = await this._replayTaskTerminal(
          resolvedBatchId,
          terminalOutcome
        );
        if (!terminalResult || terminalResult.ok === false) {
          this._noteOutboxReplayFailure(terminalResult);
          this._warn(
            '存档 outbox 已追加但原任务终态收口失败',
            terminalResult && terminalResult.message || '任务终态写入失败'
          );
          return;
        }
        if (terminalOutcome.afterTerminal) {
          try {
            await this.terminalRouteRegistry.finalize({
              route: terminalOutcome.afterTerminal,
              record: replayRecord,
              created,
              terminalOutcome,
              terminalResult
            });
          } catch (error) {
            this._noteOutboxReplayFailure(error);
            this._warn(
              '存档 outbox 原任务已终结但业务恢复收口失败',
              error && error.message ? error.message : String(error)
            );
            return;
          }
        }
      }
      this.outboxStore.remove(record.id);
      if (!operationDeleted) flushed += 1;
      if (this.onOutboxFlushed) {
        let releasablePaths;
        try {
          const unresolvedPaths = new Set(
            this.listUnresolvedSourcePaths()
              .filter(Boolean)
              .map((value) => path.resolve(String(value)))
          );
          releasablePaths = replayRecord.payload.files
            .map((file) => file.filePath)
            .filter(Boolean)
            .map((value) => path.resolve(String(value)))
            .filter((filePath) => !unresolvedPaths.has(filePath));
        } catch (_error) {
          releasablePaths = [];
        }
        try {
          if (releasablePaths.length > 0) await this.onOutboxFlushed(releasablePaths);
        } catch (_error) {
          // outbox 已转成正式批次；已解决源暂存清理失败留待后续回收。
        }
      }
    };
    for (const record of records) {
      if (invalidBackendResetIds.has(record.id)) continue;
      if (!backendResetIds.has(record.id)) {
        await replayOutboxRecord(record);
        continue;
      }
      // v3.2.26（spec D6）：平盘遗留通知的重放失败按单条判断。
      //   - 通知本身无法处理（字段超长、格式非法、状态冲突、批次或源文件已不存在等）：每次重放都会同样失败，
      //     又没有原任务可以修复——抛出的在这里丢弃并继续下一条，返回失败的在整轮结束后丢弃，都不阻断启动。
      //   - 存储暂不可用（数据库被锁、磁盘 IO 等）：与其他模块一样处理——抛出的照旧抛出，
      //     返回失败的留盘并计入待重试数量，下次启动再试。
      //   其他模块的通知不经过这里，行为不变。
      const probe = { storageFault: false };
      this._outboxReplayFaultProbe = probe;
      try {
        await replayOutboxRecord(record);
      } catch (error) {
        if (isOutboxReplayStorageFault(error) || !this.outboxStore.get(record.id)) throw error;
        discardBackendResetRecord(record, 'replay-error');
      } finally {
        this._outboxReplayFaultProbe = null;
      }
      if (probe.storageFault) storageFaultBackendResetIds.add(record.id);
    }
    if (retainedRetiredIds.size && !this._retiredOutboxReported) {
      this._retiredOutboxReported = true;
      this._warn('已下线模块的存档 outbox 通知原样保留', `共 ${retainedRetiredIds.size} 条，留给回退旧版处理`);
    }
    // v3.2.26（spec D6）：平盘遗留通知经上面的通用路径重放后仍未消费的，丢弃并记日志。
    //   对应批次 / Task Run 若仍在进行中，不再受这条通知保护，由启动扫尾标为中断。
    if (backendResetIds.size) {
      for (const item of this.outboxStore.list()) {
        if (backendResetIds.has(item.id) && !unloggedBackendResetIds.has(item.id)
            && !storageFaultBackendResetIds.has(item.id)) {
          discardBackendResetRecord(item, 'replay-incomplete');
        }
      }
    }
    const remaining = this.outboxStore.list()
      .filter((item) => !retainedRetiredIds.has(item.id) && !unloggedBackendResetIds.has(item.id)).length;
    return { flushed, discarded, remaining };
  }

  async _replayTaskTerminal(batchId, terminalOutcome) {
    if (!Number.isSafeInteger(batchId) || batchId < 1) {
      return {
        ok: false,
        code: 'ARCHIVE_OUTBOX_TARGET_BATCH_INVALID',
        message: '任务终态 outbox 缺少原 batchId'
      };
    }
    let result;
    if (terminalOutcome.taskStatus === 'succeeded') {
      result = await this.service.completeTaskBatch(batchId, {
        metadata: terminalOutcome.metadata
      });
    } else if (terminalOutcome.taskStatus === 'cancelled') {
      result = await this.service.cancelTaskBatch(batchId, {
        code: terminalOutcome.code,
        reason: terminalOutcome.message,
        metadata: terminalOutcome.metadata
      });
    } else {
      result = await this.service.failTaskBatch(batchId, {
        code: terminalOutcome.code,
        message: terminalOutcome.message,
        metadata: terminalOutcome.metadata
      });
    }
    if (result && result.ok === false
        && result.code === 'ARCHIVE_TASK_STATUS_CONFLICT'
        && result.batch
        && result.batch.taskStatus === terminalOutcome.taskStatus) {
      return { ...result, ok: true, replayed: true };
    }
    return result;
  }

  async _replayOperationTerminal(operationContext, terminalOutcome) {
    let result;
    try {
      result = await this.service.finishTaskRun(
        operationContext.taskRunId,
        terminalOutcome
      );
    } catch (error) {
      this._noteOutboxReplayFailure(error);
      return {
        ok: false,
        code: error && error.code || 'ARCHIVE_TASK_TERMINAL_FAILED',
        message: error && error.message || 'Task Run 终态写入失败'
      };
    }
    if (result && result.ok === false
        && result.code === 'ARCHIVE_TASK_STATUS_CONFLICT'
        && result.taskRun
        && result.taskRun.status === terminalOutcome.taskStatus) {
      return { ...result, ok: true, replayed: true };
    }
    return result;
  }

  async _finalizeOwnerTerminal(record, terminalOutcome, terminalResult) {
    const persistedOwner = record && record.payload && record.payload.owner;
    const repository = this.service.repository;
    if (persistedOwner && persistedOwner.version === 1 && persistedOwner.kind === 'file-batch'
        && typeof repository.getOwnerTerminalCompletion === 'function') {
      try {
        const proof = repository.getOwnerTerminalCompletion(persistedOwner);
        if (proof) {
          if (proof.archiveInstanceId === repository.getArchiveInstanceId()
              && proof.terminalStatus === terminalOutcome.taskStatus
              && stableSerialize(proof.afterTerminal) === stableSerialize(terminalOutcome.afterTerminal || null)) {
            return true;
          }
          this._warn('File Task 收口凭证与迟到终态通知冲突，保留原通知', `batch=${persistedOwner.batchContext.batchId}`);
          return false;
        }
      } catch (error) {
        this._noteOutboxReplayFailure(error);
        this._warn('File Task 收口凭证读取失败，保留原通知', error.message);
        return false;
      }
    }
    if (terminalOutcome.metadata && terminalOutcome.metadata._archiveAfterTerminalPending === true) {
      this._warn('File Task 原后处理尚未完成且缺少持久恢复路由，保留原通知',
        persistedOwner && persistedOwner.batchContext && persistedOwner.batchContext.taskRunId || 'unknown-owner');
      return false;
    }
    try {
      if (terminalOutcome.afterTerminal) {
        await this.terminalRouteRegistry.finalize({
          route: terminalOutcome.afterTerminal,
          record,
          created: { batch: terminalResult && terminalResult.batch || null },
          terminalOutcome,
          terminalResult
        });
      }
      const owner = record && record.payload && record.payload.owner;
      if (owner && owner.version === 1 && owner.kind === 'file-batch'
          && typeof repository.recordOwnerTerminalCompletion === 'function') {
        repository.recordOwnerTerminalCompletion({
          archiveInstanceId: repository.getOrCreateArchiveInstanceId(),
          owner: freezePersistedTaskOwner(owner, { required: true }),
          terminalStatus: terminalOutcome.taskStatus,
          afterTerminal: terminalOutcome.afterTerminal || null
        });
      }
      return true;
    } catch (error) {
      this._noteOutboxReplayFailure(error);
      this._warn(
        '存档 outbox 原任务已终结但业务恢复收口失败',
        error && error.message ? error.message : String(error)
      );
      return false;
    }
  }

  _isCompletedDeletedOwner(owner, terminalOutcome) {
    const repository = this.service.repository;
    if (typeof repository.getOwnerTerminalCompletion !== 'function') return false;
    try {
      const proof = repository.getOwnerTerminalCompletion(owner);
      if (!proof || proof.terminalStatus !== terminalOutcome.taskStatus
          || stableSerialize(proof.afterTerminal) !== stableSerialize(terminalOutcome.afterTerminal || null)) {
        return false;
      }
      const batchId = owner.batchContext.batchId;
      const deletion = typeof repository.getDeletionReceipt === 'function'
        ? repository.getDeletionReceipt(batchId, proof.archiveInstanceId)
        : null;
      const job = typeof repository.getCleanupJobForBatch === 'function'
        ? repository.getCleanupJobForBatch(batchId)
        : null;
      return Boolean((deletion && deletion.archiveInstanceId === proof.archiveInstanceId)
        || (job && job.archiveInstanceId === proof.archiveInstanceId));
    } catch (error) {
      this._warn('已删除 File Task 收口凭证读取失败', error.message);
      return false;
    }
  }

  async flushOutbox() {
    const run = this.outboxFlushTail.then(
      () => this._flushOutboxUnlocked(),
      () => this._flushOutboxUnlocked()
    );
    this.outboxFlushTail = run.catch(() => undefined);
    return run;
  }

  _trackedFilePayload(file, sourceOperation) {
    const direction = file.role === 'output' ? 'output' : 'input';
    return {
      ...file,
      filePath: file.filePath,
      direction,
      role: file.role || direction,
      sourceOperation: file.sourceOperation || sourceOperation || '',
      originalName: file.originalName || path.basename(file.filePath),
      sourceSnapshot: file.sourceSnapshot,
      expectedSha256: file.expectedSha256,
      expectedSizeBytes: file.expectedSizeBytes ?? file.sizeBytes,
      sizeBytes: file.sizeBytes,
      metadata: file.metadata || {}
    };
  }

  _summarizeTrackedFiles(serviceResult, files) {
    const specs = Array.isArray(files) ? files : [];
    const results = Array.isArray(serviceResult && serviceResult.results)
      ? serviceResult.results
      : [];
    const failures = results.flatMap((result, index) => {
      if (result && result.ok !== false) return [];
      const file = specs[index] || {};
      return [{
        originalName: file.originalName || path.basename(file.filePath || ''),
        code: result && result.code,
        message: result && result.message
      }];
    });
    if (failures.length === 0 && serviceResult && serviceResult.ok === false) {
      failures.push({
        originalName: '',
        code: serviceResult.code,
        message: serviceResult.message
      });
    }
    return {
      results,
      failures,
      archiveFailed: failures.length > 0,
      warning: failures.length > 0 ? { message: operationFailureMessage(failures), failures } : null
    };
  }

  _batchPayload(payload, files) {
    const sourceOperation = payload.sourceOperation || 'archive';
    const metadata = {
      ...(payload.metadata || {}),
      sourceOperation
    };
    const positionOperationToken = String(metadata.positionOperationToken || '').trim();
    return {
      moduleId: payload.moduleId,
      moduleCode: payload.moduleCode,
      moduleName: payload.moduleName,
      operationKey: payload.operationKey || (
        positionOperationToken
          ? `position:${positionOperationToken}:${sourceOperation}`
          : `${sourceOperation}:${crypto.randomUUID()}`
      ),
      businessStatus: 'success',
      locked: payload.locked === true,
      retentionDays: payload.retentionDays === undefined
        ? this.getRetentionDays(payload.moduleId || payload.moduleCode)
        : payload.retentionDays,
      metadata,
      sourceOperation,
      files
    };
  }

  _persistOutboxPayload(batchPayload) {
    if (!this.outboxStore) {
      throw new Error('存档持久 outbox 尚未初始化');
    }
    if (this.activeDeleteBatchIds.has(Number(batchPayload.targetBatchId))) {
      const error = new Error('该批次正在永久删除，请在本次删除结束后重试终态登记');
      error.code = 'ARCHIVE_DELETE_IN_PROGRESS';
      throw error;
    }
    const existing = this.outboxStore.findByOperationKey(batchPayload.operationKey);
    if (!existing) return this.outboxStore.enqueue(batchPayload);
    if (batchPayload.terminalOutcome !== undefined) {
      if (typeof this.outboxStore.merge !== 'function') {
        throw new Error('存档 outbox 不支持原子合并任务终态意图');
      }
      return this.outboxStore.merge(existing.id, batchPayload);
    }
    return this.outboxStore.append(existing.id, batchPayload.files);
  }

  _requireTaskBatchContext(batchContext) {
    const batchId = Number(batchContext && batchContext.batchId);
    if (!Number.isSafeInteger(batchId) || batchId < 1) {
      throw new TypeError('恢复追加必须携带原任务 batchContext');
    }
    const batch = this.service.repository.getBatch(batchId);
    if (!batch) throw new Error(`恢复追加的原任务批次不存在：${batchId}`);
    for (const [contextKey, batchKey] of [
      ['batchNumber', 'batchNumber'],
      ['operationKey', 'operationKey'],
      ['parentRunId', 'parentRunId'],
      ['taskRunId', 'taskRunId'],
      ['taskKey', 'taskKey'],
      ['moduleId', 'moduleId']
    ]) {
      const expected = String(batchContext && batchContext[contextKey] || '').trim();
      if (!expected || expected !== String(batch[batchKey] || '').trim()) {
        throw new Error(`恢复追加 batchContext.${contextKey} 与原任务批次不一致`);
      }
    }
    return batch;
  }

  getTaskBatchDetailForRecovery(batchContext) {
    const batch = this._requireTaskBatchContext(batchContext);
    return this.service.repository.getBatchDetail(batch.id);
  }

  persistOperationIntent(payload = {}) {
    const files = (Array.isArray(payload.files) ? payload.files : []).map(
      (file) => this._trackedFilePayload(file, payload.sourceOperation)
    );
    if (files.length === 0) throw new Error('存档恢复意图缺少文件');
    const batchPayload = this._batchPayload(payload, files);
    let issuance;
    try {
      issuance = this.service.repository.getOperationIssuance(
        batchPayload.moduleId,
        batchPayload.operationKey
      );
    } catch (error) {
      this._warn(
        '存档 operation 删除状态读取失败，继续登记持久 outbox',
        error && error.message ? error.message : String(error)
      );
    }
    if (issuance && issuance.deletedAt) {
      return {
        batchId: issuance.batchId,
        operationKey: batchPayload.operationKey,
        persisted: false,
        operationStatus: 'deleted',
        code: 'ARCHIVE_OPERATION_DELETED'
      };
    }
    const record = this._persistOutboxPayload(batchPayload);
    return {
      batchId: outboxBatchId(record.id),
      operationKey: batchPayload.operationKey,
      persisted: true
    };
  }

  persistAppendIntent(payload = {}) {
    if (!this.outboxStore) throw new Error('存档持久 outbox 尚未初始化');
    const batchContext = payload.batchContext;
    const batch = this._requireTaskBatchContext(batchContext);
    const files = (Array.isArray(payload.files) ? payload.files : []).map(
      (file) => this._trackedFilePayload(file, payload.sourceOperation)
    );
    if (files.length === 0) throw new Error('恢复追加意图缺少文件');
    const retryPayload = {
      ...this._batchPayload({
        moduleId: batch.moduleId,
        moduleCode: batch.moduleCode,
        moduleName: batch.moduleName,
        operationKey: batch.operationKey,
        sourceOperation: payload.sourceOperation,
        metadata: {
          ...(batch.metadata || {}),
          ...(payload.metadata || {}),
          recovered: true
        }
      }, files),
      targetBatchId: batch.id,
      ...(payload.terminalOutcome
        ? { terminalOutcome: normalizeTerminalOutcome(payload.terminalOutcome, this.terminalRouteRegistry) }
        : {})
    };
    const record = this._persistOutboxPayload(retryPayload);
    return {
      batchId: batch.id,
      outboxId: outboxBatchId(record.id),
      operationKey: batch.operationKey,
      persisted: true
    };
  }

  persistTaskTerminalIntent(payload = {}) {
    if (!this.outboxStore) throw new Error('存档持久 outbox 尚未初始化');
    const owner = payload.owner
      ? freezePersistedTaskOwner(payload.owner, { required: true })
      : freezePersistedTaskOwner(payload.batchContext, { required: true });
    const terminalOutcome = normalizeTerminalOutcome(payload.terminalOutcome, this.terminalRouteRegistry);
    const sourceOperation = String(payload.sourceOperation || 'archive');
    const ownerContext = owner.kind === 'operation'
      ? owner.operationContext
      : owner.batchContext;
    const retryPayload = {
      ...(owner.version === 1 ? { version: 2 } : {}),
      ...(owner.version === 1 ? { owner } : {}),
      moduleId: ownerContext.moduleId,
      operationKey: ownerContext.operationKey,
      sourceOperation,
      ...(terminalOutcome.afterTerminal
          && terminalOutcome.afterTerminal.route === 'position-reconciliation'
        ? {
            metadata: {
              positionOperationToken: terminalOutcome.afterTerminal.operationToken
            }
          }
        : {}),
      files: [],
      ...(owner.kind === 'file-batch' ? { targetBatchId: owner.batchContext.batchId } : {}),
      ...(Array.isArray(payload.settleFiles) ? { settleFiles: payload.settleFiles } : {}),
      terminalOutcome
    };
    const record = this._persistOutboxPayload(retryPayload);
    return {
      ...(owner.kind === 'file-batch' ? { batchId: owner.batchContext.batchId } : {}),
      ...(owner.kind === 'operation' ? { taskRunId: owner.operationContext.taskRunId } : {}),
      outboxId: outboxBatchId(record.id),
      operationKey: ownerContext.operationKey,
      persisted: true
    };
  }

  async createTrackedBatch(payload = {}) {
    const files = (Array.isArray(payload.files) ? payload.files : []).map(
      (file) => this._trackedFilePayload(file, payload.sourceOperation)
    );
    if (files.length === 0) {
      return {
        archiveFailed: true,
        persistentRetryAvailable: false,
        failureRecorded: false,
        code: 'ARCHIVE_FILE_MANIFEST_EMPTY',
        warning: { message: '没有可登记的存档文件，未创建批次或重试任务' }
      };
    }
    const batchPayload = this._batchPayload(payload, files);
    let created;
    try {
      created = await this.service.createBatch(batchPayload);
    } catch (error) {
      created = {
        ok: false,
        message: error && error.message ? error.message : String(error)
      };
    }
    if (created && created.code === 'ARCHIVE_OPERATION_DELETED') {
      return {
        batchId: created.batchId,
        archiveFailed: true,
        persistentRetryAvailable: false,
        failureRecorded: true,
        operationStatus: 'deleted',
        code: created.code,
        warning: { message: created.message }
      };
    }
    if (!created || !created.batch) {
      if (this.outboxStore) {
        try {
          const record = this._persistOutboxPayload(batchPayload);
          return {
            batchId: outboxBatchId(record.id),
            archiveFailed: true,
            persistentRetryAvailable: true,
            failureRecorded: true,
            warning: {
              message: created && created.message
                ? `${created.message}；已登记持久重试任务`
                : '无法建立存档批次，已登记持久重试任务'
            }
          };
        } catch (outboxError) {
          return {
            archiveFailed: true,
            persistentRetryAvailable: false,
            failureRecorded: false,
            warning: {
              message:
                `${created && created.message ? created.message : '无法建立存档批次'}；` +
                `持久重试任务登记失败：${
                  outboxError && outboxError.message ? outboxError.message : String(outboxError)
                }`
            }
          };
        }
      }
      return {
        archiveFailed: true,
        persistentRetryAvailable: false,
        failureRecorded: false,
        warning: { message: created && created.message ? created.message : '无法建立存档批次' }
      };
    }
    const batch = this._rememberBatch(created.batch);
    const attached = this._summarizeTrackedFiles(created, files);
    if (!filesHaveDurableArtifacts(files, created)) {
      const baseMessage = attached.warning && attached.warning.message
        ? attached.warning.message
        : '存档批次附件登记不完整';
      try {
        const record = this._persistOutboxPayload({ ...batchPayload, targetBatchId: batch.id });
        return {
          ...attached,
          batchId: outboxBatchId(record.id),
          batchNumber: batch.batchNumber,
          created: created.created,
          archiveFailed: true,
          persistentRetryAvailable: true,
          failureRecorded: true,
          warning: {
            ...(attached.warning || {}),
            message: `${baseMessage}；已登记持久重试任务`
          }
        };
      } catch (outboxError) {
        return {
          ...attached,
          batchId: batch.id,
          batchNumber: batch.batchNumber,
          created: created.created,
          archiveFailed: true,
          persistentRetryAvailable: false,
          failureRecorded: false,
          warning: {
            ...(attached.warning || {}),
            message:
              `${baseMessage}；持久重试任务登记失败：${
                outboxError && outboxError.message ? outboxError.message : String(outboxError)
              }`
          }
        };
      }
    }
    return {
      batchId: batch.id,
      batchNumber: batch.batchNumber,
      created: created.created,
      persistentRetryAvailable: true,
      failureRecorded: true,
      ...attached
    };
  }

  async appendTrackedFiles(payload = {}) {
    const outboxId = parseOutboxBatchId(payload.batchId);
    if (outboxId) {
      const files = (Array.isArray(payload.files) ? payload.files : []).map(
        (file) => this._trackedFilePayload(file, payload.sourceOperation)
      );
      try {
        this.outboxStore.append(outboxId, files);
        return {
          archiveFailed: true,
          persistentRetryAvailable: true,
          failureRecorded: true,
          warning: { message: '存档中心暂不可用，追加文件已登记持久重试任务' }
        };
      } catch (error) {
        return {
          archiveFailed: true,
          persistentRetryAvailable: false,
          failureRecorded: false,
          warning: {
            message: `存档持久重试任务追加失败：${
              error && error.message ? error.message : String(error)
            }`
          }
        };
      }
    }
    const numericBatchId = Number(payload.batchId);
    const ownedBatch = Number.isSafeInteger(numericBatchId) && numericBatchId > 0
      ? this.service.repository.getBatch(numericBatchId)
      : null;
    const resolvedBatchId = ownedBatch
      ? ownedBatch.id
      : await this.resolveBatchId(payload.batchId);
    if (!resolvedBatchId) {
      return {
        archiveFailed: true,
        warning: { message: '待追加的存档批次不存在' }
      };
    }
    const files = (Array.isArray(payload.files) ? payload.files : []).map(
      (file) => this._trackedFilePayload(file, payload.sourceOperation)
    );
    const appended = await this.service.appendFiles({
      batchId: resolvedBatchId,
      sourceOperation: payload.sourceOperation,
      files
    });
    const attached = this._summarizeTrackedFiles(appended, files);
    if (!filesHaveDurableArtifacts(files, appended)) {
      const batch = (appended && appended.batch)
        || this.service.repository.getBatch(resolvedBatchId);
      const baseMessage = attached.warning && attached.warning.message
        ? attached.warning.message
        : '存档批次附件登记不完整';
      if (!batch) {
        return {
          ...attached,
          archiveFailed: true,
          persistentRetryAvailable: false,
          failureRecorded: false,
          warning: {
            ...(attached.warning || {}),
            message: `${baseMessage}；无法读取正式批次，未能登记持久重试任务`
          }
        };
      }
      const retryPayload = this._batchPayload({
        moduleId: batch.moduleId,
        moduleCode: batch.moduleCode,
        moduleName: batch.moduleName,
        operationKey: batch.operationKey,
        sourceOperation: payload.sourceOperation,
        metadata: {
          ...(batch.metadata || {}),
          ...(payload.metadata || {})
        }
      }, files);
      retryPayload.targetBatchId = batch.id;
      try {
        this._persistOutboxPayload(retryPayload);
        return {
          ...attached,
          archiveFailed: true,
          persistentRetryAvailable: true,
          failureRecorded: true,
          warning: {
            ...(attached.warning || {}),
            message: `${baseMessage}；已登记持久重试任务`
          }
        };
      } catch (outboxError) {
        return {
          ...attached,
          archiveFailed: true,
          persistentRetryAvailable: false,
          failureRecorded: false,
          warning: {
            ...(attached.warning || {}),
            message:
              `${baseMessage}；持久重试任务登记失败：${
                outboxError && outboxError.message ? outboxError.message : String(outboxError)
              }`
          }
        };
      }
    }
    return {
      persistentRetryAvailable: true,
      failureRecorded: true,
      ...attached
    };
  }

  async resolveBatchId(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return null;
    if (this.batchNumberToId.has(text)) {
      const cachedId = this.batchNumberToId.get(text);
      const cached = this.service.repository.getVisibleBatch(cachedId);
      if (cached) return cached.id;
      this.batchNumberToId.delete(text);
    }

    const numeric = Number(text);
    if (Number.isSafeInteger(numeric) && numeric > 0) {
      const direct = this.service.repository.getVisibleBatch(numeric);
      if (direct) {
        this._rememberBatch(direct);
        return direct.id;
      }
    }

    const directByNumber = this.service.repository.getVisibleBatchByNumber(text);
    if (directByNumber) {
      this._rememberBatch(directByNumber);
      return directByNumber.id;
    }
    return null;
  }

  _mapBatch(batch) {
    this._rememberBatch(batch);
    const capability = this._retryCapability(batch);
    const sanitized = publicBatch(batch);
    const { artifacts: _artifacts, ...visibleBatch } = sanitized;
    return {
      ...visibleBatch,
      batchId: batch.batchNumber,
      internalId: batch.id,
      ...capability,
      rerunHint: capability.requiresBusinessRerun === true && batch.moduleId === 'toolbox'
        ? '请从工具箱重新执行'
        : '',
      warningMessage: batch.lastErrorMessage || batch.failureMessage || ''
    };
  }

  _mapArtifact(artifact) {
    const rawArtifact = this.service.repository.getArtifact(Number(artifact && artifact.id));
    const visibleArtifact = publicArtifact(artifact) || {};
    const visibleMetadata = visibleArtifact.metadata || {};
    return {
      ...visibleArtifact,
      metadata: visibleMetadata,
      role: visibleMetadata.displayRole || visibleArtifact.role,
      fileRefId: artifact.id,
      fileName: artifact.originalName,
      direction: artifact.direction === 'output' ? '输出' : '输入',
      sizeBytes: artifact.blob ? artifact.blob.sizeBytes : 0,
      archiveStatus: artifact.status,
      errorMessage: artifact.lastErrorMessage || '',
      canSelectReplacementSource: artifact.lastErrorCode === 'ARCHIVE_SOURCE_CHANGED'
        && artifactSupportsReplacementRetry(rawArtifact)
    };
  }

  _failedArtifacts(batchId) {
    const repository = this.service && this.service.repository;
    if (!repository || typeof repository.listFailedArtifacts !== 'function') return [];
    return repository.listFailedArtifacts(Number(batchId));
  }

  _retryCapability(batch) {
    const failedArtifacts = this._failedArtifacts(batch && batch.id);
    const failedCount = Math.max(
      Number(batch && batch.failedArtifactCount) || 0,
      failedArtifacts.length
    );
    const outputNotProduced = failedArtifacts.some(
      (artifact) => artifact.lastErrorCode === 'ARCHIVE_OUTPUT_NOT_PRODUCED'
    ) || batch && batch.lastErrorCode === 'ARCHIVE_OUTPUT_NOT_PRODUCED';
    const businessFailedWithoutArchiveFailure = batch
      && batch.taskStatus === 'failed'
      && failedCount === 0;
    if (outputNotProduced || businessFailedWithoutArchiveFailure) {
      return {
        canRetry: false,
        retryMode: 'rerun-business',
        requiresBusinessRerun: true
      };
    }
    if (failedCount === 0) {
      return {
        canRetry: false,
        retryMode: 'none',
        requiresBusinessRerun: false
      };
    }

    const sourceChangedArtifacts = failedArtifacts.filter(
      (artifact) => artifact.lastErrorCode === 'ARCHIVE_SOURCE_CHANGED'
    );
    const fallbackSourceChanged = sourceChangedArtifacts.length === 0
      && batch && batch.lastErrorCode === 'ARCHIVE_SOURCE_CHANGED';
    const unsupportedSourceChanged = sourceChangedArtifacts.some(
      (artifact) => !artifactSupportsReplacementRetry(artifact)
    );
    if (fallbackSourceChanged || unsupportedSourceChanged) {
      return {
        canRetry: false,
        retryMode: 'rerun-business',
        requiresBusinessRerun: true
      };
    }
    if (sourceChangedArtifacts.length > 0) {
      return {
        canRetry: true,
        retryMode: 'select-source',
        requiresBusinessRerun: false
      };
    }
    return {
      canRetry: true,
      retryMode: 'same-source',
      requiresBusinessRerun: false
    };
  }

  async listBatches(filters = {}) {
    const batchNumber = String(filters.batchId || filters.batchNumber || '').trim().toUpperCase();
    const serviceFilters = {
      localDate: filters.date || filters.localDate || '',
      moduleId: filters.moduleId || '',
      batchNumberContains: batchNumber,
      limit: 1000
    };
    const result = await this.service.listBatches(serviceFilters);
    if (!result || result.ok === false) return publicFailure(result, '存档批次加载失败');
    const batches = (result.batches || [])
      .filter((batch) => !batchNumber || String(batch.batchNumber).toUpperCase().includes(batchNumber))
      .map((batch) => this._mapBatch(batch));
    return { status: 'success', batches };
  }

  async getBatch(batchNumberOrId) {
    const batchId = await this.resolveBatchId(batchNumberOrId);
    if (!batchId) return publicFailure(null, '存档批次不存在');
    const result = await this.service.getBatch(batchId);
    if (!result || result.ok === false || !result.batch) {
      return publicFailure(result, '存档批次加载失败');
    }
    const batch = this._mapBatch(result.batch);
    return {
      status: 'success',
      batch: {
        ...batch,
        files: (result.batch.artifacts || []).map((artifact) => this._mapArtifact(artifact))
      }
    };
  }

  async setLocked(batchNumberOrId, locked) {
    const maintenance = this._storageMaintenanceFailure('修改批次锁定状态');
    if (maintenance) return maintenance;
    const batchId = await this.resolveBatchId(batchNumberOrId);
    if (!batchId) return publicFailure(null, '存档批次不存在');
    const result = await this.service.setLocked(batchId, locked === true);
    if (!result || result.ok === false) return publicFailure(result, '批次锁定状态修改失败');
    return { status: 'success', batch: this._mapBatch(result.batch) };
  }

  _deleteOwnerInventory(batch) {
    const records = this.outboxStore ? this.outboxStore.list() : [];
    if (!Array.isArray(records)) throw new TypeError('终态通知清单格式非法');
    for (const record of records) {
      const payload = record && record.payload;
      if (!payload || typeof payload !== 'object') throw new TypeError('终态通知损坏');
      const owner = payload.owner
        ? freezePersistedTaskOwner(payload.owner, { required: true })
        : null;
      const context = owner && (owner.batchContext || owner.operationContext);
      const moduleId = String(context && context.moduleId || payload.moduleId || '');
      const operationKey = String(context && context.operationKey || payload.operationKey || '');
      const targetBatchId = Number(context && context.batchId || payload.targetBatchId);
      const sameBatch = targetBatchId === Number(batch.id);
      const sameOperation = operationKey && operationKey === String(batch.operationKey || '')
        && moduleId === String(batch.moduleId || '');
      const sameTask = context && context.taskRunId === batch.taskRunId;
      // 无法验证 owner 归属时不把损坏/缺失身份当作空清单。
      const ambiguous = !moduleId || !operationKey
        || (moduleId === batch.moduleId && !Number.isSafeInteger(targetBatchId)
          && !(context && context.taskRunId) && !this.service.repository.getOperationIssuance(
            moduleId, operationKey
          ));
      if (sameBatch || sameOperation || sameTask || ambiguous) {
        const error = new Error('该批次的任务终态或恢复通知尚未收口，请等待原任务恢复完成后重试');
        error.code = 'ARCHIVE_DELETE_OWNER_PENDING';
        throw error;
      }
    }
    const repository = this.service.repository;
    const taskRun = batch.taskRunId && repository.getTaskRun(batch.taskRunId);
    // v3.2.26（spec D6，🔴 资金红线）：后端已清空的模块（平盘）没有原任务恢复入口，也没有业务后处理可等，
    //   其已结束批次到期清理时不再要求收口凭证。只放宽这一项：上面的终态通知命中检查照常生效，
    //   Task Run 仍在进行中的批次照常要求凭证（即不删除）。
    const backendResetSettled = Boolean(taskRun) && isBackendResetModuleId(batch.moduleId)
      && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(taskRun.status);
    if (taskRun && !backendResetSettled) {
      const owner = freezePersistedTaskOwner({ version: 1, kind: 'file-batch', batchContext: {
        batchId: batch.id, batchNumber: batch.batchNumber,
        taskRunId: batch.taskRunId, taskKey: batch.taskKey, moduleId: batch.moduleId,
        parentRunId: batch.parentRunId, operationKey: batch.operationKey
      } }, { required: true });
      const proof = typeof repository.getOwnerTerminalCompletion === 'function'
        ? repository.getOwnerTerminalCompletion(owner)
        : null;
      if (!proof || proof.archiveInstanceId !== repository.getArchiveInstanceId()
          || proof.terminalStatus !== taskRun.status) {
        const error = new Error('该批次缺少原任务及后处理的完整收口凭证，请先由原任务恢复入口完成收口');
        error.code = 'ARCHIVE_DELETE_OWNER_COMPLETION_REQUIRED';
        throw error;
      }
    }
    return crypto.createHash('sha256').update(stableSerialize(records)).digest('hex');
  }

  async _assertDeleteAdmission(batch, options = {}) {
    if (this.storageRootManager && typeof this.storageRootManager.assertDeleteAllowed === 'function') {
      await this.storageRootManager.assertDeleteAllowed(options);
    } else {
      const maintenance = this._storageMaintenanceFailure('永久删除批次');
      if (maintenance) {
        const error = new Error(maintenance.message);
        error.code = maintenance.code;
        throw error;
      }
    }
    if (this.getProtectedInterruptedTaskBatchIds) {
      const inventory = await this.getProtectedInterruptedTaskBatchIds();
      const ids = Array.isArray(inventory) ? inventory : inventory && inventory.batchIds;
      if (!Array.isArray(ids) || inventory.sweepUnsafe === true
          || ids.some((id) => Number(id) === Number(batch.id))
          || (Array.isArray(inventory.taskRunIds) && inventory.taskRunIds.includes(batch.taskRunId))) {
        const error = new Error('该批次仍有任务恢复责任，或恢复清单当前不可验证');
        error.code = 'ARCHIVE_DELETE_OWNER_PENDING';
        throw error;
      }
    }
    return this._deleteOwnerInventory(batch);
  }

  async prepareDeleteBatch(batchNumberOrId, caller = {}) {
    try {
      const batchId = await this.resolveBatchId(batchNumberOrId);
      if (!batchId) return publicFailure(null, '存档批次不存在');
      const batch = this.service.repository.getBatch(batchId);
      await this._assertDeleteAdmission(batch);
      const prepared = await this.service.prepareDeleteBatch(batchId);
      if (!prepared || prepared.ok !== true) return publicFailure(prepared, '删除预检失败');
      const inventoryRevision = await this._assertDeleteAdmission(batch);
      const confirmationToken = crypto.randomUUID();
      const now = Date.now();
      for (const [token, entry] of this.deleteConfirmations) {
        if (entry.expiresAt < now) this.deleteConfirmations.delete(token);
      }
      if (this.deleteConfirmations.size >= 512) this.deleteConfirmations.delete(this.deleteConfirmations.keys().next().value);
      this.deleteConfirmations.set(confirmationToken, {
        batchId,
        batchNumber: batch.batchNumber,
        requestId: String(batchNumberOrId),
        callerId: String(caller.senderId || 'internal'),
        revision: prepared.revision,
        archiveInstanceId: prepared.archiveInstanceId,
        inventoryRevision,
        expiresAt: now + 5 * 60 * 1000,
        resultPromise: null
      });
      return {
        status: 'success', ok: true, confirmationToken,
        batchNumber: batch.batchNumber,
        summary: prepared.summary,
        sourcePolicy: 'managed-only'
      };
    } catch (error) {
      return publicFailure({ code: error.code || 'ARCHIVE_DELETE_PREFLIGHT_FAILED', message: error.message }, '删除预检失败');
    }
  }

  runDeleteWithOwnerGuard(batchId, operation, options = {}) {
    const execute = async () => {
      try {
        const batch = this.service.repository.getBatch(batchId);
        if (!batch) return { ok: false, code: 'ARCHIVE_BATCH_NOT_FOUND', message: '存档批次不存在' };
        const inventoryRevision = await this._assertDeleteAdmission(batch, options);
        this.activeDeleteBatchIds.add(Number(batchId));
        return await operation({
          ownerProof: { inventoryRevision },
          assertOwnerReady: () => this._deleteOwnerInventory(batch)
        });
      } catch (error) {
        return { ok: false, code: error.code || 'ARCHIVE_DELETE_OWNER_PENDING', message: error.message };
      } finally {
        this.activeDeleteBatchIds.delete(Number(batchId));
      }
    };
    const run = this.outboxFlushTail.then(execute, execute);
    this.outboxFlushTail = run.catch(() => undefined);
    return run;
  }

  _mapDeleteResult(result) {
    const complete = result && result.ok === true
      && result.metadataDeleted === true && result.fullyDeleted === true;
    if (!complete && !(result && result.metadataDeleted === true)) {
      return { ...publicFailure(result, '永久删除存档批次失败'), ok: false, fullyDeleted: false };
    }
    return {
      status: complete ? 'success' : 'partial',
      ok: complete,
      metadataDeleted: true,
      fullyDeleted: complete,
      deletionId: result.deletionId,
      cleanupJobId: result.cleanupJobId,
      summary: result.summary,
      message: complete ? '存档批次已永久删除'
        : '批次记录已删除，但仍有文件清理未完成；请在待完成删除中查看原因并重试',
      failures: Array.isArray(result.failures) ? result.failures : []
    };
  }

  async deleteBatch(batchNumberOrId, confirmationToken, caller = {}) {
    const maintenance = this._storageMaintenanceFailure('永久删除批次');
    if (maintenance) return maintenance;
    const entry = this.deleteConfirmations.get(String(confirmationToken || ''));
    if (!entry || entry.callerId !== String(caller.senderId || 'internal')
        || ![String(entry.batchId), entry.batchNumber, entry.requestId].includes(String(batchNumberOrId))
        || (!entry.resultPromise && entry.expiresAt < Date.now())) {
      return { ...publicFailure({ code: 'ARCHIVE_DELETE_CONFIRMATION_EXPIRED',
        message: '删除确认已失效，请重新预检并确认' }), ok: false, fullyDeleted: false };
    }
    if (entry.resultPromise) return entry.resultPromise;
    const execute = async () => {
      try {
        const batch = this.service.repository.getBatch(entry.batchId);
        if (!batch) return publicFailure(null, '存档批次不存在，请刷新待完成删除');
        const inventoryRevision = await this._assertDeleteAdmission(batch);
        if (inventoryRevision !== entry.inventoryRevision) {
          return publicFailure({ code: 'ARCHIVE_DELETE_CONFIRMATION_EXPIRED',
            message: '任务状态已变化，请重新预检并确认' });
        }
        this.activeDeleteBatchIds.add(entry.batchId);
        const result = await this.service.deleteBatch(entry.batchId, {
          expectedRevision: entry.revision,
          origin: 'manual',
          ownerProof: { inventoryRevision, archiveInstanceId: entry.archiveInstanceId },
          assertOwnerReady: () => this._deleteOwnerInventory(batch)
        });
        if (result && result.metadataDeleted === true) {
          for (const [number, mappedId] of this.batchNumberToId) {
            if (mappedId === entry.batchId) this.batchNumberToId.delete(number);
          }
        }
        return this._mapDeleteResult(result);
      } catch (error) {
        return { ...publicFailure({ code: error.code, message: error.message }, '永久删除失败'), ok: false, fullyDeleted: false };
      } finally {
        this.activeDeleteBatchIds.delete(entry.batchId);
      }
    };
    const run = this.outboxFlushTail.then(execute, execute);
    this.outboxFlushTail = run.catch(() => undefined);
    entry.resultPromise = run;
    return run;
  }

  async listDeleteCleanupJobs() {
    const result = await this.service.listDeleteCleanupJobs();
    if (!result || result.ok !== true) return publicFailure(result, '待完成删除加载失败');
    return { status: 'success', jobs: result.jobs || [] };
  }

  async retryDeleteCleanupJob(cleanupJobId) {
    const execute = async () => {
      try {
        return this._mapDeleteResult(await this.service.retryDeleteCleanupJob(cleanupJobId));
      } catch (error) {
        return publicFailure({ code: error.code, message: error.message }, '重试删除失败');
      }
    };
    const run = this.outboxFlushTail.then(execute, execute);
    this.outboxFlushTail = run.catch(() => undefined);
    return run;
  }

  async selectRetrySources(batchNumberOrId) {
    const maintenance = this._storageMaintenanceFailure('选择重试文件');
    if (maintenance) return maintenance;
    const batchId = await this.resolveBatchId(batchNumberOrId);
    if (!batchId) return publicFailure(null, '存档批次不存在');
    const batch = this.service.repository.getBatch(batchId);
    const capability = this._retryCapability(batch);
    if (capability.retryMode !== 'select-source') {
      return publicFailure(null, capability.requiresBusinessRerun
        ? '该批次缺少业务内容摘要，需要重新运行业务'
        : '该批次不需要选择原文件');
    }
    if (typeof this.showOpenDialog !== 'function') {
      return publicFailure(null, '选择原文件服务暂不可用');
    }

    const artifacts = this._failedArtifacts(batchId).filter((artifact) => (
      artifact.lastErrorCode === 'ARCHIVE_SOURCE_CHANGED'
      && artifactSupportsReplacementRetry(artifact)
    ));
    const sourcePaths = {};
    for (let index = 0; index < artifacts.length; index += 1) {
      const artifact = artifacts[index];
      const extension = path.extname(artifact.originalName).replace(/^\./, '').toLowerCase();
      const selected = await this.showOpenDialog({
        title: `选择“${artifact.originalName}”原文件`,
        buttonLabel: '选择原文件',
        properties: ['openFile'],
        filters: extension
          ? [{ name: extension.toUpperCase(), extensions: [extension] }]
          : undefined
      });
      if (!selected || selected.canceled || !selected.filePaths || !selected.filePaths[0]) {
        return { status: 'cancelled' };
      }
      sourcePaths[artifact.id] = path.resolve(String(selected.filePaths[0]));
    }
    return { status: 'success', sourcePaths, selectedCount: artifacts.length };
  }

  _validatedRetrySourcePaths(batch, sourcePaths) {
    const capability = this._retryCapability(batch);
    if (!capability.canRetry) {
      return {
        error: capability.requiresBusinessRerun
          ? '该批次缺少业务内容摘要，需要重新运行业务'
          : '该批次没有可重试文件'
      };
    }
    const supplied = sourcePaths == null ? {} : sourcePaths;
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) {
      return { error: '重试文件参数无效' };
    }
    const replacementArtifacts = this._failedArtifacts(batch.id).filter((artifact) => (
      artifact.lastErrorCode === 'ARCHIVE_SOURCE_CHANGED'
      && artifactSupportsReplacementRetry(artifact)
    ));
    const allowedIds = new Set(replacementArtifacts.map((artifact) => String(artifact.id)));
    const normalized = {};
    for (const [artifactId, filePath] of Object.entries(supplied)) {
      if (!allowedIds.has(String(artifactId))
          || typeof filePath !== 'string'
          || filePath.trim() === '') {
        return { error: '重试文件参数无效' };
      }
      normalized[artifactId] = path.resolve(filePath);
    }
    if (capability.retryMode === 'same-source' && Object.keys(normalized).length > 0) {
      return { error: '普通存档重试不接受替代文件' };
    }
    if (capability.retryMode === 'select-source'
        && replacementArtifacts.some((artifact) => !normalized[artifact.id])) {
      return { error: '请先为全部失败文件选择原文件' };
    }
    return { sourcePaths: normalized };
  }

  async retryBatch(batchNumberOrId, sourcePaths = null) {
    const maintenance = this._storageMaintenanceFailure('重试存档');
    if (maintenance) return maintenance;
    const batchId = await this.resolveBatchId(batchNumberOrId);
    if (!batchId) return publicFailure(null, '存档批次不存在');
    const batch = this.service.repository.getBatch(batchId);
    const validated = this._validatedRetrySourcePaths(batch, sourcePaths);
    if (validated.error) return publicFailure(null, validated.error);
    const result = await this.service.retryBatch(batchId, {
      sourcePaths: validated.sourcePaths
    });
    if (!result || result.ok === false) {
      const failed = result && Array.isArray(result.results)
        ? result.results.find((item) => item && item.ok === false)
        : null;
      if (failed && failed.code === 'ARCHIVE_SOURCE_CHANGED'
          && Object.keys(validated.sourcePaths).length > 0) {
        return publicRetryFailure(result, {
          code: failed.code,
          message: '所选文件与业务处理时的原始内容不一致，请重新选择正确文件'
        }, '重试存档失败');
      }
      return publicRetryFailure(result, failed || result, '重试存档失败');
    }
    return {
      status: 'success',
      message: '失败文件已重新存档',
      batch: this._mapBatch(result.batch),
      attempted: Number(result.attempted) || 0,
      succeeded: Number(result.succeeded) || 0,
      failed: Number(result.failed) || 0
    };
  }

  // v3.2.20：公共附件入口按附件编号访问，须与批次可见性一致：已下线模块的附件不可打开或另存（内部恢复、清理仍走原始查询）。
  // v3.2.26：后端清空的平盘批次同样隐藏（存档隐藏 = 已下线 + 后端清空）。
  _retiredArtifactFailure(fileRefId) {
    let batch = null;
    try {
      const artifact = this.service.repository.getArtifact(Number(fileRefId));
      batch = artifact ? this.service.repository.getBatch(artifact.batchId) : null;
    } catch (_error) {
      return null; // 编号非法等情况交由原入口按既有方式报错。
    }
    return batch && isArchiveHiddenModuleId(batch.moduleId) ? publicFailure(null, '存档文件不存在') : null;
  }

  async openFile(fileRefId) {
    const maintenance = this._storageMaintenanceFailure('打开存档文件');
    if (maintenance) return maintenance;
    const retired = this._retiredArtifactFailure(fileRefId);
    if (retired) return retired;
    const result = await this.service.openReadonlyCopy(Number(fileRefId));
    if (!result || result.ok === false) return publicFailure(result, '打开只读副本失败');
    return { status: 'success', message: '已打开只读副本' };
  }

  async saveAs(fileRefId) {
    const maintenance = this._storageMaintenanceFailure('另存存档文件');
    if (maintenance) return maintenance;
    const retired = this._retiredArtifactFailure(fileRefId);
    if (retired) return retired;
    const artifact = this.service.repository.getArtifact(Number(fileRefId));
    if (!artifact) return publicFailure(null, '存档文件不存在');
    if (typeof this.showSaveDialog !== 'function') {
      return publicFailure(null, '另存为服务暂不可用');
    }
    const extension = path.extname(artifact.originalName).replace(/^\./, '');
    const selected = await this.showSaveDialog({
      title: '另存存档文件',
      defaultPath: artifact.originalName,
      filters: extension ? [{ name: extension.toUpperCase(), extensions: [extension] }] : undefined
    });
    if (!selected || selected.canceled || !selected.filePath) return { status: 'cancelled' };
    const result = await this.service.saveAs(Number(fileRefId), selected.filePath);
    if (!result || result.ok === false) {
      const failure = publicFailure(result, '另存存档文件失败');
      if (result && result.recoveryPath) {
        return {
          ...failure,
          recoveryPath: result.recoveryPath,
          message: `${failure.message}；原目标备份保留在：${result.recoveryPath}`
        };
      }
      return failure;
    }
    return { status: 'success', message: '已完成另存为', filePath: result.filePath };
  }

  getSettings() {
    return {
      status: 'success',
      settings: {
        retentionDays: this.getRetentionDays(),
        retentionDaysByModule: readRetentionDaysByModule(this.database),
        retentionModules: listVisibleArchiveScopes(),
        storageRoot: this.storageRootManager
          ? this.storageRootManager.getCurrentRoot()
          : this.service.rootDir,
        storageMigration: this.storageRootManager
          ? this.storageRootManager.getMigrationState()
          : { status: 'idle', phase: '', processed: 0, total: 0 }
      }
    };
  }

  async changeStorageLocation() {
    if (!this.storageRootManager) {
      return publicFailure(null, '存档位置变更服务暂不可用');
    }
    return this.storageRootManager.changeStorageLocation();
  }

  setRetentionDays(value) {
    const retentionDays = value === null ? null : Number(value);
    if (retentionDays !== null && !ALLOWED_RETENTION_DAYS.has(retentionDays)) {
      return publicFailure(null, '保留期限仅支持 15、30、60、90、180、365 天或永久');
    }
    this.database.setSetting(
      ARCHIVE_RETENTION_SETTING_KEY,
      retentionDays === null ? 'permanent' : String(retentionDays)
    );
    return { status: 'success', settings: { retentionDays } };
  }

  setModuleRetentionDays(payload) {
    try {
      setModuleRetentionDays(this.database, payload);
      return this.getSettings();
    } catch (error) {
      return publicFailure({ message: error.message }, '模块保留期限保存失败');
    }
  }

  async getStats() {
    const [result, latestResult] = await Promise.all([
      this.service.getStats(),
      this.service.getLatestBatch()
    ]);
    if (!result || result.ok === false) return publicFailure(result, '存储统计加载失败');
    if (!latestResult || latestResult.ok === false) {
      return publicFailure(latestResult, '最新批次加载失败');
    }
    const stats = result.stats || {};
    const latest = latestResult.latestBatch || null;
    return {
      status: 'success',
      stats: {
        storagePath: this.storageRootManager
          ? this.storageRootManager.getCurrentRoot()
          : this.service.rootDir,
        fileTotalBytes: Number(stats.logicalBytes) || 0,
        runCount: Number(stats.batchCount) || 0,
        latestBatchNumber: latest ? latest.batchNumber : '',
        latestBatchId: latest ? latest.batchId : null,
        latestBatchStatus: latest ? latest.taskStatus : null,
        migrationStatus: this.storageRootManager
          ? this.storageRootManager.getMigrationState()
          : { status: 'idle', phase: '', processed: 0, total: 0 }
      }
    };
  }

  _emitEntryMaintenance(eventName, payload = {}) {
    if (!this.onEntryMaintenanceEvent) return;
    try { this.onEntryMaintenanceEvent(eventName, payload); } catch (_error) {}
  }

  _assertRetentionGate() {
    if (!this.startupVccGateSucceeded) {
      const error = new Error('本进程启动 VCC 安全门禁未完成');
      error.code = 'ARCHIVE_RETENTION_VCC_GATE_UNAVAILABLE';
      throw error;
    }
    if (this.outboxStore) {
      // v3.2.20：已下线模块原样保留的 outbox 通知留给回退旧版，不阻止其余模块的到期清理。
      const records = this.outboxStore.list().filter((record) => {
        const payload = record && record.payload ? record.payload : {};
        let owner = null;
        try {
          owner = payload.owner ? freezePersistedTaskOwner(payload.owner, { required: true }) : null;
        } catch (_error) {
          return true;
        }
        return !isRetiredOutboxRecord(payload, owner);
      });
      if (records.length > 0) {
        const error = new Error('存档 outbox owner intent 尚未收口');
        error.code = 'ARCHIVE_RETENTION_OUTBOX_PENDING';
        throw error;
      }
    }
    const gate = this.service.repository.getEntryMaintenanceGateState();
    if (gate.activeBatchCount > 0
        || gate.activeTaskRunCount > 0
        || gate.pendingArtifactCount > 0) {
      const error = new Error('存档任务仍在活动，已停止到期删除');
      error.code = 'ARCHIVE_RETENTION_ACTIVE_TASK';
      throw error;
    }
    return gate;
  }

  startEntryMaintenance(visitIdValue) {
    const visitId = String(visitIdValue || '').trim();
    if (!visitId) {
      return publicFailure({
        code: 'ARCHIVE_ENTRY_VISIT_REQUIRED',
        message: '存档中心访问标识不可为空'
      }, '存档维护启动失败');
    }
    if (this.entryMaintenance.status === 'running') {
      return { ok: true, status: 'running', attemptId: this.entryMaintenance.attemptId };
    }
    if (this.entryMaintenance.status === 'succeeded') {
      return { ok: true, status: 'complete', attemptId: this.entryMaintenance.attemptId };
    }
    if (this.entryMaintenance.status === 'failed'
        && this.entryMaintenance.visitId === visitId) {
      return {
        ok: true,
        status: 'complete',
        attemptId: this.entryMaintenance.attemptId,
        failed: true
      };
    }
    const attemptId = crypto.randomUUID();
    this.entryMaintenance = {
      status: 'running',
      attemptId,
      visitId,
      startedAt: new Date().toISOString(),
      lastErrorCode: ''
    };
    this.entryMaintenancePromise = new Promise((resolve) => setImmediate(resolve))
      .then(() => this._runEntryMaintenance(attemptId))
      .finally(() => { this.entryMaintenancePromise = null; });
    return { ok: true, status: 'started', attemptId };
  }

  async _runEntryMaintenance(attemptId) {
    let entryLeaseOwnerToken = '';
    const progress = (phase, value = {}) => {
      this._emitEntryMaintenance('progress', {
        attemptId,
        phase,
        processed: Number(value.processed) || 0,
        remaining: Number(value.remaining) || 0,
        status: 'running'
      });
    };
    const phaseResults = new Map();
    const phases = [
      ['cleanup-journal', async () => {
        const migration = this.storageRootManager
          ? await this.storageRootManager.resumeDeferredCleanup({
              ownerToken: entryLeaseOwnerToken
            })
          : { ok: true, status: 'complete', processed: 0 };
        if (migration && migration.ok === false) throw Object.assign(
          new Error(migration.message || '迁移清理未完成'),
          { code: migration.code || 'ARCHIVE_STORAGE_CLEANUP_PENDING' }
        );
        return migration;
      }],
      ['blob-metadata', () => this.service.runBlobMetadataMaintenance({
        onProgress: (value) => progress('blob-metadata', value)
      })],
      ['artifact-metadata', () => this.service.runArtifactMetadataMaintenance({
        onProgress: (value) => progress('artifact-metadata', value)
      })],
      ['retention', async () => {
        this._assertRetentionGate();
        return typeof this.service.runRetentionMaintenance === 'function'
          ? this.service.runRetentionMaintenance({
              ownerToken: entryLeaseOwnerToken,
              onProgress: (value) => progress('retention', value)
            })
          : this.service.cleanupExpired({ ownerToken: entryLeaseOwnerToken });
      }],
      ['owned-orphans', () => this.service.runOwnedOrphanCleanup()],
      ['layout-materialization', () => this.service.runLayoutMaterializationMaintenance({
        onProgress: (value) => progress('layout-materialization', value)
      })],
      ['historical-health-scan', () => this.service.runHistoricalHealthScan()],
      ['noncritical-ownership-scan', () => (
        this.storageRootManager
          ? this.storageRootManager.runNoncriticalOwnershipScan()
          : Promise.resolve({ status: 'complete', processed: 0, remaining: 0 })
      )]
    ];
    let entryLeaseAcquired = false;
    try {
      if (this.storageRootManager
          && typeof this.storageRootManager.beginEntryMaintenance === 'function') {
        const lease = await this.storageRootManager.beginEntryMaintenance();
        if (!lease || lease.acquired !== true) {
          const error = new Error('存档位置或数据库维护正在进行');
          error.code = 'ARCHIVE_STORAGE_MAINTENANCE';
          throw error;
        }
        entryLeaseAcquired = true;
        entryLeaseOwnerToken = String(lease.ownerToken || '');
      }
      for (const [phase, run] of phases) {
        progress(phase);
        const result = await run();
        const resultStatus = String(result && result.status || '').toLowerCase();
        const incompleteStatus = [
          'failed',
          'incomplete',
          'partial',
          'paused',
          'pending',
          'running',
          'cleanup-pending'
        ].includes(resultStatus);
        if (result && (result.ok === false || incompleteStatus)) {
          const error = new Error(result.message || `存档维护阶段失败：${phase}`);
          error.code = result.code
            || result.lastErrorCode
            || 'ARCHIVE_ENTRY_MAINTENANCE_FAILED';
          throw error;
        }
        phaseResults.set(phase, result || {});
        progress(phase, result || {});
        await new Promise((resolve) => setImmediate(resolve));
      }
      this.entryMaintenance = { ...this.entryMaintenance, status: 'succeeded' };
      this._emitEntryMaintenance('completed', {
        attemptId,
        status: 'complete',
        deletedBatchIds: Array.isArray(phaseResults.get('retention')?.deletedBatchIds)
          ? phaseResults.get('retention').deletedBatchIds
          : []
      });
      return { ok: true, status: 'complete', attemptId };
    } catch (error) {
      const code = String(error && error.code || 'ARCHIVE_ENTRY_MAINTENANCE_FAILED');
      this.entryMaintenance = { ...this.entryMaintenance, status: 'failed', lastErrorCode: code };
      this._emitEntryMaintenance('failed', { attemptId, status: 'failed', errorCode: code });
      return { ok: false, status: 'failed', attemptId, errorCode: code };
    } finally {
      if (entryLeaseAcquired
          && this.storageRootManager
          && typeof this.storageRootManager.endEntryMaintenance === 'function') {
        await this.storageRootManager.endEntryMaintenance(entryLeaseOwnerToken);
      }
    }
  }
}

function createArchiveCenterController(options) {
  return new ArchiveCenterController(options);
}

module.exports = {
  STARTUP_DEFERRED_MAINTENANCE,
  ALLOWED_RETENTION_DAYS,
  ARCHIVE_RETENTION_SETTING_KEY,
  ARCHIVE_TEMPLATE_EXCLUSIONS_SETTING_KEY,
  ArchiveCenterController,
  DEFAULT_RETENTION_DAYS,
  createArchiveCenterController,
  parseRetentionDays
};
