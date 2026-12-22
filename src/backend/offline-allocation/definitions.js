'use strict';

// 线下调拨单制作：列、取值方式与固定选项的唯一定义。口径见 changes/v3.2.33/feat/offline-allocation/spec.md，
//   调拨策略表见 changes/v3.2.34/feat/offline-allocation-strategy/spec.md。
//   20 列表头与 assets/线下调拨单.xlsx 逐字一致（括号为全角），增删列或给某列加固定选项只改这里，界面与保存校验共用。

const MODULE_ID = 'offline-allocation';
const MODULE_NAME = '线下调拨单制作';

const KIND = Object.freeze({ TEXT: 'text', DATE: 'date', AMOUNT: 'amount', CURRENCY: 'currency', ACCOUNT: 'account' });

// key 是库里与渲染端用的稳定标识；required 的列为空时在生成结果里提示（不拦截）；width 取自模板文件。
const FIELDS = Object.freeze([
  { key: 'payment_method', label: '付款方式', kind: KIND.TEXT, width: 9.2, options: Object.freeze(['线下', '线上']), defaultOption: '线下' },
  { key: 'channel_serial_no', label: '渠道流水号', kind: KIND.TEXT, width: 15.7 },
  { key: 'trade_time', label: '交易时间', kind: KIND.DATE, width: 21.7, required: true },
  { key: 'payer_account', label: '付款账户（卡号）', kind: KIND.ACCOUNT, width: 18.7, required: true },
  { key: 'payee_account', label: '收款账户（卡号）', kind: KIND.ACCOUNT, width: 18.5, required: true },
  { key: 'payment_amount', label: '付款金额', kind: KIND.AMOUNT, width: 14.5, required: true },
  { key: 'payment_currency', label: '付款币种', kind: KIND.CURRENCY, width: 13.8, required: true },
  { key: 'receipt_amount', label: '收款金额', kind: KIND.AMOUNT, width: 16.5, required: true },
  { key: 'receipt_currency', label: '收款币种', kind: KIND.CURRENCY, width: 13.5, required: true },
  { key: 'clearing_mode', label: '清算模式', kind: KIND.TEXT, width: 13.5 },
  { key: 'fee_mode', label: '扣费方式', kind: KIND.TEXT, width: 9.2 },
  { key: 'intermediary_bank', label: '中间行', kind: KIND.TEXT, width: 9.2 },
  { key: 'bank_note', label: '银行说明', kind: KIND.TEXT, width: 9.2 },
  { key: 'remark', label: '附言', kind: KIND.TEXT, width: 50.8 },
  { key: 'exchange_channel', label: '换汇渠道', kind: KIND.TEXT, width: 14 },
  { key: 'allocation_business_type', label: '调拨业务类型', kind: KIND.TEXT, width: 24.7 },
  { key: 'business_date', label: '业务日期', kind: KIND.DATE, width: 22.2 },
  { key: 'allocation_mode', label: '调拨模式', kind: KIND.TEXT, width: 31.8 },
  { key: 'is_pobo', label: '是否POBO', kind: KIND.TEXT, width: 19.7 },
  { key: 'pobo_name', label: 'POBO名称', kind: KIND.TEXT, width: 18.3 }
].map((field) => Object.freeze(field)));

const FIELD_KEYS = Object.freeze(FIELDS.map((field) => field.key));
const OUTPUT_HEADERS = Object.freeze(FIELDS.map((field) => field.label));
const FIELD_BY_KEY = new Map(FIELDS.map((field) => [field.key, field]));
const FIELD_INDEX = new Map(FIELDS.map((field, index) => [field.key, index]));

// 映射取值方式。sources：column 为一个列名，logic / concat 为有序列名（logic 的候补也可以是特征值），feature 为特征值 id；
//   value：fixed 为输入的固定值，option 为所选的固定选项。strategy 只用于两个账户列：拿对方账户到模板的调拨策略表里查，没有来源与值。
const MODE = Object.freeze({
  NONE: '', COLUMN: 'column', LOGIC: 'logic', CONCAT: 'concat', FEATURE: 'feature', FIXED: 'fixed', OPTION: 'option', STRATEGY: 'strategy'
});
const MODE_LABELS = Object.freeze({
  [MODE.LOGIC]: '逻辑取值', [MODE.CONCAT]: '需要拼接字段', [MODE.FEATURE]: '字段筛选特征值', [MODE.FIXED]: '固定值', [MODE.STRATEGY]: '取调拨策略表'
});

// 调拨策略表的两列：各对应一个账户列，accountKey 是策略表里的字段名。一侧「取调拨策略表」时用另一侧的账户查。
const STRATEGY_SIDES = Object.freeze([
  Object.freeze({ field: 'payer_account', accountKey: 'payerAccount', name: '付款账户' }),
  Object.freeze({ field: 'payee_account', accountKey: 'payeeAccount', name: '收款账户' })
]);

// 日期里日、月的先后；auto 与 DMY 读法相同（不勾选「存在特殊日期格式」时为 auto）。
const DATE_FORMATS = Object.freeze(['auto', 'DMY', 'MDY']);

const TEMPLATE_NAME_MAX_LENGTH = 60;
const FIXED_VALUE_MAX_LENGTH = 500;

const TEMPLATE_FILE_TYPE = 'offline-allocation-templates';
// 1：v3.2.33，没有调拨策略表；2：v3.2.34 起，每个模板带调拨策略表。
const TEMPLATE_FILE_VERSION = 2;

function defaultMappingOf(field) {
  return field.options
    ? { field: field.key, mode: MODE.OPTION, sources: [], value: field.defaultOption }
    : { field: field.key, mode: MODE.NONE, sources: [], value: '' };
}

function defaultMappings() {
  return FIELDS.map(defaultMappingOf);
}

module.exports = {
  DATE_FORMATS,
  FIELDS,
  FIELD_BY_KEY,
  FIELD_INDEX,
  FIELD_KEYS,
  FIXED_VALUE_MAX_LENGTH,
  KIND,
  MODE,
  MODE_LABELS,
  MODULE_ID,
  MODULE_NAME,
  OUTPUT_HEADERS,
  STRATEGY_SIDES,
  TEMPLATE_FILE_TYPE,
  TEMPLATE_FILE_VERSION,
  TEMPLATE_NAME_MAX_LENGTH,
  defaultMappingOf,
  defaultMappings
};
