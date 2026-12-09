'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  POSITION_LEGACY_SETTING_KEYS,
  purgePositionLegacySideDatabase,
  purgePositionLegacyImportStaging
} = require('../../../src/main-process/position-legacy/data-purge');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SIDE_DB_FILES = ['position-data.sqlite', 'position-data.sqlite-wal', 'position-data.sqlite-shm', 'position-data.sqlite-journal'];

function temporary(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'position-legacy-purge-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function settingsStore(initial = {}) {
  const values = new Map(Object.entries(initial));
  const writes = [];
  return {
    values,
    writes,
    readSetting: (key) => values.get(key) || '',
    writeSetting: (key, value) => { writes.push([key, value]); values.set(key, value); }
  };
}

function collectLogs() {
  const entries = [];
  return { entries, log: (entry) => entries.push(entry) };
}

// 目录链接：Windows 普通账户没有创建符号链接的权限，改用联接点（不需要权限；被测逻辑对两者同样按链接处理）。
function linkDirectory(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

// 文件链接没有不需要权限的替代方式：Windows 上缺少权限时返回 false，调用方只跳过依赖它的断言。
function tryLinkFile(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (error) {
    if (process.platform === 'win32' && error && error.code === 'EPERM') return false;
    throw error;
  }
}

function positionRunRoot(userDataDir) {
  return path.join(userDataDir, 'run-data', 'position-reconciliation');
}

test('第一段：清空三个设置键并删除侧库及附属文件，其他文件与设置不动，重复执行无动作', (t) => {
  const userDataDir = temporary(t);
  const root = positionRunRoot(userDataDir);
  fs.mkdirSync(root, { recursive: true });
  for (const name of SIDE_DB_FILES) fs.writeFileSync(path.join(root, name), name);
  fs.writeFileSync(path.join(root, 'position-data.sqlite.bak'), 'keep');
  fs.mkdirSync(path.join(userDataDir, 'run-data', 'vcc-financial-op'), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'tool-data.sqlite'), 'main');
  const settings = settingsStore({
    position_reconciliation_side_db_checkpoint_v1: '{"a":1}',
    position_reconciliation_side_db_pending_v1: '{"b":2}',
    current_module: 'position-reconciliation-process'
  });
  const logs = collectLogs();

  const first = purgePositionLegacySideDatabase({ userDataDir, ...settings, log: logs.log });
  assert.deepEqual(first, { settingsCleared: 2, filesRemoved: 4, failures: [] });
  // 只写入原本非空的键；bootstrap 键原本为空，不产生写入。
  assert.deepEqual(settings.writes, [
    ['position_reconciliation_side_db_checkpoint_v1', ''],
    ['position_reconciliation_side_db_pending_v1', '']
  ]);
  for (const key of POSITION_LEGACY_SETTING_KEYS) assert.equal(settings.readSetting(key), '');
  assert.equal(settings.readSetting('current_module'), 'position-reconciliation-process');
  assert.deepEqual(fs.readdirSync(root), ['position-data.sqlite.bak']);
  assert.equal(fs.existsSync(path.join(userDataDir, 'run-data', 'vcc-financial-op')), true);
  assert.equal(fs.readFileSync(path.join(userDataDir, 'tool-data.sqlite'), 'utf8'), 'main');
  assert.deepEqual(logs.entries.map((entry) => entry.level), ['info']);
  assert.deepEqual(logs.entries[0].details, ['settingsCleared=2', 'filesRemoved=4']);

  const second = purgePositionLegacySideDatabase({ userDataDir, ...settings, log: logs.log });
  assert.deepEqual(second, { settingsCleared: 0, filesRemoved: 0, failures: [] });
  assert.equal(settings.writes.length, 2);
  assert.equal(logs.entries.length, 1);
});

test('第一段：数据目录下没有平盘数据时不写设置、不记日志', (t) => {
  const userDataDir = temporary(t);
  const settings = settingsStore();
  const logs = collectLogs();
  assert.deepEqual(
    purgePositionLegacySideDatabase({ userDataDir, ...settings, log: logs.log }),
    { settingsCleared: 0, filesRemoved: 0, failures: [] }
  );
  assert.deepEqual(settings.writes, []);
  assert.deepEqual(logs.entries, []);
});

test('第一段：文件被占用或设置写入失败时不抛出，记录失败并继续处理其余项', (t) => {
  const userDataDir = temporary(t);
  const root = positionRunRoot(userDataDir);
  fs.mkdirSync(root, { recursive: true });
  for (const name of SIDE_DB_FILES.slice(0, 3)) fs.writeFileSync(path.join(root, name), name);
  const settings = settingsStore({
    position_reconciliation_side_db_checkpoint_v1: 'x',
    position_reconciliation_side_db_pending_v1: 'y'
  });
  const writeSetting = (key, value) => {
    if (key === 'position_reconciliation_side_db_checkpoint_v1') {
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
    }
    settings.writeSetting(key, value);
  };
  const busy = new Map([['position-data.sqlite', 'EBUSY'], ['position-data.sqlite-wal', 'EPERM']]);
  const fsImpl = {
    lstatSync: fs.lstatSync,
    realpathSync: fs.realpathSync,
    unlinkSync(target) {
      const code = busy.get(path.basename(target));
      if (code) throw Object.assign(new Error(`${code}: resource busy or locked`), { code });
      fs.unlinkSync(target);
    }
  };
  const logs = collectLogs();

  const result = purgePositionLegacySideDatabase({
    userDataDir, readSetting: settings.readSetting, writeSetting, fsImpl, log: logs.log
  });
  assert.equal(result.settingsCleared, 1);
  assert.equal(result.filesRemoved, 1);
  assert.deepEqual(result.failures, [
    'setting=position_reconciliation_side_db_checkpoint_v1 code=ERR_SQLITE_ERROR',
    'file=position-data.sqlite code=EBUSY',
    'file=position-data.sqlite-wal code=EPERM'
  ]);
  assert.deepEqual(fs.readdirSync(root).sort(), ['position-data.sqlite', 'position-data.sqlite-wal']);
  assert.deepEqual(logs.entries.map((entry) => entry.level), ['info', 'error']);
  assert.deepEqual(logs.entries[1].details, result.failures);
  // 日志只含键名、文件名与错误码，不含数据目录路径。
  assert.equal(JSON.stringify(logs.entries).includes(userDataDir), false);

  // 占用解除后下次启动重试成功。
  const retry = purgePositionLegacySideDatabase({ userDataDir, ...settings, log: logs.log });
  assert.deepEqual(retry, { settingsCleared: 1, filesRemoved: 2, failures: [] });
  assert.deepEqual(fs.readdirSync(root), []);
});

test('第一段：侧库路径上是目录时不递归删除；是符号链接时只移除链接', (t) => {
  const userDataDir = temporary(t);
  const root = positionRunRoot(userDataDir);
  fs.mkdirSync(path.join(root, 'position-data.sqlite'), { recursive: true });
  fs.writeFileSync(path.join(root, 'position-data.sqlite', 'inner.txt'), 'keep');
  const outside = path.join(userDataDir, 'outside.sqlite');
  fs.writeFileSync(outside, 'outside');
  const linked = tryLinkFile(outside, path.join(root, 'position-data.sqlite-wal'));
  const logs = collectLogs();

  const result = purgePositionLegacySideDatabase({ userDataDir, ...settingsStore(), log: logs.log });
  assert.deepEqual(result, {
    settingsCleared: 0, filesRemoved: linked ? 1 : 0, failures: ['file=position-data.sqlite code=not-a-file']
  });
  assert.equal(fs.readFileSync(path.join(root, 'position-data.sqlite', 'inner.txt'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(root, 'position-data.sqlite-wal')), false);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
});

test('第一段：平盘运行数据目录或其上级是符号链接时不删除链接目标里的同名文件，设置键照常清空', (t) => {
  const layouts = {
    // run-data/position-reconciliation 本身是链接
    direct(userDataDir, target) {
      fs.mkdirSync(path.join(userDataDir, 'run-data'));
      linkDirectory(target, positionRunRoot(userDataDir));
      return target;
    },
    // 上级 run-data 是链接：lstat 最后一级看到的是真实目录，只有真实路径比对能发现
    parent(userDataDir, target) {
      fs.mkdirSync(path.join(target, 'position-reconciliation'));
      linkDirectory(target, path.join(userDataDir, 'run-data'));
      return path.join(target, 'position-reconciliation');
    }
  };
  for (const [label, build] of Object.entries(layouts)) {
    const userDataDir = temporary(t);
    const outside = temporary(t);
    const filesDir = build(userDataDir, outside);
    for (const name of SIDE_DB_FILES) fs.writeFileSync(path.join(filesDir, name), name);
    const settings = settingsStore({ position_reconciliation_side_db_checkpoint_v1: 'x' });
    const logs = collectLogs();

    const result = purgePositionLegacySideDatabase({ userDataDir, ...settings, log: logs.log });
    assert.deepEqual(result, {
      settingsCleared: 1, filesRemoved: 0, failures: ['dir=position-reconciliation code=not-a-plain-directory']
    }, label);
    assert.deepEqual(fs.readdirSync(filesDir).sort(), [...SIDE_DB_FILES].sort(), `${label}：链接目标里的文件保留`);
    assert.deepEqual(logs.entries.map((entry) => entry.level), ['info', 'error'], label);
    assert.equal(JSON.stringify(logs.entries).includes(outside), false, `${label}：日志不含路径`);
  }
});

test('第一段：run-data 路径上是文件时视为没有平盘数据；真实路径无法读取时记失败且不删除', (t) => {
  const blocked = temporary(t);
  fs.writeFileSync(path.join(blocked, 'run-data'), 'not a directory');
  assert.deepEqual(
    purgePositionLegacySideDatabase({ userDataDir: blocked, ...settingsStore() }),
    { settingsCleared: 0, filesRemoved: 0, failures: [] }
  );

  const userDataDir = temporary(t);
  const root = positionRunRoot(userDataDir);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'position-data.sqlite'), 'db');
  const fsImpl = {
    lstatSync: fs.lstatSync,
    unlinkSync: fs.unlinkSync,
    realpathSync() { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); }
  };
  assert.deepEqual(
    purgePositionLegacySideDatabase({ userDataDir, ...settingsStore(), fsImpl }),
    { settingsCleared: 0, filesRemoved: 0, failures: ['dir=position-reconciliation code=EACCES'] }
  );
  assert.deepEqual(fs.readdirSync(root), ['position-data.sqlite']);
});

test('第二段：删除导入暂存目录，同级内容不动，重复执行无动作', (t) => {
  const userDataDir = temporary(t);
  const root = positionRunRoot(userDataDir);
  const staging = path.join(root, 'import-staging');
  fs.mkdirSync(path.join(staging, 'batch-1', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'batch-1', 'nested', 'source.xlsx'), 'data');
  fs.writeFileSync(path.join(root, 'other.txt'), 'keep');
  const logs = collectLogs();

  assert.deepEqual(purgePositionLegacyImportStaging({ userDataDir, log: logs.log }), { removed: true, failures: [] });
  assert.deepEqual(fs.readdirSync(root), ['other.txt']);
  assert.deepEqual(logs.entries.map((entry) => entry.level), ['info']);

  assert.deepEqual(purgePositionLegacyImportStaging({ userDataDir, log: logs.log }), { removed: false, failures: [] });
  assert.equal(logs.entries.length, 1);
});

test('第二段：暂存目录或其上级是符号链接时拒绝删除，链接目标内容保留', (t) => {
  const direct = temporary(t);
  const directTarget = path.join(direct, 'elsewhere');
  fs.mkdirSync(directTarget);
  fs.writeFileSync(path.join(directTarget, 'precious.txt'), 'keep');
  fs.mkdirSync(positionRunRoot(direct), { recursive: true });
  linkDirectory(directTarget, path.join(positionRunRoot(direct), 'import-staging'));
  const directLogs = collectLogs();
  assert.deepEqual(
    purgePositionLegacyImportStaging({ userDataDir: direct, log: directLogs.log }),
    { removed: false, failures: ['dir=import-staging code=not-a-plain-directory'] }
  );
  assert.equal(fs.readFileSync(path.join(directTarget, 'precious.txt'), 'utf8'), 'keep');
  assert.equal(fs.lstatSync(path.join(positionRunRoot(direct), 'import-staging')).isSymbolicLink(), true);
  assert.deepEqual(directLogs.entries.map((entry) => entry.level), ['error']);

  const parent = temporary(t);
  const parentTarget = path.join(parent, 'elsewhere');
  fs.mkdirSync(path.join(parentTarget, 'import-staging'), { recursive: true });
  fs.writeFileSync(path.join(parentTarget, 'import-staging', 'precious.txt'), 'keep');
  fs.mkdirSync(path.join(parent, 'run-data'));
  linkDirectory(parentTarget, positionRunRoot(parent));
  assert.deepEqual(
    purgePositionLegacyImportStaging({ userDataDir: parent }),
    { removed: false, failures: ['dir=import-staging code=not-a-plain-directory'] }
  );
  assert.equal(fs.readFileSync(path.join(parentTarget, 'import-staging', 'precious.txt'), 'utf8'), 'keep');
});

test('第二段：暂存路径上是文件、或删除时文件被占用，都不抛出', (t) => {
  const asFile = temporary(t);
  fs.mkdirSync(positionRunRoot(asFile), { recursive: true });
  fs.writeFileSync(path.join(positionRunRoot(asFile), 'import-staging'), 'not a dir');
  assert.deepEqual(
    purgePositionLegacyImportStaging({ userDataDir: asFile }),
    { removed: false, failures: ['dir=import-staging code=not-a-plain-directory'] }
  );
  assert.equal(fs.existsSync(path.join(positionRunRoot(asFile), 'import-staging')), true);

  const busy = temporary(t);
  fs.mkdirSync(path.join(positionRunRoot(busy), 'import-staging'), { recursive: true });
  const logs = collectLogs();
  const fsImpl = {
    lstatSync: fs.lstatSync,
    realpathSync: fs.realpathSync,
    rmSync() { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); }
  };
  assert.deepEqual(
    purgePositionLegacyImportStaging({ userDataDir: busy, fsImpl, log: logs.log }),
    { removed: false, failures: ['dir=import-staging code=EBUSY'] }
  );
  assert.deepEqual(logs.entries.map((entry) => entry.level), ['error']);
  // 日志回调自身抛错也不影响结果。
  assert.deepEqual(
    purgePositionLegacyImportStaging({ userDataDir: busy, fsImpl, log: () => { throw new Error('log failed'); } }),
    { removed: false, failures: ['dir=import-staging code=EBUSY'] }
  );
});

function listSourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(target);
    return entry.isFile() && entry.name.endsWith('.js') ? [target] : [];
  });
}

test('绊线：启动清理存在期间，源码中不得有平盘后端目录，也不得有其他代码使用被清理的文件名与设置键', () => {
  // 重做平盘后端时这条用例会失败：先删除 position-legacy/data-purge.js 及其调用，
  // 或让新后端改用不同的侧库文件名与设置键，否则新数据会在每次启动时被删除。
  const srcRoot = path.join(REPO_ROOT, 'src');
  assert.equal(fs.existsSync(path.join(srcRoot, 'main-process', 'position-reconciliation')), false);
  assert.equal(fs.existsSync(path.join(srcRoot, 'backend', 'position-reconciliation-import')), false);
  const purgeModule = path.join(srcRoot, 'main-process', 'position-legacy', 'data-purge.js');
  const offenders = listSourceFiles(srcRoot).filter((filePath) => {
    if (filePath === purgeModule) return false;
    const source = fs.readFileSync(filePath, 'utf8');
    return source.includes('position-data.sqlite') || source.includes('position_reconciliation_side_db_');
  });
  assert.deepEqual(offenders.map((filePath) => path.relative(REPO_ROOT, filePath)), []);
});
