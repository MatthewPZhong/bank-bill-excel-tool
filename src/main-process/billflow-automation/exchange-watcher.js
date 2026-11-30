'use strict';

// v3.2.25 Billflow 自动化：交换目录监听（spec §4.3）。
//   每隔 intervalMs 扫描一次 inbox，任务逐个串行处理；上一轮没跑完不开始下一轮。
//   stop() 不打断正在处理的任务：等它跑完（或回滚）后才结束。

const DEFAULT_INTERVAL_MS = 2000;

function createExchangeWatcher({
  getExchangeRoot,
  rootAvailable,
  listReadyFolders,
  processFolder,
  // 返回非空字符串时本轮不处理（界面正在导入、正在安装升级等），下一轮再看。
  getBlockReason = () => '',
  onRootAvailabilityChange = () => {},
  onScanError = () => {},
  intervalMs = DEFAULT_INTERVAL_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  let running = false;
  let timer = null;
  let activeRound = null;
  // 交换目录是否存在的上一次结论：只在变化时通知，避免每 2 秒记一条日志。
  let lastRootAvailable = null;
  let lastScanErrorMessage = '';

  async function runRound() {
    const root = getExchangeRoot();
    const available = rootAvailable(root);
    if (available !== lastRootAvailable) {
      lastRootAvailable = available;
      onRootAvailabilityChange(available, root);
    }
    if (!available) return;
    if (getBlockReason()) return;
    const folders = listReadyFolders(root);
    for (const folderName of folders) {
      if (!running) return;
      if (getBlockReason()) return;
      await processFolder(folderName, root);
    }
  }

  function schedule() {
    // 已有等待中的定时器时不再排一个（停用后马上又启用，上一轮结束时会再走到这里）
    if (!running || timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      activeRound = runRound()
        .then(() => { lastScanErrorMessage = ''; })
        .catch((error) => {
          // 同一个扫描错误（如交换目录没有读取权限）只报一次
          const message = error && error.message ? error.message : String(error);
          if (message !== lastScanErrorMessage) {
            lastScanErrorMessage = message;
            onScanError(error);
          }
        })
        .finally(() => {
          activeRound = null;
          schedule();
        });
    }, intervalMs);
  }

  function start() {
    if (running) return false;
    running = true;
    lastRootAvailable = null;
    lastScanErrorMessage = '';
    schedule();
    return true;
  }

  // 返回的 Promise 在当前这一轮（含正在处理的任务）结束后完成。
  function stop() {
    running = false;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    return activeRound || Promise.resolve();
  }

  return Object.freeze({
    isRunning: () => running,
    isBusy: () => activeRound !== null,
    runRound,
    start,
    stop
  });
}

module.exports = { DEFAULT_INTERVAL_MS, createExchangeWatcher };
