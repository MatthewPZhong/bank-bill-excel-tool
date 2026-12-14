'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { openRichWorkbook } = require('../xlsx/rich-workbook');
const {
  SOURCE_TYPES, SOURCE_LABELS, SOURCE_DEFINITIONS, SYSTEM_OP_HEADERS,
  EXPORT_ONLY_STRUCTURES, PENDING_RAW_CONTRACT_V2, headersEqual, isLegacyPendingHeaders, normalizeHeaderRow
} = require('./definitions');
const { describeHeaderMismatch } = require('../file-service/header-structure-diff');
const { hashSourceFile } = require('./source-lineage');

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

function inputFileIdentity(filePath) {
  const stat = fs.statSync(filePath, { bigint: true });
  return Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map((key) => [key, String(stat[key])]));
}
async function inspectWorkbook(filePath, {
  physicalFileId = randomUUID(), onProgress, shouldCancel, sourceStructures = null, disputeKeys = new Map()
} = {}) {
  const rules = headerRulesFor(sourceStructures);
  const fileIdentity = inputFileIdentity(filePath);
  const before = await hashSourceFile(filePath);
  const workbook = await openRichWorkbook(before.filePath, {
    memoryBudgetBytes: 64 * 1024 * 1024, lruMaxEntries: 8192,
    cancelToken: { get cancelled() { return Boolean(shouldCancel && shouldCancel()); } }
  });
  const sources = [];
  try {
    if (workbook.date1904) throw planError('vcc-workbook-invalid', `${before.fileName}：暂不支持 1904 日期系统`);
    for (const sheet of workbook.sheets) {
      onProgress?.({ phase: 'preflight', fileName: before.fileName, sheetName: sheet.name, rows: 0 });
      let meaningfulRows = 0;
      let headerCount = 0;
      let firstHeader = null;
      const diagnostics = [];
      await workbook.scanSheet(sheet.sheetIndex, (row) => {
        if (!row.cells.some((cell) => cell.hasFormula || cell.cellType === 'error' || cellValue(cell) !== '')) return;
        meaningfulRows++;
        const evidence = classifyHeaderRow(rowValues(row), rules);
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
        if (meaningfulRows % 10000 === 0 && onProgress) onProgress({ phase: 'preflight',
          fileName: before.fileName, sheetName: sheet.name, rows: meaningfulRows });
      });
      const status = diagnostics.length || (firstHeader && firstHeader.status !== 'ready') ? 'invalid'
        : firstHeader ? 'ready' : meaningfulRows ? 'unrecognized' : 'empty';
      onProgress?.({ phase: 'preflight', fileName: before.fileName, sheetName: sheet.name, rows: meaningfulRows });
      if (status === 'unrecognized') diagnostics.push({ code: 'vcc-sheet-unrecognized', message: '非空且无法识别；如为说明页，需明确排除' });
      sources.push({ sourceId: randomUUID(), physicalFileId, fileName: before.fileName,
        sheetName: sheet.name, sheetIndex: sheet.sheetIndex, visibility: sheet.state,
        entryPath: sheet.entryPath, status, sourceType: firstHeader?.sourceType,
        headerRow: firstHeader?.headerRow,
        rawContractVersion: firstHeader?.sourceType === SOURCE_TYPES.PENDING ? PENDING_RAW_CONTRACT_V2 : 1,
        ...(firstHeader?.status === 'ready' && firstHeader.sourceHeaders ? { sourceHeaders: [...firstHeader.sourceHeaders] } : {}),
        meaningfulRows, diagnostics });
    }
  } finally { await workbook.close(); }
  await validateDisputeSources(before, sources, { disputeKeys, onProgress, shouldCancel });
  const after = await hashSourceFile(before.filePath);
  if (after.sha256 !== before.sha256 || after.sizeBytes !== before.sizeBytes
      || JSON.stringify(inputFileIdentity(filePath)) !== JSON.stringify(fileIdentity)) {
    throw planError('vcc-import-plan-stale', `${before.fileName}：预检期间文件发生变化，请重新选择`);
  }
  return { ...before, fileIdentity, physicalFileId, sheetCount: sources.length, sources };
}

// v3.2.29 拒付明细整组成功或整组不入库：预检就用正式导入同一读取与校验规则逐行核对，
// 任一行不合规或同批同键不同内容，该 Sheet 置为 invalid（整个计划不能提交），并列出行号。
const DISPUTE_DIAGNOSTIC_LIMIT = 50;
// 两个数在前、年在后的日期文本先按日/月/年读（全软件同一规则）。同一张表里有只能读成月/日/年的日期时，
// 其余月、日分不清的行会被读反，不能继续。
const DAY_OR_MONTH_FIRST = /^(\d{1,2})[-/.](\d{1,2})[-/.](?:\d{4}|\d{2})(?!\d)/;

async function validateDisputeSources(file, sources, { disputeKeys, onProgress, shouldCancel }) {
  const disputeSources = sources.filter((source) => (
    source.sourceType === SOURCE_TYPES.DISPUTE && source.status === 'ready'
  ));
  if (disputeSources.length === 0) return;
  const { openWorkbookSheets, streamDetailRows } = require('./workbook-reader');
  const { mapDisputeRow } = require('./dispute-rows');
  const { cellText } = require('./row-mapper');
  const { indexes } = SOURCE_DEFINITIONS[SOURCE_TYPES.DISPUTE];
  const workbook = await openWorkbookSheets(file.filePath);
  try {
    for (const source of disputeSources) {
      const problems = [];
      let problemRows = 0;
      let scanned = 0;
      const report = (sourceRow, message) => {
        problemRows += 1;
        if (problems.length < DISPUTE_DIAGNOSTIC_LIMIT) problems.push(`第 ${sourceRow} 行：${message}`);
      };
      let monthFirst = null;
      const ambiguousDates = [];
      await streamDetailRows(file.filePath, SOURCE_TYPES.DISPUTE, {
        workbook,
        sheetName: source.sheetName,
        sheetIndex: source.sheetIndex,
        headerRow: source.headerRow,
        sourceHeaders: source.sourceHeaders,
        onDataRow: ({ rowR, values, keyCellType, cellTypeOf }) => {
          if (shouldCancel && shouldCancel()) throw planError('vcc-import-cancelled', '已取消预检');
          scanned += 1;
          if (scanned % 10000 === 0) {
            onProgress?.({ phase: 'preflight', fileName: file.fileName, sheetName: source.sheetName, rows: scanned });
          }
          const row = mapDisputeRow({ values, keyCellType, cellTypeOf, sheetName: source.sheetName, sourceRow: rowR });
          const billDate = cellText(values[indexes.BillDate], cellTypeOf('BillDate'));
          const [leading, following] = (billDate.match(DAY_OR_MONTH_FIRST) || []).slice(1).map(Number);
          if (leading <= 12 && following > 12) monthFirst ||= { rowR, billDate };
          if (row.problems.length > 0) {
            report(rowR, row.problems.map((problem) => problem.message).join('；'));
            return;
          }
          if (leading <= 12 && following <= 12 && leading !== following) ambiguousDates.push({ rowR, billDate });
          const first = disputeKeys.get(row.mainReconId);
          if (!first) {
            disputeKeys.set(row.mainReconId, { contentHash: row.contentHash,
              location: `${file.fileName} / ${source.sheetName} 第 ${rowR} 行` });
          } else if (first.contentHash !== row.contentHash) {
            report(rowR, `主对账ID“${row.mainReconId}”与 ${first.location} 相同，但主体、日期、币种或金额不一致`);
          }
        }
      });
      if (scanned === 0) report(source.headerRow, '表头下没有数据行；当月确实没有拒付时，请不要选择该文件，并在预检弹窗勾选「本月无拒付明细」');
      if (monthFirst) {
        for (const item of ambiguousDates) {
          report(item.rowR, `BillDate“${item.billDate}”分不清月和日（第 ${monthFirst.rowR} 行“${monthFirst.billDate}”是月/日/年），请把该列改为 2026-06-12 这类写法`);
        }
      }
      source.disputeRowCount = scanned;
      if (problemRows === 0) continue;
      source.status = 'invalid';
      source.diagnostics.push({ code: 'vcc-dispute-rows-invalid',
        message: `${source.sheetName}：拒付明细有 ${problemRows} 行不合规，请修正后重新选择文件`,
        detailLines: problemRows > problems.length ? [...problems, `另有 ${problemRows - problems.length} 行未列出`] : problems });
    }
  } finally {
    await workbook.close();
  }
}

async function inspectWorkbookImportPlan(filePaths, options = {}) {
  const paths = [...new Set((filePaths || []).map((filePath) => path.resolve(filePath)))];
  if (!paths.length) throw planError('vcc-import-plan-empty', '请选择至少一个 XLSX 文件');
  const physicalFiles = [];
  const disputeKeys = new Map();
  for (const filePath of paths) {
    options.onProgress?.({ phase: 'preflight', fileName: path.basename(filePath), rows: 0 });
    physicalFiles.push(await inspectWorkbook(filePath, { ...options, disputeKeys }));
  }
  // 本次预检所用的当前结构冻结在计划中：重新预检沿用它，预检后切换模板版本不影响本次导入。
  return { planId: randomUUID(), sourceStructures: options.sourceStructures || null,
    targetMonth: options.targetMonth || null,
    physicalFiles: physicalFiles.map(({ sources: _sources, ...file }) => file),
    sources: physicalFiles.flatMap((file) => file.sources) };
}

function publicImportPlan(plan) {
  return { planId: plan.planId, targetMonth: plan.targetMonth || null, disputeStatus: plan.disputeStatus || null,
    physicalFiles: plan.physicalFiles.map(({ physicalFileId, fileName, sheetCount }) => ({ physicalFileId, fileName, sheetCount })),
    sources: plan.sources.map(({ entryPath: _entryPath, ...source }) => source) };
}

function resolveImportPlan(plan, request = {}) {
  if (!plan || request.planId !== plan.planId) throw planError('vcc-import-plan-stale', '导入计划已失效，请重新预检');
  if (plan.targetMonth && request.targetMonth !== undefined && request.targetMonth !== plan.targetMonth) {
    throw planError('vcc-import-plan-stale', '导入账期与预检账期不一致，请重新预检');
  }
  // 通道主体与空值由拒付明细匹配和自动回填确定，不再接受人工填写。
  if (Object.keys(request.subjectBySourceId || {}).length > 0 || (request.channelCorrections || []).length > 0) {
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
  const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
  const assertNotCancelled = () => {
    if (shouldCancel && shouldCancel()) throw planError('vcc-import-cancelled', '已取消导入');
  };
  for (const file of plan.physicalFiles) {
    assertNotCancelled();
    let fingerprint;
    try {
      fingerprint = await hashSourceFile(file.filePath, { shouldCancel });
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

module.exports = { HEADER_RULES, headerRulesFor, classifyHeaderRow, cellValue, rowValues, inspectWorkbook,
  inspectWorkbookImportPlan, publicImportPlan, resolveImportPlan, revalidateImportPlan, planError, inputFileIdentity };
