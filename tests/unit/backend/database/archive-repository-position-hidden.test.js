'use strict';

// v3.2.26 平盘对账后端清空（spec D3 / D6）：平盘历史批次在存档中心隐藏（列表、搜索、按号打开、统计），
// 但不属于“已下线模块”——启动扫尾、待存档附件一致性检查、清理闸门与到期清理都照常处理它。
const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const { createArchiveRepository } = require('../../../../src/backend/database/archive-repository');

const POSITION = {
  moduleId: 'position-reconciliation-process', moduleCode: 'POSITION', moduleName: '平盘对账数据处理'
};
const POSITION_LINK = { ...POSITION, moduleCode: 'POSITIONLINK' };
const RETIRED = { moduleId: 'pending-reconciliation', moduleCode: 'PENDING', moduleName: '月度Pending数据核对' };
const RETAINED = { moduleId: 'bank-statement', moduleCode: 'BANK', moduleName: '网银账单' };

function createFixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  const repository = createArchiveRepository(db, { now: () => new Date('2026-07-20T12:00:00.000Z') });
  repository.ensureSchema();
  let sequence = 0;
  return {
    repository,
    createBatch: (scope, overrides = {}) => repository.createBatch({
      ...scope, operationKey: `operation-${sequence += 1}`, localDate: '2026-07-20', retentionUntil: '2026-10-18', ...overrides
    }).batch,
    reserve: (scope, suffix, overrides = {}) => repository.reserveTaskBatch({
      ...scope,
      operationKey: `reserve-${suffix}`,
      taskKey: `${scope.moduleId}:run`,
      taskRunId: `task-${suffix}`,
      parentRunId: `parent-${suffix}`,
      ...overrides
    }).batch,
    addArtifact: (batchId) => repository.addArtifact(batchId, {
      artifactKey: `artifact-${sequence += 1}`, direction: 'input', role: 'source-file',
      sourceOperation: 'import', originalName: 'source.xlsx', sourcePath: '/private/source.xlsx'
    })
  };
}

test('平盘批次（POSITION / POSITIONLINK）不进入可见查询与统计，记录本身保留', (t) => {
  const { repository, createBatch, addArtifact } = createFixture(t);
  const retained = createBatch(RETAINED);
  const position = createBatch(POSITION);
  const positionLink = createBatch(POSITION_LINK);
  for (const batch of [retained, position, positionLink]) addArtifact(batch.id);

  assert.deepEqual(repository.listVisibleBatches().map((batch) => batch.id), [retained.id]);
  for (const keyword of ['POSITION', 'POSITIONLINK', position.batchNumber, positionLink.batchNumber]) {
    assert.deepEqual(repository.listVisibleBatches({ batchNumberContains: keyword }), [], keyword);
  }
  for (const hidden of [position, positionLink]) {
    assert.equal(repository.getVisibleBatch(hidden.id), null);
    assert.equal(repository.getVisibleBatchByNumber(hidden.batchNumber), null);
    assert.equal(repository.getBatch(hidden.id).moduleId, POSITION.moduleId, '内部按 id 读取仍可用（到期清理、扫尾依赖）');
  }
  assert.equal(repository.getLatestVisibleBatch().id, retained.id);
  assert.equal(repository.getVisibleStats().batchCount, 1);
  assert.deepEqual(
    repository.listBatches().map((batch) => batch.id).sort(),
    [retained.id, position.id, positionLink.id].sort()
  );
});

test('平盘进行中批次走通用启动扫尾标为中断；已下线模块的现场仍原样保留', (t) => {
  const { repository, reserve } = createFixture(t);
  const positionReserved = reserve(POSITION, 'position-reserved');
  const positionRunning = reserve(POSITION, 'position-running');
  const positionDone = reserve(POSITION, 'position-done');
  const retired = reserve(RETIRED, 'retired-running');
  repository.transitionTaskStatus(positionRunning.id, 'running', { expectedStatuses: ['reserved'] });
  repository.transitionTaskStatus(positionDone.id, 'succeeded', { expectedStatuses: ['reserved'] });
  repository.transitionTaskStatus(retired.id, 'running', { expectedStatuses: ['reserved'] });

  assert.equal(repository.getEntryMaintenanceGateState().activeBatchCount, 2, '平盘进行中批次计入清理闸门，已下线的不计');

  const swept = repository.markInterruptedTasks();
  assert.deepEqual([...swept.batchIds].sort(), [positionReserved.id, positionRunning.id].sort());
  for (const id of swept.batchIds) {
    const batch = repository.getBatch(id);
    assert.equal(batch.taskStatus, 'failed');
    assert.equal(batch.failureCode, 'ARCHIVE_TASK_INTERRUPTED');
    assert.ok(batch.finishedAt);
  }
  assert.equal(repository.getBatch(positionDone.id).taskStatus, 'succeeded', '已结束批次不被改写');
  assert.equal(repository.getBatch(retired.id).taskStatus, 'running', '已下线模块的进行中批次留给旧版');
  assert.deepEqual(repository.markInterruptedTasks(), { taskCount: 0, batchIds: [], taskRunIds: [] }, '重复扫尾幂等');
  assert.equal(repository.getEntryMaintenanceGateState().activeBatchCount, 0);
});

test('平盘批次的待存档附件照常做启动一致性收口，并计入清理闸门', (t) => {
  const { repository, createBatch, addArtifact } = createFixture(t);
  const position = createBatch(POSITION);
  const retired = createBatch(RETIRED);
  const positionArtifact = addArtifact(position.id);
  const retiredArtifact = addArtifact(retired.id);

  assert.equal(repository.getEntryMaintenanceGateState().pendingArtifactCount, 1, '只计平盘的待存档附件');
  assert.equal(repository.markInterruptedArtifacts().artifactCount, 1);
  assert.equal(repository.getArtifact(positionArtifact.id).status, 'failed');
  assert.equal(repository.getArtifact(retiredArtifact.id).status, 'pending');
  assert.equal(repository.getEntryMaintenanceGateState().pendingArtifactCount, 0);
});

test('平盘批次到期后按保留模块的通用口径进入到期清理候选', (t) => {
  const { repository, createBatch, reserve } = createFixture(t);
  const expired = createBatch(POSITION, { retentionUntil: '2026-07-21' });
  const expiredLink = createBatch(POSITION_LINK, { retentionUntil: '2026-07-21' });
  const notYet = createBatch(POSITION, { retentionUntil: '2026-12-31' });
  const retained = createBatch(RETAINED, { retentionUntil: '2026-07-21' });

  assert.deepEqual(repository.listExpiredBatches('2026-07-21'), [], '到期日当天不清理');
  const candidates = repository.listExpiredBatches('2026-07-22').map((batch) => batch.id).sort();
  assert.deepEqual(candidates, [expired.id, expiredLink.id, retained.id].sort());
  assert.equal(candidates.includes(notYet.id), false);

  // 与已下线模块的区别：已下线模块进行中的到期批次被查询排除（现场留给旧版）；平盘按保留模块的通用口径进入候选，
  //   是否真的删除由删除准入把关（Task Run 进行中的平盘批次仍要求收口凭证，见 archive-center-controller.test.js）。
  const positionRunning = reserve(POSITION, 'position-expiring', { retentionUntil: '2026-07-21' });
  const retiredRunning = reserve(RETIRED, 'retired-expiring', { retentionUntil: '2026-07-21' });
  const withRunning = repository.listExpiredBatches('2026-07-22').map((batch) => batch.id);
  assert.equal(withRunning.includes(positionRunning.id), true);
  assert.equal(withRunning.includes(retiredRunning.id), false);
});
