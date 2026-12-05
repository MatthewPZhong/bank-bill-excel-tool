'use strict';
// 普通文件（csv / xls / 单 sheet xlsx）的按字段值拆分、多文件拆分导出经真实隔离 worker 生成：
//   Main 原始 prepare / execute + 真实 dispatchLargeSplit + large-split-worker + 真实发布器，
//   正式 xlsx 回读后与同线程生成的结果逐格比对；覆盖 0 命中、字段不存在（错误跨 worker 往返）与缺批次上下文。
//   另与改动前的读写方式（CSV 整文件读取、不开启写出反压）直接生成的文件逐格比对，含单元格类型与数字格式。
//   不覆盖：Electron 主进程内的内存与卡顿（见本机 GUI 实测）、Windows 实机。
// 用法：node scripts/integration/toolbox-split-export-worker.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const XLSX = require('xlsx');
const { loadHandlers, setup } = require('../../tests/helpers/toolbox-main-handlers');
const { dispatchLargeSplit } = require('../../src/main-process/toolbox-large-split-dispatch');
const { exportToolboxFilter, exportToolboxMultiFilters } = require('../../src/main-process/toolbox-format-operations');
const { setToolboxCsvStreamingEnabled } = require('../../src/backend/toolbox-format/csv-pass');

const ROWS = [['币种', '金额', '备注'], ...Array.from({ length: 300 }, (_, index) => [
  ['人民币', '美元', '港币'][index % 3], String(index + 1), `第${index + 1}行，含逗号与"引号"`
])];
const SOURCES = {
  csv: (filePath) => fs.writeFileSync(filePath, ROWS.map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(',')).join('\r\n') + '\r\n'),
  xls: (filePath) => writeSheetJs(filePath, 'biff8'),
  xlsx: (filePath) => writeSheetJs(filePath, 'xlsx')
};
function writeSheetJs(filePath, bookType) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(ROWS), '数据');
  XLSX.writeFile(book, filePath, { bookType });
}

// 带类型的源文件：数字、日期、布尔、公式结果与各种文本（前导零、长编号、科学计数法样式、多行、引号）。
const TYPED_TEXT_ROWS = [['币种', '金额', '编号', '备注'], ...Array.from({ length: 120 }, (_, index) => [
  ['人民币', '美元', '港币'][index % 3], ['1,234.50', '-0.10', '1E5', '00012'][index % 4],
  `622202000000000${String(1000 + index)}`, index % 5 === 0 ? `第${index + 1}行\n含换行与"引号"` : ` 前后空格 ${index + 1} `
])];
const TYPED_SOURCES = {
  csv: (filePath) => fs.writeFileSync(filePath, `\uFEFF${TYPED_TEXT_ROWS.map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(',')).join('\r\n')}\r\n`),
  xls: (filePath) => {
    const book = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([['币种', '金额', '日期', '标记', '编号'], ...Array.from({ length: 120 }, (_, index) => [
      ['人民币', '美元', '港币'][index % 3], index * 1.25, new Date(Date.UTC(2026, 0, 1 + (index % 28))), index % 2 === 0, `00${index}`
    ])], { cellDates: true });
    XLSX.utils.book_append_sheet(book, sheet, '数据');
    XLSX.writeFile(book, filePath, { bookType: 'biff8' });
  },
  xlsx: async (filePath) => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('数据');
    sheet.addRow(['币种', '金额', '日期', '标记', '编号', '合计']);
    for (let index = 0; index < 120; index += 1) {
      const row = sheet.addRow([['人民币', '美元', '港币'][index % 3], index * 1.25, new Date(Date.UTC(2026, 0, 1 + (index % 28))),
        index % 2 === 0, `622202000000000${1000 + index}`, { formula: `B${index + 2}*2`, result: index * 2.5 }]);
      row.getCell(2).numFmt = '#,##0.00';
      row.getCell(3).numFmt = 'yyyy-mm-dd';
      if (index % 7 === 0) row.getCell(1).font = { bold: true };
    }
    await book.xlsx.writeFile(filePath);
  }
};
async function createTypedEnv(kind) {
  const env = setup((fn) => cleanups.push(fn));
  const source = path.join(env.root, `typed.${kind}`);
  await TYPED_SOURCES[kind](source);
  return { ...env, source };
}

// ── 与改动前的读写方式对照 ─────────────────────────────────────────────────────
// 同线程替身与真实 worker 用的是同一套新读写路径（CSV 分块读取、写出反压），两者一致不能说明输出没有变。
//   这里另用改动前的方式直接生成一份：CSV 整文件读取（关闭分块读取开关，只影响本线程，worker 线程不受影响）、
//   不开启写出反压，再与真实 worker 发布的文件逐格比对，保留单元格类型与数字格式，不统一转成字符串。
async function withLegacyReadWrite(generate) {
  setToolboxCsvStreamingEnabled(false);
  try {
    return await generate();
  } finally {
    setToolboxCsvStreamingEnabled(true);
  }
}
function typedCell(cell) {
  const value = cell.value instanceof Date ? { date: cell.value.toISOString() } : cell.value;
  return [cell.type, value, cell.numFmt || ''];
}
async function readTypedWorkbook(filePath) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(filePath);
  return book.worksheets.map((sheet) => {
    const rows = [];
    sheet.eachRow({ includeEmpty: true }, (row) => {
      const cells = [];
      row.eachCell({ includeEmpty: true }, (cell) => cells.push(typedCell(cell)));
      rows.push(cells);
    });
    return { name: sheet.name, state: sheet.state, rows };
  });
}

const cleanups = [];
const checks = [];
function check(name, fn) { checks.push({ name, fn }); }

function createEnv(kind) {
  const env = setup((fn) => cleanups.push(fn));
  const source = path.join(env.root, `source.${kind}`);
  SOURCES[kind](source);
  return { ...env, source };
}
// realWorker 为 true 时把夹具的同线程替身换成真实调度（真实 worker 线程），并记下每次派发与 worker 的退出事实。
function load(env, { realWorker }) {
  const dispatched = [];
  const overrides = { showImportOpenDialog: async () => ({ canceled: false, filePaths: [env.output] }) };
  if (realWorker) {
    overrides.dispatchLargeSplit = (input) => {
      const carrier = dispatchLargeSplit(input);
      dispatched.push({ input, closed: carrier.closed });
      return carrier;
    };
  }
  return { ...loadHandlers(env, overrides), dispatched };
}
async function readWorkbook(filePath) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(filePath);
  return book.worksheets.map((sheet) => {
    const rows = [];
    sheet.eachRow({ includeEmpty: true }, (row) => rows.push(row.values.slice(1).map((value) => (value == null ? '' : String(value)))));
    return { name: sheet.name, rows };
  });
}
const singlePayload = (env, values, field = '币种') => ({ sourceFilePath: env.source, splitReadToken: 't', field, values });
const multiPayload = (env) => ({ sourceFilePath: env.source, splitReadToken: 't', mode: 'multiple', groups: [
  { fileName: '人民币.xlsx', field: '币种', values: ['人民币'] },
  { fileName: '外币.xlsx', field: '币种', values: ['美元', '港币'] }
] });
async function assertWorkerExited(dispatched, expectedOps) {
  assert.deepEqual(dispatched.map((item) => item.input.op), expectedOps);
  for (const item of dispatched) {
    assert.equal((await item.closed).spawned, true, '生成应在已创建并退出的 worker 内完成');
    assert.ok(item.input.batchContext && item.input.batchContext.batchId, '派发必须携带批次上下文');
  }
}

for (const kind of Object.keys(SOURCES)) {
  check(`${kind}：按字段值拆分经真实 worker 生成，回读与同线程结果一致`, async () => {
    const baselineEnv = createEnv(kind);
    const baseline = await load(baselineEnv, { realWorker: false }).run('toolbox:split:export', singlePayload(baselineEnv, ['美元']));
    assert.equal(baseline.result.status, 'success', JSON.stringify(baseline.result));
    const env = createEnv(kind);
    const { run, dispatched, calls } = load(env, { realWorker: true });
    const { result } = await run('toolbox:split:export', singlePayload(env, ['美元']));
    assert.equal(result.status, 'success', JSON.stringify(result));
    await assertWorkerExited(dispatched, ['exportFilter']);
    assert.match(calls.publicationOptions.taskId, /^toolbox-split-single-\d/, '普通文件仍按 split-single 发布');
    const actual = await readWorkbook(result.filePath);
    assert.deepEqual(actual, await readWorkbook(baseline.result.filePath));
    assert.equal(actual[0].rows.length, 101, '表头 + 100 行美元');
    assert.deepEqual(actual[0].rows[1], ['美元', '2', '第2行，含逗号与"引号"']);
    assert.deepEqual(result.warningSummary, baseline.result.warningSummary);
    assert.equal(fs.existsSync(path.dirname(dispatched[0].input.savePath)), false, '发布后临时目录已清理');
  });

  check(`${kind}：多文件拆分经真实 worker 生成，两个文件回读与同线程结果一致`, async () => {
    const baselineEnv = createEnv(kind);
    const baseline = await load(baselineEnv, { realWorker: false }).run('toolbox:split:export', multiPayload(baselineEnv));
    assert.equal(baseline.result.status, 'success', JSON.stringify(baseline.result));
    const env = createEnv(kind);
    const { run, dispatched } = load(env, { realWorker: true });
    const { result } = await run('toolbox:split:export', multiPayload(env));
    assert.equal(result.status, 'success', JSON.stringify(result));
    await assertWorkerExited(dispatched, ['exportMultiFilters']);
    assert.deepEqual(result.files.map((file) => [file.fileName, file.matchedCount]), [['人民币.xlsx', 100], ['外币.xlsx', 200]]);
    for (const [index, file] of result.files.entries()) {
      assert.deepEqual(await readWorkbook(file.filePath), await readWorkbook(baseline.result.files[index].filePath));
    }
    // 夹具不做归档结算后的发布日志回收，.toolbox-publish-*.journal.json 属于发布器；这里只核对生成用的临时目录已清理。
    assert.deepEqual(fs.readdirSync(env.output).filter((name) => !name.startsWith('.toolbox-publish-')).sort(),
      ['人民币.xlsx', '外币.xlsx'].sort(), '输出目录不留 .toolbox-split-* 临时目录');
    assert.equal(fs.existsSync(path.dirname(dispatched[0].input.groups[0].savePath)), false);
  });
}

for (const kind of Object.keys(TYPED_SOURCES)) {
  check(`${kind}：真实 worker 的按字段值拆分与多文件拆分，与改动前读写方式生成的文件逐格相同（含类型与数字格式）`, async () => {
    const env = await createTypedEnv(kind);
    const groups = [
      { fileName: '人民币.xlsx', field: '币种', values: ['人民币'] },
      { fileName: '外币.xlsx', field: '币种', values: ['美元', '港币'] }
    ];
    const legacySingle = path.join(env.root, 'legacy-single.xlsx');
    const legacyGroups = groups.map((group) => ({ ...group, savePath: path.join(env.root, `legacy-${group.fileName}`) }));
    const legacy = await withLegacyReadWrite(async () => ({
      single: await exportToolboxFilter({ filePath: env.source, field: '币种', values: ['美元'], savePath: legacySingle }),
      multi: await exportToolboxMultiFilters({ filePath: env.source, groups: legacyGroups })
    }));
    assert.equal(legacy.single.matchedCount, 40);

    const single = load(env, { realWorker: true });
    const singleResult = (await single.run('toolbox:split:export', singlePayload(env, ['美元']))).result;
    assert.equal(singleResult.status, 'success', JSON.stringify(singleResult));
    await assertWorkerExited(single.dispatched, ['exportFilter']);
    const typed = await readTypedWorkbook(singleResult.filePath);
    assert.deepEqual(typed, await readTypedWorkbook(legacySingle));
    assert.equal(typed[0].rows.length, 41);
    // 夹具确实带着不同的单元格类型，逐格比较才有意义。
    const kinds = new Set(typed[0].rows.slice(1).flatMap((row) => row.map((cell) => cell[0])));
    assert.ok(kind === 'csv' ? kinds.size >= 1 : kinds.size >= 3, `单元格类型种类：${[...kinds].join(',')}`);

    const multiEnv = await createTypedEnv(kind);
    const multi = load(multiEnv, { realWorker: true });
    const multiResult = (await multi.run('toolbox:split:export', { sourceFilePath: multiEnv.source, splitReadToken: 't', mode: 'multiple', groups })).result;
    assert.equal(multiResult.status, 'success', JSON.stringify(multiResult));
    await assertWorkerExited(multi.dispatched, ['exportMultiFilters']);
    for (const [index, file] of multiResult.files.entries()) {
      assert.deepEqual(await readTypedWorkbook(file.filePath), await readTypedWorkbook(legacyGroups[index].savePath), file.fileName);
    }
    assert.deepEqual(multiResult.files.map((file) => file.matchedCount), [40, 80]);
  });
}

check('0 命中：worker 生成后不发布、不留文件，文案不变', async () => {
  const env = createEnv('csv');
  const { run, dispatched, calls } = load(env, { realWorker: true });
  const { result } = await run('toolbox:split:export', singlePayload(env, ['源文件里没有的值']));
  assert.deepEqual([result.status, result.message], ['failed', '所选值在源文件中无匹配行，未生成文件']);
  await assertWorkerExited(dispatched, ['exportFilter']);
  assert.equal(calls.publication, 0);
  assert.deepEqual(fs.readdirSync(env.output), []);
  assert.equal(fs.existsSync(path.dirname(dispatched[0].input.savePath)), false);
});

check('字段不存在：worker 内的报错跨线程后，消息与明细行与同线程一致', async () => {
  const baselineEnv = createEnv('csv');
  const baseline = await load(baselineEnv, { realWorker: false }).run('toolbox:split:export', singlePayload(baselineEnv, ['x'], '不存在的字段'));
  const env = createEnv('csv');
  const { run, dispatched, calls } = load(env, { realWorker: true });
  const { result } = await run('toolbox:split:export', singlePayload(env, ['x'], '不存在的字段'));
  assert.equal(result.status, 'failed');
  assert.match(result.message, /找不到字段「不存在的字段」/);
  assert.deepEqual([result.message, result.detailLines, result.code], [baseline.result.message, baseline.result.detailLines, baseline.result.code]);
  await assertWorkerExited(dispatched, ['exportFilter']);
  assert.equal(calls.publication, 0);
  assert.deepEqual(fs.readdirSync(env.output), []);
});

check('多文件拆分某一组字段不存在：整批失败，不发布任何文件', async () => {
  const env = createEnv('xlsx');
  const { run, calls } = load(env, { realWorker: true });
  const payload = multiPayload(env);
  payload.groups[1].field = '不存在的字段';
  const { result } = await run('toolbox:split:export', payload);
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.match(result.message, /找不到字段「不存在的字段」/);
  assert.equal(calls.publication, 0);
  assert.deepEqual(fs.readdirSync(env.output), []);
});

check('缺批次上下文：worker 拒绝导出，不生成文件', async () => {
  const env = createEnv('csv');
  const savePath = path.join(env.root, 'no-context.xlsx');
  await assert.rejects(
    dispatchLargeSplit({ op: 'exportFilter', filePath: env.source, field: '币种', values: ['美元'], savePath }).promise,
    /batchContext 缺失/
  );
  assert.equal(fs.existsSync(savePath), false);
});

(async () => {
  console.log('==== 工具箱拆分导出 worker 集成验证 ====');
  let passed = 0;
  const failures = [];
  try {
    for (const { name, fn } of checks) {
      try {
        await fn();
        passed += 1;
        console.log(`PASS ${name}`);
      } catch (error) {
        failures.push(name);
        console.log(`FAIL ${name}\n  ${error && error.stack ? error.stack : error}`);
      }
    }
  } finally {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  }
  console.log(`\n==== ${passed}/${checks.length} ${failures.length ? 'FAIL' : 'PASS'} ====`);
  if (failures.length) {
    console.error('FAILURES', failures);
    process.exitCode = 1;
  }
})().catch((error) => { console.error('FAILURES', error); process.exitCode = 1; });
