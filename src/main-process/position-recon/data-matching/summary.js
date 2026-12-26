'use strict';

// 平盘对账数据匹配·核对与汇总（在后台线程运行，🔴 资金口径，spec §4.11）：命中 + 不平 = 参与，自动命中的每组两边金额相等；任何一项不等就停下，不出结果。
// 只读结果库自己的表，运行、回导调整之后都从头算一遍。
const { SIDES, KIND, HIT, REASON, SOURCE, CHECK_FAILED } = require('../../../backend/position-recon/data-matching/definitions');
const { TRANSFER, SUM, keysTable } = require('../../../backend/position-recon/data-matching/identities');
const { addCanonicalDecimals } = require('../../financial-decimal');
const { classifyType } = require('../../../backend/position-recon/fund-nature/fund-types');

const CHECK_EVERY = 5000;
const NEAR_DAYS = 3;
const MIDDLE_DAYS = 7;
const NAMES = 3;
// 退回类：退票入账、Ach 退回、冲正。
const RETURN_FAMILIES = Object.freeze(['wire-return', 'ach-return', 'reversal']);
const isReturn = (type) => { const { family } = classifyType(type); return Boolean(family) && RETURN_FAMILIES.includes(family.key); };

// 只有程序自己算错才会走到。说明里点名是哪一张、哪一行，给用户看；check 是哪一项，服务据此写日志（日志不写单号与金额）。
const fail = (check, text) => { throw Object.assign(new Error(`运行结果核对不通过：${text}。没有生成结果，请把这条提示和当天的日志发给开发人员`), { code: `${CHECK_FAILED}:${check}` }); };

// 累加金额：按小数位数分开加整数，最后合起来（上千万行逐个按十进制相加太慢）。
function createSum() {
  const parts = new Map();
  return {
    add(amount) {
      const dot = amount.indexOf('.');
      const scale = dot < 0 ? 0 : amount.length - dot - 1;
      parts.set(scale, (parts.get(scale) || 0n) + BigInt(dot < 0 ? amount : amount.slice(0, dot) + amount.slice(dot + 1)));
    },
    value: () => [...parts].reduce((total, [scale, digits]) => addCanonicalDecimals(total, `${digits}e-${scale}`), '0')
  };
}
// 渠道汇总的一行分四格：平盘单、流水各自的命中与不平。每格几笔、金额合计、其中几笔金额无效没有算进合计。
const TOTALS = Object.freeze(['order_hit', 'order_gap', 'flow_hit', 'flow_gap']);
function createTotals() {
  const rows = new Map();
  const at = (ch, side, cur) => {
    const key = JSON.stringify([ch, side, cur]);
    if (!rows.has(key)) rows.set(key, { ch, side, cur, ...Object.fromEntries(TOTALS.map((name) => [name, { count: 0, sum: createSum(), bad: 0 }])) });
    return rows.get(key);
  };
  return {
    add(type, { ch, side, cur, amt }, isHit) {
      const item = at(ch, side, cur)[`${type}_${isHit ? 'hit' : 'gap'}`];
      item.count += 1;
      if (amt === null) item.bad += 1; else item.sum.add(amt);
    },
    rows: () => [...rows.values()]
  };
}

// 归类的行数，按渠道记。返回全部渠道的合计。
function countKinds(db) {
  const counts = new Map(db.prepare('SELECT id FROM channels ORDER BY id').all().map(({ id }) => [id, { order: {}, flow: {} }]));
  const totals = { order: {}, flow: {} };
  for (const [type, table] of [['order', 'orders'], ['flow', 'flows']]) {
    for (const { ch, kind, n } of db.prepare(`SELECT ch, kind, COUNT(*) AS n FROM ${table} GROUP BY ch, kind ORDER BY ch, kind`).all()) {
      if (counts.has(ch)) counts.get(ch)[type][kind] = n;
      totals[type][kind] = (totals[type][kind] || 0) + n;
    }
  }
  const update = db.prepare('UPDATE channels SET counts = ? WHERE id = ?');
  for (const [id, item] of counts) update.run(JSON.stringify(item), id);
  return totals;
}

// 平盘单的每一边：恰好是“有算数的配对”或“有一条不平原因”之一。
function scanOrders(db, { sidesOf, totals, checkCancel }) {
  const statusOf = (side) => `(SELECT COUNT(*) FROM pairs p WHERE p.oseq = o.seq AND p.side = '${side}' AND p.active = 1) AS ${side}_pairs,
    (SELECT COUNT(*) FROM order_gaps g WHERE g.oseq = o.seq AND g.side = '${side}' AND g.active = 1 AND g.reason <> '${REASON.MANUAL_DIFF}') AS ${side}_gaps`;
  const matched = { full: 0, half: 0, none: 0 };
  let count = 0;
  for (const row of db.prepare(`SELECT o.seq, o.ch, o.order_no, o.sell_cur, o.sell_amt, o.buy_cur, o.buy_amt, o.final_id, ${SIDES.map(statusOf).join(', ')} FROM orders o WHERE o.kind = '${KIND.MATCHING}'`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const sides = sidesOf.get(row.ch);
    let hits = 0;
    for (const side of SIDES) {
      const [pairs, gaps] = [row[`${side}_pairs`], row[`${side}_gaps`]];
      if (!sides.includes(side)) { if (pairs || gaps) fail('平盘单有不核对的一边', `平盘单 ${row.order_no} 有不核对的一边`); continue; }
      if ((pairs > 0) === (gaps > 0) || gaps > 1) fail('平盘单的命中与不平', `平盘单 ${row.order_no} 的一边既不算命中也不算不平`);
      if (pairs) hits += 1;
      totals.add('order', { ch: row.ch, side, cur: row[`${side}_cur`], amt: row[`${side}_amt`] }, pairs > 0);
    }
    if ((hits > 0) !== (row.final_id !== '')) fail('平盘单的主对账ID', `平盘单 ${row.order_no} 的主对账ID 与命中不一致`);
    matched[hits === 0 ? 'none' : hits === sides.length ? 'full' : 'half'] += 1;
  }
  return matched;
}
function scanFlows(db, { totals, checkCancel }) {
  const rows = { hits: 0, gaps: 0 };
  let count = 0;
  for (const row of db.prepare(`SELECT f.ch, f.biz_id, f.side, f.cur, f.amt, f.final_id, EXISTS (SELECT 1 FROM pairs p WHERE p.flow = f.id AND p.active = 1) AS pairs,
    (SELECT COUNT(*) FROM flow_gaps g WHERE g.flow = f.id AND g.active = 1) AS gaps FROM flows f WHERE f.kind = '${KIND.MATCHING}'`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    if ((row.pairs > 0) === (row.gaps > 0) || row.gaps > 1) fail('流水的命中与不平', `银行流水 ${row.biz_id} 既不算命中也不算不平`);
    if ((row.pairs > 0) !== (row.final_id !== '')) fail('流水的主对账ID', `银行流水 ${row.biz_id} 的主对账ID 与命中不一致`);
    rows[row.pairs ? 'hits' : 'gaps'] += 1;
    totals.add('flow', row, row.pairs > 0);
  }
  return rows;
}

// 配在一起的两头渠道、边、主对账ID 都相同；自动命中的，一张调拨单只对着一张平盘单（不分渠道，按合计配的里面每一张都算），每组平盘单与流水含手续费的合计按币种分别相等。一张单对一行、金额本来就相等的不用再加。
function checkPairs(db, { checkCancel }) {
  const money = (column) => `CASE p.side WHEN 'sell' THEN o.sell_${column} ELSE o.buy_${column} END`;
  const joined = 'FROM pairs p CROSS JOIN orders o ON o.seq = p.oseq CROSS JOIN flows f ON f.id = p.flow WHERE p.active = 1';
  const wrong = db.prepare(`SELECT o.order_no, f.biz_id ${joined} AND (o.final_id <> f.final_id OR o.ch <> f.ch OR f.side <> p.side OR o.kind <> '${KIND.MATCHING}' OR f.kind <> '${KIND.MATCHING}') LIMIT 1`).get();
  if (wrong) fail('配在一起的渠道、方向与主对账ID', `平盘单 ${wrong.order_no} 与银行流水 ${wrong.biz_id} 配在一起，渠道、方向或主对账ID 却不同`);
  const auto = `p.hit <> '${HIT.MANUAL}'`;
  // 按合计配的，同一个标识的几行只拆开一次：里面有几千张单时，逐行拆是平方。
  const [isAuto, isTransfer] = [`p.active = 1 AND ${auto}`, (column) => `substr(${column}, 1, ${TRANSFER.length}) = '${TRANSFER}'`];
  const spread = db.prepare(`SELECT key, COUNT(DISTINCT oseq) AS n FROM (SELECT p.identity AS key, p.oseq FROM pairs p WHERE ${isAuto} AND ${isTransfer('p.identity')}
    UNION ALL SELECT k.value, s.oseq FROM (SELECT DISTINCT p.oseq, p.identity FROM pairs p WHERE ${isAuto} AND substr(p.identity, 1, ${SUM.length}) = '${SUM}') s CROSS JOIN ${keysTable('s.identity')} k WHERE ${isTransfer('k.value')}) GROUP BY key HAVING n > 1 LIMIT 1`).get();
  if (spread) fail('一张调拨单只配一张平盘单', `调拨单 ${spread.key.slice(TRANSFER.length)} 自动配给了 ${spread.n} 张平盘单`);
  const member = (table) => `SELECT DISTINCT ${table === 'orders' ? `o.seq, ${money('cur')} AS cur, ${money('amt')} AS amt` : 'f.id, f.cur, f.fee AS amt'}
    FROM orders o CROSS JOIN pairs p ON p.oseq = o.seq AND p.side = ? AND p.active = 1 AND ${auto} CROSS JOIN flows f ON f.id = p.flow WHERE o.ch = ? AND o.final_id = ? AND o.final_id <> ''`;
  const [ordersOf, flowsOf] = [db.prepare(member('orders')), db.prepare(member('flows'))];
  function total(rows) {
    const sums = new Map();
    for (const { cur, amt } of rows) {
      if (amt === null || amt === '') return '认不出';
      if (!sums.has(cur)) sums.set(cur, createSum());
      sums.get(cur).add(amt);
    }
    return [...sums.keys()].sort().map((cur) => `${cur} ${sums.get(cur).value()}`).join('、');
  }
  let count = 0;
  for (const { ch, final_id: finalId, side } of db.prepare(`SELECT DISTINCT o.ch, o.final_id, p.side ${joined} AND ${auto} AND (${money('cur')} <> f.cur OR ${money('amt')} IS NOT f.fee
      OR EXISTS (SELECT 1 FROM pairs q WHERE q.oseq = p.oseq AND q.side = p.side AND q.flow <> p.flow AND q.active = 1) OR EXISTS (SELECT 1 FROM pairs q WHERE q.flow = p.flow AND q.oseq <> p.oseq AND q.active = 1))`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const [left, right] = [total(ordersOf.iterate(side, ch, finalId)), total(flowsOf.iterate(side, ch, finalId))];
    if (left !== right) fail('两边金额相等', `主对账ID ${finalId} 自动命中的平盘单合计 ${left}，银行流水含手续费合计 ${right}，不相等`);
  }
}

// 命中的平盘单的边：按命中类型、依据、相差天数、比了四个值还是一边各多少。
function countPairs(db) {
  const result = { hit: { exact: 0, fuzzy: 0, manual: 0 }, source: Object.fromEntries(Object.values(SOURCE).map((key) => [key, 0])), days: { near: 0, middle: 0, far: 0, unknown: 0 }, oneSide: 0, many: 0 };
  for (const { hit, source, four, many, day, n } of db.prepare(`SELECT CASE level WHEN 3 THEN '${HIT.MANUAL}' WHEN 2 THEN '${HIT.FUZZY}' ELSE '${HIT.EXACT}' END AS hit, source, four, many,
      CASE WHEN gap IS NULL THEN 'unknown' WHEN ABS(gap) <= ${NEAR_DAYS} THEN 'near' WHEN ABS(gap) <= ${MIDDLE_DAYS} THEN 'middle' ELSE 'far' END AS day, COUNT(*) AS n
    FROM (SELECT MAX(CASE hit WHEN '${HIT.MANUAL}' THEN 3 WHEN '${HIT.FUZZY}' THEN 2 ELSE 1 END) AS level, MIN(source) AS source, MIN(four) AS four, MAX(many) AS many, MAX(gap) AS gap FROM pairs WHERE active = 1 GROUP BY oseq, side)
    GROUP BY 1, 2, 3, 4, 5`).all()) {
    result.hit[hit] += n;
    result.source[source] += n;
    result.days[day] += n;
    if (!four && hit !== HIT.MANUAL) result.oneSide += n;
    if (many) result.many += n;
  }
  return result;
}
function countRest(db) {
  const one = (sql) => db.prepare(sql).get().n;
  const reasons = (table) => Object.fromEntries(db.prepare(`SELECT reason, COUNT(*) AS n FROM ${table} WHERE active = 1 GROUP BY reason ORDER BY reason`).all().map(({ reason, n }) => [reason, n]));
  const returned = db.prepare(`SELECT type, COUNT(*) AS n FROM flows WHERE kind = '${KIND.MATCHING}' AND final_id <> '' GROUP BY type`).all().filter(({ type }) => isReturn(type)).reduce((sum, { n }) => sum + n, 0);
  const overwritten = (table) => one(`SELECT COUNT(*) AS n FROM ${table} WHERE kind = '${KIND.MATCHING}' AND final_id <> '' AND main_id <> '' AND main_id <> final_id`);
  // 不同订单号的平盘单写着同一个值（spec I19）：在不止一个渠道里，或同一个渠道里没有改过的几张照自动结果不是一组。人工改成这个值的，与同渠道里写着它的是一组。
  const users = "channels c CROSS JOIN orders o ON o.ch = c.id AND o.final_id = s.value AND o.final_id <> ''";
  const shared = `FROM (SELECT value FROM shared UNION SELECT value FROM adjustments WHERE value <> '') s WHERE (SELECT COUNT(DISTINCT o.ch) > 1 AND COUNT(DISTINCT o.order_no) > 1 FROM ${users})
    OR EXISTS (SELECT 1 FROM ${users} WHERE o.auto_id = o.final_id GROUP BY o.ch HAVING COUNT(DISTINCT o.grp) > 1 AND COUNT(DISTINCT o.order_no) > 1)`;
  return {
    pairRows: one('SELECT COUNT(*) AS n FROM pairs WHERE active = 1'), reasons: { order: reasons('order_gaps'), flow: reasons('flow_gaps') }, returned, overwritten: { orders: overwritten('orders'), flows: overwritten('flows') },
    differences: one(`SELECT COUNT(*) AS n FROM (SELECT DISTINCT o.ch, o.final_id, CASE WHEN g.auto = 1 THEN o.grp END FROM order_gaps g CROSS JOIN orders o ON o.seq = g.oseq WHERE g.active = 1 AND g.reason = '${REASON.MANUAL_DIFF}')`),
    shared: one(`SELECT COUNT(*) AS n ${shared}`), sharedNames: db.prepare(`SELECT s.value ${shared} ORDER BY s.value LIMIT ${NAMES}`).all().map(({ value }) => value),
    sameNo: one(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM orders WHERE kind = '${KIND.MATCHING}' AND final_id <> '' AND order_no <> '' GROUP BY order_no HAVING COUNT(*) > 1)`)
  };
}
// 从头核对一遍，写渠道汇总，返回统计。expected：{ orders, flows, pending } 前两步批次里的行数。
function summarize(db, { checkCancel, expected = null }) {
  const sidesOf = new Map(db.prepare('SELECT id, sides FROM channels').all().map(({ id, sides }) => [id, JSON.parse(sides)]));
  const kinds = countKinds(db);
  const size = (counts) => Object.values(counts).reduce((sum, n) => sum + n, 0);
  if (expected) {
    if (size(kinds.order) !== expected.orders) fail('平盘单的张数', `第①步批次里有 ${expected.orders} 张平盘单，归类后是 ${size(kinds.order)} 张`);
    if (size(kinds.flow) !== expected.flows) fail('流水的行数', `第②步批次里有 ${expected.flows} 行银行流水，归类后是 ${size(kinds.flow)} 行`);
    if ((kinds.flow[KIND.PENDING] || 0) !== expected.pending) fail('待确认流水的行数', `第②步批次里有 ${expected.pending} 行待确认的银行流水，这里是 ${kinds.flow[KIND.PENDING] || 0} 行`);
  }
  const totals = createTotals();
  const matched = scanOrders(db, { sidesOf, totals, checkCancel });
  const flowRows = scanFlows(db, { totals, checkCancel });
  checkPairs(db, { checkCancel });
  db.exec('DELETE FROM totals');
  const insert = db.prepare(`INSERT INTO totals (ch, side, cur, ${TOTALS.map((name) => `${name}s, ${name}_amt, ${name}_bad`).join(', ')}) VALUES (?, ?, ?${', ?, ?, ?'.repeat(TOTALS.length)})`);
  for (const { ch, side, cur, ...item } of totals.rows()) insert.run(ch, side, cur, ...TOTALS.flatMap((name) => [item[name].count, item[name].sum.value(), item[name].bad]));
  return { orders: { total: size(kinds.order), kinds: kinds.order }, flows: { total: size(kinds.flow), kinds: kinds.flow }, matched, flowRows, ...countPairs(db), ...countRest(db) };
}

module.exports = { summarize, createSum };
