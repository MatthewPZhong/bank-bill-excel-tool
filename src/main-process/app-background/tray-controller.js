'use strict';

// 托盘图标（v3.2.26，spec §4.2）：应用自身图标；双击弹出主窗口；
//   右键菜单「打开主窗口」「AI助手」（勾选项）「退出」。
//   Electron 的 Tray / Menu 由调用方注入，本文件不直接依赖 electron。

const MAC_TRAY_ICON_SIZE = 18;

function createTrayController({
  createTray,
  buildMenu,
  loadIcon,
  platform,
  tooltip,
  getAssistantMenuState,
  onOpenMainWindow,
  onToggleAssistant,
  onQuit
}) {
  let tray = null;

  function isAlive() {
    return Boolean(tray) && !(typeof tray.isDestroyed === 'function' && tray.isDestroyed());
  }

  function resolveIcon() {
    const icon = typeof loadIcon === 'function' ? loadIcon() : undefined;
    if (!icon) return null;
    // macOS 菜单栏图标要小尺寸，否则会撑满菜单栏
    if (platform === 'darwin' && typeof icon.resize === 'function') {
      return icon.resize({ width: MAC_TRAY_ICON_SIZE, height: MAC_TRAY_ICON_SIZE });
    }
    return icon;
  }

  function buildTemplate() {
    const assistant = (typeof getAssistantMenuState === 'function' && getAssistantMenuState()) || {};
    return [
      { label: '打开主窗口', click: () => onOpenMainWindow() },
      {
        label: 'AI助手',
        type: 'checkbox',
        checked: assistant.checked === true,
        enabled: assistant.available !== false,
        click: (item) => onToggleAssistant(Boolean(item && item.checked))
      },
      { type: 'separator' },
      { label: '退出', click: () => onQuit() }
    ];
  }

  function refreshMenu() {
    if (!isAlive()) return false;
    tray.setContextMenu(buildMenu(buildTemplate()));
    return true;
  }

  // 返回是否建成；没有图标时不建（空图标的托盘在 Windows 上是一块看不见的空白）。
  function create() {
    if (isAlive()) return true;
    const icon = resolveIcon();
    if (!icon) return false;
    tray = createTray(icon);
    try {
      if (tooltip && typeof tray.setToolTip === 'function') tray.setToolTip(tooltip);
      if (typeof tray.on === 'function') tray.on('double-click', () => onOpenMainWindow());
      refreshMenu();
    } catch (error) {
      // 菜单没装上的托盘没有「退出」入口：不留半成品，按创建失败处理
      destroy();
      throw error;
    }
    return true;
  }

  function destroy() {
    const current = tray;
    tray = null;
    if (!current) return;
    if (typeof current.isDestroyed === 'function' && current.isDestroyed()) return;
    if (typeof current.destroy === 'function') current.destroy();
  }

  return Object.freeze({ buildTemplate, create, destroy, isAlive, refreshMenu });
}

module.exports = {
  createTrayController
};
