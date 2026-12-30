'use strict';

const { createHash } = require('node:crypto');
const { validateExecutionMemoryConfig } = require('../background-execution/execution-memory-config');

// 表格文件数据处理用多个线程时的内存档位：一个协调线程，加 2、4 或 6 个处理线程。
//   与工具箱拆分、VCC 导入的档位分开维护，改这里不影响它们已验收档位的摘要。额度只用来按可用内存选线程数，
//   不是对任意文件的最低配置承诺。写进 memory-qualification.json 的档位才会使用；改动额度会改变摘要，清单里的条目随之失效，须重新确认后登记。
//   单线程不在这里：它沿用原来的方式，不另外申请内存。
const MIB = 1024 ** 2;

// 单位 MiB。平常的数据大回收之后，处理线程约占 60 MiB，协调线程约占 30 MiB。会突然变大的几处（展开后的文字、数透表、样式表）
//   各有上限（chunk-worker.js 的 MAX_CHUNK_BYTES，parallel-engine.js 的 PIVOT_MEMORY_BYTES、MAX_STYLES_BYTES），超出时改用一个线程；改小这里的堆要一并核对。
const CHUNK_THREAD = Object.freeze({ total: 192, oldHeap: 128, youngHeap: 32, stringCache: 16 });
const COORDINATOR = Object.freeze({ total: 320, oldHeap: 224, youngHeap: 32, sharedStrings: 8 });
const SYSTEM_RESERVE_MIB = 192;
const heapLimits = ({ oldHeap, youngHeap }) => ({ maxOldGenerationSizeMb: oldHeap, maxYoungGenerationSizeMb: youngHeap });

const THREADS_BY_PROFILE = Object.freeze({ 'table-file-x6-v1': 6, 'table-file-x4-v1': 4, 'table-file-x2-v1': 2 });
const TABLE_FILE_MEMORY_PROFILE_IDS = Object.freeze(Object.keys(THREADS_BY_PROFILE));

// 动作名同时表达本次最多用几个处理线程；候选按线程数从多到少依次尝试。
const TABLE_FILE_MEMORY_ACTIONS = Object.freeze({
  'table-file:run:x6': Object.freeze(['table-file-x6-v1', 'table-file-x4-v1', 'table-file-x2-v1']),
  'table-file:run:x4': Object.freeze(['table-file-x4-v1', 'table-file-x2-v1']),
  'table-file:run:x2': Object.freeze(['table-file-x2-v1'])
});

// 处理线程数不超过逻辑核心数 − 2（留给协调线程、界面和系统）；不够两个时返回 null，用一个线程。
function tableFileRunAction(parallelism) {
  const most = (Math.floor(parallelism) || 1) - 2;
  if (most >= 6) return 'table-file:run:x6';
  if (most >= 4) return 'table-file:run:x4';
  return most >= 2 ? 'table-file:run:x2' : null;
}

function tableFileMemoryProfile(profileId, evidenceId = null) {
  if (!Object.hasOwn(THREADS_BY_PROFILE, profileId)) throw new TypeError('表格文件数据处理的内存档位无效');
  const threads = THREADS_BY_PROFILE[profileId];
  const config = {
    version: 1, profileId, phaseKey: 'table-file-run',
    phaseMemoryBytes: (CHUNK_THREAD.total * threads + COORDINATOR.total) * MIB,
    systemReserveBytes: SYSTEM_RESERVE_MIB * MIB,
    sstMemoryBytes: COORDINATOR.sharedStrings * MIB,
    sstCacheBytes: CHUNK_THREAD.stringCache * threads * MIB,
    styleCacheBytes: 0, sqliteAggregateCacheBytes: 0, maxOpenConnections: 0,
    // 0 表示不设上限：原来能处理的超长单元格和超宽行，换成多线程后也要能处理。
    maxInFlightBytes: 0, maxSingleRecordBytes: 0,
    workerLimits: heapLimits(CHUNK_THREAD),
    validatedEvidenceId: evidenceId
  };
  // 协调线程的堆不在档位的固定字段里，同样算进摘要：改动它也要重新确认。
  const policyDigest = createHash('sha256')
    .update(JSON.stringify({ ...config, validatedEvidenceId: null, coordinatorLimits: heapLimits(COORDINATOR) })).digest('hex');
  return validateExecutionMemoryConfig({ ...config, policyDigest });
}

// 档位 → 线程数与各线程的堆上限。
function tableFileThreadBudget(config) {
  return Object.freeze({
    profileId: config.profileId,
    threads: THREADS_BY_PROFILE[config.profileId],
    chunkLimits: config.workerLimits,
    coordinatorLimits: Object.freeze(heapLimits(COORDINATOR))
  });
}

module.exports = { TABLE_FILE_MEMORY_ACTIONS, TABLE_FILE_MEMORY_PROFILE_IDS, tableFileMemoryProfile, tableFileRunAction, tableFileThreadBudget };
