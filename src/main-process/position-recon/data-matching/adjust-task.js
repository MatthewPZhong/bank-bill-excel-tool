'use strict';

// 平盘对账数据匹配·回导调整与结果确认（在后台线程运行，🔴 资金口径，spec §4.12、§4.13）。
// 调整总是从自动结果起算：先还原，再整份套用，所以同一份文件读几次结果都一样。动到的行原来在的组、现在归到的组都整组重算，其余的不变。
const path = require('node:path');
const { copyForRewrite, assertMeta, writeMeta, fsyncFile, LOST_RUN } = require('../../../backend/position-recon/files');
const { FORMAT, FLOW_SRC_STRIDE, DDL, attachSteps } = require('../../../backend/position-recon/data-matching/files');
const { textOf } = require('../../../backend/position-recon/cells');
const { SIDE_LABELS, KIND, HIT, REASON, REASON_LABELS, SOURCE, PENDING_SHEETS, ADJUST_HEADERS, DATA_TYPES } = require('../../../backend/position-recon/data-matching/definitions');
const { ERROR_LIMIT, parseAdjustments } = require('../../../backend/position-recon/data-matching/adjustments');
const { createGaps, combineGaps } = require('../../../backend/position-recon/data-matching/dates');
const { regroup, pairUp, differenceNote } = require('../../../backend/position-recon/data-matching/regroup');
const { listNames, named } = require('../../../backend/position-recon/data-matching/reasons');
const { readAdjustSheet, markSource } = require('../adjust-sheet');
const { sha256File, stageOriginal, stageShared } = require('../originals');
const { groupRows } = require('../fund-nature/scan');
const { summarize } = require('./summary');

const CHECK_EVERY = 1000;
// 以前人工归成的一组拆开时，要逐对记下来的超过这么多对的，不接受（spec I15）。
const MAX_VETOES = 1000000;
const MATCHING = `kind = '${KIND.MATCHING}'`;
const rejected = (errorCount, errors) => ({ status: 'rejected', errorCount, errors });

// —— 认行 ——

function createLookup(db) {
  const names = new Map(db.prepare('SELECT id, name FROM channels').all().map(({ id, name }) => [id, name]));
  const ordersBy = db.prepare(`SELECT seq, ch FROM orders WHERE biz_id = ? AND ${MATCHING} ORDER BY seq`);
  const orderAt = db.prepare('SELECT seq, ch, kind, biz_id AS bizId, same_as AS sameAs FROM orders WHERE seq = ?');
  const flowsBy = db.prepare('SELECT id, ch, kind, side FROM flows WHERE biz_id = ? ORDER BY id');
  const kindOf = db.prepare(`SELECT kind FROM orders WHERE biz_id = ? AND kind <> '${KIND.MATCHING}' ORDER BY seq DESC LIMIT 1`);
  return { ordersBy: (bizId) => ordersBy.all(bizId), orderAt: (seq) => orderAt.get(seq) || null, flowsBy: (bizId) => flowsBy.all(bizId), kindOf: (bizId) => kindOf.get(bizId)?.kind ?? null, nameOf: (ch) => names.get(ch) };
}

// —— 套用 ——

// 回到自动结果。
function restore(db) {
  for (const table of ['pairs', 'order_gaps', 'flow_gaps', 'vetoes']) db.exec(`DELETE FROM ${table} WHERE auto = 0; UPDATE ${table} SET active = 1 WHERE active = 0`);
  for (const table of ['orders', 'flows']) db.exec(`UPDATE ${table} SET final_id = auto_id, hit = auto_hit WHERE final_id <> auto_id OR hit <> auto_hit`);
  db.exec('DELETE FROM adjustments');
}

// 写下每一行填的主对账ID；与自动结果相同的不算动过。返回动过的 [{ …, before }]。
function applyValues(db, adjustments) {
  const insert = db.prepare('INSERT INTO adjustments (row, data, ref, biz_id, value) VALUES (?, ?, ?, ?, ?)');
  const statements = Object.fromEntries([['order', 'orders', 'seq'], ['flow', 'flows', 'id']].map(([type, table, key]) => [type,
    { before: db.prepare(`SELECT auto_id AS value FROM ${table} WHERE ${key} = ?`), write: db.prepare(`UPDATE ${table} SET final_id = ? WHERE ${key} = ?`) }]));
  const touched = [];
  for (const item of adjustments) {
    insert.run(item.rowNumber, item.type, item.ref, item.bizId, item.value);
    const before = statements[item.type].before.get(item.ref).value;
    if (before === item.value) continue;
    statements[item.type].write.run(item.value, item.ref);
    touched.push({ ...item, before });
  }
  return touched;
}

// 自动结果里自己的渠道没有行用着的值（一个值在文件里只填给一个渠道，见 adjustments.js）。套用以前看。
function listNewValues(db, adjustments) {
  const own = db.prepare(`SELECT EXISTS (SELECT 1 FROM orders WHERE ch = ? AND final_id = ? AND final_id <> '') OR EXISTS (SELECT 1 FROM flows WHERE ch = ? AND final_id = ? AND final_id <> '') AS n`);
  const channelOf = new Map(adjustments.filter(({ value }) => value).map(({ ch, value }) => [value, ch]));
  return new Set([...channelOf].filter(([value, ch]) => !own.get(ch, value, ch, value).n).map(([value]) => value));
}
// 这样的值，套用以后别的渠道还在用（spec I19）：多半是填错了行。重复的平盘单行还没有跟着算数的那一行改，不看。
function findForeignValues(db, touched, { newValues, nameOf }) {
  const others = db.prepare(`SELECT c.id FROM channels c WHERE c.id <> ? AND (EXISTS (SELECT 1 FROM orders o WHERE o.ch = c.id AND o.final_id = ? AND o.final_id <> '' AND o.${MATCHING})
    OR EXISTS (SELECT 1 FROM flows f WHERE f.ch = c.id AND f.final_id = ? AND f.final_id <> '')) ORDER BY c.id LIMIT 1`);
  const checked = new Map();
  const errors = [];
  for (const { rowNumber, ch, value } of touched) {
    if (!newValues.has(value)) continue;
    if (!checked.has(value)) checked.set(value, others.get(ch, value, value) || null);
    const other = checked.get(value);
    if (other) errors.push({ row: rowNumber, message: `主对账ID「${value}」已经用在换汇渠道「${nameOf(other.id)}」，这一行是「${nameOf(ch)}」，不同渠道不能归在一起` });
  }
  return errors;
}

// 一组重算、单行退回不平，都先把这些行的自动结果记成不算数，再写人工的。
function createRegrouper(db, touched) {
  const channels = new Map(db.prepare('SELECT id, sides, profile FROM channels WHERE checked = 1').all().map(({ id, sides, profile }) => [id, { sides: JSON.parse(sides), gaps: createGaps(JSON.parse(profile)) }]));
  const changed = { order: new Map(), flow: new Map() }; // 动过的行 → 填的值
  for (const { type, ref, value } of touched) changed[type].set(ref, value);
  const ORDER_COLUMNS = `seq, ch, order_no AS no, biz_id AS bizId, main_id AS mainId, sell_cur, sell_amt, buy_cur, buy_amt, settle, bill, trade, created AS "create", sell_value AS sellValue, buy_value AS buyValue`;
  const FLOW_COLUMNS = 'id, ch, biz_id AS bizId, main_id AS mainId, side, cur, fee, bill, value, link';
  const read = {
    orders: db.prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE ch = ? AND final_id = ? AND final_id <> '' AND ${MATCHING} ORDER BY order_no, biz_id, seq`), order: db.prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE seq = ?`),
    flows: db.prepare(`SELECT ${FLOW_COLUMNS} FROM flows WHERE ch = ? AND final_id = ? AND final_id <> '' AND ${MATCHING} ORDER BY biz_id, id`), flow: db.prepare(`SELECT ${FLOW_COLUMNS} FROM flows WHERE id = ?`),
    pairsOfOrder: db.prepare('SELECT p.side, p.flow, p.four, f.biz_id AS name FROM pairs p CROSS JOIN flows f ON f.id = p.flow WHERE p.oseq = ? AND p.auto = 1 ORDER BY f.biz_id'),
    pairsOfFlow: db.prepare("SELECT CASE WHEN o.order_no <> '' THEN o.order_no ELSE o.biz_id END AS name FROM pairs p CROSS JOIN orders o ON o.seq = p.oseq WHERE p.flow = ? AND p.auto = 1 ORDER BY name"),
    orderGaps: db.prepare(`SELECT side, reason, note, held FROM order_gaps WHERE oseq = ? AND auto = 1 AND reason <> '${REASON.MANUAL_DIFF}'`), flowGap: db.prepare('SELECT reason, note, held FROM flow_gaps WHERE flow = ? AND auto = 1'),
    keys: db.prepare('SELECT key FROM links WHERE link = ? ORDER BY n LIMIT 2')
  };
  const write = {
    stopOrder: [db.prepare('UPDATE pairs SET active = 0 WHERE oseq = ? AND auto = 1'), db.prepare('UPDATE order_gaps SET active = 0 WHERE oseq = ? AND auto = 1')],
    stopFlow: [db.prepare('UPDATE pairs SET active = 0 WHERE flow = ? AND auto = 1'), db.prepare('UPDATE flow_gaps SET active = 0 WHERE flow = ? AND auto = 1')],
    keepGap: db.prepare('UPDATE order_gaps SET active = 1 WHERE oseq = ? AND side = ? AND auto = 1'),
    orderGap: db.prepare('INSERT INTO order_gaps (oseq, side, auto, active, reason, note, held) VALUES (?, ?, 0, 1, ?, ?, ?)'), flowGap: db.prepare('INSERT INTO flow_gaps (flow, auto, active, reason, note, held) VALUES (?, 0, 1, ?, ?, ?)'),
    pair: db.prepare(`INSERT INTO pairs (oseq, side, flow, auto, active, hit, source, four, gap, many, identity, rule, note) VALUES (?, ?, ?, 0, 1, '${HIT.MANUAL}', '${SOURCE.MANUAL}', ?, ?, 0, ?, NULL, ?)`),
    order: db.prepare('UPDATE orders SET final_id = ?, hit = ? WHERE seq = ?'), flow: db.prepare('UPDATE flows SET final_id = ?, hit = ? WHERE id = ?')
  };
  const alone = { orders: 0, flows: 0 };

  const wasNote = (gap) => (gap ? `。原来的原因：${REASON_LABELS[gap.reason]}${gap.note ? `，${gap.note}` : ''}` : '');
  // 整行都没有配上、系统里却写着主对账ID 的，提示去清掉。
  const oldNote = (mainId) => (mainId ? `。系统里原来写着主对账ID ${mainId}，请人工清掉` : '');
  // 平盘单没有流水的一边。value：填的主对账ID，没有动过的为 undefined；isAlone：填的值没有对应的银行流水，整张都不写。
  function openOrder(order, sides, { value, isAlone = false, isDropped }) {
    const [pairs, gaps] = [read.pairsOfOrder.all(order.seq), new Map(read.orderGaps.all(order.seq).map((gap) => [gap.side, gap]))];
    const old = isDropped ? oldNote(order.mainId) : '';
    for (const side of sides) {
      const gap = gaps.get(side);
      const names = `流水 ${listNames(pairs.filter((pair) => pair.side === side).map(({ name }) => name))}`;
      // 填了却没有写成的，以后的批次照原来的算：原来是因以前的批次没有配的，仍记着（held）。
      if (isAlone && value) write.orderGap.run(order.seq, side, REASON.MANUAL_ALONE, `人工填的主对账ID ${value} 只有平盘单，没有银行流水，没有写${wasNote(gap)}${old}`, gap ? gap.held : 0);
      else if (gap) write.keepGap.run(order.seq, side);
      else write.orderGap.run(order.seq, side, REASON.MANUAL_CANCEL, `${value === '' ? `人工取消匹配，原来配的是${names}` : `原来配的${named(names)}由人工调整，不再和它一组`}${old}`, 0);
    }
    if (isAlone && value) alone.orders += 1;
  }
  function openFlow(flow, { value, isAlone = false }) {
    const old = oldNote(flow.mainId);
    if (isAlone && value) {
      const gap = read.flowGap.get(flow.id);
      alone.flows += 1;
      write.flowGap.run(flow.id, REASON.MANUAL_ALONE, `人工填的主对账ID ${value} 只有银行流水，没有平盘单，没有写${wasNote(gap)}${old}`, gap ? gap.held : 0);
      return;
    }
    const names = `平盘单 ${listNames(read.pairsOfFlow.all(flow.id).map(({ name }) => name))}`;
    write.flowGap.run(flow.id, REASON.MANUAL_CANCEL, `${value === '' ? `人工取消匹配，原来配的是${names}` : `原来配的${named(names)}由人工调整，不再和它一组`}${old}`, 0);
  }
  const stop = (statements, ref) => { for (const statement of statements) statement.run(ref); };
  const dropOrder = (order, state) => { stop(write.stopOrder, order.seq); openOrder(order, channels.get(order.ch).sides, { ...state, isDropped: true }); write.order.run('', HIT.NONE, order.seq); };
  const dropFlow = (flow, state) => { stop(write.stopFlow, flow.id); openFlow(flow, state); write.flow.run('', HIT.NONE, flow.id); };

  // 流水只有一张网关单的，记下它：以后的批次认得出是同一张单。
  function identityOf(flow) {
    const keys = flow.link === '' ? [] : read.keys.all(flow.link);
    return keys.length === 1 ? keys[0].key : '';
  }
  function writeSide(side, { orders, flows, state, note }, finalId, gaps) {
    const old = new Map(orders.flatMap((order) => read.pairsOfOrder.all(order.seq).map((pair) => [`${order.seq} ${pair.side} ${pair.flow}`, pair.four])));
    for (const [order, rows] of Map.groupBy(pairUp(orders, flows), ([one]) => one)) {
      const { gap } = combineGaps(rows.map(([, flow]) => gaps.freeGap(side, flow, order)));
      for (const [, flow] of rows) write.pair.run(order.seq, side, flow.id, old.get(`${order.seq} ${side} ${flow.id}`) ?? 0, gap, identityOf(flow), state === 'diff' ? '合计仍不等，差额见「平盘单不平」' : '');
    }
    if (state === 'diff') write.orderGap.run(orders[0].seq, side, REASON.MANUAL_DIFF, differenceNote(finalId, note), 0);
  }
  return {
    alone,
    // 同一渠道、同一个主对账ID 的整组重算。
    group(ch, finalId) {
      const { sides, gaps } = channels.get(ch);
      const orders = read.orders.all(ch, finalId).map((row) => ({ ...row, sell: { cur: row.sell_cur, amt: row.sell_amt }, buy: { cur: row.buy_cur, amt: row.buy_amt } }));
      const flows = read.flows.all(ch, finalId);
      if (!orders.length || !flows.length) {
        for (const order of orders) dropOrder(order, { value: changed.order.get(order.seq), isAlone: true });
        for (const flow of flows) dropFlow(flow, { value: changed.flow.get(flow.id), isAlone: true });
        return;
      }
      for (const order of orders) { stop(write.stopOrder, order.seq); write.order.run(finalId, HIT.MANUAL, order.seq); }
      for (const flow of flows) { stop(write.stopFlow, flow.id); write.flow.run(finalId, HIT.MANUAL, flow.id); }
      for (const [side, result] of Object.entries(regroup({ sides, orders, flows }))) {
        if (result.state === 'open') for (const order of orders) openOrder(order, [side], { value: changed.order.get(order.seq), isDropped: false });
        else writeSide(side, result, finalId, gaps);
      }
    },
    cancel({ type, ref }) { if (type === 'order') dropOrder(read.order.get(ref), { value: '' }); else dropFlow(read.flow.get(ref), { value: '' }); }
  };
}

// 沿用下来的人工归组：明细里只是凑着写的几对，拆开以后，组里现在不在一起的平盘单与流水两两都算取消过，不然以后会交叉着又配上。返回要记的太多、不能接受的那一组的说明。
function vetoGroups(db, checkCancel) {
  const insert = db.prepare('INSERT OR IGNORE INTO vetoes (order_biz, flow_biz, auto, active) SELECT ?, ?, 0, 1 WHERE NOT EXISTS (SELECT 1 FROM vetoes WHERE order_biz = ? AND flow_biz = ? AND auto = 1)');
  const rows = db.prepare(`SELECT o.grp, p.side, p.active, p.note, o.seq, o.biz_id AS orderBiz, o.auto_id AS autoId, o.final_id AS orderId, f.id, f.biz_id AS flowBiz, f.final_id AS flowId FROM pairs p CROSS JOIN orders o ON o.seq = p.oseq CROSS JOIN flows f ON f.id = p.flow
    WHERE p.auto = 1 AND p.hit = '${HIT.MANUAL}' ORDER BY o.grp, p.side, o.seq, f.id`).iterate();
  for (const [, list] of groupRows(rows, ({ grp, side }) => `${grp} ${side}`)) {
    checkCancel();
    if (list.every(({ active }) => active)) continue;
    const [orders, flows] = [[...new Map(list.map((row) => [row.seq, row])).values()], [...new Map(list.map((row) => [row.id, row])).values()]];
    // 现在仍写着同一个主对账ID 的不用记。
    const [flowsBy, ordersBy] = [Map.groupBy(flows, ({ flowId }) => flowId), Map.groupBy(orders, ({ orderId }) => orderId)];
    const kept = [...ordersBy].reduce((sum, [value, rowsOf]) => sum + (value === '' ? 0 : rowsOf.length * (flowsBy.get(value)?.length ?? 0)), 0);
    const count = orders.length * flows.length - kept;
    if (count > MAX_VETOES) {
      const [{ autoId, note }] = list;
      return `主对账ID「${autoId}」是人工归成的一组（${note}），${SIDE_LABELS[list[0].side]}那边有 ${orders.length} 张平盘单、${flows.length} 行银行流水。拆开以后要逐对记下 ${count} 对，超过上限 ${MAX_VETOES} 对。请到「数据管理」里删掉这个批次，再重新运行`;
    }
    for (const { orderBiz, orderId } of orders) for (const { flowBiz, flowId } of flows) if (orderBiz !== '' && flowBiz !== '' && (orderId === '' || orderId !== flowId)) insert.run(orderBiz, flowBiz, orderBiz, flowBiz);
  }
  return '';
}
// 取消过的配对：自动配过、现在不在一组的记下来，以后的批次不再自动配成同一对；以前取消过、这次又由人工归在一起的（整组重算过，pairs.auto = 0），不再算取消。主对账ID 只是碰巧相同的不算，沿用下来的两组人工归组也可能写着同一个值。
function settleVetoes(db, checkCancel) {
  const problem = vetoGroups(db, checkCancel);
  if (problem) return problem;
  db.exec(`INSERT OR IGNORE INTO vetoes (order_biz, flow_biz, auto, active) SELECT o.biz_id, f.biz_id, 0, 1 FROM pairs p CROSS JOIN orders o ON o.seq = p.oseq CROSS JOIN flows f ON f.id = p.flow
      WHERE p.auto = 1 AND p.active = 0 AND o.biz_id <> '' AND f.biz_id <> '' AND (o.final_id = '' OR o.final_id <> f.final_id)
        AND NOT EXISTS (SELECT 1 FROM vetoes v WHERE v.order_biz = o.biz_id AND v.flow_biz = f.biz_id AND v.auto = 1);
    UPDATE vetoes SET active = 0 WHERE auto = 1 AND EXISTS (SELECT 1 FROM orders o CROSS JOIN flows f ON f.biz_id = vetoes.flow_biz AND f.ch = o.ch AND f.final_id = o.final_id
      WHERE o.biz_id = vetoes.order_biz AND o.${MATCHING} AND o.final_id <> '' AND EXISTS (SELECT 1 FROM pairs p WHERE p.flow = f.id AND p.active = 1 AND p.auto = 0))`);
  return '';
}

// payload：{ runPath, filePath, stagingDir, resultPath, keepOriginals }。
// 返回 { status: 'success', summary: { rows, grouped, cancelled, same, alone, source }, stats, originals } 或 { status: 'rejected', errorCount, errors }。
async function runMatchAdjust({ runPath, filePath, stagingDir, resultPath, keepOriginals = false }, { checkCancel }) {
  const sha256 = keepOriginals ? await sha256File(filePath, checkCancel) : '';
  const sheet = await readAdjustSheet({ filePath, stagingDir, sheetName: PENDING_SHEETS.ADJUST, headers: ADJUST_HEADERS, tableName: '待确认表', kept: ADJUST_HEADERS.map((_header, index) => index) }, { checkCancel });
  if (sheet.status === 'rejected') return sheet;
  const rows = sheet.rows.map(({ rowNumber, cells }) => { const [data, bizId, value, mark] = ADJUST_HEADERS.map((_header, index) => textOf(cells[index])); return { rowNumber, data, bizId, value, mark }; });
  const originals = [];
  let stats;
  let summary;
  const db = copyForRewrite(runPath, resultPath, LOST_RUN);
  try {
    const meta = assertMeta(db, { kind: 'run' }, 'main', FORMAT);
    const source = markSource(sheet.runMark, meta.runId);
    const lookup = createLookup(db);
    const parsed = parseAdjustments(rows, { lookup, isSameRun: source === 'same' });
    if (!parsed.ok) return rejected(parsed.errorCount, parsed.errors);
    db.exec('BEGIN');
    restore(db);
    const newValues = listNewValues(db, parsed.adjustments);
    const touched = applyValues(db, parsed.adjustments);
    const foreign = findForeignValues(db, touched, { newValues, nameOf: lookup.nameOf });
    if (foreign.length) return rejected(foreign.length, foreign.slice(0, ERROR_LIMIT));
    if (keepOriginals) {
      const staged = await stageOriginal(filePath, { stagingDir, expected: sha256, checkCancel });
      if (!staged) return rejected(1, [{ row: null, message: '文件在导入过程中被修改，请确认后重新导入' }]);
      originals.push({ name: path.basename(filePath), ...staged, rows: parsed.adjustments.length });
    }
    const regrouper = createRegrouper(db, touched);
    const groups = new Map(touched.flatMap(({ ch, before, value }) => [before, value].filter(Boolean).map((finalId) => [JSON.stringify([ch, finalId]), [ch, finalId]])));
    let count = 0;
    const step = () => { count += 1; if (count % CHECK_EVERY === 0) checkCancel(); };
    for (const [, [ch, finalId]] of [...groups].sort(([left], [right]) => (left < right ? -1 : 1))) { step(); regrouper.group(ch, finalId); }
    for (const item of touched) if (!item.value) { step(); regrouper.cancel(item); }
    db.exec(`UPDATE orders SET final_id = x.final_id, hit = x.hit FROM (SELECT r.seq, o.final_id, o.hit FROM orders r CROSS JOIN orders o ON o.seq = r.same_as WHERE r.kind = '${KIND.REPEAT}' AND (o.final_id <> r.final_id OR o.hit <> r.hit)) x WHERE orders.seq = x.seq`);
    const problem = settleVetoes(db, checkCancel);
    if (problem) return rejected(1, [{ row: null, message: problem }]);
    stats = { ...JSON.parse(meta.base), ...summarize(db, { checkCancel }) };
    const cancelled = touched.filter(({ value }) => !value).length;
    summary = { rows: parsed.adjustments.length, grouped: touched.length - cancelled, cancelled, same: parsed.adjustments.length - touched.length, alone: regrouper.alone.orders + regrouper.alone.flows, source };
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  fsyncFile(resultPath);
  return { status: 'success', stats, originals, summary };
}

// 结果确认的批次文件：复制运行结果，另抄一份 31 列、46 列原值，以后①②的批次删了也不影响导出。
function writeMatchBatch({ runPath, orderBatch, flowBatch, batchPath, batchNo, period, version }, { checkCancel }) {
  const db = copyForRewrite(runPath, batchPath, LOST_RUN);
  try {
    assertMeta(db, { kind: 'run', orderBatch: orderBatch.batchNo, flowBatch: flowBatch.batchNo }, 'main', FORMAT);
    attachSteps(db, { orderBatch, flowBatch });
    db.exec(`${DDL.CELLS}; BEGIN; INSERT INTO order_cells (seq, cells) SELECT o.seq, s.cells FROM orders o CROSS JOIN wo.statement_rows s ON s.seq = o.seq ORDER BY o.seq`);
    checkCancel();
    db.exec(`INSERT INTO flow_cells (flow, cells) SELECT f.id, c.cells FROM flows f CROSS JOIN fund.final_cells c ON c.src = f.id / ${FLOW_SRC_STRIDE} AND c.seq = f.id % ${FLOW_SRC_STRIDE} ORDER BY f.id`);
    for (const [rows, cells, name] of [['orders', 'order_cells', '平盘单'], ['flows', 'flow_cells', '银行流水']]) {
      const { n, saved } = db.prepare(`SELECT (SELECT COUNT(*) FROM ${rows}) AS n, (SELECT COUNT(*) FROM ${cells}) AS saved`).get();
      if (n !== saved) throw new Error(`${name}共 ${n} 行，只取到 ${saved} 行原值，结果没有确认，请重新运行`);
    }
    writeMeta(db, { format: FORMAT, kind: 'batch', batchNo, period, version });
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  fsyncFile(batchPath);
}
// payload：{ runPath, orderBatch, flowBatch, batchPath, batchNo, period, version, stagingDir, sharedOriginals }，后两项与返回值 { originals, lost } 见 ../originals.js stageShared。
async function runMatchConfirm({ stagingDir, sharedOriginals = [], ...payload }, { checkCancel }) {
  const staged = await stageShared(sharedOriginals, { stagingDir, checkCancel });
  writeMatchBatch(payload, { checkCancel });
  return staged;
}

module.exports = { runMatchAdjust, runMatchConfirm, writeMatchBatch };
