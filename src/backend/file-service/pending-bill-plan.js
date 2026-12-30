'use strict';

// v3.2.35：「存在Pending账单」的处理计划（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3.2–§3.6）。纯函数：
//   余额管理与记录由调用方提供，返回要去掉 / 替换 / 追加的行、记录的变更与逐笔说明，不写任何东西。
//
// 口径（⚠️ 资金）：
// - “重新生成的日期”（liveDays）指处理之后仍有明细写出的 账户 + 日期，按最终输出反推（见 planScope）：文件里那天的行全被去掉时，
//   已有余额不会被改，那天就不算重新生成。记录的账单日期不在其中时，那笔已在此前交付的明细与余额里：本次不再出账，
//   取消类终态用反向明细冲销；在其中时那天整天重做，未冲销的记录按当前文件重新推导，文件里没有这一笔的作废。
// - 已冲销的记录固定不变：原账单日重做时输出存下的原账单，冲销日重做时带上存下的反向明细，两天始终对得上。
// - 同一渠道里没有参与本批的子模板，它的记录按同一套规则判断：同一账户同一天由整个渠道一起生成（反向明细要带上，那天重做后已不含的作废）。
// - 每次导入都写明它重做了哪些笔（decided）：同一会话分几次导入后【导出全部】时，同一笔以最后一次重做的为准，见 statement-session.js。
// - 已标记处理的记录不再重新打开、不再冲销：原账单日重做时照常输出。
// - 每一条被去掉的行都要写进日志（notices 或 traces）；收支金额与记录不一致时可能是识别值被另一笔复用，一律提示人工核对。
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { FileValidationError, normalizeCell } = require('./common');
const { collectSourceRows } = require('./single-date-filter');
const { cloneDetailRowsWith, dropSourceRows, scanDuplicateSourceRows } = require('./duplicate-source-rows');
const { isDetailExportAmountRow } = require('./normalizers');
const { buildPendingBillIdentityKey, buildPendingBillIdentityLabel, PENDING_BILL_LABEL, PENDING_BILL_RULE_GROUPS } = require('./pending-bill');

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
  clearedStateUnmatched: 'cleared-state-unmatched',
  clearedBillDayMissing: 'cleared-bill-day-missing',
  missingInFile: 'missing-in-file',
  billDayMissing: 'bill-day-missing'
});
// 无法确认当时是否已计入、或已消除后又变化：之后变成取消类终态也不自动冲销
const MANUAL_REASONS = Object.freeze([REVIEW_REASONS.notRecorded, REVIEW_REASONS.clearedThenReversed, REVIEW_REASONS.changedAfterClear]);
// 已消除之后才转为核对的：仍按已消除判断，之后变成取消类终态时提示核对，不自动冲销。已标记处理的留着当时的原因，按已处理判断
const CLEARED_REVIEW_REASONS = Object.freeze([REVIEW_REASONS.clearedStateUnmatched, REVIEW_REASONS.clearedBillDayMissing]);
const reviveCleared = (record) => (record.status === RECORD_STATUS.open && CLEARED_REVIEW_REASONS.includes(record.reviewReason)
  ? { ...record, status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared, reviewReason: '' }
  : record);
const REFUSAL_ROW_LIMIT = 30;
// 逐个追加：明细可能有十几万行，展开成函数参数会超出调用栈
const pushAll = (target, items) => { for (const item of items) target.push(item); };
const FINAL_STATES = new Set(['clear', 'reverse']);
// 要按识别值认定的状态：过渡态、取消类终态
const TRACKED_STATES = new Set(['pending', 'reverse']);

const accountKeyOf = (merchantId, currency) => JSON.stringify([merchantId, currency]);
const dayKeyOf = (accountKey, billDate) => JSON.stringify([accountKey, billDate]);
const accountOfRow = (row) => [normalizeCell(row.MerchantId), normalizeCell(row.Currency)];
const itemKeyOf = (fileIndex, sourceRowNumber) => `${fileIndex}:${sourceRowNumber}`;
const recordKeyOf = ({ templateId, identityKey, merchantId, currency }) => (
  JSON.stringify([Number(templateId || 0), identityKey, merchantId, currency])
);

// 记录的固定编号：改识别字段后识别值会变，会话里已导入的行仍按它对应到同一条记录
const uidOf = (record) => record.uid || recordKeyOf(record);
// 一笔账单的一部分：原账单或反向明细、哪个账户与币种（一行可拆成多个币种，分别重做）
const tokenOf = (uid, kind, merchantId, currency) => JSON.stringify([uid, kind, merchantId, currency]);

// 写进一份文件的存下的原账单 / 反向明细。observedFiles：本批里含这一笔的文件。
//   billDate：这些行的自然日。行里的 BillDate 沿用原表的写法（20261218、2026/12/18），不能直接当日期比
function appendRows(outcome, { fileIndex, rows, kind, billDate, record, observedFiles = [] }) {
  if (!rows.length) return;
  outcome.appended.push({ fileIndex, rows, kind, billDate, uid: uidOf(record), observedFiles });
  rows.forEach((row) => outcome.appendedDays.add(dayKeyOf(accountKeyOf(...accountOfRow(row)), billDate)));
}

function headerIndex(header, field) {
  return (Array.isArray(header) ? header : []).findIndex((cell) => normalizeCell(cell) === field);
}

// 同名列取第一列，与映射取值一致。skipped：不写进结果的列下标（原文无法核对的列），也不拿后面的同名列代替它
function rowToObject(header, row, skipped = []) {
  const result = {};
  const seen = new Set();
  (Array.isArray(header) ? header : []).forEach((cell, index) => {
    const field = normalizeCell(cell);
    if (!field || seen.has(field)) return;
    seen.add(field);
    if (!skipped.includes(index)) result[field] = row && row[index] !== undefined && row[index] !== null ? row[index] : '';
  });
  return result;
}

function objectToRow(header, item) {
  return (Array.isArray(header) ? header : []).map((cell) => {
    const field = normalizeCell(cell);
    return Object.prototype.hasOwnProperty.call(item, field) ? item[field] : '';
  });
}

// 按明细输出支持的 12 位小数取值，不经浮点（有效数字超过 15 位的金额转成数字会丢掉末位）
function exactAmountOf(value) {
  const text = normalizeCell(value).replace(/,/g, '');
  if (text === '') return '0';
  const matched = /^([+-]?)(\d+)(?:\.(\d*))?$/.exec(text);
  if (!matched) {
    const number = Number(text);
    return Number.isFinite(number) && Math.abs(number) < 1e21 ? exactAmountOf(number.toFixed(12)) : text;
  }
  const fraction = (matched[3] || '').padEnd(13, '0');
  const scaled = BigInt(matched[2] + fraction.slice(0, 12)) + BigInt(fraction[12] >= '5' ? 1 : 0);
  return String(matched[1] === '-' ? -scaled : scaled);
}

// 不留容差
const sameAmount = (left, right) => exactAmountOf(left) === exactAmountOf(right);

// 一笔里收支金额的合计（记录列表与提示用；拆分出的多行按 账户 + 币种 分别相加）。与 owner（记录所在的账户与币种）不同的
//   写明币种，账户也不同时写明账户，不把别的币种的金额算到记录的币种上
function sumAmounts(rows, field, owner) {
  const totals = new Map();
  for (const row of rows) {
    const scaled = exactAmountOf(row[field]);
    if (!/^-?\d+$/.test(scaled)) return normalizeCell(rows[0][field]);
    const key = accountKeyOf(...accountOfRow(row));
    totals.set(key, (totals.get(key) || BigInt(0)) + BigInt(scaled));
  }
  const ownKey = accountKeyOf(normalizeCell(owner.merchantId), normalizeCell(owner.currency));
  const listed = Array.from(totals).filter(([, total]) => total !== BigInt(0));
  if (listed.every(([key]) => key === ownKey)) return listed.length ? formatScaledAmount(listed[0][1]) : '';
  return listed.map(([key, total]) => {
    const [merchantId, currency] = JSON.parse(key);
    const account = merchantId === normalizeCell(owner.merchantId) ? '' : `（账户 ${merchantId}）`;
    return `${formatScaledAmount(total)} ${currency}${account}`.trim();
  }).join('、');
}

// exactAmountOf 的结果换回十进制，去掉末尾的 0
function formatScaledAmount(scaled) {
  const digits = String(scaled < BigInt(0) ? -scaled : scaled).padStart(13, '0');
  const fraction = digits.slice(-12).replace(/0+$/, '');
  return `${scaled < BigInt(0) ? '-' : ''}${digits.slice(0, -12)}${fraction ? `.${fraction}` : ''}`;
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

// 一个文件里会写进明细的源行（items），带判定结果与各输出行；emptyItems 为没有发生额、不进明细，但状态或金额要参与比对的行：
//   变成终态的（渠道取消后把金额改成 0）、仍为过渡态的，以及命中多类规则的
// lead：认定同一笔用的账户与币种。拆分账单取拆分设置第一行的，它没有金额时由占位行给出（file-service.js），不随金额归零变到别的币种上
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
    if (!extras.has(sourceRowNumber)) extras.set(sourceRowNumber, { mark: meta.pendingBill || null, rowIndexes: [], leadIndex: index });
    if (meta.pendingBill && meta.pendingBill.lead) extras.get(sourceRowNumber).leadIndex = index;
    const row = detailRows[index];
    const exported = isDetailExportAmountRow(
      creditIndex < 0 ? '' : row && row[creditIndex],
      debitIndex < 0 ? '' : row && row[debitIndex],
      { hasCredit: creditIndex >= 0, hasDebit: debitIndex >= 0 }
    );
    if (exported) extras.get(sourceRowNumber).rowIndexes.push(index);
  }
  const leadOf = ({ leadIndex }) => {
    const [merchantId, currency] = accountOfRow(rowToObject(header, detailRows[leadIndex]));
    return { merchantId, currency };
  };
  const targetsAt = (index) => (metas[index - 1].pendingBill && metas[index - 1].pendingBill.targets) || [];
  const items = collectSourceRows(detailRows).map((item) => {
    const extra = extras.get(item.sourceRowNumber);
    return {
      ...item,
      empty: false,
      mark: extra.mark,
      lead: leadOf(extra),
      outputRows: () => extra.rowIndexes.map((index) => rowToObject(header, detailRows[index])),
      outputTargets: () => extra.rowIndexes.map(targetsAt)
    };
  });
  const listed = new Set(items.map((item) => item.sourceRowNumber));
  const emptyItems = Array.from(extras)
    .filter(([sourceRowNumber, { mark }]) => mark && mark.matched.length > 0 && !listed.has(sourceRowNumber))
    .map(([sourceRowNumber, extra]) => ({
      sourceRowNumber, mark: extra.mark, lead: leadOf(extra), billDate: normalizeCell(rowToObject(header, detailRows[extra.leadIndex]).BillDate),
      empty: true, kept: false, outputs: [], outputRows: () => [], outputTargets: () => []
    }));
  return { items, emptyItems };
}

function createRefusals() {
  const items = [];
  return {
    isEmpty: () => items.length === 0,
    addAll: (other) => pushAll(items, other.list()),
    list: () => items.slice(),
    add(file, rowNumbers, reason) {
      items.push({ fileIndex: file.fileIndex, fileName: file.fileName, rowNumbers: [].concat(rowNumbers), reason });
    },
    throwIfAny() {
      if (!items.length) return;
      const reasons = Array.from(new Set(items.map((item) => item.reason)));
      const rowsText = (rowNumbers) => (rowNumbers.length > REFUSAL_ROW_LIMIT
        ? `第 ${rowNumbers.slice(0, REFUSAL_ROW_LIMIT).join('、')} 等共 ${rowNumbers.length} 行`
        : `第 ${rowNumbers.join('、')} 行`);
      const linesOf = (describeFile) => items.slice(0, REFUSAL_ROW_LIMIT)
        .map((item) => `${describeFile(item)} ${rowsText(item.rowNumbers)}：${item.reason}`)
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
  incomplete: '过渡态或终态的账单缺少账单日期、账户号或币种，或收支同时有值',
  incompleteLead: '拆分账单的第一行没有写明账户或币种，无法认定是哪一笔，请补全后重新导入',
  emptyIdentity: '识别字段的值为空，请改用需要拼接字段或其他字段',
  duplicateConflict: '原始内容与另一行完全相同，却是识别值或子模板不同的两笔账单，「重复账单过滤」会去掉其中一行，无法确定该留哪一笔；确认是两笔时请在模板里关闭「重复账单过滤」后重新导入',
  unverifiedIdentity: '识别字段的值是公式、错误值，或超出可精确读取的位数，无法核对原值，请把该列改成文本后重新导出账单',
  unverifiedAccount: '账户号、币种或账单日期读出来与原文不同，或无法核对原文（如 00123 读成 123），无法认定是哪一笔，请把这些列改成文本后重新导出账单',
  ambiguousRecord: '这一行没有写明账户或币种，识别字段的值又对应到多笔账单，无法认定是哪一笔，请改用需要拼接字段或其他字段',
  duplicateIdentity: '识别字段的值在同一文件内重复，请改用需要拼接字段或其他字段',
  finalConflict: '同一笔账单在几份文件里的终态不同，请只导入最新下载的账单',
  amountConflict: '识别字段的值相同的账单在几份文件里的收支金额不同，请只导入最新下载的账单；确实不是同一笔时改用需要拼接字段或其他字段',
  dateConflict: '同一笔账单在几份文件里的账单日期不同，其中一天已做过，无法确定是否已计入，请只导入最新下载的账单'
});

// entries：本批条目（逐文件「单一日期文件过滤」之前），keptEntries：之后的条目（没有勾选时与 entries 相同），两者顺序一致。
//   条目带 scope（生成组）。
// records：参与生成组的全部模板的已有记录（见 statement-pending-bill-repository.js）。
// siblingTemplateIds：scope → 同一渠道的子模板编号，没有参与本批的也按同一套规则判断它们的记录。
// hasBalance({ bankName, merchantId, currency, billDate })：余额管理里已有当天余额（自动结转不算）。
// batchStartDate、batchEndDate：Billflow 任务的起止日；界面导入不传，按本批账单的最早、最晚日期。
function planPendingBills({
  entries, keptEntries = entries, records = [], siblingTemplateIds = new Map(), hasBalance, batchStartDate = '', batchEndDate = '', createUid = randomUUID
}) {
  const list = Array.isArray(entries) ? entries : [];
  const plan = {
    batch: createUid(),
    decided: list.map(() => []),
    voided: new Set(),
    dropRowNumbers: list.map(() => []),
    settledRowNumbers: list.map(() => new Set()),
    replacements: list.map(() => new Map()),
    recordUids: list.map(() => new Map()),
    relatedFiles: list.map(() => []),
    appended: list.map(() => []),
    oldDayRows: [],
    mutations: [],
    notices: [],
    traces: [],
    unmatched: [],
    templateIds: [],
    // 模板编号 → 余额所属的银行（余额管理按银行分开存）
    bankNames: new Map()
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
    const input = { files, recordsByTemplate, siblings: siblingTemplateIds.get(scope) || [], hasBalance, batchStartDate, batchEndDate, createUid };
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
    outcome.settled.forEach(([fileIndex, sourceRowNumber]) => plan.settledRowNumbers[fileIndex].add(sourceRowNumber));
    outcome.replaced.forEach(({ fileIndex, sourceRowNumber, rows }) => plan.replacements[fileIndex].set(sourceRowNumber, rows));
    outcome.recordUids.forEach(({ fileIndex, sourceRowNumber, uid }) => plan.recordUids[fileIndex].set(sourceRowNumber, uid));
    fileIndexes.forEach((fileIndex) => { plan.decided[fileIndex] = outcome.decided; });
    outcome.voided.forEach((token) => plan.voided.add(token));
    outcome.appended.forEach(({ fileIndex, ...item }) => plan.appended[fileIndex].push(item));
    outcome.related.forEach(([left, right]) => {
      if (left === right) return;
      if (!plan.relatedFiles[left].includes(right)) plan.relatedFiles[left].push(right);
    });
    pushAll(plan.oldDayRows, outcome.oldDayRows);
    pushAll(plan.mutations, outcome.mutations.values());
    pushAll(plan.notices, outcome.notices);
    pushAll(plan.unmatched, outcome.unmatched);
    pushAll(plan.templateIds, outcome.templateIds);
    const { bankName } = files.find((file) => file.info);
    outcome.templateIds.forEach((templateId) => plan.bankNames.set(templateId, bankName));
    // 去掉的行在上面的说明里没有逐行提到的，补进日志
    const noticed = new Set(outcome.notices.map((notice) => itemKeyOf(notice.fileIndex, notice.sourceRowNumber)));
    pushAll(plan.traces, outcome.dropped.filter((row) => !noticed.has(itemKeyOf(row.fileIndex, row.sourceRowNumber))));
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

function planScope({ files, recordsByTemplate, siblings, hasBalance, batchStartDate, batchEndDate, createUid, oldBefore = '' }) {
  // 账号、日期读不准的行不作为“最晚一天”与旧日期的依据，状态照常判断（见 planTemplate）
  const dates = files.flatMap((file) => file.items
    .filter((item) => !item.unverified)
    .flatMap((item) => item.outputs.map((output) => output.billDate)));
  const fileLatest = dates.reduce((max, date) => (date > max ? date : max), '');
  // 下载的文件常带着任务开始日之前的账单，不算在任务范围内
  const batchMin = batchStartDate || dates.reduce((min, date) => (min === '' || date < min ? date : min), '');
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
  // 没有参与本批的子模板没有文件；它带上的行写进本批的文件
  const homeFiles = files.filter((file) => file.info);
  const disabledTemplateIds = new Set(files.filter((file) => !file.info).map((file) => file.templateId));
  siblings.map(Number).filter((templateId) => templateId && !templates.has(templateId) && !disabledTemplateIds.has(templateId))
    .forEach((templateId) => templates.set(templateId, []));

  // ===== 重新生成的日期：先假定留下的行所在的日期都会重新生成，算完后去掉实际没有明细写出的日期再算，直到不再变化 =====
  //   （日期只减不增：去掉一天只会让记录改按“已在此前出账”处理，不会多输出行）
  let keptDays = new Set(files.flatMap((file) => file.items.filter((item) => item.kept).flatMap(daysOf)));
  let liveDays = keptDays;
  for (;;) {
    const outcome = {
      refusals: createRefusals(), dropped: [], settled: [], represented: new Map(), replaced: [], recordUids: [], appended: [], appendedDays: new Set(), related: [], decided: [], voided: [],
      mutations: new Map(), notices: [], unmatched: [], oldDayRows, fileLatest,
      // 未消除的记录按整个渠道统计，已取消勾选的子模板也算
      templateIds: Array.from(templates.keys()).concat(Array.from(disabledTemplateIds).filter(Boolean))
    };
    const context = createDayContext({ keptDays, liveDays, presentAccounts, isDone, batchMin, batchLatest, batchEndDate, outcome });
    const planned = Array.from(templates, ([templateId, templateFiles]) => ({
      templateId, files: templateFiles, homeFiles, records: recordsByTemplate.get(templateId) || [], outcome, context, createUid
    }));
    outcome.replayDays = findReplayDays(planned);
    planned.forEach((item) => { item.resolved = resolveTemplate(item); });
    planned.forEach(replayReversedRecords);
    planned.forEach(voidRedoneRecords);
    if (!outcome.refusals.isEmpty()) return { ...outcome, keptRowCount: 0 };
    // 已取消勾选、但有文件参与本批的子模板：文件里的行原样输出，不看状态。重做的日期里有它的账单时无法判断：已冲销的会不会重复，
    //   未消除的还在不在账里（不在的，之后重新勾选又会被冲销）
    const disabled = Array.from(disabledTemplateIds).flatMap((templateId) => recordsByTemplate.get(templateId) || []).filter((record) => (
      record.reversalDate
        ? findReplayDays([{ homeFiles, records: [record], context }]).size > 0
        : record.billed && record.status === RECORD_STATUS.open && !isUnconfirmed(record)
          && record.outputRows.some((row) => context.isRedone(homeFiles[0].bankName, ...accountOfRow(row), record.billDate))
    ));
    const removed = new Set(outcome.dropped.map((row) => itemKeyOf(row.fileIndex, row.sourceRowNumber)));
    const written = new Set();
    let keptRowCount = 0;
    files.forEach((file) => file.items.filter((item) => item.kept).forEach((item) => {
      const key = itemKeyOf(file.fileIndex, item.sourceRowNumber);
      if (removed.has(key)) return;
      keptRowCount += 1;
      daysOf(item).forEach((day) => written.add(day));
    }));
    // 由存下的内容代替的：做过的旧日期只因同一天另有去不掉的行才整天留下，那天又没有别的明细写出时，不能单凭它把那天算作重新生成
    //   （否则同一份文件第二次导入时，那天的其他账单会被当成已不在账单里）
    const representedDays = new Set(Array.from(outcome.represented.values()).flat()
      .filter(({ day, merchantId, currency, billDate }) => written.has(day) || billDate >= oldLimit || !isDone(homeFiles[0].bankName, merchantId, currency, billDate))
      .map(({ day }) => day));
    representedDays.forEach((day) => written.add(day));
    const next = new Set(Array.from(liveDays).filter((day) => written.has(day)));
    // 文件里有哪些天的明细：被代替的行只算真正由存下的内容代替的部分，新增的账户 / 币种没有写出，不算那天重新生成的依据。
    //   整行换到了别的日期、没有一部分被代替的仍按文件里的日期算
    const nextKept = new Set(files.flatMap((file) => file.items.filter((item) => item.kept).flatMap((item) => {
      const days = outcome.represented.get(itemKeyOf(file.fileIndex, item.sourceRowNumber));
      return days && days.length ? days.map(({ day }) => day) : daysOf(item);
    })).filter((day) => keptDays.has(day)));
    if (next.size === liveDays.size && nextKept.size === keptDays.size) {
      // 勾选了本功能的文件排在前面：文件之间的关联记在它们上面（没有勾选的条目原样返回，见 applyPendingBillPlan）
      describeBatch({ planned, outcome, context, bankName: homeFiles[0].bankName, daysByFile: new Map(homeFiles
        .concat(files.filter((file) => !file.info)).map((file) => [file.fileIndex, new Set(file.items
          .filter((item) => item.kept && !removed.has(itemKeyOf(file.fileIndex, item.sourceRowNumber))).flatMap(daysOf))])) });
      if (disabled.length) throwDisabledTemplates(disabled);
      return { ...outcome, keptRowCount };
    }
    liveDays = next;
    keptDays = nextKept;
  }
}

function throwDisabledTemplates(records) {
  const linesOf = (describe) => Array.from(new Set(records.map((record) => (
    `${describe(record)}，账单日期 ${record.billDate}，${record.reversalDate ? `冲销日 ${record.reversalDate}` : '未消除'}`))))
    .slice(0, REFUSAL_ROW_LIMIT);
  throw Object.assign(new FileValidationError(
    'PENDING_BILL_TEMPLATE_DISABLED',
    '同一渠道里有子模板已取消勾选「存在Pending账单」，而本次要重新生成的日期里有它未消除或已生成反向明细的账单，无法判断是否重复计入、是否还在账里，未生成账单。'
      + '请重新勾选后再导入；未消除的也可以先在【Pending账单记录】里标记已处理',
    { detailLines: linesOf((record) => `子模板「${record.templateName || record.templateId}」`) }
  ), { persistedDetailLines: linesOf((record) => `模板编号 ${record.templateId}`) });
}

// 本批重做了哪些笔的哪一部分（decided，其中因文件里没有而作废的另记在 voided），以及哪些文件须一起覆盖（related）。
//   daysByFile：各文件写出明细的 账户 + 日期
function describeBatch({ planned, outcome, context, bankName, daysByFile }) {
  const decided = new Set();
  const voided = new Set();
  const decide = (record) => {
    // 改成不计入（取消、作废）的，之前写出的一律不再取
    const withdrawn = !record.billed && !record.reversalDate;
    const add = (rows, kind, billDate) => rows.forEach((row) => {
      if (!withdrawn && !context.isRewritten(...accountOfRow(row), billDate) && !context.isRedone(bankName, ...accountOfRow(row), billDate)) return;
      const token = tokenOf(uidOf(record), kind, ...accountOfRow(row));
      decided.add(token);
      if (record.resolution === RESOLUTIONS.void) voided.add(token);
    });
    add(record.outputRows, 'original', record.billDate);
    if (record.reversalDate) add(record.reversalRows, 'reversal', record.reversalDate);
  };
  // 处理前后都看：换了账单日期、作废的，此前写出的那一行也由本批取代
  planned.forEach(({ records }) => records.filter((record) => record.billed).forEach(decide));
  outcome.mutations.forEach(decide);
  outcome.decided = Array.from(decided);
  outcome.voided = Array.from(voided);
  // 有已计入记录的那一天由几份文件一起写出，或存下的原账单 / 反向明细只写进其中一份：须一起覆盖。
  //   只覆盖一份时，那天会按只剩这一份重做，另一份里的这一笔会被当成已不在账单里而作废
  const relate = (fileIndex, others) => others.forEach((other) => outcome.related.push([fileIndex, other]));
  const filesOn = (row, billDate) => {
    const day = dayKeyOf(accountKeyOf(...accountOfRow(row)), billDate);
    return Array.from(daysByFile).filter(([, days]) => days.has(day)).map(([fileIndex]) => fileIndex);
  };
  planned.flatMap(({ records }) => records.filter((record) => !outcome.mutations.has(recordKeyOf(record)))).concat(Array.from(outcome.mutations.values()))
    .filter((record) => record.billed && !isUnconfirmed(record))
    .forEach((record) => record.outputRows.forEach((row) => {
      const [first, ...others] = filesOn(row, record.billDate);
      relate(first, others);
    }));
  outcome.appended.forEach(({ fileIndex, rows, billDate, observedFiles }) => {
    relate(fileIndex, observedFiles);
    rows.forEach((row) => relate(fileIndex, filesOn(row, billDate)));
  });
}

function createDayContext({ keptDays, liveDays, presentAccounts, isDone, batchMin, batchLatest, batchEndDate, outcome }) {
  const inRange = (billDate) => Boolean(billDate) && (billDate === batchLatest || (batchMin !== '' && billDate >= batchMin && billDate <= batchLatest));
  const isWritten = (merchantId, currency, billDate) => liveDays.has(dayKeyOf(accountKeyOf(merchantId, currency), billDate));
  const isPresent = (merchantId, currency) => presentAccounts.has(accountKeyOf(merchantId, currency));
  // Billflow：任务范围内没有余额的日期，是没有做成或重投时已撤回的，账里什么都没有，与账户在不在这次的文件里无关
  const isWithdrawn = (bankName, merchantId, currency, billDate) => Boolean(batchEndDate) && inRange(billDate) && !isDone(bankName, merchantId, currency, billDate);
  return {
    batchLatest,
    batchEndDate,
    // 那天已有余额、本次又没有明细写出（也不带上存下的原账单 / 反向明细）：余额不会改，此前计入的仍在账里
    isUntouched: (bankName, merchantId, currency, billDate) => isDone(bankName, merchantId, currency, billDate) && !isWritten(merchantId, currency, billDate)
      && !outcome.replayDays.has(dayKeyOf(accountKeyOf(merchantId, currency), billDate)),
    inRange,
    isDone,
    isPresent,
    isWritten,
    // 那天的明细由本批写出（含只由存下的原账单 / 反向明细写出的）
    isRewritten: (merchantId, currency, billDate) => isWritten(merchantId, currency, billDate)
      || outcome.appendedDays.has(dayKeyOf(accountKeyOf(merchantId, currency), billDate)),
    // 那天整天重做：有明细写出，或要带上存下的原账单 / 反向明细；或还没有余额，而文件里有那天的明细（取消的一笔去掉后可能一行不剩）；或 Billflow 重投已撤回。
    //   界面导入时余额不在、文件里又没有那天的明细，可能是人工删除的，不算重做
    isRedone: (bankName, merchantId, currency, billDate) => isWritten(merchantId, currency, billDate)
      || outcome.replayDays.has(dayKeyOf(accountKeyOf(merchantId, currency), billDate))
      || (keptDays.has(dayKeyOf(accountKeyOf(merchantId, currency), billDate)) && !isDone(bankName, merchantId, currency, billDate))
      || isWithdrawn(bankName, merchantId, currency, billDate),
    // 那天会重新生成：有明细写出；或在本批日期范围内、还没有余额（之前没有做成，或已被撤回）
    isLive: (bankName, merchantId, currency, billDate) => isWritten(merchantId, currency, billDate)
      || (isPresent(merchantId, currency) && inRange(billDate) && !isDone(bankName, merchantId, currency, billDate))
      || isWithdrawn(bankName, merchantId, currency, billDate)
  };
}

const homeFileIndexes = new WeakMap();
function homeFileOf(files, accountKey) {
  if (!homeFileIndexes.has(files)) {
    const index = new Map();
    files.forEach((file) => file.items.forEach((item) => item.outputs.forEach((output) => {
      if (!index.has(output.accountKey)) index.set(output.accountKey, file);
    })));
    homeFileIndexes.set(files, index);
  }
  return homeFileIndexes.get(files).get(accountKey) || files[0];
}

// 识别值 + 账户 → 可能对应的记录与组，键相同的算同一笔；账户不明时看这个识别值下的全部
function createHostIndex() {
  const byIdentity = new Map();
  const ensure = (map, key, create) => {
    if (!map.has(key)) map.set(key, create());
    return map.get(key);
  };
  return {
    add(identityKey, merchantIds, key, host) {
      const { all, byMerchant } = ensure(byIdentity, identityKey, () => ({ all: new Map(), byMerchant: new Map() }));
      all.set(key, host);
      merchantIds.forEach((merchantId) => ensure(byMerchant, normalizeCell(merchantId), () => new Map()).set(key, host));
    },
    // 只需区分没有、一笔与多笔，找到两笔就停
    find(identityKey, merchantIds) {
      const found = new Map();
      const { all, byMerchant } = byIdentity.get(identityKey) || {};
      if (!all) return found;
      for (const hosts of merchantIds.size ? Array.from(merchantIds, (merchantId) => byMerchant.get(merchantId) || []) : [all]) {
        for (const [key, host] of hosts) {
          found.set(key, host);
          if (found.size > 1) return found;
        }
      }
      return found;
    }
  };
}

// 本批文件里的行与记录比对。返回 { groups, resolutions }
function resolveTemplate({ templateId, files, homeFiles, records, outcome, context, createUid }) {
  const { refusals } = outcome;
  const recordByKey = new Map(records.map((record) => [recordKeyOf(record), record]));

  // ===== 按识别值 + 账户 + 币种归组：过渡态、取消类终态的行，以及对应到已有记录的行 =====
  const groups = new Map();
  // 账户或币种不全的行可能对应的：已有记录，以及本批里过渡态、取消类终态的账单
  const hostIndex = createHostIndex();
  const isTracked = ({ item, mark }) => !item.empty && TRACKED_STATES.has(mark.state);
  const join = (observation, identityKey, { merchantId, currency }) => {
    const key = recordKeyOf({ templateId, identityKey, merchantId, currency });
    if (!groups.has(key)) {
      groups.set(key, { key, identityKey, merchantId, currency, parts: observation.mark.parts, observations: [], tracked: false });
    }
    const group = groups.get(key);
    group.observations.push(observation);
    if (!group.tracked && !isTracked(observation)) return;
    const added = group.tracked ? [observation] : group.observations;
    group.tracked = true;
    hostIndex.add(identityKey, added.flatMap(({ item }) => item.outputs.map((output) => output.merchantId)), key, group);
  };
  // 账户、币种、日期不全的行：先归完其他的，再看它可能是哪一笔
  const partial = [];
  files.forEach((file) => file.items.concat(file.emptyItems).forEach((item) => {
    const mark = item.mark;
    if (!mark) return;
    if (mark.matched.length > 1) {
      refusals.add(file, item.sourceRowNumber, `同时命中${ruleLabels(mark.matched)}的判定规则，请修改规则`);
      return;
    }
    const observation = { file, item, mark };
    const identityKey = buildPendingBillIdentityKey(mark.parts);
    const incomplete = !item.empty && (item.untouchable || !item.outputs.length || item.outputs.some((output) => !output.currency));
    if (!identityKey) {
      if (isTracked(observation)) refusals.add(file, item.sourceRowNumber, incomplete ? REFUSAL_TEXT.incomplete : REFUSAL_TEXT.emptyIdentity);
      // 没有发生额、识别字段有内容却取不到识别值（如不足部分值的起始位）：可能就是另一份文件里的那一笔。没有账单日期的说明行、合计行不算
      else if (item.empty && mark.identityMissed && item.billDate && TRACKED_STATES.has(mark.state)) refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.emptyIdentity);
    } else if (incomplete || !item.lead.merchantId || !item.lead.currency) partial.push({ observation, identityKey, incomplete });
    else join(observation, identityKey, item.lead);
  }));
  if (partial.length) records.filter((record) => record.resolution !== RESOLUTIONS.void).forEach((record) => (
    hostIndex.add(record.identityKey, [record.merchantId].concat(record.outputRows.map((row) => row.MerchantId)), recordKeyOf(record), record)));
  partial.forEach(({ observation, identityKey, incomplete }) => {
    const { file, item } = observation;
    // 识别值相同、账户对得上（账户不明时不限）的
    const merchantIds = new Set(item.untouchable ? [] : item.outputs.map((output) => output.merchantId).concat(item.lead.merchantId).filter(Boolean));
    const hosts = hostIndex.find(identityKey, merchantIds);
    if (incomplete) {
      // 缺账户、币种或日期就无法核对是不是那一笔
      if (isTracked(observation) || hosts.size) refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.incomplete);
    } else if (hosts.size > 1) refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.ambiguousRecord);
    // 要新建记录却不知道拆分第一行的账户或币种：不拿其他拆分行的代替，那一行以后写明了会认成另一笔而重复计入
    else if (!hosts.size && isTracked(observation)) refusals.add(file, item.sourceRowNumber, REFUSAL_TEXT.incompleteLead);
    else join(observation, identityKey, hosts.size ? Array.from(hosts.values())[0] : (item.outputs[0] || item.lead));
  });

  const resolutions = new Map();
  const resolvedItems = new Set();
  groups.forEach((group) => {
    const record = recordByKey.get(group.key) || null;
    if (!group.tracked && !record && !isZeroConflict(group)) return;
    const current = pickCurrent(group, record, refusals);
    if (!current) return;
    resolutions.set(group.key, { group, record, current, state: current.mark.state });
    group.observations.forEach(({ file, item }) => resolvedItems.add(itemKeyOf(file.fileIndex, item.sourceRowNumber)));
  });

  const templateContext = { ...context, templateId, bankName: homeFiles[0].bankName, outcome, files, createUid };
  resolutions.forEach((resolution) => {
    if (!resolution.current.item.empty) resolveGroup(resolution, templateContext);
    else if (resolution.record && resolution.record.reversalDate) reviewEmptiedReversal(resolution, templateContext);
  });

  // 不在判定规则里、按普通账单输出的行
  files.forEach((file) => {
    const count = file.items.filter((item) => item.kept && item.mark && !item.mark.matched.length
      && !resolvedItems.has(itemKeyOf(file.fileIndex, item.sourceRowNumber))).length;
    if (count) outcome.unmatched.push({ fileIndex: file.fileIndex, fileName: file.fileName, count });
  });
  return { groups, resolutions };
}

// 同批另一份文件里的这一笔是没有发生额的过渡态 / 取消类终态：金额不同，须比对后拒绝，不能只看有金额的那一行
function isZeroConflict({ observations }) {
  return new Set(observations.map(({ file }) => file)).size > 1 && observations.some(({ item }) => !item.empty)
    && observations.some(({ item, mark }) => item.empty && TRACKED_STATES.has(mark.state));
}

// 账单日整天重做、文件里没有这一笔（或金额已是 0）：那天的明细已不含它，记录作废
function voidRedoneRecords({ homeFiles, records, resolved: { groups, resolutions }, outcome, context }) {
  const { bankName } = homeFiles[0];
  records.forEach((record) => {
    const key = recordKeyOf(record);
    if (record.reversalDate || !record.billed || (groups.has(key) && !resolutions.has(key))) return;
    const resolution = resolutions.get(key);
    if (resolution && !resolution.current.item.empty) return;
    const { merchantId, currency, billDate } = record;
    // 各账户那天都整天重做，才算不再有这一笔；余额不在、文件里也没有那天的明细的账户不算重做
    const goneRows = record.outputRows.filter((row) => (
      context.isRedone(bankName, ...accountOfRow(row), billDate) || context.isRewritten(...accountOfRow(row), billDate)));
    if (goneRows.length && goneRows.length < record.outputRows.length) {
      // 一行拆成多个账户 / 币种，只有一部分账户那天重新生成：另一部分还留在原来的余额里，照存下的原账单带上，提示人工核对
      const { fileIndex } = homeFileOf(homeFiles, accountKeyOf(merchantId, currency));
      if (!isUnconfirmed(record)) appendRows(outcome, { fileIndex, rows: goneRows, kind: 'original', record });
      if (resolution) reviewEmptied(record, resolution.current, { outcome, batchLatest: context.batchLatest });
      else if (record.status === RECORD_STATUS.open) {
        const next = { ...record, reviewReason: record.reviewReason || REVIEW_REASONS.missingInFile };
        outcome.mutations.set(key, next);
        outcome.notices.push(noticeOf(next, 'review'));
      }
    } else if (goneRows.length) {
      const next = { ...record, status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.void, reviewReason: '', billed: false };
      outcome.mutations.set(key, next);
      outcome.notices.push(noticeOf(next, 'void', resolution ? resolution.current : null));
    } else if (resolution) {
      reviewEmptied(record, resolution.current, { outcome, batchLatest: context.batchLatest });
    }
  });
}

// 没有记录、无法确认当时是否已计入的：只重做一部分账户时不替它补输出
const isUnconfirmed = (record) => record.reviewReason === REVIEW_REASONS.notRecorded;

// 同一笔的几行（同批几份文件）里取哪一行的状态；认不准时记下拒绝原因、返回 null
function pickCurrent(group, record, refusals) {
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
  observations.forEach(({ file, item }) => {
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(item.sourceRowNumber);
  });
  const duplicated = Array.from(byFile).filter(([, rowNumbers]) => rowNumbers.length > 1);
  if (duplicated.length) {
    duplicated.forEach(([file, rowNumbers]) => refusals.add(file, rowNumbers, REFUSAL_TEXT.duplicateIdentity));
    return null;
  }
  const finals = new Set(observations.map(({ mark }) => mark.state).filter((state) => FINAL_STATES.has(state)));
  if (finals.size > 1) return refuse(observations, REFUSAL_TEXT.finalConflict);
  // 几行的金额必须相同（含金额是 0 的）：否则不能确定是同一笔，也不能凭其中一行冲销
  const [first] = observations.filter(({ item }) => !item.empty);
  if (first && observations.some((other) => other !== first && compareOutputRows(first.item.outputRows(), other.item.outputRows()))) {
    return refuse(observations, REFUSAL_TEXT.amountConflict);
  }
  // 没有记录时，一行在做过的旧日期、另一行在要出账的日期：可能已在旧日期计入过，不能再出一次
  const kept = observations.filter(({ item }) => item.kept);
  const recorded = Boolean(record && record.resolution !== RESOLUTIONS.void);
  if (!recorded && kept.length && observations.some(({ item }) => !item.empty && !item.kept && daysOf(item).join() !== daysOf(kept[0].item).join())) {
    return refuse(observations, REFUSAL_TEXT.dateConflict);
  }
  // 终态优先，其次过渡态；同一状态取有金额的、会输出的那一行
  const rank = ({ item, mark }) => (finals.has(mark.state) ? 8 : 0) + (mark.state === 'pending' ? 4 : 0) + (item.empty ? 0 : 2) + (item.kept ? 1 : 0);
  return observations.reduce((best, item) => (rank(item) > rank(best) ? item : best));
}

// 已冲销记录的反向明细要不要在冲销日带上：那天会重新生成；或那天这个账户只有反向明细（没有别的明细能说明它重新生成），
//   重新导入同一份文件时也要再带上。同一账户当天的几笔都这样记，一起带上
function isReversalReplayed(record, row, bankName, { batchLatest, isLive, isPresent }) {
  return isLive(bankName, ...accountOfRow(row), record.reversalDate)
    || (record.reversalAlone.includes(accountKeyOf(...accountOfRow(row))) && record.reversalDate === batchLatest && isPresent(...accountOfRow(row)));
}

// 已冲销记录的原账单要不要在原账单日带上
const isOriginalReplayed = (record, row, bankName, { isLive }) => isLive(bankName, ...accountOfRow(row), record.billDate);

// 带上存下的原账单 / 反向明细而重新生成的日期：那天之前计入的其他账单也按重做处理
function findReplayDays(planned) {
  const days = new Set();
  const add = (row, billDate) => days.add(dayKeyOf(accountKeyOf(...accountOfRow(row)), billDate));
  planned.forEach(({ homeFiles: [{ bankName }], records, context }) => records.filter((record) => record.reversalDate).forEach((record) => {
    record.outputRows.filter((row) => isOriginalReplayed(record, row, bankName, context)).forEach((row) => add(row, record.billDate));
    record.reversalRows.filter((row) => isReversalReplayed(record, row, bankName, context)).forEach((row) => add(row, record.reversalDate));
  }));
  return days;
}

// 已冲销的记录：原账单日、冲销日重做时原样带上。一行拆成多个账户 / 币种时逐行判断，只带上本次重做那一天的账户
function replayReversedRecords({ homeFiles: files, records, resolved: { resolutions }, outcome, context }) {
  const { inRange, isDone, isWritten } = context;
  const { bankName } = files[0];
  records.filter((record) => record.reversalDate).forEach((stored) => {
    const recordKey = recordKeyOf(stored);
    const record = outcome.mutations.get(recordKey) || stored;
    const { fileIndex } = homeFileOf(files, accountKeyOf(record.merchantId, record.currency));
    const observedFiles = resolutions.has(recordKey) ? resolutions.get(recordKey).group.observations.map(({ file }) => file.fileIndex) : [];
    const append = (rows, kind, billDate) => appendRows(outcome, { fileIndex, rows, kind, billDate, record, observedFiles });
    append(record.outputRows.filter((row) => isOriginalReplayed(record, row, bankName, context)), 'original', record.billDate);

    const { reversalDate } = record;
    const accountOf = (row) => accountKeyOf(...accountOfRow(row));
    const replayed = record.reversalRows.filter((row) => isReversalReplayed(record, row, bankName, context));
    append(replayed, 'reversal', reversalDate);
    // 提示写这次带上的那几行原来的收支：拆成几个账户 / 币种时可能只重做了其中一部分。反向明细与原账单逐行对应
    if (replayed.length) {
      outcome.notices.push(noticeOf(withRows(record, record.outputRows.filter((_row, index) => replayed.includes(record.reversalRows[index]))), 'reversal-repeated'));
    }
    const reversalAlone = Array.from(new Set(record.reversalRows
      .filter((row) => (replayed.includes(row) ? !isWritten(...accountOfRow(row), reversalDate) : record.reversalAlone.includes(accountOf(row)))).map(accountOf)));
    if (reversalAlone.join() !== record.reversalAlone.join()) outcome.mutations.set(recordKey, { ...record, reversalAlone });
    // 冲销日没有余额、本批又没有这个账户：反向明细带不上，按账户提示人工核对
    const missing = record.reversalRows.filter((row) => !replayed.includes(row) && inRange(reversalDate) && !isDone(bankName, ...accountOfRow(row), reversalDate));
    new Set(missing.map((row) => accountKeyOf(...accountOfRow(row)))).forEach((accountKey) => {
      outcome.notices.push(noticeOf(withRows(record, missing.filter((row) => accountOf(row) === accountKey)), 'reversal-missing'));
    });
  });
}

// 提示里只写一笔的其中几行：账户与币种取记录的，这几行里没有时取第一行的
function withRows(record, rows) {
  const isOwn = (row) => accountKeyOf(...accountOfRow(row)) === accountKeyOf(record.merchantId, record.currency);
  const [merchantId, currency] = rows.some(isOwn) ? [record.merchantId, record.currency] : accountOfRow(rows[0]);
  const owner = { merchantId, currency };
  return { ...record, ...owner, creditAmount: sumAmounts(rows, 'Credit Amount', owner), debitAmount: sumAmounts(rows, 'Debit Amount', owner) };
}

// 文件里这一笔没有发生额（如渠道取消后把金额改成 0）：与记录的金额对不上，提示人工核对
function reviewEmptied(stored, observation, { outcome, batchLatest }) {
  const record = reviveCleared(stored);
  // 更早下载的旧账单、已标记处理的不看
  if (record.finalBatchDate && batchLatest < record.finalBatchDate) return;
  const cleared = record.resolution === RESOLUTIONS.cleared;
  if (record.status !== RECORD_STATUS.open && !cleared) return;
  const reviewReason = MANUAL_REASONS.includes(record.reviewReason) ? record.reviewReason : REVIEW_REASONS.amountMismatch;
  const clearedReason = observation.mark.state === 'reverse' ? REVIEW_REASONS.clearedThenReversed : REVIEW_REASONS.changedAfterClear;
  const next = {
    ...record,
    status: RECORD_STATUS.open,
    resolution: '',
    reviewReason: cleared ? clearedReason : reviewReason,
    ...finalFieldsOf(observation, batchLatest)
  };
  outcome.mutations.set(recordKeyOf(record), next);
  outcome.notices.push(noticeOf(next, 'review', observation));
}

function finalFieldsOf({ file, mark }, batchLatest) {
  if (!FINAL_STATES.has(mark.state)) return {};
  return { finalStateText: mark.stateText, finalSource: rowToObject(file.info.headers, mark.source, mark.unreadable), finalBatchDate: batchLatest };
}

// 已冲销的一笔又以没有发生额的行出现：账里原账单与反向明细相抵，仍是取消类终态的对得上；变成其他状态的提示核对
function reviewEmptiedReversal({ record, current, state }, { outcome, bankName, batchLatest, isLive }) {
  if (record.resolution === RESOLUTIONS.handled || (record.finalBatchDate && batchLatest < record.finalBatchDate)
    || record.outputRows.every((row) => isLive(bankName, ...accountOfRow(row), record.billDate))) return;
  if (state === 'reverse') {
    if (record.status === RECORD_STATUS.open) outcome.mutations.set(recordKeyOf(record), {
      ...record, ...finalFieldsOf(current, batchLatest), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.reversed, reviewReason: ''
    });
    return;
  }
  const next = { ...record, ...finalFieldsOf(current, batchLatest), status: RECORD_STATUS.open, resolution: '', reviewReason: REVIEW_REASONS.changedAfterReversal };
  outcome.mutations.set(recordKeyOf(record), next);
  outcome.notices.push(noticeOf(next, 'review', current));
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
  const { templateId, bankName, outcome, files, batchLatest, createUid, isDone, isLive, isRedone, isUntouched, isWritten } = context;
  const record = stored && stored.resolution !== RESOLUTIONS.void ? reviveCleared(stored) : null;
  const kept = group.observations.filter(({ item }) => item.kept);
  const source = () => rowToObject(current.file.info.headers, current.mark.source, current.mark.unreadable);
  const currentRows = current.item.outputRows();
  const currentDate = current.item.outputs[0].billDate;

  // representedDays：由存下的原账单 / 反向明细代替这一行输出的 账户 + 日期，那天仍算重新生成。文件里新增的部分（如补列的
  //   另一币种手续费）没有写出，不算：否则那天的其他账单会被当成已不在账单里而作废，之后又重复计入
  const drop = ({ file, item }, representedDays = null) => {
    const { merchantId, currency, billDate } = item.outputs[0];
    outcome.dropped.push({ fileIndex: file.fileIndex, sourceRowNumber: item.sourceRowNumber, merchantId, currency, billDate });
    if (!representedDays) return;
    outcome.represented.set(itemKeyOf(file.fileIndex, item.sourceRowNumber), item.outputs
      .map((output) => ({ day: dayKeyOf(output.accountKey, output.billDate), merchantId: output.merchantId, currency: output.currency, billDate: output.billDate }))
      .filter(({ day }) => representedDays.includes(day)));
  };
  const daysOfRows = (rows, billDate) => rows.map((row) => dayKeyOf(accountKeyOf(...accountOfRow(row)), billDate));
  const dropKept = (representedDays) => kept.forEach((observation) => drop(observation, representedDays));
  const observedFiles = group.observations.map(({ file }) => file.fileIndex);
  // 几份文件里都有这一笔、只按一次处理：之后须一起覆盖
  if (kept.length) observedFiles.forEach((fileIndex) => outcome.related.push([current.file.fileIndex, fileIndex]));
  const appendOriginal = () => {
    if (isUnconfirmed(record)) return;
    const rows = record.outputRows.filter((row) => isRedone(bankName, ...accountOfRow(row), record.billDate));
    const { fileIndex } = homeFileOf(files, accountKeyOf(record.merchantId, record.currency));
    appendRows(outcome, { fileIndex, rows, kind: 'original', billDate: record.billDate, record, observedFiles });
  };
  // 只输出一次：代表行本身会输出时用它，否则把会输出的那一行换成代表行的内容（两行须是同一天，不把做过的旧日期带回来）
  const outputOnce = () => {
    const position = kept.includes(current) ? current : kept[0];
    kept.filter((observation) => observation !== position).forEach((observation) => {
      drop(observation);
      outcome.notices.push(noticeOf({
        ...group, templateId, ...identity, billDate: observation.item.outputs[0].billDate,
        creditAmount: sumAmounts(currentRows, 'Credit Amount', group), debitAmount: sumAmounts(currentRows, 'Debit Amount', group)
      }, 'merged', observation));
    });
    outcome.recordUids.push({ fileIndex: position.file.fileIndex, sourceRowNumber: position.item.sourceRowNumber, uid: uidOf(base) });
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
    id: null, uid: createUid({ templateId, identityKey: group.identityKey, merchantId: group.merchantId, currency: group.currency }),
    templateId, identityKey: group.identityKey, merchantId: group.merchantId, currency: group.currency
  };
  const identity = { identityLabel: buildPendingBillIdentityLabel(group.parts) };
  const currentOutput = () => ({
    billDate: currentDate,
    creditAmount: sumAmounts(currentRows, 'Credit Amount', group),
    debitAmount: sumAmounts(currentRows, 'Debit Amount', group),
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
    reversalAlone: [],
    ...extra
  });
  const finalFields = () => ({ finalStateText: current.mark.stateText, finalSource: source(), finalBatchDate: batchLatest });
  // 过渡态那一份明细：同批读到的，没有时用记录里已有的，都没有时留空，不拿终态的代替。
  //   两份都要留下：之后改识别字段时两份都重算，只留一份会放过算出来不同的，同一笔又被当成新的一笔
  const pendingFields = () => {
    const observed = group.observations.find(({ mark }) => mark.state === 'pending');
    return observed
      ? { pendingStateText: observed.mark.stateText, pendingSource: rowToObject(observed.file.info.headers, observed.mark.source, observed.mark.unreadable) }
      : { pendingStateText: base.pendingStateText || '', pendingSource: base.pendingSource || null };
  };
  // 账单与状态都没变时，留底的两份明细也跟着当前文件更新；没有变化时返回原记录
  const refreshSources = () => {
    if (isOlderDownload()) return record;
    const next = { ...record, ...pendingFields(), ...(FINAL_STATES.has(state) ? finalFields() : {}) };
    const sourcesOf = ({ pendingSource, finalSource }) => JSON.stringify([pendingSource || null, finalSource || null]);
    return sourcesOf(next) === sourcesOf(record) ? record : next;
  };
  // 首次即取消，或原账单日重做时已是取消类终态：不出账，只留底
  const excludeRecord = () => ({
    ...base,
    ...identity,
    ...pendingFields(),
    ...currentOutput(),
    status: RECORD_STATUS.resolved,
    resolution: RESOLUTIONS.excluded,
    reviewReason: '',
    billed: false,
    reversalDate: '',
    reversalRows: [],
    reversalAlone: [],
    ...finalFields()
  });
  // 不计入账单的一笔：「单一日期文件过滤」依据同批另一份文件去掉的那几行也有了结论，不再要求那天留有明细或余额
  const settleFiltered = () => {
    if (kept.length) group.observations.filter(({ item }) => item.fileFiltered).forEach(({ file, item }) => outcome.settled.push([file.fileIndex, item.sourceRowNumber]));
  };
  const exclude = () => {
    dropKept();
    settleFiltered();
    save(excludeRecord(), 'excluded');
  };
  const review = (target, reviewReason, options) => save({
    ...target, status: RECORD_STATUS.open, resolution: '', reviewReason, ...(FINAL_STATES.has(state) ? finalFields() : {})
  }, 'review', options);
  // 状态不在判定规则里：提示里写明新状态
  const reviewUnmatched = (target, reviewReason, options) => {
    review(target, reviewReason, options);
    outcome.notices[outcome.notices.length - 1].finalStateText = current.mark.stateText;
  };
  // 只提示、不改记录：已人工处理的不再重新打开
  const remind = (reviewReason) => note({ ...record, reviewReason, finalStateText: current.mark.stateText }, 'review', { omitted: true });
  // 更早下载的旧账单：里面的状态早于已记下的终态，不当成状态又变了
  const isOlderDownload = () => Boolean(record && record.finalBatchDate && batchLatest < record.finalBatchDate);
  // 日期或金额与记录不同
  const outputChanged = () => record.billDate !== currentDate || Boolean(compareOutputRows(record.outputRows, currentRows));

  // 没有记录、同批另一份文件里还是过渡态、这一份已是仅消除的终态：同样留底，之后重做、换了日期或又被取消时才认得出是同一笔
  const saveCleared = () => save({ ...openRecord(pendingFields()), ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared });

  // ----- 没有记录 -----
  if (!record) {
    // 那天已做过、又没有别的明细能让它重新生成（拆成多个账户 / 币种时有一部分是这样也算）：去掉这一行也改不了已有的余额，
    //   输出又会用这一行盖掉那天原有的余额，不输出、按无法确认处理
    if (kept.length && state === 'reverse' && currentRows.some((row) => isUntouched(bankName, ...accountOfRow(row), currentDate))) {
      dropKept();
      review(openRecord(pendingFields()), REVIEW_REASONS.notRecorded, { omitted: true });
      return;
    }
    if (kept.length) {
      if (state === 'reverse') {
        exclude();
      } else if (group.tracked) {
        outputOnce();
        if (state === 'pending') save(openRecord(), 'recorded');
        else saveCleared();
      }
      return;
    }
    // 那天已做过、没有记录：不论现在是哪种状态，都无法确认当时是否已计入
    if (group.tracked && state) review(openRecord(state === 'pending' ? {} : pendingFields()), REVIEW_REASONS.notRecorded);
    return;
  }

  // 一行拆成多个账户 / 币种时，各账户那天都重新生成才算重做：只重做一部分就不能改这一笔，否则没重做的那部分还留在原来的余额里
  const billedDayRedone = record.outputRows.every((row) => isRedone(bankName, ...accountOfRow(row), record.billDate));
  const handled = record.resolution === RESOLUTIONS.handled;

  // ----- 已冲销：输出由存下的原账单与反向明细带上（replayReversedRecords），文件里的这一行不再输出 -----
  if (record.reversalDate) {
    dropKept(daysOfRows(record.outputRows, record.billDate).concat(daysOfRows(record.reversalRows, record.reversalDate)));
    const mismatch = compareOutputRows(record.outputRows, currentRows);
    if (mismatch && (!isOlderDownload() || kept.length)) {
      if (!handled && !isOlderDownload()) review(record, mismatch, { omitted: true });
      else if (kept.length) remind(mismatch);
      return;
    }
    // 原账单日、冲销日重做时由存下的原账单与反向明细代替，不另提示
    if (record.outputRows.every((row) => isLive(bankName, ...accountOfRow(row), record.billDate))) return;
    if (isOlderDownload() || handled || (state === 'reverse' && record.status === RECORD_STATUS.resolved)) {
      const next = handled ? record : refreshSources();
      if (next !== record) save(next);
      if (kept.length && !isLive(bankName, record.merchantId, record.currency, record.reversalDate)) note(record, 'already-billed');
      return;
    }
    if (state !== 'reverse') review(record, REVIEW_REASONS.changedAfterReversal, { omitted: true });
    else save({ ...record, ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.reversed, reviewReason: '' });
    return;
  }

  // ----- 没有出过账：首次即取消，或原账单日重做时已取消 -----
  if (!record.billed) {
    if (state !== 'reverse' && !handled && billedDayRedone && kept.length) {
      // 原账单日重做：按当前文件重新推导
      outputOnce();
      if (state === 'pending') save(openRecord(), 'recorded');
      else if (state === 'clear') saveCleared();
      // 状态不在规则里、这一行已按普通账单计入：照计入的内容记下，之后变成终态时才不会再计入一次
      else reviewUnmatched(openRecord(record.pendingSource ? pendingFields() : {}), REVIEW_REASONS.stateUnmatched);
      return;
    }
    if (state === 'reverse') {
      // 日期或金额不同时以当前文件这一笔为准，留底与提示都写它
      if (handled || (record.status !== RECORD_STATUS.open && !(kept.length && outputChanged()))) {
        dropKept();
        settleFiltered();
        if (kept.length) note(record, 'excluded');
        const next = handled ? record : refreshSources();
        if (next !== record) save(next);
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
  if (billedDayRedone && kept.length) {
    // 标记已处理时还无法确认是否计入过的，没有“原来计入的内容”：这次整天重做，按当前文件确定
    if (handled && !isUnconfirmed(record) && (state === 'reverse' || outputChanged())) {
      // 已标记处理：之后变成取消类终态、金额或日期变了都不改账，照原来计入的内容输出
      dropKept(daysOfRows(record.outputRows, record.billDate));
      appendOriginal();
      const mismatch = compareOutputRows(record.outputRows, currentRows);
      if (mismatch) remind(mismatch);
      else if (state === 'reverse') note({ ...record, finalStateText: current.mark.stateText }, 'handled-billed');
      else note(record, 'already-billed');
      return;
    }
    if (state === 'reverse') {
      exclude();
      return;
    }
    outputOnce();
    if (record.status === RECORD_STATUS.resolved) {
      // 已消除：本次计入的日期、金额与留底的明细以当前文件为准，否则之后单独重做新的一天时会被当成已在原日期出账而漏掉，
      //   改识别字段时又拿旧明细重算
      const next = {
        ...record,
        ...currentOutput(),
        ...pendingFields(),
        ...(state === 'clear' ? { ...finalFields(), finalBatchDate: isOlderDownload() ? record.finalBatchDate : batchLatest } : {}),
        // 已标记处理的：这次已写进账单，不再是无法确认
        ...(isUnconfirmed(record) ? { reviewReason: '' } : {})
      };
      // 已标记处理的不重新打开
      if (!state && !handled && !isOlderDownload()) {
        reviewUnmatched(next, REVIEW_REASONS.clearedStateUnmatched);
        return;
      }
      // 状态仍认不出（更早下载的文件）：之前的核对原因还没有解除
      if (!state) Object.assign(next, { status: stored.status, resolution: stored.resolution, reviewReason: isUnconfirmed(stored) ? '' : stored.reviewReason });
      if (JSON.stringify(next) !== JSON.stringify(stored)) save(next);
      return;
    }
    if (!state) {
      // 首次出现就是取消类的记录没有过渡态明细：留下当前这一行，否则两份明细都空了，之后改设置时算不出识别值
      reviewUnmatched(openRecord(record.pendingSource ? pendingFields() : {}), REVIEW_REASONS.stateUnmatched);
    } else if (state === 'clear') {
      save({ ...openRecord(pendingFields()), ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared }, 'cleared');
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
    !isDone(bankName, ...accountOfRow(row), record.billDate) && !isRedone(bankName, ...accountOfRow(row), record.billDate)
  ));
  const needsManual = record.status === RECORD_STATUS.resolved ? state === 'reverse' : MANUAL_REASONS.includes(record.reviewReason);
  const matters = kept.length || FINAL_STATES.has(state) || [REVIEW_REASONS.billDayMissing, REVIEW_REASONS.clearedBillDayMissing].includes(stored.reviewReason);
  if (billDayMissing && (handled ? kept.length : !needsManual && matters)) {
    if (handled) remind(REVIEW_REASONS.billDayMissing);
    else review(record, record.status === RECORD_STATUS.resolved ? REVIEW_REASONS.clearedBillDayMissing : REVIEW_REASONS.billDayMissing, { omitted: true });
    return;
  }
  if (handled) {
    if (kept.length && mismatch) remind(mismatch);
    else if (kept.length) note(record, 'already-billed');
    return;
  }
  if (record.status === RECORD_STATUS.resolved) {
    // 更早下载的文件不改记录，但金额不同的这一行可能是识别值被另一笔复用，没有计入要提示
    if (mismatch && isOlderDownload()) {
      if (kept.length) remind(mismatch);
    } else if (state === 'reverse') review(record, REVIEW_REASONS.clearedThenReversed, { omitted: true });
    else if (mismatch) review(record, REVIEW_REASONS.changedAfterClear, { omitted: true });
    else if (!state && !isOlderDownload()) reviewUnmatched(record, REVIEW_REASONS.clearedStateUnmatched, { omitted: true });
    else {
      // 之前因余额不在或状态不认识转为核对的，现在对得上了
      const next = refreshSources();
      if (next !== stored) save(next);
      if (kept.length) note(record, 'already-billed');
    }
    return;
  }
  // 更早下载的文件：已记下较新的终态，不按旧状态解除核对、消除或冲销。只有等着冲销、旧文件里也已取消的照常冲销
  if (isOlderDownload() && (record.reviewReason || mismatch || state !== 'reverse')) {
    if (mismatch && kept.length) remind(mismatch);
    else note(record, record.reviewReason ? 'review' : 'reversal-deferred', { omitted: Boolean(record.reviewReason) });
    return;
  }
  if (MANUAL_REASONS.includes(record.reviewReason)) {
    // 无法确认当时是否已计入的一笔，变成仅消除的终态也不自动消除：可能一直少这一笔，提示到标记已处理或重做那天为止
    if (state === 'clear' && !mismatch && !isUnconfirmed(record)) {
      save({ ...refreshSources(), ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared, reviewReason: '' }, 'cleared', { omitted: true });
    } else if (state) review(mismatch ? record : refreshSources(), record.reviewReason, { omitted: true });
    else note(record, 'review', { omitted: true });
    return;
  }
  if (mismatch) {
    review(record, mismatch, { omitted: true });
    return;
  }
  if (!state) {
    reviewUnmatched(record, REVIEW_REASONS.stateUnmatched, { omitted: true });
    return;
  }
  if (state === 'pending') {
    // 之前因金额不一致或状态不认识而提示的，现在对得上了；之前已变为终态、等着冲销的，又变回了过渡态
    const reverted = Boolean(record.finalSource) && !isOlderDownload();
    const next = refreshSources();
    if (record.reviewReason || reverted || next !== record) {
      save({ ...next, reviewReason: '', ...(reverted ? { finalStateText: '', finalSource: null, finalBatchDate: '' } : {}) }, 'still-pending');
    } else note(record, 'still-pending');
    return;
  }
  if (state === 'clear') {
    save({ ...refreshSources(), ...finalFields(), status: RECORD_STATUS.resolved, resolution: RESOLUTIONS.cleared, reviewReason: '' }, 'cleared', { omitted: true });
    return;
  }
  // 冲销日须晚于原账单日；那天已有余额、本批又没有那天的明细时，只写反向明细会把当天余额改错。都等之后的账单再冲销
  const writtenOnReversalDate = (row) => isWritten(...accountOfRow(row), batchLatest);
  if (batchLatest <= record.billDate || record.outputRows.some((row) => !writtenOnReversalDate(row) && isDone(bankName, ...accountOfRow(row), batchLatest))) {
    // 仍未消除，但终态那一份明细先留下：之后改识别字段时两份都要重算
    save({ ...refreshSources(), ...finalFields(), reviewReason: '' }, 'reversal-deferred');
    return;
  }
  const reversalRows = buildReversalRows({
    recorded: record.outputRows, current: currentRows, targets: current.item.outputTargets(), reversalDate: batchLatest
  });
  save({
    ...refreshSources(),
    ...finalFields(),
    status: RECORD_STATUS.resolved,
    resolution: RESOLUTIONS.reversed,
    reviewReason: '',
    reversalDate: batchLatest,
    reversalRows,
    reversalAlone: Array.from(new Set(reversalRows.filter((row) => !writtenOnReversalDate(row)).map((row) => accountKeyOf(...accountOfRow(row)))))
  }, 'reversed');
  appendRows(outcome, { fileIndex: current.file.fileIndex, rows: reversalRows, kind: 'reversal', billDate: batchLatest, record, observedFiles });
}

// 按计划改条目，不改原数组。去掉的旧日期记进 singleDateFilter.droppedRows（余额续算、提示、日志与「单一日期文件过滤」共用）；
//   处理后的条目不再带源行引用，只留 pendingBill.processed，再调用不会重复处理。
function applyPendingBillPlan(keptEntries, plan) {
  const written = new Set();
  const nextEntries = (Array.isArray(keptEntries) ? keptEntries : []).map((entry, fileIndex) => {
    const detailRows = entry && entry.detailRows;
    if (!Array.isArray(detailRows)) return entry;
    const appended = plan.appended[fileIndex] || [];
    if (!pendingInfoOf(entry)) return entry;
    const oldDayRows = plan.oldDayRows.filter((row) => row.fileIndex === fileIndex);
    const replacements = plan.replacements[fileIndex];
    const recordUids = plan.recordUids[fileIndex];
    const header = detailRows[0] || [];
    const dropFrom = (rows, rowNumbers, uncounted) => (rowNumbers.length ? dropSourceRows(rows, new Set(rowNumbers), {
      keepIssue: (issue) => String(issue.type || '').startsWith('cross-sheet-backfill'), uncounted
    }) : rows);
    // 旧日期去掉后没有计入；其余去掉的已取消，或同批另一份文件里的同一笔已计入，核对当天余额的来源时仍算文件里有
    const source = dropFrom(
      dropFrom(detailRows, oldDayRows.map((row) => row.sourceRowNumber), PENDING_BILL_LABEL), plan.dropRowNumbers[fileIndex], ''
    );
    const rows = [header];
    const rowMetas = [];
    const replaced = new Set();
    const merchantIndex = headerIndex(header, 'MerchantId');
    const currencyIndex = headerIndex(header, 'Currency');
    // pendingBillToken：分几次导入后【导出全部】时，同一笔以最后一次重做的为准（statement-session.js mergeMappedDetailRows）
    const pushRow = (row, meta, uid, kind) => {
      rows.push(row);
      if (!uid) {
        rowMetas.push(meta);
        return;
      }
      const pendingBillToken = tokenOf(uid, kind, normalizeCell(row[merchantIndex]), normalizeCell(row[currencyIndex]));
      written.add(pendingBillToken);
      rowMetas.push({ ...meta, pendingBillToken });
    };
    source.slice(1).forEach((row, index) => {
      const { pendingBill: mark, ...meta } = (source.rowMetas && source.rowMetas[index]) || {};
      if (mark && mark.placeholder) return;
      const nextRows = replacements.get(Number(meta.sourceRowNumber));
      const uid = recordUids.get(Number(meta.sourceRowNumber));
      if (!nextRows) {
        pushRow(row, meta, uid, 'original');
        return;
      }
      if (replaced.has(meta.sourceRowNumber)) return;
      replaced.add(meta.sourceRowNumber);
      // sourceFile 为 null：内容取自同批另一份文件，不是这一行原来的，核对当天余额的来源时按说不清处理（v3.2.38）
      nextRows.forEach((item) => pushRow(objectToRow(header, item), { sourceRowNumber: meta.sourceRowNumber, sourceFile: null }, uid, 'original'));
    });
    appended.forEach((item) => item.rows.forEach((outputRow) => (
      pushRow(objectToRow(header, outputRow), { pendingBillRecord: item.kind }, item.uid, item.kind)
    )));
    const next = cloneDetailRowsWith(source, rows);
    next.rowMetas = rowMetas;
    // keptInFilePaths：与这份文件去掉过同一笔的其他文件，之后只覆盖其中一部分会丢失或重复记账，导入时据此拦下
    const keptInFilePaths = plan.relatedFiles[fileIndex].map((index) => String(keptEntries[index] && keptEntries[index].filePath || '')).filter(Boolean);
    next.pendingBill = { processed: true, batch: plan.batch, decided: plan.decided[fileIndex], ...(keptInFilePaths.length ? { keptInFilePaths } : {}) };
    const settled = plan.settledRowNumbers[fileIndex];
    if (oldDayRows.length || settled.size) {
      next.singleDateFilter = {
        ...detailRows.singleDateFilter,
        droppedRows: (detailRows.singleDateFilter.droppedRows || []).map((row) => (settled.has(row.sourceRowNumber) ? { ...row, settled: true } : row))
          .concat(oldDayRows.map(({ fileIndex: _fileIndex, ...row }) => row))
      };
    }
    return { ...entry, detailRows: next };
  });
  // withdrawn：本批重做了、却没有写出的（已取消、已作废）；这次导入的文件之后被覆盖时，更早导入里的这些也要去掉（statement-session.js）。
  //   voided：其中作废的。更早的文件里仍有这一笔，合并时去掉后没有计入
  nextEntries.forEach((entry, fileIndex) => {
    const withdrawn = pendingInfoOf(keptEntries[fileIndex]) ? plan.decided[fileIndex].filter((token) => !written.has(token)) : [];
    const voided = withdrawn.filter((token) => plan.voided.has(token));
    if (withdrawn.length) entry.detailRows.pendingBill.withdrawn = withdrawn;
    if (voided.length) entry.detailRows.pendingBill.voided = voided;
  });
  return nextEntries;
}

// 随后的「重复账单过滤」按原始行（跨 Sheet 回填之前）查重。原始内容相同的几行在这里认定为不同的账单（识别值由回填得到，或子模板不同）、
//   其中又有已记录的：去掉哪一行都会让记录与账里对不上，之后多冲销或漏冲销，拒绝。entries 为处理之后、带 scope 的条目
function assertDuplicateRowsConsistent(entries) {
  const trackedRows = entries.map((entry) => new Set(((entry && entry.detailRows && entry.detailRows.rowMetas) || [])
    .filter((meta) => meta && meta.pendingBillToken && meta.sourceRowKey).map((meta) => Number(meta.sourceRowNumber))));
  if (!trackedRows.some((rows) => rows.size)) return;
  const refusals = createRefusals();
  scanDuplicateSourceRows(entries.map((entry) => (entry ? { ...entry, duplicateScope: entry.scope } : entry))).groups.forEach((group) => {
    // 没有勾选本功能的子模板没有认定过识别值，照常去重
    const rows = group.rows.filter(({ fileIndex }) => entries[fileIndex].detailRows.pendingBill);
    if (rows.length < 2 || !rows.some(({ fileIndex, sourceRowNumber }) => trackedRows[fileIndex].has(sourceRowNumber))) return;
    new Set(rows.map(({ fileIndex }) => fileIndex)).forEach((fileIndex) => {
      const own = rows.filter((row) => row.fileIndex === fileIndex);
      refusals.add(own[0], own.map((row) => row.sourceRowNumber), REFUSAL_TEXT.duplicateConflict);
    });
  });
  refusals.throwIfAny();
}

// 处理前有交易、处理后一行不剩的生成组：[{ scope, fileIndexes, fileNames }]
function findEmptiedScopes(before, after) {
  const countByScope = (entries) => entries.reduce((counts, entry) => {
    const scope = String(entry && entry.scope || '');
    const exported = collectSourceRows(entry && entry.detailRows).length
      + ((entry && entry.detailRows && entry.detailRows.rowMetas) || []).filter((meta) => meta && meta.pendingBillRecord).length;
    return counts.set(scope, (counts.get(scope) || 0) + exported);
  }, new Map());
  const left = countByScope(after);
  return Array.from(countByScope(before)).filter(([scope, count]) => count > 0 && !left.get(scope)).map(([scope]) => {
    const fileIndexes = before.map((_entry, index) => index).filter((index) => String(before[index] && before[index].scope || '') === scope);
    return { scope, fileIndexes, fileNames: fileIndexes.map((index) => path.basename(String(before[index].filePath || ''))) };
  });
}

module.exports = {
  RECORD_STATUS,
  RESOLUTIONS,
  REVIEW_REASONS,
  applyPendingBillPlan,
  assertDuplicateRowsConsistent,
  buildReversalRows,
  compareOutputRows,
  findEmptiedScopes,
  hasPendingBill,
  objectToRow,
  planPendingBills,
  recordKeyOf,
  resolvePendingBillTemplateId,
  rowToObject
};
