'use strict';

// v3.2.29 预检按工作表分给几个线程：无论怎么分，导入计划与报出的错误都必须与一个线程逐个检查时相同。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const XLSX = require('xlsx');
const JSZip = require('jszip');
const { CHANNEL_HEADERS, DISPUTE_HEADERS, RECHARGE_HEADERS } = require('../../../../src/backend/vcc-financial-op/definitions');
const plan = require('../../../../src/backend/vcc-financial-op/workbook-import-plan');
const reader = require('../../../../src/backend/vcc-financial-op/workbook-reader');
const { createSheetClaimsBuffer } = require('../../../../src/backend/vcc-financial-op/sheet-claims');
const { startInspectionPool } = require('../../../../src/main-process/vcc-financial-op-import-pool');

const MONTH = '2026-06';
// 16 字节：共享字符串必然写到临时文件；64 MiB：全部留在内存里，由各线程自己载入。
const SPILLED = Object.freeze({ memoryBudgetBytes: 16, directReadCacheBytes: 64 * 1024, lruMaxEntries: 8192 });
const IN_MEMORY = Object.freeze({ ...SPILLED, memoryBudgetBytes: 64 * 1024 * 1024 });

// 预检的临时文件都建在 os.tmpdir() 下：换成本用例自己的目录，结束后必须为空。线程继承创建时的环境变量。
function useOwnTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcc-sheet-threads-'));
  const [files, temp] = ['files', 'temp'].map((name) => path.join(root, name));
  fs.mkdirSync(files);
  fs.mkdirSync(temp);
  const previous = Object.fromEntries(['TMPDIR', 'TEMP', 'TMP'].map((name) => [name, process.env[name]]));
  for (const name of Object.keys(previous)) process.env[name] = temp;
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { files, leftovers: () => fs.readdirSync(temp) };
}

const rowsOf = (headers, count, build) => [headers, ...Array.from({ length: count }, (_item, index) => {
  const values = build(index);
  return headers.map((header) => values[header] ?? '');
})];
const channelRows = (prefix, count) => rowsOf(CHANNEL_HEADERS, count, (index) => ({
  渠道订单号: `${prefix}-${index}`, 账单日期: '2026-06-10', 通道名称: 'XPAY', 借贷方向: 'in', billdate: '2026-06-20',
  结算币种: 'USD', 实际到账金额: String(index), 备注: `备注 ${prefix} ${index % 5}`
}));
// 默认逐行合规、主对账ID 各不相同；change(index) 返回要改写的列。
const disputeRows = (prefix, count, change = () => ({})) => rowsOf(DISPUTE_HEADERS, count, (index) => ({
  主对账ID: `${prefix}-${index}`, 公司主体: 'PPUK', BillDate: '2026-06-12', 结算币种: 'USD', 结算金额: String(index + 1), 实际到账金额: String(index),
  ...change(index)
}));
const rechargeRows = (prefix, count) => rowsOf(RECHARGE_HEADERS, count, (index) => ({ 订单号: `${prefix}-${index}`, BillDate: '2026-06-09', 我方币种: 'USD' }));

// broken 为要截断 XML 的工作表序号。
async function writeBook(dir, name, sheets, broken = []) {
  const book = XLSX.utils.book_new();
  for (const [sheetName, rows] of sheets) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), sheetName);
  const filePath = path.join(dir, name);
  XLSX.writeFile(book, filePath, { bookSST: true });
  if (broken.length > 0) {
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    for (const index of broken) {
      const entry = `xl/worksheets/sheet${index + 1}.xml`;
      const xml = await zip.file(entry).async('string');
      zip.file(entry, xml.slice(0, Math.floor(xml.length * 0.7)));
    }
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
  }
  return filePath;
}

// 计划里的随机 ID 按出现顺序改写；引用关系错位仍会暴露。
function comparable(value) {
  const ids = new Map();
  return JSON.parse(JSON.stringify(value, (key, item) => {
    if (!['planId', 'sourceId', 'physicalFileId'].includes(key) || typeof item !== 'string') return item;
    if (!ids.has(item)) ids.set(item, `id-${ids.size + 1}`);
    return ids.get(item);
  }));
}

async function outcomeOf(work) {
  try {
    return { plan: comparable(await work()) };
  } catch (error) {
    return { error: { message: error.message, code: error.code ?? null, detailLines: error.detailLines ?? null } };
  }
}

const oneThread = (filePaths, readerBudgets) => outcomeOf(() => plan.inspectWorkbookImportPlan(filePaths, { targetMonth: MONTH, readerBudgets }));
const problemsOf = (source) => source.diagnostics.find((item) => item.code === 'vcc-dispute-rows-invalid');

function startPool(filePaths, threads, readerBudgets, { onWorker, ...options } = {}) {
  const actions = [];
  const running = new Set();
  const pool = startInspectionPool({
    filePaths, threads, payload: { sourceStructures: null, readerBudgets }, ...options,
    createWorker(filename, workerOptions) {
      const worker = new Worker(filename, workerOptions);
      actions.push(workerOptions.workerData.action);
      running.add(worker);
      assert.ok(running.size <= threads);
      worker.once('exit', () => running.delete(worker));
      onWorker?.(worker, workerOptions.workerData.action);
      return worker;
    }
  });
  return { pool, actions, running };
}

async function inPool(filePaths, threads, readerBudgets) {
  const { pool, actions, running } = startPool(filePaths, threads, readerBudgets);
  const outcome = await outcomeOf(async () => plan.assembleImportPlan(await pool.promise, { sourceStructures: null, targetMonth: MONTH }));
  await pool.closed;
  assert.equal(running.size, 0);
  return { outcome, actions };
}

test('1 / 2 / 4 个线程得到的计划与逐个检查相同：一个文件多张大表、小文件、空表、说明页；共享字符串落盘与否都一样', async (t) => {
  const { files, leftovers } = useOwnTempRoot(t);
  // 拒付明细的重复与冲突跨文件、跨工作表：先检查完哪张表由线程快慢决定，列出的行与“最早出现在哪里”不能随之改变。
  const paths = [
    await writeBook(files, '小.xlsx', [['充值', rechargeRows('S', 20)], ['先出现', disputeRows('R', 20)]]),
    await writeBook(files, '大.xlsx', [
      // 前 20 行与小文件同键同内容，不算冲突。
      ['拒付一', disputeRows('R', 1500)], ['空表', [[]]],
      // 与前两张表同键：金额不同的是冲突，中间夹着自身不合规的行；总数超过 50 条。
      ['拒付二', disputeRows('R', 1200, (index) => {
        if (index % 13 === 7) return { 结算金额: '坏金额' };
        return index % 9 === 4 ? { 实际到账金额: '-1' } : {};
      })],
      ['说明', [['这不是业务表'], ['说明文字', 12]]], ['充值', rechargeRows('C', 900)],
      // 同一列里月日写法不一致：第 2 行只能读成月/日/年，其余分不清的行也要列出。
      ['拒付三', disputeRows('D', 1000, (index) => ({ BillDate: index === 0 ? '6/13/2026' : index % 300 === 1 ? '6/5/2026' : '2026-06-12' }))],
      ['只有表头', disputeRows('E', 0)], ['通道', channelRows('A', 700)]
    ])
  ];
  let helped = 0;
  for (const budgets of [SPILLED, IN_MEMORY]) {
    const expected = await oneThread(paths, budgets);
    assert.deepEqual(expected.plan.sources.map((source) => [source.sheetName, source.status, source.disputeRowCount ?? null]), [
      ['充值', 'ready', null], ['先出现', 'ready', 20], ['拒付一', 'ready', 1500], ['空表', 'empty', null], ['拒付二', 'invalid', 1200],
      ['说明', 'unrecognized', null], ['充值', 'ready', null], ['拒付三', 'invalid', 1000], ['只有表头', 'invalid', 0], ['通道', 'ready', null]
    ]);
    const [second, third, headerOnly] = ['拒付二', '拒付三', '只有表头'].map((name) => problemsOf(expected.plan.sources.find((source) => source.sheetName === name)));
    assert.equal(second.message, '拒付二：拒付明细有 215 行不合规，请修正后重新选择文件');
    assert.deepEqual([second.detailLines.length, second.detailLines.at(-1)], [51, '另有 165 行未列出']);
    assert.deepEqual(second.detailLines.slice(0, 4).map((line) => line.slice(0, line.indexOf('：'))), ['第 6 行', '第 9 行', '第 15 行', '第 22 行'], '两类问题按行号交错列出');
    assert.equal(second.detailLines[0], '第 6 行：主对账ID“R-4”与 小.xlsx / 先出现 第 6 行 相同，但主体、日期、币种或金额不一致');
    assert.ok(second.detailLines.includes('第 24 行：主对账ID“R-22”与 大.xlsx / 拒付一 第 24 行 相同，但主体、日期、币种或金额不一致'));
    assert.deepEqual(third.detailLines.map((line) => line.slice(0, line.indexOf('分不清'))), [3, 303, 603, 903].map((row) => `第 ${row} 行：BillDate“6/5/2026”`));
    assert.match(headerOnly.detailLines[0], /^第 1 行：表头下没有数据行/);
    assert.ok(expected.plan.sources.every((source) => !Object.hasOwn(source, 'disputeEvidence')), '逐行证据不留在计划里');
    for (const threads of [1, 2, 4]) {
      const { outcome, actions } = await inPool(paths, threads, budgets);
      assert.deepEqual(outcome, expected, `${threads} 个线程`);
      assert.equal(actions.filter((action) => action === 'inspect-file').length, 2);
      if (threads > 1) helped += actions.filter((action) => action === 'inspect-sheets').length;
      else assert.equal(actions.length, 2, '只有一个线程时没有协助线程');
    }
  }
  assert.ok(helped > 0, '应当有线程参与协助，否则本用例没有覆盖到分工作表检查');
  assert.deepEqual(leftovers(), []);
});

test('多处同时出错时，报的仍是逐个检查会先遇到的那一个；临时文件清理干净', async (t) => {
  const { files, leftovers } = useOwnTempRoot(t);
  const good = await writeBook(files, '好.xlsx', [['通道', channelRows('G', 300)]]);
  const sheets = [['拒付一', disputeRows('A', 800)], ['通道二', channelRows('B', 600)], ['充值', rechargeRows('C', 500)], ['拒付三', disputeRows('D', 50)]];
  const lateErrors = await writeBook(files, '坏一.xlsx', sheets, [1, 3]);
  const firstError = await writeBook(files, '坏二.xlsx', sheets, [0]);
  for (const paths of [[good, lateErrors], [lateErrors, firstError], [firstError, lateErrors], [good, firstError, lateErrors]]) {
    const expected = await oneThread(paths, SPILLED);
    assert.ok(expected.error);
    for (const threads of [1, 2, 4]) assert.deepEqual((await inPool(paths, threads, SPILLED)).outcome, expected, `${threads} 个线程`);
  }
  assert.deepEqual(leftovers(), []);
});

test('协助线程正在检查时取消：全部线程退出，临时文件清理干净', async (t) => {
  const { files, leftovers } = useOwnTempRoot(t);
  const file = await writeBook(files, '大.xlsx', [['通道一', channelRows('A', 3000)], ['通道二', channelRows('B', 3000)], ['通道三', channelRows('C', 3000)]]);
  let helperStarted = false;
  const { pool, running } = startPool([file], 3, SPILLED, {
    onWorker(worker, action) {
      if (action !== 'inspect-sheets') return;
      worker.on('message', (message) => {
        if (message.type !== 'progress' || helperStarted) return;
        helperStarted = true;
        pool.cancel();
      });
    }
  });
  await assert.rejects(pool.promise, { code: 'vcc-import-cancelled' });
  await pool.closed;
  assert.equal(helperStarted, true);
  assert.equal(running.size, 0);
  assert.deepEqual(leftovers(), []);
});

test('读取途中强制结束全部线程：共享字符串的临时文件由主进程清掉', async (t) => {
  const { files, leftovers } = useOwnTempRoot(t);
  const file = await writeBook(files, '大.xlsx', [['通道一', channelRows('A', 3000)], ['通道二', channelRows('B', 3000)]]);
  let spilled = [];
  const { pool } = startPool([file], 1, SPILLED, {
    onWorker(worker) {
      worker.on('message', (message) => {
        if (message.type !== 'progress' || spilled.length) return;
        spilled = leftovers().flatMap((name) => fs.readdirSync(path.join(files, '..', 'temp', name)));
        pool.terminate();
      });
    }
  });
  await assert.rejects(pool.promise, /预检线程退出但未返回结果/);
  await pool.closed;
  assert.equal(spilled.length, 1, '结束时共享字符串已写到临时文件');
  assert.deepEqual(leftovers(), []);
});

// 在同一个线程里模拟几个线程：便于让指定工作表的拒付核对出错，并打乱谁领到哪张表。
async function inTeam(filePath, helpers, options) {
  const claimsBuffer = createSheetClaimsBuffer();
  const assisting = [];
  return outcomeOf(async () => plan.assembleImportPlan([await plan.inspectWorkbook(filePath, { ...options, team: {
    claimsBuffer,
    publish(task) {
      for (let index = 0; index < helpers; index += 1) assisting.push(plan.inspectWorkbookSheets(structuredClone(task), { ...options, claimsBuffer }));
    },
    waitForHelpers: () => Promise.all(assisting)
  } })], { targetMonth: MONTH }));
}

test('核对拒付明细出错与扫描出错同时存在时，按“扫描在前、核对在后，再按工作表次序”报错', async (t) => {
  const { files, leftovers } = useOwnTempRoot(t);
  const sheets = Array.from({ length: 5 }, (_item, index) => [`拒付${index}`, disputeRows(`S${index}`, 40 + index * 30)]);
  const whole = await writeBook(files, '完整.xlsx', sheets);
  const broken = await writeBook(files, '损坏.xlsx', sheets, [4]);
  const stream = reader.streamDetailRows;
  let failing = [];
  t.mock.method(reader, 'streamDetailRows', function (...args) {
    const { sheetName } = args[2];
    if (failing.includes(sheetName)) throw Object.assign(new Error(`${sheetName} 核对出错`), { code: 'test-dispute', detailLines: [] });
    return stream.apply(this, args);
  });
  const options = { readerBudgets: SPILLED };
  for (const names of [[], ['拒付3'], ['拒付3', '拒付1'], ['拒付0', '拒付4'], ['拒付2', '拒付3', '拒付4']]) {
    failing = names;
    for (const file of [whole, broken]) {
      const expected = await oneThread([file], SPILLED);
      if (file === whole && names.length) assert.equal(expected.error.message, `${[...names].sort()[0]} 核对出错`);
      for (const helpers of [0, 1, 3, 7]) assert.deepEqual(await inTeam(file, helpers, options), expected, `${names} ${path.basename(file)} ${helpers}`);
    }
  }
  assert.deepEqual(leftovers(), []);
});

test('协助线程打开的必须是同一个文件：文件已被替换时报“预检期间文件发生变化”', async (t) => {
  const { files } = useOwnTempRoot(t);
  const file = await writeBook(files, '甲.xlsx', [['通道一', channelRows('A', 10)], ['通道二', channelRows('B', 10)]]);
  let task = null;
  const claimsBuffer = createSheetClaimsBuffer();
  await plan.inspectWorkbook(file, { team: { claimsBuffer, publish: (value) => { task = value; }, waitForHelpers: async () => [] } });
  assert.deepEqual(task.sheetBytes.length, 2);
  // 全部工作表都已领完时不再打开文件。
  assert.deepEqual(await plan.inspectWorkbookSheets(task, { claimsBuffer }), { sources: [], failures: [] });
  fs.appendFileSync(file, 'x');
  await assert.rejects(plan.inspectWorkbookSheets(task, { claimsBuffer: createSheetClaimsBuffer() }), { code: 'vcc-import-plan-stale' });
});

test('线程少交回一张工作表时必须报错，不得生成缺表的计划', async (t) => {
  const { files } = useOwnTempRoot(t);
  const file = await writeBook(files, '甲.xlsx', [['通道一', channelRows('A', 10)], ['通道二', channelRows('B', 10)]]);
  const claimsBuffer = createSheetClaimsBuffer();
  await assert.rejects(plan.inspectWorkbook(file, { team: {
    claimsBuffer, publish: () => Atomics.add(new Int32Array(claimsBuffer), 2, 1), waitForHelpers: async () => []
  } }), /返回的工作表不完整/);
});
