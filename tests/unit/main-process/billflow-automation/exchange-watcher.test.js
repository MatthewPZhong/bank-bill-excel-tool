'use strict';

// v3.2.25 Billflow 自动化：交换目录监听（串行、阻断、启停）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createExchangeWatcher } = require('../../../../src/main-process/billflow-automation/exchange-watcher');

// 手动推进的定时器：tick() 触发已登记的回调并等这一轮结束。
function createHarness(options = {}) {
  const timers = [];
  const calls = [];
  const state = { root: '/exchange', available: true, folders: [], blockReason: '', ...options.state };
  const events = [];
  const watcher = createExchangeWatcher({
    getExchangeRoot: () => state.root,
    rootAvailable: () => state.available,
    listReadyFolders: () => state.folders.slice(),
    processFolder: options.processFolder || (async (folderName, root) => { calls.push([folderName, root]); }),
    getBlockReason: () => state.blockReason,
    onRootAvailabilityChange: (available, root) => events.push(['root', available, root]),
    onScanError: (error) => events.push(['error', error.message]),
    setTimer: (callback) => { timers.push(callback); return timers.length; },
    clearTimer: () => { timers.length = 0; }
  });
  async function tick() {
    const callback = timers.shift();
    if (!callback) return false;
    callback();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    return true;
  }
  return { watcher, state, calls, events, timers, tick };
}

test('未启动时不扫描；启动后每轮按名称顺序串行处理带 READY 的任务', async () => {
  const harness = createHarness({ state: { folders: ['2026-11-25_A', '2026-11-25_B'] } });
  assert.equal(await harness.tick(), false);
  assert.equal(harness.watcher.start(), true);
  assert.equal(harness.watcher.start(), false, '重复启动无效');
  await harness.tick();
  assert.deepEqual(harness.calls, [['2026-11-25_A', '/exchange'], ['2026-11-25_B', '/exchange']]);
  assert.equal(harness.timers.length, 1, '一轮结束后才登记下一轮');
  await harness.watcher.stop();
});

test('任务串行：上一个任务没结束不开始下一个', async () => {
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const harness = createHarness({
    state: { folders: ['A', 'B'] },
    processFolder: async (folderName) => {
      order.push(`start ${folderName}`);
      if (folderName === 'A') await gate;
      order.push(`end ${folderName}`);
    }
  });
  harness.watcher.start();
  const ticking = harness.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['start A']);
  assert.equal(harness.watcher.isBusy(), true);
  release();
  await ticking;
  assert.deepEqual(order, ['start A', 'end A', 'start B', 'end B']);
  await harness.watcher.stop();
});

test('界面正在导入等阻断期间本轮不处理，下一轮再看', async () => {
  const harness = createHarness({ state: { folders: ['A'], blockReason: 'statement-import' } });
  harness.watcher.start();
  await harness.tick();
  assert.deepEqual(harness.calls, []);
  harness.state.blockReason = '';
  await harness.tick();
  assert.deepEqual(harness.calls, [['A', '/exchange']]);
  await harness.watcher.stop();
});

test('交换目录不存在时空转，只在存在与否变化时通知一次', async () => {
  const harness = createHarness({ state: { available: false, folders: ['A'] } });
  harness.watcher.start();
  await harness.tick();
  await harness.tick();
  assert.deepEqual(harness.calls, []);
  assert.deepEqual(harness.events, [['root', false, '/exchange']]);
  harness.state.available = true;
  await harness.tick();
  await harness.tick();
  assert.deepEqual(harness.events, [['root', false, '/exchange'], ['root', true, '/exchange']]);
  assert.equal(harness.calls.length, 2);
  await harness.watcher.stop();
});

test('停止：不再登记下一轮；正在处理的任务跑完后 stop 才完成，后面的任务不再开始', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const order = [];
  const harness = createHarness({
    state: { folders: ['A', 'B'] },
    processFolder: async (folderName) => {
      order.push(folderName);
      if (folderName === 'A') await gate;
    }
  });
  harness.watcher.start();
  const ticking = harness.tick();
  await new Promise((resolve) => setImmediate(resolve));
  let stopped = false;
  const stopping = harness.watcher.stop().then(() => { stopped = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false, '任务还在处理时 stop 未完成');
  assert.equal(harness.watcher.isRunning(), false);
  release();
  await stopping;
  await ticking;
  assert.deepEqual(order, ['A'], '停止后不再处理 B');
  assert.equal(harness.timers.length, 0, '不再登记下一轮');
});

test('扫描出错不中断监听；同一个错误只报一次', async () => {
  let fail = true;
  const harness = createHarness({ state: { folders: ['A'] } });
  const watcher = createExchangeWatcher({
    getExchangeRoot: () => '/exchange',
    rootAvailable: () => true,
    listReadyFolders: () => { if (fail) throw new Error('EACCES'); return ['A']; },
    processFolder: async (folderName) => { harness.calls.push(folderName); },
    onScanError: (error) => harness.events.push(error.message),
    setTimer: (callback) => { harness.timers.push(callback); return 1; },
    clearTimer: () => { harness.timers.length = 0; }
  });
  watcher.start();
  await harness.tick();
  await harness.tick();
  assert.deepEqual(harness.events, ['EACCES']);
  fail = false;
  await harness.tick();
  assert.deepEqual(harness.calls, ['A']);
  await watcher.stop();
});
