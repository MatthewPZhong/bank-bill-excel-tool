'use strict';

// 平盘对账数据匹配·写出（在后台线程运行）：待确认表、匹配明细、不平表、银行流水、平盘对账单匹配表、平盘订单修复表。
// 每一栏有哪些列、哪些行见 backend/position-recon/data-matching/result-rows.js；写格、拆分与发布见 ../workbook-export.js。
// 🔴 31 列、46 列除写明要换的几格外，逐格取原表存放的值，不改写。待确认表拆成多个文件时，每个文件都带齐各工作表。
const { RUN_MARK_PREFIX } = require('../../../backend/position-recon/definitions');
const { PENDING_SHEETS, ADJUST_HEADERS } = require('../../../backend/position-recon/data-matching/definitions');
const { ALL_ROWS, openMatch, SECTIONS } = require('../../../backend/position-recon/data-matching/result-rows');
const { YELLOW_FILL } = require('../../exceljs-writer');
const { setStored, resumable, noRecords, writeSheet, writeExport } = require('../workbook-export');

// 一栏写成一张工作表。
function sheetOf(section) {
  const records = resumable(section.read(ALL_ROWS, 0));
  const marks = new Set();
  return { total: section.total(), write: (session, limit) => writeSheet(session, section.name, section.headers, records, (row, record) => {
    marks.clear();
    section.cellsOf(record, marks).forEach((stored, index) => {
      if (stored === null) return;
      const cell = row.getCell(index + 1);
      setStored(cell, stored);
      if (marks.has(index)) cell.fill = YELLOW_FILL;
    });
  }, { limit }) };
}
// 供填写的空表。运行标识写在表头行、规定的列之后那一格：把整行贴过来时不会被盖掉。
const adjustSheet = ({ meta }) => (session) => writeSheet(session, PENDING_SHEETS.ADJUST, ADJUST_HEADERS, noRecords(), () => {}, { textColumns: ADJUST_HEADERS.map((_header, index) => index),
  headerMark: { column: ADJUST_HEADERS.length + 1, text: `${RUN_MARK_PREFIX}${meta.runId}` } });

// 几栏写成一个文件。counted：{ 名称: 哪一栏 }，返回结果里另报这几栏的行数。
function planOf(sheets, counted, tail = async () => {}) {
  return {
    total: Math.max(...Object.values(sheets).map((sheet) => sheet.total)),
    async write(session, limit) {
      const written = {};
      for (const [key, sheet] of Object.entries(sheets)) written[key] = await sheet.write(session, limit);
      await tail(session);
      return Object.fromEntries(Object.entries(counted).map(([name, key]) => [name, written[key]]));
    }
  };
}
const pick = (opened, keys, options = {}) => Object.fromEntries(keys.map((key) => [key, sheetOf(SECTIONS[key](opened, options[key]))]));
const PLANS = Object.freeze({
  pending: (opened) => planOf(pick(opened, ['channels', 'pairs', 'order-gaps', 'flow-gaps', 'listed'], { pairs: { farthestFirst: true } }), { rows: 'pairs', orderGaps: 'order-gaps', flowGaps: 'flow-gaps' }, adjustSheet(opened)),
  pairs: (opened) => planOf(pick(opened, ['pairs'], { pairs: { farthestFirst: true } }), { rows: 'pairs' }),
  gaps: (opened) => planOf(pick(opened, ['order-gaps', 'flow-gaps', 'channels', 'listed']), { rows: 'order-gaps', flowGaps: 'flow-gaps' }),
  flows: (opened) => planOf(pick(opened, ['flows']), { rows: 'flows' }),
  matching: (opened) => planOf(pick(opened, ['matching']), { rows: 'matching' }),
  repair: (opened) => planOf(pick(opened, ['repair']), { rows: 'repair' })
});

// mode：pending 待确认表（只用于运行结果）｜pairs 匹配明细｜gaps 不平表｜flows 银行流水｜matching 平盘对账单匹配表｜repair 平盘订单修复表。
// orderBatch、flowBatch 见 openMatch（批次不用给）。
async function runMatchExport({ dbPath, lostMessage, orderBatch, flowBatch, targetPath, mode, expectedTarget, partRows }, { checkCancel }) {
  if (!Object.hasOwn(PLANS, String(mode))) throw new TypeError('导出类型无效');
  return writeExport({ targetPath, expectedTarget, partRows, checkCancel }, () => {
    const opened = openMatch({ dbPath, lostMessage, orderBatch, flowBatch });
    try { return { ...PLANS[mode](opened), close: () => opened.db.close() }; } catch (error) { opened.db.close(); throw error; }
  });
}

module.exports = { runMatchExport };
