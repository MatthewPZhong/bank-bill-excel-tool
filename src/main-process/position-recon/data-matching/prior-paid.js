'use strict';

// 平盘对账数据匹配·以前配过、现在仍算数的流水（在后台线程运行，🔴 资金口径，spec §4.7、techdoc §5.6）：每行流水只看它最近一次有结论的批次，
// 那次用掉了哪几张网关单、配给了哪张平盘单。拿来认出又来一行的（可能重复）、去掉已经被别的流水用掉的网关单、定下调拨单的另一边只能配给哪张平盘单。
// 这次在场的按这次的网关单、金额算；不在的按那个批次里的算。它那一组这次按新的处理（币种、金额等变了）的不算配过；因原主对账ID 放开的仍算。
const { SIDE_LABELS, otherSide, HIT, KIND, REASON, GATEWAY_LABELS } = require('../../../backend/position-recon/data-matching/definitions');
const { listNames } = require('../../../backend/position-recon/data-matching/reasons');
const { TRANSFER, SUM, keysOf, usesKey, keysTable } = require('../../../backend/position-recon/data-matching/identities');
const { sumAmounts } = require('../../../backend/position-recon/fund-nature/values');

const CHECK_EVERY = 2000;
// 以前的一组（prior_groups.state），见 prior.js。
const PRIOR_STATE = Object.freeze({ CARRY: 'carry', CLOSED: 'closed', CHANGED: 'changed', ORIGIN: 'origin' });

// renewed：重算过的标识（prior_pairs.identity）。wanted_links、wanted_bills：这次还没有着落的流水对着的网关单、它们的 ReconciliationId 等（只找与它们有关的，免得把以前的流水都抄出来）。
// paid：以前配过、现在仍算数的流水。flow 这次的行（不在的为 NULL）；grp 那次的一组；team 人工归在一起的一组；linked 有没有网关单。已合并的按整笔合计看，同一个批次里配过的其余各行也都在里面。
// paid_keys：它用掉的网关单；exact 1 是就经这张配上的，0 是分不出哪张、对着的都算。paid_orders：它经调拨单配给了哪几张平盘单；人工归在一起的在 team_orders，整组的都算。平盘单按那个批次里的行（old_seq）记：BizId 可能重复，repeated 是那次就重复的。
// implied_bills：以前配过的一笔没有网关单，这次来的与它相同的一笔却有的，它付的那张也算以前那一笔用掉了，只拿来认又来一行的。这里只记可能有这种情形的网关单与 ReconciliationId 等，是不是相同、付的是哪张要看当时哪几组放开了（createRepeats）；implied_batches：真这样认出来的，以前那一笔所在的批次。
// hidden：以前配过、后来的批次里另有结论的流水，batch 是那个后来的批次。own_keys：自己以前配过的流水（这次放出来重配）自己用掉的。checked_keys、held_keys：看几张平盘单有没有算到同一张调拨单上时，要看哪几张、各由谁占着；cleared：因此写空的。
// repeats：不再配的（可能重复，或同一笔合并账单的其他行以前配过），batch 是以前配过的那个批次；used_links：这一行对着的网关单里，以前已经被同一边的别的流水用掉的，归笔时不再算。
// bounds：调拨单的这一边只能配给哪张平盘单（seq 为 NULL：那张这次不在，或分不出是哪张）。
// namesakes：与以前配过、这次认不出的平盘单业务订单号相同的，这次有哪几行；点名时要写上 BizId，免得看成是说这几行。
const SCRATCH_DDL = `
  CREATE TABLE scratch.renewed (grp INTEGER NOT NULL, old_seq INTEGER NOT NULL, old_flow INTEGER NOT NULL, identity TEXT NOT NULL, PRIMARY KEY (grp, old_seq, old_flow)) WITHOUT ROWID;
  CREATE TABLE scratch.wanted_links (key TEXT NOT NULL, side TEXT NOT NULL, ch INTEGER NOT NULL, PRIMARY KEY (key, side, ch)) WITHOUT ROWID;
  CREATE TABLE scratch.wanted_bills (recon_id TEXT NOT NULL, bank_key TEXT NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, PRIMARY KEY (recon_id, bank_key, side, cur)) WITHOUT ROWID;
  CREATE TABLE scratch.paid (id INTEGER PRIMARY KEY, biz_id TEXT NOT NULL UNIQUE, flow INTEGER, grp INTEGER, team INTEGER, batch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT, fee TEXT NOT NULL,
    recon_id TEXT NOT NULL, bank_key TEXT NOT NULL, merged INTEGER NOT NULL, linked INTEGER NOT NULL, final_id TEXT NOT NULL);
  CREATE INDEX scratch.paid_batch ON paid (batch);
  CREATE INDEX scratch.paid_bill ON paid (recon_id, bank_key, side, cur);
  CREATE TABLE scratch.paid_keys (paid INTEGER NOT NULL, key TEXT NOT NULL, exact INTEGER NOT NULL, PRIMARY KEY (paid, key)) WITHOUT ROWID;
  CREATE INDEX scratch.paid_keys_key ON paid_keys (key);
  CREATE TABLE scratch.implied_bills (key TEXT NOT NULL, side TEXT NOT NULL, recon_id TEXT NOT NULL, bank_key TEXT NOT NULL, cur TEXT NOT NULL, PRIMARY KEY (key, side, recon_id, bank_key, cur)) WITHOUT ROWID;
  CREATE TABLE scratch.implied_batches (batch INTEGER PRIMARY KEY);
  CREATE TABLE scratch.paid_orders (paid INTEGER NOT NULL, key TEXT NOT NULL, old_seq INTEGER NOT NULL, order_biz TEXT NOT NULL, order_no TEXT NOT NULL, repeated INTEGER NOT NULL, PRIMARY KEY (paid, key, old_seq)) WITHOUT ROWID;
  CREATE TABLE scratch.paid_teams (id INTEGER PRIMARY KEY, batch INTEGER NOT NULL, old_ch INTEGER NOT NULL, final_id TEXT NOT NULL, side TEXT NOT NULL, old_team INTEGER NOT NULL, UNIQUE (batch, old_ch, final_id, side, old_team));
  CREATE TABLE scratch.team_orders (team INTEGER NOT NULL, old_seq INTEGER NOT NULL, order_biz TEXT NOT NULL, order_no TEXT NOT NULL, repeated INTEGER NOT NULL, PRIMARY KEY (team, old_seq)) WITHOUT ROWID;
  CREATE TABLE scratch.hidden (biz_id TEXT PRIMARY KEY, batch INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE scratch.own_keys (flow INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY (flow, key)) WITHOUT ROWID;
  CREATE TABLE scratch.checked_keys (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE scratch.held_keys (key TEXT NOT NULL, grp INTEGER NOT NULL, old_seq INTEGER NOT NULL, PRIMARY KEY (key, grp, old_seq)) WITHOUT ROWID;
  CREATE TABLE scratch.cleared (grp INTEGER NOT NULL, old_seq INTEGER NOT NULL, PRIMARY KEY (grp, old_seq)) WITHOUT ROWID;
  CREATE TABLE scratch.repeats (flow INTEGER PRIMARY KEY, reason TEXT NOT NULL, note TEXT NOT NULL, batch INTEGER NOT NULL);
  CREATE TABLE scratch.used_links (flow INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY (flow, key)) WITHOUT ROWID;
  CREATE TABLE scratch.bounds (ch INTEGER NOT NULL, key TEXT NOT NULL, side TEXT NOT NULL, seq INTEGER, note TEXT NOT NULL, PRIMARY KEY (ch, key, side)) WITHOUT ROWID;
  CREATE TABLE scratch.namesakes (no TEXT NOT NULL, biz_id TEXT NOT NULL, PRIMARY KEY (no, biz_id)) WITHOUT ROWID;`;

const MATCHING = `kind = '${KIND.MATCHING}'`;
const KEPT = `('${PRIOR_STATE.CARRY}', '${PRIOR_STATE.CLOSED}')`;
// 挂接在 old 上的批次里，没有配上的一行算不算有结论：因为更早的批次已配才没有配的不算，接着往更早的批次找。
const IS_SETTLED = `g.active = 1 AND g.held = 0 AND g.reason <> '${REASON.PRIOR}'`;
const FLOW_SETTLED = `(q.final_id <> '' OR EXISTS (SELECT 1 FROM old.flow_gaps g WHERE g.flow = q.id AND ${IS_SETTLED}))`;
// 还没有着落的：没有沿用，也没有因为以前配过而不再配。
const isOpen = (flow) => `NOT EXISTS (SELECT 1 FROM scratch.flow_prior x WHERE x.flow = ${flow}.id)`;
// 自己以前配过、这次放出来重配的，不是又来的一行。
const isOwn = (flow) => `EXISTS (SELECT 1 FROM scratch.prior_flows y WHERE y.flow = ${flow}.id AND y.matched = 1)`;

// —— 那次的一组 ——

// 挂接在 old 上的批次里，配上了的一行在哪一组：那次的自动结果没有人动过的，是自动结果里的那一组（orders.grp，共用流水的、人工归组沿用下来的）；人工动过的整组重算过，同一渠道里同一个主对账ID 是一组，记成 0。
const orderTeam = (order, side) => `CASE WHEN EXISTS (SELECT 1 FROM old.pairs t WHERE t.oseq = ${order}.seq AND t.side = ${side} AND t.active = 1 AND t.auto = 0) THEN 0 ELSE ${order}.grp END`;
const flowTeam = (flow) => `(SELECT CASE WHEN t.auto = 0 THEN 0 ELSE w.grp END FROM old.pairs t CROSS JOIN old.orders w ON w.seq = t.oseq WHERE t.flow = ${flow}.id AND t.active = 1 LIMIT 1)`;
// 以前的一组在不在 voided、prior_groups 里。
const sameTeam = (table, { batch, ch, finalId, side, team }, condition = '1') => `EXISTS (SELECT 1 FROM scratch.${table} v WHERE v.batch = ${batch} AND v.old_ch = ${ch} AND v.final_id = ${finalId} AND v.side = ${side} AND v.old_team = ${team} AND ${condition})`;

// —— 标识 ——

// 流水对着的网关单与那次不同了（第②步后来认出、或更正了）：那次记下的标识照这次的重算。自动配的一张平盘单一个标识：各行还都对着它（按合计的，对着其中的，而且每张都有流水对着）的不变；
// 否则这一组只有一张平盘单、各行共同对着的恰好一张时改成那一张，别的情形写空。人工归在一起的逐行算。只看这次在场的行，一行都不在的照旧。
function renewIdentities(db) {
  const linksOf = db.prepare('SELECT l.key FROM flows f CROSS JOIN links l ON l.link = f.link WHERE f.id = ? ORDER BY l.n');
  const rowsOf = db.prepare(`SELECT x.old_seq, x.old_flow, x.identity, m.ref, COALESCE(p.relinked, 0) AS relinked FROM scratch.prior_pairs x CROSS JOIN scratch.prior_members m ON m.grp = x.grp AND m.type = 'flow' AND m.old_ref = x.old_flow
    LEFT JOIN scratch.prior_flows p ON p.flow = m.ref WHERE x.grp = ? ORDER BY x.old_seq, x.old_flow`);
  const insert = db.prepare('INSERT INTO scratch.renewed (grp, old_seq, old_flow, identity) VALUES (?, ?, ?, ?)');
  const isStill = (identity, links) => {
    const [keys, faced] = [new Set(keysOf(identity)), new Set(links.flatMap((list) => list.map(({ key }) => key)))];
    return links.every((list) => list.some(({ key }) => keys.has(key))) && [...keys].every((key) => faced.has(key));
  };
  let count = 0;
  for (const { grp, manual } of db.prepare(`SELECT DISTINCT g.grp, g.manual FROM scratch.prior_flows p CROSS JOIN scratch.prior_members m ON m.type = 'flow' AND m.ref = p.flow CROSS JOIN scratch.prior_groups g ON g.grp = m.grp AND g.state IN ${KEPT}
    WHERE p.relinked = 1 AND p.matched = 1 ORDER BY g.grp`).iterate()) {
    const orders = Map.groupBy(rowsOf.all(grp), (row) => row.old_seq);
    for (const rows of orders.values()) {
      const here = rows.filter(({ ref }) => ref !== null);
      if (!here.some(({ relinked }) => relinked)) continue;
      const links = here.map(({ ref }) => linksOf.all(ref));
      const [{ identity }] = rows;
      const renewed = (list, next) => { for (const row of list) if (row.identity !== next) count += insert.run(grp, row.old_seq, row.old_flow, next).changes; };
      if (manual) here.forEach((row, index) => { const keys = links[index].map(({ key }) => key); if (row.identity === '' || !keys.includes(row.identity)) renewed([row], keys.length === 1 ? keys[0] : ''); });
      else if (identity === '' || !isStill(identity, links)) {
        const common = links[0].filter(({ key }) => links.every((list) => list.some((link) => link.key === key)));
        renewed(rows, orders.size === 1 && common.length === 1 ? common[0].key : '');
      }
    }
  }
  if (count) db.exec(`UPDATE scratch.prior_pairs SET identity = r.identity FROM scratch.renewed r WHERE r.grp = prior_pairs.grp AND r.old_seq = prior_pairs.old_seq AND r.old_flow = prior_pairs.old_flow`);
  clearClashes(db);
}
// 一张调拨单只对着一张平盘单，不分换汇渠道；按合计配的，里面每一张都算。几张平盘单（沿用的、不再配的，BizId 相同的是同一张）算到同一张上时（这次重算出来的；或两个以前的批次各记着一张，中间那次彼此不在场），
// 先听没有重算的；没有重算的不止一张、或都是重算的，听其中最近的批次；还分不出的一张都不听。没有听的都写空。各张调拨单都按写空以前的样子看，所以看完再一起写。
function clearClashes(db) {
  const isPlaced = `g.manual = 0 AND g.state IN ${KEPT}`;
  const placed = `scratch.prior_groups g ON g.grp = x.grp AND ${isPlaced}`;
  // 同一个批次里没有重算的不会撞，那次出结果以前核对过：只看重算出来的，和不在组数最多的那个批次里的。
  const main = db.prepare(`SELECT g.batch FROM scratch.prior_groups g WHERE ${isPlaced} GROUP BY g.batch ORDER BY COUNT(*) DESC, g.batch LIMIT 1`).get();
  if (!main) return;
  const { changes } = db.prepare(`INSERT OR IGNORE INTO scratch.checked_keys (key) SELECT k.value FROM (
      SELECT x.identity FROM scratch.renewed r CROSS JOIN scratch.prior_pairs x ON x.grp = r.grp AND x.old_seq = r.old_seq AND x.old_flow = r.old_flow CROSS JOIN ${placed}
      UNION SELECT x.identity FROM scratch.prior_groups g CROSS JOIN scratch.prior_pairs x ON x.grp = g.grp WHERE ${isPlaced} AND g.batch <> ?) y CROSS JOIN ${keysTable('y.identity')} k WHERE k.value LIKE '${TRANSFER}%' ORDER BY 1`).run(main.batch);
  if (!changes) return;
  db.exec(`CREATE INDEX scratch.prior_pairs_identity ON prior_pairs (identity);
    INSERT OR IGNORE INTO scratch.held_keys (key, grp, old_seq) SELECT c.key, x.grp, x.old_seq FROM scratch.checked_keys c CROSS JOIN scratch.prior_pairs x ON x.identity = c.key CROSS JOIN ${placed} ORDER BY 1, 2, 3;
    INSERT OR IGNORE INTO scratch.held_keys (key, grp, old_seq) SELECT c.key, x.grp, x.old_seq FROM (SELECT DISTINCT grp, old_seq, identity FROM scratch.prior_pairs WHERE identity LIKE '${SUM}%') x CROSS JOIN ${placed} CROSS JOIN ${keysTable('x.identity')} k
      CROSS JOIN scratch.checked_keys c ON c.key = k.value ORDER BY 1, 2, 3`);
  const member = "scratch.prior_members m ON m.grp = h.grp AND m.type = 'order' AND m.old_ref = h.old_seq";
  const holdersOf = db.prepare(`SELECT h.grp, h.old_seq, m.biz_id AS bizId, g.batch, EXISTS (SELECT 1 FROM scratch.renewed r WHERE r.grp = h.grp AND r.old_seq = h.old_seq) AS isNew
    FROM scratch.held_keys h CROSS JOIN scratch.prior_groups g ON g.grp = h.grp CROSS JOIN ${member} WHERE h.key = ? ORDER BY h.grp, h.old_seq`);
  const clear = db.prepare('INSERT OR IGNORE INTO scratch.cleared (grp, old_seq) VALUES (?, ?)');
  for (const { key } of db.prepare(`SELECT h.key FROM scratch.held_keys h CROSS JOIN ${member} GROUP BY h.key HAVING COUNT(DISTINCT m.biz_id) > 1 ORDER BY h.key`).iterate()) {
    const holders = holdersOf.all(key);
    const olds = holders.filter(({ isNew }) => !isNew);
    const heard = olds.length ? olds : holders;
    const latest = heard.reduce((low, { batch }) => Math.min(low, batch), Infinity);
    const kept = new Set(heard.filter(({ batch }) => batch === latest).map(({ bizId }) => bizId));
    for (const { grp, old_seq: oldSeq, bizId } of holders) if (kept.size > 1 || !kept.has(bizId)) clear.run(grp, oldSeq);
  }
  db.exec("UPDATE scratch.prior_pairs SET identity = '' FROM scratch.cleared c WHERE c.grp = prior_pairs.grp AND c.old_seq = prior_pairs.old_seq");
}

// —— 以前配过的 ——

// 以前一组里某一行流水的配对。一组可以有几万行，SQLite 自己估的会挑只用组号的那条路、每行都扫整组，所以点名用哪个索引。
const PAIRS_OF_FLOW = 'scratch.prior_pairs x INDEXED BY prior_pairs_flow ON x.grp = m.grp AND x.old_flow = m.old_ref';

// 这次还没有着落的流水要找哪些。没有的返回 false，不用再打开以前的批次。
function listWanted(db) {
  db.exec(`INSERT INTO scratch.wanted_links (key, side, ch) SELECT DISTINCT l.key, f.side, f.ch FROM flows f CROSS JOIN links l ON l.link = f.link WHERE f.${MATCHING} AND f.link <> '' AND f.side <> '' AND ${isOpen('f')} ORDER BY 1, 2, 3;
    INSERT INTO scratch.wanted_bills (recon_id, bank_key, side, cur) SELECT DISTINCT f.recon_id, f.bank_key, f.side, f.cur FROM flows f WHERE f.${MATCHING} AND f.recon_id <> '' AND f.side <> '' AND ${isOpen('f')} ORDER BY 1, 2, 3, 4`);
  return Boolean(db.prepare('SELECT 1 WHERE EXISTS (SELECT 1 FROM scratch.wanted_links) OR EXISTS (SELECT 1 FROM scratch.wanted_bills)').get());
}
// 与它们有关的流水：对着同一张网关单，或 ReconciliationId、银行渠道、方向、币种都相同。
const related = (schema) => `SELECT q.id FROM scratch.wanted_links w CROSS JOIN ${schema}.links l ON l.key = w.key CROSS JOIN ${schema}.flows q ON q.link = l.link AND q.link <> ''
  UNION SELECT q.id FROM scratch.wanted_bills b CROSS JOIN ${schema}.flows q ON q.recon_id = b.recon_id AND q.recon_id <> '' AND q.bank_key = b.bank_key AND q.side = b.side AND q.cur = b.cur`;
const PAID_COLUMNS = 'side, cur, amt, fee, recon_id, bank_key, merged, linked, final_id';
const paidValues = (finalId) => `q.side, q.cur, q.amt, q.fee, q.recon_id, q.bank_key, q.merged, q.link <> '', ${finalId}`;
// 这次在场的。
function listPresent(db) {
  const joined = `FROM scratch.paid p CROSS JOIN flows q ON q.id = p.flow CROSS JOIN links l ON l.link = q.link AND q.link <> ''`;
  db.exec(`INSERT INTO scratch.paid (biz_id, flow, grp, batch, ${PAID_COLUMNS}) SELECT q.biz_id, q.id, g.grp, g.batch, ${paidValues('g.final_id')}
      FROM (${related('main')}) x CROSS JOIN scratch.prior_members m ON m.type = 'flow' AND m.ref = x.id CROSS JOIN scratch.prior_groups g ON g.grp = m.grp AND g.state IN ${KEPT} CROSS JOIN flows q ON q.id = x.id AND q.side <> '' ORDER BY q.id;
    INSERT OR IGNORE INTO scratch.paid_keys (paid, key, exact) SELECT p.id, l.key, 1 ${joined} CROSS JOIN scratch.prior_members m ON m.type = 'flow' AND m.ref = p.flow
      CROSS JOIN ${PAIRS_OF_FLOW} AND ${usesKey('x.identity', 'l.key')} ORDER BY 1, 2;
    INSERT OR IGNORE INTO scratch.paid_keys (paid, key, exact) SELECT p.id, l.key, 0 ${joined} WHERE NOT EXISTS (SELECT 1 FROM scratch.paid_keys k WHERE k.paid = p.id) ORDER BY 1, 2`);
}
// 逐个批次、从旧到新（挂接在 old 上）：这次不在的流水，后来的批次里另有结论的，更早的那一次就不算了。
function readPaid(db, batch) {
  const run = (sql, ...values) => db.prepare(sql).run(...values);
  const here = `SELECT 1 FROM flows n WHERE n.biz_id = q.biz_id AND n.${MATCHING}`;
  const own = { batch: '?', ch: 'q.ch', finalId: 'q.final_id', side: 'q.side', team: flowTeam('q') };
  const isDropped = `(${sameTeam('voided', own)} OR ${sameTeam('prior_groups', own, `v.state = '${PRIOR_STATE.CHANGED}'`)})`;
  run(`INSERT OR REPLACE INTO scratch.hidden (biz_id, batch) SELECT x.biz_id, ? FROM (SELECT biz_id FROM scratch.paid WHERE flow IS NULL UNION SELECT biz_id FROM scratch.hidden) x
    WHERE EXISTS (SELECT 1 FROM old.flows q WHERE q.biz_id = x.biz_id AND q.${MATCHING} AND ${FLOW_SETTLED})`, batch);
  for (const table of ['paid_keys', 'paid_orders']) run(`DELETE FROM scratch.${table} WHERE paid IN (SELECT p.id FROM scratch.hidden h CROSS JOIN scratch.paid p ON p.biz_id = h.biz_id WHERE h.batch = ?)`, batch);
  run('DELETE FROM scratch.paid WHERE biz_id IN (SELECT biz_id FROM scratch.hidden WHERE batch = ?)', batch);
  run(`INSERT INTO scratch.paid (biz_id, batch, ${PAID_COLUMNS}) SELECT q.biz_id, ?, ${paidValues('q.final_id')} FROM (${related('old')}) x CROSS JOIN old.flows q ON q.id = x.id
    WHERE q.${MATCHING} AND q.final_id <> '' AND q.side <> '' AND NOT EXISTS (${here}) AND NOT ${isDropped} ORDER BY q.biz_id`, batch, batch, batch);
  // 已合并的要看整笔的合计：同一笔、最近一次也是在这个批次里配的其余各行，不论这次在不在场。
  const bills = "(SELECT DISTINCT recon_id, bank_key, side, cur FROM scratch.paid WHERE batch = ? AND merged = 1 AND recon_id <> '') b";
  const inBill = "q.recon_id = b.recon_id AND q.recon_id <> '' AND q.bank_key = b.bank_key AND q.side = b.side AND q.cur = b.cur AND q.merged = 1";
  run(`INSERT OR IGNORE INTO scratch.paid (biz_id, batch, ${PAID_COLUMNS}) SELECT q.biz_id, ?, ${paidValues('q.final_id')} FROM ${bills} CROSS JOIN old.flows q ON ${inBill}
    WHERE q.${MATCHING} AND q.final_id <> '' AND NOT EXISTS (${here}) AND NOT ${isDropped} ORDER BY q.biz_id`, batch, batch, batch, batch);
  run(`INSERT OR IGNORE INTO scratch.paid (biz_id, flow, grp, batch, ${PAID_COLUMNS}) SELECT q.biz_id, q.id, g.grp, g.batch, ${paidValues('g.final_id')} FROM ${bills} CROSS JOIN flows q ON ${inBill}
    CROSS JOIN scratch.prior_members m ON m.type = 'flow' AND m.ref = q.id CROSS JOIN scratch.prior_groups g ON g.grp = m.grp AND g.batch = ? AND g.state IN ${KEPT} ORDER BY q.biz_id`, batch, batch);
  run('DELETE FROM scratch.hidden WHERE biz_id IN (SELECT biz_id FROM scratch.paid WHERE batch = ? AND flow IS NULL)', batch);

  const inOld = `FROM scratch.paid p CROSS JOIN old.flows q ON q.biz_id = p.biz_id AND q.${MATCHING}`;
  const withLinks = `${inOld} CROSS JOIN old.links l ON l.link = q.link AND q.link <> '' WHERE p.batch = ? AND p.flow IS NULL`;
  // 标识写空了的（clearClashes），不再算就经它配上的。
  const isCleared = sameTeam('prior_groups', { ...own, batch: 'p.batch' }, 'EXISTS (SELECT 1 FROM scratch.cleared c WHERE c.grp = v.grp AND c.old_seq = x.oseq)');
  run(`INSERT OR IGNORE INTO scratch.paid_keys (paid, key, exact) SELECT p.id, l.key, 1 ${withLinks} AND EXISTS (SELECT 1 FROM old.pairs x WHERE x.flow = q.id AND x.active = 1 AND ${usesKey('x.identity', 'l.key')} AND NOT ${isCleared}) ORDER BY 1, 2`, batch);
  run(`INSERT OR IGNORE INTO scratch.paid_keys (paid, key, exact) SELECT p.id, l.key, 0 ${withLinks} AND NOT EXISTS (SELECT 1 FROM scratch.paid_keys k WHERE k.paid = p.id) ORDER BY 1, 2`, batch);

  // 配给了哪几张平盘单：只有调拨单要看，两边只能配同一张。
  const byTransfer = `scratch.paid_keys k ON k.paid = p.id AND k.key LIKE '${TRANSFER}%'`;
  const isPaidBy = `x.hit <> '${HIT.MANUAL}' AND (k.exact = 0 OR ${usesKey('x.identity', 'k.key')})`;
  const orderColumns = `o.seq, o.biz_id, o.order_no, o.bad = '${REASON.BIZ_ID}'`;
  run(`INSERT OR IGNORE INTO scratch.paid_teams (batch, old_ch, final_id, side, old_team) SELECT DISTINCT p.batch, q.ch, q.final_id, q.side, ${flowTeam('q')} ${inOld} CROSS JOIN ${byTransfer}
    WHERE p.batch = ? AND EXISTS (SELECT 1 FROM old.pairs x WHERE x.flow = q.id AND x.active = 1 AND x.hit = '${HIT.MANUAL}') ORDER BY 2, 3, 4, 5`, batch);
  run(`UPDATE scratch.paid SET team = (SELECT t.id FROM old.flows q CROSS JOIN scratch.paid_teams t ON t.batch = paid.batch AND t.old_ch = q.ch AND t.final_id = q.final_id AND t.side = q.side AND t.old_team = ${flowTeam('q')} WHERE q.biz_id = paid.biz_id AND q.${MATCHING}) WHERE batch = ?`, batch);
  run(`INSERT OR IGNORE INTO scratch.team_orders (team, old_seq, order_biz, order_no, repeated) SELECT t.id, ${orderColumns} FROM scratch.paid_teams t CROSS JOIN old.orders o ON o.ch = t.old_ch AND o.final_id = t.final_id AND o.final_id <> '' AND (t.old_team = 0 OR o.grp = t.old_team)
    WHERE t.batch = ? AND EXISTS (SELECT 1 FROM old.pairs x WHERE x.oseq = o.seq AND x.side = t.side AND x.active = 1) ORDER BY 1, 2`, batch);
  run(`INSERT OR IGNORE INTO scratch.paid_orders (paid, key, old_seq, order_biz, order_no, repeated) SELECT p.id, k.key, ${orderColumns} ${inOld} CROSS JOIN ${byTransfer}
    CROSS JOIN old.pairs x ON x.flow = q.id AND x.active = 1 AND ${isPaidBy} CROSS JOIN old.orders o ON o.seq = x.oseq WHERE p.batch = ? AND p.flow IS NULL ORDER BY 1, 2, 3`, batch);
  run(`INSERT OR IGNORE INTO scratch.paid_orders (paid, key, old_seq, order_biz, order_no, repeated) SELECT p.id, k.key, ${orderColumns} FROM scratch.paid p CROSS JOIN ${byTransfer} CROSS JOIN scratch.prior_members m ON m.type = 'flow' AND m.ref = p.flow
    CROSS JOIN ${PAIRS_OF_FLOW} AND ${isPaidBy} CROSS JOIN old.orders o ON o.seq = x.old_seq WHERE p.batch = ? AND p.flow IS NOT NULL ORDER BY 1, 2, 3`, batch);
}

// —— 又来一行的 ——

// 自己以前配过、这次按新的处理或可能放开的流水，自己用掉的网关单：那次就经这几张配上的；分不出的，对着的都算。
function listOwnKeys(db) {
  const freed = `FROM scratch.prior_flows y CROSS JOIN flows f ON f.id = y.flow AND y.idle = 0 AND ${isOpen('f')} CROSS JOIN links l ON l.link = f.link AND f.link <> ''`;
  db.exec(`INSERT OR IGNORE INTO scratch.own_keys (flow, key) SELECT f.id, l.key ${freed} CROSS JOIN scratch.prior_members m ON m.type = 'flow' AND m.ref = f.id CROSS JOIN ${PAIRS_OF_FLOW} AND ${usesKey('x.identity', 'l.key')}
      WHERE y.matched = 1 ORDER BY 1, 2;
    INSERT OR IGNORE INTO scratch.own_keys (flow, key) SELECT f.id, l.key ${freed} WHERE y.matched = 1 AND NOT EXISTS (SELECT 1 FROM scratch.own_keys k WHERE k.flow = f.id) ORDER BY 1, 2`);
}
// 以前配过的一笔没有网关单、这次来的与它相同的一笔却有的（spec §4.7），可能有的先都记下来：有单号等相同、以前没有网关单的，这一行自己没有不能自动配的原因。以前配过的行也记，它可能只是一笔合并账单里的一行。
function listImplied(db) {
  db.exec(`INSERT INTO scratch.implied_bills (key, side, recon_id, bank_key, cur) SELECT DISTINCT l.key, f.side, f.recon_id, f.bank_key, f.cur
    FROM (SELECT DISTINCT recon_id, bank_key, side, cur FROM scratch.paid WHERE linked = 0 AND recon_id <> '') p
    CROSS JOIN flows f ON f.recon_id = p.recon_id AND f.recon_id <> '' AND f.bank_key = p.bank_key AND f.side = p.side AND f.cur = p.cur AND f.link <> '' AND f.${MATCHING} AND f.bad = '' AND ${isOpen('f')}
    CROSS JOIN links l ON l.link = f.link ORDER BY 1, 2, 3, 4, 5`);
}
// 三种判断：一行流水对着的网关单（judgeRow）、ReconciliationId 等相同的一笔（judgeBill）、没有网关单的一行跟着与它是同一笔的那一笔判（judgeAlike）。哪几组放开了，用掉的网关单、还没有着落的流水就不同，所以先给定 isReleased(那次的一组)：试配时是当时的假定，最后是真正放开的。
function createRepeats(db, batches) {
  const hasPaid = Boolean(db.prepare('SELECT 1 FROM scratch.paid LIMIT 1').get());
  const hasImplied = Boolean(db.prepare('SELECT 1 FROM scratch.implied_bills LIMIT 1').get());
  // 还没有着落的：不在 flow_prior，也不在试配时没有假定放开的组（tried）里。
  const tried = (flow) => `(SELECT t.grp FROM scratch.prior_members m CROSS JOIN scratch.origin_groups t ON t.grp = m.grp WHERE m.type = 'flow' AND m.ref = ${flow}.id) AS tried`;
  const rowOf = db.prepare(`SELECT id, ch, side, cur, amt, fee, recon_id, bank_key, merged, ${isOwn('flows')} AS isOwn FROM flows WHERE id = ?`);
  const linksOf = db.prepare(`SELECT l.key, l.kind, l.order_no AS no, CASE f.side WHEN 'sell' THEN CASE WHEN l.sell_cur = f.cur THEN l.sell_amt END ELSE CASE WHEN l.buy_cur = f.cur THEN l.buy_amt END END AS amt
    FROM flows f CROSS JOIN links l ON l.link = f.link WHERE f.id = ? ORDER BY l.n`);
  const ownOf = db.prepare('SELECT key FROM scratch.own_keys WHERE flow = ?');
  const usersOf = db.prepare(`SELECT p.grp, p.batch, p.biz_id AS bizId, p.recon_id, p.bank_key, p.side, p.cur, p.amt, p.fee, p.merged = 1 AND p.recon_id <> '' AS isPart, p.final_id AS finalId, k.exact FROM scratch.paid_keys k CROSS JOIN scratch.paid p ON p.id = k.paid AND p.side = ? WHERE k.key = ? ORDER BY p.batch, p.biz_id`);
  const impliedOf = db.prepare('SELECT recon_id, bank_key, side, cur FROM scratch.implied_bills WHERE key = ? AND side = ? ORDER BY 1, 2, 3, 4');
  const alikeOf = db.prepare(`SELECT a.grp, a.ch FROM scratch.alikes a CROSS JOIN flows f ON f.id = a.flow AND NOT ${isOwn('f')} WHERE a.flow = ? AND a.linked = 0`);
  const facedOf = db.prepare(`SELECT f.id, f.biz_id AS bizId, ${tried('f')} FROM scratch.alikes a INDEXED BY alikes_grp CROSS JOIN flows f ON f.id = a.flow AND f.link <> '' AND f.bad = '' AND ${isOpen('f')} WHERE a.grp = ? AND a.ch = ? AND a.linked = 1 ORDER BY f.biz_id, f.id`);
  const partsOf = db.prepare(`SELECT amt, fee, ${isOwn('flows')} AS isOwn, ${tried('flows')} FROM flows WHERE recon_id = ? AND recon_id <> '' AND ch = ? AND side = ? AND cur = ? AND bank_key = ? AND merged = 1 AND ${MATCHING} AND ${isOpen('flows')}`);
  const openOf = db.prepare(`SELECT id, biz_id AS bizId, merged, amt, fee, link, bad, ${isOwn('flows')} AS isOwn, ${tried('flows')} FROM flows WHERE recon_id = ? AND recon_id <> '' AND bank_key = ? AND side = ? AND cur = ? AND ${MATCHING} AND ${isOpen('flows')} ORDER BY biz_id, id`);
  const paidOf = db.prepare('SELECT grp, batch, biz_id AS bizId, cur, amt, fee, merged, linked, final_id AS finalId FROM scratch.paid WHERE recon_id = ? AND bank_key = ? AND side = ? AND cur = ? ORDER BY batch, biz_id');
  const nameOf = ({ batch }) => `批次 ${batches[batch].batchNo}`;
  const totalOf = (rows, column = 'amt') => (!rows.length || rows.some(({ amt }) => amt === null) ? null : sumAmounts(rows.map((row) => row[column])));
  // 一笔的发生额、含手续费的金额；有一行手续费认不出的没有后一个。
  const measure = (rows) => { const total = totalOf(rows); return total === null ? [] : [total, ...(rows.some(({ fee }) => fee === '') ? [] : [totalOf(rows, 'fee')])]; };
  // 一笔付的是它对着的哪几张网关单，次序同归笔（bundles.js），金额也只用含手续费的：只对着一张的就是它；几张合计等于它的，都是；恰好一张等于它的，就是那张，几张都等于它的说不准，一张都不算；
  // 一张都不等的分不出，几张都算。rows 各行都能自动配，手续费都认得出。
  const paidGates = (gates, rows) => {
    const total = totalOf(rows, 'fee');
    if (gates.length < 2 || total === totalOf(gates)) return gates;
    const equal = gates.filter(({ amt }) => amt === total);
    if (!equal.length) return gates;
    return equal.length === 1 ? equal : [];
  };
  // 以前配过的已合并的几行（同一个 ReconciliationId 等）分成几笔：同一个批次里配上的是一笔；由人工分给几张单的，合起来是一笔，各自也算一笔。
  const billKeys = ({ batch, finalId }) => [String(batch), JSON.stringify([batch, finalId])];
  const splitBills = (rows) => {
    const bills = new Map();
    for (const row of rows) for (const key of billKeys(row)) { if (!bills.has(key)) bills.set(key, []); bills.get(key).push(row); }
    return bills;
  };

  return function assume(isReleased) {
    const isLeft = ({ tried: grp }) => grp === null || isReleased(grp);
    const cached = (cache, key, load) => { if (!cache.has(key)) { if (cache.size >= CHECK_EVERY) cache.clear(); cache.set(key, load()); } return cache.get(key); };
    const [usages, amounts, oldAmounts, alikes, implied, impliedKeys] = [new Map(), new Map(), new Map(), new Map(), new Map(), new Map()];
    const paidRows = (bill) => paidOf.all(...bill).filter(({ grp }) => !isReleased(grp));

    // ReconciliationId、银行渠道、方向、币种都相同的：以前仍算数的各笔（olds），这次还没有着落的各笔（news），单独一行的各是一笔，已合并的合起来一笔。两头有一头没有的为 null。
    // olds 的 { batch, bizId, name, amt, isBill, linked, rows }：合并账单的分法见 splitBills。
    function readBill(...bill) {
      const paid = hasPaid ? paidRows(bill) : [];
      const rows = paid.length ? openOf.all(...bill).filter(isLeft) : [];
      if (!rows.length) return null;
      const oldOf = (list, isBill) => ({ batch: list[0].batch, bizId: list[0].bizId, name: isBill ? `${listNames(list.map(({ bizId }) => bizId))}（合并账单）` : list[0].bizId, amt: isBill ? totalOf(list) : list[0].amt, isBill, linked: list.some(({ linked }) => linked), rows: list });
      const newOf = (list, isBill) => ({ rows: list, isBill, amt: isBill ? totalOf(list) : list[0].amt, linked: list.some(({ link }) => link !== '') });
      const subs = rows.filter(({ merged }) => merged);
      return { olds: [...paid.filter(({ merged }) => !merged).map((row) => oldOf([row], false)), ...[...splitBills(paid.filter(({ merged }) => merged)).values()].map((list) => oldOf(list, true))],
        news: [...rows.filter(({ merged }) => !merged).map((row) => newOf([row], false)), ...(subs.length ? [newOf(subs, true)] : [])] };
    }
    // 金额 → 以前的各笔，按先后；没有网关单的另记一份。
    function indexOf(list) {
      const [any, bare] = [new Map(), new Map()];
      const put = (map, item) => { if (!map.has(item.amt)) map.set(item.amt, []); map.get(item.amt).push(item); };
      for (const item of list) { if (item.amt === null) continue; put(any, item); if (!item.linked) put(bare, item); }
      return (amt, linked) => (linked ? bare : any).get(amt) || [];
    }
    // 以前的几笔各是多少：`币种 金额` → 最近的那一笔。list 是按先后排好的 [{ batch, name, cur, values }]。
    const amountsOf = (list) => new Map(list.toReversed().flatMap(({ batch, name, cur, values }) => values.map((value) => [`${cur} ${value}`, { batch, name }])));
    // 靠同一笔认出来的：以前的一笔没有网关单，这次来的一笔与它相同、各行都能自动配、对着网关单的，它付的那几张也算以前那一笔用掉。返回 网关单 → [{ via, batch, name, amounts, groups, same }]，
    // via 是这次来的那一笔里对着它的一行；same 是与以前那一笔金额也相同的各行，它们自己照 judgeBill 判，不照这条看。
    const impliedIn = (bill) => cached(implied, JSON.stringify(bill), () => {
      const items = new Map();
      const found = readBill(...bill);
      if (!found) return items;
      const [bareOf, known] = [indexOf(found.olds.filter(({ linked }) => !linked)), new Map()];
      // 金额相同的以前各笔、这次各行，只归拢一次。
      const factsOf = (amt) => cached(known, amt, () => {
        const olds = bareOf(amt, false).sort((left, right) => left.batch - right.batch || (left.bizId < right.bizId ? -1 : left.bizId > right.bizId ? 1 : 0));
        const rows = olds.flatMap((old) => old.rows);
        return olds.length ? { batch: olds[0].batch, name: olds[0].name, amounts: amountsOf(olds.map((old) => ({ ...old, cur: bill[3], values: measure(old.rows) }))), groups: new Set(rows.map(({ grp }) => grp)),
          same: new Set(found.news.filter((item) => item.amt === amt).flatMap((item) => item.rows.map(({ id }) => id))) } : null;
      });
      for (const { rows, amt, linked } of found.news) {
        const facts = linked && amt !== null && !rows.every(({ isOwn }) => isOwn) && !rows.some(({ bad }) => bad !== '') ? factsOf(amt) : null;
        if (!facts) continue;
        // 对着同样几张的各行只看一次。
        const [gates, links] = [new Map(), new Set()];
        for (const { id, bizId, link } of rows) {
          if (link === '' || links.has(link)) continue;
          links.add(link);
          for (const { key, amt: value } of linksOf.all(id)) if (!gates.has(key)) gates.set(key, { key, amt: value, via: bizId });
        }
        for (const { key, via } of paidGates([...gates.values()], rows)) {
          if (!items.has(key)) items.set(key, new Map());
          if (!items.get(key).has(amt)) items.get(key).set(amt, { via, ...facts });
        }
      }
      for (const [key, byAmount] of items) items.set(key, [...byAmount.values()]);
      return items;
    });
    const byBatch = (left, right) => left.batch - right.batch || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    // 一张网关单的一边由哪几笔用掉了，按先后（list）。一行流水只用得着每个批次、每个金额里最近的一笔，各先挑出两笔：它自己所在的（same）至多一笔，不算。几千笔对着同一张时，不用每一行都从头翻。
    const impliedAt = (key, side) => cached(impliedKeys, `${side} ${key}`, () => {
      const list = impliedOf.all(key, side).flatMap((bill) => impliedIn(Object.values(bill)).get(key) || []).sort(byBatch);
      const amounts = Map.groupBy(list.flatMap((item) => [...item.amounts].map(([amount, old]) => ({ amount, old, item }))), ({ amount }) => amount);
      return { list, batches: [...Map.groupBy(list, ({ batch }) => batch).values()].flatMap((items) => items.slice(0, 2)),
        amounts: new Map([...amounts].map(([amount, items]) => [amount, items.sort((left, right) => byBatch(left.old, right.old)).slice(0, 2).map(({ item }) => item)])) };
    });
    const impliedFor = (key, row) => {
      const { batches, amounts } = impliedAt(key, row.side);
      return [...new Set([...batches, ...pieceOf(row).values.flatMap((value) => amounts.get(`${row.cur} ${value}`) || [])])].filter(({ same }) => !same.has(row.id));
    };

    // 用掉一张网关单的以前各行，各是多少（拿来认又来的一行）：单独一行的是它自己的，已合并的是它所在的几笔的合计，单独一行子账单的不算。
    function valuesOf(row) {
      if (!row.isPart) return measure([row]);
      const bill = [row.recon_id, row.bank_key, row.side, row.cur];
      const own = cached(oldAmounts, JSON.stringify(bill), () => new Map([...splitBills(paidRows(bill).filter(({ merged }) => merged))].map(([key, rows]) => [key, measure(rows)])));
      return billKeys(row).flatMap((key) => own.get(key));
    }
    // 一张网关单的一边由以前哪几笔用掉了，[{ batch, name, via, amounts }]：就对着它的各行合成一项，batch、name 是最近的一行；靠同一笔认出来的一笔一项（只留用得着的，见 impliedAt）。onlyExact：只看就经这张配上的。
    function usageOf(key, row, onlyExact) {
      const own = cached(usages, `${row.side} ${onlyExact} ${key}`, () => {
        const users = usersOf.all(row.side, key).filter(({ grp, exact }) => (exact || !onlyExact) && !isReleased(grp)).map((user) => ({ batch: user.batch, name: user.bizId, cur: user.cur, values: valuesOf(user) }));
        return users.length ? [{ batch: users[0].batch, name: users[0].name, via: '', amounts: amountsOf(users) }] : [];
      });
      return onlyExact || !hasImplied ? own : [...own, ...impliedFor(key, row)];
    }
    // 这一笔的金额，与各行是不是全都以前配过；已合并的，还没有着落的各行合起来算。
    function pieceOf(row) {
      if (!row.merged || row.recon_id === '') return { values: measure([row]), isOwn: Boolean(row.isOwn) };
      const bill = [row.recon_id, row.ch, row.side, row.cur, row.bank_key];
      return cached(amounts, JSON.stringify(bill), () => { const rows = partsOf.all(...bill).filter(isLeft); return { values: measure(rows), isOwn: rows.every(({ isOwn }) => isOwn) }; });
    }
    // 一行流水对着的网关单里，有同一边被以前别的流水用掉的：都用掉了的，可能重复；还有没用掉的，但金额只与用掉的那张、或用掉它的那几行相同的也是。
    // 其余的是另一笔（同一单号有内容不同的几张单，各有各的流水），去掉用掉的那几张（used），照常配剩下的。自己以前配过的（合并账单要各行都是）只去掉别的流水用掉的，还有剩的就照常配：
    // 自己以前也用着的，别的流水就经这张配上的才去掉，否则一张调拨单会配给两张平盘单；一张都不剩的不能退成只比一边，会把另一边的差额盖住。没有用掉的为 null。by 是由谁用掉的。
    function judgeRow(id) {
      if (!hasPaid) return null;
      const row = rowOf.get(id);
      const own = new Set(row.isOwn ? ownOf.all(id).map(({ key }) => key) : []);
      const links = linksOf.all(id).map((link) => ({ ...link, usage: usageOf(link.key, row, own.has(link.key)) }));
      const [used, rest] = [links.filter(({ usage }) => usage.length), links.filter(({ usage }) => !usage.length)];
      if (!used.length) return null;
      const { values, isOwn } = rest.length ? pieceOf(row) : { values: [], isOwn: false };
      // 与网关单比，先用含手续费的，对着的几张一张都不等才用发生额；与用掉它们的以前各笔比（paidAs），两种都看。
      const value = values.toReversed().find((item) => links.some(({ amt }) => amt === item));
      const isSame = ({ amt }) => value !== undefined && amt === value;
      // 据以判成重复的以前各笔：一张都不剩的，用掉它们的都是；还有剩的看金额，用掉金额相同那一张的，与自己金额相同的。
      const users = used.flatMap(({ usage }) => usage);
      const paidAs = ({ via, amounts }) => values.flatMap((value) => { const same = amounts.get(`${row.cur} ${value}`); return same ? [{ ...same, via }] : []; });
      const bases = !rest.length ? users : isOwn || rest.some(isSame) ? [] : used.flatMap((link) => (isSame(link) ? link.usage : link.usage.flatMap(paidAs)));
      const batches = [...new Set(users.filter((user) => user.via !== '').map((user) => user.batch))];
      const [{ batch, name, via }] = (bases.length ? bases : users).sort(byBatch);
      const by = `${nameOf({ batch })} 的银行流水 ${name}${used.length > 1 ? ' 等' : ''}${via ? `，它与流水 ${via} 是同一笔` : ''}`;
      const usedNote = row.isOwn ? `流水对着的${listNames(used.map(({ kind, no }) => `${GATEWAY_LABELS[kind]} ${no}`))} 以前已经由别的流水用掉（${by}）` : '';
      if (!bases.length) return { mark: null, used: used.map(({ key }) => key), note: row.isOwn ? `；${usedNote}，这次不再算` : '', batches };
      const note = row.isOwn ? `${usedNote}，可能重复` : `${nameOf({ batch })} 里已经配过银行流水 ${name}，${via ? `它与流水 ${via} 是同一笔，${via} 与这一行` : '两行'}是同一张网关单的同一边，可能重复`;
      return { mark: { reason: REASON.REPEAT, note, batch }, by, used: [], note: '', batches };
    }
    // 一行流水对着的（只看 keys 里的，null 是全部）网关单由以前的哪几组用掉了。
    function usersAt(id, keys) {
      const row = rowOf.get(id);
      const own = new Set(row.isOwn ? ownOf.all(id).map(({ key }) => key) : []);
      return linksOf.all(id).filter(({ key }) => keys === null || keys.includes(key)).flatMap(({ key }) => {
        const isMine = own.has(key);
        return [...usersOf.all(row.side, key).filter(({ exact }) => exact || !isMine).map(({ grp }) => grp), ...(isMine || !hasImplied ? [] : impliedAt(key, row.side).list.flatMap(({ same, groups }) => (same.has(row.id) ? [] : [...groups])))];
      });
    }
    return {
      judgeRow, usersAt,
      // 没有网关单、从来没有配过的一行，在同一个换汇渠道里与有网关单的一笔算同一笔（load.js 的 alikes），那一笔对着的网关单以前用掉了、判成又来一行的：它也是。rows 是那一笔里判成又来一行的各行。
      judgeAlike(id) {
        const at = hasPaid ? alikeOf.get(id) : undefined;
        if (!at) return null;
        const rows = cached(alikes, `${at.grp} ${at.ch}`, () => facedOf.all(at.grp, at.ch).filter(isLeft).map((row) => ({ ...row, found: judgeRow(row.id) })).filter(({ found }) => found && found.mark));
        if (!rows.length) return null;
        const [{ bizId, found }] = rows;
        return { rows, mark: { reason: REASON.REPEAT, note: `与流水 ${bizId} 是同一笔，${bizId} 对着的网关单以前已经由别的流水用掉（${found.by}），可能重复`, batch: found.mark.batch } };
      },
      // ReconciliationId、银行渠道、方向、币种都相同的，再看发生额；合并账单按整笔的合计比。两边都有网关单的不看这个：有没有共同的网关单已经说明是不是同一笔。
      // 两头都是已合并的，单号等相同就是同一笔合并账单：合计相同的又来一遍，不同的是又多出、或缺了几行，凑不成完整的一笔。返回 [{ id, reason, note, batch, bases }]：bases 是据以这样判的以前各笔，分成几份，每份 [{ groups }]。
      judgeBill(...bill) {
        const found = readBill(...bill);
        if (!found) return [];
        const [singles, bills] = [found.olds.filter(({ isBill }) => !isBill), found.olds.filter(({ isBill }) => isBill)].map((list) => list.map((old) => ({ ...old, groups: old.rows.map(({ grp }) => grp) })));
        const [singlesOf, billsOf] = [indexOf(singles), indexOf(bills)];
        const marks = [];
        const mark = (list, reason, { batch }, note, bases) => { for (const { id } of list) marks.push({ id, reason, note, batch, bases }); };
        for (const { rows, isBill, amt, linked } of found.news) {
          if (rows.every((row) => row.isOwn)) continue; // 自己以前配过、这次按新的处理的，不是又来的一笔；合并账单里有一行是第一次来的，就按没有着落的全部行合计来看
          const bases = [singlesOf(amt, linked), billsOf(amt, linked && !isBill)];
          const [[single], [old]] = bases;
          if (old && (isBill || !single)) mark(rows, REASON.REPEAT, old, `${nameOf(old)} 里已经配过银行流水 ${old.name}，它的 ReconciliationId、方向、币种、发生额合计都相同，可能重复`, bases);
          else if (single) mark(rows, REASON.REPEAT, single, `${nameOf(single)} 里已经配过银行流水 ${single.name}，${isBill ? '它的 ReconciliationId、方向、币种、发生额与这笔合并账单的合计' : '两行的 ReconciliationId、方向、币种、发生额'}都相同，可能重复`, bases);
          else if (isBill && bills.length) mark(rows, REASON.MERGED, bills[0], `同一笔合并账单的 ${listNames(bills[0].rows.map(({ bizId }) => bizId))} 在${nameOf(bills[0])} 里已经配过，这次来的几行合计 ${amt ?? '算不出'}，与那次的 ${bills[0].amt ?? '（算不出）'} 不同`, [bills]);
        }
        return marks;
      }
    };
  };
}
// 定下放开哪几组以后，把又来一行的、去掉了哪几张网关单写下来。先看网关单，再看单号，最后看没有网关单、要跟着别的一笔判的。自己以前配过的，「以前配过」的说明（row_notes）后面接着写去掉了哪几张。
function markRepeats(db, { judgeRow, judgeBill, judgeAlike, checkCancel }) {
  const insertRepeat = db.prepare('INSERT OR IGNORE INTO scratch.repeats (flow, reason, note, batch) VALUES (?, ?, ?, ?)');
  const insertUsed = db.prepare('INSERT INTO scratch.used_links (flow, key) VALUES (?, ?)');
  const insertBatch = db.prepare('INSERT OR IGNORE INTO scratch.implied_batches (batch) VALUES (?)');
  const addNote = db.prepare("UPDATE scratch.row_notes SET note = note || ? WHERE type = 'flow' AND ref = ?");
  const mark = (id, { reason, note, batch }) => insertRepeat.run(id, reason, note, batch);
  let count = 0;
  const step = () => { count += 1; if (count % CHECK_EVERY === 0) checkCancel(); };
  for (const { id } of db.prepare(`SELECT DISTINCT f.id FROM (SELECT k.key, p.side FROM scratch.paid_keys k CROSS JOIN scratch.paid p ON p.id = k.paid UNION SELECT key, side FROM scratch.implied_bills) u CROSS JOIN links l ON l.key = u.key
    CROSS JOIN flows f ON f.link = l.link AND f.link <> '' AND f.side = u.side AND f.${MATCHING} AND ${isOpen('f')} ORDER BY f.id`).iterate()) {
    step();
    const found = judgeRow(id);
    if (!found) continue;
    if (found.mark) mark(id, found.mark); else for (const key of found.used) insertUsed.run(id, key);
    if (found.note) addNote.run(found.note, id);
    for (const batch of found.batches) insertBatch.run(batch);
  }
  for (const { recon_id: reconId, bank_key: bankKey, side, cur } of db.prepare(`SELECT recon_id, bank_key, side, cur FROM scratch.wanted_bills b
    WHERE EXISTS (SELECT 1 FROM scratch.paid p WHERE p.recon_id = b.recon_id AND p.bank_key = b.bank_key AND p.side = b.side AND p.cur = b.cur) ORDER BY recon_id, bank_key, side, cur`).iterate()) {
    step();
    for (const item of judgeBill(reconId, bankKey, side, cur)) mark(item.id, item);
  }
  for (const { id } of db.prepare(`SELECT a.flow AS id FROM scratch.alikes a CROSS JOIN flows f ON f.id = a.flow AND ${isOpen('f')} WHERE a.linked = 0 ORDER BY a.grp, a.ch, a.flow`).iterate()) {
    step();
    const found = judgeAlike(id);
    if (found) mark(id, found.mark);
  }
  db.exec(`UPDATE flows SET bad = x.reason, bad_note = x.note FROM scratch.repeats x WHERE flows.id = x.flow AND flows.bad = ''`);
}

// —— 点名以前的平盘单 ——

// readPaid 读完以后写一次。
function listNamesakes(db) {
  db.exec(`INSERT OR IGNORE INTO scratch.namesakes (no, biz_id) SELECT order_no, biz_id FROM orders WHERE order_no <> '' AND (order_no IN (SELECT name FROM scratch.prior_members WHERE type = 'order' AND ref IS NULL)
    OR order_no IN (SELECT order_no FROM scratch.paid_orders) OR order_no IN (SELECT order_no FROM scratch.team_orders))`);
}
function createNamer(db) {
  const hasOther = db.prepare('SELECT 1 FROM scratch.namesakes WHERE no = ? AND biz_id <> ? LIMIT 1');
  return (name, bizId) => (bizId !== '' && hasOther.get(name, bizId) ? `${name}（BizId ${bizId}）` : name);
}

// —— 调拨单的另一边 ——

// 调拨单 key 的 side 这一边只能配给哪张平盘单：另一边以前配过、没有放开的，恰好配给一张、这次还在这个渠道参与匹配的，就是它。{ seq, note, groups }，seq 为 null 是那张不能配，groups 是另一边由哪几组占着；没有限制的为 null。
// 几张按那几个批次里的行算：同一批次里 BizId 相同的两行是两张，不同批次里 BizId 相同的是同一张。那次 BizId 就重复的，业务订单号也要与这次的相同。
function createBinder(db, batches) {
  const usersOf = db.prepare('SELECT p.id, p.grp, p.team, p.batch, k.exact FROM scratch.paid_keys k CROSS JOIN scratch.paid p ON p.id = k.paid AND p.side = ? WHERE k.key = ? ORDER BY p.batch, p.biz_id');
  const columns = 'old_seq AS oldSeq, order_biz AS bizId, order_no AS no, repeated';
  const ordersOf = db.prepare(`SELECT ${columns} FROM scratch.paid_orders WHERE paid = ? AND key = ?`);
  const teamOf = db.prepare(`SELECT ${columns} FROM scratch.team_orders WHERE team = ?`);
  const orderOf = db.prepare(`SELECT seq, order_no AS no FROM orders WHERE biz_id = ? AND ${MATCHING} AND ch = ? AND bad <> '${REASON.BIZ_ID}'`);
  const nameOf = createNamer(db);
  const placeOf = db.prepare(`SELECT o.ch, c.name, o.${MATCHING} AS isMatching FROM orders o CROSS JOIN channels c ON c.id = o.ch WHERE o.biz_id = ? ORDER BY isMatching DESC, o.ch = ? DESC LIMIT 1`);
  const problemOf = (count, bizId, found, ch) => {
    if (count > 1) return '，不止一张，分不出该配给哪张';
    if (bizId === '') return '，它的 BizId 为空，认不准是哪一行';
    if (found.length) return '，那次有几张 BizId 相同的，它的业务订单号与这次的不同，认不准是不是同一张';
    const place = placeOf.get(bizId, ch);
    if (!place) return '，这次不在';
    if (!place.isMatching) return '，这次不参与匹配';
    return place.ch !== ch ? `，它这次在别的换汇渠道（${place.name}）` : '，它的 BizId 重复，认不准是哪一行';
  };
  return (ch, key, side, isReleased) => {
    const all = usersOf.all(otherSide(side), key).filter(({ grp }) => !isReleased(grp));
    const users = all.some(({ exact }) => exact) ? all.filter(({ exact }) => exact) : all;
    const rows = new Map(); // 批次与那次的行号 → 那次的平盘单
    const teams = new Set();
    for (const { id, team, batch } of users) {
      if (teams.has(team)) continue;
      if (team !== null) teams.add(team);
      for (const row of team === null ? ordersOf.all(id, key) : teamOf.all(team)) rows.set(`${batch} ${row.oldSeq}`, { ...row, batch });
    }
    if (!rows.size) return null;
    // 一个 BizId 有几张，看它最多的那个批次（同样多的取最近的）。
    const alike = Map.groupBy(rows.values(), ({ bizId }) => bizId);
    const list = [...alike.values()].flatMap((same) => [...Map.groupBy(same, ({ batch }) => batch).values()].sort((left, right) => right.length - left.length || left[0].batch - right[0].batch)[0])
      .map(({ no, bizId, batch }) => ({ no: no || bizId, bizId, batch })).sort((left, right) => (left.no < right.no ? -1 : left.no > right.no ? 1 : left.batch - right.batch));
    const [[bizId, same]] = alike;
    const found = list.length === 1 && bizId !== '' ? orderOf.all(bizId, ch) : [];
    const isSure = found.length === 1 && same.every(({ repeated, no }) => !repeated || (no !== '' && no === found[0].no));
    const where = [...Map.groupBy(list, ({ batch }) => batch)].map(([batch, items]) => `在批次 ${batches[batch].batchNo} 里已经配给平盘单 ${listNames(items.map((item) => (isSure || list.length > 1 ? item.no : nameOf(item.no, item.bizId))))}`).join('，');
    return { seq: isSure ? found[0].seq : null, groups: users.map(({ grp }) => grp), note: `调拨单 ${key.slice(TRANSFER.length)} 的${SIDE_LABELS[otherSide(side)]}${where}${isSure ? '' : problemOf(list.length, bizId, found, ch)}` };
  };
}
// 还没有着落的流水用得到的，都记下来。
function writeBounds(db, { bind, isReleased, checkCancel }) {
  const insert = db.prepare('INSERT INTO scratch.bounds (ch, key, side, seq, note) VALUES (?, ?, ?, ?, ?)');
  let count = 0;
  for (const { ch, key, side } of db.prepare(`SELECT w.ch, w.key, w.side FROM scratch.wanted_links w WHERE w.key LIKE '${TRANSFER}%' AND EXISTS (SELECT 1 FROM scratch.paid_keys k CROSS JOIN scratch.paid p ON p.id = k.paid AND p.side <> w.side WHERE k.key = w.key)
    ORDER BY w.key, w.side, w.ch`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const found = bind(ch, key, side, isReleased);
    if (found) insert.run(ch, key, side, found.seq, found.note);
  }
}

// 判重复、去掉用掉的网关单、定另一边时用到了哪些批次：同一边用掉了还没有着落的流水对着的网关单的、是同一张调拨单另一边的，判出重复的，靠同一笔认出网关单已经用掉的，还有盖住了更早一次配对的。
const USED_BATCHES = `SELECT DISTINCT p.batch FROM scratch.wanted_links w CROSS JOIN scratch.paid_keys k ON k.key = w.key CROSS JOIN scratch.paid p ON p.id = k.paid AND (p.side = w.side OR k.key LIKE '${TRANSFER}%')
  UNION SELECT batch FROM scratch.repeats UNION SELECT batch FROM scratch.implied_batches UNION SELECT batch FROM scratch.hidden`;

module.exports = { SCRATCH_DDL, PRIOR_STATE, IS_SETTLED, FLOW_SETTLED, USED_BATCHES, orderTeam, flowTeam, sameTeam, renewIdentities, listWanted, listPresent, readPaid, listOwnKeys, listImplied, listNamesakes, createNamer, createRepeats, markRepeats, createBinder, writeBounds };
