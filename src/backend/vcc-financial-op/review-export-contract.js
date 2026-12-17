'use strict';
const { preflightCalculation, datasetSnapshot } = require('./calculator');
const { getEffectiveRunResult } = require('./result-adjustments');
const { classifyNumericOutput } = require('../xlsx/number-date');
const { assertExcelCellTextLength } = require('../xlsx/excel-text');

function reviewError(code, message, detailLines = []) { return Object.assign(new Error(message), { code, detailLines }); }
const inputChanged = () => reviewError('state-changed', '计算输入已变化，请重新计算或核对后导出');
function validateReviewRequest(request) {
  if (!request || Object.keys(request).some((key) => !['runId', 'expectedResultRevision', 'expectedInputFingerprint', 'includeDifferenceDetails'].includes(key))
      // 「附带差异明细」可省略，省略即不附（v3.2.32）。
      || (Object.hasOwn(request, 'includeDifferenceDetails') && typeof request.includeDifferenceDetails !== 'boolean')
      || !Number.isSafeInteger(request.runId) || request.runId < 1
      || !Number.isSafeInteger(request.expectedResultRevision) || request.expectedResultRevision < 0
      || typeof request.expectedInputFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(request.expectedInputFingerprint)) {
    throw reviewError('vcc-review-request-invalid', '待确认表请求无效，请刷新确认页');
  }
  return Object.freeze({ ...request });
}
// 只核对结果版本和各原表的数据集版本，不统计明细行，供主进程使用：全月明细千万行，逐次统计会卡住界面。
// 原表的导入和删除都在同一事务里更新数据集版本，其他输入变化会删除结果或须先取得 VCC 任务，导出期间不会发生。
function assertReviewCurrent(db, request) {
  validateReviewRequest(request);
  const run = db.prepare('SELECT * FROM vcc_fin_op_runs WHERE id = ?').get(request.runId);
  if (!run || run.status !== 'calculated') throw reviewError('state-changed', '结果已删除或归档，请刷新确认页');
  if (Number(run.result_revision) !== request.expectedResultRevision) throw reviewError('result-revision-changed', '结果已调整，请重新核对后导出');
  if (run.input_fingerprint !== request.expectedInputFingerprint
      || JSON.stringify(datasetSnapshot(db, run.target_month).revisions) !== run.input_revisions_json) throw inputChanged();
  return run;
}
// 全量检查：重新统计全月明细并比对输入指纹，在后台线程的只读事务里执行。
function assertReviewFresh(db, request) {
  const run = assertReviewCurrent(db, request);
  const input = preflightCalculation(db, run.target_month);
  if (!input.ok || input.inputFingerprint !== run.input_fingerprint) throw inputChanged();
  return getEffectiveRunResult(db, request.runId);
}
function textCell(value) {
  const text = String(value ?? ''); assertExcelCellTextLength(text);
  return { t: 'text', v: text, f: '@' };
}
function projectionCell(cell) {
  if (cell.kind !== 'amount' || cell.display === '-') return textCell(cell.display);
  const classified = classifyNumericOutput(cell.value);
  const fraction = cell.value.includes('.') ? cell.value.split('.')[1].length : 0;
  if (classified.outputType !== 'number' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(cell.value)
      || (cell.value.startsWith('-') && Number(cell.value) === 0)) return { ...textCell(cell.display), semantic: cell.value };
  return { t: 'number', v: cell.value, f: `#,##0${fraction ? `.${'0'.repeat(fraction)}` : ''}`, semantic: cell.value };
}
module.exports = { reviewError, validateReviewRequest, assertReviewCurrent, assertReviewFresh, projectionCell, textCell };
