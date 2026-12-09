'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isBackgroundRuntimeAllowed,
  shouldHideMainWindowOnClose
} = require('../../../../src/main-process/app-background/close-policy');

test('点主窗口 ×：只有托盘存活且退出流程未放行时才隐藏到托盘', () => {
  const cases = [
    // [托盘存活, 退出准备完成, 正常退出续行, 是否隐藏]
    [true, false, false, true],
    [true, true, false, false],
    [true, false, true, false],
    [true, true, true, false],
    [false, false, false, false],
    [false, true, false, false],
    [false, false, true, false],
    [false, true, true, false]
  ];
  for (const [trayAlive, quitPreparationComplete, normalQuitContinuation, expected] of cases) {
    assert.equal(
      shouldHideMainWindowOnClose({ trayAlive, quitPreparationComplete, normalQuitContinuation }),
      expected,
      `trayAlive=${trayAlive} quitPreparationComplete=${quitPreparationComplete} normalQuitContinuation=${normalQuitContinuation}`
    );
  }
});

test('点主窗口 ×：退出状态字段缺省时视为不在退出流程', () => {
  assert.equal(shouldHideMainWindowOnClose({ trayAlive: true }), true);
  assert.equal(
    shouldHideMainWindowOnClose({ trayAlive: true, quitPreparationComplete: undefined, normalQuitContinuation: null }),
    true
  );
});

test('点主窗口 ×：没有托盘信息时不隐藏，避免窗口藏起来找不回', () => {
  assert.equal(shouldHideMainWindowOnClose(), false);
  assert.equal(shouldHideMainWindowOnClose({}), false);
  assert.equal(shouldHideMainWindowOnClose({ quitPreparationComplete: false, normalQuitContinuation: false }), false);
});

test('点主窗口 ×：托盘存活只认布尔 true，其他真值不算', () => {
  for (const trayAlive of [1, 'true', {}, []]) {
    assert.equal(shouldHideMainWindowOnClose({ trayAlive }), false, `trayAlive=${JSON.stringify(trayAlive)}`);
  }
});

test('后台常驻运行方式：普通运行允许', () => {
  assert.equal(isBackgroundRuntimeAllowed({ packagedRuntimeModeSelected: false, env: {} }), true);
  assert.equal(isBackgroundRuntimeAllowed({ env: { PATH: '/usr/bin', NODE_ENV: 'production' } }), true);
});

test('后台常驻运行方式：参数或环境变量缺省时允许', () => {
  assert.equal(isBackgroundRuntimeAllowed(), true);
  assert.equal(isBackgroundRuntimeAllowed({}), true);
  assert.equal(isBackgroundRuntimeAllowed({ packagedRuntimeModeSelected: false, env: null }), true);
});

test('后台常驻运行方式：打包 canary 模式不允许', () => {
  assert.equal(isBackgroundRuntimeAllowed({ packagedRuntimeModeSelected: true, env: {} }), false);
  assert.equal(isBackgroundRuntimeAllowed({ packagedRuntimeModeSelected: true }), false);
});

test('后台常驻运行方式：预览截图（APP_CAPTURE_PATH）不允许', () => {
  assert.equal(isBackgroundRuntimeAllowed({ env: { APP_CAPTURE_PATH: '/tmp/capture.png' } }), false);
});

test('后台常驻运行方式：启动测量自动退出只有 APP_STARTUP_MEASURE_AUTO_QUIT 等于 1 才不允许', () => {
  assert.equal(isBackgroundRuntimeAllowed({ env: { APP_STARTUP_MEASURE_AUTO_QUIT: '1' } }), false);
  for (const value of ['0', '', 'true', 'yes', '11', ' 1', 1]) {
    assert.equal(
      isBackgroundRuntimeAllowed({ env: { APP_STARTUP_MEASURE_AUTO_QUIT: value } }),
      true,
      `APP_STARTUP_MEASURE_AUTO_QUIT=${JSON.stringify(value)}`
    );
  }
});

test('后台常驻运行方式：启动指标输出（APP_STARTUP_METRICS_PATH）不允许', () => {
  assert.equal(isBackgroundRuntimeAllowed({ env: { APP_STARTUP_METRICS_PATH: '/tmp/metrics.json' } }), false);
});

test('后台常驻运行方式：路径类环境变量为空串时不算命中', () => {
  assert.equal(isBackgroundRuntimeAllowed({ env: { APP_CAPTURE_PATH: '', APP_STARTUP_METRICS_PATH: '' } }), true);
});

test('后台常驻运行方式：任一条件成立即不允许，与其余条件无关', () => {
  const blockers = [
    { packagedRuntimeModeSelected: true },
    { env: { APP_CAPTURE_PATH: '/tmp/capture.png' } },
    { env: { APP_STARTUP_MEASURE_AUTO_QUIT: '1' } },
    { env: { APP_STARTUP_METRICS_PATH: '/tmp/metrics.json' } }
  ];
  for (const first of blockers) {
    for (const second of blockers) {
      const input = {
        packagedRuntimeModeSelected: first.packagedRuntimeModeSelected === true || second.packagedRuntimeModeSelected === true,
        env: { ...first.env, ...second.env }
      };
      assert.equal(isBackgroundRuntimeAllowed(input), false, JSON.stringify(input));
    }
  }
});
