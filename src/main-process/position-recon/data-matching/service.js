'use strict';

// 平盘对账（重做）· 第三步「平盘对账数据匹配」的服务（口径见 changes/v3.2.36/feat/position-data-matching/{spec,techdoc}.md，后来改了的条目见 changes/v3.2.37/feat/position-fee-inclusive-amount/）。
// 做法同 ../service.js、../fund-nature/service.js，共用的编排在 ../feature-runtime.js。方法名与前两步相同，IPC 按 feature 取其中一个。
// 本步没有自己的输入表：平盘单、银行流水取前两步已确认的批次；平盘渠道分工表、渠道分工、账期与“是否存储原始文件”登记在销账那一边（writeoff），导入、修改都交给它做。
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { INPUT_KINDS, INPUT_LABELS, FEATURE_NAME: WRITEOFF_NAME, batchNo: formatBatchNo } = require('../../../backend/position-recon/definitions');
const { textOf } = require('../../../backend/position-recon/cells');
const { LOST_RUN, lostBatch, isPresent } = require('../../../backend/position-recon/files');
const { FEATURE_NAME: FUND_NAME, OUTCOME } = require('../../../backend/position-recon/fund-nature/definitions');
const {
  FEATURE_ID, FEATURE_NAME, STATEMENT_HEADERS, BANK_HEADERS, SIDE_LABELS, METHOD_HEADER, methodOf, ORDER_DATES, FLOW_DATES, RELATIONS, DIRECTIONS, RULE_OPERATORS, REASON_LABELS, PENDING_SHEETS, CHECK_FAILED
} = require('../../../backend/position-recon/data-matching/definitions');
const { FORMAT, RULESET, lostStep } = require('../../../backend/position-recon/data-matching/files');
const { MAX_FEATURE_VALUES, MAX_RULE_GROUPS, MAX_CONDITIONS, DEFAULT_LIMIT_DAYS, defaultConfig, normalizeConfig, parseStoredConfig } = require('../../../backend/position-recon/data-matching/config');
const { FEATURE_FILTER_SEPARATOR_LABELS } = require('../../../backend/file-service/feature-filter');
const { PARTIAL_SEPARATOR, PARTIAL_START_MAX, MAX_TOLERANCE_DAYS } = require('../../../backend/position-recon/match-rules');
const { openMatch, SECTIONS } = require('../../../backend/position-recon/data-matching/result-rows');
const { batchFailure } = require('../originals');
const { ADJUSTMENT_KIND, STAGES, stageOf: stageFor, notReady, pickRequest, createFeatureRuntime, listOriginalFiles, originalWarning, failure, digest, stampText, fileSafe, revisionOf } = require('../feature-runtime');

const CONFIG_KEY = 'position_match_config_v1';
const PAGE_LIMIT = 500;
const ORIGINAL_KINDS = Object.freeze([INPUT_KINDS.ASSIGNMENT, ADJUSTMENT_KIND]);
const ORIGINAL_LABELS = Object.freeze({ [INPUT_KINDS.ASSIGNMENT]: INPUT_LABELS[INPUT_KINDS.ASSIGNMENT], [ADJUSTMENT_KIND]: '待确认表（调整）' });
const PENDING_NAME = '平盘对账数据匹配待确认表';
const ASSIGNMENT_PLACE = '【配置/数据管理】的「渠道分工」里';
// 确认以后要导出的 4 个文件，按这个先后给界面。
const FILE_NAMES = Object.freeze({ gaps: '平盘对账不平表', flows: '平盘对账银行流水', matching: '平盘对账单匹配表', repair: '平盘订单修复表' });
const EXPORT_NAMES = Object.freeze({ pairs: '平盘对账匹配明细', ...FILE_NAMES });
// 数据管理里分两栏看，导出是同一份不平表。
const GAP_SECTIONS = Object.freeze(['order-gaps', 'flow-gaps']);
const GAPS_NOTE = `【一键导出】导出的是整份${FILE_NAMES.gaps}：${PENDING_SHEETS.ORDER_GAPS}、${PENDING_SHEETS.FLOW_GAPS}、${PENDING_SHEETS.CHANNELS}、${PENDING_SHEETS.LISTED}`;
// 数据管理里能翻看的栏目，行数取统计里的（不用每页数一遍）。
const sum = (counts) => Object.values(counts).reduce((total, n) => total + n, 0);
const ROW_TOTALS = Object.freeze({ pairs: (stats) => stats.pairRows, 'order-gaps': (stats) => sum(stats.reasons.order), 'flow-gaps': (stats) => sum(stats.reasons.flow), flows: (stats) => stats.flowRows.hits, matching: (stats) => stats.orders.total,
  repair: ({ matched }) => matched.full + matched.half });

const listed = (names) => (names.length > 5 ? `${names.slice(0, 5).join('、')} 等 ${names.length} 个` : names.join('、'));
const sameChannels = (left, right) => left.length === right.length && [...left].sort().every((name, index) => name === [...right].sort()[index]);
const sourceNote = (source) => ({ other: '；这份文件是另一次运行导出的，不是当前这份结果的，请核对是否选错了文件',
  unknown: '；文件里没有运行标识，看不出是不是当前这份结果导出的，请核对文件是否选对' }[source] || '');
const orderCount = ({ matched }) => matched.full + matched.half + matched.none;
// 要提醒的：渠道、日期、对不上的渠道账单。
function notices({ unchecked, unreadable, missingBills }) {
  return [
    unchecked.length ? `${listed(unchecked)} 的平盘对账方式不是逐笔核对，没有核对` : '',
    ...unreadable.map(({ label, rows, channels }) => `${label} 有 ${rows} 行认不出日期（${listed(channels.map((channel) => `${channel.name} ${channel.rows} 行`))}），请核对这一列`),
    missingBills ? `第①步处理过的渠道账单有 ${missingBills} 行找不到对应的银行流水，或对着不止一笔、分不出是哪笔，没有剔除` : ''
  ].filter(Boolean);
}
// 界面用的统计：不平的原因换成名称，行数多的在前。
const reasonList = (counts) => Object.entries(counts).map(([reason, count]) => ({ label: REASON_LABELS[reason], count })).sort((left, right) => right.count - left.count);
const statsView = ({ unchecked, unreadable, missingBills, reasons, ...stats }) => ({ ...stats, orderCount: orderCount(stats), notices: notices({ unchecked, unreadable, missingBills }),
  reasons: { order: reasonList(reasons.order), flow: reasonList(reasons.flow) } });
const resultText = (stats) => `平盘单 ${orderCount(stats)} 张：全部对上 ${stats.matched.full}，只对上一边 ${stats.matched.half}，没有对上 ${stats.matched.none}；银行流水 ${stats.flowRows.hits + stats.flowRows.gaps} 行：命中 ${stats.flowRows.hits}，不平 ${stats.flowRows.gaps}`;

// catalog：position_match_* 目录；writeoff、fund：前两步的服务。dataRoots 见 feature-runtime.js；peerRuns 见 ../index.js。exportPartRows：导出时单个文件的行数上限，只给测试用。
function createDataMatchingService({ catalog, writeoff, fund, settings, userDataDir, dataRoots, peerRuns, log: writeLog = () => {}, now = () => new Date(), exportPartRows }) {
  const { shared } = writeoff;
  const { lane } = shared;
  const root = path.join(userDataDir, 'run-data', 'position-data-matching');
  const runtime = createFeatureRuntime({ id: FEATURE_ID, label: FEATURE_NAME, catalog, root, dataRoots, lane, log: writeLog, now, keepOriginals: shared.keepOriginals, before: fund.initialize, keepLostBatches: true });
  const { log, store, initialize, exclusive } = runtime;

  // 依据哪个批次（spec §4.1）：账期相同、换汇渠道完全相同的最近一个。同账期另有更新、渠道不同的在 note 里点名；没有合适的、数据文件丢了的写在 problem 里，不悄悄改用更早的。
  function pickBatch(name, source, { period, channels }) {
    const batches = source.confirmedBatches().filter((batch) => batch.period === period);
    const index = batches.findIndex((batch) => sameChannels(batch.channels, channels));
    const others = listed(batches.slice(0, index < 0 ? batches.length : index).map((batch) => batch.batchNo));
    if (index < 0) return { batch: null, path: null, note: '', problem: `「${name}」没有可用的批次：须是账期 ${period}、换汇渠道与现在的分工完全相同的${others ? `（${others} 的渠道不同）` : ''}，请先到那边运行并确认` };
    const batch = batches[index];
    const filePath = source.batchPath(batch);
    return { batch, path: filePath, note: others ? `同账期另有更新的批次 ${others}，换汇渠道与现在的分工不同，没有用` : '', problem: fileProblem(name, batch.batchNo, filePath) };
  }
  // 依据的批次文件能不能用，能用为空文本。只有“看不看得到这个文件”会因为磁盘的原因出错，别的错误照常抛出。
  function fileProblem(name, batchNo, filePath) {
    let isHere;
    try { isHere = isPresent(filePath); } catch (_error) { return `「${name}」批次 ${batchNo} 的数据文件暂时无法读取，请稍后再试`; }
    return isHere ? '' : lostStep(name, batchNo);
  }
  // 当前的分工、账期、依据的批次与配置。
  function snapshot() {
    const { inputs, assignment, selection, channels: names, period } = shared.read();
    let config;
    let configError = null;
    // 存过但读不出来、结构不完整时不改用默认值运行（同销账配置）。
    try { config = parseStoredConfig(settings.get(CONFIG_KEY)); } catch (error) {
      config = defaultConfig();
      configError = error && error.message ? error.message : String(error);
    }
    const methods = new Map((assignment ? assignment.rows : []).map((row) => [row.channel, row.method || '']));
    const channels = names.map((channel) => ({ channel, method: methods.get(channel) || '' }));
    const basis = selection && period ? { order: pickBatch(WRITEOFF_NAME, shared, { period, channels: names }), flow: pickBatch(FUND_NAME, fund, { period, channels: names }) } : null;
    const idOf = (item) => (item && item.batch ? [item.batch.batchNo, item.batch.confirmedAt] : null);
    const fingerprint = digest({ format: FORMAT, order: basis && idOf(basis.order), flow: basis && idOf(basis.flow), selection, channels, period, config: configError ? { invalid: configError } : config });
    return { inputs, assignment, selection, channels, period, config, configError, basis, blocked: blockedOf({ assignment, channels, basis }), fingerprint };
  }
  // 分工、账期都选好了，仍不能运行的原因；没有为空文本。
  function blockedOf({ assignment, channels, basis }) {
    if (!assignment) return `还没有${INPUT_LABELS[INPUT_KINDS.ASSIGNMENT]}，请到${ASSIGNMENT_PLACE}导入`;
    if (!assignment.hasMethod) return `${INPUT_LABELS[INPUT_KINDS.ASSIGNMENT]}里没有「${METHOD_HEADER}」（表里缺这一列，或是软件升级前导入的），请到${ASSIGNMENT_PLACE}重新导入`;
    if (!basis) return '';
    if (!channels.some(({ method }) => methodOf(method).checked)) return `所选渠道的${METHOD_HEADER}都不是逐笔核对，没有可以匹配的`;
    return basis.order.problem || basis.flow.problem;
  }
  const readiness = (snap) => ({ missing: [], selection: snap.selection, period: snap.period });
  // 结果靠了的本步批次都还在（指纹里没有它们，在这里认）：待确认的结果、已确认的批次都一样看。
  function keepsPriors({ stats }) {
    const batches = new Set(catalog.listBatches().map((batch) => batch.batchNo));
    return stats.priorBatches.every((batchNo) => batches.has(batchNo));
  }
  // 按现在的依据已经确认的那个批次，没有的为 null。更早的不顶替。
  function confirmedBatch(snap) {
    const latest = catalog.latestBatchFor(snap.fingerprint);
    return latest && keepsPriors(latest) ? latest : null;
  }
  const stageOf = (snap, run) => stageFor({ ...readiness(snap), run, confirmed: confirmedBatch(snap) !== null });
  const runView = (run) => (run ? { period: run.period, channels: run.channels, stats: statsView(run.stats), adjustments: run.adjustments, adjustFile: run.stats.adjustFile || null, createdAt: run.createdAt, revision: revisionOf(run) } : null);
  const batchView = (batch) => (batch ? { id: batch.id, batchNo: batch.batchNo, period: batch.period, version: batch.version, channels: batch.channels, stats: statsView(batch.stats), confirmedAt: batch.confirmedAt } : null);
  // 只判断、不删除（见 ../service.js currentRun）。换了分工表、依据的批次有了新的或被删掉，指纹就变了；升级后口径变了的，指纹不变，看 ruleset。
  function currentRun(snap) {
    const run = catalog.getRun();
    return run && run.inputFingerprint === snap.fingerprint && run.stats.ruleset === RULESET && keepsPriors(run) ? run : null;
  }
  const rewritingRun = () => Boolean(lane.active) && lane.active.feature === FEATURE_ID && ['run', 'confirm', 'adjust'].includes(lane.active.kind);
  const noRun = () => ({ status: 'error', message: catalog.getRun() ? '运行之后依据的批次、分工、账期或配置变过，或结果用到的以前批次已删除，或软件升级改了匹配口径，之前的结果不能再用，请重新运行' : '没有待确认的运行结果，请先运行' });
  const stepOf = ({ batch, path: filePath }) => ({ path: filePath, batchNo: batch.batchNo });
  const stepsOf = (snap) => ({ orderBatch: stepOf(snap.basis.order), flowBatch: stepOf(snap.basis.flow) });
  const assignmentRefs = () => shared.originalRefs().filter((ref) => ref.kind === INPUT_KINDS.ASSIGNMENT);

  // 第②步的批次里还没处理完的：待确认的、未命中的。它们对应的平盘单会显示缺一边。
  const leftIn = ({ counts, outside }) => ({ pending: counts[OUTCOME.PENDING] + outside[OUTCOME.PENDING], missed: counts[OUTCOME.MISSED] });
  const assignmentView = (item) => ({ kind: INPUT_KINDS.ASSIGNMENT, label: INPUT_LABELS[INPUT_KINDS.ASSIGNMENT], shared: true, imported: Boolean(item), fileName: item ? item.fileName : null, rowCount: item ? item.rowCount : null,
    importedAt: item ? item.importedAt : null, warning: '' });
  const basisView = (item, more = () => ({})) => ({ batchNo: item.batch ? item.batch.batchNo : null, confirmedAt: item.batch ? item.batch.confirmedAt : null, note: item.note, ...(item.batch ? more(item.batch.stats) : {}) });
  function getState() {
    initialize();
    const snap = snapshot();
    const rewriting = rewritingRun();
    const run = rewriting ? catalog.getRun() : currentRun(snap);
    const latest = catalog.latestBatchFor(snap.fingerprint) || catalog.latestBatch();
    return { status: 'success', busy: lane.active ? lane.active.kind : null, stage: stageOf(snap, run),
      inputs: [assignmentView(snap.inputs.get(INPUT_KINDS.ASSIGNMENT))],
      basis: snap.basis ? { order: { label: WRITEOFF_NAME, ...basisView(snap.basis.order) }, flow: { label: FUND_NAME, ...basisView(snap.basis.flow, leftIn) } } : null, blocked: snap.blocked,
      selection: snap.selection, channels: snap.channels.map(({ channel }) => channel), period: snap.period, configError: snap.configError,
      run: runView(run), staleRun: !rewriting && !run && Boolean(catalog.getRun()), latestBatch: batchView(latest), missedImport: runtime.missedImport(), keepOriginals: shared.keepOriginals(), peerRuns: peerRuns() };
  }

  // 能导入的只有共用的分工表。
  function resolveImport({ kind } = {}) {
    if (kind === ADJUSTMENT_KIND) return pickRequest(`填好「${PENDING_SHEETS.ADJUST}」的待确认表`, false);
    return kind === INPUT_KINDS.ASSIGNMENT ? writeoff.resolveImport({ kind }) : { status: 'error', message: '导入类型无效' };
  }
  async function importFile({ kind, ...request }) {
    if (kind === INPUT_KINDS.ASSIGNMENT) return writeoff.importFile({ kind, ...request, viewer: FEATURE_ID });
    return lane.active ? runtime.busy() : { status: 'error', message: '导入类型无效' };
  }

  function getConfig() {
    initialize();
    const snap = snapshot();
    const pairsOf = (labels) => Object.entries(labels).map(([value, label]) => ({ value, label }));
    return { status: 'success', config: snap.config, configError: snap.configError, channels: snap.channels.map(({ channel }) => channel), options: {
      fields: [...BANK_HEADERS], orderFields: [...STATEMENT_HEADERS], operators: [...RULE_OPERATORS], sides: pairsOf(SIDE_LABELS), flowDates: pairsOf(FLOW_DATES), orderDates: pairsOf(ORDER_DATES), relations: pairsOf(RELATIONS),
      directions: pairsOf(DIRECTIONS), separators: FEATURE_FILTER_SEPARATOR_LABELS, partialSeparator: PARTIAL_SEPARATOR, partialStartMax: PARTIAL_START_MAX, maxDays: MAX_TOLERANCE_DAYS, defaultLimitDays: DEFAULT_LIMIT_DAYS,
      maxFeatureValues: MAX_FEATURE_VALUES, maxGroups: MAX_RULE_GROUPS, maxConditions: MAX_CONDITIONS } };
  }
  function saveConfig({ config }) {
    return runtime.saveSetting(() => {
      let normalized;
      try { normalized = normalizeConfig(config); } catch (error) {
        if (error && error.code === 'POSITION_RECON_CONFIG_INVALID') return { status: 'error', message: error.message };
        throw error;
      }
      return { status: 'success', config: normalized, message: '配置已保存', write: () => settings.set(CONFIG_KEY, JSON.stringify(normalized)),
        entry: { level: 'info', message: `${FEATURE_NAME}：已保存配置`, details: { rules: normalized.general.rules.length, channelProfiles: Object.keys(normalized.channels).length } } };
    });
  }

  // 运行、回导时结果自己核对不通过的：说明给用户看，另写一条日志，写明是哪一项、依据哪两个批次。
  async function checked(action, details, work) {
    try { return await work(); } catch (error) {
      const [code, check] = String((error && error.code) || '').split(':');
      if (code === CHECK_FAILED) log({ level: 'error', message: `${FEATURE_NAME}：${action}的结果核对不通过，没有生成`, details: { check, ...details } });
      throw error;
    }
  }

  function run() {
    return exclusive('run', async () => {
      const snap = snapshot();
      const early = notReady(readiness(snap));
      if (snap.blocked) return { status: 'blocked', message: snap.blocked };
      if (early) return early;
      if (snap.configError) return { status: 'error', message: `${FEATURE_NAME}配置无效，请到「配置/数据管理」检查：${snap.configError}` };
      const started = Date.now();
      const steps = stepsOf(snap);
      return store.withStaging(async (stagingDir) => {
        const fileName = `${randomUUID()}.sqlite`;
        const basis = { order: steps.orderBatch.batchNo, flow: steps.flowBatch.batchNo };
        const outcome = await checked('运行', { period: snap.period, channels: snap.channels.length, ...basis }, () => lane.runWorker('match-run', { ...steps, channels: snap.channels, config: snap.config, resultPath: path.join(stagingDir, fileName),
          batches: catalog.listBatches().sort((left, right) => right.id - left.id).map((batch) => ({ path: store.resolveRel(batch.fileRelPath), batchNo: batch.batchNo })) }));
        const stats = { ...outcome.stats, basis };
        const { staleFile } = store.commitFile(stagingDir, fileName, 'runs', (fileRelPath) => catalog.saveRun({ period: snap.period, channels: snap.channels.map(({ channel }) => channel), stats,
          inputFingerprint: snap.fingerprint, fileRelPath }, now().toISOString()));
        store.removeRels([staleFile]);
        log({ level: 'info', message: `${FEATURE_NAME}：运行完成`, details: { period: snap.period, channels: snap.channels.length, orderBatch: steps.orderBatch.batchNo, flowBatch: steps.flowBatch.batchNo, orders: orderCount(stats),
          ...stats.matched, flowHits: stats.flowRows.hits, flowGaps: stats.flowRows.gaps, elapsedMs: Date.now() - started } });
        return { status: 'success', run: runView(catalog.getRun()), message: `运行完成。${[resultText(stats), ...notices(stats)].join('；')}` };
      });
    });
  }

  function importAdjustments({ filePath }) {
    return exclusive('adjust', () => store.withStaging(async (stagingDir) => {
      const current = currentRun(snapshot());
      if (!current) return noRun();
      const fileName = `${randomUUID()}.sqlite`;
      const outcome = await checked('回导调整', { period: current.period, channels: current.channels.length, ...current.stats.basis },
        () => lane.runWorker('match-adjust', { runPath: store.resolveRel(current.fileRelPath), filePath, stagingDir, resultPath: path.join(stagingDir, fileName), keepOriginals: shared.keepOriginals() }));
      if (outcome.status === 'rejected') {
        return { status: 'rejected', errorCount: outcome.errorCount, errors: outcome.errors, message: `调整内容有 ${outcome.errorCount} 处不合格，未采用；原先读入的调整保持不变` };
      }
      const { rows, grouped, cancelled, same, alone, source } = outcome.summary;
      const adjustFile = { fileName: path.basename(filePath), source, rows, replacedRows: current.adjustments ? current.adjustments.rows : 0 };
      store.placeOriginals(stagingDir, outcome.originals);
      const { staleFile } = store.commitFile(stagingDir, fileName, 'runs', (fileRelPath) => catalog.replaceRunFile({ expectedFile: current.fileRelPath, fileRelPath, originals: outcome.originals, adjustedAt: now().toISOString(),
        adjustments: rows ? { ...outcome.summary, fileName: path.basename(filePath) } : null, stats: { ...outcome.stats, basis: current.stats.basis, adjustFile } }));
      store.removeRels([staleFile]);
      log({ level: 'info', message: `${FEATURE_NAME}：已读取调整`, details: outcome.summary });
      const { differences } = outcome.stats;
      const effects = [[grouped, '归组'], [cancelled, '取消匹配'], [same, '与自动匹配的结果相同']].filter(([n], index) => n || index < 2).map(([n, label]) => `${label} ${n} 行`).join('，');
      return { status: 'success', summary: outcome.summary, run: runView(catalog.getRun()), message: `${rows
        ? `已读取 ${rows} 行调整${current.adjustments ? `（替换了此前读入的 ${current.adjustments.rows} 行调整）` : ''}：${effects}`
        : `「${PENDING_SHEETS.ADJUST}」里没有数据${current.adjustments ? `，已清空此前读入的 ${current.adjustments.rows} 行调整，恢复为自动匹配的结果` : '，没有调整'}`}${alone
        ? `；${alone} 行所在的组只剩一种数据，退回不平` : ''}${differences ? `；${differences} 组合计不等，差额留在不平表` : ''}${sourceNote(source)}` };
    }));
  }

  // revision：界面上显示的那份运行结果的标识。force：有几张互不相干的平盘单会写成同一个主对账ID 也确认（没有带时返回 shared-ids，由界面再问一次）。
  function confirm({ revision, force } = {}) {
    return exclusive('confirm', async () => {
      const snap = snapshot();
      const current = currentRun(snap);
      if (!current) return noRun();
      if (revision !== undefined && revision !== revisionOf(current)) {
        return { status: 'error', message: '运行结果在打开确认框之后已变化（重新运行或调整过），请关闭后重新点击【结果确认】核对' };
      }
      const { stats } = current;
      if (stats.shared && force !== true) return { status: 'shared-ids', count: stats.shared, names: stats.sharedNames, message: `有 ${stats.shared} 个主对账ID 会写给几张互不相干的平盘单` };
      const version = catalog.nextVersion(current.period);
      const batchNo = formatBatchNo(current.period, version);
      return store.withStaging(async (stagingDir) => {
        const fileName = `${randomUUID()}.sqlite`;
        // 分工表的原始文件存在销账那边，换了表就会删掉：复制一份归这个批次。
        const refs = assignmentRefs();
        const { originals, lost } = await lane.runWorker('match-confirm', { ...stepsOf(snap), runPath: store.resolveRel(current.fileRelPath), batchPath: path.join(stagingDir, fileName), stagingDir, batchNo, period: current.period, version,
          sharedOriginals: refs.map(({ sha256 }) => ({ sourcePath: shared.originalPath(sha256), sha256 })) });
        store.placeOriginals(stagingDir, originals, batchFailure);
        const copied = new Set(originals.map((item) => item.sha256));
        const { warning, count: missingOriginals } = originalWarning({ gone: refs.filter((ref) => lost.some((item) => item.sha256 === ref.sha256)), files: originalFiles(), keepOriginals: shared.keepOriginals(), labels: ORIGINAL_LABELS, sourceOf });
        const { fileName: name, sha256, rowCount } = snap.inputs.get(INPUT_KINDS.ASSIGNMENT);
        const saved = store.commitFile(stagingDir, fileName, 'batches', (fileRelPath) => catalog.confirmBatch({ period: current.period, version, batchNo, channels: current.channels, stats, inputFingerprint: current.inputFingerprint,
          fileRelPath, runFile: current.fileRelPath, originals: refs.filter((ref) => copied.has(ref.sha256)), inputs: [{ kind: INPUT_KINDS.ASSIGNMENT, fileName: name, sha256, rowCount }] }, now().toISOString()));
        store.removeRels([saved.runFile]);
        log({ level: warning ? 'warning' : 'info', message: `${FEATURE_NAME}：结果已确认${warning ? '，有原始文件没有存进批次' : ''}`, details: { batchNo, ...stats.basis, ...stats.matched, flowHits: stats.flowRows.hits, flowGaps: stats.flowRows.gaps,
          adjusted: current.adjustments ? current.adjustments.rows : 0, ...(warning ? { missingOriginals } : {}) } });
        return { status: 'success', batch: batchView(saved.batch), warning, message: `已确认，批次 ${batchNo}` };
      });
    });
  }

  // 数据来源：source 'run'（当前待确认结果）或 'batch'（已确认批次，batchId）。paths：读它要打开的文件（批次不依赖前两步的）。
  function resolveSource({ source, batchId }, snap) {
    if (source === 'run') {
      const current = currentRun(snap);
      return current ? { kind: 'run', label: `${current.period}待确认`, stats: current.stats, paths: { dbPath: store.resolveRel(current.fileRelPath), lostMessage: LOST_RUN, ...stepsOf(snap) } } : null;
    }
    const batch = catalog.getBatch(Number(batchId));
    return batch ? { kind: 'batch', label: batch.batchNo, stats: batch.stats, paths: { dbPath: store.resolveRel(batch.fileRelPath), lostMessage: lostBatch(batch.batchNo) } } : null;
  }
  const changedData = () => ({ status: 'error', message: '数据不存在或已变更，请刷新后重试' });
  // 主面板【导出文件】：待确认时导出待确认表；已确认时有 4 个文件，返回 choices 由界面选（选了的带着 section 再来一次）。带 section：导出那一个。只取文件名，不改数据。
  function resolveExport(request = {}) {
    initialize();
    const snap = snapshot();
    if (request.section) {
      const target = resolveSource(request, snap);
      if (!target) return changedData();
      const mode = GAP_SECTIONS.includes(request.section) ? 'gaps' : String(request.section);
      if (!Object.hasOwn(EXPORT_NAMES, mode)) return { status: 'error', message: '导出类型无效' };
      return { status: 'success', mode, defaultFileName: `${EXPORT_NAMES[mode]}_${fileSafe(target.label)}.xlsx` };
    }
    const current = currentRun(snap);
    if (current) return { status: 'success', mode: 'pending', defaultFileName: `${PENDING_NAME}_${current.period}_${stampText(now())}.xlsx` };
    if (stageOf(snap, null) === STAGES.CONFIRMED) {
      const { id, batchNo } = confirmedBatch(snap);
      return { status: 'choose', batchId: id, batchNo, choices: Object.entries(FILE_NAMES).map(([section, label]) => ({ section, label })) };
    }
    if (catalog.getRun()) return noRun();
    const last = catalog.latestBatch();
    return { status: 'error', message: last ? `批次 ${last.batchNo} 确认之后依据的批次、分工、账期或配置变过，或结果用到的以前批次已删除。要导出这个批次，请到【配置/数据管理】的「匹配明细」；要按现在的重新匹配，请重新点击【开始运行】`
      : '还没有可导出的结果，请先点击【开始运行】' };
  }
  function exportFile({ targetPath, mode, source, batchId }) {
    return runtime.exportTo(targetPath, async (expectedTarget) => {
      if (mode !== 'pending' && !Object.hasOwn(EXPORT_NAMES, String(mode))) return { status: 'error', message: '导出类型无效' };
      const target = resolveSource({ source: mode === 'pending' ? 'run' : source, batchId }, snapshot());
      if (!target) return changedData();
      const started = Date.now();
      const outcome = await lane.runWorker('match-export', { ...target.paths, targetPath, expectedTarget, mode, ...(exportPartRows ? { partRows: exportPartRows } : {}) });
      const { rows, orderGaps, flowGaps } = outcome;
      log({ level: 'info', message: `${FEATURE_NAME}：导出文件`, details: { mode, source: target.kind, rows, files: outcome.files.length, elapsedMs: Date.now() - started } });
      const extra = { pending: `匹配明细、平盘单不平 ${orderGaps} 条、银行流水不平 ${flowGaps} 行`, gaps: `平盘单不平、银行流水不平 ${flowGaps} 行` }[mode] || '';
      return runtime.exportedResult(outcome, targetPath, { extra, partsNote: mode === 'pending' ? `；调整填在其中任意一个文件的「${PENDING_SHEETS.ADJUST}」里，回导填了的那一个` : '' });
    });
  }

  function listData() {
    initialize();
    return { status: 'success', pending: runView(currentRun(snapshot())), batches: catalog.listBatches().map(batchView) };
  }
  // 原始文件一览：回导过的待确认表，加上登记在销账那边的分工表。批次里的都存在自己这边。
  function originalFiles() {
    initialize();
    const assignment = shared.read().inputs.get(INPUT_KINDS.ASSIGNMENT);
    return listOriginalFiles({ kinds: ORIGINAL_KINDS, labels: ORIGINAL_LABELS, refs: [...catalog.listOriginalRefs(), ...assignmentRefs()], run: catalog.getRun(), batches: catalog.listBatches(),
      adjustedRows: (stats) => (stats.adjustFile ? stats.adjustFile.rows : 0), inputs: assignment ? [assignment] : [] });
  }
  const sourceOf = (item) => (catalog.listOriginalRefs().some((ref) => ref.sha256 === item.sha256) ? store : shared).originalPath(item.sha256);
  function listOriginals() { return { status: 'success', keepOriginals: shared.keepOriginals(), files: originalFiles() }; }
  function resolveOriginal({ id } = {}) { return runtime.resolveOriginal(originalFiles(), id); }
  function exportOriginal({ id, targetPath }) { return runtime.exportOriginal({ files: originalFiles, itemId: id, targetPath, sourceOf }); }
  const detailsOf = (stats) => ({ ...stats.matched, flowHits: stats.flowRows.hits });
  function deleteData(request = {}) { return runtime.deleteData(request, { inputLabels: {}, batchDetails: detailsOf, runDetails: detailsOf }); }

  // 数据管理的分页读取（只读、数据量小，直接在主进程读）。返回的单元格都是显示文本。
  function listRows({ source, batchId, section, offset = 0, limit = PAGE_LIMIT }) {
    initialize();
    if (rewritingRun() && source === 'run') return runtime.busy();
    if (!Object.hasOwn(ROW_TOTALS, String(section))) return { status: 'error', message: '栏目无效' };
    try {
      const target = resolveSource({ source, batchId }, snapshot());
      if (!target) return changedData();
      const take = Math.max(1, Math.min(PAGE_LIMIT, Number(limit) || PAGE_LIMIT));
      const skip = Math.max(0, Number(offset) || 0);
      const opened = openMatch(target.paths);
      try {
        const part = SECTIONS[section](opened);
        return { status: 'success', headers: [...part.headers], rows: [...part.read(take, skip)].map((row) => part.cellsOf(row).map(textOf)), total: ROW_TOTALS[section](target.stats), offset: skip, note: GAP_SECTIONS.includes(section) ? GAPS_NOTE : '' };
      } finally {
        opened.db.close();
      }
    } catch (error) {
      return failure(error);
    }
  }

  return Object.freeze({ getState, resolveImport, importFile, getConfig, saveConfig, run, importAdjustments, confirm, resolveExport, exportFile, listData, listRows, listOriginals, resolveOriginal, exportOriginal, deleteData,
    // 共用的设置与取消由销账那边做。
    getAssignment: writeoff.getAssignment, saveAssignment: writeoff.saveAssignment, savePeriod: writeoff.savePeriod, saveImportOptions: writeoff.saveImportOptions, cancel: writeoff.cancel,
    // 给另外两个功能用：有没有还没确认、现在还能用的结果。
    hasRun: () => Boolean(currentRun(snapshot())) });
}

module.exports = { CONFIG_KEY, createDataMatchingService };
