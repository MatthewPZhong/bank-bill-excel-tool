'use strict';

// 平盘对账数据匹配·取数（在后台线程运行，🔴 资金口径，spec §4.1–§4.3）：第①步批次里所选渠道的平盘单、第②步批次留下的流水写进结果库，各归一类，
// 并记下哪些不能自动配。挂接名：wo 第①步批次，fund 第②步批次，scratch 用完即删的中间库。两边都可能有上千万行，边读边写，不整表进内存。
const { W, WRITEOFF_HEADERS, ORDER_TYPES, PROCESS_STATUS } = require('../../../backend/position-recon/definitions');
const { textOf, dayOf } = require('../../../backend/position-recon/cells');
const { invalidFile } = require('../../../backend/position-recon/files');
const { currencyKey, comparableAmount } = require('../../../backend/position-recon/fund-nature/values');
const { DIRECTION, classifyType } = require('../../../backend/position-recon/fund-nature/fund-types');
const { O, F, STATEMENT_HEADERS, BANK_HEADERS, SIDES, SIDE_LABELS, methodOf, KIND, REASON, ORDER_DATES, FLOW_DATES } = require('../../../backend/position-recon/data-matching/definitions');
const { profileFor, compileRules } = require('../../../backend/position-recon/data-matching/config');
const { usedDates } = require('../../../backend/position-recon/data-matching/dates');
const { flowTuple, orderTuple, flowNeedles, orderNeedles } = require('../../../backend/position-recon/data-matching/rules');
const { flowIdOf } = require('../../../backend/position-recon/data-matching/files');
const { compareCanonicalDecimals } = require('../../financial-decimal');

const CHECK_EVERY = 5000;
const MAIN_BILL_NO = WRITEOFF_HEADERS.indexOf('主对账单号');

// 中间表。rule_orders、rule_flows：各组字段规则拿来比的值（rules.js）；rule_extras：不参加比较的行里「包含」要找的值，只用来认最长的；order_picks、flow_picks：主对账ID 取别的列时那一列的值。
const SCRATCH_DDL = `
  CREATE TABLE scratch.order_states (order_no TEXT PRIMARY KEY, total INTEGER NOT NULL, done INTEGER NOT NULL, hit INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE scratch.key_states (order_no TEXT NOT NULL, biz_key TEXT NOT NULL, total INTEGER NOT NULL, done INTEGER NOT NULL, hit INTEGER NOT NULL, PRIMARY KEY (order_no, biz_key)) WITHOUT ROWID;
  CREATE TABLE scratch.rule_orders (grp INTEGER NOT NULL, eq TEXT NOT NULL, sub TEXT NOT NULL, seq INTEGER NOT NULL);
  CREATE TABLE scratch.rule_flows (grp INTEGER NOT NULL, eq TEXT NOT NULL, sub TEXT NOT NULL, flow INTEGER NOT NULL);
  CREATE TABLE scratch.rule_extras (grp INTEGER NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL);
  CREATE TABLE scratch.order_picks (seq INTEGER PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE scratch.flow_picks (flow INTEGER PRIMARY KEY, value TEXT NOT NULL)`;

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
  let count = 0;
  let pending = 0;
  for (const row of db.prepare(`SELECT m.*, c.cells FROM fund.match_flows m LEFT JOIN fund.final_cells c ON c.src = m.src AND c.seq = m.seq ORDER BY m.src, m.seq`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    if (row.cells === null) throw invalidFile(`第②步批次里缺流水 ${row.biz_id} 的原值，请重新运行第②步`);
    const channel = byName.get(row.fx);
    if (!channel && !row.pending) throw invalidFile(`第②步批次里的流水换汇渠道「${row.fx}」不在所选的渠道里，请重新运行第②步`);
    const cells = JSON.parse(row.cells);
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

// 处理过的「渠道账单」对应的流水不参与（spec I6）：业务主键等于 BizId；对不上的，主对账单号等于 ReconciliationId，方向、币种、金额也相同而且只有一行。
// 卖出币种、金额对 Debit 的流水，买入币种、金额对 Credit 的。返回找不到流水的行数。
function closeChannelBills(db, { checkCancel }) {
  // 已经归在别的类里的（待确认、渠道不核对、前面一行渠道账单剔除过）不用再剔除，也不算找不到。
  const open = `kind IN ('${KIND.MATCHING}', '${KIND.RECEIPT}') AS isOpen`;
  const byBizId = db.prepare(`SELECT id, ${open} FROM flows WHERE biz_id = ?`);
  const byReconId = db.prepare(`SELECT id, ${open} FROM flows WHERE recon_id = ? AND recon_id <> '' AND side = ? AND cur = ? AND (amt = ? OR fee = ?) ORDER BY isOpen DESC LIMIT 2`);
  const close = db.prepare("UPDATE flows SET kind = ?, bad = '', bad_note = '' WHERE id = ?");
  let missing = 0;
  let count = 0;
  for (const row of db.prepare(`SELECT w.biz_key, w.cells, f.seq IS NOT NULL AS hit FROM wo.writeoff_rows w LEFT JOIN wo.final_rows f ON f.seq = w.seq
    WHERE (w.participated = 0 OR f.seq IS NOT NULL) AND instr(w.cells, '${ORDER_TYPES.CHANNEL_BILL}') > 0 ORDER BY w.seq`).iterate()) {
    count += 1;
    if (count % CHECK_EVERY === 0) checkCancel();
    const cells = JSON.parse(row.cells);
    if (textOf(cells[W.orderType]) !== ORDER_TYPES.CHANNEL_BILL) continue;
    const kind = row.hit ? KIND.WRITTEN_OFF : KIND.PROCESSED;
    let found = row.biz_key === '' ? [] : byBizId.all(row.biz_key);
    const no = idText(textOf(cells[MAIN_BILL_NO]));
    if (!found.length && no !== '') {
      found = [['sell', W.sellCurrency, W.sellAmount], ['buy', W.buyCurrency, W.buyAmount]].flatMap(([side, currency, amount]) => {
        const { amt } = readAmount(cells[amount]);
        const rows = amt === null ? [] : byReconId.all(no, side, currencyKey(textOf(cells[currency])), amt, amt);
        return rows.length === 2 && rows[1].isOpen ? [] : rows.slice(0, 1);
      });
    }
    for (const { id, isOpen } of found) if (isOpen) close.run(kind, id);
    if (!found.length) missing += 1;
  }
  return missing;
}

// —— 日期能不能用（spec I14）——

const ORDER_DATE_COLUMNS = Object.freeze({ settle: ['settle', ORDER_DATES.settle], bill: ['bill', ORDER_DATES.bill], trade: ['trade', ORDER_DATES.trade], create: ['created', ORDER_DATES.create],
  sellValue: ['sell_value', STATEMENT_HEADERS[O.sellValueDate]], buyValue: ['buy_value', STATEMENT_HEADERS[O.buyValueDate]] });
// 每一边至少要有一行启用的日期，两头都有认得出的；一行都没有的停下，点名是哪几列。认不出的行数按列写进运行结果：流水的卖出、买入相加，平盘单一张只算一次。
function checkDates(db, channels) {
  const countNulls = (columns) => ['COUNT(*) AS total', ...columns.map((column) => `COALESCE(SUM(${column} IS NULL), 0) AS ${column}`)].join(', ');
  const ordersOf = db.prepare(`SELECT ${countNulls(Object.values(ORDER_DATE_COLUMNS).map(([column]) => column))} FROM orders WHERE ch = ? AND kind = '${KIND.MATCHING}'`);
  const flowsOf = db.prepare(`SELECT ${countNulls(Object.keys(FLOW_DATES))} FROM flows WHERE ch = ? AND kind = '${KIND.MATCHING}' AND side = ?`);
  const unreadable = new Map();
  for (const { id, name, checked, sides, profile } of channels) {
    if (!checked) continue;
    const missingRows = new Map();
    const orders = ordersOf.get(id);
    for (const side of sides) {
      const flows = flowsOf.get(id, side);
      if (!orders.total || !flows.total) continue;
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

module.exports = { SCRATCH_DDL, compileChannels, writeChannels, loadOrders, settleRepeats, loadFlows, closeChannelBills, checkDates, readAmount };
