'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BACKGROUND_LAUNCH_ARGUMENT,
  createLoginItem
} = require('../../../../src/main-process/app-background/login-item');

const INSTALLED_EXEC_PATH = 'C:\\Program Files\\App\\app.exe';
const PORTABLE_EXEC_PATH = 'D:\\tools\\app-portable.exe';

// 按「登记目标」记录系统登录项的桩：同一路径 + 参数才算同一条登记，贴近 Windows 上的行为。
function createFakeApp({ wasOpenedAtLogin = false } = {}) {
  const registrations = new Map();
  const keyOf = (options) => JSON.stringify([(options && options.path) || '', (options && options.args) || []]);
  const calls = { get: [], set: [] };
  return {
    calls,
    registrations,
    getLoginItemSettings(...args) {
      calls.get.push(args);
      const options = args[0];
      return { openAtLogin: registrations.get(keyOf(options)) === true, wasOpenedAtLogin };
    },
    setLoginItemSettings(...args) {
      calls.set.push(args);
      const settings = args[0];
      registrations.set(keyOf(settings), settings.openAtLogin === true);
    }
  };
}

function createSubject({ distribution, platform, env = {}, execPath = INSTALLED_EXEC_PATH, app = createFakeApp() }) {
  const loginItem = createLoginItem({
    app,
    getDistribution: () => distribution,
    env,
    execPath,
    platform
  });
  return { app, loginItem };
}

test('登记参数为 --background-launch', () => {
  assert.equal(BACKGROUND_LAUNCH_ARGUMENT, '--background-launch');
});

test('开发版：不支持开机自启动，读写都不触碰系统登录项', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const { app, loginItem } = createSubject({ distribution: 'development', platform });
    assert.deepEqual(loginItem.getState(), { supported: false, enabled: false, reason: '开发版不支持开机自启动' });
    assert.deepEqual(loginItem.setEnabled(true), { supported: false, enabled: false, reason: '开发版不支持开机自启动' });
    assert.deepEqual(app.calls.get, [], platform);
    assert.deepEqual(app.calls.set, [], platform);
  }
});

test('Windows 安装版：登记当前可执行文件并带 --background-launch', () => {
  const { app, loginItem } = createSubject({ distribution: 'nsis', platform: 'win32' });

  assert.deepEqual(loginItem.getState(), { supported: true, enabled: false, reason: '' });
  assert.deepEqual(app.calls.get, [[{ path: INSTALLED_EXEC_PATH, args: ['--background-launch'] }]]);

  assert.deepEqual(loginItem.setEnabled(true), { supported: true, enabled: true, reason: '' });
  assert.deepEqual(app.calls.set, [[{ path: INSTALLED_EXEC_PATH, args: ['--background-launch'], openAtLogin: true }]]);
});

test('Windows 安装版：写入后用同一路径和参数回读，取消后回读为未开启', () => {
  const { app, loginItem } = createSubject({ distribution: 'nsis', platform: 'win32' });

  loginItem.setEnabled(true);
  assert.deepEqual(app.calls.get.at(-1), [{ path: INSTALLED_EXEC_PATH, args: ['--background-launch'] }]);

  assert.deepEqual(loginItem.setEnabled(false), { supported: true, enabled: false, reason: '' });
  assert.deepEqual(app.calls.set.at(-1), [{ path: INSTALLED_EXEC_PATH, args: ['--background-launch'], openAtLogin: false }]);
  assert.deepEqual(loginItem.getState(), { supported: true, enabled: false, reason: '' });
});

test('Windows 安装版：即使环境里带着 PORTABLE_EXECUTABLE_FILE 也登记 execPath', () => {
  const { app, loginItem } = createSubject({
    distribution: 'nsis',
    platform: 'win32',
    env: { PORTABLE_EXECUTABLE_FILE: PORTABLE_EXEC_PATH }
  });
  loginItem.setEnabled(true);
  assert.equal(app.calls.set[0][0].path, INSTALLED_EXEC_PATH);
});

test('Windows 便携版：登记 PORTABLE_EXECUTABLE_FILE 而不是解压后的 execPath', () => {
  const { app, loginItem } = createSubject({
    distribution: 'portable',
    platform: 'win32',
    env: { PORTABLE_EXECUTABLE_FILE: PORTABLE_EXEC_PATH },
    execPath: 'C:\\Users\\u\\AppData\\Local\\Temp\\unpacked\\app.exe'
  });

  assert.deepEqual(loginItem.setEnabled(true), { supported: true, enabled: true, reason: '' });
  assert.deepEqual(app.calls.set, [[{ path: PORTABLE_EXEC_PATH, args: ['--background-launch'], openAtLogin: true }]]);
  assert.deepEqual(app.calls.get, [[{ path: PORTABLE_EXEC_PATH, args: ['--background-launch'] }]]);
});

test('Windows 便携版：PORTABLE_EXECUTABLE_FILE 前后空白会被去掉', () => {
  const { app, loginItem } = createSubject({
    distribution: 'portable',
    platform: 'win32',
    env: { PORTABLE_EXECUTABLE_FILE: `  ${PORTABLE_EXEC_PATH}  ` }
  });
  loginItem.getState();
  assert.equal(app.calls.get[0][0].path, PORTABLE_EXEC_PATH);
});

test('Windows 便携版：缺少 PORTABLE_EXECUTABLE_FILE 时不支持，且不回退到 execPath', () => {
  const envs = [undefined, null, {}, { PORTABLE_EXECUTABLE_FILE: '' }, { PORTABLE_EXECUTABLE_FILE: '   ' }, { PORTABLE_EXECUTABLE_DIR: 'D:\\tools' }];
  for (const env of envs) {
    const app = createFakeApp();
    const loginItem = createLoginItem({
      app,
      getDistribution: () => 'portable',
      env,
      execPath: INSTALLED_EXEC_PATH,
      platform: 'win32'
    });
    const expected = { supported: false, enabled: false, reason: '未能确定便携版程序的位置' };
    assert.deepEqual(loginItem.getState(), expected, JSON.stringify(env));
    assert.deepEqual(loginItem.setEnabled(true), expected, JSON.stringify(env));
    assert.deepEqual(app.calls.get, []);
    assert.deepEqual(app.calls.set, []);
  }
});

test('macOS：不带路径和参数，按应用自身登记', () => {
  const { app, loginItem } = createSubject({ distribution: 'darwin', platform: 'darwin', execPath: '/Applications/App.app/Contents/MacOS/App' });

  assert.deepEqual(loginItem.getState(), { supported: true, enabled: false, reason: '' });
  assert.deepEqual(app.calls.get, [[{}]]);

  assert.deepEqual(loginItem.setEnabled(true), { supported: true, enabled: true, reason: '' });
  assert.deepEqual(app.calls.set, [[{ openAtLogin: true }]]);

  assert.deepEqual(loginItem.setEnabled(false), { supported: true, enabled: false, reason: '' });
  assert.deepEqual(app.calls.set.at(-1), [{ openAtLogin: false }]);
});

test('其他平台：不支持开机自启动', () => {
  const { app, loginItem } = createSubject({ distribution: 'linux', platform: 'linux' });
  const expected = { supported: false, enabled: false, reason: '当前系统不支持开机自启动' };
  assert.deepEqual(loginItem.getState(), expected);
  assert.deepEqual(loginItem.setEnabled(true), expected);
  assert.deepEqual(app.calls.get, []);
  assert.deepEqual(app.calls.set, []);
});

test('getState：系统返回空值或缺少 openAtLogin 时视为未开启', () => {
  for (const systemResult of [null, undefined, {}, { openAtLogin: 0 }]) {
    const app = { getLoginItemSettings: () => systemResult, setLoginItemSettings() {} };
    const { loginItem } = createSubject({ distribution: 'nsis', platform: 'win32', app });
    assert.deepEqual(loginItem.getState(), { supported: true, enabled: false, reason: '' });
  }
});

test('setEnabled：只有布尔 true 才登记为开启', () => {
  const { app, loginItem } = createSubject({ distribution: 'nsis', platform: 'win32' });
  for (const value of ['true', 1, {}, undefined, null, false]) {
    loginItem.setEnabled(value);
    assert.equal(app.calls.set.at(-1)[0].openAtLogin, false, JSON.stringify(value));
  }
  loginItem.setEnabled(true);
  assert.equal(app.calls.set.at(-1)[0].openAtLogin, true);
});

test('setEnabled：返回值以系统回读为准，系统未接受时仍报告未开启', () => {
  const app = {
    setCalls: 0,
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings() { this.setCalls += 1; }
  };
  const { loginItem } = createSubject({ distribution: 'nsis', platform: 'win32', app });
  assert.deepEqual(loginItem.setEnabled(true), { supported: true, enabled: false, reason: '' });
  assert.equal(app.setCalls, 1);
});

test('setEnabled：系统接口抛错时向上抛出，不吞掉', () => {
  const app = {
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings() { throw new Error('registry denied'); }
  };
  const { loginItem } = createSubject({ distribution: 'nsis', platform: 'win32', app });
  assert.throws(() => loginItem.setEnabled(true), /registry denied/);
});

test('分发类型在每次调用时重新读取', () => {
  let distribution = 'development';
  const app = createFakeApp();
  const loginItem = createLoginItem({
    app,
    getDistribution: () => distribution,
    env: {},
    execPath: INSTALLED_EXEC_PATH,
    platform: 'win32'
  });
  assert.equal(loginItem.getState().supported, false);
  distribution = 'nsis';
  assert.equal(loginItem.getState().supported, true);
});

test('wasLaunchedAtLogin：Windows 启动参数带 --background-launch 时为真，不查询系统', () => {
  for (const distribution of ['nsis', 'portable']) {
    const { app, loginItem } = createSubject({ distribution, platform: 'win32' });
    assert.equal(loginItem.wasLaunchedAtLogin([INSTALLED_EXEC_PATH, '--background-launch']), true);
    assert.equal(loginItem.wasLaunchedAtLogin(['--background-launch', '--other']), true);
    assert.deepEqual(app.calls.get, []);
  }
});

test('wasLaunchedAtLogin：Windows 启动参数不带该参数时为假，系统标记不参与判断', () => {
  const app = createFakeApp({ wasOpenedAtLogin: true });
  const { loginItem } = createSubject({ distribution: 'nsis', platform: 'win32', app });
  assert.equal(loginItem.wasLaunchedAtLogin([INSTALLED_EXEC_PATH]), false);
  assert.equal(loginItem.wasLaunchedAtLogin([INSTALLED_EXEC_PATH, '--background-launch=1', 'background-launch']), false);
  assert.equal(loginItem.wasLaunchedAtLogin([]), false);
  assert.deepEqual(app.calls.get, []);
});

test('wasLaunchedAtLogin：argv 不是数组时不报错', () => {
  const { loginItem } = createSubject({ distribution: 'nsis', platform: 'win32' });
  for (const argv of [undefined, null, '--background-launch', { 0: '--background-launch' }]) {
    assert.equal(loginItem.wasLaunchedAtLogin(argv), false, JSON.stringify(argv));
  }
});

test('wasLaunchedAtLogin：macOS 以系统的 wasOpenedAtLogin 为准', () => {
  const opened = createSubject({ distribution: 'darwin', platform: 'darwin', app: createFakeApp({ wasOpenedAtLogin: true }) });
  assert.equal(opened.loginItem.wasLaunchedAtLogin(['/Applications/App.app/Contents/MacOS/App']), true);
  assert.equal(opened.app.calls.get.length, 1);

  const manual = createSubject({ distribution: 'darwin', platform: 'darwin', app: createFakeApp({ wasOpenedAtLogin: false }) });
  assert.equal(manual.loginItem.wasLaunchedAtLogin(['/Applications/App.app/Contents/MacOS/App']), false);
});

test('wasLaunchedAtLogin：macOS 系统返回空值时为假', () => {
  for (const systemResult of [null, undefined, {}]) {
    const app = { getLoginItemSettings: () => systemResult };
    const { loginItem } = createSubject({ distribution: 'darwin', platform: 'darwin', app });
    assert.equal(loginItem.wasLaunchedAtLogin([]), false);
  }
});

test('wasLaunchedAtLogin：macOS 查询系统抛错时为假', () => {
  const app = { getLoginItemSettings() { throw new Error('login items unavailable'); } };
  const { loginItem } = createSubject({ distribution: 'darwin', platform: 'darwin', app });
  assert.equal(loginItem.wasLaunchedAtLogin([]), false);
});

test('wasLaunchedAtLogin：开发版不带启动参数时恒为假，macOS 上也不查询系统', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const app = createFakeApp({ wasOpenedAtLogin: true });
    const { loginItem } = createSubject({ distribution: 'development', platform, app });
    assert.equal(loginItem.wasLaunchedAtLogin(['electron', '.']), false, platform);
    assert.equal(loginItem.wasLaunchedAtLogin(undefined), false, platform);
    assert.deepEqual(app.calls.get, [], platform);
  }
});

// 启动参数是显式指令：开发版不会登记自启动，但手动带上该参数时同样按静默启动处理（便于本机验证）。
test('wasLaunchedAtLogin：开发版手动带 --background-launch 时为真', () => {
  for (const platform of ['darwin', 'win32']) {
    const { loginItem } = createSubject({ distribution: 'development', platform });
    assert.equal(loginItem.wasLaunchedAtLogin(['electron', '.', '--background-launch']), true, platform);
  }
});

test('wasLaunchedAtLogin：其他平台不带启动参数时为假', () => {
  const app = createFakeApp({ wasOpenedAtLogin: true });
  const { loginItem } = createSubject({ distribution: 'linux', platform: 'linux', app });
  assert.equal(loginItem.wasLaunchedAtLogin(['/opt/app/app']), false);
  assert.deepEqual(app.calls.get, []);
});
