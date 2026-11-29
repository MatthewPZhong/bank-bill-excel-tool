'use strict';

// v3.2.25 Billflow 自动化：任务账本（<存储根目录>/automation/ledger.json）。
//   记录每个任务（taskId + 文件夹名）最近一次投递的指纹、READY 的修改时间与处理结论，用于幂等（spec §4.3）。
//   只存任务标识、文件名、哈希与结论，不存账号与余额。
//   被任务覆盖的原余额记录另存于 automation/restore/（createSeedRestoreStore）：同一任务重新投递时据此恢复，
//   内容与余额文件同等敏感，只留在本机。

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const LEDGER_FILE_NAME = 'ledger.json';
const RESTORE_DIR_NAME = 'restore';
const LEDGER_UNREADABLE_CODE = 'AUTOMATION_LEDGER_UNREADABLE';
const LEDGER_VERSION = 1;
// 账本只需要覆盖 Billflow 可能重新投递的时间范围；更早的条目在写入时清理。
const LEDGER_RETENTION_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

function ledgerUnreadableError(filePath, cause) {
  const error = new Error('自动化任务账本读不出来');
  error.code = LEDGER_UNREADABLE_CODE;
  error.filePath = filePath;
  error.cause = cause;
  return error;
}

function createTaskLedger({ directory, now = () => new Date(), fsImpl = fs }) {
  const filePath = path.join(directory, LEDGER_FILE_NAME);
  let cache = null;

  // 账本不存在：按空账本开始。读不出来（损坏、被改坏、版本不认识、暂时无法读取）：报错、不缓存——按空账本继续会在
  //   下一次写入时覆盖原账本，丢掉重新投递时撤回余额所需的标记。
  function load() {
    if (cache) return cache;
    let text;
    try {
      text = fsImpl.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        cache = new Map();
        return cache;
      }
      throw ledgerUnreadableError(filePath, error);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw ledgerUnreadableError(filePath, error);
    }
    if (!parsed || parsed.version !== LEDGER_VERSION || !parsed.tasks
        || typeof parsed.tasks !== 'object' || Array.isArray(parsed.tasks)) {
      throw ledgerUnreadableError(filePath, new Error('账本格式或版本无法识别'));
    }
    // 单条任务读不出来（不是对象、没有结论）同样算账本读不出来：当成“没处理过”会丢掉它的撤回标记
    const entries = Object.entries(parsed.tasks);
    if (entries.some(([, entry]) => !entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.status !== 'string')) {
      throw ledgerUnreadableError(filePath, new Error('账本里有无法识别的任务条目'));
    }
    cache = new Map(entries);
    return cache;
  }

  function persist() {
    const cutoff = now().getTime() - LEDGER_RETENTION_DAYS * DAY_MS;
    for (const [key, entry] of load()) {
      const finishedAt = Date.parse(entry.finishedAt || '');
      if (Number.isFinite(finishedAt) && finishedAt < cutoff) cache.delete(key);
    }
    fsImpl.mkdirSync(directory, { recursive: true });
    const tempPath = `${filePath}.tmp`;
    fsImpl.writeFileSync(
      tempPath,
      `${JSON.stringify({ version: LEDGER_VERSION, tasks: Object.fromEntries(cache) }, null, 2)}\n`,
      'utf8'
    );
    fsImpl.renameSync(tempPath, filePath);
  }

  function get(key) {
    const entry = load().get(String(key));
    return entry ? { ...entry } : null;
  }

  // 写不进磁盘时内存里的账本退回原样（否则本次运行以为已记下，重启后却没有）。
  function set(key, entry) {
    const entries = load();
    const name = String(key);
    const had = entries.has(name);
    const previous = entries.get(name);
    entries.set(name, { ...entry, finishedAt: now().toISOString() });
    try {
      persist();
    } catch (error) {
      if (had) entries.set(name, previous);
      else entries.delete(name);
      throw error;
    }
  }

  // 全部条目（request.json 读不出任务标识时按文件夹名查找用）。
  function entries() {
    return [...load()].map(([key, entry]) => [key, { ...entry }]);
  }

  return Object.freeze({ filePath, entries, get, set });
}

// 被任务覆盖的原余额记录（automation/restore/<任务键的哈希>.json）。一个任务一份，内容为
//   [{ fileIdentity, afterMark, record }]：afterMark 是覆盖它的那条记录的标记（见 statement-pipeline 的 seedMarkOf），
//   同一任务重新投递、撤回 afterMark 对应的记录时把 record 放回去。没有被覆盖的记录时不留文件。
function createSeedRestoreStore({ directory, fsImpl = fs }) {
  const restoreDirectory = path.join(directory, RESTORE_DIR_NAME);
  const filePathOf = (key) => path.join(
    restoreDirectory,
    `${createHash('sha256').update(String(key)).digest('hex')}.json`
  );

  function read(key) {
    let text;
    try {
      text = fsImpl.readFileSync(filePathOf(key), 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return [];
      throw error;
    }
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('恢复记录格式无法识别');
    return parsed.filter((item) => item && typeof item === 'object' && item.record && typeof item.record === 'object');
  }

  function write(key, items) {
    const filePath = filePathOf(key);
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      fsImpl.rmSync(filePath, { force: true });
      return;
    }
    fsImpl.mkdirSync(restoreDirectory, { recursive: true });
    const tempPath = `${filePath}.tmp`;
    fsImpl.writeFileSync(tempPath, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
    fsImpl.renameSync(tempPath, filePath);
  }

  return Object.freeze({ directory: restoreDirectory, read, write });
}

module.exports = {
  LEDGER_FILE_NAME,
  LEDGER_RETENTION_DAYS,
  LEDGER_UNREADABLE_CODE,
  RESTORE_DIR_NAME,
  createSeedRestoreStore,
  createTaskLedger
};
