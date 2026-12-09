'use strict';

// v3.2.26 平盘对账数据处理后端清空后的升级兼容（spec D2 / D3 / D6，🔴 资金红线：启动时删除用户数据目录下的平盘文件、
//   改写遗留批次与 Task Run 状态、丢弃无法重放的终态通知、放宽到期清理的收口凭证）。
//   夹具按 v3.2.25 及更早版本的用户数据形态准备：平盘侧库及附属文件、导入暂存目录、主库三个侧库设置键、
//   current_module 停在平盘、平盘存档批次（POSITION 已结束、POSITIONLINK 已到期且没有收口凭证、异常退出时仍在进行中）、
//   遗留 outbox 通知（可重放的 operation 终态、Task Run 不存在的终态、源文件仍在暂存目录里的建批次通知）、
//   一条含受管源（平盘导入暂存文件）的待完成删除任务，以及保留模块的批次作对照；随后以真实 Main + Preload + Renderer 启动两次。
// 断言：启动完成并停在平盘模块（模块未下线）；没有平盘 IPC 与 preload 命名空间；侧库、暂存目录与设置键已清，其他模块的
//   run-data 不动；平盘批次在列表、搜索、统计、按附件编号打开中不可见而对照批次可见；进行中批次标为中断；outbox 清空；
//   到期的平盘批次被清理、未到期的保留；删除任务完成；第二次启动结果相同。
// 平盘模板用户版本的导入与取用见 template-resources-versions.js。不代表 Windows 安装包或真实用户数据验收。
// 用法：node scripts/integration/position-backend-reset-upgrade-compat.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const PREFIX = 'POSITION_BACKEND_RESET_UPGRADE_RESULT=';
const POSITION_MODULE_ID = 'position-reconciliation-process';
const POSITION = { moduleId: POSITION_MODULE_ID, moduleCode: 'POSITION', moduleName: '平盘对账数据处理' };
const POSITION_SETTINGS = {
  position_reconciliation_side_db_checkpoint_v1: JSON.stringify({ generation: 7, token: 'checkpoint-token' }),
  position_reconciliation_side_db_pending_v1: JSON.stringify({ operationToken: 'position-pending-token' }),
  position_reconciliation_side_db_bootstrap_v1: JSON.stringify({ instanceId: 'side-db-instance' })
};
const RETENTION_BY_MODULE = JSON.stringify({ [POSITION_MODULE_ID]: 30, 'statement-generator': 60 });
const ENABLED_MODULES = ['statement-generator', POSITION_MODULE_ID, 'vcc-op-calc'];

function listFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

// 真实路径用原生 realpath，与被测代码的 fs.promises.realpath 一致：Windows 上 fs.realpathSync 保留 8.3 短名（如 RUNNER~1），登记的身份会对不上。
function identityOf(directory) {
  const stat = fs.statSync(directory, { bigint: true });
  return { rootDir: directory, realPath: fs.realpathSync.native(directory), dev: String(stat.dev), ino: String(stat.ino) };
}

function operationOwner(taskRunId, taskKey = 'position-reconciliation:mappings:save') {
  return { version: 1, kind: 'operation', operationContext: {
    taskRunId, taskKey, moduleId: POSITION_MODULE_ID, parentRunId: `${taskRunId}-parent`, operationKey: `position:${taskRunId}`
  } };
}

// 旧版留下的待完成删除任务：批次元数据已删，受管源（导入暂存里的来源文件）尚未清理。
function createLeftoverDeleteJob({ repository, archiveRoot, stagingRoot }) {
  const stagedPath = path.join(stagingRoot, 'delete-job', '1', '来源链接表.xlsx');
  fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
  fs.writeFileSync(stagedPath, '待清理的平盘来源暂存');
  const stat = fs.statSync(stagedPath, { bigint: true });
  const digest = crypto.createHash('sha256').update(fs.readFileSync(stagedPath)).digest('hex');
  const batch = repository.createBatch({ ...POSITION, operationKey: 'position-delete-job-batch', localDate: '2026-11-20',
    retentionUntil: '2027-11-20' }).batch;
  const sourceSnapshot = { sizeBytes: Number(stat.size), mtimeMs: Number(stat.mtimeMs), ctimeMs: Number(stat.ctimeMs), ino: String(stat.ino) };
  const artifact = repository.addArtifact(batch.id, {
    artifactKey: 'position-delete-job-source', direction: 'input', role: 'source-file',
    sourceOperation: 'position-reconciliation:source:prepare-import', originalName: '来源链接表.xlsx', sourcePath: stagedPath,
    metadata: { sourceSnapshot, expectedSha256: digest, expectedSizeBytes: Number(stat.size) }
  });
  const managedRootIdentity = identityOf(stagingRoot);
  const managedRelativePath = 'delete-job/1/来源链接表.xlsx';
  const target = {
    sourceArtifactId: artifact.id, managedRootIdentity, managedRelativePath,
    sourceOwnerProof: { moduleId: batch.moduleId, batchId: batch.id, artifactId: artifact.id, sourcePath: stagedPath,
      sourceOperation: artifact.sourceOperation, sourceSnapshot, expectedSha256: digest, expectedSizeBytes: Number(stat.size) },
    expectedIdentity: { ...sourceSnapshot, exists: true, dev: String(stat.dev), sha256: digest, parents: [] }
  };
  const plan = {
    version: 2, deletionId: crypto.randomUUID(), archiveInstanceId: repository.getOrCreateArchiveInstanceId(),
    batchId: batch.id, batchNumber: batch.batchNumber, localDate: batch.localDate, moduleId: batch.moduleId,
    origin: 'manual', sourcePolicy: 'managed-only', rootIdentity: identityOf(archiveRoot),
    batchRevision: batch.updatedAt, createdAt: new Date().toISOString(),
    items: [{ itemId: 'position-staged-source', kind: 'owned-temp', state: 'pending', ...target }]
  };
  const deleted = repository.deleteBatch(batch.id, { deletePlan: plan, managedSourceTargets: [target] });
  assert.ok(deleted && deleted.cleanupJob && deleted.cleanupJob.id, '夹具应留下一条含受管源的待完成删除任务');
  return { cleanupJobId: deleted.cleanupJob.id, stagedPath, batchId: batch.id };
}

async function createLeftoverArchive({ rawDb, userData, storageRoot, temp, stagingRoot }) {
  const { createArchiveService } = require('../../src/main-process/archive-center/archive-service');
  const { createArchiveOutboxStore } = require('../../src/main-process/archive-center/outbox-store');
  const { createArchiveControllerWithRoutes } = require('../../tests/helpers/archive-terminal-routes');
  const archiveRoot = path.join(storageRoot, '存档中心');
  const service = createArchiveService({ database: rawDb, rootDir: archiveRoot });
  await service.initialize({ deferStartupRecovery: true, startBackgroundMaterialization: false });
  const outboxStore = createArchiveOutboxStore(path.join(userData, 'run-data', 'archive-center', 'outbox'));
  const controller = createArchiveControllerWithRoutes({ service, outboxStore,
    database: { getSetting: () => null, setSetting() {} }, logWarning() {} });
  const createFileBatch = async (scope, name, sourceOperation, body) => {
    const filePath = path.join(temp, name);
    fs.writeFileSync(filePath, body);
    const created = await controller.sink.createBatch({ ...scope, sourceOperation, files: [{ filePath, role: 'output' }] });
    assert.ok(Number.isSafeInteger(created.batchId) && !created.archiveFailed, JSON.stringify(created));
    return created;
  };
  // ① 已结束、未到期的平盘批次：升级后隐藏，记录与文件保留。
  const done = await createFileBatch(POSITION, '平盘资金性质校验结果.xlsx', 'position-reconciliation:run:export', '升级前导出的平盘结果');
  // ② 已结束、已到期的平盘链接批次（旧版 sink 建批，没有收口凭证）：进入存档中心时照常到期清理。
  const expired = await createFileBatch({ ...POSITION, moduleCode: 'POSITIONLINK' }, '平盘链接原始表.xlsx',
    'position-reconciliation:source:export', '升级前导出的平盘链接原始表');
  rawDb.prepare('UPDATE archive_batches SET retention_until = ? WHERE id = ?').run('2020-01-01', expired.batchId);
  // ③ 对照：保留模块的批次，一条未到期（必须可见）、一条已到期（与平盘同一轮清理）。
  const retained = await createFileBatch({ moduleId: 'new-account', moduleCode: 'NEW', moduleName: '新开账户余额账单生成' },
    '新开账户余额账单.xlsx', 'new-account:generate', '保留模块的历史输出');
  // ④ 异常退出时仍在进行中的平盘批次。
  const reserved = await service.reserveTaskBatch({ ...POSITION, operationKey: 'position-leftover-running',
    taskKey: 'position-reconciliation:bank:apply-import', taskRunId: 'position-leftover-running-run' });
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  // ⑤ 遗留 outbox：可重放的 operation 终态通知（Task Run 已登记、尚未写终态）。
  const begun = await service.beginTaskRun({ taskRunId: 'position-leftover-operation', taskKey: 'position-reconciliation:mappings:save',
    moduleId: POSITION_MODULE_ID, parentRunId: 'position-leftover-operation-parent', operationKey: 'position:position-leftover-operation' });
  assert.equal(begun.ok, true, JSON.stringify(begun));
  const started = await service.markTaskRunStarted('position-leftover-operation');
  assert.equal(started.ok, true, JSON.stringify(started));
  controller.persistTaskTerminalIntent({ owner: operationOwner('position-leftover-operation'),
    sourceOperation: 'position-reconciliation:mappings:save',
    terminalOutcome: { taskStatus: 'succeeded', metadata: {},
      afterTerminal: { route: 'position-reconciliation', operationToken: 'position-leftover-operation' } } });
  // ⑥ 遗留 outbox：file-batch owner 指向已不存在的批次，无法重放。
  controller.persistTaskTerminalIntent({
    owner: { version: 1, kind: 'file-batch', batchContext: { batchId: 987654, batchNumber: '2026-11-01-POSITION-099',
      taskRunId: 'position-leftover-missing-batch', taskKey: 'position-reconciliation:run:export', moduleId: POSITION_MODULE_ID,
      parentRunId: 'position-leftover-missing-parent', operationKey: 'position:position-leftover-missing-batch' } },
    sourceOperation: 'position-reconciliation:run:export',
    terminalOutcome: { taskStatus: 'succeeded', metadata: {},
      afterTerminal: { route: 'position-reconciliation', operationToken: 'position-leftover-missing-batch' } } });
  // ⑦ 遗留 outbox：建批次通知，源文件还在导入暂存目录里（启动清理必须排在重放之后）。
  const stagedSource = path.join(stagingRoot, 'bank-job', '平盘银行流水.xlsx');
  fs.mkdirSync(path.dirname(stagedSource), { recursive: true });
  fs.writeFileSync(stagedSource, '升级前导入、尚未归档的平盘银行流水');
  const failing = Object.create(service);
  failing.createBatch = async () => ({ ok: false, message: '模拟旧版归档未完成即退出' });
  const failingController = createArchiveControllerWithRoutes({ service: failing, outboxStore,
    database: { getSetting: () => null, setSetting() {} }, logWarning() {} });
  const queued = await failingController.sink.createBatch({ ...POSITION, sourceOperation: 'position-reconciliation:bank:apply-import',
    metadata: { positionOperationToken: 'position-leftover-create' }, files: [{ filePath: stagedSource, role: 'input' }] });
  assert.match(String(queued.batchId), /^outbox:/, JSON.stringify(queued));
  assert.equal(outboxStore.list().length, 3, '夹具应留下三条平盘 outbox 通知');
  const deleteJob = createLeftoverDeleteJob({ repository: service.repository, archiveRoot, stagingRoot });
  // 附件编号即 artifact id；新版控制器已不展示平盘批次，直接从仓储取。
  const doneArtifacts = service.repository.listArtifacts(done.batchId);
  assert.equal(await controller.getBatch(done.batchNumber).then((detail) => detail && detail.status), 'failed', '新版控制器按批次号取平盘批次按不存在处理');
  return { doneBatchId: done.batchId, doneBatchNumber: done.batchNumber,
    doneFileRefId: doneArtifacts[0] ? doneArtifacts[0].id : null,
    expiredBatchId: expired.batchId, retainedBatchId: retained.batchId, retainedBatchNumber: retained.batchNumber, reservedBatchId: reserved.batchId, deleteJob };
}

function readState(dbPath, ids) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const setting = (key) => db.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(key)?.value ?? null;
    const batch = (id) => { const row = db.prepare('SELECT * FROM archive_batches WHERE id = ?').get(id); return row ? { ...row } : null; };
    return {
      positionSettings: Object.fromEntries(Object.keys(POSITION_SETTINGS).map((key) => [key, setting(key)])),
      retentionByModule: setting('archive_center_retention_days_by_module'),
      currentModule: setting('current_module'),
      done: batch(ids.doneBatchId), expired: batch(ids.expiredBatchId), retained: batch(ids.retainedBatchId), reserved: batch(ids.reservedBatchId),
      taskRuns: Object.fromEntries(db.prepare('SELECT task_run_id, status FROM archive_task_runs WHERE module_id = ?')
        .all(POSITION_MODULE_ID).map((row) => [row.task_run_id, row.status])),
      positionBatchCount: db.prepare('SELECT COUNT(*) AS n FROM archive_batches WHERE module_id = ?').get(POSITION_MODULE_ID).n,
      cleanupJobCount: db.prepare('SELECT COUNT(*) AS n FROM archive_cleanup_jobs').get().n,
      replayedArtifacts: db.prepare(`SELECT a.status, a.original_name FROM archive_artifacts a JOIN archive_batches b ON b.id = a.batch_id
        WHERE b.module_id = ? AND a.source_operation = 'position-reconciliation:bank:apply-import'`).all(POSITION_MODULE_ID).map((row) => ({ ...row }))
    };
  } finally { db.close(); }
}

function launch({ userData, documents, ids, round }) {
  const child = spawnSync(require('electron'), [__filename], {
    cwd: root, encoding: 'utf8', timeout: 150000, killSignal: 'SIGKILL',
    env: { ...process.env, POSITION_BACKEND_RESET_UPGRADE_CHILD: '1', POSITION_BACKEND_RESET_FIXTURE: JSON.stringify(ids),
      APP_USER_DATA_DIR: userData, APP_DOCUMENTS_DIR: documents, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' }
  });
  const line = String(child.stdout || '').split(/\r?\n/).find((item) => item.startsWith(PREFIX));
  const result = line ? JSON.parse(line.slice(PREFIX.length)) : null;
  if (child.error || child.status !== 0 || !result || !result.ok) {
    throw new Error([`第 ${round} 次启动失败`, child.error?.message, `真实应用退出码 ${child.status}，信号 ${child.signal || '无'}`,
      JSON.stringify(result), child.stdout, child.stderr].filter(Boolean).join('\n'));
  }
  return result;
}

async function parent() {
  const { AppDatabase } = require('../../src/backend/database');
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'position-backend-reset-upgrade-')));
  const userData = path.join(temp, 'userData');
  const documents = path.join(temp, 'Documents');
  const storageRoot = path.join(documents, '网银账单生成小助手');
  const positionRunData = path.join(userData, 'run-data', 'position-reconciliation');
  const stagingRoot = path.join(positionRunData, 'import-staging');
  fs.mkdirSync(stagingRoot, { recursive: true });
  fs.mkdirSync(storageRoot, { recursive: true });
  let passed = 0;
  const check = (value, message) => { assert.ok(value, message); passed += 1; };
  try {
    const dbPath = path.join(userData, 'tool-data.sqlite');
    const database = new AppDatabase(dbPath);
    database.init();
    for (const [key, value] of Object.entries(POSITION_SETTINGS)) database.setSetting(key, value);
    database.setSetting('enabled_modules', JSON.stringify(ENABLED_MODULES));
    database.setSetting('current_module', POSITION_MODULE_ID);
    database.setSetting('archive_center_retention_days_by_module', RETENTION_BY_MODULE);
    const ids = await createLeftoverArchive({ rawDb: database.db, userData, storageRoot, temp, stagingRoot });
    database.close();

    const sideDbFiles = ['', '-wal', '-shm', '-journal'].map((suffix) => path.join(positionRunData, `position-data.sqlite${suffix}`));
    for (const file of sideDbFiles) fs.writeFileSync(file, `旧版平盘侧库${path.basename(file)}`);
    // 对照：其他模块的 run-data 与平盘目录下不在清理清单里的文件不得被动到。
    const otherRunData = path.join(userData, 'run-data', 'pre-fund-reconciliation', 'month-2026-11.sqlite');
    fs.mkdirSync(path.dirname(otherRunData), { recursive: true });
    fs.writeFileSync(otherRunData, '前置资金侧库');
    const unlistedPositionFile = path.join(positionRunData, '用户自行放入的备注.txt');
    fs.writeFileSync(unlistedPositionFile, '不在清理清单内');

    const before = readState(dbPath, ids);
    check(Object.values(before.positionSettings).every((value) => typeof value === 'string' && value.length > 0), '夹具已写入三个平盘侧库设置键');
    check(before.reserved && before.reserved.task_status === 'reserved', '夹具已留下进行中的平盘批次');
    check(before.expired && before.expired.retention_until === '2020-01-01', '夹具已留下到期的平盘链接批次');
    check(before.cleanupJobCount === 1 && fs.existsSync(ids.deleteJob.stagedPath), '夹具已留下含受管源的待完成删除任务');
    check(Number.isSafeInteger(ids.doneFileRefId) && ids.doneFileRefId > 0, '夹具已取得平盘批次的附件编号');
    const archiveFilesBefore = listFiles(path.join(storageRoot, '存档中心')).length;
    check(archiveFilesBefore >= 3, '夹具已生成存档文件');

    for (const round of [1, 2]) {
      const result = launch({ userData, documents, ids, round });
      const label = `第 ${round} 次启动`;
      check(true, `${label}：真实 Main 启动完成、Renderer 初始化完成且无未处理异常`);
      check(result.currentModule === POSITION_MODULE_ID, `${label}：仍停在平盘模块（模块未下线）：${result.currentModule}`);
      check(result.routerModule === POSITION_MODULE_ID, `${label}：Renderer 路由停在平盘模块：${result.routerModule}`);
      check(result.enabledModules.includes(POSITION_MODULE_ID) && result.enabledModules.includes('vcc-op-calc'), `${label}：启用列表保持不变`);
      check(result.preloadNamespace === 'undefined', `${label}：preload 不再暴露平盘命名空间：${result.preloadNamespace}`);
      check(result.handlerProbe === 'none', `${label}：主进程没有登记任何平盘 IPC：${result.handlerProbe}`);
      check(result.listStatus === 'success', `${label}：存档列表读取成功：${result.listStatus} ${result.listMessage || ''}`);
      check(result.retainedBatchVisible === true, `${label}：保留模块的批次照常可见`);
      check(!result.visibleModuleIds.includes(POSITION_MODULE_ID), `${label}：存档列表不含平盘批次：${result.visibleModuleIds.join(',')}`);
      check(result.searchHits === 0, `${label}：按平盘批次号搜索无结果：${result.searchHits}`);
      check(result.moduleSearchHits === 0, `${label}：按平盘模块筛选无结果：${result.moduleSearchHits}`);
      check(result.retainedSearchHits === 1, `${label}：对照——按保留模块批次号搜索命中 1 条：${result.retainedSearchHits}`);
      check(result.detailStatus === 'failed', `${label}：按批次号打开平盘批次详情按不存在处理：${result.detailStatus}`);
      check(result.statsBatchCount === result.visibleBatchCount, `${label}：统计只计可见批次：${result.statsBatchCount} / ${result.visibleBatchCount}`);
      check(result.statsLatestBatchNumber === ids.retainedBatchNumber, `${label}：最新批次取可见批次：${result.statsLatestBatchNumber}`);
      check(result.openFileStatus === 'failed', `${label}：按附件编号打开平盘文件按不存在处理：${result.openFileStatus} ${result.openFileMessage}`);
      check(result.retentionModuleIds.length > 0 && !result.retentionModuleIds.includes(POSITION_MODULE_ID), `${label}：保留期设置不列出平盘`);
      check(result.setRetentionStatus === 'failed', `${label}：平盘保留期不可再改：${result.setRetentionStatus}`);
      check(result.filterModuleIds.includes('new-account-generator') && result.filterModuleIds.includes('toolbox')
        && !result.filterModuleIds.includes(POSITION_MODULE_ID),
      `${label}：存档中心的模块筛选下拉框不列出平盘：${result.filterModuleIds.join(',')}`);
      check(result.retentionOptionIds.includes('new-account-generator') && !result.retentionOptionIds.includes(POSITION_MODULE_ID),
        `${label}：数据管理页的期限模块下拉框不列出平盘：${result.retentionOptionIds.join(',')}`);
      check(result.maintenance === 'completed', `${label}：进入存档中心的维护完成：${result.maintenance} ${result.maintenanceDetail || ''}`);
      check(result.cleanupJobsAfter === 0, `${label}：待完成删除任务已收口（暂存目录清理后目标已不存在）：${JSON.stringify(result.cleanupRetry)}`);

      const after = readState(dbPath, ids);
      check(Object.values(after.positionSettings).every((value) => !value), `${label}：三个平盘侧库设置键已清空`);
      check(sideDbFiles.every((file) => !fs.existsSync(file)), `${label}：平盘侧库及附属文件已删除`);
      check(!fs.existsSync(stagingRoot), `${label}：平盘导入暂存目录已删除`);
      check(fs.readFileSync(otherRunData, 'utf8') === '前置资金侧库', `${label}：其他模块的 run-data 不动`);
      check(fs.readFileSync(unlistedPositionFile, 'utf8') === '不在清理清单内', `${label}：平盘目录下清单外的文件不动`);
      check(listFiles(path.join(userData, 'run-data', 'archive-center', 'outbox')).filter((file) => file.endsWith('.json')).length === 0,
        `${label}：遗留 outbox 通知已全部消费或丢弃`);
      check(after.reserved && after.reserved.task_status === 'failed' && after.reserved.failure_code === 'ARCHIVE_TASK_INTERRUPTED',
        `${label}：进行中的平盘批次已标为中断：${after.reserved && after.reserved.task_status}`);
      check(after.taskRuns['position-leftover-operation'] === 'succeeded', `${label}：可重放的终态通知已写入 Task Run：${JSON.stringify(after.taskRuns)}`);
      check(after.taskRuns['position-leftover-missing-batch'] === undefined, `${label}：无法重放的通知不凭空登记 Task Run`);
      check(after.done && after.done.module_id === POSITION_MODULE_ID, `${label}：未到期的平盘批次记录保留`);
      check(after.expired === null, `${label}：到期的平盘批次已清理（不再要求收口凭证）`);
      check(after.retained !== null, `${label}：保留模块未到期的批次不受影响`);
      check(after.cleanupJobCount === 0, `${label}：删除任务表已清空`);
      check(after.retentionByModule === RETENTION_BY_MODULE, `${label}：库里的模块保留期设置原样保留`);
      check(after.currentModule === POSITION_MODULE_ID, `${label}：current_module 未被改写`);
      // 建批次通知在暂存目录清理之前重放：源文件已归档成新批次（同样隐藏），之后暂存目录才被删除。
      check(after.positionBatchCount === 3, `${label}：平盘批次为未到期批次、已中断批次与重放建出的批次共 3 条：${after.positionBatchCount}`);
      check(after.replayedArtifacts.length === 1 && after.replayedArtifacts[0].status === 'ready',
        `${label}：遗留建批次通知的源文件已在清理前归档：${JSON.stringify(after.replayedArtifacts)}`);
      const logLines = listFiles(path.join(storageRoot, 'logs')).flatMap((file) => fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
        .map((line) => { try { return JSON.parse(line); } catch (_error) { return null; } }).filter(Boolean));
      const discardLogs = logLines.filter((entry) => String(entry.message).includes('平盘对账后端已清空') && String(entry.message).includes('丢弃遗留的存档 outbox 通知'));
      check(discardLogs.length === 1 && /^outbox=[0-9a-f-]{36} .*reason=replay-incomplete$/.test(String(discardLogs[0].details && discardLogs[0].details[0])),
        `${label}：只有批次已不存在的那条通知被丢弃并记一次日志：${JSON.stringify(discardLogs.map((entry) => entry.details))}`);
      const purgeLogs = logLines.filter((entry) => entry.domain === 'position-legacy-purge');
      check(purgeLogs.length === 2 && purgeLogs.every((entry) => entry.level === 'info'),
        `${label}：启动清理只在首次有数据时各记一条日志，无失败：${JSON.stringify(purgeLogs.map((entry) => entry.message))}`);
    }
    console.log(`==== ${passed}/${passed} PASS ====`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function child() {
  const { app, ipcMain } = require('electron');
  const packageInfo = require('../../package.json');
  app.setAppPath(root);
  app.name = packageInfo.productName || packageInfo.name;
  app.setVersion(packageInfo.version);
  const fixture = JSON.parse(process.env.POSITION_BACKEND_RESET_FIXTURE || '{}');
  let handled = false;
  const timeout = setTimeout(() => { console.error('真实应用启动验证超时'); app.exit(1); }, 130000);
  app.on('browser-window-created', (_event, window) => {
    if (handled) return;
    handled = true;
    const web = window.webContents;
    const rendererErrors = [];
    web.on('console-message', (_event, level, message) => { if (level >= 3) rendererErrors.push(message); });
    web.once('did-finish-load', async () => {
      try {
        assert.equal(app.getPath('userData'), process.env.APP_USER_DATA_DIR);
        const state = await web.executeJavaScript(`(async () => {
          const deadline = performance.now() + 60000;
          while (typeof getRendererStartupValue !== 'function'
            || getRendererStartupValue('renderer-init-complete') === undefined) {
            if (performance.now() >= deadline) throw new Error('等待 Renderer 初始化完成超过 60 秒');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          const api = window.desktopApi;
          const info = await api.app.getInfo();
          const enabledModules = await api.settings.getEnabledModules();
          const batchesOf = (listed) => (listed && listed.status === 'success' && Array.isArray(listed.batches) ? listed.batches : []);
          const maintenance = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ status: 'timeout' }), 60000);
            const finish = (status, detail) => { clearTimeout(timer); resolve({ status, detail: JSON.stringify(detail || {}).slice(0, 400) }); };
            api.archiveCenter.onEntryMaintenanceCompleted((value) => finish('completed', value));
            api.archiveCenter.onEntryMaintenanceFailed((value) => finish('failed', value));
            Promise.resolve(api.archiveCenter.startEntryMaintenance('position-backend-reset-upgrade')).then((started) => {
              if (!started || started.ok === false || started.status === 'failed') finish('rejected', started);
              else if (started.status === 'complete' || started.status === 'completed' || started.status === 'not-required') finish('completed', started);
            }, (error) => finish('rejected', { message: String(error && error.message) }));
          });
          const jobsBefore = await api.archiveCenter.listDeleteCleanupJobs();
          const cleanupRetry = [];
          for (const job of (jobsBefore && jobsBefore.jobs) || []) {
            const retried = await api.archiveCenter.retryDeleteCleanupJob(job.cleanupJobId ?? job.id);
            cleanupRetry.push({ status: retried && retried.status, code: retried && retried.code, message: retried && retried.message });
          }
          const jobsAfter = await api.archiveCenter.listDeleteCleanupJobs();
          const listed = await api.archiveCenter.listBatches({});
          const batches = batchesOf(listed);
          const searched = await api.archiveCenter.listBatches({ batchNumber: ${JSON.stringify(fixture.doneBatchNumber)} });
          const searchedByModule = await api.archiveCenter.listBatches({ moduleId: ${JSON.stringify(POSITION_MODULE_ID)} });
          const searchedRetained = await api.archiveCenter.listBatches({ batchNumber: ${JSON.stringify(fixture.retainedBatchNumber)} });
          const detail = await api.archiveCenter.getBatch(${JSON.stringify(fixture.doneBatchNumber)});
          const stats = await api.archiveCenter.getStats();
          const opened = await api.archiveCenter.openFile(${JSON.stringify(fixture.doneFileRefId)});
          const settings = await api.archiveCenter.getSettings();
          const retentionModules = (settings && settings.settings && settings.settings.retentionModules) || [];
          const setRetention = await api.archiveCenter.setModuleRetentionDays({ moduleId: ${JSON.stringify(POSITION_MODULE_ID)}, retentionDays: 365 });
          // 真实界面：设置 → 存档中心的模块筛选、数据管理页的期限模块清单。先关掉启动时可能自动弹出的窗口。
          const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));
          await pause(1000);
          for (let attempt = 0; attempt < 10 && document.querySelector('.modal-overlay'); attempt += 1) { closeModal(); await pause(100); }
          let settingsOverlay = null;
          openModal(() => { settingsOverlay = createAppUpdateSettingsDialog(); return settingsOverlay; });
          const optionValues = async (selector, minimum) => {
            const waitUntil = performance.now() + 15000;
            for (;;) {
              const select = settingsOverlay.querySelector(selector);
              const values = select ? Array.from(select.options, (option) => option.value) : [];
              if (values.length >= minimum || performance.now() >= waitUntil) return values;
              await pause(50);
            }
          };
          settingsOverlay.querySelector('[data-tab="archive"]').click();
          await pause(500);
          const filterModuleIds = await optionValues('[data-filter="module"]', 2);
          settingsOverlay.querySelector('[data-tab="data"]').click();
          await pause(500);
          const retentionOptionIds = await optionValues('[data-role="archive-retention-module"]', 2);
          for (let attempt = 0; attempt < 10 && document.querySelector('.modal-overlay'); attempt += 1) { closeModal(); await pause(100); }
          return { currentModule: info.currentModule, routerModule: getModuleRouter().getCurrentModuleId(),
            enabledModules: Array.isArray(enabledModules) ? enabledModules : (enabledModules && enabledModules.enabledModules) || [],
            preloadNamespace: typeof api.positionReconciliation,
            listStatus: listed && listed.status, listMessage: listed && listed.message,
            retainedBatchVisible: batches.some((batch) => Number(batch.id ?? batch.batchId) === ${Number(fixture.retainedBatchId)}),
            visibleModuleIds: batches.map((batch) => String(batch.moduleId || '')),
            visibleBatchCount: batches.length,
            searchHits: batchesOf(searched).length, moduleSearchHits: batchesOf(searchedByModule).length,
            retainedSearchHits: batchesOf(searchedRetained).length, detailStatus: detail && detail.status,
            statsBatchCount: stats && stats.stats ? stats.stats.runCount : null,
            statsLatestBatchNumber: stats && stats.stats ? stats.stats.latestBatchNumber : null,
            openFileStatus: opened && opened.status, openFileMessage: opened && opened.message,
            retentionModuleIds: retentionModules.map((scope) => scope.id),
            filterModuleIds, retentionOptionIds,
            setRetentionStatus: setRetention && setRetention.status,
            maintenance: maintenance.status, maintenanceDetail: maintenance.detail,
            cleanupRetry, cleanupJobsAfter: ((jobsAfter && jobsAfter.jobs) || []).length };
        })()`);
        // 主进程侧：登记表里没有平盘通道。
        const handlers = ipcMain._invokeHandlers instanceof Map ? [...ipcMain._invokeHandlers.keys()] : null;
        const handlerProbe = handlers === null ? 'unavailable'
          : (handlers.filter((channel) => String(channel).startsWith('position-reconciliation:')).join(',') || 'none');
        const ok = rendererErrors.length === 0;
        console.log(PREFIX + JSON.stringify({ ok, rendererErrors, handlerProbe, ...state }));
      } catch (error) {
        console.log(PREFIX + JSON.stringify({ ok: false, failures: [String(error.stack || error)] }));
      } finally {
        clearTimeout(timeout);
        app.quit();
      }
    });
  });
  require('../../src/main');
}

if (process.env.POSITION_BACKEND_RESET_UPGRADE_CHILD === '1') child();
else parent().catch((error) => { console.error('FAILURES', error.stack || error); process.exitCode = 1; });
