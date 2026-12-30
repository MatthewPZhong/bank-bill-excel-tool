'use strict';

// 写出器的分段写出：数据行在别处生成、压缩，占位后乱序填回。与逐行写出的文件逐条目、逐字节相同。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deflateSegment } = require('../../../src/backend/xlsx/segmented-zip-writer');
const { renderRowXml } = require('../../../src/backend/xlsx/row-xml-renderer');
const { SourceStyleRegistry } = require('../../../src/backend/xlsx/style-registry');
const { openToolboxXlsxPass } = require('../../../src/backend/toolbox-format/xlsx-pass');
const { createRowProjector, createToolboxOutputWriter, scanGeneratedSheet } = require('../../../src/main-process/toolbox-output-writer');
const { createRandom, readZipEntries } = require('../../helpers/table-file-parity');

// 用真实的来源样式注册表：登记时补全各组成部分，与读取文件得到的一样。
const STYLE_COUNT = 9;
const registry = new SourceStyleRegistry('fixture');
for (let index = 0; index < STYLE_COUNT; index += 1) {
  registry.bindXf(index, {
    ...(index % 3 === 1 ? { font: { name: 'Calibri', size: 9 + index, bold: true } } : {}),
    ...(index % 2 === 1 ? { numFmt: `0.${'0'.repeat(index)}"件"` } : {}),
    ...(index % 4 === 2 ? { border: { bottom: { style: 'thin' } } } : {})
  });
}
const resolver = new Map([['fixture', registry]]);
const styleRefOf = (id) => registry.compoundRef(registry.styleRefForXf(id));

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-segmented-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function randomRows(random, count) {
  return Array.from({ length: count }, (_item, rowOffset) => {
    const cells = [];
    for (let columnIndex = 0; columnIndex < 6; columnIndex += 1) {
      if (random.chance(0.15)) continue;
      const outputValue = random.pick([`行${rowOffset}<&>`, random.int(1e9) / 100, true, '', null, { error: '#N/A' }]);
      cells.push({
        isExplicitCell: true, columnIndex, outputValue, effectiveStyleRef: styleRefOf(random.int(rowOffset < 20 ? 3 : STYLE_COUNT)),
        sourceFile: '/tmp/虚构.xlsx', sourceSheet: 'S', rowIndex: rowOffset + 2
      });
    }
    if (!cells.some((cell) => cell.outputValue !== null)) cells.unshift({ isExplicitCell: true, columnIndex: 0, outputValue: rowOffset, effectiveStyleRef: styleRefOf(0) });
    return {
      cells: cells.filter((cell, index) => index === 0 || cell.columnIndex > cells[index - 1].columnIndex),
      ...(random.chance(0.1) ? { height: 12 + random.int(20) } : {}),
      ...(random.chance(0.1) ? { customFormat: true, rowStyleRef: styleRefOf(random.int(STYLE_COUNT)) } : {})
    };
  });
}

const commonOptions = (savePath) => ({
  savePath, normalizedHeaders: ['甲', '乙', '丙'], sourceRegistryResolver: resolver, outputBackpressure: true, maxRowsPerSheet: 90,
  headerRow: { height: 30 }, rawHeaderCells: [{ columnIndex: 1, effectiveStyleRef: styleRefOf(4) }],
  layoutBaseline: { columnRanges: [{ minColumnIndex: 0, maxColumnIndex: 1, width: 22, effectiveStyleRef: styleRefOf(5) }] },
  auxiliarySheets: () => [{ name: '汇总', rows: [['币种', '合计'], ['USD', 12.5], ['', null]] }]
});

// 把一段行登记样式、取编号并生成文字；顺序同处理线程：逐行，先登记行样式与各格样式，再按写出的先后取编号。
function prepareRows(writer, projector, rows) {
  return rows.map((row) => {
    const projected = projector.project(row);
    assert.equal(projected.supported, true);
    const rowStyle = row.customFormat ? writer.registerSourceStyle(row.rowStyleRef, null, row) : null;
    const cellStyles = projected.cells.map((cell, index) => writer.registerSourceStyle(cell.effectiveStyleRef, projected.numFmtOverrides[index], cell));
    if (!projected.hasValues && !projected.height) return () => '';
    const rowStyleId = rowStyle ? writer.styleNumber(rowStyle) : 0;
    const styleIds = cellStyles.map((style) => writer.styleNumber(style));
    return (rowNumber) => renderRowXml(projected, rowNumber, rowStyleId, styleIds);
  });
}

test('随机的行：分成随机大小的段、乱序填入，跨表、带附加 sheet，与逐行写出逐字节相同', async (t) => {
  for (const seed of [1, 2, 3]) {
    const dir = temporary(t);
    const random = createRandom(seed);
    const rows = randomRows(random, 400);
    const expectedPath = path.join(dir, 'expected.xlsx');
    const plain = createToolboxOutputWriter({ ...commonOptions(expectedPath), rowProjector: createRowProjector() });
    for (const row of rows) plain.emitRow(row);
    const expected = await plain.commitAndValidate();

    const savePath = path.join(dir, 'actual.xlsx');
    const scanned = [];
    const writer = createToolboxOutputWriter({
      ...commonOptions(savePath),
      segmentedOutput: true,
      // 每张表各开一次文件，几张同时扫描。
      scanSheet: async (filePath, sheetIndex) => {
        const pass = await openToolboxXlsxPass(filePath);
        try {
          const result = await scanGeneratedSheet(pass, pass.sheets[sheetIndex]);
          scanned.push(sheetIndex);
          return result;
        } finally { await pass.close(); }
      }
    });
    const projector = createRowProjector();
    const fills = [];
    for (let at = 0; at < rows.length;) {
      const chunk = rows.slice(at, at + 1 + random.int(120));
      const rendered = prepareRows(writer, projector, chunk);
      let used = 0;
      for (const { startRow, rowCount, slot } of writer.reserveRows(chunk.length)) {
        const text = rendered.slice(used, used + rowCount).map((render, index) => render(startRow + index)).join('');
        used += rowCount;
        fills.push(() => slot.fill(random.chance(0.5) ? { raw: Buffer.from(text) } : deflateSegment(Buffer.from(text), { last: false })));
      }
      assert.equal(used, chunk.length);
      at += chunk.length;
    }
    while (fills.length > 0) fills.splice(random.int(fills.length), 1)[0]();
    await writer.waitOutputBelow(0);
    assert.equal(writer.pendingOutputBytes, 0);
    const actual = await writer.commitAndValidate();

    assert.equal(actual.sheetCount, 5);
    assert.deepEqual([...scanned].sort(), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual([actual.sheetCount, actual.dataRowCount, actual.styleStats], [expected.sheetCount, expected.dataRowCount, expected.styleStats]);
    const [expectedEntries, actualEntries] = [await readZipEntries(expectedPath), await readZipEntries(savePath)];
    assert.deepEqual([...actualEntries.keys()], [...expectedEntries.keys()]);
    for (const [name, bytes] of expectedEntries) {
      if (name !== 'docProps/core.xml') assert.ok(bytes.equals(actualEntries.get(name)), `${seed} ${name}`);
    }
  }
});

test('样式数量超限、单行表头超限：报错与逐行写出相同', async (t) => {
  const dir = temporary(t);
  const rows = randomRows(createRandom(9), 60);
  const messages = [];
  for (const segmentedOutput of [false, true]) {
    const writer = createToolboxOutputWriter({
      savePath: path.join(dir, `budget-${segmentedOutput}.xlsx`), normalizedHeaders: ['甲'], sourceRegistryResolver: resolver, outputBackpressure: true,
      budgets: { customNumFmts: 1 }, segmentedOutput, ...(segmentedOutput ? {} : { rowProjector: createRowProjector() })
    });
    assert.throws(() => {
      if (segmentedOutput) prepareRows(writer, createRowProjector(), rows);
      else for (const row of rows) writer.emitRow(row);
    }, (error) => { messages.push([error.code, error.message]); return true; });
    await writer.abort();
    assert.throws(() => createToolboxOutputWriter({
      savePath: path.join(dir, 'header.xlsx'), normalizedHeaders: ['很长的列名'], sourceRegistryResolver: resolver, outputBackpressure: true, segmentedOutput, maxRowChars: 3
    }), { code: 'TOOLBOX_OUTPUT_ROW_LIMIT' });
  }
  assert.deepEqual(messages[1], messages[0]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('还有没填的段就提交、中途放弃、写盘失败：不留半成品，也不会一直等下去', async (t) => {
  const dir = temporary(t);
  const create = (name) => createToolboxOutputWriter({ ...commonOptions(path.join(dir, name)), segmentedOutput: true });
  const missing = create('missing.xlsx');
  const [first] = missing.reserveRows(1);
  await assert.rejects(missing.commitAndValidate(), /没写完/);
  await missing.abort();
  first.slot.fill({ raw: Buffer.from('<row r="2"/>') });
  assert.throws(() => missing.reserveRows(1), /已结束/);

  const plain = createToolboxOutputWriter({ ...commonOptions(path.join(dir, 'plain.xlsx')) });
  assert.throws(() => plain.reserveRows(1), /未启用分段写出/);
  await plain.abort();

  const failures = [];
  const broken = createToolboxOutputWriter({
    ...commonOptions(path.join(dir, 'gone', 'broken.xlsx')), segmentedOutput: true, onWriteFailure: ({ code }) => { failures.push(code); }
  });
  fs.rmSync(path.join(dir, 'gone'), { recursive: true });
  const [slot] = broken.reserveRows(1);
  slot.slot.fill({ raw: Buffer.alloc(200 * 1024, 32) });
  await assert.rejects(broken.waitOutputBelow(0), { code: 'ENOENT' });
  await broken.abort();
  assert.deepEqual(failures, ['ENOENT'], '失败时马上通知，只通知一次');
  assert.deepEqual(fs.readdirSync(dir), []);
});
