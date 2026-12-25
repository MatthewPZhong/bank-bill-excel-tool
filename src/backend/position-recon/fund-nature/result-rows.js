'use strict';

// 平盘资金性质校验·读取一份结果文件（导出、回导、数据管理共用）。46 列原值：运行结果的在输入文件里（银行对账单、买入方对账单），
// 批次的在自己的 final_cells 里，不再依赖输入文件。
const { lostInput, attach, assertMeta, openReadonly } = require('../files');
const { B, BANK_HEADERS, INPUT_KINDS, INPUT_LABELS, OUTCOME } = require('./definitions');
const { FORMAT, LOST_BUYER } = require('./files');

const fromInput = (schema) => `(SELECT c.cells FROM ${schema}.bank_cells c WHERE c.seq = r.seq)`;
// 把运行结果用到的对账单挂到 db 上，返回取别名 r 那一行 46 列原值的 SQL。
function attachInputs(db, { bankPath, buyerPath = null }) {
  attach(db, INPUT_KINDS.BANK, bankPath, lostInput(INPUT_LABELS[INPUT_KINDS.BANK]));
  assertMeta(db, { kind: INPUT_KINDS.BANK }, INPUT_KINDS.BANK, FORMAT);
  if (!buyerPath) return fromInput(INPUT_KINDS.BANK);
  attach(db, INPUT_KINDS.BUYER, buyerPath, LOST_BUYER);
  assertMeta(db, { kind: INPUT_KINDS.BUYER }, INPUT_KINDS.BUYER, FORMAT);
  return `CASE r.src WHEN 0 THEN ${fromInput(INPUT_KINDS.BANK)} ELSE ${fromInput(INPUT_KINDS.BUYER)} END`;
}
// 只读打开。lostMessage：这份结果文件丢了的话给用户的说明。返回 { db, meta, cells }：cells 见 attachInputs。用完由调用方关闭 db。
function openResult({ dbPath, lostMessage, bankPath, buyerPath }) {
  const db = openReadonly(dbPath, lostMessage);
  try {
    const meta = assertMeta(db, {}, 'main', FORMAT);
    return { db, meta, cells: meta.kind === 'batch' ? '(SELECT c.cells FROM final_cells c WHERE c.src = r.src AND c.seq = r.seq)' : attachInputs(db, { bankPath, buyerPath }) };
  } catch (error) {
    db.close();
    throw error;
  }
}

const ROW_COLUMNS = 'r.src, r.seq, r.scope, r.outcome, r.reason, r.old_type AS oldType, r.old_fx AS oldFx, r.new_type AS newType, r.new_fx AS newFx, r.basis';
// 某个去向的各行，按对账单里的先后，带 46 列原值。table：'results' 是自动判定的结果，'final_rows' 叠加了人工调整。
// 先按索引取出要的那几行、再取它们的原值：翻到很后面的页时，跳过的行不用取。
const rowsSql = (table, cells) => `SELECT r.*, ${cells} AS cells FROM (SELECT ${ROW_COLUMNS} FROM ${table} r WHERE r.outcome = ? ORDER BY r.src, r.seq LIMIT ? OFFSET ?) r ORDER BY r.src, r.seq`;

// 这一行改了哪几格：[{ index（46 列里的下标）, column, oldValue, newValue }]。只有“已改”的才有。
function changesOf(row) {
  if (row.outcome !== OUTCOME.CHANGED) return [];
  return [[B.fundType, row.oldType, row.newType], [B.fxChannel, row.oldFx, row.newFx]].filter(([, before, after]) => before !== after)
    .map(([index, oldValue, newValue]) => ({ index, column: BANK_HEADERS[index], oldValue, newValue }));
}

module.exports = { attachInputs, openResult, rowsSql, changesOf };
