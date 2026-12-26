'use strict';

// 平盘对账数据匹配·取数（在后台线程运行，🔴 资金口径，spec §4.1–§4.3）：第①步批次里所选渠道的平盘单、第②步批次留下的流水写进结果库，各归一类，
// 并记下哪些不能自动配。挂接名：wo 第①步批次，fund 第②步批次，scratch 用完即删的中间库。两边都可能有上千万行，边读边写，不整表进内存。
const { W, WRITEOFF_HEADERS, ORDER_TYPES, PROCESS_STATUS } = require('../../../backend/position-recon/definitions');
const { textOf, dayOf } = require('../../../backend/position-recon/cells');
const { readMeta, invalidFile } = require('../../../backend/position-recon/files');
const { currencyKey, comparableAmount, sumAmounts } = require('../../../backend/position-recon/fund-nature/values');
const { DIRECTION, classifyType } = require('../../../backend/position-recon/fund-nature/fund-types');
const { O, F, STATEMENT_HEADERS, BANK_HEADERS, SIDES, SIDE_LABELS, methodOf, KIND, REASON, ORDER_DATES, FLOW_DATES } = require('../../../backend/position-recon/data-matching/definitions');
const { profileFor, compileRules } = require('../../../backend/position-recon/data-matching/config');
const { usedDates } = require('../../../backend/position-recon/data-matching/dates');
const { flowTuple, orderTuple, flowNeedles, orderNeedles } = require('../../../backend/position-recon/data-matching/rules');
const { flowIdOf } = require('../../../backend/position-recon/data-matching/files');
const { compareCanonicalDecimals } = require('../../financial-decimal');
const { groupRows } = require('../fund-nature/scan');

const CHECK_EVERY = 5000;
const MAIN_BILL_NO = WRITEOFF_HEADERS.indexOf('主对账单号');

// 中间表。rule_orders、rule_flows：各组字段规则拿来比的值（rules.js）；rule_extras：不参加比较的行里「包含」要找的值，只用来认最长的；order_picks、flow_picks：主对账ID 取别的列时那一列的值。
// bill_hits：处理过的渠道账单认到的流水，by_key 1 按业务主键、0 按单号，hit 1 是第①步这次销掉的；bill_rest：要按单号认的渠道账单的一边；bill_keys：其中认到了的（unclear 0）、对着不止一笔分不出的（unclear 1）。
// cut_flows：已合并、同一笔里有行第②步没有带来的，合计算不出整笔是多少。
const SCRATCH_DDL = `
  CREATE TABLE scratch.order_states (order_no TEXT PRIMARY KEY, total INTEGER NOT NULL, done INTEGER NOT NULL, hit INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE scratch.key_states (order_no TEXT NOT NULL, biz_key TEXT NOT NULL, total INTEGER NOT NULL, done INTEGER NOT NULL, hit INTEGER NOT NULL, PRIMARY KEY (order_no, biz_key)) WITHOUT ROWID;
  CREATE TABLE scratch.rule_orders (grp INTEGER NOT NULL, eq TEXT NOT NULL, sub TEXT NOT NULL, seq INTEGER NOT NULL);
  CREATE TABLE scratch.rule_flows (grp INTEGER NOT NULL, eq TEXT NOT NULL, sub TEXT NOT NULL, flow INTEGER NOT NULL);
  CREATE TABLE scratch.rule_extras (grp INTEGER NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL);
  CREATE TABLE scratch.order_picks (seq INTEGER PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE scratch.flow_picks (flow INTEGER PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE scratch.bill_hits (flow INTEGER NOT NULL, by_key INTEGER NOT NULL, hit INTEGER NOT NULL, PRIMARY KEY (flow, by_key, hit)) WITHOUT ROWID;
  CREATE TABLE scratch.bill_rest (recon_id TEXT NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, bill INTEGER NOT NULL, hit INTEGER NOT NULL);
  CREATE TABLE scratch.bill_keys (recon_id TEXT NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, amt TEXT NOT NULL, unclear INTEGER NOT NULL, PRIMARY KEY (recon_id, side, cur, amt)) WITHOUT ROWID;
  CREATE TABLE scratch.cut_flows (flow INTEGER PRIMARY KEY)`;

const INSERT_EXTRA = 'INSERT INTO scratch.rule_extras (grp, at, value) VALUES (?, ?, ?)';

// 所选渠道连同各自生效的配置。grp：全部渠道的字段规则统一编号，同一渠道里按配置的先后。
function compileChannels(channels, config) {
  let grp = 0;
  return channels.map(({ channel, method }, index) => {
    const { checked, sides, reason } = methodOf(method);
    const { profile, usesChannelProfile } = profileFor(config, channel);
    const { source, field } = profile.mainId;
    const rules = compileRules(profile).filter((rule) => sides.includes(rule.side)).map((rule) => { grp += 1; return { ...rule, grp }; });
    // 主对账ID 取哪一列；取业务订单号的不用另存。
    const pick = { order: source === 'order' && field !== STATEMENT_HEADERS[O.orderNo] ? STATEMENT_HEADERS.indexOf(field) : null, flow: source === 'flow' ? BANK_HEADERS.indexOf(field) : null };
    return { id: index + 1, name: channel, method, checked, sides, reason, own: usesChannelProfile, profile, rules, pick };
  });
}
function writeChannels(db, channels) {
  const insert = db.prepare('INSERT INTO channels (id, name, method, checked, sides, note, own, profile) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const { id, name, method, checked, sides, reason, own, profile } of channels) insert.run(id, name, method, checked ? 1 : 0, JSON.stringify(sides), reason, own ? 1 : 0, JSON.stringify(profile));
}

const idText = (value) => (value === '/' ? '' : value);
const quote = (value) => `「${value.length > 40 ? `${value.slice(0, 40)}…` : value}」`;
// 一格金额：比较用的正数；空、0、负数、认不出的没有，写明是哪种。
function readAmount(stored) {
  const amount = comparableAmount(stored);
  const text = textOf(stored);
  if (amount === null) return { amt: null, problem: text === '' ? '为空' : `${quote(text)}认不出` };
  return compareCanonicalDecimals(amount, '0') > 0 ? { amt: amount, problem: '' } : { amt: null, problem: `是 ${amount}` };
}

// —— 平盘单 ——

// 每个订单号在全量表里共几行、处理过几行（「处理结果」本来就不是未处理的，或第①步这次销掉的）、其中这次销掉几行；只处理了一部分的另按业务主键记。
function readOrderStates(db) {
  const counts = 'COUNT(*), SUM(w.participated = 0 OR f.seq IS NOT NULL), SUM(f.seq IS NOT NULL) FROM wo.writeoff_rows w LEFT JOIN wo.final_rows f ON f.seq = w.seq';
  db.exec(`INSERT INTO scratch.order_states (order_no, total, done, hit) SELECT w.order_no, ${counts} WHERE w.order_no <> '' GROUP BY w.order_no ORDER BY w.order_no;
    INSERT INTO scratch.key_states (order_no, biz_key, total, done, hit) SELECT w.order_no, w.biz_key, ${counts}
      WHERE w.order_no IN (SELECT order_no FROM scratch.order_states WHERE total > 1 AND (done BETWEEN 1 AND total - 1 OR hit BETWEEN 1 AND total - 1)) GROUP BY w.order_no, w.biz_key`);
}

// 处理过没有（spec I10）：订单号里有业务主键与平盘单 BizId 相同的只看那几行，没有的看这个订单号的全部行。看的行都处理过了才算。
function createStateReader(db) {
  const byKey = db.prepare('SELECT total, done, hit FROM scratch.key_states WHERE order_no = ? AND biz_key = ?');
  return (row, bizId) => {
    if (row.total === null || row.done === 0) return { kind: null, partly: '' };
    const isMixed = row.done < row.total || (row.hit > 0 && row.hit < row.total);
    const { total, done, hit } = (isMixed && bizId !== '' && byKey.get(row.order_no, bizId)) || row;
    if (done === total) return { kind: hit > 0 ? KIND.WRITTEN_OFF : KIND.PROCESSED, partly: '' };
    return { kind: null, partly: done > 0 ? `订单号 ${row.order_no} 在全量表里有 ${total} 行，只有 ${done} 行处理过` : '' };
  };
}

function loadOrders(db, { channels, checkCancel }) {
  readOrderStates(db);
  const byName = new Map(channels.map((item) => [item.name, item]));
  const stateOf = createStateReader(db);
  const insert = db.prepare(`INSERT INTO orders (seq, ch, order_no, biz_id, kind, sell_cur, sell_raw, sell_amt, buy_cur, buy_raw, buy_amt, settle, bill, trade, created, sell_value, buy_value, main_id, bad, bad_note,
    process_status, writeoff_hit, confirm_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertTuple = db.prepare('INSERT INTO scratch.rule_orders (grp, eq, sub, seq) VALUES (?, ?, ?, ?)');
  const insertExtra = db.prepare(INSERT_EXTRA);
  const insertPick = db.prepare('INSERT INTO scratch.order_picks (seq, value) VALUES (?, ?)');
  let count = 0;
  let unlisted = 0; // 全量表里查不到订单号、照常参与的
  for (const row of db.prepare(`SELECT s.seq, s.channel, s.order_no, s.cells, m.process_status, m.hit_label, m.confirm_status, o.total, o.done, o.hit
    FROM wo.statement_rows s LEFT JOIN wo.matching_rows m ON m.seq = s.seq LEFT JOIN scratch.order_states o ON o.order_no = s.order_no ORDER BY s.seq`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const channel = byName.get(row.channel);
    if (!channel) throw invalidFile(`第①步批次里的平盘单换汇渠道「${row.channel}」不在所选的渠道里，请重新运行第①步`);
    const cells = JSON.parse(row.cells);
    const bizId = textOf(cells[O.bizId]);
    const money = { sell: { raw: textOf(cells[O.sellCurrency]), ...readAmount(cells[O.sellAmount]) }, buy: { raw: textOf(cells[O.buyCurrency]), ...readAmount(cells[O.buyAmount]) } };
    const [sellCur, buyCur] = SIDES.map((side) => currencyKey(money[side].raw));
    const { kind: processed, partly } = channel.checked ? stateOf(row, bizId) : { kind: KIND.CHANNEL, partly: '' };
    const kind = processed || (sellCur !== '' && sellCur === buyCur ? KIND.SAME_CURRENCY : KIND.MATCHING);
    let [bad, note] = ['', ''];
    if (kind === KIND.MATCHING) {
      if (row.total === null) unlisted += 1;
      const problems = channel.sides.flatMap((side) => [money[side].raw === '' ? `${SIDE_LABELS[side]}币种为空` : '', money[side].problem ? `${SIDE_LABELS[side]}金额${money[side].problem}` : '']).filter(Boolean);
      if (bizId === '') [bad, note] = [REASON.BIZ_ID, 'BizId 为空'];
      else if (problems.length) [bad, note] = [REASON.INVALID, problems.join('、')];
      else if (partly) [bad, note] = [REASON.PARTLY, partly];
    }
    insert.run(row.seq, channel.id, row.order_no, bizId, kind, sellCur, money.sell.raw, money.sell.amt, buyCur, money.buy.raw, money.buy.amt,
      dayOf(cells[O.settleDate]), dayOf(cells[O.billDate]), dayOf(cells[O.tradeTime]), dayOf(cells[O.createTime]), dayOf(cells[O.sellValueDate]), dayOf(cells[O.buyValueDate]),
      idText(textOf(cells[O.mainId])), bad, note,
      kind === KIND.PROCESSED ? PROCESS_STATUS.PRIOR : row.process_status ?? '', kind === KIND.PROCESSED ? '' : row.hit_label ?? '', row.confirm_status ?? '');
    for (const rule of channel.rules) {
      const tuple = kind === KIND.MATCHING ? orderTuple(rule, cells) : null;
      if (tuple) insertTuple.run(rule.grp, tuple.eq, tuple.sub, row.seq);
      else for (const { at, value } of orderNeedles(rule, cells)) insertExtra.run(rule.grp, at, value);
    }
    if (kind === KIND.MATCHING && channel.pick.order !== null) insertPick.run(row.seq, textOf(cells[channel.pick.order]));
  }
  return { orders: count, unlisted };
}

// BizId 相同的平盘单（spec §4.2）：用到的列都相同的只算行号最小的那一行，其余只计数；有不同的，都不自动配。
function settleRepeats(db, channels) {
  const repeated = db.prepare(`SELECT biz_id FROM orders WHERE kind = '${KIND.MATCHING}' AND biz_id <> '' GROUP BY biz_id HAVING COUNT(*) > 1`).all();
  if (!repeated.length) return;
  const rowsOf = db.prepare(`SELECT o.seq, o.ch, o.order_no, o.sell_cur, o.buy_cur, o.sell_amt, o.buy_amt, o.settle, o.bill, o.trade, o.created, o.sell_value, o.buy_value, o.main_id, s.cells
    FROM orders o JOIN wo.statement_rows s ON s.seq = o.seq WHERE o.kind = '${KIND.MATCHING}' AND o.biz_id = ? ORDER BY o.seq`);
  const markRepeat = db.prepare(`UPDATE orders SET kind = '${KIND.REPEAT}', same_as = ?, bad = '', bad_note = '' WHERE seq = ?`);
  const markBad = db.prepare('UPDATE orders SET bad = ?, bad_note = ? WHERE seq = ?');
  const usedBy = new Map(channels.map(({ id, rules, pick }) => [id, [...new Set([O.sellAmount, O.buyAmount, ...rules.flatMap((rule) => rule.conditions.map(({ orderIndex }) => orderIndex)), ...(pick.order === null ? [] : [pick.order])])]]));
  for (const { biz_id: bizId } of repeated) {
    const rows = rowsOf.all(bizId);
    // 金额认得出的按数值比，认不出的按原文字比。
    const contents = new Set(rows.map(({ seq: _seq, cells, ...row }) => {
      const stored = JSON.parse(cells);
      return JSON.stringify([Object.values(row), usedBy.get(row.ch).map((index) => (index === O.sellAmount || index === O.buyAmount ? comparableAmount(stored[index]) : null) ?? textOf(stored[index]))]);
    }));
    if (contents.size === 1) for (const { seq } of rows.slice(1)) markRepeat.run(rows[0].seq, seq);
    else for (const { seq } of rows) markBad.run(REASON.BIZ_ID, `有 ${rows.length} 行平盘单的 BizId 都是 ${bizId}，内容不同`, seq);
  }
}

// —— 流水 ——

const DIRECTION_NAMES = Object.freeze({ [DIRECTION.CREDIT]: 'Credit', [DIRECTION.DEBIT]: 'Debit' });
const FX_DIRECTIONS = Object.freeze({ 'fx-buy': [DIRECTION.CREDIT], 'fx-sell': [DIRECTION.DEBIT] });
// 这一行为什么不能自动配，按 spec §4.3 列的先后。
function flowProblem(row, { side, cur, fee, reconId, feeText }) {
  if (!side) return [REASON.DIRECTION, '借贷方向或发生额判不出'];
  if (cur === '') return [REASON.DIRECTION, 'Currency 为空'];
  if (fee === '') return [REASON.FEE_INVALID, `Extra Fee ${quote(feeText)}认不出，或加上以后为负`];
  const { family } = classifyType(row.type);
  const directions = family && (family.directions || FX_DIRECTIONS[family.key]);
  if (directions && !directions.includes(row.dir)) return [REASON.TYPE, `FundType「${row.type}」应当是 ${directions.map((item) => DIRECTION_NAMES[item]).filter(Boolean).join('、')}，这一行是 ${DIRECTION_NAMES[row.dir]}`];
  if (row.merged && reconId === '') return [REASON.MERGED, '合并状态是已合并，但没有 ReconciliationId，不知道和哪几行是一笔'];
  if (row.merged && row.partial) return [REASON.MERGED, '同一笔的其他子账单不是换汇、不是这个换汇渠道、还没确认，或方向、币种、金额认不出'];
  return ['', ''];
}

function loadFlows(db, { channels, checkCancel }) {
  const byName = new Map(channels.map((item) => [item.name, item]));
  const insert = db.prepare(`INSERT INTO flows (id, ch, biz_id, kind, type, side, cur, raw, amt, fee, recon_id, bank, bank_key, bill, value, merged, link, note, main_id, bad, bad_note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertTuple = db.prepare('INSERT INTO scratch.rule_flows (grp, eq, sub, flow) VALUES (?, ?, ?, ?)');
  const insertExtra = db.prepare(INSERT_EXTRA);
  const insertPick = db.prepare('INSERT INTO scratch.flow_picks (flow, value) VALUES (?, ?)');
  const insertCut = db.prepare('INSERT INTO scratch.cut_flows (flow) VALUES (?)');
  let count = 0;
  let pending = 0;
  for (const row of db.prepare(`SELECT m.*, c.cells FROM fund.match_flows m LEFT JOIN fund.final_cells c ON c.src = m.src AND c.seq = m.seq ORDER BY m.src, m.seq`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    if (row.cells === null) throw invalidFile(`第②步批次里缺流水 ${row.biz_id} 的原值，请重新运行第②步`);
    const channel = byName.get(row.fx);
    if (!channel && !row.pending) throw invalidFile(`第②步批次里的流水换汇渠道「${row.fx}」不在所选的渠道里，请重新运行第②步`);
    const cells = JSON.parse(row.cells);
    // 原值里的 FundType、fxChannel 是第②步改正前的；字段规则、主对账ID 取这两列时用确认后的。
    if (!row.pending) { cells[F.fundType] = row.type; cells[F.fxChannel] = row.fx; }
    const id = flowIdOf(row.src, row.seq);
    const side = row.amt === null ? '' : { [DIRECTION.DEBIT]: 'sell', [DIRECTION.CREDIT]: 'buy' }[row.dir] || '';
    const cur = currencyKey(row.cur);
    const fee = row.amt === null ? '' : row.amt_fee === null ? row.amt : row.amt_fee;
    const reconId = idText(row.recon_id);
    if (row.pending) pending += 1;
    const kind = row.pending ? KIND.PENDING : !channel.checked ? KIND.CHANNEL : side && !channel.sides.includes(side) ? KIND.RECEIPT : KIND.MATCHING;
    const [bad, note] = kind === KIND.MATCHING ? flowProblem(row, { side, cur, fee, reconId, feeText: textOf(cells[F.extraFee]) }) : ['', kind === KIND.PENDING ? row.reason : ''];
    insert.run(id, channel ? channel.id : 0, row.biz_id, kind, row.type, side, cur, row.cur, row.amt, fee, reconId, row.channel, row.bank_key, row.bill_date, row.value_date, row.merged, row.link, row.note,
      idText(textOf(cells[F.fxReconId])), bad, note);
    if (row.merged && row.partial === 2) insertCut.run(id);
    if (!channel) continue;
    for (const rule of channel.rules) {
      if (rule.side !== side) continue;
      const tuple = kind === KIND.MATCHING ? flowTuple(rule, cells) : null;
      if (tuple) insertTuple.run(rule.grp, tuple.eq, tuple.sub, id);
      else for (const { at, value } of flowNeedles(rule, cells)) insertExtra.run(rule.grp, at, value);
    }
    if (kind === KIND.MATCHING && channel.pick.flow !== null) insertPick.run(id, textOf(cells[channel.pick.flow]));
  }
  db.exec('INSERT INTO links (link, n, key, kind, order_no, sell_cur, sell_amt, buy_cur, buy_amt) SELECT link, n, key, kind, order_no, sell_cur, sell_amt, buy_cur, buy_amt FROM fund.match_links');
  return { flows: count, pending };
}

// 取到的行数，与前两步确认时记下的相同。
function checkCounts(db, { orders, flows, pending }) {
  const listed = db.prepare('SELECT COUNT(*) AS n FROM wo.matching_rows').get().n;
  if (orders !== listed) throw invalidFile(`第①步批次里的平盘交易对账单有 ${orders} 行，匹配表有 ${listed} 行，请到第①步重新确认`);
  const meta = readMeta(db, 'fund');
  const [saved, waiting] = [meta.matchFlows, meta.matchPending].map((value) => (/^\d+$/.test(value) ? Number(value) : null));
  if (saved === null || waiting === null) throw invalidFile('第②步批次没有记下留给这一步的流水行数，请到第②步重新确认');
  if (flows !== saved || pending !== waiting) throw invalidFile(`第②步确认时记下的银行流水是 ${saved} 行（其中待确认 ${waiting} 行），批次里是 ${flows} 行（其中待确认 ${pending} 行），请到第②步重新确认`);
}

// 处理过的「渠道账单」对应的流水不参与（spec I6）。分两遍认，与渠道账单、流水的先后无关：
//   1 业务主键等于 BizId 的
//   2 第 1 遍没认到的，看主对账单号等于 ReconciliationId，方向、币种、金额（发生额或含手续费）也相同的：第 1 遍认走的不算，恰好一笔才认；已合并的几行是一笔，按合计比，或几张渠道账单与它的各行一一相同
// 卖出币种、金额对 Debit 的流水，买入币种、金额对 Credit 的。返回找不到流水、或有一边对着不止一笔的行数。
const IS_OPEN = `kind IN ('${KIND.MATCHING}', '${KIND.RECEIPT}')`; // 归在别的类里的（待确认、渠道不核对）不用再剔除，也不算找不到
function closeChannelBills(db, { checkCancel }) {
  const byBizId = db.prepare('SELECT id FROM flows WHERE biz_id = ?');
  const insertHit = db.prepare('INSERT OR IGNORE INTO scratch.bill_hits (flow, by_key, hit) VALUES (?, ?, ?)');
  const insertRest = db.prepare('INSERT INTO scratch.bill_rest (recon_id, side, cur, amt, bill, hit) VALUES (?, ?, ?, ?, ?, ?)');
  let missing = 0;
  let rest = 0;
  let count = 0;
  for (const row of db.prepare(`SELECT w.biz_key, w.cells, f.seq IS NOT NULL AS hit FROM wo.writeoff_rows w LEFT JOIN wo.final_rows f ON f.seq = w.seq
    WHERE (w.participated = 0 OR f.seq IS NOT NULL) AND instr(w.cells, '${ORDER_TYPES.CHANNEL_BILL}') > 0 ORDER BY w.seq`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const cells = JSON.parse(row.cells);
    if (textOf(cells[W.orderType]) !== ORDER_TYPES.CHANNEL_BILL) continue;
    const found = row.biz_key === '' ? [] : byBizId.all(row.biz_key);
    for (const { id } of found) insertHit.run(id, 1, row.hit);
    if (found.length) continue;
    const no = idText(textOf(cells[MAIN_BILL_NO]));
    const sides = no === '' ? [] : [['sell', W.sellCurrency, W.sellAmount], ['buy', W.buyCurrency, W.buyAmount]]
      .map(([side, currency, amount]) => [side, currencyKey(textOf(cells[currency])), readAmount(cells[amount]).amt]).filter(([, , amt]) => amt !== null);
    if (!sides.length) { missing += 1; continue; }
    rest += 1;
    for (const [side, cur, amt] of sides) insertRest.run(no, side, cur, amt, rest, row.hit);
  }
  if (rest) missing += rest - findBillsByNo(db, { insertHit, checkCancel });
  // 几张渠道账单认到同一行的，有一张是这次销掉的就算这次销掉。
  db.exec(`UPDATE flows SET kind = CASE x.hit WHEN 1 THEN '${KIND.WRITTEN_OFF}' ELSE '${KIND.PROCESSED}' END, bad = '', bad_note = '' FROM (SELECT flow, MAX(hit) AS hit FROM scratch.bill_hits GROUP BY flow) x
    WHERE flows.id = x.flow AND flows.${IS_OPEN}`);
  return missing;
}
// 第 2 遍。返回认到了几张：有一边认到，另一边也没有对着不止一笔、分不出的。
function findBillsByNo(db, { insertHit, checkCancel }) {
  const flowsOf = db.prepare(`SELECT id, bank_key, merged, amt, fee, ${IS_OPEN} AS open, NOT EXISTS (SELECT 1 FROM scratch.bill_hits h WHERE h.flow = flows.id AND h.by_key = 1) AS isLeft,
    EXISTS (SELECT 1 FROM scratch.cut_flows c WHERE c.flow = flows.id) AS isCut FROM flows WHERE recon_id = ? AND recon_id <> '' AND side = ? AND cur = ? ORDER BY bank_key, id`);
  const keep = db.prepare('INSERT INTO scratch.bill_keys (recon_id, side, cur, amt, unclear) VALUES (?, ?, ?, ?, ?)');
  // 同一个单号、方向、币种的流水各是哪几笔：已合并的按银行渠道合起来，其余一行一笔。amts：整笔的发生额、含手续费的金额，有行没有带来的算不出。有一行第 1 遍认走了的不算。
  function listBills(rows) {
    const groups = Map.groupBy(rows, (row) => (row.merged ? `M ${row.bank_key}` : row.id));
    return [...groups.values()].filter((list) => list.every(({ isLeft }) => isLeft)).map((list) => ({ rows: list, isTaken: false,
      amts: list.some(({ isCut }) => isCut) ? [] : [...new Set([sumAmounts(list.map(({ amt }) => amt)), ...(list.some(({ fee }) => fee === '') ? [] : [sumAmounts(list.map(({ fee }) => fee))])])] }));
  }
  let count = 0;
  for (const [, list] of groupRows(db.prepare('SELECT recon_id, side, cur, amt, COUNT(*) AS n, MAX(hit) AS hit FROM scratch.bill_rest GROUP BY recon_id, side, cur, amt ORDER BY recon_id, side, cur, amt').iterate(),
    (row) => JSON.stringify([row.recon_id, row.side, row.cur]))) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const [{ recon_id: no, side, cur }] = list;
    const bills = listBills(flowsOf.all(no, side, cur));
    const byAmount = new Map();
    for (const bill of bills) for (const amt of bill.amts) { if (!byAmount.has(amt)) byAmount.set(amt, []); byAmount.get(amt).push(bill); }
    const wanted = new Map(list.map((row) => [row.amt, { ...row, found: byAmount.get(row.amt) || [], unclear: null }]));
    for (const item of wanted.values()) {
      if (!item.found.length) continue;
      // 不止一笔的分不出是哪笔；都已经归在别的类里的，不用分。
      item.unclear = item.found.length > 1 && item.found.some(({ rows }) => rows.some(({ open }) => open)) ? 1 : 0;
      if (item.found.length > 1) continue;
      item.found[0].isTaken = true;
      for (const { id } of item.found[0].rows) insertHit.run(id, 0, item.hit);
    }
    // 渠道账单按子账单一张一张记的：这一笔的每一行都有一张金额相同、又没有别的可对的，才认。
    const rest = bills.filter(({ rows, amts, isTaken }) => !isTaken && (rows.length > 1 || !amts.length));
    const facing = new Map(); // 金额 → 有几行（发生额或含手续费）是它
    for (const { rows } of rest) for (const { amt, fee } of rows) for (const value of new Set([amt, fee])) facing.set(value, (facing.get(value) || 0) + 1);
    const isCovered = (value) => { const item = wanted.get(value); return Boolean(item) && !item.found.length && item.n >= facing.get(value); };
    for (const { rows } of rest) {
      const column = ['amt', 'fee'].find((name) => rows.every((row) => isCovered(row[name])));
      if (column) for (const row of rows) { const item = wanted.get(row[column]); item.unclear = 0; insertHit.run(row.id, 0, item.hit); }
    }
    for (const { amt, unclear } of wanted.values()) if (unclear !== null) keep.run(no, side, cur, amt, unclear);
  }
  return db.prepare(`SELECT COUNT(*) AS n FROM (SELECT r.bill FROM scratch.bill_rest r CROSS JOIN scratch.bill_keys k ON k.recon_id = r.recon_id AND k.side = r.side AND k.cur = r.cur AND k.amt = r.amt
    GROUP BY r.bill HAVING MAX(k.unclear) = 0)`).get().n;
}

// —— 日期能不能用（spec I14）——

const ORDER_DATE_COLUMNS = Object.freeze({ settle: ['settle', ORDER_DATES.settle], bill: ['bill', ORDER_DATES.bill], trade: ['trade', ORDER_DATES.trade], create: ['created', ORDER_DATES.create],
  sellValue: ['sell_value', STATEMENT_HEADERS[O.sellValueDate]], buyValue: ['buy_value', STATEMENT_HEADERS[O.buyValueDate]] });
// 每一边至少要有一行启用的日期，两头都有认得出的；一行都没有的停下，点名是哪几列。认不出的行数按列写进运行结果：流水的卖出、买入相加，平盘单一张只算一次。
function checkDates(db, channels) {
  const countNulls = (columns) => ['COUNT(*) AS total', ...columns.map((column) => `SUM(${column} IS NULL) AS ${column}`)].join(', ');
  const ordersOf = new Map(db.prepare(`SELECT ch, ${countNulls(Object.values(ORDER_DATE_COLUMNS).map(([column]) => column))} FROM orders WHERE kind = '${KIND.MATCHING}' GROUP BY ch`).all().map((row) => [row.ch, row]));
  const flowsOf = new Map(db.prepare(`SELECT ch, side, ${countNulls(Object.keys(FLOW_DATES))} FROM flows WHERE kind = '${KIND.MATCHING}' GROUP BY ch, side`).all().map((row) => [`${row.ch} ${row.side}`, row]));
  const unreadable = new Map();
  for (const { id, name, checked, sides, profile } of channels) {
    if (!checked) continue;
    const missingRows = new Map();
    const orders = ordersOf.get(id);
    for (const side of sides) {
      const flows = flowsOf.get(`${id} ${side}`);
      if (!orders || !flows) continue;
      const { lines, flow: flowDates, order: orderDates } = usedDates(profile, side);
      const columns = [...flowDates.map((key) => ({ at: `flow ${key}`, label: `银行流水的 ${FLOW_DATES[key]}`, missing: flows[key], total: flows.total })),
        ...orderDates.map((key) => ({ at: `order ${key}`, label: `平盘单的${ORDER_DATE_COLUMNS[key][1]}`, missing: orders[ORDER_DATE_COLUMNS[key][0]], total: orders.total }))];
      const isBlank = (at) => { const column = columns.find((item) => item.at === at); return column.missing === column.total; };
      if (lines.every(({ flow, order }) => isBlank(`flow ${flow}`) || isBlank(`order ${order}`))) {
        const names = columns.filter((column) => column.missing === column.total).map(({ label }) => label).join('、');
        throw new Error(`换汇渠道「${name}」的${SIDE_LABELS[side]}：${names}整列都认不出日期，又没有启用别的能用的日期，没有办法比日期。请检查导入的表，或到【配置/数据管理】的「平盘对账数据匹配」里改用别的日期`);
      }
      for (const { at, label, missing } of columns) if (missing) missingRows.set(label, missing + (at.startsWith('flow ') ? missingRows.get(label) || 0 : 0));
    }
    for (const [label, rows] of missingRows) unreadable.set(label, [...(unreadable.get(label) || []), { name, rows }]);
  }
  return [...unreadable].map(([label, list]) => ({ label, rows: list.reduce((total, { rows }) => total + rows, 0), channels: list }));
}

module.exports = { SCRATCH_DDL, compileChannels, writeChannels, loadOrders, loadFlows, checkCounts, settleRepeats, closeChannelBills, checkDates, readAmount };
