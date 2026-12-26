'use strict';

// 平盘对账数据匹配·归笔与配对的落库运算（在后台线程运行，🔴 资金口径，spec §4.4–§4.8）。规则在 backend 的 bundles.js、match.js，这里只管分批：
//   1 流水按共同的网关单、合并组连成一组一组，逐组归笔；归不成的写进 flow_gaps
//   2 票与平盘单按“会不会互相影响”（四个值相同、只比一边的那一边相同、绑定的那一张）连成一批一批，逐批先定下换着归的几笔（pools.js）再配对，结果写进 pairs
//   3 没有配上的一笔一笔记进 open_units，由 reasons.js 查原因
// 归笔只看流水与网关单，结果固定，所以第 1、2 步各做一遍，不把中间结果存下来。整表不进内存，只有几个整数数组。
const { SIDES, otherSide, KIND, HIT, REASON, SOURCE } = require('../../../backend/position-recon/data-matching/definitions');
const { bundle, seatsOf, bindTicket, numberTickets } = require('../../../backend/position-recon/data-matching/bundles');
const { dealPools } = require('../../../backend/position-recon/data-matching/pools');
const { matchGroup } = require('../../../backend/position-recon/data-matching/match');
const { createGaps, combineGaps, better } = require('../../../backend/position-recon/data-matching/dates');
const { sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { groupRows } = require('../fund-nature/scan');

const CHECK_EVERY = 1000;
const BATCH_ROWS = 20000; // 互不影响的几批凑到这么多行一起配
const MAX_LINKED_ROWS = 200000;
const MAX_COMPARED = 100000; // 同一笔的几行乘平盘单的几种日期，超过这么多就不比哪一行最近

// order_ranks：平盘单的先后（业务订单号、BizId），配对时按它取“单号靠前的”。flow_groups：归笔的组，第②步待确认的流水（pending）也分进来。
// shadow_groups：含待确认流水的组；shadows：给它们留着的平盘单的四个值与边。
// open_units：没有配上的一笔流水。data（JSON）：rows 流水、cur、amt 含手续费、gross 发生额；identity 网关单；others 另一边可能的币种金额（不知道的为空）；otherCur 另一边只知道币种时的币种；
//   choices 分不出是哪张网关单时各张的另一边；bound、boundNote 见 bounds；order 同一张票的另一边配给了哪张平盘单（rank）；partner 同一张票另一边的一行流水，没有的为 null；unclear 分不出是哪张时的几张平盘单（rank），unclearTotal 一共几张。block：它在哪一组共用流水的单里。
//   isTwin：只认一行的几行手续费不同时，别的几种含费合计也各记一条，只供平盘单那头找，流水那头不另写原因
// open_blocks：共用流水、有流水没配上的一组。data：parts 各张单的单号、四个值、bound 与各边是哪几行流水；uneven 与它那几张单的合计不等的那笔共用流水；total 按合计找的那一张（rest 没到齐那一边已有的几笔）；order 已经按合计配给了哪张平盘单（rank）
const SCRATCH_DDL = `
  CREATE TABLE scratch.order_ranks (n INTEGER PRIMARY KEY, seq INTEGER NOT NULL, ch INTEGER NOT NULL);
  CREATE TABLE scratch.flow_ranks (n INTEGER PRIMARY KEY, flow INTEGER NOT NULL, pending INTEGER NOT NULL);
  CREATE TABLE scratch.flow_keys (key TEXT NOT NULL, n INTEGER NOT NULL);
  CREATE TABLE scratch.flow_groups (grp INTEGER NOT NULL, n INTEGER NOT NULL, flow INTEGER NOT NULL, PRIMARY KEY (grp, n)) WITHOUT ROWID;
  CREATE TABLE scratch.match_keys (key TEXT NOT NULL, node INTEGER NOT NULL);
  CREATE TABLE scratch.one_keys (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE scratch.batch_orders (batch INTEGER NOT NULL, n INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (batch, n)) WITHOUT ROWID;
  CREATE TABLE scratch.batch_groups (batch INTEGER NOT NULL, grp INTEGER NOT NULL, PRIMARY KEY (batch, grp)) WITHOUT ROWID;
  CREATE TABLE scratch.grouped (grp INTEGER PRIMARY KEY);
  CREATE TABLE scratch.shadow_groups (grp INTEGER PRIMARY KEY);
  CREATE TABLE scratch.shadows (key TEXT NOT NULL, side TEXT NOT NULL, PRIMARY KEY (key, side)) WITHOUT ROWID;
  CREATE TABLE scratch.run_vetoes (n INTEGER NOT NULL, flow INTEGER NOT NULL, PRIMARY KEY (n, flow)) WITHOUT ROWID;
  CREATE TABLE scratch.open_units (id INTEGER PRIMARY KEY, ch INTEGER NOT NULL, side TEXT NOT NULL, block INTEGER, data TEXT NOT NULL);
  CREATE TABLE scratch.open_blocks (id INTEGER PRIMARY KEY, ch INTEGER NOT NULL, data TEXT NOT NULL)`;

// 合并查找：0 … size-1 各自一组，join 把两个并到一起，find 给出这一组的代表。
function createSets(size) {
  const parent = new Int32Array(size);
  for (let index = 0; index < size; index += 1) parent[index] = index;
  const find = (item) => { let current = item; while (parent[current] !== current) { parent[current] = parent[parent[current]]; current = parent[current]; } return current; };
  return { find, join(left, right) { const [a, b] = [find(left), find(right)]; if (a < b) parent[b] = a; else parent[a] = b; } };
}
// 键相同的连到一起。rows 须按 key 排好，每行 { key, n }。
function joinByKey(sets, rows) {
  let previous = null;
  for (const row of rows) {
    if (previous && previous.key === row.key) sets.join(previous.n, row.n);
    previous = row;
  }
}

// 能拿去归笔的流水（不看以前的批次有没有占着）。
const isBundled = (table) => `${table}.kind = '${KIND.MATCHING}' AND ${table}.bad IN ('', '${REASON.FEE_INVALID}', '${REASON.MERGED}')`;
const IN_BUNDLE = `${isBundled('flows')} AND NOT EXISTS (SELECT 1 FROM scratch.flow_prior x WHERE x.flow = flows.id)`;
// 第②步待确认、可能对着网关单的流水。
const IS_WAITING = `kind = '${KIND.PENDING}' AND cur <> '' AND (link <> '' OR (merged = 1 AND recon_id <> '')) AND EXISTS (SELECT 1 FROM scratch.sides s WHERE s.ch = flows.ch AND s.side = flows.side)`;
const fourKey = (ch, sell, buy) => `${ch}|4|${sell.cur} ${sell.amt}|${buy.cur} ${buy.amt}`;
const oneKey = (ch, side, money) => `${ch}|1|${side}|${money.cur} ${money.amt}`;
const fourSql = (table) => `${table}.ch || '|4|' || ${table}.sell_cur || ' ' || ${table}.sell_amt || '|' || ${table}.buy_cur || ' ' || ${table}.buy_amt`;

// —— 1 流水分组 ——

// 同一笔分在几个换汇渠道的（load.js 的 findSplits），还没有着落的都不自动配。以前的批次已经配好的照旧沿用；判成可能重复的，原因写可能重复。
function closeSplits(db) {
  db.exec(`UPDATE flows SET bad = '${REASON.SPLIT}', bad_note = x.note FROM scratch.split_flows x WHERE flows.id = x.flow AND flows.bad = '' AND NOT EXISTS (SELECT 1 FROM scratch.flow_prior p WHERE p.flow = flows.id)`);
}
// 同一笔已合并的子账单里，有的行不进归笔（沿用了、方向或种类不对、可能重复、分在几个渠道、第①步处理过），剩下的凑不齐。
function closeBrokenBills(db) {
  db.exec(`CREATE TABLE scratch.broken_bills (ch INTEGER NOT NULL, recon_id TEXT NOT NULL, bank_key TEXT NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, PRIMARY KEY (ch, recon_id, bank_key, side, cur)) WITHOUT ROWID;
    INSERT OR IGNORE INTO scratch.broken_bills SELECT ch, recon_id, bank_key, side, cur FROM flows WHERE merged = 1 AND recon_id <> ''
      AND (kind IN ('${KIND.WRITTEN_OFF}', '${KIND.PROCESSED}') OR (kind = '${KIND.MATCHING}' AND NOT (${IN_BUNDLE})))`);
  db.prepare(`UPDATE flows SET bad = '${REASON.MERGED}', bad_note = ? WHERE ${IN_BUNDLE} AND merged = 1 AND recon_id <> '' AND bad = ''
    AND EXISTS (SELECT 1 FROM scratch.broken_bills b WHERE b.ch = flows.ch AND b.recon_id = flows.recon_id AND b.bank_key = flows.bank_key AND b.side = flows.side AND b.cur = flows.cur)`)
    .run('同一笔的其他子账单这次不能一起配（以前的批次已配、第①步处理过、分在几个换汇渠道、方向或种类不对，或可能重复）');
}
// 由共同的网关单、合并组连起来的，和同一笔里一行有网关单、一行没有的（load.js 的 alikes）流水是一组。返回组数。待确认的只给 prepareShadows 用：归笔时去掉它们，别的行归出来的结果不变（bundles.js 自己会按共同的网关单再分开）。
// 一组太大的在归笔以前就停下。
function groupFlows(db, { channels, maxLinkedRows }) {
  db.exec(`INSERT INTO scratch.flow_ranks (flow, pending) SELECT id, kind = '${KIND.PENDING}' FROM flows WHERE (${IN_BUNDLE}) OR (${IS_WAITING}) ORDER BY id;
    INSERT INTO scratch.flow_keys (key, n) SELECT f.ch || '|K|' || l.key, r.n FROM scratch.flow_ranks r CROSS JOIN flows f ON f.id = r.flow CROSS JOIN links l ON l.link = f.link
      WHERE f.link <> '' AND NOT EXISTS (SELECT 1 FROM scratch.used_links u WHERE u.flow = f.id AND u.key = l.key);
    INSERT INTO scratch.flow_keys (key, n) SELECT f.ch || '|R|' || f.side || '|' || f.cur || '|' || f.bank_key || '|' || f.recon_id, r.n FROM scratch.flow_ranks r CROSS JOIN flows f ON f.id = r.flow
      WHERE f.recon_id <> '' AND (f.merged = 1 OR f.link = '')`);
  if (db.prepare('SELECT 1 FROM scratch.alikes LIMIT 1').get()) db.exec("INSERT INTO scratch.flow_keys (key, n) SELECT a.ch || '|A|' || a.grp, r.n FROM scratch.flow_ranks r CROSS JOIN scratch.alikes a ON a.flow = r.flow");
  const count = db.prepare('SELECT COUNT(*) AS n FROM scratch.flow_ranks').get().n;
  const sets = createSets(count + 1); // n 从 1 起
  joinByKey(sets, db.prepare('SELECT key, n FROM scratch.flow_keys ORDER BY key').iterate());
  const numberOf = new Int32Array(count + 1);
  const sizes = new Int32Array(count + 1);
  for (let n = 1; n <= count; n += 1) sizes[sets.find(n)] += 1;
  const large = sizes.findIndex((size) => size > maxLinkedRows);
  if (large > 0) {
    const { ch, bizId } = db.prepare('SELECT f.ch, f.biz_id AS bizId FROM scratch.flow_ranks r CROSS JOIN flows f ON f.id = r.flow WHERE r.n = ?').get(large);
    throw new Error(`换汇渠道「${channels.find(({ id }) => id === ch).name}」里由相同的网关单或 ReconciliationId 连在一起的流水有 ${sizes[large]} 行（例如 BizId ${bizId}），超过一次能处理的 ${maxLinkedRows} 行，请检查这些流水的单号，或把账期分开运行`);
  }
  const insert = db.prepare('INSERT INTO scratch.flow_groups (grp, n, flow) VALUES (?, ?, ?)');
  const insertShadow = db.prepare('INSERT OR IGNORE INTO scratch.shadow_groups (grp) VALUES (?)');
  let groups = 0;
  for (const { n, flow, pending } of db.prepare('SELECT n, flow, pending FROM scratch.flow_ranks ORDER BY n').iterate()) {
    const root = sets.find(n);
    if (root === n) { groups += 1; numberOf[n] = groups; }
    insert.run(numberOf[root], n, flow);
    if (pending) insertShadow.run(numberOf[root]);
  }
  return groups;
}

// —— 读出来的行变成 bundles.js、match.js 要的样子 ——

const IS_MATCHING = `f.kind = '${KIND.MATCHING}'`;
const FLOW_COLUMNS = `f.id, f.ch, f.biz_id AS bizId, f.side, f.cur, f.raw, f.amt, f.fee, f.recon_id AS reconId, f.bank_key AS channelKey, f.merged, f.bad, f.link, f.bill, f.value, f.main_id AS mainId, r.lid,
  EXISTS (SELECT 1 FROM scratch.prior_flows y WHERE y.flow = f.id AND y.matched = 1) AS paid`;
const moneyOf = (cur, amt) => (cur === '' && amt === null ? null : { cur, amt });
// 调拨单的这一边只能配给哪张平盘单（prior.js 的 bounds）：{ id, note }，id 为 -1 是那张这次不在；没有限制的为 null。
function createBounds(db) {
  if (!db.prepare('SELECT 1 FROM scratch.bounds LIMIT 1').get()) return () => null;
  const boundOf = db.prepare('SELECT seq, note FROM scratch.bounds WHERE ch = ? AND key = ? AND side = ?');
  const rankOf = db.prepare('SELECT n FROM scratch.order_ranks WHERE seq = ?');
  return (ch, key, side) => { const found = boundOf.get(ch, key, side); return found ? { id: found.seq === null ? -1 : rankOf.get(found.seq).n, note: found.note } : null; };
}
// 一行流水对着的网关单里，哪几张以前已经被别的流水用掉了（prior.js 的 used_links）。
function createUsed(db) {
  if (!db.prepare('SELECT 1 FROM scratch.used_links LIMIT 1').get()) return () => [];
  const usedOf = db.prepare('SELECT key FROM scratch.used_links WHERE flow = ?');
  return ({ id }) => usedOf.all(id).map(({ key }) => key);
}
// 试配原主对账ID 时，boundOf、usedOf 按当时假定放开的算。
function createReaders(db, rules, { boundOf = createBounds(db), usedOf = createUsed(db) } = {}) {
  const linkOf = db.prepare('SELECT key, kind, order_no AS no, sell_cur, sell_amt, buy_cur, buy_amt FROM links WHERE link = ? ORDER BY n');
  const leftOf = db.prepare('SELECT grp, single FROM scratch.rule_lefts WHERE id = ?');
  const refsOf = db.prepare('SELECT rid FROM scratch.rule_pairs WHERE lid = ? ORDER BY rid');
  const ruleOf = new Map(rules.map((rule) => [rule.grp, rule]));
  const cached = (cache, key, load) => { if (!cache.has(key)) { if (cache.size >= BATCH_ROWS) cache.clear(); cache.set(key, load()); } return cache.get(key); };
  const [links, lefts] = [new Map(), new Map()];
  const gatewaysOf = (link) => (link === '' ? [] : cached(links, link, () => linkOf.all(link).map((row) => ({ key: row.key, kind: row.kind, no: row.no, transfer: row.kind === 'transfer',
    sell: moneyOf(row.sell_cur, row.sell_amt), buy: moneyOf(row.buy_cur, row.buy_amt) }))));
  // 一行流水对着的网关单，去掉以前的批次里已经用掉的。
  function gatewaysFor(row) {
    const used = row.link === '' ? [] : usedOf(row);
    return used.length ? gatewaysOf(row.link).filter(({ key }) => !used.includes(key)) : gatewaysOf(row.link);
  }
  const ruleFor = (lid) => (lid === null ? null : cached(lefts, lid, () => {
    const { grp, single } = leftOf.get(lid);
    const { lateDays, earlyDays, index } = ruleOf.get(grp);
    return { refs: refsOf.all(lid).map(({ rid }) => rid), single: single === 1, lateDays, earlyDays, index };
  }));
  // 一组流水归笔。调拨单只有一边有流水、另一边以前的批次里配过的，绑到那张平盘单上（bound，-1 为那张这次不在）；还要换着归的，两边各绑到哪张都先查好（bounds）。
  function bundleGroup(rows) {
    const [{ ch }] = rows;
    const own = rows.map(gatewaysFor);
    const gateways = new Map(own.flat().map((gateway) => [gateway.key, gateway]));
    const result = bundle({ rows: rows.map((row, index) => ({ ...row, orders: own[index].map(({ key }) => key), rule: ruleFor(row.lid) })), orders: [...gateways.values()] });
    const moving = new Set(result.pools.flatMap((pool) => pool.tickets));
    function bind(ticket, sides) {
      if (!ticket.transfer) return;
      const found = Object.fromEntries((moving.has(ticket) ? SIDES : sides.length === 1 ? sides : []).map((side) => [side, boundOf(ch, ticket.identity, side)]));
      for (const side of SIDES) if (found[side]) ticket.bounds[side] = found[side].id;
      ticket.boundNotes = Object.fromEntries(SIDES.filter((side) => found[side]).map((side) => [side, found[side].note]));
      bindTicket(ticket, sides);
    }
    for (const ticket of new Set([...result.tickets, ...moving])) bind(ticket, SIDES.filter((side) => ticket.units[side]));
    for (const block of result.blocks) for (const ticket of block.tickets) bind(ticket, ticket.keys[0].counts);
    return result;
  }
  return { bundleGroup, gatewaysFor, ruleNumber: (lid) => ruleFor(lid).index + 1 };
}

// 给第②步待确认的流水留着哪些平盘单（spec §4.6），不给只比一边的流水：待确认的与同一组里已确认的一起归笔，归出来含待确认流水的票（几张单共用流水的，整组连同按合计找的那张；归法不止一种的，换得到的各张）要找的四个值；
// 还凑不成一笔、金额与网关单不同的，另看它们对着的网关单自己的四个值。
function prepareShadows(db, { readers, checkCancel }) {
  const insert = db.prepare('INSERT OR IGNORE INTO scratch.shadows (key, side) VALUES (?, ?)');
  const keep = (ch, { sell, buy }, sides) => { if (sell && buy && sell.amt !== null && buy.amt !== null) for (const side of sides) insert.run(fourKey(ch, sell, buy), side); };
  let count = 0;
  for (const [, rows] of groupRows(db.prepare(`SELECT g.grp, f.kind, ${FLOW_COLUMNS} FROM scratch.shadow_groups s CROSS JOIN scratch.flow_groups g ON g.grp = s.grp CROSS JOIN flows f ON f.id = g.flow
    LEFT JOIN scratch.flow_rules r ON r.flow = f.id ORDER BY g.grp, g.n`).iterate(), (row) => row.grp)) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const [{ ch }] = rows;
    const waiting = rows.filter(({ kind }) => kind === KIND.PENDING);
    const ids = new Set(waiting.map(({ id }) => id));
    const isWaiting = (unit) => Boolean(unit) && unit.alts.some((piece) => piece.rows.some(({ id }) => ids.has(id)));
    const hasWaiting = ({ units }) => SIDES.some((side) => isWaiting(units[side]));
    // 已确认的子账单原来因为“同一笔的还没确认”不能配，这里要合起来算。
    const { tickets, blocks, pools } = readers.bundleGroup(rows.map((row) => ({ ...row, bad: row.fee === '' ? REASON.FEE_INVALID : '' })));
    // 归法不止一种的：其中哪一张票、不论哪一边有待确认的，换到哪张都要留。
    const moving = new Set(pools.filter((pool) => pool.tickets.some(hasWaiting)).flatMap((pool) => pool.tickets));
    const kept = [...tickets.filter(hasWaiting), ...seatsOf(pools).filter(({ ticket }) => moving.has(ticket)).map(({ keys }) => ({ keys, choices: [] })), ...blocks.filter((block) => block.tickets.some(hasWaiting) || block.shared.some(({ unit }) => isWaiting(unit))).flatMap((block) => [...block.tickets, ...(block.total ? [block.total] : [])])];
    for (const { keys, choices } of kept) for (const key of [...keys, ...choices]) keep(ch, key, key.counts);
    for (const row of waiting) for (const gateway of readers.gatewaysFor(row)) keep(ch, gateway, [row.side]);
  }
}

// 要找的几项与哪些平盘单有关：四个值，或只比一边的那一边。
const moneyKeys = (ch, keys) => keys.map(({ sell, buy }) => (sell && buy ? fourKey(ch, sell, buy) : oneKey(ch, sell ? 'sell' : 'buy', sell || buy)));
// 返回每组有几行流水参与（下标是组号）。
function bundleAll(db, { readers, orderCount, groups, sets, checkCancel }) {
  const insertGap = db.prepare('INSERT INTO flow_gaps (flow, auto, active, reason, note) VALUES (?, 1, 1, ?, ?)');
  const insertKey = db.prepare('INSERT INTO scratch.match_keys (key, node) VALUES (?, ?)');
  const badNote = db.prepare('SELECT bad_note AS note FROM flows WHERE id = ?');
  const sizes = new Int32Array(groups + 1);
  for (const [grp, rows] of groupRows(db.prepare(`SELECT g.grp, ${FLOW_COLUMNS} FROM scratch.flow_groups g CROSS JOIN flows f ON f.id = g.flow AND ${IS_MATCHING} LEFT JOIN scratch.flow_rules r ON r.flow = f.id ORDER BY g.grp, g.n`).iterate(), (row) => row.grp)) {
    if (grp % CHECK_EVERY === 0) checkCancel();
    sizes[grp] = rows.length;
    const { tickets, blocks, pools, blocked } = readers.bundleGroup(rows);
    for (const { rows: list, reason, note } of blocked) for (const { id } of list) insertGap.run(id, reason, note || badNote.get(id).note);
    const [{ ch }] = rows;
    const node = orderCount + grp;
    const own = new Set();
    const keep = (keys) => { for (const key of moneyKeys(ch, keys)) own.add(key); };
    const join = (bound) => { if (bound > 0) sets.join(bound, node); };
    for (const { keys, choices, bound } of [...tickets, ...blocks.flatMap((block) => [...block.tickets, ...(block.total ? [block.total] : [])])]) {
      if (bound === null) keep([...keys, ...choices]); else join(bound);
    }
    // 换着归以后可能要找的也都要在同一批里。
    for (const { ticket, keys } of seatsOf(pools)) { keep(keys); for (const side of SIDES) join(ticket.bounds[side]); }
    for (const key of own) insertKey.run(key, node);
  }
  return sizes;
}

// —— 2 分批 ——

function planBatches(db, { channels, sets, sizes, orderCount, maxLinkedRows, batchRows }) {
  const checked = channels.filter((channel) => channel.checked).map(({ id }) => id).join() || 'NULL';
  db.exec(`INSERT INTO scratch.one_keys (key) SELECT DISTINCT key FROM scratch.match_keys WHERE key LIKE '%|1|%' ORDER BY key;
    INSERT INTO scratch.match_keys (key, node) SELECT ${fourSql('o')}, r.n FROM scratch.order_ranks r CROSS JOIN orders o ON o.seq = r.seq WHERE o.ch IN (${checked}) AND o.sell_amt IS NOT NULL AND o.buy_amt IS NOT NULL`);
  for (const side of SIDES) {
    const key = `o.ch || '|1|${side}|' || o.${side}_cur || ' ' || o.${side}_amt`;
    db.exec(`INSERT INTO scratch.match_keys (key, node) SELECT ${key}, r.n FROM scratch.order_ranks r CROSS JOIN orders o ON o.seq = r.seq WHERE o.${side}_amt IS NOT NULL AND EXISTS (SELECT 1 FROM scratch.one_keys k WHERE k.key = ${key})`);
  }
  joinByKey(sets, db.prepare('SELECT key, node AS n FROM scratch.match_keys ORDER BY key').iterate());
  const nodes = orderCount + sizes.length; // 0 不用；1 … orderCount 是平盘单，后面是流水组
  const weight = new Int32Array(nodes);
  const kinds = new Uint8Array(nodes); // 1 有平盘单，2 有流水
  for (let node = 1; node < nodes; node += 1) { const root = sets.find(node); weight[root] += node <= orderCount ? 1 : sizes[node - orderCount]; kinds[root] |= node <= orderCount ? 1 : 2; }
  const batchOf = new Int32Array(nodes);
  const open = new Map(); // 渠道 → 正在凑的一批
  const insertOrder = db.prepare('INSERT INTO scratch.batch_orders (batch, n, seq) VALUES (?, ?, ?)');
  const insertGroup = db.prepare('INSERT INTO scratch.batch_groups (batch, grp) VALUES (?, ?)');
  let batches = 0;
  for (const { n, seq, ch } of db.prepare('SELECT n, seq, ch FROM scratch.order_ranks ORDER BY n').iterate()) {
    const root = sets.find(n);
    if (kinds[root] !== 3) continue;
    if (!batchOf[root]) {
      if (weight[root] > maxLinkedRows) throw new Error(`换汇渠道「${channels.find(({ id }) => id === ch).name}」里币种金额相同、互相分不开的平盘单与流水有 ${weight[root]} 条，超过一次能处理的 ${maxLinkedRows} 条，请把账期或渠道分开运行`);
      let current = open.get(ch);
      if (!current || current.rows + weight[root] > batchRows) { batches += 1; current = { batch: batches, rows: 0 }; open.set(ch, current); }
      current.rows += weight[root];
      batchOf[root] = current.batch;
    }
    insertOrder.run(batchOf[root], n, seq);
  }
  for (let grp = 1; grp < sizes.length; grp += 1) { const batch = batchOf[sets.find(orderCount + grp)]; if (batch) insertGroup.run(batch, grp); }
}

// —— 3 逐批配对 ——

// 平盘单的先后，与人工取消过、两头这次都在的配对。试配原主对账ID（prior-origin.js）也要用，先于 pairAll 做。
function prepareOrders(db) {
  db.exec(`INSERT INTO scratch.order_ranks (seq, ch) SELECT seq, ch FROM orders WHERE kind = '${KIND.MATCHING}' ORDER BY order_no, biz_id, seq;
    CREATE UNIQUE INDEX scratch.order_ranks_seq ON order_ranks (seq);
    INSERT OR IGNORE INTO scratch.run_vetoes (n, flow) SELECT r.n, f.id FROM vetoes v CROSS JOIN orders o ON o.biz_id = v.order_biz AND o.kind = '${KIND.MATCHING}' CROSS JOIN scratch.order_ranks r ON r.seq = o.seq
      CROSS JOIN flows f ON f.biz_id = v.flow_biz WHERE v.active = 1`);
}
function createOrderReader(db, channels) {
  const has = (table) => Boolean(db.prepare(`SELECT 1 FROM scratch.${table} LIMIT 1`).get());
  const lookups = { prior: has('order_prior') && db.prepare('SELECT side, holders FROM scratch.order_prior WHERE seq = ?'), pointed: has('pointed') && db.prepare('SELECT side FROM scratch.pointed WHERE seq = ?'),
    refs: has('order_refs') && db.prepare('SELECT rid FROM scratch.order_refs WHERE seq = ? ORDER BY rid'), vetoes: has('run_vetoes') && db.prepare('SELECT flow FROM scratch.run_vetoes WHERE n = ? ORDER BY flow'),
    shadows: has('shadows') && db.prepare('SELECT side FROM scratch.shadows WHERE key = ?') };
  const sidesOf = new Map(channels.map(({ id, sides }) => [id, sides]));
  const all = (name, key) => (lookups[name] ? lookups[name].all(key) : []);
  return {
    orderOf(row) {
      const [need, holders, pointed] = [{}, { sell: [], buy: [] }, { sell: false, buy: false }];
      for (const side of SIDES) need[side] = row.bad === '' && sidesOf.get(row.ch).includes(side);
      for (const prior of all('prior', row.seq)) { need[prior.side] = false; holders[prior.side] = JSON.parse(prior.holders); }
      for (const { side } of all('pointed', row.seq)) pointed[side] = true;
      return { id: row.n, no: row.no, sell: { cur: row.sell_cur, raw: row.sell_raw, amt: row.sell_amt }, buy: { cur: row.buy_cur, raw: row.buy_raw, amt: row.buy_amt },
        days: { settle: row.settle, bill: row.bill, trade: row.trade, create: row.created, sellValue: row.sell_value, buyValue: row.buy_value }, need, holders, pointed,
        mainId: row.shared ? '' : row.main_id, refs: all('refs', row.seq).map(({ rid }) => rid) };
    },
    vetoesOf: (n) => all('vetoes', n).map(({ flow }) => ({ order: n, row: flow })),
    shadowsOf: (ch, { sell, buy }) => (sell.amt === null || buy.amt === null ? [] : all('shadows', fourKey(ch, sell, buy)).map(({ side }) => ({ side, sell, buy })))
  };
}
const ORDER_COLUMNS = 'o.seq, o.ch, o.order_no AS no, o.sell_cur, o.sell_raw, o.sell_amt, o.buy_cur, o.buy_raw, o.buy_amt, o.settle, o.bill, o.trade, o.created, o.sell_value, o.buy_value, o.main_id, o.bad';

const CLEAR = Object.freeze({ unclear: Object.freeze([]), unclearTotal: 0 });
const bizIdOf = (piece) => piece.rows.map((row) => row.bizId).sort()[0];
// 只认一行的几行，写原因以前排好，最前面的当代表：有字段规则指到平盘单的在前；再看离金额相同、这一边还空着的平盘单（orders）最近差几天，在范围内的在前；都一样的按 BizId。
function sortRepeats({ tickets, blocks }, { profile, orders }) {
  // 几张单共用的那一笔只会有一行可选，不用排。
  const repeated = [...tickets, ...blocks.flatMap((block) => block.tickets)].flatMap(({ units }) => SIDES.map((side) => units[side])).filter((unit) => unit && unit.alts.length > 1);
  if (!repeated.length) return;
  const daysOf = new Map(); // 边、币种、金额 → 平盘单的几种日期
  for (const { side, order } of orders) {
    const key = `${side} ${order[side].cur} ${order[side].amt}`;
    if (!daysOf.has(key)) daysOf.set(key, new Map());
    daysOf.get(key).set(Object.values(order.days).join(), order.days);
  }
  const gaps = createGaps(profile);
  const compare = (left, right) => (left === null || right === null ? Number(left === null) - Number(right === null) : Number(right.isIn) - Number(left.isIn) || better(left, right, profile.direction));
  const nearestOf = (side, { rows }, targets) => targets.reduce((best, days) => {
    const found = combineGaps(rows.map((row) => gaps.rowGap(side, row, days)));
    const near = { isIn: found !== null, ...(found || combineGaps(rows.map((row) => gaps.freeGap(side, row, days)))) };
    return compare(near, best) < 0 ? near : best;
  }, null);
  for (const unit of repeated) {
    const list = unit.alts.map((piece) => ({ piece, isRuled: piece.rows.every((row) => row.rule), bizId: bizIdOf(piece), targets: [...(daysOf.get(`${unit.side} ${unit.cur} ${piece.fee}`) || new Map()).values()] }));
    const isMany = list.reduce((sum, { targets }) => sum + targets.length, 0) > MAX_COMPARED;
    for (const item of list) item.near = isMany ? null : nearestOf(unit.side, item.piece, item.targets);
    unit.alts = list.sort((left, right) => Number(right.isRuled) - Number(left.isRuled) || compare(left.near, right.near) || (left.bizId < right.bizId ? -1 : 1)).map(({ piece }) => piece);
  }
}

// 没有配上的一笔。只认一行的，排在最前的那个 Piece 当代表（先要做 sortRepeats），其余算多出来的。
function createOpenWriter(db) {
  const insertUnit = db.prepare('INSERT INTO scratch.open_units (ch, side, block, data) VALUES (?, ?, ?, ?)');
  const insertBlock = db.prepare('INSERT INTO scratch.open_blocks (ch, data) VALUES (?, ?)');
  const insertGap = db.prepare('INSERT INTO flow_gaps (flow, auto, active, reason, note) VALUES (?, 1, 1, ?, ?)');
  const repeat = (unit, kept, note) => { for (const piece of unit.alts) if (piece !== kept) for (const { id } of piece.rows) insertGap.run(id, REASON.REPEAT, note); };
  const noteOf = (kept) => `与流水 ${bizIdOf(kept)} 是同一笔，只认一行`;
  const firstOf = ({ alts: [piece] }) => piece;
  // infoFor(amt)：含费合计是 amt 时的其余各项。几行的手续费不同时，金额用当代表的那一行自己的，别的每种也各取一行另记（isTwin）。
  function open(ch, unit, infoFor, block = null) {
    const kept = firstOf(unit);
    repeat(unit, kept, noteOf(kept));
    const firsts = new Map(); // 含费合计 → 其中排在最前的
    for (const piece of unit.alts) if (!firsts.has(piece.fee)) firsts.set(piece.fee, piece);
    for (const piece of firsts.values()) {
      const amt = unit.alts.length === 1 ? unit.amt : piece.fee;
      insertUnit.run(ch, unit.side, block, JSON.stringify({ rows: piece.rows.map(({ id }) => id), cur: unit.cur, amt, gross: sumAmounts(piece.rows.map((row) => row.amt)), ...infoFor(amt), isTwin: piece !== kept }));
    }
  }
  const infoOf = (ticket, side) => (amt) => {
    const other = otherSide(side);
    const { cur } = ticket.units[side];
    // 调拨单两边都有流水时，另一边可能是流水的，也可能是网关单上的；自己这一边不是这笔流水的那一项不算。
    const others = new Map(ticket.keys.filter((key) => key[other] && key[side] && key[side].cur === cur && key[side].amt === amt).map((key) => [`${key[other].cur} ${key[other].amt}`, key[other]]));
    return { identity: ticket.identity, others: [...others.values()], otherCur: ticket.otherCur, choices: ticket.choices.map((key) => key[other]), bound: ticket.bound, boundNote: ticket.boundNote,
      partner: ticket.units[other] ? firstOf(ticket.units[other]).rows[0].id : null };
  };
  function blockData({ tickets, shared, isCrowded, total }, order) {
    const rowsOf = (unitAt) => Object.fromEntries(SIDES.map((side) => { const unit = unitAt(side); return [side, unit ? firstOf(unit).rows.map(({ id }) => id) : []]; }));
    // 按合计找的一边：各笔流水的代表行合起来（各种搭配里，写原因用的是这一种）。
    const totalRows = (side) => (total.units[side] ? [...tickets.map(({ units }) => units[side]).filter(Boolean), ...shared.filter((item) => item.side === side).map(({ unit }) => unit)].flatMap((unit) => firstOf(unit).rows)
      .sort((left, right) => (left.bizId < right.bizId ? -1 : left.bizId > right.bizId ? 1 : left.id - right.id)).map(({ id }) => id) : []);
    const parts = tickets.map(({ identity, orders: [{ no }], units, keys: [{ sell, buy }], bound, boundNote }, index) => ({ identity, no, sell, buy, bound, boundNote,
      rows: rowsOf((side) => units[side] || shared.find((item) => item.side === side && item.members.includes(index))?.unit) }));
    const totals = shared.map(({ side, unit, members }) => {
      const list = members.map((index) => tickets[index].orders[0][side]);
      return { side, nos: members.map((index) => parts[index].no), cur: unit.cur, amt: unit.amt, gross: sumAmounts(firstOf(unit).rows.map(({ amt }) => amt)), sum: list.every(({ cur }) => cur === unit.cur) ? sumAmounts(list.map(({ amt }) => amt)) : null };
    });
    return { parts, isCrowded, uneven: totals.find(({ sum, amt }) => sum !== amt) || null, total: total && { identity: total.identity, sell: total.keys[0].sell, buy: total.keys[0].buy, rows: Object.fromEntries(SIDES.map((side) => [side, totalRows(side)])), rest: total.rest.map((unit) => ({ side: unit.side, rows: firstOf(unit).rows.map(({ id }) => id) })) }, order };
  }
  return {
    // 归好的一组里没有配上的。matched：票 id 与边 → { order, rows }；unclear：票 id → { unclear, unclearTotal }；done：配上了的 Block → 平盘单 rank（按合计的只有一张）。
    write(ch, { tickets, blocks }, matched = new Map(), unclear = new Map(), done = new Map()) {
      const settle = (ticket, side, unit) => {
        const found = matched.get(`${ticket.id} ${side}`);
        if (!found) { const other = matched.get(`${ticket.id} ${otherSide(side)}`); open(ch, unit, (amt) => ({ ...infoOf(ticket, side)(amt), order: other ? other.order : null, ...(unclear.get(ticket.id) || CLEAR) })); return; }
        const kept = unit.alts.find((piece) => piece.rows.some(({ id }) => found.rows.includes(id)));
        repeat(unit, kept, noteOf(kept));
      };
      for (const ticket of tickets) for (const side of SIDES) if (ticket.units[side]) settle(ticket, side, ticket.units[side]);
      for (const block of blocks) {
        // 按合计配上的，只有各张单都有流水的那几边用掉了，别的照样没有配上。
        let id = null;
        const settleShared = (unit, infoFor) => {
          const kept = done.has(block.id) && unit.alts.find((piece) => piece.rows.some(({ id }) => matched.has(id)));
          if (kept) { repeat(unit, kept, noteOf(kept)); return; }
          if (id === null) id = insertBlock.run(ch, JSON.stringify(blockData(block, done.get(block.id) ?? null))).lastInsertRowid;
          open(ch, unit, (amt) => ({ order: null, ...CLEAR, ...infoFor(amt) }), id);
        };
        for (const ticket of block.tickets) for (const side of SIDES) if (ticket.units[side]) settleShared(ticket.units[side], infoOf(ticket, side));
        for (const { unit } of block.shared) settleShared(unit, () => ({ identity: '', others: [], otherCur: '', choices: [], bound: null, partner: null }));
      }
    }
  };
}

function matchBatches(db, { channels, readers, checkCancel }) {
  const profileOf = new Map(channels.map(({ id, profile }) => [id, profile]));
  const ruledSides = new Set(channels.flatMap(({ id, rules }) => rules.map(({ side }) => `${id} ${side}`)));
  const orderReader = createOrderReader(db, channels);
  const writer = createOpenWriter(db);
  const insertPair = db.prepare('INSERT INTO pairs (oseq, side, flow, auto, active, hit, source, four, gap, many, identity, rule, note) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?)');
  const orders = db.prepare(`SELECT b.batch, b.n, ${ORDER_COLUMNS}, x.main_id IS NOT NULL AS shared FROM scratch.batch_orders b CROSS JOIN orders o ON o.seq = b.seq
    LEFT JOIN scratch.shared_ids x ON x.ch = o.ch AND x.main_id = o.main_id ORDER BY b.batch, b.n`).iterate();
  const flows = groupRows(db.prepare(`SELECT b.batch, b.grp, ${FLOW_COLUMNS} FROM scratch.batch_groups b CROSS JOIN scratch.flow_groups g ON g.grp = b.grp CROSS JOIN flows f ON f.id = g.flow AND ${IS_MATCHING}
    LEFT JOIN scratch.flow_rules r ON r.flow = f.id ORDER BY b.batch, b.grp, g.n`).iterate(), (row) => row.batch);
  for (const [batch, orderRows] of groupRows(orders, (row) => row.batch)) {
    checkCancel();
    const { value: [flowBatch, flowRows] } = flows.next();
    if (flowBatch !== batch) throw new Error('平盘单与流水的分批对不上，请重新运行');
    const [{ ch }] = orderRows;
    const list = orderRows.map(orderReader.orderOf);
    const seqOf = new Map(orderRows.map(({ n, seq }) => [n, seq]));
    const bundled = { tickets: [], blocks: [], pools: [] };
    for (const [, rows] of groupRows(flowRows, (row) => row.grp)) { const found = readers.bundleGroup(rows); for (const [name, items] of Object.entries(bundled)) for (const item of found[name]) items.push(item); }
    const tickets = dealPools(bundled, list);
    const { blocks } = bundled;
    numberTickets({ tickets, blocks });
    const { pairs, ambiguous } = matchGroup({ profile: profileOf.get(ch), orders: list, tickets, blocks, shadows: list.flatMap((order) => orderReader.shadowsOf(ch, order)), vetoes: list.flatMap(({ id }) => orderReader.vetoesOf(id)) });
    const ruleOf = new Map(flowRows.filter(({ lid }) => lid !== null).map((row) => [row.id, row.lid]));
    const matched = new Map();
    const done = new Map();
    for (const { order, ticket, side, rows, exact, gap, step, stage, many, block, identity } of pairs) {
      matched.set(`${ticket} ${side}`, { order, rows });
      if (block !== null) { done.set(block, order); for (const id of rows) matched.set(id, true); }
      for (const flow of rows) insertPair.run(seqOf.get(order), side, flow, exact ? HIT.EXACT : HIT.FUZZY, step, stage === 'four' ? 1 : 0, gap, many ? 1 : 0, identity, step === SOURCE.RULE && ruleOf.has(flow) ? readers.ruleNumber(ruleOf.get(flow)) : null,
          step === SOURCE.DATE && ruledSides.has(`${ch} ${side}`) ? '字段规则没对上' : '');
    }
    const used = new Set(pairs.map(({ order, side }) => `${order} ${side}`));
    sortRepeats({ tickets, blocks }, { profile: profileOf.get(ch), orders: list.flatMap((order) => SIDES.filter((side) => order.need[side] && !used.has(`${order.id} ${side}`)).map((side) => ({ side, order }))) });
    writer.write(ch, { tickets, blocks }, matched, new Map(ambiguous.map((item) => [item.ticket, { unclear: item.orders, unclearTotal: item.total }])), done);
  }
  // 渠道里没有任何平盘单可以配的那些组。
  db.exec('INSERT INTO scratch.grouped (grp) SELECT grp FROM scratch.batch_groups ORDER BY grp');
  let count = 0;
  for (const [, rows] of groupRows(db.prepare(`SELECT g.grp, ${FLOW_COLUMNS} FROM scratch.flow_groups g CROSS JOIN flows f ON f.id = g.flow AND ${IS_MATCHING} LEFT JOIN scratch.flow_rules r ON r.flow = f.id
    WHERE NOT EXISTS (SELECT 1 FROM scratch.grouped x WHERE x.grp = g.grp) ORDER BY g.grp, g.n`).iterate(), (row) => row.grp)) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const bundled = readers.bundleGroup(rows);
    const found = { tickets: dealPools(bundled, []), blocks: bundled.blocks };
    numberTickets(found);
    sortRepeats(found, { profile: profileOf.get(rows[0].ch), orders: [] });
    writer.write(rows[0].ch, found);
  }
}

// 先要做 prepareOrders。
function pairAll(db, { channels, checkCancel, batchRows = BATCH_ROWS, maxLinkedRows = MAX_LINKED_ROWS }) {
  closeSplits(db);
  closeBrokenBills(db);
  // 不进归笔的：方向或种类不对、分在几个渠道、可能重复、以前的批次已配（held）。沿用的已经写进 pairs。
  db.exec(`INSERT INTO flow_gaps (flow, auto, active, reason, note, held) SELECT id, 1, 1, bad, bad_note, EXISTS (SELECT 1 FROM scratch.flow_prior x WHERE x.flow = flows.id) FROM flows WHERE kind = '${KIND.MATCHING}' AND NOT (${IN_BUNDLE})
      AND NOT EXISTS (SELECT 1 FROM scratch.flow_prior x WHERE x.flow = flows.id AND x.state = 'carry') ORDER BY id`);
  const orderCount = db.prepare('SELECT COUNT(*) AS n FROM scratch.order_ranks').get().n;
  const groups = groupFlows(db, { channels, maxLinkedRows });
  const sets = createSets(orderCount + groups + 1);
  const readers = createReaders(db, channels.flatMap((channel) => channel.rules));
  prepareShadows(db, { readers, checkCancel });
  const sizes = bundleAll(db, { readers, orderCount, groups, sets, checkCancel });
  planBatches(db, { channels, sets, sizes, orderCount, batchRows, maxLinkedRows });
  matchBatches(db, { channels, readers, checkCancel });
}

module.exports = { SCRATCH_DDL, BATCH_ROWS, MAX_LINKED_ROWS, FLOW_COLUMNS, ORDER_COLUMNS, createSets, joinByKey, fourKey, isBundled, createReaders, createOrderReader, prepareOrders, pairAll };
