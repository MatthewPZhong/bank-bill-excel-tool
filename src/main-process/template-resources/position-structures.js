'use strict';

// 清结算银行账户表的结构定义（设置 → 模板文件、设置 → 账户管理使用），以及表头读取共用的错误类型。
// v3.2.26 平盘后端清空时自 position-reconciliation/{constants,common,readers,excel-io}.js 逐字迁入，口径与错误码不变
// （changes/v3.2.26/feat/position-backend-reset/techdoc.md §二）。
// v3.2.32 平盘专用模板换成重做用的新一批后，平盘结果模板与另外 4 张来源表的定义随旧模板删除，只留账户表
// （changes/v3.2.32/feat/position-redo-ui-templates/spec.md）。

const SOURCE_TYPES = Object.freeze({
  BANK_ACCOUNT: 'bank-account'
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
  })
});

// 必用列（主键、校验、过滤与逻辑账户）。设置 → 模板文件导入的新结构必须保留且同名；其余列可改名、调序或增减。
const SOURCE_REQUIRED_FIELDS = Object.freeze({
  [SOURCE_TYPES.BANK_ACCOUNT]: Object.freeze([
    '账户状态', '币种', '账户性质', '银行账号', '系统账号'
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

module.exports = {
  SOURCE_TYPES,
  SOURCE_DEFINITIONS,
  SOURCE_REQUIRED_FIELDS,
  PositionReconciliationError
};
