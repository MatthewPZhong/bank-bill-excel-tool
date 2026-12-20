'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCsvShapeCheck } = require('../../../../src/backend/table-file-processing/csv-shape');

// 每行用 | 分隔各列；表头固定占第 1 行，数据行从第 2 行起。amount：要当数字用的列。
function inspect(headerWidth, lines, amount = [1]) {
  const check = createCsvShapeCheck({ headerWidth, amountColumns: amount });
  for (let index = 0; index < lines.length; index += 1) {
    const found = check.addRow(lines[index].split('|').map((rawLexicalValue) => ({ rawLexicalValue })), index + 2);
    if (found) return { row: found };
  }
  return check.finish();
}
const clean = { misaligned: null, suspected: { rowCount: 0, rowIndex: 0 } };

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

test('每一行都在末尾多出同样几个空列、或行末省略空列：照常', () => {
  assert.deepEqual(inspect(4, ['B|100|USD|x|', 'C|5|USD|| ', 'D|7']), clean);
  assert.deepEqual(inspect(4, ['B|100|USD|x', 'C|5|USD', 'D']), clean);
  assert.deepEqual(inspect(4, ['B|100|USD|x|note'].map((line) => line.replace('|note', ''))), clean);
  assert.deepEqual(inspect(4, []), clean, '只有表头');
});

test('每一行都多出空列、而且都有像被逗号拆开的数字：整份错位（千分位、印度式、小数逗号）', () => {
  const everyRow = (lines, amount) => inspect(4, lines, amount).misaligned;
  assert.deepEqual(everyRow(['A|1|234.56|USD|', 'B|22|000|USD|']), { extra: 1 });
  assert.deepEqual(inspect(5, ['A|12|34|567.89|USD||']).misaligned, { extra: 2 });
  assert.deepEqual(everyRow(['A|1234|56|USD|', 'B|0|00|USD|']), { extra: 1 });
  // 被拆开的不是求和字段也一样，后面的列照样错位。
  assert.deepEqual(everyRow(['A|1|234.56|100|', 'B|22|000|7|'], [3]), { extra: 1 });
  // 只要有一行不像，就是行末多写了逗号。
  assert.equal(everyRow(['A|1|234.56|USD|', 'B|100|USD||']), null);
  // 小数逗号只看要当数字用的列：别的列里相邻两个短数字很常见。
  assert.equal(everyRow(['7|12|USD|x|', '8|34|USD|x|'], [2]), null);
});

test('列数对得上、但金额后面紧跟着像被拆开的数字：只计数并记下第一处；小数逗号要每一行都像才算', () => {
  // 行末的空列省略了：A,"1,234.56",USD 少写引号后正好 4 列。
  assert.deepEqual(inspect(4, ['B|100|USD|x', 'A|1|234.56|USD', 'C|1|234|567.00']), { misaligned: null, suspected: { rowCount: 2, rowIndex: 3 } });
  assert.deepEqual(inspect(4, ['A|1234|56|USD', 'B|0|00|USD']), { misaligned: null, suspected: { rowCount: 2, rowIndex: 2 } });
  assert.deepEqual(inspect(4, ['A|1234|56|USD', 'B|100|USD|x']), clean);
  assert.deepEqual(inspect(4, ['A|0|00|USD', 'B|0|00|USD']), clean, '全是 0 的看不出来，拆不拆开都是 0');
  // 不当数字用的列不提示；没有数字列时不提示。
  assert.deepEqual(inspect(4, ['A|1|234.56|USD'], [3]), clean);
  assert.deepEqual(inspect(4, ['A|1|234.56|USD'], []), clean);
  // 负数、括号、末尾的负号与借贷标记都认得出来；0 与编号不算。
  for (const line of ['A|-1|234.56|USD', 'A|(1|234.56)|USD', 'A|1|234.56-|USD', 'A|1|234.56CR|USD', 'A|USD 1|234.56|x']) {
    assert.equal(inspect(4, [line]).suspected.rowCount, line.includes('USD 1') ? 0 : 1, line);
  }
  for (const line of ['A|0|234|USD', 'A|1|2345|USD', 'A|1.5|234|USD', 'A|1|USD|x', 'A|1||234']) {
    assert.equal(inspect(4, [line]).suspected.rowCount, 0, line);
  }
});
