'use strict';

// 工作表按行切块：各块分头解析的结果要与整张表解析的相同；不常见的写法要认得出来，不能切错。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { SHEET_DATA_CLOSING, SheetChunker } = require('../../../../src/backend/xlsx/sheet-chunker');
const { scanXlsxSheet } = require('../../../../src/backend/xlsx/xlsx-sheet-scanner');
const { openZipEntryReadStream } = require('../../../../src/backend/xlsx/zip-reader');
const { openToolboxXlsxPass } = require('../../../../src/backend/toolbox-format/xlsx-pass');
const { createRandom, writeRandomWorkbook } = require('../../../helpers/table-file-parity');

// 把内容随机拆成大小不一的几段，模拟解压流。
async function* inPieces(bytes, random, largest = 5000) {
  for (let offset = 0; offset < bytes.length;) {
    const size = 1 + random.int(largest);
    yield bytes.subarray(offset, offset + size);
    offset += size;
  }
}

async function chunksOf(source, options) {
  const chunker = new SheetChunker(source, options);
  const prefix = await chunker.readPrefix();
  const chunks = [];
  for (let chunk = await chunker.nextRows(); chunk; chunk = await chunker.nextRows()) chunks.push(chunk);
  const rest = [];
  for await (const bytes of chunker.rest()) rest.push(bytes);
  return { prefix, chunks, rest: Buffer.concat(rest), checksum: chunker.checksum };
}

async function readEntry(zip, entry) {
  const stream = await new Promise((resolve, reject) => openZipEntryReadStream(zip, entry, (error, value) => (error ? reject(error) : resolve(value))));
  const parts = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts);
}

test('随机位置切块后分头解析，行与整张表解析的完全相同，首尾相接就是原来的内容', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-chunker-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const random = createRandom(20261229);
  const file = await writeRandomWorkbook(path.join(directory, 'a.xlsx'), random, [{ name: 'S1', rows: 700 }, { name: 'S2', rows: 90, leadingBlankRows: 4 }]);
  const pass = await openToolboxXlsxPass(file);
  t.after(() => pass.close());
  let chunkTotal = 0;
  for (const sheet of pass.sheets) {
    const bytes = await readEntry(pass.zip, pass.entries.get(sheet.entryPath));
    const whole = [];
    const summary = await pass.scanSheet(sheet, { onRow: (row) => whole.push(row) });
    for (const [targetBytes, largestPiece] of [[300, 300], [5000, 5000], [5000, 200000], [40000, 5000], [4 * 1024 * 1024, 5000]]) {
      const { prefix, chunks, rest, checksum } = await chunksOf(inPieces(bytes, random, largestPiece), { targetBytes });
      assert.equal(checksum, pass.entries.get(sheet.entryPath).crc32, '读过的内容与文件目录里记的校验值相同');
      for (const chunk of chunks) assert.ok(chunk.bytes.length <= targetBytes || chunk.bytes.toString().match(/<row\s/g).length === 1, '每块不超过目标大小，除非一行就有这么长');
      assert.ok(Buffer.concat([prefix, ...chunks.map((chunk) => chunk.bytes), rest]).equals(bytes));
      assert.equal(new Set(chunks.map((chunk) => chunk.bytes.buffer)).size, chunks.length, '每块独占自己的内存');
      chunkTotal += chunks.length;
      const scan = async (parts, onRow) => scanXlsxSheet({
        zip: { openReadStream: (_entry, callback) => callback(null, Readable.from(parts, { objectMode: false })) },
        sheetEntry: {}, sheet, sourceFile: file, sourceRegistry: pass.sourceRegistry, sharedStrings: pass.sharedStrings, themeColors: pass.themeColors, onRow
      });
      const rows = [];
      let cells = 0;
      for (const [index, chunk] of chunks.entries()) {
        const from = rows.length;
        const { explicitCellCount } = await scan([prefix, chunk.bytes, SHEET_DATA_CLOSING], (row) => rows.push(row));
        cells += explicitCellCount;
        assert.equal(chunk.firstRow, index === 0 ? null : rows[from].rowIndex);
      }
      assert.deepEqual(rows, whole);
      assert.equal(cells, summary.explicitCellCount);
      // 行以外的结构单独扫描一遍。
      const structure = await scan([prefix, rest], () => assert.fail('不应有行'));
      assert.equal(structure.rowCount, 0);
      assert.equal(structure.sheetMeta.columns.length, summary.sheetMeta.columns.length);
    }
  }
  assert.ok(chunkTotal > 500, `切出 ${chunkTotal} 块`);
});

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\r\n';
const row = (index, body = '<c><v>1</v></c>') => `<row r="${index}">${body}</row>`;
const worksheet = (rows, { declaration = DECLARATION, head = '', open = '<sheetData>', close = '</sheetData>', tail = '' } = {}) =>
  `${declaration}<worksheet>${head}${open}${rows}${close}${tail}</worksheet>`;
const manyRows = Array.from({ length: 50 }, (_item, index) => row(index + 1)).join('');

test('常见写法的变化都能切：没有声明、带 BOM、属性前后有空白、自结束的行、没有行', async () => {
  const random = createRandom(7);
  const samples = [
    [worksheet(manyRows, { declaration: '' }), 50],
    [`\ufeff${worksheet(manyRows)}`, 50],
    [worksheet(manyRows, { declaration: "<?xml version='1.0' encoding='utf8'?>" }), 50],
    [worksheet(manyRows, { open: '<sheetData >', close: '</sheetData >' }), 50],
    [worksheet(Array.from({ length: 60 }, (_item, index) => `<row\n r = '${index * 2 + 1}' ht="3"/>`).join('\n')), 60],
    [worksheet(Array.from({ length: 60 }, (_item, index) => `<row spans="1:2" r="${index + 1}"><c t="str"><v>&lt;row r="9"&gt; 100% ! ?</v></c></row>`).join('')), 60],
    [worksheet('', { tail: '<mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>' }), 0]
  ];
  for (const [xml, count] of samples) {
    const bytes = Buffer.from(xml);
    const { prefix, chunks, rest } = await chunksOf(inPieces(bytes, random, 90), { targetBytes: 200 });
    assert.ok(Buffer.concat([prefix, ...chunks.map((chunk) => chunk.bytes), rest]).equals(bytes));
    assert.match(prefix.toString(), /<sheetData\s*>$/);
    assert.match(rest.toString(), /^<\/sheetData/);
    if (count > 0) assert.ok(chunks.length > 5, xml.slice(0, 80));
    else assert.equal(chunks.length, 0);
    assert.equal(chunks.reduce((total, chunk) => total + chunk.bytes.toString().match(/<row\s/g).length, 0), count);
    for (const chunk of chunks) assert.match(chunk.bytes.toString().trimEnd(), /^<row\s[^]*(?:<\/row>|\/>)$/);
    // 行号取自切口后面那一行。
    for (const chunk of chunks.slice(1)) assert.equal(chunk.firstRow, Number(/\sr\s*=\s*["'](\d+)/.exec(chunk.bytes.toString())[1]));
  }
});

test('不常见的写法一律认出来，不切', async () => {
  const random = createRandom(11);
  const withNoise = (noise) => worksheet(manyRows.replace(row(30), `${row(30)}${noise}`));
  const samples = [
    ['行之间有注释', withNoise('<!-- <row r="99"> -->'), /注释/],
    ['单元格里有 CDATA', worksheet(manyRows.replace(row(30), row(30, '<c><v><![CDATA[</row><row r="31">]]></v></c>'))), /注释/],
    ['行之间有处理指令', withNoise('<?keep <row r="9">?>'), /注释/],
    ['开头有注释', worksheet(manyRows, { head: '<!-- <sheetData> -->' }), /注释/],
    ['开头有处理指令', worksheet(manyRows, { head: '<?x ?>' }), /注释/],
    ['带实体声明', worksheet(manyRows, { declaration: `${DECLARATION}<!DOCTYPE worksheet>` }), /注释/],
    // 「<」后面有空白的，解析器照样认。
    ['注释的「<」后面有空白', withNoise('< \r\n\t!-- <row r="99"> -->'), /注释/],
    ['处理指令的「<」后面有空白', withNoise('< ?keep <row r="9">?>'), /注释/],
    ['开头的注释，「<」后面有空白', worksheet(manyRows, { head: '< !-- <sheetData> -->' }), /注释/],
    ['后面的行没写行号', worksheet(`${row(1)}${'<row><c><v>1</v></c></row>'.repeat(40)}`), /行号/],
    // 停在某个属性中间的话，后面的行会整块整块地并进那个属性。
    ['开头的标签里有「>」', worksheet(manyRows, { open: "<sheetData x='>'>" }), /不常见/],
    ['标签写在属性里', worksheet(manyRows, { head: '<cols><col x="<sheetData>"/></cols>' }), /不常见/],
    ['sheetData 不在 worksheet 下面', worksheet(manyRows, { head: '<x>', tail: '</x>' }), /不常见/],
    ['标签带前缀', `<x:worksheet><x:sheetData>${manyRows.replaceAll('<row', '<x:row')}</x:sheetData></x:worksheet>`, /不常见/],
    ['行带前缀', worksheet(manyRows.repeat(3).replaceAll('<row', '<x:row').replaceAll('</row', '</x:row')), /特别长/],
    ['不是 UTF-8', worksheet(manyRows, { declaration: '<?xml version="1.0" encoding="gb2312"?>' }), /UTF-8/],
    ['开头特别长', worksheet(manyRows, { head: `<cols>${'<col min="1" max="1" width="9"/>'.repeat(20000)}</cols>` }), /不常见/],
    ['一行特别长', worksheet(`${row(1)}${row(2, '<c><v>1</v></c>'.repeat(1000))}${row(3)}`), /特别长/]
  ];
  for (const [label, xml, reason] of samples) {
    await assert.rejects(chunksOf(inPieces(Buffer.from(xml), random, 90), { targetBytes: 200, maxGapBytes: 4000 }),
      (error) => error.code === 'XLSX_SHEET_NOT_SPLITTABLE' && reason.test(error.message), label);
  }
  const utf16 = Buffer.from(`\ufeff${worksheet(manyRows, { declaration: '<?xml version="1.0" encoding="UTF-16"?>' })}`, 'utf16le');
  await assert.rejects(chunksOf(inPieces(utf16, random), { targetBytes: 200 }), { code: 'XLSX_SHEET_NOT_SPLITTABLE' });
});

test('超过 65536 个字符的属性认得出来，不论落在哪一段：开头、行里、结尾；普通内容里双引号隔得再远也在界限之内', async () => {
  const random = createRandom(17);
  const list = (length) => 'A1 '.repeat(length).slice(0, length);
  const formatting = (length) => `<conditionalFormatting sqref="${list(length)}"/>`;
  const places = {
    开头: (length) => worksheet(manyRows, { head: `<sheetPr codeName="${list(length)}"/>` }),
    行里: (length) => worksheet(manyRows.replace('<row r="30">', `<row r="30" spans="${list(length)}">`)),
    结尾: (length) => worksheet(manyRows, { tail: formatting(length) }),
    结尾的第二处: (length) => worksheet(manyRows, { tail: `${formatting(60000)}${formatting(length)}` })
  };
  for (const [label, build] of Object.entries(places)) {
    for (const largestPiece of [700, 200000]) {
      const read = (length) => chunksOf(inPieces(Buffer.from(build(length)), random, largestPiece), { targetBytes: 200 });
      const { prefix, chunks, rest } = await read(65536);
      assert.equal(Buffer.concat([prefix, ...chunks.map((chunk) => chunk.bytes), rest]).toString(), build(65536));
      await assert.rejects(read(65537), (error) => error.code === 'XLSX_SHEET_NOT_SPLITTABLE' && /特别长的内容/.test(error.message), label);
    }
  }
});

test('单引号括着的属性同样认得出来：少写一个引号时，后面许多行会被并进一个属性，行数却照样对得上', async () => {
  const random = createRandom(19);
  // 括在里面的是别的单元格，带着双引号，按双引号查不出来。
  const swallowed = (length) => `${'<c r="A1"/>'.repeat(length).slice(0, length - 1)} `;
  const places = {
    开头: (value) => worksheet(manyRows, { head: `<sheetPr codeName='${value}'/>` }),
    行里: (value) => worksheet(manyRows.replace('<row r="30">', `<row r="30" spans='${value}'>`)),
    等号与引号之间有空白: (value) => worksheet(manyRows.replace('<row r="30">', `<row r="30" spans = \r\n\t '${value}'>`)),
    结尾: (value) => worksheet(manyRows, { tail: `<conditionalFormatting sqref='${value}'/>` })
  };
  for (const [label, build] of Object.entries(places)) {
    for (const largestPiece of [3, 700, 200000]) {
      const read = (length) => chunksOf(inPieces(Buffer.from(build(swallowed(length))), random, largestPiece), { targetBytes: 200 });
      const { prefix, chunks, rest } = await read(65536);
      assert.equal(Buffer.concat([prefix, ...chunks.map((chunk) => chunk.bytes), rest]).toString(), build(swallowed(65536)), label);
      await assert.rejects(read(65537), (error) => error.code === 'XLSX_SHEET_NOT_SPLITTABLE' && /特别长的内容/.test(error.message), `${label}，每段最多 ${largestPiece} 字节`);
    }
  }
});

test('文字与公式里的单引号不影响：不在等号后面的不算，等号后面的只要后面不远还有单引号', async () => {
  const random = createRandom(23);
  const long = '<c r="B1"><v>1</v></c>'.repeat(4000);
  const samples = {
    文字里的单引号: worksheet(`${row(1, `<c t="str"><v>l'été, it's</v></c>`)}${row(2, long)}${row(3)}`),
    公式引用别的工作表: worksheet(`${row(1, `<c><f>A1='表 1'!B1</f><v>1</v></c>`)}${row(2, long)}${row(3)}`),
    等号在上一个属性里: worksheet(`${row(1, `<c><f>A1=</f><v>'</v></c>`)}${row(2, long)}${row(3)}`)
  };
  for (const [label, xml] of Object.entries(samples)) {
    for (const largestPiece of [90, 200000]) {
      const { prefix, chunks, rest } = await chunksOf(inPieces(Buffer.from(xml), random, largestPiece), { targetBytes: 200 });
      assert.equal(Buffer.concat([prefix, ...chunks.map((chunk) => chunk.bytes), rest]).toString(), xml, label);
      assert.equal(chunks.length, 3, label);
    }
  }
});

test('空白工作表的 `<sheetData/>` 没有行可取；内容没写完整的不算不能切，报普通的错误', async () => {
  const random = createRandom(13);
  const xml = worksheet('', { open: '<sheetData />', close: '', tail: '<pageMargins left="1"/>' });
  const { prefix, chunks, rest } = await chunksOf(inPieces(Buffer.from(xml), random, 40));
  assert.deepEqual([prefix.toString(), chunks, rest.toString()], [xml.slice(0, xml.indexOf('<pageMargins')), [], '<pageMargins left="1"/></worksheet>']);
  // 读完才知道没写完整：已经够一块的照常给，剩下的不给，报错。
  const cut = new SheetChunker(inPieces(Buffer.from(`<worksheet><sheetData>${manyRows}`), random, 90), { targetBytes: 1000 });
  await cut.readPrefix();
  const taken = await cut.nextRows();
  assert.ok(manyRows.startsWith(taken.bytes.toString()) && taken.bytes.length > 900);
  await assert.rejects(cut.nextRows(), (error) => error.code === undefined && /不完整/.test(error.message));
});

test('读取中断时把原来的错误交给调用方，提前关闭会结束来源', async () => {
  const failing = (async function* source() {
    yield Buffer.from(`<worksheet><sheetData>${manyRows}`);
    throw Object.assign(new Error('解压失败'), { code: 'Z_DATA_ERROR' });
  }());
  await assert.rejects(chunksOf(failing, { targetBytes: 100000 }), { code: 'Z_DATA_ERROR' });
  let closed = false;
  const endless = (async function* source() {
    try { for (;;) yield Buffer.from(manyRows); } finally { closed = true; }
  }());
  const chunker = new SheetChunker((async function* source() { yield Buffer.from('<worksheet><sheetData>'); yield* endless; }()), { targetBytes: 300 });
  await chunker.readPrefix();
  assert.ok(await chunker.nextRows());
  await chunker.close();
  assert.equal(closed, true);
});
