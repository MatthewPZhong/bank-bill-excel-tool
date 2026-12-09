'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { reportStartupFailure } = require('../../../src/backend/startup-failure');
const { DatabaseSync } = require('node:sqlite');

const {
  ARCHIVE_RETENTION_SETTING_KEY,
  ARCHIVE_TEMPLATE_EXCLUSIONS_SETTING_KEY
} = require('../../../src/main-process/archive-center/controller');
const { createArchiveControllerWithRoutes: createArchiveCenterController } = require('../../helpers/archive-terminal-routes');
const {
  createArchiveOutboxStore
} = require('../../../src/main-process/archive-center/outbox-store');
const {
  ARCHIVE_MODULE_RETENTION_SETTING_KEY
} = require('../../../src/main-process/archive-center/retention-policy');
const {
  listVisibleArchiveScopes
} = require('../../../src/main-process/archive-center/module-scope-registry');
const {
  createArchiveService
} = require('../../../src/main-process/archive-center/archive-service');
const {
  createArchiveRepository
} = require('../../../src/backend/database/archive-repository');
const {
  createRetiredTerminalRouteRegistrations
} = require('../../../src/main-process/archive-center/retired-terminal-routes');

function createHarness(options = {}) {
  const settings = new Map(options.initialSettings || []);
  const batches = [];
  const artifacts = new Map();
  const templates = [{ id: 1, name: 'DBS' }, { id: 2, name: 'BOC' }];
  const database = {
    getSetting: (key) => settings.get(key) || null,
    setSetting: (key, value) => settings.set(key, value),
    listTemplates: () => templates
  };
  const repository = {
    getBatch: (id) => batches.find((batch) => batch.id === Number(id)) || null,
    getVisibleBatch: (id) => {
      const batch = batches.find((item) => item.id === Number(id)) || null;
      return batch && [...artifacts.values()].some((artifact) => artifact.batchId === batch.id)
        ? batch
        : null;
    },
    getVisibleBatchByNumber: (batchNumber) => {
      const batch = batches.find((item) => item.batchNumber === String(batchNumber)) || null;
      return batch && [...artifacts.values()].some((artifact) => artifact.batchId === batch.id)
        ? batch
        : null;
    },
    getArtifact: (id) => artifacts.get(Number(id)) || null,
    getTaskRun: (taskRunId) => typeof options.getTaskRun === 'function'
      ? options.getTaskRun(taskRunId)
      : null,
    listArtifacts: (batchId) => [...artifacts.values()].filter(
      (artifact) => artifact.batchId === Number(batchId)
    ),
    getOperationIssuance: () => null,
    listFailedArtifacts: (batchId) => [...artifacts.values()].filter((artifact) => (
      artifact.batchId === Number(batchId) && artifact.status === 'failed'
    )),
    getEntryMaintenanceGateState: () => ({
      activeBatchCount: 0,
      activeTaskRunCount: 0,
      pendingArtifactCount: 0,
      holdCount: 0
    })
  };
  const service = {
    rootDir: '/tmp/archive-center',
    repository,
    async initialize() { return { ok: true, available: true }; },
    async replayFlowBindIntents() { return { ok: true, replayed: 0, remaining: 0 }; },
    async replayTaskFlowBindIntents() { return { ok: true, replayed: 0, remaining: 0 }; },
    async markInterruptedTasks() { return { ok: true, taskCount: 0, batchIds: [] }; },
    async recoverStartupSafety() { return { ok: true, status: 'complete' }; },
    async reconcileStartup() { return { ok: true, status: 'complete' }; },
    async cleanupExpired() { return { ok: true }; },
    async runBlobMetadataMaintenance() { return { ok: true, processed: 0, remaining: 0 }; },
    async runArtifactMetadataMaintenance() { return { ok: true, processed: 0, remaining: 0 }; },
    async runOwnedOrphanCleanup() { return { ok: true, processed: 0, remaining: 0 }; },
    async runLayoutMaterializationMaintenance() { return { ok: true, processed: 0, remaining: 0 }; },
    async runHistoricalHealthScan() { return { ok: true, processed: 0, remaining: 0 }; },
    resumeBackgroundMaterialization() {},
    async createBatch(payload) {
      const batch = {
        id: batches.length + 1,
        batchNumber: `${payload.moduleCode}-20260720-001`,
        moduleId: payload.moduleId,
        moduleCode: payload.moduleCode,
        moduleName: payload.moduleName,
        taskRunId: 'private-task-run',
        taskKey: 'private-task-key',
        parentRunId: 'private-parent-run',
        operationKey: payload.operationKey,
        metadata: payload.metadata,
        archiveStatus: 'complete',
        failedArtifactCount: 0
      };
      batches.push(batch);
      const results = [];
      for (const file of Array.isArray(payload.files) ? payload.files : []) {
        results.push(await this.attachFile(batch.id, file));
      }
      return { ok: results.every((result) => result.ok), created: true, batch, results };
    },
    async attachFile(batchId, payload) {
      const id = artifacts.size + 1;
      artifacts.set(id, {
        id,
        batchId,
        originalName: payload.originalName,
        sourcePath: payload.filePath,
        storageRelativePath: 'BANK/2026/07/20/private.xlsx',
        direction: payload.direction,
        role: payload.role,
        status: 'ready',
        metadata: payload.metadata || {},
        blob: { sizeBytes: 12, relativePath: 'blobs/sha256/private' }
      });
      return { ok: true, artifact: artifacts.get(id) };
    },
    async appendFiles(payload) {
      const results = [];
      for (const file of Array.isArray(payload.files) ? payload.files : []) {
        results.push(await this.attachFile(payload.batchId, file));
      }
      return {
        ok: results.every((result) => result.ok),
        batch: repository.getBatch(payload.batchId),
        results
      };
    },
    async completeTaskBatch(batchId, completion = {}) {
      const batch = repository.getBatch(batchId);
      if (!batch) return { ok: false, code: 'ARCHIVE_BATCH_NOT_FOUND' };
      batch.taskStatus = 'succeeded';
      batch.metadata = { ...(batch.metadata || {}), ...(completion.metadata || {}) };
      return { ok: true, batch };
    },
    async failTaskBatch(batchId, failure = {}) {
      const batch = repository.getBatch(batchId);
      if (!batch) return { ok: false, code: 'ARCHIVE_BATCH_NOT_FOUND' };
      batch.taskStatus = 'failed';
      batch.metadata = { ...(batch.metadata || {}), ...(failure.metadata || {}) };
      return { ok: true, batch };
    },
    async cancelTaskBatch(batchId, cancellation = {}) {
      const batch = repository.getBatch(batchId);
      if (!batch) return { ok: false, code: 'ARCHIVE_BATCH_NOT_FOUND' };
      batch.taskStatus = 'cancelled';
      batch.metadata = { ...(batch.metadata || {}), ...(cancellation.metadata || {}) };
      return { ok: true, batch };
    },
    finishTaskRunCalls: [],
    async finishTaskRun(taskRunId, outcome) {
      this.finishTaskRunCalls.push({ taskRunId, outcome });
      return typeof options.finishTaskRun === 'function'
        ? options.finishTaskRun(taskRunId, outcome)
        : { ok: true, taskRun: { taskRunId, status: outcome.taskStatus } };
    },
    finishFileTaskCalls: [],
    async finishFileTask(taskRunId, batchId, outcome) {
      this.finishFileTaskCalls.push({ taskRunId, batchId, outcome });
      return typeof options.finishFileTask === 'function'
        ? options.finishFileTask(taskRunId, batchId, outcome)
        : { ok: true, taskRun: { taskRunId, status: outcome.taskStatus } };
    },
    async listBatches() { return { ok: true, batches }; },
    async getBatch(id) {
      const batch = repository.getBatch(id);
      return batch
        ? {
            ok: true,
            batch: {
              ...batch,
              relatedBatches: [],
              artifacts: [...artifacts.values()].filter((item) => item.batchId === id)
            }
          }
        : { ok: false, message: 'not found' };
    },
    async setLocked(id, locked) { return { ok: true, batch: { ...repository.getBatch(id), locked } }; },
    async prepareDeleteBatch(id) { return { ok: true, batch: repository.getBatch(id), revision: 'test-revision', summary: { total: 1 } }; },
    async deleteBatch() { return { ok: true, metadataDeleted: true, fullyDeleted: true }; },
    async listDeleteCleanupJobs() { return { ok: true, jobs: [] }; },
    async retryDeleteCleanupJob() { return { ok: true, metadataDeleted: true, fullyDeleted: true }; },
    async retryBatch(id, retryOptions = {}) {
      this.lastRetryCall = { id, options: retryOptions };
      return { ok: true, batch: repository.getBatch(id) };
    },
    async openReadonlyCopy() { return { ok: true }; },
    async saveAs(_id, targetPath) { return { ok: true, filePath: targetPath }; },
    listUnresolvedSourcePaths() { return []; },
    async getLatestBatch() { return { ok: true, latestBatch: null }; },
    async getStats() {
      return {
        ok: true,
        stats: { batchCount: batches.length, logicalFileCount: artifacts.size, logicalBytes: 0 }
      };
    }
  };
  const controller = createArchiveCenterController({
    database,
    service,
    storageRootManager: options.storageRootManager,
    outboxStore: options.outboxStore,
    onOutboxFlushed: options.onOutboxFlushed,
    logWarning: options.logWarning,
    resolveOutboxTerminalIntent: options.resolveOutboxTerminalIntent,
    onTerminalIntentFlushed: options.onTerminalIntentFlushed,
    recoverInterruptedTasks: options.recoverInterruptedTasks,
    recoverInterruptedTaskOwners: options.recoverInterruptedTaskOwners,
    postOutboxStartupHooks: options.postOutboxStartupHooks,
    getProtectedInterruptedTaskBatchIds: options.getProtectedInterruptedTaskBatchIds,
    onEntryMaintenanceEvent: options.onEntryMaintenanceEvent,
    showOpenDialog: options.showOpenDialog,
    showSaveDialog: async () => ({ canceled: false, filePath: '/tmp/saved.xlsx' })
  });
  return { controller, database, service, settings, templates, artifacts, batches };
}

test('tracker sink 建批次、归档文件并向 UI 映射批次号与文件字段', async () => {
  const { controller, artifacts } = createHarness();
  const created = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '资金对账数据处理',
    sourceOperation: 'bank-statement:run',
    metadata: { _fileManifest: { identity: 'private' }, visible: true },
    files: [{
      filePath: '/tmp/bank.xlsx',
      role: 'input',
      metadata: {
        aliasKey: 'private-alias',
        targetSnapshot: { exists: false },
        sourceSnapshot: { sizeBytes: 12 },
        visible: true
      }
    }]
  });

  assert.equal(created.batchNumber, 'BANK-20260720-001');
  assert.equal(created.archiveFailed, false);
  const listed = await controller.listBatches({ date: '2026-07-20', batchId: 'BANK-' });
  assert.equal(listed.batches[0].batchId, 'BANK-20260720-001');
  assert.equal('_fileManifest' in listed.batches[0].metadata, false);
  for (const key of ['taskRunId', 'taskKey', 'operationKey', 'parentRunId']) {
    assert.equal(key in listed.batches[0], false, key);
  }
  const detail = await controller.getBatch('BANK-20260720-001');
  for (const key of ['taskRunId', 'taskKey', 'operationKey', 'parentRunId']) {
    assert.equal(key in detail.batch, false, key);
  }
  assert.equal(detail.batch.files[0].fileName, 'bank.xlsx');
  assert.equal(detail.batch.files[0].direction, '输入');
  assert.equal(detail.batch.files[0].sizeBytes, 12);
  assert.equal('sourcePath' in detail.batch.files[0], false);
  assert.equal('storageRelativePath' in detail.batch.files[0], false);
  assert.equal('relativePath' in detail.batch.files[0].blob, false);
  assert.equal('aliasKey' in detail.batch.files[0].metadata, false);
  assert.equal('targetSnapshot' in detail.batch.files[0].metadata, false);
  const locked = await controller.setLocked('BANK-20260720-001', true);
  assert.equal('_fileManifest' in locked.batch.metadata, false);
  for (const key of ['taskRunId', 'taskKey', 'operationKey', 'parentRunId']) {
    assert.equal(key in locked.batch, false, key);
  }
  artifacts.get(1).status = 'failed';
  artifacts.get(1).lastErrorCode = 'ARCHIVE_EIO';
  const retried = await controller.retryBatch('BANK-20260720-001');
  assert.equal('_fileManifest' in retried.batch.metadata, false);
  for (const key of ['taskRunId', 'taskKey', 'operationKey', 'parentRunId']) {
    assert.equal(key in retried.batch, false, key);
  }
});

test('tracked batch 无候选文件时不建批次、不发 pseudo batch 且不写 outbox', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-empty-tracked-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const { controller, batches } = createHarness({ outboxStore });
  const result = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '网银账单',
    operationKey: 'tracked-empty-files',
    sourceOperation: 'bank-statement:run',
    files: []
  });
  assert.equal(result.archiveFailed, true);
  assert.equal(result.code, 'ARCHIVE_FILE_MANIFEST_EMPTY');
  assert.equal(result.batchId, undefined);
  assert.equal(result.persistentRetryAvailable, false);
  assert.equal(batches.length, 0);
  assert.deepEqual(outboxStore.list(), []);
});

test('保留期默认永久，既有合法有限值保持兼容', () => {
  const { controller, settings } = createHarness();
  assert.equal(controller.getSettings().settings.retentionDays, null);
  assert.equal(controller.setRetentionDays(60).status, 'success');
  assert.equal(settings.get(ARCHIVE_RETENTION_SETTING_KEY), '60');
  assert.equal(controller.setRetentionDays(90).status, 'success');
  assert.equal(controller.getSettings().settings.retentionDays, 90);
  assert.equal(controller.setRetentionDays(45).status, 'failed');
  assert.equal(controller.setRetentionDays(null).status, 'success');
  assert.equal(settings.get(ARCHIVE_RETENTION_SETTING_KEY), 'permanent');
});

test('模块期限设置返回完整设置，未知模块拒绝，继承不改全局默认', () => {
  const { controller, settings } = createHarness();
  assert.equal(controller.setRetentionDays(90).status, 'success');
  const saved = controller.setModuleRetentionDays({ moduleId: 'LINKED', retentionDays: null });
  assert.equal(saved.status, 'success');
  assert.equal(saved.settings.retentionDays, 90);
  assert.deepEqual(saved.settings.retentionDaysByModule, { 'bank-statement-process': null });
  assert.deepEqual(saved.settings.retentionModules, listVisibleArchiveScopes());
  assert.equal(controller.getRetentionDays('bank-statement-process'), null);
  assert.equal(controller.getRetentionDays('toolbox'), 90);
  const before = settings.get(ARCHIVE_MODULE_RETENTION_SETTING_KEY);
  assert.equal(controller.setModuleRetentionDays({ moduleId: 'unknown', retentionDays: 30 }).status, 'failed');
  assert.equal(settings.get(ARCHIVE_MODULE_RETENTION_SETTING_KEY), before);
  assert.equal(controller.setModuleRetentionDays({ moduleId: 'LINKED', retentionDays: 'inherit' }).status, 'success');
  assert.deepEqual(controller.getSettings().settings.retentionDaysByModule, {});
  assert.equal(controller.getRetentionDays('LINKED'), 90);
});

test('旧 sink 新建批次按模块期限，显式期限和已持久 outbox 快照优先', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-retention-outbox-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const { controller, service } = createHarness({ outboxStore });
  controller.setRetentionDays(90);
  controller.setModuleRetentionDays({ moduleId: 'statement-generator', retentionDays: 30 });
  const received = [];
  const originalCreateBatch = service.createBatch.bind(service);
  service.createBatch = async (payload) => {
    received.push(payload);
    return originalCreateBatch(payload);
  };
  const payload = {
    moduleId: 'statement-generator', moduleCode: 'STATEMENT', moduleName: '网银账单生成',
    sourceOperation: 'file:generate', files: [{ filePath: '/tmp/retention-input.xlsx', role: 'input' }]
  };
  for (const [index, extra] of [{}, { retentionDays: null }, { retentionDays: 180 }].entries()) {
    await controller.sink.createBatch({ ...payload, operationKey: `retention-sink-${index}`, ...extra });
  }
  assert.deepEqual(received.map((value) => value.retentionDays), [30, null, 180]);
  controller.persistOperationIntent({ ...payload, operationKey: 'retention-persisted' });
  controller.setModuleRetentionDays({ moduleId: 'statement-generator', retentionDays: 365 });
  assert.equal(outboxStore.list()[0].payload.retentionDays, 30);
  await controller.flushOutbox();
  assert.equal(received.at(-1).retentionDays, 30);
});

test('operation owner 终态 outbox 只重放 Task Run CAS，不创建空 batch', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-operation-outbox-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const { controller, service } = createHarness({ outboxStore });
  const persisted = controller.persistTaskTerminalIntent({
    owner: {
      version: 1,
      kind: 'operation',
      operationContext: {
        taskRunId: 'task-operation-only-1',
        taskKey: 'vccFinancialOp:query',
        moduleId: 'vcc-financial-op',
        parentRunId: 'parent-operation-only-1',
        operationKey: 'operation-only-1'
      }
    },
    sourceOperation: 'vccFinancialOp:query',
    terminalOutcome: {
      taskStatus: 'failed',
      code: 'DB_TEMPORARY',
      message: 'terminal retry',
      metadata: {}
    }
  });
  assert.equal(persisted.taskRunId, 'task-operation-only-1');
  assert.equal(outboxStore.list()[0].payload.targetBatchId, undefined);

  const flushed = await controller.flushOutbox();
  assert.deepEqual(flushed, { flushed: 1, discarded: 0, remaining: 0 });
  assert.equal(service.finishTaskRunCalls.length, 1);
  assert.equal(service.finishTaskRunCalls[0].taskRunId, 'task-operation-only-1');
  assert.equal(await service.listBatches().then((value) => value.batches.length), 0);
});

test('operation owner 取消终态重放后执行 finalizer，失败时保留 outbox 供二启重试', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-operation-finalizer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const finalized = [];
  let failFinalizer = true;
  const { controller, service } = createHarness({
    outboxStore,
    onTerminalIntentFlushed: async (payload) => {
      finalized.push(payload.route);
      if (failFinalizer) throw new Error('pre-fund receipt unavailable');
    }
  });
  controller.persistTaskTerminalIntent({
    owner: {
      version: 1,
      kind: 'operation',
      operationContext: {
        taskRunId: 'pre-fund-operation-cancelled',
        taskKey: 'pre-fund-reconciliation:run',
        moduleId: 'pre-fund-reconciliation',
        parentRunId: 'pre-fund-parent-cancelled',
        operationKey: 'pre-fund:operation-cancelled:run'
      }
    },
    sourceOperation: 'pre-fund-reconciliation:run',
    terminalOutcome: {
      taskStatus: 'cancelled',
      code: 'PRE_FUND_OPERATION_CANCELLED',
      message: '用户取消前置资金任务',
      metadata: {},
      afterTerminal: {
        route: 'pre-fund-run',
        taskRunId: 'pre-fund-operation-cancelled'
      }
    }
  });

  assert.deepEqual(await controller.flushOutbox(), {
    flushed: 0,
    discarded: 0,
    remaining: 1
  });
  assert.equal(outboxStore.list().length, 1);
  failFinalizer = false;
  assert.deepEqual(await controller.flushOutbox(), {
    flushed: 1,
    discarded: 0,
    remaining: 0
  });
  assert.equal(service.finishTaskRunCalls.length, 2);
  assert.deepEqual(finalized, [
    { route: 'pre-fund-run', taskRunId: 'pre-fund-operation-cancelled' },
    { route: 'pre-fund-run', taskRunId: 'pre-fund-operation-cancelled' }
  ]);
});

test('Position terminal route 拒绝空 operationToken 且不写 outbox', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-position-empty-token-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const { controller } = createHarness({ outboxStore });
  const owner = {
    version: 1,
    kind: 'operation',
    operationContext: {
      taskRunId: 'position-empty-token-task',
      taskKey: 'position-reconciliation:run',
      moduleId: 'position-reconciliation-process',
      parentRunId: 'position-empty-token-parent',
      operationKey: 'position:empty-token'
    }
  };
  for (const operationToken of ['', '   ']) {
    assert.throws(() => controller.persistTaskTerminalIntent({
      owner,
      sourceOperation: 'position-reconciliation:run',
      terminalOutcome: {
        taskStatus: 'succeeded',
        metadata: {},
        afterTerminal: { route: 'position-reconciliation', operationToken }
      }
    }), {
      name: 'TypeError',
      message: 'Position terminal route.operationToken 为空'
    });
  }
  assert.deepEqual(outboxStore.list(), []);
});

// v3.2.20：月度Pending 已下线。旧版留下的 pending-run 终态通知不再重放：不写 Task Run 终态、不调用收尾、
//   不删除通知，也不计入待重试数量（不阻断存档中心初始化），原样留给回退旧版。
test('已下线 Pending operation 终态通知原样保留：不写 Task Run、不收尾、不计入待重试', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-pending-finalizer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const finalized = [];
  const { controller, service } = createHarness({
    outboxStore,
    onTerminalIntentFlushed: async (payload) => finalized.push(payload)
  });
  controller.persistTaskTerminalIntent({
    owner: {
      version: 1,
      kind: 'operation',
      operationContext: {
        taskRunId: 'pending-run-task-outbox',
        taskKey: 'pending:reconcile:run',
        moduleId: 'pending-reconciliation',
        parentRunId: 'pending-parent-outbox',
        operationKey: 'pending:run:outbox'
      }
    },
    sourceOperation: 'pending:reconcile:run',
    terminalOutcome: {
      taskStatus: 'succeeded',
      metadata: {},
      afterTerminal: {
        route: 'pending-run',
        taskRunId: 'pending-run-task-outbox'
      }
    }
  });
  const before = JSON.stringify(outboxStore.list());
  for (let round = 0; round < 2; round += 1) {
    assert.deepEqual(await controller.flushOutbox(), { flushed: 0, discarded: 0, remaining: 0 });
  }
  assert.equal(finalized.length, 0);
  assert.equal(service.finishTaskRunCalls.length, 0);
  assert.equal(JSON.stringify(outboxStore.list()), before, '通知逐字保留');
});

test('Pre-fund terminal route 只规范非空 TaskRun identity', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-pre-fund-finalizer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const finalized = [];
  const { controller } = createHarness({
    outboxStore,
    onTerminalIntentFlushed: async (payload) => finalized.push(payload)
  });
  const owner = {
    version: 1,
    kind: 'operation',
    operationContext: {
      taskRunId: 'pre-fund-run-task-outbox',
      taskKey: 'pre-fund-reconciliation:run',
      moduleId: 'pre-fund-reconciliation',
      parentRunId: 'pre-fund-parent-outbox',
      operationKey: 'pre-fund:run:outbox'
    }
  };
  controller.persistTaskTerminalIntent({
    owner,
    sourceOperation: 'pre-fund-reconciliation:run',
    terminalOutcome: {
      taskStatus: 'succeeded',
      metadata: {},
      afterTerminal: {
        route: 'pre-fund-run',
        taskRunId: '  pre-fund-run-task-outbox  ',
        ignored: true
      }
    }
  });
  assert.deepEqual(outboxStore.list()[0].payload.terminalOutcome.afterTerminal, {
    route: 'pre-fund-run',
    taskRunId: 'pre-fund-run-task-outbox'
  });
  assert.deepEqual(await controller.flushOutbox(), {
    flushed: 1,
    discarded: 0,
    remaining: 0
  });
  assert.deepEqual(finalized[0].route, {
    route: 'pre-fund-run',
    taskRunId: 'pre-fund-run-task-outbox'
  });
  assert.throws(() => controller.persistTaskTerminalIntent({
    owner,
    sourceOperation: 'pre-fund-reconciliation:run',
    terminalOutcome: {
      taskStatus: 'succeeded',
      metadata: {},
      afterTerminal: { route: 'pre-fund-run', taskRunId: '   ' }
    }
  }), /Pre-fund terminal route\.taskRunId 为空/);
});

test('operation/file owner cancel-wins 时迟到 success 不 finalizer、不移除 outbox', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-owner-terminal-conflict-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const finalized = [];
  const { controller, service } = createHarness({
    outboxStore,
    getTaskRun: (taskRunId) => ({ taskRunId, status: 'cancelled' }),
    finishTaskRun: (taskRunId) => ({
      ok: false,
      code: 'ARCHIVE_TASK_STATUS_CONFLICT',
      taskRun: { taskRunId, status: 'cancelled' }
    }),
    finishFileTask: (taskRunId) => ({
      ok: false,
      code: 'ARCHIVE_TASK_STATUS_CONFLICT',
      taskRun: { taskRunId, status: 'cancelled' }
    }),
    onTerminalIntentFlushed: async (payload) => finalized.push(payload)
  });
  const terminalOutcome = {
    taskStatus: 'succeeded',
    metadata: {},
    afterTerminal: { route: 'pre-fund-run', taskRunId: 'owner-conflict-operation' }
  };
  controller.persistTaskTerminalIntent({
    owner: {
      version: 1,
      kind: 'operation',
      operationContext: {
        taskRunId: 'owner-conflict-operation',
        taskKey: 'pre-fund-reconciliation:run',
        moduleId: 'pre-fund-reconciliation',
        parentRunId: 'owner-conflict-parent',
        operationKey: 'owner-conflict:operation'
      }
    },
    sourceOperation: 'pre-fund-reconciliation:run',
    terminalOutcome
  });
  controller.persistTaskTerminalIntent({
    owner: {
      version: 1,
      kind: 'file-batch',
      batchContext: {
        batchId: 77,
        batchNumber: '2026-08-18-077',
        taskRunId: 'owner-conflict-file',
        taskKey: 'pre-fund-reconciliation:export',
        moduleId: 'pre-fund-reconciliation',
        parentRunId: 'owner-conflict-parent',
        operationKey: 'owner-conflict:file'
      }
    },
    sourceOperation: 'pre-fund-reconciliation:export',
    terminalOutcome: {
      ...terminalOutcome,
      afterTerminal: {
        route: 'pre-fund-run',
        taskRunId: 'owner-conflict-file'
      }
    }
  });
  assert.deepEqual(await controller.flushOutbox(), {
    flushed: 0,
    discarded: 0,
    remaining: 2
  });
  assert.equal(finalized.length, 0);
  assert.equal(service.finishTaskRunCalls.length, 1);
  assert.equal(service.finishFileTaskCalls.length, 0, '无批次且无删除收口凭证时保留通知，禁止再次 finishFileTask');
  assert.equal(outboxStore.list().length, 2);
});

// v3.2.20：月度Pending / 业务OP / 收单已下线。旧版遗留的终态通知（operation、file-batch owner）整条跳过并原样保留，
//   不写 Task Run 终态、不调用退役 route 收尾、不删除，不计入待重试，也不阻止其余模块的到期清理；保留模块照常重放。
test('已下线模块的遗留 terminal outbox 原样保留给旧版，保留模块照常重放，不阻止到期清理', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-failed-receipt-finalizer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const finalized = [];
  const retiredRoutes = createRetiredTerminalRouteRegistrations();
  const { controller, service } = createHarness({
    outboxStore,
    onTerminalIntentFlushed: async (payload) => finalized.push(payload.route.route)
  });

  for (const entry of [
    { taskRunId: 'pending-run-failed-no-receipt', taskKey: 'pending:reconcile:run', moduleId: 'pending-reconciliation', route: 'pending-run' },
    { taskRunId: 'biz-op-run-failed-no-receipt', taskKey: 'bizOpRecon:run', moduleId: 'biz-op-recon', route: 'biz-op-run' }
  ]) {
    controller.persistTaskTerminalIntent({
      owner: {
        version: 1,
        kind: 'operation',
        operationContext: {
          taskRunId: entry.taskRunId,
          taskKey: entry.taskKey,
          moduleId: entry.moduleId,
          parentRunId: `${entry.taskRunId}:parent`,
          operationKey: `${entry.taskRunId}:operation`
        }
      },
      sourceOperation: entry.taskKey,
      terminalOutcome: {
        taskStatus: 'failed',
        code: 'BUSINESS_OPERATION_FAILED',
        message: '业务在 receipt 提交前失败',
        metadata: {},
        afterTerminal: { route: entry.route, taskRunId: entry.taskRunId }
      }
    });
  }
  controller.persistTaskTerminalIntent({
    owner: {
      version: 1,
      kind: 'file-batch',
      batchContext: {
        batchId: 91, batchNumber: '2026-09-01-091', taskRunId: 'acquiring-export-leftover',
        taskKey: 'acquiringBillCurrency:export', moduleId: 'acquiring-bill-currency',
        parentRunId: 'acquiring-parent', operationKey: 'acquiring-export-leftover:operation'
      }
    },
    sourceOperation: 'acquiringBillCurrency:export',
    terminalOutcome: { taskStatus: 'succeeded', metadata: {} }
  });
  const retiredBefore = JSON.stringify(outboxStore.list());
  controller.persistTaskTerminalIntent({
    owner: {
      version: 1,
      kind: 'operation',
      operationContext: {
        taskRunId: 'vcc-operation-retained', taskKey: 'vccFinancialOp:query', moduleId: 'vcc-financial-op',
        parentRunId: 'vcc-parent', operationKey: 'vcc-operation-retained:operation'
      }
    },
    sourceOperation: 'vccFinancialOp:query',
    terminalOutcome: { taskStatus: 'failed', code: 'DB_TEMPORARY', message: 'retry', metadata: {} }
  });

  assert.deepEqual(await controller.flushOutbox(), { flushed: 1, discarded: 0, remaining: 0 });
  assert.deepEqual(finalized, []);
  assert.deepEqual(service.finishTaskRunCalls.map((call) => call.taskRunId), ['vcc-operation-retained']);
  assert.equal(service.finishFileTaskCalls.length, 0);
  assert.equal(JSON.stringify(outboxStore.list()), retiredBefore, '已下线模块的通知逐字保留');

  controller.startupVccGateSucceeded = true;
  assert.doesNotThrow(() => controller._assertRetentionGate(), '保留的已下线通知不阻止其余模块到期清理');

  // 兜底：退役 route 的 finalize 若被调用即拒绝，使通知继续保留。
  for (const entry of retiredRoutes) {
    await assert.rejects(entry.finalize({}), { code: 'ARCHIVE_RETIRED_TERMINAL_ROUTE_RETAINED' });
  }
});

test('控制器启动时将有效、损坏和空模板排除设置统一归一化为空数组', () => {
  const cases = [
    ['有效设置', '["2"]'],
    ['损坏设置', '{broken-json'],
    ['空设置', '']
  ];
  for (const [label, storedValue] of cases) {
    const { controller, settings } = createHarness({
      initialSettings: [[ARCHIVE_TEMPLATE_EXCLUSIONS_SETTING_KEY, storedValue]]
    });
    assert.equal(
      settings.get(ARCHIVE_TEMPLATE_EXCLUSIONS_SETTING_KEY),
      '[]',
      label
    );
    const expectedSettings = typeof controller.changeStorageLocation === 'function'
      ? {
          retentionDays: null,
          retentionDaysByModule: {},
          retentionModules: listVisibleArchiveScopes(),
          storageRoot: '/tmp/archive-center',
          storageMigration: { status: 'idle', phase: '', processed: 0, total: 0 }
        }
      : { retentionDays: null };
    assert.deepEqual(controller.getSettings().settings, expectedSettings, label);
  }

  const missing = createHarness();
  assert.equal(
    missing.settings.get(ARCHIVE_TEMPLATE_EXCLUSIONS_SETTING_KEY),
    '[]',
    '缺失设置'
  );
});

test('存储根 manager 先于 service 初始化，设置/变更透传且 maintenance 阻止删除重试', async () => {
  const calls = [];
  let maintenance = false;
  const storageRootManager = {
    async initialize() {
      calls.push('manager-initialize');
      return { ok: true, available: true };
    },
    getCurrentRoot: () => '/new/archive-root',
    getMigrationState: () => ({ status: 'running', phase: 'copying', processed: 1, total: 2 }),
    isMaintenanceRequested: () => maintenance,
    resumeBackgroundArchiveChecks() {},
    async selectStorageLocation(caller) {
      calls.push(`select-storage:${caller.senderId}`);
      return { status: 'success', storageRoot: '/picked/archive-root', sameAsCurrent: false, selectionToken: 'token-1' };
    },
    discardStorageSelection(selectionToken, caller) {
      calls.push(`discard-storage:${selectionToken}:${caller.senderId}`);
      return { status: 'success' };
    },
    async commitStorageSelection(selectionToken, caller) {
      calls.push(`commit-storage:${selectionToken}:${caller.senderId}`);
      return { status: 'success', message: '存档位置已变更' };
    },
    async changeStorageLocation() {
      throw new Error('controller 不得绕过选择凭证直接按路径迁移');
    }
  };
  const { controller, service } = createHarness({ storageRootManager });
  service.initialize = async () => {
    calls.push('service-initialize');
    return { ok: true, available: true };
  };
  const initialized = await controller.initialize();
  if (typeof controller.changeStorageLocation !== 'function') {
    assert.equal(initialized.available, true);
    assert.deepEqual(calls, ['service-initialize']);
    return;
  }
  assert.equal(initialized.available, true);
  assert.deepEqual(calls, ['manager-initialize']);
  assert.deepEqual(controller.getSettings().settings, {
    retentionDays: null,
    retentionDaysByModule: {},
    retentionModules: listVisibleArchiveScopes(),
    storageRoot: '/new/archive-root',
    storageMigration: { status: 'running', phase: 'copying', processed: 1, total: 2 }
  });
  assert.equal((await controller.selectStorageLocation({ senderId: 5 })).selectionToken, 'token-1');
  assert.equal((await controller.changeStorageLocation('token-1', { senderId: 5 })).status, 'success');
  assert.deepEqual(controller.discardStorageSelection('token-1', { senderId: 5 }), { status: 'success' });
  assert.deepEqual(calls, ['manager-initialize', 'select-storage:5', 'commit-storage:token-1:5', 'discard-storage:token-1:5']);

  const created = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '网银账单',
    operationKey: 'maintenance-controller-batch',
    sourceOperation: 'bank-statement:run',
    files: [{ filePath: '/tmp/maintenance-controller.xlsx', role: 'input' }]
  });
  maintenance = true;
  assert.equal((await controller.deleteBatch(created.batchId)).code, 'ARCHIVE_STORAGE_MAINTENANCE');
  assert.equal((await controller.retryBatch(created.batchId)).code, 'ARCHIVE_STORAGE_MAINTENANCE');
});

test('公开统计 DTO 精确投影 ready 总量、运行次数、不可回退 latest 与迁移状态', async () => {
  const storageRootManager = {
    getCurrentRoot: () => '/current/archive-root',
    getMigrationState: () => ({ status: 'running', phase: 'copying', processed: 3, total: 8 }),
    isMaintenanceRequested: () => false
  };
  const { controller, service } = createHarness({ storageRootManager });
  service.getStats = async () => ({
    ok: true,
    stats: {
      batchCount: 7,
      logicalBytes: 12345,
      uniqueBytes: 999,
      logicalFileCount: 22,
      failedFileCount: 4
    }
  });
  service.getLatestBatch = async () => ({
    ok: true,
    latestBatch: {
      batchId: 41,
      batchNumber: '2026-08-11-041',
      taskStatus: 'cancelled'
    }
  });

  const result = await controller.getStats();
  if (!Object.hasOwn(result.stats || {}, 'latestBatchStatus')) {
    assert.deepEqual(result.stats, {
      batchCount: 7,
      logicalBytes: 12345,
      uniqueBytes: 999,
      logicalFileCount: 22,
      failedFileCount: 4,
      fileRefCount: 22,
      storagePath: '/tmp/archive-center'
    });
    return;
  }
  assert.deepEqual(result.stats, {
    storagePath: '/current/archive-root',
    fileTotalBytes: 12345,
    runCount: 7,
    latestBatchNumber: '2026-08-11-041',
    latestBatchId: 41,
    latestBatchStatus: 'cancelled',
    migrationStatus: { status: 'running', phase: 'copying', processed: 3, total: 8 }
  });
  assert.deepEqual(Object.keys(result.stats), [
    'storagePath',
    'fileTotalBytes',
    'runCount',
    'latestBatchNumber',
    'latestBatchId',
    'latestBatchStatus',
    'migrationStatus'
  ]);

  service.getLatestBatch = async () => ({
    ok: true,
    latestBatch: { batchId: 41, batchNumber: '2026-08-11-041', taskStatus: null }
  });
  assert.equal((await controller.getStats()).stats.latestBatchStatus, null);
});

test('模板排除控制器方法与 main/preload IPC 桥接已移除', () => {
  const { controller } = createHarness();
  assert.equal(controller.listTemplatePolicies, undefined);
  assert.equal(controller.setTemplateExcluded, undefined);
  assert.equal(controller.hasExcludedTemplate, undefined);

  const repositoryRoot = path.resolve(__dirname, '../../..');
  const mainSource = fs.readFileSync(path.join(repositoryRoot, 'src/main.js'), 'utf8');
  const preloadSource = fs.readFileSync(path.join(repositoryRoot, 'src/preload.js'), 'utf8');
  for (const source of [mainSource, preloadSource]) {
    assert.doesNotMatch(source, /archive-center:list-template-policies/);
    assert.doesNotMatch(source, /archive-center:set-template-excluded/);
  }
  assert.doesNotMatch(mainSource, /hasExcludedTemplate/);
});

test('单个文件归档失败保留批次并返回可见告警，不抛业务异常', async () => {
  const { controller, service } = createHarness();
  service.attachFile = async () => ({ ok: false, code: 'ARCHIVE_ENOSPC', message: '磁盘空间不足' });
  const result = await controller.sink.createBatch({
    moduleId: 'statement-generator',
    moduleCode: 'STATEMENT',
    moduleName: '网银账单生成',
    sourceOperation: 'file:import',
    files: [{ filePath: '/tmp/source.xlsx', role: 'input' }]
  });

  assert.ok(result.batchId);
  assert.equal(result.archiveFailed, true);
  assert.match(result.warning.message, /1 个文件/);
  assert.equal(result.warning.failures[0].originalName, 'source.xlsx');
});

test('另存为取消不写文件，成功时使用原文件名作为默认名', async () => {
  const { controller, service } = createHarness();
  const created = await controller.sink.createBatch({
    moduleId: 'new-account',
    moduleCode: 'NEW',
    moduleName: '新开账户余额账单生成',
    sourceOperation: 'new-account:generate',
    files: [{ filePath: '/tmp/result.xlsx', role: 'output' }]
  });
  const detail = await controller.getBatch(created.batchNumber);
  const fileRefId = detail.batch.files[0].fileRefId;

  controller.showSaveDialog = async (options) => {
    assert.equal(options.defaultPath, 'result.xlsx');
    return { canceled: true };
  };
  assert.equal((await controller.saveAs(fileRefId)).status, 'cancelled');

  controller.showSaveDialog = async () => ({ canceled: false, filePath: '/tmp/copy.xlsx' });
  service.saveAs = async (_id, targetPath) => ({ ok: true, filePath: targetPath });
  assert.equal((await controller.saveAs(fileRefId)).filePath, '/tmp/copy.xlsx');
});

// v3.2.20：公共附件入口与批次可见性一致，已下线模块的附件即使持有旧编号也不能打开或另存（不弹保存对话框）。
test('已下线模块的附件按编号打开或另存均按不存在处理', async () => {
  const { controller, service } = createHarness();
  const created = await controller.sink.createBatch({
    moduleId: 'new-account', moduleCode: 'NEW', moduleName: '新开账户余额账单生成',
    sourceOperation: 'new-account:generate', files: [{ filePath: '/tmp/result.xlsx', role: 'output' }]
  });
  const detail = await controller.getBatch(created.batchNumber);
  const fileRefId = detail.batch.files[0].fileRefId;
  service.repository.getBatch(created.batchId).moduleId = 'biz-op-recon';
  let touched = 0;
  controller.showSaveDialog = async () => { touched += 1; return { canceled: false, filePath: '/tmp/copy.xlsx' }; };
  service.openReadonlyCopy = async () => { touched += 1; return { ok: true }; };
  service.saveAs = async () => { touched += 1; return { ok: true, filePath: '/tmp/copy.xlsx' }; };
  for (const result of [await controller.openFile(fileRefId), await controller.saveAs(fileRefId)]) {
    assert.equal(result.status, 'failed');
    assert.equal(result.message, '存档文件不存在');
  }
  assert.equal(touched, 0);
  service.repository.getBatch(created.batchId).moduleId = 'new-account';
  assert.equal((await controller.openFile(fileRefId)).status, 'success');
  assert.equal((await controller.saveAs(fileRefId)).filePath, '/tmp/copy.xlsx');
});

test('批次元数据已删除但物理清理失败时保留部分成功语义', async () => {
  const { controller, service } = createHarness();
  const created = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '资金对账数据处理',
    sourceOperation: 'bank-statement:run',
    files: [{ filePath: '/tmp/bank.xlsx', role: 'input' }]
  });
  service.deleteBatch = async () => ({
    ok: false,
    metadataDeleted: true,
    failures: [{ code: 'ARCHIVE_EBUSY' }]
  });

  const prepared = await controller.prepareDeleteBatch(created.batchNumber);
  const result = await controller.deleteBatch(created.batchNumber, prepared.confirmationToken);
  assert.equal(result.status, 'partial');
  assert.equal(result.ok, false);
  assert.equal(result.metadataDeleted, true);
  assert.match(result.message, /批次记录已删除/);
});

test('业务完成后源文件已变化的批次要求重新执行业务，不提供无效重试', async () => {
  const { controller, service } = createHarness();
  service.listBatches = async () => ({
    ok: true,
    batches: [{
      id: 9,
      batchNumber: 'BANK-20260720-009',
      moduleId: 'bank-statement',
      moduleName: '资金对账数据处理',
      failedArtifactCount: 1,
      lastErrorCode: 'ARCHIVE_SOURCE_CHANGED',
      lastErrorMessage: '源文件已变化'
    }]
  });

  const listed = await controller.listBatches({});
  assert.equal(listed.batches[0].canRetry, false);
  assert.equal(listed.batches[0].retryMode, 'rerun-business');
  assert.equal(listed.batches[0].requiresBusinessRerun, true);
});

test('未产出 output 与业务失败但归档输入完整均提示从原入口重跑', async () => {
  const output = createHarness();
  const outputCreated = await output.controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '资金对账数据处理',
    sourceOperation: 'bank-statement:export',
    files: [{ filePath: '/tmp/missing-output.xlsx', role: 'output' }]
  });
  Object.assign(output.service.repository.getBatch(outputCreated.batchId), {
    archiveStatus: 'incomplete',
    failedArtifactCount: 1,
    lastErrorCode: 'ARCHIVE_OUTPUT_NOT_PRODUCED'
  });
  Object.assign(output.service.repository.getArtifact(1), {
    status: 'failed',
    lastErrorCode: 'ARCHIVE_OUTPUT_NOT_PRODUCED'
  });
  const outputDto = (await output.controller.listBatches({})).batches[0];
  assert.equal(outputDto.canRetry, false);
  assert.equal(outputDto.retryMode, 'rerun-business');
  assert.equal(outputDto.requiresBusinessRerun, true);

  const business = createHarness();
  const businessCreated = await business.controller.sink.createBatch({
    moduleId: 'position-reconciliation-process',
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:run',
    files: [
      { filePath: '/tmp/position-input-1.xlsx', role: 'input' },
      { filePath: '/tmp/position-input-2.xlsx', role: 'input' }
    ]
  });
  Object.assign(business.service.repository.getBatch(businessCreated.batchId), {
    taskStatus: 'failed',
    archiveStatus: 'complete',
    failedArtifactCount: 0,
    failureMessage: '原业务校验失败：账单币种不一致'
  });
  const businessDto = (await business.controller.listBatches({})).batches[0];
  assert.equal(businessDto.canRetry, false);
  assert.equal(businessDto.retryMode, 'rerun-business');
  assert.equal(businessDto.requiresBusinessRerun, true);
  assert.equal(businessDto.warningMessage, '原业务校验失败：账单币种不一致');
  const detail = await business.controller.getBatch(businessCreated.batchId);
  assert.equal(detail.batch.files.length, 2);
  assert.deepEqual(detail.batch.files.map((file) => file.role), ['input', 'input']);
  assert.equal(detail.batch.warningMessage, '原业务校验失败：账单币种不一致');

  const toolbox = createHarness();
  const historical001 = await toolbox.controller.sink.createBatch({
    moduleId: 'toolbox',
    moduleCode: 'TOOLBOX',
    moduleName: '工具箱',
    sourceOperation: 'toolbox:merge',
    files: [
      { filePath: '/tmp/toolbox-merge-input-1.xlsx', role: 'input' },
      { filePath: '/tmp/toolbox-merge-input-2.xlsx', role: 'input' }
    ]
  });
  Object.assign(toolbox.service.repository.getBatch(historical001.batchId), {
    batchNumber: '2026-08-17-001',
    taskStatus: 'failed',
    archiveStatus: 'complete',
    readyArtifactCount: 2,
    failedArtifactCount: 0,
    failureMessage: '工具箱存档交接缺少输入文件证据'
  });
  const historicalDto = (await toolbox.controller.listBatches({})).batches[0];
  assert.equal(historicalDto.canRetry, false);
  assert.equal(historicalDto.retryMode, 'rerun-business');
  assert.equal(historicalDto.requiresBusinessRerun, true);
  assert.equal(historicalDto.batchNumber, '2026-08-17-001');
  assert.equal(historicalDto.taskStatus, 'failed');
  assert.equal(historicalDto.archiveStatus, 'complete');
  assert.equal(historicalDto.failedArtifactCount, 0);
  assert.equal(historicalDto.rerunHint, '请从工具箱重新执行');
  assert.equal(historicalDto.warningMessage, '工具箱存档交接缺少输入文件证据');
  const historicalDetail = await toolbox.controller.getBatch(historical001.batchId);
  assert.equal(historicalDetail.batch.files.length, 2);
  assert.deepEqual(historicalDetail.batch.files.map((file) => file.direction), ['输入', '输入']);
  assert.equal(historicalDetail.batch.rerunHint, '请从工具箱重新执行');
});

test('源文件变化但保留业务摘要时允许选择等价副本，且不向页面暴露摘要', async () => {
  const replacementPath = path.resolve('/tmp/replacement-source.xlsx');
  const { controller, service } = createHarness({
    showOpenDialog: async (options) => {
      assert.match(options.title, /source\.xlsx/);
      assert.deepEqual(options.properties, ['openFile']);
      return { canceled: false, filePaths: [replacementPath] };
    }
  });
  const created = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '资金对账数据处理',
    sourceOperation: 'bank-statement:run',
    files: [{ filePath: '/tmp/source.xlsx', role: 'input' }]
  });
  const batch = service.repository.getBatch(created.batchId);
  const artifact = service.repository.getArtifact(1);
  Object.assign(batch, {
    archiveStatus: 'incomplete',
    failedArtifactCount: 1,
    lastErrorCode: 'ARCHIVE_SOURCE_CHANGED',
    lastErrorMessage: '源文件已变化'
  });
  Object.assign(artifact, {
    status: 'failed',
    lastErrorCode: 'ARCHIVE_SOURCE_CHANGED',
    lastErrorMessage: '源文件已变化',
    metadata: {
      expectedSha256: 'a'.repeat(64),
      expectedSizeBytes: 12
    }
  });

  const listed = await controller.listBatches({});
  assert.equal(listed.batches[0].canRetry, true);
  assert.equal(listed.batches[0].retryMode, 'select-source');
  assert.equal(listed.batches[0].requiresBusinessRerun, false);
  assert.equal(JSON.stringify(listed).includes('a'.repeat(64)), false);
  const detail = await controller.getBatch(created.batchId);
  assert.equal(detail.batch.files[0].canSelectReplacementSource, true);
  assert.equal(JSON.stringify(detail).includes('a'.repeat(64)), false);

  const successfulDialog = controller.showOpenDialog;
  controller.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  assert.equal((await controller.selectRetrySources(created.batchId)).status, 'cancelled');
  controller.showOpenDialog = successfulDialog;
  const selected = await controller.selectRetrySources(created.batchId);
  assert.deepEqual(selected, {
    status: 'success',
    sourcePaths: { 1: replacementPath },
    selectedCount: 1
  });
  const retried = await controller.retryBatch(created.batchId, selected.sourcePaths);
  assert.equal(retried.status, 'success');
  assert.deepEqual(service.lastRetryCall, {
    id: created.batchId,
    options: { sourcePaths: { 1: replacementPath } }
  });
});

test('普通可重试错误保持原路径重试模式', async () => {
  const { controller, service } = createHarness();
  const created = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '资金对账数据处理',
    sourceOperation: 'bank-statement:run',
    files: [{ filePath: '/tmp/locked.xlsx', role: 'input' }]
  });
  const batch = service.repository.getBatch(created.batchId);
  const artifact = service.repository.getArtifact(1);
  Object.assign(batch, {
    archiveStatus: 'incomplete',
    failedArtifactCount: 1,
    lastErrorCode: 'ARCHIVE_EACCES'
  });
  Object.assign(artifact, {
    status: 'failed',
    lastErrorCode: 'ARCHIVE_EACCES'
  });

  const listed = await controller.listBatches({});
  assert.equal(listed.batches[0].canRetry, true);
  assert.equal(listed.batches[0].retryMode, 'same-source');
  assert.equal(listed.batches[0].requiresBusinessRerun, false);
  assert.equal((await controller.retryBatch(created.batchId)).status, 'success');
  assert.deepEqual(service.lastRetryCall.options, { sourcePaths: {} });
});

test('混合重试部分成功时返回计数和明确提示', async () => {
  const { controller, service } = createHarness();
  const created = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '资金对账数据处理',
    sourceOperation: 'bank-statement:run',
    files: [
      { filePath: '/tmp/first.xlsx', role: 'input' },
      { filePath: '/tmp/second.xlsx', role: 'input' }
    ]
  });
  const batch = service.repository.getBatch(created.batchId);
  Object.assign(batch, {
    archiveStatus: 'incomplete',
    failedArtifactCount: 2,
    lastErrorCode: 'ARCHIVE_EACCES'
  });
  for (const artifactId of [1, 2]) {
    Object.assign(service.repository.getArtifact(artifactId), {
      status: 'failed',
      lastErrorCode: 'ARCHIVE_EACCES'
    });
  }
  service.retryBatch = async () => ({
    ok: false,
    status: 'incomplete',
    batch,
    attempted: 2,
    succeeded: 1,
    failed: 1,
    results: [
      { ok: true },
      { ok: false, code: 'ARCHIVE_EACCES', message: '目标目录暂不可写' }
    ]
  });

  const result = await controller.retryBatch(created.batchId);
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'ARCHIVE_EACCES');
  assert.equal(result.attempted, 2);
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.message, '目标目录暂不可写；本次已成功 1 个，仍失败 1 个');
});

test('controller 使用真实 ArchiveService 拒绝错误副本并接受同字节副本', async (t) => {
  const crypto = require('node:crypto');
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-replacement-'));
  const archiveRoot = path.join(rootDir, 'archive');
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const service = createArchiveService({
    database: db,
    rootDir: archiveRoot,
    now: () => new Date(2026, 6, 20, 12, 0, 0)
  });
  const settings = new Map();
  const controller = createArchiveCenterController({
    database: {
      getSetting: (key) => settings.get(key) || null,
      setSetting: (key, value) => settings.set(key, value)
    },
    service
  });
  t.after(() => {
    db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await service.initialize();

  const originalPath = path.join(rootDir, 'original.xlsx');
  fs.writeFileSync(originalPath, 'expected-version');
  const originalStat = fs.statSync(originalPath);
  const sourceSnapshot = {
    sizeBytes: Number(originalStat.size),
    mtimeMs: Number(originalStat.mtimeMs),
    ctimeMs: Number(originalStat.ctimeMs),
    ino: Number(originalStat.ino)
  };
  const expectedSha256 = crypto
    .createHash('sha256')
    .update('expected-version')
    .digest('hex');
  fs.writeFileSync(originalPath, 'different-bytes!');

  const created = await controller.sink.createBatch({
    moduleId: 'pre-fund-reconciliation',
    moduleCode: 'PREFUND',
    moduleName: '前置资金对账',
    sourceOperation: 'pre-fund-reconciliation:import-bank',
    files: [{
      filePath: originalPath,
      role: 'input',
      sourceSnapshot,
      expectedSha256,
      expectedSizeBytes: Buffer.byteLength('expected-version')
    }]
  });
  const failedArtifact = service.repository.listFailedArtifacts(created.batchId)[0];
  assert.ok(failedArtifact);

  const wrongPath = path.join(rootDir, 'wrong.xlsx');
  fs.writeFileSync(wrongPath, 'different-bytes!');
  const rejected = await controller.retryBatch(created.batchId, {
    [failedArtifact.id]: wrongPath
  });
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.code, 'ARCHIVE_SOURCE_CHANGED');
  assert.equal(
    rejected.message,
    '所选文件与业务处理时的原始内容不一致，请重新选择正确文件'
  );
  assert.equal(service.repository.getArtifact(failedArtifact.id).status, 'failed');

  const replacementPath = path.join(rootDir, 'replacement.xlsx');
  fs.writeFileSync(replacementPath, 'expected-version');
  const recovered = await controller.retryBatch(created.batchId, {
    [failedArtifact.id]: replacementPath
  });
  assert.equal(recovered.status, 'success');
  assert.equal(service.repository.getArtifact(failedArtifact.id).status, 'ready');
  assert.equal(service.repository.getBatch(created.batchId).archiveStatus, 'complete');
});

test('存档主库暂不可用时写入 outbox，跨重启重放后解除源文件保护', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-outbox-'));
  const inputPath = path.join(rootDir, 'bank.xlsx');
  const outputPath = path.join(rootDir, 'result.xlsx');
  const releasedPaths = [];
  const warnings = [];
  const outboxStore = createArchiveOutboxStore(path.join(rootDir, 'outbox'));
  const { controller, service } = createHarness({
    outboxStore,
    onOutboxFlushed: (paths) => releasedPaths.push(...paths),
    logWarning: (message, detail) => warnings.push(`${message} ${detail}`)
  });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const workingCreateBatch = service.createBatch.bind(service);
  service.createBatch = async () => ({ ok: false, message: 'archive database busy' });
  const created = await controller.sink.createBatch({
    moduleId: 'position-reconciliation-process',
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:bank:apply-import',
    operationKey: 'position:operation-1:position-reconciliation:bank:apply-import',
    metadata: { positionOperationToken: 'operation-1' },
    files: [{ filePath: inputPath, role: 'input' }]
  });
  assert.match(created.batchId, /^outbox:/);
  assert.equal(created.archiveFailed, true);
  assert.equal(created.persistentRetryAvailable, true);

  const workingGetOperationIssuance = service.repository.getOperationIssuance;
  service.repository.getOperationIssuance = () => {
    throw new Error('archive database busy');
  };
  const persistedIntent = controller.persistOperationIntent({
    moduleId: 'position-reconciliation-process',
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:run:export',
    operationKey: 'position:operation-1:position-reconciliation:bank:apply-import',
    files: [{ filePath: outputPath, role: 'output' }]
  });
  service.repository.getOperationIssuance = workingGetOperationIssuance;
  assert.equal(persistedIntent.batchId, created.batchId);
  assert.equal(persistedIntent.persisted, true);
  assert.match(warnings.join('\n'), /删除状态读取失败，继续登记持久 outbox/);
  const appended = await controller.sink.appendFiles({
    batchId: created.batchId,
    sourceOperation: 'position-reconciliation:run:export',
    files: [{ filePath: outputPath, role: 'output' }]
  });
  assert.equal(appended.persistentRetryAvailable, true);
  assert.deepEqual(
    controller.listUnresolvedSourcePaths().sort(),
    [inputPath, outputPath].sort()
  );

  service.createBatch = workingCreateBatch;
  const initialized = await controller.initialize();
  assert.equal(initialized.ok, true);
  assert.deepEqual(outboxStore.list(), []);
  assert.deepEqual(releasedPaths.sort(), [inputPath, outputPath].sort());
});

test('已永久删除 operation 的 outbox 跨重启后明确丢弃且不复活批次', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-deleted-outbox-'));
  const dbPath = path.join(rootDir, 'archive.sqlite');
  const archiveRoot = path.join(rootDir, 'archive');
  const outboxRoot = path.join(rootDir, 'outbox');
  const sourcePath = path.join(rootDir, 'deleted-source.xlsx');
  const settings = new Map();
  const releasedPaths = [];
  const warnings = [];
  let db = null;
  t.after(() => {
    if (db) db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  fs.writeFileSync(sourcePath, 'deleted-source');
  const database = {
    getSetting: (key) => settings.get(key) || null,
    setSetting: (key, value) => settings.set(key, value)
  };
  const payload = {
    moduleId: 'pre-fund-reconciliation',
    moduleCode: 'PREFUND',
    moduleName: '前置资金对账',
    sourceOperation: 'pre-fund-reconciliation:run',
    operationKey: 'pre-fund:deleted-outbox'
  };

  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  let repository = createArchiveRepository(db, {
    now: () => new Date(2026, 6, 20, 12, 0, 0)
  });
  let service = createArchiveService({ repository, rootDir: archiveRoot });
  let outboxStore = createArchiveOutboxStore(outboxRoot);
  let controller = createArchiveCenterController({ database, service, outboxStore });
  await service.initialize();
  const created = await controller.sink.createBatch({
    ...payload,
    files: [{ filePath: sourcePath, role: 'input' }]
  });
  controller.persistOperationIntent({
    ...payload,
    files: [{ filePath: sourcePath, role: 'input' }]
  });
  assert.equal(outboxStore.list().length, 1);
  assert.equal((await service.deleteBatch(created.batchId)).ok, true);
  db.close();
  db = null;

  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  repository = createArchiveRepository(db, {
    now: () => new Date(2026, 6, 20, 12, 1, 0)
  });
  service = createArchiveService({ repository, rootDir: archiveRoot });
  outboxStore = createArchiveOutboxStore(outboxRoot);
  controller = createArchiveCenterController({
    database,
    service,
    outboxStore,
    logWarning: (message, detail) => warnings.push(`${message} ${detail}`),
    onOutboxFlushed: (paths) => releasedPaths.push(...paths)
  });
  await service.initialize();
  const flushed = await controller.flushOutbox();
  assert.deepEqual(flushed, { flushed: 0, discarded: 1, remaining: 0 });
  assert.deepEqual(outboxStore.list(), []);
  assert.deepEqual(releasedPaths, [sourcePath]);
  assert.match(warnings.join('\n'), /已永久删除，停止重放/);
  assert.equal(repository.getStats().batchCount, 0);

  const issuanceBeforeIntent = repository.getOperationIssuance(
    payload.moduleId,
    payload.operationKey
  );
  const cursorBeforeIntent = db.prepare(`
    SELECT * FROM archive_batch_sequences
    WHERE module_code = ?
  `).get(payload.moduleCode);
  const persistedIntent = controller.persistOperationIntent({
    ...payload,
    files: [{ filePath: sourcePath, role: 'input' }]
  });
  assert.deepEqual(persistedIntent, {
    batchId: created.batchId,
    operationKey: payload.operationKey,
    persisted: false,
    operationStatus: 'deleted',
    code: 'ARCHIVE_OPERATION_DELETED'
  });
  assert.deepEqual(outboxStore.list(), []);
  assert.deepEqual(
    repository.getOperationIssuance(payload.moduleId, payload.operationKey),
    issuanceBeforeIntent
  );
  assert.deepEqual(db.prepare(`
    SELECT * FROM archive_batch_sequences
    WHERE module_code = ?
  `).get(payload.moduleCode), cursorBeforeIntent);

  const directReplay = await controller.sink.createBatch({
    ...payload,
    files: [{ filePath: sourcePath, role: 'input' }]
  });
  assert.equal(directReplay.archiveFailed, true);
  assert.equal(directReplay.operationStatus, 'deleted');
  assert.equal(directReplay.code, 'ARCHIVE_OPERATION_DELETED');
  assert.equal(directReplay.batchId, created.batchId);
  assert.equal(directReplay.persistentRetryAvailable, false);
  assert.deepEqual(outboxStore.list(), []);
  assert.equal(repository.getStats().batchCount, 0);
});

test('outbox 重放为部分失败正式批次时不得释放失败文件源路径', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-outbox-partial-'));
  const inputPath = path.join(rootDir, 'bank.xlsx');
  const outputPath = path.join(rootDir, 'result.xlsx');
  const releasedPaths = [];
  const outboxStore = createArchiveOutboxStore(path.join(rootDir, 'outbox'));
  const { controller, service } = createHarness({
    outboxStore,
    onOutboxFlushed: (paths) => releasedPaths.push(...paths)
  });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  service.createBatch = async () => ({ ok: false, message: 'archive database busy' });
  const created = await controller.sink.createBatch({
    moduleId: 'pre-fund-reconciliation',
    moduleCode: 'PREFUND',
    moduleName: '前置资金对账',
    sourceOperation: 'pre-fund-reconciliation:run',
    metadata: { operationToken: 'operation-partial' },
    files: [
      { filePath: inputPath, role: 'input' },
      { filePath: outputPath, role: 'output' }
    ]
  });
  assert.match(created.batchId, /^outbox:/);

  service.createBatch = async () => ({
    ok: false,
    batch: {
      id: 1,
      batchNumber: 'PREFUND-20260720-001',
      archiveStatus: 'failed',
      failedArtifactCount: 1
    },
    attempted: 2,
    succeeded: 1,
    failed: 1,
    results: [
      { ok: false, status: 'failed', artifact: { id: 1 } },
      { ok: true, status: 'ready', artifact: { id: 2 } }
    ]
  });
  service.listUnresolvedSourcePaths = () => [inputPath];

  const initialized = await controller.initialize();
  assert.equal(initialized.ok, true);
  assert.deepEqual(outboxStore.list(), []);
  assert.deepEqual(releasedPaths, [outputPath]);
  assert.deepEqual(controller.listUnresolvedSourcePaths(), [inputPath]);
});

test('outbox 重放在附件元数据登记前失败时保留任务和源文件', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-outbox-metadata-'));
  const inputPath = path.join(rootDir, 'bank.xlsx');
  const releasedPaths = [];
  const outboxStore = createArchiveOutboxStore(path.join(rootDir, 'outbox'));
  const { controller, service } = createHarness({
    outboxStore,
    onOutboxFlushed: (paths) => releasedPaths.push(...paths)
  });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  service.createBatch = async () => ({ ok: false, message: 'archive database busy' });
  const created = await controller.sink.createBatch({
    moduleId: 'pre-fund-reconciliation',
    moduleCode: 'PREFUND',
    moduleName: '前置资金对账',
    sourceOperation: 'pre-fund-reconciliation:import-bank',
    files: [{ filePath: inputPath, role: 'input' }]
  });
  assert.match(created.batchId, /^outbox:/);

  service.createBatch = async () => ({
    ok: false,
    batch: {
      id: 1,
      batchNumber: 'PREFUND-20260720-001',
      archiveStatus: 'failed',
      failedArtifactCount: 1
    },
    attempted: 1,
    succeeded: 0,
    failed: 1,
    results: [{
      ok: false,
      status: 'failed',
      metadataRecorded: true,
      message: 'artifact insert failed'
    }]
  });
  service.listUnresolvedSourcePaths = () => [];

  await assert.rejects(
    controller.initialize(),
    (error) => error.code === 'ARCHIVE_STARTUP_OUTBOX_PENDING'
  );
  assert.equal(outboxStore.list().length, 1);
  assert.deepEqual(controller.listUnresolvedSourcePaths(), [inputPath]);
  assert.deepEqual(releasedPaths, []);

  service.appendFiles = async () => ({
    ok: true,
    batch: {
      id: 1,
      batchNumber: 'PREFUND-20260720-001',
      archiveStatus: 'complete',
      failedArtifactCount: 0
    },
    attempted: 1,
    succeeded: 1,
    failed: 0,
    results: [{ ok: true, status: 'ready', artifact: { id: 7 } }]
  });
  const flushed = await controller.flushOutbox();
  assert.equal(flushed.flushed, 1);
  assert.deepEqual(outboxStore.list(), []);
  assert.deepEqual(releasedPaths, [inputPath]);
});

test('部分附件 ready 且后续登记失败时终态保持不完整，原附件恢复后才完成', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-artifact-gap-'));
  const archiveRoot = path.join(rootDir, 'archive');
  const outboxStore = createArchiveOutboxStore(path.join(rootDir, 'outbox'));
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const now = () => new Date(2026, 6, 20, 12, 0, 0);
  const repository = createArchiveRepository(db, { now });
  const originalAddArtifact = repository.addArtifact.bind(repository);
  let artifactRegistrationCount = 0;
  repository.addArtifact = (...args) => {
    artifactRegistrationCount += 1;
    if (artifactRegistrationCount === 2) {
      const error = new Error('injected artifact insert failure');
      error.code = 'SQLITE_BUSY';
      throw error;
    }
    return originalAddArtifact(...args);
  };
  const service = createArchiveService({ repository, rootDir: archiveRoot, now });
  const settings = new Map();
  const controller = createArchiveCenterController({
    database: {
      getSetting: (key) => settings.get(key) || null,
      setSetting: (key, value) => settings.set(key, value)
    },
    service,
    outboxStore
  });
  t.after(() => {
    db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await service.initialize();

  const firstInput = path.join(rootDir, 'first.xlsx');
  const secondInput = path.join(rootDir, 'second.xlsx');
  fs.writeFileSync(firstInput, 'first-input');
  fs.writeFileSync(secondInput, 'second-input');
  const reserved = await service.reserveTaskBatch({
    moduleId: 'position-reconciliation-process',
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    taskKey: 'position-reconciliation:run',
    taskRunId: 'artifact-gap-task',
    operationKey: 'position:artifact-gap:task'
  });
  assert.equal(reserved.ok, true);
  const appended = await controller.sink.appendFiles({
    batchId: reserved.batchId,
    sourceOperation: 'position-reconciliation:run',
    files: [
      { filePath: firstInput, role: 'input' },
      { filePath: secondInput, role: 'output', direction: 'output' }
    ]
  });
  assert.equal(appended.archiveFailed, true);
  assert.equal(appended.persistentRetryAvailable, true);
  assert.equal(appended.results[0].status, 'ready');
  assert.equal(appended.results[1].status, 'failed');
  assert.ok(appended.results[1].artifact.id);
  assert.deepEqual(outboxStore.list(), []);
  assert.deepEqual(controller.listUnresolvedSourcePaths(), [secondInput]);

  const terminal = await service.completeTaskBatch(reserved.batchId);
  assert.equal(terminal.batch.taskStatus, 'succeeded');
  assert.equal(terminal.batch.archiveStatus, 'incomplete');
  assert.equal(terminal.batch.failedArtifactCount, 1);
  assert.equal(terminal.batch.lastErrorCode, 'ARCHIVE_SQLITE_BUSY');

  const recovered = await service.retryBatch(reserved.batchId);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.succeeded, 1);
  assert.equal(recovered.batch.taskStatus, 'succeeded');
  assert.equal(recovered.batch.archiveStatus, 'complete');
  assert.equal(recovered.batch.failedArtifactCount, 0);
});

test('终态 outbox 按附件、原 task CAS、业务 finalizer、remove 顺序重放且不建 ghost batch', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-pre-fund-original-batch-'));
  const archiveRoot = path.join(rootDir, 'archive');
  const outputPath = path.join(rootDir, 'pre-fund-result.xlsx');
  fs.writeFileSync(outputPath, 'pre-fund-output');
  const outboxStore = createArchiveOutboxStore(path.join(rootDir, 'outbox'));
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const now = () => new Date(2026, 6, 20, 12, 0, 0);
  const repository = createArchiveRepository(db, { now });
  const service = createArchiveService({ repository, rootDir: archiveRoot, now });
  const settings = new Map();
  const replayOrder = [];
  const appendFiles = service.appendFiles.bind(service);
  service.appendFiles = async (payload) => {
    replayOrder.push('append');
    return appendFiles(payload);
  };
  const completeTaskBatch = service.completeTaskBatch.bind(service);
  service.completeTaskBatch = async (...args) => {
    replayOrder.push('terminal');
    return completeTaskBatch(...args);
  };
  const remove = outboxStore.remove.bind(outboxStore);
  outboxStore.remove = (id) => {
    replayOrder.push('remove');
    return remove(id);
  };
  const controller = createArchiveCenterController({
    database: {
      getSetting: (key) => settings.get(key) || null,
      setSetting: (key, value) => settings.set(key, value)
    },
    service,
    outboxStore,
    async onTerminalIntentFlushed({ route, record, created }) {
      replayOrder.push('finalizer');
      assert.equal(route.route, 'pre-fund-run');
      assert.equal(created.batch.id, Number(record.payload.targetBatchId));
    }
  });
  t.after(() => {
    db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await service.initialize();
  const reserved = await service.reserveTaskBatch({
    moduleId: 'pre-fund-reconciliation',
    moduleCode: 'PREFUND',
    moduleName: '前置资金对账',
    taskKey: 'pre-fund-reconciliation:export',
    taskRunId: 'pre-fund-recovery-token',
    operationKey: 'pre-fund:pre-fund-recovery-token:export',
    parentRunId: 'pre-fund-parent'
  });
  await service.markTaskStarted(reserved.batchId);
  const batchContext = {
    batchId: reserved.batchId,
    batchNumber: reserved.batchNumber,
    taskRunId: 'pre-fund-recovery-token',
    taskKey: 'pre-fund-reconciliation:export',
    moduleId: 'pre-fund-reconciliation',
    parentRunId: 'pre-fund-parent',
    operationKey: 'pre-fund:pre-fund-recovery-token:export'
  };
  const intent = controller.persistAppendIntent({
    batchContext,
    sourceOperation: 'pre-fund-reconciliation:export',
    files: [{ filePath: outputPath, role: 'output', beforeSnapshot: null }]
  });
  const getBatch = repository.getBatch.bind(repository);
  const getSetting = controller.database.getSetting;
  repository.getBatch = () => { throw new Error('archive DB unavailable'); };
  controller.database.getSetting = () => { throw new Error('settings DB unavailable'); };
  try {
    controller.persistTaskTerminalIntent({
      batchContext,
      sourceOperation: 'pre-fund-reconciliation:export',
      terminalOutcome: {
        taskStatus: 'succeeded',
        metadata: { recoveredOperation: true },
        afterTerminal: {
          route: 'pre-fund-run',
          taskRunId: 'pre-fund-recovery-token'
        }
      }
    });
  } finally {
    repository.getBatch = getBatch;
    controller.database.getSetting = getSetting;
  }
  assert.equal(intent.batchId, reserved.batchId);
  const terminalRecord = outboxStore.list()[0];
  assert.equal(terminalRecord.payload.targetBatchId, reserved.batchId);
  assert.deepEqual(terminalRecord.payload.terminalOutcome.afterTerminal, {
    route: 'pre-fund-run', taskRunId: 'pre-fund-recovery-token'
  });

  const replay = await controller.flushOutbox();
  assert.equal(replay.flushed, 1);
  assert.deepEqual(replayOrder, ['append', 'terminal', 'finalizer', 'remove']);
  assert.equal(repository.listBatches({ limit: 10, offset: 0 }).length, 1);
  const recovered = repository.getBatchDetail(reserved.batchId);
  assert.equal(recovered.taskStatus, 'succeeded');
  assert.equal(recovered.artifacts.length, 1);
  assert.equal(recovered.artifacts[0].direction, 'output');
  assert.deepEqual(outboxStore.list(), []);

  replayOrder.length = 0;
  controller.persistTaskTerminalIntent({
    batchContext,
    sourceOperation: 'pre-fund-reconciliation:export',
    terminalOutcome: terminalRecord.payload.terminalOutcome
  });
  const sameTerminalReplay = await controller.flushOutbox();
  assert.equal(sameTerminalReplay.flushed, 1);
  assert.deepEqual(replayOrder, ['append', 'terminal', 'finalizer', 'remove']);
  assert.deepEqual(outboxStore.list(), [], '同终态 replay 幂等完成后应移除 intent');

  const cancelled = await service.reserveTaskBatch({
    moduleId: 'pre-fund-reconciliation',
    moduleCode: 'PREFUND',
    moduleName: '前置资金对账',
    taskKey: 'pre-fund-reconciliation:export',
    taskRunId: 'pre-fund-cancelled-token',
    operationKey: 'pre-fund:pre-fund-cancelled-token:export',
    parentRunId: 'pre-fund-cancelled-parent'
  });
  await service.markTaskStarted(cancelled.batchId);
  await service.cancelTaskBatch(cancelled.batchId, { reason: 'user cancelled' });
  controller.persistTaskTerminalIntent({
    batchContext: {
      batchId: cancelled.batchId,
      batchNumber: cancelled.batchNumber,
      taskRunId: 'pre-fund-cancelled-token',
      taskKey: 'pre-fund-reconciliation:export',
      moduleId: 'pre-fund-reconciliation',
      parentRunId: 'pre-fund-cancelled-parent',
      operationKey: 'pre-fund:pre-fund-cancelled-token:export'
    },
    sourceOperation: 'pre-fund-reconciliation:export',
    terminalOutcome: {
      taskStatus: 'succeeded',
      metadata: { recoveredOperation: true },
      afterTerminal: {
        route: 'pre-fund-run',
        taskRunId: 'pre-fund-cancelled-token'
      }
    }
  });
  replayOrder.length = 0;
  const conflictingReplay = await controller.flushOutbox();
  assert.equal(conflictingReplay.flushed, 0);
  assert.equal(conflictingReplay.remaining, 1);
  assert.deepEqual(replayOrder, ['append', 'terminal']);
  assert.equal(repository.getBatch(cancelled.batchId).taskStatus, 'cancelled');
  assert.equal(outboxStore.list().length, 1, '异终态 intent 必须保留供可见诊断');

  await assert.rejects(
    controller.initialize(),
    (error) => error.code === 'ARCHIVE_STARTUP_OUTBOX_PENDING'
  );
  assert.equal(outboxStore.list().length, 1, '未解决 terminal conflict 必须 fail-closed 并保留诊断');
});

test('legacy outbox 无 owner/target 且 files=[] 时拒绝发号并保留诊断记录', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-legacy-target-'));
  const outboxStore = createArchiveOutboxStore(path.join(rootDir, 'outbox'));
  const { controller, service } = createHarness({ outboxStore });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const record = outboxStore.enqueue({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '网银账单',
    taskKey: 'bank-statement:export',
    taskRunId: 'legacy-task-run',
    operationKey: 'legacy-outbox-without-target',
    parentRunId: 'legacy-parent',
    sourceOperation: 'bank-statement:export',
    files: [],
    terminalOutcome: {
      taskStatus: 'succeeded',
      code: '',
      message: '',
      metadata: { recoveredLegacyOutbox: true }
    }
  });

  const replay = await controller.flushOutbox();
  assert.equal(replay.flushed, 0);
  assert.equal(replay.remaining, 1);
  assert.equal((await service.getStats()).stats.batchCount, 0);
  assert.equal(outboxStore.list().length, 1);
  assert.equal(record.payload.targetBatchId, undefined, 'fixture 确认是旧版无 target 记录');
});

test('正式建批或追加的 artifact 与 outbox 同时失败时不得宣称可重试', async () => {
  const brokenOutbox = {
    findByOperationKey: () => null,
    enqueue: () => {
      throw new Error('outbox unavailable');
    },
    listSourcePaths: () => [],
    list: () => []
  };
  const { controller, service } = createHarness({ outboxStore: brokenOutbox });
  const workingCreateBatch = service.createBatch.bind(service);
  service.createBatch = async () => ({
    ok: false,
    created: true,
    batch: {
      id: 1,
      batchNumber: 'POSITION-20260720-001',
      moduleId: 'position-reconciliation-process',
      moduleCode: 'POSITION',
      moduleName: '平盘对账数据处理',
      operationKey: 'position:artifact-gap:double-failure',
      archiveStatus: 'failed'
    },
    results: [{
      ok: false,
      status: 'failed',
      message: 'artifact insert failed'
    }]
  });

  const result = await controller.sink.createBatch({
    moduleId: 'position-reconciliation-process',
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:run',
    operationKey: 'position:artifact-gap:double-failure',
    files: [{ filePath: '/tmp/missing-artifact.xlsx', role: 'input' }]
  });
  assert.equal(result.archiveFailed, true);
  assert.equal(result.persistentRetryAvailable, false);
  assert.equal(result.failureRecorded, false);
  assert.match(result.warning.message, /持久重试任务登记失败/);

  service.createBatch = workingCreateBatch;
  const created = await controller.sink.createBatch({
    moduleId: 'position-reconciliation-process',
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:run',
    operationKey: 'position:artifact-gap:append-double-failure',
    files: [{ filePath: '/tmp/ready-input.xlsx', role: 'input' }]
  });
  assert.equal(created.archiveFailed, false);
  service.appendFiles = async () => ({
    ok: false,
    results: [{
      ok: false,
      status: 'failed',
      message: 'artifact insert failed'
    }]
  });
  const appended = await controller.sink.appendFiles({
    batchId: created.batchId,
    sourceOperation: 'position-reconciliation:run:export',
    files: [{ filePath: '/tmp/missing-output-artifact.xlsx', role: 'output' }]
  });
  assert.equal(appended.archiveFailed, true);
  assert.equal(appended.persistentRetryAvailable, false);
  assert.equal(appended.failureRecorded, false);
  assert.match(appended.warning.message, /持久重试任务登记失败/);
});

test('同一平盘恢复操作重复登记时复用 outbox 并补齐新文件', (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-intent-'));
  const inputPath = path.join(rootDir, 'input.xlsx');
  const outputPath = path.join(rootDir, 'output.xlsx');
  const outboxStore = createArchiveOutboxStore(path.join(rootDir, 'outbox'));
  const { controller } = createHarness({ outboxStore });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const shared = {
    moduleId: 'position-reconciliation-process',
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:run:export',
    operationKey: 'position:operation-2:position-reconciliation:run:export'
  };

  const first = controller.persistOperationIntent({
    ...shared,
    files: [{
      filePath: inputPath,
      role: 'input',
      sourceSnapshot: { sizeBytes: 10, mtimeMs: 20, ctimeMs: 30, ino: 40 },
      expectedSha256: 'c'.repeat(64),
      sizeBytes: 10
    }]
  });
  const second = controller.persistOperationIntent({
    ...shared,
    files: [{ filePath: outputPath, role: 'output' }]
  });

  assert.equal(second.batchId, first.batchId);
  assert.deepEqual(
    outboxStore.list()[0].payload.files.map((file) => file.filePath).sort(),
    [inputPath, outputPath].sort()
  );
  const persistedInput = outboxStore.list()[0].payload.files.find(
    (file) => file.filePath === inputPath
  );
  assert.equal(persistedInput.expectedSha256, 'c'.repeat(64));
  assert.equal(persistedInput.expectedSizeBytes, 10);
  assert.deepEqual(
    persistedInput.sourceSnapshot,
    { sizeBytes: 10, mtimeMs: 20, ctimeMs: 30, ino: 40 }
  );
});

test('启动先重放持久终态，再扫尾无终态任务；未重放终态的目标批次保持 active', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-startup-order-'));
  const outboxStore = createArchiveOutboxStore(path.join(rootDir, 'outbox'));
  const { controller, service } = createHarness({ outboxStore });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const completed = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '网银账单',
    operationKey: 'startup-terminal-completed',
    sourceOperation: 'bank-statement:run',
    files: [{ filePath: '/tmp/startup-terminal-completed.xlsx', role: 'input' }]
  });
  const pending = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '网银账单',
    operationKey: 'startup-terminal-pending',
    sourceOperation: 'bank-statement:run',
    files: [{ filePath: '/tmp/startup-terminal-pending.xlsx', role: 'input' }]
  });
  service.repository.getBatch(completed.batchId).taskStatus = 'running';
  service.repository.getBatch(pending.batchId).taskStatus = 'running';

  const terminalPayload = (batchId, operationKey) => ({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '网银账单',
    operationKey,
    sourceOperation: 'bank-statement:run',
    targetBatchId: batchId,
    files: [],
    terminalOutcome: {
      taskStatus: 'succeeded',
      code: '',
      message: '',
      metadata: {}
    }
  });
  outboxStore.enqueue(terminalPayload(completed.batchId, 'startup-terminal-completed'));
  outboxStore.enqueue(terminalPayload(pending.batchId, 'startup-terminal-pending'));

  const originalAppendFiles = service.appendFiles.bind(service);
  service.appendFiles = async (payload) => {
    if (Number(payload.batchId) === Number(pending.batchId)) {
      throw new Error('模拟 outbox 暂不可重放');
    }
    return originalAppendFiles(payload);
  };
  let excluded = [];
  service.markInterruptedTasks = async (options = {}) => {
    excluded = options.excludeBatchIds || [];
    const excludedSet = new Set(excluded.map(Number));
    const swept = [completed.batchId, pending.batchId].filter((batchId) => {
      const batch = service.repository.getBatch(batchId);
      if (batch.taskStatus !== 'running' || excludedSet.has(Number(batchId))) return false;
      batch.taskStatus = 'failed';
      return true;
    });
    return { ok: true, taskCount: swept.length, batchIds: swept };
  };

  await assert.rejects(
    controller.initialize(),
    (error) => error.code === 'ARCHIVE_STARTUP_OUTBOX_PENDING'
  );

  assert.equal(service.repository.getBatch(completed.batchId).taskStatus, 'succeeded');
  assert.equal(service.repository.getBatch(pending.batchId).taskStatus, 'running');
  assert.deepEqual(excluded, [], 'outbox 未清零时不得进入 interrupted sweep');
  assert.equal(outboxStore.list().length, 1);
  assert.equal(Number(outboxStore.list()[0].payload.targetBatchId), Number(pending.batchId));
});

test('启动先给模块 owner 恢复原批次，再仅扫尾无人认领任务', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-owner-recovery-'));
  const outboxStore = createArchiveOutboxStore(path.join(rootDir, 'outbox'));
  let recoverCalls = 0;
  let protectedBatchId = 0;
  const { controller, service } = createHarness({
    outboxStore,
    recoverInterruptedTasks: async () => {
      recoverCalls += 1;
      service.repository.getBatch(protectedBatchId).taskStatus = 'succeeded';
    },
    getProtectedInterruptedTaskBatchIds: () => [protectedBatchId]
  });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const recoverable = await controller.sink.createBatch({
    moduleId: 'position-reconciliation-process',
    moduleCode: 'POSITION',
    moduleName: '平盘资金性质校验',
    operationKey: 'position-owner-recovery',
    sourceOperation: 'position-reconciliation:run',
    files: [{ filePath: '/tmp/position-owner-recovery.xlsx', role: 'input' }]
  });
  const orphan = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '网银账单',
    operationKey: 'orphan-running-task',
    sourceOperation: 'bank-statement:run',
    files: [{ filePath: '/tmp/orphan-running-task.xlsx', role: 'input' }]
  });
  protectedBatchId = recoverable.batchId;
  service.repository.getBatch(recoverable.batchId).taskStatus = 'running';
  service.repository.getBatch(orphan.batchId).taskStatus = 'running';

  let excluded = [];
  service.markInterruptedTasks = async (options = {}) => {
    excluded = options.excludeBatchIds || [];
    const excludedSet = new Set(excluded.map(Number));
    const swept = [recoverable.batchId, orphan.batchId].filter((batchId) => {
      const batch = service.repository.getBatch(batchId);
      if (!['reserved', 'running'].includes(batch.taskStatus)
          || excludedSet.has(Number(batchId))) return false;
      batch.taskStatus = 'failed';
      return true;
    });
    return { ok: true, taskCount: swept.length, batchIds: swept };
  };

  await controller.initialize();

  assert.equal(recoverCalls, 1);
  assert.equal(service.repository.getBatch(recoverable.batchId).taskStatus, 'succeeded');
  assert.equal(service.repository.getBatch(orphan.batchId).taskStatus, 'failed');
  assert.deepEqual(excluded, [recoverable.batchId]);
});

test('模块 owner 恢复失败时保留其原批次且仍扫尾其他孤儿任务', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-owner-recovery-failure-'));
  const warnings = [];
  let protectedBatchId = 0;
  const { controller, service } = createHarness({
    recoverInterruptedTasks: async () => {
      throw Object.assign(new Error('position recovery unavailable'), {
        code: 'POSITION_RECOVERY_FAILED'
      });
    },
    getProtectedInterruptedTaskBatchIds: () => [protectedBatchId],
    logWarning: (...args) => warnings.push(args)
  });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const recoverable = await controller.sink.createBatch({
    moduleId: 'position-reconciliation-process',
    moduleCode: 'POSITION',
    moduleName: '平盘资金性质校验',
    operationKey: 'position-owner-recovery-failure',
    sourceOperation: 'position-reconciliation:run',
    files: [{ filePath: '/tmp/position-owner-recovery-failure.xlsx', role: 'input' }]
  });
  const orphan = await controller.sink.createBatch({
    moduleId: 'bank-statement',
    moduleCode: 'BANK',
    moduleName: '网银账单',
    operationKey: 'orphan-after-owner-recovery-failure',
    sourceOperation: 'bank-statement:run',
    files: [{ filePath: '/tmp/orphan-owner-recovery-failure.xlsx', role: 'input' }]
  });
  protectedBatchId = recoverable.batchId;
  service.repository.getBatch(recoverable.batchId).taskStatus = 'running';
  service.repository.getBatch(orphan.batchId).taskStatus = 'running';

  let excluded = [];
  service.markInterruptedTasks = async (options = {}) => {
    excluded = options.excludeBatchIds || [];
    const excludedSet = new Set(excluded.map(Number));
    const swept = [recoverable.batchId, orphan.batchId].filter((batchId) => {
      const batch = service.repository.getBatch(batchId);
      if (!['reserved', 'running'].includes(batch.taskStatus)
          || excludedSet.has(Number(batchId))) return false;
      batch.taskStatus = 'failed';
      return true;
    });
    return { ok: true, taskCount: swept.length, batchIds: swept };
  };

  await assert.rejects(
    controller.initialize(),
    (error) => error && error.code === 'ARCHIVE_STARTUP_OWNER_RECOVERY_FAILED'
  );
  assert.equal(service.repository.getBatch(recoverable.batchId).taskStatus, 'running');
  assert.equal(service.repository.getBatch(orphan.batchId).taskStatus, 'running');
  assert.deepEqual(excluded, []);
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /模块任务恢复未完全成功/);
  assert.equal(warnings[0][1].code, 'POSITION_RECOVERY_FAILED');
});

test('多个模块 owner 逐项 settle，失败互不短路且分别上报', async () => {
  const warnings = [];
  const calls = [];
  const { controller } = createHarness({
    recoverInterruptedTaskOwners: [
      {
        ownerName: 'Position',
        recover: async () => {
          calls.push('position');
          throw Object.assign(new Error('position recovery unavailable'), {
            code: 'POSITION_RECOVERY_FAILED'
          });
        }
      },
      {
        ownerName: 'Toolbox',
        recover: async () => {
          calls.push('toolbox');
          throw Object.assign(new Error('toolbox recovery unavailable'), {
            code: 'TOOLBOX_RECOVERY_FAILED'
          });
        }
      }
    ],
    logWarning: (...args) => warnings.push(args)
  });

  await assert.rejects(
    controller.initialize(),
    (error) => error
      && error.code === 'ARCHIVE_STARTUP_OWNER_RECOVERY_FAILED'
      && error.owners.join(',') === 'Position,Toolbox'
  );

  assert.deepEqual(calls, ['position', 'toolbox']);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0][0], /Position/);
  assert.equal(warnings[0][1].code, 'POSITION_RECOVERY_FAILED');
  assert.match(warnings[1][0], /Toolbox/);
  assert.equal(warnings[1][1].code, 'TOOLBOX_RECOVERY_FAILED');
});

test('模块恢复聚合错误保留内部资源明细和恢复路径，启动对话框及日志均可见', async () => {
  const { reportStartupFailure } = require('../../../src/backend/startup-failure');
  const capacity = Object.assign(new Error('资源不足，请释放内存后重新启动'), {
    code: 'BIZOP_RESOURCE_BUDGET_INSUFFICIENT',
    detailLines: ['内存：需要 1024.0 MiB，本次预算 0.0 MiB'],
    recoveryPaths: ['/tmp/recovery.json']
  });
  const { controller } = createHarness({ recoverInterruptedTaskOwners: [
    { ownerName: 'Toolbox/VCC output publications', async recover() { throw capacity; } },
    { ownerName: '第二模块', async recover() { throw Object.assign(new Error('保持保护'), { recoveryPaths: ['/tmp/recovery.json'] }); } }
  ] });
  let shown; let logged; let exited;
  await assert.rejects(controller.initialize(), (error) => {
    assert.equal(error.code, 'ARCHIVE_STARTUP_OWNER_RECOVERY_FAILED');
    assert.equal(error.errors[0], capacity);
    assert.deepEqual(error.recoveryPaths, ['/tmp/recovery.json']);
    reportStartupFailure({ error, showErrorBox(_title, message) { shown = message; },
      appendRecord(_file, payload) { logged = payload; }, exit(code) { exited = code; } });
    return true;
  });
  assert.match(shown, /Toolbox\/VCC output publications.*BIZOP_RESOURCE_BUDGET_INSUFFICIENT/);
  assert.match(shown, /需要 1024.0 MiB，本次预算 0.0 MiB/);
  assert.match(shown, /第二模块：保持保护/);
  assert.equal((shown.match(/\/tmp\/recovery.json/g) || []).length, 1);
  assert.ok(logged.details.includes(capacity.detailLines[0]));
  assert.equal(exited, 1);
});

test('post-owner flush 成功后二次 outbox inventory 读取失败仍阻断 sweep/VCC', async () => {
  let inventoryCalls = 0;
  let sweepCalls = 0;
  let hookCalls = 0;
  const outboxStore = {
    list() {
      inventoryCalls += 1;
      throw Object.assign(new Error('outbox inventory EIO'), { code: 'EIO' });
    },
    listSourcePaths() { return []; }
  };
  const { controller, service } = createHarness({
    outboxStore,
    postOutboxStartupHooks: [{
      hookName: 'VCC',
      run: async () => { hookCalls += 1; }
    }]
  });
  controller.flushOutbox = async () => ({ flushed: 0, discarded: 0, remaining: 0 });
  service.markInterruptedTasks = async () => {
    sweepCalls += 1;
    return { ok: true };
  };
  await assert.rejects(
    controller.initialize(),
    (error) => error && error.code === 'ARCHIVE_STARTUP_OUTBOX_INVENTORY_FAILED'
  );
  assert.equal(inventoryCalls, 1);
  assert.equal(sweepCalls, 0);
  assert.equal(hookCalls, 0);
});

test('startup hook 严格位于 owner/outbox/flow/sweep/interrupted artifact 状态收口后，物理维护不进入启动', async () => {
  const order = [];
  const { controller, service } = createHarness({
    recoverInterruptedTaskOwners: [{
      ownerName: 'VCC import terminal',
      recover: async () => { order.push('owner'); }
    }],
    postOutboxStartupHooks: [{
      hookName: 'VCC lineage/hold reconcile',
      run: async () => {
        order.push('hook');
        const error = new Error('VCC lineage unavailable');
        error.code = 'VCC_ARCHIVE_LINEAGE_UNAVAILABLE';
        throw error;
      }
    }]
  });
  controller.flushOutbox = async () => {
    order.push('post-owner-outbox');
    return { flushed: 0, discarded: 0, remaining: 0 };
  };
  service.replayFlowBindIntents = async () => {
    order.push('batch-flow');
    return { ok: true, replayed: 0, remaining: 0 };
  };
  service.replayTaskFlowBindIntents = async () => {
    order.push('task-flow');
    return { ok: true, replayed: 0, remaining: 0 };
  };
  service.markInterruptedTasks = async () => {
    order.push('sweep');
    return { ok: true, taskCount: 0, batchIds: [] };
  };
  service.recoverStartupSafety = async () => {
    order.push('safety-recovery');
    return { ok: true, status: 'complete' };
  };
  service.cleanupExpired = async () => {
    order.push('cleanup');
    return { ok: true };
  };

  await assert.rejects(
    controller.initialize(),
    (error) => error && error.code === 'ARCHIVE_STARTUP_HOOK_FAILED'
  );
  assert.deepEqual(order, [
    'owner',
    'post-owner-outbox',
    'batch-flow',
    'task-flow',
    'sweep',
    'safety-recovery',
    'hook'
  ]);
  assert.doesNotMatch(order.join(','), /cleanup|raw-maintenance|background/);
});

test('post-outbox 钩子失败时按 owner 入口同一格式透传原错误明细，启动失败对话框和日志都能看到', async () => {
  const cause = Object.assign(new Error('业务 OP 升级等待后台资源超过 5 秒'), {
    code: 'BIZOP_ACTIVATION_RESOURCE_UNAVAILABLE',
    detailLines: ['内部原因：BIZOP_RESOURCE_WAIT_TIMEOUT', '判定记录：等待期间一直没有轮到本申请（入队时前方 1 项）'],
    recoveryPaths: ['/tmp/recover-a', '/tmp/recover-a']
  });
  const { controller } = createHarness({
    postOutboxStartupHooks: [{ hookName: 'BizOP activation and recovery', run: async () => { throw cause; } }]
  });
  controller.flushOutbox = async () => ({ flushed: 0, discarded: 0, remaining: 0 });
  let failure;
  await assert.rejects(controller.initialize(), (error) => { failure = error; return true; });
  assert.equal(failure.code, 'ARCHIVE_STARTUP_HOOK_FAILED');
  assert.equal(failure.message, '存档启动校验未完成：BizOP activation and recovery');
  assert.equal(failure.cause, cause);
  assert.deepEqual(failure.detailLines, [
    'BizOP activation and recovery：[BIZOP_ACTIVATION_RESOURCE_UNAVAILABLE] 业务 OP 升级等待后台资源超过 5 秒',
    '内部原因：BIZOP_RESOURCE_WAIT_TIMEOUT',
    '判定记录：等待期间一直没有轮到本申请（入队时前方 1 项）'
  ]);
  assert.deepEqual(failure.recoveryPaths, ['/tmp/recover-a']);
  const records = [];
  const report = reportStartupFailure({ error: failure, appendRecord: (_file, record) => records.push(record) });
  assert.match(report.message, /处理明细：\nBizOP activation and recovery：\[BIZOP_ACTIVATION_RESOURCE_UNAVAILABLE\]/);
  assert.match(report.message, /判定记录：等待期间一直没有轮到本申请/);
  assert.ok(records[0].details.includes('内部原因：BIZOP_RESOURCE_WAIT_TIMEOUT'));
});

test('无 StorageRootManager 时 defer 初始化后只完成安全恢复并返回 PR4 维护边界', async () => {
  const order = [];
  const { controller, service } = createHarness({
    recoverInterruptedTaskOwners: [{
      ownerName: 'owner',
      recover: async () => { order.push('owner'); }
    }]
  });
  service.initialize = async (options) => {
    assert.equal(options.deferStartupRecovery, true);
    order.push('foundation');
    return { ok: true, available: true };
  };
  controller.flushOutbox = async () => {
    order.push('outbox');
    return { flushed: 0, discarded: 0, remaining: 0 };
  };
  service.replayFlowBindIntents = async () => {
    order.push('batch-flow');
    return { ok: true };
  };
  service.replayTaskFlowBindIntents = async () => {
    order.push('task-flow');
    return { ok: true };
  };
  service.markInterruptedTasks = async () => {
    order.push('sweep');
    return { ok: true };
  };
  service.recoverStartupSafety = async () => {
    order.push('safety-recovery');
    return { ok: true };
  };
  service.cleanupExpired = async () => {
    order.push('retention');
    return { ok: true };
  };
  service.resumeBackgroundMaterialization = () => { order.push('background'); };

  const initialized = await controller.initialize();
  assert.deepEqual(order, [
    'foundation',
    'owner',
    'outbox',
    'batch-flow',
    'task-flow',
    'sweep',
    'safety-recovery'
  ]);
  assert.equal(initialized.deferredMaintenance.trigger, 'archive-center-first-entry');
  assert.deepEqual(initialized.deferredMaintenance.tasks, [
    'cleanup-journal',
    'blob-metadata',
    'artifact-metadata',
    'retention',
    'owned-orphans',
    'layout-materialization',
    'historical-health-scan',
    'noncritical-ownership-scan'
  ]);
});

test('首次 entry maintenance 立即返回、同进程去重并按 version=1 八阶段顺序完成', async () => {
  const calls = [];
  const events = [];
  let releaseBlob;
  const blobGate = new Promise((resolve) => { releaseBlob = resolve; });
  const { controller, service } = createHarness({
    postOutboxStartupHooks: [{ hookName: 'VCC gate', run: async () => ({ bound: 0 }) }],
    onEntryMaintenanceEvent: (name, payload) => events.push({ name, payload })
  });
  await controller.initialize();
  controller.storageRootManager = {
    async resumeDeferredCleanup() { calls.push('cleanup-journal'); return { ok: true }; },
    async runNoncriticalOwnershipScan() {
      calls.push('noncritical-ownership-scan');
      return { ok: true };
    }
  };
  service.runBlobMetadataMaintenance = async () => {
    calls.push('blob-metadata');
    await blobGate;
    return { ok: true };
  };
  service.runArtifactMetadataMaintenance = async () => {
    calls.push('artifact-metadata'); return { ok: true };
  };
  service.runRetentionMaintenance = async () => {
    calls.push('retention');
    return { ok: true, deletedBatchIds: [73] };
  };
  service.runOwnedOrphanCleanup = async () => {
    calls.push('owned-orphans'); return { ok: true };
  };
  service.runLayoutMaterializationMaintenance = async () => {
    calls.push('layout-materialization'); return { ok: true };
  };
  service.runHistoricalHealthScan = async () => {
    calls.push('historical-health-scan'); return { ok: true };
  };

  const started = controller.startEntryMaintenance('visit-1');
  const running = controller.startEntryMaintenance('visit-1');
  assert.equal(started.status, 'started');
  assert.equal(running.status, 'running');
  assert.equal(running.attemptId, started.attemptId);
  assert.deepEqual(calls, [], '立即返回时后台阶段尚未阻塞 renderer');
  releaseBlob();
  await controller.entryMaintenancePromise;

  assert.deepEqual(calls, [
    'cleanup-journal',
    'blob-metadata',
    'artifact-metadata',
    'retention',
    'owned-orphans',
    'layout-materialization',
    'historical-health-scan',
    'noncritical-ownership-scan'
  ]);
  assert.equal(events.at(-1).name, 'completed');
  assert.deepEqual(events.at(-1).payload.deletedBatchIds, [73]);
  const complete = controller.startEntryMaintenance('visit-2');
  assert.equal(complete.status, 'complete');
  assert.equal(complete.attemptId, started.attemptId);
});

test('entry maintenance 失败仅允许离开后以新 visit 重试', async () => {
  const events = [];
  let blobAttempts = 0;
  const { controller, service } = createHarness({
    postOutboxStartupHooks: [{ hookName: 'VCC gate', run: async () => ({}) }],
    onEntryMaintenanceEvent: (name, payload) => events.push({ name, payload })
  });
  await controller.initialize();
  service.runBlobMetadataMaintenance = async () => {
    blobAttempts += 1;
    return blobAttempts === 1
      ? { ok: false, code: 'ARCHIVE_BLOB_SCAN_FAILED', message: 'scan failed' }
      : { ok: true };
  };

  const first = controller.startEntryMaintenance('visit-failed');
  await controller.entryMaintenancePromise;
  assert.equal(events.at(-1).name, 'failed');
  const sameVisit = controller.startEntryMaintenance('visit-failed');
  assert.equal(sameVisit.status, 'complete');
  assert.equal(sameVisit.failed, true);
  assert.equal(blobAttempts, 1);

  const retry = controller.startEntryMaintenance('visit-reentered');
  assert.equal(retry.status, 'started');
  assert.notEqual(retry.attemptId, first.attemptId);
  await controller.entryMaintenancePromise;
  assert.equal(blobAttempts, 2);
  assert.equal(events.at(-1).name, 'completed');
});

test('公开 entry maintenance 的历史 Blob inventory 每页拒绝被链接替换的 managed ancestor', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-health-link-'));
  const archiveRoot = path.join(rootDir, 'archive');
  const externalRoot = path.join(rootDir, 'external-blobs');
  const heldBlobRoot = path.join(rootDir, 'held-real-blobs');
  const basePromises = fs.promises;
  let physicalInventoryReads = 0;
  let swapAfterPrefixList = false;
  const observedFs = {
    ...fs,
    promises: {
      ...basePromises,
      async readdir(targetPath, options) {
        const resolved = path.resolve(String(targetPath));
        const entries = await basePromises.readdir(targetPath, options);
        if (resolved === path.join(archiveRoot, 'blobs', 'sha256')
            || resolved.startsWith(`${path.join(archiveRoot, 'blobs', 'sha256')}${path.sep}`)) {
          physicalInventoryReads += 1;
        }
        if (swapAfterPrefixList
            && resolved === path.join(archiveRoot, 'blobs', 'sha256')) {
          swapAfterPrefixList = false;
          await basePromises.rename(path.join(archiveRoot, 'blobs'), heldBlobRoot);
          await basePromises.symlink(
            externalRoot,
            path.join(archiveRoot, 'blobs'),
            process.platform === 'win32' ? 'junction' : 'dir'
          );
        }
        return entries;
      }
    }
  };
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const service = createArchiveService({ database: db, rootDir: archiveRoot, fsImpl: observedFs });
  const events = [];
  const controller = createArchiveCenterController({
    database: {
      getSetting: () => null,
      setSetting() {}
    },
    service,
    postOutboxStartupHooks: [{ hookName: 'VCC gate', run: async () => ({}) }],
    onEntryMaintenanceEvent: (name, payload) => events.push({ name, payload })
  });
  t.after(() => {
    db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await controller.initialize();

  const unknownSha = 'a'.repeat(64);
  const externalPrefix = path.join(externalRoot, 'sha256', 'aa');
  fs.mkdirSync(externalPrefix, { recursive: true });
  const externalBlob = path.join(externalPrefix, unknownSha);
  fs.writeFileSync(externalBlob, 'must-not-inventory');
  fs.rmSync(path.join(archiveRoot, 'blobs'), { recursive: true });
  try {
    fs.symlinkSync(
      externalRoot,
      path.join(archiveRoot, 'blobs'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  } catch (error) {
    if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip(`当前环境不能创建目录链接：${error.code}`);
      return;
    }
    throw error;
  }
  physicalInventoryReads = 0;

  const started = controller.startEntryMaintenance('health-link-visit');
  assert.equal(started.status, 'started');
  await controller.entryMaintenancePromise;

  assert.equal(controller.entryMaintenance.status, 'failed');
  assert.equal(events.at(-1).name, 'failed');
  assert.equal(events.at(-1).payload.errorCode, 'ARCHIVE_PATH_SYMLINK_REJECTED');
  assert.equal(events.some((event) => event.name === 'completed'), false);
  assert.equal(physicalInventoryReads, 0);
  assert.equal(fs.readFileSync(externalBlob, 'utf8'), 'must-not-inventory');

  fs.unlinkSync(path.join(archiveRoot, 'blobs'));
  const realPrefix = path.join(archiveRoot, 'blobs', 'sha256', 'aa');
  fs.mkdirSync(realPrefix, { recursive: true });
  fs.writeFileSync(path.join(realPrefix, unknownSha), 'real-prefix-before-page-switch');
  events.length = 0;
  physicalInventoryReads = 0;
  swapAfterPrefixList = true;

  const retried = controller.startEntryMaintenance('health-link-reentered');
  assert.equal(retried.status, 'started');
  await controller.entryMaintenancePromise;

  assert.equal(controller.entryMaintenance.status, 'failed');
  assert.equal(events.at(-1).name, 'failed');
  assert.equal(events.at(-1).payload.errorCode, 'ARCHIVE_PATH_SYMLINK_REJECTED');
  assert.equal(events.some((event) => event.name === 'completed'), false);
  assert.equal(physicalInventoryReads, 1, '只允许读取切换前的 prefix-list 页');
  assert.equal(fs.readFileSync(externalBlob, 'utf8'), 'must-not-inventory');
  assert.equal(
    fs.readFileSync(path.join(heldBlobRoot, 'sha256', 'aa', unknownSha), 'utf8'),
    'real-prefix-before-page-switch'
  );
});

test('ownership scan 的 failed status 不得误报 completed，新 visit 才可重试', async () => {
  const events = [];
  let ownershipAttempts = 0;
  const { controller } = createHarness({
    postOutboxStartupHooks: [{ hookName: 'VCC gate', run: async () => ({}) }],
    onEntryMaintenanceEvent: (name, payload) => events.push({ name, payload })
  });
  await controller.initialize();
  controller.storageRootManager = {
    async resumeDeferredCleanup() { return { ok: true, status: 'complete' }; },
    async runNoncriticalOwnershipScan() {
      ownershipAttempts += 1;
      return ownershipAttempts === 1
        ? {
            status: 'failed',
            lastErrorCode: 'ARCHIVE_STORAGE_SYMLINK_REJECTED',
            message: 'layout ancestor became a link'
          }
        : { ok: true, status: 'complete' };
    }
  };

  controller.startEntryMaintenance('ownership-failed-visit');
  await controller.entryMaintenancePromise;
  assert.equal(controller.entryMaintenance.status, 'failed');
  assert.equal(events.at(-1).name, 'failed');
  assert.equal(events.some((event) => event.name === 'completed'), false);
  assert.equal(events.at(-1).payload.errorCode, 'ARCHIVE_STORAGE_SYMLINK_REJECTED');

  const sameVisit = controller.startEntryMaintenance('ownership-failed-visit');
  assert.equal(sameVisit.failed, true);
  assert.equal(ownershipAttempts, 1);

  const retry = controller.startEntryMaintenance('ownership-reentered-visit');
  assert.equal(retry.status, 'started');
  await controller.entryMaintenancePromise;
  assert.equal(ownershipAttempts, 2);
  assert.equal(events.at(-1).name, 'completed');
});

test('retention 轻门禁拒绝缺失 VCC 成功证据、outbox intent 与活动任务且不二次 reconcile', async () => {
  const scenarios = [
    {
      name: 'vcc-gate',
      configure() {},
      postOutboxStartupHooks: []
    },
    {
      name: 'outbox',
      configure(controller) { controller.outboxStore = { list: () => [{ id: 'pending' }] }; },
      postOutboxStartupHooks: [{ hookName: 'VCC gate', run: async () => ({}) }]
    },
    {
      name: 'active-task',
      configure(_controller, service) {
        service.repository.getEntryMaintenanceGateState = () => ({
          activeBatchCount: 1,
          activeTaskRunCount: 0,
          pendingArtifactCount: 0,
          holdCount: 0
        });
      },
      postOutboxStartupHooks: [{ hookName: 'VCC gate', run: async () => ({}) }]
    }
  ];
  for (const scenario of scenarios) {
    let retentionCalls = 0;
    const { controller, service } = createHarness({
      postOutboxStartupHooks: scenario.postOutboxStartupHooks
    });
    await controller.initialize();
    scenario.configure(controller, service);
    service.cleanupExpired = async () => { retentionCalls += 1; return { ok: true }; };
    controller.startEntryMaintenance(`visit-${scenario.name}`);
    await controller.entryMaintenancePromise;
    assert.equal(retentionCalls, 0, scenario.name);
    assert.equal(controller.entryMaintenance.status, 'failed', scenario.name);
  }
});

test('存档 root unavailable 或 ok:false 均在 outbox/窗口 admission 前 fail-closed', async () => {
  for (const rootResult of [
    { ok: false, available: false, code: 'ARCHIVE_ROOT_OFFLINE' },
    { ok: false, available: true, code: 'ARCHIVE_ROOT_RECOVERY_INCOMPLETE' }
  ]) {
    let outboxCalls = 0;
    const { controller, service } = createHarness();
    service.initialize = async () => rootResult;
    controller.flushOutbox = async () => {
      outboxCalls += 1;
      return { remaining: 0 };
    };
    await assert.rejects(
      controller.initialize(),
      (error) => error.code === rootResult.code
    );
    assert.equal(outboxCalls, 0);
  }
});

test('恢复批次清单读取失败时跳过通用扫尾并 fail-closed 阻止启动', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-controller-owner-list-failure-'));
  const warnings = [];
  const { controller, service } = createHarness({
    getProtectedInterruptedTaskBatchIds: async () => {
      throw Object.assign(new Error('side database offline'), {
        code: 'RECOVERY_EVIDENCE_UNAVAILABLE'
      });
    },
    logWarning: (...args) => warnings.push(args)
  });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const active = await controller.sink.createBatch({
    moduleId: 'acquiring-bill-currency',
    moduleCode: 'ACQUIRING',
    moduleName: '收单账单币种校验',
    operationKey: 'recoverable-evidence-offline',
    sourceOperation: 'acquiringBillCurrency:run',
    files: [{ filePath: '/tmp/acquiring-recovery-evidence.xlsx', role: 'input' }]
  });
  service.repository.getBatch(active.batchId).taskStatus = 'running';
  let sweepCalls = 0;
  service.markInterruptedTasks = async () => {
    sweepCalls += 1;
    return { ok: true, taskCount: 1, batchIds: [active.batchId] };
  };

  await assert.rejects(
    controller.initialize(),
    (error) => error && error.code === 'ARCHIVE_STARTUP_RECOVERY_EVIDENCE_UNAVAILABLE'
  );

  assert.equal(sweepCalls, 0);
  assert.equal(service.repository.getBatch(active.batchId).taskStatus, 'running');
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /跳过本次异常任务扫尾/);
  assert.equal(warnings[0][1].code, 'RECOVERY_EVIDENCE_UNAVAILABLE');
});

test('outbox remaining 与 interrupted sweep 失败均 fail-closed 且不进入 VCC gate', async () => {
  for (const scenario of ['outbox-remaining', 'sweep-failed']) {
    let hookCalls = 0;
    const { controller, service } = createHarness({
      postOutboxStartupHooks: [{
        hookName: 'VCC lineage',
        run: async () => { hookCalls += 1; }
      }]
    });
    controller.flushOutbox = async () => (
      scenario === 'outbox-remaining'
        ? { flushed: 0, discarded: 0, remaining: 1 }
        : { flushed: 0, discarded: 0, remaining: 0 }
    );
    service.markInterruptedTasks = async () => (
      scenario === 'sweep-failed'
        ? { ok: false, code: 'SWEEP_FAILED', message: 'sweep failed' }
        : { ok: true }
    );
    await assert.rejects(controller.initialize(), (error) => (
      scenario === 'outbox-remaining'
        ? error.code === 'ARCHIVE_STARTUP_OUTBOX_PENDING'
        : error.code === 'SWEEP_FAILED'
    ));
    assert.equal(hookCalls, 0);
  }
});

async function createDeleteHarness(options = {}) {
  const harness = createHarness(options);
  const created = await harness.controller.sink.createBatch({
    moduleId: 'toolbox', moduleCode: 'TOOL', moduleName: '工具箱',
    operationKey: 'delete-controller-operation', sourceOperation: 'toolbox:merge',
    files: [{ filePath: '/tmp/delete-controller-source.xlsx', role: 'input' }]
  });
  return { ...harness, created };
}

test('永久删除预检只读，凭证绑定窗口和批次且缺失凭证不可执行', async () => {
  const { controller, service, created } = await createDeleteHarness();
  let deletes = 0;
  service.deleteBatch = async () => { deletes += 1; return { ok: true, metadataDeleted: true, fullyDeleted: true }; };
  const prepared = await controller.prepareDeleteBatch(created.batchNumber, { senderId: 'window-1' });
  assert.equal(prepared.ok, true);
  assert.equal(deletes, 0, '只读预检和用户取消不得调用删除');
  assert.equal((await controller.deleteBatch(created.batchNumber)).code, 'ARCHIVE_DELETE_CONFIRMATION_EXPIRED');
  assert.equal((await controller.deleteBatch(created.batchNumber, prepared.confirmationToken, { senderId: 'window-2' })).code, 'ARCHIVE_DELETE_CONFIRMATION_EXPIRED');
  assert.equal((await controller.deleteBatch('999', prepared.confirmationToken, { senderId: 'window-1' })).code, 'ARCHIVE_DELETE_CONFIRMATION_EXPIRED');
  assert.equal(deletes, 0);
  const result = await controller.deleteBatch(created.batchNumber, prepared.confirmationToken, { senderId: 'window-1' });
  assert.equal(result.fullyDeleted, true);
  assert.equal(deletes, 1);
});

test('永久删除重复确认共用本次执行；未明确 fullyDeleted 时不得显示成功', async () => {
  const { controller, service, created } = await createDeleteHarness();
  let deletes = 0;
  service.deleteBatch = async () => {
    deletes += 1;
    await Promise.resolve();
    return { ok: true, metadataDeleted: true, cleanupJobId: 8, deletionId: 'delete-8' };
  };
  const prepared = await controller.prepareDeleteBatch(created.batchNumber);
  const results = await Promise.all([
    controller.deleteBatch(created.batchNumber, prepared.confirmationToken),
    controller.deleteBatch(created.batchNumber, prepared.confirmationToken)
  ]);
  assert.equal(deletes, 1);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].status, 'partial');
  assert.equal(results[0].fullyDeleted, false);
  assert.equal(results[0].cleanupJobId, 8);
});

test('终态通知未 ACK 时预检阻止；预检后新增目标通知也阻止提交且不隐式 flush', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-delete-admission-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const { controller, service, created } = await createDeleteHarness({ outboxStore });
  let deletes = 0;
  controller.flushOutbox = () => { throw new Error('预检不得 flush'); };
  service.deleteBatch = async () => { deletes += 1; return { ok: true, metadataDeleted: true, fullyDeleted: true }; };
  const prepared = await controller.prepareDeleteBatch(created.batchNumber);
  outboxStore.enqueue({ moduleId: 'toolbox', operationKey: 'delete-controller-operation',
    targetBatchId: created.batchId, files: [], terminalOutcome: { taskStatus: 'cancelled' } });
  assert.equal((await controller.prepareDeleteBatch(created.batchNumber)).code, 'ARCHIVE_DELETE_OWNER_PENDING');
  assert.equal((await controller.deleteBatch(created.batchNumber, prepared.confirmationToken)).code, 'ARCHIVE_DELETE_OWNER_PENDING');
  assert.equal(deletes, 0);
  assert.equal(outboxStore.list().length, 1);
  assert.ok(service.repository.getBatch(created.batchId));
});

test('恢复清单损坏与未结束迁移 journal 均拒绝永久删除预检', async () => {
  for (const kind of ['inventory', 'migration']) {
    const options = kind === 'inventory'
      ? { getProtectedInterruptedTaskBatchIds: async () => ({ batchIds: [], sweepUnsafe: true }) }
      : { storageRootManager: {
          isMaintenanceRequested: () => false,
          assertDeleteAllowed: async () => { const error = new Error('迁移清理未完成'); error.code = 'ARCHIVE_STORAGE_MIGRATION_PENDING'; throw error; }
        } };
    const { controller, created } = await createDeleteHarness(options);
    const result = await controller.prepareDeleteBatch(created.batchNumber);
    assert.equal(result.status, 'failed');
    assert.equal(result.code, kind === 'inventory' ? 'ARCHIVE_DELETE_OWNER_PENDING' : 'ARCHIVE_STORAGE_MIGRATION_PENDING');
  }
});

test('待完成删除独立于批次可见性列出并重试，保留任务身份和严格完成条件', async () => {
  const { controller, service } = createHarness();
  service.listDeleteCleanupJobs = async () => ({ ok: true, jobs: [{ id: 91, batchId: 123, batchNumber: '已移除批次', state: 'failed' }] });
  service.retryDeleteCleanupJob = async (id) => ({ ok: true, metadataDeleted: true, fullyDeleted: true, cleanupJobId: id, deletionId: 'completed-91' });
  assert.equal((await controller.listDeleteCleanupJobs()).jobs[0].id, 91);
  const result = await controller.retryDeleteCleanupJob(91);
  assert.equal(result.fullyDeleted, true);
  assert.equal(result.deletionId, 'completed-91');
});

// ── v3.2.26 平盘对账后端清空（spec D3 / D6，🔴 资金红线）─────────────────────────────────────────────
// 平盘不是已下线模块：遗留通知不留给旧版，按通用路径重放；重放后仍未消费的丢弃并记日志，不阻断存档中心初始化。
const POSITION_MODULE_ID = 'position-reconciliation-process';

function positionOperationOwner(taskRunId) {
  return {
    version: 1,
    kind: 'operation',
    operationContext: {
      taskRunId,
      taskKey: 'position-reconciliation:mappings:save',
      moduleId: POSITION_MODULE_ID,
      parentRunId: `${taskRunId}-parent`,
      operationKey: `position:${taskRunId}:mappings-save`
    }
  };
}

function positionTerminalOutcome(operationToken, taskStatus = 'succeeded') {
  return { taskStatus, metadata: {}, afterTerminal: { route: 'position-reconciliation', operationToken } };
}

function positionOutboxHarness(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-position-reset-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outboxStore = createArchiveOutboxStore(directory);
  const warnings = [];
  const finalized = [];
  const harness = createHarness({
    outboxStore,
    logWarning: (message, detail) => warnings.push({ message, detail }),
    onTerminalIntentFlushed: async (payload) => { finalized.push(payload.route); },
    ...options
  });
  return { ...harness, outboxStore, warnings, finalized };
}

test('平盘遗留 operation 终态通知按通用路径重放：写 Task Run 终态、执行遗留 route 收尾后移除', async (t) => {
  const { controller, service, outboxStore, warnings, finalized } = positionOutboxHarness(t);
  controller.persistTaskTerminalIntent({
    owner: positionOperationOwner('position-legacy-ok'),
    sourceOperation: 'position-reconciliation:mappings:save',
    terminalOutcome: positionTerminalOutcome('position-legacy-ok', 'cancelled')
  });
  assert.deepEqual(await controller.flushOutbox(), { flushed: 1, discarded: 0, remaining: 0 });
  assert.deepEqual(service.finishTaskRunCalls.map((call) => [call.taskRunId, call.outcome.taskStatus]), [
    ['position-legacy-ok', 'cancelled']
  ]);
  assert.deepEqual(finalized, [{ route: 'position-reconciliation', operationToken: 'position-legacy-ok' }]);
  assert.deepEqual(outboxStore.list(), []);
  assert.deepEqual(warnings, []);
});

test('平盘遗留终态通知重放未完成时丢弃并记日志；同批其他模块的通知照常保留', async (t) => {
  const { controller, service, outboxStore, warnings, finalized } = positionOutboxHarness(t, {
    finishTaskRun: (taskRunId, outcome) => (taskRunId.startsWith('position-')
      ? { ok: false, code: 'ARCHIVE_TASK_STATUS_CONFLICT', message: '状态冲突', taskRun: { taskRunId, status: 'cancelled' } }
      : { ok: true, taskRun: { taskRunId, status: outcome.taskStatus } }),
    onTerminalIntentFlushed: async (payload) => {
      if (payload.route.route === 'pre-fund-run') throw new Error('pre-fund receipt unavailable');
    }
  });
  // ① operation owner：Task Run 终态写入冲突。
  controller.persistTaskTerminalIntent({
    owner: positionOperationOwner('position-legacy-conflict'),
    sourceOperation: 'position-reconciliation:mappings:save',
    terminalOutcome: positionTerminalOutcome('position-legacy-conflict')
  });
  // ② file-batch owner：批次已不存在且没有删除收口凭证。
  controller.persistTaskTerminalIntent({
    owner: {
      version: 1,
      kind: 'file-batch',
      batchContext: {
        batchId: 77,
        batchNumber: '2026-08-18-077',
        taskRunId: 'position-legacy-file',
        taskKey: 'position-reconciliation:run:export',
        moduleId: POSITION_MODULE_ID,
        parentRunId: 'position-legacy-file-parent',
        operationKey: 'position:position-legacy-file:run-export'
      }
    },
    sourceOperation: 'position-reconciliation:run:export',
    terminalOutcome: positionTerminalOutcome('position-legacy-file')
  });
  // ③ 对照：保留模块的通知，业务收尾失败 → 必须原样保留供下次重试。
  controller.persistTaskTerminalIntent({
    owner: {
      version: 1,
      kind: 'operation',
      operationContext: {
        taskRunId: 'pre-fund-kept',
        taskKey: 'pre-fund-reconciliation:run',
        moduleId: 'pre-fund-reconciliation',
        parentRunId: 'pre-fund-kept-parent',
        operationKey: 'pre-fund:kept:run'
      }
    },
    sourceOperation: 'pre-fund-reconciliation:run',
    terminalOutcome: {
      taskStatus: 'succeeded', metadata: {}, afterTerminal: { route: 'pre-fund-run', taskRunId: 'pre-fund-kept' }
    }
  });
  assert.equal(outboxStore.list().length, 3);

  assert.deepEqual(await controller.flushOutbox(), { flushed: 0, discarded: 2, remaining: 1 });
  const kept = outboxStore.list();
  assert.equal(kept.length, 1);
  assert.equal(kept[0].payload.owner.operationContext.moduleId, 'pre-fund-reconciliation');
  assert.equal(service.finishFileTaskCalls.length, 0, '批次不存在时不得调用 finishFileTask');
  assert.deepEqual(finalized, [], '平盘通知未走到业务收尾');
  // 每条丢弃各记一条日志：通知已从 outbox 移除，日志须带上可追溯的 outbox 编号、通道、Task Run 与批次号。
  const discardLog = warnings.filter((item) => item.message.includes('平盘对账后端已清空'));
  assert.equal(discardLog.length, 2);
  const details = discardLog.map((item) => item.detail).sort();
  assert.match(details.find((detail) => detail.includes('position-legacy-conflict')),
    /^outbox=[0-9a-f-]{36} operation=position-reconciliation:mappings:save taskRun=position-legacy-conflict reason=replay-incomplete$/);
  assert.match(details.find((detail) => detail.includes('position-legacy-file')),
    /^outbox=[0-9a-f-]{36} operation=position-reconciliation:run:export taskRun=position-legacy-file batch=2026-08-18-077 reason=replay-incomplete$/);
  assert.equal(details.some((detail) => detail.includes('pre-fund-kept')), false);

  // 再次重放：没有可丢弃的平盘通知，也不重复记日志。
  assert.deepEqual(await controller.flushOutbox(), { flushed: 0, discarded: 0, remaining: 1 });
  assert.equal(warnings.filter((item) => item.message.includes('平盘对账后端已清空')).length, 2);
});

test('平盘遗留通知丢弃时先写处置日志再移除；移除失败时不阻断启动，通知留盘、下次重做并再记一次', async (t) => {
  const { controller, outboxStore, warnings } = positionOutboxHarness(t, {
    finishTaskRun: (taskRunId) => ({
      ok: false, code: 'ARCHIVE_TASK_STATUS_CONFLICT', message: '状态冲突', taskRun: { taskRunId, status: 'cancelled' }
    })
  });
  for (const taskRunId of ['position-order-a', 'position-order-b']) {
    controller.persistTaskTerminalIntent({
      owner: positionOperationOwner(taskRunId),
      sourceOperation: 'position-reconciliation:mappings:save',
      terminalOutcome: positionTerminalOutcome(taskRunId)
    });
  }
  const discardLogs = () => warnings.filter((item) => item.message.includes('平盘对账后端已清空'));
  const originalRemove = outboxStore.remove.bind(outboxStore);
  const loggedBeforeRemove = [];
  let removeCalls = 0;
  let occupied = true;
  outboxStore.remove = (id) => {
    removeCalls += 1;
    loggedBeforeRemove.push(discardLogs().some((item) => item.detail.startsWith(`outbox=${id} `)));
    // 第二条起移除失败（例如文件被占用）：此前已移除的那一条必须已经有日志。
    if (occupied && removeCalls >= 2) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    originalRemove(id);
  };

  // 移除失败不向外抛：留盘的通知不计入已丢弃，也不计入待重试数量。
  assert.deepEqual(await controller.flushOutbox(), { flushed: 0, discarded: 1, remaining: 0 });
  assert.deepEqual(loggedBeforeRemove, [true, true]);
  assert.equal(removeCalls, 2, '移除失败的通知本轮不再重复处理');
  assert.equal(outboxStore.list().length, 1, '移除失败的通知仍在 outbox');
  assert.equal(discardLogs().length, 2);
  const removeFailures = warnings.filter((item) => item.message.includes('通知移除失败'));
  assert.equal(removeFailures.length, 1);
  assert.match(removeFailures[0].detail, /^outbox=[0-9a-f-]{36} .*code=EBUSY$/);
  await controller.initialize(); // 存档中心初始化不被阻断
  assert.equal(outboxStore.list().length, 1, '移除仍失败时继续留盘');

  const logsWhileOccupied = discardLogs().length;
  assert.ok(logsWhileOccupied > 2, '重做时再记一次');
  assert.equal(loggedBeforeRemove.every(Boolean), true);

  occupied = false;
  assert.deepEqual(await controller.flushOutbox(), { flushed: 0, discarded: 1, remaining: 0 });
  assert.deepEqual(outboxStore.list(), []);
  assert.equal(discardLogs().length, logsWhileOccupied + 1);
});

test('平盘遗留通知重放时直接抛出错误：不论原因逐条丢弃并继续下一条；其他模块的抛错保持原有处理', async (t) => {
  // file-batch owner、批次仍在：重放要读取 Task Run，仓储对通知里的字段做校验时会直接抛出（不是返回失败）。
  const persistFileNotice = (harness, batchId, taskRunId, moduleId = POSITION_MODULE_ID) => {
    harness.batches.push({ id: batchId, batchNumber: `2026-08-18-${batchId}`, moduleId });
    harness.controller.persistTaskTerminalIntent({
      owner: {
        version: 1,
        kind: 'file-batch',
        batchContext: {
          batchId,
          batchNumber: `2026-08-18-${batchId}`,
          taskRunId,
          taskKey: moduleId === POSITION_MODULE_ID ? 'position-reconciliation:run:export' : 'pre-fund-reconciliation:export',
          moduleId,
          parentRunId: `${taskRunId}-parent`,
          operationKey: `${moduleId}:${taskRunId}:export`
        }
      },
      sourceOperation: moduleId === POSITION_MODULE_ID ? 'position-reconciliation:run:export' : 'pre-fund-reconciliation:export',
      terminalOutcome: moduleId === POSITION_MODULE_ID
        ? positionTerminalOutcome(taskRunId)
        : { taskStatus: 'succeeded', metadata: {} }
    });
  };
  const discardDetails = (warnings) => warnings
    .filter((item) => item.message.includes('平盘对账后端已清空')).map((item) => item.detail);

  // ① 失败即丢弃（spec D6）：字段非法、SQLite 约束、路径不存在，以及数据库被锁、磁盘 IO 这类可能自行恢复的故障，
  //   都丢弃并记日志，其余通知照常重放，不阻断启动。
  {
    const thrown = {
      'position-data-type': new TypeError('taskRunId 长度不能超过 256'),
      'position-data-constraint': Object.assign(new Error('UNIQUE constraint failed'), { code: 'ERR_SQLITE_ERROR', errcode: 2067 }),
      'position-data-missing-path': Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT', errno: -2, syscall: 'open' }),
      'position-db-locked': Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
      'position-disk-io': Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', errno: -5, syscall: 'read' })
    };
    const harness = positionOutboxHarness(t, {
      getTaskRun: (taskRunId) => {
        if (thrown[taskRunId]) throw thrown[taskRunId];
        return null;
      }
    });
    persistFileNotice(harness, 801, 'position-data-type');
    persistFileNotice(harness, 802, 'position-data-constraint');
    persistFileNotice(harness, 803, 'position-data-missing-path');
    persistFileNotice(harness, 804, 'position-db-locked');
    persistFileNotice(harness, 805, 'position-disk-io');
    harness.controller.persistTaskTerminalIntent({
      owner: positionOperationOwner('position-after-error'),
      sourceOperation: 'position-reconciliation:mappings:save',
      terminalOutcome: positionTerminalOutcome('position-after-error')
    });
    assert.deepEqual(await harness.controller.flushOutbox(), { flushed: 1, discarded: 5, remaining: 0 });
    assert.deepEqual(harness.outboxStore.list(), []);
    assert.deepEqual(harness.service.finishTaskRunCalls.map((call) => call.taskRunId), ['position-after-error'],
      '抛错的通知之后，其余通知继续重放');
    assert.equal(harness.service.finishFileTaskCalls.length, 0);
    const details = discardDetails(harness.warnings);
    assert.equal(details.length, 5);
    assert.equal(details.every((detail) => /^outbox=[0-9a-f-]{36} .*reason=replay-error$/.test(detail)), true,
      JSON.stringify(details));
    // 第二次重放不再有可处理的记录。
    assert.deepEqual(await harness.controller.flushOutbox(), { flushed: 0, discarded: 0, remaining: 0 });
  }

  // ② 对照：其他模块的通知重放抛出错误时不丢弃，抛出行为不变。
  {
    const harness = positionOutboxHarness(t, {
      getTaskRun: () => { throw new TypeError('taskRunId 长度不能超过 256'); }
    });
    persistFileNotice(harness, 821, 'pre-fund-data-error', 'pre-fund-reconciliation');
    await assert.rejects(harness.controller.flushOutbox(), TypeError);
    assert.equal(harness.outboxStore.list().length, 1);
    assert.deepEqual(discardDetails(harness.warnings), []);
  }
});

test('平盘遗留通知重放返回失败：不论原因一律丢弃并记日志，不留盘、不阻断启动', async (t) => {
  const discardDetails = (warnings) => warnings
    .filter((item) => item.message.includes('平盘对账后端已清空')).map((item) => item.detail);
  const enqueueCreateNotice = async (harness) => {
    harness.service.createBatch = async () => ({ ok: false, code: 'ARCHIVE_ERR_SQLITE_ERROR', message: '存档操作登记失败（ERR_SQLITE_ERROR）' });
    await harness.controller.sink.createBatch({
      moduleId: POSITION_MODULE_ID,
      moduleCode: 'POSITION',
      moduleName: '平盘对账数据处理',
      sourceOperation: 'position-reconciliation:bank:apply-import',
      operationKey: 'position:replay-failed:create',
      files: [{ filePath: '/tmp/position-replay-failed.xlsx', role: 'input' }]
    });
    assert.equal(harness.outboxStore.list().length, 1);
  };

  // ① 建批次 / 追加返回失败：数据库错误、存档位置变更中、存档盘离线、源文件不存在、约束冲突，处置相同。
  for (const [label, result] of [
    ['数据库错误', { ok: false, code: 'ARCHIVE_ERR_SQLITE_ERROR', message: 'x' }],
    ['存档位置正在变更', { ok: false, code: 'ARCHIVE_STORAGE_MAINTENANCE', message: 'x' }],
    ['存档根目录不可用', { ok: false, code: 'ARCHIVE_STORAGE_ROOT_UNAVAILABLE', message: 'x' }],
    ['约束冲突', { ok: false, code: 'ARCHIVE_SQLITE_CONSTRAINT_UNIQUE', message: 'x' }],
    ['源文件不存在', { ok: false, created: true, batch: { id: 32 }, results: [{ ok: false, code: 'ARCHIVE_ENOENT' }] }]
  ]) {
    const harness = positionOutboxHarness(t);
    await enqueueCreateNotice(harness);
    harness.service.createBatch = async () => result;
    assert.deepEqual(await harness.controller.flushOutbox(), { flushed: 0, discarded: 1, remaining: 0 }, label);
    assert.deepEqual(harness.outboxStore.list(), [], label);
    const details = discardDetails(harness.warnings);
    assert.equal(details.length, 1, label);
    assert.match(details[0], /reason=replay-incomplete$/, label);
  }

  // ② 重放内部捕获的错误（读取登记记录时数据库被锁）同样丢弃，不向外抛。
  {
    const harness = positionOutboxHarness(t);
    await enqueueCreateNotice(harness);
    harness.service.repository.getOperationIssuance = () => {
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    };
    assert.deepEqual(await harness.controller.flushOutbox(), { flushed: 0, discarded: 1, remaining: 0 });
    assert.deepEqual(harness.outboxStore.list(), []);
    assert.equal(discardDetails(harness.warnings).length, 1);
  }

  // ③ operation owner：写 Task Run 终态时抛错（数据库被锁）同样丢弃。
  {
    const harness = positionOutboxHarness(t, {
      finishTaskRun: () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); }
    });
    harness.controller.persistTaskTerminalIntent({
      owner: positionOperationOwner('position-busy-terminal'),
      sourceOperation: 'position-reconciliation:mappings:save',
      terminalOutcome: positionTerminalOutcome('position-busy-terminal')
    });
    assert.deepEqual(await harness.controller.flushOutbox(), { flushed: 0, discarded: 1, remaining: 0 });
    assert.deepEqual(harness.outboxStore.list(), []);
    await harness.controller.initialize(); // 不阻断存档中心初始化
  }
});

test('平盘遗留建批次通知的附件没有全部归档成功时不算重放成功：按未完成丢弃并记日志，控制器不再重放任务终态', async (t) => {
  const harness = positionOutboxHarness(t);
  harness.service.createBatch = async () => ({ ok: false, code: 'ARCHIVE_ENOENT', message: '源文件不存在' });
  await harness.controller.sink.createBatch({
    moduleId: POSITION_MODULE_ID,
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:bank:apply-import',
    operationKey: 'position:partial:create',
    files: [
      { filePath: '/tmp/position-partial-bank.xlsx', role: 'input' },
      { filePath: '/tmp/position-partial-result.xlsx', role: 'output' }
    ]
  });
  harness.outboxStore.merge(harness.outboxStore.list()[0].id, {
    terminalOutcome: { taskStatus: 'succeeded', metadata: {} }
  });
  // 文件被占用：服务为失败的附件登记了元数据并返回附件编号，但内容没有归档。
  harness.service.createBatch = async () => ({
    ok: false,
    created: true,
    batch: { id: 41, batchNumber: 'POSITION-20260818-041', archiveStatus: 'failed', failedArtifactCount: 1 },
    results: [
      { ok: false, status: 'failed', code: 'ARCHIVE_EBUSY', artifact: { id: 1 } },
      { ok: true, status: 'ready', artifact: { id: 2 } }
    ]
  });
  let terminalCalls = 0;
  for (const name of ['completeTaskBatch', 'failTaskBatch', 'cancelTaskBatch']) {
    harness.service[name] = async () => { terminalCalls += 1; return { ok: true, batch: { id: 41 } }; };
  }

  assert.deepEqual(await harness.controller.flushOutbox(), { flushed: 0, discarded: 1, remaining: 0 });
  assert.deepEqual(harness.outboxStore.list(), []);
  assert.equal(terminalCalls, 0, '附件未全部归档时控制器不再重放任务终态');
  const details = harness.warnings.filter((item) => item.message.includes('平盘对账后端已清空')).map((item) => item.detail);
  assert.equal(details.length, 1);
  assert.match(details[0], /^outbox=[0-9a-f-]{36} operation=position-reconciliation:bank:apply-import batchId=41 reason=replay-incomplete$/);
});

test('对应批次已永久删除的平盘遗留通知：确认处置日志后移除，不复活批次；日志未写入时留盘', async (t) => {
  let logAvailable = false;
  const warnings = [];
  const harness = positionOutboxHarness(t, {
    logWarning: (message, detail) => {
      if (!logAvailable) return false;
      warnings.push({ message, detail });
      return true;
    }
  });
  let createCalls = 0;
  const failingCreate = async () => ({ ok: false, code: 'ARCHIVE_ENOENT', message: '源文件不存在' });
  harness.service.createBatch = failingCreate;
  await harness.controller.sink.createBatch({
    moduleId: POSITION_MODULE_ID,
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:run',
    operationKey: 'position:deleted-batch',
    files: [{ filePath: '/tmp/position-deleted-batch.xlsx', role: 'input' }]
  });
  harness.service.createBatch = async () => { createCalls += 1; return failingCreate(); };
  harness.service.appendFiles = async () => { createCalls += 1; return failingCreate(); };
  harness.service.repository.getOperationIssuance = () => ({ deletedAt: '2026-08-18T00:00:00.000Z', batchNumber: 'POSITION-20260818-001' });

  assert.deepEqual(await harness.controller.flushOutbox(), { flushed: 0, discarded: 0, remaining: 0 });
  assert.equal(harness.outboxStore.list().length, 1, '没有审计记录就不移除');

  logAvailable = true;
  assert.deepEqual(await harness.controller.flushOutbox(), { flushed: 0, discarded: 1, remaining: 0 });
  assert.deepEqual(harness.outboxStore.list(), []);
  assert.equal(createCalls, 0, '已删除批次不得重建或追加');
  const details = warnings.filter((item) => item.message.includes('平盘对账后端已清空')).map((item) => item.detail);
  assert.equal(details.length, 1);
  assert.match(details[0], /^outbox=[0-9a-f-]{36} operation=position-reconciliation:run reason=batch-deleted$/);
});

test('无 owner 的平盘追加通知被丢弃时，处置日志带目标批次 ID', async (t) => {
  const harness = positionOutboxHarness(t);
  harness.service.appendFiles = async () => ({ ok: false, code: 'ARCHIVE_BATCH_NOT_FOUND', message: '批次不存在' });
  for (const targetBatchId of [55, 56]) {
    harness.outboxStore.enqueue({
      moduleId: POSITION_MODULE_ID,
      moduleCode: 'POSITION',
      moduleName: '平盘对账数据处理',
      sourceOperation: 'position-reconciliation:run:export',
      operationKey: `position:append:${targetBatchId}`,
      targetBatchId,
      files: [{ filePath: `/tmp/position-append-${targetBatchId}.xlsx`, role: 'output' }]
    });
  }
  // 非法的目标批次值不写进日志。
  harness.outboxStore.enqueue({
    moduleId: POSITION_MODULE_ID,
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:run:export',
    operationKey: 'position:append:invalid',
    files: [{ filePath: '/tmp/position-append-invalid.xlsx', role: 'output' }]
  });
  harness.service.createBatch = async () => ({ ok: false, code: 'ARCHIVE_ENOENT', message: '源文件不存在' });

  assert.deepEqual(await harness.controller.flushOutbox(), { flushed: 0, discarded: 3, remaining: 0 });
  const details = harness.warnings.filter((item) => item.message.includes('平盘对账后端已清空'))
    .map((item) => item.detail.replace(/^outbox=\S+ /, '')).sort();
  assert.deepEqual(details, [
    'operation=position-reconciliation:run:export batchId=55 reason=replay-incomplete',
    'operation=position-reconciliation:run:export batchId=56 reason=replay-incomplete',
    'operation=position-reconciliation:run:export reason=replay-incomplete'
  ]);
});

test('平盘遗留通知的处置日志未确认写入时不移除通知，也不阻断启动；日志恢复后再处置', async (t) => {
  for (const [label, brokenLog] of [
    ['日志入口返回写入失败', () => false],
    ['日志入口抛错', () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); }]
  ]) {
    let logAvailable = false;
    const warnings = [];
    const { controller, outboxStore } = positionOutboxHarness(t, {
      finishTaskRun: (taskRunId) => ({
        ok: false, code: 'ARCHIVE_TASK_STATUS_CONFLICT', message: '状态冲突', taskRun: { taskRunId, status: 'cancelled' }
      }),
      logWarning: (message, detail) => {
        if (!logAvailable) return brokenLog();
        warnings.push({ message, detail });
        return true;
      }
    });
    // 三条分别走到三种丢弃原因：owner 无效、终态意图无效、重放未完成。
    outboxStore.enqueue({
      version: 2, owner: 'corrupted', moduleId: POSITION_MODULE_ID,
      sourceOperation: 'position-reconciliation:mappings:save', files: [],
      terminalOutcome: positionTerminalOutcome('position-unlogged-owner')
    });
    outboxStore.enqueue({
      version: 2, owner: positionOperationOwner('position-unlogged-intent'), moduleId: POSITION_MODULE_ID,
      operationKey: 'position:position-unlogged-intent:mappings-save',
      sourceOperation: 'position-reconciliation:mappings:save', files: [],
      terminalOutcome: { taskStatus: 'succeeded', metadata: {}, afterTerminal: { route: 'position-anomaly-report', operationToken: 'x' } }
    });
    controller.persistTaskTerminalIntent({
      owner: positionOperationOwner('position-unlogged-replay'),
      sourceOperation: 'position-reconciliation:mappings:save',
      terminalOutcome: positionTerminalOutcome('position-unlogged-replay')
    });

    assert.deepEqual(await controller.flushOutbox(), { flushed: 0, discarded: 0, remaining: 0 }, label);
    assert.equal(outboxStore.list().length, 3, `${label}：没有审计记录就不移除`);
    await controller.initialize(); // 留盘的通知不计入待重试数量，存档中心初始化不被阻断
    assert.equal(outboxStore.list().length, 3, label);

    logAvailable = true;
    assert.deepEqual(await controller.flushOutbox(), { flushed: 0, discarded: 3, remaining: 0 }, label);
    assert.deepEqual(outboxStore.list(), [], label);
    assert.deepEqual(
      warnings.filter((item) => item.message.includes('平盘对账后端已清空'))
        .map((item) => item.detail.replace(/^.* reason=/, '')).sort(),
      ['owner-invalid', 'replay-incomplete', 'terminal-intent-invalid'],
      label
    );
  }
});

test('平盘遗留通知的 owner 无法解析：归属可独立确认的丢弃，归属不明或冲突的仍交给通用路径', async (t) => {
  const record = (owner, moduleId) => ({
    version: 2,
    owner,
    ...(moduleId === undefined ? {} : { moduleId }),
    sourceOperation: 'position-reconciliation:mappings:save',
    files: [],
    terminalOutcome: positionTerminalOutcome('position-owner-invalid')
  });
  const incompleteOperationOwner = (moduleId) => {
    const owner = positionOperationOwner('position-owner-invalid');
    delete owner.operationContext.parentRunId; // 缺一个必填字段
    owner.operationContext.moduleId = moduleId;
    return owner;
  };

  // ① 可独立确认：owner 与顶层的 moduleId 都是平盘；旧格式 owner（字段直接在 owner 上）；owner 不是对象但顶层声明平盘。
  {
    const { controller, service, outboxStore, warnings } = positionOutboxHarness(t);
    outboxStore.enqueue(record(incompleteOperationOwner(POSITION_MODULE_ID), POSITION_MODULE_ID));
    outboxStore.enqueue(record({ batchId: 'not-a-number', moduleId: POSITION_MODULE_ID, taskRunId: 'position-legacy-v0' }));
    outboxStore.enqueue(record('corrupted', POSITION_MODULE_ID));
    controller.persistTaskTerminalIntent({
      owner: positionOperationOwner('position-legacy-valid'),
      sourceOperation: 'position-reconciliation:mappings:save',
      terminalOutcome: positionTerminalOutcome('position-legacy-valid')
    });

    assert.deepEqual(await controller.flushOutbox(), { flushed: 1, discarded: 3, remaining: 0 });
    assert.deepEqual(outboxStore.list(), []);
    assert.deepEqual(service.finishTaskRunCalls.map((call) => call.taskRunId), ['position-legacy-valid'],
      'owner 无效的通知不写 Task Run');
    const details = warnings.filter((item) => item.message.includes('平盘对账后端已清空')).map((item) => item.detail);
    assert.equal(details.length, 3);
    assert.equal(details.every((detail) => /^outbox=[0-9a-f-]{36} .*reason=owner-invalid$/.test(detail)), true);
    assert.equal(details.some((detail) => detail.includes('taskRun=position-owner-invalid')), true);
    assert.equal(details.some((detail) => detail.includes('taskRun=position-legacy-v0')), true);
  }

  // ② 归属不明（没有任何 moduleId 声明）或声明冲突：不丢弃，通用路径照旧报错，通知留盘。
  for (const [label, payload] of [
    ['没有 moduleId 声明', record('corrupted')],
    ['顶层是平盘、owner 声明其他模块', record(incompleteOperationOwner('pre-fund-reconciliation'), POSITION_MODULE_ID)],
    ['owner 声明平盘、顶层是其他模块', record(incompleteOperationOwner(POSITION_MODULE_ID), 'pre-fund-reconciliation')]
  ]) {
    const { controller, outboxStore, warnings } = positionOutboxHarness(t);
    outboxStore.enqueue(payload);
    await assert.rejects(controller.flushOutbox(), TypeError, label);
    assert.equal(outboxStore.list().length, 1, label);
    assert.deepEqual(warnings.filter((item) => item.message.includes('平盘对账后端已清空')), [], label);
  }
});

test('平盘遗留通知的终态意图无法解析时先丢弃，不写 Task Run、不阻断其余通知重放', async (t) => {
  const { controller, service, outboxStore, warnings } = positionOutboxHarness(t);
  const base = (taskRunId, afterTerminal) => ({
    version: 2,
    owner: positionOperationOwner(taskRunId),
    moduleId: POSITION_MODULE_ID,
    operationKey: `position:${taskRunId}:mappings-save`,
    sourceOperation: 'position-reconciliation:mappings:save',
    files: [],
    terminalOutcome: { taskStatus: 'succeeded', metadata: {}, afterTerminal }
  });
  // 旧版写入、当前登记无法规范化的两种形态：令牌为空、route 未登记。
  outboxStore.enqueue(base('position-empty-token', { route: 'position-reconciliation', operationToken: ' ' }));
  outboxStore.enqueue(base('position-unknown-route', { route: 'position-anomaly-report', operationToken: 'x' }));
  controller.persistTaskTerminalIntent({
    owner: positionOperationOwner('position-legacy-valid'),
    sourceOperation: 'position-reconciliation:mappings:save',
    terminalOutcome: positionTerminalOutcome('position-legacy-valid')
  });

  assert.deepEqual(await controller.flushOutbox(), { flushed: 1, discarded: 2, remaining: 0 });
  assert.deepEqual(service.finishTaskRunCalls.map((call) => call.taskRunId), ['position-legacy-valid']);
  assert.deepEqual(outboxStore.list(), []);
  const discardLog = warnings.filter((item) => item.message.includes('平盘对账后端已清空'));
  assert.equal(discardLog.length, 2);
  assert.equal(discardLog.every((item) => /^outbox=[0-9a-f-]{36} .*reason=terminal-intent-invalid$/.test(item.detail)), true);
});

test('平盘遗留的建批次通知重放失败时丢弃，存档中心初始化不再被它阻断', async (t) => {
  const { controller, service, outboxStore, warnings } = positionOutboxHarness(t);
  service.createBatch = async () => ({ ok: false, code: 'ARCHIVE_ENOENT', message: '源文件不存在' });
  const created = await controller.sink.createBatch({
    moduleId: POSITION_MODULE_ID,
    moduleCode: 'POSITION',
    moduleName: '平盘对账数据处理',
    sourceOperation: 'position-reconciliation:bank:apply-import',
    metadata: { positionOperationToken: 'position-legacy-create' },
    files: [{ filePath: '/tmp/position-legacy-bank.xlsx', role: 'input' }]
  });
  assert.match(created.batchId, /^outbox:/);
  assert.equal(outboxStore.list().length, 1);

  await controller.initialize();
  assert.deepEqual(outboxStore.list(), []);
  assert.deepEqual(controller.listUnresolvedSourcePaths(), [], '丢弃后不再保护其源文件路径');
  assert.equal(warnings.filter((item) => item.message.includes('平盘对账后端已清空')).length, 1);
});

test('平盘批次的附件按编号打开或另存均按不存在处理（存档隐藏）', async () => {
  const { controller, service } = createHarness();
  const created = await controller.sink.createBatch({
    moduleId: 'new-account', moduleCode: 'NEW', moduleName: '新开账户余额账单生成',
    sourceOperation: 'new-account:generate', files: [{ filePath: '/tmp/result.xlsx', role: 'output' }]
  });
  const detail = await controller.getBatch(created.batchNumber);
  const fileRefId = detail.batch.files[0].fileRefId;
  service.repository.getBatch(created.batchId).moduleId = POSITION_MODULE_ID;
  let touched = 0;
  controller.showSaveDialog = async () => { touched += 1; return { canceled: false, filePath: '/tmp/copy.xlsx' }; };
  service.openReadonlyCopy = async () => { touched += 1; return { ok: true }; };
  service.saveAs = async () => { touched += 1; return { ok: true, filePath: '/tmp/copy.xlsx' }; };
  for (const result of [await controller.openFile(fileRefId), await controller.saveAs(fileRefId)]) {
    assert.equal(result.status, 'failed');
    assert.equal(result.message, '存档文件不存在');
  }
  assert.equal(touched, 0);
});

test('到期清理的收口凭证：仅平盘且 Task Run 已终态时放宽；进行中或其他模块照常要求', (t) => {
  const statuses = new Map();
  const { controller, outboxStore } = positionOutboxHarness(t, {
    getTaskRun: (taskRunId) => (statuses.has(taskRunId) ? { taskRunId, status: statuses.get(taskRunId) } : null)
  });
  const batch = (moduleId, taskRunId) => ({
    id: 31, batchNumber: '2026-11-01-031', moduleId, taskRunId,
    taskKey: `${moduleId}:run`, parentRunId: `${taskRunId}-parent`, operationKey: `${moduleId}:${taskRunId}`
  });
  const missingProof = { code: 'ARCHIVE_DELETE_OWNER_COMPLETION_REQUIRED' };

  for (const status of ['succeeded', 'failed', 'cancelled', 'interrupted']) {
    statuses.set('position-settled', status);
    assert.match(controller._deleteOwnerInventory(batch(POSITION_MODULE_ID, 'position-settled')), /^[0-9a-f]{64}$/, status);
  }
  for (const status of ['reserved', 'running']) {
    statuses.set('position-active', status);
    assert.throws(() => controller._deleteOwnerInventory(batch(POSITION_MODULE_ID, 'position-active')), missingProof, status);
  }
  statuses.set('pre-fund-settled', 'succeeded');
  assert.throws(() => controller._deleteOwnerInventory(batch('pre-fund-reconciliation', 'pre-fund-settled')), missingProof);
  statuses.set('retired-settled', 'succeeded');
  assert.throws(() => controller._deleteOwnerInventory(batch('biz-op-recon', 'retired-settled')), missingProof);

  // 终态通知命中检查不放宽：同一批次仍有平盘通知未收口时拒绝。
  statuses.set('position-settled', 'succeeded');
  outboxStore.enqueue({
    version: 2,
    owner: { version: 1, kind: 'file-batch', batchContext: {
      batchId: 31, batchNumber: '2026-11-01-031', taskRunId: 'position-settled',
      taskKey: 'position-reconciliation:run:export', moduleId: POSITION_MODULE_ID,
      parentRunId: 'position-settled-parent', operationKey: `${POSITION_MODULE_ID}:position-settled`
    } },
    moduleId: POSITION_MODULE_ID,
    operationKey: `${POSITION_MODULE_ID}:position-settled`,
    sourceOperation: 'position-reconciliation:run:export',
    files: [],
    targetBatchId: 31,
    terminalOutcome: positionTerminalOutcome('position-settled')
  });
  assert.throws(() => controller._deleteOwnerInventory(batch(POSITION_MODULE_ID, 'position-settled')), {
    code: 'ARCHIVE_DELETE_OWNER_PENDING'
  });
});
