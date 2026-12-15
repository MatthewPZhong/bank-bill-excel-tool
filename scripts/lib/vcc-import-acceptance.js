'use strict';
// VCC 财务OP 导入内存档位的验收场景与判定，只供 scripts/verify-vcc-import-memory-profiles.js 及其单测使用。
//   一个进程只跑一个场景，进程内存峰值才不会混在一起；数据库和共享字符串的临时文件都放在本场景自己的目录，结束后删除。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const v8 = require('node:v8');
const { Worker } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '../..');
const load = (name) => require(path.join(ROOT, 'src', name));
const { createMemorySampler } = load('main-process/background-execution/memory-telemetry');
const { createPlatformResourceEnvelope } = load('main-process/background-execution/resource-budget');
const { createResourceGovernor } = load('main-process/background-execution/resource-governor');
const { createExperimentalMemoryPolicy } = load('main-process/execution-descriptors/memory-profiles');
const { vccMemoryProfile } = load('main-process/execution-descriptors/vcc-memory-profiles');
const { createVccImportAdmission } = load('main-process/vcc-financial-op-import-admission');
const { ADMISSION_OPERATION } = load('main-process/vcc-financial-op-diagnostics');
const { PERFORMANCE_OPERATION } = load('backend/vcc-financial-op/import-metrics');
const { SOURCE_LABELS, SOURCE_TYPES } = load('backend/vcc-financial-op/definitions');

const ADMISSION_WAIT_MS = 5000;
// 取消后最迟多久应当停下。
const CANCEL_LIMIT_MS = 10000;
const TASK_RUN_ID = 'vcc-import-acceptance';
const TASK_KEY = 'vccFinancialOp:import:apply';
const RANDOM_KEYS = new Set(['planId', 'sourceId', 'physicalFileId']);

// 被验收的业务代码。root 缺省为本仓库；与旧版本对照时换成旧版本的源码目录，业务代码全部取自那里，只有计时、摘要和判定用本仓库的。
//   旧版本的业务口径必须与本仓库相同：v3.2.28 及以前没有拒付明细，通道的主体和空值处理不同，不能用来对照；
//   口径后来又有过修正的，差异见 changes/v3.2.29/perf/vcc-finop-import-speed/windows-acceptance.md。
function loadApplication(root = ROOT) {
  const from = (name) => require(path.join(root, 'src', name));
  return {
    assetsDir: path.join(root, 'assets'),
    ...from('main-process/vcc-financial-op-service'),
    ...from('backend/vcc-financial-op/import-handoff'),
    ...from('backend/vcc-financial-op/workbook-import-plan'),
    ...from('backend/database/archive-repository'),
    ...from('backend/vcc-financial-op-db/migrations')
  };
}

// 随机标识换成按出现顺序的编号，再取摘要；引用关系错位仍会暴露。
function planDigest(plan) {
  const ids = new Map();
  return crypto.createHash('sha256').update(JSON.stringify(plan, (key, value) => {
    if (!RANDOM_KEYS.has(key) || typeof value !== 'string') return value;
    if (!ids.has(value)) ids.set(value, `id-${ids.size + 1}`);
    return ids.get(value);
  })).digest('hex');
}

// 全部 VCC 业务表的内容摘要，不含时间列。
function businessTablesDigest(db) {
  const digest = crypto.createHash('sha256');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'vcc_fin_op_%' ORDER BY name").all();
  for (const { name } of tables) {
    const columns = db.prepare(`PRAGMA table_info(${name})`).all().map((item) => `"${item.name}"`).filter((item) => !item.endsWith('_at"'));
    digest.update(`${name}\n`);
    for (const row of db.prepare(`SELECT ${columns.join(', ')} FROM ${name} ORDER BY rowid`).iterate()) digest.update(`${JSON.stringify(row)}\n`);
  }
  return digest.digest('hex');
}

function watchMemory() {
  const state = { baseRssBytes: process.memoryUsage.rss(), peakRssBytes: 0, availableAtStartBytes: os.freemem(), minAvailableBytes: Number.MAX_SAFE_INTEGER };
  const sample = () => {
    state.peakRssBytes = Math.max(state.peakRssBytes, process.memoryUsage.rss());
    state.minAvailableBytes = Math.min(state.minAvailableBytes, os.freemem());
  };
  sample();
  const timer = setInterval(sample, 100);
  return () => { clearInterval(timer); sample(); return state; };
}

function openDatabase(directory, application) {
  const dbPath = path.join(directory, 'tool-data.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL');
  db.exec("CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT, updated_at TEXT DEFAULT (datetime('now')))");
  application.ensureVccFinancialOpTablesSupport(db, { autoUpgradeEmptyV1: true });
  return { db, dbPath };
}

// profileId 为空时不提供准入对象，走原来的单线程方式。
function createHarness(directory, { profileId, realMemory, application }, onAdmission) {
  const database = openDatabase(directory, application);
  const target = profileId && vccMemoryProfile(profileId);
  const neededBytes = target ? target.phaseMemoryBytes + target.systemReserveBytes : 0;
  const sampler = createMemorySampler();
  const governor = createResourceGovernor({
    budgets: createPlatformResourceEnvelope().hardBudgets,
    memoryAdmission: createExperimentalMemoryPolicy({
      // 把可用内存压到目标档位刚好够用，线程更多的档位就选不上；真实可用内存不够时照实申请不到。
      sampleMemory: () => {
        const sample = sampler();
        return { availableBytes: realMemory ? Math.min(sample.availableBytes, neededBytes) : neededBytes, sampledAt: sample.sampledAt };
      }
    })
  });
  const admission = createVccImportAdmission({ governor, isActionQualified: () => true, maxWaitMs: ADMISSION_WAIT_MS });
  const measured = [];
  const service = application.createVccFinancialOpService({
    database,
    assetsDir: application.assetsDir,
    // 试跑脚本（realMemory 为 false）时不检查系统可用内存，其余与生产相同。
    workerFactory(filename, options) {
      const { payload } = options.workerData;
      const memoryLimits = !realMemory && payload.memoryLimits ? { ...payload.memoryLimits, systemReserveBytes: 0 } : payload.memoryLimits;
      return new Worker(filename, { ...options, workerData: { ...options.workerData, payload: { ...payload, memoryLimits } } });
    },
    importAdmissionProvider: target ? () => admission : null,
    operationDiagnosticLogger(event) {
      if (event.operation === PERFORMANCE_OPERATION) measured.push(event);
      else if (event.operation === ADMISSION_OPERATION && target) onAdmission(event, service);
    }
  });
  return { ...database, application, service, governor, measured,
    async close() {
      await admission.close();
      await service.terminate();
      database.db.close();
      return governor.snapshot().activeLeaseCount;
    } };
}

// 与正式流程相同：原件先登记为已存档，再经 Service 导入。文件夹里有通道明细、没有拒付明细时，按用户勾选了「本月无拒付明细」处理。
function runImport({ application, db, service }, plan, month, onProgress) {
  const { buildMemberFiles, createArchiveRepository, handoffMetadata, resolveImportPlan } = application;
  const archive = createArchiveRepository(db);
  archive.ensureSchema();
  const has = (sourceType) => plan.sources.some((source) => source.sourceType === sourceType);
  const noDisputeDeclared = has(SOURCE_TYPES.CHANNEL) && !has(SOURCE_TYPES.DISPUTE);
  const files = buildMemberFiles(resolveImportPlan(plan, {
    planId: plan.planId,
    targetMonth: month,
    excludedSheetIds: plan.sources.filter((source) => source.status === 'unrecognized').map((source) => source.sourceId),
    noDisputeDeclared
  }));
  const batch = archive.createBatch({ moduleId: 'vcc-financial-op', moduleCode: 'VCCFINOP', moduleName: 'VCC', operationKey: TASK_RUN_ID,
    taskKey: TASK_KEY, taskRunId: TASK_RUN_ID, parentRunId: TASK_RUN_ID, localDate: `${month}-01`, retentionUntil: '2099-12-31' }).batch;
  db.prepare('UPDATE archive_batches SET task_run_id = ?, task_key = ? WHERE id = ?').run(TASK_RUN_ID, TASK_KEY, batch.id);
  for (const [index, file] of files.entries()) {
    const artifact = archive.addArtifact(batch.id, { artifactKey: `input:${index}`, direction: 'input', role: 'input', sourceOperation: TASK_KEY,
      originalName: file.fileName, sourcePath: file.filePath, metadata: handoffMetadata(file, TASK_RUN_ID) });
    archive.startArtifactAttempt(artifact.id);
    archive.completeArtifact(artifact.id, { sha256: file.sha256, sizeBytes: file.sizeBytes, relativePath: `blobs/${file.sha256}`,
      fingerprint: { sizeBytes: file.sizeBytes, mtimeMs: 1, ctimeMs: 1, ino: '1' } });
    file.archiveArtifactId = artifact.id;
  }
  return service.importSelectedFiles({ targetMonth: month, files, noDisputeDeclared }, onProgress, {
    batchId: batch.id, batchNumber: batch.batchNumber, taskRunId: TASK_RUN_ID, taskKey: TASK_KEY,
    moduleId: 'vcc-financial-op', parentRunId: TASK_RUN_ID, operationKey: TASK_RUN_ID
  }, { version: 2, taskRunId: TASK_RUN_ID, files });
}

// options：{ action: 'inspect' | 'cancel' | 'import', profileId, files, month, realMemory, planPath, cancelAfterMs, baselineRoot }
//   baselineRoot 为旧版本的源码目录，只用于没有档位的场景。
//   返回值只含数量、耗时、内存与摘要；只有 message（出错说明）可能带文件名，只在窗口里显示，不写进结果文件。
async function runScenario({ action, profileId = null, files, month, realMemory = true, planPath, cancelAfterMs = 0, baselineRoot }, onProgress = null) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'database-'));
  const admissions = [];
  const harness = createHarness(directory, { profileId, realMemory, application: loadApplication(baselineRoot) }, (event, service) => {
    admissions.push({ reason: event.reason, profileId: event.profileId, threads: event.threads });
    // 没有取得目标档位时不必再按原来的方式跑一遍。
    if (event.reason !== 'admitted') setImmediate(() => { service.cancelActiveTask().catch(() => {}); });
  });
  const stopWatching = watchMemory();
  const report = { action, profileId, baseline: Boolean(baselineRoot), realMemory, status: 'completed' };
  let cancellation = null;
  const started = performance.now();
  try {
    if (action === 'import') {
      const result = await runImport(harness, v8.deserialize(fs.readFileSync(planPath)), month, onProgress);
      report.elapsedMs = Math.round(performance.now() - started);
      report.rows = result.records.reduce((sum, record) => sum + (record.rawCount || 0), 0);
      report.records = result.records.map((record) => ({ sourceType: record.sourceType, status: record.status, rawCount: record.rawCount || 0,
        insertedCount: record.insertedCount || 0, anomalyCount: record.anomalyCount || 0, backfilledRowCount: record.preprocess?.backfilledRowCount || 0 }));
    } else {
      const timer = action === 'cancel' ? setTimeout(() => {
        const from = performance.now();
        cancellation = harness.service.cancelActiveTask().then((outcome) => ({ status: outcome.status, elapsedMs: Math.round(performance.now() - from) }));
      }, cancelAfterMs) : null;
      try {
        const plan = await harness.service.inspectSelectedFiles(files, onProgress, null, month);
        report.elapsedMs = Math.round(performance.now() - started);
        report.rows = plan.sources.reduce((sum, source) => sum + (source.meaningfulRows || 0), 0);
        report.digest = planDigest(plan);
        if (planPath && action === 'inspect') fs.writeFileSync(planPath, v8.serialize(plan));
        report.files = plan.physicalFiles.map((file) => ({ sizeBytes: file.sizeBytes, sheetCount: file.sheetCount,
          rows: plan.sources.filter((source) => source.physicalFileId === file.physicalFileId).reduce((sum, source) => sum + (source.meaningfulRows || 0), 0) }));
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  } catch (error) {
    report.elapsedMs = Math.round(performance.now() - started);
    report.status = cancellation ? 'cancelled' : admissions.some((item) => item.reason !== 'admitted') ? 'not-admitted' : 'failed';
    report.code = error.code || null;
    if (report.status === 'failed') report.message = error.message;
  }
  if (cancellation) report.cancellation = await cancellation;
  report.memory = stopWatching();
  report.admissions = admissions;
  // 预检线程池的最后一条是整批合计；前面每个线程各一条，用来看各线程忙了多久、慢在哪一步。
  const total = harness.measured.at(-1);
  if (total) report.performance = { stageMs: total.stageMs, sharedStrings: total.sharedStrings, peakIsolateBytes: total.peakIsolateBytes };
  if (harness.measured.length > 1) {
    report.threads = harness.measured.slice(0, -1).map((item) => ({ action: item.action, totalMs: item.totalMs, stageMs: item.stageMs,
      sheets: item.sheets, rows: item.rows, peakIsolateBytes: item.peakIsolateBytes }));
  }
  if (action === 'import' && report.status === 'completed') report.digest = businessTablesDigest(harness.db);
  report.unreleasedLeases = await harness.close();
  // 删不掉（例如被安全软件占用）时不中断，按残留文件计入结论。
  try { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (_error) { /* 见下一行 */ }
  // 本进程的临时目录由验收脚本单独指定，跑完应当是空的。
  report.leftoverTemporaryItems = fs.readdirSync(os.tmpdir()).length;
  report.runtime = { node: process.versions.node, electron: process.versions.electron || null };
  return report;
}

const MIB = 1024 ** 2;
const mebibytes = (value) => `${Math.round(value / MIB)} MB`;
const INSPECT_THREADS = { 'vcc-inspect-x1-v2': 1, 'vcc-inspect-x2-v2': 2, 'vcc-inspect-x4-v2': 4 };
const IMPORTED_STATUSES = new Set(['success', 'success_with_skips', 'all_skipped']);
// 没有取得档位的原因。其余原因码（如读不到可用内存）在实机上不该出现，原样给出便于排查。
const NOT_ADMITTED_REASONS = { 'wait-timeout': '可用内存不够', 'budget-unavailable': '本机内存总量不够', 'limit-exceeded': '线程内存超过档位额度' };

const sourceNames = (types) => types.map((type) => SOURCE_LABELS[type] || type).join('、');
// 几份导入结果里出现过的原表类型
const sourceTypesOf = (...recordLists) => [...new Set(recordLists.flatMap((records) => (records || []).map((record) => record.sourceType)))];

// 导入结果能不能拿来对照：要有导入记录、都导入成功，并含有对照各方出现过的每一类原表。摘要取自业务表，与导入记录分开得出：
//   两边都没写入、或都少了同一类时摘要也会一致，不能据此算通过。返回缺的部分，齐全时返回空字符串。
function importGap(records, expectedTypes) {
  const list = records || [];
  if (!list.length) return '没有导入记录';
  const failed = list.filter((record) => !IMPORTED_STATUSES.has(record.status));
  if (failed.length) return `没有导入成功：${sourceNames(failed.map((record) => record.sourceType))}`;
  const missing = expectedTypes.filter((type) => !list.some((record) => record.sourceType === type));
  return missing.length ? `缺少导入记录：${sourceNames(missing)}` : '';
}

function describeNotAdmitted(report) {
  const reason = report.admissions.at(-1)?.reason;
  return reason && reason !== 'admitted' ? NOT_ADMITTED_REASONS[reason] || reason : '取消时仍在等待';
}

// 一个档位的全部场景 → 结论。baselines 是原来的单线程方式在同一批文件上的结果。
function judgeProfile(profileId, reports, baselines) {
  const profile = vccMemoryProfile(profileId);
  const problems = [];
  const uncovered = [];
  const main = reports.find((item) => item.profileId === profileId && item.action !== 'cancel');
  const cancel = reports.find((item) => item.profileId === profileId && item.action === 'cancel');
  if (!main) {
    const threads = INSPECT_THREADS[profileId];
    uncovered.push(baselines.some((item) => item.status !== 'completed') ? '没有运行：原来的单线程方式没有完成'
      : threads > 1 ? `没有运行：需要至少 ${threads} 张工作表和 ${threads + 2} 个逻辑核心` : '没有运行');
  }
  for (const report of [main, cancel].filter(Boolean)) {
    const label = report.action === 'cancel' ? '取消：' : '';
    if (report.status === 'crashed') {
      problems.push(`${label}验收进程异常退出（${report.exitStatus}）`);
      continue;
    }
    const admitted = report.admissions.find((item) => item.reason === 'admitted');
    const overLimit = report.admissions.some((item) => item.reason === 'limit-exceeded');
    if (!overLimit && (report.status === 'not-admitted' || (report.status === 'cancelled' && !admitted))) {
      uncovered.push(`${label}没有取得档位：${describeNotAdmitted(report)}，开始时可用内存 ${mebibytes(report.memory.availableAtStartBytes)}，需要 ${mebibytes(profile.phaseMemoryBytes + profile.systemReserveBytes)}`);
      continue;
    }
    if (overLimit) problems.push(`${label}线程内存超过档位额度`);
    else if (report.status === 'failed') problems.push(`${label}运行失败：${report.code || '原因见运行窗口'}`);
    else if (admitted?.profileId !== profileId) problems.push(`${label}实际使用的档位是 ${admitted?.profileId || '无'}`);
    if (report.unreleasedLeases !== 0) problems.push(`${label}结束后内存额度没有归还`);
    if (report.leftoverTemporaryItems !== 0) problems.push(`${label}结束后残留临时文件 ${report.leftoverTemporaryItems} 个`);
    if (report.realMemory && report.memory.minAvailableBytes < profile.systemReserveBytes) {
      problems.push(`${label}运行期间系统可用内存最低 ${mebibytes(report.memory.minAvailableBytes)}，低于余量 ${mebibytes(profile.systemReserveBytes)}`);
    }
    const growth = report.memory.peakRssBytes - report.memory.baseRssBytes;
    if (growth > profile.phaseMemoryBytes) problems.push(`${label}进程内存增加 ${mebibytes(growth)}，超过档位额度 ${mebibytes(profile.phaseMemoryBytes)}`);
    // 合计没有超过，也可能是一个线程超出自己的份额、其他线程用得少。
    const threadLimit = profile.phaseMemoryBytes / (INSPECT_THREADS[profileId] || 1);
    const threadPeak = report.performance?.peakIsolateBytes;
    if (threadPeak > threadLimit) problems.push(`${label}单个线程内存最高 ${mebibytes(threadPeak)}，超过每个线程的份额 ${mebibytes(threadLimit)}`);
    else if (report.status === 'completed' && !(threadPeak > 0)) uncovered.push(`${label}没有取得单个线程的内存峰值`);
  }
  if (main?.status === 'completed') {
    const baseline = baselines.find((item) => item.action === main.action);
    if (baseline?.status !== 'completed') uncovered.push('原来的单线程方式没有完成，无法对照结果');
    else if (baseline.digest !== main.digest) problems.push('结果与原来的单线程方式不一致');
    if (main.action === 'import') {
      const compared = baseline?.status === 'completed';
      const expected = sourceTypesOf(main.records, compared ? baseline.records : []);
      const gap = importGap(main.records, expected);
      if (gap) uncovered.push(`${gap}，写入部分没有验收到`);
      const baselineGap = compared ? importGap(baseline.records, expected) : '';
      if (baselineGap) uncovered.push(`原来的单线程方式${baselineGap}，无法对照写入结果`);
    }
  }
  if (cancel?.status === 'completed') uncovered.push('取消：文件太小，取消前已经完成');
  else if (cancel?.status === 'cancelled' && (cancel.cancellation.status !== 'cancelled' || cancel.cancellation.elapsedMs > CANCEL_LIMIT_MS)) {
    problems.push(`取消没有及时生效（${cancel.cancellation.status}，${cancel.cancellation.elapsedMs} 毫秒）`);
  }
  return { profileId, policyDigest: profile.policyDigest, verdict: problems.length ? 'FAIL' : uncovered.length ? 'NOT_COVERED' : 'PASS',
    notes: [...problems, ...uncovered] };
}

function judge(profileIds, reports) {
  const current = reports.filter((item) => !item.baseline);
  const baselines = current.filter((item) => item.profileId === null);
  return profileIds.map((profileId) => judgeProfile(profileId, current, baselines));
}

// 同一批文件：新代码按单线程方式得到的结果，与旧版本逐项对照。没有跑旧版本时返回空数组。
function compareWithBaseline(reports) {
  return reports.filter((item) => item.baseline).map((previous) => {
    const current = reports.find((item) => !item.baseline && item.profileId === null && item.action === previous.action);
    const finished = previous.status === 'completed' && current?.status === 'completed';
    const expected = finished ? sourceTypesOf(previous.records, current.records) : [];
    const covered = previous.action !== 'import' || (finished && !importGap(previous.records, expected) && !importGap(current.records, expected));
    return { action: previous.action, verdict: !finished || !covered ? 'NOT_COVERED' : previous.digest === current.digest ? 'PASS' : 'FAIL',
      elapsedMs: current?.elapsedMs ?? null, baselineElapsedMs: previous.elapsedMs ?? null };
  });
}

// 整批结论。comparing 表示本次要求与旧版本对照：对照没有跑完之前，整体不算通过；profilesPassed 只看内存档位。
function conclude(profileIds, reports, { realMemory, comparing }) {
  const verdicts = judge(profileIds, reports);
  const comparison = compareWithBaseline(reports);
  const expected = comparing ? new Set(reports.filter((item) => !item.baseline && item.profileId === null).map((item) => item.action)).size : 0;
  const comparisonFinished = comparison.length === expected;
  const allPassed = (items) => items.every((item) => item.verdict === 'PASS');
  const profilesPassed = realMemory && allPassed(verdicts);
  return { verdicts, comparison, comparisonFinished, profilesPassed, passed: profilesPassed && comparisonFinished && allPassed(comparison) };
}

module.exports = { INSPECT_THREADS, compareWithBaseline, conclude, describeNotAdmitted, judge, runScenario };
