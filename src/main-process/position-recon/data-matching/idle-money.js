'use strict';

// 平盘对账数据匹配·不参加配对的流水按币种金额排好（在后台线程运行，只给写说明用，spec §4.10）：平盘单那头写「没有这样的流水」以前，先在这里找。写在这里，gap-tables.js 查。
// 都按“一笔”看：单独一行；合并账单的整笔；归笔时与网关单对不上的几行，另按合起来的算一笔。
const { SIDES, otherSide, HIT, KIND, REASON } = require('../../../backend/position-recon/data-matching/definitions');
const { totalName } = require('../../../backend/position-recon/data-matching/reasons');
const { sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { groupRows } = require('../fund-nature/scan');

// 以前的批次已配、前几步已经写了不平原因的其他流水、第②步待确认、配给了别人而与那张平盘单不一定相同的、第①步已经处理掉的。
const IDLE = Object.freeze({ PRIOR: 0, BLOCKED: 1, PENDING: 2, TAKEN: 3, DONE: 4 });
const IS_DONE = `kind IN ('${KIND.WRITTEN_OFF}', '${KIND.PROCESSED}')`;
// 几行合起来的（idle_money.is_bill）：合并账单在同一个渠道里情况相同的几行；整笔合并账单；与网关单对不上的几行。
const [SAME_KIND, WHOLE, TEAM] = [1, 2, 3];
// 几张网关单的另一边币种不同，合不成一个金额：与哪张平盘单都不算相同。排在各币种后面。
const MIXED = '~';

// idle_money：一笔流水的一条币种金额，只留还空着的平盘单问得到的。自己的金额一条（via 为空；手续费认不出的用发生额），另一边是它对着的网关单上的：含手续费的金额等于哪几张就是那几张的，没有的看发生额等于哪几张；
//   都不等的，只有一张就是它，几张的合起来（is_sum）。没有网关单的，另一边写空。含手续费的金额哪张都不等的，各张网关单自己的金额也各一条（via 是单号），几张合起来的一条（via 写「A、B 的合计」）。
//   几行合起来的，id 是其中一行，各行在 idle_bills 里；合计就等于某张网关单的不用写，逐行按网关单已经登记了。合并账单还没有配上的，按整笔找，不按其中几行：确认了、改好了也是整笔去配；
//   只有分在几个换汇渠道、不能自动配的，另按每个渠道里的那几行找。配给了别人的、以前批次配走的、第①步处理过的是逐行处理的，自己的金额照样登记。
// idle_wholes：合并账单的每一行所在的整笔，有一行手续费认不出的 fee 为空；own 是整笔登记的金额，这个渠道没有登记整笔的为空；is_same：整笔含手续费的金额就等于其中一行的一张网关单；is_part：不按这一行自己的金额找。
// idle_links：有网关单的一行，对着几张，它（合并账单看整笔）等于其中哪一张：2 含手续费的金额相等，1 只有发生额相等，0 都不等。
// short_teams 由归笔写（pairing.js）：与网关单对不上的几行（不止一笔）是哪一组。
const SCRATCH_DDL = `
  CREATE TABLE scratch.idle_money (ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, kind INTEGER NOT NULL, other_cur TEXT NOT NULL, other_amt TEXT NOT NULL, via TEXT NOT NULL,
    biz_id TEXT NOT NULL, id INTEGER NOT NULL, is_bill INTEGER NOT NULL, is_sum INTEGER NOT NULL, PRIMARY KEY (ch, side, cur, amt, kind, other_cur, other_amt, via, biz_id, id, is_bill)) WITHOUT ROWID;
  CREATE TABLE scratch.idle (flow INTEGER PRIMARY KEY, kind INTEGER NOT NULL);
  CREATE TABLE scratch.idle_wholes (flow INTEGER PRIMARY KEY, fee TEXT NOT NULL, gross TEXT NOT NULL, own TEXT NOT NULL, is_same INTEGER NOT NULL, is_part INTEGER NOT NULL);
  CREATE TABLE scratch.idle_links (flow INTEGER PRIMARY KEY, n INTEGER NOT NULL, near INTEGER NOT NULL);
  CREATE TABLE scratch.idle_bills (id INTEGER NOT NULL, is_bill INTEGER NOT NULL, flow INTEGER NOT NULL, PRIMARY KEY (id, is_bill, flow)) WITHOUT ROWID`;

// 几个金额的合计，有认不出的为空。
const totalOf = (list) => (list.some((amt) => amt === null || amt === '') ? '' : sumAmounts(list));
// 几张网关单在一边的合计：币种不同的合不成；有一张没有这一边的不知道；有一张没有金额的只知道币种。
function sumOn(gates, side) {
  const curs = [...new Set(gates.map((gate) => gate[`${side}_cur`]))];
  if (curs.filter((cur) => cur !== '').length > 1) return { cur: MIXED, amt: MIXED };
  return curs.length > 1 || curs[0] === '' ? { cur: '', amt: '' } : { cur: curs[0], amt: totalOf(gates.map((gate) => gate[`${side}_amt`])) };
}

// scratch.order_money、scratch.odd_flows（gap-tables.js）须已写好。
function fillIdle(db) {
  // 配给了别人、那张平盘单上查不到它的：几张单共用的、人工归组的，对着的网关单里有一张的金额与那张平盘单不同的（几张单按合计配的都是）。
  const TAKEN_FLOWS = `SELECT flow FROM scratch.odd_flows UNION SELECT p.flow FROM pairs p CROSS JOIN flows f ON f.id = p.flow AND f.link <> '' CROSS JOIN orders o ON o.seq = p.oseq
        WHERE p.active = 1 AND EXISTS (SELECT 1 FROM links l WHERE l.link = f.link AND (l.sell_amt IS NOT o.sell_amt OR l.buy_amt IS NOT o.buy_amt OR l.sell_cur <> o.sell_cur OR l.buy_cur <> o.buy_cur))`;
  db.exec(`INSERT INTO scratch.idle (flow, kind) SELECT flow, CASE reason WHEN '${REASON.PRIOR}' THEN ${IDLE.PRIOR} ELSE ${IDLE.BLOCKED} END FROM flow_gaps UNION ALL SELECT id, ${IDLE.PENDING} FROM flows WHERE kind = '${KIND.PENDING}'
      UNION ALL SELECT flow, ${IDLE.TAKEN} FROM (${TAKEN_FLOWS}) UNION ALL SELECT id, ${IDLE.DONE} FROM flows WHERE ${IS_DONE} AND ch <> 0 ORDER BY 1`);
  const rowsOf = (side) => `FROM scratch.idle x CROSS JOIN flows f ON f.id = x.flow AND f.side = '${side}' AND f.cur <> '' AND f.amt IS NOT NULL`;
  const own = "CASE f.fee WHEN '' THEN f.amt ELSE f.fee END";
  const insert = 'INSERT OR IGNORE INTO scratch.idle_money (ch, side, cur, amt, kind, other_cur, other_amt, via, biz_id, id, is_bill, is_sum)';
  const isAsked = 'EXISTS (SELECT 1 FROM scratch.order_money m WHERE m.ch = t.ch AND m.side = t.side AND m.cur = t.cur AND m.amt = t.amt AND m.state = 0)';
  const addMoney = db.prepare(`${insert} SELECT * FROM (SELECT ? AS ch, ? AS side, ? AS cur, ? AS amt, ? AS kind, ? AS other_cur, ? AS other_amt, ? AS via, ? AS biz_id, ? AS id, ? AS is_bill, ? AS is_sum) t WHERE ${isAsked}`);
  const add = (side, { ch, kind, bizId, id, isBill = 0 }, cur, amt, other, via = '') => addMoney.run(ch, side, cur, amt, kind, other.cur, other.amt ?? '', via, bizId, id, isBill, other.isSum ? 1 : 0).changes > 0;
  const readGates = db.prepare('SELECT key, order_no AS no, sell_cur, sell_amt, buy_cur, buy_amt FROM links WHERE link = ? ORDER BY order_no, key');
  const gatesOf = (rows) => [...new Map([...new Set(rows.map(({ link }) => link))].filter((link) => link !== '').flatMap((link) => readGates.all(link)).map((gate) => [gate.key, gate])).values()];

  // —— 几行合起来的一笔 ——
  const totalsOf = (rows) => ({ fee: totalOf(rows.map(({ fee }) => fee)), gross: totalOf(rows.map(({ gross }) => gross)), own: totalOf(rows.map(({ fee, gross }) => fee || gross)) });
  // 对着另一边的哪几个币种金额（与下面逐行的取法一样）；same：含手续费的合计就等于哪几张。
  function facing(side, cur, { fee, gross }, gates) {
    const at = (amt) => gates.filter((gate) => gate[`${side}_cur`] === cur && gate[`${side}_amt`] === amt);
    const same = fee === '' ? [] : at(fee);
    const near = same.length ? same : gates.length === 1 ? gates : at(gross);
    const other = otherSide(side);
    return { same, others: near.length ? near.map((gate) => ({ cur: gate[`${other}_cur`], amt: gate[`${other}_amt`] })) : [gates.length ? { ...sumOn(gates, other), isSum: true } : { cur: '', amt: '' }] };
  }
  const insertBill = db.prepare('INSERT INTO scratch.idle_bills (id, is_bill, flow) VALUES (?, ?, ?)');
  function addBill(side, first, isBill, rows, others) {
    const { own: amt } = totalsOf(rows);
    if (others.filter((other) => add(side, { ...first, isBill }, first.cur, amt, other)).length) for (const { id } of rows) insertBill.run(first.id, isBill, id);
  }
  // 几张网关单合起来的一条。待确认的不记：平盘单不给它留（prepareShadows），记了会被当成留给了它。另一边币种不同的、合计就等于这一笔的也不用记。
  function addSum(side, row, gates, whole) {
    const [mine, theirs] = [sumOn(gates, side), { ...sumOn(gates, otherSide(side)), isSum: true }];
    if (row.kind !== IDLE.PENDING && theirs.cur !== MIXED && mine.cur === row.cur && mine.amt !== '' && mine.amt !== whole) add(side, row, mine.cur, mine.amt, theirs, totalName(gates.map(({ no }) => no)));
  }
  const insertWhole = db.prepare('INSERT INTO scratch.idle_wholes (flow, fee, gross, own, is_same, is_part) VALUES (?, ?, ?, ?, ?, ?)');
  // 同一笔合并账单里不核对、单独列示的那几行，不在 scratch.idle 里，整笔的金额要算上它们。
  const asides = db.prepare(`SELECT id, ch, cur, amt AS gross, fee, link FROM flows INDEXED BY flows_recon WHERE recon_id = ? AND recon_id <> '' AND merged = 1 AND side = ? AND cur = ? AND bank_key = ? AND kind IN ('${KIND.CHANNEL}', '${KIND.RECEIPT}') AND amt IS NOT NULL ORDER BY ch, biz_id, id`);
  const isWaiting = ({ kind }) => kind === IDLE.BLOCKED || kind === IDLE.PENDING; // 还没有配上的
  const rank = `CASE x.kind WHEN ${IDLE.BLOCKED} THEN 0 WHEN ${IDLE.PENDING} THEN 1 ELSE 2 + x.kind END`;
  for (const side of SIDES) {
    // 合并账单。几行情况不同、或分在几个渠道的，按整笔在每个渠道里用写了不平原因的（没有就用待确认的）那一行记一条；能单独看的几行（isApart），另按它们的合计记一条。
    const bills = db.prepare(`SELECT f.id, f.ch, f.biz_id AS bizId, f.cur, f.amt AS gross, f.fee, f.link, f.recon_id AS reconId, f.bank_key AS bank, x.kind ${rowsOf(side)} WHERE f.merged = 1 AND f.recon_id <> ''
      ORDER BY f.cur, f.recon_id, f.bank_key, f.ch, ${rank}, f.biz_id, f.id`).iterate();
    for (const [, rows] of groupRows(bills, ({ cur, reconId, bank }) => JSON.stringify([cur, reconId, bank]))) {
      const [{ cur, reconId, bank }] = rows;
      const all = [...rows, ...asides.all(reconId, side, cur, bank)];
      if (all.length < 2) continue;
      const whole = totalsOf(all);
      const gates = gatesOf(all);
      const { same, others } = facing(side, cur, whole, gates);
      const isNoted = ({ link }) => same.length > 0 && readGates.all(link).some(({ key }) => same.some((gate) => gate.key === key));
      const lists = [...Map.groupBy(rows, ({ ch, kind }) => `${ch} ${kind}`).values()];
      const isOne = lists.length === 1 && rows.length === all.length;
      const byChannel = [...Map.groupBy(rows, ({ ch }) => ch).values()];
      // 情况相同的几行能单独看的：逐行处理过的；不能自动配、又分在几个渠道的，这个渠道里的全部几行。
      const isApart = (list) => !isWaiting(list[0]) || (list[0].kind === IDLE.BLOCKED && !isOne && all.filter(({ ch }) => ch === list[0].ch).length === list.length);
      for (const list of lists) if (list.length > 1 && (isOne ? !same.length : isApart(list))) addBill(side, list[0], SAME_KIND, list, others);
      const heads = isOne ? [] : byChannel.map(([first]) => first).filter(isWaiting);
      for (const first of heads) if (!isNoted(first)) addBill(side, first, WHOLE, all, others);
      const ownAt = (ch) => (isOne || heads.some((first) => first.ch === ch) ? whole.own : '');
      // 各行对着的网关单不同的，几张合起来的合计下面逐行登记不到（那里只看这一行自己的几张），记在每个渠道的头一行上。
      if (!same.length && gates.length > 1) for (const [first] of Map.groupBy(rows.filter(({ kind }) => kind !== IDLE.PENDING), ({ ch }) => ch).values()) addSum(side, first, gates, ownAt(first.ch));
      // 每个渠道里的几行自己没有对着的那几张，下面逐行也登记不到：整笔对着它们，照样各记一条。
      if (!same.length) for (const list of byChannel) {
        const known = new Set(gatesOf(list).map(({ key }) => key));
        for (const gate of gates) if (!known.has(gate.key) && gate[`${side}_cur`] !== '' && gate[`${side}_amt`] !== null) add(side, list[0], gate[`${side}_cur`], gate[`${side}_amt`], { cur: gate[`${otherSide(side)}_cur`], amt: gate[`${otherSide(side)}_amt`] }, gate.no);
      }
      for (const list of lists) {
        const isPart = isWaiting(list[0]) && !(isApart(list) && list.length === 1);
        for (const { id, ch } of list) insertWhole.run(id, whole.fee, whole.gross, ownAt(ch), same.length ? 1 : 0, isPart ? 1 : 0);
      }
    }
  }
  const teams = db.prepare(`SELECT t.team, f.id, f.ch, f.side, f.biz_id AS bizId, f.cur, f.amt AS gross, f.fee, f.link, ${IDLE.BLOCKED} AS kind FROM scratch.short_teams t CROSS JOIN flows f ON f.id = t.flow ORDER BY t.team, f.biz_id, f.id`).iterate();
  for (const [, rows] of groupRows(teams, ({ team }) => team)) {
    const [first] = rows;
    if (rows.some(({ cur }) => cur !== first.cur)) continue; // 币种不同的合不成一个金额，下面逐行登记
    const { same, others } = facing(first.side, first.cur, totalsOf(rows), gatesOf(rows));
    if (!same.length) addBill(first.side, first, TEAM, rows, others);
  }

  // —— 逐行 ——
  const near = (side) => `CASE WHEN l.${side}_cur <> f.cur OR l.${side}_amt IS NULL THEN 0 WHEN l.${side}_amt = COALESCE(w.fee, f.fee) THEN 2 WHEN l.${side}_amt = COALESCE(w.gross, f.amt) THEN 1 ELSE 0 END`;
  const withWhole = (side) => `${rowsOf(side)} LEFT JOIN scratch.idle_wholes w ON w.flow = f.id`;
  const isAlone = 'COALESCE(w.is_part, 0) = 0'; // 按这一行自己的金额找
  const linked = (side) => `${withWhole(side)} CROSS JOIN scratch.idle_links k ON k.flow = f.id CROSS JOIN links l ON l.link = f.link WHERE f.link <> ''`;
  const moneyOf = (side) => {
    const other = otherSide(side);
    return [`SELECT f.ch AS ch, f.side AS side, f.cur AS cur, ${own} AS amt, x.kind, '', '', '', f.biz_id, f.id, 0, 0 ${withWhole(side)} WHERE f.link = '' AND ${isAlone}`,
      `SELECT f.ch, f.side, f.cur, ${own}, x.kind, l.${other}_cur, COALESCE(l.${other}_amt, ''), '', f.biz_id, f.id, 0, 0 ${linked(side)} AND ${isAlone} AND ${near(side)} = k.near AND (k.near > 0 OR k.n = 1)`,
      `SELECT f.ch, f.side, l.${side}_cur, l.${side}_amt, x.kind, l.${other}_cur, COALESCE(l.${other}_amt, ''), l.order_no, f.biz_id, f.id, 0, 0 ${linked(side)} AND l.${side}_amt IS NOT NULL AND (k.near < 2 OR (w.flow IS NOT NULL AND ${near(side)} = 2))`].join(' UNION ALL ');
  };
  for (const side of SIDES) db.exec(`INSERT INTO scratch.idle_links (flow, n, near) SELECT f.id, COUNT(*), MAX(${near(side)}) ${withWhole(side)} CROSS JOIN links l ON l.link = f.link WHERE f.link <> '' GROUP BY f.id`);
  db.exec(`${insert} SELECT * FROM (${SIDES.map(moneyOf).join(' UNION ALL ')}) t WHERE ${isAsked} ORDER BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10`);
  // 对着几张网关单、哪张的金额都不等于它的。
  for (const side of SIDES) {
    const rows = db.prepare(`SELECT f.id, f.ch, f.biz_id AS bizId, f.cur, ${own} AS own, COALESCE(w.own, ${own}) AS whole, COALESCE(w.is_same, 0) AS isSame, ${isAlone} AS isAlone, f.link, k.near, x.kind ${withWhole(side)} CROSS JOIN scratch.idle_links k ON k.flow = f.id AND k.n > 1 AND k.near < 2 ORDER BY f.link, f.id`).iterate();
    for (const [link, list] of groupRows(rows, (row) => row.link)) {
      const gates = readGates.all(link);
      const theirs = { ...sumOn(gates, otherSide(side)), isSum: true };
      for (const row of list) {
        if (row.near === 0 && row.isAlone) add(side, row, row.cur, row.own, theirs);
        if (!row.isSame) addSum(side, row, gates, row.whole);
      }
    }
  }
}

module.exports = { IDLE, IS_DONE, MIXED, SCRATCH_DDL, fillIdle };
