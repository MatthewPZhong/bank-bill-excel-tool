'use strict';

// 平盘对账数据匹配·沿用以前确认的③批次（在后台线程运行，🔴 资金口径，spec §4.7、techdoc §5.6）。每一行只看最近一个对它有结论的批次
// （配上了，或没配上而且不是因为更早的批次已配才没有配的，见 files.js 的 held）。那次写同一个主对账ID 的，每一边算一组：
//   carry   这次都在、币种金额没变：沿用，写进 pairs
//   closed  有的这次不在、不参与、不能自动配，或后来的批次里另有结论：在场的流水不再配，平盘单这一边关掉
//   changed 币种、金额、渠道或方向变了，origin 其中一行的原主对账ID 指着组外的、那次还不是这样：都按新的处理
// 另外找出：与以前配过的是同一笔的流水、调拨单的另一边以前配给了哪张平盘单、人工取消过的配对。
const { SIDE_LABELS, otherSide, HIT, KIND, REASON, SOURCE } = require('../../../backend/position-recon/data-matching/definitions');
const { createGaps, combineGaps } = require('../../../backend/position-recon/data-matching/dates');
const { regroup, differenceNote } = require('../../../backend/position-recon/data-matching/regroup');
const { listNames } = require('../../../backend/position-recon/data-matching/reasons');
const { FORMAT } = require('../../../backend/position-recon/data-matching/files');
const { attach, assertMeta, lostBatch } = require('../../../backend/position-recon/files');
const { sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { groupRows } = require('../fund-nature/scan');

const TRANSFER = 'transfer:';
const CHECK_EVERY = 2000;
const PRIOR_STATE = Object.freeze({ CARRY: 'carry', CLOSED: 'closed', CHANGED: 'changed', ORIGIN: 'origin' });
// 组里的一行为什么不能照旧配（prior_members.state）：前几种没有对上这次的哪一行（ref 为 NULL）。
const MEMBER_TEXTS = Object.freeze({ absent: '这次不在', later: '在后来的批次里另有结论', unclear: '这次 BizId 为空或重复，认不准是哪一行', pending: '这次还没有在第②步确认', other: '这次不参与匹配', bad: '这次不能自动配' });

// prior_*：每行最近一次有结论的批次（same：渠道、币种金额、原主对账ID 都与那次相同）、那次的组与成员（ref：这次的行，没有对上为 NULL；state：changed 变了，其余见 MEMBER_TEXTS，照旧的为空文本）。
// rivals：这次的流水与以前的流水对着同一张网关单（key），或 ReconciliationId、金额都相同（key 为空文本）；same：是不是同一边；used：那次就是经这张网关单配上的；amt、fee：那一行的金额，子账单要合起来看的为 NULL。
// rival_orders：调拨单另一边那次配给了哪张平盘单。repeats：可能重复的；used_links：这一行对着的网关单里，以前已经被同一边的别的流水用掉的，归笔时不再算。
// order_prior、flow_prior：这次沿用（carry）或不再配（closed）的；bounds：调拨单的这一边只能配给哪张平盘单（seq 为 NULL：那张这次不在）；row_notes：要补进说明里的话。
const SCRATCH_DDL = `
  CREATE TABLE scratch.sides (ch INTEGER NOT NULL, side TEXT NOT NULL, PRIMARY KEY (ch, side)) WITHOUT ROWID;
  CREATE TABLE scratch.shared_ids (ch INTEGER NOT NULL, main_id TEXT NOT NULL, PRIMARY KEY (ch, main_id)) WITHOUT ROWID;
  CREATE TABLE scratch.prior_orders (seq INTEGER NOT NULL, side TEXT NOT NULL, batch INTEGER NOT NULL, old_seq INTEGER NOT NULL, matched INTEGER NOT NULL, same INTEGER NOT NULL, PRIMARY KEY (seq, side)) WITHOUT ROWID;
  CREATE INDEX scratch.prior_orders_old ON prior_orders (batch, old_seq, side);
  CREATE TABLE scratch.prior_flows (flow INTEGER PRIMARY KEY, batch INTEGER NOT NULL, old_id INTEGER NOT NULL, matched INTEGER NOT NULL, same INTEGER NOT NULL);
  CREATE INDEX scratch.prior_flows_old ON prior_flows (batch, old_id);
  CREATE TABLE scratch.prior_groups (grp INTEGER PRIMARY KEY, batch INTEGER NOT NULL, old_ch INTEGER NOT NULL, final_id TEXT NOT NULL, side TEXT NOT NULL, manual INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT '', UNIQUE (batch, old_ch, final_id, side));
  CREATE TABLE scratch.prior_members (grp INTEGER NOT NULL, type TEXT NOT NULL, old_ref INTEGER NOT NULL, name TEXT NOT NULL, ref INTEGER, state TEXT NOT NULL, PRIMARY KEY (grp, type, old_ref)) WITHOUT ROWID;
  CREATE TABLE scratch.prior_pairs (grp INTEGER NOT NULL, old_seq INTEGER NOT NULL, old_flow INTEGER NOT NULL, hit TEXT NOT NULL, four INTEGER NOT NULL, identity TEXT NOT NULL,
    PRIMARY KEY (grp, old_seq, old_flow)) WITHOUT ROWID;
  CREATE TABLE scratch.rivals (flow INTEGER NOT NULL, biz_id TEXT NOT NULL, key TEXT NOT NULL, batch INTEGER NOT NULL, same INTEGER NOT NULL, used INTEGER NOT NULL, amt TEXT, fee TEXT, PRIMARY KEY (flow, biz_id, key)) WITHOUT ROWID;
  CREATE INDEX scratch.rivals_batch ON rivals (batch);
  CREATE TABLE scratch.rival_orders (ch INTEGER NOT NULL, key TEXT NOT NULL, side TEXT NOT NULL, flow_biz TEXT NOT NULL, order_biz TEXT NOT NULL, order_no TEXT NOT NULL, exact INTEGER NOT NULL, batch INTEGER NOT NULL,
    PRIMARY KEY (ch, key, side, flow_biz, order_biz)) WITHOUT ROWID;
  CREATE TABLE scratch.repeats (flow INTEGER PRIMARY KEY, note TEXT NOT NULL);
  CREATE TABLE scratch.used_links (flow INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY (flow, key)) WITHOUT ROWID;
  CREATE TABLE scratch.order_prior (seq INTEGER NOT NULL, side TEXT NOT NULL, grp INTEGER NOT NULL, state TEXT NOT NULL, identity TEXT NOT NULL, PRIMARY KEY (seq, side)) WITHOUT ROWID;
  CREATE TABLE scratch.flow_prior (flow INTEGER PRIMARY KEY, grp INTEGER NOT NULL, state TEXT NOT NULL);
  CREATE TABLE scratch.bounds (ch INTEGER NOT NULL, key TEXT NOT NULL, side TEXT NOT NULL, seq INTEGER, note TEXT NOT NULL, PRIMARY KEY (ch, key, side)) WITHOUT ROWID;
  CREATE TABLE scratch.row_notes (type TEXT NOT NULL, ref INTEGER NOT NULL, side TEXT NOT NULL, note TEXT NOT NULL, PRIMARY KEY (type, ref, side)) WITHOUT ROWID`;

const MATCHING = `kind = '${KIND.MATCHING}'`;
// 平盘单、流水的渠道与币种金额与那次不同：n 是这次的行，q 是那次的，c、k 是各自的渠道。
const ORDER_CHANGED = 'c.name <> k.name OR n.sell_cur <> q.sell_cur OR n.sell_amt IS NOT q.sell_amt OR n.buy_cur <> q.buy_cur OR n.buy_amt IS NOT q.buy_amt';
const FLOW_CHANGED = 'c.name <> k.name OR n.side <> q.side OR n.cur <> q.cur OR n.amt IS NOT q.amt OR n.fee <> q.fee';
// 挂接在 old 上的批次里，没有配上的一行算不算有结论：因为更早的批次已配才没有配的不算，接着往更早的批次找。
const IS_SETTLED = `g.active = 1 AND g.held = 0 AND g.reason <> '${REASON.PRIOR}'`;
const FLOW_SETTLED = `(q.final_id <> '' OR EXISTS (SELECT 1 FROM old.flow_gaps g WHERE g.flow = q.id AND ${IS_SETTLED}))`;

// 一个批次：还没有结论的行，在这个批次里有没有结论；配上的把整组成员抄出来。
function readBatch(db, batch) {
  const isPaired = (order, side) => `EXISTS (SELECT 1 FROM old.pairs p WHERE p.oseq = ${order} AND p.side = ${side} AND p.active = 1)`;
  // BizId 重复而内容不同的平盘单认不准是哪一行，只认那次配上的。
  db.prepare(`INSERT OR IGNORE INTO scratch.prior_orders (seq, side, batch, old_seq, matched, same)
    SELECT seq, side, ?, old_seq, matched, same FROM (SELECT n.seq, s.side, q.seq AS old_seq, q.bad, ${isPaired('q.seq', 's.side')} AS matched, NOT (n.main_id <> q.main_id OR ${ORDER_CHANGED}) AS same,
        EXISTS (SELECT 1 FROM old.order_gaps g WHERE g.oseq = q.seq AND g.side = s.side AND ${IS_SETTLED}) AS settled
      FROM orders n CROSS JOIN scratch.sides s ON s.ch = n.ch CROSS JOIN channels c ON c.id = n.ch CROSS JOIN old.orders q ON q.biz_id = n.biz_id AND q.${MATCHING} CROSS JOIN old.channels k ON k.id = q.ch
      WHERE n.${MATCHING} AND n.bad <> '${REASON.BIZ_ID}' AND NOT EXISTS (SELECT 1 FROM scratch.prior_orders x WHERE x.seq = n.seq AND x.side = s.side))
    WHERE matched OR (settled AND bad <> '${REASON.BIZ_ID}')`).run(batch);
  db.prepare(`INSERT OR IGNORE INTO scratch.prior_flows (flow, batch, old_id, matched, same) SELECT n.id, ?, q.id, q.final_id <> '', NOT (n.main_id <> q.main_id OR ${FLOW_CHANGED})
    FROM flows n CROSS JOIN channels c ON c.id = n.ch CROSS JOIN old.flows q ON q.biz_id = n.biz_id AND q.${MATCHING} CROSS JOIN old.channels k ON k.id = q.ch
    WHERE n.${MATCHING} AND NOT EXISTS (SELECT 1 FROM scratch.prior_flows x WHERE x.flow = n.id) AND ${FLOW_SETTLED}`).run(batch);

  db.prepare(`INSERT INTO scratch.prior_groups (batch, old_ch, final_id, side)
    SELECT ?, q.ch, q.final_id, p.side FROM scratch.prior_orders p CROSS JOIN old.orders q ON q.seq = p.old_seq WHERE p.batch = ? AND p.matched = 1
    UNION SELECT ?, q.ch, q.final_id, q.side FROM scratch.prior_flows p CROSS JOIN old.flows q ON q.id = p.old_id WHERE p.batch = ? AND p.matched = 1 ORDER BY 2, 3, 4`).run(batch, batch, batch, batch);
  const name = (no, bizId) => `CASE WHEN ${no} <> '' THEN ${no} ELSE ${bizId} END`;
  db.prepare(`INSERT INTO scratch.prior_members (grp, type, old_ref, name, ref, state)
    SELECT g.grp, 'order', q.seq, ${name('q.order_no', 'q.biz_id')}, n.seq, CASE WHEN n.seq IS NULL THEN CASE
        WHEN EXISTS (SELECT 1 FROM orders m CROSS JOIN scratch.prior_orders x ON x.seq = m.seq AND x.side = g.side WHERE m.biz_id = q.biz_id) THEN 'later'
        WHEN EXISTS (SELECT 1 FROM orders m WHERE m.biz_id = q.biz_id AND m.bad = '${REASON.BIZ_ID}') THEN 'unclear'
        WHEN EXISTS (SELECT 1 FROM orders m WHERE m.biz_id = q.biz_id) THEN 'other' ELSE 'absent' END
      WHEN ${ORDER_CHANGED} THEN 'changed' WHEN n.bad <> '' THEN 'bad' ELSE '' END
    FROM scratch.prior_groups g CROSS JOIN old.channels k ON k.id = g.old_ch CROSS JOIN old.orders q ON q.ch = g.old_ch AND q.final_id = g.final_id
      LEFT JOIN scratch.prior_orders p ON p.batch = g.batch AND p.old_seq = q.seq AND p.side = g.side LEFT JOIN orders n ON n.seq = p.seq LEFT JOIN channels c ON c.id = n.ch
    WHERE g.batch = ? AND q.final_id <> '' AND ${isPaired('q.seq', 'g.side')}`).run(batch);
  db.prepare(`INSERT INTO scratch.prior_members (grp, type, old_ref, name, ref, state)
    SELECT g.grp, 'flow', q.id, q.biz_id, n.id, CASE WHEN n.id IS NULL THEN CASE
        WHEN EXISTS (SELECT 1 FROM flows m CROSS JOIN scratch.prior_flows x ON x.flow = m.id WHERE m.biz_id = q.biz_id) THEN 'later'
        WHEN EXISTS (SELECT 1 FROM flows m WHERE m.biz_id = q.biz_id AND m.kind = '${KIND.PENDING}') THEN 'pending'
        WHEN EXISTS (SELECT 1 FROM flows m WHERE m.biz_id = q.biz_id) THEN 'other' ELSE 'absent' END
      WHEN ${FLOW_CHANGED} THEN 'changed' WHEN n.bad <> '' THEN 'bad' ELSE '' END
    FROM scratch.prior_groups g CROSS JOIN old.channels k ON k.id = g.old_ch CROSS JOIN old.flows q ON q.ch = g.old_ch AND q.final_id = g.final_id AND q.side = g.side
      LEFT JOIN scratch.prior_flows p ON p.batch = g.batch AND p.old_id = q.id LEFT JOIN flows n ON n.id = p.flow LEFT JOIN channels c ON c.id = n.ch
    WHERE g.batch = ? AND q.final_id <> ''`).run(batch);
  db.prepare(`INSERT INTO scratch.prior_pairs (grp, old_seq, old_flow, hit, four, identity) SELECT g.grp, x.oseq, x.flow, x.hit, x.four, x.identity
    FROM scratch.prior_groups g CROSS JOIN scratch.prior_members m ON m.grp = g.grp AND m.type = 'order' CROSS JOIN old.pairs x ON x.oseq = m.old_ref AND x.side = g.side AND x.active = 1 WHERE g.batch = ?`).run(batch);
  // 人工归在一起的，当时就不能自动配的也沿用；自动配的，这次不能自动配了就不沿用。
  db.prepare(`UPDATE scratch.prior_groups SET manual = EXISTS (SELECT 1 FROM scratch.prior_pairs x WHERE x.grp = prior_groups.grp AND x.hit = '${HIT.MANUAL}') WHERE batch = ?`).run(batch);
  db.prepare(`UPDATE scratch.prior_groups SET state = (SELECT CASE WHEN SUM(m.state = 'changed') > 0 THEN '${PRIOR_STATE.CHANGED}' WHEN SUM(m.ref IS NULL OR (m.state = 'bad' AND prior_groups.manual = 0)) > 0
    THEN '${PRIOR_STATE.CLOSED}' ELSE '${PRIOR_STATE.CARRY}' END FROM scratch.prior_members m WHERE m.grp = prior_groups.grp) WHERE batch = ?`).run(batch);
}

// 那次的一个配对（x，流水是 q）用没用掉网关单 key：标识就是它的；说不准是哪张的（按合计配的、人工归在一起的），对着的几张都算用掉了。
const IS_USED = (key) => `(x.identity = ${key} OR NOT EXISTS (SELECT 1 FROM old.links y WHERE y.link = q.link AND y.key = x.identity))`;
// 这次的流水，与以前批次里别的流水是不是同一笔：对着同一张网关单，或（没有共同的网关单时）ReconciliationId、银行渠道、方向、币种、发生额都相同。以前的那一行只看它最近一次有结论的批次。
function readRivals(db, batch) {
  const isOpen = 'NOT EXISTS (SELECT 1 FROM scratch.prior_flows x WHERE x.flow = f.id AND x.matched = 1)';
  const isKnown = (condition) => `EXISTS (SELECT 1 FROM scratch.rivals x WHERE x.flow = f.id AND x.biz_id = q.biz_id${condition})`;
  db.prepare(`INSERT OR IGNORE INTO scratch.rivals (flow, biz_id, key, batch, same, used, amt, fee)
    SELECT flow, biz_id, key, ?, same, used, CASE WHEN is_alike THEN amt END, CASE WHEN is_alike THEN fee END FROM (SELECT f.id AS flow, q.biz_id, l.key, q.side = f.side AS same,
        q.final_id <> '' AND EXISTS (SELECT 1 FROM old.pairs x WHERE x.flow = q.id AND x.active = 1 AND ${IS_USED('l.key')}) AS used, q.cur = f.cur AND NOT (q.merged = 1 AND q.recon_id <> '') AS is_alike, q.amt, q.fee
      FROM flows f CROSS JOIN links l ON l.link = f.link CROSS JOIN old.links m ON m.key = l.key CROSS JOIN old.flows q ON q.link = m.link
      WHERE f.${MATCHING} AND f.link <> '' AND f.side <> '' AND ${isOpen} AND q.${MATCHING} AND q.link <> '' AND q.side <> '' AND q.biz_id <> f.biz_id AND ${FLOW_SETTLED} AND NOT ${isKnown(' AND x.batch < ?')})`).run(batch, batch);
  db.prepare(`INSERT OR IGNORE INTO scratch.rivals (flow, biz_id, key, batch, same, used, amt, fee) SELECT f.id, q.biz_id, '', ?, 1, q.final_id <> '', q.amt, q.fee
    FROM flows f CROSS JOIN old.flows q ON q.recon_id = f.recon_id AND q.bank_key = f.bank_key AND q.side = f.side AND q.cur = f.cur AND q.amt = f.amt
    WHERE f.${MATCHING} AND f.recon_id <> '' AND f.side <> '' AND ${isOpen} AND q.${MATCHING} AND q.recon_id <> '' AND q.biz_id <> f.biz_id AND ${FLOW_SETTLED} AND NOT ${isKnown('')}`).run(batch);
  db.prepare(`INSERT OR IGNORE INTO scratch.rival_orders (ch, key, side, flow_biz, order_biz, order_no, exact, batch) SELECT f.ch, r.key, f.side, r.biz_id, o.biz_id, o.order_no, x.identity = r.key, r.batch
    FROM scratch.rivals r CROSS JOIN flows f ON f.id = r.flow CROSS JOIN old.flows q ON q.biz_id = r.biz_id AND q.${MATCHING} CROSS JOIN old.pairs x ON x.flow = q.id AND x.active = 1 AND ${IS_USED('r.key')} CROSS JOIN old.orders o ON o.seq = x.oseq
    WHERE r.batch = ? AND r.same = 0 AND r.used = 1 AND r.key LIKE '${TRANSFER}%'`).run(batch);
}

// 自动配的一组里，有一行的原主对账ID 指着组外的（币种金额也相同），组里又没有与它相同的：不沿用，让它按原主对账ID 配。
// 那次两行就都在、原主对账ID 与金额也没有变过的不算：那次没有这样配，同样的数据再跑一遍不该换。
function releaseByOrigin(db) {
  const open = `g.state = '${PRIOR_STATE.CARRY}' AND g.manual = 0`;
  const usable = (order) => `${order}.main_id <> '' AND NOT EXISTS (SELECT 1 FROM scratch.shared_ids x WHERE x.ch = ${order}.ch AND x.main_id = ${order}.main_id)`;
  const isKnown = (group, order, flow) => `(EXISTS (SELECT 1 FROM scratch.prior_orders x WHERE x.seq = ${order}.seq AND x.side = ${group}.side AND x.batch = ${group}.batch AND x.same = 1)
    AND EXISTS (SELECT 1 FROM scratch.prior_flows x WHERE x.flow = ${flow}.id AND x.batch = ${group}.batch AND x.same = 1))`;
  const money = (order, flow) => `((${flow}.side = 'sell' AND ${flow}.cur = ${order}.sell_cur AND ${flow}.fee = ${order}.sell_amt) OR (${flow}.side = 'buy' AND ${flow}.cur = ${order}.buy_cur AND ${flow}.fee = ${order}.buy_amt))`;
  if (!db.prepare(`SELECT 1 FROM scratch.prior_groups g WHERE ${open} LIMIT 1`).get()) return;
  db.exec(`CREATE TABLE scratch.origin_orders (ch INTEGER NOT NULL, main_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (ch, main_id, seq)) WITHOUT ROWID;
    CREATE TABLE scratch.origin_flows (ch INTEGER NOT NULL, main_id TEXT NOT NULL, side TEXT NOT NULL, flow INTEGER NOT NULL, PRIMARY KEY (ch, main_id, side, flow)) WITHOUT ROWID;
    INSERT INTO scratch.origin_orders (ch, main_id, seq) SELECT o.ch, o.main_id, o.seq FROM orders o WHERE o.${MATCHING} AND o.bad = '' AND ${usable('o')} ORDER BY 1, 2, 3;
    INSERT INTO scratch.origin_flows (ch, main_id, side, flow) SELECT ch, main_id, side, id FROM flows WHERE ${MATCHING} AND bad = '' AND main_id <> '' ORDER BY 1, 2, 3, 4;
    UPDATE scratch.prior_groups SET state = '${PRIOR_STATE.ORIGIN}' WHERE grp IN (
      SELECT g.grp FROM scratch.prior_groups g CROSS JOIN scratch.prior_members m ON m.grp = g.grp AND m.type = 'order' CROSS JOIN orders o ON o.seq = m.ref
        CROSS JOIN scratch.origin_flows t ON t.ch = o.ch AND t.main_id = o.main_id AND t.side = g.side CROSS JOIN flows f ON f.id = t.flow
        WHERE ${open} AND ${usable('o')} AND ${money('o', 'f')} AND NOT ${isKnown('g', 'o', 'f')}
          AND NOT EXISTS (SELECT 1 FROM scratch.prior_members n CROSS JOIN flows e ON e.id = n.ref WHERE n.grp = g.grp AND n.type = 'flow' AND e.main_id = o.main_id)
      UNION SELECT g.grp FROM scratch.prior_groups g CROSS JOIN scratch.prior_members m ON m.grp = g.grp AND m.type = 'flow' CROSS JOIN flows f ON f.id = m.ref
        CROSS JOIN scratch.origin_orders t ON t.ch = f.ch AND t.main_id = f.main_id CROSS JOIN orders o ON o.seq = t.seq
        WHERE ${open} AND f.main_id <> '' AND ${money('o', 'f')} AND NOT ${isKnown('g', 'o', 'f')}
          AND NOT EXISTS (SELECT 1 FROM scratch.prior_members n CROSS JOIN orders e ON e.seq = n.ref WHERE n.grp = g.grp AND n.type = 'order' AND e.main_id = f.main_id))`);
}

// 沿用的写进 pairs：命中类型照那次的，相差天数按现在的日期设置重算。
function carryPairs(db, { channels, batches, checkCancel }) {
  const insert = db.prepare('INSERT INTO pairs (oseq, side, flow, auto, active, hit, source, four, gap, many, identity, rule, note) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, 0, ?, NULL, ?)');
  const gapsOf = new Map(channels.map(({ id, profile }) => [id, createGaps(profile)]));
  let count = 0;
  for (const [, rows] of groupRows(db.prepare(`SELECT g.grp, g.side, g.batch, g.final_id, g.manual, o.seq, o.ch, o.main_id AS orderId, o.settle, o.bill, o.trade, o.created AS "create", o.sell_value AS sellValue, o.buy_value AS buyValue,
      f.id AS flow, f.main_id AS flowId, f.bill AS flowBill, f.value AS flowValue, x.hit, x.four, x.identity
    FROM scratch.prior_groups g CROSS JOIN scratch.prior_pairs x ON x.grp = g.grp CROSS JOIN scratch.prior_members a ON a.grp = g.grp AND a.type = 'order' AND a.old_ref = x.old_seq CROSS JOIN orders o ON o.seq = a.ref
      CROSS JOIN scratch.prior_members b ON b.grp = g.grp AND b.type = 'flow' AND b.old_ref = x.old_flow CROSS JOIN flows f ON f.id = b.ref
    WHERE g.state = '${PRIOR_STATE.CARRY}' ORDER BY g.grp, x.old_seq, x.old_flow`).iterate(), (row) => `${row.grp} ${row.seq}`)) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const [first] = rows;
    const gaps = gapsOf.get(first.ch);
    const { gap } = combineGaps(rows.map((row) => gaps.freeGap(first.side, { bill: row.flowBill, value: row.flowValue }, first)));
    // 系统里已经写着那次的主对账ID 的，按原主对账ID 相同算。
    const source = first.manual ? SOURCE.PRIOR_MANUAL : rows.every((row) => row.orderId === first.final_id && row.flowId === first.final_id) ? SOURCE.ORIGIN : SOURCE.PRIOR;
    for (const row of rows) insert.run(row.seq, row.side, row.flow, first.manual ? HIT.MANUAL : row.hit, source, row.four, gap, row.identity, `沿用批次 ${batches[row.batch].batchNo}`);
  }
}
// 人工归在一起、合计仍不等的，差额照样留在不平表里。
function carryDifferences(db) {
  const ordersOf = db.prepare(`SELECT o.seq, o.order_no AS no, o.sell_cur, o.sell_amt, o.buy_cur, o.buy_amt FROM scratch.prior_members m CROSS JOIN orders o ON o.seq = m.ref WHERE m.grp = ? AND m.type = 'order' ORDER BY o.order_no, o.biz_id, o.seq`);
  const flowsOf = db.prepare("SELECT f.id, f.side, f.cur, f.fee FROM scratch.prior_members m CROSS JOIN flows f ON f.id = m.ref WHERE m.grp = ? AND m.type = 'flow' ORDER BY f.biz_id");
  const insert = db.prepare(`INSERT INTO order_gaps (oseq, side, auto, active, reason, note) VALUES (?, ?, 1, 1, '${REASON.MANUAL_DIFF}', ?)`);
  for (const { grp, side, final_id: finalId } of db.prepare(`SELECT grp, side, final_id FROM scratch.prior_groups WHERE state = '${PRIOR_STATE.CARRY}' AND manual = 1 ORDER BY grp`).all()) {
    const orders = ordersOf.all(grp).map((row) => ({ seq: row.seq, no: row.no, sell: { cur: row.sell_cur, amt: row.sell_amt }, buy: { cur: row.buy_cur, amt: row.buy_amt } }));
    const { state, note } = regroup({ sides: [side], orders, flows: flowsOf.all(grp) })[side];
    if (state === 'diff') insert.run(orders[0].seq, side, differenceNote(finalId, note));
  }
}

// 不再自动配的：流水记成不能自动配，平盘单的这一边关掉，写明是哪个批次、配给了谁。
function closeGroups(db, { batches, checkCancel }) {
  const membersOf = db.prepare('SELECT type, name, ref, state FROM scratch.prior_members WHERE grp = ? ORDER BY type, name, old_ref');
  // 自己就不能自动配的，原因写它自己的（spec §4.10），后面再写以前配给了谁。
  const [reason, note] = [`CASE WHEN bad = '' THEN '${REASON.PRIOR}' ELSE bad END`, "CASE WHEN bad = '' OR bad_note = '' THEN '' ELSE bad_note || '；' END || ?"];
  const closeFlow = db.prepare(`UPDATE flows SET bad = ${reason}, bad_note = ${note} WHERE id = ?`);
  const closeOrder = db.prepare(`INSERT INTO order_gaps (oseq, side, auto, active, reason, note, held) SELECT seq, ?, 1, 1, ${reason}, ${note}, 1 FROM orders WHERE seq = ?`);
  let count = 0;
  for (const { grp, batch, side, final_id: finalId } of db.prepare(`SELECT grp, batch, side, final_id FROM scratch.prior_groups WHERE state = '${PRIOR_STATE.CLOSED}' ORDER BY grp`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const members = membersOf.all(grp);
    const namesOf = (type, state = null) => members.filter((member) => member.type === type && (state === null || member.state === state)).map(({ name }) => name);
    const missing = [['order', '平盘单'], ['flow', '银行流水']].flatMap(([type, label]) => Object.entries(MEMBER_TEXTS).map(([state, text]) => { const names = namesOf(type, state); return names.length ? `${label} ${listNames(names)} ${text}` : ''; })).filter(Boolean).join('，');
    const noteFor = (type) => `批次 ${batches[batch].batchNo} 里已经配给${type === 'order' ? '银行流水' : '平盘单'} ${listNames(namesOf(type === 'order' ? 'flow' : 'order'))}（主对账ID ${finalId}）。${missing}`;
    for (const { type, ref } of members) {
      if (ref === null) continue;
      if (type === 'flow') closeFlow.run(noteFor('flow'), ref); else closeOrder.run(side, noteFor('order'), ref);
    }
  }
}
function noteChanges(db, batches) {
  const insert = db.prepare('INSERT OR IGNORE INTO scratch.row_notes (type, ref, side, note) VALUES (?, ?, ?, ?)');
  for (const row of db.prepare(`SELECT g.batch, g.side, g.final_id, m.type, m.ref FROM scratch.prior_groups g CROSS JOIN scratch.prior_members m ON m.grp = g.grp WHERE g.state = '${PRIOR_STATE.CHANGED}' AND m.ref IS NOT NULL ORDER BY g.grp`).iterate()) {
    insert.run(row.type, row.ref, row.side, `批次 ${batches[row.batch].batchNo} 里配过（主对账ID ${row.final_id}），这次渠道、方向、币种或金额变了，按新的处理`);
  }
}

// 以前的那一行还算不算数：这次不在，或这次沿用、不再配的都算；放出来按新的处理的不算。
const STILL_MATCHED = (bizId) => `(NOT EXISTS (SELECT 1 FROM flows n WHERE n.biz_id = ${bizId} AND n.${MATCHING}) OR EXISTS (SELECT 1 FROM flows n CROSS JOIN scratch.flow_prior x ON x.flow = n.id WHERE n.biz_id = ${bizId}))`;
// 可能重复的不再配：对着的网关单都已经被用掉了的（没有网关单的看 ReconciliationId 与金额）；还有没用掉的，但金额只与用掉的那张、或用掉它的那一行相同的。
// 其余的是另一笔（同一单号有内容不同的几张单，各有各的流水），去掉用掉的那几张，照常配剩下的。
function markRepeats(db, { batches, checkCancel }) {
  const rowOf = db.prepare('SELECT ch, side, cur, amt, fee, recon_id, bank_key, merged FROM flows WHERE id = ?');
  const linksOf = db.prepare(`SELECT l.key, CASE f.side WHEN 'sell' THEN CASE WHEN l.sell_cur = f.cur THEN l.sell_amt END ELSE CASE WHEN l.buy_cur = f.cur THEN l.buy_amt END END AS amt
    FROM flows f CROSS JOIN links l ON l.link = f.link WHERE f.id = ? ORDER BY l.n`);
  const billOf = db.prepare(`SELECT amt, fee FROM flows WHERE recon_id = ? AND ch = ? AND side = ? AND cur = ? AND bank_key = ? AND merged = 1 AND ${MATCHING} AND NOT EXISTS (SELECT 1 FROM scratch.flow_prior x WHERE x.flow = flows.id)`);
  const insertRepeat = db.prepare('INSERT INTO scratch.repeats (flow, note) VALUES (?, ?)');
  const insertUsed = db.prepare('INSERT INTO scratch.used_links (flow, key) VALUES (?, ?)');
  // 这一笔的发生额、含手续费的金额；已合并的子账单合起来算。
  const bills = new Map();
  const measure = (rows) => (!rows.length || rows.some(({ amt }) => amt === null) ? [] : [sumAmounts(rows.map(({ amt }) => amt)), ...(rows.some(({ fee }) => fee === '') ? [] : [sumAmounts(rows.map(({ fee }) => fee))])]);
  function amountsOf(row) {
    if (!row.merged || row.recon_id === '') return measure([row]);
    const parts = [row.recon_id, row.ch, row.side, row.cur, row.bank_key];
    const key = JSON.stringify(parts);
    if (!bills.has(key)) { if (bills.size >= CHECK_EVERY) bills.clear(); bills.set(key, measure(billOf.all(...parts))); }
    return bills.get(key);
  }
  let count = 0;
  for (const [flow, rivals] of groupRows(db.prepare(`SELECT r.flow, r.biz_id, r.batch, r.key, r.amt, r.fee FROM scratch.rivals r WHERE r.same = 1 AND r.used = 1 AND NOT EXISTS (SELECT 1 FROM scratch.flow_prior x WHERE x.flow = r.flow)
    AND ${STILL_MATCHED('r.biz_id')} ORDER BY r.flow, r.batch, r.biz_id, r.key`).iterate(), (row) => row.flow)) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const used = new Set(rivals.map(({ key }) => key));
    const links = linksOf.all(flow);
    const rest = links.filter(({ key }) => !used.has(key));
    let isRepeat = used.has('') || !rest.length;
    if (!isRepeat) {
      const amounts = amountsOf(rowOf.get(flow));
      const isSame = ({ amt, fee = null }) => amounts.includes(amt) || amounts.includes(fee);
      isRepeat = !rest.some(isSame) && (links.some((link) => used.has(link.key) && isSame(link)) || rivals.some(isSame));
    }
    const [{ biz_id: bizId, batch, key }] = rivals;
    if (isRepeat) insertRepeat.run(flow, `批次 ${batches[batch].batchNo} 里已经配过银行流水 ${bizId}，${key === '' ? '两行的 ReconciliationId、方向、币种、发生额都相同' : '两行是同一张网关单的同一边'}，可能重复`);
    else for (const link of links) if (used.has(link.key)) insertUsed.run(flow, link.key);
  }
  db.exec(`UPDATE flows SET bad = '${REASON.REPEAT}', bad_note = x.note FROM scratch.repeats x WHERE flows.id = x.flow AND flows.bad = ''`);
}
// 调拨单的另一边以前配给了哪张平盘单：恰好一张、这次还参与匹配的，这一边只能配给它；不止一张，或那张这次不在、不参与的，不配给别的。
function bindTransfers(db, batches) {
  const isHere = db.prepare('SELECT 1 FROM orders WHERE biz_id = ? LIMIT 1');
  const orderOf = db.prepare(`SELECT seq FROM orders WHERE biz_id = ? AND ${MATCHING} AND ch = ? AND bad <> '${REASON.BIZ_ID}'`);
  const insert = db.prepare('INSERT INTO scratch.bounds (ch, key, side, seq, note) VALUES (?, ?, ?, ?, ?)');
  for (const [, rows] of groupRows(db.prepare(`SELECT r.* FROM scratch.rival_orders r WHERE ${STILL_MATCHED('r.flow_biz')} ORDER BY r.ch, r.key, r.side, r.order_no, r.order_biz`).iterate(), (row) => JSON.stringify([row.ch, row.key, row.side]))) {
    const exact = rows.filter((row) => row.exact);
    const targets = new Map((exact.length ? exact : rows).map((row) => [row.order_biz, row]));
    const [target] = targets.values();
    const found = targets.size === 1 && target.order_biz !== '' ? orderOf.all(target.order_biz, target.ch) : [];
    const problem = found.length === 1 ? '' : targets.size > 1 ? '，不止一张，分不出该配给哪张' : target.order_biz === '' ? '，它的 BizId 为空，认不准是哪一行' : `，${isHere.get(target.order_biz) ? MEMBER_TEXTS.other : MEMBER_TEXTS.absent}`;
    const { ch, key, side, batch } = target;
    insert.run(ch, key, side, found.length === 1 ? found[0].seq : null, `调拨单 ${key.slice(TRANSFER.length)} 的${SIDE_LABELS[otherSide(side)]}在批次 ${batches[batch].batchNo} 里已经配给平盘单 ${listNames([...targets.values()].map((row) => row.order_no || row.order_biz))}${problem}`);
  }
}

// 逐个打开以前的批次（从新到旧），定下哪些沿用、哪些不再配。进来时不在事务里，出去时在事务里（挂接、解除挂接只能在事务外）。
function applyPrior(db, { channels, batches, checkCancel }) {
  db.exec('BEGIN');
  const addSide = db.prepare('INSERT INTO scratch.sides (ch, side) VALUES (?, ?)');
  for (const { id, sides } of channels) for (const side of sides) addSide.run(id, side);
  db.exec(`INSERT INTO scratch.shared_ids (ch, main_id) SELECT ch, main_id FROM orders WHERE main_id <> '' GROUP BY ch, main_id HAVING COUNT(DISTINCT order_no) > 1; COMMIT`);
  batches.forEach(({ path: filePath, batchNo }, index) => {
    checkCancel();
    attach(db, 'old', filePath, lostBatch(batchNo));
    assertMeta(db, { kind: 'batch', batchNo }, 'old', FORMAT);
    db.exec('BEGIN');
    readBatch(db, index);
    readRivals(db, index);
    // 取消过的配对每个批次都带着以前全部的，只看最近一个。
    if (index === 0) db.exec('INSERT OR IGNORE INTO vetoes (order_biz, flow_biz, auto, active) SELECT order_biz, flow_biz, 1, 1 FROM old.vetoes WHERE active = 1');
    db.exec('COMMIT; DETACH DATABASE old');
  });
  db.exec('BEGIN');
  if (!batches.length) return;
  releaseByOrigin(db);
  const kept = `g.state IN ('${PRIOR_STATE.CARRY}', '${PRIOR_STATE.CLOSED}')`;
  db.exec(`INSERT INTO scratch.order_prior (seq, side, grp, state, identity) SELECT m.ref, g.side, g.grp, g.state, COALESCE((SELECT MIN(x.identity) FROM scratch.prior_pairs x WHERE x.grp = g.grp AND x.old_seq = m.old_ref), '')
      FROM scratch.prior_groups g CROSS JOIN scratch.prior_members m ON m.grp = g.grp AND m.type = 'order' WHERE ${kept} AND m.ref IS NOT NULL ORDER BY 1, 2;
    INSERT INTO scratch.flow_prior (flow, grp, state) SELECT m.ref, g.grp, g.state FROM scratch.prior_groups g CROSS JOIN scratch.prior_members m ON m.grp = g.grp AND m.type = 'flow' WHERE ${kept} AND m.ref IS NOT NULL ORDER BY 1`);
  carryPairs(db, { channels, batches, checkCancel });
  carryDifferences(db);
  closeGroups(db, { batches, checkCancel });
  noteChanges(db, batches);
  markRepeats(db, { batches, checkCancel });
  bindTransfers(db, batches);
}

module.exports = { SCRATCH_DDL, applyPrior };
