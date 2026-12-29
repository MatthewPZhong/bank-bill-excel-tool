'use strict';

// csv 按记录切块：引号里的换行不能当成切口；各块分头解析的结果与整份解析的相同。

const test = require('node:test');
const assert = require('node:assert/strict');
const { CsvChunker } = require('../../../../src/backend/table-file-processing/csv-chunker');
const { createCsvRowParser } = require('../../../../src/backend/file-service/csv-row-parser');
const { createRandom } = require('../../../helpers/table-file-parity');

function parse(text) {
  const rows = [];
  const parser = createCsvRowParser({ blankrows: true, onRow: (cells) => rows.push(cells) });
  parser.push(text);
  parser.end();
  return rows;
}

function chunksOf(bytes, random, targetBytes) {
  const chunker = new CsvChunker({ targetBytes });
  const chunks = [];
  for (let offset = 0; offset < bytes.length;) {
    const size = 1 + random.int(targetBytes * 3);
    chunks.push(...chunker.push(bytes.subarray(offset, offset + size)));
    offset += size;
  }
  const rest = chunker.takeRest();
  if (rest) chunks.push(rest);
  assert.equal(chunker.takeRest(), null);
  return chunks;
}

test('随机内容切块后分头解析，行与整份解析的相同', () => {
  const random = createRandom(42);
  const pieces = ['a', '12.5', '中文', '😀', ',', ',', '"', '""', '"a,b"', '"第一行\n第二行"', '"x\r\ny"', '\n', '\r\n', '\r\n', '\r', ' ', "'"];
  let chunkTotal = 0;
  let quotedBreaks = 0;
  for (let round = 0; round < 300; round += 1) {
    let text = '';
    const length = 1 + random.int(400);
    for (let index = 0; index < length; index += 1) text += random.pick(pieces);
    const bytes = Buffer.from(text);
    const chunks = chunksOf(bytes, random, 8 + random.int(120));
    assert.ok(Buffer.concat(chunks).equals(bytes));
    assert.equal(new Set(chunks.map((chunk) => chunk.buffer)).size, chunks.length, '每块独占自己的内存');
    assert.deepEqual(chunks.flatMap((chunk) => parse(chunk.toString())), parse(text));
    chunkTotal += chunks.length;
    quotedBreaks += (text.match(/"[^"]*[\r\n][^"]*"/g) || []).length;
  }
  assert.ok(chunkTotal > 3000, `切出 ${chunkTotal} 块`);
  assert.ok(quotedBreaks > 3000, `引号里的换行 ${quotedBreaks} 处`);
});

test('没有可以切开的换行时不切：引号一直没关闭、整份没有换行；攒得太长时说明，由调用方停下', () => {
  const chunker = new CsvChunker({ targetBytes: 10, maxRecordBytes: 16 });
  assert.deepEqual(chunker.push(Buffer.from('a,"b\nc\nd\ne\nf\ng\n')), []);
  assert.deepEqual([chunker.length, chunker.stuck], [15, false]);
  assert.deepEqual(chunker.push(Buffer.from('h\n')), []);
  assert.deepEqual([chunker.length, chunker.stuck], [17, true]);
  const [first] = chunker.push(Buffer.from('i",1\nj,2\n'));
  assert.equal(first.toString(), 'a,"b\nc\nd\ne\nf\ng\nh\ni",1\nj,2\n');
  assert.equal(chunker.stuck, false);
  const single = new CsvChunker({ targetBytes: 10 });
  assert.deepEqual(single.push(Buffer.from('x'.repeat(50))), []);
  assert.equal(single.takeRest().length, 50);
});
