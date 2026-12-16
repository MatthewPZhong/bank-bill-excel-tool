'use strict';

// v3.2.25 Billflow 自动化：服务入口（spec：changes/v3.2.25/feat/billflow-automation/spec.md）。
//   「设置 → AI设置 → 自动化」的启用开关、活动日志、银行对照，以及交换目录监听的启停都经这里。
//   main.js 只负责注入依赖（数据库、存储目录、无界面生成的接缝）与注册 IPC。

const path = require('node:path');
const { createAutomationLog, getAutomationDirectory } = require('./automation-log');
const { createExchangeIo } = require('./exchange-io');
const { createExchangeWatcher } = require('./exchange-watcher');
const { STAGING_DIR_NAME, createJobRunner } = require('./job-runner');
const { DELIVERY_MODES } = require('./exchange-protocol');
const { createStatementPipeline } = require('./statement-pipeline');
const { createSeedRestoreStore, createTaskLedger } = require('./task-ledger');

const AUTOMATION_ENABLED_SETTING = 'automation_enabled';
// v3.2.31「单批次多渠道分开导出明细/余额账单」：默认不勾选（明细、余额各合并为一份）
const AUTOMATION_SPLIT_CHANNELS_SETTING = 'automation_split_channels';
const DEFAULT_EXCHANGE_ROOT = 'C:\\BillFlow\\exchange';
const AUTOMATION_OPERATION_META = Object.freeze({
  channel: 'automation:process-task',
  functionKey: 'Billflow 自动化任务'
});

function createBillflowAutomation({
  database,
  getStorageRoot,
  getExchangeRoot = () => DEFAULT_EXCHANGE_ROOT,
  getAppVersion,
  runtime,
  appendActivityLogEntry = null,
  openPath,
  // 返回非空字符串时本轮不处理任务（界面正在导入、正在安装升级等）
  getBlockReason = () => '',
  // 任务处理期间登记为一次业务操作：安装升级、退出会等它结束
  beginBusinessOperation = () => ({ accepted: true, token: null }),
  endBusinessOperation = () => {},
  writeErrorReport = null,
  reportSystemError = null,
  watcherOptions = {}
}) {
  const log = createAutomationLog({ getStorageRoot, appendActivityLogEntry });
  const exchangeIo = createExchangeIo();
  const automationDirectory = () => getAutomationDirectory(getStorageRoot());
  let ledger = null;
  let jobRunner = null;

  function getJobRunner() {
    if (!jobRunner) {
      ledger = createTaskLedger({ directory: automationDirectory() });
      jobRunner = createJobRunner({
        exchangeIo,
        ledger,
        restoreStore: createSeedRestoreStore({ directory: automationDirectory() }),
        pipeline: createStatementPipeline({ runtime }),
        log,
        getStagingRoot: () => path.join(automationDirectory(), STAGING_DIR_NAME),
        getRuleVersion: getAppVersion,
        getDeliveryMode: () => (isSplitByChannel() ? DELIVERY_MODES.byChannel : DELIVERY_MODES.merged),
        writeErrorReport,
        reportSystemError
      });
    }
    return jobRunner;
  }

  function isEnabled() {
    return database.getSetting(AUTOMATION_ENABLED_SETTING) === 'true';
  }

  function isSplitByChannel() {
    return database.getSetting(AUTOMATION_SPLIT_CHANNELS_SETTING) === 'true';
  }

  async function processFolder(folderName, root) {
    const operation = beginBusinessOperation(AUTOMATION_OPERATION_META);
    if (!operation || !operation.accepted) return;
    let outcome;
    try {
      outcome = await getJobRunner().processFolder(folderName, root);
    } finally {
      endBusinessOperation(operation.token);
    }
    if (outcome && outcome.fatal) {
      // 余额文件未能自动还原、任务账本读不出来或写不进去：停用自动化，避免在状态不明的余额或账本上继续处理后面的任务
      //   先停监听再保存设置：设置保存不了（磁盘满、数据库暂时写不进）时监听也已经停下，不会接着处理后面的任务
      watcher.stop();
      let settingSaved = true;
      try {
        database.setSetting(AUTOMATION_ENABLED_SETTING, 'false');
      } catch (_error) {
        settingSaved = false;
      }
      log.append({
        level: 'error',
        folder: folderName,
        event: '自动化已停用',
        details: [
          outcome.fatalDetail || '余额文件未能自动还原，请按上一条日志处理后重新勾选启用',
          ...(settingSaved ? [] : ['「启用」的取消未能保存：本次运行内已停止监听，重启应用后会再次开始，请先在 AI设置 里取消勾选']),
          '重新启用：「设置 → AI设置 → 自动化」'
        ]
      });
    }
  }

  const watcher = createExchangeWatcher({
    getExchangeRoot,
    rootAvailable: (root) => exchangeIo.rootAvailable(root),
    listReadyFolders: (root) => exchangeIo.listReadyFolders(root),
    processFolder,
    getBlockReason,
    onRootAvailabilityChange: (available, root) => {
      log.append({
        level: available ? 'info' : 'warning',
        event: available ? '交换目录就绪' : '交换目录不存在',
        details: [available ? `开始监听：${root}` : `未找到 ${root}，目录出现后自动开始处理`]
      });
    },
    onScanError: (error) => {
      log.append({
        level: 'error',
        event: '扫描交换目录失败',
        details: [error && error.code ? `系统错误（${error.code}）` : '系统错误']
      });
      if (typeof reportSystemError === 'function') {
        try { reportSystemError(error); } catch (_error) { /* 尽力而为 */ }
      }
    },
    ...watcherOptions
  });

  function startWatching() {
    getJobRunner().cleanStaleStaging();
    return watcher.start();
  }

  function getSettings() {
    return { status: 'success', enabled: isEnabled(), splitByChannel: isSplitByChannel() };
  }

  // 勾选后下一个任务起按渠道分开交付；正在处理的任务仍按它开始时的设置
  function setSplitByChannel(splitByChannel) {
    const next = splitByChannel === true;
    if (next !== isSplitByChannel()) {
      database.setSetting(AUTOMATION_SPLIT_CHANNELS_SETTING, next ? 'true' : 'false');
      log.append({ level: 'info', event: next ? '启用分渠道导出' : '停用分渠道导出', details: ['单批次多渠道分开导出明细/余额账单'] });
    }
    return { status: 'success', splitByChannel: next };
  }

  // 勾选即开始、取消即停止；取消时正在处理的任务跑完（或回滚）后才返回。
  //   开关操作逐个执行：停用还在等当前任务结束时又来一次启用，交叉执行会留下“设置是停用、监听还在跑”。
  let toggleQueue = Promise.resolve();
  function setEnabled(enabled) {
    const run = toggleQueue.then(() => applyEnabled(enabled));
    toggleQueue = run.catch(() => {});
    return run;
  }

  async function applyEnabled(enabled) {
    const next = enabled === true;
    if (next) {
      // 启用：先保存再开始（保存不了就不开始）
      database.setSetting(AUTOMATION_ENABLED_SETTING, 'true');
      if (startWatching()) log.append({ level: 'info', event: '启用自动化' });
    } else {
      // 停用：先停监听再保存——设置保存不了（磁盘满、数据库暂时写不进）时监听也已经停下，不会接着处理任务
      const wasRunning = watcher.isRunning();
      await watcher.stop();
      if (wasRunning) log.append({ level: 'info', event: '停用自动化' });
      try {
        database.setSetting(AUTOMATION_ENABLED_SETTING, 'false');
      } catch (_error) {
        // 监听已经停了、设置还是“启用”：如实告诉界面，不让人以为仍在收件，或以为重启后也不会再开始
        const message = '「启用」的取消未能保存：本次运行内已停止监听，重启应用后会再次开始。请稍后再取消勾选一次';
        log.append({ level: 'error', event: '停用未能保存', details: [message] });
        return { status: 'error', message, enabled: isEnabled(), running: watcher.isRunning() };
      }
    }
    return { status: 'success', enabled: isEnabled() };
  }

  // 应用启动完成后调用：上次已勾选时自动开始监听。
  function startIfEnabled({ detail = '应用启动，沿用上次的启用状态' } = {}) {
    if (!isEnabled()) return false;
    if (startWatching()) log.append({ level: 'info', event: '启用自动化', details: [detail] });
    return true;
  }

  async function openLog() {
    const filePath = log.ensureLogFile();
    const failure = await openPath(filePath);
    if (failure) return { status: 'error', message: `无法打开日志文件：${failure}`, filePath };
    return { status: 'success', filePath };
  }

  // 只返回仍然有效的行（渠道 / 模板已删除的行不再生效，保存时清掉）。
  function listBindings() {
    const rows = database.listAutomationInstitutionBindings();
    return {
      status: 'success',
      bindings: rows.filter((row) => row.valid).map((row) => ({
        institutionCode: row.institutionCode,
        ownerKind: row.ownerKind,
        ownerId: row.ownerId,
        ownerName: row.ownerName
      })),
      staleCount: rows.filter((row) => !row.valid).length
    };
  }

  function saveBindings(rows) {
    try {
      const count = database.replaceAutomationInstitutionBindings(Array.isArray(rows) ? rows : null);
      log.append({ level: 'info', event: '保存银行对照', details: [`共 ${count} 行`] });
      return { ...listBindings(), message: '银行对照已保存' };
    } catch (error) {
      if (error && typeof error.code === 'string' && error.code.startsWith('AUTOMATION_BINDING_')) {
        return { status: 'error', errorCode: error.code, message: error.message, rowNumber: error.rowNumber || 0 };
      }
      throw error;
    }
  }

  return Object.freeze({
    getSettings,
    isWatching: () => watcher.isRunning(),
    listBindings,
    log,
    openLog,
    saveBindings,
    setEnabled,
    setSplitByChannel,
    startIfEnabled
  });
}

module.exports = {
  AUTOMATION_ENABLED_SETTING,
  AUTOMATION_OPERATION_META,
  AUTOMATION_SPLIT_CHANNELS_SETTING,
  DEFAULT_EXCHANGE_ROOT,
  createBillflowAutomation
};
