'use strict';

// 业务OP校验：表头、结果列与原因码。口径沿用 v3.2.7 区间核对（净额版），见
// changes/v3.2.30/feat/biz-op-check/spec.md §6 D1。流水 28 列由 vcc-op-calc-db/columns.js 持有。
const { FLOW_HEADERS } = require('../vcc-op-calc-db/columns');

const MODULE_ID = 'biz-op-check';
const MODULE_NAME = '业务OP校验';

const OP_HEADERS = Object.freeze(['Billdate', '业务方', '客户编号', '主体', '账户号', '账户类型', '币种', '期初余额',
  '发生额', '发生额（入）', '发生额（出）', '期末余额', '期末可用余额', '期末冻结余额', '最近更新时间', '通道', 'ppCardId',
  '银行卡号', '扩展信息', '账户状态', 'BizId', '清结算系统创建时间', '清结算系统更新时间']);

const RESULT_HEADERS = Object.freeze(['业务方', '主体', '客户编号', '账户号', '账户类型', '币种', '起始日期', '起始期末余额',
  '终止日期', '终止期末余额', '流水入账合计', '流水出账合计', '合计流水发生额', '终止期末－合计流水', '核对差额',
  '账户之于起始/终止日期', '同账户号多个OP', '核对结论', '异常说明']);
// 结果列中的金额列（0 起下标）：能无损写成 Excel 数值时写数值，否则写文本。
const RESULT_AMOUNT_COLUMNS = Object.freeze([7, 9, 10, 11, 12, 13, 14]);

// 顺序即「异常说明」中原因的排列顺序；位序号用于结果文件的原因位图。
const REASONS = Object.freeze([
  ['AMOUNT_MISMATCH', '金额不平'], ['MISSING_BOTH_OP', '两端缺OP'], ['MISSING_START_OP', '缺起始OP'],
  ['MISSING_END_OP', '缺终止OP'], ['START_BALANCE_CONFLICT', '起始余额冲突'], ['END_BALANCE_CONFLICT', '终止余额冲突'],
  ['MULTIPLE_OP', '多个OP'], ['DESCRIPTION_CHANGED', '描述字段变化'],
  ['START_DESCRIPTION_CONFLICT', '起始描述冲突'], ['END_DESCRIPTION_CONFLICT', '终止描述冲突']
].map((pair) => Object.freeze(pair)));
const DESCRIPTION_FIELDS = Object.freeze(['entity', 'customer_no', 'account_type']);
const TOLERANCE = '0.01';

const KIND_LABELS = Object.freeze({ OP: 'OP', FLOW: '流水' });

module.exports = { MODULE_ID, MODULE_NAME, OP_HEADERS, FLOW_HEADERS, RESULT_HEADERS, RESULT_AMOUNT_COLUMNS,
  REASONS, DESCRIPTION_FIELDS, TOLERANCE, KIND_LABELS };
