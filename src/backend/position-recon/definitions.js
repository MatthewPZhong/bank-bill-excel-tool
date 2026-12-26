'use strict';

// 平盘对账数据处理（重做）· 第一阶段「平盘订单销账处理」的常量：各表表头、枚举与工作表名。
// 表头与 assets/平盘对账数据处理/ 下的随包模板逐列一致（单测核对）。口径见
// changes/v3.2.34/feat/position-order-writeoff/spec.md。
const MODULE_ID = 'position-reconciliation-process';
const MODULE_NAME = '平盘对账数据处理';
const FEATURE_NAME = '平盘订单销账处理';

// 平盘订单销账表 24 列；差错中心(平盘交易资金流)导出全量表与它同表头，是处理前的原表。
const WRITEOFF_HEADERS = Object.freeze([
  '业务主键', '账单日期', '订单类型', '资金类型', '处理结果', '对平原因', '销账类型', '差错类型', '订单号', '主对账单号',
  '关联ID', '换汇渠道', '对账方式', '卖出币种', '卖出金额', '买入币种', '买入金额', '订单时间', '核对币种', '关联原单号',
  '销账说明', '最近操作人', '最新操作时间', 'ValueDate'
]);
const STATEMENT_HEADERS = Object.freeze([
  '账单日期', '交割日期', '业务部门', '交易类型', '账单形态', '换汇渠道', '换汇主对账Id', '核对币种', '业务订单号', '卖出币种',
  '卖出金额', '买入币种', '买入金额', '交易时间', '创建时间', '汇率', '关联原始单号', 'Channel(SELL)', 'MerchantId(SELL)',
  'BankRef(SELL)', 'Valuedate(SELL)', 'Channel(BUY)', 'MerchantId(BUY)', 'BankRef(BUY)', 'Valuedate(BUY)', '备注', '扩展信息',
  'BizId', 'OriginBillBizId', '账单状态', '主体'
]);
const REPAIR_HEADERS = Object.freeze([
  '账单日期', '银行/渠道', 'MerchantId', '本地订单号', '关联单号', '原始账单金额', '原始账单币种', '原始账单主对账id',
  'OriginBillSource', '单据子类型', 'DataSource', 'OppBu', 'BillType', 'Reference', 'Type', 'Currency', 'Amount', '买入币种',
  '卖出币种', '买入金额', '卖出金额', 'OriginBillBizId', 'ReconBillBizId', '处理结果', '操作人', '创建时间', '最近更行时间'
]);
// 平盘渠道分工表：只要求含「换汇渠道」与至少一个名称带“分工”的列，其余列随用户表格。有「平盘对账方式」列时另存（「平盘对账数据匹配」要用）。
const ASSIGNMENT_CHANNEL_HEADER = '换汇渠道';
const ASSIGNMENT_METHOD_HEADER = '平盘对账方式';
const ASSIGNMENT_COLUMN_MARK = '分工';
const ASSIGNMENT_TEMPLATE_HEADERS = Object.freeze(['序号', '换汇渠道', '平盘对账方式', '对账难易程度', '备注', '现有分工', '新分工调整']);

const INPUT_KINDS = Object.freeze({ ASSIGNMENT: 'assignment', REPAIR: 'repair', STATEMENT: 'statement', SOURCE: 'source' });
const INPUT_ORDER = Object.freeze([INPUT_KINDS.ASSIGNMENT, INPUT_KINDS.REPAIR, INPUT_KINDS.STATEMENT, INPUT_KINDS.SOURCE]);
const INPUT_LABELS = Object.freeze({
  [INPUT_KINDS.ASSIGNMENT]: '平盘渠道分工表',
  [INPUT_KINDS.REPAIR]: '账单修复表',
  [INPUT_KINDS.STATEMENT]: '平盘交易对账单',
  [INPUT_KINDS.SOURCE]: '差错中心(平盘交易资金流)导出全量表'
});
// 与「平盘资金性质校验」共用的两张（登记在销账这一边）。
const SHARED_INPUT_KINDS = Object.freeze([INPUT_KINDS.ASSIGNMENT, INPUT_KINDS.REPAIR]);
const INPUT_HEADERS = Object.freeze({
  [INPUT_KINDS.REPAIR]: REPAIR_HEADERS,
  [INPUT_KINDS.STATEMENT]: STATEMENT_HEADERS,
  [INPUT_KINDS.SOURCE]: WRITEOFF_HEADERS
});

// 导入查重时按值比较的列：金额列比数值，日期列比时刻；其余各列（单号、业务主键、渠道、文字）按原文字比。
const AMOUNT_HEADERS = Object.freeze(['卖出金额', '买入金额', '汇率', '原始账单金额', 'Amount']);
const DATE_HEADERS = Object.freeze(['账单日期', '交割日期', '订单时间', '交易时间', '创建时间', '最新操作时间', '最近更行时间', 'ValueDate',
  'Valuedate(SELL)', 'Valuedate(BUY)']);

function indexOfHeader(headers, name) {
  const index = headers.indexOf(name);
  if (index < 0) throw new Error(`表头缺少「${name}」`);
  return index;
}
const W = Object.freeze({
  bizKey: indexOfHeader(WRITEOFF_HEADERS, '业务主键'),
  billDate: indexOfHeader(WRITEOFF_HEADERS, '账单日期'),
  orderType: indexOfHeader(WRITEOFF_HEADERS, '订单类型'),
  result: indexOfHeader(WRITEOFF_HEADERS, '处理结果'),
  writeoffType: indexOfHeader(WRITEOFF_HEADERS, '销账类型'),
  orderNo: indexOfHeader(WRITEOFF_HEADERS, '订单号'),
  linkId: indexOfHeader(WRITEOFF_HEADERS, '关联ID'),
  channel: indexOfHeader(WRITEOFF_HEADERS, '换汇渠道'),
  sellCurrency: indexOfHeader(WRITEOFF_HEADERS, '卖出币种'),
  sellAmount: indexOfHeader(WRITEOFF_HEADERS, '卖出金额'),
  buyCurrency: indexOfHeader(WRITEOFF_HEADERS, '买入币种'),
  buyAmount: indexOfHeader(WRITEOFF_HEADERS, '买入金额'),
  originNo: indexOfHeader(WRITEOFF_HEADERS, '关联原单号')
});
const S = Object.freeze({
  channel: indexOfHeader(STATEMENT_HEADERS, '换汇渠道'),
  orderNo: indexOfHeader(STATEMENT_HEADERS, '业务订单号'),
  remark: indexOfHeader(STATEMENT_HEADERS, '备注'),
  extension: indexOfHeader(STATEMENT_HEADERS, '扩展信息'),
  bizId: indexOfHeader(STATEMENT_HEADERS, 'BizId')
});

const RESULT_UNPROCESSED = '未处理';
const ORDER_TYPES = Object.freeze({ TRADE: '平盘交易单', CHANNEL_BILL: '渠道账单' });
const PAIRABLE_ORDER_TYPES = Object.freeze([ORDER_TYPES.TRADE, ORDER_TYPES.CHANNEL_BILL]);
const WRITEOFF_TYPE_OPTIONS = Object.freeze({
  [ORDER_TYPES.TRADE]: Object.freeze(['交易对冲', '其他']),
  [ORDER_TYPES.CHANNEL_BILL]: Object.freeze(['资金关联销账', '其他'])
});
const LINK_ID_FIELDS = Object.freeze(['业务主键', '订单号']);
const RULE_OPERATORS = Object.freeze(['等于', '包含']);

// 带出字段（按订单号 = 业务订单号从平盘交易对账单取）。特征值与自定义规则可选的字段 = 24 列 + 这两个。
const EXTRA_FIELDS = Object.freeze(['备注', '扩展信息']);
const MATCH_FIELDS = Object.freeze([...WRITEOFF_HEADERS, ...EXTRA_FIELDS]);

const HIT = Object.freeze({ PRECISE: 'precise', FUZZY: 'fuzzy', MANUAL: 'manual', NONE: '' });
const HIT_LABELS = Object.freeze({ [HIT.PRECISE]: '精准命中', [HIT.FUZZY]: '模糊命中', [HIT.MANUAL]: '人工调整', [HIT.NONE]: '' });
const HIT_RULE_LABELS = Object.freeze({ origin: '关联原单号', feature: '特征值', custom: '自定义规则', fuzzy: '币种金额轧平' });

// 待确认表
const PENDING_SHEETS = Object.freeze({ PRECISE: '精准命中', FUZZY: '模糊命中', MISSED: '未命中', ADJUST: '调整销账订单' });
// 待确认表「调整销账订单」表头行里、辅助列之后的那一格：这份文件出自哪一次运行。回导时与当前结果核对（spec I29）。
const RUN_MARK_PREFIX = '运行标识：';
const PENDING_AUX_HEADERS = Object.freeze(['命中类型', '命中规则', '配对序号', '备注', '扩展信息', '对账单匹配行数']);
const WRITEOFF_SHEET_NAME = '平盘订单销账表';

// 平盘对账单匹配表 = 平盘交易对账单 31 列 + 以下 8 列。
const MATCHING_SHEET_NAME = '平盘对账单匹配表';
const MATCHING_EXTRA_HEADERS = Object.freeze([
  '对账批次', '销账处理状态', '销账命中类型', '结果确认状态', '修复状态', '修复后主对账ID', '匹配命中类型', '匹配主对账ID'
]);
const MATCHING_DEFAULTS = Object.freeze({ repairStatus: '未修复', repairedMainId: '/', matchHitType: '未命中', matchMainId: '' });
// 销账处理状态。PROCESSED、WRITTEN_OFF 是这次销账命中的（确认前、确认后）；PRIOR 是全量表里「处理结果」本来就不是未处理的，这次不参与。
const PROCESS_STATUS = Object.freeze({ PENDING: '未处理', PROCESSED: '已处理', WRITTEN_OFF: '已销账', PRIOR: '以前已处理' });
const CONFIRM_STATUS = Object.freeze({ UNCONFIRMED: '未确认', CONFIRMED: '已确认' });

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
function batchNo(period, version) { return `${period}v${version}`; }

module.exports = {
  MODULE_ID, MODULE_NAME, FEATURE_NAME,
  WRITEOFF_HEADERS, STATEMENT_HEADERS, REPAIR_HEADERS,
  ASSIGNMENT_CHANNEL_HEADER, ASSIGNMENT_METHOD_HEADER, ASSIGNMENT_COLUMN_MARK, ASSIGNMENT_TEMPLATE_HEADERS,
  INPUT_KINDS, INPUT_ORDER, INPUT_LABELS, SHARED_INPUT_KINDS, INPUT_HEADERS, AMOUNT_HEADERS, DATE_HEADERS, W, S,
  RESULT_UNPROCESSED, ORDER_TYPES, PAIRABLE_ORDER_TYPES, WRITEOFF_TYPE_OPTIONS, LINK_ID_FIELDS, RULE_OPERATORS,
  EXTRA_FIELDS, MATCH_FIELDS, HIT, HIT_LABELS, HIT_RULE_LABELS,
  PENDING_SHEETS, PENDING_AUX_HEADERS, RUN_MARK_PREFIX, WRITEOFF_SHEET_NAME,
  MATCHING_SHEET_NAME, MATCHING_EXTRA_HEADERS, MATCHING_DEFAULTS, PROCESS_STATUS, CONFIRM_STATUS,
  PERIOD_RE, batchNo
};
