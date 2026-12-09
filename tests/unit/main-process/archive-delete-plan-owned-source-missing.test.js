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

// 真实路径用原生 realpath，与被测代码的 fs.promises.realpath 一致：Windows 上 fs.realpathSync 保留 8.3 短名（如 RUNNER~1），登记的身份会对不上。
function identityOf(directory) {
  const stat = fs.statSync(directory, { bigint: true });
  return { rootDir: directory, realPath: fs.realpathSync.native(directory), dev: String(stat.dev), ino: String(stat.ino) };
}

// 目录链接：Windows 普通账户没有创建符号链接的权限，改用联接点（不需要权限；被测逻辑对两者同样按链接处理）。
function linkDirectory(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function directoryIdentity(directory) {
  const stat = fs.statSync(directory, { bigint: true });
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function createFixture(t, { resolveOwnedDeleteSources } = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'archive-owned-source-missing-')));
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
    // 与真实删除计划一致：登记目标各级上级目录的身份。
    expectedIdentity: {
      exists: true, dev: '1', ino: '1', sizeBytes: 4, mtimeMs: 1,
      parents: [{ relativePath: 'job-1', ...directoryIdentity(path.join(stagingRoot, 'job-1')) }]
    }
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

// “不存在”必须是计划登记的那个位置不存在：暂存根或其上下级被换成链接时，原文件可能还在原目录里。
test('暂存根、其上级或中间目录被换成指向别处的符号链接时不按已缺失处理，原文件保留', async (t) => {
  const layouts = {
    // 原暂存根改名，原位置换成指向空目录的链接
    '暂存根被替换'(fixture, emptyDir) {
      const renamed = `${fixture.stagingRoot}-renamed`;
      fs.renameSync(fixture.stagingRoot, renamed);
      linkDirectory(emptyDir, fixture.stagingRoot);
      return path.join(renamed, 'job-1', '平盘银行流水.xlsx');
    },
    // 上级目录改名，原位置换成指向空目录的链接：沿原路径看暂存根“不存在”
    '上级目录被替换'(fixture, emptyDir) {
      const parent = path.dirname(fixture.stagingRoot);
      const renamed = `${parent}-renamed`;
      fs.renameSync(parent, renamed);
      linkDirectory(emptyDir, parent);
      return path.join(renamed, 'import-staging', 'job-1', '平盘银行流水.xlsx');
    },
    // 暂存根身份不变，根以下的任务目录换成链接
    '任务目录被替换'(fixture, emptyDir) {
      const jobDir = path.join(fixture.stagingRoot, 'job-1');
      const renamed = path.join(fixture.stagingRoot, 'job-1-renamed');
      fs.renameSync(jobDir, renamed);
      linkDirectory(emptyDir, jobDir);
      return path.join(renamed, '平盘银行流水.xlsx');
    }
  };
  for (const [label, rearrange] of Object.entries(layouts)) {
    const fixture = createFixture(t);
    fs.writeFileSync(fixture.targetPath, 'data');
    const emptyDir = path.join(path.dirname(fixture.service.rootDir), 'empty-elsewhere');
    fs.mkdirSync(emptyDir);
    const movedFile = rearrange(fixture, emptyDir);

    const result = await executeDeletePlan(fixture.service, fixture.job);
    assert.equal(result.ok, false, label);
    assert.deepEqual(result.failures.map((failure) => failure.code), ['ARCHIVE_DELETE_SOURCE_OWNER_UNKNOWN'], label);
    assert.equal(fixture.item.state, 'failed', label);
    assert.equal(fixture.completedCount(), 0, label);
    assert.equal(fs.readFileSync(movedFile, 'utf8'), 'data', `${label}：原文件保留`);
  }
});

test('暂存根以下的任务目录被移走、原位置另建同名空目录时不按已缺失处理，原文件保留', async (t) => {
  const fixture = createFixture(t);
  fs.writeFileSync(fixture.targetPath, 'data');
  const jobDir = path.join(fixture.stagingRoot, 'job-1');
  const moved = path.join(path.dirname(fixture.service.rootDir), 'job-1-moved');
  fs.renameSync(jobDir, moved); // 原目录仍在别处，新目录不会复用它的 inode
  fs.mkdirSync(jobDir);

  const result = await executeDeletePlan(fixture.service, fixture.job);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures.map((failure) => failure.code), ['ARCHIVE_DELETE_SOURCE_OWNER_UNKNOWN']);
  assert.equal(fixture.item.state, 'failed');
  assert.equal(fixture.completedCount(), 0, '不得写出删除完成凭证');
  assert.equal(fs.readFileSync(path.join(moved, '平盘银行流水.xlsx'), 'utf8'), 'data');

  // 暂存根整体被启动清理删除后，同一任务可以收口。
  fs.rmSync(fixture.stagingRoot, { recursive: true, force: true });
  const retried = await executeDeletePlan(fixture.service, fixture.job);
  assert.equal(retried.ok, true);
  assert.equal(fixture.item.state, 'already-missing');
});

test('计划没有登记中间目录身份时，目录仍在就不按已缺失处理', async (t) => {
  for (const parents of [[], undefined, [{ relativePath: 'job-1' }], [{ relativePath: 'other', dev: '1', ino: '1' }]]) {
    const fixture = createFixture(t);
    fixture.item.expectedIdentity = { ...fixture.item.expectedIdentity, parents };
    const result = await executeDeletePlan(fixture.service, fixture.job);
    assert.equal(result.ok, false, JSON.stringify(parents));
    assert.equal(fixture.item.state, 'failed', JSON.stringify(parents));
    assert.equal(fixture.completedCount(), 0, JSON.stringify(parents));
  }
});

test('暂存根被同名的另一个目录或文件占位时不按已缺失处理；占位清掉后可以收口', async (t) => {
  for (const [label, occupy] of [
    ['重建的同名目录', (root) => fs.mkdirSync(root)],
    ['同名文件', (root) => fs.writeFileSync(root, 'not a directory')]
  ]) {
    const fixture = createFixture(t);
    fs.rmSync(fixture.stagingRoot, { recursive: true, force: true });
    // 先占住原 inode 编号再建占位，避免文件系统复用编号让身份碰巧相同。
    fs.mkdirSync(`${fixture.stagingRoot}-inode-holder`);
    occupy(fixture.stagingRoot);
    const result = await executeDeletePlan(fixture.service, fixture.job);
    assert.equal(result.ok, false, label);
    assert.equal(fixture.item.state, 'failed', label);
    assert.equal(fixture.completedCount(), 0, label);

    fs.rmSync(fixture.stagingRoot, { recursive: true, force: true });
    const retried = await executeDeletePlan(fixture.service, fixture.job);
    assert.equal(retried.ok, true, label);
    assert.equal(fixture.item.state, 'already-missing', label);
  }
});

test('经由符号链接访问的数据目录：链接仍指向计划登记的真实位置时，暂存根删除后照常收口', async (t) => {
  const fixture = createFixture(t);
  const base = path.dirname(fixture.service.rootDir);
  const alias = path.join(base, 'alias');
  linkDirectory(path.join(base, 'run-data'), alias);
  const aliasedRoot = path.join(alias, 'position-reconciliation', 'import-staging');
  fixture.item.managedRootIdentity = { ...fixture.item.managedRootIdentity, rootDir: aliasedRoot };
  fs.rmSync(fixture.stagingRoot, { recursive: true, force: true });

  const result = await executeDeletePlan(fixture.service, fixture.job);
  assert.equal(result.ok, true);
  assert.equal(fixture.item.state, 'already-missing');

  // 链接改指别处后，同一份计划不再能确认。
  const other = createFixture(t);
  const otherBase = path.dirname(other.service.rootDir);
  const otherAlias = path.join(otherBase, 'alias');
  fs.mkdirSync(path.join(otherBase, 'elsewhere', 'position-reconciliation'), { recursive: true });
  linkDirectory(path.join(otherBase, 'elsewhere'), otherAlias);
  other.item.managedRootIdentity = {
    ...other.item.managedRootIdentity, rootDir: path.join(otherAlias, 'position-reconciliation', 'import-staging')
  };
  const rejected = await executeDeletePlan(other.service, other.job);
  assert.equal(rejected.ok, false);
  assert.equal(other.item.state, 'failed');
});

test('受管源路径非法、根目录不是绝对路径或计划缺少根的真实路径时不按已缺失处理', async (t) => {
  for (const mutate of [
    (item) => { item.managedRelativePath = '../outside.xlsx'; },
    (item) => { item.managedRootIdentity = { ...item.managedRootIdentity, rootDir: 'relative/root' }; },
    (item) => { item.managedRootIdentity = { ...item.managedRootIdentity, realPath: '' }; },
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
