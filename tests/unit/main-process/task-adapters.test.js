'use strict';

// 通过实际 Main 公共函数和真实 adapter 验证迁移合同，lifecycle/domain owner 使用边界夹具。
// v3.2.26 平盘后端清空：平盘适配器已移除，通用合同改用前置资金对账（passthrough）作样例；
//   其中 deferred/legacy 是兼容能力夹具（前置资金没有这些生产 taskKey）。
// 生产 deferred 动作（新开账户生成、月度余额装配）见文件末尾，用 Main 中的真实 prepare。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const acorn = require('acorn');
const {
  createTaskPolicyRegistry
} = require('../../../src/main-process/execution-descriptors/composition');
const { createTerminalRouteRegistry } = require('../../../src/main-process/archive-center/terminal-route-registry');
const {
  createPreFundTerminalRouteRegistration, preFundRunTerminalRoute
} = require('../../../src/main-process/pre-fund-archive-lineage');
const { createArchiveAwareOperationHarness } = require('../../helpers/archive-aware-operation-harness');

const preFundFile = createTaskPolicyRegistry().require('pre-fund-reconciliation:export');
const cases = [
  { name: 'eager', channel: preFundFile.channel, method: 'runFileTask' },
  { name: 'deferred 兼容能力', channel: preFundFile.channel, method: 'runDeferredFileTask',
    policy: { ...preFundFile, allocation: 'deferred' } },
  { name: 'no-file', channel: 'pre-fund-reconciliation:run', method: 'runOperationOnly' },
  { name: 'legacy 兼容能力', channel: preFundFile.channel, method: 'run', legacy: true }
];

for (const scenario of cases) {
  for (const explicit of [false, true]) {
    test(`前置资金 ${scenario.name} 保留 ${explicit ? '显式 prepared' : '生命周期生成'} 身份优先级`, async () => {
      const afterTerminal = () => {};
      const afterTerminalIntent = preFundRunTerminalRoute('prepared-task');
      const prepared = {
        proceed: true,
        ...(scenario.legacy ? { legacyExistingBatchRecovery: true, recovery: { batchId: 17 } } : {}),
        ...(explicit ? { taskRunId: 'prepared-task', operationKey: 'prepared-operation',
          afterTerminal, afterTerminalIntent } : {})
      };
      const harness = createArchiveAwareOperationHarness({
        ...scenario,
        runLifecycle: async () => ({ status: 'busy' })
      });
      await harness.run({ prepare: () => prepared, execute: () => assert.fail('仅检查传给生命周期的身份') });
      assert.equal(harness.lifecycleOptions.length, 1);
      const { method, input } = harness.lifecycleOptions[0];
      assert.equal(method, scenario.method);
      // passthrough 不自造身份：未显式提供时留空，由 TaskLifecycle 生成。
      assert.equal(input.taskRunId, explicit ? 'prepared-task' : undefined);
      assert.equal(input.operationKey, explicit ? 'prepared-operation' : undefined);
      assert.equal(input.afterTerminalIntent, explicit ? afterTerminalIntent : null);
      assert.equal(input.afterTerminal, explicit ? afterTerminal : null);
      assert.equal(input.beforeTerminalSettlement, undefined);
      if (scenario.legacy) {
        assert.equal(input.recovery, prepared.recovery);
        assert.equal(input.filePlanResolver, null);
      } else if (scenario.method === 'runOperationOnly') {
        assert.equal(Object.hasOwn(input, 'filePlanResolver'), false);
      } else {
        assert.equal(typeof input.filePlanResolver, 'function');
        assert.equal(input.recovery, undefined);
      }
      assert.equal(harness.counts.business, 0);
    });
  }
}

test('普通任务直接透传 prepared hooks、身份和 args', async () => {
  const afterTerminal = () => {};
  const afterTerminalIntent = { route: 'pending-run', taskRunId: 'prepared-task' };
  const args = [{ id: 8 }];
  const harness = createArchiveAwareOperationHarness({ runLifecycle: async () => ({ status: 'busy' }) });
  await harness.run({
    prepare: () => ({ proceed: true, args, afterTerminal, afterTerminalIntent,
      taskRunId: 'prepared-task', operationKey: 'prepared-operation' }),
    execute: () => assert.fail('仅检查接线')
  });
  const input = harness.lifecycleOptions[0].input;
  assert.equal(input.afterTerminal, afterTerminal);
  assert.equal(input.afterTerminalIntent, afterTerminalIntent);
  assert.equal(input.args, args);
  assert.equal(input.taskRunId, 'prepared-task');
  assert.equal(input.operationKey, 'prepared-operation');
});

// v3.2.26 平盘后端清空：原“平盘 finalizer 先于 prepared afterTerminal”的组合随平盘适配器移除。
//   现存领域终态 hook 都由 prepare 显式给出（与 Main 的 pre-fund-reconciliation:run 入口同形），
//   这里守护其顺序：三次 gate → 业务 → 领域终态 hook；hook 拒绝时原样抛出且不确认回执。
test('前置资金 run 的领域终态 hook 经 prepared 透传，业务之后才执行；owner 不一致时原样抛出', async () => {
  const order = [];
  const terminalRoutes = createTerminalRouteRegistry([createPreFundTerminalRouteRegistration({
    getService: () => ({ acknowledgeRunByTaskRun: (taskRunId) => { order.push(`ack:${taskRunId}`); } })
  })]);
  const result = { status: 'ok' };
  const run = (routeTaskRunId) => {
    const route = preFundRunTerminalRoute(routeTaskRunId);
    const harness = createArchiveAwareOperationHarness({
      channel: 'pre-fund-reconciliation:run',
      runLifecycle: async (input, { ownerContext, controls }) => {
        assert.equal(input.afterTerminalIntent, route);
        await input.beforeStart(ownerContext, controls.fileEvidence);
        const actual = await input.execute(ownerContext, controls);
        order.push('terminal');
        await input.afterTerminal({ context: ownerContext, terminalStatus: 'succeeded' });
        return actual;
      }
    });
    return harness.run({
      prepare: () => ({ proceed: true, taskRunId: routeTaskRunId,
        afterTerminal: terminalRoutes.createAfterTerminal(route), afterTerminalIntent: route }),
      execute: () => { order.push('business'); return result; }
    }).then((actual) => ({ actual, harness }));
  };
  const { actual, harness } = await run('task-fixture');
  assert.equal(actual, result);
  assert.deepEqual(harness.calls, ['gate:1', 'gate:2', 'runOperationOnly', 'gate:3', 'business']);
  assert.deepEqual(order, ['business', 'terminal', 'ack:task-fixture']);
  await assert.rejects(run('other-task'), /owner 与 run receipt 不一致/);
  assert.deepEqual(order, ['business', 'terminal', 'ack:task-fixture', 'business', 'terminal']);
});

for (const channel of ['toolbox:merge', 'toolbox:split:export',
  'vccFinancialOp:data-manager:export', 'vccFinancialOp:export:import-audit', 'vccFinancialOp:export:result']) {
  test(`${channel} receipt hook 优先于 prepared hook，并保留空 toolbox 数组优先级`, async () => {
    const acknowledgements = [];
    const harness = createArchiveAwareOperationHarness({ channel,
      runLifecycle: async () => ({ status: 'busy' }),
      bindings: { acknowledgeToolboxPublicationReceipts: (ids) => acknowledgements.push(ids) }
    });
    const toolboxIds = [];
    await harness.run({ prepare: () => ({ proceed: true,
      toolboxPublicationTaskIds: toolboxIds, vccOutputPublicationTaskIds: ['vcc-id'],
      afterTerminal: () => assert.fail('publication-only 不调用 prepared hook') }),
    execute: () => assert.fail('仅检查接线') });
    await harness.lifecycleOptions[0].input.afterTerminal({});
    assert.equal(acknowledgements.length, 1);
    assert.equal(acknowledgements[0], toolboxIds);
  });
}

test('其他 publication-only 领域仍透传 prepared hook，不扩大公共 receipt 确认范围', async () => {
  const afterTerminal = () => {};
  const harness = createArchiveAwareOperationHarness({ channel: 'pre-fund-reconciliation:export',
    runLifecycle: async () => ({ status: 'busy' }) });
  await harness.run({ prepare: () => ({ proceed: true, afterTerminal }), execute: () => {} });
  assert.equal(harness.lifecycleOptions[0].input.afterTerminal, afterTerminal);
});

// v3.2.26 平盘后端清空：平盘专属的 manifest settlement / 暂存清理用例随适配器删除。
//   通用口径：passthrough 不介入 settlement（由 TaskLifecycle 负责），业务一旦开始就不再走通用 abandon。
for (const failure of [null, new Error('业务失败')]) {
  test(`passthrough 文件任务业务${failure ? '抛错时原样抛出' : '成功时原样返回'}，不做领域 settlement，也不再 abandon`, async () => {
    const harness = createArchiveAwareOperationHarness({ channel: preFundFile.channel });
    const result = { status: 'ok', files: [] };
    let abandon = 0;
    const pending = harness.run({ prepare: () => ({ proceed: true, onAbandon: () => { abandon += 1; } }),
      execute: () => { if (failure) throw failure; return result; } });
    if (failure) await assert.rejects(pending, (actual) => actual === failure);
    else assert.equal(await pending, result);
    assert.deepEqual(harness.calls, ['gate:1', 'gate:2', 'runFileTask', 'gate:3', 'business']);
    assert.equal(harness.lifecycleOptions[0].input.beforeTerminalSettlement, undefined);
    assert.equal(abandon, 0);
  });
}

const MAIN_SOURCE = fs.readFileSync(path.resolve(__dirname, '../../../src/main.js'), 'utf8');
let mainAst = null;

// 取 Main 中 trackedIpcHandle(channel, ..., { prepare }) 的真实 prepare，避免测试自拟入口形状。
function extractMainPrepare(channel) {
  mainAst = mainAst || acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });
  const stack = [mainAst];
  while (stack.length) {
    const node = stack.pop();
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier'
        && node.callee.name === 'trackedIpcHandle'
        && node.arguments[0] && node.arguments[0].value === channel) {
      const handler = node.arguments[3];
      const prepare = handler && handler.type === 'ObjectExpression'
        && handler.properties.find((item) => item.key && item.key.name === 'prepare');
      assert.ok(prepare, `${channel} 入口必须显式声明 prepare`);
      return vm.runInNewContext(`(${MAIN_SOURCE.slice(prepare.value.start, prepare.value.end)})`);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) stack.push(...value.filter((item) => item && typeof item.type === 'string'));
      else if (value && typeof value.type === 'string') stack.push(value);
    }
  }
  throw new Error(`Main 中未找到入口：${channel}`);
}

async function resolveDeferredInitialPlan(channel, prepare) {
  const harness = createArchiveAwareOperationHarness({ channel, runLifecycle: async () => ({ status: 'busy' }) });
  assert.equal(harness.policy.allocation, 'deferred');
  await harness.run({ prepare, execute: () => assert.fail('仅检查初始 FilePlan 接线') });
  const { method, input } = harness.lifecycleOptions[0];
  assert.equal(method, 'runDeferredFileTask');
  return { input, plan: () => input.filePlanResolver({ taskRun: { taskRunId: 'task-fixture', taskKey: channel } }) };
}

for (const channel of ['new-account:generate', 'monthly-balance:assemble']) {
  test(`${channel} 经真实 Main 入口进入 deferred 生命周期，初始 FilePlan 取 prepare 显式字面量`, async () => {
    const { input, plan } = await resolveDeferredInitialPlan(channel, extractMainPrepare(channel));
    const initialPlan = await plan();
    assert.equal(initialPlan, input.prepared.filePlan);
    assert.equal(initialPlan.allocation, 'deferred');
    assert.equal(initialPlan.inputs.length, 0);
    assert.equal(initialPlan.outputs.length, 0);
  });

  test(`${channel} 入口缺少 filePlan 或给出非 deferred 计划时拒绝，不猜测路径`, async () => {
    for (const filePlan of [undefined, { version: 1, allocation: 'none', inputs: [], outputs: [] }]) {
      const { plan } = await resolveDeferredInitialPlan(channel, () => ({ proceed: true, filePlan }));
      assert.throws(plan, (error) => error.code === 'ARCHIVE_FILE_PLAN_INVALID');
    }
  });
}
