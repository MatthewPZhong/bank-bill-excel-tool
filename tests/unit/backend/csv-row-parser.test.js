'use strict';

// 增量 CSV 解析与整文件解析（readers.js parseCsvText）的差分测试：同一文本无论怎么切分，逐行结果必须相同。
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCsvText } = require('../../../src/backend/file-service/readers');
const { createCsvRowParser, inspectCsvQuotes } = require('../../../src/backend/file-service/csv-row-parser');

function parseInPieces(pieces, options = {}) {
  const rows = [];
  const parser = createCsvRowParser({ ...options, onRow: (row) => rows.push(row) });
  for (const piece of pieces) parser.push(piece);
  parser.end();
  return rows;
}
function splitAt(text, points) {
  const pieces = [];
  let from = 0;
  for (const point of points) {
    pieces.push(text.slice(from, point));
    from = point;
  }
  pieces.push(text.slice(from));
  return pieces;
}

const SAMPLES = [
  '',
  'a,b,c',
  'a,b,c\n',
  'a,b\r\n1,2\r\n',
  'a,b\r1,2\r',
  'a,b\n\n\n1,2\n',
  'a,\n,\n',
  'a,b\n1,',
  '"a,1","b""q"\r\n"多行\r\n字段",x\n',
  'a"b"c,d\n',
  '"未闭合,引号\n下一行',
  'x\n""',
  '"",""\n" "," "\n',
  '币种,金额\r\n人民币,"1,000.00"\r\n美元,2\r',
  '﻿a,b\n1,2\n',
  'a\r\rb\r\n\rc',
  '"a"\r"b"\r\n"c""',
  '=“x”,\t123\t\n'
];

test('小样本穷举一处与两处切分点，结果与 parseCsvText 相同（保留空行与不保留空行两种口径）', () => {
  for (const sample of SAMPLES) {
    for (const blankrows of [false, true]) {
      const expected = Array.from(parseCsvText(sample, { blankrows }));
      assert.deepEqual(parseInPieces([sample], { blankrows }), expected, JSON.stringify(sample));
      for (let first = 0; first <= sample.length; first += 1) {
        assert.deepEqual(parseInPieces(splitAt(sample, [first]), { blankrows }), expected, `${JSON.stringify(sample)} @${first}`);
        for (let second = first; second <= sample.length; second += 1) {
          assert.deepEqual(parseInPieces(splitAt(sample, [first, second]), { blankrows }), expected,
            `${JSON.stringify(sample)} @${first},${second}`);
        }
      }
    }
  }
});

test('逐字符喂入与整段喂入结果相同', () => {
  for (const sample of SAMPLES) {
    assert.deepEqual(parseInPieces(Array.from(sample)), Array.from(parseCsvText(sample)), JSON.stringify(sample));
  }
});

test('随机文本随机块长：结果与 parseCsvText 相同', () => {
  // 固定种子的线性同余，失败时可复现
  let seed = 20261203;
  const random = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
  const alphabet = ['"', '"', ',', ',', '\r', '\n', '\r\n', 'a', '1', ' ', '中', '\t', ''];
  for (let round = 0; round < 300; round += 1) {
    let text = '';
    const length = 1 + random(120);
    for (let index = 0; index < length; index += 1) text += alphabet[random(alphabet.length)];
    const pieces = [];
    for (let from = 0; from < text.length;) {
      const size = 1 + random(9);
      pieces.push(text.slice(from, from + size));
      from += size;
    }
    for (const blankrows of [false, true]) {
      assert.deepEqual(parseInPieces(pieces, { blankrows }), Array.from(parseCsvText(text, { blankrows })),
        `round ${round}: ${JSON.stringify(text)}`);
    }
  }
});

test('记录长度上限：未结束的记录累积超过上限时在该次写入结束时回调，已结束的行不计入下一行', () => {
  const run = (pieces, maxRecordChars) => {
    const rows = [];
    const overflow = [];
    const parser = createCsvRowParser({ onRow: (row) => rows.push(row), maxRecordChars,
      onRecordTooLong: (chars) => { overflow.push(chars); throw new Error('too long'); } });
    let thrown = false;
    try {
      for (const piece of pieces) parser.push(piece);
      parser.end();
    } catch (error) {
      assert.equal(error.message, 'too long');
      thrown = true;
    }
    return { rows, overflow, thrown };
  };
  // 很多短行、每行都结束：累积量随行结束清零，不触发。
  const short = run(Array.from({ length: 50 }, () => 'a,b\r\nc,d\n'), 8);
  assert.equal(short.thrown, false);
  assert.equal(short.rows.length, 100);
  // 未闭合的引号把后面的内容都并进一个字段：跨多次写入累积，超过上限即回调。
  const open = run(['a,b\n', '1,"未闭合', '\n第二行,2\n', '第三行,3\n', '第四行,4\n'], 12);
  assert.equal(open.thrown, true);
  assert.deepEqual(open.rows, [['a', 'b']]);
  assert.equal(open.overflow.length, 1);
  assert.ok(open.overflow[0] > 12 && open.overflow[0] <= 12 + '第三行,3\n'.length, `在刚超过上限的那次写入结束时回调：${open.overflow[0]}`);
  // 留到下一块的那一个字符（块尾的 \r 或引号内的 "）不重复计数。
  const carried = run(['abcd\r', 'efgh\r', 'ijkl\r', '\n'], 5);
  assert.equal(carried.thrown, false);
  assert.deepEqual(carried.rows, [['abcd'], ['efgh'], ['ijkl']]);
  // 恰好等于上限不触发，超过一个字符触发。
  assert.equal(run(['abcde', '\nfgh\n'], 5).thrown, false);
  assert.equal(run(['abcdef', 'gh\n'], 5).thrown, true);
  assert.throws(() => createCsvRowParser({ onRow() {}, maxRecordChars: 5 }), /onRecordTooLong/);
  assert.throws(() => createCsvRowParser({ onRow() {}, maxRecordChars: 0, onRecordTooLong() {} }), TypeError);
});

test('记录长度上限不随分块位置变化：同一份文本任意切分，超限的行都被拒绝、此前的行照常交付', () => {
  const run = (text, cuts, maxRecordChars) => {
    const rows = [];
    let overflow = null;
    const parser = createCsvRowParser({ onRow: (row) => rows.push(row), maxRecordChars,
      onRecordTooLong: (chars) => { overflow = chars; throw new Error('too long'); } });
    try {
      let from = 0;
      for (const cut of [...cuts, text.length]) { parser.push(text.slice(from, cut)); from = cut; }
      parser.end();
    } catch (error) {
      assert.equal(error.message, 'too long');
    }
    return { rows, overflow };
  };
  const everySplit = (text, check) => {
    check(run(text, [], 8), '不切分');
    for (let first = 1; first < text.length; first += 1) {
      check(run(text, [first], 8), `切在 ${first}`);
      for (let second = first + 1; second < text.length; second += 4) check(run(text, [first, second], 8), `切在 ${first}、${second}`);
    }
  };
  // 第二行 12 个字符，超过上限 8：超限的字符与换行落在同一块里时也要拒绝（此前这种切法会放行）。
  for (const newline of ['\n', '\r\n', '\r']) {
    everySplit(`ab,cd${newline}0123456789ab${newline}ef${newline}`, (outcome, label) => {
      assert.deepEqual(outcome.rows, [['ab', 'cd']], `${JSON.stringify(newline)} ${label}：只交付超限之前的行`);
      assert.ok(outcome.overflow > 8 && outcome.overflow <= 12, `${JSON.stringify(newline)} ${label}：回调的字符数 ${outcome.overflow}`);
    });
    // 恰好等于上限的行（含引号与逗号共 8 个字符）在任何切法下都通过，留到下一块的字符只计一次。
    everySplit(`"ab",cde${newline}"a""b",c${newline}12345678`, (outcome, label) => {
      assert.equal(outcome.overflow, null, `${JSON.stringify(newline)} ${label}`);
      assert.deepEqual(outcome.rows, [['ab', 'cde'], ['a"b', 'c'], ['12345678']]);
    });
  }
  // 文件末尾没有换行的最后一行同样核对。
  everySplit('ab\n0123456789', (outcome, label) => {
    assert.deepEqual(outcome.rows, [['ab']], label);
    assert.ok(outcome.overflow > 8 && outcome.overflow <= 10, `${label}：${outcome.overflow}`);
  });
});

test('结束后不能继续写入；重复 end 不重复出行', () => {
  const rows = [];
  const parser = createCsvRowParser({ onRow: (row) => rows.push(row) });
  parser.push('a,b');
  parser.end();
  parser.end();
  assert.deepEqual(rows, [['a', 'b']]);
  assert.throws(() => parser.push('c'), /已结束/);
  assert.throws(() => createCsvRowParser({}), /onRow/);
});

// release/v3.2.33 审查第 1 轮 P1（资金红线）：宽松引号会把逗号、换行连同后面的行并进一格，行数与列数都看不出来。
test('严格引号：引号没关闭、或写在文字中间又夹着逗号与换行时回调；正常写法与不传回调时都不变', () => {
  const strict = (pieces, options = {}) => {
    const rows = [];
    const parser = createCsvRowParser({ ...options, onRow: (row) => rows.push(row),
      onQuoteError: (info) => { throw Object.assign(new Error('quote'), { info }); } });
    try {
      for (const piece of pieces) parser.push(piece);
      parser.end();
      return { rows };
    } catch (error) {
      if (error.message !== 'quote') throw error;
      return { rows, info: error.info };
    }
  };
  // 有歧义的：[文本, 出问题的记录（含空行，从 1 起）, 原因]
  const rejected = [
    ['a,b\n1,"x\n2,y\n', 2, 'unclosed'],
    ['a,b\n\n1,2\n3,"x', 4, 'unclosed'],
    ['a,b,c\n1,5" pipe,10\n2,6" pipe,20\n', 2, 'stray'],
    ['a,b,c,d\n5" pipe,10,6" tube,20\n', 2, 'stray'],
    ['a,b\nABC "X, LTD" PAY,10\n', 2, 'stray'],
    ['a,b,c\n1,"x,10\n2,"y,20\n3,z,30\n', 2, 'stray'],
    ['a,b\n"x" y "1,2",3\n', 2, 'stray'],
    ['a,b\n"x,y" "z",3\n', 2, 'stray'],
    ['a,b\n"" "x,y",3\n', 2, 'stray'],
    ['a,b\n1,2\n"x\ny"z,3', 3, 'stray']
  ];
  for (const [text, recordNumber, reason] of rejected) {
    assert.deepEqual(strict([text]).info, { recordNumber, reason }, JSON.stringify(text));
    for (let cut = 1; cut < text.length; cut += 1) {
      assert.deepEqual(strict(splitAt(text, [cut])).info, { recordNumber, reason }, `${JSON.stringify(text)} @${cut}`);
    }
    assert.deepEqual(strict(Array.from(text)).info, { recordNumber, reason }, `${JSON.stringify(text)} 逐字符`);
    // 出问题之前的行照常交付。
    assert.deepEqual(strict([text]).rows, Array.from(parseCsvText(text)).slice(0, strict([text]).rows.length));
  }
  // 没有歧义的：结果与原来完全相同。
  const accepted = [
    'a,b\r\n"1,234.56","多行\r\n内容"\r\n',
    'a,b\n ="00123", "1,2" \n',
    'a,b\n="1,234","x""y,z"\n',
    'a,b\nSALE 2" X",10\n',
    'a,b\n"x"y,10\n',
    'a,b\n5"" pipe,10\n',
    '"a","b"\n"",""\n"","x,y"',
    'a,b\r"1\r2",3\r'
  ];
  for (const text of accepted) {
    const expected = Array.from(parseCsvText(text));
    for (let cut = 0; cut < text.length; cut += 1) {
      assert.deepEqual(strict(splitAt(text, [cut])), { rows: expected }, `${JSON.stringify(text)} @${cut}`);
    }
    assert.deepEqual(strict(Array.from(text)), { rows: expected }, `${JSON.stringify(text)} 逐字符`);
  }
  // 整份文本的核对入口与增量解析同一套判断。
  assert.doesNotThrow(() => inspectCsvQuotes(accepted.join('\n')));
  assert.throws(() => inspectCsvQuotes(rejected[0][0]), (error) => error.code === 'CSV_QUOTE_AMBIGUOUS'
    && /^第 2 行有引号没有关闭.*请重新导出/.test(error.message));
});

test('严格引号：各行写了引号的列随行给出，与分块位置无关；整份核对入口返回的与 parseCsvText 的行一一对应', () => {
  const text = 'a,b,c\r\n"1",2,"x,y"\n\n ="00123",,"3"\r4,5 "6",7\n8,9,10';
  const expected = [[['a', 'b', 'c'], null], [['1', '2', 'x,y'], [0, 2]], [[''], null], [[' =00123', '', '3'], [0, 2]], [['4', '5 6', '7'], [1]], [['8', '9', '10'], null]];
  const read = (pieces, options) => {
    const rows = [];
    const parser = createCsvRowParser({ onRow: (...row) => rows.push(row), onQuoteError: assert.fail, ...options });
    pieces.forEach((piece) => parser.push(piece));
    parser.end();
    return rows;
  };
  for (let cut = 1; cut < text.length; cut += 1) {
    assert.deepEqual(read(splitAt(text, [cut]), { blankrows: true }), expected, `@${cut}`);
    assert.deepEqual(read(splitAt(text, [cut])), expected.filter(([row]) => row.length > 1), `@${cut}，略过空行`);
  }
  for (const blankrows of [true, false]) {
    const rows = Array.from(parseCsvText(text, { blankrows }));
    assert.deepEqual(rows.map((row, index) => [row, inspectCsvQuotes(text, { blankrows })[index]]), expected.filter(([row]) => blankrows || row.length > 1));
  }
  // 不核对引号时（工具箱）不给。
  assert.deepEqual(read([text], { onQuoteError: undefined })[1], [['1', '2', 'x,y'], null]);
});

test('严格引号：随机文本任意切分，拒绝与否及位置不变；没被拒绝的与 parseCsvText 相同', () => {
  let seed = 20261220;
  const random = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
  const alphabet = ['"', '"', ',', ',', '\r', '\n', '\r\n', 'a', '1', ' ', '=', '中'];
  const run = (pieces) => {
    const rows = [];
    const quoted = [];
    const onRow = (row, columns) => { rows.push(row); quoted.push(columns); };
    const parser = createCsvRowParser({ onRow, onQuoteError: (info) => { throw Object.assign(new Error('quote'), { info }); } });
    try { for (const piece of pieces) parser.push(piece); parser.end(); } catch (error) {
      if (error.message !== 'quote') throw error;
      return { rows, quoted, info: error.info };
    }
    return { rows, quoted, info: null };
  };
  let rejected = 0;
  for (let round = 0; round < 2000; round += 1) {
    let text = '';
    const length = 1 + random(24);
    for (let index = 0; index < length; index += 1) text += alphabet[random(alphabet.length)];
    const whole = run([text]);
    const pieces = [];
    for (let from = 0; from < text.length;) {
      const size = 1 + random(4);
      pieces.push(text.slice(from, from + size));
      from += size;
    }
    assert.deepEqual(run(pieces), whole, `round ${round}: ${JSON.stringify(text)}`);
    const lenient = Array.from(parseCsvText(text));
    if (whole.info) {
      rejected += 1;
      assert.deepEqual(whole.rows, lenient.slice(0, whole.rows.length));
    } else assert.deepEqual(whole.rows, lenient, `round ${round}: ${JSON.stringify(text)}`);
  }
  assert.ok(rejected > 200 && rejected < 1800, `两种情形都要覆盖到：${rejected}`);
});
