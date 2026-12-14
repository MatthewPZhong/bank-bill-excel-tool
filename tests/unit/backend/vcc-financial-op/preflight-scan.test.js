'use strict';

// v3.2.29 VCC 财务OP 预检提速：表头预筛、补录检查只读判定列并复用共享字符串、取消与性能记录。
//   这些改动只减少重复计算与读盘，预检计划必须与逐行完整识别、整行读取时相同。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const XLSX = require('xlsx');
const JSZip = require('jszip');
const definitions = require('../../../../src/backend/vcc-financial-op/definitions');
const plan = require('../../../../src/backend/vcc-financial-op/workbook-import-plan');
const reader = require('../../../../src/backend/vcc-financial-op/workbook-reader');
const mapper = require('../../../../src/backend/vcc-financial-op/row-mapper');
const { AdaptiveSharedStringsProvider } = require('../../../../src/backend/xlsx/shared-strings-provider');
const { createImportMetrics } = require('../../../../src/backend/vcc-financial-op/import-metrics');

const { SOURCE_TYPES: T, CHANNEL_HEADERS, RECHARGE_HEADERS, PENDING_V1_HEADERS, SYSTEM_OP_HEADERS } = definitions;
const MONTH = '2026-06';
const CHANNEL = definitions.getSourceDefinition(T.CHANNEL);

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function temporary(t, prefix = 'vcc-preflight-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeBook(dir, name, sheets) {
  const book = XLSX.utils.book_new();
  for (const sheet of sheets) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(sheet.rows), sheet.name);
  const filePath = path.join(dir, name);
  XLSX.writeFile(book, filePath, { bookSST: true });
  return filePath;
}

const channelRow = (id, extra = {}, headers = CHANNEL_HEADERS) => {
  const row = { 渠道订单号: id, 账单日期: '2026-06-10', 通道名称: 'XPAY', 借贷方向: 'in', billdate: '2026-06-20',
    结算币种: 'USD', 实际到账金额: '10', 部门: 'VCC', MID: `M-${id}`, 备注: `备注 ${id}`, ...extra };
  return headers.map((header) => row[header] ?? '');
};

// 计划里的随机 ID 按出现顺序改写，便于比较两次预检。
function comparablePlan(value) {
  const ids = new Map();
  return JSON.parse(JSON.stringify(value, (key, item) => {
    if (!['planId', 'sourceId', 'physicalFileId'].includes(key) || typeof item !== 'string') return item;
    if (!ids.has(item)) ids.set(item, `id-${ids.size + 1}`);
    return ids.get(item);
  }));
}

// ---- 表头预筛 ----

const cellsOf = (values) => values.map((value, columnIndex) => {
  if (value === null) return { columnIndex, cellType: 'blank' };
  if (typeof value === 'number') return { columnIndex, cellType: 'number', rawLexicalValue: String(value), decodedSemanticValue: value };
  return { columnIndex, cellType: 'text', decodedSemanticValue: value };
});

test('表头预筛只跳过一定不是表头的行：内置结构、用户结构和极短结构下都与逐行识别一致', () => {
  const structures = [
    null,
    { [T.CHANNEL]: { headers: [...CHANNEL_HEADERS.slice(0, 20), '自定义列A', '自定义列B'], versionLabel: 'V2' },
      [T.SYSTEM_OP]: { headers: [...SYSTEM_OP_HEADERS].reverse(), versionLabel: 'V9' } },
    // 半数列只有 1 列的结构：一个已知表头词就可能构成表头，门槛随之降为 1。
    { [T.PENDING]: { headers: ['仅此一列'], versionLabel: 'V3' } },
    { [T.FEE_FX]: { headers: ['订单号', '', '金额'], versionLabel: 'V4' } }
  ];
  const next = random(20261213);
  const pick = (list) => list[Math.floor(next() * list.length)];
  let skipped = 0;
  let evidences = 0;
  for (const structure of structures) {
    const rules = plan.headerRulesFor(structure);
    const mayBeHeaderRow = plan.createHeaderPrefilter(rules);
    const words = [...new Set([...rules.flatMap((rule) => [...rule.headers, ...rule.features]), ...PENDING_V1_HEADERS])].filter(Boolean);
    const headerRows = [...rules.map((rule) => rule.headers), PENDING_V1_HEADERS];
    for (let round = 0; round < 12000; round += 1) {
      let values;
      const mode = next();
      if (mode < 0.05) values = [...pick(headerRows)];
      else if (mode < 0.3) {
        values = [...pick(headerRows)];
        for (let count = Math.floor(next() * values.length); count > 0; count -= 1) {
          values[Math.floor(next() * values.length)] = pick(['', ' ', null, '数据', `D${round}`, 123]);
        }
      } else {
        values = Array.from({ length: 1 + Math.floor(next() * 50) }, () => pick(['', null, `V${round}`, next() * 1000, 'USD', 'in', '入']));
        for (let count = Math.floor(next() * 4); count > 0; count -= 1) {
          values[Math.floor(next() * values.length)] = pick([(word) => word, (word) => ` ${word}\t`, (word) => `　${word}`])(pick(words));
        }
        if (next() < 0.2) { const word = pick(words); values[0] = word; values[values.length - 1] = word; }
      }
      const cells = cellsOf(values);
      const evidence = plan.classifyHeaderRow(plan.rowValues({ cells }), rules);
      const may = mayBeHeaderRow(cells);
      if (evidence) evidences += 1;
      if (!may) {
        skipped += 1;
        assert.equal(evidence, null, `被跳过的行不得是表头：${JSON.stringify(values).slice(0, 200)}`);
      }
    }
  }
  assert.ok(evidences > 4000, `样本须包含足够多的表头行，实际 ${evidences}`);
  assert.ok(skipped > 10000, `多数数据行应被跳过，实际 ${skipped}`);
});

test('普通数据行不进入完整表头识别，单个已知表头词也不够', () => {
  const mayBeHeaderRow = plan.createHeaderPrefilter();
  assert.equal(mayBeHeaderRow(cellsOf(channelRow('CH-1'))), false);
  assert.equal(mayBeHeaderRow(cellsOf(channelRow('CH-1', { 备注: '通道名称' }))), false);
  assert.equal(mayBeHeaderRow(cellsOf(channelRow('CH-1', { 备注: '通道名称', 场景: '渠道订单号' }))), true);
  assert.equal(mayBeHeaderRow(cellsOf([...RECHARGE_HEADERS])), true);
  assert.equal(mayBeHeaderRow(cellsOf([null, '', '  '])), false);
});

// ---- 补录检查：只读判定列 ----

test('补录判定只依赖声明的列：只保留这些列与整行判定逐项相同，并与正式导入的映射结论一致', () => {
  const next = random(7);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const declared = new Set(mapper.CHANNEL_CORRECTION_HEADERS);
  const choices = {
    渠道订单号: ['CH-1', 'CH-2', '', '  '], 账单日期: ['2026-06-10', '2026/6/1', '2026-07-01', '', '不是日期'],
    通道名称: ['XPAY', 'CITI', '', ' '], 借贷方向: ['in', 'out', '入', '', 'x'], billdate: ['2026-06-20', '2026-07-02', '', '坏日期'],
    交易币种: ['USD', 'CNH', '', 'XXX'], 交易金额: ['1.23', '', 'abc', '1e3', '-5', '1.234'],
    清算币种: ['EUR', '', 'ZZZ'], 清算金额: ['8', '', '七'], 结算币种: ['HKD', '', 'usd'], 实际到账金额: ['9.9', '', '--'],
    部门: ['VCC', ''], MID: ['M1', ''], 备注: ['任意文字', '']
  };
  let candidates = 0;
  for (let round = 0; round < 6000; round += 1) {
    const values = CHANNEL_HEADERS.map((header) => (choices[header] ? pick(choices[header]) : `其他-${header}-${round}`));
    const partial = values.map((value, index) => (declared.has(CHANNEL_HEADERS[index]) ? value : ''));
    const keyCellType = pick(['s', 'inlineStr', 'n', undefined]);
    const request = { targetMonth: MONTH, keyCellType, sourceRow: round + 2 };
    const whole = mapper.inspectChannelCorrectionCandidate({ values, ...request });
    assert.deepEqual(mapper.inspectChannelCorrectionCandidate({ values: partial, ...request }), whole);
    const mapped = mapper.mapDetailRow({ sourceType: T.CHANNEL, values, assignedSubject: '预检', sourceFile: '', sheetName: '', ...request });
    const problems = mapper.channelCorrectionProblems((field) => values[CHANNEL.indexes[field]], MONTH);
    assert.equal(whole !== null, mapped.disposition === 'format_error' && mapped.validationField !== '账单日期' && problems.length > 0);
    if (whole) {
      candidates += 1;
      assert.equal(whole.idempotencyKey, mapped.idempotencyKey);
    }
  }
  assert.ok(candidates > 500, `样本须包含足够多的可补录行，实际 ${candidates}`);
});

test('只读部分列：其余列为空串、行号与业务键类型不变；这些列全等于表头文字时要求整行读取', async (t) => {
  const dir = temporary(t);
  const rows = [CHANNEL_HEADERS, channelRow('CH-1'), channelRow('CH-2', { 备注: '' }), channelRow('CH-3')];
  const file = writeBook(dir, 'channel.xlsx', [{ name: '通道', rows }]);
  const read = async (filePath, onlyHeaders) => {
    const seen = [];
    await reader.streamDetailRows(filePath, T.CHANNEL, { sheetName: '通道', sheetIndex: 0, headerRow: 1, onlyHeaders,
      onDataRow: ({ rowR, values, keyCellType }) => seen.push({ rowR, values, keyCellType }) });
    return seen;
  };
  const whole = await read(file, null);
  const only = await read(file, ['渠道订单号', '通道名称']);
  assert.deepEqual(whole.map((row) => row.values), rows.slice(1));
  assert.deepEqual(only.map(({ rowR, keyCellType }) => ({ rowR, keyCellType })), whole.map(({ rowR, keyCellType }) => ({ rowR, keyCellType })));
  assert.deepEqual(only.map((row) => row.values), whole.map((row) => row.values.map((value, index) => (
    ['渠道订单号', '通道名称'].includes(CHANNEL_HEADERS[index]) ? value : ''
  ))));

  const suspect = writeBook(dir, 'suspect.xlsx', [{ name: '通道', rows: [CHANNEL_HEADERS, channelRow('CH-1'),
    channelRow('渠道订单号', { 通道名称: ' 通道名称 ' })] }]);
  await assert.rejects(read(suspect, ['渠道订单号', '通道名称']), reader.PartialHeaderRowError);
  assert.equal((await read(suspect, null)).length, 2, '整行读取确认不是重复表头，按数据行返回');
  const duplicated = writeBook(dir, 'duplicated.xlsx', [{ name: '通道', rows: [CHANNEL_HEADERS, channelRow('CH-1'), CHANNEL_HEADERS] }]);
  await assert.rejects(read(duplicated, null), { code: 'vcc-sheet-ambiguous', message: /第 3 行存在重复业务表头/ });
  await assert.rejects(read(file, ['没有这一列']), TypeError);
});

test('补录检查遇到疑似重复表头的行改为整行重扫，候选清单不丢失、不重复', async (t) => {
  // 用户结构把识别用的特征列改名后，第一遍不会把「判定列全等于表头文字」的行当成第二个表头。
  const headers = CHANNEL_HEADERS.map((header) => ({ 渠道订单号: '订单编号新', 通道名称: '渠道新', 清算净金额: '净额新' }[header] || header));
  const judged = new Set(mapper.CHANNEL_CORRECTION_HEADERS);
  const suspectRow = CHANNEL_HEADERS.map((header, index) => (judged.has(header) ? headers[index] : `数据-${index}`));
  const rows = [headers, channelRow('CH-1'), channelRow('CH-2', { 借贷方向: '' }), suspectRow, channelRow('CH-3', { 实际到账金额: '坏' })];
  const file = writeBook(temporary(t), 'renamed.xlsx', [{ name: '通道', rows }]);
  const stream = reader.streamDetailRows;
  const passes = [];
  t.mock.method(reader, 'streamDetailRows', function (...args) { passes.push(args[2].onlyHeaders); return stream.apply(this, args); });
  const result = await plan.inspectWorkbookImportPlan([file], { targetMonth: MONTH,
    sourceStructures: { [T.CHANNEL]: { headers, versionLabel: 'V2' } } });
  assert.deepEqual(passes, [mapper.CHANNEL_CORRECTION_HEADERS, null]);
  const [source] = result.sources;
  assert.equal(source.status, 'ready');
  assert.equal(source.channelCorrectionCandidates.total, 2);
  assert.deepEqual(source.channelCorrectionCandidates.candidates.map((item) => [item.sourceRow, item.idempotencyKey]), [[3, 'CH-2'], [5, 'CH-3']]);
});

// ---- 共享字符串复用 ----

test('补录检查直接使用第一遍已载入的共享字符串；来自其他条目时不复用', async (t) => {
  const dir = temporary(t);
  const file = writeBook(dir, 'channel.xlsx', [{ name: '通道', rows: [CHANNEL_HEADERS, channelRow('CH-1'), channelRow('CH-2', { 借贷方向: '' })] }]);
  // 每载入一次共享字符串就有一个读取器被关闭一次。
  const { close } = AdaptiveSharedStringsProvider.prototype;
  const closed = [];
  const observer = t.mock.method(AdaptiveSharedStringsProvider.prototype, 'close', function () { closed.push(this); return close.call(this); });
  const result = await plan.inspectWorkbookImportPlan([file], { targetMonth: MONTH });
  assert.equal(result.sources[0].channelCorrectionCandidates.total, 1);
  assert.equal(closed.length, 1, '整个预检只载入一次共享字符串');
  assert.ok(closed[0].cacheMisses === 0 && closed[0].mode === 'memory' && closed[0].closed);
  observer.mock.restore();

  const foreign = { get: () => '不应取用', count: 1, close: async () => { throw new Error('不属于本读取器'); } };
  const reused = await reader.openWorkbookSheets(file, { reusableSharedStrings: { provider: foreign, entryPath: 'xl/sharedStrings.xml' } });
  assert.equal(reused.sharedStrings, foreign);
  await reused.close();
  for (const entryPath of [null, 'xl/strings/other.xml']) {
    const own = await reader.openWorkbookSheets(file, { reusableSharedStrings: { provider: foreign, entryPath } });
    assert.notEqual(own.sharedStrings, foreign);
    assert.equal(own.sharedStrings.get(0), CHANNEL_HEADERS[0]);
    await own.close();
    assert.equal(own.sharedStrings.closed, true);
  }

  // 工作簿没有共享字符串时两处都为空表，同样可以复用。
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  zip.remove('xl/sharedStrings.xml');
  const bare = path.join(dir, 'bare.xlsx');
  fs.writeFileSync(bare, await zip.generateAsync({ type: 'nodebuffer' }));
  const empty = { get: () => undefined, count: 0, close: async () => { throw new Error('不属于本读取器'); } };
  const none = await reader.openWorkbookSheets(bare, { reusableSharedStrings: { provider: empty, entryPath: null } });
  assert.equal(none.sharedStrings, empty);
  await none.close();
});

// ---- 取消与执行期检查 ----

test('预检在哈希、载入、扫描和补录检查任一阶段取消都返回「已取消」；执行期检查的错误原样透出', async (t) => {
  const dir = temporary(t);
  const rows = [CHANNEL_HEADERS, ...Array.from({ length: 400 }, (_, index) => channelRow(`CH-${index}`, index % 7 ? {} : { 借贷方向: '' }))];
  const file = writeBook(dir, 'channel.xlsx', [{ name: '通道', rows }]);
  let total = 0;
  await plan.inspectWorkbookImportPlan([file], { targetMonth: MONTH, shouldCancel: () => { total += 1; return false; } });
  assert.ok(total > 800, `两遍扫描都应检查取消，实际 ${total} 次`);
  const points = new Set([1, 2, 3, 5, 10, 60, total - 1, total]);
  for (let at = 100; at < total; at += 97) points.add(at);
  for (const at of points) {
    let calls = 0;
    await assert.rejects(
      plan.inspectWorkbookImportPlan([file], { targetMonth: MONTH, shouldCancel: () => (calls += 1) >= at }),
      { code: 'vcc-import-cancelled', message: '已取消预检' },
      `第 ${at} 次检查时取消`
    );
  }

  let checks = 0;
  await plan.inspectWorkbookImportPlan([file], { targetMonth: MONTH, checkMemory: () => { checks += 1; } });
  assert.ok(checks > 800);
  for (const at of [1, 30, Math.floor(checks / 2), checks]) {
    const pressure = Object.assign(new Error('系统可用内存已降至安全余量以下'), { code: 'EXECUTION_SYSTEM_MEMORY_PRESSURE' });
    let calls = 0;
    await assert.rejects(
      plan.inspectWorkbookImportPlan([file], { targetMonth: MONTH, checkMemory: () => { calls += 1; if (calls >= at) throw pressure; } }),
      (error) => error === pressure,
      `第 ${at} 次检查时内存不足`
    );
  }
});

test('未压缩的工作表：扫描途中任何一次检查内存不足都按原错误中止，不会变成未捕获异常', async (t) => {
  const dir = temporary(t);
  const sheets = ['一', '二'].map((name) => ({ name, rows: [CHANNEL_HEADERS,
    ...Array.from({ length: 1200 }, (_item, index) => channelRow(`${name}-${index}`))] }));
  const book = XLSX.utils.book_new();
  for (const { name, rows } of sheets) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
  const file = path.join(dir, 'stored.xlsx');
  // 不压缩时，读到每一块数据都直接在文件流的回调里检查，抛错最容易漏出去。
  XLSX.writeFile(book, file, { bookSST: true, compression: false });
  const scanned = (checkMemory) => plan.inspectWorkbookImportPlan([file], { checkMemory });
  let checks = 0;
  await scanned(() => { checks += 1; });
  assert.ok(checks > 20, `实际检查 ${checks} 次`);
  let fromStream = 0;
  for (let at = 1; at <= checks; at += 1) {
    const pressure = Object.assign(new Error('系统可用内存已降至安全余量以下'), { code: 'EXECUTION_SYSTEM_MEMORY_PRESSURE' });
    let calls = 0;
    await assert.rejects(scanned(() => {
      calls += 1;
      if (calls !== at) return;
      if (/ReadStream|Readable|emit/.test(new Error().stack)) fromStream += 1;
      throw pressure;
    }), (error) => error === pressure, `第 ${at} 次检查时内存不足`);
  }
  assert.ok(fromStream > 0, '应当覆盖到在数据流回调里检查的情形');
});

// ---- 性能记录 ----

test('性能记录包含各阶段耗时与数量，不含文件名、工作表名和单元格内容，且不影响预检计划', async (t) => {
  const dir = temporary(t);
  const files = [
    writeBook(dir, '机密客户甲.xlsx', [{ name: '机密工作表', rows: [CHANNEL_HEADERS, channelRow('机密订单'), channelRow('CH-2', { 借贷方向: '' })] }]),
    writeBook(dir, '第二份.xlsx', [{ name: '说明', rows: [['机密说明']] }, { name: '空白', rows: [[]] }])
  ];
  const plain = await plan.inspectWorkbookImportPlan(files, { targetMonth: MONTH });
  const metrics = createImportMetrics();
  const measured = await plan.inspectWorkbookImportPlan(files, { targetMonth: MONTH, metrics });
  assert.deepEqual(comparablePlan(measured), comparablePlan(plain));
  const snapshot = metrics.snapshot();
  assert.deepEqual(Object.keys(snapshot.stageMs).sort(), ['corrections', 'hash', 'open', 'scan']);
  assert.deepEqual([snapshot.files, snapshot.sheets, snapshot.rows], [2, 3, 4]);
  assert.equal(snapshot.sourceBytes, files.reduce((sum, file) => sum + fs.statSync(file).size, 0));
  assert.equal(snapshot.sharedStrings.workbooks, 2);
  assert.ok(snapshot.peakRssBytes > 0 && snapshot.peakIsolateBytes > 0);
  assert.doesNotMatch(JSON.stringify(snapshot), /机密|第二份|说明|CH-2|xlsx/);
});

function runWorker(action, payload, { cancel = false } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.resolve(__dirname, '../../../../src/backend/vcc-financial-op/worker-entry.js'),
      { workerData: { action, payload, dbPath: ':memory:' } });
    const messages = [];
    worker.on('message', (message) => messages.push(message));
    worker.on('error', reject);
    worker.on('exit', () => resolve(messages));
    if (cancel) worker.postMessage({ type: 'cancel' });
  });
}

test('预检 Worker 在成功、失败和取消时都先回传性能记录再给出结果', async (t) => {
  const dir = temporary(t);
  const file = writeBook(dir, 'channel.xlsx', [{ name: '通道', rows: [CHANNEL_HEADERS, channelRow('CH-1')] }]);
  const broken = path.join(dir, 'broken.xlsx');
  fs.writeFileSync(broken, '不是 XLSX');
  for (const [filePath, options, type, completed] of [[file, {}, 'result', true], [broken, {}, 'error', false], [file, { cancel: true }, 'error', false]]) {
    const messages = await runWorker('inspect-plan', { filePaths: [filePath], targetMonth: MONTH }, options);
    const terminal = messages.at(-1);
    assert.equal(terminal.type, type);
    const diagnostics = messages.filter((message) => message.type === 'diagnostic');
    assert.equal(diagnostics.length, 1);
    assert.equal(messages.at(-2), diagnostics[0], '性能记录先于终态回传，主进程收到结果前已写入日志');
    const { diagnostic } = diagnostics[0];
    assert.deepEqual([diagnostic.operation, diagnostic.action, diagnostic.completed], ['vcc-import-performance', 'inspect-plan', completed]);
    if (options.cancel) assert.equal(terminal.error.code, 'vcc-import-cancelled');
  }
  const { result } = (await runWorker('inspect-plan', { filePaths: [file], targetMonth: MONTH })).at(-1);
  const checked = await runWorker('revalidate-plan', { plan: result });
  assert.deepEqual(checked.at(-1), { type: 'result', result: { valid: true } });
  assert.deepEqual([checked.at(-2).diagnostic.action, checked.at(-2).diagnostic.files, Object.keys(checked.at(-2).diagnostic.stageMs)],
    ['revalidate-plan', 1, ['hash']]);
});

// ---- 进度 ----

test('进度写明阶段与第几个文件：扫描与补录检查分开，文件序号从 1 起，重复选择只算一个', async (t) => {
  const dir = temporary(t);
  const first = writeBook(dir, '通道.xlsx', [{ name: '通道', rows: [CHANNEL_HEADERS, ...Array.from({ length: 10001 }, (_item, index) => channelRow(`P-${index}`))] }]);
  const second = writeBook(dir, '充值.xlsx', [{ name: '充值', rows: [RECHARGE_HEADERS, RECHARGE_HEADERS.map(() => '1')] }]);
  const events = [];
  await plan.inspectWorkbookImportPlan([first, second, first], { targetMonth: MONTH, onProgress: (event) => events.push(event) });
  assert.ok(events.every((event) => event.phase === 'preflight' && event.fileCount === 2));
  const steps = events.map((event) => [event.stage, event.fileIndex, event.fileName, event.sheetName || null, event.rows]);
  assert.deepEqual(steps, [
    ['scan', 1, '通道.xlsx', null, 0],
    ['scan', 1, '通道.xlsx', '通道', 0],
    ['scan', 1, '通道.xlsx', '通道', 10000],
    ['scan', 1, '通道.xlsx', '通道', 10002],
    ['corrections', 1, '通道.xlsx', '通道', 10000],
    ['scan', 2, '充值.xlsx', null, 0],
    ['scan', 2, '充值.xlsx', '充值', 0],
    ['scan', 2, '充值.xlsx', '充值', 2]
  ], '行数含表头行，与原来的口径相同');
});
