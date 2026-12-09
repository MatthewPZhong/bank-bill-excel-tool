'use strict';
// G2 任务适配器与 G1 恢复协调器组合验证。
// v3.2.26 平盘对账后端清空后，领域样例由原 Position owner/adapter 改为仍在的生产件：
//   passthrough 任务适配器（经 createTaskAdapterRegistry 解析）＋前置资金终态 route（pre-fund-run）；
//   任务取注册表里的真实策略：文件任务 pre-fund-reconciliation:export，无文件任务 pre-fund-reconciliation:run。
// 覆盖：TaskLifecycle、SQLite task/manifest、文件 outbox、G1 协调器的启动顺序；
//   终态已持久化后 receipt ack 故障、业务提交后归档故障、outbox owner 与 route 身份错配拒绝、
//   无文件任务终态写入失败，以及两次关闭重开后的幂等。
// 夹具：业务提交与前置资金 run receipt（待 ack / 已 ack）落在隔离 SQLite 表；getService() 返回的服务
//   只实现 acknowledgeRunByTaskRun。不替代真实前置资金引擎、Excel 引擎或 Electron 崩溃验收。
// 与原 Position 样例相比的变化（前置资金 route 的真实合同决定，不是夹具取舍）：
//   - pre-fund-run 的 finalize 只接受 operation owner（finalizePreFundTerminalIntent），文件批次 owner
//     带这条 route 时 live hook 与重放都会被拒绝。所以「终态已持久化后 ack 故障」「owner 错配」改在
//     无文件任务上验证；文件任务不带终态 route（与生产的前置资金导出一致），只保留「归档未完成 →
//     原批次重放」。原「文件任务 + 领域后处理故障 → 文件批次 outbox 回放」这一组合不再有生产样例。
//   - 无文件任务终态成功后的 live ack 故障，TaskLifecycle 只告警、不写 outbox（生产由前置资金自己的
//     receipt 扫描恢复，不在本脚本范围）；因此 ack 故障注入在首次重启重放时：终态先写成功，
//     ack 失败后 outbox 原样保留。
//   - 平盘的领域 pending 设置键（businessState / archiveState）没有通用对应物，相关断言改为
//     receipt 表的待 ack 状态（无文件任务）与 outbox / Task Run 状态（文件任务）。
// 用法：node scripts/integration/task-adapter-recovery.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createArchiveService } = require('../../src/main-process/archive-center/archive-service');
const { createArchiveCenterController } = require('../../src/main-process/archive-center/controller');
const { createArchiveOutboxStore } = require('../../src/main-process/archive-center/outbox-store');
const { createTerminalRouteRegistry } = require('../../src/main-process/archive-center/terminal-route-registry');
const { createTaskLifecycle } = require('../../src/main-process/archive-center/task-lifecycle');
const {
  createTaskPolicyRegistry
} = require('../../src/main-process/execution-descriptors/composition');
const { createBusinessFlowResolver } = require('../../src/main-process/archive-center/business-flow-resolver');
const { createArchiveOperationTracker } = require('../../src/main-process/archive-center/operation-tracker');
const { createIpcTaskContext } = require('../../src/main-process/archive-center/ipc-task-contract');
const { normalizeFilePlanV1 } = require('../../src/main-process/archive-center/file-plan');
const { createBusinessOperationRegistry } = require('../../src/main-process/business-operation-registry');
const { createApplicationRecoveryCoordinator } = require('../../src/main-process/application-recovery/coordinator');
const {
  createPreFundTerminalRouteRegistration,
  preFundRunTerminalRoute
} = require('../../src/main-process/pre-fund-archive-lineage');
const { createPassthroughTaskAdapter } = require('../../src/main-process/task-adapters/passthrough');
const { createTaskAdapterRegistry } = require('../../src/main-process/task-adapters/registry');
const { createPreparedResourceScope } = require('../../src/main-process/task-adapters/prepared-resources');

const FILE_CHANNEL = 'pre-fund-reconciliation:export';
const NO_FILE_CHANNEL = 'pre-fund-reconciliation:run';
const OWNER_MISMATCH_MESSAGE = '前置资金 terminal outbox owner 与 run receipt 不一致';
const ACK_FAULT_MESSAGE = '注入终态后的前置资金 receipt ack 失败';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-adapter-recovery-'));
const policyRegistry = createTaskPolicyRegistry();
let passed = 0;

function fixture(name) {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { recursive: true });
  const inputPath = path.join(directory, 'input.csv');
  fs.writeFileSync(inputPath, 'fixture-input\n');
  return { directory, inputPath, outputPath: path.join(directory, 'output.csv'), taskRunId: `pre-fund-${name}` };
}

function boot(material, faults = {}) {
  const db = new DatabaseSync(path.join(material.directory, 'main.sqlite'));
  const sideDb = new DatabaseSync(path.join(material.directory, 'business.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS fixture_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  sideDb.exec('CREATE TABLE IF NOT EXISTS business_commits (task_run_id TEXT PRIMARY KEY, result TEXT NOT NULL)');
  // 前置资金 run receipt 的夹具表：acknowledged_at 为空即领域侧仍待 ack；ack_count 记录实际落库的 ack 次数。
  sideDb.exec(`CREATE TABLE IF NOT EXISTS run_receipts (
    archive_task_run_id TEXT PRIMARY KEY,
    acknowledged_at TEXT,
    ack_count INTEGER NOT NULL DEFAULT 0
  )`);
  const diagnostics = [];
  const events = [];
  let ackCalls = 0;
  let ackFaultArmed = faults.acknowledgeOnce === true;
  let service;
  const settings = {
    getSetting(name) { return db.prepare('SELECT value FROM fixture_settings WHERE name = ?').get(name)?.value || ''; },
    setSetting(name, value) {
      db.prepare('INSERT INTO fixture_settings(name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value')
        .run(name, String(value));
    },
    listTemplates: () => []
  };
  const readReceipt = (taskRunId) => sideDb
    .prepare('SELECT * FROM run_receipts WHERE archive_task_run_id = ?').get(taskRunId) || null;
  const businessService = {
    persistenceCheckpoint() {
      return { identity: 'fixture-business-db', generation: sideDb.prepare('SELECT COUNT(*) AS count FROM business_commits').get().count };
    },
    // 与生产 PreFundReconciliationService.acknowledgeRunByTaskRun 同义：按 TaskRun 找 receipt 并幂等确认。
    // owner 与 route 的身份校验不在这里，由生产 finalizePreFundTerminalIntent 在调用前完成。
    acknowledgeRunByTaskRun(taskRunId) {
      ackCalls += 1;
      if (ackFaultArmed) {
        ackFaultArmed = false;
        // 故障只发生在 durable terminal 写入之后，不模拟未提交的任务。
        assert.equal(service.repository.getTaskRun(taskRunId).status, 'succeeded');
        throw Object.assign(new Error(ACK_FAULT_MESSAGE), { code: 'FIXTURE_RECEIPT_ACK_FAILED' });
      }
      const updated = sideDb.prepare(`UPDATE run_receipts
        SET acknowledged_at = COALESCE(acknowledged_at, CURRENT_TIMESTAMP), ack_count = ack_count + 1
        WHERE archive_task_run_id = ?`).run(taskRunId);
      if (updated.changes !== 1) throw new Error('前置资金 TaskRun 对应的业务 run receipt 不存在');
      return readReceipt(taskRunId);
    }
  };
  service = createArchiveService({ database: db, rootDir: path.join(material.directory, 'archive') });
  const routes = createTerminalRouteRegistry([
    createPreFundTerminalRouteRegistration({ getService: () => businessService })
  ]);
  const outbox = createArchiveOutboxStore(path.join(material.directory, 'outbox'));
  const application = createApplicationRecoveryCoordinator({
    platform: {
      async scanAndRecover() { events.push('platform'); return { sourceCount: 0 }; },
      async recoverSource() { assert.fail('本夹具没有平台发布源'); }
    },
    participants: [{
      id: 'pre-fund-task-fixture', ownerName: 'Pre-fund task fixture',
      preflight: async () => { events.push('preflight'); businessService.persistenceCheckpoint(); },
      recoverOwner: async () => {
        events.push('owner');
        // 与 G1 相同，领域先确认自己的持久化可用，再让 Controller 重放原 owner 的 outbox。
        assert.ok(businessService.persistenceCheckpoint());
      },
      postOutbox: async () => { events.push('post-outbox'); assert.equal(outbox.list().length, 0); }
    }]
  });
  const controller = createArchiveCenterController({ service, database: settings, outboxStore: outbox,
    terminalRouteRegistry: routes,
    recoverInterruptedTaskOwners: application.archiveOwnerHooks(),
    postOutboxStartupHooks: application.postOutboxHooks(),
    logWarning: (...args) => diagnostics.push(args) });
  const bor = createBusinessOperationRegistry();
  const lifecycle = createTaskLifecycle({ businessOperationRegistry: bor, archiveService: service,
    flowResolver: createBusinessFlowResolver({ archiveService: service }),
    operationTracker: createArchiveOperationTracker({ sink: controller.sink }),
    persistTerminalIntent: (payload) => controller.persistTaskTerminalIntent(payload),
    onArchiveWarning: (warning) => diagnostics.push(warning) });
  if (faults.artifactSettlement) {
    service.settleManifestArtifacts = async () => ({ ok: false, durable: false, message: '注入归档副本写入失败' });
  }
  if (faults.operationTerminal) {
    service.finishTaskRun = async () => ({ ok: false, code: 'FIXTURE_TERMINAL_WRITE_FAILED', message: '注入无文件任务终态写入失败' });
  }
  return { db, sideDb, service, controller, routes, lifecycle, application, outbox, diagnostics, events, bor,
    ackCalls: () => ackCalls,
    readReceipt,
    hasDiagnostic: (text) => diagnostics.some((entry) => JSON.stringify(entry).includes(text)),
    async initialize() {
      await application.platformFacade.scanAndRecover();
      await application.preflight();
      try {
        const result = await controller.initialize();
        application.completeArchiveInitialization(result);
      } catch (error) {
        application.failArchiveInitialization(error);
        throw error;
      }
    },
    close() { sideDb.close(); db.close(); }
  };
}

// 与 Main 的 runArchiveAwareOperation 同一接法：prepared → adapter invocation → TaskLifecycle。
// 无文件任务按前置资金 run handler 的写法带终态 route；routeTaskRunId 只在错配场景里与任务身份不同。
async function executeTask(host, material, { noFile = false, routeTaskRunId = material.taskRunId } = {}) {
  const channel = noFile ? NO_FILE_CHANNEL : FILE_CHANNEL;
  const policy = policyRegistry.require(channel);
  assert.equal(policy.taskKind, noFile ? 'no-file' : 'file');
  assert.equal(policy.allocation, noFile ? 'none' : 'eager');
  const prepared = { proceed: true, taskRunId: material.taskRunId,
    onAbandon() { assert.fail('已经执行业务，不得再次 abandon'); } };
  if (noFile) {
    const route = preFundRunTerminalRoute(routeTaskRunId);
    prepared.afterTerminal = host.routes.createAfterTerminal(route);
    prepared.afterTerminalIntent = route;
  } else {
    prepared.filePlan = normalizeFilePlanV1({ version: 1, allocation: 'eager',
      inputs: [{ filePath: material.inputPath, role: 'input', sourceOperation: channel }],
      outputs: [{ filePath: material.outputPath, role: 'output', sourceOperation: channel }] });
  }
  const registry = createTaskAdapterRegistry({
    adapters: [createPassthroughTaskAdapter()],
    taskBindings: [{ taskKey: policy.taskKey, adapterId: 'passthrough' }]
  });
  const invocation = registry.resolve(policy.taskKey).createInvocation({ meta: { channel }, policy, prepared, args: [] });
  assert.equal(invocation.identity.taskRunId, material.taskRunId);
  const scope = createPreparedResourceScope(prepared);
  let context;
  const result = await scope.run(() => {
    scope.enterLifecycle();
    const payload = {
      meta: { channel }, policy, prepared, ...invocation.identity,
      ...(policy.startsNewFlow ? {} : { explicitParentRunId: `flow-${material.taskRunId}` }),
      afterTerminalIntent: invocation.afterTerminalIntent, afterTerminal: invocation.afterTerminal,
      execute(ownerContext, controls) {
        context = ownerContext;
        const taskContext = createIpcTaskContext(ownerContext, controls);
        return invocation.execute({ taskContext, controls,
          markExecuteStarted: scope.markExecuteStarted,
          async executeBusiness() {
            assert.deepEqual(scope.snapshot(), { owner: 'execution', abandonAttempted: false });
            const taskRunId = taskContext.operationContext.taskRunId;
            assert.equal(taskRunId, material.taskRunId);
            // 业务提交与待 ack 的 run receipt 同一事务落库，对应前置资金 run 在侧库里的提交。
            host.sideDb.exec('BEGIN IMMEDIATE');
            try {
              host.sideDb.prepare('INSERT INTO business_commits(task_run_id, result) VALUES (?, ?)')
                .run(taskRunId, 'committed');
              if (noFile) host.sideDb.prepare('INSERT INTO run_receipts(archive_task_run_id) VALUES (?)').run(taskRunId);
              host.sideDb.exec('COMMIT');
            } catch (error) {
              host.sideDb.exec('ROLLBACK');
              throw error;
            }
            if (!noFile) {
              fs.writeFileSync(material.outputPath, 'fixture-output\n');
              // 与生产文件任务相同，由业务闭包按 artifactKey 结算；这里一次结算完整 manifest（输入 + 输出）。
              const { inputs, outputs } = taskContext.fileEvidence.filePlan;
              await taskContext.settleArtifacts({
                files: [...inputs, ...outputs].map((item) => ({ artifactKey: item.artifactKey }))
              });
            }
            return { status: 'ok', committed: true };
          }
        });
      }
    };
    if (noFile) return host.lifecycle.runOperationOnly(payload);
    return host.lifecycle.runFileTask({ ...payload, filePlanResolver: () => prepared.filePlan });
  });
  assert.deepEqual(result, { status: 'ok', committed: true });
  assert.deepEqual(scope.snapshot(), { owner: 'execution', abandonAttempted: false });
  assert.equal(host.bor.listActive().length, 0);
  return context;
}

function assertBusinessCommitted(host, material) {
  const rows = host.sideDb.prepare('SELECT * FROM business_commits').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task_run_id, material.taskRunId);
  assert.equal(rows[0].result, 'committed');
  assert.equal(fs.readFileSync(material.inputPath, 'utf8'), 'fixture-input\n');
}

function assertReceiptPending(host, taskRunId) {
  const receipt = host.readReceipt(taskRunId);
  assert.ok(receipt, `receipt 应存在：${taskRunId}`);
  assert.equal(receipt.acknowledged_at, null);
  assert.equal(receipt.ack_count, 0);
}

// 无文件任务终态写入失败后的现场：只留一条 operation owner 的 outbox，业务已提交、receipt 待 ack。
function assertOperationOutboxRetained(host, material, routeTaskRunId = material.taskRunId) {
  const records = host.outbox.list();
  assert.equal(records.length, 1);
  const { owner, terminalOutcome } = records[0].payload;
  assert.equal(owner.kind, 'operation');
  assert.equal(owner.operationContext.taskRunId, material.taskRunId);
  assert.equal(owner.operationContext.taskKey, NO_FILE_CHANNEL);
  assert.equal(terminalOutcome.taskStatus, 'succeeded');
  assert.deepEqual(terminalOutcome.afterTerminal, { route: 'pre-fund-run', taskRunId: routeTaskRunId });
  assert.notEqual(host.service.repository.getTaskRun(material.taskRunId).status, 'succeeded');
  assert.equal(host.db.prepare('SELECT COUNT(*) AS count FROM archive_batches').get().count, 0);
  assert.equal(host.ackCalls(), 0);
  assertReceiptPending(host, material.taskRunId);
  assertBusinessCommitted(host, material);
}

async function recoverTwice(material, context, { noFile = false, untouchedReceiptId = null } = {}) {
  let archiveSnapshot;
  let acknowledgedAt;
  for (let restart = 0; restart < 2; restart += 1) {
    const host = boot(material);
    try {
      await host.initialize();
      assert.deepEqual(host.events, ['platform', 'preflight', 'owner', 'post-outbox']);
      assert.equal(host.application.snapshot().phase, 'ready');
      assert.equal(host.application.snapshot().platformScanCompleted, true);
      assert.equal(host.outbox.list().length, 0);
      assert.equal(host.service.repository.getTaskRun(material.taskRunId).status, 'succeeded');
      assert.equal(host.db.prepare('SELECT COUNT(*) AS count FROM archive_task_runs').get().count, 1);
      assertBusinessCommitted(host, material);
      if (noFile) {
        // receipt 只确认一次：首次重启由 route 重放确认，再次重启不再调用，确认时间不变。
        assert.equal(host.ackCalls(), restart === 0 ? 1 : 0);
        const receipt = host.readReceipt(material.taskRunId);
        assert.ok(receipt.acknowledged_at);
        assert.equal(receipt.ack_count, 1);
        if (acknowledgedAt) assert.equal(receipt.acknowledged_at, acknowledgedAt);
        acknowledgedAt = receipt.acknowledged_at;
        if (untouchedReceiptId) assertReceiptPending(host, untouchedReceiptId);
        assert.equal(host.db.prepare('SELECT COUNT(*) AS count FROM archive_batches').get().count, 0);
        assert.equal(fs.existsSync(material.outputPath), false);
      } else {
        const batch = host.service.repository.getBatchDetail(context.batchId);
        assert.equal(batch.taskStatus, 'succeeded');
        assert.equal(batch.artifacts.length, 2);
        assert.ok(batch.artifacts.every((artifact) => artifact.status === 'ready'));
        for (const artifact of batch.artifacts) {
          const archivedBytes = fs.readFileSync(path.join(material.directory, 'archive', artifact.blob.relativePath));
          assert.equal(crypto.createHash('sha256').update(archivedBytes).digest('hex'), artifact.blob.sha256);
          assert.equal(archivedBytes.toString(), artifact.role === 'input' ? 'fixture-input\n' : 'fixture-output\n');
        }
        assert.equal(host.db.prepare('SELECT COUNT(*) AS count FROM archive_batches').get().count, 1);
        assert.equal(fs.readFileSync(material.outputPath, 'utf8'), 'fixture-output\n');
        const snapshot = JSON.stringify(batch.artifacts);
        if (archiveSnapshot) assert.equal(snapshot, archiveSnapshot);
        archiveSnapshot = snapshot;
        // 文件任务不带终态 route：收口凭证由存档中心登记，领域侧没有 receipt 可确认。
        const proof = host.service.repository.getOwnerTerminalCompletion(
          { version: 1, kind: 'file-batch', batchContext: context }
        );
        assert.equal(proof.terminalStatus, 'succeeded');
        assert.equal(proof.afterTerminal, null);
        assert.equal(host.ackCalls(), 0);
        assert.equal(host.sideDb.prepare('SELECT COUNT(*) AS count FROM run_receipts').get().count, 0);
      }
      assert.equal((await host.controller.flushOutbox()).flushed, 0);
    } finally { host.close(); }
  }
}

async function check(name, run) {
  await run();
  passed += 1;
  process.stdout.write(`PASS ${name}\n`);
}

async function main() {
  await check('终态已持久化后 receipt ack 故障，outbox 原样保留，G1 重启回放且二次重启幂等', async () => {
    const material = fixture('terminal-ack');
    const host = boot(material, { operationTerminal: true });
    let context;
    let outboxBefore;
    try {
      await host.initialize();
      context = await executeTask(host, material, { noFile: true });
      assertOperationOutboxRetained(host, material);
      outboxBefore = JSON.stringify(host.outbox.list());
    } finally { host.close(); }
    const faulted = boot(material, { acknowledgeOnce: true });
    try {
      await assert.rejects(faulted.initialize(), { code: 'ARCHIVE_STARTUP_OUTBOX_PENDING' });
      assert.deepEqual(faulted.events, ['platform', 'preflight', 'owner']);
      assert.equal(faulted.application.snapshot().phase, 'failed');
      // 终态已写成功，ack 被调用一次并失败：receipt 仍待 ack，outbox 不得被消费。
      assert.equal(faulted.service.repository.getTaskRun(material.taskRunId).status, 'succeeded');
      assert.equal(faulted.ackCalls(), 1);
      assertReceiptPending(faulted, material.taskRunId);
      assert.equal(JSON.stringify(faulted.outbox.list()), outboxBefore);
      assert.ok(faulted.hasDiagnostic(ACK_FAULT_MESSAGE));
      assertBusinessCommitted(faulted, material);
    } finally { faulted.close(); }
    await recoverTwice(material, context, { noFile: true });
  });
  await check('业务已提交而 artifact 归档失败，保留 outbox 并在重启完成原批次', async () => {
    const material = fixture('archive-incomplete');
    const host = boot(material, { artifactSettlement: true });
    let context;
    try {
      await host.initialize();
      context = await executeTask(host, material);
      const records = host.outbox.list();
      assert.equal(records.length, 1);
      assert.equal(records[0].payload.owner.kind, 'file-batch');
      assert.equal(records[0].payload.owner.batchContext.batchId, context.batchId);
      assert.equal(records[0].payload.owner.batchContext.taskRunId, material.taskRunId);
      assert.equal(records[0].payload.terminalOutcome.taskStatus, 'succeeded');
      assert.equal(records[0].payload.terminalOutcome.afterTerminal, undefined);
      // 首次结算的证据（输入 + 输出两个 artifactKey）随 outbox 持久化，重放按它在原批次补归档。
      assert.equal(records[0].payload.settleFiles.length, 2);
      assert.notEqual(host.service.repository.getTaskRun(material.taskRunId).status, 'succeeded');
      assertBusinessCommitted(host, material);
      assert.equal(fs.readFileSync(material.outputPath, 'utf8'), 'fixture-output\n');
    } finally { host.close(); }
    await recoverTwice(material, context);
  });
  await check('outbox owner 与 route 指向的 run receipt 不一致时禁止 ack，保留材料，修正身份后才能继续', async () => {
    const material = fixture('owner-mismatch');
    const otherRunId = `${material.taskRunId}-other-run`;
    const initial = boot(material, { operationTerminal: true });
    let context;
    let outboxBefore;
    try {
      await initial.initialize();
      // 另一次 run 留下的待 ack receipt；本任务的终态 route 被错误地指向它。
      initial.sideDb.prepare('INSERT INTO run_receipts(archive_task_run_id) VALUES (?)').run(otherRunId);
      context = await executeTask(initial, material, { noFile: true, routeTaskRunId: otherRunId });
      assertOperationOutboxRetained(initial, material, otherRunId);
      outboxBefore = JSON.stringify(initial.outbox.list());
    } finally { initial.close(); }
    const restarted = boot(material);
    try {
      await assert.rejects(restarted.initialize(), { code: 'ARCHIVE_STARTUP_OUTBOX_PENDING' });
      assert.deepEqual(restarted.events, ['platform', 'preflight', 'owner']);
      assert.equal(restarted.application.snapshot().phase, 'failed');
      // 拒绝来自生产 finalizePreFundTerminalIntent 的 owner 校验：两张 receipt 都没有被确认。
      assert.equal(restarted.ackCalls(), 0);
      assertReceiptPending(restarted, material.taskRunId);
      assertReceiptPending(restarted, otherRunId);
      assert.equal(JSON.stringify(restarted.outbox.list()), outboxBefore);
      assert.ok(restarted.hasDiagnostic(OWNER_MISMATCH_MESSAGE));
      assertBusinessCommitted(restarted, material);
      // 仅夹具修复自己注入的错误 route，模拟正确身份重新可用；生产不会改写 outbox。
      // outbox 记录带完整性校验且拒绝改写终态意图，只能删除后经 Controller 原接口重新登记。
      const [stale] = restarted.outbox.list();
      restarted.outbox.remove(stale.id);
      restarted.controller.persistTaskTerminalIntent({
        owner: stale.payload.owner,
        sourceOperation: stale.payload.sourceOperation,
        terminalOutcome: { ...stale.payload.terminalOutcome, afterTerminal: preFundRunTerminalRoute(material.taskRunId) }
      });
    } finally { restarted.close(); }
    await recoverTwice(material, context, { noFile: true, untouchedReceiptId: otherRunId });
  });
  await check('无文件任务终态写入失败后持久 operation owner 重放，不创建文件批次或重执行业务', async () => {
    const material = fixture('operation-terminal');
    const host = boot(material, { operationTerminal: true });
    let context;
    try {
      await host.initialize();
      context = await executeTask(host, material, { noFile: true });
      assertOperationOutboxRetained(host, material);
      assert.equal(Object.prototype.hasOwnProperty.call(context, 'batchId'), false);
    } finally { host.close(); }
    await recoverTwice(material, context, { noFile: true });
  });
  process.stdout.write(`==== ${passed}/${passed} PASS ====\n`);
}
main().catch((error) => { console.error('FAILURES', error); process.exitCode = 1; })
  .finally(() => fs.rmSync(root, { recursive: true, force: true }));
