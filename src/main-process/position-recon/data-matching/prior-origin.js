'use strict';

// 平盘对账数据匹配·因原主对账ID 放开以前的配对（在后台线程运行，🔴 资金口径，spec §4.7、techdoc §5.6）。配对的次序是原主对账ID 在前、沿用自动配的在后，
// 所以先假定自动配的这些组都没有配过，照原主对账ID 那一步真配一遍；没有因此配到组外的收回来照旧沿用，再配一遍，直到不用再收。
// 人工归的、不再配的（对方这次不在）、本来就按原主对账ID 配着的，一直占着不动。
const { SIDES, KIND, REASON } = require('../../../backend/position-recon/data-matching/definitions');
const { numberTickets } = require('../../../backend/position-recon/data-matching/bundles');
const { dealPools } = require('../../../backend/position-recon/data-matching/pools');
const { matchGroup, isWelcome } = require('../../../backend/position-recon/data-matching/match');
const { FLOW_COLUMNS, ORDER_COLUMNS, createReaders, createOrderReader, isBundled } = require('./pairing');
const { PRIOR_STATE } = require('./prior-paid');

const CHECK_EVERY = 1000;
// 一群里收了这么多遍还没有收完的，都照旧沿用：每遍至少收回一组，实际两三遍就定下来。
const MAX_ROUNDS = 200;

// origin_orders、origin_flows：写着原主对账ID、能用它来配的平盘单、流水；后者只留两头都有的。
// origin_groups：可以放开的组，cluster 是互相牵连、要一起试的一群；origin_rows：这一群里能用原主对账ID 来配的平盘单、能归笔的流水；origin_seen：找一群时看过的原值、网关单、合并账单。
// order_fours、order_ones：试配时按四个值、按一边的币种金额找平盘单。
const SCRATCH_DDL = `
  CREATE TABLE scratch.origin_orders (ch INTEGER NOT NULL, main_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (ch, main_id, seq)) WITHOUT ROWID;
  CREATE TABLE scratch.origin_flows (ch INTEGER NOT NULL, main_id TEXT NOT NULL, flow INTEGER NOT NULL, side TEXT NOT NULL, PRIMARY KEY (ch, main_id, flow)) WITHOUT ROWID;
  CREATE TABLE scratch.origin_groups (grp INTEGER PRIMARY KEY, cluster INTEGER NOT NULL);
  CREATE TABLE scratch.origin_rows (type TEXT NOT NULL, ref INTEGER NOT NULL, cluster INTEGER NOT NULL, PRIMARY KEY (type, ref)) WITHOUT ROWID;
  CREATE TABLE scratch.origin_seen (kind TEXT NOT NULL, ch INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY (kind, ch, key)) WITHOUT ROWID;
  CREATE TABLE scratch.order_fours (ch INTEGER NOT NULL, sell_amt TEXT NOT NULL, sell_cur TEXT NOT NULL, buy_amt TEXT NOT NULL, buy_cur TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (ch, sell_amt, sell_cur, buy_amt, buy_cur, seq)) WITHOUT ROWID;
  CREATE TABLE scratch.order_ones (ch INTEGER NOT NULL, side TEXT NOT NULL, amt TEXT NOT NULL, cur TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (ch, side, amt, cur, seq)) WITHOUT ROWID`;

const MATCHING = `kind = '${KIND.MATCHING}'`;
const hasFlow = (condition) => `EXISTS (SELECT 1 FROM scratch.prior_members n CROSS JOIN flows e ON e.id = n.ref WHERE n.grp = g.grp AND n.type = 'flow' AND ${condition})`;
// 本来就按原主对账ID 配着的：组里有平盘单与流水的相同；或平盘单与调拨单另一边的流水相同、这一边的流水都没写（两边只填了一个值，原主对账ID 那一步就是这样配的）。
const IS_AGREED = `EXISTS (SELECT 1 FROM scratch.prior_members a CROSS JOIN orders o ON o.seq = a.ref AND o.main_id <> '' WHERE a.grp = g.grp AND a.type = 'order' AND (${hasFlow('e.main_id = o.main_id')}
    OR (NOT ${hasFlow("e.main_id <> ''")} AND EXISTS (SELECT 1 FROM scratch.prior_pairs x CROSS JOIN links l ON l.key = x.identity CROSS JOIN flows t ON t.link = l.link AND t.link <> '' AND t.ch = o.ch AND t.side <> g.side AND t.main_id = o.main_id
      AND t.${MATCHING} AND t.bad = '' WHERE x.grp = a.grp AND x.old_seq = a.old_ref AND x.identity LIKE 'transfer:%'))))`;
const IS_FREED = `(g.state = '${PRIOR_STATE.CARRY}' AND g.manual = 0 AND NOT ${IS_AGREED})`;
const IS_KEPT = `g.state IN ('${PRIOR_STATE.CARRY}', '${PRIOR_STATE.CLOSED}')`;
// 一行流水现在由不能放开的组占着。
const isHeld = (flow) => `EXISTS (SELECT 1 FROM scratch.prior_members m CROSS JOIN scratch.prior_groups g ON g.grp = m.grp WHERE m.type = 'flow' AND m.ref = ${flow} AND ${IS_KEPT} AND NOT ${IS_FREED})`;

// —— 1 要试哪些 ——

// 有没有要试的原值：两头都有的。有没有变过、该不该为它放开，配出来以后再一项一项看（createJudge）。
function listOrigins(db) {
  if (!db.prepare(`SELECT 1 FROM scratch.prior_groups g WHERE g.state = '${PRIOR_STATE.CARRY}' AND g.manual = 0 LIMIT 1`).get()) return false;
  db.exec(`INSERT INTO scratch.origin_orders (ch, main_id, seq) SELECT o.ch, o.main_id, o.seq FROM orders o WHERE o.${MATCHING} AND o.bad = '' AND o.main_id <> ''
      AND NOT EXISTS (SELECT 1 FROM scratch.shared_ids x WHERE x.ch = o.ch AND x.main_id = o.main_id) ORDER BY 1, 2, 3;
    INSERT INTO scratch.origin_flows (ch, main_id, flow, side) SELECT f.ch, f.main_id, f.id, f.side FROM flows f WHERE f.${MATCHING} AND f.bad = '' AND f.main_id <> ''
      AND EXISTS (SELECT 1 FROM scratch.origin_orders o WHERE o.ch = f.ch AND o.main_id = f.main_id) AND NOT ${isHeld('f.id')} ORDER BY 1, 2, 3`);
  return Boolean(db.prepare('SELECT 1 FROM scratch.origin_flows LIMIT 1').get());
}
// 从要试的原值出发，把写着它的平盘单、流水，由网关单、合并账单连着的流水，还有它们所在的、可以放开的组连成一群一群。
function findClusters(db, { checkCancel }) {
  if (!listOrigins(db)) return;
  const visit = db.prepare('INSERT OR IGNORE INTO scratch.origin_seen (kind, ch, key) VALUES (?, ?, ?)');
  const keepRow = db.prepare('INSERT OR IGNORE INTO scratch.origin_rows (type, ref, cluster) VALUES (?, ?, ?)');
  const keepGroup = db.prepare('INSERT OR IGNORE INTO scratch.origin_groups (grp, cluster) VALUES (?, ?)');
  const ordersOf = db.prepare('SELECT seq AS ref FROM scratch.origin_orders WHERE ch = ? AND main_id = ?');
  const flowsOf = db.prepare('SELECT flow AS ref FROM scratch.origin_flows WHERE ch = ? AND main_id = ?');
  const linkedOf = db.prepare(`SELECT f.id AS ref FROM links l CROSS JOIN flows f ON f.link = l.link AND f.link <> '' WHERE l.key = ? AND f.ch = ? AND f.${MATCHING}`);
  const alikeOf = db.prepare(`SELECT id AS ref FROM flows WHERE recon_id = ? AND recon_id <> '' AND ch = ? AND side = ? AND cur = ? AND bank_key = ? AND (merged = 1 OR link = '') AND ${MATCHING}`);
  const flowOf = db.prepare(`SELECT f.ch, f.side, f.cur, f.recon_id, f.bank_key, f.merged, f.link, f.main_id FROM flows f WHERE f.id = ? AND ${isBundled('f')}`);
  const orderOf = db.prepare('SELECT o.ch, o.main_id FROM orders o WHERE o.seq = ? AND EXISTS (SELECT 1 FROM scratch.origin_orders t WHERE t.ch = o.ch AND t.main_id = o.main_id AND t.seq = o.seq)');
  const keysOf = db.prepare('SELECT key FROM links WHERE link = ? ORDER BY n');
  const groupsOf = db.prepare(`SELECT g.grp, ${IS_FREED} AS isFreed FROM scratch.prior_members m CROSS JOIN scratch.prior_groups g ON g.grp = m.grp WHERE m.type = ? AND m.ref = ? AND ${IS_KEPT}`);
  const membersOf = db.prepare('SELECT type, ref FROM scratch.prior_members WHERE grp = ? AND ref IS NOT NULL ORDER BY type, ref');
  let [cluster, queue] = [0, []];
  const isNew = (kind, ch, key) => visit.run(kind, ch, key).changes > 0;
  const push = (type, rows) => { for (const { ref } of rows) queue.push({ type, ref }); };
  const addMain = (ch, mainId) => { if (mainId !== '' && isNew('main', ch, mainId)) { push('order', ordersOf.all(ch, mainId)); push('flow', flowsOf.all(ch, mainId)); } };
  const addGroup = (grp) => { if (keepGroup.run(grp, cluster).changes) for (const { type, ref } of membersOf.all(grp)) queue.push({ type, ref }); };
  function addFlow(id) {
    const row = flowOf.get(id);
    if (!row) return;
    const groups = groupsOf.all('flow', id);
    if (groups.some(({ isFreed }) => !isFreed) || !keepRow.run('flow', id, cluster).changes) return;
    for (const { grp } of groups) addGroup(grp);
    addMain(row.ch, row.main_id);
    if (row.link !== '') for (const { key } of keysOf.all(row.link)) if (isNew('link', row.ch, key)) push('flow', linkedOf.all(key, row.ch));
    const bill = [row.recon_id, row.ch, row.side, row.cur, row.bank_key];
    if (row.recon_id !== '' && (row.merged || row.link === '') && isNew('bill', row.ch, JSON.stringify(bill))) push('flow', alikeOf.all(...bill));
  }
  function addOrder(seq) {
    const row = orderOf.get(seq);
    if (!row || !keepRow.run('order', seq, cluster).changes) return;
    addMain(row.ch, row.main_id);
    for (const { grp, isFreed } of groupsOf.all('order', seq)) if (isFreed) addGroup(grp);
  }
  let count = 0;
  for (const { ch, main_id: mainId } of db.prepare('SELECT DISTINCT ch, main_id FROM scratch.origin_flows ORDER BY ch, main_id').iterate()) {
    cluster += 1;
    addMain(ch, mainId);
    while (queue.length) {
      count += 1;
      if (count % CHECK_EVERY === 0) checkCancel();
      const { type, ref } = queue.pop();
      if (type === 'flow') addFlow(ref); else addOrder(ref);
    }
    queue = [];
  }
  db.exec('CREATE INDEX scratch.origin_rows_cluster ON origin_rows (cluster, type, ref); CREATE INDEX scratch.origin_groups_cluster ON origin_groups (cluster, grp)');
}

// —— 2 试配 ——

// 试配一群：free 是假定没有配过的几组，其余的照旧占着。返回配上的 [{ matches: [{ seq, side, flows, ticket }], flows }]：一张票一项，共用流水的几张单合成一项；
// ticket 用来看占用者；flows 是这一项里全部的流水 [{ id, side }]，没有配上的那一边、只认一笔的其余几行也在内。
function createTrial(db, { channels, bind, isUsed }) {
  let free = new Set();
  const isReleased = (grp) => free.has(grp);
  const rankOf = db.prepare('SELECT n FROM scratch.order_ranks WHERE seq = ?');
  const seqOf = db.prepare('SELECT seq FROM scratch.order_ranks WHERE n = ?');
  // 与正式配对一样归笔、配对，只是哪几张网关单用掉了、调拨单另一边以前配给了谁，按现在假定的算。
  const { bundleGroup } = createReaders(db, channels.flatMap(({ rules }) => rules), { isUsed: (key, side) => isUsed(key, side, isReleased), boundOf: (ch, key, side) => {
    const found = bind(ch, key, side, isReleased);
    return found && { id: found.seq === null ? -1 : rankOf.get(found.seq).n, note: found.note };
  } });
  const { orderOf, vetoesOf } = createOrderReader(db, channels);
  const profileOf = new Map(channels.map(({ id, profile }) => [id, profile]));
  const rowsOf = db.prepare('SELECT ref FROM scratch.origin_rows WHERE type = ? AND cluster = ? ORDER BY ref');
  const flowOf = db.prepare(`SELECT ${FLOW_COLUMNS} FROM flows f LEFT JOIN scratch.flow_rules r ON r.flow = f.id WHERE f.id = ? AND ${isBundled('f')}`);
  const triedOf = db.prepare(`SELECT t.grp, g.side, COALESCE((SELECT json_array(x.identity) FROM scratch.prior_pairs x WHERE x.grp = g.grp AND x.old_seq = m.old_ref AND x.identity <> '' LIMIT 1), '[]') AS holders
    FROM scratch.prior_members m CROSS JOIN scratch.origin_groups t ON t.grp = m.grp CROSS JOIN scratch.prior_groups g ON g.grp = m.grp WHERE m.type = ? AND m.ref = ?`);
  const orderAt = db.prepare(`SELECT r.n, ${ORDER_COLUMNS}, EXISTS (SELECT 1 FROM scratch.shared_ids x WHERE x.ch = o.ch AND x.main_id = o.main_id) AS shared FROM orders o CROSS JOIN scratch.order_ranks r ON r.seq = o.seq WHERE o.seq = ?`);
  // 同一笔已合并的子账单里有行不进归笔的（见 pairing.js 的 closeBrokenBills）。
  const isBroken = db.prepare(`SELECT 1 FROM flows f WHERE f.recon_id = ? AND f.recon_id <> '' AND f.ch = ? AND f.side = ? AND f.cur = ? AND f.bank_key = ? AND f.merged = 1 AND (f.kind IN ('${KIND.WRITTEN_OFF}', '${KIND.PROCESSED}')
    OR (f.${MATCHING} AND NOT (${isBundled('f')} AND NOT EXISTS (SELECT 1 FROM scratch.flow_prior x WHERE x.flow = f.id)))) LIMIT 1`);
  const findOrders = createOrderFinder(db);

  // 这一群里没有占着的流水；同一笔合并账单有别的行占着的，凑不齐。
  function readFlows(cluster) {
    const billOf = (row) => [row.reconId, row.ch, row.side, row.cur, row.channelKey];
    const [rows, cut] = [[], new Map()];
    for (const { ref } of rowsOf.all('flow', cluster)) {
      const row = flowOf.get(ref);
      if (!row) continue;
      const [tried] = triedOf.all('flow', ref);
      if (!tried || free.has(tried.grp)) rows.push(row); else if (row.merged && row.reconId !== '') cut.set(JSON.stringify(billOf(row)), true);
    }
    for (const row of rows) {
      if (row.bad !== '' || !row.merged || row.reconId === '') continue;
      const name = JSON.stringify(billOf(row));
      if (!cut.has(name)) cut.set(name, Boolean(isBroken.get(...billOf(row))));
      if (cut.get(name)) row.bad = REASON.MERGED;
    }
    return rows;
  }
  // 要看的平盘单：能用原主对账ID 来配的、另一边配给了它的，与这些票的币种金额相同的（有没有、够不够几张，影响按哪几个值找；归法不止一种的几笔要看全部）。
  function readOrders(cluster, ch, { tickets, blocks, pools }) {
    const seqs = new Set(rowsOf.all('order', cluster).map(({ ref }) => ref));
    const all = [...tickets, ...blocks.flatMap((block) => [...block.tickets, ...(block.total ? [block.total] : [])])];
    const pooled = new Set(pools.flatMap((pool) => pool.tickets));
    const tried = new Set(); // 币种金额相同的票很多时，同样的只找一次
    for (const ticket of all) {
      if (ticket.bound > 0) seqs.add(seqOf.get(ticket.bound).seq);
      const limit = pooled.has(ticket) ? -1 : all.length;
      for (const { sell, buy } of [...ticket.keys, ...ticket.choices]) {
        const name = JSON.stringify([limit, sell && [sell.cur, sell.amt], buy && [buy.cur, buy.amt]]);
        if (tried.has(name)) continue;
        tried.add(name);
        for (const seq of findOrders(ch, { sell, buy }, limit)) seqs.add(seq);
      }
    }
    return [...seqs].map((seq) => orderAt.get(seq)).sort((left, right) => left.n - right.n).map((row) => {
      const order = orderOf(row);
      for (const { grp, side, holders } of triedOf.all('order', row.seq)) if (!free.has(grp)) { order.need[side] = false; order.holders[side] = JSON.parse(holders); }
      return order;
    });
  }
  const unitsOf = ({ units, rest = [] }) => [...SIDES.map((side) => units[side]).filter(Boolean), ...rest];
  const flowsOf = (units) => units.flatMap(({ side, alts }) => alts.flatMap(({ rows }) => rows.map(({ id }) => ({ id, side }))));
  return function tryOut(cluster, groups) {
    free = groups;
    const flows = readFlows(cluster);
    if (!flows.length) return [];
    const [{ ch }] = flows;
    const bundled = bundleGroup(flows);
    const { tickets, blocks, pools } = bundled;
    const orders = readOrders(cluster, ch, bundled);
    dealPools(pools, orders);
    numberTickets(bundled);
    const { pairs } = matchGroup({ profile: profileOf.get(ch), orders, tickets, blocks, vetoes: orders.flatMap(({ id }) => vetoesOf(id)), originOnly: true });
    const ticketOf = new Map(tickets.map((ticket) => [ticket.id, ticket]));
    const blockOf = new Map(blocks.map((block) => [block.id, block]));
    return [...Map.groupBy(pairs, ({ ticket, block }) => (block === null ? `票 ${ticket}` : `组 ${block}`)).values()].map((list) => {
      const block = list[0].block === null ? null : blockOf.get(list[0].block);
      // 整组的：拆开配的是各自那张单，否则是按合计找的那张。
      const ownerOf = ({ ticket, identity }) => (block ? block.tickets.find((item) => item.id === ticket && item.identity === identity) || block.total : ticketOf.get(ticket));
      return { flows: flowsOf(block ? [...block.tickets.flatMap(unitsOf), ...block.shared.map(({ unit }) => unit)] : unitsOf(ticketOf.get(list[0].ticket))),
        matches: list.map((pair) => ({ seq: seqOf.get(pair.order).seq, side: pair.side, flows: pair.rows, ticket: { ...ownerOf(pair), identity: pair.identity }, isTotal: block !== null && ownerOf(pair) === block.total })) };
    });
  };
}
// 按币种金额找平盘单：四个值都有的按四个值，只有一边的按那一边。limit：最多几张，-1 是全部。
function createOrderFinder(db) {
  const tried = `ch IN (SELECT g.ch FROM scratch.origin_groups t CROSS JOIN scratch.prior_groups g ON g.grp = t.grp) AND ${MATCHING}`;
  db.exec(`INSERT INTO scratch.order_fours (ch, sell_amt, sell_cur, buy_amt, buy_cur, seq) SELECT ch, sell_amt, sell_cur, buy_amt, buy_cur, seq FROM orders WHERE ${tried} AND sell_amt IS NOT NULL AND buy_amt IS NOT NULL ORDER BY 1, 2, 3, 4, 5, 6`);
  for (const side of SIDES) db.exec(`INSERT INTO scratch.order_ones (ch, side, amt, cur, seq) SELECT ch, '${side}', ${side}_amt, ${side}_cur, seq FROM orders WHERE ${tried} AND ${side}_amt IS NOT NULL ORDER BY 1, 2, 3, 4, 5`);
  const byFour = db.prepare('SELECT seq FROM scratch.order_fours WHERE ch = ? AND sell_amt = ? AND sell_cur = ? AND buy_amt = ? AND buy_cur = ? LIMIT ?');
  const byOne = db.prepare('SELECT seq FROM scratch.order_ones WHERE ch = ? AND side = ? AND amt = ? AND cur = ?');
  return (ch, { sell, buy }, limit) => {
    if (sell && buy) return byFour.all(ch, sell.amt, sell.cur, buy.amt, buy.cur, limit).map(({ seq }) => seq);
    if (limit !== -1) return []; // 只比一边的，平盘单有几张不影响怎么找
    const [side, { cur, amt }] = sell ? ['sell', sell] : ['buy', buy];
    return byOne.all(ch, side, amt, cur).map(({ seq }) => seq);
  };
}

// —— 3 哪几组真的要放开 ——

// 试配出来的一项用得着放开哪几组；没有理由放开的返回空的。原来就是同一组的不算；那次就都在、都没有变过却没有这样配的，这次也不为它放开。
function createJudge(db) {
  const groupOf = (type, ref, side) => `(SELECT t.grp FROM scratch.prior_members m CROSS JOIN scratch.origin_groups t ON t.grp = m.grp CROSS JOIN scratch.prior_groups g ON g.grp = m.grp WHERE m.type = '${type}' AND m.ref = ${ref}${side ? ` AND g.side = ${side}` : ''})`;
  const flowAt = db.prepare(`SELECT p.batch, p.same = 1 AND p.relinked = 0 AS same, ${groupOf('flow', 'p.flow')} AS grp FROM scratch.prior_flows p WHERE p.flow = ?`);
  const orderAt = db.prepare(`SELECT p.batch, p.same, ${groupOf('order', 'p.seq', 'p.side')} AS grp FROM scratch.prior_orders p WHERE p.seq = ? AND p.side = ?`);
  const holdersOf = db.prepare("SELECT x.identity FROM scratch.prior_members m CROSS JOIN scratch.prior_pairs x ON x.grp = m.grp AND x.old_seq = m.old_ref AND x.identity <> '' WHERE m.grp = ? AND m.type = 'order' AND m.ref = ? LIMIT 1");
  const NONE = Object.freeze({ batch: -1, same: 0, grp: null });
  return ({ matches, flows }) => {
    const needed = new Set();
    let hasReason = false;
    const taken = new Set(matches.flatMap((match) => match.flows));
    const groupsAt = new Set(); // 配上的平盘单原来所在的组
    for (const { seq, side, flows: ids } of matches) {
      const order = orderAt.get(seq, side) || NONE;
      if (order.grp !== null) groupsAt.add(order.grp);
      const own = ids.map((id) => flowAt.get(id) || NONE);
      if (order.grp !== null && own.every(({ grp }) => grp === order.grp)) continue;
      if (!order.same || own.some(({ same, batch }) => !same || batch !== order.batch)) hasReason = true;
      for (const { grp } of [order, ...own]) if (grp !== null) needed.add(grp);
    }
    if (!hasReason) return [];
    // 没有配上的那一边、只认一笔的其余几行：另一组占着它们的话，这一项归不成现在这样。
    for (const { id } of flows) { const { grp } = (!taken.has(id) && flowAt.get(id)) || NONE; if (grp !== null && !groupsAt.has(grp)) needed.add(grp); }
    // 平盘单的另一边：由别的调拨单占着的话，配不进来。
    for (const { seq, ticket, isTotal } of matches) {
      for (const side of SIDES) {
        if (matches.some((item) => item.seq === seq && item.side === side)) continue;
        const { grp } = orderAt.get(seq, side) || NONE;
        if (grp !== null && !needed.has(grp) && !isWelcome(ticket, holdersOf.all(grp, seq).map(({ identity }) => identity), isTotal)) needed.add(grp);
      }
    }
    return [...needed];
  };
}
// 一群一群地试，把要放开的组记进 prior_groups.state，返回放开了几组：先假定都放开，没有用着的收回来，再试，直到不用再收。
function chooseReleased(db, { channels, bind, isUsed, checkCancel }) {
  let count = 0;
  if (!db.prepare('SELECT 1 FROM scratch.origin_groups LIMIT 1').get()) return count;
  const tryOut = createTrial(db, { channels, bind, isUsed });
  const neededBy = createJudge(db);
  const groupsOf = db.prepare('SELECT grp FROM scratch.origin_groups WHERE cluster = ?');
  const release = db.prepare(`UPDATE scratch.prior_groups SET state = '${PRIOR_STATE.ORIGIN}' WHERE grp = ?`);
  for (const { cluster } of db.prepare('SELECT DISTINCT cluster FROM scratch.origin_groups ORDER BY cluster').iterate()) {
    let free = new Set(groupsOf.all(cluster).map(({ grp }) => grp));
    for (let round = 0; free.size; round += 1) {
      checkCancel();
      const needed = new Set(round < MAX_ROUNDS ? tryOut(cluster, free).flatMap(neededBy) : []);
      const kept = new Set([...free].filter((grp) => needed.has(grp)));
      if (kept.size === free.size) break;
      free = kept;
    }
    for (const grp of free) count += release.run(grp).changes;
  }
  return count;
}

module.exports = { SCRATCH_DDL, findClusters, chooseReleased };
