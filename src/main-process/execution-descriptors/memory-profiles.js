'use strict';

const { createHash } = require('node:crypto');
const { createMemoryAdmissionPolicy } = require('../background-execution/memory-admission');
const { validateExecutionMemoryConfig } = require('../background-execution/execution-memory-config');
const { createMemorySampler } = require('../background-execution/memory-telemetry');
const qualification = require('./memory-qualification.json');
const { inventoryForGovernor, isLegacyMemoryContinuationBlocking } = require('../memory-activity');
const { sourceIdentity, qualifiedProfile } = require('./memory-evidence');
const { TABLE_FILE_MEMORY_ACTIONS, tableFileMemoryProfile } = require('./table-file-memory-profiles');
const { VCC_MEMORY_ACTIONS, vccMemoryProfile } = require('./vcc-memory-profiles');

const MiB = 1024 ** 2;
// v3.2.20：业务OP数据核对（BizOP v327）下线，其 bizop-* 内存阶段随之移除。
const TARGET_ACTIONS = new Set(['toolbox:split:prepare', 'toolbox:split-rows', 'publication:shared-io']);
const PHASES = Object.freeze({
  'split-prepare': [768, 256, 2],
  'rows-generation': [768, 384, 2],
  'rows-io': [256, 128, 1],
  'publication-io': [256, 128, 1]
});

// 按动作登记的档位：一个动作的候选是线程数从多到少的几档。各模块的档位表分开维护。
const THREAD_TIERS = Object.freeze([
  { actions: VCC_MEMORY_ACTIONS, build: vccMemoryProfile },
  { actions: TABLE_FILE_MEMORY_ACTIONS, build: tableFileMemoryProfile }
]);
const tierOf = (actionKey) => THREAD_TIERS.find(({ actions }) => Object.hasOwn(actions, actionKey)) || null;

function phaseFor(request) {
  if (!TARGET_ACTIONS.has(request.actionKey)) return null;
  if (request.actionKey === 'toolbox:split:prepare') return 'split-prepare';
  if (request.actionKey === 'toolbox:split-rows') return request.ownerKey.startsWith('toolbox:rows-validate:') ? 'rows-io' : 'rows-generation';
  return 'publication-io';
}

// 配置由静态 manifest 的验收确认授予生产资格；额度不是任意文件的最低配置承诺。
function profile(phaseKey, mode, evidenceId = null) {
  if (!Object.hasOwn(PHASES, phaseKey) || !['normal', 'low'].includes(mode)) throw new TypeError('内存阶段无效');
  const [normal, low, connections] = PHASES[phaseKey];
  const bytes = (mode === 'normal' ? normal : low) * MiB;
  const config = {
    version: 1, profileId: `${phaseKey}-${mode}-v1`, phaseKey, phaseMemoryBytes: bytes,
    systemReserveBytes: (mode === 'normal' ? 192 : 128) * MiB,
    sstMemoryBytes: 8 * MiB, sstCacheBytes: 4 * MiB, styleCacheBytes: 8 * MiB,
    sqliteAggregateCacheBytes: (mode === 'normal' ? 24 : 12) * MiB, maxOpenConnections: connections,
    maxInFlightBytes: 4 * MiB, maxSingleRecordBytes: 2 * MiB,
    workerLimits: { maxOldGenerationSizeMb: Math.floor(bytes / MiB * 0.6), maxYoungGenerationSizeMb: 8 },
    validatedEvidenceId: evidenceId
  };
  const policyDigest = createHash('sha256').update(JSON.stringify({ ...config, validatedEvidenceId: null })).digest('hex');
  return validateExecutionMemoryConfig({ ...config, policyDigest });
}

function createRegisteredMemoryPolicy({ compatibilityMemoryBytes, sampleMemory, evidenceFor, inventory }) {
  const registered = new Map();
  const evidence = new Set();
  function register(key, proposals) {
    const candidates = [];
    for (const { mode, build } of proposals) {
      const evidenceId = evidenceFor(build(null), mode);
      if (!evidenceId) continue;
      const config = build(evidenceId);
      evidence.add(`${config.profileId}:${config.policyDigest}:${evidenceId}`);
      candidates.push({ mode, config });
    }
    if (candidates.length) registered.set(key, candidates);
  }
  for (const phaseKey of Object.keys(PHASES)) {
    register(phaseKey, ['normal', 'low'].map((mode) => ({ mode, build: (evidenceId) => profile(phaseKey, mode, evidenceId) })));
  }
  // 按线程数分档的都是普通档，不设独占的低内存档。
  for (const { actions, build } of THREAD_TIERS) {
    for (const [actionKey, profileIds] of Object.entries(actions)) {
      register(actionKey, profileIds.map((profileId) => ({ mode: 'normal', build: (evidenceId) => build(profileId, evidenceId) })));
    }
  }
  return createMemoryAdmissionPolicy({ compatibilityMemoryBytes, sampleMemory,
    resolveRequest(request) {
      const phaseKey = tierOf(request.actionKey) ? request.actionKey : phaseFor(request);
      if (!phaseKey) return null;
      // 目标 job 的零资源 base 尚未创建载体，不与自己的 phase 形成重型互斥。
      if (request.kind === 'base') return { migrated: false, heavy: false, maxGrowthBytes: 0 };
      const candidates = request.kind === 'phase' && registered.get(phaseKey);
      if (!candidates) return null;
      return { migrated: true, heavy: true,
        maxGrowthBytes: Math.max(...candidates.map((item) => item.config.phaseMemoryBytes)), candidates };
    },
    isEvidenceValid: (config) => evidence.has(`${config.profileId}:${config.policyDigest}:${config.validatedEvidenceId}`),
    externalPressure: inventory,
    isContinuationBlocking: isLegacyMemoryContinuationBlocking
  });
}

function productionEvidence() {
  // 人工确认由随包静态清单授予，不提供 Renderer、环境变量或 runtime options 放行开关。
  // v2 不依赖构建/压力报告摘要；v1 历史证据仍按原规则核验。活动覆盖在每次准入时检查。
  let identity = null;
  try {
    if (qualification.status === 'qualified') identity = qualification.schemaVersion === 2
      ? { platform: process.platform, arch: process.arch, electronVersion: process.versions.electron || null }
      : sourceIdentity();
  } catch (_error) { /* 历史构建身份不可读时保留兼容准入，不中断应用启动。 */ }
  return (config) => identity ? qualifiedProfile(qualification, config, identity) : null;
}

function createProductionMemoryPolicy({ compatibilityMemoryBytes, getGovernor }) {
  return createRegisteredMemoryPolicy({ compatibilityMemoryBytes, sampleMemory: createMemorySampler(),
    evidenceFor: productionEvidence(),
    inventory: () => inventoryForGovernor(getGovernor)
  });
}

// 按线程数分档的任务在没有合格档位时不申请额度、直接按原来的方式运行；判断与生产策略用同一份资格核验。
function hasQualifiedProfile({ actions, build }, actionKey) {
  if (!Object.hasOwn(actions, actionKey)) return false;
  const evidenceFor = productionEvidence();
  return actions[actionKey].some((profileId) => Boolean(evidenceFor(build(profileId))));
}
const hasQualifiedVccProfile = (actionKey) => hasQualifiedProfile({ actions: VCC_MEMORY_ACTIONS, build: vccMemoryProfile }, actionKey);
const hasQualifiedTableFileProfile = (actionKey) => hasQualifiedProfile({ actions: TABLE_FILE_MEMORY_ACTIONS, build: tableFileMemoryProfile }, actionKey);

// 只能装配到显式 non-production runtime 的 Governor；测试通过不改变 production manifest。
function createExperimentalMemoryPolicy({ compatibilityMemoryBytes = 0, sampleMemory,
  inventory = () => ({ inventoryComplete: true, blockers: [] }), modes = ['normal', 'low'] }) {
  if (!Array.isArray(modes) || modes.length === 0 || modes.some((mode) => !['normal', 'low'].includes(mode))) throw new TypeError('实验模式无效');
  return createRegisteredMemoryPolicy({ compatibilityMemoryBytes, sampleMemory, inventory,
    evidenceFor: (_config, mode) => modes.includes(mode) ? 'non-production-capacity-experiment' : null });
}

module.exports = { PHASES, profile, phaseFor, createProductionMemoryPolicy, createExperimentalMemoryPolicy,
  hasQualifiedTableFileProfile, hasQualifiedVccProfile };
