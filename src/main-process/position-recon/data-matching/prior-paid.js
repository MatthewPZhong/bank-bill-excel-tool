'use strict';

// 平盘对账数据匹配·以前配过、现在仍算数的流水（在后台线程运行，🔴 资金口径，spec §4.7、techdoc §5.6）：每行流水只看它最近一次有结论的批次，
// 那次用掉了哪几张网关单、配给了哪张平盘单。拿来认出又来一行的（可能重复）、去掉已经被别的流水用掉的网关单、定下调拨单的另一边只能配给哪张平盘单。
// 这次在场的按这次的网关单、金额算；不在的按那个批次里的算。它那一组这次按新的处理（币种、金额等变了）的不算配过；因原主对账ID 放开的仍算。
const { SIDE_LABELS, otherSide, HIT, KIND, REASON } = require('../../../backend/position-recon/data-matching/definitions');
const { listNames } = require('../../../backend/position-recon/data-matching/reasons');
const { sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { groupRows } = require('../fund-nature/scan');

const CHECK_EVERY = 2000;
const TRANSFER = 'transfer:';
// 以前的一组（prior_groups.state），见 prior.js。
const PRIOR_STATE = Object.freeze({ CARRY: 'carry', CLOSED: 'closed', CHANGED: 'changed', ORIGIN: 'origin' });

// renewed：重算过的标识（prior_pairs.identity）。wanted_links、wanted_bills：这次还没有着落的流水对着的网关单、它们的 ReconciliationId 等（只找与它们有关的，免得把以前的流水都抄出来）。
// paid：以前配过、现在仍算数的流水。flow 这次的行（不在的为 NULL）；grp 那次的一组；team 人工归在一起的一组；linked 有没有网关单。
// paid_keys：它用掉的网关单；exact 1 是就经这张配上的，0 是分不出哪张、对着的都算。paid_orders：它经调拨单配给了哪几张平盘单；人工归在一起的在 team_orders，整组的都算。
// hidden：以前配过、后来的批次里另有结论的流水，batch 是那个后来的批次。own_keys：自己以前配过的流水（这次放出来重配）自己用掉的。
// used_keys：每张网关单的一边最近是哪一行用掉的；used_amounts：用掉它的各行的金额（子账单要合起来看的不记）。
// repeats：不再配的（可能重复，或同一笔合并账单的其他行以前配过），batch 是以前配过的那个批次；used_links：这一行对着的网关单里，以前已经被同一边的别的流水用掉的，归笔时不再算。
// bounds：调拨单的这一边只能配给哪张平盘单（seq 为 NULL：那张这次不在，或分不出是哪张）。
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
  CREATE TABLE scratch.paid_orders (paid INTEGER NOT NULL, key TEXT NOT NULL, order_biz TEXT NOT NULL, order_no TEXT NOT NULL, PRIMARY KEY (paid, key, order_biz, order_no)) WITHOUT ROWID;
  CREATE TABLE scratch.paid_teams (id INTEGER PRIMARY KEY, batch INTEGER NOT NULL, old_ch INTEGER NOT NULL, final_id TEXT NOT NULL, side TEXT NOT NULL, UNIQUE (batch, old_ch, final_id, side));
  CREATE TABLE scratch.team_orders (team INTEGER NOT NULL, order_biz TEXT NOT NULL, order_no TEXT NOT NULL, PRIMARY KEY (team, order_biz, order_no)) WITHOUT ROWID;
  CREATE TABLE scratch.hidden (biz_id TEXT PRIMARY KEY, batch INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE scratch.own_keys (flow INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY (flow, key)) WITHOUT ROWID;
  CREATE TABLE scratch.used_keys (key TEXT NOT NULL, side TEXT NOT NULL, batch INTEGER NOT NULL, biz_id TEXT NOT NULL, PRIMARY KEY (key, side)) WITHOUT ROWID;
  CREATE TABLE scratch.used_amounts (key TEXT NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, PRIMARY KEY (key, side, cur, amt)) WITHOUT ROWID;
  CREATE TABLE scratch.repeats (flow INTEGER PRIMARY KEY, reason TEXT NOT NULL, note TEXT NOT NULL, batch INTEGER NOT NULL);
  CREATE TABLE scratch.used_links (flow INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY (flow, key)) WITHOUT ROWID;
  CREATE TABLE scratch.bounds (ch INTEGER NOT NULL, key TEXT NOT NULL, side TEXT NOT NULL, seq INTEGER, note TEXT NOT NULL, PRIMARY KEY (ch, key, side)) WITHOUT ROWID;`;

const MATCHING = `kind = '${KIND.MATCHING}'`;
const KEPT = `('${PRIOR_STATE.CARRY}', '${PRIOR_STATE.CLOSED}')`;
// 挂接在 old 上的批次里，没有配上的一行算不算有结论：因为更早的批次已配才没有配的不算，接着往更早的批次找。
const IS_SETTLED = `g.active = 1 AND g.held = 0 AND g.reason <> '${REASON.PRIOR}'`;
const FLOW_SETTLED = `(q.final_id <> '' OR EXISTS (SELECT 1 FROM old.flow_gaps g WHERE g.flow = q.id AND ${IS_SETTLED}))`;
// 还没有着落的：没有沿用，也没有因为以前配过而不再配。
const isOpen = (flow) => `NOT EXISTS (SELECT 1 FROM scratch.flow_prior x WHERE x.flow = ${flow}.id)`;
// 自己以前配过、这次放出来重配的，不是又来的一行。
const isOwn = (flow) => `EXISTS (SELECT 1 FROM scratch.prior_flows y WHERE y.flow = ${flow}.id AND y.matched = 1)`;
// 标识 identity 用掉了网关单 key（种类 kind、单号 no）：就是这一张，或是几张单按合计配的、里面有它（标识是「种类:单号+单号」）。
const isUsing = (identity, { key, kind, no }) => `(${identity} = ${key} OR (substr(${identity}, 1, length(${kind}) + 1) = ${kind} || ':' AND instr('+' || substr(${identity}, length(${kind}) + 2) || '+', '+' || ${no} || '+') > 0))`;
const LINK = { key: 'l.key', kind: 'l.kind', no: 'l.order_no' };
const TRANSFER_KEY = { key: 'k.key', kind: "'transfer'", no: `substr(k.key, ${TRANSFER.length + 1})` };

// —— 标识 ——

// 流水对着的网关单与那次不同了（第②步后来认出、或更正了）：那次记下的标识照这次的重算。自动配的一张平盘单一个标识：各行还都对着它（按合计的，对着其中的，而且每张都有流水对着）的不变；
// 否则这一组只有一张平盘单、各行共同对着的恰好一张时改成那一张，别的情形写空。人工归在一起的逐行算。只看这次在场的行，一行都不在的照旧。
function renewIdentities(db) {
  const linksOf = db.prepare('SELECT l.key, l.kind, l.order_no AS no FROM flows f CROSS JOIN links l ON l.link = f.link WHERE f.id = ? ORDER BY l.n');
  const rowsOf = db.prepare(`SELECT x.old_seq, x.old_flow, x.identity, m.ref, COALESCE(p.relinked, 0) AS relinked FROM scratch.prior_pairs x CROSS JOIN scratch.prior_members m ON m.grp = x.grp AND m.type = 'flow' AND m.old_ref = x.old_flow
    LEFT JOIN scratch.prior_flows p ON p.flow = m.ref WHERE x.grp = ? ORDER BY x.old_seq, x.old_flow`);
  const insert = db.prepare('INSERT INTO scratch.renewed (grp, old_seq, old_flow, identity) VALUES (?, ?, ?, ?)');
  const isStill = (identity, links) => {
    if (links.every((list) => list.some(({ key }) => key === identity))) return true;
    const at = identity.indexOf(':');
    const [kind, nos] = [identity.slice(0, at), identity.slice(at + 1).split('+')];
    const isPart = (link) => link.kind === kind && nos.includes(link.no);
    return nos.length > 1 && links.every((list) => list.some(isPart)) && nos.every((no) => links.some((list) => list.some((link) => link.kind === kind && link.no === no)));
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
  if (!count) return;
  db.exec(`UPDATE scratch.prior_pairs SET identity = r.identity FROM scratch.renewed r WHERE r.grp = prior_pairs.grp AND r.old_seq = prior_pairs.old_seq AND r.old_flow = prior_pairs.old_flow`);
  clearClashes(db);
}
// 一张调拨单只对着一张平盘单。重算出来的与没有重算的撞上了，听没有重算的；几组都是重算出来的，听最近的批次；还分不出的都写空。
function clearClashes(db) {
  const isNew = 'EXISTS (SELECT 1 FROM scratch.renewed r WHERE r.grp = x.grp AND r.old_seq = x.old_seq AND r.old_flow = x.old_flow)';
  const carried = `scratch.prior_groups g ON g.grp = x.grp AND g.manual = 0 AND g.state = '${PRIOR_STATE.CARRY}'`;
  const found = db.prepare(`SELECT DISTINCT g.ch, x.identity FROM scratch.renewed r CROSS JOIN scratch.prior_pairs x ON x.grp = r.grp AND x.old_seq = r.old_seq AND x.old_flow = r.old_flow CROSS JOIN ${carried} WHERE x.identity LIKE '${TRANSFER}%' ORDER BY 1, 2`).all();
  if (!found.length) return;
  db.exec('CREATE INDEX scratch.prior_pairs_identity ON prior_pairs (identity)');
  const holdersOf = db.prepare(`SELECT DISTINCT x.grp, x.old_seq, m.ref, g.batch, ${isNew} AS isNew FROM scratch.prior_pairs x CROSS JOIN ${carried} AND g.ch = ? CROSS JOIN scratch.prior_members m ON m.grp = x.grp AND m.type = 'order' AND m.old_ref = x.old_seq WHERE x.identity = ?`);
  const clear = db.prepare("UPDATE scratch.prior_pairs SET identity = '' WHERE grp = ? AND old_seq = ?");
  for (const { ch, identity } of found) {
    const holders = holdersOf.all(ch, identity);
    const [olds, news] = [holders.filter((item) => !item.isNew), holders.filter((item) => item.isNew)];
    const latest = Math.min(...news.map(({ batch }) => batch));
    const kept = new Set((olds.length ? olds : news.filter(({ batch }) => batch === latest)).map(({ ref }) => ref));
    for (const { grp, old_seq: oldSeq, ref } of news) if (kept.size > 1 || !kept.has(ref)) clear.run(grp, oldSeq);
  }
}

// —— 以前配过的 ——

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
      CROSS JOIN scratch.prior_pairs x ON x.grp = m.grp AND x.old_flow = m.old_ref AND ${isUsing('x.identity', LINK)} ORDER BY 1, 2;
    INSERT OR IGNORE INTO scratch.paid_keys (paid, key, exact) SELECT p.id, l.key, 0 ${joined} WHERE NOT EXISTS (SELECT 1 FROM scratch.paid_keys k WHERE k.paid = p.id) ORDER BY 1, 2`);
}
// 逐个批次、从旧到新（挂接在 old 上）：这次不在的流水，后来的批次里另有结论的，更早的那一次就不算了。
function readPaid(db, batch) {
  const run = (sql, ...values) => db.prepare(sql).run(...values);
  const here = `SELECT 1 FROM flows n WHERE n.biz_id = q.biz_id AND n.${MATCHING}`;
  const isChanged = `SELECT 1 FROM scratch.prior_groups g WHERE g.batch = ? AND g.old_ch = q.ch AND g.final_id = q.final_id AND g.side = q.side AND g.state = '${PRIOR_STATE.CHANGED}'`;
  run(`INSERT OR REPLACE INTO scratch.hidden (biz_id, batch) SELECT x.biz_id, ? FROM (SELECT biz_id FROM scratch.paid WHERE flow IS NULL UNION SELECT biz_id FROM scratch.hidden) x
    WHERE EXISTS (SELECT 1 FROM old.flows q WHERE q.biz_id = x.biz_id AND q.${MATCHING} AND ${FLOW_SETTLED})`, batch);
  for (const table of ['paid_keys', 'paid_orders']) run(`DELETE FROM scratch.${table} WHERE paid IN (SELECT p.id FROM scratch.hidden h CROSS JOIN scratch.paid p ON p.biz_id = h.biz_id WHERE h.batch = ?)`, batch);
  run('DELETE FROM scratch.paid WHERE biz_id IN (SELECT biz_id FROM scratch.hidden WHERE batch = ?)', batch);
  run(`INSERT INTO scratch.paid (biz_id, batch, ${PAID_COLUMNS}) SELECT q.biz_id, ?, ${paidValues('q.final_id')} FROM (${related('old')}) x CROSS JOIN old.flows q ON q.id = x.id
    WHERE q.${MATCHING} AND q.final_id <> '' AND q.side <> '' AND NOT EXISTS (${here}) AND NOT EXISTS (${isChanged}) ORDER BY q.biz_id`, batch, batch);
  run('DELETE FROM scratch.hidden WHERE biz_id IN (SELECT biz_id FROM scratch.paid WHERE batch = ? AND flow IS NULL)', batch);

  const inOld = `FROM scratch.paid p CROSS JOIN old.flows q ON q.biz_id = p.biz_id AND q.${MATCHING}`;
  const withLinks = `${inOld} CROSS JOIN old.links l ON l.link = q.link AND q.link <> '' WHERE p.batch = ? AND p.flow IS NULL`;
  run(`INSERT OR IGNORE INTO scratch.paid_keys (paid, key, exact) SELECT p.id, l.key, 1 ${withLinks} AND EXISTS (SELECT 1 FROM old.pairs x WHERE x.flow = q.id AND x.active = 1 AND ${isUsing('x.identity', LINK)}) ORDER BY 1, 2`, batch);
  run(`INSERT OR IGNORE INTO scratch.paid_keys (paid, key, exact) SELECT p.id, l.key, 0 ${withLinks} AND NOT EXISTS (SELECT 1 FROM scratch.paid_keys k WHERE k.paid = p.id) ORDER BY 1, 2`, batch);

  // 配给了哪几张平盘单：只有调拨单要看，两边只能配同一张。
  const byTransfer = `scratch.paid_keys k ON k.paid = p.id AND k.key LIKE '${TRANSFER}%'`;
  const isPaidBy = `x.hit <> '${HIT.MANUAL}' AND (k.exact = 0 OR ${isUsing('x.identity', TRANSFER_KEY)})`;
  run(`INSERT OR IGNORE INTO scratch.paid_teams (batch, old_ch, final_id, side) SELECT DISTINCT p.batch, q.ch, q.final_id, q.side ${inOld} CROSS JOIN ${byTransfer}
    WHERE p.batch = ? AND EXISTS (SELECT 1 FROM old.pairs x WHERE x.flow = q.id AND x.active = 1 AND x.hit = '${HIT.MANUAL}') ORDER BY 2, 3, 4`, batch);
  run(`UPDATE scratch.paid SET team = (SELECT t.id FROM old.flows q CROSS JOIN scratch.paid_teams t ON t.batch = paid.batch AND t.old_ch = q.ch AND t.final_id = q.final_id AND t.side = q.side WHERE q.biz_id = paid.biz_id AND q.${MATCHING}) WHERE batch = ?`, batch);
  run(`INSERT OR IGNORE INTO scratch.team_orders (team, order_biz, order_no) SELECT t.id, o.biz_id, o.order_no FROM scratch.paid_teams t CROSS JOIN old.orders o ON o.ch = t.old_ch AND o.final_id = t.final_id AND o.final_id <> ''
    WHERE t.batch = ? AND EXISTS (SELECT 1 FROM old.pairs x WHERE x.oseq = o.seq AND x.side = t.side AND x.active = 1) ORDER BY 1, 2, 3`, batch);
  run(`INSERT OR IGNORE INTO scratch.paid_orders (paid, key, order_biz, order_no) SELECT p.id, k.key, o.biz_id, o.order_no ${inOld} CROSS JOIN ${byTransfer}
    CROSS JOIN old.pairs x ON x.flow = q.id AND x.active = 1 AND ${isPaidBy} CROSS JOIN old.orders o ON o.seq = x.oseq WHERE p.batch = ? AND p.flow IS NULL ORDER BY 1, 2, 3, 4`, batch);
  run(`INSERT OR IGNORE INTO scratch.paid_orders (paid, key, order_biz, order_no) SELECT p.id, k.key, o.biz_id, o.order_no FROM scratch.paid p CROSS JOIN ${byTransfer} CROSS JOIN scratch.prior_members m ON m.type = 'flow' AND m.ref = p.flow
    CROSS JOIN scratch.prior_pairs x ON x.grp = m.grp AND x.old_flow = m.old_ref AND ${isPaidBy} CROSS JOIN old.orders o ON o.seq = x.old_seq WHERE p.batch = ? AND p.flow IS NOT NULL ORDER BY 1, 2, 3, 4`, batch);
}

// —— 又来一行的 ——

// 对着的网关单都已经被同一边的别的流水用掉了的，可能重复；还有没用掉的，但金额只与用掉的那张、或用掉它的那几行相同的也是。
// 其余的是另一笔（同一单号有内容不同的几张单，各有各的流水），去掉用掉的那几张，照常配剩下的。自己以前配过的不判重复，只去掉别的流水用掉的。
function markRepeats(db, { batches, checkCancel }) {
  const joined = 'FROM scratch.paid_keys k CROSS JOIN scratch.paid p ON p.id = k.paid';
  const freed = `FROM scratch.prior_flows y CROSS JOIN flows f ON f.id = y.flow AND ${isOpen('f')} CROSS JOIN links l ON l.link = f.link AND f.link <> ''`;
  db.exec(`INSERT INTO scratch.used_keys (key, side, batch, biz_id) SELECT key, side, batch, biz_id FROM (SELECT k.key, p.side, p.batch, p.biz_id, ROW_NUMBER() OVER (PARTITION BY k.key, p.side ORDER BY p.batch, p.biz_id) AS n ${joined}) WHERE n = 1 ORDER BY 1, 2;
    INSERT INTO scratch.used_amounts (key, side, cur, amt) SELECT key, side, cur, amt FROM (${['amt', 'fee'].map((column) => `SELECT k.key, p.side, p.cur, p.${column} AS amt ${joined} WHERE NOT (p.merged = 1 AND p.recon_id <> '')`).join(' UNION ')}) WHERE amt <> '' ORDER BY 1, 2, 3, 4;
    INSERT OR IGNORE INTO scratch.own_keys (flow, key) SELECT f.id, l.key ${freed} CROSS JOIN scratch.prior_members m ON m.type = 'flow' AND m.ref = f.id CROSS JOIN scratch.prior_pairs x ON x.grp = m.grp AND x.old_flow = m.old_ref AND ${isUsing('x.identity', LINK)}
      WHERE y.matched = 1 ORDER BY 1, 2;
    INSERT OR IGNORE INTO scratch.own_keys (flow, key) SELECT f.id, l.key ${freed} WHERE y.matched = 1 AND NOT EXISTS (SELECT 1 FROM scratch.own_keys k WHERE k.flow = f.id) ORDER BY 1, 2`);
  const rowOf = db.prepare(`SELECT ch, side, cur, amt, fee, recon_id, bank_key, merged, ${isOwn('flows')} AS isOwn FROM flows WHERE id = ?`);
  const linksOf = db.prepare(`SELECT l.key, CASE f.side WHEN 'sell' THEN CASE WHEN l.sell_cur = f.cur THEN l.sell_amt END ELSE CASE WHEN l.buy_cur = f.cur THEN l.buy_amt END END AS amt
    FROM flows f CROSS JOIN links l ON l.link = f.link WHERE f.id = ? ORDER BY l.n`);
  const billOf = db.prepare(`SELECT amt, fee FROM flows WHERE recon_id = ? AND recon_id <> '' AND ch = ? AND side = ? AND cur = ? AND bank_key = ? AND merged = 1 AND ${MATCHING} AND ${isOpen('flows')}`);
  const isPaidAs = db.prepare('SELECT 1 FROM scratch.used_amounts WHERE key = ? AND side = ? AND cur = ? AND amt = ?');
  const insertRepeat = db.prepare(`INSERT INTO scratch.repeats (flow, reason, note, batch) VALUES (?, '${REASON.REPEAT}', ?, ?)`);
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
  for (const [flow, rows] of groupRows(db.prepare(`SELECT f.id AS flow, u.key, u.batch, u.biz_id FROM scratch.used_keys u CROSS JOIN links l ON l.key = u.key CROSS JOIN flows f ON f.link = l.link AND f.link <> '' AND f.side = u.side AND f.${MATCHING} AND ${isOpen('f')}
    WHERE NOT EXISTS (SELECT 1 FROM scratch.own_keys k WHERE k.flow = f.id AND k.key = u.key) ORDER BY f.id, u.batch, u.biz_id, u.key`).iterate(), (row) => row.flow)) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const used = new Set(rows.map(({ key }) => key));
    const row = rowOf.get(flow);
    let isRepeat = false;
    if (!row.isOwn) {
      const links = linksOf.all(flow);
      const rest = links.filter(({ key }) => !used.has(key));
      const amounts = rest.length ? amountsOf(row) : [];
      const isSame = ({ amt }) => amounts.includes(amt);
      isRepeat = !rest.length || (!rest.some(isSame) && (links.some((link) => used.has(link.key) && isSame(link)) || rows.some(({ key }) => amounts.some((amt) => isPaidAs.get(key, row.side, row.cur, amt)))));
    }
    const [{ biz_id: bizId, batch }] = rows;
    if (isRepeat) insertRepeat.run(flow, `批次 ${batches[batch].batchNo} 里已经配过银行流水 ${bizId}，两行是同一张网关单的同一边，可能重复`, batch);
    else for (const key of used) insertUsed.run(flow, key);
  }
  markBills(db, { batches, checkCancel });
  db.exec(`UPDATE flows SET bad = x.reason, bad_note = x.note FROM scratch.repeats x WHERE flows.id = x.flow AND flows.bad = ''`);
}
// ReconciliationId、银行渠道、方向、币种都相同的，再看发生额；合并账单按整笔的合计比。两边都有网关单的不看这个：有没有共同的网关单已经说明是不是同一笔。
// 两头都是已合并的，单号等相同就是同一笔合并账单：合计相同的又来一遍，不同的是又多出、或缺了几行，凑不成完整的一笔。
function markBills(db, { batches, checkCancel }) {
  const openOf = db.prepare(`SELECT id, merged, amt, link <> '' AS linked FROM flows WHERE recon_id = ? AND recon_id <> '' AND bank_key = ? AND side = ? AND cur = ? AND ${MATCHING} AND ${isOpen('flows')} AND NOT ${isOwn('flows')} ORDER BY id`);
  const insert = db.prepare('INSERT OR IGNORE INTO scratch.repeats (flow, reason, note, batch) VALUES (?, ?, ?, ?)');
  const mark = (rows, reason, { batch }, note) => { for (const { id } of rows) insert.run(id, reason, note, batch); };
  const nameOf = ({ batch }) => `批次 ${batches[batch].batchNo}`;
  const totalOf = (rows) => (!rows.length || rows.some(({ amt }) => amt === null) ? null : sumAmounts(rows.map(({ amt }) => amt)));
  // 以前配过的各笔合并账单：只算同一个批次里配上的几行；由人工分给几张单的，合起来是一笔，各自也算一笔。
  function paidBills(rows) {
    const bills = new Map();
    for (const row of rows) for (const key of [String(row.batch), JSON.stringify([row.batch, row.final_id])]) { if (!bills.has(key)) bills.set(key, []); bills.get(key).push(row); }
    return [...bills.values()].map((list) => ({ batch: list[0].batch, amt: totalOf(list), linked: list.some(({ linked }) => linked), names: listNames(list.map((row) => row.biz_id)) }));
  }
  // 金额 → 排在最前的那一笔；没有网关单的另记一份。
  const indexOf = (list) => { const [any, bare] = [new Map(), new Map()]; for (const item of list) { if (item.amt === null) continue; if (!any.has(item.amt)) any.set(item.amt, item); if (!item.linked && !bare.has(item.amt)) bare.set(item.amt, item); } return (amt, linked) => (linked ? bare : any).get(amt); };
  let count = 0;
  for (const [, olds] of groupRows(db.prepare(`SELECT p.* FROM scratch.wanted_bills b CROSS JOIN scratch.paid p ON p.recon_id = b.recon_id AND p.bank_key = b.bank_key AND p.side = b.side AND p.cur = b.cur
    ORDER BY b.recon_id, b.bank_key, b.side, b.cur, p.batch, p.biz_id`).iterate(), (row) => JSON.stringify([row.recon_id, row.bank_key, row.side, row.cur]))) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const rows = openOf.all(olds[0].recon_id, olds[0].bank_key, olds[0].side, olds[0].cur);
    if (!rows.length) continue;
    const bills = paidBills(olds.filter(({ merged }) => merged));
    const [singleOf, billOf] = [indexOf(olds.filter(({ merged }) => !merged)), indexOf(bills)];
    const noteOf = (bill) => `${nameOf(bill)} 里已经配过银行流水 ${bill.names}（合并账单），它的 ReconciliationId、方向、币种、发生额合计都相同，可能重复`;
    for (const row of rows.filter(({ merged }) => !merged)) {
      const [single, bill] = [singleOf(row.amt, row.linked), billOf(row.amt, row.linked)];
      if (single) mark([row], REASON.REPEAT, single, `${nameOf(single)} 里已经配过银行流水 ${single.biz_id}，两行的 ReconciliationId、方向、币种、发生额都相同，可能重复`);
      else if (bill) mark([row], REASON.REPEAT, bill, noteOf(bill));
    }
    const subs = rows.filter(({ merged }) => merged);
    const total = totalOf(subs);
    const [bill, single] = [billOf(total, false), singleOf(total, subs.some(({ linked }) => linked))];
    if (bill) mark(subs, REASON.REPEAT, bill, noteOf(bill));
    else if (single) mark(subs, REASON.REPEAT, single, `${nameOf(single)} 里已经配过银行流水 ${single.biz_id}，它的 ReconciliationId、方向、币种、发生额与这笔合并账单的合计都相同，可能重复`);
    else if (bills.length) mark(subs, REASON.MERGED, bills[0], `同一笔合并账单的 ${bills[0].names} 在${nameOf(bills[0])} 里已经配过，这次来的几行合计 ${total ?? '算不出'}，与那次的 ${bills[0].amt ?? '（算不出）'} 不同`);
  }
}

// —— 放开以后 ——

// 网关单在这一边以前用掉过的，现在还算不算：用掉它的几行都放开了的不算。
function createUsage(db) {
  const usersOf = db.prepare('SELECT DISTINCT p.grp FROM scratch.paid_keys k CROSS JOIN scratch.paid p ON p.id = k.paid AND p.side = ? WHERE k.key = ?');
  return (key, side, isReleased) => usersOf.all(side, key).some(({ grp }) => !isReleased(grp));
}
// 哪几组放开已经写进 prior_groups：它们空出来的网关单，别的流水可以用了。
function freeLinks(db) {
  const isReleased = `EXISTS (SELECT 1 FROM scratch.prior_groups g WHERE g.grp = p.grp AND g.state = '${PRIOR_STATE.ORIGIN}')`;
  db.exec(`DELETE FROM scratch.used_links WHERE key IN (SELECT k.key FROM scratch.paid p CROSS JOIN scratch.paid_keys k ON k.paid = p.id WHERE ${isReleased})
    AND NOT EXISTS (SELECT 1 FROM flows f CROSS JOIN scratch.paid_keys k ON k.key = used_links.key CROSS JOIN scratch.paid p ON p.id = k.paid AND p.side = f.side WHERE f.id = used_links.flow AND NOT ${isReleased})`);
}

// —— 调拨单的另一边 ——

// 调拨单 key 的 side 这一边只能配给哪张平盘单：另一边以前配过、没有放开的，恰好配给一张、这次还在这个渠道参与匹配的，就是它。{ seq, note }，seq 为 null 是那张不能配；没有限制的为 null。
function createBinder(db, batches) {
  const usersOf = db.prepare('SELECT p.id, p.grp, p.team, p.batch, k.exact FROM scratch.paid_keys k CROSS JOIN scratch.paid p ON p.id = k.paid AND p.side = ? WHERE k.key = ? ORDER BY p.batch, p.biz_id');
  const ordersOf = db.prepare('SELECT order_biz, order_no FROM scratch.paid_orders WHERE paid = ? AND key = ?');
  const teamOf = db.prepare('SELECT order_biz, order_no FROM scratch.team_orders WHERE team = ?');
  const orderOf = db.prepare(`SELECT seq FROM orders WHERE biz_id = ? AND ${MATCHING} AND ch = ? AND bad <> '${REASON.BIZ_ID}'`);
  const placeOf = db.prepare(`SELECT ch, ${MATCHING} AS isMatching FROM orders WHERE biz_id = ? ORDER BY ${MATCHING} DESC, ch = ? DESC LIMIT 1`);
  const problemOf = (targets, bizId, ch) => {
    if (targets.size > 1) return '，不止一张，分不出该配给哪张';
    if (bizId === '') return '，它的 BizId 为空，认不准是哪一行';
    const place = placeOf.get(bizId, ch);
    if (!place) return '，这次不在';
    if (!place.isMatching) return '，这次不参与匹配';
    return place.ch !== ch ? '，这次换到了别的换汇渠道' : '，它的 BizId 重复，认不准是哪一行';
  };
  return (ch, key, side, isReleased) => {
    const all = usersOf.all(otherSide(side), key).filter(({ grp }) => !isReleased(grp));
    const users = all.some(({ exact }) => exact) ? all.filter(({ exact }) => exact) : all;
    const targets = new Map();
    for (const { id, team, batch } of users) for (const { order_biz: bizId, order_no: no } of team === null ? ordersOf.all(id, key) : teamOf.all(team)) if (!targets.has(bizId)) targets.set(bizId, { no: no || bizId, batch });
    if (!targets.size) return null;
    const [bizId] = targets.keys();
    const found = targets.size === 1 && bizId !== '' ? orderOf.all(bizId, ch) : [];
    const list = [...targets.values()].sort((left, right) => (left.no < right.no ? -1 : left.no > right.no ? 1 : left.batch - right.batch));
    const where = [...Map.groupBy(list, ({ batch }) => batch)].map(([batch, items]) => `在批次 ${batches[batch].batchNo} 里已经配给平盘单 ${listNames(items.map(({ no }) => no))}`).join('，');
    return { seq: found.length === 1 ? found[0].seq : null, note: `调拨单 ${key.slice(TRANSFER.length)} 的${SIDE_LABELS[otherSide(side)]}${where}${found.length === 1 ? '' : problemOf(targets, bizId, ch)}` };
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

// 判重复、去掉用掉的网关单、定另一边时用到了哪些批次：同一边用掉了还没有着落的流水对着的网关单的、是同一张调拨单另一边的，判出重复的，还有盖住了更早一次配对的。
const USED_BATCHES = `SELECT DISTINCT p.batch FROM scratch.wanted_links w CROSS JOIN scratch.paid_keys k ON k.key = w.key CROSS JOIN scratch.paid p ON p.id = k.paid AND (p.side = w.side OR k.key LIKE '${TRANSFER}%')
  UNION SELECT batch FROM scratch.repeats UNION SELECT batch FROM scratch.hidden`;

module.exports = { SCRATCH_DDL, TRANSFER, PRIOR_STATE, IS_SETTLED, FLOW_SETTLED, USED_BATCHES, renewIdentities, listWanted, listPresent, readPaid, markRepeats, createUsage, freeLinks, createBinder, writeBounds };
