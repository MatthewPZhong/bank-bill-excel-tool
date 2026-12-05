(function initPositionReconciliationRenderer(global) {
  'use strict';

  // v3.2.26：平盘对账后端已清空，等待重做。这里只保留主面板占位：按钮提示后续开放，进入页面不访问 Main。
  //   重做时在本文件上扩展（changes/v3.2.26/feat/position-backend-reset/spec.md）。
  const OWNER = 'position-reconciliation-process';
  const PLACEHOLDER_BUTTONS = Object.freeze([
    ['positionReconciliationRunBtn', '开始运行'],
    ['positionReconciliationTableManagerBtn', '对账数据管理'],
    ['positionReconciliationLinkedTableManagerBtn', '链接表管理'],
    ['positionReconciliationConfigBtn', '对账配置管理'],
    ['positionReconciliationExportBtn', '结果确认']
  ]);

  function createPositionReconciliationUI({
    panel,
    createAlertDialog,
    modalHost,
    modalBridge
  }) {
    if (!panel || !modalHost || !modalBridge) throw new TypeError('平盘控制器缺少面板或弹窗宿主');
    let active = false;
    let bound = false;
    let disposed = false;
    const modalHandles = new Set();
    const listeners = [];

    function showComingSoon(featureName) {
      if (!active || disposed) return;
      const opened = modalBridge.openModal(() => createAlertDialog(
        `「${featureName}」功能将在后续版本开放，敬请期待。`,
        { skipLogReport: true }
      ), { owner: OWNER });
      if (opened?.handle) modalHandles.add(opened.handle);
    }

    function bindEvents() {
      if (bound || disposed) return;
      bound = true;
      for (const [id, featureName] of PLACEHOLDER_BUTTONS) {
        const button = panel.querySelector('#' + id);
        if (!button) continue;
        const listener = () => showComingSoon(featureName);
        button.addEventListener('click', listener);
        listeners.push(() => button.removeEventListener('click', listener));
      }
    }

    function enter() {
      if (disposed) return { status: 'stale' };
      active = true;
      bindEvents();
      return { status: 'ready' };
    }

    function leave() {
      const closed = modalHost.closeOwner(OWNER, 'navigation');
      if (closed?.status === 'blocked') return { status: 'blocked' };
      active = false;
      return { status: 'left' };
    }

    function invalidate() { return Promise.resolve(null); }

    function dispose() {
      if (disposed) return;
      active = false;
      disposed = true;
      for (const handle of modalHandles) if (handle.isOpen()) handle.dispose();
      modalHandles.clear();
      for (const remove of listeners.splice(0)) remove();
    }

    return Object.freeze({ enter, leave, invalidate, dispose });
  }

  global.__positionReconciliation = { createPositionReconciliationUI };
}(window));
