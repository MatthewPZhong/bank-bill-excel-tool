'use strict';

// VCC 原表的读取预算，预检两遍扫描与正式导入共用。
//   共享字符串先按 memoryBudgetBytes 留在内存，超出后写到临时文件；落盘后只缓存随机读到的值（见
//   shared-strings-provider 的 directReadCacheBytes），避免反复出现的旧值每行都重新读盘。
//   落盘时内存中的整表已释放，所以缓存上限小于 memoryBudgetBytes 时不会抬高读取阶段的内存峰值。
const MIB = 1024 * 1024;
const DEFAULT_READER_BUDGETS = Object.freeze({
  memoryBudgetBytes: 64 * MIB,
  directReadCacheBytes: 32 * MIB,
  lruMaxEntries: 8192
});

// openRichWorkbook 的读取选项。
function richReaderOptions(budgets = DEFAULT_READER_BUDGETS) {
  return {
    memoryBudgetBytes: budgets.memoryBudgetBytes,
    directReadCacheBytes: budgets.directReadCacheBytes,
    lruMaxEntries: budgets.lruMaxEntries
  };
}

// openWorkbookSheets 的读取选项。
function sheetReaderOptions(budgets = DEFAULT_READER_BUDGETS) {
  return {
    sstMemoryBudgetBytes: budgets.memoryBudgetBytes,
    sstDirectReadCacheBytes: budgets.directReadCacheBytes,
    sstLruMaxEntries: budgets.lruMaxEntries
  };
}

module.exports = { DEFAULT_READER_BUDGETS, richReaderOptions, sheetReaderOptions };
