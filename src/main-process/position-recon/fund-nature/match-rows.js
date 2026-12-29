'use strict';

// 平盘资金性质校验·带给第③步「平盘对账数据匹配」的流水（🔴 资金口径，spec I45）。结果确认时写进批次的 match_flows、match_links（files.js MATCH）：
// 最后是换汇值、换汇渠道属于我的流水，与仍待确认的，各自连上核对它用的网关单、两边的币种与金额。输入没有变由指纹保证，订单按运行时的办法再关联一遍。
//   1 改过的、待确认的行叠加在对账单的原值上，定下带哪几行；行数与导入时的计数核对
//   2 订单：换汇种类没有被人工改掉的，按三个单号找单，用 judgeOrder 去掉不是它的；调拨：归属登记（claims）里的单
//   3 已合并的子账单，同一笔的行不全在里面的标出来
const { createHash } = require('node:crypto');
const { INPUT_KINDS, OUTCOME } = require('../../../backend/position-recon/fund-nature/definitions');
const { SOURCE, DIRECTION, classifyType, isTransfer, transferDirection } = require('../../../backend/position-recon/fund-nature/fund-types');
const { KEPT } = require('../../../backend/position-recon/fund-nature/adjustments');
const { buildChannelIndex } = require('../../../backend/position-recon/fund-nature/channels');
const { normalizeConfig, compileConfig } = require('../../../backend/position-recon/fund-nature/config');
const { isFx } = require('../../../backend/position-recon/fund-nature/decide');
const { judgeOrder, sidesOfOrder, bySide } = require('../../../backend/position-recon/fund-nature/orders');
const { namedOrders } = require('../../../backend/position-recon/fund-nature/transfers');
const { currencyKey, sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { UNLINKED } = require('../../../backend/position-recon/data-matching/definitions');
const { groupRows, follow, readDictionaries } = require('./scan');

const ORDER_KINDS = Object.freeze([INPUT_KINDS.INBOUND, INPUT_KINDS.OUTBOUND, INPUT_KINDS.PAYOUT]);
const KNOWN_DIRECTIONS = Object.freeze([DIRECTION.CREDIT, DIRECTION.DEBIT]);
const SCRATCH_DDL = `CREATE TABLE scratch.overlay (src INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (src, seq)) WITHOUT ROWID;
  CREATE TABLE scratch.picked (src INTEGER NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, old_type TEXT NOT NULL, fx TEXT NOT NULL, pending INTEGER NOT NULL, reason TEXT NOT NULL,
    adjusted INTEGER NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (src, seq)) WITHOUT ROWID;
  CREATE TABLE scratch.auto_claims (biz_id TEXT NOT NULL, order_no TEXT NOT NULL, dir INTEGER NOT NULL, PRIMARY KEY (biz_id, dir, order_no)) WITHOUT ROWID;
  CREATE TABLE scratch.order_hits (seq INTEGER NOT NULL, no TEXT NOT NULL, oseq INTEGER NOT NULL, fields TEXT NOT NULL);
  CREATE TABLE scratch.bill_nos (no TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE scratch.bill_rows (no TEXT NOT NULL, src INTEGER NOT NULL, ch INTEGER NOT NULL, dir INTEGER NOT NULL, cur TEXT NOT NULL, known INTEGER NOT NULL, picked INTEGER NOT NULL, inside INTEGER NOT NULL, fx TEXT NOT NULL);
  CREATE TABLE scratch.short_bills (no TEXT NOT NULL, channel TEXT NOT NULL, dir INTEGER NOT NULL, cur TEXT NOT NULL, lost INTEGER NOT NULL, PRIMARY KEY (no, channel, dir, cur)) WITHOUT ROWID;
  CREATE TEMP TABLE fx_types (id INTEGER NOT NULL, src INTEGER NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (src, id));
  CREATE TEMP TABLE my_fx (fx TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE my_channels (ch INTEGER PRIMARY KEY)`;

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
const orderKindOf = (item) => (item && ORDER_KINDS.includes(item.source) ? item.source : '');

// 归属登记（claims）还没有按最后的去向改之前抄一份：待确认的、人工改过的流水，自动对上过哪几张调拨单。
function keepAutoClaims(db) {
  db.prepare(`INSERT INTO scratch.auto_claims (biz_id, order_no, dir) SELECT biz_id, order_no, dir FROM claims
    WHERE biz_id IN (SELECT biz_id FROM final_rows WHERE outcome = ? UNION SELECT biz_id FROM adjustments)`).run(OUTCOME.PENDING);
}

// 1 带哪几行。返回应有的行数 { flows, pending }，由导入时的计数与各去向的改动算出，不看实际写了几行。
function pickFlows(db, { dictionaries, mine }) {
  const isMine = new Set(mine);
  const isMineFx = (fundType, fx) => isMine.has(fx) && isFx(classifyType(fundType).state);
  const addFx = db.prepare('INSERT OR IGNORE INTO temp.my_fx (fx) VALUES (?)');
  for (const fx of mine) addFx.run(fx);
  const addType = db.prepare('INSERT INTO temp.fx_types (id, src, kind) VALUES (?, ?, ?)');
  dictionaries.forEach(({ types }, src) => { for (const [id, { type, skip }] of types) if (isFx(type.state)) addType.run(id, src, src === 0 && !skip ? orderKindOf(type.family) : ''); });
  const skipped = new Set([...dictionaries[0].types.values()].filter((item) => item.skip).map((item) => item.name));

  const expected = { flows: 0, pending: 0 };
  const addOverlay = db.prepare('INSERT INTO scratch.overlay (src, seq) VALUES (?, ?)');
  const pick = db.prepare('INSERT INTO scratch.picked (src, seq, type, old_type, fx, pending, reason, adjusted, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const row of db.prepare(`SELECT src, seq, outcome, reason, old_type AS oldType, old_fx AS oldFx, new_type AS newType, new_fx AS newFx, adjusted FROM final_rows
    WHERE outcome IN (?, ?, ?) ORDER BY src, seq`).iterate(OUTCOME.CHANGED, OUTCOME.PENDING, OUTCOME.INITIATOR)) {
    addOverlay.run(row.src, row.seq);
    if (isMineFx(row.oldType, row.oldFx)) expected.flows -= 1;
    const isPending = row.outcome === OUTCOME.PENDING;
    if (row.outcome === OUTCOME.INITIATOR || (!isPending && !isMineFx(row.newType, row.newFx))) continue;
    // 待确认的写建议值，没有建议的写原值；种类没有变的才按原来的种类找订单。
    const type = row.newType || row.oldType;
    const [before, after] = [classifyType(row.oldType).family, classifyType(type).family];
    pick.run(row.src, row.seq, type, row.oldType, row.newFx || row.oldFx, isPending ? 1 : 0, row.reason, row.adjusted,
      row.src === 0 && !skipped.has(row.oldType) && (isPending || before === after) ? orderKindOf(before) : '');
    expected[isPending ? 'pending' : 'flows'] += 1;
  }
  // 其余的照原值。补导的买入方对账单里，BizId 与本次对账单相同的是同一笔，不重复带。
  const repeated = 'EXISTS (SELECT 1 FROM bank.bank m WHERE m.biz_id = b.biz_id)';
  dictionaries.forEach((_dictionary, src) => {
    const schema = src === 0 ? 'bank' : 'buyer';
    const own = src === 0 ? '' : ` AND NOT ${repeated}`;
    db.prepare(`INSERT INTO scratch.picked (src, seq, type, old_type, fx, pending, reason, adjusted, kind) SELECT ?, b.seq, n.name, n.name, b.fx, 0, '', 0, t.kind
      FROM ${schema}.bank b JOIN temp.fx_types t ON t.src = ? AND t.id = b.ft JOIN ${schema}.bank_types n ON n.id = b.ft
      WHERE b.fx IN (SELECT fx FROM temp.my_fx) AND NOT EXISTS (SELECT 1 FROM scratch.overlay o WHERE o.src = ? AND o.seq = b.seq)${own} ORDER BY b.seq`).run(src, src, src);
    expected.flows += db.prepare(`SELECT COALESCE(SUM(c.n), 0) AS n FROM ${schema}.bank_counts c JOIN temp.fx_types t ON t.src = ? AND t.id = c.ft WHERE c.fx IN (SELECT fx FROM temp.my_fx)`).get(src).n;
    if (src === 1) {
      expected.flows -= db.prepare(`SELECT COUNT(*) AS n FROM buyer.bank b JOIN temp.fx_types t ON t.src = 1 AND t.id = b.ft WHERE b.fx IN (SELECT fx FROM temp.my_fx) AND ${repeated}`).get().n;
    }
  });
  return expected;
}

// 2 订单：我的渠道里、要按订单核对的流水，三个单号各对上哪些单（不重复：同一个单号填在两列里的只算一次）。
function findOrders(db, { dictionaries, kinds }) {
  const addChannel = db.prepare('INSERT INTO temp.my_channels (ch) VALUES (?)');
  for (const [id, channel] of dictionaries[0].channels) if (channel.inScope) addChannel.run(id);
  const numbers = (column, others) => `SELECT b.${column} AS no, p.seq FROM scratch.picked p CROSS JOIN bank.bank b ON b.seq = p.seq WHERE p.src = 0 AND p.kind = ?
    AND b.ch IN (SELECT ch FROM temp.my_channels) AND b.${column} <> ''${others.map((other) => ` AND b.${column} <> b.${other}`).join('')}`;
  for (const kind of kinds) {
    db.prepare(`INSERT INTO scratch.order_hits (seq, no, oseq, fields) SELECT f.seq, f.no, o.seq, o.fields FROM (SELECT * FROM (${numbers('recon_id', [])} UNION ALL ${numbers('order_no', ['recon_id'])}
      UNION ALL ${numbers('customer_ref', ['recon_id', 'order_no'])}) ORDER BY no, seq) f CROSS JOIN ${kind}.order_rows o WHERE o.no = f.no`).run(kind, kind, kind);
  }
}

// 3 已合并的子账单：同一笔（ReconciliationId、方向、币种、渠道相同）里有行没有带上（lost）、还没确认或在别的换汇渠道的，记进 short_bills；
// 同一个 ReconciliationId、渠道里有认不出方向、币种或金额的，说不准是哪一笔的，这个渠道的都算（dir 0、cur 空，lost）。
function findShortBills(db, { dictionaries }) {
  const schemas = dictionaries.map((_dictionary, src) => (src === 0 ? 'bank' : 'buyer'));
  for (const [src, schema] of schemas.entries()) {
    db.prepare(`INSERT OR IGNORE INTO scratch.bill_nos (no) SELECT b.recon_id FROM scratch.picked p CROSS JOIN ${schema}.bank b ON b.seq = p.seq WHERE p.src = ? AND b.merged = 1 AND b.recon_id <> ''`).run(src);
  }
  if (!db.prepare('SELECT 1 FROM scratch.bill_nos LIMIT 1').get()) return;
  for (const [src, schema] of schemas.entries()) {
    db.prepare(`INSERT INTO scratch.bill_rows (no, src, ch, dir, cur, known, picked, inside, fx) SELECT b.recon_id, ?, b.ch, b.dir, b.cur, b.amt IS NOT NULL AND b.cur <> '', p.seq IS NOT NULL, p.pending IS 0, COALESCE(p.fx, '')
      FROM ${schema}.bank b LEFT JOIN scratch.picked p ON p.src = ? AND p.seq = b.seq WHERE b.merged = 1 AND b.recon_id IN (SELECT no FROM scratch.bill_nos)
      ${src === 0 ? '' : 'AND NOT EXISTS (SELECT 1 FROM bank.bank m WHERE m.biz_id = b.biz_id)'}`).run(src, src);
  }
  const insert = db.prepare('INSERT OR IGNORE INTO scratch.short_bills (no, channel, dir, cur, lost) VALUES (?, ?, ?, ?, ?)');
  let current = null;
  let bills = new Map(); // 渠道、方向、币种 → { channel, dir, cur, fx, isShort, isLost }；一个单号的行可以很多，只留每一笔的结论
  const close = () => { for (const { channel, dir, cur, isShort, isLost } of bills.values()) if (isShort) insert.run(current, channel, dir, cur, isLost ? 1 : 0); };
  for (const row of db.prepare('SELECT * FROM scratch.bill_rows ORDER BY no').iterate()) {
    if (row.no !== current) { close(); current = row.no; bills = new Map(); }
    const channel = dictionaries[row.src].channels.get(row.ch).key;
    if (!row.known || !KNOWN_DIRECTIONS.includes(row.dir)) { insert.run(row.no, channel, 0, '', 1); continue; }
    const cur = currencyKey(row.cur);
    const key = JSON.stringify([channel, row.dir, cur]);
    if (!bills.has(key)) bills.set(key, { channel, dir: row.dir, cur, fx: row.fx, isShort: false, isLost: false });
    const bill = bills.get(key);
    if (!row.inside || row.fx !== bill.fx) bill.isShort = true;
    if (!row.picked) bill.isLost = true;
  }
  close();
}

// 调拨：这一行归了哪几张单（spec §4.10）。
//   本次对上的照登记的认，几张都带，由第③步归笔；人工换到了别的单、认定了是其中哪几张的（moved_claims），带那几张。待确认而保持原值的，归属不登记，单照样是这几张。
//   本次没有归到哪张单、人工填成这个方向的调拨的，按单号认：只对得上一张的认那张。对得上几张的，金额都看加上手续费之后的，已合并的按整笔，手续费不能用的说不准：合计等于这一笔的全认；再看填的换汇渠道
//   说的是哪几张（transfers.js namedOrders，抵缺口也是这样认的），就只看那几张，只剩一张的认那张；还有几张的，合计等于这一笔的全认，恰好一张正好相等的只认那张，其余说不准（unsure）。
//   几张单合用一行的（多对1 的 Reference）当作一张，金额是它们的合计；合计不等、正好等于其中一张的，也可能只是那一张的。本身有问题的单没有登记金额，也算在几张里。原来就填好、待确认而定为保持原值的，
//   与人工填成同样的值一样认。
// 返回 { orders: [{ key, kind, no, sell, buy }], note }。
function transferReader(db) {
  const claimsOf = db.prepare('SELECT order_no AS no FROM claims WHERE biz_id = ? AND dir = ? ORDER BY order_no');
  const autoOf = db.prepare('SELECT order_no AS no FROM scratch.auto_claims WHERE biz_id = ? AND dir = ? ORDER BY order_no');
  const movedOf = db.prepare('SELECT order_no AS no FROM moved_claims WHERE biz_id = ? ORDER BY order_no');
  const sidesOf = db.prepare('SELECT fx, out_cur AS outCur, out_amt AS outAmt, in_cur AS inCur, in_amt AS inAmt FROM order_sides WHERE order_no = ?');
  const billOf = db.prepare('SELECT b.amt AS amount, b.amt_fee AS amountWithFee FROM open_flows o JOIN open_bills b ON b.grp = o.grp WHERE o.src = ? AND o.seq = ?');
  // 单号对得上的单；合用一行（shared）的只算币种与流水相同的。人工填的都算（最后一个参数为 1）；没有改过的，只有待确认而保持原值的才算。
  const numbersOf = db.prepare(`SELECT n.order_no AS no, MAX(n.shared AND n.cur = o.cur) AS shared FROM open_flows o JOIN open_numbers n ON n.no = o.no WHERE o.src = ? AND o.seq = ? AND n.dir = ?
    AND (? = 1 OR EXISTS (SELECT 1 FROM adjustments a JOIN results r ON r.src = a.src AND r.seq = a.seq WHERE a.src = o.src AND a.seq = o.seq AND a.outcome = ? AND r.outcome = ?)) GROUP BY n.order_no ORDER BY n.order_no`);
  const load = ({ no, shared = 0 }) => {
    const { fx, outCur, outAmt, inCur, inAmt } = sidesOf.get(no);
    return { fx, shared, order: outCur === null ? null : { key: `${SOURCE.TRANSFER}:${no}`, kind: SOURCE.TRANSFER, no, sell: { cur: outCur, amt: outAmt }, buy: { cur: inCur, amt: inAmt } } };
  };
  // 按单号认：loaded 是单号对得上的几张。
  const pick = (row, loaded) => {
    if (loaded.length < 2) return loaded;
    const side = row.dir === DIRECTION.DEBIT ? 'sell' : 'buy';
    const { amount, amountWithFee } = billOf.get(row.src, row.seq) || { amount: row.amt, amountWithFee: row.amtFee };
    const isTotal = (list) => list.every(({ order }) => order && order[side].cur === currencyKey(row.cur)) && sumAmounts(list.map(({ order }) => order[side].amt)) === (amountWithFee ?? amount);
    const choicesOf = (list) => [list.filter(({ shared }) => shared), ...list.filter(({ shared }) => !shared).map((item) => [item])].filter(({ length }) => length);
    const named = choicesOf(namedOrders(loaded, row.fx));
    const near = named.length ? named : choicesOf(loaded);
    const exact = [...near, ...near.filter((list) => list.length > 1).flat().map((item) => [item])].filter(isTotal);
    return [loaded, near.flat()].find(isTotal) || (exact.length === 1 ? exact[0] : near.length === 1 ? near[0] : []);
  };
  return (row) => {
    const auto = autoOf.all(row.bizId, row.dir);
    const moved = row.pending ? [] : movedOf.all(row.bizId);
    const settled = row.pending ? auto : moved.length ? moved : claimsOf.all(row.bizId, row.dir);
    const isByNumber = !auto.length && !moved.length && !row.pending && (row.adjusted || !settled.length) && transferDirection(classifyType(row.type).family) === row.dir;
    // 人工填了别的值、方向变了的，本次对上的不再是它的。
    const claims = isByNumber ? numbersOf.all(row.src, row.seq, row.dir, row.adjusted, KEPT, OUTCOME.PENDING) : settled.length || row.adjusted ? settled : auto;
    const loaded = claims.map(load);
    const orders = (isByNumber ? pick(row, loaded) : loaded).map(({ order }) => order).filter(Boolean);
    if (!orders.length) return { orders, note: claims.length || auto.length ? UNLINKED.UNSURE : '' };
    const useful = orders.filter(({ sell, buy }) => sell.cur !== buy.cur);
    return { orders: useful, note: useful.length ? '' : UNLINKED.PLAIN };
  };
}

// 订单：去掉不是这一行的，与两边同一币种的。内容（单号与用到的各列）相同的几行只算一张单。
function ordersOf(row, matches, family) {
  const found = new Map();
  let isPlain = false;
  for (const { no, fields: text } of matches) {
    const fields = JSON.parse(text);
    const { kind } = judgeOrder(row.kind, { familyKey: family.key, currencyText: row.cur, merchantId: row.merchantId }, fields);
    if (kind === 'plain') isPlain = true;
    if (kind !== 'fx' && kind !== 'pending') continue;
    const [own, other] = sidesOfOrder(row.kind, row.cur, fields);
    if (other && other.cur === currencyKey(row.cur)) { isPlain = true; continue; } // 另一边取的列与流水同币种：没有另一边可比（spec §4.10）
    // 自己这一边取的是与流水同币种的那一组，所以标识里带上方向与币种。
    const key = `${row.kind}:${fields[0] || no}:${digest([no, fields, row.dir, currencyKey(row.cur)])}`;
    found.set(key, { key, kind: row.kind, no: fields[0] || no, ...bySide(row.dir, own, other) });
  }
  return { orders: [...found.values()].sort((left, right) => (left.key < right.key ? -1 : 1)), note: found.size ? '' : isPlain ? UNLINKED.PLAIN : UNLINKED.NOT_FOUND };
}

// 写 match_flows、match_links。db：批次文件，已挂接 bank、buyer（有的话）、scratch 与各订单表（kinds），在事务里；归属登记已经按最后的去向改好（keepAutoClaims 在那之前）。
// 返回 { flows, pending }：写进去的行数。
function writeMatchRows(db, { mapping, assigned, mine, config, kinds, hasBuyer, checkCancel }) {
  const index = buildChannelIndex({ mapping, assigned, mine });
  const compiled = compileConfig(normalizeConfig(config));
  const dictionaries = ['bank', ...(hasBuyer ? ['buyer'] : [])].map((schema) => readDictionaries(db, schema, index, compiled));
  const expected = pickFlows(db, { dictionaries, mine });
  checkCancel();
  findOrders(db, { dictionaries, kinds });
  checkCancel();
  findShortBills(db, { dictionaries });
  checkCancel();

  const readTransfer = transferReader(db);
  const lostOf = db.prepare("SELECT MAX(lost) AS lost FROM scratch.short_bills WHERE no = ? AND channel = ? AND ((dir = 0 AND cur = '') OR (dir = ? AND cur = ?))");
  const partialOf = (...bill) => { const { lost } = lostOf.get(...bill); return lost === null ? 0 : 1 + lost; };
  const insertLink = db.prepare('INSERT OR IGNORE INTO match_links (link, n, key, kind, order_no, sell_cur, sell_amt, buy_cur, buy_amt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insertFlow = db.prepare(`INSERT INTO match_flows (src, seq, biz_id, fx, pending, reason, type, old_type, dir, cur, amt, amt_fee, recon_id, bill_date, value_date, merged, partial, channel, bank_key, link, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const linkOf = (orders) => {
    if (!orders.length) return '';
    const link = orders.length === 1 ? orders[0].key : `list:${digest(orders.map(({ key }) => key))}`;
    orders.forEach(({ key, kind, no, sell, buy }, n) => insertLink.run(link, n, key, kind, no, sell ? sell.cur : '', sell ? sell.amt : null, buy ? buy.cur : '', buy ? buy.amt : null));
    return link;
  };
  const hits = follow(db.prepare('SELECT seq, no, fields FROM scratch.order_hits ORDER BY seq, no, oseq').iterate());
  const written = { flows: 0, pending: 0 };
  dictionaries.forEach(({ channels, types }, src) => {
    for (const row of db.prepare(`SELECT p.src, p.seq, p.type, p.old_type AS oldType, p.fx, p.pending, p.reason, p.adjusted, p.kind, b.biz_id AS bizId, b.ch, b.ft, b.dir, b.cur, b.amt, b.amt_fee AS amtFee,
      b.recon_id AS reconId, b.merchant_id AS merchantId, b.bill_date AS billDate, b.value_date AS valueDate, b.merged
      FROM scratch.picked p CROSS JOIN ${src === 0 ? 'bank' : 'buyer'}.bank b ON b.seq = p.seq WHERE p.src = ? ORDER BY p.seq`).iterate(src)) {
      if ((written.flows + written.pending) % 4096 === 0) checkCancel();
      const matches = src === 0 ? hits.take(row.seq) : [];
      const channel = channels.get(row.ch);
      const [before, after] = [classifyType(row.oldType).family, classifyType(row.type).family];
      let { orders, note } = row.pending || isTransfer(after) ? readTransfer(row) : { orders: [], note: '' };
      if (!orders.length && !note) {
        const family = row.pending ? before : after;
        if (before !== family) note = UNLINKED.RETYPED;
        else if (!isTransfer(family) && !orderKindOf(family)) note = UNLINKED.ACCOUNT;
        else if (src === 1 || !channel.inScope) note = UNLINKED.OUTSIDE;
        else if (types.get(row.ft).skip) note = UNLINKED.SKIPPED;
        else if (row.kind) ({ orders, note } = ordersOf(row, matches, family));
        else note = UNLINKED.NOT_FOUND;
      }
      const partial = row.merged && row.reconId ? partialOf(row.reconId, channel.key, row.dir, currencyKey(row.cur)) : 0;
      insertFlow.run(src, row.seq, row.bizId, row.fx, row.pending, row.reason, row.type, row.oldType, row.dir, row.cur, row.amt, row.amtFee, row.reconId, row.billDate, row.valueDate, row.merged, partial,
        channel.label, channel.key, linkOf(orders), note);
      written[row.pending ? 'pending' : 'flows'] += 1;
    }
  });
  if (written.flows !== expected.flows || written.pending !== expected.pending) {
    throw new Error(`留给「平盘对账数据匹配」的流水应有 ${expected.flows} 行、待确认 ${expected.pending} 行，实际取到 ${written.flows} 行、${written.pending} 行，结果没有确认，请重新运行`);
  }
  return written;
}

module.exports = { ORDER_KINDS, SCRATCH_DDL, keepAutoClaims, writeMatchRows };
