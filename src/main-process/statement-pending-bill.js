'use strict';

// v3.2.35：「存在Pending账单」的编排（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md）。
//   判定规则见 file-service/pending-bill.js，处理计划见 file-service/pending-bill-plan.js，记录见 statement-pending-bill-repository.js。
//   这里负责：下发设置、取余额与记录算出计划、写日志与记录（失败可撤回）、提示文案、改识别字段后重算已有记录。
const { FileValidationError, normalizeCell } = require('../backend/file-service/common');
const {
  PENDING_BILL_LABEL, buildPendingBillIdentityKey, buildPendingBillIdentityLabel, describePendingBillIdentityRule, normalizePendingBillConfig,
  resolveIdentityPartsFromSource, validatePendingBillConfig
} = require('../backend/file-service/pending-bill');
const {
  RECORD_STATUS, applyPendingBillPlan, assertDuplicateRowsConsistent, findEmptiedScopes, hasPendingBill, planPendingBills, resolvePendingBillTemplateId
} = require('../backend/file-service/pending-bill-plan');
const { formatLoggedCurrency, maskAccountNumber } = require('./statement-duplicate-review');

const PENDING_BILL_ENABLED_OPTION = '是';
const NOTICE_LINE_LIMIT = 30;

const REVIEW_TEXT = Object.freeze({
  'not-recorded': '该日期的账单已做过，但没有这一笔的记录，无法确认是否已计入（已计入的请标记已处理，没有计入的请重做那天的账单）',
  'amount-mismatch': '收支金额、账户或币种与记录不一致',
  'split-mismatch': '拆分出的行数与记录不一致',
  'cleared-then-reversed': '已消除后又变为取消类终态',
  'changed-after-reversal': '已生成反向明细后状态又变化',
  'changed-after-excluded': '未计入账单的账单状态又变化',
  'changed-after-clear': '已消除后收支金额、账户或币种与记录不一致，可能不是同一笔',
  'state-unmatched': '状态已变化，但不在判定规则里',
  'cleared-state-unmatched': '已消除后状态又变化，但不在判定规则里',
  'missing-in-file': '重新生成那天的账单时文件里没有这一笔，但它的一部分账户那天没有重新生成，先照原来计入',
  'bill-day-missing': '原账单日的余额已不在余额管理里，无法确认是否已计入',
  'cleared-bill-day-missing': '已消除，但原账单日的余额已不在余额管理里，无法确认是否已计入'
});
const KIND_SUMMARY = Object.freeze([
  ['reversed', '生成反向明细'],
  ['cleared', '消除'],
  ['recorded', '记录过渡态'],
  ['still-pending', '仍为过渡态'],
  ['excluded', '取消类账单未计入'],
  ['reversal-repeated', '重新带上反向明细'],
  ['void', '记录作废'],
  ['review', '需人工核对'],
  ['reversal-missing', '反向明细未带上'],
  ['reversal-deferred', '等待冲销'],
  ['handled-billed', '已标记处理、仍照原来计入'],
  ['already-billed', '已在之前的日期计入、未重复出账'],
  ['merged', '同批文件重复、只计入一次']
]);
const ATTENTION_KINDS = new Set(['review', 'reversal-missing']);
const UNMATCHED_REASONS = new Set(['state-unmatched', 'cleared-state-unmatched']);

// 映射行中「存在Pending账单」是否勾选
function isPendingBillEnabled(mappings) {
  return (Array.isArray(mappings) ? mappings : []).some((mapping) => (
    normalizeCell(mapping && mapping.templateField) === PENDING_BILL_LABEL
      && normalizeCell(mapping && mapping.mappedField) === PENDING_BILL_ENABLED_OPTION
  ));
}

// 生成时下发的设置；未勾选返回 null。勾选了却没有完整设置、或余额不是由发生额计算时拒绝生成
function buildPendingBillConfig(template, mappings, { balanceCalculated }) {
  if (!isPendingBillEnabled(mappings)) return null;
  if (!balanceCalculated) {
    throw new FileValidationError(
      'PENDING_BILL_CONFIG_INVALID',
      `当前模板已勾选「${PENDING_BILL_LABEL}」，Balance 须选「通过发生额计算」，请在映射关系管理中修改后重新导入`
    );
  }
  try {
    // templateId：指定模板导入的条目不带模板编号，随处理标记带上，记录据此归到模板
    return {
      ...validatePendingBillConfig(template && template.pendingBillConfig, { featureFilters: template && template.featureFilters }),
      templateId: Number(template && template.id || 0)
    };
  } catch (error) {
    if (!(error instanceof FileValidationError)) throw error;
    throw new FileValidationError(
      'PENDING_BILL_CONFIG_INVALID',
      `当前模板的设置不完整（${error.message}），请在映射关系管理中点击【设置】修改并保存后重新导入`
    );
  }
}

const amountText = (item) => [
  item.creditAmount ? `收入 ${item.creditAmount}` : '', item.debitAmount ? `支出 ${item.debitAmount}` : ''
].filter(Boolean).join('，');

function describeOutcome(notice) {
  // 文件里这一行的日期在本次生成的日期里，却没有输出
  const omitted = notice.omitted ? '；文件里的这一行未计入本次账单' : '';
  const finalText = notice.finalStateText ? `「${notice.finalStateText}」` : '终态';
  switch (notice.kind) {
    case 'recorded': return '过渡态，已计入账单并记录';
    case 'still-pending': return '仍为过渡态，不重复出账';
    case 'cleared': return `已变为${finalText}，记录已消除${notice.omitted ? `；已在 ${notice.billDate} 的账单计入，文件里的这一行不重复出账` : ''}`;
    case 'reversed': return `已变为${finalText}，已生成反向明细，计入 ${notice.reversalDate}`;
    case 'reversal-repeated': return `重新生成 ${notice.reversalDate} 的账单，已再次带上反向明细`;
    case 'excluded': return `状态为${finalText}，未计入账单，只留底`;
    case 'void': return '重新生成的账单里没有这一笔，记录作废';
    case 'reversal-missing': return `反向明细应计入 ${notice.reversalDate}，本次文件没有该账户，未带上`;
    case 'handled-billed': return `已变为${finalText}；这一笔已标记处理，重新生成 ${notice.billDate} 的账单时仍照原来计入`;
    case 'reversal-deferred': return `已变为${finalText}，但本批账单不晚于原账单日，或冲销日的余额已生成、本批没有那天的明细，等之后的账单再冲销`;
    case 'already-billed': return `已在 ${notice.billDate} 的账单计入，文件里的这一行不重复出账`;
    case 'merged': return '同批另一份文件里有同一笔，只计入一次';
    case 'review': return `需人工核对：${REVIEW_TEXT[notice.reviewReason] || '与记录不一致'}`
      + `${UNMATCHED_REASONS.has(notice.reviewReason) && notice.finalStateText ? `（${finalText}），请在【设置】中补充规则` : ''}${omitted}`;
    default: return '';
  }
}

// 弹窗与任务说明的摘要：各类笔数
function summarizeNotices(notices) {
  const counts = new Map();
  notices.forEach(({ kind }) => counts.set(kind, (counts.get(kind) || 0) + 1));
  return KIND_SUMMARY.filter(([kind]) => counts.has(kind)).map(([kind, label]) => `${label} ${counts.get(kind)} 笔`).join('，');
}

// 弹窗逐笔列出，供核对：完整账户号、识别值与金额。需核对的、文件里的行未计入的排在前面，不会被条数上限截掉
function buildNoticeLines(plan) {
  const rank = (notice) => (ATTENTION_KINDS.has(notice.kind) ? 0 : 1) * 2 + (notice.omitted ? 0 : 1);
  const lines = plan.notices.slice().sort((left, right) => rank(left) - rank(right)).slice(0, NOTICE_LINE_LIMIT).map((notice) => [
    `${notice.billDate}，账户：${notice.merchantId}${notice.currency ? `（${notice.currency}）` : ''}`,
    `识别值：${notice.identityLabel}`,
    amountText(notice),
    describeOutcome(notice)
  ].filter(Boolean).join('，'));
  if (plan.notices.length > NOTICE_LINE_LIMIT) lines.push(`……共 ${plan.notices.length} 笔，其余见活动日志与【Pending账单记录】`);
  plan.unmatched.forEach((item) => lines.push(`${item.fileName}：${item.count} 行的状态不在判定规则里，已按普通账单处理`));
  return lines;
}

// 活动日志：每一笔、每一条去掉的行都写（未计入、未重复出账的行不在记录页里，只能从这里查）；不写文件名、识别值与金额，账户号只留末 4 位，
//   按文件序号与行号定位
function buildLogLines(plan, { fileLabel = '文件' } = {}) {
  const positionOf = (item) => `第 ${item.fileIndex + 1} 个${fileLabel} 第 ${item.sourceRowNumber} 行`;
  const accountOf = (item) => {
    const currency = formatLoggedCurrency(item.currency);
    return `账户号：${maskAccountNumber(item.merchantId)}${currency ? `（${currency}）` : ''}`;
  };
  const lines = plan.notices.map((notice) => {
    const position = Number.isInteger(notice.fileIndex) ? positionOf(notice) : '本批文件里没有';
    const outcome = (KIND_SUMMARY.find(([kind]) => kind === notice.kind) || [])[1] || notice.kind;
    return `模板编号 ${notice.templateId}，${position}，${accountOf(notice)}，`
      + `账单日期：${notice.billDate}，${outcome}${notice.reversalDate ? `（冲销日 ${notice.reversalDate}）` : ''}`
      + `${notice.reviewReason ? `：${REVIEW_TEXT[notice.reviewReason] || notice.reviewReason}` : ''}${notice.omitted ? '，该行未计入本次账单' : ''}`;
  });
  plan.traces.forEach((item) => lines.push(
    `${positionOf(item)}，${accountOf(item)}，账单日期：${item.billDate}，同一笔已由记录或同批另一行处理，该行未计入本次账单`
  ));
  plan.unmatched.forEach((item) => lines.push(`第 ${item.fileIndex + 1} 个${fileLabel}：${item.count} 行的状态不在判定规则里，按普通账单处理`));
  return lines;
}

const uniqueSorted = (values) => Array.from(new Set(values.filter(Boolean))).sort();
const listText = (values, limit = 10) => values.slice(0, limit).join('、') + (values.length > limit ? ` 等 ${values.length} 个日期` : '');

// Billflow 回执：仍有未消除的记录、或有需人工核对的情况为 warning；说明只写笔数、日期与原因，不写账号
function buildAutomationSummary({ notices, outstanding, unmatched = [] }) {
  const missing = notices.filter((notice) => notice.kind === 'reversal-missing');
  const reversed = notices.filter((notice) => notice.kind === 'reversed' || notice.kind === 'reversal-repeated');
  const excluded = notices.filter((notice) => notice.kind === 'excluded');
  // 须核对、且文件里的那一行没有计入本次账单（含已标记处理、记录不再打开的）
  const omitted = notices.filter((notice) => notice.kind === 'review' && notice.omitted);
  const repeated = notices.filter((notice) => notice.kind === 'already-billed');
  const unmatchedCount = unmatched.reduce((sum, item) => sum + item.count, 0);
  const pending = outstanding.filter((record) => !record.reviewReason);
  const review = outstanding.filter((record) => record.reviewReason);
  const parts = [];
  if (pending.length) {
    const deferred = notices.filter((notice) => notice.kind === 'reversal-deferred').length;
    parts.push(`${pending.length} 笔${deferred ? '未消除' : '仍为过渡态'}（账单日期 ${listText(uniqueSorted(pending.map((record) => record.billDate)))}），已照常计入账单，`
      + (deferred ? `其中 ${deferred} 笔已变为取消类终态、等之后的账单再冲销` : '等待终态'));
  }
  if (review.length) {
    const reasons = uniqueSorted(review.map((record) => REVIEW_TEXT[record.reviewReason] || '与记录不一致'));
    parts.push(`${review.length} 笔需人工核对（账单日期 ${listText(uniqueSorted(review.map((record) => record.billDate)))}）：${reasons.join('；')}`);
  }
  if (missing.length) {
    parts.push(`${missing.length} 笔反向明细未带上（冲销日 ${listText(uniqueSorted(missing.map((notice) => notice.reversalDate)))}），本次文件没有对应账户`);
  }
  if (omitted.length) parts.push(`${omitted.length} 行与已有记录对不上，未计入本次账单，请核对`);
  const notes = [];
  if (reversed.length) notes.push(`已生成 ${reversed.length} 笔反向明细（计入 ${listText(uniqueSorted(reversed.map((notice) => notice.reversalDate)))}）`);
  if (excluded.length) notes.push(`${excluded.length} 笔取消类账单未计入账单（账单日期 ${listText(uniqueSorted(excluded.map((notice) => notice.billDate)))}）`);
  if (repeated.length) notes.push(`${repeated.length} 行已在之前的日期计入，未重复出账`);
  if (unmatchedCount) notes.push(`${unmatchedCount} 行的状态不在判定规则里，已按普通账单处理`);
  return {
    status: parts.length ? 'warning' : 'ok',
    message: [parts.length ? `存在 pending 记录：${parts.join('；')}` : '', ...notes].filter(Boolean).join('；')
  };
}

// 改了识别字段（或识别字段用到的特征值的条件）：用记录里保存的原始明细重算每条记录的识别值。过渡态、终态两份明细都要算得出，
//   且算出的相同：账单还会以任一种状态再出现，只有一份对得上就会认不出同一笔。算不出、为空、两份不同或重复时拒绝保存，
//   否则旧记录对应不上之后的账单，会漏冲销、重复冲销或重复出账。返回要更新的 [{ id, identityKey, identityLabel }]。
// previous：改之前的 { config, featureFilters }；识别值的取法没有变时不重算（只改判定规则、特征值名称等不受已有记录影响）
function planIdentityUpdates({ records, config, featureFilters = [], previous = null }) {
  const normalized = normalizePendingBillConfig(config);
  if (!normalized || !normalized.identityFields.length || !records.length) return [];
  if (previous && describePendingBillIdentityRule(normalized, featureFilters) === describePendingBillIdentityRule(normalizePendingBillConfig(previous.config), previous.featureFilters)) return [];
  const seen = new Set();
  const failed = [];
  const updates = [];
  records.forEach((record) => {
    const sources = [record.pendingSource, record.finalSource].filter(Boolean);
    const candidates = sources.map((source) => resolveIdentityPartsFromSource(source, normalized, featureFilters));
    const keys = new Set(candidates.map((item) => (item ? buildPendingBillIdentityKey(item) : '')));
    const parts = keys.size === 1 ? candidates[0] : null;
    const identityKey = parts ? buildPendingBillIdentityKey(parts) : '';
    const uniqueKey = JSON.stringify([identityKey, record.merchantId, record.currency]);
    if (!identityKey || seen.has(uniqueKey)) {
      failed.push(record);
      return;
    }
    seen.add(uniqueKey);
    if (identityKey !== record.identityKey) updates.push({ id: record.id, identityKey, identityLabel: buildPendingBillIdentityLabel(parts) });
  });
  if (failed.length) {
    throw new FileValidationError(
      'PENDING_BILL_IDENTITY_CONFLICT',
      `「${PENDING_BILL_LABEL}」：按新的识别字段，已有的 ${failed.length} 笔记录取不到识别值、过渡态与终态的识别值不同或识别值重复（账单日期 `
        + `${listText(uniqueSorted(failed.map((record) => record.billDate)))}），之后无法对应到这些账单，请改选其他识别字段`
    );
  }
  return updates;
}

// listSiblingTemplateIds(templateId)：同一渠道的全部子模板编号；不属于渠道的返回空
function createStatementPendingBills({ getRepository, getTemplateName, listSiblingTemplateIds, createBalanceLookup, appendActivityLogEntry, randomUUID }) {
  // 只算不写：预检与执行同一口径。entries 为逐文件「单一日期文件过滤」之前的条目，keptEntries 为之后的，都带 scope。
  //   处理后一行不剩的生成组：界面导入拒绝；Billflow（有 batchEndDate）只要别的组还有交易就照常继续，
  //   emptiedFileGroups 逐组给出这些组的文件下标，由调用方按无交易处理
  function plan(entries, keptEntries, { batchStartDate = '', batchEndDate = '' } = {}) {
    if (!hasPendingBill(entries)) return null;
    const repository = getRepository();
    // 同一渠道的账单一起生成：没有参与本批的子模板，它的记录也要一起判断
    const siblingTemplateIds = new Map();
    entries.forEach((entry) => {
      const scope = String(entry && entry.scope !== undefined ? entry.scope : '');
      siblingTemplateIds.set(scope, Array.from(new Set((siblingTemplateIds.get(scope) || [])
        .concat(listSiblingTemplateIds(resolvePendingBillTemplateId(entry))))));
    });
    const templateIds = entries.map(resolvePendingBillTemplateId).concat(...siblingTemplateIds.values());
    const result = planPendingBills({
      entries,
      keptEntries,
      records: repository.listByTemplates(templateIds),
      siblingTemplateIds,
      hasBalance: createBalanceLookup(),
      batchStartDate,
      batchEndDate
    });
    const nextEntries = applyPendingBillPlan(keptEntries, result);
    assertDuplicateRowsConsistent(nextEntries);
    const emptied = findEmptiedScopes(entries, nextEntries);
    const scopeCount = new Set(entries.map((entry) => String(entry && entry.scope || ''))).size;
    if (emptied.length && !(batchEndDate && emptied.length < scopeCount)) {
      throw Object.assign(new FileValidationError(
        'PENDING_BILL_NO_ROWS',
        `处理「${PENDING_BILL_LABEL}」后没有需要生成的账单：文件里只有做过的旧日期账单或未计入的取消类账单，未生成账单`,
        { detailLines: [`文件：${emptied.flatMap((item) => item.fileNames).join('、')}`, ...buildNoticeLines(result)] }
      ), { persistedDetailLines: buildLogLines(result) });
    }
    return { entries: nextEntries, plan: { ...result, emptiedFileGroups: emptied.map((item) => item.fileIndexes) } };
  }

  // 生成之前：先写日志（写不进时返回 null，调用方不生成），再写记录。返回撤回函数与提示
  function commit(result, { fileLabel, automation = false } = {}) {
    const { notices, mutations, templateIds } = result;
    const summary = summarizeNotices(notices);
    if (notices.length || result.unmatched.length || result.traces.length) {
      const logged = appendActivityLogEntry({
        level: notices.some((notice) => ATTENTION_KINDS.has(notice.kind)) ? 'warning' : 'info',
        message: `${automation ? 'Billflow 任务：' : ''}生成账单前处理「${PENDING_BILL_LABEL}」，是否生成以随后的记录为准`,
        details: [...(summary ? [summary] : []), ...buildLogLines(result, { fileLabel })]
      });
      if (!logged) return null;
    }
    const repository = getRepository();
    const before = mutations.length
      ? repository.saveBatch(
        mutations.map((record) => ({ ...record, templateName: getTemplateName(record.templateId) || record.templateName || '' })),
        { batchId: randomUUID() }
      )
      : [];
    // 本次没有生成成功：撤回这次写入的记录。撤回失败不掩盖原错误，下次导入会按账单重新推导
    const rollback = () => {
      if (!before.length) return;
      try {
        repository.restore(before);
      } catch (error) {
        appendActivityLogEntry({
          level: 'error',
          message: `生成失败后撤回「${PENDING_BILL_LABEL}」的记录未成功，请在【Pending账单记录】中核对`,
          details: [String(error && error.message || error)]
        });
      }
    };
    try {
      return {
        summary,
        lines: buildNoticeLines(result),
        automation: buildAutomationSummary({ notices, outstanding: repository.listOpen(templateIds), unmatched: result.unmatched }),
        logLines: buildLogLines(result, { fileLabel }),
        rollback
      };
    } catch (error) {
      // 记录已写入、调用方还没有拿到撤回函数
      rollback();
      throw error;
    }
  }

  // 界面导入的结果带上处理说明；失败时撤回记录
  function settle(run, result) {
    if (!run) return result;
    if (!result || result.status === 'error') {
      run.rollback();
      return result;
    }
    if (run.summary) result.message = [result.message, `Pending账单：${run.summary}`].filter(Boolean).join('；');
    if (run.lines.length) result.pendingBillLines = run.lines.slice();
    return result;
  }

  return Object.freeze({ commit, plan, settle });
}

module.exports = {
  PENDING_BILL_ENABLED_OPTION,
  RECORD_STATUS,
  REVIEW_TEXT,
  buildAutomationSummary,
  buildLogLines,
  buildNoticeLines,
  buildPendingBillConfig,
  createStatementPendingBills,
  isPendingBillEnabled,
  planIdentityUpdates
};
