'use strict';

// 平盘对账·把结果写成 xlsx（在后台线程运行），各功能的导出共用：写格、写工作表、发布一个或拆成多个文件。
// 先写目标目录下的临时文件，写完核对目标身份后改名（同业务OP校验的做法）：选择保存位置之后目标处新出现同名文件、
// 或要替换的文件被改动时不覆盖。
// 行数超过单个文件的上限（PART_ROWS，低于 Excel 单表上限）时拆成多个文件：在所选文件名后加 _01、_02…，各文件表头相同、行按原顺序接续。
// 拆出的文件名已被占用时不覆盖、整次不导出。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { withBoundedWorkbook } = require('../bounded-xlsx-writer');
const { encodeExcelStXstring, assertExcelCellTextLength } = require('../../backend/xlsx/excel-text');
const { outputOf, clipNote } = require('../../backend/position-recon/cells');
const { targetIdentity } = require('../biz-op-check/target-identity');
const { exportError, assertTargetUnchanged, publish } = require('./publish');

const MAX_SHEET_ROWS = 1048575;
const PART_ROWS = 1000000;
const HEADER_FONT = Object.freeze({ name: '微软雅黑', bold: true });
const DEFAULT_WIDTH = 16;

function setText(cell, value) {
  cell.value = encodeExcelStXstring(assertExcelCellTextLength(String(value)));
  cell.numFmt = '@';
}
// 按原表存放的值写出（cells.js outputOf），不改写。
function setStored(cell, stored) {
  const { value, numFmt } = outputOf(stored);
  if (value === null || value === undefined) return;
  if (typeof value === 'string') { setText(cell, value); return; }
  cell.value = value;
  if (numFmt) cell.numFmt = numFmt;
}

// 程序拼出来的说明：空的不写，太长的截断。
function setNote(cell, value) {
  const text = clipNote(String(value));
  if (text) setText(cell, text);
}

// 目标位置上的是不是这次写出的那个文件：按改名前记下的设备、文件标识、大小与修改时间认（改名会更新变更时间，不看它）。
// 有的网络盘不给文件标识：认不出，当成不是。
const isOwnFile = (own, now) => own.ino !== '0' && ['dev', 'ino', 'size', 'mtimeNs'].every((field) => own[field] === now[field]);

// 多个文件一起发布：都先写成目标目录下的临时文件，全部写完后逐个改名；目标位置已有文件时不覆盖。
async function publishParts(partPaths, writePart) {
  const occupied = partPaths.filter((item) => targetIdentity(item));
  if (occupied.length) {
    throw exportError('POSITION_RECON_TARGET_EXISTS', `这次要拆成 ${partPaths.length} 个文件，其中${occupied.slice(0, 3).map((item) => `「${path.basename(item)}」`).join('、')}${occupied.length > 3 ? ` 等 ${occupied.length} 个` : ''}已经存在；为免覆盖未写入，请换一个文件名或先移走这些文件`);
  }
  const temps = [];
  const published = [];
  try {
    for (let index = 0; index < partPaths.length; index += 1) {
      temps.push(path.join(path.dirname(partPaths[index]), `.position-recon-${randomUUID()}.tmp`));
      await writePart(temps[index], index);
    }
    for (let index = 0; index < partPaths.length; index += 1) {
      assertTargetUnchanged(null, targetIdentity(partPaths[index]));
      fs.chmodSync(temps[index], 0o666 & ~process.umask());
      // 身份在改名前取：改名之后再取，取到的可能已经是别的程序换上来的文件。
      const identity = targetIdentity(temps[index]);
      try { fs.renameSync(temps[index], partPaths[index]); } catch (error) {
        if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw exportError('POSITION_RECON_TARGET_BUSY', '目标位置没有写入权限或被其他程序占用，请另选保存位置');
        throw error;
      }
      published.push({ path: partPaths[index], identity });
    }
  } catch (error) {
    // 已经改名到位的是这一次新建的文件，撤掉，不留半套；其间被别的程序换掉的不删。撤不掉的要说出来，免得把半套当成全部。
    const left = [];
    for (const item of published) {
      try {
        const now = targetIdentity(item.path);
        if (!now) continue;
        if (!isOwnFile(item.identity, now)) { left.push(`「${path.basename(item.path)}」（写出后被其他程序改动，或认不出是不是这次写出的，未删除）`); continue; }
        fs.rmSync(item.path);
      } catch (_cleanupError) { left.push(`「${path.basename(item.path)}」（没能删除）`); }
    }
    if (left.length) {
      throw exportError(error.code || 'POSITION_RECON_EXPORT_INCOMPLETE', `${error.message}。这次导出没有完成，目标位置还留着${left.join('、')}，内容不完整，请勿使用并手动处理`);
    }
    throw error;
  } finally {
    for (const item of temps) { try { fs.rmSync(item, { force: true }); } catch (_cleanupError) { /* 留给系统清理 */ } }
  }
}

// 可以分多次取的行游标：取完以后一直报“已取完”。
// Node 22（Electron 36 自带）的 node:sqlite 迭代器取完后再取一次，会把查询从头重新执行一遍（Node 24 起不会）；
// 拆成多个文件时，先取完的工作表在后面的文件里还会被取一次，不拦住就会把整张工作表重复写出。
function resumable(iterator) {
  let finished = false;
  return {
    next() {
      if (finished) return { done: true, value: undefined };
      const step = iterator.next();
      if (step.done) finished = true;
      return step;
    }
  };
}
// textColumns：整列预设为文本格式的列下标（空白格里手工填的单号不会被 Excel 当成数字、丢掉前导零）。
// records：resumable 游标，至多取 limit 行（没取完的留给下一个文件接着取）。
// headerMark：{ column, text }，写在表头行第 column 列（从 1 起）的文字（运行标识）。
async function writeSheet(session, name, headers, records, fillRow, { textColumns = [], limit = MAX_SHEET_ROWS, headerMark = null } = {}) {
  const sheet = session.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = headers.map((_header, index) => ({ width: DEFAULT_WIDTH, ...(textColumns.includes(index) ? { style: { numFmt: '@' } } : {}) }));
  const header = sheet.addRow([...headers]);
  header.font = HEADER_FONT;
  if (headerMark && headerMark.text) setText(header.getCell(headerMark.column), headerMark.text);
  await session.commitRow(header);
  let count = 0;
  while (count < limit) {
    const next = records.next();
    if (next.done) break;
    const row = sheet.addRow([]);
    fillRow(row, next.value);
    await session.commitRow(row);
    count += 1;
  }
  await session.commitSheet(sheet);
  return count;
}
// 没有数据行的工作表（只有表头，供填写）。
const noRecords = () => ({ next: () => ({ done: true, value: undefined }) });

// 拆出的各个文件的路径：所选文件名后加 _01、_02…（位数随文件个数，至少两位）。
function partPathsOf(targetPath, parts) {
  const extension = path.extname(targetPath);
  const stem = targetPath.slice(0, targetPath.length - extension.length);
  const digits = Math.max(2, String(parts).length);
  return Array.from({ length: parts }, (_unused, index) => `${stem}_${String(index + 1).padStart(digits, '0')}${extension}`);
}

// open()：核对过目标之后才调用，返回这次导出的 { total, write(session, limit), close() }——total 是行数最多的那个工作表的行数（决定拆成几个文件）；
//   write 写一个文件、返回各项行数，各工作表接着上一个文件往下取。
// partRows：单个文件每个工作表的行数上限（测试时可调小）。返回 { rows, files: [写出的文件路径], … }。
async function writeExport({ targetPath, expectedTarget: selectedTarget, partRows = PART_ROWS, checkCancel }, open) {
  if (!Number.isInteger(partRows) || partRows < 1 || partRows > MAX_SHEET_ROWS) throw new TypeError('单个文件的行数上限无效');
  const expectedTarget = selectedTarget === undefined ? targetIdentity(targetPath) : selectedTarget;
  assertTargetUnchanged(expectedTarget, targetIdentity(targetPath));
  const plan = open();
  try {
    const writeFile = (filePath) => withBoundedWorkbook({ filePath, safePoint: checkCancel }, async (session) => {
      session.writer.creator = '清结算小助手';
      return plan.write(session, partRows);
    });
    const parts = Math.max(1, Math.ceil(plan.total / partRows));
    if (parts === 1) return { ...await publish(targetPath, writeFile, expectedTarget), files: [targetPath] };
    const files = partPathsOf(targetPath, parts);
    const totals = {};
    await publishParts(files, async (filePath) => {
      for (const [key, value] of Object.entries(await writeFile(filePath))) totals[key] = (totals[key] || 0) + value;
    });
    return { ...totals, files };
  } finally {
    plan.close();
  }
}

module.exports = { MAX_SHEET_ROWS, PART_ROWS, setText, setStored, setNote, resumable, noRecords, writeSheet, writeExport };
