'use strict';

// v3.2.25 Billflow 自动化：银行对照表仓储——建表幂等、整表替换与校验、渠道 / 模板删除后失效。
const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const { ensureAutomationInstitutionBindingSupport } = require('../../../../src/backend/database/migrations');
const repo = require('../../../../src/backend/database/automation-binding-repository');

function setup() {
  const db = new DatabaseSync(':memory:');
  // 只建本仓储读取的两张表的最小结构（渠道、模板的名称与归属）
  db.exec(`
    CREATE TABLE statement_channels (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE templates (id INTEGER PRIMARY KEY, name TEXT NOT NULL, channel_id INTEGER);
    INSERT INTO statement_channels (id, name) VALUES (1, '花旗-AU'), (2, 'SCB-GB');
    INSERT INTO templates (id, name, channel_id) VALUES (10, '花旗-AU-子模板-1', 1), (20, '汇丰-伦敦', NULL);
  `);
  ensureAutomationInstitutionBindingSupport(db);
  ensureAutomationInstitutionBindingSupport(db);
  return db;
}

function rows(db) {
  return repo.listBindings(db).map((row) => [row.institutionCode, row.ownerKind, row.ownerId, row.ownerName, row.valid]);
}

function rejects(run, code, pattern, rowNumber) {
  assert.throws(run, (error) => {
    assert.equal(error.code, code);
    assert.match(error.message, pattern);
    if (rowNumber !== undefined) assert.equal(error.rowNumber, rowNumber);
    return true;
  });
}

test('建表幂等；空表可读', () => {
  const db = setup();
  assert.deepEqual(repo.listBindings(db), []);
});

test('整表替换：按提交顺序保存，一个银行代码可对多行，银行代码去首尾空格', () => {
  const db = setup();
  assert.equal(repo.replaceBindings(db, [
    { institutionCode: ' CITI ', ownerKind: 'channel', ownerId: 1 },
    { institutionCode: 'CITI', ownerKind: 'template', ownerId: 20 },
    { institutionCode: 'BOC', ownerKind: 'channel', ownerId: 2 }
  ], '2026-11-25T00:00:00.000Z'), 3);
  assert.deepEqual(rows(db), [
    ['CITI', 'channel', 1, '花旗-AU', true],
    ['CITI', 'template', 20, '汇丰-伦敦', true],
    ['BOC', 'channel', 2, 'SCB-GB', true]
  ]);
  // 再次保存：整表替换，原有行的创建时间保留
  assert.equal(repo.replaceBindings(db, [{ institutionCode: 'citi', ownerKind: 'channel', ownerId: 1 }], '2026-11-26T00:00:00.000Z'), 1);
  const [only] = repo.listBindings(db);
  assert.equal(only.institutionCode, 'citi');
  assert.equal(only.createdAt, '2026-11-25T00:00:00.000Z');
  assert.equal(only.updatedAt, '2026-11-26T00:00:00.000Z');
  assert.equal(repo.replaceBindings(db, []), 0);
  assert.deepEqual(repo.listBindings(db), []);
});

test('校验不通过时整表不变，并指出行号', () => {
  const db = setup();
  repo.replaceBindings(db, [{ institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1 }]);
  const before = rows(db);
  const valid = { institutionCode: 'BOC', ownerKind: 'channel', ownerId: 2 };
  rejects(() => repo.replaceBindings(db, null), 'AUTOMATION_BINDING_PAYLOAD_INVALID', /内容无效/);
  rejects(() => repo.replaceBindings(db, [valid, { institutionCode: '  ', ownerKind: 'channel', ownerId: 1 }]),
    'AUTOMATION_BINDING_CODE_REQUIRED', /第 2 行：请填写银行代码/, 2);
  rejects(() => repo.replaceBindings(db, [{ institutionCode: 'X'.repeat(65), ownerKind: 'channel', ownerId: 1 }]),
    'AUTOMATION_BINDING_CODE_TOO_LONG', /不能超过 64 个字符/, 1);
  rejects(() => repo.replaceBindings(db, [{ institutionCode: 'CITI', ownerKind: 'bank', ownerId: 1 }]),
    'AUTOMATION_BINDING_OWNER_REQUIRED', /第 1 行：请选择渠道/, 1);
  rejects(() => repo.replaceBindings(db, [{ institutionCode: 'CITI', ownerKind: 'channel', ownerId: 0 }]),
    'AUTOMATION_BINDING_OWNER_REQUIRED', /请选择渠道/);
  rejects(() => repo.replaceBindings(db, [valid, { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 99 }]),
    'AUTOMATION_BINDING_OWNER_NOT_FOUND', /第 2 行：所选渠道已不存在/, 2);
  // 属于渠道的子模板不能单独对应银行（由渠道代表）
  rejects(() => repo.replaceBindings(db, [{ institutionCode: 'CITI', ownerKind: 'template', ownerId: 10 }]),
    'AUTOMATION_BINDING_OWNER_NOT_FOUND', /所选渠道已不存在/);
  // 同一银行代码（不区分大小写）+ 同一渠道重复
  rejects(() => repo.replaceBindings(db, [
    { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1 },
    valid,
    { institutionCode: 'citi ', ownerKind: 'channel', ownerId: 1 }
  ]), 'AUTOMATION_BINDING_DUPLICATED', /第 3 行：与第 1 行重复/, 3);
  assert.deepEqual(rows(db), before);
});

test('同一渠道可以出现在多个银行代码下', () => {
  const db = setup();
  repo.replaceBindings(db, [
    { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1 },
    { institutionCode: 'CITIHK', ownerKind: 'channel', ownerId: 1 }
  ]);
  assert.equal(repo.listBindings(db).length, 2);
});

test('渠道 / 模板被删除，或普通模板被归入渠道后，对应行读出时标记为失效', () => {
  const db = setup();
  repo.replaceBindings(db, [
    { institutionCode: 'CITI', ownerKind: 'channel', ownerId: 1 },
    { institutionCode: 'HSBC', ownerKind: 'template', ownerId: 20 },
    { institutionCode: 'BOC', ownerKind: 'channel', ownerId: 2 }
  ]);
  db.exec('DELETE FROM statement_channels WHERE id = 1; UPDATE templates SET channel_id = 2 WHERE id = 20;');
  assert.deepEqual(rows(db), [
    ['CITI', 'channel', 1, '', false],
    ['HSBC', 'template', 20, '', false],
    ['BOC', 'channel', 2, 'SCB-GB', true]
  ]);
});

test('银行代码比对键：去首尾空格、不区分大小写', () => {
  assert.equal(repo.institutionCodeKey(' Citi '), 'CITI');
  assert.equal(repo.institutionCodeKey(null), '');
});
