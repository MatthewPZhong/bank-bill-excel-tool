'use strict';

// 线下调拨单制作：把调拨单行排成 xlsx 并返回字节，列宽、字体、边框同 assets/线下调拨单.xlsx。不读库、不落盘。
//   金额写数值，其余写文本；生成后再读一遍逐格核对，与库里的不一致就报错，不把写错的文件交出去上传。

const ExcelJS = require('exceljs');
const XLSX = require('xlsx');

const { FIELDS, KIND, OUTPUT_HEADERS } = require('../../backend/offline-allocation/definitions');
const { canonicalDecimal, excelExactDecimal, expandExponent } = require('../../backend/offline-allocation/values');
const { assertExcelCellTextLength, encodeExcelStXstring } = require('../../backend/xlsx/excel-text');
const { applyWatermark } = require('../workbook-watermark');

const SHEET_NAME = 'Sheet1';
const HEADER_ROW_HEIGHT = 18.75;
const FONT = Object.freeze({ name: 'Calibri', size: 12 });
const ALIGNMENT = Object.freeze({ vertical: 'middle' });
const BORDER_SIDE = Object.freeze({ style: 'medium', color: Object.freeze({ argb: 'FFDEE0E3' }) });
const HEADER_BORDER = Object.freeze({ top: BORDER_SIDE, left: BORDER_SIDE, bottom: BORDER_SIDE, right: BORDER_SIDE });
const TEXT_FORMAT = '@';

// 报错只说位置、不带内容：这条信息会进活动日志。
function cellValue(field, value, rowNumber) {
  if (value === '') return null;
  const label = `第 ${rowNumber} 行的「${field.label}」`;
  if (field.kind === KIND.AMOUNT) {
    if (canonicalDecimal(value) !== value || !excelExactDecimal(value)) throw new Error(`${label}无法精确写成 Excel 数值`);
    return Number(value);
  }
  try {
    return encodeExcelStXstring(assertExcelCellTextLength(value));
  } catch (_error) {
    throw new Error(`${label}无法原样写成 Excel 文本`);
  }
}

function assertWrittenAsExpected(bytes, rows) {
  const workbook = XLSX.read(bytes, { type: 'buffer', cellDates: false });
  const sheet = workbook.Sheets[SHEET_NAME];
  const expected = [OUTPUT_HEADERS, ...rows.map((row) => row.values)];
  const range = sheet && sheet['!ref'] ? XLSX.utils.decode_range(sheet['!ref']) : null;
  if (!range || range.e.r + 1 !== expected.length || range.e.c + 1 !== FIELDS.length) throw new Error('写出的文件行列数与调拨单不一致');
  expected.forEach((values, rowIndex) => values.forEach((value, columnIndex) => {
    const cell = sheet[XLSX.utils.encode_cell({ r: rowIndex, c: columnIndex })];
    const isAmount = rowIndex > 0 && FIELDS[columnIndex].kind === KIND.AMOUNT;
    const written = !cell || cell.v === undefined ? '' : isAmount ? canonicalDecimal(expandExponent(String(cell.v))) : cell.v;
    if (written !== value || (isAmount && value !== '' && cell.t !== 'n')) {
      throw new Error(`写出的文件第 ${rowIndex + 1} 行「${OUTPUT_HEADERS[columnIndex]}」与调拨单不一致`);
    }
  }));
}

async function buildAllocationWorkbook(rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(SHEET_NAME);
  sheet.columns = FIELDS.map((field) => ({ width: field.width }));
  const header = sheet.addRow([...OUTPUT_HEADERS]);
  header.height = HEADER_ROW_HEIGHT;
  header.eachCell((cell) => {
    cell.font = FONT;
    cell.alignment = ALIGNMENT;
    cell.border = HEADER_BORDER;
  });
  rows.forEach((row, index) => {
    const excelRow = sheet.addRow(FIELDS.map((field, column) => cellValue(field, row.values[column], index + 2)));
    FIELDS.forEach((field, column) => {
      const cell = excelRow.getCell(column + 1);
      cell.font = FONT;
      cell.alignment = ALIGNMENT;
      // 文本格式：在 Excel 里双击编辑后，长账号与前导零也不会变成数字。
      if (field.kind !== KIND.AMOUNT) cell.numFmt = TEXT_FORMAT;
    });
  });
  applyWatermark(workbook);
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
  assertWrittenAsExpected(bytes, rows);
  return bytes;
}

module.exports = { buildAllocationWorkbook };
