'use strict';

// release/v3.2.24（Codex 审查第 1 轮 P1 ⚠️ 资金口径）：模板包导入第一轮写入模板与映射时，余额账单模板一律先按明细账单写入；
//   余额类型只在第三轮与渠道归属、渠道账户映射同一事务内启用（database.restoreTemplateBundleStatementChannels）。
//   即使仍归属同一个渠道，包里也可能更正了该渠道的账户映射，提前启用时中途失败或退出会按旧账户映射补入余额。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const ROOT = path.join(__dirname, '..', '..', '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });

function findAll(root, predicate) {
  const found = [];
  (function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (predicate(node)) found.push(node);
    Object.values(node).forEach((value) => (Array.isArray(value) ? value.forEach(visit) : visit(value)));
  })(root);
  return found;
}

test('模板包导入第一轮：upsertTemplate 的模板类型固定为明细账单；第三轮与渠道账户映射同事务写入类型', () => {
  const [handler] = findAll(MAIN_AST, (node) => node.type === 'CallExpression'
    && node.callee.type === 'Identifier' && node.callee.name === 'trackedIpcHandle'
    && node.arguments[0] && node.arguments[0].value === 'template:import-bundle');
  assert.ok(handler, '应能找到 template:import-bundle');
  const upserts = findAll(handler, (node) => node.type === 'CallExpression'
    && node.callee.type === 'MemberExpression' && node.callee.property.name === 'upsertTemplate');
  assert.ok(upserts.length > 0);
  for (const call of upserts) {
    const typeProp = call.arguments[0].properties.find((prop) => prop.key && prop.key.name === 'templateType');
    assert.ok(typeProp, 'upsertTemplate 应显式给出模板类型');
    assert.equal(MAIN_SOURCE.slice(typeProp.value.start, typeProp.value.end), 'TEMPLATE_TYPES.detail');
  }

  const dbSource = fs.readFileSync(path.join(ROOT, 'src', 'backend', 'database.js'), 'utf8');
  const start = dbSource.indexOf('restoreTemplateBundleStatementChannels({');
  const body = dbSource.slice(start, dbSource.indexOf("db.exec('COMMIT');", start));
  assert.ok(body.indexOf("db.exec('BEGIN');") >= 0
    && body.indexOf('writeChannelAccountMappingRows') > body.indexOf("db.exec('BEGIN');")
    && body.indexOf('setTemplateType') > body.indexOf('writeChannelAccountMappingRows'),
  '渠道账户映射与模板类型应在同一事务内写入');
});
