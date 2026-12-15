'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { runResultWorkbookWorker, acquireResultExportLease, RESULT_EXPORT_RESOURCES } =
  require('../../../src/main-process/vcc-financial-op-result-workbook-runner');
const { createResourceGovernor } = require('../../../src/main-process/background-execution/resource-governor');
const { createPlatformResourceEnvelope } = require('../../../src/main-process/background-execution/resource-budget');
const { createProductionMemoryPolicy } = require('../../../src/main-process/execution-descriptors/memory-profiles');

const GiB = 1024 ** 3;
// 与 runtime.js 相同的装配：总预算取硬件上限，未登记内存档的任务另受启动时空闲内存算出的上限约束。
function productionGovernor(freeMemoryBytes) {
  const envelope = createPlatformResourceEnvelope({ availableParallelism: 8, totalMemoryBytes: 16 * GiB, freeMemoryBytes });
  let governor;
  governor = createResourceGovernor({ budgets: envelope.hardBudgets, memoryAdmission: createProductionMemoryPolicy({
    compatibilityMemoryBytes: envelope.compatibilityBudgets.memoryBytes, getGovernor: () => governor }) });
  return governor;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('结果消息到达后仍持有资源直到真实 exit，错误 exit 不得发布结果', async () => {
  for (const exitCode of [0, 1]) {
    const events = [], worker = new EventEmitter();
    const running = runResultWorkbookWorker({ workerFactory: () => worker,
      acquireLease: async () => ({ release: () => events.push('release') }) });
    let outcome;
    const finished = running.then((value) => { outcome = value; }, (error) => { outcome = error; });
    await tick();
    worker.emit('message', { type: 'result', result: { filePaths: ['one.xlsx'] } });
    await tick();
    assert.equal(outcome, undefined); assert.deepEqual(events, []);
    worker.emit('exit', exitCode); await finished;
    assert.deepEqual(events, ['release']);
    if (exitCode === 0) assert.deepEqual(outcome.filePaths, ['one.xlsx']);
    else assert.equal(outcome.code, 'vcc-result-worker-failed');
  }
});

test('重复结果、缺少结果和 Worker error 均在 exit 后失败并释放资源', async () => {
  for (const kind of ['duplicate', 'missing', 'error']) {
    const worker = new EventEmitter(); let released = false;
    const result = runResultWorkbookWorker({ workerFactory: () => worker,
      acquireLease: async () => ({ release: () => { released = true; } }) });
    const rejection = assert.rejects(result);
    await tick();
    if (kind === 'duplicate') {
      worker.emit('message', { type: 'result', result: {} });
      worker.emit('message', { type: 'result', result: {} });
    } else if (kind === 'error') worker.emit('error', new Error('worker failed'));
    await tick(); assert.equal(released, false);
    worker.emit('exit', 0); await rejection; assert.equal(released, true);
  }
});

test('应用启动时空闲内存不足 2.5 GiB 也能取得导出资源；改前申报 512 MiB 会一直超限', async () => {
  for (const freeMemoryBytes of [1 * GiB, 2 * GiB, 2.25 * GiB]) {
    const governor = productionGovernor(freeMemoryBytes);
    await assert.rejects(governor.acquirePhaseLease({ ownerKey: 'old', actionKey: 'vccFinancialOp:export:result',
      resources: { ...RESULT_EXPORT_RESOURCES, memoryBytes: 512 * 1024 * 1024 }, lowMemoryBehavior: 'queue', timeoutMs: 5000 }),
    { code: 'RESOURCE_BUDGET_UNAVAILABLE', message: 'Resource budget is unavailable for phase' });
    const lease = await acquireResultExportLease(governor, 'low-memory-start');
    assert.equal(governor.snapshot().activeLeases.length, 1);
    lease.release('done');
    assert.equal(governor.snapshot().activeLeases.length, 0);
  }
});

test('取不到资源时不启动 Worker，并以中文说明原因与处理办法，不露出英文原文', async () => {
  for (const [governorCode, code, message] of [
    ['ADMISSION_TIMEOUT', 'vcc-result-resource-timeout', /请等待其他任务结束后重试/],
    ['RESOURCE_GOVERNOR_CLOSED', 'vcc-result-resource-unavailable', /请重新打开应用后再导出/],
    ['ADMISSION_QUEUE_CLOSED', 'vcc-result-resource-unavailable', /请重新打开应用后再导出/],
    ['RESOURCE_BUDGET_UNAVAILABLE', 'vcc-result-resource-unavailable', /后台资源暂时不可用/]
  ]) {
    let spawned = 0;
    const cause = Object.assign(new Error('Resource budget is unavailable for phase'), { code: governorCode });
    await assert.rejects(runResultWorkbookWorker({ workerFactory: () => { spawned += 1; },
      acquireLease: () => acquireResultExportLease({ acquirePhaseLease: async (request) => {
        assert.equal(request.timeoutMs, 5000);
        throw cause;
      } }, 'test') }), (error) => {
      assert.equal(error.code, code); assert.match(error.message, message);
      assert.doesNotMatch(error.message, /Resource|budget/i); assert.equal(error.cause, cause);
      return true;
    });
    assert.equal(spawned, 0);
  }
});

test('名额被占满时排队 5 秒仍取不到，给出中文提示', async () => {
  let now = 0; const timers = [];
  const governor = createResourceGovernor({ budgets: RESULT_EXPORT_RESOURCES, now: () => now,
    setTimer: (callback, delay) => { timers.push({ callback, delay }); return timers.length; }, clearTimer() {} });
  const held = await acquireResultExportLease(governor, 'first');
  const waiting = assert.rejects(acquireResultExportLease(governor, 'second'), { code: 'vcc-result-resource-timeout' });
  await tick();
  const timeout = timers.find((timer) => timer.delay === 5000);
  assert.ok(timeout, '排队上限 5 秒');
  now = 5000; timeout.callback();
  await waiting; held.release('done');
});

test('Worker 内存耗尽时给出中文说明，原错误保留在 cause', async () => {
  const worker = new EventEmitter(); let released = false;
  const heap = Object.assign(new Error('Worker terminated due to reaching memory limit: JS heap out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' });
  const rejection = assert.rejects(runResultWorkbookWorker({ workerFactory: () => worker,
    acquireLease: async () => ({ release: () => { released = true; } }) }), (error) => {
    assert.equal(error.code, 'vcc-result-worker-memory'); assert.match(error.message, /^导出时内存不足/); assert.equal(error.cause, heap);
    return true;
  });
  await tick();
  worker.emit('error', heap); worker.emit('exit', 1);
  await rejection; assert.equal(released, true);
});

test('构造 Worker 失败也释放已获资源；共享 Governor 真实授予和释放', async () => {
  const governor = createResourceGovernor({ budgets: RESULT_EXPORT_RESOURCES });
  await assert.rejects(runResultWorkbookWorker({
    acquireLease: () => acquireResultExportLease(governor, 'construct-failed'),
    workerFactory() { throw new Error('cannot spawn'); }
  }), /cannot spawn/);
  assert.equal(governor.snapshot().activeLeases.length, 0);
});


test('其他低内存任务持有排他租约时，正式结果 Worker 在构造前拒绝并释放已获资源', async () => {
  const { createExperimentalMemoryPolicy } = require('../../../src/main-process/execution-descriptors/memory-profiles');
  const { registerMemoryGovernor, sealMemoryActivityInventory, inventoryForGovernor,
    memoryActivitySnapshot } = require('../../../src/main-process/memory-activity');
  const MiB = 1024 ** 2;
  sealMemoryActivityInventory();
  const governor = createResourceGovernor({
    budgets: { cpuSlots: 4, workerThreadSlots: 4, utilityProcessSlots: 0, ioHeavySlots: 4, memoryBytes: 2048 * MiB },
    memoryAdmission: createExperimentalMemoryPolicy({
      sampleMemory: () => ({ availableBytes: 512 * MiB, sampledAt: Date.now() }),
      inventory: () => inventoryForGovernor(() => governor)
    })
  });
  const unregister = registerMemoryGovernor(governor);
  let lease;
  try {
    lease = await governor.acquirePhaseLease({
      ownerKey: 'toolbox-split-read', actionKey: 'toolbox:split:prepare', operationKey: 'scan',
      resources: { cpuSlots: 1, workerThreadSlots: 1, utilityProcessSlots: 0, ioHeavySlots: 1, memoryBytes: 1024 * MiB },
      timeoutMs: 50, lowMemoryBehavior: 'queue'
    });
    assert.equal(lease.memoryMode, 'low');
    const releases = [];
    await assert.rejects(runResultWorkbookWorker({
      acquireLease: async () => ({ release: (reason) => releases.push(reason) })
    }), { code: 'RESOURCE_MEMORY_ACTIVITY_BUSY' });
    assert.deepEqual(releases, ['vcc-result-worker-exited']);
    assert.equal(memoryActivitySnapshot().blockers.length, 0);
    assert.equal(governor.snapshot().activeLeases.length, 1);
  } finally {
    lease?.release();
    assert.equal(unregister(), true);
  }
});
