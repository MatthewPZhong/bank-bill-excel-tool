'use strict';

// 平盘对账·写出（在后台线程运行）：待确认表、平盘订单销账表、平盘对账单匹配表。
// 先写目标目录下的临时文件，写完核对目标身份后改名（同业务OP校验的做法）：选择保存位置之后目标处新出现同名文件、
// 或要替换的文件被改动时不覆盖。
// 🔴 销账表除「销账类型」「关联ID」外逐格取原表存放的值（cells.js outputOf），不改写；这两列写文本。
// 行数超过单个文件的上限（PART_ROWS，低于 Excel 单表上限）时拆成多个文件：在所选文件名后加 _01、_02…，各文件表头相同、行按原顺序接续；
// 待确认表的每个文件都带齐四个工作表（调整填在哪一个里都行，回导填了的那一个）。拆出的文件名已被占用时不覆盖、整次不导出。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { withBoundedWorkbook } = require('../bounded-xlsx-writer');
const { encodeExcelStXstring, assertExcelCellTextLength } = require('../../backend/xlsx/excel-text');
const {
  W, WRITEOFF_HEADERS, STATEMENT_HEADERS, HIT, HIT_LABELS, HIT_RULE_LABELS, PENDING_SHEETS, PENDING_AUX_HEADERS, RUN_MARK_PREFIX,
  WRITEOFF_SHEET_NAME, MATCHING_SHEET_NAME, MATCHING_EXTRA_HEADERS, MATCHING_DEFAULTS
} = require('../../backend/position-recon/definitions');
const { outputOf } = require('../../backend/position-recon/cells');
const { openReadonly, readMeta } = require('../../backend/position-recon/files');
const { targetIdentity, sameTarget } = require('../biz-op-check/target-identity');

const MAX_SHEET_ROWS = 1048575;
const PART_ROWS = 1000000;
const HEADER_FONT = Object.freeze({ name: '微软雅黑', bold: true });
const DEFAULT_WIDTH = 16;

function exportError(code, message) { return Object.assign(new Error(message), { code }); }
function setText(cell, value) {
  cell.value = encodeExcelStXstring(assertExcelCellTextLength(String(value)));
  cell.numFmt = '@';
}
function setStored(cell, stored) {
  const { value, numFmt } = outputOf(stored);
  if (value === null || value === undefined) return;
  if (typeof value === 'string') { setText(cell, value); return; }
  cell.value = value;
  if (numFmt) cell.numFmt = numFmt;
}

function assertTargetUnchanged(expectedTarget, current) {
  if (sameTarget(expectedTarget, current)) return;
  throw exportError('POSITION_RECON_TARGET_CHANGED', current && !expectedTarget
    ? '选择保存位置之后，那里出现了同名文件；为免覆盖未写入，请重新导出'
    : '选择保存位置之后，要替换的文件被改动或删除了；为免覆盖未写入，请重新导出');
}
async function publish(targetPath, write, expectedTarget) {
  const tempPath = path.join(path.dirname(targetPath), `.position-recon-${randomUUID()}.tmp`);
  try {
    const result = await write(tempPath);
    const current = targetIdentity(targetPath);
    assertTargetUnchanged(expectedTarget, current);
    fs.chmodSync(tempPath, current ? current.mode : (0o666 & ~process.umask()));
    try { fs.renameSync(tempPath, targetPath); } catch (error) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
        throw exportError('POSITION_RECON_TARGET_BUSY', '目标文件正被其他程序打开或没有写入权限，请关闭后重试');
      }
      throw error;
    }
    return result;
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch (_cleanupError) { /* 留给系统清理 */ }
    throw error;
  }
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
// headerMark：写在表头行、辅助列之后那一格的文字（只有「调整销账订单」有）。
async function writeSheet(session, name, headers, records, fillRow, textColumns = [], limit = MAX_SHEET_ROWS, headerMark = '') {
  const sheet = session.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = headers.map((_header, index) => ({ width: DEFAULT_WIDTH, ...(textColumns.includes(index) ? { style: { numFmt: '@' } } : {}) }));
  const header = sheet.addRow([...headers]);
  header.font = HEADER_FONT;
  if (headerMark) setText(header.getCell(WRITEOFF_HEADERS.length + PENDING_AUX_HEADERS.length + 1), headerMark);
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

// 24 列：原表的值；writeoffType / linkId 不为 null 时覆盖对应两列。
function fillWriteoffCells(row, cells, writeoffType, linkId) {
  cells.forEach((stored, index) => {
    if (index === W.writeoffType && writeoffType !== null) { if (writeoffType) setText(row.getCell(index + 1), writeoffType); return; }
    if (index === W.linkId && linkId !== null) { if (linkId) setText(row.getCell(index + 1), linkId); return; }
    setStored(row.getCell(index + 1), stored);
  });
}

const PENDING_COLUMNS = `seq, hit, rule, pair_no AS pairNo, writeoff_type AS writeoffType, link_id AS linkId, remark, extension,
  statement_matches AS statementMatches, cells`;
// 每种导出：total 是行数最多的那个工作表的行数（决定拆成几个文件）；write(session, limit) 写一个文件，各工作表接着上一个文件往下取。
function pendingPlan(db) {
  const headers = [...WRITEOFF_HEADERS, ...PENDING_AUX_HEADERS];
  const base = WRITEOFF_HEADERS.length;
  const fill = (row, record) => {
    fillWriteoffCells(row, JSON.parse(record.cells), record.hit ? record.writeoffType : null, record.hit ? record.linkId : null);
    if (record.hit) {
      setText(row.getCell(base + 1), HIT_LABELS[record.hit]);
      setText(row.getCell(base + 2), HIT_RULE_LABELS[record.rule] || '');
      row.getCell(base + 3).value = record.pairNo;
    }
    if (record.remark) setText(row.getCell(base + 4), record.remark);
    if (record.extension) setText(row.getCell(base + 5), record.extension);
    row.getCell(base + 6).value = record.statementMatches;
  };
  // 未命中的行配对序号都是空的，按（配对序号，行号）排就是按行号排，三个工作表用同一个索引。
  const rowsOf = (hit) => resumable(db.prepare(`SELECT ${PENDING_COLUMNS} FROM writeoff_rows WHERE participated = 1 AND hit = ? ORDER BY pair_no, seq`).iterate(hit));
  const counts = Object.fromEntries(db.prepare('SELECT hit, COUNT(*) AS total FROM writeoff_rows WHERE participated = 1 GROUP BY hit').all()
    .map((row) => [row.hit, row.total]));
  const { runId } = readMeta(db);
  const [precise, fuzzy, missed] = [rowsOf(HIT.PRECISE), rowsOf(HIT.FUZZY), rowsOf(HIT.NONE)];
  return {
    total: Math.max(counts[HIT.PRECISE] || 0, counts[HIT.FUZZY] || 0, counts[HIT.NONE] || 0),
    async write(session, limit) {
      const preciseRows = await writeSheet(session, PENDING_SHEETS.PRECISE, headers, precise, fill, [], limit);
      const fuzzyRows = await writeSheet(session, PENDING_SHEETS.FUZZY, headers, fuzzy, fill, [], limit);
      const missedRows = await writeSheet(session, PENDING_SHEETS.MISSED, headers, missed, fill, [], limit);
      await writeSheet(session, PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [][Symbol.iterator](), () => {}, [W.bizKey, W.writeoffType, W.linkId],
        MAX_SHEET_ROWS, runId ? `${RUN_MARK_PREFIX}${runId}` : '');
      return { rows: preciseRows + fuzzyRows + missedRows, precise: preciseRows, fuzzy: fuzzyRows, missed: missedRows };
    }
  };
}

function channelFilter(channel, alias) {
  return channel ? { clause: `WHERE ${alias}.channel = ?`, params: [channel] } : { clause: '', params: [] };
}
function writeoffPlan(db, channel) {
  const { clause, params } = channelFilter(channel, 'f');
  const records = resumable(db.prepare(`SELECT f.writeoff_type AS writeoffType, f.link_id AS linkId, w.cells FROM final_rows f
    JOIN writeoff_rows w ON w.seq = f.seq ${clause} ORDER BY f.seq`).iterate(...params));
  return {
    total: db.prepare(`SELECT COUNT(*) AS total FROM final_rows f ${clause}`).get(...params).total,
    async write(session, limit) {
      return { rows: await writeSheet(session, WRITEOFF_SHEET_NAME, WRITEOFF_HEADERS, records,
        (row, record) => fillWriteoffCells(row, JSON.parse(record.cells), record.writeoffType, record.linkId), [], limit) };
    }
  };
}
function matchingPlan(db, channel) {
  const { clause, params } = channelFilter(channel, 'm');
  const batchNo = readMeta(db).batchNo || '';
  const headers = [...STATEMENT_HEADERS, ...MATCHING_EXTRA_HEADERS];
  const base = STATEMENT_HEADERS.length;
  const records = resumable(db.prepare(`SELECT m.process_status AS processStatus, m.hit_label AS hitLabel, m.confirm_status AS confirmStatus, s.cells
    FROM matching_rows m JOIN statement_rows s ON s.seq = m.seq ${clause} ORDER BY m.seq`).iterate(...params));
  return {
    total: db.prepare(`SELECT COUNT(*) AS total FROM matching_rows m ${clause}`).get(...params).total,
    async write(session, limit) {
      return { rows: await writeSheet(session, MATCHING_SHEET_NAME, headers, records, (row, record) => {
        JSON.parse(record.cells).forEach((stored, index) => setStored(row.getCell(index + 1), stored));
        const extras = [batchNo, record.processStatus, record.hitLabel, record.confirmStatus, MATCHING_DEFAULTS.repairStatus,
          MATCHING_DEFAULTS.repairedMainId, MATCHING_DEFAULTS.matchHitType, MATCHING_DEFAULTS.matchMainId];
        extras.forEach((value, index) => { if (value) setText(row.getCell(base + index + 1), value); });
      }, [], limit) };
    }
  };
}

// 拆出的各个文件的路径：所选文件名后加 _01、_02…（位数随文件个数，至少两位）。
function partPathsOf(targetPath, parts) {
  const extension = path.extname(targetPath);
  const stem = targetPath.slice(0, targetPath.length - extension.length);
  const digits = Math.max(2, String(parts).length);
  return Array.from({ length: parts }, (_unused, index) => `${stem}_${String(index + 1).padStart(digits, '0')}${extension}`);
}

// mode：'pending' 待确认表（运行结果）｜'writeoff' 平盘订单销账表｜'matching' 平盘对账单匹配表。channel 为空表示全部渠道。
// partRows：单个文件每个工作表的行数上限（测试时可调小）。返回 { rows, files: [写出的文件路径], … }。
async function runExport({ dbPath, targetPath, mode, channel = '', expectedTarget: selectedTarget, partRows = PART_ROWS }, { checkCancel }) {
  if (!Number.isInteger(partRows) || partRows < 1 || partRows > MAX_SHEET_ROWS) throw new TypeError('单个文件的行数上限无效');
  const expectedTarget = selectedTarget === undefined ? targetIdentity(targetPath) : selectedTarget;
  assertTargetUnchanged(expectedTarget, targetIdentity(targetPath));
  const db = openReadonly(dbPath);
  try {
    let plan;
    if (mode === 'pending') plan = pendingPlan(db);
    else if (mode === 'writeoff') plan = writeoffPlan(db, channel);
    else if (mode === 'matching') plan = matchingPlan(db, channel);
    else throw new TypeError('导出类型无效');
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
    db.close();
  }
}

module.exports = { runExport, resumable };
