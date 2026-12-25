'use strict';

// 平盘资金性质校验·写出（在后台线程运行）：待确认表、校验结果、未处理清单、调拨平盘对账单。写格、拆分与发布见 ../workbook-export.js。
// 🔴 银行对账单的 46 列除 FundType、fxChannel 改过的格子（标黄）外，逐格取原表存放的值，不改写。
// 待确认表拆成多个文件时，每个文件都带齐各工作表（调整填在哪一个里都行，回导填了的那一个）。
const {
  B, BANK_HEADERS, TRANSFER_HEADERS, OUTCOME, PENDING_SHEETS, DETAIL_LEAD_HEADERS, DETAIL_HEADERS, RESULT_LEAD_HEADERS, RESULT_SHEET_NAME, UNRESOLVED_SHEET_NAME,
  TRANSFER_EXTRA_HEADERS, MISSING_HEADERS, CHANNEL_HEADERS
} = require('../../../backend/position-recon/fund-nature/definitions');
const { MISSING_LABELS } = require('../../../backend/position-recon/fund-nature/transfers');
const { REASON_LABELS } = require('../../../backend/position-recon/fund-nature/decide');
const { openResult, rowsSql, changesOf } = require('../../../backend/position-recon/fund-nature/result-rows');
const { RUN_MARK_PREFIX } = require('../../../backend/position-recon/definitions');
const { canonicalizeDecimal } = require('../../financial-decimal');
const { buildHitDetail, YELLOW_FILL } = require('../../exceljs-writer');
const { setText, setStored, resumable, noRecords, writeSheet, writeExport } = require('../workbook-export');

const NOTE_MAX = 30000;
const ALL_ROWS = -1;
// 我的范围以外、由我作为发起方回填的行（scope 1）从哪来的。补导进来的也可能就在我的渠道里。
const outsideNote = ({ src }) => `${src === 0 ? '不在我的渠道里' : '在补导的买入方对账单里'}，由我作为发起方回填`;

// 程序拼出来的说明：长得超出一格放得下的，截断并写明（不能因为一格写不下就整份导不出来）。
function setNote(cell, value) {
  const text = String(value);
  if (text) setText(cell, text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX)}…（太长，后面的没有写出）` : text);
}
// 命中明细：buildHitDetail 的结果已经按写盘要求编码过，直接写。
function setChanges(cell, changes) {
  const text = buildHitDetail(changes);
  if (text.length > NOTE_MAX) { setNote(cell, `改了 ${changes.map((change) => change.column).join('、')}`); return; }
  if (text) { cell.value = text; cell.numFmt = '@'; }
}
// 比较用的金额是规范十进制文本：转成数值不丢位的写数值，否则写文本。
function setAmount(cell, amount) {
  const value = Number(amount);
  let same;
  try { same = Number.isFinite(value) && canonicalizeDecimal(String(value)) === amount; } catch (_error) { same = false; }
  if (same) cell.value = value; else setText(cell, amount);
}
// 46 列原值；changes 里的格子写改后的值并标黄。
function setBankCells(row, offset, cells, changes) {
  JSON.parse(cells).forEach((stored, index) => {
    const cell = row.getCell(offset + index + 1);
    const change = changes.find((item) => item.index === index);
    if (!change) { setStored(cell, stored); return; }
    if (change.newValue) setText(cell, change.newValue);
    cell.fill = YELLOW_FILL;
  });
}

// 待确认、改动明细、未命中、由发起方回填、未处理清单共用的布局（DETAIL_HEADERS）。改动明细的「原因」写改了什么。
function fillDetail(row, record) {
  const changes = changesOf(record);
  if (changes.length) setChanges(row.getCell(2), changes);
  else setNote(row.getCell(2), record.reason ? REASON_LABELS[record.reason] : record.scope === 1 ? outsideNote(record) : '');
  setNote(row.getCell(3), record.scope === 1 && (changes.length || record.reason) ? `${outsideNote(record)}。${record.basis}` : record.basis);
  if (!changes.length) {
    if (record.newType) setText(row.getCell(4), record.newType);
    if (record.newFx) setText(row.getCell(5), record.newFx);
  }
  setBankCells(row, DETAIL_LEAD_HEADERS.length, record.cells, changes);
}

const detailRows = (db, cells, table, outcome) => resumable(db.prepare(rowsSql(table, cells)).iterate(outcome, ALL_ROWS, 0));
const countOf = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
// openOnly：人工已经填好的不列。
function missingSheet(db, { openOnly = false } = {}) {
  const table = openOnly ? '(SELECT * FROM missing_buyers WHERE filled = 0)' : 'missing_buyers';
  const records = resumable(db.prepare(`SELECT * FROM ${table} ORDER BY channel, status, id`).iterate());
  return { total: countOf(db, table), write: (session, limit) => writeSheet(session, PENDING_SHEETS.MISSING, MISSING_HEADERS, records, (row, record) => {
    setNote(row.getCell(1), record.channel);
    setText(row.getCell(2), MISSING_LABELS[record.status]);
    setText(row.getCell(3), record.order_no);
    setText(row.getCell(4), record.currency);
    setAmount(row.getCell(5), record.amount);
    [record.refs, record.main_ids, record.pay_channel, record.note].forEach((value, index) => setNote(row.getCell(index + 6), value));
  }, { limit }) };
}
function transfersSheet(db) {
  const records = resumable(db.prepare('SELECT * FROM transfer_rows ORDER BY seq').iterate());
  return { total: countOf(db, 'transfer_rows'), write: (session, limit) => writeSheet(session, PENDING_SHEETS.TRANSFERS, [...TRANSFER_HEADERS, ...TRANSFER_EXTRA_HEADERS], records, (row, record) => {
    JSON.parse(record.cells).forEach((stored, index) => setStored(row.getCell(index + 1), stored));
    [record.out_ref, record.in_ref, record.pay_bank, record.recv_bank, record.note].forEach((value, index) => setNote(row.getCell(TRANSFER_HEADERS.length + index + 1), value));
  }, { limit }) };
}
function channelsSheet(db) {
  const records = resumable(db.prepare('SELECT * FROM channels ORDER BY id').iterate());
  return { total: countOf(db, 'channels'), write: (session, limit) => writeSheet(session, PENDING_SHEETS.CHANNELS, CHANNEL_HEADERS, records, (row, record) => {
    setNote(row.getCell(1), record.label);
    setNote(row.getCell(2), record.fx);
    setText(row.getCell(3), record.owner);
    row.getCell(4).value = record.rows;
    setNote(row.getCell(5), record.note);
  }, { limit }) };
}

// 每种导出给出 { total, write(session, limit) }，含义见 workbook-export.js writeExport。rows 是明细行数，不含附表；missing 是附表里缺买入方流水的笔数。
function pendingPlan({ db, meta, cells }) {
  const details = [[PENDING_SHEETS.PENDING, OUTCOME.PENDING], [PENDING_SHEETS.CHANGED, OUTCOME.CHANGED], [PENDING_SHEETS.MISSED, OUTCOME.MISSED], [PENDING_SHEETS.INITIATOR, OUTCOME.INITIATOR]]
    .map(([name, outcome]) => ({ name, records: detailRows(db, cells, 'results', outcome) }));
  const counts = db.prepare('SELECT outcome, COUNT(*) AS n FROM results GROUP BY outcome').all().map((row) => row.n);
  const missingBuyers = missingSheet(db);
  const extras = [transfersSheet(db), channelsSheet(db)];
  const lead = DETAIL_LEAD_HEADERS.length;
  return {
    total: Math.max(0, ...counts, ...[missingBuyers, ...extras].map((sheet) => sheet.total)),
    async write(session, limit) {
      let rows = 0;
      for (const { name, records } of details) rows += await writeSheet(session, name, DETAIL_HEADERS, records, fillDetail, { limit });
      const missing = await missingBuyers.write(session, limit);
      for (const sheet of extras) await sheet.write(session, limit);
      // 运行标识写在表头行、规定的列之后那一格：把整行贴过来时不会被盖掉。
      await writeSheet(session, PENDING_SHEETS.ADJUST, DETAIL_HEADERS, noRecords(), () => {}, { textColumns: [0, lead + B.bizId, lead + B.fundType, lead + B.fxChannel],
        headerMark: { column: DETAIL_HEADERS.length + 1, text: `${RUN_MARK_PREFIX}${meta.runId}` } });
      return { rows, missing };
    }
  };
}
// 校验结果：FundType 或换汇渠道有变化的行（含不在我的渠道里、由我回填的）。没处理的待确认、保持原值的不在里面。
function resultPlan({ db, cells }) {
  const records = detailRows(db, cells, 'final_rows', OUTCOME.CHANGED);
  return {
    total: db.prepare('SELECT COUNT(*) AS n FROM final_rows WHERE outcome = ?').get(OUTCOME.CHANGED).n,
    write: async (session, limit) => ({ rows: await writeSheet(session, RESULT_SHEET_NAME, [...RESULT_LEAD_HEADERS, ...BANK_HEADERS], records, (row, record) => {
      const changes = changesOf(record);
      setChanges(row.getCell(1), changes);
      setNote(row.getCell(2), record.basis);
      setBankCells(row, RESULT_LEAD_HEADERS.length, record.cells, changes);
    }, { limit }) })
  };
}
function unresolvedPlan({ db, cells }) {
  const records = detailRows(db, cells, 'final_rows', OUTCOME.PENDING);
  const missing = missingSheet(db, { openOnly: true });
  return {
    total: Math.max(db.prepare('SELECT COUNT(*) AS n FROM final_rows WHERE outcome = ?').get(OUTCOME.PENDING).n, missing.total),
    async write(session, limit) {
      const rows = await writeSheet(session, UNRESOLVED_SHEET_NAME, DETAIL_HEADERS, records, fillDetail, { limit });
      return { rows, missing: await missing.write(session, limit) };
    }
  };
}
function transfersPlan({ db }) {
  const sheet = transfersSheet(db);
  return { total: sheet.total, write: async (session, limit) => ({ rows: await sheet.write(session, limit) }) };
}
const PLANS = Object.freeze({ pending: pendingPlan, result: resultPlan, unresolved: unresolvedPlan, transfers: transfersPlan });

// mode：pending 待确认表（只用于运行结果）｜result 校验结果｜unresolved 未处理清单｜transfers 调拨平盘对账单。
// 运行结果的 46 列在输入文件里，要给 bankPath、buyerPath（没有补导过为 null）；批次不用。lostMessage 见 openResult。
async function runFundExport({ dbPath, lostMessage, bankPath, buyerPath, targetPath, mode, expectedTarget, partRows }, { checkCancel }) {
  if (!Object.hasOwn(PLANS, String(mode))) throw new TypeError('导出类型无效');
  return writeExport({ targetPath, expectedTarget, partRows, checkCancel }, () => {
    const opened = openResult({ dbPath, lostMessage, bankPath, buyerPath });
    try { return { ...PLANS[mode](opened), close: () => opened.db.close() }; } catch (error) { opened.db.close(); throw error; }
  });
}

module.exports = { runFundExport };
