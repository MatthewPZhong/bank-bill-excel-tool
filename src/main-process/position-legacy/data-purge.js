'use strict';

// v3.2.26：平盘对账后端清空后，启动时删除旧版留下的平盘数据
//   （changes/v3.2.26/feat/position-backend-reset/spec.md D2）。只删除下面列出的设置键与路径，不打开侧库、
//   不判断结构版本：本版没有平盘后端，这些位置上的内容都是旧数据。任何异常只记日志、不抛出，下次启动重试。
//
// 🔴 重做约束：新的平盘后端接入前，必须先删除本模块及其两处调用，或让新后端改用不同的文件名与设置键；
//   否则新数据会在每次启动时被删除。tests/unit/main-process/position-legacy-data-purge.test.js 设有绊线。

const fs = require('node:fs');
const path = require('node:path');

const POSITION_LEGACY_SETTING_KEYS = Object.freeze([
  'position_reconciliation_side_db_checkpoint_v1',
  'position_reconciliation_side_db_bootstrap_v1',
  'position_reconciliation_side_db_pending_v1'
]);
const POSITION_LEGACY_RUN_DATA_PARTS = Object.freeze(['run-data', 'position-reconciliation']);
const POSITION_LEGACY_SIDE_DB_NAME = 'position-data.sqlite';
const POSITION_LEGACY_SIDE_DB_SUFFIXES = Object.freeze(['', '-wal', '-shm', '-journal']);
const POSITION_LEGACY_IMPORT_STAGING_NAME = 'import-staging';

function errorCode(error) {
  return String(error && error.code ? error.code : 'unknown');
}

function report(log, level, message, details) {
  if (typeof log !== 'function') return;
  try {
    log({ level, message, details });
  } catch (_error) {
    // 日志失败不影响启动。
  }
}

function lstatOrNull(fsImpl, target) {
  try {
    return fsImpl.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

// 平盘运行数据目录（run-data/position-reconciliation）是否仍是数据目录内的真实目录。
//   lstat 只看最后一级：上级（run-data）是符号链接或联接点时，要靠真实路径比对才能发现。
//   返回 'absent'（目录不存在，没有可删内容）、'plain'（可以在其中删除）或 'foreign'（不是数据目录内的真实目录）。
function inspectLegacyRunDataDir(fsImpl, userDataRoot) {
  const runDataDir = path.join(userDataRoot, ...POSITION_LEGACY_RUN_DATA_PARTS);
  let stat;
  try {
    stat = fsImpl.lstatSync(runDataDir);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return 'absent';
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return 'foreign';
  const expected = path.join(fsImpl.realpathSync(userDataRoot), ...POSITION_LEGACY_RUN_DATA_PARTS);
  return fsImpl.realpathSync(runDataDir) === expected ? 'plain' : 'foreign';
}

// 第一段（主库初始化之后、任何存档或恢复入口之前）：清空三个设置键，删除侧库及其附属文件。
//   先清键后删文件：两步都可重复执行，中途退出时下次启动重做一遍即可。
function purgePositionLegacySideDatabase({ userDataDir, readSetting, writeSetting, fsImpl = fs, log = null }) {
  const result = { settingsCleared: 0, filesRemoved: 0, failures: [] };
  for (const key of POSITION_LEGACY_SETTING_KEYS) {
    try {
      if (!readSetting(key)) continue;
      writeSetting(key, '');
      result.settingsCleared += 1;
    } catch (error) {
      result.failures.push(`setting=${key} code=${errorCode(error)}`);
    }
  }
  const userDataRoot = path.resolve(String(userDataDir));
  const dbPath = path.join(userDataRoot, ...POSITION_LEGACY_RUN_DATA_PARTS, POSITION_LEGACY_SIDE_DB_NAME);
  // 只在数据目录内的真实目录里删除：平盘运行数据目录或其上级是符号链接、联接点时，
  //   同名文件属于链接目标，不是本应用的旧数据，保留并记日志。
  let runDataDirState = 'foreign';
  try {
    runDataDirState = inspectLegacyRunDataDir(fsImpl, userDataRoot);
    if (runDataDirState === 'foreign') {
      result.failures.push('dir=position-reconciliation code=not-a-plain-directory');
    }
  } catch (error) {
    result.failures.push(`dir=position-reconciliation code=${errorCode(error)}`);
  }
  for (const suffix of runDataDirState === 'plain' ? POSITION_LEGACY_SIDE_DB_SUFFIXES : []) {
    const name = `${POSITION_LEGACY_SIDE_DB_NAME}${suffix}`;
    try {
      const stat = lstatOrNull(fsImpl, `${dbPath}${suffix}`);
      if (!stat) continue;
      // 侧库及附属文件都是普通文件；同名目录不是旧版产物，不递归删除。符号链接只移除链接本身。
      if (stat.isDirectory()) {
        result.failures.push(`file=${name} code=not-a-file`);
        continue;
      }
      fsImpl.unlinkSync(`${dbPath}${suffix}`);
      result.filesRemoved += 1;
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      result.failures.push(`file=${name} code=${errorCode(error)}`);
    }
  }
  if (result.settingsCleared > 0 || result.filesRemoved > 0) {
    report(log, 'info', '平盘对账后端已清空，已删除旧版平盘数据', [
      `settingsCleared=${result.settingsCleared}`, `filesRemoved=${result.filesRemoved}`
    ]);
  }
  if (result.failures.length > 0) {
    report(log, 'error', '旧版平盘数据清理未全部完成，下次启动重试', result.failures);
  }
  return result;
}

// 第二段（存档中心初始化与应用恢复成功之后）：删除导入暂存目录。
//   终态通知重放可能读取其中的文件，所以不能早于存档中心初始化。
function purgePositionLegacyImportStaging({ userDataDir, fsImpl = fs, log = null }) {
  const result = { removed: false, failures: [] };
  const userDataRoot = path.resolve(String(userDataDir));
  const stagingRoot = path.join(userDataRoot, ...POSITION_LEGACY_RUN_DATA_PARTS, POSITION_LEGACY_IMPORT_STAGING_NAME);
  try {
    const stat = lstatOrNull(fsImpl, stagingRoot);
    if (!stat) return result;
    // 只删除数据目录内的真实目录：暂存目录本身或其上级是符号链接、联接点时不跟随删除。
    const expected = path.join(
      fsImpl.realpathSync(userDataRoot), ...POSITION_LEGACY_RUN_DATA_PARTS, POSITION_LEGACY_IMPORT_STAGING_NAME
    );
    if (!stat.isDirectory() || stat.isSymbolicLink() || fsImpl.realpathSync(stagingRoot) !== expected) {
      result.failures.push('dir=import-staging code=not-a-plain-directory');
    } else {
      fsImpl.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
      result.removed = true;
    }
  } catch (error) {
    if (!(error && error.code === 'ENOENT')) result.failures.push(`dir=import-staging code=${errorCode(error)}`);
  }
  if (result.removed) report(log, 'info', '平盘对账后端已清空，已删除旧版平盘导入暂存目录', []);
  if (result.failures.length > 0) {
    report(log, 'error', '旧版平盘导入暂存目录清理未完成，下次启动重试', result.failures);
  }
  return result;
}

module.exports = {
  POSITION_LEGACY_SETTING_KEYS,
  POSITION_LEGACY_RUN_DATA_PARTS,
  POSITION_LEGACY_SIDE_DB_NAME,
  POSITION_LEGACY_SIDE_DB_SUFFIXES,
  POSITION_LEGACY_IMPORT_STAGING_NAME,
  purgePositionLegacySideDatabase,
  purgePositionLegacyImportStaging
};
