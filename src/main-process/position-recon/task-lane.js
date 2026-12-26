'use strict';

// 平盘对账·同一时间只做一件事：各功能（平盘订单销账处理、平盘资金性质校验）共用一条，重活交给后台线程、一次一个。
// 工厂由调用方给（见 service.js 的 workerFactory）：new Worker 只在那一处。
const WORKER_HEAP_MB = 384;

function createTaskLane({ workerFactory, workerPath }) {
  let active = null;
  let missedImport = null;
  return Object.freeze({
    // 正在做的事 { kind, feature, cancelRequested }；空闲时为 null。
    get active() { return active; },
    // 导入做完时发起它的窗口已经关掉（macOS 上可以关掉窗口再打开）：结果留在这里，由下一个窗口显示。开始做别的事时清掉。
    get missedImport() { return missedImport; },
    set missedImport(value) { missedImport = value; },
    // 占住直到 work 做完（不论成败）。调用方须先确认 active 为 null。
    async occupy({ kind, feature }, work) {
      if (active) throw new Error('上一件事还没做完');
      active = { kind, feature, cancel: null, cancelRequested: false };
      try { return await work(); } finally { active = null; }
    },
    runWorker(task, payload) {
      const cancelBuffer = new SharedArrayBuffer(4);
      active.cancel = () => Atomics.store(new Int32Array(cancelBuffer), 0, 1);
      if (active.cancelRequested) active.cancel();
      return new Promise((resolve, reject) => {
        let outcome = null;
        const worker = workerFactory(workerPath, { workerData: { task, payload, cancelBuffer },
          resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } });
        worker.on('message', (message) => {
          if (message.type === 'done') outcome ||= { result: message.result };
          else if (message.type === 'error') outcome ||= { error: Object.assign(new Error(message.error.message), { code: message.error.code }) };
        });
        worker.on('error', (error) => { outcome ||= { error }; });
        worker.on('exit', (code) => {
          if (outcome && outcome.error) reject(outcome.error);
          else if (outcome) resolve(outcome.result);
          else reject(new Error(`后台线程意外退出（${code}）`));
        });
      });
    },
    // 只有导入可以取消。
    cancel() {
      if (!active || active.kind !== 'import') return { status: 'idle' };
      active.cancelRequested = true;
      if (active.cancel) active.cancel();
      return { status: 'success' };
    }
  });
}

module.exports = { createTaskLane };
