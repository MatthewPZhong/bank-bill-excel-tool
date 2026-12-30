'use strict';

// v3.2.37「模板表头字段不固定」：设置校验、表头匹配、列数核对、精确度、模板更新后的设置，以及真实 xlsx / csv 读取
//   （spec：changes/v3.2.37/feat/statement-variable-header-filename-only/spec.md §3）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');

const { rewriteDeclaredRange } = require('../../../helpers/xlsx-declared-range');
const { readRowsWithMetadata } = require('../../../../src/backend/file-service/readers');
const {
  alignVariableHeadersToTemplate, assertVariableHeaderLayout, buildExpectedSourceHeaders, matchesExpectedHeadersAt,
  normalizeVariableHeaderConfig, pickMostPreciseTemplates, reconcileVariableHeaderConfig, validateVariableHeaderConfig
} = require('../../../../src/backend/file-service/variable-headers');

const HEADERS = ['日期', '流水号', '币种', '收入', '支出'];
const config = (...headers) => ({ enabled: true, fields: headers.map((header, index) => ({ header, slot: index + 1 })) });
const template = (overrides = {}) => ({ headers: HEADERS, variableHeaderConfig: config('收入', '支出'), ...overrides });
const EXPECTED = buildExpectedSourceHeaders(template());

function writeFile(t, name, rows) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'variable-header-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, name);
  if (name.endsWith('.csv')) {
    fs.writeFileSync(filePath, rows.map((row) => row.join(',')).join('\n'));
  } else {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    XLSX.writeFile(workbook, filePath);
  }
  return filePath;
}
const text = (rows) => rows.map((row) => Array.from(row, (cell) => String(cell ?? '')));

test('设置规范化：接受对象与 JSON 字符串，按编号排序；没有勾选也没有变动字段时为 null', () => {
  const raw = { enabled: true, fields: [{ header: ' 支出 ', slot: 2 }, { header: '收入', slot: '1' }, { header: '', slot: 3 }, null] };
  const expected = { enabled: true, fields: [{ header: '收入', slot: 1 }, { header: '支出', slot: 2 }] };
  assert.deepEqual([normalizeVariableHeaderConfig(raw), normalizeVariableHeaderConfig(JSON.stringify(raw))], [expected, expected]);
  assert.deepEqual(normalizeVariableHeaderConfig({ enabled: false, fields: expected.fields }), { enabled: false, fields: expected.fields });
  ['', '{', null, [], {}, { enabled: false, fields: [] }].forEach((value) => assert.equal(normalizeVariableHeaderConfig(value), null));
});

test('设置校验：至少一个变动字段、两个固定字段；编号 1~9 不重复；空白列与重名列不能设为变动', () => {
  const invalid = (raw, headers, pattern) => assert.throws(() => validateVariableHeaderConfig(raw, headers), (error) => (
    error.code === 'VARIABLE_HEADER_CONFIG_INVALID' && pattern.test(error.message)
  ));
  assert.deepEqual(validateVariableHeaderConfig(config('收入', '支出'), HEADERS), config('收入', '支出'));
  invalid(config(), HEADERS, /至少把一个模板字段设为「变动」/);
  invalid(config('日期', '流水号', '币种', '收入'), HEADERS, /至少要保留 2 个「固定」字段/);
  invalid({ enabled: true, fields: [{ header: '收入', slot: 1 }, { header: '支出', slot: 1 }] }, HEADERS, /变动编号 1 .*重复/);
  invalid({ enabled: true, fields: [{ header: '收入', slot: 1 }, { header: '收入', slot: 2 }] }, HEADERS, /字段「收入」重复/);
  [0, 10, 1.5, 'x'].forEach((slot) => invalid({ enabled: true, fields: [{ header: '收入', slot }] }, HEADERS, /变动编号须为 1~9/));
  invalid(config('不存在'), HEADERS, /没有「不存在」/);
  invalid(config('备注'), ['日期', '流水号', '备注', '备注'], /有多列同名/);
  // 空白列、重名列都不算独立的固定字段
  invalid(config('收入'), ['日期', '日期', '', '收入'], /至少要保留 2 个「固定」字段/);
});

test('期望表头：没有勾选、没有设置、余额账单模板都原样返回模板表头', () => {
  [null, { enabled: false, fields: config('收入').fields }].forEach((variableHeaderConfig) => {
    assert.equal(buildExpectedSourceHeaders(template({ variableHeaderConfig })), HEADERS);
  });
  assert.equal(buildExpectedSourceHeaders(template({ templateType: 'balance' })), HEADERS);
  assert.deepEqual(EXPECTED.slice(0, 3), HEADERS.slice(0, 3));
  assert.notDeepEqual(EXPECTED.slice(3), HEADERS.slice(3));
});

test('表头匹配：固定列逐字相同，变动列只要求有文字，模板列以外不能再有内容', () => {
  const matches = (cells, start = 0) => matchesExpectedHeadersAt(cells, start, EXPECTED);
  assert.equal(matches(HEADERS), true);
  assert.equal(matches(['日期', '流水号', '币种', '12月收入', 'Dec Out']), true);
  assert.equal(matches(['', '日期', '流水号', '币种', 'A', 'B'], 1), true);
  assert.equal(matches(['日期', '流水号', '币 种', 'A', 'B']), false);
  assert.equal(matches(['日期', '流水号', '币种', '', 'B']), false);
  assert.equal(matches(['日期', '流水号', '币种', 'A', 'B', '备注']), false);
  assert.equal(matches(['序号', '日期', '流水号', '币种', 'A', 'B'], 1), false);
  // 没有变动列时不核对范围外的内容（原口径）
  assert.equal(matchesExpectedHeadersAt([...HEADERS, '备注'], 0, HEADERS), true);
});

test('列数或位置不符：指出是哪一行、差在哪里；数据行不受影响', () => {
  const messageOf = (cells) => {
    try {
      assertVariableHeaderLayout([{ rowNumber: 3, cells }], EXPECTED);
      return '';
    } catch (error) {
      assert.equal(error.code, 'VARIABLE_HEADER_LAYOUT_MISMATCH');
      return error.detailLines.join();
    }
  };
  assert.equal(messageOf(['日期', '流水号', '币种', '手续费', 'A', 'B']), '第 3 行有 6 列表头，模板是 5 列');
  assert.equal(messageOf(['日期', '流水号', '币种', 'A']), '第 3 行变动列「支出」的位置没有表头文字');
  assert.equal(messageOf(['日期', 'A', '流水号', '币种', 'B']), '第 3 行列的顺序或位置与模板不同');
  assert.equal(messageOf(['日期', '流水号', '币种', 'A', 'B']), '');
  assert.equal(messageOf(['2026-12-28', 'S1', 'USD', '5', '']), '');
  assert.equal(messageOf(['日期', '流水号']), '');
});

for (const extension of ['xlsx', 'csv']) {
  test(`读取 ${extension}：表头换了文字照常读出，变动列换回模板列名，数据原样`, (t) => {
    const data = [['2026-12-28', 'S1', 'USD', '100', ''], ['2026-12-28', 'S2', 'USD', '', '30']];
    const read = (headerRow) => readRowsWithMetadata(writeFile(t, `a.${extension}`, [['XX 银行'], headerRow, ...data]), EXPECTED, { includeFullRows: true });
    const original = read(HEADERS);
    const changed = read(['日期', '流水号', '币种', '收入(12月)', 'Out Dec']);
    assert.deepEqual(text(changed.rows), text(original.rows));
    assert.deepEqual(text(changed.rows), [HEADERS, ...data]);
    assert.deepEqual(changed.variableHeaderSegments, [
      { rowNumber: 2, columns: [{ header: '收入', actual: '收入(12月)' }, { header: '支出', actual: 'Out Dec' }] }
    ]);
    // 查重用的整行表头（逐数据行给出所属表头）保留原文
    assert.deepEqual(changed.fullHeaders.at(-1).slice(3, 5), ['收入(12月)', 'Out Dec']);
  });
}

test('读取：一份文件里各段表头的变动列文字不同时，各段都认作表头，不当成数据行', (t) => {
  const filePath = writeFile(t, 'a.xlsx', [
    ['日期', '流水号', '币种', 'A1', 'B1'], ['2026-12-28', 'S1', 'USD', 1, ''],
    ['日期', '流水号', '币种', 'A2', 'B2'], ['2026-12-28', 'S2', 'EUR', '', 2]
  ]);
  const result = readRowsWithMetadata(filePath, EXPECTED);
  assert.deepEqual(result.variableHeaderSegments.map((segment) => [segment.rowNumber, segment.columns.map((column) => column.actual)]), [[1, ['A1', 'B1']], [3, ['A2', 'B2']]]);
  // 与表头完全一致的文件逐项相同
  const same = readRowsWithMetadata(writeFile(t, 'b.xlsx', [
    HEADERS, ['2026-12-28', 'S1', 'USD', 1, ''], HEADERS, ['2026-12-28', 'S2', 'EUR', '', 2]
  ]), HEADERS);
  assert.deepEqual([text(result.rows), result.rowNumbers, result.headerRepeatRowNumbers], [text(same.rows), same.rowNumbers, same.headerRepeatRowNumbers]);
});

test('读取：多一列、少一列，或后面某一段的列数不同，整份拒绝并说明；固定列都对不上时仍报未匹配到表头', (t) => {
  const read = (rows, name = 'a.xlsx') => () => readRowsWithMetadata(writeFile(t, name, rows), EXPECTED);
  const mismatch = (pattern) => (error) => error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && pattern.test(error.message);
  const row = ['2026-12-28', 'S1', 'USD', 1, 2, 3];
  assert.throws(read([['日期', '流水号', '币种', '手续费', 'A', 'B'], row]), mismatch(/第 1 行有 6 列表头，模板是 5 列/));
  assert.throws(read([['日期', '流水号', '币种', 'A'], row], 'a.csv'), mismatch(/第 1 行.*「支出」的位置没有表头文字/));
  assert.throws(read([HEADERS, row.slice(0, 5), ['日期', '流水号', '币种', '手续费', 'A', 'B'], row]), mismatch(/第 3 行有 6 列表头/));
  assert.throws(read([['Date', 'Ref', 'Ccy', 'A', 'B'], row]), (error) => error.code === 'FILE_READ');
});

test('读取：工作表声明的范围比表头还窄、数据区外另有备注时，变动列照样匹配并读全；声明范围外多一列表头照样拒绝', (t) => {
  const changed = ['日期', '流水号', '币种', 'Dec In', 'Dec Out'];
  const rows = Array.from({ length: 12 }, (_unused, index) => ['2026-12-03', `r${index}`, 'USD', index % 2 ? '' : 2, index % 2 ? 1 : '']);
  const read = (name, content, declared) => text(readRowsWithMetadata(rewriteDeclaredRange(writeFile(t, name, content), () => declared), EXPECTED).rows)
    .filter((row) => /^r\d+$/.test(row[1]));
  const counts = (list) => [list.length, list.filter((row) => row[3]).length, list.filter((row) => row[4]).length];
  assert.deepEqual(counts(read('narrow.xlsx', [changed, ...rows], 'A1:C3')), [12, 6, 6]);
  assert.deepEqual(counts(read('note.xlsx', [changed, ...rows.map((row, index) => (index === 6 ? [...row, '', '', '备注'] : row))], 'A1:E3')), [12, 6, 6]);
  assert.throws(() => read('extra.xlsx', [[...changed, '余额'], ...rows], 'A1:E3'), (error) => (
    error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && /第 1 行有 6 列表头，模板是 5 列/.test(error.message)
  ));
});

// 模板中间有空列（合并单元格占位等）：普通模板兼容「账单没有这个空列」，有变动列时不兼容——后面的列前移，收入会读成支出
for (const extension of ['xlsx', 'csv']) {
  test(`读取 ${extension}：模板中间有空列时，账单缺了这一列、或这一列有了文字都拒绝，不去掉空列再匹配`, (t) => {
    const headers = ['日期', '账号', '币种', '', '收入', '支出'];
    const expected = buildExpectedSourceHeaders(template({ headers }));
    const read = (rows, against = expected) => readRowsWithMetadata(writeFile(t, `a.${extension}`, rows), against);
    const mismatch = (pattern) => (error) => error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && pattern.test(error.message);
    assert.deepEqual(text(read([['日期', '账号', '币种', '', 'In', 'Out'], ['2026-12-28', 'A1', 'USD', '', '100', '']]).rows)[1], ['2026-12-28', 'A1', 'USD', '', '100', '']);
    // 列数同为 5，收入落在第 5 列
    assert.throws(() => read([['日期', '账号', '币种', '手续费', '收入(12月)'], ['2026-12-28', 'A1', 'USD', '', '100']]), mismatch(/第 1 行变动列「支出」的位置没有表头文字/));
    assert.throws(() => read([['日期', '账号', '币种', 'In', 'Out'], ['2026-12-28', 'A1', 'USD', '100', '']]), mismatch(/第 1 行变动列「支出」的位置没有表头文字/));
    assert.throws(() => read([['日期', '账号', '币种', '手续费', 'In', 'Out'], ['2026-12-28', 'A1', 'USD', '1', '100', '']]), mismatch(/第 1 行有 6 列表头，模板是 5 列/));
    // 没有变动列的模板照旧兼容
    assert.deepEqual(text(read([['日期', '账号', '币种', '收入', '支出'], ['2026-12-28', 'A1', 'USD', '100', '']], headers).rows)[1], ['2026-12-28', 'A1', 'USD', '100', '']);
  });
}

test('读取：后面的表头换了起始列时整份拒绝，不把那一段当空行漏掉', (t) => {
  const row = (...values) => ['2026-12-28', 'S1', 'USD', ...values];
  const shifted = (cells) => ['', '', '', '', '', ...cells];
  const rows = [['日期', '流水号', '币种', 'A1', 'B1'], row(50, ''), shifted(['日期', '流水号', '币种', 'A2', 'B2']), shifted(row(80, ''))];
  assert.throws(() => readRowsWithMetadata(writeFile(t, 'a.xlsx', rows), EXPECTED), (error) => (
    error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && /第 3 行的表头与第 1 行的表头不从同一列开始/.test(error.message)
  ));
  // 都从 F 列开始时照常读取
  const same = readRowsWithMetadata(writeFile(t, 'b.xlsx', [shifted(rows[0]), shifted(rows[1]), rows[2], rows[3]]), EXPECTED);
  assert.deepEqual([same.headerBreaks, text(same.rows).slice(1).map((cells) => cells[3])], [[3], ['50', '80']]);
});

// errorCells：这些单元格是 Excel 错误值（#N/A）；declared：把工作表声明的范围改成它
function writeWithErrors(t, name, rows, errorCells, declared) {
  const directory = path.dirname(writeFile(t, name, [['x']]));
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  errorCells.forEach((address) => { sheet[address] = { t: 'e', v: 42, w: '#N/A' }; });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  const filePath = path.join(directory, name);
  XLSX.writeFile(workbook, filePath);
  return declared ? rewriteDeclaredRange(filePath, () => declared) : filePath;
}

test('读取：表头行里有 Excel 错误值时看不出有几列，整份拒绝并指出单元格；数据行的错误值不受影响', (t) => {
  const file = (...args) => writeWithErrors(t, ...args);
  const rows = [['日期', '流水号', '币种', '手续费', '收入(月)', 'x'], ['2026-12-28', 'S1', 'USD', '', 100, 0]];
  const rejected = (pattern) => (error) => error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && pattern.test(error.message);
  ['xlsx', 'xls'].forEach((extension) => {
    assert.throws(() => readRowsWithMetadata(file(`a.${extension}`, rows, ['F1']), EXPECTED), rejected(/第 1 行的 F1 是 Excel 错误值/));
  });
  assert.throws(() => readRowsWithMetadata(file('narrow.xlsx', rows, ['F1'], 'A1:E2'), EXPECTED), rejected(/第 1 行的 F1 是 Excel 错误值/));
  // 变动列本身是错误值：没有表头文字，同样拒绝
  assert.throws(() => readRowsWithMetadata(file('blank.xlsx', [HEADERS, rows[1].slice(0, 5)], ['E1']), EXPECTED), rejected(/第 1 行的 E1 是 Excel 错误值/));
  const data = readRowsWithMetadata(file('data.xlsx', [HEADERS, ['2026-12-28', 'S1', 'USD', 100, 'x']], ['E2']), EXPECTED);
  assert.deepEqual(text(data.rows)[1].slice(0, 4), ['2026-12-28', 'S1', 'USD', '100']);
  // 没有变动列的模板照旧不看
  assert.equal(readRowsWithMetadata(file('plain.xlsx', [[...HEADERS, 'x'], ['2026-12-28', 'S1', 'USD', 100, '', 0]], ['F1']), HEADERS).rows.length, 2);
});

test('读取：固定列的表头是 Excel 错误值时，那一段不会被当成表头以上的内容或数据行漏掉，整份拒绝并指出单元格', (t) => {
  const data = (id, credit, debit) => ['2026-12-28', id, 'USD', credit, debit];
  const segments = [HEADERS, data('A1', 100, ''), ['日期', '流水号', '币种', 'Dec In', 'Dec Out'], data('B1', '', 30)];
  const rejects = (name, rows, errorCells, declared) => assert.throws(
    () => readRowsWithMetadata(writeWithErrors(t, name, rows, errorCells, declared), EXPECTED),
    (error) => error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && error.message.includes(`第 ${/\d+/.exec(errorCells[0])[0]} 行的 ${errorCells.join('、')} 是 Excel 错误值`), `${name} ${errorCells}`
  );
  ['xlsx', 'xls'].forEach((extension) => {
    rejects(`first.${extension}`, segments, ['B1']);
    rejects(`second.${extension}`, segments, ['A3']);
  });
  rejects('narrow.xlsx', segments, ['B1'], 'A2:E4');
  // 表头不从 A 列开始；行首的列是错误值；行尾的变动列也是错误值（读出来比模板短）
  rejects('shifted.xlsx', segments.map((row) => ['', '', ...row]), ['D1']);
  rejects('leading.xlsx', segments.map((row) => ['', '', ...row]), ['C1']);
  rejects('tail.xlsx', segments, ['B1', 'D1', 'E1']);
  // 位置也对不上（多了一列）：两个固定列名在，缺的那个可能就是错误值
  rejects('extra.xlsx', [['日期', 'x', '手续费', '币种', '收入', '支出'], ...segments.slice(1)], ['B1']);
  // 数据行、账户说明行里的错误值照旧不影响：没有固定列名，或缺的列名比错误值多
  const kept = readRowsWithMetadata(writeWithErrors(t, 'data.xlsx', [['账号', '7001000002', '币种', 'USD', 'x'], HEADERS, ['x', 'S1', 'USD', 100, ''], ['2026-12-28', 'x', 'x', '', 5]], ['E1', 'A3', 'B4', 'C4']), EXPECTED);
  assert.deepEqual([kept.rowNumbers, text(kept.rows).slice(1).map((cells) => cells.slice(3))], [[2, 3, 4], [['100', ''], ['', '5']]]);
});

// 普通模板读到汇总行就停止；变动表头已逐段认出，后面还有表头时不能只读前几段（⚠️ 资金口径）
test('读取：汇总行下面还有一段表头时整份拒绝，写明汇总行与表头的行号；汇总行在最后的照常读取', (t) => {
  const changed = ['日期', '流水号', '币种', 'New In', 'New Out'];
  const first = [['7001000002'], ['日期', '流水号', '币种', 'Dec In', 'Dec Out'], ['2026-12-28', 'A1', 'USD', 100, '']];
  const second = [['7001000002'], changed, ['2026-12-28', 'B1', 'USD', '', 30]];
  for (const extension of ['xlsx', 'csv']) {
    const read = (rows, name) => readRowsWithMetadata(writeFile(t, `${name}.${extension}`, rows), EXPECTED);
    assert.throws(() => read([...first, ['总收入笔数', 1], ...second], 'middle'), (error) => (
      error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && /第 4 行是汇总行「总收入笔数」，其下第 6 行还有表头/.test(error.message) && error.message.includes('后面的交易会漏掉')
    ));
    assert.throws(() => read([...first, ['总收入笔数：1'], ...second, ['总支出笔数', 1], ...second], 'three'), /第 4 行是汇总行「总收入笔数：1」，其下第 6、10 行还有表头/);
    const { rows, variableHeaderSegments } = read([...first, ...second, ['总收入笔数', 1], ['总支出笔数', 1]], 'last');
    assert.deepEqual([variableHeaderSegments.map(({ rowNumber }) => rowNumber), text(rows).slice(1).map((cells) => cells[1])], [[2, 5], ['A1', '', 'B1']]);
  }
});

// 少了固定列的一段在前面时整段漏读，在后面时按上一段的列位置取数，支出会读成收入（⚠️ 资金口径）
for (const extension of ['xlsx', 'csv']) {
  test(`读取 ${extension}：另有一段表头少了固定列、或固定列改了名时整份拒绝，指出行号与列名，不论在哪一段`, (t) => {
    // xlsx 里日期写成日期单元格，读出来是序列号
    const date = extension === 'xlsx' ? new Date(2026, 11, 28) : '2026-12-28';
    const rejects = (segments, pattern, expected = EXPECTED) => {
      const rows = segments.flatMap((header, index) => [header, header.map((name) => (/日期/.test(name) ? date : /In/.test(name) ? 100 + index : /Out/.test(name) ? '' : `T${index}`))]);
      assert.throws(() => readRowsWithMetadata(writeFile(t, `a.${extension}`, rows), expected), (error) => error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && pattern.test(error.message), JSON.stringify(segments));
    };
    const whole = ['日期', '流水号', '币种', 'In', 'Out'];
    const without = (name) => whole.filter((header) => header !== name);
    const renamed = (name, other) => whole.map((header) => (header === name ? other : header));
    rejects([without('流水号'), whole], /第 1 行像另一段表头、下面还有交易，但没有固定列「流水号」/);
    rejects([whole, without('流水号')], /第 3 行像另一段表头、下面还有交易，但没有固定列「流水号」/);
    rejects([whole, without('币种'), whole], /第 3 行.*「币种」/);
    rejects([renamed('日期', '交易日期'), whole], /第 1 行.*「日期」/);
    rejects([whole, renamed('流水号', '参考号')], /第 3 行.*「流水号」/);
    rejects([['序号', '日期', '摘要', '币种', 'In', 'Out', '余额'], whole], /第 1 行.*「流水号」/);
    // 模板只有两个固定列：少一个以后只剩一个能对，其余各列都在原位才算
    const two = buildExpectedSourceHeaders({ headers: ['日期', '币种', '收入', '支出'], variableHeaderConfig: config('收入', '支出') });
    rejects([['日期', 'In', 'Out'], ['日期', '币种', 'In', 'Out']], /第 1 行.*「币种」/, two);
    rejects([['日期', '币种', 'In', 'Out'], ['交易日期', '币种', 'In', 'Out']], /第 3 行.*「日期」/, two);
    rejects([['日期', '', 'In', 'Out'], ['日期', '币种', 'In', 'Out']], /第 1 行.*「币种」/, two);
    rejects([whole, renamed('币种', '')], /第 3 行.*「币种」/);
  });
}

// 日期只写成 14 位数字的账单：按模板的日期顺序才认得出那一段下面有交易（⚠️ 资金口径，认不出就整段漏读、不报错）
test('读取：日期写成年月日时分秒的账单，漏了固定列的一段同样整份拒绝；没有把日期顺序传进来时认不出', (t) => {
  const segment = (header) => [header, header.map((name) => (name === '日期' ? '20261228181230' : /In/.test(name) ? '100.5' : name === '流水号' ? 'T1' : ''))];
  for (const extension of ['xlsx', 'csv']) {
    const file = writeFile(t, `compact.${extension}`, [...segment(['日期', '币种', 'In', 'Out']), ...segment(['日期', '流水号', '币种', 'In', 'Out'])]);
    assert.throws(() => readRowsWithMetadata(file, EXPECTED, { dateParseOrder: 'YMDHMS' }),
      (error) => error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && /第 1 行像另一段表头、下面还有交易，但没有固定列「流水号」/.test(error.message), extension);
    assert.equal(readRowsWithMetadata(file, EXPECTED, { dateParseOrder: 'auto' }).rowNumbers[0], 3, extension);
  }
  // 金额写成 120101、20120101 这样的整数，本身也读得成日期；同一行另有年月日时分秒时它是金额
  const amounts = (amount, date = '20261228181230') => (header) => [header, header.map((name) => (name === '日期' ? date : /In/.test(name) ? amount : name === '流水号' ? 'T1' : name === '币种' ? 'USD' : ''))];
  const whole = ['日期', '流水号', '币种', 'In', 'Out'];
  const short = ['日期', '币种', 'In', 'Out'];
  const readsAll = (extension, rows, dateParseOrder) => readRowsWithMetadata(writeFile(t, `amount.${extension}`, rows), EXPECTED, { dateParseOrder, exactSourceText: true });
  const rejects = (extension, rows, rowNumber, dateParseOrder = 'YMDHMS') => assert.throws(() => readsAll(extension, rows, dateParseOrder),
    (error) => error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && error.message.includes(`第 ${rowNumber} 行像另一段表头、下面还有交易，但没有固定列「流水号」`), JSON.stringify(rows));
  for (const extension of ['xlsx', 'csv']) {
    for (const amount of ['120101', '20120101', '01012026']) {
      rejects(extension, [...amounts(amount)(short), ...amounts('100.5')(whole)], 1);
      rejects(extension, [...amounts('100.5')(whole), ...amounts(amount)(short)], 3);
      // 其他明确的日期写法、8 位日期配 6 位金额，与日期顺序无关
      rejects(extension, [...amounts(amount, '2026-12-28')(short), ...amounts('100.5')(whole)], 1, 'auto');
    }
    rejects(extension, [...amounts('120101', '20261228')(short), ...amounts('100.5')(whole)], 1, 'auto');
    // 起止日期的写法相同，不是交易；它上面的小汇总表照旧不影响
    for (const range of [['20261201', '20261231'], ['20261201000000', '20261231235959'], ['261201', '261231']]) {
      const rows = [['日期', '币种', '期初余额'], ['查询日期', ...range], ...amounts('100.5')(whole)];
      assert.deepEqual(readsAll(extension, rows, 'YMDHMS').rowNumbers, [3, 4], `${extension} ${range}`);
    }
  }
  // CSV 用 ="…" 保留文本格式：按正式取数时的写法认日期与账号，不看带引号的原样（v3.2.37 起就会漏读的写法，不分日期顺序）
  for (const [date, order] of [['="20261228181230"', 'YMDHMS'], ['="20261228"', 'auto'], ['="2026-12-28"', 'auto']]) {
    rejects('csv', [...amounts('50', date)(short), ...amounts('100.5', date)(whole)], 1, order);
    rejects('csv', [...amounts('100.5', date)(whole), ...amounts('50', date)(short)], 3, order);
    const labelled = [['日期', '="7001000002"', '币种', 'USD'], ['开始日期', date, '期初余额', '1000'], ...amounts('100.5', date)(whole)];
    assert.deepEqual(readsAll('csv', labelled, order).rowNumbers, [3, 4], date);
  }
  // 14 位数字不会是列名：「账号,20261228181230」这种标签和值照旧不当成表头
  const labelled = [['日期', '20261228181230', '币种', 'USD'], ...segment(['日期', '流水号', '币种', 'In', 'Out'])];
  assert.equal(readRowsWithMetadata(writeFile(t, 'labelled.xlsx', labelled), EXPECTED, { dateParseOrder: 'YMDHMS' }).rowNumbers[0], 2);
});

// 整行的数字都读得成日期时，看不出哪一格是金额（⚠️ 资金口径：当成两个日期，少了固定列的一段就整段漏读、不报错）
for (const extension of ['xlsx', 'csv']) {
  test(`读取 ${extension}：日期与金额是同一种纯数字写法、变动列的列名是数字或日期、时分秒写错时，漏了固定列的一段都拒绝；起止日期的说明行不算交易`, (t) => {
    const WHOLE = ['日期', '流水号', '币种', 'In', 'Out'];
    const segment = (header, date, amount) => [header, header.map((name, index) => (
      name === '日期' ? date : name === '流水号' || name === '参考号' ? 'T1' : name === '币种' ? 'USD' : index === header.length - 1 ? '' : amount
    ))];
    const read = (rows, dateParseOrder = 'auto') => readRowsWithMetadata(writeFile(t, `same.${extension}`, rows), EXPECTED, { dateParseOrder, exactSourceText: true });
    const rejects = (rows, rowNumber, missing, dateParseOrder) => assert.throws(() => read(rows, dateParseOrder), (error) => (
      error.code === 'VARIABLE_HEADER_LAYOUT_MISMATCH' && error.message.includes(`第 ${rowNumber} 行像另一段表头、下面还有交易，但没有固定列「${missing}」`)
    ), JSON.stringify(rows));
    const without = (name, header = WHOLE) => header.filter((item) => item !== name);
    // CSV 可以用 ="…" 保留文本格式，按去掉引号后的写法判断
    const shown = extension === 'csv' ? [(value) => value, (value) => `="${value}"`] : [(value) => value];
    for (const show of shown) {
      for (const [date, amount] of [['20261228', '20120101'], ['20261228', '120101'], ['261228', '120101'], ['261228', '20120101']]) {
        rejects([...segment(without('流水号'), show(date), show(amount)), ...segment(WHOLE, date, '100.5')], 1, '流水号');
        rejects([...segment(WHOLE, date, '100.5'), ...segment(without('币种'), show(date), show(amount))], 3, '币种');
      }
      // 变动列的列名可以是长数字、日期：两个固定列名挨着，或只有一个固定列换了名字、其余各列都在原位，仍是表头
      for (const name of ['20261228181230', '7001000002', '20261228']) {
        for (const order of ['auto', 'YMDHMS']) {
          const date = order === 'YMDHMS' ? '20261228181230' : '2026-12-28';
          rejects([...segment(['日期', '币种', show(name), 'Out'], date, '50'), ...segment(WHOLE, date, '100.5')], 1, '流水号', order);
          rejects([...segment(['日期', '参考号', '币种', show(name), 'Out'], date, '50'), ...segment(WHOLE, date, '100.5')], 1, '流水号', order);
        }
      }
    }
    // 选了「年月日时分秒」：时、月写错的也是日期，要提示去改，不能因为认不出就当这一段没有交易
    for (const date of ['20261228241230', '20261328181230']) {
      rejects([...segment(without('流水号'), date, '50'), ...segment(WHOLE, '20261228181230', '100.5')], 1, '流水号', 'YMDHMS');
    }
    // 起止日期的说明行：日期前一格写着日期、期间，不是交易；它上面的小汇总表照旧不影响
    const ranges = [
      ['查询日期', '20261201', '20261231'], ['查询日期', '2026-12-01', '20261231'], ['开始日期', '20261201', '结束日期', '20261231'], ['起始日', '20261201', '截止日', '20261231'],
      ['自', '20261201', '至', '20261231'], ['账单周期（UTC）', '261201', '261231'], ['', '对账期间：', '20261201', '20261231'],
      ['Statement Period:', '20261201', 'to', '20261231'], ['Date from', '20261201', 'Date to', '20261231'], ['Período', '20261201', '20261231']
    ];
    for (const range of ranges) {
      const rows = [['日期', '币种', '期初余额'], range, ...segment(WHOLE, '20261228', '100.5')];
      assert.deepEqual(read(rows).rowNumbers, [3, 4], JSON.stringify(range));
    }
    // 标签和值相间的行带着账号，照旧不当成表头
    assert.deepEqual(read([['日期', '7001000002', '币种', 'USD'], ['开始日期', '2026-12-01', '期初余额', '1000'], ...segment(WHOLE, '20261228', '100.5')]).rowNumbers, [3, 4]);
  });
}

test('读取：被拦下时带出完整对得上的各段表头行号，供按表头选模板时比较；一段都没有完整对上的为空', (t) => {
  const segment = (header) => [header, header.map((name) => (name === '日期' ? '2026-12-28' : name === 'In' ? '100.5' : 'T1'))];
  const whole = ['日期', '流水号', '币种', 'In', 'Out'];
  const headerRows = (rows) => {
    try {
      readRowsWithMetadata(writeFile(t, 'context.csv', rows), EXPECTED);
    } catch (error) {
      assert.equal(error.code, 'VARIABLE_HEADER_LAYOUT_MISMATCH');
      return error.context.headerRowNumbers;
    }
    return 'read';
  };
  assert.deepEqual(headerRows([...segment(['日期', '币种', 'In', 'Out']), ...segment(whole), ...segment(whole)]), [3, 5]);
  assert.deepEqual(headerRows([...segment(whole), ['总收入笔数', '1'], ...segment(whole)]), [1, 4], '汇总行下面还有表头');
  assert.deepEqual(headerRows(segment([...whole, 'Fee'])), [], '只差列数');
});

test('读取：表头上方的账户信息、小汇总表，表尾的合计虽然带着两个固定列名，下面没有交易，照常读取', (t) => {
  const headers = ['账号', '币种', '日期', '收入', '支出'];
  const expected = buildExpectedSourceHeaders(template({ headers }));
  const segment = (id) => [['账号', id, '币种', 'USD'], ['账号', '币种', '日期', 'In', 'Out'], [id, 'USD', '2026-12-28', 100, ''], [id, 'USD', '2026-12-29', '', 30]];
  const rows = [
    ['账号', '币种', '期初余额', '期末余额'], ['7001000002', 'USD', 1000, 1070], ['查询日期', '2026-12-01', '2026-12-28'],
    ...segment('7001000002'), ['币种', 'USD', '账号', '合计', 70], ...segment('7001000003'), ['账号', '币种', '合计', 70]
  ];
  for (const extension of ['xlsx', 'csv']) {
    const result = readRowsWithMetadata(writeFile(t, `a.${extension}`, rows), expected);
    assert.deepEqual([result.rowNumbers[0], result.headerBreaks], [5, [10]]);
    assert.deepEqual(text(result.rows).filter((cells) => /^2026/.test(cells[2])).map((cells) => cells.slice(3)), [['100', ''], ['', '30'], ['100', ''], ['', '30']]);
  }
  // 带日期和金额的汇总表与少了固定列的明细分不清，同样拦下，提示写明可以删去
  const daily = [['日期', '币种', '收入合计', '支出合计'], ['2026-12-28', 'USD', 100, 30], ...segment('7001000002')];
  assert.throws(() => readRowsWithMetadata(writeFile(t, 'daily.xlsx', daily), expected), /第 1 行像另一段表头.*「账号」（这里如果是汇总表，请删去后再导入）/);
  // 只对上一个固定列名的不算；没有变动列的模板照旧不看
  const one = [['日期', '期末余额'], ['2026-12-28', 1070], ...segment('7001000002')];
  assert.equal(readRowsWithMetadata(writeFile(t, 'one.xlsx', one), expected).rowNumbers[0], 4);
  assert.equal(readRowsWithMetadata(writeFile(t, 'plain.xlsx', daily), ['账号', '币种', '日期', 'In', 'Out']).rowNumbers[0], 4);
  // 「账号,1234567,币种,USD」带着账号，是标签和值，下面另有一行带日期、金额也照常读；账号读成数字、带星号的一样
  for (const id of ['7001000002', 7001000002, '6222 **** 1234']) {
    const labelled = [['账号', id, '币种', 'USD'], ['开始日期', '2026-12-01', '期初余额', 1000], ...segment('7001000002').slice(1)];
    assert.equal(readRowsWithMetadata(writeFile(t, 'labelled.xlsx', labelled), expected).rowNumbers[0], 3, String(id));
  }
  // 日期不是账号：变动列的列名就是日期的，少了固定列照样拦下
  const dated = [['日期', '币种', '20261130', '2026-12-28'], ['2026-12-28', 'USD', 100, ''], ...segment('7001000002').slice(1)];
  assert.throws(() => readRowsWithMetadata(writeFile(t, 'dated.xlsx', dated), expected), /第 1 行像另一段表头.*「账号」/);
  // 一段表头都没有认出来的，多半是别的渠道的账单：不报缺列，照旧报没有匹配到表头
  assert.throws(() => readRowsWithMetadata(writeFile(t, 'other.xlsx', daily.slice(0, 2)), expected), /未匹配到所选模板的表头/);
});

test('命中多个模板：先比列数，列数相同时固定列多的优先；它没有对上对方的每一段表头时两个都留下', () => {
  const other = buildExpectedSourceHeaders(template({ variableHeaderConfig: config('流水号', '收入') }));
  const pick = (...matches) => pickMostPreciseTemplates(matches.map(([template, expectedHeaders, headerRows = [1]]) => ({ template, expectedHeaders, headerRows })));
  assert.deepEqual(pick(['少列', ['日期', '流水号']], ['变动', EXPECTED]), ['变动']);
  assert.deepEqual(pick(['变动', EXPECTED], ['专用', HEADERS]), ['专用']);
  assert.deepEqual(pick(['变动', EXPECTED], ['另一个', other]), ['变动', '另一个']);
  assert.deepEqual(pick(['带空列', ['日期', '']], ['不带', ['日期']]), ['带空列', '不带'], '空列不计入列数');
  // 专用模板只对上其中一段
  assert.deepEqual(pick(['变动', EXPECTED, [1, 5]], ['专用', HEADERS, [5]]), ['变动', '专用']);
  assert.deepEqual(pick(['变动', EXPECTED, [1]], ['专用', HEADERS, [5]]), ['变动', '专用']);
  assert.deepEqual(pick(['变动', EXPECTED, [5]], ['专用', HEADERS, [1, 5]]), ['专用']);
  assert.deepEqual(pick(['变动', EXPECTED, [1, 5]], ['专用1', HEADERS, [1]], ['专用2', HEADERS, [5]]), ['变动', '专用1', '专用2']);
  // 列数少的不看对上几段：表头恰好是账单前几列的模板可能多对上一张小表
  assert.deepEqual(pick(['少列', ['日期', '流水号'], [1, 5]], ['变动', EXPECTED, [5]]), ['变动']);
});

test('模板更新：只有变动列文字不同按表头没有变化；结构变了时保留仍在的变动字段，不再合规时取消勾选', () => {
  const align = (headers, overrides) => alignVariableHeadersToTemplate(template(overrides), headers);
  assert.equal(align(['日期', '流水号', '币种', 'A', 'B']), HEADERS);
  const added = ['日期', '流水号', '币种', '收入', '支出', '备注'];
  assert.equal(align(added), added);
  const renamed = ['日期', '流水号', '币种', 'A', 'B'];
  assert.equal(align(renamed, { variableHeaderConfig: null }), renamed);

  assert.deepEqual(reconcileVariableHeaderConfig(null, added), { config: null, removed: [], disabled: false });
  assert.deepEqual(reconcileVariableHeaderConfig(config('收入', '支出'), added), { config: config('收入', '支出'), removed: [], disabled: false });
  assert.deepEqual(reconcileVariableHeaderConfig(config('收入', '支出'), ['日期', '流水号', '支出']), {
    config: { enabled: true, fields: [{ header: '支出', slot: 2 }] }, removed: ['收入'], disabled: false
  });
  assert.deepEqual(reconcileVariableHeaderConfig(config('收入', '支出'), ['日期', '流水号', '金额']), { config: null, removed: ['收入', '支出'], disabled: true });
  assert.deepEqual(reconcileVariableHeaderConfig(config('收入'), ['日期', '收入']), {
    config: { enabled: false, fields: config('收入').fields }, removed: [], disabled: true
  });
});
