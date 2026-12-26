'use strict';

// 平盘对账数据匹配·查不平原因用的中间表与读法（在后台线程运行，只给写说明用，spec §4.10）：平盘单的各边、没有配上的流水、不参加配对的流水都按币种金额排好，供 explain.js 找最接近的对方。
// 同金额的可能很多，每次最多看 LIMIT 个（还空着的在前）；都按业务订单号、BizId 排，不随各行的先后变。
const { SIDES, otherSide, HIT, KIND, REASON } = require('../../../backend/position-recon/data-matching/definitions');
const { createGaps, combineGaps } = require('../../../backend/position-recon/data-matching/dates');
const { NAMES, listNames } = require('../../../backend/position-recon/data-matching/reasons');
const { sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { subtractCanonicalDecimals } = require('../../financial-decimal');
const { groupRows } = require('../fund-nature/scan');

const LIMIT = 8;
const CACHED = 1000;
const TRANSFER = 'transfer:';
const IDLE = Object.freeze({ PRIOR: 0, BLOCKED: 1, PENDING: 2, TAKEN: 3, DONE: 4 });
const IS_DONE = `kind IN ('${KIND.WRITTEN_OFF}', '${KIND.PROCESSED}')`;

// order_money、unit_money：平盘单的一边、没有配上的一笔流水，按这一边与另一边的币种金额查（不知道的写空；共用流水的，写它那几张网关单各自的，与按合计找的）。
// unit_others、order_others 反过来，先按另一边查，再按这一边的金额（size）找差得最少的；order_others 只有 unit_others 问得到的那些。
// 只比得了一边、有手续费的流水，在 unit_others 里 other_amt 为空，size 是发生额。
// state：平盘单的这一边 0 空着，1 配给了只比一边的流水，2 配上了，3 配上了、流水自己的金额却不一定与它相同（odd_flows），4 不能自动配或以前配过。
// odd_flows、odd_sides：几张平盘单共用的、人工归组的流水，与它们配给的平盘单的一边。
// unit_targets：这一笔的另一边已经配给了哪张平盘单；unit_flows：流水在哪一笔里，amt 是那一笔的金额。
// idle_money：不参加配对的流水。kind 见 IDLE：以前的批次已配、前几步已经写了不平原因的其他流水、第②步待确认、odd_flows、第①步已经处理掉的；只留还空着的平盘单问得到的。自己的币种金额一条（手续费认不出的用发生额），它对着的网关单上的另一条（via 是单号）。
// 没有网关单的合并账单，同一笔的几行另按合计写一条，id 是其中一行，各行在 idle_bills 里。
// done_orders：第①步已经处理掉的平盘单，只留没有配上的流水问得到的。
const SCRATCH_DDL = `
  CREATE TABLE scratch.order_money (ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, state INTEGER NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL,
    n INTEGER NOT NULL, PRIMARY KEY (ch, side, cur, amt, state, other_cur, other_amt, n)) WITHOUT ROWID;
  CREATE TABLE scratch.unit_money (ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, biz_id TEXT NOT NULL, id INTEGER NOT NULL,
    PRIMARY KEY (ch, side, cur, amt, other_cur, other_amt, biz_id, id)) WITHOUT ROWID;
  CREATE TABLE scratch.unit_others (ch INTEGER NOT NULL, side TEXT NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, cur TEXT NOT NULL, size REAL NOT NULL, biz_id TEXT NOT NULL, id INTEGER NOT NULL, amt TEXT NOT NULL,
    PRIMARY KEY (ch, side, other_cur, other_amt, cur, size, biz_id, id)) WITHOUT ROWID;
  CREATE TABLE scratch.order_others (ch INTEGER NOT NULL, side TEXT NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, cur TEXT NOT NULL, is_open INTEGER NOT NULL, size REAL NOT NULL, n INTEGER NOT NULL,
    PRIMARY KEY (ch, side, other_cur, other_amt, cur, is_open, size, n)) WITHOUT ROWID;
  CREATE TABLE scratch.unit_targets (n INTEGER NOT NULL, side TEXT NOT NULL, biz_id TEXT NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (n, side, biz_id, id)) WITHOUT ROWID;
  CREATE TABLE scratch.unit_flows (flow INTEGER PRIMARY KEY, id INTEGER NOT NULL, amt TEXT NOT NULL);
  CREATE TABLE scratch.idle_money (ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, kind INTEGER NOT NULL, via TEXT NOT NULL,
    biz_id TEXT NOT NULL, id INTEGER NOT NULL, is_bill INTEGER NOT NULL, PRIMARY KEY (ch, side, cur, amt, other_cur, other_amt, kind, via, biz_id, id, is_bill)) WITHOUT ROWID;
  CREATE TABLE scratch.idle (flow INTEGER PRIMARY KEY, kind INTEGER NOT NULL);
  CREATE TABLE scratch.idle_bills (id INTEGER NOT NULL, flow INTEGER NOT NULL, PRIMARY KEY (id, flow)) WITHOUT ROWID;
  CREATE TABLE scratch.done_orders (ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, seq INTEGER NOT NULL,
    PRIMARY KEY (ch, side, cur, amt, other_cur, other_amt, kind, name, seq)) WITHOUT ROWID;
  CREATE TABLE scratch.odd_flows (flow INTEGER PRIMARY KEY);
  CREATE TABLE scratch.odd_sides (n INTEGER NOT NULL, side TEXT NOT NULL, PRIMARY KEY (n, side)) WITHOUT ROWID;
  CREATE TABLE scratch.open_orders (n INTEGER NOT NULL, side TEXT NOT NULL, PRIMARY KEY (n, side)) WITHOUT ROWID`;

const isSame = (left, right) => left.cur === right.cur && left.amt === right.amt;
const namesOf = (rows) => listNames(rows.map(({ name }) => name), rows[0]?.total ?? 0);
function cached(read) {
  const kept = new Map();
  return (key, ...rest) => {
    if (!kept.has(key)) {
      if (kept.size >= CACHED) kept.clear();
      kept.set(key, read(key, ...rest));
    }
    return kept.get(key);
  };
}
const createBlockReader = (db) => { const read = db.prepare('SELECT ch, data FROM scratch.open_blocks WHERE id = ?'); return cached((id) => { const { ch, data } = read.get(id); return { ch, ...JSON.parse(data) }; }); };

// scratch.open_orders 须已写好。
function fillTables(db) {
  db.exec(`INSERT INTO scratch.odd_flows (flow) SELECT flow FROM pairs WHERE active = 1 AND hit = '${HIT.MANUAL}' UNION SELECT flow FROM pairs WHERE active = 1 GROUP BY flow HAVING COUNT(DISTINCT oseq) > 1;
    INSERT INTO scratch.odd_sides (n, side) SELECT DISTINCT r.n, p.side FROM scratch.odd_flows x CROSS JOIN pairs p ON p.flow = x.flow AND p.active = 1 CROSS JOIN scratch.order_ranks r ON r.seq = p.oseq`);
  const isIn = (table, side) => `EXISTS (SELECT 1 FROM scratch.${table} x WHERE x.n = r.n AND x.side = '${side}')`;
  const orderMoney = (side) => { const other = otherSide(side); return `SELECT r.ch, '${side}', o.${side}_cur, COALESCE(o.${side}_amt, ''), CASE WHEN ${isIn('open_orders', side)} THEN 0 WHEN ${isIn('odd_sides', side)} THEN 3
    ELSE COALESCE((SELECT 1 + MAX(p.four) FROM pairs p WHERE p.oseq = o.seq AND p.side = '${side}' AND p.active = 1), 4) END, o.${other}_cur, COALESCE(o.${other}_amt, ''), r.n FROM scratch.order_ranks r CROSS JOIN orders o ON o.seq = r.seq`; };
  // 一行流水对着几张网关单的，有金额等于它的只认那几张；都不等的，自己的金额对另一边的合计（idleTotals），各张网关单的也都算。
  const ownAmt = "CASE f.fee WHEN '' THEN f.amt ELSE f.fee END";
  const isOf = (link, side) => `${link}.${side}_cur = f.cur AND ${link}.${side}_amt IN (f.fee, f.amt)`;
  const idleFlows = (side) => `FROM scratch.idle x CROSS JOIN flows f ON f.id = x.flow AND f.side = '${side}' AND f.cur <> '' AND f.amt IS NOT NULL`;
  const idleMoney = (side) => {
    const other = otherSide(side);
    const [own, linked] = [`f.cur, ${ownAmt}`, `${idleFlows(side)} CROSS JOIN links l ON l.link = f.link WHERE f.link <> ''`];
    return [`SELECT f.ch AS ch, f.side AS side, f.cur AS cur, ${ownAmt} AS amt, '', '', x.kind, '', f.biz_id, f.id, 0 ${idleFlows(side)} WHERE f.link = ''`,
      `SELECT f.ch, f.side, ${own}, l.${other}_cur, COALESCE(l.${other}_amt, ''), x.kind, '', f.biz_id, f.id, 0 ${linked} AND ((${isOf('l', side)}) OR (SELECT COUNT(*) FROM links m WHERE m.link = f.link) = 1)`,
      `SELECT f.ch, f.side, l.${side}_cur, l.${side}_amt, l.${other}_cur, COALESCE(l.${other}_amt, ''), x.kind, l.order_no, f.biz_id, f.id, 0 ${linked} AND l.${side}_amt IS NOT NULL
        AND ((${isOf('l', side)}) OR NOT EXISTS (SELECT 1 FROM links m WHERE m.link = f.link AND ${isOf('m', side)}))`].join(' UNION ALL ');
  };
  const insertIdle = 'INSERT OR IGNORE INTO scratch.idle_money (ch, side, cur, amt, other_cur, other_amt, kind, via, biz_id, id, is_bill)';
  db.exec(`INSERT INTO scratch.order_money (ch, side, cur, amt, state, other_cur, other_amt, n) ${SIDES.map(orderMoney).join(' UNION ALL ')} ORDER BY 1, 2, 3, 4, 5, 6, 7, 8;
    INSERT INTO scratch.idle (flow, kind) SELECT flow, CASE reason WHEN '${REASON.PRIOR}' THEN ${IDLE.PRIOR} ELSE ${IDLE.BLOCKED} END FROM flow_gaps UNION ALL SELECT id, ${IDLE.PENDING} FROM flows WHERE kind = '${KIND.PENDING}' AND ch <> 0
      UNION ALL SELECT flow, ${IDLE.TAKEN} FROM scratch.odd_flows UNION ALL SELECT id, ${IDLE.DONE} FROM flows WHERE ${IS_DONE} AND ch <> 0 ORDER BY 1;
    ${insertIdle} SELECT * FROM (${SIDES.map(idleMoney).join(' UNION ALL ')}) t WHERE EXISTS (SELECT 1 FROM scratch.order_money m WHERE m.ch = t.ch AND m.side = t.side AND m.cur = t.cur AND m.amt = t.amt AND m.state = 0)
      ORDER BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10`);
  const addIdle = db.prepare(`${insertIdle} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const totalOf = (list) => (list.some(({ amt }) => amt === null) ? '' : sumAmounts(list.map(({ amt }) => amt)));
  const linksOf = Object.fromEntries(SIDES.map((side) => [side, db.prepare(`SELECT ${side}_cur AS cur, ${side}_amt AS amt FROM links WHERE link = ?`)]));
  for (const side of SIDES) {
    // 对着几张网关单、哪张的金额都不等于它的。
    for (const row of db.prepare(`SELECT f.id, f.ch, f.biz_id AS bizId, f.cur, ${ownAmt} AS amt, f.link, x.kind ${idleFlows(side)} WHERE f.link <> '' AND (SELECT COUNT(*) FROM links m WHERE m.link = f.link) > 1
        AND NOT EXISTS (SELECT 1 FROM links m WHERE m.link = f.link AND ${isOf('m', side)})`).iterate()) {
      const others = linksOf[otherSide(side)].all(row.link);
      const [{ cur }] = others;
      addIdle.run(row.ch, side, row.cur, row.amt, ...(others.every((item) => item.cur === cur) ? [cur, totalOf(others)] : ['', '']), row.kind, '', row.bizId, row.id, 0);
    }
    // 没有网关单的合并账单。
    const insertBill = db.prepare('INSERT OR IGNORE INTO scratch.idle_bills (id, flow) VALUES (?, ?)');
    const bills = db.prepare(`SELECT f.id, f.ch, f.biz_id AS bizId, f.cur, ${ownAmt} AS amt, f.recon_id AS reconId, f.bank_key AS bank, x.kind ${idleFlows(side)} WHERE f.link = '' AND f.merged = 1 AND f.recon_id <> ''
      ORDER BY f.ch, f.cur, f.recon_id, f.bank_key, x.kind, f.biz_id, f.id`).iterate();
    for (const [, rows] of groupRows(bills, ({ ch, cur, reconId, bank, kind }) => JSON.stringify([ch, cur, reconId, bank, kind]))) {
      if (rows.length === 1) continue;
      const [{ id, ch, cur, kind, bizId }] = rows;
      addIdle.run(ch, side, cur, totalOf(rows), '', '', kind, '', bizId, id, 1);
      for (const row of rows) insertBill.run(id, row.id);
    }
  }
  const insertUnit = db.prepare('INSERT OR IGNORE INTO scratch.unit_money (ch, side, cur, amt, other_cur, other_amt, biz_id, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insertOther = db.prepare('INSERT OR IGNORE INTO scratch.unit_others (ch, side, other_cur, other_amt, cur, size, biz_id, id, amt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insertTarget = db.prepare('INSERT OR IGNORE INTO scratch.unit_targets (n, side, biz_id, id) VALUES (?, ?, ?, ?)');
  const insertFlow = db.prepare('INSERT INTO scratch.unit_flows (flow, id, amt) VALUES (?, ?, ?)');
  const bizIdOf = db.prepare('SELECT biz_id AS bizId FROM flows WHERE id = ?');
  const blockAt = createBlockReader(db);
  for (const { id, ch, side, block, data } of db.prepare('SELECT id, ch, side, block, data FROM scratch.open_units ORDER BY id').iterate()) {
    const unit = JSON.parse(data);
    const { bizId } = bizIdOf.get(unit.rows[0]);
    for (const flow of unit.rows) insertFlow.run(flow, id, unit.amt);
    const add = (own, other) => {
      insertUnit.run(ch, side, own.cur, own.amt, other.cur, other.amt, bizId, id);
      if (other.amt) insertOther.run(ch, side, other.cur, other.amt, own.cur, Number(own.amt), bizId, id, own.amt);
    };
    const target = (n) => { if (n !== null && n > 0) insertTarget.run(n, side, bizId, id); };
    if (block !== null) {
      const { parts, total, order } = blockAt(block);
      const own = parts.filter(({ rows }) => rows[side].includes(unit.rows[0]));
      for (const part of total && total.rows[side].includes(unit.rows[0]) ? [...own, total] : own) add(part[side], part[otherSide(side)]);
      for (const n of [order, ...own.map(({ bound }) => bound)]) target(n);
      continue;
    }
    const others = [...unit.others, ...unit.choices];
    for (const other of others.length ? others : [{ cur: unit.otherCur, amt: '' }]) add(unit, other);
    if (!others.length && unit.gross !== unit.amt) insertOther.run(ch, side, unit.otherCur, '', unit.cur, Number(unit.gross), bizId, id, unit.amt);
    target(unit.order ?? unit.bound);
  }
  db.exec(`INSERT INTO scratch.done_orders (ch, side, cur, amt, other_cur, other_amt, kind, name, seq) SELECT * FROM (${SIDES.map((side) => `SELECT ch AS ch, '${side}' AS side, ${side}_cur AS cur, ${side}_amt AS amt, ${otherSide(side)}_cur, COALESCE(${otherSide(side)}_amt, ''), kind,
      CASE WHEN order_no <> '' THEN order_no ELSE biz_id END, seq FROM orders WHERE ${IS_DONE} AND ${side}_amt IS NOT NULL`).join(' UNION ALL ')}) t WHERE EXISTS (SELECT 1 FROM scratch.unit_money u WHERE u.ch = t.ch AND u.side = t.side AND u.cur = t.cur AND u.amt = t.amt) ORDER BY 1, 2, 3, 4, 5, 6, 7, 8, 9;
    INSERT INTO scratch.order_others (ch, side, other_cur, other_amt, cur, is_open, size, n) SELECT m.ch, m.side, m.other_cur, m.other_amt, m.cur, m.state = 0, CAST(m.amt AS REAL), m.n FROM scratch.order_money m
    WHERE m.amt <> '' AND m.other_amt <> '' AND EXISTS (SELECT 1 FROM scratch.unit_others u WHERE u.ch = m.ch AND u.side = m.side AND u.other_cur = m.other_cur AND u.other_amt = m.other_amt) ORDER BY 1, 2, 3, 4, 5, 6, 7, 8`);
}

function createReader(db, channels) {
  const gapsOf = new Map(channels.map(({ id, profile }) => [id, createGaps(profile)]));
  const statements = {
    order: db.prepare('SELECT r.n, o.* FROM scratch.order_ranks r CROSS JOIN orders o ON o.seq = r.seq WHERE r.n = ?'),
    unit: db.prepare('SELECT ch, side, block, data FROM scratch.open_units WHERE id = ?'), unitOf: db.prepare('SELECT id FROM scratch.unit_flows WHERE flow = ?'),
    flow: db.prepare('SELECT f.id, f.kind, f.biz_id AS bizId, f.side, f.cur, f.amt, f.fee, f.bill, f.value, f.link, r.lid FROM flows f LEFT JOIN scratch.flow_rules r ON r.flow = f.id WHERE f.id = ?'),
    takenOrder: db.prepare(`SELECT '流水 ' || f.biz_id AS name, COUNT(*) OVER () AS total FROM pairs p CROSS JOIN flows f ON f.id = p.flow WHERE p.oseq = ? AND p.side = ? AND p.active = 1 ORDER BY f.biz_id LIMIT ${NAMES}`),
    takenFlow: db.prepare(`SELECT name, COUNT(*) OVER () AS total FROM (SELECT DISTINCT o.seq, '平盘单 ' || CASE WHEN o.order_no <> '' THEN o.order_no ELSE o.biz_id END AS name
      FROM (SELECT ? AS flow UNION SELECT flow FROM scratch.idle_bills WHERE id = ? AND ?) x CROSS JOIN pairs p ON p.flow = x.flow AND p.active = 1 CROSS JOIN orders o ON o.seq = p.oseq) ORDER BY name LIMIT ${NAMES}`),
    billFlows: db.prepare('SELECT flow FROM scratch.idle_bills WHERE id = ? ORDER BY flow'),
    closed: db.prepare(`SELECT 1 FROM order_gaps WHERE oseq = ? AND side = ? AND reason = '${REASON.PRIOR}'`),
    prior: db.prepare('SELECT holders FROM scratch.order_prior WHERE seq = ? AND side = ?'), holders: db.prepare("SELECT DISTINCT identity FROM pairs WHERE oseq = ? AND side = ? AND active = 1 AND identity <> '' ORDER BY identity"),
    couldBe: Object.fromEntries(SIDES.map((side) => [side, db.prepare(`SELECT 1 FROM pairs p CROSS JOIN flows f ON f.id = p.flow WHERE p.oseq = ? AND p.side = ? AND p.active = 1
      AND (f.link = '' OR EXISTS (SELECT 1 FROM links l WHERE l.link = f.link AND l.${otherSide(side)}_cur IN ('', ?))) LIMIT 1`)])),
    gapOf: db.prepare('SELECT reason, note FROM flow_gaps WHERE flow = ?'), vetoed: db.prepare('SELECT 1 FROM scratch.run_vetoes WHERE n = ? AND flow = ?'), pointed: db.prepare('SELECT 1 FROM scratch.pointed WHERE seq = ? AND side = ?'),
    fees: db.prepare("SELECT DISTINCT f.amt, f.fee FROM links l CROSS JOIN links m ON m.key = l.key CROSS JOIN flows f ON f.link = m.link WHERE l.link = ? AND f.link <> '' AND f.amt IS NOT NULL AND f.fee <> '' AND f.fee <> f.amt LIMIT 50")
  };
  const daysOf = (row) => ({ settle: row.settle, bill: row.bill, trade: row.trade, create: row.created, sellValue: row.sell_value, buyValue: row.buy_value });
  const reader = {
    blockAt: createBlockReader(db),
    orderAt(n) {
      const row = statements.order.get(n);
      return { n, seq: row.seq, ch: row.ch, name: `平盘单 ${row.order_no || row.biz_id}`, bad: row.bad, days: daysOf(row), sell: { cur: row.sell_cur, amt: row.sell_amt }, buy: { cur: row.buy_cur, amt: row.buy_amt } };
    },
    unitAt(id) {
      const { ch, side, block, data } = statements.unit.get(id);
      const unit = JSON.parse(data);
      const flows = unit.rows.map((flow) => statements.flow.get(flow));
      return { ...unit, id, ch, side, block, flows, name: `流水 ${flows[0].bizId}${flows.length > 1 ? ` 等 ${flows.length} 行` : ''}` };
    },
    unitOf: (flow) => statements.unitOf.get(flow)?.id ?? null,
    flowAt: (id) => statements.flow.get(id),
    // 不参加配对的一笔流水，连同已经写下的原因（还在第②步待确认的没有）。isBill：没有网关单的合并账单，flows 是同一笔的几行。
    idleAt({ id, isBill = 0 }) {
      const flow = statements.flow.get(id);
      const flows = isBill ? statements.billFlows.all(id).map((row) => statements.flow.get(row.flow)) : [flow];
      return { flow, flows, name: `${flow.bizId}${flows.length > 1 ? ` 等 ${flows.length} 行` : ''}`, ...statements.gapOf.get(id) };
    },
    // 配给了谁，写成名字；没有的为空文本。
    flowsOn: (seq, side) => namesOf(statements.takenOrder.all(seq, side)),
    ordersOn: (id, isBill = 0) => namesOf(statements.takenFlow.all(id, id, isBill)),
    // 配给这张平盘单的流水，另一边的币种可能是 cur（没有网关单、或网关单上没写的算可能）。
    couldBe: (seq, side, cur) => Boolean(statements.couldBe[side].get(seq, side, cur)),
    // 平盘单的这一边由哪几张网关单占着：以前的批次定下的，或这次配上的。
    holdersOf(seq, side) { const prior = statements.prior.get(seq, side); return prior ? JSON.parse(prior.holders) : statements.holders.all(seq, side).map(({ identity }) => identity); },
    isClosed: (seq, side) => Boolean(statements.closed.get(seq, side)),
    isVetoed: (n, flows) => flows.some(({ id }) => statements.vetoed.get(n, id)),
    isPointed: (seq, side) => Boolean(statements.pointed.get(seq, side)),
    // 几行流水与平盘单的这一边相差几天，在不在日期范围内；out：几行里超出范围、相差最多的那一行（日期认不出的最先），与 gap 相同的不另写。ruleOf：按字段规则自己的天数看时，一行流水用的是哪一组。
    datesOf(flows, order, side, ruleOf = null) {
      const gaps = gapsOf.get(order.ch);
      const outside = flows.filter((flow) => (ruleOf ? gaps.ruleGap(side, flow, order.days, ruleOf(flow)) : gaps.rowGap(side, flow, order.days)) === null).map((flow) => ({ bizId: flow.bizId, gap: gaps.freeGap(side, flow, order.days).gap }))
        .sort((left, right) => Number(right.gap === null) - Number(left.gap === null) || Math.abs(right.gap) - Math.abs(left.gap) || (left.bizId < right.bizId ? -1 : 1));
      const { gap } = combineGaps(flows.map((flow) => gaps.freeGap(side, flow, order.days)));
      return { gap, inRange: !outside.length, out: outside.length && outside[0].gap !== gap ? outside[0] : null };
    },
    // 这一笔的手续费，与同一张网关单里别的流水的手续费。
    feesOf(unit) {
      const rows = unit.flows.flatMap(({ link }) => (link === '' ? [] : statements.fees.all(link)));
      return [subtractCanonicalDecimals(unit.amt, unit.gross), ...rows.map(({ amt, fee }) => subtractCanonicalDecimals(fee, amt))];
    }
  };
  return reader;
}

function createLookups(db) {
  const by = (sql, column = 'n') => { const statement = db.prepare(sql); return (...values) => statement.all(...values, LIMIT).map((row) => row[column]); };
  const byMore = (sql) => { const statement = db.prepare(sql); return (more, ...values) => statement.all(...values, LIMIT + more).map(({ n }) => n); };
  const money = 'WHERE ch = ? AND side = ? AND cur = ? AND amt = ?';
  const four = byMore(`SELECT n FROM scratch.order_money ${money} AND state IN (0, 1, 2, 3, 4) AND other_cur = ? AND other_amt = ? ORDER BY state, n LIMIT ?`);
  const one = by(`SELECT n FROM scratch.order_money ${money} ORDER BY state, other_cur, other_amt, n LIMIT ?`);
  const oneOf = by(`SELECT n FROM scratch.order_money ${money} AND state IN (0, 1, 2, 3, 4) AND other_cur = ? ORDER BY state, other_amt, n LIMIT ?`);
  const count = db.prepare(`SELECT COUNT(*) AS n FROM scratch.order_money ${money} AND state IN (0, 1, 2, 3, 4) AND other_cur = ? AND other_amt = ?`);
  const units = by(`SELECT id FROM scratch.unit_money ${money} AND other_cur = ? AND other_amt = ? ORDER BY biz_id, id LIMIT ?`, 'id');
  const unitsByOwn = by(`SELECT id FROM scratch.unit_money ${money} ORDER BY other_cur, other_amt, biz_id, id LIMIT ?`, 'id');
  // 另一边相同、币种相同的里面，这一边的金额比它大的、小的各取最近的几个。
  const around = (columns, table, order, more = '') => {
    const [above, below] = [['>=', ''], ['<', ' DESC']].map(([sign, way]) => db.prepare(`SELECT ${columns} FROM scratch.${table} WHERE ch = ? AND side = ? AND other_cur = ? AND other_amt = ? AND cur = ?${more} AND size ${sign} ? ORDER BY size${way}, ${order} LIMIT ?`));
    return (ch, side, own, other, ...rest) => (other.amt === null || other.amt === '' || own.amt === null ? [] : [above, below].flatMap((statement) => statement.all(ch, side, other.cur, other.amt, own.cur, ...rest, Number(own.amt), LIMIT)));
  };
  const nearUnits = around('id, cur, amt', 'unit_others', 'biz_id, id');
  const gross = db.prepare("SELECT id, cur, amt FROM scratch.unit_others WHERE ch = ? AND side = ? AND other_cur = ? AND other_amt = '' AND cur = ? AND size = ? ORDER BY biz_id, id LIMIT ?");
  const nearOrders = around('n', 'order_others', 'n', ' AND is_open = ?');
  const targets = by('SELECT id FROM scratch.unit_targets WHERE n = ? AND side = ? ORDER BY biz_id, id LIMIT ?', 'id');
  const idle = db.prepare(`SELECT id, via, is_bill AS isBill FROM scratch.idle_money ${money} AND other_cur = ? AND other_amt = ? AND kind = ? ORDER BY via, biz_id, id, is_bill LIMIT ?`);
  // 一张网关单的这一边有哪些流水。
  const linked = by("SELECT DISTINCT f.id, f.biz_id FROM links l CROSS JOIN flows f ON f.link = l.link WHERE l.key = ? AND f.link <> '' AND f.side = ? AND f.ch = ? ORDER BY f.biz_id, f.id LIMIT ?", 'id');
  // 同金额、这一边已经配上的平盘单：四个值都相同的，或流水只比了一边的。流水自己的金额不一定相同的（state 3），另在 idle_money 里按流水查。
  const takenFour = by(`SELECT n FROM scratch.order_money ${money} AND state = 2 AND other_cur = ? AND other_amt = ? ORDER BY n LIMIT ?`);
  const takenOne = by(`SELECT n FROM scratch.order_money ${money} AND state = 1 ORDER BY other_cur, other_amt, n LIMIT ?`);
  const shadow = db.prepare('SELECT 1 FROM scratch.shadows WHERE key = ? AND side = ?');
  const done = db.prepare(`SELECT kind, name, COUNT(*) OVER (PARTITION BY kind) AS total FROM scratch.done_orders ${money} AND (? = '' OR other_cur = ?) AND (? = '' OR other_amt = ?) ORDER BY kind, name, seq LIMIT ${LIMIT}`);
  const amt = (item) => item.amt ?? '';
  // 另一边不知道的、只知道币种的、币种金额都知道的，与这张平盘单都对得上。
  const kindsOf = (other) => [['', ''], ...(other.cur === '' ? [] : [[other.cur, '']]), ...(amt(other) === '' ? [] : [[other.cur, other.amt]])];
  return {
    // more：比平常多看几张。
    four: (ch, side, own, other, more = 0) => four(more, ch, side, own.cur, amt(own), other.cur, amt(other)), count: (ch, side, own, other) => count.get(ch, side, own.cur, amt(own), other.cur, amt(other)).n,
    // 只比得了一边的：另一边的币种知道时，币种相同的在前。
    one: (ch, side, own, otherCur) => [...new Set([...(otherCur === '' ? [] : oneOf(ch, side, own.cur, amt(own), otherCur)), ...one(ch, side, own.cur, amt(own))])],
    units: (ch, side, own, other) => kindsOf(other).reverse().flatMap(([cur, amount]) => units(ch, side, own.cur, amt(own), cur, amount)), unitsOfFour: (ch, side, own, other) => units(ch, side, own.cur, amt(own), other.cur, amt(other)),
    unitsByOwn: (ch, side, own) => unitsByOwn(ch, side, own.cur, amt(own)), targets, nearUnits,
    grossUnits: (ch, side, own, other) => (own.amt === null ? [] : [...new Set(['', other.cur])].flatMap((cur) => gross.all(ch, side, cur, own.cur, Number(own.amt), LIMIT))),
    // 还空着的优先，没有空着的才看已经配上的。
    nearOrders(ch, side, own, other) { const open = nearOrders(ch, side, own, other, 1); return (open.length ? open : nearOrders(ch, side, own, other, 0)).map(({ n }) => n); },
    // isFour：另一边也要知道而且相同。items：[{ id, isBill, via }]，via 为空是自己的金额就相同，否则是金额相同的那张网关单；isCut：太多，没有取全。
    idle(kind, ch, side, own, other, isFour = false) {
      const found = new Map();
      let isCut = false;
      for (const [cur, amount] of isFour ? [[other.cur, amt(other)]] : kindsOf(other)) {
        const rows = idle.all(ch, side, own.cur, amt(own), cur, amount, kind, LIMIT + 1);
        if (rows.length > LIMIT) isCut = true;
        for (const row of rows.slice(0, LIMIT)) { const key = `${row.id} ${row.isBill}`; if (!found.has(key) || row.via === '') found.set(key, row); }
      }
      return { items: [...found.values()], isCut };
    },
    // 第①步处理掉的平盘单，与这笔流水的这一边相同，另一边知道的也相同：[{ kind, name, total }]。
    doneOrders: (ch, side, own, other) => done.all(ch, side, own.cur, amt(own), other.cur, other.cur, amt(other), amt(other)),
    linked, takenAlike: (ch, side, own, other) => [...takenFour(ch, side, own.cur, amt(own), other.cur, amt(other)), ...takenOne(ch, side, own.cur, amt(own))],
    isShadowed: (key, side) => Boolean(shadow.get(key, side))
  };
}

module.exports = { IDLE, LIMIT, TRANSFER, SCRATCH_DDL, isSame, cached, fillTables, createReader, createLookups };
