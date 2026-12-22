'use strict';

// 平盘对账·导入（在后台线程运行）。一次导入一张表：
//   平盘渠道分工表      读第 1 个工作表：须有「换汇渠道」列与至少一个名称带“分工”的列；结果直接返回（数据很小，存主库）
//   其余三张（系统导出） 第 1 个工作表的表头须与内置表头逐列一致；逐行校验后写成一个数据文件（staging 内），由服务改名到位
// 任一行不合格整表不导入。差错中心全量表的「业务主键」不得为空或重复（调整时按它认行，spec I9）。
// 只读第 1 个工作表：其余工作表里还有内容时整份不导入（避免漏读而不自知）。
// 文字里大写的 _XHHHH_ 写法（如 AC_X0041_01）读取库会解成另一个字，两个不同的单号会读成同一个，读到即不导入。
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
const READER_BUDGETS = Object.freeze({ memoryBudgetBytes: 32 * MIB, directReadCacheBytes: 16 * MIB, lruMaxEntries: 8192,
  rejectUppercaseXstringEscape: true });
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
// 读取失败的说明：{ row, message }。
function describeReadFailure(error) {
  const context = error && error.context;
  const fragment = context && typeof context.ambiguousEscape === 'string' ? context.ambiguousEscape : '';
  if (fragment) {
    return { row: Number.isInteger(context.rowIndex) ? context.rowIndex : null,
      message: `文字里有「${fragment}」这样的写法，无法确定它就是这几个字符还是代表另一个字（读错会把不同的单号当成同一个），这份文件不导入。请在 Excel 里查找「${fragment}」（勾选区分大小写）改掉后重新导入` };
  }
  return { row: null, message: `无法读取 Excel 文件（仅支持 .xlsx）：${error && error.message ? error.message : String(error)}` };
}
const hasContent = (cell) => Boolean(cell) && (cell.hasFormula || cell.cellType === 'error' || rawText(cell) !== '');
// 第 1 个工作表之外还有内容的工作表名称。
async function otherSheetsWithContent(workbook, primaryIndex) {
  const names = [];
  for (let index = 0; index < workbook.sheets.length; index += 1) {
    if (index === primaryIndex) continue;
    let found = false;
    await workbook.scanSheet(index, (row) => { if (!found && row.cells.some(hasContent)) found = true; });
    if (found) names.push(String(workbook.sheets[index].name || `第 ${index + 1} 个工作表`));
  }
  return names;
}
// 工作表里有合并单元格时的说明（scanned：scanSheet 的返回值）；没有则返回 ''。
// 被合并盖住的格子读出来是空的：分工表里会漏掉渠道，调整页里会被当成“两项留空 = 取消销账”，所以一律不采用，不替用户向下填。
function mergedCellsProblem(scanned) {
  if (!scanned || !scanned.mergedRangeCount) return '';
  const sample = scanned.mergedRanges.slice(0, 5).join('、');
  return `工作表里有 ${scanned.mergedRangeCount} 处合并单元格${sample ? `（如 ${sample}）` : ''}，被合并的格子读出来是空的。请取消合并、逐行填写后再导入`;
}
// 单元格不能直接取值的原因；可以取值时返回 ''。
function cellProblem(cell) {
  if (!cell) return '';
  if (cell.hasFormula) return '含公式，请粘贴为数值后再导入';
  if (cell.cellType === 'error') return '含 Excel 错误值';
  return '';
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
  let headerBad = false;
  const rows = [];
  const seenChannels = new Map();
  return scan((row) => {
    if (!header) {
      if (row.rowIndex !== 1) { errors.add(row.rowIndex, '表头必须位于第一行'); header = []; headerBad = true; return; }
      header = [];
      for (const cell of row.cells) {
        // 超出列数上限的表头不能悄悄略过：那里可能还有一个「换汇渠道」列或新的分工列。
        if (cell.columnIndex >= ASSIGNMENT_MAX_COLUMNS) {
          if (hasContent(cell)) errors.add(1, `分工表最多 ${ASSIGNMENT_MAX_COLUMNS} 列，第 ${cell.columnIndex + 1} 列还有内容`);
          continue;
        }
        if (cellProblem(cell)) errors.add(1, `表头第 ${cell.columnIndex + 1} 列${cellProblem(cell)}`);
        header[cell.columnIndex] = rawText(cell);
      }
      channelIndex = header.indexOf(ASSIGNMENT_CHANNEL_HEADER);
      if (channelIndex >= 0 && header.indexOf(ASSIGNMENT_CHANNEL_HEADER, channelIndex + 1) >= 0) errors.add(1, `表头有不止一个「${ASSIGNMENT_CHANNEL_HEADER}」列`);
      columns = header.map((name, index) => ({ name: name || '', index })).filter((item) => item.name.includes(ASSIGNMENT_COLUMN_MARK));
      if (channelIndex < 0) errors.add(1, `表头缺少「${ASSIGNMENT_CHANNEL_HEADER}」列`);
      if (!columns.length) errors.add(1, `表头没有名称带“${ASSIGNMENT_COLUMN_MARK}”的列`);
      const names = columns.map((item) => item.name);
      const repeated = names.find((name, index) => names.indexOf(name) !== index);
      if (repeated) errors.add(1, `表头有重复的分工列「${repeated}」`);
      headerBad = errors.count > 0;
      return;
    }
    if (headerBad || channelIndex < 0) return;
    const values = [];
    const used = new Map([[channelIndex, ASSIGNMENT_CHANNEL_HEADER], ...columns.map((item) => [item.index, item.name])]);
    let bad = false;
    for (const cell of row.cells) {
      // 换汇渠道与各分工列决定哪些渠道归谁处理：公式的缓存值可能是旧的，错误值会变成一个可选的“分工”，都不采用。
      // 公式在哪一列都不行：数组公式只在起始格留有公式，算出的结果可以铺到右边的换汇渠道、分工列，那些格子看起来只是普通的值。
      if (cell.hasFormula) { bad = true; errors.add(row.rowIndex, `${used.has(cell.columnIndex) ? `「${used.get(cell.columnIndex)}」` : `第 ${cell.columnIndex + 1} 列`}含公式，请把整张分工表粘贴为数值后再导入`); }
      else if (used.has(cell.columnIndex) && cellProblem(cell)) { bad = true; errors.add(row.rowIndex, `「${used.get(cell.columnIndex)}」${cellProblem(cell)}`); }
      // 取值与全量表、对账单的换汇渠道同一口径（数值取规范十进制写法、首尾空白不计），两边才对得上。
      if (cell.columnIndex < ASSIGNMENT_MAX_COLUMNS) values[cell.columnIndex] = textOf(encodeCell(cell));
      else if (hasContent(cell)) { bad = true; errors.add(row.rowIndex, `分工表最多 ${ASSIGNMENT_MAX_COLUMNS} 列，第 ${cell.columnIndex + 1} 列还有内容`); }
    }
    const channel = values[channelIndex] || '';
    if (bad || !channel) return;
    if (channel === '__proto__') { errors.add(row.rowIndex, '换汇渠道名称不能是「__proto__」'); return; }
    if (seenChannels.has(channel)) { errors.add(row.rowIndex, `换汇渠道「${channel}」与第 ${seenChannels.get(channel)} 行重复，一个渠道只能有一行`); return; }
    seenChannels.set(channel, row.rowIndex);
    if (rows.length >= ASSIGNMENT_MAX_ROWS) { errors.add(row.rowIndex, `分工表行数超过 ${ASSIGNMENT_MAX_ROWS} 行`); return; }
    rows.push({ channel, values: columns.map((item) => values[item.index] || '') });
  }).then(() => {
    if (!header) errors.add(null, '文件是空的，没有表头');
    else if (!errors.count && !rows.length) errors.add(null, '没有换汇渠道不为空的数据行');
    // 所有分工列都没填：导进来也选不出任何分工。
    else if (!errors.count && !rows.some((row) => row.values.some(Boolean))) errors.add(null, '各分工列都没有填写内容，无法选择渠道分工');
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
        const formula = cells.findIndex((cell) => cellProblem(cell));
        if (formula >= 0) { headerBad = true; errors.add(1, `表头第 ${formula + 1} 列${cellProblem(cells[formula])}`); return; }
        const actual = cells.map((cell) => rawText(cell));
        for (const column of overflow) actual[column - 1] = rawText(row.cells.find((cell) => cell.columnIndex === column - 1));
        if (overflow.length || headers.some((header, index) => actual[index] !== header)) {
          headerBad = true;
          errors.add(1, `表头须与「${INPUT_LABELS[kind]}」模板的 ${width} 列完全一致：${describeHeaderMismatch(Array.from(actual, (value) => value ?? ''), headers)}`);
        }
        return;
      }
      if (headerBad) return;
      if (!overflow.length && !cells.some(hasContent)) return;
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
    // 账单修复表可以只有表头：当期没有要修复的账单是正常情况，本阶段也只校验与保存（spec I7）。
    else if (!errors.count && !rowCount && kind !== INPUT_KINDS.REPAIR) errors.add(null, '文件没有数据行');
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
    let scanned = null;
    const scan = async (onRow) => { scanned = await workbook.scanSheet(0, onRow); return scanned; };
    result = kind === INPUT_KINDS.ASSIGNMENT
      ? await readAssignment(scan, errors)
      : await readTable(scan, { kind, stagingDir, checkCancel }, errors);
    if (mergedCellsProblem(scanned)) errors.add(null, mergedCellsProblem(scanned));
    if (!errors.count && workbook.sheets.length > 1) {
      const others = await otherSheetsWithContent(workbook, 0);
      if (others.length) {
        errors.add(null, `只读取第一个工作表「${workbook.sheets[0].name}」，但工作表${others.slice(0, 5).map((name) => `「${name}」`).join('、')}${others.length > 5 ? ' 等' : ''}里也有内容（含隐藏的工作表）。为避免漏读，请把要导入的数据放在同一个工作表、删掉其余工作表后重新导入`);
      }
    }
  } catch (error) {
    if (error && error.code === 'POSITION_RECON_CANCELLED') throw error;
    checkCancel();
    const failure = describeReadFailure(error);
    errors.add(failure.row, failure.message);
  } finally {
    if (workbook) await workbook.close();
  }
  // 摘要与读到的内容须是同一份文件：读取期间文件被替换时不导入。
  if (!errors.count && await sha256File(filePath, checkCancel) !== sha256) errors.add(null, '文件在导入过程中被修改，请确认后重新导入');
  if (errors.count) return { status: 'rejected', kind, errorCount: errors.count, errors: errors.list };
  if (kind === INPUT_KINDS.ASSIGNMENT) return { status: 'success', kind, sha256, rowCount: result.rows.length, assignment: result };
  return { status: 'success', kind, sha256, ...result };
}

module.exports = { runImport, describeHeaderMismatch, describeReadFailure, cellProblem, hasContent, mergedCellsProblem };
