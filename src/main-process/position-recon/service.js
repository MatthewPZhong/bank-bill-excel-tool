'use strict';

// 平盘对账（重做）· 第一阶段「平盘订单销账处理」的服务：编排导入、渠道分工、账期、配置、运行、回导调整、结果确认、
// 导出、原始文件、删除与数据管理。同一时间只做一件事，其余请求返回忙碌。重活在后台线程（worker.js）里做；这里只管目录表、
// 文件改名与清理。存储与口径见 README 与 changes/v3.2.34/feat/position-order-writeoff/{spec,techdoc}.md；
// 原始文件、删除与整批确认状态见 changes/v3.2.36/feat/position-writeoff-feedback/{spec,techdoc}.md。
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { memoryCarrierAdmission } = require('../memory-activity');
const {
  FEATURE_NAME, INPUT_KINDS, INPUT_ORDER, INPUT_LABELS, SHARED_INPUT_KINDS, WRITEOFF_HEADERS, STATEMENT_HEADERS, MATCHING_EXTRA_HEADERS,
  MATCHING_DEFAULTS, MATCH_FIELDS, WRITEOFF_TYPE_OPTIONS, LINK_ID_FIELDS, RULE_OPERATORS, PAIRABLE_ORDER_TYPES, HIT_LABELS,
  W, PERIOD_RE, batchNo: formatBatchNo
} = require('../../backend/position-recon/definitions');
const { textOf } = require('../../backend/position-recon/cells');
const { normalizeConfig, defaultConfig, PARTIAL_SEPARATOR, PARTIAL_START_MAX, MAX_TOLERANCE_DAYS, parseStoredConfig } = require('../../backend/position-recon/match-rules');
const { LOST_RUN, lostBatch, openReadonly, readMeta } = require('../../backend/position-recon/files');
const { FEATURE_FILTER_SEPARATOR_LABELS } = require('../../backend/file-service/feature-filter');
const { createTaskLane } = require('./task-lane');
const {
  ADJUSTMENT_KIND, STAGES, stageOf: stageFor, notReady: notReadyFor, pickRequest, createFeatureRuntime, listOriginalFiles, failure, digest, stampText, naturalCompare, fileSafe, revisionOf
} = require('./feature-runtime');

const FEATURE_ID = 'writeoff';
const WORKER_PATH = path.join(__dirname, 'worker.js');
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
const ORIGINAL_KINDS = Object.freeze([...INPUT_ORDER, ADJUSTMENT_KIND]);
const ORIGINAL_LABELS = Object.freeze({ ...INPUT_LABELS, [ADJUSTMENT_KIND]: '待确认表（调整）' });
const PAGE_LIMIT = 500;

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

// lane：各功能共用的一条（同一时间只做一件事）；peer、dataRoots 见 feature-runtime.js；peerRuns()：别的功能里还没确认的结果，见 index.js。都不给时本功能单独用。
// exportPartRows：导出时单个文件的行数上限，只给测试用（不给则用 export-task.js 的 PART_ROWS）。
function createPositionReconService({ catalog, settings, userDataDir, log: writeLog = () => {}, now = () => new Date(), exportPartRows, peer = null, peerRuns = () => [], dataRoots,
  workerFactory = (_filename, options) => memoryCarrierAdmission(null).observe(new Worker(WORKER_PATH, options)),
  lane = createTaskLane({ workerFactory, workerPath: WORKER_PATH }) }) {
  const root = path.join(userDataDir, 'run-data', 'position-recon');
  const keepOriginals = () => settings.get(SETTING_KEYS.keepOriginals) !== 'false';
  // 批次的数据文件丢了仍留在列表里（v3.2.36）：「平盘对账数据匹配」以这里的批次为依据，悄悄移除的话它会退回更早的批次，谁也不知道。
  const runtime = createFeatureRuntime({ id: FEATURE_ID, label: FEATURE_NAME, catalog, root, dataRoots, lane, log: writeLog, now, peer, keepOriginals, keepLostBatches: true });
  const { log, store, initialize, exclusive } = runtime;

  function readJsonSetting(key) {
    const raw = settings.get(key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_error) { return null; }
  }

  // 渠道分工与账期。selection 只在分工表里仍找得到该列该值时有效。
  function readScope(assignment) {
    const stored = readJsonSetting(SETTING_KEYS.selection);
    const selection = stored && typeof stored.column === 'string' && typeof stored.value === 'string'
      && channelsOf(assignment, stored).length ? { column: stored.column, value: stored.value } : null;
    const storedPeriod = settings.get(SETTING_KEYS.period);
    const period = typeof storedPeriod === 'string' && PERIOD_RE.test(storedPeriod) ? storedPeriod : null;
    return { selection, period, channels: channelsOf(assignment, selection) };
  }
  // 当前的输入、分工、账期与配置。
  function snapshot() {
    const inputs = new Map(catalog.listInputs().map((item) => [item.kind, item]));
    const assignment = inputs.get(INPUT_KINDS.ASSIGNMENT) ? inputs.get(INPUT_KINDS.ASSIGNMENT).data : null;
    const { selection, channels, period } = readScope(assignment);
    let config;
    let configError = null;
    // 存过但读不出来、结构不完整时不改用默认值运行（见 parseStoredConfig）。
    try { config = parseStoredConfig(settings.get(SETTING_KEYS.config)); } catch (error) {
      config = defaultConfig();
      configError = error && error.message ? error.message : String(error);
    }
    const fingerprint = digest({ inputs: INPUT_ORDER.map((kind) => (inputs.get(kind) ? [kind, inputs.get(kind).sha256, inputs.get(kind).importedAt] : [kind])),
      // 配置无效时指纹里记的是“无效”：此前的运行结果、批次都不算当前的，不能照着默认配置去调整或确认。
      selection, channels, period, config: configError ? { invalid: configError } : config });
    return { inputs, assignment, selection, channels, period, config, configError, fingerprint };
  }
  const readiness = (snap) => ({ missing: INPUT_ORDER.filter((kind) => !snap.inputs.has(kind)).map((kind) => INPUT_LABELS[kind]), selection: snap.selection, period: snap.period });
  const stageOf = (snap, run, latest) => stageFor({ ...readiness(snap), run, confirmed: Boolean(latest) && latest.inputFingerprint === snap.fingerprint });
  // revision：这份运行结果的标识（见 feature-runtime.js revisionOf）。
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
  // 正在换运行结果文件的那几件事（本功能的运行、回导调整、确认）。
  const rewritingRun = () => Boolean(lane.active) && lane.active.feature === FEATURE_ID && ['run', 'confirm', 'adjust'].includes(lane.active.kind);

  // 对账单没有可查重的键，只能说明、不能断定是重复（spec I24）。行数随这份对账单存着，换掉它之前一直提示。
  const repeatedWarning = (item) => (item && item.kind === INPUT_KINDS.STATEMENT && item.data && item.data.repeatedRows
    ? `有 ${item.data.repeatedRows} 行数据在不止一个文件里出现（每一列都相同），匹配表会各算一次。请核对是否选了时间范围重叠的两份导出，是的话请去掉重复的部分重新导入` : '');

  function getState() {
    initialize();
    const snap = snapshot();
    const run = rewritingRun() ? catalog.getRun() : currentRun(snap);
    // 主面板指向的批次：确认时的输入与设置和现在完全相同的最近一个（中间确认过别的分工、账期也找得回来，spec I18）；没有则给最近一个。
    const latest = catalog.latestBatchFor(snap.fingerprint) || catalog.latestBatch();
    return { status: 'success', busy: lane.active ? lane.active.kind : null, stage: stageOf(snap, run, latest),
      inputs: INPUT_ORDER.map((kind) => {
        const item = snap.inputs.get(kind);
        return { kind, label: INPUT_LABELS[kind], shared: Boolean(peer) && SHARED_INPUT_KINDS.includes(kind), imported: Boolean(item), fileName: item ? item.fileName : null,
          rowCount: item ? item.rowCount : null, importedAt: item ? item.importedAt : null, warning: repeatedWarning(item) };
      }),
      selection: snap.selection, channels: snap.channels, period: snap.period, configError: snap.configError,
      run: runView(run), latestBatch: batchView(latest), missedImport: runtime.missedImport(), keepOriginals: keepOriginals(), peerRuns: peerRuns() };
  }

  // 选文件之前问一声：导哪张表（或回导调整），对话框标题写什么、能不能多选。
  function resolveImport({ kind } = {}) {
    if (kind === ADJUSTMENT_KIND) return pickRequest('填好「调整销账订单」的待确认表', false);
    return INPUT_ORDER.includes(kind) ? pickRequest(INPUT_LABELS[kind], kind !== INPUT_KINDS.ASSIGNMENT) : { status: 'error', message: '导入类型无效' };
  }
  // filePaths：一张表可以由多个 xlsx 文件合成（分工表只能一个）。viewer：发起的是哪个功能的界面（分工表、修复表两个功能都能导）。
  // isDelivered：做完时发起它的窗口还在不在。
  async function importFile({ kind, filePath, filePaths, viewer, isDelivered }) {
    if (!INPUT_ORDER.includes(kind)) return lane.active ? runtime.busy() : { status: 'error', message: '导入类型无效' };
    return runtime.importTable({ kind, tableLabel: INPUT_LABELS[kind], viewer, isDelivered, single: kind === INPUT_KINDS.ASSIGNMENT,
      filePaths: Array.isArray(filePaths) && filePaths.length ? filePaths : [filePath],
      entryOf: (outcome) => (kind === INPUT_KINDS.ASSIGNMENT ? { data: outcome.assignment }
        : outcome.repeatedRows ? { data: { repeatedRows: outcome.repeatedRows } } : {}),
      warningOf: (outcome) => repeatedWarning({ kind, data: { repeatedRows: outcome.repeatedRows } }) });
  }

  function getAssignment() {
    initialize();
    const snap = snapshot();
    const item = snap.inputs.get(INPUT_KINDS.ASSIGNMENT);
    return { status: 'success', imported: Boolean(item), fileName: item ? item.fileName : null, importedAt: item ? item.importedAt : null,
      rowCount: item ? item.rowCount : 0, options: assignmentOptions(snap.assignment), selection: snap.selection, channels: snap.channels };
  }
  // 渠道分工、账期两个功能共用，改了以后两边未确认的运行结果都作废（spec I12）；销账配置只作废本功能的。
  function saveAssignment({ column, value }) {
    return runtime.saveSetting(() => {
      const { assignment } = snapshot();
      const selection = { column: String(column ?? ''), value: String(value ?? '') };
      const channels = channelsOf(assignment, selection);
      if (!assignment) return { status: 'error', message: '请先导入平盘渠道分工表' };
      if (!channels.length) return { status: 'error', message: '所选分工在分工表里没有对应的换汇渠道' };
      return { status: 'success', selection, channels, message: `渠道分工已保存，共 ${channels.length} 个换汇渠道`,
        write: () => settings.set(SETTING_KEYS.selection, JSON.stringify(selection)),
        entry: { level: 'info', message: `${FEATURE_NAME}：已设置渠道分工`, details: { channels: channels.length } } };
    }, { shared: Boolean(peer) });
  }
  function savePeriod({ period }) {
    return runtime.saveSetting(() => {
      if (typeof period !== 'string' || !PERIOD_RE.test(period)) return { status: 'error', message: '请选择有效的对账账期' };
      return { status: 'success', period, message: `对账账期已设为 ${period}`, write: () => settings.set(SETTING_KEYS.period, period),
        entry: { level: 'info', message: `${FEATURE_NAME}：已设置对账账期`, details: { period } } };
    }, { shared: Boolean(peer) });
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
    return runtime.saveSetting(() => {
      let normalized;
      try { normalized = normalizeConfig(config); } catch (error) {
        if (error && error.code === 'POSITION_RECON_CONFIG_INVALID') return { status: 'error', message: error.message };
        throw error;
      }
      return { status: 'success', config: normalized, message: '配置已保存', write: () => settings.set(SETTING_KEYS.config, JSON.stringify(normalized)),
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

  function run() {
    return exclusive('run', async () => {
      const snap = snapshot();
      const blocked = notReadyFor(readiness(snap));
      if (blocked) return blocked;
      if (snap.configError) return { status: 'error', message: `销账处理配置无效，请到「配置/数据管理」检查：${snap.configError}` };
      const started = Date.now();
      return store.withStaging(async (stagingDir) => {
        const fileName = `${randomUUID()}.sqlite`;
        const stats = await lane.runWorker('run', { sourcePath: store.resolveRel(snap.inputs.get(INPUT_KINDS.SOURCE).fileRelPath),
          statementPath: store.resolveRel(snap.inputs.get(INPUT_KINDS.STATEMENT).fileRelPath), channels: snap.channels, config: snap.config,
          resultPath: path.join(stagingDir, fileName) });
        const { staleFile } = store.commitFile(stagingDir, fileName, 'runs', (fileRelPath) => catalog.saveRun({ period: snap.period, channels: snap.channels, stats,
          inputFingerprint: snap.fingerprint, fileRelPath }, now().toISOString()));
        store.removeRels([staleFile]);
        log({ level: 'info', message: `${FEATURE_NAME}：运行完成`, details: { period: snap.period, channels: snap.channels.length, rows: stats.rows,
          participated: stats.participated, precise: stats.precise, fuzzy: stats.fuzzy, missed: stats.missed, elapsedMs: Date.now() - started } });
        return { status: 'success', run: runView(catalog.getRun()),
          message: `运行完成：所选渠道共 ${stats.rows} 行，待销账 ${stats.participated} 行，精准命中 ${stats.precise} 行，模糊命中 ${stats.fuzzy} 行，未命中 ${stats.missed} 行${sharedLinkNote(stats)}${undatedNote(stats)}` };
      });
    });
  }

  function importAdjustments({ filePath }) {
    return exclusive('adjust', () => store.withStaging(async (stagingDir) => {
      const run = currentRun(snapshot());
      if (!run) return { status: 'error', message: '没有待确认的运行结果，请先运行' };
      const fileName = `${randomUUID()}.sqlite`;
      const outcome = await lane.runWorker('adjust', { runPath: store.resolveRel(run.fileRelPath), filePath, stagingDir,
        resultPath: path.join(stagingDir, fileName), keepOriginals: keepOriginals() });
      if (outcome.status === 'rejected') {
        return { status: 'rejected', errorCount: outcome.errorCount, errors: outcome.errors,
          message: `调整内容有 ${outcome.errorCount} 处不合格，未采用；原先读入的调整保持不变` };
      }
      // 新结果文件到位后在一个主库事务里切换；失败时删掉新文件，原结果与原调整不变。
      // 最近一次回导的文件：里面没有调整的也记下来——它同样会清空此前的调整，来源不对时一样要说明（spec I29）。
      const adjustFile = { fileName: path.basename(filePath), source: outcome.summary.source, rows: outcome.summary.rows,
        replacedRows: run.adjustments ? run.adjustments.rows : 0 };
      store.placeOriginals(stagingDir, outcome.originals);
      const { staleFile } = store.commitFile(stagingDir, fileName, 'runs', (fileRelPath) => catalog.replaceRunFile({ expectedFile: run.fileRelPath, fileRelPath,
        originals: outcome.originals, adjustedAt: now().toISOString(), adjustments: outcome.summary.rows ? { ...outcome.summary, fileName: path.basename(filePath) } : null,
        stats: { ...outcome.stats, emptyChannels: run.stats.emptyChannels || [], undated: run.stats.undated || 0, adjustFile } }));
      store.removeRels([staleFile]);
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
      return store.withStaging(async (stagingDir) => {
        const fileName = `${randomUUID()}.sqlite`;
        const stats = await lane.runWorker('confirm', { runPath: store.resolveRel(run.fileRelPath), batchPath: path.join(stagingDir, fileName),
          batchNo, period: run.period, version });
        const saved = store.commitFile(stagingDir, fileName, 'batches', (fileRelPath) => catalog.confirmBatch({ period: run.period, version, batchNo,
          channels: run.channels, stats, inputFingerprint: run.inputFingerprint, fileRelPath, runFile: run.fileRelPath,
          inputs: INPUT_ORDER.map((kind) => {
            const { fileName: name, sha256, rowCount, data } = snap.inputs.get(kind);
            return { kind, fileName: name, sha256, rowCount, ...(data && data.files ? { files: data.files } : {}) };
          }) }, now().toISOString()));
        store.removeRels([saved.runFile]);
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
      return run ? { fileRelPath: run.fileRelPath, lostMessage: LOST_RUN, label: `${run.period}待确认`, kind: 'run' } : null;
    }
    const batch = catalog.getBatch(Number(batchId));
    return batch ? { fileRelPath: batch.fileRelPath, lostMessage: lostBatch(batch.batchNo), label: batch.batchNo, kind: 'batch', batchNo: batch.batchNo } : null;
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

  function exportFile({ targetPath, mode, source, batchId, channel = '' }) {
    return runtime.exportTo(targetPath, async (expectedTarget) => {
      if (!['pending', 'writeoff', 'matching'].includes(mode)) return { status: 'error', message: '导出类型无效' };
      const target = resolveSource({ source: mode === 'pending' ? 'run' : source, batchId }, snapshot());
      if (!target) return { status: 'error', message: '数据不存在或已变更，请刷新后重试' };
      const started = Date.now();
      const outcome = await lane.runWorker('export', { dbPath: store.resolveRel(target.fileRelPath), lostMessage: target.lostMessage, targetPath, expectedTarget, mode, channel: String(channel || ''),
        ...(exportPartRows ? { partRows: exportPartRows } : {}) });
      log({ level: 'info', message: `${FEATURE_NAME}：导出文件`, details: { mode, source: target.kind, rows: outcome.rows, files: outcome.files.length, elapsedMs: Date.now() - started } });
      return runtime.exportedResult(outcome, targetPath, { partsNote: mode === 'pending' ? '；调整填在其中任意一个文件的「调整销账订单」里，回导填了的那一个' : '' });
    });
  }

  function listData() {
    initialize();
    const snap = snapshot();
    return { status: 'success', pending: runView(currentRun(snap)), batches: catalog.listBatches().map(batchView) };
  }

  // 原始文件一览（见 feature-runtime.js listOriginalFiles）。
  function originalFiles() {
    initialize();
    return listOriginalFiles({ kinds: ORIGINAL_KINDS, labels: ORIGINAL_LABELS, refs: catalog.listOriginalRefs(), inputs: catalog.listInputs(),
      run: catalog.getRun(), batches: catalog.listBatches(), adjustedRows: (stats) => stats.adjustments });
  }
  function listOriginals() { return { status: 'success', keepOriginals: keepOriginals(), files: originalFiles() }; }
  function resolveOriginal({ id } = {}) { return runtime.resolveOriginal(originalFiles(), id); }
  function exportOriginal({ id, targetPath }) { return runtime.exportOriginal({ files: originalFiles, itemId: id, targetPath }); }

  function deleteData(request = {}) {
    return runtime.deleteData(request, { inputLabels: INPUT_LABELS, batchDetails: (stats) => ({ writtenOff: stats.writtenOff }), runDetails: (stats) => ({ writtenOff: stats.writtenOff }) });
  }

  // 数据管理的分页读取（只读、数据量小，直接在主进程读）。返回的单元格都是显示文本。
  function listRows({ source, batchId, section, channel = '', offset = 0, limit = PAGE_LIMIT }) {
    initialize();
    if (rewritingRun() && source === 'run') return runtime.busy();
    try {
      const target = resolveSource({ source, batchId }, snapshot());
      if (!target) return { status: 'error', message: '数据不存在或已变更，请刷新后重试' };
      const take = Math.max(1, Math.min(PAGE_LIMIT, Number(limit) || PAGE_LIMIT));
      const skip = Math.max(0, Number(offset) || 0);
      const filter = channel ? 'WHERE t.channel = ?' : '';
      const params = channel ? [String(channel)] : [];
      const db = openReadonly(store.resolveRel(target.fileRelPath), target.lostMessage);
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

  // 给另外两个功能用：共用的输入表（分工表、账单修复表）、渠道分工、账期与“是否存原始文件”都登记在这一边，它们只读；
  // 要改时调用这边的方法（importFile、deleteData、saveAssignment 等）。
  // confirmedBatches、batchPath 给「平盘对账数据匹配」用：已确认的批次（新的在前，只取目录里的登记，不看数据文件在不在）与批次文件的路径。
  const shared = Object.freeze({
    lane, initialize, resolveRel: store.resolveRel, originalPath: store.originalPath, keepOriginals,
    read() {
      const inputs = new Map(catalog.listInputs().filter((item) => SHARED_INPUT_KINDS.includes(item.kind)).map((item) => [item.kind, item]));
      const assignment = inputs.get(INPUT_KINDS.ASSIGNMENT) ? inputs.get(INPUT_KINDS.ASSIGNMENT).data : null;
      return { inputs, assignment, ...readScope(assignment) };
    },
    originalRefs: () => catalog.listOriginalRefs().filter((ref) => ref.owner === 'input' && SHARED_INPUT_KINDS.includes(ref.kind)),
    confirmedBatches: () => catalog.listBatches().sort((left, right) => right.id - left.id),
    batchPath: (batch) => store.resolveRel(batch.fileRelPath)
  });

  return Object.freeze({ getState, resolveImport, importFile, getAssignment, saveAssignment, savePeriod, getConfig, saveConfig, saveImportOptions, run,
    importAdjustments, confirm, resolveExport, exportFile, listData, listRows, listOriginals, resolveOriginal, exportOriginal, deleteData,
    cancel: lane.cancel, hasRun: () => Boolean(catalog.getRun()), shared });
}

module.exports = { FEATURE_ID, createPositionReconService, channelsOf, assignmentOptions, naturalCompare, STAGES, SETTING_KEYS };
