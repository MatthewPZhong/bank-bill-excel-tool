'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const yauzl = require('yauzl');
const { INSPECT_WORKER_PATH, inspectionThreadLimit, startInspectionPool } = require('../../../src/main-process/vcc-financial-op-import-pool');
const { openSheetClaims } = require('../../../src/backend/vcc-financial-op/sheet-claims');
const { serializeError } = require('../../../src/main-process/serialize-error');
const { writeFixture } = require('../../helpers/shared-xlsx-fixture');

class FakeWorker extends EventEmitter {
  constructor(filename, options) {
    super();
    this.filename = filename;
    this.options = options;
    this.file = path.basename(options.workerData.payload.filePath);
    this.sent = [];
    this.terminateCount = 0;
  }

  postMessage(message) { this.sent.push(message); }

  async terminate() {
    this.terminateCount += 1;
    this.emit('exit', 1);
    return 1;
  }

  progress(event) { this.emit('message', { type: 'progress', progress: event }); }

  succeed() {
    this.emit('message', { type: 'result', result: { fileName: this.file } });
    this.emit('exit', 0);
  }

  fail(message, code = 'vcc-import-plan-invalid') {
    this.emit('message', { type: 'error', error: serializeError(Object.assign(new Error(message), { code })) });
    this.emit('exit', 0);
  }

  // 主线程打开文件后公布工作表；sheetBytes 为各表解压后的字节数。
  open(sheetBytes) {
    this.sheets = sheetBytes.length;
    this.emit('message', { type: 'opened', task: { fileName: this.file, sheetBytes } });
  }

  // 领取一张工作表并报出第一条进度。
  claim() {
    const payload = this.options.workerData.payload;
    const claims = openSheetClaims(payload.claimsBuffer, (payload.task || { sheetBytes: { length: this.sheets } }).sheetBytes.length);
    const index = claims.next();
    if (index >= 0) this.progress({ stage: 'scan', sheetName: `S${index}`, rows: 0 });
    return index;
  }

  finish(result) {
    this.emit('message', { type: 'result', result });
    this.emit('exit', 0);
  }

  get action() { return this.options.workerData.action; }

  get helpersDone() { return this.sent.filter((message) => message.type === 'helpers-done'); }

  get cancelled() { return this.sent.some((message) => message.type === 'cancel'); }
}

function fixture(names, threads, options = {}) {
  const workers = [];
  const progress = [];
  const diagnostics = [];
  const pool = startInspectionPool({
    filePaths: names.map((name) => `/数据/${name}`),
    threads,
    createWorker: (filename, workerOptions) => {
      const worker = new FakeWorker(filename, workerOptions);
      workers.push(worker);
      return worker;
    },
    onProgress: (event) => progress.push(event),
    onDiagnostic: (event) => diagnostics.push(event),
    ...options
  });
  const outcome = { state: 'running' };
  const settled = pool.promise.then(
    (value) => { Object.assign(outcome, { state: 'completed', value }); },
    (error) => { Object.assign(outcome, { state: 'failed', error }); }
  );
  return { pool, workers, progress, diagnostics, outcome, settled,
    names: () => workers.map((worker) => worker.file) };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('同时运行的线程不超过上限，按选择顺序派发，结果也按选择顺序返回', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx', '丙.xlsx'], 2, {
    resourceLimits: { maxOldGenerationSizeMb: 384 },
    payload: { targetMonth: '2026-11', sourceStructures: null }
  });
  assert.deepEqual(f.names(), ['甲.xlsx', '乙.xlsx']);
  f.workers[1].succeed();
  assert.deepEqual(f.names(), ['甲.xlsx', '乙.xlsx', '丙.xlsx'], '有线程退出后才派发下一个');
  f.workers[2].succeed();
  f.workers[0].succeed();
  await f.settled;
  assert.deepEqual(f.outcome.value.map((item) => item.fileName), ['甲.xlsx', '乙.xlsx', '丙.xlsx']);
  for (const worker of f.workers) {
    assert.equal(worker.filename, INSPECT_WORKER_PATH);
    assert.equal(worker.options.workerData.action, 'inspect-file');
    assert.equal(worker.options.workerData.payload.targetMonth, '2026-11');
    assert.deepEqual(worker.options.resourceLimits, { maxOldGenerationSizeMb: 384 });
  }
});

test('线程返回结果但还没退出时，不派发下一个，也不算结束', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx'], 1);
  f.workers[0].emit('message', { type: 'result', result: { fileName: '甲.xlsx' } });
  await tick();
  assert.deepEqual(f.names(), ['甲.xlsx']);
  f.workers[0].emit('exit', 0);
  assert.deepEqual(f.names(), ['甲.xlsx', '乙.xlsx']);
  f.workers[1].emit('message', { type: 'result', result: { fileName: '乙.xlsx' } });
  let closed = false;
  f.pool.closed.then(() => { closed = true; });
  await tick();
  assert.equal(f.outcome.state, 'running');
  assert.equal(closed, false);
  f.workers[1].emit('exit', 0);
  await f.settled;
  await f.pool.closed;
  assert.equal(f.outcome.state, 'completed');
});

test('报错与逐个处理一致：报序号最小的文件；后面的取消，前面的等它结束', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx', '丙.xlsx', '丁.xlsx'], 3);
  f.workers[1].fail('乙的表头重复');
  assert.equal(f.workers[2].cancelled, true, '后面的文件已经没有意义');
  assert.equal(f.workers[0].cancelled, false, '前面的文件仍可能出错');
  assert.deepEqual(f.names(), ['甲.xlsx', '乙.xlsx', '丙.xlsx'], '不再派发新文件');
  f.workers[2].fail('已取消预检', 'vcc-import-cancelled');
  await tick();
  assert.equal(f.outcome.state, 'running');
  f.workers[0].fail('甲读不出来');
  await f.settled;
  assert.equal(f.outcome.error.message, '甲读不出来');
});

test('前面的文件正常结束时，报后面那个文件的错误', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx'], 2);
  f.workers[1].fail('乙的表头重复');
  f.workers[0].succeed();
  await f.settled;
  assert.equal(f.outcome.error.message, '乙的表头重复');
  assert.equal(f.outcome.error.code, 'vcc-import-plan-invalid');
});

test('用户取消时全部通知，等线程退出后报“已取消”，不受先前错误影响', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx', '丙.xlsx'], 2);
  f.workers[1].fail('乙的表头重复');
  f.pool.cancel();
  f.pool.cancel();
  assert.deepEqual(f.workers.map((worker) => worker.sent.length), [1, 0], '已经退出的不再通知，重复取消只通知一次');
  await tick();
  assert.equal(f.outcome.state, 'running');
  f.workers[0].fail('已取消预检', 'vcc-import-cancelled');
  await f.settled;
  assert.equal(f.outcome.error.code, 'vcc-import-cancelled');
  assert.equal(f.outcome.error.message, '已取消预检');
  assert.deepEqual(f.names(), ['甲.xlsx', '乙.xlsx']);
});

test('取消后迟迟不退出的线程到时直接结束', async () => {
  const f = fixture(['甲.xlsx'], 1, { cancelGraceMs: 10 });
  // 宽限计时器不占事件循环，真实线程退出前会一直占着。假线程不占，这里自己占住：
  //   否则 Node 22 的测试运行器等不到计时器到期，就按事件循环已空结束整个文件。
  const keepAlive = setTimeout(() => {}, 10_000);
  try {
    f.pool.cancel();
    await f.settled;
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(f.workers[0].terminateCount, 1);
  assert.equal(f.outcome.error.code, 'vcc-import-cancelled');
});

test('全部完成之后再取消，不改变结果', async () => {
  const f = fixture(['甲.xlsx'], 1);
  f.workers[0].succeed();
  f.pool.cancel();
  await f.settled;
  assert.equal(f.outcome.state, 'completed');
});

test('线程异常退出、内存超限或无法创建时都会报错并结束', async () => {
  const exited = fixture(['甲.xlsx'], 1);
  exited.workers[0].emit('exit', 7);
  await exited.settled;
  assert.match(exited.outcome.error.message, /code 7/);

  const memory = fixture(['甲.xlsx', '乙.xlsx'], 2);
  memory.workers[0].emit('error', Object.assign(new Error('heap'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
  memory.workers[0].emit('exit', 1);
  assert.equal(memory.workers[1].cancelled, true);
  memory.workers[1].emit('exit', 1);
  await memory.settled;
  assert.equal(memory.outcome.error.code, 'ERR_WORKER_OUT_OF_MEMORY');

  const refused = fixture(['甲.xlsx', '乙.xlsx'], 2, { createWorker: () => { throw new Error('无法创建线程'); } });
  await refused.settled;
  assert.equal(refused.outcome.error.message, '无法创建线程');
});

test('进度只报合计：换工作表累加，核对拒付明细单独计数，完成数在线程返回结果时增加', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx'], 2);
  assert.deepEqual(f.progress.at(-1), { phase: 'preflight', fileCount: 2, completedFiles: 0, rows: 0, disputeRows: 0 });
  f.workers[0].progress({ stage: 'scan', sheetName: 'S1', rows: 0 });
  f.workers[0].progress({ stage: 'scan', sheetName: 'S1', rows: 10000 });
  f.workers[1].progress({ stage: 'scan', sheetName: 'S1', rows: 20000 });
  assert.equal(f.progress.at(-1).rows, 30000);
  f.workers[0].progress({ stage: 'scan', sheetName: 'S2', rows: 0 });
  f.workers[0].progress({ stage: 'scan', sheetName: 'S2', rows: 500 });
  assert.equal(f.progress.at(-1).rows, 30500);
  f.workers[0].progress({ stage: 'disputes', sheetName: 'S1', rows: 7000 });
  assert.deepEqual([f.progress.at(-1).rows, f.progress.at(-1).disputeRows], [30500, 7000]);
  f.workers[0].progress(null);
  f.workers[0].succeed();
  assert.equal(f.progress.at(-1).completedFiles, 1);
  assert.equal(f.progress.at(-1).rows, 30500, '完成的文件仍计入合计');
  f.workers[1].succeed();
  await f.settled;
  assert.ok(f.progress.every((event, index) => index === 0 || event.rows >= f.progress[index - 1].rows), '合计不会倒退');
});

test('每个线程的诊断原样转发，结束后另报一条整批合计；诊断出错不影响预检', async () => {
  let clock = 0;
  const f = fixture(['甲.xlsx', '乙.xlsx'], 2, { now: () => clock });
  const diagnostic = (rows, peak) => ({ operation: 'vcc-import-performance', action: 'inspect-file', completed: true, files: 1, rows, peakIsolateBytes: peak, sharedStrings: { diskReads: 3 } });
  f.workers[0].emit('message', { type: 'diagnostic', diagnostic: diagnostic(100, 5) });
  f.workers[1].emit('message', { type: 'diagnostic', diagnostic: diagnostic(50, 9) });
  f.workers[0].succeed();
  clock = 1500;
  f.workers[1].succeed();
  await f.settled;
  assert.equal(f.diagnostics.length, 3);
  const total = f.diagnostics.at(-1);
  assert.equal(total.action, 'inspect-plan');
  assert.equal(total.completed, true);
  assert.deepEqual([total.files, total.rows, total.totalMs, total.threads, total.peakIsolateBytes, total.sharedStrings.diskReads],
    [2, 150, 1500, 2, 9, 6]);

  const broken = fixture(['甲.xlsx'], 1, { onDiagnostic: () => { throw new Error('日志写不进去'); } });
  broken.workers[0].succeed();
  await broken.settled;
  assert.equal(broken.outcome.state, 'completed');
});

test('terminate 结束全部仍在运行的线程', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx', '丙.xlsx'], 2);
  f.pool.cancel();
  await f.pool.terminate();
  await f.settled;
  assert.deepEqual(f.workers.map((worker) => worker.terminateCount), [1, 1]);
  assert.deepEqual(f.names(), ['甲.xlsx', '乙.xlsx']);
});

test('文件派完后，空闲线程去帮剩余工作表最多的文件；每张没领取的表最多派一个线程', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx'], 4, { payload: { targetMonth: '2026-11' } });
  const [first, second] = f.workers;
  first.open([10, 10]);
  assert.deepEqual(f.workers.slice(2).map((worker) => [worker.action, worker.file]), [['inspect-sheets', '甲.xlsx'], ['inspect-sheets', '甲.xlsx']]);
  const [, , helperA, helperB] = f.workers;
  assert.deepEqual([helperA.options.workerData.payload.targetMonth, helperA.options.workerData.payload.task.sheetBytes], ['2026-11', [10, 10]]);
  // 两张表都被领走，后到的线程无事可做，退出后改帮另一个文件。
  assert.deepEqual([first.claim(), helperA.claim(), helperB.claim()], [0, 1, -1]);
  helperB.finish({ sources: [], failures: [] });
  assert.equal(f.workers.length, 4, '乙还没打开，没有可帮的');
  second.open([5, 5, 5]);
  second.claim();
  assert.equal(f.workers.length, 5);
  assert.deepEqual([f.workers[4].action, f.workers[4].file], ['inspect-sheets', '乙.xlsx']);
  f.workers[4].claim();
  assert.equal(f.workers.length, 5, '线程已用满');
  helperA.finish({ sources: ['甲-1'], failures: [] });
  assert.equal(f.workers.length, 6, '空出的线程继续帮乙领最后一张');
  f.workers[5].claim();

  // 主线程先做完：等帮忙的线程都退出，才收到它们的结果。
  first.emit('message', { type: 'waiting' });
  assert.deepEqual(first.helpersDone, [{ type: 'helpers-done', parts: [{ sources: [], failures: [] }, { sources: ['甲-1'], failures: [] }] }]);
  first.succeed();
  second.emit('message', { type: 'waiting' });
  f.workers[4].finish({ sources: ['乙-1'], failures: [] });
  f.workers[5].emit('message', { type: 'result', result: { sources: ['乙-2'], failures: [] } });
  assert.equal(second.helpersDone.length, 0, '有结果但还没退出，仍算在用');
  f.workers[5].emit('exit', 0);
  assert.deepEqual(second.helpersDone[0].parts.map((part) => part.sources), [['乙-1'], ['乙-2']]);
  assert.equal(f.outcome.state, 'running');
  second.succeed();
  await f.settled;
  assert.deepEqual(f.outcome.value.map((item) => item.fileName), ['甲.xlsx', '乙.xlsx']);
  assert.equal(f.progress.at(-1).completedFiles, 2, '帮忙的线程不计入已完成的文件');
});

test('还有没派出的文件时，空闲线程先打开新文件', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx', '丙.xlsx'], 2);
  f.workers[0].open([9, 9, 9]);
  assert.deepEqual(f.workers.map((worker) => worker.action), ['inspect-file', 'inspect-file']);
  f.workers[1].succeed();
  assert.deepEqual([f.workers[2].action, f.workers[2].file], ['inspect-file', '丙.xlsx']);
  f.workers[2].succeed();
  assert.deepEqual([f.workers[3].action, f.workers[3].file], ['inspect-sheets', '甲.xlsx']);
  await f.pool.terminate();
  await f.settled;
});

test('帮忙的线程异常退出时，按它所帮的文件报错，同一文件的其他线程一并取消', async () => {
  const f = fixture(['甲.xlsx', '乙.xlsx'], 4);
  f.workers[1].open([9, 9, 9]);
  const [first, second, helperA, helperB] = f.workers;
  helperA.emit('error', Object.assign(new Error('heap'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
  helperA.emit('exit', 1);
  assert.deepEqual([first.cancelled, second.cancelled, helperB.cancelled], [false, true, true]);
  assert.equal(f.workers.length, 4, '出错后不再派发');
  second.emit('message', { type: 'waiting' });
  assert.equal(second.helpersDone.length, 0);
  helperB.fail('已取消预检', 'vcc-import-cancelled');
  assert.equal(second.helpersDone.length, 1, '主线程不会一直等下去');
  second.fail('已取消预检', 'vcc-import-cancelled');
  first.succeed();
  await f.settled;
  assert.equal(f.outcome.error.code, 'ERR_WORKER_OUT_OF_MEMORY');
});

test('用户取消时帮忙的线程也收到通知，全部退出后才结束', async () => {
  const f = fixture(['甲.xlsx'], 3);
  f.workers[0].open([9, 9, 9]);
  f.pool.cancel();
  assert.deepEqual(f.workers.map((worker) => worker.cancelled), [true, true, true]);
  f.workers[0].emit('message', { type: 'waiting' });
  f.workers[1].fail('已取消预检', 'vcc-import-cancelled');
  f.workers[2].fail('已取消预检', 'vcc-import-cancelled');
  assert.equal(f.workers[0].helpersDone.length, 1);
  await tick();
  assert.equal(f.outcome.state, 'running');
  f.workers[0].fail('已取消预检', 'vcc-import-cancelled');
  await f.settled;
  assert.equal(f.outcome.error.code, 'vcc-import-cancelled');
});

test('线程数按工作表总数与 CPU 核数计算；读不出来的文件按 1 张算', async (t) => {
  const { file } = await writeFixture(t, { sheets: [{ name: '一' }, { name: '二' }, { name: '三' }] });
  const broken = path.join(path.dirname(file), '坏文件.xlsx');
  fs.writeFileSync(broken, '不是 ZIP');
  const missing = path.join(path.dirname(file), '不存在.xlsx');
  for (const [files, parallelism, expected] of [
    [[file], 16, 3], [[file, broken], 16, 4], [[broken, missing], 16, 2], [[file, file], 16, 4],
    [[file, file], 5, 3], [[file], 4, 2], [[file, file], 2, 1], [[missing], 16, 1]
  ]) assert.equal(await inspectionThreadLimit(files, parallelism), expected, JSON.stringify([files.map((item) => path.basename(item)), parallelism]));
});

test('数工作表时文件一直读不动：取消后立即返回，超时后按已经数到的张数继续', async (t) => {
  const { file } = await writeFixture(t, { sheets: [{ name: '一' }, { name: '二' }] });
  const open = yauzl.open;
  t.mock.method(yauzl, 'open', (filePath, ...rest) => { if (filePath === file) open(filePath, ...rest); });
  const stuck = '/网络盘/读不动.xlsx';
  const controller = new AbortController();
  const counting = inspectionThreadLimit([file, stuck], 16, { signal: controller.signal, timeoutMs: 60000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  assert.equal(await counting, 3);
  assert.equal(await inspectionThreadLimit([file, stuck, file], 16, { timeoutMs: 30 }), 4, '超时前只数到第一个文件的 2 张，其余按 1 张算');
  assert.equal(await inspectionThreadLimit([file, stuck], 16, { signal: AbortSignal.abort() }), 2);
});
