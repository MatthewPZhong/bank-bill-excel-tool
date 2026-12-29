'use strict';

const { types: { isProxy } } = require('node:util');
const { TASK_FILE_PLAN_DEFINITIONS } = require('./task-file-plan-registry');
const { resolveArchiveScope } = require('./module-scope-registry');

const EXCLUDE_REASONS = Object.freeze([
  'read-only-query',
  'file-picker-only',
  'staging-preflight-only',
  'preview-only',
  'cancel-active-task',
  'archive-center-maintenance',
  'ui-navigation'
]);

const SUPPORT_ACTION_POLICIES = Object.freeze([
  Object.freeze({
    channel: 'vccFinancialOp:export:review',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'app:save-user-guide',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'error:export-last',
    kind: 'support-action',
    reason: 'diagnostic-report-export'
  }),
  Object.freeze({
    channel: 'template-resources:save-as',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'template-resources:commit-import',
    kind: 'support-action',
    reason: 'template-resource-version'
  }),
  Object.freeze({
    channel: 'template-resources:set-current-version',
    kind: 'support-action',
    reason: 'template-resource-version'
  }),
  Object.freeze({
    channel: 'template-resources:delete-version',
    kind: 'support-action',
    reason: 'template-resource-version'
  }),
  // v3.2.15：网银账单渠道的维护（仅主库写入，不产生文件；不进入冻结的 G7 TaskPolicy 清单）。
  Object.freeze({
    channel: 'channel:rename',
    kind: 'support-action',
    reason: 'statement-channel'
  }),
  Object.freeze({
    channel: 'channel:delete',
    kind: 'support-action',
    reason: 'statement-channel'
  }),
  Object.freeze({
    channel: 'channel-account-mapping:resolve-conflicts',
    kind: 'support-action',
    reason: 'statement-channel'
  }),
  Object.freeze({
    channel: 'bank-accounts:save-as',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'bank-accounts:commit-import',
    kind: 'support-action',
    reason: 'bank-account-snapshot'
  }),
  // v3.2.16【余额管理】（v3.2.24 起在「设置 → 余额管理」）：修改、删除单条余额种子（只写 balance-seeds 文件，不产生导出文件）。
  Object.freeze({
    channel: 'balance-seed:update',
    kind: 'support-action',
    reason: 'balance-seed'
  }),
  Object.freeze({
    channel: 'balance-seed:delete',
    kind: 'support-action',
    reason: 'balance-seed'
  }),
  // v3.2.25【导入余额】：确认后整批写入余额种子（只写 balance-seeds 文件）；选文件与预检见 staging-preflight-only。
  Object.freeze({
    channel: 'balance-seed:import-apply',
    kind: 'support-action',
    reason: 'balance-seed'
  }),
  // v3.2.24「余额校验」模式：【开始运行】比对并补入缺失的余额种子（只写 balance-seeds 文件）；【导出结果】另存结果 Excel。
  Object.freeze({
    channel: 'balance-check:run',
    kind: 'support-action',
    reason: 'balance-seed'
  }),
  Object.freeze({
    channel: 'balance-check:export',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  // v3.2.25「设置 → AI设置 → 自动化」：保存银行对照表（仅主库写入，不产生文件）。
  Object.freeze({
    channel: 'automation:save-bindings',
    kind: 'support-action',
    reason: 'automation-settings'
  }),
  // v3.2.18 模板管理【更新】：只替换模板表头（仅主库写入，不产生文件）。
  Object.freeze({
    channel: 'template:update-headers',
    kind: 'support-action',
    reason: 'statement-template'
  }),
  // v3.2.18 映射关系管理【特征值管理】：保存 / 删除模板特征值（仅主库写入，不产生文件）。
  Object.freeze({
    channel: 'template:save-feature-filters',
    kind: 'support-action',
    reason: 'statement-template-feature-filter'
  }),
  // v3.2.35 个性化映射设置「存在Pending账单」【Pending账单记录】：导出为用户另存的 Excel；标记已处理仅主库写入，不产生文件。
  Object.freeze({
    channel: 'template:pending-bills:export',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'template:pending-bills:mark-handled',
    kind: 'support-action',
    reason: 'statement-pending-bill'
  }),
  // v3.2.26 Amazon Inbounds单管理：原始表入库、制单 / 重新制单、删除原始表、回导关联表（仅主库写入，不产生文件）；
  //   本批结果表、原始表另存为、数据管理各栏导出为用户另存的 Excel。选文件与比对见 staging-preflight-only。
  Object.freeze({
    channel: 'amazonInbounds:import:commit',
    kind: 'support-action',
    reason: 'amazon-inbounds-data'
  }),
  Object.freeze({
    channel: 'amazonInbounds:run',
    kind: 'support-action',
    reason: 'amazon-inbounds-data'
  }),
  Object.freeze({
    channel: 'amazonInbounds:data:delete-raw-file',
    kind: 'support-action',
    reason: 'amazon-inbounds-data'
  }),
  Object.freeze({
    channel: 'amazonInbounds:data:delete',
    kind: 'support-action',
    reason: 'amazon-inbounds-data'
  }),
  Object.freeze({
    channel: 'amazonInbounds:data:link-import:commit',
    kind: 'support-action',
    reason: 'amazon-inbounds-data'
  }),
  Object.freeze({
    channel: 'amazonInbounds:export:result',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'amazonInbounds:data:save-raw-file',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'amazonInbounds:data:export',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  // v3.2.30 业务OP校验：导入（选文件后整批校验入库）、运行、删除数据（主库目录表与 run-data/biz-op-check/ 下的数据文件）；
  //   导出结果为用户另存的 Excel。
  Object.freeze({
    channel: 'bizOpCheck:import',
    kind: 'support-action',
    reason: 'biz-op-check-data'
  }),
  Object.freeze({
    channel: 'bizOpCheck:run',
    kind: 'support-action',
    reason: 'biz-op-check-data'
  }),
  Object.freeze({
    channel: 'bizOpCheck:data:delete',
    kind: 'support-action',
    reason: 'biz-op-check-data'
  }),
  Object.freeze({
    channel: 'bizOpCheck:export',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  // v3.2.33 表格文件数据处理：保存 / 删除流程、删除执行记录（主库台账）；运行把结果直接写到用户选的目录，
  //   导出记录为用户另存的 Excel。
  Object.freeze({
    channel: 'tableFileProcessing:flow:save',
    kind: 'support-action',
    reason: 'table-file-processing-data'
  }),
  Object.freeze({
    channel: 'tableFileProcessing:flow:delete',
    kind: 'support-action',
    reason: 'table-file-processing-data'
  }),
  Object.freeze({
    channel: 'tableFileProcessing:records:delete',
    kind: 'support-action',
    reason: 'table-file-processing-data'
  }),
  Object.freeze({
    channel: 'tableFileProcessing:run',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'tableFileProcessing:records:export',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  // v3.2.33 线下调拨单制作：账单入库并生成调拨单、删除原始账单（主库与 offline-allocation/source-files/ 下的账单文件）；
  //   模板的新建、更新、改名、删除、映射、账户映射与调拨策略表（仅主库写入）；调拨单、原始账单、模板配置为用户另存。
  Object.freeze({
    channel: 'offlineAllocation:import:commit',
    kind: 'support-action',
    reason: 'offline-allocation-data'
  }),
  Object.freeze({
    channel: 'offlineAllocation:data:delete-file',
    kind: 'support-action',
    reason: 'offline-allocation-data'
  }),
  Object.freeze({
    channel: 'offlineAllocation:data:delete',
    kind: 'support-action',
    reason: 'offline-allocation-data'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template:commit-import',
    kind: 'support-action',
    reason: 'offline-allocation-template'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template:commit-update',
    kind: 'support-action',
    reason: 'offline-allocation-template'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template:rename',
    kind: 'support-action',
    reason: 'offline-allocation-template'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template:delete',
    kind: 'support-action',
    reason: 'offline-allocation-template'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template:save-mappings',
    kind: 'support-action',
    reason: 'offline-allocation-template'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template:save-feature-filters',
    kind: 'support-action',
    reason: 'offline-allocation-template'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template:save-account-mappings',
    kind: 'support-action',
    reason: 'offline-allocation-template'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template:save-strategies',
    kind: 'support-action',
    reason: 'offline-allocation-template'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template-file:commit-import',
    kind: 'support-action',
    reason: 'offline-allocation-template'
  }),
  Object.freeze({
    channel: 'offlineAllocation:export:result',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'offlineAllocation:data:save-file',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'offlineAllocation:data:export',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  Object.freeze({
    channel: 'offlineAllocation:template-file:export',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  // v3.2.34 平盘对账（重做）· 平盘订单销账处理：导入四张输入表、保存渠道分工 / 账期 / 配置、运行、回导调整、结果确认
  //   （主库目录表与设置、run-data/position-recon/ 下的数据文件）；导出待确认表、销账表、匹配表为用户另存的 Excel。
  //   v3.2.36 起「平盘资金性质校验」共用这一组通道（请求带 feature），数据在 run-data/position-fund-nature/，性质相同。
  Object.freeze({
    channel: 'positionRecon:import',
    kind: 'support-action',
    reason: 'position-recon-data'
  }),
  Object.freeze({
    channel: 'positionRecon:assignment:save',
    kind: 'support-action',
    reason: 'position-recon-data'
  }),
  Object.freeze({
    channel: 'positionRecon:period:save',
    kind: 'support-action',
    reason: 'position-recon-data'
  }),
  Object.freeze({
    channel: 'positionRecon:config:save',
    kind: 'support-action',
    reason: 'position-recon-data'
  }),
  Object.freeze({
    channel: 'positionRecon:run',
    kind: 'support-action',
    reason: 'position-recon-data'
  }),
  Object.freeze({
    channel: 'positionRecon:adjustments:import',
    kind: 'support-action',
    reason: 'position-recon-data'
  }),
  Object.freeze({
    channel: 'positionRecon:confirm',
    kind: 'support-action',
    reason: 'position-recon-data'
  }),
  Object.freeze({
    channel: 'positionRecon:export',
    kind: 'support-action',
    reason: 'user-document-export'
  }),
  // v3.2.36：是否存储原始导入文件、删除（批次 / 待确认结果 / 输入表）；导出存下的原始文件为用户另存。
  Object.freeze({
    channel: 'positionRecon:import-options:save',
    kind: 'support-action',
    reason: 'position-recon-data'
  }),
  Object.freeze({
    channel: 'positionRecon:data:delete',
    kind: 'support-action',
    reason: 'position-recon-data'
  }),
  Object.freeze({
    channel: 'positionRecon:originals:export',
    kind: 'support-action',
    reason: 'user-document-export'
  })
]);

const FILE_ACTION_CHANNELS = Object.freeze(Object.keys(TASK_FILE_PLAN_DEFINITIONS));
const NO_FILE_ACTION_CHANNELS = Object.freeze([

  'account-mapping:distribute-migration',
  'account-mapping:save',
  'balance-adjustment:save',
  'big-account:save-own-accounts',
  'template:clear-bill-split-merge-groups',
  'template:delete',
  'template:delete-bill-split-row',
  'template:rename',
  'template:save-amount-split-rules',
  'template:save-bill-split-amount-rules',
  'template:save-bill-split-mappings',
  'template:save-bill-split-merge-group',
  'template:save-bill-split-meta',
  'template:save-bill-split-row',
  'template:save-bill-split-row-count',
  'template:save-filename-fixed-field',
  'template:set-child-parent',
  'template:set-parent-status',
  'channels:create',
  'channels:delete',
  'channels:update',
  'fund-transfer-account-mapping:save',
  'scenarios:batch-delete',
  'scenarios:create',
  'scenarios:delete',
  'scenarios:set-applicable-channels',
  'scenarios:toggle-enabled',
  'scenarios:transfer',
  'scenarios:update',
  'linked-table:delete-by-date-range',
  'recon-id-fix:clear-session',
  'recon-id-fix:run',
  'vccOpCalc:run:compute-amounts',
  'vccOpCalc:run:save',
  'vccFinancialOp:data-manager:delete',
  'vccFinancialOp:opening:initialize',
  'vccFinancialOp:run:adjustment-add',
  'vccFinancialOp:run:archive',
  'vccFinancialOp:run:calculate',
  'vccFinancialOp:run:unarchive',
  'pre-fund-reconciliation:run',
  'pre-fund-reconciliation:temp:clear',
  'pre-fund-reconciliation:temp:delete',
  'pre-fund-reconciliation:temp:delete-by-date-range',
  'duplicate-inbound-match:run',
  'bank-statement:run',
  'template:save-mappings'
]);
const RESERVE_CHANNELS_BY_SCOPE = Object.freeze({
  STATEMENT: Object.freeze([
    'account-mapping:distribute-migration',
    'account-mapping:save',
    'balance-adjustment:save',
    'big-account:import-bank-info',
    'big-account:save-own-accounts',
    'file:complete-big-account-selection',
    'file:export-balance',
    'file:export-detail',
    'file:import',
    'file:save-balance-seed',
    'monthly-balance:assemble',
    'monthly-balance:export',
    'template:save-mappings',
    'template:clear-bill-split-merge-groups',
    'template:delete',
    'template:delete-bill-split-row',
    'template:export-bundle',
    'template:import',
    'template:import-bundle',
    'template:rename',
    'template:save-amount-split-rules',
    'template:save-bill-split-amount-rules',
    'template:save-bill-split-mappings',
    'template:save-bill-split-merge-group',
    'template:save-bill-split-meta',
    'template:save-bill-split-row',
    'template:save-bill-split-row-count',
    'template:save-filename-fixed-field',
    'template:set-child-parent',
    'template:set-parent-status'
  ]),
  NEWACCOUNT: Object.freeze([
    'new-account:export',
    'new-account:generate'
  ]),
  FUNDRECON: Object.freeze([
    'bank-statement:batch-import',
    'bank-statement:export',
    'bank-statement:import',
    'bank-statement:run',
    'channels:create',
    'channels:delete',
    'channels:update',
    'fund-transfer-account-mapping:save',
    'gateway-recon:import',
    'scenarios:batch-delete',
    'scenarios:create',
    'scenarios:delete',
    'scenarios:export-bundle',
    'scenarios:import-bundle-apply',
    'scenarios:set-applicable-channels',
    'scenarios:toggle-enabled',
    'scenarios:transfer',
    'scenarios:update'
  ]),
  LINKED: Object.freeze([
    'linked-table:delete-by-date-range',
    'linked-table:import'
  ]),
  RECONFIX: Object.freeze([
    'recon-id-fix:clear-session',
    'recon-id-fix:export',
    'recon-id-fix:import',
    'recon-id-fix:run'
  ]),
  VCCOP: Object.freeze([
    'vccOpCalc:import:scan',
    'vccOpCalc:run:compute-amounts',
    'vccOpCalc:run:save'
  ]),
  VCCFINOP: Object.freeze([
    'vccFinancialOp:data-manager:delete',
    'vccFinancialOp:data-manager:export',
    'vccFinancialOp:export:import-audit',
    'vccFinancialOp:export:result',
    'vccFinancialOp:import:apply',
    'vccFinancialOp:opening:initialize',
    'vccFinancialOp:run:adjustment-add',
    'vccFinancialOp:run:archive',
    'vccFinancialOp:run:calculate',
    'vccFinancialOp:run:unarchive'
  ]),
  PREFUND: Object.freeze([
    'pre-fund-reconciliation:export',
    'pre-fund-reconciliation:import-bank',
    'pre-fund-reconciliation:run',
    'pre-fund-reconciliation:temp:clear',
    'pre-fund-reconciliation:temp:delete',
    'pre-fund-reconciliation:temp:delete-by-date-range'
  ]),
  PREFUNDTEMP: Object.freeze([
    'pre-fund-reconciliation:import-mpt',
    'pre-fund-reconciliation:mpt-errors:export',
    'pre-fund-reconciliation:mpt-errors:repair'
  ]),
  DUPINBOUND: Object.freeze([
    'duplicate-inbound-match:export',
    'duplicate-inbound-match:import-files',
    'duplicate-inbound-match:run'
  ]),
  TOOLBOX: Object.freeze([
    'toolbox:merge',
    'toolbox:split:export'
  ])
});

const EXCLUDED_CHANNELS_BY_REASON = Object.freeze({
  'read-only-query': Object.freeze([
    'channel:list',
    'channel:list-account-banks',
    'channel-account-mapping:list-conflicts',
    'account-mapping:check-migration-pending',
    'account-mapping:get-migration-data',
    'account-mapping:list',
    'app-update:get-status',
    'app:get-info',
    'archive-center:get-batch',
    'archive-center:get-settings',
    'archive-center:get-stats',
    'archive-center:list-batches',
    'archive-center:list-delete-cleanup-jobs',
    'archive-center:prepare-delete-batch',
    'ai-assistant:get-settings',
    'ai-assistant:list-models',
    'assistant-window:get-config',
    'automation:get-settings',
    'automation:list-bindings',
    'general-settings:get',
    'balance-adjustment:list',
    'balance-seed:list',
    'bank-accounts:get-overview',
    'bank-accounts:list',
    'bank-statement:c3-candidate-count',
    'bank-statement:refund-candidate-count',
    'bank-statement:session-status',
    'big-account:get-with-own',
    'channels:list',
    'duplicate-inbound-match:session-status',
    'fund-transfer-account-mapping:list',
    'linked-table:count-by-date-range',
    'linked-table:get-retention-settings',
    'linked-table:list',
    'linked-table:row-count',
    'pre-fund-reconciliation:session-status',
    'pre-fund-reconciliation:temp:count-by-date-range',
    'pre-fund-reconciliation:temp:list',
    'recon-id-fix:session-status',
    'scenarios:fund-type-enum',
    'scenarios:gateway-recon-headers',
    'scenarios:get',
    'scenarios:get-applicable-channels',
    'scenarios:list',
    'scenarios:recon-id-fix-fields',
    'settings:get-enabled-modules',
    'settings:get-ui-style',
    'template-resources:get',
    'template-resources:list',
    'template-resources:list-changes',
    'template:get-amount-split-rules',
    'template:get-bill-split-config',
    'template:get-mappings',
    'template:list',
    'template:list-children',
    'template:pending-bills:get',
    'template:pending-bills:list',
    'vccOpCalc:balance:get',
    'vccOpCalc:balance:list-months',
    'vccFinancialOp:data-manager:delete-targets',
    'vccFinancialOp:data-manager:overview',
    'vccFinancialOp:imports:list-months',
    'vccFinancialOp:imports:list-records',
    'vccFinancialOp:run:adjustment-options',
    'vccFinancialOp:run:archived-months',
    'vccFinancialOp:run:get',
    'vccFinancialOp:run:latest-archived',
    'amazonInbounds:state',
    'amazonInbounds:data:list-results',
    'amazonInbounds:data:list-links',
    'amazonInbounds:data:list-raw-files',
    'amazonInbounds:data:get-raw-file',
    'bizOpCheck:state',
    'bizOpCheck:data:list',
    'tableFileProcessing:state',
    'tableFileProcessing:flow:get',
    'tableFileProcessing:records:list',
    'tableFileProcessing:records:get',
    'offlineAllocation:state',
    'offlineAllocation:template:list',
    'offlineAllocation:data:list-rows',
    'offlineAllocation:data:list-files',
    'offlineAllocation:data:preview-file',
    'positionRecon:state',
    'positionRecon:assignment:get',
    'positionRecon:config:get',
    'positionRecon:data:list',
    'positionRecon:data:rows',
    'positionRecon:originals:list'
  ]),
  'file-picker-only': Object.freeze([
    'background:select-file',
    'bank-accounts:pick-import-file',
    'scenarios:import-bundle',
    'template-resources:pick-import-file',
    'vccOpCalc:import:pick-files',
    'vccFinancialOp:import:pick-files'
  ]),
  'staging-preflight-only': Object.freeze([
    'balance-check:import',
    'balance-seed:import-preview',
    'bank-accounts:discard-import',
    'bank-accounts:prepare-import',
    'file:import-balance-seed-file',
    'template-resources:discard-import',
    'template-resources:prepare-import',
    'template:discard-import',
    'template:prepare-import',
    'template:preview-header-update',
    'amazonInbounds:import:prepare',
    'amazonInbounds:import:discard',
    'amazonInbounds:data:link-import:prepare',
    'amazonInbounds:data:link-import:discard',
    'tableFileProcessing:flow:read-sample',
    'tableFileProcessing:files:import',
    'offlineAllocation:import:prepare',
    'offlineAllocation:import:discard',
    'offlineAllocation:template:prepare-import',
    'offlineAllocation:template:prepare-update',
    'offlineAllocation:template:discard-import',
    'offlineAllocation:template-file:prepare-import'
  ]),
  'preview-only': Object.freeze([
    'file:extract-big-account-order',
    'template:preview-delete-bill-split-row',
    'toolbox:split:read',
    'toolbox:split:read-values',
    'vccFinancialOp:data-manager:delete-preview',
    'vccFinancialOp:data-manager:export-preview',
    'vccFinancialOp:run:preflight',
    'vccFinancialOp:run:unarchive-preview',
    'amazonInbounds:run:preflight',
    'bizOpCheck:run:preflight'
  ]),
  'cancel-active-task': Object.freeze([
    'toolbox:split:cancel-read',
    'file:cancel-big-account-selection',
    'vccFinancialOp:task:cancel',
    'assistant-window:cancel',
    'bizOpCheck:cancel',
    'tableFileProcessing:cancel',
    'positionRecon:cancel'
  ]),
  'archive-center-maintenance': Object.freeze([
    'archive-center:change-storage-location',
    'archive-center:delete-batch',
    'archive-center:discard-storage-selection',
    'archive-center:open-file',
    'archive-center:retry-batch',
    'archive-center:retry-delete-cleanup-job',
    'archive-center:save-as',
    'archive-center:select-retry-sources',
    'archive-center:select-storage-location',
    'archive-center:set-locked',
    'archive-center:set-retention-days',
    'archive-center:set-module-retention-days',
    'archive-center:start-entry-maintenance'
  ]),
  'ui-navigation': Object.freeze([
    'app-update:check-now',
    'app-update:restart-and-install',
    'app-update:set-enabled',
    'ai-assistant:new-session',
    'ai-assistant:save-settings',
    'ai-assistant:set-enabled',
    'ai-assistant:set-gateway-key',
    'assistant-window:send',
    'automation:open-log',
    'automation:set-enabled',
    'automation:set-split-by-channel',
    'general-settings:set-background-enabled',
    'general-settings:set-launch-at-login',
    'background:reset',
    'background:save',
    'linked-table:set-retention-days',
    'settings:acknowledge-release-notes',
    'settings:set-current-module',
    'settings:set-dark-mode-lightness',
    'settings:set-dark-mode-schedule',
    'settings:set-dynamic-background',
    'settings:set-enabled-modules',
    'settings:set-recon-id-fix-bill-category',
    'window:close',
    'window:minimize',
    'window:toggle-maximize'
  ])
});


const RECOVERABLE_POLICY_KEYS = Object.freeze([
  'channel', 'scopeId', 'moduleCode', 'moduleName', 'taskKey', 'batchPolicy',
  'taskKind', 'allocation', 'filePlanSourceKind', 'filePlanResolver',
  'promotionManifestResolver', 'workerContext', 'startsNewFlow',
  'flowIdentityResolver', 'flowPlanResolver', 'resultClassifier',
  'bindResultFlowIdentitiesOnFailure', 'resultMetadataResolver', 'resultFlowIdentities'
].sort());
const EXCLUDE_POLICY_KEYS = Object.freeze([
  'channel', 'batchPolicy', 'taskKind', 'workerContext', 'excludeReason'
].sort());

// 独立 inventory 只审核显式注入的注册项，不装配或选择任何领域 hook。
function validatePolicies(policies) {
  if (!Array.isArray(policies) || isProxy(policies)) {
    throw new TypeError('TaskPolicyRegistry 必须显式传入 policy 数组');
  }
  const expectedKinds = new Map([
    ...FILE_ACTION_CHANNELS.map((channel) => [channel, 'file']),
    ...NO_FILE_ACTION_CHANNELS.map((channel) => [channel, 'no-file'])
  ]);
  const excludedReasons = new Map(Object.entries(EXCLUDED_CHANNELS_BY_REASON)
    .flatMap(([reason, channels]) => channels.map((channel) => [channel, reason])));
  const expectedScopes = new Map(Object.entries(RESERVE_CHANNELS_BY_SCOPE)
    .flatMap(([scopeKey, channels]) => channels.map((channel) => [channel, resolveArchiveScope(scopeKey)])));
  const byChannel = new Map();
  for (const policy of policies) {
    if (!policy || typeof policy !== 'object' || isProxy(policy)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(policy))) {
      throw new TypeError('TaskPolicy 必须是非 Proxy plain data object');
    }
    const descriptors = Object.getOwnPropertyDescriptors(policy);
    if (Reflect.ownKeys(descriptors).some((key) => typeof key !== 'string'
        || !Object.hasOwn(descriptors[key], 'value') || !descriptors[key].enumerable)) {
      throw new TypeError('TaskPolicy 必须只包含 enumerable own data property');
    }
    const snapshot = Object.fromEntries(Object.entries(descriptors)
      .map(([key, descriptor]) => [key, descriptor.value]));
    if (typeof snapshot.channel !== 'string' || byChannel.has(snapshot.channel)) {
      throw new TypeError('TaskPolicy channel 缺失或重复：' + String(snapshot.channel));
    }
    const expectedKind = expectedKinds.get(snapshot.channel);
    const expectedKeys = expectedKind ? RECOVERABLE_POLICY_KEYS : EXCLUDE_POLICY_KEYS;
    const actualKeys = Object.keys(snapshot).sort();
    if (actualKeys.length !== expectedKeys.length
        || actualKeys.some((key, index) => key !== expectedKeys[index])) {
      throw new TypeError('TaskPolicy exact key inventory 漂移：' + snapshot.channel);
    }
    if (expectedKind) {
      if (snapshot.taskKind !== expectedKind || snapshot.taskKey !== snapshot.channel
          || snapshot.batchPolicy !== (expectedKind === 'file' ? 'reserve' : 'no-file')) {
        throw new TypeError('TaskPolicy file/no-file 身份漂移：' + snapshot.channel);
      }
      const scope = expectedScopes.get(snapshot.channel);
      if (!scope || snapshot.scopeId !== scope.id || snapshot.moduleCode !== scope.storageCode
          || snapshot.moduleName !== scope.name
          || typeof snapshot.startsNewFlow !== 'boolean'
          || typeof snapshot.bindResultFlowIdentitiesOnFailure !== 'boolean'
          || !['none', 'batch', 'operation'].includes(snapshot.workerContext)
          || ['resultClassifier', 'resultMetadataResolver', 'resultFlowIdentities']
            .some((key) => typeof snapshot[key] !== 'function')
          || ['flowIdentityResolver', 'flowPlanResolver']
            .some((key) => snapshot[key] !== null && typeof snapshot[key] !== 'function')) {
        throw new TypeError('TaskPolicy module 或 lifecycle hook 非法：' + snapshot.channel);
      }
      const definition = TASK_FILE_PLAN_DEFINITIONS[snapshot.channel];
      if (definition
        ? snapshot.allocation !== definition.allocation
          || snapshot.filePlanSourceKind !== definition.sourceKind
          || snapshot.workerContext !== definition.workerContext
          || typeof snapshot.filePlanResolver !== 'function'
          || (definition.promotionManifestResolver === null
            ? snapshot.promotionManifestResolver !== null
            : typeof snapshot.promotionManifestResolver !== 'function')
        : snapshot.allocation !== 'none' || snapshot.filePlanSourceKind !== null
          || snapshot.filePlanResolver !== null || snapshot.promotionManifestResolver !== null) {
        throw new TypeError('TaskPolicy FilePlan 注册非法：' + snapshot.channel);
      }
    } else if (!excludedReasons.has(snapshot.channel)
        || snapshot.taskKind !== 'exclude' || snapshot.batchPolicy !== 'exclude'
        || snapshot.workerContext !== 'none'
        || snapshot.excludeReason !== excludedReasons.get(snapshot.channel)) {
      throw new TypeError('TaskPolicy 未登记或 exclude 分类漂移：' + snapshot.channel);
    }
    byChannel.set(snapshot.channel, Object.freeze(snapshot));
  }
  const expectedChannels = [...expectedKinds.keys(), ...excludedReasons.keys()];
  if (byChannel.size !== expectedChannels.length
      || expectedChannels.some((channel) => !byChannel.has(channel))) {
    throw new TypeError('TaskPolicy file/no-file/exclude literal inventory 未精确闭合');
  }
  return byChannel;
}

class TaskPolicyRegistry {
  #policies;

  constructor(policies) {
    this.#policies = validatePolicies(policies);
    Object.freeze(this);
  }

  get(channel) {
    return this.#policies.get(String(channel || '')) || null;
  }

  require(channel) {
    const policy = this.get(channel);
    if (!policy) throw new Error('未登记 task policy：' + String(channel || ''));
    return policy;
  }

  list() {
    return [...this.#policies.values()];
  }

  channels(batchPolicy = '') {
    return this.list()
      .filter((policy) => !batchPolicy || policy.batchPolicy === batchPolicy)
      .map((policy) => policy.channel)
      .sort();
  }
}

function createTaskPolicyRegistry(policies) {
  return new TaskPolicyRegistry(policies);
}

module.exports = {
  EXCLUDED_CHANNELS_BY_REASON,
  EXCLUDE_REASONS,
  FILE_ACTION_CHANNELS,
  NO_FILE_ACTION_CHANNELS,
  RESERVE_CHANNELS_BY_SCOPE,
  SUPPORT_ACTION_POLICIES,
  TaskPolicyRegistry,
  createTaskPolicyRegistry
};
