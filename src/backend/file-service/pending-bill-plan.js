'use strict';

// v3.2.35：「存在Pending账单」的处理计划（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3.2–§3.6）。纯函数：
//   余额管理与记录由调用方提供，返回要去掉 / 替换 / 追加的行、记录的变更与逐笔说明，不写任何东西。
//
// 口径（⚠️ 资金）：
// - “重新生成的日期”（liveDays）指处理之后仍有明细写出的 账户 + 日期，按最终输出反推（见 planScope）：文件里那天的行全被去掉时，
//   已有余额不会被改，那天就不算重新生成。记录的账单日期不在其中时，那笔已在此前交付的明细与余额里：本次不再出账，
//   取消类终态用反向明细冲销；在其中时那天整天重做，未冲销的记录按当前文件重新推导，文件里没有这一笔的作废。
// - 已冲销的记录固定不变：原账单日重做时输出存下的原账单，冲销日重做时带上存下的反向明细，两天始终对得上。
//   同一渠道里没有参与本批的子模板，它的反向明细也要带上（同一账户同一天由整个渠道一起生成）。
// - 已标记处理的记录不再重新打开、不再冲销：原账单日重做时照常输出。
// - 每一条被去掉的行都要写进日志（notices 或 traces）；收支金额与记录不一致时可能是识别值被另一笔复用，一律提示人工核对。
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
  stateUnmatched: 'state-unmatched',
  missingInFile: 'missing-in-file',
  billDayMissing: 'bill-day-missing'
});
// 无法确认当时是否已计入、或已消除后又变化：之后变成取消类终态也不自动冲销
const MANUAL_REASONS = Object.freeze([REVIEW_REASONS.notRecorded, REVIEW_REASONS.clearedThenReversed, REVIEW_REASONS.changedAfterClear]);
const REFUSAL_ROW_LIMIT = 30;
const FINAL_STATES = new Set(['clear', 'reverse']);

const accountKeyOf = (merchantId, currency) => JSON.stringify([merchantId, currency]);
const dayKeyOf = (accountKey, billDate) => JSON.stringify([accountKey, billDate]);
const itemKeyOf = (fileIndex, sourceRowNumber) => `${fileIndex}:${sourceRowNumber}`;
const recordKeyOf = ({ templateId, identityKey, merchantId, currency }) => (
  JSON.stringify([Number(templateId || 0), identityKey, merchantId, currency])
);

function headerIndex(header, field) {
  return (Array.isArray(header) ? header : []).findIndex((cell) => normalizeCell(cell) === field);
}

// 同名列取第一列，与映射取值一致。skipped：不写进结果的列下标（原文无法核对的列）
function rowToObject(header, row, skipped = []) {
  const result = {};
  (Array.isArray(header) ? header : []).forEach((cell, index) => {
    const field = normalizeCell(cell);
    if (field && !skipped.includes(index) && !Object.prototype.hasOwnProperty.call(result, field)) result[field] = row && row[index] !== undefined && row[index] !== null ? row[index] : '';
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
  // 按明细输出支持的 12 位小数比较，不留容差
  return typeof a === 'number' && typeof b === 'number' ? Number(a.toFixed(12)) === Number(b.toFixed(12)) : a === b;
}

// 一行里收支金额的合计（记录列表展示用；拆分出的多行相加）
function sumAmounts(rows, field) {
  const values = rows.map((row) => amountOf(row[field]));
  if (values.some((value) => typeof value !== 'number')) return normalizeCell(rows[0] && rows[0][field]);
  const total = values.reduce((sum, value) => sum + value, 0);
  return total === 0 ? '' : String(Number(total.toFixed(12)));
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

// 反向明细：原账单的输出行收支互换、日期改为冲销日，来源用到 Pending字段的列取终态行的值。
//   targets：各输出行自己的列（拆分出的主交易与费用账单行映射不同）
function buildReversalRows({ recorded, current, targets, reversalDate }) {
  return recorded.map((row, index) => {
    const next = { ...row };
    next['Credit Amount'] = row['Debit Amount'] ?? '';
    next['Debit Amount'] = row['Credit Amount'] ?? '';
    next.BillDate = reversalDate;
    if (Object.prototype.hasOwnProperty.call(next, 'ValueDate')) next.ValueDate = reversalDate;
    if (Object.prototype.hasOwnProperty.call(next, 'Balance')) next.Balance = '';
    (targets[index] || []).forEach((field) => {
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

// 一个文件里会写进明细的源行（items），带判定结果与各输出行；emptyItems 为没有发生额、不进明细，但状态要参与比对的行：
//   变成终态的（渠道取消后把金额改成 0），以及命中多类规则的
function collectFileItems(entry) {
  const detailRows = entry && entry.detailRows;
  if (!Array.isArray(detailRows)) return { items: [], emptyItems: [] };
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
  const targetsAt = (index) => (metas[index - 1].pendingBill && metas[index - 1].pendingBill.targets) || [];
  const items = collectSourceRows(detailRows).map((item) => {
    const extra = extras.get(item.sourceRowNumber) || { mark: null, rowIndexes: [] };
    return {
      ...item,
      empty: false,
      mark: extra.mark,
      outputRows: () => extra.rowIndexes.map((index) => rowToObject(header, detailRows[index])),
      outputTargets: () => extra.rowIndexes.map(targetsAt)
    };
  });
  const listed = new Set(items.map((item) => item.sourceRowNumber));
  const emptyItems = Array.from(extras)
    .filter(([sourceRowNumber, { mark }]) => mark && (FINAL_STATES.has(mark.state) || mark.matched.length > 1) && !listed.has(sourceRowNumber))
    .map(([sourceRowNumber, { mark, firstIndex }]) => {
      const row = rowToObject(header, detailRows[firstIndex]);
      return {
        sourceRowNumber, mark, empty: true, kept: false, outputs: [], outputRows: () => [], outputTargets: () => [],
        merchantId: normalizeCell(row.MerchantId), currency: normalizeCell(row.Currency)
      };
    });
  return { items, emptyItems };
}

function createRefusals() {
  const items = [];
  return {
    isEmpty: () => items.length === 0,
    addAll: (other) => items.push(...other.list()),
    list: () => items.slice(),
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
  unverifiedAccount: '账户号、币种或账单日期读出来与原文不同，或无法核对原文（如 00123 读成 123），无法认定是哪一笔，请把这些列改成文本后重新导出账单',
  duplicateIdentity: '识别字段的值在同一文件内重复，请改用需要拼接字段或其他字段',
  finalConflict: '同一笔账单在几份文件里的终态不同，请只导入最新下载的账单',
  amountConflict: '识别字段的值相同的账单在几份文件里的收支金额不同，请只导入最新下载的账单；确实不是同一笔时改用需要拼接字段或其他字段',
  dateConflict: '同一笔账单在几份文件里的账单日期不同，其中一天已做过，无法确定是否已计入，请只导入最新下载的账单'
});

// entries：本批条目（逐文件「单一日期文件过滤」之前），keptEntries：之后的条目（没有勾选时与 entries 相同），两者顺序一致。
//   条目带 scope（生成组）。
// records：参与生成组的全部模板的已有记录（见 statement-pending-bill-repository.js）。
// siblingTemplateIds：scope → 同一渠道里没有参与本批的子模板编号，只重放它们的反向明细。
// hasBalance({ bankName, merchantId, currency, billDate })：余额管理里已有当天余额（自动结转不算）。
// batchEndDate：Billflow 任务结束日；界面导入不传，取本批最晚的账单日期。
function planPendingBills({ entries, keptEntries = entries, records = [], siblingTemplateIds = new Map(), hasBalance, batchEndDate = '' }) {
  const list = Array.isArray(entries) ? entries : [];
  const plan = {
    dropRowNumbers: list.map(() => []),
    replacements: list.map(() => new Map()),
    recordKeys: list.map(() => new Map()),
    relatedFiles: list.map(() => []),
    appended: list.map(() => []),
    oldDayRows: [],
    mutations: [],
    notices: [],
    traces: [],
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
  scopes.forEach((fileIndexes, scope) => {
    if (!fileIndexes.some((fileIndex) => pendingInfoOf(list[fileIndex]))) return;
    const files = fileIndexes.map((fileIndex) => buildFile({ list, keptEntries, fileIndex }));
    const input = { files, recordsByTemplate, siblings: siblingTemplateIds.get(scope) || [], hasBalance, batchEndDate };
    let outcome = planScope(input);
    // Billflow：去掉旧日期后什么都不剩时保留文件里最晚的一天，避免把“没有新交易”判成明细为空（spec §5）
    if (batchEndDate && outcome.refusals.isEmpty() && !outcome.keptRowCount && !outcome.appended.length
      && outcome.fileLatest && outcome.fileLatest < batchEndDate) {
      outcome = planScope({ ...input, oldBefore: outcome.fileLatest });
    }
    refusals.addAll(outcome.refusals);
    new Map(outcome.oldDayRows.map((row) => [itemKeyOf(row.fileIndex, row.sourceRowNumber), row]))
      .forEach(({ fileIndex, sourceRowNumber }) => plan.dropRowNumbers[fileIndex].push(sourceRowNumber));
    outcome.dropped.forEach(({ fileIndex, sourceRowNumber }) => plan.dropRowNumbers[fileIndex].push(sourceRowNumber));
    outcome.replaced.forEach(({ fileIndex, sourceRowNumber, rows }) => plan.replacements[fileIndex].set(sourceRowNumber, rows));
    outcome.recordKeys.forEach(({ fileIndex, sourceRowNumber, recordKey }) => plan.recordKeys[fileIndex].set(sourceRowNumber, recordKey));
    outcome.appended.forEach(({ fileIndex, ...item }) => plan.appended[fileIndex].push(item));
    outcome.related.forEach(([left, right]) => {
      if (left !== right && !plan.relatedFiles[left].includes(right)) plan.relatedFiles[left].push(right);
    });
    plan.oldDayRows.push(...outcome.oldDayRows);
    plan.mutations.push(...outcome.mutations.values());
    plan.notices.push(...outcome.notices);
    plan.unmatched.push(...outcome.unmatched);
    plan.templateIds.push(...outcome.templateIds);
    // 去掉的行在上面的说明里没有逐行提到的，补进日志
    const noticed = new Set(outcome.notices.map((notice) => itemKeyOf(notice.fileIndex, notice.sourceRowNumber)));
    plan.traces.push(...outcome.dropped.filter((row) => !noticed.has(itemKeyOf(row.fileIndex, row.sourceRowNumber))));
  });
  refusals.throwIfAny();
  plan.templateIds = Array.from(new Set(plan.templateIds));
  return plan;
}

function buildFile({ list, keptEntries, fileIndex }) {
  const entry = list[fileIndex];
  const kept = keptEntries[fileIndex];
  // 逐文件口径去掉的行（同批另一份文件是那天的账单）：状态仍参与比对，本身不输出
  const keptRowNumbers = kept === entry
    ? null
    : new Set((kept.detailRows.rowMetas || []).map((meta) => Number(meta && meta.sourceRowNumber)));
  const singleDate = entry && entry.detailRows && entry.detailRows.singleDateFilter;
  const { items, emptyItems } = collectFileItems(entry);
  items.forEach((item) => { item.fileFiltered = Boolean(keptRowNumbers && !keptRowNumbers.has(item.sourceRowNumber)); });
  return {
    fileIndex,
    info: pendingInfoOf(entry),
    items,
    emptyItems,
    templateId: resolvePendingBillTemplateId(entry),
    fileName: path.basename(String(entry && entry.filePath || '')),
    bankName: singleDate ? singleDate.bankName : ''
  };
}

const daysOf = (item) => item.outputs.map((output) => dayKeyOf(output.accountKey, output.billDate));

function planScope({ files, recordsByTemplate, siblings, hasBalance, batchEndDate, oldBefore = '' }) {
  // 账号、日期读不准的行不作为“最晚一天”与旧日期的依据，状态照常判断（见 planTemplate）
  const dates = files.flatMap((file) => file.items
    .filter((item) => !item.unverified)
    .flatMap((item) => item.outputs.map((output) => output.billDate)));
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
      daysOf(item).forEach((key) => {
        if (keptOldDays.has(key)) return;
        keptOldDays.add(key);
        changed = true;
      });
    }));
  }
  const oldDayRows = [];
  const presentAccounts = new Set();
  files.forEach((file) => file.items.forEach((item) => {
    item.outputs.forEach((output) => presentAccounts.add(output.accountKey));
    const oldDay = !item.fileFiltered && canDropOldDay(file, item);
    item.kept = !item.fileFiltered && !oldDay;
    if (oldDay) {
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
  }));

  const templates = new Map();
  files.filter((file) => file.info).forEach((file) => {
    if (!templates.has(file.templateId)) templates.set(file.templateId, []);
    templates.get(file.templateId).push(file);
  });
  const presentTemplateIds = new Set(files.map((file) => file.templateId));
  const absentTemplateIds = siblings.map(Number).filter((templateId) => templateId && !presentTemplateIds.has(templateId));

  // ===== 重新生成的日期：先假定留下的行所在的日期都会重新生成，算完后去掉实际没有明细写出的日期再算，直到不再变化 =====
  //   （日期只减不增：去掉一天只会让记录改按“已在此前出账”处理，不会多输出行）
  let liveDays = new Set(files.flatMap((file) => file.items.filter((item) => item.kept).flatMap(daysOf)));
  for (;;) {
    const outcome = {
      refusals: createRefusals(), dropped: [], represented: new Set(), replaced: [], recordKeys: [], appended: [], related: [],
      mutations: new Map(), notices: [], unmatched: [], templateIds: Array.from(templates.keys()), oldDayRows, fileLatest
    };
    const context = createDayContext({ liveDays, presentAccounts, isDone, batchMin, batchLatest, batchEndDate });
    templates.forEach((templateFiles, templateId) => planTemplate({
      templateId, files: templateFiles, records: recordsByTemplate.get(templateId) || [], outcome, context
    }));
    const pendingFiles = files.filter((file) => file.info);
    absentTemplateIds.forEach((templateId) => replayReversedRecords({
      records: recordsByTemplate.get(templateId) || [], files: pendingFiles, observedKeys: new Set(), outcome, context
    }));
    if (!outcome.refusals.isEmpty()) return { ...outcome, keptRowCount: 0 };
    const removed = new Set(outcome.dropped.map((row) => itemKeyOf(row.fileIndex, row.sourceRowNumber)));
    const written = new Set();
    let keptRowCount = 0;
    files.forEach((file) => file.items.filter((item) => item.kept).forEach((item) => {
      const key = itemKeyOf(file.fileIndex, item.sourceRowNumber);
      if (!removed.has(key)) keptRowCount += 1;
      if (!removed.has(key) || outcome.represented.has(key)) daysOf(item).forEach((day) => written.add(day));
    }));
    const next = new Set(Array.from(liveDays).filter((day) => written.has(day)));
    if (next.size === liveDays.size) return { ...outcome, keptRowCount };
    liveDays = next;
  }
}

function createDayContext({ liveDays, presentAccounts, isDone, batchMin, batchLatest, batchEndDate }) {
  const inRange = (billDate) => Boolean(billDate) && (billDate === batchLatest || (batchMin !== '' && billDate >= batchMin && billDate <= batchLatest));
  const isWritten = (merchantId, currency, billDate) => liveDays.has(dayKeyOf(accountKeyOf(merchantId, currency), billDate));
  const isPresent = (merchantId, currency) => presentAccounts.has(accountKeyOf(merchantId, currency));
  return {
    batchLatest,
    batchEndDate,
    // 那天已有余额、本次又没有明细写出：余额不会改，此前计入的仍在账里
    isUntouched: (bankName, merchantId, currency, billDate) => isDone(bankName, merchantId, currency, billDate) && !isWritten(merchantId, currency, billDate),
    inRange,
    isDone,
    isPresent,
    isWritten,
    // 那天会重新生成：有明细写出；或在本批日期范围内、还没有余额（之前没有做成，或已被撤回）
    isLive: (bankName, merchantId, currency, billDate) => isWritten(merchantId, currency, billDate)
      || (isPresent(merchantId, currency) && inRange(billDate) && !isDone(bankName, merchantId, currency, billDate))
  };
}

const accountOfRow = (row) => [normalizeCell(row.MerchantId), normalizeCell(row.Currency)];

function homeFileOf(files, accountKey) {
  return files.find((file) => file.items.some((item) => item.outputs.some((output) => output.accountKey === accountKey))) || files[0];
}

function planTemplate({ templateId, files, records, outcome, context }) {
  const { refusals } = outcome;
  const recordByKey = new Map(records.map((record) => [recordKeyOf(record), record]));

  // ===== 按识别值 + 账户 + 币种归组：过渡态、取消类终态的行，以及对应到已有记录的行 =====
  const groups = new Map();
  files.forEach((file) => file.items.concat(file.emptyItems).forEach((item) => {
    const mark = item.mark;
    if (!mark) return;
    const tracked = !item.empty && (mark.state === 'pending' || mark.state === 'reverse');
    if (mark.matched.length > 1) {
      refusals.add(file, item.sourceRowNumber, `同时命中${ruleLabels(mark.matched)}的判定规则，请修改规则`);
      return;
    }
    if (!item.empty && (item.untouchable || !item.outputs.length)) {
      if (tracked) refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.incomplete);
      return;
    }
    const identityKey = buildPendingBillIdentityKey(mark.parts);
    if (!identityKey) {
      if (tracked) refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.emptyIdentity);
      return;
    }
    const { merchantId, currency } = item.empty ? accountOfEmptyItem(item, identityKey, records) : item.outputs[0];
    const key = recordKeyOf({ templateId, identityKey, merchantId, currency });
    if (!groups.has(key)) groups.set(key, { key, identityKey, merchantId, currency, parts: mark.parts, observations: [], tracked: false });
    const group = groups.get(key);
    group.observations.push({ file, item, mark });
    if (tracked) group.tracked = true;
  }));

  const resolutions = new Map();
  const resolvedItems = new Set();
  groups.forEach((group) => {
    const record = recordByKey.get(group.key) || null;
    if (!group.tracked && !record) return;
    const current = pickCurrent(group, refusals);
    if (!current) return;
    resolutions.set(group.key, { group, record, current, state: current.mark.state });
    group.observations.forEach(({ file, item }) => resolvedItems.add(itemKeyOf(file.fileIndex, item.sourceRowNumber)));
  });

  const templateContext = { ...context, templateId, bankName: files[0].bankName, outcome, files };
  resolutions.forEach((resolution) => {
    if (!resolution.current.item.empty) resolveGroup(resolution, templateContext);
  });
  replayReversedRecords({ records, files, observedKeys: new Set(resolutions.keys()), outcome, context });

  // ===== 账单日整天重做、文件里没有这一笔（或金额已是 0）：那天的明细已不含它，记录作废 =====
  records.forEach((record) => {
    const key = recordKeyOf(record);
    if (record.reversalDate || !record.billed || (groups.has(key) && !resolutions.has(key))) return;
    const resolution = resolutions.get(key);
    if (resolution && !resolution.current.item.empty) return;
    const { merchantId, currency, billDate } = record;
    // 各账户那天都不再有这一笔：有明细写出，或余额已撤回（Billflow 换内容重投时，上次写入的余额已撤回）
    const goneRows = record.outputRows.filter((row) => !context.isUntouched(files[0].bankName, ...accountOfRow(row), billDate));
    const redone = record.outputRows.some((row) => context.isWritten(...accountOfRow(row), billDate))
      || (Boolean(context.batchEndDate) && context.inRange(billDate));
    if (redone && goneRows.length && goneRows.length < record.outputRows.length) {
      // 一行拆成多个账户 / 币种，只有一部分账户那天重新生成：另一部分还留在原来的余额里，照存下的原账单带上，提示人工核对
      const { fileIndex } = homeFileOf(files, accountKeyOf(merchantId, currency));
      outcome.appended.push({ fileIndex, rows: goneRows, kind: 'original', recordKey: key });
      if (resolution) reviewEmptied(record, resolution.current, { outcome, batchLatest: context.batchLatest });
      else if (record.status === RECORD_STATUS.open) {
        const next = { ...record, reviewReason: record.reviewReason || REVIEW_REASONS.missingInFile };
        outcome.mutations.set(key, next);
        outcome.notices.push(noticeOf(next, 'review'));
      }
    } else if (redone && goneRows.length) {
      const next = { ...record, status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.void, reviewReason: '', billed: false };
      outcome.mutations.set(key, next);
      outcome.notices.push(noticeOf(next, 'void', resolution ? resolution.current : null));
    } else if (resolution) {
      reviewEmptied(record, resolution.current, { outcome, batchLatest: context.batchLatest });
    }
  });

  // 不在判定规则里、按普通账单输出的行
  files.forEach((file) => {
    const count = file.items.filter((item) => item.kept && item.mark && !item.mark.matched.length
      && !resolvedItems.has(itemKeyOf(file.fileIndex, item.sourceRowNumber))).length;
    if (count) outcome.unmatched.push({ fileIndex: file.fileIndex, fileName: file.fileName, count });
  });
}

// 没有发生额的行：拆分账单各行的币种要有金额才算得出来，账户、币种对不上记录时，同一识别值只有一条记录的就是它（只用来提示核对）
function accountOfEmptyItem(item, identityKey, records) {
  const candidates = records.filter((record) => record.identityKey === identityKey
    && (!item.merchantId || normalizeCell(record.merchantId) === item.merchantId));
  return candidates.find((record) => record.currency === item.currency) || (candidates.length === 1 ? candidates[0] : item);
}

// 同一笔的几行（同批几份文件）里取哪一行的状态；认不准时记下拒绝原因、返回 null
function pickCurrent(group, refusals) {
  const { observations } = group;
  const refuse = (items, reason) => {
    items.forEach(({ file, item }) => refusals.add(file, item.sourceRowNumber, reason));
    return null;
  };
  const unverified = observations.filter(({ mark }) => mark.unverified);
  if (unverified.length) return refuse(unverified, REFUSAL_TEXT.unverifiedIdentity);
  const unverifiedAccounts = observations.filter(({ item }) => item.unverified);
  if (unverifiedAccounts.length) return refuse(unverifiedAccounts, REFUSAL_TEXT.unverifiedAccount);
  const byFile = new Map();
  observations.forEach(({ file, item }) => byFile.set(file, (byFile.get(file) || []).concat(item.sourceRowNumber)));
  const duplicated = Array.from(byFile).filter(([, rowNumbers]) => rowNumbers.length > 1);
  if (duplicated.length) {
    duplicated.forEach(([file, rowNumbers]) => refusals.add(file, rowNumbers, REFUSAL_TEXT.duplicateIdentity));
    return null;
  }
  const finals = new Set(observations.map(({ mark }) => mark.state).filter((state) => FINAL_STATES.has(state)));
  if (finals.size > 1) return refuse(observations, REFUSAL_TEXT.finalConflict);
  // 有要输出的行时，几行的金额必须相同：否则不能确定是同一笔，不能只留一行
  const kept = observations.filter(({ item }) => item.kept);
  if (kept.length && observations.some(({ item }) => compareOutputRows(kept[0].item.outputRows(), item.outputRows()))) {
    return refuse(observations, REFUSAL_TEXT.amountConflict);
  }
  // 终态优先，其次过渡态；同一状态取有金额的、会输出的那一行
  const rank = ({ item, mark }) => (finals.has(mark.state) ? 8 : 0) + (mark.state === 'pending' ? 4 : 0) + (item.empty ? 0 : 2) + (item.kept ? 1 : 0);
  return observations.reduce((best, item) => (rank(item) > rank(best) ? item : best));
}

// 已冲销的记录：原账单日、冲销日重做时原样带上。一行拆成多个账户 / 币种时逐行判断，只带上本次重做那一天的账户
function replayReversedRecords({ records, files, observedKeys, outcome, context }) {
  const { batchLatest, inRange, isDone, isLive, isPresent, isWritten } = context;
  const { bankName } = files[0];
  records.filter((record) => record.reversalDate).forEach((stored) => {
    const recordKey = recordKeyOf(stored);
    const record = outcome.mutations.get(recordKey) || stored;
    const { fileIndex } = homeFileOf(files, accountKeyOf(record.merchantId, record.currency));
    const append = (rows, kind) => { if (rows.length) outcome.appended.push({ fileIndex, rows, kind, recordKey }); };
    append(record.outputRows.filter((row) => isLive(bankName, ...accountOfRow(row), record.billDate)), 'original');

    const { reversalDate } = record;
    // 冲销日只有这一笔反向明细时，重新导入同一份文件也要再带上（那天没有别的明细能说明它重新生成）
    const replaysAlone = (row) => record.reversalAlone && observedKeys.has(recordKey) && reversalDate === batchLatest && isPresent(...accountOfRow(row));
    const replayed = record.reversalRows.filter((row) => isLive(bankName, ...accountOfRow(row), reversalDate) || replaysAlone(row));
    append(replayed, 'reversal');
    if (replayed.length) outcome.notices.push(noticeOf(record, 'reversal-repeated'));
    if (record.reversalAlone && record.reversalRows.every((row) => isWritten(...accountOfRow(row), reversalDate))) {
      outcome.mutations.set(recordKey, { ...record, reversalAlone: false });
    }
    // 冲销日没有余额、本批又没有这个账户：反向明细带不上，按账户提示人工核对
    const missing = record.reversalRows.filter((row) => !replayed.includes(row) && inRange(reversalDate) && !isDone(bankName, ...accountOfRow(row), reversalDate));
    new Set(missing.map((row) => accountKeyOf(...accountOfRow(row)))).forEach((accountKey) => {
      const rows = missing.filter((row) => accountKeyOf(...accountOfRow(row)) === accountKey);
      const [merchantId, currency] = accountOfRow(rows[0]);
      outcome.notices.push(noticeOf({
        ...record, merchantId, currency,
        creditAmount: sumAmounts(rows, 'Credit Amount'), debitAmount: sumAmounts(rows, 'Debit Amount')
      }, 'reversal-missing'));
    });
  });
}

// 已变成终态但没有发生额（渠道取消后把金额改成 0）：与记录的金额对不上，提示人工核对
function reviewEmptied(record, observation, { outcome, batchLatest }) {
  // 已消除的只看又被取消的；更早下载的旧账单、已标记处理的不看
  const clearedAgain = record.resolution === RESOLUTIONS.cleared && observation.mark.state === 'reverse'
    && !(record.finalBatchDate && batchLatest < record.finalBatchDate);
  if (record.status !== RECORD_STATUS.open && !clearedAgain) return;
  const reviewReason = MANUAL_REASONS.includes(record.reviewReason) ? record.reviewReason : REVIEW_REASONS.amountMismatch;
  const next = {
    ...record,
    status: RECORD_STATUS.open,
    resolution: '',
    reviewReason: clearedAgain ? REVIEW_REASONS.clearedThenReversed : reviewReason,
    finalStateText: observation.mark.stateText,
    finalSource: rowToObject(observation.file.info.headers, observation.mark.source, observation.mark.unreadable),
    finalBatchDate: batchLatest
  };
  outcome.mutations.set(recordKeyOf(record), next);
  outcome.notices.push(noticeOf(next, 'review', observation));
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
function resolveGroup({ group, record: stored, current, state }, context) {
  const { templateId, bankName, outcome, files, batchLatest, isDone, isLive, isUntouched, isWritten } = context;
  const record = stored && stored.resolution !== RESOLUTIONS.void ? stored : null;
  const kept = group.observations.filter(({ item }) => item.kept);
  const source = () => rowToObject(current.file.info.headers, current.mark.source, current.mark.unreadable);
  const currentRows = current.item.outputRows();
  const currentDate = current.item.outputs[0].billDate;

  // representedDates：这一行所在的日期由存下的原账单 / 反向明细代替输出，那天仍算重新生成
  const drop = ({ file, item }, representedDates = []) => {
    const { merchantId, currency, billDate } = item.outputs[0];
    outcome.dropped.push({ fileIndex: file.fileIndex, sourceRowNumber: item.sourceRowNumber, merchantId, currency, billDate });
    if (representedDates.includes(billDate)) outcome.represented.add(itemKeyOf(file.fileIndex, item.sourceRowNumber));
  };
  const dropKept = (representedDates) => kept.forEach((observation) => drop(observation, representedDates));
  const relate = (target) => kept.forEach(({ file }) => outcome.related.push([file.fileIndex, target.file.fileIndex]));
  const appendOriginal = () => {
    const rows = record.outputRows.filter((row) => isLive(bankName, ...accountOfRow(row), record.billDate));
    const { fileIndex } = homeFileOf(files, accountKeyOf(record.merchantId, record.currency));
    if (rows.length) outcome.appended.push({ fileIndex, rows, kind: 'original', recordKey: group.key });
  };
  // 只输出一次：代表行本身会输出时用它，否则把会输出的那一行换成代表行的内容（两行须是同一天，不把做过的旧日期带回来）
  const outputOnce = () => {
    const position = kept.includes(current) ? current : kept[0];
    relate(current);
    kept.filter((observation) => observation !== position).forEach((observation) => {
      drop(observation);
      outcome.notices.push(noticeOf({
        ...group, templateId, ...identity, billDate: observation.item.outputs[0].billDate,
        creditAmount: sumAmounts(currentRows, 'Credit Amount'), debitAmount: sumAmounts(currentRows, 'Debit Amount')
      }, 'merged', observation));
    });
    outcome.recordKeys.push({ fileIndex: position.file.fileIndex, sourceRowNumber: position.item.sourceRowNumber, recordKey: group.key });
    if (position === current) return;
    if (daysOf(position.item).join() !== daysOf(current.item).join()) {
      [position, current].forEach(({ file, item }) => outcome.refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.dateConflict));
      return;
    }
    outcome.replaced.push({ fileIndex: position.file.fileIndex, sourceRowNumber: position.item.sourceRowNumber, rows: currentRows });
  };
  // 文件里的这一行不输出时，本该输出的要写明
  const note = (target, kind, { omitted = false } = {}) => {
    outcome.notices.push(noticeOf(target, kind, kept[0] || current, { omitted: omitted && kept.length > 0 }));
  };
  const save = (changes, kind, options) => {
    outcome.mutations.set(group.key, changes);
    if (kind) note(changes, kind, options);
  };
  const base = record || stored || {
    id: null, templateId, identityKey: group.identityKey, merchantId: group.merchantId, currency: group.currency
  };
  const identity = { identityLabel: buildPendingBillIdentityLabel(group.parts) };
  const currentOutput = () => ({
    billDate: currentDate,
    creditAmount: sumAmounts(currentRows, 'Credit Amount'),
    debitAmount: sumAmounts(currentRows, 'Debit Amount'),
    outputRows: currentRows
  });
  // 重新记为本次出账的过渡态账单
  const openRecord = (extra = {}) => ({
    ...base,
    ...identity,
    ...currentOutput(),
    status: RECORD_STATUS.open,
    resolution: '',
    reviewReason: '',
    billed: true,
    pendingStateText: current.mark.stateText,
    finalStateText: '',
    pendingSource: source(),
    finalSource: null,
    finalBatchDate: '',
    reversalDate: '',
    reversalRows: [],
    reversalAlone: false,
    ...extra
  });
  const finalFields = () => ({ finalStateText: current.mark.stateText, finalSource: source(), finalBatchDate: batchLatest });
  // 首次即取消，或原账单日重做时已是取消类终态：不出账，只留底
  const excludeRecord = () => ({
    ...(record || { ...base, ...identity, pendingStateText: '', pendingSource: null }),
    ...currentOutput(),
    status: RECORD_STATUS.resolved,
    resolution: RESOLUTIONS.excluded,
    reviewReason: '',
    billed: false,
    reversalDate: '',
    reversalRows: [],
    reversalAlone: false,
    ...finalFields()
  });
  const exclude = () => {
    dropKept();
    relate(current);
    save(excludeRecord(), 'excluded');
  };
  const review = (target, reviewReason, options) => save({
    ...target, status: RECORD_STATUS.open, resolution: '', reviewReason, ...(FINAL_STATES.has(state) ? finalFields() : {})
  }, 'review', options);
  // 只提示、不改记录：已人工处理的不再重新打开
  const remind = (reviewReason) => note({ ...record, reviewReason, finalStateText: current.mark.stateText }, 'review', { omitted: true });
  // 更早下载的旧账单：里面的状态早于已记下的终态，不当成状态又变了
  const isOlderDownload = () => Boolean(record && record.finalBatchDate && batchLatest < record.finalBatchDate);
  // 日期或金额与记录不同
  const outputChanged = () => record.billDate !== currentDate || Boolean(compareOutputRows(record.outputRows, currentRows));

  // ----- 没有记录 -----
  if (!record) {
    // 那天已做过、又没有别的明细能让它重新生成：去掉这一行也改不了已有的余额，按无法确认处理
    const untouched = currentRows.filter((row) => isUntouched(bankName, ...accountOfRow(row), currentDate));
    if (kept.length && state === 'reverse' && untouched.length) {
      if (untouched.length < currentRows.length) outputOnce();
      else dropKept();
      review({ ...openRecord(), pendingStateText: '', pendingSource: null }, REVIEW_REASONS.notRecorded, { omitted: untouched.length === currentRows.length });
      return;
    }
    if (kept.length) {
      if (state === 'reverse') {
        exclude();
      } else if (group.tracked) {
        outputOnce();
        if (state === 'pending') save(openRecord(), 'recorded');
      }
      return;
    }
    if (state === 'pending' || state === 'reverse') {
      review({ ...openRecord(), ...(state === 'reverse' ? { pendingStateText: '', pendingSource: null } : {}) }, REVIEW_REASONS.notRecorded);
    }
    return;
  }

  // 一行拆成多个账户 / 币种时，各账户那天都重新生成才算重做：只重做一部分就不能改这一笔，否则没重做的那部分还留在原来的余额里
  const billedDayLive = record.outputRows.every((row) => isLive(bankName, ...accountOfRow(row), record.billDate));
  const handled = record.resolution === RESOLUTIONS.handled;

  // ----- 已冲销：输出由存下的原账单与反向明细带上（replayReversedRecords），文件里的这一行不再输出 -----
  if (record.reversalDate) {
    dropKept([record.billDate, record.reversalDate]);
    const mismatch = compareOutputRows(record.outputRows, currentRows);
    if (mismatch && !isOlderDownload()) {
      if (!handled) review(record, mismatch, { omitted: true });
      else if (kept.length) remind(mismatch);
      return;
    }
    // 原账单日、冲销日重做时由存下的原账单与反向明细代替，不另提示
    if (billedDayLive) return;
    if (isOlderDownload() || handled || (state === 'reverse' && record.status === RECORD_STATUS.resolved)) {
      if (kept.length && !isLive(bankName, record.merchantId, record.currency, record.reversalDate)) note(record, 'already-billed');
      return;
    }
    if (state !== 'reverse') review(record, REVIEW_REASONS.changedAfterReversal, { omitted: true });
    else save({ ...record, ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.reversed, reviewReason: '' });
    return;
  }

  // ----- 没有出过账：首次即取消，或原账单日重做时已取消 -----
  if (!record.billed) {
    if (state !== 'reverse' && !handled && billedDayLive && kept.length) {
      // 原账单日重做：按当前文件重新推导
      outputOnce();
      if (state === 'pending') save(openRecord(), 'recorded');
      else if (state === 'clear') save({ ...openRecord(), ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared });
      else save({ ...record, status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.void, reviewReason: '' });
      return;
    }
    if (state === 'reverse') {
      // 日期或金额不同时以当前文件这一笔为准，留底与提示都写它
      if (handled || (record.status !== RECORD_STATUS.open && !(kept.length && outputChanged()))) {
        dropKept();
        if (kept.length) note(record, 'excluded');
      } else if (kept.length) exclude();
      else save(excludeRecord());
      return;
    }
    dropKept();
    if (handled ? !kept.length : (isOlderDownload() && !kept.length)) return;
    if (handled) remind(REVIEW_REASONS.changedAfterExcluded);
    else review(record, REVIEW_REASONS.changedAfterExcluded, { omitted: true });
    return;
  }

  // ----- 原账单日整天重做：按当前文件重新推导 -----
  if (billedDayLive && kept.length) {
    if (handled && state === 'reverse') {
      // 已标记处理：之后变成终态也不改账，照原来计入的内容输出
      dropKept([record.billDate]);
      appendOriginal();
      note({ ...record, finalStateText: current.mark.stateText }, 'handled-billed');
      return;
    }
    if (state === 'reverse') {
      exclude();
      return;
    }
    outputOnce();
    if (record.status === RECORD_STATUS.resolved) {
      // 已消除、已处理：本次计入的日期、金额以当前文件为准，否则之后单独重做新的一天时会被当成已在原日期出账而漏掉
      if (outputChanged()) save({ ...record, ...currentOutput() });
      return;
    }
    const pendingFields = { pendingStateText: record.pendingStateText, pendingSource: record.pendingSource };
    if (!state) {
      review(openRecord(pendingFields), REVIEW_REASONS.stateUnmatched);
      outcome.notices[outcome.notices.length - 1].finalStateText = current.mark.stateText;
    } else if (state === 'clear') {
      save({ ...openRecord(pendingFields), ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared }, 'cleared');
    } else {
      save(openRecord(), 'recorded');
    }
    return;
  }
  // 原账单日重做，而这一笔在文件里换到了做过的旧日期，或只重做了其中一部分账户：照存下的原账单输出，再按已出账处理
  appendOriginal();

  // ----- 已在此前的日期出账：不再出账 -----
  dropKept();
  const mismatch = compareOutputRows(record.outputRows, currentRows);
  // 原账单日的余额已不在余额管理里（人工删除过），本次也没有重做那天：无法确认是否还在账里，不出账也不冲销
  const billDayMissing = record.outputRows.some((row) => (
    !isDone(bankName, ...accountOfRow(row), record.billDate) && !isLive(bankName, ...accountOfRow(row), record.billDate)
  ));
  const needsManual = record.status === RECORD_STATUS.resolved ? state === 'reverse' : MANUAL_REASONS.includes(record.reviewReason);
  const matters = kept.length || FINAL_STATES.has(state) || record.reviewReason === REVIEW_REASONS.billDayMissing;
  if (billDayMissing && (handled ? kept.length : !needsManual && matters)) {
    if (handled) remind(REVIEW_REASONS.billDayMissing);
    else review(record, REVIEW_REASONS.billDayMissing, { omitted: true });
    return;
  }
  if (handled) {
    if (kept.length && mismatch) remind(mismatch);
    else if (kept.length) note(record, 'already-billed');
    return;
  }
  if (record.status === RECORD_STATUS.resolved) {
    if (state === 'reverse') review(record, REVIEW_REASONS.clearedThenReversed, { omitted: true });
    else if (mismatch && !isOlderDownload()) review(record, REVIEW_REASONS.changedAfterClear, { omitted: true });
    else if (kept.length) note(record, 'already-billed');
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
    outcome.notices[outcome.notices.length - 1].finalStateText = current.mark.stateText;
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
  // 冲销日须晚于原账单日；那天已有余额、本批又没有那天的明细时，只写反向明细会把当天余额改错。都等之后的账单再冲销
  const writtenOnReversalDate = (row) => isWritten(...accountOfRow(row), batchLatest);
  if (batchLatest <= record.billDate || record.outputRows.some((row) => !writtenOnReversalDate(row) && isDone(bankName, ...accountOfRow(row), batchLatest))) {
    note({ ...record, finalStateText: current.mark.stateText }, 'reversal-deferred');
    return;
  }
  const reversalRows = buildReversalRows({
    recorded: record.outputRows, current: currentRows, targets: current.item.outputTargets(), reversalDate: batchLatest
  });
  save({
    ...record,
    ...finalFields(),
    status: RECORD_STATUS.resolved,
    resolution: RESOLUTIONS.reversed,
    reviewReason: '',
    reversalDate: batchLatest,
    reversalRows,
    reversalAlone: !reversalRows.every(writtenOnReversalDate)
  }, 'reversed');
  outcome.appended.push({ fileIndex: current.file.fileIndex, rows: reversalRows, kind: 'reversal', recordKey: group.key });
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
    const recordKeys = plan.recordKeys[fileIndex];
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
      // pendingBillRecordKey：分几次导入后【导出全部】时，同一笔只计一次（statement-session.js mergeMappedDetailRows）
      const pendingBillRecordKey = recordKeys.get(Number(meta.sourceRowNumber));
      if (pendingBillRecordKey) meta.pendingBillRecordKey = pendingBillRecordKey;
      if (!nextRows) {
        rows.push(row);
        rowMetas.push(meta);
        return;
      }
      if (replaced.has(meta.sourceRowNumber)) return;
      replaced.add(meta.sourceRowNumber);
      nextRows.forEach((item) => {
        rows.push(objectToRow(header, item));
        rowMetas.push({ sourceRowNumber: meta.sourceRowNumber, ...(pendingBillRecordKey ? { pendingBillRecordKey } : {}) });
      });
    });
    appended.forEach((item) => item.rows.forEach((outputRow) => {
      rows.push(objectToRow(header, outputRow));
      rowMetas.push({ pendingBillRecord: item.kind, pendingBillRecordKey: item.recordKey });
    }));
    const next = cloneDetailRowsWith(source, rows);
    next.rowMetas = rowMetas;
    // keptInFilePaths：与这份文件去掉过同一笔的其他文件，之后只覆盖其中一部分会丢失或重复记账，导入时据此拦下
    const keptInFilePaths = plan.relatedFiles[fileIndex].map((index) => String(keptEntries[index] && keptEntries[index].filePath || '')).filter(Boolean);
    next.pendingBill = { processed: true, ...(keptInFilePaths.length ? { keptInFilePaths } : {}) };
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
