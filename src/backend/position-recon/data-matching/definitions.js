'use strict';

// 平盘对账数据匹配的常量：取值、文案、各表表头与工作表名。口径见 changes/v3.2.36/feat/position-data-matching/spec.md，
//   后来改了的条目见 changes/v3.2.37/feat/position-fee-inclusive-amount/spec.md。
const { STATEMENT_HEADERS } = require('../definitions');
const { BANK_HEADERS, columnsOf } = require('../fund-nature/definitions');
const { SOURCE: GATEWAY } = require('../fund-nature/fund-types');

const FEATURE_ID = 'data-matching';
const FEATURE_NAME = '平盘对账数据匹配';

// 平盘交易对账单 31 列、银行对账单 46 列里用得到的。
const O = columnsOf(STATEMENT_HEADERS, {
  billDate: '账单日期', settleDate: '交割日期', department: '业务部门', channel: '换汇渠道', mainId: '换汇主对账Id', orderNo: '业务订单号',
  sellCurrency: '卖出币种', sellAmount: '卖出金额', buyCurrency: '买入币种', buyAmount: '买入金额', tradeTime: '交易时间', createTime: '创建时间',
  sellValueDate: 'Valuedate(SELL)', buyValueDate: 'Valuedate(BUY)', bizId: 'BizId', originBizId: 'OriginBillBizId'
});
const F = columnsOf(BANK_HEADERS, {
  bizId: 'BizId', billDate: 'BillDate', valueDate: 'ValueDate', currency: 'Currency', reconId: 'ReconciliationId', extraFee: 'Extra Fee', fundType: 'FundType',
  fxChannel: 'fxChannel', fxReconId: 'fxReconId'
});

// 平盘单的两边。卖出对银行流水的 Debit，买入对 Credit。
const SIDES = Object.freeze(['sell', 'buy']);
const SIDE_LABELS = Object.freeze({ sell: '卖出', buy: '买入' });
const otherSide = (side) => (side === 'sell' ? 'buy' : 'sell');

// 分工表「平盘对账方式」：含「逐笔核对」的才核对，其中以「换汇下发」开头的只核对卖出边。
const METHOD_HEADER = '平盘对账方式';
function methodOf(text) {
  const value = String(text ?? '').replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')');
  if (value.includes('逐笔核对')) return { checked: true, sides: value.startsWith('换汇下发') ? Object.freeze(['sell']) : SIDES, reason: '' };
  return { checked: false, sides: Object.freeze([]), reason: value === '' ? '分工表里没有填平盘对账方式' : value.includes('汇总轧差') ? '汇总轧差核对，本期不做' : `平盘对账方式「${text}」认不出` };
}

// 配置里日期可以和平盘单的哪一个比。value：这一边的 Valuedate。
const ORDER_DATES = Object.freeze({ settle: '交割日期', bill: '账单日期', trade: '交易时间', create: '创建时间', value: '该边的 Valuedate' });
const FLOW_DATES = Object.freeze({ bill: 'BillDate', value: 'ValueDate' });
const RELATIONS = Object.freeze({ same: '同一天', late: '晚于等于', early: '早于等于', either: '前后都可以' });
const DIRECTIONS = Object.freeze({ late: '晚于等于优先', early: '早于等于优先', either: '不分先后' });
const RULE_OPERATORS = Object.freeze(['等于', '包含', '包含于']);

const HIT = Object.freeze({ EXACT: 'exact', FUZZY: 'fuzzy', MANUAL: 'manual', NONE: '' });
const HIT_LABELS = Object.freeze({ [HIT.EXACT]: '精准命中', [HIT.FUZZY]: '模糊命中', [HIT.MANUAL]: '人工调整', [HIT.NONE]: '未命中' });
// 命中依据（配对的哪一步）。
const SOURCE = Object.freeze({ PRIOR_MANUAL: 'prior-manual', ORIGIN: 'origin', PRIOR: 'prior', RULE: 'rule', DATE: 'date', MANUAL: 'manual' });
const SOURCE_LABELS = Object.freeze({ [SOURCE.PRIOR_MANUAL]: '沿用以前批次的人工调整', [SOURCE.ORIGIN]: '原主对账ID 相同', [SOURCE.PRIOR]: '沿用以前批次', [SOURCE.RULE]: '字段规则',
  [SOURCE.DATE]: '币种金额与日期', [SOURCE.MANUAL]: '人工调整' });

// 平盘单、流水各归一类（相加等于总行数，spec §4.2、§4.3）。
const KIND = Object.freeze({ MATCHING: 'matching', CHANNEL: 'channel', WRITTEN_OFF: 'written-off', PROCESSED: 'processed', SAME_CURRENCY: 'same-currency', REPEAT: 'repeat',
  PENDING: 'pending', RECEIPT: 'receipt' });
const KIND_LABELS = Object.freeze({ [KIND.MATCHING]: '参与匹配', [KIND.CHANNEL]: '渠道不核对', [KIND.WRITTEN_OFF]: '已销账', [KIND.PROCESSED]: '以前已处理', [KIND.SAME_CURRENCY]: '买卖同币种',
  [KIND.REPEAT]: '重复的行', [KIND.PENDING]: '资金性质待确认', [KIND.RECEIPT]: '换汇下发渠道的收款' });

// 不平的原因，按判断的先后排（spec §4.10）。
const REASON = Object.freeze({
  BIZ_ID: 'biz-id', INVALID: 'invalid', PARTLY: 'partly-written-off', NO_ID: 'no-main-id', DIRECTION: 'direction', FEE_INVALID: 'fee-invalid', TYPE: 'type-direction', MERGED: 'merged-incomplete',
  SPLIT: 'channel-split', GATEWAY: 'gateway-mismatch', AMBIGUOUS: 'gateway-ambiguous', PRIOR: 'prior-batch', REPEAT: 'repeat', RULE: 'rule-failed', DATE: 'date-range', ONE_SIDE: 'one-side', TAKEN: 'taken',
  FEE: 'fee', AMOUNT: 'amount', MANUAL_DIFF: 'manual-diff', MANUAL_ALONE: 'manual-alone', MANUAL_CANCEL: 'manual-cancel', NONE: 'none'
});
const REASON_LABELS = Object.freeze({
  [REASON.BIZ_ID]: 'BizId 为空或重复', [REASON.INVALID]: '币种或金额无效', [REASON.PARTLY]: '同一订单号只销账了一部分', [REASON.NO_ID]: '没有可写的主对账ID', [REASON.DIRECTION]: '借贷方向或币种认不出',
  [REASON.FEE_INVALID]: '手续费认不出', [REASON.TYPE]: 'FundType 与方向相反', [REASON.MERGED]: '同一笔凑不齐', [REASON.SPLIT]: '同一笔分在几个换汇渠道', [REASON.GATEWAY]: '与网关单对不上', [REASON.AMBIGUOUS]: '分不出是哪张网关单的',
  [REASON.PRIOR]: '以前的批次已配', [REASON.REPEAT]: '可能重复', [REASON.RULE]: '字段规则指到的没配成', [REASON.DATE]: '超出日期范围', [REASON.ONE_SIDE]: '只能比一边，分不出是哪张',
  [REASON.TAKEN]: '同金额的已配给别的', [REASON.FEE]: '差的是手续费', [REASON.AMOUNT]: '金额不同', [REASON.MANUAL_DIFF]: '人工归组仍有差额', [REASON.MANUAL_ALONE]: '人工调整后只剩一种数据',
  [REASON.MANUAL_CANCEL]: '人工取消匹配', [REASON.NONE]: '没有对应的'
});

// 网关单的种类（links.kind）。
const GATEWAY_LABELS = Object.freeze({ [GATEWAY.TRANSFER]: '调拨单', [GATEWAY.INBOUND]: '入账订单', [GATEWAY.OUTBOUND]: '出账订单', [GATEWAY.PAYOUT]: '中台出金' });
// 流水没有网关单可以核对的原因（第②步确认时写下，spec I2）。
const UNLINKED = Object.freeze({ ACCOUNT: 'account', SKIPPED: 'skipped', NOT_FOUND: 'not-found', RETYPED: 'retyped', OUTSIDE: 'outside', UNSURE: 'unsure', PLAIN: 'plain' });
const UNLINKED_LABELS = Object.freeze({ [UNLINKED.ACCOUNT]: '按账户判定的，没有网关单', [UNLINKED.SKIPPED]: 'FundType 设为不校验', [UNLINKED.NOT_FOUND]: '没有找到网关单',
  [UNLINKED.RETYPED]: '资金性质由人工改过', [UNLINKED.OUTSIDE]: '银行渠道不归我，第②步没有核对', [UNLINKED.UNSURE]: '分不出是哪张网关单', [UNLINKED.PLAIN]: '网关单两边是同一币种' });

// —— 待确认表与导出 ——

const PENDING_SHEETS = Object.freeze({ CHANNELS: '渠道汇总', PAIRS: '匹配明细', ORDER_GAPS: '平盘单不平', FLOW_GAPS: '银行流水不平', LISTED: '单独列示', ADJUST: '调整匹配结果' });
const CHANNEL_HEADERS = Object.freeze(['换汇渠道', '平盘对账方式', '是否核对', '说明', '边', '币种', '平盘单命中笔数', '平盘单命中金额', '平盘单不平笔数', '平盘单不平金额',
  '银行流水命中行数', '银行流水命中发生额', '银行流水不平行数', '银行流水不平发生额']);
const PAIR_HEADERS = Object.freeze(['换汇渠道', '业务订单号', '平盘单BizId', '边', '币种', '平盘单金额', '银行流水BizId', 'ReconciliationId', '发生额', '含手续费金额', '命中类型', '命中依据', '比较范围',
  '相差天数', '日期明细', '网关单', '同金额多候选', '平盘单原主对账ID', '银行流水原主对账ID', '匹配主对账ID', '说明']);
const ORDER_GAP_HEADERS = Object.freeze(['行标识', '缺哪一边', '原因', '说明', '匹配主对账ID', ...STATEMENT_HEADERS]);
const FLOW_GAP_HEADERS = Object.freeze(['原因', '说明', '网关单', '含手续费金额', ...BANK_HEADERS]);
const LISTED_HEADERS = Object.freeze(['类别', '换汇渠道', '数据类型', 'BizId', '单号', '日期', '边', '币种', '金额', '说明']);
const ADJUST_HEADERS = Object.freeze(['数据类型', 'BizId', '匹配主对账ID', '行标识']);
const DATA_TYPES = Object.freeze({ ORDER: '平盘单', FLOW: '银行流水' });
// 行标识：平盘单在这份结果里的行号，BizId 为空或重复时用它认行。
const rowMark = (seq) => `平盘单#${seq}`;

// 运行结果自己核对不通过（summary.js）时的错误 code，后面接「:」与是哪一项。
const CHECK_FAILED = 'POSITION_MATCH_CHECK_FAILED';

const FLOW_SHEET_NAME = '渠道对账单';
const REPAIR_SHEET_NAME = '订单修复';
const REPAIR_ORDER_HEADERS = Object.freeze(['账单日期', '交割日期', '业务部门', '换汇渠道', '对账方式', '换汇主对账ID', 'BillType', '业务订单号', 'sellCurrency', 'sellAmount', 'buyCurrency', 'buyAmount',
  'OriginBillBizId', 'ReconBillBizId', 'diffCurrency']);
const REPAIR_BILL_TYPE = '平盘交易单';

module.exports = {
  FEATURE_ID, FEATURE_NAME, STATEMENT_HEADERS, BANK_HEADERS, O, F, SIDES, SIDE_LABELS, otherSide, METHOD_HEADER, methodOf, ORDER_DATES, FLOW_DATES, RELATIONS, DIRECTIONS, RULE_OPERATORS,
  HIT, HIT_LABELS, SOURCE, SOURCE_LABELS, KIND, KIND_LABELS, REASON, REASON_LABELS, GATEWAY_LABELS, UNLINKED, UNLINKED_LABELS,
  PENDING_SHEETS, CHANNEL_HEADERS, PAIR_HEADERS, ORDER_GAP_HEADERS, FLOW_GAP_HEADERS, LISTED_HEADERS, ADJUST_HEADERS, DATA_TYPES, rowMark, CHECK_FAILED,
  FLOW_SHEET_NAME, REPAIR_SHEET_NAME, REPAIR_ORDER_HEADERS, REPAIR_BILL_TYPE
};
