'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');
const { createBusinessTaskAdapterRegistry } = require('../../../src/main-process/task-adapter-composition');
const {
  createTaskPolicyRegistry
} = require('../../../src/main-process/execution-descriptors/composition');

const sourceRoot = path.resolve(__dirname, '../../../src');

// v3.2.26 平盘后端清空：平盘的 15 个受控任务（10 file + 5 no-file）及其适配器移除，受控任务 98 → 83，
//   装配入参不再有 positionOwner / reportArchiveFailure。
test('启动装配显式覆盖全部 83 个受控任务并排除 exclude，不接受未绑定任务', () => {
  const policies = createTaskPolicyRegistry().list();
  const registry = createBusinessTaskAdapterRegistry({
    policies,
    acknowledgeReceipts() { assert.fail('注册阶段不得确认 receipt'); }
  });
  assert.ok(Object.isFrozen(registry));
  const counts = {};
  for (const policy of policies) {
    if (policy.batchPolicy === 'exclude') {
      assert.throws(() => registry.resolve(policy.taskKey), { code: 'TASK_ADAPTER_UNBOUND' });
      continue;
    }
    const adapter = registry.resolve(policy.taskKey);
    const expected = policy.scopeId === 'toolbox' ? 'toolbox'
      : policy.scopeId === 'vcc-financial-op' ? 'vcc-financial-op' : 'passthrough';
    assert.equal(adapter.id, expected, policy.taskKey);
    assert.ok(Object.isFrozen(adapter));
    counts[adapter.id] = (counts[adapter.id] || 0) + 1;
  }
  assert.equal(Object.values(counts).reduce((sum, n) => sum + n, 0), 83);
  // 只剩三种适配器：工具箱 2、VCC财务OP 10，其余 71 个任务走 passthrough；平盘适配器不再登记。
  assert.deepEqual(counts, { passthrough: 71, toolbox: 2, 'vcc-financial-op': 10 });
  assert.throws(() => registry.resolve('renderer:injected'), { code: 'TASK_ADAPTER_UNBOUND' });
  for (const taskKey of ['position-reconciliation:run', 'position-reconciliation:bank:export']) {
    assert.throws(() => registry.resolve(taskKey), { code: 'TASK_ADAPTER_UNBOUND' });
  }
});

test('公共执行器不再持有领域分派，task-adapters 中立模块无领域或存储依赖', () => {
  const main = fs.readFileSync(path.join(sourceRoot, 'main.js'), 'utf8');
  const ast = acorn.parse(main, { ecmaVersion: 'latest' });
  const entry = ast.body.find((node) => node.type === 'FunctionDeclaration'
    && node.id.name === 'runArchiveAwareOperation');
  assert.ok(entry);
  const executor = main.slice(entry.start, entry.end);
  assert.doesNotMatch(executor, /position|toolbox|vcc|Publication|Pending|Checkpoint|afterTerminalIntent\.route/i);
  assert.match(executor, /taskAdapterRegistry\.resolve\(policy\.taskKey\)/);
  for (const name of ['registry.js', 'passthrough.js', 'prepared-resources.js']) {
    const source = fs.readFileSync(path.join(sourceRoot, 'main-process/task-adapters', name), 'utf8');
    assert.doesNotMatch(source, /require\([^)]*(?:position|toolbox|vcc|database|sqlite|main\.js)/i, name);
  }
  // v3.2.26 平盘后端清空：平盘交互预检文件已删除，旧清理包装只需在 Main 与启动装配入口确认不存在；
  //   装配入口只引用中立模块与仍在的工具箱 / VCC财务OP 适配器。
  const composition = fs.readFileSync(path.join(sourceRoot, 'main-process/task-adapter-composition.js'), 'utf8');
  assert.doesNotMatch(main + composition, /runWithPreparedResourceCleanup/);
  assert.deepEqual([...composition.matchAll(/require\('([^']+)'\)/g)].map((match) => match[1]), [
    './task-adapters/registry', './task-adapters/passthrough',
    './toolbox-background/task-adapter', './vcc-financial-op-output/task-adapter'
  ]);
  assert.doesNotMatch(main, /function (?:writePositionPendingOperation|finalizePositionTerminalIntent|runPositionReconciliationOperation|cleanupPositionArchiveStaging)\(/);
});
