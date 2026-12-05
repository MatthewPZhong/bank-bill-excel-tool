'use strict';

// 增量 CSV 解析与整文件解析（readers.js parseCsvText）的差分测试：同一文本无论怎么切分，逐行结果必须相同。
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCsvText } = require('../../../src/backend/file-service/readers');
const { createCsvRowParser, lastAsciiBoundary } = require('../../../src/backend/file-service/csv-row-parser');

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

test('在最后一个 ASCII 字节后切开分别解码，与整段解码相同（含 GBK 等无法按 UTF-8 解码的字节）', () => {
  const buffers = [
    Buffer.from('币种,金额\r\n人民币,1\r\n', 'utf8'),
    Buffer.concat([Buffer.from('a,'), Buffer.from([0xB1, 0xD2, 0xD6, 0xD6]), Buffer.from(',b\n'), Buffer.from([0xE4, 0xB8]), Buffer.from('x')]),
    Buffer.from([0xE4, 0xB8, 0xAD, 0xE6, 0x96]),
    Buffer.from('纯多字节没有任何单字节字符', 'utf8')
  ];
  for (const buffer of buffers) {
    const whole = buffer.toString('utf8');
    for (let chunk = 1; chunk <= buffer.length; chunk += 1) {
      let text = '';
      let carry = Buffer.alloc(0);
      for (let from = 0; from < buffer.length; from += chunk) {
        const data = Buffer.concat([carry, buffer.subarray(from, from + chunk)]);
        const cut = lastAsciiBoundary(data);
        text += data.subarray(0, cut).toString('utf8');
        carry = data.subarray(cut);
      }
      text += carry.toString('utf8');
      assert.equal(text, whole, `块长 ${chunk}`);
    }
  }
  assert.equal(lastAsciiBoundary(Buffer.from([0xE4, 0xB8, 0xAD])), 0);
  assert.equal(lastAsciiBoundary(Buffer.from('ab')), 2);
  // floor 之前的字节已知不含 ASCII，不再扫描：只在 [floor, end) 里找。
  const mixed = Buffer.from([0xE4, 0xB8, 0xAD, 0x2C, 0xE6, 0x96, 0x87]);
  assert.equal(lastAsciiBoundary(mixed, mixed.length, 3), 4);
  assert.equal(lastAsciiBoundary(mixed, mixed.length, 4), 0);
  assert.equal(lastAsciiBoundary(mixed, 3, 0), 0);
});
