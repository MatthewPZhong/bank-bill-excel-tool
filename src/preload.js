const { contextBridge, ipcRenderer } = require('electron');

// v2.0.0-beta.3 PR #32b：暴露银行对账单处理模块的字段常量到 renderer
// 注：Electron sandbox 限制 preload require 自定义模块，不能 require '../constants/*'。
// 此处 inline 常量副本，必须与 src/constants/bank-statement-fields.js 同步：
//   - 任意修改 BANK_STATEMENT_FIELDS / BANK_STATEMENT_VIRTUAL_AMOUNT_ABS，必须同时改这里和 src/constants/。
//   - v2.1.15 W1：GATEWAY_RECON_FIELDS 不再 inline（C3 改读 xlsx 表头，走 IPC scenarios:gateway-recon-headers）。
const BANK_STATEMENT_FIELDS = Object.freeze([
  '账户主体', '账户BU', 'BizId', 'BillDate', 'ValueDate', 'Channel', '地区', 'MerchantId',
  'Currency', 'Credit Amount', 'Debit Amount', 'ReconciliationId', 'ChannelOrderNo',
  'CustomerRef', 'Account Reference', 'Transaction Description', '合并单号', '合并状态', 'Extra Information',
  'Payment Detail', 'Payee Name', 'Payee CardNo', 'Drawee Name', 'Drawee CardNo',
  'By Order Of/Beneficiary', 'Extra Fee', 'tradeChannel', 'FundType', 'Remark-description',
  'Datasource', 'Remark-BU', '回填方式', '关联大账号', '自动分类规则', '分类人',
  '清算网络', '最近修改时间', 'Recon Amount', 'OriginBillId', 'fxChannel', 'fxReconId',
  'buyCurrency', 'buyAmount', 'sellCurrency', 'sellAmount', '拆分信息'
]);
const BANK_STATEMENT_VIRTUAL_AMOUNT_ABS = '发生额绝对值';
const BANK_STATEMENT_FIELDS_FOR_C3 = Object.freeze([
  ...BANK_STATEMENT_FIELDS,
  BANK_STATEMENT_VIRTUAL_AMOUNT_ABS
]);
// v2.1.15 W1：C3「网关账单字段」枚举改为运行时读 assets/网关对账单.xlsx 表头（经 IPC
//   scenarios:gateway-recon-headers）。旧 inline GATEWAY_RECON_FIELDS 同步副本已移除，
//   appConstants.gatewayReconFields 随之下线（renderer 改异步加载缓存，见 renderer-dialogs.js）。

// v2.1.0-beta.1 PR-A：单据对账 ReconID 修复模块字段常量（spec §四）
// 注：与 src/constants/recon-id-fix-fields.js 同步——任意修改两端都要改
//      （PR-B 才会创建 src/constants/recon-id-fix-fields.js，PR-A 仅 inline 在此处）
const BUSINESS_BILL_FIELDS = Object.freeze([
  'BillDate', 'Bank', 'MerchantId', 'OrderId', 'DataSource', 'OppBu', 'OriginBillSource',
  'BillType', 'Type', 'Reference', 'Currency', 'Amount', 'OriginBillBizId', 'ReconBillBizId',
  'BizType', 'reconId', 'clientId', 'AccountId', 'createTime', 'finishTime', 'subRcptType',
  '订单创建来源', '交易订单号'
]);
const OPPONENT_BILL_FIELDS = Object.freeze([
  'BillDate', 'Bank', 'MerchantId', 'OrderId', 'DataSource', 'OppBu', 'OriginBillSource',
  'BillType', 'Type', 'Reference', 'Currency', 'Amount', 'OriginBillBizId', 'ReconBillBizId',
  'BizType', 'reconId', 'clientId', 'AccountId', 'createTime', 'finishTime', 'subRcptType',
  '交易订单号'
]);

// v2.1.0-beta.3：网关对账单 ReconID 修复（gateway 子模式）字段常量
// 与 src/constants/gateway-bill-recon-fields.js 同步——任意修改两端都要改
// ⚠️ GATEWAY_BILL_FIELDS（C4-gateway，写死常量）与 C3 网关账单字段分属两个模块，不要相互引用。
//    v2.1.15 W1 起 C3 字段改读 xlsx 表头（IPC），本常量仍为 C4-gateway 的写死字段，不受影响。
const GATEWAY_BILL_FIELDS = Object.freeze([
  'BillDate', 'Bank', 'MerchantId', 'OrderId', 'DataSource', 'OppBu', 'OriginBillSource',
  'BillType', 'Type(0:1对1,1:1对多,2:多对1,3:多对1（轧差合并)', 'Reference', 'Currency', 'Amount',
  'OriginBillBizId', 'ReconBillBizId', 'reconciliationId', 'tradeType', 'clientId', 'name',
  'cardNo', '真实渠道', '清算网络', '对账批次号', 'createTime', 'finishTime',
  'LOriginalId', 'remark1', 'remark2', 'bookdate', 'valuedate', 'fileId', 'AccountRef'
]);
const CHANNEL_BILL_FIELDS = Object.freeze([
  'channelName', 'merchantId', 'reconciliationId', 'channelOrderNo', 'name', 'cardNo',
  'currency', 'requestAmount', 'receiveAmount', 'extraFee', '清算网络', 'createTime',
  'finishTime', 'additionInfo', 'remark', 'COriginalId'
]);
const ORDER_REPAIR_FIELDS_GATEWAY = Object.freeze([
  'BillDate', 'Bank', 'MerchantId', 'OrderId', 'DataSource', 'OppBu', 'OriginBillSource',
  'BillType', 'Type', 'Reference', 'Currency', 'Amount', 'OriginBillBizId', 'ReconBillBizId'
]);

contextBridge.exposeInMainWorld('appConstants', {
  bankStatementFields: BANK_STATEMENT_FIELDS,
  bankStatementFieldsForC3: BANK_STATEMENT_FIELDS_FOR_C3,
  bankStatementVirtualAmountAbs: BANK_STATEMENT_VIRTUAL_AMOUNT_ABS,
  // v2.1.15 W1：gatewayReconFields 已下线 —— C3「网关账单字段」改读 xlsx 表头（IPC scenarios:gateway-recon-headers）
  // v2.1.0-beta.1 PR-A：单据对账 ReconID 修复模块的两 sheet 表头
  businessBillFields: BUSINESS_BILL_FIELDS,
  opponentBillFields: OPPONENT_BILL_FIELDS,
  // v2.1.0-beta.3：网关对账单 ReconID 修复模块的 3 个字段常量
  gatewayBillFields: GATEWAY_BILL_FIELDS,
  channelBillFields: CHANNEL_BILL_FIELDS,
  orderRepairFieldsGateway: ORDER_REPAIR_FIELDS_GATEWAY
});

// v3.2.17：Main 建窗时经 additionalArguments 传入已保存的深色深浅度，供 head 同步脚本绘制首帧。
// sandbox 下不能 require src/shared/dark-mode-schedule.js，此处只接受 0–100 整数，其余按 0。
const INITIAL_DARK_MODE_LIGHTNESS = (() => {
  const prefix = '--dark-mode-lightness=';
  const arg = (process.argv || []).find((value) => typeof value === 'string' && value.startsWith(prefix));
  const text = arg ? arg.slice(prefix.length) : '';
  const value = /^\d{1,3}$/.test(text) ? Number(text) : 0;
  return value <= 100 ? value : 0;
})();

contextBridge.exposeInMainWorld('desktopApi', {
  // v2.1.13 E2：暴露平台标识，供 renderer 判断是否应用 Win 端 Noto Sans SC 字体（仅 win32 生效）
  platform: process.platform,
  // 只读 preview 能力标志：生产启动恒为 false，仅 APP_CAPTURE_PATH 截图进程可安装合成 UI hook。
  previewCapture: Boolean(process.env.APP_CAPTURE_PATH),
  app: {
    getInfo: () => ipcRenderer.invoke('app:get-info'),
    saveUserGuide: () => ipcRenderer.invoke('app:save-user-guide'),
    reportStartupMetrics: (payload) => ipcRenderer.send('app:report-startup-metrics', payload),
    // v2.1.8 N1' (v0.7)：renderer 节流后上报用户活动（mousemove/keydown/click），main 维护 lastUserActivityTs
    //   单向通道 ipcRenderer.send，不等回包；node-side 仅更新时间戳（无业务副作用）
    reportUserActivity: () => ipcRenderer.send('app:user-activity'),
    // v2.1.9 SR-log-1 (T32g)：renderer 通用告警上报 IPC（spec §15.4）
    //   payload schema (spec §15.3)：{ ts?, level, source?, domain?, message, details?, stack? }
    //     - level: 'error' | 'warning' | 'info'
    //     - source 缺省 → main 端兜底 'renderer'
    //   单向通道 ipcRenderer.send，不等回包；main 端用 appendActivityLogEntry 双写日志
    //   typical caller：setStatus(msg, 'error')/createAlertDialog wrapper hijack（spec §15.5）
    //   失败 graceful：renderer 内 try-catch 不阻塞 UI（spec §15.10）
    reportLog: (payload) => ipcRenderer.send('app:report-log', payload)
  },
  appUpdate: {
    getStatus: () => ipcRenderer.invoke('app-update:get-status'),
    setEnabled: (enabled) => ipcRenderer.invoke('app-update:set-enabled', enabled),
    checkNow: () => ipcRenderer.invoke('app-update:check-now'),
    restartAndInstall: () => ipcRenderer.invoke('app-update:restart-and-install'),
    onStatusChanged: (listener) => {
      const wrapped = (_event, status) => {
        try { listener(status); } catch (_error) { /* renderer listener errors must not break IPC */ }
      };
      ipcRenderer.on('app-update:status-changed', wrapped);
      return () => ipcRenderer.removeListener('app-update:status-changed', wrapped);
    }
  },
  archiveCenter: {
    listBatches: (filters) => ipcRenderer.invoke('archive-center:list-batches', filters),
    getBatch: (batchId) => ipcRenderer.invoke('archive-center:get-batch', batchId),
    openFile: (fileRefId) => ipcRenderer.invoke('archive-center:open-file', fileRefId),
    saveAs: (fileRefId) => ipcRenderer.invoke('archive-center:save-as', fileRefId),
    setLocked: (batchId, locked) => ipcRenderer.invoke('archive-center:set-locked', batchId, locked),
    prepareDeleteBatch: (batchId) => ipcRenderer.invoke('archive-center:prepare-delete-batch', batchId),
    deleteBatch: (batchId, confirmationToken) => ipcRenderer.invoke('archive-center:delete-batch', batchId, confirmationToken),
    listDeleteCleanupJobs: () => ipcRenderer.invoke('archive-center:list-delete-cleanup-jobs'),
    retryDeleteCleanupJob: (cleanupJobId) => ipcRenderer.invoke('archive-center:retry-delete-cleanup-job', cleanupJobId),
    selectRetrySources: (batchId) => ipcRenderer.invoke('archive-center:select-retry-sources', batchId),
    retryBatch: (batchId, sourcePaths) => ipcRenderer.invoke('archive-center:retry-batch', batchId, sourcePaths),
    getSettings: () => ipcRenderer.invoke('archive-center:get-settings'),
    selectStorageLocation: () => ipcRenderer.invoke('archive-center:select-storage-location'),
    discardStorageSelection: (selectionToken) => ipcRenderer.invoke('archive-center:discard-storage-selection', selectionToken),
    changeStorageLocation: (selectionToken) => ipcRenderer.invoke('archive-center:change-storage-location', selectionToken),
    onStorageMigrationProgress: (listener) => {
      const wrapped = (_event, progress) => {
        try { listener(progress); } catch (_error) { /* renderer listener errors are isolated */ }
      };
      ipcRenderer.on('archive-center:storage-migration-progress', wrapped);
      return () => ipcRenderer.removeListener('archive-center:storage-migration-progress', wrapped);
    },
    startEntryMaintenance: (visitId) => (
      ipcRenderer.invoke('archive-center:start-entry-maintenance', visitId)
    ),
    onEntryMaintenanceProgress: (listener) => {
      const wrapped = (_event, progress) => {
        try { listener(progress); } catch (_error) { /* renderer listener errors are isolated */ }
      };
      ipcRenderer.on('archive-center:entry-maintenance-progress', wrapped);
      return () => ipcRenderer.removeListener('archive-center:entry-maintenance-progress', wrapped);
    },
    onEntryMaintenanceCompleted: (listener) => {
      const wrapped = (_event, result) => {
        try { listener(result); } catch (_error) { /* renderer listener errors are isolated */ }
      };
      ipcRenderer.on('archive-center:entry-maintenance-completed', wrapped);
      return () => ipcRenderer.removeListener('archive-center:entry-maintenance-completed', wrapped);
    },
    onEntryMaintenanceFailed: (listener) => {
      const wrapped = (_event, failure) => {
        try { listener(failure); } catch (_error) { /* renderer listener errors are isolated */ }
      };
      ipcRenderer.on('archive-center:entry-maintenance-failed', wrapped);
      return () => ipcRenderer.removeListener('archive-center:entry-maintenance-failed', wrapped);
    },
    setRetentionDays: (retentionDays) => ipcRenderer.invoke('archive-center:set-retention-days', retentionDays),
    setModuleRetentionDays: (payload) => ipcRenderer.invoke('archive-center:set-module-retention-days', payload),
    getStats: () => ipcRenderer.invoke('archive-center:get-stats')
  },
  templateResources: {
    list: () => ipcRenderer.invoke('template-resources:list'),
    get: (resourceId) => ipcRenderer.invoke('template-resources:get', resourceId),
    saveAs: (payload) => ipcRenderer.invoke('template-resources:save-as', payload),
    pickImportFile: (payload) => ipcRenderer.invoke('template-resources:pick-import-file', payload),
    prepareImport: (payload) => ipcRenderer.invoke('template-resources:prepare-import', payload),
    discardImport: (importToken) => ipcRenderer.invoke('template-resources:discard-import', importToken),
    commitImport: (payload) => ipcRenderer.invoke('template-resources:commit-import', payload),
    setCurrentVersion: (payload) => ipcRenderer.invoke('template-resources:set-current-version', payload),
    deleteVersion: (payload) => ipcRenderer.invoke('template-resources:delete-version', payload),
    listChanges: () => ipcRenderer.invoke('template-resources:list-changes'),
    onChanged: (listener) => {
      if (typeof listener !== 'function') return () => {};
      const wrapped = (_event, payload) => {
        try { listener(payload); } catch (_error) { /* renderer listener errors are isolated */ }
      };
      ipcRenderer.on('template-resources:changed', wrapped);
      return () => ipcRenderer.removeListener('template-resources:changed', wrapped);
    }
  },
  bankAccounts: {
    getOverview: () => ipcRenderer.invoke('bank-accounts:get-overview'),
    list: (payload) => ipcRenderer.invoke('bank-accounts:list', payload),
    pickImportFile: () => ipcRenderer.invoke('bank-accounts:pick-import-file'),
    prepareImport: (payload) => ipcRenderer.invoke('bank-accounts:prepare-import', payload),
    discardImport: (importToken) => ipcRenderer.invoke('bank-accounts:discard-import', importToken),
    commitImport: (payload) => ipcRenderer.invoke('bank-accounts:commit-import', payload),
    saveAs: () => ipcRenderer.invoke('bank-accounts:save-as'),
    onChanged: (listener) => {
      if (typeof listener !== 'function') return () => {};
      const wrapped = (_event, payload) => {
        try { listener(payload); } catch (_error) { /* renderer listener errors are isolated */ }
      };
      ipcRenderer.on('bank-accounts:changed', wrapped);
      return () => ipcRenderer.removeListener('bank-accounts:changed', wrapped);
    }
  },
  // v3.2.26 Amazon Inbounds单管理：导入原始表 → 置入汇率制单 → 导出本批结果表；数据管理三栏的查询、导出与回导关联表。
  amazonInbounds: {
    getState: () => ipcRenderer.invoke('amazonInbounds:state'),
    prepareImport: () => ipcRenderer.invoke('amazonInbounds:import:prepare'),
    discardImport: (token) => ipcRenderer.invoke('amazonInbounds:import:discard', token),
    commitImport: (payload) => ipcRenderer.invoke('amazonInbounds:import:commit', payload),
    preflightRun: (payload) => ipcRenderer.invoke('amazonInbounds:run:preflight', payload),
    run: (payload) => ipcRenderer.invoke('amazonInbounds:run', payload),
    exportResult: () => ipcRenderer.invoke('amazonInbounds:export:result'),
    listResults: (payload) => ipcRenderer.invoke('amazonInbounds:data:list-results', payload),
    listLinks: (payload) => ipcRenderer.invoke('amazonInbounds:data:list-links', payload),
    listRawFiles: (payload) => ipcRenderer.invoke('amazonInbounds:data:list-raw-files', payload),
    getRawFile: (payload) => ipcRenderer.invoke('amazonInbounds:data:get-raw-file', payload),
    saveRawFile: (payload) => ipcRenderer.invoke('amazonInbounds:data:save-raw-file', payload),
    deleteRawFile: (payload) => ipcRenderer.invoke('amazonInbounds:data:delete-raw-file', payload),
    deleteData: (payload) => ipcRenderer.invoke('amazonInbounds:data:delete', payload),
    exportData: (payload) => ipcRenderer.invoke('amazonInbounds:data:export', payload),
    prepareLinkImport: (payload) => ipcRenderer.invoke('amazonInbounds:data:link-import:prepare', payload),
    discardLinkImport: (token) => ipcRenderer.invoke('amazonInbounds:data:link-import:discard', token),
    commitLinkImport: (payload) => ipcRenderer.invoke('amazonInbounds:data:link-import:commit', payload)
  },
  // v3.2.30 业务OP校验：导入文件 → 选区间运行 → 导出差异 / 完整结果；数据管理三栏（OP、流水、结果）。
  bizOpCheck: {
    getState: () => ipcRenderer.invoke('bizOpCheck:state'),
    importFiles: () => ipcRenderer.invoke('bizOpCheck:import'),
    preflightRun: (payload) => ipcRenderer.invoke('bizOpCheck:run:preflight', payload),
    run: (payload) => ipcRenderer.invoke('bizOpCheck:run', payload),
    exportResult: (payload) => ipcRenderer.invoke('bizOpCheck:export', payload),
    listData: () => ipcRenderer.invoke('bizOpCheck:data:list'),
    deleteData: (payload) => ipcRenderer.invoke('bizOpCheck:data:delete', payload),
    cancel: () => ipcRenderer.invoke('bizOpCheck:cancel')
  },
  // v3.2.34 平盘对账（重做）· 平盘订单销账处理：导入四张表 → 渠道分工 → 账期 → 运行 → 导出待确认表 → 结果确认 → 导出销账表。
  // v3.2.36 平盘资金性质校验走同一组方法，payload 里带 feature: 'fund-nature'；不带就是销账。
  positionRecon: {
    getState: (payload) => ipcRenderer.invoke('positionRecon:state', payload),
    importFile: (payload) => ipcRenderer.invoke('positionRecon:import', payload),
    getAssignment: (payload) => ipcRenderer.invoke('positionRecon:assignment:get', payload),
    saveAssignment: (payload) => ipcRenderer.invoke('positionRecon:assignment:save', payload),
    savePeriod: (payload) => ipcRenderer.invoke('positionRecon:period:save', payload),
    getConfig: (payload) => ipcRenderer.invoke('positionRecon:config:get', payload),
    saveConfig: (payload) => ipcRenderer.invoke('positionRecon:config:save', payload),
    saveImportOptions: (payload) => ipcRenderer.invoke('positionRecon:import-options:save', payload),
    run: (payload) => ipcRenderer.invoke('positionRecon:run', payload),
    importAdjustments: (payload) => ipcRenderer.invoke('positionRecon:adjustments:import', payload),
    confirm: (payload) => ipcRenderer.invoke('positionRecon:confirm', payload),
    exportFile: (payload) => ipcRenderer.invoke('positionRecon:export', payload),
    listData: (payload) => ipcRenderer.invoke('positionRecon:data:list', payload),
    listRows: (payload) => ipcRenderer.invoke('positionRecon:data:rows', payload),
    deleteData: (payload) => ipcRenderer.invoke('positionRecon:data:delete', payload),
    listOriginals: (payload) => ipcRenderer.invoke('positionRecon:originals:list', payload),
    exportOriginal: (payload) => ipcRenderer.invoke('positionRecon:originals:export', payload),
    cancel: (payload) => ipcRenderer.invoke('positionRecon:cancel', payload)
  },
  // v3.2.33 表格文件数据处理：流程设置 → 导入文件 → 开始运行；数据管理三栏（执行记录、输入文件、输出文件）。
  tableFileProcessing: {
    getState: (payload) => ipcRenderer.invoke('tableFileProcessing:state', payload),
    getFlow: (id) => ipcRenderer.invoke('tableFileProcessing:flow:get', id),
    saveFlow: (payload) => ipcRenderer.invoke('tableFileProcessing:flow:save', payload),
    deleteFlow: (id) => ipcRenderer.invoke('tableFileProcessing:flow:delete', id),
    readSampleHeaders: () => ipcRenderer.invoke('tableFileProcessing:flow:read-sample'),
    importFiles: (payload) => ipcRenderer.invoke('tableFileProcessing:files:import', payload),
    run: (payload) => ipcRenderer.invoke('tableFileProcessing:run', payload),
    cancel: () => ipcRenderer.invoke('tableFileProcessing:cancel'),
    listRecords: (payload) => ipcRenderer.invoke('tableFileProcessing:records:list', payload),
    getRun: (id) => ipcRenderer.invoke('tableFileProcessing:records:get', id),
    deleteRuns: (payload) => ipcRenderer.invoke('tableFileProcessing:records:delete', payload),
    exportRecords: (payload) => ipcRenderer.invoke('tableFileProcessing:records:export', payload)
  },
  // v3.2.33 线下调拨单制作：模板与映射、导入账单生成调拨单、导出，以及数据管理两栏（调拨单、原始账单）。
  offlineAllocation: {
    getState: () => ipcRenderer.invoke('offlineAllocation:state'),
    listTemplates: () => ipcRenderer.invoke('offlineAllocation:template:list'),
    prepareTemplateImport: () => ipcRenderer.invoke('offlineAllocation:template:prepare-import'),
    prepareTemplateUpdate: (payload) => ipcRenderer.invoke('offlineAllocation:template:prepare-update', payload),
    discardTemplateImport: (token) => ipcRenderer.invoke('offlineAllocation:template:discard-import', token),
    commitTemplateImport: (payload) => ipcRenderer.invoke('offlineAllocation:template:commit-import', payload),
    commitTemplateUpdate: (payload) => ipcRenderer.invoke('offlineAllocation:template:commit-update', payload),
    renameTemplate: (payload) => ipcRenderer.invoke('offlineAllocation:template:rename', payload),
    deleteTemplate: (payload) => ipcRenderer.invoke('offlineAllocation:template:delete', payload),
    saveMappings: (payload) => ipcRenderer.invoke('offlineAllocation:template:save-mappings', payload),
    saveFeatureFilters: (payload) => ipcRenderer.invoke('offlineAllocation:template:save-feature-filters', payload),
    saveAccountMappings: (payload) => ipcRenderer.invoke('offlineAllocation:template:save-account-mappings', payload),
    saveAllocationStrategies: (payload) => ipcRenderer.invoke('offlineAllocation:template:save-strategies', payload),
    prepareTemplateFileImport: () => ipcRenderer.invoke('offlineAllocation:template-file:prepare-import'),
    commitTemplateFileImport: (payload) => ipcRenderer.invoke('offlineAllocation:template-file:commit-import', payload),
    exportTemplateFile: () => ipcRenderer.invoke('offlineAllocation:template-file:export'),
    prepareImport: () => ipcRenderer.invoke('offlineAllocation:import:prepare'),
    discardImport: (token) => ipcRenderer.invoke('offlineAllocation:import:discard', token),
    commitImport: (payload) => ipcRenderer.invoke('offlineAllocation:import:commit', payload),
    exportResult: () => ipcRenderer.invoke('offlineAllocation:export:result'),
    listRows: (payload) => ipcRenderer.invoke('offlineAllocation:data:list-rows', payload),
    listSourceFiles: (payload) => ipcRenderer.invoke('offlineAllocation:data:list-files', payload),
    previewSourceFile: (payload) => ipcRenderer.invoke('offlineAllocation:data:preview-file', payload),
    saveSourceFile: (payload) => ipcRenderer.invoke('offlineAllocation:data:save-file', payload),
    deleteSourceFile: (payload) => ipcRenderer.invoke('offlineAllocation:data:delete-file', payload),
    deleteData: (payload) => ipcRenderer.invoke('offlineAllocation:data:delete', payload),
    exportData: (payload) => ipcRenderer.invoke('offlineAllocation:data:export', payload)
  },
  errors: {
    exportLast: () => ipcRenderer.invoke('error:export-last')
  },
  background: {
    selectFile: () => ipcRenderer.invoke('background:select-file'),
    save: (payload) => ipcRenderer.invoke('background:save', payload),
    reset: () => ipcRenderer.invoke('background:reset')
  },
  settings: {
    initialDarkModeLightness: INITIAL_DARK_MODE_LIGHTNESS,
    setDarkModeSchedule: (config) => ipcRenderer.invoke('settings:set-dark-mode-schedule', config),
    setDarkModeLightness: (lightness) => ipcRenderer.invoke('settings:set-dark-mode-lightness', lightness),
    setDynamicBackground: (enabled) => ipcRenderer.invoke('settings:set-dynamic-background', enabled),
    onDarkModeScheduleChanged: (listener) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_event, snapshot) => listener(snapshot);
      ipcRenderer.on('settings:dark-mode-schedule-changed', handler);
      return () => ipcRenderer.removeListener('settings:dark-mode-schedule-changed', handler);
    },
    // v2.1.15 W4：弃用 General 风格，移除「切换页面风格」入口。setUiStyle 写链路已删；
    //   getUiStyle 保留兜底（main 端恒返回 'Clear'），renderer 启动 applyUiStyle 仍可用。
    getUiStyle: () => ipcRenderer.invoke('settings:get-ui-style'),
    setCurrentModule: (moduleId) => ipcRenderer.invoke('settings:set-current-module', moduleId),
    // v2.1.0-beta.3 T4：对账单ReconID修复模块「账单类别」持久化（business | gateway | null）
    setReconIdFixBillCategory: (category) => ipcRenderer.invoke('settings:set-recon-id-fix-bill-category', category),
    // v2.1.4 T3：左上角模块切换按钮的启用列表
    getEnabledModules: () => ipcRenderer.invoke('settings:get-enabled-modules'),
    setEnabledModules: (moduleList) => ipcRenderer.invoke('settings:set-enabled-modules', moduleList),
    // v3.2.14：关闭升级后的「更新说明」弹窗时确认当前版本
    acknowledgeReleaseNotes: (version) => ipcRenderer.invoke('settings:acknowledge-release-notes', version)
  },
  // v2.0.0-beta.3：银行对账单处理模块 — 场景 CRUD
  // v2.1.9 N5 Phase 5：新增 transfer / batchDelete（单条 + 批量同接口）
  scenarios: {
    list: () => ipcRenderer.invoke('scenarios:list'),
    get: (id) => ipcRenderer.invoke('scenarios:get', id),
    create: (payload) => ipcRenderer.invoke('scenarios:create', payload),
    update: (id, fields) => ipcRenderer.invoke('scenarios:update', id, fields),
    deleteOne: (id) => ipcRenderer.invoke('scenarios:delete', id),
    toggleEnabled: (id, enabled) => ipcRenderer.invoke('scenarios:toggle-enabled', id, enabled),
    // 转移：payload = { scenarioIds: number[], targetChannelId: number }
    //   单条转移 = scenarioIds 长度 1；批量转移 = 长度 N
    transfer: (payload) => ipcRenderer.invoke('scenarios:transfer', payload),
    // 批量删除：payload = { scenarioIds: number[] }
    //   DB 层 is_builtin=1 保护；事务包裹保证原子性
    batchDelete: (scenarioIds) => ipcRenderer.invoke('scenarios:batch-delete', { scenarioIds }),
    // v2.1.9 N7 Phase 7：场景模板按渠道导入/导出（独立 scenarioBundleVersion=1，与网银账单 bundleVersion=4 互认隔离）
    //   exportBundle(channelIds)：main 端拉所选渠道全部场景 → serialize → showSaveDialog → 写文件
    //   importBundle()：main 端 showOpenDialog → parse + detect → 若有缺失渠道返 needs-confirm，否则直接 apply
    //   applyImport({ bundle, confirmCreateMissingChannels })：renderer 确认创建缺失渠道后调用 apply
    exportBundle: (channelIds) => ipcRenderer.invoke('scenarios:export-bundle', { channelIds }),
    importBundle: () => ipcRenderer.invoke('scenarios:import-bundle'),
    applyImport: (preparedContextId, opts = {}) => ipcRenderer.invoke('scenarios:import-bundle-apply', {
      preparedContextId,
      confirmCreateMissingChannels: opts && opts.confirmCreateMissingChannels === true
    }),
    // v2.1.11 T3（spec §4.5 / 决策 D-T3-2-src=xlsx）：C2 FundType 字段值枚举
    //   - main 进程读 assets/FundType枚举值.xlsx（preload 无法 require 自定义模块，故走 IPC）
    //   - 返回 { status:'ok', values: string[] }；文件缺失/读取失败 → values 为空数组（renderer 降级文本输入）
    getFundTypeEnum: () => ipcRenderer.invoke('scenarios:fund-type-enum'),
    // v2.1.15 W1（spec §3 / 决策 xlsx 为准、旧硬编码作废）：C3「网关账单字段」枚举
    //   - main 进程读 assets/网关对账单.xlsx 表头行（preload 无法 require 自定义模块，故走 IPC）
    //   - 返回 { status:'ok', values: string[] }；文件缺失/读取失败 → values 为 loader fallback（旧硬编码兜底）
    //   - 取代旧 appConstants.gatewayReconFields 同步常量（已移除 inline 副本）
    getGatewayReconHeaders: () => ipcRenderer.invoke('scenarios:gateway-recon-headers'),
    // C4 单据模式主 / 从字段下拉：随设置 → 模板文件「单据对账导出不平」当前版本（appConstants 内联字段为回落值）。
    getReconIdFixFields: () => ipcRenderer.invoke('scenarios:recon-id-fix-fields'),
    // v2.1.13 D-3：自带写死场景「适用银行渠道」读写（空数组 = 适用全部渠道）
    getApplicableChannels: (id) => ipcRenderer.invoke('scenarios:get-applicable-channels', id),
    setApplicableChannels: (id, channelIds) => ipcRenderer.invoke('scenarios:set-applicable-channels', id, channelIds)
  },
  // v2.1.9 N5：银行渠道 CRUD（银行对账单处理 / 场景管理依赖；spec §4）
  //   list 返回所有渠道（含「通用」内置 id=1, displayIndex 1-based）
  //   create 失败抛错（UNIQUE / 校验失败 → renderer 接 result.status='failed'）
  //   update / delete 对「通用」（is_builtin=1）会 DB 层抛错 — UI 同步做 disabled 兜底
  channels: {
    list: () => ipcRenderer.invoke('channels:list'),
    create: (payload) => ipcRenderer.invoke('channels:create', payload),
    update: (id, fields) => ipcRenderer.invoke('channels:update', id, fields),
    deleteOne: (id) => ipcRenderer.invoke('channels:delete', id)
  },
  // v2.0.0-beta.3 PR #32a：银行对账单处理模块 — IO + 调度
  bankStatement: {
    import: () => ipcRenderer.invoke('bank-statement:import'),
    // v2.1.16 阶段一 A5：批量导入（按表头识别）— 多选 Excel → main 逐文件识别路由 → 返回 per-file 批量明细
    batchImport: () => ipcRenderer.invoke('bank-statement:batch-import'),
    importGatewayRecon: () => ipcRenderer.invoke('gateway-recon:import'),
    run: () => ipcRenderer.invoke('bank-statement:run'),
    export: () => ipcRenderer.invoke('bank-statement:export'),
    sessionStatus: () => ipcRenderer.invoke('bank-statement:session-status'),
    // v2.1.12 需求6：数据侧预检 — 当前导入银行对账单中满足启用 C3 场景「银行条件」的候选行数
    c3CandidateCount: () => ipcRenderer.invoke('bank-statement:c3-candidate-count'),
    // v3.0.0 需求3：退款候选预检 — 当前导入银行对账单中 FundType=Ach Return 的候选行数
    refundCandidateCount: () => ipcRenderer.invoke('bank-statement:refund-candidate-count'),
    // v3.0.8 需求3（运行不阻塞）：订阅 run 进度事件。
    //   返回 unsubscribe 函数；renderer 必须在 finally 调用避免 listener 内存泄漏。
    onRunProgress: (listener) => {
      const wrapped = (_event, ev) => listener(ev);
      ipcRenderer.on('bank-statement:run:progress', wrapped);
      return () => ipcRenderer.removeListener('bank-statement:run:progress', wrapped);
    },
    // v3.0.11 需求3（批1 · 导入不阻塞）：订阅导入进度事件。
    //   返回 unsubscribe 函数；renderer 必须在 finally 调用避免 listener 内存泄漏。
    onImportProgress: (listener) => {
      const wrapped = (_event, ev) => listener(ev);
      ipcRenderer.on('bank-statement:import:progress', wrapped);
      return () => ipcRenderer.removeListener('bank-statement:import:progress', wrapped);
    }
  },
  // v3.0.14：前置资金对账。银行 session 不跨重启，临时 MPT 批次保存在 side DB。
  preFundReconciliation: {
    importBank: () => ipcRenderer.invoke('pre-fund-reconciliation:import-bank'),
    importMpt: () => ipcRenderer.invoke('pre-fund-reconciliation:import-mpt'),
    exportMptErrors: (repairTokens) => ipcRenderer.invoke('pre-fund-reconciliation:mpt-errors:export', repairTokens),
    repairMptErrors: (repairTokens) => ipcRenderer.invoke('pre-fund-reconciliation:mpt-errors:repair', repairTokens),
    listTempBatches: () => ipcRenderer.invoke('pre-fund-reconciliation:temp:list'),
    deleteTempBatch: (payload) => ipcRenderer.invoke('pre-fund-reconciliation:temp:delete', payload),
    countTempByDateRange: (start, end, sourceType) => ipcRenderer.invoke('pre-fund-reconciliation:temp:count-by-date-range', { start, end, sourceType }),
    deleteTempByDateRange: (start, end, sourceType) => ipcRenderer.invoke('pre-fund-reconciliation:temp:delete-by-date-range', { start, end, sourceType }),
    clearTemp: () => ipcRenderer.invoke('pre-fund-reconciliation:temp:clear'),
    sessionStatus: () => ipcRenderer.invoke('pre-fund-reconciliation:session-status'),
    run: (payload) => ipcRenderer.invoke('pre-fund-reconciliation:run', payload),
    export: () => ipcRenderer.invoke('pre-fund-reconciliation:export'),
    onImportProgress: (listener) => {
      const wrapped = (_event, ev) => listener(ev);
      ipcRenderer.on('pre-fund-reconciliation:import-progress', wrapped);
      return () => ipcRenderer.removeListener('pre-fund-reconciliation:import-progress', wrapped);
    },
    onRunProgress: (listener) => {
      const wrapped = (_event, ev) => listener(ev);
      ipcRenderer.on('pre-fund-reconciliation:run-progress', wrapped);
      return () => ipcRenderer.removeListener('pre-fund-reconciliation:run-progress', wrapped);
    },
    onExportProgress: (listener) => {
      const wrapped = (_event, ev) => listener(ev);
      ipcRenderer.on('pre-fund-reconciliation:export-progress', wrapped);
      return () => ipcRenderer.removeListener('pre-fund-reconciliation:export-progress', wrapped);
    }
  },
  // v3.0.15：重复入金匹配。银行+单据导入和结果仅当前启动周期有效；临时 MPT 复用前置资金对账侧库。
  duplicateInboundMatch: {
    importFiles: () => ipcRenderer.invoke('duplicate-inbound-match:import-files'),
    sessionStatus: () => ipcRenderer.invoke('duplicate-inbound-match:session-status'),
    run: () => ipcRenderer.invoke('duplicate-inbound-match:run'),
    export: () => ipcRenderer.invoke('duplicate-inbound-match:export'),
    onImportProgress: (listener) => {
      const wrapped = (_event, ev) => listener(ev);
      ipcRenderer.on('duplicate-inbound-match:import-progress', wrapped);
      return () => ipcRenderer.removeListener('duplicate-inbound-match:import-progress', wrapped);
    },
    onRunProgress: (listener) => {
      const wrapped = (_event, ev) => listener(ev);
      ipcRenderer.on('duplicate-inbound-match:run-progress', wrapped);
      return () => ipcRenderer.removeListener('duplicate-inbound-match:run-progress', wrapped);
    },
    onExportProgress: (listener) => {
      const wrapped = (_event, ev) => listener(ev);
      ipcRenderer.on('duplicate-inbound-match:export-progress', wrapped);
      return () => ipcRenderer.removeListener('duplicate-inbound-match:export-progress', wrapped);
    }
  },
  // v3.0.8 需求1：工具箱🧰（合表 / 拆表）—— 脱离主对账流程的轻量 Excel 行级搬运小工具
  //   merge()       合表：main 内多选 → 表头校验 → 合并 → 另存为；返回 {status:'success',filePath} / {status:'cancelled'} / {status:'failed',message,detailLines}
  //   splitRead()   拆表第一步：main 内单选 → 读表头 + 各字段去重值；返回 {status:'success',sourceFilePath,headers,valuesByField} / {status:'cancelled'} / {status:'failed',message}
  //   splitExport(payload) 拆表第二步：{sourceFilePath,field,values[]} → 过滤 → 另存为；返回 {status:'success',filePath} / {status:'cancelled'} / {status:'failed',message}
  toolbox: {
    merge: () => ipcRenderer.invoke('toolbox:merge'),
    splitRead: (payload) => ipcRenderer.invoke('toolbox:split:read', payload),
    splitReadValues: (payload) => ipcRenderer.invoke('toolbox:split:read-values', payload),
    splitCancelRead: (payload) => ipcRenderer.invoke('toolbox:split:cancel-read', payload),
    splitExport: (payload) => ipcRenderer.invoke('toolbox:split:export', payload)
  },
  // v2.1.0-beta.1 PR-A：单据对账 ReconID 修复模块（PR-B 实装算法/IO；本 PR 占位）
  // payload 形态见 docs/iterations/v2.1.0-beta.1/spec.md §三
  reconIdFix: {
    // v2.1.0-beta.3 T9：import 加 payload 传 subMode（'business' | 'gateway'）
    import: (payload) => ipcRenderer.invoke('recon-id-fix:import', payload),
    run: (payload) => ipcRenderer.invoke('recon-id-fix:run', payload),
    export: () => ipcRenderer.invoke('recon-id-fix:export'),
    sessionStatus: () => ipcRenderer.invoke('recon-id-fix:session-status'),
    // v2.1.0-beta.3 PR #39 Codex#1（P2）：清空 main 端 session + result（切换账单类别时调用，避免旧 session 回流）
    clearSession: () => ipcRenderer.invoke('recon-id-fix:clear-session')
  },
  accountMappings: {
    // v3.2.15：scope 为 { templateId } 或 { channelId }（传数字视为模板）
    list: (scope) => ipcRenderer.invoke('account-mapping:list', scope),
    save: (scope, mappings) => ipcRenderer.invoke('account-mapping:save', scope, mappings),
    listChannelConflicts: () => ipcRenderer.invoke('channel-account-mapping:list-conflicts'),
    resolveChannelConflicts: (payload) => ipcRenderer.invoke('channel-account-mapping:resolve-conflicts', payload),
    checkMigrationPending: () => ipcRenderer.invoke('account-mapping:check-migration-pending'),
    getMigrationData: () => ipcRenderer.invoke('account-mapping:get-migration-data'),
    distributeMigration: (assignments) => ipcRenderer.invoke('account-mapping:distribute-migration', assignments)
  },
  // v3.0.12 功能2（批A）：账户映射管理（全局：中台调拨单账户号 → 清结算系统银行账号）
  fundTransferAccountMappings: {
    list: () => ipcRenderer.invoke('fund-transfer-account-mapping:list'),
    save: (mappings) => ipcRenderer.invoke('fund-transfer-account-mapping:save', mappings)
  },
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    onMaximizedState: (listener) => {
      const wrapped = (_event, value) => listener(value);
      ipcRenderer.on('window:maximized-state', wrapped);
      return () => ipcRenderer.removeListener('window:maximized-state', wrapped);
    }
  },
  // v3.2.35 个性化映射设置「存在Pending账单」【Pending账单记录】：查询、查看、导出、标记已处理
  statementPendingBills: {
    list: (payload) => ipcRenderer.invoke('template:pending-bills:list', payload),
    get: (payload) => ipcRenderer.invoke('template:pending-bills:get', payload),
    exportRecords: (payload) => ipcRenderer.invoke('template:pending-bills:export', payload),
    markHandled: (payload) => ipcRenderer.invoke('template:pending-bills:mark-handled', payload)
  },
  templates: {
    list: () => ipcRenderer.invoke('template:list'),
    // v3.2.15：以下三个旧的主/子模板入口已停用（主进程直接拒绝），只因冻结的归档登记保留，界面不再调用。
    listChildren: (parentTemplateId) => ipcRenderer.invoke('template:list-children', parentTemplateId),
    setParentStatus: (templateId, isParent) => ipcRenderer.invoke('template:set-parent-status', templateId, isParent),
    setChildParent: (templateId, parentTemplateId) => ipcRenderer.invoke('template:set-child-parent', templateId, parentTemplateId),
    // v3.2.18【导入模板】：先选文件识别为新模板，再按用户输入的银行渠道名、地区提交（payload：{ importToken, bankName, region }）
    prepareImport: () => ipcRenderer.invoke('template:prepare-import'),
    discardImport: (importToken) => ipcRenderer.invoke('template:discard-import', importToken),
    importTemplate: (payload) => ipcRenderer.invoke('template:import', payload),
    // v3.2.15【导入子模板】：复用 template:import，按渠道编号命名并归入该渠道
    importChild: (channelId) => ipcRenderer.invoke('template:import', { channelId }),
    deleteTemplate: (templateId) => ipcRenderer.invoke('template:delete', templateId),
    getMappings: (templateId) => ipcRenderer.invoke('template:get-mappings', templateId),
    saveMappings: (payload) => ipcRenderer.invoke('template:save-mappings', payload),
    rename: (payload) => ipcRenderer.invoke('template:rename', payload),
    // v3.2.18 模板管理【更新】：选文件预览字段变更 → 确认后只替换表头，映射保留
    previewHeaderUpdate: (templateId) => ipcRenderer.invoke('template:preview-header-update', templateId),
    updateHeaders: (payload) => ipcRenderer.invoke('template:update-headers', payload),
    saveFilenameFixedField: (payload) => ipcRenderer.invoke('template:save-filename-fixed-field', payload),
    // v3.2.28：selection = { templateIds, channelIds }，导出所选渠道与模板；不传时导出全部
    exportBundle: (selection) => ipcRenderer.invoke('template:export-bundle', selection),
    importBundle: () => ipcRenderer.invoke('template:import-bundle'),
    getAmountSplitRules: (templateId) => ipcRenderer.invoke('template:get-amount-split-rules', templateId),
    saveAmountSplitRules: (payload) => ipcRenderer.invoke('template:save-amount-split-rules', payload),
    // v3.2.21：options.openRestoreSession 开启行管理的撤销会话并签发恢复令牌；options.activateRestoreSession / endRestoreSession（恢复令牌）在窗口挂载时激活、释放时结束该令牌所属的会话，不读取配置
    getBillSplitConfig: (templateId, options) => ipcRenderer.invoke('template:get-bill-split-config', templateId, options),
    saveBillSplitMappings: (payload) => ipcRenderer.invoke('template:save-bill-split-mappings', payload),
    // v3.2.18 映射关系管理【特征值管理】：保存 / 删除特征值（整表替换，立即落库）
    saveFeatureFilters: (payload) => ipcRenderer.invoke('template:save-feature-filters', payload),
    saveBillSplitRowCount: (payload) => ipcRenderer.invoke('template:save-bill-split-row-count', payload),
    saveBillSplitRow: (payload) => ipcRenderer.invoke('template:save-bill-split-row', payload),
    previewDeleteBillSplitRow: (payload) => ipcRenderer.invoke('template:preview-delete-bill-split-row', payload),
    deleteBillSplitRow: (payload) => ipcRenderer.invoke('template:delete-bill-split-row', payload),
    saveBillSplitMergeGroup: (payload) => ipcRenderer.invoke('template:save-bill-split-merge-group', payload),
    clearBillSplitMergeGroups: (payload) => ipcRenderer.invoke('template:clear-bill-split-merge-groups', payload),
    saveBillSplitAmountRules: (payload) => ipcRenderer.invoke('template:save-bill-split-amount-rules', payload),
    saveBillSplitMeta: (payload) => ipcRenderer.invoke('template:save-bill-split-meta', payload)
  },
  // v3.2.15：网银账单渠道（模板分组，与对账模块的 channels 无关）
  statementChannels: {
    list: () => ipcRenderer.invoke('channel:list'),
    // v3.2.31：账户管理的账户表里可选的银行渠道名与地区
    listAccountBanks: () => ipcRenderer.invoke('channel:list-account-banks'),
    rename: (payload) => ipcRenderer.invoke('channel:rename', payload),
    delete: (channelId) => ipcRenderer.invoke('channel:delete', channelId)
  },
  bigAccount: {
    importBankInfo: (templateId) => ipcRenderer.invoke('big-account:import-bank-info', templateId),
    saveOwnAccounts: (payload) => ipcRenderer.invoke('big-account:save-own-accounts', payload),
    // v1.5.3 R2：拉含自有账号的完整大账号列表（维护大账号对话框 / G1 月度余额弹窗）
    getWithOwn: (templateId) => ipcRenderer.invoke('big-account:get-with-own', templateId)
  },
  balanceAdjustment: {
    list: (templateName) => ipcRenderer.invoke('balance-adjustment:list', templateName),
    save: (payload) => ipcRenderer.invoke('balance-adjustment:save', payload)
  },
  // v3.2.16 模板管理【余额管理】：owner 为 { kind: 'channel' | 'template', id }
  balanceSeeds: {
    list: (owner) => ipcRenderer.invoke('balance-seed:list', owner),
    update: (payload) => ipcRenderer.invoke('balance-seed:update', payload),
    delete: (payload) => ipcRenderer.invoke('balance-seed:delete', payload),
    importPreview: (owner) => ipcRenderer.invoke('balance-seed:import-preview', owner),
    importApply: (payload) => ipcRenderer.invoke('balance-seed:import-apply', payload)
  },
  files: {
    importFile: (templateId) => ipcRenderer.invoke('file:import', templateId),
    cancelBigAccountSelection: (contextId) => ipcRenderer.invoke('file:cancel-big-account-selection', contextId),
    completeBigAccountSelection: (payload) => ipcRenderer.invoke('file:complete-big-account-selection', payload),
    extractBigAccountOrder: (payload) => ipcRenderer.invoke('file:extract-big-account-order', payload),
    saveBalanceSeed: (payload) => ipcRenderer.invoke('file:save-balance-seed', payload),
    importBalanceSeedFile: () => ipcRenderer.invoke('file:import-balance-seed-file'),
    exportDetail: (scope) => ipcRenderer.invoke('file:export-detail', scope),
    exportBalance: (scope) => ipcRenderer.invoke('file:export-balance', scope)
  },
  // v1.5.3 R1 (T1.4)：月度余额账单导出（导出月度余额账单模式）
  monthlyBalance: {
    assemble: (payload) => ipcRenderer.invoke('monthly-balance:assemble', payload),
    export: () => ipcRenderer.invoke('monthly-balance:export')
  },
  // v3.2.24「余额校验」模式：导入余额账单 → 与余额管理比对并补缺失 → 导出结果
  balanceCheck: {
    importFile: () => ipcRenderer.invoke('balance-check:import'),
    run: () => ipcRenderer.invoke('balance-check:run'),
    exportResult: () => ipcRenderer.invoke('balance-check:export')
  },
  // v3.2.25「设置 → AI设置 → 自动化」：Billflow 对接的启用开关、活动日志与银行对照表
  automation: {
    getSettings: () => ipcRenderer.invoke('automation:get-settings'),
    setEnabled: (enabled) => ipcRenderer.invoke('automation:set-enabled', enabled),
    setSplitByChannel: (splitByChannel) => ipcRenderer.invoke('automation:set-split-by-channel', splitByChannel),
    openLog: () => ipcRenderer.invoke('automation:open-log'),
    listBindings: () => ipcRenderer.invoke('automation:list-bindings'),
    saveBindings: (payload) => ipcRenderer.invoke('automation:save-bindings', payload)
  },
  // v3.2.26「设置 → 通用设置」：开机自启动、开启应用后台（托盘）
  generalSettings: {
    get: () => ipcRenderer.invoke('general-settings:get'),
    setBackgroundEnabled: (enabled) => ipcRenderer.invoke('general-settings:set-background-enabled', enabled),
    setLaunchAtLogin: (enabled) => ipcRenderer.invoke('general-settings:set-launch-at-login', enabled)
  },
  // v3.2.26「设置 → AI设置 → AI助手」：启用开关、浮窗尺寸与缩回时间、接入方式、默认模型、指定会话
  aiAssistant: {
    getSettings: () => ipcRenderer.invoke('ai-assistant:get-settings'),
    setEnabled: (enabled) => ipcRenderer.invoke('ai-assistant:set-enabled', enabled),
    saveSettings: (payload) => ipcRenderer.invoke('ai-assistant:save-settings', payload),
    setGatewayKey: (payload) => ipcRenderer.invoke('ai-assistant:set-gateway-key', payload),
    newSession: () => ipcRenderer.invoke('ai-assistant:new-session'),
    listModels: () => ipcRenderer.invoke('ai-assistant:list-models')
  },
  newAccount: {
    generate: (payload) => ipcRenderer.invoke('new-account:generate', payload),
    exportFile: () => ipcRenderer.invoke('new-account:export')
  },
  // v2.1.12 需求1：VCC业务OP计算（仅流水文件 → 按月聚合发生额出/入 → 算期末OP；资金红线 🔴）
  // 流程：pickFiles → scan(F1: 月份+条数) → computeAmounts(F2: 发生额) → save(F2: 期初OP→期末OP 落库)
  //       → listBalanceMonths / getBalance(F3: 显示余额)
  vccOpCalc: {
    pickFiles: () => ipcRenderer.invoke('vccOpCalc:import:pick-files'),
    scan: (payload) => ipcRenderer.invoke('vccOpCalc:import:scan', payload),
    computeAmounts: () => ipcRenderer.invoke('vccOpCalc:run:compute-amounts'),
    save: (payload) => ipcRenderer.invoke('vccOpCalc:run:save', payload),
    listBalanceMonths: () => ipcRenderer.invoke('vccOpCalc:balance:list-months'),
    getBalance: (payload) => ipcRenderer.invoke('vccOpCalc:balance:get', payload),
    // v2.1.12 流式改造（spec §9）：大文件读取进度订阅；返回 unsubscribe（renderer 用完 finally 退订防 listener 泄漏）
    onScanProgress: (cb) => {
      const listener = (_e, data) => { if (typeof cb === 'function') cb(data); };
      ipcRenderer.on('vccOpCalc:scan:progress', listener);
      return () => ipcRenderer.removeListener('vccOpCalc:scan:progress', listener);
    }
  },
  // v3.1.6：VCC财务OP校验（明细幂等审计、逐币种计算、系统OP比较与归档）。
  vccFinancialOp: {
    pickFiles: (payload) => ipcRenderer.invoke('vccFinancialOp:import:pick-files', payload),
    importFiles: (payload) => ipcRenderer.invoke('vccFinancialOp:import:apply', payload),
    cancelTask: () => ipcRenderer.invoke('vccFinancialOp:task:cancel'),
    preflightRun: (payload) => ipcRenderer.invoke('vccFinancialOp:run:preflight', payload),
    calculate: (payload) => ipcRenderer.invoke('vccFinancialOp:run:calculate', payload),
    initializeOpening: (payload) => ipcRenderer.invoke('vccFinancialOp:opening:initialize', payload),
    archive: (payload) => ipcRenderer.invoke('vccFinancialOp:run:archive', payload),
    listAdjustmentOptions: (payload) => ipcRenderer.invoke('vccFinancialOp:run:adjustment-options', payload),
    addRunAdjustment: (payload) => ipcRenderer.invoke('vccFinancialOp:run:adjustment-add', payload),
    listArchivedResultMonths: () => ipcRenderer.invoke('vccFinancialOp:run:archived-months'),
    previewUnarchive: (payload) => ipcRenderer.invoke('vccFinancialOp:run:unarchive-preview', payload),
    unarchiveMonth: (payload) => ipcRenderer.invoke('vccFinancialOp:run:unarchive', payload),
    getRun: (payload) => ipcRenderer.invoke('vccFinancialOp:run:get', payload),
    latestArchivedRun: () => ipcRenderer.invoke('vccFinancialOp:run:latest-archived'),
    exportResult: (payload) => ipcRenderer.invoke('vccFinancialOp:export:result', payload),
    exportReviewTable: (payload) => ipcRenderer.invoke('vccFinancialOp:export:review', payload),
    listImportMonths: () => ipcRenderer.invoke('vccFinancialOp:imports:list-months'),
    listImportRecords: (payload) => ipcRenderer.invoke('vccFinancialOp:imports:list-records', payload),
    dataManagerOverview: (payload) => ipcRenderer.invoke('vccFinancialOp:data-manager:overview', payload),
    listDeleteTargets: (payload) => ipcRenderer.invoke('vccFinancialOp:data-manager:delete-targets', payload),
    previewDataTargetDeletion: (payload) => ipcRenderer.invoke('vccFinancialOp:data-manager:delete-preview', payload),
    deleteDataTarget: (payload) => ipcRenderer.invoke('vccFinancialOp:data-manager:delete', payload),
    // 旧 renderer/API 名称保留；统一通道仍接受 sourceType。
    previewDatasetDeletion: (payload) => ipcRenderer.invoke('vccFinancialOp:data-manager:delete-preview', payload),
    deleteDataset: (payload) => ipcRenderer.invoke('vccFinancialOp:data-manager:delete', payload),
    previewDatasetExport: (payload) => ipcRenderer.invoke('vccFinancialOp:data-manager:export-preview', payload),
    exportDataset: (payload) => ipcRenderer.invoke('vccFinancialOp:data-manager:export', payload),
    exportImportAudit: (payload) => ipcRenderer.invoke('vccFinancialOp:export:import-audit', payload),
    onImportProgress: (callback) => {
      const listener = (_event, data) => { if (typeof callback === 'function') callback(data); };
      ipcRenderer.on('vccFinancialOp:import:progress', listener);
      return () => ipcRenderer.removeListener('vccFinancialOp:import:progress', listener);
    },
    onOperationProgress: (callback) => {
      const listener = (_event, data) => { if (typeof callback === 'function') callback(data); };
      ipcRenderer.on('vccFinancialOp:operation:progress', listener);
      return () => ipcRenderer.removeListener('vccFinancialOp:operation:progress', listener);
    }
  },
  // v2.1.16 阶段一 A4：链接表管理（资金对账数据处理模块「链接表管理」弹窗）
  //   list     ：读 4 个 tableKey 元数据（渲染弹窗 4 行的日期范围 / 更新日期）
  //   import   ：多选 Excel → main 识别 + 落库 → 返回 per-file 批量明细（成功/失败 + 原因）
  //   rowCount ：v3.0.0 需求2b — 单个链接表行数（轻量查 meta，不读全表）；C3 提醒就绪判据
  linkedTable: {
    list: () => ipcRenderer.invoke('linked-table:list'),
    import: () => ipcRenderer.invoke('linked-table:import'),
    rowCount: (tableKey) => ipcRenderer.invoke('linked-table:row-count', tableKey),
    // v3.0.1 需求1（D4）：链接表按数据日期范围统计 / 删除（前端删除弹框预览 + 直接删）。
    //   v3.0.5 OPEN-4（T6b-2）：加第 3 参 tableKey（三表化）；前端未传 → undefined → handler 缺省 gateway-bill（向后兼容 parity）。
    countByDateRange: (start, end, tableKey) => ipcRenderer.invoke('linked-table:count-by-date-range', { start, end, tableKey }),
    deleteByDateRange: (start, end, tableKey) => ipcRenderer.invoke('linked-table:delete-by-date-range', { start, end, tableKey }),
    // v3.2.18：设置 → 数据管理 → 链接表保留期限（payload：{ tableKey, retentionDays: 15|30|60|90|180|365|null }）。
    getRetentionSettings: () => ipcRenderer.invoke('linked-table:get-retention-settings'),
    setRetentionDays: (payload) => ipcRenderer.invoke('linked-table:set-retention-days', payload)
  }
});
