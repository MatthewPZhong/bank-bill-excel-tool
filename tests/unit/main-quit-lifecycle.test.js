'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const espree = require('espree');

const source = fs.readFileSync(path.resolve(__dirname, '../../src/main.js'), 'utf8');
const functionNamed = (name) => espree.parse(source, { ecmaVersion: 'latest', range: true }).body
  .find((node) => node.type === 'FunctionDeclaration' && node.id.name === name);
const declaration = functionNamed('prepareApplicationForQuit');
assert.ok(declaration, '必须执行生产退出函数');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function harness(overrides = {}) {
  const events = [];
  const context = vm.createContext({
    setTimeout, clearTimeout,
    quitPreparationComplete: false, quitPreparationPromise: null,
    appUpdateTransitionToken: null, quitPreparationPreviousLastClosedAt: null,
    businessOperationRegistry: {
      beginShutdownTransition() { events.push('transition'); return { acquired: true, token: 'quit-token' }; },
      async waitForIdle() { events.push('business-idle'); },
      releaseTransition(token) { events.push(`release:${token}`); }
    },
    appendActivityLogEntry() {},
    stopAssistantTurnsForQuit() { events.push('assistant-stopped'); },
    async shutdownBackgroundExecutionRuntimeGracefully() { events.push('runtime-closed'); },
    needsWorkerShutdown: () => false,
    archiveOperationTail: Promise.resolve(),
    listPendingCleanupRunsForQuit: () => [],
    positionReconciliationService: null, vccFinancialOpService: null,
    usageStats: null,
    flushUsageStatsForQuit() { events.push('usage-flushed'); },
    backgroundExecutionRuntimeManager: { resume() { events.push('runtime-resumed'); } },
    releaseAppUpdateTransition() { events.push('updater-released'); },
    ...overrides
  });
  vm.runInContext(source.slice(...declaration.range), context);
  return { context, events };
}

test('生产退出等待完整存档排空；重复调用复用同一清理且不提前报成功', async () => {
  const archive = deferred();
  const { context, events } = harness({ archiveOperationTail: archive.promise });
  const first = context.prepareApplicationForQuit();
  const second = context.prepareApplicationForQuit();
  const settled = Promise.allSettled([first, second]);
  let done = false;
  settled.then(() => { done = true; });
  await new Promise((resolve) => setImmediate(resolve));
  const completedBeforeDrain = done;
  archive.resolve();
  const results = await settled;
  assert.equal(completedBeforeDrain, false);
  assert.ok(results.every((result) => result.status === 'fulfilled'), JSON.stringify(results));
  // AI助手 的对话在取得退出闸门之后、等待业务排空之前停掉
  assert.deepEqual(events, ['transition', 'assistant-stopped', 'business-idle', 'runtime-closed', 'usage-flushed']);
  assert.equal(context.quitPreparationComplete, true);
});

test('runtime clean 之后清理失败，保留原错误并恢复 runtime、释放 gate 后允许重试', async () => {
  const failure = new Error('统计落盘失败');
  const { context, events } = harness({ flushUsageStatsForQuit() { throw failure; } });
  await assert.rejects(context.prepareApplicationForQuit(), (error) => error === failure);
  assert.equal(context.quitPreparationComplete, false);
  assert.equal(context.quitPreparationPromise, null);
  assert.deepEqual(events, ['transition', 'assistant-stopped', 'business-idle', 'runtime-closed', 'runtime-resumed', 'release:quit-token']);
  context.flushUsageStatsForQuit = () => {};
  await context.prepareApplicationForQuit();
  assert.equal(context.quitPreparationComplete, true);
});

test('runtime 关闭失败时不误调用 resume，仍释放本次 gate 并传播原错误', async () => {
  const failure = new Error('载体未关闭');
  const { context, events } = harness({ async shutdownBackgroundExecutionRuntimeGracefully() { throw failure; } });
  await assert.rejects(context.prepareApplicationForQuit(), (error) => error === failure);
  assert.deepEqual(events, ['transition', 'assistant-stopped', 'business-idle', 'release:quit-token']);
  assert.equal(context.quitPreparationPromise, null);
});

test('升级退出失败只释放持有的 updater token；非法 token 不开始清理', async () => {
  const failure = new Error('关闭失败');
  const { context, events } = harness({ appUpdateTransitionToken: 'updater-token',
    async shutdownBackgroundExecutionRuntimeGracefully() { throw failure; } });
  await assert.rejects(context.prepareApplicationForQuit({ transitionOwner: 'app-updater', transitionToken: 'wrong' }),
    { code: 'APP_UPDATE_TRANSITION_TOKEN_MISMATCH' });
  assert.deepEqual(events, []);
  assert.equal(context.quitPreparationPromise, null);
  await assert.rejects(context.prepareApplicationForQuit({ transitionOwner: 'app-updater', transitionToken: 'updater-token' }),
    (error) => error === failure);
  assert.deepEqual(events, ['assistant-stopped', 'business-idle', 'updater-released']);
});

// VCC 选文件预检不在业务登记的等待范围内，却可能持有本 runtime 的内存额度；表格文件数据处理的多个线程同样要先退出。
function shutdownHarness(close, closeTableFile = null) {
  const events = [];
  const runtime = {};
  const shutdownDeclaration = functionNamed('shutdownBackgroundExecutionRuntimeGracefully');
  const context = vm.createContext({
    toolboxSplitReadOwners: new WeakMap(),
    vccImportAdmissions: new WeakMap(close ? [[runtime, { close: () => close(events) }]] : []),
    tableFileRunAdmissions: new WeakMap(closeTableFile ? [[runtime, { close: () => closeTableFile(events) }]] : []),
    backgroundExecutionRuntimeManager: {
      peek: () => runtime,
      async shutdown() { events.push('runtime-closed'); return { leakedTransports: [], errors: [] }; }
    }
  });
  vm.runInContext(source.slice(...shutdownDeclaration.range), context);
  return { shutdown: () => context.shutdownBackgroundExecutionRuntimeGracefully(), events };
}

test('关闭后台 runtime 之前先等 VCC 预检线程全部退出', async () => {
  const exit = deferred();
  const { shutdown, events } = shutdownHarness(async (log) => {
    log.push('vcc-closing');
    await exit.promise;
    log.push('vcc-closed');
    return { closed: true, unclosedCount: 0 };
  });
  const closing = shutdown();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['vcc-closing'], '线程未退出时不关闭 runtime');
  exit.resolve();
  await closing;
  assert.deepEqual(events, ['vcc-closing', 'vcc-closed', 'runtime-closed']);

  const unused = shutdownHarness(null);
  await unused.shutdown();
  assert.deepEqual(unused.events, ['runtime-closed'], '没有用过 VCC 准入时直接关闭');
});

test('关闭后台 runtime 之前先等表格文件数据处理的线程全部退出；关闭未确认时不继续', async () => {
  const closing = shutdownHarness(null, async (log) => { log.push('table-file-closed'); return { closed: true, unclosedCount: 0 }; });
  await closing.shutdown();
  assert.deepEqual(closing.events, ['table-file-closed', 'runtime-closed']);
  const stuck = shutdownHarness(null, async () => ({ closed: false, unclosedCount: 1 }));
  await assert.rejects(stuck.shutdown(), { code: 'TABLE_FILE_RUN_CLOSE_UNCONFIRMED' });
  assert.deepEqual(stuck.events, []);
});

test('VCC 预检线程关闭未确认时不继续关闭 runtime', async () => {
  const { shutdown, events } = shutdownHarness(async () => ({ closed: false, unclosedCount: 1 }));
  await assert.rejects(shutdown(), { code: 'VCC_IMPORT_CLOSE_UNCONFIRMED' });
  assert.deepEqual(events, []);
});
