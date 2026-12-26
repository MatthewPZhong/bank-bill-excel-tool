'use strict';

// 平盘对账数据匹配·测试用的批次文件：不经过第①、②步，照它们的表结构直接写出两个批次，再调用第③步的任务。渠道、单号、金额均为虚构。
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { WRITEOFF_HEADERS, STATEMENT_HEADERS, PROCESS_STATUS, CONFIRM_STATUS, RUN_MARK_PREFIX } = require('../../src/backend/position-recon/definitions');
const { BANK_HEADERS } = require('../../src/backend/position-recon/fund-nature/definitions');
const base = require('../../src/backend/position-recon/files');
const fund = require('../../src/backend/position-recon/fund-nature/files');
const { DIRECTION } = require('../../src/backend/position-recon/fund-nature/fund-types');
const { runDataMatching } = require('../../src/main-process/position-recon/data-matching/run-task');
const { runMatchAdjust, writeMatchBatch } = require('../../src/main-process/position-recon/data-matching/adjust-task');
const { runMatchExport } = require('../../src/main-process/position-recon/data-matching/export-task');
const { ADJUST_HEADERS, PENDING_SHEETS, DATA_TYPES } = require('../../src/backend/position-recon/data-matching/definitions');
const { num, rowOf } = require('./position-fund-nature');
const { queryFile, writeSheets, readSheets } = require('./position-fund-files');

const FX = 'FX-A';
const DAY_MS = 86400000;
// 日期写成 '12-01' 这样的，都是 2026 年；null 是认不出。
const dateText = (value) => (value === null || value === undefined ? null : `2026-${value}`);
const dayOf = (value) => (value === null || value === undefined ? null : Date.parse(`${dateText(value)}T00:00:00Z`) / DAY_MS);
const cell = (value) => (typeof value === 'number' ? num(value) : value);

// 一张平盘单。sell、buy 是 [币种, 金额]；日期没给的用 settle 那天；row 另给 31 列里的别的列。
let serial = 0;
function order({ biz = `P${serial += 1}`, no = biz, channel = FX, sell = ['USD', 100], buy = ['HKD', 780], settle = '12-10', bill = settle, main = null, ...row } = {}) {
  return { channel, no, cells: rowOf(STATEMENT_HEADERS, { BizId: biz, 业务订单号: no, 换汇渠道: channel, 卖出币种: sell[0], 卖出金额: cell(sell[1]), 买入币种: buy[0], 买入金额: cell(buy[1]), 交割日期: dateText(settle),
    账单日期: dateText(bill), 换汇主对账Id: main, ...row }) };
}
// 全量表里的一行：done 不是未处理的，hit 第①步这次销掉的。
const writeoff = ({ no, key = '', channel = FX, done = false, hit = false, ...row }) => ({ channel, no, key, done, hit, cells: rowOf(WRITEOFF_HEADERS, { 换汇渠道: channel, 订单号: no, 业务主键: key, ...row }) });
// 一张网关单，两边是 [币种, 金额]，金额 null 是没有，整边 null 是连币种都没有。
const gateway = (no, sell, buy, kind = 'transfer') => ({ no, kind, key: kind === 'transfer' ? `transfer:${no}` : `${kind}:${no}:${JSON.stringify([sell, buy])}`, sell, buy });
// 一行流水。sell 或 buy 给 [币种, 发生额]；fee 是手续费（'bad' 为认不出）；link 是对着的网关单。
function flow({ biz = `F${serial += 1}`, sell = null, buy = null, fx = FX, fee = null, bill = '12-10', value = bill, recon = '', type = null, link = [], note = 'not-found', merged = false, partial = false, pending = false,
  reason = pending ? 'not-found' : '', main = null, bank = 'HSBC-SG', dir = sell ? DIRECTION.DEBIT : DIRECTION.CREDIT, ...row } = {}) {
  const [currency, amount] = sell || buy;
  const text = (value) => (typeof value === 'string' ? value : String(Math.round(value * 100) / 100)); // 很长的金额直接给文本
  const fundType = type || (sell ? 'Fundtransfer-out&FX' : 'Fundtransfer-in&FX');
  const total = fee === null ? null : fee === 'bad' || amount + fee < 0 ? '' : text(amount + fee);
  return { biz, fx, pending, reason, type: fundType, dir, currency, amount: amount === null ? null : text(amount), total, recon, bill, value, merged, partial, bank, link: [link].flat(), note: [link].flat().length ? '' : note,
    cells: rowOf(BANK_HEADERS, { BizId: biz, Channel: bank.split('-')[0], 地区: bank.split('-')[1], Currency: currency, BillDate: dateText(bill), ValueDate: dateText(value), ReconciliationId: recon, FundType: fundType, fxChannel: fx,
      fxReconId: main, 'Debit Amount': sell ? cell(amount) : null, 'Credit Amount': sell ? null : cell(amount), 'Extra Fee': fee === 'bad' ? 'N/A' : cell(fee), ...row }) };
}

const inTransaction = (db, write) => { db.exec('BEGIN'); try { write(); db.exec('COMMIT'); } finally { db.close(); } };
function writeOrderBatch(filePath, { orders, writeoffs = [], batchNo = '2026-12v1' }) {
  const db = base.createFile(filePath);
  base.createResultTables(db);
  inTransaction(db, () => {
    base.writeMeta(db, { kind: 'batch', batchNo });
    const insertOff = db.prepare(`INSERT INTO writeoff_rows (seq, channel, biz_key, order_no, participated, hit, rule, pair_no, partner_seq, writeoff_type, link_id, remark, extension, statement_matches, cells)
      VALUES (?, ?, ?, ?, ?, ?, '', NULL, NULL, '', '', '', '', 1, ?)`);
    const insertFinal = db.prepare("INSERT INTO final_rows (seq, channel, order_no, hit, pair_no, writeoff_type, link_id, adjusted) VALUES (?, ?, ?, 'precise', NULL, '', '', 0)");
    writeoffs.forEach(({ channel, no, key, done, hit, cells }, index) => { insertOff.run(index, channel, key, no, done ? 0 : 1, hit ? 'precise' : '', JSON.stringify(cells)); if (hit) insertFinal.run(index, channel, no); });
    const closed = new Set(writeoffs.filter(({ hit }) => hit).map(({ no }) => no));
    const insertRow = db.prepare('INSERT INTO statement_rows (seq, channel, order_no, cells) VALUES (?, ?, ?, ?)');
    const insertStatus = db.prepare('INSERT INTO matching_rows (seq, channel, process_status, hit_label, confirm_status) VALUES (?, ?, ?, ?, ?)');
    orders.forEach(({ channel, no, cells }, index) => {
      insertRow.run(index, channel, no, JSON.stringify(cells));
      insertStatus.run(index, channel, closed.has(no) ? PROCESS_STATUS.WRITTEN_OFF : PROCESS_STATUS.PENDING, closed.has(no) ? '精准命中' : '', CONFIRM_STATUS.CONFIRMED);
    });
  });
  return { path: filePath, batchNo };
}
// 对着几张网关单的，关联号是定长的摘要，与第②步写的一样（match-rows.js 的 linkOf）。
const linkOf = (keys) => (keys.length > 1 ? `list:${createHash('sha256').update(JSON.stringify(keys)).digest('hex').slice(0, 24)}` : keys.join(''));
function writeFlowBatch(filePath, { flows, batchNo = '2026-12v1' }) {
  const db = base.createFile(filePath);
  db.exec(`${fund.DDL.META}; ${fund.DDL.FINAL_CELLS}; ${fund.DDL.MATCH}`);
  inTransaction(db, () => {
    base.writeMeta(db, { format: fund.FORMAT, kind: 'batch', batchNo, matchFlows: flows.length, matchPending: flows.filter(({ pending }) => pending).length });
    const insertFlow = db.prepare(`INSERT INTO match_flows (src, seq, biz_id, fx, pending, reason, type, old_type, dir, cur, amt, amt_fee, recon_id, bill_date, value_date, merged, partial, channel, bank_key, link, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertCells = db.prepare('INSERT INTO final_cells (src, seq, cells) VALUES (?, ?, ?)');
    const insertLink = db.prepare('INSERT INTO match_links (link, n, key, kind, order_no, sell_cur, sell_amt, buy_cur, buy_amt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const links = new Set();
    flows.forEach((item, index) => {
      const link = linkOf(item.link.map(({ key }) => key));
      if (link && !links.has(link)) {
        links.add(link);
        item.link.forEach(({ key, kind, no, sell, buy }, n) => { const [left, right] = [sell, buy].map((money) => (money ? [money[0] === 'CNH' ? 'CNY' : money[0], money[1] === null ? null : String(money[1])] : ['', null])); insertLink.run(link, n, key, kind, no, ...left, ...right); });
      }
      insertFlow.run(0, index, item.biz, item.fx, item.pending ? 1 : 0, item.reason, item.type, item.type, item.dir, item.currency, item.amount, item.total, item.recon, dayOf(item.bill), dayOf(item.value),
        item.merged ? 1 : 0, Number(item.partial), item.bank, item.bank.toLowerCase(), link, item.note);
      insertCells.run(0, index, JSON.stringify(item.cells));
    });
  });
  return { path: filePath, batchNo };
}

const idle = { checkCancel() {} };
const BOTH = '银行账单类-逐笔核对';
let runs = 0;
// 写出两个批次再运行。channels 没给的，数据里出现的渠道都按两边逐笔核对。返回 { stats, resultPath, dir, orderBatch, flowBatch, query }。
function runMatching(dir, { orders = [], flows = [], writeoffs = [], channels = null, config, batches = [], limits }) {
  runs += 1;
  const at = path.join(dir, `match-${runs}`);
  fs.mkdirSync(at, { recursive: true });
  const names = [...new Set([...orders.map(({ channel }) => channel), ...flows.filter(({ pending }) => !pending).map(({ fx }) => fx)])].sort();
  const orderBatch = writeOrderBatch(path.join(at, 'orders.sqlite'), { orders, writeoffs });
  const flowBatch = writeFlowBatch(path.join(at, 'flows.sqlite'), { flows });
  const resultPath = path.join(at, 'result.sqlite');
  const { stats } = runDataMatching({ orderBatch, flowBatch, channels: channels || (names.length ? names : [FX]).map((channel) => ({ channel, method: BOTH })), config, batches, limits, resultPath }, idle);
  return { stats, resultPath, dir: at, orderBatch, flowBatch, query: queryFile(resultPath) };
}

// —— 回导调整、确认 ——

// 调整表的一行：P 平盘单、F 银行流水；value 留空为取消。
const P = (biz, value = '', mark = '') => [DATA_TYPES.ORDER, biz, value, mark];
const F = (biz, value = '') => [DATA_TYPES.FLOW, biz, value, ''];
// 写一份调整表再回导。runId 不给的，照这次运行写运行标识。返回 { outcome, …run }，被拒绝的 run 仍是原来的。
async function adjustMatching(run, rows, { runId = run.query("SELECT value FROM meta WHERE key = 'runId'")[0].value, headers = ADJUST_HEADERS } = {}) {
  runs += 1;
  const at = path.join(run.dir, `adjust-${runs}`);
  fs.mkdirSync(at);
  const filePath = await writeSheets(path.join(at, 'adjust.xlsx'), [[PENDING_SHEETS.ADJUST, [...headers, ...(runId ? [`${RUN_MARK_PREFIX}${runId}`] : [])], rows]]);
  const resultPath = path.join(at, 'result.sqlite');
  const outcome = await runMatchAdjust({ runPath: run.resultPath, filePath, stagingDir: at, resultPath }, idle);
  return outcome.status === 'success' ? { ...run, outcome, stats: outcome.stats, resultPath, query: queryFile(resultPath) } : { ...run, outcome };
}
// 确认成批次，可以直接放进下一次运行的 batches。
function confirmMatching(run, batchNo) {
  const batchPath = path.join(run.dir, `${batchNo}.sqlite`);
  writeMatchBatch({ runPath: run.resultPath, orderBatch: run.orderBatch, flowBatch: run.flowBatch, batchPath, batchNo, period: '2026-12', version: 1 }, idle);
  return { path: batchPath, batchNo, query: queryFile(batchPath) };
}

// 导出并读回。source：一次运行，或确认出来的批次（不用给前两步的批次）。返回 { rows, files, sheets: [各文件的 { 工作表名: 单元格二维数组 }] }，单元格是 { value, numFmt, yellow }。
async function exportMatching(source, mode, payload = {}) {
  runs += 1;
  const { dir, resultPath, orderBatch, flowBatch, path: batchPath } = source;
  const targetPath = path.join(dir || path.dirname(batchPath), `export-${runs}.xlsx`);
  const outcome = await runMatchExport({ dbPath: resultPath || batchPath, ...(resultPath ? { orderBatch, flowBatch } : {}), targetPath, mode, ...payload }, idle);
  return { ...outcome, targetPath, sheets: await Promise.all(outcome.files.map(readSheets)) };
}

// —— 读回结果 ——

const matchedRows = ({ query }) => query(`SELECT o.biz_id AS "order", p.side, f.biz_id AS flow, p.hit, p.source, p.four, p.gap, p.many, p.identity, p.rule, p.note, o.final_id AS id FROM pairs p JOIN orders o ON o.seq = p.oseq JOIN flows f ON f.id = p.flow
  WHERE p.active = 1 ORDER BY o.biz_id, p.side DESC, f.biz_id`);
// 'P1 sell F1' 这样的一行一条。
const pairsOf = (run) => matchedRows(run).map((row) => `${row.order} ${row.side} ${row.flow}`);
const orderGaps = ({ query }) => query('SELECT o.biz_id AS "order", g.side, g.reason, g.note FROM order_gaps g JOIN orders o ON o.seq = g.oseq WHERE g.active = 1 ORDER BY o.biz_id, g.side DESC');
const flowGaps = ({ query }) => query('SELECT f.biz_id AS flow, g.reason, g.note FROM flow_gaps g JOIN flows f ON f.id = g.flow WHERE g.active = 1 ORDER BY f.biz_id');
const gapsOf = (run) => [...orderGaps(run).map(({ order: biz, side, reason }) => `${biz} ${side} ${reason}`), ...flowGaps(run).map(({ flow: biz, reason }) => `${biz} ${reason}`)];

module.exports = { FX, BOTH, P, F, dateText, dayOf, order, writeoff, gateway, flow, writeOrderBatch, writeFlowBatch, runMatching, adjustMatching, confirmMatching, exportMatching, matchedRows, pairsOf, orderGaps, flowGaps, gapsOf };
