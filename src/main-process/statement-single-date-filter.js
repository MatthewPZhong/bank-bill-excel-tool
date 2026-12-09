'use strict';

// v3.2.26：原始账单预处理「单一日期文件过滤原始账单」的余额查询与提示
//   （spec：changes/v3.2.26/feat/single-date-statement-filter/spec.md §3.3、§3.4）。规则见 file-service/single-date-filter.js。
const path = require('node:path');
const { isCarryForwardSeedRecord, readBalanceSeedRecords } = require('../backend/balance-seed-store');
const { formatLoggedCurrency, formatRowRanges, maskAccountNumber } = require('./statement-duplicate-review');

// 最多逐条列出的明细数：弹窗 30（系统弹窗太长会看不到按钮，与余额校验弹窗一致），日志 200；超出时另给按文件压缩的完整行号
const SINGLE_DATE_NOTICE_LINE_LIMIT = 30;
const SINGLE_DATE_LOG_LINE_LIMIT = 200;
// 完整行号清单每段的长度：自动化日志一行超过 4000 字会被截断，行号不连续时一份文件的清单可能更长，分段写
const ROW_RANGE_CHUNK_LENGTH = 900;
// 弹窗里的完整行号最多写几段、每段多长；更长时指到活动日志
const NOTICE_ROW_RANGE_LINE_LIMIT = 10;
const NOTICE_ROW_RANGE_CHUNK_LENGTH = 120;

// 余额管理里是否已有某账户某天的余额。自动结转的记录表示那天没有交易，不算。每家银行的文件只读一次。
function createBalanceDayLookup(storageRoot) {
  const recordsByBank = new Map();
  return ({ bankName, merchantId, currency, billDate }) => {
    if (!recordsByBank.has(bankName)) {
      recordsByBank.set(bankName, new Set(
        readBalanceSeedRecords(storageRoot, bankName)
          .filter((record) => !isCarryForwardSeedRecord(record))
          .map((record) => JSON.stringify([record.merchantId, record.currency, record.billDate]))
      ));
    }
    return recordsByBank.get(bankName).has(JSON.stringify([merchantId, currency, billDate]));
  };
}

// 各文件去掉的明细（每个输出行一项），带文件序号与文件名
function collectSingleDateDroppedRows(fileEntries) {
  const rows = [];
  (Array.isArray(fileEntries) ? fileEntries : []).forEach((entry, fileIndex) => {
    const info = entry && entry.detailRows && entry.detailRows.singleDateFilter;
    (info && Array.isArray(info.droppedRows) ? info.droppedRows : []).forEach((row) => {
      rows.push({ ...row, fileIndex, templateId: Number(entry.matchedTemplateId || 0), fileName: row.fileName || path.basename(String(entry.filePath || '')) });
    });
  });
  return rows;
}

// 按源行计数：拆分出的多行算一行
function countSingleDateDroppedRows(fileEntries) {
  return new Set(collectSingleDateDroppedRows(fileEntries).map((row) => `${row.fileIndex}:${row.sourceRowNumber}`)).size;
}

function describeAmount(row) {
  return [row.creditAmount ? `收入 ${row.creditAmount}` : '', row.debitAmount ? `支出 ${row.debitAmount}` : '']
    .filter(Boolean).join('，');
}

// 「2-4、7、9」按长度分段，不在一个区间中间断开
function chunkRanges(text, maxLength) {
  const chunks = [];
  text.split('、').forEach((range) => {
    const last = chunks.length - 1;
    if (last >= 0 && chunks[last].length + range.length + 1 <= maxLength) chunks[last] += `、${range}`;
    else chunks.push(range);
  });
  return chunks;
}

function rowRangeLines(rows, label, chunkLength) {
  const byFile = new Map();
  rows.forEach((row) => {
    if (!byFile.has(row.fileIndex)) byFile.set(row.fileIndex, { row, rowNumbers: new Set() });
    byFile.get(row.fileIndex).rowNumbers.add(row.sourceRowNumber);
  });
  return Array.from(byFile.values()).flatMap((file) => {
    const rowNumbers = Array.from(file.rowNumbers).sort((left, right) => left - right);
    const chunks = chunkRanges(formatRowRanges(rowNumbers), chunkLength);
    return chunks.map((chunk, index) => (
      `${label(file.row)}：第 ${chunk} 行（共 ${rowNumbers.length} 行${chunks.length > 1 ? `，第 ${index + 1}/${chunks.length} 段` : ''}）`
    ));
  });
}

function withOverflow(rows, lines, label, { chunkLength, lineLimit = Infinity }) {
  if (rows.length <= lines.length) return lines;
  const rangeLines = rowRangeLines(rows, label, chunkLength);
  return lines.concat(
    `……共 ${rows.length} 条，其余未逐条列出。去掉的全部行号：`,
    rangeLines.slice(0, lineLimit),
    rangeLines.length > lineLimit ? ['……行号较多，其余见活动日志'] : []
  );
}

// 弹窗：写原文件名、完整账户号与金额，供核对
function buildSingleDateNoticeLines(fileEntries) {
  const rows = collectSingleDateDroppedRows(fileEntries);
  const lines = rows.slice(0, SINGLE_DATE_NOTICE_LINE_LIMIT).map((row) => [
    `${row.fileName} 第 ${row.sourceRowNumber} 行`,
    `账户：${row.merchantId}${row.currency ? `（${row.currency}）` : ''}`,
    `日期：${row.billDate}`,
    describeAmount(row)
  ].filter(Boolean).join('，'));
  return withOverflow(rows, lines, (row) => row.fileName, {
    chunkLength: NOTICE_ROW_RANGE_CHUNK_LENGTH, lineLimit: NOTICE_ROW_RANGE_LINE_LIMIT
  });
}

// 活动日志与 Billflow 任务记录：不写文件名与金额，账户号只留末 4 位。fileLabel：Billflow 任务里可能另有余额文件，序号只数明细文件，
//   写成「第 N 个明细文件」。每行都写明这个文件用的模板编号（指定模板导入的条目没有，用 templateId）。
function buildSingleDateLogLines(fileEntries, { fileLabel = '文件', templateId = 0 } = {}) {
  const rows = collectSingleDateDroppedRows(fileEntries);
  const fileText = (row) => {
    const id = row.templateId || Number(templateId || 0);
    return `第 ${row.fileIndex + 1} 个${fileLabel}${id > 0 ? `（模板编号 ${id}）` : ''}`;
  };
  const lines = rows.slice(0, SINGLE_DATE_LOG_LINE_LIMIT).map((row) => {
    const currency = formatLoggedCurrency(row.currency);
    return `${fileText(row)} 第 ${row.sourceRowNumber} 行，账户号：${maskAccountNumber(row.merchantId)}`
      + `${currency ? `（${currency}）` : ''}，日期：${row.billDate}`;
  });
  return withOverflow(rows, lines, fileText, { chunkLength: ROW_RANGE_CHUNK_LENGTH });
}

module.exports = {
  buildSingleDateLogLines,
  buildSingleDateNoticeLines,
  countSingleDateDroppedRows,
  createBalanceDayLookup
};
