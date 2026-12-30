'use strict';

// scanXlsxSheet 的行 / 单元格快路径只是逐事件路径的提速：同一工作表、任意切块方式下，
// 开启与关闭快路径（内部选项 fastPath: false）得到的行模型、汇总与首个错误必须完全一致。
// rowCallbackLimit 只限定 onRow 次数，不改变解析、校验与计数。

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { scanXlsxSheet } = require('../../../../src/backend/xlsx/xlsx-sheet-scanner');
const { SourceStyleRegistry } = require('../../../../src/backend/xlsx/style-registry');
const { StrictXmlTokenizer } = require('../../../../src/backend/xlsx/strict-xml-tokenizer');

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

function registry() {
  const r = new SourceStyleRegistry('fast-path-test');
  r.bindXf(0, {});
  r.bindXf(1, { numFmt: '#,##0.00' });
  r.bindXf(2, { numFmt: 'yyyy-mm-dd', font: { bold: true } });
  return r;
}

async function scan(xml, { chunkSize, fastPath = true, rowCallbackLimit, onCellLexical, ...hooks } = {}) {
  const bytes = Buffer.from(xml, 'utf8');
  const chunks = [];
  for (let index = 0; index < bytes.length; index += chunkSize) chunks.push(bytes.subarray(index, index + chunkSize));
  const rows = [];
  try {
    const summary = await scanXlsxSheet({
      zip: { openReadStream(_entry, callback) { callback(null, Readable.from(chunks)); } },
      sheetEntry: { fileName: 'xl/worksheets/sheet1.xml' },
      sheet: { name: 'S', sheetIndex: 0, state: 'visible' },
      sourceFile: 'fixture.xlsx',
      sourceRegistry: registry(),
      sharedStrings: ['甲', ' 乙 ', ''],
      onRow: (row) => rows.push(row),
      ...(fastPath ? {} : { fastPath: false }),
      ...(rowCallbackLimit ? { rowCallbackLimit } : {}),
      ...(onCellLexical ? { onCellLexical } : {}),
      ...hooks
    });
    return { summary, rows };
  } catch (error) {
    return { rows: rows.length, error: { name: error.name, code: error.code, message: error.message, context: error.context } };
  }
}

function sheet(rowsXml, { root = `<worksheet xmlns="${NS}" xmlns:x14ac="urn:x14ac">`, close = '</worksheet>' } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>${root}<cols><col min="1" max="2" width="9" style="1"/></cols>` +
    `<sheetData>${rowsXml}</sheetData>${close}`;
}

async function assertSameWithAndWithoutFastPath(xml, label) {
  for (const chunkSize of [1, 3, 7, 64, Number.MAX_SAFE_INTEGER]) {
    const fast = await scan(xml, { chunkSize });
    const slow = await scan(xml, { chunkSize, fastPath: false });
    assert.deepEqual(fast, slow, `${label} / chunk ${chunkSize}`);
  }
}

const CASES = [
  // 常见形态：共享字符串、数值、样式、自闭合、乱序、缺省坐标、单引号、多空白
  '<row r="1" spans="1:3" x14ac:dyDescent="0.25"><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"><v>3134.16</v></c><c r="C1" s="2"/></row>' +
    '<row r="2"><c r="C2" t="str"><v>文本_x000D_</v></c><c r="A2"><v>-0.5</v></c><c t="b"><v>1</v></c></row>' +
    "<row r='4' ht=\"15.75\" customHeight=\"1\">\n  <c\tr='a4'  s=\"1\" ><v>00012</v></c>\n</row>",
  '<row><c><v>1</v></c><c><v>2</v></c></row><row s="2" customFormat="1"><c r="B2"><v>1e3</v></c><c r="D2" t="e"><v>#N/A</v></c></row>',
  '<row r="1"><c r="A1" t="d"><v>2026-01-02T03:04:05</v></c><c r="B1" t="n"/><c r="C1" t="str"><v></v></c></row>',
  // 需要回退或报错的近邻形态
  '<row r="1"><c r="A1" t="s"><v>9</v></c></row>',
  '<row r="1"><c r="A1"><v>a&amp;b</v></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><v>x</v></c></row>',
  '<row r="1"><c r="A2"><v>1</v></c></row>',
  '<row r="1"><c r="A1"><v>1</v></c><c r="A1"><v>2</v></c></row>',
  '<row r="1"><c R="A1"><v>1</v></c></row>',
  '<row r="1"><c r="A1" r="B1"><v>1</v></c></row>',
  '<row r="1"><c r="A1" s="9"><v>1</v></c></row>',
  '<row r="1"><c r="ß1"><v>1</v></c></row>',
  '<row r="1"><c r="A1"><v><![CDATA[1]]></v></c></row>',
  '<row r="1"><c r="A1"><f>B1</f><v>1</v></c></row>',
  '<row r="1"><c r="A1"><v>1</v></c ></row>',
  '<row r="1"><c r="A1"r="B1"><v>1</v></c></row>',
  `<row r="1"><c r="A1"><v>${'x'.repeat(5000)}</v></c></row>`,
  '<row r="1" R="1"><c r="A1"><v>1</v></c></row>',
  '<row r="1" customformat="1"><c r="A1"><v>1</v></c></row>',
  '<row r="1" z:foo="1"><c r="A1"><v>1</v></c></row>',
  '<row r="1" r="2"><c r="A2"><v>1</v></c></row>',
  `<row r="1" xmlns="${NS}"><c r="A1"><v>1</v></c></row>`,
  '<row r="1" xmlns="urn:other"><c r="A1"><v>1</v></c></row>',
  '<row r="2"><c r="A2"><v>1</v></c></row><row r="1"><c r="A1"><v>1</v></c></row>',
  '<row r="1"><c r="A1"><v>1</v></c><row r="2"></row></row>',
  '<row r="1"/><row r="2"><c r="XFD2"><v>1</v></c><c><v>2</v></c></row>',
  // 内联文字：普通写法、保留空白、空文本、转义、无坐标与后续单元格
  '<row r="1"><c r="A1" t="inlineStr"><is><t>订单 0001</t></is></c><c r="B1" s="1" t="inlineStr"><is><t xml:space="preserve"> 首尾空格 \n换行\t制表 </t></is></c>' +
    '<c t="inlineStr"><is><t></t></is></c><c r="D1" t="inlineStr"><is><t>_x0041_a_b_x000D__</t></is></c><c r="E1"><v>5</v></c></row>' +
    "<row r='2'><c t='inlineStr' r='A2'><is><t>😀 Zürich</t></is></c><c r='B2' t='inlineStr'><is><t>]]> \r\n</t></is></c></row>",
  // 内联文字的近邻形态：须回退或报错
  '<row r="1"><c r="A1" t="inlineStr"><is><t>a&amp;b&#65;</t></is></c><c r="B1" t="inlineStr"><is><t><![CDATA[x<y]]></t></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t>甲</t><phoneticPr fontId="1"/></is></c><c r="B1" t="inlineStr"><is><r><t>富</t></r><r><t>文本</t></r></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t>甲</t><t>乙</t></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t>甲</t></is><is><t>乙</t></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t>甲</t></is><v>1</v></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t/></is></c><c r="B1" t="inlineStr"><is/></c><c r="C1" t="inlineStr"></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is> <t>甲</t>\n</is> </c><c r="B1" t="inlineStr"><is ><t >乙</t ></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t xml:space=\'preserve\'> 甲 </t></is></c><c r="B1" t="inlineStr"><is><t xml:space="default"> 乙 </t></is></c></row>',
  '<row r="1"><c r="A1" t="s"><is><t>甲</t></is></c></row>',
  '<row r="1"><c r="A1"><is><t>甲</t></is></c></row>',
  '<row r="1"><c r="A1" t="inlinestr"><is><t>甲</t></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><T>甲</T></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><IS><t>甲</t></IS></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t xml:SPACE="preserve">甲</t></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t z:space="preserve">甲</t></is></c></row>',
  `<row r="1"><c r="A1" t="inlineStr"><is xmlns="${NS}"><t>甲</t></is></c></row>`,
  '<row r="1"><c r="A1" t="inlineStr"><is><t xmlns="urn:other">甲</t></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t>_xD800_</t></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t>\uFFFE</t></is></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t>甲</is></t></c></row>',
  '<row r="1"><c r="A1" t="inlineStr"><is><t>甲<b>乙</b></t></is></c></row>',
  '<row r="1"><c r="B1" t="inlineStr"><is><t>甲</t></is></c><c r="B1" t="inlineStr"><is><t>乙</t></is></c></row>',
  '<row r="1"><c r="A1" s="9" t="inlineStr"><is><t>甲</t></is></c></row>',
  `<row r="1"><c r="A1" t="inlineStr"><is><t>${'长'.repeat(4096)}</t></is></c><c r="B1" t="inlineStr"><is><t>${'长'.repeat(4097)}</t></is></c></row>`,
  `<row r="1"><c r="A1" t="inlineStr"><is><t>${'x'.repeat(32768)}</t></is></c></row>`
];

test('快路径开启 / 关闭对常见与近邻形态的结果一致（含任意切块）', async () => {
  for (let index = 0; index < CASES.length; index += 1) {
    await assertSameWithAndWithoutFastPath(sheet(CASES[index]), `case ${index}`);
  }
  await assertSameWithAndWithoutFastPath(
    `<x:worksheet xmlns:x="${NS}"><x:sheetData><x:row r="1"><x:c r="A1"><x:v>1</x:v></x:c></x:row>` +
      '</x:sheetData></x:worksheet>',
    'prefixed'
  );
  await assertSameWithAndWithoutFastPath(sheet('<row r="1"><c r="A1" t="inlineStr"><is><t>截断'), 'truncated');
});

test('内联文字的普通写法走快路径，取值与原文一致', async (t) => {
  const inline = '<c r="A1" t="inlineStr"><is><t>订单 0001</t></is></c>' +
    '<c r="B1" t="inlineStr"><is><t xml:space="preserve"> 保留空白 </t></is></c><c r="C1" t="inlineStr"><is><t>_x0041_</t></is></c>';
  // 逐事件路径每遇到一个标签就调用一次 _markup；快路径整格跳过。
  const { _markup } = StrictXmlTokenizer.prototype;
  let tags = 0;
  t.mock.method(StrictXmlTokenizer.prototype, '_markup', function (position) { tags += 1; return _markup.call(this, position); });
  const counted = async (cells, options) => {
    tags = 0;
    const { rows } = await scan(sheet(`<row r="1">${cells}</row>`), { chunkSize: Number.MAX_SAFE_INTEGER, ...options });
    return { tags, cells: rows[0].cells };
  };
  const empty = await counted('');
  const fast = await counted(inline);
  const slow = await counted(inline, { fastPath: false });
  assert.deepEqual(fast.cells.map((cell) => [cell.cellType, cell.rawLexicalValue, cell.decodedSemanticValue]),
    [['text', '订单 0001', '订单 0001'], ['text', ' 保留空白 ', ' 保留空白 '], ['text', 'A', 'A']]);
  assert.equal(fast.tags, empty.tags, '普通写法不产生逐个标签的解析');
  assert.equal(slow.tags, empty.tags + 1 + 3 * 6, '关闭快路径时行开标签与每个单元格的 6 个标签都逐个解析');
  assert.deepEqual(fast.cells, slow.cells);
});

test('快路径开启 / 关闭对固定种子随机工作表的结果一致', async () => {
  let seed = 20261110;
  const random = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const pick = (items) => items[Math.floor(random() * items.length)];
  for (let iteration = 0; iteration < 150; iteration += 1) {
    let rowsXml = '';
    let rowIndex = 0;
    for (let r = 0, rows = 1 + Math.floor(random() * 4); r < rows; r += 1) {
      rowIndex += 1 + (random() < 0.2 ? 1 : 0);
      rowsXml += `<row r="${rowIndex}"${pick(['', ' spans="1:4"', ' s="2" customFormat="1"', ' ht="20" customHeight="1"', ' hidden="1"'])}>`;
      for (let c = 0, cells = Math.floor(random() * 5); c < cells; c += 1) {
        const ref = `${String.fromCharCode(65 + c)}${rowIndex}`;
        rowsXml += pick([
          `<c r="${ref}" t="s"><v>${pick(['0', '1', '2', '3'])}</v></c>`,
          `<c r="${ref}" s="${pick(['0', '1', '2', '5'])}"><v>${pick(['46023', '3134.16', '-0.5', '1E-7', '123456789012345678', 'x'])}</v></c>`,
          `<c r="${ref}" t="str"><v>${pick(['abc', '中文', '_x0041_', ''])}</v></c>`,
          `<c r="${ref}" s="1"/>`,
          `<c r="${ref}" t="inlineStr"><is><t${pick(['', '', ' xml:space="preserve"', " xml:space='preserve'", ' '])}>${pick(['abc', ' 中文 ', '_x0041_', '', 'a&lt;b', '_xDC00_', '😀'])}</t></is></c>`,
          `<c r="${ref}" t="${pick(['inlineStr', 'inlineStr', 's', 'str'])}"><is>${pick(['<t>甲</t>', '<r><t>甲</t></r>', '<t>甲</t><t>乙</t>', '<t/>', ''])}</is></c>`,
          `<c r="${ref}" t="${pick(['b', 'e', 'd'])}"><v>${pick(['1', '#N/A', '2026-01-02'])}</v></c>`
        ]);
      }
      rowsXml += '</row>';
    }
    const xml = sheet(rowsXml);
    const chunkSize = pick([1, 2, 5, 16, 1000]);
    const fast = await scan(xml, { chunkSize });
    const slow = await scan(xml, { chunkSize, fastPath: false });
    assert.deepEqual(fast, slow, `iteration ${iteration}: ${xml}`);
  }
});

test('rowCallbackLimit 只限定 onRow 次数，后续行照常校验、计数并报错', async () => {
  const xml = sheet('<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2"><v>1</v></c></row>' +
    '<row r="3"><c r="A3"><v>2</v></c><c r="B3"><v>3</v></c></row>');
  const full = await scan(xml, { chunkSize: 7 });
  const limited = await scan(xml, { chunkSize: 7, rowCallbackLimit: 1 });
  assert.deepEqual(limited.summary, full.summary);
  assert.equal(full.rows.length, 3);
  assert.deepEqual(limited.rows, full.rows.slice(0, 1));

  const broken = sheet('<row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>7</v></c></row>');
  const brokenFull = await scan(broken, { chunkSize: 5 });
  const brokenLimited = await scan(broken, { chunkSize: 5, rowCallbackLimit: 1 });
  assert.deepEqual(brokenLimited.error, brokenFull.error);
  assert.equal(brokenLimited.error.message, '共享字符串索引越界或无效，无法安全读取单元格');

  await assert.rejects(scanXlsxSheet({ rowCallbackLimit: 0 }), TypeError);
});

test('onSourceBytes 按先后交出全部原文，每段一次，不论给不给 afterBatch；结果不变', async () => {
  const xml = sheet(Array.from({ length: 60 }, (_item, index) => `<row r="${index + 1}"><c r="A${index + 1}" t="str"><v>文字${index}</v></c></row>`).join(''));
  const expected = await scan(xml, { chunkSize: 1500 });
  for (const hooks of [{}, { afterBatch: () => {} }]) {
    const pieces = [];
    const actual = await scan(xml, { chunkSize: 1500, ...hooks, onSourceBytes: (bytes) => { pieces.push(Buffer.from(bytes)); } });
    assert.deepEqual(actual, expected);
    assert.equal(pieces.length, Math.ceil(Buffer.byteLength(xml) / 1500));
    assert.equal(Buffer.concat(pieces).toString('utf8'), xml);
  }
});

test('生效样式缓存按实际样式引用去重，不随行 / 单元格 XF 组合增长', async () => {
  const sourceRegistry = new SourceStyleRegistry('style-cache-test');
  // 21 个 XF 内容相同，注册表去重后只有一个实际样式引用
  for (let xf = 0; xf <= 20; xf += 1) sourceRegistry.bindXf(xf, { numFmt: '0.00' });
  let compoundRefCalls = 0;
  const compoundRef = sourceRegistry.compoundRef.bind(sourceRegistry);
  sourceRegistry.compoundRef = (styleRef) => {
    compoundRefCalls += 1;
    return compoundRef(styleRef);
  };
  let rowsXml = '';
  for (let r = 1; r <= 40; r += 1) {
    rowsXml += `<row r="${r}" s="${1 + (r % 20)}" customFormat="1">`;
    for (let c = 0; c < 20; c += 1) rowsXml += `<c r="${String.fromCharCode(65 + c)}${r}" s="${1 + ((r + c) % 20)}"><v>${c}</v></c>`;
    rowsXml += '</row>';
  }
  const rows = [];
  await scanXlsxSheet({
    zip: { openReadStream(_entry, callback) { callback(null, Readable.from([Buffer.from(sheet(rowsXml))])); } },
    sheetEntry: { fileName: 'xl/worksheets/sheet1.xml' },
    sheet: { name: 'S', sheetIndex: 0, state: 'visible' },
    sourceFile: 'fixture.xlsx',
    sourceRegistry,
    onRow: (row) => rows.push(row)
  });
  assert.equal(rows.length, 40);
  assert.ok(rows.every((row) => row.cells.every((cell) => cell.sourceFormat === '0.00')));
  // 400 种行 × 单元格 XF 组合只对应 1 个实际样式；单元格与行各解析一次（列样式 XF 1 另计一次以内）
  assert.ok(compoundRefCalls <= 3, `compoundRef 调用 ${compoundRefCalls} 次`);
});
