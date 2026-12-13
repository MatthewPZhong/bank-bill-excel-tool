// VCC财务OP校验「多线程预检」集成测试
//   覆盖：
//   1. 真实 Worker 按 4 / 2 / 1 线程档预检，与原来的单线程方式得到同一份计划（随机标识除外）
//      样本含多 Sheet、空 Sheet、未识别 Sheet、可补录的通道行、共享字符串与内联文字两种写法
//   2. 多线程得到的计划能通过提交前复核
//   3. 多个文件有问题时，报的仍是最先选择的那个文件的错误
//   4. 预检中途取消：全部线程退出，内存额度归还，随后可以重新预检
//   5. 线程内存超过额度时自动改用原来的方式，计划不变
//
// 档位由实验策略启用，不改变生产资格清单。
// 用法：node scripts/integration/vcc-financial-op-parallel-inspection.js

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');

const ROOT = path.resolve(__dirname, '../..');
const { ensureVccFinancialOpTablesSupport } = require(path.join(ROOT, 'src/backend/vcc-financial-op-db/migrations'));
const { SOURCE_TYPES, getSourceDefinition } = require(path.join(ROOT, 'src/backend/vcc-financial-op/definitions'));
const { createVccFinancialOpService } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-service'));
const { createVccImportAdmission } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-import-admission'));
const { ADMISSION_OPERATION } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-diagnostics'));
const { createResourceGovernor } = require(path.join(ROOT, 'src/main-process/background-execution/resource-governor'));
const { createExperimentalMemoryPolicy } = require(path.join(ROOT, 'src/main-process/execution-descriptors/memory-profiles'));

const MONTH = '2026-06';
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const RANDOM_KEYS = new Set(['planId', 'sourceId', 'physicalFileId']);
let passed = 0;
let failed = 0;
const failures = [];

function check(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed += 1;
  else {
    failed += 1;
    failures.push({ label, actual, expected });
  }
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
}

// 随机标识换成按出现顺序的编号；引用关系错位仍会暴露。
function comparable(plan) {
  const ids = new Map();
  return JSON.parse(JSON.stringify(plan, (key, value) => {
    if (!RANDOM_KEYS.has(key) || typeof value !== 'string') return value;
    if (!ids.has(value)) ids.set(value, `id-${ids.size + 1}`);
    return ids.get(value);
  }));
}

function rowsFor(sourceType, count, build) {
  const headers = getSourceDefinition(sourceType).headers;
  return [headers, ...Array.from({ length: count }, (_item, index) => {
    const values = build(index);
    return headers.map((header) => values[header] ?? '');
  })];
}

const channelRows = (prefix, count) => rowsFor(SOURCE_TYPES.CHANNEL, count, (index) => ({
  账单日期: '2026-06-10', 通道名称: 'XPAY', 借贷方向: index % 40 === 3 ? '' : 'in', billdate: '2026-06-20',
  结算币种: 'USD', 实际到账金额: index % 50 === 7 ? '' : String(index + 1), 渠道订单号: `${prefix}-${index}`
}));
const rechargeRows = (prefix, count) => rowsFor(SOURCE_TYPES.RECHARGE, count, (index) => ({
  订单号: `${prefix}-${index}`, BillDate: '2026-06-09', 业务部门: 'VCC', 对手部门: 'OPS', 业务子类型: '充值',
  出入方向: index % 2 ? 'in' : 'out', 公司主体: 'PPHK', 我方币种: 'USD', 我方到账金额: `${index}.25`
}));

function writeWorkbook(filePath, sheets, options = {}) {
  const book = XLSX.utils.book_new();
  for (const [name, rows] of sheets) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
  XLSX.writeFile(book, filePath, options);
  return filePath;
}

function writeSamples(dir) {
  const at = (name) => path.join(dir, name);
  return [
    writeWorkbook(at('通道一.xlsx'), [['通道', channelRows('CH1', 3000)], ['空表', [[]]]], { bookSST: true }),
    writeWorkbook(at('充值.xlsx'), [['充值一', rechargeRows('RE1', 2500)], ['说明', [['这不是业务表'], ['说明文字', 12]]], ['充值二', rechargeRows('RE2', 800)]], { bookSST: true }),
    writeWorkbook(at('通道二（内联文字）.xlsx'), [['通道', channelRows('CH2', 1500)]], { bookSST: false }),
    writeWorkbook(at('混合.xlsx'), [['通道', channelRows('CH3', 700)], ['充值', rechargeRows('RE3', 900)]], { bookSST: true }),
    writeWorkbook(at('小文件.xlsx'), [['充值', rechargeRows('RE4', 5)]], { bookSST: true })
  ];
}

// 一套 Service：availableBytes 决定能用到几线程的档位；null 表示没有准入对象，走原来的单线程方式。
//   memoryLimitBytes 覆盖单个线程的内存份额，用于触发“超过额度”。
function createFixture(dir, { availableBytes, memoryLimitBytes = null }) {
  const dbPath = path.join(fs.mkdtempSync(path.join(dir, 'db-')), 'tool-data.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL');
  db.exec("CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT, updated_at TEXT DEFAULT (datetime('now')))");
  ensureVccFinancialOpTablesSupport(db, { autoUpgradeEmptyV1: true });
  const governor = createResourceGovernor({
    budgets: { cpuSlots: 4, workerThreadSlots: 5, utilityProcessSlots: 1, ioHeavySlots: 2, memoryBytes: 4 * GIB },
    memoryAdmission: createExperimentalMemoryPolicy({ sampleMemory: () => ({ availableBytes, sampledAt: Date.now() }) })
  });
  const admission = createVccImportAdmission({ governor, isActionQualified: () => true });
  const running = new Set();
  const state = { peakWorkers: 0, entries: [], admissions: [] };
  const service = createVccFinancialOpService({
    database: { db, dbPath },
    assetsDir: path.join(ROOT, 'assets'),
    availableParallelism: 20,
    workerFactory(filename, options) {
      const { payload } = options.workerData;
      // 开发机空闲内存常低于安全余量，这里只核对结果，不核对系统内存压力。
      const memoryLimits = payload.memoryLimits && { ...payload.memoryLimits, systemReserveBytes: 0,
        ...(memoryLimitBytes ? { phaseMemoryBytes: memoryLimitBytes } : {}) };
      const worker = new Worker(filename, { ...options, workerData: { ...options.workerData, payload: { ...payload, memoryLimits } } });
      state.entries.push(path.basename(filename));
      running.add(worker);
      state.peakWorkers = Math.max(state.peakWorkers, running.size);
      worker.once('exit', () => running.delete(worker));
      return worker;
    },
    importAdmissionProvider: availableBytes === null ? null : () => admission,
    operationDiagnosticLogger(event) {
      if (event.operation === ADMISSION_OPERATION) state.admissions.push([event.reason, event.profileId, event.threads]);
    }
  });
  return { service, governor, state, running,
    inspect: (files, onProgress) => service.inspectSelectedFiles(files, onProgress, null, MONTH),
    async close() {
      await admission.close();
      await service.terminate();
      db.close();
    } };
}

async function errorOf(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return { code: error.code, message: error.message, detailLines: error.detailLines };
  }
}

async function run() {
  console.log('==== VCC 财务OP多线程预检集成验证 ====');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcc-parallel-inspection-'));
  const fixtures = [];
  const open = (options) => {
    const fixture = createFixture(dir, options);
    fixtures.push(fixture);
    return fixture;
  };
  try {
    const files = writeSamples(dir);
    const original = open({ availableBytes: null });
    const expected = comparable(await original.inspect(files));
    check(original.state.entries, ['worker-entry.js'], '没有准入对象时仍是一个线程');
    check(expected.physicalFiles.map((file) => file.fileName), files.map((file) => path.basename(file)), '样本全部被识别，顺序与选择一致');
    check(expected.sources.filter((source) => source.status === 'unrecognized').length, 1, '样本含未识别的工作表');
    check(expected.sources.map((source) => source.channelCorrectionCandidates?.total || 0).filter(Boolean).length, 3, '三张通道表都含可补录的行');

    for (const [availableBytes, profileId, threads] of [
      [8 * GIB, 'vcc-inspect-x4-v1', 4],
      [GIB + 300 * MIB, 'vcc-inspect-x2-v1', 2],
      [800 * MIB, 'vcc-inspect-x1-v1', 1]
    ]) {
      const fixture = open({ availableBytes });
      const progress = [];
      const plan = await fixture.inspect(files, (event) => progress.push(event));
      check(comparable(plan), expected, `${threads} 线程档与单线程的计划逐项一致`);
      check(fixture.state.admissions, [['admitted', profileId, threads]], `${threads} 线程档按可用内存选中`);
      check([fixture.state.entries.length, fixture.state.peakWorkers], [files.length, threads], `${threads} 线程档每个文件一个线程，同时最多 ${threads} 个`);
      check([progress.at(-1).completedFiles, progress.at(-1).fileCount, progress.at(-1).rows],
        [files.length, files.length, expected.sources.reduce((sum, source) => sum + source.meaningfulRows, 0)], `${threads} 线程档的进度合计等于实际行数`);
      check([fixture.running.size, fixture.governor.snapshot().activeLeaseCount], [0, 0], `${threads} 线程档结束时线程已退出、额度已归还`);
      if (threads === 4) {
        // 没有另一个线程同时写库时，复核只重读文件；计划里的标识必须前后一致。
        check(await errorOf(fixture.service.validateImportPlan(plan)), null, '多线程得到的计划通过提交前复核');
      }
    }

    const broken = [
      writeWorkbook(path.join(dir, '重复表头.xlsx'), [['充值', [...rechargeRows('DUP', 1500), getSourceDefinition(SOURCE_TYPES.RECHARGE).headers]]], { bookSST: true }),
      path.join(dir, '不是工作簿.xlsx')
    ];
    fs.writeFileSync(broken[1], '这不是 ZIP 文件');
    for (const selection of [[broken[0], files[0], broken[1]], [files[4], broken[1], broken[0]]]) {
      const expectedError = await errorOf(original.inspect(selection));
      const parallel = open({ availableBytes: 8 * GIB });
      const actualError = await errorOf(parallel.inspect(selection));
      check(expectedError !== null, true, `单线程对「${path.basename(selection.find((file) => broken.includes(file)))}」报错`);
      check(actualError, expectedError, '多个文件有问题时，与单线程报同一个错误');
      check([parallel.running.size, parallel.governor.snapshot().activeLeaseCount], [0, 0], '报错后线程已退出、额度已归还');
    }

    const cancelling = open({ availableBytes: 8 * GIB });
    let cancelled = null;
    const pending = errorOf(cancelling.inspect(files, (event) => {
      if (event.rows > 0 && !cancelled) cancelled = cancelling.service.cancelActiveTask();
    }));
    check((await pending || {}).code, 'vcc-import-cancelled', '预检中途取消');
    check(await cancelled, { status: 'cancelled', forced: false }, '取消后线程自行退出，没有强制结束');
    check([cancelling.running.size, cancelling.governor.snapshot().activeLeaseCount], [0, 0], '取消后线程已退出、额度已归还');
    check(comparable(await cancelling.inspect(files)), expected, '取消后可以重新预检');

    const limited = open({ availableBytes: 8 * GIB, memoryLimitBytes: 1 });
    check(comparable(await limited.inspect(files)), expected, '线程内存超过额度时改用原来的方式，计划不变');
    check(limited.state.admissions.map(([reason]) => reason), ['admitted', 'limit-exceeded'], '日志写明改用原因');
    check(limited.state.entries.at(-1), 'worker-entry.js', '重来时使用原来的单线程入口');
  } finally {
    for (const fixture of fixtures) await fixture.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const failure of failures) console.error('FAILED', JSON.stringify(failure, null, 2).slice(0, 4000));
  console.log(`==== ${passed}/${passed + failed} PASS ====`);
  process.exitCode = failed === 0 ? 0 : 1;
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
