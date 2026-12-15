'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { qualifiedProfile } = require('../../../src/main-process/execution-descriptors/memory-evidence');
const { PHASES, profile, createExperimentalMemoryPolicy } = require('../../../src/main-process/execution-descriptors/memory-profiles');
const qualification = require('../../../src/main-process/execution-descriptors/memory-qualification.json');
const {
  VCC_IMPORT_ACTION, VCC_MEMORY_ACTIONS, VCC_MEMORY_PROFILE_IDS,
  vccInspectAction, vccInspectThreadLimit, vccMemoryProfile, vccThreadBudget
} = require('../../../src/main-process/execution-descriptors/vcc-memory-profiles');
const { loadProductionMemoryProfiles } = require('../../helpers/production-memory-policy');

const MIB = 1024 ** 2;
const WINDOWS = { platform: 'win32', arch: 'x64', versions: { electron: '36.9.5' } };
const IDENTITY = { platform: 'win32', arch: 'x64', electronVersion: '36.9.5' };
const RESOURCES = { cpuSlots: 1, workerThreadSlots: 1, utilityProcessSlots: 0, ioHeavySlots: 1, memoryBytes: 0 };

// 工具箱的 8 个档位，加上调用方指定的 VCC 档位条目（不含随包清单里的 VCC 条目）。
function manifestWith(entries) {
  const toolbox = qualification.profiles.filter(({ profileId }) => !VCC_MEMORY_PROFILE_IDS.includes(profileId));
  return { ...structuredClone(qualification), profiles: [...structuredClone(toolbox), ...entries] };
}

function entryFor(profileId, extra = {}) {
  return { profileId, policyDigest: vccMemoryProfile(profileId).policyDigest, ...extra };
}

test('新增 VCC 档位不改变工具箱 8 个档位的摘要，已验收资格继续有效', () => {
  for (const phase of Object.keys(PHASES)) {
    for (const mode of ['normal', 'low']) {
      assert.equal(qualifiedProfile(qualification, profile(phase, mode), IDENTITY), qualification.approval.reference);
    }
  }
});

test('VCC 档位没有写进清单时一律不合格，导入按原来的单线程方式', () => {
  const manifest = manifestWith([]);
  for (const profileId of VCC_MEMORY_PROFILE_IDS) {
    assert.equal(qualifiedProfile(manifest, vccMemoryProfile(profileId), IDENTITY), null);
  }
  const { hasQualifiedVccProfile } = loadProductionMemoryProfiles({ qualification: manifest, runtime: WINDOWS });
  for (const actionKey of Object.keys(VCC_MEMORY_ACTIONS)) assert.equal(hasQualifiedVccProfile(actionKey), false);
});

test('随包清单启用全部 VCC 档位：只在 Windows x64 生效，各自记录确认，不沿用工具箱的确认', () => {
  for (const profileId of VCC_MEMORY_PROFILE_IDS) {
    const { approval } = qualification.profiles.find((item) => item.profileId === profileId);
    assert.notEqual(approval.reference, qualification.approval.reference);
    assert.equal(qualifiedProfile(qualification, vccMemoryProfile(profileId), IDENTITY), approval.reference);
  }
  const windows = loadProductionMemoryProfiles({ runtime: WINDOWS });
  const mac = loadProductionMemoryProfiles({ runtime: { ...WINDOWS, platform: 'darwin', arch: 'arm64' } });
  const policy = windows.createProductionMemoryPolicy({ compatibilityMemoryBytes: 0, getGovernor: () => null });
  for (const [actionKey, profileIds] of Object.entries(VCC_MEMORY_ACTIONS)) {
    assert.equal(windows.hasQualifiedVccProfile(actionKey), true);
    assert.equal(mac.hasQualifiedVccProfile(actionKey), false);
    const prepared = policy.prepare({ kind: 'phase', actionKey, ownerKey: 'vcc-financial-op-import' }, RESOURCES);
    assert.deepEqual(prepared.candidates.map((candidate) => candidate.config.profileId), [...profileIds]);
  }
});

test('VCC 档位单独验收：只启用写进清单的档位，确认记录不完整时不生效', () => {
  const approval = { ...qualification.approval, reference: 'manual-vcc-import-test', releaseVersion: '3.2.29' };
  const manifest = manifestWith([entryFor('vcc-inspect-x2-v2', { approval })]);
  assert.equal(qualifiedProfile(manifest, vccMemoryProfile('vcc-inspect-x2-v2'), IDENTITY), 'manual-vcc-import-test');
  assert.equal(qualifiedProfile(manifest, vccMemoryProfile('vcc-inspect-x4-v2'), IDENTITY), null);
  assert.equal(qualifiedProfile(manifest, profile('split-prepare', 'low'), IDENTITY), qualification.approval.reference);
  for (const broken of [null, {}, { ...approval, result: 'FAIL' }, { ...approval, confirmedAt: '' }, { ...approval, kind: 'runtime-option' }]) {
    assert.equal(qualifiedProfile(manifestWith([entryFor('vcc-inspect-x2-v2', { approval: broken })]),
      vccMemoryProfile('vcc-inspect-x2-v2'), IDENTITY), null);
  }
  assert.equal(qualifiedProfile(manifest, vccMemoryProfile('vcc-inspect-x2-v2'), { ...IDENTITY, platform: 'darwin' }), null);

  const production = loadProductionMemoryProfiles({ qualification: manifest, runtime: WINDOWS });
  assert.equal(production.hasQualifiedVccProfile('vcc-financial-op:inspect:x4'), true, '4 线程档未验收时可以用 2 线程档');
  assert.equal(production.hasQualifiedVccProfile('vcc-financial-op:inspect:x1'), false);
  assert.equal(production.hasQualifiedVccProfile(VCC_IMPORT_ACTION), false);
  assert.equal(production.hasQualifiedVccProfile('toolbox:split:prepare'), false, '只回答 VCC 动作');
  const policy = production.createProductionMemoryPolicy({ compatibilityMemoryBytes: 0, getGovernor: () => null });
  const prepared = policy.prepare({ kind: 'phase', actionKey: 'vcc-financial-op:inspect:x4', ownerKey: 'vcc-financial-op-import' }, RESOURCES);
  assert.deepEqual(prepared.candidates.map((candidate) => candidate.config.profileId), ['vcc-inspect-x2-v2']);
});

test('候选按线程数从多到少排列，全部是普通档：预检期间其他模块不会被独占屏障挡住', () => {
  const policy = createExperimentalMemoryPolicy({ sampleMemory: () => ({ availableBytes: 0, sampledAt: 0 }) });
  for (const [actionKey, profileIds] of Object.entries(VCC_MEMORY_ACTIONS)) {
    const prepared = policy.prepare({ kind: 'phase', actionKey, ownerKey: 'vcc-financial-op-import' }, RESOURCES);
    assert.deepEqual(prepared.candidates.map((candidate) => candidate.config.profileId), [...profileIds]);
    assert.ok(prepared.candidates.every((candidate) => candidate.mode === 'normal'));
    assert.deepEqual(prepared.candidates.map((candidate) => candidate.resources.memoryBytes),
      prepared.candidates.map((candidate) => candidate.config.phaseMemoryBytes));
  }
});

test('阶段额度等于各线程份额之和，16 GB 机器的四线程档在总预算之内', () => {
  for (const profileId of VCC_MEMORY_PROFILE_IDS) {
    const config = vccMemoryProfile(profileId);
    const budget = vccThreadBudget(config);
    assert.equal(budget.memoryLimits.phaseMemoryBytes * budget.threads, config.phaseMemoryBytes);
    assert.equal(budget.readerBudgets.memoryBudgetBytes * budget.threads, config.sstMemoryBytes);
    assert.equal(budget.readerBudgets.directReadCacheBytes * budget.threads, config.sstCacheBytes);
    if (profileId === 'vcc-import-x1-v2') {
      assert.equal(budget.resourceLimits, undefined, '正式导入不设堆上限：到上限时线程会被直接结束，而写正式表期间不能中止');
      continue;
    }
    const heapBytes = (budget.resourceLimits.maxOldGenerationSizeMb + budget.resourceLimits.maxYoungGenerationSizeMb) * MIB;
    assert.ok(heapBytes < budget.memoryLimits.phaseMemoryBytes, '堆上限要小于份额，留出共享字符串等堆外占用');
  }
  assert.equal(vccThreadBudget(vccMemoryProfile('vcc-inspect-x4-v2')).threads, 4);
  assert.ok(vccMemoryProfile('vcc-inspect-x4-v2').phaseMemoryBytes <= 16 * 1024 ** 3 / 4);
  assert.throws(() => vccMemoryProfile('vcc-inspect-x8-v1'), TypeError);
});

test('没有取得档位时按原来的方式：一个线程，不设任何限制', () => {
  assert.deepEqual(vccThreadBudget(null),
    { profileId: null, threads: 1, resourceLimits: undefined, readerBudgets: undefined, memoryLimits: null });
});

test('线程数不超过工作表总数与核数减二，并据此选择动作', () => {
  for (const [sheets, parallelism, threads, actionKey] of [
    [1, 20, 1, 'vcc-financial-op:inspect:x1'], [2, 20, 2, 'vcc-financial-op:inspect:x2'],
    [3, 20, 3, 'vcc-financial-op:inspect:x4'], [9, 20, 4, 'vcc-financial-op:inspect:x4'],
    [9, 4, 2, 'vcc-financial-op:inspect:x2'], [9, 2, 1, 'vcc-financial-op:inspect:x1'], [9, 1, 1, 'vcc-financial-op:inspect:x1']
  ]) {
    assert.equal(vccInspectThreadLimit(sheets, parallelism), threads);
    assert.equal(vccInspectAction(threads), actionKey);
    assert.ok(Object.hasOwn(VCC_MEMORY_ACTIONS, actionKey));
  }
});
