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

// release/v3.2.24（Codex 审查第 2 轮 P1 ⚠️ 资金口径）：注释里的旧编码声明不算；读取库不区分大小写还原的实体（&Gt; 网页里是「≫」）
//   与不带分号的字符引用同样无法确认原值
test('网页表格 .xls：注释里的 UTF-8 声明不算；&Gt; 等读取库误还原的实体与不带分号的字符引用记为无法确认', (t) => {
  const dir = tempDir(t);
  const page = (head, rows) => Buffer.concat([
    Buffer.from(`<html><head>${head}</head><body><table><tr><td>Account</td><td>Balance</td></tr>`, 'utf8'),
    ...rows.map((account) => Buffer.concat([Buffer.from('<tr><td>', 'utf8'), account, Buffer.from('</td><td>12</td></tr>', 'utf8')])),
    Buffer.from('</table></body></html>', 'utf8')
  ]);
  const read = (name, bytes) => {
    const file = path.join(dir, `${name}.xls`);
    fs.writeFileSync(file, bytes);
    const result = readRowsWithMetadata(file, ['Account', 'Balance'], BALANCE_READ_OPTIONS);
    return result.rows.slice(1).map((row, index) => {
      const marks = result.cellMarks && result.cellMarks.get(index + 2);
      const mark = marks ? marks.get(0) : undefined;
      return [row[0], mark ? mark.unknownValue : null];
    });
  };
  const REFERENCE = '网页表格中的字符引用（&#…; 等）无法确认原值';
  const UNDECLARED = '网页表格没有声明 UTF-8 编码，含中文等非英文字符的单元格编码无法确认';

  // GBK 网页注释里留着旧的 UTF-8 声明：「茅」（C3 A9）读成「é」，按未声明 UTF-8 处理
  assert.deepEqual(read('commented-meta', page('<!-- <meta charset="utf-8"> --><meta charset="gbk">', [Buffer.from([0x41, 0x43, 0xC3, 0xA9])])),
    [['ACé', UNDECLARED]]);
  // 读取库把 &Gt; 读成「>」（网页里是「≫」）：同一文件里含「>」的格都无法确认，不含的照常读
  assert.deepEqual(read('case-folded', page('<meta charset="utf-8">', [Buffer.from('A&Gt;B'), Buffer.from('C&gt;D'), Buffer.from('EF')])),
    [['A>B', REFERENCE], ['C>D', REFERENCE], ['EF', null]]);
  // 只有规范写法的 &gt;、&AMP;：读取结果与网页一致
  assert.deepEqual(read('exact', page('<meta charset="utf-8">', [Buffer.from('C&gt;D'), Buffer.from('E&AMP;F')])),
    [['C>D', null], ['E&F', null]]);
  // 不带分号的写法（网页里 &copy 显示为「©」）读取库不还原
  assert.deepEqual(read('no-semicolon', page('<meta charset="utf-8">', [Buffer.from('A&copy1')])), [['A&copy1', REFERENCE]]);
});

// release/v3.2.24（Codex 审查第 2 轮 P1 ⚠️ 资金口径）：表头行（含分段重复的表头）按读错的文本匹配到模板时（「REF_x4E2D_」读成
//   「REF-」，可能是另一个渠道的模板），buildMappedRows 标出这些行号，余额校验据此整份拒绝
test('余额账单表头行有逐格标记：列出表头行号（含分段重复表头）；正常表头为空', (t) => {
  const { buildMappedRows } = require('../../../../src/backend/file-service');
  const dir = tempDir(t);
  const write = (name, aoa) => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(aoa), 'S');
    const file = path.join(dir, name);
    XLSX.writeFile(workbook, file);
    return file;
  };
  const headers = ['REF-', '币种', '日期', '余额'];
  const map = (file) => buildMappedRows({
    inputFilePath: file,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Balance'],
    mappingByField: { MerchantId: 'REF-', Currency: '币种', BillDate: '日期', Balance: '余额' },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders: headers,
    balanceStatement: true
  });
  const data = ['A1', 'USD', '2026-11-26', 99];
  assert.deepEqual(map(write('escaped.xlsx', [['REF_x4E2D_', '币种', '日期', '余额'], data])).headerUnverifiedRowNumbers, [1]);
  assert.deepEqual(map(write('segmented.xlsx', [headers, data, ['REF_x4E2D_', '币种', '日期', '余额'], data])).headerUnverifiedRowNumbers, [3]);
  assert.deepEqual(map(write('plain.xlsx', [headers, data])).headerUnverifiedRowNumbers, []);
});
