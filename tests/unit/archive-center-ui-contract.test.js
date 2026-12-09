'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createArchiveAwareOperationHarness, deferred } = require('../helpers/archive-aware-operation-harness');

const ROOT = path.join(__dirname, '..', '..');

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

test.describe('v3.1.13 设置与存档中心静态契约', () => {
  const renderer = read('src/renderer.js') + '\n' + read('src/renderer/dialogs/app-settings.js');
  const preload = read('src/preload.js');
  const styles = read('src/styles-gemini-extra.css');
  const main = read('src/main.js');
  const archiveController = read('src/main-process/archive-center/controller.js');
  const taskLifecycle = read('src/main-process/archive-center/task-lifecycle.js');

  test('主进程源码不含真实 NUL 字节，保持 Git 文本差异可审查', () => {
    const mainBuffer = fs.readFileSync(path.join(ROOT, 'src', 'main.js'));
    assert.equal(mainBuffer.includes(0), false);
  });

  test('正常退出等待后台存档排空，不在固定超时后丢弃尚未登记的批次', () => {
    const start = main.indexOf('async function prepareApplicationForQuit');
    const end = main.indexOf("app.on('before-quit'", start);
    const quitFlow = main.slice(start, end);
    assert.match(quitFlow, /await archiveOperationTail/);
    assert.doesNotMatch(quitFlow, /Promise\.race\(\[\s*archiveOperationTail/);
  });

  test('业务 IPC 返回成功前等待本次存档登记与处理，不只写入内存尾队列', async () => {
    const start = main.indexOf('async function runArchiveAwareOperation');
    const end = main.indexOf('function runRegisteredBusinessOperation', start);
    const operationFlow = main.slice(start, end);
    assert.match(operationFlow, /trackArchiveOperationPromise\(resourceScope\.run\(async/);
    assert.match(operationFlow, /return adapterInvocation\.execute\(/);
    // v3.2.26 平盘后端清空：原先由平盘适配器在 execute 内等待 artifact barrier；现存适配器都不自行 settle，
    //   “业务结果返回前完成存档结算”由通用 TaskLifecycle 保证，这里改为对现存文件断言同一不变量。
    for (const [entry, nextEntry] of [
      ['async runFileTask(payload = {})', 'async run(payload = {})'],
      ['async runDeferredFileTask(payload = {})', null]
    ]) {
      const flowStart = taskLifecycle.indexOf(entry);
      assert.ok(flowStart >= 0, `TaskLifecycle 应包含 ${entry}`);
      const flow = taskLifecycle.slice(flowStart, nextEntry ? taskLifecycle.indexOf(nextEntry, flowStart) : undefined);
      const executeIndex = flow.indexOf('() => payload.execute(context, {');
      const settleIndex = flow.indexOf('settled = await settleArtifacts({');
      assert.ok(executeIndex >= 0, `${entry} 必须在生命周期内执行业务闭包`);
      assert.ok(settleIndex > executeIndex, `${entry} 的 artifact 结算必须位于业务执行之后并被等待`);
      assert.match(flow, /settlementPromise = this\.archiveService\.settleManifestArtifacts\(/);
    }
    // 公共入口：生命周期（含其结算）完成前不返回业务结果，退出尾队列也不结算。
    for (const legacy of [false, true]) {
      const entered = deferred();
      const released = deferred();
      const harness = createArchiveAwareOperationHarness({
        channel: 'pre-fund-reconciliation:export',
        async runLifecycle(input, { ownerContext, controls }) {
          await input.beforeStart(ownerContext, controls.fileEvidence);
          const businessResult = await input.execute(ownerContext, controls);
          entered.resolve();
          await released.promise;
          return businessResult;
        }
      });
      const result = { status: 'ok' };
      let returned = false;
      let tailSettled = false;
      const operation = harness.run({
        prepare: () => ({ proceed: true, ...(legacy ? { legacyExistingBatchRecovery: true } : {}) }),
        execute: () => result
      }).then((value) => { returned = true; return value; });
      try {
        await entered.promise;
        const tail = harness.getTail().then(() => { tailSettled = true; });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(harness.lifecycleOptions[0].method, legacy ? 'run' : 'runFileTask');
        assert.equal(harness.counts.business, 1);
        assert.equal(returned, false, '生命周期结算完成前不能返回业务结果');
        assert.equal(tailSettled, false, '生命周期结算完成前退出尾队列不能结算');
        released.resolve();
        assert.equal(await operation, result);
        await tail;
        assert.equal(tailSettled, true);
      } finally { released.resolve(); }
    }
  });

  // v3.2.26 平盘后端清空：原“平盘失败源由存档状态驱动释放”及平盘 pending 异常恢复的源码断言
  //   随 task-owner / operation-lifecycle 删除；Main 不再向存档服务注入受管源清理与暂存保护回调。
  test('存档写操作纳入业务退出闸门，Main 不再注入平盘受管源清理回调', () => {
    assert.match(
      main,
      /function archiveCenterMutationIpcHandle[\s\S]*?runRegisteredBusinessOperation\(meta, handler\)/
    );
    for (const channel of [
      'archive-center:save-as',
      'archive-center:set-locked',
      'archive-center:delete-batch',
      'archive-center:select-retry-sources',
      'archive-center:retry-batch',
      'archive-center:select-storage-location',
      'archive-center:change-storage-location',
      'archive-center:set-retention-days',
      'archive-center:set-module-retention-days'
    ]) {
      assert.ok(
        main.includes(`archiveCenterMutationIpcHandle('${channel}'`),
        `${channel} 应接入退出闸门`
      );
    }
    assert.doesNotMatch(main, /\b(?:onSourceReleased|protectedStagingPaths)\s*:/);
    assert.doesNotMatch(
      main,
      /positionTaskOwner|getPositionReconciliationService|registerPositionReconciliationHandlers|recoverPositionPendingBeforeInterruptedSweep/
    );
  });

  test('设置弹窗为双栏导航且默认停留在版本管理，内部自动更新名称保留', () => {
    assert.match(renderer, /function createAppUpdateSettingsDialog\(options = \{\}\)/);
    assert.match(renderer, /const archiveCenterApi = options\.archiveCenterApi \|\| null/);
    assert.match(renderer, /dialog\.className = 'modal-card app-update-settings-card'/);
    assert.match(
      renderer,
      /class="app-settings-nav-item is-active"[^>]*data-tab="update"[\s\S]*?<span>版本管理<\/span>/
    );
    assert.match(
      renderer,
      /class="app-settings-nav-item"[^>]*data-tab="archive"[\s\S]*?<span>存档中心<\/span>/
    );
    assert.match(renderer, /data-pane="update"/);
    assert.match(renderer, /data-pane="archive"[^>]*hidden/);
    assert.match(renderer, /id="appUpdatePaneHeading"[^>]*>版本管理<\/h3>/);
    assert.match(renderer, /data-role="auto-update-toggle" aria-label="自动更新"/);
    assert.match(renderer, /archiveState\.activeTab = \['general', 'archive', 'data', 'templates', 'accounts', 'balances', 'ai', 'appearance'\]\.includes\(tab\) \? tab : 'update'/);
    assert.match(
      renderer,
      /data-tab="archive"[\s\S]*?<span>存档中心<\/span>[\s\S]*?data-tab="data"[\s\S]*?<span>数据管理<\/span>[\s\S]*?data-tab="templates"[\s\S]*?<span>模板文件<\/span>[\s\S]*?data-tab="accounts"[\s\S]*?<span>账户管理<\/span>[\s\S]*?data-tab="balances"[\s\S]*?<span>余额管理<\/span>[\s\S]*?data-tab="appearance"/
    );
    assert.match(renderer, /data-pane="data"[^>]*hidden/);
    assert.match(renderer, /data-pane="appearance"[^>]*hidden/);
    assert.match(renderer, /activeTab: 'update'/);

    const modulesStart = renderer.indexOf('const MODULES = Object.freeze({');
    const modulesEnd = renderer.indexOf('const RENDERER_STARTUP_MARKS', modulesStart);
    const modulesSource = renderer.slice(modulesStart, modulesEnd);
    // v3.2.20：四个对账模块下线，主模块清单 13 → 9；v3.2.26：新增 Amazon Inbounds单管理，9 → 10。
    assert.equal((modulesSource.match(/\n\s+id:\s*'[^']+'/g) || []).length, 10);
    assert.doesNotMatch(modulesSource, /id:\s*'archive-center'/);
    const archiveModulesStart = renderer.indexOf('const archiveModules = new Map(');
    const archiveModulesEnd = renderer.indexOf('const archiveState = {', archiveModulesStart);
    const archiveModulesSource = renderer.slice(archiveModulesStart, archiveModulesEnd);
    // v3.2.26：筛选项来自排除后端已清空模块后的主模块清单。
    assert.match(archiveModulesSource, /listArchiveVisibleModules\(\)/);
    assert.match(renderer, /function listArchiveVisibleModules\(\) \{\s*return Object\.values\(MODULES\)\.filter\(/);
    assert.match(archiveModulesSource, /\['toolbox', '工具箱'\]/);
    assert.doesNotMatch(archiveModulesSource, /module\.id !== MODULES\.vccFinancialOp\.id/);
    const mainModulesSource = renderer.slice(
      renderer.indexOf('const MODULES = Object.freeze({'),
      renderer.indexOf('\n});', renderer.indexOf('const MODULES = Object.freeze({')) + 4
    );
    assert.doesNotMatch(mainModulesSource, /toolbox/);
  });

  test('自动更新既有选择器与行为契约继续存在', () => {
    for (const selector of [
      'current-version',
      'distribution',
      'auto-update-toggle',
      'auto-update-toggle-text',
      'update-state',
      'last-checked',
      'target-row',
      'target-version',
      'download-progress',
      'update-note',
      'close-update-dialog'
    ]) {
      assert.ok(renderer.includes(`data-role="${selector}"`), `${selector} 应保留`);
    }
    assert.match(renderer, /api\.appUpdate\.setEnabled\(toggle\.checked\)/);
    assert.match(renderer, /api\.appUpdate\.checkNow\(\)/);
    assert.match(renderer, /restartAndInstallAppUpdate\(\{ inline: true \}\)/);
  });

  test('preload 仅暴露保留中的 archiveCenter API 与约定 IPC 通道', () => {
    const contracts = [
      ['listBatches', 'archive-center:list-batches'],
      ['getBatch', 'archive-center:get-batch'],
      ['openFile', 'archive-center:open-file'],
      ['saveAs', 'archive-center:save-as'],
      ['setLocked', 'archive-center:set-locked'],
      ['prepareDeleteBatch', 'archive-center:prepare-delete-batch'],
      ['deleteBatch', 'archive-center:delete-batch'],
      ['listDeleteCleanupJobs', 'archive-center:list-delete-cleanup-jobs'],
      ['retryDeleteCleanupJob', 'archive-center:retry-delete-cleanup-job'],
      ['selectRetrySources', 'archive-center:select-retry-sources'],
      ['retryBatch', 'archive-center:retry-batch'],
      ['getSettings', 'archive-center:get-settings'],
      ['selectStorageLocation', 'archive-center:select-storage-location'],
      ['discardStorageSelection', 'archive-center:discard-storage-selection'],
      ['changeStorageLocation', 'archive-center:change-storage-location'],
      ['setRetentionDays', 'archive-center:set-retention-days'],
      ['setModuleRetentionDays', 'archive-center:set-module-retention-days'],
      ['getStats', 'archive-center:get-stats']
    ];

    assert.match(preload, /archiveCenter:\s*\{/);
    for (const [method, channel] of contracts) {
      assert.match(
        preload,
        new RegExp(`${method}:\\s*\\([^)]*\\)\\s*=>\\s*ipcRenderer\\.invoke\\('${channel}'`),
        `${method} 应调用 ${channel}`
      );
    }
    assert.match(preload, /setLocked:\s*\(batchId, locked\)/);
    // v3.2.27：选目录与迁移分两步，迁移带上【变更】选中的目标路径。
    assert.match(preload, /changeStorageLocation:\s*\(selectionToken\)\s*=>\s*ipcRenderer\.invoke\('archive-center:change-storage-location', selectionToken\)/);
    assert.match(
      preload,
      /onStorageMigrationProgress:\s*\(listener\)[\s\S]*?ipcRenderer\.on\('archive-center:storage-migration-progress', wrapped\)[\s\S]*?removeListener\('archive-center:storage-migration-progress', wrapped\)/
    );
    assert.match(preload, /startEntryMaintenance:\s*\(visitId\)[\s\S]*?archive-center:start-entry-maintenance/);
    for (const event of ['Progress', 'Completed', 'Failed']) {
      const suffix = event.toLowerCase();
      assert.match(
        preload,
        new RegExp(`onEntryMaintenance${event}:\\s*\\(listener\\)[\\s\\S]*?entry-maintenance-${suffix === 'progress' ? 'progress' : suffix === 'completed' ? 'completed' : 'failed'}[\\s\\S]*?removeListener`)
      );
    }
    assert.match(main, /archive-center:start-entry-maintenance'[\s\S]*?startEntryMaintenance', visitId/);
    assert.doesNotMatch(preload, /listTemplatePolicies|setTemplateExcluded/);
    assert.doesNotMatch(main, /archive-center:(?:list-template-policies|set-template-excluded)/);
  });

  test('筛选仅包含日期、模块、批次号，不提供文件名搜索', () => {
    const filtersStart = renderer.indexOf('class="archive-center-filters"');
    const filtersEnd = renderer.indexOf('class="archive-center-workspace"', filtersStart);
    assert.ok(filtersStart >= 0 && filtersEnd > filtersStart, '应找到存档筛选区');
    const filters = renderer.slice(filtersStart, filtersEnd);

    assert.match(filters, /data-filter="date" value=""/);
    assert.match(filters, /data-filter="module"/);
    assert.match(filters, /data-filter="batch-id"/);
    assert.doesNotMatch(filters, /data-filter="(?:file-name|filename)"/i);
    assert.doesNotMatch(filters, /搜索文件名|按文件名搜索/);
    assert.match(renderer, /localDate: dateFilter\.value/);
    assert.doesNotMatch(renderer, /archiveCenterDateInputValue/);
    assert.match(renderer, /batchNumber/);
    assert.match(renderer, /listBatches\(filters\)/);
    assert.match(renderer, /archiveCenterBatchNumber\(batch\)[\s\S]*?includes\(requestedBatchNumber\)/);
  });

  test('存档的模块筛选与期限模块清单排除后端已清空的模块，清单与后端一致', () => {
    const { BACKEND_RESET_MODULE_IDS } = require('../../src/backend/database/retired-modules');
    const { listVisibleArchiveScopes } = require('../../src/main-process/archive-center/module-scope-registry');
    const declared = renderer.match(/const ARCHIVE_HIDDEN_MODULE_IDS = Object\.freeze\(\[([^\]]*)\]\);/);
    assert.ok(declared, '渲染端应声明存档隐藏模块清单');
    const rendererIds = declared[1].split(',').map((item) => item.trim().replace(/^'|'$/g, '')).filter(Boolean);
    assert.deepEqual(rendererIds, [...BACKEND_RESET_MODULE_IDS]);
    // 主进程的可见存档范围同样不含这些模块，两端口径一致。
    const visibleScopeIds = listVisibleArchiveScopes().map((scope) => scope.id);
    for (const moduleId of rendererIds) assert.equal(visibleScopeIds.includes(moduleId), false, moduleId);
    // 筛选项与预览用的期限模块清单都经由排除后的清单构造，不再直接遍历主菜单模块。
    //   存档的模块筛选另外排除不接存档中心的 Amazon Inbounds单管理，所以按展开调用点计数。
    const settingsDialog = read('src/renderer/dialogs/app-settings.js');
    assert.equal((settingsDialog.match(/\.\.\.listArchiveVisibleModules\(\)/g) || []).length, 2);
    assert.equal((settingsDialog.match(/Object\.values\(MODULES\)\.map/g) || []).length, 0);
  });

  // v3.2.27：⚙ 与「存档设置」子页移除，【变更地址】紧挨“文件总大小”左侧。
  test('存档中心标题栏无 ⚙，【变更地址】位于“文件总大小”左侧并整体靠右', () => {
    const headerStart = renderer.indexOf('class="archive-center-header"');
    const headerEnd = renderer.indexOf('class="archive-center-filters"', headerStart);
    assert.ok(headerStart >= 0 && headerEnd > headerStart, '应找到存档中心标题栏');
    const header = renderer.slice(headerStart, headerEnd);
    const summaryStart = header.indexOf('archive-center-storage-summary');
    assert.match(header.slice(0, summaryStart), /archive-center-header-copy[\s\S]*?<h3[^>]*>存档中心<\/h3>\s*<\/div>/);
    assert.match(
      header.slice(summaryStart),
      /^archive-center-storage-summary"[^>]*>\s*<button class="secondary-btn small" type="button" data-action="open-archive-storage-dialog">变更地址<\/button>\s*<span>文件总大小<\/span>\s*<strong data-role="archive-file-total-size">/
    );
    assert.doesNotMatch(renderer, /open-archive-settings|back-to-archive|change-archive-storage|archive-center-settings-view|data-archive-view|>⚙<\/button>/);
    assert.doesNotMatch(styles, /archive-center-settings-view|archive-center-subview-header|archive-center-storage-location-heading/);
    assert.match(renderer, /action === 'open-archive-storage-dialog'\) \{\s*openArchiveStorageDialog\(\);/);
    assert.match(styles, /\.archive-center-storage-summary\s*\{[\s\S]*?margin-left:\s*auto/);
  });

  test('【变更地址】弹窗：两行只读地址栏，【变更】只选目录，【保存】才迁移，【取消】不写', () => {
    const start = renderer.indexOf('function openArchiveStorageDialog()');
    const end = renderer.indexOf('async function loadArchiveStats()', start);
    assert.ok(start >= 0 && end > start, '应找到【变更地址】弹窗');
    const source = renderer.slice(start, end);
    assert.match(
      source,
      /现存地址<\/span>\s*<div[^>]*data-role="archive-storage-current"[^>]*aria-readonly="true"[^>]*><\/div>[\s\S]*?>变更地址<\/span>\s*<div[^>]*data-role="archive-storage-target"[^>]*aria-readonly="true"[^>]*><\/div>\s*<button[^>]*data-action="select-archive-storage"[^>]*>变更<\/button>/
    );
    // 地址栏不用单行 input（会去掉目录名里的换行），用 textContent 原样显示。
    assert.doesNotMatch(source, /<input[^>]*data-role="archive-storage-/);
    assert.match(source, /field\.textContent = value;\s*field\.title = value;/);
    assert.match(
      source,
      /<div class="dialog-actions right">\s*<button class="secondary-btn small" type="button" data-action="cancel">取消<\/button>\s*<button class="primary-btn small" type="button" data-action="save" disabled>保存<\/button>\s*<\/div>/
    );
    assert.match(source, /getArchiveCenterApi\(\)\.getSettings\(\)/);
    assert.match(source, /getArchiveCenterApi\(\)\.selectStorageLocation\(\)/);
    // 【保存】只提交 Main 发的选择凭证，不从地址栏读回路径。
    assert.match(source, /getArchiveCenterApi\(\)\.changeStorageLocation\(selectionToken\)/);
    assert.doesNotMatch(source, /targetInput\.value\s*;/);
    assert.match(source, /canClose: \(\) => !storageDialogCloseBlocked\(view\)/);
    // 关闭弹窗即撤销 Main 中尚未提交的选择凭证。
    assert.match(source, /onDispose: \(\) => \{[\s\S]*?discardSelection\(\);/);
    assert.match(source, /api\.discardStorageSelection\(selection\.selectionToken\)/);
    assert.match(source, /modalBridge\.pushModal\(settingsHandle, storageOverlay\)/);
    // 【取消】/× 只关闭弹窗；只有 saveTarget 调用迁移。
    assert.match(source, /action === 'cancel' \|\| action === 'close'\) closeView\(\)/);
    assert.equal((source.match(/changeStorageLocation\(/g) || []).length, 1);
    // 【保存】可用条件与迁移中不可关闭由 renderer-lifecycle 的 app-settings 用例按交互验证。
    assert.match(renderer, /canCloseSettingsDialog[\s\S]*?!storageDialogCloseBlocked\(\)/);
    assert.match(styles, /\.archive-storage-dialog-row\s*\{[\s\S]*?grid-template-columns:\s*64px minmax\(0, 1fr\) auto/);
    assert.match(styles, /\.archive-storage-dialog-path\.mapping-text-input\s*\{[\s\S]*?white-space:\s*pre-wrap;[\s\S]*?user-select:\s*text/);
    assert.match(
      main,
      /archive-center:select-storage-location',\s*'选择存档位置',\s*\(event\) => callArchiveCenter\('selectStorageLocation', \{ senderId: event\.sender\.id \}\)/
    );
    assert.match(
      main,
      /archive-center:change-storage-location',[\s\S]*?\(event, selectionToken\)[\s\S]*?typeof selectionToken !== 'string'[\s\S]*?callArchiveCenter\('changeStorageLocation', selectionToken, \{ senderId: event\.sender\.id \}\)/
    );
  });

  test('批次、文件、失败重试和全局确认均接入 archiveCenter', () => {
    for (const action of [
      'open-archive-file',
      'save-as-archive-file',
      'toggle-archive-lock',
      'delete-archive-batch',
      'retry-archive-batch',
      'open-archive-storage-dialog',
      'select-archive-storage',
      'confirm-settings'
    ]) {
      assert.ok(renderer.includes(`data-action="${action}"`), `${action} 应存在`);
    }

    assert.match(renderer, /api\.openFile\(fileRefId\)/);
    assert.match(renderer, /api\.saveAs\(fileRefId\)/);
    assert.match(renderer, /getArchiveCenterApi\(\)\.setLocked\(batchId, nextLocked\)/);
    assert.match(renderer, /getArchiveCenterApi\(\)\.deleteBatch\(batchId, prepared\.confirmationToken\)/);
    assert.match(renderer, /getArchiveCenterApi\(\)\.selectRetrySources\(batchId\)/);
    assert.match(renderer, /getArchiveCenterApi\(\)\.retryBatch\(batchId, sourcePaths\)/);
    assert.match(renderer, /batch\.requiresBusinessRerun === true/);
    assert.match(renderer, /需要重新运行业务/);
    assert.match(renderer, /batch\.rerunHint \|\|/);
    assert.match(archiveController, /请从工具箱重新执行/);
    assert.match(renderer, /batch\.failureMessage/);
    assert.match(preload, /retryBatch:\s*\(batchId, sourcePaths\)/);
    assert.match(
      main,
      /archive-center:retry-batch'[\s\S]*?\(_event, batchId, sourcePaths\)[\s\S]*?retryBatch', batchId, sourcePaths/
    );
    assert.match(
      main,
      /showOpenDialog:\s*\(options\)\s*=>\s*showImportOpenDialog\('archive-center-retry-source', options\)/
    );
    assert.match(renderer, /confirmOverlay = createConfirmDialog\(\{/);
    assert.match(renderer, /batch\?\.internalId \?\? batch\?\.batchId/);
    assert.match(renderer, /data-batch-number="\$\{escapeHtml\(batchNumber\)\}"/);
    assert.match(renderer, /const batchNumber = button\.dataset\.batchNumber \|\| batchId/);
    assert.match(renderer, /data-role="archive-delete-error"/);
    assert.match(renderer, /data-role="archive-feedback"/);
    assert.match(renderer, /if \(isObject && result\.ok === false\)/);
    assert.match(renderer, /retentionSelect\.addEventListener\('change', saveRetentionSelection\)/);
    assert.match(renderer, /data-action="confirm-settings"[^>]*data-role="close-update-dialog">返回<\/button>/);
    assert.match(renderer, /data-action="confirm-settings"\]'.*addEventListener\('click', closeSettingsDialog\)/);
    assert.doesNotMatch(renderer, /data-action="(?:save|cancel)-archive-settings"/);
  });

  test('存档位置与迁移进度只在【变更地址】弹窗，期限在数据管理，模板不存档完全退役', () => {
    for (const value of ['15', '30', '60', '90', '180', '365', 'permanent']) {
      assert.match(renderer, new RegExp(`<option value="${value}"(?: selected)?>`), `保留期 ${value} 应存在`);
    }
    assert.match(renderer, /<option value="permanent" selected>永久<\/option>/);
    assert.match(renderer, /<option value="90">90 天<\/option>/);
    assert.match(renderer, /data-role="archive-retention-days"/);
    assert.match(renderer, /data-role="archive-retention-days" aria-label="保留期限"/);
    assert.match(renderer, /api\.setRetentionDays\(retentionDaysApiValue\(intent\.value\)\)/);
    assert.match(renderer, /getArchiveCenterApi\(\)\.getStats\(\)/);
    assert.doesNotMatch(renderer, /data-role="archive-storage-path"/);
    assert.doesNotMatch(styles, /archive-storage-dialog-path[\s\S]{0,240}text-overflow:\s*ellipsis/);
    assert.match(renderer, /data-role="archive-storage-migration"/);
    assert.match(renderer, /migration\.status === 'running' \|\| migration\.phase === 'cleanup-pending'/);
    assert.match(renderer, /`\$\{phaseText\}（\$\{processed\}\/\$\{total\}）`/);
    assert.match(renderer, /busy === 'saving' \? '变更中…' : '保存'/);
    assert.match(renderer, /data-role="archive-file-total-size"/);
    assert.doesNotMatch(renderer, /data-role="archive-settings-file-total-size"/);
    assert.match(renderer, /stats\.fileTotalBytes/);
    const storageDialogStart = renderer.indexOf('function openArchiveStorageDialog()');
    const storageDialogEnd = renderer.indexOf('async function loadArchiveStats()', storageDialogStart);
    const storageDialog = renderer.slice(storageDialogStart, storageDialogEnd);
    assert.doesNotMatch(storageDialog, />存储统计<|>文件总大小<|保留期限|archive-retention-/);
    const dataPaneStart = renderer.indexOf('id="dataManagementPane"');
    const dataPaneEnd = renderer.indexOf('\n        <footer', dataPaneStart);
    const dataPane = renderer.slice(dataPaneStart, dataPaneEnd);
    assert.match(dataPane, /id="dataManagementHeading"[^>]*>数据管理<\/h3>/);
    assert.match(
      dataPane,
      /data-role="data-feedback"[\s\S]*?<h4>输入\/输出文件保留期限<\/h4>[\s\S]*?data-role="archive-retention-module"[\s\S]*?data-role="archive-retention-days"[\s\S]*?data-role="linked-retention-section"/
    );
    assert.match(dataPane, /<option value="15">15 天<\/option>/);
    assert.doesNotMatch(renderer, /data-role="archive-stat-(?:runs|latest)"/);
    assert.doesNotMatch(renderer, /querySelector\('\[data-role="archive-stat-(?:runs|latest)"\]'\)/);
    assert.doesNotMatch(styles, /archive-center-stat-grid/);
    assert.doesNotMatch(styles, /archive-center-storage-labels/);
    assert.match(renderer, /field\.title = value/);
    assert.doesNotMatch(renderer, /archive-(?:unique|logical)|archive-stat-files|archive-storage-meter/);
    assert.doesNotMatch(renderer, />唯一文件<|>逻辑文件<|>文件引用</);
    assert.doesNotMatch(renderer, /archive-template-policies|setTemplateExcluded|listTemplatePolicies/);
    assert.doesNotMatch(renderer, /网银账单生成模板|不存档/);
    assert.doesNotMatch(renderer, /锁定批次不参与自动清理。默认保留期为 90 天。|默认保留/);
  });

  test('真实进入先完成 list 再启动后台维护，维护刷新保留但顶部提示静默', () => {
    const ensureStart = renderer.indexOf('async function ensureArchiveLoaded');
    const ensureEnd = renderer.indexOf('function cancelArchiveSettingsLoad', ensureStart);
    const ensureSource = renderer.slice(ensureStart, ensureEnd);
    assert.ok(
      ensureSource.indexOf('await loadArchiveBatches()')
        < ensureSource.indexOf('startArchiveEntryMaintenance(visitId)'),
      '首次进入必须先 list 再 start maintenance'
    );
    assert.match(renderer, /archiveState\.currentVisitId = `archive-visit-/);
    assert.match(renderer, /maintenanceDeletedBatchIds[\s\S]*?deletedBatchIds\.has\(String\(priorSelectedBatchId\)\)[\s\S]*?archiveState\.selectedBatchId = selectedRemovedByMaintenance[\s\S]*?\? ''/);
    assert.match(renderer, /preserveFilteredMaintenanceSelection[\s\S]*?selectedStillVisible \|\| preserveFilteredMaintenanceSelection[\s\S]*?priorSelectedBatchId/);
    assert.match(renderer, /if \(archiveState\.selectedBatchId\) \{[\s\S]*?await loadArchiveDetail\(archiveState\.selectedBatchId\)/);
    assert.match(renderer, /onEntryMaintenanceCompleted[\s\S]*?maintenanceDeletedBatchIds: Array\.isArray\(result\?\.deletedBatchIds\)/);
    const maintenanceStart = renderer.indexOf('async function startArchiveEntryMaintenance');
    const maintenanceStartEnd = renderer.indexOf('async function ensureArchiveLoaded', maintenanceStart);
    const maintenanceStartSource = renderer.slice(maintenanceStart, maintenanceStartEnd);
    assert.doesNotMatch(maintenanceStartSource, /showArchiveFeedback/);
    assert.match(maintenanceStartSource, /console\.warn\('archive entry maintenance/);
    const maintenanceCompletedStart = renderer.indexOf(
      "if (archiveApi && typeof archiveApi.onEntryMaintenanceCompleted === 'function')"
    );
    const maintenanceFailedStart = renderer.indexOf(
      "if (archiveApi && typeof archiveApi.onEntryMaintenanceFailed === 'function')",
      maintenanceCompletedStart
    );
    const maintenanceCompletedSource = renderer.slice(
      maintenanceCompletedStart,
      maintenanceFailedStart
    );
    assert.match(maintenanceCompletedSource, /await loadArchiveBatches\(\{/);
    assert.match(maintenanceCompletedSource, /await loadArchiveStats\(\)/);
    assert.doesNotMatch(maintenanceCompletedSource, /showArchiveFeedback/);
    assert.doesNotMatch(renderer, /onEntryMaintenanceProgress/);
    assert.doesNotMatch(renderer, /unsubscribeEntryMaintenanceProgress/);
    assert.doesNotMatch(
      renderer,
      /正在后台维护存档|存档维护已完成|本次存档维护未完成|存档维护启动失败|当前选中的批次已到期删除/
    );
    assert.match(renderer, /onEntryMaintenanceFailed[\s\S]*?console\.warn\('archive entry maintenance failed:'/);
    assert.match(renderer, /批次列表加载失败：/);
    assert.match(renderer, /保留期限保存失败：/);
  });

  test('永久保留值保持为 permanent，加载和即时保存期间禁用返回与关闭入口', () => {
    assert.match(
      renderer,
      /Object\.prototype\.hasOwnProperty\.call\(settings, 'retentionDays'\)[\s\S]*?\? settings\.retentionDays/
    );
    assert.match(
      renderer,
      /retentionDays === null \|\| retentionDays === 'permanent'[\s\S]*?\? 'permanent'/
    );
    assert.match(renderer, /const busy = archiveState\.settingsLoading \|\| archiveState\.retentionSaving/);
    assert.match(renderer, /returnButton\.disabled = busy/);
    assert.match(renderer, /closeDialogButton\.disabled = busy/);
    assert.match(renderer, /canClose: canCloseSettingsDialog/); // 关闭锁的行为由 Electron app-settings fixture 覆盖。
    assert.match(renderer, /retentionSelect\.disabled = archiveState\.settingsLoading/);
  });

  test('保留期限使用单一串行 latest-intent，旧失败有 pending 时继续且最终失败才恢复', () => {
    const drainStart = renderer.indexOf('async function drainRetentionIntents');
    const saveStart = renderer.indexOf('function saveRetentionSelection', drainStart);
    const drainSource = renderer.slice(drainStart, saveStart);
    assert.match(renderer, /retentionIntentToken: 0/);
    assert.match(renderer, /retentionPendingIntent: null/);
    assert.match(renderer, /retentionSavePromise: null/);
    assert.match(drainSource, /while \(archiveState\.retentionPendingIntent && archiveDialogAlive\(\)\)/);
    assert.match(drainSource, /const intent = archiveState\.retentionPendingIntent;[\s\S]*?archiveState\.retentionPendingIntent = null/);
    assert.match(drainSource, /await api\.setRetentionDays/);
    assert.match(drainSource, /const isLatestIntent = intent\.token === archiveState\.retentionIntentToken[\s\S]*?&& !archiveState\.retentionPendingIntent/);
    assert.match(drainSource, /if \(failure\) \{[\s\S]*?if \(!isLatestIntent\) continue;[\s\S]*?retentionSelect\.value = archiveState\.savedRetentionValue/);
    assert.match(renderer, /archiveState\.retentionIntentToken \+= 1/);
    assert.match(renderer, /if \(!archiveState\.retentionSavePromise\)/);
    assert.match(renderer, /!archiveState\.destroyed && overlay\.isConnected/);
    assert.match(renderer, /archiveState\.destroyed = true/);
  });

  test('批次列表严格两行并保留状态、时间、锁定、焦点和 aria-current', () => {
    const listStart = renderer.indexOf('function renderArchiveBatches');
    const relatedStart = renderer.indexOf('function renderArchiveRelatedBatches', listStart);
    const listSource = renderer.slice(listStart, relatedStart);
    assert.match(listSource, /archive-center-batch-row archive-center-batch-row-primary/);
    assert.match(listSource, /data-role="archive-batch-module"/);
    assert.match(listSource, /data-role="archive-batch-number" title=/);
    assert.match(listSource, /archive-center-lock-mark[^>]*title="已锁定"[^>]*>🔒/);
    assert.match(listSource, /archive-center-batch-row archive-center-batch-row-secondary/);
    assert.match(listSource, /data-role="archive-batch-status"/);
    assert.match(listSource, /<time data-role="archive-batch-time"/);
    assert.doesNotMatch(listSource, /archive-center-batch-module|archive-center-batch-meta/);
    assert.match(styles, /\.archive-center-batch-item:hover/);
    assert.match(styles, /\.archive-center-batch-item:focus-visible/);
    assert.match(styles, /\.archive-center-batch-item\.is-active/);
    assert.match(listSource, /aria-current="\$\{active \? 'true' : 'false'\}"/);
  });

  test('详情独立投影任务状态，列表与详情存档状态支持合法 staging', () => {
    const statusStart = renderer.indexOf('function archiveCenterStatusKey');
    const moduleStart = renderer.indexOf('function archiveCenterModuleName', statusStart);
    const statusSource = renderer.slice(statusStart, moduleStart);
    assert.match(statusSource, /\['running', 'retrying', 'pending', 'staging'\]/);
    assert.match(statusSource, /function archiveCenterTaskStatusText\(item\)/);
    for (const [status, text] of [
      ['reserved', '已预留'],
      ['running', '运行中'],
      ['succeeded', '已完成'],
      ['failed', '任务失败'],
      ['cancelled', '已取消']
    ]) {
      assert.match(statusSource, new RegExp(`status === '${status}'\\) return '${text}'`));
    }
    assert.match(statusSource, /item\?\.businessStatusText \?\? item\?\.businessStatus/);

    const listStart = renderer.indexOf('function renderArchiveBatches');
    const relatedStart = renderer.indexOf('function renderArchiveRelatedBatches', listStart);
    const listSource = renderer.slice(listStart, relatedStart);
    assert.match(listSource, /archiveCenterStatusKey\(batch\.archiveStatus \?\? batch\.status\)/);
    assert.doesNotMatch(listSource, /taskStatus/);

    const detailStart = renderer.indexOf('function renderArchiveDetail');
    const statsStart = renderer.indexOf('function renderArchiveStats', detailStart);
    const detailSource = renderer.slice(detailStart, statsStart);
    assert.match(detailSource, /data-role="archive-task-status">\$\{escapeHtml\(archiveCenterTaskStatusText\(batch\)\)\}/);
    assert.match(detailSource, /data-role="archive-detail-status" data-status="\$\{status\}"/);
    assert.match(detailSource, /archiveCenterStatusKey\(batch\.archiveStatus \?\? batch\.status\)/);

    const previewStart = renderer.indexOf('function createArchiveCenterPreviewApi');
    const settingsStart = renderer.indexOf('function createAppUpdateSettingsDialog', previewStart);
    const previewSource = renderer.slice(previewStart, settingsStart);
    assert.match(previewSource, /taskStatus: 'failed',[\s\S]*?archiveStatus: 'complete',[\s\S]*?businessStatus: ''/);
    assert.match(previewSource, /taskStatus: 'cancelled',[\s\S]*?archiveStatus: 'complete',[\s\S]*?businessStatus: ''/);
    assert.match(previewSource, /taskStatus: 'running',[\s\S]*?archiveStatus: 'staging',[\s\S]*?businessStatus: ''/);
    assert.doesNotMatch(previewSource, /archiveStatus: 'failed'|businessStatus: '已完成'/);
  });

  test('详情使用结构化 relatedBatches 同日/跨日分组并只切换现有 selectedBatchId', () => {
    const relatedStart = renderer.indexOf('function renderArchiveRelatedBatches');
    const detailStart = renderer.indexOf('function renderArchiveDetail', relatedStart);
    const relatedSource = renderer.slice(relatedStart, detailStart);
    assert.match(relatedSource, /Array\.isArray\(batch\.relatedBatches\)/);
    assert.match(relatedSource, /if \(related\.length < 2\) return ''/);
    assert.match(relatedSource, /item\.localDate/);
    assert.match(relatedSource, /item\.globalDailySequence/);
    assert.match(relatedSource, /padStart\(3, '0'\)/);
    assert.match(relatedSource, /archive-center-related-group-separator[^>]*> · </);
    assert.match(relatedSource, /data-action="view-related-batch"/);
    assert.doesNotMatch(relatedSource, /parentRunId|taskKey|taskRunId|split\(|match\(|exec\(/);
    assert.match(renderer, /action === 'view-related-batch'[\s\S]*?selectArchiveBatch\(button\.dataset\.relatedBatchId\)/);
    const selectStart = renderer.indexOf('function selectArchiveBatch');
    const listClickStart = renderer.indexOf("batchList.addEventListener('click'", selectStart);
    const selectSource = renderer.slice(selectStart, listClickStart);
    assert.match(selectSource, /archiveState\.selectedBatchId = nextBatchId/);
    assert.match(selectSource, /loadArchiveDetail\(nextBatchId\)/);
    assert.doesNotMatch(selectSource, /reserve|createBatch|Task/);
  });

  test('详情按钮文案和无障碍名称符合锁定、打开、另存为合同', () => {
    assert.match(renderer, /title="打开只读副本" aria-label="打开只读副本">打开<\/button>/);
    assert.match(renderer, /title="另存为" aria-label="另存为">💾<\/button>/);
    assert.match(renderer, /file\.businessLocked === true[\s\S]*?aria-label="业务引用锁" disabled>🔒<\/button>/);
    assert.match(renderer, /businessLocked \? '业务引用锁不能手工解除'/);
    assert.match(renderer, /businessLocked \? '🔒' : \(locked \? '🔓' : '🔒'\)/);
    assert.match(renderer, /deletionLocked \? ' disabled' : ''/);
  });

  test('指定说明被删除，portable 下载提示保留且安装版空说明收起', () => {
    for (const removedText of [
      '管理软件版本检查、下载与安装。',
      '开启后每次启动仅在后台检查一次，不会定时检查。',
      '按日期、模块和批次号查看已参与处理的输入文件与结果表。'
    ]) {
      assert.doesNotMatch(renderer, new RegExp(removedText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.match(renderer, /便携版不会自动安装更新。点击“前往下载”可打开稳定版下载页面。/);
    assert.match(renderer, /note\.hidden = note\.textContent === ''/);
  });

  test('自动更新文字字号和右边界由共享尺寸变量约束', () => {
    assert.match(styles, /--app-settings-footer-inline-padding:\s*24px/);
    assert.match(styles, /--app-settings-confirm-width:\s*72px/);
    assert.match(styles, /--app-update-pane-inline-padding:\s*36px/);
    assert.match(styles, /\.app-update-toggle\s*\{[\s\S]*?font-size:\s*14px/);
    assert.match(
      styles,
      /\.app-settings-footer \[data-role="close-update-dialog"\]\s*\{[\s\S]*?width:\s*var\(--app-settings-confirm-width\)/
    );
    assert.match(
      styles,
      /\.app-update-settings-body\s*\{[\s\S]*?var\(--app-settings-footer-inline-padding\)[\s\S]*?var\(--app-settings-confirm-width\)[\s\S]*?var\(--app-update-pane-inline-padding\)/
    );
  });

  test('锁定批次仍显示原到期日，不误写成永久保留', () => {
    assert.match(renderer, /\$\{String\(value\)\}（已锁定）/);
    assert.doesNotMatch(renderer, /locked === true\) return '永久保留'/);
  });

  test('批次永久期限明确显示为永久，缺失期限和锁定日期分别显示', () => {
    const start = renderer.indexOf('function archiveCenterRetentionText(batch)');
    const end = renderer.indexOf('\nfunction ', start + 1);
    const formatRetention = require('node:vm').runInNewContext(
      `(${renderer.slice(start, end)})`
    );
    assert.equal(formatRetention({ retentionUntil: null }), '永久');
    assert.equal(formatRetention({ retentionUntil: null, retention: '旧值' }), '永久');
    assert.equal(formatRetention({ retentionUntil: '2026-10-01', locked: true }), '2026-10-01（已锁定）');
    assert.equal(formatRetention({}), '-');
    assert.equal(formatRetention({ locked: true }), '已锁定');
  });

  test('文件角色使用中文语义，锁定与重试按钮异常后可恢复操作', () => {
    assert.match(renderer, /function archiveCenterRoleText\(value\)/);
    assert.match(renderer, /if \(role === 'input'\) return '业务输入'/);
    assert.match(renderer, /if \(role === 'output'\) return '首次结果'/);
    assert.match(renderer, /const role = archiveCenterRoleText\(file\.role \?\? file\.fileRole\)/);
    assert.match(renderer, /const canRetry = typeof batch\.canRetry === 'boolean'/);
    assert.match(renderer, /batch\.retryMode === 'select-source'/);
    assert.match(renderer, /选择原文件并重试/);

    const lockStart = renderer.indexOf('async function toggleArchiveBatchLock');
    const retryStart = renderer.indexOf('async function retryArchiveBatch', lockStart);
    const deleteStart = renderer.indexOf('function confirmArchiveBatchDelete', retryStart);
    const retrySource = renderer.slice(retryStart, deleteStart);
    assert.match(renderer.slice(lockStart, retryStart), /finally \{[\s\S]*?button\.isConnected/);
    assert.match(retrySource, /let retryAttempted = false/);
    assert.match(
      retrySource,
      /retryAttempted = true;[\s\S]*?retryBatch\(batchId, sourcePaths\)/
    );
    assert.match(
      retrySource,
      /finally \{[\s\S]*?if \(retryAttempted\)[\s\S]*?loadArchiveBatches\(\{ clearFeedback: false \}\)[\s\S]*?loadArchiveStats\(\)[\s\S]*?showArchiveFeedback\([\s\S]*?button\.isConnected/
    );
  });

  test('图标按钮具备可访问名称，尺寸覆盖两个目标窗口', () => {
    const iconButtons = [...renderer.matchAll(/<button class="archive-center-icon-button[^"]*"[^>]*>/g)];
    assert.ok(iconButtons.length >= 5, '应存在存档操作图标按钮');
    for (const [button] of iconButtons) {
      assert.match(button, /title="[^"]+"/);
      assert.match(button, /aria-label="[^"]+"/);
    }

    assert.match(styles, /\.app-update-settings-card\s*\{[\s\S]*?width:\s*min\(1088px, calc\(100vw - 56px\)\)/);
    assert.match(styles, /height:\s*min\(704px, calc\(100vh - 56px\)\)/);
    assert.match(styles, /@media \(max-width: 1120px\)/);
    assert.match(styles, /@media \(max-height: 800px\)/);
    assert.match(styles, /\.archive-center-workspace\s*\{[\s\S]*?grid-template-columns:/);
  });

  test('迁移恢复完成前，Controller、FlowResolver 与 TaskLifecycle 仅共享稳定 delegate', () => {
    assert.match(main, /const runtimeService = createArchiveRuntimeDelegate\(/);
    assert.match(main, /service:\s*runtimeService,[\s\S]*?storageRootManager:/);
    assert.match(main, /createBusinessFlowResolver\(\{ archiveService: runtimeService \}\)/);
    assert.match(main, /createTaskLifecycle\(\{[\s\S]*?archiveService: runtimeService,/);
    assert.match(main, /runtimeDelegate:\s*runtimeService/);
  });

  test('启动放行必须等待 storage journal 恢复，失败时 delegate 保持 unavailable', () => {
    const initStart = main.indexOf('async function initializeApplication');
    const initEnd = main.indexOf('if (hasSingleInstanceLock) app.whenReady()', initStart);
    const initFlow = main.slice(initStart, initEnd);
    // v3.2.20：月度Pending数据核对下线，启动不再打开 Pending 库（原「Pending 库迁移先于 Archive owner recovery」随之移除）。
    const createIndex = initFlow.indexOf('initializeArchiveCenter()');
    const recoveryIndex = initFlow.indexOf(
      'await archiveCenterInitializationPromise',
      createIndex
    );
    const postSetupIndex = initFlow.indexOf('runStartupPostSetup()', recoveryIndex);
    assert.ok(
      createIndex >= 0
        && recoveryIndex > createIndex
        && postSetupIndex > recoveryIndex,
      'Archive owner recovery 完成后才执行启动后置步骤'
    );
    assert.doesNotMatch(main, /openPendingDb\(/);
    const ast = require('espree').parse(main, {
      ecmaVersion: 2022,
      sourceType: 'script',
      range: true
    });
    const nodes = [];
    const parents = new Map();
    const visit = (node, parent = null) => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.type === 'string') {
        nodes.push(node);
        if (parent) parents.set(node, parent);
      }
      for (const [key, value] of Object.entries(node)) {
        if (key !== 'range') visit(value, node);
      }
    };
    visit(ast);
    const isIdentifier = (node, name) => node?.type === 'Identifier' && node.name === name;
    const firstNonDirectiveStatement = ast.body.find((statement) => (
      statement.type !== 'ExpressionStatement' || typeof statement.directive !== 'string'
    ));
    assert.equal(
      main.slice(firstNonDirectiveStatement.range[0], firstNonDirectiveStatement.range[1]),
      "const { initializeActionTaskBindingStartup } = require('./main-process/background-execution/action-task-binding-registry');"
    );
    const startupDeclaration = ast.body.flatMap((statement) => (
      statement.type === 'VariableDeclaration' ? statement.declarations : []
    )).find((declaration) => declaration.id.type === 'ObjectPattern'
      && declaration.id.properties.some((property) => (
        isIdentifier(property.value, 'runActionTaskBindingStartup')
      )));
    assert.equal(startupDeclaration?.init?.callee?.name, 'initializeActionTaskBindingStartup');
    const continuationProperties = startupDeclaration.init.arguments[1].arguments[0].properties;
    assert.deepEqual(
      Object.fromEntries(continuationProperties.map((property) => [property.key.name, property.value.name])),
      { initializeDatabase: 'initializeApplication', registerIpc: 'registerAllIpcHandlers' }
    );
    const readyIf = ast.body.find((statement) => statement.type === 'IfStatement'
      && isIdentifier(statement.test, 'hasSingleInstanceLock'));
    const inReadyPath = (node) => readyIf.range[0] <= node.range[0] && node.range[1] <= readyIf.range[1];
    const runCalls = nodes.filter((node) => node.type === 'CallExpression'
      && isIdentifier(node.callee, 'runActionTaskBindingStartup') && inReadyPath(node));
    const initialWindowCalls = nodes.filter((node) => node.type === 'CallExpression'
      && isIdentifier(node.callee, 'createWindow') && inReadyPath(node)
      && node.arguments[0]?.type === 'ObjectExpression'
      && node.arguments[0].properties.some((property) => (
        isIdentifier(property.key, 'instrumentation') && property.value.value === 'initial'
      )));
    assert.equal(runCalls.length, 1);
    assert.equal(parents.get(runCalls[0])?.type, 'AwaitExpression');
    assert.equal(initialWindowCalls.length, 1);
    assert.ok(runCalls[0].range[0] < initialWindowCalls[0].range[0]);
    assert.doesNotMatch(main, /DEFERRED_WINDOW_STARTUP|markAppInitDone|app:init-done/);
  });
});


test('永久删除确认先只读预检，完整结果和待完成删除入口覆盖所有模块', () => {
  const renderer = read('src/renderer.js') + '\n' + read('src/renderer/dialogs/app-settings.js');
  const start = renderer.indexOf('async function confirmArchiveBatchDelete');
  const end = renderer.indexOf('function closeSettingsDialog', start);
  const flow = renderer.slice(start, end);
  assert.ok(flow.indexOf('prepareDeleteBatch(batchId)') < flow.indexOf('createConfirmDialog({'));
  assert.ok(flow.indexOf('onConfirm: async') < flow.indexOf('deleteBatch(batchId, prepared.confirmationToken)'));
  assert.doesNotMatch(flow, /该批次信息及存档中心保存的原始文件将一并删除，删除后无法恢复。/);
  assert.doesNotMatch(flow, /该操作不会删除原始文件和用户已另存的副本/);
  assert.match(flow, /result\?\.ok === true && metadataDeleted && result\?\.fullyDeleted === true/);
  assert.doesNotMatch(flow, /moduleId|toolbox/);
  assert.match(renderer, /data-role="archive-delete-cleanup-jobs"/);
  assert.match(renderer, /retryDeleteCleanupJob\(button\.dataset\.cleanupJobId\)/);
  assert.match(flow, /archiveState\.listRequestId \+= 1;[\s\S]*archiveState\.detailRequestId \+= 1;/);
});
