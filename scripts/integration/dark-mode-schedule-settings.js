// 定时深色模式设置集成验证。
// 覆盖真实 Preload → Main handler → 调度器 → AppDatabase 持久化、重启重判、
// 失败不改主题、坏配置使用新默认，以及已有背景配置和图片文件保全。
// v3.2.17：深浅度独立保存、广播、窗口底色、建窗 argv → Preload 首帧值与重启读回。
// Main 的生产 handler / 初始化源码直接执行于隔离 VM，所有数据库和文件均在临时目录。
// 用法：node scripts/integration/dark-mode-schedule-settings.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { AppDatabase } = require('../../src/backend/database');
const { createDarkModeScheduler, resolveWindowBackgroundColor } = require('../../src/main-process/dark-mode-scheduler');
const { DEFAULT_DARK_MODE_SCHEDULE } = require('../../src/shared/dark-mode-schedule');

const repoRoot = path.resolve(__dirname, '../..');
const mainSource = fs.readFileSync(path.join(repoRoot, 'src/main.js'), 'utf8');
const preloadSource = fs.readFileSync(path.join(repoRoot, 'src/preload.js'), 'utf8');
const enabled = { ...DEFAULT_DARK_MODE_SCHEDULE, enabled: true };
const localTime = (hour, minute) => new Date(2026, 8, 12, hour, minute);
const plain = (value) => JSON.parse(JSON.stringify(value));
let passed = 0;
const failures = [];

function sliceProductionSource(startText, endText) {
  const start = mainSource.indexOf(startText);
  const end = mainSource.indexOf(endText, start);
  assert.ok(start >= 0 && end > start, `缺少生产入口 ${startText}`);
  return mainSource.slice(start, end);
}

function bootRuntime(database, storageRoot, initialTime) {
  let currentTime = initialTime;
  let scheduler;
  let nextTimerId = 0;
  const timers = new Map();
  const handlers = new Map();
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async (channel, ...args) => {
    assert.ok(handlers.has(channel), `未注册 IPC ${channel}`);
    return handlers.get(channel)({}, ...args);
  };
  const app = new EventEmitter();
  app.getVersion = () => '3.2.8';
  const powerMonitor = new EventEmitter();
  const nativeTheme = { themeSource: 'system' };
  const window = {
    color: null,
    isDestroyed: () => false,
    setBackgroundColor(color) { this.color = color; },
    webContents: {
      isDestroyed: () => false,
      send: (channel, value) => ipcRenderer.emit(channel, { sender: 'main' }, value)
    }
  };
  const context = vm.createContext({
    database,
    app,
    powerMonitor,
    nativeTheme,
    BrowserWindow: { getAllWindows: () => [window] },
    createDarkModeScheduler(options) {
      scheduler = createDarkModeScheduler({
        ...options,
        now: () => currentTime,
        setTimeoutFn(callback, delay) {
          const id = ++nextTimerId;
          timers.set(id, { callback, delay });
          return id;
        },
        clearTimeoutFn: (id) => timers.delete(id)
      });
      return scheduler;
    },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    getEnumConfig: () => null,
    ensureStorageRoot: () => storageRoot,
    lastErrorReport: null,
    getAvailableCurrencyCodes: () => [],
    buildBackgroundPayload: () => database.getBackgroundConfig(),
    lastOwnAccountsMigrationError: null,
    releaseNotesState: null,
    process: { env: {} },
    fs,
    // 建窗选项切片所需的最小依赖；不创建真实窗口。
    resolveWindowBackgroundColor,
    path,
    __dirname: '/fixture/src',
    windowIcon: null
  });
  vm.runInContext(`let darkModeScheduler; ${sliceProductionSource(
    '    darkModeScheduler = createDarkModeScheduler({',
    '    markStartupMetric(STARTUP_METRIC_MARKS.databaseReady);'
  )}`, context);
  vm.runInContext(sliceProductionSource(
    "  ipcMain.handle('app:get-info',",
    "  ipcMain.handle('settings:set-current-module',"
  ), context);

  const loadPreload = (argv) => {
    let api;
    vm.runInNewContext(preloadSource, {
      process: { env: {}, argv },
      require: (name) => {
        assert.equal(name, 'electron');
        return {
          ipcRenderer,
          contextBridge: {
            exposeInMainWorld: (key, value) => { if (key === 'desktopApi') api = value; }
          }
        };
      }
    });
    return api;
  };
  const desktopApi = loadPreload(undefined);
  const windowOptionsSource = sliceProductionSource(
    '  const appearance = darkModeScheduler.refresh();',
    '  if (process.env.APP_CAPTURE_PATH) {'
  );
  return {
    desktopApi, scheduler, nativeTheme, window, app, powerMonitor, timers, loadPreload,
    buildWindowOptions: () => vm.runInContext(`(() => {\n${windowOptionsSource}\nreturn windowOptions;\n})()`, context),
    setTime: (date) => { currentTime = date; }
  };
}

async function check(label, callback) {
  try {
    await callback();
    passed += 1;
    console.log(`PASS ${label}`);
  } catch (error) {
    failures.push(`${label}: ${error.stack || error}`);
    console.error(`FAIL ${label}: ${error.message}`);
  }
}

async function run() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dark-mode-schedule-'));
  const dbPath = path.join(tempDir, 'tool-data.sqlite');
  const imagePath = path.join(tempDir, 'background.png');
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYXsAAAAASUVORK5CYII=', 'base64');
  const background = { type: 'image', color: '#e8f0fa', imagePath, imageName: 'background.png' };
  let database;
  let runtime;
  try {
    fs.writeFileSync(imagePath, imageBytes);
    database = new AppDatabase(dbPath);
    database.init();
    database.ensureUiStyleDefault();
    database.setBackgroundConfig(background);
    runtime = bootRuntime(database, tempDir, localTime(23, 0));

    await check('新默认精确为开启 17:30–07:00，白天和夜间冷启动读取不写默认键', async () => {
      assert.deepEqual(DEFAULT_DARK_MODE_SCHEDULE, { enabled: true, startTime: '17:30', endTime: '07:00' });
      for (const [hour, minute, theme] of [
        [17, 29, 'light'], [17, 30, 'dark'], [23, 59, 'dark'], [0, 0, 'dark'],
        [6, 59, 'dark'], [7, 0, 'light'], [23, 0, 'dark']
      ]) {
        runtime.scheduler.stop();
        runtime = bootRuntime(database, tempDir, localTime(hour, minute));
        const info = await runtime.desktopApi.app.getInfo();
        assert.deepEqual(plain(info.darkModeSchedule), DEFAULT_DARK_MODE_SCHEDULE);
        assert.equal(info.effectiveTheme, theme);
        assert.equal(runtime.nativeTheme.themeSource, theme);
        assert.equal(runtime.window.color, theme === 'dark' ? '#111419' : '#f9fafc');
        assert.equal(database.db.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE setting_key = 'dark_mode_schedule'").get().n, 0);
      }
    });

    await check('真实 Preload/Main 保存完整配置、推送一致快照并更新窗口底色', async () => {
      await runtime.desktopApi.settings.setDarkModeSchedule({ ...enabled, enabled: false });
      const events = [];
      const cancel = runtime.desktopApi.settings.onDarkModeScheduleChanged((snapshot) => events.push(snapshot));
      const response = await runtime.desktopApi.settings.setDarkModeSchedule(enabled);
      assert.equal(response.status, 'ok');
      assert.equal(response.effectiveTheme, 'dark');
      assert.deepEqual(plain(response.darkModeSchedule), enabled);
      assert.equal(events.length, 1);
      assert.equal(events[0].themeRevision, response.themeRevision);
      assert.equal(runtime.nativeTheme.themeSource, 'dark');
      assert.equal(runtime.window.color, '#111419');
      const raw = database.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'dark_mode_schedule'").get().setting_value;
      assert.deepEqual(JSON.parse(raw), enabled);
      const unchanged = await runtime.desktopApi.settings.setDarkModeSchedule(enabled);
      assert.equal(unchanged.themeRevision, response.themeRevision);
      assert.equal(events.length, 1);
      cancel();
      const off = await runtime.desktopApi.settings.setDarkModeSchedule({ ...enabled, enabled: false });
      assert.equal(off.effectiveTheme, 'light');
      assert.equal(events.length, 1);
      await runtime.desktopApi.settings.setDarkModeSchedule(enabled);
    });

    await check('非法配置与真实 SQLite 写入失败保持原配置、revision 和主题', async () => {
      const before = runtime.scheduler.getSnapshot();
      const invalid = await runtime.desktopApi.settings.setDarkModeSchedule({ ...enabled, endTime: enabled.startTime });
      assert.equal(invalid.status, 'failed');
      assert.match(invalid.message, /不能相同/);
      database.db.exec('PRAGMA query_only = ON');
      try {
        const failed = await runtime.desktopApi.settings.setDarkModeSchedule({ ...enabled, enabled: false });
        assert.equal(failed.status, 'failed');
        assert.ok(failed.message.length > 0);
      } finally {
        database.db.exec('PRAGMA query_only = OFF');
      }
      assert.deepEqual(runtime.scheduler.getSnapshot(), before);
      assert.deepEqual(database.getDarkModeSchedule(), enabled);
      assert.equal(runtime.nativeTheme.themeSource, 'dark');
    });

    await check('关闭再打开真实数据库恢复配置，当前时间决定启动有效主题', async () => {
      runtime.scheduler.stop();
      database.close();
      database = new AppDatabase(dbPath);
      database.init();
      runtime = bootRuntime(database, tempDir, localTime(6, 0));
      const info = await runtime.desktopApi.app.getInfo();
      assert.deepEqual(plain(info.darkModeSchedule), enabled);
      assert.equal(info.effectiveTheme, 'dark');
      assert.equal(runtime.nativeTheme.themeSource, 'dark');
      runtime.setTime(localTime(6, 59));
      runtime.powerMonitor.emit('resume');
      assert.equal(runtime.scheduler.getSnapshot().effectiveTheme, 'dark');
      runtime.setTime(localTime(7, 0));
      runtime.powerMonitor.emit('resume');
      assert.equal(runtime.scheduler.getSnapshot().effectiveTheme, 'light');
      runtime.setTime(localTime(17, 29));
      runtime.app.emit('browser-window-focus');
      assert.equal(runtime.scheduler.getSnapshot().effectiveTheme, 'light');
      runtime.setTime(localTime(17, 30));
      runtime.app.emit('browser-window-focus');
      assert.equal(runtime.scheduler.getSnapshot().effectiveTheme, 'dark');
      assert.equal(runtime.timers.size, 1);
    });

    await check('坏 JSON 和非法历史配置只在读取时回退，不改写原记录', () => {
      const writeRaw = database.db.prepare("UPDATE app_settings SET setting_value = ? WHERE setting_key = 'dark_mode_schedule'");
      for (const raw of ['{broken', 'null', '[]', '{"enabled":false}', '{"enabled":true,"startTime":"24:00","endTime":"06:00"}']) {
        writeRaw.run(raw);
        assert.deepEqual(database.getDarkModeSchedule(), DEFAULT_DARK_MODE_SCHEDULE);
        assert.equal(database.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'dark_mode_schedule'").get().setting_value, raw);
      }
      runtime.scheduler.stop();
      runtime = bootRuntime(database, tempDir, localTime(23, 0));
      assert.equal(runtime.nativeTheme.themeSource, 'dark');
    });

    await check('真实数据库重开保留旧关闭、旧开启、自定义及新版用户停用配置', async () => {
      for (const [config, hour, minute, theme] of [
        [{ enabled: false, startTime: '18:30', endTime: '06:00' }, 23, 0, 'light'],
        [{ enabled: true, startTime: '18:30', endTime: '06:00' }, 17, 30, 'light'],
        [{ enabled: true, startTime: '21:15', endTime: '08:30' }, 8, 0, 'dark'],
        [{ ...enabled, enabled: false }, 23, 0, 'light']
      ]) {
        database.setDarkModeSchedule(config);
        const before = database.db.prepare('SELECT * FROM app_settings ORDER BY setting_key').all();
        runtime.scheduler.stop();
        database.close();
        database = new AppDatabase(dbPath);
        database.init();
        runtime = bootRuntime(database, tempDir, localTime(hour, minute));
        const info = await runtime.desktopApi.app.getInfo();
        assert.deepEqual(plain(info.darkModeSchedule), config);
        assert.equal(info.effectiveTheme, theme);
        assert.deepEqual(database.db.prepare('SELECT * FROM app_settings ORDER BY setting_key').all(), before);
      }
    });

    await check('深浅度缺省为 0；真实 Preload/Main 保存、推送、更新窗口底色，失败不改，重开读回并经 argv 交给 Preload', async () => {
      const lightnessRow = () => database.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'dark_mode_lightness'").get();
      runtime.scheduler.stop();
      runtime = bootRuntime(database, tempDir, localTime(23, 0));
      await runtime.desktopApi.settings.setDarkModeSchedule(enabled);
      const initial = await runtime.desktopApi.app.getInfo();
      assert.equal(initial.darkModeLightness, 0);
      assert.equal(lightnessRow(), undefined);
      assert.equal(runtime.window.color, '#111419');
      assert.equal(runtime.desktopApi.settings.initialDarkModeLightness, 0);
      assert.deepEqual(plain(runtime.buildWindowOptions().webPreferences.additionalArguments), ['--dark-mode-lightness=0']);

      const events = [];
      const cancel = runtime.desktopApi.settings.onDarkModeScheduleChanged((snapshot) => events.push(snapshot));
      const saved = await runtime.desktopApi.settings.setDarkModeLightness(100);
      cancel();
      assert.equal(saved.status, 'ok');
      assert.equal(saved.darkModeLightness, 100);
      assert.equal(saved.themeRevision, initial.themeRevision + 1);
      assert.deepEqual(plain(saved.darkModeSchedule), enabled);
      assert.deepEqual(events.map((event) => [event.darkModeLightness, event.themeRevision]), [[100, saved.themeRevision]]);
      assert.equal(runtime.window.color, '#383d46');
      assert.equal(lightnessRow().setting_value, '100');
      assert.deepEqual(database.getDarkModeSchedule(), enabled);

      const before = runtime.scheduler.getSnapshot();
      for (const value of [101, -1, 1.5, '50', null]) {
        const invalid = await runtime.desktopApi.settings.setDarkModeLightness(value);
        assert.equal(invalid.status, 'failed');
        assert.match(invalid.message, /0 到 100 的整数/);
      }
      database.db.exec('PRAGMA query_only = ON');
      try {
        const failed = await runtime.desktopApi.settings.setDarkModeLightness(20);
        assert.equal(failed.status, 'failed');
        assert.ok(failed.message.length > 0);
      } finally {
        database.db.exec('PRAGMA query_only = OFF');
      }
      assert.deepEqual(runtime.scheduler.getSnapshot(), before);
      assert.equal(lightnessRow().setting_value, '100');
      assert.equal(runtime.window.color, '#383d46');

      // 修改定时配置保留深浅度；浅色时窗口为浅色底色。
      const off = await runtime.desktopApi.settings.setDarkModeSchedule({ ...enabled, enabled: false });
      assert.equal(off.darkModeLightness, 100);
      assert.equal(runtime.window.color, '#f9fafc');
      await runtime.desktopApi.settings.setDarkModeSchedule(enabled);

      runtime.scheduler.stop();
      database.close();
      database = new AppDatabase(dbPath);
      database.init();
      runtime = bootRuntime(database, tempDir, localTime(23, 0));
      const reopened = await runtime.desktopApi.app.getInfo();
      assert.equal(reopened.darkModeLightness, 100);
      assert.equal(runtime.window.color, '#383d46');
      const windowOptions = runtime.buildWindowOptions();
      assert.equal(windowOptions.backgroundColor, '#383d46');
      assert.deepEqual(plain(windowOptions.webPreferences.additionalArguments), ['--dark-mode-lightness=100']);
      assert.equal(runtime.loadPreload(['electron', ...windowOptions.webPreferences.additionalArguments]).settings.initialDarkModeLightness, 100);
      for (const argv of [['--dark-mode-lightness=101'], ['--dark-mode-lightness=abc'], ['--dark-mode-lightness=-1'], []]) {
        assert.equal(runtime.loadPreload(argv).settings.initialDarkModeLightness, 0, JSON.stringify(argv));
      }
      runtime.setTime(localTime(12, 0));
      runtime.app.emit('browser-window-focus');
      assert.equal(runtime.buildWindowOptions().backgroundColor, '#f9fafc');
    });

    await check('损坏的深浅度只在读取时回退为 0，不改写原记录', () => {
      const writeRaw = database.db.prepare("UPDATE app_settings SET setting_value = ? WHERE setting_key = 'dark_mode_lightness'");
      for (const raw of ['abc', '101', '-1', '1.5', '', '0100']) {
        writeRaw.run(raw);
        assert.equal(database.getDarkModeLightness(), 0, raw);
        assert.equal(database.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'dark_mode_lightness'").get().setting_value, raw);
      }
      writeRaw.run('100');
    });

    await check('动态背景特效缺省为不启用且不写默认键；真实 Preload/Main 保存、推送，失败不改，重开读回，坏值只在读取时回退', async () => {
      const dynamicRow = () => database.db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'dark_mode_dynamic_background'").get();
      const initial = await runtime.desktopApi.app.getInfo();
      assert.equal(initial.dynamicBackgroundEnabled, false);
      assert.equal(dynamicRow(), undefined);

      const events = [];
      const cancel = runtime.desktopApi.settings.onDarkModeScheduleChanged((snapshot) => events.push(snapshot));
      const saved = await runtime.desktopApi.settings.setDynamicBackground(true);
      cancel();
      assert.equal(saved.status, 'ok');
      assert.equal(saved.dynamicBackgroundEnabled, true);
      assert.equal(saved.themeRevision, initial.themeRevision + 1);
      assert.equal(saved.darkModeLightness, initial.darkModeLightness);
      assert.deepEqual(plain(saved.darkModeSchedule), plain(initial.darkModeSchedule));
      assert.deepEqual(events.map((event) => [event.dynamicBackgroundEnabled, event.themeRevision]), [[true, saved.themeRevision]]);
      assert.equal(dynamicRow().setting_value, '1');

      const before = runtime.scheduler.getSnapshot();
      for (const value of [0, 1, 'false', null, undefined]) {
        const invalid = await runtime.desktopApi.settings.setDynamicBackground(value);
        assert.equal(invalid.status, 'failed');
        assert.match(invalid.message, /必须是布尔值/);
      }
      database.db.exec('PRAGMA query_only = ON');
      try {
        const failed = await runtime.desktopApi.settings.setDynamicBackground(false);
        assert.equal(failed.status, 'failed');
        assert.ok(failed.message.length > 0);
      } finally {
        database.db.exec('PRAGMA query_only = OFF');
      }
      assert.deepEqual(runtime.scheduler.getSnapshot(), before);
      assert.equal(dynamicRow().setting_value, '1');

      runtime.scheduler.stop();
      database.close();
      database = new AppDatabase(dbPath);
      database.init();
      runtime = bootRuntime(database, tempDir, localTime(23, 0));
      assert.equal((await runtime.desktopApi.app.getInfo()).dynamicBackgroundEnabled, true);

      const writeRaw = database.db.prepare("UPDATE app_settings SET setting_value = ? WHERE setting_key = 'dark_mode_dynamic_background'");
      for (const raw of ['true', 'false', '2', '', 'on']) {
        writeRaw.run(raw);
        assert.equal(database.getDynamicBackgroundEnabled(), false, raw);
        assert.equal(dynamicRow().setting_value, raw);
      }
      // 调度器快照仍是重开时读到的开启；存一次关闭把坏值改回规范取值。
      const restored = await runtime.desktopApi.settings.setDynamicBackground(false);
      assert.equal(restored.status, 'ok');
      assert.equal(dynamicRow().setting_value, '0');
      assert.equal(database.getDynamicBackgroundEnabled(), false);
    });

    await check('停用保留自定义时段，主题保存及读取不改写 Clear、背景或图片', async () => {
      const config = { enabled: false, startTime: '22:15', endTime: '07:45' };
      const result = await runtime.desktopApi.settings.setDarkModeSchedule(config);
      assert.equal(result.status, 'ok');
      assert.deepEqual(database.getDarkModeSchedule(), config);
      assert.equal(database.getUiStyle(), 'Clear');
      assert.deepEqual(database.getBackgroundConfig(), background);
      assert.deepEqual(fs.readFileSync(imagePath), imageBytes);
      runtime.scheduler.stop();
      assert.equal(runtime.timers.size, 0);
      assert.equal(runtime.app.listenerCount('browser-window-focus'), 0);
      assert.equal(runtime.powerMonitor.listenerCount('resume'), 0);
    });
  } finally {
    if (runtime) runtime.scheduler.stop();
    if (database && database.db) database.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  console.log(`==== ${passed}/${passed + failures.length} PASS ====`);
  if (failures.length) {
    console.error('FAILURES\n' + failures.join('\n'));
    process.exitCode = 1;
  }
}

run().catch((error) => {
  console.error('FAILURES', error);
  process.exitCode = 1;
});
