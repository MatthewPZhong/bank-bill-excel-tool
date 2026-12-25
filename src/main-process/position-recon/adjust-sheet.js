'use strict';

// 平盘对账·读回待确认表里供人填写的那个工作表（在后台线程运行），各功能的回导调整共用。
// 读错一格就可能改错一笔，所以认不准的整份不采用：同名工作表不止一个、表头不在第 1 行或与导出时不一致、内容错贴到规定的列之外、
// 公式、错误值、空字符、合并单元格。文件里的运行标识只用来说明是不是当前这次运行导出的，不拦截。
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { openRichWorkbook } = require('../../backend/xlsx/rich-workbook');
const { RUN_MARK_PREFIX } = require('../../backend/position-recon/definitions');
const { rawText, encodeCell } = require('../../backend/position-recon/cells');
const { READER_OPTIONS, describeReadFailure, cellProblem, hasContent, mergedCellsProblem } = require('./import-task');

const ERROR_LIMIT = 200;
const rejected = (errors) => ({ status: 'rejected', errorCount: errors.length, errors: errors.slice(0, ERROR_LIMIT) });

// sheetName：工作表名；headers：规定的列；tableName：表头对不上时说明里的叫法；auxHeaders：导出时接在规定的列后面、可以一起复制过来的辅助表头；
// kept：要留下来的列下标（回导的调整可以有几十万行，只留用得到的）。
// 返回 { rows: [{ rowNumber, cells }], runMark }，不合格时返回 { status: 'rejected', errorCount, errors: [{ row, message }] }。
async function readAdjustSheet({ filePath, stagingDir, sheetName, headers, tableName, auxHeaders = [], kept }, { checkCancel }) {
  const cancelToken = { get cancelled() { try { checkCancel(); return false; } catch (_error) { return true; } } };
  const width = headers.length;
  const rows = [];
  const structural = [];
  let runMark = '';
  let workbook = null;
  try {
    workbook = await openRichWorkbook(filePath, { ...READER_OPTIONS, cancelToken, sstTempRoot: path.join(stagingDir, `sst-${randomUUID()}`) });
    // 只认名称正好相同的工作表；名称去掉首尾空格后相同的不止一个时无从判断读哪个，整份不采用。
    const candidates = workbook.sheets.map((sheet, index) => ({ index, name: String(sheet.name || '') })).filter((sheet) => sheet.name.trim() === sheetName);
    if (!candidates.length) return rejected([{ row: null, message: `文件里没有「${sheetName}」工作表，请导入本工具导出的待确认表` }]);
    if (candidates.length > 1) return rejected([{ row: null, message: `文件里有 ${candidates.length} 个名为「${sheetName}」的工作表（名称前后的空格不算），请只保留一个` }]);
    let headerSeen = false;
    const scanned = await workbook.scanSheet(candidates[0].index, (row) => {
      const cells = new Array(width).fill(undefined);
      for (const cell of row.cells) if (cell.columnIndex < width) cells[cell.columnIndex] = cell;
      if (!headerSeen) {
        headerSeen = true;
        const formula = cells.findIndex((cell) => cellProblem(cell));
        const bad = headers.findIndex((header, index) => rawText(cells[index]) !== header);
        if (row.rowIndex !== 1 || bad >= 0 || formula >= 0) {
          structural.push({ row: row.rowIndex, message: formula >= 0 ? `表头第 ${formula + 1} 列${cellProblem(cells[formula])}`
            : `「${sheetName}」的表头须与${tableName} ${width} 列一致${bad >= 0 ? `（第 ${bad + 1} 列应为「${headers[bad]}」）` : ''}` });
          return;
        }
        const markCell = row.cells.find((cell) => cell.columnIndex === width + auxHeaders.length && !cell.hasFormula);
        if (markCell && rawText(markCell).startsWith(RUN_MARK_PREFIX)) runMark = rawText(markCell).slice(RUN_MARK_PREFIX.length).trim();
        // 表头行规定的列之后只能是从别的工作表一起复制过来的辅助表头，和导出时写的运行标识；别的内容多半是把数据行错贴到了第一行的右边，
        // 当成没看见的话整页会被读成“没有调整”。
        const stray = row.cells.find((cell) => cell.columnIndex >= width && hasContent(cell) && !(runMark && cell === markCell)
          && (cell.hasFormula || rawText(cell) !== auxHeaders[cell.columnIndex - width]));
        if (stray) structural.push({ row: 1, message: `表头行第 ${stray.columnIndex + 1} 列有内容，请确认数据是从 A 列、第 2 行起粘贴的` });
        return;
      }
      // 先查公式与错误值，再判断是否空行：没有保存计算结果的公式读出来是空的，不能当成空行略过。
      if (structural.length) return;
      if (!cells.some(hasContent)) {
        // 规定的列都是空的、后面却有内容：多半是粘贴时起始列选错了。当成空行的话，整页会被读成“没有调整”而清空此前读入的调整。
        if (row.cells.some((cell) => cell.columnIndex >= width && hasContent(cell))) {
          structural.push({ row: row.rowIndex, message: `这一行的内容都在第 ${width} 列之后、前 ${width} 列是空的，请从 A 列开始粘贴整行` });
        }
        return;
      }
      const formula = cells.findIndex((cell) => cellProblem(cell));
      if (formula >= 0) { structural.push({ row: row.rowIndex, message: `${headers[formula]}${cellProblem(cells[formula])}` }); return; }
      // 空字符：SQLite 文本在它那里被截断，两个不同的值会存成同一个（导入各表时同样不接受）。
      const nul = cells.findIndex((cell) => cell && rawText(cell).includes('\u0000'));
      if (nul >= 0) { structural.push({ row: row.rowIndex, message: `${headers[nul]}含空字符（U+0000）` }); return; }
      const values = [];
      for (const index of kept) values[index] = encodeCell(cells[index]);
      rows.push({ rowNumber: row.rowIndex, cells: values });
    });
    if (!headerSeen) structural.push({ row: null, message: `「${sheetName}」是空的，缺少表头` });
    // 合并单元格：被盖住的格子读出来是空的，会被当成没有填。
    else if (!structural.length && mergedCellsProblem(scanned)) structural.push({ row: null, message: `「${sheetName}」${mergedCellsProblem(scanned)}` });
  } catch (error) {
    if (error && error.code === 'POSITION_RECON_CANCELLED') throw error;
    checkCancel();
    return rejected([describeReadFailure(error)]);
  } finally {
    if (workbook) await workbook.close();
  }
  return structural.length ? rejected(structural) : { rows, runMark };
}

// 这份文件是不是当前这次运行导出的：same 是｜other 是另一次运行的｜unknown 文件里没有标识，看不出来。
const markSource = (runMark, runId) => (runMark && runId ? (runMark === runId ? 'same' : 'other') : 'unknown');

module.exports = { readAdjustSheet, markSource };
