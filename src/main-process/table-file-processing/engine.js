'use strict';

// v3.2.33：表格文件数据处理的单遍分流引擎（在后台线程里运行）。
//   输入文件按文件名自然排序逐个流式读取，每一行同时送往合并输出、分组 / 按行数输出与各自的数透累加器；
//   所有输出先写进「…​.处理中」子文件夹，全部收尾并核对行数守恒后才改成正式名称，失败或取消时整个删除。

const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { streamMergeInputFile } = require('../toolbox-merge-io');
const { detectToolboxInputKind } = require('../toolbox-input-kind');
const { createOutputBackpressureHook, createRowProjector, createToolboxOutputWriter, defaultProjectCell } = require('../toolbox-output-writer');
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
const { writeWorkbookFile } = require('./workbook-file');

const PENDING_SUFFIX = PENDING_DIR_SUFFIX;
const SUMMARY_SUFFIX = '_汇总';
const MAX_ROW_SPLIT_FILES = 1000;
const MAX_UNMATCHED_COMBOS_TRACKED = 10000;
const UNMATCHED_COMBOS_REPORTED = 20;
const PROGRESS_INTERVAL_MS = 500;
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
 * 一个输出文件：明细写出器 + 该文件自己的数透累加器。
 * emit(row, access)：row 是（可能已按字段格式改写的）来源行。
 */
function createSink({ kind, baseName, format, directory, headers, headerInfo, resolver, pivots, columnOf, budget, rowProjector }) {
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
      projectCell: projectDetailCell,
      rowProjector,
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
        // 写出器报的是明细 sheet 数；台账记整个文件的 sheet 数，加上实际写出的数透 sheet。
        outputs.push({ fileName, kind, byteSize: result.byteSize, sheetCount: result.sheetCount + summarySheets().length, rowCount: result.dataRowCount });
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

// 取得本次运行自己的临时文件夹：非递归创建，已存在（别的任务刚建的也算）就换下一个名字。
//   这样失败清理时整个删除的一定是本次运行自己建的文件夹。
async function createRunDirectory(outputDir, flowName, runStamp) {
  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    const name = suffix === 1 ? `${flowName}_${runStamp}` : `${flowName}_${runStamp}_${suffix}`;
    const finalDir = path.join(outputDir, name);
    const pendingDir = `${finalDir}${PENDING_SUFFIX}`;
    if (fs.existsSync(finalDir)) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.mkdir(pendingDir);
      return { finalDir, pendingDir };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
    }
  }
  throw new TableFileRunError('输出目录下同名的子文件夹太多，请换一个目录');
}

/**
 * 执行一个流程。
 * flow：{ name, chain, config }（flow-config 规整后的）；filePaths：输入文件；outputDir：用户选的目录；
 * runStamp：yyyyMMdd_HHmmss；cancelToken：{ cancelled }；onProgress：进度回调；renameDirectory：把临时文件夹改成正式名称（测试可替换）。
 * directRows：xlsx 的数据行直接生成文字；false 时逐格经 ExcelJS（v3.2.37 的写法，供新旧对照测试用，两种写法的内容相同）。
 * 成功返回运行结果；失败抛错，错误上带 runContext.inputs（已读到的输入文件信息）。
 */
async function runFlow({
  flow, filePaths, outputDir, runStamp, cancelToken = { cancelled: false }, onProgress = () => {}, renameDirectory = renameWithRetry,
  directRows = true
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

  const { finalDir, pendingDir } = await createRunDirectory(outputDir, flowName, runStamp);

  const resolver = new Map();
  const budget = createPivotBudget();
  const access = createRowAccess();
  // 所有输出共用一个：同一行写进合并文件和分组文件时，取值与文字只算一次。
  const rowProjector = format === 'xlsx' && directRows ? createRowProjector({ projectCell: projectDetailCell }) : null;
  const nonNumeric = new Map();
  const unmatchedCombos = new Map();
  // 输入清单一开始就按处理顺序列全：中途失败或取消时，执行记录里也能看到哪些文件没读到、当前文件读了多少行。
  const inputs = sources.map((filePath) => ({ fileName: path.basename(filePath), byteSize: 0, sheetCount: 0, rowCount: 0 }));
  let activeInput = null;
  let activeRowsBefore = 0;
  let csvShape = null; // 正在读的是 csv 时，逐行核对列数
  const suspectedSplits = [];
  const csvTrailingColumns = []; // 每行末尾都多出空列、按多余分隔符处理的 csv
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
      pivots: config.pivots, columnOf, budget, rowProjector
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
    // 表头行里的未计算公式同样读不到（那一列的列名会变成空的），先于表头核对拦住。
    assertFormulasComputed(info.rawHeaderCells, info.sourceFile, '，本次没有输出任何文件');
    if (!headersMatch(headers, info.headers)) {
      throw new TableFileRunError(
        `文件「${info.sourceFile}」的 sheet「${info.sheetName}」表头与流程要求的不一致，本次没有输出任何文件`,
        [...describeHeaderDifference(headers, info.headers), '流程要求每个可见非空 sheet 的表头完全一致（列名、列序、大小写）。'],
        'TABLE_FILE_HEADER_MISMATCH'
      );
    }
    if (activeInput) activeInput.sheetCount += 1;
    // xlsx、xls 的单元格自带坐标，不会因为逗号错位，只核对 csv。
    csvShape = detectToolboxInputKind(info.sourceFilePath) === 'csv'
      ? createCsvShapeCheck({ headerWidth: info.rawHeaderCells.length, amountColumns, keyColumns })
      : null;
    if (headerInfo) return;
    headerInfo = info;
    if (wantsMerged) mergedSink = newSink(OUTPUT_KINDS.MERGED, flowName);
    if (fieldMode) groupSinks = split.groups.map((group) => newSink(OUTPUT_KINDS.GROUP, group.fileName));
  };

  const onDataRow = (sourceRow) => {
    const misaligned = csvShape && csvShape.addRow(sourceRow.cells, sourceRow.rowIndex, sourceRow.quotedColumns);
    if (misaligned) throw csvMisalignedError(activeInput.fileName, misaligned);
    assertFormulasComputed(sourceRow.cells, activeInput ? activeInput.fileName : '', '，本次没有输出任何文件');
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
      const key = compositeKey(access, unmatchedColumns);
      const seen = unmatchedCombos.get(key);
      if (seen !== undefined) seen.rowCount += 1;
      else if (unmatchedCombos.size < MAX_UNMATCHED_COMBOS_TRACKED) {
        // 留到最后的取值另存一份，不让整块读取内容跟着留在内存里（同 pivot.js）。
        unmatchedCombos.set(detachString(key), { values: unmatchedColumns.map((column) => detachString(access.text(column))), rowCount: 1 });
      } else unmatchedOverflowRows += 1;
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
    for (let index = 0; index < sources.length; index += 1) {
      // 读不到大小的文件留 0，真正读取时会报出具体原因。
      // eslint-disable-next-line no-await-in-loop
      try { inputs[index].byteSize = (await fs.promises.stat(sources[index])).size; } catch (_statError) { /* 见上 */ }
      if (cancelToken.cancelled) throw cancelledError();
    }
    for (const filePath of sources) {
      currentFileIndex += 1;
      reportProgress('reading', true);
      activeInput = inputs[currentFileIndex - 1];
      activeRowsBefore = inputRowCount;
      // eslint-disable-next-line no-await-in-loop
      const summary = await streamMergeInputFile(filePath, {
        onSheetHeader,
        onDataRow,
        sourceRegistryResolver: resolver,
        cancelToken,
        afterBatch,
        readerOptions: READER_OPTIONS,
        isExtraMeaningfulRow: hasContentBeyondMatchText
      }).catch((readError) => { throw describeReadError(readError, activeInput.fileName, '，本次没有输出任何文件'); });
      if (csvShape) {
        const { misaligned, suspected, trailing } = csvShape.finish();
        csvShape = null;
        if (misaligned) throw csvMisalignedError(activeInput.fileName, misaligned);
        if (suspected.rowCount > 0) suspectedSplits.push({ fileName: activeInput.fileName, ...suspected });
        if (trailing > 0) csvTrailingColumns.push({ fileName: activeInput.fileName, extra: trailing });
      }
      activeInput.sheetCount = Number(summary.nonEmptySheetCount) || 0;
      activeInput.rowCount = inputRowCount - activeRowsBefore;
      activeInput = null;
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

    // 行数多的在前；行数相同的按各字段的值排，结果固定。
    const compareValues = (left, right) => {
      const index = left.findIndex((value, position) => value !== right[position]);
      return index < 0 ? 0 : (left[index] < right[index] ? -1 : 1);
    };
    const combos = [...unmatchedCombos.values()]
      .sort((left, right) => right.rowCount - left.rowCount || compareValues(left.values, right.values))
      .slice(0, UNMATCHED_COMBOS_REPORTED);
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
        suspectedSplits,
        csvTrailingColumns,
        pivots: pivotReports,
        emptyOutputs: detailOutputs.filter((output) => output.kind === OUTPUT_KINDS.GROUP && output.rowCount === 0)
          .map((output) => output.fileName)
      }
    };
  } catch (error) {
    // 读到一半的文件记下已读的行数（不完整）。
    if (activeInput) activeInput.rowCount = inputRowCount - activeRowsBefore;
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
    // 以文件夹最终是否还在为准：中途某个文件一时删不掉、随后整个文件夹删掉了，不算没清理干净。
    //   只有明确查到文件夹已不存在（ENOENT）才算删掉了；查不了（没权限、网络盘断开）时保留提示。
    if (cleanupErrors.length > 0) {
      const gone = await fs.promises.stat(pendingDir).then(() => false, (statError) => Boolean(statError) && statError.code === 'ENOENT');
      if (gone) cleanupErrors.length = 0;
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
