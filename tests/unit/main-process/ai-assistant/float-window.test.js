'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createFloatWindow } = require('../../../../src/main-process/ai-assistant/float-window');

const PRIMARY = { x: 0, y: 0, width: 1440, height: 860 };
const SECOND = { x: 1440, y: 0, width: 1920, height: 1040 };

class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
    this.destroyed = false;
    this.shown = 0;
    this.loaded = null;
    this.backgroundColors = [];
    this.allWorkspaces = null;
    this.webContents = Object.assign(new EventEmitter(), {
      sent: [], destroyed: false, isDestroyed: () => this.webContents.destroyed, send: (channel, payload) => this.webContents.sent.push([channel, payload]),
      openHandler: null, setWindowOpenHandler: (handler) => { this.webContents.openHandler = handler; }
    });
  }
  isDestroyed() { return this.destroyed; }
  setBounds(bounds) { this.bounds = { ...bounds }; }
  showInactive() { this.shown += 1; }
  loadFile(file) { this.loaded = file; return this.loadResult; }
  // 模拟系统关窗（Alt+F4、应用退出时逐个关窗）：close 可被拦下，未拦下才真正关闭
  requestClose() {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    this.emit('close', event);
    if (!event.defaultPrevented) this.destroy();
    return !event.defaultPrevented;
  }
  setBackgroundColor(color) { this.backgroundColors.push(color); }
  setVisibleOnAllWorkspaces(value) { this.allWorkspaces = value; }
  destroy() { if (this.destroyed) return; this.destroyed = true; this.webContents.destroyed = true; this.emit('closed'); }
}

function createHarness({
  saved = null, displays = [PRIMARY], sizes = { dotDiameter: 48, capsuleWidth: 420, replyHeight: 320 }, platform = 'win32', loadResult,
  contextMenu = () => [{ label: '聊天记录' }, { label: '关闭' }]
} = {}) {
  const screen = new EventEmitter();
  const state = { displays, sizes: { ...sizes }, saved, savedCalls: [], closed: 0, windows: [], quitting: false, loadFailures: 0, pageLoads: 0, popups: [] };
  screen.getAllDisplays = () => state.displays.map((workArea) => ({ workArea }));
  screen.getPrimaryDisplay = () => ({ workArea: state.displays[0] });
  const floatWindow = createFloatWindow({
    createBrowserWindow: (options) => {
      const created = new FakeWindow(options);
      created.loadResult = typeof loadResult === 'function' ? loadResult() : loadResult;
      state.windows.push(created);
      return created;
    },
    screen,
    htmlPath: '/app/src/assistant/assistant.html',
    preloadPath: '/app/src/assistant/preload.js',
    platform,
    getSizes: () => state.sizes,
    getSavedPosition: () => state.saved,
    savePosition: (position) => { state.savedCalls.push(position); state.saved = position; },
    isQuitting: () => state.quitting,
    onLoadFailed: () => { state.loadFailures += 1; },
    onPageLoaded: () => { state.pageLoads += 1; },
    onClosed: () => { state.closed += 1; },
    contextMenu,
    popupMenu: (template, window) => { state.popups.push({ template, window }); }
  });
  return { floatWindow, screen, state, current: () => state.windows.at(-1) };
}

const layoutEvents = (window) => window.webContents.sent.filter(([, payload]) => payload.type === 'layout').map(([, payload]) => payload);

test('首次显示：透明、无边框、置顶、不进任务栏的沙箱窗口，圆点在主屏工作区右下角', () => {
  const { floatWindow, current } = createHarness();
  assert.equal(floatWindow.isAlive(), false);
  assert.equal(floatWindow.show(), true);
  const window = current();
  const options = window.options;
  assert.deepEqual(
    [options.frame, options.transparent, options.alwaysOnTop, options.skipTaskbar, options.resizable, options.show, options.hasShadow],
    [false, true, true, true, false, false, false]
  );
  assert.deepEqual(options.webPreferences, { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: '/app/src/assistant/preload.js' });
  assert.equal(window.loaded, '/app/src/assistant/assistant.html');
  // 圆点 48，距工作区右、下各 24；窗口四周另留 12 给阴影
  assert.deepEqual(window.bounds, { x: 1440 - 24 - 48 - 12, y: 860 - 24 - 48 - 12, width: 72, height: 72 });
  assert.equal(window.shown, 0, '页面就绪前不显示');
  window.emit('ready-to-show');
  assert.equal(window.shown, 1);
  assert.equal(floatWindow.isAlive(), true);
  // 已存在时再次显示不重复建窗
  floatWindow.show();
  assert.equal(window.shown, 2);
});

test('深色模式给所有窗口刷底色时，透明浮窗不被刷', () => {
  const { floatWindow, current } = createHarness();
  floatWindow.show();
  current().setBackgroundColor('#1f1f1f');
  assert.deepEqual(current().backgroundColors, []);
});

test('macOS 上在所有桌面可见；其他平台不调用', () => {
  const mac = createHarness({ platform: 'darwin' });
  mac.floatWindow.show();
  assert.equal(mac.current().allWorkspaces, true);
  const win = createHarness({ platform: 'win32' });
  win.floatWindow.show();
  assert.equal(win.current().allWorkspaces, null);
});

test('记忆的位置仍在某块屏幕内就沿用；所在屏幕已不存在时回到主屏右下角', () => {
  const remembered = createHarness({ saved: { x: 2000, y: 300 }, displays: [PRIMARY, SECOND] });
  remembered.floatWindow.show();
  assert.deepEqual(remembered.current().bounds, { x: 2000 - 12, y: 300 - 12, width: 72, height: 72 });
  const gone = createHarness({ saved: { x: 2000, y: 300 }, displays: [PRIMARY] });
  gone.floatWindow.show();
  assert.deepEqual(gone.current().bounds, { x: 1356, y: 776, width: 72, height: 72 });
  const broken = createHarness({ saved: { x: 'abc' } });
  broken.floatWindow.show();
  assert.deepEqual(broken.current().bounds, { x: 1356, y: 776, width: 72, height: 72 });
});

test('展开为胶囊：靠右时向左延伸，圆点右缘不动；形态变化时把尺寸与方向告诉页面', () => {
  const { floatWindow, current } = createHarness();
  floatWindow.show();
  const window = current();
  const dotRight = window.bounds.x + window.bounds.width;
  assert.equal(floatWindow.applyLayout({ mode: 'capsule' }), true);
  assert.equal(window.bounds.width, 420 + 24);
  assert.equal(window.bounds.height, 72);
  assert.equal(window.bounds.x + window.bounds.width, dotRight);
  // 设置的对话框高度与所在屏幕放得下的最大高度（工作区高 − 圆点 − 间隔）一起告诉页面
  assert.deepEqual(layoutEvents(window), [{
    type: 'layout', mode: 'capsule', direction: 'left', dotDiameter: 48, capsuleWidth: 420,
    replyHeight: 320, maxReplyHeight: 860 - 48 - 8, shadowMargin: 12, replyGap: 8
  }]);
  // 靠左时向右延伸，圆点左缘不动
  const left = createHarness({ saved: { x: 100, y: 400 } });
  left.floatWindow.show();
  left.floatWindow.applyLayout({ mode: 'capsule' });
  assert.equal(left.current().bounds.x, 100 - 12);
  assert.equal(layoutEvents(left.current())[0].direction, 'right');
});

test('回复区：按页面报的高度向下延伸，同一形态下只调高度时不重复通知；下方不够时整体上移', () => {
  const { floatWindow, current } = createHarness({ saved: { x: 1000, y: 200 } });
  floatWindow.show();
  const window = current();
  floatWindow.applyLayout({ mode: 'capsule' });
  floatWindow.applyLayout({ mode: 'reply', replyHeight: 48 });
  assert.deepEqual([window.bounds.y, window.bounds.height], [200 - 12, 48 + 8 + 48 + 24]);
  floatWindow.applyLayout({ mode: 'reply', replyHeight: 300 });
  assert.equal(window.bounds.height, 48 + 8 + 300 + 24);
  assert.deepEqual(layoutEvents(window).map((event) => event.mode), ['capsule', 'reply'], '只在形态变化时通知');
  // 超过屏幕放得下的高度：画出来的部分正好占满工作区高度
  floatWindow.applyLayout({ mode: 'reply', replyHeight: 5000 });
  assert.equal(window.bounds.height, 860 + 24);
  assert.equal(window.bounds.y, -12);
  // 靠近底部：上移到回复区底边不超出工作区（窗口四周 12 的阴影边距可以探出）
  const low = createHarness();
  low.floatWindow.show();
  low.floatWindow.applyLayout({ mode: 'reply', replyHeight: 300 });
  const bounds = low.current().bounds;
  assert.equal(bounds.y + bounds.height - 12, 860);
  assert.equal(bounds.y < 776, true);
  // 缩回后圆点回到原位
  low.floatWindow.applyLayout({ mode: 'dot' });
  assert.deepEqual(low.current().bounds, { x: 1356, y: 776, width: 72, height: 72 });
});

test('页面发来的布局请求不合法时不处理', () => {
  const { floatWindow, current } = createHarness();
  assert.equal(floatWindow.applyLayout({ mode: 'capsule' }), false, '窗口不存在');
  floatWindow.show();
  const before = { ...current().bounds };
  for (const request of [null, {}, { mode: 'fullscreen' }, { mode: 42 }]) {
    assert.equal(floatWindow.applyLayout(request), false);
  }
  assert.deepEqual(current().bounds, before);
  floatWindow.applyLayout({ mode: 'reply', replyHeight: 'NaN' });
  assert.equal(current().bounds.height, 48 + 8 + 48 + 24, '高度非法时按一行处理');
});

test('拖动：跟随位移移动，松开时收进工作区并保存圆点位置；拖动中不保存', () => {
  const { floatWindow, current, state } = createHarness();
  floatWindow.show();
  const window = current();
  assert.equal(floatWindow.drag({ phase: 'move', dx: 10, dy: 10 }), false, '没有 start 的 move 不处理');
  floatWindow.drag({ phase: 'start' });
  floatWindow.drag({ phase: 'move', dx: -300, dy: -200 });
  assert.deepEqual([window.bounds.x, window.bounds.y], [1356 - 300, 776 - 200]);
  floatWindow.drag({ phase: 'move', dx: -500, dy: -400 });
  assert.deepEqual(state.savedCalls, []);
  floatWindow.drag({ phase: 'end', dx: -500, dy: -400 });
  assert.deepEqual(state.savedCalls, [{ x: 1368 - 500, y: 788 - 400 }]);
  // 拖出屏幕：收回工作区内
  floatWindow.drag({ phase: 'start' });
  floatWindow.drag({ phase: 'end', dx: 5000, dy: 5000 });
  assert.deepEqual(state.savedCalls.at(-1), { x: 1440 - 48, y: 860 - 48 });
  // 位移非法：位置不变
  floatWindow.drag({ phase: 'start' });
  floatWindow.drag({ phase: 'end', dx: 'x', dy: null });
  assert.deepEqual(state.savedCalls.at(-1), { x: 1440 - 48, y: 860 - 48 });
  assert.equal(floatWindow.drag(null), false);
});

test('拖到另一块屏幕：按那块屏幕的工作区收拢，展开方向随之变化', () => {
  const { floatWindow, current, state } = createHarness({ displays: [PRIMARY, SECOND] });
  floatWindow.show();
  floatWindow.drag({ phase: 'start' });
  floatWindow.drag({ phase: 'end', dx: 300, dy: 100 });
  assert.deepEqual(state.savedCalls.at(-1), { x: 1368 + 300, y: 788 + 100 });
  floatWindow.applyLayout({ mode: 'capsule' });
  assert.equal(layoutEvents(current()).at(-1).direction, 'right', '在第二块屏幕的左半边，向右展开');
});

test('设置里改了直径与宽度后重新摆放并通知页面；屏幕变化时位置失效则回主屏', () => {
  const { floatWindow, current, state, screen } = createHarness({ saved: { x: 2000, y: 300 }, displays: [PRIMARY, SECOND] });
  assert.equal(floatWindow.refresh(), false);
  floatWindow.show();
  const window = current();
  state.sizes = { dotDiameter: 64, capsuleWidth: 500 };
  assert.equal(floatWindow.refresh(), true);
  assert.deepEqual(window.bounds, { x: 2000 - 12, y: 300 - 12, width: 88, height: 88 });
  assert.equal(layoutEvents(window).at(-1).dotDiameter, 64);
  // 第二块屏幕被拔掉
  state.displays = [PRIMARY];
  screen.emit('display-removed');
  assert.deepEqual(window.bounds, { x: 1440 - 24 - 64 - 12, y: 860 - 24 - 64 - 12, width: 88, height: 88 });
  assert.deepEqual(state.savedCalls, [], '自动回位不覆盖用户记忆的位置');
});

test('销毁：窗口关闭、通知对话清理、摘掉屏幕监听；之后的推送与请求都不处理', () => {
  const { floatWindow, current, state, screen } = createHarness();
  floatWindow.show();
  const window = current();
  assert.equal(floatWindow.isSender(window.webContents), true);
  assert.equal(floatWindow.isSender({}), false);
  assert.equal(floatWindow.send({ type: 'delta', turnId: 1, text: '字' }), true);
  floatWindow.destroy();
  assert.equal(window.destroyed, true);
  assert.equal(state.closed, 1);
  assert.equal(floatWindow.isAlive(), false);
  assert.equal(floatWindow.isSender(window.webContents), false);
  assert.equal(floatWindow.send({ type: 'delta', turnId: 1, text: '字' }), false);
  assert.equal(screen.listenerCount('display-removed') + screen.listenerCount('display-metrics-changed'), 0);
  assert.doesNotThrow(() => floatWindow.destroy());
  // 可以重新显示：从圆点开始
  floatWindow.show();
  assert.equal(state.windows.length, 2);
  assert.equal(current().bounds.width, 72);
});

test('窗口被系统关闭（非本模块销毁）后同样清理，可再次显示', () => {
  const { floatWindow, current, state } = createHarness();
  floatWindow.show();
  current().destroy();
  assert.equal(state.closed, 1);
  assert.equal(floatWindow.isAlive(), false);
  assert.equal(floatWindow.applyLayout({ mode: 'capsule' }), false);
  floatWindow.show();
  assert.equal(state.windows.length, 2);
});

test('系统关窗快捷键不销毁浮窗，只让页面缩回；应用进入退出流程后不拦', () => {
  const { floatWindow, current, state } = createHarness();
  floatWindow.show();
  const window = current();
  assert.equal(window.requestClose(), false, '关窗被拦下');
  assert.equal(floatWindow.isAlive(), true);
  assert.equal(state.closed, 0);
  assert.deepEqual(window.webContents.sent.at(-1), ['assistant-window:event', { type: 'collapse' }]);
  state.quitting = true;
  assert.equal(window.requestClose(), true, '退出流程中照常关闭');
  assert.equal(floatWindow.isAlive(), false);
  assert.equal(state.closed, 1);
});

test('页面加载失败：销毁这次建的窗口并告知调用方；窗口已被销毁后迟到的失败不再处理', async () => {
  const failing = createHarness({ loadResult: () => Promise.reject(new Error('ERR_FILE_NOT_FOUND')) });
  assert.equal(failing.floatWindow.show(), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failing.current().destroyed, true);
  assert.equal(failing.floatWindow.isAlive(), false);
  assert.equal(failing.state.loadFailures, 1);
  // 加载还没结束窗口就被本模块销毁（取消启用）：迟到的失败不算
  let rejectLoad;
  const late = createHarness({ loadResult: () => new Promise((_resolve, reject) => { rejectLoad = reject; }) });
  late.floatWindow.show();
  late.floatWindow.destroy();
  rejectLoad(new Error('ERR_ABORTED'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late.state.loadFailures, 0);
  // 加载成功不触发
  const fine = createHarness({ loadResult: () => Promise.resolve() });
  fine.floatWindow.show();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fine.state.loadFailures, 0);
  assert.equal(fine.floatWindow.isAlive(), true);
});

test('页面加载完成时主动下发尺寸并通知调用方下发配置（页面自己来读可能因应用正忙而失败）；窗口已销毁则不处理', () => {
  const { floatWindow, current, state } = createHarness({ sizes: { dotDiameter: 64, capsuleWidth: 500 } });
  floatWindow.show();
  const window = current();
  assert.equal(layoutEvents(window).length, 0);
  window.webContents.emit('did-finish-load');
  assert.deepEqual(layoutEvents(window).map((event) => [event.mode, event.dotDiameter, event.capsuleWidth]), [['dot', 64, 500]]);
  assert.equal(state.pageLoads, 1);
  // 销毁后迟到的加载完成事件
  const second = createHarness();
  second.floatWindow.show();
  const stale = second.current();
  second.floatWindow.destroy();
  stale.webContents.emit('did-finish-load');
  assert.equal(second.state.pageLoads, 0);
});

test('同一窗口内页面重新加载：窗口收回圆点大小、重新下发尺寸，并再次通知调用方（由它清掉主进程里的对话）', () => {
  const { floatWindow, current, state } = createHarness();
  floatWindow.show();
  const window = current();
  window.webContents.emit('did-finish-load');
  floatWindow.applyLayout({ mode: 'reply', replyHeight: 200 });
  assert.equal(window.bounds.width > 72, true);
  window.webContents.sent.length = 0;
  // 重新加载后的页面从圆点、空白对话开始
  window.webContents.emit('did-finish-load');
  assert.deepEqual([window.bounds.width, window.bounds.height], [72, 72]);
  assert.deepEqual(layoutEvents(window).map((event) => event.mode), ['dot']);
  assert.equal(state.pageLoads, 2);
});

test('页面进程异常结束（崩溃、被系统结束）：销毁窗口并告知调用方；正常退出与已销毁的窗口不算', () => {
  const failures = [];
  const crashed = createHarness();
  crashed.floatWindow.show();
  const window = crashed.current();
  window.webContents.emit('did-finish-load');
  window.webContents.emit('render-process-gone', {}, { reason: 'clean-exit' });
  assert.equal(crashed.floatWindow.isAlive(), true);
  window.webContents.emit('render-process-gone', {}, { reason: 'oom' });
  assert.equal(crashed.floatWindow.isAlive(), false);
  assert.equal(crashed.state.loadFailures, 1);
  // 销毁后迟到的事件
  window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(crashed.state.loadFailures, 1);
  assert.deepEqual(failures, []);
});

test('右键（v3.2.27）：不出浏览器自带菜单，弹出调用方给的菜单；没有菜单、菜单为空或出错时什么也不弹', () => {
  const { floatWindow, current, state } = createHarness();
  floatWindow.show();
  const window = current();
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  window.webContents.emit('context-menu', event, { x: 10, y: 10 });
  assert.equal(event.defaultPrevented, true);
  assert.equal(state.popups.length, 1);
  assert.deepEqual(state.popups[0].template.map((item) => item.label), ['聊天记录', '关闭']);
  assert.equal(state.popups[0].window, window, '菜单弹在浮窗上');

  for (const contextMenu of [() => [], () => null, () => { throw new Error('boom'); }, null]) {
    const other = createHarness({ contextMenu });
    other.floatWindow.show();
    const otherEvent = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    assert.doesNotThrow(() => other.current().webContents.emit('context-menu', otherEvent, {}));
    assert.equal(otherEvent.defaultPrevented, true);
    assert.deepEqual(other.state.popups, []);
  }

  // 已销毁的旧窗口迟到的右键不弹
  floatWindow.destroy();
  window.webContents.emit('context-menu', { preventDefault() {} }, {});
  assert.equal(state.popups.length, 1);
});

test('浮窗只显示自己的页面（v3.2.27）：拖入链接等导航被拦下，打开新窗口一律拒绝', () => {
  const { floatWindow, current } = createHarness();
  floatWindow.show();
  const window = current();
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  window.webContents.emit('will-navigate', event, 'https://example.com/');
  assert.equal(event.defaultPrevented, true);
  assert.equal(typeof window.webContents.openHandler, 'function');
  assert.deepEqual(window.webContents.openHandler({ url: 'https://example.com/' }), { action: 'deny' });
});

test('workArea（v3.2.27）：浮窗显示时给出圆点所在屏幕工作区的副本，没显示或已销毁时为 null', () => {
  const { floatWindow } = createHarness({ saved: { x: 2000, y: 300 }, displays: [PRIMARY, SECOND] });
  assert.equal(floatWindow.workArea(), null);
  floatWindow.show();
  const area = floatWindow.workArea();
  assert.deepEqual(area, SECOND);
  area.width = 1;
  assert.deepEqual(floatWindow.workArea(), SECOND, '返回副本，改它不影响浮窗');
  floatWindow.destroy();
  assert.equal(floatWindow.workArea(), null);
});
