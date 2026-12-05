'use strict';

// v3.2.26：平盘对账后端已清空（changes/v3.2.26/feat/position-backend-reset/spec.md D6）。旧版存档 outbox /
//   任务终态意图中可能残留平盘的 afterTerminal route；route 未登记时 normalize 抛错会使 outbox 读取失败、
//   阻断存档中心初始化，所以保留登记。
//   与已下线模块（retired-terminal-routes.js）不同：平盘的遗留通知不留给旧版，而是按通用路径重放并消费，
//   业务收尾为空操作。依据：旧版收尾只在主库 pending 设置键非空时才有动作，而该键在主库初始化后、
//   存档中心初始化前已由启动清理清空（position-legacy/data-purge.js）。

const LEGACY_POSITION_TERMINAL_ROUTE = 'position-reconciliation';

function createLegacyPositionTerminalRouteRegistration() {
  return Object.freeze({
    route: LEGACY_POSITION_TERMINAL_ROUTE,
    // 与原领域 normalizer 同形（{ route, operationToken }，operationToken 去首尾空格），
    //   保证已持久化的收口凭证按序列化比对时一致。
    normalize(value) {
      const operationToken = String(value.operationToken || '').trim();
      if (!operationToken) throw new TypeError('Position terminal route.operationToken 为空');
      return { route: LEGACY_POSITION_TERMINAL_ROUTE, operationToken };
    },
    async finalize() {
      // 平盘后端已清空：没有需要收尾的业务状态。
    }
  });
}

module.exports = {
  LEGACY_POSITION_TERMINAL_ROUTE,
  createLegacyPositionTerminalRouteRegistration
};
