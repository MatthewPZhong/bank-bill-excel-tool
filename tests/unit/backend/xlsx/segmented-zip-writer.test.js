'use strict';

// 分段写 ZIP：片段的拼接与校验值合并、填入先后、ZIP64，以及头字段与现用的 archiver 一致。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const archiver = require('archiver');
const { SegmentedZipWriter, combineCrc32, deflateSegment, joinSegments } = require('../../../../src/backend/xlsx/segmented-zip-writer');
const { openZipWithEntries, readEntryAsString } = require('../../../../src/backend/xlsx/zip-reader');
const { closeZip } = require('../../../../src/backend/xlsx/zip-lifecycle');

const FIXED_DATE = new Date(Date.UTC(2026, 0, 2, 3, 4, 6));

function temporaryFile(t, name = 'out.zip') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'segmented-zip-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, name);
}

async function writeZip(filePath, build, options = {}) {
  const stream = fs.createWriteStream(filePath);
  const closed = new Promise((resolve, reject) => { stream.on('close', resolve); stream.on('error', reject); });
  const zip = new SegmentedZipWriter({ stream, date: FIXED_DATE, ...options });
  await build(zip);
  zip.finalize();
  await closed;
  return zip;
}

async function readZip(filePath) {
  const { zip, entries } = await openZipWithEntries(path.basename(filePath), filePath, { rejectDuplicateEntries: true });
  try {
    const result = new Map();
    for (const [name, entry] of entries) {
      result.set(name, { text: await readEntryAsString(zip, entry), crc: entry.crc32, size: entry.uncompressedSize, compressedSize: entry.compressedSize });
    }
    return result;
  } finally {
    await closeZip(zip);
  }
}

// 中央目录各条目的定长部分，连同条目对应的本地文件头（archiver 与本写出器逐字段比较用）。
function zipHeaders(filePath) {
  const bytes = fs.readFileSync(filePath);
  const end = bytes.length - 22;
  let position = bytes.readUInt32LE(end + 16);
  const headers = [];
  for (let index = 0; index < bytes.readUInt16LE(end + 10); index += 1) {
    const nameLength = bytes.readUInt16LE(position + 28);
    const extraLength = bytes.readUInt16LE(position + 30);
    const localOffset = bytes.readUInt32LE(position + 42);
    const compressedSize = bytes.readUInt32LE(position + 20);
    const name = bytes.toString('latin1', position + 46, position + 46 + nameLength);
    const descriptor = localOffset + 30 + nameLength + compressedSize;
    headers.push({
      name,
      extraLength,
      central: bytes.subarray(position, position + 20).toString('hex'),
      size: bytes.readUInt32LE(position + 24),
      attributes: bytes.subarray(position + 32, position + 42).toString('hex'),
      local: bytes.subarray(localOffset, localOffset + 30).toString('hex'),
      descriptorSignature: bytes.readUInt32LE(descriptor),
      descriptorCrc: bytes.readUInt32LE(descriptor + 4),
      descriptorSizes: [bytes.readUInt32LE(descriptor + 8) === compressedSize, bytes.readUInt32LE(descriptor + 12)]
    });
    position += 46 + nameLength + extraLength;
  }
  assert.equal(position, end);
  return headers;
}

test('两段的 CRC32 合并后与整段计算的相同，长度为 0 也成立', () => {
  for (let round = 0; round < 200; round += 1) {
    const content = crypto.randomBytes(crypto.randomInt(0, 5000));
    const cut = crypto.randomInt(0, content.length + 1);
    const head = content.subarray(0, cut);
    const tail = content.subarray(cut);
    assert.equal(combineCrc32(zlib.crc32(head), zlib.crc32(tail), tail.length), zlib.crc32(content));
  }
  // 超过 2^32 字节的长度：后一段是 N 个零字节时，合并两次一半的长度应得到同样的结果。
  const zeros = (length) => {
    let crc = 0;
    let done = 0;
    for (let bit = Math.floor(Math.log2(length)); bit >= 0; bit -= 1) {
      crc = combineCrc32(crc, crc, done);
      done *= 2;
      if (Math.floor(length / 2 ** bit) % 2 === 1) { crc = combineCrc32(crc, zlib.crc32(Buffer.alloc(1)), 1); done += 1; }
    }
    return crc;
  };
  assert.equal(zeros(100000), zlib.crc32(Buffer.alloc(100000)));
  const length = 5 * 2 ** 32 + 12345;
  assert.equal(combineCrc32(zeros(length), zeros(length), length), zeros(length * 2));
});

test('片段乱序填入，写出的内容仍按占位的先后；没压缩的小片段并进相邻的一段', async (t) => {
  const file = temporaryFile(t);
  const pieces = Array.from({ length: 60 }, (_item, index) => `第 ${index} 段：${'内容'.repeat((index * 37) % 900)}\n`);
  const zip = await writeZip(file, async (writer) => {
    writer.append('<theme/>', { name: 'xl/theme/theme1.xml' });
    const first = writer.openEntry('/xl/worksheets/sheet1.xml');
    const second = writer.openEntry('xl/worksheets/sheet2.xml');
    first.write('开头');
    first.write(Buffer.from('<sheetData>'));
    const slots = pieces.map((piece, index) => ({ piece, index, slot: (index % 2 === 0 ? first : second).reserve() }));
    first.write('结尾');
    first.end();
    second.end();
    writer.append('后加的条目', { name: 'docProps/app.xml' });
    for (const { piece, index, slot } of slots.sort((left, right) => ((left.index * 31) % 60) - ((right.index * 31) % 60))) {
      const content = Buffer.from(piece, 'utf8');
      const half = Math.floor(content.length / 2);
      // 分几次压缩的（其中一段是空的）并成一个片段，与一次压缩的一样用。
      const joined = () => joinSegments([content.subarray(0, half), Buffer.alloc(0), content.subarray(half)].map((part) => deflateSegment(part)));
      slot.fill([() => ({ raw: content }), () => deflateSegment(content), joined][index % 3]());
    }
  });
  assert.equal(zip.heldBytes, 0);
  const entries = await readZip(file);
  assert.deepEqual([...entries.keys()], ['xl/theme/theme1.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'docProps/app.xml']);
  const expectedFirst = `开头<sheetData>${pieces.filter((_piece, index) => index % 2 === 0).join('')}结尾`;
  assert.equal(entries.get('xl/worksheets/sheet1.xml').text, expectedFirst);
  assert.equal(entries.get('xl/worksheets/sheet2.xml').text, pieces.filter((_piece, index) => index % 2 === 1).join(''));
  assert.equal(entries.get('docProps/app.xml').text, '后加的条目');
  for (const { text, crc, size } of entries.values()) {
    assert.equal(crc, zlib.crc32(Buffer.from(text)));
    assert.equal(size, Buffer.byteLength(text));
  }
});

test('头字段与 archiver 写出的逐字段相同（只有压缩后的大小与位置不同）', async (t) => {
  const contents = [['xl/theme/theme1.xml', '<theme>'.repeat(3000)], ['/_rels/.rels', '<r/>'], ['[Content_Types].xml', '类型'.repeat(50000)]];
  const ours = temporaryFile(t, 'ours.zip');
  await writeZip(ours, (zip) => { for (const [name, text] of contents) zip.append(text, { name }); });
  const theirs = temporaryFile(t, 'theirs.zip');
  const reference = archiver('zip');
  const stream = fs.createWriteStream(theirs);
  const closed = new Promise((resolve, reject) => { stream.on('close', resolve); reference.on('error', reject); });
  reference.pipe(stream);
  for (const [name, text] of contents) reference.append(text, { name, date: FIXED_DATE });
  await reference.finalize();
  await closed;
  assert.deepEqual(zipHeaders(ours), zipHeaders(theirs));
});

test('大小或位置超过界限时写 ZIP64 字段，读取库仍能读出同样的内容', async (t) => {
  const text = 'ZIP64 内容 '.repeat(4000);
  for (const zip64Limit of [100, 5000, 30000]) {
    const file = temporaryFile(t);
    await writeZip(file, (zip) => {
      zip.append('小条目', { name: 'a.txt' });
      const entry = zip.openEntry('b.txt');
      const content = Buffer.from(text);
      for (let offset = 0; offset < content.length; offset += 9000) entry.reserve().fill(deflateSegment(content.subarray(offset, offset + 9000)));
      entry.end();
      zip.append(text, { name: 'c.txt' });
    }, { zip64Limit });
    const entries = await readZip(file);
    assert.equal(entries.get('a.txt').text, '小条目');
    assert.equal(entries.get('b.txt').text, text);
    assert.equal(entries.get('c.txt').text, text);
    // 归档级的 ZIP64 记录只在中央目录的长度或位置超限时出现。
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])), entries.get('a.txt').compressedSize + entries.get('b.txt').compressedSize * 2 > zip64Limit);
  }
});

test('没填完就结束、重复填入、重名条目都报错；放弃之后填入的片段不再写出', async (t) => {
  const file = temporaryFile(t);
  const stream = fs.createWriteStream(file);
  const zip = new SegmentedZipWriter({ stream });
  const entry = zip.openEntry('a.xml');
  const slot = entry.reserve();
  entry.end();
  assert.throws(() => zip.finalize(), /没写完/);
  assert.throws(() => zip.openEntry('/a.xml'), /重复/);
  assert.throws(() => slot.fill({ data: Buffer.from('x') }), /校验值或长度/);
  slot.fill({ raw: Buffer.from('内容') });
  assert.throws(() => slot.fill({ raw: Buffer.from('内容') }), /重复填入/);
  const later = zip.openEntry('b.xml').reserve();
  zip.abort();
  const written = zip.offset;
  later.fill({ raw: Buffer.from('不会写出') });
  assert.equal(zip.offset, written);
  await new Promise((resolve) => { stream.on('close', resolve); stream.destroy(); });
});

test('压缩结果不带着用不到的缓冲：等着写盘的片段很多时，占用的内存与内容相当', () => {
  for (const length of [0, 100, 5000, 64 * 1024, 700 * 1024]) {
    const { data } = deflateSegment(crypto.randomBytes(length));
    assert.ok(data.buffer.byteLength <= Math.max(Buffer.poolSize, data.length * 2), `${data.length} 字节占着 ${data.buffer.byteLength} 字节`);
  }
});

test('写盘失败时等待落盘的一方立即收到该错误，结束时报的也是它，不说成条目没写完', async (t) => {
  const file = temporaryFile(t);
  const stream = fs.createWriteStream(path.join(path.dirname(file), '没有这个目录', 'x.zip'));
  const zip = new SegmentedZipWriter({ stream });
  zip.append('x'.repeat(200000), { name: 'a.xml' });
  await assert.rejects(zip.waitBelow(0), { code: 'ENOENT' });
  zip.append('之后加的写不出去', { name: 'b.xml' });
  assert.throws(() => zip.finalize(), { code: 'ENOENT' });
});

test('写入回调已经报错、文件流还没发出 error 时，等待落盘的一方同样收到该错误，不当成已经写好', async (t) => {
  const file = temporaryFile(t);
  const stream = fs.createWriteStream(file);
  const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  stream._write = (_chunk, _encoding, callback) => setImmediate(() => callback(full));
  stream._writev = (_chunks, callback) => setImmediate(() => callback(full));
  let emitted = false;
  stream.on('error', () => { emitted = true; });
  // 句柄关得慢（网络盘上常见）：关好之后才发出 error。
  const { _destroy: destroy } = stream;
  let finishClosing = null;
  stream._destroy = function slowDestroy(error, callback) { finishClosing = () => destroy.call(this, error, callback); };
  const failures = [];
  const zip = new SegmentedZipWriter({ stream, onFailure: (error) => { failures.push(error); } });
  zip.append('x'.repeat(200000), { name: 'a.xml' });
  await assert.rejects(zip.waitBelow(0), { code: 'ENOSPC' });
  await assert.rejects(zip.waitBelow(1024 ** 3), { code: 'ENOSPC' }, '之后再等也一样');
  assert.equal(emitted, false, '这时还没有发出 error');
  finishClosing();
  await new Promise((resolve) => { stream.once('close', resolve); });
  assert.equal(emitted, true);
  assert.deepEqual(failures, [full], '只通知一次');
});
