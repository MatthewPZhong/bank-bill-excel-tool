'use strict';

// v3.2.33：表格文件数据处理的单遍分流引擎（在后台线程里运行）。
//   输入文件按文件名自然排序逐个流式读取，每一行同时送往合并输出、分组 / 按行数输出与各自的数透累加器；
//   所有输出先写进「…​.处理中」子文件夹，全部收尾并核对行数守恒后才改成正式名称，失败或取消时整个删除。
//   与多线程（parallel-engine.js）共用的部分在 run-common.js。

const fs = require('node:fs');
const path = require('node:path');
const { streamMergeInputFile } = require('../toolbox-merge-io');
const { detectToolboxInputKind } = require('../toolbox-input-kind');
const { createOutputBackpressureHook, createRowProjector } = require('../toolbox-output-writer');
const { createCsvShapeCheck } = require('../../backend/table-file-processing/csv-shape');
const {
  OUTPUT_KINDS,
  PENDING_SUFFIX,
  READER_OPTIONS,
  SUMMARY_SUFFIX,
  TableFileRunError,
  applyFieldFormats,
  assertFormulasComputed,
  cancelledError,
  createRowAccess,
  createSink,
  csvMisalignedError,
  describeReadError,
  hasContentBeyondMatchText,
  openFlowRun,
  projectDetailCell
} = require('./run-common');
const { publishRun } = require('./run-directory');

const MAX_ROW_SPLIT_FILES = 1000;

/**
 * 执行一个流程。
 * flow：{ name, chain, config }（flow-config 规整后的）；filePaths：输入文件；outputDir：用户选的目录；
 * runStamp：yyyyMMdd_HHmmss；cancelToken：{ cancelled }；onProgress：进度回调；renameDirectory：把临时文件夹改成正式名称（测试可替换）。
 * directRows：xlsx 的数据行直接生成文字；false 时逐格经 ExcelJS（v3.2.37 的写法，供新旧对照测试用，两种写法的内容相同）。
 * maxRowsPerSheet：每张工作表的行数上限，只供测试调小。
 * 成功返回运行结果；失败抛错，错误上带 runContext.inputs（已读到的输入文件信息）。
 */
async function runFlow({
  flow, filePaths, outputDir, runStamp, cancelToken = { cancelled: false }, onProgress = () => {}, renameDirectory, directRows = true, maxRowsPerSheet
}) {
  const run = await openFlowRun({ flow, filePaths, outputDir, runStamp, cancelToken, onProgress });
  const { compiled } = run;
  const { format, formats, split, wantsMerged, fieldMode, rowsMode, matchGroup, needsAccess } = compiled;
  const access = createRowAccess();
  // 所有输出共用一个：同一行写进合并文件和分组文件时，取值与文字只算一次。
  const rowProjector = format === 'xlsx' && directRows ? createRowProjector({ projectCell: projectDetailCell }) : null;
  let csvShape = null; // 正在读的是 csv 时，逐行核对列数
  const openSinks = new Set();
  const closing = [];
  let mergedSink = null;
  let groupSinks = [];
  let chunkSink = null;
  let chunkCount = 0;

  const newSink = (kind, baseName) => {
    const sink = createSink(run, { kind, baseName }, { outputBackpressure: true, rowProjector, maxRowsPerSheet });
    openSinks.add(sink);
    return sink;
  };
  const finishSink = async (sink) => {
    const result = await sink.finish();
    openSinks.delete(sink);
    run.finishedOutputs += result.outputs.length;
    run.addOutputs(result);
  };
  const nextChunk = () => {
    chunkCount += 1;
    if (chunkCount > MAX_ROW_SPLIT_FILES) {
      throw new TableFileRunError(
        `按每份 ${split.rowsPerFile} 行拆分会超过 ${MAX_ROW_SPLIT_FILES} 个文件，请调大每份行数`
      );
    }
    return newSink(OUTPUT_KINDS.CHUNK, `${flow.name}_${String(chunkCount).padStart(3, '0')}`);
  };

  const onSheetHeader = (info) => {
    run.checkSheetHeader(info);
    // xlsx、xls 的单元格自带坐标，不会因为逗号错位，只核对 csv。
    csvShape = detectToolboxInputKind(info.sourceFilePath) === 'csv'
      ? createCsvShapeCheck({ headerWidth: info.rawHeaderCells.length, amountColumns: compiled.amountColumns, keyColumns: compiled.keyColumns })
      : null;
    if (run.headerInfo) return;
    run.headerInfo = info;
    if (wantsMerged) mergedSink = newSink(OUTPUT_KINDS.MERGED, flow.name);
    if (fieldMode) groupSinks = split.groups.map((group) => newSink(OUTPUT_KINDS.GROUP, group.fileName));
  };

  const onDataRow = (sourceRow) => {
    const misaligned = csvShape && csvShape.addRow(sourceRow.cells, sourceRow.rowIndex, sourceRow.quotedColumns);
    if (misaligned) throw csvMisalignedError(run.activeFileName, misaligned);
    assertFormulasComputed(sourceRow.cells, run.activeFileName, '，本次没有输出任何文件');
    run.inputRowCount += 1;
    if (needsAccess) access.reset(sourceRow);
    const index = fieldMode ? matchGroup(access) : -1;
    // 不会写进任何输出文件的行（未命中分组、又不输出合并文件）不做字段格式转换，也不计入「未转成数字」。
    const written = Boolean(mergedSink) || !fieldMode || index >= 0;
    const row = written && formats.length > 0 ? applyFieldFormats(sourceRow, access, formats, run.nonNumeric) : sourceRow;
    if (mergedSink) mergedSink.emit(row, access);
    if (fieldMode) {
      if (index >= 0) {
        groupSinks[index].emit(row, access);
        run.splitRowCount += 1;
      } else run.unmatched.addRow(access);
      return;
    }
    if (rowsMode) {
      if (!chunkSink) chunkSink = nextChunk();
      chunkSink.emit(row, access);
      run.splitRowCount += 1;
      if (chunkSink.rowCount >= split.rowsPerFile) {
        closing.push(chunkSink);
        chunkSink = null;
      }
    }
  };

  const waitForOutput = createOutputBackpressureHook(() => [...openSinks].map((sink) => sink.writer));
  const afterBatch = async (readShare) => {
    run.assertNotCancelled();
    run.activeShare = readShare;
    while (closing.length > 0) {
      // eslint-disable-next-line no-await-in-loop
      await finishSink(closing.shift());
    }
    const waiting = waitForOutput();
    if (waiting) await waiting;
    run.reportProgress('reading');
  };

  try {
    await run.measureInputs();
    for (const filePath of run.sources) {
      run.beginInput();
      // eslint-disable-next-line no-await-in-loop
      const summary = await streamMergeInputFile(filePath, {
        onSheetHeader,
        onDataRow,
        sourceRegistryResolver: run.resolver,
        cancelToken,
        afterBatch,
        readerOptions: READER_OPTIONS,
        isExtraMeaningfulRow: hasContentBeyondMatchText
      }).catch((readError) => { throw describeReadError(readError, run.activeFileName, '，本次没有输出任何文件'); });
      if (csvShape) {
        const shape = csvShape.finish();
        csvShape = null;
        run.addCsvShape(shape);
      }
      run.endInput(summary.nonEmptySheetCount);
    }
    run.assertNotCancelled();
    if (!run.headerInfo) throw new TableFileRunError('没有找到可处理的数据，请重新选择文件');

    run.reportProgress('finishing', true);
    if (rowsMode && !chunkSink && chunkCount === 0) chunkSink = nextChunk();
    if (chunkSink) { closing.push(chunkSink); chunkSink = null; }
    const pending = [...(mergedSink ? [mergedSink] : []), ...groupSinks, ...closing.splice(0)];
    for (const sink of pending) {
      run.assertNotCancelled();
      // eslint-disable-next-line no-await-in-loop
      await finishSink(sink);
      run.reportProgress('finishing', true);
    }
    return await publishRun(run.complete(), run.directory, renameDirectory);
  } catch (error) {
    throw await run.fail(error, new Set([...openSinks, ...closing]));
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
      readerOptions: READER_OPTIONS,
      // 与运行时同一套空行判定：否则整行只有未计算公式的表头行，这里和运行时会选出不同的行当表头。
      isExtraMeaningfulRow: hasContentBeyondMatchText,
      onSheetHeader: (info) => {
        if (found) return;
        assertFormulasComputed(info.rawHeaderCells, info.sourceFile);
        found = { headers: info.headers.slice(), sheetName: info.sheetName };
      }
    });
  } catch (error) {
    if (cancelToken.cancelled) throw cancelledError();
    if (!found) throw describeReadError(error, path.basename(filePath));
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
