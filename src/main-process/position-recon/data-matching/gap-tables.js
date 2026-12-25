'use strict';

// 平盘对账数据匹配·查不平原因用的中间表与读法（在后台线程运行，只给写说明用，spec §4.10）：平盘单的各边、没有配上的流水、不参加配对的流水都按币种金额排好，供 explain.js 找最接近的对方。
// 同金额的可能很多，每次最多看 LIMIT 个（还空着的在前）；都按业务订单号、BizId 排，不随各行的先后变。
const { SIDES, otherSide, KIND, REASON } = require('../../../backend/position-recon/data-matching/definitions');
const { createGaps, combineGaps } = require('../../../backend/position-recon/data-matching/dates');
const { subtractCanonicalDecimals } = require('../../financial-decimal');

const LIMIT = 8;
const CACHED = 1000;
const TRANSFER = 'transfer:';
const IDLE = Object.freeze({ PRIOR: 0, BLOCKED: 1, PENDING: 2 });

// order_money、unit_money：平盘单的一边、没有配上的一笔流水，按这一边与另一边的币种金额查（不知道的写空；共用流水的，写它那几张网关单各自的，与按合计找的）。
// unit_others、order_others 反过来，先按另一边查，再按这一边的金额（size）找差得最少的；order_others 只有 unit_others 问得到的那些。
// 只比得了一边、有手续费的流水，在 unit_others 里 other_amt 为空，size 是发生额。
// state：平盘单的这一边 0 空着，1 配给了只比一边的流水，2 配上了，3 不能自动配或以前配过。
// unit_targets：这一笔的另一边已经配给了哪张平盘单；unit_flows：流水在哪一笔里，amt 是那一笔的金额。
// idle_money：不参加配对的流水。kind 见 IDLE：以前的批次已配、前几步已经写了不平原因的其他流水、第②步待确认；自己的币种金额一条（手续费认不出的用发生额），它对着的网关单上的另一条（via 是单号）。
const SCRATCH_DDL = `
  CREATE TABLE scratch.order_money (ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, state INTEGER NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL,
    n INTEGER NOT NULL, PRIMARY KEY (ch, side, cur, amt, state, other_cur, other_amt, n)) WITHOUT ROWID;
  CREATE TABLE scratch.unit_money (ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, biz_id TEXT NOT NULL, id INTEGER NOT NULL,
    PRIMARY KEY (ch, side, cur, amt, other_cur, other_amt, biz_id, id)) WITHOUT ROWID;
  CREATE TABLE scratch.unit_others (ch INTEGER NOT NULL, side TEXT NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, cur TEXT NOT NULL, size REAL NOT NULL, biz_id TEXT NOT NULL, id INTEGER NOT NULL, amt TEXT NOT NULL,
    PRIMARY KEY (ch, side, other_cur, other_amt, cur, size, biz_id, id)) WITHOUT ROWID;
  CREATE TABLE scratch.order_others (ch INTEGER NOT NULL, side TEXT NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, cur TEXT NOT NULL, is_open INTEGER NOT NULL, size REAL NOT NULL, n INTEGER NOT NULL,
    PRIMARY KEY (ch, side, other_cur, other_amt, cur, is_open, size, n)) WITHOUT ROWID;
  CREATE TABLE scratch.unit_targets (n INTEGER NOT NULL, side TEXT NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (n, side, id)) WITHOUT ROWID;
  CREATE TABLE scratch.unit_flows (flow INTEGER PRIMARY KEY, id INTEGER NOT NULL, amt TEXT NOT NULL);
  CREATE TABLE scratch.idle_money (ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, kind INTEGER NOT NULL, via TEXT NOT NULL,
    biz_id TEXT NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (ch, side, cur, amt, other_cur, other_amt, kind, via, biz_id, id)) WITHOUT ROWID;
  CREATE TABLE scratch.open_orders (n INTEGER NOT NULL, side TEXT NOT NULL, PRIMARY KEY (n, side)) WITHOUT ROWID`;

const isSame = (left, right) => left.cur === right.cur && left.amt === right.amt;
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
  const orderMoney = (side) => { const other = otherSide(side); return `SELECT r.ch, '${side}', o.${side}_cur, COALESCE(o.${side}_amt, ''), CASE WHEN EXISTS (SELECT 1 FROM scratch.open_orders x WHERE x.n = r.n AND x.side = '${side}') THEN 0
    ELSE COALESCE((SELECT 1 + MAX(p.four) FROM pairs p WHERE p.oseq = o.seq AND p.side = '${side}' AND p.active = 1), 3) END, o.${other}_cur, COALESCE(o.${other}_amt, ''), r.n FROM scratch.order_ranks r CROSS JOIN orders o ON o.seq = r.seq`; };
  // 一行流水对着几张网关单的，有金额等于它的只认那几张，都不等的全算。
  const idleMoney = (side) => {
    const other = otherSide(side);
    const isOf = (link) => `${link}.${side}_cur = f.cur AND ${link}.${side}_amt IN (f.fee, f.amt)`;
    const own = `f.cur, CASE f.fee WHEN '' THEN f.amt ELSE f.fee END`;
    const flows = `FROM idle x CROSS JOIN flows f ON f.id = x.flow AND f.side = '${side}' AND f.cur <> '' AND f.amt IS NOT NULL`;
    const linked = `${flows} CROSS JOIN links l ON l.link = f.link WHERE f.link <> '' AND ((${isOf('l')}) OR NOT EXISTS (SELECT 1 FROM links m WHERE m.link = f.link AND ${isOf('m')}))`;
    return [`SELECT f.ch, f.side, ${own}, '', '', x.kind, '', f.biz_id, f.id ${flows} WHERE f.link = ''`, `SELECT f.ch, f.side, ${own}, l.${other}_cur, COALESCE(l.${other}_amt, ''), x.kind, '', f.biz_id, f.id ${linked}`,
      `SELECT f.ch, f.side, l.${side}_cur, l.${side}_amt, l.${other}_cur, COALESCE(l.${other}_amt, ''), x.kind, l.order_no, f.biz_id, f.id ${linked} AND l.${side}_amt IS NOT NULL`].join(' UNION ALL ');
  };
  db.exec(`INSERT INTO scratch.order_money (ch, side, cur, amt, state, other_cur, other_amt, n) ${SIDES.map(orderMoney).join(' UNION ALL ')} ORDER BY 1, 2, 3, 4, 5, 6, 7, 8;
    INSERT OR IGNORE INTO scratch.idle_money (ch, side, cur, amt, other_cur, other_amt, kind, via, biz_id, id) WITH idle AS (SELECT flow, CASE reason WHEN '${REASON.PRIOR}' THEN ${IDLE.PRIOR} ELSE ${IDLE.BLOCKED} END AS kind FROM flow_gaps
      UNION ALL SELECT id, ${IDLE.PENDING} FROM flows WHERE kind = '${KIND.PENDING}' AND ch <> 0) ${SIDES.map(idleMoney).join(' UNION ALL ')} ORDER BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10`);
  const insertUnit = db.prepare('INSERT OR IGNORE INTO scratch.unit_money (ch, side, cur, amt, other_cur, other_amt, biz_id, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insertOther = db.prepare('INSERT OR IGNORE INTO scratch.unit_others (ch, side, other_cur, other_amt, cur, size, biz_id, id, amt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insertTarget = db.prepare('INSERT OR IGNORE INTO scratch.unit_targets (n, side, id) VALUES (?, ?, ?)');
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
    const target = (n) => { if (n !== null && n > 0) insertTarget.run(n, side, id); };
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
  db.exec(`INSERT INTO scratch.order_others (ch, side, other_cur, other_amt, cur, is_open, size, n) SELECT m.ch, m.side, m.other_cur, m.other_amt, m.cur, m.state = 0, CAST(m.amt AS REAL), m.n FROM scratch.order_money m
    WHERE m.amt <> '' AND m.other_amt <> '' AND EXISTS (SELECT 1 FROM scratch.unit_others u WHERE u.ch = m.ch AND u.side = m.side AND u.other_cur = m.other_cur AND u.other_amt = m.other_amt) ORDER BY 1, 2, 3, 4, 5, 6, 7, 8`);
}

function createReader(db, channels) {
  const gapsOf = new Map(channels.map(({ id, profile }) => [id, createGaps(profile)]));
  const statements = {
    order: db.prepare('SELECT r.n, o.* FROM scratch.order_ranks r CROSS JOIN orders o ON o.seq = r.seq WHERE r.n = ?'),
    unit: db.prepare('SELECT ch, side, block, data FROM scratch.open_units WHERE id = ?'), unitOf: db.prepare('SELECT id FROM scratch.unit_flows WHERE flow = ?'),
    flow: db.prepare('SELECT f.id, f.kind, f.biz_id AS bizId, f.side, f.cur, f.amt, f.fee, f.bill, f.value, f.link, r.lid FROM flows f LEFT JOIN scratch.flow_rules r ON r.flow = f.id WHERE f.id = ?'),
    takenOrder: db.prepare('SELECT f.biz_id AS name FROM pairs p CROSS JOIN flows f ON f.id = p.flow WHERE p.oseq = ? AND p.side = ? AND p.active = 1 ORDER BY f.biz_id LIMIT 4'),
    takenFlow: db.prepare("SELECT CASE WHEN o.order_no <> '' THEN o.order_no ELSE o.biz_id END AS name FROM pairs p CROSS JOIN orders o ON o.seq = p.oseq WHERE p.flow = ? AND p.active = 1 ORDER BY name LIMIT 4"),
    closed: db.prepare(`SELECT 1 FROM order_gaps WHERE oseq = ? AND side = ? AND reason = '${REASON.PRIOR}'`),
    holder: db.prepare('SELECT identity FROM pairs WHERE oseq = ? AND side = ? AND active = 1 UNION ALL SELECT identity FROM scratch.order_prior WHERE seq = ? AND side = ? LIMIT 1'),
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
    // 不参加配对的一行流水，连同已经写下的原因；还在第②步待确认的没有。
    idleAt: (id) => ({ flow: statements.flow.get(id), ...statements.gapOf.get(id) }),
    flowsOn: (seq, side) => statements.takenOrder.all(seq, side).map(({ name }) => `流水 ${name}`),
    ordersOn: (id) => statements.takenFlow.all(id).map(({ name }) => `平盘单 ${name}`),
    // 配给这张平盘单的流水，另一边的币种可能是 cur（没有网关单、或网关单上没写的算可能）。
    couldBe: (seq, side, cur) => Boolean(statements.couldBe[side].get(seq, side, cur)),
    holderOf: (seq, side) => statements.holder.get(seq, side, seq, side)?.identity ?? '',
    isClosed: (seq, side) => Boolean(statements.closed.get(seq, side)),
    isVetoed: (n, flows) => flows.some(({ id }) => statements.vetoed.get(n, id)),
    isPointed: (seq, side) => Boolean(statements.pointed.get(seq, side)),
    // 几行流水与平盘单的这一边相差几天，在不在日期范围内。ruleOf：按字段规则自己的天数看时，一行流水用的是哪一组。
    datesOf(flows, order, side, ruleOf = null) {
      const gaps = gapsOf.get(order.ch);
      return { gap: combineGaps(flows.map((flow) => gaps.freeGap(side, flow, order.days))).gap,
        inRange: combineGaps(flows.map((flow) => (ruleOf ? gaps.ruleGap(side, flow, order.days, ruleOf(flow)) : gaps.rowGap(side, flow, order.days)))) !== null };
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
  const four = byMore(`SELECT n FROM scratch.order_money ${money} AND state IN (0, 1, 2, 3) AND other_cur = ? AND other_amt = ? ORDER BY state, n LIMIT ?`);
  const one = by(`SELECT n FROM scratch.order_money ${money} ORDER BY state, other_cur, other_amt, n LIMIT ?`);
  const oneOf = by(`SELECT n FROM scratch.order_money ${money} AND state IN (0, 1, 2, 3) AND other_cur = ? ORDER BY state, other_amt, n LIMIT ?`);
  const count = db.prepare(`SELECT COUNT(*) AS n FROM scratch.order_money ${money} AND state IN (0, 1, 2, 3) AND other_cur = ? AND other_amt = ?`);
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
  const targets = by('SELECT id FROM scratch.unit_targets WHERE n = ? AND side = ? ORDER BY id LIMIT ?', 'id');
  const idle = db.prepare(`SELECT id, via FROM scratch.idle_money ${money} AND other_cur = ? AND other_amt = ? AND kind = ? ORDER BY via, biz_id, id LIMIT ?`);
  // 一张网关单的这一边有哪些流水。
  const linked = by("SELECT DISTINCT f.id, f.biz_id FROM links l CROSS JOIN flows f ON f.link = l.link WHERE l.key = ? AND f.link <> '' AND f.side = ? AND f.ch = ? ORDER BY f.biz_id, f.id LIMIT ?", 'id');
  // 同金额、这一边已经配上的平盘单：四个值都相同的，或流水只比了一边的。
  const takenFour = by(`SELECT n FROM scratch.order_money ${money} AND state = 2 AND other_cur = ? AND other_amt = ? ORDER BY n LIMIT ?`);
  const takenOne = by(`SELECT n FROM scratch.order_money ${money} AND state = 1 ORDER BY other_cur, other_amt, n LIMIT ?`);
  const shadow = db.prepare('SELECT 1 FROM scratch.shadows WHERE key = ? AND side = ?');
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
    // isFour：另一边也要知道而且相同。返回 [{ id, via }]，via 为空是自己的金额就相同，否则是金额相同的那张网关单。
    idle(kind, ch, side, own, other, isFour = false) {
      const found = new Map();
      for (const [cur, amount] of isFour ? [[other.cur, amt(other)]] : kindsOf(other)) for (const { id, via } of idle.all(ch, side, own.cur, amt(own), cur, amount, kind, LIMIT)) if (!found.has(id) || via === '') found.set(id, via);
      return [...found].map(([id, via]) => ({ id, via }));
    },
    linked, takenAlike: (ch, side, own, other) => [...takenFour(ch, side, own.cur, amt(own), other.cur, amt(other)), ...takenOne(ch, side, own.cur, amt(own))],
    isShadowed: (key, side) => Boolean(shadow.get(key, side))
  };
}

module.exports = { IDLE, TRANSFER, SCRATCH_DDL, isSame, cached, fillTables, createReader, createLookups };
