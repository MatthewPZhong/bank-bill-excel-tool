'use strict';

// v3.2.25 Billflow 自动化：任务账本（<存储根目录>/automation/ledger.json）。
//   记录每个任务（taskId + 文件夹名）最近一次投递的指纹、READY 的修改时间与处理结论，用于幂等（spec §4.3）。
//   只存任务标识、文件名、哈希与结论，不存账号与余额。

const fs = require('node:fs');
const path = require('node:path');

const LEDGER_FILE_NAME = 'ledger.json';
const LEDGER_VERSION = 1;
// 账本只需要覆盖 Billflow 可能重新投递的时间范围；更早的条目在写入时清理。
const LEDGER_RETENTION_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

function createTaskLedger({ directory, now = () => new Date(), fsImpl = fs }) {
  const filePath = path.join(directory, LEDGER_FILE_NAME);
  let cache = null;

  // 账本读不出来（损坏、被改坏）时按空账本处理：最坏结果是把仍带 READY 的任务再处理一遍，生成与结转对同一输入幂等。
  function load() {
    if (cache) return cache;
    let tasks = {};
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
      if (parsed && parsed.version === LEDGER_VERSION && parsed.tasks
          && typeof parsed.tasks === 'object' && !Array.isArray(parsed.tasks)) {
        tasks = parsed.tasks;
      }
    } catch (_error) {
      tasks = {};
    }
    cache = new Map(Object.entries(tasks).filter(([, entry]) => entry && typeof entry === 'object'));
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

  function set(key, entry) {
    load().set(String(key), { ...entry, finishedAt: now().toISOString() });
    persist();
  }

  return Object.freeze({ filePath, get, set });
}

module.exports = { LEDGER_FILE_NAME, LEDGER_RETENTION_DAYS, createTaskLedger };
