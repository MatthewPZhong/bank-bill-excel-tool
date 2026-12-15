// VCC财务OP校验「按可用内存选档的预检与正式导入」集成测试
//   覆盖：
//   1. 真实 Worker 按 4 / 2 / 1 线程档预检，与原来的单线程方式得到同一份计划（随机标识除外）
//      样本含多 Sheet、空 Sheet、未识别 Sheet、分在几张表里的拒付明细、共享字符串与内联文字两种写法
//   2. 多线程得到的计划能通过提交前复核
//   3. 同一主对账ID 在不同文件里内容不一致：多线程与单线程列出相同的行号和首次出现位置
//   4. 多个文件有问题时，报的仍是最先选择的那个文件的错误
//   5. 预检中途取消：全部线程退出，内存额度归还，随后可以重新预检
//   6. 线程内存超过额度时自动改用原来的方式，计划不变
//   7. 正式导入取得档位后，全部业务表内容（含拒付明细、匹配关系与自动回填记录）与原来的方式逐表一致
//   8. 正式导入读取途中超过额度：批次记为失败、没有写入有效数据；重新导入改用原来的方式，业务内容一致
//   9. 正式导入中途取消：没有写入有效数据，内存额度归还
//
// 档位由随包资格清单启用；Windows 平台事实与可用内存是注入的，不代表 Windows 实机验收。
// 用法：node scripts/integration/vcc-financial-op-import-admission.js

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');

const ROOT = path.resolve(__dirname, '../..');
const { ensureVccFinancialOpTablesSupport } = require(path.join(ROOT, 'src/backend/vcc-financial-op-db/migrations'));
const { createArchiveRepository } = require(path.join(ROOT, 'src/backend/database/archive-repository'));
const { SOURCE_TYPES, getSourceDefinition } = require(path.join(ROOT, 'src/backend/vcc-financial-op/definitions'));
const { buildMemberFiles, handoffMetadata } = require(path.join(ROOT, 'src/backend/vcc-financial-op/import-handoff'));
const { resolveImportPlan } = require(path.join(ROOT, 'src/backend/vcc-financial-op/workbook-import-plan'));
const { createVccFinancialOpService } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-service'));
const { createVccImportAdmission } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-import-admission'));
const { ADMISSION_OPERATION } = require(path.join(ROOT, 'src/main-process/vcc-financial-op-diagnostics'));
const { createResourceGovernor } = require(path.join(ROOT, 'src/main-process/background-execution/resource-governor'));
const { registerMemoryGovernor, sealMemoryActivityInventory } = require(path.join(ROOT, 'src/main-process/memory-activity'));
const { loadProductionMemoryProfiles } = require(path.join(ROOT, 'tests/helpers/production-memory-policy'));

sealMemoryActivityInventory();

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

// 每三行有一行对应拒付明细；每 50 行缺一个到账金额，都由本行清算金额补（第 57 行对应拒付明细，也一样）。
const channelRows = (prefix, count) => rowsFor(SOURCE_TYPES.CHANNEL, count, (index) => ({
  账单日期: '2026-06-10', 主对账id: index % 3 === 0 ? `拒付-${prefix}-${index}` : '', 通道名称: 'XPAY', 借贷方向: index % 40 === 3 ? '' : 'in',
  billdate: '2026-06-20', 清算币种: 'USD', 清算金额: String(index + 1), 结算币种: 'USD',
  实际到账金额: index % 50 === 7 ? '' : String(index + 1), 渠道订单号: `${prefix}-${index}`
}));
const disputeRows = (prefix, count, received = (index) => String(index + 1)) => rowsFor(SOURCE_TYPES.DISPUTE, count, (index) => ({
  主对账ID: `拒付-${prefix}-${index * 3}`, 公司主体: index % 2 ? 'PPUK' : 'PPUS', BillDate: '2026-06-12', 结算币种: 'USD',
  结算金额: String(index * 3 + 2), 实际到账金额: received(index * 3)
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
    // 第二张拒付表的前 100 行与第一张重复、内容相同，不算冲突。
    writeWorkbook(at('拒付.xlsx'), [['拒付一', disputeRows('CH1', 900)], ['拒付二', [...disputeRows('CH1', 100), ...disputeRows('CH3', 200).slice(1)]]], { bookSST: true }),
    writeWorkbook(at('充值.xlsx'), [['充值一', rechargeRows('RE1', 2500)], ['说明', [['这不是业务表'], ['说明文字', 12]]], ['充值二', rechargeRows('RE2', 800)]], { bookSST: true }),
    writeWorkbook(at('通道二（内联文字）.xlsx'), [['通道', channelRows('CH2', 1500)]], { bookSST: false }),
    writeWorkbook(at('混合.xlsx'), [['通道', channelRows('CH3', 700)], ['充值', rechargeRows('RE3', 900)]], { bookSST: true }),
    writeWorkbook(at('小文件.xlsx'), [['充值', rechargeRows('RE4', 5)]], { bookSST: true })
  ];
}

// 一套 Service：生产策略与随包资格清单，只注入 Windows 平台事实和可用内存。
//   availableBytes 决定能用到几线程的档位；null 表示没有准入对象，走原来的单线程方式。
//   memoryLimitBytes 覆盖单个线程的内存份额，用于触发“超过额度”；onWorker 在线程创建后立即调用。
function createFixture(dir, { availableBytes, memoryLimitBytes = null, onWorker = null }) {
  const dbPath = path.join(fs.mkdtempSync(path.join(dir, 'db-')), 'tool-data.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL');
  db.exec("CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT, updated_at TEXT DEFAULT (datetime('now')))");
  ensureVccFinancialOpTablesSupport(db, { autoUpgradeEmptyV1: true });
  const { createProductionMemoryPolicy, hasQualifiedVccProfile } = loadProductionMemoryProfiles({
    runtime: { platform: 'win32', arch: 'x64', versions: { electron: '36.9.5' } },
    sampleMemory: () => ({ availableBytes, sampledAt: Date.now() })
  });
  const governor = createResourceGovernor({
    budgets: { cpuSlots: 4, workerThreadSlots: 5, utilityProcessSlots: 1, ioHeavySlots: 2, memoryBytes: 4 * GIB },
    memoryAdmission: createProductionMemoryPolicy({ compatibilityMemoryBytes: 0, getGovernor: () => governor })
  });
  const unregisterGovernor = registerMemoryGovernor(governor);
  const admission = createVccImportAdmission({ governor, isActionQualified: hasQualifiedVccProfile });
  const running = new Set();
  const state = { peakWorkers: 0, entries: [], actions: [], admissions: [] };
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
      state.actions.push(options.workerData.action);
      running.add(worker);
      state.peakWorkers = Math.max(state.peakWorkers, running.size);
      worker.once('exit', () => running.delete(worker));
      onWorker?.(options.workerData.action, service);
      return worker;
    },
    importAdmissionProvider: availableBytes === null ? null : () => admission,
    operationDiagnosticLogger(event) {
      if (event.operation === ADMISSION_OPERATION) state.admissions.push([event.reason, event.profileId, event.threads]);
    }
  });
  return { db, service, governor, state, running,
    inspect: (files, onProgress) => service.inspectSelectedFiles(files, onProgress, null, MONTH),
    async close() {
      await admission.close();
      await service.terminate();
      unregisterGovernor();
      db.close();
    } };
}

// 与正式流程相同：先把原件登记为已归档，再经 Service 导入。
async function importPlan({ db, service }, plan, taskRunId) {
  const archive = createArchiveRepository(db);
  archive.ensureSchema();
  const resolved = resolveImportPlan(plan, {
    planId: plan.planId,
    targetMonth: MONTH,
    excludedSheetIds: plan.sources.filter((source) => source.status === 'unrecognized').map((source) => source.sourceId)
  });
  const files = buildMemberFiles(resolved);
  const batch = archive.createBatch({ moduleId: 'vcc-financial-op', moduleCode: 'VCCFINOP', moduleName: 'VCC',
    operationKey: taskRunId, taskKey: 'vccFinancialOp:import:apply', taskRunId, parentRunId: taskRunId,
    localDate: '2026-12-13', retentionUntil: '2027-02-11' }).batch;
  db.prepare('UPDATE archive_batches SET task_run_id = ?, task_key = ? WHERE id = ?').run(taskRunId, 'vccFinancialOp:import:apply', batch.id);
  for (const [index, file] of files.entries()) {
    const artifact = archive.addArtifact(batch.id, { artifactKey: `input:${index}`, direction: 'input', role: 'input',
      sourceOperation: 'vccFinancialOp:import:apply', originalName: file.fileName, sourcePath: file.filePath, metadata: handoffMetadata(file, taskRunId) });
    archive.startArtifactAttempt(artifact.id);
    archive.completeArtifact(artifact.id, { sha256: file.sha256, sizeBytes: file.sizeBytes, relativePath: `blobs/${file.sha256}`,
      fingerprint: { sizeBytes: file.sizeBytes, mtimeMs: 1, ctimeMs: 1, ino: '1' } });
    file.archiveArtifactId = artifact.id;
  }
  return service.importSelectedFiles({ targetMonth: MONTH, files }, null, {
    batchId: batch.id, batchNumber: batch.batchNumber, taskRunId, taskKey: 'vccFinancialOp:import:apply',
    moduleId: 'vcc-financial-op', parentRunId: taskRunId, operationKey: taskRunId
  }, { version: 2, taskRunId, files });
}

function digestRows(rows) {
  const hash = crypto.createHash('sha256');
  for (const row of rows) hash.update(JSON.stringify(row));
  return hash.digest('hex');
}

// 全部 VCC 业务表：行数与内容摘要（不含时间列）。
function businessTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'vcc_fin_op_%' ORDER BY name").all().map(({ name }) => {
    const columns = db.prepare(`PRAGMA table_info(${name})`).all().map((item) => item.name).filter((item) => !item.endsWith('_at'));
    const rows = db.prepare(`SELECT ${columns.map((item) => `"${item}"`).join(', ')} FROM ${name} ORDER BY rowid`).all();
    return [name, rows.length, digestRows(rows)];
  }).filter(([, rows]) => rows > 0);
}

// 有效行、拒付明细、匹配关系和回填记录的业务内容，不含随导入次数变化的自增标识。
function businessContent(db) {
  return [
    `SELECT source_type, idempotency_key, content_hash, hash_version, target_month, subject, stat_currency, signed_amount, sheet_name, source_row
      FROM vcc_fin_op_effective_rows ORDER BY source_type, idempotency_key`,
    `SELECT main_recon_id, target_month, subject, bill_date, settlement_currency, settlement_amount, received_amount, content_hash, sheet_name, source_row
      FROM vcc_fin_op_dispute_rows ORDER BY main_recon_id`,
    `SELECT matched.channel_order_no, matched.main_recon_id, dispute.main_recon_id AS dispute_key, matched.target_month, matched.sheet_name, matched.source_row
      FROM vcc_fin_op_channel_dispute_matches AS matched JOIN vcc_fin_op_dispute_rows AS dispute ON dispute.id = matched.dispute_row_id
      ORDER BY matched.channel_order_no`,
    `SELECT idempotency_key, field_name, original_value, corrected_value, origin, value_source, target_month, sheet_name, source_row
      FROM vcc_fin_op_channel_corrections ORDER BY idempotency_key, field_name`
  ].map((sql) => digestRows(db.prepare(sql).all()));
}

const countRows = (db, table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);

async function errorOf(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return { code: error.code, message: error.message, detailLines: error.detailLines };
  }
}

async function run() {
  console.log('==== VCC 财务OP按可用内存选档的预检与正式导入集成验证 ====');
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
    const originalPlan = await original.inspect(files);
    const expected = comparable(originalPlan);
    check(original.state.entries, ['worker-entry.js'], '没有准入对象时仍是一个线程');
    check(expected.physicalFiles.map((file) => file.fileName), files.map((file) => path.basename(file)), '样本全部被识别，顺序与选择一致');
    check(expected.sources.filter((source) => source.status === 'unrecognized').length, 1, '样本含未识别的工作表');
    check(expected.sources.filter((source) => source.disputeRowCount).map((source) => [source.sheetName, source.status, source.disputeRowCount]),
      [['拒付一', 'ready', 900], ['拒付二', 'ready', 300]], '两张拒付表逐行核对通过，跨表重复但内容相同的行不算冲突');

    for (const [availableBytes, profileId, threads] of [
      [8 * GIB, 'vcc-inspect-x4-v2', 4],
      [GIB + 300 * MIB, 'vcc-inspect-x2-v2', 2],
      [800 * MIB, 'vcc-inspect-x1-v2', 1]
    ]) {
      const fixture = open({ availableBytes });
      const progress = [];
      const plan = await fixture.inspect(files, (event) => progress.push(event));
      check(comparable(plan), expected, `${threads} 线程档与单线程的计划逐项一致`);
      check(fixture.state.admissions, [['admitted', profileId, threads]], `${threads} 线程档按可用内存选中`);
      check([fixture.state.actions.filter((action) => action === 'inspect-file').length, fixture.state.peakWorkers], [files.length, threads],
        `${threads} 线程档每个文件由一个线程打开，同时最多 ${threads} 个`);
      const total = (field) => expected.sources.reduce((sum, source) => sum + (source[field] || 0), 0);
      check([progress.at(-1).completedFiles, progress.at(-1).fileCount, progress.at(-1).rows, progress.at(-1).disputeRows],
        [files.length, files.length, total('meaningfulRows'), total('disputeRowCount')], `${threads} 线程档的进度合计等于实际行数，核对拒付明细的行数也是`);
      check([fixture.running.size, fixture.governor.snapshot().activeLeaseCount], [0, 0], `${threads} 线程档结束时线程已退出、额度已归还`);
      if (threads === 4) {
        // 没有另一个线程同时写库时，复核只重读文件；计划里的标识必须前后一致。
        check(await errorOf(fixture.service.validateImportPlan(plan)), null, '多线程得到的计划通过提交前复核');
      }
    }

    // 一个文件含多张表：空闲线程协助检查其余工作表，线程数按工作表数计算。
    const single = writeWorkbook(path.join(dir, '多表.xlsx'), [['通道一', channelRows('M1', 2500)], ['充值', rechargeRows('M2', 2000)],
      ['通道二', channelRows('M3', 2200)], ['通道三', channelRows('M4', 1800)]], { bookSST: true });
    const shared = open({ availableBytes: 8 * GIB });
    check(comparable(await shared.inspect([single])), comparable(await original.inspect([single])), '一个文件多张表：分给几个线程与单线程的计划逐项一致');
    check([shared.state.admissions.at(-1), shared.state.actions[0], shared.state.actions.includes('inspect-sheets')],
      [['admitted', 'vcc-inspect-x4-v2', 4], 'inspect-file', true], '一个文件多张表：按工作表数取得 4 线程档，并有线程协助');
    check([shared.running.size, shared.governor.snapshot().activeLeaseCount], [0, 0], '一个文件多张表：结束时线程已退出、额度已归还');

    // 两个文件各有一张拒付表，后一个文件里每 10 行有一行金额不同：哪个文件先检查完由线程快慢决定，列出的内容不能随之改变。
    const conflicting = [
      writeWorkbook(path.join(dir, '拒付甲.xlsx'), [['拒付', disputeRows('C', 1200)]], { bookSST: true }),
      writeWorkbook(path.join(dir, '拒付乙.xlsx'), [['拒付', disputeRows('C', 600, (index) => (index % 30 === 0 ? '0.5' : String(index + 1)))]], { bookSST: true })
    ];
    const conflictPlan = comparable(await original.inspect(conflicting));
    const [conflict] = conflictPlan.sources[1].diagnostics;
    check([conflictPlan.sources.map((source) => source.status), conflict.code, conflict.detailLines.length, conflict.detailLines.at(-1)],
      [['ready', 'invalid'], 'vcc-dispute-rows-invalid', 51, '另有 10 行未列出'], '同一主对账ID 在两个文件里金额不同：后一个文件的拒付表不能导入');
    check(conflict.detailLines[0], '第 2 行：主对账ID“拒付-C-0”与 拒付甲.xlsx / 拒付 第 2 行 相同，但主体、日期、币种或金额不一致', '写明首次出现在哪个文件的第几行');
    for (const availableBytes of [8 * GIB, GIB + 300 * MIB]) {
      const parallel = open({ availableBytes });
      check(comparable(await parallel.inspect(conflicting)), conflictPlan, '跨文件冲突：多线程与单线程列出的内容逐项一致');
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

    // ---- 正式导入 ----
    const recordsOf = (result) => result.records.map((record) => [record.sourceType, record.status, record.rawCount,
      record.insertedCount, record.skippedCount, record.formatErrorCount, record.conflictCount, record.preprocess ?? null]);
    const importedRecords = recordsOf(await importPlan(original, originalPlan, 'import-1'));
    const importedTables = businessTables(original.db);
    const importedContent = businessContent(original.db);
    check(importedRecords.map(([sourceType, status]) => [sourceType, status]),
      [[SOURCE_TYPES.DISPUTE, 'success_with_skips'], [SOURCE_TYPES.CHANNEL, 'success_with_skips'], [SOURCE_TYPES.RECHARGE, 'success']], '样本按原来的方式导入成功，先拒付后通道');
    const { matchedRowCount, backfilledRowCount } = importedRecords[1].at(-1);
    check([countRows(original.db, 'vcc_fin_op_dispute_rows'), countRows(original.db, 'vcc_fin_op_channel_dispute_matches') === matchedRowCount, matchedRowCount > 900, backfilledRowCount > 0],
      [1100, true, true, true], '样本含拒付明细、匹配关系与自动回填');
    check(original.db.prepare('SELECT DISTINCT value_source FROM vcc_fin_op_channel_corrections ORDER BY value_source').all().map((row) => row.value_source).filter((item) => item.includes('到账金额') || item.includes('清算金额')),
      ['本行·清算金额'], '到账金额都由本行清算金额补上');
    check(original.db.prepare(`SELECT COUNT(*) AS n FROM vcc_fin_op_channel_corrections AS correction
      JOIN vcc_fin_op_channel_dispute_matches AS matched ON matched.channel_order_no = correction.idempotency_key`).get().n > 0,
    true, '对应拒付明细的行同样从本行补');

    const admitted = open({ availableBytes: 8 * GIB });
    check(recordsOf(await importPlan(admitted, await admitted.inspect(files), 'import-1')), importedRecords, '取得档位后导入，各原表的行数统计一致');
    check(businessTables(admitted.db), importedTables, '取得档位后导入，全部业务表内容一致');
    check(admitted.state.admissions.at(-1), ['admitted', 'vcc-import-x1-v2', 1], '正式导入使用单线程档');
    check([admitted.running.size, admitted.governor.snapshot().activeLeaseCount], [0, 0], '导入结束后线程已退出、额度已归还');

    const limitedPlan = await limited.inspect(files);
    const limitError = await errorOf(importPlan(limited, limitedPlan, 'import-1'));
    check([limitError.code, limitError.message.includes('超过后台线程的额度')], ['EXECUTION_MEMORY_LIMIT_EXCEEDED', true], '读取途中超过额度时停止导入并说明原因');
    check(['vcc_fin_op_effective_rows', 'vcc_fin_op_dispute_rows', 'vcc_fin_op_channel_dispute_matches', 'vcc_fin_op_channel_corrections'].map((table) => countRows(limited.db, table)),
      [0, 0, 0, 0], '停止后没有写入有效数据、拒付明细、匹配关系和回填记录');
    check(limited.db.prepare('SELECT status FROM vcc_fin_op_import_batches').all().map((row) => row.status), ['failed'], '停止的批次记为失败');
    check(recordsOf(await importPlan(limited, limitedPlan, 'import-2')), importedRecords, '重新导入改用原来的方式，行数统计一致');
    check(businessContent(limited.db), importedContent, '重新导入后的业务内容与一次成功时一致');
    check(limited.state.admissions.slice(-2).map(([reason]) => reason), ['admitted', 'limit-exceeded'], '日志写明正式导入改用原因');

    let stopping = null;
    const stopped = open({ availableBytes: 8 * GIB, onWorker(action, service) {
      if (action === 'import') stopping = Promise.resolve().then(() => service.cancelActiveTask());
    } });
    check((await errorOf(importPlan(stopped, await stopped.inspect(files), 'import-1')) || {}).code, 'vcc-import-cancelled', '正式导入中途取消');
    check(await stopping, { status: 'cancelled', forced: false }, '取消导入后线程自行退出，没有强制结束');
    check([countRows(stopped.db, 'vcc_fin_op_effective_rows') + countRows(stopped.db, 'vcc_fin_op_dispute_rows'), stopped.running.size, stopped.governor.snapshot().activeLeaseCount], [0, 0, 0],
      '取消后没有写入有效数据，线程已退出、额度已归还');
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
