'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTrayController } = require('../../../../src/main-process/app-background/tray-controller');

function createFakeTray(icon) {
  const listeners = new Map();
  return {
    icon,
    destroyed: false,
    destroyCalls: 0,
    tooltips: [],
    menus: [],
    setToolTip(text) { this.tooltips.push(text); },
    setContextMenu(menu) { this.menus.push(menu); },
    on(eventName, listener) {
      const current = listeners.get(eventName) || [];
      current.push(listener);
      listeners.set(eventName, current);
    },
    emit(eventName, ...args) {
      for (const listener of listeners.get(eventName) || []) listener(...args);
    },
    listenerCount(eventName) { return (listeners.get(eventName) || []).length; },
    isDestroyed() { return this.destroyed; },
    destroy() {
      this.destroyCalls += 1;
      this.destroyed = true;
    }
  };
}

function createHarness(overrides = {}) {
  const harness = {
    trays: [],
    calls: [],
    assistantState: { checked: false, available: true },
    icon: { name: 'app-icon' }
  };
  const options = {
    createTray: (icon) => {
      const tray = createFakeTray(icon);
      harness.trays.push(tray);
      return tray;
    },
    // 菜单桩直接保留模板，便于检查装到托盘上的内容
    buildMenu: (template) => ({ template }),
    loadIcon: () => harness.icon,
    platform: 'win32',
    tooltip: '清结算小助手',
    getAssistantMenuState: () => harness.assistantState,
    onOpenMainWindow: (...args) => { harness.calls.push(['open', ...args]); },
    onToggleAssistant: (...args) => { harness.calls.push(['toggle', ...args]); },
    onQuit: (...args) => { harness.calls.push(['quit', ...args]); },
    ...overrides
  };
  harness.controller = createTrayController(options);
  harness.currentMenuTemplate = () => harness.trays.at(-1).menus.at(-1).template;
  return harness;
}

function describeItem(item) {
  return item.type === 'separator' ? '---' : `${item.label}${item.type === 'checkbox' ? '[checkbox]' : ''}`;
}

test('菜单模板：依次为「打开主窗口」「AI助手」勾选项、分隔线、「退出」', () => {
  const { controller } = createHarness();
  const template = controller.buildTemplate();
  assert.deepEqual(template.map(describeItem), ['打开主窗口', 'AI助手[checkbox]', '---', '退出']);
  assert.equal(template[2].click, undefined);
  for (const index of [0, 1, 3]) assert.equal(typeof template[index].click, 'function');
});

test('菜单模板：不建托盘也能生成', () => {
  const harness = createHarness();
  assert.equal(harness.controller.buildTemplate().length, 4);
  assert.equal(harness.trays.length, 0);
});

test('菜单模板：「AI助手」勾选状态跟随注入的状态', () => {
  const harness = createHarness();
  const assistantItem = () => harness.controller.buildTemplate()[1];

  harness.assistantState = { checked: true, available: true };
  assert.equal(assistantItem().checked, true);
  assert.equal(assistantItem().enabled, true);

  harness.assistantState = { checked: false, available: true };
  assert.equal(assistantItem().checked, false);

  harness.assistantState = { checked: true, available: false };
  assert.equal(assistantItem().checked, true);
  assert.equal(assistantItem().enabled, false);
});

test('菜单模板：勾选只认布尔 true；available 只有明确为 false 才置灰', () => {
  const harness = createHarness();
  const assistantItem = () => harness.controller.buildTemplate()[1];

  for (const checked of [1, 'true', {}, undefined, null]) {
    harness.assistantState = { checked };
    assert.equal(assistantItem().checked, false, `checked=${JSON.stringify(checked)}`);
  }
  for (const available of [undefined, null, 0, '']) {
    harness.assistantState = { checked: false, available };
    assert.equal(assistantItem().enabled, true, `available=${JSON.stringify(available)}`);
  }
});

test('菜单模板：没有注入状态或状态为空时，「AI助手」未勾选且可点', () => {
  for (const getAssistantMenuState of [undefined, () => null, () => undefined]) {
    const { controller } = createHarness({ getAssistantMenuState });
    const item = controller.buildTemplate()[1];
    assert.equal(item.checked, false);
    assert.equal(item.enabled, true);
  }
});

test('点击「打开主窗口」调用打开主窗口回调', () => {
  const harness = createHarness();
  harness.controller.buildTemplate()[0].click({ label: '打开主窗口' });
  assert.deepEqual(harness.calls, [['open']]);
});

test('点击「AI助手」把点击后的勾选状态作为布尔值传给回调', () => {
  const harness = createHarness();
  const { click } = harness.controller.buildTemplate()[1];
  click({ checked: true });
  click({ checked: false });
  click({ checked: 1 });
  click({});
  click(undefined);
  assert.deepEqual(harness.calls, [
    ['toggle', true],
    ['toggle', false],
    ['toggle', true],
    ['toggle', false],
    ['toggle', false]
  ]);
});

test('点击「退出」调用退出回调，不触发其他回调', () => {
  const harness = createHarness();
  harness.controller.buildTemplate()[3].click({ label: '退出' });
  assert.deepEqual(harness.calls, [['quit']]);
});

test('create：用应用图标建托盘，设置提示文字并装上右键菜单', () => {
  const harness = createHarness();
  assert.equal(harness.controller.isAlive(), false);

  assert.equal(harness.controller.create(), true);

  assert.equal(harness.trays.length, 1);
  const [tray] = harness.trays;
  assert.equal(tray.icon, harness.icon);
  assert.deepEqual(tray.tooltips, ['清结算小助手']);
  assert.equal(tray.menus.length, 1);
  assert.deepEqual(harness.currentMenuTemplate().map(describeItem), ['打开主窗口', 'AI助手[checkbox]', '---', '退出']);
  assert.equal(harness.controller.isAlive(), true);
});

test('create：装到托盘上的菜单项点击后调用对应回调', () => {
  const harness = createHarness();
  harness.controller.create();
  const template = harness.currentMenuTemplate();
  template[0].click();
  template[1].click({ checked: true });
  template[3].click();
  assert.deepEqual(harness.calls, [['open'], ['toggle', true], ['quit']]);
});

test('create：双击托盘图标打开主窗口', () => {
  const harness = createHarness();
  harness.controller.create();
  harness.trays[0].emit('double-click', { altKey: false }, { x: 0, y: 0 });
  assert.deepEqual(harness.calls, [['open']]);
});

test('create：单击托盘图标不触发任何回调', () => {
  const harness = createHarness();
  harness.controller.create();
  harness.trays[0].emit('click');
  assert.deepEqual(harness.calls, []);
});

test('create：重复调用不重复建托盘、不重复登记双击', () => {
  const harness = createHarness();
  assert.equal(harness.controller.create(), true);
  assert.equal(harness.controller.create(), true);
  assert.equal(harness.controller.create(), true);

  assert.equal(harness.trays.length, 1);
  assert.equal(harness.trays[0].listenerCount('double-click'), 1);
  assert.equal(harness.trays[0].destroyCalls, 0);
  harness.trays[0].emit('double-click');
  assert.deepEqual(harness.calls, [['open']]);
});

test('create：没有提示文字时不设置', () => {
  const harness = createHarness({ tooltip: '' });
  harness.controller.create();
  assert.deepEqual(harness.trays[0].tooltips, []);
});

test('create：macOS 上把图标缩到 18×18 再建托盘', () => {
  const resized = { name: 'resized-icon' };
  const resizeCalls = [];
  const harness = createHarness({
    platform: 'darwin',
    loadIcon: () => ({ resize: (size) => { resizeCalls.push(size); return resized; } })
  });
  harness.controller.create();
  assert.deepEqual(resizeCalls, [{ width: 18, height: 18 }]);
  assert.equal(harness.trays[0].icon, resized);
});

test('create：非 macOS 不缩放图标', () => {
  for (const platform of ['win32', 'linux']) {
    const icon = { resize: () => { throw new Error('不应缩放'); } };
    const harness = createHarness({ platform, loadIcon: () => icon });
    assert.equal(harness.controller.create(), true);
    assert.equal(harness.trays[0].icon, icon);
  }
});

test('create：拿不到图标时不建托盘并返回 false', () => {
  for (const loadIcon of [() => null, () => undefined, undefined]) {
    const harness = createHarness({ loadIcon });
    assert.equal(harness.controller.create(), false);
    assert.equal(harness.trays.length, 0);
    assert.equal(harness.controller.isAlive(), false);
  }
});

test('create：图标后来可用时再次调用能建成', () => {
  const harness = createHarness();
  harness.icon = null;
  assert.equal(harness.controller.create(), false);
  harness.icon = { name: 'app-icon' };
  assert.equal(harness.controller.create(), true);
  assert.equal(harness.controller.isAlive(), true);
});

test('create：Tray 构造抛错时向上抛出，托盘不算存活，之后可以重试', () => {
  let shouldThrow = true;
  const trays = [];
  const harness = createHarness({
    createTray: (icon) => {
      if (shouldThrow) throw new Error('tray unavailable');
      const tray = createFakeTray(icon);
      trays.push(tray);
      return tray;
    }
  });

  assert.throws(() => harness.controller.create(), /tray unavailable/);
  assert.equal(harness.controller.isAlive(), false);
  assert.equal(harness.controller.refreshMenu(), false);
  assert.doesNotThrow(() => harness.controller.destroy());

  shouldThrow = false;
  assert.equal(harness.controller.create(), true);
  assert.equal(trays.length, 1);
  assert.equal(harness.controller.isAlive(), true);
});

test(
  'create：托盘建出后菜单装配抛错时，不留下没有右键菜单的半成品托盘',
  () => {
    for (const overrides of [
      { buildMenu: () => { throw new Error('menu build failed'); } },
      { getAssistantMenuState: () => { throw new Error('assistant state unavailable'); } }
    ]) {
      const harness = createHarness(overrides);
      assert.throws(() => harness.controller.create());
      assert.equal(harness.trays.length, 1);
      assert.equal(harness.controller.isAlive(), false);
      assert.equal(harness.trays[0].destroyed, true);
    }
  }
);

test('refreshMenu：托盘不存在时返回 false 且不构建菜单', () => {
  let buildCalls = 0;
  const harness = createHarness({ buildMenu: (template) => { buildCalls += 1; return { template }; } });
  assert.equal(harness.controller.refreshMenu(), false);
  assert.equal(buildCalls, 0);
});

test('refreshMenu：按最新的 AI助手 状态重装菜单', () => {
  const harness = createHarness();
  harness.controller.create();
  assert.equal(harness.currentMenuTemplate()[1].checked, false);

  harness.assistantState = { checked: true, available: true };
  assert.equal(harness.controller.refreshMenu(), true);

  assert.equal(harness.trays[0].menus.length, 2);
  assert.equal(harness.currentMenuTemplate()[1].checked, true);

  harness.assistantState = { checked: false, available: false };
  harness.controller.refreshMenu();
  assert.equal(harness.currentMenuTemplate()[1].checked, false);
  assert.equal(harness.currentMenuTemplate()[1].enabled, false);
});

test('destroy：销毁托盘后 isAlive 为 false，且不再刷新菜单', () => {
  const harness = createHarness();
  harness.controller.create();

  harness.controller.destroy();

  assert.equal(harness.trays[0].destroyCalls, 1);
  assert.equal(harness.controller.isAlive(), false);
  assert.equal(harness.controller.refreshMenu(), false);
  assert.equal(harness.trays[0].menus.length, 1);
});

test('destroy：重复调用或从未建过托盘时不报错，也不重复销毁', () => {
  const never = createHarness();
  assert.doesNotThrow(() => never.controller.destroy());

  const harness = createHarness();
  harness.controller.create();
  harness.controller.destroy();
  harness.controller.destroy();
  assert.equal(harness.trays[0].destroyCalls, 1);
});

test('destroy：托盘已被外部销毁时不再调用它的 destroy', () => {
  const harness = createHarness();
  harness.controller.create();
  harness.trays[0].destroyed = true;

  harness.controller.destroy();

  assert.equal(harness.trays[0].destroyCalls, 0);
  assert.equal(harness.controller.isAlive(), false);
});

test('destroy 之后再 create：新建一个托盘并重新装菜单', () => {
  const harness = createHarness();
  harness.controller.create();
  harness.controller.destroy();

  assert.equal(harness.controller.create(), true);

  assert.equal(harness.trays.length, 2);
  assert.equal(harness.trays[1].menus.length, 1);
  assert.equal(harness.controller.isAlive(), true);
  harness.trays[1].emit('double-click');
  assert.deepEqual(harness.calls, [['open']]);
});

test('isAlive：托盘被外部销毁后为 false，再次 create 会重建', () => {
  const harness = createHarness();
  harness.controller.create();
  harness.trays[0].destroyed = true;

  assert.equal(harness.controller.isAlive(), false);
  assert.equal(harness.controller.refreshMenu(), false);

  assert.equal(harness.controller.create(), true);
  assert.equal(harness.trays.length, 2);
  assert.equal(harness.controller.isAlive(), true);
});

test('托盘对象缺少可选方法时仍能建成并销毁', () => {
  const menus = [];
  const minimalTray = { setContextMenu: (menu) => { menus.push(menu); } };
  const harness = createHarness({ createTray: () => minimalTray });

  assert.equal(harness.controller.create(), true);
  assert.equal(menus.length, 1);
  assert.equal(harness.controller.isAlive(), true);

  assert.doesNotThrow(() => harness.controller.destroy());
  assert.equal(harness.controller.isAlive(), false);
});
