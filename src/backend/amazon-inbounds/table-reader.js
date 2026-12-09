'use strict';

// Amazon Inbounds单管理：读取原始表（.csv / .xlsx）与回导的关联表（.xlsx），校验表头和数据行。
//   csv 走 file-service 的通用读取（UTF-8，可带 BOM，单元格保持文本）；xlsx 用 SheetJS 读第一个工作表的原始值。
//   返回 { ok: true, ... } 或 { ok: false, message, detailLines }，不抛业务错误。

const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');

const { describeHeaderMismatch, normalizeHeaders } = require('../file-service/header-structure-diff');
const { readRows } = require('../file-service/readers');
const {
  LINK_HEADERS,
  LINK_TABLE_NAME,
  MAX_DATA_ROWS,
  MAX_FILE_BYTES,
  RAW_HEADERS,
  RAW_TABLE_NAME,
  USD_DECIMALS
} = require('./definitions');
const {
  canonicalDecimal,
  cellText,
  formatApprovedOnDisplay,
  normalizeBatchNumber,
  normalizeRef,
  parseApprovedOn,
  parseDecimal,
  rawRowFingerprint
} = require('./values');

const MAX_ROW_ERROR_LINES = 50;
const RAW_EXTENSIONS = Object.freeze(['.csv', '.xlsx']);
const LINK_EXTENSIONS = Object.freeze(['.xlsx']);

function failure(message, detailLines = []) {
  return { ok: false, message, detailLines };
}

function limitLines(lines) {
  if (lines.length <= MAX_ROW_ERROR_LINES) return lines;
  return [...lines.slice(0, MAX_ROW_ERROR_LINES), `……共 ${lines.length} 处，仅列出前 ${MAX_ROW_ERROR_LINES} 处`];
}

function isZip(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

// 第一个工作表的各行原始值，保留物理行号；使用范围不从 A 列开始时前面的列补空串。
function xlsxRows(bytes, fileName) {
  if (!isZip(bytes)) return failure(`不是有效的 xlsx 文件：${fileName}`);
  let workbook;
  try {
    workbook = XLSX.read(bytes, { type: 'buffer', cellDates: false });
  } catch (error) {
    return failure(`无法读取 Excel：${fileName}`, [error && error.message ? error.message : String(error)]);
  }
  const sheetNames = Array.isArray(workbook.SheetNames) ? workbook.SheetNames : [];
  if (!sheetNames.length) return failure(`文件中没有工作表：${fileName}`);
  if (workbook.Workbook && workbook.Workbook.WBProps && workbook.Workbook.WBProps.date1904) {
    return failure(`不支持使用 1904 日期系统的工作簿：${fileName}`);
  }
  const sheet = workbook.Sheets[sheetNames[0]];
  const records = XLSX.utils.sheet_to_json(sheet, { header: 'A', defval: '', raw: true, blankrows: false });
  const rows = records.map((record) => {
    const sparse = [];
    for (const [columnName, value] of Object.entries(record)) sparse[XLSX.utils.decode_col(columnName)] = value;
    return {
      rowNumber: Number.isSafeInteger(record.__rowNum__) ? record.__rowNum__ + 1 : null,
      values: Array.from(sparse, (value) => (value === undefined ? '' : value))
    };
  });
  return { ok: true, rows };
}

function csvRows(filePath, fileName) {
  let rows;
  try {
    rows = readRows(filePath, { blankrows: true });
  } catch (error) {
    return failure(`无法读取文件：${fileName}`, [error && error.message ? error.message : String(error)]);
  }
  return { ok: true, rows: rows.map((values, index) => ({ rowNumber: index + 1, values: Array.isArray(values) ? values : [] })) };
}

function readTableRows(filePath, { fileName, extensions }) {
  const extension = path.extname(filePath).toLowerCase();
  if (!extensions.includes(extension)) {
    return failure(`只支持 ${extensions.map((item) => item.slice(1)).join('、')} 文件：${fileName}`);
  }
  let size;
  try {
    size = fs.statSync(filePath).size;
  } catch (error) {
    return failure(`无法读取文件：${fileName}`, [error && error.message ? error.message : String(error)]);
  }
  if (size === 0) return failure(`文件为空：${fileName}`);
  if (size > MAX_FILE_BYTES) return failure(`文件超过 ${MAX_FILE_BYTES / 1024 / 1024} MB：${fileName}`);
  const result = extension === '.csv' ? csvRows(filePath, fileName) : xlsxRows(fs.readFileSync(filePath), fileName);
  if (!result.ok) return result;
  if (result.rows.length - 1 > MAX_DATA_ROWS) return failure(`数据行超过 ${MAX_DATA_ROWS} 行：${fileName}`);
  return result;
}

// 表头必须在第 1 行，且与模板逐列全等（去首尾空格、去末尾空列）。
function checkHeaders(rows, { fileName, expectedHeaders, tableName }) {
  const first = rows.find((row) => row.values.some((value) => cellText(value) !== ''));
  const headers = normalizeHeaders(first && first.rowNumber === 1 ? first.values.map(cellText) : []);
  const matched = headers.length === expectedHeaders.length && headers.every((value, index) => value === expectedHeaders[index]);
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

function dataRows(rows, width) {
  return rows
    .filter((row) => row.rowNumber !== 1)
    .map((row) => ({ rowNumber: row.rowNumber, cells: Array.from({ length: width }, (_item, index) => row.values[index]) }))
    .filter((row) => row.cells.some((value) => cellText(value) !== ''));
}

// 原始表：返回 { ok, fileName, rows }，每行含 7 个业务列的规整值、原文与指纹。
function parseRawFile(filePath, { fileName = path.basename(filePath) } = {}) {
  const table = readTableRows(filePath, { fileName, extensions: RAW_EXTENSIONS });
  if (!table.ok) return table;
  const headerFailure = checkHeaders(table.rows, { fileName, expectedHeaders: RAW_HEADERS, tableName: RAW_TABLE_NAME });
  if (headerFailure) return headerFailure;

  const errors = [];
  const rows = [];
  for (const { rowNumber, cells } of dataRows(table.rows, RAW_HEADERS.length)) {
    const label = `第 ${rowNumber} 行`;
    const texts = cells.map(cellText);
    const problems = [];
    RAW_HEADERS.forEach((header, index) => {
      if (index > 0 && texts[index] === '') problems.push(`${header} 为空`);
      // 不是 UTF-8 的 csv（如 GBK）里的中文会读成替换符，入库后无法还原。
      else if (texts[index].includes('�')) problems.push(`${header} 含无法识别的字符，请把文件另存为 UTF-8 编码的 csv 或 xlsx`);
    });
    const payableInr = canonicalDecimal(cells[5]);
    if (texts[5] !== '' && !payableInr) problems.push(`${RAW_HEADERS[5]} 不是数字`);
    const approvedOn = parseApprovedOn(typeof cells[7] === 'number' ? cells[7] : texts[7]);
    if (texts[7] !== '' && !approvedOn) problems.push(`${RAW_HEADERS[7]} 无法识别为时间`);
    if (problems.length) {
      errors.push(`${label}：${problems.join('；')}`);
      continue;
    }
    const row = {
      rowNumber,
      ordinal: rows.length + 1,
      seqText: texts[0],
      storeName: texts[1],
      amazonSellerId: texts[2],
      statementNumber: texts[3],
      shipmentNumber: texts[4],
      payableInr,
      approvedBy: texts[6],
      // 来源是 Excel 日期单元格时没有原文，按关联表的显示格式保存。
      approvedOnText: typeof cells[7] === 'number' ? formatApprovedOnDisplay(approvedOn) : texts[7],
      approvedOn
    };
    row.fingerprint = rawRowFingerprint(row);
    rows.push(row);
  }
  if (errors.length) return failure(`数据行校验未通过：${fileName}`, limitLines(errors));
  if (!rows.length) return failure(`文件没有数据行：${fileName}`);
  return { ok: true, fileName, rows };
}

// 回导的关联表：所有字段不为空，且能按原类型存下来。
function parseLinkFile(filePath, { fileName = path.basename(filePath) } = {}) {
  const table = readTableRows(filePath, { fileName, extensions: LINK_EXTENSIONS });
  if (!table.ok) return table;
  const headerFailure = checkHeaders(table.rows, { fileName, expectedHeaders: LINK_HEADERS, tableName: LINK_TABLE_NAME });
  if (headerFailure) return headerFailure;

  const errors = [];
  const rows = [];
  const batchRows = new Map();
  for (const { rowNumber, cells } of dataRows(table.rows, LINK_HEADERS.length)) {
    const label = `第 ${rowNumber} 行`;
    const texts = cells.map(cellText);
    const problems = [];
    LINK_HEADERS.forEach((header, index) => {
      if (texts[index] === '') problems.push(`${header} 为空`);
    });
    const payableInr = canonicalDecimal(cells[5]);
    if (texts[5] !== '' && !payableInr) problems.push(`${LINK_HEADERS[5]} 不是数字`);
    const approvedOn = parseApprovedOn(typeof cells[7] === 'number' ? cells[7] : texts[7]);
    if (texts[7] !== '' && !approvedOn) problems.push(`${LINK_HEADERS[7]} 不是有效的日期时间`);
    const batchNo = normalizeBatchNumber(cells[8]);
    if (texts[8] !== '' && !batchNo) problems.push(`${LINK_HEADERS[8]} 须为 6 位数字`);
    const fxRate = canonicalDecimal(cells[9]);
    const fxParsed = parseDecimal(cells[9]);
    if (texts[9] !== '' && (!fxRate || fxParsed.negative || fxParsed.digits === 0n)) problems.push(`${LINK_HEADERS[9]} 须为大于 0 的数字`);
    const usd = canonicalDecimal(cells[10]);
    if (texts[10] !== '' && !usd) problems.push(`${LINK_HEADERS[10]} 不是数字`);
    // USD 直接作为结果表的 amount：没有 ROUND 的公式会带出一长串小数，不能进结果表。
    else if (usd && parseDecimal(usd).scale > USD_DECIMALS) problems.push(`${LINK_HEADERS[10]} 最多 ${USD_DECIMALS} 位小数`);
    const ref = normalizeRef(cells[12]);
    if (texts[12] !== '' && !ref) problems.push(`${LINK_HEADERS[12]} 须为 8 位数字`);
    if (batchNo) {
      const seen = batchRows.get(batchNo);
      if (seen) problems.push(`${LINK_HEADERS[8]} ${batchNo} 与第 ${seen} 行重复`);
      else batchRows.set(batchNo, rowNumber);
    }
    if (problems.length) {
      errors.push(`${label}：${problems.join('；')}`);
      continue;
    }
    rows.push({
      rowNumber,
      fileName: texts[0],
      storeName: texts[1],
      amazonSellerId: texts[2],
      statementNumber: texts[3],
      shipmentNumber: texts[4],
      payableInr,
      approvedBy: texts[6],
      approvedOn,
      batchNo,
      fxRate,
      usd,
      sellerId: texts[11],
      ref
    });
  }
  if (errors.length) return failure(`关联表校验未通过：${fileName}`, limitLines(errors));
  if (!rows.length) return failure(`文件没有数据行：${fileName}`);
  return { ok: true, fileName, rows };
}

module.exports = {
  LINK_EXTENSIONS,
  RAW_EXTENSIONS,
  parseLinkFile,
  parseRawFile
};
