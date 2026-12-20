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
const {
  buildPaymentId,
  canonicalDecimal,
  displayBatchNumber,
  formatApprovedOnText,
  isoToExcelSerial,
  numberToDecimalText,
  parseApprovedOnText,
  usdFromInr
} = require('../../backend/amazon-inbounds/values');
const { assertExcelCellTextLength, decodeExcelStXstring, encodeExcelStXstring } = require('../../backend/xlsx/excel-text');
const { applyWatermark } = require('../workbook-watermark');

const SHEET_NAME = 'Sheet1';
const CONTENT_TOO_LARGE_CODE = 'AMAZON_INBOUNDS_EXPORT_CONTENT_TOO_LARGE';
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

// 导出的原始表、关联表要能再导入。读取端按“每个数据单元格读出来的字符数”累计内容总量（表头行不计，
//   见 table-reader 的 createCollector），压缩后的文件体积管不到它。这里边写边按同样的口径累计，
//   超过上限就停，不把读不回来的文件写出去。文本按转义后的长度算，只会多算不会少算。
function cellContentUnits(value) {
  if (typeof value === 'string') return value.length;
  if (typeof value === 'number') return String(value).length;
  return value && typeof value === 'object' ? cellContentUnits(value.result) : 0;
}

function createContentBudget(maxContentUnits) {
  let units = 0;
  return (values) => {
    if (!Number.isFinite(maxContentUnits)) return values;
    for (const value of values) units += cellContentUnits(value);
    if (units > maxContentUnits) {
      throw Object.assign(new Error('单元格内容合计超过导入时的上限'), { code: CONTENT_TOO_LARGE_CODE });
    }
    return values;
  };
}

async function toBuffer(workbook) {
  // 与其他模块导出的工作簿一样带上统一的修改者元数据。
  applyWatermark(workbook);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

// 十进制文本写成数值单元格。写之前核对这个数值读回来还是原来的数：金额、汇率差一分也不能悄悄写出去，
//   对不上就停止导出并指出是哪一行（入库时已限制在 15 位有效数字以内，正常不会走到）。
//   报错只说位置不带数值：这条信息会进活动日志，日志里不写金额。
function numericCell(text, label) {
  const number = Number(text);
  const exact = canonicalDecimal(text);
  if (!exact || !Number.isFinite(number) || canonicalDecimal(numberToDecimalText(number)) !== exact) {
    throw new Error(`${label}无法精确写成 Excel 数值`);
  }
  return number;
}

// 文本单元格按 OOXML 的 ST_Xstring 规则转义：字面的 _x0041_ 不转义会被 Excel 读成 A，回车符不转义会被吃掉。
//   转义之后读回来还是原来的字。超过单元格字符上限或 Excel 存不了的字符直接报错，不截断
//   （入库时已校验，正常不会走到）；报错只说位置，不带内容。
function textCell(value, label) {
  let encoded = null;
  try {
    encoded = encodeExcelStXstring(assertExcelCellTextLength(value));
    // 转义出来的下划线可能把前面的字面文本补成另一个转义（_x0041 后面紧跟回车）：读回来不是原文的不写。
    if (decodeExcelStXstring(encoded) !== String(value)) encoded = null;
  } catch (_error) {
    encoded = null;
  }
  if (encoded === null) throw new Error(`${label}无法原样写成 Excel 文本`);
  return encoded;
}

// 原始表首列的序号：只有写成数值再读回来还是原文的整数才写数值，其余（空、带前导零、NaN 之类的文字）写文本。
function sequenceCell(seqText, label) {
  return /^(0|[1-9]\d{0,14})$/.test(seqText) ? Number(seqText) : textCell(seqText, label);
}

// Ref：v3.2.32 起是“日期 + 当天序号 + - + 6 位数字”，写成文本；之前制单的行是 8 位日期，照旧写数值（与当时导出的文件一致），
//   写成数值会丢掉前导零的（如 02010910）写成文本，读回来还是原样。
function refCell(ref) {
  return /^[1-9]\d{7}$/.test(ref) ? Number(ref) : ref;
}

function styleRow(row, font, alignment) {
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = font;
    cell.alignment = alignment;
  });
}

// 结果表：payment_id = 制单日期-当天序号，amount 为数值（模板未设数字格式）。
async function buildResultWorkbook(linkRows) {
  const { workbook, sheet } = createSheet(RESULT_WIDTHS);
  styleRow(sheet.addRow([...RESULT_HEADERS]), RESULT_HEADER_FONT, {});
  for (const row of linkRows) {
    const paymentId = buildPaymentId(row.batchDate, row.batchNo);
    styleRow(
      sheet.addRow([
        paymentId,
        textCell(row.sellerId, `${paymentId} 的 seller_id `),
        numericCell(row.usd, `${paymentId} 的 amount `),
        RESULT_CURRENCY
      ]),
      DATA_FONT,
      MIDDLE
    );
  }
  return toBuffer(workbook);
}

// 关联表：USD、Seller ID 按模板写公式并带上结果值；存量值与公式结果不一致的格写静态值，避免打开后被公式改回。
async function buildLinkWorkbook(linkRows, { maxContentUnits } = {}) {
  const { workbook, sheet } = createSheet(LINK_WIDTHS);
  const budgeted = createContentBudget(maxContentUnits);
  const header = sheet.addRow([...LINK_HEADERS]);
  header.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
    const style = columnNumber <= LINK_SOURCE_COLUMNS ? LINK_SOURCE_HEADER : LINK_DERIVED_HEADER;
    cell.font = style.font;
    cell.fill = style.fill;
    cell.alignment = HEADER_CENTER;
  });
  linkRows.forEach((row, index) => {
    const rowNumber = index + 2;
    const where = `payment_id ${buildPaymentId(row.batchDate, row.batchNo)} 的`;
    const usdValue = numericCell(row.usd, `${where} USD `);
    const usdMatchesFormula = usdFromInr(row.payableInr, row.fxRate) === row.usd;
    const approvedOnSerial = isoToExcelSerial(row.approvedOn);
    const textAt = (index, value) => textCell(value, `${where} ${LINK_HEADERS[index]} `);
    const sellerId = textAt(11, row.sellerId);
    const excelRow = sheet.addRow(budgeted([
      textAt(0, row.fileName),
      textAt(1, row.storeName),
      textAt(2, row.amazonSellerId),
      textAt(3, row.statementNumber),
      textAt(4, row.shipmentNumber),
      numericCell(row.payableInr, `${where} ${LINK_HEADERS[5]} `),
      textAt(6, row.approvedBy),
      approvedOnSerial === null ? row.approvedOn : approvedOnSerial,
      displayBatchNumber(row),
      numericCell(row.fxRate, `${where} FX Rate `),
      usdMatchesFormula ? { formula: `ROUND(F${rowNumber}/J${rowNumber},2)`, result: usdValue } : usdValue,
      row.sellerId === row.amazonSellerId ? { formula: `C${rowNumber}`, result: sellerId } : sellerId,
      refCell(row.ref)
    ]));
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
//   原文读不回入库时的时间（旧数据只存到分钟的写法等）时，改写成能原样读回来的写法：另存出去的文件再导入，
//   必须还是同一批数据，不能因为秒数被抹掉而被当成新数据再制一次单。
async function buildRawWorkbook(rawRows, { maxContentUnits } = {}) {
  const { workbook, sheet } = createSheet(RAW_WIDTHS);
  const budgeted = createContentBudget(maxContentUnits);
  const header = sheet.addRow(RAW_HEADERS.map((text, index) => (index === 0 ? Number(text) : text)));
  header.height = RAW_ROW_HEIGHT;
  styleRow(header, RAW_FONT, MIDDLE);
  rawRows.forEach((row, index) => {
    const where = `第 ${index + 2} 行的`;
    const textAt = (column, value) => textCell(value, `${where} ${RAW_HEADERS[column]} `);
    const excelRow = sheet.addRow(budgeted([
      sequenceCell(row.seqText, `${where}序号`),
      textAt(1, row.storeName),
      textAt(2, row.amazonSellerId),
      textAt(3, row.statementNumber),
      textAt(4, row.shipmentNumber),
      numericCell(row.payableInr, `${where} ${RAW_HEADERS[5]} `),
      textAt(6, row.approvedBy),
      textAt(7, parseApprovedOnText(row.approvedOnText) === row.approvedOn ? row.approvedOnText : formatApprovedOnText(row.approvedOn))
    ]));
    excelRow.height = RAW_ROW_HEIGHT;
    styleRow(excelRow, RAW_FONT, MIDDLE);
  });
  return toBuffer(workbook);
}

module.exports = {
  CONTENT_TOO_LARGE_CODE,
  buildLinkWorkbook,
  buildRawWorkbook,
  buildResultWorkbook
};
