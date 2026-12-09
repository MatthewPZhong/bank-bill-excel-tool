'use strict';

// 工具箱「合并表格」的 worker 作业：在隔离 worker 内执行与主进程相同的 mergeToolboxFilesToXlsx，
//   只把发布与日志需要的事实回传给 Main。
//
// 回传为固定字段的投影而不是生成函数的完整返回值：
//   - 跨线程消息只能携带可结构化克隆的数据，字段固定后生成函数内部新增的字段不会意外进入消息；
//   - fileSummaries 含逐文件路径，Main 不使用，不回传。
//
// 约束：纯 Node，不访问 Electron API。

const { mergeToolboxFilesToXlsx } = require('../../main-process/toolbox-merge-io');

const EMPTY_WARNING_SUMMARY = Object.freeze({ warningCount: 0, warningSamples: Object.freeze([]) });

async function mergeFiles(options, deps = {}) {
  const { filePaths, savePath, sheetBaseName = 'COMMON', cancelToken = null } = options || {};
  const merge = typeof deps.mergeToolboxFilesToXlsx === 'function' ? deps.mergeToolboxFilesToXlsx : mergeToolboxFilesToXlsx;
  // 后台任务里读取在批边界等待落盘追上，输出不在内存里堆积。
  const result = await merge({ filePaths, savePath, sheetBaseName, cancelToken, outputBackpressure: true });
  return {
    outputId: 'merge-1',
    savePath,
    byteSize: result.byteSize,
    sha256: result.sha256,
    dataRowCount: result.dataRowCount,
    sheetCount: result.sheetCount,
    warningSummary: result.warningSummary || EMPTY_WARNING_SUMMARY,
    styleStats: result.styleStats || null,
    fileCount: result.fileCount,
    inputSheetCount: result.inputSheetCount,
    skippedHiddenSheetCount: result.skippedHiddenSheetCount || 0,
    skippedEmptySheetCount: result.skippedEmptySheetCount || 0,
    baseHeaders: Array.isArray(result.baseHeaders) ? result.baseHeaders.slice() : []
  };
}

module.exports = { mergeFiles };
