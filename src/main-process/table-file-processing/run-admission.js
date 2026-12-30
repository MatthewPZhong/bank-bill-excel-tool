'use strict';

const { hasQualifiedTableFileProfile } = require('../execution-descriptors/memory-profiles');
const { tableFileThreadBudget } = require('../execution-descriptors/table-file-memory-profiles');
const { createThreadBudgetAdmission } = require('../thread-budget-admission');

// 表格文件数据处理按可用内存选线程数；申请、等待与归还见 thread-budget-admission.js。
function createTableFileRunAdmission({ governor, isActionQualified = hasQualifiedTableFileProfile, ...timing }) {
  return createThreadBudgetAdmission({
    ...timing, governor, isActionQualified, ownerKey: 'table-file-processing', budgetFor: tableFileThreadBudget, closedCode: 'TABLE_FILE_ADMISSION_CLOSED'
  });
}

module.exports = { createTableFileRunAdmission };
