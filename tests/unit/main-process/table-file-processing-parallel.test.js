'use strict';

// 多线程引擎（parallel-engine.js、chunk-worker.js、thread-pool.js）与单线程引擎的对照：
//   输出文件逐条目逐字节相同，运行结果的统计相同，出错时的说明与执行记录也相同；不能用多线程的批次清理干净后退回。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const { runFlow } = require('../../../src/main-process/table-file-processing/engine');
const { PARALLEL_FALLBACK } = require('../../../src/main-process/table-file-processing/parallel-engine');
const { CsvChunker } = require('../../../src/backend/table-file-processing/csv-chunker');
const { SheetChunker } = require('../../../src/backend/xlsx/sheet-chunker');
const { inputVersionsOf } = require('../../../src/main-process/table-file-processing/input-version');
const { createThreadScheduler } = require('../../../src/main-process/table-file-processing/thread-pool');
const {
  HEADERS, assertSameOutputs, comparableResult, createRandom, groupBy, parityFlow, writeRandomCsv, writeRandomWorkbook
} = require('../../helpers/table-file-parity');
const { openLocalThreads, openWorkerThreads, runOnThreads } = require('../../helpers/table-file-threads');

const SMALL_CHUNKS = Object.freeze({ xlsx: 4096, csv: 700 });
// 一行一块。
const SINGLE_ROWS = Object.freeze({ xlsx: 1, csv: 1 });

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-parallel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function inputDir(dir) {
  const input = path.join(dir, 'in');
  fs.mkdirSync(input, { recursive: true });
  return (name) => path.join(input, name);
}

async function randomInputs(dir, seed) {
  const random = createRandom(seed);
  const at = inputDir(dir);
  return [
    // 第三张是空白工作表（Excel 自带的空 Sheet2 就是这种写法）。
    await editEntry(await writeRandomWorkbook(at('day-1.xlsx'), random, [
      { name: '第一张', rows: 120 }, { name: '隐藏', rows: 5, state: 'hidden' }, { name: '空白', rows: 0 }, { name: 'P&L', rows: 60, leadingBlankRows: 3 }
    ]), 'xl/worksheets/sheet3.xml', (xml) => xml.replace(/<sheetData>.*<\/sheetData>/s, '<sheetData/>')),
    await withoutCompression(await writeRandomWorkbook(at('day-2.xlsx'), random, [{ name: 'S', rows: 80 }], { date1904: true })),
    writeRandomCsv(at('day-10.csv'), random, 100, { bom: seed % 2 === 0, eol: seed % 3 === 0 ? '\n' : '\r\n' })
  ];
}

const options = (dir, name, request) => ({ runStamp: '20260107_090000', ...request, outputDir: path.join(dir, name) });

function runSingle(dir, name, request) {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  return runFlow(options(dir, name, request));
}

const runParallel = (dir, name, request, threads = openLocalThreads(3)) => runOnThreads(threads, { chunkBytes: SMALL_CHUNKS, ...options(dir, name, request) });

async function assertParity(dir, request, threadSets = [openLocalThreads(3)]) {
  const expected = await runSingle(dir, 'single', { directRows: false, ...request });
  for (const [index, threads] of threadSets.entries()) {
    const actual = await runParallel(dir, `parallel-${index}`, request, threads);
    await assertSameOutputs(actual.outputDir, expected.outputDir, `第 ${index + 1} 组线程`);
    assert.deepEqual(comparableResult(actual), comparableResult(expected));
  }
  return expected;
}

async function failureOf(running) {
  try { await running; } catch (error) {
    return { code: error.code, message: error.message, detailLines: error.detailLines || [], runContext: error.runContext, reason: error.reason };
  }
  return assert.fail('这次运行应当失败');
}

const assertNothingLeft = (outputDir) => assert.deepEqual(fs.readdirSync(outputDir), [], '失败后不留任何文件');

// filePath 的整份核对拖到各块都做完之后（协调线程来要结果，或过一会儿）才开始：哪一处错在前不能取决于谁先做完。
const lateShape = (filePath) => (port) => {
  const held = [];
  return {
    postMessage: (message, transfer) => port.postMessage(message, transfer),
    on: (event, listener) => port.on(event, (received) => {
      const release = () => held.splice(0).forEach((item) => listener(item));
      const { type, filePath: checked } = received.message;
      if (type === 'shape' && checked === filePath) { held.push(received); setTimeout(release, 300); return; }
      if (type === 'stop-shape') release();
      listener(received);
    })
  };
};

// 与单线程报同样的错、记同样的执行记录，也不留文件；与切在哪里、谁先做完都无关。
//   comparable：取出要比较的部分，不传时全部比较。
async function assertSameFailure(dir, request, comparable = (failure) => failure) {
  const expected = await failureOf(runSingle(dir, 'single', request));
  for (const [name, chunkBytes, wrap] of [['parallel', SMALL_CHUNKS], ['single-rows', SINGLE_ROWS], ['late-shape', SMALL_CHUNKS, lateShape(request.filePaths.at(-1))]]) {
    const actual = await failureOf(runParallel(dir, name, { ...request, chunkBytes }, openLocalThreads(3, { wrap })));
    assert.deepEqual(comparable(actual), comparable(expected), name);
    assertNothingLeft(path.join(dir, name));
  }
  return expected;
}

async function assertFallback(dir, request, threads, reason) {
  const failure = await failureOf(runParallel(dir, 'parallel', request, threads));
  assert.equal(failure.code, PARALLEL_FALLBACK, failure.message);
  assert.match(failure.reason, reason);
  assertNothingLeft(path.join(dir, 'parallel'));
  return failure;
}

// 各部分直接存放、不压缩的 xlsx：网页里直接导出的表格常是这种写法。
async function withoutCompression(filePath) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }));
  return filePath;
}
// 改写工作簿里的一个条目。
async function editEntry(filePath, entryName, edit) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const before = await zip.file(entryName).async('string');
  const after = edit(before);
  assert.notEqual(after, before, '夹具没有改到');
  zip.file(entryName, after);
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return filePath;
}
const SHEET = 'xl/worksheets/sheet1.xml';
// 换掉第 index 个（从 0 起，0 为表头）有内容的行。
const editRow = (index, edit) => (xml) => {
  let seen = -1;
  return xml.replace(/<row r="(\d+)"[^>]*>.*?<\/row>/gs, (row, number) => {
    seen += 1;
    return seen === index ? edit(row, Number(number)) : row;
  });
};
const plainRow = (number, cells) => `<row r="${number}">${cells}</row>`;

test('合并 → 拆分：随机输入、不同线程数与切块大小、回复先后打乱，输出与 v3.2.37 的写法逐字节相同', async (t) => {
  for (const seed of [1, 2, 3, 4]) {
    const dir = path.join(temporary(t), String(seed));
    const random = createRandom(seed + 100);
    // 每条回复各拖延一会儿：先后与线程快慢无关。
    const shuffled = (port) => ({
      on: (event, listener) => port.on(event, listener),
      postMessage: (message, transfer) => { setTimeout(() => port.postMessage(message, transfer), random.int(4)); }
    });
    const result = await assertParity(dir, { flow: parityFlow(), filePaths: await randomInputs(dir, seed) }, [
      openLocalThreads(1), openLocalThreads(4), openLocalThreads(6, { wrap: shuffled })
    ]);
    assert.ok(result.inputRowCount > 300 && result.unmatchedRowCount > 0 && result.detail.nonNumeric.length > 0, '样本要覆盖未命中与未转成数字');
  }
});

test('用真的线程运行，默认切块大小：输出相同', async (t) => {
  const dir = temporary(t);
  const filePaths = await randomInputs(dir, 21);
  // 比一次读取的 1 MB 大，要分几段读完。
  filePaths.push(writeRandomCsv(inputDir(dir)('large.csv'), createRandom(22), 18000));
  assert.ok(fs.statSync(filePaths.at(-1)).size > 1.2 * 1024 * 1024);
  await assertParity(dir, { flow: parityFlow(), filePaths, chunkBytes: {} }, [openWorkerThreads(2)]);
});

test('只合并、只拆分、输出 csv、不带字段格式、多条件分组：输出相同', async (t) => {
  const dir = temporary(t);
  const files = await randomInputs(dir, 11);
  const noFormats = { output: { format: 'xlsx', fieldFormats: [] } };
  const flows = {
    merge: [parityFlow({ chain: 'merge' }, { split: undefined, pivots: [], ...noFormats }), files],
    split: [parityFlow({ chain: 'split' }, { alsoOutputMerged: false }), files.slice(2)],
    csv: [parityFlow({}, { output: { format: 'csv', fieldFormats: [] } }), files],
    conditions: [parityFlow({}, {
      ...noFormats,
      pivots: [],
      split: {
        mode: 'field',
        groups: [
          { fileName: '香港美元', conditions: [{ field: 'Region', values: 'HK' }, { field: 'Currency', values: 'USD' }] },
          { fileName: '新加坡', conditions: [{ field: 'Region', values: 'SG' }, { field: 'Currency', values: 'USD\nEUR\nHKD' }] }
        ]
      }
    }), files],
    plain: [parityFlow({}, { split: { mode: 'field', groups: groupBy('Region', ['HK', 'SG']) }, ...noFormats }), files]
  };
  for (const [name, [flow, filePaths]] of Object.entries(flows)) await assertParity(path.join(dir, name), { flow, filePaths });
});

test('只有格式、没有内容的大工作表：分几段读完，照样跳过，不当成中途被改写', async (t) => {
  const dir = temporary(t);
  const file = await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(119), [{ name: '只有格式', rows: 1 }, { name: 'S', rows: 40 }]), SHEET, (xml) => (
    xml.replace(/<sheetData>.*<\/sheetData>/s, `<sheetData>${Array.from({ length: 6000 }, (_item, index) => plainRow(index + 1, `<c r="A${index + 1}" s="1"/>`)).join('')}</sheetData>`)
  ));
  const result = await assertParity(dir, { flow: parityFlow(), filePaths: [file] });
  assert.equal(result.inputs[0].sheetCount, 1);
});

test('一个文件写成好几张工作表：一块内容跨两张表时，行号与空行照样对得上', async (t) => {
  const dir = temporary(t);
  const result = await assertParity(dir, { flow: parityFlow(), filePaths: await randomInputs(dir, 5), maxRowsPerSheet: 7 });
  assert.ok(result.outputs[0].sheetCount > 40, `合并文件要有很多张表：${result.outputs[0].sheetCount}`);
});

// 开头的 U+FEFF 丢了，「\ufeff00123」与「00123」就成了同一个编号；样本里各种文字都要经过临时文件。
test('共享字符串写到临时文件时一字不差，与留在内存里、与单线程的输出都相同', async (t) => {
  for (const seed of [81, 82]) {
    const dir = path.join(temporary(t), String(seed));
    const filePaths = await randomInputs(dir, seed);
    await editEntry(filePaths[0], 'xl/sharedStrings.xml', (xml) => xml.replaceAll('0012<', '\ufeff0012<'));
    for (const [name, sharedStringsMemory] of [['spilled', 1], ['memory', 8 * 1024 * 1024]]) {
      await assertParity(path.join(dir, name), { flow: parityFlow(), filePaths, sharedStringsMemory });
    }
  }
});

test('共享字符串很大时写到临时文件、各线程只读打开：输出相同，临时文件随后删掉', async (t) => {
  const dir = temporary(t);
  const at = inputDir(dir);
  const file = await writeRandomWorkbook(at('large.xlsx'), createRandom(31), [{ name: 'S', rows: 60 }]);
  let extra = 0;
  await editEntry(file, 'xl/sharedStrings.xml', (xml) => xml.replace('</sst>', `${Array.from({ length: 1200 }, () => `<si><t>${String(extra += 1).padStart(8, '0').repeat(1000)}</t></si>`).join('')}</sst>`));
  const spills = [];
  const watched = (port) => ({
    postMessage: (message, transfer) => port.postMessage(message, transfer),
    on: (event, listener) => port.on(event, (received) => {
      if (received.message.type === 'source') spills.push(received.message.sharedStrings.spill);
      listener(received);
    })
  });
  // 临时文件夹有没有清空由 runOnThreads 核对。
  await assertParity(dir, { flow: parityFlow(), filePaths: [file] }, [openLocalThreads(2, { wrap: watched })]);
  assert.ok(spills.length === 2 && spills.every(Boolean), '样本要大到写进临时文件');
});

test('数透表触发上限（同一块里有的表超限、有的没有，csv 的第一块也算）：停下的位置与说明相同', async (t) => {
  const dir = temporary(t);
  const at = inputDir(dir);
  // Memo 有 150 种取值，超过列字段的 100 种上限；第一份的第一块就超限。
  const line = (index) => ['USD', index % 2 ? 'HK' : 'SG', `A${index}`, '1.5', '2026-01-05', '', '', '', 'OK', '2', '1', `M${index % 150}`].join(',');
  const lines = (from, count) => [HEADERS.join(','), ...Array.from({ length: count }, (_item, index) => line(from + index))].join('\r\n');
  fs.writeFileSync(at('1.csv'), lines(0, 260));
  fs.writeFileSync(at('2.csv'), lines(1000, 40));
  const pivot = (sheetName, columnField, filters = []) => ({ sheetName, rowFields: ['Region'], columnField, valueFields: [{ field: 'Amount', agg: 'sum' }], filters, totalRow: true });
  const flow = parityFlow({}, { pivots: [pivot('按说明', 'Memo'), pivot('按状态', 'Status'), pivot('香港', 'Memo', [{ field: 'Region', op: 'eq', values: 'HK' }])] });
  let skipped = 0;
  const watched = (port) => ({
    on: (event, listener) => port.on(event, listener),
    postMessage: (message, transfer) => {
      if (message.result && message.result.outputs) skipped += message.result.outputs[0].pivots.filter((part) => part === null).length;
      port.postMessage(message, transfer);
    }
  });
  for (const [name, chunkBytes] of [['small', SMALL_CHUNKS], ['whole', {}]]) {
    const result = await assertParity(path.join(dir, name), { flow, filePaths: [at('1.csv'), at('2.csv')], chunkBytes }, [openLocalThreads(3, { wrap: watched })]);
    assert.deepEqual([...new Set(result.detail.pivots.map((item) => item.status))].sort(), ['ok', 'overflow']);
  }
  assert.ok(skipped > 0, '超出上限的表，后面的块不再为它累计');
});

test('xlsx 里各种出错：与单线程报同样的错', async (t) => {
  const inline = (reference, text) => `<c r="${reference}" t="inlineStr"><is><t>${text}</t></is></c>`;
  const withoutResult = (index) => editRow(index, (_row, number) => plainRow(number, `<c r="B${number}"><f>SUM(B1:B2)</f></c>`));
  const headerCell = (cell) => editRow(0, (row, number) => row.replace(/<c r="B\d+".*?<\/c>/s, cell(number)));
  const cases = {
    // 这两种都要先于「表头与流程要求的不一致」报出：读出来的列名本来就不可信。
    表头里的公式没有结果: [SHEET, headerCell((number) => `<c r="B${number}" t="str"><f>A1</f></c>`), /公式没有保存计算结果/],
    表头里的大写转义: [SHEET, headerCell((number) => inline(`B${number}`, 'AC_X0041_01')), /_X0041_/],
    公式没有结果: [SHEET, withoutResult(70), /公式没有保存计算结果/],
    大写转义: [SHEET, editRow(70, (_row, number) => plainRow(number, inline(`B${number}`, 'AC_X0041_01'))), /_X0041_/],
    共享字符串里的大写转义: ['xl/sharedStrings.xml', (xml) => xml.replace('</sst>', '<si><t>AC_X0041_01</t></si></sst>'), /_X0041_/],
    文字太长: [SHEET, editRow(70, (_row, number) => plainRow(number, inline(`B${number}`, 'x'.repeat(40000)))), /./],
    行号变小: [SHEET, editRow(70, () => plainRow(5, '<c r="A5"><v>1</v></c>')), /严格递增/],
    行号重复: [SHEET, editRow(70, (_row, number) => plainRow(number - 1, `<c r="A${number - 1}"><v>1</v></c>`)), /严格递增/],
    单元格坐标与行不一致: [SHEET, editRow(70, (_row, number) => plainRow(number, `<c r="A${number + 1}"><v>1</v></c>`)), /坐标/],
    共享字符串序号不存在: [SHEET, editRow(70, (_row, number) => plainRow(number, `<c r="A${number}" t="s"><v>999999</v></c>`)), /./],
    标签没有配对: [SHEET, editRow(70, (_row, number) => `<row r="${number}"><c r="A${number}"><v>1</c></row>`), /./],
    样式序号不存在: [SHEET, editRow(70, (_row, number) => plainRow(number, `<c r="A${number}" s="900"><v>1</v></c>`)), /./],
    结尾没有配对: [SHEET, (xml) => xml.replace('</sheetData>', '</sheetData><mergeCells><mergeCell ref="A1:B2"></mergeCells>'), /./],
    行写在第二个区域里: [SHEET, (xml) => xml.replace('</sheetData>', '</sheetData><sheetData><row r="900"/></sheetData>'), /./],
    // 扫描器对注释与文件声明也有长度限制，算不算超长取决于内容分几段交给它。
    行的后面有特别长的注释: [SHEET, (xml) => xml.replace('</sheetData>', `</sheetData><!--${'"注释" '.repeat(14000)}-->`), /./],
    文件声明特别长: [SHEET, (xml) => xml.replace('<?xml ', `<?xml ${'a="1" '.repeat(12000)}`), /./],
    文件没写完: [SHEET, (xml) => xml.slice(0, xml.indexOf('</sheetData>') - 30), /./],
    // 出错的行在已经读全、还没凑够一块的那一截里。
    文件没写完而前面的公式没有结果: [SHEET, (xml) => withoutResult(103)(xml).replace(/.{10}<\/sheetData>.*/s, ''), /公式没有保存计算结果/],
    '文件没写完而前面的公式没有结果，行的结尾标签里有空白': [SHEET, (xml) => withoutResult(103)(xml).replace(/.{10}<\/sheetData>.*/s, '').replaceAll('</row>', '</row >'), /公式没有保存计算结果/],
    文件没写完而前面有一行的行高写错: [SHEET, (xml) => editRow(103, (_row, number) => `<row r="${number}" ht="x"><c r="A${number}"><v>1</v></c></row>`)(xml).replace(/.{10}<\/sheetData>.*/s, ''), /./]
  };
  for (const [name, [entryName, edit, pattern]] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const at = inputDir(dir);
      const random = createRandom(41);
      const first = await writeRandomWorkbook(at('1.xlsx'), random, [{ name: 'S', rows: 30 }]);
      const second = await editEntry(await writeRandomWorkbook(at('2.xlsx'), random, [{ name: '明细', rows: 110 }]), entryName, edit);
      const failure = await assertSameFailure(dir, { flow: parityFlow(), filePaths: [first, second] });
      assert.match(failure.message, pattern);
    });
  }
});

test('xlsx 的行号问题正好落在两块之间：与单线程报同样的错', async (t) => {
  const numbers = { 变小: [2, 3, 4, 5, 3, 7, 8], 重复: [2, 3, 4, 5, 5, 6, 7] };
  for (const [name, rowNumbers] of Object.entries(numbers)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      // 每行 2 万字，超过一段解压内容（16 KB）：一块里最多一个完整的行。
      const file = await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(42), [{ name: 'S', rows: 3 }]), SHEET, (xml) => {
        const [header] = /<row r="1".*?<\/row>/s.exec(xml);
        const rows = rowNumbers.map((number) => plainRow(number, `<c r="A${number}" t="inlineStr"><is><t>USD</t></is></c><c r="L${number}" t="inlineStr"><is><t>${'x'.repeat(20000)}</t></is></c>`));
        return xml.replace(/<sheetData>.*<\/sheetData>/s, `<sheetData>${header}${rows.join('')}</sheetData>`);
      });
      const failure = await assertSameFailure(dir, { flow: parityFlow(), filePaths: [file] });
      assert.match(failure.message, /严格递增/);
      assert.equal(failure.runContext.inputRowCount, 4);
    });
  }
});

test('两块之间行号重复、后一块的第二行公式没有结果：先报行号', async (t) => {
  const dir = temporary(t);
  const file = await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(44), [{ name: 'S', rows: 3 }]), SHEET, (xml) => {
    const [header] = /<row r="1".*?<\/row>/s.exec(xml);
    const wide = (number) => plainRow(number, `<c r="A${number}" t="inlineStr"><is><t>USD</t></is></c><c r="L${number}" t="inlineStr"><is><t>${'x'.repeat(20000)}</t></is></c>`);
    return xml.replace(/<sheetData>.*<\/sheetData>/s, `<sheetData>${header}${wide(2)}${plainRow(2, '<c r="A2"><v>1</v></c>')}${plainRow(3, '<c r="B3"><f>SUM(B1:B2)</f></c>')}</sheetData>`);
  });
  const failure = await assertSameFailure(dir, { flow: parityFlow(), filePaths: [file] });
  assert.match(failure.message, /严格递增/);
  assert.equal(failure.runContext.inputRowCount, 1);
});

test('压缩数据损坏、不是工作簿、没有内容、文件不存在、第二份表头不同：与单线程报同样的错', async (t) => {
  const random = createRandom(43);
  const workbook = (filePath, sheets = [{ name: 'S', rows: 200 }]) => writeRandomWorkbook(filePath, random, sheets);
  const cases = {
    压缩数据损坏: async (at) => {
      const file = await workbook(at('2.xlsx'));
      const bytes = fs.readFileSync(file);
      // 第一张工作表的压缩内容约在文件中段。
      const start = bytes.indexOf('xl/worksheets/sheet1.xml') + 6000;
      bytes.fill(0xff, start, start + 64);
      fs.writeFileSync(file, bytes);
      return file;
    },
    不是工作簿: (at) => { fs.writeFileSync(at('2.xlsx'), Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(500)])); return at('2.xlsx'); },
    没有内容: async (at) => editEntry(await workbook(at('2.xlsx'), [{ name: 'S', rows: 0 }]), SHEET, (xml) => xml.replace(/<row.*<\/row>/s, '')),
    文件不存在: (at) => at('2.xlsx'),
    表头不同: async (at) => editEntry(await workbook(at('2.xlsx'), [{ name: 'S', rows: 5 }]), SHEET, editRow(0, (_row, number) => plainRow(number, `<c r="A${number}" t="str"><v>Other</v></c>`)))
  };
  for (const [name, prepare] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const at = inputDir(dir);
      const first = await workbook(at('1.xlsx'), [{ name: 'S', rows: 30 }]);
      // 压缩数据损坏时，报错之前读出了几行每次不一定，不比行数。
      const comparable = name === '压缩数据损坏' ? ({ message, code }) => ({ message, code }) : undefined;
      await assertSameFailure(dir, { flow: parityFlow(), filePaths: [first, await prepare(at)] }, comparable);
    });
  }
});

test('样式太多：与单线程在同一格报同样的错', async (t) => {
  const dir = temporary(t);
  const at = inputDir(dir);
  const file = await writeRandomWorkbook(at('1.xlsx'), createRandom(47), [{ name: 'S', rows: 260 }]);
  await editEntry(file, 'xl/styles.xml', (xml) => xml
    .replace(/<numFmts count="6">/, `<numFmts count="206">${Array.from({ length: 200 }, (_item, index) => `<numFmt numFmtId="${300 + index}" formatCode="0.0&quot;x${index}&quot;"/>`).join('')}`)
    .replace('<cellXfs count="24">', '<cellXfs count="224">')
    .replace('</cellXfs>', `${Array.from({ length: 200 }, (_item, index) => `<xf numFmtId="${300 + index}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join('')}</cellXfs>`));
  await editEntry(file, SHEET, (xml) => {
    let next = 0;
    return xml.replace(/<c r="(J(?!1")\d+)"[^>]*?(\/>|>.*?<\/c>)/gs, (_cell, reference) => `<c r="${reference}" s="${24 + (next++ % 200)}"><v>1.5</v></c>`);
  });
  // 单线程的说明里带着整格内容（含每次随机的编号），多线程只带位置：位置要相同。
  const comparable = ({ message, ...failure }) => {
    const [, before, source, after] = /^(.*来源：)(\{.*\})(）)$/.exec(message);
    const { sourceFile, sourceSheet, rowIndex, columnIndex } = JSON.parse(source);
    return { ...failure, before, after, sourceFile, sourceSheet, rowIndex, columnIndex };
  };
  await assertSameFailure(dir, { flow: parityFlow(), filePaths: [file] }, comparable);
});

test('csv 的同一行既错了位、又让样式超过上限：先报错位，这一行不计入已读', async (t) => {
  const dir = temporary(t);
  const at = inputDir(dir);
  // 前一份文件正好把字体的额度（480 种，写出器自带的算一种）用完；它不用 csv 的默认字体，csv 的第一格还要再登记一种。
  const first = await writeRandomWorkbook(at('1.xlsx'), createRandom(49), [{ name: 'S', rows: 640 }]);
  const fonts = 480 - 1 - 3;
  await editEntry(first, 'xl/styles.xml', (xml) => xml
    .replace('<fonts count="3"><font><sz val="11"/>', `<fonts count="${3 + fonts}"><font><sz val="13"/>`)
    .replace('</fonts>', `${Array.from({ length: fonts }, (_item, index) => `<font><sz val="${20 + index}"/><name val="Arial"/></font>`).join('')}</fonts>`)
    .replace('<cellXfs count="24">', `<cellXfs count="${24 + fonts}">`)
    .replace('</cellXfs>', `${Array.from({ length: fonts }, (_item, index) => `<xf numFmtId="0" fontId="${3 + index}" fillId="0" borderId="0" xfId="0" applyFont="1"/>`).join('')}</cellXfs>`));
  await editEntry(first, SHEET, (xml) => {
    let next = 0;
    return xml.replace(/<c r="(J(?!1")\d+)"[^>]*?(\/>|>.*?<\/c>)/gs, (_cell, reference) => `<c r="${reference}" s="${24 + (next++ % fonts)}"><v>1.5</v></c>`);
  });
  const second = at('2.csv');
  const request = { flow: parityFlow({ chain: 'merge' }, { output: { format: 'xlsx', fieldFormats: [] }, pivots: [] }), filePaths: [first, second] };
  fs.writeFileSync(second, `${HEADERS.join(',')}\r\nUSD,HK,A1,1.50,2026-01-05,12:30,说明,TRUE,OK,3.00,1,备注\r\n`);
  const tooMany = await failureOf(runSingle(dir, 'fonts', request));
  assert.match(tooMany.message, /样式.*2\.csv/s, '没有错位时报的是样式太多');
  assert.equal(tooMany.runContext.inputs[1].rowCount, 1);
  fs.writeFileSync(second, `${HEADERS.join(',')}\r\nUSD,HK,A1,1,234.50,2026-01-05,12:30,说明,TRUE,OK,3.00,1,备注\r\n`);
  const failure = await assertSameFailure(dir, request);
  assert.match(failure.message, /比表头多出/);
  assert.equal(failure.runContext.inputs[1].rowCount, 0);
});

test('csv 里各种出错，两处都错时以靠前的为准：与单线程报同样的错', async (t) => {
  const row = (index) => ['USD', 'HK', `A${index}`, '12.50', '2026-01-05', '12:30', `说明${index}`, 'TRUE', 'OK', '3.00', '1', '备注'].join(',');
  const build = (edits, count = 200) => Buffer.concat([Buffer.from(`${HEADERS.join(',')}\r\n`), ...Array.from({ length: count }, (_item, index) => {
    const line = edits[index] === undefined ? row(index) : edits[index];
    return Buffer.concat([Buffer.isBuffer(line) ? line : Buffer.from(line), Buffer.from('\r\n')]);
  })]);
  const misaligned = 'USD,HK,A1,1,234.50,2026-01-05,12:30,说明,TRUE,OK,3.00,1,备注';
  const tooLong = row(0).replace('说明0', 'x'.repeat(40000));
  const gbk = Buffer.concat([Buffer.from('USD,HK,A1,1,2026-01-05,,'), Buffer.from([0xcb, 0xb5, 0xc3, 0xf7]), Buffer.from(',TRUE,OK,3.00,1,x')]);
  const cases = {
    列错位: [build({ 120: misaligned }), /比表头多出/],
    文字太长: [build({ 120: tooLong }), /./],
    先错位后太长: [build({ 60: misaligned, 150: tooLong }), /比表头多出/],
    先太长后错位: [build({ 60: tooLong, 150: misaligned }), /./],
    同一行既错位又太长: [build({ 120: misaligned.replace('说明', 'x'.repeat(40000)) }), /比表头多出/],
    不是UTF8: [build({ 120: gbk }), /UTF-8/],
    引号没有关闭: [build({ 120: 'USD,HK,"A1,1,2026-01-05' }), /引号/],
    每行都多一列: [build(Object.fromEntries(Array.from({ length: 200 }, (_item, index) => [index, `USD,HK,A${index},1,234.50,2026-01-05,,,,OK,3.00,1,`]))), /比表头多出/],
    只有空行: [Buffer.from('\r\n\r\n,,,\r\n'), /./]
  };
  for (const [name, [content, pattern]] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const at = inputDir(dir);
      fs.writeFileSync(at('1.csv'), build({}, 40));
      fs.writeFileSync(at('2.csv'), content);
      const failure = await assertSameFailure(dir, { flow: parityFlow(), filePaths: [at('1.csv'), at('2.csv')] });
      assert.match(failure.message, pattern);
    });
  }
});

test('单独重读一份文件找原因时，各项检查都照单线程的先后做：报最靠前的那一处，行数与工作表数也相同', async (t) => {
  const dir = temporary(t);
  const at = inputDir(dir);
  const random = createRandom(79);
  const first = await writeRandomWorkbook(at('1.xlsx'), random, [{ name: 'S', rows: 30 }]);
  // 第二张表的表头不同，第三张表写坏了。
  const sheets = await writeRandomWorkbook(at('2.xlsx'), random, [{ name: 'A', rows: 90 }, { name: 'B', rows: 20 }, { name: 'C', rows: 20 }]);
  await editEntry(sheets, 'xl/worksheets/sheet2.xml', editRow(0, (_row, number) => plainRow(number, `<c r="A${number}" t="str"><v>Other</v></c>`)));
  await editEntry(sheets, 'xl/worksheets/sheet3.xml', (xml) => xml.replace('</sheetData>', '</sheetDatas>'));
  // 第 61 个数据行有问题，末尾还有一个没关闭的引号。
  const good = 'USD,HK,A1,1,2026-01-05,,,,OK,3.00,1,x\r\n';
  const writeCsv = (name, bad) => { fs.writeFileSync(at(name), `${HEADERS.join(',')}\r\n${good.repeat(60)}${bad}\r\n${good.repeat(60)}USD,"HK`); return at(name); };
  const cases = [
    [sheets, /sheet「B」表头与流程要求的不一致/, 1],
    [writeCsv('misaligned.csv', 'USD,HK,A1,1,234.50,2026-01-05,12:30,说明,TRUE,OK,3.00,1,备注'), /第 62 行比表头多出/, 1, 60],
    [writeCsv('too-long.csv', good.trim().replace('x', 'x'.repeat(40000))), /超出 Excel 可保真范围/, 1, 61]
  ];
  for (const [second, pattern, sheetCount, rowCount] of cases) {
    const name = path.basename(second);
    const request = { flow: parityFlow(), filePaths: [first, second] };
    const expected = await failureOf(runSingle(dir, `single-${name}`, request));
    assert.match(expected.message, pattern);
    const [, input] = expected.runContext.inputs;
    assert.equal(input.sheetCount, sheetCount, name);
    if (rowCount) assert.equal(input.rowCount, rowCount, name);
    // 分块处理第二份文件时出了意外，要单独重读：xlsx 是第一块的内容传坏了（只有一个处理线程，块按先后到），csv 是这一次没打开。
    let reached = false;
    let failed = false;
    const wrap = (port) => ({
      on: (event, listener) => port.on(event, (received) => {
        const { type, sourceId, bytes } = received.message;
        if (type === 'source' && sourceId === 1) reached = true;
        if (type === 'chunk' && reached && !failed && name.endsWith('.xlsx')) { failed = true; bytes.fill(0x3c, 40, 44); }
        listener(received);
      }),
      postMessage: (message, transfer) => port.postMessage(message, transfer)
    });
    const open = t.mock.method(fs.promises, 'open', async () => { failed = true; throw Object.assign(new Error('EIO: i/o error, open'), { code: 'EIO' }); });
    assert.deepEqual(await failureOf(runParallel(dir, `parallel-${name}`, request, openLocalThreads(1, { wrap }))), expected, name);
    open.mock.restore();
    assert.ok(failed, name);
  }
});

test('csv 在读取途中被换成另一份大小、修改时间都相同的文件：几遍读到的内容不同就报错，不会拼在一起输出', async (t) => {
  const [amount, balance, count] = ['Amount', 'Balance', 'Count'].map((name) => HEADERS.indexOf(name));
  const rows = [HEADERS, ...Array.from({ length: 300 }, (_item, index) => ['USD', 'HK', `A${1000 + index}`, `${1000 + index}.50`, '2026-01-05', '12:30', '说明', 'TRUE', 'OK', `${2000 + index}.75`, '12', '备注'])];
  const build = (editCells = (cells) => cells) => rows.map((cells, index) => editCells([...cells], index).join(',')).join('\r\n');
  const good = build();
  const swapped = build((cells) => { [cells[amount], cells[balance]] = [cells[balance], cells[amount]]; return cells; });
  const cases = {
    // 旧表头配上新数据，金额就归到别的列上了。
    列序不同: { before: good, after: swapped, codes: ['TABLE_FILE_INPUT_CHANGED', 'TABLE_FILE_HEADER_MISMATCH'] },
    // 只有一次打开时看到的是列序对的那一份。
    '列序不同，随后又换了回来': { before: swapped, after: good, back: true, codes: ['TABLE_FILE_INPUT_CHANGED', 'TABLE_FILE_HEADER_MISMATCH'] },
    // 列数核对看的是改好的那一份，写出的却是有一行错位的。
    一行的金额多了没加引号的逗号: {
      before: build((cells, index) => { if (index === 200) { cells[amount] = `1,${cells[amount].slice(1)}`; cells[count] = '1'; } return cells; }),
      after: good,
      codes: ['TABLE_FILE_INPUT_CHANGED', 'TABLE_FILE_CSV_MISALIGNED']
    }
  };
  for (const [name, { before, after, back = false, codes }] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const at = inputDir(dir);
      const filePath = at('1.csv');
      const when = new Date(Date.UTC(2026, 0, 5));
      let refused = false; // Windows 可能不让替换正打开着的文件：那一次换不成，也就没有这种情形
      const write = (content) => {
        fs.writeFileSync(at('next'), content);
        fs.utimesSync(at('next'), when, when);
        try { fs.renameSync(at('next'), filePath); } catch (error) {
          if (process.platform !== 'win32') throw error;
          refused = true;
        }
      };
      assert.equal(Buffer.byteLength(before), Buffer.byteLength(after));
      const request = { flow: parityFlow(), filePaths: [filePath] };
      write(good);
      const single = await runSingle(dir, 'single', request);

      // 读一份 csv 要打开它好几次（认格式、找表头、整份核对、切块）：每一次打开之前各换一次。
      let swapAt = 0;
      let opened = 0;
      const { openSync } = fs;
      const { open } = fs.promises;
      const beforeOpen = (target) => {
        if (path.resolve(String(target)) !== path.resolve(filePath)) return;
        opened += 1;
        if (opened === swapAt) write(after);
        if (back && opened === swapAt + 1) write(before);
      };
      inner.mock.method(fs, 'openSync', (target, ...rest) => { beforeOpen(target); return openSync(target, ...rest); });
      inner.mock.method(fs.promises, 'open', (target, ...rest) => { beforeOpen(target); return open(target, ...rest); });
      const seen = [];
      for (swapAt = 1; ; swapAt += 1) {
        write(before);
        opened = 0;
        const outcome = await runParallel(dir, `parallel-${swapAt}`, request, openLocalThreads(2)).catch((error) => error);
        // 要么报错，要么输出的就是没有问题的那一份。
        if (outcome instanceof Error) seen.push(outcome.code);
        else await assertSameOutputs(outcome.outputDir, single.outputDir, `第 ${swapAt} 次打开之前换掉`);
        if (opened < swapAt) break; // 这一次没有轮到换：每一次打开都试过了
      }
      if (!refused) assert.deepEqual([...new Set(seen)].sort(), [...codes].sort());
    });
  }
});

test('csv 里一行特别长：引号没有关闭的不再往下积攒，与单线程报同样的错；真有这么长的一行改用一个线程', { timeout: 120000 }, async (t) => {
  const HEADER = `${HEADERS.join(',')}\r\n`;
  const good = 'USD,HK,A1,1,2026-01-05,,,,OK,3.00,1,x\r\n';
  const open = 'USD,HK,"start\r\n';
  const filler = (bytes) => 'x,y\r\n'.repeat(Math.ceil(bytes / 5));
  const MIB = 1024 ** 2;
  const cases = {
    // 一条记录最长 16 Mi 个字符，每 16 Ki 个字符核对一次：过了这个长度，后面不远处又有一个位置不对的引号，先报的是太长。
    过长与引号错误挨着: [`${HEADER}${good}${open}${filler(16 * MIB + 20 * 1024)}USD,"foo,bar"\r\n${good}`, 'EXECUTION_ROW_MEMORY_LIMIT'],
    引号一直没有关闭: [`${HEADER}${good}${open}${filler(40 * MIB)}`, 'EXECUTION_ROW_MEMORY_LIMIT'],
    到文件末尾才发现没有关闭: [`${HEADER}${good}${open}${filler(9 * MIB)}`, 'CSV_QUOTE_AMBIGUOUS']
  };
  for (const [name, [content, code]] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const filePaths = [inputDir(dir)('1.csv')];
      fs.writeFileSync(filePaths[0], content);
      const request = { flow: parityFlow(), filePaths, chunkBytes: {} };
      const expected = await failureOf(runSingle(dir, 'single', request));
      assert.deepEqual([expected.code, expected.runContext.inputRowCount], [code, 1]);
      const pushed = [];
      const { push } = CsvChunker.prototype;
      inner.mock.method(CsvChunker.prototype, 'push', function count(bytes) { pushed.push(bytes.length); return push.call(this, bytes); });
      assert.deepEqual(await failureOf(runParallel(dir, 'parallel', request)), expected);
      assert.ok(pushed.reduce((sum, length) => sum + length, 0) <= 10 * MIB, '停在能认出太长的地方，不把后面的都攒在内存里');
    });
  }
  const dir = temporary(t);
  const filePaths = [inputDir(dir)('1.csv')];
  fs.writeFileSync(filePaths[0], `${HEADER}${good}USD,HK,"${filler(9 * MIB)}",1,2026-01-05,,,,OK,3.00,1,x\r\n${good}`);
  await assertFallback(dir, { flow: parityFlow(), filePaths, chunkBytes: {} }, openLocalThreads(2), /^csv 里有特别长的一行（1\.csv）$/);
});

test('xlsx 里有超过 65536 个字符的属性或注释：单线程不接受，多线程也不能当成没事', async (t) => {
  const sqref = Array.from({ length: 10500 }, (_item, index) => `B${(index + 1) * 2}`).join(' ');
  const formatting = `<conditionalFormatting sqref="${sqref}"><cfRule type="expression" priority="1"><formula>TRUE</formula></cfRule></conditionalFormatting>`;
  const cases = {
    '行之间的注释很长，「<」后面有空白': [2, (xml) => xml.replace('</sheetData>', `< \t!--${'"注释" '.repeat(14000)}--></sheetData>`), /注释/],
    '单元格里的注释很长，「<」后面有空白': [2, editRow(1, (row, number) => plainRow(number, `<c r="A${number}" t="str"><v>U< !--${'"注释" '.repeat(14000)}-->SD</v></c>`)), /注释/],
    条件格式的范围很长: [2, (xml) => xml.replace('</sheetData>', `</sheetData>${formatting}`)],
    空白工作表的条件格式范围很长: [0, (xml) => xml.replace(/<sheetData>.*<\/sheetData>/s, `<sheetData><row r="1"/></sheetData>${formatting}`)],
    // 引号少写一个，后面的行都并进一个属性：只剩一行，进出的行数却对得上。
    几百行被并进一个单引号属性: [400, (xml) => editRow(1, (row) => row.replace('<row ', "<row x='"))(xml.replaceAll("'", '')).replace('</sheetData>', "<row r=\"9999\"' ht=\"15\"/></sheetData>")]
  };
  for (const [name, [rows, edit, reason = /特别长的内容/]] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const filePath = await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(73), [{ name: 'S', rows }]), SHEET, edit);
      const request = { flow: parityFlow(), filePaths: [filePath] };
      assert.equal((await failureOf(runSingle(dir, 'single', request))).code, 'TOOLBOX_XLSX_FORMAT_INVALID');
      await assertFallback(dir, { ...request, chunkBytes: {} }, openLocalThreads(2), reason);
    });
  }
});

test('没有表头的工作表也照单线程的严格程度读：表头与全部数据都被并进一个属性时，不能当成空白工作表跳过', async (t) => {
  const dir = temporary(t);
  const blanks = Array.from({ length: 5000 }, (_item, index) => `<row r="${index + 1}"/>`).join('');
  // 少写一个引号，剩下的只有空行；这个属性刚刚超过 65536 个字符，分段大一点就看不出来。
  const filePath = await editEntry(
    await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(89), [{ name: 'S1', rows: 30 }, { name: 'S2', rows: 400 }]), 'xl/worksheets/sheet2.xml',
    (xml) => xml.replaceAll("'", '').replace(/<sheetData>(.*)<\/sheetData>/s, (_all, rows) =>
      `<sheetData>${blanks}<row r="5001" spans='1:2>${rows.slice(0, rows.indexOf('</row>', 67500) + 6)}<row r="9999"' ht="15"/></sheetData>`)
  );
  const request = { flow: parityFlow(), filePaths: [filePath] };
  assert.equal((await assertSameFailure(dir, request)).code, 'TOOLBOX_XLSX_FORMAT_INVALID');
  await assertFallback(dir, { ...request, chunkBytes: {} }, openLocalThreads(2), /特别长的内容/);
});

test('表头之前有好几块没有内容的行：照样找得到表头，输出相同；这些行的行号接不上时与单线程报同样的错', async (t) => {
  const blank = (number) => `<row r="${number}"${number % 3 ? '' : ' ht="20" customHeight="1"'}><c r="A${number}"/><c r="B${number}" t="inlineStr"><is><t></t></is></c></row>`;
  const blanks = Array.from({ length: 150 }, (_item, index) => blank(index + 1));
  const build = async (dir, rows) => ({
    flow: parityFlow(),
    filePaths: [await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(133), [{ name: 'S1', rows: 80, leadingBlankRows: 150 }, { name: 'S2', rows: 40 }]),
      SHEET, (xml) => xml.replace('<sheetData>', `<sheetData>${rows.join('')}`))]
  });
  const complete = temporary(t);
  await assertParity(complete, await build(complete, blanks));
  for (const [name, rows] of Object.entries({
    空行之间: blanks.with(100, blank(100)),
    最后一个空行与表头: blanks.with(149, blank(151))
  })) {
    const dir = temporary(t);
    assert.equal((await assertSameFailure(dir, await build(dir, rows))).code, 'TOOLBOX_XLSX_FORMAT_INVALID', name);
  }
});

test('工作表开头的标签里有「>」：不能停在那里切，否则后面整块的行会并进一个属性，行数却照样对得上', async (t) => {
  const dir = temporary(t);
  let size = 0;
  const filePath = await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(91), [{ name: 'S', rows: 60 }]), SHEET, (xml) => {
    size = xml.length;
    return xml.replaceAll("'", '').replace('<sheetData>', "<sheetData x='>'>").replace('</sheetData>', "<row r=\"9999\" x=' >'/></sheetData><foo x=' />'/>");
  });
  const request = { flow: parityFlow(), filePaths: [filePath] };
  assert.ok((await runSingle(dir, 'single', request)).inputRowCount > 50);
  // 正好切成两块：第二块从头到尾都在那个属性里面。
  await assertFallback(dir, { ...request, chunkBytes: { xlsx: Math.floor(size * 0.6) } }, openLocalThreads(2), /不常见/);
});

test('切块时看到了行，处理线程却说一行也没有：不能当成没有数据；重读一遍没有找到错，行数照记处理完的', async (t) => {
  const dir = temporary(t);
  let count = 0;
  let settled = 0; // 前两块的行数
  const forgetful = (port) => ({
    on: (event, listener) => port.on(event, listener),
    postMessage: (message, transfer) => {
      const { result } = message;
      count += result && result.readRowCount > 0 ? 1 : 0;
      if (count < 3 && result && result.outputs) settled += result.rowCount;
      if (count !== 3 || !result || !result.outputs) { port.postMessage(message, transfer); return; }
      port.postMessage({ ...message, result: { ...result, rowCount: 0, splitRowCount: 0, readRowCount: 0, firstRow: 0, lastRow: 0, nonNumeric: [], unmatched: [],
        styleEvents: [], outputs: result.outputs.map((output) => ({ ...output, rowCount: 0 })) } });
    }
  });
  const filePaths = [await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(93), [{ name: 'S', rows: 120 }])];
  const { runContext } = await assertFallback(dir, { flow: parityFlow(), filePaths }, openLocalThreads(1, { wrap: forgetful }), /不能分成几块/);
  assert.ok(settled > 0 && settled < 100);
  assert.equal(runContext.inputRowCount, settled);
});

test('xlsx 在读取途中被原地改写：要么报错或改用一个线程，要么输出完整的某一份，不会旧表头配新数据，也不会漏行、漏掉整张表', async (t) => {
  const [amount, balance, memo] = ['Amount', 'Balance', 'Memo'].map((name) => HEADERS.indexOf(name));
  const swapColumns = (values) => values.with(amount, values[balance]).with(balance, values[amount]);
  const line = (number, values) => plainRow(number, values.map((value, column) => `<c r="${String.fromCharCode(65 + column)}${number}" t="inlineStr"><is><t>${value}</t></is></c>`).join(''));
  // 一张表的各行：表头与 count 行数据。
  const sheet = (count, edit = (values) => values) => [HEADERS, ...Array.from({ length: count }, (_item, index) => (
    ['USD', 'HK', `A${1000 + index}`, `${1000 + index}.50`, '2026-01-05', '12:30', '说明', 'TRUE', 'OK', `${2000 + index}.75`, '12', '备注']
  ))].map((values, index) => line(1 + index, edit(values))).join('');
  // [原来的各张表, 改写成的各张表, 过几次读取又改回来]。九百行要分几次才读得完，表头与数据可能取自不同的版本。
  const cases = {
    两列对调: [[sheet(900)], [sheet(900, swapColumns)], Infinity],
    '两列对调，随后改了回来': [[sheet(900)], [sheet(900, swapColumns)], 1],
    '列序原来不对，有一会儿是对的': [[sheet(900, swapColumns)], [sheet(900)], 1],
    第二张表变成空的: [[sheet(20), sheet(20)], [sheet(20, (values) => values.with(memo, '改过')), ''], Infinity],
    '第二张表变成空的，随后改了回来': [[sheet(20), sheet(20)], [sheet(20), ''], 1]
  };
  for (const [name, [before, after, lasting]] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const at = inputDir(dir);
      // 两份文件逐个部分的长度都相同（短的补上空白），只有工作表的内容不同；都不压缩，改写之后照原来的位置也读得出来。
      const build = async (fileName, sheets) => {
        await writeRandomWorkbook(at(fileName), createRandom(95), sheets.map((_rows, index) => ({ name: `S${index}`, rows: 1 })));
        for (const [index, rows] of sheets.entries()) {
          const blank = ' '.repeat(Math.max(Buffer.byteLength(before[index]), Buffer.byteLength(after[index])) - Buffer.byteLength(rows));
          await editEntry(at(fileName), `xl/worksheets/sheet${index + 1}.xml`, (xml) => xml.replace(/<sheetData>.*<\/sheetData>/s, `<sheetData>${rows}${blank}</sheetData>`));
        }
        return fs.readFileSync(await withoutCompression(at(fileName)));
      };
      const filePath = at('1.xlsx');
      const contents = [await build('2.xlsx', after), await build('1.xlsx', before)].reverse();
      assert.equal(contents[0].length, contents[1].length);
      const request = { flow: parityFlow(), filePaths: [filePath] };
      // 改写后没有改回来的，整份都是新内容也算对。表头不对的那一份本来就不会有输出。
      const complete = [];
      for (const [index, content] of contents.slice(0, lasting === Infinity ? 2 : 1).entries()) {
        fs.writeFileSync(filePath, content);
        const single = await runSingle(dir, `single-${index}`, request).catch(() => null);
        if (single) complete.push(single.outputDir);
      }
      const isComplete = async (outputDir) => {
        for (const expected of complete) {
          const same = await assertSameOutputs(outputDir, expected).then(() => true, () => false);
          if (same) return true;
        }
        return false;
      };

      // 只数输入文件的读取，回读输出文件的不算。
      let swapAt = 0;
      let reads = 0;
      const { read } = fs;
      const { ino } = fs.statSync(filePath, { bigint: true });
      const reading = inner.mock.method(fs, 'read', (fd, ...args) => {
        if (fs.fstatSync(fd, { bigint: true }).ino === ino) {
          reads += 1;
          if (reads === swapAt) fs.writeFileSync(filePath, contents[1]);
          if (reads === swapAt + lasting) fs.writeFileSync(filePath, contents[0]);
        }
        return read(fd, ...args);
      });
      const reasons = new Set();
      for (swapAt = 1; ; swapAt += 1) {
        fs.writeFileSync(filePath, contents[0]);
        reads = 0;
        reading.mock.resetCalls(); // 不留着每次读取的缓冲区
        const outcome = await runParallel(dir, `parallel-${swapAt}`, { ...request, chunkBytes: { xlsx: 60000 } }, openLocalThreads(2)).catch((error) => error);
        if (outcome instanceof Error) reasons.add(outcome.reason || outcome.code);
        else assert.ok(await isComplete(outcome.outputDir), `第 ${swapAt} 次读取之前改写，输出的不是完整的某一份`);
        if (reads < swapAt) break; // 这一次没有轮到改写：每一次读取都试过了
      }
      assert.ok(swapAt > 10, `读了 ${swapAt} 次`);
      assert.ok(reasons.has('工作表的内容与文件里记的校验值对不上（1.xlsx）'), [...reasons].join('、'));
    });
  }
});

test('每份文件读之前、读完之后都核对它还是不是点运行时的那一份：变了、读不到了都报错；只是一时读不到不算', async (t) => {
  const dir = temporary(t);
  const at = inputDir(dir);
  const random = createRandom(109);
  const originals = [await writeRandomWorkbook(at('1.xlsx'), random, [{ name: 'S', rows: 60 }]), writeRandomCsv(at('2.csv'), random, 60)];
  const expected = await runSingle(dir, 'single', { flow: parityFlow(), filePaths: originals });
  const rowCounts = expected.inputs.map(({ rowCount }) => rowCount);
  // 核对版本时的每次查询看到什么：文件 → answer(实际查到的)。
  const answers = new Map();
  const { stat } = fs.promises;
  t.mock.method(fs.promises, 'stat', async (target, ...rest) => {
    const found = await stat(target, ...rest);
    return rest.length > 0 && answers.has(target) ? answers.get(target)(found) : found;
  });
  const changed = (found) => Object.assign(found, { mtimeNs: found.mtimeNs + 1n });
  const missing = () => { throw new Error('ENOENT'); };
  const cases = [];
  // 每份文件核对几次：一个线程时读之前、读完之后；几个线程时打开前后、读完之后。
  for (const [engine, runWith, checks] of [['一个线程', runSingle, 2], ['几个线程', runParallel, 3]]) {
    for (const index of originals.keys()) {
      const add = (name, answer, what, finished) => cases.push({ label: `${engine}-${index}-${name}`, runWith, checks, index, answer, what, finished });
      for (let from = 1; from <= checks; from += 1) {
        add(`第 ${from} 次变了`, (count, found) => (count < from ? found : changed(found)), '被改动过', from === checks);
        add(`第 ${from} 次读不到了`, (count, found) => (count < from ? found : missing()), '读不到了', from === checks);
      }
      add('每次都有一时读不到', (count, found) => (count % 2 === 1 ? missing() : found));
    }
  }
  // 各用一份拷贝，同时进行。
  await Promise.all(cases.map(async ({ label, runWith, checks, index, answer, what, finished }) => {
    const copies = path.join(dir, `in-${label}`);
    fs.mkdirSync(copies);
    const filePaths = originals.map((filePath) => path.join(copies, path.basename(filePath)));
    filePaths.forEach((filePath, which) => fs.copyFileSync(originals[which], filePath));
    const inputVersions = await inputVersionsOf(filePaths, () => {});
    let count = 0;
    answers.set(filePaths[index], (found) => answer(count += 1, found));
    const running = runWith(dir, label, { flow: parityFlow(), filePaths, inputVersions });
    if (!what) {
      await assertSameOutputs((await running).outputDir, expected.outputDir, label);
      assert.equal(count, checks * 2, label);
      return;
    }
    const { code, message, detailLines, runContext } = await failureOf(running);
    assert.deepEqual([code, message], ['TABLE_FILE_INPUT_CHANGED', `文件「${path.basename(filePaths[index])}」在处理途中${what}，本次没有输出任何文件`], label);
    assert.ok(detailLines.some((text_) => text_.includes('重新导入')), label);
    assert.deepEqual(runContext.inputs.map(({ rowCount }) => rowCount), rowCounts.map((rowCount, which) => (which < index || (which === index && finished) ? rowCount : 0)), label);
    assertNothingLeft(path.join(dir, label));
  }));
});

test('处理途中核对文件时读不到、这时取消：不再试，报已取消', async (t) => {
  const dir = temporary(t);
  const filePath = writeRandomCsv(inputDir(dir)('1.csv'), createRandom(149), 60);
  const inputVersions = await inputVersionsOf([filePath], () => {});
  const { stat } = fs.promises;
  for (const [engine, runWith] of [['一个线程', runSingle], ['几个线程', runParallel]]) {
    const cancelToken = { cancelled: false };
    let looked = 0;
    const mocked = t.mock.method(fs.promises, 'stat', async (target, ...rest) => {
      if (rest.length === 0 || target !== filePath) return stat(target, ...rest);
      looked += 1;
      cancelToken.cancelled = true;
      throw new Error('EBUSY');
    });
    const { code } = await failureOf(runWith(dir, engine, { flow: parityFlow(), filePaths: [filePath], inputVersions, cancelToken }));
    mocked.mock.restore();
    assert.deepEqual([code, looked], ['TABLE_FILE_CANCELLED', 1], engine);
    assertNothingLeft(path.join(dir, engine));
  }
});

test('读不下去、内容有错的文件其实已经变了：报文件变了，读到的错不作数', async (t) => {
  const dir = temporary(t);
  const at = inputDir(dir);
  const random = createRandom(127);
  const workbook = async (name, edit) => editEntry(await writeRandomWorkbook(at(name), random, [{ name: 'S', rows: 60 }]), SHEET, editRow(40, edit));
  const inputs = {
    结构坏了: await workbook('1.xlsx', (_row, number) => `<row r="${number}"><c r="A${number}"><v>1</c></row>`),
    公式没有结果: await workbook('2.xlsx', (_row, number) => plainRow(number, `<c r="A${number}"><f>1+1</f></c>`)),
    列错了位: writeRandomCsv(at('3.csv'), random, 60)
  };
  inputs.表头不同 = writeRandomCsv(at('4.csv'), random, 60);
  fs.writeFileSync(inputs.表头不同, fs.readFileSync(inputs.表头不同, 'utf8').replace('Memo', '备注'));
  inputs.工作表的表头不同 = await editEntry(await writeRandomWorkbook(at('5.xlsx'), random, [{ name: 'S', rows: 60 }]), SHEET, editRow(0, (row) => row.replace(/<c r="A(\d+)".*?<\/c>/s, '<c r="A$1" t="inlineStr"><is><t>别的列</t></is></c>')));
  fs.appendFileSync(inputs.列错了位, '\r\nUSD,HK,A1,1,234.50,2026-01-05,12:30,说明,TRUE,OK,3.00,1,备注\r\n');
  const { stat } = fs.promises;
  for (const [name, filePath] of Object.entries(inputs)) {
    const request = { flow: parityFlow(), filePaths: [filePath], inputVersions: await inputVersionsOf([filePath], () => {}) };
    for (const [engine, runWith, opening] of [['一个线程', runSingle, 1], ['几个线程', runParallel, 2]]) {
      const label = `${name}-${engine}`;
      const unchanged = await failureOf(runWith(dir, label, request));
      assert.notEqual(unchanged.code, 'TABLE_FILE_INPUT_CHANGED', label);
      let count = 0;
      const mocked = t.mock.method(fs.promises, 'stat', async (target, ...rest) => {
        const found = await stat(target, ...rest);
        if (rest.length > 0 && target === filePath && (count += 1) > opening) found.size += 1n;
        return found;
      });
      const { code, runContext } = await failureOf(runWith(dir, label, request));
      mocked.mock.restore();
      assert.equal(code, 'TABLE_FILE_INPUT_CHANGED', label);
      assert.ok(runContext.inputRowCount <= unchanged.runContext.inputRowCount, `${label}：记了 ${runContext.inputRowCount} 行`);
    }
  }
});

test('后一份文件在读到它之前已经换掉、前一份还没处理完又换了回来：照样认得出，换上去的内容不会当成点运行时的那一份', { timeout: 30000 }, async (t) => {
  // 读完第二份的标志：xlsx 的行都在那一块里了；csv 另有一遍整份核对。
  for (const [extension, lastRead] of [['.xlsx', 'chunk'], ['.csv', 'shape']]) {
    const dir = temporary(t);
    const at = inputDir(dir);
    const build = (name, seed) => (extension === '.csv'
      ? writeRandomCsv(at(`${name}.csv`), createRandom(seed), 60) : writeRandomWorkbook(at(`${name}.xlsx`), createRandom(seed), [{ name: 'S', rows: 60 }]));
    const filePaths = [await build('1', 1), await build('2', 2)];
    const other = await build('3', 3);
    const [, second] = filePaths;
    const request = { flow: parityFlow(), filePaths, inputVersions: await inputVersionsOf(filePaths, () => {}), chunkBytes: {} };
    fs.renameSync(second, `${second}.old`);
    fs.copyFileSync(other, second);
    // 第一份的结果先压着，等第二份读完、换了回来再放行；一直没有读第二份的（已经认出来了），过一会儿放行。
    let held = [];
    const restore = () => {
      if (!held) return;
      fs.renameSync(second, `${second}.new`);
      fs.renameSync(`${second}.old`, second);
      const posts = held;
      held = null;
      posts.forEach((post) => post());
    };
    const timer = setTimeout(restore, 1500);
    const wrap = (port) => {
      const asked = new Map(); // 第几次提问 → [类型, 第几张表]
      return {
        on: (event, listener) => port.on(event, (received) => {
          asked.set(received.id, [received.message.type, received.message.sheetId || received.message.shapeId]);
          listener(received);
        }),
        postMessage: (message, transfer) => {
          const [type, sheetId] = asked.get(message.id);
          const post = () => port.postMessage(message, transfer);
          if (held && type === 'chunk' && sheetId === 1) { held.push(post); return; }
          post();
          if (type === lastRead && sheetId === 2) restore();
        }
      };
    };
    const { code, message } = await failureOf(runParallel(dir, 'parallel', request, openLocalThreads(3, { wrap })));
    clearTimeout(timer);
    assert.deepEqual([code, message], ['TABLE_FILE_INPUT_CHANGED', `文件「2${extension}」在处理途中被改动过，本次没有输出任何文件`]);
  }
});

test('csv 正在被别的程序往后写：报文件变了，不跟着读下去，也不说成原有的内容有错、不多记行数', async (t) => {
  const dir = temporary(t);
  const { readSync } = fs;
  const cases = [];
  for (const [name, more] of [['另起几千行', '\r\nUSD,HK,A1,1,2026-01-05,,,,OK,3.00,1,x'.repeat(4000)], ['接在最后一行后面', ',1,2']]) {
    // 第几遍从头读时刚打开就开始往后写：几个线程时先找表头，再整份核对列数。
    for (const [engine, runWith, time] of [['一个线程', runSingle, 1], ['几个线程', runParallel, 1], ['几个线程', runParallel, 2]]) cases.push([`${engine}-${name}-${time}`, more, runWith, time]);
  }
  for (const [label, more, runWith, time] of cases) {
    const filePath = writeRandomCsv(inputDir(dir)('1.csv'), createRandom(99), 400);
    fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf8').trimEnd());
    const request = { flow: parityFlow(), filePaths: [filePath], inputVersions: await inputVersionsOf([filePath], () => {}) };
    const { inputRowCount } = await runWith(dir, `${label}-不变`, request);
    const { ino, size } = fs.statSync(filePath);
    let count = 0;
    const mocked = t.mock.method(fs, 'readSync', (fd, buffer, offset, length, ...rest) => {
      if (length >= size && fs.fstatSync(fd).ino === ino && (count += 1) === time) fs.appendFileSync(filePath, more);
      return readSync(fd, buffer, offset, length, ...rest);
    });
    const { code, message, runContext } = await failureOf(runWith(dir, label, request));
    mocked.mock.restore();
    assert.deepEqual([code, message], ['TABLE_FILE_INPUT_CHANGED', '文件「1.csv」在处理途中被改动过，本次没有输出任何文件'], label);
    assert.ok(count >= time && runContext.inputRowCount <= inputRowCount, `${label}：原有 ${inputRowCount} 行，记了 ${runContext.inputRowCount} 行`);
    assertNothingLeft(path.join(dir, label));
  }
});

// 在 filePath 第一张表末尾加 count 行，每行有两格引用同一段 length 个字的共享字符串：文件里很短，展开后很长。
async function withRepeatedText(filePath, count, length) {
  let index = 0;
  await editEntry(filePath, 'xl/sharedStrings.xml', (xml) => {
    index = xml.match(/<si>/g).length;
    return xml.replace('</sst>', `<si><t>${'备注'.repeat(length / 2)}</t></si></sst>`);
  });
  return editEntry(filePath, SHEET, (xml) => {
    const last = Number(xml.match(/<row r="(\d+)"/g).at(-1).match(/\d+/)[0]);
    const cell = (reference) => `<c r="${reference}" t="s"><v>${index}</v></c>`;
    return xml.replace('</sheetData>', `${Array.from({ length: count }, (_item, at) => plainRow(last + 1 + at, `${cell(`G${last + 1 + at}`)}${cell(`L${last + 1 + at}`)}`)).join('')}</sheetData>`);
  });
}

test('csv 表头里有空白列、引号与换行，表头前有空行：照样分块处理，输出相同', async (t) => {
  const rows = (tail) => Array.from({ length: 300 }, (_item, index) => `${['USD', 'HKD', 'NONE'][index % 3]},HK,${index}.5${tail}`);
  const cases = {
    行尾多逗号: ['Currency,Region,Amount,,', ',,', ['Currency', 'Region', 'Amount']],
    中间有空白列: ['Currency,,Amount', '', ['Currency', '', 'Amount']],
    表头前有空行: ['\r\n,,\r\nCurrency,Region,Amount', '', ['Currency', 'Region', 'Amount']],
    '带 BOM、引号与换行': ['\ufeff"Currency","Reg\nion",Amount', '', ['Currency', 'Reg\nion', 'Amount']]
  };
  for (const [name, [header, tail, expectedHeaders]] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const filePath = inputDir(dir)('1.csv');
      fs.writeFileSync(filePath, [header, ...rows(tail)].join('\r\n'));
      const output = { format: 'xlsx', fieldFormats: [{ field: 'Amount', type: 'number' }] };
      await assertParity(dir, { flow: parityFlow({}, { expectedHeaders, output, pivots: [] }), filePaths: [filePath] });
    });
  }
});

test('一块展开后有好几兆文字：分几次压缩，输出相同', async (t) => {
  const dir = temporary(t);
  const filePath = await withRepeatedText(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(67), [{ name: 'S', rows: 20 }]), 1500, 1600);
  await assertParity(dir, { flow: parityFlow(), filePaths: [filePath], chunkBytes: {} });
});

// 共享字符串里的长文字，每引用一次就要另抄一份：几千行就有几百兆
test('数透表超限、要逐行重放的那一块里，没有写到任何文件的行不交给协调线程：里面可能有很多长文字', async (t) => {
  const dir = temporary(t);
  const at = inputDir(dir);
  const long = '长'.repeat(30000);
  let longIndex = 0;
  const input = await editEntry(await writeRandomWorkbook(at('1.xlsx'), createRandom(131), [{ name: 'S', rows: 3 }]), 'xl/sharedStrings.xml', (xml) => {
    longIndex = (xml.match(/<si>/g) || xml.match(/<si\b/g)).length;
    return xml.replace('</sst>', `<si><t>${long}</t></si></sst>`);
  });
  const text = (column, number, value) => `<c r="${column}${number}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const shared = (column, number) => `<c r="${column}${number}" t="s"><v>${longIndex}</v></c>`;
  // 前 101 行是 USD，说明各不相同，超过列字段的上限；其后是另一种币种，账号都是那段长文字
  const rowOf = (index) => {
    const number = 1000 + index;
    return index < 101 ? plainRow(number, text('A', number, 'USD') + text('C', number, `A${index}`) + text('L', number, `M${index}`))
      : plainRow(number, text('A', number, 'ZZZ') + shared('C', number) + text('L', number, 'M0'));
  };
  await editEntry(input, SHEET, (xml) => xml.replace('</sheetData>', `${Array.from({ length: 101 + 700 }, (_item, index) => rowOf(index)).join('')}</sheetData>`).replace(/<dimension[^>]*>/, ''));
  const pivots = [{ sheetName: '按说明', rowFields: ['Account'], columnField: 'Memo', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true }];
  let replayed = null;
  const watched = (port) => ({
    on: (event, listener) => port.on(event, listener),
    postMessage: (message, transfer) => {
      if (message.result && message.result.rows) replayed = message.result.rows;
      port.postMessage(message, transfer);
    }
  });
  const flow = parityFlow({}, { pivots, alsoOutputMerged: false });
  await assertParity(dir, { flow, filePaths: [input], chunkBytes: {} }, [openLocalThreads(2, { wrap: watched })]);
  assert.ok(replayed.length >= 101 && replayed.every(([group, texts]) => group >= 0 && texts.every((value) => value.length < 100)), '没有命中分组的行不交');
});

test('会用完线程内存的不硬做，改用一个线程：展开后的文字、一块里的数透行、数透表合计、样式太多', async (t) => {
  const random = createRandom(71);
  const flow = parityFlow();
  const byAccount = (count) => ({ pivots: Array.from({ length: count }, (_item, index) => ({ sheetName: `按账号${index}`, rowFields: ['Account'], columnField: '', valueFields: [{ field: 'Amount', agg: 'sum' }], filters: [], totalRow: true })) });
  const accounts = (at, count) => {
    fs.writeFileSync(at('1.csv'), [HEADERS.join(','), ...Array.from({ length: count }, (_item, index) => `USD,HK,A${100000 + index},1,,,,,OK,2,3,`)].join('\r\n'));
    return [at('1.csv')];
  };
  const cases = {
    文字: async (at) => [{ flow, filePaths: [await withRepeatedText(await writeRandomWorkbook(at('1.xlsx'), random, [{ name: 'S', rows: 20 }]), 4000, 3000)] }, /^有很多单元格的文字特别长（1\.xlsx）$/],
    一块里的数透行: (at) => [{ flow: parityFlow({}, byAccount(10)), filePaths: accounts(at, 6000) }, /^数透表的行太多（1\.csv）$/],
    数透表合计: (at) => [{ flow: parityFlow({}, byAccount(1)), filePaths: accounts(at, 100), pivotMemoryLimit: 40000 }, /^数透表的行太多$/],
    csv的汇总文件: (at) => [{ flow: parityFlow({}, { ...byAccount(1), output: { format: 'csv', fieldFormats: [] } }), filePaths: accounts(at, 100), pivotMemoryLimit: 80000 }, /^数透表的行太多$/],
    样式: async (at) => [{ flow, filePaths: [await editEntry(await writeRandomWorkbook(at('1.xlsx'), random, [{ name: 'S', rows: 20 }]), 'xl/styles.xml', (xml) => xml.replace('</styleSheet>', `${' '.repeat(4 * 1024 * 1024)}</styleSheet>`))] }, /^文件里的样式特别多（1\.xlsx）$/]
  };
  for (const [name, prepare] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const [request, reason] = await prepare(inputDir(dir));
      await assertFallback(dir, { chunkBytes: {}, ...request }, openLocalThreads(2), reason);
    });
  }
  // 同样的数透表写进 xlsx 时不必整个放在内存里，在上限之内。
  const dir = temporary(t);
  await assertParity(dir, { flow: parityFlow({}, byAccount(1)), filePaths: accounts(inputDir(dir), 100), pivotMemoryLimit: 80000 });
});

test('没有压缩的 xlsx 照样分成几块读完', { timeout: 60000 }, async (t) => {
  const dir = temporary(t);
  const filePath = await withoutCompression(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(61), [{ name: 'S', rows: 900 }]));
  assert.ok(fs.statSync(filePath).size > 256 * 1024, '比事先试切的那一段长');
  await assertParity(dir, { flow: parityFlow(), filePaths: [filePath] });
});

test('第一块迟迟写不出来时，后面写好的攒到上限就不再往下读；上限再小也做得完', { timeout: 60000 }, async (t) => {
  const dir = temporary(t);
  const filePaths = [await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(79), [{ name: 'S', rows: 1500 }])];
  let chunkCount = 0;
  let countWhenIdle = 0;
  let held = null;
  // 扣住第一块写好的内容，直到不再有新的块派下来。
  const release = () => {
    if (chunkCount !== countWhenIdle) { countWhenIdle = chunkCount; setTimeout(release, 150); return; }
    held.port.postMessage(held.message, held.transfer);
  };
  const slowFirst = (port) => {
    let renderId = null;
    return {
      on: (event, listener) => port.on(event, (received) => {
        if (received.message && received.message.type === 'chunk') chunkCount += 1;
        if (received.message && received.message.type === 'render' && received.message.chunkId === 1) renderId = received.id;
        listener(received);
      }),
      postMessage: (message, transfer) => {
        if (message.id !== renderId) { port.postMessage(message, transfer); return; }
        held = { port, message, transfer };
        release();
      }
    };
  };
  await assertParity(dir, { flow: parityFlow(), filePaths, maxHeldBytes: 200 * 1024 }, [openLocalThreads(3, { wrap: slowFirst })]);
  assert.ok(chunkCount > 150 && countWhenIdle < chunkCount / 2, `共 ${chunkCount} 块，扣住第一块时派到第 ${countWhenIdle} 块`);

  await assertParity(path.join(dir, 'tiny'), { flow: parityFlow(), filePaths, maxHeldBytes: 0, maxPendingBytes: 0 });
});

test('处理线程还原不出收到的内容（内存不够）：线程就此退出，改用一个线程，不会一直等下去', { timeout: 20000 }, async (t) => {
  const dir = temporary(t);
  let count = 0;
  const failing = (port) => {
    const listeners = {};
    port.on('message', (received) => {
      count += received.message.type === 'chunk' ? 1 : 0;
      if (count === 5) listeners.messageerror(new Error('还原失败'));
      else listeners.message(received);
    });
    return { on: (event, listener) => { listeners[event] = listener; }, close: () => port.close(), postMessage: (message, transfer) => port.postMessage(message, transfer) };
  };
  await assertFallback(dir, { flow: parityFlow(), filePaths: await randomInputs(dir, 3) }, openLocalThreads(2, { wrap: failing }), /意外退出/);
});

test('不能分块的批次开始前就退回；半路才发现不能分块、线程退出或出错的，清理干净后退回', async (t) => {
  const random = createRandom(53);
  const flow = parityFlow();
  const cases = {
    按行数拆分: async (at) => [{ flow: parityFlow({ chain: 'split' }, { split: { mode: 'rows', rowsPerFile: 100 }, alsoOutputMerged: false }), filePaths: [await writeRandomWorkbook(at('1.xlsx'), random, [{ name: 'S', rows: 20 }])] }, /按行数拆分/],
    xls: (at) => { fs.writeFileSync(at('1.xls'), Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600)])); return [{ flow, filePaths: [at('1.xls')] }, /\.xls/]; },
    开头就有注释: async (at) => [{ flow, filePaths: [await editEntry(await writeRandomWorkbook(at('1.xlsx'), random, [{ name: 'S', rows: 20 }]), SHEET, (xml) => xml.replace('<sheetData>', '<sheetData><!-- x -->'))] }, /^工作表里有注释或特殊标记（1\.xlsx）$/],
    后面才有注释: async (at) => [{ flow, filePaths: [await editEntry(await writeRandomWorkbook(at('1.xlsx'), random, [{ name: 'S', rows: 900 }]), SHEET, editRow(700, (row) => `<!-- x -->${row}`))] }, /^工作表里有注释或特殊标记（1\.xlsx）$/]
  };
  for (const [name, prepare] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const [request, reason] = await prepare(inputDir(dir));
      await assertFallback(dir, request, openLocalThreads(2), reason);
    });
  }

  await t.test('处理线程半路退出', async (inner) => {
    const dir = temporary(inner);
    const threads = openWorkerThreads(3);
    const { call } = threads.pool;
    let chunks = 0;
    let answered = false;
    threads.pool.call = (index, message, transfer) => {
      chunks += message.type === 'chunk' ? 1 : 0;
      // 等它答复过再结束：线程还在加载代码时被结束，Node 可能让整个进程中止。
      if (chunks >= 20 && answered) threads.workers[1].terminate();
      const reply = call(index, message, transfer);
      if (index === 1) reply.then(() => { answered = true; }, () => {});
      return reply;
    };
    await assertFallback(dir, { flow, filePaths: await randomInputs(dir, 3) }, threads, /意外退出/);
    assert.ok(chunks >= 20, '样本要够大，退出时还没读完');
  });

  await t.test('收尾回读时处理线程退出', async (inner) => {
    const dir = temporary(inner);
    const threads = openWorkerThreads(2);
    const onProgress = ({ phase }) => { if (phase === 'finishing') threads.workers[1].terminate(); };
    await assertFallback(dir, { flow, filePaths: await randomInputs(dir, 3), onProgress }, threads, /意外退出/);
  });

  await t.test('处理线程的代码出错', async (inner) => {
    const dir = temporary(inner);
    let count = 0;
    const broken = (port) => ({
      on: (event, listener) => port.on(event, (received) => {
        count += received.message.type === 'chunk' ? 1 : 0;
        // 第 20 块起换成一个不存在的工作表。
        listener(received.message.type === 'chunk' && count >= 20 ? { ...received, message: { ...received.message, sheetId: 999 } } : received);
      }),
      postMessage: (message, transfer) => port.postMessage(message, transfer)
    });
    await assertFallback(dir, { flow, filePaths: await randomInputs(dir, 3) }, openLocalThreads(2, { wrap: broken }), /处理线程出错/);
  });

  await t.test('写出的内容不对，回读时发现', async (inner) => {
    const dir = temporary(inner);
    // 把某一段换成少一行的内容：行数核对应当拦住。
    let changed = false;
    const lossy = (port) => ({
      on: (event, listener) => port.on(event, listener),
      postMessage: (message, transfer) => {
        const part = Array.isArray(message.result) && message.result.find((item) => item.raw && item.raw.length > 0);
        if (!part || changed) { port.postMessage(message, transfer); return; }
        changed = true;
        const text = Buffer.from(part.raw).toString('utf8');
        part.raw = new Uint8Array(Buffer.from(text.slice(text.indexOf('</row>') + 6)));
        port.postMessage(message);
      }
    });
    await assertFallback(dir, { flow, filePaths: await randomInputs(dir, 3) }, openLocalThreads(2, { wrap: lossy }), /没有通过核对/);
    assert.ok(changed);
  });
});

test('读取途中、收尾途中取消：报已取消，不留文件', async (t) => {
  for (const phase of ['reading', 'finishing']) {
    await t.test(phase, async (inner) => {
      const dir = temporary(inner);
      const cancelToken = { cancelled: false };
      const onProgress = (progress) => { if (progress.phase === phase && progress.rowCount > 0) cancelToken.cancelled = true; };
      const failure = await failureOf(runParallel(dir, 'parallel', { flow: parityFlow(), filePaths: await randomInputs(dir, 6), cancelToken, onProgress }));
      assert.equal(failure.code, 'TABLE_FILE_CANCELLED');
      assertNothingLeft(path.join(dir, 'parallel'));
    });
  }
});

test('读下一张工作表时、重读找原因时取消：已处理的行数与工作表数照记，不清零', async (t) => {
  const random = createRandom(103);
  const blanks = Array.from({ length: 60000 }, (_item, index) => `<row r="${index + 1}"/>`).join('');
  const cases = {
    // 第一张表全部结算之后，协调线程还在第二张表里找表头。
    找下一张表的表头时: [
      [{ name: 'S1', rows: 60 }, { name: 'S2', rows: 1 }], 'xl/worksheets/sheet2.xml', (xml) => xml.replace(/<sheetData>.*<\/sheetData>/s, `<sheetData>${blanks}</sheetData>`),
      ({ type }) => type === 'render'
    ],
    // 第二张表写坏了，正在从头重读。
    重读找原因时: [
      [{ name: 'S1', rows: 60 }, { name: 'S2', rows: 200 }], 'xl/worksheets/sheet2.xml', (xml) => editRow(150, (_row, number) => `<row r="${number}"><c r="A${number}"><v>1</c></row>`)(xml),
      null
    ]
  };
  for (const [name, [sheets, entryName, edit, cancelAt]] of Object.entries(cases)) {
    await t.test(name, async (inner) => {
      const dir = temporary(inner);
      const filePath = await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), random, sheets), entryName, edit);
      const cancelToken = { cancelled: false };
      let failed = false;
      const watch = (port) => ({
        on: (event, listener) => port.on(event, (received) => { if (cancelAt && cancelAt(received.message)) cancelToken.cancelled = true; listener(received); }),
        postMessage: (message, transfer) => { failed ||= Boolean(message.result && message.result.failure); port.postMessage(message, transfer); }
      });
      // 读到有问题的那一块之后再打开文件，就是在重读。
      const { open } = fs;
      inner.mock.method(fs, 'open', (target, ...rest) => {
        if (!cancelAt && failed && path.resolve(String(target)) === path.resolve(filePath)) cancelToken.cancelled = true;
        return open(target, ...rest);
      });
      const chunkBytes = cancelAt ? {} : SMALL_CHUNKS;
      const { code, runContext } = await failureOf(runParallel(dir, 'parallel', { flow: parityFlow(), filePaths: [filePath], cancelToken, chunkBytes }, openLocalThreads(1, { wrap: watch })));
      assert.equal(code, 'TABLE_FILE_CANCELLED');
      const [{ sheetCount, rowCount }] = runContext.inputs;
      assert.equal(sheetCount, cancelAt ? 1 : 2);
      assert.ok(rowCount > (cancelAt ? 40 : 100), `记了 ${rowCount} 行`);
    });
  }
});

test('csv 的行都处理完、还在等整份核对时取消：行数照记处理完的，不按核对到哪里算', { timeout: 30000 }, async (t) => {
  const dir = temporary(t);
  const cancelToken = { cancelled: false };
  const request = { flow: parityFlow(), filePaths: [writeRandomCsv(inputDir(dir)('1.csv'), createRandom(111), 300)] };
  const { inputRowCount } = await runSingle(dir, 'single', request);
  let startShape = null;
  const wrap = (port) => ({
    postMessage: (message, transfer) => port.postMessage(message, transfer),
    on: (event, listener) => port.on(event, (received) => {
      if (received.message.type === 'shape') startShape = () => listener(received);
      else listener(received);
    })
  });
  t.mock.method(Date, 'now', (() => { let at = 0; return () => { at += 1000; return at; }; })()); // 每块结算完都上报进度
  const onProgress = ({ rowCount }) => {
    if (rowCount < inputRowCount || cancelToken.cancelled) return;
    cancelToken.cancelled = true;
    setImmediate(startShape);
  };
  const { code, runContext } = await failureOf(runParallel(dir, 'parallel', { ...request, cancelToken, onProgress }, openLocalThreads(2, { wrap, cancelToken })));
  assert.deepEqual([code, runContext.inputs[0].rowCount], ['TABLE_FILE_CANCELLED', inputRowCount]);
});

test('写盘已经失败、等着写盘的内容还不多时，后面的数据问题不能抢在前面', async (t) => {
  const misaligned = 'USD,HK,A1,1,234.50,2026-01-05,12:30,说明,TRUE,OK,3.00,1,备注';
  const tooLong = `USD,HK,A1,1.50,2026-01-05,12:30,${'x'.repeat(40000)},TRUE,OK,3.00,1,备注`;
  for (const [name, format, lastLine] of [['列错位', 'xlsx', misaligned], ['文字太长', 'xlsx', tooLong], ['列错位', 'csv', misaligned]]) {
    await t.test(`${name}，输出 ${format}`, async (inner) => {
      const dir = temporary(inner);
      const at = inputDir(dir);
      const filePath = writeRandomCsv(at('1.csv'), createRandom(105), 300);
      fs.appendFileSync(filePath, `\r\n${lastLine}\r\n`);
      let broken = false;
      const { createWriteStream } = fs;
      inner.mock.method(fs, 'createWriteStream', (...args) => {
        const stream = createWriteStream(...args);
        // 过一会儿才失败：这时前面各块都交给写出器了。
        const fail = (callback) => setTimeout(() => {
          broken = true;
          callback(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
        }, 150);
        stream._write = (_chunk, _encoding, callback) => fail(callback);
        stream._writev = (_chunks, callback) => fail(callback);
        return stream;
      });
      // 出错的那一块、整份核对的结果都等到写盘失败之后才报回来。
      const late = (port) => ({
        on: (event, listener) => port.on(event, listener),
        postMessage: (message, transfer) => {
          const { failure, misaligned } = message.result || {};
          if (!failure && !misaligned) { port.postMessage(message, transfer); return; }
          const timer = setInterval(() => { if (broken) { clearInterval(timer); setTimeout(() => port.postMessage(message, transfer), 20); } }, 2);
        }
      });
      const flow = format === 'csv' ? parityFlow({}, { output: { format: 'csv', fieldFormats: [] } }) : parityFlow();
      const failure = await failureOf(runParallel(dir, 'parallel', { flow, filePaths: [filePath] }, openLocalThreads(2, { wrap: late })));
      assert.equal(failure.code, 'ENOSPC', failure.message);
      assertNothingLeft(path.join(dir, 'parallel'));
    });
  }
});

test('写盘失败：照实报出原因，不留文件', async (t) => {
  const dir = temporary(t);
  const { createWriteStream } = fs;
  t.after(() => { fs.createWriteStream = createWriteStream; });
  let written = 0;
  fs.createWriteStream = (filePath, ...rest) => {
    const stream = createWriteStream(filePath, ...rest);
    if (path.basename(String(filePath)) !== '对照流程.xlsx') return stream;
    const { _write: write, _writev: writev } = stream;
    const limited = (method) => function limit(first, ...others) {
      written += 1;
      if (written > 3) { others[others.length - 1](Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })); return; }
      method.call(this, first, ...others);
    };
    stream._write = limited(write);
    stream._writev = (chunks, callback) => limited(writev).call(stream, chunks, callback);
    return stream;
  };
  const failure = await failureOf(runParallel(dir, 'parallel', { flow: parityFlow(), filePaths: await randomInputs(dir, 7) }));
  assert.equal(failure.code, 'ENOSPC');
  assertNothingLeft(path.join(dir, 'parallel'));
});

// 有行要写进去时自然会发现；一直没有行的，要靠派块之前看一眼。
test('有的分组文件写不进去、又一直没有行写给它：马上停下，不读完再报', async (t) => {
  const dir = temporary(t);
  const request = { flow: parityFlow(), filePaths: await randomInputs(dir, 7) };
  let chunks = 0;
  let broken = true;
  const held = [];
  // 第 5 块之后的结果等到写盘失败之后才报回来：处理了几块与磁盘快慢无关。
  const wrap = (port) => {
    const numbers = new Map(); // 第几次提问 → 第几块
    return {
      on: (event, listener) => port.on(event, (received) => {
        if (received.message.type === 'chunk') { chunks += 1; numbers.set(received.id, received.message.chunkId); }
        listener(received);
      }),
      postMessage: (message, transfer) => {
        const post = () => port.postMessage(message, transfer);
        if (numbers.get(message.id) > 5 && !broken) held.push(post);
        else post();
      }
    };
  };
  await runParallel(dir, 'complete', request, openLocalThreads(3, { wrap }));
  assert.ok(chunks > 30, `样本只有 ${chunks} 块`);
  chunks = 0;
  broken = false;
  const release = () => { broken = true; held.splice(0).forEach((post) => post()); };
  const timer = setTimeout(release, 20000); // 一直没有失败的话，让下面的核对去报，不要卡在这里
  t.after(() => clearTimeout(timer));
  const { createWriteStream } = fs;
  t.mock.method(fs, 'createWriteStream', (filePath, ...args) => {
    const stream = createWriteStream(filePath, ...args);
    if (path.basename(filePath) !== '组-NONE.xlsx') return stream;
    const refuse = (...write) => {
      write.at(-1)(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
      release();
    };
    return Object.assign(stream, { _write: refuse, _writev: refuse });
  });
  const failure = await failureOf(runParallel(dir, 'parallel', request, openLocalThreads(3, { wrap })));
  assert.equal(failure.code, 'ENOSPC');
  assert.ok(chunks <= 5 + 3 * 2 + 1, `处理到第 ${chunks} 块才停`);
  assertNothingLeft(path.join(dir, 'parallel'));
});

// 让一直没有行的那个分组文件写不进去。返回的 fail 让写盘失败；failed：已经失败。
function breakIdleGroup(t) {
  let refuse = null;
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const { createWriteStream } = fs;
  t.mock.method(fs, 'createWriteStream', (filePath, ...args) => {
    const stream = createWriteStream(filePath, ...args);
    if (path.basename(filePath) !== '组-NONE.xlsx') return stream;
    const hold = (...write) => {
      refuse = () => write.at(-1)(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
      resolveReady();
    };
    return Object.assign(stream, { _write: hold, _writev: hold });
  });
  return async () => { await ready; refuse(); };
}

test('等一块的结果时写盘失败：直接报出，不把整份文件重读一遍，也不多记行数', { timeout: 30000 }, async (t) => {
  const dir = temporary(t);
  const filePath = await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(113), [{ name: 'S', rows: 120 }]);
  const failWriting = breakIdleGroup(t);
  // 第一块一直不处理，等到协调线程叫停；第三块要派出去的时候写盘失败，协调线程由此得知。
  let stopFlag = null;
  const wrap = (port) => ({
    postMessage: (message, transfer) => port.postMessage(message, transfer),
    on: (event, listener) => port.on(event, (received) => {
      const { type, stopBuffer, chunkId } = received.message;
      if (type === 'setup') stopFlag = new Int32Array(stopBuffer);
      if (type !== 'chunk' || chunkId !== 1) { listener(received); return; }
      const timer = setInterval(() => { if (Atomics.load(stopFlag, 0) !== 0) { clearInterval(timer); listener(received); } }, 2);
    })
  });
  const { nextRows } = SheetChunker.prototype;
  let taken = 0;
  t.mock.method(SheetChunker.prototype, 'nextRows', async function next() {
    if (this.targetBytes === SMALL_CHUNKS.xlsx && (taken += 1) === 3) await failWriting();
    return nextRows.call(this);
  });
  let reopened = 0;
  const { open } = fs;
  t.mock.method(fs, 'open', (target, ...rest) => {
    if (stopFlag && Atomics.load(stopFlag, 0) !== 0 && path.resolve(String(target)) === path.resolve(filePath)) reopened += 1;
    return open(target, ...rest);
  });
  const { code, runContext } = await failureOf(runParallel(dir, 'parallel', { flow: parityFlow(), filePaths: [filePath] }, openLocalThreads(2, { wrap })));
  assert.deepEqual([code, runContext.inputs[0].rowCount, reopened], ['ENOSPC', 0, 0]);
});

test('csv 的行都处理完、还在等整份核对时写盘失败：马上叫停，不等它核对完', { timeout: 30000 }, async (t) => {
  const dir = temporary(t);
  const request = { flow: parityFlow(), filePaths: [writeRandomCsv(inputDir(dir)('1.csv'), createRandom(117), 300)] };
  const { inputRowCount } = await runSingle(dir, 'single', request);
  const failWriting = breakIdleGroup(t);
  // 整份核对压着不做，等到协调线程叫停；一直没有叫停的，过一会儿放行，让下面的核对去报。
  let stopFlag = null;
  let stopped = false;
  const wrap = (port) => ({
    postMessage: (message, transfer) => port.postMessage(message, transfer),
    on: (event, listener) => port.on(event, (received) => {
      const { type, stopBuffer } = received.message;
      if (type === 'setup') stopFlag = new Int32Array(stopBuffer);
      if (type !== 'shape') { listener(received); return; }
      let attempts = 0;
      const timer = setInterval(() => {
        stopped = Atomics.load(stopFlag, 0) !== 0;
        if (stopped || (attempts += 1) > 2000) { clearInterval(timer); listener(received); }
      }, 2);
    })
  });
  t.mock.method(Date, 'now', (() => { let at = 0; return () => { at += 1000; return at; }; })()); // 每块结算完都上报进度
  let failing = false;
  const onProgress = ({ rowCount }) => {
    if (rowCount < inputRowCount || failing) return;
    failing = true;
    failWriting();
  };
  const { code, runContext } = await failureOf(runParallel(dir, 'parallel', { ...request, onProgress }, openLocalThreads(2, { wrap })));
  assert.deepEqual([code, runContext.inputs[0].rowCount, stopped], ['ENOSPC', inputRowCount, true]);
});

test('协调线程正在自己读没有内容的行时写盘失败：不再读下去', { timeout: 30000 }, async (t) => {
  const dir = temporary(t);
  const blanks = Array.from({ length: 60000 }, (_item, index) => `<row r="${index + 1}"/>`).join('');
  const filePath = await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(119), [{ name: 'S1', rows: 60 }, { name: 'S2', rows: 1 }]),
    'xl/worksheets/sheet2.xml', (xml) => xml.replace(/<sheetData>.*<\/sheetData>/s, `<sheetData>${blanks}</sheetData>`));
  const failWriting = breakIdleGroup(t);
  const { nextRows } = SheetChunker.prototype;
  let sheets = 0;
  let taken = 0;
  t.mock.method(SheetChunker.prototype, 'nextRows', async function next() {
    if (this.targetBytes !== SMALL_CHUNKS.xlsx) return nextRows.call(this);
    if (!this.counted) { this.counted = true; sheets += 1; }
    if (sheets === 2 && (taken += 1) === 3) { await failWriting(); await new Promise(setImmediate); }
    return nextRows.call(this);
  });
  const { code } = await failureOf(runParallel(dir, 'parallel', { flow: parityFlow(), filePaths: [filePath] }));
  assert.equal(code, 'ENOSPC');
  assert.ok(taken <= 4, `第二张表又取了 ${taken - 3} 块`);
});

test('单独重读一份文件找原因、已经读到出错的那一块时停下：行数照记处理完的，不把重读的算进去', { timeout: 30000 }, async (t) => {
  for (const how of ['取消', '写盘失败']) {
    await t.test(how, async (inner) => {
      const dir = temporary(inner);
      // 整张表就是一块，处理完的行数为 0。
      const filePath = await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(131), [{ name: 'S', rows: 900 }]), SHEET,
        editRow(850, (_row, number) => `<row r="${number}"><c r="A${number}"><v>1</c></row>`));
      const failWriting = breakIdleGroup(inner);
      let failed = false;
      let rereading = false;
      const wrap = (port) => ({
        on: (event, listener) => port.on(event, listener),
        postMessage: (message, transfer) => { failed ||= Boolean(message.result && message.result.failure); port.postMessage(message, transfer); }
      });
      const { open } = fs;
      inner.mock.method(fs, 'open', (target, ...rest) => {
        rereading ||= failed && path.resolve(String(target)) === path.resolve(filePath);
        return open(target, ...rest);
      });
      // 重读时，问过好多次要不要停之后才停：这时已经读过不少行。
      let asked = 0;
      let cancelled = false;
      const cancelToken = { get cancelled() {
        if (rereading && (asked += 1) === 300) { if (how === '取消') cancelled = true; else failWriting(); }
        return cancelled;
      } };
      const { code, runContext } = await failureOf(runParallel(dir, 'parallel', { flow: parityFlow(), filePaths: [filePath], cancelToken, chunkBytes: {} }, openLocalThreads(1, { wrap })));
      assert.deepEqual([code, runContext.inputs[0].rowCount, asked >= 300], [how === '取消' ? 'TABLE_FILE_CANCELLED' : 'ENOSPC', 0, true]);
    });
  }
});

test('单独重读一份文件找原因时写盘失败：直接报出，行数照记处理完的', { timeout: 30000 }, async (t) => {
  const dir = temporary(t);
  // 倒数第几行写坏了：后面的块不多，都已经派出去，只有重读的这一处能得知写盘失败。
  const filePath = await editEntry(await writeRandomWorkbook(inputDir(dir)('1.xlsx'), createRandom(121), [{ name: 'S', rows: 160 }]), SHEET, editRow(150, (_row, number) => `<row r="${number}"><c r="A${number}"><v>1</c></row>`));
  const failWriting = breakIdleGroup(t);
  let settled = 0;
  let rereading = false;
  const wrap = (port) => ({
    on: (event, listener) => port.on(event, listener),
    postMessage: (message, transfer) => {
      const { result } = message;
      if (result && 'readRowCount' in result) {
        if (result.failure) rereading = true;
        else if (!rereading) settled += result.rowCount;
      }
      port.postMessage(message, transfer);
    }
  });
  const { open } = fs;
  let reopened = 0;
  t.mock.method(fs, 'open', (target, ...rest) => {
    if (!rereading || path.resolve(String(target)) !== path.resolve(filePath)) { open(target, ...rest); return; }
    reopened += 1;
    failWriting().then(() => setImmediate(() => open(target, ...rest)));
  });
  const { code, runContext } = await failureOf(runParallel(dir, 'parallel', { flow: parityFlow(), filePaths: [filePath] }, openLocalThreads(1, { wrap })));
  assert.deepEqual([code, runContext.inputs[0].rowCount, reopened > 0], ['ENOSPC', settled, true]);
});

test('等处理线程空出来的时候写盘失败：不再派新的块', { timeout: 30000 }, async (t) => {
  const dir = temporary(t);
  const at = inputDir(dir);
  const random = createRandom(115);
  const inputs = [await writeRandomWorkbook(at('1.xlsx'), random, [{ name: 'S', rows: 200 }]), writeRandomCsv(at('2.csv'), random, 200)];
  for (const filePath of inputs) {
    await t.test(path.extname(filePath), async (inner) => {
      const failWriting = breakIdleGroup(inner);
      let chunks = 0;
      let broken = false;
      const held = [];
      // 各块都算完了，写出行文字的答复先压着：线程一直腾不出来。csv 的整份核对也压着，那个线程不参加分派。
      const wrap = (port) => {
        const types = new Map();
        return {
          on: (event, listener) => port.on(event, (received) => {
            types.set(received.id, received.message.type);
            if (received.message.type === 'chunk') chunks += 1;
            listener(received);
          }),
          postMessage: (message, transfer) => {
            const post = () => port.postMessage(message, transfer);
            const type = types.get(message.id);
            if (broken || !['render', 'shape'].includes(type)) { post(); return; }
            held.push(post);
            if (type === 'render' && held.length >= 4 && chunks === 4) {
              failWriting().then(() => { broken = true; setImmediate(() => held.splice(0).forEach((release) => release())); });
            }
          }
        };
      };
      const size = path.extname(filePath) === '.csv' ? 3 : 2;
      const failure = await failureOf(runParallel(dir, `parallel${path.extname(filePath)}`, { flow: parityFlow(), filePaths: [filePath] }, openLocalThreads(size, { wrap })));
      assert.deepEqual([failure.code, chunks], ['ENOSPC', 4]);
    });
  }
});

test('线程分派：派给手头事少的；都满了就等；留给别的事用的不派；停止后等着的立即报错', async () => {
  const waiting = [];
  const pool = { size: 3, call: (index, message) => new Promise((resolve) => { waiting.push({ index, message, resolve }); }) };
  const threads = createThreadScheduler(pool);
  assert.deepEqual([await threads.acquire(2), await threads.acquire(2), await threads.acquire(2), await threads.acquire(2)], [0, 1, 2, 0]);
  assert.equal(threads.reserve(), 1, '先挑手头事少的');
  assert.equal(await threads.acquire(2), 2);
  let acquired = null;
  const next = threads.acquire(2).then((index) => { acquired = index; });
  await new Promise(setImmediate);
  assert.equal(acquired, null, '0、2 号已满，1 号另有用途');
  threads.unreserve(1);
  await next;
  assert.equal(acquired, 1);

  let idle = false;
  threads.call(0, '甲').then(() => { threads.call(1, '乙'); });
  const settled = threads.idle().then(() => { idle = true; });
  waiting[0].resolve();
  await new Promise(setImmediate);
  assert.equal(idle, false, '答复之后接着发出的也要等');
  waiting[1].resolve();
  await settled;

  // 另外的条件不满足时也等，有事做完了再问；手头都空着时不问，免得没有人来叫醒。
  let ready = false;
  let allowed = null;
  const conditional = threads.acquire(9, () => ready).then((index) => { allowed = index; });
  threads.release(0);
  await new Promise(setImmediate);
  assert.equal(allowed, null);
  ready = true;
  threads.release(0);
  await conditional;
  assert.equal(allowed, 0, '0 号的都做完了，手头最少');
  const fresh = createThreadScheduler(pool);
  assert.equal(await fresh.acquire(1, () => false), 0);

  const blocked = threads.acquire(2, () => false);
  threads.stop(new Error('停止'));
  await assert.rejects(blocked, /停止/);
  await assert.rejects(threads.acquire(9), /停止/);
});
