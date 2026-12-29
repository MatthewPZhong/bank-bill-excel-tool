'use strict';

// v3.2.37：【导出模板配置】另存为窗口的默认文件名，网银账单生成、资金对账数据处理、线下调拨单制作共用
//   （口径见 changes/v3.2.37/feat/template-config-data-delete/spec.md §2）。
//   只是默认名：用户可以改名，导入时按文件内容识别，不看文件名，以前导出的文件照常能导入。

const TEMPLATE_CONFIG_MODULES = Object.freeze({
  STATEMENT: '网银账单生成',
  FUND_RECON: '资金对账数据处理',
  OFFLINE_ALLOCATION: '线下调拨单制作'
});

// 2026-12-28_网银账单生成-template.json；日期取本机当天。
function templateConfigFileName(moduleName, date = new Date()) {
  const pad = (value, length) => String(value).padStart(length, '0');
  const day = [pad(date.getFullYear(), 4), pad(date.getMonth() + 1, 2), pad(date.getDate(), 2)].join('-');
  return `${day}_${moduleName}-template.json`;
}

module.exports = { TEMPLATE_CONFIG_MODULES, templateConfigFileName };
