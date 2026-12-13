'use strict';

// 按行拆分的 CSV 直通路径：与缓存路径逐份对照输出，核对边界、失败语义与回退条件。
// 须最先加载：资源检查不读本机真实空闲内存
require('../../helpers/controlled-free-memory');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const ExcelJS = require('exceljs');
const { normalizeFilePlanV1 } = require('../../../src/main-process/archive-center/file-plan');
const { ROWS_BUDGETS, planRowCounts, buildRowTargets, validatePlan, writePrivateJson, readPrivateJson } = require('../../../src/main-process/toolbox-row-split/contracts');
const { executeRowsGeneration } = require('../../../src/main-process/toolbox-row-split/executor');
const { setRowsCsvDirectEnabled, shouldSplitCsvDirectly } = require('../../../src/main-process/toolbox-row-split/direct-csv');
const { createToolboxOutputWriter } = require('../../../src/main-process/toolbox-output-writer');
const { setToolboxCsvStreamingEnabled, CSV_AFTER_BATCH_SLICE_CHARS } = require('../../../src/backend/toolbox-format/csv-pass');
const { profile } = require('../../../src/main-process/execution-descriptors/memory-profiles');

function fixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rows-csv-direct-')));
  t.after(() => {
    setRowsCsvDirectEnabled(true);
    setToolboxCsvStreamingEnabled(true);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

// 每次调用各用一个任务私有目录；输出目录相同（只生成到私有目录，不发布）。
function planFor(directory, source, rowCount, rowsPerFile) {
  const counts = planRowCounts(rowCount, rowsPerFile);
  const targets = buildRowTargets(source, directory, counts);
  const filePlan = normalizeFilePlanV1({ version: 1, allocation: 'eager',
    inputs: [{ filePath: source, role: 'input', sourceOperation: 'toolbox:split:export' }],
    outputs: targets.map((item) => ({ filePath: item.filePath, role: 'output', sourceOperation: 'toolbox:split:export' })) });
  const privateDirectory = fs.mkdtempSync(path.join(directory, '.private-'));
  const input = filePlan.inputs[0];
  const plan = validatePlan({ version: 1, action: 'toolbox:split-rows', attemptId: crypto.randomUUID(),
    taskRunId: 'rows-direct-test', source: { filePath: input.filePath, sourceSnapshot: input.sourceSnapshot },
    ...counts, privateDirectory,
    parts: targets.map((part, index) => ({ ...part, artifactKey: filePlan.outputs[index].artifactKey,
      generationPath: path.join(privateDirectory, String(index + 1).padStart(4, '0') + '.xlsx') })) });
  const planPath = path.join(privateDirectory, 'plan.json');
  return { plan, privateDirectory, input: { version: 1, planPath, tokenId: plan.attemptId,
    planDescriptor: writePrivateJson(planPath, plan, ROWS_BUDGETS.maxPlanBytes) } };
}

async function generate(directory, source, rowCount, rowsPerFile, { direct = true, ...options } = {}) {
  const prepared = planFor(directory, source, rowCount, rowsPerFile);
  setRowsCsvDirectEnabled(direct);
  try {
    const result = await executeRowsGeneration(prepared.input, options.signal || null, options);
    const manifest = readPrivateJson(path.join(prepared.privateDirectory, 'outputs.json'), result.manifest, ROWS_BUDGETS.maxManifestBytes);
    return { ...prepared, manifest };
  } finally { setRowsCsvDirectEnabled(true); }
}

// 读回一份产物的全部工作表：表名、每个单元格的值与数字格式。
async function contents(filePath) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(filePath);
  return book.worksheets.map((sheet) => {
    const rows = [];
    sheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const cells = [];
      row.eachCell({ includeEmpty: true }, (cell, columnNumber) => { cells.push([columnNumber, cell.type, cell.value, cell.numFmt || null]); });
      rows.push([rowNumber, cells]);
    });
    return { name: sheet.name, rowCount: sheet.rowCount, columnCount: sheet.columnCount, rows };
  });
}

function sampleCsv(rows, { trailingNewline = true, bom = true } = {}) {
  const lines = ['编号,名称,金额,备注,空列'];
  for (let index = 0; index < rows; index += 1) {
    const note = index % 7 === 0 ? `"含逗号, 引号 ""x"" 与\n换行 ${index}"` : `备注${index}`;
    lines.push(index % 11 === 0
      ? `${String(index).padStart(6, '0')},商户${index}`
      : `${String(index).padStart(6, '0')},商户${index},${(index * 1.25).toFixed(2)},${note},`);
  }
  return (bom ? '﻿' : '') + lines.join('\r\n') + (trailingNewline ? '\r\n' : '');
}

async function assertSameOutputs(direct, cached) {
  assert.equal(fs.existsSync(path.join(direct.privateDirectory, 'rows.sqlite')), false, '直通路径不建缓存');
  assert.equal(fs.existsSync(path.join(direct.privateDirectory, 'cache-sealed.json')), false);
  assert.equal(fs.existsSync(path.join(cached.privateDirectory, 'rows.sqlite')), true, '关闭开关后走缓存');
  assert.equal(direct.manifest.metrics.cacheBytes, 0);
  assert.ok(cached.manifest.metrics.cacheBytes > 0);
  assert.equal(direct.manifest.metrics.maxActiveWriters, 1);
  const shape = (manifest) => manifest.files.map((file) => [file.partIndex, file.outputId, file.fileName, file.startRowSeq, file.endRowSeq,
    file.dataRowCount, file.sheetCount, file.warningSummary, file.styleStats]);
  assert.deepEqual(shape(direct.manifest), shape(cached.manifest));
  assert.deepEqual(Object.keys(direct.manifest).sort(), Object.keys(cached.manifest).sort());
  assert.deepEqual(Object.keys(direct.manifest.files[0]).sort(), Object.keys(cached.manifest.files[0]).sort());
  for (let index = 0; index < direct.manifest.files.length; index += 1) {
    assert.deepEqual(await contents(direct.manifest.files[index].generationPath),
      await contents(cached.manifest.files[index].generationPath), `第 ${index + 1} 份内容一致`);
  }
}

test('分块读取的 CSV 走直通：各份内容、分份边界与清单同缓存路径，任务目录里没有 rows.sqlite', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  const rowCount = 2500;
  fs.writeFileSync(source, sampleCsv(rowCount));
  assert.ok(fs.statSync(source).size > 4 * CSV_AFTER_BATCH_SLICE_CHARS, '样本跨多个批边界');
  for (const rowsPerFile of [7, 1000, 2500, 9999]) {
    const direct = await generate(directory, source, rowCount, rowsPerFile);
    const cached = await generate(directory, source, rowCount, rowsPerFile, { direct: false });
    assert.equal(direct.manifest.files.length, Math.ceil(rowCount / rowsPerFile));
    assert.equal(direct.manifest.files.reduce((sum, file) => sum + file.dataRowCount, 0), rowCount);
    await assertSameOutputs(direct, cached);
  }
});

test('每份 1 行时一批里连续换份；最后一行没有换行、没有 BOM 也完整写出', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  fs.writeFileSync(source, sampleCsv(40, { trailingNewline: false, bom: false }));
  const events = [];
  let activeWriters = 0, maximum = 0;
  const direct = await generate(directory, source, 40, 1, {
    onWriterEvent(event, partIndex) { events.push(`${event}:${partIndex}`); },
    writerFactory(options) {
      const writer = createToolboxOutputWriter(options);
      activeWriters += 1;
      maximum = Math.max(maximum, activeWriters);
      const release = writer.release.bind(writer);
      return Object.assign(writer, { async release() { await release(); activeWriters -= 1; } });
    }
  });
  assert.equal(direct.manifest.files.length, 40);
  assert.equal(maximum, 1, '同一时刻只有一个写出器');
  assert.deepEqual(events, Array.from({ length: 40 }, (_, index) => [`create:${index}`, `commit:${index}`, `release:${index}`]).flat());
  const cached = await generate(directory, source, 40, 1, { direct: false });
  await assertSameOutputs(direct, cached);
  const last = (await contents(direct.manifest.files[39].generationPath))[0];
  assert.equal(last.rows[1][1][0][2], '000039', '没有换行的最后一行');
});

test('行数与计划不符时按原错误码失败，不产出清单', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  fs.writeFileSync(source, sampleCsv(300));
  for (const planned of [299, 301]) {
    for (const direct of [true, false]) {
      const prepared = planFor(directory, source, planned, 100);
      setRowsCsvDirectEnabled(direct);
      await assert.rejects(executeRowsGeneration(prepared.input), { code: 'TOOLBOX_ROWS_COUNT_CHANGED' }, `计划 ${planned} 行，direct=${direct}`);
      assert.equal(fs.existsSync(path.join(prepared.privateDirectory, 'outputs.json')), false);
      assert.equal(fs.existsSync(path.join(prepared.privateDirectory, 'rows.sqlite')), !direct);
    }
  }
});

test('读取途中源文件被改：与缓存路径报同一个错误码，不产出清单（已写出的份只留在任务私有目录）', async (t) => {
  const directory = fixture(t);
  const codes = {};
  for (const direct of [true, false]) {
    const source = path.join(directory, `input-${direct}.csv`);
    fs.writeFileSync(source, sampleCsv(3000));
    const prepared = planFor(directory, source, 3000, 1000);
    setRowsCsvDirectEnabled(direct);
    let polls = 0, mutated = false;
    const error = await executeRowsGeneration(prepared.input, null, {
      pollCommands() {
        polls += 1;
        // 两条路径都在读取阶段调用 pollCommands；读到一半时往源文件追加一行。
        if (!mutated && polls >= 3) { mutated = true; fs.appendFileSync(source, '999999,追加,1.00,追加,\r\n'); }
      }
    }).then(() => null, (failure) => failure);
    assert.ok(mutated, `direct=${direct} 已在读取途中改动源文件`);
    assert.ok(error, `direct=${direct} 必须失败`);
    codes[direct] = error.code;
    assert.equal(fs.existsSync(path.join(prepared.privateDirectory, 'outputs.json')), false);
    assert.equal(fs.existsSync(path.join(prepared.privateDirectory, 'rows.sqlite')), !direct);
  }
  assert.ok(codes.true, '有明确的错误码');
  assert.equal(codes.true, codes.false);
});

test('取消：中止当前写出器并删除未完成的一份，已完成的留在任务目录，不产出清单', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  fs.writeFileSync(source, sampleCsv(900));
  const prepared = planFor(directory, source, 900, 300);
  const controller = new AbortController();
  await assert.rejects(executeRowsGeneration(prepared.input, controller.signal, {
    onWriterEvent(event, partIndex) { if (event === 'create' && partIndex === 1) controller.abort(); }
  }), { code: 'TOOLBOX_GENERATION_CANCELLED' });
  assert.deepEqual(fs.readdirSync(prepared.privateDirectory).sort(), ['0001.xlsx', 'plan.json']);
});

test('取消信号在一份刚写完时置位（读取器先看到）：仍按生成任务的取消码结束，与缓存路径同码', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  // 带末尾换行：最后一份写完后没有待写的行，先发现取消的是读取器自己。
  fs.writeFileSync(source, sampleCsv(600));
  for (const partIndex of [0, 1]) {
    for (const direct of [true, false]) {
      const prepared = planFor(directory, source, 600, 300);
      const controller = new AbortController();
      setRowsCsvDirectEnabled(direct);
      await assert.rejects(executeRowsGeneration(prepared.input, controller.signal, {
        onWriterEvent(event, index) { if (event === 'release' && index === partIndex) controller.abort(); }
      }), { code: 'TOOLBOX_GENERATION_CANCELLED' }, `第 ${partIndex + 1} 份写完时取消，direct=${direct}`);
      assert.equal(fs.existsSync(path.join(prepared.privateDirectory, 'outputs.json')), false);
    }
  }
});

test('低内存档、关闭分块读取、内容其实是 Excel 的 .csv 都回到缓存路径', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  fs.writeFileSync(source, '编号,金额\n0001,12\n0002,13\n0003,14\n');
  const normal = planFor(directory, source, 3, 2);
  assert.equal(shouldSplitCsvDirectly(normal.plan, null), true);
  assert.equal(shouldSplitCsvDirectly(normal.plan, profile('rows-generation', 'normal')), true);
  assert.equal(shouldSplitCsvDirectly(normal.plan, profile('rows-generation', 'low')), false);

  const low = planFor(directory, source, 3, 2);
  const lowResult = await executeRowsGeneration(low.input, null, { memoryConfig: profile('rows-generation', 'low') });
  assert.ok(lowResult.manifest);
  assert.equal(fs.existsSync(path.join(low.privateDirectory, 'rows.sqlite')), true);

  setToolboxCsvStreamingEnabled(false);
  assert.equal(shouldSplitCsvDirectly(normal.plan, null), false);
  const materialized = planFor(directory, source, 3, 2);
  await executeRowsGeneration(materialized.input);
  assert.equal(fs.existsSync(path.join(materialized.privateDirectory, 'rows.sqlite')), true);
  setToolboxCsvStreamingEnabled(true);

  const disguised = path.join(directory, 'disguised.csv');
  const book = new ExcelJS.Workbook();
  book.addWorksheet('数据').addRows([['编号', '金额'], ['0001', 12], ['0002', 13]]);
  await book.xlsx.writeFile(disguised);
  const container = planFor(directory, disguised, 2, 1);
  assert.equal(shouldSplitCsvDirectly(container.plan, null), false);
  await executeRowsGeneration(container.input);
  assert.equal(fs.existsSync(path.join(container.privateDirectory, 'rows.sqlite')), true);

  const missing = { ...normal.plan, source: { ...normal.plan.source, filePath: path.join(directory, '不存在.csv') } };
  assert.equal(shouldSplitCsvDirectly(missing, null), false, '探测失败时交给缓存路径报错');
});

test('源文件在生成前已变化：创建任何文件之前就失败，任务目录里只有 plan.json', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  fs.writeFileSync(source, sampleCsv(50));
  const prepared = planFor(directory, source, 50, 10);
  fs.appendFileSync(source, '999999,追加,1.00,追加,\r\n');
  const error = await executeRowsGeneration(prepared.input).then(() => null, (failure) => failure);
  assert.ok(error && error.code);
  assert.deepEqual(fs.readdirSync(prepared.privateDirectory), ['plan.json']);
  setRowsCsvDirectEnabled(false);
  const cachedPlan = planFor(directory, source, 50, 10);
  fs.appendFileSync(source, '999998,追加,1.00,追加,\r\n');
  const cachedError = await executeRowsGeneration(cachedPlan.input).then(() => null, (failure) => failure);
  assert.equal(error.code, cachedError.code, '与缓存路径同一个错误码');
});

test('首次摘要期间源文件被改（摘要算完到开读之间）：开读前就拒绝，与缓存路径同码，任务目录里只有 plan.json', async (t) => {
  const directory = fixture(t);
  const originalStatfs = fs.statfsSync;
  t.after(() => { fs.statfsSync = originalStatfs; });
  const codes = {};
  for (const direct of [true, false]) {
    const source = path.join(directory, `digest-${direct}.csv`);
    fs.writeFileSync(source, sampleCsv(200));
    const prepared = planFor(directory, source, 200, 50);
    setRowsCsvDirectEnabled(direct);
    let mutated = false;
    // 两条路径在首次摘要之后、打开读取器之前都会做一次资源检查（查磁盘可用空间）：借它在这个时刻改动源文件。
    //   改动不改变行数（把一个字符换成等长的另一个），不靠开读前的复核就只能等全部写完后才发现。
    fs.statfsSync = function patchedStatfs(...args) {
      if (!mutated) {
        mutated = true;
        const bytes = fs.readFileSync(source);
        bytes[bytes.length - 6] = bytes[bytes.length - 6] === 0x31 ? 0x32 : 0x31;
        fs.writeFileSync(source, bytes);
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(source, later, later);
      }
      return originalStatfs.apply(this, args);
    };
    const error = await executeRowsGeneration(prepared.input).then(() => null, (failure) => failure);
    fs.statfsSync = originalStatfs;
    assert.ok(mutated && error, `direct=${direct} 必须失败`);
    codes[direct] = error.code;
    const left = fs.readdirSync(prepared.privateDirectory).filter((name) => name.endsWith('.xlsx') || name === 'outputs.json');
    assert.deepEqual(left, [], `direct=${direct} 没有写出任何一份`);
    if (direct) assert.deepEqual(fs.readdirSync(prepared.privateDirectory), ['plan.json']);
  }
  assert.ok(codes.true);
  assert.equal(codes.true, codes.false);
});

test('单条记录预算与缓存路径同一口径：超出时在写出之前就按 TOOLBOX_ROWS_BUDGET_EXCEEDED 拒绝，未超出时照常生成', async (t) => {
  const directory = fixture(t);
  const memoryConfig = profile('rows-generation', 'normal');
  const wideCsv = (cellChars) => {
    const header = Array.from({ length: 24 }, (_, index) => `列${index + 1}`).join(',');
    const wide = Array.from({ length: 24 }, () => 'x'.repeat(cellChars)).join(',');
    return `${header}\n1${',短'.repeat(23)}\n${wide}\n`;
  };
  // 24 列 × 25,000 字符：缓存编码后超过普通档的单条记录上限。
  const oversized = path.join(directory, 'oversized.csv');
  fs.writeFileSync(oversized, wideCsv(25000));
  for (const direct of [true, false]) {
    const prepared = planFor(directory, oversized, 2, 2);
    setRowsCsvDirectEnabled(direct);
    await assert.rejects(executeRowsGeneration(prepared.input, null, { memoryConfig }),
      { code: 'TOOLBOX_ROWS_BUDGET_EXCEEDED' }, `direct=${direct}`);
    assert.equal(fs.existsSync(path.join(prepared.privateDirectory, 'outputs.json')), false);
    if (direct) {
      assert.deepEqual(fs.readdirSync(prepared.privateDirectory), ['plan.json'], '超出预算的行没有交给写出器，未完成的一份已清理');
    }
  }
  // 未超出缓存记录上限的宽行：两条路径结果相同。
  //   8,000 字符：上界估算就低于上限，照常生成；
  //   10,900 字符：缓存编码约 2,094,000 字节，略低于普通档 2 MiB 的上限，而上界估算（约多 19 KiB）已超过，
  //   走的是「估算超限后精确核对」这一支——记录预算放行后，两条路径都在写完后的产物复核被同一个读取预算拒绝
  //   （缓存路径原有的行为，这里只核对两边一致）。
  const outcome = (run) => run.then((value) => ({ value }),
    (error) => ({ error: [error.name, error.code || null, error.message, error.cause ? error.cause.code || null : null] }));
  for (const cellChars of [8000, 10900]) {
    const source = path.join(directory, `wide-${cellChars}.csv`);
    fs.writeFileSync(source, wideCsv(cellChars));
    const direct = await outcome(generate(directory, source, 2, 2, { memoryConfig }));
    const cached = await outcome(generate(directory, source, 2, 2, { direct: false, memoryConfig }));
    assert.deepEqual(direct.error || null, cached.error || null, `${cellChars} 字符：两条路径的失败相同`);
    if (!direct.error) await assertSameOutputs(direct.value, cached.value);
    else assert.notEqual(direct.error[1], 'TOOLBOX_ROWS_BUDGET_EXCEEDED', '未超出记录预算');
    if (cellChars === 8000) assert.equal(direct.error, undefined, '8,000 字符照常生成');
  }
});

test('最后一次源文件摘要期间到达的取消：写清单前取出并处理，不产出清单', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  fs.writeFileSync(source, sampleCsv(300));
  const prepared = planFor(directory, source, 300, 100);
  const controller = new AbortController();
  let lastPartReleased = false, pollsAfterRelease = 0;
  await assert.rejects(executeRowsGeneration(prepared.input, controller.signal, {
    onWriterEvent(event, partIndex) { if (event === 'release' && partIndex === 2) lastPartReleased = true; },
    // 模拟 worker-host 的命令轮询：取消命令在最后一份写完之后才到，只有再轮询一次才会被处理。
    pollCommands() {
      if (!lastPartReleased) return;
      pollsAfterRelease += 1;
      controller.abort();
    }
  }), { code: 'TOOLBOX_GENERATION_CANCELLED' });
  assert.ok(pollsAfterRelease >= 1);
  assert.equal(fs.existsSync(path.join(prepared.privateDirectory, 'outputs.json')), false);
});

test('多出来的行同时超出单条记录预算：先报行数已变化，与缓存路径同码', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  const header = Array.from({ length: 24 }, (_, index) => `列${index + 1}`).join(',');
  const wide = Array.from({ length: 24 }, () => 'x'.repeat(25000)).join(',');
  fs.writeFileSync(source, `${header}\n1${',短'.repeat(23)}\n${wide}\n`);
  for (const direct of [true, false]) {
    const prepared = planFor(directory, source, 1, 1);
    setRowsCsvDirectEnabled(direct);
    await assert.rejects(executeRowsGeneration(prepared.input, null, { memoryConfig: profile('rows-generation', 'normal') }),
      { code: 'TOOLBOX_ROWS_COUNT_CHANGED' }, `direct=${direct}`);
    assert.equal(fs.existsSync(path.join(prepared.privateDirectory, 'outputs.json')), false);
  }
});

test('资源检查的间隔按记录大小累计：宽行写出期间检查次数不少于缓存路径', async (t) => {
  const directory = fixture(t), source = path.join(directory, 'input.csv');
  const header = Array.from({ length: 24 }, (_, index) => `列${index + 1}`).join(',');
  const wide = Array.from({ length: 24 }, () => 'x'.repeat(3000)).join(',');
  fs.writeFileSync(source, `${header}\n${`${wide}\n`.repeat(65)}`);
  const originalStatfs = fs.statfsSync;
  t.after(() => { fs.statfsSync = originalStatfs; });
  // 每次资源检查都会查一次磁盘可用空间：数第一份从创建到提交之间查了多少次。
  const countChecks = async (direct) => {
    let writing = false, checks = 0;
    fs.statfsSync = function countingStatfs(...args) { if (writing) checks += 1; return originalStatfs.apply(this, args); };
    try {
      await generate(directory, source, 65, 65, { direct, memoryConfig: profile('rows-generation', 'normal'),
        onWriterEvent(event) { if (event === 'create') writing = true; else if (event === 'commit') writing = false; } });
    } finally { fs.statfsSync = originalStatfs; }
    return checks;
  };
  const cached = await countChecks(false), direct = await countChecks(true);
  // 65 行不到 128 行的行数阈值，只有按字节累计才会在一份中途检查（每行的记录约 0.55 MiB，累计到 1 MiB 检查一次）。
  assert.ok(cached >= 10, `缓存路径按字节累计（${cached} 次）`);
  assert.ok(direct >= cached, `直通路径检查次数不少于缓存路径（${direct} 对 ${cached}）`);
});
