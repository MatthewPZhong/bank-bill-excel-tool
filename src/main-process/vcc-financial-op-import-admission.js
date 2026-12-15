'use strict';

const { performance } = require('node:perf_hooks');
const { createAdmissionOnlyOwner } = require('./background-execution/admission-only-owner');
const { hasQualifiedVccProfile } = require('./execution-descriptors/memory-profiles');
const { vccThreadBudget } = require('./execution-descriptors/vcc-memory-profiles');

// VCC 财务OP 导入按可用内存选档。申请、选档与归还沿用工具箱拆分的 AdmissionOnlyOwner，等待方式不同：
//   在资源队列里排队会挡住其他模块（队列严格先来后到），所以每次申请当场要结果，排不上就撤回，隔一秒再试；
//   满一分钟仍排不上，由调用方按原来的单线程方式运行，不让用户重新选文件。
const RETRY_INTERVAL_MS = 1000;
const MAX_WAIT_MS = 60000;
// 撤回由本模块负责，这里只是必填的上限。不能靠很短的超时：定时器可能早触发不到 1 毫秒，申请会滞留到资源管理器下一次复查。
const ATTEMPT_TIMEOUT_MS = 5000;
// 本次没有取得额度、可以稍后再试的错误；其余错误再试也不会好转。
const RETRYABLE_CODES = new Set(['ADMISSION_CANCELLED', 'ADMISSION_TIMEOUT']);
// 名额固定各占一个，线程数由内存档位决定：预检期间其他模块仍能取得名额。
const RESOURCES = Object.freeze({ cpuSlots: 1, workerThreadSlots: 1, utilityProcessSlots: 0, ioHeavySlots: 1, memoryBytes: 0 });

const FALLBACK_REASONS = Object.freeze({
  RESOURCE_BUDGET_UNAVAILABLE: 'budget-unavailable',
  RESOURCE_MEMORY_SAMPLE_UNAVAILABLE: 'sample-unavailable',
  RESOURCE_MEMORY_PROFILE_UNVALIDATED: 'unqualified'
});

function pause(milliseconds, signal) {
  return new Promise((resolve) => {
    let timer = null;
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, milliseconds);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function createVccImportAdmission({
  governor, isActionQualified = hasQualifiedVccProfile,
  retryIntervalMs = RETRY_INTERVAL_MS, maxWaitMs = MAX_WAIT_MS, now = () => performance.now()
}) {
  const owners = new Map();
  const qualified = new Map();
  const runs = new Set();
  let accepting = true;

  function ownerFor(actionKey) {
    if (!owners.has(actionKey)) {
      owners.set(actionKey, createAdmissionOnlyOwner({
        governor,
        descriptor: { ownerKey: 'vcc-financial-op-import', actionKey, resources: RESOURCES, timeoutMs: ATTEMPT_TIMEOUT_MS },
        start: (input, execution) => input.launch(execution)
      }));
    }
    return owners.get(actionKey);
  }

  // 没有合格档位（未验收、非 Windows）时不申请，调用方直接按原来的方式运行。
  function isAvailable(actionKey) {
    if (!accepting) return false;
    if (!qualified.has(actionKey)) qualified.set(actionKey, isActionQualified(actionKey) === true);
    return qualified.get(actionKey);
  }

  async function attemptUntilSettled({ actionKey, operationKey, onWaiting, start }, signal) {
    const startedAt = now();
    let carrier = null;
    const launch = (execution) => {
      try {
        carrier = start({ budget: vccThreadBudget(execution.memoryConfig), waitedMs: now() - startedAt });
      } catch (error) {
        carrier = { promise: Promise.reject(error), closed: Promise.resolve(), cancel() {} };
      }
      return carrier;
    };
    for (;;) {
      if (signal.aborted) return { status: 'cancelled' };
      if (!accepting) return { status: 'fallback', reason: 'admission-failed', code: 'VCC_IMPORT_ADMISSION_CLOSED', waitedMs: now() - startedAt };
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      // 资源管理器在本轮事件循环内就能判定；到下一轮还没启动，就是排不上，立即撤回。
      const withdrawal = setImmediate(() => { if (!carrier) abort(); });
      try {
        return { status: 'completed', value: await ownerFor(actionKey).run({ launch }, { operationKey, signal: controller.signal }) };
      } catch (error) {
        // 载体启动后，成败以它自己的结果为准：取消到得太晚时，业务其实已经完成。
        if (carrier) return { status: 'completed', value: await carrier.promise };
        if (signal.aborted) return { status: 'cancelled' };
        const waitedMs = now() - startedAt;
        if (!RETRYABLE_CODES.has(error.code)) {
          return { status: 'fallback', reason: FALLBACK_REASONS[error.code] || 'admission-failed', code: error.code, waitedMs };
        }
        if (waitedMs >= maxWaitMs) return { status: 'fallback', reason: 'wait-timeout', waitedMs };
        onWaiting?.({ waitedMs, maxWaitMs });
      } finally {
        clearImmediate(withdrawal);
        signal.removeEventListener('abort', abort);
      }
      await pause(Math.min(retryIntervalMs, maxWaitMs - (now() - startedAt)), signal);
    }
  }

  // 取得额度后同步调用 start({ budget, waitedMs })，它返回 { promise, closed, cancel }；closed 完成后才归还额度。
  //   结果：completed（value 为业务结果；业务失败时直接抛出业务错误）、cancelled、fallback（reason 说明原因，start 没有被调用）。
  async function run(request) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.signal.addEventListener('abort', abort, { once: true });
    if (request.signal.aborted) abort();
    const record = { abort, completion: attemptUntilSettled(request, controller.signal) };
    runs.add(record);
    try {
      return await record.completion;
    } finally {
      runs.delete(record);
      request.signal.removeEventListener('abort', abort);
    }
  }

  return Object.freeze({
    isAvailable,
    run,
    // 应用退出时先调用：取消等待中和运行中的任务，等线程全部退出，再关闭资源管理器。
    async close() {
      accepting = false;
      const active = [...runs];
      for (const record of active) record.abort();
      const reports = await Promise.all([...owners.values()].map((owner) => owner.close()));
      await Promise.allSettled(active.map((record) => record.completion));
      const unclosedCount = reports.reduce((sum, report) => sum + report.unclosedCount, 0);
      return Object.freeze({ closed: unclosedCount === 0, unclosedCount });
    }
  });
}

module.exports = { createVccImportAdmission };
