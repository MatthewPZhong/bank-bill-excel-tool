'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BACKGROUND_ENABLED_SETTING,
  createAppBackground
} = require('../../../../src/main-process/app-background');

const LAUNCH_ARGUMENT = '--background-launch';
const SETTINGS_KEYS = [
  'backgroundEnabled',
  'launchAtLogin',
  'launchAtLoginReason',
  'launchAtLoginSupported',
  'status',
  'trayActive'
];

// 所有桩把动作记到同一条时间线上，便于断言先后顺序。
function createHarness({
  storedValue,
  runtimeAllowed = true,
  argv = ['app.exe'],
  loginState = { supported: true, enabled: false, reason: '' },
  options = {},
  trayOptions = {}
} = {}) {
  const harness = {
    events: [],
    logs: [],
    trays: [],
    settings: new Map(),
    loginState: { ...loginState },
    loginCalls: { getState: 0, setEnabled: [], wasLaunchedAtLogin: [] },
    assistantState: { checked: false, available: true },
    getSettingError: null,
    setSettingError: null,
    createTrayError: null
  };
  if (storedValue !== undefined) harness.settings.set(BACKGROUND_ENABLED_SETTING, storedValue);

  const database = {
    getSetting(key) {
      if (harness.getSettingError) throw harness.getSettingError;
      return harness.settings.has(key) ? harness.settings.get(key) : null;
    },
    setSetting(key, value) {
      if (harness.setSettingError) throw harness.setSettingError;
      harness.events.push(`setSetting:${key}=${value}`);
      harness.settings.set(key, value);
    },
    // 同一事务：出错时一项都不写
    setSettings(entries) {
      if (harness.setSettingError) throw harness.setSettingError;
      harness.events.push(`setSettings:${entries.map(([key, value]) => `${key}=${value}`).join(',')}`);
      for (const [key, value] of entries) harness.settings.set(key, value);
    }
  };

  const loginItem = {
    getState() {
      harness.loginCalls.getState += 1;
      return { ...harness.loginState };
    },
    setEnabled(enabled) {
      harness.loginCalls.setEnabled.push(enabled);
      if (harness.loginState.supported) harness.loginState.enabled = enabled;
      return { ...harness.loginState };
    },
    wasLaunchedAtLogin(receivedArgv) {
      harness.loginCalls.wasLaunchedAtLogin.push(receivedArgv);
      return Array.isArray(receivedArgv) && receivedArgv.includes(LAUNCH_ARGUMENT);
    }
  };

  harness.background = createAppBackground({
    database,
    loginItem,
    runtimeAllowed,
    argv,
    trayOptions: {
      createTray: (icon) => {
        if (harness.createTrayError) throw harness.createTrayError;
        const tray = {
          icon,
          destroyed: false,
          menus: [],
          listeners: {},
          setToolTip() {},
          setContextMenu(menu) { this.menus.push(menu); },
          on(eventName, listener) { this.listeners[eventName] = listener; },
          isDestroyed() { return this.destroyed; },
          destroy() {
            harness.events.push('tray:destroy');
            this.destroyed = true;
          }
        };
        harness.events.push('tray:create');
        harness.trays.push(tray);
        return tray;
      },
      buildMenu: (template) => ({ template }),
      loadIcon: () => ({ name: 'app-icon' }),
      platform: 'win32',
      tooltip: '清结算小助手',
      ...trayOptions
    },
    getAssistantMenuState: () => harness.assistantState,
    onOpenMainWindow: () => { harness.events.push('openMainWindow'); },
    onToggleAssistant: (checked) => { harness.events.push(`toggleAssistant:${checked}`); },
    onQuit: () => { harness.events.push('quit'); },
    onBackgroundDisabled: () => { harness.events.push('onBackgroundDisabled'); },
    appendActivityLogEntry: (entry) => { harness.logs.push(entry); },
    ...options
  });
  harness.storedValue = () => harness.settings.get(BACKGROUND_ENABLED_SETTING);
  harness.setSettingEvents = () => harness.events.filter((event) => event.startsWith('setSetting:'));
  return harness;
}

test('设置键为 general_background_enabled', () => {
  assert.equal(BACKGROUND_ENABLED_SETTING, 'general_background_enabled');
});

test('构造时不读数据库、不建托盘、不查登录项', () => {
  const harness = createHarness({
    options: {
      database: {
        getSetting() { throw new Error('构造时不应读设置'); },
        setSetting() { throw new Error('构造时不应写设置'); }
      }
    }
  });
  assert.equal(harness.trays.length, 0);
  assert.equal(harness.loginCalls.getState, 0);
  assert.deepEqual(harness.events, []);
});

test('isBackgroundEnabled：缺省视为开启，只有存了 0 才是关闭', () => {
  for (const storedValue of [undefined, null, '', '1', 'true', 'false', '00', ' 0']) {
    const harness = createHarness({ storedValue });
    assert.equal(harness.background.isBackgroundEnabled(), true, `存值 ${JSON.stringify(storedValue)}`);
  }
  assert.equal(createHarness({ storedValue: '0' }).background.isBackgroundEnabled(), false);
});

test('isBackgroundEnabled：只读 general_background_enabled 这一个键', () => {
  const keys = [];
  const harness = createHarness({
    options: { database: { getSetting: (key) => { keys.push(key); return null; }, setSetting() {} } }
  });
  harness.background.isBackgroundEnabled();
  assert.deepEqual(keys, ['general_background_enabled']);
});

test('start：后台开启且运行方式允许时建托盘并返回 true', () => {
  const harness = createHarness();
  assert.equal(harness.background.start(), true);
  assert.equal(harness.trays.length, 1);
  assert.equal(harness.background.isTrayAlive(), true);
  assert.deepEqual(harness.setSettingEvents(), [], '启动不应把缺省值写回数据库');
});

test('start：运行方式不允许时不建托盘', () => {
  // undefined 经 options 传入，避开桩工厂的默认值
  for (const runtimeAllowed of [false, () => false, undefined, null]) {
    const harness = createHarness({ options: { runtimeAllowed } });
    assert.equal(harness.background.start(), false);
    assert.equal(harness.trays.length, 0);
    assert.equal(harness.background.isTrayAlive(), false);
  }
});

test('start：运行方式判定只认布尔 true，其他真值不算允许', () => {
  for (const runtimeAllowed of [1, 'true', {}, () => 1, () => 'yes']) {
    const harness = createHarness({ runtimeAllowed });
    assert.equal(harness.background.start(), false);
    assert.equal(harness.trays.length, 0);
  }
});

test('start：运行方式以函数注入时每次调用都重新判定', () => {
  let allowed = false;
  const harness = createHarness({ runtimeAllowed: () => allowed });
  assert.equal(harness.background.start(), false);
  allowed = true;
  assert.equal(harness.background.start(), true);
  assert.equal(harness.trays.length, 1);
});

test('start：后台已关闭时不建托盘', () => {
  const harness = createHarness({ storedValue: '0' });
  assert.equal(harness.background.start(), false);
  assert.equal(harness.trays.length, 0);
});

test('start：重复调用不重复建托盘', () => {
  const harness = createHarness();
  assert.equal(harness.background.start(), true);
  assert.equal(harness.background.start(), true);
  assert.equal(harness.trays.length, 1);
});

test('start：读设置失败时不建托盘，返回 false 并留痕', () => {
  const harness = createHarness();
  harness.getSettingError = new Error('database is locked');

  assert.equal(harness.background.start(), false);

  assert.equal(harness.trays.length, 0);
  assert.equal(harness.logs.length, 1);
  assert.equal(harness.logs[0].level, 'warning');
  assert.equal(harness.logs[0].domain, 'app-background');
  assert.deepEqual(harness.logs[0].details, ['database is locked']);
});

test('start：托盘创建失败时返回 false 并留痕，点 × 不会隐藏窗口', () => {
  const harness = createHarness();
  harness.createTrayError = new Error('tray unavailable');

  assert.equal(harness.background.start(), false);

  assert.equal(harness.background.isTrayAlive(), false);
  assert.equal(harness.background.shouldHideOnClose({}), false);
  assert.equal(harness.logs.length, 1);
  assert.equal(harness.logs[0].level, 'warning');
  assert.deepEqual(harness.logs[0].details, ['tray unavailable']);
});

test('start：拿不到图标时返回 false，并留一条可排查的记录', () => {
  const harness = createHarness({ trayOptions: { loadIcon: () => null } });
  assert.equal(harness.background.start(), false);
  assert.equal(harness.background.isTrayAlive(), false);
  assert.equal(harness.trays.length, 0, '不建空白托盘');
  assert.deepEqual(
    harness.logs.map((entry) => [entry.level, entry.domain, entry.message, entry.details]),
    [['warning', 'app-background', '托盘图标创建失败', ['应用图标文件无法读取']]]
  );
});

test('start：留痕接口本身抛错不影响结果', () => {
  const harness = createHarness({
    options: { appendActivityLogEntry: () => { throw new Error('log failed'); } }
  });
  harness.createTrayError = new Error('tray unavailable');
  assert.equal(harness.background.start(), false);
});

test('start：没有注入留痕接口时失败也不报错', () => {
  const harness = createHarness({ options: { appendActivityLogEntry: undefined } });
  harness.createTrayError = new Error('tray unavailable');
  assert.equal(harness.background.start(), false);
});

test('托盘菜单与双击接到注入的回调上', () => {
  const harness = createHarness();
  harness.background.start();
  const [tray] = harness.trays;
  const template = tray.menus.at(-1).template;

  template.find((item) => item.label === '打开主窗口').click();
  template.find((item) => item.label === 'AI助手').click({ checked: true });
  template.find((item) => item.label === '退出').click();
  tray.listeners['double-click']();

  assert.deepEqual(
    harness.events.filter((event) => !event.startsWith('tray:')),
    ['openMainWindow', 'toggleAssistant:true', 'quit', 'openMainWindow']
  );
});

test('trayOptions 里的同名字段不能顶替注入的托盘回调', () => {
  const harness = createHarness({
    trayOptions: {
      onQuit: () => { harness.events.push('quit-from-trayOptions'); },
      getAssistantMenuState: () => ({ checked: true })
    }
  });
  harness.background.start();
  const template = harness.trays[0].menus.at(-1).template;
  template.find((item) => item.label === '退出').click();
  assert.equal(template.find((item) => item.label === 'AI助手').checked, false);
  assert.ok(harness.events.includes('quit'));
  assert.ok(!harness.events.includes('quit-from-trayOptions'));
});

test('refreshTrayMenu：托盘存活时按最新 AI助手 状态重装菜单，否则返回 false', () => {
  const harness = createHarness();
  assert.equal(harness.background.refreshTrayMenu(), false);

  harness.background.start();
  harness.assistantState = { checked: true, available: true };
  assert.equal(harness.background.refreshTrayMenu(), true);
  const template = harness.trays[0].menus.at(-1).template;
  assert.equal(template.find((item) => item.label === 'AI助手').checked, true);
});

test('setBackgroundEnabled(false)：先写库，再通知 AI助手 收起浮窗，最后销毁托盘', async () => {
  const harness = createHarness();
  harness.background.start();
  harness.events.length = 0;

  const result = await harness.background.setBackgroundEnabled(false);

  assert.deepEqual(harness.events, [
    'setSetting:general_background_enabled=0',
    'onBackgroundDisabled',
    'tray:destroy'
  ]);
  assert.equal(result.status, 'success');
  assert.equal(result.backgroundEnabled, false);
  assert.equal(result.trayActive, false);
  assert.equal(harness.background.isTrayAlive(), false);
  assert.equal(harness.background.shouldHideOnClose({}), false);
});

test('setBackgroundEnabled(false)：AI助手 的启用开关随后台开关同一事务写入；写不进去时两个开关、浮窗、托盘都保持原状', async () => {
  const harness = createHarness({
    options: { getBackgroundDisabledWrites: () => [['ai_assistant_enabled', '0']] }
  });
  harness.settings.set('ai_assistant_enabled', '1');
  harness.background.start();
  harness.events.length = 0;

  harness.setSettingError = new Error('database is locked');
  await assert.rejects(harness.background.setBackgroundEnabled(false), /database is locked/);
  assert.deepEqual(harness.events, [], '没写成：不通知收起浮窗，不销毁托盘');
  assert.deepEqual([harness.storedValue(), harness.settings.get('ai_assistant_enabled')], [undefined, '1']);
  assert.equal(harness.background.isTrayAlive(), true);

  harness.setSettingError = null;
  await harness.background.setBackgroundEnabled(false);
  assert.deepEqual(harness.events, [
    'setSettings:general_background_enabled=0,ai_assistant_enabled=0',
    'onBackgroundDisabled',
    'tray:destroy'
  ]);
  assert.deepEqual([harness.storedValue(), harness.settings.get('ai_assistant_enabled')], ['0', '0']);
});

test('setBackgroundEnabled(false)：等异步的 onBackgroundDisabled 完成后才销毁托盘', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const harness = createHarness({
    options: {
      onBackgroundDisabled: async () => {
        harness.events.push('onBackgroundDisabled:start');
        await gate;
        harness.events.push('onBackgroundDisabled:end');
      }
    }
  });
  harness.background.start();
  harness.events.length = 0;

  const pending = harness.background.setBackgroundEnabled(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(harness.events, ['setSetting:general_background_enabled=0', 'onBackgroundDisabled:start']);
  assert.equal(harness.background.isTrayAlive(), true, '收尾（含把隐藏的主窗口显示出来）完成前托盘还在');

  release();
  await pending;
  assert.deepEqual(harness.events, [
    'setSetting:general_background_enabled=0',
    'onBackgroundDisabled:start',
    'onBackgroundDisabled:end',
    'tray:destroy'
  ]);
});

test('setBackgroundEnabled(false)：设置已写入后收尾出错只记录，托盘照常撤掉', async () => {
  for (const onBackgroundDisabled of [
    () => { throw new Error('assistant busy'); },
    async () => { throw new Error('assistant busy'); }
  ]) {
    const harness = createHarness({ options: { onBackgroundDisabled } });
    harness.background.start();
    harness.events.length = 0;
    harness.logs.length = 0;

    const result = await harness.background.setBackgroundEnabled(false);

    assert.equal(result.backgroundEnabled, false);
    assert.deepEqual(harness.events, ['setSetting:general_background_enabled=0', 'tray:destroy']);
    assert.equal(harness.background.shouldHideOnClose({}), false, '点 × 不再隐藏到已撤掉的托盘');
    assert.equal(harness.logs.length, 1);
    assert.equal(harness.logs[0].message, '关闭应用后台后的收尾未全部完成');
  }
});

test('setBackgroundEnabled(false)：写库失败时保留托盘并向上抛出', async () => {
  const harness = createHarness();
  harness.background.start();
  harness.setSettingError = new Error('database is locked');

  await assert.rejects(harness.background.setBackgroundEnabled(false), /database is locked/);

  assert.equal(harness.background.isBackgroundEnabled(), true);
  assert.equal(harness.background.isTrayAlive(), true);
});

test('setBackgroundEnabled(false)：没有注入 onBackgroundDisabled 时照常关闭', async () => {
  const harness = createHarness({ options: { onBackgroundDisabled: undefined } });
  harness.background.start();

  const result = await harness.background.setBackgroundEnabled(false);

  assert.equal(result.backgroundEnabled, false);
  assert.equal(harness.storedValue(), '0');
  assert.equal(harness.background.isTrayAlive(), false);
});

test('setBackgroundEnabled：只有布尔 true 才算开启，其他值按关闭处理', async () => {
  for (const value of ['true', 1, {}, undefined, null]) {
    const harness = createHarness();
    harness.background.start();
    const result = await harness.background.setBackgroundEnabled(value);
    assert.equal(result.backgroundEnabled, false, JSON.stringify(value));
    assert.equal(harness.storedValue(), '0');
  }
});

test('setBackgroundEnabled(true)：建托盘成功后写库，立即生效', async () => {
  const harness = createHarness({ storedValue: '0' });
  assert.equal(harness.background.start(), false);

  const result = await harness.background.setBackgroundEnabled(true);

  assert.deepEqual(harness.events, ['tray:create', 'setSetting:general_background_enabled=1']);
  assert.equal(result.status, 'success');
  assert.equal(result.backgroundEnabled, true);
  assert.equal(result.trayActive, true);
  assert.equal(result.message, undefined);
  assert.equal(harness.background.shouldHideOnClose({}), true);
});

test('setBackgroundEnabled(true)：不通知 AI助手 关闭', async () => {
  const harness = createHarness({ storedValue: '0' });
  await harness.background.setBackgroundEnabled(true);
  assert.ok(!harness.events.includes('onBackgroundDisabled'));
});

test('setBackgroundEnabled(true)：托盘创建失败时返回 error 且不写库', async () => {
  const harness = createHarness({ storedValue: '0' });
  harness.createTrayError = new Error('tray unavailable');

  const result = await harness.background.setBackgroundEnabled(true);

  assert.equal(result.status, 'error');
  assert.equal(result.message, '托盘图标创建失败，未开启应用后台');
  assert.equal(result.backgroundEnabled, false);
  assert.equal(result.trayActive, false);
  assert.deepEqual(harness.setSettingEvents(), []);
  assert.equal(harness.storedValue(), '0');
  assert.equal(harness.background.shouldHideOnClose({}), false);
  assert.deepEqual(harness.logs.map((entry) => entry.details), [['tray unavailable']]);
});

test('setBackgroundEnabled(true)：拿不到图标同样算创建失败，不写库', async () => {
  const harness = createHarness({ storedValue: '0', trayOptions: { loadIcon: () => null } });

  const result = await harness.background.setBackgroundEnabled(true);

  assert.equal(result.status, 'error');
  assert.equal(result.message, '托盘图标创建失败，未开启应用后台');
  assert.deepEqual(harness.setSettingEvents(), []);
});

test('setBackgroundEnabled(true)：失败结果仍带齐设置字段，供界面按主进程返回还原勾选', async () => {
  const harness = createHarness({ storedValue: '0' });
  harness.createTrayError = new Error('tray unavailable');
  const result = await harness.background.setBackgroundEnabled(true);
  assert.deepEqual(Object.keys(result).sort(), [...SETTINGS_KEYS, 'message'].sort());
});

test(
  'setBackgroundEnabled(true)：托盘建出后菜单装配失败时，不留下存活的托盘，点 × 不隐藏窗口',
  async () => {
    const harness = createHarness({
      storedValue: '0',
      trayOptions: { buildMenu: () => { throw new Error('menu build failed'); } }
    });

    const result = await harness.background.setBackgroundEnabled(true);

    assert.equal(result.status, 'error');
    assert.equal(harness.storedValue(), '0');
    assert.equal(result.trayActive, false);
    assert.equal(harness.background.isTrayAlive(), false);
    assert.equal(harness.background.shouldHideOnClose({}), false);
  }
);

test('setBackgroundEnabled(true)：后台本来就开启时写库失败，不销毁原有托盘', async () => {
  const harness = createHarness({ storedValue: '1' });
  assert.equal(harness.background.start(), true);
  harness.setSettingError = new Error('database is locked');

  await assert.rejects(harness.background.setBackgroundEnabled(true), /database is locked/);

  assert.equal(harness.background.isTrayAlive(), true);
  assert.equal(harness.background.shouldHideOnClose({}), true);
});

test('setBackgroundEnabled(true)：写库失败时销毁刚建的托盘并向上抛出', async () => {
  const harness = createHarness({ storedValue: '0' });
  harness.setSettingError = new Error('database is locked');

  await assert.rejects(harness.background.setBackgroundEnabled(true), /database is locked/);

  assert.deepEqual(harness.events, ['tray:create', 'tray:destroy']);
  assert.equal(harness.background.isTrayAlive(), false);
  assert.equal(harness.storedValue(), '0');
  assert.equal(harness.background.shouldHideOnClose({}), false);
});

test('setBackgroundEnabled(true)：运行方式不允许时只写库不建托盘', async () => {
  const harness = createHarness({ storedValue: '0', runtimeAllowed: false });

  const result = await harness.background.setBackgroundEnabled(true);

  assert.equal(result.status, 'success');
  assert.equal(result.backgroundEnabled, true);
  assert.equal(result.trayActive, false);
  assert.equal(harness.trays.length, 0);
  assert.equal(harness.storedValue(), '1');
});

test('setBackgroundEnabled：关闭后再开启会重建托盘', async () => {
  const harness = createHarness();
  harness.background.start();
  await harness.background.setBackgroundEnabled(false);
  const result = await harness.background.setBackgroundEnabled(true);

  assert.equal(result.trayActive, true);
  assert.equal(harness.trays.length, 2);
  assert.equal(harness.trays[0].destroyed, true);
  assert.equal(harness.trays[1].destroyed, false);
  assert.equal(harness.storedValue(), '1');
});

test('setLaunchAtLogin：运行方式不允许时返回 error，不写系统登录项', () => {
  const harness = createHarness({ runtimeAllowed: false });

  const result = harness.background.setLaunchAtLogin(true);

  assert.equal(result.status, 'error');
  assert.equal(result.message, '当前运行方式不支持开机自启动');
  assert.equal(result.launchAtLogin, false);
  assert.equal(result.launchAtLoginSupported, false);
  assert.deepEqual(harness.loginCalls.setEnabled, []);
});

test('setLaunchAtLogin：当前分发类型不支持时返回 error 并带原因', () => {
  const harness = createHarness({ loginState: { supported: false, enabled: false, reason: '开发版不支持开机自启动' } });

  const result = harness.background.setLaunchAtLogin(true);

  assert.equal(result.status, 'error');
  assert.equal(result.message, '开发版不支持开机自启动');
  assert.equal(result.launchAtLogin, false);
  assert.equal(result.launchAtLoginSupported, false);
  assert.equal(result.launchAtLoginReason, '开发版不支持开机自启动');
});

test('setLaunchAtLogin：不支持且没有原因时给出通用提示', () => {
  const harness = createHarness({ loginState: { supported: false, enabled: false, reason: '' } });
  const result = harness.background.setLaunchAtLogin(true);
  assert.equal(result.status, 'error');
  assert.equal(result.message, '当前不支持开机自启动');
});

test('setLaunchAtLogin：系统未接受设置时返回 error，状态以系统回读为准', () => {
  const harness = createHarness({
    options: {
      loginItem: {
        getState: () => ({ supported: true, enabled: false, reason: '' }),
        setEnabled: () => ({ supported: true, enabled: false, reason: '' }),
        wasLaunchedAtLogin: () => false
      }
    }
  });

  const result = harness.background.setLaunchAtLogin(true);

  assert.equal(result.status, 'error');
  assert.equal(result.message, '系统未接受开机自启动的设置');
  assert.equal(result.launchAtLogin, false);
  assert.equal(result.launchAtLoginSupported, true);
});

test('setLaunchAtLogin：取消时系统仍保留登记同样算未接受', () => {
  const harness = createHarness({
    options: {
      loginItem: {
        getState: () => ({ supported: true, enabled: true, reason: '' }),
        setEnabled: () => ({ supported: true, enabled: true, reason: '' }),
        wasLaunchedAtLogin: () => false
      }
    }
  });

  const result = harness.background.setLaunchAtLogin(false);

  assert.equal(result.status, 'error');
  assert.equal(result.message, '系统未接受开机自启动的设置');
  assert.equal(result.launchAtLogin, true);
});

test('setLaunchAtLogin：开启成功', () => {
  const harness = createHarness();

  const result = harness.background.setLaunchAtLogin(true);

  assert.deepEqual(harness.loginCalls.setEnabled, [true]);
  assert.equal(result.status, 'success');
  assert.equal(result.message, undefined);
  assert.equal(result.launchAtLogin, true);
  assert.equal(result.launchAtLoginSupported, true);
});

test('setLaunchAtLogin：取消成功', () => {
  const harness = createHarness({ loginState: { supported: true, enabled: true, reason: '' } });

  const result = harness.background.setLaunchAtLogin(false);

  assert.deepEqual(harness.loginCalls.setEnabled, [false]);
  assert.equal(result.status, 'success');
  assert.equal(result.launchAtLogin, false);
});

test('setLaunchAtLogin：只有布尔 true 才登记开启', () => {
  const harness = createHarness();
  for (const value of ['true', 1, {}, undefined]) harness.background.setLaunchAtLogin(value);
  assert.deepEqual(harness.loginCalls.setEnabled, [false, false, false, false]);
});

test('setLaunchAtLogin：不写数据库，也不影响托盘', () => {
  const harness = createHarness();
  harness.background.start();
  harness.events.length = 0;

  harness.background.setLaunchAtLogin(true);

  assert.deepEqual(harness.events, []);
  assert.equal(harness.background.isTrayAlive(), true);
});

test('setLaunchAtLogin：系统接口抛错时向上抛出', () => {
  const harness = createHarness({
    options: {
      loginItem: {
        getState: () => ({ supported: true, enabled: false, reason: '' }),
        setEnabled: () => { throw new Error('registry denied'); },
        wasLaunchedAtLogin: () => false
      }
    }
  });
  assert.throws(() => harness.background.setLaunchAtLogin(true), /registry denied/);
});

test('shouldShowMainWindowAtStartup：开机自启动拉起且后台开启时不显示主窗口', () => {
  for (const storedValue of [undefined, '1']) {
    const harness = createHarness({ storedValue, argv: ['app.exe', LAUNCH_ARGUMENT] });
    assert.equal(harness.background.shouldShowMainWindowAtStartup(), false, `存值 ${JSON.stringify(storedValue)}`);
  }
});

test('shouldShowMainWindowAtStartup：开机自启动拉起但后台已关闭时显示主窗口', () => {
  const harness = createHarness({ storedValue: '0', argv: ['app.exe', LAUNCH_ARGUMENT] });
  assert.equal(harness.background.shouldShowMainWindowAtStartup(), true);
});

test('shouldShowMainWindowAtStartup：用户手动启动时显示主窗口', () => {
  for (const storedValue of [undefined, '1', '0']) {
    const harness = createHarness({ storedValue, argv: ['app.exe'] });
    assert.equal(harness.background.shouldShowMainWindowAtStartup(), true, `存值 ${JSON.stringify(storedValue)}`);
  }
});

test('shouldShowMainWindowAtStartup：把构造时注入的 argv 交给登录项判断', () => {
  const argv = ['app.exe', '--flag'];
  const harness = createHarness({ argv });
  harness.background.shouldShowMainWindowAtStartup();
  assert.equal(harness.loginCalls.wasLaunchedAtLogin.length, 1);
  assert.equal(harness.loginCalls.wasLaunchedAtLogin[0], argv);
});

test('shouldShowMainWindowAtStartup：运行方式不允许时一律显示主窗口，不查登录项', () => {
  const harness = createHarness({ runtimeAllowed: false, argv: ['app.exe', LAUNCH_ARGUMENT] });
  assert.equal(harness.background.shouldShowMainWindowAtStartup(), true);
  assert.deepEqual(harness.loginCalls.wasLaunchedAtLogin, []);
});

test('shouldShowMainWindowAtStartup：判断过程抛错时显示主窗口', () => {
  const loginThrows = createHarness({
    options: {
      loginItem: {
        getState: () => ({ supported: true, enabled: false, reason: '' }),
        setEnabled: () => ({ supported: true, enabled: false, reason: '' }),
        wasLaunchedAtLogin: () => { throw new Error('login item unavailable'); }
      }
    }
  });
  assert.equal(loginThrows.background.shouldShowMainWindowAtStartup(), true);

  const databaseThrows = createHarness({ argv: ['app.exe', LAUNCH_ARGUMENT] });
  databaseThrows.getSettingError = new Error('database is locked');
  assert.equal(databaseThrows.background.shouldShowMainWindowAtStartup(), true);
});

test('shouldHideOnClose：托盘存活时隐藏，退出流程放行后不再隐藏', () => {
  const harness = createHarness();
  harness.background.start();

  assert.equal(harness.background.shouldHideOnClose({ quitPreparationComplete: false, normalQuitContinuation: false }), true);
  assert.equal(harness.background.shouldHideOnClose({}), true);
  assert.equal(harness.background.shouldHideOnClose(), true);
  assert.equal(harness.background.shouldHideOnClose({ quitPreparationComplete: true, normalQuitContinuation: false }), false);
  assert.equal(harness.background.shouldHideOnClose({ quitPreparationComplete: false, normalQuitContinuation: true }), false);
});

test('shouldHideOnClose：托盘不存在时不隐藏，即使设置是开启', () => {
  const harness = createHarness({ storedValue: '1' });
  assert.equal(harness.background.isBackgroundEnabled(), true);
  assert.equal(harness.background.shouldHideOnClose({ quitPreparationComplete: false, normalQuitContinuation: false }), false);
});

test('shouldHideOnClose：调用方传入的 trayAlive 不能顶替真实托盘状态', () => {
  const withoutTray = createHarness();
  assert.equal(withoutTray.background.shouldHideOnClose({ trayAlive: true }), false);

  const withTray = createHarness();
  withTray.background.start();
  assert.equal(withTray.background.shouldHideOnClose({ trayAlive: false }), true);
});

test('shouldHideOnClose：托盘被外部销毁后不再隐藏', () => {
  const harness = createHarness();
  harness.background.start();
  harness.trays[0].destroyed = true;
  assert.equal(harness.background.shouldHideOnClose({}), false);
});

test('shouldHideOnClose：dispose 之后不再隐藏', () => {
  const harness = createHarness();
  harness.background.start();
  harness.background.dispose();
  assert.equal(harness.trays[0].destroyed, true);
  assert.equal(harness.background.isTrayAlive(), false);
  assert.equal(harness.background.shouldHideOnClose({}), false);
});

test('dispose：托盘销毁抛错时不向上抛，只留痕；未建托盘时也可调用', () => {
  const never = createHarness();
  assert.doesNotThrow(() => never.background.dispose());

  const harness = createHarness();
  harness.background.start();
  harness.trays[0].destroy = () => { throw new Error('destroy failed'); };

  assert.doesNotThrow(() => harness.background.dispose());
  assert.equal(harness.logs.length, 1);
  assert.equal(harness.logs[0].level, 'warning');
  assert.deepEqual(harness.logs[0].details, ['destroy failed']);
});

test('dispose：不改动数据库里的设置', () => {
  const harness = createHarness();
  harness.background.start();
  harness.background.dispose();
  assert.deepEqual(harness.setSettingEvents(), []);
  assert.equal(harness.background.isBackgroundEnabled(), true);
});

test('getSettings：缺省状态下的字段与取值', () => {
  const harness = createHarness();
  const settings = harness.background.getSettings();
  assert.deepEqual(Object.keys(settings).sort(), SETTINGS_KEYS);
  assert.deepEqual(settings, {
    status: 'success',
    backgroundEnabled: true,
    trayActive: false,
    launchAtLogin: false,
    launchAtLoginSupported: true,
    launchAtLoginReason: ''
  });
});

test('getSettings：反映托盘、后台开关与登录项的当前状态', async () => {
  const harness = createHarness({ loginState: { supported: true, enabled: true, reason: '' } });
  harness.background.start();
  assert.deepEqual(harness.background.getSettings(), {
    status: 'success',
    backgroundEnabled: true,
    trayActive: true,
    launchAtLogin: true,
    launchAtLoginSupported: true,
    launchAtLoginReason: ''
  });

  await harness.background.setBackgroundEnabled(false);
  harness.loginState.enabled = false;
  assert.deepEqual(harness.background.getSettings(), {
    status: 'success',
    backgroundEnabled: false,
    trayActive: false,
    launchAtLogin: false,
    launchAtLoginSupported: true,
    launchAtLoginReason: ''
  });
});

test('getSettings：登录项不支持时带出原因', () => {
  const harness = createHarness({ loginState: { supported: false, enabled: false, reason: '开发版不支持开机自启动' } });
  const settings = harness.background.getSettings();
  assert.equal(settings.status, 'success');
  assert.equal(settings.launchAtLogin, false);
  assert.equal(settings.launchAtLoginSupported, false);
  assert.equal(settings.launchAtLoginReason, '开发版不支持开机自启动');
});

test('getSettings：登录项没有给原因时 launchAtLoginReason 为空串', () => {
  const harness = createHarness({ loginState: { supported: true, enabled: true } });
  assert.equal(harness.background.getSettings().launchAtLoginReason, '');
});

test('getSettings：运行方式不允许时开机自启动显示为不支持，且不查询系统', () => {
  const harness = createHarness({ runtimeAllowed: false, loginState: { supported: true, enabled: true, reason: '' } });

  const settings = harness.background.getSettings();

  assert.equal(settings.status, 'success');
  assert.equal(settings.backgroundEnabled, true);
  assert.equal(settings.trayActive, false);
  assert.equal(settings.launchAtLogin, false);
  assert.equal(settings.launchAtLoginSupported, false);
  assert.equal(settings.launchAtLoginReason, '当前运行方式不支持开机自启动');
  assert.equal(harness.loginCalls.getState, 0);
});

test('getSettings：读取登录项抛错时显示为不支持并留痕，不向上抛', () => {
  const harness = createHarness({
    options: {
      loginItem: {
        getState: () => { throw new Error('registry denied'); },
        setEnabled: () => ({ supported: true, enabled: false, reason: '' }),
        wasLaunchedAtLogin: () => false
      }
    }
  });

  const settings = harness.background.getSettings();

  assert.equal(settings.status, 'success');
  assert.equal(settings.launchAtLogin, false);
  assert.equal(settings.launchAtLoginSupported, false);
  assert.equal(settings.launchAtLoginReason, '读取开机自启动状态失败');
  assert.equal(harness.logs.length, 1);
  assert.equal(harness.logs[0].level, 'warning');
  assert.equal(harness.logs[0].source, 'main');
  assert.equal(harness.logs[0].domain, 'app-background');
  assert.deepEqual(harness.logs[0].details, ['registry denied']);
});

test('getSettings：读后台开关失败时向上抛出，不伪造默认值', () => {
  const harness = createHarness();
  harness.getSettingError = new Error('database is locked');
  assert.throws(() => harness.background.getSettings(), /database is locked/);
});
