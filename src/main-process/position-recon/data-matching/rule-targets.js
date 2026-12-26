'use strict';

// 平盘对账数据匹配·字段规则指到谁（在后台线程运行，只给写不平原因用，spec §4.10）：一笔流水指到哪几张平盘单，哪几行流水指到一张平盘单。
// 指到的可能有几万个，而没有配上的每一笔都要问一次：每次最多看 SCAN 个，币种金额相同的排在前面（其中还没有配上的更前），其余按业务订单号、BizId 的先后；总数是准的。
const { cached } = require('./gap-tables');

const SHOWN = 8;
const SCAN = 100;

// rule_targets：一组平盘单取值里有哪几张（rank）；rule_sources：一组流水取值里有哪几行，币种金额按没有配上的那一笔算（几行合成一笔的是合计），已经配上的按这一行。
const TABLES = `CREATE INDEX scratch.rule_pairs_rid ON rule_pairs (rid, lid);
  CREATE TABLE scratch.rule_targets (rid INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (rid, n)) WITHOUT ROWID;
  INSERT INTO scratch.rule_targets (rid, n) SELECT x.rid, r.n FROM scratch.order_refs x CROSS JOIN scratch.order_ranks r ON r.seq = x.seq ORDER BY 1, 2;
  CREATE TABLE scratch.rule_sources (lid INTEGER NOT NULL, biz_id TEXT NOT NULL, flow INTEGER NOT NULL, ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, PRIMARY KEY (lid, biz_id, flow)) WITHOUT ROWID;
  INSERT INTO scratch.rule_sources (lid, biz_id, flow, ch, side, cur, amt) SELECT r.lid, f.biz_id, f.id, f.ch, f.side, f.cur, COALESCE(u.amt, CASE f.fee WHEN '' THEN f.amt ELSE f.fee END, '')
    FROM scratch.flow_rules r CROSS JOIN flows f ON f.id = r.flow LEFT JOIN scratch.unit_flows u ON u.flow = f.id ORDER BY 1, 2, 3;
  CREATE INDEX scratch.rule_sources_money ON rule_sources (ch, side, cur, amt, biz_id, flow);
  CREATE TABLE scratch.lid_totals (lid INTEGER PRIMARY KEY, flows INTEGER NOT NULL);
  INSERT INTO scratch.lid_totals (lid, flows) SELECT lid, COUNT(*) FROM scratch.rule_sources GROUP BY lid;
  CREATE TABLE scratch.rid_totals (rid INTEGER PRIMARY KEY, orders INTEGER NOT NULL, flows INTEGER NOT NULL);
  INSERT INTO scratch.rid_totals (rid, orders, flows) SELECT t.rid, t.orders, (SELECT COALESCE(SUM(l.flows), 0) FROM scratch.rule_pairs p CROSS JOIN scratch.lid_totals l ON l.lid = p.lid WHERE p.rid = t.rid)
    FROM (SELECT rid, COUNT(*) AS orders FROM scratch.rule_targets GROUP BY rid) t`;

// 用没用过字段规则；没有的返回 null。scratch.unit_flows、scratch.order_money（gap-tables.js）须已写好。
function createRuleTargets(db, channels) {
  if (!db.prepare('SELECT 1 FROM scratch.flow_rules LIMIT 1').get()) return null;
  db.exec(TABLES);
  const ruleBy = new Map(channels.flatMap((channel) => channel.rules.map((rule) => [rule.grp, rule])));
  const groupOf = db.prepare('SELECT grp FROM scratch.rule_lefts WHERE id = ?');
  const all = (sql) => { const statement = db.prepare(sql); return (...values) => statement.all(...values); };

  // —— 一笔流水 → 平盘单 ——
  const ridsOf = all('SELECT p.rid, t.orders FROM scratch.rule_pairs p CROSS JOIN scratch.rid_totals t ON t.rid = p.rid WHERE p.lid = ? ORDER BY p.rid');
  const firstOrders = all(`SELECT n FROM scratch.rule_targets WHERE rid = ? ORDER BY n LIMIT ${SCAN}`);
  // 一组流水取值指到的平盘单：排在最前的几张，与总数（一张平盘单在一组规则里只有一组取值，各组的张数可以直接相加）。
  const ordersBy = cached((lid) => {
    const rids = ridsOf(lid);
    return { list: rids.flatMap(({ rid }) => firstOrders(rid).map(({ n }) => n)).sort((left, right) => left - right).slice(0, SCAN), total: rids.reduce((sum, { orders }) => sum + orders, 0) };
  });
  const pointed = db.prepare('SELECT 1 FROM scratch.order_ranks r CROSS JOIN scratch.order_refs x ON x.seq = r.seq CROSS JOIN scratch.rule_pairs p ON p.lid = ? AND p.rid = x.rid WHERE r.n = ? LIMIT 1');
  const sameFour = all(`SELECT n, state FROM scratch.order_money WHERE ch = ? AND side = ? AND cur = ? AND amt = ? AND state IN (0, 1, 2, 3) AND other_cur = ? AND other_amt = ? ORDER BY state, n LIMIT ${SCAN}`);
  const sameOne = all(`SELECT n, state FROM scratch.order_money WHERE ch = ? AND side = ? AND cur = ? AND amt = ? ORDER BY state, other_cur, other_amt, n LIMIT ${SCAN}`);
  // 几行合成一笔的，要每一行（lids）都指到。返回 { list: [rank], total }，total 为 null 是太多、没有数清。
  function ordersOf(lids, { ch, side, cur, amt, others }) {
    const [first, ...rest] = [...lids].sort((left, right) => ordersBy(left).total - ordersBy(right).total || left - right);
    const isCommon = (n) => rest.every((lid) => pointed.get(lid, n));
    const { list, total } = ordersBy(first);
    const common = list.filter(isCommon);
    const alike = [...others.flatMap((other) => sameFour(ch, side, cur, amt, other.cur, other.amt)), ...sameOne(ch, side, cur, amt)].filter(({ n }) => (total <= SCAN ? common.includes(n) : pointed.get(first, n) && isCommon(n)));
    const same = alike.sort((left, right) => left.state - right.state).map(({ n }) => n);
    return { list: [...new Set([...same, ...common])].slice(0, SHOWN), total: !rest.length ? total : total <= SCAN ? common.length : null };
  }

  // —— 平盘单的一边 → 流水 ——
  const refsOf = all('SELECT x.rid, r.grp, t.flows FROM scratch.order_refs x CROSS JOIN scratch.rule_rights r ON r.id = x.rid CROSS JOIN scratch.rid_totals t ON t.rid = x.rid WHERE x.seq = ? ORDER BY x.rid');
  const lidsOf = db.prepare('SELECT lid FROM scratch.rule_pairs WHERE rid = ? ORDER BY lid');
  const firstFlows = all(`SELECT biz_id AS bizId, flow FROM scratch.rule_sources WHERE lid = ? ORDER BY biz_id, flow LIMIT ${SCAN}`);
  const byBizId = (left, right) => (left.bizId < right.bizId ? -1 : left.bizId > right.bizId ? 1 : left.flow - right.flow);
  const flowsBy = cached((_key, rids) => {
    let list = [];
    for (const rid of rids) for (const { lid } of lidsOf.iterate(rid)) { list.push(...firstFlows(lid)); if (list.length > 20 * SCAN) list = list.sort(byBizId).slice(0, SCAN); }
    return list.sort(byBizId).slice(0, SCAN).map(({ flow }) => flow);
  });
  const paired = db.prepare('SELECT 1 FROM scratch.rule_pairs WHERE lid = ? AND rid = ?');
  const sameFlows = all(`SELECT s.lid, s.flow, u.flow IS NULL AS isDone FROM scratch.rule_sources s LEFT JOIN scratch.unit_flows u ON u.flow = s.flow WHERE s.ch = ? AND s.side = ? AND s.cur = ? AND s.amt = ? ORDER BY s.biz_id, s.flow LIMIT ${SCAN}`);
  // 返回 { list: [流水编号], total }。
  function flowsOf(seq, { ch, side, cur, amt }) {
    const refs = refsOf(seq).filter(({ grp }) => ruleBy.get(grp).side === side);
    const rids = refs.map(({ rid }) => rid);
    const same = sameFlows(ch, side, cur, amt).filter(({ lid }) => rids.some((rid) => paired.get(lid, rid))).sort((left, right) => left.isDone - right.isDone).map(({ flow }) => flow);
    return { list: [...new Set([...same, ...flowsBy(rids.join(), rids)])].slice(0, SHOWN), total: refs.reduce((sum, { flows }) => sum + flows, 0) };
  }
  return { ruleOf: (lid) => ruleBy.get(groupOf.get(lid).grp), isPointing: (lid, n) => Boolean(pointed.get(lid, n)), ordersOf, flowsOf };
}

module.exports = { createRuleTargets };
