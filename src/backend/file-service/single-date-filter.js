'use strict';

// v3.2.26：原始账单预处理「单一日期文件过滤原始账单」
//   （spec：changes/v3.2.26/feat/single-date-statement-filter/spec.md §3）。纯函数，不读写文件与数据库。
// - buildMappedRowsForFile（main.js）在模板开启时给映射结果标上 singleDateFilter = { bankName, usesBalance, droppedRows: [] }；
//   usesBalance 为 false（模板不出余额）时不查余额管理，只看同批文件。
// - scanSingleDateRows 在一次导入的全部文件（大账号分配之后）中，按 文件 + 账户（账户号 + 币种原文）找出旧日期且那天
//   已经做过的源行；dropSingleDateRows 去掉这些源行的全部输出行，并把去掉的明细记在 singleDateFilter.droppedRows。
// - 必须先于「重复账单过滤」执行（spec §3.2），否则同一笔交易可能两边都被去掉。
const path = require('node:path');
const { normalizeCell } = require('./common');
const { isDetailExportAmountRow, isZeroOrBlankAmount, parseDateValue } = require('./normalizers');
const { dropSourceRows } = require('./duplicate-source-rows');

const SINGLE_DATE_FILTER_LABEL = '单一日期文件过滤原始账单';

function fieldIndex(headerRow, field) {
  const index = (Array.isArray(headerRow) ? headerRow : []).findIndex((cell) => normalizeCell(cell) === field);
  return index >= 0 ? index : null;
}

function cellAt(row, index) {
  return index === null ? '' : normalizeCell(row && row[index]);
}

// 与余额生成同一口径（deriveBalanceRecords）：解析后按自然日
function toDateLabel(value) {
  const date = value === '' ? null : parseDateValue(value);
  if (!date) return '';
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 账户按（账户号, 币种）原文比较，与余额管理查找上一日余额的口径一致
function accountKeyOf(merchantId, currency) {
  return JSON.stringify([merchantId, currency]);
}

// v3.2.35：batchOnly 表示只为「存在Pending账单」记去掉的旧日期（按本批最晚日期判断，见 pending-bill-plan.js），不走本模块的逐文件口径
function isSingleDateFilterEnabled(detailRows) {
  return Boolean(detailRows && detailRows.singleDateFilter && typeof detailRows.singleDateFilter === 'object'
    && detailRows.singleDateFilter.batchOnly !== true);
}

function hasSingleDateFilter(entries) {
  return (Array.isArray(entries) ? entries : []).some((entry) => isSingleDateFilterEnabled(entry && entry.detailRows));
}

// 账户、币种或日期读不准的源行（数值单元格超出可精确读取的位数）。没有记下目标字段的长数字不知道写进了哪一列，同样算读不准。
const IDENTITY_FIELDS = new Set(['MerchantId', 'Currency', 'BillDate']);

function unverifiedSourceRows(detailRows) {
  const rowNumbers = new Set();
  (Array.isArray(detailRows && detailRows.issues) ? detailRows.issues : []).forEach((issue) => {
    if (!issue || issue.type !== 'long-number-unverified') return;
    const cells = Array.isArray(issue.cells) ? issue.cells : [];
    const unverified = !cells.length || cells.some((cell) => (
      !cell || !Array.isArray(cell.targetFields) || cell.targetFields.some((field) => IDENTITY_FIELDS.has(normalizeCell(field)))
    ));
    if (unverified) rowNumbers.add(Number(issue.rowNumber));
  });
  return rowNumbers;
}

// 一个文件里会写进明细账单的源行：[{ sourceRowNumber, outputs: [{ accountKey, merchantId, currency, billDate, creditAmount,
//   debitAmount }], untouchable }]。untouchable：有输出行缺日期或账户号，或收支同时有值（生成时须照常报错），不去掉。
//   unverified：账户、币种或日期读不准，或账户、币种读出来与原文不同（rowMetas 的 accountTextChanged，如 00123 读成 123），既不去掉，也不作为“最晚一天”的依据。
function collectSourceRows(detailRows) {
  const rows = Array.isArray(detailRows) ? detailRows : [];
  const metas = Array.isArray(rows.rowMetas) ? rows.rowMetas : [];
  const header = rows[0] || [];
  const creditIndex = fieldIndex(header, 'Credit Amount');
  const debitIndex = fieldIndex(header, 'Debit Amount');
  const merchantIndex = fieldIndex(header, 'MerchantId');
  const currencyIndex = fieldIndex(header, 'Currency');
  const billDateIndex = fieldIndex(header, 'BillDate');
  const unverified = unverifiedSourceRows(rows);
  const bySourceRow = new Map();
  for (let index = 1; index < rows.length; index += 1) {
    const sourceRowNumber = Number(metas[index - 1] && metas[index - 1].sourceRowNumber);
    if (!Number.isInteger(sourceRowNumber)) continue;
    const meta = metas[index - 1];
    const row = rows[index];
    const creditValue = creditIndex === null ? '' : row && row[creditIndex];
    const debitValue = debitIndex === null ? '' : row && row[debitIndex];
    const bothAmounts = creditIndex !== null && debitIndex !== null
      && !isZeroOrBlankAmount(creditValue) && !isZeroOrBlankAmount(debitValue);
    const isDetail = isDetailExportAmountRow(creditValue, debitValue, {
      hasCredit: creditIndex !== null, hasDebit: debitIndex !== null
    });
    if (!isDetail && !bothAmounts) continue;
    let item = bySourceRow.get(sourceRowNumber);
    if (!item) {
      item = { sourceRowNumber, outputs: [], untouchable: false, unverified: unverified.has(sourceRowNumber) };
      bySourceRow.set(sourceRowNumber, item);
    }
    if (Array.isArray(meta.accountTextChanged) && meta.accountTextChanged.length) item.unverified = true;
    const merchantId = cellAt(row, merchantIndex);
    const currency = cellAt(row, currencyIndex);
    const billDate = toDateLabel(cellAt(row, billDateIndex));
    if (bothAmounts || !merchantId || !billDate) {
      item.untouchable = true;
      continue;
    }
    item.outputs.push({
      accountKey: accountKeyOf(merchantId, currency),
      merchantId,
      currency,
      billDate,
      creditAmount: normalizeCell(creditValue),
      debitAmount: normalizeCell(debitValue)
    });
  }
  return Array.from(bySourceRow.values()).sort((left, right) => left.sourceRowNumber - right.sourceRowNumber);
}

function latestDateByAccount(sourceRows) {
  const latest = new Map();
  sourceRows.filter((item) => !item.unverified).forEach((item) => item.outputs.forEach((output) => {
    if (!latest.has(output.accountKey) || output.billDate > latest.get(output.accountKey)) {
      latest.set(output.accountKey, output.billDate);
    }
  }));
  return latest;
}

// entries：[{ filePath, detailRows, scope? }]，顺序即导入文件顺序；scope 为生成组（同一模板或同一渠道），只在组内看其他文件。
// hasBalance({ bankName, merchantId, currency, billDate })：余额管理里是否已有当天余额（自动结转不算）。只在需要时调用。
// 返回 { dropPlan, droppedRows, droppedRowCount, evidencePlan }：dropPlan[fileIndex] 为要去掉的源行号（升序）；droppedRows 每个输出行
//   一项；evidencePlan[fileIndex] 为去掉这些行所依据的同批文件路径（之后只覆盖其中一部分会丢失或重复记账，导入时据此拦下）。
function scanSingleDateRows(entries, { hasBalance } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const dropPlan = list.map(() => []);
  const evidencePlan = list.map(() => []);
  const droppedRows = [];
  if (!hasSingleDateFilter(list)) return { dropPlan, droppedRows, droppedRowCount: 0, evidencePlan };
  const files = list.map((entry) => {
    const sourceRows = collectSourceRows(entry && entry.detailRows);
    return {
      scope: entry && entry.scope !== undefined ? String(entry.scope) : '',
      sourceRows,
      latest: latestDateByAccount(sourceRows)
    };
  });
  // 生成组 + 账户 + 日期 → 以这一天为最晚一天的文件
  const filesByLatestDay = new Map();
  files.forEach((file, fileIndex) => file.latest.forEach((billDate, accountKey) => {
    const key = JSON.stringify([file.scope, accountKey, billDate]);
    if (!filesByLatestDay.has(key)) filesByLatestDay.set(key, new Set());
    filesByLatestDay.get(key).add(fileIndex);
  }));
  const dayKey = (file, output) => JSON.stringify([file.scope, output.accountKey, output.billDate]);
  // 以这一天为最晚一天的同批文件。去掉的行早于本文件的最晚一天，所以都是别的文件
  const sameBatchFiles = (file, output) => filesByLatestDay.get(dayKey(file, output));
  const doneCaches = files.map(() => new Map());
  const isDone = (file, fileIndex, output) => {
    const key = dayKey(file, output);
    if (!doneCaches[fileIndex].has(key)) {
      const { bankName, usesBalance } = list[fileIndex].detailRows.singleDateFilter;
      doneCaches[fileIndex].set(key, Boolean(
        sameBatchFiles(file, output)
        || (usesBalance !== false && typeof hasBalance === 'function' && hasBalance({
          bankName, merchantId: output.merchantId, currency: output.currency, billDate: output.billDate
        }))
      ));
    }
    return doneCaches[fileIndex].get(key);
  };
  // 同组里同一账户同一天只要有一行去不掉，这一天就一行都不去掉：只剩一部分明细会被当成全天的明细，把已有余额改错。
  //   同批有文件以这一天为最晚一天时不受此限（那个文件就是这一天的账单）。去不掉的行会牵连同一行拆出的其他账户，所以反复到不再变化。
  const keptDays = new Set();
  const canDrop = (file, fileIndex, item) => isSingleDateFilterEnabled(list[fileIndex] && list[fileIndex].detailRows)
    && !item.untouchable && !item.unverified && item.outputs.length > 0
    && item.outputs.every((output) => output.billDate < file.latest.get(output.accountKey)
      && isDone(file, fileIndex, output) && !keptDays.has(dayKey(file, output)));
  for (let changed = true; changed;) {
    changed = false;
    files.forEach((file, fileIndex) => file.sourceRows.forEach((item) => {
      if (canDrop(file, fileIndex, item)) return;
      item.outputs.forEach((output) => {
        const key = dayKey(file, output);
        if (filesByLatestDay.has(key) || keptDays.has(key)) return;
        keptDays.add(key);
        changed = true;
      });
    }));
  }
  files.forEach((file, fileIndex) => {
    const evidence = new Set();
    file.sourceRows.forEach((item) => {
      if (!canDrop(file, fileIndex, item)) return;
      dropPlan[fileIndex].push(item.sourceRowNumber);
      item.outputs.forEach((output) => (sameBatchFiles(file, output) || []).forEach((index) => evidence.add(index)));
      item.outputs.forEach((output) => droppedRows.push({
        fileIndex,
        fileName: path.basename(String(list[fileIndex].filePath || '')),
        sourceRowNumber: item.sourceRowNumber,
        merchantId: output.merchantId,
        currency: output.currency,
        billDate: output.billDate,
        creditAmount: output.creditAmount,
        debitAmount: output.debitAmount
      }));
    });
    evidencePlan[fileIndex] = Array.from(evidence)
      .sort((left, right) => left - right)
      .map((index) => String(list[index] && list[index].filePath || ''))
      .filter(Boolean);
  });
  return {
    dropPlan,
    evidencePlan,
    droppedRows,
    droppedRowCount: dropPlan.reduce((sum, rowNumbers) => sum + rowNumbers.length, 0)
  };
}

// 按扫描结果去掉源行；不改原数组，没有要去掉的文件原样返回。
function dropSingleDateRows(entries, scan) {
  const dropPlan = scan && Array.isArray(scan.dropPlan) ? scan.dropPlan : [];
  const droppedRows = scan && Array.isArray(scan.droppedRows) ? scan.droppedRows : [];
  return (Array.isArray(entries) ? entries : []).map((entry, fileIndex) => {
    const rowNumbers = Array.isArray(dropPlan[fileIndex]) ? dropPlan[fileIndex] : [];
    if (!rowNumbers.length || !entry || !Array.isArray(entry.detailRows)) return entry;
    // 跨 Sheet 回填的提示说的是原表的回填，明细去掉后仍要核对（回填错日期正是它被当成旧日期的原因）
    //   这一天由同批别的文件重做时，余额只按那个文件计算，去掉的明细没有计入
    const nextRows = dropSourceRows(entry.detailRows, new Set(rowNumbers), {
      keepIssue: (issue) => String(issue.type || '').startsWith('cross-sheet-backfill'),
      uncounted: SINGLE_DATE_FILTER_LABEL
    });
    const previous = entry.detailRows.singleDateFilter;
    const evidence = scan && Array.isArray(scan.evidencePlan) && Array.isArray(scan.evidencePlan[fileIndex]) ? scan.evidencePlan[fileIndex] : [];
    nextRows.singleDateFilter = {
      ...previous,
      keptInFilePaths: Array.from(new Set([...(Array.isArray(previous.keptInFilePaths) ? previous.keptInFilePaths : []), ...evidence])),
      droppedRows: (Array.isArray(previous.droppedRows) ? previous.droppedRows : []).concat(
        droppedRows.filter((row) => row.fileIndex === fileIndex).map(({ fileIndex: _fileIndex, ...row }) => row)
      )
    };
    return { ...entry, detailRows: nextRows };
  });
}

// 各账户被去掉明细的日期：[{ merchantId, currency, billDate }]（去重）。余额生成据此知道这几天是“已经做过”，不是缺失
//   （statement-generation-business.js deriveBalanceRecords）。合并后的明细行另带 singleDateDroppedDays。
//   settled：「存在Pending账单」已确定不计入的一笔（pending-bill-plan.js），不说明那天做过
function collectSingleDateDroppedDays(entries) {
  const days = new Map();
  (Array.isArray(entries) ? entries : []).forEach((entry) => {
    const detailRows = entry && entry.detailRows;
    if (!detailRows) return;
    const info = detailRows.singleDateFilter;
    [
      ...(info && Array.isArray(info.droppedRows) ? info.droppedRows.filter((row) => !row.settled) : []),
      ...(Array.isArray(detailRows.singleDateDroppedDays) ? detailRows.singleDateDroppedDays : [])
    ].forEach(({ merchantId, currency, billDate }) => {
      days.set(JSON.stringify([merchantId, currency, billDate]), { merchantId, currency, billDate });
    });
  });
  return Array.from(days.values());
}

const dayKeyOf = ({ merchantId, currency, billDate }) => JSON.stringify([merchantId, currency, billDate]);

// 这批文件里留下的、能证明“那天已经做过”的 账户 + 日期：[{ merchantId, currency, billDate }]（去重；读不准的源行不算）。
//   按文件分别统计：源行号只在一个文件内唯一，合并后的明细不再区分文件，别的文件同一行号上读不准的标记会连累这一行。
//   合并结果上记下的 singleDateKeptDays（合并前按文件算好）直接沿用，补录余额后重新生成时用它。
function collectSingleDateKeptDays(entries) {
  const days = new Map();
  const add = ({ merchantId, currency, billDate }) => days.set(dayKeyOf({ merchantId, currency, billDate }), { merchantId, currency, billDate });
  (Array.isArray(entries) ? entries : []).forEach((entry) => {
    const detailRows = entry && entry.detailRows;
    if (!detailRows) return;
    if (Array.isArray(detailRows.singleDateKeptDays)) {
      detailRows.singleDateKeptDays.forEach(add);
      return;
    }
    collectSourceRows(detailRows).filter((item) => !item.unverified).forEach((item) => item.outputs.forEach(add));
  });
  return Array.from(days.values());
}

// 去掉过明细、但依据已经不在的 账户 + 日期：余额管理里没有当天余额（自动结转不算），这批文件里也没有留下当天的明细
function findSingleDateDaysWithoutEvidence(entries, { hasBalance }) {
  const list = Array.isArray(entries) ? entries : [];
  const droppedDays = collectSingleDateDroppedDays(list);
  if (!droppedDays.length) return [];
  const keptDays = new Set(collectSingleDateKeptDays(list).map(dayKeyOf));
  return droppedDays.filter((day) => !keptDays.has(dayKeyOf(day)) && !hasBalance(day));
}

module.exports = {
  SINGLE_DATE_FILTER_LABEL,
  collectSingleDateDroppedDays,
  collectSingleDateKeptDays,
  collectSourceRows,
  dropSingleDateRows,
  findSingleDateDaysWithoutEvidence,
  hasSingleDateFilter,
  isSingleDateFilterEnabled,
  scanSingleDateRows,
  toDateLabel
};
