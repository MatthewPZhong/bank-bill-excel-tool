'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const HISTORICAL_E13_G_REF = '138c5b43e345ff4c19f3bcf243bcb1f119c7c105';

const {
  bindingSnapshot
} = require('../../../../src/main-process/background-execution/action-task-binding-registry');
const {
  CANONICAL_ACTION_KEYS,
  LEGACY_HANDLER_PAIRS,
  createActionManifest
} = require('../../../../src/main-process/background-execution/action-manifest');
const {
  validateActionCoverage
} = require('../../../../src/main-process/background-execution/coverage-check');
const {
  createCapabilityInventory,
  validateCapabilityInventory
} = require('../../../../src/main-process/background-execution/capability-inventory');
const {
  createEffectiveProductionStrategySnapshot,
  validateEffectiveProductionStrategySnapshot
} = require('../../../../src/main-process/background-execution/production-strategy-snapshot');
const {
  BACKGROUND_EXECUTION_POLICIES
} = require('../../../../src/main-process/execution-descriptors/policy-catalog');

function harness(overrides = {}) {
  const bindings = overrides.bindings || bindingSnapshot();
  const policies = overrides.policies || BACKGROUND_EXECUTION_POLICIES;
  const manifest = overrides.manifest || createActionManifest({ bindings, policies });
  const capabilityInventory = overrides.capabilityInventory || createCapabilityInventory({
    manifest,
    policies
  });
  return { bindings, policies, manifest, capabilityInventory };
}

function actionByKey(collection, actionKey) {
  return collection.actions.find((action) => action.actionKey === actionKey);
}

// v3.2.20 下线业务OP数据核对（含 v327）、月度Pending数据核对、收单单据币种校验、月度银行对账单BU回填校验：
//   manifest 由 67 action / 74 pair 收缩为 39 / 45，其余条目不变（证据 manifest-current 已按 --write 重算）。
// v3.2.26 平盘后端清空：删除 position:import（4 pair）与 position:export-run（2 pair），
//   manifest 由 39 action / 45 pair 收缩为 37 / 39，runtime policy 25 → 23，六面 surface 234 → 222。
test('E13-G current manifest 以独立 37 action / 39 pair authority 达到六面 100% coverage', () => {
  const current = harness();
  const result = validateActionCoverage(current.manifest, current);
  assert.equal(CANONICAL_ACTION_KEYS.length, 37);
  assert.equal(LEGACY_HANDLER_PAIRS.length, 39);
  assert.equal(CANONICAL_ACTION_KEYS.some((actionKey) => actionKey.startsWith('position:')), false);
  assert.equal(
    LEGACY_HANDLER_PAIRS.some(([, taskKey]) => taskKey.startsWith('position-reconciliation:')),
    false
  );
  assert.deepEqual(current.manifest.counts, {
    actionCount: 37,
    legacyPairCount: 39,
    runtimePolicyCount: 23,
    legacyOnlyCount: 12,
    platformCanaryCount: 2
  });
  assert.deepEqual(result, {
    valid: true,
    actionCount: 37,
    legacyPairCount: 39,
    runtimePolicyCount: 23,
    surfaceCount: 6,
    coveredActionSurfaceCount: 222,
    expectedActionSurfaceCount: 222,
    coveragePercent: 100
  });
  assert.equal(Object.isFrozen(current.manifest), true);
  assert.equal(Object.isFrozen(current.manifest.surfaces.publishers), true);
});

test('Capability Inventory 与 Effective Production Strategy 分离，仅 rows 显式开启', () => {
  const current = harness();
  const snapshot = createEffectiveProductionStrategySnapshot(current);
  // v3.2.26 平盘后端清空：action 39 → 37、implemented 25 → 23、legacy effective 38 → 36。
  assert.deepEqual(current.capabilityInventory.counts, {
    actionCount: 37,
    implementedCount: 23,
    legacyOnlyCount: 12,
    platformCanaryCount: 2
  });
  assert.deepEqual(snapshot.counts, {
    actionCount: 37,
    productionEnabledCount: 1,
    legacyEffectiveCount: 36
  });
  for (const action of snapshot.actions) {
    const enabled = action.actionKey === 'toolbox:split-rows';
    assert.equal(action.effectiveMode, enabled ? 'thread-single' : 'legacy');
    assert.equal(action.effectiveWorkerCount, enabled ? 1 : 0);
    assert.equal(action.featureFlag, enabled);
  }

  const duplicate = actionByKey(current.capabilityInventory, 'duplicate:import');
  const duplicateStrategy = actionByKey(snapshot, 'duplicate:import');
  assert.equal(duplicate.capabilityMode, 'thread-pool');
  assert.equal(duplicate.runtimeRegistered, true);
  assert.equal(duplicateStrategy.effectiveMode, 'legacy');
  assert.equal(duplicateStrategy.effectiveWorkerCount, 0);
  assert.equal(duplicateStrategy.featureFlag, false);
  assert.equal(duplicateStrategy.legacyAvailable, true);

  // v3.2.26 平盘后端清空：原样例 position:import 已删，改用同样带专属降级原因的 new-account:generate。
  const newAccount = actionByKey(current.capabilityInventory, 'new-account:generate');
  const newAccountStrategy = actionByKey(snapshot, 'new-account:generate');
  assert.equal(newAccount.capabilityMode, 'thread-single');
  assert.equal(newAccount.handlerRoute, 'legacy-main');
  assert.equal(newAccountStrategy.effectiveMode, 'legacy');
  assert.equal(
    newAccountStrategy.downgradeReason,
    'E10-B Publisher and R3.2.3 Windows/manual gates not yet passed'
  );
  assert.equal(actionByKey(current.capabilityInventory, 'position:import'), undefined);
  assert.equal(actionByKey(snapshot, 'position:export-run'), undefined);

  const validation = validateEffectiveProductionStrategySnapshot(snapshot, current);
  assert.deepEqual(validation, {
    valid: true,
    actionCount: 37,
    productionEnabledCount: 1,
    legacyEffectiveCount: 36
  });
  assert.deepEqual(validateCapabilityInventory(current.capabilityInventory, current), {
    valid: true,
    actionCount: 37,
    implementedCount: 23,
    legacyOnlyCount: 12,
    platformCanaryCount: 2
  });
});

test('PreFund deferred bank import/run 必须独立显示 legacy 策略，不得由 MPT/export 代偿', () => {
  const current = harness();
  const snapshot = createEffectiveProductionStrategySnapshot(current);
  for (const [actionKey, taskKey] of [
    ['pre-fund:bank-import', 'pre-fund-reconciliation:import-bank'],
    ['pre-fund:run', 'pre-fund-reconciliation:run']
  ]) {
    const manifestAction = actionByKey(current.manifest, actionKey);
    const capability = actionByKey(current.capabilityInventory, actionKey);
    const strategy = actionByKey(snapshot, actionKey);
    assert.deepEqual(manifestAction.legacyTaskKeys, [taskKey]);
    assert.equal(manifestAction.capabilityStatus, 'legacy-only');
    assert.equal(manifestAction.handlerRoute, 'legacy-main');
    assert.equal(capability.capabilityStatus, 'legacy-only');
    assert.equal(capability.runtimeRegistered, false);
    assert.equal(capability.legacyAvailable, true);
    assert.equal(strategy.effectiveMode, 'legacy');
    assert.equal(strategy.effectiveWorkerCount, 0);
    assert.equal(strategy.featureFlag, false);
    assert.equal(strategy.downgradeReason, 'no-runtime-policy');
  }
});

// v3.2.26 平盘后端清空：原用例只验证 position:import 的 import-result route（E13-F 平盘导入适配器已删）。
//   改为固定仍在的 mature action toolbox:publish，并要求全部 39 条 route 都是真实 legacy Main route。
test('Toolbox publish 只记录真实 legacy Main route，全部 handler route 不伪造 managed capability route', () => {
  const current = harness();
  const route = current.manifest.handlerRoutes.find((item) => (
    item.actionKey === 'toolbox:publish' &&
    item.legacyTaskKey === 'toolbox:split:export'
  ));
  assert.deepEqual(route, {
    actionKey: 'toolbox:publish',
    legacyTaskKey: 'toolbox:split:export',
    routeKind: 'legacy-main',
    managedCapabilityRoute: false
  });
  assert.equal(current.manifest.handlerRoutes.length, 39);
  for (const item of current.manifest.handlerRoutes) {
    assert.equal(item.routeKind, 'legacy-main', `${item.actionKey} -> ${item.legacyTaskKey}`);
    assert.equal(item.managedCapabilityRoute, false, `${item.actionKey} -> ${item.legacyTaskKey}`);
  }
});

test('manifest action/surface/pair 与 production binding 集合 mutant 全部 fail closed', () => {
  const current = harness();

  const missingAction = structuredClone(current.manifest);
  missingAction.actions.pop();
  assert.throws(
    () => validateActionCoverage(missingAction, current),
    (error) => error.code === 'ACTION_COVERAGE_ACTION_SET_MISMATCH'
  );

  const duplicateSurface = structuredClone(current.manifest);
  duplicateSurface.surfaces.handlers[0].actionKey = duplicateSurface.surfaces.handlers[1].actionKey;
  assert.throws(
    () => validateActionCoverage(duplicateSurface, current),
    (error) => error.code === 'ACTION_COVERAGE_SURFACE_SET_MISMATCH'
  );

  const substitutedRoute = structuredClone(current.manifest);
  substitutedRoute.handlerRoutes[0].legacyTaskKey = 'duplicate-inbound-match:run';
  assert.throws(
    () => validateActionCoverage(substitutedRoute, current),
    (error) => error.code === 'ACTION_COVERAGE_MANIFEST_PAIR_SET_MISMATCH'
  );

  const managedRouteClaim = structuredClone(current.manifest);
  // v3.2.26 平盘后端清空：样例由平盘 import-result route 改为 toolbox:publish。
  const publishRoute = managedRouteClaim.handlerRoutes.find((item) => (
    item.actionKey === 'toolbox:publish' && item.legacyTaskKey === 'toolbox:split:export'
  ));
  publishRoute.managedCapabilityRoute = true;
  assert.throws(
    () => validateActionCoverage(managedRouteClaim, current),
    (error) => error.code === 'ACTION_COVERAGE_HANDLER_ROUTE_INVALID'
  );

  const substitutedBinding = structuredClone(current.bindings);
  substitutedBinding['statement:generate-current'] = ['file:export-balance'];
  substitutedBinding['statement:generate-all'].push('file:export-detail');
  assert.throws(
    () => validateActionCoverage(current.manifest, { ...current, bindings: substitutedBinding }),
    (error) => error.code === 'ACTION_COVERAGE_BINDING_PAIR_SET_MISMATCH'
  );
});

test('重复 policy、durable 缺 inspector、artifact 缺 Publisher、service 缺资源、blocked enabled 均 fail closed', () => {
  const current = harness();

  const duplicatePolicies = structuredClone(current.policies);
  duplicatePolicies.push(structuredClone(duplicatePolicies[0]));
  assert.throws(
    () => validateActionCoverage(current.manifest, { ...current, policies: duplicatePolicies }),
    (error) => error.code === 'ACTION_COVERAGE_POLICY_DUPLICATE'
  );

  const missingInspector = structuredClone(current.policies);
  const durable = missingInspector.find((policy) => policy.commit.kind === 'worker-durable');
  durable.commit.inspectorKey = null;
  assert.throws(
    () => validateActionCoverage(current.manifest, { ...current, policies: missingInspector }),
    (error) => error.code === 'ACTION_COVERAGE_DURABLE_INSPECTOR_MISSING'
  );

  const missingPublisher = structuredClone(current.policies);
  const artifact = missingPublisher.find((policy) => policy.artifacts.kind !== 'none');
  artifact.artifacts.publisherKey = null;
  assert.throws(
    () => validateActionCoverage(current.manifest, { ...current, policies: missingPublisher }),
    (error) => error.code === 'ACTION_COVERAGE_ARTIFACT_PUBLISHER_MISSING'
  );

  const missingServiceResource = structuredClone(current.policies);
  const servicePolicy = missingServiceResource[0];
  servicePolicy.mode = 'service';
  servicePolicy.resources.profile = null;
  assert.throws(
    () => validateActionCoverage(current.manifest, {
      ...current,
      policies: missingServiceResource
    }),
    (error) => error.code === 'ACTION_COVERAGE_SERVICE_RESOURCE_MISSING'
  );

  const blockedEnabled = structuredClone(current.policies);
  blockedEnabled[0].disposition = 'blocked';
  blockedEnabled[0].production.enabled = true;
  const matchingManifest = structuredClone(current.manifest);
  actionByKey(matchingManifest, blockedEnabled[0].actionKey).runtimeRouteEnabled = true;
  assert.throws(
    () => validateActionCoverage(matchingManifest, { ...current, policies: blockedEnabled }),
    (error) => error.code === 'ACTION_COVERAGE_BLOCKED_ENABLED'
  );
});

test('已发布 E13-G 清单和策略快照由独立 gate 对当前模块导出复验', () => {
  const repositoryRoot = path.resolve(__dirname, '../../../..');
  const historicalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-g-history-'));
  try {
    const clone = spawnSync(
      'git',
      ['clone', '--quiet', '--no-checkout', repositoryRoot, historicalRoot],
      { encoding: 'utf8' }
    );
    assert.equal(clone.status, 0, clone.stderr || clone.stdout);
    const checkout = spawnSync(
      'git',
      ['checkout', '--quiet', '--detach', HISTORICAL_E13_G_REF],
      { cwd: historicalRoot, encoding: 'utf8' }
    );
    assert.equal(checkout.status, 0, checkout.stderr || checkout.stdout);
    const result = spawnSync(
      process.execPath,
      [path.join(historicalRoot, 'scripts/check-background-execution-manifest.js')],
      {
        cwd: historicalRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_PATH: path.join(repositoryRoot, 'node_modules')
        }
      }
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /E13-G manifest gate PASS: 324\/324 surfaces, 61 legacy pairs, 0 production enabled/);
  } finally {
    fs.rmSync(historicalRoot, { recursive: true, force: true });
  }
});

test('外部 feature flag 不能绕过 policy disabled，策略快照 drift 与未知 action 均被拒绝', () => {
  const current = harness();
  const flags = { 'duplicate:import': true };
  const snapshot = createEffectiveProductionStrategySnapshot({
    ...current,
    featureFlags: flags,
    eligibilityThresholds: { 'duplicate:import': 'rows>=300000' }
  });
  const action = actionByKey(snapshot, 'duplicate:import');
  assert.equal(action.featureFlag, true);
  assert.equal(action.effectiveMode, 'legacy');
  assert.equal(action.effectiveWorkerCount, 0);
  assert.equal(action.eligibilityThreshold, 'rows>=300000');
  assert.equal(action.downgradeReason, 'production gate not yet passed', '仍沿用 policy 自身的降级原因');

  const drifted = structuredClone(snapshot);
  actionByKey(drifted, 'duplicate:import').effectiveWorkerCount = 8;
  assert.throws(
    () => validateEffectiveProductionStrategySnapshot(drifted, {
      ...current,
      featureFlags: flags,
      eligibilityThresholds: { 'duplicate:import': 'rows>=300000' }
    }),
    (error) => error.code === 'PRODUCTION_STRATEGY_SNAPSHOT_MISMATCH'
  );
  assert.throws(
    () => createEffectiveProductionStrategySnapshot({
      ...current,
      featureFlags: { 'unknown:action': true }
    }),
    (error) => error.code === 'PRODUCTION_STRATEGY_FEATURE_FLAGS_INVALID'
  );
});

test('manifest 输入拒绝 accessor 且不执行 getter', () => {
  const bindings = structuredClone(bindingSnapshot());
  let reads = 0;
  // v3.2.26 平盘后端清空：样例 key 由 position:import 改为仍在的 pre-fund:run。
  assert.ok(Object.hasOwn(bindings, 'pre-fund:run'));
  Object.defineProperty(bindings, 'pre-fund:run', {
    enumerable: true,
    get() {
      reads += 1;
      return [];
    }
  });
  assert.throws(
    () => createActionManifest({ bindings, policies: BACKGROUND_EXECUTION_POLICIES }),
    (error) => error.code === 'ACTION_MANIFEST_BINDINGS_INVALID'
  );
  assert.equal(reads, 0);
});
