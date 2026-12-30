'use strict';

// 表格文件数据处理经服务入口运行：按可用内存选线程数，不适合或做不了时改用一个线程，等待与取消。
//   资源管理器、档位、活动登记与线程都是真的；只控制可用内存、其他活动、核心数和等待时间。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const JSZip = require('jszip');
const XLSX = require('xlsx');
const { ensureTableFileProcessingSupport } = require('../../../src/backend/database/migrations');
const { createTableFileProcessingRepository } = require('../../../src/backend/database/table-file-processing-repository');
const { createResourceGovernor } = require('../../../src/main-process/background-execution/resource-governor');
const { createExperimentalMemoryPolicy } = require('../../../src/main-process/execution-descriptors/memory-profiles');
const { inventoryForGovernor, memoryActivitySnapshot, observeMemoryCarrier, registerMemoryGovernor, runMemoryActivity,
  sealMemoryActivityInventory } = require('../../../src/main-process/memory-activity');
const { createWorkerTempDirectory } = require('../../../src/main-process/vcc-financial-op-worker-temp');
const { inputVersion, isSameVersion } = require('../../../src/main-process/table-file-processing/input-version');
const { startParallelRun } = require('../../../src/main-process/table-file-processing/parallel-run');
const { createTableFileRunAdmission } = require('../../../src/main-process/table-file-processing/run-admission');
const { createTableFileProcessingService } = require('../../../src/main-process/table-file-processing/service');
const { PARALLEL_FALLBACK } = require('../../../src/main-process/table-file-processing/thread-pool');
const { HEADERS, assertSameOutputs, createRandom, parityFlow, writeRandomCsv, writeRandomWorkbook } = require('../../helpers/table-file-parity');

const MIB = 1024 ** 2;

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-file-processing-threads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(condition) {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail('等待的情形没有出现');
}

// 占住一个“增长未知”的后台任务，返回结束它的函数。
function occupy() {
  let end;
  const work = runMemoryActivity(() => new Promise((resolve) => { end = resolve; }));
  return async () => { end(); await work; };
}

/**
 * createWorker(文件, 选项)：可以换掉某个线程；onLog(日志)：写活动日志时调用。返回的 run(文件清单, 选项) 导入并运行一次，给出结果、执行记录与启动过的线程。
 */
function setup(t, {
  availableBytes = 8 * 1024 * MIB, timing = {}, createWorker = (filename, options) => new Worker(filename, options), onLog = () => {}, flow = parityFlow(), ...options
} = {}) {
  sealMemoryActivityInventory();
  const dir = temporary(t);
  const db = new DatabaseSync(':memory:');
  ensureTableFileProcessingSupport(db);
  const governor = createResourceGovernor({
    budgets: { cpuSlots: 4, workerThreadSlots: 5, utilityProcessSlots: 1, ioHeavySlots: 2, memoryBytes: 4 * 1024 * MIB },
    memoryAdmission: createExperimentalMemoryPolicy({
      sampleMemory: () => ({ availableBytes, sampledAt: Date.now() }), inventory: () => inventoryForGovernor(() => governor)
    })
  });
  const unregister = registerMemoryGovernor(governor);
  const admission = createTableFileRunAdmission({ governor, isActionQualified: () => true, retryIntervalMs: 5, maxWaitMs: 60000, ...timing });
  const logs = [];
  const launched = [];
  const service = createTableFileProcessingService({
    catalog: createTableFileProcessingRepository(db),
    log: (entry) => { logs.push(entry); onLog(entry); },
    freeBytes: async () => Number.MAX_SAFE_INTEGER,
    // 与正式运行一致：线程登记为“增长未知”的载体，直到真正退出。
    workerFactory: (filename, workerOptions) => observeMemoryCarrier(() => {
      const worker = createWorker(filename, workerOptions);
      const { task } = workerOptions.workerData;
      const entry = { task, tempDirectory: workerOptions.env && workerOptions.env.TMPDIR, resourceLimits: workerOptions.resourceLimits, exited: false };
      launched.push(entry);
      worker.on('exit', () => { entry.exited = true; });
      return worker;
    }),
    admissionProvider: () => admission,
    availableParallelism: () => 8,
    minParallelBytes: 1,
    ...options
  });
  const flowId = service.saveFlow(flow).id;
  t.after(async () => {
    await admission.close();
    assert.equal(unregister(), true, '内存额度必须全部归还');
    db.close();
  });

  const lastRecord = () => service.getRun(service.listRecords({ section: 'runs' }).rows[0].id).run;
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  // beforeRun：导入之后、运行之前要做的事。
  async function start(filePaths, beforeRun = async () => {}) {
    assert.equal((await service.importFiles(filePaths, { flowId })).status, 'success');
    launched.length = 0;
    await beforeRun();
    return service.run({ flowId, outputDir: out });
  }
  async function run(filePaths) {
    const result = await start(filePaths);
    assert.ok(launched.every((entry) => entry.exited), '返回结果时线程已经全部退出');
    assert.equal(governor.snapshot().activeLeaseCount, 0, '内存额度已归还');
    for (const { tempDirectory } of launched) if (tempDirectory) assert.equal(fs.existsSync(tempDirectory), false, '临时文件夹已删除');
    const record = lastRecord();
    return { result, record, performance: record.detail.performance, tasks: launched.map((entry) => entry.task) };
  }
  const active = () => service.state({ flowId }).active;
  const progress = () => { const running = active(); return running && running.progress; };
  const messages = (pattern) => logs.filter((entry) => pattern.test(entry.message)).flatMap((entry) => entry.details);
  return { out, governor, admission, service, launched, start, run, lastRecord, active, progress, messages };
}

// 一份 xlsx、一份 csv。
async function writeInputs(dir, rows = 300) {
  const random = createRandom(97);
  return [
    await writeRandomWorkbook(path.join(dir, '1.xlsx'), random, [{ name: 'S1', rows }, { name: 'S2', rows: 40 }]),
    writeRandomCsv(path.join(dir, '2.csv'), random, rows)
  ];
}

// 执行记录里与用几个线程、什么时候运行无关的部分。
function comparableRecord({ message, inputs, outputs, detail: { performance: _performance, ...detail }, inputRowCount, outputRowCount, unmatchedRowCount }) {
  return { message: message.replace(/耗时.*$/s, ''), inputs, outputs: outputs.map(({ byteSize: _size, byteSizeText: _text, ...output }) => output), detail, inputRowCount, outputRowCount, unmatchedRowCount };
}

// 共用的输入（只读），以及用一个线程处理它们的结果。
const shared = { inputs: null, single: null };
test.before(async (t) => {
  shared.inputs = await writeInputs(temporary(t));
  shared.single = await runOnOneThread(t, shared.inputs);
});
async function runOnOneThread(t, filePaths) {
  const outcome = await setup(t, { admissionProvider: null }).run(filePaths);
  assert.equal(outcome.result.status, 'success', outcome.result.message);
  assert.deepEqual(outcome.tasks, ['run']);
  return outcome;
}
async function assertSameOutcome(outcome, single = shared.single) {
  assert.equal(outcome.result.status, 'success', outcome.result.message);
  await assertSameOutputs(outcome.result.outputDir, single.result.outputDir);
  assert.deepEqual(comparableRecord(outcome.record), comparableRecord(single.record));
}

test('可用内存刚好够几个线程就用几个', async (t) => {
  for (const [availableMib, threads] of [[8 * 1024, 6], [1472 + 192, 6], [1472 + 191, 4], [1088 + 192, 4], [1088 + 191, 2], [704 + 192, 2]]) {
    const { admission } = setup(t, { availableBytes: availableMib * MIB });
    const outcome = await admission.run({ actionKey: 'table-file:run:x6', signal: new AbortController().signal,
      start: ({ budget }) => ({ promise: Promise.resolve(budget.threads), closed: Promise.resolve(), cancel() {} }) });
    assert.deepEqual(outcome, { status: 'completed', value: threads }, `${availableMib} MiB`);
  }
});

test('用 6、4、2 个线程时，输出、执行记录与一个线程时相同，另注明线程数与速度', async (t) => {
  for (const [availableMib, threads] of [[8 * 1024, 6], [1088 + 192, 4], [704 + 192, 2]]) {
    const f = setup(t, { availableBytes: availableMib * MIB });
    const outcome = await f.run(shared.inputs);
    assert.deepEqual(outcome.tasks, [...Array(threads).fill('chunks'), 'run-parallel']);
    assert.deepEqual([outcome.performance.threads, outcome.performance.reason], [threads, '']);
    assert.ok(outcome.performance.rowsPerSecond > 0);
    assert.ok(f.messages(/运行完成/).includes(`线程数：${threads}`));
    assert.deepEqual([f.launched[0], f.launched.at(-1)].map((entry) => entry.resourceLimits.maxOldGenerationSizeMb), [128, 224]);
    await assertSameOutcome(outcome);
  }
});

test('本次 IPC 自己的活动登记不会挡住自己的申请；运行中能看到用了几个线程', async (t) => {
  const f = setup(t);
  const inputs = await writeInputs(temporary(t), 3000);
  const running = runMemoryActivity(() => f.start(inputs));
  await until(() => f.progress() && f.progress().phase === 'reading');
  assert.deepEqual([f.active().threads, f.active().threadReason], [6, '']);
  assert.ok(memoryActivitySnapshot().blockers.every((item) => item.kind === 'carrier'), '只剩自己的线程');
  assert.equal((await running).status, 'success');
  assert.equal(f.lastRecord().detail.performance.threads, 6);
  assert.deepEqual(memoryActivitySnapshot().blockers, []);
});

test('不适合用多个线程的，照原来的方式运行并注明原因，不去申请内存', async (t) => {
  const random = createRandom(101);
  const xls = path.join(temporary(t), '1.xls');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([HEADERS, ['USD', 'HK', 'A1', 1, '2026-01-05', '', '', '', 'OK', 2, 3, '']]), 'S1');
  XLSX.writeFile(book, xls, { bookType: 'biff8' });
  const csv = writeRandomCsv(path.join(temporary(t), '1.csv'), random, 300);
  const rows = parityFlow({ chain: 'split' }, { split: { mode: 'rows', rowsPerFile: 100 }, alsoOutputMerged: false });
  const cases = {
    核心不够: [{ availableParallelism: () => 3 }, csv, '处理器核心不够'],
    'xls 输入': [{}, xls, '输入里有 .xls 文件'],
    按行数拆分: [{ flow: rows }, csv, '按行数拆分'],
    输入太小: [{ minParallelBytes: 20 * MIB }, csv, '输入合计不到 20 MB'],
    没有合格的档位: [{ timing: { isActionQualified: () => false } }, csv, '这台电脑上没有启用多线程'],
    没有接上准入: [{ admissionProvider: null }, csv, '这台电脑上没有启用多线程'],
    后台正在关闭: [{ admissionProvider: () => { throw new Error('正在关闭'); } }, csv, '申请内存时出错']
  };
  for (const [name, [options, filePath, reason]] of Object.entries(cases)) {
    const f = setup(t, options);
    const { result, performance, tasks } = await f.run([filePath]);
    assert.equal(result.status, 'success', `${name}：${result.message}`);
    assert.deepEqual([tasks, performance.threads, performance.reason], [['run'], 1, reason], name);
    assert.ok(f.messages(/运行完成/).includes(`只用一个线程的原因：${reason}`), name);
  }
});

test('内存不够时先等，状态里能看到；一直等不到就用一个线程做完', async (t) => {
  const f = setup(t, { availableBytes: 700 * MIB, timing: { maxWaitMs: 80 } });
  const running = f.run(shared.inputs);
  await until(() => f.progress() && f.progress().phase === 'waiting');
  assert.equal(f.progress().maxWaitMs, 80);
  const outcome = await running;
  assert.deepEqual(outcome.tasks, ['run']);
  assert.deepEqual([outcome.performance.threads, outcome.performance.reason], [1, '等了 1 分钟，可用内存仍不够，或一直有其他任务在运行']);
  assert.equal(f.messages(/改用一个线程/).length, 2);
  await assertSameOutcome(outcome);
});

test('等内存时取消：没有启动任何线程，也没有留下文件夹', async (t) => {
  const f = setup(t);
  const release = occupy();
  const running = f.run(shared.inputs);
  await until(() => f.progress() && f.progress().phase === 'waiting');
  f.service.cancel();
  const { result, record, performance, tasks } = await running;
  await release();
  assert.equal(result.status, 'cancelled');
  assert.equal(result.message, '已取消运行，没有输出任何文件');
  assert.deepEqual([record.statusLabel, performance], ['已取消', { threads: 0, reason: '', rowsPerSecond: 0 }]);
  assert.deepEqual([tasks, fs.readdirSync(f.out), f.messages(/改用一个线程/)], [[], [], []]);
});

test('全部写完、还没改成正式名称时取消：照样算取消，不留输出；执行记录里有线程数与读到的行数', async (t) => {
  let f = null;
  const createWorker = (filename, options) => {
    const worker = new Worker(filename, options);
    // 协调线程交出完整结果的那一刻点了取消。
    if (options.workerData.task === 'run-parallel') worker.on('message', ({ type }) => { if (type === 'done') f.service.cancel(); });
    return worker;
  };
  f = setup(t, { createWorker });
  const { result, record, performance, tasks } = await f.run(shared.inputs);
  assert.deepEqual([result.status, result.message], ['cancelled', '已取消运行，没有输出任何文件']);
  assert.deepEqual([tasks.at(-1), performance.threads, fs.readdirSync(f.out)], ['run-parallel', 6, []]);
  assert.deepEqual(record.inputs, shared.single.record.inputs);
  assert.equal(performance.rowsPerSecond, Math.round(record.inputRowCount / (record.durationMs / 1000)), '没做完的也按处理了的行数算平均速度');
  assert.ok(performance.rowsPerSecond > 0);
});

test('还没启动线程就结束的，执行记录里不算用过几个线程：输出文件夹建不了、正在建的时候取消', async (t) => {
  for (const cancel of [false, true]) {
    const f = setup(t);
    const { mkdir } = fs.promises;
    const mocked = t.mock.method(fs.promises, 'mkdir', async (target, ...rest) => {
      if (!String(target).endsWith('.处理中')) return mkdir(target, ...rest);
      if (!cancel) throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
      f.service.cancel();
      return mkdir(target, ...rest);
    });
    const { result, performance, tasks } = await f.run(shared.inputs);
    mocked.mock.restore();
    assert.equal(result.status, cancel ? 'cancelled' : 'error', result.message);
    assert.deepEqual([tasks, performance.threads, performance.reason, fs.readdirSync(f.out)], [[], 0, '', []]);
  }
});

test('几个线程正在处理时取消、应用退出：线程全部退出后才返回，没有留下文件夹', async (t) => {
  const inputs = await writeInputs(temporary(t), 20000);
  for (const [name, stop] of Object.entries({
    取消: (f) => { f.service.cancel(); },
    应用退出: async (f) => { assert.deepEqual(await f.admission.close(), { closed: true, unclosedCount: 0 }); }
  })) {
    const f = setup(t);
    const running = f.run(inputs);
    await until(() => f.progress() && f.progress().phase === 'reading');
    await stop(f);
    const { result, record } = await running;
    assert.equal(result.message, '已取消运行，没有输出任何文件', name);
    assert.equal(record.inputs.length, 2);
    assert.deepEqual(fs.readdirSync(f.out), [], name);
  }
});

test('数据本身的问题照原来的说明报出，不再用一个线程重跑；没写完的输出文件夹只删一次', async (t) => {
  const inputs = await writeInputs(temporary(t));
  fs.appendFileSync(inputs[1], '\r\nUSD,HK,A1,1,234.50,2026-01-05,12:30,说明,TRUE,OK,3.00,1,备注\r\n');
  const failures = [];
  // 主进程每次删输出文件夹时它还在不在：几台电脑共用一个输出目录时，删掉之后同样的名字可能马上被别人用上，不能再删第二次。
  const removals = [];
  const { rm } = fs.promises;
  t.mock.method(fs.promises, 'rm', (target, options) => {
    if (String(target).endsWith('.处理中')) removals.push(fs.existsSync(target));
    return rm(target, options);
  });
  for (const options of [{}, { admissionProvider: null }]) {
    const { result, record, tasks } = await setup(t, options).run(inputs);
    failures.push([result.status, result.message, result.detailLines, record.inputs]);
    assert.equal(tasks.includes('run'), options.admissionProvider === null);
  }
  assert.equal(failures[0][0], 'error');
  assert.match(failures[0][1], /比表头多出/);
  assert.deepEqual(failures[0], failures[1]);
  assert.deepEqual(removals, [true]);
});

// 第二份文件读到后面才发现不能切块：第一份已经处理完，状态框给出过行数。
async function writeUnsplittableInputs(t) {
  const [first] = shared.inputs;
  const second = await writeRandomWorkbook(path.join(temporary(t), '2.xlsx'), createRandom(98), [{ name: 'S', rows: 2500 }]); // 不止一块
  const zip = await JSZip.loadAsync(fs.readFileSync(second));
  zip.file('xl/worksheets/sheet1.xml', (await zip.file('xl/worksheets/sheet1.xml').async('string')).replace('</sheetData>', '<!-- x --></sheetData>'));
  fs.writeFileSync(second, await zip.generateAsync({ type: 'nodebuffer' }));
  return [first, second];
}

test('处理了一部分才改用一个线程：状态里注明是从头重做；这时取消，执行记录照记几个线程读到的行数', async (t) => {
  const inputs = await writeUnsplittableInputs(t);
  const single = await runOnOneThread(t, inputs);
  for (const cancel of [false, true]) {
    let restarted = null;
    const createWorker = (filename, options) => {
      if (options.workerData.task === 'run') restarted = [f.active().restarted, f.active().progress];
      return new Worker(filename, options);
    };
    const f = setup(t, { createWorker, onLog: ({ message }) => { if (cancel && /改用一个线程/.test(message)) f.service.cancel(); } });
    const outcome = await f.run(inputs);
    if (!cancel) {
      assert.deepEqual(restarted, [true, null], '进度从头算');
      assert.deepEqual([outcome.performance.threads, outcome.performance.reason], [1, '工作表里有注释或特殊标记（2.xlsx）']);
      await assertSameOutcome(outcome, single);
      continue;
    }
    const { result, record, performance, tasks } = outcome;
    assert.deepEqual([result.status, result.message, tasks.includes('run'), fs.readdirSync(f.out)], ['cancelled', '已取消运行，没有输出任何文件', false, []]);
    assert.equal(performance.threads, 6);
    const [first, second] = record.inputs;
    assert.deepEqual(first, single.record.inputs[0]);
    assert.ok(second.rowCount > 0 && second.rowCount < single.record.inputs[1].rowCount, `第二份读到 ${second.rowCount} 行`);
  }
});

test('文件的版本：换了文件、大小变了、修改时间变了都算另一个版本；只改了属性的不算；读不到时没有版本；没有文件编号的只比大小与修改时间', async (t) => {
  const filePath = path.join(temporary(t), '1.csv');
  const modified = new Date('2026-01-05T10:00:00Z');
  const write = (content, target = filePath) => { fs.writeFileSync(target, content); fs.utimesSync(target, modified, modified); };
  write('A,B\n');
  const original = await inputVersion(filePath);
  const isOriginal = async () => isSameVersion(await inputVersion(filePath), original);
  assert.equal(await isOriginal(), true);
  fs.chmodSync(filePath, 0o600);
  assert.equal(await isOriginal(), true);
  write('A,B\n1');
  assert.equal(await isOriginal(), false, '大小变了，修改时间改了回去');
  write('A,C\n');
  assert.equal(await isOriginal(), true, '大小与修改时间都相同的改写认不出来');
  fs.utimesSync(filePath, modified, new Date(modified.getTime() + 1000));
  assert.equal(await isOriginal(), false, '修改时间变了');
  write('A,B\n', `${filePath}.new`);
  fs.renameSync(`${filePath}.new`, filePath);
  assert.equal(await isOriginal(), false, '换成了另一个文件');
  // 有的文件系统不提供文件编号，给的是 0，也可能时有时无。
  const unnumbered = { ...original, ino: 0n };
  for (const [one, other] of [[unnumbered, unnumbered], [original, unnumbered], [unnumbered, original]]) {
    assert.equal(isSameVersion(one, other), true);
    assert.equal(isSameVersion(one, { ...other, size: 5n }), false);
    assert.equal(isSameVersion(one, { ...other, mtimeNs: 0n }), false);
  }
  fs.rmSync(filePath);
  assert.equal(await inputVersion(filePath), null);
});

// 换成大小相同的另一份内容。
const REPLACE = {
  '换成另一个文件，修改时间也相同': (filePath, content) => {
    const { atime, mtime } = fs.statSync(filePath);
    fs.writeFileSync(`${filePath}.new`, content);
    fs.utimesSync(`${filePath}.new`, atime, mtime);
    fs.renameSync(`${filePath}.new`, filePath);
  },
  在原文件上改写: (filePath, content) => fs.writeFileSync(filePath, content)
};

test('点运行之后输入文件被换掉：不论换在什么时候、最后用几个线程，都报错，不拿新内容当成点运行时的那一份', async (t) => {
  const [, unsplittable] = await writeUnsplittableInputs(t);
  // 建这种线程之前换掉。
  const before = (task) => (replace) => ({ createWorker: (filename, options) => { if (options.workerData.task === task) replace(); return new Worker(filename, options); } });
  // 开始等内存时换掉。
  const whileWaiting = async (f, replace) => { await until(() => f.progress() && f.progress().phase === 'waiting'); replace(); };
  const cases = {
    几个线程刚开始: { options: before('run-parallel'), last: 'run-parallel' },
    几个线程没做完改用一个线程: { options: before('run'), others: [unsplittable], last: 'run' },
    等到了内存: { occupied: true, meanwhile: whileWaiting, last: 'run-parallel' },
    没等到内存改用一个线程: { options: () => ({ availableBytes: 700 * MIB, timing: { maxWaitMs: 300 } }), meanwhile: whileWaiting, last: 'run' }
  };
  for (const [when, { options = () => ({}), others = [], occupied = false, meanwhile = async () => {}, last }] of Object.entries(cases)) {
    for (const [how, write] of Object.entries(REPLACE)) {
      const first = writeRandomCsv(path.join(temporary(t), '1.csv'), createRandom(107), 300);
      const original = fs.readFileSync(first, 'utf8');
      const replace = () => write(first, original.replaceAll('USD', 'EUR'));
      const f = setup(t, options(replace));
      const release = occupied ? occupy() : async () => {};
      const running = f.run([first, ...others]);
      await meanwhile(f, replace);
      await release();
      const { result, tasks } = await running;
      assert.notEqual(fs.readFileSync(first, 'utf8'), original);
      const name = `${when}，${how}`;
      assert.deepEqual([tasks.at(-1), result.status, result.message], [last, 'error', '运行失败：文件「1.csv」在处理途中被改动过，本次没有输出任何文件'], name);
      assert.ok(result.detailLines.some((line) => line.includes('重新导入')), name);
      assert.deepEqual(fs.readdirSync(f.out), [], name);
    }
  }
});

test('只改了文件属性、内容和修改时间都没动（同步盘、备份软件会这样）：不算改动过', async (t) => {
  const [, unsplittable] = await writeUnsplittableInputs(t);
  for (const [last, others] of [['run-parallel', []], ['run', [unsplittable]]]) {
    const first = writeRandomCsv(path.join(temporary(t), '1.csv'), createRandom(107), 300);
    const before = fs.statSync(first);
    const createWorker = (filename, options) => {
      if (options.workerData.task === last) fs.chmodSync(first, 0o600);
      return new Worker(filename, options);
    };
    const { result, tasks } = await setup(t, { createWorker }).run([first, ...others]);
    assert.deepEqual([tasks.at(-1), result.status], [last, 'success'], result.message);
    const after = fs.statSync(first);
    if (process.platform !== 'win32') assert.notEqual(after.ctimeMs, before.ctimeMs);
    assert.equal(after.mtimeMs, before.mtimeMs);
  }
});

test('点运行时读不到文件的大小和修改时间：隔一会儿再试，一直读不到就照原来的办法用一个线程；这时取消，不再试，也不再看后面的文件', async (t) => {
  const { stat } = fs.promises;
  const [first] = shared.inputs;
  const statFirst = (answer) => {
    let count = 0;
    return t.mock.method(fs.promises, 'stat', async (target, options) => {
      if (target === first && options) answer(count += 1);
      return stat(target, options);
    });
  };
  const fail = () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); };
  for (const [failures, last, reason] of [[2, 'run-parallel', ''], [Infinity, 'run', '有的文件读不到大小和修改时间']]) {
    const mocked = statFirst((count) => { if (count <= failures) fail(); });
    const outcome = await setup(t).run(shared.inputs);
    mocked.mock.restore();
    assert.deepEqual([outcome.tasks.at(-1), outcome.performance.reason], [last, reason]);
    await assertSameOutcome(outcome);
  }

  const f = setup(t);
  const mocked = statFirst(() => { f.service.cancel(); fail(); });
  const { result, performance, tasks } = await f.run(shared.inputs);
  const looked = mocked.mock.calls.filter(({ arguments: [target, options] }) => shared.inputs.includes(target) && options).length;
  mocked.mock.restore();
  assert.deepEqual([result.status, result.message, performance.threads, tasks, looked, fs.readdirSync(f.out)], ['cancelled', '已取消运行，没有输出任何文件', 0, [], 1, []]);
});

test('点运行时前面的文件一时读不到，后面的文件恰好在等的时候被换掉：照样认得出，不把新内容当成点运行时的那一份', async (t) => {
  const inputs = await writeInputs(temporary(t));
  const [first, second] = inputs;
  const content = fs.readFileSync(second, 'utf8');
  const { stat } = fs.promises;
  let count = 0;
  t.mock.method(fs.promises, 'stat', async (target, options) => {
    if (target === first && options && (count += 1) <= 2) {
      if (count === 2) REPLACE.在原文件上改写(second, content.replaceAll('USD', 'EUR'));
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    return stat(target, options);
  });
  const f = setup(t);
  const { result } = await f.run(inputs);
  assert.ok(count >= 3);
  assert.deepEqual([result.status, result.message, fs.readdirSync(f.out)], ['error', '运行失败：文件「2.csv」在处理途中被改动过，本次没有输出任何文件', []]);
});

test('点运行时前四份文件都一时读不到：第五份照样马上看过，等的时候被换掉也认得出', async (t) => {
  const dir = temporary(t);
  const inputs = Array.from({ length: 5 }, (_item, index) => writeRandomCsv(path.join(dir, `${index + 1}.csv`), createRandom(140 + index), 40));
  const last = inputs.at(-1);
  const content = fs.readFileSync(last, 'utf8');
  const { stat } = fs.promises;
  const seen = new Map();
  t.mock.method(fs.promises, 'stat', async (target, options) => {
    if (!options || !inputs.includes(target)) return stat(target, options);
    const count = (seen.get(target) || 0) + 1;
    seen.set(target, count);
    if (target === inputs[0] && count === 2) REPLACE.在原文件上改写(last, content.replaceAll('USD', 'EUR'));
    if (target !== last && count === 1) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return stat(target, options);
  });
  const f = setup(t);
  const { result } = await f.run(inputs);
  assert.deepEqual([result.status, result.message, fs.readdirSync(f.out)], ['error', '运行失败：文件「5.csv」在处理途中被改动过，本次没有输出任何文件', []]);
});

test('平均每秒不足 1 行时，执行记录里照样有速度，与一行也没处理的分得开', async (t) => {
  let at = Date.UTC(2026, 0, 5);
  const { performance } = await setup(t, { admissionProvider: null, now: () => new Date(at += 60 * 60 * 1000) }).run(shared.inputs);
  assert.ok(performance.rowsPerSecond > 0 && performance.rowsPerSecond < 1, `每秒 ${performance.rowsPerSecond} 行`);
});

test('没能用一个线程做完的，执行记录照记用过几个线程、读到多少行：取消、线程建不起来', async (t) => {
  let created = 0;
  // 协调线程没交出结果就退出：行数取自它最近一次报来的进度。
  const lost = exitAt('done');
  const cases = {
    协调线程退出后取消: [lost, true, 6, shared.single.record.inputs],
    '第三个线程建不起来，随后取消': [(filename, options) => {
      if (options.workerData.task === 'chunks' && (created += 1) === 3) throw new Error('EAGAIN');
      return new Worker(filename, options);
    }, true, 2, shared.single.record.inputs.map((input) => ({ ...input, sheetCount: 0, rowCount: 0 }))],
    协调线程退出后线程建不起来: [(filename, options) => {
      if (options.workerData.task === 'run') throw new Error('EAGAIN');
      return lost(filename, options);
    }, false, 6, shared.single.record.inputs]
  };
  for (const [name, [createWorker, cancel, threads, inputs]] of Object.entries(cases)) {
    const f = setup(t, { createWorker, onLog: ({ message }) => { if (cancel && /改用一个线程/.test(message)) f.service.cancel(); } });
    const { result, record, performance, tasks } = await f.run(shared.inputs);
    assert.deepEqual([result.status, performance.threads, tasks.includes('run'), fs.readdirSync(f.out)], [cancel ? 'cancelled' : 'error', threads, false, []], `${name}：${result.message}`);
    assert.deepEqual(record.inputs, inputs, name);
  }
});

test('几个线程做不了时改用一个线程从头做完：结果相同，执行记录注明原因，活动日志不写文件名和系统报错', async (t) => {
  const { inputs } = shared;
  const commented = path.join(temporary(t), '1.xlsx');
  const zip = await JSZip.loadAsync(fs.readFileSync(inputs[0]));
  zip.file('xl/worksheets/sheet1.xml', (await zip.file('xl/worksheets/sheet1.xml').async('string')).replace('<sheetData>', '<sheetData><!-- x -->'));
  fs.writeFileSync(commented, await zip.generateAsync({ type: 'nodebuffer' }));

  // 这一种线程启动后就把内存用完。只做小块的分配：换成把正式代码的堆调得很小，会在加载代码时用完，Node 可能让整个进程中止。
  const outOfMemory = (task) => (filename, options) => (options.workerData.task !== task ? new Worker(filename, options)
    : new Worker('let kept = null; setImmediate(() => { for (;;) kept = { kept }; });', { ...options, eval: true, resourceLimits: { maxOldGenerationSizeMb: 16 } }));
  let created = 0;
  const cases = {
    不能切块的文件: [undefined, [commented, inputs[1]], '工作表里有注释或特殊标记（1.xlsx）', '工作表里有注释或特殊标记'],
    处理线程内存到上限: [outOfMemory('chunks'), inputs, '分给线程的内存不够'],
    协调线程内存到上限: [outOfMemory('run-parallel'), inputs, '分给线程的内存不够'],
    线程建不起来: [(filename, options) => {
      if (options.workerData.task === 'chunks' && (created += 1) === 3) throw new Error('EAGAIN /某个/路径');
      const worker = new Worker(filename, options);
      worker.terminate = () => assert.fail('已经建起来的线程要自己退出，不能在加载代码时强行结束');
      return worker;
    }, inputs, '线程没能建起来（EAGAIN /某个/路径）', '线程没能建起来']
  };
  for (const [name, [createWorker = (filename, options) => new Worker(filename, options), filePaths, reason, logged = reason]] of Object.entries(cases)) {
    let shown = null;
    const f = setup(t, {
      createWorker: (filename, options) => {
        if (options.workerData.task === 'run') shown = [f.active().threads, f.active().threadReason, f.active().restarted];
        return createWorker(filename, options);
      }
    });
    const outcome = await f.run(filePaths);
    assert.deepEqual(shown, [1, reason, false], `${name}：改用一个线程后，状态框不能还写原来的线程数；还没处理过数据，不算重做`);
    assert.deepEqual([outcome.performance.threads, outcome.performance.reason], [1, reason], name);
    assert.equal(outcome.tasks.at(-1), 'run', name);
    assert.equal(fs.readdirSync(f.out).length, 1, name);
    assert.deepEqual(f.messages(/改用一个线程/), ['流程：对照流程', `只用一个线程的原因：${logged}`], name);
    assert.ok(f.messages(/运行完成/).includes(`只用一个线程的原因：${logged}`), name);
    await assertSameOutcome(outcome, filePaths === inputs ? shared.single : await runOnOneThread(t, filePaths));
  }
});

// 真的协调线程，要发出 type 这种消息时退出；afterwards 为 true 时先发出再退出。
const exitAt = (type, afterwards = false) => (filename, options) => (options.workerData.task !== 'run-parallel' ? new Worker(filename, options) : new Worker(`
  const { parentPort } = require('node:worker_threads');
  const post = parentPort.postMessage.bind(parentPort);
  parentPort.postMessage = (message) => {
    if (message.type !== ${JSON.stringify(type)}) { post(message); return; }
    if (${afterwards}) post(message);
    process.exit();
  };
  require(${JSON.stringify(filename)});
`, { ...options, eval: true }));

// 照 body 做的协调线程与处理线程；其余线程仍是真的。协调线程先在主进程建好的文件夹里写半份文件。
const scripted = (body) => (filename, options) => (!['chunks', 'run-parallel'].includes(options.workerData.task) ? new Worker(filename, options) : new Worker(`
  const { parentPort, workerData } = require('node:worker_threads');
  const fs = require('node:fs');
  const path = require('node:path');
  const { task, payload } = workerData;
  const stopped = () => Atomics.load(new Int32Array(workerData.cancelBuffer), 0) !== 0;
  if (task === 'run-parallel') fs.writeFileSync(path.join(payload.directory.pendingDir, '半份.xlsx'), 'x');
  ${body}
`, { ...options, eval: true }));

// 不经过服务，直接起停一次。
function begin(t, options = {}) {
  const outputDir = temporary(t);
  const payload = { outputDir, runStamp: '20260111_000000', flow: parityFlow(), filePaths: shared.inputs, ...options.payload };
  return { outputDir, run: startParallelRun({ budget: { threads: 2 }, createWorker: () => assert.fail('不应启动线程'), ...options, payload }) };
}
const NOTHING_LEFT = { inputs: [], cleanupErrors: [], pendingDir: '' };

test('协调线程不论什么时候退出，都只有一份正式输出：没交出结果的重做，已经交出的照用', async (t) => {
  const cases = {
    刚开始: [exitAt('progress'), true, '协调线程没有给出结果'],
    全部写完还没交出结果: [exitAt('done'), true, '协调线程没有给出结果'],
    写到一半出错: [(filename, options) => (options.workerData.task === 'run-parallel'
      ? scripted("setTimeout(() => { throw new Error('崩溃'); }, 20);")(filename, options) : new Worker(filename, options)), true, '线程出错（崩溃）'],
    交出结果之后: [exitAt('done', true), false, '']
  };
  for (const [name, [createWorker, redone, reason]] of Object.entries(cases)) {
    const f = setup(t, { createWorker });
    const outcome = await f.run(shared.inputs);
    assert.deepEqual([outcome.tasks.includes('run'), outcome.performance.reason], [redone, reason], name);
    assert.deepEqual(fs.readdirSync(f.out), [path.basename(outcome.result.outputDir)], name);
    await assertSameOutcome(outcome);
  }
});

test('协调线程没交出结果就退出时，处理线程马上停下，不等它们做完手头的事', { timeout: 20000 }, async (t) => {
  // 处理线程只在看到停下的标记之后才退出。
  const createWorker = scripted("if (task === 'chunks') { const timer = setInterval(() => { if (stopped()) clearInterval(timer); }, 5); }");
  const { outputDir, run } = begin(t, { createWorker, stopGraceMs: 60000 });
  await assert.rejects(run.promise, { code: PARALLEL_FALLBACK, reason: '协调线程没有给出结果', runContext: NOTHING_LEFT });
  await run.closed;
  assert.deepEqual(fs.readdirSync(outputDir), []);
});

test('输出文件夹改不了名时留在临时名称下并说明；建不了时照原样报错，不启动线程', async (t) => {
  const rename = t.mock.method(fs.promises, 'rename', async () => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); });
  const f = setup(t);
  const { result, record, performance } = await f.run(shared.inputs);
  rename.mock.restore();
  assert.deepEqual([result.status, result.tone, record.detail.pendingNameKept, performance.threads], ['success', 'warning', true, 6]);
  assert.match(result.outputDir, /\.处理中$/);
  assert.ok(result.detailLines.some((line) => line.includes('处理中')));
  await assertSameOutputs(result.outputDir, shared.single.result.outputDir);

  const missing = begin(t, { payload: { outputDir: path.join(temporary(t), '没有这个文件夹') } });
  await assert.rejects(missing.run.promise, { code: 'ENOENT', runContext: NOTHING_LEFT });
  await missing.run.closed;
});

test('线程用的临时文件夹没删掉、又查不了还在不在时，不能当成已经删掉；明确已经不在才算', (t) => {
  const [locked, gone] = [createWorkerTempDirectory('table-file-temp-'), createWorkerTempDirectory('table-file-temp-')];
  const failWith = (code) => () => { throw Object.assign(new Error(code), { code }); };
  const removing = t.mock.method(fs, 'rmSync', failWith('EPERM'));
  const looking = t.mock.method(fs, 'lstatSync', failWith('EACCES'));
  assert.equal(locked.remove(), false);
  looking.mock.restore();
  assert.equal(locked.remove(), false, '还在');
  fs.rmdirSync(gone.directory);
  assert.equal(gone.remove(), true, '被别的程序删掉了');
  removing.mock.restore();
  assert.equal(locked.remove(), true);
  assert.equal(fs.existsSync(locked.directory), false);
});

test('没能删掉的东西都要说明：没写完的输出文件夹；处理时用的临时文件夹，里面有原表的文字', async (t) => {
  // 模拟被别的程序占用：在主进程里删不掉，测试结束后再删。
  const locked = new Set();
  const { rm } = fs.promises;
  const { rmSync } = fs;
  t.mock.method(fs.promises, 'rm', (target, options) => (locked.has(target) ? Promise.reject(new Error('EPERM')) : rm(target, options)));
  t.mock.method(fs, 'rmSync', (target, options) => { if (locked.has(target)) throw new Error('EPERM'); rmSync(target, options); });
  t.after(() => { for (const target of locked) rmSync(target, { recursive: true, force: true }); });
  // 线程一启动就占住这次运行的临时文件夹；lockOutput 为 true 时连同输出文件夹。
  const locking = (createWorker, lockOutput) => (filename, options) => {
    if (options.workerData.task === 'run-parallel') {
      locked.add(options.env.TMPDIR);
      if (lockOutput) locked.add(options.workerData.payload.directory.pendingDir);
    }
    return createWorker(filename, options);
  };
  const real = (filename, options) => new Worker(filename, options);
  const broken = await writeInputs(temporary(t));
  fs.appendFileSync(broken[1], '\r\nUSD,HK,A1,1,234.50,2026-01-05,12:30,说明,TRUE,OK,3.00,1,备注\r\n');
  const UNFINISHED = '有未写完的文件没能删除，请手动清理';
  const TEMPORARY = '有临时文件没能删除，请手动清理';
  const cases = {
    做完: [real, false, shared.inputs, new RegExp(`${TEMPORARY}。耗时`), 'success'],
    '做完，之前改用过一个线程': [exitAt('progress'), true, shared.inputs, new RegExp(`${UNFINISHED}。耗时`), 'success'],
    数据有问题: [real, false, broken, new RegExp(`^运行失败：.*；${TEMPORARY}$`), 'error'],
    '数据有问题，输出也没删掉': [scripted("if (task === 'run-parallel') parentPort.postMessage({ type: 'error', error: { message: '数据有问题', code: 'TABLE_FILE_RUN_FAILED', detailLines: [] } });"), true, shared.inputs, new RegExp(`^运行失败：数据有问题；${UNFINISHED}$`), 'error'],
    取消: [real, false, null, new RegExp(`^已取消运行，没有输出任何文件；${TEMPORARY}$`), 'cancelled']
  };
  const large = await writeInputs(temporary(t), 20000);
  for (const [name, [createWorker, lockOutput, filePaths, message, status]] of Object.entries(cases)) {
    locked.clear();
    const f = setup(t, { createWorker: locking(createWorker, lockOutput) });
    const running = f.start(filePaths || large);
    if (!filePaths) {
      await until(() => f.progress() && f.progress().phase === 'reading');
      f.service.cancel();
    }
    const result = await running;
    assert.equal(result.status, status, `${name}：${result.message}`);
    assert.match(result.message, message, name);
    assert.notEqual(result.tone, 'success', name);
    const record = f.lastRecord();
    assert.match(record.message, message, name);
    const [tempDirectory, outputDirectory] = locked;
    const lines = [`临时文件夹没能删除，里面有原表的文字，请手动删除：${tempDirectory}`];
    if (lockOutput) lines.push(`${status === 'success' ? '用多个线程处理时' : ''}留下的文件不完整，请手动删除这个文件夹：${outputDirectory}`);
    for (const line of lines) assert.ok(result.detailLines.includes(line) && record.detail.notes.includes(line), `${name}：${line}`);
    assert.equal(fs.readdirSync(f.out).length, (status === 'success' ? 1 : 0) + (lockOutput ? 1 : 0), name);
    for (const target of locked) rmSync(target, { recursive: true, force: true });
  }
});

test('改用一个线程时遇到低内存的独占任务：等它结束再开始，等的时候可以取消，取消后它马上结束也不再开始', async (t) => {
  for (const [cancel, releaseFirst] of [[false], [true, false], [true, true]]) {
    const f = setup(t, { availableBytes: 512 * MIB, timing: { maxWaitMs: 20 } });
    let lease = null;
    const running = f.start(shared.inputs, async () => {
      lease = await f.governor.acquirePhaseLease({ ownerKey: 'toolbox-split-read', actionKey: 'toolbox:split:prepare', operationKey: 'other',
        resources: { cpuSlots: 1, workerThreadSlots: 1, utilityProcessSlots: 0, ioHeavySlots: 1, memoryBytes: 0 }, timeoutMs: 1000 });
      assert.equal(lease.memoryMode, 'low');
    });
    await until(() => f.progress() && f.progress().phase === 'waiting' && f.progress().maxWaitMs === undefined);
    assert.deepEqual(f.launched, []);
    assert.deepEqual([f.active().threads, f.active().threadReason], [1, '等了 1 分钟，可用内存仍不够，或一直有其他任务在运行'], '状态框据此说明为什么改用一个线程');
    if (cancel) f.service.cancel();
    if (!cancel || releaseFirst) lease.release();
    const result = await running;
    if (cancel && !releaseFirst) lease.release();
    assert.equal(result.status, cancel ? 'cancelled' : 'success', result.message);
    assert.deepEqual([f.launched.length, fs.readdirSync(f.out).length], cancel ? [0, 0] : [1, 1]);
  }
});

test('取消后线程一直不退出：到时直接结束，删掉没写完的文件夹；还没启动线程时取消，也不留文件夹', async (t) => {
  const stuck = begin(t, { createWorker: scripted('setInterval(() => {}, 1000);'), stopGraceMs: 30 });
  await until(() => fs.readdirSync(stuck.outputDir).some((name) => fs.existsSync(path.join(stuck.outputDir, name, '半份.xlsx'))));
  stuck.run.cancel();
  await assert.rejects(stuck.run.promise, { code: 'TABLE_FILE_CANCELLED', runContext: NOTHING_LEFT });
  await stuck.run.closed;
  assert.deepEqual(fs.readdirSync(stuck.outputDir), []);

  let started = 0;
  const early = begin(t, { createWorker: (...worker) => { started += 1; return new Worker(...worker); } });
  early.run.cancel();
  await assert.rejects(early.run.promise, { code: 'TABLE_FILE_CANCELLED', runContext: NOTHING_LEFT });
  await early.run.closed;
  assert.deepEqual([started, fs.readdirSync(early.outputDir)], [0, []]);

  // 建不了临时文件夹时一个线程也不启动。
  t.mock.method(fs, 'mkdtempSync', () => { throw new Error('ENOSPC'); });
  const none = startParallelRun({ payload: { outputDir: early.outputDir, runStamp: 'x', flow: parityFlow() }, budget: { threads: 2 }, createWorker: () => assert.fail('不应启动线程') });
  await assert.rejects(none.promise, { code: PARALLEL_FALLBACK, reason: '线程没能建起来（建不了临时文件夹）' });
  assert.deepEqual(fs.readdirSync(early.outputDir), []);
});
