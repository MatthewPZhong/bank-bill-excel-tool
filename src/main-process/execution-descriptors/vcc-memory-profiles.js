'use strict';

const { createHash } = require('node:crypto');
const { validateExecutionMemoryConfig } = require('../background-execution/execution-memory-config');

// VCC 财务OP 导入的内存档位。与工具箱拆分的 PHASES 分开维护，改这里不影响工具箱已验收档位的摘要。
//   预检一档含多个线程，每个线程额度相同；正式导入固定一个线程。
//   额度只用来按可用内存选档，不是对任意文件的最低配置承诺。写进 memory-qualification.json 的档位才会使用；
//   改动额度会改变摘要，清单里的条目随之失效，须重新确认后登记。
const MIB = 1024 ** 2;

// 单位 MiB。预检实测：100 万行、共享字符串写到临时文件时，一个线程的堆与 external 合计约 270 MiB，
//   堆上限压到 256 MiB 仍能完成且不变慢，下面的上限留了余量。
const INSPECT_THREAD = Object.freeze({ total: 512, oldHeap: 384, youngHeap: 32, sharedStrings: 64, stringCache: 32, styles: 32, sqliteCache: 0, connections: 0 });
// 正式导入不设堆上限：堆到上限时 Node 直接结束线程，而开始写正式表之后不能中止。用量在读取途中检查。
//   SQLite 缓存：主库与临时库各 64 MiB。写正式表时另按可用内存超出 1 GiB 的部分临时加大主库缓存（最多 512 MiB，见 detail-importer），
//   可用内存不足时不加大；实测 784 万～1000 万行时整个进程的峰值约 870 MiB，在额度之内，且不随行数增长。
const IMPORT_THREAD = Object.freeze({ total: 1024, oldHeap: null, youngHeap: null, sharedStrings: 64, stringCache: 32, styles: 0, sqliteCache: 128, connections: 1 });
const SYSTEM_RESERVE_MIB = 192;

// v2：导入改用连接内的临时表、预检按工作表分线程之后的档位；v1 没有启用过，验收结果不能沿用。
const DEFINITIONS = Object.freeze({
  'vcc-inspect-x4-v2': Object.freeze({ phaseKey: 'vcc-inspect', threads: 4, thread: INSPECT_THREAD }),
  'vcc-inspect-x2-v2': Object.freeze({ phaseKey: 'vcc-inspect', threads: 2, thread: INSPECT_THREAD }),
  'vcc-inspect-x1-v2': Object.freeze({ phaseKey: 'vcc-inspect', threads: 1, thread: INSPECT_THREAD }),
  'vcc-import-x1-v2': Object.freeze({ phaseKey: 'vcc-import', threads: 1, thread: IMPORT_THREAD })
});
const VCC_MEMORY_PROFILE_IDS = Object.freeze(Object.keys(DEFINITIONS));

const VCC_IMPORT_ACTION = 'vcc-financial-op:import';
// 动作名同时表达本次最多用几个线程；候选按线程数从多到少依次尝试。
const VCC_MEMORY_ACTIONS = Object.freeze({
  'vcc-financial-op:inspect:x4': Object.freeze(['vcc-inspect-x4-v2', 'vcc-inspect-x2-v2', 'vcc-inspect-x1-v2']),
  'vcc-financial-op:inspect:x2': Object.freeze(['vcc-inspect-x2-v2', 'vcc-inspect-x1-v2']),
  'vcc-financial-op:inspect:x1': Object.freeze(['vcc-inspect-x1-v2']),
  [VCC_IMPORT_ACTION]: Object.freeze(['vcc-import-x1-v2'])
});

// 线程数不超过工作表总数与 CPU 核数 − 2（留给界面和系统）。
function vccInspectThreadLimit(sheetCount, parallelism) {
  return Math.max(1, Math.min(4, Math.floor(sheetCount) || 1, (Math.floor(parallelism) || 1) - 2));
}

function vccInspectAction(threadLimit) {
  if (threadLimit >= 3) return 'vcc-financial-op:inspect:x4';
  return threadLimit === 2 ? 'vcc-financial-op:inspect:x2' : 'vcc-financial-op:inspect:x1';
}

function vccMemoryProfile(profileId, evidenceId = null) {
  if (!Object.hasOwn(DEFINITIONS, profileId)) throw new TypeError('VCC 内存档位无效');
  const { phaseKey, threads, thread } = DEFINITIONS[profileId];
  const total = (mebibytes) => mebibytes * threads * MIB;
  const config = {
    version: 1, profileId, phaseKey,
    phaseMemoryBytes: total(thread.total),
    systemReserveBytes: SYSTEM_RESERVE_MIB * MIB,
    sstMemoryBytes: total(thread.sharedStrings),
    sstCacheBytes: total(thread.stringCache),
    styleCacheBytes: total(thread.styles),
    sqliteAggregateCacheBytes: total(thread.sqliteCache),
    maxOpenConnections: thread.connections,
    // 0 表示不设上限：原来能导入的超长单元格和超宽行，换成这条路径后也要能导入。
    maxInFlightBytes: 0, maxSingleRecordBytes: 0,
    workerLimits: thread.oldHeap === null ? null
      : { maxOldGenerationSizeMb: thread.oldHeap, maxYoungGenerationSizeMb: thread.youngHeap },
    validatedEvidenceId: evidenceId
  };
  const policyDigest = createHash('sha256').update(JSON.stringify({ ...config, validatedEvidenceId: null })).digest('hex');
  return validateExecutionMemoryConfig({ ...config, policyDigest });
}

// 档位 → 每个 Worker 的额度。config 为空（没有取得档位）时按原来的单线程方式：一个线程、不设限制。
function vccThreadBudget(config) {
  if (!config) return Object.freeze({ profileId: null, threads: 1, resourceLimits: undefined, readerBudgets: undefined, memoryLimits: null });
  const { threads } = DEFINITIONS[config.profileId];
  return Object.freeze({
    profileId: config.profileId,
    threads,
    resourceLimits: config.workerLimits || undefined,
    readerBudgets: Object.freeze({
      memoryBudgetBytes: config.sstMemoryBytes / threads,
      directReadCacheBytes: config.sstCacheBytes / threads,
      lruMaxEntries: 8192
    }),
    // checkExecutionMemory 只读这两项：本线程用量不超过自己的份额，系统可用内存不低于余量的 1/4。
    memoryLimits: Object.freeze({
      phaseMemoryBytes: config.phaseMemoryBytes / threads,
      systemReserveBytes: config.systemReserveBytes
    })
  });
}

module.exports = { VCC_IMPORT_ACTION, VCC_MEMORY_ACTIONS, VCC_MEMORY_PROFILE_IDS,
  vccInspectAction, vccInspectThreadLimit, vccMemoryProfile, vccThreadBudget };
