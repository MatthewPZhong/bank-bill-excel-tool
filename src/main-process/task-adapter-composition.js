'use strict';

const { createTaskAdapterRegistry } = require('./task-adapters/registry');
const { createPassthroughTaskAdapter } = require('./task-adapters/passthrough');
const { createToolboxTaskAdapter } = require('./toolbox-background/task-adapter');
const { createVccOutputTaskAdapter } = require('./vcc-financial-op-output/task-adapter');

// 只在 Main 启动期消费既有 policy 清单，生成每个 taskKey 的显式绑定。
// 领域依赖仅存在于此装配入口，通用 registry / scope / executor 不认识领域状态。
// v3.2.26：平盘对账后端清空，其任务适配器随之移除（重做时在此重新登记）。
function createBusinessTaskAdapterRegistrations({ policies, acknowledgeReceipts }) {
  const scopeAdapters = Object.freeze({
    toolbox: 'toolbox',
    'vcc-financial-op': 'vcc-financial-op'
  });
  const taskBindings = policies.filter((policy) => policy.batchPolicy !== 'exclude').map((policy) => ({
    taskKey: policy.taskKey,
    adapterId: scopeAdapters[policy.scopeId] || 'passthrough'
  }));
  return Object.freeze({
    adapters: Object.freeze([
      createPassthroughTaskAdapter(),
      createToolboxTaskAdapter({ acknowledgeReceipts }),
      createVccOutputTaskAdapter({ acknowledgeReceipts })
    ]),
    taskBindings: Object.freeze(taskBindings.map(Object.freeze))
  });
}

function createBusinessTaskAdapterRegistry(options) {
  return createTaskAdapterRegistry(createBusinessTaskAdapterRegistrations(options));
}

module.exports = { createBusinessTaskAdapterRegistry, createBusinessTaskAdapterRegistrations };
