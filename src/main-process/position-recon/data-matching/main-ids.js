'use strict';

// 平盘对账数据匹配·写主对账ID（在后台线程运行，🔴 资金口径，spec §4.9）：共用流水的几张平盘单算一组，一组只写一个值。取值的先后：
//   1 沿用的人工调整  2 原主对账ID  3 沿用以前批次（另一边这次不再配的，也照那次的值）  4 按配置取
// 同一级取最近的批次、业务订单号最小的那张。没有值可写的不算命中。
const { KIND, HIT, REASON, SOURCE } = require('../../../backend/position-recon/data-matching/definitions');
const { createSets, joinByKey } = require('./pairing');

// order_groups：有配对的平盘单各在哪一组。id_claims：一组可以写的值，level 小的先用。
const SCRATCH_DDL = `
  CREATE TABLE scratch.order_groups (n INTEGER PRIMARY KEY, seq INTEGER NOT NULL, grp INTEGER NOT NULL);
  CREATE TABLE scratch.id_claims (grp INTEGER NOT NULL, level INTEGER NOT NULL, batch INTEGER NOT NULL, n INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (grp, level, batch, n)) WITHOUT ROWID;
  CREATE TABLE scratch.group_ids (grp INTEGER PRIMARY KEY, value TEXT NOT NULL)`;

const HIT_LEVEL = `CASE hit WHEN '${HIT.MANUAL}' THEN 3 WHEN '${HIT.FUZZY}' THEN 2 ELSE 1 END`;
const hitOf = (level) => `CASE ${level} WHEN 3 THEN '${HIT.MANUAL}' WHEN 2 THEN '${HIT.FUZZY}' ELSE '${HIT.EXACT}' END`;

function groupOrders(db) {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM scratch.order_ranks').get();
  const sets = createSets(count + 1);
  joinByKey(sets, db.prepare('SELECT p.flow AS key, r.n FROM pairs p CROSS JOIN scratch.order_ranks r ON r.seq = p.oseq ORDER BY p.flow').iterate());
  // 人工归在一起的，不一定共用流水。
  joinByKey(sets, db.prepare(`SELECT x.grp AS key, r.n FROM scratch.prior_groups g CROSS JOIN scratch.order_prior x ON x.grp = g.grp CROSS JOIN scratch.order_ranks r ON r.seq = x.seq
    WHERE g.manual = 1 AND x.state = 'carry' ORDER BY x.grp`).iterate());
  const insert = db.prepare('INSERT INTO scratch.order_groups (n, seq, grp) VALUES (?, ?, ?)');
  for (const { n, seq } of db.prepare('SELECT r.n, r.seq FROM scratch.order_ranks r WHERE EXISTS (SELECT 1 FROM pairs p WHERE p.oseq = r.seq) ORDER BY r.n').iterate()) insert.run(n, seq, sets.find(n));
}

function collectValues(db, channels) {
  const prior = (level, condition) => `INSERT OR IGNORE INTO scratch.id_claims (grp, level, batch, n, value) SELECT g.grp, ${level}, p.batch, g.n, p.final_id
    FROM scratch.order_groups g CROSS JOIN scratch.order_prior x ON x.seq = g.seq CROSS JOIN scratch.prior_groups p ON p.grp = x.grp WHERE ${condition} ORDER BY 1, 2, 3, 4`;
  db.exec(`${prior(1, "p.manual = 1 AND x.state = 'carry'")};
    INSERT INTO scratch.id_claims (grp, level, batch, n, value) SELECT g.grp, 2, 0, g.n, o.main_id FROM scratch.order_groups g CROSS JOIN orders o ON o.seq = g.seq
      WHERE o.main_id <> '' AND EXISTS (SELECT 1 FROM pairs p WHERE p.oseq = g.seq AND p.source = '${SOURCE.ORIGIN}') ORDER BY 1, 4;
    ${prior(3, '1 = 1')}`);
  // 按配置取的：取到的值为空或「/」时用业务订单号。流水的先看卖出那笔，几行的取 BizId 靠前的。业务订单号为空的排在后面。
  const idsWith = (key) => channels.filter(({ pick }) => pick[key] !== null).map(({ id }) => id).join() || 'NULL';
  const usable = (value) => `NULLIF(NULLIF(${value}, ''), '/')`;
  db.exec(`INSERT INTO scratch.id_claims (grp, level, batch, n, value) SELECT grp, level, 0, n, value FROM (SELECT g.grp, g.n, CASE WHEN ${usable('o.order_no')} IS NULL THEN 5 ELSE 4 END AS level,
      COALESCE(CASE WHEN o.ch IN (${idsWith('order')}) THEN (SELECT ${usable('k.value')} FROM scratch.order_picks k WHERE k.seq = g.seq)
        WHEN o.ch IN (${idsWith('flow')}) THEN (SELECT ${usable('k.value')} FROM pairs p CROSS JOIN flows f ON f.id = p.flow CROSS JOIN scratch.flow_picks k ON k.flow = f.id WHERE p.oseq = g.seq ORDER BY p.side DESC, f.biz_id LIMIT 1) END,
        ${usable('o.order_no')}) AS value
      FROM scratch.order_groups g CROSS JOIN orders o ON o.seq = g.seq) WHERE value IS NOT NULL ORDER BY grp, level, n;
    INSERT INTO scratch.group_ids (grp, value) SELECT grp, (SELECT c.value FROM scratch.id_claims c WHERE c.grp = x.grp ORDER BY c.level, c.batch, c.n LIMIT 1) FROM (SELECT DISTINCT grp FROM scratch.id_claims) x`);
}

// 没有值可写的一组退回不平表。
function dropBlankGroups(db) {
  const blank = 'SELECT g.seq FROM scratch.order_groups g WHERE NOT EXISTS (SELECT 1 FROM scratch.group_ids v WHERE v.grp = g.grp)';
  const note = '币种、金额、日期都对得上，但业务订单号为空，配置的主对账ID 取值也为空，没有值可写';
  db.exec(`CREATE TABLE scratch.blank_pairs AS SELECT oseq, side, flow FROM pairs WHERE oseq IN (${blank})`);
  db.prepare(`INSERT INTO order_gaps (oseq, side, auto, active, reason, note) SELECT DISTINCT oseq, side, 1, 1, '${REASON.NO_ID}', ? FROM scratch.blank_pairs`).run(note);
  db.prepare(`INSERT INTO flow_gaps (flow, auto, active, reason, note) SELECT DISTINCT flow, 1, 1, '${REASON.NO_ID}', ? FROM scratch.blank_pairs`).run(note);
  db.exec('DELETE FROM pairs WHERE oseq IN (SELECT oseq FROM scratch.blank_pairs)');
}

function writeIds(db) {
  db.exec(`UPDATE orders SET auto_id = x.value, final_id = x.value, auto_hit = x.hit, hit = x.hit, grp = x.grp FROM (SELECT g.seq, g.grp, v.value, ${hitOf(`(SELECT MAX(${HIT_LEVEL}) FROM pairs p WHERE p.oseq = g.seq)`)} AS hit
      FROM scratch.order_groups g CROSS JOIN scratch.group_ids v ON v.grp = g.grp) x WHERE orders.seq = x.seq;
    UPDATE flows SET auto_id = x.value, final_id = x.value, auto_hit = x.hit, hit = x.hit FROM (SELECT flow, value, ${hitOf('level')} AS hit FROM (SELECT p.flow, MIN(o.auto_id) AS value, MAX(${HIT_LEVEL.replace('hit', 'p.hit')}) AS level
      FROM pairs p CROSS JOIN orders o ON o.seq = p.oseq GROUP BY p.flow)) x WHERE flows.id = x.flow;
    UPDATE orders SET auto_id = x.auto_id, final_id = x.auto_id, auto_hit = x.auto_hit, hit = x.auto_hit FROM (SELECT r.seq, o.auto_id, o.auto_hit FROM orders r CROSS JOIN orders o ON o.seq = r.same_as WHERE r.kind = '${KIND.REPEAT}') x WHERE orders.seq = x.seq`);
}

// 互不相干的几组、不同的订单号写成了同一个值：多半是取值字段选得不合适，确认前再问一次。
function findSharedIds(db) {
  db.exec(`CREATE TABLE scratch.same_ids (value TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT INTO scratch.same_ids (value) SELECT value FROM scratch.group_ids GROUP BY value HAVING COUNT(*) > 1;
    INSERT INTO shared (value, orders) SELECT o.final_id, COUNT(DISTINCT o.order_no) FROM scratch.order_groups g CROSS JOIN orders o ON o.seq = g.seq WHERE o.final_id IN (SELECT value FROM scratch.same_ids)
      GROUP BY o.final_id HAVING COUNT(DISTINCT o.order_no) > 1`);
}

function assignIds(db, { channels }) {
  groupOrders(db);
  collectValues(db, channels);
  dropBlankGroups(db);
  writeIds(db);
  findSharedIds(db);
}

module.exports = { SCRATCH_DDL, assignIds };
