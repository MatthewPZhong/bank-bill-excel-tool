'use strict';

// 表格文件数据处理：单线程引擎（engine.js）、多线程的协调线程（parallel-engine.js）与处理线程（chunk-worker.js）共用的部分。
//   流程编译、逐行的检查与转换、报错文字、输出文件，以及一次运行的输入清单、统计、行数守恒与失败清理。
//   处理线程每个都要加载本文件：不要引入会带进 SheetJS 的模块（toolbox-merge-io、toolbox-format-io、csv-pass 等），每个线程会多占二十多 MB。

const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { createRowProjector, createToolboxOutputWriter, defaultProjectCell } = require('../toolbox-output-writer');
const { assertExcelCellTextLength, encodeExcelStXstring } = require('../../backend/xlsx/excel-text');
const {
  CHAINS,
  DETAIL_SHEET_BASE_NAME,
  PENDING_DIR_SUFFIX,
  SPLIT_MODES,
  describeHeaderDifference,
  headersMatch
} = require('../../backend/table-file-processing/flow-config');
const { detachString } = require('../../backend/file-service/common');
const { cellText, compositeKey, convertTextToNumber, isCalendarDateNumber, isTimeNumber } = require('../../backend/table-file-processing/cell-text');
const { classifyExcelNumberFormat, classifyNumericLexical } = require('../../backend/xlsx/number-date');
const { createCsvShapeCheck } = require('../../backend/table-file-processing/csv-shape');
const { createCsvWriter } = require('../../backend/table-file-processing/csv-writer');
const { createPivotAccumulator, createPivotBudget } = require('../../backend/table-file-processing/pivot');
const { sortFilePathsNaturally } = require('../../backend/table-file-processing/natural-sort');
const { createProgressMeter } = require('./progress-meter');
const { inputVersion, isSameVersion } = require('./input-version');
const { createRunDirectory, removeRunDirectory } = require('./run-directory');
const { writeWorkbookFile } = require('./workbook-file');

const PENDING_SUFFIX = PENDING_DIR_SUFFIX;
const SUMMARY_SUFFIX = '_汇总';
const MAX_UNMATCHED_COMBOS_TRACKED = 10000;
const UNMATCHED_COMBOS_REPORTED = 20;
const PROGRESS_INTERVAL_MS = 500;
const FAILURE_SUFFIX = '，本次没有输出任何文件';
// 读取时的严格选项，共享读取层默认都关闭（工具箱行为不变），只有本模块打开：
//   csvRejectInvalidUtf8：csv 必须是 UTF-8，遇到不是 UTF-8 的字节（如 GBK）直接报错，不把读不出的文字替换成乱码后继续处理。
//   csvRejectAmbiguousQuotes：引号没关闭、或写在文字中间又夹着逗号与换行时报错；宽松读法会把后面的列、整行并进一格，行数核对查不出来。
//   xlsxRejectUppercaseEscape：文字里大写的 _XHHHH_ 写法报错，见 describeReadError。
//   xlsxBlankUncachedFormulas：没有保存计算结果的公式一律读成空白，由 assertFormulasComputed 报错。
const READER_OPTIONS = Object.freeze({
  csvRejectInvalidUtf8: true, csvRejectAmbiguousQuotes: true, xlsxRejectUppercaseEscape: true, xlsxBlankUncachedFormulas: true
});

// xlsx 文字里大写的 _XHHHH_ 写法（如 AC_X0041_01）：读取库会把它解成另一个字（ACA01），Excel 自己只写小写的。
//   无从判断原文是哪一个，两个不同的标识可能读成同一个值、分到同一组，所以读到就不处理这份文件。
//   读取层只给出那段写法与（能确定时的）位置，这里换成给使用者看的说明。
function describeReadError(error, fileName, suffix = '') {
  const context = error && error.context;
  const fragment = context && typeof context.ambiguousEscape === 'string' ? context.ambiguousEscape : '';
  if (!fragment) return error;
  const where = context.sheetName && Number.isInteger(context.rowIndex) && Number.isInteger(context.columnIndex)
    ? `位置：sheet「${context.sheetName}」的单元格 ${columnLetters(context.columnIndex)}${context.rowIndex}`
    : `可在 Excel 里按 Ctrl+F 查找「${fragment}」定位（查找时勾选「区分大小写」）`;
  return Object.assign(new TableFileRunError(
    `文件「${fileName}」里有文字含「${fragment}」这样的写法，软件无法确定它的原文，这份文件不处理${suffix}`,
    [
      where,
      `「${fragment}」可能就是这几个字符，也可能代表另一个字；读错会把不同的值当成同一个。`,
      '如果它就是这几个字符：请用 Excel 打开这份文件，另存为「CSV UTF-8（逗号分隔）」后导入 csv。'
    ],
    'TABLE_FILE_TEXT_AMBIGUOUS_ESCAPE'
  ), { cause: error });
}

// 输入文件在处理途中变了，读到的说不准是哪一份。
function inputChangedError(fileName, what = '被改动过') {
  return new TableFileRunError(
    `文件「${fileName}」在处理途中${what}${FAILURE_SUFFIX}`,
    ['请确认文件内容无误、没有别的程序正在写它，再重新导入并运行。'],
    'TABLE_FILE_INPUT_CHANGED'
  );
}

// xlsx 里写了公式却没有保存计算结果的单元格（程序生成、没经 Excel 重算过的文件）：读取层读不到值，当成空白
//   （xlsxBlankUncachedFormulas：声明为文本类型的也一样，否则会读成空文本，与「结果就是空文本」分不开）。
const isUncomputedFormula = (cell) => Boolean(cell) && cell.hasFormula === true && cell.cellType === 'blank';
// 共享读取层按「匹配用的文本」判断空行；xls 的错误值、未计算的公式在那里是空文本，只含这类单元格的行会被当成空行丢掉。
//   本模块把这样的行也算作有内容：错误值照原文输出并在求和时计数，未计算的公式在 onDataRow 里报错。
const hasContentBeyondMatchText = (row) => Array.isArray(row && row.cells)
  && row.cells.some((cell) => Boolean(cell) && (cell.cellType === 'error' || isUncomputedFormula(cell)));

// 一行里只要有未计算的公式就报错并指出单元格（表头行、数据行都查）。
function assertFormulasComputed(cells, fallbackFileName, suffix = '') {
  if (!Array.isArray(cells)) return;
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    if (!isUncomputedFormula(cell)) continue;
    const where = Number.isInteger(cell.rowIndex) ? `${columnLetters(cell.columnIndex)}${cell.rowIndex}` : `第 ${cell.columnIndex + 1} 列`;
    throw new TableFileRunError(
      `文件「${cell.sourceFile ? path.basename(cell.sourceFile) : (fallbackFileName || '')}」里有公式没有保存计算结果，读不到它的值${suffix}`,
      [
        `位置：sheet「${cell.sourceSheet || ''}」的单元格 ${where}`,
        '这类文件通常由程序直接生成、没有经过 Excel 计算。请用 Excel 打开并保存一次（Excel 会把公式的结果一并存进去），再重新导入。'
      ],
      'TABLE_FILE_FORMULA_UNCOMPUTED'
    );
  }
}

// csv 的列错了位（判定见 csv-shape.js）：整次失败，指出是哪一行。
function csvMisalignedError(fileName, { rowIndex, extra, rowCount, firstRowIndex, everyRow = true }) {
  return rowIndex ? new TableFileRunError(
    `文件「${fileName}」第 ${rowIndex} 行比表头多出 ${extra} 列，这一行的值可能都错了位，本次没有输出任何文件`,
    [
      '行号不算空行。通常是金额（如 1,234.56）或说明文字里的逗号没有加引号，读出来多拆成了一列；照这样处理，金额会算到别的列上。',
      '请重新导出这份文件；只有个别行这样时，也可以用记事本打开，给该行含逗号的内容加上一对引号后重新导入。',
      '多出来的如果是有用的列，请在表头行补上列名，再到「流程设置」里重新读取样例文件。'
    ],
    'TABLE_FILE_CSV_MISALIGNED'
  ) : new TableFileRunError(
    everyRow
      ? `文件「${fileName}」每一行都比表头多出 ${extra} 列，而且都有像是被逗号拆开的数字，本次没有输出任何文件`
      : `文件「${fileName}」有 ${rowCount} 行比表头多出 ${extra} 列（第一处是第 ${firstRowIndex} 行，不算空行），而且都有像是被逗号拆开的数字，本次没有输出任何文件`,
    [
      '通常是金额（如 1,234.56）里的逗号没有加引号，读出来多拆成了一列。请重新导出这份文件，让含逗号的内容带上引号。',
      '如果只是行末多写了逗号、各列并没有错位：请用记事本打开，在表头行的末尾补上同样个数的逗号后重新导入。'
    ],
    'TABLE_FILE_CSV_MISALIGNED'
  );
}

function columnLetters(columnIndex) {
  let value = Number(columnIndex) + 1;
  let letters = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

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
  let byColumn = null; // 省略了空单元格、位置对不上列号的行：按列号建的索引，整行取值共用，不逐列从头找
  let trimmed = [];
  let raw = [];
  function indexOf(column) {
    const direct = cells[column];
    if (direct && direct.columnIndex === column) return column;
    if (byColumn === null) {
      byColumn = new Map();
      for (let index = 0; index < cells.length; index += 1) {
        const cell = cells[index];
        if (cell && !byColumn.has(cell.columnIndex)) byColumn.set(cell.columnIndex, index);
      }
    }
    const index = byColumn.get(column);
    return index === undefined ? -1 : index;
  }
  return {
    reset(row) {
      cells = row && Array.isArray(row.cells) ? row.cells : [];
      byColumn = null;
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

// 与明细文件里内嵌的数透 sheet 一致：文本按 Excel 的写法编码（如「_x0042_」这样的字面量要转义，否则会被 Excel 读成另一个字）。
function summaryWorkbookRows(rows) {
  return rows.map((line) => line.map((value) => {
    if (value == null) return null;
    return typeof value === 'string' ? encodeExcelStXstring(assertExcelCellTextLength(value)) : value;
  }));
}

async function writeSummaryWorkbook(savePath, sheets) {
  const workbook = new ExcelJS.Workbook();
  for (const sheet of sheets) {
    const worksheet = workbook.addWorksheet(sheet.name);
    for (const line of summaryWorkbookRows(sheet.rows)) worksheet.addRow(line);
  }
  // 等到文件句柄关闭再算写完（见 workbook-file.js）。
  return writeWorkbookFile(workbook, savePath);
}

// 明细 xlsx 按 1900 日期系统写出。写出器按整条格式判断：带日期、时间写法的数字当成日期（1904 工作簿的加 1462 天），
//   不做长数字保护。只有日历日期这样处理；时长、当天时刻保留原来的数值与格式；分段格式里按数字那一段显示（或看不出用哪一段）的数，
//   与普通数字一样做精度分类，超过 15 位有效数字的按文本保留原文（release/v3.2.33 审查第 4 轮：两个 18 位账号原来写成同一个数）。
function projectDetailCell(cell, warningCollector) {
  if (cell && cell.cellType === 'number' && cell.outputValue === undefined
    && classifyExcelNumberFormat(cell.sourceFormat || 'General').isDateLike && !isCalendarDateNumber(cell)) {
    if (isTimeNumber(cell)) return { value: Number(cell.rawLexicalValue) };
    const numeric = classifyNumericLexical(cell.rawLexicalValue, cell.sourceFormat);
    if (!numeric) return { value: String(cell.rawLexicalValue == null ? '' : cell.rawLexicalValue), numFmtOverride: '@' };
    return { value: numeric.outputValue, numFmtOverride: numeric.numFmt };
  }
  return defaultProjectCell(cell, warningCollector);
}

/**
 * 一个输出文件：明细写出器 + 该文件自己的数透累加器。run 见 openFlowRun；writerOptions 为 xlsx 写出器的附加选项。
 * emit(row, access)：row 是（可能已按字段格式改写的）来源行。onWriteFailure(error)：写盘失败时马上通知一次。
 */
function createSink(run, { kind, baseName }, { onWriteFailure, ...writerOptions } = {}) {
  const { compiled: { format, headers, pivots, columnOf }, headerInfo, directory: { pendingDir: directory } } = run;
  const fileName = `${baseName}.${format}`;
  const savePath = path.join(directory, fileName);
  const accumulators = pivots.map((pivot) => createPivotAccumulator(pivot, columnOf, run.pivotBudget));
  let pivotResults = null;
  const collectPivots = () => {
    if (!pivotResults) {
      pivotResults = accumulators.map((accumulator) => accumulator.result());
      accumulators.length = 0;
    }
    return pivotResults;
  };
  const writtenPivots = () => collectPivots().filter((result) => result.status === 'ok');
  // 数透表的内容只交出一次：几个文件同时收尾时，写完的不再占内存。
  const takeSummarySheets = () => writtenPivots().map((result) => {
    const { rows } = result;
    result.rows = [];
    return { name: result.sheetName, rows };
  });
  let rowCount = 0;

  const writer = format === 'csv'
    ? createCsvWriter({ savePath, headers, onWriteFailure })
    : createToolboxOutputWriter({
      savePath,
      normalizedHeaders: headers,
      rawHeaderCells: headerInfo.rawHeaderCells,
      headerRow: headerInfo.headerRow,
      layoutBaseline: headerInfo.sheetMeta,
      sourceRegistryResolver: run.resolver,
      sheetBaseName: DETAIL_SHEET_BASE_NAME,
      projectCell: projectDetailCell,
      auxiliarySheets: takeSummarySheets,
      onSheetVerified: run.addVerifiedRows,
      onWriteFailure,
      ...writerOptions
    });
  const extraFiles = [];

  return {
    kind,
    baseName,
    fileName,
    writer,
    accumulators,
    get rowCount() { return rowCount; },
    // 行由处理线程写出时，只在这里记行数。
    addRows(count) { rowCount += count; },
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
        const sheets = takeSummarySheets();
        if (sheets.length > 0) {
          const summaryName = `${baseName}${SUMMARY_SUFFIX}.xlsx`;
          const summaryPath = path.join(directory, summaryName);
          extraFiles.push(summaryPath);
          const byteSize = await writeSummaryWorkbook(summaryPath, sheets);
          outputs.push({ fileName: summaryName, kind: OUTPUT_KINDS.SUMMARY, byteSize, sheetCount: sheets.length, rowCount: 0 });
        }
      } else {
        const result = await writer.commitAndValidate();
        // 写出器报的是明细 sheet 数；台账记整个文件的 sheet 数，加上实际写出的数透 sheet。
        outputs.push({ fileName, kind, byteSize: result.byteSize, sheetCount: result.sheetCount + writtenPivots().length, rowCount: result.dataRowCount });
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

/**
 * 输入在处理之前的检查，先后固定：每张表的表头、每一行的列数（只有 csv）、公式的计算结果。通过的行计入 run.inputRowCount。
 */
function createInputCheck(run) {
  const { amountColumns, keyColumns } = run.compiled;
  let csvShape = null; // 正在读的是 csv 时，逐行核对列数
  return {
    // isCsv：xlsx、xls 的单元格自带坐标，不会因为逗号错位，只核对 csv。
    sheetHeader(info, isCsv) {
      run.checkSheetHeader(info);
      csvShape = isCsv ? createCsvShapeCheck({ headerWidth: info.rawHeaderCells.length, amountColumns, keyColumns }) : null;
    },
    dataRow(row) {
      const misaligned = csvShape && csvShape.addRow(row.cells, row.rowIndex, row.quotedColumns);
      if (misaligned) throw csvMisalignedError(run.activeFileName, misaligned);
      assertFormulasComputed(row.cells, run.activeFileName, FAILURE_SUFFIX);
      run.inputRowCount += 1;
    },
    // 一份文件的行都看完之后调用。
    endInput() {
      const shape = csvShape && csvShape.finish();
      csvShape = null;
      if (shape) run.addCsvShape(shape);
    }
  };
}

/**
 * 数据行写出之前的换算，只检查、不写出：内容写不进单元格（如文字太长）时报的错与写出时相同。
 */
function createRowCheck({ format, formats, wantsMerged, fieldMode, matchGroup }) {
  const access = createRowAccess();
  const projector = format === 'xlsx' ? createRowProjector({ projectCell: projectDetailCell }) : null;
  return (sourceRow) => {
    access.reset(sourceRow);
    // 不会写进任何输出文件的行不做换算（同 engine.js 的 onDataRow）。
    if (!wantsMerged && fieldMode && matchGroup(access) < 0) return;
    const row = formats.length > 0 ? applyFieldFormats(sourceRow, access, formats, new Map()) : sourceRow;
    if (projector) projector.project(row);
  };
}

// csv 的表头各列写的是什么，用来核对几遍读到的是不是同一个表头。不必比行号：没有内容的行读取时就跳过、不计行号，表头总在第 1 行。
function headerRowText({ cells }) {
  return JSON.stringify(cells.map(({ rawLexicalValue }) => rawLexicalValue));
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

/** 把流程编译成按列号取值的形式。结果只取决于流程，各线程各自编译一份。 */
function compileFlow({ chain, config }) {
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
  const fieldMode = Boolean(split && split.mode === SPLIT_MODES.FIELD);
  const rowsMode = Boolean(split && split.mode === SPLIT_MODES.ROWS);
  const matchGroup = fieldMode ? compileGroupMatcher(split.groups, columnOf) : null;
  const unmatchedFields = fieldMode
    ? [...new Set(split.groups.flatMap((group) => group.conditions.map((condition) => condition.field)))]
      .sort((left, right) => columnOf(left) - columnOf(right))
    : [];
  const unmatchedColumns = unmatchedFields.map(columnOf);
  // 需要逐行取值的场合；纯合并成 xlsx 且没有字段格式与数透表时整行直通。
  const needsAccess = format === 'csv' || formats.length > 0 || config.pivots.length > 0 || fieldMode;
  // 要当数字用的列：求和字段与格式指定为「数字」的字段。核对 csv 的金额有没有被逗号拆开时用（见 csv-shape.js）。
  const amountColumns = [...new Set([
    ...formats.filter((item) => item.type === 'number').map((item) => item.column),
    ...config.pivots.flatMap((pivot) => pivot.valueFields).filter((value) => value.agg === 'sum').map((value) => columnOf(value.field))
  ])];
  // 分组、数透用到的其余列：读错了列，分组会选错行、数透会归错组。
  const keyColumns = [...new Set([
    ...unmatchedColumns,
    ...config.pivots.flatMap((pivot) => [
      ...pivot.rowFields, ...(pivot.columnField ? [pivot.columnField] : []),
      ...pivot.filters.map((filter) => filter.field), ...pivot.valueFields.map((value) => value.field)
    ]).map(columnOf)
  ])].filter((column) => !amountColumns.includes(column));
  return {
    headers, columnOf, format, formats, split, wantsMerged, fieldMode, rowsMode, matchGroup,
    unmatchedFields, unmatchedColumns, needsAccess, amountColumns, keyColumns, pivots: config.pivots
  };
}

/** 未命中任何分组的行：按各字段的取值组合计数，最多分开记 MAX_UNMATCHED_COMBOS_TRACKED 种，其余只计行数。 */
function createUnmatchedCounter(columns, limit = MAX_UNMATCHED_COMBOS_TRACKED) {
  const combos = new Map();
  let rowCount = 0;
  let overflowRows = 0;
  const add = (key, count, valuesOf) => {
    rowCount += count;
    const seen = combos.get(key);
    if (seen !== undefined) seen.rowCount += count;
    // 留到最后的取值另存一份，不让整块读取内容跟着留在内存里（同 pivot.js）。
    else if (combos.size < limit) combos.set(detachString(key), { values: valuesOf().map(detachString), rowCount: count });
    else overflowRows += count;
  };
  return {
    get rowCount() { return rowCount; },
    get comboCount() { return combos.size; },
    get overflowRows() { return overflowRows; },
    addRow(access) { add(compositeKey(access, columns), 1, () => columns.map((column) => access.text(column))); },
    // 一块数据里各组合首次出现的先后与行数；按块的先后并入，与逐行计数的结果相同。
    list: () => [...combos].map(([key, { values, rowCount: count }]) => [key, values, count]),
    merge(list) { for (const [key, values, count] of list) add(key, count, () => values); },
    // 行数多的在前；行数相同的按各字段的值排，结果固定。
    top() {
      const compareValues = (left, right) => {
        const index = left.findIndex((value, position) => value !== right[position]);
        return index < 0 ? 0 : (left[index] < right[index] ? -1 : 1);
      };
      return [...combos.values()]
        .sort((left, right) => right.rowCount - left.rowCount || compareValues(left.values, right.values))
        .slice(0, UNMATCHED_COMBOS_REPORTED);
    }
  };
}

/**
 * 开始一次运行：核对输入、编译流程、建好临时文件夹。读取与写出由各引擎负责，其余都在这里。
 * 参数同 engine.js 的 runFlow；directory 为调用方已经建好的文件夹（createRunDirectory 的结果），不传时在这里建。
 * complete() 给出运行结果，还要由 publishRun 改成正式名称；fail(error, sinks) 清理后返回要抛出的错误（带 runContext）。
 * 文件夹由谁建就由谁删，只删一次：删掉之后这个名字可能马上被别人用上（几台电脑共用一个输出目录），再删就会删掉别人的文件。
 */
async function openFlowRun({ flow, filePaths, outputDir, runStamp, directory: givenDirectory, inputVersions, cancelToken, onProgress }) {
  const sources = sortFilePathsNaturally(Array.isArray(filePaths) ? filePaths.filter(Boolean) : []);
  if (sources.length === 0) throw new TableFileRunError('没有选择输入文件');
  if (flow.chain === CHAINS.SPLIT && sources.length !== 1) {
    throw new TableFileRunError('「拆分」流程一次只处理 1 个文件；要处理多个文件请改用「合并 → 拆分」流程');
  }
  const compiled = compileFlow(flow);
  const { headers, split, wantsMerged, unmatchedFields } = compiled;
  const directory = givenDirectory || await createRunDirectory(outputDir, flow.name, runStamp);
  const { pendingDir } = directory;

  // 输入清单一开始就按处理顺序列全：中途失败或取消时，执行记录里也能看到哪些文件没读到、当前文件读了多少行。
  const inputs = sources.map((filePath) => ({ fileName: path.basename(filePath), byteSize: 0, sheetCount: 0, rowCount: 0 }));
  const outputs = [];
  const pivotReports = [];
  const suspectedSplits = [];
  const csvTrailingColumns = []; // 每行末尾都多出空列、按多余分隔符处理的 csv
  let activeInput = null;
  let activeRowsBefore = 0;
  let currentFileIndex = 0;
  let lastProgressAt = 0;
  let finishedBytes = 0; // 已处理完的输入文件的大小合计
  let verifiedRowCount = 0;
  let phase = 'reading';
  const measureProgress = createProgressMeter({ verifiesOutput: compiled.format === 'xlsx' });
  const shareOf = (part, whole) => (whole > 0 ? Math.min(1, part / whole) : 0);

  const run = {
    compiled,
    sources,
    inputs,
    directory,
    resolver: new Map(),
    pivotBudget: createPivotBudget(),
    nonNumeric: new Map(),
    unmatched: createUnmatchedCounter(compiled.unmatchedColumns),
    // 第一个可见非空 sheet 的表头，全部输出文件的表头、列宽与样式都照它。
    headerInfo: null,
    inputRowCount: 0,
    splitRowCount: 0,
    activeShare: 0, // 正在处理的文件大约已读的比例
    finishedOutputs: 0, // 已收尾的输出文件数
    get activeFileName() { return activeInput ? activeInput.fileName : ''; },
    // 各输入文件到目前为止读到的行数；正在读的那一份还不完整。
    inputsSoFar: () => inputs.map((input) => (input === activeInput ? { ...input, rowCount: run.inputRowCount - activeRowsBefore } : input)),

    assertNotCancelled() { if (cancelToken.cancelled) throw cancelledError(); },

    // share（总进度）、rowsPerSecond、remainingMs 见 progress-meter.js，后两项估不出来时没有。nextPhase：进入哪个阶段，不传时阶段不变。
    reportProgress(nextPhase = phase, force = false) {
      phase = nextPhase;
      const now = Date.now();
      if (!force && now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
      lastProgressAt = now;
      const activeBytes = activeInput ? activeInput.byteSize * run.activeShare : 0;
      const readShare = phase === 'finishing' ? 1 : shareOf(finishedBytes + activeBytes, inputs.reduce((sum, input) => sum + input.byteSize, 0));
      // 按行数拆分时一边读一边收尾，写出的全核对过也只对应已读的那一部分。没有要核对的行（全部未命中）时，开始收尾就算核对完。
      const rowsToVerify = (wantsMerged ? run.inputRowCount : 0) + run.splitRowCount;
      const verifiedShare = rowsToVerify > 0 ? shareOf(verifiedRowCount, rowsToVerify) * readShare : Number(phase === 'finishing');
      onProgress({
        phase,
        fileIndex: currentFileIndex,
        fileCount: sources.length,
        fileName: sources[Math.min(currentFileIndex, sources.length) - 1] ? path.basename(sources[Math.min(currentFileIndex, sources.length) - 1]) : '',
        rowCount: run.inputRowCount,
        outputFileCount: run.finishedOutputs,
        ...measureProgress({ rowCount: run.inputRowCount, readShare, verifiedShare })
      });
    },
    // 写完的工作表每回读核对完一张调用一次。大文件的回读要好几分钟，取消在这里也能生效。
    addVerifiedRows(rowCount) {
      run.assertNotCancelled();
      verifiedRowCount += rowCount;
      run.reportProgress();
    },

    async measureInputs() {
      for (let index = 0; index < sources.length; index += 1) {
        // 读不到大小的文件留 0，真正读取时会报出具体原因。
        // eslint-disable-next-line no-await-in-loop
        try { inputs[index].byteSize = (await fs.promises.stat(sources[index])).size; } catch (_statError) { /* 见上 */ }
        run.assertNotCancelled();
      }
    },

    beginInput() {
      currentFileIndex += 1;
      run.reportProgress('reading', true);
      activeInput = inputs[currentFileIndex - 1];
      activeRowsBefore = run.inputRowCount;
      run.activeShare = 0;
    },
    // 这份文件应当还是点运行时的那一份：等内存、处理、改用一个线程重做的途中换过的话，输出的就不是用户选的那一批了。
    async assertInputUnchanged(filePath) {
      if (!inputVersions) return;
      const version = await inputVersion(filePath, run.assertNotCancelled);
      if (!version) throw inputChangedError(path.basename(filePath), '读不到了');
      if (!isSameVersion(version, inputVersions.get(filePath))) throw inputChangedError(path.basename(filePath));
    },
    // 当前文件要从头再看一遍，只为找出错在哪里：读到的行数、工作表数重新计。没有找到时调用返回的函数，照原来的记。
    restartInput() {
      const { inputRowCount } = run;
      const { sheetCount } = activeInput;
      run.inputRowCount = activeRowsBefore;
      activeInput.sheetCount = 0;
      return () => {
        run.inputRowCount = inputRowCount;
        activeInput.sheetCount = sheetCount;
      };
    },
    endInput(sheetCount) {
      activeInput.sheetCount = Number(sheetCount) || 0;
      activeInput.rowCount = run.inputRowCount - activeRowsBefore;
      finishedBytes += activeInput.byteSize;
      activeInput = null;
    },

    checkSheetHeader(info) {
      // 表头行里的未计算公式同样读不到（那一列的列名会变成空的），先于表头核对拦住。
      assertFormulasComputed(info.rawHeaderCells, info.sourceFile, FAILURE_SUFFIX);
      if (!headersMatch(headers, info.headers)) {
        throw new TableFileRunError(
          `文件「${info.sourceFile}」的 sheet「${info.sheetName}」表头与流程要求的不一致，本次没有输出任何文件`,
          [...describeHeaderDifference(headers, info.headers), '流程要求每个可见非空 sheet 的表头完全一致（列名、列序、大小写）。'],
          'TABLE_FILE_HEADER_MISMATCH'
        );
      }
      if (activeInput) activeInput.sheetCount += 1;
    },

    // 一份 csv 全部行看完后的列数核对结果（csv-shape.js 的 finish）。
    addCsvShape({ misaligned, suspected, trailing }) {
      if (misaligned) throw csvMisalignedError(activeInput.fileName, misaligned);
      if (suspected.rowCount > 0) suspectedSplits.push({ fileName: activeInput.fileName, ...suspected });
      if (trailing > 0) csvTrailingColumns.push({ fileName: activeInput.fileName, extra: trailing });
    },

    addOutputs(result) {
      outputs.push(...result.outputs);
      pivotReports.push(...result.pivots);
    },

    // 全部输出收尾之后：核对行数守恒（硬校验，不守恒按失败处理），给出运行结果。
    complete() {
      const { inputRowCount } = run;
      const unmatchedRowCount = run.unmatched.rowCount;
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
          && (!split || splitOutputRowCount === run.splitRowCount)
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
      run.assertNotCancelled();
      return {
        inputs,
        outputs,
        inputRowCount,
        outputRowCount: split ? splitOutputRowCount : mergedRowCount,
        unmatchedRowCount,
        detail: {
          conservation,
          unmatched: {
            rowCount: unmatchedRowCount,
            fields: unmatchedFields,
            combos: run.unmatched.top(),
            comboCount: run.unmatched.comboCount,
            untrackedRowCount: run.unmatched.overflowRows
          },
          nonNumeric: [...run.nonNumeric].map(([field, count]) => ({ field, count })),
          suspectedSplits,
          csvTrailingColumns,
          pivots: pivotReports,
          emptyOutputs: detailOutputs.filter((output) => output.kind === OUTPUT_KINDS.GROUP && output.rowCount === 0)
            .map((output) => output.fileName)
        }
      };
    },

    // 整批清理，返回要抛出的错误。sinks：还没收尾的输出文件。文件夹是调用方建的时，由调用方删除并补上没清干净的说明。
    async fail(error, sinks) {
      const cleanupErrors = [];
      for (const sink of sinks) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await sink.abort();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError.message || String(cleanupError));
        }
      }
      // 中途某个文件一时删不掉、随后整个文件夹删掉了，不算没清理干净。
      const leftover = givenDirectory ? '' : await removeRunDirectory(pendingDir);
      if (leftover) cleanupErrors.push(leftover);
      else cleanupErrors.length = 0;
      const finalError = cancelToken.cancelled && !(error instanceof TableFileRunError && error.code === 'TABLE_FILE_CANCELLED')
        ? cancelledError()
        : (error && typeof error === 'object' ? error : new Error(String(error)));
      finalError.runContext = { inputs: run.inputsSoFar(), inputRowCount: run.inputRowCount, cleanupErrors, pendingDir: cleanupErrors.length > 0 ? pendingDir : '' };
      return finalError;
    }
  };
  return run;
}

module.exports = {
  FAILURE_SUFFIX,
  OUTPUT_KINDS,
  PENDING_SUFFIX,
  READER_OPTIONS,
  SUMMARY_SUFFIX,
  TableFileRunError,
  applyFieldFormats,
  assertFormulasComputed,
  cancelledError,
  compileFlow,
  createInputCheck,
  createRowAccess,
  createRowCheck,
  createSink,
  createUnmatchedCounter,
  csvMisalignedError,
  describeReadError,
  hasContentBeyondMatchText,
  headerRowText,
  inputChangedError,
  openFlowRun,
  projectDetailCell
};
