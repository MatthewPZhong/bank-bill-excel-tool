'use strict';
// 大表导入引擎 row-scanner 单元级测试（直接驱动导出的纯函数 + 列号/转义工具）。
//   四方 harness 已锁端到端 byte-for-byte；本文件补单元级语义（rowBytesToValues 行内解析 / 列号互逆 /
//   xmlUnescape），确保所有导出 API 有直接覆盖。

const { test } = require('node:test');
const assert = require('node:assert');
const { Readable } = require('node:stream');
const rs = require('../../../../src/backend/big-table-import/row-scanner');

// 把一行字符串转 Buffer
function buf(s) { return Buffer.from(s, 'utf8'); }

test.describe('big-table-import row-scanner 单元', () => {

  test('columnLetterToIndex / indexToColumnLetters 严格互逆', () => {
    const samples = [0, 1, 25, 26, 27, 51, 52, 701, 702];
    for (const i of samples) {
      assert.equal(rs.columnLetterToIndex(rs.indexToColumnLetters(i)), i, `互逆 idx=${i}`);
    }
    assert.equal(rs.indexToColumnLetters(0), 'A');
    assert.equal(rs.indexToColumnLetters(6), 'G');
    assert.equal(rs.indexToColumnLetters(28), 'AC');
    assert.equal(rs.indexToColumnLetters(29), 'AD');
    assert.equal(rs.columnLetterToIndex('AV'), 47);
  });

  test('xmlUnescape：具名实体 + 数字字符引用 + 无实体短路', () => {
    assert.equal(rs.xmlUnescape('no-entity'), 'no-entity');
    assert.equal(rs.xmlUnescape('a&amp;b&lt;c&gt;d&quot;e&apos;f'), 'a&b<c>d"e\'f');
    assert.equal(rs.xmlUnescape('&#65;&#x42;'), 'AB');
    assert.equal(rs.xmlUnescape('中&amp;文'), '中&文');
  });

  test('rowBytesToValues：全列模式（whitelist=null）逐 cell 取值', () => {
    const b = buf('<c r="A2" t="inlineStr"><is><t>2026-03-10</t></is></c>'
      + '<c r="B2"><v>123.45</v></c>'
      + '<c r="C2" t="inlineStr"><is><t>中文&amp;值</t></is></c>');
    const { values, hasAnyCellText } = rs.rowBytesToValues(b, 0, b.length, 5, [], null, false);
    assert.equal(values[0], '2026-03-10');
    assert.equal(values[1], '123.45', '无 t number 取 <v> 原文');
    assert.equal(values[2], '中文&值', 'inlineStr 实体解码');
    assert.equal(values[3], '');
    assert.equal(hasAnyCellText, true);
  });

  test('rowBytesToValues：白名单模式仅取目标列，外列恒空，hasAnyCellText 探测覆盖外列', () => {
    const b = buf('<c r="A2" t="inlineStr"><is><t>仅外列</t></is></c>'   // col 0 外（白名单 {1,3}）
      + '<c r="B2"><v>X1</v></c>'                                          // col 1 内
      + '<c r="D2"><v>X3</v></c>');                                        // col 3 内
    const wl = new Set([1, 3]);
    const { values, hasAnyCellText } = rs.rowBytesToValues(b, 0, b.length, 5, [], wl, false);
    assert.equal(values[0], '', '白名单外列恒空');
    assert.equal(values[1], 'X1');
    assert.equal(values[3], 'X3');
    assert.equal(hasAnyCellText, true, '白名单外列(col0)有值 → 探测到 → hasAnyCellText=true');
  });

  test('rowBytesToValues：仅白名单外列有值 → values 全空但 hasAnyCellText=true（退化探测）', () => {
    const b = buf('<c r="A2" t="inlineStr"><is><t>外</t></is></c>');   // col 0 外（白名单 {1,3}）
    const wl = new Set([1, 3]);
    const { values, hasAnyCellText } = rs.rowBytesToValues(b, 0, b.length, 5, [], wl, false);
    assert.equal(values.every((v) => v === ''), true, 'values 全空');
    assert.equal(hasAnyCellText, true, '探测覆盖白名单外列 → 不被误判空行');
  });

  test('rowBytesToValues：全空行（无 cell 有值）→ hasAnyCellText=false', () => {
    const b = buf('<c r="A2"><v></v></c><c r="B2" t="inlineStr"><is><t></t></is></c>');
    const { hasAnyCellText } = rs.rowBytesToValues(b, 0, b.length, 5, [], null, false);
    assert.equal(hasAnyCellText, false);
  });

  test('rowBytesToValues：表头行（isHeaderRow=true）白名单不生效，全列收集（动态数组）', () => {
    const b = buf('<c r="A1" t="inlineStr"><is><t>列0</t></is></c>'
      + '<c r="B1" t="inlineStr"><is><t>列1</t></is></c>'
      + '<c r="C1" t="inlineStr"><is><t>列2</t></is></c>');
    const wl = new Set([1]);   // 即使传白名单
    const { values } = rs.rowBytesToValues(b, 0, b.length, 2, [], wl, true);   // expectedLen=2 但表头不截断
    assert.equal(values[0], '列0');
    assert.equal(values[1], '列1');
    assert.equal(values[2], '列2', '表头行全列收集（不受 expectedLen 截断，供 validator 检测列多）');
  });

  test('rowBytesToValues：s 型查 SST + 越界/NaN → 空', () => {
    const ss = ['甲', '乙'];
    const b = buf('<c r="A2" t="s"><v>0</v></c>'    // 甲
      + '<c r="B2" t="s"><v>1</v></c>'              // 乙
      + '<c r="C2" t="s"><v>9</v></c>'              // 越界 → ''
      + '<c r="D2" t="s"><v>x</v></c>');            // NaN → ''
    const { values } = rs.rowBytesToValues(b, 0, b.length, 5, ss, null, false);
    assert.equal(values[0], '甲');
    assert.equal(values[1], '乙');
    assert.equal(values[2], '');
    assert.equal(values[3], '');
  });

  test('rowBytesToValues：同列重复 → 后者覆盖（对齐 sax）', () => {
    const b = buf('<c r="A2" t="inlineStr"><is><t>前</t></is></c>'
      + '<c r="A2" t="inlineStr"><is><t>后</t></is></c>');
    const { values } = rs.rowBytesToValues(b, 0, b.length, 5, [], null, false);
    assert.equal(values[0], '后', '同列出现两次取后者');
  });

  test('rowBytesToValues：无 r 属性 cell 跳过；自闭合 cell 取值空', () => {
    const b = buf('<c t="inlineStr"><is><t>无r</t></is></c>'   // 无 r → 跳过
      + '<c r="B2"/>'                                          // 自闭合 → ''
      + '<c r="C2"><v>有值</v></c>');
    const { values, hasAnyCellText } = rs.rowBytesToValues(b, 0, b.length, 5, [], null, false);
    assert.equal(values[1], '');
    assert.equal(values[2], '有值');
    assert.equal(hasAnyCellText, true, 'col2 有值');
  });

  test('rowBytesToValues：按需返回目标列的 OOXML 单元格类型', () => {
    const b = buf('<c r="A2" t="s"><v>0</v></c>'
      + '<c r="B2"><v>1234567890123456</v></c>'
      + '<c r="C2" t="inlineStr"><is><t>文本</t></is></c>');
    const { cellTypes } = rs.rowBytesToValues(
      b,
      0,
      b.length,
      3,
      ['共享文本'],
      null,
      false,
      new Set([0, 1])
    );
    assert.equal(cellTypes[0], 's');
    assert.equal(cellTypes[1], 'n');
    assert.equal(cellTypes[2], undefined);
  });

  test('取类型的列里，没有计算结果的公式单独标出；算出空串的公式与空单元格不算', async () => {
    const cells = ['<c r="A2"><f>1+1</f></c>', '<c r="B2"><f>1+1</f><v></v></c>', '<c r="C2" t="str"><f>""</f><v></v></c>',
      '<c r="D2" t="str"><f>"x"</f></c>', '<c r="E2" s="1"/>', '<c r="F2"><f>1+1</f><v>2</v></c>', '<c r="G2"><f>1+1</f></c>',
      // 空的 <v> 写成自闭合也一样：文本公式是算出了空串，其余类型是没有结果
      '<c r="H2" t="str"><f>""</f><v/></c>', '<c r="I2" t="str"><f>""</f><v /></c>', '<c r="J2"><f>1+1</f><v/></c>'].join('');
    const expected = { 0: 'formula-uncached', 1: 'formula-uncached', 2: 'str', 3: 'formula-uncached', 4: 'n', 5: 'n', 7: 'str', 8: 'str', 9: 'formula-uncached' };
    const typed = new Set([0, 1, 2, 3, 4, 5, 7, 8, 9]);
    const b = buf(cells);
    const direct = rs.rowBytesToValues(b, 0, b.length, 10, [], null, false, typed);
    assert.deepEqual({ ...direct.cellTypes }, expected);
    assert.deepEqual(direct.values, ['', '', '', '', '', '2', '', '', '', '']);
    const rows = [];
    await rs.scanSheetRows({
      stream: Readable.from([Buffer.from(`<worksheet><sheetData><row r="2">${cells}</row></sheetData></worksheet>`)]),
      expectedHeaders: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'], sharedStrings: [], cellTypeColumnWhitelist: typed,
      onRow: (row) => rows.push(row)
    });
    assert.deepEqual([{ ...rows[0].cellTypes }, rows[0].values], [expected, direct.values]);
  });

  test('取类型的列里，内联文本分段（含注音）单独标出，取值口径不变；不取类型时不判断', async () => {
    const cells = ['<c r="A2" t="inlineStr"><is><r><rPr><b/></rPr><t>AB</t></r><r><t>C</t></r></is></c>',
      '<c r="B2" t="inlineStr"><is><t xml:space="preserve">整段</t></is></c>',
      '<c r="C2" t="inlineStr"><is><t>東京</t><rPh sb="0" eb="2"><t>トウ</t></rPh></is></c>',
      '<c r="D2" t="inlineStr"><is><r><t>x</t></r><r><t/></r></is></c>', '<c r="E2" t="s"><v>0</v></c>'].join('');
    const expected = { 0: 'inlineStr-partial', 1: 'inlineStr', 2: 'inlineStr-partial', 3: 'inlineStr-partial', 4: 's' };
    const typed = new Set([0, 1, 2, 3, 4]);
    const b = buf(cells);
    const direct = rs.rowBytesToValues(b, 0, b.length, 5, ['共享'], null, false, typed);
    assert.deepEqual([{ ...direct.cellTypes }, direct.values], [expected, ['C', '整段', 'トウ', 'x', '共享']]);
    const rows = [];
    await rs.scanSheetRows({
      stream: Readable.from([Buffer.from(`<worksheet><sheetData><row r="2">${cells}</row></sheetData></worksheet>`)]),
      expectedHeaders: ['a', 'b', 'c', 'd', 'e'], sharedStrings: ['共享'], cellTypeColumnWhitelist: typed, onRow: (row) => rows.push(row)
    });
    assert.deepEqual([{ ...rows[0].cellTypes }, rows[0].values], [expected, direct.values]);
    assert.equal(rs.rowBytesToValues(b, 0, b.length, 5, ['共享'], null, false).cellTypes, null);
  });

  test('整行没有文字时给出行内有没有未计算的公式，不限取类型的列', async () => {
    const flags = async (cells, cellTypeColumnWhitelist = new Set([0])) => {
      const b = buf(cells);
      const rows = [];
      await rs.scanSheetRows({
        stream: Readable.from([Buffer.from(`<worksheet><sheetData><row r="2">${cells}</row></sheetData></worksheet>`)]),
        expectedHeaders: ['a', 'b'], sharedStrings: [], cellTypeColumnWhitelist, onRow: (row) => rows.push(row)
      });
      const direct = rs.rowBytesToValues(b, 0, b.length, 2, [], null, false, cellTypeColumnWhitelist);
      assert.deepEqual([rows[0].hasAnyCellText, rows[0].hasUnreadableCell], [direct.hasAnyCellText, direct.hasUnreadableCell]);
      return [rows[0].hasAnyCellText, rows[0].hasUnreadableCell];
    };
    assert.deepEqual(await flags('<c r="A2"/><c r="B2"><f>5+5</f></c>'), [false, true]);
    for (const empty of ['<v></v>', '<v/>']) {
      assert.deepEqual(await flags(`<c r="A2" s="1"/><c r="B2" t="str"><f>""</f>${empty}</c>`), [false, false], '算出空文本的公式仍是空行');
    }
    assert.deepEqual(await flags('<c r="A2"/><c r="B2"><f>5+5</f></c>', null), [false, false], '不取类型时不判断');
    assert.deepEqual(await flags('<c r="A2" t="inlineStr"><is><r><rPr><family val="2"/></rPr><t></t></r></is></c>'), [false, false], '字体的 <family> 不是公式');
  });

  test('scanSheetRows：非首行候选表头可稀疏收集到 XFD，不分配中间 16382 个空串', async () => {
    const xml = [
      '<worksheet><sheetData><row r="25">',
      '<c r="A25" t="inlineStr"><is><t>首列</t></is></c>',
      '<c r="XFD25" t="inlineStr"><is><t>远列</t></is></c>',
      '</row></sheetData></worksheet>'
    ].join('');
    let captured = null;
    await rs.scanSheetRows({
      stream: Readable.from([Buffer.from(xml)]),
      expectedHeaders: new Array(46).fill(''),
      sharedStrings: [],
      collectAllColumns: (rowR) => rowR === 25,
      onRow(row) { captured = row; }
    });

    assert.equal(captured.values.length, 16384);
    assert.equal(captured.values[0], '首列');
    assert.equal(captured.values[16383], '远列');
    assert.deepEqual(Object.keys(captured.values), ['0', '16383']);
  });
});
