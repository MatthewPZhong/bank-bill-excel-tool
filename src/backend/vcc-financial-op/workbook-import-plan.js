'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { openRichWorkbook } = require('../xlsx/rich-workbook');
const {
  SOURCE_TYPES, SOURCE_LABELS, SOURCE_DEFINITIONS, SYSTEM_OP_HEADERS,
  EXPORT_ONLY_STRUCTURES, PENDING_RAW_CONTRACT_V2, PENDING_V1_HEADERS,
  headersEqual, isLegacyPendingHeaders, normalizeHeader, normalizeHeaderRow
} = require('./definitions');
const { describeHeaderMismatch } = require('../file-service/header-structure-diff');
const { hashSourceFile } = require('./source-lineage');
const { richReaderOptions, sheetReaderOptions } = require('./reader-budgets');
const { measureStage } = require('./import-metrics');
const { STAGES, SheetWorkObsoleteError, earliestFailure, openSheetClaims } = require('./sheet-claims');

const HEADER_RULES = Object.freeze([
  [SOURCE_TYPES.RECHARGE, ['穿透节点ID', '订单号', '我方金额']],
  [SOURCE_TYPES.FEE_FX, ['穿透节点ID', '订单号', '我方金额']],
  [SOURCE_TYPES.CHANNEL, ['通道名称', '渠道订单号', '清算净金额']],
  [SOURCE_TYPES.PENDING, ['pending类型', 'PendingBizId', '流水_对账金额']],
  [SOURCE_TYPES.SYSTEM_OP, ['OP发生额', '财务余额', '财务主体余额']],
  [SOURCE_TYPES.DISPUTE, ['主对账ID', '核对流水类型', '汇兑损益币种']]
].map(([sourceType, features], order) => {
  const headers = sourceType === SOURCE_TYPES.SYSTEM_OP ? SYSTEM_OP_HEADERS : SOURCE_DEFINITIONS[sourceType].headers;
  return Object.freeze({ sourceType, features, order, headers, headerSet: new Set(headers) });
}));

// 设置 → 模板文件：sourceStructures = { [sourceType]: { headers, versionLabel } }（仅启用了用户版本的原表）。
//   该原表的识别规则改为当前版本表头（逐列一致），命中时 Sheet 记录 sourceHeaders；其余原表按内置结构。
function headerRulesFor(sourceStructures) {
  if (!sourceStructures) return HEADER_RULES;
  return Object.freeze(HEADER_RULES.map((rule) => {
    const structure = sourceStructures[rule.sourceType];
    if (!structure || !Array.isArray(structure.headers) || !structure.headers.length) return rule;
    const headers = Object.freeze([...structure.headers]);
    return Object.freeze({ ...rule, headers, headerSet: new Set(headers), sourceHeaders: headers,
      versionLabel: String(structure.versionLabel || '') });
  }));
}

// 表头不符时的逐列差异（与各原表当前结构中最接近的一个比较），附模板文件指引。
function headerMismatchLines(actual, rules) {
  return describeHeaderMismatch({
    sheets: [{ name: '', headers: actual }],
    candidates: rules.map((rule) => ({ name: SOURCE_LABELS[rule.sourceType], headers: rule.headers, versionLabel: rule.versionLabel || '' }))
  });
}

function planError(code, message, detailLines = []) {
  return Object.assign(new Error(message), { code, detailLines });
}

function cellValue(cell) {
  if (!cell || cell.cellType === 'blank') return '';
  return cell.cellType === 'number' || cell.cellType === 'date'
    ? cell.rawLexicalValue : String(cell.decodedSemanticValue ?? '');
}

function rowValues(row) {
  const values = [];
  for (const cell of row.cells) values[cell.columnIndex] = cellValue(cell);
  return values;
}

// 多张原表的当前结构与该行完全相同（v3.2.15 B42）：拒绝并列出候选，不按规则顺序静默取第一项，避免进入错误的计算分支。
function ambiguousHeaderEvidence(matches) {
  const names = matches.map((rule) => `「${SOURCE_LABELS[rule.sourceType]}」`);
  return { status: 'invalid', code: 'vcc-sheet-header-ambiguous',
    message: `表头与${names.join('、')}的当前结构完全相同，无法确定来源；请在 设置 → 模板文件 调整其中一张表的当前版本`,
    candidates: matches.map((rule) => ({ sourceType: rule.sourceType, overlap: rule.headers.length, uncertain: false,
      order: rule.order, positionMatches: rule.headers.length, mismatches: [] })),
    detailLines: matches.map((rule) => `${SOURCE_LABELS[rule.sourceType]}：${rule.versionLabel ? `当前版本 ${rule.versionLabel}` : '内置结构'}`) };
}

function classifyHeaderRow(values, rules = HEADER_RULES) {
  const actual = normalizeHeaderRow(values);
  const matches = rules.filter((rule) => headersEqual(actual, rule.headers));
  if (matches.length > 1) return ambiguousHeaderEvidence(matches);
  const exact = matches[0];
  if (exact) {
    return { status: 'ready', sourceType: exact.sourceType, candidates: [],
      ...(exact.sourceHeaders ? { sourceHeaders: exact.sourceHeaders } : {}) };
  }
  if (isLegacyPendingHeaders(actual)) {
    return { status: 'invalid', sourceType: SOURCE_TYPES.PENDING, code: 'pending-template-contract-mismatch',
      message: '旧 48 列 Pending 模板不能重新导入，请使用当前 46 列模板', candidates: [] };
  }
  // 不附“在模板文件导入新版本”的指引：按它启用后重新导入，主体与回填记录会丢失。先比长度：每个非空行都会走到这里。
  const exported = EXPORT_ONLY_STRUCTURES.find((item) => item.headers.length === actual.length && headersEqual(actual, item.headers));
  if (exported) {
    return { status: 'invalid', sourceType: exported.sourceType, code: 'vcc-exported-structure',
      message: `${exported.name}不能重新导入，请使用源系统导出的原表`, candidates: [] };
  }
  const actualSet = new Set(actual.filter(Boolean));
  const candidates = rules.map((rule) => {
    const overlap = [...actualSet].filter((value) => rule.headerSet.has(value)).length;
    const features = rule.features.filter((value) => actualSet.has(value)).length;
    const strong = overlap >= Math.ceil(rule.headers.length / 2) || features >= 2;
    const uncertain = !strong && features === 1 && overlap >= 2;
    if (!strong && !uncertain) return null;
    return { sourceType: rule.sourceType, overlap, uncertain, order: rule.order,
      positionMatches: rule.headers.filter((value, index) => actual[index] === value).length,
      mismatches: Array.from({ length: Math.max(actual.length, rule.headers.length) }, (_, index) => ({
        column: index + 1, expected: rule.headers[index] ?? '（无此列）', actual: actual[index] ?? '（缺失）'
      })).filter((item) => item.expected !== item.actual).slice(0, 8) };
  }).filter(Boolean).sort((a, b) => b.overlap - a.overlap || b.positionMatches - a.positionMatches || a.order - b.order);
  if (!candidates.length) return null;
  const uncertain = candidates.every((candidate) => candidate.uncertain);
  return { status: 'invalid', code: uncertain ? 'vcc-sheet-header-uncertain' : 'vcc-sheet-header-invalid',
    message: uncertain ? '疑似业务表头，不能作为说明页排除' : '业务表头缺列、错序或含额外列', candidates,
    detailLines: headerMismatchLines(actual, rules) };
}

// 词表首字符表：1 表示该字符可能开始一个词表词，或是会被 normalizeHeader 裁掉的空白。
function headerLeadCodes(words) {
  const lead = new Uint8Array(65536);
  for (let code = 0; code < lead.length; code += 1) {
    if (normalizeHeader(String.fromCharCode(code)) === '') lead[code] = 1;
  }
  for (const word of words) if (word) lead[word.charCodeAt(0)] = 1;
  return lead;
}

// 表头预筛：classifyHeaderRow 给出非空结论，要么整行等于某个已知表头，要么与某条规则重合的列数达到它的门槛
//   （半数列、两个特征列，或一个特征列加另一重合列）。每种情况都要求该行含有若干个不同的已知表头词；
//   不同词数低于其中最小的要求时一定返回 null，直接跳过。词表与门槛都由本次规则推出，用户模板版本同样适用。
//   只按整行识别的结构（旧 Pending、软件导出的表）不在规则里：启用用户模板后它们的列名可能不再出现在规则中，要单独加入。
function createHeaderPrefilter(rules = HEADER_RULES) {
  const wholeRowHeaders = [PENDING_V1_HEADERS, ...EXPORT_ONLY_STRUCTURES.map((item) => item.headers)];
  const words = new Set(wholeRowHeaders.flat());
  let required = Math.min(2, ...wholeRowHeaders.map((headers) => new Set(headers.filter(Boolean)).size));
  for (const rule of rules) {
    for (const word of [...rule.headers, ...rule.features]) words.add(word);
    const distinctHeaders = new Set(rule.headers.filter(Boolean)).size;
    required = Math.min(required, Math.ceil(rule.headers.length / 2), distinctHeaders);
  }
  words.delete('');
  required = Math.max(1, required);
  const ordinals = new Map([...words].map((word, index) => [word, index]));
  const lead = headerLeadCodes(words);
  const seenInRow = new Uint32Array(ordinals.size);
  let rowMark = 0;
  return function mayBeHeaderRow(cells) {
    rowMark += 1;
    let distinct = 0;
    for (const cell of cells) {
      const value = cellValue(cell);
      if (value === '' || lead[value.charCodeAt(0)] === 0) continue;
      const ordinal = ordinals.get(normalizeHeader(value));
      if (ordinal === undefined || seenInRow[ordinal] === rowMark) continue;
      seenInRow[ordinal] = rowMark;
      distinct += 1;
      if (distinct >= required) return true;
    }
    return false;
  };
}

function inputFileIdentity(filePath) {
  const stat = fs.statSync(filePath, { bigint: true });
  return Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map((key) => [key, String(stat[key])]));
}
const PREFLIGHT_CANCEL_CODES = new Set(['TOOLBOX_XLSX_CANCELLED', 'vcc-import-cancelled']);

// 单个文件的预检。options 另有四项供线程池使用，缺省时行为不变：
//   metrics 收集各阶段耗时；readerBudgets 为获批内存档位的读取预算；checkMemory 在读取途中检查内存，不足时抛错中止；
//   team 让其他线程一起检查本文件的工作表，见 inspectSheetsWithTeam。
async function inspectWorkbook(filePath, options = {}) {
  return withCancelledCode(options, () => inspectWorkbookFile(filePath, options));
}

// 读取器、文件校验与拒付明细核对各有自己的取消错误码：统一成业务取消码，界面才显示「已取消」而不是出错。
async function withCancelledCode(options, work) {
  try {
    return await work();
  } catch (error) {
    if (options.shouldCancel?.() && PREFLIGHT_CANCEL_CODES.has(error && error.code)) {
      throw planError('vcc-import-cancelled', '已取消预检');
    }
    throw error;
  }
}

// 读取途中反复查询的取消标记；查询时先做执行期检查，检查不过直接抛错中止。
function createCancelToken(shouldCancel, check) {
  return {
    get cancelled() {
      if (check) check();
      return Boolean(shouldCancel && shouldCancel());
    }
  };
}

async function inspectWorkbookFile(filePath, {
  physicalFileId = randomUUID(), onProgress, shouldCancel, sourceStructures = null,
  metrics = null, readerBudgets = undefined, checkMemory = null, team = null
} = {}) {
  const useful = createUsefulCheck(checkMemory);
  const cancelToken = createCancelToken(shouldCancel, useful.check);
  const fileIdentity = inputFileIdentity(filePath);
  const before = await measureStage(metrics, 'hash', () => hashSourceFile(filePath, { shouldCancel }));
  const workbook = await measureStage(metrics, 'open', () => openRichWorkbook(before.filePath, {
    ...richReaderOptions(readerBudgets), cancelToken
  }));
  metrics?.add('files', 1);
  metrics?.add('sourceBytes', before.sizeBytes);
  const context = { file: before, workbook, physicalFileId, sourceStructures, onProgress, shouldCancel, cancelToken,
    useful, metrics, readerBudgets };
  let sources;
  try {
    if (workbook.date1904) throw planError('vcc-workbook-invalid', `${before.fileName}：暂不支持 1904 日期系统`);
    sources = team ? await inspectSheetsWithTeam(context, fileIdentity, team) : await inspectAllSheets(context);
  } finally {
    metrics?.addSharedStrings(workbook.sharedStrings);
    await workbook.close();
  }
  const after = await measureStage(metrics, 'hash', () => hashSourceFile(before.filePath, { shouldCancel }));
  if (after.sha256 !== before.sha256 || after.sizeBytes !== before.sizeBytes || !sameFileIdentity(filePath, fileIdentity)) {
    throw fileChangedError(before.fileName);
  }
  return { ...before, fileIdentity, physicalFileId, sheetCount: sources.length, sources };
}

function sameFileIdentity(filePath, identity) {
  return JSON.stringify(inputFileIdentity(filePath)) === JSON.stringify(identity);
}

function fileChangedError(fileName) {
  return planError('vcc-import-plan-stale', `${fileName}：预检期间文件发生变化，请重新选择`);
}

// 一个线程检查全部工作表：先全部扫描，再逐表核对拒付明细。
async function inspectAllSheets(context) {
  const scanSheet = createSheetScanner(context);
  const sources = [];
  for (const sheet of context.workbook.sheets) sources.push(await scanSheet(sheet));
  const disputeSources = sources.filter(needsDisputeCheck);
  if (disputeSources.length > 0) {
    const disputes = createDisputeChecker(context);
    try {
      for (const source of disputeSources) await disputes.check(source);
    } finally {
      await disputes.close();
    }
  }
  return sources;
}

// 由几个线程一起检查一个文件。本线程打开文件、载入共享字符串后公布出去，其他线程从同一个 claims 领取工作表；
//   全部线程读完并关闭之后，本线程才能清理共享字符串的临时文件、复核文件没有变化。
//   team: { claimsBuffer, publish(task), waitForHelpers() → [{ sources, failures }] }
async function inspectSheetsWithTeam(context, fileIdentity, team) {
  const { file, workbook, physicalFileId } = context;
  const sheetCount = workbook.sheets.length;
  team.publish({ filePath: file.filePath, fileName: file.fileName, physicalFileId, fileIdentity,
    sheetBytes: [...workbook.sheetBytes], spilledSharedStrings: workbook.describeSharedStringsSpill() });
  const parts = [];
  try {
    parts.push(await inspectClaimedSheets(context, openSheetClaims(team.claimsBuffer, sheetCount)));
  } finally {
    parts.push(...await team.waitForHelpers());
  }
  const failure = earliestFailure(parts.flatMap((part) => part.failures));
  if (failure) throw failure.error;
  const sources = parts.flatMap((part) => part.sources).sort((left, right) => left.sheetIndex - right.sheetIndex);
  if (sources.length !== sheetCount || sources.some((source, index) => source.sheetIndex !== index)) {
    throw new Error(`${file.fileName}：预检线程返回的工作表不完整`);
  }
  return sources;
}

// 协助检查另一个线程已打开的文件。task 为该线程 publish 的内容，claimsBuffer 与它相同。
async function inspectWorkbookSheets(task, options = {}) {
  return withCancelledCode(options, () => inspectPublishedSheets(task, options));
}

async function inspectPublishedSheets(task, {
  claimsBuffer, onProgress, shouldCancel, sourceStructures = null, metrics = null, readerBudgets = undefined, checkMemory = null
}) {
  const claims = openSheetClaims(claimsBuffer, task.sheetBytes.length);
  // 线程启动期间工作表可能已被领完。
  if (claims.position() === task.sheetBytes.length) return { sources: [], failures: [] };
  if (!sameFileIdentity(task.filePath, task.fileIdentity)) throw fileChangedError(task.fileName);
  const useful = createUsefulCheck(checkMemory);
  const cancelToken = createCancelToken(shouldCancel, useful.check);
  const workbook = await measureStage(metrics, 'open', () => openRichWorkbook(task.filePath, {
    ...richReaderOptions(readerBudgets), cancelToken, spilledSharedStrings: task.spilledSharedStrings
  }));
  try {
    return await inspectClaimedSheets({ file: task, workbook, physicalFileId: task.physicalFileId, sourceStructures,
      onProgress, shouldCancel, cancelToken, useful, metrics, readerBudgets }, claims);
  } finally {
    metrics?.addSharedStrings(workbook.sharedStrings, { shared: true });
    await workbook.close();
  }
}

// 执行期检查：内存，以及（分线程时）正在做的工作是否还有意义。
function createUsefulCheck(checkMemory) {
  let assertUseful = null;
  return {
    check() {
      if (assertUseful) assertUseful();
      if (checkMemory) checkMemory();
    },
    during(assertion) { assertUseful = assertion; }
  };
}

// 逐张领取工作表，是拒付明细时扫描后接着核对。出错不立即抛出：由打开文件的线程汇总各线程的错误，选出该报的一个。
async function inspectClaimedSheets(context, claims) {
  const scanSheet = createSheetScanner(context);
  const disputes = createDisputeChecker(context);
  const sources = [];
  const failures = [];
  try {
    for (let sheetIndex = claims.next(); sheetIndex >= 0; sheetIndex = claims.next()) {
      let stage = STAGES.SCAN;
      context.useful.during(() => claims.assertUseful(stage, sheetIndex));
      try {
        const source = await scanSheet(context.workbook.sheets[sheetIndex]);
        sources.push(source);
        if (!needsDisputeCheck(source) || claims.isObsolete(STAGES.DISPUTES, sheetIndex)) continue;
        stage = STAGES.DISPUTES;
        await disputes.check(source);
      } catch (error) {
        if (error instanceof SheetWorkObsoleteError) continue;
        if (context.shouldCancel?.()) throw error;
        claims.fail(stage, sheetIndex);
        failures.push({ stage, sheetIndex, error });
      }
    }
  } finally {
    context.useful.during(null);
    await disputes.close();
  }
  return { sources, failures };
}

// 返回扫描一张工作表的函数：识别表头、统计行数、给出该表在导入计划中的条目。
function createSheetScanner({ file, workbook, physicalFileId, sourceStructures, onProgress, metrics }) {
  const rules = headerRulesFor(sourceStructures);
  const mayBeHeaderRow = createHeaderPrefilter(rules);
  return async (sheet) => {
    const reportRows = (rows) => onProgress?.({ phase: 'preflight', stage: 'scan', fileName: file.fileName, sheetName: sheet.name, rows });
    reportRows(0);
    let meaningfulRows = 0;
    let headerCount = 0;
    let firstHeader = null;
    const diagnostics = [];
    await measureStage(metrics, 'scan', () => workbook.scanSheet(sheet.sheetIndex, (row) => {
      if (!row.cells.some((cell) => cell.hasFormula || cell.cellType === 'error' || cellValue(cell) !== '')) return;
      meaningfulRows++;
      const evidence = mayBeHeaderRow(row.cells) ? classifyHeaderRow(rowValues(row), rules) : null;
      if (evidence) {
        headerCount++;
        if (!firstHeader) firstHeader = { ...evidence, headerRow: row.rowIndex };
        if (evidence.status !== 'ready' || headerCount > 1 || row.cells.some((cell) => cell.hasFormula)) {
          const code = headerCount > 1 ? 'vcc-sheet-ambiguous' : (evidence.code || 'vcc-sheet-header-invalid');
          if (diagnostics.length < 20) diagnostics.push({ code, row: row.rowIndex,
            message: `${sheet.name} 第 ${row.rowIndex} 行：${headerCount > 1 ? '存在第二个独立业务表头' : evidence.message || '表头不能含公式'}`,
            candidates: evidence.candidates,
            ...(headerCount === 1 && evidence.detailLines ? { detailLines: evidence.detailLines } : {}) });
        }
      }
      if (meaningfulRows % 10000 === 0) {
        metrics?.sampleMemory();
        reportRows(meaningfulRows);
      }
    }));
    metrics?.add('sheets', 1);
    metrics?.add('rows', meaningfulRows);
    const status = diagnostics.length || (firstHeader && firstHeader.status !== 'ready') ? 'invalid'
      : firstHeader ? 'ready' : meaningfulRows ? 'unrecognized' : 'empty';
    reportRows(meaningfulRows);
    if (status === 'unrecognized') diagnostics.push({ code: 'vcc-sheet-unrecognized', message: '非空且无法识别；如为说明页，需明确排除' });
    return { sourceId: randomUUID(), physicalFileId, fileName: file.fileName,
      sheetName: sheet.name, sheetIndex: sheet.sheetIndex, visibility: sheet.state,
      entryPath: sheet.entryPath, status, sourceType: firstHeader?.sourceType,
      headerRow: firstHeader?.headerRow,
      rawContractVersion: firstHeader?.sourceType === SOURCE_TYPES.PENDING ? PENDING_RAW_CONTRACT_V2 : 1,
      ...(firstHeader?.status === 'ready' && firstHeader.sourceHeaders ? { sourceHeaders: [...firstHeader.sourceHeaders] } : {}),
      meaningfulRows, diagnostics };
  };
}

// v3.2.29 拒付明细整组成功或整组不入库：预检就用正式导入同一读取与校验规则逐行核对，
// 任一行不合规或同批同键不同内容，该 Sheet 置为 invalid（整个计划不能提交），并列出行号。
const DISPUTE_DIAGNOSTIC_LIMIT = 50;
// 两个数在前、年在后的日期文本先按日/月/年读（全软件同一规则）。同一张表里有只能读成月/日/年的日期时，
// 其余月、日分不清的行会被读反，不能继续。不带分隔符的八位写法（06122026）末四位是 19xx、20xx 时，按年份在前一定读不通，同样先按日/月/年读。
const DAY_OR_MONTH_FIRST = [/^(\d{1,2})[-/.](\d{1,2})[-/.](?:\d{4}|\d{2})(?!\d)/, /^(\d{2})(\d{2})(?:19|20)\d{2}(?!\d)/];

// 排在年份前面的两个数；不是这类写法时为空数组。
function numbersBeforeYear(dateText) {
  const match = DAY_OR_MONTH_FIRST.map((pattern) => pattern.exec(dateText)).find(Boolean);
  return match ? [Number(match[1]), Number(match[2])] : [];
}

function needsDisputeCheck(source) {
  return source.sourceType === SOURCE_TYPES.DISPUTE && source.status === 'ready';
}

// 只保留前 DISPUTE_DIAGNOSTIC_LIMIT 条，其余只计数。
function createProblemList() {
  const items = [];
  let total = 0;
  return {
    add(item) {
      total += 1;
      if (items.length < DISPUTE_DIAGNOSTIC_LIMIT) items.push(item);
    },
    result: () => ({ total, items })
  };
}

// 再读一遍拒付明细，直接使用 workbook 已载入的共享字符串，因此要在 workbook 关闭之前关闭。读取器在第一次用到时才打开。
//   check(source) 把这张表自己能判断的结果写进 disputeEvidence。同一主对账ID 是否还出现在别的表或别的文件里，
//   几个线程同时检查时互相看不到：只带出合规行的键与内容哈希，由 settleDisputeSources 统一比对。
//   order 为该行在表内的读取次序，比对后按它排回原来的先后。月日分不清的行内容不可靠，已单独列为问题，不参与比对。
function createDisputeChecker({ file, workbook, onProgress, shouldCancel, cancelToken, useful, metrics, readerBudgets }) {
  const { openWorkbookSheets, streamDetailRows } = require('./workbook-reader');
  const { mapDisputeRow } = require('./dispute-rows');
  const { cellText } = require('./row-mapper');
  const { indexes } = SOURCE_DEFINITIONS[SOURCE_TYPES.DISPUTE];
  const reusableSharedStrings = { provider: workbook.sharedStrings, entryPath: workbook.sharedStringsEntryPath };
  let reader = null;

  async function check(source) {
    if (!reader) reader = await openWorkbookSheets(file.filePath, { ...sheetReaderOptions(readerBudgets), reusableSharedStrings, cancelToken });
    const rows = [];
    const rowProblems = createProblemList();
    const sheetProblems = createProblemList();
    const ambiguousDates = [];
    const reportRows = () => onProgress?.({ phase: 'preflight', stage: 'disputes', fileName: file.fileName, sheetName: source.sheetName, rows: rowCount });
    let monthFirst = null;
    let rowCount = 0;
    await streamDetailRows(file.filePath, SOURCE_TYPES.DISPUTE, {
      workbook: reader,
      sheetName: source.sheetName,
      sheetIndex: source.sheetIndex,
      headerRow: source.headerRow,
      sourceHeaders: source.sourceHeaders,
      onDataRow: ({ rowR, values, keyCellType, cellTypeOf }) => {
        useful.check();
        if (shouldCancel && shouldCancel()) throw planError('vcc-import-cancelled', '已取消预检');
        rowCount += 1;
        if (rowCount % 10000 === 0) {
          metrics?.sampleMemory();
          reportRows();
        }
        const row = mapDisputeRow({ values, keyCellType, cellTypeOf, sheetName: source.sheetName, sourceRow: rowR });
        const billDate = cellText(values[indexes.BillDate], cellTypeOf('BillDate'));
        const [leading, following] = numbersBeforeYear(billDate);
        if (leading <= 12 && following > 12) monthFirst ||= { rowR, billDate };
        if (row.problems.length > 0) {
          rowProblems.add({ order: rowCount, line: `第 ${rowR} 行：${row.problems.map((problem) => problem.message).join('；')}` });
          return;
        }
        if (leading <= 12 && following <= 12 && leading !== following) ambiguousDates.push({ rowR, billDate });
        rows.push({ order: rowCount, rowR, mainReconId: row.mainReconId, contentHash: row.contentHash });
      }
    });
    reportRows();
    if (rowCount === 0) {
      sheetProblems.add({ line: `第 ${source.headerRow} 行：表头下没有数据行；当月确实没有拒付时，请不要选择该文件，并在预检弹窗勾选「本月无拒付明细」` });
    }
    if (monthFirst) {
      for (const item of ambiguousDates) {
        sheetProblems.add({ line: `第 ${item.rowR} 行：BillDate“${item.billDate}”分不清月和日（第 ${monthFirst.rowR} 行“${monthFirst.billDate}”是月/日/年），请把该列改为 2026-06-12 这类写法` });
      }
    }
    const ambiguousRows = new Set(monthFirst ? ambiguousDates.map((item) => item.rowR) : []);
    source.disputeEvidence = { rowCount, rows: rows.filter((row) => !ambiguousRows.has(row.rowR)),
      rowProblems: rowProblems.result(), sheetProblems: sheetProblems.result() };
  }

  return Object.freeze({
    check: (source) => measureStage(metrics, 'disputes', () => check(source)),
    async close() {
      if (!reader) return;
      if (reader.sharedStrings !== workbook.sharedStrings) metrics?.addSharedStrings(reader.sharedStrings);
      await reader.close();
    }
  });
}

// 按文件、工作表、行的次序统一比对各张拒付表，得出每张表的结论。disputeEvidence 只在这里使用，不进入导入计划。
function settleDisputeSources(sources) {
  const firstByKey = new Map();
  return sources.map(({ disputeEvidence, ...source }) => {
    if (!disputeEvidence) return source;
    const { rowCount, rows, rowProblems, sheetProblems } = disputeEvidence;
    const conflicts = createProblemList();
    for (const row of rows) {
      const first = firstByKey.get(row.mainReconId);
      if (!first) {
        firstByKey.set(row.mainReconId, { contentHash: row.contentHash, location: `${source.fileName} / ${source.sheetName} 第 ${row.rowR} 行` });
      } else if (first.contentHash !== row.contentHash) {
        conflicts.add({ order: row.order,
          line: `第 ${row.rowR} 行：主对账ID“${row.mainReconId}”与 ${first.location} 相同，但主体、日期、币种或金额不一致` });
      }
    }
    const conflictRows = conflicts.result();
    const problemRows = rowProblems.total + conflictRows.total + sheetProblems.total;
    const settled = { ...source, disputeRowCount: rowCount };
    if (problemRows === 0) return settled;
    // 各自的前 50 条合在一起，按行序取前 50 条，与逐行检查时列出的相同；整表性的问题排在最后。
    const lines = [...[...rowProblems.items, ...conflictRows.items].sort((left, right) => left.order - right.order), ...sheetProblems.items]
      .slice(0, DISPUTE_DIAGNOSTIC_LIMIT).map((item) => item.line);
    return { ...settled, status: 'invalid', diagnostics: [...source.diagnostics, { code: 'vcc-dispute-rows-invalid',
      message: `${source.sheetName}：拒付明细有 ${problemRows} 行不合规，请修正后重新选择文件`,
      detailLines: problemRows > lines.length ? [...lines, `另有 ${problemRows - lines.length} 行未列出`] : lines }] };
  });
}

// 预检输入：按绝对路径去重并保持选择顺序。
function resolveInspectionPaths(filePaths) {
  const paths = [...new Set((filePaths || []).map((filePath) => path.resolve(filePath)))];
  if (!paths.length) throw planError('vcc-import-plan-empty', '请选择至少一个 XLSX 文件');
  return paths;
}

async function inspectWorkbookImportPlan(filePaths, options = {}) {
  const paths = resolveInspectionPaths(filePaths);
  const physicalFiles = [];
  for (const [index, filePath] of paths.entries()) {
    const onProgress = options.onProgress
      && ((progress) => options.onProgress({ ...progress, fileIndex: index + 1, fileCount: paths.length }));
    onProgress?.({ phase: 'preflight', stage: 'scan', fileName: path.basename(filePath), rows: 0 });
    physicalFiles.push(await inspectWorkbook(filePath, { ...options, onProgress }));
  }
  return assembleImportPlan(physicalFiles, options);
}

// 按文件顺序合并各文件的预检结果；逐个处理与线程池共用，保证计划结构一致。
function assembleImportPlan(physicalFiles, options = {}) {
  // 本次预检所用的当前结构冻结在计划中：重新预检沿用它，预检后切换模板版本不影响本次导入。
  return { planId: randomUUID(), sourceStructures: options.sourceStructures || null,
    targetMonth: options.targetMonth || null,
    physicalFiles: physicalFiles.map(({ sources: _sources, ...file }) => file),
    sources: settleDisputeSources(physicalFiles.flatMap((file) => file.sources)) };
}

function publicImportPlan(plan) {
  return { planId: plan.planId, targetMonth: plan.targetMonth || null, disputeStatus: plan.disputeStatus || null,
    physicalFiles: plan.physicalFiles.map(({ physicalFileId, fileName, sheetCount }) => ({ physicalFileId, fileName, sheetCount })),
    sources: plan.sources.map(({ entryPath: _entryPath, ...source }) => source) };
}

// 已取消的人工参数只允许不传或为空（null、[]、{}）；带内容、或不是普通列表 / 对象的（Map、Set、日期等）一律拒绝，避免调用方以为已经生效。
function isBlankRetiredField(value) {
  if (value == null) return true;
  if (Array.isArray(value)) return value.length === 0;
  return Object.prototype.toString.call(value) === '[object Object]' && Reflect.ownKeys(value).length === 0;
}

function resolveImportPlan(plan, request = {}) {
  if (!plan || request.planId !== plan.planId) throw planError('vcc-import-plan-stale', '导入计划已失效，请重新预检');
  if (plan.targetMonth && request.targetMonth !== undefined && request.targetMonth !== plan.targetMonth) {
    throw planError('vcc-import-plan-stale', '导入账期与预检账期不一致，请重新预检');
  }
  // 通道主体与空值由拒付明细匹配和自动回填确定，不再接受人工填写。
  if (!isBlankRetiredField(request.subjectBySourceId) || !isBlankRetiredField(request.channelCorrections)) {
    throw planError('vcc-import-plan-invalid', '通道明细的主体与空值由软件自动回填，不接受人工填写');
  }
  if (!Array.isArray(request.excludedSheetIds)) {
    throw planError('vcc-import-plan-invalid', '说明页排除参数格式无效');
  }
  const sources = new Map(plan.sources.map((source) => [source.sourceId, source]));
  const excluded = new Set(request.excludedSheetIds);
  if (excluded.size !== request.excludedSheetIds.length) throw planError('vcc-import-plan-invalid', '排除 Sheet 重复');
  for (const id of excluded) {
    if (!sources.has(id) || sources.get(id).status !== 'unrecognized') {
      throw planError('vcc-import-plan-invalid', '只能排除当前计划中的无法识别说明页');
    }
  }
  const bad = plan.sources.filter((source) => source.status === 'invalid');
  if (bad.length) throw planError(bad[0].diagnostics[0]?.code || 'vcc-sheet-header-invalid',
    bad.some((source) => source.diagnostics[0]?.code !== 'vcc-dispute-rows-invalid')
      ? '原表结构错误，整个导入计划未提交' : 'VCC拒付明细有不合规的行，整个导入计划未提交', bad.flatMap((source) => source.diagnostics.flatMap((d) => [
      `${source.fileName} / ${d.message}`, ...(Array.isArray(d.detailLines) ? d.detailLines : [])
    ])));
  const unknown = plan.sources.filter((source) => source.status === 'unrecognized' && !excluded.has(source.sourceId));
  if (unknown.length) throw planError('vcc-sheet-unrecognized', '请明确排除说明页或更换输入', unknown.map((s) => `${s.fileName} / ${s.sheetName}`));
  const ready = plan.sources.filter((source) => source.status === 'ready');
  if (!ready.length) throw planError('vcc-import-plan-empty', '没有可导入的业务 Sheet');
  if (request.noDisputeDeclared === true && ready.some((source) => source.sourceType === SOURCE_TYPES.DISPUTE)) {
    throw planError('vcc-no-dispute-declaration-conflict', '本批已选择 VCC拒付明细，不能同时勾选「本月无拒付明细」');
  }
  return plan.physicalFiles.map((file) => ({ ...file, sheets: ready
    .filter((source) => source.physicalFileId === file.physicalFileId)
  })).filter((file) => file.sheets.length);
}

// 提交前复核在 prepare 阶段运行，尚未进入存档任务生命周期：取消只能靠 worker 的 shouldCancel，
//   每个文件哈希前、哈希中与返回前都检查，取消时抛 vcc-import-cancelled，不让已取消的导入继续写入。
async function revalidateImportPlan(plan, options = {}) {
  const { metrics = null } = options;
  const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
  const assertNotCancelled = () => {
    if (shouldCancel && shouldCancel()) throw planError('vcc-import-cancelled', '已取消导入');
  };
  for (const file of plan.physicalFiles) {
    assertNotCancelled();
    let fingerprint;
    try {
      fingerprint = await measureStage(metrics, 'hash', () => hashSourceFile(file.filePath, { shouldCancel }));
      metrics?.add('files', 1);
      metrics?.add('sourceBytes', fingerprint.sizeBytes);
    } catch (error) {
      if (error && error.code === 'vcc-import-cancelled') throw planError('vcc-import-cancelled', '已取消导入');
      throw planError('vcc-import-plan-stale', `${file.fileName}：预检后的文件已不可读取，请重新预检`, [error.message]);
    }
    assertNotCancelled();
    if (fingerprint.sha256 !== file.sha256 || fingerprint.sizeBytes !== file.sizeBytes
        || JSON.stringify(inputFileIdentity(file.filePath)) !== JSON.stringify(file.fileIdentity)) {
      throw planError('vcc-import-plan-stale', `${file.fileName}：文件已变化，请重新预检`);
    }
    // 字节与文件身份未变、识别结构已冻结在计划中，重新解析只会得到同一份 Sheet 计划，
    // 因此不再整本重扫（v3.2.17）。
  }
  assertNotCancelled();
}

module.exports = { HEADER_RULES, headerRulesFor, classifyHeaderRow, createHeaderPrefilter, cellValue, rowValues, inspectWorkbook, inspectWorkbookSheets,
  resolveInspectionPaths, assembleImportPlan, inspectWorkbookImportPlan, publicImportPlan, resolveImportPlan, revalidateImportPlan, planError, inputFileIdentity };
