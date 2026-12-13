'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResourceGovernor } = require('../../../src/main-process/background-execution/resource-governor');
const { createExperimentalMemoryPolicy } = require('../../../src/main-process/execution-descriptors/memory-profiles');
const { createVccImportAdmission } = require('../../../src/main-process/vcc-financial-op-import-admission');

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const ACTION = 'vcc-financial-op:inspect:x4';
const BUSY = Object.freeze({ heavy: true, maxGrowthBytes: null, kind: 'main' });

// 真实资源管理器与真实档位，只控制系统可用内存、其他活动和预算。
function fixture(t, { availableBytes = 8 * GIB, memoryBytes = 4 * GIB, blockers = [], ...options } = {}) {
  const system = { availableBytes, blockers: [...blockers] };
  const budgets = { cpuSlots: 4, workerThreadSlots: 5, utilityProcessSlots: 1, ioHeavySlots: 2, memoryBytes };
  const governor = createResourceGovernor({ budgets,
    memoryAdmission: createExperimentalMemoryPolicy({ compatibilityMemoryBytes: memoryBytes,
      sampleMemory: () => {
        if (system.availableBytes === null) throw new Error('读不到');
        return { availableBytes: system.availableBytes, sampledAt: Date.now() };
      },
      inventory: () => ({ inventoryComplete: true, blockers: system.blockers }) }) });
  const admission = createVccImportAdmission({ governor, isActionQualified: () => true, retryIntervalMs: 5, maxWaitMs: 200, ...options });
  t.after(() => admission.close());
  const waits = [];
  const run = (start, extra = {}) => admission.run({ actionKey: ACTION, signal: new AbortController().signal,
    onWaiting: (state) => waits.push(state), start, ...extra });
  return { system, governor, admission, waits, run };
}

function completed(value) {
  return { promise: Promise.resolve(value), closed: Promise.resolve(), cancel() {} };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

function activeLeases(governor) {
  return governor.snapshot().activeLeaseCount;
}

test('按启动时的可用内存选择线程数最多的档位', async (t) => {
  for (const [availableBytes, profileId, threads] of [
    [2 * GIB + 192 * MIB, 'vcc-inspect-x4-v1', 4],
    [2 * GIB + 191 * MIB, 'vcc-inspect-x2-v1', 2],
    [GIB + 192 * MIB, 'vcc-inspect-x2-v1', 2],
    [GIB + 191 * MIB, 'vcc-inspect-x1-v1', 1],
    [512 * MIB + 192 * MIB, 'vcc-inspect-x1-v1', 1]
  ]) {
    const { run, governor } = fixture(t, { availableBytes });
    const outcome = await run(({ budget }) => completed({ profileId: budget.profileId, threads: budget.threads }));
    assert.deepEqual(outcome, { status: 'completed', value: { profileId, threads } });
    assert.equal(activeLeases(governor), 0);
  }
});

test('总预算放不下的大档位直接跳过；连最小档也放不下时立即按原来的方式运行', async (t) => {
  const small = fixture(t, { memoryBytes: GIB });
  const outcome = await small.run(({ budget }) => completed(budget.profileId));
  assert.equal(outcome.value, 'vcc-inspect-x2-v1');

  const tiny = fixture(t, { memoryBytes: 256 * MIB });
  let started = 0;
  const fallback = await tiny.run(() => { started += 1; return completed(); });
  assert.equal(fallback.status, 'fallback');
  assert.equal(fallback.reason, 'budget-unavailable');
  assert.equal(started, 0);
  assert.deepEqual(tiny.waits, [], '不会因为等待而好转，不用让用户等');
});

test('读不到系统可用内存时按原来的方式运行', async (t) => {
  const { run } = fixture(t, { availableBytes: null });
  const outcome = await run(() => assert.fail('不应启动'));
  assert.equal(outcome.status, 'fallback');
  assert.equal(outcome.reason, 'sample-unavailable');
});

test('有其他后台任务时每隔一段时间重试并回报已等待时间，空出来就开始', async (t) => {
  const { run, system, waits } = fixture(t, { blockers: [BUSY] });
  setTimeout(() => { system.blockers = []; }, 40);
  const outcome = await run(({ budget, waitedMs }) => completed({ profileId: budget.profileId, waited: waitedMs > 0 }));
  assert.deepEqual(outcome.value, { profileId: 'vcc-inspect-x4-v1', waited: true });
  assert.ok(waits.length >= 2);
  assert.ok(waits.every((state, index) => state.maxWaitMs === 200 && (index === 0 || state.waitedMs >= waits[index - 1].waitedMs)));
});

test('排不上就当场撤回：等待期间不留在资源队列里，其他模块的请求照常取得名额', async (t) => {
  const { run, governor, system, waits } = fixture(t, { blockers: [BUSY], retryIntervalMs: 1, maxWaitMs: 60000 });
  const waiting = run(() => completed('done'));
  while (waits.length < 50) {
    // 申请在本轮提出，下一轮已经撤回：任何时候看队列，最多只会看到本轮刚提出的那一次。
    await new Promise((resolve) => setTimeout(resolve, 1));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const startedAt = performance.now();
    const lease = await governor.acquirePhaseLease({ ownerKey: 'other', actionKey: 'other:action', operationKey: 'other-1',
      resources: { cpuSlots: 1, workerThreadSlots: 1, utilityProcessSlots: 0, ioHeavySlots: 1, memoryBytes: 0 }, timeoutMs: 1000 });
    lease.release();
    assert.ok(performance.now() - startedAt < 500, '不会排在预检申请的后面等复查');
  }
  system.blockers = [];
  assert.equal((await waiting).value, 'done');
});

test('满最长等待时间仍排不上，改按原来的方式运行', async (t) => {
  const { run, waits } = fixture(t, { blockers: [BUSY], maxWaitMs: 40 });
  const outcome = await run(() => assert.fail('不应启动'));
  assert.equal(outcome.status, 'fallback');
  assert.equal(outcome.reason, 'wait-timeout');
  assert.ok(outcome.waitedMs >= 40);
  assert.ok(waits.length > 0);
});

test('等待中可以立即取消，载体不会启动', async (t) => {
  const { run, governor } = fixture(t, { blockers: [BUSY], retryIntervalMs: 60000, maxWaitMs: 60000 });
  const controller = new AbortController();
  const startedAt = Date.now();
  const waiting = run(() => assert.fail('不应启动'), { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  assert.deepEqual(await waiting, { status: 'cancelled' });
  assert.ok(Date.now() - startedAt < 5000, '不等到下一次重试');
  assert.equal(activeLeases(governor), 0);

  controller.abort();
  assert.deepEqual(await run(() => assert.fail('不应启动'), { signal: controller.signal }), { status: 'cancelled' });
});

test('线程全部退出后才归还额度；业务错误原样抛出', async (t) => {
  const { run, governor } = fixture(t);
  const exit = deferred();
  const failure = Object.assign(new Error('表头重复'), { code: 'vcc-import-plan-invalid' });
  const running = run(() => ({ promise: Promise.reject(failure), closed: exit.promise, cancel() {} }));
  const rejected = assert.rejects(running, (error) => error === failure);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(activeLeases(governor), 1, '结果已出但线程未退出，额度仍占用');
  exit.resolve();
  await rejected;
  assert.equal(activeLeases(governor), 0);
});

test('启动时抛错也会归还额度', async (t) => {
  const { run, governor } = fixture(t);
  await assert.rejects(run(() => { throw new Error('无法创建线程'); }), /无法创建线程/);
  assert.equal(activeLeases(governor), 0);
});

test('运行中取消会通知载体；取消到得太晚、业务已经完成时保留完成结果', async (t) => {
  const { run } = fixture(t);
  const work = deferred();
  const controller = new AbortController();
  let cancels = 0;
  const cancelled = Object.assign(new Error('已取消预检'), { code: 'vcc-import-cancelled' });
  const running = run(() => ({ promise: work.promise, closed: work.promise.catch(() => {}),
    cancel() { cancels += 1; work.reject(cancelled); } }), { signal: controller.signal });
  const rejected = assert.rejects(running, (error) => error === cancelled);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await rejected;
  assert.equal(cancels, 1);

  const late = new AbortController();
  const exit = deferred();
  const finishing = run(() => ({ promise: Promise.resolve('计划'), closed: exit.promise, cancel() {} }), { signal: late.signal });
  await new Promise((resolve) => setImmediate(resolve));
  late.abort();
  exit.resolve();
  assert.deepEqual(await finishing, { status: 'completed', value: '计划' });
});

test('退出时取消等待中和运行中的任务，等线程退出后才算关闭；之后不再受理', async (t) => {
  const busy = fixture(t, { blockers: [BUSY], retryIntervalMs: 60000, maxWaitMs: 60000 });
  const waiting = busy.run(() => assert.fail('不应启动'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await busy.admission.close(), { closed: true, unclosedCount: 0 });
  assert.deepEqual(await waiting, { status: 'cancelled' });
  assert.equal(busy.admission.isAvailable(ACTION), false);

  const active = fixture(t);
  const exit = deferred();
  const work = deferred();
  const running = active.run(() => ({ promise: work.promise, closed: exit.promise, cancel: () => work.reject(new Error('已取消')) }));
  const rejected = assert.rejects(running, /已取消/);
  await new Promise((resolve) => setImmediate(resolve));
  let closed = false;
  const closing = active.admission.close().then((report) => { closed = true; return report; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closed, false, '线程还没退出');
  exit.resolve();
  assert.deepEqual(await closing, { closed: true, unclosedCount: 0 });
  await rejected;
  const refused = await active.run(() => assert.fail('不应启动'));
  assert.equal(refused.status, 'fallback');
  assert.equal(refused.reason, 'admission-failed');
});

test('没有合格档位时不受理；资格只判断一次', (t) => {
  let checks = 0;
  const { admission } = fixture(t, { isActionQualified: () => { checks += 1; return false; } });
  assert.equal(admission.isAvailable(ACTION), false);
  assert.equal(admission.isAvailable(ACTION), false);
  assert.equal(checks, 1);
});
