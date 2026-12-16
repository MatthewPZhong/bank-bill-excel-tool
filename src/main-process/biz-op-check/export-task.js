'use strict';

// 业务OP校验·写出（在后台线程运行）：结果表（差异 / 完整）与导入失败报告。
// 先写目标目录下的临时文件，写完再改名为目标文件；覆盖已有文件时沿用它原来的权限。结果表以另存为对话框返回时
// 主进程记下的目标身份为准，写出前、改名前各核对一次：其间目标位置新出现了同名文件、或要替换的文件被改动时
// 不覆盖（只剩核对与改名之间的瞬间，同 B304）。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { withBoundedWorkbook } = require('../bounded-xlsx-writer');
const { classifyNumericOutput } = require('../../backend/xlsx/number-date');
const { encodeExcelStXstring, assertExcelCellTextLength } = require('../../backend/xlsx/excel-text');
const { RESULT_HEADERS, RESULT_AMOUNT_COLUMNS } = require('../../backend/biz-op-check/definitions');
const { RESULT_COLUMNS, openReadonly, assertMeta } = require('../../backend/biz-op-check/files');
const { targetIdentity, sameTarget } = require('./target-identity');

const MAX_SHEET_ROWS = 1048575;
const HEADER_FONT = Object.freeze({ name: '微软雅黑', bold: true });
const AMOUNT_INDEXES = new Set(RESULT_AMOUNT_COLUMNS);
const RESULT_WIDTHS = Object.freeze([14, 18, 14, 22, 12, 8, 12, 16, 12, 16, 16, 16, 16, 18, 14, 26, 14, 26, 36]);

function exportError(code, message) { return Object.assign(new Error(message), { code }); }

function setText(cell, value) {
  cell.value = encodeExcelStXstring(assertExcelCellTextLength(value));
  cell.numFmt = '@';
}
// 金额能无损写成 Excel 数值时写数值（按小数位生成显示格式），否则写文本，不丢精度。
function setAmount(cell, value) {
  const projection = classifyNumericOutput(value);
  if (projection.outputType !== 'number') { setText(cell, value); return; }
  cell.value = projection.outputValue;
  cell.numFmt = projection.numFmt || 'General';
}

function assertTargetUnchanged(expectedTarget, current) {
  if (sameTarget(expectedTarget, current)) return;
  throw exportError('BIZOP_TARGET_CHANGED', current && !expectedTarget
    ? '选择保存位置之后，那里出现了同名文件；为免覆盖未写入，请重新导出'
    : '选择保存位置之后，要替换的文件被改动或删除了；为免覆盖未写入，请重新导出');
}

// expectedTarget：选择保存位置时记下的目标身份（targetIdentity 的结果）。给了就在改名前核对，不一致时不覆盖；
//   不给（失败报告写在自己按时间命名的位置）不核对。
async function publish(targetPath, write, { expectedTarget } = {}) {
  const directory = path.dirname(targetPath);
  const tempPath = path.join(directory, `.bizop-${randomUUID()}.tmp`);
  try {
    const result = await write(tempPath);
    const current = targetIdentity(targetPath);
    if (expectedTarget !== undefined) assertTargetUnchanged(expectedTarget, current);
    fs.chmodSync(tempPath, current ? current.mode : (0o666 & ~process.umask()));
    try { fs.renameSync(tempPath, targetPath); } catch (error) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw exportError('BIZOP_TARGET_BUSY', '目标文件正被其他程序打开或没有写入权限，请关闭后重试');
      throw error;
    }
    return result;
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch (_cleanupError) { /* 由下次导出前的系统清理处理 */ }
    throw error;
  }
}

// mode：'diff' 只写差异行，'full' 写全部行。sheetName 为 `{S8} VS {E8}`，超出单表行数上限时续页 (2)、(3)。
// expectedTarget：主进程在另存为对话框返回时记下的目标身份；没给时（直接调用）以写出前的状态为准。
async function runExport({ resultPath, targetPath, mode, startDate, endDate, sheetName, expectedTarget: selectedTarget },
  { checkCancel, progress = () => {} }) {
  const expectedTarget = selectedTarget === undefined ? targetIdentity(targetPath) : selectedTarget;
  // 开始写之前先核对一次：选择保存位置后已经变了就不必写
  assertTargetUnchanged(expectedTarget, targetIdentity(targetPath));
  const db = openReadonly(resultPath);
  try {
    assertMeta(db, { startDate, endDate });
    const rows = db.prepare(`SELECT ${RESULT_COLUMNS.join(', ')} FROM result_rows ${mode === 'diff' ? 'WHERE is_diff = 1' : ''} ORDER BY seq`);
    return await publish(targetPath, (filePath) => withBoundedWorkbook({ filePath, safePoint: checkCancel }, async (session) => {
      session.writer.creator = '网银账单生成小助手';
      let page = 0;
      let sheet = null;
      let sheetRows = 0;
      let total = 0;
      const openSheet = async () => {
        if (sheet) await session.commitSheet(sheet);
        page += 1;
        sheet = session.addWorksheet(page === 1 ? sheetName : `${sheetName}(${page})`, { views: [{ state: 'frozen', ySplit: 1 }] });
        sheet.columns = RESULT_WIDTHS.map((width) => ({ width }));
        const header = sheet.addRow(RESULT_HEADERS);
        header.font = HEADER_FONT;
        await session.commitRow(header);
        sheetRows = 0;
      };
      await openSheet();
      for (const record of rows.iterate()) {
        if (sheetRows === MAX_SHEET_ROWS) await openSheet();
        const row = sheet.addRow([]);
        RESULT_COLUMNS.forEach((column, index) => {
          const value = record[column];
          if (value === null || value === undefined) return;
          if (AMOUNT_INDEXES.has(index)) setAmount(row.getCell(index + 1), value);
          else setText(row.getCell(index + 1), value);
        });
        await session.commitRow(row);
        sheetRows += 1;
        total += 1;
        if (total % 20480 === 0) progress({ phase: 'writing', rows: total });
      }
      await session.commitSheet(sheet);
      return { rows: total, sheets: page };
    }), { expectedTarget });
  } finally {
    db.close();
  }
}

// 导入失败报告：文件名、行号、类型、失败原因（最多 10,000 行，超出时最后一行写明总数）。
async function writeFailureReport({ targetPath, errors, errorCount }) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  return publish(targetPath, (filePath) => withBoundedWorkbook({ filePath }, async (session) => {
    session.writer.creator = '网银账单生成小助手';
    const sheet = session.addWorksheet('失败明细', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [{ width: 40 }, { width: 10 }, { width: 8 }, { width: 80 }];
    const header = sheet.addRow(['文件名', '行号', '类型', '失败原因']);
    header.font = HEADER_FONT;
    await session.commitRow(header);
    for (const item of errors) {
      const row = sheet.addRow([]);
      setText(row.getCell(1), item.file);
      if (item.row !== null && item.row !== undefined) row.getCell(2).value = item.row;
      if (item.kind) setText(row.getCell(3), item.kind === 'OP' ? 'OP' : '流水');
      setText(row.getCell(4), item.message);
      row.getCell(4).alignment = { wrapText: true, vertical: 'top' };
      await session.commitRow(row);
    }
    if (errorCount > errors.length) {
      const row = sheet.addRow([]);
      setText(row.getCell(4), `共 ${errorCount} 处不合格，此处只列出前 ${errors.length} 处`);
      await session.commitRow(row);
    }
    await session.commitSheet(sheet);
    return { rows: errors.length };
  }));
}

module.exports = { runExport, writeFailureReport, MAX_SHEET_ROWS };
