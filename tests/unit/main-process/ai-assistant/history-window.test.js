'use strict';

// v3.2.27 AI助手【聊天记录】窗口（spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）：
//   普通沙箱窗口，在浮窗所在屏幕居中；内容只由主进程推送；再次打开复用并置前；不导航、不开新窗口。

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CHANNEL, DEFAULT_SIZE, MIN_SIZE, TITLE, computePlacement, createHistoryWindow } = require('../../../../src/main-process/ai-assistant/history-window');

class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.destroyed = false;
    this.minimized = false;
    this.calls = [];
    this.loaded = null;
    this.loadResult = undefined;
    this.webContents = Object.assign(new EventEmitter(), {
      sent: [], destroyed: false, openHandler: null,
      isDestroyed: () => this.webContents.destroyed,
      send: (channel, payload) => this.webContents.sent.push([channel, payload]),
      setWindowOpenHandler: (handler) => { this.webContents.openHandler = handler; }
    });
  }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return this.minimized; }
  restore() { this.minimized = false; this.calls.push('restore'); }
  show() { this.calls.push('show'); }
  focus() { this.calls.push('focus'); }
  removeMenu() { this.calls.push('removeMenu'); }
  loadFile(file) { this.loaded = file; return this.loadResult; }
  destroy() { if (this.destroyed) return; this.destroyed = true; this.webContents.destroyed = true; this.emit('closed'); }
}

function createHarness({ workArea = { x: 1440, y: 0, width: 1920, height: 1040 }, snapshot = { entries: [], truncated: false }, loadResult } = {}) {
  const state = { windows: [], loadFailures: 0, snapshot, workArea };
  const historyWindow = createHistoryWindow({
    createBrowserWindow: (options) => {
      const window = new FakeWindow(options);
      window.loadResult = typeof loadResult === 'function' ? loadResult() : loadResult;
      state.windows.push(window);
      return window;
    },
    htmlPath: '/app/src/assistant/history.html',
    preloadPath: '/app/src/assistant/history-preload.js',
    getWorkArea: () => state.workArea,
    getSnapshot: () => (typeof state.snapshot === 'function' ? state.snapshot() : state.snapshot),
    onLoadFailed: () => { state.loadFailures += 1; }
  });
  return { historyWindow, state, current: () => state.windows.at(-1) };
}

test('常量：推送通道、默认与最小尺寸、标题', () => {
  assert.equal(CHANNEL, 'assistant-history:event');
  assert.deepEqual(DEFAULT_SIZE, { width: 560, height: 640 });
  assert.deepEqual(MIN_SIZE, { width: 360, height: 320 });
  assert.equal(TITLE, 'AI助手 · 聊天记录');
});

test('computePlacement：在给定工作区居中；工作区较小时收小但不小于最小尺寸；没有工作区交给系统居中', () => {
  assert.deepEqual(computePlacement({ x: 1440, y: 0, width: 1920, height: 1040 }), { x: 1440 + 680, y: 200, width: 560, height: 640 });
  // 比默认尺寸窄：按工作区宽度；比最小尺寸还矮：取最小尺寸，仍按中心对齐
  assert.deepEqual(computePlacement({ x: -1600, y: 100, width: 500, height: 300 }), { x: -1600, y: 100 - 10, width: 500, height: 320 });
  assert.deepEqual(computePlacement({ x: 0, y: 0, width: 300, height: 1000 }), { x: -30, y: 180, width: 360, height: 640 });
  for (const area of [null, undefined, {}, { x: 0, y: 0, width: 0, height: 100 }, { x: NaN, y: 0, width: 100, height: 100 }]) {
    assert.deepEqual(computePlacement(area), { width: 560, height: 640, center: true }, JSON.stringify(area));
  }
});

test('打开：沙箱普通窗口，不挂菜单，就绪后显示并置前；加载完成时推一次完整快照', () => {
  const snapshot = { entries: [{ id: 1, conversationId: 1, question: 'q', answer: 'a', status: 'completed' }], truncated: true };
  const { historyWindow, current } = createHarness({ snapshot });
  assert.equal(historyWindow.isAlive(), false);
  assert.equal(historyWindow.send({ type: 'upsert' }), false, '没打开时不推送');
  assert.equal(historyWindow.show(), true);
  const window = current();
  const options = window.options;
  assert.deepEqual([options.x, options.y, options.width, options.height], [2120, 200, 560, 640]);
  assert.deepEqual([options.minWidth, options.minHeight, options.title, options.show, options.fullscreenable], [360, 320, TITLE, false, false]);
  assert.equal(options.frame, undefined, '有系统标题栏');
  assert.deepEqual(options.webPreferences, { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: '/app/src/assistant/history-preload.js' });
  assert.equal(window.loaded, '/app/src/assistant/history.html');
  assert.deepEqual(window.calls, ['removeMenu']);
  window.emit('ready-to-show');
  assert.deepEqual(window.calls, ['removeMenu', 'show', 'focus']);
  window.webContents.emit('did-finish-load');
  assert.deepEqual(window.webContents.sent, [[CHANNEL, { type: 'snapshot', ...snapshot }]]);
  assert.equal(historyWindow.send({ type: 'upsert', entry: { id: 2 } }), true);
  assert.deepEqual(window.webContents.sent.at(-1), [CHANNEL, { type: 'upsert', entry: { id: 2 } }]);
});

test('再次打开：复用已有窗口，最小化时先还原，再显示并置前', () => {
  const { historyWindow, state, current } = createHarness();
  historyWindow.show();
  const window = current();
  window.minimized = true;
  historyWindow.show();
  assert.equal(state.windows.length, 1);
  assert.deepEqual(window.calls, ['removeMenu', 'restore', 'show', 'focus']);
  historyWindow.show();
  assert.deepEqual(window.calls.slice(-2), ['show', 'focus']);
});

test('用户关掉窗口后再打开会新建；destroy 可重复调用', () => {
  const { historyWindow, state, current } = createHarness();
  historyWindow.show();
  current().destroy();
  assert.equal(historyWindow.isAlive(), false);
  historyWindow.show();
  assert.equal(state.windows.length, 2);
  historyWindow.destroy();
  assert.equal(current().isDestroyed(), true);
  assert.doesNotThrow(() => historyWindow.destroy());
});

test('页面进程异常结束或加载失败：销毁窗口并告知调用方；正常退出不算；读不到快照时不推送也不出错', async () => {
  const crashed = createHarness();
  crashed.historyWindow.show();
  const window = crashed.current();
  window.webContents.emit('render-process-gone', {}, { reason: 'clean-exit' });
  assert.equal(crashed.historyWindow.isAlive(), true);
  window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual([crashed.historyWindow.isAlive(), crashed.state.loadFailures], [false, 1]);
  window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(crashed.state.loadFailures, 1, '已销毁的旧窗口迟到的事件不再处理');

  const failing = createHarness({ loadResult: () => Promise.reject(new Error('ERR_FILE_NOT_FOUND')) });
  failing.historyWindow.show();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([failing.historyWindow.isAlive(), failing.state.loadFailures], [false, 1]);

  const noSnapshot = createHarness({ snapshot: () => { throw new Error('boom'); } });
  noSnapshot.historyWindow.show();
  assert.doesNotThrow(() => noSnapshot.current().webContents.emit('did-finish-load'));
  assert.deepEqual(noSnapshot.current().webContents.sent, []);
});

test('只显示自己的页面：导航被拦下，打开新窗口一律拒绝', () => {
  const { historyWindow, current } = createHarness();
  historyWindow.show();
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  current().webContents.emit('will-navigate', event, 'https://example.com/');
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(current().webContents.openHandler({ url: 'https://example.com/' }), { action: 'deny' });
});
