'use strict';

// 平盘对账·各功能服务共用的编排：忙碌判断、导入一张表、导出、原始文件、删除，以及结果作废的说明。
// 每个功能一份 runtime（各自的目录表 catalog 与数据目录 store），共用一条 lane（同一时间只做一件事）。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createDataStore, checkTarget } = require('./data-store');
const { originalName } = require('./originals');

const TASK_LABELS = Object.freeze({ import: '导入文件', run: '运行', adjust: '读取调整', confirm: '确认结果', export: '导出文件', settings: '保存设置', delete: '删除数据' });
const ADJUSTMENT_KIND = 'adjustment';
const STAGES = Object.freeze({ MISSING: 'missing-inputs', ASSIGNMENT: 'need-assignment', PERIOD: 'need-period', READY: 'ready',
  PENDING: 'pending-confirm', CONFIRMED: 'confirmed' });
// 走到哪一步了。missing：还没导入的必需的表（名称）；run：与当前输入相符的待确认结果；confirmed：当前的输入与设置已经确认过。
function stageOf({ missing, selection, period, run, confirmed }) {
  if (missing.length) return STAGES.MISSING;
  if (!selection) return STAGES.ASSIGNMENT;
  if (!period) return STAGES.PERIOD;
  if (run) return STAGES.PENDING;
  return confirmed ? STAGES.CONFIRMED : STAGES.READY;
}
// 还不能运行时给用户的说明；可以运行时为 null。
function notReady({ missing, selection, period }) {
  const stage = stageOf({ missing, selection, period, run: null, confirmed: false });
  if (stage === STAGES.MISSING) return { status: 'missing-inputs', missing, message: `请先导入：${missing.join('、')}` };
  if (stage === STAGES.ASSIGNMENT) return { status: 'need-assignment', message: '请先选择渠道分工' };
  if (stage === STAGES.PERIOD) return { status: 'need-period', message: '请先设置对账账期' };
  return null;
}

function pad(value) { return String(value).padStart(2, '0'); }
function stampText(date) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
function digest(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function failure(error) {
  if (error && error.code === 'POSITION_RECON_CANCELLED') return { status: 'cancelled', message: '已取消' };
  // 后台线程的内存上限是固定的，关掉别的程序没有用：是这一次要处理的数据太多。
  if (error && error.code === 'ERR_WORKER_OUT_OF_MEMORY') {
    return { status: 'error', message: '数据量超出了一次能处理的范围（内存不足）。运行时可改选渠道更少的分工分批处理；导入或单个渠道就超出时，请联系维护人员' };
  }
  return { status: 'error', message: error && error.message ? error.message : String(error) };
}
function detailLines(details) {
  return Array.isArray(details) ? details : Object.entries(details || {}).map(([key, value]) => `${key}=${value}`);
}
// 文件名按“数字当数字比”的顺序排（a_2 在 a_10 前面）：系统把一张表拆成多个文件导出时，各文件的先后就是行的先后。
function naturalCompare(left, right) {
  const chunks = (value) => value.match(/\d+|\D+/g) || [];
  const a = chunks(left);
  const b = chunks(right);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] === b[index]) continue;
    if (/^\d/.test(a[index]) && /^\d/.test(b[index])) {
      const x = a[index].replace(/^0+(?=\d)/, '');
      const y = b[index].replace(/^0+(?=\d)/, '');
      if (x.length !== y.length) return x.length - y.length;
      if (x !== y) return x < y ? -1 : 1;
      continue;
    }
    return a[index] < b[index] ? -1 : 1;
  }
  if (a.length !== b.length) return a.length - b.length;
  return left < right ? -1 : left > right ? 1 : 0;
}
// 文件名里不能出现的字符换成下划线（渠道名可能带 / 等）。
function fileSafe(value) { return String(value).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim(); }
// 运行结果的标识（每次运行、每次回导调整都会换一份结果文件）。确认、删除时带回来，核对的就是界面上显示的那一份。
const revisionOf = (run) => path.basename(run.fileRelPath, '.sqlite');

// 原始文件一览：存下来的每个文件一行（同一次导入的同一个文件，当前与各批次都用到时并成一行）；当前与各批次用到、
// 却没有存原始文件的（升级前导入的，或导入时没有勾选）也列出来，stored 为 false。
//   kinds / labels：各类文件的先后与名称；refs：有效的归属登记；inputs：当前的输入表；run：待确认的运行结果；batches：已确认批次。
//   由几个文件合成的表（files，当前的记在目录行的 data 里）一个文件一行，其中没有存的、存的那份已经丢失的也列出来；没有这份清单的（以前导入的）并成一行。
//   adjustedRows(stats)：批次统计里读入的调整有多少行。
function listOriginalFiles({ kinds, labels, refs, inputs, run, batches, adjustedRows }) {
  const items = new Map();
  const add = (id, entry, usage) => {
    if (!items.has(id)) items.set(id, { id, ...entry, label: labels[entry.kind], current: false, pending: false, batches: [] });
    const item = items.get(id);
    if (usage.batchNo) item.batches.push(usage.batchNo);
    else item[usage.owner === 'run' ? 'pending' : 'current'] = true;
  };
  const storedFor = new Set();
  for (const ref of refs) {
    const owner = `${ref.owner}|${ref.batchId || ''}|${ref.kind}`;
    storedFor.add(owner).add(`${owner}|${ref.importedAt}|${ref.sha256}`);
    add(`${ref.kind}|${ref.importedAt}|${ref.ordinal}|${ref.sha256}`, { kind: ref.kind, stored: true, fileName: ref.fileName, sha256: ref.sha256,
      sizeBytes: ref.sizeBytes, rowCount: ref.rowCount, importedAt: ref.importedAt, ordinal: ref.ordinal }, ref);
  }
  const addUnstored = (kind, item, usage) => add(`${kind}|${item.sha256 || ''}|${item.fileName || ''}`, { kind, stored: false, fileName: item.fileName || '',
    sizeBytes: null, rowCount: item.rowCount ?? null, importedAt: item.importedAt || '', ordinal: 0 }, usage);
  const addInput = (item, key, usage) => {
    const files = item.files || (item.data && item.data.files);
    if (files) { for (const file of files) if (!storedFor.has(`${key}|${file.importedAt}|${file.sha256}`)) addUnstored(item.kind, file, usage); } else if (!storedFor.has(key)) addUnstored(item.kind, item, usage);
  };
  for (const item of inputs) addInput(item, `input||${item.kind}`, { owner: 'input' });
  if (run && run.adjustments && !storedFor.has(`run||${ADJUSTMENT_KIND}`)) {
    addUnstored(ADJUSTMENT_KIND, { fileName: run.adjustments.fileName, rowCount: run.adjustments.rows }, { owner: 'run' });
  }
  for (const batch of batches) {
    for (const item of batch.inputs) addInput(item, `batch|${batch.id}|${item.kind}`, { batchNo: batch.batchNo });
    // 批次只记了调整的行数，没记文件名。
    const adjusted = adjustedRows(batch.stats);
    if (adjusted && !storedFor.has(`batch|${batch.id}|${ADJUSTMENT_KIND}`)) {
      addUnstored(ADJUSTMENT_KIND, { sha256: batch.batchNo, rowCount: adjusted }, { batchNo: batch.batchNo });
    }
  }
  const order = (item) => kinds.indexOf(item.kind);
  return [...items.values()].sort((left, right) => Number(right.current) - Number(left.current) || Number(right.pending) - Number(left.pending)
    || (left.importedAt < right.importedAt ? 1 : left.importedAt > right.importedAt ? -1 : 0) || order(left) - order(right) || left.ordinal - right.ordinal);
}

// 确认时，这次用到的原始文件里哪些没有存进批次（v3.2.36 spec I39）。files：上面的一览；sourceOf(item)：它存在哪里。
// gone：登记过、但这时复制不了的共用原始文件。登记也没有的（软件关着的时候丢失，启动时已从登记里去掉；或导入时没有勾选「存储原始导入文件」），
// 只在现在勾选着（keepOriginals）的时候说明：没有勾选的，本来就不打算存。返回 { count, warning }。
function originalWarning({ gone, files, keepOriginals, labels, sourceOf }) {
  const isGone = (item) => gone.some((ref) => ref.sha256 === item.sha256);
  const unkept = !keepOriginals ? [] : files.filter((item) => (item.current || item.pending) && !isGone(item) && !(item.stored && fs.existsSync(sourceOf(item))));
  const parts = [[gone, '已丢失、读不出来或被改动过，没有存进这个批次'], [unkept, '没有存着（导入时没有勾选「存储原始导入文件」，或已丢失）']].filter(([items]) => items.length)
    .map(([items, text]) => `${[...new Set(items.map((item) => `「${labels[item.kind]}」的原始文件「${item.fileName}」`))].join('、')}${text}`);
  return { count: gone.length + unkept.length, warning: parts.length ? `${parts.join('；')}，以后不能从这个批次导出` : '' };
}

// 选文件对话框的标题，以及能不能一次选多个。
const pickRequest = (label, multiple) => ({ status: 'success', title: `选择${label}${multiple ? '（分成多个文件的可一起选）' : ''}`, multiple });

// id / label：这个功能的标识与名称。dataRoots：各功能的数据目录（都不能作为导出位置）。
// peer：{ id, label, removeFiles(rels) }——与本功能共用输入表的另一个功能（只有登记共用表的那一个给），removeFiles 删它数据目录下的文件。
// before：每次动手前先做的事（用到别的功能的目录时，先让它完成启动清理）。keepLostBatches 见 data-store.js。
function createFeatureRuntime({ id, label, catalog, root, dataRoots = [root], lane, log: writeLog, now, peer = null, keepOriginals, before = () => {}, keepLostBatches = false }) {
  const log = (entry) => writeLog({ ...entry, details: detailLines(entry.details) });
  const removePeerFiles = (rels) => { if (peer) peer.removeFiles(rels || []); };
  const store = createDataStore({ root, catalog, label, log, onPeerStale: removePeerFiles, keepLostBatches });

  const initialize = () => { before(); store.initialize(); };
  const busy = () => ({ status: 'busy', message: `正在${TASK_LABELS[lane.active.kind]}，请稍候` });
  async function exclusive(kind, work) {
    if (lane.active) return busy();
    return lane.occupy({ kind, feature: id }, async () => {
      lane.missedImport = null;
      try {
        initialize();
        return await work();
      } catch (error) {
        return failure(error);
      } finally {
        if (store.initialized && kind !== 'export') store.sweepOriginals();
      }
    });
  }

  // 一次写入作废了哪些未确认的运行结果，接在说明后面。viewer：发起的是哪个功能的界面（它自己的那份说“原运行结果”）。
  function discardNote({ own = false, peerRun = false, viewer = id }, tail = '') {
    const names = [[own, id, label], ...(peer ? [[peerRun, peer.id, peer.label]] : [])].filter(([discarded]) => discarded)
      .map(([, feature, name]) => (feature === viewer ? '原运行结果' : `「${name}」未确认的运行结果`))
      .sort((left, right) => Number(right === '原运行结果') - Number(left === '原运行结果'));
    return names.length ? `；${names.join('、')}已作废${tail}` : '';
  }

  // 导入一张表：后台线程读好、写好 → 原始文件与数据文件改名到位 → 主库事务里切换，作废未确认的运行结果。
  //   filePaths：一张表可以由多个 xlsx 文件合成（single：只能一个）。各文件按文件名排好再接续，与选择时的先后无关。
  //   payload：另外交给后台线程的参数；clears：随它一起清掉的输入表。
  //   entryOf(outcome, stamp)：目录行里另记的 { data, originals, fileName }；warningOf / noteOf(outcome)：结果里给用户看的补充说明；
  //   rejectedNote(outcome)：没有通过校验时，接在说明后面的话。
  //   isDelivered：做完时发起它的窗口还在不在。
  async function importTable({ kind, tableLabel, filePaths, single = false, payload = {}, clears = [], viewer = id, isDelivered = () => true,
    entryOf = () => ({}), warningOf = () => '', noteOf = () => '', rejectedNote = () => '' }) {
    const result = await exclusive('import', () => store.withStaging(async (stagingDir) => {
      const paths = [...new Set(filePaths)]
        .sort((left, right) => naturalCompare(path.basename(left), path.basename(right)) || naturalCompare(left, right));
      if (!paths.length || paths.some((item) => typeof item !== 'string' || !item)) return { status: 'error', message: '没有要导入的文件' };
      if (single && paths.length > 1) return { status: 'error', message: `${tableLabel}一次只能导入一个文件` };
      const fileName = paths.length === 1 ? path.basename(paths[0]) : `${path.basename(paths[0])} 等 ${paths.length} 个文件`;
      const outcome = await lane.runWorker('import', { ...payload, kind, filePaths: paths, stagingDir, keepOriginals: keepOriginals() });
      if (lane.active.cancelRequested) return { status: 'cancelled', message: '已取消导入' };
      if (outcome.status === 'rejected') {
        log({ level: 'warning', message: `${label}：${tableLabel}未通过校验，未导入`, details: { errors: outcome.errorCount, files: paths.length } });
        // 不止一个文件时，每条说明前面写明是哪个文件的哪一行（界面按“第 N 行：说明”显示，这里把行号并进说明里）。
        const errors = outcome.errors.map((item) => (item.file
          ? { row: null, file: item.file, fileRow: item.row, message: `「${item.file}」${item.row ? `第 ${item.row} 行` : ''}：${item.message}` } : item));
        return { status: 'rejected', errorCount: outcome.errorCount, errors,
          message: `「${tableLabel}」有 ${outcome.errorCount} 处不合格，未导入${rejectedNote(outcome)}` };
      }
      const stamp = now().toISOString();
      const hadRun = Boolean(catalog.getRun());
      let moved = null;
      let peerStaleFiles = [];
      try {
        const entry = { kind, fileName, sha256: outcome.sha256, rowCount: outcome.rowCount, originals: outcome.originals, clears, ...entryOf(outcome, stamp) };
        // 几个文件合成的逐个记下来：存下的原始文件以后丢了其中几个，还说得出是哪几个。
        if (paths.length > 1) entry.data = { files: outcome.files.map((file) => ({ fileName: file.name, sha256: file.sha256, rowCount: file.rows, importedAt: stamp })), ...entry.data };
        store.placeOriginals(stagingDir, outcome.originals);
        if (outcome.fileName) {
          entry.fileRelPath = store.placeFile(stagingDir, outcome.fileName, 'inputs');
          moved = store.resolveRel(entry.fileRelPath);
        }
        const replaced = catalog.replaceInput(entry, stamp);
        moved = null;
        store.removeRels(replaced.staleFiles);
        peerStaleFiles = replaced.peerStaleFiles || [];
        removePeerFiles(peerStaleFiles);
      } finally {
        if (moved) store.removeQuietly(moved);
      }
      const peerRun = peerStaleFiles.length > 0;
      log({ level: 'info', message: `${label}：已导入${tableLabel}`, details: { rows: outcome.rowCount, files: paths.length, originals: outcome.originals.length,
        runDiscarded: hadRun, ...(peerRun ? { peerRunDiscarded: true } : {}) } });
      return { status: 'success', kind, rowCount: outcome.rowCount, fileCount: paths.length, runDiscarded: hadRun, warning: warningOf(outcome),
        message: `已导入「${tableLabel}」，${paths.length > 1 ? `${paths.length} 个文件` : ''}共 ${outcome.rowCount} 行${noteOf(outcome)}${discardNote({ own: hadRun, peerRun, viewer }, '，请重新运行')}` };
    }));
    if (!['busy', 'cancelled'].includes(result.status) && !isDelivered()) lane.missedImport = { id: randomUUID(), viewer, ...result };
    return result;
  }
  // 没能显示的导入结果：只在发起它的那个功能的界面补上，不然会把“原运行结果已作废”说成别的功能的。
  function missedImport() {
    const missed = lane.missedImport;
    if (!missed || missed.viewer !== id) return null;
    const { viewer: _viewer, ...result } = missed;
    return result;
  }

  // 写出一个结果文件：保存位置不对时返回说明；work(expectedTarget) 做具体的导出，返回后台线程的 { rows, files, … }。
  function exportTo(targetPath, work) {
    return exclusive('export', async () => {
      const { expectedTarget, problem } = checkTarget(targetPath, dataRoots);
      return problem || work(expectedTarget);
    });
  }
  // partsNote：拆成多个文件时接在说明后面的话；extra：接在行数后面的话（附表里的另计）。
  function exportedResult(outcome, targetPath, { partsNote = '', extra = '' } = {}) {
    const names = outcome.files.map((item) => path.basename(item));
    return { status: 'success', filePath: outcome.files[0], files: outcome.files, rows: outcome.rows, message: outcome.files.length === 1
      ? `已导出 ${outcome.rows} 行${extra}：${targetPath}`
      : `已导出 ${outcome.rows} 行${extra}。行数超过单个文件的上限，拆成了 ${names.length} 个文件：${names[0]} … ${names[names.length - 1]}（在 ${path.dirname(targetPath)}）${partsNote}` };
  }

  // 原始文件：files() 给出当前的一览（listOriginalFiles 的结果）；sourceOf(item) 给出它存在哪里。
  const originalGone = () => ({ status: 'error', message: '原始文件不存在或已变更，请刷新后重试' });
  function resolveOriginal(files, itemId) {
    const item = files.find((entry) => entry.stored && entry.id === itemId);
    if (!item) return originalGone();
    const name = fileSafe(item.fileName) || originalName(item.sha256);
    return { status: 'success', defaultFileName: /\.xlsx$/i.test(name) ? name : `${name}.xlsx` };
  }
  function exportOriginal({ files, itemId, targetPath, sourceOf = (item) => store.originalPath(item.sha256) }) {
    return exportTo(targetPath, async (expectedTarget) => {
      const item = files().find((entry) => entry.stored && entry.id === itemId);
      if (!item) return originalGone();
      const outcome = await lane.runWorker('export-original', { sourcePath: sourceOf(item), sha256: item.sha256, targetPath, expectedTarget });
      log({ level: 'info', message: `${label}：导出原始文件`, details: { kind: item.kind, bytes: outcome.sizeBytes } });
      return { status: 'success', filePath: targetPath, files: outcome.files, message: `已导出：${targetPath}` };
    });
  }

  // 设置类写入：与后台任务互斥；写设置与作废未确认的运行结果在同一个主库事务里，失败时两者都不生效
  // （不会出现“提示保存失败、新设置却已生效”）。work 只做校验，返回 { write, entry, ...结果 }；
  // shared：两个功能共用的设置，两边未确认的结果都作废。
  function saveSetting(work, { shared = false } = {}) {
    return exclusive('settings', async () => {
      const { write, entry, ...result } = work();
      if (result.status !== 'success') return result;
      let runFile;
      let peerStaleFiles = [];
      if (shared) ({ runFile, peerStaleFiles = [] } = catalog.discardRunsWith(write));
      else runFile = catalog.discardRunWith(write);
      store.removeRels([runFile]);
      removePeerFiles(peerStaleFiles);
      log(entry);
      return { ...result, runDiscarded: Boolean(runFile) };
    });
  }

  // 删除：已确认的批次、待确认的运行结果、已导入的输入表。都带着界面上看到的那一份的标识，已经变了就不删。
  // 先在主库事务里删登记，再删文件（没删掉的由启动清理处理）；批次号不重复使用。
  //   inputLabels：本功能目录里登记的输入表与名称；clearsOf(kind)：随它一起清掉的，clearedNote(kind) 是接在说明后面的话；
  //   batchDetails / runDetails(stats)：日志里另记的统计。
  function deleteData({ target, viewer = id, ...request }, { inputLabels, clearsOf = () => [], clearedNote = () => '', batchDetails = () => ({}), runDetails = () => ({}) }) {
    const deleters = {
      batch({ batchId }) {
        const batch = catalog.getBatch(Number(batchId));
        const rel = batch ? catalog.deleteBatch(batch.id) : null;
        if (!rel) return null;
        store.removeRels([rel]);
        log({ level: 'info', message: `${label}：已删除批次`, details: { batchNo: batch.batchNo, confirmedAt: batch.confirmedAt, ...batchDetails(batch.stats) } });
        return { message: `已删除批次 ${batch.batchNo}` };
      },
      run({ revision }) {
        const run = catalog.getRun();
        const rel = run && revisionOf(run) === revision ? catalog.deleteRun(run.fileRelPath) : null;
        if (!rel) return null;
        store.removeRels([rel]);
        log({ level: 'info', message: `${label}：已删除待确认的运行结果`, details: { period: run.period, ...runDetails(run.stats) } });
        return { message: `已删除 ${run.period} 待确认的运行结果` };
      },
      input({ kind, importedAt }) {
        const cleared = clearedNote(kind);
        const outcome = Object.hasOwn(inputLabels, String(kind)) ? catalog.deleteInput({ kind, importedAt: String(importedAt || ''), clears: clearsOf(kind) }) : null;
        if (!outcome) return null;
        store.removeRels(outcome.staleFiles);
        removePeerFiles(outcome.peerStaleFiles);
        const peerRun = Boolean(outcome.peerStaleFiles && outcome.peerStaleFiles.length);
        log({ level: 'info', message: `${label}：已删除${inputLabels[kind]}`, details: { runDiscarded: outcome.runDiscarded, ...(peerRun ? { peerRunDiscarded: true } : {}) } });
        return { runDiscarded: outcome.runDiscarded, message: `已删除「${inputLabels[kind]}」${cleared}${discardNote({ own: outcome.runDiscarded, peerRun, viewer })}` };
      }
    };
    return exclusive('delete', async () => {
      if (!Object.hasOwn(deleters, String(target))) return { status: 'error', message: '删除类型无效' };
      const outcome = deleters[target](request);
      return outcome ? { status: 'success', ...outcome } : { status: 'error', message: '要删除的数据不存在或已变更，未删除，请刷新后重试' };
    });
  }

  return Object.freeze({ id, label, log, store, initialize, busy, exclusive, importTable, missedImport, exportTo, exportedResult, resolveOriginal, exportOriginal,
    saveSetting, deleteData });
}

module.exports = { ADJUSTMENT_KIND, TASK_LABELS, STAGES, stageOf, notReady, pickRequest, createFeatureRuntime, listOriginalFiles, originalWarning, failure, digest, stampText, naturalCompare, fileSafe, revisionOf };
