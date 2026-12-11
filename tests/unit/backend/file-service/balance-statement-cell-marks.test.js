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
  // 第 3 轮起 REF_x4E2D_ 按含 Excel 不会写出的转义记为无法确认（同样不补入）
  assert.deepEqual(marksOf(result), [
    [2, [[0, { unknownValue: '单元格文本含 Excel 文本转义写法（_xHHHH_），原值无法确认' }]]],
    [3, [[0, { unknownValue: '单元格文本与文件原文不一致（读取时解码有误）' }]]]
  ]);
});

// release/v3.2.24（Codex 审查第 3 轮 P1 ⚠️ 资金口径）：写表程序把字面 AC_x0041_ 原样写入，Excel 与读取库都读作 ACA，与另一个
//   账号 ACA 合成一条；表头 A_x0063_ct 读作 Acct 命中模板。Excel 自己写出的转义（控制字符、_x005F_）照常读取
test('xlsx：文本含 Excel 不会写出的 _xHHHH_ 转义时记为无法确认；控制字符与 _x005F_ 转义照常读取', async (t) => {
  const ExcelJS = require('exceljs');
  const dir = tempDir(t);
  const write = async (name, rows) => {
    const file = path.join(dir, name);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    rows.forEach((row) => sheet.addRow(row));
    await workbook.xlsx.writeFile(file);
    return file;
  };
  const ESCAPE = '单元格文本含 Excel 文本转义写法（_xHHHH_），原值无法确认';
  const data = readRowsWithMetadata(await write('data.xlsx', [['Acct', 'Bal'], ['AC_x0041_', 1], ['ACA', 1], ['L1_x000D_', 2], ['X_x005F_x0041_', 3],
    ['A_x005F_B', 4]]), ['Acct', 'Bal'], BALANCE_READ_OPTIONS);
  assert.deepEqual(data.rows.slice(1).map((row) => row[0]), ['ACA', 'ACA', 'L1\r', 'X_x0041_', 'A_B']);
  // 第 4 轮：没有保护对象的 _x005F_（A_x005F_B 与 A_B 读成同一个值）同样无法确认
  assert.deepEqual(marksOf(data), [[2, [[0, { unknownValue: ESCAPE }]]], [6, [[0, { unknownValue: ESCAPE }]]]]);
  const header = readRowsWithMetadata(await write('header.xlsx', [['A_x0063_ct', 'Bal'], ['AC1', 1]]), ['Acct', 'Bal'], BALANCE_READ_OPTIONS);
  assert.deepEqual(header.rows[0], ['Acct', 'Bal']);
  assert.deepEqual(marksOf(header), [[1, [[0, { unknownValue: ESCAPE }]]]]);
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
  const undeclared = read('undeclared', page('', Buffer.from('账户', 'utf8')));
  assert.equal(undeclared.accountMark && undeclared.accountMark.unknownValue, '网页表格没有声明 UTF-8 编码，含中文等非英文字符的单元格编码无法确认');
  const utf8 = read('utf8', page('<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">', Buffer.from('账户', 'utf8')));
  assert.equal(utf8.account, '账户');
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

// release/v3.2.24（Codex 审查第 3 轮 P1 ⚠️ 资金口径）：账号是逻辑值 TRUE 时读出后成了小写文本 true，与文本账号「true」无法区分
test('余额账单账号是逻辑值：记为无法确认；文本「true」照常读取', async (t) => {
  const ExcelJS = require('exceljs');
  const { buildMappedRows } = require('../../../../src/backend/file-service');
  const file = path.join(tempDir(t), 'bool.xlsx');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('S');
  sheet.addRow(['账号', '币种', '日期', '余额']);
  sheet.addRow([true, 'USD', '2026-11-26', 12]);
  sheet.addRow(['true', 'USD', '2026-11-26', 12]);
  await workbook.xlsx.writeFile(file);
  const mapped = buildMappedRows({
    inputFilePath: file,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Balance'],
    mappingByField: { MerchantId: '账号', Currency: '币种', BillDate: '日期', Balance: '余额' },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders: ['账号', '币种', '日期', '余额'],
    balanceStatement: true
  });
  assert.deepEqual(mapped.rowMetas.map((meta) => (meta.unreadableFields || []).map((item) => [item.field, /逻辑值/.test(item.reason)])),
    [[['MerchantId', true]], []]);
});

// release/v3.2.24（Codex 审查第 3 轮 P2）：表头核对只看读取错误类标记与和列名不同的原文；守卫：带 BOM 的 csv 里数字列名 2026
//   与模板一致时照常读取（网页表格给数字列名的原文证据曾被当成无法确认，余额校验现已不收网页表格）
// release/v3.2.24（Codex 审查第 5 轮 P1 ⚠️ 资金口径）：两列都叫「余额」时按列名只读到最左边一列，列出同名列的物理列号供整份拒绝；
//   首段表头有一格是错误值或没有结果的公式时，读取从后一段表头开始，首段表头的行号列入无法确认的表头
test('余额账单表头：取值列同名时列出物理列号；首段表头读不出时列入无法确认的表头', async (t) => {
  const ExcelJS = require('exceljs');
  const { buildMappedRows } = require('../../../../src/backend/file-service');
  const dir = tempDir(t);
  const headers = ['账号', '币种', '日期', '余额'];
  const map = (file, expectedSourceHeaders = headers) => buildMappedRows({
    inputFilePath: file,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Balance'],
    mappingByField: { MerchantId: '账号', Currency: '币种', BillDate: '日期', Balance: '余额' },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders,
    balanceStatement: true
  });
  const duplicate = path.join(dir, 'duplicate.csv');
  fs.writeFileSync(duplicate, '\uFEFF账号,币种,日期,余额,余额\nAC1,USD,2026-11-26,110,90\n', 'utf8');
  assert.deepEqual(map(duplicate, [...headers, '余额']).duplicateHeaderColumns, [{ name: '余额', columns: [4, 5] }]);
  const plain = path.join(dir, 'plain.csv');
  fs.writeFileSync(plain, '\uFEFF账号,币种,日期,余额\nAC1,USD,2026-11-26,110\n', 'utf8');
  assert.deepEqual(map(plain).duplicateHeaderColumns, []);

  const segmented = async (name, firstCell) => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.addRow([firstCell, '币种', '日期', '余额']);
    sheet.addRow(['AC1', 'USD', '2026-11-26', 110]);
    sheet.addRow(headers);
    sheet.addRow(['AC2', 'USD', '2026-11-26', 90]);
    const file = path.join(dir, name);
    await workbook.xlsx.writeFile(file);
    return file;
  };
  assert.deepEqual(map(await segmented('ref-error.xlsx', { error: '#REF!' })).headerUnverifiedRowNumbers, [1]);
  assert.deepEqual(map(await segmented('no-cache.xlsx', { formula: 'Z99' })).headerUnverifiedRowNumbers, [1]);
  assert.deepEqual(map(await segmented('normal.xlsx', '账号')).headerUnverifiedRowNumbers, []);
});

// release/v3.2.24（Codex 审查第 6 轮 P1 ⚠️ 资金口径）：模板表头范围以外的同名取值列、另一段表头调换列序或换了起始列、首段表头在
//   另一起始列上读不出、csv 里另存出的 Excel 错误值；相邻的多行表头不算漏读
test('余额账单表头：范围外同名列、列序不同的分段表头、csv 错误值；相邻多行表头照常读取', (t) => {
  const { buildMappedRows } = require('../../../../src/backend/file-service');
  const dir = tempDir(t);
  const headers = ['账号', '币种', '日期', '余额'];
  const csv = (name, lines) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `\uFEFF${lines.join('\n')}\n`, 'utf8');
    return file;
  };
  const map = (file) => buildMappedRows({
    inputFilePath: file,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Balance'],
    mappingByField: { MerchantId: '账号', Currency: '币种', BillDate: '日期', Balance: '余额' },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders: headers,
    balanceStatement: true
  });
  // 银行在原余额列前插入同名的期初余额列：模板只取前 4 列，第 5 列同名
  assert.deepEqual(map(csv('wider.csv', ['账号,币种,日期,余额,余额', 'AC1,USD,2026-11-26,110,90'])).duplicateHeaderColumns,
    [{ name: '余额', columns: [4, 5] }]);
  // 第二段调换了日期、余额的列序
  const swapped = map(csv('swapped.csv', ['账号,币种,日期,余额', 'AC1,USD,2026-11-26,110', '账号,币种,余额,日期', 'AC1,USD,125,2026-11-27']));
  assert.deepEqual([swapped.headerLayoutRowNumbers, swapped.headerUnverifiedRowNumbers], [[3], []]);
  // 第二段从 B 列开始
  assert.deepEqual(map(csv('shifted.csv', ['账号,币种,日期,余额', 'AC1,USD,2026-11-26,110', ',账号,币种,日期,余额', ',AC2,USD,2026-11-26,90']))
    .headerLayoutRowNumbers, [3]);
  // 首段在 A 列、表头第一格是另存出的 #REF!；第二段从 B 列开始
  const broken = map(csv('broken.csv', ['#REF!,币种,日期,余额', 'AC1,USD,2026-11-26,110', ',账号,币种,日期,余额', ',AC2,USD,2026-11-26,90']));
  assert.deepEqual([broken.headerUnverifiedRowNumbers, broken.headerLayoutRowNumbers], [[1], []]);
  // 模板表头中间有空列：首段省略空列、第二段保留空列时读取从第二段开始，首段按列序不同的表头整份拒绝（B186）
  const blankColumnFile = csv('blank-column.csv', ['账号,币种,日期,余额', 'AC1,USD,2026-11-26,110', '账号,,币种,日期,余额', 'AC2,,USD,2026-11-26,90']);
  const blankColumn = buildMappedRows({
    inputFilePath: blankColumnFile,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Balance'],
    mappingByField: { MerchantId: '账号', Currency: '币种', BillDate: '日期', Balance: '余额' },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders: ['账号', '', '币种', '日期', '余额'],
    balanceStatement: true
  });
  assert.deepEqual(blankColumn.headerLayoutRowNumbers, [1]);
  // 相邻的多行表头：没有漏读的行，照常读取
  const twoRows = map(csv('two-rows.csv', ['账号,币种,日期,期初余额', '账号,币种,日期,余额', 'AC1,USD,2026-11-26,110']));
  assert.deepEqual([twoRows.headerUnverifiedRowNumbers, twoRows.headerLayoutRowNumbers, twoRows.duplicateHeaderColumns], [[], [], []]);
  assert.deepEqual(twoRows.rowMetas.map((meta) => meta.unreadableFields || []), [[]]);
  // 账号格是另存出的 #N/A：记为无法确认，不当成账号
  const errorAccount = map(csv('error-account.csv', ['账号,币种,日期,余额', '#N/A,USD,2026-11-26,110', 'AC2,USD,2026-11-26,90']));
  assert.deepEqual(errorAccount.rowMetas.map((meta) => (meta.unreadableFields || []).map((item) => [item.field, /错误值/.test(item.reason)])),
    [[['MerchantId', true]], []]);
});

// release/v3.2.24（Codex 审查第 7 轮 P1 ⚠️ 资金口径）：后一段把余额列改名（期初、期末余额）、后一段金额列标题是错误值时整份拒绝；
//   离岸人民币写法不按模糊匹配认成 CNY。第 7 轮 P2：首段表头右移且末尾是错误格、汇总行之后另一组列里的表头照常拦下；
//   表头上方列名与值交替的账户摘要不算前一段表头
test('余额账单表头：后段改列名或读不出、首段右移读不出、汇总行后移列的表头整份拒绝；账户摘要照常读取；币种不模糊匹配', async (t) => {
  const ExcelJS = require('exceljs');
  const { buildMappedRows } = require('../../../../src/backend/file-service');
  const dir = tempDir(t);
  const csv = (name, lines) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `﻿${lines.join('\n')}\n`, 'utf8');
    return file;
  };
  const map = (file, headers = ['账号', '币种', '日期', '余额'], extra = {}) => buildMappedRows({
    inputFilePath: file,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Balance'],
    mappingByField: { MerchantId: '账号', Currency: '币种', BillDate: '日期', Balance: headers.includes('余额') ? '余额' : '期末余额' },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders: headers,
    balanceStatement: true,
    ...extra
  });
  // 后一段把「余额」拆成期初、期末余额，其余列名都在原位
  const renamed = map(csv('renamed.csv', ['账号,币种,日期,余额', 'AC1,USD,2026-11-26,110', '账号,币种,日期,期初余额,期末余额', 'AC2,USD,2026-11-26,110,150']));
  assert.deepEqual([renamed.headerLayoutRowNumbers, renamed.headerUnverifiedRowNumbers], [[3], []]);
  // 后一段的两个金额列标题是错误值（实际列序与首段相反）
  const brokenLater = map(csv('broken-later.csv', ['账号,币种,日期,期末余额,可用余额', 'AC1,USD,2026-11-26,100,60',
    '账号,币种,日期,#REF!,#REF!', 'AC2,USD,2026-11-26,60,100']), ['账号', '币种', '日期', '期末余额', '可用余额']);
  assert.deepEqual([brokenLater.headerUnverifiedRowNumbers, brokenLater.headerLayoutRowNumbers], [[3], []]);
  // 汇总行之后，另一段余额表移到了 E:H
  const afterSummary = map(csv('after-summary.csv', ['账号,币种,日期,余额', 'AC1,USD,2026-11-26,110', '总收入笔数,1,,',
    ',,,,账号,币种,日期,余额', ',,,,AC2,USD,2026-11-26,90']));
  assert.deepEqual(afterSummary.headerLayoutRowNumbers, [4]);
  // 表头上方的账户摘要（列名与值交替）与账期说明：不是前一段表头
  const summaryAbove = map(csv('summary-above.csv', ['账号,AC1,币种,USD', '账期 2026-11-01 至 2026-11-30', '账号,户名,币种,日期,余额',
    'AC1,X,USD,2026-11-26,110']), ['账号', '户名', '币种', '日期', '余额']);
  assert.deepEqual([summaryAbove.headerLayoutRowNumbers, summaryAbove.headerUnverifiedRowNumbers], [[], []]);
  assert.deepEqual(summaryAbove.rowMetas.map((meta) => meta.unreadableFields || []), [[]]);

  // 首段表头在 B 列开始、末尾两格是 #REF!（读出的行被截短），后一段从 A 列开始
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('S');
  sheet.addRow([null, '账号', { error: '#REF!' }, { error: '#REF!' }]);
  sheet.addRow([null, 'AC1', '2026-11-26', 100]);
  sheet.addRow(['账号', '日期', '余额']);
  sheet.addRow(['AC2', '2026-11-26', 90]);
  const shiftedFile = path.join(dir, 'shifted-broken.xlsx');
  await workbook.xlsx.writeFile(shiftedFile);
  const shifted = buildMappedRows({
    inputFilePath: shiftedFile,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Balance'],
    mappingByField: { MerchantId: '账号', Currency: '__FIXED__:USD', BillDate: '日期', Balance: '余额' },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders: ['账号', '日期', '余额'],
    balanceStatement: true
  });
  assert.deepEqual(shifted.headerUnverifiedRowNumbers, [1]);

  // 「人民币（离岸）」不按模糊匹配认成 CNY；精确名称照常换成代码
  const currencyMappings = [
    { aliases: ['人民币'], englishCode: 'CNY' },
    { aliases: ['离岸人民币'], englishCode: 'CNH' }
  ];
  const offshore = map(csv('offshore.csv', ['账号,币种,日期,余额', 'AC1,人民币（离岸）,2026-11-26,110', 'AC2,离岸人民币,2026-11-26,90']),
    undefined, { currencyMappings });
  assert.deepEqual(offshore.issues.filter((issue) => issue.type === 'currency-unmapped').map((issue) => issue.rowNumber), [2]);
  assert.deepEqual(offshore.slice(1).map((row) => row[1]), ['人民币（离岸）', 'CNH']);
});

// release/v3.2.24（Codex 审查第 4 轮 P2）：表头格是有计算结果的公式、结果与列名一致时不判为无法确认，与数据格同一口径
test('余额账单表头：有计算结果且与列名一致的公式表头照常读取', async (t) => {
  const ExcelJS = require('exceljs');
  const { buildMappedRows } = require('../../../../src/backend/file-service');
  const file = path.join(tempDir(t), 'formula-header.xlsx');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('S');
  sheet.addRow(['账号', '币种', '日期', { formula: '"余额"', result: '余额' }]);
  sheet.addRow(['AC1', 'USD', '2026-11-26', 12]);
  await workbook.xlsx.writeFile(file);
  const mapped = buildMappedRows({
    inputFilePath: file,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Balance'],
    mappingByField: { MerchantId: '账号', Currency: '币种', BillDate: '日期', Balance: '余额' },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders: ['账号', '币种', '日期', '余额'],
    balanceStatement: true
  });
  assert.deepEqual(mapped.headerUnverifiedRowNumbers, []);
  assert.deepEqual(mapped.rowMetas.map((meta) => meta.unreadableFields || []), [[]]);
});

test('余额账单表头：csv 的数字列名与模板一致时照常读取，表头不判为无法确认', (t) => {
  const { buildMappedRows } = require('../../../../src/backend/file-service');
  const file = path.join(tempDir(t), 'numeric-header.csv');
  fs.writeFileSync(file, '﻿账号,币种,日期,2026\nAC1,USD,2026-11-26,12\n', 'utf8');
  const mapped = buildMappedRows({
    inputFilePath: file,
    orderedTargetFields: ['MerchantId', 'Currency', 'BillDate', 'Balance'],
    mappingByField: { MerchantId: '账号', Currency: '币种', BillDate: '日期', Balance: '2026' },
    accountMappingByBankId: {},
    currencyMappings: [],
    expectedSourceHeaders: ['账号', '币种', '日期', '2026'],
    balanceStatement: true
  });
  assert.deepEqual(mapped.headerUnverifiedRowNumbers, []);
  assert.deepEqual(mapped.rowMetas.map((meta) => meta.unreadableFields || []), [[]]);
});

// release/v3.2.24（Codex 审查第 3 轮，B173）：余额校验只收 xlsx 与带 UTF-8 BOM 的 .csv，按文件内容判断（第 4 轮：xlsm 不收）
test('余额账单格式：只收 OOXML 工作簿与带 UTF-8 BOM 的 csv', (t) => {
  const { classifyBalanceStatementSource } = require('../../../../src/backend/file-service/readers');
  const dir = tempDir(t);
  const aoa = [['账号', '余额'], ['AC1', 12]];
  const book = (bookType, name) => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(aoa), 'S');
    const file = path.join(dir, name);
    XLSX.writeFile(workbook, file, { bookType });
    return file;
  };
  const text = (name, content) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content, 'utf8');
    return file;
  };
  const classify = (file) => classifyBalanceStatementSource(file);
  assert.deepEqual(classify(book('xlsx', 'a.xlsx')), { supported: true, kind: 'xlsx' });
  // 内容是 xlsx、扩展名为 .xls：按内容判断
  assert.deepEqual(classify(book('xlsx', 'renamed.xls')), { supported: true, kind: 'xlsx' });
  assert.deepEqual(classify(text('bom.csv', '﻿账号,余额\nAC1,12\n')), { supported: true, kind: 'csv' });
  assert.deepEqual(classify(text('plain.csv', '账号,余额\nAC1,12\n')), { supported: false, reason: 'csv-no-bom' });
  // 第 4 轮 P2：表头前有报表标题、空行时，前 50 行内有逗号即按 csv；sep= 声明其他分隔符的不收（读取按逗号拆列）
  assert.deepEqual(classify(text('titled.csv', '\uFEFF余额报表\n\n账号,余额\nAC1,12\n')), { supported: true, kind: 'csv' });
  assert.deepEqual(classify(text('sep-comma.csv', '\uFEFFsep=,\n账号,余额\nAC1,12\n')), { supported: true, kind: 'csv' });
  assert.deepEqual(classify(text('sep-semicolon.csv', '\uFEFFsep=;\n账号;余额\nAC1;12\n')), { supported: false, reason: 'csv-delimiter' });
  assert.deepEqual(classify(text('no-comma.csv', '\uFEFF余额报表\n账号\nAC1\n')), { supported: false, reason: 'format' });
  assert.deepEqual(classify(text('sylk.csv', '\uFEFFID;PWXL\nC;Y1;X1;K"a,b"\n')), { supported: false, reason: 'format' });
  assert.deepEqual(classify(text('bom.txt', '﻿账号,余额\nAC1,12\n')), { supported: false, reason: 'format' });
  assert.deepEqual(classify(text('page.csv', '﻿<html><body><table><tr><td>账号</td></tr></table></body></html>')),
    { supported: false, reason: 'format' });
  assert.deepEqual(classify(text('page.xls', '<html><body><table><tr><td>账号</td></tr></table></body></html>')),
    { supported: false, reason: 'format' });
  assert.deepEqual(classify(book('biff8', 'old.xls')), { supported: false, reason: 'format' });
  assert.deepEqual(classify(book('ods', 'sheet.ods')), { supported: false, reason: 'format' });
  assert.deepEqual(classify(book('xlsb', 'binary.xlsb')), { supported: false, reason: 'format' });
  assert.deepEqual(classify(book('xlsm', 'macro.xlsm')), { supported: false, reason: 'format' });
});
