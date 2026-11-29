'use strict';

// release/v3.2.24（Codex 审查第 1 轮 P1 ⚠️ 资金口径）：「导入文件」批量导入中，ADM/BOC/JPM-US 银行单同时落入金表。
//   入金表因文件内容被拒（落库列含 Excel 文本转义等，整批不落库）时，库里仍是上次的入金记录，本文件的银行行若照常并入对账，
//   R5 会按旧参考号回填退款。取 main.js 中真实的 catch (depositErr) 分支执行，并核对它在合并进对账会话之前、外层按 invalid 报出。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const { FileValidationError } = require('../../../src/backend/file-service');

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

const depositCatch = findNode((node) => node.type === 'CatchClause' && node.param && node.param.name === 'depositErr');

function runDepositCatch(depositErr) {
  const body = MAIN_SOURCE.slice(depositCatch.body.start + 1, depositCatch.body.end - 1);
  return Function('FileValidationError', 'depositErr', `let linkedSideEffect = null;\n${body}\nreturn linkedSideEffect;`)(
    FileValidationError, depositErr
  );
}

test('入金表内容被拒：本文件不并入对账，按原错误码报出；其余落库失败照常对账（v3.0.7）', () => {
  assert.ok(depositCatch, '应能在 src/main.js 找到 catch (depositErr)');
  const rejection = new FileValidationError('FILE_READ', '源文件第 3 行「ChannelOrderNo」列含 Excel 文本转义（_xHHHH_）', {
    detailLines: ['第 3 行'],
    context: { filePath: 'x.xlsx' }
  });
  assert.throws(() => runDepositCatch(rejection), (error) => (
    error instanceof FileValidationError
    && error.code === 'FILE_READ'
    && error.message.includes('本文件未并入对账')
    && error.message.includes('ChannelOrderNo')
    && error.detailLines[0] === '第 3 行'
  ));
  // 数据库忙等非内容原因：沿用 v3.0.7「落库失败不跳过对账」，失败原因挂在 alsoLinked 上
  assert.deepEqual(runDepositCatch(new Error('database is locked')), { error: 'database is locked' });
});

test('源码顺序：入金表落库在合并进对账会话之前，内容被拒由外层 catch 按 invalid 报出，会话不变', () => {
  const depositAt = depositCatch.start;
  const mergeAt = MAIN_SOURCE.indexOf('const merged = mergeBankStatementRows(', depositAt);
  assert.ok(mergeAt > depositAt, 'mergeBankStatementRows 应在入金表落库之后');
  const outerCatch = MAIN_SOURCE.indexOf("} else if (error && error.name === 'FileValidationError') {", mergeAt);
  assert.ok(outerCatch > mergeAt, '外层应有 FileValidationError 分支');
  assert.match(MAIN_SOURCE.slice(outerCatch, outerCatch + 300), /status: 'invalid',\s*code: error\.code/);
});
