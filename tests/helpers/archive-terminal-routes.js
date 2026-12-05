'use strict';

const { createTerminalRouteRegistry } = require('../../src/main-process/archive-center/terminal-route-registry');
const { createArchiveCenterController } = require('../../src/main-process/archive-center/controller');
const {
  createLegacyPositionTerminalRouteRegistration
} = require('../../src/main-process/archive-center/legacy-position-terminal-route');
const { normalizePreFundTerminalRoute } = require('../../src/main-process/pre-fund-archive-lineage');
const { createRetiredTerminalRouteRegistrations } = require('../../src/main-process/archive-center/retired-terminal-routes');

function createTestTerminalRouteRegistry(finalize) {
  const finalizer = typeof finalize === 'function' ? finalize : () => {
    throw new Error('测试夹具未提供领域 terminal finalizer');
  };
  // v3.2.20：pending-run / biz-op-run 为已下线模块的遗留 route，沿用生产退役登记的 normalizer。
  const retired = createRetiredTerminalRouteRegistrations();
  // v3.2.26：平盘后端清空后 position-reconciliation 是遗留 route，沿用生产遗留登记的 normalizer。
  const legacyPosition = createLegacyPositionTerminalRouteRegistration();
  return createTerminalRouteRegistry([
    { route: legacyPosition.route, normalize: legacyPosition.normalize, finalize: finalizer },
    ...retired.map(({ route, normalize }) => ({ route, normalize, finalize: finalizer })),
    { route: 'pre-fund-run', normalize: normalizePreFundTerminalRoute, finalize: finalizer }
  ]);
}

// 旧 Controller 测试只模拟领域副作用；实际 normalizer 和成对注册仍走生产入口。
function createArchiveControllerWithRoutes(options) {
  let controller;
  const registry = options.terminalRouteRegistry || createTestTerminalRouteRegistry((payload) => {
    if (typeof controller.onTerminalIntentFlushed !== 'function') {
      throw new Error('测试夹具未提供领域 terminal finalizer');
    }
    return controller.onTerminalIntentFlushed(payload);
  });
  controller = createArchiveCenterController({ ...options, terminalRouteRegistry: registry });
  controller.onTerminalIntentFlushed = options.onTerminalIntentFlushed;
  return controller;
}

module.exports = { createArchiveControllerWithRoutes, createTestTerminalRouteRegistry };
