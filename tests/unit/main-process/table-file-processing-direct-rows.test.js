'use strict';

// 数据行直接生成文字（row-xml-renderer）与逐格经 ExcelJS 写出的对照：每个内部条目逐字节相同，运行结果的统计相同。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { xmlEncode: excelJsXmlEncode } = require('exceljs/lib/utils/utils');
const { cellBodyXml, columnLetters, renderRowXml, xmlEncode } = require('../../../src/backend/xlsx/row-xml-renderer');
const { createRowProjector, createToolboxOutputWriter } = require('../../../src/main-process/toolbox-output-writer');
const { runFlow } = require('../../../src/main-process/table-file-processing/engine');
const {
  assertSameOutputs, comparableResult, createRandom, groupBy, parityFlow, readZipEntries, writeRandomCsv, writeRandomWorkbook
} = require('../../helpers/table-file-parity');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-direct-rows-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runBoth(dir, flow, filePaths) {
  const results = {};
  for (const [name, directRows] of [['exceljs', false], ['direct', true]]) {
    const outputDir = path.join(dir, name);
    fs.mkdirSync(outputDir, { recursive: true });
     
    results[name] = await runFlow({ flow, filePaths, outputDir, runStamp: '20260107_090000', directRows });
  }
  await assertSameOutputs(results.direct.outputDir, results.exceljs.outputDir);
  assert.deepEqual(comparableResult(results.direct), comparableResult(results.exceljs));
  return results.direct;
}

async function randomInputs(dir, seed) {
  const random = createRandom(seed);
  const input = path.join(dir, 'in');
  fs.mkdirSync(input, { recursive: true });
  return [
    await writeRandomWorkbook(path.join(input, 'day-1.xlsx'), random, [{ name: '第一张', rows: 120 }, { name: '隐藏', rows: 5, state: 'hidden' }, { name: 'P&L', rows: 60, leadingBlankRows: 3 }]),
    await writeRandomWorkbook(path.join(input, 'day-2.xlsx'), random, [{ name: 'S', rows: 80 }], { date1904: true }),
    writeRandomCsv(path.join(input, 'day-10.csv'), random, 100, { bom: seed % 2 === 0 })
  ];
}

test('合并 → 拆分：特征齐全的随机输入，直接生成的行与经 ExcelJS 写出的逐字节相同', async (t) => {
  for (const seed of [1, 2, 3, 4]) {
    const dir = path.join(temporary(t), String(seed));
     
    const result = await runBoth(dir, parityFlow(), await randomInputs(dir, seed));
    assert.ok(result.inputRowCount > 300, `样本要有足够的行：${result.inputRowCount}`);
    assert.ok(result.unmatchedRowCount > 0 && result.detail.nonNumeric.length > 0, '样本要覆盖未命中与未转成数字');
  }
});

test('只合并（整行直通）、按行数拆分、不带字段格式：同样逐字节相同', async (t) => {
  const dir = temporary(t);
  const files = await randomInputs(dir, 11);
  await runBoth(path.join(dir, 'merge'), parityFlow({ chain: 'merge' }, { split: undefined, pivots: [], output: { format: 'xlsx', fieldFormats: [] } }), files);
  await runBoth(path.join(dir, 'rows'), parityFlow({ chain: 'split' }, { split: { mode: 'rows', rowsPerFile: 100 }, alsoOutputMerged: false }), files.slice(0, 1));
  await runBoth(path.join(dir, 'plain'), parityFlow({}, { split: { mode: 'field', groups: groupBy('Region', ['HK', 'SG']) }, output: { format: 'xlsx', fieldFormats: [] } }), files);
});

const styles = new Map([
  [0, Object.freeze({})],
  [1, Object.freeze({ font: { name: 'Calibri', size: 12, bold: true }, numFmt: '0.00' })],
  [2, Object.freeze({ numFmt: '000000', border: { bottom: { style: 'thin' } } })]
]);
const resolver = new Map([['fixture', { get: (ref) => styles.get(ref) }]]);
const cell = (columnIndex, outputValue, styleRef = 0) => ({ isExplicitCell: true, columnIndex, outputValue, effectiveStyleRef: { sourceRegistryId: 'fixture', styleRef } });

async function writeRows(dir, name, rows, { direct, maxRowsPerSheet }) {
  const savePath = path.join(dir, `${name}.xlsx`);
  const writer = createToolboxOutputWriter({
    savePath, normalizedHeaders: ['甲', '乙', '丙'], sourceRegistryResolver: resolver, outputBackpressure: true,
    ...(maxRowsPerSheet ? { maxRowsPerSheet } : {}), ...(direct ? { rowProjector: createRowProjector() } : {})
  });
  for (const row of rows) writer.emitRow(row);
  const result = await writer.commitAndValidate();
  return { result, entries: await readZipEntries(savePath) };
}

test('写出器：行高、隐藏、分级、行样式、跳列、分页、不支持的行（列号倒序、公式值）改走 ExcelJS，内容都不变', async (t) => {
  const dir = temporary(t);
  const rows = [
    { cells: [cell(0, 'a', 1), cell(2, 5, 2)], height: 20.5, hidden: true, outlineLevel: 2 },
    { cells: [cell(1, true), cell(4, { error: '#N/A' }, 1)], customFormat: true, effectiveStyleRef: { sourceRegistryId: 'fixture', styleRef: 1 } },
    { cells: [cell(0, null, 1), cell(1, ''), cell(2, 'x\u0000\u0007y\r\n<&>"\'')] },
    { cells: [cell(2, '后面的列先出现', 1), cell(0, '前面的列', 2)] },
    { cells: [cell(0, { formula: 'A1', result: 3 }), cell(1, 1e21)] },
    { cells: [cell(0, 'after', 2), cell(1, -0), cell(2, 1e-7)], customFormat: true, rowStyleRef: { sourceRegistryId: 'fixture', styleRef: 2 }, effectiveStyleRef: { sourceRegistryId: 'fixture', styleRef: 1 } },
    { cells: [cell(0, 7)] }
  ];
  const expected = await writeRows(dir, 'exceljs', rows, { direct: false, maxRowsPerSheet: 3 });
  const actual = await writeRows(dir, 'direct', rows, { direct: true, maxRowsPerSheet: 3 });
  assert.equal(actual.result.sheetCount, 3);
  assert.equal(actual.result.dataRowCount, rows.length);
  assert.deepEqual([...actual.entries.keys()], [...expected.entries.keys()]);
  for (const [name, bytes] of expected.entries) {
    if (name !== 'docProps/core.xml') assert.equal(actual.entries.get(name).toString('utf8'), bytes.toString('utf8'), name);
  }
});

test('写出器：没有内容的行——有行高就写出，否则不写出也不登记样式，行号照样占用', async (t) => {
  const dir = temporary(t);
  // 只有空值、又没有行高的行：两种写法都不写出这一行，写后回读因行数不符而失败，失败的原因也相同。
  const failing = [{ cells: [cell(0, null, 2)] }, { cells: [cell(0, 1, 1)] }];
  const errors = [];
  for (const direct of [false, true]) {
     
    await assert.rejects(writeRows(dir, `failing-${direct}`, failing, { direct }), (error) => {
      errors.push([error.message, error.detailLines.filter((line) => !line.startsWith('临时产物：'))]);
      return true;
    });
  }
  assert.deepEqual(errors[1], errors[0]);
});

test('取值超限：单格超长、整行超过上限时的报错与经 ExcelJS 写出时相同', async (t) => {
  const dir = temporary(t);
  const context = { sourceFile: '/tmp/in.xlsx', sourceSheet: 'S', rowIndex: 9 };
  for (const [name, cells, options] of [
    ['long', [{ ...cell(1, 'x'.repeat(32768)), ...context }], {}],
    ['row', [{ ...cell(0, 'x'.repeat(30)), ...context }, { ...cell(1, 'y'.repeat(30)), ...context }], { maxRowChars: 50 }],
    ['surrogate', [{ ...cell(0, '\ud800'), ...context }], {}]
  ]) {
    const messages = [false, true].map((direct) => {
      const writer = createToolboxOutputWriter({
        savePath: path.join(dir, `${name}-${direct}.xlsx`), normalizedHeaders: ['甲', '乙'], sourceRegistryResolver: resolver, outputBackpressure: true,
        ...options, ...(direct ? { rowProjector: createRowProjector(options) } : {})
      });
      let failure = null;
      try { writer.emitRow({ cells }); } catch (error) { failure = [error.code, error.message, error.detailLines]; }
      return writer.abort().then(() => failure);
    });
     
    const [expected, actual] = await Promise.all(messages);
    assert.ok(expected, name);
    assert.deepEqual(actual, expected, name);
  }
});

test('样式数量超限：在同一格、以同样的说明报错', async (t) => {
  const dir = temporary(t);
  const many = new Map([['many', { get: (ref) => ({ numFmt: `0.${'0'.repeat(ref + 1)}"x"` }) }]]);
  const rows = Array.from({ length: 6 }, (_item, index) => ({ cells: [{ isExplicitCell: true, columnIndex: 0, outputValue: index, sourceFile: 'f', sourceSheet: 'S', rowIndex: index + 2, effectiveStyleRef: { sourceRegistryId: 'many', styleRef: index } }] }));
  const failures = [];
  for (const direct of [false, true]) {
    const writer = createToolboxOutputWriter({
      savePath: path.join(dir, `budget-${direct}.xlsx`), normalizedHeaders: ['甲'], sourceRegistryResolver: many, outputBackpressure: true,
      budgets: { customNumFmts: 3 }, ...(direct ? { rowProjector: createRowProjector() } : {})
    });
    let written = 0;
    try { for (const row of rows) { writer.emitRow(row); written += 1; } } catch (error) { failures.push([written, error.message]); }
     
    await writer.abort();
  }
  assert.equal(failures.length, 2);
  assert.deepEqual(failures[1], failures[0]);
});

test('列名与单元格文字：列名到 XFD，全部单个字符的转义与 ExcelJS 相同', async () => {
  const colCache = require('exceljs/lib/utils/col-cache');
  for (const column of [1, 26, 27, 52, 53, 702, 703, 16384]) assert.equal(columnLetters(column), colCache.n2l(column));
  assert.equal(columnLetters(16384), 'XFD');
  const RowXform = require('exceljs/lib/xlsx/xform/sheet/row-xform');
  const worksheet = new ExcelJS.Workbook().addWorksheet('S');
  // 每次取 200 个字符拼成一段，覆盖基本平面里的全部字符（代理区除外）。
  for (let code = 0; code < 0x10000; code += 200) {
    let text = '';
    for (let offset = 0; offset < 200 && code + offset < 0x10000; offset += 1) {
      if (code + offset < 0xD800 || code + offset > 0xDFFF) text += String.fromCharCode(code + offset);
    }
    const row = worksheet.getRow(1);
    row.values = [text];
    const model = row.model;
    model.cells[0].styleId = 3;
    const direct = renderRowXml({ columns: [1], bodies: [cellBodyXml(text)], hasValues: true, height: 0, hidden: false, outlineLevel: 0 }, 1, 0, [3]);
    assert.equal(direct, new RowXform().toXml(model), `从 U+${code.toString(16)} 起的 200 个字符`);
  }
});

test('文字转义与 ExcelJS 逐字符相同', () => {
  for (let code = 0; code <= 0xffff; code += 1) {
    const character = String.fromCharCode(code);
    for (const text of [character, `前${character}${character}后`]) {
      if (xmlEncode(text) !== excelJsXmlEncode(text)) assert.fail(`U+${code.toString(16)} 的转义不同`);
    }
  }
  for (const text of ['', 'A&B <c> "d" \'e\'', '第一行\r\n\t第二行', '\u0000\u001f\u007f', '😀&']) assert.equal(xmlEncode(text), excelJsXmlEncode(text));
});
