'use strict';

// AI助手浮窗窗口（v3.2.26，spec §4.4）：透明、无边框、置顶、不进任务栏的第二个窗口。
//   - 窗口矩形只由 float-geometry 的纯函数决定；状态切换时一次性 setBounds，动画在页面内用 CSS 做。
//   - 圆点位置（anchor）是唯一被记忆的量：拖动结束时保存；回复区上移不改它。
//   - 深色模式调度会给所有窗口刷背景色，透明窗口不能被刷，因此屏蔽本实例的 setBackgroundColor。
//   - 系统关窗（Alt+F4 等）不销毁窗口，只让页面缩回圆点；应用进入退出流程后不拦。销毁只走 destroy()。
//   - 右键弹出调用方给的菜单（v3.2.27：聊天记录 / 关闭）；页面不能被导航走（拖入链接、打开新窗口一律拦下）。
//   - Electron 的 BrowserWindow / screen / 菜单弹出由调用方注入。

const { computeBounds, maxReplyHeight, resolveAnchor, clampAnchor, findWorkAreaFor, MODES, SHADOW_MARGIN, REPLY_GAP } = require('./float-geometry');

function createFloatWindow({
  createBrowserWindow,
  screen,
  htmlPath,
  preloadPath,
  platform,
  getSizes,
  getSavedPosition,
  savePosition,
  isQuitting,
  onLoadFailed,
  onPageLoaded,
  onClosed,
  // 右键菜单：contextMenu() 给出菜单模板，popupMenu(template, window) 在浮窗上弹出（Electron Menu）
  contextMenu,
  popupMenu
}) {
  let window = null;
  let anchor = null;
  let workArea = null;
  let mode = 'dot';
  let replyHeight = 0;
  let dragOrigin = null;
  let displayListener = null;

  function isAlive() {
    return Boolean(window) && !window.isDestroyed();
  }

  function workAreas() {
    return screen.getAllDisplays().map((display) => display.workArea);
  }

  function resolvePlacement(saved) {
    const sizes = getSizes();
    const resolved = resolveAnchor({
      saved,
      dotDiameter: sizes.dotDiameter,
      workAreas: workAreas(),
      primaryWorkArea: screen.getPrimaryDisplay().workArea
    });
    anchor = resolved.anchor;
    workArea = resolved.workArea;
  }

  function currentLayout() {
    const sizes = getSizes();
    return computeBounds({
      anchor,
      mode,
      dotDiameter: sizes.dotDiameter,
      capsuleWidth: sizes.capsuleWidth,
      replyHeight,
      workArea
    });
  }

  function layoutEvent(direction) {
    const sizes = getSizes();
    return {
      type: 'layout',
      mode,
      direction,
      dotDiameter: sizes.dotDiameter,
      capsuleWidth: sizes.capsuleWidth,
      // 设置的对话框高度，与所在屏幕放得下的最大高度：页面取两者较小的那个
      replyHeight: sizes.replyHeight,
      maxReplyHeight: Math.max(sizes.dotDiameter, maxReplyHeight(workArea, sizes.dotDiameter)),
      shadowMargin: SHADOW_MARGIN,
      replyGap: REPLY_GAP
    };
  }

  function send(event) {
    if (!isAlive() || window.webContents.isDestroyed()) return false;
    window.webContents.send('assistant-window:event', event);
    return true;
  }

  function applyBounds({ notify }) {
    if (!isAlive()) return null;
    const layout = currentLayout();
    window.setBounds(layout.bounds);
    if (notify) send(layoutEvent(layout.direction));
    return layout;
  }

  function show() {
    if (isAlive()) {
      window.showInactive();
      return true;
    }
    mode = 'dot';
    replyHeight = 0;
    resolvePlacement(getSavedPosition());
    const layout = currentLayout();
    window = createBrowserWindow({
      ...layout.bounds,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: preloadPath
      }
    });
    // 透明窗口不能被深色模式调度刷上底色
    window.setBackgroundColor = () => {};
    if (platform === 'darwin' && typeof window.setVisibleOnAllWorkspaces === 'function') {
      window.setVisibleOnAllWorkspaces(true);
    }
    const created = window;
    created.once('ready-to-show', () => {
      if (!created.isDestroyed()) created.showInactive();
    });
    // 用户对浮窗按系统关窗快捷键：不关窗口（否则设置与托盘仍显示已启用，桌面上却没有圆点），只缩回圆点。
    created.on('close', (event) => {
      if (window !== created) return;
      if (typeof isQuitting === 'function' && isQuitting()) return;
      event.preventDefault();
      send({ type: 'collapse' });
    });
    created.on('closed', () => {
      if (window === created) window = null;
      dragOrigin = null;
      if (typeof onClosed === 'function') onClosed();
    });
    // 页面没加载出来的窗口是一块看不见、点不到的透明区域：销毁并告知调用方
    const failLoad = (reason) => {
      if (window !== created) return;
      destroy();
      if (typeof onLoadFailed === 'function') onLoadFailed(reason === 'crashed' ? 'crashed' : 'load-failed');
    };
    // 页面进程崩溃或被系统结束后，窗口还在但不再响应：按页面没加载出来处理
    if (created.webContents && typeof created.webContents.on === 'function') {
      created.webContents.on('render-process-gone', (_event, details) => {
        if (details && details.reason === 'clean-exit') return;
        failLoad('crashed');
      });
      // 右键：弹出调用方给的菜单，不出现浏览器自带的菜单
      created.webContents.on('context-menu', (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (window !== created || typeof contextMenu !== 'function' || typeof popupMenu !== 'function') return;
        try {
          const template = contextMenu();
          if (Array.isArray(template) && template.length) popupMenu(template, created);
        } catch (_error) {
          // 菜单弹不出来不影响浮窗
        }
      });
      // 浮窗只显示自己的页面：拖进来的链接 / 文件、页面里的跳转一律不导航
      created.webContents.on('will-navigate', (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
      });
    }
    if (created.webContents && typeof created.webContents.setWindowOpenHandler === 'function') {
      created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    }
    // 页面每次加载完成（含同一窗口内重新加载）都从圆点开始：窗口收回圆点大小，主动下发尺寸与配置，
    //   并告知调用方——重新加载后的页面是空白对话，主进程里的对话也要跟着清掉。
    if (created.webContents && typeof created.webContents.on === 'function') {
      created.webContents.on('did-finish-load', () => {
        if (window !== created) return;
        mode = 'dot';
        replyHeight = 0;
        dragOrigin = null;
        applyBounds({ notify: true });
        if (typeof onPageLoaded === 'function') onPageLoaded();
      });
    }
    Promise.resolve(created.loadFile(htmlPath)).catch(() => failLoad('load-failed'));
    if (!displayListener && typeof screen.on === 'function') {
      displayListener = () => {
        if (!isAlive()) return;
        resolvePlacement(anchor);
        applyBounds({ notify: true });
      };
      screen.on('display-removed', displayListener);
      screen.on('display-metrics-changed', displayListener);
    }
    return true;
  }

  function destroy() {
    if (displayListener && typeof screen.removeListener === 'function') {
      screen.removeListener('display-removed', displayListener);
      screen.removeListener('display-metrics-changed', displayListener);
    }
    displayListener = null;
    const current = window;
    window = null;
    if (current && !current.isDestroyed()) current.destroy();
  }

  // 页面请求切换形态 / 调整回复区高度。
  function applyLayout(request) {
    if (!isAlive()) return false;
    const wantedMode = request && MODES.includes(request.mode) ? request.mode : null;
    if (!wantedMode) return false;
    const modeChanged = wantedMode !== mode;
    mode = wantedMode;
    replyHeight = mode === 'reply' ? Math.max(0, Math.round(Number(request.replyHeight) || 0)) : 0;
    applyBounds({ notify: modeChanged });
    return true;
  }

  // 拖动：dx / dy 是相对按下那一刻的总位移。
  function drag(request) {
    if (!isAlive() || !request) return false;
    const sizes = getSizes();
    if (request.phase === 'start') {
      dragOrigin = { ...anchor };
      return true;
    }
    if (!dragOrigin) return false;
    const dx = Number(request.dx);
    const dy = Number(request.dy);
    if (Number.isFinite(dx) && Number.isFinite(dy)) {
      const moved = { x: Math.round(dragOrigin.x + dx), y: Math.round(dragOrigin.y + dy) };
      const area = findWorkAreaFor(moved, sizes.dotDiameter, workAreas()) || workArea;
      workArea = area;
      anchor = clampAnchor(moved, sizes.dotDiameter, area);
    }
    if (request.phase === 'end') {
      dragOrigin = null;
      savePosition({ ...anchor });
      applyBounds({ notify: true });
      return true;
    }
    applyBounds({ notify: false });
    return true;
  }

  // 设置里改了直径 / 宽度后重新摆放。
  function refresh() {
    if (!isAlive()) return false;
    resolvePlacement(anchor);
    applyBounds({ notify: true });
    return true;
  }

  function describe() {
    const layout = currentLayout();
    return layoutEvent(layout.direction);
  }

  // 圆点所在屏幕的工作区（聊天记录窗口据此居中）；浮窗没显示时为 null。
  function currentWorkArea() {
    return isAlive() && workArea ? { ...workArea } : null;
  }

  return Object.freeze({
    applyLayout,
    describe,
    destroy,
    drag,
    isAlive,
    isSender: (sender) => isAlive() && sender === window.webContents,
    refresh,
    send,
    show,
    workArea: currentWorkArea
  });
}

module.exports = {
  createFloatWindow
};
