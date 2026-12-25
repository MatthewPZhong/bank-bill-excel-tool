'use strict';

// 平盘对账（重做）· 第二步「平盘资金性质校验」的服务（口径见 changes/v3.2.37/feat/position-fund-nature-check/{spec,techdoc}.md）。
// 做法同 ../service.js，两边共用的编排在 ../feature-runtime.js。方法名与销账服务相同，IPC 按 feature 取其中一个。
// 平盘渠道分工表、账单修复表、渠道分工、账期与“是否存储原始文件”登记在销账那一边（writeoff），这里读取，要改时交给它改。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {
  FEATURE_ID, FEATURE_NAME, BANK_HEADERS, TRANSFER_HEADERS, INPUT_KINDS, OWN_KINDS, REQUIRED_KINDS, INPUT_ORDER, INPUT_LABELS, OUTCOME,
  RESULT_LEAD_HEADERS, DETAIL_LEAD_HEADERS, TRANSFER_EXTRA_HEADERS, PENDING_SHEETS
} = require('../../../backend/position-recon/fund-nature/definitions');
const { SHARED_INPUT_KINDS, batchNo: formatBatchNo } = require('../../../backend/position-recon/definitions');
const { textOf } = require('../../../backend/position-recon/cells');
const { lostInput, LOST_RUN, lostBatch, openReadonly } = require('../../../backend/position-recon/files');
const { SOURCE, classifyType, typeKey, skipOptions } = require('../../../backend/position-recon/fund-nature/fund-types');
const { buildChannelIndex } = require('../../../backend/position-recon/fund-nature/channels');
const { accountOf } = require('../../../backend/position-recon/fund-nature/accounts');
const { CONCLUSION, CONCLUSION_LABELS, MAX_RULE_GROUPS, MAX_CONDITIONS, VALUE_MAX, RULE_OPERATORS, defaultConfig, normalizeConfig, parseStoredConfig, compileConfig } = require('../../../backend/position-recon/fund-nature/config');
const { REASON_LABELS } = require('../../../backend/position-recon/fund-nature/decide');
const { MISSING, MISSING_LABELS } = require('../../../backend/position-recon/fund-nature/transfers');
const { openResult, rowsSql, changesOf } = require('../../../backend/position-recon/fund-nature/result-rows');
const { batchFailure } = require('../originals');
const { ADJUSTMENT_KIND, STAGES, stageOf: stageFor, notReady, pickRequest, createFeatureRuntime, listOriginalFiles, failure, digest, stampText, fileSafe, revisionOf } = require('../feature-runtime');

const CONFIG_KEY = 'position_fund_config_v1';
const PAGE_LIMIT = 500;
const ORIGINAL_KINDS = Object.freeze([...INPUT_ORDER, ADJUSTMENT_KIND]);
const ORIGINAL_LABELS = Object.freeze({ ...INPUT_LABELS, [ADJUSTMENT_KIND]: '待确认表（调整）' });
const OWN_LABELS = Object.freeze(Object.fromEntries(OWN_KINDS.map((kind) => [kind, INPUT_LABELS[kind]])));
// 按需的来源：三张订单表按输入类型记，账户表在「设置 → 账户管理」里，不在这里导入。
const ACCOUNT_LABEL = '清结算银行账户表（设置 → 账户管理）';
const SECTION_NAMES = Object.freeze({ result: '平盘资金性质校验结果', unresolved: '平盘资金性质未处理清单', transfers: '调拨平盘对账单' });
// 按需的来源：有对应资金性质的流水、又没有设为不校验时才要。
const ON_DEMAND = Object.freeze([SOURCE.INBOUND, SOURCE.OUTBOUND, SOURCE.PAYOUT, SOURCE.ACCOUNT]);
// 数据管理里能翻看的行：校验结果、未处理清单。
const SECTION_OUTCOME = Object.freeze({ result: OUTCOME.CHANGED, unresolved: OUTCOME.PENDING });

const isSharedKind = (kind) => SHARED_INPUT_KINDS.includes(kind);
const listed = (names) => (names.length > 5 ? `${names.slice(0, 5).join('、')} 等 ${names.length} 个` : names.join('、'));
const sumRows = (items) => items.reduce((total, item) => total + item.rows, 0);
const sourceNote = (source) => ({ other: '；这份文件是另一次运行导出的，不是当前这份结果的，请核对是否选错了文件',
  unknown: '；文件里没有运行标识，看不出是不是当前这份结果导出的，请核对文件是否选对' }[source] || '');
// 各种表导入之后要一直提示的事（随目录行存着，换掉它之前都在）。
function inputWarning(item) {
  const data = (item && item.data) || {};
  if (data.withoutNo) return `有 ${data.withoutNo} 行的「${data.noField}」是空的，不参与核对`;
  return [data.ignored ? `有 ${data.ignored} 行清结算渠道映射缺清结算渠道名或换汇渠道，已跳过` : '',
    data.conflicts ? `有 ${data.conflicts} 个清结算渠道映射到不止一个换汇渠道，要填这些渠道自己的换汇渠道的流水会列入待确认` : ''].filter(Boolean).join('；');
}
// 界面用的统计：原因、缺买入方流水的情况换成名称。
const statsView = ({ reasons, missing, ...stats }) => ({ ...stats, reasons: reasons.map(({ reason, count }) => ({ label: REASON_LABELS[reason], count })), missing: missingView(missing) });
// mismatch：对账单里有单号相同、但对不上的流水；skipped：有单号相同、但按设置不校验的。其余是对账单里没有，要导入。
const missingView = ({ count, groups }) => ({ count, groups: groups.map(({ status, ...group }) => ({ ...group, situation: MISSING_LABELS[status], mismatch: status === MISSING.MISMATCH, skipped: status === MISSING.SKIPPED })) });
const missingNote = ({ missing }) => `${missing.count} 笔调拨缺买入方流水，列在「未处理清单」导出文件的「${PENDING_SHEETS.MISSING}」页`;
const pendingOf = (stats) => stats.counts[OUTCOME.PENDING] + stats.outside[OUTCOME.PENDING];
const changedOf = (stats) => stats.counts[OUTCOME.CHANGED] + stats.outside[OUTCOME.CHANGED];
function resultNote(stats) {
  const { counts, outside, missing, channels, ruleConflicts, skipped } = stats;
  const parts = [
    // 有几种就列几种：是用户自己选的，要能逐项核对（spec I37）。
    skipped.length ? `按设置没有校验 ${sumRows(skipped)} 行（${skipped.map((item) => `${item.name} ${item.rows}`).join('、')}）` : '',
    outside[OUTCOME.CHANGED] || outside[OUTCOME.PENDING] ? `另有其他渠道或补导进来的、由我作为发起方回填的流水 ${outside[OUTCOME.CHANGED]} 行已改、${outside[OUTCOME.PENDING]} 行待确认` : '',
    missing.count ? `有 ${missing.count} 笔调拨缺买入方流水` : '',
    channels.withoutMapping.length ? `换汇渠道 ${listed(channels.withoutMapping)} 没有清结算渠道映射` : '',
    channels.withoutRows.length ? `${listed(channels.withoutRows)} 在银行对账单里没有流水` : '',
    channels.conflicts.length ? `${listed(channels.conflicts.map((item) => item.label))} 映射到不止一个换汇渠道` : '',
    ruleConflicts.count ? `有 ${ruleConflicts.count} 行已核对的流水，自定义规则的结论与订单相反（以订单为准），如 BizId ${ruleConflicts.samples[0]}` : ''
  ].filter(Boolean);
  return `我的渠道共 ${stats.total} 行：已改 ${counts[OUTCOME.CHANGED]}，待确认 ${counts[OUTCOME.PENDING]}，由发起方回填 ${counts[OUTCOME.INITIATOR]}，未命中 ${counts[OUTCOME.MISSED]}，已核对 ${counts[OUTCOME.VERIFIED]}，不判定 ${counts[OUTCOME.NONE]}${parts.map((part) => `；${part}`).join('')}`;
}

// catalog：position_fund_* 目录；writeoff：销账服务；peerLabel：它的名称。dataRoots 见 feature-runtime.js。
// sources：取别处数据的几个函数 { fundTypes()：FundType 枚举模板的值；bankHeaders()：银行对账单识别结构当前用户版本的表头，没有为 null；
//   accountMeta()：账户管理当前账户表的元数据，没有导入为 null；accountRows()：其中的账户 }，前两个是异步的。
// exportPartRows：导出时单个文件的行数上限，只给测试用。
function createFundNatureService({ catalog, writeoff, settings, userDataDir, dataRoots, sources, log: writeLog = () => {}, now = () => new Date(), exportPartRows }) {
  const { shared } = writeoff;
  const { lane } = shared;
  const root = path.join(userDataDir, 'run-data', 'position-fund-nature');
  const runtime = createFeatureRuntime({ id: FEATURE_ID, label: FEATURE_NAME, catalog, root, dataRoots, lane, log: writeLog, now, keepOriginals: shared.keepOriginals, before: shared.initialize, keepLostBatches: true });
  const { log, store, initialize, exclusive } = runtime;

  // 当前的输入（含共用的两张）、分工、账期、配置与账户表。
  function snapshot() {
    const common = shared.read();
    const inputs = new Map([...common.inputs, ...catalog.listInputs().map((item) => [item.kind, item])]);
    let config;
    let configError = null;
    // 存过但读不出来、结构不完整时不改用默认值运行（同销账配置）。
    try { config = parseStoredConfig(settings.get(CONFIG_KEY)); } catch (error) {
      config = defaultConfig();
      configError = error && error.message ? error.message : String(error);
    }
    const { assignment, selection, channels, period } = common;
    const accounts = sources.accountMeta();
    const fingerprint = digest({ inputs: INPUT_ORDER.map((kind) => (inputs.get(kind) ? [kind, inputs.get(kind).sha256, inputs.get(kind).importedAt] : [kind])),
      selection, channels, period, config: configError ? { invalid: configError } : config, accounts: accounts ? [accounts.snapshotNo, accounts.sha256] : null });
    return { inputs, assignment, selection, channels, period, config, configError, accounts, fingerprint };
  }
  const readiness = (snap) => ({ missing: REQUIRED_KINDS.filter((kind) => !snap.inputs.has(kind)).map((kind) => INPUT_LABELS[kind]), selection: snap.selection, period: snap.period });
  const stageOf = (snap, run, latest) => stageFor({ ...readiness(snap), run, confirmed: Boolean(latest) && latest.inputFingerprint === snap.fingerprint });
  const runView = (run) => (run ? { period: run.period, channels: run.channels, stats: statsView(run.stats), adjustments: run.adjustments, adjustFile: run.stats.adjustFile || null,
    createdAt: run.createdAt, revision: revisionOf(run) } : null);
  const batchView = (batch) => (batch ? { id: batch.id, batchNo: batch.batchNo, period: batch.period, version: batch.version, channels: batch.channels, stats: statsView(batch.stats),
    confirmedAt: batch.confirmedAt } : null);
  // 只判断、不删除（见 ../service.js currentRun）。运行之后换了账户表、删了归属核对用到的批次时不会当场作废，在这里认出来。
  function currentRun(snap) {
    const run = catalog.getRun();
    if (!run || run.inputFingerprint !== snap.fingerprint) return null;
    const batches = new Set(catalog.listBatches().map((batch) => batch.batchNo));
    return run.stats.priorBatches.every((batchNo) => batches.has(batchNo)) ? run : null;
  }
  const rewritingRun = () => Boolean(lane.active) && lane.active.feature === FEATURE_ID && ['run', 'confirm', 'adjust'].includes(lane.active.kind);
  const noRun = () => ({ status: 'error', message: catalog.getRun() ? '运行之后输入或设置变过（例如账户管理里换了账户表，或删除了核对过归属的批次），之前的结果不能再用，请重新运行' : '没有待确认的运行结果，请先运行' });

  // 渠道归属要用的三项：映射、分工表里的全部换汇渠道、我的。
  const scopeOf = (snap) => ({ mapping: snap.inputs.get(INPUT_KINDS.MAPPING).data.rows, assigned: [...new Set(snap.assignment.rows.map((row) => row.channel))], mine: snap.channels });
  const pathOf = (snap, kind) => (snap.inputs.has(kind) ? (isSharedKind(kind) ? shared : store).resolveRel(snap.inputs.get(kind).fileRelPath) : null);

  // 银行对账单各渠道、各 FundType 的行数（导入时就数好了）。数据文件写好后不再变，按文件记着，不用每次读。
  let counted = { file: '', rows: [] };
  function bankCounts(item) {
    if (counted.file === item.fileRelPath) return counted.rows;
    const db = openReadonly(store.resolveRel(item.fileRelPath), lostInput(INPUT_LABELS[INPUT_KINDS.BANK]));
    try {
      counted = { file: item.fileRelPath, rows: db.prepare(`SELECT c.name, c.region, t.name AS fundType, n.n FROM bank_counts n
        JOIN bank_channels c ON c.id = n.ch JOIN bank_types t ON t.id = n.ft`).all() };
    } finally {
      db.close();
    }
    return counted.rows;
  }
  // 按需的来源各要核对我的渠道里哪些流水：rows 行数，types 其中各 FundType 的行数；skipped：设为不校验、因此用不到它的行数。
  // 缺表、没选分工时还算不出来，为 null。
  function neededRows(snap) {
    if (!snap.inputs.has(INPUT_KINDS.BANK) || !snap.inputs.has(INPUT_KINDS.MAPPING) || !snap.selection) return null;
    const index = buildChannelIndex(scopeOf(snap));
    const { skip } = compileConfig(snap.config);
    const needed = Object.fromEntries(ON_DEMAND.map((source) => [source, { rows: 0, types: [], skipped: 0 }]));
    for (const row of bankCounts(snap.inputs.get(INPUT_KINDS.BANK))) {
      const { family } = classifyType(row.fundType);
      if (!family || !Object.hasOwn(needed, family.source) || !index.resolve(row.name, row.region).inScope) continue;
      const item = needed[family.source];
      if (skip.has(typeKey(row.fundType))) { item.skipped += row.n; continue; }
      item.rows += row.n;
      const type = item.types.find(({ name }) => name === row.fundType);
      if (type) type.rows += row.n; else item.types.push({ name: row.fundType, rows: row.n });
    }
    return needed;
  }
  // 用得到、却没有导入的来源。
  const lackingSources = (snap, needed) => ON_DEMAND.filter((source) => needed[source].rows && !(source === SOURCE.ACCOUNT ? snap.accounts : snap.inputs.has(source)))
    .map((source) => ({ kind: source, label: source === SOURCE.ACCOUNT ? ACCOUNT_LABEL : INPUT_LABELS[source], rows: needed[source].rows, types: needed[source].types }));

  function getState() {
    initialize();
    const snap = snapshot();
    const rewriting = rewritingRun();
    const run = rewriting ? catalog.getRun() : currentRun(snap);
    const latest = catalog.latestBatchFor(snap.fingerprint) || catalog.latestBatch();
    let needed = null;
    // 只用来显示：读不出来时不说影响多少行，运行时会报出具体问题。
    try { needed = neededRows(snap); } catch (_error) { /* 同上 */ }
    const needOf = (source) => (needed && Object.hasOwn(needed, source) ? { neededRows: needed[source].rows, neededTypes: needed[source].types, skippedRows: needed[source].skipped }
      : { neededRows: null, neededTypes: [], skippedRows: 0 });
    return { status: 'success', busy: lane.active ? lane.active.kind : null, stage: stageOf(snap, run, latest),
      inputs: INPUT_ORDER.map((kind) => {
        const item = snap.inputs.get(kind);
        return { kind, label: INPUT_LABELS[kind], required: REQUIRED_KINDS.includes(kind), shared: isSharedKind(kind), imported: Boolean(item), fileName: item ? item.fileName : null,
          rowCount: item ? item.rowCount : null, importedAt: item ? item.importedAt : null, warning: inputWarning(item), ...needOf(kind) };
      }),
      accounts: { label: ACCOUNT_LABEL, imported: Boolean(snap.accounts), fileName: snap.accounts ? snap.accounts.fileName : null, ...needOf(SOURCE.ACCOUNT) },
      selection: snap.selection, channels: snap.channels, period: snap.period, configError: snap.configError,
      run: runView(run), staleRun: !rewriting && !run && Boolean(catalog.getRun()), latestBatch: batchView(latest), missedImport: runtime.missedImport(), keepOriginals: shared.keepOriginals(),
      // 销账那边有没有还没确认的结果：换共用的表、改分工或账期会让它一起作废，动手前要提示。
      peerRun: shared.hasRun() };
  }

  const buyerFiles = () => { const item = catalog.getInput(INPUT_KINDS.BUYER); return item ? item.data.files : []; };
  const nameOf = (files) => (files.length === 1 ? files[0].fileName : `${files[0].fileName} 等 ${files.length} 个文件`);
  const buyerClearedNote = (kind) => (kind === INPUT_KINDS.BANK && buyerFiles().length ? `；补导过的「${INPUT_LABELS[INPUT_KINDS.BUYER]}」一并清空` : '');
  // 买入方对账单每次与已有的合并：目录行里记着合进去的每个文件，之前存下的原始文件接着归它。
  function buyerImport() {
    const existing = catalog.getInput(INPUT_KINDS.BUYER);
    const before = existing ? existing.data.files : [];
    return {
      payload: { existing: existing ? store.resolveRel(existing.fileRelPath) : null, slots: before.length },
      entryOf(outcome, stamp) {
        const files = [...before, ...outcome.files.map((file) => ({ fileName: file.name, sha256: file.sha256, rowCount: file.rows, importedAt: stamp }))];
        // 序号是第几个合进来的文件，之前存下的原样不变：原始文件一览按（导入时间，序号）认同一个文件，序号变了就会列成两行。
        const kept = catalog.listOriginalRefs().filter((ref) => ref.owner === 'input' && ref.kind === INPUT_KINDS.BUYER)
          .map((ref) => ({ name: ref.fileName, sha256: ref.sha256, sizeBytes: ref.sizeBytes, rows: ref.rowCount, importedAt: ref.importedAt, ordinal: ref.ordinal }));
        return { fileName: nameOf(files), data: { files }, originals: [...kept, ...outcome.originals.map((item, index) => ({ ...item, ordinal: before.length + index }))] };
      },
      noteOf: ({ added, skipped }) => (before.length || skipped ? `（这次新增 ${added} 行${skipped ? `，跳过之前导入过的 ${skipped} 行` : ''}）` : ''),
      rejectedNote: ({ changedRows }) => (changedRows ? `；补导只能增加流水，不能改之前导入过的。要换成更正过的对账单，请先在【配置/数据管理】的「导入文件」里删除「${INPUT_LABELS[INPUT_KINDS.BUYER]}」，再重新补导` : '')
    };
  }
  const needsBank = (kind) => (kind === INPUT_KINDS.BUYER && !catalog.getInput(INPUT_KINDS.BANK)
    ? { status: 'error', message: `请先导入「${INPUT_LABELS[INPUT_KINDS.BANK]}」，再补导买入方的` } : null);
  // 选文件之前问一声（见 ../service.js）。
  function resolveImport({ kind } = {}) {
    if (kind === ADJUSTMENT_KIND) return pickRequest('填好「调整资金性质」的待确认表', false);
    if (!INPUT_ORDER.includes(kind)) return { status: 'error', message: '导入类型无效' };
    return isSharedKind(kind) ? writeoff.resolveImport({ kind }) : needsBank(kind) || pickRequest(INPUT_LABELS[kind], true);
  }
  async function importFile({ kind, filePath, filePaths, isDelivered }) {
    if (isSharedKind(kind)) return writeoff.importFile({ kind, filePath, filePaths, isDelivered, viewer: FEATURE_ID });
    if (!OWN_KINDS.includes(kind)) return lane.active ? runtime.busy() : { status: 'error', message: '导入类型无效' };
    const isBank = kind === INPUT_KINDS.BANK || kind === INPUT_KINDS.BUYER;
    const bankHeaders = isBank ? await sources.bankHeaders() : null;
    // 从这里到占住（importTable 一开始）没有等待：读到的已有文件不会被别的操作换掉。
    if (lane.active) return runtime.busy();
    initialize();
    const blocked = needsBank(kind);
    if (blocked) return blocked;
    const buyer = kind === INPUT_KINDS.BUYER ? buyerImport() : null;
    const cleared = buyerClearedNote(kind);
    return runtime.importTable({ kind, tableLabel: INPUT_LABELS[kind], isDelivered, clears: kind === INPUT_KINDS.BANK ? [INPUT_KINDS.BUYER] : [],
      filePaths: Array.isArray(filePaths) && filePaths.length ? filePaths : [filePath],
      payload: { ...(isBank ? { bankHeaders } : {}), ...(buyer ? buyer.payload : {}) },
      entryOf: buyer ? buyer.entryOf : ({ data, withoutNo, noField, ignored, conflicts }) => (data ? { data: { ...data, ignored, conflicts } } : withoutNo ? { data: { withoutNo, noField } } : {}),
      warningOf: ({ withoutNo, noField, ignored, conflicts }) => inputWarning({ data: { withoutNo, noField, ignored, conflicts } }),
      noteOf: buyer ? buyer.noteOf : () => cleared, ...(buyer ? { rejectedNote: buyer.rejectedNote } : {}) });
  }

  async function getConfig() {
    const types = skipOptions(await sources.fundTypes());
    initialize();
    const snap = snapshot();
    // 存过的 FundType 不在当前的枚举模板里时照样列出来，否则在界面上看不到、也取消不掉。
    const known = new Set(types.map(typeKey));
    return { status: 'success', config: snap.config, configError: snap.configError, channels: snap.channels,
      options: { fundTypes: [...types, ...snap.config.skipCheck.types.filter((type) => !known.has(typeKey(type)))], fields: [...BANK_HEADERS], operators: [...RULE_OPERATORS],
        conclusions: Object.values(CONCLUSION).map((value) => ({ value, label: CONCLUSION_LABELS[value] })), maxGroups: MAX_RULE_GROUPS, maxConditions: MAX_CONDITIONS, valueMax: VALUE_MAX } };
  }
  function saveConfig({ config }) {
    return runtime.saveSetting(() => {
      let normalized;
      try { normalized = normalizeConfig(config); } catch (error) {
        if (error && error.code === 'POSITION_RECON_CONFIG_INVALID') return { status: 'error', message: error.message };
        throw error;
      }
      return { status: 'success', config: normalized, message: '配置已保存', write: () => settings.set(CONFIG_KEY, JSON.stringify(normalized)),
        entry: { level: 'info', message: `${FEATURE_NAME}：已保存配置`, details: { skipTypes: normalized.skipCheck.enabled ? normalized.skipCheck.types.length : 0, rules: normalized.customRules.length } } };
    });
  }

  // skipMissingBuyers：缺买入方流水也继续。没有选择跳过而缺的，运行到这一步就结束并返回清单，原来的结果不动。
  function run({ skipMissingBuyers } = {}) {
    return exclusive('run', async () => {
      const snap = snapshot();
      const blocked = notReady(readiness(snap));
      if (blocked) return blocked;
      if (snap.configError) return { status: 'error', message: `平盘资金性质校验配置无效，请到「配置/数据管理」检查：${snap.configError}` };
      const needed = neededRows(snap);
      const lacking = lackingSources(snap, needed);
      if (lacking.length) {
        return { status: 'missing-orders', missing: lacking, message: `有流水要用这些表核对，还没有导入：${lacking.map((item) => `${item.label}（${item.rows} 行）`).join('、')}` };
      }
      const started = Date.now();
      return store.withStaging(async (stagingDir) => {
        const fileName = `${randomUUID()}.sqlite`;
        const outcome = await lane.runWorker('fund-run', { bankPath: pathOf(snap, INPUT_KINDS.BANK), buyerPath: pathOf(snap, INPUT_KINDS.BUYER), transferPath: pathOf(snap, INPUT_KINDS.TRANSFER),
          repairPath: pathOf(snap, INPUT_KINDS.REPAIR), orderPaths: Object.fromEntries([INPUT_KINDS.INBOUND, INPUT_KINDS.OUTBOUND, INPUT_KINDS.PAYOUT].map((kind) => [kind, pathOf(snap, kind)])),
          ...scopeOf(snap), config: snap.config, accounts: needed[SOURCE.ACCOUNT].rows ? sources.accountRows().map(accountOf) : [],
          batches: catalog.listBatches().sort((left, right) => right.id - left.id).map((batch) => ({ batchPath: store.resolveRel(batch.fileRelPath), batchNo: batch.batchNo })),
          buyerFiles: buyerFiles().map((file) => ({ name: file.fileName, sha256: file.sha256, rows: file.rowCount })), skipMissingBuyers: skipMissingBuyers === true,
          resultPath: path.join(stagingDir, fileName) });
        if (outcome.status === 'missing-buyers') {
          log({ level: 'info', message: `${FEATURE_NAME}：缺买入方流水，等待补导或跳过`, details: { count: outcome.missing.count, elapsedMs: Date.now() - started } });
          return { status: 'missing-buyers', missing: missingView(outcome.missing), message: `有 ${outcome.missing.count} 笔由我发起的调拨找不到买入方流水` };
        }
        const { stats } = outcome;
        const { staleFile } = store.commitFile(stagingDir, fileName, 'runs', (fileRelPath) => catalog.saveRun({ period: snap.period, channels: snap.channels, stats,
          inputFingerprint: snap.fingerprint, fileRelPath }, now().toISOString()));
        store.removeRels([staleFile]);
        log({ level: 'info', message: `${FEATURE_NAME}：运行完成`, details: { period: snap.period, channels: snap.channels.length, rows: stats.total, ...stats.counts,
          outsideChanged: stats.outside[OUTCOME.CHANGED], outsidePending: stats.outside[OUTCOME.PENDING], missingBuyers: stats.missing.count, elapsedMs: Date.now() - started } });
        return { status: 'success', run: runView(catalog.getRun()), message: `运行完成。${resultNote(stats)}` };
      });
    });
  }

  function importAdjustments({ filePath }) {
    return exclusive('adjust', () => store.withStaging(async (stagingDir) => {
      const enumValues = await sources.fundTypes();
      const snap = snapshot();
      const run = currentRun(snap);
      if (!run) return noRun();
      const fileName = `${randomUUID()}.sqlite`;
      const outcome = await lane.runWorker('fund-adjust', { runPath: store.resolveRel(run.fileRelPath), bankPath: pathOf(snap, INPUT_KINDS.BANK), buyerPath: pathOf(snap, INPUT_KINDS.BUYER),
        filePath, stagingDir, resultPath: path.join(stagingDir, fileName), ...scopeOf(snap), config: snap.config, enumValues, keepOriginals: shared.keepOriginals() });
      if (outcome.status === 'rejected') {
        return { status: 'rejected', errorCount: outcome.errorCount, errors: outcome.errors, message: `调整内容有 ${outcome.errorCount} 处不合格，未采用；原先读入的调整保持不变` };
      }
      const { rows, changed, kept, initiator, source } = outcome.summary;
      const adjustFile = { fileName: path.basename(filePath), source, rows, replacedRows: run.adjustments ? run.adjustments.rows : 0 };
      store.placeOriginals(stagingDir, outcome.originals);
      const { staleFile } = store.commitFile(stagingDir, fileName, 'runs', (fileRelPath) => catalog.replaceRunFile({ expectedFile: run.fileRelPath, fileRelPath,
        originals: outcome.originals, adjustedAt: now().toISOString(), adjustments: rows ? { ...outcome.summary, fileName: path.basename(filePath) } : null, stats: { ...outcome.stats, adjustFile } }));
      store.removeRels([staleFile]);
      log({ level: 'info', message: `${FEATURE_NAME}：已读取调整`, details: outcome.summary });
      const left = pendingOf(outcome.stats);
      return { status: 'success', summary: outcome.summary, run: runView(catalog.getRun()), message: `${rows
        ? `已读取 ${rows} 行调整${run.adjustments ? `（替换了此前读入的 ${run.adjustments.rows} 行调整）` : ''}：改值 ${changed} 行，保持原值 ${kept} 行，由发起方回填 ${initiator} 行`
        : `「调整资金性质」里没有数据${run.adjustments ? `，已清空此前读入的 ${run.adjustments.rows} 行调整，恢复为自动判定的结果` : '，没有调整'}`}；还有 ${left} 行待确认${sourceNote(source)}` };
    }));
  }

  // 确认时，这次用到的原始文件里哪些没有存进批次（spec I39）。gone：登记过、但这时复制不了的共用原始文件。登记也没有的（软件关着的时候丢失，启动时已从登记里
  // 去掉；或导入时没有勾选「存储原始导入文件」），只在现在勾选着的时候说明：没有勾选的，本来就不打算存。
  function originalWarning(gone) {
    const isGone = (item) => gone.some((ref) => ref.sha256 === item.sha256);
    const unkept = !shared.keepOriginals() ? [] : originalFiles().filter((item) => (item.current || item.pending) && !isGone(item) && !(item.stored && fs.existsSync(sourceOf(item))));
    const parts = [[gone, '已丢失、读不出来或被改动过，没有存进这个批次'], [unkept, '没有存着（导入时没有勾选「存储原始导入文件」，或已丢失）']].filter(([items]) => items.length)
      .map(([items, text]) => `${[...new Set(items.map((item) => `「${ORIGINAL_LABELS[item.kind]}」的原始文件「${item.fileName}」`))].join('、')}${text}`);
    return { count: gone.length + unkept.length, warning: parts.length ? `${parts.join('；')}，以后不能从这个批次导出` : '' };
  }

  // revision：界面上显示的那份运行结果的标识。force：还有待确认的行没处理也确认（没有带时返回 unresolved，由界面再问一次）。
  function confirm({ revision, force } = {}) {
    return exclusive('confirm', async () => {
      const snap = snapshot();
      const run = currentRun(snap);
      if (!run) return noRun();
      if (revision !== undefined && revision !== revisionOf(run)) {
        return { status: 'error', message: '运行结果在打开确认框之后已变化（重新运行或调整过），请关闭后重新点击【结果确认】核对' };
      }
      const left = pendingOf(run.stats);
      if (left && force !== true) return { status: 'unresolved', count: left, reasons: statsView(run.stats).reasons, message: `还有 ${left} 行待确认没有处理` };
      const version = catalog.nextVersion(run.period);
      const batchNo = formatBatchNo(run.period, version);
      return store.withStaging(async (stagingDir) => {
        const fileName = `${randomUUID()}.sqlite`;
        // 共用两张表的原始文件存在销账那边，换了表就会删掉：复制一份归这个批次。
        const refs = shared.originalRefs();
        const { stats, originals, lost } = await lane.runWorker('fund-confirm', { runPath: store.resolveRel(run.fileRelPath), bankPath: pathOf(snap, INPUT_KINDS.BANK), buyerPath: pathOf(snap, INPUT_KINDS.BUYER),
          batchPath: path.join(stagingDir, fileName), stagingDir, batchNo, period: run.period, version, sharedOriginals: refs.map(({ sha256 }) => ({ sourcePath: shared.originalPath(sha256), sha256 })) });
        // 账户管理里换账户表不经过这里的任务通道：确认期间换了的，这份结果就不对应现在的输入了，不登记。
        if (snapshot().fingerprint !== snap.fingerprint) return noRun();
        store.placeOriginals(stagingDir, originals, batchFailure);
        const copied = new Set(originals.map((item) => item.sha256));
        const { warning, count: missingOriginals } = originalWarning(refs.filter((ref) => lost.some((item) => item.sha256 === ref.sha256)));
        const saved = store.commitFile(stagingDir, fileName, 'batches', (fileRelPath) => catalog.confirmBatch({ period: run.period, version, batchNo, channels: run.channels, stats,
          inputFingerprint: run.inputFingerprint, fileRelPath, runFile: run.fileRelPath, originals: refs.filter((ref) => copied.has(ref.sha256)),
          inputs: INPUT_ORDER.filter((kind) => snap.inputs.has(kind)).map((kind) => {
            const { fileName: name, sha256, rowCount, data } = snap.inputs.get(kind);
            return { kind, fileName: name, sha256, rowCount, ...(data && data.files ? { files: data.files } : {}) };
          }) }, now().toISOString()));
        store.removeRels([saved.runFile]);
        log({ level: warning ? 'warning' : 'info', message: `${FEATURE_NAME}：结果已确认${warning ? '，有原始文件没有存进批次' : ''}`,
          details: { batchNo, changed: changedOf(stats), pending: pendingOf(stats), missingBuyers: stats.missing.count, adjusted: stats.adjusted, ...(warning ? { missingOriginals } : {}) } });
        return { status: 'success', batch: batchView(saved.batch), warning, message: `已确认，批次 ${batchNo}：改动 ${changedOf(stats)} 行${pendingOf(stats)
          ? `；${pendingOf(stats)} 行待确认没有处理，保持原样，列在「未处理清单」里` : ''}${stats.missing.count ? `；${missingNote(stats)}` : ''}` };
      });
    });
  }

  // 数据来源：source 'run'（当前待确认结果）或 'batch'（已确认批次，batchId）。paths：读它要打开的文件（批次不依赖输入文件）。
  function resolveSource({ source, batchId }, snap) {
    if (source === 'run') {
      const run = currentRun(snap);
      return run ? { kind: 'run', label: `${run.period}待确认`, stats: run.stats, paths: { dbPath: store.resolveRel(run.fileRelPath), lostMessage: LOST_RUN, bankPath: pathOf(snap, INPUT_KINDS.BANK), buyerPath: pathOf(snap, INPUT_KINDS.BUYER) } } : null;
    }
    const batch = catalog.getBatch(Number(batchId));
    return batch ? { kind: 'batch', label: batch.batchNo, stats: batch.stats, paths: { dbPath: store.resolveRel(batch.fileRelPath), lostMessage: lostBatch(batch.batchNo) } } : null;
  }
  const changedData = () => ({ status: 'error', message: '数据不存在或已变更，请刷新后重试' });
  // 主面板【导出文件】：待确认时导出待确认表，已确认时导出这个批次的结果。带 section：数据管理里的导出。只取文件名，不改数据。
  function resolveExport(request = {}) {
    initialize();
    const snap = snapshot();
    if (request.section) {
      const target = resolveSource(request, snap);
      if (!target) return changedData();
      if (!Object.hasOwn(SECTION_NAMES, String(request.section))) return { status: 'error', message: '导出类型无效' };
      return { status: 'success', mode: request.section, defaultFileName: `${SECTION_NAMES[request.section]}_${fileSafe(target.label)}.xlsx` };
    }
    const run = currentRun(snap);
    if (run) return { status: 'success', mode: 'pending', defaultFileName: `平盘资金性质待确认表_${run.period}_${stampText(now())}.xlsx` };
    const latest = catalog.latestBatchFor(snap.fingerprint);
    if (latest && stageOf(snap, null, latest) === STAGES.CONFIRMED) {
      return { status: 'success', mode: 'result', batchId: latest.id, defaultFileName: `${SECTION_NAMES.result}_${latest.batchNo}.xlsx` };
    }
    if (catalog.getRun()) return noRun();
    const last = catalog.latestBatch();
    return { status: 'error', message: last ? `批次 ${last.batchNo} 确认之后输入或设置变过。要导出这个批次，请到【配置/数据管理】的「校验结果」；要按现在的输入核对，请重新点击【开始运行】`
      : '还没有可导出的结果，请先点击【开始运行】' };
  }
  function exportFile({ targetPath, mode, source, batchId }) {
    return runtime.exportTo(targetPath, async (expectedTarget) => {
      if (mode !== 'pending' && !Object.hasOwn(SECTION_NAMES, String(mode))) return { status: 'error', message: '导出类型无效' };
      const target = resolveSource({ source: mode === 'pending' ? 'run' : source, batchId }, snapshot());
      if (!target) return changedData();
      const started = Date.now();
      const outcome = await lane.runWorker('fund-export', { ...target.paths, targetPath, expectedTarget, mode, ...(exportPartRows ? { partRows: exportPartRows } : {}) });
      log({ level: 'info', message: `${FEATURE_NAME}：导出文件`, details: { mode, source: target.kind, rows: outcome.rows, files: outcome.files.length, elapsedMs: Date.now() - started } });
      return runtime.exportedResult(outcome, targetPath, { extra: outcome.missing ? `、缺买入方流水 ${outcome.missing} 笔` : '',
        partsNote: mode === 'pending' ? '；调整填在其中任意一个文件的「调整资金性质」里，回导填了的那一个' : '' });
    });
  }

  function listData() {
    initialize();
    return { status: 'success', pending: runView(currentRun(snapshot())), batches: catalog.listBatches().map(batchView) };
  }
  // 原始文件一览：自己的，加上登记在销账那边的共用两张表。批次里的都存在自己这边。
  function originalFiles() {
    initialize();
    const own = catalog.listOriginalRefs();
    const { inputs } = shared.read();
    return listOriginalFiles({ kinds: ORIGINAL_KINDS, labels: ORIGINAL_LABELS, refs: [...own, ...shared.originalRefs()], run: catalog.getRun(), batches: catalog.listBatches(), adjustedRows: (stats) => stats.adjusted,
      inputs: [...inputs.values(), ...catalog.listInputs()] });
  }
  const sourceOf = (item) => (catalog.listOriginalRefs().some((ref) => ref.sha256 === item.sha256) ? store : shared).originalPath(item.sha256);
  function listOriginals() { return { status: 'success', keepOriginals: shared.keepOriginals(), files: originalFiles() }; }
  function resolveOriginal({ id } = {}) { return runtime.resolveOriginal(originalFiles(), id); }
  function exportOriginal({ id, targetPath }) { return runtime.exportOriginal({ files: originalFiles, itemId: id, targetPath, sourceOf }); }

  function deleteData(request = {}) {
    if (request.target === 'input' && isSharedKind(request.kind)) return writeoff.deleteData({ ...request, viewer: FEATURE_ID });
    return runtime.deleteData(request, { inputLabels: OWN_LABELS, clearsOf: (kind) => (kind === INPUT_KINDS.BANK ? [INPUT_KINDS.BUYER] : []), clearedNote: buyerClearedNote,
      batchDetails: (stats) => ({ changed: changedOf(stats) }), runDetails: (stats) => ({ changed: changedOf(stats) }) });
  }

  // 数据管理的分页读取（只读、数据量小，直接在主进程读）。返回的单元格都是显示文本。
  const shown = (value) => value || '空';
  function detailRow(section, row) {
    const changes = changesOf(row);
    const cells = JSON.parse(row.cells).map(textOf);
    for (const change of changes) cells[change.index] = change.newValue;
    return section === 'result'
      ? [changes.map((change) => `${change.column}：${shown(change.oldValue)} → ${shown(change.newValue)}`).join('；'), row.basis, ...cells]
      : [REASON_LABELS[row.reason], row.basis, row.newType, row.newFx, ...cells];
  }
  // note：这一栏里翻不到、但导出文件里有的（缺买入方流水的调拨单）。
  function listRows({ source, batchId, section, offset = 0, limit = PAGE_LIMIT }) {
    initialize();
    if (rewritingRun() && source === 'run') return runtime.busy();
    if (!Object.hasOwn(SECTION_NAMES, String(section))) return { status: 'error', message: '栏目无效' };
    try {
      const target = resolveSource({ source, batchId }, snapshot());
      if (!target) return changedData();
      const take = Math.max(1, Math.min(PAGE_LIMIT, Number(limit) || PAGE_LIMIT));
      const skip = Math.max(0, Number(offset) || 0);
      const { db, cells } = openResult(target.paths);
      try {
        if (section === 'transfers') {
          const rows = db.prepare('SELECT * FROM transfer_rows ORDER BY seq LIMIT ? OFFSET ?').all(take, skip)
            .map((row) => [...JSON.parse(row.cells).map(textOf), row.out_ref, row.in_ref, row.pay_bank, row.recv_bank, row.note]);
          return { status: 'success', headers: [...TRANSFER_HEADERS, ...TRANSFER_EXTRA_HEADERS], rows, total: db.prepare('SELECT COUNT(*) AS total FROM transfer_rows').get().total, offset: skip };
        }
        const outcome = SECTION_OUTCOME[section];
        const rows = db.prepare(rowsSql('final_rows', cells)).all(outcome, take, skip).map((row) => detailRow(section, row));
        return { status: 'success', headers: [...(section === 'result' ? RESULT_LEAD_HEADERS : DETAIL_LEAD_HEADERS.slice(1)), ...BANK_HEADERS], rows,
          total: db.prepare('SELECT COUNT(*) AS total FROM final_rows WHERE outcome = ?').get(outcome).total, offset: skip,
          note: section === 'unresolved' && target.stats.missing.count ? `另有 ${missingNote(target.stats)}` : '' };
      } finally {
        db.close();
      }
    } catch (error) {
      return failure(error);
    }
  }

  return Object.freeze({ getState, resolveImport, importFile, getConfig, saveConfig, run, importAdjustments, confirm, resolveExport, exportFile, listData, listRows, listOriginals, resolveOriginal,
    exportOriginal, deleteData,
    // 共用的设置与取消由销账那边做。
    getAssignment: writeoff.getAssignment, saveAssignment: writeoff.saveAssignment, savePeriod: writeoff.savePeriod, saveImportOptions: writeoff.saveImportOptions, cancel: writeoff.cancel,
    // 给销账那边用：共用的表或设置变了，一并作废的运行结果文件、只有它用到的原始文件（回导过的待确认表）由这里来删。
    hasRun: () => Boolean(catalog.getRun()), removeFiles: (rels) => { store.removeRels(rels); store.sweepOriginals(); } });
}

module.exports = { CONFIG_KEY, createFundNatureService };
