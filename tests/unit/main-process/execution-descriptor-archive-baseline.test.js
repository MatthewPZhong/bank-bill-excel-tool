'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const baseline = require('../../fixtures/execution-descriptors/archive-baseline.json');
const {
  snapshotArchivePolicies,
  observeArchiveBehavior
} = require('../../helpers/execution-descriptor-archive-baseline');
const {
  createTaskPolicyRegistry,
  FILE_ACTION_CHANNELS,
  NO_FILE_ACTION_CHANNELS,
  RESERVE_CHANNELS_BY_SCOPE,
  EXCLUDED_CHANNELS_BY_REASON,
  SUPPORT_ACTION_POLICIES
} = require('../../../src/main-process/archive-center/task-policy-registry');
const {
  ACTION_TASK_BINDING_CONTRACT,
  bindingSnapshot,
  createActionTaskBindingRegistry
} = require('../../../src/main-process/background-execution/action-task-binding-registry');
const {
  CANONICAL_ACTION_KEYS,
  LEGACY_HANDLER_PAIRS,
  PLATFORM_CANARY_ACTION_KEYS
} = require('../../../src/main-process/background-execution/action-manifest');

function sorted(values) {
  return [...values].sort();
}

function authorityFor(policies) {
  return createActionTaskBindingRegistry({
    taskPolicyRegistry: Object.freeze({ list: () => policies })
  });
}

const { createTaskPolicyRegistry: createComposedTaskPolicyRegistry } = require('../../../src/main-process/execution-descriptors/composition');
const archivePolicies = createComposedTaskPolicyRegistry().list();
const policies = archivePolicies;
const policyByChannel = new Map(policies.map((policy) => [policy.channel, policy]));

// v3.2.20 下线业务OP数据核对、月度Pending数据核对、收单单据币种校验、月度银行对账单BU回填校验；固定基线本身不改，
//   以 channel / action 前缀显式扣除这四个模块（含 BizOP v327）的条目，其余条目仍须与基线逐项相等。
const RETIRED_CHANNEL_PREFIXES = new Set(['pending', 'bankBuRecon', 'bizOpRecon', 'bizOpReconV327', 'acquiringBillCurrency']);
const RETIRED_ACTION_PREFIXES = new Set(['pending', 'bank-bu', 'biz-op', 'biz-op-v327', 'acquiring']);
const isRetiredChannel = (channel) => RETIRED_CHANNEL_PREFIXES.has(channel.split(':')[0]);
const isRetiredAction = (actionKey) => RETIRED_ACTION_PREFIXES.has(actionKey.split(':')[0]);
// v3.2.22 去掉网银账单「账号顺序固定」：删除大账号模式 / 顺序的读写入口（均未绑定 action）；固定基线本身不改，显式扣除。
const REMOVED_CHANNELS = new Set(['big-account-mode:load', 'big-account-mode:save', 'big-account-order:load', 'big-account-order:save']);
const isRemovedChannel = (channel) => REMOVED_CHANNELS.has(channel);
// v3.2.26 平盘对账后端清空（模块不下线，等待重做）：平盘的 23 个 channel（15 个可恢复 TaskPolicy + 8 个 exclude）
//   与 position:import / position:export-run 两个 action 已删；固定基线本身不改，以 channel / action 前缀显式扣除。
const CLEARED_CHANNEL_PREFIXES = new Set(['position-reconciliation']);
const CLEARED_ACTION_PREFIXES = new Set(['position']);
const isClearedChannel = (channel) => CLEARED_CHANNEL_PREFIXES.has(channel.split(':')[0]);
const isClearedAction = (actionKey) => CLEARED_ACTION_PREFIXES.has(actionKey.split(':')[0]);
const retiredBaselinePolicies = baseline.policies.filter((policy) => isRetiredChannel(policy.channel));
const removedBaselinePolicies = baseline.policies.filter((policy) => isRemovedChannel(policy.channel));
const clearedBaselinePolicies = baseline.policies.filter((policy) => isClearedChannel(policy.channel));
const activeBaselinePolicies = baseline.policies.filter((policy) => (
  !isRetiredChannel(policy.channel) && !isRemovedChannel(policy.channel) && !isClearedChannel(policy.channel)
));
const baselineRecoverable = activeBaselinePolicies.filter((policy) => policy.taskKind !== 'exclude');
// 先扣除已下线模块与已删入口，再扣除已清空的平盘；两步分开，便于分别断言各自移出的行为样例。
const retiredFilteredBaselineGroups = Object.fromEntries(Object.entries(baseline.groups)
  .map(([group, channels]) => [group, channels.filter((channel) => !isRetiredChannel(channel) && !isRemovedChannel(channel))]));
const activeBaselineGroups = Object.fromEntries(Object.entries(retiredFilteredBaselineGroups)
  .map(([group, channels]) => [group, channels.filter((channel) => !isClearedChannel(channel))]));
const activeBehaviorCases = baseline.behaviorCases.filter((scenario) => activeBaselineGroups[scenario.group].length > 0);
const retiredBehaviorCases = baseline.behaviorCases.filter((scenario) => retiredFilteredBaselineGroups[scenario.group].length === 0);
const clearedBehaviorCases = baseline.behaviorCases.filter((scenario) => (
  retiredFilteredBaselineGroups[scenario.group].length > 0 && activeBaselineGroups[scenario.group].length === 0
));
const isInactiveAction = (actionKey) => isRetiredAction(actionKey) || isClearedAction(actionKey);
const activeAuthority = Object.freeze({
  bindings: Object.fromEntries(Object.entries(baseline.authority.bindings).filter(([actionKey]) => !isInactiveAction(actionKey))),
  canonicalActionKeys: baseline.authority.canonicalActionKeys.filter((actionKey) => !isInactiveAction(actionKey)),
  legacyHandlerPairs: baseline.authority.legacyHandlerPairs.filter(([actionKey]) => !isInactiveAction(actionKey))
});
const newPreparationPolicies = [
  // v3.2.26「设置 → AI设置 → AI助手」与 AI助手浮窗（独立窗口）：读写应用设置、发送 / 停止一轮对话
  { batchPolicy: 'exclude', channel: 'ai-assistant:get-settings', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'ai-assistant:list-models', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'ai-assistant:new-session', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'ai-assistant:save-settings', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'ai-assistant:set-enabled', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'ai-assistant:set-gateway-key', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.26 Amazon Inbounds单管理：状态与数据管理查询、选文件比对与放弃、置入汇率前的制单概况
  { batchPolicy: 'exclude', channel: 'amazonInbounds:data:get-raw-file', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'amazonInbounds:data:link-import:discard', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'amazonInbounds:data:link-import:prepare', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'amazonInbounds:data:list-links', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'amazonInbounds:data:list-raw-files', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'amazonInbounds:data:list-results', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'amazonInbounds:import:discard', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'amazonInbounds:import:prepare', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'amazonInbounds:run:preflight', excludeReason: 'preview-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'amazonInbounds:state', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.27 存档中心【变更地址】弹窗：【取消】或关闭时撤销未提交的选择凭证（只清内存）
  { batchPolicy: 'exclude', channel: 'archive-center:discard-storage-selection', excludeReason: 'archive-center-maintenance', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.27 存档中心【变更地址】弹窗的【变更】：只选目录，迁移仍由 change-storage-location 执行
  { batchPolicy: 'exclude', channel: 'archive-center:select-storage-location', excludeReason: 'archive-center-maintenance', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.26 AI助手浮窗（独立窗口）：读取浮窗配置、发送 / 停止一轮对话
  { batchPolicy: 'exclude', channel: 'assistant-window:cancel', excludeReason: 'cancel-active-task', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'assistant-window:get-config', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'assistant-window:send', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.25「设置 → AI设置 → 自动化」：读取启用状态与银行对照、启用开关、打开日志
  { batchPolicy: 'exclude', channel: 'automation:get-settings', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'automation:list-bindings', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'automation:open-log', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'automation:set-enabled', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'automation:set-split-by-channel', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.24「余额校验」模式【导入文件】：选余额账单并解析进内存的只读预检
  { batchPolicy: 'exclude', channel: 'balance-check:import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.16 模板管理【余额管理】：余额种子只读查询
  { batchPolicy: 'exclude', channel: 'balance-seed:import-preview', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'balance-seed:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'bank-accounts:discard-import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'bank-accounts:get-overview', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'bank-accounts:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'bank-accounts:pick-import-file', excludeReason: 'file-picker-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'bank-accounts:prepare-import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.30 业务OP校验：状态与数据管理查询、运行前检查所需数据、取消进行中的任务
  { batchPolicy: 'exclude', channel: 'bizOpCheck:cancel', excludeReason: 'cancel-active-task', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'bizOpCheck:data:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'bizOpCheck:run:preflight', excludeReason: 'preview-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'bizOpCheck:state', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.15：网银账单渠道只读查询
  { batchPolicy: 'exclude', channel: 'channel-account-mapping:list-conflicts', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'channel:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'channel:list-account-banks', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.17：补录余额「导入余额文件」只读预检
  { batchPolicy: 'exclude', channel: 'file:import-balance-seed-file', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.26「设置 → 通用设置」：开机自启动、开启应用后台
  { batchPolicy: 'exclude', channel: 'general-settings:get', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'general-settings:set-background-enabled', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'general-settings:set-launch-at-login', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.18 设置 → 数据管理：链接表保留期限读取与保存（只写设置，清理由空闲任务执行）
  { batchPolicy: 'exclude', channel: 'linked-table:get-retention-settings', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'linked-table:set-retention-days', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.33 线下调拨单制作：状态、模板、数据管理查询（只读）；选账单 / 模板 / 模板配置后的预检与放弃预检
  { batchPolicy: 'exclude', channel: 'offlineAllocation:data:list-files', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:data:list-rows', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:data:preview-file', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:import:discard', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:import:prepare', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:state', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:template-file:prepare-import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:template:discard-import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:template:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:template:prepare-import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'offlineAllocation:template:prepare-update', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.34 平盘对账（重做）· 平盘订单销账处理：状态、渠道分工、配置与数据管理查询；取消进行中的导入
  { batchPolicy: 'exclude', channel: 'positionRecon:assignment:get', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'positionRecon:cancel', excludeReason: 'cancel-active-task', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'positionRecon:config:get', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'positionRecon:data:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'positionRecon:data:rows', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'positionRecon:originals:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'positionRecon:state', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'scenarios:recon-id-fix-fields', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'settings:acknowledge-release-notes', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.17 外观设置：深色模式深浅度
  { batchPolicy: 'exclude', channel: 'settings:set-dark-mode-lightness', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.26 外观设置：动态背景特效开关
  { batchPolicy: 'exclude', channel: 'settings:set-dynamic-background', excludeReason: 'ui-navigation', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.33 表格文件数据处理：状态与流程、执行记录查询；读取样例文件与导入文件只读表头；取消进行中的任务
  { batchPolicy: 'exclude', channel: 'tableFileProcessing:cancel', excludeReason: 'cancel-active-task', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'tableFileProcessing:files:import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'tableFileProcessing:flow:get', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'tableFileProcessing:flow:read-sample', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'tableFileProcessing:records:get', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'tableFileProcessing:records:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'tableFileProcessing:state', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'template-resources:discard-import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'template-resources:get', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'template-resources:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'template-resources:list-changes', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'template-resources:pick-import-file', excludeReason: 'file-picker-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'template-resources:prepare-import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.18【导入模板】：选文件识别新模板的只读预检与取消命名时丢弃
  { batchPolicy: 'exclude', channel: 'template:discard-import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  // v3.2.35「存在Pending账单」的记录查询
  { batchPolicy: 'exclude', channel: 'template:pending-bills:get', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'template:pending-bills:list', excludeReason: 'read-only-query', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'template:prepare-import', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'template:preview-header-update', excludeReason: 'staging-preflight-only', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'toolbox:split:cancel-read', excludeReason: 'cancel-active-task', taskKind: 'exclude', workerContext: 'none' },
  { batchPolicy: 'exclude', channel: 'toolbox:split:read-values', excludeReason: 'preview-only', taskKind: 'exclude', workerContext: 'none' }
];
// 基线之后新增的用户文件导出入口；固定基线本身不改。
const newSupportActions = [
  { channel: 'template-resources:save-as', kind: 'support-action', reason: 'user-document-export' },
  { channel: 'template-resources:commit-import', kind: 'support-action', reason: 'template-resource-version' },
  { channel: 'template-resources:set-current-version', kind: 'support-action', reason: 'template-resource-version' },
  { channel: 'template-resources:delete-version', kind: 'support-action', reason: 'template-resource-version' },
  // v3.2.15：网银账单渠道的维护（主库写入、无文件）
  { channel: 'channel:rename', kind: 'support-action', reason: 'statement-channel' },
  { channel: 'channel:delete', kind: 'support-action', reason: 'statement-channel' },
  { channel: 'channel-account-mapping:resolve-conflicts', kind: 'support-action', reason: 'statement-channel' },
  { channel: 'bank-accounts:save-as', kind: 'support-action', reason: 'user-document-export' },
  { channel: 'bank-accounts:commit-import', kind: 'support-action', reason: 'bank-account-snapshot' },
  // v3.2.16 模板管理【余额管理】：修改、删除单条余额种子
  { channel: 'balance-seed:update', kind: 'support-action', reason: 'balance-seed' },
  { channel: 'balance-seed:delete', kind: 'support-action', reason: 'balance-seed' },
  { channel: 'balance-seed:import-apply', kind: 'support-action', reason: 'balance-seed' },
  // v3.2.24「余额校验」模式：比对并补入缺失的余额种子、导出结果
  { channel: 'balance-check:run', kind: 'support-action', reason: 'balance-seed' },
  { channel: 'balance-check:export', kind: 'support-action', reason: 'user-document-export' },
  // v3.2.25「设置 → AI设置 → 自动化」：保存银行对照表
  { channel: 'automation:save-bindings', kind: 'support-action', reason: 'automation-settings' },
  { channel: 'template:update-headers', kind: 'support-action', reason: 'statement-template' },
  // v3.2.18 映射关系管理【特征值管理】：保存 / 删除模板特征值
  { channel: 'template:save-feature-filters', kind: 'support-action', reason: 'statement-template-feature-filter' },
  // v3.2.35「存在Pending账单」的记录：导出为用户另存；标记已处理仅主库写入
  { channel: 'template:pending-bills:export', kind: 'support-action', reason: 'user-document-export' },
  { channel: 'template:pending-bills:mark-handled', kind: 'support-action', reason: 'statement-pending-bill' },
  // v3.2.26 Amazon Inbounds单管理：原始表入库、制单、删除原始表、回导关联表（主库写入、无文件）；三类用户另存导出
  { channel: 'amazonInbounds:import:commit', kind: 'support-action', reason: 'amazon-inbounds-data' },
  { channel: 'amazonInbounds:run', kind: 'support-action', reason: 'amazon-inbounds-data' },
  { channel: 'amazonInbounds:data:delete-raw-file', kind: 'support-action', reason: 'amazon-inbounds-data' },
  { channel: 'amazonInbounds:data:delete', kind: 'support-action', reason: 'amazon-inbounds-data' },
  { channel: 'amazonInbounds:data:link-import:commit', kind: 'support-action', reason: 'amazon-inbounds-data' },
  { channel: 'amazonInbounds:export:result', kind: 'support-action', reason: 'user-document-export' },
  { channel: 'amazonInbounds:data:save-raw-file', kind: 'support-action', reason: 'user-document-export' },
  { channel: 'amazonInbounds:data:export', kind: 'support-action', reason: 'user-document-export' },
  // v3.2.30 业务OP校验：导入、运行、删除数据（主库目录表与 run-data/biz-op-check/ 下的数据文件）；导出结果为用户另存
  { channel: 'bizOpCheck:import', kind: 'support-action', reason: 'biz-op-check-data' },
  { channel: 'bizOpCheck:run', kind: 'support-action', reason: 'biz-op-check-data' },
  { channel: 'bizOpCheck:data:delete', kind: 'support-action', reason: 'biz-op-check-data' },
  { channel: 'bizOpCheck:export', kind: 'support-action', reason: 'user-document-export' },
  // v3.2.33 表格文件数据处理：保存与删除流程、删除执行记录（主库台账）；运行写到用户选的目录、导出记录为用户另存
  { channel: 'tableFileProcessing:flow:save', kind: 'support-action', reason: 'table-file-processing-data' },
  { channel: 'tableFileProcessing:flow:delete', kind: 'support-action', reason: 'table-file-processing-data' },
  { channel: 'tableFileProcessing:records:delete', kind: 'support-action', reason: 'table-file-processing-data' },
  { channel: 'tableFileProcessing:run', kind: 'support-action', reason: 'user-document-export' },
  { channel: 'tableFileProcessing:records:export', kind: 'support-action', reason: 'user-document-export' },
  // v3.2.33 线下调拨单制作：账单入库与删除；模板写入；调拨单、原始账单、模板配置为用户另存
  { channel: 'offlineAllocation:import:commit', kind: 'support-action', reason: 'offline-allocation-data' },
  { channel: 'offlineAllocation:data:delete-file', kind: 'support-action', reason: 'offline-allocation-data' },
  { channel: 'offlineAllocation:data:delete', kind: 'support-action', reason: 'offline-allocation-data' },
  { channel: 'offlineAllocation:template:commit-import', kind: 'support-action', reason: 'offline-allocation-template' },
  { channel: 'offlineAllocation:template:commit-update', kind: 'support-action', reason: 'offline-allocation-template' },
  { channel: 'offlineAllocation:template:rename', kind: 'support-action', reason: 'offline-allocation-template' },
  { channel: 'offlineAllocation:template:delete', kind: 'support-action', reason: 'offline-allocation-template' },
  { channel: 'offlineAllocation:template:save-mappings', kind: 'support-action', reason: 'offline-allocation-template' },
  { channel: 'offlineAllocation:template:save-feature-filters', kind: 'support-action', reason: 'offline-allocation-template' },
  { channel: 'offlineAllocation:template:save-account-mappings', kind: 'support-action', reason: 'offline-allocation-template' },
  { channel: 'offlineAllocation:template:save-strategies', kind: 'support-action', reason: 'offline-allocation-template' },
  { channel: 'offlineAllocation:template-file:commit-import', kind: 'support-action', reason: 'offline-allocation-template' },
  { channel: 'offlineAllocation:export:result', kind: 'support-action', reason: 'user-document-export' },
  { channel: 'offlineAllocation:data:save-file', kind: 'support-action', reason: 'user-document-export' },
  { channel: 'offlineAllocation:data:export', kind: 'support-action', reason: 'user-document-export' },
  { channel: 'offlineAllocation:template-file:export', kind: 'support-action', reason: 'user-document-export' },
  // v3.2.34 平盘对账（重做）· 平盘订单销账处理：导入、保存设置、运行、回导调整、确认（主库目录表与 run-data/position-recon/）；导出为用户另存
  { channel: 'positionRecon:import', kind: 'support-action', reason: 'position-recon-data' },
  { channel: 'positionRecon:assignment:save', kind: 'support-action', reason: 'position-recon-data' },
  { channel: 'positionRecon:period:save', kind: 'support-action', reason: 'position-recon-data' },
  { channel: 'positionRecon:config:save', kind: 'support-action', reason: 'position-recon-data' },
  { channel: 'positionRecon:run', kind: 'support-action', reason: 'position-recon-data' },
  { channel: 'positionRecon:adjustments:import', kind: 'support-action', reason: 'position-recon-data' },
  { channel: 'positionRecon:confirm', kind: 'support-action', reason: 'position-recon-data' },
  { channel: 'positionRecon:export', kind: 'support-action', reason: 'user-document-export' },
  // v3.2.36 平盘订单销账处理：是否存储原始导入文件、删除；导出存下的原始文件
  { channel: 'positionRecon:import-options:save', kind: 'support-action', reason: 'position-recon-data' },
  { channel: 'positionRecon:data:delete', kind: 'support-action', reason: 'position-recon-data' },
  { channel: 'positionRecon:originals:export', kind: 'support-action', reason: 'user-document-export' }
];

// 基线之后的行为修正，固定基线本身不改：基线把两个 deferred 动作与 acquiringBillCurrency:run 同列
// workerFilePlan，固化了“初始计划须由 prepared.filePlanResolver 按 Task Run 生成”。这两个入口的 prepare
// 只给空的 deferred FilePlan，该行为使它们自 v3.1.11 起在业务开始前必然失败；修正后初始计划取入口显式给出的
// deferred 字面量，真实输出仍在结果非空后经 promotion manifest 晋升（deferredPromotion 样例不变）。
const correctedBehaviorCases = [{
  group: 'workerFilePlan',
  hook: 'filePlanResolver',
  channels: ['monthly-balance:assemble', 'new-account:generate'],
  samples: [
    {
      id: 'prepared-deferred-plan',
      args: [{ prepared: { filePlan: { allocation: 'deferred', inputs: [], outputs: [] } }, taskRun: { taskRunId: 'task1' } }],
      preparedResolver: true,
      expected: { value: { allocation: 'deferred', inputs: [], outputs: [] }, effects: [] }
    },
    {
      id: 'missing-plan',
      args: [{ taskRun: { taskRunId: 'task1' } }],
      preparedResolver: true,
      expected: { error: { name: 'TypeError', code: 'ARCHIVE_FILE_PLAN_INVALID' }, effects: [] }
    },
    {
      id: 'non-deferred-plan',
      args: [{ prepared: { filePlan: { allocation: 'eager', inputs: [], outputs: [{ path: 'synthetic-output.xlsx' }] } } }],
      expected: { error: { name: 'TypeError', code: 'ARCHIVE_FILE_PLAN_INVALID' }, effects: [] }
    }
  ]
}];

function baselineBehaviorChannels(scenario) {
  const corrected = correctedBehaviorCases.find((item) => (
    item.group === scenario.group && item.hook === scenario.hook
  ));
  const channels = activeBaselineGroups[scenario.group];
  return corrected ? channels.filter((channel) => !corrected.channels.includes(channel)) : channels;
}

// 固定 fixture 与当前公开 API 分开读取；此测试不提供更新/重建 fixture 入口。
test('v3.2.20 已下线模块的 74 个基线 channel 全部移出，当前 registry 不再出现这些前缀', () => {
  assert.equal(retiredBaselinePolicies.length, 74);
  assert.deepEqual(
    Object.fromEntries(['file', 'no-file', 'exclude'].map((kind) => [kind, retiredBaselinePolicies.filter((policy) => policy.taskKind === kind).length])),
    { file: 25, 'no-file': 9, exclude: 40 }
  );
  assert.deepEqual(policies.filter((policy) => isRetiredChannel(policy.channel)).map((policy) => policy.channel), []);
  assert.deepEqual(retiredBehaviorCases.map((scenario) => `${scenario.group}/${scenario.hook}`), [
    'bankBuRecon:run/flowPlanResolver',
    'bankBuRecon:import:run/resultFlowIdentities',
    'acquiringBillCurrency:export/flowPlanResolver',
    'acquiringBillCurrency:export/resultFlowIdentities',
    'acquiringBillCurrency:run/resultFlowIdentities',
    'acquiringBillCurrency:run:resume/resultFlowIdentities',
    'acquiringBillCurrency:run:resume/filePlanResolver'
  ]);
  // workerFilePlan 基线样例的 3 个 channel：收单 run 已下线，另两个由「基线后行为修正」接管，基线样例不再适用任何 channel。
  assert.deepEqual(activeBehaviorCases.filter((scenario) => baselineBehaviorChannels(scenario).length === 0)
    .map((scenario) => `${scenario.group}/${scenario.hook}`), ['workerFilePlan/filePlanResolver']);
});

test('v3.2.22 删除的大账号模式 / 顺序 4 个 channel 全部移出，均未绑定 action', () => {
  assert.deepEqual(
    removedBaselinePolicies.map((policy) => [policy.channel, policy.taskKind]),
    [
      ['big-account-mode:load', 'exclude'],
      ['big-account-mode:save', 'no-file'],
      ['big-account-order:load', 'exclude'],
      ['big-account-order:save', 'no-file']
    ]
  );
  assert.deepEqual(policies.filter((policy) => isRemovedChannel(policy.channel)), []);
  assert.deepEqual(
    Object.values(baseline.authority.bindings).flat().filter((taskKey) => isRemovedChannel(taskKey)),
    []
  );
});

test('v3.2.26 已清空的平盘 23 个基线 channel 与 2 个 action 全部移出，当前 registry 不再出现平盘', () => {
  assert.equal(clearedBaselinePolicies.length, 23);
  assert.deepEqual(
    Object.fromEntries(['file', 'no-file', 'exclude'].map((kind) => [kind, clearedBaselinePolicies.filter((policy) => policy.taskKind === kind).length])),
    { file: 10, 'no-file': 5, exclude: 8 }
  );
  assert.ok(clearedBaselinePolicies.filter((policy) => policy.taskKind !== 'exclude')
    .every((policy) => policy.scopeId === 'position-reconciliation-process'));
  assert.deepEqual(policies.filter((policy) => isClearedChannel(policy.channel)).map((policy) => policy.channel), []);
  assert.deepEqual(policies.filter((policy) => policy.scopeId === 'position-reconciliation-process').map((policy) => policy.channel), []);
  // 整组移出的样例只有两组：平盘专属的结果分类；续作身份（基线 7 个 channel 中 3 个随 v3.2.20 下线、
  //   其余 4 个都是平盘的 confirm / export / export-filtered / import-result）。其余样例组仍有保留模块的 channel，继续逐项执行。
  assert.deepEqual(clearedBehaviorCases.map((scenario) => `${scenario.group}/${scenario.hook}`),
    ['positionClassifier/resultClassifier', 'continuationIdentity/flowIdentityResolver']);
  assert.deepEqual(retiredFilteredBaselineGroups.continuationIdentity, [
    'position-reconciliation:run:confirm',
    'position-reconciliation:run:export',
    'position-reconciliation:run:export-filtered',
    'position-reconciliation:run:import-result'
  ]);
  assert.deepEqual(
    Object.fromEntries(Object.entries(retiredFilteredBaselineGroups)
      .map(([group, channels]) => [group, channels.length - activeBaselineGroups[group].length])
      .filter(([, count]) => count > 0)),
    { recoverable: 15, positionClassifier: 15, standardMetadata: 15, genericLineage: 15, continuationIdentity: 4, selectedFilePlan: 10 }
  );
  assert.deepEqual(baseline.authority.canonicalActionKeys.filter(isClearedAction), ['position:export-run', 'position:import']);
  assert.equal(baseline.authority.legacyHandlerPairs.filter(([actionKey]) => isClearedAction(actionKey)).length, 6);
  assert.deepEqual(CANONICAL_ACTION_KEYS.filter(isClearedAction), []);
  assert.deepEqual(Object.keys(bindingSnapshot()).filter(isClearedAction), []);
});

test('Archive 固定基线逐 channel 保留其余 167 项、模块身份、file/no-file/exclude 和 hook 注册', () => {
  assert.equal(baseline.baselineCommit, '11086a3cbf632a30adbcfa796e4cd81810c5aef9');
  assert.equal(baseline.policies.length, 268);
  // v3.2.26 平盘后端清空：再扣除 23 个平盘 channel，190 → 167；当前 registry 共 223 项（167 + 基线后新增 56）。
  // v3.2.30 业务OP校验新增 4 个 exclude 通道（223 → 227）。
  // v3.2.33 表格文件数据处理新增 7 个 exclude 通道（229 → 236）。
  assert.equal(activeBaselinePolicies.length, 167);
  // v3.2.33 线下调拨单制作新增 11 个 exclude 通道（236 → 247）。
  // v3.2.34 平盘订单销账处理新增 6 个 exclude 通道（247 → 253）。
  // v3.2.35「存在Pending账单」的记录查询新增 2 个 exclude 通道（253 → 255）。
  // v3.2.36 平盘订单销账处理的原始文件一览新增 1 个 exclude 通道（255 → 256）。
  assert.equal(policies.length, 256);
  const baselineChannels = new Set(activeBaselinePolicies.map((policy) => policy.channel));
  assert.deepEqual(snapshotArchivePolicies(policies.filter((policy) => baselineChannels.has(policy.channel))), activeBaselinePolicies);
  assert.deepEqual(snapshotArchivePolicies(policies.filter((policy) => !baselineChannels.has(policy.channel))), newPreparationPolicies);
  assert.deepEqual(SUPPORT_ACTION_POLICIES, [...baseline.supportActions, ...newSupportActions]);
  assert.deepEqual(
    sorted(FILE_ACTION_CHANNELS),
    sorted(activeBaselinePolicies.filter((policy) => policy.taskKind === 'file').map((policy) => policy.channel))
  );
  assert.deepEqual(
    sorted(NO_FILE_ACTION_CHANNELS),
    sorted(activeBaselinePolicies.filter((policy) => policy.taskKind === 'no-file').map((policy) => policy.channel))
  );
  // v3.2.26 平盘后端清空：file 46 → 36、no-file 52 → 47。
  assert.equal(FILE_ACTION_CHANNELS.length, 36);
  assert.equal(NO_FILE_ACTION_CHANNELS.length, 47);
  assert.deepEqual(
    sorted(Object.values(RESERVE_CHANNELS_BY_SCOPE).flat()),
    sorted(baselineRecoverable.map((policy) => policy.channel))
  );
  assert.deepEqual(
    sorted(Object.values(EXCLUDED_CHANNELS_BY_REASON).flat()),
    sorted([...activeBaselinePolicies.filter((policy) => policy.taskKind === 'exclude'), ...newPreparationPolicies].map((policy) => policy.channel))
  );
});

test('私有 authority、独立 manifest 与扣除已下线模块、已删入口、已清空平盘后的 37-action/39-pair/83-task 清单双向闭合', () => {
  // 基线 67 action 中 28 个属于已下线模块、2 个属于 v3.2.26 已清空的平盘；其余 action、binding、pair 与基线逐项相等且顺序不变。
  assert.equal(baseline.authority.canonicalActionKeys.filter(isRetiredAction).length, 28);
  assert.equal(baseline.authority.canonicalActionKeys.filter(isClearedAction).length, 2);
  assert.equal(baseline.authority.canonicalActionKeys.length - activeAuthority.canonicalActionKeys.length, 30);
  // v3.2.26 平盘后端清空：合同按现有注册表重算（action 39 → 37、可恢复 TaskPolicy 98 → 83、pair 45 → 39、
  //   bound 38 → 32、unbound 60 → 51，两个摘要随之变化）。
  assert.deepEqual(ACTION_TASK_BINDING_CONTRACT, {
    ...baseline.authority.contract,
    sha256: 'e1c85f7d7a461695aede76ed1b19541552df7fccb8614ebf7fab8673594c29dd',
    actionCount: 37,
    taskPolicyInventoryCount: 83,
    taskPolicyInventorySha256: '39c88ba2909464cf061791868bfb50cad96093dfdca1db4fca9ea24481a90c28',
    pairCount: 39,
    boundTaskKeyCount: 32,
    unboundTaskPolicyCount: 51
  });
  assert.deepEqual(bindingSnapshot(), activeAuthority.bindings);
  assert.deepEqual(CANONICAL_ACTION_KEYS, activeAuthority.canonicalActionKeys);
  assert.deepEqual(LEGACY_HANDLER_PAIRS, activeAuthority.legacyHandlerPairs);
  assert.deepEqual(PLATFORM_CANARY_ACTION_KEYS, baseline.authority.platformCanaryActionKeys);
  const registry = authorityFor(policies);
  assert.deepEqual(registry.summary.actionKeys, activeAuthority.canonicalActionKeys);
  assert.deepEqual(registry.summary.taskPolicyInventory, sorted(baselineRecoverable.map((policy) => policy.taskKey)));
  assert.equal(registry.summary.actionKeys.length, 37);
  assert.equal(registry.summary.pairCount, 39);
  assert.equal(registry.summary.taskPolicyInventory.length, 83);
  assert.equal(registry.summary.boundTaskKeyCount, 32);
  assert.equal(registry.summary.unboundTaskPolicyCount, 51);
  assert.equal(registry.summary.sha256, ACTION_TASK_BINDING_CONTRACT.sha256);
  assert.equal(registry.summary.taskPolicyInventorySha256, ACTION_TASK_BINDING_CONTRACT.taskPolicyInventorySha256);
  const bindingPairs = [];
  for (const [actionKey, taskKeys] of Object.entries(activeAuthority.bindings)) {
    assert.deepEqual(registry.allowedTaskKeys(actionKey), taskKeys);
    for (const taskKey of taskKeys) {
      assert.deepEqual(registry.assertPair(actionKey, taskKey), { actionKey, expectedTaskKey: taskKey });
      bindingPairs.push([actionKey, taskKey]);
    }
  }
  assert.deepEqual(sorted(bindingPairs.map(JSON.stringify)), sorted(LEGACY_HANDLER_PAIRS.map(JSON.stringify)));
  assert.throws(() => registry.assertPair('descriptor:test-action', 'toolbox:merge'), {
    code: 'ACTION_TASK_BINDING_ACTION_UNKNOWN'
  });
  assert.throws(() => registry.assertPair('toolbox:merge', 'new-account:generate'), {
    code: 'ACTION_TASK_BINDING_PAIR_REJECTED'
  });
});

test('保持数量但篡改 TaskPolicy 身份仍被独立 authority 拒绝', () => {
  const changed = policies.map((policy) => policy.channel === 'toolbox:merge'
    ? { ...policy, channel: 'descriptor:test-task', taskKey: 'descriptor:test-task' }
    : policy);
  assert.throws(() => authorityFor(changed), { code: 'ACTION_TASK_BINDING_TASK_POLICY_MISSING' });
});

test('行为样例覆盖每个可恢复 channel 的分类/metadata/lineage，及全部已登记可选 hook', () => {
  const covered = new Map();
  for (const group of Object.values(activeBaselineGroups)) {
    assert.equal(new Set(group).size, group.length);
    for (const channel of group) assert.ok(policyByChannel.has(channel), channel);
  }
  for (const correction of correctedBehaviorCases) {
    for (const channel of correction.channels) {
      assert.ok(baseline.groups[correction.group].includes(channel), `${correction.group} 修正项必须来自基线：${channel}`);
    }
  }
  const effectiveCases = [
    ...activeBehaviorCases.map((scenario) => ({ ...scenario, channels: baselineBehaviorChannels(scenario) }))
      .filter((scenario) => scenario.channels.length > 0),
    ...correctedBehaviorCases
  ];
  for (const scenario of effectiveCases) {
    assert.ok(scenario.samples.length > 0, scenario.group);
    assert.ok(scenario.channels && scenario.channels.length > 0, scenario.group);
    for (const channel of scenario.channels) {
      const hooks = covered.get(channel) || new Set();
      hooks.add(scenario.hook);
      covered.set(channel, hooks);
    }
  }
  for (const policy of activeBaselinePolicies) {
    if (policy.taskKind === 'exclude') {
      assert.equal(covered.has(policy.channel), false, policy.channel);
      continue;
    }
    for (const hook of ['resultClassifier', 'resultMetadataResolver', 'resultFlowIdentities',
      'flowIdentityResolver', 'flowPlanResolver', 'filePlanResolver', 'promotionManifestResolver']) {
      if (policy[hook] === '[callable]') {
        assert.ok(covered.get(policy.channel)?.has(hook), `${policy.channel}.${hook} 未执行行为样例`);
      }
    }
  }
});

for (const scenario of activeBehaviorCases) {
  test(`Archive 固定行为：${scenario.group} / ${scenario.hook}`, async () => {
    for (const channel of baselineBehaviorChannels(scenario)) {
      const policy = policyByChannel.get(channel);
      for (const sample of scenario.samples) {
        const observed = await observeArchiveBehavior(policy, { ...sample, hook: scenario.hook });
        assert.deepEqual(observed, sample.expected, `${channel} / ${scenario.hook} / ${sample.id}`);
      }
    }
  });
}

for (const correction of correctedBehaviorCases) {
  test(`Archive 基线后行为修正：${correction.group} / ${correction.hook}（${correction.channels.join('、')}）`, async () => {
    for (const channel of correction.channels) {
      const policy = policyByChannel.get(channel);
      for (const sample of correction.samples) {
        const observed = await observeArchiveBehavior(policy, { ...sample, hook: correction.hook });
        assert.deepEqual(observed, sample.expected, `${channel} / ${correction.hook} / ${sample.id}`);
      }
    }
  });
}

test('探针可识别相同 callable 形状下的分类和 lineage 行为漂移', async () => {
  const original = policyByChannel.get('vccFinancialOp:import:apply');
  const classifierScenario = baseline.behaviorCases.find((scenario) => (
    scenario.group === 'vccClassifier' && scenario.hook === 'resultClassifier'
  ));
  const classifierSample = classifierScenario.samples.find((sample) => sample.id === 'blocked');
  const wrongClassifier = { ...original, resultClassifier: () => 'succeeded' };
  assert.deepEqual(snapshotArchivePolicies([wrongClassifier]), snapshotArchivePolicies([original]));
  assert.notDeepEqual(
    await observeArchiveBehavior(wrongClassifier, { ...classifierSample, hook: 'resultClassifier' }),
    classifierSample.expected
  );
  const lineageScenario = baseline.behaviorCases.find((scenario) => (
    scenario.group === 'vccFinancialOp:import:apply' && scenario.hook === 'resultFlowIdentities'
  ));
  const lineageSample = lineageScenario.samples.find((sample) => sample.id === 'partial-import-lineage');
  const wrongLineage = { ...original, resultFlowIdentities: () => [] };
  assert.notDeepEqual(
    await observeArchiveBehavior(wrongLineage, { ...lineageSample, hook: 'resultFlowIdentities' }),
    lineageSample.expected
  );
});


test('公共 Archive registry 必须显式装配并在返回可用 registry 前拒绝漂移', () => {
  assert.throws(() => createTaskPolicyRegistry(), /必须显式传入/);
  assert.throws(() => createTaskPolicyRegistry([...archivePolicies, archivePolicies[0]]), /缺失或重复/);
  assert.throws(() => createTaskPolicyRegistry(archivePolicies.slice(1)), /未精确闭合/);
  for (const patch of [
    { channel: 'unregistered:task' },
    { unregisteredField: true },
    { taskKind: 'no-file' },
    { scopeId: 'unregistered-module' },
    { resultClassifier: null },
    { filePlanResolver: null }
  ]) {
    const changed = archivePolicies.map((policy) => policy.channel === 'toolbox:merge'
      ? { ...policy, ...patch }
      : policy);
    assert.throws(() => createTaskPolicyRegistry(changed), TypeError);
  }
  let getterCalls = 0;
  const changed = archivePolicies.map((policy) => policy.channel === 'toolbox:merge'
    ? Object.defineProperty({ ...policy }, 'resultClassifier', { enumerable: true, get() { getterCalls += 1; } })
    : policy);
  assert.throws(() => createTaskPolicyRegistry(changed), /own data property/);
  assert.equal(getterCalls, 0);
});

test('公共 Archive registry 冻结自己的快照并隐藏可变 Map', () => {
  const inputs = archivePolicies.map((policy) => ({ ...policy }));
  const registry = createTaskPolicyRegistry(inputs);
  const index = inputs.findIndex((policy) => policy.channel === 'toolbox:merge');
  inputs[index].resultClassifier = () => 'failed';
  inputs.splice(index, 1);
  assert.equal(registry.require('toolbox:merge').resultClassifier({ status: 'ok' }), 'succeeded');
  assert.equal(Object.isFrozen(registry), true);
  assert.equal(Object.isFrozen(registry.require('toolbox:merge')), true);
  assert.equal(registry.policies, undefined);
  const copy = registry.list();
  copy.length = 0;
  assert.equal(registry.list().length, activeBaselinePolicies.length + newPreparationPolicies.length);
});

test('公共 Archive registry/common 的依赖闭包只含公共机制，没有领域或 composition 回边', () => {
  const allowed = new Set([
    require.resolve('../../../src/main-process/archive-center/task-policy-registry'),
    require.resolve('../../../src/main-process/archive-center/task-policy-common'),
    require.resolve('../../../src/main-process/archive-center/task-file-plan-registry'),
    require.resolve('../../../src/main-process/archive-center/module-scope-registry')
  ]);
  const visited = new Set();
  function visit(module) {
    if (visited.has(module.id)) return;
    visited.add(module.id);
    assert.ok(allowed.has(module.id), '公共模块依赖越界：' + module.id);
    for (const child of module.children) visit(child);
  }
  for (const entry of ['task-policy-registry', 'task-policy-common']) {
    visit(require.cache[require.resolve('../../../src/main-process/archive-center/' + entry)]);
  }
});
