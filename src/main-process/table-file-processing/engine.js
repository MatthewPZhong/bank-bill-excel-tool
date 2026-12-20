'use strict';

// v3.2.33：表格文件数据处理的单遍分流引擎（在后台线程里运行）。
//   输入文件按文件名自然排序逐个流式读取，每一行同时送往合并输出、分组 / 按行数输出与各自的数透累加器；
//   所有输出先写进「…​.处理中」子文件夹，全部收尾并核对行数守恒后才改成正式名称，失败或取消时整个删除。

const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { streamMergeInputFile } = require('../toolbox-merge-io');
const { createOutputBackpressureHook, createToolboxOutputWriter } = require('../toolbox-output-writer');
const {
  CHAINS,
  DETAIL_SHEET_BASE_NAME,
  PENDING_DIR_SUFFIX,
  SPLIT_MODES,
  describeHeaderDifference,
  headersMatch
} = require('../../backend/table-file-processing/flow-config');
const { cellText, convertTextToNumber } = require('../../backend/table-file-processing/cell-text');
const { createCsvWriter } = require('../../backend/table-file-processing/csv-writer');
const { createPivotAccumulator, createPivotBudget } = require('../../backend/table-file-processing/pivot');
const { sortFilePathsNaturally } = require('../../backend/table-file-processing/natural-sort');

const PENDING_SUFFIX = PENDING_DIR_SUFFIX;
const SUMMARY_SUFFIX = '_汇总';
const MAX_ROW_SPLIT_FILES = 1000;
const MAX_UNMATCHED_COMBOS_TRACKED = 10000;
const UNMATCHED_COMBOS_REPORTED = 20;
const PROGRESS_INTERVAL_MS = 500;
const COMBO_SEPARATOR = '\u0000';
const OUTPUT_KINDS = Object.freeze({ MERGED: 'merged', GROUP: 'group', CHUNK: 'chunk', SUMMARY: 'summary' });

class TableFileRunError extends Error {
  constructor(message, detailLines = [], code = 'TABLE_FILE_RUN_FAILED') {
    super(message);
    this.name = 'TableFileRunError';
    this.code = code;
    this.detailLines = Array.isArray(detailLines) ? detailLines.slice() : [];
  }
}

function cancelledError() {
  return new TableFileRunError('已取消运行', [], 'TABLE_FILE_CANCELLED');
}

// 一行的取值访问器：按列取单元格与文本值，同一行内重复取用不重复计算。整个运行期间只有一个实例，逐行重置。
function createRowAccess() {
  let cells = [];
  let trimmed = [];
  let raw = [];
  function indexOf(column) {
    const direct = cells[column];
    if (direct && direct.columnIndex === column) return column;
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index];
      if (cell && cell.columnIndex === column) return index;
    }
    return -1;
  }
  return {
    reset(row) {
      cells = row && Array.isArray(row.cells) ? row.cells : [];
      trimmed = [];
      raw = [];
    },
    indexOf,
    cell(column) {
      const index = indexOf(column);
      return index < 0 ? null : cells[index];
    },
    rawText(column) {
      let value = raw[column];
      if (value === undefined) {
        const index = indexOf(column);
        value = index < 0 ? '' : cellText(cells[index]);
        raw[column] = value;
      }
      return value;
    },
    text(column) {
      let value = trimmed[column];
      if (value === undefined) {
        value = this.rawText(column).trim();
        trimmed[column] = value;
      }
      return value;
    },
    width() {
      let highest = -1;
      for (const cell of cells) if (cell && cell.columnIndex > highest) highest = cell.columnIndex;
      return highest + 1;
    }
  };
}

function summaryWorkbookRows(rows) {
  return rows.map((line) => line.map((value) => (value == null ? null : value)));
}

async function writeSummaryWorkbook(savePath, sheets) {
  const workbook = new ExcelJS.Workbook();
  for (const sheet of sheets) {
    const worksheet = workbook.addWorksheet(sheet.name);
    for (const line of summaryWorkbookRows(sheet.rows)) worksheet.addRow(line);
  }
  await workbook.xlsx.writeFile(savePath);
  const stat = await fs.promises.stat(savePath);
  return stat.size;
}

/**
 * 一个输出文件：明细写出器 + 该文件自己的数透累加器。
 * emit(row, access)：row 是（可能已按字段格式改写的）来源行。
 */
function createSink({ kind, baseName, format, directory, headers, headerInfo, resolver, pivots, columnOf, budget }) {
  const fileName = `${baseName}.${format}`;
  const savePath = path.join(directory, fileName);
  const accumulators = pivots.map((pivot) => createPivotAccumulator(pivot, columnOf, budget));
  let pivotResults = null;
  const collectPivots = () => {
    if (!pivotResults) pivotResults = accumulators.map((accumulator) => accumulator.result());
    return pivotResults;
  };
  const summarySheets = () => collectPivots()
    .filter((result) => result.status === 'ok')
    .map((result) => ({ name: result.sheetName, rows: result.rows }));
  let rowCount = 0;

  const writer = format === 'csv'
    ? createCsvWriter({ savePath, headers })
    : createToolboxOutputWriter({
      savePath,
      normalizedHeaders: headers,
      rawHeaderCells: headerInfo.rawHeaderCells,
      headerRow: headerInfo.headerRow,
      layoutBaseline: headerInfo.sheetMeta,
      sourceRegistryResolver: resolver,
      sheetBaseName: DETAIL_SHEET_BASE_NAME,
      outputBackpressure: true,
      auxiliarySheets: summarySheets
    });
  const extraFiles = [];

  return {
    kind,
    baseName,
    fileName,
    writer,
    get rowCount() { return rowCount; },
    emit(row, access) {
      if (format === 'csv') {
        const width = Math.max(headers.length, access.width());
        const values = new Array(width);
        for (let column = 0; column < width; column += 1) values[column] = access.rawText(column);
        writer.emitRow(values);
      } else {
        writer.emitRow(row);
      }
      rowCount += 1;
      for (const accumulator of accumulators) accumulator.accumulate(access);
    },
    // 收尾并返回本输出产生的文件清单与数透表结果。
    async finish() {
      const outputs = [];
      if (format === 'csv') {
        const result = await writer.commit();
        outputs.push({ fileName, kind, byteSize: result.byteSize, sheetCount: 1, rowCount: result.dataRowCount });
        const sheets = summarySheets();
        if (sheets.length > 0) {
          const summaryName = `${baseName}${SUMMARY_SUFFIX}.xlsx`;
          const summaryPath = path.join(directory, summaryName);
          extraFiles.push(summaryPath);
          const byteSize = await writeSummaryWorkbook(summaryPath, sheets);
          outputs.push({ fileName: summaryName, kind: OUTPUT_KINDS.SUMMARY, byteSize, sheetCount: sheets.length, rowCount: 0 });
        }
      } else {
        const result = await writer.commitAndValidate();
        outputs.push({ fileName, kind, byteSize: result.byteSize, sheetCount: result.sheetCount, rowCount: result.dataRowCount });
      }
      if (outputs[0].rowCount !== rowCount) {
        throw new TableFileRunError(
          `输出文件「${fileName}」写出的行数与处理的行数不一致，已停止并清理`,
          [`处理行数：${rowCount}`, `写出行数：${outputs[0].rowCount}`],
          'TABLE_FILE_ROW_CONSERVATION'
        );
      }
      return {
        outputs,
        pivots: collectPivots().map((result) => ({
          fileName,
          sheetName: result.sheetName,
          status: result.status,
          reason: result.reason,
          matchedRowCount: result.matchedRowCount,
          nonNumeric: result.nonNumeric,
          longSums: result.longSums
        }))
      };
    },
    async abort() {
      await writer.abort();
      for (const filePath of extraFiles) await fs.promises.rm(filePath, { force: true });
    }
  };
}

function compileFieldFormats(fieldFormats, columnOf) {
  return fieldFormats.map((item) => ({ field: item.field, type: item.type, column: columnOf(item.field) }));
}

// 按字段格式改写一行；没有需要改写的单元格时返回原行。转不成数字的按字段计数。
function applyFieldFormats(row, access, formats, nonNumeric) {
  let cells = null;
  for (const format of formats) {
    const index = access.indexOf(format.column);
    if (index < 0) continue;
    const cell = row.cells[index];
    if (!cell || cell.cellType === 'blank') continue;
    let replacement = null;
    if (format.type === 'number') {
      if (cell.cellType !== 'text') continue;
      const converted = convertTextToNumber(access.rawText(format.column));
      if (converted.kind === 'number') {
        replacement = { ...cell, outputValue: converted.value, outputNumFmt: 'General' };
      } else if (converted.kind === 'text') {
        nonNumeric.set(format.field, (nonNumeric.get(format.field) || 0) + 1);
      }
    } else if (cell.cellType !== 'text') {
      replacement = { ...cell, outputValue: access.rawText(format.column), outputNumFmt: '@' };
    }
    if (!replacement) continue;
    if (!cells) cells = row.cells.slice();
    cells[index] = replacement;
  }
  return cells ? { ...row, cells } : row;
}

function compileGroupMatcher(groups, columnOf) {
  const compiled = groups.map((group) => ({
    conditions: group.conditions.map((condition) => ({ column: columnOf(condition.field), values: new Set(condition.values) }))
  }));
  // 所有分组都只按同一个字段分时，直接按取值查表。
  const firstColumn = compiled[0].conditions[0].column;
  if (compiled.every((group) => group.conditions.length === 1 && group.conditions[0].column === firstColumn)) {
    const lookup = new Map();
    compiled.forEach((group, index) => { for (const value of group.conditions[0].values) lookup.set(value, index); });
    return (access) => {
      const index = lookup.get(access.text(firstColumn));
      return index === undefined ? -1 : index;
    };
  }
  return (access) => {
    for (let index = 0; index < compiled.length; index += 1) {
      const conditions = compiled[index].conditions;
      let matched = true;
      for (let c = 0; c < conditions.length; c += 1) {
        if (!conditions[c].values.has(access.text(conditions[c].column))) { matched = false; break; }
      }
      if (matched) return index;
    }
    return -1;
  };
}

// Windows 上刚写完的文件常被杀毒软件或同步盘短暂占用，改名多等一会儿（最长约 20 秒）。
async function renameWithRetry(from, to) {
  let lastError = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error && error.code)) break;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw lastError;
}

function chooseRunDirectory(outputDir, flowName, runStamp) {
  let suffix = 1;
  for (;;) {
    const name = suffix === 1 ? `${flowName}_${runStamp}` : `${flowName}_${runStamp}_${suffix}`;
    const finalDir = path.join(outputDir, name);
    const pendingDir = `${finalDir}${PENDING_SUFFIX}`;
    if (!fs.existsSync(finalDir) && !fs.existsSync(pendingDir)) return { finalDir, pendingDir };
    suffix += 1;
    if (suffix > 1000) throw new TableFileRunError('输出目录下同名的子文件夹太多，请换一个目录');
  }
}

/**
 * 执行一个流程。
 * flow：{ name, chain, config }（flow-config 规整后的）；filePaths：输入文件；outputDir：用户选的目录；
 * runStamp：yyyyMMdd_HHmmss；cancelToken：{ cancelled }；onProgress：进度回调；renameDirectory：把临时文件夹改成正式名称（测试可替换）。
 * 成功返回运行结果；失败抛错，错误上带 runContext.inputs（已读到的输入文件信息）。
 */
async function runFlow({
  flow, filePaths, outputDir, runStamp, cancelToken = { cancelled: false }, onProgress = () => {}, renameDirectory = renameWithRetry
}) {
  const { name: flowName, chain, config } = flow;
  const sources = sortFilePathsNaturally(Array.isArray(filePaths) ? filePaths.filter(Boolean) : []);
  if (sources.length === 0) throw new TableFileRunError('没有选择输入文件');
  if (chain === CHAINS.SPLIT && sources.length !== 1) {
    throw new TableFileRunError('「拆分」流程一次只处理 1 个文件；要处理多个文件请改用「合并 → 拆分」流程');
  }

  const headers = config.expectedHeaders;
  const columnByField = new Map();
  headers.forEach((header, index) => { if (!columnByField.has(header)) columnByField.set(header, index); });
  const columnOf = (field) => {
    if (!columnByField.has(field)) throw new TableFileRunError(`流程用到的字段「${field}」不在表头里，请重新保存流程`);
    return columnByField.get(field);
  };

  const format = config.output.format;
  const formats = format === 'xlsx' ? compileFieldFormats(config.output.fieldFormats, columnOf) : [];
  const split = chain === CHAINS.MERGE ? null : config.split;
  const wantsMerged = chain === CHAINS.MERGE || config.alsoOutputMerged === true;
  const fieldMode = split && split.mode === SPLIT_MODES.FIELD;
  const rowsMode = split && split.mode === SPLIT_MODES.ROWS;
  const matchGroup = fieldMode ? compileGroupMatcher(split.groups, columnOf) : null;
  const unmatchedFields = fieldMode
    ? [...new Set(split.groups.flatMap((group) => group.conditions.map((condition) => condition.field)))]
      .sort((left, right) => columnOf(left) - columnOf(right))
    : [];
  const unmatchedColumns = unmatchedFields.map(columnOf);
  // 需要逐行取值的场合；纯合并成 xlsx 且没有字段格式与数透表时整行直通。
  const needsAccess = format === 'csv' || formats.length > 0 || config.pivots.length > 0 || fieldMode;

  const { finalDir, pendingDir } = chooseRunDirectory(outputDir, flowName, runStamp);
  await fs.promises.mkdir(pendingDir, { recursive: true });

  const resolver = new Map();
  const budget = createPivotBudget();
  const access = createRowAccess();
  const nonNumeric = new Map();
  const unmatchedCombos = new Map();
  const inputs = [];
  const outputs = [];
  const pivotReports = [];
  const openSinks = new Set();
  const closing = [];
  let headerInfo = null;
  let mergedSink = null;
  let groupSinks = [];
  let chunkSink = null;
  let chunkCount = 0;
  let inputRowCount = 0;
  let unmatchedRowCount = 0;
  let unmatchedOverflowRows = 0;
  let splitRowCount = 0;
  let currentFileIndex = 0;
  let lastProgressAt = 0;

  const newSink = (kind, baseName) => {
    const sink = createSink({
      kind, baseName, format, directory: pendingDir, headers, headerInfo, resolver,
      pivots: config.pivots, columnOf, budget
    });
    openSinks.add(sink);
    return sink;
  };
  const finishSink = async (sink) => {
    const result = await sink.finish();
    openSinks.delete(sink);
    outputs.push(...result.outputs);
    pivotReports.push(...result.pivots);
  };
  const nextChunk = () => {
    chunkCount += 1;
    if (chunkCount > MAX_ROW_SPLIT_FILES) {
      throw new TableFileRunError(
        `按每份 ${split.rowsPerFile} 行拆分会超过 ${MAX_ROW_SPLIT_FILES} 个文件，请调大每份行数`
      );
    }
    return newSink(OUTPUT_KINDS.CHUNK, `${flowName}_${String(chunkCount).padStart(3, '0')}`);
  };
  const reportProgress = (phase, force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
    lastProgressAt = now;
    onProgress({
      phase,
      fileIndex: currentFileIndex,
      fileCount: sources.length,
      fileName: sources[Math.min(currentFileIndex, sources.length) - 1] ? path.basename(sources[Math.min(currentFileIndex, sources.length) - 1]) : '',
      rowCount: inputRowCount,
      outputFileCount: outputs.length
    });
  };

  const onSheetHeader = (info) => {
    if (!headersMatch(headers, info.headers)) {
      throw new TableFileRunError(
        `文件「${info.sourceFile}」的 sheet「${info.sheetName}」表头与流程要求的不一致，本次没有输出任何文件`,
        [...describeHeaderDifference(headers, info.headers), '流程要求每个可见非空 sheet 的表头完全一致（列名、列序、大小写）。'],
        'TABLE_FILE_HEADER_MISMATCH'
      );
    }
    if (headerInfo) return;
    headerInfo = info;
    if (wantsMerged) mergedSink = newSink(OUTPUT_KINDS.MERGED, flowName);
    if (fieldMode) groupSinks = split.groups.map((group) => newSink(OUTPUT_KINDS.GROUP, group.fileName));
  };

  const onDataRow = (sourceRow) => {
    inputRowCount += 1;
    if (needsAccess) access.reset(sourceRow);
    const index = fieldMode ? matchGroup(access) : -1;
    // 不会写进任何输出文件的行（未命中分组、又不输出合并文件）不做字段格式转换，也不计入「未转成数字」。
    const written = Boolean(mergedSink) || !fieldMode || index >= 0;
    const row = written && formats.length > 0 ? applyFieldFormats(sourceRow, access, formats, nonNumeric) : sourceRow;
    if (mergedSink) mergedSink.emit(row, access);
    if (fieldMode) {
      if (index >= 0) {
        groupSinks[index].emit(row, access);
        splitRowCount += 1;
        return;
      }
      unmatchedRowCount += 1;
      let key = '';
      for (let i = 0; i < unmatchedColumns.length; i += 1) {
        if (i > 0) key += COMBO_SEPARATOR;
        key += access.text(unmatchedColumns[i]);
      }
      const seen = unmatchedCombos.get(key);
      if (seen !== undefined) unmatchedCombos.set(key, seen + 1);
      else if (unmatchedCombos.size < MAX_UNMATCHED_COMBOS_TRACKED) unmatchedCombos.set(key, 1);
      else unmatchedOverflowRows += 1;
      return;
    }
    if (rowsMode) {
      if (!chunkSink) chunkSink = nextChunk();
      chunkSink.emit(row, access);
      splitRowCount += 1;
      if (chunkSink.rowCount >= split.rowsPerFile) {
        closing.push(chunkSink);
        chunkSink = null;
      }
    }
  };

  const waitForOutput = createOutputBackpressureHook(() => [...openSinks].map((sink) => sink.writer));
  const afterBatch = async () => {
    if (cancelToken.cancelled) throw cancelledError();
    while (closing.length > 0) {
      // eslint-disable-next-line no-await-in-loop
      await finishSink(closing.shift());
    }
    const waiting = waitForOutput();
    if (waiting) await waiting;
    reportProgress('reading');
  };

  try {
    for (const filePath of sources) {
      currentFileIndex += 1;
      reportProgress('reading', true);
      const rowsBefore = inputRowCount;
      const stat = await fs.promises.stat(filePath);
      const input = { fileName: path.basename(filePath), byteSize: stat.size, sheetCount: 0, rowCount: 0 };
      inputs.push(input);
      // eslint-disable-next-line no-await-in-loop
      const summary = await streamMergeInputFile(filePath, {
        onSheetHeader,
        onDataRow,
        sourceRegistryResolver: resolver,
        cancelToken,
        afterBatch
      });
      input.sheetCount = Number(summary.nonEmptySheetCount) || 0;
      input.rowCount = inputRowCount - rowsBefore;
    }
    if (cancelToken.cancelled) throw cancelledError();
    if (!headerInfo) throw new TableFileRunError('没有找到可处理的数据，请重新选择文件');

    reportProgress('finishing', true);
    if (rowsMode && !chunkSink && chunkCount === 0) chunkSink = nextChunk();
    if (chunkSink) { closing.push(chunkSink); chunkSink = null; }
    const pending = [...(mergedSink ? [mergedSink] : []), ...groupSinks, ...closing.splice(0)];
    for (const sink of pending) {
      if (cancelToken.cancelled) throw cancelledError();
      // eslint-disable-next-line no-await-in-loop
      await finishSink(sink);
      reportProgress('finishing', true);
    }

    // 行数守恒：硬校验，不守恒按失败处理。
    const detailOutputs = outputs.filter((output) => output.kind !== OUTPUT_KINDS.SUMMARY);
    const mergedRowCount = detailOutputs.filter((output) => output.kind === OUTPUT_KINDS.MERGED)
      .reduce((sum, output) => sum + output.rowCount, 0);
    const splitOutputRowCount = detailOutputs.filter((output) => output.kind !== OUTPUT_KINDS.MERGED)
      .reduce((sum, output) => sum + output.rowCount, 0);
    const conservation = {
      inputRowCount,
      mergedRowCount: wantsMerged ? mergedRowCount : null,
      splitRowCount: split ? splitOutputRowCount : null,
      unmatchedRowCount,
      balanced: (!wantsMerged || mergedRowCount === inputRowCount)
        && (!split || splitOutputRowCount + unmatchedRowCount === inputRowCount)
        && (!split || splitOutputRowCount === splitRowCount)
    };
    if (!conservation.balanced) {
      throw new TableFileRunError(
        '输入与输出的行数对不上，已停止并清理，本次没有输出任何文件',
        [
          `输入行数：${inputRowCount}`,
          ...(wantsMerged ? [`合并文件行数：${mergedRowCount}`] : []),
          ...(split ? [`拆分文件行数合计：${splitOutputRowCount}`, `未命中行数：${unmatchedRowCount}`] : [])
        ],
        'TABLE_FILE_ROW_CONSERVATION'
      );
    }
    if (cancelToken.cancelled) throw cancelledError();
    // 到这里全部文件已写完并核对一致。文件夹改名失败（被其他程序占用等）时不删输出：留在临时名称下，由结果提示说明。
    let resultDir = finalDir;
    try {
      await renameDirectory(pendingDir, finalDir);
    } catch (_error) {
      resultDir = pendingDir;
    }

    const combos = [...unmatchedCombos]
      .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
      .slice(0, UNMATCHED_COMBOS_REPORTED)
      .map(([key, rowCount]) => ({ values: key.split(COMBO_SEPARATOR), rowCount }));
    return {
      outputDir: resultDir,
      inputs,
      outputs,
      inputRowCount,
      outputRowCount: split ? splitOutputRowCount : mergedRowCount,
      unmatchedRowCount,
      detail: {
        conservation,
        pendingNameKept: resultDir !== finalDir,
        unmatched: {
          rowCount: unmatchedRowCount,
          fields: unmatchedFields,
          combos,
          comboCount: unmatchedCombos.size,
          untrackedRowCount: unmatchedOverflowRows
        },
        nonNumeric: [...nonNumeric].map(([field, count]) => ({ field, count })),
        pivots: pivotReports,
        emptyOutputs: detailOutputs.filter((output) => output.kind === OUTPUT_KINDS.GROUP && output.rowCount === 0)
          .map((output) => output.fileName)
      }
    };
  } catch (error) {
    const cleanupErrors = [];
    for (const sink of new Set([...openSinks, ...closing])) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await sink.abort();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError.message || String(cleanupError));
      }
    }
    try {
      await fs.promises.rm(pendingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch (cleanupError) {
      cleanupErrors.push(`未能删除「${path.basename(pendingDir)}」：${cleanupError.message || cleanupError}`);
    }
    const finalError = cancelToken.cancelled && !(error instanceof TableFileRunError && error.code === 'TABLE_FILE_CANCELLED')
      ? cancelledError()
      : (error && typeof error === 'object' ? error : new Error(String(error)));
    finalError.runContext = { inputs, inputRowCount, cleanupErrors, pendingDir: cleanupErrors.length > 0 ? pendingDir : '' };
    throw finalError;
  }
}

/**
 * 只读一个文件第一个可见非空 sheet 的表头：读到表头即让读取器停下，不扫全文件。
 * 返回 { fileName, byteSize, headers, sheetName }。
 */
async function inspectFileHeader(filePath, cancelToken = { cancelled: false }) {
  const stat = await fs.promises.stat(filePath);
  let found = null;
  const token = { get cancelled() { return found !== null || cancelToken.cancelled; } };
  try {
    await streamMergeInputFile(filePath, {
      cancelToken: token,
      onSheetHeader: (info) => {
        if (!found) found = { headers: info.headers.slice(), sheetName: info.sheetName };
      }
    });
  } catch (error) {
    if (cancelToken.cancelled) throw cancelledError();
    if (!found) throw error;
  }
  if (!found) throw new TableFileRunError(`文件「${path.basename(filePath)}」没有可读取的可见非空工作表`);
  return { fileName: path.basename(filePath), byteSize: stat.size, headers: found.headers, sheetName: found.sheetName };
}

module.exports = {
  MAX_ROW_SPLIT_FILES,
  OUTPUT_KINDS,
  PENDING_SUFFIX,
  SUMMARY_SUFFIX,
  TableFileRunError,
  inspectFileHeader,
  runFlow
};
