'use strict';

// v3.2.35：【Pending账单记录】页的查询、查看、导出与标记已处理（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §4）。
//   记录的写入见 statement-pending-bill.js；这里只读记录，唯一的写入是把未消除的记录标记为已处理。
const { RECORD_STATUS, REVIEW_TEXT } = require('./statement-pending-bill');

const EXPORT_SHEET_NAME = 'Pending账单记录';
const SECTION_LABELS = Object.freeze({ open: '未消除', resolved: '已消除' });
const RESOLUTION_LABELS = Object.freeze({
  cleared: '已消除', reversed: '已冲销', excluded: '未计入账单', handled: '人工处理', void: '已作废'
});
const RESOLUTION_NOTES = Object.freeze({
  cleared: '已变为终态，只消除记录',
  reversed: '已变为终态，已生成反向明细',
  excluded: '出现时已是终态，未计入明细与余额',
  handled: '在记录页标记为已处理',
  void: '重新生成账单日的账单时，文件里没有这一笔'
});
const EXPORT_HEADERS = Object.freeze([
  '账单日期', '账户号', '币种', '收入', '支出', '识别值', '状态', '说明', '过渡态的值', '终态的值', '记录时间', '变更时间', '反向账单日期'
]);

const pad = (value) => String(value).padStart(2, '0');

function localTimeText(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function describeRecord(record) {
  if (record.status === RECORD_STATUS.open) {
    if (record.reviewReason) return { stateKey: 'review', stateText: '需核对', note: REVIEW_TEXT[record.reviewReason] || '与记录不一致' };
    // 终态的状态文字可以是空的（规则选「空值」），按是否已记下终态判断
    return record.finalBatchDate
      ? { stateKey: 'open', stateText: '等待冲销', note: '已变为取消类终态，等之后的账单再生成反向明细' }
      : { stateKey: 'open', stateText: '等待终态', note: '' };
  }
  return {
    stateKey: record.resolution, stateText: RESOLUTION_LABELS[record.resolution] || record.resolution, note: RESOLUTION_NOTES[record.resolution] || ''
  };
}

function toListItem(record) {
  return {
    id: record.id,
    status: record.status,
    resolution: record.resolution,
    billDate: record.billDate,
    merchantId: record.merchantId,
    currency: record.currency,
    creditAmount: record.creditAmount,
    debitAmount: record.debitAmount,
    identityLabel: record.identityLabel,
    pendingStateText: record.pendingStateText,
    finalStateText: record.finalStateText,
    reversalDate: record.reversalDate,
    // 列表所见的版本：【标记已处理】时带回核对
    updatedAt: record.updatedAt,
    recordedAtText: localTimeText(record.recordedAt),
    resolvedAtText: localTimeText(record.resolvedAt),
    ...describeRecord(record)
  };
}

function normalizeQuery(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const date = String(source.date || '').trim();
  return {
    templateId: Number(source.templateId) || 0,
    status: source.status === RECORD_STATUS.resolved ? RECORD_STATUS.resolved : RECORD_STATUS.open,
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '',
    query: String(source.query || '').trim()
  };
}

// 过渡态、终态两份明细的字段各成一列；字段按首次出现的顺序
function buildExportRows(records) {
  const fieldsOf = (key) => Array.from(new Set(records.flatMap((record) => Object.keys(record[key] || {}))));
  const pendingFields = fieldsOf('pendingSource');
  const finalFields = fieldsOf('finalSource');
  const cell = (source, field) => (source && source[field] !== undefined && source[field] !== null ? source[field] : '');
  return [
    [...EXPORT_HEADERS, ...pendingFields.map((field) => `过渡态明细·${field}`), ...finalFields.map((field) => `终态明细·${field}`)],
    ...records.map((record) => {
      const item = toListItem(record);
      return [
        item.billDate, item.merchantId, item.currency, item.creditAmount, item.debitAmount, item.identityLabel, item.stateText, item.note,
        item.pendingStateText, item.finalStateText, item.recordedAtText, item.resolvedAtText, item.reversalDate,
        ...pendingFields.map((field) => cell(record.pendingSource, field)),
        ...finalFields.map((field) => cell(record.finalSource, field))
      ];
    })
  ];
}

// pickSavePath(defaultFileName)：弹出另存对话框，取消返回 ''
function createStatementPendingBillRecords({ getRepository, getTemplateName, pickSavePath, sanitizeFileName, writeWorkbookRows, appendActivityLogEntry }) {
  const failed = (message, errorCode) => ({ status: 'error', message, errorCode });

  return Object.freeze({
    list(payload) {
      const query = normalizeQuery(payload);
      if (!query.templateId) return failed('没有可查询的模板', 'PENDING_BILL_TEMPLATE_MISSING');
      const page = getRepository().listPage({ ...query, offset: payload.offset, limit: payload.limit });
      return { status: 'success', total: page.total, rows: page.rows.map(toListItem) };
    },
    get(payload) {
      const record = getRepository().get(payload && payload.id);
      if (!record) return failed('这条记录已不存在，请刷新后再试', 'PENDING_BILL_RECORD_MISSING');
      return {
        status: 'success',
        record: toListItem(record),
        // 两份明细按原始账单的字段并排展示
        fields: Array.from(new Set([...Object.keys(record.pendingSource || {}), ...Object.keys(record.finalSource || {})])),
        pendingRow: record.pendingSource,
        finalRow: record.finalSource
      };
    },
    async exportRecords(payload) {
      const query = normalizeQuery(payload);
      if (!query.templateId) return failed('没有可导出的模板', 'PENDING_BILL_TEMPLATE_MISSING');
      const label = SECTION_LABELS[query.status];
      const records = getRepository().listAll(query);
      if (!records.length) return failed(`没有可导出的${label}记录`, 'PENDING_BILL_EXPORT_EMPTY');
      const now = new Date();
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const name = [getTemplateName(query.templateId), EXPORT_SHEET_NAME, label, stamp].filter(Boolean).join('_');
      const targetPath = await pickSavePath(sanitizeFileName(`${name}.xlsx`));
      if (!targetPath) return { status: 'cancelled' };
      try {
        writeWorkbookRows({ rows: buildExportRows(records), outputFilePath: targetPath, sheetName: EXPORT_SHEET_NAME });
      } catch (error) {
        return failed(`导出未完成：${String(error && error.message || error)}`, 'PENDING_BILL_EXPORT_FAILED');
      }
      return { status: 'success', filePath: targetPath, rowCount: records.length };
    },
    markHandled(payload) {
      const repository = getRepository();
      const record = repository.get(payload && payload.id);
      if (!record || record.status !== RECORD_STATUS.open) return failed('这条记录已不在「未消除」里，请刷新后再试', 'PENDING_BILL_RECORD_CHANGED');
      // 列表打开期间被另一次导入（如 Billflow 任务）更新过：用户确认的不是现在的内容
      if (String(payload.updatedAt || '') !== String(record.updatedAt || '')) {
        return failed('这条记录在打开列表之后有更新，没有标记；列表已刷新，请核对最新内容后再标记', 'PENDING_BILL_RECORD_CHANGED');
      }
      // 先写日志再改：没有生成账单、只凭人工确认的处理必须留有依据
      const logged = appendActivityLogEntry({
        level: 'info',
        message: '【Pending账单记录】标记已处理',
        details: [
          `模板编号：${record.templateId}`, `记录编号：${record.id}`, `账单日期：${record.billDate}`,
          `处理前：${describeRecord(record).stateText}${record.reviewReason ? `（${REVIEW_TEXT[record.reviewReason] || record.reviewReason}）` : ''}`
        ]
      });
      if (!logged) return failed('处理记录无法写入日志，没有标记；请检查「文档/网银账单生成小助手/logs」能否写入后再试', 'PENDING_BILL_LOG_FAILED');
      if (!repository.markHandled(record.id)) return failed('这条记录已不在「未消除」里，请刷新后再试', 'PENDING_BILL_RECORD_CHANGED');
      return { status: 'success' };
    }
  });
}

module.exports = { EXPORT_HEADERS, createStatementPendingBillRecords };
