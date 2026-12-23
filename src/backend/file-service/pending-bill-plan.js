'use strict';

// v3.2.35：「存在Pending账单」的处理计划（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3.2–§3.6）。纯函数：
//   余额管理与记录由调用方提供，返回要去掉 / 替换 / 追加的行、记录的变更与逐笔说明，不写任何东西。
//
// 口径（⚠️ 资金）：
// - “重新生成的日期”（isLive）指本次会写进明细的 账户 + 日期。记录的账单日期不在其中时，那笔已在此前交付的明细与余额里：
//   本次不再出账，取消类终态用反向明细冲销；在其中时那天整天重做，未冲销的记录按当前文件重新推导。
// - 已冲销的记录固定不变：原账单日重做时输出存下的原账单，冲销日重做时带上存下的反向明细，两天始终对得上。
// - 本该出账的行因对应到已有记录、或同批另一份文件里有同一笔而去掉时，都要有一条说明（omitted / already-billed / merged）；
//   收支金额与记录不一致时可能是识别值被另一笔复用，一律提示人工核对，不静默去掉。
const path = require('node:path');
const { FileValidationError, normalizeCell } = require('./common');
const { collectSourceRows } = require('./single-date-filter');
const { cloneDetailRowsWith, dropSourceRows } = require('./duplicate-source-rows');
const { isDetailExportAmountRow } = require('./normalizers');
const { buildPendingBillIdentityKey, buildPendingBillIdentityLabel, PENDING_BILL_RULE_GROUPS } = require('./pending-bill');

const RECORD_STATUS = Object.freeze({ open: 'open', resolved: 'resolved' });
const RESOLUTIONS = Object.freeze({
  cleared: 'cleared', reversed: 'reversed', excluded: 'excluded', handled: 'handled', void: 'void'
});
const REVIEW_REASONS = Object.freeze({
  notRecorded: 'not-recorded',
  amountMismatch: 'amount-mismatch',
  splitMismatch: 'split-mismatch',
  clearedThenReversed: 'cleared-then-reversed',
  changedAfterReversal: 'changed-after-reversal',
  changedAfterExcluded: 'changed-after-excluded',
  changedAfterClear: 'changed-after-clear',
  stateUnmatched: 'state-unmatched'
});
// 无法确认当时是否已计入、或已消除后又变化：之后变成取消类终态也不自动冲销
const MANUAL_REASONS = Object.freeze([REVIEW_REASONS.notRecorded, REVIEW_REASONS.clearedThenReversed, REVIEW_REASONS.changedAfterClear]);
const REFUSAL_ROW_LIMIT = 30;

const accountKeyOf = (merchantId, currency) => JSON.stringify([merchantId, currency]);
const dayKeyOf = (accountKey, billDate) => JSON.stringify([accountKey, billDate]);
const recordKeyOf = ({ templateId, identityKey, merchantId, currency }) => (
  JSON.stringify([Number(templateId || 0), identityKey, merchantId, currency])
);

function headerIndex(header, field) {
  return (Array.isArray(header) ? header : []).findIndex((cell) => normalizeCell(cell) === field);
}

// 同名列取第一列，与映射取值一致
function rowToObject(header, row) {
  const result = {};
  (Array.isArray(header) ? header : []).forEach((cell, index) => {
    const field = normalizeCell(cell);
    if (field && !Object.prototype.hasOwnProperty.call(result, field)) result[field] = row && row[index] !== undefined && row[index] !== null ? row[index] : '';
  });
  return result;
}

function objectToRow(header, item) {
  return (Array.isArray(header) ? header : []).map((cell) => {
    const field = normalizeCell(cell);
    return Object.prototype.hasOwnProperty.call(item, field) ? item[field] : '';
  });
}

function amountOf(value) {
  const text = normalizeCell(value).replace(/,/g, '');
  if (text === '') return 0;
  const number = Number(text);
  return Number.isFinite(number) ? number : text;
}

function sameAmount(left, right) {
  const a = amountOf(left);
  const b = amountOf(right);
  return typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 1e-6 : a === b;
}

// 一行里收支金额的合计（记录列表展示用；拆分出的多行相加）
function sumAmounts(rows, field) {
  const values = rows.map((row) => amountOf(row[field]));
  if (values.some((value) => typeof value !== 'number')) return normalizeCell(rows[0] && rows[0][field]);
  const total = values.reduce((sum, value) => sum + value, 0);
  return total === 0 ? '' : String(Number(total.toFixed(8)));
}

// 终态行与记录逐行比对收支、账户、币种；一致返回 ''，否则返回需人工核对的原因
function compareOutputRows(recorded, current) {
  if (!recorded.length || recorded.length !== current.length) return REVIEW_REASONS.splitMismatch;
  const same = recorded.every((row, index) => (
    sameAmount(row['Credit Amount'], current[index]['Credit Amount'])
    && sameAmount(row['Debit Amount'], current[index]['Debit Amount'])
    && normalizeCell(row.MerchantId) === normalizeCell(current[index].MerchantId)
    && normalizeCell(row.Currency) === normalizeCell(current[index].Currency)
  ));
  return same ? '' : REVIEW_REASONS.amountMismatch;
}

// 反向明细：原账单的输出行收支互换、日期改为冲销日，来源用到 Pending字段的列取终态行的值
function buildReversalRows({ recorded, current, targets, reversalDate }) {
  return recorded.map((row, index) => {
    const next = { ...row };
    next['Credit Amount'] = row['Debit Amount'] ?? '';
    next['Debit Amount'] = row['Credit Amount'] ?? '';
    next.BillDate = reversalDate;
    if (Object.prototype.hasOwnProperty.call(next, 'ValueDate')) next.ValueDate = reversalDate;
    if (Object.prototype.hasOwnProperty.call(next, 'Balance')) next.Balance = '';
    targets.forEach((field) => {
      if (Object.prototype.hasOwnProperty.call(next, field)) next[field] = current[index][field] ?? '';
    });
    return next;
  });
}

function pendingInfoOf(entry) {
  const info = entry && entry.detailRows && entry.detailRows.pendingBill;
  return info && typeof info === 'object' && !info.processed ? info : null;
}

// 指定模板导入的条目不带 matchedTemplateId，用处理标记里的模板编号
function resolvePendingBillTemplateId(entry) {
  const info = pendingInfoOf(entry);
  return Number(info && info.templateId || entry && entry.matchedTemplateId || 0);
}

function hasPendingBill(entries) {
  return (Array.isArray(entries) ? entries : []).some((entry) => Boolean(pendingInfoOf(entry)));
}

function ruleLabels(keys) {
  return keys.map((key) => `「${(PENDING_BILL_RULE_GROUPS.find((group) => group.key === key) || {}).label || key}」`).join('、');
}

// 一个文件里会写进明细的源行，带判定结果与各输出行；emptyRows 为变成终态但没有发生额、不进明细的行（渠道取消后把金额改成 0）
function collectFileItems(entry) {
  const detailRows = entry && entry.detailRows;
  if (!Array.isArray(detailRows)) return { items: [], emptyRows: [] };
  const header = detailRows[0] || [];
  const creditIndex = headerIndex(header, 'Credit Amount');
  const debitIndex = headerIndex(header, 'Debit Amount');
  const metas = Array.isArray(detailRows.rowMetas) ? detailRows.rowMetas : [];
  const extras = new Map();
  for (let index = 1; index < detailRows.length; index += 1) {
    const meta = metas[index - 1];
    const sourceRowNumber = Number(meta && meta.sourceRowNumber);
    if (!Number.isInteger(sourceRowNumber)) continue;
    if (!extras.has(sourceRowNumber)) extras.set(sourceRowNumber, { mark: meta.pendingBill || null, rowIndexes: [], firstIndex: index });
    const row = detailRows[index];
    const exported = isDetailExportAmountRow(
      creditIndex < 0 ? '' : row && row[creditIndex],
      debitIndex < 0 ? '' : row && row[debitIndex],
      { hasCredit: creditIndex >= 0, hasDebit: debitIndex >= 0 }
    );
    if (exported) extras.get(sourceRowNumber).rowIndexes.push(index);
  }
  const items = collectSourceRows(detailRows).map((item) => {
    const extra = extras.get(item.sourceRowNumber) || { mark: null, rowIndexes: [] };
    return { ...item, mark: extra.mark, outputRows: () => extra.rowIndexes.map((index) => rowToObject(header, detailRows[index])) };
  });
  const listed = new Set(items.map((item) => item.sourceRowNumber));
  const emptyRows = Array.from(extras)
    .filter(([sourceRowNumber, { mark }]) => mark && (mark.state === 'clear' || mark.state === 'reverse') && !listed.has(sourceRowNumber))
    .map(([sourceRowNumber, { mark, firstIndex }]) => {
      const row = rowToObject(header, detailRows[firstIndex]);
      return { sourceRowNumber, mark, merchantId: normalizeCell(row.MerchantId), currency: normalizeCell(row.Currency) };
    });
  return { items, emptyRows };
}

function createRefusals() {
  const items = [];
  return {
    isEmpty: () => items.length === 0,
    add(file, rowNumbers, reason) {
      items.push({ fileIndex: file.fileIndex, fileName: file.fileName, rowNumbers: [].concat(rowNumbers), reason });
    },
    throwIfAny() {
      if (!items.length) return;
      const reasons = Array.from(new Set(items.map((item) => item.reason)));
      const linesOf = (describeFile) => items.slice(0, REFUSAL_ROW_LIMIT)
        .map((item) => `${describeFile(item)} 第 ${item.rowNumbers.join('、')} 行：${item.reason}`)
        .concat(items.length > REFUSAL_ROW_LIMIT ? [`……共 ${items.length} 处，其余未逐条列出`] : []);
      // persistedDetailLines：写进活动日志与报错文件的明细，不写文件名（可能就是账号）
      throw Object.assign(new FileValidationError(
        'PENDING_BILL_ROWS_INVALID',
        `「存在Pending账单」有 ${items.length} 处账单无法认定，未生成账单：${reasons.slice(0, 3).join('；')}`,
        {
          detailLines: linesOf((item) => item.fileName),
          context: { rowNumbers: items.flatMap((item) => item.rowNumbers).slice(0, REFUSAL_ROW_LIMIT) }
        }
      ), { persistedDetailLines: linesOf((item) => `第 ${item.fileIndex + 1} 个文件`) });
    }
  };
}

const REFUSAL_TEXT = Object.freeze({
  incomplete: '过渡态或终态的账单缺少账单日期、账户号，或收支同时有值',
  emptyIdentity: '识别字段的值为空，请改用需要拼接字段或其他字段',
  unverifiedIdentity: '识别字段的值超出可精确读取的位数，无法核对原值，请把该列改成文本后重新导出账单',
  duplicateIdentity: '识别字段的值在同一文件内重复，请改用需要拼接字段或其他字段',
  finalConflict: '同一笔账单在几份文件里的终态不同，请只导入最新下载的账单',
  amountConflict: '识别字段的值相同的账单在几份文件里的收支金额不同，请只导入最新下载的账单；确实不是同一笔时改用需要拼接字段或其他字段'
});

// entries：本批条目（逐文件「单一日期文件过滤」之前），keptEntries：之后的条目（没有勾选时与 entries 相同），两者顺序一致。
//   条目带 scope（生成组）。
// records：参与模板的已有记录（见 statement-pending-bill-repository.js）。
// hasBalance({ bankName, merchantId, currency, billDate })：余额管理里已有当天余额（自动结转不算）。
// batchEndDate：Billflow 任务结束日；界面导入不传，取本批最晚的账单日期。
function planPendingBills({ entries, keptEntries = entries, records = [], hasBalance, batchEndDate = '' }) {
  const list = Array.isArray(entries) ? entries : [];
  const plan = {
    dropRowNumbers: list.map(() => []),
    replacements: list.map(() => new Map()),
    appended: list.map(() => []),
    oldDayRows: [],
    mutations: [],
    notices: [],
    unmatched: [],
    templateIds: []
  };
  const scopes = new Map();
  list.forEach((entry, fileIndex) => {
    const scope = entry && entry.scope !== undefined ? String(entry.scope) : '';
    if (!scopes.has(scope)) scopes.set(scope, []);
    scopes.get(scope).push(fileIndex);
  });
  const recordsByTemplate = new Map();
  (Array.isArray(records) ? records : []).forEach((record) => {
    const templateId = Number(record.templateId || 0);
    if (!recordsByTemplate.has(templateId)) recordsByTemplate.set(templateId, []);
    recordsByTemplate.get(templateId).push(record);
  });
  const refusals = createRefusals();
  scopes.forEach((fileIndexes) => {
    if (!fileIndexes.some((fileIndex) => pendingInfoOf(list[fileIndex]))) return;
    const files = fileIndexes.map((fileIndex) => buildFile({ list, keptEntries, fileIndex }));
    let outcome = planScope({ files, recordsByTemplate, hasBalance, batchEndDate, refusals });
    // Billflow：去掉旧日期后什么都不剩时保留文件里最晚的一天，避免把“没有新交易”判成明细为空（spec §5）
    if (batchEndDate && refusals.isEmpty() && outcome && !outcome.keptRowCount && !outcome.appended.length && outcome.fileLatest && outcome.fileLatest < batchEndDate) {
      outcome = planScope({ files, recordsByTemplate, hasBalance, batchEndDate, refusals, oldBefore: outcome.fileLatest });
    }
    if (!outcome) return;
    outcome.dropped.forEach(({ fileIndex, sourceRowNumber }) => plan.dropRowNumbers[fileIndex].push(sourceRowNumber));
    outcome.replaced.forEach(({ fileIndex, sourceRowNumber, rows }) => plan.replacements[fileIndex].set(sourceRowNumber, rows));
    outcome.appended.forEach(({ fileIndex, ...item }) => plan.appended[fileIndex].push(item));
    plan.oldDayRows.push(...outcome.oldDayRows);
    plan.mutations.push(...outcome.mutations);
    plan.notices.push(...outcome.notices);
    plan.unmatched.push(...outcome.unmatched);
    plan.templateIds.push(...outcome.templateIds);
  });
  refusals.throwIfAny();
  plan.templateIds = Array.from(new Set(plan.templateIds));
  return plan;
}

function buildFile({ list, keptEntries, fileIndex }) {
  const entry = list[fileIndex];
  const info = pendingInfoOf(entry);
  const kept = keptEntries[fileIndex];
  // 逐文件口径去掉的行（同批另一份文件是那天的账单）：状态仍参与比对，本身不输出
  const keptRowNumbers = kept === entry
    ? null
    : new Set((kept.detailRows.rowMetas || []).map((meta) => Number(meta && meta.sourceRowNumber)));
  const singleDate = entry && entry.detailRows && entry.detailRows.singleDateFilter;
  const { items, emptyRows } = collectFileItems(entry);
  items.forEach((item) => { item.fileFiltered = Boolean(keptRowNumbers && !keptRowNumbers.has(item.sourceRowNumber)); });
  return {
    fileIndex,
    info,
    items,
    emptyRows,
    templateId: resolvePendingBillTemplateId(entry),
    fileName: path.basename(String(entry && entry.filePath || '')),
    bankName: singleDate ? singleDate.bankName : ''
  };
}

function planScope({ files, recordsByTemplate, hasBalance, batchEndDate, refusals, oldBefore = '' }) {
  const dates = files.flatMap((file) => file.items
    .filter((item) => !item.unverified)
    .flatMap((item) => item.outputs.map((output) => output.billDate)));
  if (!dates.length && !batchEndDate) return null;
  const fileLatest = dates.reduce((max, date) => (date > max ? date : max), '');
  const batchMin = dates.reduce((min, date) => (min === '' || date < min ? date : min), '');
  const batchLatest = batchEndDate || fileLatest;
  // 早于它的日期才可能是“做过的旧日期”
  const oldLimit = oldBefore || batchLatest;

  const balanceCache = new Map();
  const isDone = (bankName, merchantId, currency, billDate) => {
    const key = JSON.stringify([bankName, merchantId, currency, billDate]);
    if (!balanceCache.has(key)) balanceCache.set(key, Boolean(hasBalance({ bankName, merchantId, currency, billDate })));
    return balanceCache.get(key);
  };

  // ===== 旧日期：同一账户同一天只要有一行去不掉，这一天就一行都不去掉（只剩一部分会被当成全天的明细，把已有余额改错）=====
  const keptOldDays = new Set();
  const canDropOldDay = (file, item) => Boolean(file.info) && !item.untouchable && !item.unverified && item.outputs.length > 0
    && item.outputs.every((output) => output.billDate < oldLimit
      && !keptOldDays.has(dayKeyOf(output.accountKey, output.billDate))
      && isDone(file.bankName, output.merchantId, output.currency, output.billDate));
  for (let changed = true; changed;) {
    changed = false;
    files.forEach((file) => file.items.forEach((item) => {
      if (item.fileFiltered || canDropOldDay(file, item)) return;
      item.outputs.forEach((output) => {
        const key = dayKeyOf(output.accountKey, output.billDate);
        if (keptOldDays.has(key)) return;
        keptOldDays.add(key);
        changed = true;
      });
    }));
  }
  const dropped = [];
  const oldDayRows = [];
  const presentAccounts = new Set();
  const generatedDays = new Set();
  files.forEach((file) => file.items.forEach((item) => {
    item.outputs.forEach((output) => presentAccounts.add(output.accountKey));
    item.oldDay = !item.fileFiltered && canDropOldDay(file, item);
    item.kept = !item.fileFiltered && !item.oldDay;
    if (item.oldDay) {
      dropped.push({ fileIndex: file.fileIndex, sourceRowNumber: item.sourceRowNumber });
      item.outputs.forEach((output) => oldDayRows.push({
        fileIndex: file.fileIndex,
        fileName: file.fileName,
        sourceRowNumber: item.sourceRowNumber,
        merchantId: output.merchantId,
        currency: output.currency,
        billDate: output.billDate,
        creditAmount: output.creditAmount,
        debitAmount: output.debitAmount
      }));
    }
    if (item.kept) item.outputs.forEach((output) => generatedDays.add(dayKeyOf(output.accountKey, output.billDate)));
  }));

  const isLive = (bankName, merchantId, currency, billDate) => {
    const accountKey = accountKeyOf(merchantId, currency);
    if (generatedDays.has(dayKeyOf(accountKey, billDate))) return true;
    if (!presentAccounts.has(accountKey) || !billDate || billDate > batchLatest) return false;
    if (billDate === batchLatest) return true;
    return batchMin !== '' && billDate >= batchMin && !isDone(bankName, merchantId, currency, billDate);
  };

  const result = {
    dropped, replaced: [], appended: [], oldDayRows, mutations: [], notices: [], unmatched: [], templateIds: [], fileLatest, keptRowCount: 0
  };
  const templates = new Map();
  files.filter((file) => file.info).forEach((file) => {
    if (!templates.has(file.templateId)) templates.set(file.templateId, []);
    templates.get(file.templateId).push(file);
  });
  templates.forEach((templateFiles, templateId) => {
    result.templateIds.push(templateId);
    planTemplate({
      templateId, files: templateFiles, records: recordsByTemplate.get(templateId) || [],
      result, isLive, isDone, generatedDays, presentAccounts, batchLatest, batchMin, refusals
    });
  });
  const removed = new Set(result.dropped.map((item) => JSON.stringify([item.fileIndex, item.sourceRowNumber])));
  files.forEach((file) => file.items.forEach((item) => {
    if (item.kept && !removed.has(JSON.stringify([file.fileIndex, item.sourceRowNumber]))) result.keptRowCount += 1;
  }));
  return result;
}

function planTemplate({
  templateId, files, records, result, isLive, isDone, generatedDays, presentAccounts, batchLatest, batchMin, refusals
}) {
  const bankName = files[0].bankName;
  const recordByKey = new Map(records.map((record) => [recordKeyOf(record), record]));
  const homeFileOf = (accountKey) => files.find((file) => file.items.some((item) => (
    item.outputs.some((output) => output.accountKey === accountKey)
  ))) || files[0];

  // ===== 按识别值 + 账户 + 币种归组：过渡态、取消类终态的行，以及对应到已有记录的行 =====
  const groups = new Map();
  files.forEach((file) => {
    let unmatchedCount = 0;
    file.items.forEach((item) => {
      const mark = item.mark;
      if (!mark) return;
      const tracked = mark.state === 'pending' || mark.state === 'reverse';
      if (mark.matched.length > 1) {
        refusals.add(file, item.sourceRowNumber, `同时命中${ruleLabels(mark.matched)}的判定规则，请修改规则`);
        return;
      }
      if (item.kept && mark.matched.length === 0) unmatchedCount += 1;
      if (item.untouchable || !item.outputs.length) {
        if (tracked) refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.incomplete);
        return;
      }
      const identityKey = buildPendingBillIdentityKey(mark.parts);
      if (!identityKey) {
        if (tracked) refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.emptyIdentity);
        return;
      }
      const { merchantId, currency } = item.outputs[0];
      const key = recordKeyOf({ templateId, identityKey, merchantId, currency });
      if (!groups.has(key)) groups.set(key, { key, identityKey, merchantId, currency, parts: mark.parts, observations: [], tracked: false });
      const group = groups.get(key);
      group.observations.push({ file, item, mark });
      if (tracked) group.tracked = true;
    });
    if (unmatchedCount && file.info.hasClearRules) {
      result.unmatched.push({ fileIndex: file.fileIndex, fileName: file.fileName, count: unmatchedCount });
    }
  });

  const resolutions = new Map();
  groups.forEach((group) => {
    const record = recordByKey.get(group.key) || null;
    if (!group.tracked && !record) return;
    const unverified = group.observations.filter(({ mark }) => mark.unverified);
    if (unverified.length) {
      unverified.forEach(({ file, item }) => refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.unverifiedIdentity));
      return;
    }
    const byFile = new Map();
    group.observations.forEach(({ file, item }) => {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(item.sourceRowNumber);
    });
    const duplicated = Array.from(byFile).filter(([, rowNumbers]) => rowNumbers.length > 1);
    if (duplicated.length) {
      duplicated.forEach(([file, rowNumbers]) => refusals.add(file, rowNumbers, REFUSAL_TEXT.duplicateIdentity));
      return;
    }
    const finals = new Set(group.observations.map(({ mark }) => mark.state).filter((state) => state === 'clear' || state === 'reverse'));
    if (finals.size > 1) {
      group.observations.forEach(({ file, item }) => refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.finalConflict));
      return;
    }
    // 同批几份文件含同一笔：终态优先，其次取会输出的那一行
    const rank = ({ item, mark }) => (finals.has(mark.state) ? 4 : 0) + (mark.state === 'pending' ? 2 : 0) + (item.kept ? 1 : 0);
    const current = group.observations.reduce((best, item) => (rank(item) > rank(best) ? item : best));
    // 会输出的几行只留一行：金额不同就不能确定是同一笔，不能去掉
    const kept = group.observations.filter(({ item }) => item.kept);
    if (kept.length > 1 && kept.some(({ item }) => compareOutputRows(current.item.outputRows(), item.outputRows()))) {
      kept.forEach(({ file, item }) => refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.amountConflict));
      return;
    }
    resolutions.set(group.key, { group, record, current, state: current.mark.state });
  });

  const context = { templateId, bankName, result, isLive, batchLatest, homeFileOf };
  resolutions.forEach((resolution) => resolveGroup(resolution, context));

  // ===== 已冲销的记录：原账单日、冲销日重做时原样带上 =====
  records.filter((record) => record.reversalDate).forEach((record) => {
    const accountKey = accountKeyOf(record.merchantId, record.currency);
    // 一行拆成多个账户 / 币种时逐行判断：只带上本次重做那一天的账户，不给没有重做的账户留下残缺的一天
    const append = (rows, billDate, kind) => {
      const liveRows = rows.filter((row) => isLive(bankName, normalizeCell(row.MerchantId), normalizeCell(row.Currency), billDate));
      if (liveRows.length) result.appended.push({ fileIndex: homeFileOf(accountKey).fileIndex, rows: liveRows, kind, recordKey: recordKeyOf(record) });
      return liveRows.length > 0;
    };
    append(record.outputRows, record.billDate, 'original');
    if (append(record.reversalRows, record.reversalDate, 'reversal')) {
      result.notices.push(noticeOf(record, 'reversal-repeated'));
    } else if (!presentAccounts.has(accountKey) && record.reversalDate <= batchLatest && batchMin && record.reversalDate >= batchMin
      && !isDone(bankName, record.merchantId, record.currency, record.reversalDate)) {
      // 冲销日没有余额、本批又没有这个账户：反向明细带不上，提示人工核对
      result.notices.push(noticeOf(record, 'reversal-missing'));
    }
  });

  // ===== 账单日整天重做、文件里却没有这一笔：那天的明细已不含它，记录作废 =====
  records.forEach((record) => {
    if (record.status !== RECORD_STATUS.open || record.reversalDate || !record.billed || groups.has(recordKeyOf(record))) return;
    if (!generatedDays.has(dayKeyOf(accountKeyOf(record.merchantId, record.currency), record.billDate))) return;
    const next = { ...record, status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.void, reviewReason: '', billed: false };
    result.mutations.push(next);
    result.notices.push(noticeOf(next, 'void'));
    recordByKey.delete(recordKeyOf(record));
  });

  // ===== 已变成终态但没有发生额的行（渠道取消后把金额改成 0）：与记录的金额对不上，提示人工核对 =====
  files.forEach((file) => file.emptyRows.forEach((item) => {
    const identityKey = buildPendingBillIdentityKey(item.mark.parts);
    const key = recordKeyOf({ templateId, identityKey, merchantId: item.merchantId, currency: item.currency });
    const record = identityKey && !groups.has(key) ? recordByKey.get(key) : null;
    if (!record || record.reversalDate || !record.billed) return;
    // 已消除的只看又被取消的；账单日本次重做时，那天的明细已不含这一笔，不必核对
    const clearedAgain = record.resolution === RESOLUTIONS.cleared && item.mark.state === 'reverse'
      && !(record.finalBatchDate && batchLatest < record.finalBatchDate)
      && !generatedDays.has(dayKeyOf(accountKeyOf(record.merchantId, record.currency), record.billDate));
    if (record.status !== RECORD_STATUS.open && !clearedAgain) return;
    recordByKey.delete(key);
    const reviewReason = MANUAL_REASONS.includes(record.reviewReason) ? record.reviewReason : REVIEW_REASONS.amountMismatch;
    const next = {
      ...record,
      status: RECORD_STATUS.open,
      resolution: '',
      reviewReason: clearedAgain ? REVIEW_REASONS.clearedThenReversed : reviewReason,
      finalStateText: item.mark.stateText,
      finalSource: rowToObject(file.info.headers, item.mark.source),
      finalBatchDate: batchLatest
    };
    result.mutations.push(next);
    result.notices.push(noticeOf(next, 'review', { file, item }));
  }));
}

// omitted：文件里这一行的日期在本次要生成的日期里，但没有输出
function noticeOf(record, kind, observation = null, { omitted = false } = {}) {
  return {
    kind,
    templateId: Number(record.templateId || 0),
    merchantId: record.merchantId,
    currency: record.currency,
    billDate: record.billDate,
    reversalDate: record.reversalDate || '',
    creditAmount: record.creditAmount,
    debitAmount: record.debitAmount,
    identityLabel: record.identityLabel,
    pendingStateText: record.pendingStateText || '',
    finalStateText: record.finalStateText || '',
    reviewReason: record.reviewReason || '',
    ...(omitted ? { omitted } : {}),
    ...(observation ? {
      fileIndex: observation.file.fileIndex, fileName: observation.file.fileName, sourceRowNumber: observation.item.sourceRowNumber
    } : {})
  };
}

// 一组（同一笔账单）与记录比对，决定输出哪一行、记录怎么变
function resolveGroup({ group, record: stored, current, state }, { templateId, bankName, result, isLive, batchLatest, homeFileOf }) {
  const record = stored && stored.resolution !== RESOLUTIONS.void ? stored : null;
  const keptObservations = group.observations.filter(({ item }) => item.kept);
  const source = () => rowToObject(current.file.info.headers, current.mark.source);
  const currentRows = current.item.outputRows();

  const drop = (observation) => result.dropped.push({ fileIndex: observation.file.fileIndex, sourceRowNumber: observation.item.sourceRowNumber });
  const dropKept = () => keptObservations.forEach(drop);
  // 只输出一次：代表行本身会输出时用它，否则把会输出的那一行换成代表行的内容
  const outputOnce = () => {
    const position = keptObservations.includes(current) ? current : keptObservations[0];
    keptObservations.filter((observation) => observation !== position).forEach((observation) => {
      drop(observation);
      result.notices.push(noticeOf({
        ...group, templateId, ...identity, billDate: observation.item.outputs[0].billDate,
        creditAmount: sumAmounts(currentRows, 'Credit Amount'), debitAmount: sumAmounts(currentRows, 'Debit Amount')
      }, 'merged', observation));
    });
    if (position !== current) {
      result.replaced.push({ fileIndex: position.file.fileIndex, sourceRowNumber: position.item.sourceRowNumber, rows: currentRows });
    }
  };
  // 文件里的这一行不输出时，本该输出的要写明
  const note = (target, kind, { omitted = false } = {}) => {
    result.notices.push(noticeOf(target, kind, keptObservations[0] || current, { omitted: omitted && keptObservations.length > 0 }));
  };
  const save = (changes, kind, options) => {
    result.mutations.push(changes);
    if (kind) note(changes, kind, options);
  };
  const base = record || stored || {
    id: null, templateId, identityKey: group.identityKey, merchantId: group.merchantId, currency: group.currency
  };
  const identity = { identityLabel: buildPendingBillIdentityLabel(group.parts) };
  // 重新记为本次出账的过渡态账单
  const openRecord = (extra = {}) => ({
    ...base,
    ...identity,
    billDate: current.item.outputs[0].billDate,
    creditAmount: sumAmounts(currentRows, 'Credit Amount'),
    debitAmount: sumAmounts(currentRows, 'Debit Amount'),
    status: RECORD_STATUS.open,
    resolution: '',
    reviewReason: '',
    billed: true,
    pendingStateText: current.mark.stateText,
    finalStateText: '',
    pendingSource: source(),
    finalSource: null,
    finalBatchDate: '',
    outputRows: currentRows,
    reversalDate: '',
    reversalRows: [],
    ...extra
  });
  const finalFields = () => ({ finalStateText: current.mark.stateText, finalSource: source(), finalBatchDate: batchLatest });
  // 首次即取消，或原账单日重做时已是取消类终态：不出账，只留底
  const excludeRecord = () => ({
    ...(record || {
      ...base, ...identity, pendingStateText: '', pendingSource: null
    }),
    billDate: current.item.outputs[0].billDate,
    creditAmount: sumAmounts(currentRows, 'Credit Amount'),
    debitAmount: sumAmounts(currentRows, 'Debit Amount'),
    status: RECORD_STATUS.resolved,
    resolution: RESOLUTIONS.excluded,
    reviewReason: '',
    billed: false,
    outputRows: currentRows,
    reversalDate: '',
    reversalRows: [],
    ...finalFields()
  });
  const review = (target, reviewReason, options) => save({
    ...target, status: RECORD_STATUS.open, resolution: '', reviewReason, ...(state === 'clear' || state === 'reverse' ? finalFields() : {})
  }, 'review', options);
  // 只提示、不改记录：已人工处理的不再重新打开
  const remind = (reviewReason) => note({ ...record, reviewReason, finalStateText: current.mark.stateText }, 'review', { omitted: true });
  // 更早下载的旧账单：里面的状态早于已记下的终态，不当成状态又变了
  const isOlderDownload = () => Boolean(record && record.finalBatchDate && batchLatest < record.finalBatchDate);

  // ----- 没有记录 -----
  if (!record) {
    if (keptObservations.length) {
      if (state === 'pending') {
        outputOnce();
        save(openRecord(), 'recorded');
      } else if (state === 'reverse') {
        dropKept();
        save(excludeRecord(), 'excluded');
      } else if (group.tracked) {
        outputOnce();
      }
      return;
    }
    if (state === 'pending' || state === 'reverse') {
      review({ ...openRecord(), ...(state === 'reverse' ? { pendingStateText: '', pendingSource: null } : {}) }, REVIEW_REASONS.notRecorded);
    }
    return;
  }

  const billedDayLive = isLive(bankName, record.merchantId, record.currency, record.billDate);

  // ----- 已冲销：输出由调用方按存下的原账单与反向明细带上，文件里的这一行不再输出 -----
  if (record.reversalDate) {
    dropKept();
    const mismatch = compareOutputRows(record.outputRows, currentRows);
    const handled = record.resolution === RESOLUTIONS.handled;
    if (mismatch && !isOlderDownload()) {
      if (!handled) review(record, mismatch, { omitted: true });
      else if (keptObservations.length) remind(mismatch);
      return;
    }
    // 原账单日、冲销日重做时由存下的原账单与反向明细代替，不另提示
    if (billedDayLive) return;
    if (isOlderDownload() || handled || (state === 'reverse' && record.status === RECORD_STATUS.resolved)) {
      if (keptObservations.length && !isLive(bankName, record.merchantId, record.currency, record.reversalDate)) note(record, 'already-billed');
      return;
    }
    if (state !== 'reverse') review(record, REVIEW_REASONS.changedAfterReversal, { omitted: true });
    else save({ ...record, ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.reversed, reviewReason: '' });
    return;
  }

  // ----- 首次即取消、没有出过账 -----
  if (!record.billed) {
    if (keptObservations.length) {
      if (state === 'reverse') {
        dropKept();
        // 日期或金额不同时以当前文件这一笔为准，留底与提示都写它
        const changed = record.billDate !== current.item.outputs[0].billDate || compareOutputRows(record.outputRows, currentRows);
        if (record.status === RECORD_STATUS.open || changed) save(excludeRecord(), 'excluded');
        else note(record, 'excluded');
      } else {
        outputOnce();
        if (state === 'pending') save(openRecord(), 'recorded');
        else if (state === 'clear') save({ ...openRecord(), ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared });
        else save({ ...record, status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.void, reviewReason: '' });
      }
      return;
    }
    if (isOlderDownload() || record.resolution === RESOLUTIONS.handled) return;
    if (state !== 'reverse') review(record, REVIEW_REASONS.changedAfterExcluded);
    else if (record.status === RECORD_STATUS.open) save(excludeRecord());
    return;
  }

  // ----- 原账单日整天重做：按当前文件重新推导 -----
  if (billedDayLive && keptObservations.length) {
    if (state === 'reverse') {
      dropKept();
      save(excludeRecord(), 'excluded');
      return;
    }
    outputOnce();
    if (record.status === RECORD_STATUS.resolved && record.resolution === RESOLUTIONS.cleared) {
      // 这一笔本次计入的日期、金额以当前文件为准：否则之后单独重做新的一天时会被当成已在原日期出账而漏掉
      const billDate = current.item.outputs[0].billDate;
      if (billDate !== record.billDate || compareOutputRows(record.outputRows, currentRows)) {
        const { creditAmount, debitAmount, outputRows } = openRecord();
        save({ ...record, billDate, creditAmount, debitAmount, outputRows });
      }
      return;
    }
    if (!state && record.status === RECORD_STATUS.open) {
      review(openRecord({ pendingStateText: record.pendingStateText, pendingSource: record.pendingSource }), REVIEW_REASONS.stateUnmatched);
      result.notices[result.notices.length - 1].finalStateText = current.mark.stateText;
      return;
    }
    if (state === 'clear') {
      save({
        ...openRecord({ pendingStateText: record.pendingStateText, pendingSource: record.pendingSource }),
        ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared
      }, 'cleared');
    } else if (state === 'pending') {
      save(openRecord(), 'recorded');
    }
    return;
  }
  // 原账单日重做，而这一笔在文件里换到了做过的旧日期：照存下的原账单输出，再按已出账处理
  if (billedDayLive) {
    result.appended.push({
      fileIndex: homeFileOf(accountKeyOf(record.merchantId, record.currency)).fileIndex,
      rows: record.outputRows, kind: 'original', recordKey: group.key
    });
  }

  // ----- 已在此前的日期出账：不再出账 -----
  dropKept();
  const mismatch = compareOutputRows(record.outputRows, currentRows);
  if (record.resolution === RESOLUTIONS.handled) {
    if (keptObservations.length) {
      if (mismatch) remind(mismatch);
      else note(record, 'already-billed');
    }
    return;
  }
  if (record.status === RECORD_STATUS.resolved) {
    if (state === 'reverse') review(record, REVIEW_REASONS.clearedThenReversed, { omitted: true });
    else if (mismatch && !isOlderDownload()) review(record, REVIEW_REASONS.changedAfterClear, { omitted: true });
    else if (keptObservations.length) note(record, 'already-billed');
    return;
  }
  if (MANUAL_REASONS.includes(record.reviewReason)) {
    if (state === 'clear' && !mismatch) {
      save({ ...record, ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared, reviewReason: '' }, 'cleared', { omitted: true });
    } else if (state) review(record, record.reviewReason, { omitted: true });
    else note(record, 'review', { omitted: true });
    return;
  }
  if (mismatch) {
    review(record, mismatch, { omitted: true });
    return;
  }
  if (!state) {
    review(record, REVIEW_REASONS.stateUnmatched, { omitted: true });
    result.notices[result.notices.length - 1].finalStateText = current.mark.stateText;
    return;
  }
  if (state === 'pending') {
    // 之前因金额不一致或状态不认识而提示的，现在对得上了
    if (record.reviewReason) save({ ...record, reviewReason: '' }, 'still-pending');
    else note(record, 'still-pending');
    return;
  }
  if (state === 'clear') {
    save({ ...record, ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared, reviewReason: '' }, 'cleared', { omitted: true });
    return;
  }
  // 冲销日须晚于原账单日：文件比记录还旧时不处理，等之后的账单
  if (batchLatest <= record.billDate) {
    note({ ...record, finalStateText: current.mark.stateText }, 'reversal-deferred');
    return;
  }
  const reversalRows = buildReversalRows({
    recorded: record.outputRows, current: currentRows, targets: current.file.info.targets || [], reversalDate: batchLatest
  });
  save({
    ...record,
    ...finalFields(),
    status: RECORD_STATUS.resolved,
    resolution: RESOLUTIONS.reversed,
    reviewReason: '',
    reversalDate: batchLatest,
    reversalRows
  }, 'reversed');
  result.appended.push({ fileIndex: current.file.fileIndex, rows: reversalRows, kind: 'reversal', recordKey: group.key });
}

// 按计划改条目，不改原数组。去掉的旧日期记进 singleDateFilter.droppedRows（余额续算、提示、日志与「单一日期文件过滤」共用）；
//   处理后的条目不再带源行引用，只留 pendingBill.processed，再调用不会重复处理。
function applyPendingBillPlan(keptEntries, plan) {
  return (Array.isArray(keptEntries) ? keptEntries : []).map((entry, fileIndex) => {
    const detailRows = entry && entry.detailRows;
    if (!Array.isArray(detailRows)) return entry;
    const appended = plan.appended[fileIndex] || [];
    if (!pendingInfoOf(entry) && !appended.length) return entry;
    const drops = new Set(plan.dropRowNumbers[fileIndex]);
    const replacements = plan.replacements[fileIndex];
    const header = detailRows[0] || [];
    const source = drops.size
      ? dropSourceRows(detailRows, drops, { keepIssue: (issue) => String(issue.type || '').startsWith('cross-sheet-backfill') })
      : detailRows;
    const rows = [header];
    const rowMetas = [];
    const replaced = new Set();
    source.slice(1).forEach((row, index) => {
      const { pendingBill: _mark, ...meta } = (source.rowMetas && source.rowMetas[index]) || {};
      const nextRows = replacements.get(Number(meta.sourceRowNumber));
      if (!nextRows) {
        rows.push(row);
        rowMetas.push(meta);
        return;
      }
      if (replaced.has(meta.sourceRowNumber)) return;
      replaced.add(meta.sourceRowNumber);
      nextRows.forEach((item) => {
        rows.push(objectToRow(header, item));
        rowMetas.push({ sourceRowNumber: meta.sourceRowNumber });
      });
    });
    appended.forEach((item) => item.rows.forEach((outputRow) => {
      rows.push(objectToRow(header, outputRow));
      rowMetas.push({ pendingBillRecord: item.kind });
    }));
    const next = cloneDetailRowsWith(source, rows);
    next.rowMetas = rowMetas;
    next.pendingBill = { processed: true };
    const oldDayRows = plan.oldDayRows.filter((row) => row.fileIndex === fileIndex);
    if (oldDayRows.length) {
      next.singleDateFilter = {
        ...detailRows.singleDateFilter,
        droppedRows: (detailRows.singleDateFilter.droppedRows || []).concat(oldDayRows.map(({ fileIndex: _fileIndex, ...row }) => row))
      };
    }
    return { ...entry, detailRows: next };
  });
}

// 处理前有交易、处理后一行不剩的生成组：[{ scope, fileNames }]
function findEmptiedScopes(before, after) {
  const countByScope = (entries) => entries.reduce((counts, entry) => {
    const scope = String(entry && entry.scope || '');
    const exported = collectSourceRows(entry && entry.detailRows).length
      + ((entry && entry.detailRows && entry.detailRows.rowMetas) || []).filter((meta) => meta && meta.pendingBillRecord).length;
    return counts.set(scope, (counts.get(scope) || 0) + exported);
  }, new Map());
  const left = countByScope(after);
  return Array.from(countByScope(before)).filter(([scope, count]) => count > 0 && !left.get(scope)).map(([scope]) => ({
    scope,
    fileNames: before.filter((entry) => String(entry && entry.scope || '') === scope).map((entry) => path.basename(String(entry.filePath || '')))
  }));
}

module.exports = {
  RECORD_STATUS,
  RESOLUTIONS,
  REVIEW_REASONS,
  applyPendingBillPlan,
  buildReversalRows,
  compareOutputRows,
  findEmptiedScopes,
  hasPendingBill,
  objectToRow,
  planPendingBills,
  recordKeyOf,
  resolvePendingBillTemplateId
};
