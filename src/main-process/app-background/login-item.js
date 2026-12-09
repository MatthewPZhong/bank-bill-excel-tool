'use strict';

// 设置 → 通用设置「开机自启动」（v3.2.26）。
//   - 状态以系统登记为准，不另存数据库；只在用户勾选时写入。
//   - 安装版登记当前可执行文件；便携版每次运行都解压到临时目录，登记的是便携 exe 本身
//     （PORTABLE_EXECUTABLE_FILE）；开发版登记的会是 electron 本体，因此不支持。
//   - 登记时带上 BACKGROUND_LAUNCH_ARGUMENT，启动时据此判断是否由开机自启动拉起。

const BACKGROUND_LAUNCH_ARGUMENT = '--background-launch';

function createLoginItem({ app, getDistribution, env, execPath, platform }) {
  const source = env || {};

  function resolveTarget() {
    const distribution = getDistribution();
    if (distribution === 'development') {
      return { supported: false, reason: '开发版不支持开机自启动' };
    }
    if (platform === 'darwin') {
      return { supported: true, query: {}, extra: {} };
    }
    if (platform !== 'win32') {
      return { supported: false, reason: '当前系统不支持开机自启动' };
    }
    if (distribution === 'portable') {
      const portablePath = String(source.PORTABLE_EXECUTABLE_FILE || '').trim();
      if (!portablePath) return { supported: false, reason: '未能确定便携版程序的位置' };
      const query = { path: portablePath, args: [BACKGROUND_LAUNCH_ARGUMENT] };
      return { supported: true, query, extra: {} };
    }
    const query = { path: execPath, args: [BACKGROUND_LAUNCH_ARGUMENT] };
    return { supported: true, query, extra: {} };
  }

  function getState() {
    const target = resolveTarget();
    if (!target.supported) return { supported: false, enabled: false, reason: target.reason };
    const current = app.getLoginItemSettings(target.query);
    return { supported: true, enabled: Boolean(current && current.openAtLogin), reason: '' };
  }

  function setEnabled(enabled) {
    const target = resolveTarget();
    if (!target.supported) return { supported: false, enabled: false, reason: target.reason };
    app.setLoginItemSettings({ ...target.query, ...target.extra, openAtLogin: enabled === true });
    return getState();
  }

  // 是否由开机自启动拉起：Windows 看登记时带的参数；macOS 不支持传参，看系统给的标记。
  function wasLaunchedAtLogin(argv) {
    if (Array.isArray(argv) && argv.includes(BACKGROUND_LAUNCH_ARGUMENT)) return true;
    if (platform !== 'darwin' || getDistribution() === 'development') return false;
    try {
      const current = app.getLoginItemSettings();
      return Boolean(current && current.wasOpenedAtLogin);
    } catch (_error) {
      return false;
    }
  }

  return Object.freeze({ getState, setEnabled, wasLaunchedAtLogin });
}

module.exports = {
  BACKGROUND_LAUNCH_ARGUMENT,
  createLoginItem
};
