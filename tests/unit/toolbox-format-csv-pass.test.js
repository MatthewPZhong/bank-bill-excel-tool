'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { FileValidationError } = require('../../src/backend/file-service/common');
const { readRows } = require('../../src/backend/file-service/readers');
const {
  CSV_AFTER_BATCH_SLICE_CHARS, CSV_STREAM_CHUNK_BYTES, CSV_STREAM_DEFAULT_RECORD_CHARS, setToolboxCsvStreamingEnabled
} = require('../../src/backend/toolbox-format/csv-pass');
const {
  CSV_SHEET_NAME,
  TOOLBOX_PROJECTION_PROFILES,
  ToolboxCsvCancelledError,
  openToolboxCsvPass,
  projectOutputCell,
  projectToolboxRowValues,
  toMatchValue
} = require('../../src/backend/toolbox-format');

const tempDirectories = [];

test.after(() => {
  for (const directory of tempDirectories) {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch (_error) {}
  }
});

function createCsv(name, content) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-format-csv-'));
  tempDirectories.push(directory);
  const filePath = path.join(directory, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

async function scanValues(pass, options = {}) {
  const rows = [];
  const summary = await pass.scanSheet(0, {
    ...options,
    onRow: (row) => {
      rows.push({ rowIndex: row.rowIndex, values: row.cells.map((cell) => cell.rawLexicalValue) });
      if (options.onRow) options.onRow(row);
    }
  });
  return { rows, rowCount: summary.rowCount, explicitCellCount: summary.explicitCellCount, maxColumnIndex: summary.maxColumnIndex };
}

// 关闭分块读取后打开的 pass 即 v3.2.25 及更早版本的整文件读取，用作对照。
async function openMaterialized(filePath) {
  setToolboxCsvStreamingEnabled(false);
  try {
    return await openToolboxCsvPass(filePath);
  } finally {
    setToolboxCsvStreamingEnabled(true);
  }
}

test('CSV pass 用默认样式包装旧 reader 字符串矩阵，长编号与词法值不转型', async () => {
  const filePath = createCsv(
    'legacy.csv',
    Buffer.from(
      '\uFEFF ID ,"说明","长编号","科学词法","空列"\r\n' +
      '" 001 ","第一行\n第二行","12345678901234567890","1E+20",\r\n' +
      ',,  ,,\r\n' +
      '"quote ""value"""," tail ",0007,1e-7,\r\n',
      'utf8'
    )
  );
  const legacyRows = readRows(filePath);
  const pass = await openToolboxCsvPass(filePath, { sourceRegistryId: 'csv-fixture' });
  try {
    assert.equal(pass.format, 'csv');
    assert.equal(pass.sourceFile, 'legacy.csv');
    assert.equal(pass.sourceRegistryId, 'csv-fixture');
    assert.equal(pass.getSourceRegistry(), pass.sourceRegistry);
    assert.equal(pass.getSourceRegistry('another-registry'), null);
    assert.equal(pass.sheets.length, 1);
    assert.deepEqual(
      [pass.sheets[0].name, pass.sheets[0].state, pass.sheets[0].sheetIndex],
      [CSV_SHEET_NAME, 'visible', 0]
    );

    const metas = [];
    const rows = [];
    const summary = await pass.scanSheet(0, {
      onSheetMeta: (meta) => metas.push(meta),
      onRow: (row) => rows.push(row)
    });

    assert.equal(metas.length, 1);
    assert.equal(summary.rowCount, legacyRows.length);
    assert.equal(summary.rowCount, 3, '旧 CSV reader 会跳过纯空行');
    assert.equal(summary.explicitCellCount, legacyRows.reduce((sum, row) => sum + row.length, 0));
    assert.equal(summary.maxColumnIndex, 4);
    assert.deepEqual(
      rows.map((row) => projectToolboxRowValues(
        row,
        TOOLBOX_PROJECTION_PROFILES.CSV_LEGACY
      )),
      legacyRows,
      '适配前后的 CSV 字符串矩阵必须完全一致'
    );

    const meta = metas[0];
    assert.equal(meta.name, CSV_SHEET_NAME);
    assert.equal(meta.date1904, false);
    assert.equal(meta.defaultColWidth, null);
    assert.equal(meta.defaultRowHeight, null);
    assert.deepEqual(meta.columns, []);
    assert.equal(meta.sourceRegistryId, 'csv-fixture');

    assert.equal(toMatchValue(rows[0].cells[0], 'csv-legacy'), 'ID');
    assert.equal(rows[1].cells[0].rawLexicalValue, ' 001 ');
    assert.equal(toMatchValue(rows[1].cells[0], 'csv-legacy'), '001');
    assert.equal(rows[1].cells[1].rawLexicalValue, '第一行\n第二行');
    assert.equal(rows[2].cells[0].rawLexicalValue, 'quote "value"');

    const longId = rows[1].cells[2];
    const scientific = rows[1].cells[3];
    assert.equal(longId.cellType, 'text');
    assert.equal(projectOutputCell(longId).value, '12345678901234567890');
    assert.equal(projectOutputCell(scientific).value, '1E+20');
    assert.equal(longId.sourceFormat, 'General');
    assert.equal(longId.effectiveStyleRef.sourceRegistryId, 'csv-fixture');
    assert.equal(
      longId.effectiveStyleRef.styleRef,
      pass.sourceRegistry.defaultStyleRef
    );
    assert.equal(
      pass.sourceRegistry.get(longId.effectiveStyleRef.styleRef).numFmt,
      'General'
    );

    const sheetCallbacks = [];
    const sheetSummaries = await pass.scanSheets({
      onSheetMeta: (_meta, sheet) => sheetCallbacks.push(`meta:${sheet.name}`),
      onRow: (_row, _meta, sheet) => sheetCallbacks.push(`row:${sheet.name}`)
    });
    assert.equal(sheetSummaries.length, 1);
    assert.equal(sheetSummaries[0].rowCount, 3);
    assert.deepEqual(sheetCallbacks, [
      'meta:CSV',
      'row:CSV',
      'row:CSV',
      'row:CSV'
    ]);
  } finally {
    pass.close();
  }
});

test('空文件与纯空 CSV 都作为单个 0 行伪 Sheet 扫描', async () => {
  const fixtures = [
    createCsv('empty.csv', ''),
    createCsv('blank.csv', '\r\n,,\n"  ", \r\n')
  ];

  for (const filePath of fixtures) {
    const pass = await openToolboxCsvPass(filePath);
    try {
      let metaCount = 0;
      let rowCount = 0;
      const summary = await pass.scanSheet(pass.sheets[0], {
        onSheetMeta: () => { metaCount += 1; },
        onRow: () => { rowCount += 1; }
      });
      assert.equal(metaCount, 1);
      assert.equal(rowCount, 0);
      assert.equal(summary.rowCount, 0);
      assert.equal(summary.explicitCellCount, 0);
      assert.equal(summary.maxColumnIndex, -1);
      assert.equal(summary.cancelled, false);
    } finally {
      pass.close();
    }
  }
});

test('预取消与扫描中取消均抛专用错误，pass 可在取消后重新扫描', async () => {
  const filePath = createCsv('cancel.csv', 'H1,H2\na,1\nb,2\n');
  const pass = await openToolboxCsvPass(filePath);
  try {
    await assert.rejects(
      () => pass.scanSheets({ cancelToken: { cancelled: true } }),
      (error) => error instanceof ToolboxCsvCancelledError &&
        error.code === 'TOOLBOX_CSV_CANCELLED'
    );

    const cancelToken = { cancelled: false };
    let partialRowCount = 0;
    await assert.rejects(
      () => pass.scanSheet(0, {
        cancelToken,
        onRow: () => {
          partialRowCount += 1;
          cancelToken.cancelled = true;
        }
      }),
      ToolboxCsvCancelledError
    );
    assert.equal(partialRowCount, 1);

    let completeRowCount = 0;
    const summary = await pass.scanSheet(0, {
      onRow: () => { completeRowCount += 1; }
    });
    assert.equal(completeRowCount, 3);
    assert.equal(summary.rowCount, 3);
  } finally {
    pass.close();
  }
});

test('文件读取失败沿用 FileValidationError，关闭后拒绝扫描', async () => {
  const missingPath = path.join(
    os.tmpdir(),
    `toolbox-format-missing-${process.pid}-${Date.now()}.csv`
  );
  await assert.rejects(
    () => openToolboxCsvPass(missingPath),
    (error) => {
      assert.ok(error instanceof FileValidationError);
      assert.equal(error.code, 'FILE_READ');
      assert.equal(error.message, '文件为空或不可读，请重新导入');
      return true;
    }
  );

  const filePath = createCsv('closed.csv', 'H\nvalue\n');
  const pass = await openToolboxCsvPass(filePath);
  pass.close();
  await assert.rejects(() => pass.scanSheet(0), /已关闭/);
});


test('有界 CSV 保留旧解析语义和空表，边界之外在 parser 前拒绝', async () => {
  const { LOW_MEMORY_CSV_MAX_BYTES: limit } = require('../../src/backend/toolbox-format/csv-capacity');
  for (const content of ['', '\uFEFFa,b\r\n"a\nb","x""y"\n', ',,\n\n', 'a,b\n"未闭合,值', '\uFEFF']) {
    const file = createCsv('bounded.csv', content);
    // 普通档现在分块读取、不持有整表；两档读出的行必须相同。
    const legacy = await openToolboxCsvPass(file);
    const bounded = await openToolboxCsvPass(file, { csvMaxSourceBytes: limit });
    // 空文件没有内容可分块，仍按空表整读；其余普通档不持有整表。
    assert.deepEqual(legacy.rows, content === '' ? [] : null);
    assert.deepEqual(await scanValues(bounded), await scanValues(legacy));
    bounded.close(); legacy.close();
  }
  for (const size of [limit - 1, limit, limit + 1]) {
    const file = createCsv('edge.csv', 'a\n' + 'x'.repeat(size - 2));
    if (size > limit) await assert.rejects(openToolboxCsvPass(file, { csvMaxSourceBytes: limit }),
      { code: 'EXECUTION_INPUT_PROFILE_UNSUITABLE' });
    else { const pass = await openToolboxCsvPass(file, { csvMaxSourceBytes: limit }); assert.equal(pass.rows.length, 2); pass.close(); }
  }
});

test('stat 后 CSV 增长时实际读取仍限额，失败后文件句柄已关闭', async (t) => {
  const file = createCsv('growing.csv', 'a\n1\n');
  const original = fs.readSync;
  let fdUsed; let bytesRead = 0;
  t.mock.method(fs, 'readSync', function (fd, buffer, offset, length, position) {
    if (fdUsed === undefined) { fdUsed = fd; fs.appendFileSync(file, 'x'.repeat(1000)); }
    assert.ok(buffer.length <= 33);
    const read = original.call(this, fd, buffer, offset, length, position); bytesRead += read; return read;
  });
  await assert.rejects(openToolboxCsvPass(file, { csvMaxSourceBytes: 32 }),
    { code: 'EXECUTION_INPUT_PROFILE_UNSUITABLE' });
  assert.equal(bytesRead, 33);
  assert.throws(() => fs.fstatSync(fdUsed), { code: 'EBADF' });
});

test('有界 CSV 不会因二进制伪装重新进入无界 Excel reader，预取消不读取', async () => {
  const binary = createCsv('changed.csv', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]));
  await assert.rejects(openToolboxCsvPass(binary, { csvMaxSourceBytes: 32 }), { code: 'TOOLBOX_SPLIT_READ_CONTEXT_STALE' });
  await assert.rejects(openToolboxCsvPass(binary, { csvMaxSourceBytes: 32, cancelToken: { cancelled: true } }),
    { code: 'TOOLBOX_CSV_CANCELLED' });
});

test('普通档分块读取：任意块长下读出的行、行号与汇总和整文件读取相同', async () => {
  const gbk = Buffer.concat([Buffer.from('a,'), Buffer.from([0xB1, 0xD2, 0xD6, 0xD6, 0xC8, 0xCB]), Buffer.from(',b\r\n1,'),
    Buffer.from([0xE4, 0xB8]), Buffer.from(',3\n')]);
  const contents = [
    '币种,金额,备注\r\n人民币,"1,000.00","多行\r\n备注"\r\n美元,2,"含""引号"""\r\n',
    '\uFEFFa,b\r\n"a\nb","x""y"\n',
    '\uFEFF\uFEFFa,b\n1,2',
    '\uFEFF',
    'a,b\n\n,,\n"  ", \r\n1,2\r3,4\r',
    'a,b\n"未闭合,值\n下一行',
    'H\n' + '中文没有任何单字节字符'.repeat(20) + '\n尾',
    'x'.repeat(300) + ',' + '长'.repeat(300) + '\r\n',
    gbk
  ];
  for (const content of contents) {
    const filePath = createCsv('stream.csv', content);
    const baselinePass = await openMaterialized(filePath);
    assert.ok(Array.isArray(baselinePass.rows));
    const expected = await scanValues(baselinePass);
    baselinePass.close();
    for (const chunk of [1, 2, 3, 5, 16, 64, CSV_STREAM_CHUNK_BYTES]) {
      const pass = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: chunk });
      assert.equal(pass.rows, null, '普通档不持有整表');
      assert.deepEqual(await scanValues(pass), expected, `块长 ${chunk}：${JSON.stringify(String(content).slice(0, 30))}`);
      // 同一个 pass 可以再次扫描，结果不变
      assert.deepEqual(await scanValues(pass), expected);
      pass.close();
    }
  }
});

test('内容其实是 Excel 容器的 .csv 不分块读取，交回整文件读取处理', async () => {
  const XLSX = require('xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['H1', 'H2'], ['a', 'b']]), 'S');
  const filePath = createCsv('really-xlsx.csv', XLSX.write(book, { bookType: 'xlsx', type: 'buffer' }));
  const pass = await openToolboxCsvPass(filePath);
  assert.ok(Array.isArray(pass.rows));
  assert.deepEqual((await scanValues(pass)).rows.map((row) => row.values), [['H1', 'H2'], ['a', 'b']]);
  pass.close();
});

test('分块读取每块之后让出事件循环，回调中止后句柄已关闭且不再继续读', async (t) => {
  const filePath = createCsv('yield.csv', 'H\n' + Array.from({ length: 200 }, (_, index) => `row-${index}`).join('\n') + '\n');
  let turns = 0;
  const timer = setInterval(() => { turns += 1; }, 0);
  t.after(() => clearInterval(timer));
  const pass = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: 32 });
  const full = await scanValues(pass);
  assert.equal(full.rowCount, 201);
  assert.ok(turns > 0, '扫描期间定时器应有机会执行');

  let reads = 0;
  let fdUsed;
  const original = fs.readSync;
  t.mock.method(fs, 'readSync', function (fd, ...args) { reads += 1; fdUsed = fd; return original.call(this, fd, ...args); });
  const stop = new Error('调用方中止');
  await assert.rejects(pass.scanSheet(0, { onRow: () => { throw stop; } }), (error) => error === stop);
  assert.equal(reads, 1, '第一行回调中止后不再读取后续块');
  assert.throws(() => fs.fstatSync(fdUsed), { code: 'EBADF' });
  pass.close();
});

test('扫描期间文件被改写：报读取期间发生变化，不把两个版本拼成结果', async () => {
  const filePath = createCsv('changing.csv', 'H\n' + 'a,1\n'.repeat(100));
  for (const mutate of [
    () => fs.appendFileSync(filePath, 'b,2\n'),
    () => fs.truncateSync(filePath, 40)
  ]) {
    fs.writeFileSync(filePath, 'H\n' + 'a,1\n'.repeat(100));
    const pass = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: 64 });
    let mutated = false;
    await assert.rejects(pass.scanSheet(0, { onRow: () => { if (!mutated) { mutated = true; mutate(); } } }), (error) => {
      assert.ok(error instanceof FileValidationError);
      assert.deepEqual([error.code, error.message], ['FILE_READ', '文件在读取过程中发生变化，请重新选择文件后重试']);
      return true;
    });
    pass.close();
  }
});

test('打开后文件被删除：扫描时报与旧版相同的读取失败', async () => {
  const filePath = createCsv('removed.csv', 'H\na\n');
  const pass = await openToolboxCsvPass(filePath);
  fs.rmSync(filePath);
  await assert.rejects(pass.scanSheet(0), { name: 'FileValidationError', code: 'FILE_READ', message: '文件为空或不可读，请重新导入' });
  pass.close();
});

test('分块读取的取消：扫描中置位后抛专用错误，之后可重新扫描', async () => {
  const filePath = createCsv('cancel-stream.csv', 'H\n' + 'a,1\n'.repeat(500));
  const pass = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: 128 });
  const cancelToken = { cancelled: false };
  let seen = 0;
  await assert.rejects(pass.scanSheet(0, { cancelToken, onRow: () => { seen += 1; if (seen === 3) cancelToken.cancelled = true; } }),
    ToolboxCsvCancelledError);
  assert.equal(seen, 3);
  assert.equal((await scanValues(pass)).rowCount, 501);
  pass.close();
});

test('超过一块的无 ASCII 字段读完后，后续每批仍按标准块长交付', async () => {
  const chunk = 64;
  const giant = '长'.repeat(700); // 2100 字节、没有任何 ASCII 字节，跨 30 多块
  const tailRows = 600;
  const content = `H\n${giant}\n${'a,1\n'.repeat(tailRows)}`;
  const filePath = createCsv('oversized-field.csv', content);
  const baselinePass = await openMaterialized(filePath);
  const expected = await scanValues(baselinePass);
  baselinePass.close();
  const pass = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: chunk });
  assert.deepEqual(await scanValues(pass), expected, '读出的内容与整文件读取相同');
  let rows = 0;
  let giantAt = -1;
  const deltas = [];
  let previous = 0;
  await pass.scanSheet(0, {
    onRow: (row) => { rows += 1; if (row.cells[0].rawLexicalValue === giant) giantAt = rows; },
    afterBatch: () => {
      if (giantAt > 0 && previous >= giantAt) deltas.push(rows - previous);
      previous = rows;
    }
  });
  assert.equal(rows, tailRows + 2);
  assert.ok(giantAt > 0 && deltas.length > 10);
  // 每行 4 字节，一块 64 字节最多 16 行。
  assert.ok(Math.max(...deltas) <= chunk / 4 + 1, `超长字段之后单批最多 ${Math.max(...deltas)} 行`);
  pass.close();
});

test('跨很多块的无 ASCII 字段：读出内容与整文件读取相同', async () => {
  const giant = '长'.repeat(40000); // 120000 字节，块长 64 时跨约 1900 块
  const filePath = createCsv('long-field.csv', `H\n${giant}\n尾,1\n`);
  const baselinePass = await openMaterialized(filePath);
  const expected = await scanValues(baselinePass);
  baselinePass.close();
  const pass = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: 64 });
  assert.deepEqual(await scanValues(pass), expected);
  pass.close();
});

test('分块读取的单行读取预算：未闭合的引号或没有换行的超长内容在累积过程中被拒绝，不读完整个文件', async () => {
  const budget = 4096;
  const chunk = 256;
  const open = (filePath) => openToolboxCsvPass(filePath, { csvStreamChunkBytes: chunk, maxRowBytes: budget });
  // 未闭合的引号：其后 200 KB 内容都并进一个字段。
  const unterminated = createCsv('unterminated.csv', `H1,H2\na,1\nb,"未闭合\n${'c,3\n'.repeat(50000)}`);
  let batches = 0;
  let rows = 0;
  const pass = await open(unterminated);
  assert.equal(pass.streaming, true);
  await assert.rejects(pass.scanSheet(0, { onRow: () => { rows += 1; }, afterBatch: () => { batches += 1; } }), (error) => {
    assert.equal(error.code, 'EXECUTION_ROW_MEMORY_LIMIT');
    assert.match(error.message, /单行内容超过本次读取预算/);
    return true;
  });
  assert.equal(rows, 2, '超限之前的行照常交付');
  assert.ok(batches <= Math.ceil(budget / chunk) + 3, `应在预算附近停止读取，实际读了 ${batches} 块（整个文件约 ${Math.ceil(fs.statSync(unterminated).size / chunk)} 块）`);
  pass.close();

  // 没有任何 ASCII 字节的超长内容：缓冲不再无限扩容。
  const noAscii = createCsv('no-ascii.csv', `H\n${'长'.repeat(60000)}`);
  const noAsciiPass = await open(noAscii);
  let noAsciiBatches = 0;
  await assert.rejects(noAsciiPass.scanSheet(0, { afterBatch: () => { noAsciiBatches += 1; } }), { code: 'EXECUTION_ROW_MEMORY_LIMIT' });
  assert.ok(noAsciiBatches <= Math.ceil((budget * 3) / chunk) + 3, `读了 ${noAsciiBatches} 块`);
  noAsciiPass.close();

  // 预算内的文件不受影响；不传 maxRowBytes 时用默认上限（远高于这里的内容）。
  const normal = createCsv('normal.csv', `H1,H2\n${'值,"多行\n备注"\n'.repeat(500)}`);
  const baselinePass = await openMaterialized(normal);
  const expected = await scanValues(baselinePass);
  baselinePass.close();
  const bounded = await open(normal);
  assert.deepEqual(await scanValues(bounded), expected);
  bounded.close();
  const unbounded = await openToolboxCsvPass(unterminated, { csvStreamChunkBytes: chunk });
  const all = await scanValues(unbounded);
  assert.equal(all.rows.length, 3, '默认上限内未闭合的引号仍按旧规则并成一个字段');
  unbounded.close();
});

test('整读预算在读取入口执行：没能分块读取的 CSV 超过调用方给的上限时不整份读入', async () => {
  const budget = { maxBytes: 64, code: 'TOOLBOX_ROWS_SOURCE_BUDGET', message: 'CSV 文件超过按行拆分的 64 MiB 读取预算，请先转换为 XLSX 后重试' };
  // 文件头前 4 字节像 OLE：不分块读取，按旧方式整份读入后才报格式错误。
  const partialOle = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0]), Buffer.from('a,b\n'.repeat(100))]);
  const big = createCsv('partial-ole-big.csv', partialOle);
  await assert.rejects(openToolboxCsvPass(big, { csvMaterializedBudget: budget }), { code: budget.code, message: budget.message });
  // 上限内的同类文件：带上限的读取不把它交给按路径、没有上限的旧读取，按内容与扩展名不一致拒绝。
  const small = createCsv('partial-ole-small.csv', partialOle.subarray(0, 32));
  const originalReadFile = fs.readFileSync;
  const pathReads = [];
  fs.readFileSync = function spied(target, ...rest) { pathReads.push(target); return originalReadFile.call(fs, target, ...rest); };
  try {
    await assert.rejects(openToolboxCsvPass(small, { csvMaterializedBudget: budget }),
      { code: 'FILE_READ', message: '文件内容与扩展名不一致或文件已损坏，请重新导入' });
    // 打不开的路径直接报读取失败，同样不按路径重读。
    await assert.rejects(openToolboxCsvPass(path.join(path.dirname(small), 'missing.csv'), { csvMaterializedBudget: budget }),
      { code: 'FILE_READ', message: '文件为空或不可读，请重新导入' });
    await assert.rejects(openToolboxCsvPass(path.dirname(small) + path.sep + 'dir.csv', { csvMaterializedBudget: budget }), { code: 'FILE_READ' });
  } finally {
    fs.readFileSync = originalReadFile;
  }
  assert.deepEqual(pathReads, [], '带上限的整读不按路径读取文件');
  // 不带上限的调用方不变：同一份文件仍交给旧读取。
  const legacyOutcome = await openToolboxCsvPass(small, {}).then((opened) => { const { streaming } = opened; opened.close(); return { streaming }; }, (error) => ({ code: error.code }));
  assert.notEqual(legacyOutcome.streaming, true, '这类文件不分块读取');
  // 能分块读取的文件不受这个上限约束；低内存档沿用自己的上限。
  const plain = createCsv('plain.csv', 'a,b\n'.repeat(100));
  const pass = await openToolboxCsvPass(plain, { csvMaterializedBudget: budget });
  assert.equal(pass.streaming, true);
  pass.close();
  // 分块读取被关闭时，同一份文件走整读，上限生效。
  setToolboxCsvStreamingEnabled(false);
  try {
    await assert.rejects(openToolboxCsvPass(plain, { csvMaterializedBudget: budget }), { code: budget.code });
  } finally { setToolboxCsvStreamingEnabled(true); }
});

test('整读预算作用于实际读取的字节数：取大小之后文件变大也不会读过上限；上限内的结果与不带上限时相同', async () => {
  const budget = { maxBytes: 256, code: 'TOOLBOX_ROWS_SOURCE_BUDGET', message: '超过读取预算' };
  setToolboxCsvStreamingEnabled(false);
  const originalFstat = fs.fstatSync;
  const originalStat = fs.statSync;
  try {
    // 上限内：带 BOM、引号、空行、末行无换行的文件，带上限与不带上限读出的行相同。
    const samples = {
      'bom.csv': Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('H1,H2\r\n"a,1","b""2"\r\n\r\n尾,行')]),
      'plain.csv': Buffer.from('H\n1\n2\n'),
      'blank-only.csv': Buffer.from('\n\n,,\n'),
      'empty.csv': Buffer.alloc(0)
    };
    for (const [name, content] of Object.entries(samples)) {
      const filePath = createCsv(name, content);
      const read = async (options) => {
        const pass = await openToolboxCsvPass(filePath, options);
        assert.equal(pass.streaming, false);
        const rows = [];
        await pass.scanSheet(0, { onRow: (row) => rows.push(row.cells.map((cell) => cell.rawLexicalValue)) });
        pass.close();
        return rows;
      };
      assert.deepEqual(await read({ csvMaterializedBudget: budget }), await read({}), name);
    }
    // 取大小时文件还小、随后变大（这里让取大小的调用报一个偏小的值）：按实际读到的字节数拒绝。
    const grown = createCsv('grown.csv', 'a,b\n'.repeat(200));
    const understate = (original) => function patched(target, ...rest) {
      const stat = original.call(fs, target, ...rest);
      if (stat && typeof stat.size === 'number' && stat.size === 800) {
        return new Proxy(stat, { get: (object, key) => (key === 'size' ? 16 : (typeof object[key] === 'function' ? object[key].bind(object) : object[key])) });
      }
      return stat;
    };
    fs.fstatSync = understate(originalFstat);
    fs.statSync = understate(originalStat);
    await assert.rejects(openToolboxCsvPass(grown, { csvMaterializedBudget: budget }), { code: budget.code, message: budget.message });
    fs.fstatSync = originalFstat;
    fs.statSync = originalStat;
    // 恰好等于上限的文件可读，多一个字节即拒绝。
    const exact = createCsv('exact.csv', 'x'.repeat(255) + '\n');
    (await openToolboxCsvPass(exact, { csvMaterializedBudget: budget })).close();
    const over = createCsv('over.csv', 'x'.repeat(256) + '\n');
    await assert.rejects(openToolboxCsvPass(over, { csvMaterializedBudget: budget }), { code: budget.code });
    // 路径不存在：仍由旧读取按原样报告，不是预算错误。
    await assert.rejects(openToolboxCsvPass(path.join(path.dirname(exact), 'missing.csv'), { csvMaterializedBudget: budget }),
      (error) => error.code !== budget.code);
  } finally {
    fs.fstatSync = originalFstat;
    fs.statSync = originalStat;
    setToolboxCsvStreamingEnabled(true);
  }
});

test('分块解码与整文件解码逐字符相同：随机字节（含截断与非法的 UTF-8 序列、GBK）在任意块长下读出的内容不变', async () => {
  const pool = [0x0A, 0x0D, 0x22, 0x2C, 0x41, 0x80, 0xBF, 0xC0, 0xC2, 0xDF, 0xE0, 0xE4, 0xB8, 0xAD, 0xED, 0xA0, 0xEF, 0xBB, 0xBF,
    0xBD, 0xF0, 0x90, 0x8F, 0xF4, 0xF5, 0xFF, 0xD6, 0xD0];
  let seed = 20261204;
  const next = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let round = 0; round < 60; round += 1) {
    const bytes = Buffer.alloc(1 + Math.floor(next() * 90));
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = pool[Math.floor(next() * pool.length)];
    // 开头不能像 Excel 容器（否则不分块读取）。
    if (bytes[0] === 0xD0 || bytes[0] === 0x50) bytes[0] = 0x41;
    const filePath = createCsv(`fuzz-${round}.csv`, bytes);
    const baselinePass = await openMaterialized(filePath);
    const expected = await scanValues(baselinePass);
    baselinePass.close();
    for (const chunk of [1, 2, 3, 4, 7, 64]) {
      const pass = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: chunk });
      assert.equal(pass.streaming, true);
      assert.deepEqual(await scanValues(pass), expected, `${bytes.toString('hex')} 块长 ${chunk}`);
      pass.close();
    }
  }
});

test('没有给单行预算的调用方（拆分导出、合并）用默认上限：没有换行的超长内容在累积过程中被拒绝', async () => {
  assert.equal(CSV_STREAM_DEFAULT_RECORD_CHARS, 16 * 1024 * 1024);
  // 约 51 MiB、没有任何 ASCII 字节也没有换行的内容（1700 万个汉字）。
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-format-csv-'));
  tempDirectories.push(directory);
  const filePath = path.join(directory, 'endless.csv');
  const piece = Buffer.from('长'.repeat(1024 * 1024));
  const fd = fs.openSync(filePath, 'w');
  try {
    fs.writeSync(fd, 'H\n');
    for (let index = 0; index < 17; index += 1) fs.writeSync(fd, piece);
  } finally { fs.closeSync(fd); }
  const pass = await openToolboxCsvPass(filePath, {});
  assert.equal(pass.streaming, true);
  let rows = 0;
  const before = process.memoryUsage().arrayBuffers;
  let peakBuffers = 0;
  await assert.rejects(pass.scanSheet(0, {
    onRow: () => { rows += 1; },
    afterBatch: () => { peakBuffers = Math.max(peakBuffers, process.memoryUsage().arrayBuffers - before); }
  }), (error) => {
    assert.equal(error.code, 'EXECUTION_ROW_MEMORY_LIMIT');
    assert.deepEqual(error.detailLines, ['单行读取预算约 16 MiB。']);
    return true;
  });
  assert.equal(rows, 1, '超限之前的行照常交付');
  // 读取缓冲固定为一块：此前没有 ASCII 字节可切时缓冲会倍增到装下整段内容（这里约 64 MiB）。
  assert.ok(peakBuffers < 8 * 1024 * 1024, `读取缓冲增长 ${peakBuffers} 字节`);
  pass.close();
});

test('afterBatch 在一块之内按小段调用：短行密集的文件不会整块解析完才检查', async () => {
  const lines = 20000;
  const filePath = createCsv('dense.csv', 'H\n' + 'x\n'.repeat(lines));
  const pass = await openToolboxCsvPass(filePath, {});
  let rows = 0;
  let previous = 0;
  const deltas = [];
  const summary = await pass.scanSheet(0, {
    onRow: () => { rows += 1; },
    afterBatch: () => { deltas.push(rows - previous); previous = rows; }
  });
  assert.equal(summary.rowCount, lines + 1);
  // 整个文件只有一块（40 KB）；每段 16 Ki 字符，每行 2 个字符。
  assert.ok(deltas.length >= 3, `应分成多段：${deltas.length}`);
  assert.ok(Math.max(...deltas) <= CSV_AFTER_BATCH_SLICE_CHARS / 2 + 1, `单段最多 ${Math.max(...deltas)} 行`);
  // 没有钩子时结果相同。
  const plain = await openToolboxCsvPass(filePath, {});
  assert.equal((await plain.scanSheet(0, {})).rowCount, lines + 1);
  plain.close();
  pass.close();
});

test('afterBatch 得到的比例只算到已经交付的地方：不到一块的小文件也一点点推进，读完正好到 1', async () => {
  const body = '甲,乙,1\n'.repeat(12000); // 按字符分小段交付，按字节算比例：两者的长度不同
  for (const [name, content, chunkBytes] of [['small.csv', `H\n${body}`], ['bom.csv', `\ufeffH\n${body}`], ['chunks.csv', `H\n${body}`, 50000]]) {
    const pass = await openToolboxCsvPass(createCsv(name, content), chunkBytes ? { csvStreamChunkBytes: chunkBytes } : {});
    const shares = [];
    const rowsAt = [];
    let rows = 0;
    await pass.scanSheet(0, { onRow: () => { rows += 1; }, afterBatch: (share) => { shares.push(share); rowsAt.push(rows); } });
    pass.close();
    assert.ok(shares.length >= 4, name);
    assert.deepEqual(shares, shares.toSorted((left, right) => left - right), name);
    assert.equal(shares.at(-1), 1, name);
    // 每行长短相同，读到的行数就是真实的进度。
    shares.forEach((share, index) => assert.ok(Math.abs(share - rowsAt[index] / rows) < 0.01, `${name} 第 ${index + 1} 次：报 ${share}，实际 ${rowsAt[index] / rows}`));
  }
});

test('afterBatch 得到的比例按字节算：一块里前面全是数字、后面全是中文（或反过来）也准', async () => {
  const digits = '1234567,7654321\n'.repeat(9000);
  const chinese = '转账备注说明,清算资金往来😀\n'.repeat(4000);
  for (const [name, content] of [['digits-first.csv', `H\n${digits}${chinese}`], ['chinese-first.csv', `H\n${chinese}${digits}`]]) {
    const pass = await openToolboxCsvPass(createCsv(name, content));
    let read = 0;
    let checked = 0;
    let last = 0;
    await pass.scanSheet(0, {
      onRow: (row) => { read += Buffer.byteLength(`${row.cells.map((cell) => cell.rawLexicalValue).join(',')}\n`); },
      afterBatch: (share) => {
        checked += 1;
        last = share;
        assert.ok(Math.abs(share - read / Buffer.byteLength(content)) < 0.01, `${name} 第 ${checked} 次：报 ${share}，实际 ${read / Buffer.byteLength(content)}`);
      }
    });
    pass.close();
    assert.ok(checked > 4, name);
    assert.equal(last, 1, name);
  }
});

test('csvOnSourceBytes：按先后给出文件的全部原文字节，含 BOM；不传时与原来相同', async () => {
  const content = Buffer.from(`\ufeffH1,H2\r\n${'文字,"引号,换行\n"\r\n'.repeat(3000)}`);
  const filePath = createCsv('source-bytes.csv', content);
  const parts = [];
  const pass = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: 1000, csvOnSourceBytes: (bytes) => parts.push(Buffer.from(bytes)) });
  const scanned = await scanValues(pass);
  pass.close();
  assert.ok(parts.length > 10);
  assert.deepEqual(Buffer.concat(parts), content);
  const plain = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: 1000 });
  assert.deepEqual(await scanValues(plain), scanned);
  plain.close();
});

test('afterBatch：每块之后等待调用方的异步钩子再读下一块', async () => {
  const filePath = createCsv('after-batch.csv', 'H\n' + 'a,1\n'.repeat(100));
  const pass = await openToolboxCsvPass(filePath, { csvStreamChunkBytes: 64 });
  const events = [];
  let rows = 0;
  const summary = await pass.scanSheet(0, {
    onRow: () => { rows += 1; },
    afterBatch: async () => {
      const before = rows;
      await new Promise((resolve) => setTimeout(resolve, 1));
      events.push(rows - before);
    }
  });
  assert.equal(summary.rowCount, 101);
  assert.ok(events.length >= 5);
  assert.ok(events.every((delta) => delta === 0), '钩子等待期间不应有新行回调');
  pass.close();
});

test('探测文件头时读取出错：默认退回整文件读取（旧行为）；严格 UTF-8 模式直接报读不了，不走宽松解码', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-csv-probe-'));
  tempDirectories.push(directory);
  const filePath = path.join(directory, 'gbk.csv');
  fs.writeFileSync(filePath, Buffer.concat([Buffer.from('ID,Amount\r\n'), Buffer.from([0xd6, 0xd0]), Buffer.from(',10\r\n')]));
  const failProbeOnce = () => {
    const original = fs.openSync;
    let failed = false;
    t.mock.method(fs, 'openSync', (target, ...rest) => {
      if (!failed && path.resolve(String(target)) === filePath) { failed = true; throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); }
      return original.call(fs, target, ...rest);
    });
  };

  failProbeOnce();
  const lenient = await openToolboxCsvPass(filePath);
  const rows = [];
  await lenient.scanSheet(lenient.sheets[0], { onRow: (row) => rows.push(row.cells.map((cell) => cell.matchProjectionValue)) });
  await lenient.close();
  assert.equal(rows.length, 2);
  assert.ok(String(rows[1][0]).includes('\ufffd'), '旧行为：整文件读取按 UTF-8 宽松解码');
  t.mock.restoreAll();

  failProbeOnce();
  await assert.rejects(openToolboxCsvPass(filePath, { csvRejectInvalidUtf8: true }), (error) => error instanceof FileValidationError && error.code === 'FILE_READ');
  t.mock.restoreAll();

  // 没有读取故障时，严格模式照常在分块读取里拒绝。
  const strict = await openToolboxCsvPass(filePath, { csvRejectInvalidUtf8: true });
  await assert.rejects(strict.scanSheet(strict.sheets[0], { onRow() {} }), (error) => error.code === 'CSV_ENCODING_NOT_UTF8');
  await strict.close();
});

// v3.2.33 共享读取层新增的严格引号选项只给新模块用：工具箱没有打开，读法必须与以前一样。
test('csvRejectAmbiguousQuotes 默认关闭：引号没关闭、写在文字中间时照旧宽松解析；打开后报错并指出行号', async () => {
  for (const [content, line] of [['a,b,c\r\n1,"x,10\r\n2,y,20\r\n', 2], ['a,b,c\r\n0,z,5\r\n1,5" pipe,10\r\n2,6" pipe,20\r\n', 3]]) {
    const filePath = createCsv('quotes.csv', content);
    const expected = (await scanValues(await openMaterialized(filePath))).rows;
    const lenient = await openToolboxCsvPass(filePath);
    assert.deepEqual((await scanValues(lenient)).rows, expected);
    lenient.close();
    const strict = await openToolboxCsvPass(filePath, { csvRejectAmbiguousQuotes: true, csvStreamChunkBytes: 7 });
    await assert.rejects(scanValues(strict), (error) => error instanceof FileValidationError && error.code === 'CSV_QUOTE_AMBIGUOUS'
      && error.message.includes(`「quotes.csv」第 ${line} 行`));
    strict.close();
  }
});
