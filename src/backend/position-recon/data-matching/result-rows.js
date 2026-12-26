'use strict';

// 平盘对账数据匹配·读取一份结果文件（只读）：每一栏的表头、取行的 SQL、一行写成哪些格，导出与数据管理翻页共用这一份。
// 31 列、46 列原值：运行结果的在第①、②步的批次里；本步批次的在自己的 order_cells、flow_cells 里，不再依赖前两步。
// 一行的格子写法同 ../cells.js：null｜'文本'｜{ v, f, t }。
const { textOf, clipNote } = require('../cells');
const { assertMeta, openReadonly, invalidFile } = require('../files');
const { MATCHING_SHEET_NAME, MATCHING_EXTRA_HEADERS, MATCHING_DEFAULTS } = require('../definitions');
const { REASON_LABELS: PENDING_LABELS } = require('../fund-nature/decide');
const { canonicalizeDecimal } = require('../../../main-process/financial-decimal');
const { FORMAT, FLOW_SRC_STRIDE, attachSteps } = require('./files');
const {
  STATEMENT_HEADERS, BANK_HEADERS, O, F, SIDES, SIDE_LABELS, ORDER_DATES, FLOW_DATES, HIT, HIT_LABELS, SOURCE, SOURCE_LABELS, KIND, KIND_LABELS, REASON_LABELS, GATEWAY_LABELS, UNLINKED_LABELS, DATA_TYPES, rowMark,
  PENDING_SHEETS, CHANNEL_HEADERS, PAIR_HEADERS, ORDER_GAP_HEADERS, FLOW_GAP_HEADERS, LISTED_HEADERS, FLOW_SHEET_NAME, REPAIR_SHEET_NAME, REPAIR_ORDER_HEADERS, REPAIR_BILL_TYPE
} = require('./definitions');
const { usedDates, dayText } = require('./dates');
const { gapText, listNames } = require('./reasons');

const ALL_ROWS = -1;

// 只读打开。orderBatch、flowBatch：{ path, batchNo } 运行结果依据的第①、②步批次，本步批次不用给。lostMessage：这份结果文件丢了的话给用户的说明。
// 返回 { db, meta, orderCells, flowCells }：后两项是取别名 o 的平盘单、别名 f 的流水原值的 SQL。用完由调用方关闭 db。
function openMatch({ dbPath, lostMessage, orderBatch = null, flowBatch = null }) {
  const db = openReadonly(dbPath, lostMessage);
  try {
    const meta = assertMeta(db, {}, 'main', FORMAT);
    if (meta.kind === 'batch') return { db, meta, orderCells: '(SELECT c.cells FROM order_cells c WHERE c.seq = o.seq)', flowCells: '(SELECT c.cells FROM flow_cells c WHERE c.flow = f.id)' };
    if (meta.orderBatch !== orderBatch.batchNo || meta.flowBatch !== flowBatch.batchNo) throw invalidFile('运行结果依据的批次已经换了，请重新运行');
    attachSteps(db, { orderBatch, flowBatch });
    return { db, meta, orderCells: '(SELECT c.cells FROM wo.statement_rows c WHERE c.seq = o.seq)',
      flowCells: `(SELECT c.cells FROM fund.final_cells c WHERE c.src = f.id / ${FLOW_SRC_STRIDE} AND c.seq = f.id % ${FLOW_SRC_STRIDE})` };
  } catch (error) {
    db.close();
    throw error;
  }
}

// —— 写成格子 ——

const text = (value) => (value === '' || value === null || value === undefined ? null : String(value));
const note = (value) => text(clipNote(value));
const count = (value) => ({ v: value, f: null, t: String(value) });
// 比较用的金额是规范十进制文本：转成数值不丢位的写数值，否则写文本。
function money(amount) {
  if (amount === null || amount === '') return null;
  const value = Number(amount);
  let isExact;
  try { isExact = Number.isFinite(value) && canonicalizeDecimal(String(value)) === amount; } catch (_error) { isExact = false; }
  return isExact ? { v: value, f: null, t: amount } : amount;
}
// 换掉一格；文字与原来相同的留着原来的格子。返回换没换。
function replace(cells, index, value) {
  if (textOf(cells[index]) === value) return false;
  cells[index] = text(value);
  return true;
}
// 流水的 46 列：FundType、fxChannel 用第②步确认后的值。待确认的（渠道不是所选的）还是原表的写法。
function bankCells({ cells, type, channel }) {
  const row = JSON.parse(cells);
  replace(row, F.fundType, type);
  if (channel !== null) replace(row, F.fxChannel, channel);
  return row;
}

// 一行流水对着的网关单：调拨单 T1、T2。没有的写原因。
function createGatewayReader(db) {
  const rows = db.prepare('SELECT kind, order_no AS no FROM links WHERE link = ? ORDER BY n');
  let last = { link: '', shown: '' };
  return ({ link, note }) => {
    if (link === '') return UNLINKED_LABELS[note] || '';
    if (last.link !== link) {
      const orders = rows.all(link);
      last = { link, shown: `${GATEWAY_LABELS[orders[0].kind] || ''} ${listNames(orders.map(({ no }) => no))}`.trim() };
    }
    return last.shown;
  };
}
// 两边用到的日期逐行写出来：BillDate 2026-12-03 对 交割日期 2026-12-01，晚 2 天。
function createDateReader(db) {
  const lines = new Map(db.prepare('SELECT id, profile FROM channels').all().map(({ id, profile }) => [id, Object.fromEntries(SIDES.map((side) => [side, usedDates(JSON.parse(profile), side).lines]))]));
  const label = (key) => ORDER_DATES[key] || 'Valuedate';
  return (row) => lines.get(row.ch)[row.side].map(({ flow, order }) => {
    const [from, to] = [row[`flow_${flow}`], row[`order_${order}`]];
    return `${FLOW_DATES[flow]} ${dayText(from) || '认不出'} 对 ${label(order)} ${dayText(to) || '认不出'}${from === null || to === null ? '' : `，${gapText(from - to)}`}`;
  }).join('；');
}

const sideOf = (column) => `CASE p.side WHEN 'sell' THEN o.sell_${column} ELSE o.buy_${column} END`;
const PAIR_COLUMNS = `o.ch, o.order_no AS orderNo, o.biz_id AS orderBiz, p.side, ${sideOf('raw')} AS orderCur, ${sideOf('amt')} AS orderAmt, f.biz_id AS flowBiz, f.recon_id AS reconId, f.raw AS flowCur,
  f.amt, f.fee, p.hit, p.source, p.four, p.gap, p.many, p.rule, p.note AS pairNote, o.main_id AS orderMain, f.main_id AS flowMain, o.final_id AS finalId, f.link, f.note, f.bill AS flow_bill, f.value AS flow_value,
  o.settle AS order_settle, o.bill AS order_bill, o.trade AS order_trade, o.created AS order_create, o.sell_value AS order_sellValue, o.buy_value AS order_buyValue`;
// 先排好要的那几行，再取它们的内容：翻到很后面的页时，跳过的行不用取；整份按日期差排时，只排几个数。
const pairsSql = (order) => `SELECT c.name AS channel, ${PAIR_COLUMNS} FROM (SELECT p.oseq, p.side, p.flow, p.auto FROM pairs p${order.join} WHERE p.active = 1 ORDER BY ${order.by} LIMIT ? OFFSET ?) x
  CROSS JOIN pairs p ON p.oseq = x.oseq AND p.side = x.side AND p.flow = x.flow AND p.auto = x.auto CROSS JOIN orders o ON o.seq = x.oseq CROSS JOIN flows f ON f.id = x.flow CROSS JOIN channels c ON c.id = o.ch`;
// 同一渠道里按相差天数从大到小，日期认不出的在最前面。
const FARTHEST = Object.freeze({ join: ' CROSS JOIN orders o ON o.seq = p.oseq', by: 'o.ch, p.gap IS NOT NULL, ABS(p.gap) DESC, p.oseq, p.side DESC, p.flow' });
const IN_TURN = Object.freeze({ join: '', by: 'p.oseq, p.side DESC, p.flow' });
function pairCells(row, { gatewayOf, datesOf }) {
  const scope = row.hit === HIT.MANUAL ? '人工归组' : row.four ? '买卖四个值' : `只比${SIDE_LABELS[row.side]}`;
  return [text(row.channel), text(row.orderNo), text(row.orderBiz), SIDE_LABELS[row.side], text(row.orderCur === row.flowCur ? row.orderCur : `${row.orderCur}（流水 ${row.flowCur}）`), money(row.orderAmt),
    text(row.flowBiz), text(row.reconId), money(row.amt), money(row.fee), HIT_LABELS[row.hit], `${SOURCE_LABELS[row.source]}${row.source === SOURCE.RULE && row.rule !== null ? `（第 ${row.rule} 组）` : ''}`, scope,
    row.gap === null ? '日期认不出' : count(row.gap), note(datesOf(row)), note(gatewayOf(row)), row.many ? '有' : null, text(row.orderMain), text(row.flowMain), text(row.finalId), note(row.pairNote)];
}

const channelCells = (() => {
  const kinds = (label, counts) => { const parts = Object.values(KIND).filter((kind) => counts[kind]).map((kind) => `${KIND_LABELS[kind]} ${counts[kind]}`); return `${label}：${parts.length ? parts.join('、') : '没有'}`; };
  const sideName = ({ side }) => SIDE_LABELS[side] || '（方向认不出）'; // 流水的金额或借贷方向认不出的
  // 一格金额：全都无效的留空，免得看成合计是 0。
  const cells = (row, name) => [count(row[`${name}s`]), row[`${name}_bad`] && row[`${name}_bad`] === row[`${name}s`] ? null : money(row[`${name}_amt`])];
  const badText = (row) => {
    const parts = [['平盘单', '笔', row.order_hit_bad + row.order_gap_bad], ['银行流水', '行', row.flow_hit_bad + row.flow_gap_bad]].filter(([, , n]) => n).map(([label, unit, n]) => `${label}有 ${n} ${unit}`);
    return parts.length ? `${sideName(row)} ${row.cur || '（币种为空）'} 的${parts.join('、')}金额无效，没有算进金额` : '';
  };
  return (row) => {
    const counts = JSON.parse(row.counts);
    const lead = [text(row.name), text(row.method), row.checked ? '核对' : '不核对',
      note([row.note, kinds('平盘单', counts.order || {}), kinds('银行流水', counts.flow || {}), row.side === null ? '' : badText(row)].filter(Boolean).join('；'))];
    if (row.side === null) return [...lead, ...CHANNEL_HEADERS.slice(lead.length).map(() => null)];
    return [...lead, sideName(row), text(row.cur) || '（币种为空）', ...['order_hit', 'order_gap', 'flow_hit', 'flow_gap'].flatMap((name) => cells(row, name))];
  };
})();

const LISTED_ORDERS = `SELECT o.seq, c.name AS channel, o.biz_id AS biz, o.order_no AS no, o.settle, o.bill, o.sell_raw AS sellCur, o.sell_amt AS sellAmt, o.buy_raw AS buyCur, o.buy_amt AS buyAmt
  FROM orders o CROSS JOIN channels c ON c.id = o.ch WHERE o.kind = '${KIND.SAME_CURRENCY}' ORDER BY o.seq`;
const listedOrder = (row) => [KIND_LABELS[KIND.SAME_CURRENCY], text(row.channel), DATA_TYPES.ORDER, text(row.biz), text(row.no), text(dayText(row.settle ?? row.bill)), SIDE_LABELS.sell, text(row.sellCur), money(row.sellAmt),
  `买入 ${row.buyCur} ${row.buyAmt ?? '（金额认不出）'}，买卖两边按同一币种算，没有换汇流水可配`];
const listedFlowsSql = (flowCells) => `SELECT f.kind, c.name AS channel, f.biz_id AS biz, f.recon_id AS no, f.bill, f.value, f.side, f.raw AS cur, f.amt, f.bad_note AS reason, CASE f.kind WHEN '${KIND.PENDING}' THEN ${flowCells} END AS cells
  FROM flows f LEFT JOIN channels c ON c.id = f.ch WHERE f.kind = ? ORDER BY f.id`;
// 待确认的写原表里的换汇渠道，不写第②步建议的。
const listedFlow = (row) => [KIND_LABELS[row.kind], text(row.kind === KIND.PENDING ? textOf(JSON.parse(row.cells)[F.fxChannel]) : row.channel), DATA_TYPES.FLOW, text(row.biz), text(row.no), text(dayText(row.bill ?? row.value)), text(SIDE_LABELS[row.side]),
  text(row.cur), money(row.amt), row.kind === KIND.RECEIPT ? '这个渠道只核对付款，收款不参与' : `第②步还没有确认资金性质：${PENDING_LABELS[row.reason] || '待确认'}`];

const orderGapsSql = (cells) => `SELECT g.oseq, g.side, g.reason, g.note, o.final_id AS finalId, ${cells} AS cells FROM (SELECT oseq, side, auto FROM order_gaps WHERE active = 1 ORDER BY oseq, side DESC LIMIT ? OFFSET ?) x
  CROSS JOIN order_gaps g ON g.oseq = x.oseq AND g.side = x.side AND g.auto = x.auto CROSS JOIN orders o ON o.seq = x.oseq`;
const flowGapsSql = (cells) => `SELECT g.reason, g.note AS gapNote, f.fee, f.link, f.note, f.type, c.name AS channel, ${cells} AS cells FROM (SELECT flow, auto FROM flow_gaps WHERE active = 1 ORDER BY flow LIMIT ? OFFSET ?) x
  CROSS JOIN flow_gaps g ON g.flow = x.flow AND g.auto = x.auto CROSS JOIN flows f ON f.id = x.flow CROSS JOIN channels c ON c.id = f.ch`;
const flowsSql = (cells) => `SELECT f.final_id AS finalId, f.type, c.name AS channel, ${cells} AS cells FROM (SELECT id FROM flows WHERE final_id <> '' ORDER BY id LIMIT ? OFFSET ?) x
  CROSS JOIN flows f ON f.id = x.id CROSS JOIN channels c ON c.id = f.ch`;
const matchingSql = (cells) => `SELECT o.process_status AS processStatus, o.writeoff_hit AS writeoffHit, o.confirm_status AS confirmStatus, o.hit, o.final_id AS finalId, ${cells} AS cells
  FROM (SELECT seq FROM orders ORDER BY seq LIMIT ? OFFSET ?) x CROSS JOIN orders o ON o.seq = x.seq`;
const REPAIRED = `kind = '${KIND.MATCHING}' AND final_id <> ''`;
const repairSql = (cells) => `SELECT o.final_id AS finalId, c.method, ${cells} AS cells FROM (SELECT seq FROM orders WHERE ${REPAIRED} ORDER BY seq LIMIT ? OFFSET ?) x CROSS JOIN orders o ON o.seq = x.seq CROSS JOIN channels c ON c.id = o.ch`;
// 平盘订单修复表各列取平盘单的哪一格，与要另外填的。
const REPAIR_SOURCES = Object.freeze({ 账单日期: O.billDate, 交割日期: O.settleDate, 业务部门: O.department, 换汇渠道: O.channel, 业务订单号: O.orderNo, sellCurrency: O.sellCurrency, sellAmount: O.sellAmount,
  buyCurrency: O.buyCurrency, buyAmount: O.buyAmount, OriginBillBizId: O.originBizId, ReconBillBizId: O.bizId });
function repairCells({ cells, method, finalId }) {
  const row = JSON.parse(cells);
  const filled = { 对账方式: text(method), 换汇主对账ID: text(finalId), BillType: REPAIR_BILL_TYPE, diffCurrency: null };
  return REPAIR_ORDER_HEADERS.map((header) => (Object.hasOwn(filled, header) ? filled[header] : row[REPAIR_SOURCES[header]]));
}

const countOf = (db, sql) => db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get().n;
// 一栏：{ name 工作表名, headers, total() 行数, read(limit, offset) 逐行取数, cellsOf(row, marks) 这一行的格子 }。opened 见 openMatch。
// marks（Set）：给了的话，记下这一行里改过、要标黄的列（只有银行流水的 fxReconId）。
const SECTIONS = Object.freeze({
  pairs: ({ db }, { farthestFirst = false } = {}) => {
    const readers = { gatewayOf: createGatewayReader(db), datesOf: createDateReader(db) };
    const statement = db.prepare(pairsSql(farthestFirst ? FARTHEST : IN_TURN));
    return { name: PENDING_SHEETS.PAIRS, headers: PAIR_HEADERS, total: () => countOf(db, 'pairs WHERE active = 1'), read: (limit, offset) => statement.iterate(limit, offset), cellsOf: (row) => pairCells(row, readers) };
  },
  'order-gaps': ({ db, orderCells }) => ({ name: PENDING_SHEETS.ORDER_GAPS, headers: ORDER_GAP_HEADERS, total: () => countOf(db, 'order_gaps WHERE active = 1'), read: (limit, offset) => db.prepare(orderGapsSql(orderCells)).iterate(limit, offset),
    cellsOf: (row) => [rowMark(row.oseq), SIDE_LABELS[row.side], REASON_LABELS[row.reason], note(row.note), text(row.finalId), ...JSON.parse(row.cells)] }),
  'flow-gaps': ({ db, flowCells }) => {
    const gatewayOf = createGatewayReader(db);
    return { name: PENDING_SHEETS.FLOW_GAPS, headers: FLOW_GAP_HEADERS, total: () => countOf(db, 'flow_gaps WHERE active = 1'), read: (limit, offset) => db.prepare(flowGapsSql(flowCells)).iterate(limit, offset),
      cellsOf: (row) => [REASON_LABELS[row.reason], note(row.gapNote), note(gatewayOf(row)), money(row.fee), ...bankCells(row)] };
  },
  channels: ({ db }) => ({ name: PENDING_SHEETS.CHANNELS, headers: CHANNEL_HEADERS, total: () => countOf(db, 'channels c LEFT JOIN totals t ON t.ch = c.id'),
    read: (limit, offset) => db.prepare('SELECT c.*, t.* FROM channels c LEFT JOIN totals t ON t.ch = c.id ORDER BY c.id, t.side DESC, t.cur LIMIT ? OFFSET ?').iterate(limit, offset), cellsOf: channelCells }),
  // 不分页：三类依次接着写。
  listed: ({ db, flowCells }) => ({ name: PENDING_SHEETS.LISTED, headers: LISTED_HEADERS, total: () => countOf(db, `orders WHERE kind = '${KIND.SAME_CURRENCY}'`) + countOf(db, `flows WHERE kind IN ('${KIND.RECEIPT}', '${KIND.PENDING}')`),
    * read() {
      for (const row of db.prepare(LISTED_ORDERS).iterate()) yield listedOrder(row);
      for (const kind of [KIND.RECEIPT, KIND.PENDING]) for (const row of db.prepare(listedFlowsSql(flowCells)).iterate(kind)) yield listedFlow(row);
    }, cellsOf: (cells) => cells }),
  // 命中的流水，fxReconId 写新值；与原来不同的才算改过。
  flows: ({ db, flowCells }) => ({ name: FLOW_SHEET_NAME, headers: BANK_HEADERS, total: () => countOf(db, "flows WHERE final_id <> ''"), read: (limit, offset) => db.prepare(flowsSql(flowCells)).iterate(limit, offset),
    cellsOf: (row, marks) => { const cells = bankCells(row); if (replace(cells, F.fxReconId, row.finalId) && marks) marks.add(F.fxReconId); return cells; } }),
  // 前 4 列照第①步的批次，修复两列留给「平盘对账差异确认」。
  matching: ({ db, meta, orderCells }) => ({ name: MATCHING_SHEET_NAME, headers: [...STATEMENT_HEADERS, ...MATCHING_EXTRA_HEADERS], total: () => countOf(db, 'orders'), read: (limit, offset) => db.prepare(matchingSql(orderCells)).iterate(limit, offset),
    cellsOf: (row) => [...JSON.parse(row.cells), text(meta.orderBatch), text(row.processStatus), text(row.writeoffHit), text(row.confirmStatus), MATCHING_DEFAULTS.repairStatus, MATCHING_DEFAULTS.repairedMainId, HIT_LABELS[row.hit], text(row.finalId)] }),
  repair: ({ db, orderCells }) => ({ name: REPAIR_SHEET_NAME, headers: REPAIR_ORDER_HEADERS, total: () => countOf(db, `orders WHERE ${REPAIRED}`), read: (limit, offset) => db.prepare(repairSql(orderCells)).iterate(limit, offset), cellsOf: repairCells })
});

module.exports = { ALL_ROWS, openMatch, SECTIONS };
