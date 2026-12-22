'use strict';

// 平盘对账·写出（在后台线程运行）：待确认表、平盘订单销账表、平盘对账单匹配表。
// 先写目标目录下的临时文件，写完核对目标身份后改名（同业务OP校验的做法）：选择保存位置之后目标处新出现同名文件、
// 或要替换的文件被改动时不覆盖。
// 🔴 销账表除「销账类型」「关联ID」外逐格取原表存放的值（cells.js outputOf），不改写；这两列写文本。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { withBoundedWorkbook } = require('../bounded-xlsx-writer');
const { encodeExcelStXstring, assertExcelCellTextLength } = require('../../backend/xlsx/excel-text');
const {
  W, WRITEOFF_HEADERS, STATEMENT_HEADERS, HIT, HIT_LABELS, HIT_RULE_LABELS, PENDING_SHEETS, PENDING_AUX_HEADERS,
  WRITEOFF_SHEET_NAME, MATCHING_SHEET_NAME, MATCHING_EXTRA_HEADERS, MATCHING_DEFAULTS
} = require('../../backend/position-recon/definitions');
const { outputOf } = require('../../backend/position-recon/cells');
const { openReadonly, readMeta } = require('../../backend/position-recon/files');
const { targetIdentity, sameTarget } = require('../biz-op-check/target-identity');

const MAX_SHEET_ROWS = 1048575;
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

// textColumns：整列预设为文本格式的列下标（空白格里手工填的单号不会被 Excel 当成数字、丢掉前导零）。
async function writeSheet(session, name, headers, records, fillRow, textColumns = []) {
  const sheet = session.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = headers.map((_header, index) => ({ width: DEFAULT_WIDTH, ...(textColumns.includes(index) ? { style: { numFmt: '@' } } : {}) }));
  const header = sheet.addRow([...headers]);
  header.font = HEADER_FONT;
  await session.commitRow(header);
  let count = 0;
  for (const record of records) {
    if (count === MAX_SHEET_ROWS) throw exportError('POSITION_RECON_EXPORT_TOO_LARGE', `「${name}」超过 Excel 单表行数上限，无法导出`);
    const row = sheet.addRow([]);
    fillRow(row, record);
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
function writePending(session, db) {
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
  const hitRows = (hit) => db.prepare(`SELECT ${PENDING_COLUMNS} FROM writeoff_rows WHERE participated = 1 AND hit = ? ORDER BY pair_no, seq`).iterate(hit);
  const missed = db.prepare(`SELECT ${PENDING_COLUMNS} FROM writeoff_rows WHERE participated = 1 AND hit = '' ORDER BY seq`);
  return (async () => {
    const precise = await writeSheet(session, PENDING_SHEETS.PRECISE, headers, hitRows(HIT.PRECISE), fill);
    const fuzzy = await writeSheet(session, PENDING_SHEETS.FUZZY, headers, hitRows(HIT.FUZZY), fill);
    const missedCount = await writeSheet(session, PENDING_SHEETS.MISSED, headers, missed.iterate(), fill);
    await writeSheet(session, PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, [], () => {}, [W.bizKey, W.writeoffType, W.linkId]);
    return { rows: precise + fuzzy + missedCount, precise, fuzzy, missed: missedCount };
  })();
}

function channelFilter(channel, alias) {
  return channel ? { clause: `WHERE ${alias}.channel = ?`, params: [channel] } : { clause: '', params: [] };
}
async function writeWriteoff(session, db, channel) {
  const { clause, params } = channelFilter(channel, 'f');
  const records = db.prepare(`SELECT f.writeoff_type AS writeoffType, f.link_id AS linkId, w.cells FROM final_rows f
    JOIN writeoff_rows w ON w.seq = f.seq ${clause} ORDER BY f.seq`).iterate(...params);
  const rows = await writeSheet(session, WRITEOFF_SHEET_NAME, WRITEOFF_HEADERS, records,
    (row, record) => fillWriteoffCells(row, JSON.parse(record.cells), record.writeoffType, record.linkId));
  return { rows };
}
async function writeMatching(session, db, channel) {
  const { clause, params } = channelFilter(channel, 'm');
  const batchNo = readMeta(db).batchNo || '';
  const headers = [...STATEMENT_HEADERS, ...MATCHING_EXTRA_HEADERS];
  const base = STATEMENT_HEADERS.length;
  const records = db.prepare(`SELECT m.process_status AS processStatus, m.hit_label AS hitLabel, m.confirm_status AS confirmStatus, s.cells
    FROM matching_rows m JOIN statement_rows s ON s.seq = m.seq ${clause} ORDER BY m.seq`).iterate(...params);
  const rows = await writeSheet(session, MATCHING_SHEET_NAME, headers, records, (row, record) => {
    JSON.parse(record.cells).forEach((stored, index) => setStored(row.getCell(index + 1), stored));
    const extras = [batchNo, record.processStatus, record.hitLabel, record.confirmStatus, MATCHING_DEFAULTS.repairStatus,
      MATCHING_DEFAULTS.repairedMainId, MATCHING_DEFAULTS.matchHitType, MATCHING_DEFAULTS.matchMainId];
    extras.forEach((value, index) => { if (value) setText(row.getCell(base + index + 1), value); });
  });
  return { rows };
}

// mode：'pending' 待确认表（运行结果）｜'writeoff' 平盘订单销账表｜'matching' 平盘对账单匹配表。channel 为空表示全部渠道。
async function runExport({ dbPath, targetPath, mode, channel = '', expectedTarget: selectedTarget }, { checkCancel }) {
  const expectedTarget = selectedTarget === undefined ? targetIdentity(targetPath) : selectedTarget;
  assertTargetUnchanged(expectedTarget, targetIdentity(targetPath));
  const db = openReadonly(dbPath);
  try {
    return await publish(targetPath, (filePath) => withBoundedWorkbook({ filePath, safePoint: checkCancel }, async (session) => {
      session.writer.creator = '清结算小助手';
      if (mode === 'pending') return writePending(session, db);
      if (mode === 'writeoff') return writeWriteoff(session, db, channel);
      if (mode === 'matching') return writeMatching(session, db, channel);
      throw new TypeError('导出类型无效');
    }), expectedTarget);
  } finally {
    db.close();
  }
}

module.exports = { runExport };
