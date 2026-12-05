'use strict';

// v3.2.20 下线的四个模块（月度Pending数据核对、月度银行对账单BU回填校验、业务OP数据核对、收单单据币种校验）。
//   这些 id 同时是主模块 id 与存档 module_id。用户数据保留不动：新版不展示、不改写、不删除这些模块的
//   设置、存档批次与任务记录，回退旧版后由旧版继续使用（spec：changes/v3.2.20/feat/retire-recon-modules/spec.md）。
const RETIRED_MODULE_IDS = Object.freeze([
  'pending-reconciliation', 'bank-bu-recon', 'biz-op-recon', 'acquiring-bill-currency'
]);

function isRetiredModuleId(value) {
  return typeof value === 'string' && RETIRED_MODULE_IDS.includes(value);
}

// SQL 片段：`<列> NOT IN ('pending-reconciliation', ...)`；id 为固定常量，不来自外部输入。
function retiredModuleExclusionSql(column) {
  if (!/^[a-z_]+(?:\.[a-z_]+)?$/.test(column)) throw new TypeError(`列名非法：${column}`);
  return `${column} NOT IN (${RETIRED_MODULE_IDS.map((id) => `'${id}'`).join(', ')})`;
}

// v3.2.26 清空后端、等待重做的模块（平盘对账数据处理）。与“已下线”不同：模块仍在菜单与启用列表中，
//   module id 仍是有效主模块；它的存档现场不留给旧版，而是按通用路径收口（进行中批次扫尾标中断、
//   终态通知重放后消费），历史批次在存档中心隐藏、只参与到期清理
//   （spec：changes/v3.2.26/feat/position-backend-reset/spec.md D3、D6）。
//   POSITIONLINK 是同一存档 module_id 下的别名范围，按 module_id 判断即覆盖。
const BACKEND_RESET_MODULE_IDS = Object.freeze(['position-reconciliation-process']);

// 存档中心不展示的模块：已下线 + 后端清空。只用于“可见性”判断；
//   “是否原样保留、不改写”仍只看 RETIRED_MODULE_IDS。
const ARCHIVE_HIDDEN_MODULE_IDS = Object.freeze([...RETIRED_MODULE_IDS, ...BACKEND_RESET_MODULE_IDS]);

function isBackendResetModuleId(value) {
  return typeof value === 'string' && BACKEND_RESET_MODULE_IDS.includes(value);
}

function isArchiveHiddenModuleId(value) {
  return typeof value === 'string' && ARCHIVE_HIDDEN_MODULE_IDS.includes(value);
}

// SQL 片段：`<列> NOT IN (...)`，覆盖全部存档隐藏模块；id 为固定常量，不来自外部输入。
function archiveHiddenModuleExclusionSql(column) {
  if (!/^[a-z_]+(?:\.[a-z_]+)?$/.test(column)) throw new TypeError(`列名非法：${column}`);
  return `${column} NOT IN (${ARCHIVE_HIDDEN_MODULE_IDS.map((id) => `'${id}'`).join(', ')})`;
}

module.exports = {
  RETIRED_MODULE_IDS,
  BACKEND_RESET_MODULE_IDS,
  ARCHIVE_HIDDEN_MODULE_IDS,
  isRetiredModuleId,
  isBackendResetModuleId,
  isArchiveHiddenModuleId,
  retiredModuleExclusionSql,
  archiveHiddenModuleExclusionSql
};
