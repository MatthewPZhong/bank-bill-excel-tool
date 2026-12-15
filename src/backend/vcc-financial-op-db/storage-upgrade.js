'use strict';

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const {
  assertVccStorageContract,
  getVccStorageContractVersion,
  migrateVccStorageContractV3
} = require('./storage-contract');
const { ensureVccStorageCompletion, vccStorageCompletionRequired } = require('./storage-completion');

// 合同版本不变、随程序版本新增的受保护表与列，旧的 v2/v3 库都没有，而合同断言要求表集合严格一致，
// 所以在断言前用专用连接一次补齐，并在同一事务内做合同断言：库在其他方面不合规时整体回滚，不修改任何内容。
function completeVccStorageFile(dbPath, version, faultInjector) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 30000');
    ensureVccStorageCompletion(db, {
      faultInjector,
      beforeCommit: () => assertVccStorageContract(db, version)
    });
  } finally { db.close(); }
}

// 由启动准入或持有维护互斥的协调器调用。迁移连接不交给业务使用。
function upgradeVccStorageFile(dbPath, { faultInjector } = {}) {
  if (!fs.existsSync(dbPath)) return { upgraded: false, fromVersion: 1, toVersion: 1 };
  let inspector = new DatabaseSync(dbPath, { readOnly: true });
  let version;
  let completionRequired = false;
  try {
    version = getVccStorageContractVersion(inspector);
    completionRequired = version >= 2 && vccStorageCompletionRequired(inspector);
    if (version >= 2 && !completionRequired) assertVccStorageContract(inspector, version);
  } finally { inspector.close(); }
  if (version !== 2) {
    if (completionRequired) completeVccStorageFile(dbPath, version, faultInjector);
    return { upgraded: false, fromVersion: version, toVersion: version };
  }

  // 缺表的 v2 库：补齐与 v2 → v3 放在同一事务，后半段失败时结构也回到升级前，旧版程序仍能打开。
  const migrationDb = new DatabaseSync(dbPath);
  let result;
  let failure;
  try {
    // 补齐要重建带外键的表，须在开事务前关闭外键；提交前由 migrateVccStorageContractV3 做 foreign_key_check
    migrationDb.exec(`PRAGMA foreign_keys = ${completionRequired ? 'OFF' : 'ON'}; PRAGMA busy_timeout = 30000; BEGIN IMMEDIATE`);
    if (completionRequired) ensureVccStorageCompletion(migrationDb, { faultInjector });
    result = migrateVccStorageContractV3(migrationDb, { faultInjector });
    migrationDb.exec('COMMIT');
    if (faultInjector) faultInjector('after-commit');
  } catch (error) {
    failure = error;
    if (migrationDb.isTransaction) {
      try { migrationDb.exec('ROLLBACK'); } catch (rollbackError) { error.rollbackError = rollbackError; }
    }
  } finally { migrationDb.close(); }

  // 函数注册不能由 SQL 回滚撤销。无论成功失败，都通过全新只读连接确认持久状态。
  inspector = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const persistedVersion = getVccStorageContractVersion(inspector);
    // 缺表的 v2 库回滚后仍缺表，不符合当前版本的表集合，不做这项断言
    if (!(failure && completionRequired && persistedVersion === 2)) assertVccStorageContract(inspector, persistedVersion);
    if (failure) {
      failure.persistedContractVersion = persistedVersion;
      failure.migrationCommitted = persistedVersion === 3;
    } else if (persistedVersion !== 3) {
      throw new Error('VCC 迁移提交后未形成 v3');
    }
  } catch (error) {
    if (!failure) failure = error;
    else failure.verificationError = error;
  } finally { inspector.close(); }
  if (failure) throw failure;
  return result;
}

module.exports = { upgradeVccStorageFile };
