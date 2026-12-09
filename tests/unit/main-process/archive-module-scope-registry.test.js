'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  ARCHIVE_SCOPE_ALIASES,
  ARCHIVE_UTILITY_SCOPES,
  PRIMARY_ARCHIVE_SCOPES,
  getArchiveScope,
  listVisibleArchiveScopes,
  resolveArchiveScope
} = require('../../../src/main-process/archive-center/module-scope-registry');

// v3.2.20：Pending / BU 回填 / 业务OP / 收单四个 primary scope 随模块下线移除（13 → 9）；历史批次仍留在存档库。
// v3.2.26 平盘后端清空：POSITION primary scope 移出存档范围（9 → 8）；历史批次只参与到期清理。
test('PR3-Toolbox 保持 8 个 primary 并新增唯一 utility scope', () => {
  assert.equal(PRIMARY_ARCHIVE_SCOPES.length, 8);
  assert.equal(new Set(PRIMARY_ARCHIVE_SCOPES.map((scope) => scope.id)).size, 8);
  assert.equal(new Set(PRIMARY_ARCHIVE_SCOPES.map((scope) => scope.code)).size, 8);
  for (const retired of ['pending-reconciliation', 'bank-bu-recon', 'biz-op-recon', 'acquiring-bill-currency']) {
    assert.equal(getArchiveScope(retired), null, retired);
  }
  assert.ok(PRIMARY_ARCHIVE_SCOPES.every((scope) => scope.kind === 'primary'));
  assert.deepEqual(getArchiveScope('vcc-financial-op'), {
    id: 'vcc-financial-op',
    code: 'VCCFINOP',
    name: 'VCC财务OP校验',
    kind: 'primary'
  });
  assert.equal(getArchiveScope('VCCOP').id, 'vcc-op-calc');
  assert.deepEqual(ARCHIVE_UTILITY_SCOPES, [{
    id: 'toolbox',
    code: 'TOOLBOX',
    name: '工具箱',
    kind: 'utility'
  }]);
  assert.deepEqual(getArchiveScope('toolbox'), ARCHIVE_UTILITY_SCOPES[0]);
});

test('内部 alias 解析到 primary，但不增加可见筛选 scope', () => {
  // v3.2.26 平盘后端清空：别名 POSITIONLINK 随 POSITION 范围移除（3 → 2），可见范围 10 → 9。
  assert.deepEqual(Object.keys(ARCHIVE_SCOPE_ALIASES).sort(), [
    'LINKED',
    'PREFUNDTEMP'
  ]);
  assert.equal(listVisibleArchiveScopes().length, 9);
  assert.equal(listVisibleArchiveScopes().filter((scope) => scope.kind === 'utility').length, 1);
  assert.equal(resolveArchiveScope('LINKED').id, 'bank-statement-process');
  assert.equal(resolveArchiveScope('LINKED').storageCode, 'LINKED');
  assert.equal(resolveArchiveScope('PREFUNDTEMP').id, 'pre-fund-reconciliation');
  assert.ok(!listVisibleArchiveScopes().some((scope) => scope.code === 'LINKED'));
});

test('v3.2.26 平盘后端清空：模块 id、code 与别名均不再解析为存档范围', () => {
  for (const value of ['position-reconciliation-process', 'POSITION', 'position', 'POSITIONLINK', 'positionlink']) {
    assert.equal(getArchiveScope(value), null, value);
    assert.equal(resolveArchiveScope(value), null, value);
  }
  assert.ok(!listVisibleArchiveScopes().some((scope) => (
    scope.id === 'position-reconciliation-process' || /^POSITION/.test(scope.code)
  )));
});

test('registry 导出不可被调用方改写', () => {
  const first = PRIMARY_ARCHIVE_SCOPES[0];
  assert.equal(Object.isFrozen(PRIMARY_ARCHIVE_SCOPES), true);
  assert.equal(Object.isFrozen(ARCHIVE_UTILITY_SCOPES), true);
  assert.equal(Object.isFrozen(first), true);
  assert.throws(() => {
    first.name = 'changed';
  }, TypeError);
  assert.equal(getArchiveScope(first.id).name, '网银账单生成');
});
