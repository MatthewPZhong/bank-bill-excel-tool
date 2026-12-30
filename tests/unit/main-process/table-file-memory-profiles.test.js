'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { qualifiedProfile } = require('../../../src/main-process/execution-descriptors/memory-evidence');
const { PHASES, profile, createExperimentalMemoryPolicy } = require('../../../src/main-process/execution-descriptors/memory-profiles');
const qualification = require('../../../src/main-process/execution-descriptors/memory-qualification.json');
const {
  TABLE_FILE_MEMORY_ACTIONS, TABLE_FILE_MEMORY_PROFILE_IDS, tableFileMemoryProfile, tableFileRunAction, tableFileThreadBudget
} = require('../../../src/main-process/execution-descriptors/table-file-memory-profiles');
const { VCC_MEMORY_PROFILE_IDS, vccMemoryProfile } = require('../../../src/main-process/execution-descriptors/vcc-memory-profiles');
const { loadProductionMemoryProfiles } = require('../../helpers/production-memory-policy');

const MIB = 1024 ** 2;
const WINDOWS = { platform: 'win32', arch: 'x64', versions: { electron: '36.9.5' } };
const IDENTITY = { platform: 'win32', arch: 'x64', electronVersion: '36.9.5' };
const RESOURCES = { cpuSlots: 1, workerThreadSlots: 1, utilityProcessSlots: 0, ioHeavySlots: 1, memoryBytes: 0 };
const REQUEST = { kind: 'phase', ownerKey: 'table-file-processing' };

test('新增表格文件档位不改变工具箱与 VCC 档位的摘要，已验收资格继续有效', () => {
  for (const phase of Object.keys(PHASES)) {
    for (const mode of ['normal', 'low']) assert.equal(qualifiedProfile(qualification, profile(phase, mode), IDENTITY), qualification.approval.reference);
  }
  for (const profileId of VCC_MEMORY_PROFILE_IDS) assert.ok(qualifiedProfile(qualification, vccMemoryProfile(profileId), IDENTITY));
});

test('随包清单启用全部档位：只在 Windows x64 生效，各自记录确认', () => {
  for (const profileId of TABLE_FILE_MEMORY_PROFILE_IDS) {
    const { approval } = qualification.profiles.find((item) => item.profileId === profileId);
    assert.notEqual(approval.reference, qualification.approval.reference);
    assert.equal(qualifiedProfile(qualification, tableFileMemoryProfile(profileId), IDENTITY), approval.reference);
  }
  const windows = loadProductionMemoryProfiles({ runtime: WINDOWS });
  const mac = loadProductionMemoryProfiles({ runtime: { ...WINDOWS, platform: 'darwin', arch: 'arm64' } });
  const policy = windows.createProductionMemoryPolicy({ compatibilityMemoryBytes: 0, getGovernor: () => null });
  for (const [actionKey, profileIds] of Object.entries(TABLE_FILE_MEMORY_ACTIONS)) {
    assert.equal(windows.hasQualifiedTableFileProfile(actionKey), true);
    assert.equal(windows.hasQualifiedVccProfile(actionKey), false, '只回答各自的动作');
    assert.equal(mac.hasQualifiedTableFileProfile(actionKey), false);
    const prepared = policy.prepare({ ...REQUEST, actionKey }, RESOURCES);
    assert.deepEqual(prepared.candidates.map((candidate) => candidate.config.profileId), [...profileIds]);
  }
});

test('档位没有写进清单时一律不用多线程；只写进一部分时只用写进去的', () => {
  const others = qualification.profiles.filter(({ profileId }) => !TABLE_FILE_MEMORY_PROFILE_IDS.includes(profileId));
  const load = (entries) => loadProductionMemoryProfiles({ qualification: { ...qualification, profiles: [...others, ...entries] }, runtime: WINDOWS });
  const none = load([]);
  for (const actionKey of Object.keys(TABLE_FILE_MEMORY_ACTIONS)) assert.equal(none.hasQualifiedTableFileProfile(actionKey), false);
  assert.equal(none.hasQualifiedVccProfile('vcc-financial-op:inspect:x4'), true);

  const some = load(qualification.profiles.filter(({ profileId }) => profileId === 'table-file-x4-v1'));
  assert.equal(some.hasQualifiedTableFileProfile('table-file:run:x6'), true);
  assert.equal(some.hasQualifiedTableFileProfile('table-file:run:x2'), false);
  const prepared = some.createProductionMemoryPolicy({ compatibilityMemoryBytes: 0, getGovernor: () => null })
    .prepare({ ...REQUEST, actionKey: 'table-file:run:x6' }, RESOURCES);
  assert.deepEqual(prepared.candidates.map((candidate) => candidate.config.profileId), ['table-file-x4-v1']);
});

test('候选按处理线程数从多到少排列，全部是普通档：运行期间其他模块不会被独占屏障挡住', () => {
  const policy = createExperimentalMemoryPolicy({ sampleMemory: () => ({ availableBytes: 0, sampledAt: 0 }) });
  for (const [actionKey, profileIds] of Object.entries(TABLE_FILE_MEMORY_ACTIONS)) {
    const { candidates } = policy.prepare({ ...REQUEST, actionKey }, RESOURCES);
    assert.deepEqual(candidates.map((candidate) => candidate.config.profileId), [...profileIds]);
    assert.ok(candidates.every((candidate) => candidate.mode === 'normal'));
    const threads = candidates.map((candidate) => tableFileThreadBudget(candidate.config).threads);
    assert.deepEqual(threads, [...threads].sort((left, right) => right - left));
  }
});

test('额度容得下各线程的堆与缓存；最大一档不超过 1.5 GB，也在 16 GB 电脑的总预算之内', () => {
  for (const profileId of TABLE_FILE_MEMORY_PROFILE_IDS) {
    const config = tableFileMemoryProfile(profileId);
    const { threads, chunkLimits, coordinatorLimits } = tableFileThreadBudget(config);
    const heapBytes = (limits) => (limits.maxOldGenerationSizeMb + limits.maxYoungGenerationSizeMb) * MIB;
    assert.ok(threads * heapBytes(chunkLimits) + heapBytes(coordinatorLimits) + config.sstCacheBytes + config.sstMemoryBytes <= config.phaseMemoryBytes, profileId);
  }
  const largest = tableFileMemoryProfile('table-file-x6-v1').phaseMemoryBytes;
  assert.ok(largest <= 1536 * MIB);
  assert.ok(largest <= 16 * 1024 ** 3 / 4);
  assert.throws(() => tableFileMemoryProfile('table-file-x8-v1'), TypeError);
});

test('处理线程数不超过逻辑核心数减二；不够两个时不用多线程', () => {
  for (const [parallelism, actionKey] of [
    [64, 'table-file:run:x6'], [8, 'table-file:run:x6'], [7, 'table-file:run:x4'], [6, 'table-file:run:x4'],
    [5, 'table-file:run:x2'], [4, 'table-file:run:x2'], [3, null], [1, null], [undefined, null]
  ]) assert.equal(tableFileRunAction(parallelism), actionKey, String(parallelism));
});
