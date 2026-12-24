'use strict';

// 平盘对账（重做）· 第一阶段「平盘订单销账处理」的服务：编排导入、渠道分工、账期、配置、运行、回导调整、结果确认、
// 导出、原始文件、删除与数据管理。同一时间只做一件事，其余请求返回忙碌。重活在后台线程（worker.js）里做；这里只管目录表、
// 文件改名与清理。存储与口径见 README 与 changes/v3.2.34/feat/position-order-writeoff/{spec,techdoc}.md；
// 原始文件、删除与整批确认状态见 changes/v3.2.36/feat/position-writeoff-feedback/{spec,techdoc}.md。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { memoryCarrierAdmission } = require('../memory-activity');
const {
  FEATURE_NAME, INPUT_KINDS, INPUT_ORDER, INPUT_LABELS, WRITEOFF_HEADERS, STATEMENT_HEADERS, MATCHING_EXTRA_HEADERS,
  MATCHING_DEFAULTS, MATCH_FIELDS, WRITEOFF_TYPE_OPTIONS, LINK_ID_FIELDS, RULE_OPERATORS, PAIRABLE_ORDER_TYPES, HIT_LABELS,
  W, PERIOD_RE, batchNo: formatBatchNo
} = require('../../backend/position-recon/definitions');
const { textOf } = require('../../backend/position-recon/cells');
const { normalizeConfig, defaultConfig, PARTIAL_SEPARATOR, PARTIAL_START_MAX, MAX_TOLERANCE_DAYS, parseStoredConfig } = require('../../backend/position-recon/match-rules');
const { openReadonly, readMeta } = require('../../backend/position-recon/files');
const { FEATURE_FILTER_SEPARATOR_LABELS } = require('../../backend/file-service/feature-filter');
const { targetIdentity, isInsideDirectory } = require('../biz-op-check/target-identity');
const { ORIGINAL_NAME, STAGED_DIR, originalName, saveFailure } = require('./originals');

const WORKER_PATH = path.join(__dirname, 'worker.js');
const WORKER_HEAP_MB = 384;
const SUBDIRS = Object.freeze(['inputs', 'runs', 'batches']);
const REL_PATH = /^(inputs|runs|batches)\/[0-9a-f-]{36}\.sqlite$/;
const MODULE_FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.sqlite$/;
const TASK_LABELS = Object.freeze({ import: '导入文件', run: '运行', adjust: '读取调整', confirm: '确认结果', export: '导出文件', settings: '保存设置', delete: '删除数据' });
// 同一个关联ID 被不止一对共用时的提醒（差错中心会把这些行当成同一组）。
const sharedLinkNote = (stats) => (stats && stats.sharedLinkIds ? `；有 ${stats.sharedLinkIds} 个关联ID 被两行以上共用，请核对` : '');
const unbalancedNote = (stats) => (stats && stats.unbalancedLinkIds
  ? `；调整后有 ${stats.unbalancedLinkIds} 个关联ID 下只有一行，或两行不是同一渠道、同一订单类型里买卖相反互抵的一对，请核对` : '');
const sourceNote = (source) => ({ other: '；这份文件是另一次运行导出的，不是当前这份结果的，请核对是否选错了文件',
  unknown: '；文件里没有运行标识，看不出是不是当前这份结果导出的，请核对文件是否选对' }[source] || '');
const undatedNote = (stats) => (stats && stats.undated ? `；有 ${stats.undated} 行的账单日期无法识别，模糊命中时不能按日期就近取对方行（设了日期差额边界时这些行不会模糊命中）` : '');
const SETTING_KEYS = Object.freeze({
  selection: 'position_recon_assignment_selection_v1',
  period: 'position_recon_period_v1',
  config: 'position_recon_writeoff_config_v1',
  // 是否存储原始导入文件：没存过时按勾选算。不参与指纹，改它不影响运行结果。
  keepOriginals: 'position_recon_keep_original_v1'
});
const ADJUSTMENT_KIND = 'adjustment';
const ORIGINAL_KINDS = Object.freeze([...INPUT_ORDER, ADJUSTMENT_KIND]);
const ORIGINAL_LABELS = Object.freeze({ ...INPUT_LABELS, [ADJUSTMENT_KIND]: '待确认表（调整）' });
const PAGE_LIMIT = 500;
const STAGES = Object.freeze({ MISSING: 'missing-inputs', ASSIGNMENT: 'need-assignment', PERIOD: 'need-period', READY: 'ready',
  PENDING: 'pending-confirm', CONFIRMED: 'confirmed' });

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

// 分工表里某一列取某个值的换汇渠道（按表内顺序去重）。
function channelsOf(assignment, selection) {
  if (!assignment || !selection) return [];
  const index = assignment.columns.indexOf(selection.column);
  if (index < 0) return [];
  const channels = [];
  for (const row of assignment.rows) if (row.values[index] === selection.value && !channels.includes(row.channel)) channels.push(row.channel);
  return channels;
}
function assignmentOptions(assignment) {
  if (!assignment) return [];
  return assignment.columns.map((column, index) => {
    const values = [];
    for (const row of assignment.rows) if (row.values[index] && !values.includes(row.values[index])) values.push(row.values[index]);
    return { column, values: values.map((value) => ({ value, channels: channelsOf(assignment, { column, value }) })) };
  });
}

// exportPartRows：导出时单个文件的行数上限，只给测试用（不给则用 export-task.js 的 PART_ROWS）。
function createPositionReconService({ catalog, settings, userDataDir, log: writeLog = () => {}, now = () => new Date(), exportPartRows,
  workerFactory = (_filename, options) => memoryCarrierAdmission(null).observe(new Worker(WORKER_PATH, options)) }) {
  const root = path.join(userDataDir, 'run-data', 'position-recon');
  const dirs = Object.fromEntries([...SUBDIRS, 'originals', 'staging'].map((name) => [name, path.join(root, name)]));
  let active = null;
  let initialized = false;
  const log = (entry) => writeLog({ ...entry, details: detailLines(entry.details) });

  const resolveRel = (rel) => {
    if (!REL_PATH.test(rel)) throw Object.assign(new Error('数据文件路径无效'), { code: 'POSITION_RECON_DATA_FILE_INVALID' });
    return path.join(root, ...rel.split('/'));
  };
  const removeQuietly = (filePath) => {
    for (const suffix of ['', '-journal']) { try { fs.rmSync(`${filePath}${suffix}`, { force: true }); } catch (_error) { /* 下次启动清理 */ } }
  };
  const removeRels = (rels) => { for (const rel of rels) if (rel && REL_PATH.test(rel)) removeQuietly(resolveRel(rel)); };

  const originalPath = (sha256) => path.join(dirs.originals, originalName(sha256));
  const keepOriginals = () => settings.get(SETTING_KEYS.keepOriginals) !== 'false';
  // 后台线程存进 staging 的原始文件改名到位。内容相同的已经在了也照样换成这一份（摘要刚核对过）。
  function placeOriginals(stagingDir, originals) {
    for (const sha256 of new Set((originals || []).map((item) => item.sha256))) {
      try { fs.renameSync(path.join(stagingDir, STAGED_DIR, originalName(sha256)), originalPath(sha256)); } catch (error) { throw saveFailure(error); }
    }
  }
  // 删掉没有归属的原始文件。每次写操作之后（不论成败）与启动时各做一次；读不出登记时不删。
  function sweepOriginals() {
    try {
      const used = new Set(catalog.listOriginalRefs().map((item) => originalName(item.sha256)));
      for (const name of fs.readdirSync(dirs.originals)) if (ORIGINAL_NAME.test(name) && !used.has(name)) removeQuietly(path.join(dirs.originals, name));
    } catch (_error) { /* 下次再清理 */ }
  }

  function readJsonSetting(key) {
    const raw = settings.get(key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_error) { return null; }
  }

  // 启动清理：清空 staging；删除目录表没有登记的本模块文件；目录表登记了但文件确实已丢失的行删除并记日志。
  function initialize() {
    if (initialized) return;
    try { fs.rmSync(dirs.staging, { recursive: true, force: true }); } catch (_error) {
      log({ level: 'warning', message: `${FEATURE_NAME}：上次的临时文件暂时无法删除，下次启动时再清理` });
    }
    for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
    const entries = catalog.listFiles();
    const known = new Set(entries.map((entry) => entry.fileRelPath));
    let foreign = 0;
    for (const sub of SUBDIRS) {
      for (const name of fs.readdirSync(dirs[sub])) {
        if (known.has(`${sub}/${name}`) || (name.endsWith('-journal') && known.has(`${sub}/${name.slice(0, -8)}`))) continue;
        if (MODULE_FILE_NAME.test(name) || MODULE_FILE_NAME.test(name.replace(/-journal$/, ''))) removeQuietly(path.join(dirs[sub], name));
        else foreign += 1;
      }
    }
    foreign += fs.readdirSync(dirs.originals).filter((name) => !ORIGINAL_NAME.test(name)).length;
    if (foreign) log({ level: 'warning', message: `${FEATURE_NAME}：数据目录里有 ${foreign} 个不是本模块生成的文件，已保留未删除` });
    const lost = [];
    let unreadable = 0;
    for (const entry of entries) {
      if (!REL_PATH.test(entry.fileRelPath)) { lost.push(entry); continue; }
      try { fs.statSync(resolveRel(entry.fileRelPath)); } catch (error) {
        if (error && error.code === 'ENOENT') lost.push(entry);
        else unreadable += 1;
      }
    }
    if (unreadable) log({ level: 'warning', message: `${FEATURE_NAME}：${unreadable} 个数据文件暂时无法读取，已保留` });
    if (lost.length) {
      removeRels(catalog.removeEntries(lost).staleFiles);
      log({ level: 'warning', message: `${FEATURE_NAME}：${lost.length} 个数据文件已丢失，已从列表移除`, details: {
        inputs: lost.filter((entry) => entry.kind === 'input').length, runs: lost.filter((entry) => entry.kind === 'run').length,
        batches: lost.filter((entry) => entry.kind === 'batch').length } });
    }
    catalog.pruneOriginalRefs();
    const missing = [...new Set(catalog.listOriginalRefs().map((item) => item.sha256))].filter((sha256) => {
      try { fs.statSync(originalPath(sha256)); return false; } catch (error) { return Boolean(error) && error.code === 'ENOENT'; }
    });
    if (missing.length) {
      catalog.pruneOriginalRefs(missing);
      log({ level: 'warning', message: `${FEATURE_NAME}：${missing.length} 个存储的原始文件已丢失，已从列表移除` });
    }
    sweepOriginals();
    initialized = true;
  }

  // 导入做完时发起它的窗口已经关掉（macOS 上可以关掉窗口再打开）：结果留在这里，由下一个窗口显示。开始做别的事时清掉。
  let missedImport = null;

  async function exclusive(kind, work) {
    if (active) return { status: 'busy', message: `正在${TASK_LABELS[active.kind]}，请稍候` };
    missedImport = null;
    active = { kind, cancel: null, cancelRequested: false };
    try {
      initialize();
      return await work();
    } catch (error) {
      return failure(error);
    } finally {
      if (initialized && kind !== 'export') sweepOriginals();
      active = null;
    }
  }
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
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_error) {
        log({ level: 'warning', message: `${FEATURE_NAME}：临时目录清理失败，下次启动时清理` });
      }
    }
  }

  // 当前的输入、分工、账期与配置。selection 只在分工表里仍找得到该列该值时有效。
  function snapshot() {
    const inputs = new Map(catalog.listInputs().map((item) => [item.kind, item]));
    const assignment = inputs.get(INPUT_KINDS.ASSIGNMENT) ? inputs.get(INPUT_KINDS.ASSIGNMENT).data : null;
    const stored = readJsonSetting(SETTING_KEYS.selection);
    const selection = stored && typeof stored.column === 'string' && typeof stored.value === 'string'
      && channelsOf(assignment, stored).length ? { column: stored.column, value: stored.value } : null;
    const storedPeriod = settings.get(SETTING_KEYS.period);
    const period = typeof storedPeriod === 'string' && PERIOD_RE.test(storedPeriod) ? storedPeriod : null;
    let config;
    let configError = null;
    // 存过但读不出来、结构不完整时不改用默认值运行（见 parseStoredConfig）。
    try { config = parseStoredConfig(settings.get(SETTING_KEYS.config)); } catch (error) {
      config = defaultConfig();
      configError = error && error.message ? error.message : String(error);
    }
    const channels = channelsOf(assignment, selection);
    const fingerprint = digest({ inputs: INPUT_ORDER.map((kind) => (inputs.get(kind) ? [kind, inputs.get(kind).sha256, inputs.get(kind).importedAt] : [kind])),
      // 配置无效时指纹里记的是“无效”：此前的运行结果、批次都不算当前的，不能照着默认配置去调整或确认。
      selection, channels, period, config: configError ? { invalid: configError } : config });
    return { inputs, assignment, selection, channels, period, config, configError, fingerprint };
  }
  function stageOf(snap, run, latest) {
    if (INPUT_ORDER.some((kind) => !snap.inputs.has(kind))) return STAGES.MISSING;
    if (!snap.selection) return STAGES.ASSIGNMENT;
    if (!snap.period) return STAGES.PERIOD;
    if (run) return STAGES.PENDING;
    if (latest && latest.inputFingerprint === snap.fingerprint) return STAGES.CONFIRMED;
    return STAGES.READY;
  }
  // revision：这份运行结果的标识（每次运行、每次回导调整都会换一份结果文件）。确认时带回来，核对确认的就是界面上显示的那一份。
  const revisionOf = (run) => path.basename(run.fileRelPath, '.sqlite');
  const runView = (run) => (run ? { period: run.period, channels: run.channels, stats: run.stats, adjustments: run.adjustments, adjustFile: run.stats.adjustFile || null, createdAt: run.createdAt,
    revision: revisionOf(run) } : null);
  const batchView = (batch) => (batch ? { id: batch.id, batchNo: batch.batchNo, period: batch.period, version: batch.version,
    channels: batch.channels, stats: batch.stats, confirmedAt: batch.confirmedAt } : null);
  // 运行结果与当前输入不符（正常不会出现：换输入、改设置时已作废）时不再使用。这里只判断、不删除：
  // 查询不改数据；留下的那一行在下次运行、换输入或改设置时被替换或作废。
  function currentRun(snap) {
    const run = catalog.getRun();
    return run && run.inputFingerprint === snap.fingerprint ? run : null;
  }

  // 对账单没有可查重的键，只能说明、不能断定是重复（spec I24）。行数随这份对账单存着，换掉它之前一直提示。
  const repeatedWarning = (item) => (item && item.kind === INPUT_KINDS.STATEMENT && item.data && item.data.repeatedRows
    ? `有 ${item.data.repeatedRows} 行数据在不止一个文件里出现（每一列都相同），匹配表会各算一次。请核对是否选了时间范围重叠的两份导出，是的话请去掉重复的部分重新导入` : '');

  function getState() {
    initialize();
    const snap = snapshot();
    const run = active && ['run', 'confirm', 'adjust'].includes(active.kind) ? catalog.getRun() : currentRun(snap);
    // 主面板指向的批次：确认时的输入与设置和现在完全相同的最近一个（中间确认过别的分工、账期也找得回来，spec I18）；没有则给最近一个。
    const latest = catalog.latestBatchFor(snap.fingerprint) || catalog.latestBatch();
    return { status: 'success', busy: active ? active.kind : null, stage: stageOf(snap, run, latest),
      inputs: INPUT_ORDER.map((kind) => {
        const item = snap.inputs.get(kind);
        return { kind, label: INPUT_LABELS[kind], imported: Boolean(item), fileName: item ? item.fileName : null,
          rowCount: item ? item.rowCount : null, importedAt: item ? item.importedAt : null, warning: repeatedWarning(item) };
      }),
      selection: snap.selection, channels: snap.channels, period: snap.period, configError: snap.configError,
      run: runView(run), latestBatch: batchView(latest), missedImport, keepOriginals: keepOriginals() };
  }

  // filePaths：一张表可以由多个 xlsx 文件合成（分工表只能一个）。各文件按文件名排好再接续，与选择时的先后无关。
  // isDelivered：做完时发起它的窗口还在不在。
  async function importFile({ isDelivered = () => true, ...request }) {
    const result = await exclusive('import', () => importInto(request));
    if (!['busy', 'cancelled'].includes(result.status) && !isDelivered()) missedImport = { id: randomUUID(), ...result };
    return result;
  }
  function importInto({ kind, filePath, filePaths }) {
    return withStaging(async (stagingDir) => {
      if (!INPUT_ORDER.includes(kind)) return { status: 'error', message: '导入类型无效' };
      const paths = [...new Set(Array.isArray(filePaths) && filePaths.length ? filePaths : [filePath])]
        .sort((left, right) => naturalCompare(path.basename(left), path.basename(right)) || naturalCompare(left, right));
      if (!paths.length || paths.some((item) => typeof item !== 'string' || !item)) return { status: 'error', message: '没有要导入的文件' };
      if (kind === INPUT_KINDS.ASSIGNMENT && paths.length > 1) return { status: 'error', message: '平盘渠道分工表一次只能导入一个文件' };
      const fileName = paths.length === 1 ? path.basename(paths[0]) : `${path.basename(paths[0])} 等 ${paths.length} 个文件`;
      const outcome = await runWorker('import', { kind, filePaths: paths, stagingDir, keepOriginals: keepOriginals() });
      if (active.cancelRequested) return { status: 'cancelled', message: '已取消导入' };
      if (outcome.status === 'rejected') {
        log({ level: 'warning', message: `${FEATURE_NAME}：${INPUT_LABELS[kind]}未通过校验，未导入`, details: { errors: outcome.errorCount, files: paths.length } });
        // 不止一个文件时，每条说明前面写明是哪个文件的哪一行（界面按“第 N 行：说明”显示，这里把行号并进说明里）。
        const errors = outcome.errors.map((item) => (item.file
          ? { row: null, file: item.file, fileRow: item.row, message: `「${item.file}」${item.row ? `第 ${item.row} 行` : ''}：${item.message}` } : item));
        return { status: 'rejected', errorCount: outcome.errorCount, errors,
          message: `「${INPUT_LABELS[kind]}」有 ${outcome.errorCount} 处不合格，未导入` };
      }
      const stamp = now().toISOString();
      const hadRun = Boolean(catalog.getRun());
      let moved = null;
      try {
        const entry = { kind, fileName, sha256: outcome.sha256, rowCount: outcome.rowCount, originals: outcome.originals };
        placeOriginals(stagingDir, outcome.originals);
        if (kind === INPUT_KINDS.ASSIGNMENT) entry.data = outcome.assignment;
        else {
          if (outcome.repeatedRows) entry.data = { repeatedRows: outcome.repeatedRows };
          entry.fileRelPath = `inputs/${outcome.fileName}`;
          fs.renameSync(path.join(stagingDir, outcome.fileName), resolveRel(entry.fileRelPath));
          moved = resolveRel(entry.fileRelPath);
        }
        const { staleFiles } = catalog.replaceInput(entry, stamp);
        moved = null;
        removeRels(staleFiles);
      } finally {
        if (moved) removeQuietly(moved);
      }
      log({ level: 'info', message: `${FEATURE_NAME}：已导入${INPUT_LABELS[kind]}`, details: { rows: outcome.rowCount, files: paths.length, originals: outcome.originals.length, runDiscarded: hadRun } });
      return { status: 'success', kind, rowCount: outcome.rowCount, fileCount: paths.length, runDiscarded: hadRun,
        warning: repeatedWarning({ kind, data: { repeatedRows: outcome.repeatedRows } }),
        message: `已导入「${INPUT_LABELS[kind]}」，${paths.length > 1 ? `${paths.length} 个文件` : ''}共 ${outcome.rowCount} 行${hadRun ? '；原运行结果已作废，请重新运行' : ''}` };
    });
  }

  function getAssignment() {
    initialize();
    const snap = snapshot();
    const item = snap.inputs.get(INPUT_KINDS.ASSIGNMENT);
    return { status: 'success', imported: Boolean(item), fileName: item ? item.fileName : null, importedAt: item ? item.importedAt : null,
      rowCount: item ? item.rowCount : 0, options: assignmentOptions(snap.assignment), selection: snap.selection, channels: snap.channels };
  }
  // 设置类写入：与后台任务互斥；写设置与作废未确认的运行结果（spec I12）在同一个主库事务里，
  // 失败时两者都不生效（不会出现“提示保存失败、新设置却已生效”）。work 只做校验，返回 { key, value, entry, ...结果 }。
  function saveSetting(work) {
    return exclusive('settings', async () => {
      const { key, value, entry, ...result } = work(snapshot());
      if (result.status !== 'success') return result;
      const runFile = catalog.discardRunWith(() => settings.set(key, value));
      removeRels([runFile]);
      log(entry);
      return { ...result, runDiscarded: Boolean(runFile) };
    });
  }
  function saveAssignment({ column, value }) {
    return saveSetting((snap) => {
      const selection = { column: String(column ?? ''), value: String(value ?? '') };
      const channels = channelsOf(snap.assignment, selection);
      if (!snap.assignment) return { status: 'error', message: '请先导入平盘渠道分工表' };
      if (!channels.length) return { status: 'error', message: '所选分工在分工表里没有对应的换汇渠道' };
      return { status: 'success', selection, channels, message: `渠道分工已保存，共 ${channels.length} 个换汇渠道`,
        key: SETTING_KEYS.selection, value: JSON.stringify(selection),
        entry: { level: 'info', message: `${FEATURE_NAME}：已设置渠道分工`, details: { channels: channels.length } } };
    });
  }
  function savePeriod({ period }) {
    return saveSetting(() => {
      if (typeof period !== 'string' || !PERIOD_RE.test(period)) return { status: 'error', message: '请选择有效的对账账期' };
      return { status: 'success', period, message: `对账账期已设为 ${period}`, key: SETTING_KEYS.period, value: period,
        entry: { level: 'info', message: `${FEATURE_NAME}：已设置对账账期`, details: { period } } };
    });
  }
  function getConfig() {
    initialize();
    const snap = snapshot();
    return { status: 'success', config: snap.config, configError: snap.configError, channels: snap.channels,
      options: { orderTypes: [...PAIRABLE_ORDER_TYPES], writeoffTypes: WRITEOFF_TYPE_OPTIONS, linkIdFields: [...LINK_ID_FIELDS],
        operators: [...RULE_OPERATORS], fields: [...MATCH_FIELDS], separators: FEATURE_FILTER_SEPARATOR_LABELS,
        partialSeparator: PARTIAL_SEPARATOR, partialStartMax: PARTIAL_START_MAX, maxToleranceDays: MAX_TOLERANCE_DAYS } };
  }
  function saveConfig({ config }) {
    return saveSetting(() => {
      let normalized;
      try { normalized = normalizeConfig(config); } catch (error) {
        if (error && error.code === 'POSITION_RECON_CONFIG_INVALID') return { status: 'error', message: error.message };
        throw error;
      }
      return { status: 'success', config: normalized, message: '配置已保存', key: SETTING_KEYS.config, value: JSON.stringify(normalized),
        entry: { level: 'info', message: `${FEATURE_NAME}：已保存销账处理配置`, details: { channelProfiles: Object.keys(normalized.channels).length } } };
    });
  }

  // 只管之后的导入存不存原始文件：不改运行结果，已经存下的也不动。
  function saveImportOptions({ keepOriginals: keep } = {}) {
    return exclusive('settings', async () => {
      if (typeof keep !== 'boolean') return { status: 'error', message: '设置无效' };
      settings.set(SETTING_KEYS.keepOriginals, String(keep));
      log({ level: 'info', message: `${FEATURE_NAME}：已设置是否存储原始导入文件`, details: { keepOriginals: keep } });
      return { status: 'success', keepOriginals: keep, message: keep ? '已保存，之后导入的文件会存储原始文件' : '已保存，之后导入的文件不再存储原始文件' };
    });
  }

  function notReady(snap, stage) {
    if (stage === STAGES.MISSING) {
      const missing = INPUT_ORDER.filter((kind) => !snap.inputs.has(kind)).map((kind) => INPUT_LABELS[kind]);
      return { status: 'missing-inputs', missing, message: `请先导入：${missing.join('、')}` };
    }
    if (stage === STAGES.ASSIGNMENT) return { status: 'need-assignment', message: '请先选择渠道分工' };
    if (stage === STAGES.PERIOD) return { status: 'need-period', message: '请先设置对账账期' };
    return null;
  }

  function run() {
    return exclusive('run', async () => {
      const snap = snapshot();
      const blocked = notReady(snap, stageOf(snap, null, null));
      if (blocked) return blocked;
      if (snap.configError) return { status: 'error', message: `销账处理配置无效，请到「配置/数据管理」检查：${snap.configError}` };
      const started = Date.now();
      return withStaging(async (stagingDir) => {
        const fileName = `${randomUUID()}.sqlite`;
        const stats = await runWorker('run', { sourcePath: resolveRel(snap.inputs.get(INPUT_KINDS.SOURCE).fileRelPath),
          statementPath: resolveRel(snap.inputs.get(INPUT_KINDS.STATEMENT).fileRelPath), channels: snap.channels, config: snap.config,
          resultPath: path.join(stagingDir, fileName) });
        const fileRelPath = `runs/${fileName}`;
        fs.renameSync(path.join(stagingDir, fileName), resolveRel(fileRelPath));
        try {
          const { staleFile } = catalog.saveRun({ period: snap.period, channels: snap.channels, stats, inputFingerprint: snap.fingerprint, fileRelPath },
            now().toISOString());
          removeRels([staleFile]);
        } catch (error) {
          removeQuietly(resolveRel(fileRelPath));
          throw error;
        }
        log({ level: 'info', message: `${FEATURE_NAME}：运行完成`, details: { period: snap.period, channels: snap.channels.length, rows: stats.rows,
          participated: stats.participated, precise: stats.precise, fuzzy: stats.fuzzy, missed: stats.missed, elapsedMs: Date.now() - started } });
        return { status: 'success', run: runView(catalog.getRun()),
          message: `运行完成：所选渠道共 ${stats.rows} 行，待销账 ${stats.participated} 行，精准命中 ${stats.precise} 行，模糊命中 ${stats.fuzzy} 行，未命中 ${stats.missed} 行${sharedLinkNote(stats)}${undatedNote(stats)}` };
      });
    });
  }

  function importAdjustments({ filePath }) {
    return exclusive('adjust', () => withStaging(async (stagingDir) => {
      const run = currentRun(snapshot());
      if (!run) return { status: 'error', message: '没有待确认的运行结果，请先运行' };
      const fileName = `${randomUUID()}.sqlite`;
      const outcome = await runWorker('adjust', { runPath: resolveRel(run.fileRelPath), filePath, stagingDir,
        resultPath: path.join(stagingDir, fileName), keepOriginals: keepOriginals() });
      if (outcome.status === 'rejected') {
        return { status: 'rejected', errorCount: outcome.errorCount, errors: outcome.errors,
          message: `调整内容有 ${outcome.errorCount} 处不合格，未采用；原先读入的调整保持不变` };
      }
      // 新结果文件到位后在一个主库事务里切换；失败时删掉新文件，原结果与原调整不变。
      const fileRelPath = `runs/${fileName}`;
      // 最近一次回导的文件：里面没有调整的也记下来——它同样会清空此前的调整，来源不对时一样要说明（spec I29）。
      const adjustFile = { fileName: path.basename(filePath), source: outcome.summary.source, rows: outcome.summary.rows,
        replacedRows: run.adjustments ? run.adjustments.rows : 0 };
      placeOriginals(stagingDir, outcome.originals);
      fs.renameSync(path.join(stagingDir, fileName), resolveRel(fileRelPath));
      try {
        const { staleFile } = catalog.replaceRunFile({ expectedFile: run.fileRelPath, fileRelPath, originals: outcome.originals, adjustedAt: now().toISOString(),
          adjustments: outcome.summary.rows ? { ...outcome.summary, fileName: path.basename(filePath) } : null,
          stats: { ...outcome.stats, emptyChannels: run.stats.emptyChannels || [], undated: run.stats.undated || 0, adjustFile } });
        removeRels([staleFile]);
      } catch (error) {
        removeQuietly(resolveRel(fileRelPath));
        throw error;
      }
      log({ level: 'info', message: `${FEATURE_NAME}：已读取调整`, details: outcome.summary });
      const { rows, added, changed, cancelled, halfPairs } = outcome.summary;
      const replaced = run.adjustments ? `（替换了此前读入的 ${run.adjustments.rows} 行调整）` : '';
      return { status: 'success', summary: outcome.summary, run: runView(catalog.getRun()), message: rows
        ? `已读取 ${rows} 行调整${replaced}：新增销账 ${added} 行，改值 ${changed} 行，取消销账 ${cancelled} 行${halfPairs ? `；其中 ${halfPairs} 行只调整了一对中的一行，请核对另一行` : ''}${sharedLinkNote(outcome.stats)}${unbalancedNote(outcome.stats)}${sourceNote(outcome.summary.source)}`
        : `「调整销账订单」里没有数据${run.adjustments ? `，已清空此前读入的 ${run.adjustments.rows} 行调整，恢复为自动配对的结果（将销账 ${outcome.stats.writtenOff} 行）` : '，没有调整'}${sourceNote(outcome.summary.source)}` };
    }));
  }

  // revision：界面上显示的那份运行结果的标识；给了就须与当前这份一致（期间重跑过、调整过则不确认）。
  function confirm({ revision } = {}) {
    return exclusive('confirm', async () => {
      const snap = snapshot();
      const run = currentRun(snap);
      if (!run) return { status: 'error', message: '没有待确认的运行结果，请先运行' };
      if (revision !== undefined && revision !== revisionOf(run)) {
        return { status: 'error', message: '运行结果在打开确认框之后已变化（重新运行或调整过），请关闭后重新点击【结果确认】核对' };
      }
      const version = catalog.nextVersion(run.period);
      const batchNo = formatBatchNo(run.period, version);
      return withStaging(async (stagingDir) => {
        const fileName = `${randomUUID()}.sqlite`;
        const stats = await runWorker('confirm', { runPath: resolveRel(run.fileRelPath), batchPath: path.join(stagingDir, fileName),
          batchNo, period: run.period, version });
        const fileRelPath = `batches/${fileName}`;
        fs.renameSync(path.join(stagingDir, fileName), resolveRel(fileRelPath));
        let saved;
        try {
          saved = catalog.confirmBatch({ period: run.period, version, batchNo, channels: run.channels, stats, inputFingerprint: run.inputFingerprint,
            inputs: INPUT_ORDER.map((kind) => { const item = snap.inputs.get(kind); return { kind, fileName: item.fileName, sha256: item.sha256, rowCount: item.rowCount }; }),
            fileRelPath, runFile: run.fileRelPath }, now().toISOString());
        } catch (error) {
          removeQuietly(resolveRel(fileRelPath));
          throw error;
        }
        removeRels([saved.runFile]);
        log({ level: 'info', message: `${FEATURE_NAME}：结果已确认`, details: { batchNo, writtenOff: stats.writtenOff, precise: stats.precise,
          fuzzy: stats.fuzzy, manual: stats.manual, adjustments: stats.adjustments } });
        return { status: 'success', batch: batchView(saved.batch),
          message: `已确认，批次 ${batchNo}：销账 ${stats.writtenOff} 行（精准 ${stats.precise}，模糊 ${stats.fuzzy}，人工调整 ${stats.manual}）${sharedLinkNote(stats)}${unbalancedNote(stats)}` };
      });
    });
  }

  // 数据来源：source 'run'（当前待确认结果）或 'batch'（已确认批次，batchId）。
  function resolveSource({ source, batchId }, snap) {
    if (source === 'run') {
      const run = currentRun(snap);
      return run ? { fileRelPath: run.fileRelPath, label: `${run.period}待确认`, kind: 'run' } : null;
    }
    const batch = catalog.getBatch(Number(batchId));
    return batch ? { fileRelPath: batch.fileRelPath, label: batch.batchNo, kind: 'batch', batchNo: batch.batchNo } : null;
  }

  // 主面板【导出文件】：待确认时导出待确认表，已确认时导出该批次的平盘订单销账表。只取文件名，不改数据。
  function resolveExport(request = {}) {
    initialize();
    const snap = snapshot();
    if (request.section) {
      const target = resolveSource(request, snap);
      if (!target) return { status: 'error', message: '数据不存在或已变更，请刷新后重试' };
      if (!['writeoff', 'matching'].includes(request.section)) return { status: 'error', message: '导出类型无效' };
      const name = request.section === 'writeoff' ? '平盘订单销账表' : '平盘对账单匹配表';
      return { status: 'success', mode: request.section,
        defaultFileName: `${name}_${fileSafe(target.label)}${request.channel ? `_${fileSafe(request.channel)}` : ''}.xlsx` };
    }
    const run = currentRun(snap);
    if (run) return { status: 'success', mode: 'pending', defaultFileName: `平盘订单销账待确认表_${run.period}_${stampText(now())}.xlsx` };
    const latest = catalog.latestBatchFor(snap.fingerprint);
    if (latest && stageOf(snap, null, latest) === STAGES.CONFIRMED) {
      return { status: 'success', mode: 'writeoff', batchId: latest.id, defaultFileName: `平盘订单销账表_${latest.batchNo}.xlsx` };
    }
    return { status: 'error', message: '还没有可导出的结果，请先点击【开始运行】' };
  }

  // 保存位置的检查：返回 { expectedTarget }；不能存到那里时返回 { problem }。
  function checkTarget(targetPath) {
    let expectedTarget;
    let insideData;
    try {
      expectedTarget = targetIdentity(targetPath);
      insideData = isInsideDirectory(targetPath, root);
    } catch (error) {
      if (error && error.code === 'BIZOP_TARGET_NOT_FILE') throw error;
      return { problem: { status: 'error', message: `无法确认保存位置，请另选：${error && error.message ? error.message : String(error)}` } };
    }
    return insideData ? { problem: { status: 'error', message: '不能保存到平盘对账的数据目录，请另选保存位置' } } : { expectedTarget };
  }
  function exportFile({ targetPath, mode, source, batchId, channel = '' }) {
    return exclusive('export', async () => {
      const { expectedTarget, problem } = checkTarget(targetPath);
      if (problem) return problem;
      if (!['pending', 'writeoff', 'matching'].includes(mode)) return { status: 'error', message: '导出类型无效' };
      const target = resolveSource({ source: mode === 'pending' ? 'run' : source, batchId }, snapshot());
      if (!target) return { status: 'error', message: '数据不存在或已变更，请刷新后重试' };
      const started = Date.now();
      const outcome = await runWorker('export', { dbPath: resolveRel(target.fileRelPath), targetPath, expectedTarget, mode, channel: String(channel || ''),
        ...(exportPartRows ? { partRows: exportPartRows } : {}) });
      log({ level: 'info', message: `${FEATURE_NAME}：导出文件`, details: { mode, source: target.kind, rows: outcome.rows, files: outcome.files.length, elapsedMs: Date.now() - started } });
      const names = outcome.files.map((item) => path.basename(item));
      return { status: 'success', filePath: outcome.files[0], files: outcome.files, rows: outcome.rows, message: outcome.files.length === 1
        ? `已导出 ${outcome.rows} 行：${targetPath}`
        : `已导出 ${outcome.rows} 行。行数超过单个文件的上限，拆成了 ${names.length} 个文件：${names[0]} … ${names[names.length - 1]}（在 ${path.dirname(targetPath)}）${mode === 'pending' ? '；调整填在其中任意一个文件的「调整销账订单」里，回导填了的那一个' : ''}` };
    });
  }

  function listData() {
    initialize();
    const snap = snapshot();
    return { status: 'success', pending: runView(currentRun(snap)), batches: catalog.listBatches().map(batchView) };
  }

  // 原始文件一览：存下来的每个文件一行（同一次导入的同一个文件，当前与各批次都用到时并成一行）；当前与各批次用到、
  // 却没有存原始文件的（升级前导入的，或导入时没有勾选）也列出来，stored 为 false。
  function listOriginals() {
    initialize();
    const items = new Map();
    const add = (id, entry, usage) => {
      if (!items.has(id)) items.set(id, { id, ...entry, label: ORIGINAL_LABELS[entry.kind], current: false, pending: false, batches: [] });
      const item = items.get(id);
      if (usage.batchNo) item.batches.push(usage.batchNo);
      else item[usage.owner === 'run' ? 'pending' : 'current'] = true;
    };
    const storedFor = new Set();
    for (const ref of catalog.listOriginalRefs()) {
      storedFor.add(`${ref.owner}|${ref.batchId || ''}|${ref.kind}`);
      add(`${ref.kind}|${ref.importedAt}|${ref.ordinal}|${ref.sha256}`, { kind: ref.kind, stored: true, fileName: ref.fileName, sha256: ref.sha256,
        sizeBytes: ref.sizeBytes, rowCount: ref.rowCount, importedAt: ref.importedAt, ordinal: ref.ordinal }, ref);
    }
    const addUnstored = (kind, item, usage) => add(`${kind}|${item.sha256 || ''}|${item.fileName || ''}`, { kind, stored: false, fileName: item.fileName || '',
      sizeBytes: null, rowCount: item.rowCount ?? null, importedAt: item.importedAt || '', ordinal: 0 }, usage);
    for (const item of catalog.listInputs()) if (!storedFor.has(`input||${item.kind}`)) addUnstored(item.kind, item, { owner: 'input' });
    const run = catalog.getRun();
    if (run && run.adjustments && !storedFor.has(`run||${ADJUSTMENT_KIND}`)) {
      addUnstored(ADJUSTMENT_KIND, { fileName: run.adjustments.fileName, rowCount: run.adjustments.rows }, { owner: 'run' });
    }
    for (const batch of catalog.listBatches()) {
      for (const item of batch.inputs) if (!storedFor.has(`batch|${batch.id}|${item.kind}`)) addUnstored(item.kind, item, { batchNo: batch.batchNo });
      // 批次只记了调整的行数，没记文件名。
      if (batch.stats.adjustments && !storedFor.has(`batch|${batch.id}|${ADJUSTMENT_KIND}`)) {
        addUnstored(ADJUSTMENT_KIND, { sha256: batch.batchNo, rowCount: batch.stats.adjustments }, { batchNo: batch.batchNo });
      }
    }
    const order = (item) => ORIGINAL_KINDS.indexOf(item.kind);
    const files = [...items.values()].sort((left, right) => Number(right.current) - Number(left.current) || Number(right.pending) - Number(left.pending)
      || (left.importedAt < right.importedAt ? 1 : left.importedAt > right.importedAt ? -1 : 0) || order(left) - order(right) || left.ordinal - right.ordinal);
    return { status: 'success', keepOriginals: keepOriginals(), files };
  }
  function findOriginal(id) { return listOriginals().files.find((item) => item.stored && item.id === id) || null; }
  const originalGone = () => ({ status: 'error', message: '原始文件不存在或已变更，请刷新后重试' });
  function resolveOriginal({ id } = {}) {
    const item = findOriginal(id);
    if (!item) return originalGone();
    const name = fileSafe(item.fileName) || originalName(item.sha256);
    return { status: 'success', defaultFileName: /\.xlsx$/i.test(name) ? name : `${name}.xlsx` };
  }
  function exportOriginal({ id, targetPath }) {
    return exclusive('export', async () => {
      const { expectedTarget, problem } = checkTarget(targetPath);
      if (problem) return problem;
      const item = findOriginal(id);
      if (!item) return originalGone();
      const outcome = await runWorker('export-original', { sourcePath: originalPath(item.sha256), sha256: item.sha256, targetPath, expectedTarget });
      log({ level: 'info', message: `${FEATURE_NAME}：导出原始文件`, details: { kind: item.kind, bytes: outcome.sizeBytes } });
      return { status: 'success', filePath: targetPath, files: outcome.files, message: `已导出：${targetPath}` };
    });
  }

  // 删除：已确认的批次、待确认的运行结果、已导入的输入表。都带着界面上看到的那一份的标识，已经变了就不删。
  // 先在主库事务里删登记，再删文件（没删掉的由启动清理处理）；批次号不重复使用。
  const DELETERS = Object.freeze({
    batch({ batchId }) {
      const batch = catalog.getBatch(Number(batchId));
      const rel = batch ? catalog.deleteBatch(batch.id) : null;
      if (!rel) return null;
      removeRels([rel]);
      log({ level: 'info', message: `${FEATURE_NAME}：已删除批次`, details: { batchNo: batch.batchNo, confirmedAt: batch.confirmedAt, writtenOff: batch.stats.writtenOff } });
      return { message: `已删除批次 ${batch.batchNo}` };
    },
    run({ revision }) {
      const run = catalog.getRun();
      const rel = run && revisionOf(run) === revision ? catalog.deleteRun(run.fileRelPath) : null;
      if (!rel) return null;
      removeRels([rel]);
      log({ level: 'info', message: `${FEATURE_NAME}：已删除待确认的运行结果`, details: { period: run.period, writtenOff: run.stats.writtenOff } });
      return { message: `已删除 ${run.period} 待确认的运行结果` };
    },
    input({ kind, importedAt }) {
      const outcome = INPUT_ORDER.includes(kind) ? catalog.deleteInput({ kind, importedAt: String(importedAt || '') }) : null;
      if (!outcome) return null;
      removeRels(outcome.staleFiles);
      log({ level: 'info', message: `${FEATURE_NAME}：已删除${INPUT_LABELS[kind]}`, details: { runDiscarded: outcome.runDiscarded } });
      return { runDiscarded: outcome.runDiscarded, message: `已删除「${INPUT_LABELS[kind]}」${outcome.runDiscarded ? '；原运行结果已作废' : ''}` };
    }
  });
  function deleteData({ target, ...request } = {}) {
    return exclusive('delete', async () => {
      if (!Object.hasOwn(DELETERS, String(target))) return { status: 'error', message: '删除类型无效' };
      const outcome = DELETERS[target](request);
      return outcome ? { status: 'success', ...outcome } : { status: 'error', message: '要删除的数据不存在或已变更，未删除，请刷新后重试' };
    });
  }

  // 数据管理的分页读取（只读、数据量小，直接在主进程读）。返回的单元格都是显示文本。
  function listRows({ source, batchId, section, channel = '', offset = 0, limit = PAGE_LIMIT }) {
    initialize();
    if (active && ['run', 'confirm', 'adjust'].includes(active.kind) && source === 'run') return { status: 'busy', message: `正在${TASK_LABELS[active.kind]}，请稍候` };
    try {
      const target = resolveSource({ source, batchId }, snapshot());
      if (!target) return { status: 'error', message: '数据不存在或已变更，请刷新后重试' };
      const take = Math.max(1, Math.min(PAGE_LIMIT, Number(limit) || PAGE_LIMIT));
      const skip = Math.max(0, Number(offset) || 0);
      const filter = channel ? 'WHERE t.channel = ?' : '';
      const params = channel ? [String(channel)] : [];
      const db = openReadonly(resolveRel(target.fileRelPath));
      try {
        if (section === 'writeoff') {
          const total = db.prepare(`SELECT COUNT(*) AS total FROM final_rows t ${filter}`).get(...params).total;
          const rows = db.prepare(`SELECT t.hit, t.adjusted, t.writeoff_type AS writeoffType, t.link_id AS linkId, w.cells FROM final_rows t
            JOIN writeoff_rows w ON w.seq = t.seq ${filter} ORDER BY t.seq LIMIT ? OFFSET ?`).all(...params, take, skip).map((row) => {
            const cells = JSON.parse(row.cells).map(textOf);
            cells[W.writeoffType] = row.writeoffType;
            cells[W.linkId] = row.linkId;
            return [...cells, `${HIT_LABELS[row.hit]}${row.adjusted && row.hit !== 'manual' ? '（已调整）' : ''}`];
          });
          return { status: 'success', headers: [...WRITEOFF_HEADERS, '命中类型'], rows, total, offset: skip };
        }
        if (section === 'matching') {
          const batchNo = readMeta(db).batchNo || '';
          const total = db.prepare(`SELECT COUNT(*) AS total FROM matching_rows t ${filter}`).get(...params).total;
          const rows = db.prepare(`SELECT t.process_status AS processStatus, t.hit_label AS hitLabel, t.confirm_status AS confirmStatus, s.cells
            FROM matching_rows t JOIN statement_rows s ON s.seq = t.seq ${filter} ORDER BY t.seq LIMIT ? OFFSET ?`).all(...params, take, skip)
            .map((row) => [...JSON.parse(row.cells).map(textOf), batchNo, row.processStatus, row.hitLabel, row.confirmStatus,
              MATCHING_DEFAULTS.repairStatus, MATCHING_DEFAULTS.repairedMainId, MATCHING_DEFAULTS.matchHitType, MATCHING_DEFAULTS.matchMainId]);
          return { status: 'success', headers: [...STATEMENT_HEADERS, ...MATCHING_EXTRA_HEADERS], rows, total, offset: skip };
        }
        return { status: 'error', message: '栏目无效' };
      } finally {
        db.close();
      }
    } catch (error) {
      return failure(error);
    }
  }

  // 只有导入可以取消。
  function cancel() {
    if (!active || active.kind !== 'import') return { status: 'idle' };
    active.cancelRequested = true;
    if (active.cancel) active.cancel();
    return { status: 'success' };
  }

  return Object.freeze({ getState, importFile, getAssignment, saveAssignment, savePeriod, getConfig, saveConfig, saveImportOptions, run,
    importAdjustments, confirm, resolveExport, exportFile, listData, listRows, listOriginals, resolveOriginal, exportOriginal, deleteData, cancel });
}

module.exports = { createPositionReconService, channelsOf, assignmentOptions, naturalCompare, STAGES, SETTING_KEYS };
