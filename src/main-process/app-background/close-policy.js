'use strict';

// 设置 → 通用设置「开启应用后台」（v3.2.26，spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §4.2）。
//   点主窗口 × 时是隐藏到托盘还是照常关闭。
//   - 以托盘是否存活为准，不看设置值：托盘没建出来时隐藏窗口会让用户找不回应用。
//   - 退出流程已放行（quitPreparationComplete / normalQuitContinuation）后不再拦截，
//     否则退出清理做完、服务已停，窗口却还藏在后台。

function shouldHideMainWindowOnClose({ trayAlive, quitPreparationComplete, normalQuitContinuation } = {}) {
  return trayAlive === true
    && quitPreparationComplete !== true
    && normalQuitContinuation !== true;
}

// 后台常驻能力（托盘、浮窗、自启动登记）在这些运行方式下一律不启用：
//   打包 canary、预览截图、启动测量——它们靠关闭主窗口结束进程，隐藏到托盘会让它们超时。
function isBackgroundRuntimeAllowed({ packagedRuntimeModeSelected, env } = {}) {
  const source = env || {};
  if (packagedRuntimeModeSelected === true) return false;
  if (source.APP_CAPTURE_PATH) return false;
  if (source.APP_STARTUP_MEASURE_AUTO_QUIT === '1') return false;
  if (source.APP_STARTUP_METRICS_PATH) return false;
  return true;
}

module.exports = {
  isBackgroundRuntimeAllowed,
  shouldHideMainWindowOnClose
};
