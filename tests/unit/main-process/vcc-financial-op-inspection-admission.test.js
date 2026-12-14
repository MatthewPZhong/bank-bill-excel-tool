'use strict';

// 选文件预检与正式导入：按可用内存选档后运行，以及等待、取消、退回原来单线程方式的全过程（经 Service 入口）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const yauzl = require('yauzl');
const { ensureVccFinancialOpTablesSupport } = require('../../../src/backend/vcc-financial-op-db/migrations');
const repository = require('../../../src/backend/vcc-financial-op-db/repository');
const { createVccFinancialOpService } = require('../../../src/main-process/vcc-financial-op-service');
const { createVccImportAdmission } = require('../../../src/main-process/vcc-financial-op-import-admission');
const { ADMISSION_OPERATION } = require('../../../src/main-process/vcc-financial-op-diagnostics');
const { createResourceGovernor } = require('../../../src/main-process/background-execution/resource-governor');
const { createExperimentalMemoryPolicy } = require('../../../src/main-process/execution-descriptors/memory-profiles');
const { inventoryForGovernor, memoryActivitySnapshot, observeMemoryCarrier, registerMemoryGovernor, runMemoryActivity,
  sealMemoryActivityInventory } = require('../../../src/main-process/memory-activity');
const { serializeError } = require('../../../src/main-process/serialize-error');

const GIB = 1024 ** 3;
const FILES = Object.freeze(['/数据/甲.xlsx', '/数据/乙.xlsx', '/数据/丙.xlsx']);

class FakeWorker extends EventEmitter {
  constructor(filename, options) {
    super();
    this.entry = path.basename(filename);
    this.options = options;
    this.action = options.workerData.action;
    this.payload = options.workerData.payload;
    this.sent = [];
    this.terminateCount = 0;
  }

  postMessage(message) { this.sent.push(message); }

  async terminate() {
    this.terminateCount += 1;
    this.emit('exit', 1);
    return 1;
  }

  finish(result) {
    this.emit('message', { type: 'result', result });
    this.emit('exit', 0);
  }

  fail(message, code) {
    this.emit('message', { type: 'error', error: serializeError(Object.assign(new Error(message), { code })) });
    this.emit('exit', 0);
  }
}

// 真实资源管理器、真实档位、真实活动登记；只替换 Worker、系统可用内存和核数。
function fixture(t, { availableBytes = 8 * GIB, admissionOptions = {}, ...serviceOptions } = {}) {
  sealMemoryActivityInventory();
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  ensureVccFinancialOpTablesSupport(db);
  const governor = createResourceGovernor({
    budgets: { cpuSlots: 4, workerThreadSlots: 5, utilityProcessSlots: 1, ioHeavySlots: 2, memoryBytes: 4 * GIB },
    memoryAdmission: createExperimentalMemoryPolicy({
      sampleMemory: () => ({ availableBytes, sampledAt: Date.now() }),
      inventory: () => inventoryForGovernor(() => governor)
    })
  });
  const unregister = registerMemoryGovernor(governor);
  const admission = createVccImportAdmission({ governor, isActionQualified: () => true, retryIntervalMs: 5, maxWaitMs: 60000, ...admissionOptions });
  const workers = [];
  const diagnostics = [];
  const progress = [];
  const service = createVccFinancialOpService({
    database: { db, dbPath: ':memory:' },
    assetsDir: '',
    availableParallelism: 20,
    // 与生产默认一致：Worker 登记为“增长未知”的载体，直到真正退出。
    workerFactory: (filename, options) => observeMemoryCarrier(() => {
      const worker = new FakeWorker(filename, options);
      workers.push(worker);
      return worker;
    }),
    importAdmissionProvider: () => admission,
    operationDiagnosticLogger: (event) => diagnostics.push(event),
    ...serviceOptions
  });
  t.after(async () => {
    await admission.close();
    for (const worker of workers) worker.emit('exit', 0);
    await service.terminate();
    assert.equal(unregister(), true, '内存额度必须全部归还');
    db.close();
  });
  const reasons = () => diagnostics.filter((event) => event.operation === ADMISSION_OPERATION).map((event) => event.reason);
  const inspect = (files = FILES) => service.inspectSelectedFiles([...files], (event) => progress.push(event), null, '2026-11');
  const importOne = (taskRunId = 'import-task-1') => {
    const files = [{ filePath: '/数据/充值.xlsx', sourceType: 'recharge_refund' }];
    return service.importSelectedFiles({ targetMonth: '2026-11', files }, (event) => progress.push(event), {
      batchId: 1, batchNumber: 'VCCFINOP-1', taskRunId, taskKey: 'vccFinancialOp:import:apply',
      moduleId: 'vcc-financial-op', parentRunId: taskRunId, operationKey: taskRunId
    }, [{ ...files[0], sourceOrdinal: 1, sha256: 'a'.repeat(64), sizeBytes: 1, taskRunId, archiveArtifactId: 1 }]);
  };
  return { db, service, governor, admission, workers, diagnostics, progress, reasons, inspect, importOne };
}

const tick = (milliseconds = 0) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function until(condition) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return;
    await tick(5);
  }
  assert.fail('等待的情形没有出现');
}

// 占住一个“增长未知”的后台任务，返回结束它的函数。
function occupy() {
  let end;
  const work = runMemoryActivity(() => new Promise((resolve) => { end = resolve; }));
  return async () => { end(); await work; };
}

// 导入账期的拒付明细状态由主进程附在计划上，与用哪种方式预检无关。
function assertDisputeStatus(plan) {
  assert.deepEqual([plan.disputeStatus.targetMonth, plan.disputeStatus.state], ['2026-11', 'none']);
}

function inspected(name) {
  return { physicalFileId: name, fileName: `${name}.xlsx`, sources: [{ sourceId: `${name}-1` }] };
}

test('取得档位后每个文件一个线程同时预检，按选择顺序合并成一份计划', async (t) => {
  const f = fixture(t);
  const inspecting = f.inspect();
  await until(() => f.workers.length === 3);
  assert.deepEqual(f.workers.map((worker) => [worker.entry, worker.action, path.basename(worker.payload.filePath)]),
    [['inspect-worker-entry.js', 'inspect-file', '甲.xlsx'], ['inspect-worker-entry.js', 'inspect-file', '乙.xlsx'], ['inspect-worker-entry.js', 'inspect-file', '丙.xlsx']]);
  assert.equal(f.workers[0].options.resourceLimits.maxOldGenerationSizeMb, 384);
  assert.equal(f.workers[0].payload.memoryLimits.phaseMemoryBytes, 512 * 1024 ** 2);
  await assert.rejects(f.service.validateImportPlan({}), { code: 'active-vcc-task' });
  f.workers[2].finish(inspected('丙'));
  f.workers[0].finish(inspected('甲'));
  f.workers[1].finish(inspected('乙'));
  const plan = await inspecting;
  assert.deepEqual(plan.physicalFiles.map((file) => file.fileName), ['甲.xlsx', '乙.xlsx', '丙.xlsx']);
  assert.deepEqual(plan.sources.map((source) => source.sourceId), ['甲-1', '乙-1', '丙-1']);
  assert.equal(plan.targetMonth, '2026-11');
  assertDisputeStatus(plan);
  assert.deepEqual(f.reasons(), ['admitted']);
  assert.equal(f.service._taskStateForTests().active, false);
  assert.equal(f.governor.snapshot().activeLeaseCount, 0);
});

test('重复选择的文件只检查一次；线程数不超过文件数', async (t) => {
  const f = fixture(t);
  const inspecting = f.inspect([FILES[0], FILES[0]]);
  await until(() => f.workers.length === 1);
  f.workers[0].finish(inspected('甲'));
  assert.equal((await inspecting).physicalFiles.length, 1);
  assert.equal(f.diagnostics.find((event) => event.operation === ADMISSION_OPERATION).profileId, 'vcc-inspect-x1-v2');
});

test('本次 IPC 自己的活动登记不会挡住自己的申请', async (t) => {
  const f = fixture(t);
  const ipc = runMemoryActivity(() => f.inspect([FILES[0]]));
  await until(() => f.workers.length === 1);
  assert.deepEqual(memoryActivitySnapshot().blockers.map((item) => item.kind), ['carrier'], '只剩预检线程自己');
  f.workers[0].finish(inspected('甲'));
  await ipc;
  assert.deepEqual(f.reasons(), ['admitted']);
  assert.deepEqual(memoryActivitySnapshot().blockers, []);
});

test('排队时占住任务位、回报等待时间，可以随时取消', async (t) => {
  const f = fixture(t);
  const release = occupy();
  const inspecting = f.inspect();
  const rejected = assert.rejects(inspecting, { code: 'vcc-import-cancelled', message: '已取消预检' });
  await until(() => f.progress.length > 0);
  assert.equal(f.progress[0].phase, 'waiting');
  assert.equal(f.progress[0].maxWaitMs, 60000);
  assert.equal(f.service._taskStateForTests().action, 'inspect-plan');
  await assert.rejects(f.inspect(), { code: 'active-vcc-task' });
  assert.deepEqual(await f.service.cancelActiveTask(), { status: 'cancelled', forced: false });
  await rejected;
  assert.equal(f.workers.length, 0);
  assert.equal(f.service._taskStateForTests().active, false);
  await release();
});

test('申请内存之前数工作表卡住时也能取消，并立即让出任务位', async (t) => {
  t.mock.method(yauzl, 'open', () => {});
  const f = fixture(t, { cancelTimeoutMs: 5000 });
  const rejected = assert.rejects(f.inspect(), { code: 'vcc-import-cancelled', message: '已取消预检' });
  await tick(10);
  assert.equal(f.service._taskStateForTests().action, 'inspect-plan');
  assert.deepEqual(await f.service.cancelActiveTask(), { status: 'cancelled', forced: false });
  await rejected;
  assert.equal(f.workers.length, 0);
  assert.equal(f.service._taskStateForTests().active, false);
  assert.deepEqual(f.reasons(), [], '还没有申请内存');
});

test('单线程预检与正式导入也在专用的临时目录里读取，线程退出后整个删除', async (t) => {
  const f = fixture(t, { importAdmissionProvider: null });
  for (const start of [f.inspect, f.importOne]) {
    const running = start().then(() => null, () => null);
    await until(() => f.workers.at(-1)?.listenerCount('exit') > 0);
    const worker = f.workers.at(-1);
    const { TMPDIR, TEMP, TMP } = worker.options.env;
    assert.deepEqual([TEMP, TMP, path.dirname(TMPDIR)], [TMPDIR, TMPDIR, os.tmpdir()]);
    fs.mkdirSync(path.join(TMPDIR, 'sst'));
    fs.writeFileSync(path.join(TMPDIR, 'sst', 'sst.bin'), '原表文字');
    await worker.terminate();
    assert.equal(fs.existsSync(TMPDIR), false, '强制结束返回时已经删完');
    await running;
  }
  const finishing = f.inspect();
  await until(() => f.workers.length === 3);
  const { TMPDIR } = f.workers[2].options.env;
  f.workers[2].emit('message', { type: 'result', result: { planId: '计划' } });
  await finishing;
  assert.equal(fs.existsSync(TMPDIR), false, '交回结果后不等线程退出就删除');
  assert.deepEqual(f.workers.map((worker) => worker.action), ['inspect-plan', 'import', 'inspect-plan']);
});

test('多个线程运行时取消：逐个通知，全部退出后才报已取消', async (t) => {
  const f = fixture(t);
  const rejected = assert.rejects(f.inspect(), { code: 'vcc-import-cancelled' });
  await until(() => f.workers.length === 3);
  const cancelling = f.service.cancelActiveTask();
  await tick();
  assert.ok(f.workers.every((worker) => worker.sent.some((message) => message.type === 'cancel')));
  assert.equal(f.service._taskStateForTests().active, true);
  for (const worker of f.workers) worker.fail('已取消预检', 'vcc-import-cancelled');
  assert.deepEqual(await cancelling, { status: 'cancelled', forced: false });
  await rejected;
});

test('取消后迟迟不结束的线程，到时强制结束', async (t) => {
  const f = fixture(t, { cancelTimeoutMs: 20 });
  const rejected = assert.rejects(f.inspect(), { code: 'vcc-import-cancelled' });
  await until(() => f.workers.length === 3);
  assert.deepEqual(await f.service.cancelActiveTask(), { status: 'cancelled', forced: true });
  await rejected;
  assert.ok(f.workers.every((worker) => worker.terminateCount === 1));
});

test('等满最长时间改按原来的单线程方式，期间仍可取消', async (t) => {
  const f = fixture(t, { admissionOptions: { maxWaitMs: 20 } });
  const release = occupy();
  const inspecting = f.inspect();
  await until(() => f.workers.length === 1);
  const [worker] = f.workers;
  assert.deepEqual([worker.entry, worker.action], ['worker-entry.js', 'inspect-plan']);
  assert.deepEqual(worker.payload.filePaths, [...FILES]);
  assert.equal(worker.options.resourceLimits, undefined, '原来的方式不设内存上限');
  assert.deepEqual(f.reasons(), ['wait-timeout']);
  worker.finish({ planId: '原来的计划' });
  const plan = await inspecting;
  assert.equal(plan.planId, '原来的计划');
  assertDisputeStatus(plan);
  assert.equal(f.service._taskStateForTests().active, false);

  const second = f.inspect();
  const rejected = assert.rejects(second, { code: 'vcc-import-cancelled' });
  await until(() => f.workers.length === 2);
  const cancelling = f.service.cancelActiveTask();
  await until(() => f.workers[1].sent.length === 1);
  f.workers[1].fail('已取消预检', 'vcc-import-cancelled');
  assert.deepEqual(await cancelling, { status: 'cancelled', forced: false });
  await rejected;
  await release();
});

test('线程内存超过额度时自动改用原来的方式重来；本次启动内不再使用档位', async (t) => {
  for (const [code, breakWorker] of [
    ['ERR_WORKER_OUT_OF_MEMORY', (worker) => { worker.emit('error', Object.assign(new Error('heap'), { code: 'ERR_WORKER_OUT_OF_MEMORY' })); worker.emit('exit', 1); }],
    ['EXECUTION_MEMORY_LIMIT_EXCEEDED', (worker) => worker.fail('超过额度', 'EXECUTION_MEMORY_LIMIT_EXCEEDED')]
  ]) {
    const f = fixture(t);
    const inspecting = f.inspect([FILES[0], FILES[1]]);
    await until(() => f.workers.length === 2);
    breakWorker(f.workers[0]);
    f.workers[1].fail('已取消预检', 'vcc-import-cancelled');
    await until(() => f.workers.length === 3);
    assert.equal(f.workers[2].action, 'inspect-plan', code);
    f.workers[2].finish({ planId: code });
    const plan = await inspecting;
    assert.equal(plan.planId, code);
    assertDisputeStatus(plan);

    const next = f.inspect([FILES[0]]);
    assert.equal(f.workers[3].action, 'inspect-plan');
    f.workers[3].finish({ planId: '第二次' });
    await next;
    assert.deepEqual(f.reasons(), ['admitted', 'limit-exceeded', 'limit-exceeded']);
  }
});

test('系统可用内存即将耗尽时直接报错，不再启动更占内存的原来方式', async (t) => {
  const f = fixture(t);
  const rejected = assert.rejects(f.inspect([FILES[0]]), { code: 'EXECUTION_SYSTEM_MEMORY_PRESSURE' });
  await until(() => f.workers.length === 1);
  f.workers[0].fail('系统可用内存不足', 'EXECUTION_SYSTEM_MEMORY_PRESSURE');
  await rejected;
  assert.equal(f.workers.length, 1);
});

test('文件本身有问题时原样报错，不会重来', async (t) => {
  const f = fixture(t);
  const rejected = assert.rejects(f.inspect([FILES[0]]), { code: 'vcc-import-plan-invalid', message: '表头重复' });
  await until(() => f.workers.length === 1);
  f.workers[0].fail('表头重复', 'vcc-import-plan-invalid');
  await rejected;
  assert.equal(f.workers.length, 1);
  assert.deepEqual(f.reasons(), ['admitted']);
});

test('没有可用的准入对象时与原来完全一样：立即启动一个不限内存的线程', async (t) => {
  for (const [importAdmissionProvider, reasons] of [
    [null, []],
    [() => null, ['unqualified']],
    [() => ({ isAvailable: () => false }), ['unqualified']],
    [() => { throw new Error('后台 runtime 正在关闭'); }, ['admission-failed']]
  ]) {
    const f = fixture(t, { importAdmissionProvider });
    const inspecting = f.inspect();
    await Promise.resolve();
    assert.equal(f.workers.length, 1);
    assert.deepEqual([f.workers[0].entry, f.workers[0].action], ['worker-entry.js', 'inspect-plan']);
    assert.deepEqual(f.workers[0].payload.filePaths, [...FILES]);
    assert.equal(Object.hasOwn(f.workers[0].options, 'resourceLimits'), false);
    f.workers[0].finish({ planId: '计划' });
    const plan = await inspecting;
    assert.equal(plan.planId, '计划');
    assertDisputeStatus(plan);
    assert.deepEqual(f.reasons(), reasons);
  }
});

test('独占的低内存拆分正在运行时，原来的方式先等它结束，等待中可以取消', async (t) => {
  // 预检档位不可用（总预算太小）时直接走原来的方式；此时另一个模块持有独占的低内存租约。
  const f = fixture(t, { availableBytes: 400 * 1024 ** 2, admissionOptions: { maxWaitMs: 1 } });
  const low = await f.governor.acquirePhaseLease({ ownerKey: 'toolbox-split-read', actionKey: 'toolbox:split:prepare', operationKey: 'scan',
    resources: { cpuSlots: 1, workerThreadSlots: 1, utilityProcessSlots: 0, ioHeavySlots: 1, memoryBytes: 0 }, timeoutMs: 100 });
  assert.equal(low.memoryMode, 'low');
  const rejected = assert.rejects(f.inspect(), { code: 'vcc-import-cancelled' });
  await until(() => f.progress.some((event) => event.phase === 'waiting' && event.waitedMs === null));
  assert.equal(f.workers.length, 0);
  assert.deepEqual(await f.service.cancelActiveTask(), { status: 'cancelled', forced: false });
  await rejected;

  const inspecting = f.inspect();
  await until(() => f.progress.filter((event) => event.waitedMs === null).length >= 2);
  low.release();
  await until(() => f.workers.length === 1);
  f.workers[0].finish({ planId: '计划' });
  assert.equal((await inspecting).planId, '计划');
});

// ---- 正式导入 ----

test('正式导入取得档位后仍是一个线程，只多了读取预算和读取阶段的内存份额，不设堆上限', async (t) => {
  const f = fixture(t);
  const importing = f.importOne();
  await until(() => f.workers.length === 1);
  const [worker] = f.workers;
  assert.deepEqual([worker.entry, worker.action, worker.payload.batchId], ['worker-entry.js', 'import', 'import-task-1']);
  assert.equal(Object.hasOwn(worker.options, 'resourceLimits'), false);
  assert.equal(worker.payload.memoryLimits.phaseMemoryBytes, GIB);
  assert.equal(worker.payload.readerBudgets.directReadCacheBytes, 32 * 1024 ** 2);
  worker.finish({ status: 'success', batchId: 'import-task-1', records: [] });
  assert.equal((await importing).status, 'success');
  assert.deepEqual(f.reasons(), ['admitted']);
  assert.equal(f.governor.snapshot().activeLeaseCount, 0);
});

test('正式导入排队时取消：不启动线程，也不留下导入批次', async (t) => {
  const f = fixture(t);
  const release = occupy();
  const rejected = assert.rejects(f.importOne(), { code: 'vcc-import-cancelled', message: 'VCC 财务OP导入已取消，数据未进入有效数据集' });
  await until(() => f.progress.length > 0);
  assert.equal(f.progress[0].phase, 'waiting');
  assert.deepEqual(await f.service.cancelActiveTask(), { status: 'cancelled', forced: false });
  await rejected;
  assert.equal(f.workers.length, 0);
  assert.equal(repository.getImportBatch(f.db, 'import-task-1') ?? null, null);
  await release();
});

test('正式导入读取途中超过额度：批次记为失败、不自动重来；再次导入改用原来的方式', async (t) => {
  const f = fixture(t);
  const importing = f.importOne();
  const rejected = assert.rejects(importing, (error) => /超过后台线程的额度/.test(error.message) && /重新导入/.test(error.detailLines[0]));
  await until(() => f.workers.length === 1);
  repository.createImportBatch(f.db, { id: 'import-task-1', targetMonth: '2026-11', fileCount: 1 });
  f.workers[0].fail('当前阶段内存超出获批额度', 'EXECUTION_MEMORY_LIMIT_EXCEEDED');
  await rejected;
  assert.equal(f.workers.length, 1);
  assert.equal(repository.getImportBatch(f.db, 'import-task-1').status, 'failed');

  const next = f.importOne('import-task-2');
  assert.equal(f.workers.length, 2);
  assert.equal(Object.hasOwn(f.workers[1].payload, 'memoryLimits'), false);
  f.workers[1].finish({ status: 'success', batchId: 'import-task-2', records: [] });
  await next;
  assert.deepEqual(f.reasons(), ['admitted', 'limit-exceeded']);
});

test('正式导入没有设堆上限，线程仍内存不足时按原来的错误处理，不提示换一种方式重来', async (t) => {
  const f = fixture(t);
  const rejected = assert.rejects(f.importOne(), (error) => error.code === 'ERR_WORKER_OUT_OF_MEMORY' && error.message === 'heap' && !error.detailLines);
  await until(() => f.workers.length === 1);
  repository.createImportBatch(f.db, { id: 'import-task-1', targetMonth: '2026-11', fileCount: 1 });
  f.workers[0].emit('error', Object.assign(new Error('heap'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
  f.workers[0].emit('exit', 1);
  await rejected;
  assert.equal(repository.getImportBatch(f.db, 'import-task-1').status, 'failed');
  const next = f.importOne('import-task-2');
  await until(() => f.workers.length === 2);
  assert.ok(f.workers[1].payload.memoryLimits, '下一次仍可申请内存档位');
  f.workers[1].finish({ status: 'success', batchId: 'import-task-2', records: [] });
  await next;
});

test('退出时先关闭准入：等待中的预检结束，任务位释放', async (t) => {
  const f = fixture(t);
  const release = occupy();
  const rejected = assert.rejects(f.inspect(), { code: 'vcc-import-cancelled' });
  await until(() => f.progress.length > 0);
  assert.deepEqual(await f.admission.close(), { closed: true, unclosedCount: 0 });
  await rejected;
  assert.equal(f.service._taskStateForTests().active, false);
  await release();
});
