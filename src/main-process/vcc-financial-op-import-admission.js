'use strict';

const { hasQualifiedVccProfile } = require('./execution-descriptors/memory-profiles');
const { vccThreadBudget } = require('./execution-descriptors/vcc-memory-profiles');
const { createThreadBudgetAdmission } = require('./thread-budget-admission');

// VCC 财务OP 导入按可用内存选档；申请、等待与归还见 thread-budget-admission.js。
function createVccImportAdmission({ governor, isActionQualified = hasQualifiedVccProfile, ...timing }) {
  return createThreadBudgetAdmission({
    ...timing, governor, isActionQualified, ownerKey: 'vcc-financial-op-import', budgetFor: vccThreadBudget, closedCode: 'VCC_IMPORT_ADMISSION_CLOSED'
  });
}

module.exports = { createVccImportAdmission };
