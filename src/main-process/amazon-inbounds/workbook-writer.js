'use strict';

// Amazon Inbounds单管理：按三份模板写出 xlsx（工作表 Sheet1、冻结首行、列宽与数字格式同模板）。
//   只负责把行数据排成工作簿并返回字节，不读库、不落盘。

const ExcelJS = require('exceljs');

const {
  LINK_HEADERS,
  NUMBER_FORMATS,
  RAW_HEADERS,
  RESULT_CURRENCY,
  RESULT_HEADERS
} = require('../../backend/amazon-inbounds/definitions');
const { buildPaymentId, isoToExcelSerial, usdFromInr } = require('../../backend/amazon-inbounds/values');

const SHEET_NAME = 'Sheet1';
const RAW_WIDTHS = Object.freeze([2.9, 20.6, 23.5, 20.8, 20.8, 31.4, 17.3, 22.4]);
const LINK_WIDTHS = Object.freeze([13.5, 14.5, 18.5, 20.7, 19.8, 26.8, 15.2, 19.7, 14.5, 14.5, 14.5, 20.5, 23.8]);
const RESULT_WIDTHS = Object.freeze([20.3, 29.9, 9.8, 10.6]);
const RAW_ROW_HEIGHT = 16.8;

const RAW_FONT = Object.freeze({ name: 'Aptos Narrow', size: 11 });
const DATA_FONT = Object.freeze({ name: 'Calibri', size: 10 });
const RESULT_HEADER_FONT = Object.freeze({ name: 'Aptos Narrow', size: 12 });
const MIDDLE = Object.freeze({ vertical: 'middle' });
const HEADER_CENTER = Object.freeze({ vertical: 'middle', horizontal: 'center' });
// 关联表表头：来自原始表的 8 列浅灰底黑字，制单生成的 5 列深蓝底白字。
const LINK_SOURCE_HEADER = Object.freeze({
  font: Object.freeze({ name: 'Calibri', size: 10, bold: true, color: Object.freeze({ argb: 'FF000000' }) }),
  fill: Object.freeze({ type: 'pattern', pattern: 'solid', fgColor: Object.freeze({ argb: 'FFE7E6E6' }) })
});
const LINK_DERIVED_HEADER = Object.freeze({
  font: Object.freeze({ name: 'Calibri', size: 10, bold: true, color: Object.freeze({ argb: 'FFFFFFFF' }) }),
  fill: Object.freeze({ type: 'pattern', pattern: 'solid', fgColor: Object.freeze({ argb: 'FF203864' }) })
});
const LINK_SOURCE_COLUMNS = 8;

function createSheet(widths) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(SHEET_NAME, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = widths.map((width) => ({ width }));
  return { workbook, sheet };
}

async function toBuffer(workbook) {
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

// 十进制文本写成数值单元格；不是数字的原样写文本，不丢内容。
function numericCell(text) {
  const number = Number(text);
  return text !== '' && Number.isFinite(number) ? number : text;
}

function styleRow(row, font, alignment) {
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = font;
    cell.alignment = alignment;
  });
}

// 结果表：payment_id = Ref-Batch #，amount 为数值（模板未设数字格式）。
async function buildResultWorkbook(linkRows) {
  const { workbook, sheet } = createSheet(RESULT_WIDTHS);
  styleRow(sheet.addRow([...RESULT_HEADERS]), RESULT_HEADER_FONT, {});
  for (const row of linkRows) {
    styleRow(
      sheet.addRow([buildPaymentId(row.ref, row.batchNo), row.sellerId, numericCell(row.usd), RESULT_CURRENCY]),
      DATA_FONT,
      MIDDLE
    );
  }
  return toBuffer(workbook);
}

// 关联表：USD、Seller ID 按模板写公式并带上结果值；存量值与公式结果不一致的格写静态值，避免打开后被公式改回。
async function buildLinkWorkbook(linkRows) {
  const { workbook, sheet } = createSheet(LINK_WIDTHS);
  const header = sheet.addRow([...LINK_HEADERS]);
  header.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
    const style = columnNumber <= LINK_SOURCE_COLUMNS ? LINK_SOURCE_HEADER : LINK_DERIVED_HEADER;
    cell.font = style.font;
    cell.fill = style.fill;
    cell.alignment = HEADER_CENTER;
  });
  linkRows.forEach((row, index) => {
    const rowNumber = index + 2;
    const usdValue = numericCell(row.usd);
    const usdMatchesFormula = typeof usdValue === 'number' && usdFromInr(row.payableInr, row.fxRate) === row.usd;
    const approvedOnSerial = isoToExcelSerial(row.approvedOn);
    const excelRow = sheet.addRow([
      row.fileName,
      row.storeName,
      row.amazonSellerId,
      row.statementNumber,
      row.shipmentNumber,
      numericCell(row.payableInr),
      row.approvedBy,
      approvedOnSerial === null ? row.approvedOn : approvedOnSerial,
      row.batchNo,
      numericCell(row.fxRate),
      usdMatchesFormula ? { formula: `ROUND(F${rowNumber}/J${rowNumber},2)`, result: usdValue } : usdValue,
      row.sellerId === row.amazonSellerId ? { formula: `C${rowNumber}`, result: row.sellerId } : row.sellerId,
      numericCell(row.ref)
    ]);
    styleRow(excelRow, DATA_FONT, MIDDLE);
    excelRow.getCell(6).numFmt = NUMBER_FORMATS.amount;
    excelRow.getCell(8).numFmt = NUMBER_FORMATS.approvedOn;
    excelRow.getCell(9).numFmt = NUMBER_FORMATS.text;
    excelRow.getCell(10).numFmt = NUMBER_FORMATS.fxRate;
    excelRow.getCell(11).numFmt = NUMBER_FORMATS.amount;
  });
  return toBuffer(workbook);
}

// 原始表：首列序号与金额是数值，Approved_On 保留导入时的原文。
async function buildRawWorkbook(rawRows) {
  const { workbook, sheet } = createSheet(RAW_WIDTHS);
  const header = sheet.addRow(RAW_HEADERS.map((text, index) => (index === 0 ? numericCell(text) : text)));
  header.height = RAW_ROW_HEIGHT;
  styleRow(header, RAW_FONT, MIDDLE);
  for (const row of rawRows) {
    const excelRow = sheet.addRow([
      String(Number(row.seqText)) === row.seqText ? Number(row.seqText) : row.seqText,
      row.storeName,
      row.amazonSellerId,
      row.statementNumber,
      row.shipmentNumber,
      numericCell(row.payableInr),
      row.approvedBy,
      row.approvedOnText
    ]);
    excelRow.height = RAW_ROW_HEIGHT;
    styleRow(excelRow, RAW_FONT, MIDDLE);
  }
  return toBuffer(workbook);
}

module.exports = {
  buildLinkWorkbook,
  buildRawWorkbook,
  buildResultWorkbook
};
