'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCsvShapeCheck } = require('../../../../src/backend/table-file-processing/csv-shape');

// 每行用 | 分隔各列，两端写了引号的表示原文里加了引号；表头固定占第 1 行，数据行从第 2 行起。amount：要当数字用的列；key：分组、数透用到的列。
function inspect(headerWidth, lines, amount = [1], key = []) {
  const check = createCsvShapeCheck({ headerWidth, amountColumns: amount, keyColumns: key });
  for (let index = 0; index < lines.length; index += 1) {
    const texts = lines[index].split('|');
    const quoted = texts.flatMap((text, column) => (/^".*"$/.test(text) ? [column] : []));
    const cells = texts.map((text) => ({ rawLexicalValue: text.replace(/^"(.*)"$/, '$1') }));
    const found = check.addRow(cells, index + 2, quoted.length ? quoted : null);
    if (found) return { row: found };
  }
  return check.finish();
}
const clean = { misaligned: null, suspected: { rowCount: 0, rowIndex: 0 }, trailing: 0 };
const withTrailing = (extra) => ({ ...clean, trailing: extra });
const hinted = (rowCount, rowIndex) => ({ misaligned: null, suspected: { rowCount, rowIndex }, trailing: 0 });

test('某一行多出来的列里有内容，或各行多出的列数不一样：指出错位的那一行', () => {
  // 表头 ID, Amount, Currency, Memo。
  assert.deepEqual(inspect(4, ['B|100|USD|x', 'A|1|234.56|USD|note']), { row: { rowIndex: 3, extra: 1 } });
  // 最后一列是空的，多出来的那一列也是空的：内容看不出来，列数对不上。
  assert.deepEqual(inspect(4, ['B|100|USD|', 'A|1|234.56|USD|', 'C|5|USD|']), { row: { rowIndex: 3, extra: 1 } });
  // 错位的是第一行：到第二行才看得出来，指出的仍是第一行。
  assert.deepEqual(inspect(4, ['A|1|234.56|USD|', 'B|100|USD|']), { row: { rowIndex: 2, extra: 1 } });
  // 每行末尾都多写一个逗号的文件里，错位的行多得更多。
  assert.deepEqual(inspect(4, ['B|100|USD|x|', 'A|1|234.56|USD||']), { row: { rowIndex: 3, extra: 2 } });
  // 表头自己带着没有列名的列：按表头的实际列数比。
  assert.deepEqual(inspect(5, ['B|100|USD|x|', 'A|1|234.56|USD|x|']), { row: { rowIndex: 3, extra: 1 } });
});

test('每一行都在末尾多出同样几个空列、或行末省略空列：照常，多出的空列数交给调用方提醒核对', () => {
  assert.deepEqual(inspect(4, ['B|100|USD|x|', 'C|5|USD|| ', 'D|7']), withTrailing(1));
  assert.deepEqual(inspect(4, ['B|100|USD|x', 'C|5|USD', 'D']), clean);
  assert.deepEqual(inspect(4, ['B|100|USD|x|note'].map((line) => line.replace('|note', ''))), clean);
  assert.deepEqual(inspect(4, []), clean, '只有表头');
});

test('每一行都多出空列、而且都有像被逗号拆开的数字：整份错位（千分位、印度式、小数逗号）', () => {
  const everyRow = (lines, amount) => inspect(4, lines, amount).misaligned;
  const all = (extra, rowCount) => ({ extra, rowCount, firstRowIndex: 2, everyRow: true });
  assert.deepEqual(everyRow(['A|1|234.56|USD|', 'B|22|000|USD|']), all(1, 2));
  assert.deepEqual(inspect(5, ['A|12|34|567.89|USD||']).misaligned, all(2, 1));
  assert.deepEqual(everyRow(['A|1234|56|USD|', 'B|0|00|USD|']), all(1, 2));
  // 全部不足 1 的小数逗号：拼回去是 0.56，不是零（release/v3.2.33 审查第 2 轮 P1，资金红线）。
  for (const line of ['A|0|56|USD|', 'A|-0|56|USD|', 'A|0|01|USD|', 'A|0|5|USD|', 'A|(0|56)|USD|']) assert.deepEqual(everyRow([line, 'B|0|00|USD|']), all(1, 2), line);
  assert.equal(everyRow(['A|0|00|USD|', 'B|0|00|USD|']), null, '全是 0 的看不出来，拆不拆开都是 0');
  // 被拆开的不是求和字段也一样，后面的列照样错位。
  assert.deepEqual(everyRow(['A|1|234.56|100|', 'B|22|000|7|'], [3]), all(1, 2));
  // 只要有一行不像，就是行末多写了逗号。
  assert.equal(everyRow(['A|1|234.56|USD|', 'B|100|USD||']), null);
  // 小数逗号只看要当数字用的列：别的列里相邻两个短数字很常见。
  assert.equal(everyRow(['7|12|USD|x|', '8|34|USD|x|'], [2]), null);
});

// release/v3.2.33 审查第 2 轮 P2：金额与后面的代码各自加了引号，本来就是两列。
test('原文里加了引号的格不会是被逗号拆出来的：列数统一多出空列照常，也不提示', () => {
  for (const lines of [
    ['A|"100"|"12"|x|', 'B|"250"|"13"|x|'],
    ['A|"1"|"234.56"|x|', 'B|"22"|"000"|x|'],
    ['A|"100"|12|x|', 'B|250|"13"|x|'],
    ['A|"12"|34|"567.89"|', 'B|"1"|23|"456.00"|']
  ]) {
    assert.deepEqual(inspect(4, lines), withTrailing(1), lines.join());
    assert.deepEqual(inspect(5, lines), clean, `${lines.join()}，列数对得上`);
  }
  // 金额没加引号、只是别的列加了：照旧认得出来。
  assert.deepEqual(inspect(4, ['"A"|1234|56|"USD"|', '"B"|99|10|"USD"|']).misaligned, { extra: 1, rowCount: 2, firstRowIndex: 2, everyRow: true });
  assert.deepEqual(inspect(4, ['"A"|1|234.56|"USD"|', '"B"|2|500.00|"USD"|']).misaligned, { extra: 1, rowCount: 2, firstRowIndex: 2, everyRow: true });
});

test('列数对得上、但金额后面紧跟着像被拆开的数字：只计数并记下第一处；小数逗号要拼回去明显更一致或每一行都像才算', () => {
  // 行末的空列省略了：A,"1,234.56",USD 少写引号后正好 4 列。
  assert.deepEqual(inspect(4, ['B|100|USD|x', 'A|1|234.56|USD', 'C|1|234|567.00']), hinted(2, 3));
  assert.deepEqual(inspect(4, ['A|1234|56|USD', 'B|0|00|USD']), hinted(2, 2));
  assert.deepEqual(inspect(4, ['A|0|56|USD', 'B|0|01|USD']), hinted(2, 2));
  // 拼回去以后各列与另一行一致（币种落回币种列、备注列空着），照原样读反而处处对不上。
  assert.deepEqual(inspect(4, ['A|1234|56|USD', 'B|100|USD|x']), hinted(1, 2));
  // 另一行的金额后面同样是一列短数字（代码）：照原样读更一致，不提示。
  assert.deepEqual(inspect(4, ['A|1234|56|x', 'B|100.5|12|y']), clean);
  assert.deepEqual(inspect(4, ['A|0|00|USD', 'B|0|00|USD']), clean, '全是 0 的看不出来，拆不拆开都是 0');
  // 不当数字用的列不提示；没有数字列时不提示。
  assert.deepEqual(inspect(4, ['A|1|234.56|USD'], [3]), clean);
  assert.deepEqual(inspect(4, ['A|1|234.56|USD'], []), clean);
  // 负数、括号、末尾的负号与借贷标记都认得出来，前面带货币符号、币种代码的也认得出来（审查第 4 轮）；0 与编号不算。
  for (const line of ['A|-1|234.56|USD', 'A|(1|234.56)|USD', 'A|1|234.56-|USD', 'A|1|234.56CR|USD', 'A|USD 1|234.56|x', 'A|$1|234.56|x', 'A|HK$1|234.56|x']) {
    assert.equal(inspect(4, [line]).suspected.rowCount, 1, line);
  }
  for (const line of ['A|0|234|USD', 'A|1|2345|USD', 'A|1.5|234|USD', 'A|1|USD|x', 'A|1||234', 'A|INV1|234.56|x', 'A|INV 1|234.56|x']) {
    assert.equal(inspect(4, [line]).suspected.rowCount, 0, line);
  }
});

// release/v3.2.33 审查第 2 轮自查（资金红线）：被拆开的是前面的余额列，求和字段读到它的后半截，数透把余额的零头加进合计。
test('列数对得上、但要当数字用的列读到的是前一列被拆开的后半截：同样计数；前一列本来就是单独的短数字、或原文加了引号的不算', () => {
  // 表头 Date, Balance, Amount, Currency, Memo。
  const suspected = (lines, amount = [2]) => inspect(5, lines, amount).suspected;
  assert.deepEqual(suspected(['D|500.00|100|USD|x', 'D|1|234.56|100|USD', 'D|1|234.56||x']), { rowCount: 2, rowIndex: 3 });
  assert.deepEqual(suspected(['D|12|34|567.89|100']), { rowCount: 1, rowIndex: 2 });
  assert.deepEqual(suspected(['D|5000|25|1234|50', 'D|600|75|99|10']), { rowCount: 2, rowIndex: 2 });
  assert.deepEqual(inspect(5, ['D|5000|25|1234|50|', 'D|600|75|99|10|'], [2]).misaligned, { extra: 1, rowCount: 2, firstRowIndex: 2, everyRow: true });
  // 另一行的币种列是 USD、备注是 x，照原样读这一行的币种、备注都是数字：拼回去更一致。
  assert.deepEqual(suspected(['D|5000|25|1234|50', 'D|600|100|USD|x']), { rowCount: 1, rowIndex: 2 });
  for (const lines of [['D|1|234.56|USD|x'], ['D|1|"234.56"|100|x'], ['D|1|234.56|"1,000.00"|x'], ['D|1|1234.56|100|x'], ['D|5000|25|USD|x']]) {
    assert.deepEqual(suspected(lines), { rowCount: 0, rowIndex: 0 }, lines.join());
  }
  // 同一行有两个这样的列，只算一行。
  assert.deepEqual(inspect(5, ['1|234.56|1|234.56|9'], [1, 3]).suspected, { rowCount: 1, rowIndex: 2 });
});

// release/v3.2.33 审查第 3 轮（P1 资金红线 3、4、5，P2 8）。
test('余额与金额都用没加引号的小数逗号、金额全部不足 1：余额的 00 与金额的 0 不会先拼在一起漏掉后面的 0,56', () => {
  // 表头 From, To, Balance, Amount, Note, Note2；末尾两个空列是 Note、Note2。
  assert.deepEqual(inspect(6, ['A|B|5000|00|0|56||', 'C|D|4000|00|0|73||'], [3]).misaligned, { extra: 2, rowCount: 2, firstRowIndex: 2, everyRow: true });
  // 行末的空列省略了、列数对得上：金额列读到的是 00，不是金额的写法，每一行都提示。
  assert.deepEqual(inspect(6, ['A|B|5000|00|0|56', 'C|D|4000|00|0|73'], [3]), hinted(2, 2));
  assert.deepEqual(inspect(6, ['A|B|5000|00|0|56', 'C|D|4000|50|USD|x'], [3]), hinted(1, 2));
});

test('前一列被千分位拆开、后移的金额自己加了引号：照样提示；只看引号说不清时看别的行各列的内容', () => {
  // 表头 From, To, Balance, Amount, Note；行末的空备注省略了。
  assert.deepEqual(inspect(5, ['A1|B1|1|234.56|"100"'], [3]), hinted(1, 2));
  assert.deepEqual(inspect(5, ['A1|B1|1|234.56|"100"', 'A2|B2|500.00|"150"'], [3]), hinted(1, 2));
  assert.deepEqual(inspect(5, ['A1|B1|1|234.56|"1,000.00"', 'A2|B2|500.00|"150"'], [3]), hinted(1, 2));
  // 带逗号的金额都加了引号、又没有多加引号的格：像是只给需要的格加引号的导出程序；但另一行的备注是空的，照原样读这一行备注是金额，仍提示。
  assert.deepEqual(inspect(5, ['A1|B1|1|234.56|"1,000.00"', 'A2|B2|500.00|"2,000.00"'], [3]), hinted(1, 2));
  // 余额本来就是单独的短数字、金额后面是备注：照原样读与另一行一致，不提示。
  assert.deepEqual(inspect(5, ['A1|B1|7|"234.56"|x', 'A2|B2|500.00|"150"|y'], [3]), clean);
});

test('混入比表头少列的正常行：多出列的行仍按各自的证据判断，短行不冲掉已有的证据', () => {
  // 表头 ID, Amount, Currency, Memo。
  for (const lines of [['A|1234|56|USD|', 'B|100|USD'], ['B|100|USD', 'A|1234|56|USD|'], ['A|1|234.56|USD|', 'B|100|USD']]) {
    const found = inspect(4, lines).misaligned;
    assert.deepEqual([found.extra, found.rowCount, found.everyRow], [1, 1, false], lines.join());
  }
  // 另一行也在末尾多写了一个逗号：这一行多出的列也可能只是多写的逗号，不整份拒绝，但拼回去更一致，提示。
  assert.deepEqual(inspect(4, ['A|1234|56|USD|', 'C|200|USD||']), { ...hinted(1, 2), trailing: 1 });
});

test('纯数字的账号后面是一两位的整数金额：不当成被拆开的小数，不拒绝也不提示', () => {
  // 表头 From, Amount, Note。
  assert.deepEqual(inspect(3, ['0012345678|25||', '0012345679|35||']), withTrailing(1));
  assert.deepEqual(inspect(3, ['0012345678|25|', '0012345679|35|']), clean);
  assert.deepEqual(inspect(3, ['0012345678|25', '0012345679|35']), clean);
  assert.deepEqual(inspect(3, ['12345678|25||', '22345679|5||']), withTrailing(1));
  assert.deepEqual(inspect(3, ['12345678|25|', '22345679|35|x']), clean);
  // 账号列用来分组时一样。
  assert.deepEqual(inspect(3, ['12345678|25|', '22345679|35|'], [1], [0]), clean);
});

// release/v3.2.33 审查第 4 轮（资金红线）：后面能拼的列多到占满读法上限、金额补了零、小数逗号拆的是前一列而后移的是整数、
//   余额带货币符号或币种代码，原先都按正常行静默汇总；一行末尾上万个空列时栈溢出。
test('前面的数字被拆开：后面能拼的列再多、金额补了零、后移的是整数、余额带货币符号，都提示；上万个尾部空列照常', () => {
  // 表头 Acct, Amount, From, To, C1–C8, Note；Note 省略，后面八列三位数两两都能拼。
  assert.deepEqual(inspect(13, ['A|1|234.56|123456|654321|101|102|103|104|105|106|107|108'], [1], [0]), hinted(1, 2));
  // 表头 Acct, Balance, Amount, To, Note：金额 100 补零写成 0000100，加没加引号都一样。
  for (const line of ['A|1|234.56|"0000100"|123456', 'A|1|234.56|0000100|123456']) assert.deepEqual(inspect(5, [line], [2], [0]), hinted(1, 2), line);
  // 小数逗号拆开的是余额，后移的金额是整数，每一行都像（没有参照）。表头 Acct, Balance, Amount, From, To, Note。
  assert.deepEqual(inspect(6, ['A|5000|25|1000|123456|654321', 'B|4000|75|2000|777777|888888'], [2], [0]), hinted(2, 2));
  // 只按 Group 拆分，没有求和字段。表头 Amount, Group, Note。
  assert.deepEqual(inspect(3, ['1234|56|12', '2345|12|56'], [], [1]), hinted(2, 2));
  // 余额带货币符号、币种代码。表头 Acct, Balance, Amount, Note。
  assert.deepEqual(inspect(4, ['A|$1|234.56|120.75', 'B|USD 2|345.67|500.42'], [2], [0]), hinted(2, 2));
  // 表头 Seq, Amount, Group，一行末尾一万两千个空列：按统一多出的空列处理。
  assert.deepEqual(inspect(3, [`1|234.56|A${'|'.repeat(12000)}`], [1], [2]), withTrailing(12000));
});

test('分组、数透用到的列被前一列挤错了位：同样提示；没有用到的列不算', () => {
  // 表头 Date, Balance, Group, Note；没有求和字段，按 Group 分组。
  assert.deepEqual(inspect(4, ['D|1|234.56|EU', 'D|500.00|US|x'], [], [2]), hinted(1, 2));
  assert.deepEqual(inspect(4, ['D|1|234.56|EU', 'D|500.00|US|x'], [], []), clean);
});
