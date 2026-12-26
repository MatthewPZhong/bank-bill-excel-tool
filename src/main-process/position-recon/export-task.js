'use strict';

// 平盘订单销账处理·写出（在后台线程运行）：待确认表、平盘订单销账表、平盘对账单匹配表。写格、拆分与发布见 workbook-export.js。
// 🔴 销账表除「销账类型」「关联ID」外逐格取原表存放的值（cells.js outputOf），不改写；这两列写文本。
// 待确认表拆成多个文件时，每个文件都带齐四个工作表（调整填在哪一个里都行，回导填了的那一个）。
const {
  W, WRITEOFF_HEADERS, STATEMENT_HEADERS, HIT, HIT_LABELS, HIT_RULE_LABELS, PENDING_SHEETS, PENDING_AUX_HEADERS, RUN_MARK_PREFIX,
  WRITEOFF_SHEET_NAME, MATCHING_SHEET_NAME, MATCHING_EXTRA_HEADERS, MATCHING_DEFAULTS
} = require('../../backend/position-recon/definitions');
const { openReadonly, readMeta } = require('../../backend/position-recon/files');
const { setText, setStored, resumable, noRecords, writeSheet, writeExport } = require('./workbook-export');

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
// 每种导出给出 { total, write(session, limit) }，含义见 workbook-export.js writeExport。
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
      const preciseRows = await writeSheet(session, PENDING_SHEETS.PRECISE, headers, precise, fill, { limit });
      const fuzzyRows = await writeSheet(session, PENDING_SHEETS.FUZZY, headers, fuzzy, fill, { limit });
      const missedRows = await writeSheet(session, PENDING_SHEETS.MISSED, headers, missed, fill, { limit });
      // 运行标识写在表头行、辅助列之后那一格：把整行贴过来时不会被盖掉。
      await writeSheet(session, PENDING_SHEETS.ADJUST, WRITEOFF_HEADERS, noRecords(), () => {}, { textColumns: [W.bizKey, W.writeoffType, W.linkId],
        headerMark: { column: headers.length + 1, text: runId ? `${RUN_MARK_PREFIX}${runId}` : '' } });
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
        (row, record) => fillWriteoffCells(row, JSON.parse(record.cells), record.writeoffType, record.linkId), { limit }) };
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
      }, { limit }) };
    }
  };
}

// mode：'pending' 待确认表（运行结果）｜'writeoff' 平盘订单销账表｜'matching' 平盘对账单匹配表。channel 为空表示全部渠道。
// lostMessage：这份结果文件丢了的话给用户的说明。
async function runExport({ dbPath, lostMessage, targetPath, mode, channel = '', expectedTarget, partRows }, { checkCancel }) {
  return writeExport({ targetPath, expectedTarget, partRows, checkCancel }, () => {
    const db = openReadonly(dbPath, lostMessage);
    try {
      let plan;
      if (mode === 'pending') plan = pendingPlan(db);
      else if (mode === 'writeoff') plan = writeoffPlan(db, channel);
      else if (mode === 'matching') plan = matchingPlan(db, channel);
      else throw new TypeError('导出类型无效');
      return { ...plan, close: () => db.close() };
    } catch (error) {
      db.close();
      throw error;
    }
  });
}

module.exports = { runExport, resumable };
