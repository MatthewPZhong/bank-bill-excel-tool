'use strict';

// Amazon Inbounds单管理：读取原始表（.csv / .xlsx）与回导的关联表（.xlsx），校验表头和数据行。
//   csv：必须是 UTF-8 文本（可带 BOM），按 RFC 4180 解析，单元格都是文本；内容其实是 Excel 工作簿的 .csv 直接拒绝。
//   xlsx：用 src/backend/xlsx 的流式读取器只读第一个工作表。按实际单元格读，不看文件声明的使用范围；
//         数值、日期保留文件里的原文，不经浮点或本机时区换算；数字格式一并读出，用来发现“显示值与实际值不同”的标识。
//   两种文件都要求与模板列完全一致：模板列之外有内容的行不当成空行跳过，而是报出行号。
//   返回 { ok: true, ... } 或 { ok: false, message, detailLines }，不抛业务错误。

const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');

const { describeHeaderMismatch, normalizeHeaders } = require('../file-service/header-structure-diff');
const { EXCEL_CELL_TEXT_MAX_UTF16_UNITS, decodeExcelStXstring, encodeExcelStXstring } = require('../xlsx/excel-text');
const { classifyExcelNumberFormat } = require('../xlsx/number-date');
const { openRichWorkbook } = require('../xlsx/rich-workbook');
const { findConditionalNumberFormatCells } = require('./conditional-number-format');
const {
  LEGACY_BATCH_NUMBER_DIGITS,
  LINK_HEADERS,
  LINK_MAX_CONTENT_UNITS,
  LINK_MAX_DATA_ROWS,
  LINK_MAX_FILE_BYTES,
  LINK_TABLE_NAME,
  MAX_DATA_ROWS,
  MAX_FILE_BYTES,
  RAW_HEADERS,
  RAW_MAX_CONTENT_UNITS,
  RAW_TABLE_NAME,
  USD_DECIMALS
} = require('./definitions');
const {
  DECIMAL_PROBLEM,
  batchCellMatchesRef,
  canonicalDecimal,
  decimalLexicalToText,
  excelDecimalProblem,
  excelSerialToIso,
  fileNameRefSuffix,
  formatApprovedOnText,
  isoLexicalToIso,
  normalizeBatchNumber,
  numericLexicalLosesPrecision,
  numericLexicalToDecimal,
  parseApprovedOnText,
  parseDecimal,
  parseLinkRef,
  rawRowFingerprint
} = require('./values');

const MAX_ROW_ERROR_LINES = 50;
const RAW_EXTENSIONS = Object.freeze(['.csv', '.xlsx']);
const LINK_EXTENSIONS = Object.freeze(['.xlsx']);
// 表头行最多看这么多列，足够报出与模板的差异。
const HEADER_SCAN_COLUMNS = 64;
// xlsx 读取预算：只有格式、没有内容的单元格也要逐个扫过，计入总量；单行的原文大小另有上限。
const SCAN_SLACK_CELLS = 2000000;
const MAX_ROW_BYTES = 8 * 1024 * 1024;
const SHARED_STRINGS_MEMORY_BYTES = 64 * 1024 * 1024;
const SHARED_STRINGS_LRU_ENTRIES = 8192;
const REPLACEMENT_CHARACTER = '�';
const TOO_PRECISE_TEXT = '超过 15 位有效数字，Excel 无法精确保存';
const NUMERIC_IDENTIFIER_TOO_LONG_TEXT = '是超过 15 位有效数字的数值，无法确定原来的写法，请把该单元格改成文本后再导入';
// 数值标识整数部分的位数上限：Excel 只保留 15 位有效数字，更长的整数编号末几位已变成 0
const MAX_NUMERIC_IDENTIFIER_INTEGER_DIGITS = 15;
// 数值单元格里的数不是一个 15 位有效数字以内的十进制数：Excel 里看到的是取整后的样子，底下的数更长。
const NUMERIC_NOT_EXACT_TEXT = '超过 15 位有效数字（单元格里的数比显示出来的长，可能带着公式的计算尾差），请用 ROUND 取整或重新输入后再导入';
const OUT_OF_RANGE_TEXT = '超出可保存的数值范围（整数、小数部分各最多 15 位）';
const UNREADABLE_TEXT_HINT = '含无法识别的字符，请把文件另存为 UTF-8 编码的 csv 或 xlsx';

function failure(message, detailLines = []) {
  return { ok: false, message, detailLines };
}

const FS_ERROR_HINTS = Object.freeze({
  ENOENT: '文件不存在或已被移走',
  EACCES: '没有读取权限',
  EPERM: '没有读取权限',
  EBUSY: '文件正被其他程序占用，请关闭后再试',
  EISDIR: '选中的是文件夹，不是文件'
});

// 报错明细只带文件名，不带本机的完整路径。
function errorText(error, filePath) {
  if (error && FS_ERROR_HINTS[error.code]) return FS_ERROR_HINTS[error.code];
  const text = error && error.message ? String(error.message) : String(error);
  return filePath ? text.split(filePath).join(path.basename(filePath)) : text;
}

// 读取中途要整份放弃时抛出（超出行数、超出读取预算），带着要返回的失败结果。
class ReadStop extends Error {
  constructor(result) {
    super(result.message);
    this.result = result;
  }
}

function isZipSignature(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06) || (bytes[2] === 0x07 && bytes[3] === 0x08));
}

function isOleSignature(bytes) {
  return bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
}

function leadingBytes(filePath, count) {
  const descriptor = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(count);
    return buffer.subarray(0, fs.readSync(descriptor, buffer, 0, count, 0));
  } finally {
    fs.closeSync(descriptor);
  }
}

// 逐行接收有内容的行，不攒成整张表：第一行有内容的行当作表头（保留到 HEADER_SCAN_COLUMNS 列）交给 onHeader，
//   之后每行只留模板宽度内的单元格（模板之外第一个有内容的列记在 extraColumn）交给 onRow，处理完就不再留着。
//   完全没有内容的行不进来。onHeader、onRow 可以抛 ReadStop 让读取当场停下。
function createCollector({ width, maxDataRows, maxContentUnits, fileName, onHeader, onRow }) {
  let headerSeen = false;
  let dataRows = 0;
  let contentUnits = 0;
  return {
    add(rowNumber, entries) {
      if (!entries.length) return;
      if (!headerSeen) {
        const cells = [];
        let overflow = false;
        for (const [column, cell] of entries) {
          if (column < HEADER_SCAN_COLUMNS) cells[column] = cell;
          else overflow = true;
        }
        headerSeen = true;
        onHeader({ rowNumber, cells: Array.from(cells, (cell) => cell || null), overflow });
        return;
      }
      if (dataRows >= maxDataRows) throw new ReadStop(failure(`数据行超过 ${maxDataRows} 行：${fileName}`));
      dataRows += 1;
      const cells = new Array(width).fill(null);
      let extraColumn = null;
      for (const [column, cell] of entries) {
        if (column < width) {
          cells[column] = cell;
          contentUnits += (cell.raw || cell.text || cell.lexical || '').length;
        } else if (extraColumn === null || column < extraColumn) {
          extraColumn = column;
        }
      }
      if (contentUnits > maxContentUnits) {
        throw new ReadStop(failure(`文件里的内容过多（单元格内容合计超过 ${maxContentUnits / 1024 / 1024} MB）：${fileName}`));
      }
      onRow({ rowNumber, cells, extraColumn });
    },
    sawHeader() {
      return headerSeen;
    }
  };
}

// RFC 4180：字段可以用双引号包住，里面的引号写成两个；没用引号包住的字段里的引号按原样保留。
//   引号不成对，或闭合引号后面还跟着别的字符时不猜测，返回出问题的记录序号。
//   每读完一条记录就交给 onRow（记录的字段、从 1 起的序号），不攒成整张表：空行当场丢掉，超出行数上限时由 onRow 抛出来立即停。
function parseCsv(content, onRow) {
  const length = content.length;
  let count = 0;
  let row = [];
  let index = 0;
  while (index < length) {
    let value;
    if (content[index] === '"') {
      const parts = [];
      let cursor = index + 1;
      for (;;) {
        const quote = content.indexOf('"', cursor);
        if (quote < 0) return { errorRow: count + 1 };
        parts.push(content.slice(cursor, quote));
        if (content[quote + 1] !== '"') {
          index = quote + 1;
          break;
        }
        parts.push('"');
        cursor = quote + 2;
      }
      value = parts.join('');
      if (index < length && content[index] !== ',' && content[index] !== '\r' && content[index] !== '\n') {
        return { errorRow: count + 1 };
      }
    } else {
      let cursor = index;
      while (cursor < length && content[cursor] !== ',' && content[cursor] !== '\r' && content[cursor] !== '\n') cursor += 1;
      value = content.slice(index, cursor);
      index = cursor;
    }
    row.push(value);
    if (index >= length) break;
    if (content[index] === ',') {
      index += 1;
      if (index >= length) row.push('');
      continue;
    }
    index += content[index] === '\r' && content[index + 1] === '\n' ? 2 : 1;
    count += 1;
    onRow(row, count);
    row = [];
  }
  if (row.length) onRow(row, count + 1);
  return {};
}

function readCsvTable(filePath, { fileName, maxBytes }, collector) {
  const bytes = fs.readFileSync(filePath);
  if (bytes.length > maxBytes) return failure(`文件超过 ${maxBytes / 1024 / 1024} MB：${fileName}`);
  if (isZipSignature(bytes) || isOleSignature(bytes)) {
    return failure(`文件内容是 Excel 工作簿，不是 csv 文本：${fileName}`, ['请在 Excel 中另存为 xlsx 后再导入']);
  }
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_error) {
    return failure(`文件不是 UTF-8 编码：${fileName}`, ['请把文件另存为 UTF-8 编码的 csv 或 xlsx 后再导入']);
  }
  if (content.includes('\u0000')) return failure(`文件内容不是 csv 文本：${fileName}`);
  const parsed = parseCsv(content, (fields, rowNumber) => {
    const entries = [];
    fields.forEach((field, column) => {
      const text = field.trim();
      if (text) entries.push([column, { type: 'text', text }]);
    });
    collector.add(rowNumber, entries);
  });
  if (parsed.errorRow) return failure(`csv 的引号不成对，无法确定单元格内容：${fileName}`, [`第 ${parsed.errorRow} 行`]);
  return null;
}

// 读取器的单元格 → 本模块用的单元格。没有内容的返回 null；公式没有缓存结果的单独标出，不当成空。
function xlsxCell(cell) {
  switch (cell.cellType) {
    case 'text': {
      const raw = String(cell.decodedSemanticValue == null ? '' : cell.decodedSemanticValue);
      const text = raw.trim();
      // 首尾有空格的另留一份原文：关联表的 File Name 要按原样比对（文件名可以以空格开头）。
      if (text) return raw === text ? { type: 'text', text } : { type: 'text', text, raw };
      // 文本公式读出来是空的：可能是结果为空，也可能是文件里根本没存计算结果，读取器分不出来。不当成空白。
      return cell.hasFormula ? { type: 'formula', emptyText: true } : null;
    }
    case 'number':
      return { type: 'number', lexical: String(cell.rawLexicalValue), format: String(cell.sourceFormat || 'General') };
    case 'date':
      return { type: 'date', lexical: String(cell.rawLexicalValue) };
    case 'boolean':
      return { type: 'text', text: cell.decodedSemanticValue ? 'TRUE' : 'FALSE' };
    case 'error':
      return { type: 'error', text: String(cell.decodedSemanticValue == null ? '' : cell.decodedSemanticValue) };
    default:
      return cell.hasFormula ? { type: 'formula' } : null;
  }
}

// 标识列里的数值单元格落在会改数字显示的条件格式里（或条件格式核对不了）：Excel 里看到的不一定是读到的值，不猜，整份拒绝。
//   单元格自身的数字格式在 readIdentifier 里按显示文本核对；条件格式公共读取器读不到，扫描完再单独核对（只在出现数值标识时）。
async function conditionalFormatFailure(filePath, sheetEntryPath, cells, { fileName, headers }) {
  const found = await findConditionalNumberFormatCells(filePath, sheetEntryPath, cells);
  if (!found.cells.length) return null;
  const errors = createRowErrors();
  const reason = found.uncertain
    ? '是数值，无法确认工作表的条件格式会不会改变它的显示'
    : '是数值，所在单元格设了会改变数字显示的条件格式，Excel 里看到的可能不是实际值';
  for (const { rowNumber, column } of found.cells) {
    errors.add(`第 ${rowNumber} 行：${headers[column]} ${reason}，请把该单元格改成文本后再导入`);
  }
  return failure(`数据行校验未通过：${fileName}`, errors.lines());
}

async function readXlsxTable(filePath, { fileName, maxScannedCells, identifierColumns, headers }, collector) {
  if (!isZipSignature(leadingBytes(filePath, 4))) return failure(`不是有效的 xlsx 文件：${fileName}`);
  let workbook;
  try {
    workbook = await openRichWorkbook(filePath, {
      memoryBudgetBytes: SHARED_STRINGS_MEMORY_BYTES,
      lruMaxEntries: SHARED_STRINGS_LRU_ENTRIES,
      maxRowBytes: MAX_ROW_BYTES
    });
  } catch (error) {
    return failure(`无法读取 Excel：${fileName}`, [errorText(error, filePath)]);
  }
  let failed = null;
  const sheetEntryPath = workbook.sheet.entryPath;
  // 数据行里标识列的数值单元格（行号从 1 起、列从 0 起），扫描完核对条件格式
  const numericIdentifierCells = [];
  try {
    if (workbook.date1904) {
      failed = failure(`不支持使用 1904 日期系统的工作簿：${fileName}`);
    } else {
      let scannedCells = 0;
      await workbook.scanSheet(0, (row) => {
        scannedCells += row.cells.length + 1;
        if (scannedCells > maxScannedCells) {
          throw new ReadStop(failure(`工作表里的单元格过多（只有格式的空白单元格也算），请删除多余的行列后再导入：${fileName}`));
        }
        const entries = [];
        for (const cell of row.cells) {
          const value = xlsxCell(cell);
          if (!value) continue;
          entries.push([cell.columnIndex, value]);
          if (value.type === 'number' && row.rowIndex > 1 && identifierColumns.has(cell.columnIndex)) {
            numericIdentifierCells.push({ rowNumber: row.rowIndex, column: cell.columnIndex });
          }
        }
        collector.add(row.rowIndex, entries);
      });
    }
  } catch (error) {
    failed = error instanceof ReadStop ? error.result : failure(`无法读取 Excel：${fileName}`, [errorText(error, filePath)]);
  } finally {
    try {
      await workbook.close();
    } catch (error) {
      // 读取用的临时文件没能清理掉也要说出来；前面已经有失败原因时两个都留着。
      const closeLine = `读取结束时未能清理临时文件：${errorText(error, filePath)}`;
      failed = failed ? failure(failed.message, [...failed.detailLines, closeLine]) : failure(`无法读取 Excel：${fileName}`, [closeLine]);
    }
  }
  if (failed || !numericIdentifierCells.length) return failed;
  return conditionalFormatFailure(filePath, sheetEntryPath, numericIdentifierCells, { fileName, headers });
}

// 表头单元格的文字。错误值、日期、没有计算结果的公式也是“有内容”，给出看得见的写法，
//   这样多出来的列会被报成与模板不一致，而不是当成空列裁掉。
function headerCellText(cell) {
  if (!cell) return '';
  if (cell.type === 'text') return cell.text;
  if (cell.type === 'number') return decimalLexicalToText(cell.lexical) || cell.lexical;
  if (cell.type === 'error') return cell.text || '（错误值）';
  if (cell.type === 'date') return cell.lexical || '（日期）';
  return '（没有计算结果的公式）';
}

// 表头必须在第 1 行，且与模板逐列全等（去首尾空格、去末尾空列）。header 为 null 表示文件里没有任何有内容的行。
function checkHeaders(header, { fileName, expectedHeaders, tableName }) {
  const headers = normalizeHeaders(header && header.rowNumber === 1 ? header.cells.map(headerCellText) : []);
  const matched = Boolean(header) && !header.overflow && headers.length === expectedHeaders.length
    && headers.every((value, index) => value === expectedHeaders[index]);
  if (matched) return null;
  return failure(
    `表头与「${tableName}」模板不一致：${fileName}`,
    describeHeaderMismatch({
      sheets: [{ name: fileName, headers }],
      candidates: [{ name: tableName, headers: expectedHeaders }],
      hint: null
    })
  );
}

// 读一个文件：先验表头（不符就当场停，不往下读），再把每个数据行交给 onRow。返回 null 或失败结果。
async function readTable(filePath, {
  fileName, extensions, expectedHeaders, tableName, maxBytes, maxDataRows, maxContentUnits, identifierColumns = [], onRow
}) {
  const extension = path.extname(filePath).toLowerCase();
  if (!extensions.includes(extension)) {
    return failure(`只支持 ${extensions.map((item) => item.slice(1)).join('、')} 文件：${fileName}`);
  }
  const width = expectedHeaders.length;
  const headerOptions = { fileName, expectedHeaders, tableName };
  const collector = createCollector({
    width, maxDataRows, maxContentUnits, fileName, onRow,
    onHeader(header) {
      const mismatch = checkHeaders(header, headerOptions);
      if (mismatch) throw new ReadStop(mismatch);
    }
  });
  let failed;
  try {
    const { size } = fs.statSync(filePath);
    if (size === 0) return failure(`文件为空：${fileName}`);
    if (size > maxBytes) return failure(`文件超过 ${maxBytes / 1024 / 1024} MB：${fileName}`);
    failed = extension === '.csv'
      ? readCsvTable(filePath, { fileName, maxBytes }, collector)
      : await readXlsxTable(filePath, {
        fileName,
        maxScannedCells: (maxDataRows + 1) * width + SCAN_SLACK_CELLS,
        identifierColumns: new Set(identifierColumns),
        headers: expectedHeaders
      }, collector);
  } catch (error) {
    failed = error instanceof ReadStop ? error.result : failure(`无法读取文件：${fileName}`, [errorText(error, filePath)]);
  }
  if (failed) return failed;
  return collector.sawHeader() ? null : checkHeaders(null, headerOptions);
}

// 逐行校验的出错明细：只留前 MAX_ROW_ERROR_LINES 条，其余只计数。
function createRowErrors() {
  const lines = [];
  let count = 0;
  return {
    add(line) {
      count += 1;
      if (lines.length < MAX_ROW_ERROR_LINES) lines.push(line);
    },
    get count() {
      return count;
    },
    lines() {
      return count > lines.length ? [...lines, `……共 ${count} 处，仅列出前 ${lines.length} 处`] : lines;
    }
  };
}

// —— 按列的含义取值。取不出来时往 problems 里记一条，返回空串。 ——

// 错误值、没有计算结果的公式：任何一列都不能用。
function unusable(cell, header, problems) {
  if (cell.type === 'error') problems.push(`${header} 是错误值 ${cell.text}`);
  else if (cell.type === 'formula' && cell.emptyText) problems.push(`${header} 的公式结果为空或没有计算结果，请改成具体的值或清空该单元格后再导入`);
  else if (cell.type === 'formula') problems.push(`${header} 的公式没有计算结果，请在 Excel 中打开并保存后再导入`);
  else return false;
  return true;
}

// 文本要能原样写进 Excel 再读回来（另存为、导出之后再导入必须还是同一份数据）：
//   不能超过单元格的字符上限，不能含 Excel 存不了的字符。
function storableText(text, header, problems) {
  if (text.length > EXCEL_CELL_TEXT_MAX_UTF16_UNITS) {
    problems.push(`${header} 超过 Excel 单元格 ${EXCEL_CELL_TEXT_MAX_UTF16_UNITS} 个字符的上限`);
    return false;
  }
  if (text.includes(REPLACEMENT_CHARACTER)) {
    problems.push(`${header} ${UNREADABLE_TEXT_HINT}`);
    return false;
  }
  // 空字符 Excel 存得下（写成 _x0000_），数据库存不下：读回来时在这个字符处截断，标识会变成另一个。
  if (text.includes('\u0000')) {
    problems.push(`${header} 含空字符（U+0000），数据库无法原样保存，请到来源系统核对原值后再导入`);
    return false;
  }
  let restored = null;
  try {
    restored = decodeExcelStXstring(encodeExcelStXstring(text));
  } catch (_error) {
    problems.push(`${header} 含 Excel 无法保存的字符`);
    return false;
  }
  // 写出去再读回来不是原来的字（如字面的 _x0041 后面紧跟一个回车：回车转义出来的下划线把前面补成了一个完整的转义）。
  if (restored !== text) {
    problems.push(`${header} 含 Excel 无法原样保存的字符组合（_x 加 4 位十六进制的写法后面紧跟控制字符）`);
    return false;
  }
  return true;
}

// 数值单元格设成了日期、时间格式：Excel 里看到的是日期，底下是日期序号，不能当金额、汇率或编号用。
function dateFormatted(cell, header, problems, expected = '不是数字') {
  if (cell.type !== 'number' || !classifyExcelNumberFormat(cell.format).isDateLike) return false;
  problems.push(`${header} 是日期 / 时间格式的单元格，${expected}`);
  return true;
}

// 数值单元格按数字格式显示出来的文本；常规、文本格式不比较，返回 null。
function formattedNumberText(cell) {
  if (/^(general|@)$/i.test(cell.format)) return null;
  try {
    return String(XLSX.SSF.format(cell.format, Number(cell.lexical))).trim();
  } catch (_error) {
    return '';
  }
}

// 文字、标识列：文本按原样（去首尾空格）；数值单元格取它的 15 位有效数字写法，取不准的拒绝。
//   数值带了数字格式、显示出来与数值不同的（如 123 显示成 000123）不猜哪个才是标识，报出来让用户改成文本。
//   keepSpaces：不去首尾空格（关联表的 File Name：库里存的是原始文件的实际文件名，去掉空格就对不上了）。
function readIdentifier(cell, header, problems, { keepSpaces = false } = {}) {
  if (!cell) {
    problems.push(`${header} 为空`);
    return '';
  }
  if (unusable(cell, header, problems)) return '';
  if (cell.type === 'text') {
    const text = keepSpaces && cell.raw ? cell.raw : cell.text;
    return storableText(text, header, problems) ? text : '';
  }
  if (cell.type === 'number') {
    if (dateFormatted(cell, header, problems, '不是文本')) return '';
    // 是 15 位有效数字以内的数就取那个写法：Excel 把 1.1 存成 1.1000000000000001，与 csv 里写的 1.1 是同一个标识。
    //   不是的（更长的数、带计算尾差的数）说不清原来写的是什么：不取近似（两个只在第 16 位以后不同的标识不能读成同一个），
    //   也不照抄文件里的长写法（同一个数换个程序保存，写法就变了），让用户改成文本。
    if (numericLexicalLosesPrecision(cell.lexical)) {
      problems.push(`${header} ${NUMERIC_IDENTIFIER_TOO_LONG_TEXT}`);
      return '';
    }
    const value = numericLexicalToDecimal(cell.lexical);
    // 整数部分 16 位以上的数值同样拒绝：16 位编号粘进常规格式的单元格，Excel 只留 15 位有效数字、末位存成 0，
    //   存下来的数本身在 15 位有效数字以内，上面的判定挡不住。只看整数部分（与金额的整数部分同一上限），
    //   小数位多的（如 1E-16）有效数字仍在 15 位以内，照常读。
    const decimal = value ? parseDecimal(value) : null;
    if (decimal && decimal.digits.toString().length - decimal.scale > MAX_NUMERIC_IDENTIFIER_INTEGER_DIGITS) {
      problems.push(`${header} ${NUMERIC_IDENTIFIER_TOO_LONG_TEXT}`);
      return '';
    }
    const shown = formattedNumberText(cell);
    if (value && shown !== null && shown !== value) {
      problems.push(`${header} 是带数字格式的数值（显示为 ${shown || '其他内容'}，实际值是 ${value}），请把该单元格改成文本后再导入`);
      return '';
    }
    if (value) return value;
  }
  problems.push(`${header} 不是文本`);
  return '';
}

// 金额、汇率：文本须是不带千分位的十进制写法；数值单元格取它的 15 位有效数字写法，取整会改掉数值的拒绝。
//   两种来源都要能写成 Excel 数值再原样读回来（15 位有效数字以内，整数、小数部分各不超过 15 位），
//   否则这一笔能入库、能制单，却导不出来。
function readDecimal(cell, header, problems, invalidText = '不是数字') {
  if (!cell) {
    problems.push(`${header} 为空`);
    return '';
  }
  if (unusable(cell, header, problems)) return '';
  let source = '';
  if (cell.type === 'text') {
    source = cell.text;
  } else if (cell.type === 'number') {
    if (dateFormatted(cell, header, problems)) return '';
    source = numericLexicalToDecimal(cell.lexical);
    // 是数值、但展开后读不进来的（如 1E+300）：按超出范围报，不说它“不是数字”。
    if (!source) {
      problems.push(`${header} ${OUT_OF_RANGE_TEXT}`);
      return '';
    }
    // 单元格里的数不是 15 位有效数字以内的十进制数：取整会改掉金额，与 csv 里写同一个数时一样拒绝。
    if (numericLexicalLosesPrecision(cell.lexical)) {
      problems.push(`${header} ${NUMERIC_NOT_EXACT_TEXT}`);
      return '';
    }
  }
  const problem = excelDecimalProblem(source);
  if (problem === DECIMAL_PROBLEM.PRECISION) problems.push(`${header} ${TOO_PRECISE_TEXT}`);
  else if (problem === DECIMAL_PROBLEM.RANGE) problems.push(`${header} ${OUT_OF_RANGE_TEXT}`);
  else if (problem) problems.push(`${header} ${invalidText}`);
  return problem ? '' : canonicalDecimal(source);
}

// Approved_On：文本按已知写法解析；数值按 Excel 日期序号；ISO 日期单元格按原文的年月日时分秒。
//   来源不是文本时没有原文可留，存一份能原样读回来的写法。
function readApprovedOn(cell, header, problems, invalidText) {
  if (!cell) {
    problems.push(`${header} 为空`);
    return { iso: '', text: '' };
  }
  if (unusable(cell, header, problems)) return { iso: '', text: '' };
  let iso = '';
  let text = '';
  if (cell.type === 'text') {
    if (!storableText(cell.text, header, problems)) return { iso: '', text: '' };
    iso = parseApprovedOnText(cell.text);
    text = cell.text;
  } else {
    iso = cell.type === 'number' ? excelSerialToIso(Number(cell.lexical)) : isoLexicalToIso(cell.lexical);
    text = formatApprovedOnText(iso);
  }
  if (!iso) problems.push(`${header} ${invalidText}`);
  return { iso, text };
}

// Batch #、Ref、原始表首列序号：文本或数值都按写出来的数字读。
function plainText(cell) {
  if (!cell) return '';
  if (cell.type === 'text') return cell.text;
  return cell.type === 'number' ? decimalLexicalToText(cell.lexical) : '';
}

// 原始表首列序号：不是业务列、不参与比对，可以为空；但会原样写回另存的文件，所以有内容时要读得出来、存得下。
//   错误值、没有结果的公式、日期不当成空白。
function readSequence(cell, header, problems) {
  if (!cell) return '';
  if (unusable(cell, header, problems) || dateFormatted(cell, header, problems)) return '';
  const text = plainText(cell);
  if (!text) {
    problems.push(`${header} 不是文本或数字`);
    return '';
  }
  return storableText(text, header, problems) ? text : '';
}

// Batch #、Ref：文本或数值都按写出来的数字读；空、错误值、没有结果的公式、日期格式的数值记为问题并返回 null。
function readPlainCell(cell, header, problems) {
  if (!cell) {
    problems.push(`${header} 为空`);
    return null;
  }
  if (unusable(cell, header, problems) || dateFormatted(cell, header, problems)) return null;
  return plainText(cell);
}

const REF_FORMAT_TEXT = '须为“制单日期 YYYYMMDD + 4 位当天序号（从 0001 起） + - + 文件后 6 位数字”（如 202612170001-123456），v3.2.32 之前制单的为 8 位日期';

// Ref 与 Batch #（v3.2.33）：Ref 是新写法时，制单日期与当天序号都取自 Ref，Batch # 列只做核对——须等于 Ref 的后 6 位，
//   v3.2.32 导出的文件里是 Ref 里的 4 位序号，也认；Ref 是旧写法（8 位日期）时序号只在 Batch # 列，为 6 位流水。
//   Batch # 不足位数的补前导零（Excel 把文本转成数值后会丢前导零）。
//   返回 { batchDate, batchNo, ref }（batchNo 为序号），有问题时返回 null。
function readBatchAndRef(batchCell, refCell, problems) {
  const batchText = readPlainCell(batchCell, LINK_HEADERS[8], problems);
  const refText = readPlainCell(refCell, LINK_HEADERS[12], problems);
  const parsedRef = refText === null ? null : parseLinkRef(refText);
  if (refText !== null && !parsedRef) problems.push(`${LINK_HEADERS[12]} ${REF_FORMAT_TEXT}`);
  if (batchText === null) return null;
  if (!parsedRef) {
    // Ref 认不出时没有可核对的，只查 Batch # 是不是最多 6 位的数字。
    if (!/^\d{1,6}$/.test(batchText.trim())) problems.push(`${LINK_HEADERS[8]} 须为 6 位数字`);
    return null;
  }
  if (parsedRef.legacy) {
    const legacyBatchNo = normalizeBatchNumber(batchText, LEGACY_BATCH_NUMBER_DIGITS);
    if (!legacyBatchNo) {
      problems.push(`${LINK_HEADERS[8]} 须为 ${LEGACY_BATCH_NUMBER_DIGITS} 位数字（Ref 是 8 位日期的旧数据）`);
      return null;
    }
    return { batchDate: parsedRef.batchDate, batchNo: legacyBatchNo, ref: parsedRef.ref };
  }
  if (!batchCellMatchesRef(batchText, parsedRef)) {
    // 不超过 4 位的多半是 v3.2.32 导出的文件，只改了 Ref 或只改了 Batch #。
    const hint = /^\d{1,4}$/.test(batchText.trim()) ? '（v3.2.32 导出的文件里 Batch # 是当天序号，改序号时 Batch # 与 Ref 要一起改）' : '';
    problems.push(`${LINK_HEADERS[8]} ${batchText || '（空）'} 与 Ref ${parsedRef.ref} 的后 6 位 ${parsedRef.fileSuffix} 不一致${hint}`);
    return null;
  }
  return { batchDate: parsedRef.batchDate, batchNo: parsedRef.batchNo, ref: parsedRef.ref };
}

function extraColumnProblem(extraColumn) {
  return `模板之外的 ${XLSX.utils.encode_col(extraColumn)} 列有内容`;
}

// 原始表：返回 { ok, fileName, rows }，每行含 7 个业务列的规整值、原文与指纹。
async function parseRawFile(filePath, { fileName = path.basename(filePath) } = {}) {
  // 文件名会写进关联表的 File Name 列，同样要存得进 Excel。
  const nameProblems = [];
  if (!storableText(fileName, '文件名', nameProblems)) return failure(`${nameProblems[0]}，请改名后再导入`);
  // v3.2.32：Ref 取文件名（去掉扩展名）的后 6 位数字，取不到的文件不收。
  if (!fileNameRefSuffix(fileName)) {
    return failure(`文件名不以 6 位数字结尾（不含扩展名）：${fileName}`, ['Ref 取文件名的后 6 位数字，请改名（如 PS-123456.csv）后再导入']);
  }

  const errors = createRowErrors();
  const rows = [];
  const failed = await readTable(filePath, {
    fileName,
    extensions: RAW_EXTENSIONS,
    expectedHeaders: RAW_HEADERS,
    tableName: RAW_TABLE_NAME,
    maxBytes: MAX_FILE_BYTES,
    maxDataRows: MAX_DATA_ROWS,
    maxContentUnits: RAW_MAX_CONTENT_UNITS,
    // 按 readIdentifier 读的列：店铺名、Amazon SellerID、Statement、Shipment、Approved By
    identifierColumns: [1, 2, 3, 4, 6],
    onRow({ rowNumber, cells, extraColumn }) {
      const problems = [];
      if (extraColumn !== null) problems.push(extraColumnProblem(extraColumn));
      const seqText = readSequence(cells[0], '第 1 列（序号）', problems);
      const storeName = readIdentifier(cells[1], RAW_HEADERS[1], problems);
      const amazonSellerId = readIdentifier(cells[2], RAW_HEADERS[2], problems);
      const statementNumber = readIdentifier(cells[3], RAW_HEADERS[3], problems);
      const shipmentNumber = readIdentifier(cells[4], RAW_HEADERS[4], problems);
      const payableInr = readDecimal(cells[5], RAW_HEADERS[5], problems);
      const approvedBy = readIdentifier(cells[6], RAW_HEADERS[6], problems);
      const approved = readApprovedOn(cells[7], RAW_HEADERS[7], problems, '无法识别为时间');
      if (problems.length) {
        errors.add(`第 ${rowNumber} 行：${problems.join('；')}`);
        return;
      }
      // 已经有行不合格、整份要拒绝时，后面合格的行不用再留着。
      if (errors.count) return;
      const row = {
        rowNumber,
        ordinal: rows.length + 1,
        seqText,
        storeName,
        amazonSellerId,
        statementNumber,
        shipmentNumber,
        payableInr,
        approvedBy,
        approvedOnText: approved.text,
        approvedOn: approved.iso
      };
      row.fingerprint = rawRowFingerprint(row);
      rows.push(row);
    }
  });
  if (failed) return failed;
  if (errors.count) return failure(`数据行校验未通过：${fileName}`, errors.lines());
  if (!rows.length) return failure(`文件没有数据行：${fileName}`);
  return { ok: true, fileName, rows };
}

// 回导的关联表：所有字段不为空，且能按原类型存下来。
async function parseLinkFile(filePath, { fileName = path.basename(filePath) } = {}) {
  const errors = createRowErrors();
  const rows = [];
  // 文件内按（制单日期, 当天序号）查重，即同一个 payment_id 不能出现两次。Batch # 同一个文件的行都相同，不查。
  const keyRows = new Map();
  const failed = await readTable(filePath, {
    fileName,
    extensions: LINK_EXTENSIONS,
    expectedHeaders: LINK_HEADERS,
    tableName: LINK_TABLE_NAME,
    maxBytes: LINK_MAX_FILE_BYTES,
    maxDataRows: LINK_MAX_DATA_ROWS,
    maxContentUnits: LINK_MAX_CONTENT_UNITS,
    // 按 readIdentifier 读的列：File Name、店铺名、Amazon SellerID、Statement、Shipment、Approved By、SellerID
    //   （Batch #、Ref 按固定位数规范化，显示成什么都是同一个号）
    identifierColumns: [0, 1, 2, 3, 4, 6, 11],
    onRow({ rowNumber, cells, extraColumn }) {
      const problems = [];
      if (extraColumn !== null) problems.push(extraColumnProblem(extraColumn));
      const linkFileName = readIdentifier(cells[0], LINK_HEADERS[0], problems, { keepSpaces: true });
      const storeName = readIdentifier(cells[1], LINK_HEADERS[1], problems);
      const amazonSellerId = readIdentifier(cells[2], LINK_HEADERS[2], problems);
      const statementNumber = readIdentifier(cells[3], LINK_HEADERS[3], problems);
      const shipmentNumber = readIdentifier(cells[4], LINK_HEADERS[4], problems);
      const payableInr = readDecimal(cells[5], LINK_HEADERS[5], problems);
      const approvedBy = readIdentifier(cells[6], LINK_HEADERS[6], problems);
      const approved = readApprovedOn(cells[7], LINK_HEADERS[7], problems, '不是有效的日期时间');
      const fxRate = readDecimal(cells[9], LINK_HEADERS[9], problems, '须为大于 0 的数字');
      if (fxRate && (fxRate.startsWith('-') || parseDecimal(fxRate).digits === 0n)) problems.push(`${LINK_HEADERS[9]} 须为大于 0 的数字`);
      const usd = readDecimal(cells[10], LINK_HEADERS[10], problems);
      // USD 直接作为结果表的 amount：没有 ROUND 的公式会带出一长串小数，不能进结果表。
      if (usd && parseDecimal(usd).scale > USD_DECIMALS) problems.push(`${LINK_HEADERS[10]} 最多 ${USD_DECIMALS} 位小数`);
      const sellerId = readIdentifier(cells[11], LINK_HEADERS[11], problems);
      const keyed = readBatchAndRef(cells[8], cells[12], problems);
      if (keyed) {
        const paymentId = `${keyed.batchDate}-${keyed.batchNo}`;
        const seen = keyRows.get(paymentId);
        if (seen) problems.push(`这一行的 payment_id ${paymentId} 与第 ${seen} 行重复`);
        else keyRows.set(paymentId, rowNumber);
      }
      if (problems.length) {
        errors.add(`第 ${rowNumber} 行：${problems.join('；')}`);
        return;
      }
      if (errors.count) return;
      rows.push({
        rowNumber,
        fileName: linkFileName,
        storeName,
        amazonSellerId,
        statementNumber,
        shipmentNumber,
        payableInr,
        approvedBy,
        approvedOn: approved.iso,
        batchDate: keyed.batchDate,
        batchNo: keyed.batchNo,
        fxRate,
        usd,
        sellerId,
        ref: keyed.ref
      });
    }
  });
  if (failed) return failed;
  if (errors.count) return failure(`关联表校验未通过：${fileName}`, errors.lines());
  if (!rows.length) return failure(`文件没有数据行：${fileName}`);
  return { ok: true, fileName, rows };
}

module.exports = {
  LINK_EXTENSIONS,
  RAW_EXTENSIONS,
  parseLinkFile,
  parseRawFile
};
