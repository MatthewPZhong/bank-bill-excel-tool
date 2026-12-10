'use strict';

// 按行拆分的 CSV 直通路径（v3.2.27 起）：分块读取的 CSV 不经 rows.sqlite 缓存，读一遍源文件、按顺序写出各份。
//   检查项与缓存路径（cache.js 的 createSealedCache + executor.js 的分份循环）逐条对应：读取前后的新鲜度与
//   SHA-256、行数与计划核对、取消、资源检查、同一时刻只有一个写出器、每份写完后的产物校验。
//   与缓存路径的差别只有一处：这里边读边写，源文件中途被改时已写出的若干份留在任务私有目录里再整体失败；
//   两条路径都不发布任何文件，发布只发生在主进程核对清单之后。
const fs = require('node:fs');
const { streamToolboxTables, TOOLBOX_SHEET_STRATEGIES } = require('../toolbox-format-io');
const { assertUniqueSplitHeaders } = require('../toolbox-format-operations');
const { assertSourcesFresh } = require('../toolbox-background/generation-core');
const { encodePayload, sha256FileSync } = require('../toolbox-background/route-db-contract');
const { createToolboxOutputWriter } = require('../toolbox-output-writer');
const { toolboxReaderOptions } = require('../background-execution/execution-memory-options');
const { detectToolboxInputKind } = require('../toolbox-input-kind');
const { willStreamToolboxCsv } = require('../../backend/toolbox-format/csv-pass');
const { ROWS_BUDGETS, CSV_MATERIALIZED_BUDGET, assert, rowsError, assertSourceBudget, jsonBytes } = require('./contracts');
const { checkCancelled } = require('./cache');

let rowsCsvDirectEnabled = true;

// 代码级回退与测试用开关（生产代码不调用）：关闭后 CSV 回到缓存路径。
//   模块级状态每个线程各一份，回退时要在实际生成的线程（worker）里关闭。
function setRowsCsvDirectEnabled(enabled) {
  rowsCsvDirectEnabled = enabled !== false;
}

// 只决定走哪条路：与读取器实际选择分块读取的条件一致（普通档、扩展名为 .csv、内容不是 Excel 容器）。
//   探测失败一律回到缓存路径，由它按原有顺序报出源文件变化等错误。
function shouldSplitCsvDirectly(plan, memoryConfig = null) {
  if (!rowsCsvDirectEnabled) return false;
  try {
    return detectToolboxInputKind(plan.source.filePath) === 'csv' &&
      toolboxReaderOptions(memoryConfig, plan.privateDirectory).csvMaxSourceBytes === undefined &&
      willStreamToolboxCsv(plan.source.filePath);
  } catch (_error) {
    return false;
  }
}

// 字符串按字符数计；对象不估算（返回 Infinity，调用方改做精确核对）；数字、布尔、空值是定长的小值，计入每格的固定开销。
function textChars(value) {
  if (typeof value === 'string') return value.length;
  return value !== null && typeof value === 'object' ? Infinity : 0;
}

// 一行按缓存编码（encodePayload）后的字节数上界：v8 序列化的字符串每字符至多 2 字节，其余每个字段是定长的小值。
//   只用来决定要不要做精确核对，必须不小于实际编码大小；这里逐行逐格执行，属性直接取、不按字段名循环。
function rowRecordBytesUpperBound(row) {
  const cells = row && Array.isArray(row.cells) ? row.cells : [];
  let chars = row ? textChars(row.sourceFile) + textChars(row.sourceSheet) + textChars(row.sourceStyleId) : 0;
  for (let index = 0; index < cells.length; index += 1) {
    const cell = cells[index];
    if (!cell) continue;
    chars += textChars(cell.rawLexicalValue) + textChars(cell.cachedValue) + textChars(cell.decodedSemanticValue) +
      textChars(cell.matchProjectionValue) + textChars(cell.formulaLexical) + textChars(cell.sourceFormat) +
      textChars(cell.sourceStyleId) + textChars(cell.sourceFile) + textChars(cell.sourceSheet);
  }
  return 4096 + cells.length * 512 + chars * 2;
}

async function generateCsvRowsDirectly({ plan, signal, options = {}, memoryConfig = null, observeResources }) {
  // 创建任何文件之前先核对源文件，失败时任务目录里只有 plan.json。
  assertSourcesFresh([plan.source]);
  assertSourceBudget(plan.source.filePath);
  const inputKind = detectToolboxInputKind(plan.source.filePath);
  const sourceSha256 = sha256FileSync(plan.source.filePath);
  observeResources(0, 0);
  // 单条记录预算与缓存路径同一口径：按缓存编码后的字节数核对，超出时在交给写出器之前就拒绝。
  //   绝大多数行远小于上限，先用上界估算筛掉，只有接近上限的行才真的编码一次。
  const recordLimit = Math.min(ROWS_BUDGETS.maxCacheRecordBytes, memoryConfig ? memoryConfig.maxSingleRecordBytes : Infinity);
  const assertRecordBudget = (kind, value, upperBound) => {
    if (upperBound <= recordLimit) return;
    assert(encodePayload(kind, value).length <= recordLimit, '缓存记录超出预算', 'TOOLBOX_ROWS_BUDGET_EXCEEDED');
  };

  const pollCommands = typeof options.pollCommands === 'function' ? options.pollCommands : () => {};
  const resolver = new Map();
  const files = [];
  // 行回调是同步的，换份与逐行写出都要等待：行先入队，在读取器的批边界里排空。
  let queue = [];
  // 与 queue 一一对应：每行按缓存编码的字节数上界，用来累计资源检查的间隔（缓存路径按实际编码字节数累计）。
  let queueBytes = [];
  let header = null;
  let active = null;
  let partIndex = 0;
  let rowsInPart = 0;
  let received = 0;
  let pendingBytes = 0;
  let generatedBytes = 0;

  const openPart = () => {
    const part = plan.parts[partIndex];
    checkCancelled(signal);
    observeResources(0, generatedBytes);
    assert(!fs.existsSync(part.generationPath), '生成路径已存在');
    if (options.onWriterEvent) options.onWriterEvent('create', part.partIndex);
    active = (options.writerFactory || createToolboxOutputWriter)({
      savePath: part.generationPath, outputId: part.outputId,
      normalizedHeaders: header.normalizedHeaders,
      rawHeaderCells: header.rawHeaderCells, headerRow: header.headerRow,
      layoutBaseline: header.sheetMeta, sourceRegistryResolver: resolver,
      memoryConfig, privateDirectory: plan.privateDirectory, boundedOutput: true,
      ...(options.maxRowsPerSheet ? { maxRowsPerSheet: options.maxRowsPerSheet } : {})
    });
    rowsInPart = 0;
    pendingBytes = 0;
  };

  const closePart = async () => {
    const part = plan.parts[partIndex];
    if (options.onWriterEvent) options.onWriterEvent('commit', part.partIndex);
    const artifact = await active.commitAndValidate();
    assert(artifact.dataRowCount === part.endRowSeq - part.startRowSeq, '分块数据行数不一致');
    await active.release();
    active = null;
    if (options.onWriterEvent) options.onWriterEvent('release', part.partIndex);
    generatedBytes += artifact.byteSize;
    observeResources(0, generatedBytes);
    files.push({ ...part, dataRowCount: artifact.dataRowCount, byteSize: artifact.byteSize,
      sha256: artifact.sha256, sheetCount: artifact.sheetCount,
      warningSummary: artifact.warningSummary, styleStats: artifact.styleStats });
    jsonBytes(files, ROWS_BUDGETS.maxManifestBytes - ROWS_BUDGETS.maxPlanBytes / 4, '产物清单');
    partIndex += 1;
  };

  const drain = async () => {
    const rows = queue;
    const sizes = queueBytes;
    queue = [];
    queueBytes = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      checkCancelled(signal);
      if (!active) openPart();
      const part = plan.parts[partIndex];
      // 真正等待 worksheet → ZIP → 输出流的消费边界；同步测试 writer 显式兼容。
      // eslint-disable-next-line no-await-in-loop
      if (active.emitRowAsync) await active.emitRowAsync(row); else active.emitRow(row);
      rowsInPart += 1;
      pendingBytes += sizes[index];
      if (rowsInPart % 128 === 0 || pendingBytes >= 1024 ** 2) {
        pollCommands();
        pendingBytes = 0;
        const currentBytes = fs.existsSync(part.generationPath) ? fs.statSync(part.generationPath).size : 0;
        observeResources(0, generatedBytes + currentBytes);
      }
      // eslint-disable-next-line no-await-in-loop
      if (rowsInPart === part.endRowSeq - part.startRowSeq) await closePart();
    }
  };

  try {
    // 摘要算完、打开读取器之前再核对一次：摘要期间源文件被改时在开读前就拒绝（与缓存路径相同）。
    assertSourcesFresh([plan.source]);
    const summary = await streamToolboxTables(plan.source.filePath, {
      strategy: TOOLBOX_SHEET_STRATEGIES.SPLIT,
      readerOptions: { ...toolboxReaderOptions(memoryConfig, plan.privateDirectory), expectedInputKind: inputKind,
        csvMaterializedBudget: CSV_MATERIALIZED_BUDGET },
      sourceRegistryResolver: resolver,
      cancelToken: { get cancelled() { return Boolean(signal && signal.aborted); } },
      // 批边界：分块读取时每解析一小段调用一次；队列为空时不等待。
      afterBatch: () => (queue.length > 0 ? drain() : undefined),
      onHeader(info) {
        pollCommands();
        checkCancelled(signal);
        assertUniqueSplitHeaders(info.normalizedHeaders);
        header = { normalizedHeaders: info.normalizedHeaders, rawHeaderCells: info.rawHeaderCells,
          headerRow: info.headerRow, sheetMeta: info.sheetMeta };
        assertRecordBudget('header', header, Infinity);
      },
      onDataRow(row) {
        checkCancelled(signal);
        // 先核对行数、再核对单条记录预算（与缓存路径同序）：多出来的行即使超出预算，也按「行数已变化」报。
        assert(received < plan.rowCount, '源文件行数已变化，请重新导入', 'TOOLBOX_ROWS_COUNT_CHANGED');
        const upperBound = rowRecordBytesUpperBound(row);
        assertRecordBudget('row', row, upperBound);
        received += 1;
        queue.push(row);
        queueBytes.push(upperBound);
      }
    });
    // 最后一条没有换行的记录在最后一次批边界之后才交出。
    await drain();
    assert(header && received === plan.rowCount && summary.dataRowCount === received,
      '源文件行数已变化，请重新导入', 'TOOLBOX_ROWS_COUNT_CHANGED');
    assert(!active && files.length === plan.fileCount, '输出汇总行数不一致');
    assertSourcesFresh([plan.source]);
    assert(sha256FileSync(plan.source.filePath) === sourceSha256, '源文件内容已变化，请重新导入', 'ARCHIVE_INPUT_CHANGED');
    // 最后这次摘要是同步读完整个源文件，期间到达的取消命令还留在端口里：写清单前取出并处理。
    pollCommands();
    checkCancelled(signal);
    return { files, generatedBytes };
  } catch (failure) {
    // 取消信号在两行之间置位时（例如一份刚写完），先看到它的是读取器，抛出的是读取器自己的取消码；
    //   后台任务只把 TOOLBOX_GENERATION_CANCELLED 认作取消终态，这里统一成它，否则任务会被记成失败。
    const error = signal && signal.aborted && failure && failure.code === 'TOOLBOX_CSV_CANCELLED'
      ? rowsError('TOOLBOX_GENERATION_CANCELLED', '按行拆分已取消') : failure;
    if (active) {
      try { await active.abort(); } catch (cleanupError) {
        error.detailLines = [...(error.detailLines || []), `清理失败：${cleanupError.message}`];
        error.preserveTemporaryFiles = true;
      }
    }
    throw error;
  }
}

module.exports = { generateCsvRowsDirectly, shouldSplitCsvDirectly, setRowsCsvDirectEnabled, rowRecordBytesUpperBound };
