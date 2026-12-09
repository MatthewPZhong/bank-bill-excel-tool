'use strict';

// 设置 → 通用设置（v3.2.26，spec：changes/v3.2.26/feat/ai-assistant-floating-window/spec.md §4.1、§4.2）。
//   「开启应用后台」：托盘图标 + 点主窗口 × 隐藏到托盘；「开机自启动」：系统登录项。
//   - 构造时不调用 Electron；托盘在应用启动完成后由 start() 创建。
//   - runtimeAllowed 为假（预览截图、启动测量、打包 canary）时不建托盘、不写登录项。
//   - 关闭后台时先通知 AI助手 关闭（AI助手 以后台开启为前提），再销毁托盘。

const { createTrayController } = require('./tray-controller');
const { shouldHideMainWindowOnClose } = require('./close-policy');

const BACKGROUND_ENABLED_SETTING = 'general_background_enabled';

function createAppBackground({
  database,
  loginItem,
  runtimeAllowed,
  argv,
  trayOptions,
  getAssistantMenuState,
  onOpenMainWindow,
  onToggleAssistant,
  onQuit,
  onBackgroundDisabled,
  getBackgroundDisabledWrites,
  appendActivityLogEntry
}) {
  const isRuntimeAllowed = () => (typeof runtimeAllowed === 'function' ? runtimeAllowed() === true : runtimeAllowed === true);
  const tray = createTrayController({
    ...trayOptions,
    getAssistantMenuState,
    onOpenMainWindow,
    onToggleAssistant,
    onQuit
  });

  function log(level, message, error) {
    if (typeof appendActivityLogEntry !== 'function') return;
    try {
      appendActivityLogEntry({
        level,
        source: 'main',
        domain: 'app-background',
        message,
        details: error ? [error && error.message ? error.message : String(error)] : []
      });
    } catch (_logError) {
      // 留痕失败不影响后台能力本身
    }
  }

  // 缺省视为开启（spec §3.1 第 1 条）；只有明确存了 '0' 才是关闭。
  function isBackgroundEnabled() {
    return database.getSetting(BACKGROUND_ENABLED_SETTING) !== '0';
  }

  function readLoginItemState() {
    if (!isRuntimeAllowed()) return { supported: false, enabled: false, reason: '当前运行方式不支持开机自启动' };
    try {
      return loginItem.getState();
    } catch (error) {
      log('warning', '读取开机自启动状态失败', error);
      return { supported: false, enabled: false, reason: '读取开机自启动状态失败' };
    }
  }

  function getSettings() {
    const login = readLoginItemState();
    return {
      status: 'success',
      backgroundEnabled: isBackgroundEnabled(),
      trayActive: tray.isAlive(),
      launchAtLogin: login.enabled,
      launchAtLoginSupported: login.supported,
      launchAtLoginReason: login.reason || ''
    };
  }

  function createTrayIfNeeded() {
    if (!isRuntimeAllowed()) return false;
    try {
      if (tray.create()) return true;
      // 没有可用的图标文件：不建空白托盘，留一条记录便于排查
      log('warning', '托盘图标创建失败', new Error('应用图标文件无法读取'));
      return false;
    } catch (error) {
      log('warning', '托盘图标创建失败', error);
      return false;
    }
  }

  // 应用启动完成后调用；返回托盘是否就绪。
  function start() {
    if (!isRuntimeAllowed()) return false;
    let enabled = false;
    try {
      enabled = isBackgroundEnabled();
    } catch (error) {
      log('warning', '读取「开启应用后台」设置失败', error);
      return false;
    }
    if (!enabled) return false;
    return createTrayIfNeeded();
  }

  function fail(message) {
    return { ...getSettings(), status: 'error', message };
  }

  async function setBackgroundEnabled(enabled) {
    const wanted = enabled === true;
    if (!wanted) {
      // AI助手 以后台开启为前提，随后台一并关闭：两个开关同一事务提交，写不进去就都保持原状；
      //   提交成功后才收起浮窗、撤掉托盘（先动窗口再写库，写库失败会留下「仍勾选却没有浮窗」）。
      const companion = typeof getBackgroundDisabledWrites === 'function' ? getBackgroundDisabledWrites() : [];
      if (Array.isArray(companion) && companion.length) {
        database.setSettings([[BACKGROUND_ENABLED_SETTING, '0'], ...companion]);
      } else {
        database.setSetting(BACKGROUND_ENABLED_SETTING, '0');
      }
      // 设置已生效：收尾出错只记录，不再回头（托盘必须撤掉，否则点 × 仍会隐藏到一个「已关闭」的后台）
      if (typeof onBackgroundDisabled === 'function') {
        try {
          await onBackgroundDisabled();
        } catch (error) {
          log('warning', '关闭应用后台后的收尾未全部完成', error);
        }
      }
      tray.destroy();
      return getSettings();
    }
    const trayWasAlive = tray.isAlive();
    if (isRuntimeAllowed() && !createTrayIfNeeded()) {
      return fail('托盘图标创建失败，未开启应用后台');
    }
    try {
      database.setSetting(BACKGROUND_ENABLED_SETTING, '1');
    } catch (error) {
      // 只收回这次新建的托盘；调用前就在的托盘说明后台本来就是开启的
      if (!trayWasAlive) tray.destroy();
      throw error;
    }
    return getSettings();
  }

  function setLaunchAtLogin(enabled) {
    if (!isRuntimeAllowed()) return fail('当前运行方式不支持开机自启动');
    const result = loginItem.setEnabled(enabled === true);
    if (!result.supported) return fail(result.reason || '当前不支持开机自启动');
    if (result.enabled !== (enabled === true)) return fail('系统未接受开机自启动的设置');
    return getSettings();
  }

  // 由开机自启动拉起且后台已开启时，主窗口不显示，静默进托盘（spec 假设 A1）。
  function shouldShowMainWindowAtStartup() {
    if (!isRuntimeAllowed()) return true;
    try {
      if (!loginItem.wasLaunchedAtLogin(argv)) return true;
      return !isBackgroundEnabled();
    } catch (_error) {
      return true;
    }
  }

  function shouldHideOnClose(quitState) {
    return shouldHideMainWindowOnClose({ ...quitState, trayAlive: tray.isAlive() });
  }

  function dispose() {
    try {
      tray.destroy();
    } catch (error) {
      log('warning', '托盘图标销毁失败', error);
    }
  }

  return Object.freeze({
    dispose,
    getSettings,
    isBackgroundEnabled,
    isTrayAlive: () => tray.isAlive(),
    refreshTrayMenu: () => tray.refreshMenu(),
    setBackgroundEnabled,
    setLaunchAtLogin,
    shouldHideOnClose,
    shouldShowMainWindowAtStartup,
    start
  });
}

module.exports = {
  BACKGROUND_ENABLED_SETTING,
  createAppBackground
};
