'use strict';

// v3.2.26 平盘对账后端清空（spec D6，🔴 资金红线）：受管源清理适配（平盘导入暂存）随后端移除。
// 旧版留下的删除计划里仍可能有受管源删除项——目标确认已不存在时按“原文件已缺失”收口，
// 文件仍在则保持失败，不在没有归属核验的情况下删除任何文件。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { executeDeletePlan } = require('../../../src/main-process/archive-center/batch-delete-plan');

function identityOf(directory) {
  const stat = fs.statSync(directory, { bigint: true });
  return { rootDir: directory, realPath: fs.realpathSync(directory), dev: String(stat.dev), ino: String(stat.ino) };
}

function createFixture(t, { resolveOwnedDeleteSources } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'archive-owned-source-missing-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const archiveRoot = path.join(base, 'archive');
  const stagingRoot = path.join(base, 'run-data', 'position-reconciliation', 'import-staging');
  fs.mkdirSync(archiveRoot, { recursive: true });
  fs.mkdirSync(path.join(stagingRoot, 'job-1'), { recursive: true });
  const progress = [];
  const failures = [];
  let completed = 0;
  const service = {
    archiveInstanceId: 'instance-fixture',
    fs,
    rootDir: archiveRoot,
    resolveOwnedDeleteSources,
    async _assertManagedRoot() {},
    _resolveManagedRelative(relativePath) { return path.join(this.rootDir, ...relativePath.split('/')); },
    async _removeEmptyLayoutDirectories() { return []; },
    repository: {
      updateCleanupJobProgress: (_id, update) => progress.push(JSON.parse(JSON.stringify(update))),
      recordCleanupJobFailure: (_id, failure) => failures.push(failure),
      completeCleanupJob: () => { completed += 1; return true; },
      findReferencedBlob: () => null
    }
  };
  const item = {
    itemId: 'owned-source-1',
    kind: 'owned-temp',
    state: 'pending',
    sourceArtifactId: 41,
    managedRootIdentity: identityOf(stagingRoot),
    managedRelativePath: 'job-1/平盘银行流水.xlsx',
    expectedIdentity: { exists: true, dev: '1', ino: '1', sizeBytes: 4, mtimeMs: 1, parents: [] }
  };
  const job = {
    id: 9,
    state: 'pending',
    plan: {
      version: 2,
      sourcePolicy: 'managed-only',
      archiveInstanceId: 'instance-fixture',
      rootIdentity: identityOf(archiveRoot),
      items: [item]
    }
  };
  return {
    service, job, item, stagingRoot,
    targetPath: path.join(stagingRoot, 'job-1', '平盘银行流水.xlsx'),
    progress, failures, completedCount: () => completed
  };
}

test('受管源适配不可用：目标已不存在时按“原文件已缺失”收口并完成删除任务', async (t) => {
  const fixture = createFixture(t);
  const result = await executeDeletePlan(fixture.service, fixture.job);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'cleaned');
  assert.deepEqual(result.failures, []);
  assert.equal(result.deletedMaterializedFiles, 0, '已缺失不计为本次删除');
  assert.equal(fixture.item.state, 'already-missing');
  assert.equal(fixture.completedCount(), 1);
  assert.deepEqual(fixture.failures, []);
});

test('受管源适配不可用：整个暂存目录已被启动清理删除（父目录不存在）同样按已缺失收口', async (t) => {
  const fixture = createFixture(t);
  fs.rmSync(fixture.stagingRoot, { recursive: true, force: true });
  const result = await executeDeletePlan(fixture.service, fixture.job);
  assert.equal(result.ok, true);
  assert.equal(fixture.item.state, 'already-missing');
  assert.equal(fixture.completedCount(), 1);
});

test('受管源适配不可用：文件仍在时保持失败，不删除、不完成删除任务', async (t) => {
  const fixture = createFixture(t);
  fs.writeFileSync(fixture.targetPath, 'data');
  const result = await executeDeletePlan(fixture.service, fixture.job);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'cleanup-pending');
  assert.deepEqual(result.failures.map((failure) => failure.code), ['ARCHIVE_DELETE_SOURCE_OWNER_UNKNOWN']);
  assert.equal(fixture.item.state, 'failed');
  assert.equal(fs.readFileSync(fixture.targetPath, 'utf8'), 'data', '没有归属核验时不得删除文件');
  assert.equal(fixture.completedCount(), 0);
  assert.equal(fixture.failures.length, 1);

  // 文件被启动清理删掉之后重试同一任务，可以收口。
  fs.rmSync(fixture.targetPath);
  const retried = await executeDeletePlan(fixture.service, fixture.job);
  assert.equal(retried.ok, true);
  assert.equal(fixture.item.state, 'already-missing');
  assert.equal(fixture.completedCount(), 1);
});

test('受管源路径非法或根目录不是绝对路径时不按已缺失处理', async (t) => {
  for (const mutate of [
    (item) => { item.managedRelativePath = '../outside.xlsx'; },
    (item) => { item.managedRootIdentity = { ...item.managedRootIdentity, rootDir: 'relative/root' }; },
    (item) => { item.managedRootIdentity = null; }
  ]) {
    const fixture = createFixture(t);
    mutate(fixture.item);
    const result = await executeDeletePlan(fixture.service, fixture.job);
    assert.equal(result.ok, false);
    assert.equal(fixture.item.state, 'failed');
    assert.equal(fixture.completedCount(), 0);
  }
});

test('受管源适配可用时仍先走归属核验，不受已缺失分支影响', async (t) => {
  const guarded = [];
  const fixture = createFixture(t, {
    resolveOwnedDeleteSources: {
      assertDeletionTargetReady: async (item) => {
        guarded.push(item.itemId);
        const error = new Error('归属核验未通过');
        error.code = 'ARCHIVE_DELETE_SOURCE_OWNER_MISMATCH';
        throw error;
      }
    }
  });
  const result = await executeDeletePlan(fixture.service, fixture.job);
  assert.deepEqual(guarded, ['owned-source-1']);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures.map((failure) => failure.code), ['ARCHIVE_DELETE_SOURCE_OWNER_MISMATCH']);
  assert.equal(fixture.item.state, 'failed');
});
