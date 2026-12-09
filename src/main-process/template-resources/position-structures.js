'use strict';

// 平盘模板资源的结构定义与结果模板校验（设置 → 模板文件、设置 → 账户管理使用）。
// v3.2.26 平盘后端清空时自 position-reconciliation/{constants,common,readers,excel-io}.js 逐字迁入，口径与错误码不变
// （changes/v3.2.26/feat/position-backend-reset/techdoc.md §二）。

const { BANK_STATEMENT_FIELDS } = require('../../constants/bank-statement-fields');

const AUDIT_HEADERS = Object.freeze(['命中明细', '命中类型', '匹配命中详情']);

// 「平盘银行对账单」结果模板的银行字段（v3.2.22 定版）：对账标识 / 账户 / 币种 / 日期 / 资金性质、借贷金额与手续费、
// 两个卡号、地区。顺序沿用银行对账单 46 列中的先后。
const POSITION_BANK_INTERACTION_FIELD_SET = new Set([
  'BizId', 'BillDate', 'Channel', '地区', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount',
  'ReconciliationId', 'ChannelOrderNo', 'CustomerRef', 'Payee CardNo', 'Drawee CardNo', 'Extra Fee',
  'FundType'
]);
const POSITION_BANK_INTERACTION_FIELDS = Object.freeze(
  BANK_STATEMENT_FIELDS.filter((field) => POSITION_BANK_INTERACTION_FIELD_SET.has(field))
);
const RAW_VERSION_HEADER = '原始版本号';
const RAW_ROW_NUMBER_HEADER = '原始行号';
// 银行行的完整字段：交互字段 + 原始账单版本号 / 行号。
const POSITION_BANK_ROW_FIELDS = Object.freeze([
  ...POSITION_BANK_INTERACTION_FIELDS,
  RAW_VERSION_HEADER,
  RAW_ROW_NUMBER_HEADER
]);
// 结果模板的固定列：审计列 + 银行行字段。
const POSITION_BANK_HEADERS = Object.freeze([...AUDIT_HEADERS, ...POSITION_BANK_ROW_FIELDS]);
const BANK_SHEET_NAME = '渠道对账单';

const SOURCE_TYPES = Object.freeze({
  BANK_ACCOUNT: 'bank-account',
  FUND_TRANSFER: 'fund-transfer',
  TEST_PAYMENT: 'test-payment',
  GATEWAY_INBOUND: 'gateway-inbound',
  GATEWAY_OUTBOUND: 'gateway-outbound'
});

const SOURCE_DEFINITIONS = Object.freeze({
  [SOURCE_TYPES.BANK_ACCOUNT]: Object.freeze({
    sourceName: '清结算银行账户表',
    legacySourceName: '清结算自有账户表',
    linkedName: '清结算银行账户表',
    keyField: null,
    dateField: null,
    headers: Object.freeze([
      '主体', '开户名称', 'PengdingBU', '账户名称', '银行/通道简称', '银行/通道全称',
      '支行简称', '类型', '开户地', '省份', '城市', '币种', '银行账号', '系统账号',
      '关联大账号', '主子账号性质', 'SwiftCode', 'FX属性', '账户性质', 'IBanCode',
      'CodeType', 'CodeNumber', 'BankCode', 'BranchCode', '收款银行地址', '收款人地址',
      '短账号', '基账号', '账户类型', '大额行号', '开户日期', '注销日期', '账户状态',
      '是否参与对账', '备注', '签字人', '操作人', '修改操作人', '创建时间', '最近更新时间'
    ])
  }),
  [SOURCE_TYPES.FUND_TRANSFER]: Object.freeze({
    sourceName: '中台调拨订单表',
    linkedName: '中台调拨平盘对账单',
    keyField: '调拨单号',
    dateField: '交易时间',
    headers: Object.freeze([
      '调拨单号', '调拨状态', '付款方式', '渠道流水号', '交易时间', '付款账户（卡号）',
      '收款账户（卡号）', '付款金额', '付款币种', '收款金额', '收款币种', '清算模式',
      '扣费方式', '中间行', '银行说明', '附言', '换汇渠道', '调拨业务类型', '业务日期',
      '调拨模式', '付款账号', '付款账号性质', '付款渠道', '收款账号', '收款账号性质', '收款渠道'
    ])
  }),
  [SOURCE_TYPES.TEST_PAYMENT]: Object.freeze({
    sourceName: '中台测试付款全量信息表',
    linkedName: '中台测试付款对账单',
    keyField: '付款单号',
    dateField: '创建时间',
    headers: Object.freeze([
      '业务名称', '客户号', '分发单号', '付款单号', '付款状态', '源金额', '源币种',
      '目标金额', '目标币种', '汇率', '付款渠道', '收款卡类型', '收款银行', '收款户名',
      '银行卡号', '代发平台', '贸易类型', '清算号类型', '清算号码', '付款方式', '是否BOC',
      '渠道流水号', '附言', '退票标识', '扣费方式', '中间行', '是否POBO', 'swiftCode',
      '收款地区', '银行流水号', '创建时间', '更新时间'
    ])
  }),
  [SOURCE_TYPES.GATEWAY_INBOUND]: Object.freeze({
    sourceName: '中台网关原始入账订单',
    linkedName: '中台网关入账对账单',
    keyField: 'bizId',
    dateField: 'billDate',
    headers: Object.freeze([
      'bizId', 'batchNo', 'billDate', 'entity', 'business', 'oppBu', 'tradeType', 'reconId',
      'billReconId', 'orderNo', 'channel', 'merchantId', 'currency', 'amount', 'originAmount',
      'fee', 'clientId', 'accId', 'VA', 'fieldId', 'name', 'cardNo', 'tradeSubType',
      'originOutboundNo', 'originOutboundAmount', 'originOutboundCurrency', 'businessDate',
      'realChannel', 'clearingNetwork', 'createTime', 'finishTime', 'created', 'modified',
      'bookDate', 'valueDate', 'accountReference', 'remark', 'measureAmount', 'measureCurrency',
      'exchangeDiff', 'batchSeq'
    ])
  }),
  [SOURCE_TYPES.GATEWAY_OUTBOUND]: Object.freeze({
    sourceName: '中台网关原始出账订单',
    linkedName: '中台网关出账对账单',
    keyField: '业务单号',
    dateField: '账单日期',
    headers: Object.freeze([
      '账单日期', '批次号', '渠道名称', '账户号', '公司主体', '订单创建来源', '业务部门',
      '对手部门', '交易类型', '主对账id', '单据对账id', '业务单号', '币种', '金额',
      '原始币种', '原始金额', '手续费', '原始到账金额', '银行扣款币种', '银行扣款金额',
      '客户编号', '收款人姓名', '收款人卡号', '交易子类型', '退款关联原单号',
      '应结算币种', '应结算金额', '汇兑损益', '业务日期', '真实渠道', '清算网络',
      '对账批次号', '创建时间', '完成时间', '清结算系统创建时间', '清结算系统更新时间'
    ])
  })
});

// 必用列（主键、日期、校验、过滤、派生与逻辑账户）。设置 → 模板文件导入的新结构必须保留且同名；
// 其余列可改名、调序或增减。
const SOURCE_REQUIRED_FIELDS = Object.freeze({
  [SOURCE_TYPES.BANK_ACCOUNT]: Object.freeze([
    '账户状态', '币种', '账户性质', '银行账号', '系统账号'
  ]),
  [SOURCE_TYPES.FUND_TRANSFER]: Object.freeze([
    '调拨单号', '交易时间', '调拨状态', '渠道流水号', '付款币种', '收款币种', '付款金额',
    '收款金额', '换汇渠道', '付款账户（卡号）', '收款账户（卡号）'
  ]),
  [SOURCE_TYPES.TEST_PAYMENT]: Object.freeze([
    '付款单号', '创建时间', '付款状态', '渠道流水号', '源币种', '目标币种', '源金额',
    '目标金额', '付款渠道', '银行流水号'
  ]),
  [SOURCE_TYPES.GATEWAY_INBOUND]: Object.freeze([
    'bizId', 'billDate', 'currency', 'tradeType', 'originOutboundCurrency', 'reconId',
    'merchantId', 'channel'
  ]),
  [SOURCE_TYPES.GATEWAY_OUTBOUND]: Object.freeze([
    '业务单号', '账单日期', '币种', '主对账id', '账户号', '交易类型', '渠道名称', '原始币种',
    '原始金额', '银行扣款币种'
  ])
});

class PositionReconciliationError extends Error {
  constructor(code, message, detailLines = []) {
    super(message);
    this.name = 'PositionReconciliationError';
    this.code = code;
    this.detailLines = Array.isArray(detailLines) ? detailLines : [];
  }
}

function text(value) {
  return value == null ? '' : String(value).trim();
}

function headersEqual(actual, expected) {
  return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function assertHeaderRow(sheet, headers) {
  const actual = [];
  for (let index = 1; index <= headers.length; index += 1) {
    actual.push(text(sheet.getCell(1, index).value));
  }
  if (!headersEqual(actual, headers)) {
    throw new PositionReconciliationError(
      'position-template-header-invalid',
      `模板表头不符合契约：${sheet.name}`,
      [`期望：${headers.join(' / ')}`, `实际：${actual.join(' / ')}`]
    );
  }
}

// 设置 → 模板文件导入预检用：结果模板须含「渠道对账单」且表头与固定列一致。
function validateResultTemplateWorkbook(workbook) {
  const sheet = workbook.getWorksheet(BANK_SHEET_NAME);
  if (!sheet) {
    throw new PositionReconciliationError(
      'position-template-sheet-missing',
      `结果模板缺少 sheet「${BANK_SHEET_NAME}」`
    );
  }
  assertHeaderRow(sheet, POSITION_BANK_HEADERS);
  return sheet;
}

module.exports = {
  AUDIT_HEADERS,
  POSITION_BANK_INTERACTION_FIELDS,
  POSITION_BANK_ROW_FIELDS,
  POSITION_BANK_HEADERS,
  RAW_VERSION_HEADER,
  RAW_ROW_NUMBER_HEADER,
  BANK_SHEET_NAME,
  SOURCE_TYPES,
  SOURCE_DEFINITIONS,
  SOURCE_REQUIRED_FIELDS,
  PositionReconciliationError,
  validateResultTemplateWorkbook
};
