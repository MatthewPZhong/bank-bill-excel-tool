'use strict';

// 平盘对账数据匹配·沿用以前确认的③批次（在后台线程运行，🔴 资金口径，spec §4.7、techdoc §5.6）。每一行只看最近一个对它有结论的批次
// （配上了，或没配上而且不是因为更早的批次已配才没有配的，见 files.js 的 held）。那次算一组的（见 prior-paid.js 的 orderTeam），每一边算一组：
//   carry   这次都在、币种金额没变：沿用，写进 pairs
//   closed  有的这次不在、不参与、不能自动配，或后来的批次里另有结论：在场的流水不再配，平盘单这一边关掉
//   changed 币种、金额、渠道或方向变了（改到不核对的渠道、这次不参与的也比），或组里有这次在场的行（不参与的也算）后来的批次里没有配上（voided）：都按新的处理
//   origin  组里有一行按原主对账ID 配给了组外的（prior-origin.js）：也都按新的处理
// readPrior 在字段规则以前：逐个批次读出来、分组，记下以前配过的流水（prior-paid.js）。settlePrior 在字段规则以后、归笔配对以前：试配原主对账ID，定下哪几组放开，再认出又来一行的、用掉的网关单，其余的写进 pairs。
const { SIDES, HIT, KIND, REASON, SOURCE } = require('../../../backend/position-recon/data-matching/definitions');
const { createGaps, combineGaps } = require('../../../backend/position-recon/data-matching/dates');
const { regroup, differenceNote } = require('../../../backend/position-recon/data-matching/regroup');
const { NAMES, listNames, named } = require('../../../backend/position-recon/data-matching/reasons');
const { FORMAT } = require('../../../backend/position-recon/data-matching/files');
const { attach, assertMeta, lostBatch } = require('../../../backend/position-recon/files');
const { groupRows } = require('../fund-nature/scan');
const paid = require('./prior-paid');
const origin = require('./prior-origin');

const { PRIOR_STATE, IS_SETTLED, FLOW_SETTLED, orderTeam, flowTeam, sameTeam } = paid;
const CHECK_EVERY = 2000;
// 组里的一行为什么不能照旧配（prior_members.state）：前几种没有对上这次的哪一行（ref 为 NULL）。
const MEMBER_TEXTS = Object.freeze({ absent: '这次不在', later: '在后来的批次里另有结论', which: '那次与别的平盘单 BizId 相同，认不准这次的是哪一张', unclear: '这次 BizId 为空或重复，认不准是哪一行', pending: '这次还没有在第②步确认', other: '这次不参与匹配', bad: '这次不能自动配' });

// prior_*：每行最近一次有结论的批次（same：渠道、币种金额、原主对账ID 都与那次相同；relinked：对着的网关单与那次不同；idle：在表里、这一边却不参与匹配的，只为看以前那一组变了没有）、那次的组与成员（ref：这次的行，没有对上、这次不参与的为 NULL；state：changed 变了，其余见 MEMBER_TEXTS，照旧的为空文本）。
// prior_alikes：那次有几张 BizId 相同、内容不同的平盘单时，这次的要在哪几张里认（alike：业务订单号相同）；认不准的，prior_orders.old_seq 为 -1，prior_doubts 是写给它的说明。
// prior_groups 的 old_team：那次的哪一组；ch：现在的渠道；holders：人工归在一起的整组由哪几张网关单占着（JSON；明细里哪张单对哪行流水只为了展示）。prior_links：其中没有记下是哪张网关单的几行，那次对着的。
// order_prior、flow_prior：这次沿用（carry）或不再配（closed）的，holders 是平盘单的这一边由哪几张网关单占着（JSON）；row_notes：要补进说明里的话。
// voided：这个批次里的配对不再算的组：组里有这次在场的行后来的批次里没有配上；或没有一行参与匹配、有一行变了（idle_groups 是没有一行参与的，看完就删）。used_batches：没有它，这次的结果就可能不同的批次（见 noteBatches）。
const SCRATCH_DDL = `
  CREATE TABLE scratch.sides (ch INTEGER NOT NULL, side TEXT NOT NULL, PRIMARY KEY (ch, side)) WITHOUT ROWID;
  CREATE TABLE scratch.shared_ids (ch INTEGER NOT NULL, main_id TEXT NOT NULL, PRIMARY KEY (ch, main_id)) WITHOUT ROWID;
  CREATE TABLE scratch.prior_orders (seq INTEGER NOT NULL, side TEXT NOT NULL, batch INTEGER NOT NULL, old_seq INTEGER NOT NULL, matched INTEGER NOT NULL, same INTEGER NOT NULL, idle INTEGER NOT NULL, PRIMARY KEY (seq, side)) WITHOUT ROWID;
  CREATE INDEX scratch.prior_orders_old ON prior_orders (batch, old_seq, side);
  CREATE TABLE scratch.prior_alikes (batch INTEGER NOT NULL, seq INTEGER NOT NULL, side TEXT NOT NULL, old_seq INTEGER NOT NULL, alike INTEGER NOT NULL, matched INTEGER NOT NULL, same INTEGER NOT NULL, idle INTEGER NOT NULL,
    PRIMARY KEY (batch, seq, side, old_seq)) WITHOUT ROWID;
  CREATE TABLE scratch.prior_doubts (seq INTEGER NOT NULL, side TEXT NOT NULL, note TEXT NOT NULL, PRIMARY KEY (seq, side)) WITHOUT ROWID;
  CREATE TABLE scratch.prior_flows (flow INTEGER PRIMARY KEY, batch INTEGER NOT NULL, old_id INTEGER NOT NULL, matched INTEGER NOT NULL, same INTEGER NOT NULL, relinked INTEGER NOT NULL, idle INTEGER NOT NULL);
  CREATE INDEX scratch.prior_flows_old ON prior_flows (batch, old_id);
  CREATE TABLE scratch.voided (batch INTEGER NOT NULL, old_ch INTEGER NOT NULL, final_id TEXT NOT NULL, side TEXT NOT NULL, old_team INTEGER NOT NULL, PRIMARY KEY (batch, old_ch, final_id, side, old_team)) WITHOUT ROWID;
  CREATE TABLE scratch.prior_groups (grp INTEGER PRIMARY KEY, batch INTEGER NOT NULL, old_ch INTEGER NOT NULL, final_id TEXT NOT NULL, side TEXT NOT NULL, old_team INTEGER NOT NULL, ch INTEGER NOT NULL DEFAULT 0, manual INTEGER NOT NULL DEFAULT 0,
    holders TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT '', UNIQUE (batch, old_ch, final_id, side, old_team));
  CREATE TABLE scratch.prior_members (grp INTEGER NOT NULL, type TEXT NOT NULL, old_ref INTEGER NOT NULL, biz_id TEXT NOT NULL, name TEXT NOT NULL, ref INTEGER, state TEXT NOT NULL, PRIMARY KEY (grp, type, old_ref)) WITHOUT ROWID;
  CREATE TABLE scratch.prior_pairs (grp INTEGER NOT NULL, old_seq INTEGER NOT NULL, old_flow INTEGER NOT NULL, hit TEXT NOT NULL, four INTEGER NOT NULL, many INTEGER NOT NULL, identity TEXT NOT NULL,
    PRIMARY KEY (grp, old_seq, old_flow)) WITHOUT ROWID;
  CREATE TABLE scratch.prior_links (grp INTEGER NOT NULL, old_flow INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY (grp, old_flow, key)) WITHOUT ROWID;
  CREATE TABLE scratch.idle_groups (grp INTEGER PRIMARY KEY);
  CREATE TABLE scratch.used_batches (batch INTEGER PRIMARY KEY);
  CREATE TABLE scratch.order_prior (seq INTEGER NOT NULL, side TEXT NOT NULL, grp INTEGER NOT NULL, state TEXT NOT NULL, holders TEXT NOT NULL, PRIMARY KEY (seq, side)) WITHOUT ROWID;
  CREATE TABLE scratch.flow_prior (flow INTEGER PRIMARY KEY, grp INTEGER NOT NULL, state TEXT NOT NULL);
  CREATE TABLE scratch.row_notes (type TEXT NOT NULL, ref INTEGER NOT NULL, side TEXT NOT NULL, note TEXT NOT NULL, PRIMARY KEY (type, ref, side)) WITHOUT ROWID;${paid.SCRATCH_DDL}${origin.SCRATCH_DDL}`;

const MATCHING = `kind = '${KIND.MATCHING}'`;
// 平盘单、流水的渠道与币种金额与那次不同：n 是这次的行，q 是那次的，c、k 是各自的渠道。
const ORDER_CHANGED = 'c.name <> k.name OR n.sell_cur <> q.sell_cur OR n.sell_amt IS NOT q.sell_amt OR n.buy_cur <> q.buy_cur OR n.buy_amt IS NOT q.buy_amt';
const FLOW_CHANGED = 'c.name <> k.name OR n.side <> q.side OR n.cur <> q.cur OR n.amt IS NOT q.amt OR n.fee <> q.fee';
const isPaired = (order, side) => `EXISTS (SELECT 1 FROM old.pairs u WHERE u.oseq = ${order} AND u.side = ${side} AND u.active = 1)`;
// 那次几张 BizId 相同、内容不同的（q），这次的 n 要看哪几张：业务订单号相同的（空的不算），一张都没有就全看。
const isAlike = (order, now = 'n') => `(${now}.order_no <> '' AND ${order}.order_no = ${now}.order_no)`;
const IS_LOOKED = `(${isAlike('q')} OR NOT EXISTS (SELECT 1 FROM old.orders z WHERE z.biz_id = n.biz_id AND z.${MATCHING} AND z.bad = '${REASON.BIZ_ID}' AND ${isAlike('z')}))`;
const IS_WANTED = `n.${MATCHING} AND n.bad <> '${REASON.BIZ_ID}'`;
const isUnseen = 'NOT EXISTS (SELECT 1 FROM scratch.prior_orders x WHERE x.seq = n.seq AND x.side = s.side)';
// 在表里、这一边（s）却不参与匹配的平盘单。BizId 在表里不止一张、认不准是哪一张的不看；内容相同的几行只看一行，有参与的以它为准。
const BOTH_SIDES = `(${SIDES.map((side) => `SELECT '${side}' AS side`).join(' UNION ALL ')}) s`;
const CONTENT = ['ch', 'order_no', 'sell_cur', 'sell_amt', 'buy_cur', 'buy_amt', 'settle', 'bill', 'trade', 'created', 'sell_value', 'buy_value', 'main_id'];
const isRival = `((m.${MATCHING}, -m.seq) > (n.${MATCHING}, -n.seq) OR ${CONTENT.map((column) => `m.${column} IS NOT n.${column}`).join(' OR ')})`;
const IS_IDLE = `n.kind <> '${KIND.REPEAT}' AND n.biz_id <> '' AND NOT (n.${MATCHING} AND EXISTS (SELECT 1 FROM scratch.sides x WHERE x.ch = n.ch AND x.side = s.side))`;
const IS_ONLY = `NOT EXISTS (SELECT 1 FROM orders m WHERE m.biz_id = n.biz_id AND m.seq <> n.seq AND m.kind <> '${KIND.REPEAT}' AND ${isRival})`;
// 以前几个批次（更近的）里没有配上的行，在这个批次里配上过的：那一组整个不再算。多半是后来更正过、对方又恰好不在。
function voidGroups(db, batch) {
  const insert = 'INSERT OR IGNORE INTO scratch.voided (batch, old_ch, final_id, side, old_team)';
  db.prepare(`${insert} SELECT ?, q.ch, q.final_id, p.side, ${orderTeam('q', 'p.side')} FROM scratch.prior_orders p CROSS JOIN orders n ON n.seq = p.seq CROSS JOIN old.orders q ON q.biz_id = n.biz_id AND q.${MATCHING}
    WHERE p.matched = 0 AND p.batch < ? AND ${isPaired('q.seq', 'p.side')} AND (q.bad <> '${REASON.BIZ_ID}' OR ${isAlike('q')})`).run(batch, batch);
  db.prepare(`${insert} SELECT ?, q.ch, q.final_id, q.side, ${flowTeam('q')} FROM scratch.prior_flows p CROSS JOIN flows n ON n.id = p.flow CROSS JOIN old.flows q ON q.biz_id = n.biz_id AND q.${MATCHING} AND q.final_id <> ''
    WHERE p.matched = 0 AND p.batch < ?`).run(batch, batch);
}
// 不参与匹配的行可能很多（多半已由第①步处理掉），以前的批次里参与过的却不多：哪一头少，就从哪一头找。
function countIdle(db) {
  const countOf = (sql) => db.prepare(sql).get().n;
  return { orders: countOf(`SELECT COUNT(*) AS n FROM orders n WHERE n.kind <> '${KIND.REPEAT}' AND (NOT n.${MATCHING} OR n.ch IN (SELECT ch FROM scratch.sides GROUP BY ch HAVING COUNT(*) < ${SIDES.length}))`),
    flows: countOf(`SELECT COUNT(*) AS n FROM flows n WHERE n.kind NOT IN ('${KIND.MATCHING}', '${KIND.PENDING}')`) };
}
// 每一行最近一次有结论的，是不是就在这个批次。
function readConclusions(db, batch, idle) {
  const joinOf = (table, type) => {
    const { n } = db.prepare(`SELECT COALESCE(SUM(json_extract(counts, '$.${type}.${KIND.MATCHING}')), 0) AS n FROM old.channels`).get();
    return idle[table] > n ? `old.${table} q CROSS JOIN ${table} n ON n.biz_id = q.biz_id` : `${table} n CROSS JOIN old.${table} q ON q.biz_id = n.biz_id`;
  };
  const orders = (isIdle, from, condition) => db.prepare(`INSERT OR IGNORE INTO scratch.prior_orders (seq, side, batch, old_seq, matched, same, idle)
    SELECT seq, side, ?, old_seq, matched, same, ${isIdle} FROM (SELECT n.seq, s.side, q.seq AS old_seq, ${isPaired('q.seq', 's.side')} AS matched, NOT (n.main_id <> q.main_id OR ${ORDER_CHANGED}) AS same,
        EXISTS (SELECT 1 FROM old.order_gaps g WHERE g.oseq = q.seq AND g.side = s.side AND ${IS_SETTLED}) AS settled
      FROM ${from} CROSS JOIN channels c ON c.id = n.ch CROSS JOIN old.channels k ON k.id = q.ch WHERE q.${MATCHING} AND q.bad <> '${REASON.BIZ_ID}' AND ${condition} AND ${isUnseen}) WHERE matched OR settled`).run(batch).changes;
  const flows = (isIdle, from, condition) => db.prepare(`INSERT OR IGNORE INTO scratch.prior_flows (flow, batch, old_id, matched, same, relinked, idle) SELECT n.id, ?, q.id, q.final_id <> '', NOT (n.main_id <> q.main_id OR ${FLOW_CHANGED}), n.link <> q.link, ${isIdle}
    FROM ${from} CROSS JOIN channels c ON c.id = n.ch CROSS JOIN old.channels k ON k.id = q.ch WHERE q.${MATCHING} AND ${condition} AND NOT EXISTS (SELECT 1 FROM scratch.prior_flows x WHERE x.flow = n.id) AND ${FLOW_SETTLED}`).run(batch).changes;
  orders(0, 'orders n CROSS JOIN scratch.sides s ON s.ch = n.ch CROSS JOIN old.orders q ON q.biz_id = n.biz_id', IS_WANTED);
  flows(0, 'flows n CROSS JOIN old.flows q ON q.biz_id = n.biz_id', `n.${MATCHING}`);
  // CASE 让 IS_ONLY 在找到那次的一行以后才看。
  let count = idle.orders ? orders(1, `${joinOf('orders', 'order')} CROSS JOIN ${BOTH_SIDES}`, `${IS_IDLE} AND CASE WHEN q.seq IS NOT NULL THEN ${IS_ONLY} END`) : 0;
  if (idle.flows) count += flows(1, joinOf('flows', 'flow'), `n.kind NOT IN ('${KIND.MATCHING}', '${KIND.PENDING}')`);
  // 那次 BizId 重复的：业务订单号认得出是哪一张的就是它；认不出、里面又有配过的，算认不准（old_seq 为 -1）。
  const { changes } = db.prepare(`INSERT INTO scratch.prior_alikes (batch, seq, side, old_seq, alike, matched, same, idle) SELECT ?, n.seq, s.side, q.seq, ${isAlike('q')}, ${isPaired('q.seq', 's.side')}, NOT (n.main_id <> q.main_id OR ${ORDER_CHANGED}), ${IS_IDLE}
    FROM old.orders q CROSS JOIN orders n ON n.biz_id = q.biz_id CROSS JOIN ${BOTH_SIDES} CROSS JOIN channels c ON c.id = n.ch CROSS JOIN old.channels k ON k.id = q.ch
    WHERE q.bad = '${REASON.BIZ_ID}' AND q.${MATCHING} AND ${IS_LOOKED} AND ${isUnseen} AND CASE WHEN ${IS_IDLE} THEN ${IS_ONLY} ELSE ${IS_WANTED} END`).run(batch);
  const isClear = 'COUNT(*) = 1 AND MAX(alike) = 1';
  if (changes) db.prepare(`INSERT INTO scratch.prior_orders (seq, side, batch, old_seq, matched, same, idle) SELECT seq, side, batch, CASE WHEN ${isClear} THEN MAX(old_seq) ELSE -1 END, 1, CASE WHEN ${isClear} THEN MAX(same) ELSE 0 END, MAX(idle)
    FROM scratch.prior_alikes WHERE batch = ? GROUP BY seq, side HAVING MAX(matched) = 1`).run(batch);
  return { hasAlikes: changes > 0, hasIdle: count > 0 || changes > 0 };
}
// 一个批次：还没有结论的行，在这个批次里有没有结论；配上的把整组成员抄出来。
function readBatch(db, batch, batchNo, idle) {
  const { hasAlikes, hasIdle } = readConclusions(db, batch, idle);
  if (hasAlikes) writeDoubts(db, batch, batchNo);
  voidGroups(db, batch);
  db.prepare(`INSERT INTO scratch.prior_groups (batch, old_ch, final_id, side, old_team)
    SELECT ?, q.ch, q.final_id, p.side, ${orderTeam('q', 'p.side')} FROM scratch.prior_orders p CROSS JOIN old.orders q ON q.seq = p.old_seq WHERE p.batch = ? AND p.matched = 1
    UNION SELECT ?, q.ch, q.final_id, q.side, ${flowTeam('q')} FROM scratch.prior_flows p CROSS JOIN old.flows q ON q.id = p.old_id WHERE p.batch = ? AND p.matched = 1 ORDER BY 2, 3, 4, 5`).run(batch, batch, batch, batch);
  const name = (no, bizId) => `CASE WHEN ${no} <> '' THEN ${no} ELSE ${bizId} END`;
  for (const team of ['g.old_team <> 0 AND q.grp = g.old_team', 'g.old_team = 0']) db.prepare(`INSERT INTO scratch.prior_members (grp, type, old_ref, biz_id, name, ref, state)
    SELECT g.grp, 'order', q.seq, q.biz_id, ${name('q.order_no', 'q.biz_id')}, CASE p.idle WHEN 0 THEN p.seq END, CASE WHEN p.seq IS NULL THEN CASE
        WHEN EXISTS (SELECT 1 FROM orders m CROSS JOIN scratch.prior_orders x ON x.seq = m.seq AND x.side = g.side AND x.batch < g.batch WHERE m.biz_id = q.biz_id AND (q.bad <> '${REASON.BIZ_ID}' OR ${isAlike('q', 'm')})) THEN 'later'
        WHEN EXISTS (SELECT 1 FROM orders m CROSS JOIN scratch.prior_orders x ON x.seq = m.seq AND x.side = g.side AND x.batch = g.batch AND x.old_seq = -1
          CROSS JOIN scratch.prior_alikes a ON a.batch = g.batch AND a.seq = m.seq AND a.side = g.side AND a.old_seq = q.seq WHERE m.biz_id = q.biz_id) THEN 'which'
        WHEN EXISTS (SELECT 1 FROM orders m WHERE m.biz_id = q.biz_id AND m.bad = '${REASON.BIZ_ID}') THEN 'unclear'
        WHEN q.bad = '${REASON.BIZ_ID}' AND EXISTS (SELECT 1 FROM orders m WHERE m.biz_id = q.biz_id AND m.${MATCHING}) THEN 'absent'
        WHEN EXISTS (SELECT 1 FROM orders m WHERE m.biz_id = q.biz_id) THEN 'other' ELSE 'absent' END
      WHEN (${ORDER_CHANGED}) AND NOT (p.idle = 1 AND q.bad = '${REASON.BIZ_ID}') THEN 'changed' WHEN p.idle = 1 THEN 'other' WHEN n.bad <> '' THEN 'bad' ELSE '' END
    FROM scratch.prior_groups g CROSS JOIN old.channels k ON k.id = g.old_ch CROSS JOIN old.orders q ON q.ch = g.old_ch AND q.final_id = g.final_id AND ${team}
      LEFT JOIN scratch.prior_orders p ON p.batch = g.batch AND p.old_seq = q.seq AND p.side = g.side LEFT JOIN orders n ON n.seq = p.seq LEFT JOIN channels c ON c.id = n.ch
    WHERE g.batch = ? AND q.final_id <> '' AND ${isPaired('q.seq', 'g.side')}`).run(batch);
  db.prepare(`INSERT INTO scratch.prior_pairs (grp, old_seq, old_flow, hit, four, many, identity) SELECT g.grp, x.oseq, x.flow, x.hit, x.four, x.many, x.identity
    FROM scratch.prior_groups g CROSS JOIN scratch.prior_members m ON m.grp = g.grp AND m.type = 'order' CROSS JOIN old.pairs x ON x.oseq = m.old_ref AND x.side = g.side AND x.active = 1 WHERE g.batch = ?`).run(batch);
  db.prepare(`INSERT INTO scratch.prior_members (grp, type, old_ref, biz_id, name, ref, state)
    SELECT g.grp, 'flow', q.id, q.biz_id, q.biz_id, CASE p.idle WHEN 0 THEN p.flow END, CASE WHEN p.flow IS NULL THEN CASE
        WHEN EXISTS (SELECT 1 FROM flows m CROSS JOIN scratch.prior_flows x ON x.flow = m.id WHERE m.biz_id = q.biz_id) THEN 'later'
        WHEN EXISTS (SELECT 1 FROM flows m WHERE m.biz_id = q.biz_id AND m.kind = '${KIND.PENDING}') THEN 'pending'
        WHEN EXISTS (SELECT 1 FROM flows m WHERE m.biz_id = q.biz_id) THEN 'other' ELSE 'absent' END
      WHEN ${FLOW_CHANGED} THEN 'changed' WHEN p.idle = 1 THEN 'other' WHEN n.bad <> '' THEN 'bad' ELSE '' END
    FROM (SELECT DISTINCT x.grp, x.old_flow FROM scratch.prior_groups h CROSS JOIN scratch.prior_pairs x ON x.grp = h.grp WHERE h.batch = ?) y CROSS JOIN scratch.prior_groups g ON g.grp = y.grp CROSS JOIN old.channels k ON k.id = g.old_ch
      CROSS JOIN old.flows q ON q.id = y.old_flow LEFT JOIN scratch.prior_flows p ON p.batch = g.batch AND p.old_id = q.id LEFT JOIN flows n ON n.id = p.flow LEFT JOIN channels c ON c.id = n.ch`).run(batch);
  // 人工归在一起的，当时就不能自动配的也沿用；自动配的，这次不能自动配了就不沿用。
  db.prepare(`UPDATE scratch.prior_groups SET manual = (SELECT COALESCE(MAX(x.hit = '${HIT.MANUAL}'), 0) FROM scratch.prior_pairs x WHERE x.grp = prior_groups.grp),
    ch = COALESCE((SELECT c.id FROM old.channels k CROSS JOIN channels c ON c.name = k.name WHERE k.id = prior_groups.old_ch), 0) WHERE batch = ?`).run(batch);
  db.prepare(`UPDATE scratch.prior_groups SET state = (SELECT CASE WHEN SUM(m.state = 'changed') > 0 OR ${sameTeam('voided', { batch: 'prior_groups.batch', ch: 'prior_groups.old_ch', finalId: 'prior_groups.final_id', side: 'prior_groups.side', team: 'prior_groups.old_team' })} THEN '${PRIOR_STATE.CHANGED}' WHEN SUM(m.ref IS NULL OR (m.state = 'bad' AND prior_groups.manual = 0)) > 0
    THEN '${PRIOR_STATE.CLOSED}' ELSE '${PRIOR_STATE.CARRY}' END FROM scratch.prior_members m WHERE m.grp = prior_groups.grp) WHERE batch = ?`).run(batch);
  if (hasIdle) dropIdle(db, batch);
  db.prepare(`INSERT OR IGNORE INTO scratch.prior_links (grp, old_flow, key) SELECT x.grp, x.old_flow, l.key FROM scratch.prior_groups g CROSS JOIN scratch.prior_pairs x ON x.grp = g.grp AND x.identity = ''
    CROSS JOIN old.flows q ON q.id = x.old_flow AND q.link <> '' CROSS JOIN old.links l ON l.link = q.link WHERE g.batch = ? AND g.manual = 1`).run(batch);
}

// 没有一行参与匹配的组，只为看变了没有：变了的，它以前配过的不再算数（voided，见 readPaid），其余的不用留。
function dropIdle(db, batch) {
  db.exec('DELETE FROM scratch.idle_groups');
  db.prepare('INSERT INTO scratch.idle_groups (grp) SELECT g.grp FROM scratch.prior_groups g WHERE g.batch = ? AND NOT EXISTS (SELECT 1 FROM scratch.prior_members m WHERE m.grp = g.grp AND m.ref IS NOT NULL)').run(batch);
  db.exec(`INSERT OR IGNORE INTO scratch.voided (batch, old_ch, final_id, side, old_team) SELECT g.batch, g.old_ch, g.final_id, g.side, g.old_team FROM scratch.idle_groups i CROSS JOIN scratch.prior_groups g ON g.grp = i.grp WHERE g.state = '${PRIOR_STATE.CHANGED}'`);
  for (const table of ['prior_pairs', 'prior_members', 'prior_groups']) db.exec(`DELETE FROM scratch.${table} WHERE grp IN (SELECT grp FROM scratch.idle_groups)`);
}

// 认不准是那次的哪一张：写明那几张各配给了谁（人工归在一起的写整组的流水）。
function writeDoubts(db, batch, batchNo) {
  const matchedOf = db.prepare(`SELECT q.ch, q.final_id AS finalId, ${orderTeam('q', 'a.side')} AS team, CASE WHEN q.order_no <> '' THEN q.order_no ELSE q.biz_id END AS name FROM scratch.prior_alikes a CROSS JOIN old.orders q ON q.seq = a.old_seq
    WHERE a.batch = ? AND a.seq = ? AND a.side = ? AND a.matched = 1 ORDER BY name, finalId`);
  const countOf = db.prepare('SELECT COUNT(*) AS n FROM scratch.prior_alikes WHERE batch = ? AND seq = ? AND side = ?');
  const flowsOf = db.prepare(`SELECT q.biz_id AS name, COUNT(*) OVER () AS total FROM old.flows q WHERE q.ch = ? AND q.final_id = ? AND q.final_id <> '' AND q.side = ? AND q.${MATCHING} AND ${flowTeam('q')} = ? ORDER BY q.biz_id LIMIT ${NAMES}`);
  const insert = db.prepare('INSERT INTO scratch.prior_doubts (seq, side, note) VALUES (?, ?, ?)');
  for (const { seq, side } of db.prepare('SELECT seq, side FROM scratch.prior_orders WHERE batch = ? AND old_seq = -1 AND idle = 0 ORDER BY seq, side').iterate(batch)) {
    const groups = Map.groupBy(matchedOf.all(batch, seq, side), ({ ch, finalId, team }) => JSON.stringify([ch, finalId, team]));
    const texts = [...groups.values()].map((rows) => { const [{ ch, finalId, team }] = rows; const flows = flowsOf.all(ch, finalId, side, team); return `${listNames(rows.map(({ name }) => name))} 已经配给银行流水 ${listNames(flows.map(({ name }) => name), flows[0].total)}（主对账ID ${finalId}）`; });
    insert.run(seq, side, `批次 ${batchNo} 里有 ${countOf.get(batch, seq, side).n} 张平盘单的 BizId 与它相同，认不准是哪一张：${texts.join('，')}`);
  }
}

// 沿用的写进 pairs：命中类型、有没有同金额的别的候选照那次的，相差天数按现在的日期设置重算。
function carryPairs(db, { channels, batches, checkCancel }) {
  const insert = db.prepare('INSERT INTO pairs (oseq, side, flow, auto, active, hit, source, four, gap, many, identity, rule, note) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, NULL, ?)');
  const gapsOf = new Map(channels.map(({ id, profile }) => [id, createGaps(profile)]));
  let count = 0;
  for (const [, rows] of groupRows(db.prepare(`SELECT g.grp, g.side, g.batch, g.final_id, g.manual, o.seq, o.ch, o.main_id AS orderId, o.settle, o.bill, o.trade, o.created AS "create", o.sell_value AS sellValue, o.buy_value AS buyValue,
      f.id AS flow, f.main_id AS flowId, f.bill AS flowBill, f.value AS flowValue, x.hit, x.four, x.many, x.identity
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
    for (const row of rows) insert.run(row.seq, row.side, row.flow, first.manual ? HIT.MANUAL : row.hit, source, row.four, gap, row.many, row.identity, `沿用批次 ${batches[row.batch].batchNo}`);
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
  const membersOf = db.prepare('SELECT type, name, biz_id AS bizId, ref, state FROM scratch.prior_members WHERE grp = ? ORDER BY type, name, biz_id, old_ref');
  const nameOf = paid.createNamer(db);
  // 自己就不能自动配的，原因写它自己的（spec §4.10），后面再写以前配给了谁。
  const [reason, note] = [`CASE WHEN bad = '' THEN '${REASON.PRIOR}' ELSE bad END`, "CASE WHEN bad = '' OR bad_note = '' THEN '' ELSE bad_note || '；' END || ?"];
  const closeFlow = db.prepare(`UPDATE flows SET bad = ${reason}, bad_note = ${note} WHERE id = ?`);
  const closeOrder = db.prepare(`INSERT INTO order_gaps (oseq, side, auto, active, reason, note, held) SELECT seq, ?, 1, 1, ${reason}, ${note}, 1 FROM orders WHERE seq = ?`);
  let count = 0;
  for (const { grp, batch, side, final_id: finalId } of db.prepare(`SELECT grp, batch, side, final_id FROM scratch.prior_groups WHERE state = '${PRIOR_STATE.CLOSED}' ORDER BY grp`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const members = membersOf.all(grp);
    const namesOf = (type) => members.filter((member) => member.type === type).map(({ name }) => name);
    const missingOf = (type, state) => members.filter((member) => member.type === type && member.state === state).map(({ name, bizId, ref }) => (type === 'order' && ref === null ? nameOf(name, bizId) : name));
    const missing = [['order', '平盘单'], ['flow', '银行流水']].flatMap(([type, label]) => Object.entries(MEMBER_TEXTS).map(([state, text]) => { const names = missingOf(type, state); return names.length ? `${label} ${named(listNames(names))}${text}` : ''; })).filter(Boolean).join('，');
    const [forOrder, forFlow] = [['银行流水', 'flow'], ['平盘单', 'order']].map(([label, type]) => `批次 ${batches[batch].batchNo} 里已经配给${label} ${listNames(namesOf(type))}（主对账ID ${finalId}）。${missing}`);
    for (const { type, ref } of members) {
      if (ref === null) continue;
      if (type === 'flow') closeFlow.run(forFlow, ref); else closeOrder.run(side, forOrder, ref);
    }
  }
  for (const { seq, side, note: doubt } of db.prepare('SELECT seq, side, note FROM scratch.prior_doubts ORDER BY seq, side').iterate()) closeOrder.run(side, doubt, seq);
}
// 按新的处理的，在说明里写上以前配过。
function noteGroups(db, batches, state, textOf) {
  const insert = db.prepare('INSERT OR IGNORE INTO scratch.row_notes (type, ref, side, note) VALUES (?, ?, ?, ?)');
  for (const [, rows] of groupRows(db.prepare('SELECT g.grp, g.batch, g.side, g.final_id, m.type, m.ref, m.state FROM scratch.prior_groups g CROSS JOIN scratch.prior_members m ON m.grp = g.grp WHERE g.state = ? ORDER BY g.grp').iterate(state), ({ grp }) => grp)) {
    const text = textOf(rows);
    for (const row of rows) if (row.ref !== null) insert.run(row.type, row.ref, row.side, `批次 ${batches[row.batch].batchNo} 里配过（主对账ID ${row.final_id}），${text}`);
  }
}
const noteChanges = (db, batches) => noteGroups(db, batches, PRIOR_STATE.CHANGED, (rows) => (rows.some((row) => row.state === 'changed') ? '这次渠道、方向、币种或金额变了，按新的处理' : '那一组里有行在后来的批次里没有配上，按新的处理'));
const noteReleased = (db, batches) => noteGroups(db, batches, PRIOR_STATE.ORIGIN, () => '这次那一组里有按原主对账ID 配给别的，整组按新的处理');

// 没有这个批次，结果就可能不同的，都记下来：删掉其中一个，这份结果就不能再用（service.js）。只是那次有过、没有配上的不算，除非它盖住了更早批次里的那一次配对。
// 读到更早的一个批次（挂接在 old 上）时：以前几个批次里没有配上的行，在这里配上过的，把盖住它的批次记下；不参与匹配的行，后来配上了别的也算盖住。
const HIDDEN = [`SELECT p.batch FROM scratch.prior_orders p CROSS JOIN orders n ON n.seq = p.seq CROSS JOIN old.orders q ON q.biz_id = n.biz_id AND q.${MATCHING} WHERE (p.matched = 0 OR p.idle = 1) AND ${isPaired('q.seq', 'p.side')} AND (q.bad <> '${REASON.BIZ_ID}' OR ${IS_LOOKED})`,
  `SELECT p.batch FROM scratch.prior_flows p CROSS JOIN flows n ON n.id = p.flow CROSS JOIN old.flows q ON q.biz_id = n.biz_id AND q.${MATCHING} AND q.final_id <> '' WHERE (p.matched = 0 OR p.idle = 1)`];
function noteHidden(db, batch) {
  for (const query of HIDDEN) db.prepare(`INSERT OR IGNORE INTO scratch.used_batches (batch) ${query} AND p.batch < ? AND p.batch NOT IN (SELECT batch FROM scratch.used_batches)`).run(batch);
}
// 沿用过、据以不再配或判定已配过的，认不准是哪一张的；取消记录来自最近的批次，这次两行都参与的才算。
function noteBatches(db) {
  db.exec(`INSERT OR IGNORE INTO scratch.used_batches (batch) SELECT batch FROM scratch.prior_groups UNION SELECT batch FROM scratch.prior_orders WHERE old_seq = -1 AND idle = 0 UNION ${paid.USED_BATCHES}
      UNION SELECT 0 WHERE EXISTS (SELECT 1 FROM vetoes v CROSS JOIN orders o ON o.biz_id = v.order_biz AND o.${MATCHING} CROSS JOIN flows f ON f.biz_id = v.flow_biz AND f.${MATCHING} AND f.ch = o.ch WHERE v.active = 1)`);
}
const usedBatches = (db) => db.prepare('SELECT batch FROM scratch.used_batches ORDER BY batch').all().map(({ batch }) => batch);

// 人工归在一起的，整组由各行的网关单共同占着；分不出是哪张的，对着的都算。
function writeHolders(db) {
  db.exec(`UPDATE scratch.prior_groups SET holders = (SELECT json_group_array(key ORDER BY key) FROM (SELECT x.identity AS key FROM scratch.prior_pairs x WHERE x.grp = prior_groups.grp AND x.identity <> ''
      UNION SELECT l.key FROM scratch.prior_pairs x CROSS JOIN scratch.prior_members m ON m.grp = x.grp AND m.type = 'flow' AND m.old_ref = x.old_flow CROSS JOIN flows f ON f.id = m.ref AND f.link <> '' CROSS JOIN links l ON l.link = f.link WHERE x.grp = prior_groups.grp AND x.identity = ''
      UNION SELECT k.key FROM scratch.prior_links k CROSS JOIN scratch.prior_members m ON m.grp = k.grp AND m.type = 'flow' AND m.old_ref = k.old_flow AND m.ref IS NULL WHERE k.grp = prior_groups.grp)) WHERE manual = 1`);
}
// 沿用或不再配的写进 order_prior、flow_prior。m.ref 前面的加号不能去掉：没有它，查询计划会改走按 (type, ref) 建的索引，每一组都把全部成员看一遍。
function writePrior(db, condition) {
  const kept = `scratch.prior_groups g CROSS JOIN scratch.prior_members m ON m.grp = g.grp AND +m.ref IS NOT NULL WHERE g.state IN ('${PRIOR_STATE.CARRY}', '${PRIOR_STATE.CLOSED}') AND ${condition}`;
  db.exec(`INSERT INTO scratch.order_prior (seq, side, grp, state, holders) SELECT m.ref, g.side, g.grp, g.state,
      CASE WHEN g.manual = 1 THEN g.holders ELSE COALESCE((SELECT json_array(x.identity) FROM scratch.prior_pairs x WHERE x.grp = g.grp AND x.old_seq = m.old_ref AND x.identity <> '' LIMIT 1), '[]') END FROM ${kept} AND m.type = 'order' ORDER BY 1, 2;
    INSERT INTO scratch.flow_prior (flow, grp, state) SELECT m.ref, g.grp, g.state FROM ${kept} AND m.type = 'flow' ORDER BY 1`);
}
const IS_TRIED = 'EXISTS (SELECT 1 FROM scratch.origin_groups t WHERE t.grp = g.grp)';

// 逐个打开以前的批次，分组，认出又来一行的。进来时不在事务里，出去时在事务里（挂接、解除挂接只能在事务外）。
function readPrior(db, { channels, batches, checkCancel }) {
  db.exec('BEGIN');
  const addSide = db.prepare('INSERT INTO scratch.sides (ch, side) VALUES (?, ?)');
  for (const { id, sides } of channels) for (const side of sides) addSide.run(id, side);
  db.exec(`INSERT INTO scratch.shared_ids (ch, main_id) SELECT ch, main_id FROM orders WHERE main_id <> '' GROUP BY ch, main_id HAVING COUNT(DISTINCT order_no) > 1; COMMIT`);
  const indexes = batches.map((_batch, index) => index);
  const readEach = (list, read) => list.forEach((index) => {
    checkCancel();
    const { path: filePath, batchNo } = batches[index];
    attach(db, 'old', filePath, lostBatch(batchNo));
    assertMeta(db, { kind: 'batch', batchNo }, 'old', FORMAT);
    db.exec('BEGIN');
    read(index, batchNo);
    db.exec('COMMIT; DETACH DATABASE old');
  });
  const idle = batches.length ? countIdle(db) : null;
  readEach(indexes, (index, batchNo) => {
    readBatch(db, index, batchNo, idle);
    if (index) noteHidden(db, index);
    // 取消过的配对每个批次都带着以前全部的，只看最近一个。
    if (index === 0) db.exec('INSERT OR IGNORE INTO vetoes (order_biz, flow_biz, auto, active) SELECT order_biz, flow_biz, 1, 1 FROM old.vetoes WHERE active = 1');
  });
  db.exec('BEGIN');
  if (!batches.length) return;
  db.exec('CREATE INDEX scratch.prior_members_ref ON prior_members (type, ref); CREATE INDEX scratch.prior_pairs_flow ON prior_pairs (grp, old_flow)');
  paid.renewIdentities(db);
  writeHolders(db);
  origin.findClusters(db, { checkCancel });
  writePrior(db, `NOT ${IS_TRIED}`);
  db.exec(`INSERT INTO scratch.order_prior (seq, side, grp, state, holders) SELECT seq, side, 0, '${PRIOR_STATE.CLOSED}', '[]' FROM scratch.prior_doubts`);
  const isWanted = paid.listWanted(db);
  if (isWanted) paid.listPresent(db);
  db.exec('COMMIT');
  // 哪些沿用、哪些不再配定了以后，才知道其余的流水要找哪些；同一行流水只看它最近一次，所以从旧到新读。
  if (isWanted) readEach(indexes.toReversed(), (index) => paid.readPaid(db, index));
  db.exec('BEGIN');
  if (isWanted) { paid.listOwnKeys(db); paid.listImplied(db); }
  paid.listNamesakes(db);
  closeGroups(db, { batches, checkCancel });
  noteChanges(db, batches);
}
// 试配原主对账ID，定下哪几组放开；其余的沿用，写进 pairs。哪些又来一行、调拨单的另一边配给了谁，都按最后放开了哪几组算。平盘单要已经编好先后（pairing.prepareOrders）。
function settlePrior(db, { channels, batches, checkCancel }) {
  if (!batches.length) return;
  const [bind, assume] = [paid.createBinder(db, batches), paid.createRepeats(db, batches)];
  const count = origin.chooseReleased(db, { channels, bind, assume, checkCancel });
  if (count) noteReleased(db, batches);
  writePrior(db, IS_TRIED);
  const releasedOf = db.prepare(`SELECT 1 FROM scratch.prior_groups WHERE grp = ? AND state = '${PRIOR_STATE.ORIGIN}'`);
  const isReleased = (grp) => count > 0 && grp !== null && Boolean(releasedOf.get(grp));
  paid.markRepeats(db, { ...assume(isReleased), checkCancel });
  carryPairs(db, { channels, batches, checkCancel });
  carryDifferences(db);
  paid.writeBounds(db, { bind, isReleased, checkCancel });
  noteBatches(db);
}

module.exports = { SCRATCH_DDL, readPrior, settlePrior, usedBatches };
