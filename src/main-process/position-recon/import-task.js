'use strict';

// 平盘对账·导入（在后台线程运行）。一次导入一张表：
//   平盘渠道分工表      读第 1 个工作表：须有「换汇渠道」列与至少一个名称带“分工”的列；结果直接返回（数据很小，存主库）
//   其余三张（系统导出） 第 1 个工作表的表头须与内置表头逐列一致；逐行校验后写成一个数据文件（staging 内），由服务改名到位
// 任一行不合格整表不导入。差错中心全量表的「业务主键」不得为空或重复（调整时按它认行，spec I9）。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { openRichWorkbook } = require('../../backend/xlsx/rich-workbook');
const {
  INPUT_KINDS, INPUT_LABELS, INPUT_HEADERS, ASSIGNMENT_CHANNEL_HEADER, ASSIGNMENT_COLUMN_MARK, W, S
} = require('../../backend/position-recon/definitions');
const { rawText, encodeCell, textOf } = require('../../backend/position-recon/cells');
const { DDL, createFile, writeMeta, fsyncFile } = require('../../backend/position-recon/files');

const MIB = 1024 * 1024;
const READER_BUDGETS = Object.freeze({ memoryBudgetBytes: 32 * MIB, directReadCacheBytes: 16 * MIB, lruMaxEntries: 8192 });
const COMMIT_EVERY = 20000;
const ERROR_LIMIT = 200;
const ASSIGNMENT_MAX_ROWS = 20000;
const ASSIGNMENT_MAX_COLUMNS = 200;
const MESSAGE_LIMIT = 500;

function clip(message) {
  const text = String(message);
  return text.length <= MESSAGE_LIMIT ? text : `${Array.from(text).slice(0, MESSAGE_LIMIT).join('')}…`;
}
async function sha256File(filePath, checkCancel) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: MIB })) { checkCancel(); hash.update(chunk); }
  return hash.digest('hex');
}
function createErrors() {
  const errors = [];
  let count = 0;
  return { add(row, message) { count += 1; if (errors.length < ERROR_LIMIT) errors.push({ row, message: clip(message) }); },
    get count() { return count; }, list: errors };
}
function rowCells(row, width) {
  const cells = new Array(width).fill(undefined);
  const overflow = [];
  for (const cell of row.cells) {
    if (cell.columnIndex < width) cells[cell.columnIndex] = cell;
    else if (cell.hasFormula || rawText(cell) !== '') overflow.push(cell.columnIndex + 1);
  }
  return { cells, overflow };
}

function describeHeaderMismatch(actual, expected) {
  const lines = [];
  const width = Math.max(actual.length, expected.length);
  for (let index = 0; index < width && lines.length < 6; index += 1) {
    const want = expected[index];
    const got = actual[index] ?? '';
    if (want === got) continue;
    if (want === undefined) lines.push(`第 ${index + 1} 列「${got}」多出`);
    else lines.push(`第 ${index + 1} 列应为「${want}」，实际为「${got || '（空）'}」`);
  }
  return lines.join('；');
}

function readAssignment(scan, errors) {
  let header = null;
  let channelIndex = -1;
  let columns = [];
  const rows = [];
  return scan((row) => {
    if (!header) {
      if (row.rowIndex !== 1) { errors.add(row.rowIndex, '表头必须位于第一行'); header = []; return; }
      header = [];
      for (const cell of row.cells) if (cell.columnIndex < ASSIGNMENT_MAX_COLUMNS) header[cell.columnIndex] = rawText(cell);
      channelIndex = header.indexOf(ASSIGNMENT_CHANNEL_HEADER);
      columns = header.map((name, index) => ({ name: name || '', index })).filter((item) => item.name.includes(ASSIGNMENT_COLUMN_MARK));
      if (channelIndex < 0) errors.add(1, `表头缺少「${ASSIGNMENT_CHANNEL_HEADER}」列`);
      if (!columns.length) errors.add(1, `表头没有名称带“${ASSIGNMENT_COLUMN_MARK}”的列`);
      const names = columns.map((item) => item.name);
      const repeated = names.find((name, index) => names.indexOf(name) !== index);
      if (repeated) errors.add(1, `表头有重复的分工列「${repeated}」`);
      return;
    }
    if (errors.count) return;
    const values = [];
    for (const cell of row.cells) values[cell.columnIndex] = rawText(cell);
    const channel = values[channelIndex] || '';
    if (!channel) return;
    if (rows.length >= ASSIGNMENT_MAX_ROWS) { errors.add(row.rowIndex, `分工表行数超过 ${ASSIGNMENT_MAX_ROWS} 行`); return; }
    rows.push({ channel, values: columns.map((item) => values[item.index] || '') });
  }).then(() => {
    if (!header) errors.add(null, '文件是空的，没有表头');
    else if (!errors.count && !rows.length) errors.add(null, '没有换汇渠道不为空的数据行');
    return { columns: columns.map((item) => item.name), rows };
  });
}

async function readTable(scan, { kind, stagingDir, checkCancel }, errors) {
  const headers = INPUT_HEADERS[kind];
  const width = headers.length;
  const fileName = `${randomUUID()}.sqlite`;
  const filePath = path.join(stagingDir, fileName);
  const db = createFile(filePath);
  let rowCount = 0;
  const channels = new Set();
  try {
    db.exec(`${DDL.meta}; ${DDL.inputRows}; BEGIN`);
    const insert = db.prepare('INSERT INTO rows (seq, k1, k2, cells) VALUES (?, ?, ?, ?)');
    const bizKeys = kind === INPUT_KINDS.SOURCE ? new Map() : null;
    let headerSeen = false;
    let headerBad = false;
    let pending = 0;
    await scan((row) => {
      const { cells, overflow } = rowCells(row, width);
      if (!headerSeen) {
        headerSeen = true;
        if (row.rowIndex !== 1) { headerBad = true; errors.add(row.rowIndex, '表头必须位于第一行'); return; }
        const actual = cells.map((cell) => rawText(cell));
        for (const column of overflow) actual[column - 1] = rawText(row.cells.find((cell) => cell.columnIndex === column - 1));
        if (overflow.length || headers.some((header, index) => actual[index] !== header)) {
          headerBad = true;
          errors.add(1, `表头须与「${INPUT_LABELS[kind]}」模板的 ${width} 列完全一致：${describeHeaderMismatch(Array.from(actual, (value) => value ?? ''), headers)}`);
        }
        return;
      }
      if (headerBad) return;
      if (!overflow.length && cells.every((cell) => rawText(cell) === '')) return;
      rowCount += 1;
      if (rowCount % 1024 === 0) checkCancel();
      const problems = [];
      if (overflow.length) problems.push(`第 ${overflow.join('、')} 列超出模板列数`);
      cells.forEach((cell, index) => {
        if (!cell) return;
        if (cell.hasFormula) problems.push(`${headers[index]}含公式，请提供原始值`);
        else if (cell.cellType === 'error') problems.push(`${headers[index]}含 Excel 错误值`);
        else if (rawText(cell).includes('\u0000')) problems.push(`${headers[index]}含空字符（U+0000）`);
      });
      const stored = cells.map((cell) => encodeCell(cell));
      let k1 = null;
      let k2 = null;
      if (kind === INPUT_KINDS.SOURCE) {
        k1 = textOf(stored[W.channel]);
        k2 = textOf(stored[W.orderNo]);
        const bizKey = textOf(stored[W.bizKey]);
        if (!bizKey) problems.push('业务主键不能为空');
        else if (bizKeys.has(bizKey)) problems.push(`业务主键「${bizKey}」与第 ${bizKeys.get(bizKey)} 行重复`);
        else bizKeys.set(bizKey, row.rowIndex);
      } else if (kind === INPUT_KINDS.STATEMENT) {
        k1 = textOf(stored[S.channel]);
        k2 = textOf(stored[S.orderNo]);
      }
      if (problems.length) { errors.add(row.rowIndex, problems.join('；')); return; }
      if (errors.count) return;
      if (k1) channels.add(k1);
      insert.run(row.rowIndex, k1, k2, JSON.stringify(stored));
      if (++pending >= COMMIT_EVERY) { db.exec('COMMIT; BEGIN'); pending = 0; }
    });
    if (!headerSeen) errors.add(null, '文件是空的，没有表头');
    else if (!errors.count && !rowCount) errors.add(null, '文件没有数据行');
    // 不合格：文件留在 staging，随 staging 目录一起删除（新建文件不写回滚日志，不做 ROLLBACK）。
    if (errors.count) return null;
    writeMeta(db, { kind });
    db.exec('COMMIT');
    if (kind !== INPUT_KINDS.REPAIR) db.exec('CREATE INDEX rows_k2 ON rows (k2)');
  } finally {
    db.close();
  }
  fsyncFile(filePath);
  return { fileName, rowCount, channelCount: channels.size };
}

// payload：{ kind, filePath, stagingDir }。返回 { status: 'success', ... } 或 { status: 'rejected', errorCount, errors }。
async function runImport({ kind, filePath, stagingDir }, { checkCancel }) {
  if (!Object.values(INPUT_KINDS).includes(kind)) throw new TypeError('未知的导入类型');
  const errors = createErrors();
  const cancelToken = { get cancelled() { try { checkCancel(); return false; } catch (_error) { return true; } } };
  const sha256 = await sha256File(filePath, checkCancel);
  let workbook = null;
  let result = null;
  try {
    workbook = await openRichWorkbook(filePath, { ...READER_BUDGETS, cancelToken, sstTempRoot: path.join(stagingDir, `sst-${randomUUID()}`) });
    const scan = (onRow) => workbook.scanSheet(0, onRow);
    result = kind === INPUT_KINDS.ASSIGNMENT
      ? await readAssignment(scan, errors)
      : await readTable(scan, { kind, stagingDir, checkCancel }, errors);
  } catch (error) {
    if (error && error.code === 'POSITION_RECON_CANCELLED') throw error;
    checkCancel();
    errors.add(null, `无法读取 Excel 文件（仅支持 .xlsx）：${error && error.message ? error.message : String(error)}`);
  } finally {
    if (workbook) await workbook.close();
  }
  // 摘要与读到的内容须是同一份文件：读取期间文件被替换时不导入。
  if (!errors.count && await sha256File(filePath, checkCancel) !== sha256) errors.add(null, '文件在导入过程中被修改，请确认后重新导入');
  if (errors.count) return { status: 'rejected', kind, errorCount: errors.count, errors: errors.list };
  if (kind === INPUT_KINDS.ASSIGNMENT) return { status: 'success', kind, sha256, rowCount: result.rows.length, assignment: result };
  return { status: 'success', kind, sha256, ...result };
}

module.exports = { runImport, describeHeaderMismatch };
