'use strict';

// v3.2.38「原始账单为CP932 编码」：csv 字节怎样解成文字、读取入口带编码后的结果
//   （spec：changes/v3.2.38/feat/statement-cp932-source/spec.md §3.1、§3.2）

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { buildMappedRows } = require('../../../../src/backend/file-service');
const { decodeCsvBytes, findUndecodableRowNumbers, mayBeMisread } = require('../../../../src/backend/file-service/csv-encoding');
const { extractHeaders, readRows, readRowsWithMetadata } = require('../../../../src/backend/file-service/readers');
const { encodeCp932, encodeCp932Csv, toCsvText } = require('../../../helpers/cp932-encoder');

const HEADERS = ['取引日', '入出金(円)', '残高(円)', '入出金先内容'];
const ROWS = [
  HEADERS,
  ['20261201', '12000', '0000112000', '振込 ｶ)ﾃｽﾄｼｮｳｼﾞ'],
  ['20261201', '-350', '111650', '振込手数料'],
  ['20261202', '1234567890123456789', '111650', '表示, "ソ" 能力ポ']
];
const BOM = Buffer.from([0xEF, 0xBB, 0xBF]);

function createWriter(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-encoding-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return (name, bytes) => {
    const filePath = path.join(directory, name);
    fs.writeFileSync(filePath, bytes);
    return filePath;
  };
}

test('解码：没有勾选时一律按 UTF-8，文字与 Buffer.toString 相同，另报有没有读不出的字节', () => {
  const cp932 = encodeCp932Csv(ROWS);
  [undefined, 'utf-8'].forEach((encoding) => {
    assert.deepEqual(decodeCsvBytes(cp932, encoding), { text: cp932.toString('utf-8'), encoding: 'utf-8', lossy: true });
    assert.deepEqual(decodeCsvBytes(Buffer.from('日付,A'), encoding), { text: '日付,A', encoding: 'utf-8', lossy: false });
    assert.deepEqual(decodeCsvBytes(Buffer.concat([BOM, Buffer.from('日付')]), encoding), { text: '日付', encoding: 'utf-8', lossy: false });
  });
});

test('解码：勾选后先认 UTF-8（带标记，或整份合法且含三字节以上的字符），其余按 CP932', () => {
  const decode = (bytes) => decodeCsvBytes(bytes, 'cp932');
  assert.deepEqual(decode(encodeCp932Csv(ROWS)), { text: toCsvText(ROWS), encoding: 'cp932', lossy: false });
  assert.deepEqual(decode(Buffer.from(toCsvText(ROWS))), { text: toCsvText(ROWS), encoding: 'utf-8', lossy: false });
  assert.deepEqual(decode(Buffer.concat([BOM, Buffer.from('ﾂｱ,A')])), { text: 'ﾂｱ,A', encoding: 'utf-8', lossy: false });
  assert.deepEqual(decode(Buffer.from('Date,Amount\r\n')), { text: 'Date,Amount\r\n', encoding: 'cp932', lossy: false });
  // 半角片假名 ﾂｱ（0xC2 0xB1）恰好也是合法的二字节 UTF-8（±），按 CP932 读
  assert.equal(decode(Buffer.from([0xC2, 0xB1])).text, 'ﾂｱ');
  // Windows 扩展字与第二个字节是 0x5C、0x7C 的字
  assert.equal(decode(encodeCp932('㈱髙﨑①～－ソポ')).text, '㈱髙﨑①～－ソポ');
});

test('可能读错的文字：有读不出的字，或者英文数字以外都是二字节的字；正常的中日文、半角片假名、英文不算', () => {
  // 半角片假名两个连在一起，可能恰好是合法的二字节 UTF-8，没有读不出的字
  const garbled = ['ﾅｼ', 'ﾎｶ', 'ﾒｲ', 'ﾃｷﾖｳ', '取引日', 'ID ﾅｼ'].map((text) => decodeCsvBytes(encodeCp932(text)).text);
  assert.deepEqual(garbled.map((text) => text.includes('\uFFFD')), [false, false, false, false, true, false]);
  assert.deepEqual(garbled.map(mayBeMisread), garbled.map(() => true));
  assert.deepEqual(['±', 'Größe'].map(mayBeMisread), [true, true], '也可能就是原文，由调用方对着账单确定');
  assert.deepEqual(['ﾅｼ', '取引日', '±日', '摘要', 'Date', '', undefined, null].map(mayBeMisread), Array(8).fill(false));
});

test('解码：按 CP932 有一个字节读不出时标明；带 UTF-8 标记却不完整的同样标明', () => {
  assert.equal(decodeCsvBytes(Buffer.concat([encodeCp932('取引日'), Buffer.from([0xFF])]), 'cp932').lossy, true);
  assert.equal(decodeCsvBytes(encodeCp932('取引日').subarray(0, 5), 'cp932').lossy, true, '最后一个字只剩一半');
  assert.deepEqual(decodeCsvBytes(Buffer.concat([BOM, encodeCp932('取引日')]), 'cp932').encoding, 'utf-8');
  assert.equal(decodeCsvBytes(Buffer.concat([BOM, encodeCp932('取引日')]), 'cp932').lossy, true);
  assert.deepEqual(findUndecodableRowNumbers([['A'], ['B', 'x\uFFFD'], [], ['\uFFFD', '\uFFFD']]), [2, 4]);
});

test('读取：不传编码与原来相同，不带行号；传 utf-8 时内容相同，另带有读不出的文字的行号', (t) => {
  const write = createWriter(t);
  const filePath = write('cp932.csv', encodeCp932Csv([ROWS[0], [], ...ROWS.slice(1), ['20261203', '1', '2', 'ASCII']]));
  const plain = readRows(filePath, { blankrows: true });
  const marked = readRows(filePath, { blankrows: true, textEncoding: 'utf-8' });
  assert.equal(Object.getOwnPropertyDescriptor(plain, 'undecodableTextRows'), undefined);
  assert.deepEqual(marked, plain);
  assert.match(plain[0][0], /\uFFFD/);
  assert.deepEqual(marked.undecodableTextRows, [1, 3, 4, 5]);
  assert.equal(Object.keys(marked).includes('undecodableTextRows'), false, '不可枚举');
  // 不保留空行读取时，行号仍是文件里的行号
  assert.deepEqual(readRows(filePath, { textEncoding: 'utf-8' }).undecodableTextRows, [1, 3, 4, 5]);
  // 合法的 UTF-8 不带行号
  assert.equal(readRows(write('utf8.csv', Buffer.from(toCsvText(ROWS))), { textEncoding: 'utf-8' }).undecodableTextRows, undefined);
});

test('读取：勾选后日文正确，前导零、长数字、金额、含逗号引号的格逐格不变', (t) => {
  const write = createWriter(t);
  const filePath = write('cp932.csv', encodeCp932Csv(ROWS));
  assert.deepEqual(readRows(filePath, { textEncoding: 'cp932' }), ROWS);
  assert.deepEqual(extractHeaders(filePath, { exactIsoDates: true, textEncoding: 'cp932' }), HEADERS);
  const { rows, rowNumbers } = readRowsWithMetadata(filePath, HEADERS, { textEncoding: 'cp932' });
  assert.deepEqual([rows.length, rowNumbers[0]], [ROWS.length, 1]);
  assert.throws(() => readRowsWithMetadata(filePath, HEADERS, {}), /表头/, '没有勾选时按 UTF-8 读，正确的列名对不上');
});

// 旧模板的列名按列位置改正，前提是换编码不改变分行与分列
test('两种读法的行数、列数与英文数字的格逐格相同（随机内容，含引号、逗号、换行与第二个字节易混的字）', (t) => {
  const write = createWriter(t);
  let seed = 20261229;
  const random = (limit) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % limit;
  };
  const japanese = Array.from('取引日入出金残高内容表ソ能ポァ十予申貼暴｡｢｣､･ｱｶﾂﾄﾏﾟ㈱①髙～－　');
  const ascii = Array.from('0123456789ABCxyz.,-+"\'|\\@[]{}~^ \n');
  for (let round = 0; round < 120; round += 1) {
    const rows = Array.from({ length: 2 + random(6) }, () => Array.from({ length: 1 + random(5) }, () => {
      const pool = random(2) ? japanese.concat(ascii) : ascii;
      return Array.from({ length: random(9) }, () => pool[random(pool.length)]).join('');
    }));
    // 整行为空的行读不出来，末列补一个数字
    rows.forEach((row) => row.push('1'));
    const filePath = write('random.csv', encodeCp932Csv(rows));
    const decoded = readRows(filePath, { blankrows: true, textEncoding: 'cp932' });
    const garbled = readRows(filePath, { blankrows: true, textEncoding: 'utf-8' });
    assert.deepEqual(decoded, rows, `第 ${round} 轮`);
    assert.deepEqual(garbled.map((row) => row.length), rows.map((row) => row.length), `第 ${round} 轮`);
    garbled.forEach((row, rowIndex) => row.forEach((cell, index) => {
      if (/^[\x00-\x7F]*$/.test(rows[rowIndex][index])) assert.equal(cell, rows[rowIndex][index]);
    }));
  }
});

test('读取：勾选后有一个字读不出就整份拒绝，写明第几行；识别模板时可以不拒绝', (t) => {
  const write = createWriter(t);
  const lines = toCsvText(ROWS).split('\r\n');
  const bytes = Buffer.concat([encodeCp932(`${lines.slice(0, 2).join('\r\n')}\r\n\r\n20261201,1,2,`), Buffer.from([0x81, 0x39]), encodeCp932('\r\n')]);
  const filePath = write('broken.csv', bytes);
  assert.throws(() => readRows(filePath, { textEncoding: 'cp932' }), (error) => (
    error.code === 'SOURCE_TEXT_UNDECODABLE' && /「broken\.csv」第 4 行有按 CP932 读不出的文字/.test(error.message) && error.context.rowNumber === 4
  ));
  assert.deepEqual(readRows(filePath, { blankrows: true, textEncoding: 'cp932', lossyText: true })[0], HEADERS);
  // 没有勾选时照常读取
  assert.equal(readRows(filePath, { textEncoding: 'utf-8' }).length, 3);
  const marked = write('marked.csv', Buffer.concat([BOM, encodeCp932Csv(ROWS)]));
  assert.throws(() => readRows(marked, { textEncoding: 'cp932' }), (error) => (
    error.code === 'SOURCE_TEXT_UNDECODABLE' && /第 1 行有读不出的文字.*带 UTF-8 标记/.test(error.message)
  ));
});

test('读取：xlsx 与扩展名是 .csv 的 Excel 文件不受编码影响', (t) => {
  const write = createWriter(t);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(ROWS), 'Sheet1');
  const bytes = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  ['book.xlsx', 'book.csv'].forEach((name) => {
    const filePath = write(name, bytes);
    const rows = readRows(filePath, { textEncoding: 'cp932' });
    assert.deepEqual(rows, ROWS, name);
    assert.equal(rows.undecodableTextRows, undefined, name);
  });
});

test('映射：没有勾选时整份文件记一条提示、内容仍生成；勾选后没有提示，过滤规则按正常文字生效', (t) => {
  const write = createWriter(t);
  const filePath = write('statement.csv', encodeCp932Csv(ROWS));
  const map = (headers, textEncoding, readOptions = { textEncoding }) => buildMappedRows({
    inputFilePath: filePath,
    orderedTargetFields: ['BillDate', 'Credit Amount', 'Remark'],
    mappingByField: { BillDate: headers[0], 'Credit Amount': headers[1], Remark: headers[3] },
    expectedSourceHeaders: headers,
    // 用户填的是正常的日文
    preprocessRowFilterRules: [{ seq: 1, conditions: [{ field: headers[3], op: '不包含', value: '手数料' }] }],
    readOptions
  });
  const garbled = readRows(filePath)[0];
  const unticked = map(garbled, 'utf-8');
  assert.equal(unticked.length, 4, '乱码对不上条件值，一行也没有过滤');
  assert.deepEqual(unticked.issues.filter((issue) => issue.type === 'source-text-undecodable'), [
    { type: 'source-text-undecodable', fileName: 'statement.csv', rowCount: 4, rowNumbers: [1, 2, 3, 4] }
  ]);
  // 其他模块不传编码：没有提示，内容相同
  const plain = map(garbled, undefined, {});
  assert.deepEqual([plain.map((row) => [...row]), plain.issues.length], [unticked.map((row) => [...row]), 0]);

  const ticked = map(HEADERS, 'cp932');
  assert.deepEqual(ticked.slice(1).map((row) => row[2]), ['振込 ｶ)ﾃｽﾄｼｮｳｼﾞ', '表示, "ソ" 能力ポ']);
  assert.equal(ticked.issues.length, 0);
});
