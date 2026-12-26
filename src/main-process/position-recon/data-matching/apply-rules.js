'use strict';

// 平盘对账数据匹配·字段规则（在后台线程运行，🔴 资金口径，spec §4.8、techdoc §5.5）：取数时各行已经按每组规则取好了值（rule_orders、rule_flows），
// 这里求每行流水用的是哪一组、指到哪几张平盘单。比法见 backend 的 rules.js；全是「等于」的用 SQL 连，有「包含」的整组取值读进内存比。
const { KIND } = require('../../../backend/position-recon/data-matching/definitions');
const { WITHIN, containOperators, createExtraFilter, linkTuples } = require('../../../backend/position-recon/data-matching/rules');

const MAX_VALUES = 300000;
const MAX_LINKS = 2000000;
const CHECK_EVERY = 5000;

// rule_rights、rule_lefts：平盘单、流水这一边各不相同的取值（id 是编号）。no_min、no_max 相同的，这组取值的平盘单只有一个订单号（空单号按行算；前面各加一个记号，免得与写着「#行号」的真单号混在一起）。
// rule_pairs：哪组流水取值指到哪组平盘单取值。flow_rules：每行流水用的那一组（配置里靠前的先用）。
// pointed：有规则指到它的平盘单的一边；order_refs：平盘单属于哪几组取值（只留有流水指到的）。
const SCRATCH_DDL = `
  CREATE TABLE scratch.rule_rights (id INTEGER PRIMARY KEY, grp INTEGER NOT NULL, eq TEXT NOT NULL, sub TEXT NOT NULL, no_min TEXT NOT NULL, no_max TEXT NOT NULL, UNIQUE (grp, eq, sub));
  CREATE TABLE scratch.rule_lefts (id INTEGER PRIMARY KEY, grp INTEGER NOT NULL, eq TEXT NOT NULL, sub TEXT NOT NULL, single INTEGER, UNIQUE (grp, eq, sub));
  CREATE TABLE scratch.rule_pairs (lid INTEGER NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY (lid, rid)) WITHOUT ROWID;
  CREATE TABLE scratch.flow_rules (flow INTEGER PRIMARY KEY, lid INTEGER NOT NULL);
  CREATE TABLE scratch.used_rights (rid INTEGER PRIMARY KEY, grp INTEGER NOT NULL);
  CREATE TABLE scratch.pointed (seq INTEGER NOT NULL, side TEXT NOT NULL, PRIMARY KEY (seq, side)) WITHOUT ROWID;
  CREATE TABLE scratch.order_refs (seq INTEGER NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY (seq, rid)) WITHOUT ROWID`;

function applyRules(db, { channels, checkCancel, maxValues = MAX_VALUES, maxLinks = MAX_LINKS }) {
  const rules = channels.flatMap((channel) => channel.rules.map((rule) => ({ ...rule, channel: channel.name })));
  if (!rules.length) return;
  const nameOf = ({ channel, index }) => `换汇渠道「${channel}」的字段规则第 ${index + 1} 组`;
  // 取数以后发现已经销账的流水不参加，「包含于」要找的值留着认最长的；重复的平盘单已经并成一行，也不参加。
  // 沿用以前批次的、以前配给了别的单的照样算：它们不再配，但指到的平盘单和当时一样，不能按日期配给别的流水，否则缺的那一笔就看不出来了。
  const gone = `flow IN (SELECT id FROM flows WHERE kind IN ('${KIND.WRITTEN_OFF}', '${KIND.PROCESSED}'))`;
  for (const rule of rules) containOperators(rule).forEach((operator, at) => { if (operator === WITHIN) db.exec(`INSERT INTO scratch.rule_extras (grp, at, value) SELECT grp, ${at}, json_extract(sub, '$[${at}]') FROM scratch.rule_flows WHERE grp = ${rule.grp} AND ${gone}`); });
  db.exec(`DELETE FROM scratch.rule_flows WHERE ${gone};
    CREATE INDEX scratch.rule_extras_at ON rule_extras (grp, at);
    DELETE FROM scratch.rule_orders WHERE seq IN (SELECT seq FROM orders WHERE kind = '${KIND.REPEAT}');
    INSERT INTO scratch.rule_rights (grp, eq, sub, no_min, no_max) SELECT grp, eq, sub, MIN(no), MAX(no) FROM (SELECT r.grp, r.eq, r.sub, CASE WHEN o.order_no = '' THEN '#' || o.seq ELSE '=' || o.order_no END AS no
      FROM scratch.rule_orders r CROSS JOIN orders o ON o.seq = r.seq) GROUP BY grp, eq, sub ORDER BY grp, eq, sub;
    INSERT INTO scratch.rule_lefts (grp, eq, sub) SELECT DISTINCT grp, eq, sub FROM scratch.rule_flows ORDER BY grp, eq, sub`);

  const count = (table, grp) => db.prepare(`SELECT COUNT(*) AS n FROM scratch.${table} WHERE grp = ?`).get(grp).n;
  const insertPair = db.prepare('INSERT INTO scratch.rule_pairs (lid, rid) VALUES (?, ?)');
  // 不参加比较的值逐个读，只留挡得住参加的那些。
  function readExtras(rule, operators, lefts, rights, tooMany) {
    const isNeeded = createExtraFilter(operators, lefts, rights);
    return operators.map((_operator, at) => {
      const kept = new Set();
      let read = 0;
      for (const { value } of db.prepare('SELECT value FROM scratch.rule_extras WHERE grp = ? AND at = ?').iterate(rule.grp, at)) {
        read += 1;
        if (read % CHECK_EVERY === 0) checkCancel();
        if (isNeeded(at, value) && kept.add(value).size > maxValues) throw tooMany();
      }
      return kept;
    });
  }
  let links = 0;
  for (const rule of rules) {
    checkCancel();
    const operators = containOperators(rule);
    if (!operators.length) {
      links += db.prepare('INSERT INTO scratch.rule_pairs (lid, rid) SELECT l.id, r.id FROM scratch.rule_lefts l CROSS JOIN scratch.rule_rights r ON r.grp = l.grp AND r.eq = l.eq WHERE l.grp = ? ORDER BY l.id, r.id').run(rule.grp).changes;
      continue;
    }
    const tooMany = () => new Error(`${nameOf(rule)}用「包含」比较的不同取值超过 ${maxValues} 个，请改用「等于」，或用特征值取出单号再比`);
    if (count('rule_rights', rule.grp) > maxValues || count('rule_lefts', rule.grp) > maxValues) throw tooMany();
    const [lefts, rights] = ['rule_lefts', 'rule_rights'].map((table) => db.prepare(`SELECT id, eq, sub FROM scratch.${table} WHERE grp = ? ORDER BY id`).all(rule.grp).map(({ id, eq, sub }) => ({ id, eq, sub: JSON.parse(sub) })));
    linkTuples(operators, lefts, rights, (left, right) => {
      links += 1;
      if (links > maxLinks) throw new Error(`${nameOf(rule)}指到的平盘单太多（超过 ${maxLinks} 组），多半是某个取值太短。请改用「等于」，或加一条条件`);
      insertPair.run(lefts[left].id, rights[right].id);
    }, readExtras(rule, operators, lefts, rights, tooMany));
  }
  if (!links) return;
  // 每行流水取排在最前、指到了平盘单的那一组（grp 按配置的先后编号）。
  db.exec(`UPDATE scratch.rule_lefts SET single = (SELECT MIN(r.no_min) = MAX(r.no_max) FROM scratch.rule_pairs p CROSS JOIN scratch.rule_rights r ON r.id = p.rid WHERE p.lid = rule_lefts.id);
    INSERT OR IGNORE INTO scratch.flow_rules (flow, lid) SELECT f.flow, l.id FROM scratch.rule_flows f CROSS JOIN scratch.rule_lefts l ON l.grp = f.grp AND l.eq = f.eq AND l.sub = f.sub WHERE l.single IS NOT NULL ORDER BY f.flow, l.grp`);
  // 用到了哪几组取值、指到哪几张平盘单。
  const sellGroups = rules.filter((rule) => rule.side === 'sell').map((rule) => rule.grp).join() || 'NULL';
  db.exec(`INSERT INTO scratch.used_rights (rid, grp) SELECT DISTINCT p.rid, r.grp FROM (SELECT DISTINCT lid FROM scratch.flow_rules) u CROSS JOIN scratch.rule_pairs p ON p.lid = u.lid CROSS JOIN scratch.rule_rights r ON r.id = p.rid;
    INSERT OR IGNORE INTO scratch.order_refs (seq, rid) SELECT o.seq, u.rid FROM scratch.rule_orders o CROSS JOIN scratch.rule_rights r ON r.grp = o.grp AND r.eq = o.eq AND r.sub = o.sub CROSS JOIN scratch.used_rights u ON u.rid = r.id ORDER BY 1, 2;
    INSERT OR IGNORE INTO scratch.pointed (seq, side) SELECT x.seq, CASE WHEN u.grp IN (${sellGroups}) THEN 'sell' ELSE 'buy' END FROM scratch.order_refs x CROSS JOIN scratch.used_rights u ON u.rid = x.rid ORDER BY 1, 2`);
}

module.exports = { MAX_VALUES, MAX_LINKS, SCRATCH_DDL, applyRules };
