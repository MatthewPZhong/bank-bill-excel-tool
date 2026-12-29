'use strict';

// 协调线程与处理线程（chunk-worker.js 的 serveChunkProcessor）之间的一问一答，以及哪个线程手头有空。

const THREAD_FAILED = 'TABLE_FILE_THREAD_FAILED';
// 这批文件不能用多线程处理完、要改用一个线程从头做的错误代码（parallel-engine.js 与 parallel-run.js 抛出，service.js 据此改用一个线程）。
const PARALLEL_FALLBACK = 'TABLE_FILE_PARALLEL_FALLBACK';

// 线程那边出的意外（退出、代码出错）；数据本身的问题写在答复里，不走这里。
function threadError(message) {
  return Object.assign(new Error(message), { code: THREAD_FAILED });
}

/**
 * ports：每个处理线程一个 MessagePort。返回 { size, call, close }；
 * call(线程号, 消息, 要转交的内存) 返回该线程的答复。失败时错误的 code 都是 THREAD_FAILED；
 * 端口关闭（线程崩溃、内存超限被结束）时，还没答复的和之后的调用全部失败。
 */
function createPortPool(ports) {
  const exited = () => threadError('有处理线程意外退出');
  const threads = ports.map((port) => {
    const thread = { port, waiting: new Map(), nextId: 1, exited: false };
    port.on('message', ({ id, result, error }) => {
      const call = thread.waiting.get(id);
      thread.waiting.delete(id);
      if (error) call.reject(threadError(`处理线程出错（${error.message}）`));
      else call.resolve(result);
    });
    // 收到的内容还原不出来（多半是内存不够）：不知道是哪一次调用的，按线程不可用处理。
    port.on('messageerror', () => port.close());
    port.on('close', () => {
      thread.exited = true;
      for (const { reject } of thread.waiting.values()) reject(exited());
      thread.waiting.clear();
    });
    return thread;
  });
  return {
    size: ports.length,
    call(index, message, transfer = []) {
      const thread = threads[index];
      return new Promise((resolve, reject) => {
        if (thread.exited) { reject(exited()); return; }
        const id = thread.nextId;
        thread.nextId += 1;
        try {
          thread.port.postMessage({ id, message }, transfer);
        } catch (error) {
          reject(threadError(`内容交不过去（${error.message}）`));
          return;
        }
        thread.waiting.set(id, { resolve, reject });
      });
    },
    close() { for (const { port } of threads) port.close(); }
  };
}

/**
 * 在 pool 上记录每个线程手头有几件事、还有哪些调用没有答复。stop(error) 之后，等着分派的都以该错误结束。
 */
function createThreadScheduler(pool) {
  const load = new Array(pool.size).fill(0);
  const reservations = new Array(pool.size).fill(0);
  const unsettled = new Set();
  let stopped = null;
  let notify = null;
  let changed = null;
  const reset = () => { changed = new Promise((resolve) => { notify = resolve; }); };
  const announce = () => { notify(); reset(); };
  reset();

  function leastLoaded(limit) {
    let best = -1;
    for (let index = 0; index < pool.size; index += 1) {
      // 留给别的事用的线程不分派；只有一个线程时没得选。
      if (load[index] >= limit || (reservations[index] > 0 && pool.size > 1)) continue;
      if (best < 0 || load[index] < load[best]) best = index;
    }
    return best;
  }

  const scheduler = {
    size: pool.size,
    // 登记一件还没结束的事，idle 会等它；返回原来的 promise。
    track(promise) {
      const settled = () => { unsettled.delete(promise); };
      unsettled.add(promise);
      promise.then(settled, settled);
      return promise;
    },
    call: (index, message, transfer) => scheduler.track(pool.call(index, message, transfer)),
    broadcast: (message) => Promise.all(load.map((_count, index) => scheduler.call(index, message))),
    // 挑一个手头不到 limit 件事的线程，记上一件；都满着就等。ready()：另外的条件，不满足时也等，手头的事每做完一件再问一次；
    //   全都空着时不问：不会再有事做完来叫醒这里。
    async acquire(limit, ready = () => true) {
      for (;;) {
        if (stopped) throw stopped;
        const index = load.every((count) => count === 0) || ready() ? leastLoaded(limit) : -1;
        if (index >= 0) { load[index] += 1; return index; }
        // eslint-disable-next-line no-await-in-loop
        await changed;
      }
    },
    release(index) { load[index] -= 1; announce(); },
    // 挑一个线程专做一件长的事，返回线程号；unreserve 之前 acquire 不再选它。
    reserve() {
      let best = 0;
      for (let index = 1; index < pool.size; index += 1) {
        if (reservations[index] < reservations[best] || (reservations[index] === reservations[best] && load[index] < load[best])) best = index;
      }
      reservations[best] += 1;
      return best;
    },
    unreserve(index) { reservations[index] -= 1; announce(); },
    stop(error) { stopped = stopped || error; announce(); },
    async idle() { while (unsettled.size > 0) await Promise.allSettled([...unsettled]); } // eslint-disable-line no-await-in-loop
  };
  return scheduler;
}

module.exports = { PARALLEL_FALLBACK, THREAD_FAILED, createPortPool, createThreadScheduler };
