'use strict';

// 平盘资金性质校验的常量：各表表头、取值与工作表名。口径见 changes/v3.2.36/feat/position-fund-nature-check/spec.md，
//   后来改了的条目见 changes/v3.2.37/feat/position-fee-inclusive-amount/spec.md。
// 表头与 assets/平盘对账数据处理/ 下的随包模板逐列一致（单测核对）；银行对账单 46 列取 constants/bank-statement-fields.js。
const { BANK_STATEMENT_FIELDS } = require('../../../constants/bank-statement-fields');
const { INPUT_KINDS: SHARED_KINDS, INPUT_LABELS: SHARED_LABELS, REPAIR_HEADERS } = require('../definitions');

const FEATURE_ID = 'fund-nature';
const FEATURE_NAME = '平盘资金性质校验';

const BANK_HEADERS = BANK_STATEMENT_FIELDS;
const TRANSFER_HEADERS = Object.freeze([
  '账期日期', '批次号', '账单文件ID', '付款银行', '付款账号', '付款账户名', '收款银行', '收款账号', '收款账户名', '业务部门', '主对账Id',
  '订单号', '付款币种', '付款金额', '手续费', '收款币种', '收款金额', '创建时间', '完成时间', '清结算系统创建时间', '清结算系统更新时间'
]);
const MAPPING_HEADERS = Object.freeze([
  '主体', '业务侧渠道名', '业务侧book值', '映射换汇渠道', '状态', '清结算渠道名', '开户地', '城市', '映射类型', '备注', '操作人', '修改操作人',
  'created', 'modified'
]);
const INBOUND_HEADERS = Object.freeze([
  'bizId', 'batchNo', 'billDate', 'entity', 'business', 'oppBu', 'tradeType', 'reconId', 'billReconId', 'orderNo', 'channel', 'merchantId',
  'currency', 'amount', 'originAmount', 'fee', 'clientId', 'accId', 'VA', 'fileId', 'name', 'cardNo', 'tradeSubType', 'originOutboundNo',
  'originOutboundAmount', 'originOutboundCurrency', 'businessDate', 'realChannel', 'clearingNetwork', 'createTime', 'finishTime', 'created',
  'modified', 'bookDate', 'valueDate', 'accountReference', 'remark', 'measureAmount', 'measureCurrency', 'exchangeDiff', 'batchSeq'
]);
const OUTBOUND_HEADERS = Object.freeze([
  '账单日期', '批次号', '渠道名称', '账户号', '公司主体', '订单创建来源', '业务部门', '对手部门', '交易类型', '主对账id', '单据对账id', '业务单号',
  '币种', '金额', '原始币种', '原始金额', '手续费', '原始到账金额', '银行扣款币种', '银行扣款金额', '客户编号', '收款人姓名', '收款人卡号',
  '交易子类型', '退款关联原单号', '应结算币种', '应结算金额', '汇兑损益', '业务日期', '真实渠道', '清算网络', '对账批次号', '文件ID', '创建时间',
  '完成时间', '清结算系统创建时间', '清结算系统更新时间'
]);
const PAYOUT_HEADERS = Object.freeze([
  '业务名称', '客户号', '分发单号', '付款单号', '付款状态', '源金额', '源币种', '目标金额', '目标币种', '汇率', '付款渠道', '收款卡类型', '收款银行',
  '收款户名', '银行卡号', '代发平台', '贸易类型', '清算号类型', '清算号码', '付款方式', '是否BOC', '渠道流水号', '附言', '退票标识', '扣费方式',
  '中间行', '是否POBO', 'swiftCode', '收款地区', '银行流水号', '创建时间', '更新时间'
]);

// 本功能自己的输入；平盘渠道分工表、账单修复表登记在销账那一边，两个功能共用。
const INPUT_KINDS = Object.freeze({
  ASSIGNMENT: SHARED_KINDS.ASSIGNMENT, REPAIR: SHARED_KINDS.REPAIR,
  MAPPING: 'mapping', BANK: 'bank', TRANSFER: 'transfer', INBOUND: 'inbound', OUTBOUND: 'outbound', PAYOUT: 'payout', BUYER: 'buyer'
});
const OWN_KINDS = Object.freeze([INPUT_KINDS.MAPPING, INPUT_KINDS.BANK, INPUT_KINDS.TRANSFER, INPUT_KINDS.INBOUND, INPUT_KINDS.OUTBOUND,
  INPUT_KINDS.PAYOUT, INPUT_KINDS.BUYER]);
const REQUIRED_KINDS = Object.freeze([INPUT_KINDS.ASSIGNMENT, INPUT_KINDS.REPAIR, INPUT_KINDS.MAPPING, INPUT_KINDS.BANK, INPUT_KINDS.TRANSFER]);
const INPUT_ORDER = Object.freeze([...REQUIRED_KINDS, INPUT_KINDS.INBOUND, INPUT_KINDS.OUTBOUND, INPUT_KINDS.PAYOUT, INPUT_KINDS.BUYER]);
const INPUT_LABELS = Object.freeze({
  [INPUT_KINDS.ASSIGNMENT]: SHARED_LABELS[SHARED_KINDS.ASSIGNMENT],
  [INPUT_KINDS.REPAIR]: SHARED_LABELS[SHARED_KINDS.REPAIR],
  [INPUT_KINDS.MAPPING]: '换汇渠道映射配置',
  [INPUT_KINDS.BANK]: '银行对账单',
  [INPUT_KINDS.TRANSFER]: '网关原始调拨订单',
  [INPUT_KINDS.INBOUND]: '网关原始入账订单',
  [INPUT_KINDS.OUTBOUND]: '网关原始出账订单',
  [INPUT_KINDS.PAYOUT]: '中台出金全量信息表',
  [INPUT_KINDS.BUYER]: '买入方银行对账单'
});
const INPUT_HEADERS = Object.freeze({
  [INPUT_KINDS.MAPPING]: MAPPING_HEADERS, [INPUT_KINDS.BANK]: BANK_HEADERS, [INPUT_KINDS.BUYER]: BANK_HEADERS,
  [INPUT_KINDS.TRANSFER]: TRANSFER_HEADERS, [INPUT_KINDS.INBOUND]: INBOUND_HEADERS, [INPUT_KINDS.OUTBOUND]: OUTBOUND_HEADERS,
  [INPUT_KINDS.PAYOUT]: PAYOUT_HEADERS
});

// 查重时按值比较的列：金额列比数值，日期列比时刻；其余各列按原文字比（见 cells.js sameDataValue）。
const AMOUNT_HEADERS = Object.freeze([
  'Credit Amount', 'Debit Amount', 'Extra Fee', 'Recon Amount', 'buyAmount', 'sellAmount',
  '付款金额', '收款金额', '手续费', 'amount', 'originAmount', 'fee', 'originOutboundAmount', 'measureAmount', 'exchangeDiff',
  '金额', '原始金额', '原始到账金额', '银行扣款金额', '应结算金额', '汇兑损益', '源金额', '目标金额', '汇率'
]);
const DATE_HEADERS = Object.freeze([
  'BillDate', 'ValueDate', '最近修改时间', '账期日期', '创建时间', '完成时间', '清结算系统创建时间', '清结算系统更新时间', '更新时间',
  'created', 'modified', 'billDate', 'businessDate', 'createTime', 'finishTime', 'bookDate', 'valueDate', '账单日期', '业务日期'
]);

function columnsOf(headers, names) {
  return Object.freeze(Object.fromEntries(Object.entries(names).map(([key, name]) => {
    const index = headers.indexOf(name);
    if (index < 0) throw new Error(`表头缺少「${name}」`);
    return [key, index];
  })));
}
const B = columnsOf(BANK_HEADERS, {
  bizId: 'BizId', billDate: 'BillDate', valueDate: 'ValueDate', channel: 'Channel', region: '地区', merchantId: 'MerchantId', currency: 'Currency',
  credit: 'Credit Amount', debit: 'Debit Amount', reconId: 'ReconciliationId', orderNo: 'ChannelOrderNo', customerRef: 'CustomerRef', mergeStatus: '合并状态',
  payeeCard: 'Payee CardNo', draweeCard: 'Drawee CardNo', extraFee: 'Extra Fee', fundType: 'FundType', fxChannel: 'fxChannel'
});
const T = columnsOf(TRANSFER_HEADERS, {
  fileId: '账单文件ID', payBank: '付款银行', payName: '付款账户名', recvBank: '收款银行', recvName: '收款账户名', mainId: '主对账Id', orderNo: '订单号',
  outCurrency: '付款币种', outAmount: '付款金额', inCurrency: '收款币种', inAmount: '收款金额', systemCreated: '清结算系统创建时间', systemUpdated: '清结算系统更新时间'
});
const M = columnsOf(MAPPING_HEADERS, { fxChannel: '映射换汇渠道', status: '状态', bank: '清结算渠道名', region: '开户地', type: '映射类型' });
const R = columnsOf(REPAIR_HEADERS, {
  orderNo: '本地订单号', source: 'OriginBillSource', type: 'Type', reference: 'Reference', currency: 'Currency', amount: 'Amount',
  originBizId: 'OriginBillBizId', reconBizId: 'ReconBillBizId', result: '处理结果'
});
const IN = columnsOf(INBOUND_HEADERS, { tradeType: 'tradeType', reconId: 'reconId', orderNo: 'orderNo', merchantId: 'merchantId', currency: 'currency', amount: 'amount',
  originCurrency: 'originOutboundCurrency', originAmount: 'originOutboundAmount' });
const OUT = columnsOf(OUTBOUND_HEADERS, {
  merchantId: '账户号', tradeType: '交易类型', reconId: '主对账id', orderNo: '业务单号', currency: '币种', amount: '金额', originCurrency: '原始币种', originAmount: '原始金额',
  debitCurrency: '银行扣款币种', debitAmount: '银行扣款金额', settleCurrency: '应结算币种', exchangeDiff: '汇兑损益'
});
const P = columnsOf(PAYOUT_HEADERS, { orderNo: '付款单号', status: '付款状态', sourceCurrency: '源币种', sourceAmount: '源金额', targetCurrency: '目标币种', targetAmount: '目标金额',
  reconId: '渠道流水号' });
const MERGED_MARK = '已合并';

const MAPPING_TYPE_SETTLEMENT = '清结算渠道映射';
const MAPPING_ENABLED = '启用';
const REPAIR_DONE = '修复成功';
const PAYOUT_PAID = '付款成功';
const ACCOUNT_NORMAL = '正常';
const ACCOUNT_OWN = '自有';

// 我的范围内每行流水的去向（相加等于总行数）。
const OUTCOME = Object.freeze({ VERIFIED: 'verified', CHANGED: 'changed', INITIATOR: 'initiator', PENDING: 'pending', MISSED: 'missed', NONE: 'none' });
const OUTCOME_LABELS = Object.freeze({
  [OUTCOME.VERIFIED]: '已核对', [OUTCOME.CHANGED]: '已改', [OUTCOME.INITIATOR]: '由发起方回填', [OUTCOME.PENDING]: '待确认',
  [OUTCOME.MISSED]: '未命中', [OUTCOME.NONE]: '不判定'
});

const PENDING_SHEETS = Object.freeze({
  PENDING: '待确认', CHANGED: '改动明细', MISSED: '未命中', INITIATOR: '由发起方回填', MISSING: '缺买入方流水', TRANSFERS: '调拨平盘对账单',
  CHANNELS: '渠道映射', ADJUST: '调整资金性质'
});
// 前四张与「调整资金性质」共用的布局：下面 5 列在前，再接 46 列。
const DETAIL_LEAD_HEADERS = Object.freeze(['处理方式', '原因', '判定依据', '建议FundType', '建议换汇渠道']);
const DETAIL_HEADERS = Object.freeze([...DETAIL_LEAD_HEADERS, ...BANK_HEADERS]);
const RESULT_LEAD_HEADERS = Object.freeze(['命中明细', '判定依据']);
const RESULT_SHEET_NAME = '渠道对账单';
const UNRESOLVED_SHEET_NAME = '未处理清单';
const TRANSFER_EXTRA_HEADERS = Object.freeze(['出-Reference', '入-Reference', '清结算付款银行', '清结算收款银行', '说明']);
const MISSING_HEADERS = Object.freeze(['清结算收款银行', '情况', '订单号', '收款币种', '收款金额', '入-Reference', '主对账Id', '清结算付款银行', '说明']);
const CHANNEL_HEADERS = Object.freeze(['清结算渠道', '换汇渠道', '归属', '银行对账单行数', '说明']);
const ADJUST_ACTIONS = Object.freeze({ SET: '', KEEP: '保持原值', INITIATOR: '由发起方回填' });

module.exports = {
  FEATURE_ID, FEATURE_NAME,
  BANK_HEADERS, TRANSFER_HEADERS, MAPPING_HEADERS, INBOUND_HEADERS, OUTBOUND_HEADERS, PAYOUT_HEADERS,
  INPUT_KINDS, OWN_KINDS, REQUIRED_KINDS, INPUT_ORDER, INPUT_LABELS, INPUT_HEADERS, AMOUNT_HEADERS, DATE_HEADERS,
  columnsOf, B, T, M, R, IN, OUT, P, MERGED_MARK,
  MAPPING_TYPE_SETTLEMENT, MAPPING_ENABLED, REPAIR_DONE, PAYOUT_PAID, ACCOUNT_NORMAL, ACCOUNT_OWN,
  OUTCOME, OUTCOME_LABELS,
  PENDING_SHEETS, DETAIL_LEAD_HEADERS, DETAIL_HEADERS, RESULT_LEAD_HEADERS, RESULT_SHEET_NAME, UNRESOLVED_SHEET_NAME, TRANSFER_EXTRA_HEADERS,
  MISSING_HEADERS, CHANNEL_HEADERS, ADJUST_ACTIONS
};
