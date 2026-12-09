'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  RETIRED_MODULE_IDS,
  BACKEND_RESET_MODULE_IDS,
  ARCHIVE_HIDDEN_MODULE_IDS,
  isRetiredModuleId,
  isBackendResetModuleId,
  isArchiveHiddenModuleId,
  retiredModuleExclusionSql,
  archiveHiddenModuleExclusionSql
} = require('../../../src/backend/database/retired-modules');
const { createTerminalRouteRegistry } = require('../../../src/main-process/archive-center/terminal-route-registry');
const {
  LEGACY_POSITION_TERMINAL_ROUTE,
  createLegacyPositionTerminalRouteRegistration
} = require('../../../src/main-process/archive-center/legacy-position-terminal-route');

const POSITION_MODULE_ID = 'position-reconciliation-process';

test('模块清单：平盘属于“后端清空、存档隐藏”，不属于“已下线”', () => {
  assert.deepEqual([...RETIRED_MODULE_IDS], [
    'pending-reconciliation', 'bank-bu-recon', 'biz-op-recon', 'acquiring-bill-currency'
  ]);
  assert.deepEqual([...BACKEND_RESET_MODULE_IDS], [POSITION_MODULE_ID]);
  assert.deepEqual([...ARCHIVE_HIDDEN_MODULE_IDS], [...RETIRED_MODULE_IDS, POSITION_MODULE_ID]);
  for (const list of [RETIRED_MODULE_IDS, BACKEND_RESET_MODULE_IDS, ARCHIVE_HIDDEN_MODULE_IDS]) {
    assert.equal(Object.isFrozen(list), true);
  }

  // 已下线模块的存档现场原样保留给旧版；平盘不在其中，走通用扫尾与重放。
  assert.equal(isRetiredModuleId(POSITION_MODULE_ID), false);
  assert.equal(isBackendResetModuleId(POSITION_MODULE_ID), true);
  assert.equal(isArchiveHiddenModuleId(POSITION_MODULE_ID), true);
  for (const id of RETIRED_MODULE_IDS) {
    assert.equal(isRetiredModuleId(id), true);
    assert.equal(isBackendResetModuleId(id), false);
    assert.equal(isArchiveHiddenModuleId(id), true);
  }
  for (const value of ['bank-statement', 'POSITION', 'POSITIONLINK', '', null, undefined, 1]) {
    assert.equal(isBackendResetModuleId(value), false);
    assert.equal(isArchiveHiddenModuleId(value), false);
  }
});

test('模块清单：排除 SQL 片段只含固定常量，列名非法时拒绝', () => {
  assert.equal(
    retiredModuleExclusionSql('b.module_id'),
    "b.module_id NOT IN ('pending-reconciliation', 'bank-bu-recon', 'biz-op-recon', 'acquiring-bill-currency')"
  );
  assert.equal(
    archiveHiddenModuleExclusionSql('b.module_id'),
    "b.module_id NOT IN ('pending-reconciliation', 'bank-bu-recon', 'biz-op-recon', 'acquiring-bill-currency', "
      + "'position-reconciliation-process')"
  );
  assert.equal(archiveHiddenModuleExclusionSql('module_id').startsWith('module_id NOT IN ('), true);
  for (const column of ['', 'b.module_id; DROP TABLE x', 'B.MODULE_ID', "module_id'", 'a.b.c']) {
    assert.throws(() => archiveHiddenModuleExclusionSql(column), /列名非法/);
  }
});

function operationRecord(taskRunId = 'original-task') {
  return {
    payload: {
      owner: {
        version: 1,
        kind: 'operation',
        operationContext: {
          taskRunId, taskKey: 'position-reconciliation:import', moduleId: POSITION_MODULE_ID,
          parentRunId: null, operationKey: `position:${taskRunId}:import`
        }
      }
    }
  };
}

test('平盘遗留终态 route：与旧版同形规范化，业务收尾为空操作', async () => {
  const registration = createLegacyPositionTerminalRouteRegistration();
  assert.equal(LEGACY_POSITION_TERMINAL_ROUTE, 'position-reconciliation');
  assert.equal(registration.route, 'position-reconciliation');
  assert.equal(Object.isFrozen(registration), true);

  const registry = createTerminalRouteRegistry([registration]);
  // 已持久化的收口凭证按序列化比对：键顺序与取值须与 v3.2.25 的 normalizer 一致。
  const normalized = registry.normalize({
    operationToken: ' original-task ', route: ' position-reconciliation ', legacyExtra: 1
  });
  assert.equal(JSON.stringify(normalized), '{"route":"position-reconciliation","operationToken":"original-task"}');
  assert.equal(Object.isFrozen(normalized), true);
  assert.throws(() => registry.normalize({ route: 'position-reconciliation', operationToken: ' ' }), {
    name: 'TypeError', message: 'Position terminal route.operationToken 为空'
  });
  assert.throws(() => registry.normalize({ route: 'position-reconciliation' }), TypeError);

  // 重放（有或没有 owner 的记录）与 live 收尾都不抛错、不返回业务结果。
  assert.equal(await registry.finalize({
    route: normalized, record: operationRecord(), terminalOutcome: { taskStatus: 'succeeded' }
  }), undefined);
  assert.equal(await registry.finalize({
    route: normalized,
    record: { payload: { targetBatchId: 7, metadata: { positionOperationToken: 'another-task' } } },
    created: { batch: { id: 7 } },
    terminalOutcome: { taskStatus: 'failed' }
  }), undefined);
  assert.equal(await registry.finalize({ route: normalized, record: operationRecord() }), undefined);
});
