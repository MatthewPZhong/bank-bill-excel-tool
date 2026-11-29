'use strict';

// v3.2.24 余额校验读取余额账单（readRowsWithMetadata 的 includeCellMarks + includeTextSourceMarks）：逐格标记的回归
//   （release/v3.2.24 Codex 审查；spec：changes/v3.2.24/feat/balance-check/spec.md §3.4）。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { readRowsWithMetadata } = require('../../../../src/backend/file-service/readers');

const BALANCE_READ_OPTIONS = { includeCellMarks: true, includeTextSourceMarks: true, keepCellMarkedRows: true, onlyTargetSheet: true };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-cell-marks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function marksOf(result) {
  return [...(result.cellMarks || new Map())].map(([rowNumber, marks]) => [rowNumber, [...marks].map(([column, mark]) => [column, mark])]);
}

test('xlsx：同表有按 Excel 口径解码不了的文本（_X0041_）时，其他读错的格照常标为无法确认', (t) => {
  const file = path.join(tempDir(t), 'balance.xlsx');
  const workbook = XLSX.utils.book_new();
  // 读取库把 REF_x4E2D_ 读成 REF-（实际是 REF中）；大写 X 的 _X0041_ 按 Excel 口径解码不了
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['账号', '余额'], ['REF_x4E2D_', 1], ['A_X0041_', 2]]), 'S');
  XLSX.writeFile(workbook, file);

  const result = readRowsWithMetadata(file, ['账号', '余额'], BALANCE_READ_OPTIONS);
  assert.deepEqual(result.rows.slice(1).map((row) => row[0]), ['REF-', 'AA']);
  // 修复前扫描在 _X0041_ 处中止，两格都没有标记，REF- 会被当作有效账号补入
  assert.deepEqual(marksOf(result), [
    [2, [[0, { unknownValue: '单元格文本与文件原文不一致（读取时解码有误）' }]]],
    [3, [[0, { unknownValue: '单元格文本与文件原文不一致（读取时解码有误）' }]]]
  ]);
});

test('网页表格 .xls：字符引用、未声明 UTF-8 编码时的非英文字符记为无法确认；声明 UTF-8 的照常读取', (t) => {
  const dir = tempDir(t);
  const page = (meta, account) => Buffer.concat([
    Buffer.from(`<html><head>${meta}</head><body><table><tr><td>Account</td><td>Balance</td></tr><tr><td>`, 'utf8'),
    account,
    Buffer.from('</td><td>12</td></tr></table></body></html>', 'utf8')
  ]);
  const read = (name, bytes) => {
    const file = path.join(dir, `${name}.xls`);
    fs.writeFileSync(file, bytes);
    const result = readRowsWithMetadata(file, ['Account', 'Balance'], BALANCE_READ_OPTIONS);
    const accountMark = result.cellMarks && result.cellMarks.get(2) ? result.cellMarks.get(2).get(0) : undefined;
    return { account: result.rows[1][0], accountMark };
  };

  // 声明 GBK 的「茅」（C3 A9）读取库按 UTF-8 读成「é」
  const gbk = read('gbk', page('<meta charset="gbk">', Buffer.from([0xC3, 0xA9])));
  assert.equal(gbk.account, 'é');
  assert.deepEqual(gbk.accountMark, { unknownValue: '网页表格没有声明 UTF-8 编码，含中文等非英文字符的单元格编码无法确认' });
  // 十六进制字符引用读取库不还原，读成字面写法
  const reference = read('reference', page('<meta charset="utf-8">', Buffer.from('A&#x4e2d;B')));
  assert.equal(reference.account, 'A&#x4e2d;B');
  assert.deepEqual(reference.accountMark, { unknownValue: '网页表格中的字符引用（&#…; 等）无法确认原值' });
  // 没有声明编码：Excel 按系统编码（中文 Windows 为 GBK）打开，同样无法确认
  const undeclared = read('undeclared', page('', Buffer.from('中行', 'utf8')));
  assert.equal(undeclared.accountMark && undeclared.accountMark.unknownValue, '网页表格没有声明 UTF-8 编码，含中文等非英文字符的单元格编码无法确认');
  const utf8 = read('utf8', page('<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">', Buffer.from('中行', 'utf8')));
  assert.equal(utf8.account, '中行');
  assert.equal(utf8.accountMark, undefined);
});
