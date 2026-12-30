'use strict';
// 当前人工验收清单 → 真实生产策略 → Governor → rows 真实 Worker 与发布恢复（v3.2.20 起不含已下线的 BizOP 阶段）。
// Windows 平台事实和可用内存是注入夹具；不冒充 Windows 实机或安装包验收。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const qualification = require('../../src/main-process/execution-descriptors/memory-qualification.json');
const { PHASES, profile } = require('../../src/main-process/execution-descriptors/memory-profiles');
const { TABLE_FILE_MEMORY_PROFILE_IDS, tableFileMemoryProfile } = require('../../src/main-process/execution-descriptors/table-file-memory-profiles');
const { VCC_IMPORT_ACTION, VCC_MEMORY_PROFILE_IDS, vccMemoryProfile } = require('../../src/main-process/execution-descriptors/vcc-memory-profiles');
const { createResourceGovernor, closeResourceGovernor } = require('../../src/main-process/background-execution/resource-governor');
const { registerMemoryGovernor, sealMemoryActivityInventory, memoryActivitySnapshot,
  observeMemoryCarrier } = require('../../src/main-process/memory-activity');
const { loadProductionMemoryProfiles } = require('../../tests/helpers/production-memory-policy');
const { runScenario } = require('../lib/low-memory-scenario');
const MiB = 1024 ** 2;
const runtime = { platform: 'win32', arch: 'x64', versions: { electron: '36.9.5' } };
const resources = { cpuSlots: 1, workerThreadSlots: 1, utilityProcessSlots: 0, ioHeavySlots: 1, memoryBytes: 1024 * MiB };
const requests = {
  'split-prepare': ['toolbox:split:prepare', 'toolbox-split-read'],
  'rows-generation': ['toolbox:split-rows', 'toolbox:rows-generate:test'],
  'rows-io': ['toolbox:split-rows', 'toolbox:rows-validate:test'],
  'publication-io': ['publication:shared-io', 'publication:test']
};
const cases = [];
const test = (name, run) => cases.push({ name, run });
async function withGovernor(options, run) {
  const state = { availableMiB: 4096, ageMs: 0 };
  const { createProductionMemoryPolicy } = loadProductionMemoryProfiles({ runtime,
    qualification: options.qualification ?? qualification,
    sampleMemory: () => ({ availableBytes: state.availableMiB * MiB, sampledAt: Date.now() - state.ageMs }) });
  let governor;
  const policy = createProductionMemoryPolicy({ compatibilityMemoryBytes: 0, getGovernor: () => governor });
  governor = createResourceGovernor({ budgets: { ...resources, cpuSlots: 2, workerThreadSlots: 2,
    ioHeavySlots: 2, memoryBytes: 2048 * MiB, ...options.budgets }, memoryAdmission: policy, memoryRecheckMs: 5 });
  const unregister = registerMemoryGovernor(governor);
  const acquire = (phase, extra = {}) => governor.acquirePhaseLease({ actionKey: requests[phase][0],
    ownerKey: requests[phase][1], resources, timeoutMs: 40, lowMemoryBehavior: 'queue', ...extra });
  try { await run({ state, governor, acquire }); }
  finally {
    const snapshot = governor.snapshot(); closeResourceGovernor(governor); unregister();
    assert.equal(snapshot.activeLeaseCount, 0); assert.equal(snapshot.queued.size, 0);
    assert.deepEqual(memoryActivitySnapshot().blockers, []);
  }
}

test('随包清单为人工确认 PASS，并列出工具箱四阶段的普通与低内存配置、VCC 导入的四个档位和表格文件数据处理的三个档位', async () => {
  assert.equal(qualification.schemaVersion, 2); assert.equal(qualification.status, 'qualified');
  assert.equal(qualification.approval.kind, 'manual-acceptance'); assert.equal(qualification.approval.result, 'PASS');
  assert.deepEqual(qualification.profiles.map(({ profileId }) => profileId).sort(), [
    ...Object.keys(PHASES).flatMap((phase) => ['normal', 'low'].map((mode) => profile(phase, mode).profileId)),
    ...VCC_MEMORY_PROFILE_IDS,
    ...TABLE_FILE_MEMORY_PROFILE_IDS
  ].sort());
  assert.deepEqual(Object.keys(requests).sort(), Object.keys(PHASES).sort());
});
test('人工确认不会绕过实际活动覆盖未闭合的保护', () => withGovernor({}, async ({ acquire }) => {
  await assert.rejects(acquire('split-prepare'), { code: 'ADMISSION_TIMEOUT' });
  sealMemoryActivityInventory();
}));
test('零兼容预算下生产策略按实时内存选择工具箱全部八个获批配置', () => withGovernor({}, async ({ state, acquire }) => {
  for (const phase of Object.keys(requests)) for (const mode of ['normal', 'low']) {
    const config = profile(phase, mode);
    state.availableMiB = mode === 'normal' ? 4096 : (config.phaseMemoryBytes + config.systemReserveBytes) / MiB;
    const lease = await acquire(phase);
    try {
      assert.equal(lease.memoryMode, mode); assert.equal(lease.memoryConfig.profileId, config.profileId);
      assert.equal(lease.memoryConfig.validatedEvidenceId, qualification.approval.reference);
      assert.equal(lease.resources.memoryBytes, config.phaseMemoryBytes);
      assert.equal(lease.resources.cpuSlots, 1); assert.equal(lease.resources.workerThreadSlots, 1);
      assert.equal(lease.resources.ioHeavySlots, 1);
    } finally { lease.release(); }
  }
}));
// 可用内存刚好够哪一档就取得哪一档，比最小的一档还少就排不上。
const assertTiers = (ownerKey, buildProfile, tiers) => withGovernor({}, async ({ state, governor }) => {
  const acquire = (actionKey) => governor.acquirePhaseLease({ actionKey, ownerKey,
    resources: { ...resources, memoryBytes: 0 }, timeoutMs: 40, lowMemoryBehavior: 'queue' });
  const needed = (profileId) => {
    const config = buildProfile(profileId);
    return (config.phaseMemoryBytes + config.systemReserveBytes) / MiB;
  };
  for (const [actionKey, profileIds] of tiers) {
    for (const profileId of profileIds) {
      state.availableMiB = needed(profileId);
      const lease = await acquire(actionKey);
      try { assert.equal(lease.memoryConfig.profileId, profileId); assert.equal(lease.memoryMode, 'normal'); }
      finally { lease.release(); }
    }
    state.availableMiB = needed(profileIds.at(-1)) - 1;
    await assert.rejects(acquire(actionKey), { code: 'ADMISSION_TIMEOUT' });
  }
});
test('VCC 导入按实时内存选档：内存够用 4 线程，不够时依次降到 2 线程、1 线程，再不够就排不上', () => assertTiers(
  'vcc-financial-op-import', vccMemoryProfile, [['vcc-financial-op:inspect:x4', ['vcc-inspect-x4-v2', 'vcc-inspect-x2-v2', 'vcc-inspect-x1-v2']],
    [VCC_IMPORT_ACTION, ['vcc-import-x1-v2']]]));
test('表格文件数据处理按实时内存选档：6、4、2 个处理线程依次降，再不够就排不上', () => assertTiers(
  'table-file-processing', tableFileMemoryProfile, [['table-file:run:x6', TABLE_FILE_MEMORY_PROFILE_IDS]]));
test('待定清单仍走兼容路径，零预算公共读取保留原能力', () => withGovernor({
  qualification: { ...qualification, status: 'pending' }
}, async ({ acquire }) => {
  const lease = await acquire('split-prepare', { resources: { ...resources, memoryBytes: 0 } });
  try { assert.equal(lease.memoryConfig, null); assert.equal(lease.resources.memoryBytes, 0); }
  finally { lease.release(); }
}));
test('系统内存不足会超时，释放外部内存后重试可使用低档', () => withGovernor({}, async ({ state, acquire }) => {
  state.availableMiB = 383;
  await assert.rejects(acquire('split-prepare'), { code: 'ADMISSION_TIMEOUT' });
  state.availableMiB = 384;
  const lease = await acquire('split-prepare');
  try { assert.equal(lease.memoryMode, 'low'); } finally { lease.release(); }
}));
test('过期内存样本仍拒绝，不把人工确认当作无限可用内存', () => withGovernor({}, async ({ state, acquire }) => {
  state.ageMs = 2000;
  await assert.rejects(acquire('split-prepare'), { code: 'RESOURCE_MEMORY_SAMPLE_UNAVAILABLE' });
}));
test('Worker 固定配额不足仍立即拒绝', () => withGovernor({ budgets: { workerThreadSlots: 0 } }, async ({ acquire }) => {
  await assert.rejects(acquire('split-prepare'), { code: 'RESOURCE_BUDGET_UNAVAILABLE' });
}));
test('未知增长载体真退出和低档互斥仍决定何时放行', () => withGovernor({}, async ({ state, acquire }) => {
  state.availableMiB = 512;
  const carrier = observeMemoryCarrier(() => new EventEmitter());
  try { await assert.rejects(acquire('split-prepare'), { code: 'ADMISSION_TIMEOUT' }); }
  finally { carrier.emit('exit', 0); }
  const low = await acquire('split-prepare');
  try {
    assert.equal(low.memoryMode, 'low'); state.availableMiB = 4096;
    await assert.rejects(acquire('rows-generation'), { code: 'ADMISSION_TIMEOUT' });
  } finally { low.release(); }
  const normal = await acquire('rows-generation');
  try { assert.equal(normal.memoryMode, 'normal'); } finally { normal.release(); }
}));
test('真实生产选档贯穿完整 rows 工作流，普通与低内存输出一致', async () => {
  function memoryPolicyFactory({ getGovernor, sampleMemory }) {
    const { createProductionMemoryPolicy } = loadProductionMemoryProfiles({ runtime, sampleMemory });
    return createProductionMemoryPolicy({ compatibilityMemoryBytes: 0, getGovernor });
  }
  const normal = await runScenario({ rows: 1000, availableMiB: 2048, memoryPolicyFactory });
  const low = await runScenario({ rows: 1000, availableMiB: 512, memoryPolicyFactory });
  assert.equal(low.rowsDigest, normal.rowsDigest); assert.ok(normal.grants.length > 0);
  assert.ok(normal.grants.every((grant) => grant.mode === 'normal'));
  for (const phase of ['split-prepare', 'rows-generation']) {
    assert.ok(low.grants.some((grant) => grant.profileId === `${phase}-low-v1`), phase);
  }
  // 512 MiB 仍足以容纳部分 IO 普通档；真实选档保持普通优先。
  assert.ok(low.grants.some((grant) => grant.profileId === 'publication-io-normal-v1'));
});
(async () => {
  let passed = 0;
  for (const { name, run } of cases) {
    await run(); passed++; console.log(`PASS ${name}`);
  }
  console.log(`==== ${passed}/${cases.length} PASS ====`);
})().catch((error) => { console.error('FAILURES', error); process.exitCode = 1; });
