'use strict';

// release/v3.2.24（Codex 审查第 3 轮 P1 ⚠️ 资金口径）：余额附加值列表读取失败（目录权限、文件被占用等）时，balance-adjustment:list
//   曾按空列表返回成功，页面随即可以【完成】，按空列表保存会清掉该渠道原有的附加值。取 main.js 中真实的处理函数执行。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const { FileValidationError, normalizeCell } = require('../../../src/backend/file-service');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });

function findNode(predicate) {
  let found = null;
  (function visit(node) {
    if (!node || typeof node !== 'object' || found) return;
    if (predicate(node)) { found = node; return; }
    Object.values(node).forEach((value) => (Array.isArray(value) ? value.forEach(visit) : visit(value)));
  })(MAIN_AST);
  return found;
}

const listCall = findNode((node) => node.type === 'CallExpression'
  && node.callee.type === 'MemberExpression' && node.callee.object.name === 'ipcMain' && node.callee.property.name === 'handle'
  && node.arguments[0] && node.arguments[0].value === 'balance-adjustment:list');

function listHandler(readBalanceAdjustmentsStrict) {
  const handler = listCall.arguments[1];
  return Function(
    'FileValidationError', 'normalizeCell', 'splitTemplateName', 'ensureStorageRoot', 'readBalanceAdjustmentsStrict',
    `return (${MAIN_SOURCE.slice(handler.start, handler.end)});`
  )(FileValidationError, normalizeCell, (name) => ({ bankName: String(name).split('-')[0] }), () => '/root', readBalanceAdjustmentsStrict);
}

test('附加值列表读取失败一律报错，不按空列表返回成功；读得到时只给本渠道的记录', () => {
  assert.ok(listCall, '应能在 src/main.js 找到 balance-adjustment:list');
  const denied = listHandler(() => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); })(null, '工商-上海');
  assert.equal(denied.status, 'error');
  assert.equal(denied.errorCode, 'BALANCE_ADJUSTMENT_READ_FAILED');
  assert.match(denied.message, /permission denied/);
  const unsafe = listHandler(() => { throw new FileValidationError('BALANCE_ADJUSTMENT_FILE_UNSAFE', '附加值文件有读不出来的记录'); })(null, '工商-上海');
  assert.deepEqual([unsafe.status, unsafe.errorCode], ['error', 'BALANCE_ADJUSTMENT_FILE_UNSAFE']);
  const ok = listHandler(() => [{ templateName: '工商-上海', adjustmentValue: 10 }, { templateName: '工商-北京', adjustmentValue: 5 }])(null, '工商-上海');
  assert.deepEqual(ok, { status: 'success', adjustments: [{ templateName: '工商-上海', adjustmentValue: 10 }] });
});
