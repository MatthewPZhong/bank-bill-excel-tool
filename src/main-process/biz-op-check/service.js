'use strict';

// 业务OP校验服务：编排导入、运行、导出与数据管理。同一时间只做一件事，其余请求返回忙碌。
// 重活在后台线程（worker.js）里做；这里只管目录表、文件改名与清理。存储与口径见 README 与
// changes/v3.2.30/feat/biz-op-check/{spec,techdoc}.md。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { memoryCarrierAdmission } = require('../memory-activity');
const { MODULE_NAME, REASONS } = require('../../backend/biz-op-check/definitions');
const { intervalDates, compareUtf8 } = require('../../backend/biz-op-check/compute');
const { targetIdentity, isInsideDirectory } = require('./target-identity');

const WORKER_PATH = path.join(__dirname, 'worker.js');
const WORKER_HEAP_MB = 384;
const REL_PATH = /^(datasets|results)\/[0-9a-f-]{36}\.sqlite$/;
// 启动清理只删本模块生成的文件名：小写 UUID v4（randomUUID）加 .sqlite
const MODULE_FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.sqlite$/;
const TASK_LABELS = Object.freeze({ import: '导入文件', compute: '运行', export: '导出结果', delete: '删除数据' });
const WARNING_LIMIT = 20;

function pad(value) { return String(value).padStart(2, '0'); }
function localDate(date) { return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; }
function compact(date) { return date.replaceAll('-', ''); }
function digest(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function sortDesc(values) { return [...values].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)); }
function failure(error) {
  if (error && error.code === 'BIZOP_CANCELLED') return { status: 'cancelled', message: '已取消' };
  if (error && error.code === 'ERR_WORKER_OUT_OF_MEMORY') return { status: 'error', message: '内存不足，请关闭其他程序后重试' };
  return { status: 'error', message: error && error.message ? error.message : String(error) };
}

// 区间 (S,E] 所需的数据：S、E 的全部 OP 与区间内每天的全部流水。缺整日的数据不能运行；
// 个别 BU 缺数据只提示（这些账户会标为缺 OP，或没有流水）。
function requiredInputs(startDate, endDate, datasets) {
  const dates = intervalDates(startDate, endDate);
  const flowDates = new Set(dates);
  const start = datasets.filter((item) => item.kind === 'OP' && item.dataDate === startDate);
  const end = datasets.filter((item) => item.kind === 'OP' && item.dataDate === endDate);
  const flows = datasets.filter((item) => item.kind === 'FLOW' && flowDates.has(item.dataDate));
  const missing = [];
  if (!start.length) missing.push(`${startDate} 没有 OP`);
  if (!end.length) missing.push(`${endDate} 没有 OP`);
  for (const date of dates) if (!flows.some((item) => item.dataDate === date)) missing.push(`${date} 没有流水`);
  const buDisplay = new Map();
  for (const item of [...start, ...end, ...flows]) if (!buDisplay.has(item.buKey)) buDisplay.set(item.buKey, item.buDisplay);
  const warnings = [];
  for (const buKey of [...buDisplay.keys()].sort(compareUtf8)) {
    const gaps = [];
    if (start.length && !start.some((item) => item.buKey === buKey)) gaps.push(`${startDate} OP`);
    if (end.length && !end.some((item) => item.buKey === buKey)) gaps.push(`${endDate} OP`);
    const flowGaps = dates.filter((date) => flows.some((item) => item.dataDate === date)
      && !flows.some((item) => item.dataDate === date && item.buKey === buKey));
    if (flowGaps.length) gaps.push(`${flowGaps.length === 1 ? flowGaps[0] : `${flowGaps.length} 天`}流水`);
    if (gaps.length) warnings.push(`${buDisplay.get(buKey)} 缺 ${gaps.join('、')}`);
  }
  const used = [...start, ...end, ...flows];
  return { dates, start, end, flows, missing, warnings, buCount: buDisplay.size,
    fingerprint: digest(used.map((item) => item.id).sort((a, b) => a - b)) };
}

function defaultFileName(result, mode) {
  const end = result.startDate.slice(0, 4) === result.endDate.slice(0, 4) ? result.endDate.slice(5) : result.endDate;
  return `业务OP校验${mode === 'full' ? '结果原表' : '结果表'}_${result.startDate}~${end}_v${result.version}.xlsx`;
}

// 正式日志的 details 是字符串数组；这里把统计对象写成「键=值」。
function detailLines(details) {
  return Array.isArray(details) ? details : Object.entries(details || {}).map(([key, value]) => `${key}=${value}`);
}

function createBizOpCheckService({ catalog, userDataDir, storageRoot, resolveFlowHeaders = async () => null,
  log: writeLog = () => {}, now = () => new Date(),
  workerFactory = (_filename, options) => memoryCarrierAdmission(null).observe(new Worker(WORKER_PATH, options)) }) {
  const root = path.join(userDataDir, 'run-data', 'biz-op-check');
  const dirs = { datasets: path.join(root, 'datasets'), results: path.join(root, 'results'), staging: path.join(root, 'staging') };
  let active = null;
  let initialized = false;
  const log = (entry) => writeLog({ ...entry, details: detailLines(entry.details) });

  const resolveRel = (rel) => {
    if (!REL_PATH.test(rel)) throw Object.assign(new Error('数据文件路径无效'), { code: 'BIZOP_DATA_FILE_INVALID' });
    return path.join(root, ...rel.split('/'));
  };
  const removeQuietly = (filePath) => { try { fs.rmSync(filePath, { force: true }); } catch (_error) { /* 下次启动清理 */ } };

  // 启动清理：清空 staging；删除目录表没有登记的文件；目录表登记了但文件已丢失的行删除并记日志。
  function initialize() {
    if (initialized) return;
    // 上次残留的暂存文件删不掉（占用、权限）时只记警告：每个任务用自己的子目录，不影响本次使用。
    try { fs.rmSync(dirs.staging, { recursive: true, force: true }); } catch (_error) {
      log({ level: 'warning', message: `${MODULE_NAME}：上次的临时文件暂时无法删除，下次启动时再清理` });
    }
    for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
    const entries = catalog.listFiles();
    const known = new Set(entries.map((entry) => entry.fileRelPath));
    // 只删本模块自己命名的数据文件（<uuid v4>.sqlite）；其他文件（如用户手工放进来或另存到这里的表格）保留，记警告。
    let foreign = 0;
    for (const sub of ['datasets', 'results']) {
      for (const name of fs.readdirSync(dirs[sub])) {
        if (known.has(`${sub}/${name}`)) continue;
        if (MODULE_FILE_NAME.test(name)) removeQuietly(path.join(dirs[sub], name));
        else foreign += 1;
      }
    }
    if (foreign) log({ level: 'warning', message: `${MODULE_NAME}：数据目录里有 ${foreign} 个不是本模块生成的文件，已保留未删除` });
    // 只有确实不存在（ENOENT）的才算丢失；暂时读不到（权限、IO 异常）的保留目录行，记警告。
    const lost = [];
    let unreadable = 0;
    for (const entry of entries) {
      if (!REL_PATH.test(entry.fileRelPath)) { lost.push(entry); continue; }
      try { fs.statSync(resolveRel(entry.fileRelPath)); } catch (error) {
        if (error && error.code === 'ENOENT') lost.push(entry);
        else unreadable += 1;
      }
    }
    if (unreadable) log({ level: 'warning', message: `${MODULE_NAME}：${unreadable} 份数据或结果的文件暂时无法读取，已保留` });
    if (lost.length) {
      catalog.removeEntries({ datasetIds: lost.filter((entry) => entry.kind === 'dataset').map((entry) => entry.id),
        resultIds: lost.filter((entry) => entry.kind === 'result').map((entry) => entry.id) });
      log({ level: 'warning', message: `${MODULE_NAME}：${lost.length} 份数据或结果的文件已丢失，已从列表移除`,
        details: { datasets: lost.filter((entry) => entry.kind === 'dataset').length, results: lost.filter((entry) => entry.kind === 'result').length } });
    }
    initialized = true;
  }

  // 同一时间只做一件事；task 内的异常转成 { status: 'error' }。
  async function exclusive(kind, work) {
    if (active) return { status: 'busy', message: `正在${TASK_LABELS[active.kind]}，请稍候` };
    active = { kind, cancel: null, cancelRequested: false };
    try {
      initialize();
      return await work();
    } catch (error) {
      return failure(error);
    } finally {
      active = null;
    }
  }

  // 起一个后台线程做 task；线程退出后才算结束（文件句柄已全部关闭）。
  function runWorker(task, payload) {
    const cancelBuffer = new SharedArrayBuffer(4);
    active.cancel = () => Atomics.store(new Int32Array(cancelBuffer), 0, 1);
    if (active.cancelRequested) active.cancel();
    return new Promise((resolve, reject) => {
      let outcome = null;
      const worker = workerFactory(WORKER_PATH, { workerData: { task, payload, cancelBuffer },
        resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } });
      worker.on('message', (message) => {
        if (message.type === 'done') outcome ||= { result: message.result };
        else if (message.type === 'error') outcome ||= { error: Object.assign(new Error(message.error.message), { code: message.error.code }) };
      });
      worker.on('error', (error) => { outcome ||= { error }; });
      worker.on('exit', (code) => {
        if (outcome && outcome.error) reject(outcome.error);
        else if (outcome) resolve(outcome.result);
        else reject(new Error(`后台线程意外退出（${code}）`));
      });
    });
  }
  async function withStaging(work) {
    const dir = path.join(dirs.staging, randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    try { return await work(dir); } finally {
      // 清理失败不改变已提交的结果；剩下的留到下次启动清空 staging。
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_error) {
        log({ level: 'warning', message: `${MODULE_NAME}：临时目录清理失败，下次启动时清理` });
      }
    }
  }

  function resultView(result, datasets) {
    const current = requiredInputs(result.startDate, result.endDate, datasets).fingerprint;
    return { id: result.id, startDate: result.startDate, endDate: result.endDate, version: result.version, buCount: result.buCount,
      fullRows: result.fullRows, diffRows: result.diffRows, createdAt: result.createdAt,
      reasons: REASONS.map(([code, label]) => ({ label, count: result.reasonCounts[code] || 0 })).filter((item) => item.count),
      stale: current !== result.inputFingerprint };
  }
  function datasetView(item) {
    return { id: item.id, kind: item.kind, dataDate: item.dataDate, buDisplay: item.buDisplay, rowCount: item.rowCount,
      keyCount: item.keyCount, files: item.sources.map((source) => source.name), importedAt: item.importedAt };
  }

  function getState() {
    initialize();
    const datasets = catalog.listDatasets();
    const results = catalog.listResults();
    return { status: 'success', busy: active ? active.kind : null,
      opDates: sortDesc(new Set(datasets.filter((item) => item.kind === 'OP').map((item) => item.dataDate))),
      flowDates: sortDesc(new Set(datasets.filter((item) => item.kind === 'FLOW').map((item) => item.dataDate))),
      results: results.map((result) => resultView(result, datasets)) };
  }

  function listData() {
    initialize();
    const datasets = catalog.listDatasets();
    return { status: 'success', op: datasets.filter((item) => item.kind === 'OP').map(datasetView),
      flow: datasets.filter((item) => item.kind === 'FLOW').map(datasetView),
      results: catalog.listResults().map((result) => resultView(result, datasets)) };
  }

  function importFiles({ filePaths }) {
    return exclusive('import', () => withStaging(async (stagingDir) => {
      const files = filePaths.map((filePath) => ({ path: filePath, name: path.basename(filePath) }));
      const flowHeaders = await resolveFlowHeaders();
      const existingDigests = Object.fromEntries(catalog.listDatasets()
        .map((item) => [`${item.kind}|${item.dataDate}|${item.buKey}`, item.sourceDigest]));
      const stamp = now();
      const reportPath = path.join(storageRoot(), 'error-reports', localDate(stamp),
        `${MODULE_NAME}失败报告_${compact(localDate(stamp))}_${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.xlsx`);
      const outcome = await runWorker('import', { files, flowHeaders, stagingDir, existingDigests, reportPath });
      // 后台线程收尾时点了取消：不提交。此后到返回都是同步执行，取消不会再插进来。
      if (active.cancelRequested) return { status: 'cancelled', message: '已取消导入，本次未导入任何数据' };
      if (outcome.status === 'rejected') {
        log({ level: 'warning', message: `${MODULE_NAME}：导入未通过校验，整批未导入`, details: { files: files.length, errors: outcome.errorCount } });
        return { status: 'rejected', errorCount: outcome.errorCount, errors: outcome.errors, reportPath: outcome.reportPath,
          message: `有 ${outcome.errorCount} 处不合格，整批未导入。失败报告：${outcome.reportPath}` };
      }
      const changed = outcome.groups.filter((group) => !group.unchanged);
      if (!changed.length) {
        return { status: 'unchanged', files: outcome.files.length, message: '与已有数据相同，未重新导入' };
      }
      const moved = [];
      try {
        const entries = changed.map((group) => {
          const fileRelPath = `datasets/${group.fileName}`;
          fs.renameSync(path.join(stagingDir, group.fileName), resolveRel(fileRelPath));
          moved.push(resolveRel(fileRelPath));
          return { ...group, fileRelPath };
        });
        const { datasets, replacedFiles } = catalog.replaceDatasets(entries, stamp.toISOString());
        moved.length = 0;
        for (const rel of replacedFiles) if (REL_PATH.test(rel)) removeQuietly(resolveRel(rel));
        const rows = changed.reduce((sum, group) => sum + group.rowCount, 0);
        log({ level: 'info', message: `${MODULE_NAME}：导入完成`, details: { files: outcome.files.length, datasets: datasets.length,
          replaced: replacedFiles.length, unchanged: outcome.groups.length - changed.length, rows } });
        return { status: 'success', imported: datasets.map(datasetView), replaced: replacedFiles.length,
          unchanged: outcome.groups.length - changed.length, rows,
          message: `已导入 ${outcome.files.length} 个文件，${datasets.length} 份数据（替换 ${replacedFiles.length} 份），共 ${rows} 行` };
      } finally {
        for (const filePath of moved) removeQuietly(filePath);
      }
    }));
  }

  function preflightRun({ startDate, endDate }) {
    initialize();
    try {
      const needed = requiredInputs(startDate, endDate, catalog.listDatasets());
      const existing = catalog.findResult(startDate, endDate, needed.fingerprint);
      const describe = (items) => items.map((item) => ({ date: item.dataDate, buDisplay: item.buDisplay, rows: item.rowCount,
        files: item.sources.map((source) => source.name) }));
      return { status: needed.missing.length ? 'missing' : 'ready', startOp: describe(needed.start), endOp: describe(needed.end),
        flows: needed.dates.map((date) => ({ date, bus: needed.flows.filter((item) => item.dataDate === date).map((item) => item.buDisplay) })),
        missing: needed.missing, warnings: needed.warnings.slice(0, WARNING_LIMIT), warningCount: needed.warnings.length,
        buCount: needed.buCount, existingVersion: existing ? existing.version : null };
    } catch (error) {
      return failure(error);
    }
  }

  function run({ startDate, endDate }) {
    return exclusive('compute', async () => {
      const needed = requiredInputs(startDate, endDate, catalog.listDatasets());
      if (needed.missing.length) return { status: 'missing', missing: needed.missing, message: `缺少数据：${needed.missing.join('、')}` };
      const existing = catalog.findResult(startDate, endDate, needed.fingerprint);
      if (existing) {
        return { status: 'reused', result: resultView(existing, catalog.listDatasets()),
          message: `所用数据与 v${existing.version} 完全相同，沿用该结果` };
      }
      const inputs = [['start', needed.start], ['end', needed.end], ['flows', needed.flows]].flatMap(([role, items]) => items.map((item) => ({
        role, kind: item.kind, date: item.dataDate, buKey: item.buKey, path: resolveRel(item.fileRelPath) })));
      const started = Date.now();
      return withStaging(async (stagingDir) => {
        const fileName = `${randomUUID()}.sqlite`;
        const summary = await runWorker('compute', { startDate, endDate, inputs, resultPath: path.join(stagingDir, fileName) });
        const fileRelPath = `results/${fileName}`;
        fs.renameSync(path.join(stagingDir, fileName), resolveRel(fileRelPath));
        let saved;
        try {
          saved = catalog.insertResult({ startDate, endDate, inputFingerprint: needed.fingerprint, fileRelPath, ...summary,
            // 记下所用数据的来源原件指纹：数据日后被替换或删除，仍能核对手头的原件是不是当时参与计算的那一份
            inputs: [...needed.start, ...needed.end, ...needed.flows].map((item) => ({ id: item.id, kind: item.kind, date: item.dataDate,
              bu: item.buDisplay, rowCount: item.rowCount, sourceDigest: item.sourceDigest,
              files: item.sources.map(({ name, sha256, rows }) => ({ name, sha256, rows })) })) }, now().toISOString());
        } catch (error) {
          removeQuietly(resolveRel(fileRelPath));
          throw error;
        }
        log({ level: 'info', message: `${MODULE_NAME}：运行完成`, details: { startDate, endDate, version: saved.version,
          buCount: summary.buCount, fullRows: summary.fullRows, diffRows: summary.diffRows, elapsedMs: Date.now() - started } });
        return { status: 'success', result: resultView(saved, catalog.listDatasets()),
          message: `运行完成：全部 ${summary.fullRows} 行，差异 ${summary.diffRows} 行` };
      });
    });
  }

  // 导出前：取默认文件名与是否“输入已变更”。不改任何数据。
  function resolveExport({ resultId, mode }) {
    initialize();
    if (mode !== 'diff' && mode !== 'full') return { status: 'error', message: '导出类型无效' };
    const result = catalog.getResult(Number(resultId));
    if (!result) return { status: 'error', message: '结果不存在或已删除' };
    const view = resultView(result, catalog.listDatasets());
    return { status: 'success', stale: view.stale, version: result.version, defaultFileName: defaultFileName(result, mode) };
  }

  // 在另存为对话框返回后立即调用。忙碌时直接返回、不碰保存位置；拿到执行权后、进入任何等待之前（仍在本次调用内）
  //   记下目标的身份（尚不存在，或用户已确认替换的那个文件），后台线程写出前、改名前都与它核对，其间新出现或被改动的
  //   同名文件不覆盖。
  function exportResult({ resultId, mode, targetPath, confirmStale = false }) {
    return exclusive('export', async () => {
      let expectedTarget;
      let insideData;
      try {
        expectedTarget = targetIdentity(targetPath);
        // 结果表不存进本模块自己管理的数据目录（按所在目录的真实路径判断，含符号链接、目录别名与大小写不同的写法）
        insideData = isInsideDirectory(targetPath, root);
      } catch (error) {
        if (error && error.code === 'BIZOP_TARGET_NOT_FILE') throw error;
        return { status: 'error', message: `无法确认保存位置，请另选：${error && error.message ? error.message : String(error)}` };
      }
      if (insideData) return { status: 'error', message: '不能保存到业务OP校验的数据目录，请另选保存位置' };
      const result = catalog.getResult(Number(resultId));
      if (!result) return { status: 'error', message: '结果不存在或已删除' };
      // 另存为对话框打开期间数据可能已变：拿到执行权后再看一次，变了就先请用户确认。
      if (!confirmStale && resultView(result, catalog.listDatasets()).stale) return { status: 'confirm-stale', version: result.version };
      const started = Date.now();
      const outcome = await runWorker('export', { resultPath: resolveRel(result.fileRelPath), targetPath, expectedTarget, mode,
        startDate: result.startDate, endDate: result.endDate, sheetName: `${compact(result.startDate)} VS ${compact(result.endDate)}` });
      log({ level: 'info', message: `${MODULE_NAME}：导出${mode === 'full' ? '完整' : '差异'}结果`, details: {
        startDate: result.startDate, endDate: result.endDate, version: result.version, rows: outcome.rows, elapsedMs: Date.now() - started } });
      return { status: 'success', filePath: targetPath, rows: outcome.rows, message: `已导出 ${outcome.rows} 行：${targetPath}` };
    });
  }

  // 删除数据不影响已有结果（结果是独立快照，之后标为“输入已变更”）。
  function deleteData({ datasetIds = [], resultIds = [] }) {
    return exclusive('delete', async () => {
      const ids = (values) => [...new Set((Array.isArray(values) ? values : []).map(Number).filter(Number.isSafeInteger))];
      const datasets = catalog.deleteDatasets(ids(datasetIds));
      const results = catalog.deleteResults(ids(resultIds));
      for (const rel of [...datasets.files, ...results.files]) if (REL_PATH.test(rel)) removeQuietly(resolveRel(rel));
      log({ level: 'info', message: `${MODULE_NAME}：删除数据`, details: { datasets: datasets.deleted.length, results: results.deleted.length } });
      return { status: 'success', datasets: datasets.deleted.length, results: results.deleted.length,
        message: `已删除 ${datasets.deleted.length + results.deleted.length} 项` };
    });
  }

  // 只有导入可以取消。从受理导入起就记下取消，后台线程启动时立即带上。
  function cancel() {
    if (!active || active.kind !== 'import') return { status: 'idle' };
    active.cancelRequested = true;
    if (active.cancel) active.cancel();
    return { status: 'success' };
  }

  return Object.freeze({ getState, listData, importFiles, preflightRun, run, resolveExport, exportResult, deleteData, cancel });
}

module.exports = { createBizOpCheckService, requiredInputs, defaultFileName };
