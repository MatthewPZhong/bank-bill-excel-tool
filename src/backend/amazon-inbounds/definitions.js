'use strict';

// Amazon Inbounds单管理：三张表的表头与常量。口径见 changes/v3.2.26/feat/amazon-inbounds-management/spec.md。

const RAW_INDEX_HEADER = '0';
const RAW_BUSINESS_HEADERS = Object.freeze([
  'StoreName',
  'Amazon SellerID',
  'StatementNumber',
  'ShipmentNumber',
  '[PayableToMerchant (INR)]',
  'ApprovedBy',
  'Approved_On'
]);
// 原始表模板：首列是来源系统导出的序号列，表头为 0。
const RAW_HEADERS = Object.freeze([RAW_INDEX_HEADER, ...RAW_BUSINESS_HEADERS]);
const LINK_HEADERS = Object.freeze([
  'File Name',
  ...RAW_BUSINESS_HEADERS,
  'Batch #',
  'FX Rate',
  'USD',
  'Seller ID',
  'Ref'
]);
const RESULT_HEADERS = Object.freeze(['payment_id', 'shop/merchant/seller_id', 'amount', 'currency']);
const RESULT_CURRENCY = 'USD';

const RAW_TABLE_NAME = 'Amazon Inbounds单原始表';
const LINK_TABLE_NAME = 'Amazon Inbounds单关联表';
const RESULT_TABLE_NAME = 'Amazon Inbounds单结果表';

const RAW_FILE_STATUS = Object.freeze({ PENDING: 'pending', LINKED: 'linked' });
const RUN_KIND = Object.freeze({ RUN: 'run', REMAKE: 'remake' });
const HISTORY_OPERATION = Object.freeze({
  REMAKE: 'remake',
  LINK_IMPORT_UPDATE: 'link-import-update',
  LINK_IMPORT_DELETE: 'link-import-delete',
  RAW_FILE_DELETE: 'raw-file-delete',
  LINK_DELETE: 'link-delete'
});

// 当天序号（字段 batchNo、列 batch_no）：按制单日期每天从 0001 起编（v3.2.32），是 Ref 与 payment_id 里的 4 位号，也是行的键。
//   v3.2.32 之前制单的行是 6 位全局流水，保留原样（旧写法）。
//   v3.2.33 起关联表的「Batch #」列不再显示它，改为文件后 6 位（取自 Ref，见 values.js 的 displayBatchNumber）；旧写法的行仍显示 6 位流水。
const BATCH_NUMBER_DIGITS = 4;
const BATCH_NUMBER_MAX = 9999;
const LEGACY_BATCH_NUMBER_DIGITS = 6;
// Ref = 制单日期 YYYYMMDD + 4 位当天序号 + "-" + 制单文件名（去扩展名）的后 6 位数字。
const REF_FILE_SUFFIX_DIGITS = 6;
const FX_RATE_MAX_INTEGER_DIGITS = 9;
const FX_RATE_MAX_DECIMALS = 8;
const USD_DECIMALS = 2;

// 原始表单个文件的上限：先按体积和行数挡掉明显不是本模块的文件。
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_DATA_ROWS = 100000;
// 原始表【查看】最多取这么多行；完整内容用【另存为】。
const RAW_PREVIEW_MAX_ROWS = 2000;
// 回导的关联表是整张台账，不受单个原始表的上限约束。v3.2.32 起序号按天编，行数上限不再跟序号的个数挂钩，
//   沿用之前的 999,999 行。
const LINK_MAX_FILE_BYTES = 200 * 1024 * 1024;
const LINK_MAX_DATA_ROWS = 999999;
// 读进来的单元格内容（文本的字符数、数值的原文长度）合计上限。压缩得很小的文件解开后可以很大，文件体积管不到这部分。
//   导出时按同样的口径累计，超过就不出文件（导出的原始表、关联表要能再导入）。
const RAW_MAX_CONTENT_UNITS = 64 * 1024 * 1024;
const LINK_MAX_CONTENT_UNITS = 256 * 1024 * 1024;

// 与关联表模板一致的数字格式。
const NUMBER_FORMATS = Object.freeze({
  amount: '#,##0.00',
  fxRate: '0.00000000',
  approvedOn: '[$-409]yyyy/m/d\\ h:mm\\ AM/PM;@',
  text: '@'
});

module.exports = {
  BATCH_NUMBER_DIGITS,
  BATCH_NUMBER_MAX,
  FX_RATE_MAX_DECIMALS,
  FX_RATE_MAX_INTEGER_DIGITS,
  HISTORY_OPERATION,
  LEGACY_BATCH_NUMBER_DIGITS,
  LINK_HEADERS,
  LINK_MAX_CONTENT_UNITS,
  LINK_MAX_DATA_ROWS,
  LINK_MAX_FILE_BYTES,
  LINK_TABLE_NAME,
  MAX_DATA_ROWS,
  MAX_FILE_BYTES,
  RAW_MAX_CONTENT_UNITS,
  RAW_PREVIEW_MAX_ROWS,
  NUMBER_FORMATS,
  RAW_BUSINESS_HEADERS,
  RAW_FILE_STATUS,
  RAW_HEADERS,
  RAW_INDEX_HEADER,
  RAW_TABLE_NAME,
  REF_FILE_SUFFIX_DIGITS,
  RESULT_CURRENCY,
  RESULT_HEADERS,
  RESULT_TABLE_NAME,
  RUN_KIND,
  USD_DECIMALS
};
