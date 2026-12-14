'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const XLSX = require('xlsx');
const JSZip = require('jszip');

const MiB = 1024 * 1024;
const ROOT = path.resolve(__dirname, '../../../..');
const source = (name) => require(path.join(ROOT, 'src', name));
const helper = (name) => require(path.join(ROOT, 'tests/helpers', name));
function temporary(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function snapshot(provider) {
  return Object.fromEntries(['memoryBudgetBytes', 'lruMaxEntries', 'cacheMaxBytes', 'directReadCacheBytes', 'strictClose',
    'preserveOnClose', 'tempRoot'].map((key) => [key, provider[key]]));
}
function assertEffective(actual, expected) {
  for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key);
}

// 输出 Writer 使用 inlineStr；加入合法未引用 SST，观测回读的真实 adaptive 配置。
async function addUnreferencedSst(filePath) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  zip.file('xl/sharedStrings.xml', '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>验证预算</t></si></sst>');
  const rels = await zip.file('xl/_rels/workbook.xml.rels').async('string');
  zip.file('xl/_rels/workbook.xml.rels', rels.replace('</Relationships>',
    '<Relationship Id="consumerSst" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>'));
  const contentTypes = await zip.file('[Content_Types].xml').async('string');
  zip.file('[Content_Types].xml', contentTypes.replace('</Types>',
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>'));
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

// 观测生产适配器实际创建的 provider，保持真实 ZIP、SST、数据库和关闭行为。
// 同一组行为合同已在迁移前固定基线上执行；此处直接覆盖当前公共入口。
test('消费方有效预算、覆盖规则和 R3/R4 差异保持固定基线合同', async (t) => {
  const providerModule = source('backend/xlsx/shared-strings-provider');
  const load = providerModule.loadSharedStringsProvider;
  const observations = [];
  t.mock.method(providerModule, 'loadSharedStringsProvider', async function (...args) {
    const caller = new Error().stack;
    const provider = await load(...args);
    observations.push({ caller, options: args[2], provider, effective: snapshot(provider) });
    return provider;
  });
  const rich = source('backend/xlsx/rich-workbook');
  const richCalls = [];
  for (const key of ['openRichWorkbook', 'openSingleSheetRichWorkbook']) {
    const original = rich[key];
    t.mock.method(rich, key, async function (...args) {
      richCalls.push({ caller: new Error().stack, key, options: args[1] || {} });
      return original(...args);
    });
  }

  await t.test('L1 三个生产入口保留各自列宽与 maxRows，legacy 不接 adaptive', async (t) => {
    const legacy = source('backend/xlsx/legacy/streaming-xlsx-reader');
    const original = legacy.readXlsxStreamed, calls = [];
    t.mock.method(legacy, 'readXlsxStreamed', async function (...args) {
      calls.push(args[2]); return original(...args);
    });
    const root = temporary(t, 'xlsx-consumer-l1-'), filename = path.join(root, 'source.xlsx');
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['列A', '列B'], ['0001', '1000.00']]), '数据');
    XLSX.writeFile(book, filename, { bookSST: true });
    const before = observations.length;
    const { readMeaningfulRowsHead } = source('backend/file-service/readers');
    assert.deepEqual(await readMeaningfulRowsHead(filename, 1, { maxColCount: 2 }),
      { rows: [['列A', '列B']], truncated: true });
    assert.deepEqual(calls.at(-1), { colCount: 2, maxRows: 1, decodeTextEscapes: false, singleSheetFallback: false });
    const { streamLinkedRowsToInsert } = source('main-process/linked-table-stream-source');
    const rows = [];
    assert.deepEqual(await streamLinkedRowsToInsert(filename, { expectedHeaders: ['列A', '列B'] }, (row) => rows.push(row)), { matched: true });
    assert.deepEqual(rows, [{ 列A: '0001', 列B: '1000.00' }]);
    // v3.2.22 B113：链接表流式导入还原 OOXML 文本转义（与非流式读取一致）；工具箱入口不还原
    // release/v3.2.24（Codex 审查第 2 轮）：唯一的工作表不在 sheet1.xml 时读这张表，与表头识别、模板预检一致
    assert.deepEqual(calls.at(-1), { colCount: 2, decodeTextEscapes: true, singleSheetFallback: true });
    const toolbox = source('main-process/toolbox-stream-io');
    const data = [];
    assert.equal((await toolbox.streamDataRows(filename, (row) => data.push(row))).dataRowCount, 1);
    assert.deepEqual(calls.at(-1), { colCount: toolbox.TOOLBOX_MAX_COL_COUNT });
    assert.deepEqual(data[0].slice(0, 2), ['0001', '1000.00']);
    assert.deepEqual(await toolbox.readHeaderRowStreamed(filename), ['列A', '列B']);
    assert.deepEqual(calls.at(-1), { colCount: toolbox.TOOLBOX_MAX_COL_COUNT, maxRows: toolbox.TOOLBOX_HEADER_SCAN_MAX_ROWS });
    assert.equal(observations.length, before, 'legacy 消费者未创建 adaptive SST');
  });

  await t.test('L2 helper 消费者保留原解析差异，T1 仍自行装配并完整加载 SST', async (t) => {
    const before = observations.length;
    const root = temporary(t, 'xlsx-consumer-l2-'), filename = path.join(root, 'flow.xlsx');
    const { writeXlsx, flowRow } = helper('flow-statement-xlsx');
    await writeXlsx(filename, { rowCount: 1, row: flowRow, sharedStrings: ['原值'] });
    const vccRows = [];
    const vcc = await source('backend/vcc-op-calc-import/reader').streamFlowFile(filename, { onDataRow: (row) => vccRows.push(row) });
    assert.equal(vcc.dataRows, 1); assert.equal(vccRows.length, 1);
    const pass = await source('backend/toolbox-format/xlsx-pass').openToolboxXlsxPass(filename, { sourceRegistryId: 'consumer-registry' });
    try {
      assert.ok(Array.isArray(pass.sharedStrings));
      assert.deepEqual(pass.sharedStrings, ['原值']);
      assert.equal(pass.sourceRegistryId, 'consumer-registry');
      const rows = []; await pass.scanSheet(0, { onRow: (row) => rows.push(row) });
      assert.equal(rows.length, 2);
    } finally { await pass.close(); }
    assert.equal(observations.length, before, 'L2/T1 未引入 adaptive 或更改原 SST 能力');
  });

  for (const [name, open, preserves] of [
    ['模板文件表头读取（原 Position 读法）', source('main-process/template-resources/xlsx-header-reader').openPositionWorkbook, true],
    ['VCC S1', source('backend/vcc-financial-op/workbook-reader').openWorkbookSheets, false]
  ]) {
    await t.test(`${name} 保留 undefined 默认、Number 转换、null 拒绝及本域关闭规则`, async (t) => {
      const root = temporary(t, 'xlsx-consumer-s1-');
      const filename = path.join(root, 'source.xlsx');
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['表头'], ['原值']]), '数据');
      XLSX.writeFile(book, filename, { bookSST: true });
      for (const options of [{}, { sstMemoryBudgetBytes: undefined, sstLruMaxEntries: undefined },
        { sstMemoryBudgetBytes: '1024', sstLruMaxEntries: '3' }]) {
        const tempRoot = path.join(root, randomUUID());
        const workbook = await open(filename, { ...options, sstTempRoot: tempRoot,
          cacheMaxBytes: 1, strictClose: true, preserveSstOnClose: true });
        try {
          assertEffective(snapshot(workbook.sharedStrings), {
            memoryBudgetBytes: options.sstMemoryBudgetBytes === '1024' ? 1024 : 64 * MiB,
            lruMaxEntries: options.sstLruMaxEntries === '3' ? 3 : 8192,
            cacheMaxBytes: undefined, directReadCacheBytes: undefined, strictClose: false, preserveOnClose: preserves, tempRoot
          });
          assert.equal(workbook.sharedStrings.get(0), '表头');
          assert.equal(fs.existsSync(tempRoot), false, '未落盘不创建目录');
        } finally { await workbook.close(); }
      }
      for (const options of [{ sstMemoryBudgetBytes: null }, { sstLruMaxEntries: null }]) {
        await assert.rejects(open(filename, { ...options, sstTempRoot: path.join(root, randomUUID()) }),
          (error) => /SST.*(memory budget|LRU)/.test([error.message, ...(error.detailLines || [])].join(' ')));
      }
      const tempRoot = path.join(root, 'spill');
      const workbook = await open(filename, { sstTempRoot: tempRoot, sstMemoryBudgetBytes: 1,
        sstLruMaxEntries: 2, preserveSstOnClose: true });
      assert.equal(workbook.sharedStrings.mode, 'disk');
      await workbook.close();
      assert.equal(fs.existsSync(tempRoot), preserves, '只有 Position 转发 preserveSstOnClose');
    });
  }

  await t.test('R3 和 R4 四处 VCC 真实导入、原件导出、待确认导出保留不同 cache 和取消桥接', async (t) => {
    const before = observations.length, callBefore = richCalls.length;
    const sheetReader = source('backend/vcc-financial-op/workbook-reader');
    const openSheets = sheetReader.openWorkbookSheets, sheetCalls = [];
    t.mock.method(sheetReader, 'openWorkbookSheets', async function (...args) {
      const caller = new Error().stack;
      const workbook = await openSheets(...args);
      sheetCalls.push({ caller, provider: workbook.sharedStrings });
      return workbook;
    });
    const { createReviewFixture, T, CURRENCIES } = helper('vcc-review-export');
    const f = await createReviewFixture(t, { subjects: ['甲'], writeOptions: { bookSST: true } });
    const { writeDatasetWorkbook, EXPORT_KINDS } = source('main-process/vcc-financial-op-dataset-writer');
    const archiveSources = f.db.prepare('SELECT id AS sourceId, source_sha256 AS sha256, source_size_bytes AS sizeBytes FROM vcc_fin_op_import_sources').all()
      .map((entry) => ({ ...entry, filePath: path.join(f.archiveRoot, 'blobs', entry.sha256), fileName: path.basename(f.filePath) }));
    const raw = await writeDatasetWorkbook({ db: f.db, targetMonth: '2026-06', sourceType: T.SYSTEM_OP,
      targetKind: EXPORT_KINDS.RAW, outputPath: path.join(f.dir, 'system.xlsx'), archiveSources });
    assert.equal(raw.dataCount, CURRENCIES.length);
    const { prepareReviewManifest, extractReviewSources } = source('backend/vcc-financial-op/review-export-plan');
    const { writeReviewWorkbook } = source('main-process/vcc-financial-op-review-writer');
    const { validateReviewWorkbook } = source('main-process/vcc-financial-op-review-validator');
    const controller = new AbortController();
    const options = { ...f, appVersion: '3.2.9', manifestPath: path.join(f.dir, 'manifest.sqlite'),
      filePath: path.join(f.dir, 'review.xlsx'), signal: controller.signal };
    await prepareReviewManifest(options); await extractReviewSources(options);
    await writeReviewWorkbook(options);
    await addUnreferencedSst(options.filePath);
    const result = await validateReviewWorkbook(options);
    assert.ok(result.sheetCount > 1);
    for (const consumer of ['workbook-import-plan.js', 'system-op-importer.js',
      'vcc-financial-op-dataset-writer.js', 'vcc-financial-op-review-validator.js', 'review-export-plan.js']) {
      const calls = richCalls.slice(callBefore).filter((entry) => entry.caller.includes(consumer));
      assert.ok(calls.length > 0, `${consumer} 真实路径已调用`);
      const isReview = consumer === 'review-export-plan.js';
      // v3.2.29：只有预检与正式导入启用随机读缓存，导出与校验仍按原来的方式读取。
      const directReadCacheBytes = ['workbook-import-plan.js', 'system-op-importer.js'].includes(consumer) ? 32 * MiB : undefined;
      for (const call of calls) {
        assert.equal(Object.hasOwn(call.options, 'cacheMaxBytes'), isReview, `${consumer} cache 显式性`);
        assert.equal(call.options.cacheMaxBytes, isReview ? 64 * MiB : undefined);
        assert.equal(call.options.directReadCacheBytes, directReadCacheBytes, `${consumer} 随机读缓存`);
        assert.equal(Object.hasOwn(call.options, 'cancelToken'), consumer !== 'vcc-financial-op-dataset-writer.js');
      }
      const entries = observations.slice(before).filter((entry) => entry.caller.includes(consumer));
      assert.ok(entries.length > 0);
      // 预检核对拒付明细用与正式导入相同的 VCC S1 读取器，共享字符串直接用 rich 读取器已载入的那份；S1 自己载入时的合同见上面的子用例。
      assert.equal(entries.some((entry) => entry.caller.includes('workbook-reader.js')), false, `${consumer} 没有让 VCC S1 读取器另外载入共享字符串`);
      const sheetReaders = sheetCalls.filter((entry) => entry.caller.includes(consumer));
      assert.equal(sheetReaders.length, consumer === 'workbook-import-plan.js' ? 1 : 0, `${consumer} 使用 VCC S1 读取器的次数`);
      assert.equal(sheetReaders.every((sheet) => entries.some((entry) => entry.provider === sheet.provider)), true, `${consumer} 复用已载入的共享字符串`);
      for (const entry of entries) {
        assertEffective(entry.effective, { memoryBudgetBytes: 64 * MiB, lruMaxEntries: 8192,
          cacheMaxBytes: isReview ? 64 * MiB : undefined, directReadCacheBytes, strictClose: true, preserveOnClose: false });
        assert.match(path.basename(entry.effective.tempRoot), /^rich-xlsx-sst-/);
        assert.equal(path.dirname(entry.effective.tempRoot), os.tmpdir());
        assert.equal(entry.provider.closed, true);
      }
    }
    controller.abort();
    for (const consumer of ['review-export-plan.js', 'vcc-financial-op-review-validator.js']) {
      const call = richCalls.slice(callBefore).find((entry) => entry.caller.includes(consumer));
      assert.equal(call.options.cancelToken.cancelled, true, `${consumer} 保留实时 signal 桥接`);
    }
  });
});
