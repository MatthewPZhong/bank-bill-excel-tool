'use strict';

// AI助手【聊天记录】窗口（v3.2.27，spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。
//   浮窗右键菜单打开的普通窗口（有标题栏、可缩放），只读显示本次运行内的全部问答。
//   - 内容只由主进程推送（assistant-history:event）：页面加载完成推一次快照，之后逐条推送变化；
//     页面自己不能发起任何调用（preload 只暴露订阅）。
//   - 再次打开时复用已有窗口并置前；AI助手销毁（主窗口关闭、应用退出）时一并销毁。
//   - 只显示自己的页面：不导航、不开新窗口。
//   - Electron 的 BrowserWindow 由调用方注入。

const CHANNEL = 'assistant-history:event';
const DEFAULT_SIZE = Object.freeze({ width: 560, height: 640 });
const MIN_SIZE = Object.freeze({ width: 360, height: 320 });
const TITLE = 'AI助手 · 聊天记录';

function isRect(value) {
  return Boolean(value)
    && [value.x, value.y, value.width, value.height].every(Number.isFinite)
    && value.width > 0
    && value.height > 0;
}

// 在给定工作区（浮窗所在的屏幕）居中；没有工作区时交给系统居中。
function computePlacement(workArea) {
  if (!isRect(workArea)) return { width: DEFAULT_SIZE.width, height: DEFAULT_SIZE.height, center: true };
  const width = Math.max(MIN_SIZE.width, Math.min(DEFAULT_SIZE.width, Math.floor(workArea.width)));
  const height = Math.max(MIN_SIZE.height, Math.min(DEFAULT_SIZE.height, Math.floor(workArea.height)));
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
    width,
    height
  };
}

function createHistoryWindow({ createBrowserWindow, htmlPath, preloadPath, getWorkArea, getSnapshot, onLoadFailed }) {
  let window = null;

  function isAlive() {
    return Boolean(window) && !window.isDestroyed();
  }

  function send(event) {
    if (!isAlive() || !window.webContents || window.webContents.isDestroyed()) return false;
    window.webContents.send(CHANNEL, event);
    return true;
  }

  function destroy() {
    const current = window;
    window = null;
    if (current && !current.isDestroyed()) current.destroy();
  }

  function pushSnapshot() {
    try {
      send({ type: 'snapshot', ...getSnapshot() });
    } catch (_error) {
      // 读不到记录时窗口保持空白，不影响其他功能
    }
  }

  function show() {
    if (isAlive()) {
      if (typeof window.isMinimized === 'function' && window.isMinimized()) window.restore();
      window.show();
      window.focus();
      return true;
    }
    const created = createBrowserWindow({
      ...computePlacement(typeof getWorkArea === 'function' ? getWorkArea() : null),
      minWidth: MIN_SIZE.width,
      minHeight: MIN_SIZE.height,
      title: TITLE,
      show: false,
      autoHideMenuBar: true,
      minimizable: true,
      maximizable: true,
      fullscreenable: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: preloadPath
      }
    });
    window = created;
    // Windows / Linux 上不挂应用菜单（只读窗口用不到）
    if (typeof created.removeMenu === 'function') created.removeMenu();
    created.once('ready-to-show', () => {
      if (created.isDestroyed()) return;
      created.show();
      created.focus();
    });
    created.on('closed', () => {
      if (window === created) window = null;
    });
    const failLoad = () => {
      if (window !== created) return;
      destroy();
      if (typeof onLoadFailed === 'function') onLoadFailed();
    };
    const contents = created.webContents;
    if (contents && typeof contents.on === 'function') {
      // 每次加载完成（含重新加载）推一次完整快照；之后的变化由调用方逐条推送
      contents.on('did-finish-load', () => {
        if (window === created) pushSnapshot();
      });
      contents.on('render-process-gone', (_event, details) => {
        if (details && details.reason === 'clean-exit') return;
        failLoad();
      });
      contents.on('will-navigate', (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
      });
    }
    if (contents && typeof contents.setWindowOpenHandler === 'function') {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    }
    Promise.resolve(created.loadFile(htmlPath)).catch(failLoad);
    return true;
  }

  return Object.freeze({
    destroy,
    isAlive,
    send,
    show
  });
}

module.exports = {
  CHANNEL,
  DEFAULT_SIZE,
  MIN_SIZE,
  TITLE,
  computePlacement,
  createHistoryWindow
};
